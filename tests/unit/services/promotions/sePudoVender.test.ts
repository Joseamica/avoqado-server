import { sePudoVender, versionConQueSeVendio } from '@/services/promotions/versionesDeLaPromocion'

/** hz:afea9bc6:D8 (Codex r2 #2, r3 #2 y #3). ¿La versión vieja se pudo vender en las 72 h que terminan al cobrar? Hora de México (UTC-6). */
const mx = (local: string) => new Date(`2026-12-${local}:00-06:00`)
const DOM_Y_MIE = [0, 3]
const base = { validFrom: null, validUntil: null, daysOfWeek: [] as number[], timeFrom: null, timeUntil: null, desde: null }
type Caso = [string, Partial<Parameters<typeof sePudoVender>[0]> & { hasta: Date }, Date, boolean]

describe('sePudoVender', () => {
  // 27 = domingo, 29 = martes, 30 = miércoles.
  it.each<Caso>([
    [
      'cruza la medianoche: sólo valió de 00:00 a 02:00, su primera madrugada',
      { validFrom: mx('29T00:00'), timeFrom: '22:00', timeUntil: '02:00', hasta: mx('29T02:30') },
      mx('29T23:05'),
      true,
    ],
    [
      'domingo y miércoles: el domingo quedó fuera de las 72 h por minutos',
      { daysOfWeek: DOM_Y_MIE, timeFrom: '10:00', timeUntil: '11:00', hasta: mx('30T09:30') },
      mx('30T11:15'),
      false,
    ],
    [
      'domingo y miércoles, cobrado 20 min antes: el domingo todavía cuenta',
      { daysOfWeek: DOM_Y_MIE, timeFrom: '10:00', timeUntil: '11:00', hasta: mx('30T09:30') },
      mx('30T10:55'),
      true,
    ],
    [
      'sólo martes, quitado el martes antes de su hora',
      { daysOfWeek: [2], timeFrom: '17:00', timeUntil: '19:00', hasta: mx('29T09:00') },
      mx('29T17:30'),
      false,
    ],
    [
      'sólo martes, quitado a mitad de su hora',
      { daysOfWeek: [2], timeFrom: '17:00', timeUntil: '19:00', hasta: mx('29T17:10') },
      mx('29T17:30'),
      true,
    ],
    ['sólo martes todo el día, quitado el lunes', { daysOfWeek: [2], hasta: mx('28T20:00') }, mx('29T12:00'), false],
    ['de todos los días, quitado ayer', { hasta: mx('29T12:00') }, mx('30T12:00'), true],
    ['quitado hace más de 72 h', { hasta: mx('26T12:00') }, mx('30T12:00'), false],
    ['empezaba mañana y lo quitaron hoy', { validFrom: mx('31T00:00'), hasta: mx('30T12:00') }, mx('31T10:00'), false],
    ['empezó y se quitó el mismo minuto', { validFrom: mx('30T12:00'), hasta: mx('30T12:01') }, mx('30T12:30'), true],
    [
      'esta versión nació y murió antes de su hora: la de ayer a esa hora era otra',
      { timeFrom: '10:00', timeUntil: '11:00', desde: mx('30T09:00'), hasta: mx('30T09:30') },
      mx('30T10:50'),
      false,
    ],
  ])('%s', (_caso, version, llegada, esperado) => {
    expect(sePudoVender({ ...base, ...version }, llegada, 'America/Mexico_City')).toBe(esperado)
  })

  it('manda la hora del NEGOCIO, y una zona que no existe cae en la de México', () => {
    const v = { ...base, timeFrom: '10:00', timeUntil: '11:00', desde: mx('30T10:30'), hasta: mx('30T10:50') }
    expect(sePudoVender(v, mx('30T12:00'), 'America/Mexico_City')).toBe(true)
    expect(sePudoVender(v, mx('30T12:00'), 'America/Tijuana')).toBe(false) // allá eran las 8:30
    expect(sePudoVender(v, mx('30T12:00'), 'GMT-6 legado')).toBe(true)
  })
})

describe('versionConQueSeVendio · desde cuándo la podía tener la caja', () => {
  const grupo = (id: string) => [
    { id, name: 'A', options: [{ id: `o-${id}`, productId: 'p', quantity: 1, chargedQuantity: 1, priceDeltaCents: 0 }] },
  ]
  const version = (id: string, name: string, hasta: Date) => ({
    ...base,
    name,
    type: 'COMBO',
    pricingMode: 'FIXED_TOTAL',
    priceCents: 10000,
    groups: grupo(id),
    hasta,
  })
  const leida = (...versiones: ReturnType<typeof version>[]) =>
    versionConQueSeVendio(
      { status: 'PUBLISHED', versionesAnteriores: JSON.parse(JSON.stringify(versiones)), groups: grupo('g3') as never },
      [{ groupId: 'g2', optionId: 'o-g2' }],
      mx('30T18:00'),
    )?.desde

  it('nació cuando se guardó la última con otros ids; cambiar sólo el nombre no la hace nueva', () => {
    expect(
      leida(version('g1', 'vieja', mx('28T09:00')), version('g2', 'suya', mx('29T09:00')), version('g2', 'renombrada', mx('30T09:00'))),
    ).toEqual(mx('28T09:00'))
  })
  it('si es la primera que se guardó, no consta', () => {
    expect(leida(version('g2', 'suya', mx('30T09:00')))).toBeNull()
  })
})
