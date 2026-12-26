/**
 * El periodo del panel de varios negocios, con reloj fijo: qué días de negocio (4:00 → 4:00) se leen en cada zona, contra cuáles se
 * comparan y qué barra va con cuál.
 */
import { DateTime } from 'luxon'

import { BadRequestError } from '@/errors/AppError'
import { OPCIONES_DE_COMPARAR } from '@/services/dashboard/salesSummaryComparar'
import { barrasDe, cubetaDe, normalizarPeriodo, periodoDelPanel, type PeriodoFijado } from '@/services/negocios/periodoDelPanel'

const MX = 'America/Mexico_City'
const TIJUANA = 'America/Tijuana'
const CANCUN = 'America/Cancun'

const reloj = (s: string, zona = MX) => DateTime.fromISO(s, { zone: zona }).toJSDate()
const VIERNES_1620 = reloj('2026-12-04T16:20')
const custom = (from: string, to = from) => ({ period: 'custom' as const, from, to })

/** El rango en el reloj de su zona. */
function leido(p: PeriodoFijado, T: Date, zona = MX) {
  const r = periodoDelPanel(p, zona, T)
  if (!r) return null
  const tramo = ({ desde, hasta }: { desde: Date; hasta: Date }) =>
    [desde, hasta].map(d => DateTime.fromJSDate(d, { zone: zona }).toFormat('yyyy-MM-dd HH:mm:ss')).join(' → ')
  return { actual: tramo(r.actual), comparado: tramo(r.comparado), untilSameTime: r.untilSameTime }
}

it('viernes 16:20 en CDMX, today: de 4:00 a 16:20 contra el viernes pasado de 4:00 a 16:20', () => {
  expect(leido({ period: 'today' }, VIERNES_1620)).toEqual({
    actual: '2026-12-04 04:00:00 → 2026-12-04 16:20:00',
    comparado: '2026-11-27 04:00:00 → 2026-11-27 16:20:00',
    untilSameTime: true,
  })
  // El reporte de siempre no ofrece esta comparación.
  expect(OPCIONES_DE_COMPARAR).toEqual(['previous_period', 'previous_year'])
})

it('01:30: today es el día de negocio de ayer', () => {
  expect(leido({ period: 'today' }, reloj('2026-12-05T01:30'))).toEqual({
    actual: '2026-12-04 04:00:00 → 2026-12-05 01:30:00',
    comparado: '2026-11-27 04:00:00 → 2026-11-28 01:30:00',
    untilSameTime: true,
  })
})

it('un día suelto que ya terminó se compara completo con el mismo día de la semana pasada', () => {
  const jueves = {
    actual: '2026-12-03 04:00:00 → 2026-12-04 03:59:59',
    comparado: '2026-11-26 04:00:00 → 2026-11-27 03:59:59',
    untilSameTime: false,
  }
  expect(leido(normalizarPeriodo({ period: 'yesterday' }, MX, VIERNES_1620), VIERNES_1620)).toEqual(jueves)
  expect(leido(custom('2026-12-03'), VIERNES_1620)).toEqual(jueves)
})

it('mes completo contra el mes anterior; semana a la mitad, hasta la misma hora', () => {
  expect(leido(custom('2026-11-01', '2026-11-30'), VIERNES_1620)).toEqual({
    actual: '2026-11-01 04:00:00 → 2026-12-01 03:59:59',
    comparado: '2026-10-01 04:00:00 → 2026-11-01 03:59:59',
    untilSameTime: false,
  })
  expect(leido(custom('2026-11-30', '2026-12-06'), VIERNES_1620)).toEqual({
    actual: '2026-11-30 04:00:00 → 2026-12-04 16:20:00',
    comparado: '2026-11-23 04:00:00 → 2026-11-27 16:20:00',
    untilSameTime: true,
  })
})

it('Tijuana y Cancún en el mismo instante pueden tener días distintos', () => {
  const T = reloj('2026-12-05T04:30', CANCUN) // 1:30 en Tijuana
  expect(leido({ period: 'today' }, T, CANCUN)?.actual).toBe('2026-12-05 04:00:00 → 2026-12-05 04:30:00')
  expect(leido({ period: 'today' }, T, TIJUANA)?.actual).toBe('2026-12-04 04:00:00 → 2026-12-05 01:30:00')
})

it.each([
  ['a las 4:30 a. m. en CDMX, donde en Tijuana el 25 todavía no acaba', '2026-12-26T04:30', TIJUANA, '2026-12-25'],
  ['a las 3:30 a. m. en CDMX, donde en Cancún ya es el 26', '2026-12-26T03:30', CANCUN, '2026-12-24'],
])('«ayer» es la fecha de la zona principal, la misma en todas: %s', (_caso, hora, otra, ayer) => {
  const T = reloj(hora)
  for (const pedido of [{ period: 'yesterday' } as const, custom(ayer)]) {
    const fijado = normalizarPeriodo(pedido, MX, T)
    expect(fijado).toEqual({ period: 'yesterday', from: ayer, to: ayer })
    expect([MX, otra].map(zona => leido(fijado, T, zona)!.actual.slice(0, 16))).toEqual([`${ayer} 04:00`, `${ayer} 04:00`])
  }
  // «Hoy» no: cada zona lee el suyo.
  const hoy = normalizarPeriodo({ period: 'today' }, MX, T)
  expect(leido(hoy, T)!.actual.slice(0, 10)).not.toBe(leido(hoy, T, otra)!.actual.slice(0, 10))
})

