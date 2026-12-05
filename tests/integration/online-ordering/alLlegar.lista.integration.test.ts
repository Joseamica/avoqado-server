// tests/integration/online-ordering/alLlegar.lista.integration.test.ts
/**
 * Integration (REAL DB) — pedir sin caja prendida, pedazo 6b: la sección «al llegar» de «Por pagar» (spec §3.6). Por las rutas reales
 * del POS (`/m`) y del panel, con las cabeceras de las apps: la caja nueva (`x-online-orders-al-llegar: 1`) recibe los guardados con
 * cursor, conteos y búsqueda en el servidor; la vieja, exactamente lo de hoy; el panel, la misma sección sin anotar señal.
 * El negocio de prueba y los ayudantes: `alLlegar.mundo.ts`.
 */
import express from 'express'
import request from 'supertest'
import cuid from 'cuid'
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { listFolios } from '@/services/online-ordering/folios.service'
import { INBOX_PAGE_SIZE } from '@/services/online-ordering/constants'
import mobileRouter from '@/routes/mobile/onlineOrders.mobile.routes'
import dashboardRouter from '@/routes/dashboard/onlineOrdering.dashboard.routes'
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

jest.setTimeout(180_000)

describe('pedir sin caja prendida · la lista de guardados en la caja y en el panel (integration, real DB)', () => {
  const m = mundoYaLlego({ clave: 'lista' })
  const senalEscrita = seguirSenalesDeCaja()

  const app = express()
  app.use(express.json())
  app.use('/m/venues/:venueId/online-orders', mobileRouter)
  // El panel monta su router con la autenticación a nivel de router (dashboard.routes.ts); aquí, la de prueba.
  app.use(
    '/d/venues/:venueId/online-ordering',
    (req: any, _res: any, next: any) => {
      req.authContext = { userId: req.headers['x-test-staff'], venueId: req.headers['x-test-venue'], role: 'CASHIER' }
      next()
    },
    dashboardRouter,
  )
  app.use((err: any, _req: any, res: any, _next: any) => res.status(err.statusCode ?? 500).json({ code: err.code, error: err.message }))

  /** Las cabeceras reales del POS de ANDROID (las mismas de `alLlegar.cajas`). */
  const POS_VIEJO = {
    'x-online-orders-to-pay': '1',
    'x-device-id': 'android-lista',
    'x-device-platform': 'ANDROID',
    'x-app-version': '2.25.20',
    'x-app-version-code': '2250',
  }
  const POS_NUEVO = { ...POS_VIEJO, 'x-app-version': '2.26.0', 'x-online-orders-al-llegar': '1' }

  /** R2-5: devuelve la respuesta cuando la señal de la caja ya se escribió (el controlador no la espera). */
  const porPagar = async (headers: Record<string, string>, query: Record<string, string> = {}) => {
    const r = await request(app)
      .get(`/m/venues/${m.venueId}/online-orders/to-pay`)
      .query(query)
      .set('x-test-staff', m.cajeraA)
      .set('x-test-venue', m.venueId)
      .set(headers)
    await senalEscrita()
    return r
  }
  const panel = (query: Record<string, string> = {}) =>
    request(app)
      .get(`/d/venues/${m.venueId}/online-ordering/orders/to-pay`)
      .query(query)
      .set('x-test-staff', m.cajeraA)
      .set('x-test-venue', m.venueId)

  const apagarTienda = () => prisma.onlineOrderingSettings.update({ where: { venueId: m.venueId }, data: { enabled: false } })
  const ids = (r: request.Response) => (r.body.data.alLlegar as Array<{ guardadoId: string }>).map(g => g.guardadoId)
  /** El tiempo de la respuesta cambia en cada consulta; lo demás debe ser idéntico. */
  const sinHora = (r: request.Response) => {
    const resto = { ...r.body.data }
    delete resto.serverTime
    return resto
  }

  afterEach(async () => {
    await prisma.onlineOrderGuardado.deleteMany({ where: { venueId: m.venueId } })
    await prisma.onlineOrderingCajaSignal.deleteMany({ where: { venueId: m.venueId } })
  })

  it('caja nueva: cursor y búsqueda en el servidor; un nombre que sólo sale después de la primera página; coincidencias iguales en cada página; limit hostil acotado', async () => {
    const muchos = []
    for (let i = 0; i < INBOX_PAGE_SIZE + 1; i++) muchos.push(await m.guardado())
    const zoila = await m.guardado({ nombre: 'Zoila Lista' }) // la más nueva: cae en la segunda página
    const cerrado = await m.guardado()
    await m.cancelar(cerrado.id)

    const p1 = await porPagar(POS_NUEVO, { limit: '100000' })
    expect(p1.status).toBe(200)
    expect(p1.body.data.alLlegar).toHaveLength(INBOX_PAGE_SIZE) // el servidor manda el tope, no el `limit` de la caja
    expect(ids(p1)).not.toContain(zoila.id)
    expect(p1.body.data.counts).toMatchObject({ alLlegar: INBOX_PAGE_SIZE + 2, alLlegarCoincidencias: null })
    expect(p1.body.data.nextCursors.alLlegar).toEqual(expect.any(String))
    expect(p1.body.data.alLlegar[0]).toEqual({
      guardadoId: muchos[0].id,
      folio: muchos[0].folio,
      customerName: 'Clienta ITEST',
      total: 200,
      lines: [{ name: expect.any(String), quantity: 2, note: null, modifiers: [] }],
      valeHasta: muchos[0].valeHasta.toISOString(),
      abrimos: null,
      createdAt: muchos[0].createdAt.toISOString(),
      desenlace: null,
    })

    const p2 = await porPagar(POS_NUEVO, { section: 'alLlegar', cursor: p1.body.data.nextCursors.alLlegar })
    expect(p2.status).toBe(200)
    expect(ids(p2)).toEqual([muchos[INBOX_PAGE_SIZE].id, zoila.id, cerrado.id])
    expect(p2.body.data.alLlegar[2].desenlace).toBe('CANCELADO')
    expect(p2.body.data.toPay).toEqual([])
    expect(p2.body.data.nextCursors.alLlegar).toBeNull()
    // Sin repetidos ni huecos entre las dos páginas.
    expect(new Set([...ids(p1), ...ids(p2)]).size).toBe(INBOX_PAGE_SIZE + 3)

    // La búsqueda la hace el servidor: el nombre de la segunda página sale a la primera, sin importar mayúsculas.
    const busca = await porPagar(POS_NUEVO, { q: 'zoILA' })
    expect(ids(busca)).toEqual([zoila.id])
    expect(busca.body.data.counts).toMatchObject({ alLlegar: INBOX_PAGE_SIZE + 2, alLlegarCoincidencias: 1 })

    // Por folio (también el de un cancelado de las últimas 2 h).
    const porFolio = await porPagar(POS_NUEVO, { q: cerrado.folio.toLowerCase() })
    expect(ids(porFolio)).toContain(cerrado.id)

    // Coincidencias (vivas y cerradas) contadas antes del cursor: iguales en la primera y en la última página.
    const b1 = await porPagar(POS_NUEVO, { q: 'itest' })
    const b2 = await porPagar(POS_NUEVO, { section: 'alLlegar', q: 'itest', cursor: b1.body.data.nextCursors.alLlegar })
    expect(b1.body.data.counts.alLlegarCoincidencias).toBe(INBOX_PAGE_SIZE + 2)
    expect(b2.body.data.counts.alLlegarCoincidencias).toBe(INBOX_PAGE_SIZE + 2)
    expect(b1.body.data.alLlegar).toHaveLength(INBOX_PAGE_SIZE)
    expect(ids(b2)).toEqual([muchos[INBOX_PAGE_SIZE].id, cerrado.id])
    expect(b2.body.data.nextCursors.alLlegar).toBeNull()

    // Un comodín de SQL se busca tal cual: no trae todo.
    expect((await porPagar(POS_NUEVO, { q: '%' })).body.data.counts.alLlegarCoincidencias).toBe(0)
  })

  it('Codex M9: un nombre con «_» y otro con «%» se encuentran tal cual, y los parecidos sin ellos no coinciden de más', async () => {
    const guion = await m.guardado({ nombre: 'Ana_Lu Prueba' })
    const parecido = await m.guardado({ nombre: 'AnaXLu Prueba' })
    const porciento = await m.guardado({ nombre: 'Promo 50% Beto' })
    const sinPorciento = await m.guardado({ nombre: 'Promo 50 pesos Beto' })

    const r1 = await porPagar(POS_NUEVO, { q: 'a_l' })
    expect(ids(r1)).toEqual([guion.id])
    expect(r1.body.data.counts.alLlegarCoincidencias).toBe(1)

    const r2 = await porPagar(POS_NUEVO, { q: '50%' })
    expect(ids(r2)).toEqual([porciento.id])
    expect(r2.body.data.counts.alLlegarCoincidencias).toBe(1)

    // Sin comodines, los dos parecidos sí salen (la búsqueda normal no cambió).
    expect(ids(await porPagar(POS_NUEVO, { q: 'lu prueba' })).sort()).toEqual([guion.id, parecido.id].sort())
    expect(ids(await porPagar(POS_NUEVO, { q: 'promo 50' })).sort()).toEqual([porciento.id, sinPorciento.id].sort())
  })

  it('sólo un cancelado en las últimas 2 h y cero vivos, tienda apagada: la caja nueva lo ve en su sección (sondeo de 30 s) sin encender el mosaico de folios, y la vieja no cambia', async () => {
    await apagarTienda()
    const g = await m.guardado()
    await m.cancelar(g.id)
    const nueva = await porPagar(POS_NUEVO)
    // Codex plan2-r1 #7: `showTile` es sólo de «Por pagar»/«Por entregar»; un guardado no lo enciende.
    expect(nueva.body.data.showTile).toBe(false)
    expect(nueva.body.data.pollSeconds).toBe(30)
    expect(nueva.body.data.counts.alLlegar).toBe(0)
    expect(nueva.body.data.alLlegar).toEqual([expect.objectContaining({ guardadoId: g.id, desenlace: 'CANCELADO' })])
    const vieja = await porPagar(POS_VIEJO)
    expect(vieja.body.data.showTile).toBe(false)
    expect(vieja.body.data).not.toHaveProperty('alLlegar')
  })

  it('vencido a las 2 h exactas sale y a las 2 h y 1 min no; lo mismo un cancelado; un LLEGO nunca', async () => {
    const ahora = new Date(Math.floor(Date.now() / 1000) * 1000)
    const dosHoras = new Date(ahora.getTime() - 2 * 3_600_000)
    const unMinutoMas = new Date(dosHoras.getTime() - 60_000)
    const justo = await m.guardado({ valeHasta: dosHoras })
    const tarde = await m.guardado({ valeHasta: unMinutoMas })
    const cancelJusto = await m.guardado()
    const cancelTarde = await m.guardado()
    await prisma.onlineOrderGuardado.update({ where: { id: cancelJusto.id }, data: { status: 'CANCELADO', cerradoAt: dosHoras } })
    await prisma.onlineOrderGuardado.update({
      where: { id: cancelTarde.id },
      data: { status: 'CANCELADO_POR_CLIENTA', cerradoAt: unMinutoMas },
    })
    const llego = await m.guardado()
    const r0 = await m.convertir(llego.id)
    expect(r0).toMatchObject({ outcome: 'OK' })

    const r = await listFolios({ venueId: m.venueId, now: ahora, alLlegar: {} })
    const vistos = new Map(r.alLlegar!.map(g => [g.guardadoId, g.desenlace]))
    expect(vistos.get(justo.id)).toBe('VENCIDO')
    expect(vistos.get(cancelJusto.id)).toBe('CANCELADO')
    expect(vistos.has(tarde.id)).toBe(false)
    expect(vistos.has(cancelTarde.id)).toBe(false)
    expect(vistos.has(llego.id)).toBe(false)
    expect(r.counts.alLlegar).toBe(0)
  })

  it('una sucursal ajena no ve los guardados de este negocio (ni éste los de ella)', async () => {
    const otro = await prisma.venue.create({
      data: { name: `ITEST otra ${m.RUN}`, slug: `itest-otra-lista-${m.RUN}`, organizationId: m.orgId!, timezone: 'America/Mexico_City' },
    })
    try {
      const ajeno = await prisma.onlineOrderGuardado.create({
        data: {
          id: cuid(),
          venueId: otro.id,
          folio: 'WAJEN',
          trackingToken: `tk-ajeno-${m.RUN}`,
          idempotencyKey: `ajeno-${m.RUN}`.padEnd(40, 'x'),
          requestHash: 'x',
          request: { items: [], customer: { name: 'Ajena ITEST', phone: '+5255', email: null } } as Prisma.InputJsonValue,
          total: new Prisma.Decimal('50.00'),
          verifiedPhone: '+5255',
          valeHasta: new Date(Date.now() + 3_600_000),
        },
      })
      const mio = await m.guardado()
      const r = await porPagar(POS_NUEVO, { q: 'ITEST' })
      expect(ids(r)).toEqual([mio.id])
      expect(ids(r)).not.toContain(ajeno.id)
      expect(r.body.data.counts).toMatchObject({ alLlegar: 1, alLlegarCoincidencias: 1 })
      const delOtro = await listFolios({ venueId: otro.id, alLlegar: {} })
      expect(delOtro.alLlegar!.map(g => g.guardadoId)).toEqual([ajeno.id])
    } finally {
      await prisma.onlineOrderGuardado.deleteMany({ where: { venueId: otro.id } })
      await prisma.onlineOrderingSettings.deleteMany({ where: { venueId: otro.id } })
      await prisma.venue.delete({ where: { id: otro.id } })
    }
  })

  it('tienda apagada con guardados vivos: la caja nueva los ve, con el sondeo en 30 s, y el guardado no cambia el mosaico de folios', async () => {
    await apagarTienda()
    const g = await m.guardado()
    const r = await porPagar(POS_NUEVO)
    expect(r.body.data.enabled).toBe(false)
    // Codex plan2-r1 #7: el guardado no enciende `showTile` (aquí puede venir prendido por el folio que dejó la prueba del LLEGO).
    expect(r.body.data.showTile).toBe((await porPagar(POS_VIEJO)).body.data.showTile)
    expect(r.body.data.pollSeconds).toBe(30)
    expect(ids(r)).toEqual([g.id])
    expect(r.body.data.counts.alLlegar).toBe(1)
  })

  it('el panel ve la misma sección que la caja (con búsqueda), sin anotar señal', async () => {
    const g = await m.guardado({ nombre: 'Panel Lista' })
    await m.guardado()
    const r = await panel({ q: 'panel' })
    expect(r.status).toBe(200)
    expect(ids(r)).toEqual([g.id])
    expect(r.body.data.counts).toMatchObject({ alLlegar: 2, alLlegarCoincidencias: 1 })
    const caja = await porPagar(POS_NUEVO, { q: 'panel' })
    expect(r.body.data.alLlegar).toEqual(caja.body.data.alLlegar)
    // La caja sí anotó su señal; el panel, nada.
    expect(await prisma.onlineOrderingCajaSignal.count({ where: { venueId: m.venueId } })).toBe(1)
    await prisma.onlineOrderingCajaSignal.deleteMany({ where: { venueId: m.venueId } })
    await panel()
    expect(await prisma.onlineOrderingCajaSignal.count({ where: { venueId: m.venueId } })).toBe(0)
  })

  it('la caja vieja (sin la cabecera) recibe exactamente la respuesta de antes de que hubiera guardados', async () => {
    await apagarTienda()
    const antes = await porPagar(POS_VIEJO)
    expect(antes.status).toBe(200)
    // (Su `showTile` puede venir prendido por el folio que dejó la prueba del LLEGO; lo que se compara es que no cambie.)
    const vivo = await m.guardado()
    const cancelado = await m.guardado()
    await m.cancelar(cancelado.id)
    const despues = await porPagar(POS_VIEJO, { q: 'ITEST' })
    expect(despues.status).toBe(200)
    expect(sinHora(despues)).toEqual(sinHora(antes))
    // Y la nueva, en el mismo momento, sí los ve (la prueba no pasa por una lista vacía).
    expect(ids(await porPagar(POS_NUEVO))).toEqual([vivo.id, cancelado.id])
  })
})
