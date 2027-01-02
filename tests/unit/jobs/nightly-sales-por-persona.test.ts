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
// Lo que hay que revisar: sus lectores y los planes, de mentira; cómo se junta y se reparte, de verdad.
jest.mock('@/services/access/basePlan.service', () => ({
  ...jest.requireActual('@/services/access/basePlan.service'),
  venuesWithFeatureAccess: async (ids: string[]) => new Set(ids),
}))
jest.mock('@/services/negocios/porRevisar/ventas', () => ({ avisosDeVentas: jest.fn() }))
jest.mock('@/services/negocios/porRevisar/caja', () => ({
  ...jest.requireActual('@/services/negocios/porRevisar/caja'),
  avisosDeCaja: jest.fn(),
}))
jest.mock('@/services/negocios/porRevisar/existencias', () => ({ avisosDeExistencias: async () => [] }))

import logger from '@/config/logger'
import { FRONTEND_URL } from '@/config/env'
import type { FilaDeRol } from '@/lib/permisosDelRol'
import { evaluatePermissionList } from '@/lib/permissions'
import { resolveStaffVenuePermissions } from '@/lib/resolveEffectivePermissions'
import { NightlySalesSummaryJob } from '@/jobs/nightly-sales-summary.job'
import { scheduleJob } from '@/observability/jobContext'
import { getSalesSummary } from '@/services/dashboard/sales-summary.dashboard.service'
import emailService from '@/services/email.service'
import { armarPanel, type Cifras, type PanelDeNegocios } from '@/services/negocios/panelDeNegocios.service'
import { avisosDeCaja, type AvisoDeCaja } from '@/services/negocios/porRevisar/caja'
import { avisosDeVentas, type AvisoDeVentas } from '@/services/negocios/porRevisar/ventas'
import type { SucursalDelPanel } from '@/services/negocios/sucursalesDelDueno'
import { destinatariosDelResumen, type Destinatario } from '@/services/notifications/resumenDiario'
import { verifyUnsubscribeToken } from '@/utils/unsubscribeToken'
import { prismaMock } from '@tests/__helpers__/setup'

const envio = jest.spyOn(emailService, 'sendEmail')
const leerResumen = getSalesSummary as jest.Mock
const leerPanel = armarPanel as jest.Mock
const leerCancelaciones = jest.mocked(avisosDeVentas)
const leerCaja = jest.mocked(avisosDeCaja)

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
const persona = (
  staffId: string,
  sucursales: SucursalDelPanel[],
  esDuenoDeTodas = true,
  puede: Destinatario['puede'] = () => true,
  esSuNegocio = esDuenoDeTodas && new Set(sucursales.map(s => s.organizationId)).size === 1,
): Destinatario => ({
  staffId,
  email: `${staffId}@correo-de-prueba.mx`,
  sucursales,
  esDuenoDeTodas,
  esSuNegocio,
  puede,
  permisosSinLeer: false,
})

/** Dueño de un negocio demo: su dirección es nuestra y no tiene buzón. */
const DEMO: Destinatario = { ...persona('demo', [sucursal(9)]), email: 'dueno@demo.avoqado.io' }

const cifras = (netSales: number): Cifras => ({
  netSales,
  grossSales: netSales,
  discounts: 0,
  refunds: 0,
  unpaid: 0,
  transactions: 1,
  salesCount: 1,
  salesAmount: netSales,
  averageSale: netSales,
  collected: netSales,
})
/** Lo que contesta el panel: todas vendieron lo mismo, y las de `incomplete` no se pudieron leer. */
const panelDe = (sucursales: SucursalDelPanel[], venta: number, incomplete: string[] = []) =>
  ({
    period: { from: '2026-12-30', to: '2026-12-30' },
    totals: [{ currency: 'MXN', current: cifras(venta * (sucursales.length - incomplete.length)), compare: cifras(0) }],
    venues: sucursales.map(s => {
      const leida = !incomplete.includes(s.id)
      return { ...s, venueId: s.id, state: 'open', current: leida ? cifras(venta) : null, compare: leida ? cifras(0) : null }
    }),
    truncated: false,
    incomplete,
  }) as unknown as PanelDeNegocios

/** Corre con el reloj en `now`, sin esperar de verdad. `pausas`: cuántas veces 500 ms (la que va entre correos) esperó en total. */
let pausas: number
const DIEZ_SEGUNDOS = 20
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
  leerCancelaciones.mockReset().mockResolvedValue([])
  leerCaja.mockReset().mockResolvedValue([])
  ;(prismaMock.$queryRaw as jest.Mock).mockReset().mockResolvedValue([])
})
afterEach(() => {
  jest.useRealTimers()
})

