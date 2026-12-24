/** hz:be9ff982:D1 — la proyección que lee la clienta, en los bordes que la base casi no alcanza (dos lecturas que no son del mismo instante). */
import { estadoPublicoDeAlLlegar, sigueEnEspera } from '@/services/online-ordering/card/estadoPublico'

const HORA = new Date('2026-12-24T18:00:00.000Z')
const o = (mas: object = {}) => ({
  status: 'AWAITING_ARRIVAL' as const,
  salidaDeReservaId: null,
  pickupDeadlineAt: HORA,
  charge: { status: 'CAPTURED' as const },
  ...mas,
})
const NADA = { refundRequestedAt: null, refundedAt: null }

describe('estadoPublicoDeAlLlegar', () => {
  it('vence en su hora exacta, como en la lista de la caja', () => {
    const vencido = (ms: number) => estadoPublicoDeAlLlegar(o(), new Date(HORA.getTime() + ms)).alLlegar?.vencido
    expect([vencido(-1), vencido(0), vencido(1)]).toEqual([false, true, true])
  })

  it('sin hora de recogida, de una clase o ya entregado: sólo su estado, nunca el interno', () => {
    expect(estadoPublicoDeAlLlegar(o({ pickupDeadlineAt: null }), HORA)).toEqual({ status: 'ACCEPTED' })
    expect(estadoPublicoDeAlLlegar(o({ salidaDeReservaId: 'r1' }), HORA)).toEqual({ status: 'ACCEPTED' })
    expect(estadoPublicoDeAlLlegar(o({ status: 'COMPLETED' }), HORA)).toEqual({ status: 'COMPLETED' })
  })
})

describe('sigueEnEspera', () => {
  const alLlegar = { pagado: true, valeHasta: HORA.toISOString(), vencido: false }

  it('sólo pagado, vigente y sin devolución; cada cosa por sí sola lo quita', () => {
    expect(sigueEnEspera(alLlegar, NADA)).toBe(true)
    expect(sigueEnEspera({ ...alLlegar, pagado: false }, NADA)).toBe(false)
    expect(sigueEnEspera({ ...alLlegar, vencido: true }, NADA)).toBe(false)
    expect(sigueEnEspera(alLlegar, { ...NADA, refundRequestedAt: HORA })).toBe(false)
    expect(sigueEnEspera(alLlegar, { ...NADA, refundedAt: HORA })).toBe(false)
  })

  it('el que no trae alLlegar (el de la salida de una clase) queda igual', () => {
    expect(sigueEnEspera(undefined, { refundRequestedAt: HORA, refundedAt: HORA })).toBe(true)
  })
})
