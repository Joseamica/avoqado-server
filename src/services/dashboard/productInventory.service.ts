import prisma from '../../utils/prismaClient'
import { withDeadlockRetry } from '../../utils/serializableRetry'
import AppError from '../../errors/AppError'
import { Prisma, MovementType, RawMaterialMovementType } from '@prisma/client'
import logger from '../../config/logger'
import { conZona } from '../exports/horaDelNegocio'
import { DECIMALES_DEL_COSTO_POR_UNIDAD } from '../inventory/decimalesDelCosto'
import { anotarAjusteAMano, type Visto } from '../inventory/esOtroAjuste'
import { exigirLoQueSeVio } from '../inventory/loQueSeVio'

/**
 * Product Inventory Service
 *
 * Manages simple count-based inventory for products with inventoryMethod='QUANTITY'.
 * Uses Inventory table (NOT RawMaterial/StockBatch - those are for ingredients).
 *
 * Key differences from RawMaterial:
 * - No FIFO batches (single stock record per product)
 * - No batch tracking (simpler model)
 * - Direct stock adjustments (no batch creation)
 * - Uses InventoryMovement (not RawMaterialMovement)
 */

export interface AdjustInventoryStockDto {
  type: MovementType
  quantity: number // Positive for additions, negative for reductions
  reason?: string
  reference?: string
  unitCost?: number // Cost per unit for this movement (for PURCHASE)
  supplier?: string // Supplier name for this movement (for PURCHASE)
  lastSeenMovementId?: Visto // «¿Es otro?» (`esOtroAjuste.ts`): lo que la ventana ya enseñó
  expectedStock?: number // Sólo un recuento: la existencia que enseñaba la pantalla (`loQueSeVio.ts`)
}

/**
 * Datos de un ajuste dentro de una transacción ajena. Igual que
 * `AdjustInventoryStockDto`, pero `quantity` y `unitCost` aceptan también
 * `Prisma.Decimal` para quien ya trae cantidades exactas (la merma del POS).
 */
type StockAdjustmentInTx = Omit<AdjustInventoryStockDto, 'quantity' | 'unitCost'> & {
  quantity: number | Prisma.Decimal
  unitCost?: number | Prisma.Decimal
}

/**
 * La VENTA deja stock negativo a propósito (Square-parity 2026-08-12), así que un producto en −3 tiene que poderse CORREGIR con
 * ajustes manuales en ambas direcciones. Lo único prohibido es que un ajuste manual lleve un stock ≥ 0 a negativo: eso es un typo,
 * no una corrección; el camino legítimo hacia negativo es la venta.
 */
export function exigirQueAlcance(previousStock: Prisma.Decimal, newStock: Prisma.Decimal): void {
  if (newStock.greaterThanOrEqualTo(0) || previousStock.lessThan(0)) return
  throw new AppError(
    `No alcanza el inventario: hay ${previousStock} y el ajuste quita ${previousStock.sub(newStock)}. Si alguien vendió o ajustó mientras tanto, actualiza la pantalla.`,
    400,
  )
}

/**
 * El cuerpo transaccional de `adjustInventoryStock`, extraído para que otro
 * servicio (la merma desde el POS) descuente el producto DENTRO de su propia
 * transacción. Sin `waste`, escribe exactamente el mismo movimiento que antes.
 * Con `waste`, el movimiento se liga al folio de merma (`wasteReportId`), toma
 * su `createdAt` y su costo congelado (`unitCostSnapshot`).
 */
