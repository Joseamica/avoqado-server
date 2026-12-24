/**
 * La lista de una clase dice quién llegó y con qué entró cada persona (hz:99e19f75:D14), contra Postgres de verdad: una clase con una persona
 * de cada tipo. Lo que no quedó ligado a la reserva no se adivina: dice «nada registrado», nunca «debe».
 */
import '../../__helpers__/integration-setup'
import { randomUUID } from 'crypto'
import { Prisma } from '@prisma/client'
import { getClassSession } from '@/services/dashboard/classSession.dashboard.service'
import prisma from '@/utils/prismaClient'

const RUN = `lista-${Date.now()}-${process.pid}`
const EMPIEZA = new Date('2026-12-02T15:00:00Z')
const TERMINA = new Date('2026-12-02T16:00:00Z')
const LLEGO = new Date('2026-12-02T14:52:00Z')

let orgId: string
let venueId: string
let clase: string
let yoga: string
let conexion: string
const saldos: Record<'ocho' | 'ilimitado', { customerId: string; creditPackPurchaseId: string; creditItemBalanceId: string }> = {} as any

async function persona(guestName: string, extra: Partial<Prisma.ReservationUncheckedCreateInput> = {}) {
  const r = await prisma.reservation.create({
    data: {
      venueId,
      classSessionId: clase,
      productId: yoga,
      startsAt: EMPIEZA,
      endsAt: TERMINA,
      blockedEndsAt: TERMINA,
      duration: 60,
      status: 'CONFIRMED',
      confirmationCode: randomUUID().slice(0, 12),
      guestName,
      ...extra,
    },
  })
  return r.id
}
const movimiento = (reservationId: string, paquete: keyof typeof saldos, type: 'REDEEM' | 'REFUND', quantity: number) =>
  prisma.creditTransaction.create({ data: { venueId, reservationId, ...saldos[paquete], type, quantity } })
const cuenta = (extra: Partial<Prisma.OrderUncheckedCreateInput>) =>
  prisma.order.create({
    data: { venueId, orderNumber: randomUUID().slice(0, 12), subtotal: 250, taxAmount: 0, total: 250, ...extra },
    select: { id: true },
  })

async function paquete(clave: keyof typeof saldos, name: string, cantidad: number, unlimited: boolean) {
  const customerId = (await prisma.customer.create({ data: { venueId, firstName: clave } })).id
  const pack = await prisma.creditPack.create({ data: { venueId, name, price: 1500 } })
  const compra = await prisma.creditPackPurchase.create({
    data: {
      venueId,
      customerId,
      creditPackId: pack.id,
      amountPaid: 1500,
      itemBalances: { create: { productId: yoga, originalQuantity: cantidad, remainingQuantity: cantidad, unlimited } },
    },
    include: { itemBalances: true },
  })
  saldos[clave] = { customerId, creditPackPurchaseId: compra.id, creditItemBalanceId: compra.itemBalances[0].id }
}

beforeAll(async () => {
  orgId = (await prisma.organization.create({ data: { name: RUN, email: `${RUN}@example.test`, phone: '5550000000' } })).id
  venueId = (await prisma.venue.create({ data: { name: RUN, slug: RUN, organizationId: orgId, timezone: 'America/Mexico_City' } })).id
  const categoria = await prisma.menuCategory.create({ data: { venueId, name: 'Clases', slug: `clases-${RUN}` } })
  yoga = (
    await prisma.product.create({
      data: { venueId, sku: `yoga-${RUN}`, name: 'Yoga', type: 'CLASS', price: 250, categoryId: categoria.id },
    })
  ).id
  clase = (
    await prisma.classSession.create({ data: { venueId, productId: yoga, startsAt: EMPIEZA, endsAt: TERMINA, duration: 60, capacity: 30 } })
  ).id
  conexion = (await prisma.aggregatorConnection.create({ data: { venueId, provider: 'TOTALPASS', webhookToken: `tok-${RUN}` } })).id
  await paquete('ocho', 'Paquete 8 clases', 8, false)
  await paquete('ilimitado', 'Ilimitado mensual', 99_999, true)

  await movimiento(await persona('Paquete', { status: 'CHECKED_IN', checkedInAt: LLEGO }), 'ocho', 'REDEEM', -1)
  await movimiento(await persona('Ilimitado'), 'ilimitado', 'REDEEM', -1)
  await movimiento(await persona('Dos lugares, un crédito', { partySize: 2 }), 'ocho', 'REDEEM', -1)
  const devuelta = await persona('Crédito devuelto')
  await movimiento(devuelta, 'ocho', 'REDEEM', -1)
  await movimiento(devuelta, 'ocho', 'REFUND', 1)
  const tardia = await persona('Cancelación tardía de otra vez')
  await movimiento(tardia, 'ocho', 'REDEEM', -1)
  await movimiento(tardia, 'ocho', 'REFUND', 0) // marca, no devolución
  // Paquete y además su cuenta de la llegada abierta en $0: manda el paquete.
  const conCuentaEnCero = await persona('Paquete con cuenta en cero')
  await movimiento(conCuentaEnCero, 'ocho', 'REDEEM', -1)
  await cuenta({ reservationId: conCuentaEnCero, total: 0, subtotal: 0 })

  await cuenta({ reservationId: await persona('Cuenta pagada'), paymentStatus: 'PAID', status: 'COMPLETED' })
  await cuenta({ reservationId: await persona('Cuenta con abono'), paymentStatus: 'PARTIAL' })
  await cuenta({ reservationId: await persona('Cuenta sin cobrar') })
  await cuenta({ reservationId: await persona('Cuenta anulada'), paymentStatus: 'PAID', status: 'CANCELLED' })
  await cuenta({ reservationId: await persona('Cuenta devuelta'), paymentStatus: 'REFUNDED', status: 'COMPLETED' })
  const juntas = await cuenta({ paymentStatus: 'PAID', status: 'COMPLETED' })
  await cuenta({ reservationId: await persona('Cuenta juntada con otra'), status: 'CANCELLED', mergedIntoOrderId: juntas.id })

  await persona('Pagó en línea', { depositStatus: 'PAID', depositAmount: 250 })
  await persona('Anticipo devuelto', { depositStatus: 'REFUNDED', depositAmount: 250 })
  await persona('Tarjeta apartada', { depositStatus: 'CARD_HOLD', depositAmount: 250 })
  await persona('Gratis', { depositAmount: 0 })
  await persona('Nada', { status: 'PENDING' })
  const pase = await persona('Pase')
  await prisma.aggregatorBooking.create({
    data: {
      connectionId: conexion,
      venueId,
      provider: 'TOTALPASS',
      externalBookingId: `b-${RUN}`,
      externalUserId: 'u',
      decision: 'ACCEPTED',
      reservationId: pase,
    },
  })

  await movimiento(await persona('Completada', { status: 'COMPLETED', checkedInAt: LLEGO }), 'ocho', 'REDEEM', -1)
  await movimiento(await persona('Faltó y perdió su clase', { status: 'NO_SHOW', noShowAt: TERMINA }), 'ocho', 'REDEEM', -1)
  await persona('Canceló', { status: 'CANCELLED' })
})

