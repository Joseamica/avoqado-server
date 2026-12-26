// hz:0e9fdf20:D4 · qué se le pregunta a una persona al cancelar una cita con depósito pagado, y qué se hace con lo que contestó.
import { decisionAlCancelar, leerDecision, opcionesAlCancelar } from '@/services/reservation/decisionDelDeposito'

const AHORA = new Date('2026-12-25T18:00:00Z')
const enHoras = (n: number, depositProcessorRef: string | null = 'pi_1') => ({
  startsAt: new Date(AHORA.getTime() + n * 3_600_000),
  depositProcessorRef,
})
/** «Cancelar con al menos 2 h», con «Perder depósito al cancelar» prendido o apagado. */
const plazo = (forfeitDeposit: boolean, minHoursBeforeStart: number | null = 2) => ({ forfeitDeposit, minHoursBeforeStart })

describe('opcionesAlCancelar', () => {
  it.each<[string, number, boolean, string[]]>([
    ['faltan 5 h, ajuste prendido', 5, true, []],
    ['faltan 2 h exactas, prendido', 2, true, []],
    ['falta 1 h, prendido', 1, true, ['REFUND', 'KEEP']],
    ['falta 1 h, apagado', 1, false, []],
    ['empieza en este instante, apagado', 0, false, ['REFUND', 'KEEP', 'SETTLED']],
    ['empezó hace 1 h, prendido', -1, true, ['REFUND', 'KEEP', 'SETTLED']],
    ['empezó hace 1 h, apagado', -1, false, ['REFUND', 'KEEP', 'SETTLED']],
  ])('%s', (_caso, horas, prendido, opciones) => {
    expect(opcionesAlCancelar(enHoras(horas), plazo(prendido), AHORA)).toEqual(opciones)
  })

  it('prendido y sin plazo: antes de empezar nunca es tarde', () => {
    expect(opcionesAlCancelar(enHoras(0.1), plazo(true, null), AHORA)).toEqual([])
  })

  it('sin depositProcessorRef nunca ofrece devolver', () => {
    expect(opcionesAlCancelar(enHoras(5, null), plazo(true), AHORA)).toEqual(['KEEP'])
    expect(opcionesAlCancelar(enHoras(1, null), plazo(true), AHORA)).toEqual(['KEEP'])
    expect(opcionesAlCancelar(enHoras(-1, null), plazo(true), AHORA)).toEqual(['KEEP', 'SETTLED'])
  })
})

describe('decisionAlCancelar', () => {
  const decide = (horas: number, dicha?: Parameters<typeof decisionAlCancelar>[3], ref?: string | null) =>
    decisionAlCancelar(enHoras(horas, ref), plazo(true), AHORA, dicha)

  it('sin respuesta: se devuelve sólo si no había que preguntar', () => {
    expect([5, 1, -1].map(h => decide(h))).toEqual(['REFUND', null, null])
    expect(decide(5, undefined, null)).toBeNull()
  })

  it('devolver siempre vale', () => {
    expect([5, 1, -1].map(h => decide(h, 'REFUND'))).toEqual(['REFUND', 'REFUND', 'REFUND'])
  })

  it('quedárselo o «ya se le descontó» que hoy no aplica no decide nada: tampoco devolver', () => {
    expect([5, 1, -1].map(h => decide(h, 'KEEP'))).toEqual([null, 'KEEP', 'KEEP'])
    expect([5, 1, -1].map(h => decide(h, 'SETTLED'))).toEqual([null, null, 'SETTLED'])
  })
})

describe('leerDecision', () => {
  it.each([
    ['KEEP', 'KEEP'],
    ['keep', undefined],
    [1, undefined],
    [{}, undefined],
    [null, undefined],
    ['NO_SHOW', undefined],
  ])('%p → %p', (llega, entiende) => {
    expect(leerDecision(llega)).toBe(entiende)
  })
})
