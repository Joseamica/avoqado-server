/**
 * Encargos, rutas del panel: escondida no existe (salvo `GET /settings`, que lo dice) y cada ruta pide SU permiso, después de
 * validar. Cada ruta nueva del router agrega su renglón a `TABLA`.
 */
import fs from 'fs'
import path from 'path'
import { Prisma } from '@prisma/client'
import express from 'express'
import request from 'supertest'

const mockPermisos: string[] = []
let mockSinPermiso = false
jest.mock('@/middlewares/checkPermission.middleware', () => {
  const pide = (permiso: string) =>
    Object.assign(
      (_req: any, res: any, next: any) => {
        mockPermisos.push(permiso)
        if (mockSinPermiso) return res.status(403).json({ message: 'Sin permiso' })
        next()
      },
      { requiredPermission: permiso },
    )
  return {
    ...jest.requireActual('@/middlewares/checkPermission.middleware'),
    checkPermission: pide,
    checkAnyPermission: (permisos: string[]) => pide(permisos.join(' o ')),
  }
})
const mockFuncion = jest.fn()
jest.mock('@/middlewares/checkFeatureAccess.middleware', () => ({
  checkFeatureAccess: (funcion: string) => (_req: any, res: any, next: any) =>
    mockFuncion(funcion, [...mockPermisos]) ? next() : res.status(403).json({ message: 'Sin la función' }),
}))
const mockTienePermiso = jest.fn()
jest.mock('@/middlewares/permissionFlag.middleware', () => ({
  ...jest.requireActual('@/middlewares/permissionFlag.middleware'),
  permisosEnElVenue: async (_req: unknown, venueId: string, permisos: string[]) =>
    Object.fromEntries(await Promise.all(permisos.map(async p => [p, await mockTienePermiso(venueId, p)]))),
}))
const mockLeer = jest.fn()
const mockGuardar = jest.fn()
jest.mock('@/services/workOrders/ajustes.service', () => ({
  leerAjustes: (...args: unknown[]) => mockLeer(...args),
  guardarAjustes: (...args: unknown[]) => mockGuardar(...args),
}))

const mockCrear = jest.fn()
const mockGuardarBorrador = jest.fn()
const mockQuitar = jest.fn()
const mockLoDeAntes = jest.fn()
jest.mock('@/services/workOrders/cambioDePrecio', () => ({ cambiarLoRecibidoAntes: (...args: unknown[]) => mockLoDeAntes(...args) }))
jest.mock('@/services/workOrders/borrador.service', () => ({
  crearEncargo: (...args: unknown[]) => mockCrear(...args),
  guardarBorrador: (...args: unknown[]) => mockGuardarBorrador(...args),
  quitarCambio: (...args: unknown[]) => mockQuitar(...args),
}))
const mockMandar = jest.fn()
const mockAprobar = jest.fn()
const mockMover = jest.fn()
const mockOtraLiga = jest.fn()
const mockCancelar = jest.fn()
jest.mock('@/services/workOrders/cotizacion.service', () => ({
  mandar: (...args: unknown[]) => mockMandar(...args),
  aprobarPorPersonal: (...args: unknown[]) => mockAprobar(...args),
  moverFecha: (...args: unknown[]) => mockMover(...args),
  otraLiga: (...args: unknown[]) => mockOtraLiga(...args),
  cancelar: (...args: unknown[]) => mockCancelar(...args),
}))
const mockSubirFoto = jest.fn()
const mockBorrarFoto = jest.fn()
jest.mock('@/services/workOrders/fotos.service', () => ({
  subirFoto: (...args: unknown[]) => mockSubirFoto(...args),
  borrarFoto: (...args: unknown[]) => mockBorrarFoto(...args),
}))
const mockLista = jest.fn()
jest.mock('@/services/workOrders/lista.service', () => ({ listarEncargos: (...args: unknown[]) => mockLista(...args) }))
const mockTablero = jest.fn()
const mockColumna = jest.fn()
const mockMoverPieza = jest.fn()
jest.mock('@/services/workOrders/tablero.service', () => ({
  leerTablero: (...args: unknown[]) => mockTablero(...args),
  leerColumna: (...args: unknown[]) => mockColumna(...args),
  moverPieza: (...args: unknown[]) => mockMoverPieza(...args),
}))
const mockHistorial = jest.fn()
jest.mock('@/services/workOrders/historial.service', () => ({ historialDe: (...args: unknown[]) => mockHistorial(...args) }))
const mockAbonar = jest.fn()
const mockCajas = jest.fn()
const mockALaTerminal = jest.fn()
const mockDeLaTerminal = jest.fn()
jest.mock('@/services/workOrders/abonar.service', () => ({
  abonar: (...args: unknown[]) => mockAbonar(...args),
  cajasParaCobrar: (...args: unknown[]) => mockCajas(...args),
  mandarALaTerminal: (...args: unknown[]) => mockALaTerminal(...args),
  quitarDeLaTerminal: (...args: unknown[]) => mockDeLaTerminal(...args),
}))
const mockRegresar = jest.fn()
const mockCorregir = jest.fn()
const mockTodaviaLoDebe = jest.fn()
jest.mock('@/services/workOrders/devolver.service', () => ({
  regresarDinero: (...args: unknown[]) => mockRegresar(...args),
  corregirAbono: (...args: unknown[]) => mockCorregir(...args),
  todaviaLoDebe: (...args: unknown[]) => mockTodaviaLoDebe(...args),
}))
const mockEntregar = jest.fn()
const mockDeshacer = jest.fn()
const mockPerdonar = jest.fn()
jest.mock('@/services/workOrders/entregar.service', () => ({
  entregar: (...args: unknown[]) => mockEntregar(...args),
  deshacerEntrega: (...args: unknown[]) => mockDeshacer(...args),
  perdonar: (...args: unknown[]) => mockPerdonar(...args),
}))
const mockPorFuera = jest.fn()
jest.mock('@/services/workOrders/facturaPorFuera', () => ({ marcarFacturadaPorFuera: (...args: unknown[]) => mockPorFuera(...args) }))
const mockFicha = jest.fn()
jest.mock('@/services/workOrders/vista', () => ({ fichaDe: (...args: unknown[]) => mockFicha(...args) }))

import router from '@/routes/dashboard/workOrders.routes'

