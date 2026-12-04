// tests/unit/services/online-ordering/alLlegar/yaLlego.service.test.ts
/**
 * Pedir sin caja prendida (F12, pedazos 4b y 4c1): «Ya llegó». La caja convierte el pedido guardado en el folio normal de pagar en
 * caja de «Nadie». Aquí: lo que `yaLlego` le pasa a la creación de la cuenta, los desenlaces, la prueba revertida de `CAMBIO_DE_TOTAL`
 * y lo de después del commit. Los candados reales, las carreras y el dinero en la base viven en
 * `tests/integration/online-ordering/alLlegar.yaLlego.integration.test.ts`.
 */
import { Prisma } from '@prisma/client'
import { prismaMock } from '@tests/__helpers__/setup'
import AppError, { BadRequestError, ForbiddenError, NotFoundError, ServiceUnavailableError } from '@/errors/AppError'

jest.mock('@/services/online-ordering/order.service', () => ({
  __esModule: true,
  prepararPedido: jest.fn(),
  crearCuentaEnTx: jest.fn(),
  lockKey: jest.fn(),
  lockAdmission: jest.fn(),
  toQuoteSnapshot: jest.fn((q: unknown) => ({ deLaCotizacion: q })),
  emitOnlineOrderCreated: jest.fn(),
  // La real (pura): se carga al llamarla para no cerrar el ciclo al armar este doble.
  eleccionNormalizada: (e: unknown) => jest.requireActual('@/services/online-ordering/order.service').eleccionNormalizada(e),
}))
jest.mock('@/middlewares/resolveOperationalVenueBySlug.middleware', () => ({ __esModule: true, assertOperationalVenue: jest.fn() }))
jest.mock('@/middlewares/requirePublicVenueFeatureStrict.middleware', () => ({ __esModule: true, assertOrderingPlan: jest.fn() }))
jest.mock('@/services/online-ordering/folios.service', () => ({
  __esModule: true,
  prepararCierreEnCero: jest.fn(),
  cerrarFolioEnCeroEnTx: jest.fn(),
  trasCerrarFolioEnCero: jest.fn(),
}))
jest.mock('@/services/online-ordering/cortesiaDeFolio', () => ({ __esModule: true, despertarPasesTrasCommit: jest.fn() }))
jest.mock('@/services/online-ordering/beneficios.service', () => ({
  __esModule: true,
  BENEFIT_UNAVAILABLE: 'BENEFIT_UNAVAILABLE',
  aplicarBeneficiosEnTx: jest.fn(),
  cotizarConBeneficios: jest.fn(),
}))
jest.mock('@/communication/sockets/managers/socketManager', () => ({ __esModule: true, socketManager: { broadcastToVenue: jest.fn() } }))

import { crearCuentaEnTx, emitOnlineOrderCreated, lockAdmission, lockKey, prepararPedido } from '@/services/online-ordering/order.service'
import { assertOperationalVenue } from '@/middlewares/resolveOperationalVenueBySlug.middleware'
import { assertOrderingPlan } from '@/middlewares/requirePublicVenueFeatureStrict.middleware'
import { prepararCierreEnCero, trasCerrarFolioEnCero } from '@/services/online-ordering/folios.service'
import { despertarPasesTrasCommit } from '@/services/online-ordering/cortesiaDeFolio'
import { socketManager } from '@/communication/sockets/managers/socketManager'
import { yaLlego } from '@/services/online-ordering/alLlegar/yaLlego.service'

const D = (v: string) => new Prisma.Decimal(v)
const VENUE = 'cmiyallego0venue000000001'
const GUARDADO = 'cmiyallego0guard000000001'
const ORDER = 'cmiyallego0order000000001'
const CLIENTA = 'cmiyallego0client00000001'
const STAFF = 'cmiyallego0staff000000001'
const PREMIO = 'cmiyallego0premio00000001'
const P1 = 'cmiyallego0prod1000000001'
const P2 = 'cmiyallego0prod2000000001'
const TEL = '+525500000001'
const FOLIO = '042'
const TOKEN = 't'.repeat(32)
const HUELLA = 'h'.repeat(64)
/** Guardado el miércoles a las 22:00 de CDMX; la clienta llega el jueves a las 10:00; el vale vence el jueves a las 21:00. */
const NOCHE = new Date('2026-12-03T04:00:00.000Z')
const LLEGA = new Date('2026-12-03T16:00:00.000Z')
const VALE_HASTA = new Date('2026-12-04T03:00:00.000Z')
const TREINTA_MIN = 30 * 60_000

const REQUEST = {
  items: [
    { productId: P1, quantity: 2 },
    { productId: P2, quantity: 1 },
  ],
  expectedTotal: '206.00',
  customer: { name: 'La clienta', phone: TEL, email: null },
  note: 'sin cebolla',
  channel: 'QR',
  whatsappConsent: true,
  beneficios: { premioId: PREMIO, puntos: 50, cupon: 'HOLA' },
}
const guardado = (extra: Record<string, unknown> = {}) => ({
  id: GUARDADO,
  venueId: VENUE,
  folio: FOLIO,
  trackingToken: TOKEN,
  idempotencyKey: 'g'.repeat(32),
  requestHash: HUELLA,
  request: REQUEST,
  total: D('206.00'),
  verifiedPhone: TEL,
  customerId: CLIENTA,
  valeHasta: VALE_HASTA,
  abrimos: null,
  status: 'GUARDADO',
  orderId: null,
  llegoAt: null,
  cerradoAt: null,
  createdAt: NOCHE,
  updatedAt: NOCHE,
  ...extra,
})
const QUOTE = { ok: true, issues: [], lines: [], subtotal: D('206.00'), total: D('206.00') }
const CIERRE = { marcarCocina: false, minutes: 15 }

