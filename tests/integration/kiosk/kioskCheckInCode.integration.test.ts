/**
 * hz:d46b99a0 — pedir (o reenviar) el código de llegada del kiosco, contra Postgres de verdad.
 *
 * Los topes (3 entregas, 30 s entre entregas) se cuentan bajo candado; el envío sale DESPUÉS, una vez por canal. WhatsApp y
 * correo son dobles que registran las llamadas: nunca sale un mensaje real.
 */
jest.mock('@/communication/rabbitmq/gcal-push-consumer', () => ({
  __esModule: true,
  publishPushNotification: jest.fn().mockResolvedValue(undefined),
}))
jest.mock('@/services/reservation/noShowNotices.service', () => ({
  __esModule: true,
  afterNoShowCorrection: jest.fn(async () => undefined),
  notifyNoShowNeedsReview: jest.fn(async () => undefined),
}))
jest.mock('@/services/whatsapp.service', () => ({
  __esModule: true,
  ...jest.requireActual('@/services/whatsapp.service'),
  sendOtpWhatsApp: jest.fn(),
}))
jest.mock('@/services/email.service', () => ({
  __esModule: true,
  default: { sendKioskCodeEmail: jest.fn() },
}))

// El código se deriva con el pepper de los OTP: uno fijo para que `reservaConCodigo` sea reproducible.
process.env.OTP_PEPPER = 'pepper-fijo-de-la-prueba-del-kiosco'

import { randomBytes } from 'crypto'
import { Prisma, PrismaClient } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { sendOtpWhatsApp } from '@/services/whatsapp.service'
import emailService from '@/services/email.service'
import { checkInReservation, undoCheckIn } from '@/services/reservation/checkIn.service'
import { updateCustomer } from '@/services/dashboard/customer.dashboard.service'
import {
  codigoDeLaReserva,
  confirmKioskCode,
  estadoDelCodigo,
  huellaDeDestinos,
  requestKioskCode,
} from '@/services/reservation/kioskCheckInCode.service'
import { canonicalPhoneE164 } from '@/utils/phone'

const whatsapp = sendOtpWhatsApp as jest.Mock
const correo = emailService.sendKioskCodeEmail as jest.Mock

const KEY = `codigo-${process.pid}-${Date.now()}`
let orgId: string | undefined
let venueId: string | undefined
let productId: string
let n = 0

beforeAll(async () => {
  const org = await prisma.organization.create({ data: { name: KEY, slug: KEY, email: `${KEY}@example.test`, phone: '5500000000' } })
  orgId = org.id
  const v = await prisma.venue.create({ data: { organizationId: org.id, name: KEY, slug: KEY, timezone: 'America/Mexico_City' } })
  venueId = v.id
  const cat = await prisma.menuCategory.create({ data: { venueId: v.id, name: 'Clases', slug: `${KEY}-c`, availableDays: [] } })
  productId = (
    await prisma.product.create({
      data: {
        venueId: v.id,
        categoryId: cat.id,
        sku: `${KEY}-p`,
        name: 'Clase',
        type: 'CLASS',
        price: new Prisma.Decimal(200),
        duration: 50,
        maxParticipants: 10,
        tags: [],
        allergens: [],
      },
    })
  ).id
})

afterAll(async () => {
  if (!venueId || !orgId) return
  await prisma.kioskCheckInCodeAttempt.deleteMany({ where: { venueId } })
  await prisma.kioskCheckInCode.deleteMany({ where: { venueId } })
  await prisma.kioskCheckInAttempt.deleteMany({ where: { venueId } })
  await prisma.activityLog.deleteMany({ where: { organizationId: orgId } })
  await prisma.orderItem.deleteMany({ where: { order: { venueId } } })
  await prisma.order.deleteMany({ where: { venueId } })
  await prisma.reservation.deleteMany({ where: { venueId } })
  await prisma.classSession.deleteMany({ where: { venueId } })
  await prisma.customer.deleteMany({ where: { venueId } })
  await prisma.venue.deleteMany({ where: { id: venueId } })
  await prisma.organization.delete({ where: { id: orgId } })
})

beforeEach(() => {
  whatsapp.mockReset().mockResolvedValue(true)
  correo.mockReset().mockResolvedValue(true)
})

const clase = async (minutos = 5, status: 'SCHEDULED' | 'CANCELLED' = 'SCHEDULED') => {
  const startsAt = new Date(Date.now() + minutos * 60_000)
  return (
    await prisma.classSession.create({
      data: {
        venueId: venueId!,
        productId,
        startsAt,
        endsAt: new Date(startsAt.getTime() + 50 * 60_000),
        duration: 50,
        capacity: 10,
        status,
      },
      select: { id: true },
    })
  ).id
}

const clienta = (extra: Partial<Prisma.CustomerUncheckedCreateInput> = {}) =>
  prisma.customer.create({
    data: {
      venueId: venueId!,
      firstName: 'Alumna',
      phone: `+5255${String(10000000 + ++n).slice(-6)}65`,
      email: `al${n}@example.test`,
      ...extra,
    },
    select: { id: true, phone: true, email: true },
  })

const reserva = async (classSessionId: string | null, extra: Partial<Prisma.ReservationUncheckedCreateInput> = {}, minutos = 5) => {
  const startsAt = new Date(Date.now() + minutos * 60_000)
  const endsAt = new Date(startsAt.getTime() + 50 * 60_000)
  return await prisma.reservation.create({
    data: {
      venueId: venueId!,
      classSessionId,
      productId,
      confirmationCode: `${KEY}-${++n}`,
      status: 'CONFIRMED',
      startsAt,
      endsAt,
      blockedEndsAt: endsAt,
      duration: 50,
      guestName: 'Alumna Prueba',
      confirmedAt: new Date(),
      statusLog: [{ status: 'CONFIRMED', at: new Date().toISOString(), by: null }],
      ...extra,
    },
    select: { id: true, createdAt: true },
  })
}

/** Una clase y una reserva de una clienta con teléfono (termina en 65) y correo. */
const escenario = async () => {
  const cs = await clase()
  const c = await clienta()
  const r = await reserva(cs, { customerId: c.id })
  return { cs, c, r }
}

/** La clase que la D3 enseña: por default, la que la reserva tiene ahora. */
const claseDe = async (reservationId: string) =>
  (await prisma.reservation.findUnique({ where: { id: reservationId }, select: { classSessionId: true } }))?.classSessionId ?? 'sin-clase'
const pedir = async (reservationId: string, now = new Date(), classSessionId?: string) =>
  requestKioskCode({ venueId: venueId!, reservationId, classSessionId: classSessionId ?? (await claseDe(reservationId)), now, scopes: [] })
