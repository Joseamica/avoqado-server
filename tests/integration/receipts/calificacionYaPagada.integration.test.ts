/**
 * Calificación ya pagado, contra Postgres de verdad:
 *  - la terminal y el ticket contestan a la vez: queda UNA reseña y UN aviso al gerente;
 *  - una tienda da de alta un aparato: nace sin pedir calificación y ni otro ajuste ni «Guardar y aplicar» de la organización la prenden.
 */
import { randomUUID } from 'crypto'
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { submitReceiptReview } from '@/services/tpv/receiptReview.tpv.service'
import { sendBadReviewNotifications } from '@/services/dashboard/badReviewNotification.service'
import { createTpv, getTpvSettings, updateTpvSettings } from '@/services/dashboard/tpv.dashboard.service'
import { organizationDashboardService } from '@/services/organization-dashboard/organizationDashboard.service'

jest.mock('@/services/dashboard/badReviewNotification.service', () => ({
  ...jest.requireActual('@/services/dashboard/badReviewNotification.service'),
  sendBadReviewNotifications: jest.fn().mockResolvedValue(undefined),
}))

const fixture = 'califica-' + randomUUID()
let venueId: string
let staffId: string

beforeAll(async () => {
  const url = new URL(process.env.TEST_DATABASE_URL ?? '')
  expect(['localhost', '127.0.0.1']).toContain(url.hostname)
  expect(url.pathname).toMatch(/^\/avoqado_[a-z0-9]+_test_/)
  await prisma.organization.create({ data: { id: fixture, name: fixture, email: fixture + '@example.test', phone: '5500000000' } })
  venueId = (await prisma.venue.create({ data: { organizationId: fixture, name: fixture, slug: fixture, type: 'RETAIL_STORE' } })).id
  staffId = (await prisma.staff.create({ data: { email: fixture + '@example.test', firstName: 'Caja', lastName: 'Uno' } })).id
})

afterAll(async () => {
  // Sólo el inquilino de esta suite. Sin venue no se limpia nada: un filtro undefined borraría tablas.
  if (venueId) {
    await prisma.payment.deleteMany({ where: { venueId } })
    await prisma.order.deleteMany({ where: { venueId } })
    await prisma.terminal.deleteMany({ where: { venueId } })
    await prisma.venueSettings.deleteMany({ where: { venueId } })
    await prisma.organizationAttendanceConfig.deleteMany({ where: { organizationId: fixture } })
    await prisma.venue.deleteMany({ where: { id: venueId } })
  }
  if (staffId) await prisma.staff.deleteMany({ where: { id: staffId } })
  await prisma.organization.deleteMany({ where: { id: fixture } })
})

it('🔴 la terminal y el ticket contestan a la vez: una reseña, un aviso, y la otra sabe que ya estaba', async () => {
  const cien = new Prisma.Decimal(100)
  const cero = new Prisma.Decimal(0)
  const order = await prisma.order.create({
    data: {
      venueId,
      orderNumber: randomUUID(),
      source: 'TPV',
      createdById: staffId,
      subtotal: cien,
      taxAmount: cero,
      total: cien,
      remainingBalance: cero,
    },
  })
  const pago = await prisma.payment.create({
    data: {
      venueId,
      orderId: order.id,
      amount: cien,
      method: 'CASH',
      status: 'COMPLETED',
      processedById: staffId,
      feePercentage: cero,
      feeAmount: cero,
      netAmount: cien,
    },
  })
  const { accessKey } = await prisma.digitalReceipt.create({ data: { paymentId: pago.id, dataSnapshot: {} } })

  const r = await Promise.allSettled([
    submitReceiptReview({ accessKey, overallRating: 2, comment: 'Atención', fromDevice: true }),
    submitReceiptReview({ accessKey, overallRating: 1 }),
  ])

  expect(r.filter(x => x.status === 'fulfilled')).toHaveLength(1)
  expect((r.find(x => x.status === 'rejected') as PromiseRejectedResult).reason).toMatchObject({
    statusCode: 400,
    code: 'REVIEW_ALREADY_SUBMITTED',
  })
  expect(await prisma.review.count({ where: { paymentId: pago.id } })).toBe(1)
  expect(sendBadReviewNotifications).toHaveBeenCalledTimes(1)
})

it('🔴 una tienda: el aparato nace sin pedir calificación y sigue así hasta que alguien la prenda', async () => {
  const { id } = await createTpv(venueId, { name: 'Caja 1' } as any)
  const pide = async () => (await getTpvSettings(id, { venueId })).showReviewScreen
  expect(await pide()).toBe(false)

  await updateTpvSettings(id, { showTipScreen: false }, { venueId } as any)
  expect(await pide()).toBe(false)

  await organizationDashboardService.upsertOrgTpvDefaults(fixture, { showReviewScreen: true, showTipScreen: true })
  expect(await pide()).toBe(false)

  await updateTpvSettings(id, { showReviewScreen: true }, { venueId } as any)
  expect(await pide()).toBe(true)
})
