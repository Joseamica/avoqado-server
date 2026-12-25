/**
 * D1 (hz:47b359b5:D1, tras D93 «B» como Square): «Ventas por artículo» lee las órdenes por su hora REAL, igual que el Resumen de
 * ventas. El POS pide los dos reportes del mismo día: una venta sin internet de las 23:50 que subió a las 00:10 salía el día 11 en
 * el Resumen y el 12 en Ventas por artículo. Ahora las tres consultas (artículos, promociones y barras) filtran, agrupan y cortan por
 * hora con «hora del aparato ?? llegada». La prueba con Postgres de verdad es `tests/integration/dashboard/sales-by-item-hora-real`.
 */
import { getSalesByItem, recorridoDelHorario } from '@/services/dashboard/sales-by-item.dashboard.service'
import { prismaMock } from '@tests/__helpers__/setup'

const TZ = 'America/Mexico_City'
const RANGO = { startDate: '2026-11-11T06:00:00.000Z', endDate: '2026-11-12T05:59:59.999Z', timezone: TZ }
const REAL = 'COALESCE(o."clientCreatedAt", o."createdAt")'

function consultas(): string[] {
  return (prismaMock as any).$queryRawUnsafe.mock.calls.map((c: unknown[]) => String(c[0]))
}

describe('getSalesByItem — la hora real de lo vendido sin internet (D1)', () => {
  beforeEach(() => {
    ;(prismaMock as any).$queryRawUnsafe = jest.fn().mockResolvedValue([])
  })

  it('artículos y promociones filtran por la hora real, con la llegada ensanchada para usar el índice', async () => {
    await getSalesByItem('venue-1', { ...RANGO, reportType: 'summary' })
    const sqls = consultas()
    const articulos = sqls.find(s => s.includes('items_sold') && s.includes('units_sold'))!
    const promociones = sqls.find(s => s.includes('promotion_name'))!
    for (const sql of [articulos, promociones]) {
      expect(sql).toContain(`${REAL} >= ($2 AT TIME ZONE 'UTC')`)
      expect(sql).toContain(`${REAL} <= ($3 AT TIME ZONE 'UTC')`)
      expect(sql).toContain(`o."createdAt" <= (($3 AT TIME ZONE 'UTC')) + INTERVAL '25 hours'`)
      // Ya no queda el filtro viejo por la llegada sola.
      expect(sql).not.toContain(`o."createdAt" >= ($2 AT TIME ZONE 'UTC')`)
    }
  })

  it('las barras agrupan por la hora real del aparato en el reloj del negocio', async () => {
    await getSalesByItem('venue-1', { ...RANGO, reportType: 'days' })
    const barras = consultas().find(s => s.includes('as period'))!
    expect(barras).toContain(`DATE_TRUNC('day', ((${REAL} AT TIME ZONE 'UTC') AT TIME ZONE '${TZ}'))`)
    expect(barras).toContain(`${REAL} >= ($2 AT TIME ZONE 'UTC')`)
  })

  it('el filtro de horas (de 22:00 a 23:00) también mira la hora real', async () => {
    await getSalesByItem('venue-1', { ...RANGO, reportType: 'summary', startHour: '22:00', endHour: '23:00' })
    const articulos = consultas().find(s => s.includes('units_sold'))!
    expect(articulos).toContain(`EXTRACT(HOUR FROM ((${REAL} AT TIME ZONE 'UTC') AT TIME ZONE '${TZ}'))`)
    expect(articulos).not.toContain(`EXTRACT(HOUR FROM ((o."createdAt" AT TIME ZONE 'UTC')`)
  })

  it('el filtro de horas corta en el minuto pedido (06:00 a 14:18 = minutos 360 a 858), igual en la tabla y en las barras', async () => {
    await getSalesByItem('venue-1', { ...RANGO, reportType: 'hourlySum', startHour: '06:00', endHour: '14:18' })
    const conFiltro = consultas().filter(s => s.includes('BETWEEN 360 AND 858'))
    expect(conFiltro.some(s => s.includes('units_sold'))).toBe(true)
    expect(conFiltro.some(s => s.includes('promotion_name'))).toBe(true)
    expect(conFiltro.some(s => s.includes('as period'))).toBe(true)
  })

  it('un horario que pasa de medianoche (20:00 a 02:00) es «desde las 20:00 O hasta las 02:00», entre paréntesis, en las tres consultas', async () => {
    await getSalesByItem('venue-1', { ...RANGO, reportType: 'hourlySum', startHour: '20:00', endHour: '02:00' })
    const reloj = `((${REAL} AT TIME ZONE 'UTC') AT TIME ZONE '${TZ}')`
    const minuto = `EXTRACT(HOUR FROM ${reloj}) * 60 + EXTRACT(MINUTE FROM ${reloj})`
    // Sin los paréntesis, el OR soltaría el filtro del negocio y el de canceladas.
    const conFiltro = consultas().filter(s => s.includes(`AND (${minuto} >= 1200 OR ${minuto} <= 120)`))
    expect(conFiltro.some(s => s.includes('units_sold'))).toBe(true)
    expect(conFiltro.some(s => s.includes('promotion_name'))).toBe(true)
    expect(conFiltro.some(s => s.includes('as period'))).toBe(true)
    for (const sql of consultas()) expect(sql).not.toContain('BETWEEN 1200 AND 120')
  })

  it('todo horario cabe entero en el rango recorrido, en la fecha donde cae su mayor parte; sólo se mueve el que el corte partiría', () => {
    // Cada hora en punto con su minuto de antes y de después: todos los bordes del corte y del horario, contra todos.
    const minutos = Array.from({ length: 24 }, (_, h) => [h * 60, h * 60 + 1, h * 60 + 59]).flat()
    const hhmm = (m: number) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`
    const malos: string[] = []
    for (const diaDeNegocio of [true, false]) {
      const corte = diaDeNegocio ? 240 : 0
      for (const desde of minutos) {
        for (const hasta of minutos) {
          // El rango de una fecha son 24 h desde el corte, más lo que se recorre.
          const inicio = corte + recorridoDelHorario(hhmm(desde), hhmm(hasta), diaDeNegocio)
          let bien: boolean
          if (desde > hasta) {
            // Pasa de medianoche: va de `desde` de esa fecha a `hasta` de la siguiente.
            bien = inicio <= desde && hasta < inicio
          } else if (desde > 0 && desde < corte && corte <= hasta) {
            // El corte le cae dentro (hz:08222a89:D3): entero en su fecha o, si casi todo es de antes del corte, en la anterior.
            const antesDelCorte = corte - desde
            const despues = hasta + 1 - corte
            bien = antesDelCorte <= despues ? inicio === desde : inicio === hasta + 1
          } else {
            // Ya cabe, o empieza a las 00:00 («desde que empieza el día»).
            bien = inicio === corte
          }
          if (!bien) malos.push(`${hhmm(desde)}-${hhmm(hasta)} ${diaDeNegocio}`)
        }
      }
    }
    expect(malos).toEqual([])
  })

  it.each([
    ['03:00', '11:00', -60], // abre de madrugada: su propia mañana
    ['01:00', '05:00', 61], // cierra de madrugada: la noche anterior, completa
    ['02:00', '06:00', -120], // casi empate: 120 minutos antes del corte y 121 después
    ['03:00', '04:59', -60], // empate exacto: su propia fecha
    ['03:59', '04:00', -1],
    ['00:01', '03:59', 0], // termina justo antes del corte: ya cabe
    ['04:00', '11:00', 0],
    ['00:00', '14:18', 0],
    ['00:00', '23:59', 0],
  ])('de %s a %s el rango se recorre %i minutos', (desde, hasta, minutos) => {
    expect(recorridoDelHorario(desde, hasta, true)).toBe(minutos)
    expect(recorridoDelHorario(desde, hasta)).toBe(0) // sin día de negocio, el corte es medianoche y no parte a ninguno
  })

  it('las cuatro consultas leen el MISMO rango recorrido (artículos, promociones, «Dentro de paquete» y barras)', async () => {
    await getSalesByItem('venue-1', { ...RANGO, reportType: 'days', startHour: '22:00', endHour: '06:00', diaDeNegocio: true })
    const llamadas = (prismaMock as any).$queryRawUnsafe.mock.calls.filter((c: unknown[]) => String(c[0]).includes('>= 1320 OR'))
    for (const marca of ['units_sold', 'promotion_name', 'units_inside', 'as period']) {
      expect(llamadas.some((c: unknown[]) => String(c[0]).includes(marca))).toBe(true)
    }
    // De las 4:00 a las 06:01, cuando la noche ya terminó, van 121 minutos.
    const recorrida = (iso: string) => new Date(new Date(iso).getTime() + 121 * 60_000)
    for (const c of llamadas) expect(c.slice(2, 4)).toEqual([recorrida(RANGO.startDate), recorrida(RANGO.endDate)])
  })

  it('«Resumen por horas» empieza en la hora del horario si pasa de medianoche o el rango se recorre; si no, en el corte', async () => {
    const horas = async (startHour?: string, endHour?: string) =>
      (await getSalesByItem('venue-1', { ...RANGO, reportType: 'hourlySum', startHour, endHour, diaDeNegocio: true })).byPeriod?.map(
        p => p.period,
      )
    expect((await horas('22:00', '06:00'))?.slice(0, 9)).toEqual(['22', '23', '00', '01', '02', '03', '04', '05', '06'].map(h => `${h}:00`))
    expect((await horas('03:00', '11:00'))?.slice(0, 3)).toEqual(['03:00', '04:00', '05:00'])
    expect((await horas('01:00', '05:00'))?.slice(0, 5)).toEqual(['01:00', '02:00', '03:00', '04:00', '05:00'])
    expect((await horas('06:00', '14:18'))?.[0]).toBe('04:00')
    expect((await horas('00:00', '14:18'))?.[0]).toBe('04:00')
    expect((await horas())?.[0]).toBe('04:00')
  })

  it.each([`00:00'; --`, '99:00', '-1:00'])(
    'una hora que no se entiende (%s) no llega al SQL: el reporte sale sin filtro, como siempre',
    async startHour => {
      await getSalesByItem('venue-1', { ...RANGO, reportType: 'hourlySum', startHour, endHour: '14:18' })
      expect(consultas().length).toBeGreaterThan(0)
      for (const sql of consultas()) {
        expect(sql).not.toContain('--')
        expect(sql).not.toContain('EXTRACT(MINUTE')
      }
    },
  )

  it('regresión: las fechas siguen viajando como parámetros ($2, $3), nunca pegadas al texto', async () => {
    await getSalesByItem('venue-1', { ...RANGO, reportType: 'summary' })
    const call = (prismaMock as any).$queryRawUnsafe.mock.calls[0]
    expect(call[1]).toBe('venue-1')
    expect(call[2]).toEqual(new Date(RANGO.startDate))
    expect(call[3]).toEqual(new Date(RANGO.endDate))
    expect(String(call[0])).not.toContain('2026-11-11')
  })
})