type Cuenta = { validarTotal: (t: Prisma.Decimal) => void; [k: string]: unknown }
/** La creación de verdad (`writeOnlineOrderInTx`) decide R2 con `validarTotal` antes de escribir el pedido en línea. */
const nace =
  (total: string, extra: Record<string, unknown> = {}) =>
  async (_tx: unknown, cuenta: Cuenta) => {
    cuenta.validarTotal(D(total))
    return {
      orderId: ORDER,
      onlineOrderId: 'cmiyallego0online0000001',
      total: D(total),
      premio: false,
      cerrado: null,
      porEntregar: false,
      ...extra,
    }
  }
const llamar = (extra: Record<string, unknown> = {}) =>
  yaLlego({ venueId: VENUE, guardadoId: GUARDADO, staffId: STAFF, now: LLEGA, ...extra })
const cuentaPasada = () => (crearCuentaEnTx as jest.Mock).mock.calls[0][1]
const sinEscribir = () => {
  expect(prismaMock.onlineOrderGuardado.update).not.toHaveBeenCalled()
  expect(prismaMock.activityLog.create).not.toHaveBeenCalled()
  expect(trasCerrarFolioEnCero).not.toHaveBeenCalled()
  expect(despertarPasesTrasCommit).not.toHaveBeenCalled()
}
/** Bajo candado se lee la fila otra vez: la primera lectura (sin candado) devuelve `antes`; la de adentro, `adentro`. */
const leeYLuego = (antes: Record<string, unknown>, adentro: Record<string, unknown>) => {
  prismaMock.onlineOrderGuardado.findFirst.mockResolvedValueOnce(guardado(antes)).mockResolvedValue(guardado(adentro))
}
type Beneficio = 'CUPON' | 'PREMIO' | 'PUNTOS'
/** El canje estricto de un beneficio ELEGIDO que ya no se puede (beneficios.service: `comoNoDisponible`, siempre con `cual`). */
const falla = (cual: Beneficio) => async () => {
  throw new AppError('Uno de tus beneficios ya no está disponible.', 409, true, 'BENEFIT_UNAVAILABLE', { cual })
}
/** Cada llamada a la creación, en orden: la primera es el intento real; las siguientes, las vueltas de la prueba revertida. */
const vueltas = (...creaciones: Array<(tx: unknown, cuenta: Cuenta) => Promise<unknown>>) => {
  const crear = (crearCuentaEnTx as jest.Mock).mockReset()
  for (const c of creaciones) crear.mockImplementationOnce(c)
}
const llamadas = () => (crearCuentaEnTx as jest.Mock).mock.calls
const eleccionEn = (n: number) => llamadas()[n][1].beneficios?.eleccion
const forUpdates = () =>
  prismaMock.$queryRaw.mock.calls.flatMap((c: unknown[], i: number) =>
    (c[0] as string[]).join('?').includes('FOR UPDATE') ? [prismaMock.$queryRaw.mock.invocationCallOrder[i]] : [],
  )
const TODOS = { premioId: PREMIO, puntos: 50, cupon: 'HOLA' }

beforeEach(() => {
  for (const m of [
    prepararPedido,
    crearCuentaEnTx,
    assertOperationalVenue,
    assertOrderingPlan,
    prepararCierreEnCero,
    trasCerrarFolioEnCero,
    despertarPasesTrasCommit,
    prismaMock.onlineOrderGuardado.findFirst,
    prismaMock.onlineOrderGuardado.update,
    prismaMock.order.findFirst,
    prismaMock.product.findMany,
    prismaMock.activityLog.create,
  ])
    (m as jest.Mock).mockReset()
  ;(assertOperationalVenue as jest.Mock).mockResolvedValue(undefined)
  ;(assertOrderingPlan as jest.Mock).mockResolvedValue(undefined)
  ;(prepararPedido as jest.Mock).mockResolvedValue(QUOTE)
  ;(prepararCierreEnCero as jest.Mock).mockResolvedValue(CIERRE)
  ;(crearCuentaEnTx as jest.Mock).mockImplementation(nace('206.00'))
  prismaMock.onlineOrderGuardado.findFirst.mockResolvedValue(guardado())
  prismaMock.onlineOrderGuardado.update.mockResolvedValue({})
  prismaMock.activityLog.create.mockResolvedValue({})
})

