/**
 * El resumen de ventas de las 7:02 sale por PERSONA (hz:fefe1a4f:D11): un correo al día con todas sus sucursales, y la falla de una no deja
 * a otra sin el suyo. Las cifras se leen de dobles; el correo se arma de verdad y sólo se detiene su transporte.
 */
jest.mock('@/services/dashboard/sales-summary.dashboard.service', () => ({ getSalesSummary: jest.fn() }))
jest.mock('@/services/notifications/resumenDiario', () => ({ destinatariosDelResumen: jest.fn() }))
jest.mock('@/services/negocios/panelDeNegocios.service', () => ({
  ...jest.requireActual('@/services/negocios/panelDeNegocios.service'),
  armarPanel: jest.fn(),
}))
jest.mock('@/observability/jobContext', () => ({ scheduleJob: jest.fn() }))

import logger from '@/config/logger'
import { FRONTEND_URL } from '@/config/env'
import { NightlySalesSummaryJob } from '@/jobs/nightly-sales-summary.job'
import { scheduleJob } from '@/observability/jobContext'
import { getSalesSummary } from '@/services/dashboard/sales-summary.dashboard.service'
import emailService from '@/services/email.service'
import { armarPanel, type Cifras, type PanelDeNegocios } from '@/services/negocios/panelDeNegocios.service'
import type { SucursalDelPanel } from '@/services/negocios/sucursalesDelDueno'
import { destinatariosDelResumen, type Destinatario } from '@/services/notifications/resumenDiario'
import { verifyUnsubscribeToken } from '@/utils/unsubscribeToken'
import { prismaMock } from '@tests/__helpers__/setup'

const envio = jest.spyOn(emailService, 'sendEmail')
const leerResumen = getSalesSummary as jest.Mock
const leerPanel = armarPanel as jest.Mock

const LAS_7_02 = new Date('2026-12-31T13:02:00.000Z') // CDMX; se reporta el 30
const AYER = '2026-12-30T10:00:00.000Z' // cuando empieza el 30

const resumen = (grossSales: number, refunds = 0) => ({
  summary: {
    grossSales,
    items: grossSales,
    serviceCosts: 0,
    discounts: 0,
    refunds,
    netSales: grossSales - refunds,
    deferredSales: 0,
    taxes: 0,
    tips: 0,
    platformFees: 0,
    staffCommissions: 0,
    commissions: 0,
    totalCollected: grossSales - refunds,
    netProfit: grossSales - refunds,
    transactionCount: 1,
  },
})

const sucursal = (n: number | string, organizationId = 'org-1'): SucursalDelPanel => ({
  id: `sucursal-${n}`,
  name: `Sucursal ${n}`,
  slug: `sucursal-${n}`,
  organizationId,
  organizationName: organizationId,
  timezone: 'America/Mexico_City',
  currency: 'MXN',
  status: 'ACTIVE',
})
const persona = (staffId: string, sucursales: SucursalDelPanel[], esDuenoDeTodas = true): Destinatario => ({
  staffId,
  email: `${staffId}@example.test`,
  sucursales,
  esDuenoDeTodas,
})

const cifras = (netSales: number): Cifras => ({
  netSales,
  grossSales: netSales,
  discounts: 0,
  refunds: 0,
  unpaid: 0,
  transactions: 1,
  salesCount: 1,
  averageSale: netSales,
  collected: netSales,
})
/** Lo que contesta el panel: todas vendieron lo mismo. */
const panelDe = (sucursales: SucursalDelPanel[], venta: number) =>
  ({
    period: { from: '2026-12-30', to: '2026-12-30' },
    totals: [{ currency: 'MXN', current: cifras(venta * sucursales.length), compare: cifras(0) }],
    venues: sucursales.map(s => ({ ...s, venueId: s.id, state: 'open', current: cifras(venta), compare: cifras(0) })),
    truncated: false,
  }) as unknown as PanelDeNegocios

