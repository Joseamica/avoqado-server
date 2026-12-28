import { createHash, randomUUID } from 'node:crypto'
import {
  BatchStatus,
  InterVenueTransferMode,
  InterVenueTransferStatus,
  InterVenueTransferVarianceReason,
  Prisma,
  RawMaterialMovementType,
  StaffRole,
  Unit,
} from '@prisma/client'
import { Decimal } from '@prisma/client/runtime/library'
import AppError from '@/errors/AppError'
import prisma from '@/utils/prismaClient'
import { crearYMarcar } from '@/utils/quedaHecho'
import { withSerializableRetry } from '@/utils/serializableRetry'
import { utcTs } from '@/utils/sqlDates'
import type { Revisar } from '@/utils/ensayar'
import { parseDbDateRange, venueStartOfDay, zonaValida } from '@/utils/datetime'
import logger from '@/config/logger'
import { venueHasFeatureAccess } from '@/services/access/basePlan.service'
import { logAction } from '@/services/dashboard/activity-log.service'
import { costoPromedioAlEntrar, markExpiredBatches, pagarDeudaAlEntrar } from '@/services/dashboard/fifoBatch.service'
import { recalcularRecetasDeInsumosSinEsperar } from '@/services/dashboard/costRecalculationTrigger.service'
import { destinoDeLoDevuelto } from '@/services/inventory/destinoDeLoDevuelto'
import { COSTO_POR_UNIDAD_MAXIMO, DECIMALES_DEL_COSTO_POR_UNIDAD } from '@/services/inventory/decimalesDelCosto'
import { rechazarSiExcedeLaPrecision } from '@/services/inventory/precisionDelInventario'
import { corregirAlPagarDeudaEnTx } from '@/services/inventory/deudaConValor'
import { centavos, importeInicial, tomarDelLote, valorAcumulado } from '@/services/inventory/importeDelLote'
import { modoDeLotesEnTx } from '../inventory/modoDeLotes'
import {
  allocateDispatchFIFO,
  assertTransferQuantities,
  assertTransferTransition,
  baseDeLaPresentacion,
  calculateVarianceCostFIFO,
  deriveTransferCompletionStatus,
  importeDelRenglon,
  presentacionDeLaBase,
  tramosFIFO,
} from './interVenueTransfer.domain'
import { pintarRemision } from './interVenueTransferRemission'

/** Todos nacen en el mismo instante: `id` los deja en el orden en que se capturaron (el mismo insumo puede ir varias veces). */
const ORDEN_DE_LOS_RENGLONES = [{ createdAt: 'asc' }, { id: 'asc' }] satisfies Prisma.InterVenueTransferItemOrderByWithRelationInput[]

const TRANSFER_DETAIL_INCLUDE = Prisma.validator<Prisma.InterVenueTransferInclude>()({
  sourceVenue: { select: { id: true, name: true, operationalRole: true, salesEnabled: true } },
  destinationVenue: { select: { id: true, name: true, operationalRole: true, salesEnabled: true } },
  items: {
    orderBy: ORDEN_DE_LOS_RENGLONES,
    include: {
      sourceRawMaterial: { select: { id: true, name: true, sku: true, unit: true, storageLocation: true } },
      destinationRawMaterial: { select: { id: true, name: true, sku: true, unit: true } },
      allocations: {
        orderBy: { allocationOrder: 'asc' },
        include: {
          sourceBatch: { select: { batchNumber: true } },
          destinationBatch: { select: { batchNumber: true } },
        },
      },
    },
  },
  receipts: { orderBy: { receivedAt: 'asc' }, include: { lines: true } },
  varianceResolutions: { orderBy: { resolvedAt: 'asc' }, include: { lines: true } },
})

/**
 * Una cantidad viaja en la unidad base (`quantity`, lo de siempre: tablet, MCP, panel viejo) o en la presentación del renglón
 * (`presentationQuantity`: «3 cajas»). Una de las dos, nunca ambas. CEDIS fase 2 (hz:5e629f81:D4).
 */
export interface CantidadCapturada {
  quantity?: Prisma.Decimal.Value
  presentationQuantity?: Prisma.Decimal.Value
}

export interface CreateInterVenueTransferInput {
  mode: InterVenueTransferMode
  sourceVenueId: string
  destinationVenueId: string
  externalReference?: string
  notes?: string
  fiscalUuid?: string
  fiscalReference?: string
  items: Array<
    CantidadCapturada & {
      sourceRawMaterialId: string
      destinationRawMaterialId: string
      /** Con `presentationQuantity`: el nombre de una presentación del insumo de ORIGEN. El factor y el precio los pone el servidor. */
      presentationName?: string
      /**
       * La equivalencia y el precio de surtido que la persona tenía en pantalla (precio `null` = «Sin precio»). Son testigos, nunca lo que
       * se guarda: van siempre con la presentación y, si algo ya cambió, 409 `PRESENTATION_CHANGED`.
       */
      presentationFactor?: Prisma.Decimal.Value
      presentationPrice?: Prisma.Decimal.Value | null
      /** Para qué área de la tienda va («Cafetería»): etiqueta de texto, no mueve inventario por área. */
      destinationArea?: string
      notes?: string
    }
  >
}

export interface DispatchInterVenueTransferInput {
  idempotencyKey: string
  /** La versión del traslado que vio la persona al capturar; sin ella no se compara (apps viejas, MCP). */
  expectedVersion?: number
  items: Array<CantidadCapturada & { itemId: string; shortfallReason?: string }>
}

export interface ReceiveInterVenueTransferInput {
  idempotencyKey: string
  /** La versión del traslado que vio la persona al capturar; sin ella no se compara (apps viejas, MCP). */
  expectedVersion?: number
  /** «Sí, llegaron otras» tras el 409 `RECEIVE_LOOKS_REPEATED`. */
  confirmarRepetida?: boolean
  notes?: string
  items: Array<CantidadCapturada & { itemId: string }>
}

export interface ResolveInterVenueTransferVarianceInput {
  idempotencyKey: string
  /** La versión del traslado que vio la persona al capturar; sin ella no se compara (apps viejas, MCP). */
  expectedVersion?: number
  notes?: string
  items: Array<{
    itemId: string
    quantity: Prisma.Decimal.Value
    reason: InterVenueTransferVarianceReason
    notes?: string
  }>
}

/** hz:39ee10e9:D9 · Lo que sale en cada renglón, para enseñarlo antes de confirmar y compararlo al guardar. */
export interface RenglonQueSale {
  itemId: string
  rawMaterialId: string
  nombre: string
  unit: Unit
  sale: number
  pidieron: number
  /** «2 caja»: cuántas, si el renglón va en presentación y son exactas. */
  enPresentacion: { nombre: string; sale: number; pidieron: number | null } | null
  motivo: string | null
  /** Para qué área de la tienda va. */
  area: string | null
  habia: number
  quedan: number
  costo: number
}
/** Cada diferencia que se cierra, y lo que le queda pendiente al renglón. */
export interface DiferenciaQueSeCierra {
  itemId: string
  cantidad: number
  reason: InterVenueTransferVarianceReason
  costo: number
  pendiente: number
}

/**
 * R3 de traslados (hz:77bc0e80:D41): lo que vale el tramo `[desde, desde + q)` de una asignación y la tarifa con que entra al
 * promedio del destino. `prendido` se lee UNA vez por operación y llega aquí sin default.
 *  - apagado ⇒ `null`: quien llama sigue con la regla de hoy (`q × costPerUnit`, sin redondear).
 *  - prendido con `valueDispatched` ⇒ `V(desde + q) − V(desde)` en centavos; la tarifa es `valueDispatched ÷ quantityDispatched`
 *    sin redondear (no el tramo en centavos: 1 kg de un envío de 3 kg por $0.01 vale $0.00 pero no es gratis).
 *  - prendido sin `valueDispatched` (despachada apagado) ⇒ la regla de hoy, en centavos para el lote, y su costo como tarifa.
 */
function tramoDeLaAsignacion(
  asignacion: { quantityDispatched: Decimal.Value; costPerUnit: Decimal.Value; valueDispatched?: Decimal.Value | null },
  desde: Decimal,
  q: Decimal,
  prendido: boolean,
): { valor: Decimal; tarifa: Decimal } | null {
  if (!prendido) return null
  const { valueDispatched: total, quantityDispatched: n } = asignacion
  if (total == null) return { valor: centavos(q.mul(asignacion.costPerUnit)), tarifa: new Decimal(asignacion.costPerUnit) }
  return {
    valor: valorAcumulado(total, n, desde.add(q)).sub(valorAcumulado(total, n, desde)),
    // Una que no cabe en la columna del costo (un gramo de $1,000: $1,000,000 el kilo) entra con el costo del lote de origen.
    tarifa: new Decimal(total).div(n).greaterThan(COSTO_POR_UNIDAD_MAXIMO)
      ? new Decimal(asignacion.costPerUnit)
      : new Decimal(total).div(n),
  }
}

/** Un lote destino ya bloqueado. Las tres últimas columnas sólo vienen prendido. */
type LoteDestinoBloqueado = {
  id: string
  status: BatchStatus
  expirationDate: Date | null
  batchNumber: string
  remainingQuantity?: Prisma.Decimal
  costPerUnit?: Prisma.Decimal
  remainingValue?: Prisma.Decimal | null
}

/** El importe de un lote destino bloqueado; uno nulo (nació apagado) toma su importe inicial, como R1. */
function importeDelLoteDestino(lote: LoteDestinoBloqueado | undefined): Decimal {
  // Todo lote destino que ya existe se bloqueó arriba (mismo venue): sin él no hay de dónde partir, y no se inventa.
  if (!lote) throw new AppError('El lote destino del traslado no pertenece a esta sucursal', 409)
  if (lote.remainingValue != null) return new Decimal(lote.remainingValue)
  return importeInicial({ remainingQuantity: lote.remainingQuantity ?? 0, costPerUnit: lote.costPerUnit ?? 0 }, [])
}

type LockedBatch = {
  id: string
  remainingQuantity: Prisma.Decimal
  costPerUnit: Prisma.Decimal
  receivedDate: Date
  expirationDate: Date | null
  /** Sólo con los lotes con importe prendidos (la salida lo pide en su candado). */
  remainingValue?: Prisma.Decimal | null
}

type LockedRawMaterial = {
  id: string
  name: string
  currentStock: Prisma.Decimal
  costPerUnit: Prisma.Decimal
  avgCostPerUnit: Prisma.Decimal
  unit: Unit
  producedInHouse?: boolean
  storageLocation?: string | null
}

type DetalleDelTraslado = Prisma.InterVenueTransferGetPayload<{ include: typeof TRANSFER_DETAIL_INCLUDE }>

/** Lo que dice la remisión de un renglón: la cantidad en su presentación (o `null` si va en la unidad base) y su importe. */
export function renglonDeLaRemision(
  item: Pick<
    DetalleDelTraslado['items'][number],
    | 'presentationFactor'
    | 'presentationQuantityRequested'
    | 'presentationQuantityDispatched'
    | 'quantityDispatched'
    | 'quantityRequested'
    | 'unitPrice'
  >,
  yaSalio: boolean,
): { enPresentacion: Decimal | null; importe: Decimal | null } {
  const enPresentacion = yaSalio ? item.presentationQuantityDispatched : item.presentationQuantityRequested
  if (!item.unitPrice || !item.presentationFactor) return { enPresentacion, importe: null }
  const importe =
    enPresentacion !== null
      ? importeDelRenglon(enPresentacion, item.unitPrice)
      : importeDelRenglon(yaSalio ? item.quantityDispatched : item.quantityRequested, item.unitPrice, item.presentationFactor)
  return { enPresentacion, importe }
}