describe('yaLlego: la caja convierte el pedido guardado en el folio normal', () => {
  it('crea el folio normal de 30 min con el mismo folio, token y huella, para pagar en caja y sin aceptación', async () => {
    const r = await llamar()

    expect(r).toEqual({ outcome: 'OK', orderId: ORDER, folio: FOLIO, pagado: false, estadoFolio: 'POR_PAGAR' })
    expect(prepararPedido).toHaveBeenCalledWith({ venueId: VENUE, items: REQUEST.items, now: LLEGA }, { modoCaja: true })
    expect(crearCuentaEnTx).toHaveBeenCalledTimes(1)
    const [tx, cuenta, opciones] = (crearCuentaEnTx as jest.Mock).mock.calls[0]
    expect(tx).toBe(prismaMock)
    expect(cuenta).toEqual({
      venueId: VENUE,
      externalId: `guardado:${GUARDADO}`,
      orderNumber: FOLIO,
      quote: { deLaCotizacion: QUOTE },
      customer: { name: 'La clienta', phone: TEL, email: null },
      customerId: CLIENTA,
      note: 'sin cebolla',
      paymentMode: 'PAY_AT_PICKUP',
      trackingToken: TOKEN,
      requestHash: HUELLA,
      acceptDeadlineAt: new Date(LLEGA.getTime() + TREINTA_MIN),
      whatsappConsent: true,
      requiresAcceptance: false,
      channel: 'QR',
      beneficios: { customerId: CLIENTA, eleccion: { premioId: PREMIO, puntos: 50, cupon: 'HOLA' } },
      validarTotal: expect.any(Function),
    })
    expect(opciones).toEqual({ cierreEnCero: CIERRE, reloj: expect.any(Function) })
    expect(opciones.reloj()).toEqual(LLEGA)
  })

  it('nace: GUARDADO → LLEGO con su hora y su cuenta, y la bitácora con el staffId en la misma transacción', async () => {
    await llamar()

    expect(prismaMock.onlineOrderGuardado.update).toHaveBeenCalledWith({
      where: { id: GUARDADO },
      data: { status: 'LLEGO', llegoAt: LLEGA, orderId: ORDER },
    })
    expect(prismaMock.activityLog.create).toHaveBeenCalledWith({
      data: {
        action: 'ONLINE_ORDER_ARRIVED',
        entity: 'OnlineOrderGuardado',
        entityId: GUARDADO,
        staffId: STAFF,
        venueId: VENUE,
        data: { folio: FOLIO, orderId: ORDER, total: '206.00' },
      },
    })
    // Todo dentro de la única transacción, después de crear la cuenta.
    expect(prismaMock.$transaction).toHaveBeenCalledTimes(1)
    const creada = (crearCuentaEnTx as jest.Mock).mock.invocationCallOrder[0]
    expect(prismaMock.onlineOrderGuardado.update.mock.invocationCallOrder[0]).toBeGreaterThan(creada)
    expect(prismaMock.activityLog.create.mock.invocationCallOrder[0]).toBeGreaterThan(creada)
  })

  it('candados: llave guardado:<id> → admisión → FOR UPDATE del guardado → relectura; lo que no necesita candado va antes', async () => {
    await llamar()

    expect(lockKey).toHaveBeenCalledWith(prismaMock, VENUE, `guardado:${GUARDADO}`)
    expect(lockAdmission).toHaveBeenCalledWith(prismaMock, VENUE)
    const forUpdate = prismaMock.$queryRaw.mock.calls.find((c: unknown[]) => (c[0] as string[]).join('?').includes('FOR UPDATE'))
    expect((forUpdate[0] as string[]).join('?')).toMatch(/FROM "OnlineOrderGuardado" WHERE id = \? AND "venueId" = \? FOR UPDATE/)
    expect(forUpdate.slice(1)).toEqual([GUARDADO, VENUE])
    const forUpdateEn = prismaMock.$queryRaw.mock.invocationCallOrder[prismaMock.$queryRaw.mock.calls.indexOf(forUpdate)]
    const orden = [
      (assertOperationalVenue as jest.Mock).mock.invocationCallOrder[0],
      (assertOrderingPlan as jest.Mock).mock.invocationCallOrder[0],
      (prepararPedido as jest.Mock).mock.invocationCallOrder[0],
      (prepararCierreEnCero as jest.Mock).mock.invocationCallOrder[0],
      (lockKey as jest.Mock).mock.invocationCallOrder[0],
      (lockAdmission as jest.Mock).mock.invocationCallOrder[0],
      forUpdateEn,
      prismaMock.onlineOrderGuardado.findFirst.mock.invocationCallOrder[1],
      (crearCuentaEnTx as jest.Mock).mock.invocationCallOrder[0],
    ]
    expect([...orden].sort((a, b) => a - b)).toEqual(orden)
    expect(prismaMock.onlineOrderGuardado.findFirst).toHaveBeenNthCalledWith(2, { where: { id: GUARDADO, venueId: VENUE } })
  })

  it('después del commit no se emite ORDER_CREATED (un folio por pagar de «Nadie» no se anuncia) ni nada del cierre en $0', async () => {
    await llamar()

    expect(emitOnlineOrderCreated).not.toHaveBeenCalled()
    expect(socketManager.broadcastToVenue).not.toHaveBeenCalled()
    expect(trasCerrarFolioEnCero).not.toHaveBeenCalled()
    expect(despertarPasesTrasCommit).not.toHaveBeenCalled()
  })

  it('un guardado que no es de este negocio (o no existe): 404 sin abrir transacción', async () => {
    prismaMock.onlineOrderGuardado.findFirst.mockReset().mockResolvedValue(null)

    await expect(llamar()).rejects.toBeInstanceOf(NotFoundError)
    expect(prismaMock.onlineOrderGuardado.findFirst).toHaveBeenCalledWith({ where: { id: GUARDADO, venueId: VENUE } })
    expect(prismaMock.$transaction).not.toHaveBeenCalled()
  })
})