const TABLA: Array<[string, string, string]> = [
  ['get', '/settings', 'work-orders:read'],
  ['put', '/settings', 'work-orders:configure'],
  ['get', '/', 'work-orders:read'],
  ['post', '/', 'work-orders:manage'],
  ['get', '/board', 'work-orders:read'],
  ['get', '/board/:column', 'work-orders:read'],
  ['get', '/cash-registers', 'work-orders:collect o work-orders:refund'],
  ['get', '/:id', 'work-orders:read'],
  ['get', '/:id/history', 'work-orders:read'],
  ['put', '/:id/draft', 'work-orders:manage'],
  ['post', '/:id/discard-change', 'work-orders:manage'],
  ['post', '/:id/send', 'work-orders:manage'],
  ['post', '/:id/approve', 'work-orders:manage'],
  ['put', '/:id/promised', 'work-orders:manage'],
  ['post', '/:id/new-link', 'work-orders:manage'],
  ['post', '/:id/cancel', 'work-orders:manage'],
  ['post', '/:id/payments', 'work-orders:collect'],
  ['post', '/:id/terminal', 'work-orders:collect'],
  ['post', '/:id/terminal/remove', 'work-orders:collect'],
  ['post', '/:id/payments/:paymentId/refund', 'work-orders:refund'],
  ['post', '/:id/payments/:paymentId/correct', 'work-orders:refund'],
  ['post', '/:id/refunds/:refundId/still-owed', 'work-orders:refund'],
  ['put', '/:id/received-before', 'work-orders:refund'],
  ['post', '/:id/deliver', 'work-orders:manage'],
  ['post', '/:id/undo-delivery', 'work-orders:manage'],
  ['post', '/:id/forgive', 'work-orders:credit'],
  ['put', '/:id/accounts/:orderId/invoiced-outside', 'work-orders:read y cfdi:issue'],
  ['post', '/:id/items/:itemId/move', 'work-orders:manage'],
  ['post', '/:id/items/:itemId/photos', 'work-orders:manage'],
  ['delete', '/:id/photos/:photoId', 'work-orders:manage'],
]

const app = express()
app.use(express.json())
app.use((req: any, _res, next) => {
  req.authContext = { userId: 'persona-1', venueId: 'v1' }
  next()
})
app.use('/venues/:venueId/work-orders', router)
app.use((e: any, _req: express.Request, res: express.Response, _next: express.NextFunction) =>
  res.status(e.statusCode ?? 500).json({ message: e.message, code: e.code }),
)
const B = '/venues/v1/work-orders'

/** Lo que los servicios saben de quien pide, y el permiso que lo da. */
const SU_PERMISO = {
  'work-orders:view-costs': 'verCostos',
  'work-orders:manage': 'verLiga',
  'work-orders:collect': 'cobrar',
  'work-orders:refund': 'devolver',
  'work-orders:credit': 'fiar',
  'payments:refund-to-cash': 'sacarEfectivo',
  'cfdi:issue': 'facturar',
}
const conTodoEn = (puede: boolean) => Object.fromEntries(Object.values(SU_PERMISO).map(que => [que, puede]))
const SIN_NADA = conTodoEn(false)
const CON_TODO = conTodoEn(true)

const AJUSTES = {
  enabled: true,
  preset: 'general',
  itemNoun: 'pieza',
  depositPercent: 50,
  validityDays: 7,
  ivaTratamiento: 'IVA_16',
  terms: null,
  howToPay: null,
  contactPhone: null,
  satProductKey: null,
  satUnitKey: null,
  fields: [{ label: 'Medidas', visibleToCustomer: false }],
  stages: [{ name: 'Por empezar' }],
  expectedVersion: 0,
}

const BORRADOR = {
  ivaTratamiento: 'IVA_16',
  pieces: [{ title: 'Pieza', fields: [], lines: [{ concept: 'Trabajo', quantity: 1, unitPrice: 100 }] }],
  depositAmount: 0,
  validUntil: '2026-12-31',
  promisedOn: null,
  promisedTime: null,
  terms: null,
}
const ALTA = { altaKey: '11111111-1111-4111-8111-111111111111', customerId: 'c1', draft: BORRADOR }

const rutas = () =>
  (router as any).stack
    .filter((capa: any) => capa.route)
    .flatMap((capa: any) =>
      Object.keys(capa.route.methods).map(metodo => ({
        metodo,
        ruta: capa.route.path as string,
        permisos: capa.route.stack.map((s: any) => s.handle.requiredPermission).filter(Boolean) as string[],
      })),
    ) as Array<{ metodo: string; ruta: string; permisos: string[] }>

const antes = process.env.WORK_ORDERS_AVAILABLE
beforeEach(() => {
  jest.clearAllMocks()
  mockPermisos.length = 0
  mockSinPermiso = false
  process.env.WORK_ORDERS_AVAILABLE = 'true'
})
afterAll(() => {
  if (antes === undefined) delete process.env.WORK_ORDERS_AVAILABLE
  else process.env.WORK_ORDERS_AVAILABLE = antes
})

