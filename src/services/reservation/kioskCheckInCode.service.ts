/**
 * hz:d46b99a0 — el código de llegada del kiosco (lista con nombres + código).
 *
 * UN código por reserva y clase, derivado con el pepper de los OTP (como el secreto de `KioskQrKey`): nunca se guarda, así
 * que «Reenviar» manda EL MISMO y un reenvío que no sale no invalida el que ya llegó. Vale mientras la ventana del kiosco
 * siga abierta para esa reserva; ningún envío lo vence.
 *
 * Pedir = dos partes. Bajo candado (clase → reserva → ficha → fila del código) se revalida todo y se CUENTA la entrega; fuera
 * de la transacción se manda una sola vez por canal, sin reintentos ni estado por canal. Una entrega incierta cuenta igual.
 */
import { createHmac } from 'crypto'
import { Prisma } from '@prisma/client'

import logger from '@/config/logger'
import { NotFoundError, ConflictError, ValidationError } from '@/errors/AppError'
import { canonicalPhoneE164 } from '@/utils/phone'
import type { TxConReintento } from '@/utils/serializableRetry'
import { getReservationSettings } from '@/services/dashboard/reservationSettings.service'
import { sendOtpWhatsApp } from '@/services/whatsapp.service'
import emailService from '@/services/email.service'
import {
  bloquearClaseYReserva,
  CHECK_IN_OUTSIDE_WINDOW,
  decideCheckIn,
  enTxDelKiosco,
  evaluateKioskWindow,
  RESERVATION_NOT_CHECKINABLE,
} from './checkIn.service'
import { assertDurableRateLimit, CHECK_IN_NOT_FOUND } from './kioskCheckIn.service'
import { pistaDelCorreo, pistaDelTelefono } from './kioskCapacidad'

export const KIOSK_CODE_MAX_WRONG = 3
export const KIOSK_CODE_MAX_DELIVERIES = 3
export const KIOSK_CODE_RESEND_MS = 30_000
/** Peticiones por minuto y por `scope` (IP, aparato). */
const KIOSK_CODE_RATE_PER_MIN = 30

/** `HMAC_SHA256(OTP_PEPPER, "kiosk-code|" + reservationId + "|" + classSessionId)`, 4 bytes sin signo `% 100`, «07». */
export function codigoDeLaReserva(reservationId: string, classSessionId: string): string {
  const pepper = process.env.OTP_PEPPER
  if (!pepper) throw new Error('OTP_PEPPER no está configurado')
  const mac = createHmac('sha256', pepper).update(`kiosk-code|${reservationId}|${classSessionId}`).digest()
  return String(mac.readUInt32BE(0) % 100).padStart(2, '0')
}

type ReservaDelCodigo = {
  id: string
  status: string
  startsAt: Date
  createdAt: Date
  classSessionId: string
  customerId: string | null
  guestPhone: string | null
  guestEmail: string | null
  contactEditedByStaffAt: Date | null
}
type FichaDelCodigo = { phone: string | null; email: string | null; contactEditedByStaffAt: Date | null } | null
type FilaDelCodigo = {
  id: string
  deliveries: number
  wrongAttempts: number
  lastDeliveryAt: Date | null
  consumedAt: Date | null
}

const noEncontrada = () => new NotFoundError('No encontramos esa reservación lista para check-in', CHECK_IN_NOT_FOUND)

/**
 * Los candados del código, en el orden de todo el kiosco: clase (`FOR SHARE`) → reserva (`FOR UPDATE`) → ficha (`FOR SHARE`)
 * → fila del código (`FOR UPDATE`). Cada lectura va DESPUÉS de su candado: así se ve lo que el personal ya confirmó. Siempre
 * dentro de `enTxDelKiosco` (la usan pedir y confirmar).
 *
 * `fila` es `null` si todavía no hubo ninguna entrega: la crea sólo `requestKioskCode` al CONTAR la primera (con el candado de
 * la reserva tomado, así que dos pedidos no la crean a la vez). Sin fila = 0 entregas y 0 errores.
 */
