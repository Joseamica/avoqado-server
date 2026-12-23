/**
 * El día de negocio (hz:117e7d39:D6): el día de ventas se corta a las 4:00 a. m. en la zona del negocio, no a medianoche.
 * Correr con `TZ=UTC` y con `TZ=America/Mexico_City`: nada aquí puede depender de la zona del proceso.
 */
import { BUSINESS_DAY_START_HOUR } from '@/services/shared/cashDrawerAutoClose'
import {
  HORA_DE_CORTE,
  diaDeNegocioDe,
  finDelDiaDeNegocio,
  hoyDeNegocio,
  inicioDelDiaDeNegocio,
  pideDiaDeNegocio,
} from '@/utils/diaDeNegocio'
import { diaDeNegocioSqlRaw, truncarAlNegocioSqlRaw } from '@/utils/diaDeNegocioSql'
import { addCivilDays } from '@/utils/venueDateKeys'

const CDMX = 'America/Mexico_City'
const iso = (d: Date) => d.toISOString()

describe('día de negocio — el corte de las 4:00', () => {
  it('la hora de corte es UNA: la caja usa la misma', () => {
    expect(HORA_DE_CORTE).toBe(4)
    expect(BUSINESS_DAY_START_HOUR).toBe(HORA_DE_CORTE)
  })

  it('el día empieza a las 4:00 de la zona del negocio (y a medianoche con hora 0)', () => {
    expect(iso(inicioDelDiaDeNegocio('2026-12-05', CDMX))).toBe('2026-12-05T10:00:00.000Z')
    expect(iso(inicioDelDiaDeNegocio('2026-12-05', CDMX, 0))).toBe('2026-12-05T06:00:00.000Z')
  })

  it('termina 1 ms antes de que empiece el siguiente', () => {
    expect(iso(finDelDiaDeNegocio('2026-12-05', CDMX))).toBe('2026-12-06T09:59:59.999Z')
  })

  it('la madrugada es del día anterior; a las 4:00 en punto empieza el nuevo', () => {
    expect(diaDeNegocioDe(new Date('2026-12-06T07:30:00.000Z'), CDMX)).toBe('2026-12-05') // 01:30 del 6
    expect(diaDeNegocioDe(new Date('2026-12-06T09:59:59.999Z'), CDMX)).toBe('2026-12-05') // 03:59:59.999 del 6
    expect(diaDeNegocioDe(new Date('2026-12-06T10:00:00.000Z'), CDMX)).toBe('2026-12-06') // 04:00 del 6
  })

  it('hoy de negocio: a la 1:30 a. m. todavía es ayer', () => {
    expect(hoyDeNegocio(CDMX, new Date('2026-12-06T07:30:00.000Z'))).toBe('2026-12-05')
    expect(hoyDeNegocio(CDMX, new Date('2026-12-06T18:00:00.000Z'))).toBe('2026-12-06')
  })

  it('una zona inválida cae en la de México, como el resto de la plataforma', () => {
    expect(iso(inicioDelDiaDeNegocio('2026-12-05', 'GMT-6'))).toBe('2026-12-05T10:00:00.000Z')
    expect(diaDeNegocioDe(new Date('2026-12-06T07:30:00.000Z'), "'; DROP TABLE x;--")).toBe('2026-12-05')
  })

  it('una fecha irreal o mal escrita se rechaza (nunca se recorre en silencio)', () => {
    expect(() => inicioDelDiaDeNegocio('2026-02-30', CDMX)).toThrow()
    expect(() => finDelDiaDeNegocio('2026-02-30', CDMX)).toThrow()
    expect(() => inicioDelDiaDeNegocio('2026-12-5', CDMX)).toThrow()
    expect(() => inicioDelDiaDeNegocio('2026-12-05T00:00:00Z', CDMX)).toThrow()
  })

  it('la hora tiene que ser un entero de 0 a 23', () => {
    for (const mala of [24, -1, 1.5, NaN, '4; DROP' as unknown as number]) {
      expect(() => inicioDelDiaDeNegocio('2026-12-05', CDMX, mala)).toThrow()
      expect(() => diaDeNegocioDe(new Date('2026-12-06T07:30:00.000Z'), CDMX, mala)).toThrow()
    }
  })
})

/**
 * Cambio de horario. Regla fijada aquí: una hora local que no existe (salto de primavera) se va a la siguiente que sí existe; una
 * hora que se repite (otoño) toma la PRIMERA vez. Tijuana (Pacífico), Ojinaga (Centro) y Ciudad Juárez (Montaña) siguen las fechas
 * de EE. UU.: 8-mar-2026 y 1-nov-2026, a las 2:00.
 */
