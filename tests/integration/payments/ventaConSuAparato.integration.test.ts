/**
 * hz:6ee38407:D1: la venta y el cobro que crea una petición del POS quedan con su aparato (`createdByDeviceUid`), con
 * Postgres real y el cliente de Prisma de la app (con todas sus extensiones, en su orden):
 * - dentro de `$transaction(async tx => …)`, como el abono de Mesas (Codex r2 #2: la extensión va antes de la de transacciones);
 * - `createMany` por fila; `upsert` sólo al crear (el «ya estaba» conserva el aparato original); un valor explícito gana;
 * - fuera de una petición del POS o en el montaje /tpv, vacío;
 * - sale en las lecturas de siempre como un campo nuevo y opcional (Codex código r3: escondido, los tipos lo prometían sin llegar).
 */
import { randomUUID } from 'crypto'
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { runWithContext } from '@/observability/executionContext'

const fixture = 'aparato-' + randomUUID()
let venueId: string
let staffId: string

// Una consulta de Prisma corre cuando se ESPERA, no cuando se escribe: se espera dentro de la petición, como en el código real.
const delPos = <T>(aparato: string, fn: () => Promise<T>, extra: Record<string, unknown> = {}) =>
  runWithContext(
    { correlationId: fixture, source: 'http', entrypoint: 'POST /api/v1/mobile/prueba', aparatoDelPos: aparato, ...extra },
    async () => await fn(),
  )

const orden = (extra: Partial<Prisma.OrderUncheckedCreateInput> = {}): Prisma.OrderUncheckedCreateInput => ({
  venueId,
  orderNumber: randomUUID(),
  source: 'APP',
  createdById: staffId,
  subtotal: new Prisma.Decimal(100),
  taxAmount: new Prisma.Decimal(0),
  total: new Prisma.Decimal(100),
  remainingBalance: new Prisma.Decimal(100),
  ...extra,
})

const pago = (orderId: string): Prisma.PaymentUncheckedCreateInput => ({
  venueId,
  orderId,
  amount: new Prisma.Decimal(100),
  tipAmount: new Prisma.Decimal(0),
  method: 'CASH',
  status: 'COMPLETED',
  source: 'APP',
  processedById: staffId,
  feePercentage: new Prisma.Decimal(0),
  feeAmount: new Prisma.Decimal(0),
  netAmount: new Prisma.Decimal(100),
})

const aparatoDeLaOrden = async (id: string) =>
  (await prisma.order.findUniqueOrThrow({ where: { id }, select: { createdByDeviceUid: true } })).createdByDeviceUid
const aparatoDelPago = async (id: string) =>
  (await prisma.payment.findUniqueOrThrow({ where: { id }, select: { createdByDeviceUid: true } })).createdByDeviceUid

beforeAll(async () => {
  const url = new URL(process.env.TEST_DATABASE_URL ?? '')
  expect(['localhost', '127.0.0.1']).toContain(url.hostname)
  expect(url.pathname).toMatch(/^\/avoqado_[a-z0-9_]+_test_/)
  await prisma.organization.create({ data: { id: fixture, name: fixture, email: fixture + '@example.test', phone: '5500000000' } })
  venueId = (await prisma.venue.create({ data: { organizationId: fixture, name: fixture, slug: fixture } })).id
  staffId = (await prisma.staff.create({ data: { email: fixture + '@example.test', firstName: 'Aparato', lastName: 'Pos' } })).id
  await prisma.staffVenue.create({ data: { venueId, staffId, role: 'CASHIER' } })
})

afterAll(async () => {
  if (venueId) {
    await prisma.payment.deleteMany({ where: { venueId } })
    await prisma.order.deleteMany({ where: { venueId } })
    await prisma.staffVenue.deleteMany({ where: { venueId } })
    await prisma.venue.deleteMany({ where: { id: venueId } })
  }
  if (staffId) await prisma.staff.deleteMany({ where: { id: staffId } })
  await prisma.organization.deleteMany({ where: { id: fixture } })
})

it('la venta y el cobro creados dentro de una transacción interactiva llevan el aparato del POS', async () => {
  const { o, p } = await delPos('pos-caja-1', () =>
    prisma.$transaction(async tx => {
      const o = await tx.order.create({ data: orden() })
      const p = await tx.payment.create({ data: pago(o.id) })
      return { o, p }
    }),
  )
  expect(await aparatoDeLaOrden(o.id)).toBe('pos-caja-1')
  expect(await aparatoDelPago(p.id)).toBe('pos-caja-1')
})

it('createMany anota cada fila; un valor explícito gana', async () => {
  const a = randomUUID()
  const b = randomUUID()
  await delPos('pos-caja-2', () => prisma.order.createMany({ data: [orden({ orderNumber: a }), orden({ orderNumber: b, createdByDeviceUid: 'otro' })] }))
  const filas = await prisma.order.findMany({ where: { venueId, orderNumber: { in: [a, b] } }, select: { orderNumber: true, createdByDeviceUid: true } })
  expect(Object.fromEntries(filas.map(f => [f.orderNumber, f.createdByDeviceUid]))).toEqual({ [a]: 'pos-caja-2', [b]: 'otro' })
})

it('upsert que crea anota el aparato, en la venta y en el cobro', async () => {
  const idOrden = 'c' + randomUUID().replace(/-/g, '').slice(0, 24)
  const idPago = 'c' + randomUUID().replace(/-/g, '').slice(0, 24)
  await delPos('pos-caja-3', async () => {
    await prisma.order.upsert({ where: { id: idOrden }, create: { ...orden(), id: idOrden }, update: {} })
    await prisma.payment.upsert({ where: { id: idPago }, create: { ...pago(idOrden), id: idPago }, update: {} })
  })
  expect(await aparatoDeLaOrden(idOrden)).toBe('pos-caja-3')
  expect(await aparatoDelPago(idPago)).toBe('pos-caja-3')
})

it('upsert sólo anota al crear: la venta que ya estaba conserva su aparato', async () => {
  const o = await delPos('pos-caja-1', () => prisma.order.create({ data: orden() }))
  await delPos('pos-caja-2', () => prisma.order.upsert({ where: { id: o.id }, create: orden(), update: { specialRequests: 'repetida' } }))
  expect(await aparatoDeLaOrden(o.id)).toBe('pos-caja-1')
})

it('fuera de una petición del POS y en el montaje /tpv queda vacío', async () => {
  const fuera = await prisma.order.create({ data: orden() })
  const tpv = await delPos('tpv-uid', () => prisma.order.create({ data: orden() }), { rutaDeLaTpv: true })
  expect(await aparatoDeLaOrden(fuera.id)).toBeNull()
  expect(await aparatoDeLaOrden(tpv.id)).toBeNull()
})

it('sale en las lecturas de siempre como un campo nuevo, en la venta y en el cobro', async () => {
  const { o, p } = await delPos('pos-caja-1', async () => {
    const o = await prisma.order.create({ data: orden() })
    return { o, p: await prisma.payment.create({ data: pago(o.id) }) }
  })
  expect(o.createdByDeviceUid).toBe('pos-caja-1')
  expect(p.createdByDeviceUid).toBe('pos-caja-1')
  const conOrden = await prisma.payment.findUniqueOrThrow({ where: { id: p.id }, include: { order: true } })
  expect(conOrden.order?.createdByDeviceUid).toBe('pos-caja-1')
})
