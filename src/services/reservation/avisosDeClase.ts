/**
 * hz:6ecaa6e1:D2 — avisos a la clienta cuando el ESTUDIO mueve o cancela su clase.
 *
 * Se llaman DESPUÉS de guardar (el cambio ya está hecho) y sin esperarlos: un correo o un WhatsApp que falla no deshace ni
 * demora el guardado de RECEPCIÓN, y uno que falla no detiene a los demás. Releen la reserva justo antes de CADA envío: si mientras
 * tanto se canceló o la clase se volvió a mover (otra marca), ese aviso ya no es el vigente y no sale (Codex r1 #2).
 * Son de mejor esfuerzo, como el resto de los avisos de reservas: no hay reintento si el proceso muere a medio envío (Codex r1 #1,
 * muy raro); la clienta conserva su liga con la hora vigente. Salen UNO POR UNO (Resend limita los envíos por segundo de toda la
 * cuenta; Codex r4 #3) y ninguno se espera más de `ESPERA_POR_ENVIO_MS`: uno que no contesta no frena a los demás (Codex r3 #4).
 * La socia de un pase (TotalPass, Wellhub) no los recibe: el cambio se lo comunica su app (Codex r1 #3).
 */
import type { Reservation } from '@prisma/client'
import { formatInTimeZone } from 'date-fns-tz'
import { es as esLocale } from 'date-fns/locale'
import prisma from '../../utils/prismaClient'
import { devolucionUsable } from './devolucionUsable'
import { productIdsDeLaReserva } from './loYaPagadoDeLaReserva'
import { enPesos, palabraDelDeposito } from './preguntaDelAnticipo'
import { COMO_LO_DEJO } from './reservationPrepaymentPredicates'
import logger from '../../config/logger'
import emailService from '../email.service'
import { sendReservationCancelledWhatsApp, sendReservationRescheduleWhatsApp } from '../whatsapp.service'
import { getReservationSettings } from '../dashboard/reservationSettings.service'
import { politicasConQueReservaron } from './politicaConQueReservo'

const SELECT_DEL_AVISO = {
  id: true,
  status: true,
  createdAt: true,
  politicaDesde: true,
  startsAt: true,
  confirmationCode: true,
  cancelSecret: true,
  guestName: true,
  guestEmail: true,
  guestPhone: true,
  customer: { select: { email: true, phone: true } },
  product: { select: { name: true } },
  aggregatorBooking: { select: { id: true } },
  // Qué pasó con lo que pagó en línea (hz:0e9fdf20:D4).
  cancelledAt: true,
  classSessionId: true,
  productId: true,
  productIds: true,
  depositStatus: true,
  depositAmount: true,
  depositPaidAt: true,
  depositSettledAt: true,
  depositRequestedAt: true,
  depositPaidWith: true,
  refundStatus: true,
} as const

const ESPERA_POR_ENVIO_MS = 15_000
/** Resend limita los correos por segundo de TODA la cuenta: estos avisos salen a lo más uno cada 200 ms (Codex r5 #5). */
const ENTRE_CORREOS_MS = 200
let siguienteCorreo = 0

/** Aparta el turno del siguiente correo (de cualquier clase del proceso) y espera a que llegue. */
async function turnoDeCorreo(): Promise<void> {
  const ahora = Date.now()
  const mio = Math.max(ahora, siguienteCorreo)
  siguienteCorreo = mio + ENTRE_CORREOS_MS
  if (mio > ahora) await new Promise(resolve => setTimeout(resolve, mio - ahora))
}

/** Sólo para pruebas: vacía la fila de correos (un reloj falso de otra prueba la dejaría en el futuro). */
export function reiniciarFilaDeCorreos(): void {
  siguienteCorreo = 0
}