describe('día de negocio — cambio de horario en la frontera', () => {
  // [zona, día, hora] → inicio esperado
  const fijos: Array<[string, string, number, string]> = [
    // con el corte de 4:00 no hay hora rara: 04:00 PDT / PST
    ['America/Tijuana', '2026-03-08', 4, '2026-03-08T11:00:00.000Z'],
    ['America/Tijuana', '2026-11-01', 4, '2026-11-01T12:00:00.000Z'],
    // 02:00 no existe el 8-mar: la siguiente hora válida es la del salto (03:00 PDT)
    ['America/Tijuana', '2026-03-08', 2, '2026-03-08T10:00:00.000Z'],
    ['America/Ojinaga', '2026-03-08', 2, '2026-03-08T08:00:00.000Z'],
    ['America/Ciudad_Juarez', '2026-03-08', 2, '2026-03-08T09:00:00.000Z'],
    // 01:00 se repite el 1-nov: la primera vez (todavía en horario de verano)
    ['America/Tijuana', '2026-11-01', 1, '2026-11-01T08:00:00.000Z'],
    ['America/Ojinaga', '2026-11-01', 1, '2026-11-01T06:00:00.000Z'],
    ['America/Ciudad_Juarez', '2026-11-01', 1, '2026-11-01T07:00:00.000Z'],
  ]
  it.each(fijos)('%s %s a las %i:00 empieza en %s', (zona, dia, hora, esperado) => {
    expect(iso(inicioDelDiaDeNegocio(dia, zona, hora))).toBe(esperado)
  })

  const zonas = ['America/Tijuana', 'America/Ojinaga', 'America/Ciudad_Juarez']
  const dias = ['2026-03-07', '2026-03-08', '2026-03-09', '2026-10-31', '2026-11-01', '2026-11-02']
  const casos = zonas.flatMap(zona => dias.flatMap(dia => [4, 2, 1].map(hora => [zona, dia, hora] as const)))

  it.each(casos)('%s %s con hora %i: los días se tocan sin hueco y cada instante cae en su día', (zona, dia, hora) => {
    const inicio = inicioDelDiaDeNegocio(dia, zona, hora).getTime()
    const fin = finDelDiaDeNegocio(dia, zona, hora).getTime()
    const siguiente = addCivilDays(dia, 1)
    expect(fin + 1).toBe(inicioDelDiaDeNegocio(siguiente, zona, hora).getTime())
    // dura 23, 24 o 25 horas, nunca otra cosa
    expect([23, 24, 25]).toContain((fin + 1 - inicio) / 3_600_000)
    expect(diaDeNegocioDe(new Date(inicio - 1), zona, hora)).toBe(addCivilDays(dia, -1))
    expect(diaDeNegocioDe(new Date(fin + 1), zona, hora)).toBe(siguiente)
    for (let t = inicio; t <= fin; t += 5 * 60_000) expect(diaDeNegocioDe(new Date(t), zona, hora)).toBe(dia)
    expect(diaDeNegocioDe(new Date(fin), zona, hora)).toBe(dia)
  })
})

describe('día de negocio — SQL', () => {
  const pared = `((o."createdAt" AT TIME ZONE 'UTC') AT TIME ZONE 'America/Mexico_City')`

  it('el día de una fila: su hora local menos el corte, como fecha', () => {
    const sql = diaDeNegocioSqlRaw(CDMX, 'o."createdAt"')
    expect(sql).toContain("- INTERVAL '4 hours'")
    expect(sql).toContain('::date')
    expect(sql).toBe(`(${pared} - INTERVAL '4 hours')::date`)
  })

  it('agrupar por día, semana o mes de negocio: corta en la pared y regresa al instante de las 4:00', () => {
    expect(truncarAlNegocioSqlRaw(CDMX, 'o."createdAt"', 'week')).toBe(
      `((DATE_TRUNC('week', ${pared} - INTERVAL '4 hours') + INTERVAL '4 hours') AT TIME ZONE 'America/Mexico_City')`,
    )
  })

  it('una hora que no es entero 0–23 nunca llega al SQL', () => {
    for (const mala of [24, -1, 2.5, '4; DROP' as unknown as number]) {
      expect(() => diaDeNegocioSqlRaw(CDMX, 'o."createdAt"', mala)).toThrow()
      expect(() => truncarAlNegocioSqlRaw(CDMX, 'o."createdAt"', 'day', mala)).toThrow()
    }
    expect(() => truncarAlNegocioSqlRaw(CDMX, 'o."createdAt"', "day'); DROP" as 'day')).toThrow()
  })

  it('una zona inválida cae en la de México y nunca se interpola tal cual', () => {
    expect(diaDeNegocioSqlRaw("'; DROP TABLE x;--", 'o."createdAt"')).toBe(`(${pared} - INTERVAL '4 hours')::date`)
  })
})

describe('pideDiaDeNegocio — la bandera diaDeNegocio=1 del panel', () => {
  it("sólo '1' o 'true' la prenden", () => {
    expect(pideDiaDeNegocio({ diaDeNegocio: '1' })).toBe(true)
    expect(pideDiaDeNegocio({ diaDeNegocio: 'true' })).toBe(true)
  })

  it('todo lo demás la deja apagada (así llaman las apps de hoy)', () => {
    expect(pideDiaDeNegocio({})).toBe(false)
    expect(pideDiaDeNegocio({ diaDeNegocio: '0' })).toBe(false)
    expect(pideDiaDeNegocio({ diaDeNegocio: 'TRUE' })).toBe(false)
    expect(pideDiaDeNegocio({ diaDeNegocio: ['1'] })).toBe(false)
    expect(pideDiaDeNegocio({ diaDeNegocio: 1 })).toBe(false)
    expect(pideDiaDeNegocio({ diaDeNegocio: true })).toBe(false)
  })
})
