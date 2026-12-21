import type { HorarioSemanal } from '@/services/delivery-channels/core/deliveryHours.service'
import { ventanaDeSalida } from '@/services/online-ordering/salida/ventanaDeSalida'

// Shake al salir de clase (hz:a5bfc2b4:D1): ¿la barra sirve para la salida de esta clase?
const MX = 'America/Mexico_City' // UTC-6 todo el año
const todosLosDias = (...franjas: Array<[string, string]>): HorarioSemanal => {
  const dia = { enabled: true, ranges: franjas.map(([open, close]) => ({ open, close })) }
  return { monday: dia, tuesday: dia, wednesday: dia, thursday: dia, friday: dia, saturday: dia, sunday: dia }
}
const BARRA = todosLosDias(['07:00', '21:00'])

/** Martes 22-dic-2026 a esa hora de pared en CDMX; con `masDias` 1, el miércoles. */
const mx = (hhmm: string, masDias = 0) => new Date(`2026-12-${22 + masDias}T${hhmm}:00-06:00`)
const ventana = (empieza: Date, salida: Date, o: { hours?: HorarioSemanal | null; prepMinutes?: number } = {}) =>
  ventanaDeSalida({ hours: BARRA, timezone: MX, prepMinutes: 15, ...o, empieza, salida })

describe('ventanaDeSalida', () => {
  it('clase 8:00–9:00, prep 15 → prepararDesde 8:45, cierre 21:00', () => {
    expect(ventana(mx('08:00'), mx('09:00'))).toEqual({ prepararDesde: mx('08:45'), cierre: mx('21:00') })
  })

  it('prep 90 y clase de 60 → prepararDesde = empieza (nunca antes de que entre a clase)', () => {
    expect(ventana(mx('08:00'), mx('09:00'), { prepMinutes: 90 })?.prepararDesde).toEqual(mx('08:00'))
  })

  describe('la barra tiene que estar abierta de 10 min antes de la clase a 30 min después de la salida', () => {
    it('clase 7:05 con barra desde las 7:00 → null (no alcanza a pagar antes); a las 7:10 justas sí', () => {
      expect(ventana(mx('07:05'), mx('08:05'))).toBeNull()
      expect(ventana(mx('07:10'), mx('08:10'))).not.toBeNull()
    })

    it('barra desde 8:30 y clase 8:00–9:00 → null', () => {
      expect(ventana(mx('08:00'), mx('09:00'), { hours: todosLosDias(['08:30', '21:00']) })).toBeNull()
    })

    it('salida 20:45 → null (no quedan 30 min después); a las 20:30 justas sí', () => {
      expect(ventana(mx('19:45'), mx('20:45'))).toBeNull()
      expect(ventana(mx('19:30'), mx('20:30'))?.cierre).toEqual(mx('21:00'))
    })

    it('sin horario → null', () => {
      expect(ventana(mx('08:00'), mx('09:00'), { hours: null })).toBeNull()
    })
  })

  describe('en UNA sola franja', () => {
    const PARTIDO = todosLosDias(['07:00', '12:00'], ['16:00', '21:00'])

    it('horario partido: clase 11:15–12:15 → null; clase 8:00–9:00 → cierre 12:00', () => {
      expect(ventana(mx('11:15'), mx('12:15'), { hours: PARTIDO })).toBeNull()
      expect(ventana(mx('08:00'), mx('09:00'), { hours: PARTIDO })?.cierre).toEqual(mx('12:00'))
    })

    it('horario partido: entra en la mañana y sale con la barra de la tarde abierta → null (cerró en medio)', () => {
      expect(ventana(mx('11:00'), mx('16:30'), { hours: PARTIDO })).toBeNull()
    })

    it('franjas pegadas (07–13 y 13–21) cuentan como una: clase 12:15–13:15 → cierre 21:00', () => {
      expect(ventana(mx('12:15'), mx('13:15'), { hours: todosLosDias(['07:00', '13:00'], ['13:00', '21:00']) })?.cierre).toEqual(
        mx('21:00'),
      )
    })
  })

  describe('de noche', () => {
    it('franja 18:00–02:00: clase 23:30–00:30 → cierre 02:00 del día siguiente', () => {
      expect(ventana(mx('23:30'), mx('00:30', 1), { hours: todosLosDias(['18:00', '02:00']) })).toEqual({
        prepararDesde: mx('00:15', 1),
        cierre: mx('02:00', 1),
      })
    })

    it('franja 18:00–05:00: clase 2:50–3:50 → null (el corte de las 4:00 cae antes de que recoja); 1:50–2:50 sí', () => {
      const noche = todosLosDias(['18:00', '05:00'])
      expect(ventana(mx('02:50'), mx('03:50'), { hours: noche })).toBeNull()
      expect(ventana(mx('01:50'), mx('02:50'), { hours: noche })?.cierre).toEqual(mx('05:00'))
    })

    it('franja 18:00–05:00, en el límite: clase 2:30–3:30, que recoge hasta las 4:00 en punto → null; un minuto antes, sí', () => {
      const noche = todosLosDias(['18:00', '05:00'])
      expect(ventana(mx('02:30'), mx('03:30'), { hours: noche })).toBeNull()
      expect(ventana(mx('02:29'), mx('03:29'), { hours: noche })?.cierre).toEqual(mx('05:00'))
    })

    it('el corte se mide desde que se prepara, no desde que paga: clase 4:00–5:00 con barra desde las 3:00 → sí', () => {
      expect(ventana(mx('04:00'), mx('05:00'), { hours: todosLosDias(['03:00', '21:00']) })?.prepararDesde).toEqual(mx('04:45'))
    })
  })

  it('Tijuana y Cancún: la misma pared, distinto instante', () => {
    const clase = (timezone: string, desfase: string) =>
      ventanaDeSalida({
        hours: BARRA,
        timezone,
        prepMinutes: 15,
        empieza: new Date(`2026-12-22T08:00:00${desfase}`),
        salida: new Date(`2026-12-22T09:00:00${desfase}`),
      })
    expect(clase('America/Tijuana', '-08:00')).toEqual({
      prepararDesde: new Date('2026-12-22T16:45:00Z'),
      cierre: new Date('2026-12-23T05:00:00Z'),
    })
    expect(clase('America/Cancun', '-05:00')).toEqual({
      prepararDesde: new Date('2026-12-22T13:45:00Z'),
      cierre: new Date('2026-12-23T02:00:00Z'),
    })
  })

  it('cambio de horario (Tijuana, 1-nov-2026: 02:00 PDT → 01:00 PST): el cierre 03:30 es el de después del cambio', () => {
    // Clase 00:30–01:30 PDT (la primera 01:30); la barra cierra a las 03:30 PST = 11:30Z, no a las 10:30Z.
    const r = ventanaDeSalida({
      hours: todosLosDias(['18:00', '03:30']),
      timezone: 'America/Tijuana',
      prepMinutes: 15,
      empieza: new Date('2026-11-01T07:30:00Z'),
      salida: new Date('2026-11-01T08:30:00Z'),
    })
    expect(r).toEqual({ prepararDesde: new Date('2026-11-01T08:15:00Z'), cierre: new Date('2026-11-01T11:30:00Z') })
  })
})
