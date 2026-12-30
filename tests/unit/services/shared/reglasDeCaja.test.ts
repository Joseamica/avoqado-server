/**
 * hz:2eb4740a:D15 · qué regla le toca a un producto a cierta hora. Es la MISMA elección que hace la caja (`AutomaticosDeCaja.elegir` en
 * ANDROID); aquí la usa el SERVIDOR para la cuenta de una cita, que nadie arma a mano. La lectura de la base: `automaticosDeLaCaja.test.ts`.
 */
import { elegirRegla, type ReglaConAlcance } from '@/services/shared/reglasDeCaja'

const ZONA = 'America/Mexico_City'
// Martes 5-ene-2027, 11:00 en la Ciudad de México.
const MARTES_11AM = new Date('2027-01-05T17:00:00.000Z')
const CORTE = { id: 'corte', categoryId: 'cabello' }

const regla = (cambio: Partial<ReglaConAlcance> = {}): ReglaConAlcance => ({
  id: 'd1',
  name: 'Martes de corte',
  value: 20,
  priority: 0,
  scope: 'ITEM',
  productIds: ['corte'],
  categoryIds: [],
  validFrom: null,
  validUntil: null,
  daysOfWeek: [],
  timeFrom: null,
  timeUntil: null,
  ...cambio,
})
const elegida = (reglas: ReglaConAlcance[], hora = MARTES_11AM, producto: { id: string; categoryId: string | null } = CORTE) =>
  elegirRegla(reglas, producto, hora, ZONA)?.id ?? null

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
  const sinCategoria = { id: 'corte', categoryId: null }
  expect(elegida([regla({ scope: 'CATEGORY', productIds: [], categoryIds: ['cabello'] })], MARTES_11AM, sinCategoria)).toBeNull()
  expect(elegida([regla({ scope: 'CATEGORY', productIds: [], categoryIds: [] })], MARTES_11AM, sinCategoria)).toBe('d1')
})

it('la primera de la lista que le toca: el orden (prioridad, %, id) ya viene de la lectura, y una que no toca no le quita el lugar', () => {
  expect(elegida([regla({ id: 'a', daysOfWeek: [3] }), regla({ id: 'b' }), regla({ id: 'c' })])).toBe('b')
})

it('🔴 cruza la medianoche: «martes de 22:00 a 02:00» cuenta para el miércoles a la 1:00, y no para el martes a la 1:00', () => {
  const nocturna = [regla({ daysOfWeek: [2], timeFrom: '22:00', timeUntil: '02:00' })]
  expect(elegida(nocturna, new Date('2027-01-06T07:00:00.000Z'))).toBe('d1')
  expect(elegida(nocturna, new Date('2027-01-05T07:00:00.000Z'))).toBeNull()
})

it('la hora es la del negocio: el martes a las 23:30 en Tijuana todavía es martes', () => {
  const martes = [regla({ daysOfWeek: [2] })]
  expect(elegirRegla(martes, CORTE, new Date('2027-01-06T07:30:00.000Z'), 'America/Tijuana')?.id).toBe('d1')
  expect(elegirRegla(martes, CORTE, new Date('2027-01-06T07:30:00.000Z'), ZONA)).toBeNull()
})