describe('yaLlego: el guardado que ya no espera', () => {
  it.each([
    ['por pagar', { status: 'PENDING', paymentStatus: 'PENDING', onlineOrder: { status: 'PENDING_ACCEPTANCE' } }, 'POR_PAGAR'],
    ['con un abono', { status: 'PENDING', paymentStatus: 'PARTIAL', onlineOrder: { status: 'PENDING_ACCEPTANCE' } }, 'POR_PAGAR'],
    [
      'cobrada antes de pasar a Por entregar',
      { status: 'COMPLETED', paymentStatus: 'PAID', onlineOrder: { status: 'PENDING_ACCEPTANCE' } },
      'POR_ENTREGAR',
    ],
    ['aceptada', { status: 'CONFIRMED', paymentStatus: 'PAID', onlineOrder: { status: 'ACCEPTED' } }, 'POR_ENTREGAR'],
    ['lista', { status: 'READY', paymentStatus: 'PAID', onlineOrder: { status: 'READY' } }, 'POR_ENTREGAR'],
    ['entregada', { status: 'COMPLETED', paymentStatus: 'PAID', onlineOrder: { status: 'COMPLETED' } }, 'ENTREGADO'],
    ['vencida sin cobro', { status: 'CANCELLED', paymentStatus: 'PENDING', onlineOrder: { status: 'EXPIRED' } }, 'CANCELADO'],
    [
      'cancelada por la clienta',
      { status: 'CANCELLED', paymentStatus: 'PENDING', onlineOrder: { status: 'CANCELLED_BY_CUSTOMER' } },
      'CANCELADO',
    ],
    ['cancelada en la caja', { status: 'CANCELLED', paymentStatus: 'PENDING', onlineOrder: { status: 'CANCELLED_BY_STAFF' } }, 'CANCELADO'],
    ['borrada', { status: 'DELETED', paymentStatus: 'PENDING', onlineOrder: { status: 'PENDING_ACCEPTANCE' } }, 'CANCELADO'],
    ['que ya no existe', null, 'CANCELADO'],
  ])('ya llegó (%s): YA_LLEGO con su cuenta y su estadoFolio, sin preparar ni tomar candados', async (_caso, cuenta, estado) => {
    prismaMock.onlineOrderGuardado.findFirst.mockResolvedValue(guardado({ status: 'LLEGO', orderId: ORDER, llegoAt: LLEGA }))
    prismaMock.order.findFirst.mockResolvedValue(cuenta)

    const r = await llamar()

    expect(r).toEqual({ outcome: 'YA_LLEGO', orderId: ORDER, folio: FOLIO, estadoFolio: estado })
    expect(prismaMock.order.findFirst).toHaveBeenCalledWith({
      where: { id: ORDER, venueId: VENUE },
      select: { status: true, paymentStatus: true, onlineOrder: { select: { status: true } } },
    })
    expect(prepararPedido).not.toHaveBeenCalled()
    expect(prismaMock.$transaction).not.toHaveBeenCalled()
    expect(crearCuentaEnTx).not.toHaveBeenCalled()
    sinEscribir()
  })

  it.each(['CANCELADO', 'CANCELADO_POR_CLIENTA'])(
    'cancelado (%s) mientras se preparaba: CANCELADO bajo candado, sin cuenta',
    async status => {
      leeYLuego({}, { status, cerradoAt: LLEGA })

      const r = await llamar()

      expect(r).toEqual({ outcome: 'CANCELADO', folio: FOLIO })
      expect(crearCuentaEnTx).not.toHaveBeenCalled()
      sinEscribir()
    },
  )

  it('vencido con la lista leída antes: VENCIDO bajo candado y no nace cuenta', async () => {
    const tarde = new Date(VALE_HASTA.getTime() + 60_000)

    const r = await llamar({ now: tarde })

    expect(r).toEqual({ outcome: 'VENCIDO', folio: FOLIO })
    expect(crearCuentaEnTx).not.toHaveBeenCalled()
    sinEscribir()
  })

  it('el vale vence en el mismo instante: ya no está vivo (VENCIDO), como la lista de la caja', async () => {
    const r = await llamar({ now: VALE_HASTA })

    expect(r).toEqual({ outcome: 'VENCIDO', folio: FOLIO })
    expect(crearCuentaEnTx).not.toHaveBeenCalled()
  })

  it('otra caja lo convirtió mientras ésta preparaba: YA_LLEGO bajo candado, sin crear otra cuenta', async () => {
    leeYLuego({}, { status: 'LLEGO', orderId: ORDER, llegoAt: LLEGA })
    prismaMock.order.findFirst.mockResolvedValue({
      status: 'PENDING',
      paymentStatus: 'PENDING',
      onlineOrder: { status: 'PENDING_ACCEPTANCE' },
    })

    const r = await llamar()

    expect(r).toEqual({ outcome: 'YA_LLEGO', orderId: ORDER, folio: FOLIO, estadoFolio: 'POR_PAGAR' })
    expect(crearCuentaEnTx).not.toHaveBeenCalled()
    sinEscribir()
  })
})

