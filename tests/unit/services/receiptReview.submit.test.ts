import { Prisma } from '@prisma/client'
import { submitReceiptReview } from '../../../src/services/tpv/receiptReview.tpv.service'

jest.mock('../../../src/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    digitalReceipt: { findUnique: jest.fn() },
    review: { findUnique: jest.fn(), create: jest.fn() },
  },
}))
jest.mock('../../../src/services/access/basePlan.service', () => ({ venueHasFeatureAccess: jest.fn() }))
jest.mock('../../../src/services/dashboard/badReviewNotification.service', () => ({
  shouldNotifyBadReview: jest.fn().mockResolvedValue({ shouldNotify: true }),
  getReviewContext: jest.fn().mockResolvedValue({}),
  sendBadReviewNotifications: jest.fn().mockResolvedValue(undefined),
}))

import prisma from '../../../src/utils/prismaClient'
import { firmarPreguntas } from '../../../src/utils/calificacion'
import { sendBadReviewNotifications } from '../../../src/services/dashboard/badReviewNotification.service'

const p = prisma as unknown as { digitalReceipt: { findUnique: jest.Mock }; review: { findUnique: jest.Mock; create: jest.Mock } }

describe('submitReceiptReview', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    p.digitalReceipt.findUnique.mockResolvedValue({ paymentId: 'p1', payment: { venue: { id: 'v1', name: 'Alberto' }, processedBy: null } })
    p.review.findUnique.mockResolvedValue(null)
    p.review.create.mockResolvedValue({ id: 'r1' })
  })

  it('desde el ticket queda como AVOQADO', async () => {
    await submitReceiptReview({ accessKey: 'k', overallRating: 4 })
    expect(p.review.create.mock.calls[0][0].data.source).toBe('AVOQADO')
  })

  it('contestada en el aparato queda como TPV, y el motivo le llega al gerente', async () => {
    await submitReceiptReview({ accessKey: 'k', overallRating: 2, comment: 'Tiempo de espera', fromDevice: true })
    expect(p.review.create.mock.calls[0][0].data).toMatchObject({ source: 'TPV', comment: 'Tiempo de espera' })
    expect(sendBadReviewNotifications).toHaveBeenCalledWith(expect.objectContaining({ rating: 2, comment: 'Tiempo de espera' }))
  })

  const visto = { principal: '¿El resultado?', extra: ['¿La atención?', '¿La puntualidad?'] }
  const guardado = () => p.review.create.mock.calls[0][0].data

  it('cada respuesta se guarda con el texto que leyó el cliente; la que no contestó, no', async () => {
    await submitReceiptReview({ accessKey: 'k', overallRating: 4, asked: firmarPreguntas('k', visto), answers: [null, 2] })
    expect(guardado()).toMatchObject({ question: '¿El resultado?', answers: { create: [{ question: '¿La puntualidad?', rating: 2 }] } })
  })

  it.each([
    ['sin comprobante (la terminal, las apps anteriores)', undefined],
    ['con el de otro ticket', firmarPreguntas('otro', visto)],
    ['con uno inventado', 'eyJ.x'],
  ])('%s: la principal vale y lo demás no se guarda', async (_caso, asked) => {
    await submitReceiptReview({ accessKey: 'k', overallRating: 4, asked, answers: [1, 1] })
    expect(guardado()).toMatchObject({ overallRating: 4, question: undefined, answers: { create: [] } })
  })

  it('ya calificada: el aparato la reconoce por su código', async () => {
    p.review.findUnique.mockResolvedValue({ id: 'r0' })
    await expect(submitReceiptReview({ accessKey: 'k', overallRating: 5 })).rejects.toMatchObject({
      statusCode: 400,
      code: 'REVIEW_ALREADY_SUBMITTED',
    })
  })

  it('dos a la vez: la que pierde contra la base contesta lo mismo, no un 500', async () => {
    p.review.create.mockRejectedValue(new Prisma.PrismaClientKnownRequestError('unique', { code: 'P2002', clientVersion: 'x' }))
    await expect(submitReceiptReview({ accessKey: 'k', overallRating: 2 })).rejects.toMatchObject({
      statusCode: 400,
      code: 'REVIEW_ALREADY_SUBMITTED',
    })
    expect(sendBadReviewNotifications).not.toHaveBeenCalled()
  })
})
