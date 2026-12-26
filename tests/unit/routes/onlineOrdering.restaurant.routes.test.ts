// R14 y R15 por ruta: qué permiso exige cada una, dónde va (y dónde NO) el candado de plan, y con qué esquema se valida.
import express from 'express'
import request from 'supertest'
import { Prisma } from '@prisma/client'
import { prismaMock } from '@tests/__helpers__/setup'

jest.mock('@/middlewares/authenticateToken.middleware', () => ({
  __esModule: true,
  // El token dice a qué negocio pertenece la sesión (`x-test-token-venue`; por defecto v1) para `validateVenueAccess` de la TPV.
  authenticateTokenMiddleware: (req: any, _res: any, next: any) => {
    req.authContext = { venueId: req.headers['x-test-token-venue'] ?? 'v1' }
    next()
  },
}))
// Registra QUÉ esquema validó cada ruta (el objeto real de `@/schemas/online-ordering.schema`), sin validar nada.
jest.mock('@/middlewares/validation', () => ({
  __esModule: true,
  validateRequest: (schema: unknown) => (req: any, _res: any, next: any) => {
    req.schemas = [...(req.schemas ?? []), schema]
    next()
  },
}))
jest.mock('@/middlewares/checkPermission.middleware', () => ({
  __esModule: true,
  checkPermission:
    (perm: string, opciones: any = {}) =>
    async (req: any, res: any, next: any) => {
      req.perms = [...(req.perms ?? []), perm]
      // Con `x-test-permisos` decide la evaluación REAL de un puesto guardado con la fábrica de VIEWER más esa lista: 403 si no alcanza.
      const lista = req.headers['x-test-permisos']
      if (typeof lista === 'string') {
        const { permissionListGrants, permisosDeFabrica } = jest.requireActual('@/lib/permissions')
        const permisos = [...permisosDeFabrica('VIEWER'), ...lista.split(',').filter(Boolean)]
        // hz:1c2e2347:D5: el `otroPermiso` de la ruta, como el middleware real (su `basta` es el de la ruta, sin simular).
        const otro = opciones.otroPermiso
        const bastaOtro = async () => !!otro && permissionListGrants(permisos, otro.permiso) && (await otro.basta(req, req.params.venueId))
        if (!permissionListGrants(permisos, perm) && !(await bastaOtro()))
          return res.status(403).json({ error: 'Forbidden', required: perm })
      }
      next()
    },
}))
jest.mock('@/middlewares/checkFeatureAccess.middleware', () => ({
  __esModule: true,
  checkFeatureAccess: (code: string) => (req: any, _res: any, next: any) => {
    req.plans = [...(req.plans ?? []), code]
    next()
  },
}))
jest.mock('@/controllers/mobile/onlineOrders.mobile.controller', () => {
  const respond = (req: any, res: any) => {
    const schemas = jest.requireActual('@/schemas/online-ordering.schema')
    const nombre = (s: unknown) => Object.keys(schemas).find(k => schemas[k] === s) ?? 'DESCONOCIDO'
    res.json({ perms: req.perms ?? [], plans: req.plans ?? [], schemas: (req.schemas ?? []).map(nombre) })
  }
  return {
    __esModule: true,
    inbox: respond,
    inboxPanel: respond,
    toPay: respond,
    toPayPanel: respond,
    deliveryCash: respond,
    accept: respond,
    // D661: el panel acepta con su propio manejador (nunca abre un pedido pagado con tarjeta en «Nadie»).
    acceptPanel: respond,
    prepararYa: respond,
    reject: respond,
    ready: respond,
    delivered: respond,
    entregadoSinLlegadaPanel: respond,
    cancel: respond,
    printClaim: respond,
    printConfirm: respond,
    yaLlego: respond,
    yaLlegoDePagado: respond,
    // Pedir sin caja prendida: la caja y el panel cancelan un guardado con manejadores distintos (la bitácora dice la puerta).
    cancelarGuardado: (req: any, res: any) => respond(req, { json: (b: object) => res.json({ ...b, puerta: 'CAJA' }) }),
    cancelarGuardadoPanel: (req: any, res: any) => respond(req, { json: (b: object) => res.json({ ...b, puerta: 'PANEL' }) }),
    // Una función propia: así se puede comprobar que el panel monta ESTE manejador y no otro.
    pause: (req: any, res: any) => respond(req, res),
  }
})
jest.mock('@/controllers/dashboard/onlineOrdering.dashboard.controller', () => {
  const respond = (req: any, res: any) => {
    const schemas = jest.requireActual('@/schemas/online-ordering.schema')
    const nombre = (s: unknown) => Object.keys(schemas).find(k => schemas[k] === s) ?? 'DESCONOCIDO'
    res.json({ perms: req.perms ?? [], plans: req.plans ?? [], schemas: (req.schemas ?? []).map(nombre) })
  }
  return {
    __esModule: true,
    getSettingsHandler: respond,
    updateSettingsHandler: respond,
    setMenuAvailabilityHandler: respond,
    getMenuCategoriesHandler: respond,
    listMenuProductsHandler: respond,
    listCardRefundsHandler: respond,
    refundCardHandler: respond,
    resolveCardRefundHandler: respond,
    getOnlineOrderHandler: respond,
  }
})