export async function adjustInventoryStockInTx(
  tx: Prisma.TransactionClient,
  productId: string,
  inventory: { id: string; lastCountedAt: Date | null },
  data: StockAdjustmentInTx,
  staffId?: string,
  waste?: { reportId: string; createdAt: Date; unitCostSnapshot: Prisma.Decimal | null },
): Promise<{ previousStock: Prisma.Decimal; newStock: Prisma.Decimal }> {
  const updated = await tx.inventory.update({
    where: { id: inventory.id },
    data: {
      currentStock: { increment: data.quantity },
      // D2 (Codex r2 #6): sólo un conteo escribe la fecha. Antes un ajuste volvía a escribir la que leyó fuera de la transacción y
      // podía borrar la de un conteo que el POS confirmó en medio.
      ...(data.type === 'COUNT' ? { lastCountedAt: new Date() } : {}),
    },
  })

  const newStock = updated.currentStock
  const previousStock = newStock.sub(data.quantity)

  // El throw dentro de la tx revierte el increment.
  exigirQueAlcance(previousStock, newStock)

  // A centavos, como lo guarda la columna: $0.004 queda en $0.00 y se trata como regalo (hz:5b427945:D3).
  const unitCost = data.unitCost != null ? new Prisma.Decimal(data.unitCost).toDecimalPlaces(2) : undefined
  await tx.inventoryMovement.create({
    data: {
      inventoryId: inventory.id,
      type: data.type,
      quantity: new Prisma.Decimal(data.quantity),
      previousStock,
      newStock,
      reason: data.reason,
      reference: data.reference,
      // El 0 es un dato (hz:b269897f:D10): una entrada sin costo (muestra, regalo) guarda $0, no «sin costo».
      unitCost: waste ? waste.unitCostSnapshot : unitCost,
      supplier: data.supplier,
      createdBy: staffId,
      // Sólo la merma agrega estas llaves: sin `waste` el objeto queda idéntico
      // al de siempre (ni siquiera con `undefined`).
      ...(waste ? { wasteReportId: waste.reportId, createdAt: waste.createdAt } : {}),
    },
  })

  // Update Product.cost if this is a PURCHASE with unitCost. A propósito un costo de 0 NO pisa el costo del producto:
  // una muestra gratis dejaría sus márgenes en 100 %.
  // Sólo si entró algo: una cantidad que se redondeó a 0, o negativa, tampoco cambia el costo (hz:19f33a0b:D5).
  if (data.type === 'PURCHASE' && unitCost?.gt(0) && newStock.gt(previousStock)) {
    await tx.product.update({
      where: { id: productId },
      data: {
        cost: unitCost,
      },
    })
  }

  return { previousStock, newStock }
}

/**
 * Adjust stock for a product with QUANTITY tracking
 */
