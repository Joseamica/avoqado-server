/**
 * «Descanso» de la Auditoría de promotores (hz:47a60776:D6): lo que marcó con el botón «Descanso» MÁS lo que salió y volvió el mismo
 * día. Antes sólo contaba lo segundo: quien descansaba con el botón salía con «—».
 */
import { minutosDeDescansoDeLaPersona } from '@/services/organization-dashboard/descansoDeLaPersona'

const CDMX = 'America/Mexico_City'
/** Hora de pared de CDMX (UTC-6) del día indicado de diciembre de 2026. */
const h = (hhmm: string, dia = 7) => new Date(`2026-12-${String(dia).padStart(2, '0')}T${hhmm}:00.000-06:00`)
const AHORA = h('20:00')
const checada = (entrada: Date, salida: Date | null, descansos: Array<[Date, Date | null]> = []) => ({
  clockInTime: entrada,
  clockOutTime: salida,
  breaks: descansos.map(([startTime, endTime]) => ({ startTime, endTime })),
})
const minutos = (checadas: ReturnType<typeof checada>[], tz = CDMX) => minutosDeDescansoDeLaPersona(checadas, tz, AHORA)

describe('lo marcado con el botón', () => {
  it('🔴 un descanso de 30 min dentro de una sola checada cuenta', () => {
    expect(minutos([checada(h('09:00'), h('18:00'), [[h('14:00'), h('14:30')]])])).toBe(30)
  })

  it('🔴 marcado + salió y volvió el mismo día: se suman', () => {
    expect(
      minutos([checada(h('09:00'), h('14:00'), [[h('11:00'), h('11:15')]]), checada(h('15:00'), h('19:00'), [[h('17:00'), h('17:10')]])]),
    ).toBe(15 + 60 + 10)
  })

  it('🔴 en descanso ahora mismo: lo que lleva', () => {
    expect(minutos([checada(h('12:00'), null, [[h('19:48'), null]])])).toBe(12)
  })

  it('comiendo ahora mismo, con su fin ya puesto a los 45 minutos: sólo lo que lleva (hz:c2377907)', () => {
    expect(minutos([checada(h('12:00'), null, [[h('19:59'), h('20:44')]])])).toBe(1)
  })

  it('un descanso que quedó abierto en un turno ya cerrado llega hasta la salida', () => {
    expect(minutos([checada(h('09:00'), h('14:20'), [[h('14:00'), null]])])).toBe(20)
  })

  it('sólo cuenta lo que cae dentro del turno, y lo encimado una sola vez', () => {
    expect(
      minutos([
        checada(h('09:00'), h('18:00'), [
          [h('08:30'), h('09:10')],
          [h('14:00'), h('14:30')],
          [h('14:20'), h('14:40')],
          [h('17:50'), h('18:30')],
        ]),
      ]),
    ).toBe(10 + 40 + 10)
  })

  it('partido en dos filas seguidas o de cero minutos da lo mismo', () => {
    expect(
      minutos([
        checada(h('09:00'), h('18:00'), [
          [h('14:00'), h('14:10')],
          [h('14:10'), h('14:30')],
          [h('15:00'), h('15:00')],
        ]),
      ]),
    ).toBe(30)
  })
})

describe('salió y volvió', () => {
  it('sigue contando el hueco entre dos checadas del mismo día, vengan en el orden que vengan', () => {
    expect(minutos([checada(h('16:00'), h('17:00')), checada(h('09:00'), h('15:00'))])).toBe(60)
  })

  it('🔴 con varios días, la noche en su casa no es descanso: el rango suma lo mismo que cada día', () => {
    const lunes = checada(h('09:00', 7), h('18:00', 7), [[h('14:00', 7), h('14:30', 7)]])
    const martes = checada(h('09:00', 8), h('18:00', 8))
    expect(minutosDeDescansoDeLaPersona([lunes, martes], CDMX, h('20:00', 8))).toBe(30)
  })

  it('el día es el de la tienda: en Tijuana son otras horas', () => {
    // 23:30 → 01:00 en CDMX (dos días allá) es 21:30 → 23:00 en Tijuana (el mismo día).
    const checadas = [checada(h('18:00', 7), h('23:30', 7)), checada(h('01:00', 8), h('02:00', 8))]
    expect(minutosDeDescansoDeLaPersona(checadas, 'America/Tijuana', h('20:00', 8))).toBe(90)
    expect(minutosDeDescansoDeLaPersona(checadas, CDMX, h('20:00', 8))).toBe(0)
  })

  it('si no ha salido no hay hueco, y sin checadas es 0', () => {
    expect(minutos([checada(h('09:00'), null), checada(h('16:00'), h('17:00'))])).toBe(0)
    expect(minutos([])).toBe(0)
  })
})
