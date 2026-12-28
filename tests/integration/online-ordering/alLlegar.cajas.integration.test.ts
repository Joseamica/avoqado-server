// tests/integration/online-ordering/alLlegar.cajas.integration.test.ts
/**
 * Integration (REAL DB) — pedir sin caja prendida, pedazo 6a: la señal de cada caja, «caja capaz», prender «al llegar» y el aviso de
 * cajas viejas. Por las rutas reales de «Por pagar» del POS (`/m`) y de la TPV (`/t`), con las cabeceras que de verdad mandan las apps
 * (TPV: `X-Terminal-Serial` y `X-App-Version-Name`; ANDROID/WINDOWS: `x-device-id` y `x-app-version`), permisos y aparatos reales.
 * El negocio de prueba y los ayudantes: `alLlegar.mundo.ts`.
 */
import express from 'express'
import request from 'supertest'
import cuid from 'cuid'
import prisma from '@/utils/prismaClient'
import * as cajaSignal from '@/services/online-ordering/alLlegar/cajaSignal.service'
import { estadoDeCajas } from '@/services/online-ordering/alLlegar/cajaSignal.service'
import { updateSettings } from '@/services/online-ordering/settings.service'
import { settingsView } from '@/services/online-ordering/settingsView.service'
import mobileRouter from '@/routes/mobile/onlineOrders.mobile.routes'
import tpvRouter from '@/routes/tpv/onlineOrders.tpv.routes'
import { mundoYaLlego, seguirSenalesDeCaja } from './alLlegar.mundo'

jest.mock('@/middlewares/authenticateToken.middleware', () => ({
  __esModule: true,
  authenticateTokenMiddleware: (req: any, _res: any, next: any) => {
    req.authContext = { userId: req.headers['x-test-staff'], venueId: req.headers['x-test-venue'], role: 'CASHIER' }
    next()
  },
}))
jest.mock('@/communication/sockets/managers/socketManager', () => {
  const sm = { getServer: jest.fn(), getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn(), broadcastToUser: jest.fn() }
  return { __esModule: true, default: sm, socketManager: sm }
})
jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn(), broadcastToUser: jest.fn() },
}))
jest.mock('@/communication/sockets/terminal-registry', () => ({
  normalizeTerminalId: (id: string) => jest.requireActual('@/utils/terminalSerial').terminalIdentityKey(id),
  terminalRegistry: { getTerminal: jest.fn(), getAllTerminalIds: jest.fn(() => []) },
}))
jest.mock('@/services/alerts/opsAlert.service', () => ({ sendOpsAlert: jest.fn() }))
jest.mock('@/middlewares/requirePublicVenueFeatureStrict.middleware', () => ({
  ...jest.requireActual('@/middlewares/requirePublicVenueFeatureStrict.middleware'),
  assertOrderingPlan: jest.fn(async () => undefined),
}))
jest.mock('@/services/dashboard/activity-log.service', () => ({
  ...jest.requireActual('@/services/dashboard/activity-log.service'),
  logAction: jest.fn(async () => undefined),
}))

jest.setTimeout(120_000)

