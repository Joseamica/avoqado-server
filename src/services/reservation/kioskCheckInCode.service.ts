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
import { laCitaEsta } from '@/services/reservation/estadoDeCita'
import { createHmac } from 'crypto'
import { Prisma } from '@prisma/client'

import logger from '@/config/logger'
import prisma from '@/utils/prismaClient'
import type AppError from '@/errors/AppError'
import { BadRequestError, NotFoundError, ConflictError, ValidationError } from '@/errors/AppError'
import { canonicalPhoneE164 } from '@/utils/phone'
import type { TxConReintento } from '@/utils/serializableRetry'
import { getReservationSettings } from '@/services/dashboard/reservationSettings.service'
import { sendOtpWhatsApp } from '@/services/whatsapp.service'
import emailService from '@/services/email.service'
import {
  abrirOrdenTrasLlegada,
  bloquearClaseYReserva,
  CHECK_IN_OUTSIDE_WINDOW,
  type CheckInCommand,
  type CheckInResult,
  checkInReservation,
  decideCheckIn,
  enTxDelKiosco,
  evaluateKioskWindow,
  RESERVATION_NOT_CHECKINABLE,
} from './checkIn.service'
import { assertDurableRateLimit, CHECK_IN_NOT_FOUND, conteoDeLaClase, type KioskCheckInResult } from './kioskCheckIn.service'
import { nombreCorto, pistaDelCorreo, pistaDelTelefono } from './kioskCapacidad'
import { spotLabelDelKiosco } from './coachClass.service'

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

/**
 * Codex r4 #4: la huella de los destinos (teléfono ya canónico y correo en minúsculas) a los que salió la primera entrega. HMAC con
 * el mismo pepper: la fila nunca guarda el dato ni algo que se pueda adivinar probando teléfonos.
 */
export function huellaDeDestinos(phone: string | null, email: string | null): string {
  const pepper = process.env.OTP_PEPPER
  if (!pepper) throw new Error('OTP_PEPPER no está configurado')
  return createHmac('sha256', pepper)
    .update(`kiosk-dest|${phone ?? ''}|${email?.toLowerCase() ?? ''}`)
    .digest('hex')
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
  contactFingerprint: string | null
}

