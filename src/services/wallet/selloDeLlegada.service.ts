/**
 * Tarjeta de sellos, fase 3 (hz:ca384958:D4): el sello de la LLEGADA a una clase o cita pagada con paquete.
 *
 * Toda llegada deja su marca en la reserva (`stampEligibleAt`, S4) y el barrido de lealtad la procesa aquí: decide, sella y cierra
 * (`stampProcessedAt`) en UNA transacción. Es una cola: no espera a nadie, y a quien coincide con ella (el «Completar» de esa
 * reserva, el cobro de esa misma clienta) lo hace esperar a lo más ~2 s (~3 s si además se pierde la conexión); normalmente, ms.
 *   - `lock_timeout` 1 s y `statement_timeout` 1 s: si algo dentro espera más (la cartilla nueva pide `KEY SHARE` del cliente),
 *     falla (55P03, o 57014 si vence primero el de la sentencia) y suelta la reserva; la llegada sigue marcada y la toma otra vuelta.
 *   - La tx entera con `timeout` de 1 s (código r2 #1): cuando vence, Prisma espera a que acabe la sentencia en curso antes del
 *     `ROLLBACK`, y esa sentencia dura a lo más 1 s más. Peor caso ≈ 1 s + 1 s = ~2 s con la reserva y el candado del cliente.
 *   - `idle_in_transaction_session_timeout` 1 s (código r3 #1): si se pierde la conexión y el `ROLLBACK` nunca llega, Postgres
 *     mismo corta la sesión al segundo de silencio y suelta los candados (~3 s en el peor caso).
 *   - La reserva con `FOR NO KEY UPDATE SKIP LOCKED` y por su GENERACIÓN (`stampGeneration`, código r3 #2): la suben los tres
 *     escritores de la llegada en la misma escritura que la marca, así que no depende del reloj. Si otra tx la tiene, ya se cerró,
 *     se deshizo (marca null) o se volvió a marcar (aunque el reloj repita el milisegundo), se salta sin escribir. La marca
 *     (`stampEligibleAt`) sólo ordena la fila. `NO KEY UPDATE` deja pasar la cuenta del check-in (su `Order` con llave
 *     foránea a la reserva pide `KEY SHARE`).
 *   - El candado del cliente con `pg_try_advisory_xact_lock`, la MISMA llave que `grantStamp`: si lo tiene otro (deshacer la
 *     llegada, una venta), se salta sin escribir. Como nunca espera, no se cruza con deshacer (cliente → reserva).
 * La config y el plan se leen ANTES de la tx con el cliente global: no dependen de la llegada ni del canje, y la generación
 * garantiza que se apliquen a la llegada que las leyó. Dentro de la tx se relee el `updatedAt` de la config (código r1 #3): si
 * cambió en medio (el DUEÑO apagó la tarjeta y un toque viejo volvió a marcar con la misma hora), se salta sin escribir.
 */
import { StampEventType } from '@prisma/client'
import logger from '../../config/logger'
import prisma from '../../utils/prismaClient'
import { setTimeout as dormir } from 'timers/promises'
import { retry, shouldRetryDbConnectionError } from '../../utils/retry'
import { type TxConReintento, withDeadlockRetry } from '../../utils/serializableRetry'
import { venueHasFeatureAccess } from '../access/basePlan.service'
import { conNegocio } from '../demo/candadoDemo'
import type { CheckInActor } from '../reservation/checkIn.service'
import {
  asentarSellosEnTx,
  efectosTrasSellar,
  esChoqueDelUnico,
  PRESUPUESTO_DEL_SELLO,
  quitarSellosEnTx,
  visitasDelDia,
} from './stampLedger.service'
import { encolarAvisoDeTarjetaEnTx } from './walletPassOutbox.service'
import { llegadaDaElSello, partesVivasDeLaLlegada, type LlegadaNoSella } from './llegadaDaElSello'

