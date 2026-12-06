/**
 * Tarjeta de sellos, fase 3 (hz:ca384958:D4): el sello de la LLEGADA a una clase o cita pagada con paquete.
 *
 * Toda llegada deja su marca en la reserva (`stampEligibleAt`, S4) y el barrido de lealtad la procesa aquí: decide, sella y cierra
 * (`stampProcessedAt`) en UNA transacción. Es una cola: nunca hace esperar a nadie ni espera a nadie.
 *   - `lock_timeout` 1 s y `statement_timeout` 5 s: si algo dentro espera más (la cartilla nueva pide `KEY SHARE` del cliente),
 *     falla con 55P03 y suelta la reserva; la llegada sigue marcada y la toma otra vuelta.
 *   - La reserva con `FOR NO KEY UPDATE SKIP LOCKED` y por su GENERACIÓN (`checkedInAt`): si otra tx la tiene, ya se cerró, se
 *     deshizo o se volvió a marcar, se salta sin escribir. `NO KEY UPDATE` deja pasar la cuenta del check-in (su `Order` con llave
 *     foránea a la reserva pide `KEY SHARE`).
 *   - El candado del cliente con `pg_try_advisory_xact_lock`, la MISMA llave que `grantStamp`: si lo tiene otro (deshacer la
 *     llegada, una venta), se salta sin escribir. Como nunca espera, no se cruza con deshacer (cliente → reserva).
 * La config y el plan se leen ANTES de la tx con el cliente global: no dependen de la llegada ni del canje, y la generación
 * garantiza que se apliquen a la llegada que las leyó.
 */
import { StampEventType } from '@prisma/client'
import prisma from '../../utils/prismaClient'
import { withDeadlockRetry } from '../../utils/serializableRetry'
import { utcTs } from '../../utils/sqlDates'
import { venueHasFeatureAccess } from '../access/basePlan.service'
import { asentarSellosEnTx, efectosTrasSellar, esChoqueDelUnico, PRESUPUESTO_DEL_SELLO, visitasDelDia } from './stampLedger.service'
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
  generacion: Date,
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
        await tx.$executeRaw`SET LOCAL statement_timeout = '5s'`

        const [fila] = await tx.$queryRaw<Fila[]>`
          SELECT "customerId", "checkedInAt", "checkInMethod"::text AS "checkInMethod", "checkedInByStaffId"
            FROM "Reservation"
           WHERE id = ${reservationId} AND "venueId" = ${venueId}
             AND "stampEligibleAt" IS NOT NULL AND "stampProcessedAt" IS NULL
             AND "checkedInAt" = ${utcTs(generacion)}
           FOR NO KEY UPDATE SKIP LOCKED`
        if (!fila) return { motivo: 'SKIPPED' }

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
      { etiqueta: 'sellarLlegada', ...PRESUPUESTO_DEL_SELLO },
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