import * as mobileCtrl from '@/controllers/mobile/onlineOrders.mobile.controller'
import mobileRouter from '@/routes/mobile/onlineOrders.mobile.routes'
import dashboardRouter from '@/routes/dashboard/onlineOrdering.dashboard.routes'
import tpvRouter from '@/routes/tpv/onlineOrders.tpv.routes'

const app = express()
app.use(express.json())
app.use('/m/venues/:venueId/online-orders', mobileRouter)
app.use('/t/venues/:venueId/online-orders', tpvRouter)
app.use('/d/venues/:venueId/online-ordering', dashboardRouter)

const M = '/m/venues/v1/online-orders'
const T = '/t/venues/v1/online-orders'
const P = '/d/venues/v1/online-ordering'

describe('API del restaurante: permiso, candado de plan y esquema por ruta', () => {
  it('cancelar exige orders:cancel-unpaid en las apps (R15)', async () => {
    const r = await request(app).post(`${M}/ord1/cancel`)
    // Permisos 4e-1 (hz:1c2e2347:D7): el POS acepta además el PIN de un gerente (`autorizacion`); sin él, el mismo permiso.
    expect(r.body).toEqual({ perms: ['orders:cancel-unpaid'], plans: [], schemas: ['accionConPinSchema'] })
  })

  it('aceptar, rechazar, listo, entregado e imprimir usan orders:update, sin candado de plan, cada una con su esquema', async () => {
    // Permisos 4e-1 (hz:1c2e2347:D7): en el POS los seis aceptan el PIN de un gerente (`autorizacion`); sin él, el mismo permiso.
    const casos: Array<[string, string]> = [
      ['ord1/accept', 'acceptConPinSchema'],
      ['ord1/reject', 'rejectConPinSchema'],
      // Shake al salir (hz:a5bfc2b4:D1): «Preparar ya» un pedido de salida que espera.
      ['ord1/preparar-ya', 'accionConPinSchema'],
      // hz:be9ff982:D1: «Ya llegó» de uno ya pagado con tarjeta: no cobra, así que no pide `payments:create`.
      ['ord1/ya-llego', 'accionConPinSchema'],
      ['ord1/ready', 'accionConPinSchema'],
      ['ord1/delivered', 'accionConPinSchema'],
      ['ord1/print/claim', 'accionConPinSchema'],
      ['ord1/print/confirm', 'accionConPinSchema'],
    ]
    for (const [path, schema] of casos) {
      const r = await request(app).post(`${M}/${path}`)
      expect({ path, ...r.body }).toEqual({ path, perms: ['orders:update'], plans: [], schemas: [schema] })
    }
  })

  it('hz:1c2e2347:D5: la cajera que cobra sin «orders:update» imprime la comanda de un pedido YA PAGADO, en el POS y en la TPV', async () => {
    prismaMock.onlineOrder.count.mockResolvedValue(1)
    for (const base of [M, T]) {
      for (const path of ['ord1/print/claim', 'ord1/print/confirm']) {
        const r = await request(app).post(`${base}/${path}`).set('x-test-permisos', 'payments:create')
        expect({ base, path, status: r.status }).toEqual({ base, path, status: 200 })
      }
    }
    // La pregunta es por ESTE pedido de ESTA sucursal y por la cuenta saldada.
    const { CUENTA_SALDADA } = jest.requireActual('@/services/shared/cuentaCancelada')
    expect(prismaMock.onlineOrder.count).toHaveBeenCalledWith({ where: { venueId: 'v1', orderId: 'ord1', order: CUENTA_SALDADA } })
  })

  it('hz:1c2e2347:D5: si el pedido NO está pagado, poder cobrar no alcanza; ver los pedidos tampoco; aceptar sigue con orders:update', async () => {
    prismaMock.onlineOrder.count.mockResolvedValue(0)
    for (const base of [M, T]) {
      for (const path of ['ord1/print/claim', 'ord1/print/confirm']) {
        const cobrar = await request(app).post(`${base}/${path}`).set('x-test-permisos', 'payments:create')
        expect({ base, path, status: cobrar.status }).toEqual({ base, path, status: 403 })
      }
      prismaMock.onlineOrder.count.mockResolvedValue(1)
      for (const path of ['ord1/print/claim', 'ord1/print/confirm']) {
        const ver = await request(app).post(`${base}/${path}`).set('x-test-permisos', 'orders:read')
        expect({ base, path, status: ver.status }).toEqual({ base, path, status: 403 })
      }
      const aceptar = await request(app).post(`${base}/ord1/accept`).set('x-test-permisos', 'payments:create')
      expect({ base, status: aceptar.status }).toEqual({ base, status: 403 })
      prismaMock.onlineOrder.count.mockResolvedValue(0)
    }
  })

  it('pausar desde el piso exige su propio permiso online-orders:pause (founder, 16-oct), sin candado de plan', async () => {
    const r = await request(app).post(`${M}/pause`)
    expect(r.body).toEqual({ perms: ['online-orders:pause'], plans: [], schemas: ['pauseSchema'] })
  })

  it('la bandeja usa orders:read sin candado de plan: perder el plan no deja varados los pedidos (R14)', async () => {
    const r = await request(app).get(`${M}/inbox`)
    expect(r.body).toEqual({ perms: ['orders:read'], plans: [], schemas: ['inboxSchema'] })
  })

  it('Rappi 2b: la lista «Rappi · por cobrar» usa orders:read sin candado de plan, como la bandeja (R14)', async () => {
    const r = await request(app).get(`${M}/delivery-cash`)
    expect(r.body).toEqual({ perms: ['orders:read'], plans: [], schemas: ['deliveryCashSchema'] })
  })

  it('T12: «Por pagar» usa orders:read sin candado de plan, con toPaySchema, en las apps y en el panel (antes de /orders/:orderId)', async () => {
    const esperado = { perms: ['orders:read'], plans: [], schemas: ['toPaySchema'] }
    expect((await request(app).get(`${M}/to-pay`)).body).toEqual(esperado)
    expect((await request(app).get(`${P}/orders/to-pay`)).body).toEqual(esperado)
  })

  it('T12 (R21): la TPV alcanza to-pay, accept, cancel, ready, delivered y print/claim|confirm con los permisos de /mobile', async () => {
    const casos: Array<['get' | 'post', string, string, string]> = [
      ['get', 'to-pay', 'orders:read', 'toPaySchema'],
      ['post', 'ord1/accept', 'orders:update', 'acceptSchema'],
      // 4d-2: los tres (y «Preparar ya», hz:a5bfc2b4:D1) aceptan el PIN de un gerente (`autorizacion`); sin él, los mismos permisos.
      ['post', 'ord1/preparar-ya', 'orders:update', 'accionConPinSchema'],
      ['post', 'ord1/ya-llego', 'orders:update', 'accionConPinSchema'],
      ['post', 'ord1/ready', 'orders:update', 'accionConPinSchema'],
      ['post', 'ord1/delivered', 'orders:update', 'accionConPinSchema'],
      ['post', 'ord1/cancel', 'orders:cancel-unpaid', 'accionConPinSchema'],
      ['post', 'ord1/print/claim', 'orders:update', 'orderActionSchema'],
      ['post', 'ord1/print/confirm', 'orders:update', 'orderActionSchema'],
    ]
    for (const [metodo, path, perm, schema] of casos) {
      const r = await request(app)[metodo](`${T}/${path}`)
      expect({ path, ...r.body }).toEqual({ path, perms: [perm], plans: [], schemas: [schema] })
    }
  })

  it('T12 (m1): la TPV exige que el :venueId de la URL sea el del token (validateVenueAccess): otra sucursal ⇒ 403 en cada ruta', async () => {
    for (const [metodo, path] of [
      ['get', 'to-pay'],
      ['post', 'ord1/accept'],
      ['post', 'ord1/cancel'],
      ['post', 'ord1/print/claim'],
    ] as const) {
      const r = await request(app)[metodo](`${T}/${path}`).set('x-test-token-venue', 'vOtra')
      expect({ path, status: r.status }).toEqual({ path, status: 403 })
    }
  })

  it('T12 (R21): la TPV NO monta bandeja, rechazar, pausar ni efectivo de plataformas', async () => {
    for (const [metodo, path] of [
      ['post', 'pause'],
      ['post', 'ord1/reject'],
    ] as const) {
      expect((await request(app)[metodo](`${T}/${path}`)).status).toBe(404)
    }
    // D661 (Ruling 14): en la TPV, `GET inbox` y `GET delivery-cash` ya no son 404 de ruta: caen en la lectura de UN pedido (con esa
    // «cuenta» no hay pedido en línea: 404 «no es un pedido en línea», `onlineOrdering.leerUnPedido.http.test.ts`), nunca en la bandeja
    // ni en el efectivo de plataformas.
    for (const path of ['inbox', 'delivery-cash']) {
      const r = await request(app).get(`${T}/${path}`)
      expect({ path, ...r.body }).toEqual({ path, perms: ['orders:read'], plans: [], schemas: ['orderActionSchema'] })
    }
  })

  it('D661 (Ruling 14): POS y TPV leen UN pedido con orders:read y orderActionSchema, sin candado de plan, DESPUÉS de sus GET literales', async () => {
    const esperado = { perms: ['orders:read'], plans: [], schemas: ['orderActionSchema'] }
    expect((await request(app).get(`${M}/ord1`)).body).toEqual(esperado)
    expect((await request(app).get(`${T}/ord1`)).body).toEqual(esperado)
    // Las literales del POS siguen con su esquema (no se leen como un pedido).
    expect((await request(app).get(`${M}/inbox`)).body.schemas).toEqual(['inboxSchema'])
    expect((await request(app).get(`${M}/delivery-cash`)).body.schemas).toEqual(['deliveryCashSchema'])
    expect((await request(app).get(`${M}/to-pay`)).body.schemas).toEqual(['toPaySchema'])
    expect((await request(app).get(`${T}/to-pay`)).body.schemas).toEqual(['toPaySchema'])
  })

  it('F12 4b: «Ya llegó» en el POS y en la TPV pide payments:create Y orders:update (los de cobrar un folio), con yaLlegoSchema y sin plan', async () => {
    const esperado = { perms: ['payments:create', 'orders:update'], plans: [] }
    // 4d-2 y Permisos 4e-1 (hz:1c2e2347:D7): la TPV y el POS aceptan además el PIN de un gerente (`autorizacion`).
    expect((await request(app).post(`${M}/guardados/g1/ya-llego`)).body).toEqual({ ...esperado, schemas: ['yaLlegoConPinSchema'] })
    expect((await request(app).post(`${T}/guardados/g1/ya-llego`)).body).toEqual({ ...esperado, schemas: ['yaLlegoConPinSchema'] })
  })

  it('F12 4b: «Ya llegó» con sólo uno de los dos permisos ⇒ 403 con el que falta; con los dos, 200; la TPV de otra sucursal ⇒ 403', async () => {
    const llego = (base: string, permisos: string) => request(app).post(`${base}/guardados/g1/ya-llego`).set('x-test-permisos', permisos)
    for (const base of [M, T]) {
      const soloCobrar = await llego(base, 'payments:create')
      expect({ base, status: soloCobrar.status, falta: soloCobrar.body.required }).toEqual({ base, status: 403, falta: 'orders:update' })
      const soloMover = await llego(base, 'orders:update,orders:read')
      expect({ base, status: soloMover.status, falta: soloMover.body.required }).toEqual({ base, status: 403, falta: 'payments:create' })
      expect({ base, status: (await llego(base, 'payments:create,orders:update')).status }).toEqual({ base, status: 200 })
    }
    expect((await request(app).post(`${T}/guardados/g1/ya-llego`).set('x-test-token-venue', 'vOtra')).status).toBe(403)
  })

  it('pedir sin caja prendida: cancelar un guardado pide orders:cancel-unpaid en el POS, la TPV y el panel, con su esquema y sin plan', async () => {
    const esperado = { perms: ['orders:cancel-unpaid'], plans: [], schemas: ['cancelarGuardadoSchema'] }
    // Permisos 4e-1 (hz:1c2e2347:D7): el POS, como la TPV, acepta el PIN de un gerente; el panel no.
    expect((await request(app).post(`${M}/guardados/g1/cancel`)).body).toEqual({
      ...esperado,
      schemas: ['cancelarGuardadoConPinSchema'],
      puerta: 'CAJA',
    })
    expect((await request(app).post(`${T}/guardados/g1/cancel`)).body).toEqual({
      ...esperado,
      schemas: ['cancelarGuardadoConPinSchema'],
      puerta: 'CAJA',
    })
    expect((await request(app).post(`${P}/guardados/g1/cancel`)).body).toEqual({ ...esperado, puerta: 'PANEL' })
  })

  it('pedir sin caja prendida: cancelar un guardado sin orders:cancel-unpaid ⇒ 403; con él, 200; la TPV de otra sucursal ⇒ 403', async () => {
    const cancelar = (base: string, permisos: string) => request(app).post(`${base}/guardados/g1/cancel`).set('x-test-permisos', permisos)
    for (const base of [M, T, P]) {
      const sin = await cancelar(base, 'orders:update,orders:read')
      expect({ base, status: sin.status, falta: sin.body.required }).toEqual({ base, status: 403, falta: 'orders:cancel-unpaid' })
      expect({ base, status: (await cancelar(base, 'orders:cancel-unpaid')).status }).toEqual({ base, status: 200 })
    }
    expect((await request(app).post(`${T}/guardados/g1/cancel`).set('x-test-token-venue', 'vOtra')).status).toBe(403)
  })

  it('PUT /settings exige online-orders:manage y el plan', async () => {
    const r = await request(app).put(`${P}/settings`)
    expect(r.body).toEqual({ perms: ['online-orders:manage'], plans: ['ONLINE_ORDERING'], schemas: ['settingsPatchSchema'] })
  })

  it('PUT /menu/availability exige online-orders:manage y el plan', async () => {
    const r = await request(app).put(`${P}/menu/availability`)
    expect(r.body).toEqual({ perms: ['online-orders:manage'], plans: ['ONLINE_ORDERING'], schemas: ['menuAvailabilitySchema'] })
  })

  it('GET /settings exige online-orders:manage sin candado de plan', async () => {
    const r = await request(app).get(`${P}/settings`)
    expect(r.body).toEqual({ perms: ['online-orders:manage'], plans: [], schemas: ['settingsGetSchema'] })
  })

  it('en el panel: bandeja y transiciones con su permiso y su esquema, cancelar con orders:cancel-unpaid; ninguna con plan', async () => {
    const casos: Array<['get' | 'post', string, string, string]> = [
      ['get', 'orders', 'orders:read', 'inboxSchema'],
      ['post', 'orders/ord1/accept', 'orders:update', 'acceptSchema'],
      ['post', 'orders/ord1/reject', 'orders:update', 'rejectSchema'],
      ['post', 'orders/ord1/ready', 'orders:update', 'orderActionSchema'],
      ['post', 'orders/ord1/delivered', 'orders:update', 'orderActionSchema'],
      ['post', 'orders/ord1/entregado-sin-llegada', 'orders:update', 'orderActionSchema'],
      ['post', 'orders/ord1/cancel', 'orders:cancel-unpaid', 'orderActionSchema'],
    ]
    for (const [method, path, perm, schema] of casos) {
      const r = await request(app)[method](`${P}/${path}`)
      expect({ path, ...r.body }).toEqual({ path, perms: [perm], plans: [], schemas: [schema] })
    }
  })

  it('S3 (clientes): el panel lee UN pedido por su cuenta con orders:read y su esquema, sin plan (devolver después de 24 h)', async () => {
    const r = await request(app).get(`${P}/orders/ord1`)
    expect(r.body).toEqual({ perms: ['orders:read'], plans: [], schemas: ['orderActionSchema'] })
  })

  it('«Preparar ya» (hz:a5bfc2b4:D1) es de la caja: el panel no lo lleva', async () => {
    expect((await request(app).post(`${P}/orders/ord1/preparar-ya`)).status).toBe(404)
  })

  it('«Ya se entregó» (hz:be9ff982:D1) es del panel: ni el POS ni la TPV lo llevan', async () => {
    for (const base of [M, '/t/venues/v1/online-orders']) {
      expect((await request(app).post(`${base}/ord1/entregado-sin-llegada`)).status).toBe(404)
    }
  })

  it('no existe «soltar la impresión» (R20)', async () => {
    expect((await request(app).post(`${M}/ord1/print/release`)).status).toBe(404)
  })

  it('1b: el menú en línea del panel (resumen y lista) exige online-orders:manage, SIN candado de plan, cada uno con su esquema', async () => {
    const casos: Array<[string, string]> = [
      ['menu/categories', 'menuCategoriesSchema'],
      ['menu/products', 'menuProductsSchema'],
    ]
    for (const [path, schema] of casos) {
      const r = await request(app).get(`${P}/${path}`)
      expect({ path, ...r.body }).toEqual({ path, perms: ['online-orders:manage'], plans: [], schemas: [schema] })
    }
  })

  it('1b: sin online-orders:manage el menú en línea responde 403 (aunque tenga pausar y ver pedidos); con él, 200', async () => {
    for (const path of ['menu/categories', 'menu/products']) {
      const sin = await request(app).get(`${P}/${path}`).set('x-test-permisos', 'orders:read,online-orders:pause')
      expect({ path, status: sin.status }).toEqual({ path, status: 403 })
      const con = await request(app).get(`${P}/${path}`).set('x-test-permisos', 'online-orders:manage')
      expect({ path, status: con.status }).toEqual({ path, status: 200 })
    }
  })

  it('1b: pausar desde el panel usa EL MISMO manejador de la móvil, con online-orders:pause y pauseSchema, sin candado de plan', async () => {
    const r = await request(app).post(`${P}/pause`)
    expect(r.body).toEqual({ perms: ['online-orders:pause'], plans: [], schemas: ['pauseSchema'] })
    const capa = (dashboardRouter as any).stack.find((l: any) => l.route?.path === '/pause' && l.route.methods.post)
    expect(capa.route.stack[capa.route.stack.length - 1].handle).toBe(mobileCtrl.pause)
  })

  it('T10: devolver a la tarjeta y «Devolver por otro medio» exigen payments:refund; verlas, payments:read; ninguna con plan', async () => {
    const casos: Array<['get' | 'post', string, string, string]> = [
      ['get', 'orders/ord1/card-refunds', 'payments:read', 'cardRefundsListSchema'],
      ['post', 'orders/ord1/card-refund', 'payments:refund', 'cardRefundSchema'],
      ['post', 'orders/ord1/card-refund/cr1/resolve', 'payments:refund', 'cardRefundResolveSchema'],
    ]
    for (const [method, path, perm, schema] of casos) {
      const r = await request(app)[method](`${P}/${path}`)
      expect({ path, ...r.body }).toEqual({ path, perms: [perm], plans: [], schemas: [schema] })
    }
  })

  it('T10: sin payments:refund ⇒ 403 al devolver y al resolver (aunque pueda ver y mover pedidos)', async () => {
    for (const path of ['orders/ord1/card-refund', 'orders/ord1/card-refund/cr1/resolve']) {
      const sin = await request(app).post(`${P}/${path}`).set('x-test-permisos', 'orders:read,orders:update,payments:read')
      expect({ path, status: sin.status }).toEqual({ path, status: 403 })
      const con = await request(app).post(`${P}/${path}`).set('x-test-permisos', 'payments:refund')
      expect({ path, status: con.status }).toEqual({ path, status: 200 })
    }
  })

  it('F2: «Devolver por otro medio» en EFECTIVO exige payments:refund-to-cash (como el POS); por transferencia, payments:refund', async () => {
    const resolver = (method: string, permisos: string) =>
      request(app).post(`${P}/orders/ord1/card-refund/cr1/resolve`).set('x-test-permisos', permisos).send({ method })
    // Un cajero (puede reembolsar, no sacar efectivo del cajón por un cobro de tarjeta) → 403 en efectivo, 200 en transferencia.
    expect((await resolver('CASH', 'payments:refund')).status).toBe(403)
    expect((await resolver('CASH', 'payments:refund')).body).toMatchObject({ required: 'payments:refund-to-cash' })
    expect((await resolver('BANK_TRANSFER', 'payments:refund')).status).toBe(200)
    expect((await resolver('CASH', 'payments:refund-to-cash')).status).toBe(200)
    expect((await resolver('CASH', 'payments:refund-to-cash')).body).toMatchObject({ perms: ['payments:refund-to-cash'] })
  })

  it('1b: pausar desde el panel con SÓLO online-orders:pause ⇒ 200; sin él ⇒ 403', async () => {
    expect((await request(app).post(`${P}/pause`).set('x-test-permisos', 'online-orders:pause')).status).toBe(200)
    expect((await request(app).post(`${P}/pause`).set('x-test-permisos', 'orders:read,orders:update')).status).toBe(403)
  })
})