export async function adjustInventoryStock(
  venueId: string,
  productId: string,
  data: AdjustInventoryStockDto,
  staffId?: string,
): Promise<{ currentStock: number; minimumStock: number; reservedStock: number }> {
  // Verify product exists and has QUANTITY tracking
  const product = await prisma.product.findFirst({
    where: { id: productId, venueId },
    include: { inventory: true },
  })

  if (!product) {
    throw new AppError(`Product with ID ${productId} not found`, 404)
  }

  if (!product.trackInventory || product.inventoryMethod !== 'QUANTITY') {
    throw new AppError(`Product ${productId} does not use QUANTITY tracking`, 400)
  }

  if (!product.inventory) {
    throw new AppError(`Product ${productId} has no inventory record`, 404)
  }

  const inventory = product.inventory

  // 🔴 INCREMENTO ATÓMICO + guardia calculada sobre el RESULTADO (fase 3,
  // 2026-08-13). Antes esto leía `currentStock` FUERA de la transacción y
  // escribía `previousStock + qty` como valor absoluto: un ajuste concurrente
  // con una venta (o con otro ajuste) se pisaba en silencio (lost update).
  // `increment` delega la suma a la base; previousStock/newStock del kardex se
  // derivan del resultado del update, así la cadena previousStock[i] ==
  // newStock[i-1] no miente bajo concurrencia.
  // D2 (Codex r1 #5, r2 #1 y #5): la lectura de arriba va sin candado; si otra persona apagó el control, cambió el método o archivó el
  // producto antes de que este ajuste tome la fila de existencias, el ajuste caía sobre la fila que se conserva. Dentro de la
  // transacción se escribe PRIMERO la existencia (eso toma su fila, como la venta) y DESPUÉS se relee el producto, sin candado: si ya
  // no cuenta piezas o está archivado, todo se revierte. Un cambio que llega después de esa relectura queda detrás del ajuste (ajustar y
  // luego apagar), que es un orden válido. La ventana del producto toma producto y luego existencias (`editProductWithInventory`): si se
  // cruza con una compra, que aquí escribe el costo al final, las dos se repiten solas (40P01).
  // D2 (Codex r2 #2): la cantidad se redondea a los 3 decimales de la columna ANTES de sumar, para que el saldo anterior que se
  // reconstruye (nuevo − cantidad) sea el de verdad y la guardia anti-negativos no se engañe con lo que Postgres redondea.
  const ajuste = { ...data, quantity: new Prisma.Decimal(data.quantity).toDecimalPlaces(3) }
  // Un cruce con una devolución o una venta del mismo producto (40P01) repite la transacción completa (hz:a66e7173:D1, Codex r3 #1):
  // sólo escribe en la base, también su renglón de la bitácora.
  const { previousStock, newStock } = await withDeadlockRetry(
    async tx => {
      // Con su fila tomada, el gemelo que se estaba guardando ya se ve.
      if (data.lastSeenMovementId !== undefined || data.expectedStock !== undefined)
        await tx.$queryRaw`SELECT id FROM "Inventory" WHERE id = ${inventory.id} FOR UPDATE`
      if (data.expectedStock !== undefined) {
        const fila = await tx.inventory.findUnique({ where: { id: inventory.id }, select: { currentStock: true } })
        if (fila) exigirLoQueSeVio(product.name, fila.currentStock, data.expectedStock)
      }
      await anotarAjusteAMano(tx, {
        venueId,
        staffId,
        entity: 'Product',
        entityId: productId,
        nombre: product.name,
        tipo: data.type,
        cantidad: ajuste.quantity,
        visto: data.lastSeenMovementId,
      })
      // D2 (Codex r3 #6): si el asistente pasó el producto a receta y BORRÓ la fila entre la primera lectura y aquí, la escritura no
      // encuentra la fila (P2025): es el mismo «ya no cuenta piezas» (400), no un error del servidor que el panel trataría como «en duda».
      const resultado = await adjustInventoryStockInTx(tx, productId, inventory, ajuste, staffId).catch((error: unknown) => {
        if ((error as { code?: unknown } | null)?.code === 'P2025')
          throw new AppError(`Product ${productId} does not use QUANTITY tracking`, 400)
        throw error
      })
      const vigente = await tx.product.findFirst({
        where: { id: productId, venueId },
        select: { trackInventory: true, inventoryMethod: true, deletedAt: true },
      })
      if (!vigente?.trackInventory || vigente.inventoryMethod !== 'QUANTITY' || vigente.deletedAt) {
        throw new AppError(`Product ${productId} does not use QUANTITY tracking`, 400)
      }
      return resultado
    },
    { etiqueta: 'adjustInventoryStock' },
  )

  logger.info(`✅ Inventory adjusted for product ${productId}: ${previousStock} → ${newStock}`, {
    venueId,
    productId,
    productName: product.name,
    previousStock: previousStock.toNumber(),
    newStock: newStock.toNumber(),
    quantity: data.quantity,
    type: data.type,
  })

  return {
    currentStock: newStock.toNumber(),
    minimumStock: inventory.minimumStock.toNumber(),
    reservedStock: inventory.reservedStock.toNumber(),
  }
}

/**
 * Get stock movements for a product with QUANTITY tracking
 */