export type MotivoDeLlegada =
  | 'GRANTED'
  | 'SKIPPED'
  | 'ALREADY_STAMPED'
  | 'DAILY_LIMIT_REACHED'
  | 'NO_CUSTOMER'
  | 'STAMPS_DISABLED'
  | 'PROGRAM_INACTIVE'
  | 'NO_FEATURE'
  | LlegadaNoSella

/** El índice único del sello de una llegada: cada parte de una reserva se sella una vez (migración de la fase 3). */
const UNICO_SELLO_DE_LA_LLEGADA = 'StampEvent_venueId_reservationId_part_earn_unique'
const COLUMNAS_DEL_UNICO_DE_LA_LLEGADA = ['venueId', 'reservationId', 'part'] as const

type Fila = { customerId: string | null; checkedInAt: Date; checkInMethod: string | null; checkedInByStaffId: string | null }
type Resultado =
  | { motivo: Exclude<MotivoDeLlegada, 'GRANTED'> }
  | { motivo: 'GRANTED'; customerId: string; stampCardId: string; ultimaCardId: string; rewardIds: string[]; primeraVez: boolean }

export async function sellarLlegada(
  venueId: string,
  reservationId: string,
  generacion: number,
  now: Date,
): Promise<{ motivo: MotivoDeLlegada; stampCardId?: string; rewardIds?: string[] }> {
  const config = await prisma.loyaltyConfig.findUnique({ where: { venueId } })
  // hz:be99f328:D42: `active` es el interruptor de los PUNTOS; los sellos sólo los apaga `stampsEnabled`, como en la venta.
  const previo: 'PROGRAM_INACTIVE' | 'STAMPS_DISABLED' | 'NO_FEATURE' | null = !config
    ? 'PROGRAM_INACTIVE'
    : !config.stampsEnabled
      ? 'STAMPS_DISABLED'
      : !(await venueHasFeatureAccess(venueId, 'LOYALTY_PROGRAM'))
        ? 'NO_FEATURE'
        : null
  // Un tope de 0 es «sin tope», como en la venta: sólo con tope hace falta la zona del negocio.
  const tz =
    config && config.maxStampsPerDay > 0
      ? ((await prisma.venue.findUnique({ where: { id: venueId }, select: { timezone: true } }))?.timezone ?? 'America/Mexico_City')
      : null

  try {
    const r = await withDeadlockRetry(
      async (tx): Promise<Resultado> => {
        await tx.$executeRaw`SET LOCAL lock_timeout = '1s'`
        await tx.$executeRaw`SET LOCAL statement_timeout = '1s'`
        await tx.$executeRaw`SET LOCAL idle_in_transaction_session_timeout = '1s'`

        const [fila] = await tx.$queryRaw<Fila[]>`
          SELECT "customerId", "checkedInAt", "checkInMethod"::text AS "checkInMethod", "checkedInByStaffId"
            FROM "Reservation"
           WHERE id = ${reservationId} AND "venueId" = ${venueId}
             AND "stampGeneration" = ${generacion} AND "stampEligibleAt" IS NOT NULL AND "stampProcessedAt" IS NULL
           FOR NO KEY UPDATE SKIP LOCKED`
        if (!fila) return { motivo: 'SKIPPED' }
        // r1 #3: la config leída antes de la tx tiene que seguir siendo la de ahora; si cambió (o apareció o se borró), la vuelta
        // siguiente decide con la nueva.
        const configAhora = await tx.loyaltyConfig.findUnique({ where: { venueId }, select: { updatedAt: true } })
        if ((configAhora?.updatedAt.getTime() ?? null) !== (config?.updatedAt.getTime() ?? null)) return { motivo: 'SKIPPED' }

        // El cierre, en la MISMA tx que el sello: si el proceso muere antes, no queda ni sello ni cierre.
        const cerrarLaMarca = () =>
          tx.reservation.updateMany({ where: { id: reservationId, venueId, stampProcessedAt: null }, data: { stampProcessedAt: now } })
        const cerrar = async <M extends Exclude<MotivoDeLlegada, 'GRANTED' | 'SKIPPED'>>(motivo: M) => {
          await cerrarLaMarca()
          return { motivo }
        }
        if (previo) return cerrar(previo)
        if (!fila.customerId || !config) return cerrar('NO_CUSTOMER')
        const customerId = fila.customerId

        const [{ tomado }] = await tx.$queryRaw<Array<{ tomado: boolean }>>`
          SELECT pg_try_advisory_xact_lock(hashtext(${venueId}), hashtext(${customerId})) AS tomado`
        if (!tomado) return { motivo: 'SKIPPED' }

        if ((await partesVivasDeLaLlegada(tx, { venueId, reservationId })).length > 0) return cerrar('ALREADY_STAMPED')
        const decision = await llegadaDaElSello(tx, { venueId, reservationId, config })
        if (!decision.da) return cerrar(decision.motivo)
        if (tz) {
          const hoy = await visitasDelDia(tx, {
            venueId,
            customerId,
            tz,
            ref: fila.checkedInAt,
            hasta: config.maxStampsPerDay,
            sinReservaId: reservationId,
          })
          if (hoy >= config.maxStampsPerDay) return cerrar('DAILY_LIMIT_REACHED')
        }

        // Deshacer y volver a marcar deja asientos de la misma reserva: la nueva parte va después de la mayor (sin tope de lectura).
        const { _max } = await tx.stampEvent.aggregate({
          where: { venueId, reservationId, type: StampEventType.EARN },
          _max: { part: true },
        })
        const parteInicial = _max.part === null ? 0 : _max.part + 1
        const quien = fila.checkedInByStaffId
          ? await tx.staffVenue.findUnique({
              where: { staffId_venueId: { staffId: fila.checkedInByStaffId, venueId } },
              select: { id: true },
            })
          : null

        const { primera, ultimaCardId, rewardIds } = await asentarSellosEnTx(tx, {
          venueId,
          customerId,
          sellos: 1,
          asiento: { reservationId },
          parteInicial,
          soldAt: fila.checkedInAt,
          config,
          createdById: quien?.id,
          reason: ['Llegada con paquete', fila.checkInMethod].filter(Boolean).join(' · '),
        })
        await encolarAvisoDeTarjetaEnTx(tx, { venueId, customerId, motivo: 'SELLO' })
        await cerrarLaMarca()
        return { motivo: 'GRANTED', customerId, stampCardId: primera.cardId, ultimaCardId, rewardIds, primeraVez: parteInicial === 0 }
      },
      // 1 s y no los 15 del presupuesto (código r2 #1): con la sentencia en curso al vencer (1 s más), «Completar» y el cobro de
      // esa clienta esperan a lo más ~2 s; si se pierde la conexión, el tope de inactividad suelta 1 s después (código r3 #1).
      { etiqueta: 'sellarLlegada', ...PRESUPUESTO_DEL_SELLO, timeout: 1_000 },
    )

    if (r.motivo !== 'GRANTED') return { motivo: r.motivo }
    // Volver a marcar la llegada no repite el correo del primer sello (r2 #12).
    efectosTrasSellar(venueId, r.customerId, r.ultimaCardId, { correo: r.primeraVez })
    return { motivo: 'GRANTED', stampCardId: r.stampCardId, rewardIds: r.rewardIds }
  } catch (error: unknown) {
    // Otra tx selló esta parte (sólo cabe si la reserva cambió de cliente a media carrera): no se cierra aquí, la próxima vuelta
    // ve la parte viva y cierra con ALREADY_STAMPED.
    if (esChoqueDelUnico(error, UNICO_SELLO_DE_LA_LLEGADA, COLUMNAS_DEL_UNICO_DE_LA_LLEGADA)) return { motivo: 'ALREADY_STAMPED' }
    throw error
  }
}