/** Espera el envío hasta `ESPERA_POR_ENVIO_MS`; si no contesta, sigue sin él (el envío sigue solo). Un error sí se propaga. */
export async function sinColgarse<T>(envio: Promise<T>, que: string): Promise<T | 'SIN_RESPUESTA'> {
  let reloj: NodeJS.Timeout | undefined
  const limite = new Promise<'SIN_RESPUESTA'>(resolve => {
    reloj = setTimeout(() => resolve('SIN_RESPUESTA'), ESPERA_POR_ENVIO_MS)
  })
  try {
    const r = await Promise.race([envio, limite])
    if (r === 'SIN_RESPUESTA') logger.warn(`${que} no contestó en ${ESPERA_POR_ENVIO_MS / 1000} s; sigo con las demás`)
    return r
  } finally {
    clearTimeout(reloj)
  }
}

async function leer(venueId: string, reservationIds: string[]) {
  const [venue, reservas] = await Promise.all([
    prisma.venue.findUnique({ where: { id: venueId }, select: { name: true, slug: true, timezone: true } }),
    // Tope = las reservas de UNA clase (su cupo), que llegan como lista.
    prisma.reservation.findMany({ where: { venueId, id: { in: reservationIds } }, select: SELECT_DEL_AVISO, take: reservationIds.length }),
  ])
  return { venue, reservas: reservas.filter(r => !r.aggregatorBooking) }
}

/**
 * ¿Este aviso de clase movida sigue siendo el vigente? Se pregunta justo antes de cada envío. Si no se puede leer, ese envío se
 * salta y el ciclo sigue con las demás (Codex r2 #4): nunca corta los avisos de toda la clase.
 */
async function sigueVigente(venueId: string, id: string, marca: Date): Promise<boolean> {
  try {
    const r = await prisma.reservation.findFirst({ where: { id, venueId }, select: { status: true, classTimeChangedAt: true } })
    return r?.status === 'CONFIRMED' && r.classTimeChangedAt?.getTime() === marca.getTime()
  } catch (err) {
    logger.warn(`[CLASE MOVIDA] No se pudo releer la reserva ${id}; se salta su aviso: ${(err as Error).message}`)
    return false
  }
}

/** Qué le decimos que puede hacer: sólo lo que el negocio deja hacer en línea (Codex r1 #7). */
function queSePuedeHacer(c: { allowCustomerCancel: boolean; allowCustomerReschedule: boolean }, venueName: string) {
  if (c.allowCustomerCancel && c.allowCustomerReschedule)
    return { correo: 'cancela o cambia tu reservación desde tu liga', whats: 'cancela o cambia aquí' }
  if (c.allowCustomerCancel) return { correo: 'cancela tu reservación desde tu liga', whats: 'cancela aquí' }
  if (c.allowCustomerReschedule) return { correo: 'cambia tu reservación desde tu liga', whats: 'cambia aquí' }
  return { correo: `comunícate con ${venueName}`, whats: `comunícate con ${venueName}. Tu reservación` }
}

export const ligaDeLaReserva = (slug: string, cancelSecret: string) =>
  `${process.env.BOOKING_PUBLIC_URL || 'https://book.avoqado.io'}/${slug}?manage=${encodeURIComponent(cancelSecret)}`

/**
 * El estudio movió la clase de `antes` a `nueva` (la edición que puso `marca` en sus reservas): aviso de cambio a cada reserva
 * confirmada que se movió con ella.
 */