afterAll(async () => {
  if (venueId) {
    await prisma.creditTransaction.deleteMany({ where: { venueId } })
    await prisma.creditPackPurchase.deleteMany({ where: { venueId } })
    await prisma.creditPack.deleteMany({ where: { venueId } })
    await prisma.aggregatorBooking.deleteMany({ where: { venueId } })
    await prisma.aggregatorConnection.deleteMany({ where: { venueId } })
    await prisma.order.deleteMany({ where: { venueId } })
    await prisma.reservation.deleteMany({ where: { venueId } })
    await prisma.classSession.deleteMany({ where: { venueId } })
    await prisma.product.deleteMany({ where: { venueId } })
    await prisma.menuCategory.deleteMany({ where: { venueId } })
    await prisma.customer.deleteMany({ where: { venueId } })
    await prisma.venue.deleteMany({ where: { id: venueId } })
  }
  if (orgId) await prisma.organization.deleteMany({ where: { id: orgId } })
  await prisma.$disconnect()
})

const PAQUETE = (packName: string, coveredSeats = 1) => ({ kind: 'CREDIT_PACK', packName, coveredSeats })

describe('la lista de una clase', () => {
  it('dice con qué entró cada persona, y no adivina lo que no quedó ligado', async () => {
    const { reservations } = await getClassSession(venueId, clase)
    expect(Object.fromEntries(reservations.map(r => [r.guestName, r.access]))).toEqual({
      Paquete: PAQUETE('Paquete 8 clases'),
      Ilimitado: PAQUETE('Ilimitado mensual'),
      'Dos lugares, un crédito': PAQUETE('Paquete 8 clases'),
      'Crédito devuelto': { kind: 'NONE' },
      'Cancelación tardía de otra vez': PAQUETE('Paquete 8 clases'),
      'Paquete con cuenta en cero': PAQUETE('Paquete 8 clases'),
      'Cuenta pagada': { kind: 'PAID_ORDER' },
      'Cuenta con abono': { kind: 'PARTIAL_ORDER' },
      'Cuenta sin cobrar': { kind: 'NONE' },
      'Cuenta anulada': { kind: 'NONE' },
      'Cuenta devuelta': { kind: 'REFUNDED' },
      'Cuenta juntada con otra': { kind: 'PAID_ORDER' },
      'Pagó en línea': { kind: 'ONLINE_PAYMENT', amount: 250 },
      'Anticipo devuelto': { kind: 'REFUNDED' },
      'Tarjeta apartada': { kind: 'NONE' },
      Gratis: { kind: 'FREE' },
      Nada: { kind: 'NONE' },
      Pase: { kind: 'PASS', provider: 'TOTALPASS' },
    })
  })

  it('trae a qué hora llegó, y a quien ya se marcó «Completada» aparte: el cupo de las apps viejas no cambia', async () => {
    const s = await getClassSession(venueId, clase)
    expect(s.reservations.find(r => r.guestName === 'Paquete')).toMatchObject({ status: 'CHECKED_IN', checkedInAt: LLEGO })
    expect(s.enrolled).toBe(19) // 18 personas, una con dos lugares; ni completada, ni falta, ni cancelada
    expect(s.completed).toEqual([
      expect.objectContaining({ guestName: 'Completada', status: 'COMPLETED', checkedInAt: LLEGO, access: PAQUETE('Paquete 8 clases') }),
    ])
    expect(s.completedTotal).toBe(1)
  })

  it('una falta dice qué perdió', async () => {
    const { noShows } = await getClassSession(venueId, clase)
    expect(noShows).toEqual([expect.objectContaining({ guestName: 'Faltó y perdió su clase', access: PAQUETE('Paquete 8 clases') })])
  })

  it('una clase vacía no pregunta nada de pagos', async () => {
    const vacia = await prisma.classSession.create({
      data: { venueId, productId: yoga, startsAt: TERMINA, endsAt: new Date('2026-12-02T17:00:00Z'), duration: 60, capacity: 5 },
    })
    expect(await getClassSession(venueId, vacia.id)).toMatchObject({ reservations: [], noShows: [], completed: [], enrolled: 0 })
  })
})