/**
 * Deshacer la llegada quita su sello (S5), dentro de la transacción de `undoCheckInConSello`, que ya tomó el candado del cliente de
 * la reserva y la fila de la reserva. Con la regla de niveles de la devolución (`quitarSellosEnTx`) y su freno: si la cartilla de la
 * que de verdad sale el sello tiene su premio canjeado en una cuenta sin cobrar, lanza «Quita el premio de la cuenta antes de
 * deshacer la llegada.» y la transacción entera se deshace (la llegada sigue marcada). `null` = no había sello vivo.
 */
export async function revertirSelloDeLlegadaEnTx(
  tx: TxConReintento,
  a: { venueId: string; reservationId: string; actor: CheckInActor },
): Promise<{ quitados: number; stampCardId: string } | null> {
  const { venueId, reservationId } = a
  const vivas = await partesVivasDeLaLlegada(tx, { venueId, reservationId })
  if (vivas.length === 0) return null
  const quien =
    a.actor.type === 'HUMAN'
      ? await tx.staffVenue.findUnique({ where: { staffId_venueId: { staffId: a.actor.staffId, venueId } }, select: { id: true } })
      : null

  let quitados = 0
  for (const viva of vivas) {
    const card = await tx.stampCard.findUnique({ where: { id: viva.stampCardId }, select: { customerId: true } })
    if (!card) continue
    // La cartilla puede ser de otro cliente (la reserva se ligó a otro después): su candado también. Si es el mismo, ya es nuestro.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${venueId}), hashtext(${card.customerId}))`
    const n = await quitarSellosEnTx(tx, {
      venueId,
      customerId: card.customerId,
      cartillaOriginalId: viva.stampCardId,
      cantidad: 1,
      asiento: { reservationId },
      parteInicial: viva.part,
      createdById: quien?.id,
      frenarPremioEnCuentaSinCobrar: true,
    })
    if (!n) continue
    quitados += n
    await encolarAvisoDeTarjetaEnTx(tx, { venueId, customerId: card.customerId, motivo: 'SELLO_REVERTIDO' })
  }
  return { quitados, stampCardId: vivas[0].stampCardId }
}