describe('yaLlego: lo que no se puede convertir no escribe nada', () => {
  it('negocio inactivo: NO_SE_PUEDE_CONVERTIR (NEGOCIO_INACTIVO), sin preparar el pedido', async () => {
    ;(assertOperationalVenue as jest.Mock).mockRejectedValue(new NotFoundError('Negocio no encontrado', 'VENUE_NOT_FOUND'))

    const r = await llamar()

    expect(r).toEqual({ outcome: 'NO_SE_PUEDE_CONVERTIR', folio: FOLIO, motivo: 'NEGOCIO_INACTIVO' })
    expect(prepararPedido).not.toHaveBeenCalled()
    expect(crearCuentaEnTx).not.toHaveBeenCalled()
    sinEscribir()
  })

  it('plan perdido: NO_SE_PUEDE_CONVERTIR (PLAN), sin escribir nada', async () => {
    ;(assertOrderingPlan as jest.Mock).mockRejectedValue(new ForbiddenError('Sin pedidos en línea', 'PLAN_REQUIRED'))

    const r = await llamar()

    expect(r).toEqual({ outcome: 'NO_SE_PUEDE_CONVERTIR', folio: FOLIO, motivo: 'PLAN' })
    expect(crearCuentaEnTx).not.toHaveBeenCalled()
    sinEscribir()
  })

  it('no se pudo verificar el plan (503): sale tal cual para intentar de nuevo', async () => {
    ;(assertOrderingPlan as jest.Mock).mockRejectedValue(new ServiceUnavailableError('Intenta de nuevo', 'FEATURE_CHECK_UNAVAILABLE'))

    await expect(llamar()).rejects.toMatchObject({ code: 'FEATURE_CHECK_UNAVAILABLE' })
    expect(crearCuentaEnTx).not.toHaveBeenCalled()
    sinEscribir()
  })

  it('producto o extra retirado, o menú vencido (CART_INVALID): PRODUCTO_NO_DISPONIBLE con los nombres, en el orden del pedido', async () => {
    ;(prepararPedido as jest.Mock).mockRejectedValue(
      new BadRequestError('Tu pedido tiene productos que ya no están disponibles o datos incompletos.', 'CART_INVALID', {
        issues: [
          { code: 'MODIFIER_INVALID', productId: P1, lineIndex: 0, message: 'Una opción de tu pedido ya no es válida.' },
          { code: 'MODIFIER_GROUP_REQUIRED', productId: P1, lineIndex: 0, message: 'Elige una opción.' },
          { code: 'PRODUCT_UNAVAILABLE', productId: P2, lineIndex: 1, message: 'Un producto de tu pedido ya no está disponible.' },
        ],
      }),
    )
    prismaMock.product.findMany.mockResolvedValue([
      { id: P2, name: 'Agua de horchata' },
      { id: P1, name: 'Taco de canasta' },
    ])

    const r = await llamar()

    expect(r).toEqual({ outcome: 'PRODUCTO_NO_DISPONIBLE', folio: FOLIO, productos: ['Taco de canasta', 'Agua de horchata'] })
    expect(prismaMock.product.findMany).toHaveBeenCalledWith({
      where: { id: { in: [P1, P2] }, venueId: VENUE },
      select: { id: true, name: true },
      take: 2,
    })
    expect(crearCuentaEnTx).not.toHaveBeenCalled()
    sinEscribir()
  })

  it.each([
    ['el producto ya no existe (sin nombre que leer)', [{ code: 'PRODUCT_UNAVAILABLE', productId: P1, lineIndex: 0, message: 'x' }]],
    ['los avisos no traen productos', [{ code: 'MENU_EXPIRED', lineIndex: 0, message: 'x' }]],
  ])('PRODUCTO_NO_DISPONIBLE sin ningún nombre (%s): se omite `productos`, nunca una lista vacía', async (_caso, issues) => {
    ;(prepararPedido as jest.Mock).mockRejectedValue(new BadRequestError('x', 'CART_INVALID', { issues }))
    prismaMock.product.findMany.mockResolvedValue([])

    const r = await llamar()

    expect(r).toEqual({ outcome: 'PRODUCTO_NO_DISPONIBLE', folio: FOLIO })
    expect(r).not.toHaveProperty('productos')
    sinEscribir()
  })

  it('cualquier desenlace de error relee bajo candado: si otra caja ya la convirtió, YA_LLEGO (no PRODUCTO_NO_DISPONIBLE)', async () => {
    ;(prepararPedido as jest.Mock).mockRejectedValue(new BadRequestError('x', 'CART_INVALID', { issues: [] }))
    prismaMock.product.findMany.mockResolvedValue([])
    leeYLuego({}, { status: 'LLEGO', orderId: ORDER, llegoAt: LLEGA })
    prismaMock.order.findFirst.mockResolvedValue({ status: 'COMPLETED', paymentStatus: 'PAID', onlineOrder: { status: 'ACCEPTED' } })

    const r = await llamar()

    expect(r).toEqual({ outcome: 'YA_LLEGO', orderId: ORDER, folio: FOLIO, estadoFolio: 'POR_ENTREGAR' })
    expect(lockKey).toHaveBeenCalledWith(prismaMock, VENUE, `guardado:${GUARDADO}`)
    expect(lockAdmission).toHaveBeenCalledWith(prismaMock, VENUE)
    expect(crearCuentaEnTx).not.toHaveBeenCalled()
    sinEscribir()
  })

  it('el plan perdido de un guardado ya cancelado: CANCELADO (gana lo que dice la fila bajo candado)', async () => {
    ;(assertOrderingPlan as jest.Mock).mockRejectedValue(new ForbiddenError('Sin pedidos en línea', 'PLAN_REQUIRED'))
    leeYLuego({}, { status: 'CANCELADO_POR_CLIENTA', cerradoAt: LLEGA })

    expect(await llamar()).toEqual({ outcome: 'CANCELADO', folio: FOLIO })
  })

  it('un error que no es un desenlace (la base) sale tal cual', async () => {
    ;(crearCuentaEnTx as jest.Mock).mockRejectedValue(new Error('se cayó la conexión'))

    await expect(llamar()).rejects.toThrow('se cayó la conexión')
    sinEscribir()
  })
})

