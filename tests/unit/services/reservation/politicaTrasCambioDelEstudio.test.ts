/**
 * hz:6ecaa6e1:D2 — si el ESTUDIO movió la hora de la clase después de que ella reservó, cancelarla o cambiarla no le cuesta a la
 * clienta hasta que la clase empiece: se devuelven sus créditos completos, no se retiene su depósito y el plazo para hacerlo en
 * línea se estira hasta el inicio. Lo demás del negocio (si deja cancelar en línea, si deja cambiar) se respeta.
 */
import { politicaDeCancelacionDeLaReserva } from '@/services/reservation/politicaTrasCambioDelEstudio'

const DEL_NEGOCIO = {
  allowCustomerCancel: true,
  minHoursBeforeStart: 2,
  forfeitDeposit: true,
  noShowFeePercent: 50,
  creditRefundMode: 'TIME_BASED' as const,
  creditFreeRefundHoursBefore: 12,
  creditLateRefundPercent: 0,
  creditNoShowRefund: false,
  allowCustomerReschedule: true,
}

describe('politicaDeCancelacionDeLaReserva', () => {
  it('sin cambio del estudio, es la política del negocio tal cual', () => {
    expect(politicaDeCancelacionDeLaReserva(DEL_NEGOCIO, { classTimeChangedAt: null })).toBe(DEL_NEGOCIO)
    expect(politicaDeCancelacionDeLaReserva(DEL_NEGOCIO, {})).toBe(DEL_NEGOCIO)
  })

  it('con la clase movida por el estudio: créditos completos, sin retener depósito y en línea hasta que empiece', () => {
    const p = politicaDeCancelacionDeLaReserva(DEL_NEGOCIO, { classTimeChangedAt: new Date('2026-12-08T18:00:00Z') })
    expect(p).toEqual({ ...DEL_NEGOCIO, creditRefundMode: 'ALWAYS', forfeitDeposit: false, minHoursBeforeStart: 0 })
  })

  it('respeta lo que el negocio no deja hacer en línea', () => {
    const p = politicaDeCancelacionDeLaReserva(
      { ...DEL_NEGOCIO, allowCustomerCancel: false, allowCustomerReschedule: false },
      { classTimeChangedAt: new Date('2026-12-08T18:00:00Z') },
    )
    expect(p.allowCustomerCancel).toBe(false)
    expect(p.allowCustomerReschedule).toBe(false)
  })
})
