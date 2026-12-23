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

const MOVIDA = new Date('2026-12-08T18:00:00Z')
const AHORA = new Date('2026-12-09T10:00:00Z')
const EMPIEZA = new Date('2026-12-09T16:00:00Z') // faltan 6 h

describe('politicaDeCancelacionDeLaReserva', () => {
  it('sin cambio del estudio, es la política del negocio tal cual', () => {
    expect(politicaDeCancelacionDeLaReserva(DEL_NEGOCIO, { classTimeChangedAt: null, startsAt: EMPIEZA }, AHORA)).toBe(DEL_NEGOCIO)
    expect(politicaDeCancelacionDeLaReserva(DEL_NEGOCIO, { startsAt: EMPIEZA }, AHORA)).toBe(DEL_NEGOCIO)
  })

  it('con la clase movida por el estudio: créditos completos, sin retener depósito y en línea hasta que empiece', () => {
    const p = politicaDeCancelacionDeLaReserva(DEL_NEGOCIO, { classTimeChangedAt: MOVIDA, startsAt: EMPIEZA }, AHORA)
    expect(p).toEqual({ ...DEL_NEGOCIO, creditRefundMode: 'ALWAYS', forfeitDeposit: false, minHoursBeforeStart: 0 })
  })

  // Codex r1 #4: RECEPCIÓN cancela el lugar de quien no llegó, con la clase ya empezada: rige la política del negocio.
  it('ya empezada la clase, la marca no vale: política del negocio', () => {
    expect(politicaDeCancelacionDeLaReserva(DEL_NEGOCIO, { classTimeChangedAt: MOVIDA, startsAt: EMPIEZA }, EMPIEZA)).toBe(DEL_NEGOCIO)
    expect(
      politicaDeCancelacionDeLaReserva(DEL_NEGOCIO, { classTimeChangedAt: MOVIDA, startsAt: EMPIEZA }, new Date('2026-12-09T17:00:00Z')),
    ).toBe(DEL_NEGOCIO)
  })

  // Codex r1 #7: «Sin mínimo» (null) deja cancelar en línea aun ya empezada; la marca no la endurece a 0 h.
  it('si el negocio no pone mínimo, sigue sin mínimo', () => {
    const p = politicaDeCancelacionDeLaReserva(
      { ...DEL_NEGOCIO, minHoursBeforeStart: null },
      { classTimeChangedAt: MOVIDA, startsAt: EMPIEZA },
      AHORA,
    )
    expect(p.minHoursBeforeStart).toBeNull()
    expect(p.creditRefundMode).toBe('ALWAYS')
  })

  it('respeta lo que el negocio no deja hacer en línea', () => {
    const p = politicaDeCancelacionDeLaReserva(
      { ...DEL_NEGOCIO, allowCustomerCancel: false, allowCustomerReschedule: false },
      { classTimeChangedAt: MOVIDA, startsAt: EMPIEZA },
      AHORA,
    )
    expect(p.allowCustomerCancel).toBe(false)
    expect(p.allowCustomerReschedule).toBe(false)
  })
})
