import { createHash } from 'node:crypto'
import {
  BatchStatus,
  PurchaseOrder,
  PurchaseOrderStatus,
  PurchaseOrderItemStatus,
  RawMaterialMovementType,
  MovementType,
  Prisma,
  Supplier,
  Unit,
} from '@prisma/client'
import prisma from '../../utils/prismaClient'
import { broadcastPurchaseOrder } from '../../communication/sockets'
import AppError, { ConflictError } from '../../errors/AppError'
import { normalizeLegacyActivityActor } from '../../lib/activityAuditActor'
import {
  CreatePurchaseOrderDto,
  UpdatePurchaseOrderDto,
  ReceivePurchaseOrderDto,
  UpdatePurchaseOrderFeesDto,
  UpdatePurchaseOrderItemStatusDto,
  ReceiveAllItemsDto,
  ReceiveNoItemsDto,
} from '../../schemas/dashboard/inventory.schema'
import { Decimal } from '@prisma/client/runtime/library'
import {
  bloquearLotesSinEsperar,
  costoAlRecibirCompraEnTx,
  costoDeCompraPorUnidadDelInsumo,
  costosDeLaEntrada,
  crearLoteEnTx,
  insumoBorradoNoSeRecibe,
  importeAlNacer,
  leerSaldoConCandado,
  pagarDeudaAlEntrar,
} from './fifoBatch.service'
import { recalcularRecetasDeInsumosSinEsperar } from './costRecalculationTrigger.service'
import { areUnitsCompatible, convertUnit } from '../../utils/unitConversion'
import {
  TEMPERATURA_NO_ES_CANTIDAD,
  convierteEntreTemperaturas,
  motivoDeRenglonDeCompraInvalido,
  motivoDeUnidadDelRenglon,
  motivoDeUnidadQueNoCuadra,
} from '../shared/renglonDeCompra'
import { conTasa, sendPurchaseOrderEmail } from '../resend.service'
import { isDeliverableRecipient } from '../../utils/undeliverableEmail'
import { conMiles } from '../../utils/conMiles'
import { fechaDeLaOrden, relojDelNegocio, zonaValida } from '../../utils/datetime'
import logger from '@/config/logger'
import PDFDocument from 'pdfkit'
import { productGroupInclude, soloLaVariante } from '@/services/product-variants/variantPayload'
import { renderLabelsPdf, getUnitAbbreviation, unidadDelPrecio, type LabelItem } from '../labels/labelPdfRenderer'
import { logAction, type LogActionParams } from './activity-log.service'
import {
  DIRECCION_NO_VALIDA,
  SE_MANDA,
  bloquearParaElCorreo,
  empezarEnvio,
  llaveDeResend,
  motivoSinCorreo,
  terminarEnvio,
} from './envioDelCorreoDeLaOrden'
import { operationHash } from '../../utils/operationHash'
import { withDeadlockRetry } from '../../utils/serializableRetry'
import { ordenCambio, renglonCerradoSinMercancia } from '../shared/llaveDeLaRecepcion'
import { etiquetaDelEstadoDeLaOrden } from '../shared/etiquetasDeCompra'
import { fuentesDelPdf } from '../shared/fuentesDelPdf'
import { utcTs } from '../../utils/sqlDates'
import { corregirAlPagarDeudaEnTx, entraSinPrecio } from '../inventory/deudaConValor'
import { centavos, conTarifa, tomarDelLote, valorDeLaEntrega } from '../inventory/importeDelLote'
import { modoDeLotesEnTx, repetirSiCambioElModo } from '../inventory/modoDeLotes'
import { cantidadDelInventario, rechazarSiExcedeLaPrecision } from '../inventory/precisionDelInventario'
import { ivaDeCompraDelProducto } from '../shared/ivaDeCompra'
import { calcularCierre, type Cierre, type OrdenParaCerrar } from '../shared/cerrarLoQueFalta'
import { reconciliarFacturasDeLaOrdenEnTx } from './purchaseOrderInvoice.service'
import {
  calcularTotalesDeOrden,
  calcularTotalesPorRenglon,
  desgloseDeLaOrden,
  ordenPorRenglon,
  IVAS_DE_COMPRA,
  esIvaCompra,
  type IvaCompra,
  importeDelRenglon,
  importeDeTasa,
  purchaseOrderAmountOverflow,
  purchaseOrderHeaderOverflow,
  subtotalDeRenglones,
  tasaComoSeGuarda,
} from '../shared/purchaseOrderAmounts'
import { getContext } from '@/observability/executionContext'

export { calcularTotalesDeOrden, importeDelRenglon } from '../shared/purchaseOrderAmounts'

/**
 * Un renglón de orden de compra apunta a UN insumo de cocina O a UN producto de
 * reventa, nunca a los dos. Son dos sistemas de inventario paralelos que ya existían:
 *
 *   · RawMaterial → StockBatch (lotes PEPS con caducidad) → RawMaterialMovement
 *   · Product     → Inventory  (saldo simple)             → InventoryMovement
 *
 * Este resolvedor es el ÚNICO lugar donde se decide cuál de los dos es. Todo lo demás
 * —validaciones, mensajes de error, PDF, etiquetas, correo al proveedor— consume el
 * resultado y deja de preguntar por `.rawMaterial` directamente. Sin esto, cada punto
 * del archivo tendría su propio `if (item.rawMaterial)` y tarde o temprano uno se
 * olvidaría, dejando la mercancía de tienda fuera en silencio.
 *
 * Devuelve una unión discriminada a propósito: obliga a TypeScript a exigir que cada
 * consumidor contemple los dos casos.
 */
type LineTargetBase = {
  id: string
  name: string
  sku: string
  gtin: string | null
  unit: Unit
}
export type LineTarget = (LineTargetBase & { kind: 'RAW_MATERIAL' }) | (LineTargetBase & { kind: 'PRODUCT' })

/**
 * Ambas relaciones son OBLIGATORIAS en el tipo (`| null`, no `?`) a propósito.
 *
 * Cuando eran opcionales, una consulta que olvidara `product: true` en su `include`
 * seguía compilando: `line.product` quedaba en `undefined`, el resolvedor caía hasta
 * su `throw` final y devolvía "el renglón no apunta a nada" para datos que estaban
 * perfectamente bien. Pasó en DOS lugares a la vez —las etiquetas y el PDF que se le
 * manda al proveedor— y en ambos rompía la orden COMPLETA, insumos incluidos.
 *
 * Al exigirlas, quien llame a `resolveLineTarget` sin haber cargado las dos relaciones
 * no compila. El compilador pasa a ser la defensa, en vez de la disciplina.
 */
type ResolvableLine = {
  id?: string
  rawMaterial: { id: string; name: string; sku: string; gtin: string | null; unit: Unit } | null
  product: { id: string; name: string; sku: string; gtin: string | null; unit: Unit | null } | null
}

/**
 * Resuelve a qué apunta un renglón. Lanza si no apunta a nada o si apunta a los dos:
 * ambos casos son datos corruptos, no estados válidos que el resto deba tolerar.
 */
export function resolveLineTarget(line: ResolvableLine): LineTarget {
  const tieneInsumo = !!line.rawMaterial
  const tieneProducto = !!line.product

  if (tieneInsumo && tieneProducto) {
    throw new AppError(`El renglón ${line.id ?? ''} apunta a un insumo y a un producto a la vez. Sólo puede ser uno.`, 400)
  }

  if (line.rawMaterial) {
    const rm = line.rawMaterial
    return { kind: 'RAW_MATERIAL', id: rm.id, name: rm.name, sku: rm.sku, gtin: rm.gtin, unit: rm.unit }
  }

  if (line.product) {
    const p = line.product
    // `Product.unit` es opcional en el esquema (un producto puede no rastrear
    // inventario). Para comprarlo SÍ se necesita: sin unidad no se sabe qué se está
    // recibiendo ni cómo valuarlo.
    if (!p.unit) {
      throw new AppError(`El producto "${p.name}" no tiene unidad de medida configurada y no se puede incluir en una orden de compra.`, 400)
    }
    return { kind: 'PRODUCT', id: p.id, name: p.name, sku: p.sku, gtin: p.gtin, unit: p.unit }
  }

  throw new AppError(`El renglón ${line.id ?? ''} no apunta a ningún insumo ni producto.`, 400)
}

/**
 * Bloquea la orden y la relee (D51, hz:77bc0e80:D51). Es el mismo candado con que entra toda recepción (orden → renglón).
 * Todo lo que decide los totales —estado, tasas, renglones y lo ya recibido— se lee AQUÍ, con la orden bloqueada: leído
 * antes, otra persona podía cambiar las tasas o los renglones en medio y el total se guardaba con lo viejo.
 *
 * `version` es el `updatedAt` con que quien guarda abrió la orden (opcional: las pantallas viejas no lo mandan). Si la
 * orden cambió desde entonces, se contesta 409 sin escribir nada: guardar encima pisaría un cambio que no vio.
 */
async function bloquearOrden(tx: Prisma.TransactionClient, venueId: string, purchaseOrderId: string, version?: string) {
  await tx.$queryRaw(Prisma.sql`SELECT id FROM "PurchaseOrder" WHERE id = ${purchaseOrderId} AND "venueId" = ${venueId} FOR UPDATE`)
  // Con el proveedor: «Eliminar» devuelve esta lectura y antes traía `supplier` (D51, Codex r2 #7).
  const orden = await tx.purchaseOrder.findFirst({
    where: { id: purchaseOrderId, venueId },
    include: { items: { orderBy: { id: 'asc' } }, supplier: true },
  })
  if (!orden) {
    throw new AppError(`Purchase order with ID ${purchaseOrderId} not found`, 404)
  }
  if (version !== undefined && new Date(version).getTime() !== orden.updatedAt.getTime()) {
    throw new AppError('La orden cambió mientras la editabas; ábrela de nuevo.', 409, true, 'PURCHASE_ORDER_CHANGED')
  }
  return orden
}

/**
 * Verifica que cada renglón apunte a un insumo o producto que EXISTE y pertenece a
 * ESTE venue, y que un producto de reventa sea comprable.
 *
 * Lo usan crear Y editar. Antes sólo lo hacía crear, así que editar una orden podía
 * conectar el insumo o el producto de OTRO local: el aislamiento entre inquilinos
 * dependía de que nadie mandara un id ajeno. Al ser una sola función, cualquier ruta
 * que la llame hereda la validación completa.
 *
 * Se comparan CONJUNTOS de ids únicos, no longitudes de arreglo. La versión anterior
 * comparaba `findMany().length` contra `items.length`, así que repetir el mismo insumo
 * en dos renglones respondía "Some raw materials not found" y mandaba al usuario a
 * buscar un insumo que sí existía. Ahora el mensaje nombra qué id no se encontró.
 */
async function verificarRenglonesDelVenue(
  venueId: string,
  items: Array<{
    rawMaterialId?: string
    productId?: string
    unit?: Unit | string
    unitPrice?: number | Decimal
    quantityOrdered?: number | Decimal
    presentationName?: string
  }>,
  db: Prisma.TransactionClient = prisma,
  // hz:7b93121d:D2: sólo el asistente, donde la unidad la dijo una persona. Los demás caminos guardan la unidad que llega.
  opciones: { rechazarUnidadIncompatible?: boolean } = {},
): Promise<void> {
  // D41 · T0b: el chatbot crea por aquí sin pasar por el esquema del panel.
  for (const item of items) {
    const motivo = motivoDeRenglonDeCompraInvalido(item)
    if (motivo) throw new AppError(motivo, 400)
    if (item.quantityOrdered != null && item.unitPrice != null) {
      const overflow = purchaseOrderAmountOverflow(
        'importe del renglón',
        importeDelRenglon({
          quantityOrdered: item.quantityOrdered,
          unitPrice: item.unitPrice,
        }),
      )
      if (overflow) throw new AppError(overflow, 400)
    }
  }

  const rawMaterialIds = [...new Set(items.map(i => i.rawMaterialId).filter((v): v is string => !!v))]
  const productIds = [...new Set(items.map(i => i.productId).filter((v): v is string => !!v))]

  // ── El mismo artículo no puede ir en dos renglones ────────────────────────
  //
  // La validación anterior los rechazaba de rebote, comparando longitudes de arreglo,
  // con el mensaje inútil "Some raw materials not found" — que mandaba al usuario a
  // buscar un insumo que sí existía. Al arreglar ese mensaje se abrió la puerta sin
  // querer, y resulta que la restricción SÍ hacía falta: el kardex del camino de
  // recepción anterior estampa el mismo saldo previo en los dos movimientos, así que
  // dos renglones del mismo insumo dejan un historial que no encadena. El saldo final
  // queda bien; lo que miente es la historia, y el kardex existe justamente para poder
  // reconstruirla.
  //
  // Además no le sirve a nadie: dos renglones de 5 kg de harina son 10 kg de harina, y
  // en un solo renglón se recibe, se audita y se concilia mejor.
  const repetidos = (ids: Array<string | undefined>): string[] => {
    const veces = new Map<string, number>()
    for (const id of ids) if (id) veces.set(id, (veces.get(id) ?? 0) + 1)
    return [...veces.entries()].filter(([, n]) => n > 1).map(([id]) => id)
  }
  const articulosRepetidos = [...repetidos(items.map(i => i.rawMaterialId)), ...repetidos(items.map(i => i.productId))]

  if (articulosRepetidos.length > 0) {
    throw new AppError(
      `Hay productos o insumos repetidos en más de un renglón (${articulosRepetidos.join(', ')}). ` +
        `Junta las cantidades en un solo renglón por producto o insumo.`,
      400,
    )
  }

  if (rawMaterialIds.length > 0) {
    const encontrados = await db.rawMaterial.findMany({
      where: { id: { in: rawMaterialIds }, venueId, deletedAt: null },
      select: { id: true, name: true, unit: true },
    })
    const faltantes = rawMaterialIds.filter(id => !encontrados.some(e => e.id === id))
    if (faltantes.length > 0) {
      throw new AppError(`No se encontraron estos insumos en la sucursal: ${faltantes.join(', ')}`, 404)
    }
    // D41 · T0b: con presentación la unidad del renglón se vuelve la del insumo al guardar, así que no hay nada que comparar.
    for (const item of items) {
      if (!item.rawMaterialId || item.presentationName) continue
      const insumo = encontrados.find(e => e.id === item.rawMaterialId)
      const motivo = motivoDeUnidadDelRenglon(item.unit, insumo?.unit)
      if (motivo) throw new AppError(motivo, 400)
      const noCuadra = opciones.rechazarUnidadIncompatible && insumo ? motivoDeUnidadQueNoCuadra(item.unit, insumo, false) : null
      if (noCuadra) throw new AppError(noCuadra, 400)
    }
  }

  if (productIds.length > 0) {
    const encontrados = await db.product.findMany({
      where: { id: { in: productIds }, venueId, deletedAt: null },
      select: { id: true, name: true, trackInventory: true, unit: true },
    })
    const faltantes = productIds.filter(id => !encontrados.some(e => e.id === id))
    if (faltantes.length > 0) {
      throw new AppError(`No se encontraron estos productos en la sucursal: ${faltantes.join(', ')}`, 404)
    }
    for (const item of items) {
      if (!item.productId) continue
      const producto = encontrados.find(e => e.id === item.productId)
      const motivo = motivoDeUnidadDelRenglon(item.unit, producto?.unit)
      if (motivo) throw new AppError(motivo, 400)
      const noCuadra = opciones.rechazarUnidadIncompatible && producto ? motivoDeUnidadQueNoCuadra(item.unit, producto, true) : null
      if (noCuadra) throw new AppError(noCuadra, 400)
    }

    // Se valida AQUÍ, al ordenar, y no al recibir: descubrir que un producto no
    // rastrea inventario cuando el camión ya está en la puerta no le sirve a nadie.
    const sinInventario = encontrados.filter(p => !p.trackInventory || !p.unit)
    if (sinInventario.length > 0) {
      throw new AppError(
        `Estos productos no tienen control de inventario activo y no se pueden comprar: ${sinInventario.map(p => p.name).join(', ')}. Actívalo y define su unidad de medida.`,
        400,
      )
    }
  }
}

/**
 * Normaliza una cantidad recibida a la UNIDAD BASE del insumo, junto con su costo.
 *
 * Dos caminos, y el orden importa:
 * 1. **Presentación de compra** (CEDIS: "50 cajas de huevo"): la línea trae
 *    `presentationFactor` congelado al momento de la compra. Cantidad × factor
 *    da la base, y el costo se DIVIDE entre el factor (una caja a $360 son $1
 *    por pieza; sin dividir, el costo unitario quedaría inflado ×360).
 *    Esto cruza dimensiones (kilos↔piezas) porque el factor es explícito.
 * 2. **Legacy** (sin presentación): idéntico a antes — misma unidad se pasa
 *    tal cual, y unidades distintas van por `convertUnit` con su guarda de
 *    compatibilidad dimensional.
 *
 * Convertir AQUÍ (en el borde) mantiene a `createStockBatch`, `currentStock` y
 * los movimientos viendo siempre la unidad base, como hasta hoy.
 */
function purchasedQuantityInBaseUnit(
  orderItem: { unit: Unit; unitPrice: Decimal; presentationFactor: Decimal | null },
  quantityInOrderUnit: Decimal | number,
  // El insumo se pasa APARTE porque el renglón ya puede apuntar a un producto en su
  // lugar. Quien llama es responsable de haber comprobado que este renglón es de insumo.
  rawMaterial: { name: string; unit: Unit },
): { baseQuantity: Decimal; batch: { quantity: Decimal; unit: Unit; costPerUnit: Decimal } } {
  const baseUnit = rawMaterial.unit

  if (orderItem.presentationFactor) {
    const factor = new Decimal(orderItem.presentationFactor)
    if (!factor.isFinite() || factor.lte(0)) {
      throw new AppError(`El factor de presentación de ${rawMaterial.name} es inválido`, 400)
    }
    const baseQuantity = new Decimal(quantityInOrderUnit).mul(factor)
    // Ya viene en unidad base, así que `createStockBatch` no debe reconvertir:
    // se le pasa la base explícita y el costo YA dividido entre el factor.
    return {
      baseQuantity,
      batch: { quantity: baseQuantity, unit: baseUnit, costPerUnit: orderItem.unitPrice.div(factor) },
    }
  }

  // Camino legacy — byte-idéntico al comportamiento anterior, salvo D41 · T0b: nunca convierte entre °C y °F.
  if (convierteEntreTemperaturas(orderItem.unit, baseUnit)) {
    throw new AppError(`No se puede recibir ${rawMaterial.name}: ${TEMPERATURA_NO_ES_CANTIDAD}`, 400)
  }
  if (orderItem.unit !== baseUnit && !areUnitsCompatible(orderItem.unit, baseUnit)) {
    throw new AppError(
      `Cannot receive ${rawMaterial.name}: PO unit ${orderItem.unit} is incompatible with raw material unit ${baseUnit}`,
      400,
    )
  }
  return {
    baseQuantity:
      orderItem.unit === baseUnit ? new Decimal(quantityInOrderUnit) : convertUnit(quantityInOrderUnit, orderItem.unit, baseUnit),
    // `createStockBatch` normaliza (quantity, unit, costPerUnit) internamente:
    // en legacy se le sigue pasando la cantidad y unidad DE LA ORDEN, tal como
    // antes. Pasarle la base con la unidad de la orden la convertiría dos veces.
    batch: { quantity: new Decimal(quantityInOrderUnit), unit: orderItem.unit, costPerUnit: orderItem.unitPrice },
  }
}

/**
 * Lotes con importe (hz:77bc0e80:D41, T6), sólo con el interruptor prendido y con la orden ya bloqueada: ¿el renglón vale a la tarifa
 * de su total guardado? Dos primeras entregas a la vez dejan UNA marca: la segunda espera el candado y ya ve el lote y lo recibido de
 * la primera. `enLotes` es lo que traen TODOS sus lotes (el «Ya recibido» de la corrección); `marcar`, si esta entrega es la primera.
 */
async function tarifaDelRenglonEnTx(tx: Prisma.TransactionClient, venueId: string, itemId: string, quantityReceived: Decimal) {
  const fila = await tx.purchaseOrderItem.findFirst({
    where: { id: itemId, purchaseOrder: { venueId } },
    select: { total: true, valuedAtLineRate: true },
  })
  if (!fila) throw new AppError('Renglón de la orden de compra no encontrado', 404)
  const lotes = await tx.stockBatch.aggregate({
    where: { purchaseOrderItemId: itemId, venueId },
    _sum: { initialQuantity: true },
    _count: { _all: true },
  })
  const conLaTarifa = conTarifa({ valuedAtLineRate: fila.valuedAtLineRate, quantityReceived }, lotes._count._all > 0)
  return {
    conLaTarifa,
    marcar: conLaTarifa && fila.valuedAtLineRate === null,
    total: new Decimal(fila.total),
    enLotes: new Decimal(lotes._sum.initialQuantity ?? 0),
  }
}

/** T6: un total negativo (una orden de antes de T0b) no tiene tarifa; se corrige antes de recibir, sin tocar la existencia. */
const totalNegativo = (insumo: string) =>
  new AppError(`El total del renglón de ${insumo} es negativo. Corrige el precio de la orden antes de recibirlo.`, 400)

async function getStaffSummary(staffId?: string | null, db: Prisma.TransactionClient = prisma) {
  if (!staffId) return null
  const staff = await db.staff.findUnique({
    where: { id: staffId },
    select: {
      id: true,
      firstName: true,
      lastName: true,
      email: true,
    },
  })

  if (!staff) return null

  const name = [staff.firstName, staff.lastName].filter(Boolean).join(' ').trim()

  return {
    id: staff.id,
    name: name || staff.email,
    email: staff.email,
  }
}

/** Siguiente consecutivo del negocio en el día: PO<fecha>-NNN. Se compara como número: como texto, `-999` queda después de `-1000`. */
async function generateOrderNumber(tx: Prisma.TransactionClient, venueId: string, instante: Date = new Date()): Promise<string> {
  // El día del folio es el del NEGOCIO, no el del servidor (producción corre en UTC: una orden de las 19:00 de México salía con el día
  // siguiente). La zona se lee aquí, dentro de la misma transacción y bajo el candado del folio (hz:7b93121d:D8).
  const venue = await tx.venue.findUnique({ where: { id: venueId }, select: { timezone: true } })
  const { anio, mes, dia } = relojDelNegocio(instante, zonaValida(venue?.timezone))
  const datePrefix = `PO${anio}${mes}${dia}`

  const [fila] = await tx.$queryRaw<{ ultimo: number | null }[]>(
    Prisma.sql`SELECT max(split_part("orderNumber", '-', 2)::int) AS ultimo FROM "PurchaseOrder"
      WHERE "venueId" = ${venueId} AND "orderNumber" ~ ${`^${datePrefix}-[0-9]+$`}`,
  )
  return `${datePrefix}-${String((fila?.ultimo ?? 0) + 1).padStart(3, '0')}`
}

/**
 * Crea una orden de compra con el siguiente número del negocio. El candado dura la transacción: dos
 * órdenes a la vez no leen el mismo último número, y si la creación falla el número no se gasta.
 * Las que esperan el candado retienen su conexión y cuentan en el timeout: por eso no son los defaults de Prisma (5 s y 2 s).
 */
export async function crearConNumeroDeOrden<T>(
  venueId: string,
  crear: (tx: Prisma.TransactionClient, orderNumber: string) => Promise<T>,
  instante?: Date,
): Promise<T> {
  return prisma.$transaction(tx => numerarEnTx(tx, venueId, crear, instante), { timeout: 15_000, maxWait: 5_000 })
}

/**
 * Lo mismo dentro de una transacción que ya existe (el reorden automático crea todas sus órdenes bajo su candado, D42).
 * `instante` es la hora con la que se fecha la orden: el folio toma su día de ESA hora, para que la orden y su folio nunca digan días
 * distintos aunque la preparación cruce la medianoche (hz:7b93121d:D8, Codex r1 #3). Sin él, es ahora.
 */
export async function numerarEnTx<T>(
  tx: Prisma.TransactionClient,
  venueId: string,
  crear: (tx: Prisma.TransactionClient, orderNumber: string) => Promise<T>,
  instante?: Date,
): Promise<T> {
  await apartarFolio(tx, venueId)
  return crear(tx, await generateOrderNumber(tx, venueId, instante))
}

/**
 * El candado del folio de la sucursal, hasta el fin de la transacción. Toda alta de orden lo toma antes de leer o escribir nada; el
 * reorden automático lo toma antes de revisar qué insumos ya tienen orden abierta, así una orden hecha a mano en ese momento ya se ve
 * o espera a que la automática quede guardada (D42, Codex r4 #3). Volver a tomarlo en la misma transacción no espera.
 */
export const llaveDelFolio = (venueId: string) => Prisma.sql`hashtextextended(${`purchase-order-number:${venueId}`}, 0)`

