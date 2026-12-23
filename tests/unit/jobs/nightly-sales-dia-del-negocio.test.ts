/**
 * D17 (16-nov-2026) — el correo nocturno de ventas cuenta el día del NEGOCIO, no el del proceso.
 *
 * El job armaba «hoy» formateando la fecha en la zona del negocio y volviendo a leer «MM/DD/YYYY 00:00:00» con `new Date`,
 * que la lee en la zona del PROCESO. Producción (Render) corre en UTC: para un negocio de CDMX el correo de las 22:02 iba de
 * las 18:00 del día anterior a las 17:59 de hoy y se comía la noche. «Ayer» y «la semana pasada» salían con `setDate`, que
 * también cuenta en la zona del proceso.
 *
 * Decisión del founder (16-nov-2026): el correo sale a las 07:02 de CDMX con el día COMPLETO de ayer, como Square y Toast.
 *
 * D6 (hz:117e7d39:D6, 3-dic-2026): el día que reporta es el DÍA DE NEGOCIO, de las 4:00 a. m. a 1 ms antes de las 4:00 del día
 * siguiente (`diaDeNegocio.ts`): la venta de la 1:30 a. m. del sábado es del viernes, como en el panel y en la IA. Y el correo dice
 * ese horario («4:00 a. m. - 3:59 a. m.», hallazgo #15 de Codex): antes los campos del horario iban vacíos.
 *
 * Esta suite debe dar lo mismo con el proceso en cualquier zona. La zona se fija ANTES de que arranque Jest (un
 * `process.env.TZ` asignado dentro de una prueba no llega al proceso real), así que se corre dos veces:
 *
 *   TZ=UTC npx jest --selectProjects unit --testPathPattern "nightly-sales-dia-del-negocio"
 *   TZ=America/Mexico_City npx jest --selectProjects unit --testPathPattern "nightly-sales-dia-del-negocio"
 */
jest.mock('@/services/dashboard/sales-summary.dashboard.service', () => ({ getSalesSummary: jest.fn() }))
jest.mock('@/services/email.service', () => ({
  __esModule: true,
  default: { sendSalesSummaryEmail: jest.fn().mockResolvedValue(true) },
}))

import { getSalesSummary } from '@/services/dashboard/sales-summary.dashboard.service'
import emailService from '@/services/email.service'
import { NightlySalesSummaryJob, nightlyReportWindows } from '@/jobs/nightly-sales-summary.job'
import { venueDayKey } from '@/utils/venueDateKeys'
import { diaDeNegocioDe } from '@/utils/diaDeNegocio'
import { prismaMock } from '@tests/__helpers__/setup'

/** La plantilla REAL del correo (el módulo de arriba es el doble que usa el job); sólo se detiene su transporte. */
const plantillaReal = jest.requireActual('@/services/email.service').default

const CDMX = 'America/Mexico_City'
const HORA = 60 * 60 * 1000

const RESUMEN = {
  summary: {
    grossSales: 0,
    items: 0,
    serviceCosts: 0,
    discounts: 0,
    refunds: 0,
    netSales: 0,
    deferredSales: 0,
    taxes: 0,
    tips: 0,
    platformFees: 0,
    staffCommissions: 0,
    commissions: 0,
    totalCollected: 0,
    netProfit: 0,
    transactionCount: 0,
  },
}

const iso = (w: { start: Date; end: Date }) => ({ start: w.start.toISOString(), end: w.end.toISOString() })
/** Lo que dura una ventana: de su primer a su último milisegundo, inclusive. */
const horas = (w: { start: Date; end: Date }) => (w.end.getTime() + 1 - w.start.getTime()) / HORA

/** Sólo el reloj de pared: los `setTimeout` del job (500 ms entre correos) y las promesas siguen siendo reales. */
function fijarReloj(now: Date) {
  jest.useFakeTimers({
    now,
    doNotFake: [
      'hrtime',
      'nextTick',
      'performance',
      'queueMicrotask',
      'requestAnimationFrame',
      'cancelAnimationFrame',
      'requestIdleCallback',
      'cancelIdleCallback',
      'setImmediate',
      'clearImmediate',
      'setInterval',
      'clearInterval',
      'setTimeout',
      'clearTimeout',
    ],
  })
}