export async function getInventoryMovements(venueId: string, productId: string) {
  // Verify product exists and has QUANTITY tracking
  const product = await prisma.product.findFirst({
    where: { id: productId, venueId },
    include: { inventory: true },
  })

  if (!product) {
    throw new AppError(`Product with ID ${productId} not found`, 404)
  }

  if (!product.inventory) {
    throw new AppError(`Product ${productId} has no inventory record`, 404)
  }

  // Fetch movements ordered by most recent first
  const movements = await prisma.inventoryMovement.findMany({
    where: {
      inventoryId: product.inventory.id,
    },
    orderBy: {
      createdAt: 'desc',
    },
    take: 100, // Limit to last 100 movements
  })

  logger.info(`📊 Fetched ${movements.length} inventory movements for product ${productId}`, {
    venueId,
    productId,
    productName: product.name,
    movementCount: movements.length,
  })

  const filas = movements.map(m => ({
    id: m.id,
    type: m.type,
    quantity: m.quantity.toNumber(),
    previousStock: m.previousStock.toNumber(),
    newStock: m.newStock.toNumber(),
    reason: m.reason,
    reference: m.reference,
    createdBy: m.createdBy,
    createdAt: m.createdAt,
  }))
  // hz:a71fa74a:D6: con el nombre de quien lo hizo (`staffName`); `createdBy` se queda, lo leen paneles ya abiertos.
  return conResponsable(venueId, filas)
}

/**
 * Lo que el Historial lee del folio de merma de cada movimiento (spec §4.6).
 * `rawMovements` / `productMovements` traen UN solo id — el primero del folio — para
 * saber en qué renglón va el excedente sin repetirlo (ver `wasteHistoryFields`).
 */
const WASTE_REPORT_FOR_HISTORY = {
  reasonCode: true,
  unrecordedQuantity: true,
  rawMovements: { select: { id: true }, orderBy: { id: 'asc' }, take: 1 },
  productMovements: { select: { id: true }, orderBy: { id: 'asc' }, take: 1 },
} satisfies Prisma.InventoryWasteReportSelect

/** Lo mínimo que hace falta del folio para `wasteHistoryFields`: motivo, excedente y el ancla (el
 *  primer movimiento del folio) de la tabla de hijos que corresponda. El Historial trae las dos; el
 *  export del kardex de un insumo sólo `rawMovements`. */
type WasteReportAnchor = {
  reasonCode: string | null
  unrecordedQuantity: Prisma.Decimal
} & Partial<Record<'rawMovements' | 'productMovements', { id: string }[]>>

/**
 * Campos ADITIVOS del Historial (y del export del kardex, Codex P3-2) para los movimientos de merma
 * con folio; `null` en todo lo demás.
 *
 * `wasteUnrecorded` es del FOLIO, no del movimiento: una merma de insumo que tocó dos lotes deja
 * dos movimientos, y repetir el excedente en los dos lo contaría doble. Va sólo en el primer
 * movimiento del folio (el de menor id); en sus hermanos es `null` — agrupar por `wasteReportId`.
 */
export function wasteHistoryFields(
  movementId: string,
  wasteReportId: string | null,
  report: WasteReportAnchor | null,
  children: 'rawMovements' | 'productMovements',
): { wasteReportId: string | null; wasteReasonCode: string | null; wasteUnrecorded: number | null } {
  if (!wasteReportId || !report) {
    return { wasteReportId: null, wasteReasonCode: null, wasteUnrecorded: null }
  }
  const anchorId = report[children]?.[0]?.id
  return {
    wasteReportId,
    wasteReasonCode: report.reasonCode,
    wasteUnrecorded: anchorId === movementId ? report.unrecordedQuantity.toNumber() : null,
  }
}

const TIPOS_DE_PRODUCTO = new Set<string>(Object.values(MovementType))
const TIPOS_DE_INSUMO = new Set<string>(Object.values(RawMaterialMovementType))

/**
 * Filtros del Historial de inventario. Los usan la pantalla (`getGlobalMovements`) y el exporte del
 * Historial (`fetchGlobalMovementsExportPage`): un solo lugar decide qué entra, para que el archivo
 * nunca diga algo distinto de lo que se ve con los mismos filtros.
 */
export interface FiltrosHistorial {
  search?: string
  startDate?: string // ISO
  endDate?: string // ISO
  type?: string
}