const TANDA_DE_LLEGADAS = 100
/** La vuelta deja de tomar llegadas a los 60 s; lo que falte queda para la siguiente. */
export const TOPE_DE_TIEMPO_MS = 60_000
/** Una vuelta «en curso» que arrancó hace más de esto se da por colgada (código r2 #3): una lectura sin tope no para la fila. */
export const VUELTA_VENCIDA_MS = 5 * 60_000
/**
 * El tope de cada intento, de la escritura que aparta una falla y de cada lectura de la tanda. Si vence, la vuelta termina ahí sin
 * escribir nada (código r4 #2): la promesa abandonada puede seguir ocupando su conexión, y una vuelta deja a lo más una.
 */
export const TOPE_POR_LLEGADA_MS = 15_000
/** Una llegada que falla se aparta este rato (código r4 #1): así varias fallas lentas no se turnan delante de una sana. */
export const ESPERA_TRAS_FALLA_MS = 10 * 60_000
class TopeVencido extends Error {}
const conTope = <T>(p: Promise<T>, esperar: (ms: number) => Promise<unknown>): Promise<T> =>
  Promise.race([
    p,
    esperar(TOPE_POR_LLEGADA_MS).then(() => {
      throw new TopeVencido(`sin respuesta en ${TOPE_POR_LLEGADA_MS} ms`)
    }),
  ])
/**
 * Una vuelta a la vez por proceso; aparte de la bandera `running` de las ventas (r6 #4). Guarda cuándo arrancó, y el objeto es el
 * token de su vuelta: la que termina sólo borra SU bandera, no la de una que arrancó después.
 */
let enCurso: { desde: number } | null = null
type Punto = { stampEligibleAt: Date; id: string }
/**
 * Dónde sigue la próxima vuelta (r1 #1): la llegada que la vuelta dueña está intentando, guardada ANTES de cada intento (código r3
 * #3), así que una vuelta nueva, abierta tras dar por colgada la anterior, empieza después de la colgada. `null` si la vuelta
 * anterior acabó la fila.
 */
let reanudarEn: Punto | null = null