describe('Encargos: rutas del panel', () => {
  it('escondida: GET /settings contesta { available: false } y toda otra ruta del panel, 404 WORK_ORDERS_NOT_AVAILABLE', async () => {
    delete process.env.WORK_ORDERS_AVAILABLE
    const ajustes = await request(app).get(`${B}/settings`)
    expect(ajustes.status).toBe(200)
    expect(ajustes.body).toEqual({ available: false })
    expect(mockPermisos).toEqual(['work-orders:read'])

    const otras: Array<[string, string]> = [
      ...TABLA.filter(([metodo, ruta]) => !(metodo === 'get' && ruta === '/settings')).map(([m, r]): [string, string] => [m, r]),
      ['get', '/no-existe'],
      ['delete', '/settings'],
    ]
    for (const [metodo, ruta] of otras) {
      const r = await (request(app) as any)[metodo](`${B}${ruta.replace(/:\w+/g, 'x1')}`).send(metodo === 'get' ? undefined : AJUSTES)
      expect([metodo, ruta, r.status, r.body.code]).toEqual([metodo, ruta, 404, 'WORK_ORDERS_NOT_AVAILABLE'])
    }
    expect(mockLeer).not.toHaveBeenCalled()
    expect(mockGuardar).not.toHaveBeenCalled()
  })

  it.each(TABLA)('%s %s pide %s', (metodo, ruta, permiso) => {
    expect(
      rutas()
        .find(r => r.metodo === metodo && r.ruta === ruta)
        ?.permisos.join(' y '),
    ).toBe(permiso)
  })

  it('ninguna ruta se queda sin su renglón en la tabla', () => {
    expect(rutas().map(r => `${r.metodo} ${r.ruta}`)).toEqual(TABLA.map(([metodo, ruta]) => `${metodo} ${ruta}`))
  })

  it('va con sesión en el router del panel', () => {
    const fuente = fs.readFileSync(path.join(__dirname, '../../../src/routes/dashboard.routes.ts'), 'utf8')
    expect(fuente).toMatch(/router\.use\('\/venues\/:venueId\/work-orders', authenticateTokenMiddleware, workOrdersRoutes\)/)
  })

  it('prendida: lee y guarda los ajustes con lo que esta persona puede ver', async () => {
    mockTienePermiso.mockResolvedValue(false)
    mockLeer.mockResolvedValue({ version: 3 })
    const leida = await request(app).get(`${B}/settings`)
    expect(leida.body).toEqual({ available: true, version: 3 })
    expect(mockTienePermiso).toHaveBeenCalledWith('v1', 'work-orders:view-costs')
    expect(mockLeer).toHaveBeenCalledWith('v1', SIN_NADA)

    mockTienePermiso.mockResolvedValue(true)
    mockGuardar.mockResolvedValue({ version: 4 })
    const guardada = await request(app).put(`${B}/settings`).send(AJUSTES)
    expect(guardada.body).toEqual({ available: true, version: 4 })
    expect(mockGuardar).toHaveBeenCalledWith('v1', AJUSTES, { staffId: 'persona-1', ...CON_TODO })
  })

  it('prendida: crea (201), abre, guarda y quita con lo que esta persona puede ver', async () => {
    const actor = { staffId: 'persona-1', ...SIN_NADA }
    mockTienePermiso.mockResolvedValue(false)
    mockCrear.mockResolvedValue({ id: 'e1' })
    const creada = await request(app).post(B).send(ALTA)
    expect([creada.status, creada.body]).toEqual([201, { id: 'e1' }])
    expect(mockCrear).toHaveBeenCalledWith('v1', ALTA, actor)

    mockFicha.mockResolvedValue({ id: 'e1', version: 1 })
    const abierta = await request(app).get(`${B}/e1`)
    expect([abierta.status, abierta.body]).toEqual([200, { id: 'e1', version: 1 }])
    expect(mockFicha).toHaveBeenCalledWith('v1', 'e1', SIN_NADA)

    mockGuardarBorrador.mockResolvedValue({ version: 2 })
    const guardada = await request(app).put(`${B}/e1/draft`).send({ expectedVersion: 1, draft: BORRADOR })
    expect([guardada.status, guardada.body]).toEqual([200, { version: 2 }])
    expect(mockGuardarBorrador).toHaveBeenCalledWith('v1', 'e1', { expectedVersion: 1, draft: BORRADOR }, actor)

    mockQuitar.mockResolvedValue({ version: 3 })
    const quitada = await request(app).post(`${B}/e1/discard-change`).send({ expectedVersion: 2 })
    expect([quitada.status, quitada.body]).toEqual([200, { version: 3 }])
    expect(mockQuitar).toHaveBeenCalledWith('v1', 'e1', 2, actor)
    // Cada petición los pregunta una sola vez, y nada más éstos.
    const unaVez = Object.keys(SU_PERMISO).map(permiso => ['v1', permiso])
    expect(mockTienePermiso.mock.calls).toEqual(Array(4).fill(unaVez).flat())
  })

  it.each([['work-orders:read', null], ...Object.entries(SU_PERMISO)])(
    'con sólo %s, la ficha sale para alguien que puede: %s',
    async (permiso, que) => {
      mockFicha.mockResolvedValue({ id: 'e1' })
      mockTienePermiso.mockImplementation(async (_venueId: string, pedido: string) => pedido === permiso)
      await request(app).get(`${B}/e1`)
      expect(mockFicha).toHaveBeenCalledWith('v1', 'e1', que ? { ...SIN_NADA, [que]: true } : SIN_NADA)
    },
  )

  it.each<['post' | 'put', string, jest.Mock, Record<string, unknown>, unknown, Record<string, unknown>]>([
    ['post', 'send', mockMandar, { expectedVersion: 2 }, 2, {}],
    ['post', 'new-link', mockOtraLiga, { expectedVersion: 2 }, 2, {}],
    [
      'post',
      'approve',
      mockAprobar,
      { expectedVersion: 2, quoteNumber: 1 },
      { expectedVersion: 2, quoteNumber: 1 },
      { expectedVersion: 2 },
    ],
    [
      'put',
      'promised',
      mockMover,
      { expectedVersion: 2, promisedOn: '2027-02-20', promisedTime: '' },
      { expectedVersion: 2, promisedOn: '2027-02-20', promisedTime: null },
      { expectedVersion: 2, promisedOn: '2027-02-30', promisedTime: null },
    ],
  ])(
    'prendida: %s /:id/%s llega a su servicio, y mal formada → 400 antes de revisar el permiso',
    async (metodo, ruta, servicio, cuerpo, llega, mal) => {
      const pedir = (body: object) => (request(app) as any)[metodo](`${B}/e1/${ruta}`).send(body)
      mockTienePermiso.mockResolvedValue(true)
      servicio.mockResolvedValue({ version: 3 })
      const bien = await pedir(cuerpo)
      expect([bien.status, bien.body]).toEqual([200, { version: 3 }])
      expect(servicio.mock.calls).toEqual([['v1', 'e1', llega, { staffId: 'persona-1', ...CON_TODO }]])

      mockPermisos.length = 0
      expect([(await pedir(mal)).status, (await pedir({ ...cuerpo, token: 'x' })).status]).toEqual([400, 400])
      expect(mockPermisos).toEqual([])
      expect(servicio).toHaveBeenCalledTimes(1)
    },
  )

  describe('lista, tablero, historial y mover', () => {
    const lectores = [mockLista, mockTablero, mockColumna, mockHistorial, mockFicha]
    beforeEach(() => lectores.forEach((m, i) => m.mockResolvedValue({ contesta: i })))

    it.each<[string, number, unknown[]]>([
      ['', 0, ['v1', { view: 'active', page: 1, pageSize: 50, sinContacto: false }]],
      [
        '?view=overdue&stageId=s1&q=%20Jos%C3%A9%20&page=2&pageSize=20',
        0,
        ['v1', { view: 'overdue', stageId: 's1', q: 'José', page: 2, pageSize: 20, sinContacto: false }],
      ],
      ['?view=owed', 0, ['v1', { view: 'owed', page: 1, pageSize: 50, sinContacto: false }]],
      ['/board', 1, ['v1']],
      ['/board/quoted', 2, ['v1', 'quoted', 1, 20]],
      ['/board/s1?page=3&pageSize=5', 2, ['v1', 's1', 3, 5]],
      ['/e1/history', 3, ['v1', 'e1', 1, 50]],
      ['/e1/history?page=2&pageSize=20', 3, ['v1', 'e1', 2, 20]],
      ['/e1', 4, ['v1', 'e1', expect.anything()]],
    ])('GET %s llega sólo a su servicio', async (ruta, cual, llega) => {
      const r = await request(app).get(`${B}${ruta}`)
      expect([r.status, r.body]).toEqual([200, { contesta: cual }])
      expect(lectores.map(m => m.mock.calls)).toEqual(lectores.map((_, i) => (i === cual ? [llega] : [])))
      expect(mockPermisos).toEqual(['work-orders:read'])
    })

    it('una consulta mal formada → 400 antes de revisar el permiso', async () => {
      for (const ruta of [
        '?view=otra',
        '?page=0',
        '?page=1.5',
        '?page=x',
        '?page=1&page=2',
        '?page=100001',
        '?pageSize=0',
        '?pageSize=-5',
        '?q=%00',
        `?q=${'x'.repeat(101)}`,
        '?q=a&q=b',
        '?stageId=',
        '?limit=5',
        '/board/quoted?page=0',
        '/board/quoted?view=all',
        '/board/%00',
        '/e1/history?pageSize=x',
      ]) {
        const r = await request(app).get(`${B}${ruta}`)
        expect([ruta, r.status]).toEqual([ruta, 400])
        // En español y sin los textos de Zod.
        expect(r.body.message).not.toMatch(/invalid|expected|must|required|unrecognized/i)
      }
      expect(mockPermisos).toEqual([])
      expect(lectores.flatMap(m => m.mock.calls)).toEqual([])
    })

    it('mover una pieza llega a su servicio, y mal formada → 400 antes de revisar el permiso', async () => {
      mockTienePermiso.mockResolvedValue(false)
      mockMoverPieza.mockResolvedValue({ version: 3 })
      const mover = (cuerpo: object) => request(app).post(`${B}/e1/items/p1/move`).send(cuerpo)
      const bien = await mover({ to: 'ready' })
      expect([bien.status, bien.body]).toEqual([200, { version: 3 }])
      expect(mockMoverPieza.mock.calls).toEqual([['v1', 'e1', 'p1', 'ready', { staffId: 'persona-1', ...SIN_NADA }]])

      mockPermisos.length = 0
      for (const cuerpo of [{}, { to: '' }, { to: null }, { to: ' \0' }, { to: 'ready', expectedVersion: 1 }])
        expect((await mover(cuerpo)).status).toBe(400)
      expect(mockPermisos).toEqual([])
      expect(mockMoverPieza).toHaveBeenCalledTimes(1)
    })
  })

  describe('abonar', () => {
    const ABONO = { moneyKey: '33333333-3333-4333-8333-333333333333', amount: 300.1, method: 'CASH', expectedRemaining: 1000 }
    const abonar = (cuerpo: object) => request(app).post(`${B}/e1/payments`).send(cuerpo)

    it('llega a su servicio con los pesos exactos y sólo lo que se mandó', async () => {
      mockTienePermiso.mockResolvedValue(false)
      mockAbonar.mockResolvedValue({ id: 'e1' })
      const caja = 'c'.padEnd(25, '1')
      const bien = await abonar({ ...ABONO, cashRegister: caja, note: ' Anticipo ' })
      expect([bien.status, bien.body]).toEqual([200, { id: 'e1' }])
      for (const extra of [{}, { note: '  ', cashRegister: 'PRINCIPAL' }]) expect((await abonar({ ...ABONO, ...extra })).status).toBe(200)
      const llega = { ...ABONO, amount: new Prisma.Decimal('300.1'), expectedRemaining: new Prisma.Decimal(1000), note: undefined }
      const actor = { staffId: 'persona-1', ...SIN_NADA }
      expect(mockAbonar.mock.calls).toEqual([
        ['v1', 'e1', { ...llega, cashRegister: caja, note: 'Anticipo' }, actor],
        ['v1', 'e1', llega, actor],
        ['v1', 'e1', { ...llega, cashRegister: 'PRINCIPAL' }, actor],
      ])
    })

    it.each<[string, object, string]>([
      ['sin llave', { moneyKey: undefined }, 'Falta el dato «moneyKey»'],
      ['una llave que no es', { moneyKey: 'otra' }, 'La llave del abono no es válida'],
      ['$0', { amount: 0 }, 'El importe debe ser mayor a 0'],
      ['un importe negativo', { amount: -5 }, 'El importe va de 0 a 99,999,999 y lleva hasta 2 decimales'],
      ['medio centavo', { amount: 1.005 }, 'El importe va de 0 a 99,999,999 y lleva hasta 2 decimales'],
      ['un importe como texto', { amount: '300' }, 'Escribe el importe con números'],
      ['otra forma de pago', { method: 'GIFT_CARD' }, 'Escoge cómo pagó'],
      ['sin lo que falta', { expectedRemaining: undefined }, 'Falta lo que falta'],
      ['una caja que no es', { cashRegister: 'NINGUNA' }, 'Escoge una caja de la lista'],
      ['una nota larga', { note: 'x'.repeat(201) }, '200'],
      ['propina', { tipAmount: 50 }, 'Hay un campo que no se esperaba'],
    ])('%s → 400 antes de revisar el permiso', async (_que, cambio, mensaje) => {
      const r = await abonar({ ...ABONO, ...cambio })
      expect([r.status, r.body.message]).toEqual([400, expect.stringContaining(mensaje)])
      expect(mockPermisos).toEqual([])
      expect(mockAbonar).not.toHaveBeenCalled()
    })

    it('las cajas para escoger', async () => {
      mockCajas.mockResolvedValue({ open: [], usesCash: false })
      const r = await request(app).get(`${B}/cash-registers`)
      expect([r.status, r.body, mockCajas.mock.calls]).toEqual([200, { open: [], usesCash: false }, [['v1']]])
      expect(mockFicha).not.toHaveBeenCalled()
    })
  })

  describe('regresar dinero', () => {
    const REGRESO = { moneyKey: '33333333-3333-4333-8333-333333333333', seenRefundable: 500.1, amount: 300.1, how: 'CASH' }
    const regresar = (cuerpo: object) => request(app).post(`${B}/e1/payments/p1/refund`).send(cuerpo)

    it.each([false, true])('llega con los pesos exactos y si puede sacar efectivo de la caja: %s', async sacarEfectivo => {
      mockTienePermiso.mockImplementation(async (_, permiso) => permiso === 'payments:refund-to-cash' && sacarEfectivo)
      mockRegresar.mockResolvedValue({ id: 'e1' })
      const caja = 'c'.padEnd(25, '1')
      const bien = await regresar({ ...REGRESO, cashRegister: caja, dueOn: '2099-03-01' })
      expect([bien.status, bien.body]).toEqual([200, { id: 'e1' }])
      expect((await regresar({ ...REGRESO, how: 'SAME' })).status).toBe(200)
      const llega = { ...REGRESO, seenRefundable: new Prisma.Decimal('500.1'), amount: new Prisma.Decimal('300.1') }
      const actor = { staffId: 'persona-1', ...SIN_NADA, sacarEfectivo }
      expect(mockRegresar.mock.calls).toEqual([
        ['v1', 'e1', 'p1', { ...llega, cashRegister: caja, dueOn: '2099-03-01' }, actor],
        ['v1', 'e1', 'p1', { ...llega, how: 'SAME' }, actor],
      ])
    })

    it.each<[string, object, string]>([
      ['sin llave', { moneyKey: undefined }, 'Falta el dato «moneyKey»'],
      ['$0', { amount: 0 }, 'El importe debe ser mayor a 0'],
      ['medio centavo', { amount: 1.005 }, 'El importe va de 0 a 99,999,999 y lleva hasta 2 decimales'],
      ['sin lo que se veía', { seenRefundable: undefined }, 'Falta lo que queda por regresar'],
      ['otra forma', { how: 'CREDIT_CARD' }, 'Escoge cómo se lo regresas'],
      ['una caja que no es', { cashRegister: 'NINGUNA' }, 'Escoge una caja de la lista'],
      ['un día que no existe', { dueOn: '2026-02-30' }, 'El día en que lo paga no es una fecha válida'],
      ['con productos', { items: [] }, 'Hay un campo que no se esperaba'],
      ['diciendo que viene de Encargos', { encargo: {} }, 'Hay un campo que no se esperaba'],
    ])('%s → 400 antes de revisar el permiso', async (_que, cambio, mensaje) => {
      const r = await regresar({ ...REGRESO, ...cambio })
      expect([r.status, r.body.message]).toEqual([400, expect.stringContaining(mensaje)])
      expect(mockPermisos).toEqual([])
      expect(mockRegresar).not.toHaveBeenCalled()
    })
  })

  describe('corregir un abono y «Todavía lo debe»', () => {
    const CORRECCION = { moneyKey: '33333333-3333-4333-8333-333333333333', seenAmount: 500.1, actualAmount: 300.1 }
    const corregir = (cuerpo: object) => request(app).post(`${B}/e1/payments/p1/correct`).send(cuerpo)
    const debe = (cuerpo: object) => request(app).post(`${B}/e1/refunds/r1/still-owed`).send(cuerpo)

    it('llegan a su servicio con los pesos exactos; que no haya entrado nada, también se vale', async () => {
      mockTienePermiso.mockResolvedValue(false)
      for (const mock of [mockCorregir, mockTodaviaLoDebe]) mock.mockResolvedValue({ id: 'e1' })
      const actor = { staffId: 'persona-1', ...SIN_NADA }
      const bien = await corregir({ ...CORRECCION, dueOn: '2099-03-01' })
      expect([bien.status, bien.body]).toEqual([200, { id: 'e1' }])
      expect((await corregir({ ...CORRECCION, actualAmount: 0 })).status).toBe(200)
      const llega = { ...CORRECCION, seenAmount: new Prisma.Decimal('500.1'), actualAmount: new Prisma.Decimal('300.1') }
      expect(mockCorregir.mock.calls).toEqual([
        ['v1', 'e1', 'p1', { ...llega, dueOn: '2099-03-01' }, actor],
        ['v1', 'e1', 'p1', { ...llega, actualAmount: new Prisma.Decimal(0) }, actor],
      ])
      expect((await debe({ expectedVersion: 3, dueOn: '2099-03-01' })).body).toEqual({ id: 'e1' })
      expect(mockTodaviaLoDebe.mock.calls).toEqual([['v1', 'e1', 'r1', { expectedVersion: 3, dueOn: '2099-03-01' }, actor]])
    })

    it.each<[string, object, string]>([
      ['sin llave', { moneyKey: undefined }, 'Falta el dato «moneyKey»'],
      ['un importe negativo', { actualAmount: -5 }, 'Cuánto entró va de 0 a 99,999,999 y lleva hasta 2 decimales'],
      ['medio centavo', { actualAmount: 1.005 }, 'Cuánto entró va de 0 a 99,999,999 y lleva hasta 2 decimales'],
      ['sin lo que se veía', { seenAmount: undefined }, 'Falta lo que decía el abono'],
      ['un día que no existe', { dueOn: '2026-02-30' }, 'El día en que lo paga no es una fecha válida'],
      ['escogiendo su caja', { cashRegister: 'PRINCIPAL' }, 'Hay un campo que no se esperaba'],
    ])('corregir %s → 400 antes de revisar el permiso', async (_que, cambio, mensaje) => {
      const r = await corregir({ ...CORRECCION, ...cambio })
      expect([r.status, r.body.message]).toEqual([400, expect.stringContaining(mensaje)])
      expect(mockPermisos).toEqual([])
      expect(mockCorregir).not.toHaveBeenCalled()
    })

    it('«Todavía lo debe» sin su versión, o con un importe → 400', async () => {
      for (const cuerpo of [{}, { expectedVersion: 1, amount: 50 }, { expectedVersion: 1, dueOn: 'hoy' }])
        expect((await debe(cuerpo)).status).toBe(400)
      expect(mockPermisos).toEqual([])
      expect(mockTodaviaLoDebe).not.toHaveBeenCalled()
    })
  })

  describe('lo recibido antes de usar Avoqado', () => {
    const cambiar = (cuerpo: object) => request(app).put(`${B}/e1/received-before`).send(cuerpo)

    it.each([false, true])('en el alta llega con su permiso de devolver: %s', async devolver => {
      mockTienePermiso.mockImplementation(async (_, permiso) => permiso === 'work-orders:refund' && devolver)
      mockCrear.mockResolvedValue({ id: 'e1' })
      const pedido = { ...ALTA, receivedBefore: 300.1 }
      expect((await request(app).post(B).send(pedido)).status).toBe(201)
      expect(mockCrear).toHaveBeenCalledWith('v1', pedido, { staffId: 'persona-1', ...SIN_NADA, devolver })
    })

    it('corregirlo llega con los pesos exactos; que no fuera nada, también se vale', async () => {
      mockTienePermiso.mockResolvedValue(false)
      mockLoDeAntes.mockResolvedValue({ id: 'e1' })
      const bien = await cambiar({ expectedVersion: 3, amount: 300.1 })
      expect([bien.status, bien.body]).toEqual([200, { id: 'e1' }])
      expect((await cambiar({ expectedVersion: 3, amount: 0 })).status).toBe(200)
      const actor = { staffId: 'persona-1', ...SIN_NADA }
      expect(mockLoDeAntes.mock.calls).toEqual(
        ['300.1', 0].map(amount => ['v1', 'e1', { expectedVersion: 3, amount: new Prisma.Decimal(amount) }, actor]),
      )
    })

    it('mal formado, o con algo de más → 400 antes de revisar el permiso', async () => {
      const DE_0 = 'Lo recibido antes va de 0 a 99,999,999 y lleva hasta 2 decimales'
      for (const [cambio, mensaje] of [
        [{ amount: -1 }, DE_0],
        [{ amount: 1.005 }, DE_0],
        [{ amount: undefined }, 'Falta lo recibido antes'],
        [{ expectedVersion: undefined }, 'Falta el dato «expectedVersion»'],
        [{ devolver: true }, 'Hay un campo que no se esperaba'],
      ] as const) {
        const r = await cambiar({ expectedVersion: 3, amount: 300, ...cambio })
        expect([r.status, r.body.message]).toEqual([400, expect.stringContaining(mensaje)])
      }
      const enElAlta = await request(app)
        .post(B)
        .send({ ...ALTA, receivedBefore: 1.005 })
      expect([enElAlta.status, enElAlta.body.message]).toEqual([400, expect.stringContaining(DE_0)])
      expect(mockPermisos).toEqual([])
      expect([mockLoDeAntes, mockCrear].flatMap(m => m.mock.calls)).toEqual([])
    })
  })

  describe('mandar a la terminal y quitarlo', () => {
    const mandar = (cuerpo: object) => request(app).post(`${B}/e1/terminal`).send(cuerpo)
    const VISTO = { expectedVersion: 3, expectedRemaining: 700.1 }
    const actor = { staffId: 'persona-1', ...SIN_NADA }

    it('mandar llega con los pesos exactos, y quitar no pide nada', async () => {
      mockTienePermiso.mockResolvedValue(false)
      for (const mock of [mockALaTerminal, mockDeLaTerminal]) mock.mockResolvedValue({ id: 'e1' })
      const bien = await mandar(VISTO)
      expect([bien.status, bien.body]).toEqual([200, { id: 'e1' }])
      const pedido = { expectedVersion: 3, expectedRemaining: new Prisma.Decimal('700.1') }
      expect(mockALaTerminal.mock.calls).toEqual([['v1', 'e1', pedido, actor]])
      const quitar = await request(app).post(`${B}/e1/terminal/remove`)
      expect([quitar.status, quitar.body]).toEqual([200, { id: 'e1' }])
      expect(mockDeLaTerminal.mock.calls).toEqual([['v1', 'e1', actor]])
    })

    it.each<[string, object, string]>([
      ['sin la versión', { expectedVersion: undefined }, 'Falta el dato «expectedVersion»'],
      ['sin lo que se veía', { expectedRemaining: undefined }, 'Falta lo que falta'],
      ['con medio centavo', { expectedRemaining: 1.005 }, 'Lo que falta va de 0 a 99,999,999 y lleva hasta 2 decimales'],
      ['escogiendo la terminal', { terminalId: 't1' }, 'Hay un campo que no se esperaba'],
    ])('mandar %s → 400 antes de revisar el permiso', async (_que, cambio, mensaje) => {
      const r = await mandar({ ...VISTO, ...cambio })
      expect([r.status, r.body.message]).toEqual([400, expect.stringContaining(mensaje)])
      expect(mockPermisos).toEqual([])
      expect(mockALaTerminal).not.toHaveBeenCalled()
    })
  })

  describe('entregar, deshacerlo, perdonar y cancelar', () => {
    const mandar = (ruta: string, cuerpo: object) => request(app).post(`${B}/e1/${ruta}`).send(cuerpo)
    const PIDE = {
      deliver: { expectedVersion: 3, expectedRemaining: 700.1 },
      'undo-delivery': { expectedVersion: 3 },
      forgive: { expectedVersion: 3, amount: 700.1, reason: 'Cliente de siempre' },
      cancel: { expectedVersion: 3, reason: 'Ya no' },
    }

    it.each([false, true])('entregar llega con los pesos exactos y si esta persona puede fiar: %s', async fiar => {
      mockTienePermiso.mockImplementation(async (_, permiso) => permiso === 'work-orders:credit' && fiar)
      mockEntregar.mockResolvedValue({ id: 'e1' })
      const bien = await mandar('deliver', { ...PIDE.deliver, dueOn: '2099-03-01' })
      expect([bien.status, bien.body]).toEqual([200, { id: 'e1' }])
      expect((await mandar('deliver', { ...PIDE.deliver, expectedRemaining: 0 })).status).toBe(200)
      const actor = { staffId: 'persona-1', ...SIN_NADA, fiar }
      expect(mockEntregar.mock.calls).toEqual([
        ['v1', 'e1', { expectedVersion: 3, expectedRemaining: new Prisma.Decimal('700.1'), dueOn: '2099-03-01' }, actor],
        ['v1', 'e1', { expectedVersion: 3, expectedRemaining: new Prisma.Decimal(0) }, actor],
      ])
    })

    it.each([false, true])('cancelar llega con lo que se queda el negocio y si esta persona puede devolver: %s', async devolver => {
      mockTienePermiso.mockImplementation(
        async (_, permiso) => permiso === 'work-orders:manage' || (permiso === 'work-orders:refund' && devolver),
      )
      mockCancelar.mockResolvedValue({ id: 'e1' })
      const bien = await mandar('cancel', { ...PIDE.cancel, reason: ' Ya no ', keep: 200.1 })
      expect([bien.status, bien.body]).toEqual([200, { id: 'e1' }])
      // Sin decirlo, el negocio no se queda con nada.
      expect((await mandar('cancel', PIDE.cancel)).status).toBe(200)
      const actor = { staffId: 'persona-1', ...SIN_NADA, verLiga: true, devolver }
      expect(mockCancelar.mock.calls).toEqual(
        ['200.1', 0].map(keep => ['v1', 'e1', { ...PIDE.cancel, keep: new Prisma.Decimal(keep) }, actor]),
      )
    })

    it('deshacer y perdonar llegan a su servicio', async () => {
      mockTienePermiso.mockResolvedValue(false)
      for (const mock of [mockDeshacer, mockPerdonar]) mock.mockResolvedValue({ id: 'e1' })
      const actor = { staffId: 'persona-1', ...SIN_NADA }
      expect((await mandar('undo-delivery', PIDE['undo-delivery'])).body).toEqual({ id: 'e1' })
      expect(mockDeshacer.mock.calls).toEqual([['v1', 'e1', { expectedVersion: 3 }, actor]])
      expect((await mandar('forgive', { ...PIDE.forgive, reason: ' Cliente de siempre ' })).body).toEqual({ id: 'e1' })
      expect(mockPerdonar.mock.calls).toEqual([['v1', 'e1', { ...PIDE.forgive, amount: new Prisma.Decimal('700.1') }, actor]])
    })

    it.each<[keyof typeof PIDE, string, object, string]>([
      ['deliver', 'sin la versión', { expectedVersion: undefined }, 'Falta el dato «expectedVersion»'],
      ['deliver', 'sin lo que se veía', { expectedRemaining: undefined }, 'Falta lo que falta'],
      ['deliver', 'con un día que no existe', { dueOn: '2026-02-30' }, 'El día en que lo paga no es una fecha válida'],
      ['deliver', 'diciendo que puede fiar', { fiar: true }, 'Hay un campo que no se esperaba'],
      ['undo-delivery', 'con algo de más', { dueOn: '2099-03-01' }, 'Hay un campo que no se esperaba'],
      ['forgive', 'de $0', { amount: 0 }, 'El importe debe ser mayor a 0'],
      ['forgive', 'de medio centavo', { amount: 1.005 }, 'El importe va de 0 a 99,999,999 y lleva hasta 2 decimales'],
      ['forgive', 'sin decir por qué', { reason: ' ' }, 'Escribe por qué se lo perdonas'],
      ['cancel', 'sin decir por qué', { reason: ' ' }, 'Escribe por qué se cancela'],
      ['cancel', 'quedándose con medio centavo', { keep: 1.005 }, 'Lo que se queda el negocio va de 0 a 99,999,999'],
      ['cancel', 'quedándose con menos de $0', { keep: -1 }, 'Lo que se queda el negocio va de 0 a 99,999,999'],
      ['cancel', 'diciendo que puede devolver', { devolver: true }, 'Hay un campo que no se esperaba'],
    ])('%s %s → 400 antes de revisar el permiso', async (ruta, _que, cambio, mensaje) => {
      const r = await mandar(ruta, { ...PIDE[ruta], ...cambio })
      expect([r.status, r.body.message]).toEqual([400, expect.stringContaining(mensaje)])
      expect(mockPermisos).toEqual([])
      expect([mockEntregar, mockDeshacer, mockPerdonar, mockCancelar].flatMap(m => m.mock.calls)).toEqual([])
    })
  })

  describe('«Ya la facturó tu contador»', () => {
    const marcar = (cuerpo: object) => request(app).put(`${B}/e1/accounts/o1/invoiced-outside`).send(cuerpo)

    it.each([true, false])('llega a su servicio con la función y el permiso de «Facturar», y el de ver la ficha: %s', async outside => {
      mockFuncion.mockReturnValue(true)
      mockTienePermiso.mockResolvedValue(false)
      mockPorFuera.mockResolvedValue({ id: 'e1' })
      const r = await marcar({ outside })
      expect([r.status, r.body]).toEqual([200, { id: 'e1' }])
      expect(mockPorFuera.mock.calls).toEqual([['v1', 'e1', 'o1', { outside }, { staffId: 'persona-1', ...SIN_NADA }]])
      // Como en «Facturar», la función se revisa antes que el permiso.
      expect([mockFuncion.mock.calls, mockPermisos]).toEqual([[['CFDI', []]], ['work-orders:read', 'cfdi:issue']])
    })

    it('sin la función o sin el permiso → 403, y no llega', async () => {
      mockFuncion.mockReturnValue(false)
      expect((await marcar({ outside: true })).status).toBe(403)
      mockFuncion.mockReturnValue(true)
      mockSinPermiso = true
      expect((await marcar({ outside: true })).status).toBe(403)
      expect(mockPorFuera).not.toHaveBeenCalled()
    })

    it('mal formada → 400 antes de revisar la función y el permiso', async () => {
      for (const mal of [{}, { outside: null }, { outside: 'true' }, { outside: true, expectedVersion: 1 }])
        expect((await marcar(mal)).status).toBe(400)
      expect([mockFuncion.mock.calls, mockPermisos, mockPorFuera.mock.calls]).toEqual([[], [], []])
    })
  })

  it('un borrador mal formado → 400 antes de revisar el permiso', async () => {
    const draft = { ...BORRADOR, validUntil: '2026-02-30' }
    const intentos = [
      await request(app)
        .post(B)
        .send({ ...ALTA, draft }),
      await request(app).put(`${B}/e1/draft`).send({ expectedVersion: 1, draft }),
      await request(app).post(`${B}/e1/discard-change`).send({}),
    ]
    expect(intentos.map(r => r.status)).toEqual([400, 400, 400])
    expect(intentos[0].body.message).toContain('La vigencia no es una fecha válida')
    expect(mockPermisos).toEqual([])
    expect([mockCrear, mockGuardarBorrador, mockQuitar].flatMap(m => m.mock.calls)).toEqual([])
  })

  it.each<[string, Record<string, unknown>, string]>([
    ['un campo de más', { presets: [] }, 'Hay un campo que no se esperaba'],
    ['un anticipo mayor a 100', { depositPercent: 101 }, 'El anticipo va de 0 a 100'],
    ['un anticipo con tres decimales', { depositPercent: 33.333 }, 'El anticipo lleva hasta 2 decimales'],
    ['una etapa sin nombre', { stages: [{ name: '  ' }] }, 'Escribe el nombre de cada etapa'],
    ['una clave del SAT incompleta', { satProductKey: '123' }, 'La clave de producto SAT debe tener 8 dígitos'],
  ])('%s → 400 antes de revisar el permiso', async (_que, cambio, mensaje) => {
    const r = await request(app)
      .put(`${B}/settings`)
      .send({ ...AJUSTES, ...cambio })
    expect(r.status).toBe(400)
    expect(r.body.message).toContain(mensaje)
    expect(mockPermisos).toEqual([])
    expect(mockGuardar).not.toHaveBeenCalled()
  })

  describe('fotos de una pieza', () => {
    const LLAVE = '22222222-2222-4222-8222-222222222222'
    const TOPE = 8 * 1024 * 1024
    const ruta = `${B}/e1/items/p1/photos`
    const actor = { staffId: 'persona-1', ...SIN_NADA }
    const subir = (foto: Buffer, campos: Record<string, string> = { clientKey: LLAVE }, campo = 'photo') => {
      const peticion = request(app).post(ruta)
      for (const [nombre, valor] of Object.entries(campos)) peticion.field(nombre, valor)
      return peticion.attach(campo, foto, 'foto.jpg')
    }
    beforeEach(() => {
      mockTienePermiso.mockResolvedValue(false)
      mockSubirFoto.mockResolvedValue({ photoId: 'f1' })
    })

    it('sube: 200 con su photoId', async () => {
      const r = await subir(Buffer.from('foto'))
      expect([r.status, r.body]).toEqual([200, { photoId: 'f1' }])
      expect(mockSubirFoto.mock.calls).toEqual([['v1', 'e1', 'p1', { clientKey: LLAVE, buffer: Buffer.from('foto') }, actor]])
    })

    it('8 MB exactos pasan; un byte más → 400', async () => {
      const justa = await subir(Buffer.alloc(TOPE))
      expect(justa.status).toBe(200)
      expect(mockSubirFoto.mock.calls[0][3].buffer).toHaveLength(TOPE)
      const pesada = await subir(Buffer.alloc(TOPE + 1))
      expect([pesada.status, pesada.body.message]).toEqual([400, 'La foto pesa más de 8 MB.'])
      expect(mockSubirFoto).toHaveBeenCalledTimes(1)
    })

    it('sin permiso → 403 antes de leer el archivo', async () => {
      mockSinPermiso = true
      // Ese campo no se espera: si el archivo se hubiera leído, contestaría 400.
      const r = await subir(Buffer.from('foto'), {}, 'otra')
      expect(r.status).toBe(403)
      expect(mockPermisos).toEqual(['work-orders:manage'])
      expect(mockSubirFoto).not.toHaveBeenCalled()
    })

    it('sin archivo llega vacía al servicio, que contesta que falta la foto', async () => {
      await request(app).post(ruta).field('clientKey', LLAVE)
      await request(app).post(ruta).send({ clientKey: LLAVE })
      expect(mockSubirFoto.mock.calls.map(c => c[3])).toEqual(Array(2).fill({ clientKey: LLAVE, buffer: Buffer.alloc(0) }))
    })

    it('dos archivos, otro campo, un dato de más o el envío cortado → 400, nunca 500', async () => {
      const cortado = request(app)
        .post(ruta)
        .set('Content-Type', 'multipart/form-data; boundary=X')
        .send('--X\r\nContent-Disposition: form-data; name="photo"; filename="a.jpg"\r\n\r\nabc')
      const intentos = [
        await subir(Buffer.from('a')).attach('photo', Buffer.from('b'), 'b.jpg'),
        await subir(Buffer.from('a'), { clientKey: LLAVE }, 'otra'),
        await subir(Buffer.from('a'), { clientKey: LLAVE, itemId: 'otra' }),
        await subir(Buffer.from('a'), { clientKey: 'x'.repeat(2000) }),
        await cortado,
      ]
      expect(intentos.map(r => [r.status, r.body.message])).toEqual(Array(5).fill([400, 'No se pudo leer la foto. Vuelve a subirla.']))
      expect(mockSubirFoto).not.toHaveBeenCalled()
    })

    it.each([{}, { clientKey: 'no-es-uuid' }, { itemId: 'otra' }])('llave mal formada (%j) → 400', async campos => {
      const r = await subir(Buffer.from('foto'), campos as Record<string, string>)
      expect(r.status).toBe(400)
      expect(r.body.message).toContain('Error de validación')
      expect(mockSubirFoto).not.toHaveBeenCalled()
    })

    it('borrar llega a su servicio con la versión como número, y mal formada → 400 antes de revisar el permiso', async () => {
      mockBorrarFoto.mockResolvedValue({ version: 4 })
      const bien = await request(app).delete(`${B}/e1/photos/f1?expectedVersion=3`)
      expect([bien.status, bien.body]).toEqual([200, { version: 4 }])
      expect(mockBorrarFoto.mock.calls).toEqual([['v1', 'e1', 'f1', 3, actor]])

      mockPermisos.length = 0
      for (const query of [
        '',
        '?expectedVersion=',
        '?expectedVersion=-1',
        '?expectedVersion=1.5',
        '?expectedVersion=3&expectedVersion=4',
      ]) {
        const r = await request(app).delete(`${B}/e1/photos/f1${query}`)
        expect([query, r.status]).toEqual([query, 400])
      }
      expect(mockPermisos).toEqual([])
      expect(mockBorrarFoto).toHaveBeenCalledTimes(1)
    })
  })

  it('lo que se deja en blanco se guarda vacío', async () => {
    mockGuardar.mockResolvedValue({})
    await request(app)
      .put(`${B}/settings`)
      .send({ ...AJUSTES, terms: '  ', howToPay: '', contactPhone: ' ', satProductKey: '', satUnitKey: ' ' })
    expect(mockGuardar.mock.calls[0][1]).toMatchObject({
      terms: null,
      howToPay: null,
      contactPhone: null,
      satProductKey: null,
      satUnitKey: null,
    })
  })
})