/** Todas las fechas que el job metió en sus consultas crudas (categorías, origen, reembolsos y la revisión de descuentos). */
function fechasDeLasConsultasCrudas(): string[] {
  const fechas: string[] = []
  const recorrer = (valor: unknown) => {
    if (valor instanceof Date) fechas.push(valor.toISOString())
    else if (valor && typeof valor === 'object' && Array.isArray((valor as { values?: unknown[] }).values)) {
      for (const v of (valor as { values: unknown[] }).values) recorrer(v)
    }
  }
  for (const llamada of (prismaMock.$queryRaw as jest.Mock).mock.calls) for (const arg of llamada.slice(1)) recorrer(arg)
  return fechas
}

describe('D17 · el correo nocturno pide el día del negocio', () => {
  beforeEach(() => {
    ;(getSalesSummary as jest.Mock).mockReset().mockResolvedValue(RESUMEN)
    ;(emailService.sendSalesSummaryEmail as jest.Mock).mockClear()
    ;(prismaMock.venue.findMany as jest.Mock).mockResolvedValue([
      {
        id: 'venue-cdmx',
        name: 'Cafetería CDMX',
        slug: 'cafeteria-cdmx',
        timezone: CDMX,
        currency: 'MXN',
        email: null,
        staff: [{ role: 'OWNER', staff: { id: 'duena', email: 'duena@example.com', firstName: 'Ana', lastName: 'López' } }],
      },
    ])
    ;(prismaMock.notificationPreference.findMany as jest.Mock).mockResolvedValue([{ staffId: 'duena' }])
    ;(prismaMock.$queryRaw as jest.Mock).mockReset().mockResolvedValue([])
  })

  afterEach(() => {
    jest.useRealTimers()
  })

  it('🔴 a las 07:02 de CDMX del 17 (13:02Z) pide el día de negocio del 16 (4:00 a. m. a 3:59 a. m.), el 15 y el 9 — con el proceso en cualquier zona', async () => {
    fijarReloj(new Date('2026-11-17T13:02:00.000Z'))
    const resultado = await new NightlySalesSummaryJob().runNow('venue-cdmx')
    jest.useRealTimers()
    expect(resultado).toMatchObject({ emailsSent: 1, errors: 0 })

    const pedidos = (getSalesSummary as jest.Mock).mock.calls.map(([, f]) => ({ desde: f.startDate, hasta: f.endDate, zona: f.timezone }))
    expect(pedidos).toEqual([
      { desde: '2026-11-16T10:00:00.000Z', hasta: '2026-11-17T09:59:59.999Z', zona: CDMX }, // el día reportado
      { desde: '2026-11-15T10:00:00.000Z', hasta: '2026-11-16T09:59:59.999Z', zona: CDMX }, // el día anterior
      { desde: '2026-11-09T10:00:00.000Z', hasta: '2026-11-10T09:59:59.999Z', zona: CDMX }, // el mismo día de la semana pasada
    ])

    // Categorías y origen del pedido (con sus reembolsos y la revisión de descuentos) usan la misma ventana.
    const fechas = fechasDeLasConsultasCrudas()
    expect(fechas.length).toBeGreaterThan(0)
    expect(new Set(fechas)).toEqual(new Set(['2026-11-16T10:00:00.000Z', '2026-11-17T09:59:59.999Z']))

    // El correo imprime el 16 en la zona del negocio, con el horario del día de negocio.
    const datos = (emailService.sendSalesSummaryEmail as jest.Mock).mock.calls[0][1]
    expect(datos.venueTimezone).toBe(CDMX)
    expect(venueDayKey(datos.reportDate, CDMX)).toBe('2026-11-16')
    expect(datos).toMatchObject({ businessHoursStart: '4:00 a. m.', businessHoursEnd: '3:59 a. m. del día siguiente' })
  })

  it('🔴 «ayer» a las 07:02 del 6-dic es el 5-dic de 4:00 a. m. a 3:59:59.999 del 6: la venta de la 1:30 a. m. del 6 cuenta el 5 (hz:117e7d39:D6)', async () => {
    fijarReloj(new Date('2026-12-06T13:02:00.000Z'))
    const resultado = await new NightlySalesSummaryJob().runNow('venue-cdmx')
    jest.useRealTimers()
    expect(resultado).toMatchObject({ emailsSent: 1, errors: 0 })
    const [reportado] = (getSalesSummary as jest.Mock).mock.calls.map(([, f]) => [f.startDate, f.endDate])
    expect(reportado).toEqual(['2026-12-05T10:00:00.000Z', '2026-12-06T09:59:59.999Z'])
    const ventaDeLaUnaYMedia = new Date('2026-12-06T07:30:00.000Z') // 1:30 a. m. del 6 en CDMX
    expect(+ventaDeLaUnaYMedia).toBeGreaterThanOrEqual(Date.parse(reportado[0]))
    expect(+ventaDeLaUnaYMedia).toBeLessThanOrEqual(Date.parse(reportado[1]))
    const datos = (emailService.sendSalesSummaryEmail as jest.Mock).mock.calls[0][1]
    expect(venueDayKey(datos.reportDate, CDMX)).toBe('2026-12-05')
    expect(datos).toMatchObject({ businessHoursStart: '4:00 a. m.', businessHoursEnd: '3:59 a. m. del día siguiente' })
  })

  it('un negocio con la zona mal escrita no se queda sin correo: usa la de CDMX', async () => {
    ;(prismaMock.venue.findMany as jest.Mock).mockResolvedValue([
      {
        id: 'venue-cdmx',
        name: 'Cafetería CDMX',
        slug: 'cafeteria-cdmx',
        timezone: 'Marte/Olimpo',
        currency: 'MXN',
        email: null,
        staff: [{ role: 'OWNER', staff: { id: 'duena', email: 'duena@example.com', firstName: 'Ana', lastName: 'López' } }],
      },
    ])
    fijarReloj(new Date('2026-11-17T13:02:00.000Z'))
    const resultado = await new NightlySalesSummaryJob().runNow('venue-cdmx')
    jest.useRealTimers()
    expect(resultado).toMatchObject({ emailsSent: 1, errors: 0 })
    expect((getSalesSummary as jest.Mock).mock.calls[0][1]).toMatchObject({
      startDate: '2026-11-16T10:00:00.000Z',
      endDate: '2026-11-17T09:59:59.999Z',
      timezone: CDMX,
    })
    expect((emailService.sendSalesSummaryEmail as jest.Mock).mock.calls[0][1].venueTimezone).toBe(CDMX)
  })
})