export async function bloquearParaElCodigo(
  tx: TxConReintento,
  venueId: string,
  reservationId: string,
): Promise<{ reserva: ReservaDelCodigo; ficha: FichaDelCodigo; fila: FilaDelCodigo | null }> {
  try {
    await bloquearClaseYReserva(tx, venueId, reservationId)
  } catch (err) {
    if (err instanceof NotFoundError) throw noEncontrada()
    throw err
  }
  const leida = await tx.reservation.findFirst({
    where: { id: reservationId, venueId },
    select: {
      id: true,
      status: true,
      startsAt: true,
      createdAt: true,
      classSessionId: true,
      customerId: true,
      guestPhone: true,
      guestEmail: true,
      contactEditedByStaffAt: true,
    },
  })
  // Una cita suelta no tiene código: sin clase no se crea fila.
  if (!leida?.classSessionId) throw noEncontrada()
  const reserva = { ...leida, classSessionId: leida.classSessionId }

  let ficha: FichaDelCodigo = null
  if (reserva.customerId) {
    const [f] = await tx.$queryRaw<NonNullable<FichaDelCodigo>[]>`
      SELECT phone, email, "contactEditedByStaffAt" FROM "Customer" WHERE id = ${reserva.customerId} FOR SHARE`
    ficha = f ?? null
  }

  const [fila] = await tx.$queryRaw<FilaDelCodigo[]>`
    SELECT id, deliveries, "wrongAttempts", "lastDeliveryAt", "consumedAt" FROM "KioskCheckInCode"
    WHERE "reservationId" = ${reservationId} AND "classSessionId" = ${reserva.classSessionId} FOR UPDATE`
  return { reserva, ficha, fila: fila ?? null }
}

/** ¿El personal cambió el teléfono o el correo después de que se creó la reserva? */
export function contactoEditadoTrasLaReserva(reserva: ReservaDelCodigo, ficha: FichaDelCodigo): boolean {
  const desde = reserva.createdAt.getTime()
  return [reserva.contactEditedByStaffAt, ficha?.contactEditedByStaffAt].some(m => !!m && m.getTime() > desde)
}

/** Lanza el 409 / 422 del kiosco si la reserva ya no admite llegada o la ventana está cerrada (CHECKED_IN no lanza). */
export async function validarVentanaDelCodigo(tx: Prisma.TransactionClient, venueId: string, reserva: ReservaDelCodigo, now: Date) {
  if (decideCheckIn(reserva.status) === 'NOT_CHECKINABLE') {
    throw new ConflictError(`La reservacion esta en estado ${reserva.status} y ya no admite check-in`, RESERVATION_NOT_CHECKINABLE)
  }
  const noShowGraceMin = (await getReservationSettings(venueId, tx)).scheduling.noShowGraceMin
  if (!evaluateKioskWindow({ startsAt: reserva.startsAt, now, noShowGraceMin })) {
    throw new ValidationError(
      'El check-in solo esta disponible desde 20 minutos antes de tu clase hasta su inicio',
      CHECK_IN_OUTSIDE_WINDOW,
      { startsAt: reserva.startsAt, now, noShowGraceMin },
    )
  }
}

export type KioskCodeNotSentReason = 'SIN_CONTACTO' | 'CONTACTO_EDITADO' | 'NO_SALIO' | 'SIN_INTENTOS' | 'SIN_ENTREGAS'

export type KioskCodeRequestResult =
  | {
      outcome: 'SENT'
      phoneHint: string | null
      emailHint: string | null
      channels: { whatsapp: boolean; email: boolean }
      attemptsLeft: number
      deliveriesLeft: number
      resendInMs: number
      reused: boolean
    }
  | { outcome: 'NOT_SENT'; reason: KioskCodeNotSentReason }
  | { outcome: 'ALREADY_CHECKED_IN' }

type Decision =
  | { tipo: 'RESPUESTA'; respuesta: KioskCodeRequestResult }
  | { tipo: 'MANDAR'; code: string; phone: string | null; email: string | null; attemptsLeft: number; deliveriesLeft: number }