describe('yaLlego: el total (R2) y los beneficios', () => {
  it('precio que bajó: nace con el total menor sin preguntar', async () => {
    ;(crearCuentaEnTx as jest.Mock).mockImplementation(nace('180.00'))

    const r = await llamar()

    expect(r).toMatchObject({ outcome: 'OK', orderId: ORDER })
    expect(prismaMock.activityLog.create.mock.calls[0][0].data.data.total).toBe('180.00')
  })

  it('R2 aplica también sin ficha (modo caja): un pedido sin clienta cuyo precio subió es CAMBIO_DE_TOTAL, medido sin ficha', async () => {
    prismaMock.onlineOrderGuardado.findFirst.mockResolvedValue(guardado({ customerId: null }))
    vueltas(nace('206.01'), nace('206.01'))

    expect(await llamar()).toEqual({ outcome: 'CAMBIO_DE_TOTAL', folio: FOLIO, antes: '206.00', ahora: '206.01', quitar: [] })
    for (const [, cuenta] of llamadas()) expect(cuenta).toMatchObject({ customerId: null, beneficios: null })
    sinEscribir()
  })

  it('con totalAceptado nace al nuevo total; uno más alto que el aceptado vuelve a ser CAMBIO_DE_TOTAL', async () => {
    ;(crearCuentaEnTx as jest.Mock).mockImplementation(nace('230.00'))
    expect(await llamar({ totalAceptado: '230.00' })).toMatchObject({ outcome: 'OK', orderId: ORDER })
    ;(crearCuentaEnTx as jest.Mock).mockImplementation(nace('230.01'))
    expect(await llamar({ totalAceptado: '230.00' })).toEqual({
      outcome: 'CAMBIO_DE_TOTAL',
      folio: FOLIO,
      antes: '230.00',
      ahora: '230.01',
      quitar: [],
    })
  })

  it('el segundo toque nace con lo confirmado: sin los beneficios quitados y nunca más caro que totalAceptado', async () => {
    ;(crearCuentaEnTx as jest.Mock).mockImplementation(nace('216.00'))

    expect(await llamar({ totalAceptado: '216.00', quitarBeneficios: ['PUNTOS'] })).toMatchObject({ outcome: 'OK', orderId: ORDER })
    expect(crearCuentaEnTx).toHaveBeenCalledTimes(1)
    expect(eleccionEn(0)).toEqual({ premioId: PREMIO, cupon: 'HOLA' })
    expect(() => cuentaPasada().validarTotal(D('216.00'))).not.toThrow()
    expect(() => cuentaPasada().validarTotal(D('216.01'))).toThrow()
  })

  it('el desenlace de precio también relee bajo candado: si otra caja la convirtió entre tanto, YA_LLEGO', async () => {
    ;(crearCuentaEnTx as jest.Mock).mockImplementation(nace('230.00'))
    prismaMock.onlineOrderGuardado.findFirst
      .mockResolvedValueOnce(guardado())
      .mockResolvedValueOnce(guardado())
      .mockResolvedValue(guardado({ status: 'LLEGO', orderId: ORDER, llegoAt: LLEGA }))
    prismaMock.order.findFirst.mockResolvedValue({
      status: 'PENDING',
      paymentStatus: 'PENDING',
      onlineOrder: { status: 'PENDING_ACCEPTANCE' },
    })

    expect(await llamar()).toEqual({ outcome: 'YA_LLEGO', orderId: ORDER, folio: FOLIO, estadoFolio: 'POR_PAGAR' })
    expect(crearCuentaEnTx).toHaveBeenCalledTimes(1)
    sinEscribir()
  })

  it('quitarBeneficios: nace sin ésos y conserva los demás', async () => {
    await llamar({ quitarBeneficios: ['PUNTOS', 'CUPON'] })

    expect(cuentaPasada().beneficios).toEqual({ customerId: CLIENTA, eleccion: { premioId: PREMIO } })
  })

  it('quitarBeneficios con todos: canjea sin elección (la ficha sigue, sin premio, puntos ni cupón)', async () => {
    await llamar({ quitarBeneficios: ['PUNTOS', 'CUPON', 'PREMIO'] })

    expect(cuentaPasada().beneficios).toEqual({ customerId: CLIENTA, eleccion: null })
  })

  it('canje que la deja en $0: OK pagado en Por entregar, y después del commit el cierre en $0 y el despertar de Wallet', async () => {
    const cerrado = { cerrado: true, postingId: 'cmiyallego0posting000001', cas: { r: 'OK' } }
    ;(crearCuentaEnTx as jest.Mock).mockImplementation(nace('0.00', { cerrado, porEntregar: true, premio: true }))

    const r = await llamar()

    expect(r).toEqual({ outcome: 'OK', orderId: ORDER, folio: FOLIO, pagado: true, estadoFolio: 'POR_ENTREGAR' })
    expect(trasCerrarFolioEnCero).toHaveBeenCalledWith({ venueId: VENUE, orderId: ORDER, staffId: STAFF, ...CIERRE }, cerrado)
    expect(despertarPasesTrasCommit).toHaveBeenCalledWith(VENUE, [CLIENTA])
    // Después del commit: tras lo último de la transacción.
    const ultimo = prismaMock.activityLog.create.mock.invocationCallOrder[0]
    expect((trasCerrarFolioEnCero as jest.Mock).mock.invocationCallOrder[0]).toBeGreaterThan(ultimo)
    expect((despertarPasesTrasCommit as jest.Mock).mock.invocationCallOrder[0]).toBeGreaterThan(ultimo)
    expect(emitOnlineOrderCreated).not.toHaveBeenCalled()
  })

  it('el premio canjeado despierta Wallet después del commit aunque no quede en $0', async () => {
    ;(crearCuentaEnTx as jest.Mock).mockImplementation(nace('150.00', { premio: true }))

    expect(await llamar()).toMatchObject({ outcome: 'OK', pagado: false, estadoFolio: 'POR_PAGAR' })
    expect(despertarPasesTrasCommit).toHaveBeenCalledWith(VENUE, [CLIENTA])
    expect(trasCerrarFolioEnCero).not.toHaveBeenCalled()
  })
})