/** El `where` de cada tabla (productos e insumos) para los filtros del Historial. */
function wheresDelHistorial(
  venueId: string,
  f: FiltrosHistorial,
): { producto: Prisma.InventoryMovementWhereInput; insumo: Prisma.RawMaterialMovementWhereInput } {
  const { search, startDate, endDate, type } = f

  // Las dos fechas o ninguna, como siempre lo hizo la pantalla.
  const dateFilter =
    startDate && endDate
      ? {
          createdAt: {
            gte: new Date(startDate),
            lte: new Date(endDate),
          },
        }
      : {}

  // Filtro por tipo. La UI habla en dos vocabularios: los alias de siempre
  // ("RECEIVED", "WASTE") y los tipos REALES de cada movimiento, que son las
  // opciones del filtro «Tipo» de la pantalla (PURCHASE, USAGE, SPOILAGE…).
  // Cada tabla tiene su enum: productos usan `MovementType`, insumos
  // `RawMaterialMovementType`. Traducir por tabla NO es opcional:
  //   - `RECEIVED` no existe en NINGUNO de los dos: en ambos se llama PURCHASE.
  //     Mandarlo crudo a los insumos hacía que Prisma rechazara la consulta y
  //     el historial reventara en vez de filtrar.
  //   - `SALE` no existe en insumos (no se venden, se consumen) → sin resultados.
  //   - `WASTE` es LOSS en productos y SPOILAGE en insumos.
  //   - Un tipo que una tabla no conoce (USAGE en productos, LOSS en insumos)
  //     deja ESA tabla sin resultados; nunca sin filtro, que devolvía todo, ni
  //     crudo, que Prisma rechaza.
  const wanted = type && type !== 'ALL' ? type : null

  const filtroDeTipo = (alias: Record<string, string>, validos: Set<string>) => {
    if (!wanted) return {}
    const mapped = alias[wanted] ?? wanted
    return validos.has(mapped) ? { type: mapped as any } : { id: { in: [] as string[] } }
  }
  const productTypeFilter = filtroDeTipo({ RECEIVED: 'PURCHASE', WASTE: 'LOSS' }, TIPOS_DE_PRODUCTO)
  const rawMaterialTypeFilter = filtroDeTipo({ RECEIVED: 'PURCHASE', WASTE: 'SPOILAGE' }, TIPOS_DE_INSUMO)

  const searchOr = search
    ? { OR: [{ name: { contains: search, mode: 'insensitive' as const } }, { sku: { contains: search, mode: 'insensitive' as const } }] }
    : undefined

  return {
    producto: {
      inventory: { venueId, product: searchOr },
      ...dateFilter,
      ...productTypeFilter,
    },
    insumo: {
      venueId,
      rawMaterial: searchOr,
      ...dateFilter,
      ...rawMaterialTypeFilter,
    },
  }
}

const PRODUCT_MOVEMENT_INCLUDE = {
  inventory: {
    include: {
      product: true,
    },
  },
  wasteReport: { select: WASTE_REPORT_FOR_HISTORY },
} satisfies Prisma.InventoryMovementInclude

const RAW_MOVEMENT_INCLUDE = {
  rawMaterial: true,
  // El proveedor sólo se puede saber por el lote que entró con una orden de
  // compra. La columna "Proveedor" del dashboard lo esperaba y el backend
  // nunca lo mandaba, así que TODO salía "Sin proveedor".
  batch: { include: { purchaseOrderItem: { include: { purchaseOrder: { include: { supplier: true } } } } } },
  wasteReport: { select: WASTE_REPORT_FOR_HISTORY },
} satisfies Prisma.RawMaterialMovementInclude

type ProductMovementRow = Prisma.InventoryMovementGetPayload<{ include: typeof PRODUCT_MOVEMENT_INCLUDE }>
type RawMovementRow = Prisma.RawMaterialMovementGetPayload<{ include: typeof RAW_MOVEMENT_INCLUDE }>

