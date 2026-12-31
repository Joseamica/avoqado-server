import {
  exigirNochesSinEncimar,
  horarioDelDia,
  laSacaUnaFecha,
  nocheDelDia,
  otroDia,
  ratoAbierto,
  ratosDelDia,
  soloLaSemana,
} from '@/services/reservation/ratoAbierto'

/** hz:dfe25992:D33: un turno que cierra «antes» de abrir cierra al día siguiente, y es del día en que abre. */
const TZ = 'America/Mexico_City'
const CERRADO = { enabled: false, ranges: [] }
const semana = (dias: Record<string, unknown>) =>
  ({
    monday: CERRADO,
    tuesday: CERRADO,
    wednesday: CERRADO,
    thursday: CERRADO,
    friday: CERRADO,
    saturday: CERRADO,
    sunday: CERRADO,
    ...dias,
  }) as any
const iso = (rato: { startsAt: Date; endsAt: Date } | null) => rato && [rato.startsAt.toISOString(), rato.endsAt.toISOString()]

describe('ratoAbierto', () => {
  it.each([
    ['cierra el mismo día', '09:00', '17:00', ['2026-12-25T15:00:00.000Z', '2026-12-25T23:00:00.000Z']],
    ['cierra a las 2 del día siguiente', '18:00', '02:00', ['2026-12-26T00:00:00.000Z', '2026-12-26T08:00:00.000Z']],
    ['«00:00» es la medianoche de esa noche', '18:00', '00:00', ['2026-12-26T00:00:00.000Z', '2026-12-26T06:00:00.000Z']],
  ])('%s', (_nombre, open, close, esperado) => {
    expect(iso(ratoAbierto('2026-12-25', TZ, open, close))).toEqual(esperado)
  })

  it.each([
    ['abre y cierra a la misma hora', '18:00', '18:00'],
    ['una hora que no existe', '18:00', '25:00'],
    ['algo que no es una hora', '18:00', null],
  ])('no sirve: %s', (_nombre, open, close) => {
    expect(ratoAbierto('2026-12-25', TZ, open, close)).toBeNull()
  })

  it('la frontera adelanta el reloj: a las 2:00 que no existen se abre a las 3:00, no a la 1:00', () => {
    expect(iso(ratoAbierto('2027-03-14', 'America/Tijuana', '02:00', '06:00'))).toEqual([
      '2027-03-14T10:00:00.000Z',
      '2027-03-14T13:00:00.000Z',
    ])
    expect(iso(ratoAbierto('2027-03-14', 'America/Tijuana', '01:00', '06:00'))).toEqual([
      '2027-03-14T09:00:00.000Z',
      '2027-03-14T13:00:00.000Z',
    ])
  })

  it('el turno que el cambio de hora se salta entero (2:00 a 3:00) no abre, pero no es basura: dura cero', () => {
    expect(iso(ratoAbierto('2027-03-14', 'America/Tijuana', '02:00', '03:00'))).toEqual([
      '2027-03-14T10:00:00.000Z',
      '2027-03-14T10:00:00.000Z',
    ])
  })

  it('el día siguiente cruza de mes y de año', () => {
    expect(otroDia('2026-12-31', 1)).toBe('2027-01-01')
    expect(otroDia('2027-03-01', -1)).toBe('2027-02-28')
    expect(iso(ratoAbierto('2026-12-31', TZ, '20:00', '03:00'))).toEqual(['2027-01-01T02:00:00.000Z', '2027-01-01T09:00:00.000Z'])
  })
})

describe('ratosDelDia', () => {
  const viernes = semana({ friday: { enabled: true, ranges: [{ open: '18:00', close: '02:00' }] } })

  it('la noche es del viernes, no del sábado', () => {
    expect(ratosDelDia(viernes, '2026-12-25', TZ)).toHaveLength(1)
    expect(ratosDelDia(viernes, '2026-12-26', TZ)).toEqual([])
  })

  it('un turno guardado vacío (null) no tumba a los demás', () => {
    const conBasura = semana({ friday: { enabled: true, ranges: [null, { open: '18:00', close: '02:00' }] } })
    expect(ratosDelDia(conBasura, '2026-12-25', TZ)).toHaveLength(1)
  })

  it('un día apagado no abre aunque conserve sus turnos', () => {
    const apagado = semana({ friday: { enabled: false, ranges: [{ open: '18:00', close: '02:00' }] } })
    expect(ratosDelDia(apagado, '2026-12-25', TZ)).toEqual([])
  })
})

describe('nocheDelDia: los ratos que pueden cubrir una hora', () => {
  it('a la 1:00 a. m. del sábado cuenta la noche del viernes', () => {
    const viernes = semana({ friday: { enabled: true, ranges: [{ open: '18:00', close: '02:00' }] } })
    expect(nocheDelDia(viernes, new Date('2026-12-26T07:00:00.000Z'), TZ).map(iso)).toEqual([
      ['2026-12-26T00:00:00.000Z', '2026-12-26T08:00:00.000Z'],
    ])
  })
})