describe('D17 · cuándo sale el correo', () => {
  afterEach(() => {
    jest.useRealTimers()
  })

  it('🔴 sale a las 07:02 de CDMX: después de la corrida de las 22:02 del 16, la siguiente es la mañana del 17', () => {
    fijarReloj(new Date('2026-11-17T04:02:30.000Z')) // 16-nov 22:02:30 CDMX
    expect(new NightlySalesSummaryJob().getNextRun()?.toISOString()).toBe('2026-11-17T13:02:00.000Z') // 17-nov 07:02 CDMX
  })
})

describe('D17 · el correo dice qué día cubre y contra qué compara', () => {
  const transporte = jest.spyOn(plantillaReal, 'sendEmail').mockResolvedValue(true)
  afterAll(() => transporte.mockRestore())

  it('🔴 el asunto y el título llevan el día reportado (el 16), con su horario de 4:00 a. m. a 3:59 a. m. del día siguiente, y las comparaciones dicen contra qué día', async () => {
    transporte.mockClear()
    const { reportDate } = nightlyReportWindows(new Date('2026-11-17T13:02:00.000Z'), CDMX, 'yesterday')
    await plantillaReal.sendSalesSummaryEmail('duena@example.com', {
      venueId: 'venue-cdmx',
      venueName: 'Cafetería CDMX',
      venueTimezone: CDMX,
      venueCurrency: 'MXN',
      reportDate,
      businessHoursStart: '4:00 a. m.',
      businessHoursEnd: '3:59 a. m. del día siguiente',
      dashboardUrl: 'https://dashboard.avoqado.io/venues/cafeteria-cdmx',
      metrics: { ...RESUMEN.summary, netSales: 120, transactionCount: 2 },
      lastWeekMetrics: { ...RESUMEN.summary, netSales: 100, transactionCount: 2 },
      categoryBreakdown: [],
      orderSources: [],
    })
    const { subject, html, text } = transporte.mock.calls[0][0] as { subject: string; html: string; text: string }
    // La fecha con el MISMO formato que ya usa el correo, de un instante que sin duda es el 16 en CDMX (no depende del ICU).
    const el16 = new Date('2026-11-16T18:00:00.000Z').toLocaleDateString('es-MX', {
      weekday: 'long',
      day: 'numeric',
      month: 'short',
      timeZone: CDMX,
    })
    const el16Mayuscula = el16.charAt(0).toUpperCase() + el16.slice(1)
    expect(el16).toMatch(/lunes.*16/i)
    expect(subject).toBe(`${el16Mayuscula} - Resumen de ventas - Cafetería CDMX`)
    expect(html).toContain(`>${el16Mayuscula}, Cafetería CDMX</h1>`)
    // El horario del día de negocio, en el HTML y en el texto (hallazgo #15).
    expect(html).toContain(' 4:00 a. m. - 3:59 a. m. del día siguiente (')
    expect(text).toContain(' 4:00 a. m. - 3:59 a. m. del día siguiente (')
    expect(html).toContain('+20.0% vs el mismo día de la semana pasada')
    expect(html).toContain('>vs el mismo día de la semana pasada</td>')
    expect(html).not.toMatch(/semanal/i)
  })
})

