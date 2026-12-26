import { Prisma, type InventoryWasteReport, type MovementType, type RawMaterialMovementType } from '@prisma/client'
import { ConflictError } from '@/errors/AppError'
import { zonaValida } from '@/utils/datetime'

/**
 * hz:5b427945:D1 y D2 · «¿Es otro?» al ajustar existencias a mano, la misma regla que compras, producción y paquetes (founder, 7 y 8-dic).
 *
 * Repetir en la MISMA ventana lleva la misma llave (`conClave`, o su folio si es merma). Quien la cerró y volvió a capturar, u otra persona en
 * otra computadora, trae otra: si ya se hizo a mano un ajuste igual hace poco, no se escribe nada y la pantalla pregunta. `visto` = lo que esa
 * pregunta enseñó (`null`: nada): el «Sí» vale para eso, y si hay otro igual que no enseñó se vuelve a preguntar. Sin `visto` (paneles viejos,
 * MCP) no se pregunta: no sabrían contestar.
 *
 * Va DENTRO de la transacción del ajuste, con su existencia ya bloqueada o en Serializable: el gemelo que entró en ese instante sí se ve.
 */

/** Medio día, como en los paquetes: cubre «no supe si quedó, lo capturo al rato». */
const HORAS_PARA_PREGUNTAR = 12
const desde = () => new Date(Date.now() - HORAS_PARA_PREGUNTAR * 3_600_000)

export type Visto = string | null | undefined
type Igual = { ids: string[]; createdAt: Date; createdBy: string | null }
type Pregunta = { venueId: string; nombre: string; cantidad: Prisma.Decimal.Value; visto: Visto }

/** Lo que movió el sistema lleva de referencia el id de lo que lo movió (orden, compra, lote, reembolso, producción). */
const DEL_SISTEMA = /^(c[a-z0-9]{24}$|(deshacer-)?produccion:)/

const CAMPOS = { id: true, quantity: true, previousStock: true, newStock: true, createdAt: true, createdBy: true, reference: true } as const
type Fila = Prisma.RawMaterialMovementGetPayload<{ select: typeof CAMPOS }>

export async function preguntarSiEsOtroAjuste(
  tx: Prisma.TransactionClient,
  articulo: { rawMaterialId: string; type: RawMaterialMovementType } | { inventoryId: string; type: MovementType },
  pregunta: Pregunta,
) {
  const cantidad = new Prisma.Decimal(pregunta.cantidad).toDecimalPlaces(3)
  if (pregunta.visto === undefined || cantidad.isZero()) return
  const aMano = {
    postingLineId: null,
    wasteReportId: null,
    createdAt: { gt: desde() },
    quantity: cantidad.isNegative() ? { lt: 0 } : { gt: 0 },
  }
  // De UN artículo en medio día: el tope sólo evita que la lectura quede abierta.
  const orden = { orderBy: [{ createdAt: 'desc' as const }, { id: 'desc' as const }], take: 500, select: CAMPOS }
  const filas: Fila[] =
    'rawMaterialId' in articulo
      ? await tx.rawMaterialMovement.findMany({ where: { ...articulo, ...aMano, venueId: pregunta.venueId }, ...orden })
      : await tx.inventoryMovement.findMany({ where: { ...articulo, ...aMano }, ...orden })
  const iguales = ajustesDe(filas.filter(f => !DEL_SISTEMA.test(f.reference ?? '')).reverse(), cantidad)
  await preguntar(tx, iguales, cantidad, pregunta)
}

/** La merma ya guarda lo declarado en UNA fila, su folio; aquí no importa cuántos lotes tocó. */
export async function preguntarSiEsOtraMerma(
  tx: Prisma.TransactionClient,
  articulo: Pick<Prisma.InventoryWasteReportWhereInput, 'rawMaterialId'> | Pick<Prisma.InventoryWasteReportWhereInput, 'productId'>,
  pregunta: Pregunta,
) {
  if (pregunta.visto === undefined) return
  const cantidad = new Prisma.Decimal(pregunta.cantidad)
  const folios: Pick<InventoryWasteReport, 'id' | 'createdAt' | 'reportedByStaffId'>[] = await tx.inventoryWasteReport.findMany({
    where: { ...articulo, venueId: pregunta.venueId, status: 'APPLIED', declaredQuantity: cantidad, createdAt: { gt: desde() } },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: 500,
    select: { id: true, createdAt: true, reportedByStaffId: true },
  })
  const iguales = folios.map(f => ({ ids: [f.id], createdAt: f.createdAt, createdBy: f.reportedByStaffId })).reverse()
  await preguntar(tx, iguales, cantidad.neg(), pregunta)
}

/**
 * Los ajustes que sumaron exactamente eso, del más viejo al más nuevo. Una salida de ingrediente escribe un movimiento por lote: son seguidos, de
 * la misma persona, y cada uno empieza en el saldo donde acabó el anterior.
 */
function ajustesDe(filas: Fila[], cantidad: Prisma.Decimal): Igual[] {
  const iguales: Igual[] = []
  for (let i = 0; i < filas.length; i++) {
    let suma = new Prisma.Decimal(0)
    for (let j = i; j < filas.length && suma.abs().lt(cantidad.abs()); j++) {
      const sigue = cantidad.isNegative() && filas[j].previousStock.equals(filas[j - 1]?.newStock ?? NaN)
      if (j > i && !(sigue && filas[j].createdBy === filas[i].createdBy)) break
      suma = suma.add(filas[j].quantity)
      if (!suma.equals(cantidad)) continue
      iguales.push({ ids: filas.slice(i, j + 1).map(f => f.id), createdAt: filas[j].createdAt, createdBy: filas[j].createdBy })
      i = j
    }
  }
  return iguales
}

async function preguntar(tx: Prisma.TransactionClient, iguales: Igual[], cantidad: Prisma.Decimal, { venueId, nombre, visto }: Pregunta) {
  const ids = iguales.flatMap(i => i.ids)
  const vistos = visto?.split(',') ?? []
  if (ids.every(id => vistos.includes(id))) return
  const ultimo = iguales[iguales.length - 1]
  const [persona, { timezone }] = await Promise.all([
    ultimo.createdBy ? tx.staff.findUnique({ where: { id: ultimo.createdBy }, select: { firstName: true, lastName: true } }) : null,
    tx.venue.findUniqueOrThrow({ where: { id: venueId }, select: { timezone: true } }),
  ])
  const quien = [persona?.firstName, persona?.lastName].filter(Boolean).join(' ') || null
  const hora = ultimo.createdAt.toLocaleTimeString('es-MX', { timeStyle: 'short', timeZone: zonaValida(timezone) })
  const cuanto = `${cantidad.isNegative() ? '−' : '+'}${cantidad.abs().toFixed()}`
  throw new ConflictError(
    `A las ${hora}, ${quien ?? 'alguien'} ya guardó un ajuste igual de ${nombre} (${cuanto}).` +
      (iguales.length > 1 ? ` Van ${iguales.length} iguales en las últimas ${HORAS_PARA_PREGUNTAR} horas.` : ''),
    'STOCK_ADJUST_LOOKS_REPEATED',
    {
      /** Todo lo que cuenta esta pregunta. La pantalla lo regresa tal cual con su «Sí» (`lastSeenMovementId`): no lo interpreta. */
      lastMovementId: ids.join(),
      itemName: nombre,
      quantity: cantidad.toNumber(),
      count: iguales.length,
      createdAt: ultimo.createdAt.toISOString(),
      createdByName: quien,
    },
  )
}