/**
 * El traslado como lo leen el panel, las tablets y el MCP (hz:5e629f81:D4). Lo que agrega lo calcula SÓLO el servidor:
 *  - `amount` por renglón y `totalAmount`, en pesos con 2 decimales: con lo pedido antes de salir y con lo que salió después. `null` = sin
 *    precio de surtido;
 *  - `quantityPending`: lo que falta por recibir en la unidad del insumo, ya sin lo que se cerró como diferencia en el camino;
 *  - `presentationQuantityPending`: cuántas presentaciones faltan por recibir, sólo si son un número exacto;
 *  - el nombre del insumo con su presentación y su área («Huevo · caja · Pastelería»). Las tablets ya instaladas enseñan sólo `name` y la
 *    cantidad en kilos: sin esto, dos renglones del mismo insumo se ven iguales y se recibe el que no era.
 */
export function trasladoParaLeer(transfer: DetalleDelTraslado) {
  const cerradoEnTransito = new Map<string, Decimal>()
  for (const linea of (transfer.varianceResolutions ?? []).flatMap(r => r.lines)) {
    if (linea.reason === InterVenueTransferVarianceReason.NOT_DISPATCHED) continue
    cerradoEnTransito.set(linea.itemId, (cerradoEnTransito.get(linea.itemId) ?? new Decimal(0)).add(linea.quantity))
  }
  let total: Decimal | null = null
  const items = (transfer.items ?? []).map(item => {
    const { importe } = renglonDeLaRemision(item, transfer.dispatchedAt !== null)
    if (importe) total = (total ?? new Decimal(0)).add(importe)
    const falta = new Decimal(item.quantityDispatched).sub(item.quantityReceived).sub(cerradoEnTransito.get(item.id) ?? 0)
    const recibidas = item.presentationQuantityReceived ?? new Decimal(0)
    const etiqueta = [item.presentationName, item.destinationArea].filter(Boolean)
    const conEtiqueta = <T extends { name: string }>(insumo: T): T =>
      etiqueta.length === 0 ? insumo : { ...insumo, name: [insumo.name, ...etiqueta].join(' · ') }
    return {
      ...item,
      sourceRawMaterial: conEtiqueta(item.sourceRawMaterial),
      destinationRawMaterial: conEtiqueta(item.destinationRawMaterial),
      amount: importe?.toFixed(2) ?? null,
      quantityPending: falta,
      presentationQuantityPending:
        item.presentationFactor && falta.greaterThan(0)
          ? presentacionDeLaBase(falta, item.presentationFactor, {
              yaIban: recibidas,
              completa: item.presentationQuantityDispatched && new Decimal(item.presentationQuantityDispatched).sub(recibidas),
            })
          : null,
    }
  })
  return { ...transfer, items, totalAmount: (total as Decimal | null)?.toFixed(2) ?? null }
}

/** El área tal como se guarda: sin espacios de más. Vacía = sin área. */
const areaLimpia = (area: string | undefined) => area?.trim().replace(/\s+/g, ' ') || null

/** Lo que cabe en las columnas `Decimal(12,3)` de existencias: sin esto, una cantidad enorme truena en la base como 500. */
const CANTIDAD_MAXIMA = new Decimal('999999999.999')

/** Lo capturado, en la unidad base (ver `baseDeLaPresentacion`). Un renglón sin presentación sólo acepta `quantity`. */
function capturadoEnBase(captura: CantidadCapturada, factor: Decimal.Value | null, yaIban: Decimal.Value = 0): Decimal {
  if ((captura.quantity === undefined) === (captura.presentationQuantity === undefined))
    throw new AppError('Indica la cantidad en la unidad del insumo o en su presentación, sólo una de las dos', 400)
  if (captura.presentationQuantity === undefined) return new Decimal(captura.quantity!)
  if (factor === null) throw new AppError('Ese renglón no lleva presentación: captura la cantidad en la unidad del insumo', 400)
  const base = baseDeLaPresentacion(captura.presentationQuantity, factor, yaIban)
  if (base.greaterThan(CANTIDAD_MAXIMA)) throw new AppError('La cantidad es demasiado grande', 400)
  return base
}

function requestHash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

function transferNumber(): string {
  const date = new Date().toISOString().slice(0, 10).replace(/-/g, '')
  return `TR-${date}-${randomUUID().slice(0, 8).toUpperCase()}`
}

async function assertTransferFeatureAccess(sourceVenueId: string, destinationVenueId: string): Promise<void> {
  const [sourceEnabled, destinationEnabled] = await Promise.all([
    venueHasFeatureAccess(sourceVenueId, 'INVENTORY_TRACKING'),
    venueHasFeatureAccess(destinationVenueId, 'INVENTORY_TRACKING'),
  ])
  if (!sourceEnabled || !destinationEnabled) {
    throw new AppError('El control de inventario debe estar habilitado en la sucursal de origen y en la de destino', 403)
  }
}

async function loadVenuePair(sourceVenueId: string, destinationVenueId: string) {
  if (sourceVenueId === destinationVenueId) throw new AppError('El origen y el destino deben ser sucursales distintas', 400)
  const venues = await prisma.venue.findMany({
    where: { id: { in: [sourceVenueId, destinationVenueId] }, active: true },
    select: { id: true, organizationId: true },
  })
  if (venues.length !== 2) throw new AppError('No se encontró una de las sucursales del traslado', 404)
  if (venues[0].organizationId !== venues[1].organizationId) {
    throw new AppError('Los traslados solo pueden realizarse dentro del mismo negocio', 400)
  }
  await assertTransferFeatureAccess(sourceVenueId, destinationVenueId)
  return { organizationId: venues[0].organizationId }
}

/**
 * hz:35560d5d:D1 — la captura se armó con una vista vieja del traslado: otra recepción, otra diferencia u otro despacho entró
 * después. Se revisa DESPUÉS de la llave (el reintento con la misma llave devuelve lo registrado aunque la versión ya cambió) y
 * ANTES de escribir nada. Así una entrega que ya entró no se vuelve a sumar aunque la pantalla haya perdido su llave.
 */
function exigirLaVersionQueVio(actual: number, vista: number | undefined, mensaje: string): void {
  if (vista !== undefined && vista !== actual) throw new AppError(mensaje, 409, true, 'TRANSFER_CHANGED')
}

const VENTANA_DE_REPETIDA_MS = 10 * 60 * 1000

/**
 * «¿Son otras?» (hz:35560d5d:D1; la misma regla que compras, founder 8-dic «A»): por cada insumo que llega, la recepción más reciente
 * de este traslado, de los últimos 10 min, que trajo esa MISMA cantidad de ese insumo. Si la hay, 409 `RECEIVE_LOOKS_REPEATED` con lo
 * que se iba a recibir otra vez, cuándo entró y quién lo recibió (sólo para que la persona lo reconozca). No escribe nada.
 * Se busca entre TODAS las de la ventana, no sólo la última (Codex r3 #1): otra recepción del mismo insumo en medio no la esconde.
 * Cada insumo se compara sólo con las recepciones que de verdad lo trajeron (Codex r4 #1 y #2): las de otro insumo no lo esconden y
 * una cantidad que se redondea a 0 nunca «ya se recibió». Todo en UNA consulta, no una por insumo (Codex r5 #1): un traslado grande
 * no espera cien búsquedas con el traslado bloqueado. Devuelve a lo más una fila por insumo que llega.
 */
export async function recepcionRepetida(
  tx: Prisma.TransactionClient,
  transfer: {
    id: string
    items: Array<{ id: string; unit: string; destinationRawMaterialId: string; presentationFactor?: Prisma.Decimal | null }>
  },
  items: Array<{ itemId: string; quantity: Prisma.Decimal.Value }>,
): Promise<AppError | null> {
  const desde = new Date(Date.now() - VENTANA_DE_REPETIDA_MS)
  const llegan = items.filter(llega => new Decimal(llega.quantity).toDecimalPlaces(3).gt(0))
  if (llegan.length === 0) return null
  // Un insumo repetido en la captura no se pregunta: más abajo lo rechaza el 400 «No se puede repetir un insumo» (Codex r6).
  if (new Set(llegan.map(llega => llega.itemId)).size !== llegan.length) return null
  // Por insumo, la recepción más reciente de la ventana cuyos renglones de ESE insumo (uno por lote) suman lo que llega. En un renglón con
  // presentación, la misma caja puede entrar con un gramo de diferencia por el acumulado (0.333 y 0.334), se capture en cajas o en kilos:
  // ese margen también pregunta.
  const conPresentacion = new Set(transfer.items.filter(item => item.presentationFactor).map(item => item.id))
  const filas = await tx.$queryRaw<Array<{ itemId: string; receivedAt: Date; receivedByStaffId: string }>>`
    SELECT DISTINCT ON (a."itemId") a."itemId" AS "itemId", r."receivedAt" AS "receivedAt", r."receivedByStaffId" AS "receivedByStaffId"
    FROM "InterVenueTransferReceipt" r
    JOIN "InterVenueTransferReceiptLine" l ON l."receiptId" = r.id
    JOIN "InterVenueTransferAllocation" a ON a.id = l."allocationId"
    JOIN unnest(${llegan.map(llega => llega.itemId)}::text[], ${llegan.map(llega => new Decimal(llega.quantity).toDecimalPlaces(3).toString())}::numeric[], ${llegan.map(llega => (conPresentacion.has(llega.itemId) ? '0.001' : '0'))}::numeric[])
      AS llega("itemId", cantidad, margen) ON llega."itemId" = a."itemId"
    WHERE r."transferId" = ${transfer.id} AND r."receivedAt" >= ${utcTs(desde)}
    GROUP BY a."itemId", r.id, r."receivedAt", r."receivedByStaffId", llega.cantidad, llega.margen
    HAVING ABS(SUM(l.quantity) - llega.cantidad) <= llega.margen
    ORDER BY a."itemId", r."receivedAt" DESC, r.id DESC
  `
  const repetidos = llegan.flatMap(llega => {
    const ultima = filas.find(f => f.itemId === llega.itemId)
    return ultima ? [{ llega, ultima }] : []
  })
  if (repetidos.length === 0) return null
  const renglones = repetidos.map(r => transfer.items.find(i => i.id === r.llega.itemId)).filter(Boolean) as typeof transfer.items
  const [insumos, personas] = await Promise.all([
    tx.rawMaterial.findMany({
      where: { id: { in: renglones.map(r => r.destinationRawMaterialId) } },
      select: { id: true, name: true },
      take: renglones.length,
    }),
    tx.staff.findMany({
      where: { id: { in: [...new Set(repetidos.map(r => r.ultima.receivedByStaffId))] } },
      select: { id: true, firstName: true, lastName: true },
      take: repetidos.length,
    }),
  ])
  const detalle = repetidos.map(({ llega, ultima }) => {
    const renglon = transfer.items.find(i => i.id === llega.itemId)
    const persona = personas.find(p => p.id === ultima.receivedByStaffId)
    return {
      itemId: llega.itemId,
      nombre: insumos.find(m => m.id === renglon?.destinationRawMaterialId)?.name ?? 'el insumo',
      cantidad: Number(llega.quantity),
      unidad: renglon?.unit ?? '',
      recibidoEn: ultima.receivedAt.toISOString(),
      por: persona ? [persona.firstName, persona.lastName].filter(Boolean).join(' ') : undefined,
    }
  })
  return new AppError(
    detalle.length === 1
      ? `Hace poco ya se recibió esa misma cantidad de "${detalle[0].nombre}". ¿Son otras?`
      : 'Hace poco ya se recibieron esas mismas cantidades. ¿Son otras?',
    409,
    true,
    'RECEIVE_LOOKS_REPEATED',
    { repetidos: detalle },
  )
}

