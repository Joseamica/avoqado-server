import { nocheDelDia, otroDia, ratoAbierto, ratosDelDia } from '@/services/reservation/ratoAbierto'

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