/**
 * El barrido de llegadas como cola (S7, r6/r7): recorre la fila por tandas de 100, la más vieja primero, hasta que no quede
 * o pasen 60 s. Cada llegada se decide, se sella y se cierra en su propia tx (`sellarLlegada`, que nunca espera un candado).
 * Lo lanza el trabajo de lealtad sin esperarlo.
 *
 * Una que falla avisa y se aparta 10 min (`ESPERA_TRAS_FALLA_MS`, código r4 #1): su marca pasa al futuro, con su generación en el
 * `where`, y la lectura sólo toma las que ya tocan. Se reintenta cuando le toca, sin rendirse.
 *
 * El cursor son los VALORES leídos de la última llegada de la tanda (`stampEligibleAt`, `id`), no el `cursor` de Prisma: ése
 * vuelve a leer la fila, y si su falla la acaba de apartar (o se deshizo), la tanda siguiente saltaría a las de atrás.
 *
 * Si la vuelta se corta, la llegada que se intentaba queda en `reanudarEn` (se guarda ANTES de cada intento) y la vuelta siguiente
 * empieza DESPUÉS de ella; al acabarse la fila da la vuelta desde el principio (el `Set` evita repetir). Se corta por los 60 s o
 * cuando un intento, la escritura que aparta una falla o la lectura de la tanda pasan de `TOPE_POR_LLEGADA_MS` (código r4 #2):
 * entonces no escribe nada más, así que una vuelta deja atrás a lo más una consulta abandonada. Apartar va en su propia tx corta,
 * con sus topes de 1 s.
 *
 * Código r2 #3: si la vuelta anterior lleva más de 5 min «en curso», avisa y arranca otra. Es seguro: `SKIP LOCKED`, el candado
 * del cliente sin espera y el índice único impiden sellar dos veces.
 */