/** Un renglón del Historial a partir de un movimiento de PRODUCTO. */
function renglonDeProducto(m: ProductMovementRow) {
  // Lo que entró se valúa a lo que costó esa entrada, no al costo de hoy: un regalo vale $0 aunque la ficha diga $25 (hz:5b427945:D3).
  const costoDeLaEntrada = m.type === 'PURCHASE' ? m.unitCost : null
  const costo = costoDeLaEntrada ?? m.inventory.product.cost
  return {
    id: m.id,
    createdAt: m.createdAt,
    itemName: m.inventory.product.name,
    sku: m.inventory.product.sku,
    category: 'PRODUCT',
    type: m.type as string,
    quantity: m.quantity.toNumber(),
    unit: (m.inventory.product.unit || 'UNIT') as string,
    cost: costo?.toNumber() || 0,
    /** Lo que costó la entrada; `null` = no se guardó. Así la pantalla distingue «entró en $0» de «sin costo». */
    unitCost: costoDeLaEntrada?.toNumber() ?? null,
    // CON SIGNO. Con `Math.abs` perder 10 cervezas y comprar 10 se veían
    // idénticos en la columna de costo — el historial no distinguía una
    // merma de una entrada.
    // Una merma CON folio usa el costo que congeló el folio (`unitCost` del
    // movimiento), no el costo actual; sin costo congelado es `null` =
    // «sin valorar», nunca un costo inventado. Lo demás queda como hoy.
    totalCost: (m.wasteReportId
      ? m.unitCost === null
        ? null
        : m.unitCost.mul(m.quantity).toNumber() // en Decimal: 1.15 × −3 es −3.45, no −3.4499999999999997
      : (costo?.mul(m.quantity).toNumber() ?? 0)) as number | null,
    ...wasteHistoryFields(m.id, m.wasteReportId, m.wasteReport, 'productMovements'),
    // Un movimiento de PRODUCTO no cuelga de una orden de compra, así que no
    // hay proveedor que mostrar. Se declara `null` en vez de omitirlo: la UI
    // pinta "Sin proveedor" a propósito, no por un campo que nunca llegó.
    supplierName: null as string | null,
    reason: m.reason,
    reference: m.reference,
    previousStock: m.previousStock.toNumber(),
    newStock: m.newStock.toNumber(),
    createdBy: m.createdBy,
  }
}

/**
 * El costo unitario de un movimiento de insumo: el suyo (costImpact ÷ cantidad, a los decimales del costo guardado), porque el
 * costo del insumo se mueve con cada compra (promedio, hz:a66e7173:D10). Sin costImpact, el costo de hoy, como siempre. Una corrección
 * de costo (cantidad 0 con pesos, hz:bda06625:D1) no tiene precio por unidad: 0, y no el de hoy, que cambiaría con la siguiente compra.
 */
function costoUnitarioDelMovimiento(m: RawMovementRow): number {
  const impacto = m.costImpact?.toNumber()
  const cantidad = m.quantity.toNumber()
  if (impacto && cantidad === 0) return 0
  if (impacto == null || cantidad === 0) return m.rawMaterial.costPerUnit.toNumber()
  // En decimal, no en punto flotante: $600.40 ÷ 128,000 = 0.004690625 justo y en flotante bajaba a 0.00469062 (Codex D1 código r12 #4).
  return new Prisma.Decimal(impacto).div(cantidad).toDecimalPlaces(DECIMALES_DEL_COSTO_POR_UNIDAD, Prisma.Decimal.ROUND_HALF_UP).toNumber()
}

