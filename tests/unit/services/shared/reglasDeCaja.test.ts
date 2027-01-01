/**
 * hz:2eb4740a:D15 · qué regla le toca a un producto a cierta hora. Es la MISMA elección que hace la caja (`AutomaticosDeCaja.elegir` en
 * ANDROID); aquí la usa el SERVIDOR para la cuenta de una cita, que nadie arma a mano. La lectura de la base: `automaticosDeLaCaja.test.ts`.
 */
import { elegirRegla, type ReglaConAlcance } from '@/services/shared/reglasDeCaja'

const ZONA = 'America/Mexico_City'
// Martes 5-ene-2027, 11:00 en la Ciudad de México.
const MARTES_11AM = new Date('2027-01-05T17:00:00.000Z')
const CORTE = { id: 'corte', categoryId: 'cabello', precioCents: 20_000 }

const SIN_REBAJA = {
  id: 'd1',
  name: 'Martes de corte',
  priority: 0,
  scope: 'ITEM' as const,
  productIds: ['corte'],
  categoryIds: [] as string[],
  validFrom: null,
  validUntil: null,
  daysOfWeek: [] as number[],
  timeFrom: null,
  timeUntil: null,
}
const regla = (cambio: Partial<ReglaConAlcance> = {}): ReglaConAlcance => ({ ...SIN_REBAJA, value: 20, ...cambio })
const deMonto = (montoCents: number, cambio: Partial<typeof SIN_REBAJA> = {}): ReglaConAlcance => ({ ...SIN_REBAJA, montoCents, ...cambio })
const deGrupo = (
  customerGroupId: string,
  rebaja: { porcentaje: number } | { montoCents: number },
  cambio: Partial<typeof SIN_REBAJA> = {},
) => ({ ...SIN_REBAJA, customerGroupId, requiere: ['GRUPO'], ...rebaja, ...cambio }) as ReglaConAlcance
const elegida = (
  reglas: ReglaConAlcance[],
  hora = MARTES_11AM,
  producto: Parameters<typeof elegirRegla>[1] = CORTE,
  grupoId: string | null = null,
) => elegirRegla(reglas, producto, hora, ZONA, grupoId)?.id ?? null

it.each<[string, Partial<ReglaConAlcance>, string | null]>([
  ['su producto', {}, 'd1'],
  ['otro producto', { productIds: ['tinte'] }, null],
  ['sin productos elegidos son todos', { productIds: [] }, 'd1'],
  ['su categoría', { scope: 'CATEGORY', productIds: [], categoryIds: ['cabello'] }, 'd1'],
  ['otra categoría', { scope: 'CATEGORY', productIds: [], categoryIds: ['uñas'] }, null],
  ['sin categorías elegidas son todas', { scope: 'CATEGORY', productIds: [], categoryIds: [] }, 'd1'],
  ['en su día', { daysOfWeek: [2] }, 'd1'],
  ['otro día', { daysOfWeek: [3] }, null],
  ['en su hora', { timeFrom: '10:00', timeUntil: '12:00' }, 'd1'],
  ['fuera de su hora', { timeFrom: '12:00', timeUntil: '14:00' }, null],
  ['todavía no empieza', { validFrom: '2027-01-05T17:00:00.001Z' }, null],
  ['empieza en ese instante', { validFrom: '2027-01-05T17:00:00.000Z' }, 'd1'],
  ['ya venció', { validUntil: '2027-01-05T16:59:59.999Z' }, null],
  ['vence en ese instante', { validUntil: '2027-01-05T17:00:00.000Z' }, 'd1'],
])('%s', (_caso, cambio, esperada) => {
  expect(elegida([regla(cambio)])).toBe(esperada)
})

it('un producto sin categoría no entra en una regla de ciertas categorías, y sí en la de todas', () => {
  const sinCategoria = { ...CORTE, categoryId: null }
  expect(elegida([regla({ scope: 'CATEGORY', productIds: [], categoryIds: ['cabello'] })], MARTES_11AM, sinCategoria)).toBeNull()
  expect(elegida([regla({ scope: 'CATEGORY', productIds: [], categoryIds: [] })], MARTES_11AM, sinCategoria)).toBe('d1')
})

it('empatadas gana el id menor, y una que no toca no le quita el lugar', () => {
  expect(elegida([regla({ id: 'a', daysOfWeek: [3] }), regla({ id: 'b' }), regla({ id: 'c' })])).toBe('b')
})