describe('D17 · nightlyReportWindows (días de negocio, de 4:00 a. m. a 3:59:59.999 a. m.)', () => {
  it("CDMX, 'today' a las 22:02 del 16: el 16 de 4:00 a. m. a 3:59:59.999 del 17, el anterior el 15 y la semana pasada el 9", () => {
    const v = nightlyReportWindows(new Date('2026-11-17T04:02:00.000Z'), CDMX, 'today')
    expect(iso(v.reportDay)).toEqual({ start: '2026-11-16T10:00:00.000Z', end: '2026-11-17T09:59:59.999Z' })
    expect(iso(v.previousDay)).toEqual({ start: '2026-11-15T10:00:00.000Z', end: '2026-11-16T09:59:59.999Z' })
    expect(iso(v.sameDayLastWeek)).toEqual({ start: '2026-11-09T10:00:00.000Z', end: '2026-11-10T09:59:59.999Z' })
    expect(venueDayKey(v.reportDate, CDMX)).toBe('2026-11-16')
  })

  it("CDMX, 'yesterday' a las 06:00 del 17: el 16 completo", () => {
    const v = nightlyReportWindows(new Date('2026-11-17T12:00:00.000Z'), CDMX, 'yesterday')
    expect(iso(v.reportDay)).toEqual({ start: '2026-11-16T10:00:00.000Z', end: '2026-11-17T09:59:59.999Z' })
    expect(iso(v.previousDay)).toEqual({ start: '2026-11-15T10:00:00.000Z', end: '2026-11-16T09:59:59.999Z' })
    expect(iso(v.sameDayLastWeek)).toEqual({ start: '2026-11-09T10:00:00.000Z', end: '2026-11-10T09:59:59.999Z' })
    expect(venueDayKey(v.reportDate, CDMX)).toBe('2026-11-16')
  })

  it("CDMX, 'today' a la 1:30 a. m. del 6-dic todavía es el 5 (el día de negocio no ha cambiado)", () => {
    const v = nightlyReportWindows(new Date('2026-12-06T07:30:00.000Z'), CDMX, 'today')
    expect(iso(v.reportDay)).toEqual({ start: '2026-12-05T10:00:00.000Z', end: '2026-12-06T09:59:59.999Z' })
    expect(venueDayKey(v.reportDate, CDMX)).toBe('2026-12-05')
  })

  it("'yesterday' el 1 de enero reporta el 31 de diciembre del año anterior", () => {
    const v = nightlyReportWindows(new Date('2027-01-01T12:00:00.000Z'), CDMX, 'yesterday')
    expect(iso(v.reportDay)).toEqual({ start: '2026-12-31T10:00:00.000Z', end: '2027-01-01T09:59:59.999Z' })
    expect(iso(v.previousDay)).toEqual({ start: '2026-12-30T10:00:00.000Z', end: '2026-12-31T09:59:59.999Z' })
    expect(iso(v.sameDayLastWeek)).toEqual({ start: '2026-12-24T10:00:00.000Z', end: '2026-12-25T09:59:59.999Z' })
  })

  it('Cancún (UTC-5 todo el año): su 16 va de 09:00Z a 08:59:59.999Z, y su 1-nov dura 24 h', () => {
    const v = nightlyReportWindows(new Date('2026-11-17T03:02:00.000Z'), 'America/Cancun', 'today')
    expect(iso(v.reportDay)).toEqual({ start: '2026-11-16T09:00:00.000Z', end: '2026-11-17T08:59:59.999Z' })
    expect(iso(v.sameDayLastWeek)).toEqual({ start: '2026-11-09T09:00:00.000Z', end: '2026-11-10T08:59:59.999Z' })

    const unoDeNoviembre = nightlyReportWindows(new Date('2026-11-02T03:00:00.000Z'), 'America/Cancun', 'today')
    expect(iso(unoDeNoviembre.reportDay)).toEqual({ start: '2026-11-01T09:00:00.000Z', end: '2026-11-02T08:59:59.999Z' })
    expect(horas(unoDeNoviembre.reportDay)).toBe(24)
  })

  it('Tijuana: la hora que se repite la madrugada del 1-nov-2026 (2:00 → 1:00) es del día de negocio del 31-oct, que dura 25 h', () => {
    const v = nightlyReportWindows(new Date('2026-11-02T06:00:00.000Z'), 'America/Tijuana', 'today') // 1-nov 22:00 PST
    expect(iso(v.reportDay)).toEqual({ start: '2026-11-01T12:00:00.000Z', end: '2026-11-02T11:59:59.999Z' })
    expect(horas(v.reportDay)).toBe(24)
    expect(iso(v.previousDay)).toEqual({ start: '2026-10-31T11:00:00.000Z', end: '2026-11-01T11:59:59.999Z' })
    expect(horas(v.previousDay)).toBe(25)
  })

  it('Tijuana: la hora que se salta la madrugada del 8-mar-2026 (2:00 → 3:00) es del día de negocio del 7-mar, que dura 23 h', () => {
    const v = nightlyReportWindows(new Date('2026-03-09T05:00:00.000Z'), 'America/Tijuana', 'today') // 8-mar 22:00 PDT
    expect(iso(v.reportDay)).toEqual({ start: '2026-03-08T11:00:00.000Z', end: '2026-03-09T10:59:59.999Z' })
    expect(horas(v.reportDay)).toBe(24)
    expect(iso(v.previousDay)).toEqual({ start: '2026-03-07T12:00:00.000Z', end: '2026-03-08T10:59:59.999Z' })
    expect(horas(v.previousDay)).toBe(23)
  })

  it('Tijuana: «la semana pasada» cruzando el cambio de horario cae en SUS 4:00 a. m., no 7 × 24 h antes', () => {
    const noviembre = nightlyReportWindows(new Date('2026-11-09T06:00:00.000Z'), 'America/Tijuana', 'today') // 8-nov 22:00 PST
    expect(iso(noviembre.reportDay)).toEqual({ start: '2026-11-08T12:00:00.000Z', end: '2026-11-09T11:59:59.999Z' })
    expect(iso(noviembre.sameDayLastWeek)).toEqual({ start: '2026-11-01T12:00:00.000Z', end: '2026-11-02T11:59:59.999Z' })

    const marzo = nightlyReportWindows(new Date('2026-03-16T05:00:00.000Z'), 'America/Tijuana', 'today') // 15-mar 22:00 PDT
    expect(iso(marzo.reportDay)).toEqual({ start: '2026-03-15T11:00:00.000Z', end: '2026-03-16T10:59:59.999Z' })
    expect(iso(marzo.sameDayLastWeek)).toEqual({ start: '2026-03-08T11:00:00.000Z', end: '2026-03-09T10:59:59.999Z' })

    // 'yesterday' en la mañana del 2-nov: reporta el 1-nov y compara con el 31-oct, el de 25 h.
    const manana = nightlyReportWindows(new Date('2026-11-02T14:00:00.000Z'), 'America/Tijuana', 'yesterday')
    expect(iso(manana.reportDay)).toEqual({ start: '2026-11-01T12:00:00.000Z', end: '2026-11-02T11:59:59.999Z' })
    expect(horas(manana.previousDay)).toBe(25)
    expect(venueDayKey(manana.reportDate, 'America/Tijuana')).toBe('2026-11-01')
  })

  it.each([null, undefined, '', 'Marte/Olimpo'])('un negocio sin zona válida (%p) usa la de CDMX', zona => {
    const now = new Date('2026-11-17T04:02:00.000Z')
    expect(nightlyReportWindows(now, zona, 'today')).toEqual(nightlyReportWindows(now, CDMX, 'today'))
  })
})

