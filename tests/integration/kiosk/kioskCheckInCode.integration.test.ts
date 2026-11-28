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

import { Prisma, PrismaClient } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { sendOtpWhatsApp } from '@/services/whatsapp.service'
import emailService from '@/services/email.service'
import { codigoDeLaReserva, requestKioskCode } from '@/services/reservation/kioskCheckInCode.service'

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

const pedir = (reservationId: string, now = new Date()) => requestKioskCode({ venueId: venueId!, reservationId, now, scopes: [] })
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
      reused: false,
    })
    expect(whatsapp).toHaveBeenCalledTimes(1)
    expect(whatsapp).toHaveBeenCalledWith(c.phone, code, { logSeguro: true })
    expect(correo).toHaveBeenCalledTimes(1)
    expect(correo).toHaveBeenCalledWith(c.email, code)
    expect((await fila(r.id))?.deliveries).toBe(1)
  })

  it('otra vez a los 10 s ⇒ reused true, 0 envíos, deliveries 1, resendInMs 20000', async () => {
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
    const { cs, r } = await escenario()
    await prisma.kioskCheckInCode.create({
      data: { venueId: venueId!, reservationId: r.id, classSessionId: cs, deliveries: 3, lastDeliveryAt: new Date(Date.now() - 60_000) },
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
    const { cs, r } = await escenario()
    await prisma.kioskCheckInCode.create({
      data: {
        venueId: venueId!,
        reservationId: r.id,
        classSessionId: cs,
        deliveries: 1,
        wrongAttempts: 3,
        lastDeliveryAt: new Date(Date.now() - 60_000),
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
      requestKioskCode({ venueId: 'otro-venue', reservationId: deOtroLado.id, now: new Date(), scopes: [] }),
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
    for (let i = 0; i < 30; i++) await requestKioskCode({ venueId: venueId!, reservationId: r.id, now, scopes })
    await expect(requestKioskCode({ venueId: venueId!, reservationId: r.id, now, scopes })).rejects.toMatchObject({ statusCode: 429 })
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