export async function avisarClaseMovida(args: {
  venueId: string
  reservationIds: string[]
  antes: Date
  nueva: Date
  marca: Date
}): Promise<void> {
  const { venueId, reservationIds, antes, nueva, marca } = args
  if (reservationIds.length === 0) return
  try {
    const [{ venue, reservas }, ajustes] = await Promise.all([leer(venueId, reservationIds), getReservationSettings(venueId)])
    if (!venue) return
    const suPolitica = await politicasConQueReservaron(ajustes.cancellation, venueId) // hz:2790c379:D2
    const tz = venue.timezone || 'America/Mexico_City'
    const largo = (d: Date) => formatInTimeZone(d, tz, "EEEE d 'de' MMMM 'de' yyyy, HH:mm", { locale: esLocale })
    const corto = (d: Date) => formatInTimeZone(d, tz, "EEE d 'de' MMM, HH:mm", { locale: esLocale })
    const fecha = formatInTimeZone(nueva, tz, "EEEE d 'de' MMMM", { locale: esLocale })
    // La PENDIENTE no recibe nada, como al reservar. La que ya tiene otra hora la dejó atrás otro movimiento: el vigente es ese.
    const aAvisar = reservas.filter(r => r.status === 'CONFIRMED' && r.startsAt.getTime() === nueva.getTime())
    const datos = (r: (typeof reservas)[number]) => ({
      clase: r.product?.name ?? 'Clase',
      manageUrl: ligaDeLaReserva(venue.slug, r.cancelSecret),
      customerName: r.guestName ?? 'Cliente',
    })
    // Codex r5 #3: un aviso que llegaría ya empezada la clase invitaría a algo que la liga ya no deja hacer: ése ya no sale.
    const aTiempo = () => Date.now() < nueva.getTime()
    const correoA = async (r: (typeof reservas)[number]) => {
      const email = r.customer?.email || r.guestEmail
      if (!email) return
      await turnoDeCorreo()
      if (!aTiempo() || !(await sigueVigente(venueId, r.id, marca))) return
      const { clase, manageUrl, customerName } = datos(r)
      try {
        const enviado = await sinColgarse(
          emailService.sendReservationRescheduledEmail(email, {
            customerName,
            venueName: venue.name,
            serviceName: clase,
            oldDateTime: largo(antes),
            newDateTime: largo(nueva),
            confirmationCode: r.confirmationCode,
            manageUrl,
            customMessage: `${venue.name} cambió la hora de tu clase. Si ya no puedes asistir, ${queSePuedeHacer(suPolitica(r), venue.name).correo}.`,
          }),
          `[CLASE MOVIDA] El correo de ${r.confirmationCode}`,
        )
        if (enviado === false) logger.warn(`[CLASE MOVIDA] El correo de ${r.confirmationCode} no salió`)
      } catch (err) {
        logger.warn(`[CLASE MOVIDA] Falló el correo de ${r.confirmationCode}: ${(err as Error).message}`)
      }
    }
    const whatsA = async (r: (typeof reservas)[number]) => {
      // Codex r6 #3: primero la ficha (si cambió su número en «Mi cuenta», ése vale), como los demás avisos de cambio de hora.
      const phone = r.customer?.phone || r.guestPhone
      if (!phone || !aTiempo() || !(await sigueVigente(venueId, r.id, marca))) return
      const { clase, manageUrl, customerName } = datos(r)
      try {
        // Plantilla aprobada `reservation_reschedule` ({{5}} texto libre), la misma del cambio de clase.
        await sinColgarse(
          sendReservationRescheduleWhatsApp(phone, {
            customerName,
            venueName: venue.name,
            date: fecha.charAt(0).toUpperCase() + fecha.slice(1),
            time: formatInTimeZone(nueva, tz, 'HH:mm'),
            message: `Antes: ${clase} ${corto(antes)}. Si ya no puedes, ${queSePuedeHacer(suPolitica(r), venue.name).whats}: ${manageUrl}`,
          }),
          `[CLASE MOVIDA] El WhatsApp de ${r.confirmationCode}`,
        )
      } catch (err) {
        logger.warn(`[CLASE MOVIDA] Falló el WhatsApp de ${r.confirmationCode}: ${(err as Error).message}`)
      }
    }
    // Correos y WhatsApp van en dos filas aparte (proveedores distintos): un WhatsApp lento no retrasa los correos, ni al revés.
    // Cada fila va de uno en uno, por los límites de cada proveedor (Codex r4 #3, r5 #5).
    await Promise.all([
      (async () => {
        for (const r of aAvisar) await correoA(r)
      })(),
      (async () => {
        for (const r of aAvisar) await whatsA(r)
      })(),
    ])
  } catch (err) {
    logger.error(`❌ [CLASE MOVIDA] No se pudieron mandar los avisos (venue ${venueId})`, err)
  }
}

