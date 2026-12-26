import type { Prisma } from '@prisma/client'
import logger from '@/config/logger'
import { abrirCasos, CATEGORIA_UNION_POR_IMPORTE, type CasoNuevo } from '@/services/moneyCases/abrirCasos'
import { aCentavos } from '@/services/shared/repartoDescuento'
import prisma from '@/utils/prismaClient'
import { terminalIdentityKey } from '@/utils/terminalSerial'
import type { mergeOrdersInTransaction } from '../order.mobile.service'
import { respuestaGuardada } from './separarEnLaCola'
import { loDeAntes } from './unirPartes'

/**
 * S11 (hz:14c40593:D4): la caja cobró la cuenta completa con lo que tenía en pantalla y otro aparato ya la había separado. Ese dinero no
 * cabe en lo que quedó y la mesa volvía a pedir lo que ya se pagó. Como ya está cobrado, la separación que quien cobró NO conocía se junta
 * otra vez. Una que sí conocía no se toca nunca: nadie ha pagado lo que se llevó.
 */

/** Lo que vio de la cuenta quien cobró. `cents`: lo que cobró, sin propina ni redondeo, o el saldo de su pantalla si era mayor. */
export type LoQueVio = { cents: number; version?: number; aparato?: string | null }

/** Un entero ≥ 0 que manda el aparato para esto. Mal formado se ignora con aviso: el dinero ya está cobrado y nada de esto lo rechaza. */
export function enteroQueVio(campo: string, valor: unknown, donde: object): number | undefined {
  if (valor == null) return undefined
  if (Number.isSafeInteger(valor) && (valor as number) >= 0) return valor as number
  logger.warn(`${campo} inválido; se ignora y el cobro sigue`, donde)
  return undefined
}

/** Hay separaciones que revisar antes de registrar este dinero. Quien cobra las junta y vuelve a empezar; nunca llega al usuario. */
export class SeSeparoLaCuenta extends Error {}

/** ponytail: separaciones de una cuenta que se revisan (en la vida real son 1 o 2); las de más atrás se quedan como están. */
const SEPARACIONES_MAX = 10
/** Los productos que enseña el caso de una unión por importe. */
const PRODUCTOS_DEL_CASO = 30

const noCabe = (vio: LoQueVio, debe: Prisma.Decimal | null) => debe != null && vio.cents > aCentavos(debe) + 1
const susSeparaciones = (venueId: string, orderId: string) => ({ venueId, sourceOrderId: orderId, deshechaAt: null })

/** Bajo el candado de la cuenta, antes de registrar dinero ya cobrado. `revisadas`: las que ya pasaron por `juntarLoQueNoVioElCobro`. */
export async function exigirSeparacionesRevisadasEnTx(
  tx: Pick<Prisma.TransactionClient, 'separacionDeCuenta'>,
  venueId: string,
  cuenta: { id: string; remainingBalance: Prisma.Decimal | null },
  vio: LoQueVio,
  revisadas = 0,
): Promise<void> {
  if (!noCabe(vio, cuenta.remainingBalance)) return
  if ((await tx.separacionDeCuenta.count({ where: susSeparaciones(venueId, cuenta.id) })) > revisadas) throw new SeSeparoLaCuenta()
}

/** Las que hizo ese mismo aparato por su cola. */
async function lasDeEseAparato(venueId: string, llaves: string[], aparato: string | null | undefined): Promise<Set<string | null>> {
  if (!aparato || llaves.length === 0) return new Set()
  const intentos = await prisma.posSyncIntent.findMany({
    where: { venueId, type: 'SPLIT_ORDER', localRefCreado: { in: llaves } },
    select: { deviceId: true, localRefCreado: true },
    take: SEPARACIONES_MAX * 5,
  })
  return new Set(intentos.filter(i => terminalIdentityKey(i.deviceId) === terminalIdentityKey(aparato)).map(i => i.localRefCreado))
}

/**
 * Una ronda que no entró cuenta como posterior a la separación desde este rato antes. Las dos horas se toman antes de escribirse y no en el
 * mismo lugar: la que se guardó después puede traer la hora menor (una se redondea, la otra esperó conexión hasta 10 s). Y la que llegó
 * justo antes todavía estaba en la pantalla de quien cobró (hz:1122f93f:D3).
 */
const MARGEN_DE_LA_RONDA_MS = 60_000

