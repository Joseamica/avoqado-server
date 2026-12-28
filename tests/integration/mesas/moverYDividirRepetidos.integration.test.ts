/**
 * hz:dcc82294:D6: mover una cuenta o dividirla por puesto entró en línea, se perdió la respuesta y la cola del POS lo repite.
 * Lo que pedía ya es cierto: ACKED y nada cambia. Antes quedaba «1 operación necesita revisión», que traba «Pagar» en esa cuenta.
 */
import { randomUUID } from 'crypto'
import prisma from '@/utils/prismaClient'
import { processIntents } from '@/services/mobile/sync.mobile.service'
import { splitOrderBySeat } from '@/services/mobile/order.mobile.service'
import { assignTable, moveOrderToTable } from '@/services/tpv/table.tpv.service'

jest.mock('@/communication/sockets', () => ({ __esModule: true, default: { getBroadcastingService: () => null } }))
jest.setTimeout(60_000)

const fixture = `d6-${randomUUID().slice(0, 8)}`
let venueId: string
let staffId: string
let seq = 0

const subir = async (type: 'MOVE_ORDER' | 'SPLIT_BY_SEAT', payload: Record<string, unknown>) =>
  (
    await processIntents({
      venueId,
      staffId,
      deviceId: `aparato-${fixture}`,
      intents: [{ id: randomUUID(), seq: ++seq, type, payload }],
      authorizeIntent: () => true,
    })
  )[0]
const mesa = async () => (await prisma.table.create({ data: { venueId, number: randomUUID(), capacity: 4, qrCode: randomUUID() } })).id
const renglon = (orderId: string, seat: number) =>
  prisma.orderItem.create({ data: { orderId, productName: 'Café', quantity: 1, unitPrice: 50, total: 50, taxAmount: 0, seat } })

beforeAll(async () => {
  const org = await prisma.organization.create({ data: { name: fixture, email: `${fixture}@example.test`, phone: '' } })
  venueId = (
    await prisma.venue.create({ data: { organizationId: org.id, name: fixture, slug: fixture, type: 'RESTAURANT', status: 'TRIAL' } })
  ).id
  await prisma.venueSettings.create({ data: { venueId, enableShifts: false, requirePinLogin: false } })
  staffId = (await prisma.staff.create({ data: { email: `${fixture}@staff.test`, firstName: 'Mesero', lastName: 'Uno', active: true } })).id
  await prisma.staffVenue.create({ data: { venueId, staffId, role: 'OWNER' } })
})
afterAll(async () => {
  await prisma.$disconnect()
})

describe('hz:dcc82294:D6 · la cola repite lo que ya entró', () => {
  it('mover: la cuenta sigue en su mesa nueva, la de origen libre, y el acuse es bueno', async () => {
    const [origen, destino] = [await mesa(), await mesa()]
    const cuenta = (await assignTable(venueId, origen, staffId, 2)).order.id
    await moveOrderToTable(venueId, cuenta, destino) // entró; la respuesta se perdió

    expect(await subir('MOVE_ORDER', { orderId: cuenta, targetTableId: destino })).toMatchObject({ status: 'ACKED' })

    expect(await prisma.order.findUniqueOrThrow({ where: { id: cuenta } })).toMatchObject({ tableId: destino, status: 'PENDING' })
    expect(await prisma.table.findUniqueOrThrow({ where: { id: destino } })).toMatchObject({ status: 'OCCUPIED', currentOrderId: cuenta })
    expect(await prisma.table.findUniqueOrThrow({ where: { id: origen } })).toMatchObject({ status: 'AVAILABLE', currentOrderId: null })
  })

  it('mover: también si la cuenta ya se cobró en su mesa nueva antes de que subiera la repetición', async () => {
    const [origen, destino] = [await mesa(), await mesa()]
    const cuenta = (await assignTable(venueId, origen, staffId, 2)).order.id
    await moveOrderToTable(venueId, cuenta, destino)
    await prisma.order.update({ where: { id: cuenta }, data: { status: 'COMPLETED', paymentStatus: 'PAID' } })

    expect(await subir('MOVE_ORDER', { orderId: cuenta, targetTableId: destino })).toMatchObject({ status: 'ACKED' })
  })

  it('mover (control): a una mesa que otra cuenta ocupó sigue rechazado', async () => {
    const [origen, destino] = [await mesa(), await mesa()]
    const cuenta = (await assignTable(venueId, origen, staffId, 2)).order.id
    await assignTable(venueId, destino, staffId, 2)

    expect(await subir('MOVE_ORDER', { orderId: cuenta, targetTableId: destino })).toMatchObject({ status: 'REJECTED' })
    expect(await prisma.order.findUniqueOrThrow({ where: { id: cuenta } })).toMatchObject({ tableId: origen })
  })

  it('dividir por puesto: no nace otra cuenta y el acuse es bueno', async () => {
    const cuenta = (await assignTable(venueId, await mesa(), staffId, 2)).order.id
    await renglon(cuenta, 1)
    await renglon(cuenta, 2)
    expect((await splitOrderBySeat(venueId, cuenta, staffId)).created).toHaveLength(1) // entró; la respuesta se perdió
    const antes = await prisma.order.count({ where: { venueId } })

    expect(await subir('SPLIT_BY_SEAT', { orderId: cuenta, seatLocalOrderIds: { '2': randomUUID() } })).toMatchObject({ status: 'ACKED' })
    expect(await prisma.order.count({ where: { venueId } })).toBe(antes)
  })
})