// hz:2eb4740a:D14 · la tabla completa de quién gana: `rebajaDelAutomatico.tabla.test.ts`.
it('🔴 gana la que más le baja a ESE precio, no la primera de la lista: $30 contra 20 % cambia de ganadora en $150', () => {
  const lista = [regla({ id: 'pct' }), deMonto(3000, { id: 'monto' })]
  for (const reglas of [lista, [...lista].reverse()]) {
    expect(elegida(reglas, MARTES_11AM, { ...CORTE, precioCents: 14_900 })).toBe('monto')
    expect(elegida(reglas, MARTES_11AM, { ...CORTE, precioCents: 15_100 })).toBe('pct')
  }
  expect(lista.map(r => r.id)).toEqual(['pct', 'monto']) // no reacomoda la lista de quien pregunta
})

it('la prioridad manda sobre lo que baja, y sólo compite la que entra a esa hora y en ese producto', () => {
  expect(elegida([deMonto(9000, { id: 'fuerte' }), regla({ id: 'primero', value: 1, priority: 1 })])).toBe('primero')
  const queNoEntran = [deMonto(9000, { id: 'otro-dia', daysOfWeek: [3] }), deMonto(9000, { id: 'otro-producto', productIds: ['tinte'] })]
  expect(elegida([...queNoEntran, regla({ id: 'la-que-toca', value: 1 })])).toBe('la-que-toca')
})

describe('🔴 las de un grupo de clientes (hz:2eb4740a:D14)', () => {
  const lista = [
    regla({ id: 'general', value: 20 }),
    deGrupo('A', { porcentaje: 30 }, { id: 'de-a' }),
    deGrupo('B', { montoCents: 9000 }, { id: 'de-b' }),
  ]
  const paraElGrupo = (grupoId: string | null, reglas = lista) => elegida(reglas, MARTES_11AM, CORTE, grupoId)

  it('sin grupo nunca sale una de grupo, aunque sea la única', () => {
    expect(paraElGrupo(null)).toBe('general')
    expect(paraElGrupo(null, lista.slice(1))).toBeNull()
  })

  it('con grupo compiten las suyas con las de todos; las de otro grupo, nunca', () => {
    expect(paraElGrupo('A')).toBe('de-a')
    expect(paraElGrupo('B')).toBe('de-b')
    expect(paraElGrupo('C')).toBe('general')
    expect(paraElGrupo('C', lista.slice(1))).toBeNull()
  })

  it('no tiene ventaja por ser de un grupo: manda la prioridad y luego lo que más baja', () => {
    expect(paraElGrupo('A', [regla({ id: 'primero', value: 1, priority: 1 }), ...lista])).toBe('primero')
    expect(paraElGrupo('A', [deMonto(9000, { id: 'fuerte' }), ...lista])).toBe('fuerte')
    expect(paraElGrupo('A', [deGrupo('A', { porcentaje: 20 }, { id: 'z' }), regla({ id: 'a' })])).toBe('a')
  })

  it('tiene sus productos y sus horas, como las demás', () => {
    expect(paraElGrupo('A', [deGrupo('A', { porcentaje: 30 }, { productIds: ['tinte'] })])).toBeNull()
    expect(paraElGrupo('A', [deGrupo('A', { porcentaje: 30 }, { daysOfWeek: [3] })])).toBeNull()
  })
})

it('un servicio de $0 (sus extras sí se cobran): entre 10 % y 20 % gana el 20 %, como antes', () => {
  expect(elegida([regla({ id: 'a', value: 10 }), regla({ id: 'b' })], MARTES_11AM, { ...CORTE, precioCents: 0 })).toBe('b')
})

it('🔴 cruza la medianoche: «martes de 22:00 a 02:00» cuenta para el miércoles a la 1:00, y no para el martes a la 1:00', () => {
  const nocturna = [regla({ daysOfWeek: [2], timeFrom: '22:00', timeUntil: '02:00' })]
  expect(elegida(nocturna, new Date('2027-01-06T07:00:00.000Z'))).toBe('d1')
  expect(elegida(nocturna, new Date('2027-01-05T07:00:00.000Z'))).toBeNull()
})

it('la hora es la del negocio: el martes a las 23:30 en Tijuana todavía es martes', () => {
  const martes = [regla({ daysOfWeek: [2] })]
  expect(elegirRegla(martes, CORTE, new Date('2027-01-06T07:30:00.000Z'), 'America/Tijuana', null)?.id).toBe('d1')
  expect(elegirRegla(martes, CORTE, new Date('2027-01-06T07:30:00.000Z'), ZONA, null)).toBeNull()
})
