/**
 * hz:99e19f75:D2, contra Postgres REAL y con los servicios reales: una clase en $0 no abre cuenta al llegar.
 *
 * Con la clase en $1 (el panel no dejaba ponerla en $0), cada llegada dejaba una cuenta de $1 en «Sin cobrar». Con $0 no hay nada que
 * cobrar: la llegada se guarda y no nace cuenta, sin error, como la visita de un pase.
 *
 * Correr: npx jest --selectProjects integration --testPathPattern llegada-gratis --ci
 */
import prisma from '@/utils/prismaClient'
import { addAttendee } from '@/services/dashboard/classSession.dashboard.service'
import { checkInReservationAndOpenOrder } from '@/services/reservation/checkIn.service'
import {
  asegurarBaseDePrueba,
  borrarMundoComisiones,
  categoria,
  crearMundoComisiones,
  type MundoComisiones,
} from '../commission/_mundoComisiones'

jest.mock('@/communication/sockets', () => ({ __esModule: true, default: { getBroadcastingService: jest.fn(() => null) } }))

let m: MundoComisiones
let n = 0

beforeAll(asegurarBaseDePrueba)
beforeEach(async () => {
  m = await crearMundoComisiones('llegada-gratis')
})
afterEach(async () => {
  if (!m?.venueId) return
  await prisma.reservation.deleteMany({ where: { venueId: m.venueId } })
  await prisma.classSession.deleteMany({ where: { venueId: m.venueId } })
  await borrarMundoComisiones(m)
})

const clase = async (price: number) =>
  (
    await prisma.product.create({
      data: { venueId: m.venueId, categoryId: await categoria(m), name: 'Yoga', sku: `${m.key}-${++n}`, price, type: 'CLASS' },
    })
  ).id
const enUnaHora = () => new Date(Date.now() + 3600_000)

async function reserva(productId: string, extra: Record<string, unknown> = {}): Promise<string> {
  const startsAt = enUnaHora()
  const r = await prisma.reservation.create({
    data: {
      venueId: m.venueId,
      confirmationCode: `${m.key}-${++n}`,
      startsAt,
      endsAt: startsAt,
      blockedEndsAt: startsAt,
      duration: 60,
      status: 'CONFIRMED',
      productId,
      guestName: 'Ana',
      ...extra,
    },
  })
  return r.id
}
const llega = (reservationId: string) =>
  checkInReservationAndOpenOrder({
    reservationId,
    venueId: m.venueId,
    actor: { type: 'HUMAN', staffId: m.owner },
    source: 'DASHBOARD',
    now: new Date(),
  })
const cuentas = (reservationId: string) => prisma.order.findMany({ where: { reservationId } })

describe('la llegada a una clase gratis (hz:99e19f75:D2)', () => {
  it('guarda la llegada y no abre cuenta, tampoco con dos lugares ni al tocar otra vez', async () => {
    const id = await reserva(await clase(0), { partySize: 2 })
    for (let toque = 0; toque < 2; toque++) {
      const r = await llega(id)
      expect(r).toMatchObject({ status: 'CHECKED_IN', orderId: null, orderCreated: false })
      expect(r.orderError).toBeUndefined()
    }
    expect(await cuentas(id)).toHaveLength(0)
  })

  it('con un extra de $50 sí abre cuenta, sólo por el extra', async () => {
    const productId = await clase(0)
    const id = await reserva(productId, { modifiers: { create: { productId, name: 'Toalla', quantity: 1, price: 50 } } })
    expect((await llega(id)).orderCreated).toBe(true)
    expect((await cuentas(id)).map(o => o.total.toFixed(2))).toEqual(['50.00'])
  })

  it('una clase de $100 sigue abriendo la suya', async () => {
    const id = await reserva(await clase(100))
    expect((await llega(id)).orderCreated).toBe(true)
    expect((await cuentas(id)).map(o => o.total.toFixed(2))).toEqual(['100.00'])
  })

  it('si la clienta ya pagó un anticipo y hoy la clase cuesta $0, la cuenta nace: ese dinero no se queda sin rastro', async () => {
    const id = await reserva(await clase(0), { depositAmount: 100, depositStatus: 'PAID', depositPaidAt: new Date() })
    expect((await llega(id)).orderCreated).toBe(true)
  })

  it('inscribir y marcar la llegada en la misma acción tampoco abre cuenta', async () => {
    const startsAt = enUnaHora()
    const { id: sesion } = await prisma.classSession.create({
      data: {
        venueId: m.venueId,
        productId: await clase(0),
        startsAt,
        endsAt: new Date(startsAt.getTime() + 3600_000),
        duration: 60,
        capacity: 5,
      },
    })
    const r = await addAttendee(m.venueId, sesion, { guestName: 'Ana', partySize: 1, checkInImmediately: true } as never, m.owner)
    expect(r.orderId).toBeNull()
    expect(r.reservation.status).toBe('CHECKED_IN')
    expect(await cuentas(r.reservation.id)).toHaveLength(0)
  })
})