export async function apartarFolio(tx: Prisma.TransactionClient, venueId: string): Promise<void> {
  await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(${llaveDelFolio(venueId)})`)
}

type SaveResult<T> = { order: T; audit: LogActionParams[]; autoOrderChanged?: boolean }
type SaveIdentity = { venueId: string; kind: 'create' | 'edit' | 'fees' | 'close-remaining'; orderId?: string }

async function savePurchaseOrder<T extends { id: string }>(
  identity: SaveIdentity,
  { operationId, ...payload }: { operationId?: string },
  write: (tx: Prisma.TransactionClient) => Promise<SaveResult<T>>,
  afterCommit?: (order: T) => void,
): Promise<T> {
  const { venueId } = identity
  const result = await prisma.$transaction(
    async tx => {
      if (!operationId) return write(tx)

      const key = { venueId, operationId: operationId.toLowerCase() }
      const canonical = JSON.stringify({ ...identity, payload }, (_key, value) =>
        value && typeof value === 'object' && !Array.isArray(value)
          ? Object.fromEntries(
              Object.keys(value)
                .sort()
                .map(key => [key, value[key]]),
            )
          : value,
      )
      const requestHash = createHash('sha256').update(canonical).digest('hex')
      await tx.$executeRaw(
        Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${`purchase-order-operation:${venueId}:${key.operationId}`}, 0))`,
      )
      const previous = await tx.purchaseOrderOperation.findUnique({ where: { venueId_operationId: key } })
      if (previous) {
        if (previous.requestHash !== requestHash) {
          throw new AppError('Esta captura ya se guardó con otros datos. Ábrela de nuevo.', 409, true, 'PURCHASE_ORDER_OPERATION_CONFLICT')
        }
        const order = previous.result as T
        const exists = await tx.purchaseOrder.findUnique({ where: { id: order.id, venueId }, select: { id: true } })
        if (!exists) {
          throw new AppError('La orden que guardaste se eliminó después. Revisa la lista.', 409, true, 'PURCHASE_ORDER_OPERATION_DELETED')
        }
        return { order, audit: [], replayed: true, autoOrderChanged: false }
      }

      const saved = await write(tx)
      for (const entry of saved.audit) {
        const actor = normalizeLegacyActivityActor(entry.staffId, entry.data)
        await tx.activityLog.create({ data: { ...entry, ...actor, venueId } })
      }
      // ponytail: one response snapshot per successful save for the life of the venue. Review size before adding retention.
      await tx.purchaseOrderOperation.create({
        data: { ...key, requestHash, result: JSON.parse(JSON.stringify(saved.order)) },
      })
      return saved
    },
    identity.kind === 'create' ? { timeout: 15_000, maxWait: 5_000 } : undefined,
  )

  if (!('replayed' in result)) {
    if (!operationId) result.audit.forEach(entry => void logAction(entry))
    if (result.autoOrderChanged) broadcastPurchaseOrder(venueId, result.order.id)
    afterCommit?.(result.order)
  }
  return result.order
}

/**
 * El precio por unidad como sale en el correo al proveedor: con todos sus decimales (a lo más los 8 de la columna), y con 2 si no
 * tiene más. Antes se recortaba a 2 y un precio con descuento de $10.0151 salía «$10.02»: quien recalcula con el unitario cobraba
 * de más (D42, Codex r1 #5).
 */
export const precioUnitarioDelCorreo = (precio: Prisma.Decimal) => (precio.decimalPlaces() <= 2 ? precio.toFixed(2) : precio.toFixed())

/**
 * El importe del renglón en el correo: el que guarda la orden, al centavo. Con una sola cuenta de importes (D51: cada renglón al
 * centavo y el subtotal es su suma), lo que lee el proveedor renglón por renglón suma el subtotal: dos de 30 × $9.9099 se leen
 * $297.30 + $297.30 y el subtotal dice $594.60.
 */
export function totalDelRenglonEnElCorreo(item: { total: Prisma.Decimal }) {
  return item.total.toFixed(2)
}

/**
 * La unidad en que se COMPRÓ el renglón, para lo que lee el proveedor (correo y PDF): la presentación («Caja de 12»)
 * si la tiene, porque cantidad y precio están en cajas; si no, la unidad base abreviada («L», «kg»). `unit` sola es la
 * unidad base del insumo: «2 L» en un renglón de 2 cajas hacía que el proveedor surtiera 2 litros (hz:7b93121d:D1).
 * Mismo criterio que `unidadDelRenglon` del DASHBOARD.
 */
export function unidadDelRenglon(item: { unit: Unit; presentationName?: string | null }): string {
  return item.presentationName || getUnitAbbreviation(item.unit)
}

/** Lo que lee el correo de la orden al proveedor (alta del panel y «Mandar por correo» de la tablet, hz:99a60f18:D1). */
export const incluirParaElCorreo = {
  supplier: true,
  // En orden fijo: sin esto, recibir una parte los cambia de lugar y el mismo pedido parece otro (Codex r17 #1).
  items: { include: { rawMaterial: true, product: true }, orderBy: { id: 'asc' } },
  venue: { select: { name: true, address: true, city: true, state: true, zipCode: true, timezone: true } },
} satisfies Prisma.PurchaseOrderInclude

export type OrdenParaElCorreo = Prisma.PurchaseOrderGetPayload<{ include: typeof incluirParaElCorreo }>

/**
 * Los datos del correo de la orden al proveedor, sin mandarlo. `staff` es quien la manda (copia y respuesta van a su correo); sin
 * persona, la del reorden dice «Avoqado · Re-orden automático».
 */
export function datosDelCorreoDeLaOrden(
  po: OrdenParaElCorreo,
  staff: { firstName: string; lastName: string; email: string | null } | null,
) {
  const staffName = staff ? `${staff.firstName} ${staff.lastName}` : po.autoGenerated ? 'Avoqado · Re-orden automático' : 'N/A'
  // Si la orden pide otra dirección de entrega, esa; si no, la del negocio.
  const useCustomShipping = po.shippingAddressType === 'CUSTOM' && po.shippingAddress
  return {
    orderNumber: po.orderNumber,
    orderDate: po.orderDate.toISOString(),
    expectedDeliveryDate: po.expectedDeliveryDate?.toISOString() || null,
    venueTimezone: po.venue?.timezone ?? null,
    venueName: po.venue?.name || 'N/A',
    venueAddress: useCustomShipping ? po.shippingAddress! : po.venue?.address || 'N/A',
    venueCity: useCustomShipping ? po.shippingCity! : po.venue?.city || 'N/A',
    venueState: useCustomShipping ? po.shippingState! : po.venue?.state || 'N/A',
    venueZipCode: useCustomShipping ? po.shippingZipCode! : po.venue?.zipCode || 'N/A',
    supplierName: po.supplier.name,
    supplierContactName: po.supplier.contactName || null,
    supplierEmail: po.supplier.email?.trim() ?? '',
    staffName,
    staffEmail: staff?.email || '',
    // Con renglones de mercancía de reventa `rawMaterial` es null: el resolvedor da el nombre sea insumo o producto.
    items: po.items.map(item => ({
      name: resolveLineTarget(item).name,
      quantity: item.quantityOrdered.toNumber(),
      unit: unidadDelRenglon(item),
      unitPrice: precioUnitarioDelCorreo(item.unitPrice),
      total: totalDelRenglonEnElCorreo(item),
    })),
    subtotal: po.subtotal.toFixed(2),
    // null = orden por renglón: no hay una tasa única que imprimir y el correo dice «IVA estimado» (D8, spec §5.1).
    taxRate: ordenPorRenglon(po) ? null : po.taxRate.toNumber(),
    taxAmount: po.taxAmount.toFixed(2),
    commission:
      po.commission && po.commission.toNumber() > 0 ? { rate: po.commissionRate.toNumber(), amount: po.commission.toFixed(2) } : null,
    total: po.total.toFixed(2),
    notes: po.notes || null,
  }
}

/**
 * Helper function to send Purchase Order email (async, non-blocking)
 */
