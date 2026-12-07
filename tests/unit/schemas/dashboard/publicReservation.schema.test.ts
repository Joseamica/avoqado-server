import { publicCreateReservationBodySchema } from '@/schemas/dashboard/reservation.schema'

describe('public reservation return URL wire contract', () => {
  const validAppointment = {
    startsAt: '2026-08-01T15:00:00.000Z',
    endsAt: '2026-08-01T16:00:00.000Z',
    duration: 60,
    guestName: 'Ana',
  }

  it('preserves bounded return URL candidates for the controller allowlist', () => {
    const parsed = publicCreateReservationBodySchema.parse({
      ...validAppointment,
      successUrl: 'javascript:alert(1)',
      cancelUrl: 'https://book.avoqado.io/return',
    })

    expect(parsed).toEqual(
      expect.objectContaining({
        successUrl: 'javascript:alert(1)',
        cancelUrl: 'https://book.avoqado.io/return',
      }),
    )
  })

  it('rejects unbounded return URL payloads before they reach URL parsing', () => {
    expect(
      publicCreateReservationBodySchema.safeParse({
        ...validAppointment,
        successUrl: `https://book.avoqado.io/${'a'.repeat(2049)}`,
      }).success,
    ).toBe(false)
  })
})

// hz:cf6cbc51:D1 r4 #9: lo que la clienta vio para pagar en la cita viaja sin tope (un grupo grande puede deber más de $10 millones
// en el local y la cotización ya se lo enseñó); sigue sin aceptar negativos.
describe('importes que la clienta vio (D1)', () => {
  const cita = { startsAt: '2026-08-01T15:00:00.000Z', endsAt: '2026-08-01T16:00:00.000Z', duration: 60, guestName: 'Ana' }
  it('acepta $20,000,000 a pagar en la cita y rechaza un negativo', () => {
    expect(publicCreateReservationBodySchema.safeParse({ ...cita, aPagarEnLaCitaEsperado: 20_000_000 }).success).toBe(true)
    expect(publicCreateReservationBodySchema.safeParse({ ...cita, aPagarEnLaCitaEsperado: -1 }).success).toBe(false)
  })
})