/**
 * hz:35560d5d:D1: el panel y el POS repiten la MISMA llave mientras la captura siga abierta. Si llega con otras cantidades, lo primero
 * sí había entrado: se dice en llano, con el código que los dos reconocen (`IDEMPOTENCY_KEY_REUSED`, como reembolsos y pagos manuales).
 */
function llaveYaUsada(mensaje: string): AppError {
  return new AppError(mensaje, 409, true, 'IDEMPOTENCY_KEY_REUSED')
}

async function lockTransfer(tx: Prisma.TransactionClient, transferId: string): Promise<void> {
  const rows = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT id FROM "InterVenueTransfer" WHERE id = ${transferId} FOR UPDATE
  `
  if (rows.length === 0) throw new AppError('Traslado no encontrado', 404)
}

async function lockRawMaterial(tx: Prisma.TransactionClient, rawMaterialId: string, venueId: string): Promise<LockedRawMaterial> {
  const rows = await tx.$queryRaw<LockedRawMaterial[]>`
    SELECT id, name, "currentStock", "costPerUnit", "avgCostPerUnit", unit, "producedInHouse", "storageLocation"
    FROM "RawMaterial"
    WHERE id = ${rawMaterialId} AND "venueId" = ${venueId} AND "deletedAt" IS NULL
    FOR UPDATE
  `
  if (rows.length === 0) throw new AppError('Insumo del traslado no encontrado en la sucursal esperada', 404)
  return rows[0]
}

async function transferById(transferId: string) {
  const transfer = await prisma.interVenueTransfer.findUnique({ where: { id: transferId }, include: TRANSFER_DETAIL_INCLUDE })
  return transfer && trasladoParaLeer(transfer)
}

async function assertTransferContextFeatureAccess(
  contextVenueId: string,
  transferId: string,
  side: 'source' | 'destination' | 'either' = 'either',
) {
  const sideWhere =
    side === 'source'
      ? { sourceVenueId: contextVenueId }
      : side === 'destination'
        ? { destinationVenueId: contextVenueId }
        : { OR: [{ sourceVenueId: contextVenueId }, { destinationVenueId: contextVenueId }] }
  const transfer = await prisma.interVenueTransfer.findFirst({
    where: { id: transferId, ...sideWhere },
    select: { sourceVenueId: true, destinationVenueId: true },
  })
  if (!transfer) throw new AppError('Traslado no encontrado', 404)
  await assertTransferFeatureAccess(transfer.sourceVenueId, transfer.destinationVenueId)
  return transfer
}

export async function createInterVenueTransfer(contextVenueId: string, input: CreateInterVenueTransferInput, staffId: string) {
  if (input.items.length === 0) throw new AppError('El traslado debe contener al menos un insumo', 400)
  const expectedContext = input.mode === InterVenueTransferMode.PULL ? input.destinationVenueId : input.sourceVenueId
  if (contextVenueId !== expectedContext) {
    throw new AppError(
      input.mode === InterVenueTransferMode.PULL
        ? 'Una solicitud pull debe crearse desde la sucursal de destino'
        : 'Un envío push debe crearse desde la sucursal de origen',
      403,
    )
  }

  const { organizationId } = await loadVenuePair(input.sourceVenueId, input.destinationVenueId)
  const materialIds = [...new Set(input.items.flatMap(item => [item.sourceRawMaterialId, item.destinationRawMaterialId]))]
  const materials = await prisma.rawMaterial.findMany({
    where: { id: { in: materialIds }, deletedAt: null, active: true },
    select: {
      id: true,
      venueId: true,
      unit: true,
      name: true,
      presentations: { select: { name: true, factorToBase: true, transferPrice: true } },
    },
  })
  const byId = new Map(materials.map(material => [material.id, material]))

  const seenPairs = new Set<string>()
  const renglones: Prisma.InterVenueTransferItemUncheckedCreateWithoutTransferInput[] = []
  for (const item of input.items) {
    const source = byId.get(item.sourceRawMaterialId)
    const destination = byId.get(item.destinationRawMaterialId)
    if (!source || source.venueId !== input.sourceVenueId)
      throw new AppError('El insumo de origen no pertenece a la sucursal de origen', 400)
    if (!destination || destination.venueId !== input.destinationVenueId) {
      throw new AppError('El insumo de destino no pertenece a la sucursal de destino', 400)
    }
    // Se exige la MISMA unidad base a propósito. Las presentaciones de compra
    // (caja, cono, kilo) resuelven la CAPTURA — cuántas unidades entran o salen —
    // no la equivalencia entre dos insumos distintos. Permitir vincular un insumo
    // en piezas con otro en kilogramos obligaría a convertir stock entre
    // dimensiones en cada traslado, y un factor mal capturado descuadraría el
    // inventario de las dos sucursales sin que nadie lo note.
    if (source.unit !== destination.unit) {
      throw new AppError('Los insumos vinculados deben usar exactamente la misma unidad base', 400)
    }
    // Las presentaciones son del insumo de ORIGEN: quien surte sabe cuánto trae SU caja. Nombre, factor y precio se congelan aquí, como
    // en la compra; el precio nunca lo manda quien pide.
    const presentationName = item.presentationName?.trim()
    const presentacion = presentationName === undefined ? null : source.presentations.find(p => p.name === presentationName)
    if (presentacion === undefined)
      throw new AppError(
        `«${source.name}» ya no tiene la presentación «${presentationName}». Elige otra vez en qué se surte.`,
        409,
        true,
        'PRESENTATION_CHANGED',
      )
    const requested = capturadoEnBase(item, presentacion?.factorToBase ?? null)
    if (presentacion && item.presentationQuantity === undefined)
      throw new AppError(`Indica cuántas («${presentacion.name}») van de «${source.name}»`, 400)
    if (presentacion && (item.presentationFactor === undefined || item.presentationPrice === undefined))
      throw new AppError(`Indica la equivalencia y el precio de surtido que viste de «${presentacion.name}» (sin precio = null)`, 400)
    const mismoPrecio =
      item.presentationPrice == null
        ? presentacion?.transferPrice == null
        : presentacion?.transferPrice?.equals(item.presentationPrice) === true
    if (presentacion && !(mismoPrecio && presentacion.factorToBase.equals(item.presentationFactor!))) {
      throw new AppError(
        `La presentación «${presentacion.name}» de «${source.name}» cambió mientras capturabas. Revisa cuánto trae y su precio antes de crear el traslado.`,
        409,
        true,
        'PRESENTATION_CHANGED',
      )
    }
    assertTransferQuantities({ requested, dispatched: 0, received: 0, varianceResolved: 0 })

    // El mismo insumo puede ir varias veces (otra presentación, otra área); el renglón IDÉNTICO es una captura doble.
    const destinationArea = areaLimpia(item.destinationArea)
    const pair = JSON.stringify([
      source.id,
      destination.id,
      presentacion?.name ?? null,
      destinationArea?.toLocaleLowerCase('es-MX') ?? null,
    ])
    if (seenPairs.has(pair)) {
      throw new AppError(
        `«${source.name}» está repetido${presentacion || destinationArea ? ' con la misma presentación y la misma área' : ''}. Junta las cantidades en un solo renglón.`,
        400,
      )
    }
    seenPairs.add(pair)
    renglones.push({
      sourceRawMaterialId: item.sourceRawMaterialId,
      destinationRawMaterialId: item.destinationRawMaterialId,
      unit: source.unit,
      quantityRequested: requested,
      ...(presentacion
        ? {
            presentationName: presentacion.name,
            presentationFactor: presentacion.factorToBase,
            presentationQuantityRequested: new Decimal(item.presentationQuantity!),
            unitPrice: presentacion.transferPrice,
          }
        : {}),
      destinationArea,
      notes: item.notes,
    })
  }

  const autoApproved = input.mode === InterVenueTransferMode.PUSH
  const transfer = await crearYMarcar('create_inter_venue_transfer', db =>
    db.interVenueTransfer.create({
      data: {
        organizationId,
        number: transferNumber(),
        externalReference: input.externalReference,
        mode: input.mode,
        status: autoApproved ? InterVenueTransferStatus.APPROVED : InterVenueTransferStatus.REQUESTED,
        sourceVenueId: input.sourceVenueId,
        destinationVenueId: input.destinationVenueId,
        notes: input.notes,
        fiscalUuid: input.fiscalUuid,
        fiscalReference: input.fiscalReference,
        requestedByStaffId: staffId,
        approvedByStaffId: autoApproved ? staffId : undefined,
        approvedAt: autoApproved ? new Date() : undefined,
        items: { create: renglones },
      },
      include: TRANSFER_DETAIL_INCLUDE,
    }),
  )

  void logAction({
    staffId,
    venueId: contextVenueId,
    action: autoApproved ? 'INTER_VENUE_TRANSFER_PUSH_CREATED' : 'INTER_VENUE_TRANSFER_REQUESTED',
    entity: 'InterVenueTransfer',
    entityId: transfer.id,
    data: { number: transfer.number, sourceVenueId: input.sourceVenueId, destinationVenueId: input.destinationVenueId },
  })
  return trasladoParaLeer(transfer)
}

export async function listInterVenueTransfers(
  contextVenueId: string,
  filters: { status?: InterVenueTransferStatus; direction?: 'incoming' | 'outgoing'; search?: string; page?: number; pageSize?: number },
) {
  const page = filters.page ?? 1
  const pageSize = Math.min(filters.pageSize ?? 50, 100)
  const venueScope: Prisma.InterVenueTransferWhereInput =
    filters.direction === 'incoming'
      ? { destinationVenueId: contextVenueId }
      : filters.direction === 'outgoing'
        ? { sourceVenueId: contextVenueId }
        : { OR: [{ sourceVenueId: contextVenueId }, { destinationVenueId: contextVenueId }] }
  const where: Prisma.InterVenueTransferWhereInput = {
    status: filters.status,
    AND: [
      venueScope,
      ...(filters.search
        ? [
            {
              OR: [
                { number: { contains: filters.search, mode: 'insensitive' as const } },
                { externalReference: { contains: filters.search, mode: 'insensitive' as const } },
              ],
            },
          ]
        : []),
    ],
  }

  const [items, total] = await Promise.all([
    prisma.interVenueTransfer.findMany({
      where,
      // `id` is the TIEBREAK — without it a tie group crossing a skip/take page boundary repeats a row
      // on one page and drops another for good (Asana 1217127206664238).
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      skip: (page - 1) * pageSize,
      take: pageSize,
      include: {
        sourceVenue: { select: { id: true, name: true, operationalRole: true } },
        destinationVenue: { select: { id: true, name: true, operationalRole: true } },
        _count: { select: { items: true, receipts: true } },
      },
    }),
    prisma.interVenueTransfer.count({ where }),
  ])
  return { items, total, page, pageSize, totalPages: Math.ceil(total / pageSize) }
}

export async function getInterVenueTransfer(contextVenueId: string, transferId: string) {
  const transfer = await prisma.interVenueTransfer.findFirst({
    where: { id: transferId, OR: [{ sourceVenueId: contextVenueId }, { destinationVenueId: contextVenueId }] },
    include: TRANSFER_DETAIL_INCLUDE,
  })
  if (!transfer) throw new AppError('Traslado no encontrado', 404)
  await assertTransferFeatureAccess(transfer.sourceVenueId, transfer.destinationVenueId)
  return trasladoParaLeer(transfer)
}

/**
 * La remisión en PDF (hz:5e629f81:D4): con lo que SALIÓ, para las dos sucursales. Antes de despachar no hay: diría lo pedido, no lo que va
 * en la camioneta.
 */
export async function getTransferRemission(contextVenueId: string, transferId: string): Promise<{ number: string; pdf: Buffer }> {
  const transfer = await prisma.interVenueTransfer.findFirst({
    where: { id: transferId, OR: [{ sourceVenueId: contextVenueId }, { destinationVenueId: contextVenueId }] },
    include: { ...TRANSFER_DETAIL_INCLUDE, sourceVenue: { select: { name: true, timezone: true } } },
  })
  if (!transfer) throw new AppError('Traslado no encontrado', 404)
  await assertTransferFeatureAccess(transfer.sourceVenueId, transfer.destinationVenueId)
  if (!transfer.dispatchedAt) throw new AppError('La remisión se puede imprimir cuando el traslado ya salió', 409)
  const pdf = await pintarRemision({
    numero: transfer.number,
    fecha: transfer.dispatchedAt,
    zona: transfer.sourceVenue.timezone,
    origen: transfer.sourceVenue.name,
    destino: transfer.destinationVenue.name,
    referencia: transfer.externalReference,
    notas: transfer.notes,
    renglones: transfer.items
      .filter(item => new Decimal(item.quantityDispatched).greaterThan(0))
      .map(item => ({
        insumo: item.rawMaterialName ?? item.sourceRawMaterial.name,
        ubicacion: item.storageLocation,
        area: item.destinationArea,
        unit: item.unit,
        cantidadBase: item.quantityDispatched,
        presentacion: item.presentationName,
        precio: item.unitPrice,
        ...renglonDeLaRemision(item, true),
      })),
  })
  return { number: transfer.number, pdf }
}

const AREAS_SUGERIDAS = 50

/**
 * Las áreas para sugerir al armar un traslado a esa tienda: las que ya se usaron en traslados a ella y las suyas de vales («Cafetería»).
 * Quien no puede ver los traslados de esa tienda (`veLaTienda`) sólo recibe las de lo que su propia sucursal le ha mandado. Sólo
 * sugerencias: el área es texto libre. «cafetería» y «Cafetería» salen una vez.
 */
export async function listTransferDestinationAreas(
  contextVenueId: string,
  destinationVenueId: string,
  veLaTienda: boolean,
): Promise<string[]> {
  // La propia sucursal (una tienda que pide) o una hermana de la misma organización; cualquier otra no existe para quien pregunta.
  const destino = await prisma.venue.findFirst({
    where: { id: destinationVenueId, organization: { venues: { some: { id: contextVenueId } } } },
    select: { id: true },
  })
  if (!destino) throw new AppError('No se encontró la sucursal de destino', 404)
  const [usadas, deVales] = await Promise.all([
    prisma.interVenueTransferItem.groupBy({
      by: ['destinationArea'],
      where: {
        destinationArea: { not: null },
        transfer: { destinationVenueId, ...(veLaTienda ? {} : { sourceVenueId: contextVenueId }) },
      },
      _max: { createdAt: true },
      orderBy: [{ _max: { createdAt: 'desc' } }, { destinationArea: 'asc' }],
      take: AREAS_SUGERIDAS,
    }),
    veLaTienda
      ? prisma.fulfillmentArea.findMany({
          where: { venueId: destinationVenueId, active: true },
          select: { name: true },
          orderBy: [{ name: 'asc' }, { id: 'asc' }],
          take: AREAS_SUGERIDAS,
        })
      : [],
  ])
  const areas = new Map<string, string>()
  for (const nombre of [...usadas.map(u => u.destinationArea!), ...deVales.map(a => a.name.trim())]) {
    const llave = nombre.toLocaleLowerCase('es-MX')
    if (nombre && !areas.has(llave)) areas.set(llave, nombre)
  }
  return [...areas.values()].slice(0, AREAS_SUGERIDAS)
}

/** Grupos (tienda × área × insumo) que caben en el reporte. Más que esto se rechaza: nunca un total a medias. */
const GRUPOS_DEL_REPORTE = 2000

/**
 * «Lo surtido por área» (hz:5e629f81:D4): lo que SALIÓ de esta sucursal en esos días, por tienda, área e insumo, con su importe. Mismas
 * reglas que la remisión (`renglonDeLaRemision`): lo despachado, cada renglón a centavos y el total como suma de renglones. `missingPrice`
 * = algún renglón salió sin precio de surtido, así que el importe no lo cuenta. Sin fechas: los últimos 30 días.
 */
export async function getSuppliedByArea(sourceVenueId: string, filters: { from?: string; to?: string }) {
  const venue = await prisma.venue.findUnique({ where: { id: sourceVenueId }, select: { timezone: true } })
  if (!venue) throw new AppError('No se encontró la sucursal', 404)
  const { from, to } = parseDbDateRange(filters.from, filters.to, zonaValida(venue.timezone), 30)
  const grupos = await prisma.$queryRaw<
    Array<{
      destinationVenueId: string
      destinationVenueName: string
      area: string | null
      rawMaterialId: string
      name: string
      unit: Unit
      quantity: Decimal
      amount: Decimal | null
      missingPrice: boolean
    }>
  >`
    SELECT t."destinationVenueId", v.name AS "destinationVenueName", MIN(i."destinationArea" COLLATE "C") AS area, -- «Pastelería» antes que «pastelería» en cualquier base
           m.id AS "rawMaterialId", m.name, i.unit, SUM(i."quantityDispatched") AS quantity,
           SUM(ROUND(CASE WHEN i."presentationQuantityDispatched" IS NOT NULL
                          THEN i."presentationQuantityDispatched" * i."unitPrice"
                          ELSE i."quantityDispatched" * i."unitPrice" / i."presentationFactor" END, 2)) AS amount,
           BOOL_OR(i."unitPrice" IS NULL) AS "missingPrice"
    FROM "InterVenueTransferItem" i
    JOIN "InterVenueTransfer" t ON t.id = i."transferId"
    JOIN "Venue" v ON v.id = t."destinationVenueId"
    JOIN "RawMaterial" m ON m.id = i."sourceRawMaterialId"
    WHERE t."sourceVenueId" = ${sourceVenueId}
      AND t."dispatchedAt" BETWEEN ${utcTs(from)} AND ${utcTs(to)}
      AND i."quantityDispatched" > 0
    GROUP BY t."destinationVenueId", v.name, LOWER(i."destinationArea"), m.id, m.name, i.unit
    ORDER BY v.name, t."destinationVenueId", LOWER(i."destinationArea") NULLS LAST, m.name, m.id
    LIMIT ${GRUPOS_DEL_REPORTE + 1}`
  if (grupos.length > GRUPOS_DEL_REPORTE) throw new AppError('Es demasiado para un solo reporte. Elige menos días.', 400)

  const suma = (importes: Array<Decimal | null>) => {
    const conPrecio = importes.filter((i): i is Decimal => i !== null)
    return conPrecio.length === 0 ? null : conPrecio.reduce((a, b) => a.add(b), new Decimal(0)).toFixed(2)
  }
  const porArea = new Map<string, typeof grupos>()
  for (const g of grupos) {
    const llave = `${g.destinationVenueId}|${g.area?.toLowerCase() ?? ''}`
    porArea.set(llave, [...(porArea.get(llave) ?? []), g])
  }
  return {
    from,
    to,
    totalAmount: suma(grupos.map(g => g.amount)),
    missingPrice: grupos.some(g => g.missingPrice),
    areas: [...porArea.values()].map(delArea => ({
      destinationVenueId: delArea[0].destinationVenueId,
      destinationVenueName: delArea[0].destinationVenueName,
      area: delArea[0].area,
      amount: suma(delArea.map(g => g.amount)),
      missingPrice: delArea.some(g => g.missingPrice),
      items: delArea.map(g => ({
        rawMaterialId: g.rawMaterialId,
        name: g.name,
        unit: g.unit,
        quantity: g.quantity.toString(),
        amount: g.amount?.toFixed(2) ?? null,
        missingPrice: g.missingPrice,
      })),
    })),
  }
}

export async function approveInterVenueTransfer(sourceVenueId: string, transferId: string, staffId: string) {
  await assertTransferContextFeatureAccess(sourceVenueId, transferId, 'source')
  let changed = false
  await withSerializableRetry(async tx => {
    await lockTransfer(tx, transferId)
    const transfer = await tx.interVenueTransfer.findFirst({ where: { id: transferId, sourceVenueId } })
    if (!transfer) throw new AppError('Traslado no encontrado en la sucursal de origen', 404)
    if (transfer.status === InterVenueTransferStatus.APPROVED) return
    assertTransferTransition(transfer.status, 'APPROVE')
    await tx.interVenueTransfer.update({
      where: { id: transferId },
      data: { status: InterVenueTransferStatus.APPROVED, approvedByStaffId: staffId, approvedAt: new Date(), version: { increment: 1 } },
    })
    changed = true
  })
  if (changed) {
    void logAction({
      staffId,
      venueId: sourceVenueId,
      action: 'INTER_VENUE_TRANSFER_APPROVED',
      entity: 'InterVenueTransfer',
      entityId: transferId,
    })
  }
  return transferById(transferId)
}

export async function rejectInterVenueTransfer(sourceVenueId: string, transferId: string, reason: string, staffId: string) {
  await assertTransferContextFeatureAccess(sourceVenueId, transferId, 'source')
  let changed = false
  await withSerializableRetry(async tx => {
    await lockTransfer(tx, transferId)
    const transfer = await tx.interVenueTransfer.findFirst({ where: { id: transferId, sourceVenueId } })
    if (!transfer) throw new AppError('Traslado no encontrado en la sucursal de origen', 404)
    if (transfer.status === InterVenueTransferStatus.REJECTED) return
    assertTransferTransition(transfer.status, 'REJECT')
    await tx.interVenueTransfer.update({
      where: { id: transferId },
      data: {
        status: InterVenueTransferStatus.REJECTED,
        rejectedByStaffId: staffId,
        rejectedAt: new Date(),
        rejectionReason: reason,
        version: { increment: 1 },
      },
    })
    changed = true
  })
  if (changed) {
    void logAction({
      staffId,
      venueId: sourceVenueId,
      action: 'INTER_VENUE_TRANSFER_REJECTED',
      entity: 'InterVenueTransfer',
      entityId: transferId,
      data: { reason },
    })
  }
  return transferById(transferId)
}

export async function cancelInterVenueTransfer(contextVenueId: string, transferId: string, reason: string, staffId: string) {
  await assertTransferContextFeatureAccess(contextVenueId, transferId)
  let changed = false
  await withSerializableRetry(async tx => {
    await lockTransfer(tx, transferId)
    const transfer = await tx.interVenueTransfer.findFirst({
      where: { id: transferId, OR: [{ sourceVenueId: contextVenueId }, { destinationVenueId: contextVenueId }] },
    })
    if (!transfer) throw new AppError('Traslado no encontrado', 404)
    if (transfer.status === InterVenueTransferStatus.CANCELLED) return
    assertTransferTransition(transfer.status, 'CANCEL')
    await tx.interVenueTransfer.update({
      where: { id: transferId },
      data: {
        status: InterVenueTransferStatus.CANCELLED,
        cancelledByStaffId: staffId,
        cancelledAt: new Date(),
        cancellationReason: reason,
        version: { increment: 1 },
      },
    })
    changed = true
  })
  if (changed) {
    void logAction({
      staffId,
      venueId: contextVenueId,
      action: 'INTER_VENUE_TRANSFER_CANCELLED',
      entity: 'InterVenueTransfer',
      entityId: transferId,
      data: { reason },
    })
  }
  return transferById(transferId)
}

export async function dispatchInterVenueTransfer(
  sourceVenueId: string,
  transferId: string,
  input: DispatchInterVenueTransferInput,
  staffId: string,
  revisar?: Revisar<RenglonQueSale[]>,
) {
  await assertTransferContextFeatureAccess(sourceVenueId, transferId, 'source')
  const hash = requestHash(input.items)
  // El cuerpo se puede repetir (40001, 55P03, 40P01): lo que se usa afuera sale de su RETORNO, nunca de una variable de afuera.
  const replayed = await withSerializableRetry(
    async tx => {
      await lockTransfer(tx, transferId)
      const transfer = await tx.interVenueTransfer.findFirst({
        where: { id: transferId, sourceVenueId },
        // Siempre en el mismo orden: el mismo insumo en varios renglones se reparte los lotes del más viejo al más nuevo, y al recibir se
        // aplican en ese orden.
        include: { items: { orderBy: ORDEN_DE_LOS_RENGLONES } },
      })
      if (!transfer) throw new AppError('Traslado no encontrado en la sucursal de origen', 404)
      if (transfer.dispatchIdempotencyKey === input.idempotencyKey) {
        if (transfer.dispatchRequestHash !== hash)
          throw llaveYaUsada('Este traslado ya se había despachado con otras cantidades. Revisa cómo quedó antes de seguir.')
        return true
      }
      exigirLaVersionQueVio(
        transfer.version,
        input.expectedVersion,
        'Este traslado cambió mientras capturabas: alguien más ya lo movió. Revisa cómo quedó antes de seguir.',
      )
      assertTransferTransition(transfer.status, 'DISPATCH')
      if (input.items.length !== transfer.items.length) throw new AppError('La salida debe indicar una cantidad para cada insumo', 400)

      const dispatchItems = new Map(input.items.map(item => [item.itemId, item]))
      if (dispatchItems.size !== transfer.items.length) throw new AppError('No se puede repetir un insumo en la salida', 400)
      // Lotes con importe (hz:77bc0e80:D41): una sola lectura para toda la salida; cada reintento de la tx la vuelve a hacer.
      const { prendido } = await modoDeLotesEnTx(tx)
      // T10 (F1b), prendido: más de 3 decimales se rechaza antes de escribir, como la recepción y la diferencia. Va después de
      // reconocer la repetición: una salida que se hizo apagado contesta lo de siempre. Apagado, se redondea como hoy.
      for (const dispatchItem of input.items)
        if (dispatchItem.quantity !== undefined) rechazarSiExcedeLaPrecision(prendido, dispatchItem.quantity)
      // Apagado (`Prisma.empty`) el candado sale letra por letra como hoy.
      const importeDelLote = prendido ? Prisma.sql`, "remainingValue"` : Prisma.empty

      const salio: RenglonQueSale[] = []
      for (const item of transfer.items) {
        const dispatchItem = dispatchItems.get(item.id)
        if (!dispatchItem) throw new AppError('La salida contiene un insumo ajeno al traslado', 400)
        // Las columnas guardan 3 decimales: la salida se redondea igual que la recepción, para que el kardex del origen y lo que
        // recibe el destino usen la MISMA cantidad (D41 r3 #6: 0.0015 kg sacaba $90 y el destino recibía 0.002 kg por $120).
        const enBase = capturadoEnBase(dispatchItem, item.presentationFactor)
        const quantity =
          dispatchItem.quantity === undefined ? enBase.toDecimalPlaces(3) : new Decimal(dispatchItem.quantity).toDecimalPlaces(3)
        if (!quantity.greaterThan(0)) throw new AppError('La cantidad enviada debe ser de al menos 0.001', 400)
        assertTransferQuantities({ requested: item.quantityRequested, dispatched: quantity, received: 0, varianceResolved: 0 })
        // También en la presentación: 1.01 sobres de 62.5 g redondean a los mismos gramos que 1, pero la remisión cobraría 1.01.
        if (item.presentationQuantityRequested?.lessThan(dispatchItem.presentationQuantity ?? 0))
          throw new AppError('La cantidad enviada no puede superar la cantidad solicitada', 400)
        if (quantity.lessThan(item.quantityRequested) && !dispatchItem.shortfallReason?.trim()) {
          throw new AppError('Indica el motivo de la cantidad no despachada', 400)
        }

        // 🔴 Lotes primero y el insumo después (hz:a66e7173:D1), el orden de la venta y de la recepción: al revés, una venta del
        // mismo insumo con un lote tomado esperaba el insumo que tenía esta salida, y la salida su lote (40P01).
        const batches = await tx.$queryRaw<LockedBatch[]>`
        SELECT id, "remainingQuantity", "costPerUnit", "receivedDate", "expirationDate"${importeDelLote}
        FROM "StockBatch"
        WHERE "rawMaterialId" = ${item.sourceRawMaterialId}
          AND "venueId" = ${sourceVenueId}
          AND status = 'ACTIVE'
          AND "remainingQuantity" > 0
        ORDER BY "receivedDate" ASC, id ASC
        FOR UPDATE
      `
        const rawMaterial = await lockRawMaterial(tx, item.sourceRawMaterialId, sourceVenueId)
        // Con el nombre y sin cifras (hz:35560d5d:D6): quien despacha lo ve tal cual en el POS o el panel. Sin cifras porque, con
        // dos renglones del mismo insumo, la existencia que se lee aquí ya trae restado el renglón anterior (que se deshace).
        // También cuando faltan lotes activos aunque la existencia alcance (inventario viejo sin conciliar).
        const enLotes = batches.reduce((suma, lote) => suma.add(lote.remainingQuantity), new Decimal(0))
        if (new Decimal(rawMaterial.currentStock).lessThan(quantity) || enLotes.lessThan(quantity)) {
          throw new AppError(`Existencia insuficiente para despachar «${rawMaterial.name}»`, 409)
        }
        const allocations = allocateDispatchFIFO(batches, quantity)
        let stock = new Decimal(rawMaterial.currentStock)
        let costo = new Decimal(0)

        for (const [index, allocation] of allocations.entries()) {
          const previousStock = stock
          stock = stock.sub(allocation.quantity)
          // Prendido, R1 sobre el lote de origen (bloqueado arriba). Va aquí y no en el dominio: sólo el servicio escribe el importe.
          // Apagado no se calcula nada y todo queda como hoy.
          const lote = prendido ? batches.find(b => b.id === allocation.batchId) : undefined
          const salida = lote
            ? tomarDelLote(
                { remainingQuantity: lote.remainingQuantity, costPerUnit: lote.costPerUnit, remainingValue: lote.remainingValue ?? null },
                allocation.quantity,
                true,
              )
            : null
          await tx.stockBatch.update({
            where: { id: allocation.batchId },
            data: {
              remainingQuantity: allocation.remainingAfter,
              status: allocation.remainingAfter.equals(0) ? BatchStatus.DEPLETED : BatchStatus.ACTIVE,
              depletedAt: allocation.remainingAfter.equals(0) ? new Date() : null,
              // R1: el importe que le queda al lote de origen. Apagado no se escribe.
              ...(salida ? { remainingValue: salida.remainingValue } : {}),
            },
          })
          await tx.interVenueTransferAllocation.create({
            data: {
              itemId: item.id,
              sourceBatchId: allocation.batchId,
              quantityDispatched: allocation.quantity,
              costPerUnit: allocation.costPerUnit,
              sourceReceivedDate: allocation.receivedDate,
              expirationDate: allocation.expirationDate,
              allocationOrder: index,
              // R3: lo que se llevó del lote de origen (el mismo número que su movimiento). Apagado no se escribe.
              ...(salida ? { valueDispatched: salida.costo } : {}),
            },
          })
          const costoDelLote = salida ? salida.costo : allocation.quantity.mul(allocation.costPerUnit)
          costo = costo.add(costoDelLote)
          await tx.rawMaterialMovement.create({
            data: {
              rawMaterialId: item.sourceRawMaterialId,
              venueId: sourceVenueId,
              batchId: allocation.batchId,
              type: RawMaterialMovementType.TRANSFER_OUT,
              quantity: allocation.quantity.neg(),
              unit: rawMaterial.unit,
              previousStock,
              newStock: stock,
              costImpact: costoDelLote.neg(),
              reason: `Salida de traslado ${transfer.number}`,
              reference: transfer.id,
              createdBy: staffId,
            },
          })
        }
        await tx.rawMaterial.update({ where: { id: item.sourceRawMaterialId }, data: { currentStock: stock } })
        const motivo = dispatchItem.shortfallReason?.trim() || null
        // Para la remisión: las cajas tecleadas, o las que hacen los kilos que mandó la tablet si son exactas (si no, dice los kilos).
        const enPresentacion =
          item.presentationFactor &&
          (dispatchItem.presentationQuantity ??
            presentacionDeLaBase(quantity, item.presentationFactor, { completa: item.presentationQuantityRequested }))
        await tx.interVenueTransferItem.update({
          where: { id: item.id },
          data: {
            quantityDispatched: quantity,
            dispatchShortfallReason: motivo,
            ...(item.presentationFactor && { presentationQuantityDispatched: enPresentacion }),
            rawMaterialName: rawMaterial.name,
            storageLocation: rawMaterial.storageLocation ?? null,
          },
        })
        salio.push({
          ...{
            itemId: item.id,
            rawMaterialId: item.sourceRawMaterialId,
            nombre: rawMaterial.name,
            unit: rawMaterial.unit,
            motivo,
            area: item.destinationArea,
          },
          ...{ sale: quantity.toNumber(), pidieron: Number(item.quantityRequested), costo: costo.toNumber() },
          ...{ habia: Number(rawMaterial.currentStock), quedan: stock.toNumber() },
          enPresentacion:
            item.presentationName && enPresentacion
              ? {
                  ...{ nombre: item.presentationName, sale: Number(enPresentacion) },
                  pidieron: item.presentationQuantityRequested && Number(item.presentationQuantityRequested),
                }
              : null,
        })
      }

      await tx.interVenueTransfer.update({
        where: { id: transferId },
        data: {
          status: InterVenueTransferStatus.IN_TRANSIT,
          dispatchedByStaffId: staffId,
          dispatchedAt: new Date(),
          dispatchIdempotencyKey: input.idempotencyKey,
          dispatchRequestHash: hash,
          version: { increment: 1 },
        },
      })
      revisar?.(salio)
      return false
    },
    { reintentarInterbloqueo: true, etiqueta: 'dispatchInterVenueTransfer' },
  )

  if (!replayed) {
    void logAction({
      staffId,
      venueId: sourceVenueId,
      action: 'INTER_VENUE_TRANSFER_DISPATCHED',
      entity: 'InterVenueTransfer',
      entityId: transferId,
      data: { idempotencyKey: input.idempotencyKey },
    })
  }
  return transferById(transferId)
}

function destinationBatchNumber(transferNumberValue: string, itemId: string, allocationOrder: number): string {
  return `${transferNumberValue}-${itemId.slice(-6).toUpperCase()}-A${String(allocationOrder + 1).padStart(3, '0')}`
}

export async function receiveInterVenueTransfer(
  destinationVenueId: string,
  transferId: string,
  input: ReceiveInterVenueTransferInput,
  staffId: string,
) {
  await assertTransferContextFeatureAccess(destinationVenueId, transferId, 'destination')
  const hash = requestHash({ items: input.items, notes: input.notes ?? null })
  // El cuerpo se puede repetir (40001, 55P03, 40P01): lo que se usa afuera sale de su RETORNO, nunca de una variable de afuera.
  // `insumosRecibidos` null = una repetición de la misma recepción; si no, los insumos del destino cuyo costo se movió.
  const { recibo, insumosRecibidos } = await withSerializableRetry(
    async tx => {
      // Lotes con importe (hz:77bc0e80:D41): una sola lectura para toda la recepción. Apagado, la consulta, el `data` y los números
      // de hoy.
      const { prendido } = await modoDeLotesEnTx(tx)
      await lockTransfer(tx, transferId)
      const prior = await tx.interVenueTransferReceipt.findUnique({
        where: { transferId_idempotencyKey: { transferId, idempotencyKey: input.idempotencyKey } },
      })
      if (prior) {
        if (prior.requestHash !== hash)
          throw llaveYaUsada(
            'Esta recepción ya se había registrado con otras cantidades. Revisa cómo quedó el traslado antes de registrar otra.',
          )
        return { recibo: prior, insumosRecibidos: null }
      }
      // Sin versión (apps viejas, iOS, MCP) no hay aviso de «cambió» que anteponer: los decimales se rechazan antes de leer el
      // traslado, como en develop (hz:77bc0e80:D41). Con versión van después de ella (Codex r3 #5).
      if (input.expectedVersion === undefined)
        for (const receivedItem of input.items)
          if (receivedItem.quantity !== undefined) rechazarSiExcedeLaPrecision(prendido, receivedItem.quantity)

      const transfer = await tx.interVenueTransfer.findFirst({
        where: { id: transferId, destinationVenueId },
        include: {
          items: {
            orderBy: ORDEN_DE_LOS_RENGLONES,
            include: {
              // Prendido pide lo que salió de cada asignación (el `omit` global lo esconde).
              allocations: { orderBy: { allocationOrder: 'asc' }, ...(prendido ? { omit: { valueDispatched: false } } : {}) },
              varianceLines: { select: { quantity: true, reason: true } },
            },
          },
        },
      })
      if (!transfer) throw new AppError('Traslado no encontrado en la sucursal de destino', 404)
      exigirLaVersionQueVio(
        transfer.version,
        input.expectedVersion,
        'Este traslado cambió mientras capturabas: ya entró otra recepción o se cerró una diferencia. Revisa «Recibido» y captura sólo lo que falta.',
      )
      // T10, prendido: lo recibido con más de 3 decimales se rechaza antes de escribir nada (hoy entra redondeado: 1.0004 → 1.000).
      // Después de buscar la constancia (Codex r1 #8): la repetición de una recepción registrada apagado contesta lo de siempre. Y
      // después de la versión (hz:35560d5d:D1, Codex r3 #5): con el traslado cambiado, el aviso es ése y la pantalla relee.
      if (input.expectedVersion !== undefined)
        for (const receivedItem of input.items)
          if (receivedItem.quantity !== undefined) rechazarSiExcedeLaPrecision(prendido, receivedItem.quantity)
      assertTransferTransition(transfer.status, 'RECEIVE')
      if (input.items.length === 0) throw new AppError('La recepción debe contener al menos un insumo', 400)
      // De aquí en adelante todo va en la unidad base (hz:5e629f81:D4). Las cajas se convierten bajo el candado del traslado, contando las
      // que ya entraron en este renglón. Y en el orden en que salieron, no en el que se capturó: con el insumo en negativo, el lote más
      // viejo paga primero lo ya vendido (si no, quedaba el lote barato o el caro según el renglón que se mandara antes).
      const orden = new Map(transfer.items.map((item, i) => [item.id, i]))
      const llegan = input.items
        .map(receivedItem => {
          const item = transfer.items[orden.get(receivedItem.itemId) ?? -1]
          if (!item) throw new AppError('La recepción contiene un insumo ajeno al traslado', 400)
          const yaIban = item.presentationQuantityReceived ?? new Decimal(0)
          const quantity = capturadoEnBase(receivedItem, item.presentationFactor, yaIban)
          return {
            itemId: item.id,
            quantity,
            // En kilos desde la tablet también cuentan como cajas si son exactas, igual que al despachar: la siguiente caja cierra el renglón.
            presentaciones: item.presentationFactor
              ? (receivedItem.presentationQuantity ??
                presentacionDeLaBase(quantity.toDecimalPlaces(3), item.presentationFactor, {
                  yaIban,
                  completa: item.presentationQuantityDispatched?.sub(yaIban),
                }))
              : null,
          }
        })
        .sort((a, b) => orden.get(a.itemId)! - orden.get(b.itemId)!)
      // «¿Son otras?»: quien no vio que su entrega entró la vuelve a capturar sobre «Recibido» ya al día y su versión pasa. Sólo con
      // la versión: una app vieja no sabría contestar la pregunta y se porta como hoy.
      if (input.expectedVersion !== undefined && !input.confirmarRepetida) {
        const repetida = await recepcionRepetida(tx, transfer, llegan)
        if (repetida) throw repetida
      }

      // 🔴 Los lotes destino que ya existen se bloquean TODOS, por id, ANTES del primer insumo (hz:a66e7173:D1). Antes cada
      // renglón tomaba el insumo (`lockRawMaterial`) y después actualizaba su lote: al revés que la venta (lotes → insumo), y una
      // venta del mismo insumo con ese lote tomado se trababa con esta recepción (40P01). Los lotes nuevos (`create`) no
      // esperan a nadie. Un cruce residual entre insumos se repite con `reintentarInterbloqueo`.
      // Sólo los de los renglones que llegan en esta recepción: bloquear los de otros insumos los retendría sin necesidad.
      const recibidos = new Set(llegan.map(receivedItem => receivedItem.itemId))
      // hz:a66e7173:D2: el estado de cada lote destino, leído con el lote ya bloqueado.
      const estadoDelLoteDestino = new Map<string, LoteDestinoBloqueado>()
      const lotesDestino = [
        ...new Set(
          transfer.items
            .filter(item => recibidos.has(item.id))
            .flatMap(item => item.allocations.map(allocation => allocation.destinationBatchId)),
        ),
      ].filter((id): id is string => Boolean(id))
      if (lotesDestino.length > 0) {
        // En el mismo orden que los toman la salida y la venta (fecha de recepción, luego id).
        // Prendido, el mismo candado trae lo que hace falta para sumarle su tramo (apagado, `Prisma.empty`: letra por letra como hoy).
        const importeDelLote = prendido ? Prisma.sql`, "remainingQuantity", "costPerUnit", "remainingValue"` : Prisma.empty
        const bloqueados = await tx.$queryRaw<LoteDestinoBloqueado[]>`
        SELECT id, status, "expirationDate", "batchNumber"${importeDelLote} FROM "StockBatch"
        WHERE id IN (${Prisma.join(lotesDestino)}) AND "venueId" = ${destinationVenueId}
        ORDER BY "receivedDate" ASC, id ASC
        FOR UPDATE
      `
        for (const b of bloqueados) estadoDelLoteDestino.set(b.id, b)
      }

      const receipt = await tx.interVenueTransferReceipt.create({
        data: {
          transferId,
          idempotencyKey: input.idempotencyKey,
          requestHash: hash,
          receivedByStaffId: staffId,
          notes: input.notes,
        },
      })
      const inputIds = new Set<string>()
      const insumosConCostoNuevo = new Set<string>()
      const insumosQueLlegan = new Map<
        string,
        {
          bloqueado: LockedRawMaterial
          stock: Decimal
          /** D14: el valor de lo recibido que QUEDÓ disponible (lo que pagó la deuda de un saldo negativo ya salió en una venta). */
          valorQueQueda: Decimal
          /** Lo que queda disponible de lotes a $0 (regalo del proveedor): suma existencia pero no entra al promedio, como la compra a $0. */
          sinCostoQueQueda: Decimal
          latestCostPerUnit: Decimal
          /** Prendido: entró al promedio cantidad con precio (su tarifa > 0) aunque el promedio a 8 decimales dé 0. */
          entroConPrecio: boolean
        }
      >()

      for (const receivedItem of llegan) {
        if (inputIds.has(receivedItem.itemId)) throw new AppError('No se puede repetir un insumo en la recepción', 400)
        inputIds.add(receivedItem.itemId)
        const item = transfer.items.find(candidate => candidate.id === receivedItem.itemId)
        if (!item) throw new AppError('La recepción contiene un insumo ajeno al traslado', 400)
        // La existencia se guarda con 3 decimales: lo recibido se mide igual, o el costo promediaría algo que no entró (Codex r3 #6).
        const quantity = new Decimal(receivedItem.quantity).toDecimalPlaces(3)
        if (!quantity.greaterThan(0)) throw new AppError('La cantidad recibida debe ser de al menos 0.001', 400)
        const resolvedInTransit = item.varianceLines
          .filter(line => line.reason !== InterVenueTransferVarianceReason.NOT_DISPATCHED)
          .reduce((sum, line) => sum.add(line.quantity), new Decimal(0))
        // Las mismas líneas de siempre; `desde` sólo lo usa el tramo de R3.
        const receiptLines = tramosFIFO(item.allocations, quantity, resolvedInTransit)
        // Un estado por INSUMO, no por renglón (hz:5e629f81:D4): el mismo insumo puede llegar en varios renglones y su costo se promedia
        // una sola vez, al final. Renglón por renglón, 10 kg de regalo y 10 kg a $40 daban $26.67 o $30 según cuál fuera primero.
        let insumo = insumosQueLlegan.get(item.destinationRawMaterialId)
        if (!insumo) {
          const bloqueado = await lockRawMaterial(tx, item.destinationRawMaterialId, destinationVenueId)
          insumo = {
            bloqueado,
            stock: new Decimal(bloqueado.currentStock),
            valorQueQueda: new Decimal(0),
            sinCostoQueQueda: new Decimal(0),
            latestCostPerUnit: new Decimal(bloqueado.costPerUnit),
            entroConPrecio: false,
          }
          insumosQueLlegan.set(item.destinationRawMaterialId, insumo)
        }

        for (const receiptLine of receiptLines) {
          const allocation = item.allocations.find(candidate => candidate.id === receiptLine.allocationId)!
          const conImporte = allocation as typeof allocation & { valueDispatched?: Decimal | null }
          const previousStock = insumo.stock
          const entrada = tramoDeLaAsignacion(conImporte, receiptLine.desde, receiptLine.quantity, prendido)
          // Apagado, el costo de la asignación (hoy); prendido, su tarifa.
          const tarifa = entrada ? entrada.tarifa : new Decimal(allocation.costPerUnit)
          const loteConCosto = tarifa.greaterThan(0)
          if (loteConCosto) insumo.latestCostPerUnit = tarifa
          let destinationBatchId = allocation.destinationBatchId
          // Lote destino RETENIDO o CADUCADO (hz:a66e7173:D2): lo recibido se queda con él, fuera de la venta.
          let fueraDeLaVenta: { batchNumber: string; estado: 'retenido' | 'caducado' } | null = null
          // 🔴 Un lote RETENIDO o CADUCADO entre la 1.ª y la 2.ª recepción salió del disponible a propósito: ponerlo ACTIVE regresaba a
          // la venta todo lo retenido. Lo que llega es del mismo lote de origen (misma caducidad): se suma a él y se queda fuera hasta
          // que alguien lo libere. El estado se leyó con el lote ya bloqueado arriba.
          // Uno AGOTADO que ya venció NO va aquí (hz:nube0000:na8087e3): la parte anterior se fue entera a lo ya vendido sin existencia,
          // y ésta sigue pagando esa deuda. Lo que sobre sale en la baja del final, igual que si todo hubiera llegado junto.
          const lote = destinationBatchId ? estadoDelLoteDestino.get(destinationBatchId) : undefined

          if (destinationBatchId && lote && destinoDeLoDevuelto(lote) === 'SE_QUEDA_FUERA') {
            // Fuera de la venta: no sube el disponible ni paga la deuda de un saldo negativo (lo retenido no se puede vender).
            await tx.stockBatch.update({
              where: { id: destinationBatchId },
              data: {
                initialQuantity: { increment: receiptLine.quantity },
                remainingQuantity: { increment: receiptLine.quantity },
                // Prendido: el tramo entero, sin deuda (fuera de la venta no paga la de un saldo negativo); al liberarlo regresa todo.
                ...(entrada ? { remainingValue: importeDelLoteDestino(lote).add(entrada.valor) } : {}),
              },
            })
            fueraDeLaVenta = { batchNumber: lote.batchNumber, estado: lote.status === BatchStatus.EXPIRED ? 'caducado' : 'retenido' }
          } else {
            insumo.stock = insumo.stock.add(receiptLine.quantity)
            // D14: con el destino en negativo (ventas que restaron sin lote), lo recibido paga primero esa deuda. `previousStock`
            // es el saldo bajo el candado de `lockRawMaterial`, antes de esta línea; el saldo se sube al final como siempre.
            const { pagado, quedaEnLote, agotado } = pagarDeudaAlEntrar(previousStock, receiptLine.quantity)
            insumo.valorQueQueda = insumo.valorQueQueda.add(quedaEnLote.mul(tarifa))
            if (!loteConCosto) insumo.sinCostoQueQueda = insumo.sinCostoQueQueda.add(quedaEnLote)
            else if (entrada && quedaEnLote.greaterThan(0)) insumo.entroConPrecio = true
            // R2: lo que pagó la deuda ya salió en una venta; al lote, sólo el resto (el movimiento lleva el tramo entero). Ese resto se
            // valúa con el envío completo, no con este tramo ya redondeado: recibir en partes deja los mismos centavos que recibir junto.
            const valorDelLote = tramoDeLaAsignacion(conImporte, receiptLine.desde.add(pagado), quedaEnLote, prendido)?.valor
            if (destinationBatchId) {
              await tx.stockBatch.update({
                where: { id: destinationBatchId },
                data: {
                  initialQuantity: { increment: receiptLine.quantity },
                  remainingQuantity: { increment: quedaEnLote },
                  // Si todo se fue a la deuda, el lote se queda como estaba (agotado sigue agotado).
                  ...(agotado ? {} : { status: BatchStatus.ACTIVE, depletedAt: null }),
                  ...(valorDelLote ? { remainingValue: importeDelLoteDestino(lote).add(valorDelLote) } : {}),
                },
              })
            } else {
              const batch = await tx.stockBatch.create({
                data: {
                  rawMaterialId: item.destinationRawMaterialId,
                  venueId: destinationVenueId,
                  batchNumber: destinationBatchNumber(transfer.number, item.id, allocation.allocationOrder),
                  initialQuantity: receiptLine.quantity,
                  remainingQuantity: quedaEnLote,
                  unit: item.unit,
                  // Sólo se MUESTRA: prendido, lo que valió el envío por unidad (F1b); apagado, el costo de la asignación, como hoy.
                  costPerUnit: tarifa.toDecimalPlaces(DECIMALES_DEL_COSTO_POR_UNIDAD),
                  receivedDate: new Date(),
                  expirationDate: allocation.expirationDate,
                  status: agotado ? BatchStatus.DEPLETED : BatchStatus.ACTIVE,
                  depletedAt: agotado ? new Date() : undefined,
                  ...(valorDelLote ? { remainingValue: valorDelLote, priceMissing: !loteConCosto } : {}),
                },
              })
              destinationBatchId = batch.id
              await tx.interVenueTransferAllocation.update({ where: { id: allocation.id }, data: { destinationBatchId } })
            }
            // hz:77bc0e80:D41: lo que este tramo pagó de lo vendido sin existencia, a lo que de verdad costó.
            if (entrada) {
              await corregirAlPagarDeudaEnTx(tx, {
                venueId: destinationVenueId,
                rawMaterialId: item.destinationRawMaterialId,
                unit: item.unit,
                saldoAntes: previousStock,
                pagado,
                importe: entrada.valor,
                valorPagado: entrada.valor.sub(valorDelLote ?? 0),
                // El envío traía precio aunque a este tramo le toquen $0.00 (código r5 #1).
                traePrecio: loteConCosto,
                lote: destinationBatchId,
                reference: destinationBatchNumber(transfer.number, item.id, allocation.allocationOrder),
              })
            }
          }

          await tx.interVenueTransferReceiptLine.create({
            data: { receiptId: receipt.id, allocationId: allocation.id, quantity: receiptLine.quantity },
          })
          await tx.interVenueTransferAllocation.update({
            where: { id: allocation.id },
            data: { quantityReceived: { increment: receiptLine.quantity } },
          })
          if (fueraDeLaVenta) {
            // El disponible cuenta sólo lotes ACTIVE (invariante de fifoBatch.service.ts): esta entrada no lo
            // mueve, así que el kardex lleva cantidad 0 y el motivo dice qué entró y a qué lote. Liberar el lote
            // la regresa entera. Un par «entrada + merma» inventaría merma en los reportes (Codex r2 de D2).
            await tx.rawMaterialMovement.create({
              data: {
                rawMaterialId: item.destinationRawMaterialId,
                venueId: destinationVenueId,
                batchId: destinationBatchId,
                type: RawMaterialMovementType.TRANSFER_IN,
                quantity: new Decimal(0),
                unit: item.unit,
                previousStock,
                newStock: previousStock,
                reason: `Recepción de traslado ${transfer.number} · entran ${receiptLine.quantity.toString()} al lote ${fueraDeLaVenta.batchNumber}, que está ${fueraDeLaVenta.estado}: no se suman al disponible`,
                reference: transfer.id,
                createdBy: staffId,
              },
            })
          } else {
            await tx.rawMaterialMovement.create({
              data: {
                rawMaterialId: item.destinationRawMaterialId,
                venueId: destinationVenueId,
                batchId: destinationBatchId,
                type: RawMaterialMovementType.TRANSFER_IN,
                quantity: receiptLine.quantity,
                unit: item.unit,
                previousStock,
                newStock: insumo.stock,
                costImpact: entrada ? entrada.valor : receiptLine.quantity.mul(allocation.costPerUnit),
                reason: `Recepción de traslado ${transfer.number}`,
                reference: transfer.id,
                createdBy: staffId,
              },
            })
          }
        }

        item.quantityReceived = new Decimal(item.quantityReceived).add(quantity)
        assertTransferQuantities({
          requested: item.quantityRequested,
          dispatched: item.quantityDispatched,
          received: item.quantityReceived,
          varianceResolved: item.quantityVarianceResolved,
        })
        await tx.interVenueTransferItem.update({
          where: { id: item.id },
          data: {
            quantityReceived: item.quantityReceived,
            ...(receivedItem.presentaciones === null
              ? {}
              : { presentationQuantityReceived: new Decimal(item.presentationQuantityReceived ?? 0).add(receivedItem.presentaciones) }),
          },
        })
      }

      for (const [destinationRawMaterialId, insumo] of insumosQueLlegan) {
        // El costo del insumo es el promedio de lo que hay, con la MISMA regla que la compra recibida (hz:a66e7173:D10): parte del
        // costo vigente (`costPerUnit`, el que leen las recetas), nunca del `avgCostPerUnit` guardado, y va a los dos campos. Sin
        // nada disponible y sin deuda (todo entró a un lote retenido, D2), el costo de lo que acaba de llegar (Codex r1 y r2 de D2).
        // Lo de lotes a $0 se queda fuera del saldo del promedio (toma el costo que resulte, como la compra a $0; Codex r3 #2).
        const costo = costoPromedioAlEntrar(
          insumo.bloqueado.currentStock,
          insumo.bloqueado.costPerUnit,
          insumo.valorQueQueda,
          insumo.stock.sub(insumo.sinCostoQueQueda),
          insumo.latestCostPerUnit,
        ).toDecimalPlaces(DECIMALES_DEL_COSTO_POR_UNIDAD)
        // Un costo que en la columna (8 decimales, hz:ca369b5a:D1) es 0 no se guarda: sólo sube la existencia. Tampoco en un insumo
        // «Lo hacemos aquí» (hz:ddfcd1d0:D4): el traslado conserva su costo en su lote y no cambia el de las siguientes horneadas.
        // Prendido, si entró cantidad con precio y el promedio da 0 a 8 decimales, se guarda 0: lo más cercano, no el costo de antes
        // (3,000,000 mg por $0.01). Si todo lo que entró es gratis, como hoy: se queda el de antes.
        const conCosto = (costo.greaterThan(0) || insumo.entroConPrecio) && !insumo.bloqueado.producedInHouse
        await tx.rawMaterial.update({
          where: { id: destinationRawMaterialId },
          data: conCosto ? { currentStock: insumo.stock, costPerUnit: costo, avgCostPerUnit: costo } : { currentStock: insumo.stock },
        })
        if (conCosto) insumosConCostoNuevo.add(destinationRawMaterialId)
      }

      const status = deriveTransferCompletionStatus(
        transfer.items.map(item => ({
          requested: item.quantityRequested,
          dispatched: item.quantityDispatched,
          received: item.quantityReceived,
          varianceResolved: item.quantityVarianceResolved,
        })),
      ) as InterVenueTransferStatus
      await tx.interVenueTransfer.update({
        where: { id: transferId },
        data: {
          status,
          completedAt:
            status === InterVenueTransferStatus.COMPLETED || status === InterVenueTransferStatus.COMPLETED_WITH_VARIANCE
              ? new Date()
              : null,
          version: { increment: 1 },
        },
      })
      return { recibo: receipt, insumosRecibidos: [...insumosConCostoNuevo] }
    },
    { reintentarInterbloqueo: true, etiqueta: 'receiveInterVenueTransfer' },
  )

  if (insumosRecibidos) {
    // Las recetas con esos insumos se recalculan DESPUÉS del commit, como la bitácora (hz:a66e7173:D10): dentro tomarían sus
    // candados después del insumo, al revés que editar un insumo en el panel.
    recalcularRecetasDeInsumosSinEsperar(destinationVenueId, insumosRecibidos)
    void logAction({
      staffId,
      venueId: destinationVenueId,
      action: 'INTER_VENUE_TRANSFER_RECEIVED',
      entity: 'InterVenueTransfer',
      entityId: transferId,
      data: { idempotencyKey: input.idempotencyKey },
    })
  }
  // 🔴 Lo que caducó en camino no se queda a la venta hasta la madrugada (hz:nube0000:na8087e3): la MISMA pasada, ya, sobre los lotes de
  // ESTA recepción. Sólo lo vencido ANTES del día en que se recibió, con el reloj de la madrugada (hora de México): lo que caduca hoy se
  // vende el resto del día, como lo del anaquel. Va ya confirmada y después de leer la respuesta, se haya podido leer o no: si la baja
  // falla, lo recibido vale y la termina repetir la misma recepción o la madrugada.
  try {
    return await transferById(transferId)
  } finally {
    const antesDe = venueStartOfDay(undefined, recibo.receivedAt)
    await markExpiredBatches(destinationVenueId, { receiptId: recibo.id, antesDe }).catch(error =>
      logger.warn('Traslado recibido: no se pudo dar de baja lo que llegó caducado; lo hará la pasada de la madrugada', {
        venueId: destinationVenueId,
        transferId,
        error: error instanceof Error ? error.message : String(error),
      }),
    )
  }
}

export async function resolveInterVenueTransferVariance(
  destinationVenueId: string,
  transferId: string,
  input: ResolveInterVenueTransferVarianceInput,
  staffId: string,
  revisar?: Revisar<{ diferencias: DiferenciaQueSeCierra[]; status: InterVenueTransferStatus }>,
) {
  await assertTransferContextFeatureAccess(destinationVenueId, transferId, 'destination')
  const hash = requestHash({ items: input.items, notes: input.notes ?? null })
  let replayed = false
  await withSerializableRetry(async tx => {
    // Lotes con importe (hz:77bc0e80:D41): una sola lectura para toda la resolución.
    const { prendido } = await modoDeLotesEnTx(tx)
    await lockTransfer(tx, transferId)
    const prior = await tx.interVenueTransferVarianceResolution.findUnique({
      where: { transferId_idempotencyKey: { transferId, idempotencyKey: input.idempotencyKey } },
    })
    if (prior) {
      if (prior.requestHash !== hash)
        throw llaveYaUsada('Esta diferencia ya se había cerrado con otras cantidades. Revisa cómo quedó el traslado antes de cerrar otra.')
      replayed = true
      return
    }
    // Sin versión, los decimales antes de leer el traslado (hz:77bc0e80:D41); con versión, después de ella (Codex r3 #5).
    if (input.expectedVersion === undefined)
      for (const varianceItem of input.items) rechazarSiExcedeLaPrecision(prendido, varianceItem.quantity)
    const transfer = await tx.interVenueTransfer.findFirst({
      where: { id: transferId, destinationVenueId },
      include: {
        items: {
          include: {
            allocations: { orderBy: { allocationOrder: 'asc' }, ...(prendido ? { omit: { valueDispatched: false } } : {}) },
            varianceLines: { select: { quantity: true, reason: true } },
          },
        },
      },
    })
    if (!transfer) throw new AppError('Traslado no encontrado en la sucursal de destino', 404)
    exigirLaVersionQueVio(
      transfer.version,
      input.expectedVersion,
      'Este traslado cambió mientras capturabas: ya entró otra recepción o se cerró una diferencia. Revisa «Recibido» y la diferencia que falta antes de cerrarla.',
    )
    // T10, prendido: la diferencia con más de 3 decimales se rechaza antes de escribir nada (su columna guarda 3 y redondearía).
    // Después de buscar la constancia (Codex r1 #8) y de la versión (hz:35560d5d:D1, Codex r3 #5).
    if (input.expectedVersion !== undefined)
      for (const varianceItem of input.items) rechazarSiExcedeLaPrecision(prendido, varianceItem.quantity)
    assertTransferTransition(transfer.status, 'RESOLVE_VARIANCE')
    if (input.items.length === 0) throw new AppError('La resolución debe contener al menos una diferencia', 400)

    const resolution = await tx.interVenueTransferVarianceResolution.create({
      data: {
        transferId,
        idempotencyKey: input.idempotencyKey,
        requestHash: hash,
        resolvedByStaffId: staffId,
        notes: input.notes,
      },
    })
    const inputIds = new Set<string>()
    const diferencias: DiferenciaQueSeCierra[] = []

    for (const varianceItem of input.items) {
      if (inputIds.has(varianceItem.itemId)) throw new AppError('No se puede repetir un insumo en la resolución', 400)
      inputIds.add(varianceItem.itemId)
      const item = transfer.items.find(candidate => candidate.id === varianceItem.itemId)
      if (!item) throw new AppError('La resolución contiene un insumo ajeno al traslado', 400)
      // Prendido, la de 3 decimales (Codex r1 #5): `0.09999999999999998` pasó la validación como 0.100 y con ella se calcula y se
      // guarda, como la recepción. Apagado, la de hoy.
      const quantity = prendido ? new Decimal(varianceItem.quantity).toDecimalPlaces(3) : new Decimal(varianceItem.quantity)
      const nextResolved = new Decimal(item.quantityVarianceResolved).add(quantity)
      assertTransferQuantities({
        requested: item.quantityRequested,
        dispatched: item.quantityDispatched,
        received: item.quantityReceived,
        varianceResolved: nextResolved,
      })
      if (!quantity.greaterThan(0)) throw new AppError('La diferencia resuelta debe ser mayor que cero', 400)

      const priorNotDispatched = item.varianceLines
        .filter(line => line.reason === InterVenueTransferVarianceReason.NOT_DISPATCHED)
        .reduce((sum, line) => sum.add(line.quantity), new Decimal(0))
      const priorInTransit = item.varianceLines
        .filter(line => line.reason !== InterVenueTransferVarianceReason.NOT_DISPATCHED)
        .reduce((sum, line) => sum.add(line.quantity), new Decimal(0))
      let varianceCost = new Decimal(0)

      if (varianceItem.reason === InterVenueTransferVarianceReason.NOT_DISPATCHED) {
        const available = new Decimal(item.quantityRequested).sub(item.quantityDispatched).sub(priorNotDispatched)
        if (quantity.greaterThan(available)) {
          throw new AppError('La diferencia no despachada supera la cantidad pendiente de salida', 400)
        }
      } else {
        varianceCost = calculateVarianceCostFIFO(item.allocations, quantity, priorInTransit)
        // Prendido, R3: lo que se perdió vale sus tramos (los mismos que tomaría una recepción después de la diferencia ya resuelta).
        // Una asignación sin `valueDispatched` conserva el costo de hoy, sin redondear.
        if (prendido) {
          varianceCost = tramosFIFO(item.allocations, quantity, priorInTransit).reduce((suma, linea) => {
            const asignacion = item.allocations.find(a => a.id === linea.allocationId)! as (typeof item.allocations)[number] & {
              valueDispatched?: Decimal | null
            }
            const tramo = asignacion.valueDispatched == null ? null : tramoDeLaAsignacion(asignacion, linea.desde, linea.quantity, true)
            return suma.add(tramo ? tramo.valor : linea.quantity.mul(asignacion.costPerUnit))
          }, new Decimal(0))
        }
      }

      await tx.interVenueTransferVarianceLine.create({
        data: {
          resolutionId: resolution.id,
          itemId: item.id,
          quantity,
          reason: varianceItem.reason,
          costImpact: varianceCost,
          notes: varianceItem.notes,
        },
      })
      item.quantityVarianceResolved = nextResolved
      diferencias.push({
        ...{ itemId: item.id, cantidad: quantity.toNumber(), reason: varianceItem.reason, costo: varianceCost.toNumber() },
        pendiente: item.quantityRequested.sub(item.quantityReceived).sub(nextResolved).toNumber(),
      })
      await tx.interVenueTransferItem.update({ where: { id: item.id }, data: { quantityVarianceResolved: nextResolved } })
    }

    const status = deriveTransferCompletionStatus(
      transfer.items.map(item => ({
        requested: item.quantityRequested,
        dispatched: item.quantityDispatched,
        received: item.quantityReceived,
        varianceResolved: item.quantityVarianceResolved,
      })),
    ) as InterVenueTransferStatus
    await tx.interVenueTransfer.update({
      where: { id: transferId },
      data: {
        status,
        completedAt: status === InterVenueTransferStatus.COMPLETED_WITH_VARIANCE ? new Date() : null,
        version: { increment: 1 },
      },
    })
    revisar?.({ diferencias, status })
  })

  if (!replayed) {
    void logAction({
      staffId,
      venueId: destinationVenueId,
      action: 'INTER_VENUE_TRANSFER_VARIANCE_RESOLVED',
      entity: 'InterVenueTransfer',
      entityId: transferId,
      data: { idempotencyKey: input.idempotencyKey },
    })
  }
  return transferById(transferId)
}

export async function getConsolidatedRawMaterialInventory(contextVenueId: string, staffId: string, search?: string) {
  const contextVenue = await prisma.venue.findUnique({ where: { id: contextVenueId }, select: { organizationId: true } })
  if (!contextVenue) throw new AppError('Sucursal no encontrada', 404)

  const [isSuperAdmin, isOwner, staffVenues] = await Promise.all([
    prisma.staffVenue.findFirst({ where: { staffId, active: true, role: StaffRole.SUPERADMIN }, select: { id: true } }),
    prisma.staffOrganization.findFirst({
      where: { staffId, organizationId: contextVenue.organizationId, isActive: true, role: 'OWNER' },
      select: { id: true },
    }),
    prisma.staffVenue.findMany({
      where: { staffId, active: true, venue: { organizationId: contextVenue.organizationId } },
      select: { venueId: true },
    }),
  ])
  const venueWhere =
    isSuperAdmin || isOwner ? { organizationId: contextVenue.organizationId } : { id: { in: staffVenues.map(row => row.venueId) } }
  const accessibleVenues = await prisma.venue.findMany({
    where: { ...venueWhere, active: true },
    select: {
      id: true,
      name: true,
      operationalRole: true,
      salesEnabled: true,
      rawMaterials: {
        where: { active: true, deletedAt: null, ...(search ? { name: { contains: search, mode: 'insensitive' as const } } : {}) },
        select: { id: true, name: true, sku: true, unit: true, currentStock: true, reservedStock: true, reorderPoint: true },
        orderBy: { name: 'asc' },
      },
    },
    orderBy: { name: 'asc' },
  })
  const entitlementChecks = await Promise.all(
    accessibleVenues.map(async venue => ({ venue, enabled: await venueHasFeatureAccess(venue.id, 'INVENTORY_TRACKING') })),
  )
  const venues = entitlementChecks.filter(result => result.enabled).map(result => result.venue)

  // A SKU is only a mapping suggestion between venues, never an organization-wide
  // material identity. Return the per-venue records without fabricating cross-venue
  // totals that could merge unrelated raw materials sharing a SKU.
  return { venues }
}
