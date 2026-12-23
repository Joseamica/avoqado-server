import { noAntesDe, vencimientoDesde } from '@/services/credits/vigenciaDesdePrimeraClase'

// hz:79185340:D6: los N días se cuentan desde el día del NEGOCIO de la primera clase y sirven todo el último día.
const MX = 'America/Mexico_City'

describe('vencimientoDesde', () => {
  it('sirve todo el día del vencimiento', () =>
    expect(vencimientoDesde(new Date('2027-01-15T15:00:00Z'), 30, MX).toISOString()).toBe('2027-02-15T05:59:59.999Z'))
  it('23:30 del negocio cuenta como ese día, no el siguiente', () =>
    expect(vencimientoDesde(new Date('2027-01-16T05:30:00Z'), 30, MX).toISOString()).toBe('2027-02-15T05:59:59.999Z'))
  it('con cambio de horario en medio termina a medianoche local', () =>
    expect(vencimientoDesde(new Date('2027-03-01T18:00:00Z'), 30, 'America/Tijuana').toISOString()).toBe('2027-04-01T06:59:59.999Z'))
})

describe('noAntesDe', () => {
  // 30 días desde la clase del 15-ene: sirve todo el 14-feb.
  const VENCE = new Date('2027-02-15T05:59:59.999Z')
  const uso = (iso: string) => ({ reservationId: null, hora: new Date(iso) })
  const ENE15 = uso('2027-01-15T15:00:00Z')
  const FEB12 = uso('2027-02-12T15:00:00Z')

  it('la última que hoy cabe manda: 30 días antes del 12-feb es el 13-ene', () =>
    expect(noAntesDe([ENE15, FEB12], VENCE, 30, MX)?.toISOString()).toBe('2027-01-13T06:00:00.000Z'))

  it('una que el estudio movió fuera no estorba', () =>
    expect(noAntesDe([ENE15, uso('2027-02-25T15:00:00Z')], VENCE, 30, MX)?.toISOString()).toBe('2026-12-16T06:00:00.000Z'))

  it('sin usos o sin vencimiento, cualquier fecha', () => {
    expect(noAntesDe([], VENCE, 30, MX)).toBeNull()
    expect(noAntesDe([ENE15, FEB12], null, 30, MX)).toBeNull()
  })

  it('las dos reglas coinciden: desde noAntesDe se alcanza el 12-feb y un milisegundo antes no', () => {
    const desde = noAntesDe([ENE15, FEB12], VENCE, 30, MX)!
    expect(FEB12.hora.getTime()).toBeLessThan(vencimientoDesde(desde, 30, MX).getTime())
    expect(FEB12.hora.getTime()).toBeGreaterThanOrEqual(vencimientoDesde(new Date(desde.getTime() - 1), 30, MX).getTime())
  })
})
