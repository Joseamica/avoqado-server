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
 * La config y la zona se leen DENTRO de la tx, bajo esos topes (dirección A): si la tabla está tomada, la tx falla en ~1 s. El
 * plan se pide antes (ver `sellarLlegada`) y la generación garantiza que se aplique a la llegada que lo leyó.
 */
import { StampEventType } from '@prisma/client'
import logger from '../../config/logger'
import prisma from '../../utils/prismaClient'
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
import { candadoDeFichaEnTx } from '@/services/customer/fichaVigente'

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
  // El plan se pide ANTES de la tx, con el cliente global: `venueHasFeatureAccess` (basePlan.service, que otra conversación está
  // cambiando) no recibe `tx`. Se espera, así que no queda consulta abandonada; es la única lectura de este intento sin los topes
  // de 1 s. La generación garantiza que se aplique a la llegada que lo leyó.
  const conPrograma = await venueHasFeatureAccess(venueId, 'LOYALTY_PROGRAM')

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
        // La config, con la reserva ya tomada y bajo los topes de 1 s: el mismo intento decide con la vigente.
        const config = await tx.loyaltyConfig.findUnique({ where: { venueId } })

        // El cierre, en la MISMA tx que el sello: si el proceso muere antes, no queda ni sello ni cierre.
        const cerrarLaMarca = () =>
          tx.reservation.updateMany({ where: { id: reservationId, venueId, stampProcessedAt: null }, data: { stampProcessedAt: now } })
        const cerrar = async <M extends Exclude<MotivoDeLlegada, 'GRANTED' | 'SKIPPED'>>(motivo: M) => {
          await cerrarLaMarca()
          return { motivo }
        }
        if (!config) return cerrar('PROGRAM_INACTIVE')
        // hz:be99f328:D42: `active` es el interruptor de los PUNTOS; los sellos sólo los apaga `stampsEnabled`, como en la venta.
        if (!config.stampsEnabled) return cerrar('STAMPS_DISABLED')
        if (!conPrograma) return cerrar('NO_FEATURE')
        if (!fila.customerId) return cerrar('NO_CUSTOMER')
        const customerId = fila.customerId

        const [{ tomado }] = await tx.$queryRaw<Array<{ tomado: boolean }>>`
          SELECT pg_try_advisory_xact_lock(hashtext(${venueId}), hashtext(${customerId})) AS tomado`
        if (!tomado) return { motivo: 'SKIPPED' }

        if ((await partesVivasDeLaLlegada(tx, { venueId, reservationId })).length > 0) return cerrar('ALREADY_STAMPED')
        const decision = await llegadaDaElSello(tx, { venueId, reservationId, config })
        if (!decision.da) return cerrar(decision.motivo)
        // Un tope de 0 es «sin tope», como en la venta: sólo con tope hace falta la zona del negocio.
        if (config.maxStampsPerDay > 0) {
          const tz = (await tx.venue.findUnique({ where: { id: venueId }, select: { timezone: true } }))?.timezone ?? 'America/Mexico_City'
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
    // Volver a marcar la llegada no repite el correo del primer sello (r2 #12). Se ESPERAN (código r6): el barrido va de una en una,
    // así que deja a lo más un aviso en curso; ninguno lanza.
    await efectosTrasSellar(venueId, r.customerId, r.ultimaCardId, { correo: r.primeraVez })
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
    const { id: cliente } = await candadoDeFichaEnTx(tx, venueId, card.customerId)
    const n = await quitarSellosEnTx(tx, {
      venueId,
      customerId: cliente,
      cartillaOriginalId: viva.stampCardId,
      cantidad: 1,
      asiento: { reservationId },
      parteInicial: viva.part,
      createdById: quien?.id,
      frenarPremioEnCuentaSinCobrar: true,
    })
    if (!n) continue
    quitados += n
    await encolarAvisoDeTarjetaEnTx(tx, { venueId, customerId: cliente, motivo: 'SELLO_REVERTIDO' })
  }
  return { quitados, stampCardId: vivas[0].stampCardId }
}

const TANDA_DE_LLEGADAS = 100
/** Una llegada que falla se aparta este rato (código r4 #1): así varias fallas lentas no se turnan delante de una sana. */
export const ESPERA_TRAS_FALLA_MS = 10 * 60_000
/** Una vuelta a la vez por proceso; aparte de la bandera `running` de las ventas (r6 #4). */
let enCurso = false
type Punto = { stampEligibleAt: Date; id: string }

type Candidata = { id: string; venueId: string; stampEligibleAt: Date | null; stampGeneration: number }

/**
 * Una tanda de las llegadas que ya tocan, después del punto. En una tx corta de arreglo con `statement_timeout` de 5 s (de arreglo
 * y no de función: la tx de función es la del sello, la que espían las pruebas de candados), y reintenta errores de conexión.
 */