it('367 días o al revés: BadRequestError', () => {
  expect(leido(custom('2025-12-01', '2026-12-01'), VIERNES_1620)).not.toBeNull() // 366
  for (const malo of [custom('2025-11-30', '2026-12-01'), custom('2026-12-02', '2026-12-01'), custom('2026-02-30', '2026-03-01')]) {
    expect(() => periodoDelPanel(malo, MX, VIERNES_1620)).toThrow(BadRequestError)
  }
})

it('lunes 4:30 en CDMX, semana en curso: la zona de Tijuana todavía no empieza y da null', () => {
  const T = reloj('2026-12-07T04:30')
  const semana = custom('2026-12-07', '2026-12-13')
  expect(leido(semana, T)?.actual).toBe('2026-12-07 04:00:00 → 2026-12-07 04:30:00')
  expect(leido(semana, T, TIJUANA)).toBeNull()
})

it('custom de sólo hoy se vuelve today; de sólo ayer, yesterday con su fecha', () => {
  expect(normalizarPeriodo(custom('2026-12-04'), MX, VIERNES_1620)).toEqual({ period: 'today' })
  expect(normalizarPeriodo(custom('2026-12-03'), MX, VIERNES_1620)).toEqual({ ...custom('2026-12-03'), period: 'yesterday' })
  // A la 1:30 a. m. del 5 todavía es el día de negocio del 4.
  expect(normalizarPeriodo(custom('2026-12-04'), MX, reloj('2026-12-05T01:30'))).toEqual({ period: 'today' })
  for (const igual of [custom('2026-12-02'), custom('2026-12-02', '2026-12-03'), custom('2026-12-03', '2026-12-04')]) {
    expect(normalizarPeriodo(igual, MX, VIERNES_1620)).toEqual(igual)
  }
})

const barras = (p: PeriodoFijado, T = VIERNES_1620, zonas = [MX]) =>
  barrasDe(
    zonas.map(z => periodoDelPanel(p, z, T)!),
    cubetaDe(p),
  )

/** «mes comparado» de cada barra, en orden. */
const meses = (from: string, to: string) => barras(custom(from, to)).map(b => `${b.key} ${b.compareKey}`)

it('las barras de hora van de 04 a 23 y luego 00 a 03; un mes de 31 días contra uno de 30 se empareja por posición y el último va sin comparar', () => {
  const horas = barras({ period: 'today' })
  expect(horas.map(b => b.key).join(' ')).toBe('04 05 06 07 08 09 10 11 12 13 14 15 16 17 18 19 20 21 22 23 00 01 02 03')
  expect(horas.every(b => b.compareKey === b.key)).toBe(true)

  const octubre = barras(custom('2026-10-01', '2026-10-31'))
  expect(octubre).toHaveLength(31)
  expect(octubre[0]).toEqual({ key: '2026-10-01', compareKey: '2026-09-01' })
  expect(octubre[29]).toEqual({ key: '2026-10-30', compareKey: '2026-09-30' })
  expect(octubre[30]).toEqual({ key: '2026-10-31', compareKey: null })

  // Una semana a la mitad: sólo los días que ya van. Con dos zonas, los de la que va más adelante.
  const T = reloj('2026-12-08T04:30', CANCUN)
  const semana = barras(custom('2026-12-07', '2026-12-13'), T, [TIJUANA, CANCUN])
  expect(semana).toEqual([
    { key: '2026-12-07', compareKey: '2026-11-30' },
    { key: '2026-12-08', compareKey: '2026-12-01' },
  ])

  expect(cubetaDe(custom('2026-10-01', '2026-12-01'))).toBe('day') // 62
  expect(cubetaDe(custom('2026-10-01', '2026-12-02'))).toBe('month') // 63
  expect(meses('2026-01-01', '2026-06-30')).toEqual([
    '2026-01 2025-07',
    '2026-02 2025-08',
    '2026-03 2025-09',
    '2026-04 2025-10',
    '2026-05 2025-11',
    '2026-06 2025-12',
  ])
})

it('1 ene – 5 mar no compara barras', () => {
  // El mismo 5 de marzo va contra 29 oct – 31 dic: enero completo saldría contra 3 días de octubre.
  const T = reloj('2026-03-05T16:20')
  expect(barras(custom('2026-01-01', '2026-03-05'), T)).toEqual([
    { key: '2026-01', compareKey: null },
    { key: '2026-02', compareKey: null },
    { key: '2026-03', compareKey: null },
  ])
})

it('1 mar – 30 may no compara barras', () => {
  expect(meses('2026-03-01', '2026-05-30')).toEqual(['2026-03 null', '2026-04 null', '2026-05 null'])
})

it('3 sep – 5 nov no compara barras, aunque lo comparado sí empiece en día 1 (1 jul)', () => {
  expect(meses('2026-09-03', '2026-11-05')).toEqual(['2026-09 null', '2026-10 null', '2026-11 null'])
})

it('un año en curso pedido completo (1 ene – 31 dic) sí las compara, mes con mes', () => {
  const llaves = Array.from({ length: 12 }, (_, i) => String(i + 1).padStart(2, '0'))
  expect(meses('2026-01-01', '2026-12-31')).toEqual(llaves.map(m => `2026-${m} 2025-${m}`))
})

it('tres meses completos sí las comparan', () => {
  expect(meses('2026-09-01', '2026-11-30')).toEqual(['2026-09 2026-06', '2026-10 2026-07', '2026-11 2026-08'])
})
