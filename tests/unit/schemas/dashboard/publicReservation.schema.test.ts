import {
  cancelBodySchema,
  publicCreateReservationBodySchema,
  publicRescheduleBodySchema,
  rescheduleClassBodySchema,
} from '@/schemas/dashboard/reservation.schema'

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

// hz:ea4f509b:D2 (QA en navegador, 7-dic): la página manda el código de la reserva que tiene en pantalla. Si el validador lo tira, el
// SERVIDOR cree que es una página vieja y contesta 409 «tu reserva cambió» para siempre, aunque la página ya muestre la vigente.
describe('código de la reserva que la página VIO (expectedConfirmationCode)', () => {
  it('cancelar lo conserva', () => {
    expect(cancelBodySchema.parse({ reason: 'x', expectedConfirmationCode: 'RES-A348AR' })).toEqual({
      reason: 'x',
      expectedConfirmationCode: 'RES-A348AR',
    })
  })
  it('cambiar de clase lo conserva', () => {
    expect(publicRescheduleBodySchema.parse({ classSessionId: 'c1', expectedConfirmationCode: 'RES-A348AR' })).toEqual(
      expect.objectContaining({ expectedConfirmationCode: 'RES-A348AR' }),
    )
  })
  it('una página vieja que no lo manda sigue pasando, y uno vacío o enorme se rechaza', () => {
    expect(cancelBodySchema.safeParse({}).success).toBe(true)
    expect(cancelBodySchema.safeParse({ expectedConfirmationCode: '' }).success).toBe(false)
    expect(publicRescheduleBodySchema.safeParse({ classSessionId: 'c1', expectedConfirmationCode: 'x'.repeat(65) }).success).toBe(false)
  })
})

// hz:ea4f509b:D2 (dirección B): la llave del cambio de clase (opcional: lo publicado no la manda).
describe('llave del cambio de clase', () => {
  it.each([
    ['la página', publicRescheduleBodySchema],
    ['el panel', rescheduleClassBodySchema],
  ] as const)('%s la conserva; sin ella sigue pasando; vacía, corta, enorme o con otros signos se rechaza', (_quien, schema) => {
    const llave = '3f2b9c1e-7a4d-4e8b-9c2f-1a2b3c4d5e6f'
    expect(schema.parse({ classSessionId: 'c1', changeKey: llave })).toEqual(expect.objectContaining({ changeKey: llave }))
    expect(schema.safeParse({ classSessionId: 'c1' }).success).toBe(true)
    for (const mala of ['', 'corta', 'x'.repeat(101), 'llave con espacios']) {
      const r = schema.safeParse({ classSessionId: 'c1', changeKey: mala })
      expect(r.success).toBe(false)
      if (!r.success) expect(r.error.issues[0].message).toBe('La llave del cambio no es válida')
    }
  })
})