/** Corre con el reloj en `now`, sin esperar de verdad los 500 ms entre correos: `pausas` los cuenta. */
let pausas: number
async function conReloj<T>(now: Date, trabajo: () => Promise<T>): Promise<T> {
  jest.useFakeTimers({ now, doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate', 'performance', 'hrtime'] })
  const corrida = trabajo()
  await jest.runAllTimersAsync()
  pausas = (Date.now() - now.getTime()) / 500
  return corrida
}

/** El tick de verdad, el que registra el constructor. */
async function correrElCron(now = LAS_7_02) {
  new NightlySalesSummaryJob()
  await conReloj(now, (scheduleJob as jest.Mock).mock.lastCall[2])
}
function correr(personas: Destinatario[], venueId?: string) {
  ;(destinatariosDelResumen as jest.Mock).mockResolvedValue(personas)
  return conReloj(LAS_7_02, () => new NightlySalesSummaryJob().runNow(venueId))
}
const correos = () => envio.mock.calls.map(([correo]) => correo)
const para = () => correos().map(c => c.to)
const llaves = () => correos().map(c => c.idempotencyKey)
/** Falla la lectura de esa sucursal las primeras `veces`. */
function fallaLeer(venueId: string, veces: number) {
  leerResumen.mockImplementation(async (id: string) => {
    if (id === venueId && veces-- > 0) throw new Error('conexión perdida')
    return resumen(100)
  })
}

const SIN_LECTURA = 'No pudimos leer tus ventas de ayer. Míralas en tu panel.'
const ANA = persona('ana', [sucursal(1)])
const LUZ = persona('luz', [sucursal(2)])

beforeEach(() => {
  envio.mockReset().mockResolvedValue(true)
  leerResumen.mockReset().mockResolvedValue(resumen(100))
  leerPanel.mockReset().mockImplementation(async (sucursales: SucursalDelPanel[]) => panelDe(sucursales, 100))
  ;(prismaMock.$queryRaw as jest.Mock).mockReset().mockResolvedValue([])
})
afterEach(() => {
  jest.useRealTimers()
})

describe('un correo por persona', () => {
  it('con una sucursal, el correo de hoy, con su baja y sus encabezados', async () => {
    expect(await correr([ANA])).toEqual({ venuesProcessed: 1, emailsSent: 1, errors: 0 })

    const [{ to, subject, html, text, headers }] = correos()
    expect(to).toBe('ana@example.test')
    expect(subject).toMatch(/^Miércoles.*30.*dic.* - Resumen de ventas - Sucursal 1$/)
    expect(text).toContain('Ventas netas: $100.00')
    const [, token] = text!.match(/Ya no quiero este correo: \S+\/api\/v1\/public\/unsubscribe\?token=(\S+)/)!
    expect(verifyUnsubscribeToken(token)).toEqual({ staffId: 'ana', venueId: 'sucursal-1', category: 'SALES' })
    expect(html).toMatch(new RegExp(`href="[^"]+token=${token.replace('.', '\\.')}"[^>]*>Ya no quiero este correo</a>`))
    expect(headers).toEqual({
      'List-Unsubscribe': expect.stringContaining(`token=${token}>`),
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
    })
    expect(leerPanel).not.toHaveBeenCalled()
  })

  it('dos dueños de la misma sucursal: se lee una vez y salen dos correos', async () => {
    expect(await correr([ANA, persona('eva', [sucursal(1)])])).toEqual({ venuesProcessed: 1, emailsSent: 2, errors: 0 })
    expect(para()).toEqual(['ana@example.test', 'eva@example.test'])
    expect(leerResumen).toHaveBeenCalledTimes(3) // el día, el anterior y la semana pasada
    expect(pausas).toBe(2)
  })

  it('36 sucursales: un solo correo, con lo de ayer de todas', async () => {
    const suyas = Array.from({ length: 36 }, (_, i) => sucursal(i + 1))
    expect(await correr([persona('ana', suyas)])).toEqual({ venuesProcessed: 36, emailsSent: 1, errors: 0 })

    expect(leerPanel).toHaveBeenCalledWith(suyas, { period: 'yesterday' }, LAS_7_02)
    expect(leerResumen).not.toHaveBeenCalled()
    const [{ subject, text, headers }] = correos()
    expect(subject).toBe('Miércoles, 30 dic - Ventas de tus 36 sucursales')
    expect(text).toContain('Ventas netas: $3,600.00')
    expect(text).toContain(`Preferencias de avisos: ${FRONTEND_URL}/venues/sucursal-1/notifications/preferences`)
    const token = headers!['List-Unsubscribe'].match(/token=([^>]+)>/)![1]
    expect(verifyUnsubscribeToken(token)).toEqual({ staffId: 'ana', venueId: 'sucursal-1', category: 'SALES' })
    expect(headers!['List-Unsubscribe-Post']).toBe('List-Unsubscribe=One-Click')
  })

  it.each([
    ['dueña de todas, de un negocio', [sucursal(1), sucursal(2)], true, '/organizations/org-1'],
    ['dueña de todas, de dos negocios', [sucursal(1), sucursal(2, 'org-2')], true, '/my-businesses'],
    ['administra alguna', [sucursal(1), sucursal(2)], false, '/'],
  ])('el botón lleva a donde esa persona puede entrar: %s', async (_n, suyas, esDuenoDeTodas, ruta) => {
    await correr([persona('ana', suyas, esDuenoDeTodas)])
    expect(correos()[0].text).toContain(`Ver mis negocios: ${FRONTEND_URL}${ruta}\n`)
  })

  it('runNow de una sucursal manda sólo ésa, sin llave de envío', async () => {
    await correr([ANA], 'sucursal-1')
    expect(destinatariosDelResumen).toHaveBeenLastCalledWith('sucursal-1')
    expect(llaves()).toEqual([undefined])
  })
})

describe('un día sin movimiento', () => {
  it('no se manda, y no es un error', async () => {
    leerResumen.mockResolvedValue(resumen(0))
    leerPanel.mockImplementation(async (sucursales: SucursalDelPanel[]) => panelDe(sucursales, 0))
    const varias = persona('eva', [sucursal(2), sucursal(3)])
    expect(await correr([ANA, varias])).toEqual({ venuesProcessed: 0, emailsSent: 0, errors: 0 })
    expect(envio).not.toHaveBeenCalled()
  })

  it.each([
    ['vendió $100 y devolvió $100: la neta en $0 no decide', resumen(100, 100)],
    ['sólo devolvió', resumen(0, 50)],
    ['en $0, pero no se pudieron leer los cobros con QR', { ...resumen(0), legacyUnavailable: true }],
  ])('sí se manda si %s', async (_n, ayer) => {
    leerResumen.mockResolvedValue(ayer)
    expect(await correr([ANA])).toEqual({ venuesProcessed: 1, emailsSent: 1, errors: 0 })
  })

  it('las ventas de otros días no cuentan: sólo las de ayer', async () => {
    leerResumen.mockImplementation(async (_id: string, { startDate }: { startDate: string }) => resumen(startDate === AYER ? 0 : 900))
    expect(await correr([ANA])).toMatchObject({ emailsSent: 0, errors: 0 })
  })
})

describe('la falla de una persona no toca a las demás', () => {
  it('la lectura truena una vez: al final se repite y las dos reciben su correo normal', async () => {
    fallaLeer('sucursal-1', 1)
    expect(await correr([ANA, LUZ])).toEqual({ venuesProcessed: 2, emailsSent: 2, errors: 0 })
    expect(para()).toEqual(['luz@example.test', 'ana@example.test'])
    expect(correos()[1].text).toContain('Ventas netas: $100.00')
  })

  it('truena dos veces: recibe el aviso, sin cifras, y cuenta como error', async () => {
    fallaLeer('sucursal-1', Infinity)
    expect(await correr([ANA, LUZ])).toEqual({ venuesProcessed: 1, emailsSent: 2, errors: 1 })
    expect(para()).toEqual(['luz@example.test', 'ana@example.test'])
    const aviso = correos()[1]
    expect(aviso.subject).toBe('Miércoles, 30 dic - Ventas de Sucursal 1')
    expect(aviso.text).toContain(SIN_LECTURA)
    expect(aviso.text).not.toContain('$')
    expect(aviso.headers).toHaveProperty('List-Unsubscribe')
  })

  it('con varias sucursales, igual: se repite, y si no, el aviso', async () => {
    const varias = persona('eva', [sucursal(3), sucursal(4)])
    leerPanel.mockRejectedValueOnce(new Error('conexión perdida'))
    expect(await correr([varias, LUZ])).toEqual({ venuesProcessed: 3, emailsSent: 2, errors: 0 })

    envio.mockClear()
    leerPanel.mockRejectedValue(new Error('conexión perdida'))
    expect(await correr([varias, LUZ])).toEqual({ venuesProcessed: 1, emailsSent: 2, errors: 1 })
    expect(correos()[1].text).toContain(SIN_LECTURA)
  })

  it('la que falló y al repetir resulta que no vendió: ni correo ni error', async () => {
    leerResumen.mockRejectedValueOnce(new Error('conexión perdida')).mockResolvedValue(resumen(0))
    expect(await correr([ANA])).toEqual({ venuesProcessed: 0, emailsSent: 0, errors: 0 })
  })

  it('falla el envío: se repite el MISMO correo, sin volver a leer ni mandar el aviso', async () => {
    envio.mockResolvedValueOnce(false)
    ;(destinatariosDelResumen as jest.Mock).mockResolvedValue([ANA, LUZ])
    await correrElCron()
    expect(para()).toEqual(['ana@example.test', 'luz@example.test', 'ana@example.test'])
    expect(correos()[2]).toEqual(correos()[0])
    expect(leerResumen).toHaveBeenCalledTimes(6)
    expect(pausas).toBe(3)
  })

  it('el envío falla las dos veces: cuenta como error y no como enviado', async () => {
    envio.mockImplementation(async ({ to }) => to !== 'ana@example.test')
    expect(await correr([ANA, LUZ])).toEqual({ venuesProcessed: 1, emailsSent: 1, errors: 1 })
    expect(para()).toEqual(['ana@example.test', 'luz@example.test', 'ana@example.test'])
    expect(
      correos()
        .map(c => c.text)
        .join(),
    ).not.toContain(SIN_LECTURA)
  })

  it('si tampoco sale el aviso, es un solo error', async () => {
    fallaLeer('sucursal-1', Infinity)
    envio.mockResolvedValue(false)
    expect(await correr([ANA])).toEqual({ venuesProcessed: 0, emailsSent: 0, errors: 1 })
    expect(envio).toHaveBeenCalledTimes(1)
  })

  it('el log dice quién con su id, nunca con su correo', async () => {
    const lineas = (['error', 'warn', 'info', 'debug'] as const).map(nivel => jest.spyOn(logger, nivel))
    fallaLeer('sucursal-1', Infinity)
    envio.mockResolvedValue(false)
    await correr([ANA, LUZ])
    const escrito = JSON.stringify(lineas.flatMap(l => l.mock.calls))
    lineas.forEach(l => l.mockRestore())
    expect(escrito).toContain('"staffId":"ana"')
    expect(escrito).toContain('"staffId":"luz"')
    expect(escrito).not.toContain('@example.test')
    // El transporte también registra al destinatario: con `logSeguro`, nunca completo.
    expect(correos().map(c => c.logSeguro)).toEqual([true, true, true])
  })
})

describe('la llave de envío', () => {
  it('es de la persona y del día reportado: la misma si corre dos veces, otra al día siguiente', async () => {
    ;(destinatariosDelResumen as jest.Mock).mockResolvedValue([ANA, persona('eva', [sucursal(2), sucursal(3)])])
    await correrElCron()
    await correrElCron(new Date('2026-12-31T18:00:00.000Z'))
    await correrElCron(new Date('2027-01-01T13:02:00.000Z'))
    const del = (dia: string) => [`resumen-ventas-ana-${dia}`, `resumen-ventas-eva-${dia}`]
    expect(llaves()).toEqual([...del('2026-12-30'), ...del('2026-12-30'), ...del('2026-12-31')])
  })

  it('el aviso lleva la misma que su correo normal: nunca llegan los dos', async () => {
    fallaLeer('sucursal-1', Infinity)
    ;(destinatariosDelResumen as jest.Mock).mockResolvedValue([ANA])
    await correrElCron()
    expect(correos()[0].text).toContain(SIN_LECTURA)
    expect(llaves()).toEqual(['resumen-ventas-ana-2026-12-30'])
  })
})

it('sin baja ni llave, sendSalesSummaryEmail manda lo de siempre', async () => {
  await emailService.sendSalesSummaryEmail('ana@example.test', {
    venueId: 'sucursal-1',
    venueName: 'Sucursal 1',
    venueTimezone: 'America/Mexico_City',
    venueCurrency: 'MXN',
    reportDate: new Date('2026-12-30T18:00:00.000Z'),
    businessHoursStart: '4:00 a. m.',
    businessHoursEnd: '3:59 a. m. del día siguiente',
    dashboardUrl: `${FRONTEND_URL}/venues/sucursal-1`,
    metrics: resumen(100).summary,
    categoryBreakdown: [],
    orderSources: [],
  })
  const [{ html, text, headers, idempotencyKey }] = correos()
  expect(`${html}${text}`).not.toContain('Ya no quiero este correo')
  expect({ headers, idempotencyKey }).toEqual({ headers: undefined, idempotencyKey: undefined })
})