describe('pedir sin caja prendida · señales de caja, caja capaz y aviso de cajas viejas (integration, real DB)', () => {
  const m = mundoYaLlego({ clave: 'cajas' })
  const senalEscrita = seguirSenalesDeCaja()

  const app = express()
  app.use(express.json())
  app.use('/m/venues/:venueId/online-orders', mobileRouter)
  app.use('/t/venues/:venueId/online-orders', tpvRouter)
  app.use((err: any, _req: any, res: any, _next: any) => res.status(err.statusCode ?? 500).json({ code: err.code, error: err.message }))

  /** Las cabeceras reales de cada app (citadas en el reporte de la tarea). */
  const TPV_VIEJA = (serial: string, version: string) => ({
    'x-online-orders-to-pay': '1',
    'X-Terminal-Serial': serial,
    'X-App-Version-Name': version,
    'X-App-Version-Code': '221',
  })
  const TPV_NUEVA = (serial: string, version: string) => ({ ...TPV_VIEJA(serial, version), 'x-online-orders-al-llegar': '1' })
  const POS_VIEJO = (deviceId: string, version: string) => ({
    'x-online-orders-to-pay': '1',
    'x-device-id': deviceId,
    'x-device-platform': 'ANDROID',
    'x-app-version': version,
    'x-app-version-code': '2250',
  })
  const POS_NUEVO = (deviceId: string, version: string) => ({ ...POS_VIEJO(deviceId, version), 'x-online-orders-al-llegar': '1' })

  /** «Por pagar» por la ruta real de la app; devuelve la respuesta de supertest cuando su señal ya se escribió (R2-5). */
  const sondear = async (ns: 'm' | 't', staffId: string, headers: Record<string, string>) => {
    const r = await request(app)
      .get(`/${ns}/venues/${m.venueId}/online-orders/to-pay`)
      .set('x-test-staff', staffId)
      .set('x-test-venue', m.venueId)
      .set(headers)
    await senalEscrita()
    return r
  }

  const senales = () =>
    prisma.onlineOrderingCajaSignal.findMany({ where: { venueId: m.venueId }, orderBy: [{ deviceKey: 'asc' }, { staffId: 'asc' }] })
  const capaz = async () => (await estadoDeCajas(m.venueId, new Date())).hayCapaz
  const viejas = async () => (await estadoDeCajas(m.venueId, new Date(), prisma, { conViejas: true })).viejas

  const terminal = (d: { serial?: string; deviceUid?: string; type: 'TPV_ANDROID' | 'POS_ANDROID'; brand?: string | null; name: string }) =>
    prisma.terminal.create({
      data: {
        id: cuid(),
        venueId: m.venueId,
        name: d.name,
        type: d.type,
        brand: d.brand ?? null,
        ...(d.serial ? { serialNumber: d.serial } : {}),
        ...(d.deviceUid ? { deviceUid: d.deviceUid } : {}),
      },
    })

  const SERIAL_PAX = `AVQD-ITPAX${m.SELLO}`
  const SERIAL_NEXGO = `AVQD-ITNX${m.SELLO}`

  afterEach(async () => {
    await prisma.onlineOrderingCajaSignal.deleteMany({ where: { venueId: m.venueId } })
    await prisma.terminal.deleteMany({ where: { venueId: m.venueId } })
    // La misma cajera vuelve a su puesto de siempre (una prueba le quita `orders:update`).
    await prisma.staffVenue.update({
      where: { staffId_venueId: { staffId: m.cajeraA, venueId: m.venueId } },
      data: { permissionSetId: null },
    })
  })

  it('misma TPV con cabeceras viejas y luego nuevas: un solo aparato, deja de ser vieja y cuenta como capaz', async () => {
    const pax = await terminal({ serial: SERIAL_PAX, type: 'TPV_ANDROID', brand: 'PAX', name: 'Caja PAX' })
    expect((await sondear('t', m.cajeraA, TPV_VIEJA(SERIAL_PAX, '2.21.3'))).status).toBe(200)
    expect(await capaz()).toBe(false)
    expect(await viejas()).toEqual([
      { deviceKey: SERIAL_PAX, terminalId: pax.id, nombre: 'Caja PAX', app: 'TPV_PAX', version: '2.21.3', camino: 'AVISO_TPV' },
    ])

    expect((await sondear('t', m.cajeraA, TPV_NUEVA(SERIAL_PAX, '2.30.0'))).status).toBe(200)
    const filas = await senales()
    expect(filas).toHaveLength(1)
    expect(filas[0]).toMatchObject({ deviceKey: SERIAL_PAX, staffId: m.cajeraA, terminalId: pax.id, appVersion: '2.30.0' })
    expect(await capaz()).toBe(true)
    expect(await viejas()).toEqual([])
  })

  it('sondeo viejo retenido y soltado después del nuevo: no vuelve a marcarla vieja ni cambia la versión', async () => {
    const nuevo = new Date()
    const retenido = new Date(nuevo.getTime() - 20_000) // entró ANTES, pero se escribe DESPUÉS
    const base = { venueId: m.venueId, deviceKey: SERIAL_PAX, staffId: m.cajeraA }
    await cajaSignal.anotarSenalDeCaja({ ...base, tipo: 'CAPAZ', at: nuevo, appVersion: '2.30.0' })
    await cajaSignal.anotarSenalDeCaja({ ...base, tipo: 'VIEJA', at: retenido, appVersion: '2.21.3' })
    // Y uno capaz aún más viejo no baja la marca capaz.
    await cajaSignal.anotarSenalDeCaja({ ...base, tipo: 'CAPAZ', at: new Date(nuevo.getTime() - 60_000), appVersion: '2.29.0' })
    const [fila] = await senales()
    expect(fila.ultimaCapazAt!.getTime()).toBe(nuevo.getTime())
    expect(fila.ultimaViejaAt!.getTime()).toBe(retenido.getTime())
    expect(fila.lastSeenAt.getTime()).toBe(nuevo.getTime())
    expect(fila.appVersion).toBe('2.30.0')
    expect(await capaz()).toBe(true)
    expect(await viejas()).toEqual([])
  })

  it('caja nueva sin orders:update (sólo cobra): SIN_PERMISO y no cuenta como capaz', async () => {
    await sondear('m', m.soloCobra, POS_NUEVO('android-solo', '2.26.0'))
    const [fila] = await senales()
    expect(fila).toMatchObject({ staffId: m.soloCobra, ultimaCapazAt: null })
    expect(fila.ultimaSinPermisoAt).not.toBeNull()
    expect(await capaz()).toBe(false)
  })

  it('a la misma cajera le quitan orders:update: en su siguiente consulta deja de contar como capaz', async () => {
    await sondear('m', m.cajeraA, POS_NUEVO('android-a', '2.26.0'))
    expect(await capaz()).toBe(true)
    const soloCobrar = await prisma.permissionSet.findFirstOrThrow({ where: { venueId: m.venueId, name: { startsWith: 'Solo cobrar' } } })
    await prisma.staffVenue.update({
      where: { staffId_venueId: { staffId: m.cajeraA, venueId: m.venueId } },
      data: { permissionSetId: soloCobrar.id },
    })
    await sondear('m', m.cajeraA, POS_NUEVO('android-a', '2.26.0'))
    expect(await capaz()).toBe(false)
  })

  it('la misma TPV regresa a la versión vieja: deja de contar como capaz y sale en el aviso', async () => {
    await terminal({ serial: SERIAL_PAX, type: 'TPV_ANDROID', brand: 'PAX', name: 'Caja PAX' })
    await sondear('t', m.cajeraA, TPV_NUEVA(SERIAL_PAX, '2.30.0'))
    expect(await capaz()).toBe(true)
    await sondear('t', m.cajeraA, TPV_VIEJA(SERIAL_PAX, '2.21.3'))
    expect(await capaz()).toBe(false)
    expect(await viejas()).toEqual([expect.objectContaining({ deviceKey: SERIAL_PAX, app: 'TPV_PAX', version: '2.21.3' })])
  })

  /** Codex C6: señales sembradas directo (cientos de parejas no caben por las rutas). */
  const sembrar = (
    filas: Array<Partial<{ deviceKey: string; staffId: string; capaz: Date; sinPermiso: Date; vieja: Date; version: string }>>,
  ) =>
    prisma.onlineOrderingCajaSignal.createMany({
      data: filas.map((f, i) => ({
        id: cuid(),
        venueId: m.venueId,
        deviceKey: f.deviceKey ?? `dev-${i}`,
        staffId: f.staffId ?? `staff-${i}`,
        ultimaCapazAt: f.capaz ?? null,
        ultimaSinPermisoAt: f.sinPermiso ?? null,
        ultimaViejaAt: f.vieja ?? null,
        lastSeenAt: f.vieja ?? f.capaz ?? f.sinPermiso ?? new Date(),
        appVersion: f.version ?? null,
      })),
    })
  const haceMin = (min: number) => new Date(Date.now() - min * 60_000)

  it('C6: 150 parejas capaces más recientes pero invalidadas no esconden a la capaz vigente más vieja', async () => {
    await sembrar([
      // 100 con permiso quitado después y 50 cuyo aparato volvió a la app vieja (de otra persona), todas más nuevas que la vigente.
      ...Array.from({ length: 100 }, (_, i) => ({ deviceKey: `quitado-${i}`, staffId: 'p', capaz: haceMin(10), sinPermiso: haceMin(5) })),
      ...Array.from({ length: 50 }, (_, i) => ({ deviceKey: `regreso-${i}`, staffId: 'p', capaz: haceMin(10) })),
      ...Array.from({ length: 50 }, (_, i) => ({ deviceKey: `regreso-${i}`, staffId: 'q', vieja: haceMin(5) })),
    ])
    expect(await capaz()).toBe(false)
    await sembrar([{ deviceKey: 'la-buena', staffId: 'p', capaz: haceMin(600) }])
    expect(await capaz()).toBe(true)
  })

  it('C6 (regresión de las reglas en SQL): el permiso que volvió después de quitarlo cuenta; una vieja ANTERIOR a la capaz no la apaga', async () => {
    await sembrar([{ deviceKey: 'volvio', staffId: 'p', capaz: haceMin(10), sinPermiso: haceMin(60) }])
    expect(await capaz()).toBe(true)
    await prisma.onlineOrderingCajaSignal.deleteMany({ where: { venueId: m.venueId } })
    await sembrar([
      { deviceKey: 'tpv-x', staffId: 'p', capaz: haceMin(10) },
      { deviceKey: 'tpv-x', staffId: 'q', vieja: haceMin(60) },
    ])
    expect(await capaz()).toBe(true)
    expect(await viejas()).toEqual([])
  })

  it('C6: el aviso agrupa por aparato ANTES del tope (dos personas = una caja), filtra las que ya son nuevas y dice si quedaron más', async () => {
    await sembrar([
      // Un aparato con 150 personas en la app vieja: es UNA caja, con la versión de su marca más reciente.
      ...Array.from({ length: 150 }, (_, i) => ({ deviceKey: 'mucha-gente', staffId: `s${i}`, vieja: haceMin(200 + i), version: `v${i}` })),
      // Uno que ya mandó señal nueva (sin permiso, de otra persona) después de la vieja: no sale.
      { deviceKey: 'ya-nueva', staffId: 'a', vieja: haceMin(30) },
      { deviceKey: 'ya-nueva', staffId: 'b', sinPermiso: haceMin(20) },
    ])
    const r1 = await estadoDeCajas(m.venueId, new Date(), prisma, { conViejas: true })
    expect(r1.viejas.map(v => [v.deviceKey, v.version])).toEqual([['mucha-gente', 'v0']])
    expect(r1.hayMasViejas).toBe(false)

    await sembrar(Array.from({ length: 101 }, (_, i) => ({ deviceKey: `vieja-${i}`, staffId: 'x', vieja: haceMin(10 + i) })))
    const r2 = await estadoDeCajas(m.venueId, new Date(), prisma, { conViejas: true })
    expect(r2.viejas).toHaveLength(100)
    expect(r2.viejas[0].deviceKey).toBe('vieja-0') // las de marca vieja más reciente primero
    expect(r2.hayMasViejas).toBe(true)
    expect((await settingsView(m.venueId)).alLlegarCajasViejasHayMas).toBe(true)
  })

  it('cambio de turno con otra persona sin permiso no apaga a la cajera capaz', async () => {
    await sondear('m', m.cajeraA, POS_NUEVO('android-turno', '2.26.0'))
    await sondear('m', m.cocinera, POS_NUEVO('android-turno', '2.26.0'))
    const filas = await senales()
    expect(filas).toHaveLength(2)
    expect(filas.find(f => f.staffId === m.cocinera)!.ultimaSinPermisoAt).not.toBeNull()
    expect(await capaz()).toBe(true)
  })

  it('caja vieja sin payments:create no se anota ni sale en el aviso', async () => {
    expect((await sondear('m', m.cocinera, POS_VIEJO('android-cocina', '2.25.0'))).status).toBe(200)
    expect(await senales()).toEqual([])
    expect(await viejas()).toEqual([])
  })

  it('caja vieja: recibe lo de hoy, sale en el aviso y no bloquea; se prende con una capaz y una vieja y settingsView trae la vieja', async () => {
    const tablet = await terminal({ deviceUid: 'android-vieja', type: 'POS_ANDROID', brand: 'SAMSUNG', name: 'Tablet barra' })
    const vieja = await sondear('m', m.cajeraB, POS_VIEJO('android-vieja', '2.25.20'))
    expect(vieja.status).toBe(200)
    // Lo que recibe la caja vieja es la lista de hoy: nada de «al llegar» (eso llega en 6b, y sólo con la cabecera nueva).
    expect(Object.keys(vieja.body.data).sort()).toEqual(
      Object.keys((await sondear('m', m.cajeraB, { 'x-device-id': 'android-vieja' })).body.data).sort(),
    )
    expect(vieja.body.data).not.toHaveProperty('alLlegar')

    await sondear('m', m.cajeraA, POS_NUEVO('android-nueva', '2.26.0'))
    await prisma.onlineOrderingSettings.update({ where: { venueId: m.venueId }, data: { prepareOnArrival: false } })
    await expect(updateSettings(m.venueId, { prepareOnArrival: true }, m.cajeraA)).resolves.toMatchObject({ prepareOnArrival: true })

    const v = await settingsView(m.venueId)
    expect(v.prepareOnArrival).toBe(true)
    expect(v.alLlegarBloqueo).toBeNull()
    expect(v.alLlegarCajasViejas).toEqual([
      {
        deviceKey: 'android-vieja',
        terminalId: tablet.id,
        nombre: 'Tablet barra',
        app: 'POS',
        version: '2.25.20',
        camino: 'ACTUALIZADOR_POS',
      },
    ])
  })

  it('falla al anotar la señal: la caja vieja recibe su lista igual', async () => {
    const sana = await sondear('m', m.cajeraB, POS_VIEJO('android-falla', '2.25.20'))
    // El espía de `seguirSenalesDeCaja` ya contó la consulta sana: se limpia antes de fallar la siguiente.
    const roto = jest.spyOn(cajaSignal, 'anotarSenalDeCaja')
    roto.mockClear().mockRejectedValueOnce(new Error('la base no deja anotar'))
    const falla = await sondear('m', m.cajeraB, POS_VIEJO('android-falla', '2.25.20'))
    expect(roto).toHaveBeenCalledTimes(1)
    roto.mockRestore()
    expect(falla.status).toBe(200)
    expect(Object.keys(falla.body.data).sort()).toEqual(Object.keys(sana.body.data).sort())
    expect(falla.body.data.toPay).toEqual(sana.body.data.toPay)
  })

  it('cabeceras reales de la TPV (PAX y Nexgo) y de ANDROID: versión y camino; staff: ABRIR_APP_NUEVA', async () => {
    const pax = await terminal({ serial: SERIAL_PAX, type: 'TPV_ANDROID', brand: 'PAX', name: 'PAX caja' })
    const nexgo = await terminal({ serial: SERIAL_NEXGO, type: 'TPV_ANDROID', brand: null, name: 'Nexgo barra' })
    const tablet = await terminal({ deviceUid: 'android-real', type: 'POS_ANDROID', brand: 'SAMSUNG', name: 'Tablet' })
    await sondear('t', m.cajeraA, TPV_VIEJA(SERIAL_PAX, '2.21.3'))
    await sondear('t', m.cajeraA, TPV_VIEJA(SERIAL_NEXGO, '2.21.3-nexgo-prod'))
    await sondear('m', m.cajeraA, POS_VIEJO('android-real', '2.25.20'))
    await sondear('m', m.cajeraB, { 'x-online-orders-to-pay': '1', 'x-app-version': '2.25.20' }) // sin aparato: la persona
    const porAparato = new Map((await viejas()).map(v => [v.deviceKey, v]))
    expect(porAparato.get(SERIAL_PAX)).toEqual({
      deviceKey: SERIAL_PAX,
      terminalId: pax.id,
      nombre: 'PAX caja',
      app: 'TPV_PAX',
      version: '2.21.3',
      camino: 'AVISO_TPV',
    })
    expect(porAparato.get(SERIAL_NEXGO)).toMatchObject({
      terminalId: nexgo.id,
      app: 'TPV_NEXGO',
      version: '2.21.3-nexgo-prod',
      camino: 'TMS',
    })
    expect(porAparato.get('android-real')).toMatchObject({
      terminalId: tablet.id,
      app: 'POS',
      version: '2.25.20',
      camino: 'ACTUALIZADOR_POS',
    })
    expect(porAparato.get(`staff:${m.cajeraB}`)).toMatchObject({ terminalId: null, app: 'DESCONOCIDA', camino: 'ABRIR_APP_NUEVA' })
    expect(porAparato.size).toBe(4)
  })

  it('una TPV registrada en OTRA sucursal no se liga a este negocio', async () => {
    const otroVenue = await prisma.venue.create({
      data: { name: `ITEST otra ${m.RUN}`, slug: `itest-otra-cajas-${m.RUN}`, organizationId: m.orgId!, timezone: 'America/Mexico_City' },
    })
    try {
      await prisma.terminal.create({
        data: { venueId: otroVenue.id, name: 'Ajena', type: 'TPV_ANDROID', brand: 'PAX', serialNumber: SERIAL_PAX },
      })
      await sondear('t', m.cajeraA, TPV_VIEJA(SERIAL_PAX, '2.21.3'))
      expect(await viejas()).toEqual([expect.objectContaining({ deviceKey: SERIAL_PAX, terminalId: null, nombre: null })])
    } finally {
      await prisma.terminal.deleteMany({ where: { venueId: otroVenue.id } })
      await prisma.venue.delete({ where: { id: otroVenue.id } })
    }
  })

  // hz:be9ff982:D1 (Task 3): la caja que muestra los pagados que esperan «Ya llegó» (`x-online-orders-pagados-al-llegar: 1`) anota
  // `ultimaCapazPagadosAt` en la MISMA señal de caja; `hayCajaCapazDePagados` la lee con las mismas invalidaciones que la caja capaz.
  const conPagados = (h: Record<string, string>) => ({ ...h, 'x-online-orders-pagados-al-llegar': '1' })
  const hayPagados = () => cajaSignal.hayCajaCapazDePagados(m.venueId, new Date())

  it('pagados: la TPV nueva CON la cabecera de pagados anota las dos marcas con la misma hora y cuenta; SIN ella sólo la capaz', async () => {
    expect((await sondear('t', m.cajeraA, TPV_NUEVA(SERIAL_PAX, '2.30.0'))).status).toBe(200)
    let [fila] = await senales()
    expect(fila.ultimaCapazAt).not.toBeNull()
    expect(fila.ultimaCapazPagadosAt).toBeNull()
    expect(await capaz()).toBe(true)
    expect(await hayPagados()).toBe(false)

    expect((await sondear('t', m.cajeraA, conPagados(TPV_NUEVA(SERIAL_PAX, '2.31.0')))).status).toBe(200)
    ;[fila] = await senales()
    expect(fila.ultimaCapazPagadosAt!.getTime()).toBe(fila.ultimaCapazAt!.getTime())
    expect(await hayPagados()).toBe(true)
  })

  it('pagados: la cabecera de pagados sola (sin la de la fase 1) o de una cajera sin orders:update no cuenta', async () => {
    await sondear('m', m.cajeraA, { ...POS_VIEJO('android-a', '2.26.0'), 'x-online-orders-pagados-al-llegar': '1' })
    await sondear('m', m.soloCobra, conPagados(POS_NUEVO('android-solo', '2.26.0')))
    // Dos parejas con señal (la cabecera de pagados sola deja CAPAZ; la sin permiso deja SIN_PERMISO), ninguna con pagados: sin esto el `every` de abajo pasaría con la tabla vacía.
    const filas = await senales()
    expect(filas).toHaveLength(2)
    expect(filas.every(f => f.ultimaCapazPagadosAt === null)).toBe(true)
    expect(await hayPagados()).toBe(false)
  })

  it('pagados: se invalida si la pareja después consultó SIN_PERMISO, si el aparato volvió a la app vieja, o si volvió a CAPAZ sin la cabecera; y vuelve al reportar de nuevo', async () => {
    const base = { venueId: m.venueId, deviceKey: SERIAL_PAX, staffId: m.cajeraA }
    const caja = (tipo: 'CAPAZ' | 'SIN_PERMISO' | 'VIEJA', min: number, extra: object = {}, staffId = m.cajeraA) =>
      cajaSignal.anotarSenalDeCaja({ ...base, staffId, tipo, at: haceMin(min), ...extra })

    await caja('CAPAZ', 30, { pagados: true })
    expect(await hayPagados()).toBe(true)

    await caja('SIN_PERMISO', 20) // le quitaron orders:update
    expect(await hayPagados()).toBe(false)
    await caja('CAPAZ', 15, { pagados: true }) // se lo devolvieron
    expect(await hayPagados()).toBe(true)

    await caja('VIEJA', 10, {}, m.cajeraB) // el aparato volvió a la app vieja (otra persona)
    expect(await hayPagados()).toBe(false)
    await caja('CAPAZ', 8, { pagados: true })
    expect(await hayPagados()).toBe(true)

    await caja('CAPAZ', 5) // la app volvió a una versión que no manda la cabecera de pagados
    expect((await senales()).find(f => f.staffId === m.cajeraA)!.ultimaCapazAt!.getTime()).toBeGreaterThan(
      (await senales()).find(f => f.staffId === m.cajeraA)!.ultimaCapazPagadosAt!.getTime(),
    )
    expect(await hayPagados()).toBe(false)
    expect(await capaz()).toBe(true) // para la fase 1 sigue siendo una caja capaz
    await caja('CAPAZ', 1, { pagados: true })
    expect(await hayPagados()).toBe(true)
  })

  it('pagados (fix ronda 1): la versión es del APARATO: otra persona del mismo aparato que consulta CAPAZ sin pagados lo invalida; con pagados vuelve; otro aparato no lo afecta', async () => {
    const D = { venueId: m.venueId, deviceKey: SERIAL_PAX }
    const otroAparato = { venueId: m.venueId, deviceKey: SERIAL_NEXGO }
    const caja = (base: { venueId: string; deviceKey: string }, staffId: string, min: number, pagados?: boolean) =>
      cajaSignal.anotarSenalDeCaja({ ...base, staffId, tipo: 'CAPAZ', at: haceMin(min), ...(pagados ? { pagados } : {}) })

    await caja(D, m.cajeraA, 30, true) // P1 en D: CAPAZ con pagados
    expect(await hayPagados()).toBe(true)

    await caja(otroAparato, m.cajeraB, 20) // un CAPAZ sin pagados en OTRO aparato no afecta a D
    expect(await hayPagados()).toBe(true)

    await caja(D, m.cajeraB, 10) // P2 en D: CAPAZ sin pagados (el aparato volvió a una app que no los muestra)
    expect(await hayPagados()).toBe(false)
    expect(await capaz()).toBe(true) // para la fase 1 sigue siendo capaz

    await caja(D, m.cajeraB, 5, true) // P2 en D vuelve a reportar con pagados
    expect(await hayPagados()).toBe(true)

    await caja(D, m.cajeraA, 3) // y ahora P1 sin pagados: otra vez el último CAPAZ del aparato no trae pagados
    expect(await hayPagados()).toBe(false)
  })

  it('pagados: una VIEJA ANTERIOR no la apaga, un sondeo retenido no baja la marca, y sólo cuenta dentro de 7 días', async () => {
    const base = { venueId: m.venueId, deviceKey: SERIAL_PAX, staffId: m.cajeraA }
    await cajaSignal.anotarSenalDeCaja({ ...base, staffId: m.cajeraB, tipo: 'VIEJA', at: haceMin(60) })
    const nuevo = haceMin(10)
    await cajaSignal.anotarSenalDeCaja({ ...base, tipo: 'CAPAZ', pagados: true, at: nuevo })
    await cajaSignal.anotarSenalDeCaja({ ...base, tipo: 'CAPAZ', pagados: true, at: haceMin(40) }) // retenido: entró antes
    const fila = (await senales()).find(f => f.staffId === m.cajeraA)!
    expect(fila.ultimaCapazPagadosAt!.getTime()).toBe(nuevo.getTime())
    expect(await hayPagados()).toBe(true)

    await prisma.onlineOrderingCajaSignal.deleteMany({ where: { venueId: m.venueId } })
    await cajaSignal.anotarSenalDeCaja({ ...base, tipo: 'CAPAZ', pagados: true, at: haceMin(7 * 24 * 60 + 5) })
    expect(await hayPagados()).toBe(false)
    expect(await capaz()).toBe(false)
  })

  // Shake al salir de clase (hz:a5bfc2b4:D1): la caja que muestra lo ya pagado que espera su hora (`x-online-orders-salida: 1`) anota su
  // propia marca en la misma señal, y `hayCajaCapazDeSalidas` la lee con las mismas invalidaciones que la de pagados.
  const conSalida = (h: Record<string, string>) => ({ ...h, 'x-online-orders-salida': '1' })
  const hayDe = async () => ({
    pagados: await hayPagados(),
    salidas: await cajaSignal.hayCajaCapazDeSalidas(m.venueId, new Date()),
  })

  it('🔴 salida: su cabecera anota SU marca, a la misma hora, y no la de pagados; y la de pagados no anota la suya', async () => {
    await sondear('t', m.cajeraA, conSalida(TPV_NUEVA(SERIAL_PAX, '2.32.0')))
    let [fila] = await senales()
    expect(fila.ultimaCapazSalidaAt!.getTime()).toBe(fila.ultimaCapazAt!.getTime())
    expect(fila.ultimaCapazPagadosAt).toBeNull()
    expect(await hayDe()).toEqual({ pagados: false, salidas: true })

    await prisma.onlineOrderingCajaSignal.deleteMany({ where: { venueId: m.venueId } })
    await sondear('m', m.cajeraA, conPagados(POS_NUEVO('android-a', '2.31.0')))
    ;[fila] = await senales()
    expect(fila.ultimaCapazSalidaAt).toBeNull()
    expect(await hayDe()).toEqual({ pagados: true, salidas: false })

    // La que sabe las dos cosas manda las dos, y cada una cuenta.
    await sondear('m', m.cajeraA, conPagados(conSalida(POS_NUEVO('android-a', '2.32.0'))))
    expect(await hayDe()).toEqual({ pagados: true, salidas: true })
  })

  it('salida: su cabecera sola (sin la de la fase 1) o de una cajera sin orders:update no cuenta', async () => {
    await sondear('m', m.cajeraA, conSalida(POS_VIEJO('android-a', '2.26.0')))
    await sondear('m', m.soloCobra, conSalida(POS_NUEVO('android-solo', '2.32.0')))
    const filas = await senales()
    expect(filas).toHaveLength(2)
    expect(filas.map(f => f.ultimaCapazSalidaAt)).toEqual([null, null])
    expect(await hayDe()).toEqual({ pagados: false, salidas: false })
  })

  it('salida: se invalida como la de pagados (sin permiso, app vieja, CAPAZ sin la cabecera, otra persona del aparato, 7 días)', async () => {
    const caja = (tipo: 'CAPAZ' | 'SIN_PERMISO' | 'VIEJA', min: number, salida = false, staffId = m.cajeraA) =>
      cajaSignal.anotarSenalDeCaja({
        venueId: m.venueId,
        deviceKey: SERIAL_PAX,
        staffId,
        tipo,
        at: haceMin(min),
        ...(salida ? { salida } : {}),
      })
    const hay = async () => (await hayDe()).salidas

    await caja('CAPAZ', 7 * 24 * 60 + 5, true)
    expect(await hay()).toBe(false)
    await caja('CAPAZ', 50, true)
    expect(await hay()).toBe(true)
    await caja('SIN_PERMISO', 40)
    expect(await hay()).toBe(false)
    await caja('CAPAZ', 35, true)
    expect(await hay()).toBe(true)
    await caja('VIEJA', 30, false, m.cajeraB)
    expect(await hay()).toBe(false)
    await caja('CAPAZ', 25, true)
    expect(await hay()).toBe(true)
    await caja('CAPAZ', 20) // la app volvió a una versión que no la manda
    expect(await hay()).toBe(false)
    await caja('CAPAZ', 15, true)
    expect(await hay()).toBe(true)
    await caja('CAPAZ', 10, false, m.cajeraB) // el aparato, en manos de otra persona, tampoco
    expect(await hay()).toBe(false)
  })

  it('no se prende sin caja capaz (409 NO_AL_LLEGAR_DEVICE) y settingsView lo dice', async () => {
    await prisma.onlineOrderingSettings.update({ where: { venueId: m.venueId }, data: { prepareOnArrival: false } })
    await expect(updateSettings(m.venueId, { prepareOnArrival: true }, m.cajeraA)).rejects.toMatchObject({
      statusCode: 409,
      code: 'NO_AL_LLEGAR_DEVICE',
    })
    expect((await prisma.onlineOrderingSettings.findUniqueOrThrow({ where: { venueId: m.venueId } })).prepareOnArrival).toBe(false)
    const v = await settingsView(m.venueId)
    expect(v.alLlegarBloqueo).toBe('NO_AL_LLEGAR_DEVICE')
    expect(v.alLlegarCajasViejas).toEqual([])
  })
})
