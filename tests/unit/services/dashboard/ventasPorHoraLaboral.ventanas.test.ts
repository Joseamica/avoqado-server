/**
 * «Ventas por hora laboral» (hz:117e7d39:D5): la ventana del día de negocio (4:00 a. m. a 4:00 a. m. del día siguiente) y el
 * periodo anterior. Función pura: no toca la base.
 */
import { BadRequestError } from '@/errors/AppError'
import { cifraPorHora, ventanasDeNegocio } from '@/services/dashboard/ventasPorHoraLaboral.service'

const MX = 'America/Mexico_City'
const z = (iso: string) => new Date(iso)
const horas = (v: { inicio: Date; fin: Date }) => (v.fin.getTime() - v.inicio.getTime()) / 3_600_000

describe('ventanasDeNegocio (hz:117e7d39:D5)', () => {
  it('un día que ya terminó: de las 4:00 a las 4:00 del día siguiente; el anterior, el día de antes', () => {
    // mar 3-nov-2026, 10:00 a. m. en la Ciudad de México.
    const r = ventanasDeNegocio('2026-11-02', '2026-11-02', MX, z('2026-11-03T16:00:00.000Z'))
    expect(r.actual).toEqual({ inicio: z('2026-11-02T10:00:00.000Z'), fin: z('2026-11-03T10:00:00.000Z'), enCurso: false })
    expect(r.anterior).toEqual({ inicio: z('2026-11-01T10:00:00.000Z'), fin: z('2026-11-02T10:00:00.000Z'), enCurso: false })
  })

  it('a las 2:00 a. m. todavía corre el día de negocio de ayer: termina «ahora» y el anterior se corta a la misma hora', () => {
    // mar 3-nov-2026, 2:00 a. m.: el lunes 2 sigue en curso.
    const r = ventanasDeNegocio('2026-11-02', '2026-11-02', MX, z('2026-11-03T08:00:00.000Z'))
    expect(r.actual).toEqual({ inicio: z('2026-11-02T10:00:00.000Z'), fin: z('2026-11-03T08:00:00.000Z'), enCurso: true })
    // dom 1-nov 4:00 a. m. a lun 2-nov 2:00 a. m.
    expect(r.anterior).toEqual({ inicio: z('2026-11-01T10:00:00.000Z'), fin: z('2026-11-02T08:00:00.000Z'), enCurso: false })
  })

  it('un día que todavía no empieza (la fecha de hoy a las 2:00 a. m.) lo dice y no tiene anterior', () => {
    const r = ventanasDeNegocio('2026-11-03', '2026-11-03', MX, z('2026-11-03T08:00:00.000Z'))
    expect(r.actual).toEqual({ noEmpieza: true, inicio: z('2026-11-03T10:00:00.000Z') })
    expect(r.anterior).toBeNull()
  })

  it('7 días en curso: el anterior son los 7 de antes, cortados a la misma hora del reloj', () => {
    // lun 2-nov-2026, 3:00 p. m.
    const r = ventanasDeNegocio('2026-10-27', '2026-11-02', MX, z('2026-11-02T21:00:00.000Z'))
    expect(r.actual).toEqual({ inicio: z('2026-10-27T10:00:00.000Z'), fin: z('2026-11-02T21:00:00.000Z'), enCurso: true })
    expect(r.anterior).toEqual({ inicio: z('2026-10-20T10:00:00.000Z'), fin: z('2026-10-26T21:00:00.000Z'), enCurso: false })
  })

  it('Tijuana: el día del cambio de horario dura 23 h en marzo y 25 h en noviembre (4:00 locales de cada fecha)', () => {
    const lejos = z('2027-01-01T00:00:00.000Z')
    const marzo = ventanasDeNegocio('2026-03-07', '2026-03-07', 'America/Tijuana', lejos).actual
    const noviembre = ventanasDeNegocio('2026-10-31', '2026-10-31', 'America/Tijuana', lejos).actual
    expect(marzo).toEqual({ inicio: z('2026-03-07T12:00:00.000Z'), fin: z('2026-03-08T11:00:00.000Z'), enCurso: false })
    expect(horas(marzo as { inicio: Date; fin: Date })).toBe(23)
    expect(noviembre).toEqual({ inicio: z('2026-10-31T11:00:00.000Z'), fin: z('2026-11-01T12:00:00.000Z'), enCurso: false })
    expect(horas(noviembre as { inicio: Date; fin: Date })).toBe(25)
  })

  it('Tijuana, Codex código r1 #2: si la misma hora de ayer no existió (el salto de marzo), el anterior se corta en el salto', () => {
    // lun 9-mar-2026, 2:30 a. m. en Tijuana (ya en horario de verano, UTC−7): todavía corre el día de negocio del domingo 8.
    // El domingo el reloj saltó de 2:00 a 3:00: las «2:30 de ayer» no existieron. Cortar en 3:30 sumaría media hora de más.
    const r = ventanasDeNegocio('2026-03-08', '2026-03-08', 'America/Tijuana', z('2026-03-09T09:30:00.000Z'))
    expect(r.actual).toEqual({ inicio: z('2026-03-08T11:00:00.000Z'), fin: z('2026-03-09T09:30:00.000Z'), enCurso: true })
    // sáb 7 4:00 a. m. (UTC−8) al salto del domingo 8 (2:00 UTC−8 = 3:00 UTC−7 = 10:00 UTC).
    expect(r.anterior).toEqual({ inicio: z('2026-03-07T12:00:00.000Z'), fin: z('2026-03-08T10:00:00.000Z'), enCurso: false })
  })

  it('Codex código r2 #3: un salto de media hora (Lord Howe) también se corta en el salto, no 15 min después', () => {
    // lun 5-oct-2026, 2:15 a. m. (UTC+11): el domingo 4 el reloj saltó de 2:00 (UTC+10:30) a 2:30; las «2:15 de ayer» no existieron.
    const r = ventanasDeNegocio('2026-10-04', '2026-10-04', 'Australia/Lord_Howe', z('2026-10-04T15:15:00.000Z'))
    expect(r.actual).toEqual({ inicio: z('2026-10-03T17:00:00.000Z'), fin: z('2026-10-04T15:15:00.000Z'), enCurso: true })
    expect(r.anterior).toEqual({ inicio: z('2026-10-02T17:30:00.000Z'), fin: z('2026-10-03T15:30:00.000Z'), enCurso: false })
  })

  it('con el periodo de comparación que eligió el dueño (el mismo lunes de la semana pasada), en curso: hasta la misma hora de ESE día', () => {
    // lun 2-nov-2026, 3:00 p. m., contra el lunes 26-oct.
    const r = ventanasDeNegocio('2026-11-02', '2026-11-02', MX, z('2026-11-02T21:00:00.000Z'), { desde: '2026-10-26', hasta: '2026-10-26' })
    expect(r.actual).toEqual({ inicio: z('2026-11-02T10:00:00.000Z'), fin: z('2026-11-02T21:00:00.000Z'), enCurso: true })
    expect(r.anterior).toEqual({ inicio: z('2026-10-26T10:00:00.000Z'), fin: z('2026-10-26T21:00:00.000Z'), enCurso: false })
    // Ya terminado, el de comparación va completo.
    const lejos = ventanasDeNegocio('2026-11-02', '2026-11-02', MX, z('2026-12-01T00:00:00.000Z'), {
      desde: '2026-10-26',
      hasta: '2026-10-26',
    })
    expect(lejos.anterior).toEqual({ inicio: z('2026-10-26T10:00:00.000Z'), fin: z('2026-10-27T10:00:00.000Z'), enCurso: false })
  })

  it('mes contra el mes anterior en curso: octubre hasta el 15 a la misma hora; marzo 31 contra febrero: febrero completo', () => {
    const nov = ventanasDeNegocio('2026-11-01', '2026-11-30', MX, z('2026-11-15T18:00:00.000Z'), {
      desde: '2026-10-01',
      hasta: '2026-10-31',
    })
    expect(nov.anterior).toEqual({ inicio: z('2026-10-01T10:00:00.000Z'), fin: z('2026-10-15T18:00:00.000Z'), enCurso: false })
    const mar = ventanasDeNegocio('2026-03-01', '2026-03-31', MX, z('2026-03-31T18:00:00.000Z'), {
      desde: '2026-02-01',
      hasta: '2026-02-28',
    })
    expect(mar.anterior).toEqual({ inicio: z('2026-02-01T10:00:00.000Z'), fin: z('2026-03-01T10:00:00.000Z'), enCurso: false })
  })

  it('Codex panel r1 #1 y r2 #2: con lo que se movió la comparación (un mes), se corta a la misma hora un mes antes, con el reloj de la petición', () => {
    // vie 31-oct-2026, 12:00: «Este mes» contra septiembre: septiembre hasta el 30 a las 12:00 (no 30 días antes).
    const r = ventanasDeNegocio('2026-10-01', '2026-10-31', MX, z('2026-10-31T18:00:00.000Z'), {
      desde: '2026-09-01',
      hasta: '2026-09-30',
      mover: 'P1M',
    })
    expect(r.anterior).toEqual({ inicio: z('2026-09-01T10:00:00.000Z'), fin: z('2026-09-30T18:00:00.000Z'), enCurso: false })
    // Ya terminado, la comparación va completa.
    const terminado = ventanasDeNegocio('2026-10-01', '2026-10-31', MX, z('2026-11-15T18:00:00.000Z'), {
      desde: '2026-09-01',
      hasta: '2026-09-30',
      mover: 'P1M',
    })
    expect(terminado.anterior?.fin).toEqual(z('2026-10-01T10:00:00.000Z'))
  })

  it('Codex panel r2 #3: con el desplazamiento del Inicio, el salto de horario de Tijuana también se corta en el salto', () => {
    const r = ventanasDeNegocio('2026-03-08', '2026-03-08', 'America/Tijuana', z('2026-03-09T09:30:00.000Z'), {
      desde: '2026-03-07',
      hasta: '2026-03-07',
      mover: 'P1D',
    })
    expect(r.anterior).toEqual({ inicio: z('2026-03-07T12:00:00.000Z'), fin: z('2026-03-08T10:00:00.000Z'), enCurso: false })
  })

  it('un desplazamiento inválido, cero, negativo o de más de tres años es 400', () => {
    for (const mover of ['ayer', 'P0D', '-P1D', 'P4Y']) {
      expect(() =>
        ventanasDeNegocio('2026-11-02', '2026-11-02', MX, z('2026-11-02T21:00:00.000Z'), {
          desde: '2026-10-26',
          hasta: '2026-10-26',
          mover,
        }),
      ).toThrow(BadRequestError)
    }
  })

  it('Codex panel r1 #7: el año anterior de un rango de 366 días puede traer el 29 de febrero (367 días) y se acepta', () => {
    const r = ventanasDeNegocio('2024-03-01', '2025-03-01', MX, z('2026-01-01T00:00:00.000Z'), { desde: '2023-03-01', hasta: '2024-03-01' })
    expect(r.anterior?.inicio).toEqual(z('2023-03-01T10:00:00.000Z'))
  })

  it('un periodo de comparación que no es anterior, al revés o de más de 366 días es 400', () => {
    const t = z('2026-11-02T21:00:00.000Z')
    for (const c of [
      { desde: '2026-11-02', hasta: '2026-11-02' },
      { desde: '2026-10-27', hasta: '2026-10-26' },
      { desde: '2024-01-01', hasta: '2025-01-03' },
      { desde: '26-oct', hasta: '2026-10-26' },
      { desde: '2026-10-26', hasta: '2026-10-32' },
    ]) {
      expect(() => ventanasDeNegocio('2026-11-02', '2026-11-02', MX, t, c)).toThrow(BadRequestError)
    }
  })

  it('una zona guardada inválida («GMT-6») se calcula con la de fábrica, sin tumbar la tarjeta', () => {
    const ahora = z('2026-11-03T16:00:00.000Z')
    expect(ventanasDeNegocio('2026-11-02', '2026-11-02', 'GMT-6', ahora)).toEqual(ventanasDeNegocio('2026-11-02', '2026-11-02', MX, ahora))
    expect(ventanasDeNegocio('2026-11-02', '2026-11-02', null, ahora)).toEqual(ventanasDeNegocio('2026-11-02', '2026-11-02', MX, ahora))
  })

  it('366 días se aceptan; fechas inválidas, al revés o de más de 366 días son 400', () => {
    const ahora = z('2027-06-01T00:00:00.000Z')
    expect(() => ventanasDeNegocio('2025-01-01', '2026-01-01', MX, ahora)).not.toThrow()
    for (const [desde, hasta] of [
      ['2026-02-30', '2026-03-01'],
      ['2026-11-02', 'mañana'],
      ['2026-11-05', '2026-11-02'],
      ['2025-01-01', '2026-01-02'],
    ]) {
      expect(() => ventanasDeNegocio(desde, hasta, MX, ahora)).toThrow(BadRequestError)
    }
  })
})

describe('cifraPorHora: lo cobrado ÷ las horas, al centavo exacto (hz:117e7d39:D5)', () => {
  it('redondea el medio centavo hacia arriba sin el error del punto flotante (Codex código r1 #3 y r2 #1)', () => {
    expect(cifraPorHora(1200, 14400)).toBe(300)
    expect(cifraPorHora(146.73, 7200)).toBe(73.37) // 73.365
    expect(cifraPorHora(1142.89, 25222.4)).toBe(163.13) // 7 h 22.4 s: 163.125
  })
  it('sin horas no hay cifra (null, no $0); con horas y sin cobros, $0', () => {
    expect(cifraPorHora(500, 0)).toBeNull()
    expect(cifraPorHora(0, 3600)).toBe(0)
  })
})

describe('fechas que no existieron (Codex código r3 #2)', () => {
  it('Samoa se saltó el 30-dic-2011: pedir ese día es 400, no el día siguiente', () => {
    expect(() => ventanasDeNegocio('2011-12-30', '2011-12-30', 'Pacific/Apia', z('2012-06-01T00:00:00.000Z'))).toThrow(BadRequestError)
  })
})
