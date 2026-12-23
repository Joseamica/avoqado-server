/**
 * «Cobrar sin red» S9 (decisión del founder, 20-oct, «A»): regalar un producto (`items[].isCortesia === true`) al CREAR la orden
 * exige `orders:comp` — el mismo permiso que ya pide la cortesía de Mesas (el reducer de la cola, `requiredPermissionsForIntent`) y
 * la ruta `/tpv/.../comp`. De fábrica la traen MANAGER, ADMIN y OWNER. Desde 4d el nombre viejo `tpv-orders:comp` ya no la concede: sólo
 * se le manda a las terminales instaladas cuando el puesto trae `orders:comp`.
 *
 * Aplica a las tres puertas en línea que honran `isCortesia` (`order.tpv.service.ts` / `order.mobile.service.ts`):
 *   · POST /mobile/venues/:venueId/orders                  (la que usa la cola de la terminal)
 *   · POST /tpv/venues/:venueId/orders/with-items           (el Cobrar de la terminal en línea)
 *   · POST /mobile/venues/:venueId/orders/:orderId/items    (agregar una ronda a una orden abierta: sin esto, la cortesía se
 *     regalaba en un segundo paso — crear la orden sin cortesía y luego agregar el renglón regalado)
 * Sin ninguna línea de cortesía, cada ruta se porta EXACTAMENTE como antes. El PATCH de `/tpv/.../orders/:orderId/items` ya estaba
 * cerrado porque su esquema Zod quita el campo: se fija con una prueba para que nadie lo destape sin poner este candado.
 *
 * Monta los routers REALES (`mobile.routes.ts` y `tpv.routes.ts`) con su `checkPermission`, su validación Zod y el aviso al gerente
 * reales: el rol de cada prueba lo resuelve el `checkPermission` de verdad sobre los roles de fábrica de `permissions.ts`. Sólo la
 * autenticación (contexto por cabecera), prisma, el logger, la bitácora y los servicios que crean la orden van simulados.
 * Harness de `tpv.recordPayment.cobroNuevo.routes.test.ts`.
 */
import 'express-async-errors'
import express from 'express'
import request from 'supertest'

interface FilaDeOverride {
  token: string
  venueId: string
  permission: string
  authorizedById: string
  expiresAt: Date
  consumedAt: Date | null
  consumedRoute: string | null
  /** D6: la llave de la operación (PIN atado: `descuento-cuenta:<etiqueta>`). */
  operationKey?: string | null
  /** D6: quién pidió el PIN. */
  requestedById?: string | null
}

const mockState: {
  role: string
  permissionSet: { permissions: string[] } | null
  bitacora: any[]
  /** `VenueSettings.managerPinOverrideEnabled`: el PIN de gerente nace APAGADO. */
  pinEnabled: boolean
  /** La tabla `PermissionOverride` (fichas del PIN de gerente), con el reclamo de un solo uso del servicio REAL. */
  overrides: FilaDeOverride[]
  /** La tabla `Discount` (catálogo de descuentos): el candado busca si alguno de los que trae la venta es tipo COMP. */
  descuentos: Array<{ id: string; venueId: string; type: string }>
  /** D6: las llaves (`externalId`) de ventas que ya existen. */
  ventas: string[]
  /** D6: descuentos del catálogo con «Requiere aprobación». */
  conAprobacion: string[]
  /** D6 · B: lo que el escritor (simulado) de verdad creó, en orden: el intento que juzgó «falta permiso» se revirtió y no cuenta. */
  creadas: any[]
} = {
  role: 'CASHIER',
  permissionSet: null,
  bitacora: [],
  pinEnabled: false,
  overrides: [],
  descuentos: [],
  ventas: [],
  conAprobacion: [],
  creadas: [],
}

/**
 * D6 · B: el contrato del escritor visto desde la ruta (el juez de verdad se prueba en `descuentoConAprobacion.service.test.ts`): un
 * descuento de cuenta en línea sin el permiso de la sesión, sin el gerente de un PIN por encabezado y sin PIN en el cuerpo es
 * `DescuentoDeCuentaSinPermisoError`; la cola nunca se rechaza. Si escribe, la venta queda en `mockState.creadas`.
 */
function mockEscritorDeLaVenta(input: any, respuesta: unknown) {
  const deCuenta = (input.discount ?? 0) > 0 || !!input.orderDiscountId
  if (
    deCuenta &&
    input.descuentoConPermisoPropio !== true &&
    !input.descuentoDeCuentaAutorizadoPor &&
    input.isOfflineReplay !== true &&
    !input.autorizacionDelDescuento
  ) {
    const { DescuentoDeCuentaSinPermisoError } = require('@/errors/AppError')
    throw new DescuentoDeCuentaSinPermisoError()
  }
  mockState.creadas.push(input)
  return respuesta
}

jest.mock('@/middlewares/authenticateToken.middleware', () => ({
  authenticateTokenMiddleware: (req: any, _res: any, next: any) => {
    const ctx = req.headers['x-test-auth-context']
    if (ctx) req.authContext = JSON.parse(ctx as string)
    next()
  },
}))

jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    staff: { findUnique: async () => ({ active: true }) },
    // El rol VIGENTE en el negocio: el que `checkPermission` resuelve. Cambia por prueba (`mockState.role`).
    staffVenue: {
      findFirst: async () => null,
      findUnique: async () => ({
        role: mockState.role,
        active: true,
        permissionSetId: mockState.permissionSet ? 'ps-1' : null,
        permissionSet: mockState.permissionSet,
        staff: { active: true },
      }),
      findMany: async () => [],
    },
    venueRolePermission: { findUnique: async () => null },
    // Una sola búsqueda acotada (ids de la venta + negocio + tipo COMP).
    discount: {
      findFirst: jest.fn(async ({ where }: any) => {
        const ids: string[] = typeof where.id === 'string' ? [where.id] : (where.id?.in ?? [])
        // D4: la pregunta del candado de aprobación (`checkAprobacionDelDescuento`, ids dentro de su `OR`).
        if (where.requiresApproval === true) {
          const pedidos: string[] = (where.OR ?? []).flatMap((o: any) => o.id?.in ?? [])
          const id = pedidos.find(x => mockState.conAprobacion.includes(x))
          return id ? { id } : null
        }
        // D6: la ficha del descuento de la cuenta (tipo y aprobación), sin filtrar por tipo.
        if (where.type === undefined) {
          const d = mockState.descuentos.find(x => ids.includes(x.id) && x.venueId === where.venueId)
          return d ? { type: d.type, requiresApproval: mockState.conAprobacion.includes(d.id) } : null
        }
        return mockState.descuentos.find(d => ids.includes(d.id) && d.venueId === where.venueId && d.type === where.type) ?? null
      }),
    },
    venue: { findUnique: async () => ({ organizationId: 'org-1', slug: 'negocio' }) },
    // D6: ¿ya existe la venta con esta llave? (reintento tras una respuesta perdida).
    order: {
      findUnique: async ({ where }: any) => (mockState.ventas.includes(where.venueId_externalId?.externalId) ? { id: 'ya' } : null),
    },
    staffOrganization: { findUnique: async () => null, findFirst: async () => null },
    activityLog: { findFirst: async () => null },
    // `checkTableOwnership` (sin `enforceTableOwnership`: no-op) y `isManagerPinOverrideEnabled` leen esto.
    venueSettings: { findUnique: async () => ({ managerPinOverrideEnabled: mockState.pinEnabled }) },
    // El reclamo atómico de `consumePermissionOverride` (servicio REAL): sólo una ficha viva, del mismo venue y permiso, una vez.
    permissionOverride: {
      updateMany: async ({ where, data }: any) => {
        // D6: el reclamo de la venta sólo filtra por token y `consumedAt: null`; los demás campos, si vienen.
        const filas = mockState.overrides.filter(
          f =>
            f.token === where.token &&
            (where.venueId === undefined || f.venueId === where.venueId) &&
            (where.permission === undefined || f.permission === where.permission) &&
            (where.operationKey === undefined || (f.operationKey ?? null) === where.operationKey) &&
            f.consumedAt === null &&
            (where.expiresAt === undefined || f.expiresAt > where.expiresAt.gt),
        )
        for (const f of filas) Object.assign(f, data)
        return { count: filas.length }
      },
      findUnique: async ({ where }: any) => mockState.overrides.find(f => f.token === where.token) ?? null,
      // La lectura SIN gastar de un PIN atado: D2 por prefijo (`descuento-cliente:…:<tope>`), D6 por la llave exacta.
      findFirst: async ({ where }: any) =>
        mockState.overrides.find(
          f =>
            f.token === where.token &&
            f.venueId === where.venueId &&
            f.permission === where.permission &&
            typeof f.operationKey === 'string' &&
            (typeof where.operationKey === 'string'
              ? f.operationKey === where.operationKey
              : f.operationKey.startsWith(where.operationKey.startsWith)) &&
            f.expiresAt > where.expiresAt.gt,
        ) ?? null,
    },
  },
}))