/** Con cuántas horas cancelaba a tiempo cada una (hz:2790c379:D2). Si no se puede leer, el aviso sale sin ese motivo. */
const horasParaCancelar = (venueId: string) =>
  getReservationSettings(venueId)
    .then(s => politicasConQueReservaron(s.cancellation, venueId))
    .then(
      suPolitica => (r: Pick<Reservation, 'createdAt' | 'politicaDesde'>) => suPolitica(r).minHoursBeforeStart,
      () => () => null,
    )

/** Cómo le dice el CLIENTE a lo que reservó. Una mesa, que se reserva sin servicio, no es una «cita» (hz:0e9fdf20:D4). */
function loQueReservo(r: Pick<Reservation, 'classSessionId' | 'productId' | 'productIds'>) {
  if (r.classSessionId) return 'clase'
  return productIdsDeLaReserva(r).length > 0 ? 'cita' : 'reservación'
}

/** Por qué se lo queda el negocio: sólo lo que dicen los hechos. Si ninguno lo explica, no se inventa. */
function porQueSeLoQueda(
  r: Pick<Reservation, 'status' | 'startsAt' | 'cancelledAt' | 'classSessionId' | 'productId' | 'productIds'>,
  minHoras: number | null,
) {
  if (r.cancelledAt && r.startsAt <= r.cancelledAt) return ` porque la ${loQueReservo(r)} ya había empezado`
  if (r.status === 'NO_SHOW') return ' porque no asististe'
  const tarde = minHoras && r.cancelledAt && r.startsAt.getTime() - r.cancelledAt.getTime() < minHoras * 3_600_000
  return tarde ? ` porque se canceló con menos de ${minHoras} h` : ''
}

/** Mientras el banco no contesta sólo se dice que ya se pidió: todavía puede rechazarla. */
const teRegresan = (r: Pick<Reservation, 'refundStatus'>) =>
  r.refundStatus === 'SUCCEEDED' ? 'Te regresamos' : 'Ya pedimos que te regresen'

/** Por donde lo pagó (hz:0e9fdf20:D24). */
const porDondeRegresa = (r: Pick<Reservation, 'depositPaidWith'>) => (r.depositPaidWith ? COMO_LO_DEJO[r.depositPaidWith] : 'a tu tarjeta')

/**
 * hz:0e9fdf20:D4 · Al cancelar, qué se le dice al CLIENTE de lo que pagó en línea (`intro`; `null`: el aviso de siempre) y por dónde. La
 * plantilla de WhatsApp no puede decir que el negocio se queda con su dinero: ése va sólo por correo. Que se lo queda o que no decide va
 * sin cifra: el negocio puede devolver una parte desde su propio Stripe, y Avoqado enterarse después.
 */
export function loQuePasoConSuDeposito(
  r: Pick<
    Reservation,
    | 'status'
    | 'startsAt'
    | 'cancelledAt'
    | 'classSessionId'
    | 'productId'
    | 'productIds'
    | 'depositStatus'
    | 'depositAmount'
    | 'depositPaidAt'
    | 'depositRequestedAt'
    | 'depositSettledAt'
    | 'depositPaidWith'
    | 'refundStatus'
  >,
  { venueName, tipo, minHoras }: { venueName: string; tipo: 'CLASE' | 'RESERVACION'; minHoras: number | null },
): { intro: string | null; correo: boolean; whatsApp: boolean } {
  // «Sí vino»: se cancela para cerrarla, no se le canceló nada.
  if (r.depositSettledAt) return { intro: null, correo: false, whatsApp: false }
  const avisa = (intro: string | null, whatsApp = true) => ({ intro, correo: true, whatsApp })
  // Si el banco no aceptó la devolución no se le promete: la termina una persona.
  if (!r.depositPaidAt || !r.depositAmount || r.refundStatus === 'FAILED') return avisa(null)
  const loQuePago = `el ${palabraDelDeposito(r)} que pagaste`
  const cancelo = `${venueName} canceló ${tipo === 'CLASE' ? 'la clase' : 'tu reservación'}.`
  if (r.refundStatus) return avisa(`${cancelo} ${teRegresan(r)} los ${enPesos(r.depositAmount)} ${porDondeRegresa(r)}.`)
  if (r.depositStatus === 'FORFEITED')
    return avisa(`Tu reservación quedó cancelada. El negocio se queda con ${loQuePago}${porQueSeLoQueda(r, minHoras)}.`, false)
  return avisa(r.depositStatus === 'PAID' ? `${cancelo} El negocio todavía no decide qué pasa con ${loQuePago}.` : null)
}