/** Un renglón del Historial a partir de un movimiento de INSUMO. */
function renglonDeInsumo(m: RawMovementRow) {
  return {
    id: m.id,
    createdAt: m.createdAt,
    itemName: m.rawMaterial.name,
    sku: m.rawMaterial.sku,
    category: 'INGREDIENT',
    type: m.type as string,
    quantity: m.quantity.toNumber(),
    unit: m.unit as string,
    cost: costoUnitarioDelMovimiento(m),
    unitCost: null as number | null, // el del insumo ya va en `cost`
    // `costImpact` ya viene firmado desde el movimiento; si falta, se deriva
    // de la cantidad (que también lleva signo). Una merma CON folio usa SÓLO
    // el costo del propio movimiento (su lote): el ajuste directo sin lotes no
    // tiene costo y sale `null` = «sin valorar», sin inventarle el costo actual.
    totalCost: (m.wasteReportId
      ? (m.costImpact?.toNumber() ?? null)
      : (m.costImpact?.toNumber() ?? m.rawMaterial.costPerUnit.mul(m.quantity).toNumber())) as number | null,
    supplierName: (m as any).batch?.purchaseOrderItem?.purchaseOrder?.supplier?.name ?? null,
    reason: m.reason,
    reference: m.reference,
    previousStock: m.previousStock.toNumber(),
    newStock: m.newStock.toNumber(),
    createdBy: m.createdBy,
    ...wasteHistoryFields(m.id, m.wasteReportId, m.wasteReport, 'rawMovements'),
  }
}

export type RenglonHistorial = ReturnType<typeof renglonDeProducto>

/** Orden del Historial: más nuevo primero y, en empate de fecha, id descendente (el mismo desempate del keyset). */
function masNuevoPrimero(a: { createdAt: Date; id: string }, b: { createdAt: Date; id: string }): number {
  const dt = new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
  if (dt !== 0) return dt
  return a.id < b.id ? 1 : a.id > b.id ? -1 : 0
}

/** Agrega quién hizo cada movimiento: `createdBy` es un id suelto sin relación, así que sale de UNA consulta, acotada al negocio. */
async function conResponsable<R extends { createdBy: string | null }>(
  venueId: string,
  pagina: R[],
): Promise<Array<R & { staffName: string | null }>> {
  const staffIds = Array.from(new Set(pagina.map(r => r.createdBy).filter((id): id is string => Boolean(id))))
  const staff =
    staffIds.length > 0
      ? await prisma.staff.findMany({
          // El dueño de la organización entra a todas sus sucursales sin estar dado de alta en cada una.
          where: {
            id: { in: staffIds },
            OR: [
              { venues: { some: { venueId } } },
              { organizations: { some: { role: 'OWNER', organization: { venues: { some: { id: venueId } } } } } },
            ],
          },
          select: { id: true, firstName: true, lastName: true },
          take: staffIds.length,
        })
      : []
  const nombres = new Map(staff.map(s => [s.id, `${s.firstName ?? ''} ${s.lastName ?? ''}`.trim()]))

  return pagina.map(r => ({ ...r, staffName: r.createdBy ? (nombres.get(r.createdBy) ?? null) : null }))
}

/**
 * Get unified global inventory movements (Products + Raw Materials)
 */
export async function getGlobalMovements(
  venueId: string,
  query: {
    page: number
    limit: number
    search?: string
    startDate?: string // ISO string
    endDate?: string // ISO string
    type?: string
  },
) {
  const { page, limit } = query
  const { producto, insumo } = wheresDelHistorial(venueId, query)

  // 2. Fetch InventoryMovements (Products)
  const productMovementsPromise = prisma.inventoryMovement.findMany({
    where: producto,
    include: PRODUCT_MOVEMENT_INCLUDE,
    orderBy: { createdAt: 'desc' },
    take: limit * page, // Fetch up to current page depth to ensure correct merge sort
  })

  // 3. Fetch RawMaterialMovements (Ingredients)
  const rawMaterialMovementsPromise = prisma.rawMaterialMovement.findMany({
    where: insumo,
    include: RAW_MOVEMENT_INCLUDE,
    orderBy: { createdAt: 'desc' },
    take: limit * page,
  })

  // Totales REALES. Antes se devolvía el literal 1000 ("Dummy total"), así que
  // la UI paginaba sobre un número inventado y no había forma de saber cuántos
  // movimientos existían de verdad.
  const productCountPromise = prisma.inventoryMovement.count({ where: producto })
  const rawMaterialCountPromise = prisma.rawMaterialMovement.count({ where: insumo })

  const [productMovements, rawMaterialMovements, productCount, rawMaterialCount] = await Promise.all([
    productMovementsPromise,
    rawMaterialMovementsPromise,
    productCountPromise,
    rawMaterialCountPromise,
  ])

  // 4. Normalize and Merge
  const combined = [...productMovements.map(renglonDeProducto), ...rawMaterialMovements.map(renglonDeInsumo)]

  // 5. Sort and Paginate in memory (since we merged sources)
  // Note: For large datasets this isn't efficient, but for typical "history view" it's acceptable.
  // Proper solution would be SQL UNION query or a dedicated history table.
  combined.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())

  // Slice correct page window
  const startIndex = (page - 1) * limit
  const paginated = combined.slice(startIndex, startIndex + limit)

  return {
    data: await conResponsable(venueId, paginated),
    meta: {
      total: productCount + rawMaterialCount,
      page,
      limit,
    },
  }
}