jest.mock('@/config/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}))

jest.mock('@/services/dashboard/activity-log.service', () => ({
  ...jest.requireActual('@/services/dashboard/activity-log.service'),
  logAction: jest.fn(async (entrada: any) => {
    mockState.bitacora.push(entrada)
  }),
}))

// El plan TABLE_SERVICE (PRO) de la ruta de agregar rondas lo decide otro middleware con sus propias consultas: aquí pasa de largo.
jest.mock('@/middlewares/checkFeatureAccess.middleware', () => ({
  ...jest.requireActual('@/middlewares/checkFeatureAccess.middleware'),
  checkFeatureAccess: () => (_req: any, _res: any, next: any) => next(),
}))

jest.mock('@/services/mobile/service-charge.mobile.service', () => ({
  ...jest.requireActual('@/services/mobile/service-charge.mobile.service'),
  syncAutomaticServiceCharges: jest.fn().mockResolvedValue(undefined),
}))

jest.mock('@/services/mobile/order.mobile.service', () => ({
  ...jest.requireActual('@/services/mobile/order.mobile.service'),
  createOrderWithItems: jest.fn(async (_venueId: string, input: any) => mockEscritorDeLaVenta(input, { id: 'orden-mobile' })),
  // El cobro con saldo de una venta nueva: `replay` evita la bitácora de tarjetas (no es lo que se prueba aquí).
  payGiftCardOnNewOrder: jest.fn(async (_venueId: string, input: any) =>
    mockEscritorDeLaVenta(input, { orderId: 'orden-con-saldo', paymentId: 'pago-1', replay: true }),
  ),
}))

jest.mock('@/services/tpv/order.tpv.service', () => ({
  ...jest.requireActual('@/services/tpv/order.tpv.service'),
  createOrderWithItems: jest.fn().mockResolvedValue({ id: 'orden-tpv' }),
  addItemsToOrder: jest.fn().mockResolvedValue({ id: 'orden-tpv', tableName: null }),
}))

import tpvRouter from '@/routes/tpv.routes'
import mobileRouter from '@/routes/mobile.routes'
import { createOrderWithItems as crearOrdenMobile, payGiftCardOnNewOrder as pagarConSaldo } from '@/services/mobile/order.mobile.service'
import { addItemsToOrder as agregarRonda, createOrderWithItems as crearOrdenTpv } from '@/services/tpv/order.tpv.service'

// CUIDs: los params y el cuerpo de `/tpv/with-items` los validan con `.cuid()`.
const VENUE_ID = 'cmn3acoxt000mn227k1vdgj95'
const PRODUCT_ID = 'cmn3a6xr8000kn227eg8zeh41'
const STAFF_ID = 'cmn3a6xr8000kn227eg8zeh42'
const ORDER_ID = 'cmn3a6xr8000kn227eg8zeh43'

const app = express()
app.use(express.json())
app.use('/tpv', tpvRouter)
app.use('/mobile', mobileRouter)

const cabecera = (extra: Record<string, unknown> = {}) => ({
  'x-test-auth-context': JSON.stringify({ userId: STAFF_ID, venueId: VENUE_ID, orgId: 'org-1', role: 'CASHIER', ...extra }),
})

const cortesia = { productId: PRODUCT_ID, quantity: 1, isCortesia: true, cortesiaReason: 'Postre por el retraso' }
const normal = { productId: PRODUCT_ID, quantity: 1 }

/** `/mobile` manda centavos y no tiene esquema Zod: el controlador valida a mano. */
const ventaMobile = (items: unknown[], extra: Record<string, unknown> = {}) => ({ items, ...extra })
/** `/tpv/with-items` manda pesos y pasa por `createOrderWithItemsSchema`. */
const ventaTpv = (items: unknown[], extra: Record<string, unknown> = {}) => ({
  items,
  staffId: STAFF_ID,
  taxAmount: 0,
  tip: 0,
  subtotal: 0,
  total: 0,
  ...extra,
})

const postMobile = (body: unknown, headers = cabecera()) =>
  request(app)
    .post(`/mobile/venues/${VENUE_ID}/orders`)
    .set(headers)
    .send(body as object)
const postTpv = (body: unknown, headers = cabecera()) =>
  request(app)
    .post(`/tpv/venues/${VENUE_ID}/orders/with-items`)
    .set(headers)
    .send(body as object)

/** Agregar una ronda a una orden abierta (`/mobile`: items crudos + versión para concurrencia optimista). */
const rondaMobile = (items: unknown[]) => ({ items, version: 1 })
const postRonda = (body: unknown, headers: Record<string, string> = cabecera()) =>
  request(app)
    .post(`/mobile/venues/${VENUE_ID}/orders/${ORDER_ID}/items`)
    .set(headers)
    .send(body as object)

/** Una ficha del PIN de gerente, vigente 60 s y para un permiso. El PIN sólo la emite si el negocio lo encendió. */
const fichaDeGerente = (token: string, permission = 'orders:comp'): FilaDeOverride => ({
  token,
  venueId: VENUE_ID,
  permission,
  authorizedById: 'staffvenue-gerente',
  expiresAt: new Date(Date.now() + 60_000),
  consumedAt: null,
  consumedRoute: null,
})
const conPin = (token: string) => ({ ...cabecera(), 'x-permission-override': token })

/** El aviso al gerente corre DESPUÉS de responder (`res.on('finish')`): se espera a que alcance la bitácora. */
async function esperarBitacora(accion: string): Promise<any | undefined> {
  for (let i = 0; i < 50; i++) {
    const fila = mockState.bitacora.find(f => f.action === accion)
    if (fila) return fila
    await new Promise(r => setTimeout(r, 5))
  }
  return undefined
}

beforeEach(() => {
  jest.clearAllMocks()
  mockState.role = 'CASHIER'
  mockState.permissionSet = null
  mockState.bitacora = []
  mockState.pinEnabled = false
  mockState.overrides = []
  mockState.descuentos = []
  mockState.ventas = []
  mockState.conAprobacion = []
  mockState.creadas = []
})

describe('POST /mobile/venues/:venueId/orders — la cortesía pide orders:comp', () => {
  it.each(['CASHIER', 'WAITER'])('%s de fábrica (orders:create sin orders:comp) con una cortesía ⇒ 403 y no se crea nada', async rol => {
    mockState.role = rol
    const res = await postMobile(ventaMobile([normal, cortesia]))

    expect(res.status).toBe(403)
    expect(res.body.required).toBe('orders:comp')
    expect(crearOrdenMobile).not.toHaveBeenCalled()
  })

  it.each(['MANAGER', 'ADMIN', 'OWNER'])('%s con una cortesía ⇒ 201 y la línea llega al servicio', async rol => {
    mockState.role = rol
    const res = await postMobile(ventaMobile([normal, cortesia]))

    expect(res.status).toBe(201)
    expect(crearOrdenMobile).toHaveBeenCalledTimes(1)
    expect((crearOrdenMobile as jest.Mock).mock.calls[0][1].items[1].isCortesia).toBe(true)
  })

  it('sin cortesía, igual que hoy: CASHIER ⇒ 201', async () => {
    const res = await postMobile(ventaMobile([normal]))

    expect(res.status).toBe(201)
    expect(crearOrdenMobile).toHaveBeenCalledTimes(1)
  })

  it('`isCortesia: false` no pide el permiso: CASHIER ⇒ 201', async () => {
    const res = await postMobile(ventaMobile([{ ...normal, isCortesia: false }]))

    expect(res.status).toBe(201)
    expect(crearOrdenMobile).toHaveBeenCalledTimes(1)
  })

  it('quien tiene `orders:comp` pasa; con sólo el nombre viejo `tpv-orders:comp` ya no (4d, Codex código r1 #2)', async () => {
    mockState.role = 'CASHIER'
    mockState.permissionSet = { permissions: ['orders:create', 'orders:comp'] }
    expect((await postMobile(ventaMobile([cortesia]))).status).toBe(201)

    mockState.permissionSet = { permissions: ['orders:create', 'tpv-orders:comp'] }
    expect((await postMobile(ventaMobile([cortesia]))).status).toBe(403)
  })

  it('quien tiene `orders:create` y NO `tpv-orders:comp` (lista propia) no regala: ⇒ 403', async () => {
    mockState.permissionSet = { permissions: ['orders:create'] }
    const res = await postMobile(ventaMobile([cortesia]))

    expect(res.status).toBe(403)
    expect(crearOrdenMobile).not.toHaveBeenCalled()
  })

  it('el candado va DESPUÉS de orders:create: quien ni siquiera puede crear recibe el 403 de orders:create', async () => {
    mockState.role = 'KITCHEN'
    const res = await postMobile(ventaMobile([cortesia]))

    expect(res.status).toBe(403)
    expect(res.body.required).toBe('orders:create')
  })

  it('🔴 va DESPUÉS del aviso al gerente (S7): el 403 de una venta de la cola con cortesía también avisa', async () => {
    const res = await postMobile(
      ventaMobile([cortesia], { isOfflineReplay: true, externalId: 'venta-cortesia-1', amount: 5000 }),
      cabecera({ terminalSerialNumber: 'PAX-123' }),
    )

    expect(res.status).toBe(403)
    expect(crearOrdenMobile).not.toHaveBeenCalled()
    // Un 403 la terminal lo reintenta: el aviso dice qué revisar (el permiso), no «regístrala a mano» (Codex servidor r1 #4).
    const fila = await esperarBitacora('VENTA_SIN_RED_REINTENTANDO')
    expect(fila).toBeDefined()
    expect(fila.entityId).toBe('venta-cortesia-1')
    expect(fila.data.motivo).toContain('403')
  })

  it('un cuerpo sin items o con items que no son arreglo no truena el candado: el controlador responde 400', async () => {
    expect((await postMobile({})).status).toBe(400)
    expect((await postMobile({ items: 'no-soy-arreglo' })).status).toBe(400)
    // Un `isCortesia` que no es el booleano `true` no activa el candado (no es cortesía): el controlador lo rechaza con 400.
    expect((await postMobile(ventaMobile([{ ...normal, isCortesia: 'true' }]))).status).toBe(400)
    expect(crearOrdenMobile).not.toHaveBeenCalled()
  })
})

describe('POST /tpv/venues/:venueId/orders/with-items — la cortesía pide orders:comp', () => {
  it.each(['CASHIER', 'WAITER'])('%s de fábrica con una cortesía ⇒ 403 y no se crea nada', async rol => {
    mockState.role = rol
    const res = await postTpv(ventaTpv([normal, cortesia]))

    expect(res.status).toBe(403)
    expect(res.body.required).toBe('orders:comp')
    expect(crearOrdenTpv).not.toHaveBeenCalled()
  })

  it.each(['MANAGER', 'ADMIN', 'OWNER'])('%s con una cortesía ⇒ 201 y la línea llega al servicio', async rol => {
    mockState.role = rol
    const res = await postTpv(ventaTpv([normal, cortesia]))

    expect(res.status).toBe(201)
    expect(crearOrdenTpv).toHaveBeenCalledTimes(1)
    expect((crearOrdenTpv as jest.Mock).mock.calls[0][1].items[1].isCortesia).toBe(true)
  })

  it('sin cortesía, igual que hoy: CASHIER ⇒ 201 (el `isCortesia` se rellena con false)', async () => {
    const res = await postTpv(ventaTpv([normal]))

    expect(res.status).toBe(201)
    expect((crearOrdenTpv as jest.Mock).mock.calls[0][1].items[0].isCortesia).toBe(false)
  })

  it('`isCortesia: false` no pide el permiso: CASHIER ⇒ 201', async () => {
    const res = await postTpv(ventaTpv([{ ...normal, isCortesia: false }]))

    expect(res.status).toBe(201)
  })

  it('quien tiene `orders:comp` pasa; con sólo el nombre viejo `tpv-orders:comp` ya no (4d, Codex código r1 #2)', async () => {
    mockState.permissionSet = { permissions: ['orders:create', 'orders:comp'] }
    expect((await postTpv(ventaTpv([cortesia]))).status).toBe(201)

    mockState.permissionSet = { permissions: ['orders:create', 'tpv-orders:comp'] }
    expect((await postTpv(ventaTpv([cortesia]))).status).toBe(403)
  })

  it('🔴 el candado va DESPUÉS de la validación: un cuerpo mal armado con cortesía sigue siendo 400 del validador, no 403', async () => {
    // Sin la razón de cortesía, o sin staffId: el esquema lo rechaza antes de que el permiso opine.
    const sinRazon = await postTpv(ventaTpv([{ productId: PRODUCT_ID, quantity: 1, isCortesia: true }]))
    const sinStaff = await postTpv({ ...ventaTpv([cortesia]), staffId: undefined })

    expect(sinRazon.status).toBe(400)
    expect(sinStaff.status).toBe(400)
    expect(crearOrdenTpv).not.toHaveBeenCalled()
  })

  it('el candado va DESPUÉS de orders:create: quien ni siquiera puede crear recibe el 403 de orders:create', async () => {
    mockState.role = 'KITCHEN'
    const res = await postTpv(ventaTpv([cortesia]))

    expect(res.status).toBe(403)
    expect(res.body.required).toBe('orders:create')
  })
})

describe('POST /mobile/venues/:venueId/orders/:orderId/items — agregar una ronda con cortesía pide orders:comp', () => {
  it.each(['CASHIER', 'WAITER'])('%s de fábrica agrega un renglón con isCortesia ⇒ 403 y no se agrega nada', async rol => {
    mockState.role = rol
    const res = await postRonda(rondaMobile([normal, cortesia]))

    expect(res.status).toBe(403)
    expect(res.body.required).toBe('orders:comp')
    expect(agregarRonda).not.toHaveBeenCalled()
  })

  it.each(['MANAGER', 'ADMIN', 'OWNER'])('%s agrega una cortesía ⇒ 200 y la línea llega al servicio', async rol => {
    mockState.role = rol
    const res = await postRonda(rondaMobile([normal, cortesia]))

    expect(res.status).toBe(200)
    expect(agregarRonda).toHaveBeenCalledTimes(1)
    expect((agregarRonda as jest.Mock).mock.calls[0][2][1].isCortesia).toBe(true)
  })

  it('sin cortesía, igual que hoy: CASHIER ⇒ 200', async () => {
    const res = await postRonda(rondaMobile([normal]))

    expect(res.status).toBe(200)
    expect(agregarRonda).toHaveBeenCalledTimes(1)
  })

  it('`isCortesia: false` no pide el permiso: CASHIER ⇒ 200', async () => {
    const res = await postRonda(rondaMobile([{ ...normal, isCortesia: false }]))

    expect(res.status).toBe(200)
  })

  it('quien tiene `orders:comp` pasa; con lista propia sin él, no (el nombre viejo solo tampoco, 4d)', async () => {
    mockState.permissionSet = { permissions: ['orders:create', 'orders:comp'] }
    expect((await postRonda(rondaMobile([cortesia]))).status).toBe(200)

    mockState.permissionSet = { permissions: ['orders:create', 'tpv-orders:comp'] }
    expect((await postRonda(rondaMobile([cortesia]))).status).toBe(403)

    mockState.permissionSet = { permissions: ['orders:create'] }
    expect((await postRonda(rondaMobile([cortesia]))).status).toBe(403)
  })

  it('el candado va DESPUÉS de orders:create: quien ni siquiera puede crear recibe el 403 de orders:create', async () => {
    mockState.role = 'KITCHEN'
    const res = await postRonda(rondaMobile([cortesia]))

    expect(res.status).toBe(403)
    expect(res.body.required).toBe('orders:create')
  })

  it('la puerta de dos pasos queda cerrada: crear la orden SIN cortesía pasa, regalar el renglón después no', async () => {
    expect((await postMobile(ventaMobile([normal]))).status).toBe(201)
    expect((await postRonda(rondaMobile([cortesia]))).status).toBe(403)
    expect(agregarRonda).not.toHaveBeenCalled()
  })
})

describe('PATCH /tpv/venues/:venueId/orders/:orderId/items — ya cerrada: su esquema quita isCortesia', () => {
  it('🔴 un `isCortesia: true` en el cuerpo NO llega al servicio (si alguien lo destapa en el esquema, esta prueba exige el candado)', async () => {
    const res = await request(app)
      .patch(`/tpv/venues/${VENUE_ID}/orders/${ORDER_ID}/items`)
      .set(cabecera())
      .send({ items: [{ productId: PRODUCT_ID, quantity: 1, isCortesia: true, cortesiaReason: 'me la regalo' }], version: 1 })

    expect(res.status).toBe(200)
    expect(agregarRonda).toHaveBeenCalledTimes(1)
    expect((agregarRonda as jest.Mock).mock.calls[0][2][0]).not.toHaveProperty('isCortesia')
    expect((agregarRonda as jest.Mock).mock.calls[0][2][0]).not.toHaveProperty('cortesiaReason')
  })
})

describe('PIN de gerente (x-permission-override) con el candado de cortesía', () => {
  // Servicio REAL (`consumePermissionOverride`) sobre una tabla de fichas simulada: el reclamo es de un solo uso, del mismo venue
  // y del mismo permiso. Es el mismo camino que cualquier otra acción: el candado pasa por `checkPermission('orders:comp')`.

  it('ficha vigente de `orders:comp` ⇒ 201, la ficha se quema y el uso queda en la bitácora con quién autorizó', async () => {
    mockState.pinEnabled = true
    mockState.overrides = [fichaDeGerente('ficha-1')]
    const res = await postMobile(ventaMobile([cortesia]), conPin('ficha-1'))

    expect(res.status).toBe(201)
    expect(crearOrdenMobile).toHaveBeenCalledTimes(1)
    expect(mockState.overrides[0].consumedAt).not.toBeNull()
    expect(mockState.overrides[0].consumedRoute).toBe(`POST /mobile/venues/${VENUE_ID}/orders`)
    const uso = mockState.bitacora.find(f => f.action === 'PERMISSION_OVERRIDE_USED')
    expect(uso).toBeDefined()
    expect(uso.entityId).toBe('orders:comp')
    expect(uso.data).toMatchObject({ permission: 'orders:comp', userRole: 'CASHIER', authorizedByStaffVenueId: 'staffvenue-gerente' })
  })

  it('funciona igual en /tpv/with-items y al agregar una ronda', async () => {
    mockState.pinEnabled = true
    mockState.overrides = [fichaDeGerente('ficha-tpv'), fichaDeGerente('ficha-ronda')]

    expect((await postTpv(ventaTpv([cortesia]), conPin('ficha-tpv'))).status).toBe(201)
    expect((await postRonda(rondaMobile([cortesia]), conPin('ficha-ronda'))).status).toBe(200)
    expect(mockState.bitacora.filter(f => f.action === 'PERMISSION_OVERRIDE_USED')).toHaveLength(2)
  })

  it('la ficha es de UN solo uso: la segunda vez ⇒ 403 y queda PERMISSION_OVERRIDE_REJECTED', async () => {
    mockState.pinEnabled = true
    mockState.overrides = [fichaDeGerente('ficha-1')]

    expect((await postMobile(ventaMobile([cortesia]), conPin('ficha-1'))).status).toBe(201)
    const segunda = await postMobile(ventaMobile([cortesia]), conPin('ficha-1'))

    expect(segunda.status).toBe(403)
    expect(crearOrdenMobile).toHaveBeenCalledTimes(1)
    expect(mockState.bitacora.some(f => f.action === 'PERMISSION_OVERRIDE_REJECTED')).toBe(true)
  })

  it('una ficha de OTRO permiso no sirve para regalar: ⇒ 403 (el 403 dice `overridable` para que la terminal pida el PIN)', async () => {
    mockState.pinEnabled = true
    mockState.overrides = [fichaDeGerente('ficha-descuento', 'discounts:apply')]
    const res = await postMobile(ventaMobile([cortesia]), conPin('ficha-descuento'))

    expect(res.status).toBe(403)
    expect(res.body.overridable).toBe(true)
    expect(mockState.overrides[0].consumedAt).toBeNull()
    expect(crearOrdenMobile).not.toHaveBeenCalled()
  })

  it('con el PIN de gerente apagado en el negocio, ni una ficha viva sirve y el 403 no ofrece `overridable`', async () => {
    mockState.pinEnabled = false
    mockState.overrides = [fichaDeGerente('ficha-1')]
    const res = await postMobile(ventaMobile([cortesia]), conPin('ficha-1'))

    expect(res.status).toBe(403)
    expect(res.body.overridable).toBeUndefined()
    expect(mockState.overrides[0].consumedAt).toBeNull()
  })

  it('una venta SIN cortesía no toca la ficha: no se quema', async () => {
    mockState.pinEnabled = true
    mockState.overrides = [fichaDeGerente('ficha-1')]
    const res = await postMobile(ventaMobile([normal]), conPin('ficha-1'))

    expect(res.status).toBe(201)
    expect(mockState.overrides[0].consumedAt).toBeNull()
  })
})

// 🔴 Codex servidor r1 #3: un descuento de CATÁLOGO tipo cortesía (`DiscountType.COMP`, regala la base completa) es una cortesía
// aunque ningún renglón diga `isCortesia`: también pide `orders:comp`. Se busca UNA vez, sólo con los ids de la venta y del negocio.
describe('descuento de catálogo tipo COMP — también pide orders:comp', () => {
  const COMP_ID = 'cmn3a6xr8000kn227eg8zeh50'
  const PORCENTAJE_ID = 'cmn3a6xr8000kn227eg8zeh51'
  const COMP_AJENO_ID = 'cmn3a6xr8000kn227eg8zeh52'
  const conCatalogo = () => {
    mockState.descuentos = [
      { id: COMP_ID, venueId: VENUE_ID, type: 'COMP' },
      { id: PORCENTAJE_ID, venueId: VENUE_ID, type: 'PERCENTAGE' },
      { id: COMP_AJENO_ID, venueId: 'otro-negocio', type: 'COMP' },
    ]
  }
  const buscado = () => (jest.requireMock('@/utils/prismaClient') as any).default.discount.findFirst as jest.Mock

  it('mobile: CASHIER con orderDiscountId COMP ⇒ 403 orders:comp y no se crea nada', async () => {
    conCatalogo()
    const res = await postMobile(ventaMobile([normal], { orderDiscountId: COMP_ID }))

    expect(res.status).toBe(403)
    expect(res.body.required).toBe('orders:comp')
    expect(crearOrdenMobile).not.toHaveBeenCalled()
    expect(buscado()).toHaveBeenCalledTimes(1)
    expect(buscado()).toHaveBeenCalledWith({ where: { id: { in: [COMP_ID] }, venueId: VENUE_ID, type: 'COMP' }, select: { id: true } })
  })

  it('mobile: CASHIER con un renglón `discountId` COMP ⇒ 403', async () => {
    conCatalogo()
    const res = await postMobile(ventaMobile([{ ...normal, discountId: COMP_ID }]))

    expect(res.status).toBe(403)
    expect(res.body.required).toBe('orders:comp')
  })

  it('mobile: CASHIER con un descuento de porcentaje ⇒ como hoy (201)', async () => {
    conCatalogo()
    const res = await postMobile(ventaMobile([{ ...normal, discountId: PORCENTAJE_ID }], { orderDiscountId: PORCENTAJE_ID }))

    expect(res.status).toBe(201)
    expect(crearOrdenMobile).toHaveBeenCalledTimes(1)
  })

  it.each(['MANAGER', 'ADMIN', 'OWNER'])('mobile: %s con orderDiscountId COMP ⇒ 201', async rol => {
    conCatalogo()
    mockState.role = rol
    const res = await postMobile(ventaMobile([normal], { orderDiscountId: COMP_ID }))

    expect(res.status).toBe(201)
  })

  it('un COMP de OTRO negocio no cuenta aquí (la búsqueda va por negocio): lo rechaza el servicio, no el candado', async () => {
    conCatalogo()
    const res = await postMobile(ventaMobile([normal], { orderDiscountId: COMP_AJENO_ID }))

    expect(res.status).toBe(201)
  })

  it('sin ids de descuento no se consulta nada', async () => {
    conCatalogo()
    await postMobile(ventaMobile([normal]))

    expect(buscado()).not.toHaveBeenCalled()
  })

  it('/tpv/with-items: CASHIER con orderDiscountId o itemDiscountId COMP ⇒ 403; con porcentaje ⇒ 201', async () => {
    conCatalogo()

    const deCuenta = await postTpv(ventaTpv([normal], { orderDiscountId: COMP_ID }))
    const deRenglon = await postTpv(ventaTpv([{ ...normal, itemDiscountId: COMP_ID }]))
    const porcentaje = await postTpv(ventaTpv([{ ...normal, itemDiscountId: PORCENTAJE_ID }], { orderDiscountId: PORCENTAJE_ID }))

    expect(deCuenta.status).toBe(403)
    expect(deCuenta.body.required).toBe('orders:comp')
    expect(deRenglon.status).toBe(403)
    expect(porcentaje.status).toBe(201)
    expect(crearOrdenTpv).toHaveBeenCalledTimes(1)
  })

  it('/tpv/with-items: MANAGER con COMP ⇒ 201', async () => {
    conCatalogo()
    mockState.role = 'MANAGER'

    expect((await postTpv(ventaTpv([normal], { orderDiscountId: COMP_ID }))).status).toBe(201)
  })

  it('agregar una ronda: CASHIER con un renglón de descuento COMP ⇒ 403; MANAGER ⇒ 200', async () => {
    conCatalogo()
    expect((await postRonda(rondaMobile([{ ...normal, discountId: COMP_ID }]))).status).toBe(403)
    expect((await postRonda(rondaMobile([{ ...normal, itemDiscountId: COMP_ID }]))).status).toBe(403)
    expect(agregarRonda).not.toHaveBeenCalled()

    mockState.role = 'MANAGER'
    expect((await postRonda(rondaMobile([{ ...normal, discountId: COMP_ID }]))).status).toBe(200)
  })
})

for (const puerta of [
  // D6 · B: en mobile el juez es el escritor (el intento que dice «falta permiso» se revierte y no cuenta); en /tpv, la ruta.
  {
    nombre: 'mobile (centavos)',
    post: postMobile,
    venta: ventaMobile,
    crear: crearOrdenMobile,
    rebaja: 100,
    creadas: () => mockState.creadas.length,
  },
  {
    nombre: 'tpv/with-items (pesos)',
    post: postTpv,
    venta: ventaTpv,
    crear: crearOrdenTpv,
    rebaja: 1,
    creadas: () => (crearOrdenTpv as jest.Mock).mock.calls.length,
  },
]) {
  describe(`${puerta.nombre} — descuento manual pide discounts:apply`, () => {
    beforeEach(() => {
      mockState.permissionSet = { permissions: ['orders:create'] }
    })

    it('rol propio sin permiso: 403 sin crear la venta', async () => {
      const res = await puerta.post(puerta.venta([normal], { discount: puerta.rebaja }))
      expect(res.status).toBe(403)
      expect(res.body.required).toBe('discounts:apply')
      expect(puerta.creadas()).toBe(0)
    })

    it('permiso propio: crea y conserva el importe y sus unidades', async () => {
      mockState.permissionSet = { permissions: ['orders:create', 'discounts:apply'] }
      const res = await puerta.post(puerta.venta([normal], { discount: puerta.rebaja }))
      expect(res.status).toBe(201)
      expect(puerta.crear).toHaveBeenCalledTimes(1)
      expect((puerta.crear as jest.Mock).mock.calls[0][1].discount).toBe(puerta.rebaja)
    })

    it.each([undefined, 0])('sin descuento positivo (%s): conserva el acceso previo', async discount => {
      const res = await puerta.post(puerta.venta([normal], { discount }))
      expect(res.status).toBe(201)
      expect(puerta.crear).toHaveBeenCalledTimes(1)
    })

    it('discounts:apply no permite regalar una línea sin orders:comp', async () => {
      mockState.permissionSet = { permissions: ['orders:create', 'discounts:apply'] }
      const res = await puerta.post(puerta.venta([cortesia], { discount: puerta.rebaja }))
      expect(res.status).toBe(403)
      expect(res.body.required).toBe('orders:comp')
      expect(puerta.crear).not.toHaveBeenCalled()
    })

    it('el PIN para discounts:apply se consume una sola vez', async () => {
      mockState.pinEnabled = true
      const ficha = fichaDeGerente('manual-una-vez', 'discounts:apply')
      mockState.overrides.push(ficha)
      const body = puerta.venta([normal], { discount: puerta.rebaja })
      expect((await puerta.post(body, conPin(ficha.token))).status).toBe(201)
      expect(ficha.consumedAt).not.toBeNull()
      expect((await puerta.post(body, conPin(ficha.token))).status).toBe(403)
      expect(puerta.creadas()).toBe(1)
    })
  })
}

describe('Permisos como Square 4d (hz:a3cf9914:D28): /tpv/with-items, descuento a mano con el PIN atado a la venta', () => {
  const LLAVE = 'b3c2a1d0-1111-4222-8333-944455556666'
  beforeEach(() => {
    mockState.permissionSet = { permissions: ['orders:create'] }
  })

  it('PIN del cuerpo + la llave de la venta: pasa sin gastarlo (lo juzga y lo gasta la venta)', async () => {
    const res = await postTpv(ventaTpv([normal], { discount: 1, externalId: LLAVE, autorizacionDelDescuento: 'pin-atado' }))
    expect(res.status).toBe(201)
    const input = (crearOrdenTpv as jest.Mock).mock.calls[0][1]
    expect(input).toMatchObject({ autorizacionDelDescuento: 'pin-atado', externalId: LLAVE })
    expect(input.descuentoDeCuenta).toBeUndefined()
  })

  it('PIN del cuerpo SIN la llave de la venta: 403 que pide el PIN, sin crear', async () => {
    const res = await postTpv(ventaTpv([normal], { discount: 1, autorizacionDelDescuento: 'pin-atado' }))
    expect(res.status).toBe(403)
    expect(res.body.required).toBe('discounts:apply')
    expect(crearOrdenTpv).not.toHaveBeenCalled()
  })

  it('permiso propio: la venta recibe «con permiso propio» y el cuerpo no puede fingirlo', async () => {
    mockState.permissionSet = { permissions: ['orders:create', 'discounts:apply'] }
    const res = await postTpv(ventaTpv([normal], { discount: 1, externalId: LLAVE }))
    expect(res.status).toBe(201)
    expect((crearOrdenTpv as jest.Mock).mock.calls[0][1].descuentoDeCuenta).toEqual({ conPermisoPropio: true })
  })

  it('el cuerpo no puede traer su propio «descuentoDeCuenta»', async () => {
    const res = await postTpv(ventaTpv([normal], { discount: 1, descuentoDeCuenta: { conPermisoPropio: true } }))
    expect(res.status).toBe(403)
    expect(crearOrdenTpv).not.toHaveBeenCalled()
  })

  it('PIN del encabezado (TPV de antes): se gasta en la ruta y la venta recibe al gerente', async () => {
    mockState.pinEnabled = true
    const ficha = fichaDeGerente('pin-encabezado-tpv', 'discounts:apply')
    mockState.overrides.push(ficha)
    const res = await postTpv(ventaTpv([normal], { discount: 1 }), conPin(ficha.token))
    expect(res.status).toBe(201)
    expect(ficha.consumedAt).not.toBeNull()
    expect((crearOrdenTpv as jest.Mock).mock.calls[0][1].descuentoDeCuenta).toEqual({ autorizadoPor: 'staffvenue-gerente' })
  })

  describe('el cupón, con «Canjear cupones» o el PIN atado a la venta', () => {
    const conCupon = (o: Record<string, any> = {}) => ventaTpv([normal], { discount: 1, couponCode: 'DESC10', ...o })

    it('sin el permiso ni PIN: 403 que pide «Canjear cupones», sin crear', async () => {
      const res = await postTpv(conCupon({ externalId: LLAVE }))
      expect(res.status).toBe(403)
      expect(res.body.required).toBe('coupons:redeem')
      expect(crearOrdenTpv).not.toHaveBeenCalled()
    })

    it('PIN del cuerpo + la llave de la venta: pasa sin gastarlo (lo juzga y lo gasta la venta)', async () => {
      const res = await postTpv(conCupon({ externalId: LLAVE, autorizacionDelDescuento: 'pin-cupon' }))
      expect(res.status).toBe(201)
      const input = (crearOrdenTpv as jest.Mock).mock.calls[0][1]
      expect(input).toMatchObject({ autorizacionDelDescuento: 'pin-cupon', externalId: LLAVE, couponCode: 'DESC10' })
      expect(input.descuentoDeCuenta).toBeUndefined()
    })

    it('PIN del cuerpo SIN la llave de la venta: 403', async () => {
      const res = await postTpv(conCupon({ autorizacionDelDescuento: 'pin-cupon' }))
      expect(res.status).toBe(403)
      expect(res.body.required).toBe('coupons:redeem')
    })

    it('permiso propio: la venta recibe «con permiso propio»', async () => {
      mockState.permissionSet = { permissions: ['orders:create', 'coupons:redeem'] }
      const res = await postTpv(conCupon({ externalId: LLAVE }))
      expect(res.status).toBe(201)
      expect((crearOrdenTpv as jest.Mock).mock.calls[0][1].descuentoDeCuenta).toEqual({ conPermisoPropio: true })
    })
  })
})

it('mobile ignora el descuento no numérico como antes; no lo transforma en rebaja', async () => {
  mockState.permissionSet = { permissions: ['orders:create'] }
  const res = await postMobile(ventaMobile([normal], { discount: '100' }))
  expect(res.status).toBe(201)
  expect((crearOrdenMobile as jest.Mock).mock.calls[0][1].discount).toBe(0)
})

it('tpv conserva su validación de descuento no numérico', async () => {
  mockState.permissionSet = { permissions: ['orders:create'] }
  const res = await postTpv(ventaTpv([normal], { discount: '1' }))
  expect(res.status).toBe(400)
  expect(crearOrdenTpv).not.toHaveBeenCalled()
})

it('D6 (Codex r1 #2): mobile en línea, el descuento del catálogo por id también pide discounts:apply; con él, pasa', async () => {
  mockState.permissionSet = { permissions: ['orders:create'] }
  const id = 'cmn3a6xr8000kn227eg8zeh51'
  mockState.descuentos = [{ id, venueId: VENUE_ID, type: 'PERCENTAGE' }]
  const res = await postMobile(ventaMobile([normal], { discount: 100, orderDiscountId: id }))
  expect(res.status).toBe(403)
  expect(res.body.required).toBe('discounts:apply')
  expect(mockState.creadas).toEqual([])
  mockState.permissionSet = { permissions: ['orders:create', 'discounts:apply'] }
  expect((await postMobile(ventaMobile([normal], { discount: 100, orderDiscountId: id }))).status).toBe(201)
  expect(mockState.creadas).toHaveLength(1)
})

it('D6 · B: el catálogo por id de la cola (la TPV sin red) llega al escritor sin pedir nada; él la marca', async () => {
  mockState.permissionSet = { permissions: ['orders:create'] }
  const id = 'cmn3a6xr8000kn227eg8zeh51'
  mockState.descuentos = [{ id, venueId: VENUE_ID, type: 'PERCENTAGE' }]
  const res = await postMobile(ventaMobile([normal], { orderDiscountId: id, isOfflineReplay: true, externalId: 'tpv-1' }))
  expect(res.status).toBe(201)
  expect(mockState.creadas).toEqual([
    expect.objectContaining({ orderDiscountId: id, isOfflineReplay: true, descuentoConPermisoPropio: false }),
  ])
  expect(mockState.creadas[0].descuentoDeCuentaAutorizadoPor).toBeUndefined()
})

it('tpv: discount repite el de catálogo y no es descuento manual', async () => {
  mockState.permissionSet = { permissions: ['orders:create'] }
  const id = 'cmn3a6xr8000kn227eg8zeh51'
  mockState.descuentos = [{ id, venueId: VENUE_ID, type: 'PERCENTAGE' }]
  const res = await postTpv(ventaTpv([normal], { discount: 1, orderDiscountId: id }))
  expect(res.status).toBe(201)
})

it('mobile: negativo se clampa como antes sin pedir el permiso de rebaja', async () => {
  mockState.permissionSet = { permissions: ['orders:create'] }
  const res = await postMobile(ventaMobile([normal], { discount: -100 }))
  expect(res.status).toBe(201)
  expect((crearOrdenMobile as jest.Mock).mock.calls[0][1].discount).toBe(-100)
})

it('mobile: promoción y manual comparten un único permiso y una sola ficha', async () => {
  mockState.permissionSet = { permissions: ['orders:create'] }
  mockState.pinEnabled = true
  const ficha = fichaDeGerente('promocion-y-manual', 'discounts:apply')
  mockState.overrides = [ficha]
  const body = ventaMobile([{ promotionRef: { promotionId: 'promo-1', promotionInstanceId: 'combo-1', selections: [] } }], {
    discount: 100,
  })
  expect((await postMobile(body, conPin(ficha.token))).status).toBe(201)
  expect(ficha.consumedAt).not.toBeNull()
  expect(mockState.bitacora.filter(f => f.action === 'PERMISSION_OVERRIDE_USED')).toHaveLength(1)
  expect((await postMobile(body, conPin(ficha.token))).status).toBe(403)
  expect(crearOrdenMobile).toHaveBeenCalledTimes(1)
})

describe('D6 · B: el escritor es el único juez; la ruta sólo le pasa lo de la sesión y pide el PIN cuando él lo dice', () => {
  /** Un PIN de `discounts:apply` atado a `descuento-cuenta:<etiqueta>`, vigente 7 días (como lo emite el POS al tocar). */
  const pinDeCuenta = (token: string, llave: string, extra: Partial<FilaDeOverride> = {}): FilaDeOverride => ({
    ...fichaDeGerente(token, 'discounts:apply'),
    expiresAt: new Date(Date.now() + 7 * 24 * 3600_000),
    operationKey: llave,
    requestedById: 'staffvenue-mesero',
    ...extra,
  })
  const venta = (externalId: string, extra: Record<string, unknown> = {}) => ventaMobile([normal], { discount: 100, externalId, ...extra })
  const combo = { promotionRef: { promotionId: 'promo-1', promotionInstanceId: 'combo-1', selections: [] } }
  const postConSaldo = (extra: Record<string, unknown> = {}, headers = cabecera()) =>
    request(app)
      .post(`/mobile/venues/${VENUE_ID}/gift-cards/pay-new-order`)
      .set(headers)
      .send({
        items: [normal],
        discount: 100,
        idempotencyKey: 'cobro-nueva-manual-1',
        proof: { kind: 'CODE', code: 'K7QZ-ABCD-EFGH-JKMN-P' },
        amount: 100,
        ...extra,
      })

  beforeEach(() => {
    mockState.permissionSet = { permissions: ['orders:create', 'giftCards:redeem'] }
    mockState.pinEnabled = true
  })

  it('sin permiso ni PIN: el escritor lo dice y sale el 403 canónico con el teclado del gerente; no nace nada', async () => {
    const res = await postMobile(venta('v-1'))
    expect(res.status).toBe(403)
    expect(res.body).toMatchObject({ required: 'discounts:apply', overridable: true })
    expect(mockState.creadas).toEqual([])
  })

  it('con el PIN del cuerpo: la ruta no lo lee ni lo gasta; llega tal cual al escritor, que lo valida y lo gasta en su transacción', async () => {
    const ficha = pinDeCuenta('pin-cuenta-1', 'descuento-cuenta:manual')
    mockState.overrides = [ficha]
    expect((await postMobile(venta('v-1', { autorizacionDelDescuento: ficha.token }))).status).toBe(201)
    expect(mockState.creadas).toEqual([
      expect.objectContaining({ autorizacionDelDescuento: 'pin-cuenta-1', descuentoConPermisoPropio: false }),
    ])
    expect(ficha.consumedAt).toBeNull()
  })

  it('el PIN por encabezado (apps viejas): el escritor lo pide, se gasta UNA vez y la venta se repite con su gerente', async () => {
    const ficha = fichaDeGerente('pin-encabezado', 'discounts:apply')
    mockState.overrides = [ficha]
    expect((await postMobile(venta('v-1'), conPin(ficha.token))).status).toBe(201)
    expect(mockState.creadas).toEqual([expect.objectContaining({ descuentoDeCuentaAutorizadoPor: 'staffvenue-gerente' })])
    expect(ficha.consumedAt).not.toBeNull()
    expect(mockState.bitacora.filter(f => f.action === 'PERMISSION_OVERRIDE_USED')).toHaveLength(1)
    expect((await postMobile(venta('v-2'), conPin(ficha.token))).status).toBe(403)
    expect(mockState.creadas).toHaveLength(1)
  })

  it('con el permiso propio: una sola vuelta, con él y sin gastar el token que traiga (quien lo tiene no nota nada)', async () => {
    mockState.permissionSet = { permissions: ['orders:create', 'discounts:apply'] }
    const ficha = pinDeCuenta('pin-de-mas', 'descuento-cuenta:manual')
    mockState.overrides = [ficha]
    expect((await postMobile(venta('v-1', { autorizacionDelDescuento: ficha.token }))).status).toBe(201)
    expect(crearOrdenMobile).toHaveBeenCalledTimes(1)
    expect(mockState.creadas).toEqual([expect.objectContaining({ descuentoConPermisoPropio: true })])
    expect(ficha.consumedAt).toBeNull()
  })

  it('🔴 una venta NUEVA de la cola sin permiso ni PIN llega al escritor (ya se cobró, él la marca); no hay aviso de rechazo', async () => {
    const res = await postMobile(
      ventaMobile([normal], { discount: 100, isOfflineReplay: true, externalId: 'manual-sin-permiso-1', amount: 100 }),
      cabecera({ terminalSerialNumber: 'N86-FULLTEST' }),
    )
    expect(res.status).toBe(201)
    expect(mockState.creadas).toEqual([expect.objectContaining({ isOfflineReplay: true, descuentoConPermisoPropio: false })])
    expect(await esperarBitacora('VENTA_SIN_RED_REINTENTANDO')).toBeUndefined()
  })

  it('🔴 de la cola con combo y descuento, sin permiso: tampoco se pide nada en la ruta (Codex r1 #8)', async () => {
    const res = await postMobile(ventaMobile([combo], { discount: 100, isOfflineReplay: true, externalId: 'k-combo' }))
    expect(res.status).toBe(201)
    expect(mockState.creadas).toHaveLength(1)
  })

  it('en línea con combo sigue pidiendo discounts:apply en la ruta, como hoy', async () => {
    const res = await postMobile(ventaMobile([combo], { externalId: 'k-combo-2' }))
    expect(res.status).toBe(403)
    expect(crearOrdenMobile).not.toHaveBeenCalled()
  })

  it('en línea con combo y descuento, el PIN de la promoción también cubre el descuento de cuenta: una sola ficha', async () => {
    const ficha = fichaDeGerente('pin-combo', 'discounts:apply')
    mockState.overrides = [ficha]
    expect((await postMobile(ventaMobile([combo], { discount: 100, externalId: 'k-combo-3' }), conPin(ficha.token))).status).toBe(201)
    expect(crearOrdenMobile).toHaveBeenCalledTimes(1)
    expect(mockState.creadas).toEqual([expect.objectContaining({ descuentoDeCuentaAutorizadoPor: 'staffvenue-gerente' })])
  })

  it('el saldo de tarjeta (pay-new-order): sin permiso ni PIN, el 403 canónico del escritor; no nace nada', async () => {
    const res = await postConSaldo()
    expect(res.status).toBe(403)
    expect(res.body.required).toBe('discounts:apply')
    expect(mockState.creadas).toEqual([])
  })

  it('el saldo de tarjeta: con el permiso propio alcanza el escritor y conserva la rebaja', async () => {
    mockState.permissionSet = { permissions: ['orders:create', 'giftCards:redeem', 'discounts:apply'] }
    const res = await postConSaldo()
    expect(res.status).toBe(200)
    expect(pagarConSaldo).toHaveBeenCalledTimes(1)
    expect(mockState.creadas).toEqual([expect.objectContaining({ discount: 100, descuentoConPermisoPropio: true })])
  })

  it('el saldo de tarjeta: el PIN del cuerpo llega tal cual al escritor; el de encabezado se gasta y se repite', async () => {
    mockState.overrides = [pinDeCuenta('pin-saldo', 'descuento-cuenta:manual'), fichaDeGerente('pin-saldo-enc', 'discounts:apply')]
    expect((await postConSaldo({ autorizacionDelDescuento: 'pin-saldo' })).status).toBe(200)
    expect(mockState.creadas[0]).toMatchObject({ autorizacionDelDescuento: 'pin-saldo' })
    expect((await postConSaldo({ idempotencyKey: 'cobro-nueva-manual-2' }, conPin('pin-saldo-enc'))).status).toBe(200)
    expect(mockState.creadas[1]).toMatchObject({ descuentoDeCuentaAutorizadoPor: 'staffvenue-gerente' })
  })
})