/**
 * hz:0e9fdf20:D4 · El CLIENTE se entera de lo que se decidió con lo que pagó, si se decidió después de cancelar o al marcarlo «No asistió»:
 * un correo corto a cada uno. De mejor esfuerzo, como los demás: nunca lanza.
 */
export async function avisarDecisionDelDeposito({ venueId, reservationIds }: { venueId: string; reservationIds: string[] }): Promise<void> {
  try {
    const [{ venue, reservas }, minHoras] = await Promise.all([leer(venueId, reservationIds), horasParaCancelar(venueId)])
    if (!venue) return
    for (const r of reservas) {
      const email = r.customer?.email || r.guestEmail
      const seRegresa = r.refundStatus === 'PENDING' || r.refundStatus === 'SUCCEEDED'
      const seQueda = r.depositStatus === 'FORFEITED' && !r.refundStatus
      if (!email || !r.depositAmount || !(seRegresa || seQueda)) continue
      const dia = formatInTimeZone(r.startsAt, venue.timezone || 'America/Mexico_City', "EEEE d 'de' MMMM", { locale: esLocale })
      const deQue = `tu ${loQueReservo(r)} del ${dia}`
      try {
        await turnoDeCorreo()
        const enviado = await sinColgarse(
          emailService.sendDepositDecisionEmail(email, {
            customerName: r.guestName ?? 'Cliente',
            venueName: venue.name,
            confirmationCode: r.confirmationCode,
            asunto: `Tu ${palabraDelDeposito(r)}`,
            mensaje: seRegresa
              ? `${teRegresan(r)} los ${enPesos(r.depositAmount)} de ${deQue}${r.depositPaidWith ? ` ${porDondeRegresa(r)}` : ''}.`
              : `El negocio se queda con el ${palabraDelDeposito(r)} que pagaste por ${deQue}${porQueSeLoQueda(r, minHoras(r))}.`,
          }),
          `[DEPÓSITO] El correo de ${r.confirmationCode}`,
        )
        if (enviado === false) logger.warn(`[DEPÓSITO] El correo de ${r.confirmationCode} no salió`)
      } catch (err) {
        logger.warn(`[DEPÓSITO] Falló el correo de ${r.confirmationCode}: ${(err as Error).message}`)
      }
    }
  } catch (err) {
    logger.error(`❌ [DEPÓSITO] No se pudo avisar lo que se decidió (venue ${venueId})`, err)
  }
}

/**
 * El estudio canceló la clase (`tipo` CLASE) o una reservación suelta (`RESERVACION`): a cada reserva que se canceló por eso, correo
 * «canceló tu reservación» y WhatsApp (`reservation_cancelled`), cada uno si hay el dato (hz:cc60a312:D2): quien no tiene correo se
 * entera por WhatsApp. Dos filas aparte, como el cambio de hora: un correo o un WhatsApp que falla (p. ej. la plantilla de Meta aún sin
 * aprobar) no detiene al otro ni lanza.
 */