describe('un correo por persona', () => {
  it('con una sucursal, el correo de hoy, con su baja y sus encabezados', async () => {
    expect(await correr([ANA])).toEqual({ venuesProcessed: 1, emailsSent: 1, errors: 0 })

    const [{ to, subject, html, text, headers }] = correos()
    expect(to).toBe('ana@correo-de-prueba.mx')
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
    expect(para()).toEqual(['ana@correo-de-prueba.mx', 'eva@correo-de-prueba.mx'])
    expect(leerResumen).toHaveBeenCalledTimes(3) // el día, el anterior y la semana pasada
    expect(pausas).toBe(2)
  })

  it('36 sucursales: un solo correo, con lo de ayer de todas', async () => {
    const suyas = Array.from({ length: 36 }, (_, i) => sucursal(i + 1))
    expect(await correr([persona('ana', suyas)])).toEqual({ venuesProcessed: 36, emailsSent: 1, errors: 0 })

    expect(leerPanel).toHaveBeenCalledWith(suyas, { period: 'yesterday' }, LAS_7_02, { sinCuentas: true }) // el correo no las usa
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
    ['dueña de todas, de un negocio', [sucursal(1), sucursal(2)], true, true, '/organizations/org-1'],
    ['dueña de dos sucursales de un negocio ajeno (hz:0817eb11:D2)', [sucursal(1), sucursal(2)], true, false, '/my-businesses'],
    ['dueña de todas, de dos negocios', [sucursal(1), sucursal(2, 'org-2')], true, false, '/my-businesses'],
    ['administra alguna', [sucursal(1), sucursal(2)], false, false, '/'],
  ])('el botón lleva a donde esa persona puede entrar: %s', async (_n, suyas, esDuenoDeTodas, esSuNegocio, ruta) => {
    await correr([persona('ana', suyas, esDuenoDeTodas, undefined, esSuNegocio)])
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
    expect(para()).toEqual(['luz@correo-de-prueba.mx', 'ana@correo-de-prueba.mx'])
    expect(correos()[1].text).toContain('Ventas netas: $100.00')
  })

  it('truena dos veces: recibe el aviso, sin cifras, y cuenta como error', async () => {
    fallaLeer('sucursal-1', Infinity)
    expect(await correr([ANA, LUZ])).toEqual({ venuesProcessed: 1, emailsSent: 2, errors: 1 })
    expect(para()).toEqual(['luz@correo-de-prueba.mx', 'ana@correo-de-prueba.mx'])
    const aviso = correos()[1]
    expect(aviso.subject).toBe('Miércoles, 30 dic - Ventas de Sucursal 1')
    expect(aviso.text).toContain(SIN_LECTURA)
    expect(aviso.text).not.toContain('$')
    expect(aviso.headers).toHaveProperty('List-Unsubscribe')
  })

  it.each([true, false])('con una sucursal, el botón del aviso lleva a esa sucursal (dueña: %s)', async esDuenoDeTodas => {
    fallaLeer('sucursal-1', Infinity)
    await correr([persona('ana', [sucursal(1)], esDuenoDeTodas)])
    expect(correos()[0].text).toContain(`Ver mis negocios: ${FRONTEND_URL}/venues/sucursal-1\n`)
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

  it('la base tarda 9 segundos en volver: espera 10 una sola vez, y las dos reciben sus ventas', async () => {
    leerResumen.mockImplementation(async () => {
      if (Date.now() - LAS_7_02.getTime() < 9_000) throw new Error('conexión perdida')
      return resumen(100)
    })
    expect(await correr([ANA, LUZ])).toEqual({ venuesProcessed: 2, emailsSent: 2, errors: 0 })
    expect(pausas).toBe(DIEZ_SEGUNDOS + 2)
  })

  it.each([
    ['una sucursal', ANA, () => leerResumen],
    ['varias', persona('ana', [sucursal(3), sucursal(4)]), () => leerPanel],
  ])('un corte de conexión se reintenta ahí mismo, sin mandarla al final: %s', async (_n, quien, lector) => {
    lector().mockRejectedValueOnce(Object.assign(new Error('sin conexión'), { code: 'P1001' }))
    expect(await correr([quien, LUZ])).toMatchObject({ emailsSent: 2, errors: 0 })
    expect(para()).toEqual([quien.email, LUZ.email])
    expect(pausas).toBeLessThan(DIEZ_SEGUNDOS)
  })

  it('la que falló y al repetir resulta que no vendió: ni correo ni error', async () => {
    leerResumen.mockRejectedValueOnce(new Error('conexión perdida')).mockResolvedValue(resumen(0))
    expect(await correr([ANA])).toEqual({ venuesProcessed: 0, emailsSent: 0, errors: 0 })
  })

  it('falla el envío: se repite el MISMO correo, sin volver a leer ni mandar el aviso', async () => {
    envio.mockResolvedValueOnce(false)
    ;(destinatariosDelResumen as jest.Mock).mockResolvedValue([ANA, LUZ])
    await correrElCron()
    expect(para()).toEqual(['ana@correo-de-prueba.mx', 'luz@correo-de-prueba.mx', 'ana@correo-de-prueba.mx'])
    expect(correos()[2]).toEqual(correos()[0])
    expect(leerResumen).toHaveBeenCalledTimes(6)
    expect(pausas).toBe(3)
  })

  it('el envío falla las dos veces: cuenta como error y no como enviado', async () => {
    envio.mockImplementation(async ({ to }) => to !== 'ana@correo-de-prueba.mx')
    expect(await correr([ANA, LUZ])).toEqual({ venuesProcessed: 1, emailsSent: 1, errors: 1 })
    expect(para()).toEqual(['ana@correo-de-prueba.mx', 'luz@correo-de-prueba.mx', 'ana@correo-de-prueba.mx'])
    expect(
      correos()
        .map(c => c.text)
        .join(),
    ).not.toContain(SIN_LECTURA)
  })

  it('una dirección que nunca se puede entregar no es una falla: un intento, sin error y sin alarma', async () => {
    const alarma = jest.spyOn(logger, 'error')
    envio.mockImplementation(async ({ to }) => to !== DEMO.email)
    expect(await correr([DEMO, LUZ])).toEqual({ venuesProcessed: 1, emailsSent: 1, errors: 0 })
    expect(para()).toEqual([DEMO.email, LUZ.email])
    expect(alarma).not.toHaveBeenCalled()
    alarma.mockRestore()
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
    expect(escrito).not.toContain('@correo-de-prueba.mx')
    // El transporte también registra al destinatario: con `logSeguro`, nunca completo.
    expect(correos().map(c => c.logSeguro)).toEqual([true, true, true])
  })
})

describe('el correo de varias, leído a medias', () => {
  const EVA = persona('eva', [sucursal(3), sucursal(4)])
  const correrla = async (...lecturas: (string[] | Error)[]) => {
    lecturas.forEach(l =>
      l instanceof Error ? leerPanel.mockRejectedValueOnce(l) : leerPanel.mockResolvedValueOnce(panelDe(EVA.sucursales, 100, l)),
    )
    const resultado = await correr([EVA])
    expect(correos()).toHaveLength(1)
    expect(pausas).toBe(DIEZ_SEGUNDOS + 1)
    return { resultado, texto: correos()[0].text }
  }

  it('se vuelve a leer, y si ya está completo sale completo', async () => {
    const { resultado, texto } = await correrla(['sucursal-4'], [])
    expect(resultado).toEqual({ venuesProcessed: 2, emailsSent: 1, errors: 0 })
    expect(texto).toContain('Ventas netas: $200.00')
    expect(texto).not.toContain('Sin leer')
  })

  it.each([
    ['a la segunda sigue a medias', ['sucursal-4']],
    ['a la segunda no se lee nada: sale lo de la primera, no el aviso', new Error('conexión perdida')],
  ])('%s: sale así, y no es un error', async (_n, segunda) => {
    const { resultado, texto } = await correrla(['sucursal-4'], segunda)
    expect(resultado).toMatchObject({ emailsSent: 1, errors: 0 })
    expect(texto).toContain('Ventas netas: $100.00')
    expect(texto).toContain('- Sucursal 4: Sin leer')
    expect(texto).not.toContain(SIN_LECTURA)
  })

  it('con su llave de siempre, una sola vez', async () => {
    leerPanel.mockImplementation(async (sucursales: SucursalDelPanel[]) => panelDe(sucursales, 100, ['sucursal-4']))
    ;(destinatariosDelResumen as jest.Mock).mockResolvedValue([EVA])
    await correrElCron()
    expect(llaves()).toEqual(['resumen-ventas-eva-2026-12-30'])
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

describe('lo que hay que revisar', () => {
  const canceladas = (n: number, o: Partial<AvisoDeVentas> = {}): AvisoDeVentas => ({
    type: 'VOIDS',
    venueId: `sucursal-${n}`,
    day: '2026-12-30',
    staffId: 'luis',
    staffName: 'Luis P.',
    count: 5,
    amount: 1240,
    kinds: { cancelled: 1, voided: 0, comped: 0, discounted: 4 },
    ...o,
  })
  const cajaCorta = (n: number): AvisoDeCaja => ({
    type: 'CASH_SHORT_AGAIN',
    venueId: `sucursal-${n}`,
    day: '2026-12-30',
    sessionId: `corte-${n}`,
    registerName: null,
    amount: -180,
    times: 3,
  })
  const CANCELADAS = '1 venta cancelada y 4 con descuento por $1,240'
  const CAJA = 'La caja salió corta 3 veces en 14 días: $180 ayer.'
  const SIN_REVISAR_LA_CAJA = 'No pudimos revisar la caja de ayer.'
  /** Lo que da su puesto de ADMINISTRADOR: el de fábrica, o con la lista que le dejó el dueño. */
  const deAdministrador = (fila?: FilaDeRol) => (permiso: string) =>
    evaluatePermissionList(resolveStaffVenuePermissions({ role: 'ADMIN' }, fila), permiso)
  const sinVentas = () => {
    leerResumen.mockResolvedValue(resumen(0))
    leerPanel.mockImplementation(async (sucursales: SucursalDelPanel[]) => panelDe(sucursales, 0))
  }
  const VARIAS = [sucursal(1), sucursal(2)]

  it('una sucursal: va arriba de las cifras, sin su nombre y con la liga para revisarlo', async () => {
    leerCancelaciones.mockResolvedValue([canceladas(1)])
    await correr([ANA])
    const [{ html, text }] = correos()
    expect(text).toContain(
      `Para revisar\n- ${CANCELADAS} con la sesión de Luis P.\n  ${FRONTEND_URL}/venues/sucursal-1/settings/activity-log?dia=2026-12-30&persona=luis\n`,
    )
    for (const cuerpo of [html!, text!]) {
      expect(cuerpo.indexOf('Para revisar')).toBeGreaterThan(-1)
      expect(cuerpo.indexOf('Para revisar')).toBeLessThan(cuerpo.indexOf('Ventas netas'))
    }
  })

  it('dueño de varias con 7: los 3 primeros, con el nombre de su sucursal, y «Y 4 más en tu panel.»', async () => {
    leerCancelaciones.mockResolvedValue([1, 2, 1, 2, 1].map((n, i) => canceladas(n, { amount: 900 - i })))
    leerCaja.mockResolvedValue([cajaCorta(1), cajaCorta(2)])
    await correr([persona('ana', VARIAS)])
    const [{ html, text }] = correos()
    expect(text!.match(/^- .*(?:salió corta|canceladas?).*$/gm)).toEqual([
      `- Sucursal 1: ${CAJA}`,
      `- Sucursal 2: ${CAJA}`,
      '- Sucursal 1: 1 venta cancelada y 4 con descuento por $900 con la sesión de Luis P.',
    ])
    for (const cuerpo of [html, text]) expect(cuerpo).toContain('Y 4 más en tu panel.')
    expect(text!.indexOf('Para revisar')).toBeLessThan(text!.indexOf('Ventas netas'))
  })

  it.each([
    ['una sucursal', [sucursal(1)]],
    ['varias', VARIAS],
  ])('sin ventas ayer y con algo que revisar, el correo sale: %s', async (_n, suyas) => {
    sinVentas()
    leerCaja.mockResolvedValue([cajaCorta(1)])
    expect(await correr([persona('ana', suyas)])).toMatchObject({ emailsSent: 1, errors: 0 })
    expect(correos()[0].text).toContain(CAJA)
  })

  it('se lee una sola vez para todos, aunque dos sean dueños de la misma', async () => {
    leerCaja.mockResolvedValue([cajaCorta(1)])
    await correr([ANA, persona('eva', [sucursal(1)]), persona('luz', VARIAS)])
    expect(leerCaja.mock.calls.map(([ids]) => ids)).toEqual([['sucursal-1', 'sucursal-2']])
    expect(leerCancelaciones).toHaveBeenCalledTimes(1)
    expect(correos().map(c => c.text!.includes(CAJA))).toEqual([true, true, true])
    expect(pausas).toBe(3)
  })

  it('el ADMINISTRADOR de fábrica ve las cancelaciones, sin quién y sin liga', async () => {
    leerCancelaciones.mockResolvedValue([canceladas(1)])
    await correr([persona('ana', [sucursal(1)], false, deAdministrador())])
    const [{ html, text }] = correos()
    expect(text).toContain(`- ${CANCELADAS} en una misma sesión.\n`)
    for (const cuerpo of [html, text]) expect(cuerpo).not.toMatch(/Luis|luis|activity-log/)
  })

  it('un ADMINISTRADOR al que le quitaron ver la caja no la ve, ni como «no pudimos revisar»', async () => {
    const sinCaja = persona('ana', [sucursal(1)], false, deAdministrador({ exactPermissions: ['reports:read'] }))
    leerCaja.mockResolvedValue([cajaCorta(1)])
    await correr([sinCaja])
    leerCaja.mockRejectedValue(new Error('conexión perdida'))
    await correr([sinCaja])
    expect(correos()).toHaveLength(2)
    for (const { html, text } of correos()) expect(`${html}${text}`).not.toMatch(/Para revisar|caja/i)
    expect(pausas).toBe(1) // lo que falló no era suyo: no espera
  })

  it('dueño en una y ADMINISTRADOR en otra: cada una con lo suyo', async () => {
    const admin = deAdministrador()
    leerCancelaciones.mockResolvedValue([canceladas(1), canceladas(2)])
    await correr([persona('ana', VARIAS, false, (permiso, id) => id === 'sucursal-1' || admin(permiso))])
    const { text } = correos()[0]
    expect(text).toContain(
      `- Sucursal 1: ${CANCELADAS} con la sesión de Luis P.\n  ${FRONTEND_URL}/venues/sucursal-1/settings/activity-log`,
    )
    expect(text).toContain(`- Sucursal 2: ${CANCELADAS} en una misma sesión.\n`)
    expect(text).not.toContain('sucursal-2/settings')
  })

  describe('cuando algo no se pudo leer', () => {
    it.each([
      ['una sucursal', [sucursal(1)]],
      ['varias', VARIAS],
    ])('la caja truena una vez: espera, la relee y sale completa: %s', async (_n, suyas) => {
      leerCaja.mockRejectedValueOnce(new Error('conexión perdida')).mockResolvedValue([cajaCorta(1)])
      expect(await correr([persona('ana', suyas)])).toMatchObject({ emailsSent: 1, errors: 0 })
      expect(correos()).toHaveLength(1)
      expect(correos()[0].text).toContain(CAJA)
      expect(correos()[0].text).not.toContain('No pudimos')
      expect(pausas).toBe(DIEZ_SEGUNDOS + 1)
    })

    it('la caja truena y además falla el primer envío: se repite el mismo correo y le llega, una vez', async () => {
      leerCaja.mockRejectedValue(new Error('conexión perdida'))
      envio.mockResolvedValueOnce(false)
      ;(destinatariosDelResumen as jest.Mock).mockResolvedValue([ANA])
      await correrElCron()
      // El segundo sí salió, y no hay un tercero. Con la misma llave, aunque el primero hubiera salido.
      expect(llaves()).toEqual(['resumen-ventas-ana-2026-12-30', 'resumen-ventas-ana-2026-12-30'])
      expect(correos()[1]).toEqual(correos()[0])
      expect(correos()[0].text).toContain('Ventas netas: $100.00')
    })

    describe('varias sucursales ya leídas completas: no se releen, aunque ahora la base falle', () => {
      beforeEach(() => leerCaja.mockRejectedValueOnce(new Error('conexión perdida')).mockResolvedValue([cajaCorta(1)]))

      it('con ventas: una relectura a medias no reemplaza a la completa', async () => {
        leerPanel.mockResolvedValueOnce(panelDe(VARIAS, 100)).mockResolvedValue(panelDe(VARIAS, 100, ['sucursal-2']))
        expect(await correr([persona('luz', VARIAS)])).toMatchObject({ emailsSent: 1, errors: 0 })
        expect(correos()[0].text).toContain(CAJA)
        expect(correos()[0].text).toContain('- Sucursal 2: $100.00')
      })

      it('sin ventas ayer: el aviso que apareció al releer la caja sí sale', async () => {
        leerPanel.mockResolvedValueOnce(panelDe(VARIAS, 0)).mockRejectedValue(new Error('falla de prueba'))
        expect(await correr([persona('luz', VARIAS)])).toMatchObject({ emailsSent: 1, errors: 0 })
        expect(correos()[0].text).toContain(CAJA)
        expect(correos()[0].text).not.toContain('No pudimos')
      })
    })

    it('truena las dos: lo dice, y las ventas salen igual, sin contar como error', async () => {
      leerCaja.mockRejectedValue(new Error('conexión perdida'))
      expect(await correr([ANA])).toEqual({ venuesProcessed: 1, emailsSent: 1, errors: 0 })
      const [{ html, text }] = correos()
      for (const cuerpo of [html, text]) expect(cuerpo).toContain(SIN_REVISAR_LA_CAJA)
      expect(text).toContain('Ventas netas: $100.00')
      expect(leerCaja).toHaveBeenCalledTimes(2)
    })

    it('sin ventas y sin avisos, no se manda un correo sólo para decirlo; si al releer sí hay algo, sale', async () => {
      sinVentas()
      leerCaja.mockRejectedValue(new Error('conexión perdida'))
      expect(await correr([ANA, persona('luz', VARIAS)])).toEqual({ venuesProcessed: 0, emailsSent: 0, errors: 0 })

      leerCaja
        .mockReset()
        .mockRejectedValueOnce(new Error('conexión perdida'))
        .mockResolvedValue([cajaCorta(1)])
      expect(await correr([ANA])).toMatchObject({ emailsSent: 1, errors: 0 })
    })

    it('fallan sus ventas: el aviso lleva igual lo que hay que revisar y lo que no se pudo', async () => {
      fallaLeer('sucursal-1', Infinity)
      leerCancelaciones.mockResolvedValue([canceladas(1)])
      leerCaja.mockRejectedValue(new Error('conexión perdida'))
      expect(await correr([ANA])).toMatchObject({ emailsSent: 1, errors: 1 })
      const { html, text } = correos()[0]
      for (const cuerpo of [html, text]) {
        expect(cuerpo).toContain(SIN_LECTURA)
        expect(cuerpo).toContain(`${CANCELADAS} con la sesión de Luis P.`)
        expect(cuerpo).toContain(SIN_REVISAR_LA_CAJA)
      }
    })

    it('falla al armarlo: sus ventas salen sin el bloque, y las de los demás también', async () => {
      leerCancelaciones.mockResolvedValue([canceladas(1)])
      const rota = persona('ana', [sucursal(1)], true, () => {
        throw new Error('falla de prueba')
      })
      expect(await correr([rota, LUZ])).toEqual({ venuesProcessed: 2, emailsSent: 2, errors: 0 })
      expect(correos()[0].text).toContain('Ventas netas: $100.00')
      expect(correos()[0].text).not.toContain('Para revisar')
    })
  })

  it('falla el envío: se repite el MISMO correo, aunque entre tanto se haya releído la caja de otra', async () => {
    const TIJUANA = { ...sucursal(2), timezone: 'America/Tijuana' }
    leerCancelaciones.mockImplementation(async ids => (ids.includes('sucursal-1') ? [canceladas(1)] : []))
    let falla = true
    leerCaja.mockImplementation(async ids => {
      if (ids.includes('sucursal-2') && falla) {
        falla = false
        throw new Error('conexión perdida')
      }
      return []
    })
    envio.mockResolvedValueOnce(false)
    await correr([ANA, persona('luz', [TIJUANA])])
    expect(para()).toEqual(['ana@correo-de-prueba.mx', 'ana@correo-de-prueba.mx', 'luz@correo-de-prueba.mx'])
    expect(correos()[1]).toEqual(correos()[0])
    expect(correos()[0].text).toContain(CANCELADAS)
  })

  it('un nombre con < y & no rompe el HTML', async () => {
    leerCancelaciones.mockResolvedValue([canceladas(1, { staffName: '<b>Ana</b> & Co' })])
    await correr([ANA])
    expect(correos()[0].html).toContain('con la sesión de &lt;b&gt;Ana&lt;/b&gt; &amp; Co.')
    expect(correos()[0].html).not.toContain('<b>Ana')
  })
})

it('sin baja ni llave, sendSalesSummaryEmail manda lo de siempre', async () => {
  await emailService.sendSalesSummaryEmail('ana@correo-de-prueba.mx', {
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