/** La huella de la primera entrega, para las filas que la prueba siembra a mano. */
const huellaDe = (c: { phone: string | null; email: string | null }) => huellaDeDestinos(canonicalPhoneE164(c.phone ?? ''), c.email)
const fila = (reservationId: string) => prisma.kioskCheckInCode.findFirst({ where: { reservationId } })

describe('requestKioskCode · pedir y reenviar', () => {
  it('pide: deliveries 1, el MISMO código a WhatsApp y correo, una vez cada uno; SENT con phoneHint "65", emailHint, attemptsLeft 3, deliveriesLeft 2', async () => {
    const { cs, c, r } = await escenario()
    const out = await pedir(r.id)
    const code = codigoDeLaReserva(r.id, cs)
    expect(out).toEqual({
      outcome: 'SENT',
      phoneHint: '65',
      emailHint: `al•••@example.test`,
      channels: { whatsapp: true, email: true },
      attemptsLeft: 3,
      deliveriesLeft: 2,
      resendInMs: 30_000,
      retryInSeconds: 30,
      reused: false,
    })
    expect(whatsapp).toHaveBeenCalledTimes(1)
    expect(whatsapp).toHaveBeenCalledWith(c.phone, code, { logSeguro: true })
    expect(correo).toHaveBeenCalledTimes(1)
    expect(correo).toHaveBeenCalledWith(c.email, code)
    expect((await fila(r.id))?.deliveries).toBe(1)
  })

  it('otra vez a los 10 s ⇒ reused true, 0 envíos, deliveries 1, resendInMs 20000 y retryInSeconds 20 (Codex r4 #9)', async () => {
    const { r } = await escenario()
    const t0 = new Date()
    await pedir(r.id, t0)
    whatsapp.mockClear()
    correo.mockClear()
    const out = await pedir(r.id, new Date(t0.getTime() + 10_000))
    expect(out).toMatchObject({
      outcome: 'SENT',
      reused: true,
      resendInMs: 20_000,
      retryInSeconds: 20,
      channels: { whatsapp: false, email: false },
      deliveriesLeft: 2,
    })
    expect(whatsapp).not.toHaveBeenCalled()
    expect(correo).not.toHaveBeenCalled()
    expect((await fila(r.id))?.deliveries).toBe(1)
  })

  it('«Reenviar» a los 31 s ⇒ deliveries 2, el MISMO código', async () => {
    const { cs, r } = await escenario()
    const t0 = new Date()
    await pedir(r.id, t0)
    const out = await pedir(r.id, new Date(t0.getTime() + 31_000))
    expect(out).toMatchObject({ outcome: 'SENT', reused: false, deliveriesLeft: 1 })
    const code = codigoDeLaReserva(r.id, cs)
    expect(whatsapp.mock.calls.map(c => c[1])).toEqual([code, code])
    expect(correo.mock.calls.map(c => c[1])).toEqual([code, code])
    expect((await fila(r.id))?.deliveries).toBe(2)
  })

  it('dos toques simultáneos ⇒ deliveries 1 y un solo envío por canal', async () => {
    const { r } = await escenario()
    const now = new Date()
    const [a, b] = await Promise.all([pedir(r.id, now), pedir(r.id, now)])
    expect([a, b].filter((x: any) => x.reused).length).toBe(1)
    expect(whatsapp).toHaveBeenCalledTimes(1)
    expect(correo).toHaveBeenCalledTimes(1)
    expect((await fila(r.id))?.deliveries).toBe(1)
  })

  it('3 entregas hechas ⇒ NOT_SENT SIN_ENTREGAS sin envío', async () => {
    const { cs, c, r } = await escenario()
    await prisma.kioskCheckInCode.create({
      data: {
        venueId: venueId!,
        reservationId: r.id,
        classSessionId: cs,
        deliveries: 3,
        lastDeliveryAt: new Date(Date.now() - 60_000),
        contactFingerprint: huellaDe(c),
      },
    })
    expect(await pedir(r.id)).toEqual({ outcome: 'NOT_SENT', reason: 'SIN_ENTREGAS' })
    expect(whatsapp).not.toHaveBeenCalled()
    expect(correo).not.toHaveBeenCalled()
    expect((await fila(r.id))?.deliveries).toBe(3)
  })

  it.each([
    ['demo / Meta y Resend rechazan', () => (whatsapp.mockResolvedValue(false), correo.mockResolvedValue(false))],
    ['los dos lanzan', () => (whatsapp.mockRejectedValue(new Error('texto de Meta')), correo.mockRejectedValue(new Error('Resend')))],
  ])('ningún canal acepta (%s) ⇒ NOT_SENT NO_SALIO y la entrega cuenta (deliveries sube, nunca baja)', async (_caso, preparar) => {
    preparar()
    const { r } = await escenario()
    expect(await pedir(r.id)).toEqual({ outcome: 'NOT_SENT', reason: 'NO_SALIO' })
    expect(whatsapp).toHaveBeenCalledTimes(1)
    expect(correo).toHaveBeenCalledTimes(1)
    expect((await fila(r.id))?.deliveries).toBe(1)
  })

  it('sólo el correo acepta ⇒ SENT con channels { whatsapp: false, email: true } y sin phoneHint', async () => {
    whatsapp.mockRejectedValue(new Error('texto de Meta'))
    const { r } = await escenario()
    const out = await pedir(r.id)
    expect(out).toMatchObject({ outcome: 'SENT', channels: { whatsapp: false, email: true }, phoneHint: null })
    expect((out as any).emailHint).toMatch(/•••@example\.test$/)
  })

  it('sin teléfono ni correo ⇒ NOT_SENT SIN_CONTACTO y no cuenta entrega', async () => {
    const cs = await clase()
    const c = await clienta({ phone: null, email: null })
    const r = await reserva(cs, { customerId: c.id })
    expect(await pedir(r.id)).toEqual({ outcome: 'NOT_SENT', reason: 'SIN_CONTACTO' })
    expect(whatsapp).not.toHaveBeenCalled()
    expect(correo).not.toHaveBeenCalled()
    expect(await fila(r.id)).toBeNull()
  })

  it('contactEditedByStaffAt de la ficha o de la reserva posterior a reservation.createdAt ⇒ NOT_SENT CONTACTO_EDITADO, 0 envíos', async () => {
    const deLaFicha = await escenario()
    await prisma.customer.update({
      where: { id: deLaFicha.c.id },
      data: { contactEditedByStaffAt: new Date(deLaFicha.r.createdAt.getTime() + 1000) },
    })
    expect(await pedir(deLaFicha.r.id)).toEqual({ outcome: 'NOT_SENT', reason: 'CONTACTO_EDITADO' })
    expect(await fila(deLaFicha.r.id)).toBeNull()

    const deLaReserva = await escenario()
    await prisma.reservation.update({
      where: { id: deLaReserva.r.id },
      data: { contactEditedByStaffAt: new Date(deLaReserva.r.createdAt.getTime() + 1000) },
    })
    expect(await pedir(deLaReserva.r.id)).toEqual({ outcome: 'NOT_SENT', reason: 'CONTACTO_EDITADO' })

    // Una edición ANTERIOR a la reserva no cuenta.
    const vieja = await escenario()
    await prisma.customer.update({
      where: { id: vieja.c.id },
      data: { contactEditedByStaffAt: new Date(vieja.r.createdAt.getTime() - 60_000) },
    })
    expect(await pedir(vieja.r.id)).toMatchObject({ outcome: 'SENT' })

    expect(whatsapp).toHaveBeenCalledTimes(1)
    expect(correo).toHaveBeenCalledTimes(1)
  })

  it('el personal cambia el teléfono mientras el pedido espera el candado ⇒ se lee la marca ya escrita: NOT_SENT CONTACTO_EDITADO', async () => {
    const { c, r } = await escenario()
    // Escritura tipada, como `updateCustomer` (un `now()` o una fecha en SQL crudo caerían en la zona de la sesión).
    const personal = await aMedias(tx =>
      tx.customer.update({
        where: { id: c.id },
        data: { phone: '+525599990011', contactEditedByStaffAt: new Date(r.createdAt.getTime() + 1000) },
      }),
    )
    const pedido = pedir(r.id)
    await personal.esperando(1)
    personal.soltar()
    await personal.fin
    expect(await pedido).toEqual({ outcome: 'NOT_SENT', reason: 'CONTACTO_EDITADO' })
    expect(whatsapp).not.toHaveBeenCalled()
    expect(correo).not.toHaveBeenCalled()
  })

  it('teléfono inválido en la ficha y válido en la reserva ⇒ se usa el de la reserva', async () => {
    const cs = await clase()
    const c = await clienta({ phone: '123', email: null })
    const r = await reserva(cs, { customerId: c.id, guestPhone: '+525511117765' })
    expect(await pedir(r.id)).toMatchObject({ outcome: 'SENT', phoneHint: '65', channels: { whatsapp: true, email: false } })
    expect(whatsapp).toHaveBeenCalledWith('+525511117765', codigoDeLaReserva(r.id, cs), { logSeguro: true })
  })

  it('3 errores ya gastados ⇒ NOT_SENT SIN_INTENTOS', async () => {
    const { cs, c, r } = await escenario()
    await prisma.kioskCheckInCode.create({
      data: {
        venueId: venueId!,
        reservationId: r.id,
        classSessionId: cs,
        deliveries: 1,
        wrongAttempts: 3,
        lastDeliveryAt: new Date(Date.now() - 60_000),
        contactFingerprint: huellaDe(c),
      },
    })
    expect(await pedir(r.id)).toEqual({ outcome: 'NOT_SENT', reason: 'SIN_INTENTOS' })
    expect(whatsapp).not.toHaveBeenCalled()
  })

  it('ya CHECKED_IN ⇒ ALREADY_CHECKED_IN y 0 envíos (D4)', async () => {
    const cs = await clase()
    const c = await clienta()
    const r = await reserva(cs, { customerId: c.id, status: 'CHECKED_IN', checkedInAt: new Date() })
    expect(await pedir(r.id)).toEqual({ outcome: 'ALREADY_CHECKED_IN' })
    expect(await fila(r.id)).toBeNull()
    expect(whatsapp).not.toHaveBeenCalled()
    expect(correo).not.toHaveBeenCalled()
  })

  it('clase CANCELLED ⇒ 409; fuera de ventana ⇒ 422; cita sin classSessionId ⇒ 404', async () => {
    const c = await clienta()
    const cancelada = await reserva(await clase(5, 'CANCELLED'), { customerId: c.id })
    await expect(pedir(cancelada.id)).rejects.toMatchObject({ statusCode: 409, code: 'RESERVATION_NOT_CHECKINABLE' })

    const temprano = await reserva(await clase(120), { customerId: c.id }, 120)
    await expect(pedir(temprano.id)).rejects.toMatchObject({ statusCode: 422, code: 'CHECK_IN_OUTSIDE_WINDOW' })

    const cita = await reserva(null, { customerId: c.id })
    await expect(pedir(cita.id)).rejects.toMatchObject({ statusCode: 404, code: 'CHECK_IN_NOT_FOUND' })
    expect(await prisma.kioskCheckInCode.count({ where: { reservationId: cita.id } })).toBe(0)

    const deOtroLado = await reserva(await clase(), { customerId: c.id, status: 'NO_SHOW' })
    await expect(pedir(deOtroLado.id)).rejects.toMatchObject({ statusCode: 409, code: 'RESERVATION_NOT_CHECKINABLE' })
    await expect(
      requestKioskCode({ venueId: 'otro-venue', reservationId: deOtroLado.id, classSessionId: 'x', now: new Date(), scopes: [] }),
    ).rejects.toMatchObject({
      statusCode: 404,
      code: 'CHECK_IN_NOT_FOUND',
    })

    expect(whatsapp).not.toHaveBeenCalled()
  })

  it('mamá e hija con el mismo teléfono ⇒ dos filas, dos códigos (los de sus reservas), cada una con sus topes', async () => {
    const cs = await clase()
    const mama = await clienta()
    const deMama = await reserva(cs, { customerId: mama.id })
    const deHija = await reserva(cs, { guestPhone: mama.phone, guestName: 'Hija Prueba' })
    await pedir(deMama.id)
    await pedir(deHija.id)
    expect(whatsapp.mock.calls).toEqual([
      [mama.phone, codigoDeLaReserva(deMama.id, cs), { logSeguro: true }],
      [mama.phone, codigoDeLaReserva(deHija.id, cs), { logSeguro: true }],
    ])
    expect((await fila(deMama.id))?.deliveries).toBe(1)
    expect((await fila(deHija.id))?.deliveries).toBe(1)
  })

  it('el límite durable por aparato frena a la 31.ª petición del minuto ⇒ 429', async () => {
    const { r } = await escenario()
    const now = new Date()
    const scopes = [`aparato:${KEY}`]
    const classSessionId = await claseDe(r.id)
    for (let i = 0; i < 30; i++) await requestKioskCode({ venueId: venueId!, reservationId: r.id, classSessionId, now, scopes })
    await expect(requestKioskCode({ venueId: venueId!, reservationId: r.id, classSessionId, now, scopes })).rejects.toMatchObject({
      statusCode: 429,
    })
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// S6 · confirmar la llegada con el código
// ─────────────────────────────────────────────────────────────────────────────

/** Un id cuid v1 (25, empieza con «c») cuyo código derivado cumple `ok`: se elige antes de sembrar la reserva. */
function idConCodigo(cs: string, ok: (code: string) => boolean): string {
  const base = `ctest${randomBytes(6).toString('hex')}`
  for (let i = 0; ; i++) {
    const id = `${base}${String(i).padStart(8, '0')}`
    if (ok(codigoDeLaReserva(id, cs))) return id
  }
}
const otro = (code: string) => String((Number(code) + 1) % 100).padStart(2, '0')
let intento = 0
/** `updateCustomer` sólo marca el contacto cuando sabe quién del personal lo cambió. */
const PERSONAL = 'staff-de-prueba'
const nuevoIntento = () => `intento-${process.pid}-${++intento}`

/** Una clase (Cama 4) y la reserva de «Ana Pérez», cuyo código es `c` si se pide. */
async function reservaConCodigo(c?: string, minutos = 5) {
  const cs = await clase(minutos)
  const cl = await clienta({ firstName: 'Ana', lastName: 'Pérez' })
  const id = idConCodigo(cs, code => !c || code === c)
  const r = await reserva(cs, { id, customerId: cl.id, spotIds: ['s4'] }, minutos)
  return { cs, c: cl, r, code: codigoDeLaReserva(id, cs) }
}

const confirmar = async (reservationId: string, code: string, attemptId = nuevoIntento(), now = new Date(), classSessionId?: string) =>
  confirmKioskCode({
    venueId: venueId!,
    reservationId,
    classSessionId: classSessionId ?? (await claseDe(reservationId)),
    code,
    attemptId,
    now,
  })
const llegadas = (reservationId: string) =>
  prisma.activityLog.count({ where: { entityId: reservationId, action: 'RESERVATION_CHECKED_IN' } })
const ordenes = (reservationId: string) => prisma.order.count({ where: { reservationId } })
const reservaDe = (id: string) =>
  prisma.reservation.findUniqueOrThrow({ where: { id }, select: { status: true, checkInMethod: true, checkedInByStaffId: true } })
const recepcion = (reservationId: string) =>
  prisma.$transaction(tx =>
    checkInReservation(tx, {
      reservationId,
      venueId: venueId!,
      actor: { type: 'SERVICE', servicePrincipalId: 'kiosk' },
      source: 'DASHBOARD',
      now: new Date(),
    }),
  )

describe('confirmKioskCode · la llegada con el código', () => {
  beforeAll(async () => {
    await prisma.product.update({
      where: { id: productId },
      data: { layoutConfig: { iconType: 'bed', spots: [{ id: 's4', label: '4', enabled: true }] } },
    })
  })

  it('código correcto ⇒ CHECKED_IN, method KIOSK_CODE, checkedInNow true, checkedInByStaffId null, display { "Ana P.", "Cama 4" }, fila consumida', async () => {
    const { r, code } = await reservaConCodigo()
    await pedir(r.id)
    const out = await confirmar(r.id, code)
    expect(out).toMatchObject({
      reservationId: r.id,
      outcome: 'CHECKED_IN',
      method: 'KIOSK_CODE',
      checkedInNow: true,
      // Consumido: ya no admite intentos.
      attemptsLeft: 0,
      display: { displayName: 'Ana P.', spotLabel: 'Cama 4' },
      arrivedCount: 1,
      expectedCount: 1,
    })
    expect(await reservaDe(r.id)).toEqual({ status: 'CHECKED_IN', checkInMethod: 'KIOSK_CODE', checkedInByStaffId: null })
    expect((await fila(r.id))?.consumedAt).not.toBeNull()
    expect(await llegadas(r.id)).toBe(1)
  })

  it('«07» en la reserva cuyo código es 07 ⇒ CHECKED_IN; «7» ⇒ 400 sin gastar intento', async () => {
    const { r } = await reservaConCodigo('07')
    await pedir(r.id)
    await expect(confirmar(r.id, '7')).rejects.toMatchObject({ statusCode: 400 })
    expect((await fila(r.id))?.wrongAttempts).toBe(0)
    expect(await confirmar(r.id, '07')).toMatchObject({ outcome: 'CHECKED_IN', checkedInNow: true })
  })

  it('el código de la hija (mismo teléfono) en la reserva de la mamá ⇒ 422 (son códigos distintos)', async () => {
    const cs = await clase()
    const mama = await clienta()
    const deMama = await reserva(cs, { customerId: mama.id })
    const codigoMama = codigoDeLaReserva(deMama.id, cs)
    const idHija = idConCodigo(cs, code => code !== codigoMama)
    const deHija = await reserva(cs, { id: idHija, guestPhone: mama.phone, guestName: 'Hija Prueba' })
    await pedir(deMama.id)
    await pedir(deHija.id)
    await expect(confirmar(deMama.id, codigoDeLaReserva(idHija, cs))).rejects.toMatchObject({
      statusCode: 422,
      code: 'KIOSK_CODE_WRONG',
      details: { attemptsLeft: 2, checkedInNow: false },
    })
  })

  it('malo ⇒ 422 attemptsLeft 2; luego 1; el 3.º ⇒ 409 LOCKED; el correcto después ⇒ 409 LOCKED', async () => {
    const { r, code } = await reservaConCodigo()
    await pedir(r.id)
    await expect(confirmar(r.id, otro(code))).rejects.toMatchObject({ statusCode: 422, details: { attemptsLeft: 2, checkedInNow: false } })
    await expect(confirmar(r.id, otro(code))).rejects.toMatchObject({ statusCode: 422, details: { attemptsLeft: 1 } })
    await expect(confirmar(r.id, otro(code))).rejects.toMatchObject({
      statusCode: 409,
      code: 'KIOSK_CODE_LOCKED',
      details: { attemptsLeft: 0, checkedInNow: false },
    })
    await expect(confirmar(r.id, code)).rejects.toMatchObject({ statusCode: 409, code: 'KIOSK_CODE_LOCKED' })
    expect((await reservaDe(r.id)).status).toBe('CONFIRMED')
    expect((await fila(r.id))?.wrongAttempts).toBe(3)
  })

  it('2 malos + Reenviar + 1 malo ⇒ LOCKED (los intentos no vuelven con la entrega)', async () => {
    const { r, code } = await reservaConCodigo()
    const t0 = new Date()
    await pedir(r.id, t0)
    await expect(confirmar(r.id, otro(code))).rejects.toMatchObject({ statusCode: 422 })
    await expect(confirmar(r.id, otro(code))).rejects.toMatchObject({ statusCode: 422 })
    expect(await pedir(r.id, new Date(t0.getTime() + 31_000))).toMatchObject({ outcome: 'SENT', attemptsLeft: 1 })
    await expect(confirmar(r.id, otro(code))).rejects.toMatchObject({ statusCode: 409, code: 'KIOSK_CODE_LOCKED' })
  })

  it('el código sigue valiendo 20 min después de la entrega mientras la ventana siga abierta; con la ventana cerrada ⇒ 422 CHECK_IN_OUTSIDE_WINDOW sin gastar intento', async () => {
    const t0 = new Date()
    const abierta = await reservaConCodigo(undefined, 19)
    await pedir(abierta.r.id, t0)
    expect(await confirmar(abierta.r.id, abierta.code, nuevoIntento(), new Date(t0.getTime() + 20 * 60_000))).toMatchObject({
      outcome: 'CHECKED_IN',
    })

    const cerrada = await reservaConCodigo(undefined, 19)
    await pedir(cerrada.r.id, t0)
    await expect(confirmar(cerrada.r.id, cerrada.code, nuevoIntento(), new Date(t0.getTime() + 36 * 60_000))).rejects.toMatchObject({
      statusCode: 422,
      code: 'CHECK_IN_OUTSIDE_WINDOW',
    })
    expect((await fila(cerrada.r.id))?.wrongAttempts).toBe(0)
    expect(await prisma.kioskCheckInCodeAttempt.count({ where: { code: { reservationId: cerrada.r.id } } })).toBe(0)
  })

  it('un «Reenviar» que no salió por ningún canal no invalida el código que ya había llegado', async () => {
    const { r, code } = await reservaConCodigo()
    const t0 = new Date()
    await pedir(r.id, t0)
    whatsapp.mockResolvedValue(false)
    correo.mockResolvedValue(false)
    expect(await pedir(r.id, new Date(t0.getTime() + 31_000))).toEqual({ outcome: 'NOT_SENT', reason: 'NO_SALIO' })
    expect(await confirmar(r.id, code)).toMatchObject({ outcome: 'CHECKED_IN' })
  })

  it('sin ninguna entrega ⇒ 409 KIOSK_CODE_NOT_SENT sin gastar intento', async () => {
    const { r, code } = await reservaConCodigo()
    await expect(confirmar(r.id, code)).rejects.toMatchObject({
      statusCode: 409,
      code: 'KIOSK_CODE_NOT_SENT',
      details: { attemptsLeft: 3, checkedInNow: false },
    })
    expect(await fila(r.id)).toBeNull()
    expect((await reservaDe(r.id)).status).toBe('CONFIRMED')
  })

  it('mismo attemptId repetido tras un 422 ⇒ el mismo 422; wrongAttempts no sube; details trae el attemptsLeft y checkedInNow vigentes', async () => {
    const { r, code } = await reservaConCodigo()
    await pedir(r.id)
    const id = nuevoIntento()
    await expect(confirmar(r.id, otro(code), id)).rejects.toMatchObject({ statusCode: 422, details: { attemptsLeft: 2 } })
    // Recepción la registra mientras tanto: la repetición contesta el 422 guardado con el estado de ahora.
    await recepcion(r.id)
    await expect(confirmar(r.id, otro(code), id)).rejects.toMatchObject({
      statusCode: 422,
      code: 'KIOSK_CODE_WRONG',
      details: { attemptsLeft: 2, checkedInNow: true },
    })
    expect((await fila(r.id))?.wrongAttempts).toBe(1)
  })

  it('mismo attemptId repetido tras el éxito ⇒ outcome CHECKED_IN con checkedInNow true, sin abrir otra orden', async () => {
    const { r, code } = await reservaConCodigo()
    await pedir(r.id)
    const id = nuevoIntento()
    const primero = await confirmar(r.id, code, id)
    const antes = await ordenes(r.id)
    const otraVez = await confirmar(r.id, code, id)
    expect(otraVez).toMatchObject({ outcome: 'CHECKED_IN', checkedInNow: true, method: 'KIOSK_CODE', orderId: primero.orderId })
    expect(await ordenes(r.id)).toBe(antes)
    expect(await llegadas(r.id)).toBe(1)
  })

  it('éxito perdido, recepción deshace la llegada, se repite el attemptId ⇒ outcome CHECKED_IN pero checkedInNow false y attemptsLeft vigente', async () => {
    const { r, code } = await reservaConCodigo()
    await pedir(r.id)
    const id = nuevoIntento()
    await confirmar(r.id, code, id)
    await prisma.$transaction(tx =>
      undoCheckIn(tx, {
        reservationId: r.id,
        venueId: venueId!,
        actor: { type: 'SERVICE', servicePrincipalId: 'kiosk' },
        source: 'DASHBOARD',
        now: new Date(),
      }),
    )
    expect(await confirmar(r.id, code, id)).toMatchObject({
      outcome: 'CHECKED_IN',
      checkedInNow: false,
      method: null,
      attemptsLeft: 0,
    })
    // Un intento NUEVO con el código ya gastado no la vuelve a registrar: la registra el mostrador.
    await expect(confirmar(r.id, code)).rejects.toMatchObject({
      statusCode: 409,
      code: 'KIOSK_CODE_LOCKED',
      details: { attemptsLeft: 0, checkedInNow: false },
    })
    expect((await reservaDe(r.id)).status).toBe('CONFIRMED')
    // Ronda 1 · 1: pedirlo otra vez no cuenta entrega ni manda nada.
    whatsapp.mockClear()
    correo.mockClear()
    const antes = (await fila(r.id))?.deliveries
    expect(await pedir(r.id, new Date(Date.now() + 31_000))).toEqual({ outcome: 'NOT_SENT', reason: 'CODIGO_YA_USADO' })
    expect((await fila(r.id))?.deliveries).toBe(antes)
    expect(whatsapp).not.toHaveBeenCalled()
    expect(correo).not.toHaveBeenCalled()
  })

  it('ronda 1 · 2: estadoDelCodigo da attemptsLeft 0 con el código consumido y null si la reserva no existe', async () => {
    const { r, code } = await reservaConCodigo()
    await pedir(r.id)
    expect(await estadoDelCodigo(venueId!, r.id)).toEqual({ attemptsLeft: 3, checkedInNow: false })
    await confirmar(r.id, code)
    expect(await estadoDelCodigo(venueId!, r.id)).toEqual({ attemptsLeft: 0, checkedInNow: true })
    expect(await estadoDelCodigo(venueId!, 'cnoexiste0000000000000000')).toBeNull()
    expect(await estadoDelCodigo('otro-venue', r.id)).toBeNull()
  })

  it('ronda 1 · 4: el mismo attemptId entra a la vez en otra reserva (P2002 al guardar el recibo) ⇒ 400 KIOSK_CODE_ATTEMPT_MISMATCH, sin gastar intento ni registrar', async () => {
    const a = await reservaConCodigo()
    const b = await reservaConCodigo()
    await pedir(a.r.id)
    await pedir(b.r.id)
    const filaA = (await fila(a.r.id))!
    const id = nuevoIntento()
    // Otra conexión guarda el recibo de A con ese attemptId y no confirma: B no lo ve y choca con la llave al guardar el suyo.
    const otraD3 = await aMedias(tx =>
      tx.kioskCheckInCodeAttempt.create({ data: { attemptId: id, venueId: venueId!, codeId: filaA.id, outcome: 'WRONG' } }),
    )
    const pendiente = confirmar(b.r.id, otro(b.code), id).catch(e => e)
    await otraD3.esperando(1)
    otraD3.soltar()
    await otraD3.fin
    expect(await pendiente).toMatchObject({ statusCode: 400, code: 'KIOSK_CODE_ATTEMPT_MISMATCH' })
    expect((await fila(b.r.id))?.wrongAttempts).toBe(0)

    // Y con el código correcto, tampoco queda la llegada.
    const id2 = nuevoIntento()
    const otraD3b = await aMedias(tx =>
      tx.kioskCheckInCodeAttempt.create({ data: { attemptId: id2, venueId: venueId!, codeId: filaA.id, outcome: 'WRONG' } }),
    )
    const pendiente2 = confirmar(b.r.id, b.code, id2).catch(e => e)
    await otraD3b.esperando(1)
    otraD3b.soltar()
    await otraD3b.fin
    expect(await pendiente2).toMatchObject({ statusCode: 400, code: 'KIOSK_CODE_ATTEMPT_MISMATCH' })
    expect((await reservaDe(b.r.id)).status).toBe('CONFIRMED')
    expect((await fila(b.r.id))?.consumedAt).toBeNull()
  })

  it('el personal corrige el teléfono después de la entrega ⇒ 409 KIOSK_CODE_CONTACT_CHANGED, sin gastar intento ni registrar', async () => {
    const { r, c, code } = await reservaConCodigo()
    await pedir(r.id)
    await updateCustomer(venueId!, c.id, { phone: `+5255${String(20000000 + ++n).slice(-8)}` }, PERSONAL)
    await expect(confirmar(r.id, code)).rejects.toMatchObject({
      statusCode: 409,
      code: 'KIOSK_CODE_CONTACT_CHANGED',
      message: 'Pide que te registren en el mostrador',
      details: { attemptsLeft: 3, checkedInNow: false },
    })
    expect((await fila(r.id))?.wrongAttempts).toBe(0)
    expect((await reservaDe(r.id)).status).toBe('CONFIRMED')
  })

  it('cruce contacto: updateCustomer y confirmKioskCode a la vez ⇒ o la llegada entra ANTES de la edición, o sale CONTACT_CHANGED; nunca KIOSK_CODE después de la marca', async () => {
    // Determinista: la edición del personal tiene la ficha; el código espera su candado y lee la marca ya escrita.
    const a = await reservaConCodigo()
    await pedir(a.r.id)
    const personal = await aMedias(tx =>
      tx.customer.update({
        where: { id: a.c.id },
        data: { phone: '+525599990022', contactEditedByStaffAt: new Date(a.r.createdAt.getTime() + 1000) },
      }),
    )
    const pendiente = confirmar(a.r.id, a.code).catch(e => e)
    await personal.esperando(1)
    personal.soltar()
    await personal.fin
    expect(await pendiente).toMatchObject({ code: 'KIOSK_CODE_CONTACT_CHANGED' })
    expect((await reservaDe(a.r.id)).status).toBe('CONFIRMED')

    // A la vez, de verdad: cualquiera de los dos órdenes, nunca los dos a medias.
    const b = await reservaConCodigo()
    await pedir(b.r.id)
    const [edicion, codigo] = await Promise.allSettled([
      updateCustomer(venueId!, b.c.id, { phone: `+5255${String(30000000 + ++n).slice(-8)}` }, PERSONAL),
      confirmar(b.r.id, b.code),
    ])
    expect(edicion.status).toBe('fulfilled')
    const marca = (await prisma.customer.findUniqueOrThrow({ where: { id: b.c.id } })).contactEditedByStaffAt
    expect(marca).not.toBeNull()
    const estado = await reservaDe(b.r.id)
    if (codigo.status === 'fulfilled') {
      expect(codigo.value.outcome).toBe('CHECKED_IN')
      expect(estado.checkInMethod).toBe('KIOSK_CODE')
    } else {
      expect(codigo.reason).toMatchObject({ code: 'KIOSK_CODE_CONTACT_CHANGED' })
      expect(estado.status).toBe('CONFIRMED')
    }
  })

  it('cruce STAFF: recepción marca STAFF y luego llega el código correcto ⇒ ALREADY_CHECKED_IN, method STAFF, fila SIN consumir, wrongAttempts igual', async () => {
    const { r, code } = await reservaConCodigo()
    await pedir(r.id)
    await expect(confirmar(r.id, otro(code))).rejects.toMatchObject({ statusCode: 422 })
    await recepcion(r.id)
    expect(await confirmar(r.id, code)).toMatchObject({
      outcome: 'ALREADY_CHECKED_IN',
      method: 'STAFF',
      checkedInNow: true,
      attemptsLeft: 2,
    })
    const f = await fila(r.id)
    expect(f?.consumedAt).toBeNull()
    expect(f?.wrongAttempts).toBe(1)
  })

  it('cruce STAFF concurrente: Promise.all(check-in STAFF, confirmKioskCode) ⇒ exactamente una llegada; si ganó STAFF la fila no se consume', async () => {
    const { r, code } = await reservaConCodigo()
    await pedir(r.id)
    const [staff, codigo] = await Promise.all([recepcion(r.id), confirmar(r.id, code)])
    expect(await llegadas(r.id)).toBe(1)
    const { checkInMethod } = await reservaDe(r.id)
    const f = await fila(r.id)
    if (checkInMethod === 'STAFF') {
      expect(staff.outcome).toBe('CHECKED_IN')
      expect(codigo).toMatchObject({ outcome: 'ALREADY_CHECKED_IN', method: 'STAFF' })
      expect(f?.consumedAt).toBeNull()
    } else {
      expect(checkInMethod).toBe('KIOSK_CODE')
      expect(staff.outcome).toBe('ALREADY_CHECKED_IN')
      expect(codigo).toMatchObject({ outcome: 'CHECKED_IN' })
      expect(f?.consumedAt).not.toBeNull()
    }
  })

  it('tercer error y acierto a la vez ⇒ serializados: (LOCKED y 409) o (CHECKED_IN y el error contesta ALREADY_CHECKED_IN); nunca CHECKED_IN después de LOCKED', async () => {
    const { r, code } = await reservaConCodigo()
    await pedir(r.id)
    await expect(confirmar(r.id, otro(code))).rejects.toMatchObject({ statusCode: 422 })
    await expect(confirmar(r.id, otro(code))).rejects.toMatchObject({ statusCode: 422 })
    const [malo, bueno] = await Promise.allSettled([confirmar(r.id, otro(code)), confirmar(r.id, code)])
    const { status } = await reservaDe(r.id)
    if (status === 'CHECKED_IN') {
      expect(bueno).toMatchObject({ status: 'fulfilled', value: { outcome: 'CHECKED_IN' } })
      expect(malo).toMatchObject({ status: 'fulfilled', value: { outcome: 'ALREADY_CHECKED_IN' } })
      expect((await fila(r.id))?.wrongAttempts).toBe(2)
    } else {
      expect(malo).toMatchObject({ status: 'rejected', reason: { code: 'KIOSK_CODE_LOCKED' } })
      expect(bueno).toMatchObject({ status: 'rejected', reason: { code: 'KIOSK_CODE_LOCKED' } })
      expect((await fila(r.id))?.wrongAttempts).toBe(3)
    }
  })

  it('dos intentos simultáneos con el mismo attemptId ⇒ un solo intento gastado (malo) y una sola llegada (bueno)', async () => {
    const malo = await reservaConCodigo()
    await pedir(malo.r.id)
    const idMalo = nuevoIntento()
    const dos = await Promise.allSettled([confirmar(malo.r.id, otro(malo.code), idMalo), confirmar(malo.r.id, otro(malo.code), idMalo)])
    expect(dos.map(d => (d.status === 'rejected' ? d.reason.code : 'ok'))).toEqual(['KIOSK_CODE_WRONG', 'KIOSK_CODE_WRONG'])
    expect((await fila(malo.r.id))?.wrongAttempts).toBe(1)

    const bueno = await reservaConCodigo()
    await pedir(bueno.r.id)
    const idBueno = nuevoIntento()
    const [x, y] = await Promise.all([confirmar(bueno.r.id, bueno.code, idBueno), confirmar(bueno.r.id, bueno.code, idBueno)])
    expect([x.outcome, y.outcome]).toEqual(['CHECKED_IN', 'CHECKED_IN'])
    expect(await llegadas(bueno.r.id)).toBe(1)
    expect(await ordenes(bueno.r.id)).toBeLessThanOrEqual(1)
    expect(await prisma.kioskCheckInCodeAttempt.count({ where: { attemptId: idBueno } })).toBe(1)
  })

  it('clase cancelada entre pedir y confirmar ⇒ 409, sin consumir', async () => {
    const { cs, r, code } = await reservaConCodigo()
    await pedir(r.id)
    await prisma.classSession.update({ where: { id: cs }, data: { status: 'CANCELLED' } })
    await expect(confirmar(r.id, code)).rejects.toMatchObject({ statusCode: 409, code: 'RESERVATION_NOT_CHECKINABLE' })
    expect((await fila(r.id))?.consumedAt).toBeNull()
    expect((await reservaDe(r.id)).status).toBe('CONFIRMED')
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// Codex r4 (código del SERVIDOR): #2 recibo con llegada previa, #3 clase visible, #4 destinos de la primera entrega
// ─────────────────────────────────────────────────────────────────────────────

describe('Codex r4 · arreglos del SERVIDOR', () => {
  /** Mueve la reserva a otra clase como lo hace el cambio de clase del panel (la reserva cambia de `classSessionId`). */
  const mover = (tx: Prisma.TransactionClient, reservationId: string, a: string) =>
    tx.reservation.update({ where: { id: reservationId }, data: { classSessionId: a } })

  it('#3 · pedir con una clase que ya no es la de la reserva ⇒ 409 KIOSK_CLASS_CHANGED, sin fila ni envíos', async () => {
    const { r } = await escenario()
    const otra = await clase()
    await expect(pedir(r.id, new Date(), otra)).rejects.toMatchObject({ statusCode: 409, code: 'KIOSK_CLASS_CHANGED' })
    expect(await prisma.kioskCheckInCode.count({ where: { reservationId: r.id } })).toBe(0)
    expect(whatsapp).not.toHaveBeenCalled()
    expect(correo).not.toHaveBeenCalled()
  })

  it('#3 · la reserva se mueve de clase entre pedir y confirmar ⇒ 409 KIOSK_CLASS_CHANGED, sin llegada, sin intento ni recibo', async () => {
    const { cs, r, code } = await reservaConCodigo()
    await pedir(r.id)
    const segunda = await clase()
    await prisma.$transaction(tx => mover(tx, r.id, segunda))
    const id = nuevoIntento()
    await expect(confirmar(r.id, code, id, new Date(), cs)).rejects.toMatchObject({ statusCode: 409, code: 'KIOSK_CLASS_CHANGED' })
    expect((await reservaDe(r.id)).status).toBe('CONFIRMED')
    expect(await prisma.kioskCheckInCodeAttempt.count({ where: { attemptId: id } })).toBe(0)
    expect(await prisma.kioskCheckInCode.findFirst({ where: { reservationId: r.id, classSessionId: cs } })).toMatchObject({
      wrongAttempts: 0,
      consumedAt: null,
    })
  })

  it('#3 · bajo el candado: el cambio de clase retiene la reserva mientras llega el código ⇒ el código lee la clase nueva: 409 KIOSK_CLASS_CHANGED', async () => {
    const { cs, r, code } = await reservaConCodigo()
    await pedir(r.id)
    const segunda = await clase()
    const panel = await aMedias(tx => mover(tx, r.id, segunda))
    const pendiente = confirmar(r.id, code, nuevoIntento(), new Date(), cs).catch(e => e)
    await panel.esperando(1)
    panel.soltar()
    await panel.fin
    expect(await pendiente).toMatchObject({ statusCode: 409, code: 'KIOSK_CLASS_CHANGED' })
    expect((await reservaDe(r.id)).status).toBe('CONFIRMED')
  })

  it('#2 · recepción registra, la D3 confirma (ALREADY_CHECKED_IN con recibo), recepción deshace y se repite el attemptId ⇒ contesta lo guardado y NO vuelve a marcar', async () => {
    const { r, code } = await reservaConCodigo()
    await pedir(r.id)
    await recepcion(r.id)
    const id = nuevoIntento()
    expect(await confirmar(r.id, code, id)).toMatchObject({ outcome: 'ALREADY_CHECKED_IN', method: 'STAFF', checkedInNow: true })
    expect(await prisma.kioskCheckInCodeAttempt.findUnique({ where: { attemptId: id } })).toMatchObject({ outcome: 'ALREADY_CHECKED_IN' })

    await prisma.$transaction(tx =>
      undoCheckIn(tx, {
        reservationId: r.id,
        venueId: venueId!,
        actor: { type: 'SERVICE', servicePrincipalId: 'kiosk' },
        source: 'DASHBOARD',
        now: new Date(),
      }),
    )
    const llegadasAntes = await llegadas(r.id)
    // La respuesta se perdió y la D3 reintenta el MISMO intento.
    expect(await confirmar(r.id, code, id)).toMatchObject({ outcome: 'ALREADY_CHECKED_IN', checkedInNow: false })
    expect(await reservaDe(r.id)).toMatchObject({ status: 'CONFIRMED' })
    expect(await llegadas(r.id)).toBe(llegadasAntes)
    expect((await fila(r.id))?.consumedAt).toBeNull()
  })

  it('#2 · ya llegó y todavía no hay fila (nunca pidió código) ⇒ ALREADY_CHECKED_IN sin recibo ni fila', async () => {
    const { r, code } = await reservaConCodigo()
    await recepcion(r.id)
    const id = nuevoIntento()
    expect(await confirmar(r.id, code, id)).toMatchObject({ outcome: 'ALREADY_CHECKED_IN' })
    expect(await prisma.kioskCheckInCodeAttempt.count({ where: { attemptId: id } })).toBe(0)
    expect(await fila(r.id)).toBeNull()
  })

  /** Lo que escribe el portal al confirmar el número nuevo (`cambiarTelefonoEnTx`): sin la marca del personal. */
  const portalCambiaTelefono = (customerId: string, phone: string) =>
    prisma.customer.update({ where: { id: customerId }, data: { phone, versionDeSesion: { increment: 1 } } })

  it('#4 · la primera entrega guarda la huella de los destinos (HMAC, nunca el teléfono ni el correo)', async () => {
    const { c, r } = await escenario()
    await pedir(r.id)
    const f = await fila(r.id)
    expect(f?.contactFingerprint).toBe(huellaDe(c))
    expect(f?.contactFingerprint).toMatch(/^[0-9a-f]{64}$/)
    expect(f?.contactFingerprint).not.toContain(c.phone!.slice(-6))
  })

  it('#4 · la alumna cambia y verifica su número desde el portal después del envío ⇒ el código viejo ya no sirve (409 CONTACT_CHANGED) y pedir otro va al mostrador', async () => {
    const { c, r, code } = await reservaConCodigo()
    const t0 = new Date()
    await pedir(r.id, t0)
    await portalCambiaTelefono(c.id, `+5255${String(40000000 + ++n).slice(-8)}`)
    expect((await prisma.customer.findUniqueOrThrow({ where: { id: c.id } })).contactEditedByStaffAt).toBeNull()

    await expect(confirmar(r.id, code)).rejects.toMatchObject({
      statusCode: 409,
      code: 'KIOSK_CODE_CONTACT_CHANGED',
      details: { attemptsLeft: 3, checkedInNow: false },
    })
    expect((await reservaDe(r.id)).status).toBe('CONFIRMED')
    expect((await fila(r.id))?.wrongAttempts).toBe(0)

    whatsapp.mockClear()
    correo.mockClear()
    // Ni dentro de los 30 s (sin «reused») ni después.
    expect(await pedir(r.id, new Date(t0.getTime() + 5_000))).toEqual({ outcome: 'NOT_SENT', reason: 'CONTACTO_EDITADO' })
    expect(await pedir(r.id, new Date(t0.getTime() + 31_000))).toEqual({ outcome: 'NOT_SENT', reason: 'CONTACTO_EDITADO' })
    expect(whatsapp).not.toHaveBeenCalled()
    expect(correo).not.toHaveBeenCalled()
    expect((await fila(r.id))?.deliveries).toBe(1)
  })

  it('#4 · también si cambia el correo; y con los mismos destinos (mayúsculas en el correo) el código sigue sirviendo', async () => {
    const a = await reservaConCodigo()
    await pedir(a.r.id)
    await prisma.customer.update({ where: { id: a.c.id }, data: { email: `otro${++n}@example.test` } })
    await expect(confirmar(a.r.id, a.code)).rejects.toMatchObject({ code: 'KIOSK_CODE_CONTACT_CHANGED' })

    const b = await reservaConCodigo()
    await pedir(b.r.id)
    await prisma.customer.update({ where: { id: b.c.id }, data: { email: b.c.email!.toUpperCase() } })
    expect(await confirmar(b.r.id, b.code)).toMatchObject({ outcome: 'CHECKED_IN', method: 'KIOSK_CODE' })
  })
})

/** Otro cliente abre una transacción, corre `antes` y retiene sus candados hasta `soltar()`. */
async function aMedias(antes: (tx: Prisma.TransactionClient) => Promise<unknown>) {
  const otro = new PrismaClient({ datasources: { db: { url: process.env.DATABASE_URL } } })
  let soltar!: () => void
  const suelta = new Promise<void>(r => (soltar = r))
  let tomado!: (pid: number) => void
  const listo = new Promise<number>(r => (tomado = r))
  const fin = otro
    .$transaction(
      async tx => {
        const [{ pid }] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`
        await antes(tx)
        tomado(pid)
        await suelta
      },
      { maxWait: 10_000, timeout: 60_000 },
    )
    .finally(() => otro.$disconnect())
  const pid = await Promise.race([listo, fin.then(() => -1)])
  if (pid < 0) throw new Error('El bloqueador no pudo tomar su candado')
  return {
    soltar,
    fin,
    async esperando(cuantas: number) {
      const limite = Date.now() + 15_000
      for (;;) {
        const [{ total }] = await prisma.$queryRaw<{ total: number }[]>`
          SELECT COUNT(*)::int AS total FROM pg_stat_activity a WHERE ${pid}::int = ANY(pg_blocking_pids(a.pid))`
        if (total >= cuantas) return
        if (Date.now() > limite) throw new Error(`Esperaba ${cuantas} sesiones detenidas y vi ${total}`)
        await new Promise(r => setTimeout(r, 20))
      }
    },
  }
}