/**
 * Cuándo fue la última ronda de ese aparato que no entró, desde [desde]: su pantalla la sumó y la cuenta no la tiene. Fuera las que nombran
 * una cuenta que no es de [cuentas] (la original y sus separadas); si no se guardó cuál nombraban, cuentan. También la que sigue en curso:
 * `intentarRetomar` la rechaza sin cerrar su fila, a propósito, y ante la duda no se junta (hz:60432651:D1). Una fila por aparato y sin
 * tope: con uno, los rechazos de los demás tapaban el suyo.
 */
async function ultimaRondaQueNoEntro(
  venueId: string,
  aparato: string | null | undefined,
  desde: Date | undefined,
  cuentas: string[],
): Promise<Date | null> {
  if (!aparato || !desde) return null
  const porAparato = await prisma.posSyncIntent.groupBy({
    by: ['deviceId'],
    where: {
      venueId,
      type: 'ADD_ITEMS',
      status: { in: ['REJECTED', 'PROCESSING'] },
      createdAt: { gte: new Date(desde.getTime() - MARGEN_DE_LA_RONDA_MS) },
      OR: [{ origenOrderId: null }, { origenOrderId: { in: cuentas } }],
    },
    _max: { createdAt: true },
  })
  // La misma serie puede estar guardada con y sin «AVQD-».
  const suyas = porAparato.filter(a => terminalIdentityKey(a.deviceId) === terminalIdentityKey(aparato))
  return suyas.reduce<Date | null>(
    (ultima, { _max: { createdAt } }) => (createdAt && (!ultima || createdAt > ultima) ? createdAt : ultima),
    null,
  )
}

/**
 * Sin la versión se junta sólo porque el importe coincide, y hay rondas rechazadas que no se alcanzan a ver: siempre queda un caso para que
 * alguien lo coteje (founder, 26-dic: docs/audit/2026-12-26-hora-de-separar/direccion.md). Con lo que [union] leyó bajo su candado, no con lo
 * que se vio antes de juntar: en medio le pudieron agregar algo (Codex r4 #1).
 */
async function casoDeLaDuda(
  tx: Pick<Prisma.TransactionClient, 'orderItem'>,
  venueId: string,
  separacionId: string,
  loQueVio: LoQueVio,
  { source, target, affectedRefs }: Awaited<ReturnType<typeof mergeOrdersInTransaction>>,
): Promise<CasoNuevo> {
  const movidos = affectedRefs.filter(ref => ref.kind === 'OrderItem').map(ref => ref.id)
  const productos = await tx.orderItem.findMany({
    where: { id: { in: movidos } },
    select: { productName: true, quantity: true },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    take: PRODUCTOS_DEL_CASO,
  })
  const total = source.total.toFixed(2)
  return {
    category: CATEGORIA_UNION_POR_IMPORTE,
    key: `union-por-importe:${separacionId}`,
    venueId,
    amount: total,
    expectedState: { orderId: target.id, orderNumber: target.orderNumber, total: target.total.toFixed(2) },
    observedState: {
      motivo:
        'No se supo qué cuenta vio quien cobró: estas dos se juntaron tomando como referencia el importe que vio. Puede faltar o sobrar ' +
        'dinero. Compara los cobros y el ticket con estos productos, y busca entre las operaciones por revisar de ese aparato una que sea ' +
        'de esta cuenta y no haya entrado.',
      importeQueVio: (loQueVio.cents / 100).toFixed(2),
      cuentaSeparada: source.orderNumber,
      cuentaSeparadaId: source.id,
      totalSeparado: total,
      productos:
        productos.map(i => `${i.quantity} × ${i.productName ?? 'Producto'}`).join(', ') +
        (movidos.length > productos.length ? ` y ${movidos.length - productos.length} más` : ''),
      aparato: loQueVio.aparato ?? null,
    },
  }
}

/**
 * De la última a la primera, junta las que no conocía hasta que el dinero quepa. Nunca impide registrarlo: si una no se puede juntar (ya
 * está cobrada, la está cobrando la terminal…), ahí se detiene y el vigilante abre el caso. Devuelve cuántas quedan sin deshacer.
 */
