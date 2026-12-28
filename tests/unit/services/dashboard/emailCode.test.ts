import { requestEmailCodeSchema, verifyEmailCodeSchema } from '@/schemas/dashboard/auth.schema'

const challengeId = 'c123456789012345678901234'
const email = 'owner@example.com'

describe('código de acceso al panel', () => {
  it('normaliza el correo antes de aplicar los límites y exige intención', () => {
    expect(requestEmailCodeSchema.parse({ body: { email: ' Owner@EXAMPLE.com ', intent: 'signup' } }).body.email).toBe(email)
    expect(requestEmailCodeSchema.safeParse({ body: { email } }).success).toBe(false)
  })

  it('conserva ceros, exige seis cifras y descarta la identidad y el método declarados por el cliente', () => {
    const body = { email, challengeId, code: '001234' }
    expect(verifyEmailCodeSchema.parse({ body: { ...body, staffId: 'other', emailCodeLogin: true, password: 'ignored' } }).body).toEqual(
      body,
    )
    for (const code of ['12345', '1234567', '12345x', 123456]) {
      expect(verifyEmailCodeSchema.safeParse({ body: { ...body, code } }).success).toBe(false)
    }
  })
})