/** hz:nube0000:na2e9b25: el horario de una sola fecha le gana al de su día. */
describe('una fecha con su propio horario', () => {
  const abre = (...ranges: string[][]) => ({ enabled: true, ranges: ranges.map(([open, close]) => ({ open, close })) })
  const bar = (fechas?: Record<string, unknown>) =>
    semana({ friday: abre(['18:00', '02:00']), saturday: abre(['18:00', '02:00']), ...(fechas && { fechas }) })
  const VIERNES = '2027-01-01'
  const SABADO = '2027-01-02'
  const en = (fecha: string, hora: string) => new Date(`${fecha}T${hora}:00.000-06:00`)
  const clase = (hours: any, fecha: string, de: string, a: string) => laSacaUnaFecha(hours, en(fecha, de), en(fecha, a), TZ)

  it('cierra ese viernes y no el siguiente; la semana sale sin las fechas', () => {
    const hours = bar({ [VIERNES]: CERRADO })
    expect(ratosDelDia(hours, VIERNES, TZ)).toEqual([])
    expect(ratosDelDia(hours, '2027-01-08', TZ)).toHaveLength(1)
    expect(horarioDelDia(hours, VIERNES)).toEqual(CERRADO)
    expect(soloLaSemana(hours)).toEqual(bar())
  })

  it('abre un domingo que la semana tiene cerrado', () => {
    expect(ratosDelDia(bar({ '2027-01-03': abre(['10:00', '14:00']) }), '2027-01-03', TZ).map(iso)).toEqual([
      ['2027-01-03T16:00:00.000Z', '2027-01-03T20:00:00.000Z'],
    ])
  })

  it('una clase sólo la saca una fecha; el horario de la semana nunca', () => {
    expect(clase(bar(), VIERNES, '06:00', '07:00')).toBe(false)
    expect(clase(bar({ [SABADO]: CERRADO }), VIERNES, '06:00', '07:00')).toBe(false)
    expect(clase(bar({ [VIERNES]: CERRADO }), VIERNES, '19:00', '20:00')).toBe(true)
    expect(clase(bar({ [VIERNES]: abre(['18:00', '22:00']) }), VIERNES, '19:00', '20:00')).toBe(false)
    expect(clase(bar({ [VIERNES]: abre(['18:00', '22:00']) }), VIERNES, '21:30', '22:30')).toBe(true)
  })

  it('la madrugada es de la noche que se cerró; desde las 4:00 ya es del día siguiente', () => {
    const cerrado = bar({ [VIERNES]: CERRADO })
    expect(clase(cerrado, SABADO, '01:00', '02:00')).toBe(true)
    expect(clase(cerrado, SABADO, '03:59', '04:30')).toBe(true)
    expect(clase(cerrado, SABADO, '04:00', '05:00')).toBe(false)
    // Un after que cierra a las 6:00: la clase de las 5:00 sigue siendo de esa noche.
    const after = semana({ friday: abre(['22:00', '06:00']), fechas: { [VIERNES]: CERRADO } })
    expect(clase(after, SABADO, '05:00', '05:45')).toBe(true)
  })

  it('no deja encimar dos noches: con su víspera, con el día siguiente ni con ella misma', () => {
    const noDeja = (fechas: Record<string, unknown>, fecha: string) => () =>
      exigirNochesSinEncimar(bar(fechas), [fecha], TZ, en(VIERNES, '00:00'))
    expect(noDeja({ [VIERNES]: abre(['20:00', '19:00']) }, VIERNES)).toThrow(
      'El horario del viernes 1 de enero cierra a las 19:00 del sábado 2 de enero y se encima con el turno del sábado 2 de enero de las 18:00',
    )
    expect(noDeja({ [SABADO]: abre(['01:00', '05:00']) }, SABADO)).toThrow('El horario del viernes 1 de enero cierra a las 02:00')
    expect(noDeja({ [VIERNES]: abre(['18:00', '02:00'], ['23:00', '23:30']) }, VIERNES)).toThrow('se encima con el turno del viernes')
    expect(noDeja({ [VIERNES]: abre(['20:00', '04:00']) }, VIERNES)).not.toThrow()
    expect(noDeja({ [VIERNES]: CERRADO }, VIERNES)).not.toThrow()
  })

  it('🔴 una noche que ya terminó no impide cambiar la semana; una que sigue abierta, sí', () => {
    const hours = semana({ sunday: abre(['01:00', '06:00']), fechas: { [SABADO]: abre(['18:00', '02:00']) } })
    const domingo = otroDia(SABADO, 1)
    expect(() => exigirNochesSinEncimar(hours, [SABADO], TZ, en(domingo, '00:30'))).toThrow('se encima con el turno del domingo')
    expect(() => exigirNochesSinEncimar(hours, [SABADO], TZ, en(domingo, '02:00'))).not.toThrow()
  })
})