/** Pedir (o reenviar) el código: cuenta la entrega bajo candado y manda fuera de la transacción, una vez por canal. */
export async function requestKioskCode(args: {
  venueId: string
  reservationId: string
  now: Date
  scopes: string[]
}): Promise<KioskCodeRequestResult> {
  for (const scope of args.scopes) {
    await assertDurableRateLimit({ venueId: args.venueId, scope, now: args.now, max: KIOSK_CODE_RATE_PER_MIN })
  }

  const decision = await enTxDelKiosco(async (tx): Promise<Decision> => {
    const { reserva, ficha, fila } = await bloquearParaElCodigo(tx, args.venueId, args.reservationId)
    // D4: ya llegó ⇒ nada que mandar (antes que la ventana: a media clase sigue siendo «ya habías registrado»).
    if (reserva.status === 'CHECKED_IN') return { tipo: 'RESPUESTA', respuesta: { outcome: 'ALREADY_CHECKED_IN' } }
    await validarVentanaDelCodigo(tx, args.venueId, reserva, args.now)

    // El de la ficha si es válido; si no, el de la reserva.
    const phone = canonicalPhoneE164(ficha?.phone ?? '') ?? canonicalPhoneE164(reserva.guestPhone ?? '')
    const email = (ficha?.email || reserva.guestEmail || '').trim() || null
    const noSale = (reason: KioskCodeNotSentReason): Decision => ({ tipo: 'RESPUESTA', respuesta: { outcome: 'NOT_SENT', reason } })
    if (!phone && !email) return noSale('SIN_CONTACTO')
    if (contactoEditadoTrasLaReserva(reserva, ficha)) return noSale('CONTACTO_EDITADO')
    const entregas = fila?.deliveries ?? 0
    const errores = fila?.wrongAttempts ?? 0
    if (errores >= KIOSK_CODE_MAX_WRONG) return noSale('SIN_INTENTOS')

    const attemptsLeft = KIOSK_CODE_MAX_WRONG - errores
    const desdeLaUltima = fila?.lastDeliveryAt ? args.now.getTime() - fila.lastDeliveryAt.getTime() : Infinity
    if (desdeLaUltima < KIOSK_CODE_RESEND_MS) {
      return {
        tipo: 'RESPUESTA',
        respuesta: {
          outcome: 'SENT',
          phoneHint: null,
          emailHint: null,
          channels: { whatsapp: false, email: false },
          attemptsLeft,
          deliveriesLeft: Math.max(0, KIOSK_CODE_MAX_DELIVERIES - entregas),
          resendInMs: KIOSK_CODE_RESEND_MS - Math.max(0, desdeLaUltima),
          reused: true,
        },
      }
    }
    if (entregas >= KIOSK_CODE_MAX_DELIVERIES) return noSale('SIN_ENTREGAS')

    // La fila nace aquí, con la primera entrega que se cuenta.
    if (fila) await tx.kioskCheckInCode.update({ where: { id: fila.id }, data: { deliveries: { increment: 1 }, lastDeliveryAt: args.now } })
    else
      await tx.kioskCheckInCode.create({
        data: {
          venueId: args.venueId,
          reservationId: reserva.id,
          classSessionId: reserva.classSessionId,
          deliveries: 1,
          lastDeliveryAt: args.now,
        },
      })
    return {
      tipo: 'MANDAR',
      code: codigoDeLaReserva(reserva.id, reserva.classSessionId),
      phone,
      email,
      attemptsLeft,
      deliveriesLeft: KIOSK_CODE_MAX_DELIVERIES - (entregas + 1),
    }
  })
  if (decision.tipo === 'RESPUESTA') return decision.respuesta
  const { code, phone, email } = decision

  // Fuera de la transacción, una vez cada canal. Nunca se loguea el error: el de WhatsApp trae el texto de Meta.
  const canal = async (nombre: string, envio: (() => Promise<boolean>) | null): Promise<boolean> => {
    if (!envio) return false
    try {
      return (await envio()) === true
    } catch {
      logger.warn(`[KIOSK CODE] falló el canal ${nombre}`, { venueId: args.venueId, reservationId: args.reservationId })
      return false
    }
  }
  const [whatsapp, correo] = await Promise.all([
    canal('whatsapp', phone ? () => sendOtpWhatsApp(phone, code, { logSeguro: true }) : null),
    canal('email', email ? () => emailService.sendKioskCodeEmail(email, code) : null),
  ])
  if (!whatsapp && !correo) return { outcome: 'NOT_SENT', reason: 'NO_SALIO' }
  return {
    outcome: 'SENT',
    phoneHint: whatsapp ? pistaDelTelefono(phone) : null,
    emailHint: correo ? pistaDelCorreo(email) : null,
    channels: { whatsapp, email: correo },
    attemptsLeft: decision.attemptsLeft,
    deliveriesLeft: decision.deliveriesLeft,
    resendInMs: KIOSK_CODE_RESEND_MS,
    reused: false,
  }
}