export async function barrerLlegadasConSello(
  opciones: { sellar?: typeof sellarLlegada; reloj?: () => number; esperar?: (ms: number) => Promise<unknown> } = {},
): Promise<{ revisadas: number; procesadas: number; fallidas: number; saltadas: number }> {
  const cuenta = { revisadas: 0, procesadas: 0, fallidas: 0, saltadas: 0 }
  const reloj = opciones.reloj ?? Date.now
  const inicio = reloj()
  if (enCurso) {
    if (inicio - enCurso.desde < VUELTA_VENCIDA_MS) return cuenta
    logger.error('Barrido de llegadas: la vuelta anterior no terminó', {
      desde: new Date(enCurso.desde).toISOString(),
      minutos: Math.floor((inicio - enCurso.desde) / 60_000),
    })
  }
  const propia = { desde: inicio }
  enCurso = propia
  try {
    const sellar = opciones.sellar ?? sellarLlegada
    // Sin `ref`: un tope pendiente no detiene la salida del proceso.
    const esperar = opciones.esperar ?? ((ms: number) => dormir(ms, undefined, { ref: false }))
    const vencio = () => reloj() - inicio >= TOPE_DE_TIEMPO_MS
    const intentadas = new Set<string>()
    let ultima: Punto | null = reanudarEn
    let dioLaVuelta = !reanudarEn
    let cortada = false
    for (;;) {
      if (vencio()) {
        cortada = true
        break
      }
      const desde: Punto | null = ultima
      const tanda = await conTope(
        retry(
          () =>
            prisma.reservation.findMany({
              where: {
                stampEligibleAt: { not: null, lte: new Date(reloj()) }, // las apartadas esperan su turno (código r4 #1)
                stampProcessedAt: null,
                ...(desde && {
                  OR: [
                    { stampEligibleAt: { gt: desde.stampEligibleAt } },
                    { stampEligibleAt: desde.stampEligibleAt, id: { gt: desde.id } },
                  ],
                }),
              },
              select: { id: true, venueId: true, stampEligibleAt: true, stampGeneration: true },
              orderBy: [{ stampEligibleAt: 'asc' }, { id: 'asc' }],
              take: TANDA_DE_LLEGADAS,
            }),
          { retries: 2, initialDelay: 1500, shouldRetry: shouldRetryDbConnectionError, context: 'sellos-de-llegada.find' },
        ),
        esperar,
      ).catch((e: unknown) => {
        if (!(e instanceof TopeVencido)) throw e
        logger.error('Barrido de llegadas: la lectura de la fila no contestó', { ms: TOPE_POR_LLEGADA_MS })
        return null
      })
      if (!tanda) {
        cortada = true // la siguiente sigue desde `reanudarEn`
        break
      }
      for (const fila of tanda) {
        if (vencio()) {
          cortada = true
          break
        }
        if (intentadas.has(fila.id)) continue
        intentadas.add(fila.id)
        cuenta.revisadas += 1
        if (!fila.stampEligibleAt) {
          cuenta.saltadas += 1
          continue
        }
        // Código r3 #3: el punto se guarda ANTES de intentar; si este intento se cuelga, una vuelta nueva empieza después de él.
        if (enCurso === propia) reanudarEn = { stampEligibleAt: fila.stampEligibleAt, id: fila.id }
        // La generación leída (código r3 #2): la tx y la escritura de la falla exigen la misma.
        const generacion = fila.stampGeneration
        let colgada = false
        // Todo dentro de su negocio, también los avisos y la escritura que aparta la falla (código r2 #6).
        const motivo = await conNegocio(fila.venueId, async (): Promise<MotivoDeLlegada | null> => {
          try {
            return (await conTope(sellar(fila.venueId, fila.id, generacion, new Date()), esperar)).motivo
          } catch (error) {
            if (error instanceof TopeVencido) {
              // Código r4 #2: el intento sigue vivo con su conexión; no se escribe nada y la vuelta termina aquí.
              logger.error('Sello de llegada sin respuesta: la vuelta termina aquí', {
                reservationId: fila.id,
                venueId: fila.venueId,
                ms: TOPE_POR_LLEGADA_MS,
              })
              colgada = true
              return null
            }
            logger.error('Sello de llegada falló', { reservationId: fila.id, venueId: fila.venueId, error })
            await conTope(
              prisma.$transaction(
                async tx => {
                  await tx.$executeRaw`SET LOCAL lock_timeout = '1s'`
                  await tx.$executeRaw`SET LOCAL statement_timeout = '1s'`
                  await tx.$executeRaw`SET LOCAL idle_in_transaction_session_timeout = '1s'`
                  // Con la marca puesta: deshecha (marca null, misma generación) no se resucita.
                  return tx.reservation.updateMany({
                    where: {
                      id: fila.id,
                      venueId: fila.venueId,
                      stampProcessedAt: null,
                      stampEligibleAt: { not: null },
                      stampGeneration: generacion,
                    },
                    data: { stampEligibleAt: new Date(reloj() + ESPERA_TRAS_FALLA_MS) },
                  })
                },
                { maxWait: 2_000, timeout: 3_000 },
              ),
              esperar,
            ).catch(e => {
              colgada = e instanceof TopeVencido
              logger.error('Sello de llegada: no se pudo apartar', { reservationId: fila.id, venueId: fila.venueId, error: e })
            })
            return null
          }
        })
        if (motivo === null) cuenta.fallidas += 1
        else if (motivo === 'SKIPPED') cuenta.saltadas += 1
        else cuenta.procesadas += 1
        if (colgada) {
          cortada = true // la siguiente sigue después de ésta (`reanudarEn`)
          break
        }
      }
      if (cortada) break
      const fin = tanda[tanda.length - 1]
      if (tanda.length < TANDA_DE_LLEGADAS || !fin?.stampEligibleAt) {
        if (dioLaVuelta) break
        dioLaVuelta = true // se acabó la fila después del corte anterior: sigue desde el principio
        ultima = null
        continue
      }
      ultima = { stampEligibleAt: fin.stampEligibleAt, id: fin.id }
    }
    if (enCurso === propia && !cortada) reanudarEn = null
    return cuenta
  } finally {
    if (enCurso === propia) enCurso = null
  }
}
