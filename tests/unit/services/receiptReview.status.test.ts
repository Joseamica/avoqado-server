import { canSubmitReview } from '../../../src/services/tpv/receiptReview.tpv.service'

jest.mock('../../../src/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    digitalReceipt: { findUnique: jest.fn() },
    venueSettings: { findUnique: jest.fn() },
  },
}))
jest.mock('../../../src/services/access/basePlan.service', () => ({
  venueHasFeatureAccess: jest.fn(),
}))

import prisma from '../../../src/utils/prismaClient'
import { venueHasFeatureAccess } from '../../../src/services/access/basePlan.service'

const mockedPrisma = prisma as unknown as {
  digitalReceipt: { findUnique: jest.Mock }
  venueSettings: { findUnique: jest.Mock }
}
const mockedFeature = venueHasFeatureAccess as jest.Mock

describe('canSubmitReview status extension', () => {
  beforeEach(() => jest.clearAllMocks())

  it('returns reviewsEnabled=true + normalized googleReviewUrl for a PRO venue with a Place ID', async () => {
    mockedPrisma.digitalReceipt.findUnique.mockResolvedValue({
      paymentId: 'p1',
      payment: { venue: { id: 'v1', name: 'Alberto' }, review: null },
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
      payment: { venue: { id: 'v1', name: 'Alberto' }, review: null },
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
      payment: { venue: { id: 'v1', name: 'Alberto', type: 'RESTAURANT' }, review: null },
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
      payment: { venue: { id: 'v1', name: 'Alberto' }, review: null },
    })
    mockedFeature.mockResolvedValue(true)
    mockedPrisma.venueSettings.findUnique.mockResolvedValue({ googleReviewLink: 'ChIJvenuepropio123' })

    const r = await canSubmitReview('key-1')
    expect(r.googleReviewUrl).toBe('https://search.google.com/local/writereview?placeid=ChIJvenuepropio123')
  })

  it('keeps canSubmit=false when a review already exists', async () => {
    mockedPrisma.digitalReceipt.findUnique.mockResolvedValue({
      paymentId: 'p1',
      payment: { venue: { id: 'v1', name: 'Alberto' }, review: { id: 'r1' } },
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
        payment: { venue: { id: 'v1', name: 'Alberto', type: 'RESTAURANT', ...venue }, review },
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
})