describe('yaLlego: la cuenta sale de la fila tomada bajo candado (menor #1 de 4b)', () => {
  const OTRA_CLIENTA = 'cmiyallego0client00000002'
  const deAntes = {
    folio: '041',
    trackingToken: 'x'.repeat(32),
    verifiedPhone: '+525500000009',
    customerId: OTRA_CLIENTA,
    total: D('300.00'),
    request: { ...REQUEST, note: 'de antes', channel: 'LINK', whatsappConsent: false, customer: { ...REQUEST.customer, email: 'a@b.mx' } },
  }

  it('folio, token, huella, ficha, teléfono, pedido y tope salen de la fila bajo candado, no de la lectura sin candado', async () => {
    leeYLuego(deAntes, {})
    ;(crearCuentaEnTx as jest.Mock).mockImplementation(nace('150.00', { premio: true }))

    expect(await llamar()).toEqual({ outcome: 'OK', orderId: ORDER, folio: FOLIO, pagado: false, estadoFolio: 'POR_PAGAR' })
    expect(cuentaPasada()).toMatchObject({
      externalId: `guardado:${GUARDADO}`,
      orderNumber: FOLIO,
      trackingToken: TOKEN,
      requestHash: HUELLA,
      customer: { name: 'La clienta', phone: TEL, email: null },
      customerId: CLIENTA,
      note: 'sin cebolla',
      channel: 'QR',
      whatsappConsent: true,
      beneficios: { customerId: CLIENTA, eleccion: TODOS },
    })
    expect(prismaMock.activityLog.create.mock.calls[0][0].data.data.folio).toBe(FOLIO)
    expect(despertarPasesTrasCommit).toHaveBeenCalledWith(VENUE, [CLIENTA])
  })

  it('el tope de R2 (y el `antes`) es el total de la fila bajo candado', async () => {
    leeYLuego(deAntes, {})
    vueltas(nace('250.00'), nace('250.00'))

    expect(await llamar()).toEqual({ outcome: 'CAMBIO_DE_TOTAL', folio: FOLIO, antes: '206.00', ahora: '250.00', quitar: [] })
    sinEscribir()
  })

  it('la huella cambió después de cotizar: invariante rota, Error simple (500) sin código público y no nace nada', async () => {
    leeYLuego({}, { requestHash: 'j'.repeat(64) })

    const error = await llamar().catch((e: unknown) => e)

    expect(error).toBeInstanceOf(Error)
    expect(error).not.toBeInstanceOf(AppError)
    expect((error as Error).message).toBe('invariante: requestHash del guardado cambió bajo candado')
    expect(error).not.toHaveProperty('code')
    expect(error).not.toHaveProperty('statusCode')
    expect(crearCuentaEnTx).not.toHaveBeenCalled()
    sinEscribir()
  })

  it('con la huella cambiada gana lo que de verdad pasó: si ya llegó, YA_LLEGO', async () => {
    leeYLuego({}, { requestHash: 'j'.repeat(64), status: 'LLEGO', orderId: ORDER, llegoAt: LLEGA })
    prismaMock.order.findFirst.mockResolvedValue({
      status: 'PENDING',
      paymentStatus: 'PENDING',
      onlineOrder: { status: 'PENDING_ACCEPTANCE' },
    })

    expect(await llamar()).toEqual({ outcome: 'YA_LLEGO', orderId: ORDER, folio: FOLIO, estadoFolio: 'POR_PAGAR' })
    expect(crearCuentaEnTx).not.toHaveBeenCalled()
  })

  it('la prueba también compara la huella: si cambió entre el intento real y la prueba, invariante rota sin escribir', async () => {
    vueltas(nace('230.00'))
    prismaMock.onlineOrderGuardado.findFirst
      .mockResolvedValueOnce(guardado())
      .mockResolvedValueOnce(guardado())
      .mockResolvedValue(guardado({ requestHash: 'j'.repeat(64) }))

    const error = await llamar().catch((e: unknown) => e)

    expect(error).not.toBeInstanceOf(AppError)
    expect(error).toMatchObject({ message: 'invariante: requestHash del guardado cambió bajo candado' })
    expect(error).not.toHaveProperty('code')
    expect(crearCuentaEnTx).toHaveBeenCalledTimes(1)
    sinEscribir()
  })
})