async function leerTanda(ahora: Date, punto: Punto | null): Promise<Candidata[]> {
  const [, tanda] = await retry(
    () =>
      prisma.$transaction([
        prisma.$executeRaw`SET LOCAL statement_timeout = '5s'`,
        prisma.reservation.findMany({
          where: {
            stampEligibleAt: { not: null, lte: ahora }, // las apartadas esperan su turno (código r4 #1)
            stampProcessedAt: null,
            ...(punto && {
              OR: [{ stampEligibleAt: { gt: punto.stampEligibleAt } }, { stampEligibleAt: punto.stampEligibleAt, id: { gt: punto.id } }],
            }),
          },
          select: { id: true, venueId: true, stampEligibleAt: true, stampGeneration: true },
          orderBy: [{ stampEligibleAt: 'asc' }, { id: 'asc' }],
          take: TANDA_DE_LLEGADAS,
        }),
      ]),
    { retries: 2, initialDelay: 1500, shouldRetry: shouldRetryDbConnectionError, context: 'sellos-de-llegada.find' },
  )
  return tanda
}

/**
 * El barrido de llegadas como cola (S7; dirección A tras código r5). Fija su hora al arrancar e intenta TODAS las llegadas que ya
 * tocan (`stampEligibleAt <= ahora`), por tandas de 100, la más vieja primero. Cada una se decide, se sella y se cierra en su
 * propia tx (`sellarLlegada`, que nunca espera un candado y lleva sus topes de 1 s). Lo lanza el trabajo de lealtad sin esperarlo.
 *
 * - Cada intento se ESPERA: nunca queda una consulta abandonada. Lo acota Postgres (la tx del sello, ~2 s; ~3 s si se pierde la
 *   conexión), salvo la lectura del plan.
 * - Una que falla avisa y se aparta 10 min (`ESPERA_TRAS_FALLA_MS`, código r4 #1): su marca pasa al futuro, con su generación en el
 *   `where`, en su propia tx corta con topes de 1 s. Si esa escritura falla, se registra y se sigue con la siguiente.
 * - El punto de la tanda son los VALORES leídos de la última llegada (`stampEligibleAt`, `id`), no el `cursor` de Prisma (que
 *   vuelve a leer la fila, y la acaba de apartar o deshacer), y vive sólo en esta vuelta. Como la hora está fija, lo que se aparta o
 *   llega durante la vuelta queda para la siguiente: nadie se intenta dos veces en una vuelta.
 * - La lectura de la tanda va en una tx corta con `statement_timeout` de 5 s, y reintenta errores de conexión (`cron-jobs.md`).
 * - Una vuelta a la vez: si sigue la anterior, la llamada regresa sin leer nada.
 */
export async function barrerLlegadasConSello(
  opciones: { sellar?: typeof sellarLlegada; reloj?: () => number } = {},
): Promise<{ revisadas: number; procesadas: number; fallidas: number; saltadas: number }> {
  const cuenta = { revisadas: 0, procesadas: 0, fallidas: 0, saltadas: 0 }
  if (enCurso) return cuenta
  enCurso = true
  try {
    const sellar = opciones.sellar ?? sellarLlegada
    const reloj = opciones.reloj ?? Date.now
    const ahora = new Date(reloj())
    let desde: Punto | null = null
    for (;;) {
      const tanda = await leerTanda(ahora, desde)
      for (const fila of tanda) {
        cuenta.revisadas += 1
        // La generación leída (código r3 #2): la tx y la escritura de la falla exigen la misma.
        const generacion = fila.stampGeneration
        // Todo dentro de su negocio, también los avisos y la escritura que aparta la falla (código r2 #6).
        const motivo = await conNegocio(fila.venueId, async (): Promise<MotivoDeLlegada | null> => {
          try {
            return (await sellar(fila.venueId, fila.id, generacion, new Date())).motivo
          } catch (error) {
            logger.error('Sello de llegada falló', { reservationId: fila.id, venueId: fila.venueId, error })
            await prisma
              .$transaction(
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
              )
              .catch(e => logger.error('Sello de llegada: no se pudo apartar', { reservationId: fila.id, venueId: fila.venueId, error: e }))
            return null
          }
        })
        if (motivo === null) cuenta.fallidas += 1
        else if (motivo === 'SKIPPED') cuenta.saltadas += 1
        else cuenta.procesadas += 1
      }
      const fin = tanda[tanda.length - 1]
      if (tanda.length < TANDA_DE_LLEGADAS || !fin?.stampEligibleAt) break
      desde = { stampEligibleAt: fin.stampEligibleAt, id: fin.id }
    }
    return cuenta
  } finally {
    enCurso = false
  }
}