/**
 * Codex r1 (16-nov): el servidor acepta cualquier zona IANA. Con el día de negocio la regla es la misma: un día empieza en el primer
 * instante de su corte de las 4:00 y termina 1 ms antes de que empiece el siguiente; así los días quedan pegados, sin huecos ni
 * encimes, también donde la medianoche no existe (Santiago, La Habana, Beirut, Asunción).
 */
describe('D17 · días de negocio pegados en toda zona (Codex r1)', () => {
  const ZONAS = [
    'America/Mexico_City',
    'America/Cancun',
    'America/Merida',
    'America/Monterrey',
    'America/Matamoros',
    'America/Chihuahua',
    'America/Ciudad_Juarez',
    'America/Ojinaga',
    'America/Mazatlan',
    'America/Bahia_Banderas',
    'America/Hermosillo',
    'America/Tijuana',
    'America/Santiago',
    'America/Havana',
    'America/Asuncion',
    'Asia/Beirut',
  ]
  const MS_DIA = 24 * HORA
  const llave = (t: number) => new Date(t).toISOString().slice(0, 10)

  it.each(ZONAS)('🔴 %s, cada día de 2026: pegado al anterior, empieza y termina en SU día de negocio', zona => {
    const fallas: string[] = []
    for (let t = Date.UTC(2026, 0, 1); t < Date.UTC(2027, 0, 1); t += MS_DIA) {
      const ahora = new Date(t + 12 * HORA) // las 12:00Z: en estas zonas (UTC−8 a UTC+3) es de 4:00 a 15:00, siempre ese día de negocio
      const v = nightlyReportWindows(ahora, zona, 'today')
      const hoy = venueDayKey(ahora, zona)
      const ayer = llave(Date.parse(`${hoy}T00:00:00.000Z`) - MS_DIA)
      const haceSiete = llave(Date.parse(`${hoy}T00:00:00.000Z`) - 7 * MS_DIA)
      const manana = llave(Date.parse(`${hoy}T00:00:00.000Z`) + MS_DIA)
      const deNegocio = (d: Date) => diaDeNegocioDe(d, zona)
      const masUno = (d: Date) => new Date(d.getTime() + 1)
      const menosUno = (d: Date) => new Date(d.getTime() - 1)
      const revisa = (cond: boolean, que: string) => {
        if (!cond) fallas.push(`${hoy}: ${que}`)
      }
      revisa(v.previousDay.end.getTime() + 1 === v.reportDay.start.getTime(), 'el día anterior no termina 1 ms antes')
      revisa(deNegocio(v.reportDay.start) === hoy && deNegocio(menosUno(v.reportDay.start)) === ayer, 'el inicio no es el primero del día')
      revisa(deNegocio(v.reportDay.end) === hoy && deNegocio(masUno(v.reportDay.end)) === manana, 'el fin no es el último del día')
      revisa(
        deNegocio(v.previousDay.start) === ayer && deNegocio(menosUno(v.previousDay.start)) !== ayer,
        'el anterior no empieza en su día',
      )
      revisa(
        deNegocio(v.sameDayLastWeek.start) === haceSiete && deNegocio(menosUno(v.sameDayLastWeek.start)) !== haceSiete,
        'la semana pasada no empieza en su día',
      )
      revisa(
        deNegocio(v.sameDayLastWeek.end) === haceSiete && deNegocio(masUno(v.sameDayLastWeek.end)) !== haceSiete,
        'la semana pasada no termina en su día',
      )
      // La plantilla imprime `reportDate` como fecha de calendario: tiene que ser ese mismo día.
      revisa(venueDayKey(v.reportDate, zona) === hoy, 'la fecha del correo no es la del día')
      // 'yesterday' desde cualquier instante del día siguiente reporta exactamente este mismo día.
      const desdeManana = nightlyReportWindows(masUno(v.reportDay.end), zona, 'yesterday')
      revisa(desdeManana.reportDay.start.getTime() === v.reportDay.start.getTime(), "'yesterday' no da el mismo inicio")
      revisa(desdeManana.reportDay.end.getTime() === v.reportDay.end.getTime(), "'yesterday' no da el mismo fin")
    }
    expect(fallas).toEqual([])
  })
})