export async function avisarClaseCancelada(args: {
  venueId: string
  reservationIds: string[]
  tipo?: 'CLASE' | 'RESERVACION'
}): Promise<void> {
  const { venueId, reservationIds, tipo = 'CLASE' } = args
  if (reservationIds.length === 0) return
  try {
    const [{ venue, reservas }, minHoras] = await Promise.all([leer(venueId, reservationIds), horasParaCancelar(venueId)])
    if (!venue) return
    const tz = venue.timezone || 'America/Mexico_City'
    // Codex r4 #5 y r5 #4: «te devolvimos tu clase» sólo a quien de verdad la puede volver a usar.
    const devueltas = new Set(
      (
        await prisma.creditTransaction.findMany({
          where: { venueId, reservationId: { in: reservas.map(r => r.id) }, ...devolucionUsable(new Date()) },
          select: { reservationId: true },
          distinct: ['reservationId'],
          take: reservas.length,
        })
      ).map(t => t.reservationId),
    )
    const canceladas = reservas
      .filter(r => r.status === 'CANCELLED')
      .map(r => ({ ...r, aviso: loQuePasoConSuDeposito(r, { venueName: venue.name, tipo, minHoras: minHoras(r) }) }))
    const quePaso = tipo === 'CLASE' ? `${venue.name} canceló la clase.` : `${venue.name} canceló tu reservación.`
    const correoA = async (r: (typeof canceladas)[number]) => {
      const email = r.customer?.email || r.guestEmail
      if (!email || !r.aviso.correo) return
      const dia = formatInTimeZone(r.startsAt, tz, "EEEE d 'de' MMMM 'de' yyyy", { locale: esLocale })
      // Con `intro` ya se dijo qué pasó: «Motivo» sólo lleva lo de su paquete.
      const motivo = [r.aviso.intro ? '' : quePaso, devueltas.has(r.id) ? 'Ya regresamos la clase a tu paquete.' : '']
      try {
        await turnoDeCorreo()
        const enviado = await sinColgarse(
          emailService.sendReservationCancelledEmail(email, {
            customerName: r.guestName ?? 'Cliente',
            venueName: venue.name,
            venueSlug: venue.slug,
            confirmationCode: r.confirmationCode,
            dateLong: dia.charAt(0).toUpperCase() + dia.slice(1),
            time: formatInTimeZone(r.startsAt, tz, 'HH:mm'),
            intro: r.aviso.intro ?? undefined,
            reason: motivo.filter(Boolean).join(' ') || null,
            cancelledBy: 'STAFF',
            // «Reservar nuevo horario» va a la página del estudio, que enseña sus clases (la de citas las esconde; Codex r2 #6).
            bookAgainUrl: `${process.env.BOOKING_PUBLIC_URL || 'https://book.avoqado.io'}/${venue.slug}`,
          }),
          `[CLASE CANCELADA] El correo de ${r.confirmationCode}`,
        )
        if (enviado === false) logger.warn(`[CLASE CANCELADA] El correo de ${r.confirmationCode} no salió`)
      } catch (err) {
        logger.warn(`[CLASE CANCELADA] Falló el correo de ${r.confirmationCode}: ${(err as Error).message}`)
      }
    }
    const whatsA = async (r: (typeof canceladas)[number]) => {
      // Primero la ficha (si cambió su número en «Mi cuenta», ése vale), como los avisos de cambio de hora.
      const phone = r.customer?.phone || r.guestPhone
      if (!phone || !r.aviso.whatsApp) return
      const dia = formatInTimeZone(r.startsAt, tz, "EEEE d 'de' MMMM", { locale: esLocale })
      try {
        // Plantilla `reservation_cancelled`; su botón «Reservar otro horario» lleva a la página del estudio (slug).
        await sinColgarse(
          sendReservationCancelledWhatsApp(phone, {
            customerName: r.guestName ?? 'Cliente',
            venueName: venue.name,
            venueSlug: venue.slug,
            date: dia.charAt(0).toUpperCase() + dia.slice(1),
            time: formatInTimeZone(r.startsAt, tz, 'HH:mm'),
          }),
          `[CLASE CANCELADA] El WhatsApp de ${r.confirmationCode}`,
        )
      } catch (err) {
        logger.warn(`[CLASE CANCELADA] Falló el WhatsApp de ${r.confirmationCode}: ${(err as Error).message}`)
      }
    }
    // Una fila por proveedor, de uno en uno (límites de Resend y de Meta; Codex r4 #3, r5 #5).
    await Promise.all([
      (async () => {
        for (const r of canceladas) await correoA(r)
      })(),
      (async () => {
        for (const r of canceladas) await whatsA(r)
      })(),
    ])
  } catch (err) {
    logger.error(`❌ [CLASE CANCELADA] No se pudieron mandar los avisos (venue ${venueId})`, err)
  }
}
