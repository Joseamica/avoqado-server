import { canSubmitReview } from '../../../src/services/tpv/receiptReview.tpv.service'

jest.mock('../../../src/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    digitalReceipt: { findUnique: jest.fn() },
    venueSettings: { findUnique: jest.fn() },
    terminalPaymentRequest: { findUnique: jest.fn() },
  },
}))
jest.mock('../../../src/services/access/basePlan.service', () => ({
  venueHasFeatureAccess: jest.fn(),
}))

import prisma from '../../../src/utils/prismaClient'
import { leerPreguntas } from '../../../src/utils/calificacion'
import { venueHasFeatureAccess } from '../../../src/services/access/basePlan.service'

const mockedPrisma = prisma as unknown as {
  digitalReceipt: { findUnique: jest.Mock }
  venueSettings: { findUnique: jest.Mock }
  terminalPaymentRequest: { findUnique: jest.Mock }
}
const mockedFeature = venueHasFeatureAccess as jest.Mock

const venta = { source: 'AVOQADO_ANDROID', type: 'DINE_IN', createdAt: new Date(), tableId: null, reservation: null, items: [] }
const cobro = { method: 'CREDIT_CARD', terminalPaymentRequestId: null, order: venta }

describe('canSubmitReview status extension', () => {
  beforeEach(() => jest.clearAllMocks())

  it('returns reviewsEnabled=true + normalized googleReviewUrl for a PRO venue with a Place ID', async () => {
    mockedPrisma.digitalReceipt.findUnique.mockResolvedValue({
      paymentId: 'p1',
      payment: { ...cobro, venue: { id: 'v1', name: 'Alberto' }, review: null },
    })
    mockedFeature.mockResolvedValue(true)
    mockedPrisma.venueSettings.findUnique.mockResolvedValue({ googleReviewLink: 'ChIJ12345abc' })

    const r = await canSubmitReview('key-1')
    expect(r.canSubmit).toBe(true)
    expect(r.reviewsEnabled).toBe(true)
    expect(r.googleReviewUrl).toBe('https://search.google.com/local/writereview?placeid=ChIJ12345abc')
  })

  it('returns reviewsEnabled=false + null url for a FREE venue', async () => {
    mockedPrisma.digitalReceipt.findUnique.mockResolvedValue({
      paymentId: 'p1',
      payment: { ...cobro, venue: { id: 'v1', name: 'Alberto' }, review: null },
    })
    mockedFeature.mockResolvedValue(false)
    mockedPrisma.venueSettings.findUnique.mockResolvedValue({ googleReviewLink: 'ChIJ12345abc' })

    const r = await canSubmitReview('key-1')
    expect(r.reviewsEnabled).toBe(false)
    expect(r.googleReviewUrl).toBeNull()
  })

  // Founder, 25-dic-2026: sin liga propia ya no se manda al Google de Avoqado (antes, 6-jul-2026).
  it.each([
    ['sin renglón de ajustes', null],
    ['con la liga vacía', { googleReviewLink: null }],
  ])('un negocio Pro %s no manda a ningún Google', async (_caso, ajustes) => {
    mockedPrisma.digitalReceipt.findUnique.mockResolvedValue({
      paymentId: 'p1',
      payment: { ...cobro, venue: { id: 'v1', name: 'Alberto', type: 'RESTAURANT' }, review: null },
    })
    mockedFeature.mockResolvedValue(true)
    mockedPrisma.venueSettings.findUnique.mockResolvedValue(ajustes)

    const r = await canSubmitReview('key-1')
    expect(r.reviewsEnabled).toBe(true)
    expect(r.googleReviewUrl).toBeNull()
  })

  it('usa la liga del negocio', async () => {
    mockedPrisma.digitalReceipt.findUnique.mockResolvedValue({
      paymentId: 'p1',
      payment: { ...cobro, venue: { id: 'v1', name: 'Alberto' }, review: null },
    })
    mockedFeature.mockResolvedValue(true)
    mockedPrisma.venueSettings.findUnique.mockResolvedValue({ googleReviewLink: 'ChIJvenuepropio123' })

    const r = await canSubmitReview('key-1')
    expect(r.googleReviewUrl).toBe('https://search.google.com/local/writereview?placeid=ChIJvenuepropio123')
  })

  it('keeps canSubmit=false when a review already exists', async () => {
    mockedPrisma.digitalReceipt.findUnique.mockResolvedValue({
      paymentId: 'p1',
      payment: { ...cobro, venue: { id: 'v1', name: 'Alberto' }, review: { id: 'r1' } },
    })
    mockedFeature.mockResolvedValue(true)
    mockedPrisma.venueSettings.findUnique.mockResolvedValue({ googleReviewLink: null })

    const r = await canSubmitReview('key-1')
    expect(r.canSubmit).toBe(false)
    expect(r.reason).toBe('Review already submitted')
    expect(r.reviewsEnabled).toBe(true)
  })

  describe('lo que la pantalla necesita para preguntar', () => {
    const ticket = (venue: object, review: object | null = null) =>
      mockedPrisma.digitalReceipt.findUnique.mockResolvedValue({
        paymentId: 'p1',
        payment: { ...cobro, venue: { id: 'v1', name: 'Alberto', type: 'RESTAURANT', ...venue }, review },
      })

    it('con Pro, la pregunta del dueño', async () => {
      ticket({})
      mockedFeature.mockResolvedValue(true)
      mockedPrisma.venueSettings.findUnique.mockResolvedValue({ googleReviewLink: null, reviewQuestion: '¿Qué tal tu mesa?' })
      expect((await canSubmitReview('key-1')).question).toBe('¿Qué tal tu mesa?')
    })

    it('sin Pro, la pregunta guardada no sale (founder, 25-dic-2026: «En Pro»)', async () => {
      ticket({})
      mockedFeature.mockResolvedValue(false)
      mockedPrisma.venueSettings.findUnique.mockResolvedValue({ googleReviewLink: null, reviewQuestion: '¿Qué tal tu mesa?' })
      expect((await canSubmitReview('key-1')).question).toBeNull()
    })

    it('los motivos salen aunque el negocio esté en Gratis: el aparato pregunta igual', async () => {
      ticket({ type: 'SALON' })
      mockedFeature.mockResolvedValue(false)
      mockedPrisma.venueSettings.findUnique.mockResolvedValue(null)
      expect((await canSubmitReview('key-1')).reasons).toEqual(['Tiempo de espera', 'Atención', 'Servicio', 'Otro'])
    })

    it('dice con cuánto calificó, para ofrecerle Google a quien ya dio 5 en el aparato', async () => {
      ticket({}, { id: 'r1', overallRating: 5 })
      mockedFeature.mockResolvedValue(true)
      mockedPrisma.venueSettings.findUnique.mockResolvedValue(null)
      const r = await canSubmitReview('key-1')
      expect(r.canSubmit).toBe(false)
      expect(r.submittedRating).toBe(5)
    })
  })

  describe('según la pantalla que pregunta (hz:736a17d8:D1)', () => {
    const ticket = (pago: object = {}, type = 'SALON') =>
      mockedPrisma.digitalReceipt.findUnique.mockResolvedValue({
        paymentId: 'p1',
        payment: { ...cobro, ...pago, venue: { id: 'v1', name: 'Alberto', type }, review: null },
      })
    beforeEach(() => {
      mockedFeature.mockResolvedValue(true)
      mockedPrisma.venueSettings.findUnique.mockResolvedValue({
        googleReviewLink: null,
        reviewQuestion: '¿El resultado?',
        reviewExtraQuestions: ['¿La atención?'],
      })
    })

    it('la pantalla del cliente y el ticket traen todas, con el comprobante de lo que se mostró', async () => {
      ticket()
      for (const pantalla of ['cliente', undefined] as const) {
        const r = await canSubmitReview('key-1', pantalla)
        expect(r).toMatchObject({ canSubmit: true, question: '¿El resultado?', extraQuestions: ['¿La atención?'] })
        expect(leerPreguntas(r.asked, 'key-1')).toEqual({ principal: '¿El resultado?', extra: ['¿La atención?'] })
      }
    })

    it('la terminal, sólo la principal; y sin comprobante, porque ella no lee la del dueño', async () => {
      ticket()
      expect(await canSubmitReview('key-1', 'terminal')).toMatchObject({ canSubmit: true, extraQuestions: [], asked: null })
    })

    it('la terminal calla si la caja que cobró se encarga', async () => {
      ticket({ terminalPaymentRequestId: 'req-1' })
      mockedPrisma.terminalPaymentRequest.findUnique.mockResolvedValue({ posHandlesReview: true })
      expect(await canSubmitReview('key-1', 'terminal')).toMatchObject({ canSubmit: false, reason: 'Not asked on this screen' })
      expect(mockedPrisma.terminalPaymentRequest.findUnique).toHaveBeenCalledWith(
        expect.objectContaining({ where: { requestId: 'req-1' } }),
      )

      mockedPrisma.terminalPaymentRequest.findUnique.mockResolvedValue({ posHandlesReview: null })
      expect((await canSubmitReview('key-1', 'terminal')).canSubmit).toBe(true)
    })

    it('en la caja no se pregunta por una mesa; su ticket sí', async () => {
      ticket({ order: { ...venta, tableId: 't1', table: { isTabSlot: false } } }, 'RESTAURANT')
      expect((await canSubmitReview('key-1', 'cliente')).canSubmit).toBe(false)
      expect((await canSubmitReview('key-1')).canSubmit).toBe(true)
    })

    it('una cuenta con nombre («Sin mesa») sí pregunta: por dentro usa una ficha, pero el cliente paga en la caja', async () => {
      ticket({ order: { ...venta, tableId: 'ficha-1', table: { isTabSlot: true } } }, 'BAR')
      expect((await canSubmitReview('key-1', 'cliente')).canSubmit).toBe(true)
    })

    it('la misma pregunta no sale dos veces, aunque el dueño haya guardado la principal después', async () => {
      ticket()
      mockedPrisma.venueSettings.findUnique.mockResolvedValue({
        googleReviewLink: null,
        reviewQuestion: '¿La Atención?',
        reviewExtraQuestions: ['¿La atención?', '¿El precio?'],
      })
      const r = await canSubmitReview('key-1', 'cliente')
      expect(r.extraQuestions).toEqual(['¿El precio?'])
      expect(leerPreguntas(r.asked, 'key-1')).toEqual({ principal: '¿La Atención?', extra: ['¿El precio?'] })
    })

    it('tampoco la de fábrica: con la principal vacía, quien lee ve «¿Cómo te atendimos?»', async () => {
      ticket()
      mockedPrisma.venueSettings.findUnique.mockResolvedValue({
        googleReviewLink: null,
        reviewQuestion: null,
        reviewExtraQuestions: ['¿Cómo te atendimos?', '¿El precio?'],
      })
      expect(await canSubmitReview('key-1', 'cliente')).toMatchObject({ question: null, extraQuestions: ['¿El precio?'] })
    })

    it('sin Pro, las guardadas no salen', async () => {
      ticket()
      mockedFeature.mockResolvedValue(false)
      const r = await canSubmitReview('key-1', 'cliente')
      expect(r).toMatchObject({ canSubmit: true, question: null, extraQuestions: [] })
      expect(leerPreguntas(r.asked, 'key-1')).toEqual({ principal: null, extra: [] })
    })
  })
})
