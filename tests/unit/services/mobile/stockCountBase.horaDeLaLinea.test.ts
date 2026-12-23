import { EDAD_MAXIMA_DE_UNA_LINEA_MS, contadoHaceMsInvalido, horaDeLaLinea } from '@/services/mobile/stockCountBase'

/**
 * D10: la hora de cada línea es la base del ajuste al confirmar. Antes el PUT la re-estampaba con «ahora» en cada
 * envío, y las apps re-mandan todas las líneas al confirmar: lo vendido entre contar y confirmar se perdía.
 */
describe('horaDeLaLinea — la hora desde la que cuenta una línea', () => {
  const ahora = new Date('2026-12-02T16:30:00.000Z')
  const previa = new Date('2026-12-02T16:10:00.000Z')
  const base = { previa: null, cantidadPrevia: null, cantidadNueva: 1, aperturaDelCompleto: null, ahora }

  it('usa «ahora − contadoHaceMs» (una duración del aparato: su reloj desfasado no la mueve)', () => {
    expect(horaDeLaLinea({ ...base, contadoHaceMs: 10 * 60_000 }).toISOString()).toBe('2026-12-02T16:20:00.000Z')
  })

  it('un cíclico NO se acota a su apertura (ANDROID lo crea en el servidor hasta confirmar)', () => {
    expect(horaDeLaLinea({ ...base, contadoHaceMs: 60 * 60_000 }).toISOString()).toBe('2026-12-02T15:30:00.000Z')
  })

  it('un completo sí se acota a su apertura: no se pudo contar antes de que existiera', () => {
    const apertura = new Date('2026-12-02T16:00:00.000Z')
    expect(horaDeLaLinea({ ...base, contadoHaceMs: 60 * 60_000, aperturaDelCompleto: apertura })).toEqual(apertura)
  })

  it('acota la edad a [0, 48 h]: una duración negativa es «ahora» y una enorme no arrastra semanas', () => {
    expect(horaDeLaLinea({ ...base, contadoHaceMs: -5000 })).toEqual(ahora)
    expect(horaDeLaLinea({ ...base, contadoHaceMs: 30 * 24 * 3600_000 })).toEqual(new Date(ahora.getTime() - EDAD_MAXIMA_DE_UNA_LINEA_MS))
  })

  it('la MISMA cantidad conserva su hora aunque traiga duración: otra tablet que retoma re-manda la hora del servidor con su reloj', () => {
    expect(horaDeLaLinea({ ...base, contadoHaceMs: 5 * 60_000, previa, cantidadPrevia: '10.000', cantidadNueva: 10 })).toEqual(previa)
  })

  it('compara a tres decimales, como la guarda la base (1.0004 re-mandado sigue siendo 1.000)', () => {
    expect(horaDeLaLinea({ ...base, contadoHaceMs: undefined, previa, cantidadPrevia: '1.000', cantidadNueva: 1.0004 })).toEqual(previa)
  })

  it('app vieja (sin duración) que re-manda la MISMA cantidad: conserva la hora que tenía', () => {
    expect(horaDeLaLinea({ ...base, contadoHaceMs: undefined, previa, cantidadPrevia: '10.000', cantidadNueva: 10 })).toEqual(previa)
  })

  it('app vieja con OTRA cantidad, o una línea que nunca se contó: «ahora»', () => {
    expect(horaDeLaLinea({ ...base, contadoHaceMs: undefined, previa, cantidadPrevia: 10, cantidadNueva: 9 })).toEqual(ahora)
    expect(horaDeLaLinea({ ...base, contadoHaceMs: undefined })).toEqual(ahora)
  })

  it('una duración que no es número se ignora y sigue la regla de siempre (nunca tumba el PUT)', () => {
    expect(horaDeLaLinea({ ...base, contadoHaceMs: '600000', previa, cantidadPrevia: 10, cantidadNueva: 9 })).toEqual(ahora)
    expect(horaDeLaLinea({ ...base, contadoHaceMs: Number.NaN })).toEqual(ahora)
    expect(contadoHaceMsInvalido('600000')).toBe(true)
    expect(contadoHaceMsInvalido(undefined)).toBe(false)
    expect(contadoHaceMsInvalido(null)).toBe(false)
    expect(contadoHaceMsInvalido(1500)).toBe(false)
  })
})
