/**
 * Calificación ya pagado, contra Postgres de verdad:
 *  - la terminal y el ticket contestan a la vez: queda UNA reseña y UN aviso al gerente;
 *  - las preguntas del dueño: cada respuesta queda con el texto que leyó el cliente, y el panel saca el promedio de cada una;
 *  - una tienda da de alta un aparato: nace sin pedir calificación y ni otro ajuste ni «Guardar y aplicar» de la organización la prenden.
 */
import { randomUUID } from 'crypto'
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { canSubmitReview, submitReceiptReview } from '@/services/tpv/receiptReview.tpv.service'
import { deleteReview, getReviewsPage } from '@/services/dashboard/review.dashboard.service'
import { updateVenueSettings } from '@/services/dashboard/venueSettings.dashboard.service'
import { venueHasFeatureAccess } from '@/services/access/basePlan.service'
import { sendBadReviewNotifications } from '@/services/dashboard/badReviewNotification.service'
import { createTpv, getTpvSettings, updateTpvSettings } from '@/services/dashboard/tpv.dashboard.service'
import { organizationDashboardService } from '@/services/organization-dashboard/organizationDashboard.service'

jest.mock('@/services/dashboard/badReviewNotification.service', () => ({
  ...jest.requireActual('@/services/dashboard/badReviewNotification.service'),
  sendBadReviewNotifications: jest.fn().mockResolvedValue(undefined),
}))

jest.mock('@/services/access/basePlan.service', () => ({
  ...jest.requireActual('@/services/access/basePlan.service'),
  venueHasFeatureAccess: jest.fn().mockResolvedValue(true),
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

async function venta(orden: Partial<Prisma.OrderUncheckedCreateInput> = {}, cobro: Partial<Prisma.PaymentUncheckedCreateInput> = {}) {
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
      ...orden,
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
      ...cobro,
    },
  })
  const { accessKey } = await prisma.digitalReceipt.create({ data: { paymentId: pago.id, dataSnapshot: {} } })
  return { pago, accessKey }
}