const noEncontrada = () => new NotFoundError('No encontramos esa reservación lista para registrar su llegada', CHECK_IN_NOT_FOUND)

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
    SELECT id, deliveries, "wrongAttempts", "lastDeliveryAt", "consumedAt", "contactFingerprint" FROM "KioskCheckInCode"
    WHERE "reservationId" = ${reservationId} AND "classSessionId" = ${reserva.classSessionId} FOR UPDATE`
  return { reserva, ficha, fila: fila ?? null }
}

/** Teléfono y correo a los que va el código: el de la ficha si es válido; si no, el de la reserva. */
export function destinosDelCodigo(reserva: ReservaDelCodigo, ficha: FichaDelCodigo): { phone: string | null; email: string | null } {
  return {
    phone: canonicalPhoneE164(ficha?.phone ?? '') ?? canonicalPhoneE164(reserva.guestPhone ?? ''),
    email: (ficha?.email || reserva.guestEmail || '').trim() || null,
  }
}

/** Codex r4 #4: ¿los destinos de hoy ya no son los de la primera entrega (la alumna cambió su número o correo)? */
function destinosCambiaron(fila: FilaDelCodigo | null, phone: string | null, email: string | null): boolean {
  return !!fila && fila.contactFingerprint !== huellaDeDestinos(phone, email)
}

export const KIOSK_CLASS_CHANGED = 'KIOSK_CLASS_CHANGED' as const

/** Codex r4 #3: la D3 enseña una clase y la reserva ya está en otra ⇒ 409 y la D3 refresca su lista. Bajo el candado. */
function exigirLaMismaClase(reserva: ReservaDelCodigo, classSessionId: string) {
  if (reserva.classSessionId !== classSessionId) {
    throw new ConflictError('Tu reservación cambió de clase. Revisa la lista otra vez.', KIOSK_CLASS_CHANGED)
  }
}

/** ¿El personal cambió el teléfono o el correo después de que se creó la reserva? */
export function contactoEditadoTrasLaReserva(reserva: ReservaDelCodigo, ficha: FichaDelCodigo): boolean {
  const desde = reserva.createdAt.getTime()
  return [reserva.contactEditedByStaffAt, ficha?.contactEditedByStaffAt].some(m => !!m && m.getTime() > desde)
}

/** Lanza el 409 / 422 del kiosco si la reserva ya no admite llegada o la ventana está cerrada (CHECKED_IN no lanza). */
export async function validarVentanaDelCodigo(tx: Prisma.TransactionClient, venueId: string, reserva: ReservaDelCodigo, now: Date) {
  if (decideCheckIn(reserva.status) === 'NOT_CHECKINABLE') {
    throw new ConflictError(`No se puede marcar la llegada: ${laCitaEsta(reserva.status)}.`, RESERVATION_NOT_CHECKINABLE)
  }
  const noShowGraceMin = (await getReservationSettings(venueId, tx)).scheduling.noShowGraceMin
  if (!evaluateKioskWindow({ startsAt: reserva.startsAt, now, noShowGraceMin })) {
    throw new ValidationError('Tu llegada se puede registrar desde 20 minutos antes de tu clase hasta su inicio', CHECK_IN_OUTSIDE_WINDOW, {
      startsAt: reserva.startsAt,
      now,
      noShowGraceMin,
    })
  }
}

export type KioskCodeNotSentReason = 'SIN_CONTACTO' | 'CONTACTO_EDITADO' | 'NO_SALIO' | 'SIN_INTENTOS' | 'SIN_ENTREGAS' | 'CODIGO_YA_USADO'

export type KioskCodeRequestResult =
  | {
      outcome: 'SENT'
      phoneHint: string | null
      emailHint: string | null
      channels: { whatsapp: boolean; email: boolean }
      attemptsLeft: number
      deliveriesLeft: number
      resendInMs: number
      /** Codex r4 #9: los segundos que faltan para poder pedir otro (`resendInMs` redondeado hacia arriba). */
      retryInSeconds: number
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
  /** La clase que la D3 enseña (Codex r4 #3). */
  classSessionId: string
  now: Date
  scopes: string[]
}): Promise<KioskCodeRequestResult> {
  for (const scope of args.scopes) {
    await assertDurableRateLimit({ venueId: args.venueId, scope, now: args.now, max: KIOSK_CODE_RATE_PER_MIN })
  }

  const decision = await enTxDelKiosco(async (tx): Promise<Decision> => {
    const { reserva, ficha, fila } = await bloquearParaElCodigo(tx, args.venueId, args.reservationId)
    exigirLaMismaClase(reserva, args.classSessionId)
    // D4: ya llegó ⇒ nada que mandar (antes que la ventana: a media clase sigue siendo «ya habías registrado»).
    if (reserva.status === 'CHECKED_IN') return { tipo: 'RESPUESTA', respuesta: { outcome: 'ALREADY_CHECKED_IN' } }
    await validarVentanaDelCodigo(tx, args.venueId, reserva, args.now)

    const { phone, email } = destinosDelCodigo(reserva, ficha)
    const noSale = (reason: KioskCodeNotSentReason): Decision => ({ tipo: 'RESPUESTA', respuesta: { outcome: 'NOT_SENT', reason } })
    if (!phone && !email) return noSale('SIN_CONTACTO')
    if (contactoEditadoTrasLaReserva(reserva, ficha) || destinosCambiaron(fila, phone, email)) return noSale('CONTACTO_EDITADO')
    const entregas = fila?.deliveries ?? 0
    const errores = fila?.wrongAttempts ?? 0
    if (errores >= KIOSK_CODE_MAX_WRONG) return noSale('SIN_INTENTOS')
    // Ya registró una llegada (y recepción la deshizo): el código ya no vale, no se manda otra vez.
    if (fila?.consumedAt) return noSale('CODIGO_YA_USADO')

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
          retryInSeconds: Math.ceil((KIOSK_CODE_RESEND_MS - Math.max(0, desdeLaUltima)) / 1000),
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
          contactFingerprint: huellaDeDestinos(phone, email),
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
    retryInSeconds: KIOSK_CODE_RESEND_MS / 1000,
    reused: false,
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Confirmar la llegada con el código (S6)
// ─────────────────────────────────────────────────────────────────────────────

export const KIOSK_CODE_REQUIRED = 'KIOSK_CODE_REQUIRED' as const
export const KIOSK_CODE_WRONG = 'KIOSK_CODE_WRONG' as const
export const KIOSK_CODE_LOCKED = 'KIOSK_CODE_LOCKED' as const
export const KIOSK_CODE_CONTACT_CHANGED = 'KIOSK_CODE_CONTACT_CHANGED' as const
export const KIOSK_CODE_NOT_SENT = 'KIOSK_CODE_NOT_SENT' as const

/** El estado VIGENTE que viaja en `details` de cada error del código. */
export type EstadoDelCodigo = { attemptsLeft: number; checkedInNow: boolean }
type Fallo = 'WRONG' | 'LOCKED' | 'CONTACT_CHANGED' | 'NOT_SENT'
type Desenlace = Fallo | 'CHECKED_IN' | 'ALREADY_CHECKED_IN'

const intentoDeOtraReserva = () => new BadRequestError('Ese intento es de otra reservación', 'KIOSK_CODE_ATTEMPT_MISMATCH')
/** La reserva desapareció entre la transacción y la respuesta. */
const SIN_RESERVA: EstadoDelCodigo = { attemptsLeft: 0, checkedInNow: false }
const quedan = (wrongAttempts: number) => Math.max(0, KIOSK_CODE_MAX_WRONG - wrongAttempts)

/** El 409 de la app nueva cuando intenta registrar una llegada sin código (por nombre o por teléfono). */
export function codigoRequerido(estado?: EstadoDelCodigo): ConflictError {
  return new ConflictError('Registra tu llegada con el código que te mandamos.', KIOSK_CODE_REQUIRED, estado)
}

function errorDelCodigo(fallo: Fallo, estado: EstadoDelCodigo): AppError {
  switch (fallo) {
    case 'WRONG':
      return new ValidationError(
        estado.attemptsLeft === 1
          ? 'El código no coincide. Te queda 1 intento.'
          : estado.attemptsLeft > 1
            ? `El código no coincide. Te quedan ${estado.attemptsLeft} intentos.`
            : 'El código no coincide.',
        KIOSK_CODE_WRONG,
        estado,
      )
    case 'LOCKED':
      return new ConflictError('Ya no quedan intentos: pide que te registren en el mostrador.', KIOSK_CODE_LOCKED, estado)
    case 'CONTACT_CHANGED':
      return new ConflictError('Pide que te registren en el mostrador', KIOSK_CODE_CONTACT_CHANGED, estado)
    case 'NOT_SENT':
      return new ConflictError('Primero pide tu código.', KIOSK_CODE_NOT_SENT, estado)
  }
}

/** Estado vigente de la reserva y de su código, sin candado (para contestar después de la transacción). `null` = no existe. */
export async function estadoDelCodigo(venueId: string, reservationId: string): Promise<EstadoDelCodigo | null> {
  const r = await prisma.reservation.findFirst({ where: { id: reservationId, venueId }, select: { status: true, classSessionId: true } })
  if (!r) return null
  const fila = r.classSessionId
    ? await prisma.kioskCheckInCode.findFirst({
        where: { reservationId, classSessionId: r.classSessionId },
        select: { wrongAttempts: true, consumedAt: true },
      })
    : null
  // Un código consumido ya no admite intentos (`LOCKED`), aunque no se haya equivocado.
  return { attemptsLeft: fila?.consumedAt ? 0 : quedan(fila?.wrongAttempts ?? 0), checkedInNow: r.status === 'CHECKED_IN' }
}

/**
 * La llegada con el código, en UNA transacción con los candados del código: revalida estado, ventana, contacto y topes,
 * compara contra el código de ESA reserva y clase, y registra (`KIOSK_CODE`) o cuenta el error. El recibo por `attemptId`
 * hace idempotente el reintento sin red: contesta el desenlace de la primera vez con el estado VIGENTE y no gasta intento.
 *
 * Los errores del código se lanzan DESPUÉS de confirmar: lanzarlos dentro desharía el intento contado y su recibo. Los de la
 * reserva (404, 409 estado o clase cancelada, 422 ventana) salen de la transacción sin escribir nada.
 */
export async function confirmKioskCode(args: {
  venueId: string
  reservationId: string
  /** La clase que la D3 enseña (Codex r4 #3). */
  classSessionId: string
  code: string
  attemptId: string
  now: Date
}): Promise<KioskCheckInResult> {
  if (!/^\d{2}$/.test(args.code)) throw new BadRequestError('El código son 2 dígitos', 'KIOSK_CODE_INVALID')
  const cmd: CheckInCommand = {
    reservationId: args.reservationId,
    venueId: args.venueId,
    actor: { type: 'SERVICE', servicePrincipalId: 'kiosk' },
    source: 'KIOSK',
    now: args.now,
    method: 'KIOSK_CODE',
  }

  const { desenlace, llegada } = await enTxDelKiosco(async (tx): Promise<{ desenlace: Desenlace; llegada: CheckInResult | null }> => {
    const { reserva, ficha, fila } = await bloquearParaElCodigo(tx, args.venueId, args.reservationId)
    exigirLaMismaClase(reserva, args.classSessionId)

    const recibo = await tx.kioskCheckInCodeAttempt.findUnique({ where: { attemptId: args.attemptId } })
    if (recibo) {
      if (recibo.codeId !== fila?.id) throw intentoDeOtraReserva()
      return { desenlace: recibo.outcome as Desenlace, llegada: null }
    }
    // Ya llegó (recepción, otra D3): nada que comparar ni gastar. Codex r4 #2: con fila, el recibo se guarda igual; si esta
    // respuesta se pierde y recepción deshace la llegada, el reintento contesta «ya llegó» en vez de volver a marcarla.
    if (reserva.status === 'CHECKED_IN') {
      if (fila) {
        await tx.kioskCheckInCodeAttempt.create({
          data: { attemptId: args.attemptId, venueId: args.venueId, codeId: fila.id, outcome: 'ALREADY_CHECKED_IN' },
        })
      }
      return { desenlace: 'ALREADY_CHECKED_IN', llegada: null }
    }
    await validarVentanaDelCodigo(tx, args.venueId, reserva, args.now)

    let desenlace: Desenlace
    let llegada: CheckInResult | null = null
    const { phone, email } = destinosDelCodigo(reserva, ficha)
    if (contactoEditadoTrasLaReserva(reserva, ficha) || destinosCambiaron(fila, phone, email)) desenlace = 'CONTACT_CHANGED'
    // Un código ya usado no vuelve a valer aunque recepción haya deshecho esa llegada: la registra el mostrador.
    else if ((fila?.wrongAttempts ?? 0) >= KIOSK_CODE_MAX_WRONG || fila?.consumedAt) desenlace = 'LOCKED'
    else if (!fila || fila.deliveries === 0) return { desenlace: 'NOT_SENT', llegada: null }
    else if (args.code !== codigoDeLaReserva(reserva.id, reserva.classSessionId)) {
      const { wrongAttempts } = await tx.kioskCheckInCode.update({
        where: { id: fila.id },
        data: { wrongAttempts: { increment: 1 } },
        select: { wrongAttempts: true },
      })
      desenlace = wrongAttempts >= KIOSK_CODE_MAX_WRONG ? 'LOCKED' : 'WRONG'
    } else {
      llegada = await checkInReservation(tx, cmd)
      desenlace = llegada.outcome
      // Sólo se gasta el código si ESTE intento ganó la transición.
      if (llegada.outcome === 'CHECKED_IN') await tx.kioskCheckInCode.update({ where: { id: fila.id }, data: { consumedAt: args.now } })
    }
    if (fila)
      await tx.kioskCheckInCodeAttempt.create({
        data: { attemptId: args.attemptId, venueId: args.venueId, codeId: fila.id, outcome: desenlace },
      })
    return { desenlace, llegada }
  }).catch(err => {
    // El mismo `attemptId` entró a la vez en OTRA reserva: la transacción entera se deshizo (sin intento ni llegada).
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') throw intentoDeOtraReserva()
    throw err
  })

  // Nunca el código en el log.
  logger.info('[KIOSK CODE] intento', { venueId: args.venueId, reservationId: args.reservationId, desenlace })
  if (desenlace !== 'CHECKED_IN' && desenlace !== 'ALREADY_CHECKED_IN') {
    throw errorDelCodigo(desenlace, (await estadoDelCodigo(args.venueId, args.reservationId)) ?? SIN_RESERVA)
  }

  // La orden, fuera de la transacción. Sin una llegada nueva (reintento, ya registrada) sólo se devuelve la viva: nunca otra.
  const yaRegistrada: CheckInResult<undefined> = { outcome: 'ALREADY_CHECKED_IN', reservation: undefined, services: [] }
  const { orderId } = await abrirOrdenTrasLlegada(cmd, llegada?.outcome === 'CHECKED_IN' ? llegada : yaRegistrada)

  const r = await prisma.reservation.findFirstOrThrow({
    where: { id: args.reservationId, venueId: args.venueId },
    select: {
      status: true,
      checkInMethod: true,
      classSessionId: true,
      spotIds: true,
      guestName: true,
      customer: { select: { firstName: true, lastName: true } },
      classSession: { select: { product: { select: { layoutConfig: true } } } },
      product: { select: { layoutConfig: true } },
    },
  })
  const estado = (await estadoDelCodigo(args.venueId, args.reservationId)) ?? SIN_RESERVA
  return {
    reservationId: args.reservationId,
    orderId: orderId ?? null,
    outcome: desenlace,
    method: r.checkInMethod,
    checkedInNow: estado.checkedInNow,
    attemptsLeft: estado.attemptsLeft,
    display: {
      displayName: nombreCorto(r),
      spotLabel: spotLabelDelKiosco(r.spotIds, r.classSession?.product?.layoutConfig ?? r.product?.layoutConfig),
    },
    ...(r.classSessionId ? await conteoDeLaClase(args.venueId, r.classSessionId) : {}),
  }
}
