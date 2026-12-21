/**
 * Integración (base REAL desechable) — Shake al salir de clase (hz:a5bfc2b4:D1): la salida de una reserva.
 *
 * La clienta se queda con el código de cuando reservó. Aunque después cambie de clase o el estudio mueva la hora, la salida es la de la
 * clase de HOY: se lee cada vez de la clase, nunca de una copia. Los cambios los hacen los servicios reales.
 */
jest.mock('@/communication/rabbitmq/gcal-push-consumer', () => ({
  __esModule: true,
  publishPushNotification: jest.fn().mockResolvedValue(undefined),
}))
jest.mock('@/services/reservation/avisosDeClase', () => ({
  __esModule: true,
  avisarClaseMovida: jest.fn().mockResolvedValue(undefined),
  avisarClaseCancelada: jest.fn().mockResolvedValue(undefined),
}))
// La de verdad, pero una prueba mete otro cambio de clase justo después de que conteste.
jest.mock('@/services/reservation/createOrderFromReservation', () => {
  const real = jest.requireActual('@/services/reservation/createOrderFromReservation')
  return { ...real, leerReservaDeHoy: jest.fn(real.leerReservaDeHoy) }
})

import type { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { cancelClassSession, updateClassSession } from '@/services/dashboard/classSession.dashboard.service'
import { rescheduleClassReservation } from '@/services/dashboard/reservation.dashboard.service'
import { claseEnPie, leerSalida } from '@/services/online-ordering/salida/salidaDeLaReserva'
import { leerReservaDeHoy } from '@/services/reservation/createOrderFromReservation'

const RUN = `${Date.now()}${Math.random().toString(36).slice(2, 6)}`
const H = 3_600_000

describe('Shake al salir: leerSalida y claseEnPie (integración, base real)', () => {
  let orgId: string | undefined
  let venueId: string | undefined
  let otroVenueId: string | undefined
  let yogaId: string
  let clientaId: string
  let staffId: string | undefined
  let n = 0

  const negocio = async (letra: string) => {
    const { id } = await prisma.venue.create({
      data: {
        name: `ITEST Salida ${letra}`,
        slug: `itest-salida-${letra}-${RUN}`,
        organizationId: orgId!,
        address: 'X',
        city: 'X',
        state: 'X',
        country: 'MX',
        zipCode: '00000',
        timezone: 'America/Mexico_City',
      },
      select: { id: true },
    })
    return id
  }
  const producto = async (venue: string) => {
    const { id: categoryId } = await prisma.menuCategory.create({ data: { venueId: venue, name: 'Clases', slug: `clases-${RUN}` } })
    const { id } = await prisma.product.create({
      data: { venueId: venue, sku: `SALIDA-${RUN}`, name: 'Yoga', type: 'CLASS', categoryId, price: 200 },
      select: { id: true },
    })
    return id
  }
  /** Una clase de 60 min que empieza dentro de `horas`. */
  const clase = (horas: number, venue = venueId!, productId = yogaId) => {
    const startsAt = new Date(Date.now() + horas * H)
    return prisma.classSession.create({
      data: { venueId: venue, productId, startsAt, endsAt: new Date(startsAt.getTime() + H), duration: 60, capacity: 50 },
      select: { id: true, startsAt: true, endsAt: true },
    })
  }
  const reserva = (
    sesion: { id: string | null; startsAt: Date; endsAt: Date },
    extra: Partial<Prisma.ReservationUncheckedCreateInput> = {},
  ) =>
    prisma.reservation.create({
      data: {
        venueId: venueId!,
        classSessionId: sesion.id,
        confirmationCode: `SALIDA-${RUN}-${++n}`,
        startsAt: sesion.startsAt,
        endsAt: sesion.endsAt,
        blockedEndsAt: sesion.endsAt,
        duration: 60,
        status: 'CONFIRMED',
        customerId: clientaId,
        productId: yogaId,
        statusLog: [],
        ...extra,
      },
      select: { id: true, confirmationCode: true },
    })
  const cambiar = (reservationId: string, newClassSessionId: string) =>
    rescheduleClassReservation({ venueId: venueId!, reservationId, newClassSessionId, rescheduledBy: staffId!, audiencia: 'PERSONAL' })
  const porId = (reservaId: string) => leerSalida(prisma, { venueId: venueId!, reservaId })
  const porCodigo = (confirmationCode: string) => leerSalida(prisma, { venueId: venueId!, confirmationCode })

  beforeAll(async () => {
    orgId = (
      await prisma.organization.create({ data: { name: 'ITEST Salida', email: `itest-salida-${RUN}@test.com`, phone: '5550000000' } })
    ).id
    venueId = await negocio('a')
    otroVenueId = await negocio('b')
    yogaId = await producto(venueId)
    clientaId = (await prisma.customer.create({ data: { venueId, firstName: 'Clienta' }, select: { id: true } })).id
    staffId = (
      await prisma.staff.create({
        data: {
          email: `recep-salida-${RUN}@test.com`,
          firstName: 'Recepción',
          lastName: 'ITEST',
          venues: { create: { venueId, role: 'CASHIER', active: true } },
        },
        select: { id: true },
      })
    ).id
  })

  afterAll(async () => {
    const paso = (fn: () => Promise<unknown>) => fn().catch(() => {})
    // 🔴 Sin fixture no se limpia NADA.
    for (const id of [venueId, otroVenueId]) {
      if (!id) continue
      await paso(() => prisma.activityLog.deleteMany({ where: { venueId: id } }))
      await paso(() => prisma.reservation.deleteMany({ where: { venueId: id } }))
      await paso(() => prisma.classSession.deleteMany({ where: { venueId: id } }))
      await paso(() => prisma.product.deleteMany({ where: { venueId: id } }))
      await paso(() => prisma.menuCategory.deleteMany({ where: { venueId: id } }))
      await paso(() => prisma.customer.deleteMany({ where: { venueId: id } }))
      await paso(() => prisma.staffVenue.deleteMany({ where: { venueId: id } }))
      await paso(() => prisma.venue.deleteMany({ where: { id } }))
    }
    if (staffId) await paso(() => prisma.staff.deleteMany({ where: { id: staffId } }))
    if (orgId) await paso(() => prisma.organization.deleteMany({ where: { id: orgId } }))
    await prisma.$disconnect()
  })

  it('una reserva de clase: su clase, sus horas y de quién es; igual por id, por código y dentro de una transacción', async () => {
    const sesion = await clase(20)
    const r = await reserva(sesion)
    const esperada = {
      reservaDeHoyId: r.id,
      customerId: clientaId,
      reservaStatus: 'CONFIRMED',
      classSessionId: sesion.id,
      clase: 'Yoga',
      claseStatus: 'SCHEDULED',
      empieza: sesion.startsAt,
      salida: sesion.endsAt,
    }

    expect(await porId(r.id)).toEqual(esperada)
    expect(await porCodigo(r.confirmationCode)).toEqual(esperada)
    expect(await prisma.$transaction(tx => leerSalida(tx, { venueId: venueId!, reservaId: r.id }))).toEqual(esperada)
  })

  it('🔴 cambio de clase (dos veces): con el id o el código viejos devuelve la reserva nueva y su salida', async () => {
    const [a, b, c] = [await clase(20), await clase(22), await clase(24)]
    const vieja = await reserva(a)
    const segunda = await cambiar(vieja.id, b.id)
    const nueva = await cambiar(segunda.id, c.id)
    const hoy = { reservaDeHoyId: nueva.id, reservaStatus: 'CONFIRMED', classSessionId: c.id, empieza: c.startsAt, salida: c.endsAt }

    expect(await porId(vieja.id)).toMatchObject(hoy)
    expect(await porCodigo(vieja.confirmationCode)).toMatchObject(hoy)
    expect(await porId(nueva.id)).toMatchObject(hoy)
  })

  it('🔴 la clase cambia OTRA vez mientras se lee: sigue hasta la de hoy, no contesta la que se acaba de cancelar', async () => {
    const [a, b] = [await clase(20), await clase(22)]
    const vieja = await reserva(a)
    let nueva = ''
    jest.mocked(leerReservaDeHoy).mockImplementationOnce(async (_db, { reservationId }) => {
      nueva = (await cambiar(vieja.id, b.id)).id
      return reservationId
    })

    expect(await porId(vieja.id)).toMatchObject({ reservaDeHoyId: nueva, classSessionId: b.id, salida: b.endsAt })
  })

  it('🔴 el estudio mueve la clase: la salida nueva, también para una reserva «No llegó» (que conserva la hora vieja en su copia)', async () => {
    const sesion = await clase(20)
    const viva = await reserva(sesion)
    const noLlego = await reserva(sesion, { status: 'NO_SHOW' })
    const nueva = { empieza: new Date(sesion.startsAt.getTime() + 3 * H), salida: new Date(sesion.endsAt.getTime() + 3 * H) }

    await updateClassSession(venueId!, sesion.id, { startsAt: nueva.empieza.toISOString(), endsAt: nueva.salida.toISOString() } as any)

    expect(await porId(viva.id)).toMatchObject(nueva)
    expect(await porId(noLlego.id)).toMatchObject(nueva)
  })

  it('reserva de otro negocio, cita sin clase o id inexistente → null, por id y por código', async () => {
    const ajena = await reserva(await clase(20, otroVenueId!, await producto(otroVenueId!)), {
      venueId: otroVenueId!,
      customerId: null,
      productId: null,
    })
    const cita = await reserva({ id: null, startsAt: new Date(Date.now() + 20 * H), endsAt: new Date(Date.now() + 21 * H) })

    for (const r of [ajena, cita, { id: 'no-existe', confirmationCode: 'NO-EXISTE' }]) {
      expect(await porId(r.id)).toBeNull()
      expect(await porCodigo(r.confirmationCode)).toBeNull()
    }
    // La ajena sí existe: en su negocio sí se lee.
    expect(await leerSalida(prisma, { venueId: otroVenueId!, reservaId: ajena.id })).toMatchObject({ reservaDeHoyId: ajena.id })
  })

  describe('claseEnPie', () => {
    it('🔴 clase cancelada con la reserva CHECKED_IN (la cancelación no la toca) → false', async () => {
      const sesion = await clase(20)
      const r = await reserva(sesion, { status: 'CHECKED_IN' })
      expect(claseEnPie((await porId(r.id))!)).toBe(true)

      await cancelClassSession(venueId!, sesion.id)

      const s = (await porId(r.id))!
      expect(s).toMatchObject({ reservaStatus: 'CHECKED_IN', claseStatus: 'CANCELLED' })
      expect(claseEnPie(s)).toBe(false)
    })

    it.each([
      ['NO_SHOW', true],
      ['CANCELLED', false],
    ] as const)('reserva %s con la clase SCHEDULED → %s', async (status, enPie) => {
      const r = await reserva(await clase(20), { status })
      expect(claseEnPie((await porId(r.id))!)).toBe(enPie)
    })
  })
})