describe('yaLlego: CAMBIO_DE_TOTAL con la prueba revertida (4c1)', () => {
  it('precio que sube con todos los beneficios vigentes: `ahora` es el total del mismo escritor con los tres, `quitar` vacío', async () => {
    vueltas(nace('230.00'), nace('230.00'))

    expect(await llamar()).toEqual({ outcome: 'CAMBIO_DE_TOTAL', folio: FOLIO, antes: '206.00', ahora: '230.00', quitar: [] })
    expect(eleccionEn(1)).toEqual(TODOS)
    sinEscribir()
  })

  it('la prueba es otra transacción con los mismos candados, en el mismo orden, y relee el guardado antes de medir', async () => {
    vueltas(nace('230.00'), nace('230.00'))

    await llamar()

    expect(prismaMock.$transaction).toHaveBeenCalledTimes(2)
    expect(lockKey).toHaveBeenNthCalledWith(2, prismaMock, VENUE, `guardado:${GUARDADO}`)
    expect(lockAdmission).toHaveBeenNthCalledWith(2, prismaMock, VENUE)
    expect(forUpdates()).toHaveLength(2)
    expect(prismaMock.onlineOrderGuardado.findFirst).toHaveBeenCalledTimes(3) // sin candado, intento real, prueba
    expect(crearCuentaEnTx).toHaveBeenCalledTimes(2) // el intento real y la vuelta que mide
    const orden = [
      (crearCuentaEnTx as jest.Mock).mock.invocationCallOrder[0],
      (lockKey as jest.Mock).mock.invocationCallOrder[1],
      (lockAdmission as jest.Mock).mock.invocationCallOrder[1],
      forUpdates()[1],
      prismaMock.onlineOrderGuardado.findFirst.mock.invocationCallOrder[2],
      (crearCuentaEnTx as jest.Mock).mock.invocationCallOrder[1],
    ]
    expect([...orden].sort((a, b) => a - b)).toEqual(orden)
  })

  it('la prueba corre sin R2 y sin cierre en $0, con la misma cuenta del intento real', async () => {
    vueltas(nace('230.00'), nace('230.00'))

    await llamar()

    const [[, real, opcionesReal], [, prueba, opcionesPrueba]] = llamadas()
    expect(() => real.validarTotal(D('206.01'))).toThrow()
    expect(() => prueba.validarTotal(D('99999.99'))).not.toThrow()
    expect({ ...prueba, validarTotal: null }).toEqual({ ...real, validarTotal: null })
    expect(opcionesReal.cierreEnCero).toEqual(CIERRE)
    expect(opcionesPrueba).toEqual({ cierreEnCero: null, reloj: expect.any(Function) })
  })

  it('puntos usados en otra compra (falla en el intento real): quitar [PUNTOS] y el `ahora` del motor, con premio y cupón', async () => {
    vueltas(falla('PUNTOS'), nace('216.00'))

    expect(await llamar()).toEqual({ outcome: 'CAMBIO_DE_TOTAL', folio: FOLIO, antes: '206.00', ahora: '216.00', quitar: ['PUNTOS'] })
    expect(eleccionEn(1)).toEqual({ premioId: PREMIO, cupon: 'HOLA' })
    // El `cual` del intento real ya se quitó en la primera vuelta: una sola vuelta de prueba.
    expect(prismaMock.$transaction).toHaveBeenCalledTimes(2)
    sinEscribir()
  })

  it('perder un beneficio siempre pide confirmar, aunque el total baje', async () => {
    vueltas(falla('PUNTOS'), nace('150.00'))

    expect(await llamar()).toEqual({ outcome: 'CAMBIO_DE_TOTAL', folio: FOLIO, antes: '206.00', ahora: '150.00', quitar: ['PUNTOS'] })
  })

  it('cupón y puntos usados: un solo CAMBIO_DE_TOTAL con quitar [CUPON, PUNTOS]; la segunda vuelta ya no lleva el cupón', async () => {
    vueltas(falla('CUPON'), falla('PUNTOS'), nace('226.00'))

    expect(await llamar()).toEqual({
      outcome: 'CAMBIO_DE_TOTAL',
      folio: FOLIO,
      antes: '206.00',
      ahora: '226.00',
      quitar: ['CUPON', 'PUNTOS'],
    })
    expect(eleccionEn(1)).toEqual({ premioId: PREMIO, puntos: 50 })
    expect(eleccionEn(2)).toEqual({ premioId: PREMIO })
    expect(prismaMock.$transaction).toHaveBeenCalledTimes(3)
  })

  it('confirmó quitar el cupón y antes del segundo toque se gastan los puntos: quitar [CUPON, PUNTOS], nunca vuelve el cupón', async () => {
    vueltas(falla('PUNTOS'), nace('236.00'))

    expect(await llamar({ totalAceptado: '216.00', quitarBeneficios: ['CUPON'] })).toEqual({
      outcome: 'CAMBIO_DE_TOTAL',
      folio: FOLIO,
      antes: '216.00',
      ahora: '236.00',
      quitar: ['CUPON', 'PUNTOS'],
    })
    expect(eleccionEn(0)).toEqual({ premioId: PREMIO, puntos: 50 })
    expect(eleccionEn(1)).toEqual({ premioId: PREMIO })
  })

  it('`quitar` sale en un orden fijo (cupón, premio, puntos), sin importar el orden en que faltaron', async () => {
    vueltas(nace('230.00'), falla('PREMIO'), nace('240.00'))

    const r = await llamar({ totalAceptado: '220.00', quitarBeneficios: ['PUNTOS', 'CUPON'] })

    expect(r).toEqual({ outcome: 'CAMBIO_DE_TOTAL', folio: FOLIO, antes: '220.00', ahora: '240.00', quitar: ['CUPON', 'PREMIO', 'PUNTOS'] })
    expect(eleccionEn(2)).toBeNull()
  })

  it('los tres gastados entre el intento real y la prueba: cuatro vueltas, quitar [CUPON, PREMIO, PUNTOS] y el `ahora` sin ninguno', async () => {
    vueltas(nace('230.00'), falla('CUPON'), falla('PREMIO'), falla('PUNTOS'), nace('256.00'))

    expect(await llamar()).toEqual({
      outcome: 'CAMBIO_DE_TOTAL',
      folio: FOLIO,
      antes: '206.00',
      ahora: '256.00',
      quitar: ['CUPON', 'PREMIO', 'PUNTOS'],
    })
    expect([1, 2, 3, 4].map(eleccionEn)).toEqual([TODOS, { premioId: PREMIO, puntos: 50 }, { puntos: 50 }, null])
    expect(prismaMock.$transaction).toHaveBeenCalledTimes(5) // el intento real y cuatro vueltas, cada una con sus candados
    expect(lockKey).toHaveBeenCalledTimes(5)
    sinEscribir()
  })

  it('un beneficio ya quitado que vuelve a fallar (no debería pasar) sale como error, sin dar más vueltas', async () => {
    vueltas(falla('PUNTOS'), falla('PUNTOS'))

    await expect(llamar()).rejects.toMatchObject({ code: 'BENEFIT_UNAVAILABLE' })
    expect(crearCuentaEnTx).toHaveBeenCalledTimes(2)
    sinEscribir()
  })

  it('un error que no es de un beneficio en la prueba (la base) sale tal cual, sin escribir', async () => {
    vueltas(nace('230.00'), async () => {
      throw new Error('se cayó la conexión')
    })

    await expect(llamar()).rejects.toThrow('se cayó la conexión')
    sinEscribir()
  })

  it('otra caja lo canceló entre el rechazo y la prueba: CANCELADO, no un aviso de precio', async () => {
    vueltas(nace('230.00'))
    prismaMock.onlineOrderGuardado.findFirst
      .mockResolvedValueOnce(guardado())
      .mockResolvedValueOnce(guardado())
      .mockResolvedValue(guardado({ status: 'CANCELADO', cerradoAt: LLEGA }))

    expect(await llamar()).toEqual({ outcome: 'CANCELADO', folio: FOLIO })
    expect(crearCuentaEnTx).toHaveBeenCalledTimes(1)
    sinEscribir()
  })
})
