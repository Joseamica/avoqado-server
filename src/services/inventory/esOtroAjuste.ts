import { Prisma, type MovementType } from '@prisma/client'
import { ConflictError } from '@/errors/AppError'
import { normalizeLegacyActivityActor } from '@/lib/activityAuditActor'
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
/** Cien iguales de un artículo en medio día no pasan: sólo evita una lectura abierta. */
const TOPE = 100

export type Visto = string | null | undefined
type Igual = { id: string; createdAt: Date; staffId: string | null }
const ACCION = { RawMaterial: 'STOCK_ADJUSTED', Product: 'PRODUCT_STOCK_ADJUSTED' } as const
type Articulo = { venueId: string; entity: keyof typeof ACCION; entityId: string; nombre: string }

/**
 * Los iguales que ya se hicieron a mano. Cada ajuste a mano es UNA fila de la bitácora y sólo se compara contra esas filas
 * (`manualAdjustment`). Los movimientos no sirven: una salida escribe uno por lote, su referencia la escribe la persona y un conteo del POS
 * se ve igual (Codex código r5 #1 a #4).
 */
const anotados = (
  tx: Prisma.TransactionClient,
  { venueId, entity, entityId }: Articulo,
  type: string,
  quantity: number,
): Promise<Igual[]> =>
  tx.activityLog.findMany({
    where: {
      venueId,
      entity,
      entityId,
      action: ACCION[entity],
      createdAt: { gt: desde() },
      AND: Object.entries({ manualAdjustment: true, type, quantity }).map(([dato, equals]) => ({ data: { path: [dato], equals } })),
    },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: TOPE,
    select: { id: true, createdAt: true, staffId: true },
  })

/** Pregunta si ya hay uno igual y anota éste, en su misma transacción. Uno de cantidad 0 no mueve nada: se anota sin preguntar. */
export async function anotarAjusteAMano(
  tx: Prisma.TransactionClient,
  a: Articulo & { tipo: MovementType | string; cantidad: Prisma.Decimal; staffId?: string; visto: Visto },
) {
  const { venueId, entity, entityId, nombre: name, tipo: type } = a
  const quantity = a.cantidad.toNumber()
  if (a.visto !== undefined && quantity !== 0) await preguntar(tx, await anotados(tx, a, type, quantity), a)
  const actor = normalizeLegacyActivityActor(a.staffId, { name, quantity, type, manualAdjustment: true })
  await tx.activityLog.create({ data: { ...actor, venueId, action: ACCION[entity], entity, entityId } })
}

/** La merma guarda lo declarado en UNA fila, su folio. La que se registró por el MCP no trae folio: está anotada como los demás ajustes. */
export async function preguntarSiEsOtraMerma(
  tx: Prisma.TransactionClient,
  a: Articulo & { declarada: Prisma.Decimal.Value; visto: Visto },
) {
  if (a.visto === undefined) return
  const declaredQuantity = new Prisma.Decimal(a.declarada)
  const cantidad = declaredQuantity.neg()
  const deInsumo = a.entity === 'RawMaterial'
  const folios = await tx.inventoryWasteReport.findMany({
    where: {
      ...(deInsumo ? { rawMaterialId: a.entityId } : { productId: a.entityId }),
      venueId: a.venueId,
      status: 'APPLIED',
      declaredQuantity,
      createdAt: { gt: desde() },
    },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: TOPE,
    select: { id: true, createdAt: true, reportedByStaffId: true },
  })
  const sinFolio = await anotados(tx, a, deInsumo ? 'SPOILAGE' : 'LOSS', cantidad.toNumber())
  const iguales = [...folios.map(({ reportedByStaffId: staffId, ...f }) => ({ ...f, staffId })), ...sinFolio]
  iguales.sort((x, y) => y.createdAt.getTime() - x.createdAt.getTime())
  await preguntar(tx, iguales, { ...a, cantidad })
}

/** `iguales`, del más nuevo al más viejo. */
async function preguntar(
  tx: Prisma.TransactionClient,
  iguales: Igual[],
  { venueId, nombre, cantidad, visto }: Pick<Articulo, 'venueId' | 'nombre'> & { cantidad: Prisma.Decimal; visto: Visto },
) {
  const vistos = visto?.split(',') ?? []
  if (iguales.every(i => vistos.includes(i.id))) return
  const [ultimo] = iguales
  const [persona, { timezone }] = await Promise.all([
    ultimo.staffId ? tx.staff.findUnique({ where: { id: ultimo.staffId }, select: { firstName: true, lastName: true } }) : null,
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
      lastMovementId: iguales.map(i => i.id).join(),
      itemName: nombre,
      quantity: cantidad.toNumber(),
      count: iguales.length,
      createdAt: ultimo.createdAt.toISOString(),
      createdByName: quien,
    },
  )
}