/**
 * 1b: lo que el panel LEE y lo que exige para encender, con el controlador y los servicios REALES (Prisma simulado). El manejador
 * de errores de abajo replica la forma del global de `app.ts` para un `AppError`: `{ message, code, details }`.
 */
describe('panel: GET y PUT /settings (controlador real)', () => {
  const real = jest.requireActual('@/controllers/dashboard/onlineOrdering.dashboard.controller')
  const panel = express()
  panel.use(express.json())
  panel.get('/venues/:venueId/settings', real.getSettingsHandler)
  panel.put('/venues/:venueId/settings', real.updateSettingsHandler)
  panel.use((err: any, _req: any, res: any, _next: any) =>
    res.status(err.statusCode ?? 500).json({ message: err.message, code: err.code, details: err.details }),
  )

  const NOW = Date.now()
  const fila = (o: Record<string, unknown> = {}) => ({
    id: 'set1',
    venueId: 'v1',
    enabled: true,
    minOrderAmount: new Prisma.Decimal('0'),
    defaultPrepMinutes: 15,
    acceptsPayAtPickup: true,
    manualPause: false,
    pausedUntil: null,
    hours: null,
    lastInboxPollAt: new Date(NOW - 10_000),
    ...o,
  })
  const VENUE = {
    timezone: 'America/Mexico_City',
    name: 'Flautas',
    address: 'Av. Coyoacán 123',
    city: 'CDMX',
    state: 'CDMX',
    zipCode: '04000',
    phone: '5512345678',
    email: null,
  }
  const AVISO = { id: 'pnv1', content: 'Aviso', contentHash: 'h', language: 'es', createdAt: new Date() }

  beforeEach(() => {
    prismaMock.venue.findUnique.mockResolvedValue(VENUE as any)
    prismaMock.privacyNoticeVersion.findFirst.mockResolvedValue(AVISO as any)
    prismaMock.onlineOrder.count.mockResolvedValue(0)
    prismaMock.ecommerceMerchant.findMany.mockResolvedValue([]) // fase 2: settingsView.card lee el comercio Stripe
  })

  it('GET trae el estado de la tienda (mismo cálculo que /info) con sus pausas, y los requisitos; lee los ajustes UNA vez', async () => {
    const hasta = new Date(NOW + 15 * 60_000)
    prismaMock.onlineOrderingSettings.findUnique.mockResolvedValue(fila({ pausedUntil: hasta }) as any)
    prismaMock.privacyNoticeVersion.findFirst.mockResolvedValue(null)

    const r = await request(panel).get('/venues/v1/settings')

    expect(r.status).toBe(200)
    expect(r.body.data.store).toEqual({
      status: 'PAUSED',
      reason: 'MANUAL_PAUSE',
      pausedUntil: hasta.toISOString(),
      manualPause: false,
      autoPausedAt: null,
    })
    expect(r.body.data.requirements).toEqual({ address: true, phone: true, privacyNotice: false })
    // Lo de antes sigue (campos aditivos).
    expect(r.body.data).toMatchObject({ enabled: true, minOrderAmount: 0, lastInboxPollAt: new Date(NOW - 10_000).toISOString() })
    expect(prismaMock.onlineOrderingSettings.findUnique).toHaveBeenCalledTimes(1)
  })

  it('D661 · D2: GET trae el bloque nuevo cardNadie (¿la tarjeta de «No, entran solos» se ofrece ahora?); lo demás no cambia', async () => {
    const rapido = new Date(NOW - 15_000)
    const fuerte = {
      id: 'em1',
      chargesEnabled: true,
      providerCredentials: { connectAccountId: 'acct_1' },
      provider: { code: 'STRIPE_CONNECT' },
    }
    prismaMock.ecommerceMerchant.findMany.mockResolvedValue([fuerte] as any)
    prismaMock.onlineOrderingSettings.findUnique.mockResolvedValue(
      fila({ requiresAcceptance: false, cardOnlineNadie: true, lastCardAlertPollAt: rapido, cardAlertFastPollAt: rapido }) as any,
    )
    const r = await request(panel).get('/venues/v1/settings')
    expect(r.status).toBe(200)
    expect(r.body.data.cardNadie).toEqual({
      enabled: true,
      lastAlertAt: rapido.toISOString(),
      fastAlertAt: rapido.toISOString(),
      offeredNow: true,
    })
    // Sin campos sueltos nuevos: las horas de la caja viven sólo en el bloque.
    expect(r.body.data).not.toHaveProperty('lastCardAlertPollAt')
    expect(r.body.data).not.toHaveProperty('cardAlertFastPollAt')
    expect(r.body.data).toMatchObject({ enabled: true, requiresAcceptance: false, cardOnlineNadie: true })

    // La caja dejó de avisar a tiempo: prendida, pero ya no se ofrece.
    prismaMock.onlineOrderingSettings.findUnique.mockResolvedValue(
      fila({ requiresAcceptance: false, cardOnlineNadie: true, lastCardAlertPollAt: rapido, cardAlertFastPollAt: null }) as any,
    )
    expect((await request(panel).get('/venues/v1/settings')).body.data.cardNadie).toMatchObject({ enabled: true, offeredNow: false })
  })

  it('GET de una tienda abierta: OPEN sin motivo, sin pausa', async () => {
    prismaMock.onlineOrderingSettings.findUnique.mockResolvedValue(fila() as any)
    const r = await request(panel).get('/venues/v1/settings')
    expect(r.body.data.store).toEqual({ status: 'OPEN', reason: null, pausedUntil: null, manualPause: false, autoPausedAt: null })
    expect(r.body.data.requirements).toEqual({ address: true, phone: true, privacyNotice: true })
  })

  it('PUT {enabled:true} a una tienda APAGADA sin teléfono: 400 STORE_REQUIREMENTS_MISSING con missing:[phone], y no guarda nada', async () => {
    prismaMock.venue.findUnique.mockResolvedValue({ ...VENUE, phone: null } as any)
    prismaMock.onlineOrderingSettings.findUnique.mockResolvedValue(fila({ enabled: false }) as any)
    const r = await request(panel).put('/venues/v1/settings').send({ enabled: true })
    expect(r.status).toBe(400)
    expect(r.body).toEqual({
      message: 'Para encender la tienda falta el teléfono del negocio.',
      code: 'STORE_REQUIREMENTS_MISSING',
      details: { missing: ['phone'] },
    })
    expect(prismaMock.onlineOrderingSettings.upsert).not.toHaveBeenCalled()
  })

  it('ronda 1: PUT {enabled:true, minOrderAmount:60} a una tienda YA encendida, aunque falte un requisito: 200', async () => {
    prismaMock.venue.findUnique.mockResolvedValue({ ...VENUE, phone: null } as any)
    prismaMock.onlineOrderingSettings.findUnique.mockResolvedValue(fila() as any)
    prismaMock.onlineOrderingSettings.upsert.mockResolvedValue(fila({ minOrderAmount: new Prisma.Decimal('60') }) as any)
    const r = await request(panel).put('/venues/v1/settings').send({ enabled: true, minOrderAmount: 60 })
    expect(r.status).toBe(200)
    expect(r.body.data.minOrderAmount).toBe(60)
  })

  it('PUT {enabled:true} con todo: 200', async () => {
    prismaMock.onlineOrderingSettings.findUnique.mockResolvedValue(fila({ enabled: false }) as any)
    prismaMock.onlineOrderingSettings.upsert.mockResolvedValue(fila() as any)
    const r = await request(panel).put('/venues/v1/settings').send({ enabled: true })
    expect(r.status).toBe(200)
    expect(r.body.data.enabled).toBe(true)
  })

  /**
   * S1 (ronda final, C1 de Opus = P1 de Codex): el panel mete la respuesta del PUT en la caché del GET; si el PUT no trae `store` ni
   * `requirements`, la pestaña truena al leer `store.status`. Los dos responden la MISMA vista.
   */
  it('S1: PUT responde la misma vista que GET (ajustes + store + requirements + lastInboxPollAt en ISO)', async () => {
    prismaMock.onlineOrderingSettings.findUnique.mockResolvedValue(fila() as any)
    prismaMock.onlineOrderingSettings.upsert.mockResolvedValue(fila({ minOrderAmount: new Prisma.Decimal('60') }) as any)

    const put = await request(panel).put('/venues/v1/settings').send({ minOrderAmount: 60 })
    const get = await request(panel).get('/venues/v1/settings')

    expect(put.status).toBe(200)
    expect(put.body.data.store).toEqual({ status: 'OPEN', reason: null, pausedUntil: null, manualPause: false, autoPausedAt: null })
    expect(put.body.data.requirements).toEqual({ address: true, phone: true, privacyNotice: true })
    expect(put.body.data.lastInboxPollAt).toBe(new Date(NOW - 10_000).toISOString())
    expect(put.body.data.minOrderAmount).toBe(60)
    // Misma forma: ni un campo de más ni de menos entre los dos.
    expect(Object.keys(put.body.data).sort()).toEqual(Object.keys(get.body.data).sort())
  })

  it('S1: el `store` del PUT es el de DESPUÉS de guardar (pausa del gerente ⇒ PAUSED), sin leer los ajustes otra vez', async () => {
    prismaMock.onlineOrderingSettings.findUnique.mockResolvedValue(fila() as any)
    prismaMock.onlineOrderingSettings.upsert.mockResolvedValue(fila({ manualPause: true }) as any)
    const r = await request(panel).put('/venues/v1/settings').send({ manualPause: true })
    expect(r.body.data.store).toEqual({
      status: 'PAUSED',
      reason: 'MANUAL_PAUSE',
      pausedUntil: null,
      manualPause: true,
      autoPausedAt: null,
    })
    // Una lectura bajo el candado de `updateSettings`; la vista usa lo que acaba de escribir. D661 (D2): aparte, sólo los latidos de
    // la caja que avisa (dos columnas, para `cardNadie`): los ajustes no se vuelven a leer.
    const lecturas = (prismaMock.onlineOrderingSettings.findUnique.mock.calls as any[]).map(([a]) => a.select ?? 'COMPLETA')
    expect(lecturas).toEqual(['COMPLETA', { lastCardAlertPollAt: true, cardAlertFastPollAt: true }])
  })

  it('S1: un PUT sin fila de ajustes previa (primer guardado) también responde la vista completa', async () => {
    prismaMock.onlineOrderingSettings.findUnique.mockResolvedValue(null)
    prismaMock.reservationSettings.findUnique.mockResolvedValue(null)
    prismaMock.onlineOrderingSettings.upsert.mockResolvedValue(fila({ enabled: false, lastInboxPollAt: null }) as any)
    const r = await request(panel).put('/venues/v1/settings').send({ minOrderAmount: 10 })
    expect(r.status).toBe(200)
    expect(r.body.data).toMatchObject({ store: { status: 'DISABLED', reason: 'NOT_ENABLED' }, lastInboxPollAt: null })
    expect(r.body.data.requirements).toEqual({ address: true, phone: true, privacyNotice: true })
  })

  it('PUT {minOrderAmount: 50} y PUT {enabled:false} sin requisitos: 200', async () => {
    prismaMock.venue.findUnique.mockResolvedValue({ ...VENUE, address: null, city: null, state: null, zipCode: null, phone: null } as any)
    prismaMock.privacyNoticeVersion.findFirst.mockResolvedValue(null)
    prismaMock.onlineOrderingSettings.findUnique.mockResolvedValue(fila() as any)
    prismaMock.onlineOrderingSettings.upsert.mockResolvedValue(fila() as any)
    expect((await request(panel).put('/venues/v1/settings').send({ minOrderAmount: 50 })).status).toBe(200)
    expect((await request(panel).put('/venues/v1/settings').send({ enabled: false })).status).toBe(200)
  })
})

