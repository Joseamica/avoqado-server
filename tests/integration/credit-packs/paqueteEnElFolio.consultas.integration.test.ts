/**
 * Integración (base REAL desechable) — hz:433063d4:D18: una venta SIN paquete paga las mismas consultas que antes de la función. La
 * pregunta «¿trae paquete?» viaja dentro de la consulta con que cada escritor ya lee la cuenta (`_count: CON_PAQUETE`); si alguien la
 * vuelve a escribir como `items: {…}` o aparte, Prisma manda otra consulta con la cuenta bloqueada y esta prueba la ve en el registro.
 */
import '../../__helpers__/integration-setup'
import cuid from 'cuid'
import { Prisma } from '@prisma/client'

jest.mock('@/utils/prismaClient', () => {
  const { PrismaClient } = jest.requireActual('@prisma/client')
  const consultas: string[] = []
  const db = new PrismaClient({ datasourceUrl: process.env.TEST_DATABASE_URL, log: [{ emit: 'event', level: 'query' }] })
  db.$on('query', (e: { query: string }) => consultas.push(e.query))
  return { __esModule: true, default: db, consultas }
})
jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn(), broadcastToUser: jest.fn() },
}))

import { applyAutomaticDiscounts, applyManualDiscount } from '@/services/dashboard/discountEngine.service'
import { applyOrderDiscountInTransaction } from '@/services/mobile/order.mobile.service'
import prisma from '@/utils/prismaClient'
import { withDeadlockRetry } from '@/utils/serializableRetry'

jest.setTimeout(60_000)
const { consultas } = jest.requireMock('@/utils/prismaClient') as { consultas: string[] }
const D = (n: number) => new Prisma.Decimal(n)

let orgId: string
let venueId: string
let delCatalogo: string

beforeAll(async () => {
  const run = `d18-consultas-${cuid()}`
  orgId = (await prisma.organization.create({ data: { name: run, email: `${run}@example.test`, phone: '5550000000' } })).id
  venueId = (await prisma.venue.create({ data: { organizationId: orgId, name: run, slug: run, status: 'ACTIVE' } })).id
  const descuento = (name: string, isAutomatic: boolean) =>
    prisma.discount.create({ data: { venueId, name, type: 'PERCENTAGE', value: D(10), scope: 'ORDER', isAutomatic, isStackable: true } })
  await descuento('Automático 1', true)
  await descuento('Automático 2', true)
  delCatalogo = (await descuento('De la caja', false)).id
})

afterAll(async () => {
  await prisma.orderDiscount.deleteMany({ where: { order: { venueId } } })
  await prisma.orderItem.deleteMany({ where: { order: { venueId } } })
  await prisma.order.deleteMany({ where: { venueId } })
  await prisma.discount.deleteMany({ where: { venueId } })
  await prisma.activityLog.deleteMany({ where: { venueId } })
  await prisma.venue.deleteMany({ where: { id: venueId } })
  await prisma.organization.deleteMany({ where: { id: orgId } })
  await prisma.$disconnect()
})

/** Una venta de $200 de siempre, con dos productos. */
const venta = async () =>
  (
    await prisma.order.create({
      data: {
        venueId,
        orderNumber: cuid(),
        contratoDePrecio: 'IVA_INCLUIDO',
        subtotal: D(200),
        taxAmount: D(0),
        total: D(200),
        remainingBalance: D(200),
        items: {
          create: ['Café', 'Pan'].map(productName => ({ productName, quantity: 1, unitPrice: D(100), taxAmount: D(0), total: D(100) })),
        },
      },
    })
  ).id

/** Las consultas que manda `fn`. Prisma emite cada evento un instante después de resolver (ver `exchanges/contarConsultas.ts`). */
async function registrar(fn: () => Promise<unknown>): Promise<string[]> {
  const calma = async () => {
    for (let antes = -1; antes !== consultas.length; ) {
      antes = consultas.length
      await new Promise(r => setTimeout(r, 25))
    }
  }
  await calma()
  consultas.length = 0
  await fn()
  await calma()
  return consultas.filter(q => q !== 'SELECT 1')
}
/** Las que van a la base sólo a preguntar por un renglón de paquete. Dentro de la consulta de la cuenta (`FROM "Order"`) no cuesta otra. */
const soloPorElPaquete = (qs: string[]) => qs.filter(q => /"creditPackId" IS NOT NULL/.test(q) && !/ FROM "public"\."Order" /.test(q))

describe('hz:433063d4:D18 · una venta sin paquete no paga ninguna consulta de más por un descuento', () => {
  it.each<[string, (orderId: string) => Promise<unknown>]>([
    ['los automáticos del lote', orderId => applyAutomaticDiscounts(orderId, undefined, venueId)],
    ['un % puesto a mano', orderId => applyManualDiscount(orderId, 'PERCENTAGE', 10, 'A mano', undefined, undefined, undefined, venueId)],
    [
      'uno del catálogo, desde la caja',
      orderId =>
        withDeadlockRetry(tx => applyOrderDiscountInTransaction(tx, venueId, orderId, delCatalogo), {
          etiqueta: 'prueba',
        }),
    ],
  ])('%s', async (_nombre, aplicar) => {
    const orderId = await venta()
    const hechas = await registrar(() => aplicar(orderId))
    expect(await prisma.orderDiscount.count({ where: { orderId } })).toBeGreaterThan(0)
    expect(soloPorElPaquete(hechas)).toEqual([])
  })
})
