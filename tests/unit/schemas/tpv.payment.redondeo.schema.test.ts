import { recordMobileFastPaymentBodySchema, recordPaymentBodySchema } from '@/schemas/tpv.schema'

// Redondeo de efectivo (Task 3): `/mobile/…/fast` tiene su propio esquema con los dos campos DENTRO de `body` (validateRequest
// reemplaza el cuerpo con lo validado). La ruta de la TPV sigue con el compartido, que los descarta.
const efectivo = {
  venueId: 'cmn3acoxt000mn227k1vdgj95',
  amount: 3992,
  tip: 0,
  status: 'COMPLETED',
  method: 'CASH',
  source: 'TPV',
  splitType: 'FULLPAYMENT',
  staffId: 'staff-1',
  paidProductsId: [],
  currency: 'MXN',
}

describe('esquema de /fast · redondeo de efectivo', () => {
  it('el móvil conserva cashRoundingCents y cashRoundingMode', () => {
    const body = recordMobileFastPaymentBodySchema.parse({ body: { ...efectivo, cashRoundingCents: 8, cashRoundingMode: 'UP' } })
      .body as any
    expect(body).toMatchObject({ amount: 3992, cashRoundingCents: 8, cashRoundingMode: 'UP' })
  })

  it('el de la TPV los descarta', () => {
    const body = recordPaymentBodySchema.parse({ body: { ...efectivo, cashRoundingCents: 8, cashRoundingMode: 'UP' } }).body as any
    expect(body.cashRoundingCents).toBeUndefined()
    expect(body.cashRoundingMode).toBeUndefined()
  })

  it.each([
    ['r con decimales', { cashRoundingCents: 8.5, cashRoundingMode: 'UP' }],
    ['|r| > 49', { cashRoundingCents: 50, cashRoundingMode: 'UP' }],
    ['modo desconocido', { cashRoundingCents: 8, cashRoundingMode: 'HALF' }],
  ])('el móvil rechaza %s', (_c, extra) => {
    expect(recordMobileFastPaymentBodySchema.safeParse({ body: { ...efectivo, ...extra } }).success).toBe(false)
  })

  it('el móvil conserva las reglas del compartido (method y tenderTypeId no van juntos; efectivo sin cuenta de comercio)', () => {
    expect(
      recordMobileFastPaymentBodySchema.safeParse({ body: { ...efectivo, tenderTypeId: 'cmn3acoxt000mn227k1vdgj96', tenderRevision: 1 } })
        .success,
    ).toBe(false)
    expect(
      recordMobileFastPaymentBodySchema.safeParse({ body: { ...efectivo, merchantAccountId: 'cmn3acoxt000mn227k1vdgj97' } }).success,
    ).toBe(false)
  })
})