export async function juntarLoQueNoVioElCobro(
  venueId: string,
  orderId: string,
  staffId: string | undefined,
  loQueVio: LoQueVio,
): Promise<number> {
  const { mergeOrders } = await import('../order.mobile.service')
  const where = susSeparaciones(venueId, orderId)
  const separaciones = await prisma.separacionDeCuenta.findMany({
    where,
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: SEPARACIONES_MAX,
  })
  const vivas = await prisma.order.findMany({
    where: {
      id: { in: separaciones.map(s => s.newOrderId) },
      venueId,
      mergedIntoOrderId: null,
      status: { notIn: ['CANCELLED', 'DELETED'] },
    },
    select: { id: true },
    take: SEPARACIONES_MAX,
  })
  const suyas = await lasDeEseAparato(
    venueId,
    separaciones.flatMap(s => s.newLocalOrderId ?? []),
    loQueVio.aparato,
  )
  const esSuya = (s: (typeof separaciones)[number]) => !!s.newLocalOrderId && suyas.has(s.newLocalOrderId)
  const deLaMasNueva = separaciones.filter(({ newOrderId }) => vivas.some(({ id }) => id === newOrderId))
  const hoy = await prisma.order.findUniqueOrThrow({
    where: { id: orderId, venueId },
    select: { total: true, items: { select: { createdAt: true }, orderBy: { createdAt: 'desc' }, take: 1 } },
  })
  const pidieronAlgoDespues = (s: (typeof separaciones)[number]) => hoy.items.some(i => i.createdAt > s.createdAt)
  const vio = (cents: number) => Math.abs(cents - loQueVio.cents) <= 1
  // Una separada con internet no dice de qué aparato es. Con una ronda rechazada en medio, que el importe sea justo el de antes puede ser
  // casualidad ($60 separados y $60 rechazados): no se toca nada y queda con su caso.
  const adivina = loQueVio.version === undefined
  const noEntro = adivina
    ? await ultimaRondaQueNoEntro(venueId, loQueVio.aparato, separaciones.at(-1)?.createdAt, [
        orderId,
        ...separaciones.map(s => s.newOrderId),
      ])
    : null
  const leRechazaronAlgoDespues = (s: (typeof separaciones)[number]) =>
    noEntro != null && noEntro.getTime() >= s.createdAt.getTime() - MARGEN_DE_LA_RONDA_MS

  // Hasta cuál no conocía (quien conoce una conoce las de antes). Sin la versión sólo se sabe si lo que vio es, al centavo, la cuenta de
  // antes de separar o la de hoy más lo que se llevaron las ajenas, y sólo si pidieron algo después (pudo pedirlo sin saberlo). Si no es
  // ninguna, no se toca nada: pudo conocerla y que después cancelaran algo. A propósito queda con su caso quien puso un descuento en pesos.
  let cuantas = 0
  let quitoEse = 0 // lo que ese mismo aparato separó: en su pantalla ya no estaba
  let conLasAjenas = aCentavos(hoy.total)
  deLaMasNueva.forEach((s, i) => {
    const { sourceTotals, newTotals } = respuestaGuardada(s)
    if (esSuya(s)) quitoEse += aCentavos(newTotals.total)
    else conLasAjenas += aCentavos(newTotals.total)
    const noLaConocia =
      loQueVio.version !== undefined
        ? loQueVio.version < sourceTotals.version
        : !leRechazaronAlgoDespues(s) &&
          (vio(aCentavos(loDeAntes(s).cuenta.total) - quitoEse) || (pidieronAlgoDespues(s) && vio(conLasAjenas)))
    if (noLaConocia) cuantas = i + 1
  })

  for (const s of deLaMasNueva.slice(0, cuantas).filter(s => !esSuya(s))) {
    const { remainingBalance } = await prisma.order.findUniqueOrThrow({
      where: { id: orderId, venueId },
      select: { remainingBalance: true },
    })
    if (!noCabe(loQueVio, remainingBalance)) break
    const juntar = (deshacerSeparacion?: true) =>
      mergeOrders(
        venueId,
        orderId,
        s.newOrderId,
        staffId,
        { porCuenta: true, deshacerSeparacion },
        'COBRARON_LA_CUENTA_COMPLETA',
        adivina ? async (tx, union) => abrirCasos(tx, [await casoDeLaDuda(tx, venueId, s.id, loQueVio, union)]) : undefined,
      )
    try {
      await juntar(true).catch(error => {
        if (error?.code !== 'SEPARACION_CAMBIO') throw error
        return juntar()
      })
    } catch (error) {
      logger.warn('[Separar cuenta] cobraron la cuenta completa y su separación no se pudo juntar; el cobro se registra igual', {
        venueId,
        orderId,
        separacionId: s.id,
        error: error instanceof Error ? error.message : String(error),
      })
      break
    }
  }
  return prisma.separacionDeCuenta.count({ where })
}
