import { receiptReviewSchema } from '@/schemas/public/receiptReview.schema'

const manda = (body: unknown) => receiptReviewSchema.safeParse({ params: { accessKey: 'k' }, body })

describe('POST /public/receipt/:accessKey/review', () => {
  it.each([1, 5])('acepta %i estrellas', n => expect(manda({ overallRating: n }).success).toBe(true))
  // 4.5 pasaba y reventaba contra la columna entera (500).
  it.each([0, 6, 4.5, '5', undefined])('rechaza %p con un texto en español', n => {
    const r = manda({ overallRating: n })
    expect(r.success).toBe(false)
    if (!r.success) expect(r.error.issues[0].message).toBe('Elige de 1 a 5 estrellas.')
  })
  it('lo que ya mandaba el ticket sigue pasando', () => {
    expect(manda({ overallRating: 3, comment: 'Tardaron', customerName: '', customerEmail: null }).success).toBe(true)
  })
  it('el comentario tiene tope', () => {
    expect(manda({ overallRating: 3, comment: 'a'.repeat(1000) }).success).toBe(true)
    expect(manda({ overallRating: 3, comment: 'a'.repeat(1001) }).success).toBe(false)
  })
})