/** Keyset descendente sobre (createdAt, id): lo construye el carril de exportes (`construirWhereKeyset`). */
type KeysetHistorial = { OR?: [{ createdAt: { lt: Date } }, { createdAt: Date; id: { lt: string } }] }

/**
 * Cuántos movimientos trae el exporte del Historial: los mismos filtros de la pantalla, hasta el
 * `corte` (lo que entra mientras se arma el archivo no se mezcla).
 */
export async function countGlobalMovementsForExportHasta(venueId: string, f: FiltrosHistorial, corte: Date): Promise<number> {
  const { producto, insumo } = wheresDelHistorial(venueId, f)
  const hasta = { createdAt: { lte: corte } }
  const [p, r] = await Promise.all([
    prisma.inventoryMovement.count({ where: { AND: [producto, hasta] } }),
    prisma.rawMaterialMovement.count({ where: { AND: [insumo, hasta] } }),
  ])
  return p + r
}

/**
 * Una página del exporte del Historial (productos e insumos mezclados), por keyset y nunca más de
 * `limite` renglones. Cada tabla trae a lo más `limite` después del cursor; se mezclan en el orden
 * del Historial y se cortan en `limite`. Lo que sobra de una tabla vuelve a salir en la página
 * siguiente, porque queda después del nuevo cursor: nada se repite ni se pierde.
 *
 * Por renglón agrega `staffName`, quién hizo el movimiento (`conResponsable`).
 */
export async function fetchGlobalMovementsExportPage(
  venueId: string,
  f: FiltrosHistorial,
  corte: Date,
  keyset: KeysetHistorial,
  limite: number,
): Promise<Array<RenglonHistorial & { staffName: string | null; zona: string }>> {
  const { producto, insumo } = wheresDelHistorial(venueId, f)
  const hasta = { createdAt: { lte: corte } }
  const orderBy = [{ createdAt: 'desc' as const }, { id: 'desc' as const }]

  const [productos, insumos] = await Promise.all([
    prisma.inventoryMovement.findMany({
      where: { AND: [producto, hasta, keyset] },
      include: PRODUCT_MOVEMENT_INCLUDE,
      orderBy,
      take: limite,
    }),
    prisma.rawMaterialMovement.findMany({
      where: { AND: [insumo, hasta, keyset] },
      include: RAW_MOVEMENT_INCLUDE,
      orderBy,
      take: limite,
    }),
  ])

  const pagina = [...productos.map(renglonDeProducto), ...insumos.map(renglonDeInsumo)].sort(masNuevoPrimero).slice(0, limite)

  return conZona(venueId, conResponsable(venueId, pagina))
}

/**
 * Set minimum stock threshold for a product with QUANTITY tracking
 */
export async function setMinimumStock(venueId: string, productId: string, minimum: number) {
  return prisma.inventory.update({
    where: {
      productId,
      product: { venueId },
    },
    data: {
      minimumStock: minimum,
    },
  })
}
