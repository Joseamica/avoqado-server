/**
 * hz:6ee38407:D1 (Codex código r1 #5): el cambio de producto con diferencia en efectivo, por el servicio REAL (`createExchange`), deja
 * la venta nueva y sus cobros con el aparato del POS que lo pidió. Mismo armado que `exchanges/exchangeDifference` (V4 COLLECT CASH).
 */
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { runWithContext } from '@/observability/executionContext'
import { createExchange } from '@/services/exchanges/exchange.service'
import { ensureExchangeCreditTender } from '@/services/exchanges/exchangeCreditTender'
import { seedClothingSale } from '../exchanges/seedExchange'

jest.mock('@/communication/sockets', () => ({ __esModule: true, default: { getBroadcastingService: jest.fn(() => null) } }))
jest.mock('@/services/dashboard/receipt.dashboard.service', () => ({ generateAndStoreReceipt: jest.fn(async () => undefined) }))
jest.setTimeout(60000)

const sembradas: Awaited<ReturnType<typeof seedClothingSale>>[] = []

beforeAll(() => {
  const url = new URL(process.env.TEST_DATABASE_URL ?? '')
  expect(['localhost', '127.0.0.1']).toContain(url.hostname)
  expect(url.pathname).toMatch(/^\/avoqado_[a-z0-9_]+_test_/)
})
afterAll(async () => {
  for (const s of sembradas) await s.cleanup()
})

it('un cambio que cobra la diferencia en efectivo desde el POS deja la venta nueva y sus cobros con el aparato', async () => {
  const s = await seedClothingSale({ paid: 350 })
  sembradas.push(s)
  await ensureExchangeCreditTender(prisma, s.venueId)
  await prisma.venue.update({ where: { id: s.venueId }, data: { seatCapExempt: true } })
  await prisma.product.update({ where: { id: s.products[3].id }, data: { price: new Prisma.Decimal(450) } })
  const b = s.body({
    taken: [{ productId: s.products[3].id, quantity: 1 }],
    settlement: { kind: 'COLLECT', method: 'CASH', expectedDifferenceCents: 10000, cashDrawerSessionId: s.drawer.id },
  })

  const { exchange: e } = await runWithContext(
    { correlationId: 'cambio-aparato', source: 'http', entrypoint: 'POST /api/v1/mobile/prueba/exchanges', aparatoDelPos: 'pos-caja-7' },
    async () => await createExchange(s.input(b)),
  )

  const nueva = await prisma.order.findUniqueOrThrow({ where: { id: e.newOrderId }, select: { createdByDeviceUid: true } })
  const cobros = await prisma.payment.findMany({
    where: { venueId: s.venueId, orderId: e.newOrderId },
    select: { method: true, createdByDeviceUid: true },
    take: 20,
  })
  expect(nueva.createdByDeviceUid).toBe('pos-caja-7')
  expect(cobros.length).toBeGreaterThan(0)
  expect(cobros.map(c => c.createdByDeviceUid)).toEqual(cobros.map(() => 'pos-caja-7'))
  expect(cobros.map(c => c.method)).toContain('CASH')
  // Codex código r3 #2: la devolución en la venta original también la escribe esta petición.
  const devoluciones = (e as { refundPaymentIds?: string[] }).refundPaymentIds ?? []
  expect(devoluciones.length).toBeGreaterThan(0)
  const filas = await prisma.payment.findMany({ where: { id: { in: devoluciones } }, select: { createdByDeviceUid: true }, take: 20 })
  expect(filas.map(f => f.createdByDeviceUid)).toEqual(devoluciones.map(() => 'pos-caja-7'))
})