/** 1b: el menú en línea y la pausa del panel con la validación, el controlador y los servicios REALES (Prisma simulado). */
describe('panel: menú en línea y pausa (validación y controladores reales)', () => {
  const real = jest.requireActual('@/controllers/dashboard/onlineOrdering.dashboard.controller')
  const movil = jest.requireActual('@/controllers/mobile/onlineOrders.mobile.controller')
  const { validateRequest } = jest.requireActual('@/middlewares/validation')
  const schemas = jest.requireActual('@/schemas/online-ordering.schema')
  const panel = express()
  panel.use(express.json())
  panel.get('/venues/:venueId/menu/categories', validateRequest(schemas.menuCategoriesSchema), real.getMenuCategoriesHandler)
  panel.get('/venues/:venueId/menu/products', validateRequest(schemas.menuProductsSchema), real.listMenuProductsHandler)
  panel.post('/venues/:venueId/pause', validateRequest(schemas.pauseSchema), movil.pause)
  panel.use((err: any, _req: any, res: any, _next: any) =>
    res.status(err.statusCode ?? 500).json({ message: err.message, code: err.code, details: err.details }),
  )

  it('GET /menu/categories: { success, data: { categories, totals, truncated } }', async () => {
    prismaMock.menuCategory.findMany.mockResolvedValue([{ id: 'c1', name: 'Tacos', active: true }] as any)
    prismaMock.product.groupBy.mockResolvedValue([{ categoryId: 'c1', _count: { _all: 2 } }] as any)
    prismaMock.product.count.mockResolvedValue(2)
    const r = await request(panel).get('/venues/v1/menu/categories')
    expect(r.status).toBe(200)
    expect(r.body).toEqual({
      success: true,
      data: {
        categories: [{ id: 'c1', name: 'Tacos', active: true, total: 2, online: 2, onlineWithoutPhoto: 2 }],
        totals: { total: 2, online: 2, onlineWithoutPhoto: 2 },
        truncated: false,
      },
    })
  })

  it('GET /menu/products: el query validado llega al servicio (limit como número) y responde { items, nextCursor, total }', async () => {
    prismaMock.product.findMany.mockResolvedValue([
      {
        id: 'p1',
        name: 'Flautas',
        price: new Prisma.Decimal('45.50'),
        imageUrl: null,
        active: true,
        availableOnline: true,
        categoryId: 'c1',
      },
    ] as any)
    prismaMock.product.count.mockResolvedValue(1)
    const r = await request(panel).get('/venues/v1/menu/products?categoryId=c1&search=%20flau%20&limit=20&cursor=p0')
    expect(r.status).toBe(200)
    expect(r.body).toEqual({
      success: true,
      data: {
        items: [{ id: 'p1', name: 'Flautas', price: 45.5, imageUrl: null, active: true, availableOnline: true, categoryId: 'c1' }],
        nextCursor: null,
        total: 1,
      },
    })
    const a = prismaMock.product.findMany.mock.calls[0][0] as any
    expect(a.take).toBe(21)
    expect(a.cursor).toEqual({ id: 'p0' })
    expect(a.where).toMatchObject({ venueId: 'v1', categoryId: 'c1', name: { contains: 'flau', mode: 'insensitive' } })
  })

  it('GET /menu/products con un cursor inválido ⇒ 400 y no lee nada', async () => {
    const r = await request(panel).get('/venues/v1/menu/products?cursor=p%201')
    expect(r.status).toBe(400)
    expect(r.body.message).toContain('Cursor inválido')
    expect(prismaMock.product.findMany).not.toHaveBeenCalled()
  })

  it('POST /pause: la misma respuesta de la móvil, y el mismo 400 ONLINE_ORDERING_NOT_CONFIGURED sin ajustes', async () => {
    prismaMock.onlineOrderingSettings.updateMany.mockResolvedValue({ count: 0 })
    const sinAjustes = await request(panel).post('/venues/v1/pause').send({ minutes: 30 })
    expect(sinAjustes.status).toBe(400)
    expect(sinAjustes.body.code).toBe('ONLINE_ORDERING_NOT_CONFIGURED')

    // «Reanudar» es UNA instrucción SQL sobre la fila (Codex p2v5-r4 #4): la encontró.
    ;(prismaMock.$executeRaw as jest.Mock).mockResolvedValue(1)
    prismaMock.onlineOrderingSettings.findUnique.mockResolvedValue({ manualPause: false } as any)
    const ok = await request(panel).post('/venues/v1/pause').send({ minutes: null })
    expect(ok.status).toBe(200)
    expect(ok.body).toEqual({ success: true, data: { pausedUntil: null, manualPause: false } })
  })
})