it('🔴 la terminal y el ticket contestan a la vez: una reseña, un aviso, y la otra sabe que ya estaba', async () => {
  const { pago, accessKey } = await venta()

  const r = await Promise.allSettled([
    submitReceiptReview({ accessKey, overallRating: 2, comment: 'Atención', fromDevice: true }),
    submitReceiptReview({ accessKey, overallRating: 1 }),
  ])

  expect(r.filter(x => x.status === 'fulfilled')).toHaveLength(1)
  expect((r.find(x => x.status === 'rejected') as PromiseRejectedResult).reason).toMatchObject({
    statusCode: 400,
    code: 'REVIEW_ALREADY_SUBMITTED',
    details: { submittedRating: (await prisma.review.findUniqueOrThrow({ where: { paymentId: pago.id } })).overallRating },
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

describe('las preguntas que agrega el dueño (hz:736a17d8:D1)', () => {
  const rango = { page: 1, pageSize: 10, sort: 'newest' } as any
  const preguntas = async () => (await getReviewsPage(venueId, rango)).stats.questions

  it('🔴 el dueño las cambia a media respuesta: se guarda lo que el cliente leyó, y cada texto lleva su promedio', async () => {
    await updateVenueSettings(venueId, {
      reviewQuestion: '¿Encontraste todo?',
      reviewExtraQuestions: ['¿La atención?', '¿El precio?'],
    } as any)
    const uno = await venta()
    const visto = await canSubmitReview(uno.accessKey, 'cliente')
    expect(visto).toMatchObject({ canSubmit: true, question: '¿Encontraste todo?', extraQuestions: ['¿La atención?', '¿El precio?'] })

    await updateVenueSettings(venueId, { reviewQuestion: null, reviewExtraQuestions: ['¿La atención?'] } as any)
    const { review } = await submitReceiptReview({ accessKey: uno.accessKey, overallRating: 5, asked: visto.asked, answers: [4, 2] })
    expect(review.question).toBe('¿Encontraste todo?')

    const dos = await venta()
    await submitReceiptReview({
      accessKey: dos.accessKey,
      overallRating: 5,
      asked: (await canSubmitReview(dos.accessKey)).asked,
      answers: [5],
    })

    expect(await preguntas()).toEqual([
      { question: '¿La atención?', average: 4.5, count: 2 },
      { question: '¿El precio?', average: 2, count: 1 },
      { question: '¿Encontraste todo?', average: 5, count: 1 },
    ])
    // La que hoy pregunta va primero: con muchas viejas no se queda fuera del tope.
    await updateVenueSettings(venueId, { reviewExtraQuestions: ['¿El precio?'] } as any)
    expect((await preguntas())?.map(q => q.question)).toEqual(['¿El precio?', '¿La atención?', '¿Encontraste todo?'])
    const { reviews } = await getReviewsPage(venueId, rango)
    expect(reviews.find(r => r.id === review.id)?.answers).toEqual([
      { question: '¿La atención?', rating: 4 },
      { question: '¿El precio?', rating: 2 },
    ])

    await deleteReview(venueId, review.id)
    expect(await preguntas()).toEqual([{ question: '¿La atención?', average: 5, count: 1 }])

    // El dueño la vuelve su principal: sigue siendo la misma pregunta, con un solo promedio (Codex r2 #4).
    await updateVenueSettings(venueId, { reviewQuestion: '¿La atención?', reviewExtraQuestions: [] } as any)
    const tres = await venta()
    await submitReceiptReview({ accessKey: tres.accessKey, overallRating: 1, asked: (await canSubmitReview(tres.accessKey)).asked })
    expect(await preguntas()).toEqual([{ question: '¿La atención?', average: 3, count: 2 }])
    await updateVenueSettings(venueId, { reviewQuestion: null } as any)
  })

  it('🔴 la caja y el ticket contestan a la vez: queda una, con SUS respuestas', async () => {
    await updateVenueSettings(venueId, { reviewExtraQuestions: ['¿La atención?'] } as any)
    const { pago, accessKey } = await venta()
    const { asked } = await canSubmitReview(accessKey)
    await Promise.allSettled([4, 1].map(n => submitReceiptReview({ accessKey, overallRating: n, asked, answers: [n] })))
    const quedaron = await prisma.review.findMany({ where: { paymentId: pago.id }, include: { answers: true } })
    expect(quedaron).toHaveLength(1)
    expect(quedaron[0].answers.map(a => a.rating)).toEqual([quedaron[0].overallRating])
  })

  it('al bajar a Gratis dejan de salir, y siguen guardadas', async () => {
    await updateVenueSettings(venueId, { reviewExtraQuestions: ['¿La atención?'] } as any)
    const { accessKey } = await venta()
    ;(venueHasFeatureAccess as jest.Mock).mockResolvedValueOnce(false)
    expect((await canSubmitReview(accessKey)).extraQuestions).toEqual([])
    expect((await canSubmitReview(accessKey)).extraQuestions).toEqual(['¿La atención?'])
  })

  it('la terminal calla cuando la caja que mandó el cobro dijo que ella pregunta', async () => {
    const requestId = randomUUID()
    await prisma.terminalPaymentRequest.create({
      data: {
        requestId,
        venueId,
        terminalId: 't1',
        status: 'COMPLETED',
        amountCents: 10000,
        posHandlesReview: true,
        expiresAt: new Date(),
      },
    })
    const { accessKey } = await venta({}, { method: 'CREDIT_CARD', terminalPaymentRequestId: requestId })
    expect((await canSubmitReview(accessKey, 'terminal')).canSubmit).toBe(false)
    expect((await canSubmitReview(accessKey, 'cliente')).canSubmit).toBe(true)
    await prisma.terminalPaymentRequest.deleteMany({ where: { venueId } })
  })
})