export async function sendPurchaseOrderEmailAsync(venueId: string, purchaseOrderId: string, staffId?: string): Promise<boolean> {
  // Declared outside try so it is accessible in the catch block for the email-failure audit log
  // `as`: se asigna dentro de la transacción y TypeScript, si no, la da por `null` en el catch.
  let po = null as OrdenParaElCorreo | null
  const conLaOrden = <T>(id: string, escribir: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> =>
    prisma.$transaction(async tx => {
      await bloquearParaElCorreo(tx, venueId, id)
      return escribir(tx)
    })
  try {
    // Se lee y se anota con la orden bloqueada: si alguien la cancela o la manda a mano en ese instante, es antes o después, nunca a la
    // mitad con datos viejos (hz:bac16d16:D1, Codex r3 #2 y #3).
    const listo = await conLaOrden(purchaseOrderId, async tx => {
      const orden = (po = await tx.purchaseOrder.findUnique({ where: { id: purchaseOrderId }, include: incluirParaElCorreo }))
      if (!orden) {
        logger.warn(`Purchase Order ${purchaseOrderId} not found for email sending`)
        return null
      }

      // La misma regla que «Mandar por correo» de la tablet y el MCP: ni un borrador (hz:77bc0e80:D45), ni una que alguien canceló o
      // rechazó antes de que saliera (D42, Codex r2 #1), ni la compra que ya trae la factura del proveedor.
      const motivo = orden.venueId === venueId ? await motivoSinCorreo(tx, orden) : 'DE_OTRA_SUCURSAL'
      if (motivo) {
        logger.info(`Purchase Order ${orden.orderNumber} (${orden.status}): supplier email skipped, ${motivo}`)
        return null
      }

      const staff = staffId
        ? await tx.staff.findUnique({ where: { id: staffId }, select: { firstName: true, lastName: true, email: true } })
        : null
      const datos = datosDelCorreoDeLaOrden(orden, staff)
      const requestHash = operationHash(datos)
      if (await tx.purchaseOrderEmail.findFirst({ where: { purchaseOrderId, requestHash }, select: { id: true } })) {
        logger.info(`Purchase Order ${orden.orderNumber}: supplier email skipped, already sent by hand`)
        return null
      }

      // hz:99a60f18:D1: el mismo registro que «Mandar por correo» de la tablet y el MCP, guardado ANTES de mandarlo: la ficha lo enseña y,
      // si quedó en duda, quien la creó lo termina desde ahí sin que al proveedor le llegue otro. Un `false` pudo salir: se queda en duda.
      // Si no se puede guardar, no sale (Codex r18 #4): la ficha dice que no se ha mandado y ahí se manda.
      const envio = await empezarEnvio(
        tx,
        venueId,
        { purchaseOrderId, staffId: staffId ?? null, to: datos.supplierEmail, orderVersion: orden.updatedAt, requestHash },
        { source: 'DASHBOARD' },
      )
      return { orden, datos, envio }
    })
    if (!listo) return false
    const { orden, datos, envio } = listo

    // A supplier email is free text typed by the venue, so it can be garbage.
    // Guarded at the caller so the legacy template in resend.service stays untouched. Queda anotado «no salió» para que la ficha lo diga.
    if (!isDeliverableRecipient(datos.supplierEmail, 'sendPurchaseOrderEmail', { orderNumber: orden.orderNumber })) {
      await conLaOrden(orden.id, tx =>
        terminarEnvio(tx, venueId, envio.id, { salio: false, motivo: DIRECCION_NO_VALIDA }, { source: 'DASHBOARD' }),
      )
      return false
    }
    const emailSent = await sendPurchaseOrderEmail(datos, llaveDeResend(envio))
    if (emailSent) {
      // Ya salió: si esto falla, la fila se queda en duda.
      await conLaOrden(orden.id, tx => terminarEnvio(tx, venueId, envio.id, { salio: true }, { source: 'DASHBOARD' })).catch(error =>
        logger.error(`No se pudo guardar cómo terminó el correo de la orden ${orden.id}:`, error),
      )
    }

    if (emailSent) {
      logger.info(`✅ Purchase Order email sent successfully for ${orden.orderNumber}`)
    } else {
      logger.warn(`⚠️ Purchase Order email sending failed for ${orden.orderNumber} (non-critical)`)
    }
    return emailSent
  } catch (error) {
    logger.error(`Error in sendPurchaseOrderEmailAsync for PO ${purchaseOrderId}:`, error)
    void logAction({
      staffId: null,
      venueId,
      action: 'PURCHASE_ORDER_EMAIL_FAILED',
      entity: 'PurchaseOrder',
      entityId: purchaseOrderId,
      data: {
        orderNumber: po?.orderNumber ?? null,
        supplierId: po?.supplierId ?? null,
        error: error instanceof Error ? error.message : String(error),
      },
    })
    // Don't throw - email failure should not affect PO creation
    return false
  }
}

/**
 * Get all purchase orders for a venue
 */
export function pendingPurchaseOrderWhere(search?: string): Prisma.PurchaseOrderWhereInput {
  return {
    autoGenerated: true,
    status: 'DRAFT',
    ...(search && {
      OR: [
        { orderNumber: { contains: search, mode: 'insensitive' } },
        { supplier: { name: { contains: search, mode: 'insensitive' } } },
        { items: { some: { rawMaterial: { name: { contains: search, mode: 'insensitive' } } } } },
      ],
    }),
  }
}

export const purchaseOrderEmailSelect = {
  emailStatus: true,
  failureReason: true,
  revision: true,
  uncertain: true,
} satisfies Prisma.PurchaseOrderDispatchSelect

export function purchaseOrderEmailView(
  dispatch: Prisma.PurchaseOrderDispatchGetPayload<{ select: typeof purchaseOrderEmailSelect }>,
  status: PurchaseOrderStatus,
) {
  const { emailStatus, failureReason, revision, uncertain } = dispatch
  if (status === 'CANCELLED') return null
  if (emailStatus === 'SENT' || emailStatus === 'DELIVERED') {
    return { state: 'SENT' as const, ...(emailStatus === 'DELIVERED' && { delivered: true as const }) }
  }
  if (status !== 'SENT' || emailStatus === 'STOPPED') return null
  if (emailStatus === 'SENDING') return { state: 'SENDING' as const, revision, canResend: true }
  const reason = failureReason === 'RECIPIENT' ? 'RECIPIENT' : 'SERVICE'
  return { state: 'FAILED' as const, revision, reason, uncertain }
}

export async function getPurchaseOrders(
  venueId: string,
  filters?: {
    status?: PurchaseOrderStatus[]
    supplierId?: string
    startDate?: Date
    endDate?: Date
    pending?: { skip: number; take: number; search?: string }
  },
  db: Prisma.TransactionClient = prisma,
): Promise<PurchaseOrder[]> {
  const where: Prisma.PurchaseOrderWhereInput = {
    venueId,
    ...(filters?.status && filters.status.length > 0 && { status: { in: filters.status } }),
    ...(filters?.supplierId && { supplierId: filters.supplierId }),
    ...(filters?.startDate && { orderDate: { gte: filters.startDate } }),
    ...(filters?.pending && pendingPurchaseOrderWhere(filters.pending.search)),
    ...(filters?.endDate && { orderDate: { lte: filters.endDate } }),
  }

  const supplier = { select: { id: true, name: true, contactName: true, email: true, phone: true } } as const
  // The unique tie-breaker keeps pages and exports stable when order dates are equal.
  const orderBy = [{ orderDate: 'desc' }, { id: 'desc' }] satisfies Prisma.PurchaseOrderOrderByWithRelationInput[]
  if (filters?.pending) {
    return db.purchaseOrder.findMany({
      where,
      orderBy,
      take: filters.pending.take,
      skip: filters.pending.skip,
      include: { supplier, _count: { select: { items: true } } },
    })
  }

  const orders = await db.purchaseOrder.findMany({
    where,
    orderBy,
    include: {
      supplier,
      dispatch: { select: purchaseOrderEmailSelect },
      items: {
        include: {
          rawMaterial: {
            select: {
              id: true,
              name: true,
              sku: true,
              unit: true,
              currentStock: true,
            },
          },
          // Un renglón puede ser mercancía de reventa en vez de insumo. Sin esto el
          // listado devuelve renglones anónimos (nombre y sku en null) para toda
          // orden de tienda de conveniencia.
          product: {
            select: {
              id: true,
              name: true,
              sku: true,
              unit: true,
            },
          },
        },
      },
    },
  })
  return orders.map(({ dispatch, ...order }) => {
    const email = dispatch && purchaseOrderEmailView(dispatch, order.status)
    return email ? { ...order, autoReorderReview: email } : order
  })
}

/**
 * Row count for the purchase-order export, using the SAME filters as `getPurchaseOrders`.
 *
 * It counts LINES, not orders, because the export ships one row per line — the cap governs
 * rows in the file, and an order-level count would wave through a 200-order file with 40,000
 * lines in it. The controller counts before building so it can refuse a file that would be
 * truncated; a truncated export reads as complete, which is the failure nobody reports.
 */
export async function countPurchaseOrdersForExport(
  venueId: string,
  filters?: {
    status?: PurchaseOrderStatus[]
    supplierId?: string
    startDate?: Date
    endDate?: Date
  },
): Promise<number> {
  return prisma.purchaseOrderItem.count({
    where: {
      purchaseOrder: {
        venueId,
        ...(filters?.status && filters.status.length > 0 && { status: { in: filters.status } }),
        ...(filters?.supplierId && { supplierId: filters.supplierId }),
        ...(filters?.startDate && { orderDate: { gte: filters.startDate } }),
        ...(filters?.endDate && { orderDate: { lte: filters.endDate } }),
      },
    },
  })
}

/**
 * Get a single purchase order by ID
 */
export async function getPurchaseOrder(
  venueId: string,
  purchaseOrderId: string,
  db: Prisma.TransactionClient = prisma,
): Promise<PurchaseOrder | null> {
  const purchaseOrder = await db.purchaseOrder.findFirst({
    where: {
      id: purchaseOrderId,
      venueId,
    },
    include: {
      supplier: true,
      items: {
        orderBy: { id: 'asc' },
        include: {
          rawMaterial: true,
          product: true, // renglón de mercancía de reventa: sin esto sale anónimo
        },
      },
    },
  })

  if (!purchaseOrder) return null

  const createdBy = await getStaffSummary(purchaseOrder.createdBy, db)

  return {
    ...purchaseOrder,
    // D8 (spec §5.1 «Al leer»): el desglose por tasa se calcula al leer, con el mismo juez que el PDF y el correo. Tasa a 4
    // decimales (como su columna) y dinero a 2, en texto: nada de float.
    ivaPorRenglon: ordenPorRenglon(purchaseOrder),
    ivaPorTasa: desgloseDeLaOrden(purchaseOrder).map(fila => ({
      tasa: fila.tasa.toFixed(4),
      base: fila.base.toFixed(2),
      importe: fila.importe.toFixed(2),
    })),
    // El IVA VIGENTE del artículo (aunque esté inactivo) para editar y «Duplicar»: el del insumo ya viene en `rawMaterial.ivaCompra`;
    // el del producto se traduce de su IVA de ventas.
    items: purchaseOrder.items.map(item => ({
      ...item,
      product: item.product && { ...item.product, ivaCompraTraducido: ivaDeCompraDelProducto(item.product.ivaTratamiento) },
    })),
    createdById: purchaseOrder.createdById || purchaseOrder.createdBy || null,
    createdBy,
  } as any
}

/**
 * Create a new purchase order
 */
/**
 * Congela la presentación de compra en cada renglón ("50 cajas de huevo").
 *
 * El factor se copia AL MOMENTO DE LA COMPRA a `PurchaseOrderItem.presentationFactor`
 * (snapshot): si mañana alguien corrige "caja = 12 conos" a 12.5, las órdenes
 * viejas siguen valuadas con el factor que realmente se pagó. Sin snapshot, un
 * ajuste de configuración reescribiría el costo histórico del inventario.
 *
 * Cuando hay presentación, `unit` se guarda como la unidad BASE del insumo — el
 * enum `Unit` no puede expresar "caja", y quien lee el renglón se guía por
 * `presentationName`. La recepción ignora `unit` si hay factor (ver
 * `purchasedQuantityInBaseUnit`).
 *
 * Un renglón SIN `presentationName` no toca nada: factor `null` → camino de hoy.
 */
async function resolvePresentationSnapshots(
  venueId: string,
  // `rawMaterialId` es opcional porque un renglón puede ser mercancía de reventa.
  // Las presentaciones de compra son exclusivas de insumos (el esquema Zod rechaza
  // una presentación en un renglón de producto), así que esos renglones se ignoran.
  items: Array<{ rawMaterialId?: string; presentationName?: string }>,
  db: Prisma.TransactionClient = prisma,
): Promise<Map<number, { name: string; factor: Decimal; baseUnit: Unit }>> {
  const snapshots = new Map<number, { name: string; factor: Decimal; baseUnit: Unit }>()
  const withPresentation = items
    .map((item, index) => ({ item, index }))
    .filter((x): x is { item: { rawMaterialId: string; presentationName?: string }; index: number } =>
      Boolean(x.item.presentationName && x.item.rawMaterialId),
    )
  if (withPresentation.length === 0) return snapshots

  const rows = await db.rawMaterialPresentation.findMany({
    where: {
      venueId,
      rawMaterialId: { in: [...new Set(withPresentation.map(({ item }) => item.rawMaterialId))] },
    },
    select: { rawMaterialId: true, name: true, factorToBase: true, rawMaterial: { select: { name: true, unit: true } } },
  })

  for (const { item, index } of withPresentation) {
    const name = item.presentationName!.trim()
    const match = rows.find(r => r.rawMaterialId === item.rawMaterialId && r.name === name)
    if (!match) {
      const available = rows.filter(r => r.rawMaterialId === item.rawMaterialId).map(r => r.name)
      throw new AppError(
        available.length > 0
          ? `La presentación "${name}" no existe para este insumo. Disponibles: ${available.join(', ')}`
          : `Este insumo no tiene presentaciones configuradas; no se puede comprar en "${name}"`,
        400,
      )
    }
    const factor = new Decimal(match.factorToBase)
    if (!factor.isFinite() || factor.lte(0)) {
      throw new AppError(`La presentación "${name}" tiene un factor inválido`, 400)
    }
    snapshots.set(index, { name, factor, baseUnit: match.rawMaterial.unit })
  }

  return snapshots
}

async function checkDuplicatePurchaseOrder(
  tx: Prisma.TransactionClient,
  venueId: string,
  supplierId: string,
  items: Prisma.PurchaseOrderItemCreateWithoutPurchaseOrderInput[],
  allowDuplicateOf: string[] = [],
) {
  const lines = JSON.stringify(
    items.map(item => ({
      material: item.rawMaterial?.connect?.id,
      product: item.product?.connect?.id,
      quantity: item.quantityOrdered,
      unit: item.unit,
      price: item.unitPrice,
      presentation: item.presentationName,
    })),
  )
  const since = new Date(Date.now() - 30 * 60 * 1000)
  // Compare the full multiset in Postgres using the same precision as the stored lines.
  const matches = await tx.$queryRaw<Pick<PurchaseOrder, 'id' | 'orderNumber' | 'createdAt'>[]>`
    WITH requested AS (
      SELECT jsonb_agg(line ORDER BY line) AS lines
      FROM jsonb_to_recordset(${lines}::jsonb) AS item (
        material text, product text, quantity numeric(12,3), unit text, price numeric(14,8),
        presentation text
      )
      CROSS JOIN LATERAL (SELECT jsonb_build_array(material, product, quantity, unit, price, presentation) AS line) row
    )
    SELECT po.id, po."orderNumber", po."createdAt"
    FROM "PurchaseOrder" po CROSS JOIN requested
    WHERE po."venueId" = ${venueId} AND po."supplierId" = ${supplierId}
      AND po."createdInDashboard"
      ${allowDuplicateOf.length ? Prisma.sql`AND po.id NOT IN (${Prisma.join(allowDuplicateOf)})` : Prisma.empty}
      AND po."createdAt" >= ${utcTs(since)}
      AND po.status IN ('CONFIRMED', 'SHIPPED', 'PARTIAL', 'RECEIVED')
      AND requested.lines = (
        SELECT jsonb_agg(line ORDER BY line)
        FROM "PurchaseOrderItem" item
        CROSS JOIN LATERAL (
          -- Lo pedido al principio: una orden de 10 cerrada a 9 sigue siendo «la misma» que otra de 10 (hz:5e629f81:D1).
          SELECT jsonb_build_array(item."rawMaterialId", item."productId",
            COALESCE(item."quantityOrderedOriginal", item."quantityOrdered"), item.unit,
            item."unitPrice", item."presentationName") AS line
        ) row
        WHERE item."purchaseOrderId" = po.id
      )
    ORDER BY po."createdAt" DESC, po.id DESC
    LIMIT 100
  `
  const [existing] = matches
  if (existing) {
    // The panel lists every one of these before offering «create another»: nothing is confirmed unseen (100 = what
    // `allowDuplicateOf` accepts).
    throw new ConflictError(`La orden ${existing.orderNumber} tiene los mismos renglones de este proveedor.`, 'PURCHASE_ORDER_DUPLICATE', {
      ...existing,
      alsoMatching: matches.slice(1).map(({ id, orderNumber }) => ({ id, orderNumber })),
    })
  }
}

/**
 * D8: ¿la petición va por renglón? Todos los renglones traen `ivaCompra` (por renglón) o ninguno (cabecera, como D51).
 * El servicio no confía en que el esquema del panel haya corrido (el asistente del chat y otras rutas internas no pasan por él):
 * una mezcla o un valor fuera de IVA_16, IVA_0 y EXENTO se rechaza con 400 antes de escribir. Alta y edición lo usan igual.
 */
function ivaPorRenglonDeLaPeticion(items: Array<{ ivaCompra?: string | null }>): boolean {
  const conIva = items.filter(item => item.ivaCompra)
  if (conIva.length > 0 && conIva.length < items.length) {
    throw new AppError('Todos los renglones deben traer su IVA de compra, o ninguno.', 400)
  }
  const invalido = conIva.find(item => !esIvaCompra(item.ivaCompra))
  if (invalido) {
    throw new AppError(`El IVA de compra «${invalido.ivaCompra}» no es válido. Usa ${IVAS_DE_COMPRA.join(', ')}.`, 400)
  }
  return conIva.length > 0
}

/**
 * Deactivating a supplier is the ONLY real way to stop buying from them: deleting one is impossible the moment it has an order
 * (deleteSupplier refuses), so if this gate does not check `active`, the deactivation means nothing and we keep buying from someone
 * who should no longer supply us. A different message from "not found": whoever keys the order in has to be able to tell a wrong id
 * apart from a purchasing decision.
 */
function exigirProveedorActivo(supplier: Pick<Supplier, 'name' | 'active' | 'deletedAt'>): void {
  if (!supplier.active || supplier.deletedAt) {
    throw new AppError(`El proveedor "${supplier.name}" está dado de baja. Reactívalo en Proveedores si quieres volver a comprarle.`, 400)
  }
}

function exigirOrdenMinima(supplier: Pick<Supplier, 'minimumOrder'>, total: Decimal): void {
  if (supplier.minimumOrder && total.lessThan(supplier.minimumOrder)) {
    throw new AppError(
      `El total de la orden ($${total.toFixed(2)}) queda bajo la Orden Mínima de este proveedor ($${supplier.minimumOrder.toFixed(2)}). Agrega más producto o cambia su Orden Mínima en Inventario > Proveedores.`,
      400,
    )
  }
}

export async function createPurchaseOrder(
  venueId: string,
  data: CreatePurchaseOrderDto,
  staffId?: string,
  origin: 'dashboard' | 'internal' = 'internal',
  // hz:7b93121d:D2: el asistente pide rechazar una unidad que no cuadra con el artículo; el panel y la API guardan la que llega.
  // `fuente` deja en la auditoría de dónde vino el alta (hz:99a60f18:D1).
  opciones: { rechazarUnidadIncompatible?: boolean; fuente?: 'MOBILE' } = {},
): Promise<PurchaseOrder> {
  if (data.expectedStaffId && data.expectedStaffId !== staffId) {
    throw new ConflictError('Cambió la cuenta. Vuelve a entrar con la cuenta que inició la orden.', 'PURCHASE_ORDER_ACTOR_CHANGED')
  }
  const fromDashboard = origin === 'dashboard'
  const porRenglon = ivaPorRenglonDeLaPeticion(data.items)
  const prepare = async (db: Prisma.TransactionClient = prisma) => {
    // Verify supplier exists and belongs to venue
    const supplier = await db.supplier.findFirst({
      where: {
        id: data.supplierId,
        venueId,
      },
    })

    if (!supplier) {
      throw new AppError(`Supplier with ID ${data.supplierId} not found`, 404)
    }

    exigirProveedorActivo(supplier)

    await verificarRenglonesDelVenue(venueId, data.items, db, opciones)

    const commissionRate = tasaComoSeGuarda(data.commissionRate || 0)

    // D8: el modo lo dice la petición. Todos los renglones con `ivaCompra` → por renglón (se ignora `data.taxRate`; la cabecera
    // guarda la tasa derivada para los lectores viejos); ninguno → D51 tal cual, con la tasa de cabecera.
    const tasaDeCabecera = tasaComoSeGuarda(data.taxRate ?? 0.16) // `??`: el 0 del IVA apagado es una tasa válida (hz:b269897f:D3)
    const porLinea = porRenglon
      ? calcularTotalesPorRenglon(
          data.items.map(item => ({ ...item, ivaCompra: item.ivaCompra as IvaCompra })),
          commissionRate,
        )
      : undefined
    // Calculate totals (con cada renglón como se guarda: D51). Misma fórmula que al editar y que al cambiar impuestos.
    const totales = porLinea ?? calcularTotalesDeOrden(subtotalDeRenglones(data.items), tasaDeCabecera, commissionRate)
    const taxRate = porLinea?.taxRate ?? tasaDeCabecera
    const overflow = purchaseOrderHeaderOverflow(totales)
    if (overflow) throw new AppError(overflow, 400)
    const { subtotal: subtotalAlCentavo, taxAmount, commission, totalAmount } = totales

    exigirOrdenMinima(supplier, totalAmount)

    // Resolver ANTES de crear nada: una presentación inexistente debe abortar la
    // orden completa, no dejarla a medias.
    const presentationSnapshots = await resolvePresentationSnapshots(venueId, data.items, db)

    return { subtotalAlCentavo, taxRate, taxAmount, commissionRate, commission, totalAmount, presentationSnapshots }
  }
  const prepared = data.operationId ? undefined : await prepare()

  return savePurchaseOrder(
    { venueId, kind: 'create' },
    data,
    async tx => {
      const { subtotalAlCentavo, taxRate, taxAmount, commissionRate, commission, totalAmount, presentationSnapshots } =
        prepared ?? (await prepare(tx))
      const items = data.items.map((item, index) => {
        const presentation = presentationSnapshots.get(index)
        return {
          ...(item.rawMaterialId ? { rawMaterial: { connect: { id: item.rawMaterialId } } } : {}),
          ...(item.productId ? { product: { connect: { id: item.productId } } } : {}),
          quantityOrdered: item.quantityOrdered,
          // A purchase presentation uses the base unit plus its frozen name and factor.
          unit: presentation?.baseUnit ?? (item.unit as Unit),
          unitPrice: item.unitPrice,
          total: importeDelRenglon(item),
          quantityReceived: 0,
          presentationName: presentation?.name ?? null,
          presentationFactor: presentation?.factor ?? null,
          // D8: sólo por renglón; en cabecera el campo no viaja (queda NULL) y la orden es idéntica a la de D51.
          ...(porRenglon ? { ivaCompra: item.ivaCompra } : {}),
        }
      })
      const expectedDeliveryDate = data.expectedDeliveryDate ? new Date(data.expectedDeliveryDate) : undefined
      if (fromDashboard) {
        // Los borradores del panel anterior también deben terminar de guardar antes de que otra alta busque iguales.
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`purchase-order-confirm:${venueId}:${data.supplierId}`}, 0))`
        if (data.status === PurchaseOrderStatus.CONFIRMED && data.operationId) {
          await checkDuplicatePurchaseOrder(tx, venueId, data.supplierId, items, data.allowDuplicateOf)
        }
      }
      await apartarFolio(tx, venueId)
      const orderNumber = await generateOrderNumber(tx, venueId)
      const order = await tx.purchaseOrder.create({
        data: {
          venueId,
          supplierId: data.supplierId,
          orderNumber,
          orderDate: new Date(data.orderDate),
          expectedDeliveryDate,
          status: data.status ?? PurchaseOrderStatus.DRAFT,
          subtotal: subtotalAlCentavo,
          taxRate,
          taxAmount,
          commissionRate,
          commission,
          total: totalAmount,
          notes: data.notes,
          createdBy: staffId,
          createdInDashboard: fromDashboard,
          // Shipping address fields
          shippingAddressType: data.shippingAddressType || 'VENUE',
          shippingAddress: data.shippingAddress,
          shippingCity: data.shippingCity,
          shippingState: data.shippingState,
          shippingZipCode: data.shippingZipCode,
          items: { create: items },
        },
        include: {
          supplier: true,
          items: {
            orderBy: { id: 'asc' },
            include: {
              rawMaterial: true,
              product: true, // renglón de mercancía de reventa: sin esto sale anónimo
            },
          },
        },
      })
      const audit: LogActionParams[] = [
        {
          staffId,
          venueId,
          action: 'PURCHASE_ORDER_CREATED',
          entity: 'PurchaseOrder',
          entityId: order.id,
          data: {
            orderNumber,
            supplierId: order.supplierId,
            ...(opciones.fuente && { source: opciones.fuente, renglones: order.items.length, total: Number(order.total) }),
          },
        },
      ]
      if (data.status === PurchaseOrderStatus.CONFIRMED) {
        audit.push(purchaseOrderUpdatedAudit(venueId, order, PurchaseOrderStatus.DRAFT, false, staffId))
      }
      return { order, audit }
    },
    // Un borrador todavía no es un pedido: su correo sale al volverse orden (`updatePurchaseOrder`, hz:77bc0e80:D45).
    order => {
      if (data.status === PurchaseOrderStatus.CONFIRMED) void sendPurchaseOrderEmailAsync(venueId, order.id, staffId)
    },
  )
}

function purchaseLineKey(item: {
  rawMaterialId?: string | null
  productId?: string | null
  quantityOrdered: number | Decimal
  unit: string
  unitPrice: number | Decimal
  presentationName?: string | null
}): string {
  return JSON.stringify([
    item.rawMaterialId ?? null,
    item.productId ?? null,
    new Decimal(item.quantityOrdered).toFixed(3, Decimal.ROUND_HALF_UP),
    item.unit,
    new Decimal(item.unitPrice).toFixed(8, Decimal.ROUND_HALF_UP),
    item.presentationName ?? null,
  ])
}

/** Mientras está en uno de éstos, el proveedor no sabe de la orden. Al salir de aquí le llega el correo, una vez (hz:77bc0e80:D45). */
const AUN_NO_ES_PEDIDO: PurchaseOrderStatus[] = [
  PurchaseOrderStatus.DRAFT,
  PurchaseOrderStatus.PENDING_APPROVAL,
  PurchaseOrderStatus.REJECTED,
  PurchaseOrderStatus.APPROVED,
]

/**
 * Update a purchase order
 */
export async function updatePurchaseOrder(
  venueId: string,
  purchaseOrderId: string,
  data: UpdatePurchaseOrderDto,
  staffId?: string,
): Promise<PurchaseOrder> {
  // D8: el modo (por renglón o cabecera) lo dice la petición; una mezcla o un IVA inválido se rechaza antes de escribir.
  const porRenglon = data.items ? ivaPorRenglonDeLaPeticion(data.items) : false
  let seVolvioPedido = false
  const guardar = async (tx: Prisma.TransactionClient) => {
    // Reorder confirmation reads open lines under the same lock.
    if (data.items || data.status) await apartarFolio(tx, venueId)
    // 🔴 La orden se bloquea ANTES de leer lo que decide los totales y de borrar sus renglones (hz:a66e7173:D1 y D51): es
    // el mismo candado con que entra toda recepción (orden → renglón). Al revés (renglones → orden) una recepción a la vez
    // se trababa con esta edición (40P01). Y leídas sin candado, las tasas que otra persona cambiaba en medio se perdían.
    const existingOrder = await bloquearOrden(tx, venueId, purchaseOrderId, data.version)
    // El PUT también puede cancelar: el mismo candado que «Cancelar orden» (hz:5e629f81:D1).
    if (data.status === PurchaseOrderStatus.CANCELLED && existingOrder.status !== PurchaseOrderStatus.CANCELLED) {
      await exigirSinMercanciaParaCancelar(tx, purchaseOrderId)
    }

    if (
      existingOrder.autoGenerated &&
      ((existingOrder.status === PurchaseOrderStatus.CANCELLED && !existingOrder.approvedAt) ||
        existingOrder.status === PurchaseOrderStatus.DRAFT ||
        data.status === PurchaseOrderStatus.DRAFT ||
        data.status === PurchaseOrderStatus.PENDING_APPROVAL ||
        data.status === PurchaseOrderStatus.APPROVED ||
        data.status === PurchaseOrderStatus.REJECTED)
    ) {
      throw new AppError('Esta orden automática se gestiona desde su ficha. Si está cancelada, ejecuta el reorden para preparar otra.', 409)
    }

    // Prevent editing received orders (except for undoing receive: RECEIVED → SHIPPED)
    if (existingOrder.status === PurchaseOrderStatus.RECEIVED && data.status !== PurchaseOrderStatus.SHIPPED) {
      throw new AppError(`Cannot edit purchase order with status ${existingOrder.status}`, 400)
    }

    let updateData: Prisma.PurchaseOrderUpdateInput = {
      status: data.status,
      expectedDeliveryDate: data.expectedDeliveryDate && new Date(data.expectedDeliveryDate),
      notes: data.notes,
    }

    // El panel nuevo manda null para un renglón nuevo; el anterior omite el campo en todos.
    const legacyEdit = data.items?.every(item => item.id === undefined)
    const replaceItems =
      data.items &&
      (data.items.length !== existingOrder.items.length ||
        data.items.some((item, index) => {
          const saved = existingOrder.items[index]
          const sameLine = legacyEdit || item.id === saved.id
          // D8: el mismo renglón también en su IVA. Sin `ivaCompra` (pestaña anterior) no se compara: una edición vieja que no
          // cambió nada no toca los renglones; con él, un valor distinto del guardado (o un NULL de cabecera) es un cambio.
          const mismoIva = !item.ivaCompra || item.ivaCompra === saved.ivaCompra
          return !sameLine || purchaseLineKey(item) !== purchaseLineKey(saved) || !mismoIva
        }))
        ? data.items
        : undefined
    const savedById = new Map(existingOrder.items.map(item => [item.id, item]))
    const presentationKey = (materialId: string | null | undefined, name: string | null | undefined) =>
      JSON.stringify([materialId, name?.trim()])
    const legacyPresentations =
      legacyEdit && replaceItems
        ? new Map(
            existingOrder.items
              .filter(item => item.rawMaterialId && item.presentationName && item.presentationFactor)
              .map(item => [presentationKey(item.rawMaterialId, item.presentationName), item]),
          )
        : undefined
    const retainedPresentations = replaceItems?.map(item => {
      if (!item.id) return legacyPresentations?.get(presentationKey(item.rawMaterialId, item.presentationName))
      const saved = savedById.get(item.id)
      if (!saved) throw new AppError('El renglón está repetido o no pertenece a esta orden.', 400)
      savedById.delete(item.id)
      if (
        saved.presentationFactor &&
        saved.rawMaterialId === item.rawMaterialId &&
        saved.presentationName === item.presentationName?.trim()
      ) {
        return saved
      }
    })
    let updatedPresentationSnapshots: Awaited<ReturnType<typeof resolvePresentationSnapshots>> | undefined
    if (replaceItems) {
      await verificarRenglonesDelVenue(venueId, replaceItems, tx)
      updatedPresentationSnapshots = await resolvePresentationSnapshots(
        venueId,
        replaceItems.map((item, index) => (retainedPresentations?.[index] ? {} : item)),
        tx,
      )

      // 🔴 Reemplazar los renglones los BORRA y los recrea con ids nuevos, y eso corta
      // en silencio la liga con lo que ya entró a la bodega: los `StockBatch` de los
      // insumos y los `InventoryMovement` de la mercancía quedan con su
      // `purchaseOrderItemId` en NULL, mientras `quantityReceived` vuelve a 0. La orden
      // queda diciendo "no he recibido nada" con la mercancía ya en el almacén, así que
      // volver a recibirla la cuenta DOS VECES. Editar cantidades y precios de lo que ya
      // llegó tampoco tiene sentido de negocio: lo que llegó, llegó.
      // D8: también cuenta un renglón ya marcado (Dañado, No procesado…) aunque no haya recibido nada: cambiar su IVA (o cualquier
      // renglón) lo recrearía en PENDIENTE y borraría esa decisión de la recepción.
      const conRecepciones = existingOrder.items.filter(
        i => new Decimal(i.quantityReceived).greaterThan(0) || i.receiveStatus !== PurchaseOrderItemStatus.PENDING,
      )
      if (conRecepciones.length > 0) {
        throw new AppError(
          `Esta orden ya tiene ${conRecepciones.length} renglón(es) con recepción registrada y sus renglones no se pueden reemplazar. ` +
            `Ajusta la cantidad recibida desde la recepción del renglón, o cancela la orden y crea una nueva.`,
          400,
        )
      }

      const subtotal = subtotalDeRenglones(replaceItems)

      // 🔴 La COMISIÓN también entra en el total. Aquí se calculaba
      // `subtotal + impuesto` a secas, así que editar los renglones de una orden con
      // comisión le BORRABA la comisión del total en silencio: el documento dejaba de
      // cuadrar consigo mismo y el proveedor recibía un total menor al pactado.
      // Al crear sí se sumaba (ver `createPurchaseOrder`); que los dos caminos
      // calcularan distinto es la causa raíz, por eso ahora se calcula igual.
      // D8: por renglón (todos con `ivaCompra`) la cuenta sale de cada renglón y la cabecera guarda la tasa derivada para los
      // lectores viejos; sin `ivaCompra`, D51 tal cual con la tasa de la orden.
      const porLinea = porRenglon
        ? calcularTotalesPorRenglon(
            replaceItems.map(item => ({ ...item, ivaCompra: item.ivaCompra as IvaCompra })),
            existingOrder.commissionRate,
          )
        : undefined
      const totales = porLinea ?? calcularTotalesDeOrden(subtotal, existingOrder.taxRate, existingOrder.commissionRate)
      const overflow = purchaseOrderHeaderOverflow(totales)
      if (overflow) throw new AppError(overflow, 400)

      updateData = {
        ...updateData,
        ...(porLinea ? { taxRate: porLinea.taxRate } : {}),
        subtotal: totales.subtotal,
        taxAmount: totales.taxAmount,
        commission: totales.commission,
        total: totales.totalAmount,
      }

      await tx.purchaseOrderItem.deleteMany({ where: { purchaseOrderId } })
    }

    const actualizada = await tx.purchaseOrder.update({
      where: { id: purchaseOrderId, venueId, ...(existingOrder.autoGenerated && { status: existingOrder.status }) },
      data: replaceItems
        ? {
            ...updateData,
            items: {
              create: replaceItems.map((item, index) => {
                const itemTotal = importeDelRenglon(item)
                // El update BORRA y recrea los renglones: sin esto se perdería el
                // snapshot y la orden se recibiría con la conversión apagada.
                const presentation = updatedPresentationSnapshots?.get(index)
                const saved = retainedPresentations?.[index]
                return {
                  // Insumo de cocina O producto de reventa, igual que al crear. Antes
                  // esto conectaba SIEMPRE `rawMaterial`, así que editar una orden de
                  // tienda de conveniencia se llevaba sus renglones por delante.
                  ...(item.rawMaterialId ? { rawMaterial: { connect: { id: item.rawMaterialId } } } : {}),
                  ...(item.productId ? { product: { connect: { id: item.productId } } } : {}),
                  quantityOrdered: item.quantityOrdered,
                  unit: saved?.unit ?? presentation?.baseUnit ?? (item.unit as Unit),
                  unitPrice: item.unitPrice,
                  total: itemTotal,
                  quantityReceived: 0,
                  presentationName: saved?.presentationName ?? presentation?.name ?? null,
                  presentationFactor: saved?.presentationFactor ?? presentation?.factor ?? null,
                  // D8: el renglón recreado lleva su IVA sólo en una orden por renglón; en cabecera, NULL explícito (D51).
                  ivaCompra: porRenglon ? item.ivaCompra : null,
                }
              }),
            },
          }
        : updateData,
      include: {
        supplier: true,
        items: {
          orderBy: { id: 'asc' },
          include: {
            rawMaterial: true,
            product: true, // renglón de mercancía de reventa: sin esto sale anónimo
          },
        },
      },
    })
    // «Crear Orden» desde un borrador pide lo mismo que al crearla de una vez.
    seVolvioPedido = AUN_NO_ES_PEDIDO.includes(existingOrder.status) && SE_MANDA.includes(actualizada.status)
    if (seVolvioPedido && existingOrder.status === PurchaseOrderStatus.DRAFT) {
      exigirProveedorActivo(actualizada.supplier)
      exigirOrdenMinima(actualizada.supplier, actualizada.total)
    }
    return {
      order: actualizada,
      audit: [purchaseOrderUpdatedAudit(venueId, actualizada, existingOrder.status, !!replaceItems, staffId)],
      autoOrderChanged: actualizada.autoGenerated && actualizada.status !== existingOrder.status,
    }
  }
  return savePurchaseOrder({ venueId, kind: 'edit', orderId: purchaseOrderId }, data, guardar, order => {
    if (seVolvioPedido) void sendPurchaseOrderEmailAsync(venueId, order.id, staffId)
  })
}

function purchaseOrderUpdatedAudit(
  venueId: string,
  order: PurchaseOrder,
  estadoAnterior: PurchaseOrderStatus,
  renglonesReemplazados: boolean,
  staffId?: string,
): LogActionParams {
  return {
    staffId,
    venueId,
    action: 'PURCHASE_ORDER_UPDATED',
    entity: 'PurchaseOrder',
    entityId: order.id,
    data: { orderNumber: order.orderNumber, estadoAnterior, estadoNuevo: order.status, renglonesReemplazados },
  }
}

/**
 * Delete a purchase order (DRAFT only)
 */
export async function deletePurchaseOrder(venueId: string, purchaseOrderId: string): Promise<PurchaseOrder> {
  // D51 (Codex r1 #4): la orden primero y después sus renglones, como editar y recibir. Al revés (renglones → orden), «Eliminar»
  // y «Guardar» sobre el mismo borrador se esperaban uno al otro y Postgres abortaba uno (40P01). Y el estado se revisa ya con
  // la orden bloqueada: leído antes, una orden que alguien acababa de enviar se borraba como borrador.
  const existingOrder = await prisma.$transaction(async tx => {
    const orden = await bloquearOrden(tx, venueId, purchaseOrderId)
    if (orden.autoGenerated) {
      throw new AppError('Las órdenes del reorden se cancelan desde su ficha en el panel.', 409)
    }
    if (orden.status !== PurchaseOrderStatus.DRAFT) {
      throw new AppError('Only DRAFT purchase orders can be deleted', 400)
    }
    await tx.purchaseOrderItem.deleteMany({ where: { purchaseOrderId } })
    await tx.purchaseOrder.delete({ where: { id: purchaseOrderId } })
    return orden
  })

  logAction({
    staffId: getContext()?.userId,
    venueId,
    action: 'PURCHASE_ORDER_DELETED',
    entity: 'PurchaseOrder',
    entityId: purchaseOrderId,
    data: { orderNumber: existingOrder.orderNumber },
  })

  return existingOrder as any
}

/**
 * Una orden del reorden automático se envía sólo con su «Enviar al proveedor», que crea el despacho (el correo y «Reenviar correo»).
 * Por la autorización genérica quedaba Aprobada → «Enviada» sin despacho y el proveedor nunca recibía el correo (hz:db2bd45c:D4).
 */
export function rechazarSiEsDelReordenAutomatico(order: Pick<PurchaseOrder, 'autoGenerated'>): void {
  if (order.autoGenerated) {
    throw new AppError('Esta orden la preparó el reorden automático: revísala y envíala desde su ficha con «Enviar al proveedor».', 409)
  }
}

/**
 * Approve a purchase order (change status to APPROVED)
 * @deprecated Use purchaseOrderWorkflow.service.approvePurchaseOrder instead
 */
export async function approvePurchaseOrder(venueId: string, purchaseOrderId: string, staffId?: string): Promise<PurchaseOrder> {
  const order = await prisma.purchaseOrder.findFirst({
    where: {
      id: purchaseOrderId,
      venueId,
    },
  })

  if (!order) {
    throw new AppError(`Purchase order not found`, 404)
  }
  rechazarSiEsDelReordenAutomatico(order)

  // Allow approval from DRAFT or PENDING_APPROVAL
  const allowedStatuses = [PurchaseOrderStatus.DRAFT, PurchaseOrderStatus.PENDING_APPROVAL] as PurchaseOrderStatus[]
  if (!allowedStatuses.includes(order.status)) {
    throw new AppError(`Can only approve orders with status DRAFT or PENDING_APPROVAL`, 400)
  }

  const updatedOrder = await prisma.purchaseOrder.update({
    where: { id: purchaseOrderId, venueId, status: order.status },
    data: {
      status: PurchaseOrderStatus.APPROVED,
      approvedBy: staffId,
      approvedAt: new Date(),
    },
    include: {
      supplier: true,
      items: {
        include: {
          rawMaterial: true,
          product: true, // renglón de mercancía de reventa: sin esto sale anónimo
        },
      },
    },
  })

  logAction({
    staffId,
    venueId,
    action: 'PURCHASE_ORDER_APPROVED',
    entity: 'PurchaseOrder',
    entityId: updatedOrder.id,
    data: { orderNumber: updatedOrder.orderNumber },
  })

  if (updatedOrder.autoGenerated) broadcastPurchaseOrder(venueId, purchaseOrderId)
  return updatedOrder as any
}

/**
 * Receive a purchase order (mark items as received and update stock)
 */
const preparedInvoiceSelection = {
  where: { inventoryPreparedAt: { not: null } },
  take: 1,
  select: { id: true },
} as const

function assertInvoicePurchaseApproved(
  order: Pick<PurchaseOrder, 'status' | 'approvedBy' | 'approvedAt'> & { invoices: { id: string }[] },
) {
  if (
    order.invoices?.length &&
    (!order.approvedBy ||
      !order.approvedAt ||
      ([PurchaseOrderStatus.DRAFT, PurchaseOrderStatus.PENDING_APPROVAL, PurchaseOrderStatus.REJECTED] as PurchaseOrderStatus[]).includes(
        order.status,
      ))
  )
    throw new AppError('La compra preparada desde XML debe ser autorizada antes de recibir mercancía.', 409)
}

export function receivePurchaseOrder(...a: Parameters<typeof recibirOrdenUnaVez>): Promise<PurchaseOrder> {
  return repetirSiCambioElModo(() => recibirOrdenUnaVez(...a))
}

async function recibirOrdenUnaVez(
  venueId: string,
  purchaseOrderId: string,
  data: ReceivePurchaseOrderDto,
  staffId?: string,
): Promise<PurchaseOrder> {
  const order = await prisma.purchaseOrder.findFirst({
    where: {
      id: purchaseOrderId,
      venueId,
    },
    include: {
      invoices: preparedInvoiceSelection,
      items: {
        include: {
          rawMaterial: true,
          // Se carga sólo para poder nombrar el producto en el mensaje de rechazo:
          // este camino no recibe mercancía de reventa.
          product: { select: { name: true } },
        },
      },
    },
  })

  if (!order) {
    throw new AppError(`Purchase order not found`, 404)
  }

  const allowedStatuses = [PurchaseOrderStatus.CONFIRMED, PurchaseOrderStatus.SHIPPED, PurchaseOrderStatus.PARTIAL] as PurchaseOrderStatus[]
  // Con lo que vio quien capturó (`quantityReceivedBefore`, dirección 1) en CUALQUIER renglón, la autorización, el estado y el tope de
  // TODOS los renglones se revisan bajo el candado DESPUÉS del cruce: un cruce siempre sale 409 «La orden cambió», nunca el error de una
  // lectura de antes (Codex r6 #6: un renglón sin «vi» que ya no cabe, o la compra del XML sin autorizar, lo tapaban). Sin ese dato
  // (cliente viejo), todo como `develop` (Codex r5 #1). Este POST no lee `Idempotency-Key` (r5 #6/#7): el reintento con «vi» choca solo.
  const conVi = data.items.some(i => i.quantityReceivedBefore != null)
  if (!conVi) assertInvoicePurchaseApproved(order)
  const estadoInvalido = (status: PurchaseOrderStatus) =>
    new AppError(`Can only receive orders with status CONFIRMED, SHIPPED, or PARTIAL. Current status: ${status}`, 400)
  if (!conVi && !allowedStatuses.includes(order.status)) {
    throw estadoInvalido(order.status)
  }
  // Con «vi», un renglón repetido no se puede comparar con lo recibido bajo el candado y la segunda copia pisaría a la primera
  // (Codex r5 #5): se rechaza antes de escribir nada, como en `/receive-delivery`.
  if (conVi && new Set(data.items.map(i => i.purchaseOrderItemId)).size !== data.items.length) {
    throw new AppError('Un renglón viene repetido en la recepción. Vuelve a abrir la orden.', 400)
  }
  // Con «vi», a lo más 3 decimales EXACTOS (los de «Ya recibidos»), como el POST móvil: 0.0004 kg subía el inventario sin mover «Ya
  // recibidos» y el mismo cuerpo repetido volvía a pasar «vi 0» (Codex r7 #8). Sin «vi», como `develop`.
  if (conVi && data.items.some(i => new Prisma.Decimal(i.quantityReceived).decimalPlaces() > 3)) {
    throw new AppError('La cantidad recibida lleva a lo más 3 decimales.', 400)
  }

  const excedeLoOrdenado = (renglon: (typeof data.items)[number], insumo: { name: string }) =>
    new AppError(`Cannot receive ${renglon.quantityReceived} of ${insumo.name}. Total would exceed ordered quantity.`, 400)

  // Lotes con importe (hz:77bc0e80:D41): con este modo se revisan los decimales ANTES de abrir la transacción, que lo compara con el suyo:
  // si ya es otro, no escribe nada y se empieza de nuevo.
  const { prendido: revisarDecimales } = await modoDeLotesEnTx(prisma)

  // Validate EVERY line first (pure reads) so nothing is written when any
  // renglón is invalid — the tx below assumes the whole batch is applicable.
  const validatedItems: Array<{
    receivedItem: (typeof data.items)[number]
    orderItem: (typeof order.items)[number]
    totalReceived: Decimal
    expirationDate: Date | undefined
  }> = []

  for (let receivedItem of data.items) {
    const orderItem = order.items.find(item => item.id === receivedItem.purchaseOrderItemId)

    if (!orderItem) {
      throw new AppError(`Purchase order item ${receivedItem.purchaseOrderItemId} not found`, 404)
    }

    // Este camino LEGACY sólo maneja insumos de cocina y NO se va a extender.
    // La mercancía de reventa se recibe por `applyItemReceiveStatusInTx`.
    // Rechazar explícito es mejor que fallar raro más adelante.
    if (orderItem.productId) {
      throw new AppError(
        `El renglón de "${orderItem.product?.name ?? 'producto'}" es mercancía de reventa y debe recibirse por renglón, no con "Recibir todo" del flujo anterior.`,
        400,
      )
    }
    if (!orderItem.rawMaterial) {
      throw new AppError(`El renglón ${orderItem.id} no apunta a ningún insumo ni producto.`, 400)
    }
    const orderItemRawMaterial = orderItem.rawMaterial
    // T10, prendido: sin «vi» la cantidad con más de 3 decimales se rechaza antes de la transacción (con «vi» ya se rechazaba arriba).
    // Prendido, lo validado es lo que se compara con lo ordenado, se calcula y se guarda: 3 decimales (Codex r1 #5, r2 #1).
    if (!conVi) {
      rechazarSiExcedeLaPrecision(revisarDecimales, receivedItem.quantityReceived, orderItemRawMaterial.name)
      receivedItem = { ...receivedItem, quantityReceived: cantidadDelInventario(revisarDecimales, receivedItem.quantityReceived) }
    }

    const totalReceived = orderItem.quantityReceived.add(receivedItem.quantityReceived)

    // Con «vi» en la recepción, el tope se revisa sólo bajo el candado, después del cruce (r6 #6).
    if (!conVi && totalReceived.greaterThan(orderItem.quantityOrdered)) throw excedeLoOrdenado(receivedItem, orderItemRawMaterial)

    // Calculate expiration date if perishable
    let expirationDate: Date | undefined
    if (orderItemRawMaterial.perishable && orderItemRawMaterial.shelfLifeDays) {
      expirationDate = new Date(data.receivedDate)
      expirationDate.setUTCDate(expirationDate.getUTCDate() + orderItemRawMaterial.shelfLifeDays)
    }

    validatedItems.push({ receivedItem, orderItem, totalReceived, expirationDate })
  }

  // 🔴 TODO EN UNA TRANSACCIÓN (fase 3, 2026-08-13). Antes esta función usaba la
  // forma de ARREGLO de `$transaction` y `createStockBatch` corría FUERA: si la
  // transacción fallaba después, los lotes ya estaban commiteados — inventario
  // fantasma en FIFO sin saldo ni movimiento que los respalde (misma clase de
  // bug que la firma #27 de adjustStock). La forma de callback mete lote +
  // renglón + saldo + kardex + metadata en la MISMA transacción.
  // Repite sola la transacción si choca en un bloqueo mutuo con una venta (40P01, hz:a66e7173:D1): sólo escribe en la base; la
  // bitácora de los lotes va después del commit.
  const { batches: createdBatches, autoOrderChanged } = await withDeadlockRetry(
    async tx => {
      // Lotes con importe (hz:77bc0e80:D41): UNA lectura del modo por intento, para todos sus renglones.
      const { prendido: lotesConImporte } = await modoDeLotesEnTx(tx, revisarDecimales)
      // 🔴 La orden se bloquea SIEMPRE (hz:a66e7173:D1): es el mismo candado con que entran el renglón, «Recibir todo», «No
      // recibido», la factura y el POS. Sin él, esta ruta validaba «no excede lo ordenado» con una lectura de ANTES de la
      // transacción y, si «Recibir todo» entraba en medio, creaba otras 5 en lotes y kardex sobre una orden de 5.
      await tx.$queryRaw(Prisma.sql`SELECT id FROM "PurchaseOrder" WHERE id = ${purchaseOrderId} AND "venueId" = ${venueId} FOR UPDATE`)
      // Sólo «vi» decide un cruce (dirección 1, hz:b269897f:D1): si otra recepción movió un renglón desde que quien captura vio «Ya
      // recibidos», «La orden cambió» sin escribir nada; el SERVIDOR no sabe si eran las mismas cajas u otra entrega (Codex r1 #2).
      // Antes que el estado, por si la otra cerró la orden (r2 #5). Un renglón sin «vi» se porta como `develop` (Codex r5 #1): suma su
      // DELTA sobre lo que hay bajo el candado, con el tope de abajo.
      const conLoQueVio = validatedItems.filter(v => v.receivedItem.quantityReceivedBefore != null)
      if (conLoQueVio.length > 0) {
        const bajoCandado = await tx.purchaseOrderItem.findMany({
          where: { purchaseOrderId, id: { in: conLoQueVio.map(v => v.orderItem.id) } },
          select: { id: true, quantityReceived: true, receiveStatus: true },
          take: conLoQueVio.length,
        })
        if (
          conLoQueVio.some(({ receivedItem: r, orderItem: v }) => {
            const ahora = bajoCandado.find(f => f.id === v.id)
            // Cerrado como «Dañado» / «No se tramitará» sin mercancía: otra persona lo cerró (Codex r14 #4).
            return !ahora || renglonCerradoSinMercancia(ahora) || !ahora.quantityReceived.equals(new Decimal(r.quantityReceivedBefore!))
          })
        )
          throw ordenCambio()
      }
      // El estado se revisa otra vez con la orden bloqueada, con o sin factura: «No recibido» pudo cancelarla en medio. Si ya estaba
      // así en la lectura de arriba (sólo pasa con lo que vio, que la salta), el 400 de siempre.
      const current = await tx.purchaseOrder.findFirst({
        where: { id: purchaseOrderId, venueId },
        include: { invoices: preparedInvoiceSelection },
      })
      if (current && !allowedStatuses.includes(current.status) && current.status === order.status) throw estadoInvalido(current.status)
      if (!current || !allowedStatuses.includes(current.status))
        throw new AppError('La orden cambió de estado. Revisa su autorización y recepción.', 409)
      // El sello «Recibió» lo pone la primera entrega con mercancía (r4 #10): se lee aquí, bajo el candado y antes de escribir.
      const yaHabiaMercancia = await yaEntroMercanciaEnTx(tx, purchaseOrderId)
      if (order.invoices?.length) assertInvoicePurchaseApproved(current)
      const batches: any[] = []

      for (const { receivedItem, orderItem, expirationDate } of validatedItems) {
        const orderItemRawMaterial = orderItem.rawMaterial!

        // Lo ya recibido se relee con la orden bloqueada: la validación de arriba usó una lectura sin candado.
        const vigente = await tx.purchaseOrderItem.findFirst({
          where: { id: orderItem.id, purchaseOrderId },
          select: { quantityReceived: true, quantityOrdered: true, weighedAt: true },
        })
        if (!vigente) throw new AppError('Renglón de la orden de compra no encontrado', 404)
        const totalReceived = vigente.quantityReceived.add(receivedItem.quantityReceived)
        // Con lo que vio, el tope se revisa sólo aquí: el cruce ya descartó a otra recepción, así que pasarse es de esta.
        if (totalReceived.greaterThan(vigente.quantityOrdered) && receivedItem.quantityReceivedBefore != null)
          throw excedeLoOrdenado(receivedItem, orderItemRawMaterial)
        if (totalReceived.greaterThan(vigente.quantityOrdered)) {
          throw new AppError(
            `No se puede recibir ${receivedItem.quantityReceived} de ${orderItemRawMaterial.name}: alguien más ya registró una recepción y se pasaría de lo ordenado. Vuelve a abrir la orden.`,
            409,
          )
        }

        // Presentación de compra (CEDIS): si la línea se compró en "caja", se
        // convierte AQUÍ, en el borde, y todo lo de abajo (batch, stock,
        // movimiento) sigue viendo la unidad base como siempre.
        const purchased = purchasedQuantityInBaseUnit(orderItem, receivedItem.quantityReceived, orderItemRawMaterial)
        // Lo que al convertir a la unidad del insumo queda en 0 (0.4 g de un insumo en kilos: el inventario guarda 3 decimales) no se
        // guarda: diría «Recibido» sin lote ni saldo y podía cerrar la orden. Igual que la corrección del renglón (Codex r6 #3 y r8 #6).
        if (new Prisma.Decimal(receivedItem.quantityReceived).greaterThan(0) && purchased.baseQuantity.toDecimalPlaces(3).isZero()) {
          throw new AppError(
            `${receivedItem.quantityReceived} ${orderItem.unit} de "${orderItemRawMaterial.name}" es menos de lo que el inventario registra en ${orderItemRawMaterial.unit} (3 decimales). Recibe una cantidad mayor o cambia la unidad del renglón.`,
            400,
          )
        }

        // Lotes con importe (hz:77bc0e80:D41, T6a): prendido, en un renglón con la tarifa la entrega es la meta acumulada (lo recibido
        // con ésta, en la unidad del insumo a 3 decimales) menos lo que ya traen sus lotes, como la corrección del renglón; si no, la
        // de hoy. Apagado, ni la marca ni los lotes se leen.
        const tarifa = lotesConImporte ? await tarifaDelRenglonEnTx(tx, venueId, orderItem.id, vigente.quantityReceived) : null
        let entrega: { delta: Prisma.Decimal; importe: Prisma.Decimal } | null = null
        if (tarifa?.conLaTarifa) {
          if (tarifa.total.isNegative()) throw totalNegativo(orderItemRawMaterial.name)
          const enElInsumo = (q: Prisma.Decimal) =>
            purchasedQuantityInBaseUnit(orderItem, q, orderItemRawMaterial).baseQuantity.toDecimalPlaces(3)
          // Un renglón en cajas ya recibido pesando (hz:8c61d087:D1) lleva el peso real en sus lotes: esta entrega suma sus cajas × factor,
          // no «la meta estimada menos los lotes» (Codex r5 #1: con 655 kg pesados metía 445 kg en vez de 440).
          const delta = vigente.weighedAt ? purchased.baseQuantity.toDecimalPlaces(3) : enElInsumo(totalReceived).sub(tarifa.enLotes)
          if (delta.isNegative()) {
            throw new AppError(
              `Los lotes de ${orderItemRawMaterial.name} ya traen más de lo recibido en el renglón: alguien lo corrigió mientras recibías. Vuelve a abrir la orden.`,
              409,
            )
          }
          entrega = { delta, importe: valorDeLaEntrega({ total: tarifa.total, ordenado: enElInsumo(vigente.quantityOrdered) }, delta) }
        }

        // Update order item quantity received and set receiveStatus. Va ANTES del lote: `crearLoteEnTx` toma el candado del
        // insumo (D14, para pagar la deuda de un saldo negativo con el saldo de verdad), y la re-recepción por renglón
        // (`applyItemReceiveStatusInTx`) bloquea renglón → insumo. Mismo orden aquí, o dos recepciones del mismo renglón
        // podrían trabarse una a la otra.
        await tx.purchaseOrderItem.update({
          where: { id: orderItem.id },
          data: {
            quantityReceived: totalReceived,
            receiveStatus: PurchaseOrderItemStatus.RECEIVED,
            // La primera entrega de un renglón nuevo lo marca, con la orden bloqueada (T6).
            ...(tarifa?.marcar ? { valuedAtLineRate: true } : {}),
          },
        })
        // Con la tarifa, una entrega que no mueve los gramos guardados sólo sube lo recibido: sin lote, movimiento ni dinero.
        if (entrega?.delta.isZero()) continue

        // Create FIFO batch for this received quantity. crearLoteEnTx
        // normalizes (quantity, unit, costPerUnit) to the raw material's storage
        // unit internally. Sin bitácora: el caller audita DESPUÉS del commit para no
        // dejar un STOCK_BATCH_CREATED fantasma si la tx se revierte o se repite.
        const receivedInRmUnit = entrega?.delta ?? purchased.baseQuantity
        // Función pura: va antes del lote para que el importe salga del mismo precio que el movimiento.
        const costoDeCompra = costoDeCompraPorUnidadDelInsumo(orderItem, orderItemRawMaterial.unit)
        // Prendido: con la tarifa, `I` (R3); sin ella, lo que hoy dice el movimiento, a centavos. El lote y el movimiento llevan el mismo.
        const importe = !lotesConImporte
          ? undefined
          : (entrega?.importe ??
            centavos(costoDeCompra ? costoDeCompra.mul(receivedInRmUnit) : purchased.batch.costPerUnit.mul(purchased.batch.quantity)))
        // Con la tarifa el lote entra ya en la unidad del insumo (Δ a 3 decimales); su costo por unidad lo pone el importe.
        const delLote = entrega
          ? { quantity: entrega.delta, unit: orderItemRawMaterial.unit, costPerUnit: orderItemRawMaterial.costPerUnit }
          : purchased.batch
        const batch = await crearLoteEnTx(
          venueId,
          orderItemRawMaterial.id,
          {
            purchaseOrderItemId: orderItem.id,
            quantity: delLote.quantity.toNumber(),
            unit: delLote.unit,
            costPerUnit: delLote.costPerUnit.toNumber(),
            receivedDate: new Date(data.receivedDate),
            expirationDate,
            prendido: lotesConImporte,
            importe,
          },
          tx,
        )

        // Update raw material stock — must add the RM-unit-converted quantity, not
        // the raw PO quantity, otherwise receiving "1 KG" of a GRAM raw material
        // would only bump currentStock by 1 (interpreted as 1 GRAM) while the
        // batch correctly stores 1000g.
        //
        // 🔴 INCREMENTO ATÓMICO, NO ASIGNACIÓN. Dos renglones del mismo insumo en
        // la misma OC, o dos recepciones concurrentes de dos paradores distintos,
        // y una asignación absoluta PISA a la primera escritura: se pierde una
        // recepción completa y nadie se entera. `increment` se traduce a un
        // `SET currentStock = currentStock + n` que la base resuelve atómicamente.
        // No basta con estar en una transacción: con el aislamiento por defecto de
        // PostgreSQL (READ COMMITTED) un leer-modificar-escribir sigue perdiendo
        // actualizaciones.
        // El costo del insumo se mueve con la compra (hz:a66e7173:D10), con el saldo de ANTES de subirlo y el precio de la orden
        // por unidad del insumo (no `batch.costPerUnit`, que ya va redondeado a los 8 decimales de la columna).
        const costo = costoDeCompra
          ? await costoAlRecibirCompraEnTx(tx, venueId, orderItemRawMaterial.id, receivedInRmUnit, costoDeCompra)
          : {}
        const updatedRm = await tx.rawMaterial.update({
          where: { id: orderItemRawMaterial.id },
          data: {
            currentStock: { increment: receivedInRmUnit },
            ...costo,
          },
        })

        // Movement records linked to batches. Movement.quantity, unit,
        // previousStock, newStock and costImpact must all reference the RM unit so
        // they reconcile cleanly with RawMaterial.currentStock and StockBatch
        // (both also normalized). previousStock/newStock salen del RESULTADO del
        // increment — la lectura del inicio de la función mentiría bajo
        // concurrencia y rompería la cadena previousStock[i] == newStock[i-1].
        const newStockAtomic = updatedRm.currentStock
        const previousStockAtomic = newStockAtomic.sub(receivedInRmUnit)

        await tx.rawMaterialMovement.create({
          data: {
            rawMaterialId: orderItemRawMaterial.id,
            venueId,
            batchId: batch.id,
            type: RawMaterialMovementType.PURCHASE,
            quantity: receivedInRmUnit,
            unit: orderItemRawMaterial.unit,
            previousStock: previousStockAtomic,
            newStock: newStockAtomic,
            // El precio de la orden por unidad del insumo SIN redondear, como la corrección del renglón (`applyItemReceiveStatusInTx`):
            // con el del lote (ya a 8 decimales) 3,600,000 mg a $100 la bolsa de 360 g entraban por $1,000.008 y se corregían por
            // $1,000 (Codex D1 r1 #3). Sin precio convertible, el del lote (ya por unidad del insumo).
            // Prendido, la entrada lleva su importe (I1); apagado, el de hoy, sin redondear.
            costImpact: importe ?? (costoDeCompra ?? batch.costPerUnit).mul(receivedInRmUnit),
            reason: `Orden de compra ${order.orderNumber} recibida (lote ${batch.batchNumber})`,
            reference: order.id,
            createdBy: staffId,
          },
        })

        batches.push({
          batch,
          rawMaterialId: orderItemRawMaterial.id,
          quantity: delLote.quantity.toNumber(),
          costoNuevo: Boolean(costo.costPerUnit),
        })
      }

      // Quién y cuándo recibió: la PRIMERA entrega con mercancía, como la función de abajo; la segunda no lo pisa (hz:b269897f:D1,
      // Codex r1 #7). Si antes no había entrado nada, esta entrega reemplaza el sello que hubiera (r4 #10). Cada renglón de este POST
      // mete mercancía (cantidad positiva), así que sella sólo quien metió algo en esta llamada (r5 #9).
      if (validatedItems.length > 0 && (!current.receivedBy || !yaHabiaMercancia)) {
        await tx.purchaseOrder.update({
          where: { id: purchaseOrderId },
          data: {
            receivedDate: new Date(data.receivedDate),
            receivedBy: staffId,
          },
        })
      }

      // El estado de la orden se calcula aquí, con la orden bloqueada desde el inicio (Codex r4 #2, hz:a66e7173:D1). Después del
      // commit, un «Dañado» o «No recibido» guardado en medio quedaba pisado por un estado calculado con una lectura vieja.
      const autoOrderChanged = await updatePurchaseOrderStatusBasedOnItems(purchaseOrderId, staffId, tx)
      return { batches, autoOrderChanged }
    },
    { etiqueta: 'receivePurchaseOrder' },
  )

  if (autoOrderChanged) broadcastPurchaseOrder(venueId, purchaseOrderId)

  // Las recetas de los insumos cuyo costo se movió, después del commit (hz:a66e7173:D10).
  recalcularRecetasDeInsumosSinEsperar(
    venueId,
    createdBatches.filter(b => b.costoNuevo).map(b => b.rawMaterialId),
  )

  // Audit AFTER commit (fire-and-forget): crearLoteEnTx has no internal
  // log inside the tx, so a rolled-back batch never leaves a phantom entry.
  for (const { batch, rawMaterialId, quantity } of createdBatches) {
    void logAction({
      staffId,
      venueId,
      action: 'STOCK_BATCH_CREATED',
      entity: 'StockBatch',
      entityId: batch.id,
      data: { batchNumber: batch.batchNumber, rawMaterialId, quantity, costPerUnit: batch.costPerUnit?.toNumber?.() ?? batch.costPerUnit },
    })
  }

  // Fetch updated order
  const updatedOrder = await prisma.purchaseOrder.findUnique({
    where: { id: purchaseOrderId },
    include: {
      supplier: true,
      items: {
        include: {
          rawMaterial: true,
          product: true, // renglón de mercancía de reventa: sin esto sale anónimo
        },
      },
    },
  })

  logAction({
    staffId,
    venueId,
    action: 'PURCHASE_ORDER_RECEIVED',
    entity: 'PurchaseOrder',
    entityId: purchaseOrderId,
    data: { orderNumber: order.orderNumber, itemCount: data.items.length },
  })

  return updatedOrder as any
}

/**
 * Cancel a purchase order
 */
export async function cancelPurchaseOrder(
  venueId: string,
  purchaseOrderId: string,
  reason?: string,
  staffId?: string,
  onlyPendingAutoReorder = false,
): Promise<PurchaseOrder> {
  // El estado se decide BAJO el candado de la orden, el mismo que toman las recepciones (hz:b269897f:D6). Antes se leía fuera y se
  // escribía por id: una recepción que terminaba en medio dejaba la orden «Cancelada» con su mercancía ya en el inventario.
  const include = {
    supplier: true,
    items: {
      include: {
        rawMaterial: true,
        product: true, // renglón de mercancía de reventa: sin esto sale anónimo
      },
    },
  }
  let yaEstabaCancelada = false
  const updatedOrder = await prisma.$transaction(async tx => {
    await tx.$queryRaw(Prisma.sql`SELECT id FROM "PurchaseOrder" WHERE id = ${purchaseOrderId} AND "venueId" = ${venueId} FOR UPDATE`)
    const order = await tx.purchaseOrder.findFirst({
      where: {
        id: purchaseOrderId,
        venueId,
      },
    })

    if (!order) {
      throw new AppError(`Purchase order not found`, 404)
    }

    // Bajo el candado el estado ya no cambia entre leerlo y escribirlo: «Por enviar» se comprueba aquí (hz:77bc0e80:D42).
    // Una ya cancelada pasa: es el «Cancelar» repetido de abajo, no una orden que cambió de camino (hz:77bc0e80:D56).
    const sigueAhi = order.status === PurchaseOrderStatus.DRAFT || order.status === PurchaseOrderStatus.CANCELLED
    if (onlyPendingAutoReorder && (!order.autoGenerated || !sigueAhi)) {
      throw new AppError('Esta orden ya no está «Por enviar». Revisa su estado actualizado antes de cancelarla.', 409)
    }
    if (order.status === PurchaseOrderStatus.RECEIVED) {
      // Es lo que lee COMPRAS en el panel si la recepción le ganó: en español y con qué hacer.
      throw new AppError('Esta orden ya se recibió completa y no se puede cancelar. Actualiza la página para ver su estado.', 400)
    }
    // «Cancelar» repetido (respuesta perdida o dos personas): se devuelve igual, sin otra nota ni otra bitácora (hz:77bc0e80:D56).
    if (order.status === PurchaseOrderStatus.CANCELLED) {
      yaEstabaCancelada = true
      return tx.purchaseOrder.findUniqueOrThrow({ where: { id: purchaseOrderId }, include })
    }
    // Con mercancía ya dentro, «Cancelada» mentía: el gasto la dejaba de contar con lo recibido en el inventario (hz:5e629f81:D1).
    await exigirSinMercanciaParaCancelar(tx, purchaseOrderId)

    return tx.purchaseOrder.update({
      where: { id: purchaseOrderId },
      data: {
        status: PurchaseOrderStatus.CANCELLED,
        notes: reason ? `${order.notes || ''}\nMotivo de cancelación: ${reason}` : order.notes,
      },
      include,
    })
  })
  if (yaEstabaCancelada) return updatedOrder as any

  void logAction({
    staffId,
    venueId,
    action: 'PURCHASE_ORDER_CANCELLED',
    entity: 'PurchaseOrder',
    entityId: updatedOrder.id,
    data: { orderNumber: updatedOrder.orderNumber, reason },
  })

  if (updatedOrder.autoGenerated) broadcastPurchaseOrder(venueId, purchaseOrderId)
  return updatedOrder as any
}

// ─── «Cerrar lo que falta» (hz:5e629f81:D1) ─────────────────────────────────────────────────────────────────────────────────────
// COMPRAS pide 10, llegan 9 y el proveedor avisa que el último ya no viene: lo pedido de ese renglón baja a lo recibido, el total se
// recalcula y la orden queda «Recibida». Lo pedido al principio queda en `quantityOrderedOriginal` para el cumplimiento del
// proveedor. La cuenta vive en `shared/cerrarLoQueFalta.ts` (la misma para la vista previa y el cierre).

export const TEXTO_SIN_MERCANCIA_PARA_CERRAR = 'Sólo se puede cerrar lo que falta de una orden que ya recibió mercancía.'
export const TEXTO_NADA_PENDIENTE_POR_CERRAR = 'Esta orden ya no tiene nada pendiente por cerrar. Actualiza la página para ver su estado.'

type OrdenConRenglones = NonNullable<Awaited<ReturnType<typeof getPurchaseOrder>>> & {
  items: Array<Prisma.PurchaseOrderItemGetPayload<{ include: { rawMaterial: true; product: true } }>>
}

function ordenParaCerrar(orden: OrdenConRenglones): OrdenParaCerrar {
  // Sólo se cierra lo que falta de una orden «Parcial» que YA recibió algo: sin mercancía, lo que corresponde es «Cancelar orden». Si
  // otra persona ya la completó o la cerró, el texto lo dice (Codex r3 #5: antes decía «sin mercancía» de una orden que sí la tenía).
  if (orden.status === PurchaseOrderStatus.RECEIVED || orden.status === PurchaseOrderStatus.CANCELLED) {
    throw new AppError(TEXTO_NADA_PENDIENTE_POR_CERRAR, 400, true, 'PURCHASE_ORDER_NOTHING_TO_CLOSE')
  }
  if (orden.status !== PurchaseOrderStatus.PARTIAL || !orden.items.some(i => new Decimal(i.quantityReceived).greaterThan(0))) {
    throw new AppError(TEXTO_SIN_MERCANCIA_PARA_CERRAR, 400, true, 'PURCHASE_ORDER_NOTHING_TO_CLOSE')
  }
  return {
    status: orden.status,
    subtotal: orden.subtotal,
    taxAmount: orden.taxAmount,
    taxRate: orden.taxRate,
    commission: orden.commission,
    commissionRate: orden.commissionRate,
    total: orden.total,
    items: orden.items.map(item => ({
      id: item.id,
      nombre: resolveLineTarget(item).name,
      unidad: unidadDelRenglon(item),
      quantityOrdered: item.quantityOrdered,
      quantityReceived: item.quantityReceived,
      quantityOrderedOriginal: item.quantityOrderedOriginal,
      unitPrice: item.unitPrice,
      total: item.total,
      ivaCompra: item.ivaCompra,
      receiveStatus: item.receiveStatus,
    })),
  }
}

const pesos = (d: Decimal) => Number(d.toFixed(2))
const cantidad = (d: Decimal) => Number(d.toFixed(3))

export type VistaPreviaDelCierre = {
  version: string
  itemIds: string[]
  renglones: Array<{
    id: string
    nombre: string
    unidad: string
    tipo: 'pendiente' | 'descartado'
    receiveStatus: PurchaseOrderItemStatus
    pedido: number
    recibido: number
    cerrado: number
    original: number
    importeAntes: number
    importeDespues: number
  }>
  totalAntes: number
  totalDespues: number
  subtotalDespues: number
  impuestoDespues: number
}

function vistaPrevia(version: Date, itemIds: string[], cierre: Cierre): VistaPreviaDelCierre {
  return {
    version: version.toISOString(),
    itemIds,
    renglones: cierre.renglones.map(r => ({
      id: r.id,
      nombre: r.nombre,
      unidad: r.unidad,
      tipo: r.tipo,
      receiveStatus: r.receiveStatusNuevo,
      pedido: cantidad(r.pedidoAntes),
      recibido: cantidad(r.recibido),
      cerrado: cantidad(r.cerrado),
      original: cantidad(r.original),
      importeAntes: pesos(r.importeAntes),
      importeDespues: pesos(r.importeDespues),
    })),
    totalAntes: pesos(cierre.cabeceraAntes.total),
    totalDespues: pesos(cierre.cabeceraDespues.total),
    subtotalDespues: pesos(cierre.cabeceraDespues.subtotal),
    impuestoDespues: pesos(cierre.cabeceraDespues.taxAmount),
  }
}

export type CerrarLoQueFaltaDto = { itemIds: string[]; version: string; dryRun?: boolean; operationId?: string }
/** De dónde vino el cierre, para la bitácora (el MCP pasa su `mcpProvenance`; el panel, nada). */
type OrigenDelCierre = Record<string, unknown>

/**
 * Vista previa (`dryRun`, sin candado ni escritura) o cierre. El cierre va por `savePurchaseOrder` (el mismo número con el mismo
 * cuerpo devuelve lo guardado sin cerrar otra vez; la bitácora va en la misma transacción) y por `bloquearOrden` (la versión que se
 * vio; si cambió, 409). No toca lotes, existencias, kardex ni costos: lo que entró, entró.
 */
export async function cerrarLoQueFalta(
  venueId: string,
  purchaseOrderId: string,
  data: CerrarLoQueFaltaDto,
  staffId?: string,
  origen?: OrigenDelCierre,
): Promise<{ vistaPrevia: VistaPreviaDelCierre } | PurchaseOrder> {
  const itemIds = [...new Set(data.itemIds)].sort()

  if (data.dryRun) {
    const orden = (await getPurchaseOrder(venueId, purchaseOrderId)) as OrdenConRenglones | null
    if (!orden) throw new AppError('Purchase order not found', 404)
    // Con otra versión, la vista previa nueva con su versión: la ventana se pone al día sola.
    return { vistaPrevia: vistaPrevia(orden.updatedAt, itemIds, calcularCierre(ordenParaCerrar(orden), itemIds)) }
  }
  if (!data.operationId) throw new AppError('Falta el número de la operación del cierre.', 400)

  return savePurchaseOrder(
    { venueId, kind: 'close-remaining', orderId: purchaseOrderId },
    { operationId: data.operationId, itemIds, version: data.version } as { operationId?: string },
    async tx => {
      await bloquearOrden(tx, venueId, purchaseOrderId, data.version)
      const orden = (await getPurchaseOrder(venueId, purchaseOrderId, tx)) as OrdenConRenglones
      const cierre = calcularCierre(ordenParaCerrar(orden), itemIds)

      for (const r of cierre.renglones) {
        await tx.purchaseOrderItem.update({
          where: { id: r.id },
          data: {
            quantityOrdered: r.recibido,
            total: r.importeDespues,
            quantityOrderedOriginal: r.original,
            receiveStatus: r.receiveStatusNuevo,
          },
        })
      }
      const despues = cierre.cabeceraDespues
      await tx.purchaseOrder.update({
        where: { id: purchaseOrderId, venueId },
        data: {
          subtotal: despues.subtotal,
          taxAmount: despues.taxAmount,
          commission: despues.commission,
          total: despues.total,
          taxRate: despues.taxRate,
        },
      })
      // Sube la versión y deja la orden «Recibida» si ya no queda otro pendiente. Sin sello: cerrar no es recibir.
      const autoOrderChanged = await updatePurchaseOrderStatusBasedOnItems(purchaseOrderId, staffId, tx)
      // La factura (CFDI) ya subida se vuelve a conciliar con los renglones y el total nuevos, como si se subiera hoy.
      await reconciliarFacturasDeLaOrdenEnTx(tx, venueId, purchaseOrderId)

      const order = (await getPurchaseOrder(venueId, purchaseOrderId, tx))!
      return {
        order,
        autoOrderChanged,
        audit: [
          {
            staffId,
            venueId,
            action: 'PURCHASE_ORDER_REMAINDER_CLOSED',
            entity: 'PurchaseOrder',
            entityId: purchaseOrderId,
            data: {
              orderNumber: orden.orderNumber,
              renglones: cierre.renglones.map(r => ({
                nombre: r.nombre,
                tipo: r.tipo,
                pedidoAntes: r.pedidoAntes.toFixed(3),
                pedidoDespues: r.recibido.toFixed(3),
                recibido: r.recibido.toFixed(3),
                importeAntes: r.importeAntes.toFixed(2),
                importeDespues: r.importeDespues.toFixed(2),
              })),
              totalAntes: cierre.cabeceraAntes.total.toFixed(2),
              totalDespues: despues.total.toFixed(2),
              ...(origen ?? {}),
            },
          },
        ],
      }
    },
  )
}

/**
 * Get purchase order statistics
 */
export async function getPurchaseOrderStats(venueId: string, startDate?: Date, endDate?: Date) {
  const dateFilter = {
    ...(startDate && { gte: startDate }),
    ...(endDate && { lte: endDate }),
  }

  const orders = await prisma.purchaseOrder.findMany({
    where: {
      venueId,
      ...(Object.keys(dateFilter).length > 0 && { orderDate: dateFilter }),
    },
  })

  const totalOrders = orders.length
  const draftOrders = orders.filter(o => o.status === PurchaseOrderStatus.DRAFT).length
  const sentOrders = orders.filter(o => o.status === PurchaseOrderStatus.SENT).length
  const confirmedOrders = orders.filter(o => o.status === PurchaseOrderStatus.CONFIRMED).length
  const shippedOrders = orders.filter(o => o.status === PurchaseOrderStatus.SHIPPED).length
  const receivedOrders = orders.filter(o => o.status === PurchaseOrderStatus.RECEIVED).length
  const partialOrders = orders.filter(o => o.status === PurchaseOrderStatus.PARTIAL).length
  const cancelledOrders = orders.filter(o => o.status === PurchaseOrderStatus.CANCELLED).length

  const totalSpent = orders.filter(o => o.status !== PurchaseOrderStatus.CANCELLED).reduce((sum, o) => sum.add(o.total), new Decimal(0))

  const averageOrderValue = totalOrders > 0 ? totalSpent.div(totalOrders) : new Decimal(0)

  return {
    period: { startDate, endDate },
    totalOrders,
    statusBreakdown: {
      draft: draftOrders,
      sent: sentOrders,
      confirmed: confirmedOrders,
      shipped: shippedOrders,
      received: receivedOrders,
      partial: partialOrders,
      cancelled: cancelledOrders,
    },
    financials: {
      totalSpent: totalSpent.toNumber(),
      averageOrderValue: averageOrderValue.toNumber(),
    },
  }
}

/**
 * Update tax rate and/or commission rate on an existing purchase order
 * Recalculates all totals based on new rates
 */
export async function updatePurchaseOrderFees(
  venueId: string,
  purchaseOrderId: string,
  data: UpdatePurchaseOrderFeesDto,
  staffId?: string,
): Promise<PurchaseOrder> {
  return savePurchaseOrder({ venueId, kind: 'fees', orderId: purchaseOrderId }, data, async tx => {
    // D51: con la orden bloqueada (la misma que toman editar renglones y recibir), y leyendo sus renglones ahí. Sin
    // candado, si otra persona cambiaba los renglones a la vez, el total quedaba calculado con el subtotal viejo.
    const existingOrder = await bloquearOrden(tx, venueId, purchaseOrderId, data.version)

    // Only allow updates on DRAFT or SENT orders
    const allowedStatuses: PurchaseOrderStatus[] = [PurchaseOrderStatus.DRAFT, PurchaseOrderStatus.SENT]
    if (!allowedStatuses.includes(existingOrder.status)) {
      throw new AppError('Cannot update fees on orders that are already confirmed or received', 400)
    }

    // Use existing rates if not provided in update
    const newTaxRate = data.taxRate !== undefined ? tasaComoSeGuarda(data.taxRate) : existingOrder.taxRate
    const newCommissionRate = data.commissionRate !== undefined ? tasaComoSeGuarda(data.commissionRate) : existingOrder.commissionRate

    // 🔴 Guardar las MISMAS tasas no cambia nada (D51, Codex r1 #5): ni el total ni la versión. Recalcular aquí bajaba una
    // compra preparada desde la factura del proveedor de $116 a $100 (su IVA viene del XML con la tasa en 0 %), y subir la
    // versión de balde le daba un «cambió mientras la editabas» falso a quien tuviera la orden abierta.
    if (newTaxRate.equals(existingOrder.taxRate) && newCommissionRate.equals(existingOrder.commissionRate)) {
      const igual = await tx.purchaseOrder.findFirstOrThrow({
        where: { id: purchaseOrderId, venueId },
        include: {
          supplier: true,
          items: {
            include: {
              rawMaterial: true,
              product: true, // renglón de mercancía de reventa: sin esto sale anónimo
            },
          },
        },
      })
      return { order: igual, audit: [] }
    }

    // 🔴 «Editar tarifas» sólo recalcula lo que cambiaste (D51, Codex r3 #1 y #2; tercera ronda de la misma familia: se quitó la
    // causa en vez de adivinar de dónde salió cada importe). El subtotal es de los renglones y aquí no se toca; el importe de una
    // tasa que NO cambió se queda como está (el IVA del XML con la tasa en 0 %, un impuesto fijo de antes, el redondeo de una orden
    // vieja); el de la tasa que cambió sale de esa tasa sobre el subtotal guardado, al centavo. El total es la suma de lo que se ve.
    const subtotal = new Decimal(existingOrder.subtotal)
    const taxAmount = newTaxRate.equals(existingOrder.taxRate) ? new Decimal(existingOrder.taxAmount) : importeDeTasa(subtotal, newTaxRate)
    const commission = newCommissionRate.equals(existingOrder.commissionRate)
      ? new Decimal(existingOrder.commission)
      : importeDeTasa(subtotal, newCommissionRate)
    const total = subtotal.add(taxAmount).add(commission)
    const overflow = purchaseOrderHeaderOverflow({ subtotal, taxAmount, commission, totalAmount: total })
    if (overflow) throw new AppError(overflow, 400)

    // D8 (spec §5.1): otra tasa de IVA vuelve la orden de cabecera, y en cabecera ningún renglón guarda `ivaCompra`. Si sólo cambió
    // la comisión, el IVA por renglón se queda como está (la tasa guardada es la derivada y no se toca).
    if (!newTaxRate.equals(existingOrder.taxRate)) {
      await tx.purchaseOrderItem.updateMany({ where: { purchaseOrderId }, data: { ivaCompra: null } })
    }

    const actualizada = await tx.purchaseOrder.update({
      where: { id: purchaseOrderId },
      data: {
        taxRate: newTaxRate,
        taxAmount,
        commissionRate: newCommissionRate,
        commission,
        total,
      },
      include: {
        supplier: true,
        items: {
          include: {
            rawMaterial: true,
            product: true, // renglón de mercancía de reventa: sin esto sale anónimo
          },
        },
      },
    })
    return {
      order: actualizada,
      audit: [
        {
          staffId,
          venueId,
          action: 'PURCHASE_ORDER_FEES_UPDATED',
          entity: 'PurchaseOrder',
          entityId: actualizada.id,
          data: {
            orderNumber: actualizada.orderNumber,
            taxRateAnterior: new Decimal(existingOrder.taxRate).toString(),
            taxRateNuevo: new Decimal(actualizada.taxRate).toString(),
            commissionRateAnterior: new Decimal(existingOrder.commissionRate).toString(),
            commissionRateNuevo: new Decimal(actualizada.commissionRate).toString(),
            totalAnterior: new Decimal(existingOrder.total).toString(),
            totalNuevo: new Decimal(actualizada.total).toString(),
          },
        },
      ],
    }
  })
}

/**
 * Generate a unique batch number scoped to (venue, rawMaterial, day) within a
 * transaction. Mirrors fifoBatch.service.generateBatchNumber but uses the
 * transaction client so reads stay consistent with concurrent writes.
 */
async function generateBatchNumberInTx(tx: Prisma.TransactionClient, venueId: string, rawMaterialId: string): Promise<string> {
  const today = new Date()
  const datePrefix = `BATCH-${today.getFullYear()}${String(today.getMonth() + 1).padStart(2, '0')}${String(today.getDate()).padStart(2, '0')}`

  const lastBatch = await tx.stockBatch.findFirst({
    where: {
      venueId,
      rawMaterialId,
      batchNumber: { startsWith: datePrefix },
    },
    orderBy: { batchNumber: 'desc' },
  })

  if (!lastBatch) return `${datePrefix}-001`
  const batchNumberParts = lastBatch.batchNumber.split('-')
  const lastSequence = Number.parseInt(batchNumberParts[batchNumberParts.length - 1] ?? '0', 10)
  return `${datePrefix}-${String(lastSequence + 1).padStart(3, '0')}`
}

/**
 * Update the receive status of an individual purchase order item — and keep
 * inventory perfectly in sync with the transition.
 *
 * Robust state-machine semantics:
 *   - Forward (→ RECEIVED): create a StockBatch for the delta, increment
 *     RawMaterial.currentStock, log a PURCHASE RawMaterialMovement.
 *   - Reverse (RECEIVED →  DAMAGED | NOT_PROCESSED | PENDING): reduce existing
 *     batches (newest first), decrement currentStock, log a SPOILAGE / RETURN
 *     / ADJUSTMENT movement.
 *   - Idempotent: if the effective received quantity does not change, no stock
 *     side-effects are produced (only metadata fields are updated).
 *
 * Hard guards (throw AppError):
 *   - quantityReceived must not exceed quantityOrdered
 *   - PO unit must be dimensionally compatible with RawMaterial unit
 *   - Cannot reverse below the amount already consumed by sales (the
 *     existing batches' "consumed" portion is locked-in history)
 *
 * Everything runs inside a single prisma.$transaction so partial failures
 * cannot leave currentStock, batches and movements out of sync.
 */
export async function updatePurchaseOrderItemStatus(
  venueId: string,
  purchaseOrderId: string,
  itemId: string,
  data: UpdatePurchaseOrderItemStatusDto,
  staffId?: string,
): Promise<void> {
  // Repite sola la transacción si choca en un bloqueo mutuo con una venta (40P01, hz:a66e7173:D1); la bitácora, sólo la del
  // intento que se confirmó.
  const { asientos, insumos, autoOrderChanged } = await withDeadlockRetry(
    async tx => {
      const asientos: LogActionParams[] = []
      const insumos = new Set<string>()
      // Lotes con importe (hz:77bc0e80:D41): UNA lectura del modo por intento.
      const { prendido: lotesConImporte } = await modoDeLotesEnTx(tx)
      // T10, prendido: la cantidad recibida con más de 3 decimales se rechaza antes de bloquear nada.
      if (data.quantityReceived != null) rechazarSiExcedeLaPrecision(lotesConImporte, data.quantityReceived)
      // This edit can put a cancelled order back among the open orders checked by automatic reorder.
      await apartarFolio(tx, venueId)
      // «¿Ya había entrado mercancía?» con la orden bloqueada y antes de escribir: el sello «Recibió» lo pone la primera entrega
      // con mercancía (hz:b269897f:D1, r4 #10). `applyItemReceiveStatusInTx` vuelve a tomar el mismo candado (no espera: es suyo).
      await tx.$queryRaw(Prisma.sql`SELECT id FROM "PurchaseOrder" WHERE id = ${purchaseOrderId} AND "venueId" = ${venueId} FOR UPDATE`)
      const yaHabiaMercancia = await yaEntroMercanciaEnTx(tx, purchaseOrderId)
      const metio = await applyItemReceiveStatusInTx(
        tx,
        venueId,
        purchaseOrderId,
        itemId,
        data,
        staffId,
        asientos,
        insumos,
        lotesConImporte,
      )
      // El estado de la orden se recalcula DENTRO, con la orden todavía bloqueada (Codex r3 #3): calculado después del commit,
      // una «No recibido» que entraba en medio dejaba la orden «Recibida» con cero mercancía. El actor viaja para que la orden
      // quede sellada con quién recibió, sólo si este guardado metió mercancía (Codex r5 #9).
      const autoOrderChanged = await updatePurchaseOrderStatusBasedOnItems(
        purchaseOrderId,
        staffId,
        tx,
        metio ? { yaHabiaMercancia } : undefined,
      )
      return { asientos, insumos, autoOrderChanged }
    },
    { etiqueta: 'updatePurchaseOrderItemStatus' },
  )
  if (autoOrderChanged) broadcastPurchaseOrder(venueId, purchaseOrderId)
  asientos.forEach(asiento => void logAction(asiento))
  recalcularRecetasDeInsumosSinEsperar(venueId, [...insumos])
}

/**
 * Recepción de MERCANCÍA DE REVENTA (tienda de conveniencia).
 *
 * Mucho más simple que la de insumos, y a propósito: un producto de reventa no se
 * descompone en lotes con caducidad ni se consume por receta. Su saldo vive en
 * `Inventory.currentStock` y su historia en `InventoryMovement`, que ya traía
 * `unitCost`, `supplier` y el tipo `PURCHASE` sin que nadie los usara.
 *
 * Todo corre con el `tx` del llamador, así que saldo y movimiento se confirman juntos.
 *
 * Decisiones que conviene entender antes de tocar esto:
 *
 * · **Exige `trackInventory` activo.** Si un producto no rastrea inventario y aquí le
 *   creáramos la fila `Inventory` por la puerta de atrás, el punto de venta empezaría
 *   a BLOQUEAR sus ventas por falta de existencia. Se rechaza con un mensaje que dice
 *   qué configurar, en vez de romper la caja de un cliente.
 * · **El saldo se escribe con `increment`**, igual que en insumos y por la misma razón:
 *   dos recepciones simultáneas no se pisan.
 * · **No hay conversión de unidad.** El renglón se compra en la unidad del producto;
 *   la presentación de compra (cajas) queda para cuando exista demanda real, y hasta
 *   entonces se rechaza explícito en vez de valuar mal el inventario.
 *
 * 🔴 **El delta sale del ESTADO REAL, no de `quantityReceived`.** Esto es lo único
 * sutil de la función y ya causó un error de doble conteo. `quantityReceived` es un
 * METADATO mutable: `receiveNoItems` lo pone en 0 sin revertir el saldo. Si el delta
 * se calcula contra esa columna, la secuencia "recibir 5 → recibir ninguno → recibir
 * todo" deja 10 de existencia habiendo llegado 5 — un solo usuario, tres clics, sin
 * concurrencia. El camino de insumos nunca tuvo ese defecto porque su delta sale de
 * los lotes vivos, que son estado real y por tanto autocorrectivo.
 *
 * El equivalente aquí son los `InventoryMovement` que este mismo renglón generó. Se
 * suman por `newStock - previousStock` y NO por `quantity` a propósito: cada fila
 * lleva su propio antes y después, así que la suma es correcta sin depender de la
 * convención de signo, que no es uniforme entre servicios.
 */
async function applyProductItemReceiveStatusInTx(
  tx: Prisma.TransactionClient,
  venueId: string,
  item: {
    id: string
    productId: string | null
    product: { id: string; name: string; unit: Unit | null; trackInventory: boolean } | null
    unit: Unit
    unitPrice: Decimal
    quantityOrdered: Decimal
    quantityReceived: Decimal
    presentationName: string | null
    presentationFactor: Decimal | null
    purchaseOrder: { orderNumber: string; id: string }
  },
  data: UpdatePurchaseOrderItemStatusDto,
  staffId: string | undefined,
  alConfirmar: LogActionParams[],
): Promise<boolean> {
  const producto = item.product
  if (!producto) throw new AppError('El renglón apunta a un producto que ya no existe.', 404)

  if (!producto.trackInventory || !producto.unit) {
    throw new AppError(
      `El producto "${producto.name}" no tiene control de inventario activo. Actívalo y define su unidad de medida antes de recibir mercancía.`,
      400,
    )
  }

  if (item.presentationFactor) {
    throw new AppError(
      `El renglón de "${producto.name}" usa la presentación "${item.presentationName}". Las presentaciones de compra todavía no están soportadas para mercancía de reventa; captura la cantidad en ${producto.unit}.`,
      400,
    )
  }

  if (item.unit !== producto.unit) {
    throw new AppError(
      `La unidad ${item.unit} de la orden no coincide con la unidad ${producto.unit} del producto "${producto.name}".`,
      400,
    )
  }

  // Cantidad efectiva: sólo RECEIVED aporta existencia. DAMAGED / NOT_PROCESSED /
  // PENDING la dejan en cero, igual que en el camino de insumos.
  const nuevaCantidad =
    data.receiveStatus === PurchaseOrderItemStatus.RECEIVED
      ? new Decimal(data.quantityReceived !== undefined ? data.quantityReceived : item.quantityReceived.toNumber())
      : new Decimal(0)

  if (nuevaCantidad.greaterThan(item.quantityOrdered)) {
    throw new AppError(
      `No se puede recibir ${nuevaCantidad.toString()} ${item.unit} de "${producto.name}": excede lo ordenado (${item.quantityOrdered.toString()} ${item.unit}).`,
      400,
    )
  }

  // Cuánto puso YA este renglón en la bodega, según los movimientos que él mismo
  // generó. Ver la nota 🔴 del encabezado: NO se usa `item.quantityReceived`.
  const movimientosPrevios = await tx.inventoryMovement.findMany({
    where: { purchaseOrderItemId: item.id },
    select: { previousStock: true, newStock: true },
  })
  const yaAplicado = movimientosPrevios.reduce((acc, m) => acc.add(m.newStock.minus(m.previousStock)), new Decimal(0))

  // Recibir 3 sobre 5 ya aplicados devuelve 2 al almacén, no suma 3. Puede ser negativo.
  const delta = nuevaCantidad.minus(yaAplicado)

  // hz:78d02b29:D1 (hermano de hz:e178c47d:D1 en insumos): si el producto se archivó después de pedirlo, la existencia y su costo
  // entraban a un producto que ya no se ve. Se lee con su fila compartida: un archivado en curso termina antes o espera a esta
  // recepción. Sólo frena lo que SUMA: «No se tramitará» o devolver lo ya recibido siguen pasando.
  if (delta.greaterThan(0)) {
    const [fila] = await tx.$queryRaw<{ deletedAt: Date | null }[]>`
      SELECT "deletedAt" FROM "Product" WHERE id = ${producto.id} AND "venueId" = ${venueId} FOR SHARE`
    if (fila?.deletedAt) {
      throw new AppError(`No se puede recibir: «${producto.name}» se borró del menú. Márcalo «No se tramitará» o quítalo de la orden.`, 409)
    }
  }

  await tx.purchaseOrderItem.update({
    where: { id: item.id },
    data: { quantityReceived: nuevaCantidad, receiveStatus: data.receiveStatus, notes: data.notes ?? undefined },
  })

  // La auditoría va SIEMPRE, incluso si el delta es cero: marcar un renglón como
  // dañado o revertirlo a pendiente es exactamente el tipo de anomalía que un dueño
  // audita. `void` a propósito: fire-and-forget, para que un fallo de bitácora no
  // tumbe la transacción de inventario (mismo patrón que el camino de insumos).
  // Y como en insumos (Codex D14 r7 #1): se escribe sólo si la operación entera se confirma; un 409 de abajo o un
  // renglón posterior de la misma recepción la deshacen.
  const auditar = () =>
    alConfirmar.push({
      staffId: staffId ?? null,
      venueId,
      action: 'PURCHASE_ORDER_ITEM_RECEIVED',
      entity: 'PurchaseOrder',
      entityId: item.purchaseOrder.id,
      data: {
        purchaseOrderItemId: item.id,
        productId: producto.id,
        productName: producto.name,
        status: data.receiveStatus,
        quantityReceived: Number(nuevaCantidad),
        deltaAplicado: Number(delta),
      },
    })

  if (delta.isZero()) {
    auditar()
    return false
  }

  // Filtrado por venue además de por producto: el `venueId` que recibe esta función
  // es el de la orden de compra, ya validado por el llamador. Un `findUnique` sólo
  // por productId funcionaría hoy (Inventory.productId es único y Product pertenece
  // a un solo venue), pero deja la garantía apoyada en un invariante de otro modelo
  // en vez de en la consulta que hace la escritura.
  // hz:7dc9092c:D13: un producto que pasó a receta conserva su fila (su historial), pero no es su existencia: recibir
  // mercancía de él se rechaza como cuando la fila se borraba.
  // hz:db2bd45c:D1 (Codex r3 #7): la fila se toma ANTES de leer el saldo. Sin el candado, dos recepciones a la vez leían el mismo
  // saldo y los dos movimientos decían «0 → 5» (el UPDATE suma bien, el kardex mentía).
  await tx.$queryRaw`SELECT id FROM "Inventory" WHERE "productId" = ${producto.id} AND "venueId" = ${venueId} FOR UPDATE`
  // Codex r4 #6: el mismo criterio que el alta (`metodoDeInventarioEfectivo`): sin método guardado y con receta, se prepara.
  const inventario = await tx.inventory.findFirst({
    where: {
      productId: producto.id,
      venueId,
      product: {
        OR: [{ inventoryMethod: { not: 'RECIPE' } }, { inventoryMethod: null, OR: [{ trackInventory: false }, { recipe: null }] }],
      },
    },
    select: { id: true, currentStock: true },
  })
  if (!inventario) {
    throw new AppError(`El producto "${producto.name}" no tiene inventario inicializado en esta sucursal.`, 400)
  }

  const saldoAnterior = inventario.currentStock

  // 🔴 A reversal cannot take back stock that has already been sold. The raw-material path
  // guards this per batch (`newQtyInRmUnit < consumedTotal`); resale merchandise has no
  // batches, so the exact equivalent is that the balance must never go below zero:
  // 100 arrived, 40 sold, someone cancels the receipt → -60 on the shelf, which is not a
  // number, it is a corrupted inventory that then poisons valuation and reordering.
  //
  // Cancelling and returning are different documents on purpose (this is how Odoo models it
  // too): cancelling says "this never happened", returning says "it happened and we sent it
  // back". Refusing here is what keeps that distinction honest.
  //
  // Sólo lo que RESTA se cuida (hz:b269897f:D5): con la existencia ya en negativo (se vendió sin haber recibido, que el POS
  // permite), una ENTRADA la acerca a cero y antes se rechazaba con este mismo aviso de «revertir»: −5 + 2 = −3 < 0.
  if (delta.lessThan(0) && saldoAnterior.add(delta).lessThan(0)) {
    throw new AppError(
      `No se puede revertir la recepción de "${producto.name}": ya se vendió parte de la mercancía. ` +
        `Quedan ${saldoAnterior.toString()} ${producto.unit} y esta operación descontaría ${delta.abs().toString()}. ` +
        `Registra una devolución al proveedor en vez de cancelar la recepción.`,
      409,
    )
  }

  await tx.inventory.update({
    where: { id: inventario.id },
    data: {
      currentStock: { increment: delta },
      ...(delta.greaterThan(0) ? { lastRestockedAt: data.receivedDate ? new Date(data.receivedDate) : new Date() } : {}),
    },
  })

  // Mercancía marcada como DAÑADA sale como LOSS ("Damage, theft, expiry"), no como
  // un ajuste genérico: es el espejo del SPOILAGE que usa el camino de insumos, y sin
  // él un reporte de mermas no vería nunca la mercancía de tienda que llegó rota.
  const tipoMovimiento = delta.greaterThan(0)
    ? MovementType.PURCHASE
    : data.receiveStatus === PurchaseOrderItemStatus.DAMAGED
      ? MovementType.LOSS
      : MovementType.ADJUSTMENT

  const motivoPorEstado: Partial<Record<PurchaseOrderItemStatus, string>> = {
    [PurchaseOrderItemStatus.DAMAGED]: 'Marcado como dañado en la entrega',
    [PurchaseOrderItemStatus.NOT_PROCESSED]: 'Marcado como no tramitado',
    [PurchaseOrderItemStatus.PENDING]: 'Reversión a pendiente',
  }

  await tx.inventoryMovement.create({
    data: {
      inventoryId: inventario.id,
      purchaseOrderItemId: item.id, // es lo que permite recalcular `yaAplicado` la próxima vez
      type: tipoMovimiento,
      // Con signo, igual que `RawMaterialMovement.quantity` en el camino de insumos
      // y como declara el propio modelo ("Positive or negative").
      quantity: delta,
      previousStock: saldoAnterior,
      newStock: saldoAnterior.add(delta),
      unitCost: item.unitPrice,
      reason: delta.lessThan(0)
        ? `${motivoPorEstado[data.receiveStatus] ?? 'Ajuste de recepción'} — Orden ${item.purchaseOrder.orderNumber} (${producto.name})`
        : `Orden de compra ${item.purchaseOrder.orderNumber} recibida (${producto.name})`,
      reference: item.purchaseOrder.id,
      createdBy: staffId,
    },
  })
  auditar()
  return delta.greaterThan(0)
}

/**
 * Core of the receive state-machine, shared by updatePurchaseOrderItemStatus
 * (per-item endpoint), receiveAllItems ("Recibir todo") and the mobile
 * receiveStock flow. Runs inside the caller's transaction so batch + movement
 * + currentStock commit atomically.
 *
 * Devuelve si metió mercancía (el saldo subió): el sello «Recibió» lo pone sólo una operación que metió mercancía en esa llamada
 * (hz:b269897f:D1, Codex r5 #9).
 */
export async function applyItemReceiveStatusInTx(
  tx: Prisma.TransactionClient,
  venueId: string,
  purchaseOrderId: string,
  itemId: string,
  data: UpdatePurchaseOrderItemStatusDto,
  staffId: string | undefined,
  alConfirmar: LogActionParams[],
  // Los insumos cuyo costo movió esta recepción: quien llama recalcula sus recetas DESPUÉS del commit (hz:a66e7173:D10).
  insumosConCostoNuevo: Set<string> | undefined,
  // Lotes con importe (hz:77bc0e80:D41): el interruptor que leyó quien llama al EMPEZAR su operación (una lectura por operación,
  // también con varios renglones). Obligatorio: quien llama siempre lo pasa, también apagado (`false`).
  prendido: boolean,
  // Sólo la recepción pesada de un renglón EN CAJAS (hz:8c61d087:D1, v4.1): las cajas de esta entrega y su peso real, en la unidad del
  // insumo. El lote nace con ese peso. Nadie más lo pasa.
  pesoDeLaEntrega?: { cajas: number; peso: Decimal },
): Promise<boolean> {
  // Prendido, lo que se compara, se convierte y se guarda es la cantidad que se validó, con 3 decimales en la unidad tecleada
  // (Codex r2 #1): 1.4999999999999996 g pasa como 1.500 y convertida sin redondear guardaba 0.001 kg (1.5 exacto, 0.002).
  // Lo usan el renglón del panel, la tablet, «Recibir todo» y la factura. Apagado, el número que llegó: lo de hoy.
  if (data.quantityReceived != null) data = { ...data, quantityReceived: cantidadDelInventario(prendido, data.quantityReceived) }
  // Load item scoped to PO + venue, with raw material and batches
  const loadItem = () =>
    tx.purchaseOrderItem.findFirst({
      where: {
        id: itemId,
        purchaseOrderId,
        purchaseOrder: { venueId },
      },
      include: {
        rawMaterial: true,
        product: true,
        batches: true,
        purchaseOrder: {
          select: {
            orderNumber: true,
            id: true,
            status: true,
            autoGenerated: true,
            approvedBy: true,
            approvedAt: true,
            invoices: preparedInvoiceSelection,
          },
        },
      },
    })

  // 🔴 Candado de la ORDEN antes de leer el renglón, SIEMPRE (hz:a66e7173:D1). Antes sólo se tomaba con factura: dos
  // «Recibido 5» casi a la vez leían los dos el renglón sin lotes y cada uno creaba su lote de 5 (10 en el saldo por 5
  // entregadas). Con la orden bloqueada, el segundo espera y lee el lote del primero (delta 0). También serializa la
  // recepción por factura con su aprobación o cancelación. «Recibir todo» y la factura ya la tenían por su `updateMany`.
  await tx.$queryRaw(Prisma.sql`SELECT id FROM "PurchaseOrder" WHERE id = ${purchaseOrderId} AND "venueId" = ${venueId} FOR UPDATE`)

  const item = await loadItem()

  if (!item) {
    throw new AppError('Renglón de la orden de compra no encontrado', 404)
  }
  // Lo que vio quien capturó el renglón (hz:b269897f:D1, dirección 1): si otra recepción lo movió desde entonces, «La orden
  // cambió» antes de escribir nada. Sin el dato (la tablet, «Recibir todo», la factura), como siempre.
  if (data.quantityReceivedBefore != null && !item.quantityReceived.equals(new Decimal(data.quantityReceivedBefore))) {
    throw ordenCambio()
  }

  if (
    item.purchaseOrder.autoGenerated &&
    (item.purchaseOrder.status === PurchaseOrderStatus.DRAFT ||
      (item.purchaseOrder.status === PurchaseOrderStatus.CANCELLED && !item.purchaseOrder.approvedAt))
  ) {
    throw new AppError('No se puede recibir una orden automática cancelada o pendiente de enviar.', 409)
  }

  if (item.purchaseOrder.invoices?.length) {
    assertInvoicePurchaseApproved(item.purchaseOrder)
  }

  // ── Bifurcación por tipo de renglón ──────────────────────────────────────
  // La mercancía de reventa (tienda de conveniencia) no usa lotes PEPS: su saldo
  // vive en `Inventory` y sus movimientos en `InventoryMovement`. Toda la lógica
  // de abajo —lotes, caducidad, consumo, reversión por lote— es exclusiva de
  // insumos de cocina, así que se delega ANTES de entrar.
  //
  // Se bifurca aquí y no con condicionales adentro para que el camino de insumos
  // quede BYTE-IDÉNTICO a como estaba: ningún venue que hoy compra insumos cambia
  // de comportamiento por este trabajo.
  if (item.productId) {
    return applyProductItemReceiveStatusInTx(tx, venueId, item, data, staffId, alConfirmar)
  }

  if (!item.rawMaterial) {
    throw new AppError('El renglón no apunta a ningún insumo ni producto.', 400)
  }
  // A partir de aquí el renglón es de INSUMO. `rawMaterial` local para que
  // TypeScript no exija comprobar el nulo en cada uno de los ~30 usos de abajo.
  const rawMaterial = item.rawMaterial
  // D41 · T0b (Codex t0b-r6 #1): una orden ligada a un insumo de OTRA sucursal (el móvil lo permitía hasta d96a403a2) no suma
  // existencias allá ni deja lote o movimiento de este lado.
  if (rawMaterial.venueId !== venueId) {
    throw new AppError('No se puede recibir este renglón: su insumo es de otra sucursal. Quítalo de la orden.', 409)
  }
  // T6: prendido, la marca del renglón (fuera del `omit` global), leída con la orden bloqueada. Con ella (o sin marca, sin lotes y
  // sin nada recibido), cada entrega vale `I` a la tarifa de su total (R3); si no, la regla de hoy en centavos. Apagado, ni se lee.
  const marca = prendido
    ? ((await tx.purchaseOrderItem.findFirst({ where: { id: itemId, purchaseOrderId }, select: { valuedAtLineRate: true } }))
        ?.valuedAtLineRate ?? null)
    : null
  const conLaTarifa = prendido && conTarifa({ valuedAtLineRate: marca, quantityReceived: item.quantityReceived }, item.batches.length > 0)

  // ── Compute effective received quantity in PO unit ───────────────────────
  // Only RECEIVED contributes positive stock; DAMAGED / NOT_PROCESSED /
  // PENDING all reduce the inventory footprint to zero (the goods are not
  // considered on-hand for any of those statuses).
  const newReceiveStatus = data.receiveStatus
  const newQtyReceivedInPoUnit =
    newReceiveStatus === PurchaseOrderItemStatus.RECEIVED
      ? new Decimal(data.quantityReceived !== undefined ? data.quantityReceived : item.quantityReceived.toNumber())
      : new Decimal(0)

  if (newQtyReceivedInPoUnit.greaterThan(item.quantityOrdered)) {
    throw new AppError(
      `No se puede recibir ${newQtyReceivedInPoUnit.toString()} ${item.unit} de ${rawMaterial.name}: excede la cantidad ordenada (${item.quantityOrdered.toString()} ${item.unit}).`,
      400,
    )
  }

  // ── Unit compatibility (PO unit ↔ RawMaterial unit) ──────────────────────
  // D41 · T0b: nunca se convierte entre °C y °F (desplazamiento: 10 °C = 50 °F, y «Dañado» bajaría a 0 °C = 32 °F). En la
  // misma unidad no hay conversión y el renglón viejo se recibe o se cierra como siempre (Codex t0b-r1 #5, r2 #1).
  if (convierteEntreTemperaturas(item.unit, rawMaterial.unit)) {
    throw new AppError(`No se puede recibir ${rawMaterial.name}: ${TEMPERATURA_NO_ES_CANTIDAD}`, 400)
  }
  if (item.unit !== rawMaterial.unit && !areUnitsCompatible(item.unit, rawMaterial.unit)) {
    throw new AppError(
      `La unidad ${item.unit} de la orden es incompatible con la unidad ${rawMaterial.unit} del insumo "${rawMaterial.name}".`,
      400,
    )
  }

  // Presentación de compra congelada al ordenar ("50 cajas"): la cantidad del
  // renglón está EN CAJAS y una caja trae `presentationFactor` unidades base.
  // Esto vive aquí, en el único punto de conversión del núcleo compartido, para
  // que los TRES caminos de recepción (por renglón, "Recibir todo" y el flujo
  // móvil) conviertan igual. Sin factor, todo se comporta byte-idéntico a antes.
  const presentationFactor = item.presentationFactor ? new Decimal(item.presentationFactor) : null
  if (presentationFactor && (!presentationFactor.isFinite() || presentationFactor.lte(0))) {
    throw new AppError(`La presentación "${item.presentationName}" tiene un factor inválido; corrige el insumo antes de recibir.`, 400)
  }

  const toRmUnit = (qInPoUnit: Decimal): Decimal => {
    if (presentationFactor) return qInPoUnit.mul(presentationFactor)
    return item.unit === rawMaterial.unit ? qInPoUnit : new Decimal(convertUnit(qInPoUnit.toNumber(), item.unit, rawMaterial.unit))
  }

  // Peso variable (hz:8c61d087:D1, v4.1 «las cajas cuentan, los kilos pagan»): un renglón EN CAJAS recibido pesando lleva en sus lotes
  // el peso real, así que lo recibido en el insumo ya no es cajas × factor. Desde su primera entrega pesada (`weighedAt`): una entrega
  // pesada suma su peso; una sin pesar (tablet, «Recibir todo», factura) suma sus cajas × factor; bajar cajas («Dañado», «No recibido»,
  // recibir menos) quita el PROMEDIO por caja del renglón. Sin marca y sin pesada, byte-idéntico a antes.
  const pesoVariable = presentationFactor !== null && (item.weighedAt != null || pesoDeLaEntrega !== undefined)
  // El peso es de ESTA entrega: sus cajas tienen que ser las que suben «Recibido» bajo el candado de la orden.
  if (pesoDeLaEntrega && (!presentationFactor || !newQtyReceivedInPoUnit.minus(item.quantityReceived).equals(pesoDeLaEntrega.cajas))) {
    throw ordenCambio()
  }
  // El importe de una entrega pesada sale de «total × kilos ÷ kilos pedidos» con lo pedido a 3 decimales (D41). Si el estimado de la
  // orden no cabe en 3 decimales, esa cuenta cambia la tarifa (0.0044 kg → 0.004) o la deja en $0 (0.0004 → 0): no se pesa, se recibe
  // sin pesar como siempre (Codex r8 #3, r9 #1 y #3; cajas de milésimas de gramo, extremadamente raro).
  const pedidoEnInsumo = toRmUnit(item.quantityOrdered)
  if (pesoDeLaEntrega && !pedidoEnInsumo.equals(pedidoEnInsumo.toDecimalPlaces(3))) {
    throw new AppError(
      `Lo pedido de "${rawMaterial.name}" (${pedidoEnInsumo.toString()} ${rawMaterial.unit}) tiene más de 3 decimales: ese renglón no se puede recibir pesando.`,
      400,
    )
  }
  const objetivoEnInsumo = (recibidoEnLotes: Decimal): Decimal => {
    // Con los decimales que guarda la base (3): 1 oz son 28.3495 g, el lote guardó 28.350 y volver a guardar la misma onza no
    // debe verse como una baja (Codex bloque 0 r1 #5).
    if (!pesoVariable) return toRmUnit(newQtyReceivedInPoUnit).toDecimalPlaces(3)
    const antes = item.quantityReceived
    if (newQtyReceivedInPoUnit.greaterThan(antes)) {
      const entra = pesoDeLaEntrega ? new Decimal(pesoDeLaEntrega.peso) : toRmUnit(newQtyReceivedInPoUnit.minus(antes))
      return recibidoEnLotes.add(entra).toDecimalPlaces(3)
    }
    if (newQtyReceivedInPoUnit.equals(antes)) return recibidoEnLotes
    if (antes.isZero()) return new Decimal(0)
    return recibidoEnLotes.mul(newQtyReceivedInPoUnit).div(antes).toDecimalPlaces(3)
  }

  // ── Aggregate existing batches for this item ─────────────────────────────
  // «Ya recibido» = la cantidad inicial de TODOS los lotes del renglón (familia 2a, bloque 0; hz:nube0000:nab22d0c). Antes sólo
  // contaban los ACTIVE/DEPLETED: con el lote de 5 retenido o caducado, volver a guardar «Recibido 5» creaba OTRO lote de 5 y, al
  // liberar el primero, el insumo quedaba con 10 por 5 que llegaron. Los lotes que una corrección dejó en 0 suman 0.
  // Sólo lo que queda en los lotes ACTIVE se puede sacar: lo caducado ya salió como merma, igual que lo consumido, y lo retenido
  // está fuera hasta que se libere. Por eso una baja sólo pasa si lo vivo la cubre (abajo).
  // Los lotes se suman en su número guardado, como el resto del inventario (liberar, la presentación): convertir sólo aquí
  // dejaba la recepción en otra escala que lo demás cuando el insumo cambió de unidad (Codex bloque 0 r1 #1 y #4).
  const huellaDe = (lotes: typeof item.batches) => {
    const vivos = lotes.filter(b => b.status === BatchStatus.ACTIVE || b.status === BatchStatus.DEPLETED)
    const recibido = lotes.reduce((acc, b) => acc.add(b.initialQuantity), new Decimal(0))
    const restante = vivos.reduce((acc, b) => acc.add(b.remainingQuantity), new Decimal(0))
    const retenido = lotes
      .filter(b => b.status === BatchStatus.QUARANTINED)
      .reduce((acc, b) => acc.add(b.remainingQuantity), new Decimal(0))
    return { liveBatches: vivos, receivedTotal: recibido, liveRemainingTotal: restante, retainedRemainingTotal: retenido }
  }
  let huella = huellaDe(item.batches)
  let saldoDelInsumo = rawMaterial.currentStock
  let newQtyInRmUnit = objetivoEnInsumo(huella.receivedTotal)

  // 🔴 Si va a SACAR mercancía (delta negativo: «Dañado», «No recibido», recibir menos), los lotes del renglón se BLOQUEAN y se
  // releen antes de decidir (hz:a66e7173:D1). Sin esto, «Dañado» mientras una venta consumía el mismo lote escribía
  // `remainingQuantity` desde una lectura vieja y devolvía lo que la venta ya había tomado. Lotes primero, como la venta (lotes →
  // insumo; el insumo lo bloquea después `leerSaldoConCandado`): si la venta tiene el lote, aquí se espera a que termine.
  // Al AMPLIAR (delta positivo) no se toca ningún lote viejo: sólo se crea uno nuevo, y la orden ya está bloqueada (Codex r3 #2:
  // tomarlos retenía los lotes de una compra larga mientras una venta con `NOWAIT` agotaba sus intentos). Sin movimiento (delta
  // 0) tampoco: «Recibir todo» o «No recibido» pasan por renglones sin cambio.
  if (newQtyInRmUnit.minus(huella.receivedTotal).isNegative()) {
    await tx.$queryRaw(
      Prisma.sql`SELECT id FROM "StockBatch" WHERE "purchaseOrderItemId" = ${item.id} AND "venueId" = ${venueId} ORDER BY "receivedDate" ASC, id ASC FOR UPDATE`,
    )
    const fresco = await loadItem()
    if (!fresco?.rawMaterial) throw new AppError('Renglón de la orden de compra no encontrado', 404)
    huella = huellaDe(fresco.batches)
    saldoDelInsumo = fresco.rawMaterial.currentStock
    newQtyInRmUnit = objetivoEnInsumo(huella.receivedTotal)
  } else if (newQtyInRmUnit.greaterThan(huella.receivedTotal)) {
    // Al AMPLIAR, el insumo se bloquea PRIMERO (orden de una entrada, D14) y los lotes del renglón se releen después (Codex r4
    // #1): quien libera o retiene un lote del renglón tiene el insumo, así que la relectura ya ve su cambio. Con la lectura de
    // antes del candado, una liberación confirmada en medio no contaba y la recepción metía otra vez lo que el lote ya traía.
    saldoDelInsumo = (await leerSaldoConCandado(tx, venueId, rawMaterial.id)) ?? saldoDelInsumo
    const fresco = await loadItem()
    if (!fresco?.rawMaterial) throw new AppError('Renglón de la orden de compra no encontrado', 404)
    // hz:e178c47d:D1: leído con el insumo bloqueado, así que un borrado en curso ya terminó o espera. Sin esto, el saldo y el costo
    // de la mercancía entraban a un insumo que ya no se ve en ningún lado. Cerrar el renglón sin mercancía («No recibido») sí pasa.
    if (fresco.rawMaterial.deletedAt) {
      throw insumoBorradoNoSeRecibe(fresco.rawMaterial.name)
    }
    huella = huellaDe(fresco.batches)
    newQtyInRmUnit = objetivoEnInsumo(huella.receivedTotal)
    // Si ya no amplía (lo liberado alcanza o rebasa lo nuevo), los lotes que habría que tocar no están bloqueados: se pide guardar otra vez.
    if (newQtyInRmUnit.lessThan(huella.receivedTotal)) {
      throw new AppError(
        'Un lote de este producto o insumo cambió mientras guardabas (se liberó o se retuvo). Vuelve a guardar la recepción.',
        409,
      )
    }
  }
  const { liveBatches, receivedTotal, liveRemainingTotal, retainedRemainingTotal } = huella
  // Peso variable: bajar cajas no puede dejar cajas recibidas sin peso (el promedio de unos gramos redondea a 0.000; Codex r5 #6).
  if (pesoVariable && newQtyReceivedInPoUnit.greaterThan(0) && newQtyInRmUnit.isZero() && receivedTotal.greaterThan(0)) {
    throw new AppError(
      `Al bajar a ${newQtyReceivedInPoUnit.toString()} ${item.presentationName ?? item.unit} de "${rawMaterial.name}" no queda peso que conservar. Regresa el renglón a pendiente y recíbelo otra vez pesando.`,
      400,
    )
  }
  // Lo que ya salió para siempre: consumido o caducado. Lo retenido no cuenta aquí: liberarlo lo devuelve a lo vivo.
  const consumedTotal = receivedTotal.minus(liveRemainingTotal).minus(retainedRemainingTotal)

  // Cannot end up with less effective stock than what's already been consumed
  // by recipes/sales — that history is locked in.
  if (newQtyInRmUnit.lessThan(consumedTotal)) {
    throw new AppError(
      `No se puede ajustar a ${newQtyReceivedInPoUnit.toString()} ${item.unit}: ya se consumieron o caducaron ${consumedTotal.toString()} ${rawMaterial.unit} de este insumo en ventas u otros movimientos. Haz un ajuste manual de inventario si es necesario.`,
      400,
    )
  }

  // Lo vivo no alcanza para la baja y el resto está retenido: lo retenido no se vacía desde aquí (al liberarlo regresaría lo que se
  // dijo que no llegó). Liberarlo sí deja hacer la baja, porque ya no es lo consumido de arriba (Codex bloque 0 r1 #8).
  if (newQtyInRmUnit.lessThan(receivedTotal.minus(liveRemainingTotal))) {
    throw new AppError(`"${rawMaterial.name}" tiene un lote retenido: libéralo antes de bajar lo recibido a esa cantidad.`, 409)
  }

  const deltaInRmUnit = newQtyInRmUnit.minus(receivedTotal)

  // Una entrega que al convertir a la unidad del insumo queda en 0 (0.4 g de un insumo en kilos: el inventario guarda 3 decimales)
  // no se guarda: el renglón diría «Recibido» sin lote ni movimiento, la orden podía cerrarse y la constancia del número de envío
  // contestaba «ya entró» (Codex r6 #3, hz:b269897f:D1). Volver a guardar lo mismo (1 oz que quedó en 28.350 g) no sube lo recibido
  // del renglón y sigue pasando.
  if (newQtyReceivedInPoUnit.greaterThan(item.quantityReceived) && deltaInRmUnit.isZero()) {
    throw new AppError(
      `${newQtyReceivedInPoUnit.minus(item.quantityReceived).toString()} ${item.unit} de "${rawMaterial.name}" es menos de lo que el inventario registra en ${rawMaterial.unit} (3 decimales). Recibe una cantidad mayor o cambia la unidad del renglón.`,
      400,
    )
  }
  const entra = deltaInRmUnit.greaterThan(0)
  if (conLaTarifa && entra && item.total.isNegative()) throw totalNegativo(rawMaterial.name)

  // ── 1. Update the PurchaseOrderItem metadata always ──────────────────────
  await tx.purchaseOrderItem.update({
    where: { id: itemId },
    data: {
      receiveStatus: newReceiveStatus,
      quantityReceived:
        data.receiveStatus === PurchaseOrderItemStatus.RECEIVED
          ? data.quantityReceived !== undefined
            ? new Decimal(data.quantityReceived)
            : item.quantityReceived
          : new Decimal(0),
      notes: data.notes !== undefined ? data.notes : item.notes,
      // T6: la primera entrega de un renglón nuevo lo marca, con la orden bloqueada.
      ...(conLaTarifa && entra && marca === null ? { valuedAtLineRate: true } : {}),
      // v4.1: la primera entrega pesada de un renglón en cajas lo marca; desde ahí sus lotes guardan el peso real.
      ...(pesoDeLaEntrega && !item.weighedAt ? { weighedAt: new Date() } : {}),
    },
  })

  // ── Audit: capture how each item was received (condition per item) ────────
  // La bitácora no debe decir «recibido» de algo que no se hizo: un 409 de los lotes de abajo (Codex D14 r5 #2) o un renglón
  // posterior de la misma recepción (r6) deshacen la transacción entera. El asiento va como DATO en `alConfirmar` y lo escribe
  // quien llama cuando se confirma TODA la operación (así el cuerpo que repite el bloqueo mutuo no toca la bitácora, D1).
  const auditar = () =>
    alConfirmar.push({
      staffId: staffId ?? null,
      venueId,
      action: 'PURCHASE_ORDER_ITEM_RECEIVED',
      entity: 'PurchaseOrder',
      entityId: purchaseOrderId,
      data: {
        purchaseOrderItemId: itemId,
        rawMaterialId: rawMaterial.id,
        status: newReceiveStatus,
        quantityReceived: Number(newQtyReceivedInPoUnit ?? 0),
      },
    })

  // ── 2. Apply inventory side-effects only when there's an actual delta ────
  if (deltaInRmUnit.isZero()) {
    auditar()
    return false
  }

  // Las dos ramas lo vuelven a leer con el insumo bloqueado (D14); en la que saca, DESPUÉS de los lotes de arriba (D1): lotes → insumo.
  let previousStock = saldoDelInsumo
  let newStock = previousStock.add(deltaInRmUnit)
  // Sólo al AMPLIAR (compra que entra): el costo y el promedio del insumo (hz:a66e7173:D10). Bajar lo recibido no los toca.
  let costoDelInsumo: Awaited<ReturnType<typeof costoAlRecibirCompraEnTx>> = {}
  const receivedDate = data.receivedDate ? new Date(data.receivedDate) : new Date()

  if (deltaInRmUnit.greaterThan(0)) {
    // D14: el saldo bajo candado, ANTES de subirlo (paso 3), para que el lote nuevo pague primero la deuda de un saldo
    // negativo (ventas por receta que restaron sin lote). Sólo en esta rama: aquí no se toca ningún lote existente después
    // del candado, así que no arma un ciclo con la venta (lote → insumo). El kardex usa ese mismo saldo.
    previousStock = (await leerSaldoConCandado(tx, venueId, rawMaterial.id)) ?? previousStock
    newStock = previousStock.add(deltaInRmUnit)
    const { pagado, quedaEnLote, agotado } = pagarDeudaAlEntrar(previousStock, deltaInRmUnit)

    // Forward: create new batch for the increment
    const deltaInPoUnit = presentationFactor
      ? deltaInRmUnit.div(presentationFactor)
      : newQtyReceivedInPoUnit.minus(toPoUnitInverse(receivedTotal, item.unit, rawMaterial.unit))

    // Cost normalization: PO unitPrice is per PO unit. If RM unit differs, costPerUnit on the batch must be expressed per RM unit
    // so FIFO costing stays consistent with deductStockFIFO. La misma cuenta que usa «Revisar» de la factura XML (hz:b269897f:D1).
    // El costo del INSUMO sale del precio de la orden convertido, no del de este lote (que pasa por el delta redondeado): así los
    // dos caminos de recepción dan el mismo número (hz:a66e7173:D10).
    const {
      costoDelLote: costPerUnitInRmUnit,
      costImpact,
      costoDeCompra,
    } = costosDeLaEntrada(item, rawMaterial.unit, deltaInPoUnit, deltaInRmUnit)
    if (costoDeCompra) costoDelInsumo = await costoAlRecibirCompraEnTx(tx, venueId, rawMaterial.id, deltaInRmUnit, costoDeCompra)
    if (costoDelInsumo.costPerUnit) insumosConCostoNuevo?.add(rawMaterial.id)
    // Lotes con importe (T6): prendido, lo que vale la entrega. Con la tarifa, `I` (R3, sólo esta entrega); sin ella, lo de hoy a
    // centavos. El lote guarda su parte (R2) y muestra `I ÷ Δ`; el movimiento lleva el mismo `I`. Apagado, el lote y el movimiento de hoy.
    const importe = !prendido
      ? undefined
      : conLaTarifa
        ? valorDeLaEntrega({ total: item.total, ordenado: toRmUnit(item.quantityOrdered).toDecimalPlaces(3) }, deltaInRmUnit)
        : centavos(costImpact)
    const conImporte = importe === undefined ? null : importeAlNacer(importe, deltaInRmUnit, pagado, rawMaterial.costPerUnit)

    const batchNumber = await generateBatchNumberInTx(tx, venueId, rawMaterial.id)

    // Calculate expiration if perishable
    let expirationDate: Date | undefined
    if (rawMaterial.perishable && rawMaterial.shelfLifeDays) {
      expirationDate = new Date(receivedDate)
      expirationDate.setUTCDate(expirationDate.getUTCDate() + rawMaterial.shelfLifeDays)
    }

    const newBatch = await tx.stockBatch.create({
      data: {
        venueId,
        rawMaterialId: rawMaterial.id,
        purchaseOrderItemId: item.id,
        batchNumber,
        initialQuantity: deltaInRmUnit,
        remainingQuantity: quedaEnLote,
        unit: rawMaterial.unit,
        costPerUnit: conImporte ? conImporte.costPerUnit : costPerUnitInRmUnit,
        ...(conImporte ? { remainingValue: conImporte.remainingValue, priceMissing: entraSinPrecio(conImporte.importe) } : {}),
        receivedDate,
        expirationDate,
        status: agotado ? BatchStatus.DEPLETED : BatchStatus.ACTIVE,
        depletedAt: agotado ? receivedDate : undefined,
      },
    })
    if (conImporte) {
      await corregirAlPagarDeudaEnTx(tx, {
        venueId,
        rawMaterialId: rawMaterial.id,
        unit: rawMaterial.unit,
        saldoAntes: previousStock,
        pagado,
        importe: conImporte.importe,
        valorPagado: conImporte.valorPagado,
        lote: newBatch.id,
        reference: batchNumber,
      })
    }

    await tx.rawMaterialMovement.create({
      data: {
        venueId,
        rawMaterialId: rawMaterial.id,
        batchId: newBatch.id,
        type: RawMaterialMovementType.PURCHASE,
        quantity: deltaInRmUnit,
        unit: rawMaterial.unit,
        previousStock,
        newStock,
        costImpact: importe ?? costImpact,
        reason: `Orden de compra ${item.purchaseOrder.orderNumber} recibida (${rawMaterial.name})`,
        reference: item.purchaseOrder.id,
        createdBy: staffId,
      },
    })
  } else {
    // Insumo primero y los lotes después, sin esperar (`bloquearLotesSinEsperar`, Codex D14 r4 #1). Antes vaciaba los lotes
    // leídos al principio, sin candado, y tomaba el insumo al final: con un lote que alguien retuvo en medio, esta corrección y
    // «liberar» se esperaban entre sí (40P01), y además le volvía a restar al saldo lo que la retención ya había sacado.
    previousStock = (await leerSaldoConCandado(tx, venueId, rawMaterial.id)) ?? previousStock
    newStock = previousStock.add(deltaInRmUnit)
    // Lotes con importe (hz:77bc0e80:D41): con el interruptor de quien llama. Prendido, el importe se lee en la misma relectura bajo
    // candado (sin candado nuevo) y cada lote suelta su parte con R1; apagado, ni se lee ni se escribe. Con la marca o sin ella, igual.
    await bloquearLotesSinEsperar(
      tx,
      venueId,
      liveBatches.map(b => b.id),
    )
    const bajoCandado = await tx.stockBatch.findMany({
      where: { id: { in: liveBatches.map(b => b.id) }, venueId },
      select: { id: true, status: true, remainingQuantity: true, initialQuantity: true, ...(prendido ? { remainingValue: true } : {}) },
      take: liveBatches.length,
    })
    const cambio = liveBatches.some(b => {
      const ahora = bajoCandado.find(f => f.id === b.id)
      return (
        !ahora ||
        ahora.status !== b.status ||
        !new Decimal(ahora.remainingQuantity).equals(b.remainingQuantity) ||
        !new Decimal(ahora.initialQuantity).equals(b.initialQuantity)
      )
    })
    if (cambio) {
      throw new AppError(
        'Un lote de este renglón cambió mientras corregías la recepción (una venta o una retención). Intenta de nuevo.',
        409,
      )
    }

    // Reverse: drain existing live batches newest-first by abs(delta)
    const absDelta = deltaInRmUnit.abs()
    let remaining = absDelta
    // Sort newest first — last receives are reversed before older ones
    const sortedBatches = [...liveBatches].sort((a, b) => b.receivedDate.getTime() - a.receivedDate.getTime())
    let tomadoDeLosLotes = new Decimal(0)

    for (const batch of sortedBatches) {
      if (remaining.lessThanOrEqualTo(0)) break
      // We can only safely drain what's still remaining; consumed portion is locked
      const drainable = batch.remainingQuantity
      if (drainable.lessThanOrEqualTo(0)) continue
      const reduceBy = Decimal.min(drainable, remaining)
      const newRemainingInBatch = batch.remainingQuantity.minus(reduceBy)
      const newInitialInBatch = batch.initialQuantity.minus(reduceBy)
      const fullyReversed = newInitialInBatch.lessThanOrEqualTo(0)
      const salida = prendido
        ? tomarDelLote(
            {
              remainingQuantity: batch.remainingQuantity,
              costPerUnit: batch.costPerUnit,
              remainingValue:
                (bajoCandado.find(f => f.id === batch.id) as { remainingValue?: Decimal | null } | undefined)?.remainingValue ?? null,
            },
            reduceBy,
            true,
          )
        : null
      if (salida) tomadoDeLosLotes = tomadoDeLosLotes.add(salida.costo)
      await tx.stockBatch.update({
        where: { id: batch.id },
        data: {
          initialQuantity: newInitialInBatch,
          remainingQuantity: newRemainingInBatch,
          status: fullyReversed ? BatchStatus.QUARANTINED : batch.status,
          depletedAt: fullyReversed ? receivedDate : batch.depletedAt,
          ...(salida ? { remainingValue: salida.remainingValue } : {}),
        },
      })
      remaining = remaining.minus(reduceBy)
    }

    if (remaining.greaterThan(0)) {
      // Defensive: should be impossible given the consumedTotal guard above
      throw new AppError(
        `No se pudo revertir ${absDelta.toString()} ${rawMaterial.unit}: lotes activos insuficientes. Revisa el estado de inventario.`,
        500,
      )
    }

    const movementType =
      newReceiveStatus === PurchaseOrderItemStatus.DAMAGED
        ? RawMaterialMovementType.SPOILAGE
        : newReceiveStatus === PurchaseOrderItemStatus.NOT_PROCESSED
          ? RawMaterialMovementType.RETURN
          : RawMaterialMovementType.ADJUSTMENT // back to PENDING
    const reasonByStatus: Record<string, string> = {
      DAMAGED: 'Marcado como dañado en la entrega',
      NOT_PROCESSED: 'Marcado como no tramitado',
      PENDING: 'Reversión a pendiente',
    }

    await tx.rawMaterialMovement.create({
      data: {
        venueId,
        rawMaterialId: rawMaterial.id,
        type: movementType,
        quantity: deltaInRmUnit, // negative
        unit: rawMaterial.unit,
        previousStock,
        newStock,
        // El precio de la orden por unidad del insumo, como la entrada: con presentación el precio es POR CAJA y sin dividir entre el
        // factor el Historial mostraba $360 el kilo (Codex r3 #8). Sin factor positivo, la aproximación de antes.
        costImpact: (() => {
          // Prendido (R1): lo que de verdad salió de los lotes, para que el kardex y el importe de los lotes cuadren al centavo.
          if (prendido) return tomadoDeLosLotes.neg()
          // Lo pagado por lo que baja EN LA ORDEN, como la entrada (lo pagado), si lo recibido en la orden cuadra con los lotes:
          // 1 oz de $600 son 28.3495 g y el lote guardó 28.350; precio por gramo × 28.350 restaba $600.0106 (Codex D1 código r2 #2).
          if (toRmUnit(item.quantityReceived).toDecimalPlaces(3).equals(receivedTotal))
            return item.unitPrice.mul(newQtyReceivedInPoUnit.minus(item.quantityReceived))
          const porUnidad = costoDeCompraPorUnidadDelInsumo(item, rawMaterial.unit)
          if (porUnidad) return porUnidad.mul(deltaInRmUnit)
          return item.unitPrice.mul(
            item.unit === rawMaterial.unit
              ? deltaInRmUnit
              : new Decimal(convertUnit(deltaInRmUnit.toNumber(), rawMaterial.unit, item.unit)),
          )
        })(),
        reason: `${reasonByStatus[newReceiveStatus] ?? 'Ajuste de recepción'} — Orden ${item.purchaseOrder.orderNumber} (${rawMaterial.name})`,
        reference: item.purchaseOrder.id,
        createdBy: staffId,
      },
    })
  }

  // ── 3. Sync RawMaterial.currentStock ─────────────────────────────────────
  //
  // 🔴 INCREMENTO ATÓMICO, NO ASIGNACIÓN. `newStock` se calcula arriba como
  // `previousStock + delta` para poder estamparlo en el movimiento del kardex, y
  // esa lectura sí ocurre dentro de la transacción. Pero escribirlo como valor
  // absoluto seguiría perdiendo actualizaciones: con el aislamiento por defecto de
  // PostgreSQL (READ COMMITTED) dos transacciones concurrentes pueden leer el mismo
  // saldo y ambas escribir el suyo, y el último gana. Estar dentro de una
  // transacción NO previene esto — sólo lo previene delegar la suma a la base.
  //
  // Con `increment` el saldo queda correcto sin importar el orden de llegada.
  // Relevante para operaciones multi-sucursal donde varios paradores reciben
  // mercancía al mismo tiempo. Ver docs/DEMO-PITS-2026-08-BITACORA.md §2.
  await tx.rawMaterial.update({
    where: { id: rawMaterial.id },
    data: { currentStock: { increment: deltaInRmUnit }, ...costoDelInsumo },
  })
  auditar()
  return deltaInRmUnit.greaterThan(0)
}

/**
 * Helper: convert RM-unit quantity back to PO unit. Used to express the delta
 * in PO unit for cost normalization. Falls back to identity when units match.
 */
function toPoUnitInverse(qInRmUnit: Decimal, poUnit: Unit, rmUnit: Unit): Decimal {
  if (poUnit === rmUnit) return qInRmUnit
  return new Decimal(convertUnit(qInRmUnit.toNumber(), rmUnit, poUnit))
}

/**
 * Mark all items in a purchase order as RECEIVED with full quantities
 */
export async function receiveAllItems(
  venueId: string,
  purchaseOrderId: string,
  data: ReceiveAllItemsDto,
  staffId?: string,
): Promise<PurchaseOrder> {
  // Fetch purchase order with items
  const purchaseOrder = await prisma.purchaseOrder.findUnique({
    where: { id: purchaseOrderId, venueId },
    include: { items: true },
  })

  if (!purchaseOrder) {
    throw new AppError('Purchase order not found', 404)
  }

  // Only allow receiving on SHIPPED, CONFIRMED, or CANCELLED orders (CANCELLED to allow reverting "receive none")
  const allowedReceiveStatuses: PurchaseOrderStatus[] = [
    PurchaseOrderStatus.SHIPPED,
    PurchaseOrderStatus.CONFIRMED,
    PurchaseOrderStatus.CANCELLED,
  ]
  if (!allowedReceiveStatuses.includes(purchaseOrder.status)) {
    throw new AppError('Can only receive orders that are SHIPPED, CONFIRMED, or CANCELLED', 400)
  }
  if (purchaseOrder.autoGenerated && purchaseOrder.status === PurchaseOrderStatus.CANCELLED && !purchaseOrder.approvedAt) {
    throw new AppError('No se puede recibir una orden automática cancelada antes de enviarla.', 409)
  }

  const receivedDate = data.receivedDate ? new Date(data.receivedDate) : new Date()

  // Repite sola la transacción si choca en un bloqueo mutuo con una venta (40P01, hz:a66e7173:D1). La bitácora nace en cada
  // intento y sale en su retorno: sólo la del intento que se confirmó entero (Codex D14 r6).
  const { asientos, insumos } = await withDeadlockRetry(
    async tx => {
      const asientos: LogActionParams[] = []
      const insumos = new Set<string>()
      // Lotes con importe (hz:77bc0e80:D41): UNA lectura del modo por intento, para todos los renglones.
      const { prendido: lotesConImporte } = await modoDeLotesEnTx(tx)
      // Conditional status claim — guards against two concurrent "receive all"
      // calls both passing the pre-check above and double-creating batches. Only
      // the transaction that flips the status proceeds; the loser sees count 0.
      const claimed = await tx.purchaseOrder.updateMany({
        where: {
          id: purchaseOrderId,
          venueId,
          status: { in: allowedReceiveStatuses },
          OR: [{ autoGenerated: false }, { status: { not: PurchaseOrderStatus.CANCELLED } }, { approvedAt: { not: null } }],
        },
        data: { status: PurchaseOrderStatus.RECEIVED },
      })
      if (claimed.count === 0) {
        throw new AppError('Can only receive orders that are SHIPPED, CONFIRMED, or CANCELLED', 400)
      }
      // El reclamo ya bloqueó la orden: «¿ya había entrado mercancía?» se lee aquí, antes de escribir (hz:b269897f:D1, r4 #10).
      const yaHabiaMercancia = await yaEntroMercanciaEnTx(tx, purchaseOrderId)

      // Delegate each item to the same receive state-machine used by the
      // per-item endpoint: creates the batch (in-tx), converts PO unit → RM unit,
      // increments RawMaterial.currentStock, logs the PURCHASE movement, and is
      // idempotent (already-received items produce no stock side-effects).
      let metio = false
      for (const item of purchaseOrder.items) {
        const entro = await applyItemReceiveStatusInTx(
          tx,
          venueId,
          purchaseOrderId,
          item.id,
          {
            receiveStatus: PurchaseOrderItemStatus.RECEIVED,
            quantityReceived: item.quantityOrdered.toNumber(),
            receivedDate: receivedDate.toISOString(),
          } as UpdatePurchaseOrderItemStatusDto,
          staffId,
          asientos,
          insumos,
          lotesConImporte,
        )
        metio = entro || metio
      }
      // El sello «Recibió» lo pone la primera entrega con mercancía: si ya había, sólo llena un sello vacío (una orden reabierta
      // no pierde a quien recibió primero); si no había, esta entrega reemplaza el que hubiera. Si este «Recibir todo» no metió
      // nada (todo ya estaba en sus lotes), no se toca: no se sella una orden histórica con quien sólo apretó el botón (Codex r5 #9).
      if (metio) {
        await tx.purchaseOrder.updateMany({
          where: { id: purchaseOrderId, ...(yaHabiaMercancia ? { receivedBy: null } : {}) },
          data: { receivedBy: staffId, receivedDate },
        })
      }
      return { asientos, insumos }
    },
    { etiqueta: 'receiveAllItems' },
  )
  if (purchaseOrder.autoGenerated) broadcastPurchaseOrder(venueId, purchaseOrderId)
  asientos.forEach(asiento => void logAction(asiento))
  recalcularRecetasDeInsumosSinEsperar(venueId, [...insumos])

  // Return updated purchase order
  return await prisma.purchaseOrder.findUniqueOrThrow({
    where: { id: purchaseOrderId },
    include: {
      supplier: true,
      items: {
        include: {
          rawMaterial: true,
          product: true, // renglón de mercancía de reventa: sin esto sale anónimo
        },
      },
    },
  })
}

/**
 * Mark all items in a purchase order as NOT_PROCESSED
 */
export async function receiveNoItems(
  venueId: string,
  purchaseOrderId: string,
  data: ReceiveNoItemsDto,
  staffId?: string,
): Promise<PurchaseOrder> {
  // Fetch purchase order
  const purchaseOrder = await prisma.purchaseOrder.findUnique({
    where: { id: purchaseOrderId, venueId },
    include: { items: true },
  })

  if (!purchaseOrder) {
    throw new AppError('Purchase order not found', 404)
  }

  // También «Parcial» (hz:b269897f:D1, Codex r1 #6): una entrega parcial ya no deja la orden «Recibida», y deshacerla debe seguir
  // pudiéndose como cuando se cerraba por error.
  const allowedNotProcessedStatuses: PurchaseOrderStatus[] = [
    PurchaseOrderStatus.SHIPPED,
    PurchaseOrderStatus.CONFIRMED,
    PurchaseOrderStatus.PARTIAL,
    PurchaseOrderStatus.RECEIVED,
  ]
  if (!allowedNotProcessedStatuses.includes(purchaseOrder.status)) {
    throw new AppError('Can only mark as not processed on orders that are SHIPPED, CONFIRMED, PARTIAL, or RECEIVED', 400)
  }

  // Repite sola la transacción si choca en un bloqueo mutuo con una venta (40P01, hz:a66e7173:D1). La bitácora nace en cada
  // intento y sale en su retorno: sólo la del intento que se confirmó entero (Codex D14 r6).
  const asientos = await withDeadlockRetry(
    async tx => {
      const asientos: LogActionParams[] = []
      // Lotes con importe (hz:77bc0e80:D41): UNA lectura del modo por intento, para todos los renglones.
      const { prendido: lotesConImporte } = await modoDeLotesEnTx(tx)
      // 🔴 This used to be a blind `updateMany` that set every line to NOT_PROCESSED with
      // `quantityReceived: 0` and NEVER touched stock. If goods had already been received, the
      // warehouse kept them while the system declared they never arrived — the two silently
      // stopped agreeing, and nothing surfaced it.
      //
      // Routing each line through `applyItemReceiveStatusInTx` instead of reimplementing the
      // reversal is the whole point: that function ALREADY derives the delta from real state
      // (live batches for raw materials, inventory movements for resale merchandise) rather
      // than from `quantityReceived` — a mutable metadata column this very function zeroes
      // out. Computing against that column is what made "receive 5 → receive none → receive
      // all" leave 10 in stock for 5 delivered. It also already refuses when the goods were
      // consumed, which is the case that must never silently drive stock negative.
      //
      // Sequential, not Promise.all: they share the transaction client, and two lines of the
      // same product would race on the same inventory row.
      for (const item of purchaseOrder.items) {
        await applyItemReceiveStatusInTx(
          tx,
          venueId,
          purchaseOrderId,
          item.id,
          { receiveStatus: PurchaseOrderItemStatus.NOT_PROCESSED, notes: data.reason || 'Items not processed' },
          staffId,
          asientos,
          // Nueva en cada intento, como en los demás llamadores (el cuerpo se repite entero): «No recibido» sólo baja y nadie la lee.
          new Set<string>(),
          lotesConImporte,
        )
      }

      // Update purchase order status to CANCELLED
      await tx.purchaseOrder.update({
        where: { id: purchaseOrderId },
        data: {
          status: PurchaseOrderStatus.CANCELLED,
          notes: data.reason ? `${purchaseOrder.notes || ''}\n\nMotivo de cancelación: ${data.reason}`.trim() : purchaseOrder.notes,
        },
      })
      return asientos
    },
    { etiqueta: 'receiveNoItems' },
  )
  if (purchaseOrder.autoGenerated) broadcastPurchaseOrder(venueId, purchaseOrderId)
  asientos.forEach(asiento => void logAction(asiento))

  // Return updated purchase order
  return await prisma.purchaseOrder.findUniqueOrThrow({
    where: { id: purchaseOrderId },
    include: {
      supplier: true,
      items: {
        include: {
          rawMaterial: true,
          product: true, // renglón de mercancía de reventa: sin esto sale anónimo
        },
      },
    },
  })
}

/** ¿Ya entró mercancía a la orden? (algún renglón con lo recibido > 0). Se lee con la orden bloqueada, antes de escribir. */
export async function yaEntroMercanciaEnTx(tx: Prisma.TransactionClient, purchaseOrderId: string): Promise<boolean> {
  return Boolean(await tx.purchaseOrderItem.findFirst({ where: { purchaseOrderId, quantityReceived: { gt: 0 } }, select: { id: true } }))
}

export const TEXTO_YA_LLEGO_MERCANCIA = 'Ya llegó mercancía de esta orden: usa «Cerrar lo que falta» para quedarte con lo que llegó.'

/**
 * Una orden que ya recibió mercancía no se cancela (hz:5e629f81:D1): quedaba «Cancelada» con lo recibido en el inventario y el gasto
 * dejaba de contarla. Lo que corresponde es «Cerrar lo que falta». Se llama con la orden bloqueada, en los tres que cancelan:
 * «Cancelar orden», el PUT con `status` y la transición de `/mobile`.
 */
export async function exigirSinMercanciaParaCancelar(tx: Prisma.TransactionClient, purchaseOrderId: string): Promise<void> {
  if (await yaEntroMercanciaEnTx(tx, purchaseOrderId)) {
    throw new AppError(TEXTO_YA_LLEGO_MERCANCIA, 400, true, 'PURCHASE_ORDER_HAS_RECEIPTS')
  }
}

/**
 * Recalcula el estado de la orden por CANTIDADES (hz:b269897f:D1), y —cuando la orden pasa a
 * recibida o parcial— estampa QUIÉN recibió. La comparten el POST `/receive`, el PUT de
 * «Dañado» / «No se tramitará», «Recalcular» y la recepción por entregas (`receiveStock`):
 * - cada renglón llegó completo o está «Dañado» / «No se tramitará» → RECEIVED;
 * - todos «Dañado» / «No se tramitará» (no llegó nada) → CANCELLED;
 * - algo llegó o se marcó → PARTIAL.
 *
 * Lo segundo faltaba, y es el hueco de auditoría más grande que tenía el módulo: el
 * camino que la pantalla usa de verdad recibe renglón por renglón y después llama aquí
 * para cerrar la orden. Esta función sólo escribía `status`, así que en el flujo
 * dominante del dashboard **`receivedBy` quedaba en NULL**. En producción hay una orden
 * recibida sin responsable por exactamente esto.
 *
 * El sello lo pone SÓLO quien metió mercancía en esa llamada (hz:b269897f:D1, Codex r5 #9), y lo dice pasando `sello`: sin él
 * («Recalcular», un «Dañado» sin mercancía) no se sella nunca, también en una orden histórica sin nombre. Con él, la PRIMERA
 * entrega con mercancía (r4 #10): quien cierra una recepción parcial días después no borra a quien recibió la primera parte, y el
 * camino anterior (`receivePurchaseOrder`) lo estampa él mismo. `yaHabiaMercancia` lo lee quien llama con la orden bloqueada y
 * ANTES de escribir (`yaEntroMercanciaEnTx`): si no había entrado nada, esta entrega reemplaza un sello que no respaldaba mercancía;
 * si ya había, sólo llena un sello vacío.
 */
export async function updatePurchaseOrderStatusBasedOnItems(
  purchaseOrderId: string,
  staffId?: string,
  client: Prisma.TransactionClient | typeof prisma = prisma,
  sello?: { yaHabiaMercancia: boolean },
  subirVersionSiempre = true,
): Promise<boolean> {
  const purchaseOrder = await client.purchaseOrder.findUnique({
    where: { id: purchaseOrderId },
    include: { items: true },
  })

  if (!purchaseOrder) return false

  // Antes contaba el ESTADO del renglón, y toda recepción parcial lo deja «Recibido»: un «Dañado» en otro renglón, o una entrega
  // parcial por el POST en una orden de un renglón, cerraba la orden con mercancía pendiente y «Recibir» ya no aceptaba lo que faltaba.
  type Renglon = (typeof purchaseOrder.items)[number]
  const descartado = (i: Renglon) =>
    i.receiveStatus === PurchaseOrderItemStatus.DAMAGED || i.receiveStatus === PurchaseOrderItemStatus.NOT_PROCESSED
  // «Recibido» Y con todo lo ordenado: un renglón pendiente de 0.000 (Codex r1 #8) no cuenta como recibido.
  const resuelto = (i: Renglon) =>
    descartado(i) || (i.receiveStatus === PurchaseOrderItemStatus.RECEIVED && i.quantityReceived.gte(i.quantityOrdered))
  const tocado = (i: Renglon) => i.receiveStatus !== PurchaseOrderItemStatus.PENDING || i.quantityReceived.gt(0)

  let newStatus = purchaseOrder.status
  if (purchaseOrder.items.every(resuelto)) {
    newStatus = purchaseOrder.items.every(descartado) ? PurchaseOrderStatus.CANCELLED : PurchaseOrderStatus.RECEIVED
  } else if (purchaseOrder.items.some(tocado)) {
    newStatus = PurchaseOrderStatus.PARTIAL
  } else if (purchaseOrder.status === PurchaseOrderStatus.RECEIVED || purchaseOrder.status === PurchaseOrderStatus.PARTIAL) {
    // Una corrección dejó todos los renglones «Pendiente» y en 0 (hz:b269897f:D1, Codex r16 #7): sin esto la orden seguía
    // «Recibida» y nadie podía volver a recibirla. Vuelve a «Enviada», que las tres apps dejan recibir. Una cancelada a mano no se toca.
    newStatus = PurchaseOrderStatus.SENT
  }

  // Sellar quién recibió, la primera vez que la orden llega a recibida o parcial CON mercancía: quien sólo marcó «Dañado» o «No se
  // tramitará» no recibió nada, y el POST ya no pisa el sello (hz:b269897f:D1, Codex r2 #4).
  const entroMercancia =
    (newStatus === PurchaseOrderStatus.RECEIVED || newStatus === PurchaseOrderStatus.PARTIAL) &&
    purchaseOrder.items.some(i => i.quantityReceived.gt(0))
  const selloDeRecepcion =
    entroMercancia && staffId && sello && (!purchaseOrder.receivedBy || !sello.yaHabiaMercancia)
      ? { receivedBy: staffId, receivedDate: (sello.yaHabiaMercancia ? purchaseOrder.receivedDate : null) ?? new Date() }
      : {}

  // Siempre, aunque el estado no cambie (D51, Codex r1 #3): todo escritor de un renglón pasa por aquí con la orden bloqueada, y
  // subir la versión es lo que hace que una edición abierta antes reciba «La orden cambió mientras la editabas» en vez de
  // recrear los renglones encima de lo que se acaba de guardar (una nota, un «Dañado»). El recálculo suelto no escribe
  // renglones: sin cambio de estado ni sello, no sube la versión (D51, Codex r2 #1).
  if (!subirVersionSiempre && newStatus === purchaseOrder.status && !('receivedBy' in selloDeRecepcion)) return false
  await client.purchaseOrder.update({
    where: { id: purchaseOrderId },
    data: { status: newStatus, ...selloDeRecepcion, updatedAt: new Date() },
  })
  return purchaseOrder.autoGenerated && newStatus !== purchaseOrder.status
}

/**
 * Public function to recalculate and update purchase order status based on item statuses
 * This should be called after batch updates to ensure the order status reflects the latest item states
 */
export async function recalculatePurchaseOrderStatus(venueId: string, purchaseOrderId: string, staffId?: string): Promise<void> {
  // Verify the purchase order belongs to the venue
  const purchaseOrder = await prisma.purchaseOrder.findUnique({
    where: { id: purchaseOrderId, venueId },
    select: { id: true },
  })

  if (!purchaseOrder) {
    throw new AppError('Purchase order not found', 404)
  }

  // Con la orden bloqueada, como todo escritor de sus renglones (Codex r4 #2, hz:a66e7173:D1): sin el candado, un renglón guardado
  // entre la lectura y la escritura quedaba con un estado calculado de antes.
  const autoOrderChanged = await prisma.$transaction(async tx => {
    await apartarFolio(tx, venueId)
    await tx.$queryRaw(Prisma.sql`SELECT id FROM "PurchaseOrder" WHERE id = ${purchaseOrderId} AND "venueId" = ${venueId} FOR UPDATE`)
    return updatePurchaseOrderStatusBasedOnItems(purchaseOrderId, staffId, tx, undefined, false)
  })
  if (autoOrderChanged) broadcastPurchaseOrder(venueId, purchaseOrderId)
}

/**
 * Generate labels for purchase order items
 */
export async function generateLabels(
  venueId: string,
  purchaseOrderId: string,
  config: {
    labelType: string
    barcodeFormat: 'SKU' | 'GTIN'
    details: {
      sku: boolean
      gtin: boolean
      variantName: boolean
      price: boolean
      itemName: boolean
      unitAbbr: boolean
    }
    items: Array<{
      itemId: string
      quantity: number
    }>
  },
): Promise<{ pdfBuffer: Buffer; totalLabels: number }> {
  // 1. Fetch purchase order with items
  const purchaseOrder = await prisma.purchaseOrder.findUnique({
    where: { id: purchaseOrderId, venueId },
    include: {
      items: {
        include: {
          rawMaterial: true,
          product: { include: { variantValues: productGroupInclude.variantValues } }, // renglón de mercancía de reventa: sin esto sale anónimo
        },
      },
    },
  })

  if (!purchaseOrder) {
    throw new AppError('Purchase order not found', 404)
  }

  // 2. Filter and map items to LabelItem shape
  // Un renglón cerrado sin que llegara nada (lo pedido en 0, «Cerrar lo que falta», hz:5e629f81:D1) no lleva etiquetas, aunque una
  // ventana abierta antes del cierre lo mande (Codex r2 #14).
  const labelItems: LabelItem[] = purchaseOrder.items
    .filter(item => item.quantityOrdered.greaterThan(0) && config.items.some(i => i.itemId === item.id))
    .map(item => {
      const configItem = config.items.find(i => i.itemId === item.id)!
      // La etiqueta se imprime igual sea insumo de cocina o mercancía de tienda.
      const target = resolveLineTarget(item)
      return {
        name: target.name,
        sku: target.sku,
        gtin: target.gtin,
        // El precio al público, como las etiquetas de Artículos; `item.unitPrice` es lo que se le pagó al proveedor (hz:20bf198f:D11).
        // Un insumo no se vende: sin precio.
        price: item.product?.price?.toString() ?? null,
        unit: item.product ? unidadDelPrecio(item.product) : target.unit,
        variantName: item.product && soloLaVariante(item.product),
        labelQuantity: configItem.quantity,
      }
    })

  if (labelItems.length === 0) {
    throw new AppError('No items selected for label generation', 400)
  }

  // 3. Use shared renderer
  return renderLabelsPdf(labelItems, config)
}

/** Lo que dice la celda «IVA» del PDF de una orden por renglón, según el `ivaCompra` de ESE renglón. */
function etiquetaDelIvaDelRenglon(ivaCompra: string | null): string {
  if (ivaCompra === 'IVA_16') return '16 %'
  if (ivaCompra === 'IVA_0') return 'Tasa 0 %'
  return 'Exento'
}

/**
 * S1 (hz:b269897f:D8, diseño §102): el desglose por tasa del PDF, con 2 o más tasas, en las mismas palabras que el detalle del
 * panel. La fila de tasa 0 junta «Tasa 0 %» y «Exento» (comparten tasa): su nombre sale de los renglones de ese grupo.
 */
function lineasDelDesglosePorTasa(order: Parameters<typeof desgloseDeLaOrden>[0]): string[] {
  const filas = desgloseDeLaOrden(order)
  if (filas.length < 2) return []
  const deTasaCero = order.items.map(item => item.ivaCompra).filter(iva => iva !== 'IVA_16')
  const etiquetaTasaCero =
    deTasaCero.includes('IVA_0') && deTasaCero.includes('EXENTO')
      ? 'Tasa 0 % y exento'
      : deTasaCero.includes('EXENTO')
        ? 'Exento'
        : 'Tasa 0 %'
  return filas.map(fila =>
    fila.tasa.gt(0)
      ? `IVA ${fila.tasa.mul(100).toDecimalPlaces(2).toString()} % sobre $${conMiles(fila.base.toFixed(2))}: $${conMiles(fila.importe.toFixed(2))}`
      : `${etiquetaTasaCero} sobre $${conMiles(fila.base.toFixed(2))}`,
  )
}

/**
 * Un monto pegado al borde derecho de su columna, SIN ancho fijo: con `width`, PDFKit parte la línea cuando el texto no cabe (aun con
 * `lineBreak: false`) y el último dígito caía en el renglón de abajo. Así nunca se parte; un importe de diez cifras se recorre a la
 * izquierda en vez de romperse (hz:7b93121d:D8, Codex r2 #2).
 */
function montoAlaDerecha(doc: InstanceType<typeof PDFDocument>, texto: string, bordeDerecho: number, y: number) {
  doc.text(texto, bordeDerecho - doc.widthOfString(texto), y, { lineBreak: false })
}

/**
 * Generate PDF document for purchase order
 */
export async function generatePurchaseOrderPDF(venueId: string, purchaseOrderId: string): Promise<Buffer> {
  // Fetch purchase order with all relations
  const purchaseOrder = await prisma.purchaseOrder.findUnique({
    where: { id: purchaseOrderId, venueId },
    include: {
      supplier: true,
      venue: true,
      items: {
        include: {
          rawMaterial: true,
          product: true, // renglón de mercancía de reventa: sin esto sale anónimo
        },
      },
    },
  })

  if (!purchaseOrder) {
    throw new AppError('Purchase order not found', 404)
  }

  // Create PDF document
  const doc = new PDFDocument({
    size: 'LETTER',
    margin: 50,
  })

  const fuente = fuentesDelPdf(doc)

  const chunks: Buffer[] = []
  doc.on('data', (chunk: Buffer) => chunks.push(chunk))

  // Header
  doc.fontSize(20).font(fuente.negrita).text('ORDEN DE COMPRA', { align: 'center' })
  doc.moveDown(0.5)

  // Order number and date
  doc.fontSize(10).font(fuente.normal)
  doc.text(`Orden #: ${purchaseOrder.orderNumber}`, { align: 'right' })
  // El día del negocio, no el del servidor (UTC): hz:7b93121d:D3.
  const zona = purchaseOrder.venue.timezone
  doc.text(`Fecha: ${fechaDeLaOrden(purchaseOrder.orderDate, zona)}`, { align: 'right' })
  if (purchaseOrder.expectedDeliveryDate) {
    doc.text(`Entrega esperada: ${fechaDeLaOrden(purchaseOrder.expectedDeliveryDate, zona)}`, { align: 'right' })
  }
  doc.text(`Estado: ${etiquetaDelEstadoDeLaOrden(purchaseOrder.status)}`, { align: 'right' })

  doc.moveDown(1)

  // Two columns: Venue and Supplier
  const leftX = 50
  const rightX = 320

  // Venue info (left column)
  doc.fontSize(12).font(fuente.negrita).text('DE:', leftX, doc.y)
  doc.fontSize(10).font(fuente.normal)
  doc.text(purchaseOrder.venue.name, leftX, doc.y)
  if (purchaseOrder.venue.address) doc.text(purchaseOrder.venue.address, leftX, doc.y)
  if (purchaseOrder.venue.city && purchaseOrder.venue.state) {
    doc.text(`${purchaseOrder.venue.city}, ${purchaseOrder.venue.state}`, leftX, doc.y)
  }
  if (purchaseOrder.venue.phone) doc.text(`Tel: ${purchaseOrder.venue.phone}`, leftX, doc.y)

  // Supplier info (right column)
  const supplierY = 200
  doc.fontSize(12).font(fuente.negrita).text('PARA:', rightX, supplierY)
  doc.fontSize(10).font(fuente.normal)
  doc.text(purchaseOrder.supplier.name, rightX, doc.y)
  if (purchaseOrder.supplier.contactName) doc.text(`Contacto: ${purchaseOrder.supplier.contactName}`, rightX, doc.y)
  if (purchaseOrder.supplier.email) doc.text(`Email: ${purchaseOrder.supplier.email}`, rightX, doc.y)
  if (purchaseOrder.supplier.phone) doc.text(`Tel: ${purchaseOrder.supplier.phone}`, rightX, doc.y)
  if (purchaseOrder.supplier.address) doc.text(purchaseOrder.supplier.address, rightX, doc.y)

  doc.moveDown(2)

  // Items table
  const tableTop = doc.y + 20
  // D8: una orden por renglón lleva una columna «IVA» por renglón. Su ancho sale del de «Producto»: la tabla sigue de x = 50 a 560 y
  // cantidad, precio y total no se mueven. Una orden en cabecera (D51) queda con sus cuatro columnas de siempre.
  const porRenglon = ordenPorRenglon(purchaseOrder)
  const tableHeaders = porRenglon
    ? ['Producto', 'IVA', 'Cantidad', 'Precio Unit.', 'Total']
    : ['Producto', 'Cantidad', 'Precio Unit.', 'Total']
  const colWidths = porRenglon ? [185, 60, 80, 90, 90] : [250, 80, 90, 90]
  const colX = porRenglon ? [50, 235, 300, 380, 470] : [50, 300, 380, 470]
  const [colNombre, colIva, colCantidad, colPrecio, colTotal] = porRenglon ? [0, 1, 2, 3, 4] : [0, -1, 1, 2, 3]

  // Table header
  doc.fontSize(10).font(fuente.negrita)
  tableHeaders.forEach((header, i) => {
    doc.text(header, colX[i], tableTop, { width: colWidths[i], align: i === 0 ? 'left' : 'right' })
  })

  // Horizontal line
  doc
    .moveTo(50, tableTop + 15)
    .lineTo(560, tableTop + 15)
    .stroke()

  // Table rows
  doc.font(fuente.normal)
  let yPosition = tableTop + 25

  purchaseOrder.items.forEach(item => {
    // El importe guardado del renglón, no otra multiplicación en punto flotante: 4 × $12.50625 salía $50.02 y el renglón es $50.03 (Codex D1 código r13 #4).
    const itemTotal = item.total.toNumber()

    // El PDF que ve el proveedor lista igual insumos de cocina y mercancía de tienda.
    const nombre = resolveLineTarget(item).name
    // Un renglón cerrado con «Cerrar lo que falta» dice cuánto se pidió al principio (hz:5e629f81:D1): «9 kg (de 10)».
    const deOriginal =
      item.quantityOrderedOriginal != null && item.quantityOrderedOriginal.greaterThan(item.quantityOrdered)
        ? ` (de ${item.quantityOrderedOriginal})`
        : ''
    const cantidad = `${item.quantityOrdered} ${unidadDelRenglon(item)}${deOriginal}`

    // Una presentación larga («Bulto de 25 kg») no cabe en su columna y baja a otro renglón. Se mide ANTES de pintar:
    // si la fila no cabe en lo que queda de la página, empieza en la siguiente, con sus cuatro columnas juntas (si se
    // pintaba primero, la cantidad cruzaba el pie y el precio caía solo en la página nueva, Codex D1 r1). 712 = el
    // «> 700» de antes para una fila de una línea (12 pt).
    const alto = Math.max(
      doc.heightOfString(nombre, { width: colWidths[colNombre] }),
      doc.heightOfString(cantidad, { width: colWidths[colCantidad] }),
    )
    if (yPosition + alto > 712) {
      doc.addPage()
      yPosition = 50
    }

    doc.text(nombre, colX[colNombre], yPosition, { width: colWidths[colNombre] })
    if (porRenglon) {
      doc.text(etiquetaDelIvaDelRenglon(item.ivaCompra), colX[colIva], yPosition, { width: colWidths[colIva], align: 'right' })
    }
    doc.text(cantidad, colX[colCantidad], yPosition, {
      width: colWidths[colCantidad],
      align: 'right',
    })
    montoAlaDerecha(doc, `$${conMiles(item.unitPrice.toFixed(2))}`, colX[colPrecio] + colWidths[colPrecio], yPosition)
    montoAlaDerecha(doc, `$${conMiles(itemTotal.toFixed(2))}`, colX[colTotal] + colWidths[colTotal], yPosition)

    // El siguiente artículo empieza debajo de lo más alto de esta fila, no encima.
    yPosition += Math.max(20, alto + 8)
  })

  // El bloque de totales (raya, subtotal, IVA, comisión y TOTAL) va completo en una página y arriba del pie fijo
  // (y=720): se mide ANTES de pintarlo. Si no, «TOTAL:» y su importe podían caer en páginas distintas (Codex D1 r2).
  // Las líneas por tasa (sólo por renglón y con 2 o más tasas) van debajo del IVA, 14 pt cada una más 6 al final, en la misma página.
  const lineasPorTasa = porRenglon ? lineasDelDesglosePorTasa(purchaseOrder) : []
  // Con desglose, el IVA se imprime aunque sea $0.00, como en el detalle (Codex r2, R2-1); sin él, un IVA de $0 no se imprime.
  const conIva = lineasPorTasa.length > 0 || (!!purchaseOrder.taxAmount && purchaseOrder.taxAmount.toNumber() > 0)
  const renglonesDeTotales = 2 + (conIva ? 1 : 0) + (purchaseOrder.commission && purchaseOrder.commission.toNumber() > 0 ? 1 : 0)
  const altoDelDesglose = lineasPorTasa.length > 0 ? lineasPorTasa.length * 14 + 6 : 0
  if (yPosition + 20 + 15 + renglonesDeTotales * 20 + altoDelDesglose > 712) {
    doc.addPage()
    yPosition = 50
  }

  // Summary section
  yPosition += 20

  // Horizontal line
  doc.moveTo(380, yPosition).lineTo(560, yPosition).stroke()

  yPosition += 15

  // Subtotal
  doc.font(fuente.normal)
  doc.text('Subtotal:', 380, yPosition)
  montoAlaDerecha(doc, `$${conMiles(purchaseOrder.subtotal.toFixed(2))}`, 560, yPosition)
  yPosition += 20

  // Tax
  if (conIva) {
    // Por renglón no hay una tasa única: «IVA estimado», sin porcentaje (el de cada renglón va en su columna).
    const etiquetaIva = porRenglon ? 'IVA estimado' : conTasa('IVA', purchaseOrder.taxRate.toNumber(), purchaseOrder.taxAmount.toNumber())
    doc.text(`${etiquetaIva}:`, 380, yPosition)
    montoAlaDerecha(doc, `$${conMiles(purchaseOrder.taxAmount.toFixed(2))}`, 560, yPosition)
    yPosition += 20
    // De 300 a 560, pegadas a la derecha: un importe de millones cabe en una sola línea.
    if (lineasPorTasa.length > 0) {
      doc.fontSize(8)
      for (const linea of lineasPorTasa) {
        doc.text(linea, 300, yPosition - 6, { width: 260, align: 'right' })
        yPosition += 14
      }
      doc.fontSize(10)
      yPosition += 6
    }
  }

  // Commission
  if (purchaseOrder.commission && purchaseOrder.commission.toNumber() > 0) {
    doc.text(`${conTasa('Comisión', purchaseOrder.commissionRate.toNumber(), purchaseOrder.commission.toNumber())}:`, 380, yPosition)
    montoAlaDerecha(doc, `$${conMiles(purchaseOrder.commission.toFixed(2))}`, 560, yPosition)
    yPosition += 20
  }

  // Total
  doc.fontSize(12).font(fuente.negrita)
  doc.text('TOTAL:', 380, yPosition)
  montoAlaDerecha(doc, `$${conMiles(purchaseOrder.total.toFixed(2))}`, 560, yPosition)

  // Notes
  if (purchaseOrder.notes) {
    yPosition += 40
    if (yPosition > 650) {
      doc.addPage()
      yPosition = 50
    }

    doc.fontSize(10).font(fuente.negrita).text('NOTAS:', 50, yPosition)
    yPosition += 15
    doc.fontSize(9).font(fuente.normal).text(purchaseOrder.notes, 50, yPosition, { width: 500 })
  }

  // Footer. Va fijo en y=720: si lo último que se pintó (unas notas largas) ya bajó hasta ahí, va en otra página para no
  // encimarse.
  if (doc.y > 712) doc.addPage()
  const footerY = 720
  doc.fontSize(8).font(fuente.normal).text('Generado por Avoqado', 50, footerY, { align: 'center', width: 500 })
  doc.text(`Fecha de generación: ${new Date().toLocaleDateString('es-MX', { timeZone: zonaValida(zona) })}`, 50, footerY + 10, {
    align: 'center',
    width: 500,
  })

  // Finalize PDF
  doc.end()

  // Wait for PDF to finish and return buffer
  const pdfBuffer = await new Promise<Buffer>(resolve => {
    doc.on('end', () => {
      resolve(Buffer.concat(chunks))
    })
  })

  return pdfBuffer
}
