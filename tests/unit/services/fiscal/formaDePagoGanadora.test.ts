import { formaDeclarada, formaGanadoraDeCobros } from '../../../../src/services/fiscal/formaDePagoGanadora'

/** hz:9509ef76:D2: la forma que el dueño comprobó con el comprobante del cliente manda sólo en lo que cobró una app. */
describe('formaDeclarada · forma de pago comprobada (hz:9509ef76:D2)', () => {
  const deRappi = (extra: Record<string, unknown> = {}) => ({
    method: 'OTHER' as const,
    processor: 'rappi',
    tenderSatFormaPago: null,
    tenderType: { satFormaPago: null, normalizedName: 'rappi', countsAsPhysicalCash: false },
    amount: 100,
    ...extra,
  })

  it('sin comprobar, lo cobrado en la app sigue saliendo 31', () => {
    expect(formaDeclarada(deRappi())).toBe('31')
  })
  it('comprobada con débito: 28', () => {
    expect(formaDeclarada(deRappi({ formaPagoComprobada: '28' }))).toBe('28')
  })
  it('comprobada con crédito manda aunque el cobro naciera con una forma congelada (la 31 que eligió el dueño)', () => {
    expect(formaDeclarada(deRappi({ tenderSatFormaPago: '31', formaPagoComprobada: '04' }))).toBe('04')
  })
  it('🔴 la 31 elegida manda aunque el tipo de pago «Rappi» del dueño diga crédito (Codex plan r1 #1)', () => {
    const conTipoEnCredito = { tenderType: { satFormaPago: '04', normalizedName: 'rappi', countsAsPhysicalCash: false } }
    expect(formaDeclarada(deRappi(conTipoEnCredito))).toBe('04')
    expect(formaDeclarada(deRappi({ ...conTipoEnCredito, formaPagoComprobada: '31' }))).toBe('31')
  })
  it('Uber Eats y DiDi Food también', () => {
    expect(formaDeclarada(deRappi({ processor: 'uber_eats', formaPagoComprobada: '04' }))).toBe('04')
    expect(formaDeclarada(deRappi({ processor: 'didi_food', formaPagoComprobada: '28' }))).toBe('28')
  })
  it('🔴 en un cobro que NO es de una app no cambia nada (aunque alguien escribiera el dato)', () => {
    const tarjeta = {
      method: 'CREDIT_CARD' as const,
      processor: 'blumon',
      tenderSatFormaPago: null,
      amount: 100,
      formaPagoComprobada: '28',
    }
    expect(formaDeclarada(tarjeta)).toBe(null)
    const efectivo = { method: 'CASH' as const, processor: null, tenderSatFormaPago: '01', amount: 100, formaPagoComprobada: '04' }
    expect(formaDeclarada(efectivo)).toBe('01')
  })
  it('la forma ganadora de la factura la toma', () => {
    expect(formaGanadoraDeCobros([deRappi({ formaPagoComprobada: '28' })]).forma).toBe('28')
  })
})
