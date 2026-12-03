/**
 * parseDbDateRange runtime-TZ-independence (2026-06-15). On a UTC Node host (prod
 * default — no TZ set) a bare "YYYY-MM-DD" used to be parsed as UTC midnight, so
 * venueStartOfDay floored it to the PREVIOUS day → the whole range shifted a day
 * earlier (income statement / org dashboard reported the wrong days on prod).
 * These exact-ISO assertions hold under ANY host TZ now; they would have FAILED
 * under TZ=UTC before the fix.
 */
import { parseDbDateRange } from '../../../src/utils/datetime'
import { BadRequestError } from '../../../src/errors/AppError'

describe('parseDbDateRange — venue-local day boundaries, runtime-TZ-independent', () => {
  it('bare YYYY-MM-DD range → exact venue-local boundaries in real UTC (Mexico, UTC-6)', () => {
    const { from, to } = parseDbDateRange('2026-06-02', '2026-06-15', 'America/Mexico_City')
    expect(from.toISOString()).toBe('2026-06-02T06:00:00.000Z') // jun-2 00:00 Mexico
    expect(to.toISOString()).toBe('2026-06-16T05:59:59.999Z') // end of jun-15 Mexico (whole last day in)
  })

  it('includes the WHOLE toDate day (end-of-day, not midnight)', () => {
    const { to } = parseDbDateRange('2026-06-02', '2026-06-02', 'America/Mexico_City')
    expect(to.toISOString()).toBe('2026-06-03T05:59:59.999Z')
  })

  it('honors the venue timezone (UTC venue = literal UTC day)', () => {
    const { from, to } = parseDbDateRange('2026-06-02', '2026-06-02', 'UTC')
    expect(from.toISOString()).toBe('2026-06-02T00:00:00.000Z')
    expect(to.toISOString()).toBe('2026-06-02T23:59:59.999Z')
  })

  it('a full ISO instant is treated as the venue-day containing it (unchanged path, also TZ-independent)', () => {
    const { from, to } = parseDbDateRange('2026-06-02T06:00:00.000Z', '2026-06-02T06:00:00.000Z', 'America/Mexico_City')
    expect(from.toISOString()).toBe('2026-06-02T06:00:00.000Z')
    expect(to.toISOString()).toBe('2026-06-03T05:59:59.999Z')
  })
})

/**
 * Regresión (2026-06-16, hallazgo de /full-testing): una fecha con FORMATO válido pero
 * IRREAL (mes 13, día 99, 30-feb) pasaba el regex de Zod y reventaba aquí con un Error
 * genérico → HTTP 500. Ahora lanza BadRequestError → HTTP 400. Cubre income-statement,
 * business-summary y banks (todos via parseDbDateRange) + cualquier otro caller.
 */
describe('parseDbDateRange — fechas inválidas → BadRequestError (400, no 500)', () => {
  it('mes inexistente (2026-13-99) lanza BadRequestError', () => {
    expect(() => parseDbDateRange('2026-13-99', '2026-12-31', 'America/Mexico_City')).toThrow(BadRequestError)
  })

  it('día inexistente (30 de febrero) lanza BadRequestError', () => {
    expect(() => parseDbDateRange('2026-01-01', '2026-02-30', 'America/Mexico_City')).toThrow(BadRequestError)
  })

  it('el error es 400 (statusCode), no 500', () => {
    try {
      parseDbDateRange('2026-99-99', '2026-12-31', 'America/Mexico_City')
      throw new Error('no lanzó')
    } catch (e: any) {
      expect(e).toBeInstanceOf(BadRequestError)
      expect(e.statusCode).toBe(400)
    }
  })

  it('una fecha real sigue funcionando (no rompimos el camino feliz)', () => {
    expect(() => parseDbDateRange('2026-02-28', '2026-12-31', 'America/Mexico_City')).not.toThrow()
  })
})

/**
 * Día de negocio (hz:117e7d39:D6): con `horaDeCorte`, el rango va de corte a corte (4:00 a 3:59:59.999 del día siguiente).
 * Sin él, exactamente lo de siempre (fiscal y organización no lo pasan): lo fijan las pruebas de arriba, que no cambian.
 */
describe('parseDbDateRange — con hora de corte (día de negocio)', () => {
  afterEach(() => jest.useRealTimers())

  it('un día suelto va de las 4:00 a las 3:59:59.999 del día siguiente', () => {
    const { from, to } = parseDbDateRange('2026-12-05', '2026-12-05', 'America/Mexico_City', 1, 4)
    expect(from.toISOString()).toBe('2026-12-05T10:00:00.000Z')
    expect(to.toISOString()).toBe('2026-12-06T09:59:59.999Z')
  })

  it('un instante se lleva al día de negocio que lo contiene (la 1:30 a. m. del 6 es del 5)', () => {
    const { from, to } = parseDbDateRange('2026-12-06T07:30:00Z', '2026-12-06T07:30:00Z', 'America/Mexico_City', 1, 4)
    expect(from.toISOString()).toBe('2026-12-05T10:00:00.000Z')
    expect(to.toISOString()).toBe('2026-12-06T09:59:59.999Z')
  })

  it('sin hora de corte, el mismo día sigue siendo de medianoche a medianoche', () => {
    const { from, to } = parseDbDateRange('2026-12-05', '2026-12-05', 'America/Mexico_City', 1)
    expect(from.toISOString()).toBe('2026-12-05T06:00:00.000Z')
    expect(to.toISOString()).toBe('2026-12-06T05:59:59.999Z')
  })

  it('sin fechas: desde hace `defaultDays` días de negocio hasta el fin de hoy de negocio', () => {
    jest.useFakeTimers({ now: new Date('2026-12-06T07:30:00.000Z') }) // 1:30 a. m. del 6: hoy de negocio es el 5
    const { from, to } = parseDbDateRange(undefined, undefined, 'America/Mexico_City', 1, 4)
    expect(from.toISOString()).toBe('2026-12-04T10:00:00.000Z')
    expect(to.toISOString()).toBe('2026-12-06T09:59:59.999Z')
  })

  it('una fecha irreal sigue siendo 400', () => {
    expect(() => parseDbDateRange('2026-02-30', '2026-03-01', 'America/Mexico_City', 1, 4)).toThrow(BadRequestError)
  })

  it('una hora de corte `null` (un llamador sin tipos) toma la ruta de siempre en vez de reventar', () => {
    const { from, to } = parseDbDateRange('2026-12-05', '2026-12-05', 'America/Mexico_City', 1, null as unknown as undefined)
    expect(from.toISOString()).toBe('2026-12-05T06:00:00.000Z')
    expect(to.toISOString()).toBe('2026-12-06T05:59:59.999Z')
  })
})
