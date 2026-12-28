// tests/integration/online-ordering/alLlegar.lista.integration.test.ts
/**
 * Integration (REAL DB) — pedir sin caja prendida, pedazo 6b: la sección «al llegar» de «Por pagar» (spec §3.6). Por las rutas reales
 * del POS (`/m`) y del panel, con las cabeceras de las apps: la caja nueva (`x-online-orders-al-llegar: 1`) recibe los guardados con
 * cursor, conteos y búsqueda en el servidor; la vieja, exactamente lo de hoy; el panel, la misma sección sin anotar señal.
 * hz:be9ff982:D1: al final, los ya pagados con tarjeta que esperan su llegada, junto a los guardados y sólo para la caja que los pide.
 * El negocio de prueba y los ayudantes: `alLlegar.mundo.ts`.
 */
import express from 'express'
import request from 'supertest'
import cuid from 'cuid'
import { Prisma, type OnlineOrderChargeStatus } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { seguimientoPorToken } from '@/services/online-ordering/alLlegar/cancelar.service'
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

  describe('hz:a5bfc2b4:D1 · lo que pagó con su paquete, antes de que exista la cuenta', () => {
    const verde = () => ({ modifiers: [{ modifierId: m.extraM1 }] })
    const conVerde = [{ name: 'Verde', quantity: 1 }]
    /** Lo que la cuenta ya nacida tiene escrito, con la forma de la lista. */
    const enLaCuenta = async (orderId: string) => {
      const { total, items } = await prisma.order.findUniqueOrThrow({
        where: { id: orderId },
        select: {
          total: true,
          items: {
            select: { productName: true, quantity: true, notes: true, total: true, modifiers: { select: { name: true, quantity: true } } },
            orderBy: [{ sequence: 'asc' }, { unitPrice: 'asc' }],
          },
        },
      })
      expect(items.reduce((s, i) => s + Number(i.total), 0)).toBe(Number(total))
      return {
        total: Number(total),
        lines: items.map(i => ({ name: i.productName, quantity: i.quantity, note: i.notes, modifiers: i.modifiers })),
      }
    }

    it('🔴 3 con extra y 1 con su paquete: dos renglones, el cubierto con su nota; al llegar, la cuenta nace con los MISMOS y por el mismo total', async () => {
      const g = await m.guardado({
        items: [
          { productId: m.productoX, quantity: 3, conPaquete: 1, note: 'sin cebolla', ...verde() },
          { productId: m.productoP, quantity: 1, conPaquete: 1 },
          { productId: m.productoB, quantity: 2 },
        ],
        // 3 × $110 − $100, el de $100 cubierto y 2 × $100.
        total: '430.00',
      })
      const { alLlegar } = (await porPagar(POS_NUEVO)).body.data
      expect(alLlegar).toEqual([expect.objectContaining({ guardadoId: g.id, total: 430 })])
      expect(alLlegar[0].lines).toEqual([
        { name: 'Tacos', quantity: 1, note: 'Pagado con paquete · sin cebolla', modifiers: conVerde },
        { name: 'Tacos', quantity: 2, note: 'sin cebolla', modifiers: conVerde },
        { name: 'Flautas', quantity: 1, note: 'Pagado con paquete', modifiers: [] },
        { name: 'Gorditas', quantity: 2, note: null, modifiers: [] },
      ])

      const r = await m.convertir(g.id)
      expect(r).toMatchObject({ outcome: 'OK' })
      expect(await enLaCuenta(r.orderId!)).toEqual({ total: 430, lines: alLlegar[0].lines })
    })

    it('la clienta ve lo mismo en su seguimiento', async () => {
      const g = await m.guardado({ items: [{ productId: m.productoP, quantity: 2, conPaquete: 1 }], total: '100.00' })
      expect(await seguimientoPorToken(m.venueId, g.trackingToken)).toMatchObject({
        guardado: {
          total: '100.00',
          lines: [
            { name: 'Flautas', quantity: 1, note: 'Pagado con paquete' },
            { name: 'Flautas', quantity: 1, note: null },
          ],
        },
      })
    })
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

  describe('hz:be9ff982:D1 · los ya pagados, sólo para la caja que manda `x-online-orders-pagados-al-llegar`', () => {
    const CON_PAGADOS = { ...POS_NUEVO, 'x-online-orders-pagados-al-llegar': '1' }
    const HORA = 3_600_000
    /** Una hora fija para sembrar en orden: `T(n)` es `n` segundos después. */
    const T0 = Math.floor(Date.now() / 1000) * 1000 - HORA
    const T = (n: number) => new Date(T0 + n * 1000)
    let comercioId = ''
    let proveedorId = ''
    let otroId = ''

    beforeAll(async () => {
      // El folio por pagar que dejó la prueba del LLEGO encendería el mosaico y el sondeo él solo.
      await prisma.order.deleteMany({ where: { venueId: m.venueId } })
      const codigo = `ITEST_LISTA_${m.RUN}`
      proveedorId = (await prisma.paymentProvider.create({ data: { code: codigo, name: codigo, type: 'PAYMENT_PROCESSOR' } })).id
      comercioId = (
        await prisma.ecommerceMerchant.create({
          data: {
            venueId: m.venueId,
            businessName: codigo,
            contactEmail: 'itest-lista@example.test',
            publicKey: cuid(),
            secretKeyHash: cuid(),
            providerId: proveedorId,
            providerCredentials: {},
          },
        })
      ).id
      otroId = (
        await prisma.venue.create({
          data: {
            name: `ITEST ajena ${m.RUN}`,
            slug: `itest-ajena-lista-${m.RUN}`,
            organizationId: m.orgId!,
            timezone: 'America/Mexico_City',
          },
        })
      ).id
    })
    afterAll(async () => {
      await prisma.onlineOrderCharge.deleteMany({ where: { ecommerceMerchantId: comercioId } })
      await prisma.ecommerceMerchant.deleteMany({ where: { id: comercioId } })
      await prisma.paymentProvider.deleteMany({ where: { id: proveedorId } })
      await prisma.venue.deleteMany({ where: { id: otroId } })
    })
    afterEach(async () => {
      const mios = { venueId: { in: [m.venueId, otroId] } }
      await prisma.onlineOrderCharge.deleteMany({ where: mios })
      await prisma.order.deleteMany({ where: { ...mios, externalId: { startsWith: 'itest-pagado-' } } })
    })

    let n = 0
    /** Un pedido pagado con tarjeta que espera su llegada, como lo deja el cobro: 2 × Flautas con un extra, $210. */
    const pagado = async (
      o: {
        cargo?: OnlineOrderChargeStatus
        nombre?: string
        telefono?: string | null
        createdAt?: Date
        venueId?: string
        abrimos?: string | null
        pedido?: Partial<Prisma.OnlineOrderUncheckedCreateWithoutOrderInput>
      } = {},
    ) => {
      const venueId = o.venueId ?? m.venueId
      const cargo = o.cargo ?? 'CAPTURED'
      const pickupDeadlineAt = new Date(Date.now() + HORA)
      const cobrado = cargo === 'CAPTURED'
      const orden = await prisma.order.create({
        data: {
          venueId,
          orderNumber: `P${String(++n).padStart(3, '0')}${cuid().slice(-4).toUpperCase()}`,
          externalId: `itest-pagado-${cuid()}`,
          source: 'WEB',
          type: 'PICKUP',
          subtotal: 210,
          taxAmount: 0,
          total: 210,
          status: cobrado ? 'COMPLETED' : 'PENDING',
          paymentStatus: cobrado ? 'PAID' : 'PENDING',
          remainingBalance: cobrado ? 0 : 210,
          customerName: o.nombre ?? 'Clienta PAGADA',
          customerPhone: o.telefono === undefined ? '+525512345678' : o.telefono,
          items: {
            create: {
              productName: 'Flautas',
              quantity: 2,
              unitPrice: 100,
              taxAmount: 0,
              total: 210,
              notes: 'sin crema',
              modifiers: { create: { name: 'Verde', quantity: 1, price: 5 } },
            },
          },
          onlineOrder: {
            create: {
              venueId,
              trackingToken: cuid(),
              acceptDeadlineAt: pickupDeadlineAt,
              paymentMode: 'CARD_ONLINE',
              requiresAcceptance: false,
              status: 'AWAITING_ARRIVAL',
              pickupDeadlineAt,
              ...(o.createdAt ? { createdAt: o.createdAt } : {}),
              ...o.pedido,
            },
          },
        },
        select: { id: true, orderNumber: true, onlineOrder: { select: { id: true, createdAt: true, pickupDeadlineAt: true } } },
      })
      await prisma.onlineOrderCharge.create({
        data: {
          venueId,
          onlineOrderId: orden.onlineOrder!.id,
          ecommerceMerchantId: comercioId,
          idempotencyKey: cuid(),
          trackingToken: cuid(),
          customerPhone: '',
          request: { alLlegar: { valeHasta: pickupDeadlineAt.toISOString(), abrimos: o.abrimos ?? null } },
          requestHash: cuid(),
          checkoutExpiresAt: pickupDeadlineAt,
          platformFeeBps: 0,
          applicationFeeCents: 0,
          amount: 210,
          status: cargo,
          merchantSnapshot: {},
        },
      })
      return { orderId: orden.id, folio: orden.orderNumber, ...orden.onlineOrder! }
    }
    const guardadoEl = async (createdAt: Date, g: Parameters<typeof m.guardado>[0] = {}) => {
      const fila = await m.guardado(g)
      return prisma.onlineOrderGuardado.update({ where: { id: fila.id }, data: { createdAt } })
    }
    const claves = (r: request.Response) => (r.body.data.alLlegar as Array<{ clave: string }>).map(x => x.clave)
    const p = (x: { orderId: string }) => `p:${x.orderId}`
    const g = (x: { id: string }) => `g:${x.id}`

    it('🔴 sin la cabecera nueva: la lista y los conteos son idénticos a hoy con un pagado en espera en la base', async () => {
      await apagarTienda()
      const vivo = await m.guardado({ nombre: 'Clienta PAGADA' })
      const pedir = async () => [
        sinHora(await porPagar(POS_NUEVO)),
        sinHora(await porPagar(POS_NUEVO, { section: 'alLlegar', q: 'pagada' })),
        sinHora(await porPagar(POS_VIEJO)),
        // La cabecera nueva sola no basta; y el panel no la manda: aunque llegara, no es una caja.
        sinHora(await porPagar({ ...POS_VIEJO, 'x-online-orders-pagados-al-llegar': '1' })),
        sinHora(await panel().set(CON_PAGADOS)),
      ]
      const antes = await pedir()
      await pagado()
      expect(await pedir()).toEqual(antes)
      expect(Object.keys(antes[0].alLlegar[0]).sort()).toEqual(
        ['abrimos', 'createdAt', 'customerName', 'desenlace', 'folio', 'guardadoId', 'lines', 'total', 'valeHasta'].sort(),
      )
      // Y con un solo pagado, la caja que no lo pide sigue durmiendo.
      await prisma.onlineOrderGuardado.delete({ where: { id: vivo.id } })
      const sola = await porPagar(POS_NUEVO)
      expect(sola.body.data).toMatchObject({ alLlegar: [], counts: { alLlegar: 0 } })
    })

    it('🔴 con la cabecera: el pagado sale con pagado:true y su orderId, junto con los guardados y en orden de llegada del pedido', async () => {
      const g1 = await guardadoEl(T(1))
      const p2 = await pagado({ createdAt: T(2), abrimos: T(5000).toISOString() })
      const g3 = await guardadoEl(T(3))
      const p4 = await pagado({ createdAt: T(4), cargo: 'CAPTURING' })
      const r = await porPagar(CON_PAGADOS)
      expect(r.status).toBe(200)
      expect(claves(r)).toEqual([g(g1), p(p2), g(g3), p(p4)])
      expect(r.body.data.alLlegar[1]).toEqual({
        clave: p(p2),
        guardadoId: null,
        orderId: p2.orderId,
        folio: p2.folio,
        customerName: 'Clienta PAGADA',
        total: 210,
        lines: [{ name: 'Flautas', quantity: 2, note: 'sin crema', modifiers: [{ name: 'Verde', quantity: 1 }] }],
        valeHasta: p2.pickupDeadlineAt!.toISOString(),
        abrimos: T(5000).toISOString(),
        createdAt: T(2).toISOString(),
        desenlace: null,
        pagado: true,
        vencido: false,
      })
      expect(r.body.data.alLlegar[0]).toMatchObject({
        clave: g(g1),
        guardadoId: g1.id,
        orderId: null,
        total: 200,
        pagado: false,
        vencido: false,
      })
      // Mientras el banco confirma sale, pero todavía no dice «Pagado».
      expect(r.body.data.alLlegar[3]).toMatchObject({ orderId: p4.orderId, pagado: false })
      // Ninguna otra lista los enseña, y el estado interno no sale nunca.
      const otras = { ...r.body.data, alLlegar: [] }
      for (const { orderId } of [p2, p4]) expect(JSON.stringify(otras)).not.toContain(orderId)
      expect(JSON.stringify(r.body)).not.toContain('AWAITING_ARRIVAL')
    })

    it('70 guardados + 40 pagados: dos páginas, ninguno repetido ni perdido; cada conteo es el mismo en las dos', async () => {
      const esperados: string[] = []
      for (let i = 0; i < 110; i++) {
        esperados.push(
          i % 11 < 7 ? g(await guardadoEl(T(i), { nombre: 'Dos Páginas' })) : p(await pagado({ createdAt: T(i), nombre: 'Dos Páginas' })),
        )
      }
      for (const query of [{}, { q: 'páginas' }] as Array<Record<string, string>>) {
        const p1 = await porPagar(CON_PAGADOS, { ...query })
        const p2 = await porPagar(CON_PAGADOS, { ...query, section: 'alLlegar', cursor: p1.body.data.nextCursors.alLlegar })
        expect(claves(p1)).toEqual(esperados.slice(0, INBOX_PAGE_SIZE))
        expect(claves(p2)).toEqual(esperados.slice(INBOX_PAGE_SIZE))
        expect(p2.body.data.nextCursors.alLlegar).toBeNull()
        for (const r of [p1, p2]) {
          expect(r.body.data.counts).toMatchObject({ alLlegar: 110, alLlegarCoincidencias: query.q ? 110 : null })
        }
      }
    })

    it.each(['guardado', 'pagado'])(
      '🔴 dos con el mismo createdAt en el corte de página (el último es un %s): ninguno se repite ni se pierde',
      async ultimo => {
        const antes = []
        for (let i = 0; i < INBOX_PAGE_SIZE - 1; i++) antes.push(g(await guardadoEl(T(i))))
        const corte = T(5000)
        const id = (letra: string) => `c${letra}${cuid().slice(2)}`
        const [a, z] = [id('a'), id('z')]
        const fila = await m.guardado()
        const gd = await prisma.onlineOrderGuardado.update({
          where: { id: fila.id },
          data: { id: ultimo === 'guardado' ? a : z, createdAt: corte },
        })
        const pg = await pagado({ createdAt: corte, pedido: { id: ultimo === 'guardado' ? z : a } })
        const p1 = await porPagar(CON_PAGADOS)
        const p2 = await porPagar(CON_PAGADOS, { section: 'alLlegar', cursor: p1.body.data.nextCursors.alLlegar })
        const enElCorte = ultimo === 'guardado' ? [g(gd), p(pg)] : [p(pg), g(gd)]
        expect(claves(p1)).toEqual([...antes, enElCorte[0]])
        expect(claves(p2)).toEqual([enElCorte[1]])
      },
    )

    it('búsqueda por folio, nombre y últimos 4 del teléfono encuentra al pagado, y el teléfono también al guardado', async () => {
      const suyo = await pagado({ nombre: 'Zoila Tarjeta', telefono: '+525598761234' })
      const otro = await pagado({ nombre: 'Rosa 100% Lista', telefono: null })
      const enCaja = await m.guardado({ nombre: 'Ana Caja', telefono: '+525533331234' })
      const busca = async (q: string) => {
        const r = await porPagar(CON_PAGADOS, { q })
        expect(r.body.data.counts).toMatchObject({ alLlegar: 3, alLlegarCoincidencias: r.body.data.alLlegar.length })
        return claves(r).sort()
      }
      expect(await busca(suyo.folio.toLowerCase())).toEqual([p(suyo)])
      expect(await busca('zoILA')).toEqual([p(suyo)])
      expect(await busca('100%')).toEqual([p(otro)])
      expect(await busca('%')).toEqual([p(otro)])
      expect(await busca('1234')).toEqual([p(suyo), g(enCaja)].sort())
      expect(await busca('55 9876-1234')).toEqual([p(suyo)])
      // Sólo el FINAL del teléfono, y nunca con menos de 4 dígitos ni mezclado con letras.
      expect(await busca('9876')).toEqual([])
      expect(await busca('234')).toEqual([])
      expect(await busca('+')).toEqual([])
      expect(await busca('a1234')).toEqual([])
      // La caja que no pide los pagados busca como hoy: por folio o nombre.
      expect((await porPagar(POS_NUEVO, { q: '1234' })).body.data.alLlegar).toEqual([])
    })

    it('vencido: sale 2 h con vencido:true, igual que los guardados cerrados, y ya no cuenta como vivo', async () => {
      const ahora = new Date(T0 + HORA)
      const hace2h = new Date(ahora.getTime() - 2 * HORA)
      const con = (pickupDeadlineAt: Date, createdAt: Date) => pagado({ createdAt, pedido: { pickupDeadlineAt } })
      const justo = await con(hace2h, T(1))
      await con(new Date(hace2h.getTime() - 1), T(2))
      const enEsteInstante = await con(ahora, T(3))
      const vivo = await con(new Date(ahora.getTime() + 1), T(4))
      const gVencido = await guardadoEl(T(5), { valeHasta: hace2h })
      const gCancelado = await guardadoEl(T(6))
      await prisma.onlineOrderGuardado.update({ where: { id: gCancelado.id }, data: { status: 'CANCELADO', cerradoAt: ahora } })
      const r = await listFolios({ venueId: m.venueId, now: ahora, alLlegar: { pagados: true, q: 'clienta' } })
      expect(r.alLlegar!.map(x => [x.clave, x.vencido, x.desenlace, x.pagado])).toEqual([
        [p(justo), true, 'VENCIDO', true],
        [p(enEsteInstante), true, 'VENCIDO', true],
        [p(vivo), false, null, true],
        [g(gVencido), true, 'VENCIDO', false],
        [g(gCancelado), false, 'CANCELADO', false],
      ])
      expect(r.counts).toMatchObject({ alLlegar: 1, alLlegarCoincidencias: 5 })
    })

    it('pollSeconds rápido mientras haya un pagado en espera, sin encender el mosaico de folios', async () => {
      await apagarTienda()
      const quieta = { showTile: false, pollSeconds: 600 }
      expect((await porPagar(CON_PAGADOS)).body.data).toMatchObject(quieta)
      const { orderId } = await pagado()
      for (const query of [{}, { section: 'toPay' }, { q: 'nadie se llama así' }] as Array<Record<string, string>>) {
        const r = await porPagar(CON_PAGADOS, query)
        expect(r.body.data).toMatchObject({ showTile: false, pollSeconds: 30, counts: { alLlegar: 1 } })
      }
      expect((await porPagar(POS_NUEVO)).body.data).toMatchObject(quieta)
      await prisma.onlineOrder.update({ where: { orderId }, data: { status: 'COMPLETED' } })
      expect((await porPagar(CON_PAGADOS)).body.data).toMatchObject(quieta)
    })

    it('🔴 no salen ni cuentan: el de otra sucursal, el que ya llegó, el devuelto, el que se está devolviendo, el que no se cobró y el de la salida de una clase', async () => {
      const ajeno = await pagado({ venueId: otroId })
      const deSalida = { salidaDeReservaId: 'reserva-itest' }
      await pagado({ pedido: { status: 'ACCEPTED', arrivedAt: new Date() } })
      await pagado({ pedido: { status: 'COMPLETED', refundedAt: new Date() } })
      await pagado({ pedido: { refundRequestedAt: new Date() } })
      await pagado({ cargo: 'CAPTURE_FAILED' })
      await pagado({ cargo: 'RELEASED' })
      await pagado({ pedido: deSalida })
      // El guardado de salida sí sale, como hoy, con su clave.
      const gDeSalida = await m.guardado()
      await prisma.onlineOrderGuardado.update({ where: { id: gDeSalida.id }, data: deSalida })
      const r = await porPagar(CON_PAGADOS, { q: 'clienta' })
      expect(claves(r)).toEqual([g(gDeSalida)])
      expect(r.body.data.counts).toMatchObject({ alLlegar: 1, alLlegarCoincidencias: 1 })
      const delOtro = await listFolios({ venueId: otroId, alLlegar: { pagados: true } })
      expect(delOtro.alLlegar!.map(x => x.clave)).toEqual([p(ajeno)])
    })
  })
})
