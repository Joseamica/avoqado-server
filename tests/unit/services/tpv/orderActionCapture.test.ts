/**
 * orderActionCapture.test.ts
 *
 * Verifies that the 4 logAction dual-write calls added to order.tpv.service.ts
 * fire with the correct action/entity/venueId arguments.
 *
 * Coverage:
 *   - compItems  → ITEM_COMPED   (driven through success path)
 *   - voidItems  → ITEM_VOIDED   (driven through success path)
 *   - applyDiscount → DISCOUNT_APPLIED (driven through success path)
 *   - removeOrderItem → ITEM_REMOVED (driven through success path)
 *
 * Strategy: mock prisma locally (overrides the global prismaMock) so we can
 * control exactly what DB calls return, then assert logAction was called with
 * the right shape. logAction itself is already mocked by the global setup.ts
 * (jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))).
 */

import { logAction } from '@/services/dashboard/activity-log.service'
import { Decimal } from '@prisma/client/runtime/library'

// ── Local prisma mock (overrides the global one for this test file) ───────────
// compItems wraps its writes in prisma.$transaction (open finding #1 fix) — the
// mock below invokes the transaction callback with THIS SAME mock object, so
// `tx.orderItem.update` / `tx.order.update` / `tx.orderAction.create` resolve
// through the exact jest.fn()s the tests assert against.
// Pedidos en línea fase 2 (T8): las guardas de pedidos con tarjeta leen `onlineOrder`, que los `tx` a mano de esta suite no traen.
// Esta suite prueba otra cosa; las guardas se prueban en `online-ordering/card/guards.test.ts` y `cardGuards.integration.test.ts`.
jest.mock('@/services/online-ordering/card/guards', () => ({
  ...jest.requireActual('@/services/online-ordering/card/guards'),
  findCardOnlineOrderInTx: jest.fn(async () => null),
  isCardOnlineOrderInTx: jest.fn(async () => false),
  assertNotCardOnlineOrderInTx: jest.fn(async () => undefined),
  assertCardOrderMoneyFrozenInTx: jest.fn(async () => undefined),
  avisarCobroDobleSobrePedidoConTarjeta: jest.fn(async () => undefined),
}))
jest.mock('@/utils/prismaClient', () => {
  const mockPrismaObj: any = {
    order: { count: jest.fn(async () => 0), findUnique: jest.fn(), update: jest.fn() },
    orderItem: {
      delete: jest.fn(),
      deleteMany: jest.fn(),
      update: jest.fn(),
      // B2 (P2): `applyDiscount` crea su fila y sincroniza su reparto, que lee los renglones de la orden.
      findMany: jest.fn(async () => []),
    },
    orderAction: {
      create: jest.fn(),
    },
    // «Anular producto» (Codex r2 #7): `ITEM_VOIDED` va dentro de la transacción de la anulación.
    activityLog: { create: jest.fn(async () => ({})) },
    orderDiscount: {
      findMany: jest.fn(async () => []),
      create: jest.fn(async () => ({})),
      update: jest.fn(),
      delete: jest.fn(),
    },
    // B2c T4 (P5): la cortesía de la terminal crea su fila espejo con quien la otorga (StaffVenue) y el recorte puede retirar filas.
    // hz:87f4b879:D1: retirar un canje de puntos busca la membresía de quien lo devuelve (`findUnique`) y escribe su ajuste.
    staffVenue: { findFirst: jest.fn(async () => null), findUnique: jest.fn(async () => null) },
    loyaltyTransaction: { findUnique: jest.fn(async () => null), create: jest.fn(async () => ({ id: 'adj-1' })) },
    customer: { update: jest.fn(async () => ({})) },
    // Tarea 7a: retirar una fila dirigida busca su premio de cartilla.
    stampReward: { findFirst: jest.fn(async () => null) },
    orderServiceCharge: {
      findMany: jest.fn(),
      findFirst: jest.fn(),
      update: jest.fn(),
    },
    orderCustomer: {
      deleteMany: jest.fn(),
    },
    staff: {
      findUnique: jest.fn(),
    },
    // Diseño §C.6: voidItems toma el candado de la orden y consulta el cobro de terminal vivo DENTRO de la tx.
    $queryRaw: jest.fn(async () => [{ id: 'order-1' }]),
    // D15: anular una parte busca las filas de comanda de lo anulado (aquí ninguna: no hay pantalla de cocina).
    kdsOrderItem: { findMany: jest.fn(async () => []) },
    terminalPaymentRequest: { findFirst: jest.fn(async () => null) },
    // Auditoría Fable 11-sep (P2-8): voidItems relee lo cobrado (Payment registrados) bajo el candado.
    // D1 (hz:bfdfe409:D1): el descuento también lee los cobros agrupados (`payment.groupBy`) para saber si hay abono: aquí ninguno.
    payment: { aggregate: jest.fn(async () => ({ _sum: { amount: null, tipAmount: null } })), groupBy: jest.fn(async () => []) },
  }
  mockPrismaObj.$transaction = jest.fn((callback: any) => callback(mockPrismaObj))
  return { __esModule: true, default: mockPrismaObj }
})

// Other deps the service imports at module level
jest.mock('@/config/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}))

jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: {
    getBroadcastingService: jest.fn().mockReturnValue(null),
  },
}))

jest.mock('@/services/serialized-inventory/serializedInventory.service', () => ({
  serializedInventoryService: {},
}))

jest.mock('@/services/serialized-inventory/simRegistration.service', () => ({
  simRegistrationService: {},
}))

jest.mock('@/services/modules/module.service', () => ({
  moduleService: {},
  MODULE_CODES: {},
}))

jest.mock('@/services/dashboard/productInventoryIntegration.service', () => ({
  deductInventoryForProduct: jest.fn(),
  getProductInventoryMethod: jest.fn(),
}))

// ── Helpers ───────────────────────────────────────────────────────────────────
// Tarjetas de regalo: este doble de transacción no modela sobres; la guardia de cuentas de tarjetas tiene su propia
// suite (tests/unit/services/giftCards/cuentaDeTarjetas.test.ts y la integración de la cuenta).
jest.mock('@/services/giftCards/cuentaDeTarjetas', () => ({
  ...jest.requireActual('@/services/giftCards/cuentaDeTarjetas'),
  rechazarSiEsCuentaDeTarjetas: jest.fn().mockResolvedValue(undefined),
  esCuentaDeTarjetasEnTx: jest.fn().mockResolvedValue(false),
  desactivarSobresPendientesDeCuentaEnTx: jest.fn().mockResolvedValue({ desactivados: [] }),
}))
import prisma from '@/utils/prismaClient'

const mockPrisma = prisma as any
const mockLogAction = logAction as jest.MockedFunction<typeof logAction>

/** A minimal order row (everything compItems/voidItems/etc. needs). */
function makeOrder(overrides: Record<string, unknown> = {}) {
  return {
    id: 'order-1',
    orderNumber: 'T-001',
    venueId: 'venue-1',
    paymentStatus: 'PENDING',
    status: 'OPEN',
    subtotal: new Decimal(100),
    total: new Decimal(100),
    discountAmount: new Decimal(0),
    paidAmount: new Decimal(0),
    remainingBalance: new Decimal(100),
    version: 1,
    tableId: null,
    items: [
      {
        id: 'item-1',
        productName: 'Burger',
        product: { name: 'Burger' },
        sentToKitchenAt: null,
        total: new Decimal(60),
      },
      {
        id: 'item-2',
        productName: 'Fries',
        product: { name: 'Fries' },
        sentToKitchenAt: null,
        total: new Decimal(40),
      },
    ],
    ...overrides,
  }
}

/** A minimal updatedOrder returned from prisma.order.update */
function makeUpdatedOrder(overrides: Record<string, unknown> = {}) {
  return {
    id: 'order-1',
    orderNumber: 'T-001',
    tableId: null,
    table: null,
    items: [],
    payments: [],
    createdBy: null,
    servedBy: null,
    subtotal: new Decimal(100),
    total: new Decimal(100),
    discountAmount: new Decimal(0),
    remainingBalance: new Decimal(100),
    version: 2,
    status: 'OPEN',
    paymentStatus: 'PENDING',
    ...overrides,
  }
}

const VENUE_ID = 'venue-1'
const ORDER_ID = 'order-1'
const STAFF_ID = 'staff-1'

// ── Import service (after all mocks are in place) ─────────────────────────────
import { compItems, voidItems, applyDiscount, removeOrderItem } from '@/services/tpv/order.tpv.service'

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('ActivityLog dual-write in order.tpv.service', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    // orderAction.create is fire-and-forget in each function; resolve silently
    mockPrisma.orderAction.create.mockResolvedValue({})
    mockPrisma.orderItem.update.mockResolvedValue({})
    mockPrisma.orderDiscount.findMany.mockResolvedValue([])
    mockPrisma.orderServiceCharge.findMany.mockResolvedValue([])
    mockPrisma.orderCustomer.deleteMany.mockResolvedValue({ count: 0 })
    mockPrisma.staff.findUnique.mockResolvedValue({ id: STAFF_ID })
    // `clearAllMocks` no borra implementaciones: las pruebas de D5 cambian ésta.
    mockPrisma.staffVenue.findFirst.mockResolvedValue(null)
    // …y las de D1 (hz:87f4b879) éstas.
    mockPrisma.staffVenue.findUnique.mockResolvedValue(null)
    mockPrisma.loyaltyTransaction.findUnique.mockResolvedValue(null)
  })

  /**
   * hz:87f4b879:D1: un canje de puntos DIRIGIDO al renglón que se anula o se regala. El recorte lo retira y devuelve sus 500
   * puntos; la membresía ACTIVA de quien firma la devolución sale de `staffVenue.findFirst` (A = sesión ⇒ sv-A, B = vendedor ⇒
   * sv-B; hz:87f4b879:D4: una dada de baja no firma).
   */
  function conCanjeDePuntosEnItem1({ porCortesia = false } = {}) {
    const canje = {
      id: 'canje',
      name: 'Puntos',
      type: 'FIXED_AMOUNT',
      value: new Decimal(10),
      amount: new Decimal(10),
      taxReduction: new Decimal(0),
      loyaltyTransactionId: 'lt-1',
      appliedToItemIds: ['item-1'],
      reparto: { v: 1, alcance: 'DIRIGIDO', conPromociones: null, espejo: false, renglones: { 'item-1': 1000 } },
      createdAt: new Date(0),
    }
    mockPrisma.order.findUnique.mockResolvedValue(makeOrder({ total: new Decimal(90), discountAmount: new Decimal(10) }))
    // Lecturas de filas: conservar (Σ 10 = cabecera 10, nada que congelar) y el recorte la ven; después ya no hay filas.
    mockPrisma.orderDiscount.findMany.mockResolvedValueOnce([canje]).mockResolvedValueOnce([canje])
    // hz:2eb4740a:D16: una cortesía las lee dos veces más, para guardarlas como estaban.
    if (porCortesia) mockPrisma.orderDiscount.findMany.mockResolvedValueOnce([canje]).mockResolvedValueOnce([canje])
    mockPrisma.orderItem.findMany.mockResolvedValueOnce([
      { id: 'item-1', appliedDiscountId: null, isCortesia: false, discountAmount: new Decimal(10) },
    ])
    mockPrisma.order.update.mockResolvedValue(makeUpdatedOrder())
    mockPrisma.staffVenue.findFirst.mockImplementation(async ({ where }: any) =>
      where.venueId !== VENUE_ID || where.active !== true ? null : { id: where.staffId === 'user-A' ? 'sv-A' : 'sv-B' },
    )
    mockPrisma.loyaltyTransaction.findUnique.mockResolvedValue({ id: 'lt-1', customerId: 'cust-1', points: -500, orderId: ORDER_ID })
  }

  /** La devolución: los MISMOS 500 puntos de siempre, firmada por la membresía `svEsperada`. */
  function esperaDevolucionDePuntosFirmadaPor(svEsperada: string, staffEsperado: string) {
    expect(mockPrisma.staffVenue.findFirst).toHaveBeenCalledWith({
      where: { staffId: staffEsperado, venueId: VENUE_ID, active: true },
      select: { id: true },
    })
    expect(mockPrisma.loyaltyTransaction.create).toHaveBeenCalledTimes(1)
    expect(mockPrisma.loyaltyTransaction.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ type: 'ADJUST', points: 500, customerId: 'cust-1', createdById: svEsperada }),
    })
    expect(mockPrisma.customer.update).toHaveBeenCalledWith({ where: { id: 'cust-1' }, data: { loyaltyPoints: { increment: 500 } } })
    expect(mockPrisma.orderDiscount.delete).toHaveBeenCalledWith({ where: { id: 'canje' } })
  }

  // ── compItems ──────────────────────────────────────────────────────────────

  describe('compItems → ITEM_COMPED', () => {
    it('fires logAction with action ITEM_COMPED after orderAction.create', async () => {
      const order = makeOrder()
      mockPrisma.order.findUnique.mockResolvedValue(order)
      mockPrisma.order.update.mockResolvedValue(makeUpdatedOrder())

      await compItems(VENUE_ID, ORDER_ID, {
        itemIds: ['item-1'],
        reason: 'Food quality issue',
        staffId: STAFF_ID,
      })

      // orderAction.create should still fire (unchanged)
      expect(mockPrisma.orderAction.create).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ actionType: 'COMP' }) }),
      )

      // logAction dual-write
      expect(mockLogAction).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'ITEM_COMPED',
          entity: 'Order',
          entityId: ORDER_ID,
          venueId: VENUE_ID,
          staffId: STAFF_ID,
          data: expect.objectContaining({ amount: 60, reason: 'Food quality issue' }),
        }),
      )
    })

    it('comp entire order (empty itemIds) still fires logAction', async () => {
      const order = makeOrder()
      mockPrisma.order.findUnique.mockResolvedValue(order)
      mockPrisma.order.update.mockResolvedValue(makeUpdatedOrder())

      await compItems(VENUE_ID, ORDER_ID, {
        itemIds: [], // comp entire order
        reason: 'Long wait',
        staffId: STAFF_ID,
      })

      expect(mockLogAction).toHaveBeenCalledWith(expect.objectContaining({ action: 'ITEM_COMPED', entity: 'Order', entityId: ORDER_ID }))
    })

    // hz:f34960c5:D5: el autor es quien está en SESIÓN (A), no el vendedor elegido en la terminal (`staffId` del cuerpo, B).
    it('🔴 D5: sesión A, vendedor B ⇒ fila, OrderAction y bitácora a nombre de A; B queda como nota', async () => {
      mockPrisma.order.findUnique.mockResolvedValue(makeOrder())
      mockPrisma.order.update.mockResolvedValue(makeUpdatedOrder())
      mockPrisma.staffVenue.findFirst.mockImplementation(async ({ where }: any) =>
        where.staffId === 'user-A' && where.venueId === VENUE_ID ? { id: 'sv-A' } : { id: 'sv-B' },
      )

      await compItems(VENUE_ID, ORDER_ID, { itemIds: ['item-1'], reason: 'Frío', staffId: 'staff-B', performedBy: 'user-A' })

      expect(mockPrisma.orderDiscount.create).toHaveBeenCalledWith({ data: expect.objectContaining({ isComp: true, appliedById: 'sv-A' }) })
      expect(mockPrisma.orderAction.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ actionType: 'COMP', performedById: 'user-A' }),
      })
      expect(mockLogAction).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'ITEM_COMPED',
          staffId: 'user-A',
          data: expect.objectContaining({ vendedorSegunElAparato: 'staff-B' }),
        }),
      )
    })

    it('D5: sesión sin membresía activa en la sucursal ⇒ la fila queda sin autor; la bitácora sigue a nombre de la sesión', async () => {
      mockPrisma.order.findUnique.mockResolvedValue(makeOrder())
      mockPrisma.order.update.mockResolvedValue(makeUpdatedOrder())
      mockPrisma.staffVenue.findFirst.mockImplementation(async ({ where }: any) => (where.staffId === 'user-A' ? null : { id: 'sv-B' }))

      await compItems(VENUE_ID, ORDER_ID, { itemIds: ['item-1'], reason: 'Frío', staffId: 'staff-B', performedBy: 'user-A' })

      expect(mockPrisma.orderDiscount.create).toHaveBeenCalledWith({ data: expect.objectContaining({ appliedById: null }) })
      expect(mockLogAction).toHaveBeenCalledWith(expect.objectContaining({ action: 'ITEM_COMPED', staffId: 'user-A' }))
    })

    it('D5: la sesión ES el vendedor ⇒ sin nota de vendedor', async () => {
      mockPrisma.order.findUnique.mockResolvedValue(makeOrder())
      mockPrisma.order.update.mockResolvedValue(makeUpdatedOrder())

      await compItems(VENUE_ID, ORDER_ID, { itemIds: ['item-1'], reason: 'Frío', staffId: STAFF_ID, performedBy: STAFF_ID })

      const data = mockLogAction.mock.calls.find(c => c[0].action === 'ITEM_COMPED')![0].data as Record<string, unknown>
      expect(data).not.toHaveProperty('vendedorSegunElAparato')
    })

    // hz:87f4b879:D1: regalar el renglón retira su canje de puntos; la devolución la firmaba el vendedor elegido (B).
    it('🔴 D1: regalar un renglón con canje de puntos ⇒ los puntos vuelven a nombre de la sesión (A), no del vendedor (B)', async () => {
      conCanjeDePuntosEnItem1({ porCortesia: true })

      await compItems(VENUE_ID, ORDER_ID, { itemIds: ['item-1'], reason: 'Frío', staffId: 'staff-B', performedBy: 'user-A' })

      esperaDevolucionDePuntosFirmadaPor('sv-A', 'user-A')
    })
  })

  // ── compItems marks the OrderItem rows (open finding #1) ─────────────────────
  //
  // Before this fix, compItems only updated Order.discountAmount/total — the
  // OrderItem rows were never touched, so a comped dish kept rendering as
  // charged on the itemized check / printed ticket / line-level reports.
  //
  // Convention followed (docs/TPV_COBRAR_STRUCTURED_DISCOUNTS.md): OrderItem.total
  // stays GROSS (never zeroed — that breaks gross sales reporting); the
  // reduction lives in OrderItem.discountAmount, with isCortesia=true. This
  // mirrors exactly how createOrderWithItems already persists a cortesía line.
  describe('compItems marks comped OrderItem rows (open finding #1)', () => {
    it('marks the comped item: isCortesia=true, cortesiaReason=reason, discountAmount=item.total — total left untouched (stays gross)', async () => {
      const order = makeOrder()
      mockPrisma.order.findUnique.mockResolvedValue(order)
      mockPrisma.order.update.mockResolvedValue(makeUpdatedOrder())

      await compItems(VENUE_ID, ORDER_ID, {
        itemIds: ['item-1'],
        reason: 'Food quality issue',
        staffId: STAFF_ID,
      })

      expect(mockPrisma.orderItem.update).toHaveBeenCalledTimes(1)
      expect(mockPrisma.orderItem.update).toHaveBeenCalledWith({
        where: { id: 'item-1' },
        data: {
          isCortesia: true,
          cortesiaReason: 'Food quality issue',
          discountAmount: order.items[0].total, // full line total, gross unchanged
          appliedDiscountId: null, // B2c P5: el recorte retiró su espejo
        },
      })
      // OrderItem.total must NOT appear in the update payload — zeroing it
      // would break sum(item.total) === Order.subtotal.
      const call = mockPrisma.orderItem.update.mock.calls[0][0]
      expect(call.data).not.toHaveProperty('total')
    })

    it('comps the entire order (empty itemIds): marks EVERY item, not just one', async () => {
      const order = makeOrder()
      mockPrisma.order.findUnique.mockResolvedValue(order)
      mockPrisma.order.update.mockResolvedValue(makeUpdatedOrder())

      await compItems(VENUE_ID, ORDER_ID, {
        itemIds: [],
        reason: 'Long wait',
        staffId: STAFF_ID,
      })

      expect(mockPrisma.orderItem.update).toHaveBeenCalledTimes(order.items.length)
      expect(mockPrisma.orderItem.update).toHaveBeenCalledWith({
        where: { id: 'item-1' },
        data: { isCortesia: true, cortesiaReason: 'Long wait', discountAmount: order.items[0].total, appliedDiscountId: null },
      })
      expect(mockPrisma.orderItem.update).toHaveBeenCalledWith({
        where: { id: 'item-2' },
        data: { isCortesia: true, cortesiaReason: 'Long wait', discountAmount: order.items[1].total, appliedDiscountId: null },
      })
    })

    it('does NOT mark items outside the requested itemIds', async () => {
      const order = makeOrder()
      mockPrisma.order.findUnique.mockResolvedValue(order)
      mockPrisma.order.update.mockResolvedValue(makeUpdatedOrder())

      await compItems(VENUE_ID, ORDER_ID, { itemIds: ['item-1'], reason: 'Food quality issue', staffId: STAFF_ID })

      expect(mockPrisma.orderItem.update).not.toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'item-2' } }))
    })

    it('order total math still correct: Order.discountAmount/total updated by the same compAmount as before', async () => {
      const order = makeOrder()
      mockPrisma.order.findUnique.mockResolvedValue(order)
      mockPrisma.order.update.mockResolvedValue(makeUpdatedOrder())

      await compItems(VENUE_ID, ORDER_ID, { itemIds: ['item-1'], reason: 'Food quality issue', staffId: STAFF_ID })

      // item-1.total = 60; order.discountAmount 0 -> 60; order.total 100 -> 40
      expect(mockPrisma.order.update).toHaveBeenCalledWith(
        expect.objectContaining({
          // El `where` lleva además la versión leída (CAS contra escrituras concurrentes,
          // 2026-09-04); esta prueba guarda la ARITMÉTICA, no la forma del candado.
          where: expect.objectContaining({ id: ORDER_ID }),
          data: expect.objectContaining({ discountAmount: 60, total: 40 }),
        }),
      )
    })

    it('wraps item updates, the order update, and OrderAction creation in a single prisma.$transaction', async () => {
      const order = makeOrder()
      mockPrisma.order.findUnique.mockResolvedValue(order)
      mockPrisma.order.update.mockResolvedValue(makeUpdatedOrder())

      await compItems(VENUE_ID, ORDER_ID, { itemIds: ['item-1'], reason: 'Food quality issue', staffId: STAFF_ID })

      expect(mockPrisma.$transaction).toHaveBeenCalledTimes(1)
    })

    // T-15 (B2c): una cortesía del MÓVIL guarda total 0 y discountAmount = lo regalado. Volver a regalarla desde la terminal le
    // escribía discountAmount 0 y, con la fila espejo de P5, una fila de $0 sin renglones. Ya no se toca.
    const conCortesiaDelMovil = () =>
      makeOrder({
        items: [
          {
            id: 'item-1',
            productName: 'Burger',
            product: { name: 'Burger' },
            sentToKitchenAt: null,
            total: new Decimal(0),
            discountAmount: new Decimal(60),
            isCortesia: true,
          },
          { id: 'item-2', productName: 'Fries', product: { name: 'Fries' }, sentToKitchenAt: null, total: new Decimal(40) },
        ],
      })

    it('🔴 T-15: no vuelve a regalar una cortesía del móvil (total 0): responde 400 y no crea un espejo de $0', async () => {
      mockPrisma.order.findUnique.mockResolvedValue(conCortesiaDelMovil())
      mockPrisma.order.update.mockResolvedValue(makeUpdatedOrder())

      await expect(compItems(VENUE_ID, ORDER_ID, { itemIds: ['item-1'], reason: 'Otra vez', staffId: STAFF_ID })).rejects.toThrow(
        'No items found to comp',
      )
      expect(mockPrisma.orderItem.update).not.toHaveBeenCalled()
      expect(mockPrisma.orderDiscount.create).not.toHaveBeenCalled()
    })

    it('🔴 T-15: la cortesía de toda la cuenta salta los renglones que ya son cortesía', async () => {
      mockPrisma.order.findUnique.mockResolvedValue(conCortesiaDelMovil())
      mockPrisma.order.update.mockResolvedValue(makeUpdatedOrder())

      await compItems(VENUE_ID, ORDER_ID, { itemIds: [], reason: 'Long wait', staffId: STAFF_ID })

      expect(mockPrisma.orderItem.update).toHaveBeenCalledTimes(1)
      expect(mockPrisma.orderItem.update).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'item-2' } }))
    })

    it('🔴 (minor de la revisión de T4) regalar un renglón de total 0 lo marca pero no crea un espejo «Cortesía $0» que nunca se retira', async () => {
      mockPrisma.order.findUnique.mockResolvedValue(
        makeOrder({
          items: [{ id: 'item-1', productName: 'Agua', product: { name: 'Agua' }, sentToKitchenAt: null, total: new Decimal(0) }],
        }),
      )
      mockPrisma.order.update.mockResolvedValue(makeUpdatedOrder())

      await compItems(VENUE_ID, ORDER_ID, { itemIds: ['item-1'], reason: 'Invitación', staffId: STAFF_ID })

      expect(mockPrisma.orderItem.update).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'item-1' } }))
      expect(mockPrisma.orderDiscount.create).not.toHaveBeenCalled()
    })

    // Tarea 7a (hueco del sabotaje «compItems sin restar lo recortado»): sin filas al final (cortesía de $0, su única dirigida
    // retirada), la cabecera es la de antes MENOS lo que el recorte retiró; si no, esos $10 seguían restando sobre los demás.
    it('control — respaldo sin filas: regalar un renglón de $0 que retira su única dirigida le quita esos $10 a la cabecera', async () => {
      const dirigida = {
        id: 'dir',
        name: 'Fijo al agua',
        type: 'FIXED_AMOUNT',
        value: new Decimal(10),
        amount: new Decimal(10),
        taxReduction: new Decimal(0),
        loyaltyTransactionId: null,
        appliedToItemIds: [],
        reparto: { v: 1, alcance: 'DIRIGIDO', conPromociones: null, espejo: false, renglones: { 'item-1': 0 } },
        createdAt: new Date(0),
      }
      mockPrisma.order.findUnique.mockResolvedValue(
        makeOrder({
          total: new Decimal(90),
          discountAmount: new Decimal(10),
          items: [
            { id: 'item-1', productName: 'Agua', product: { name: 'Agua' }, sentToKitchenAt: null, total: new Decimal(0) },
            { id: 'item-2', productName: 'Burger', product: { name: 'Burger' }, sentToKitchenAt: null, total: new Decimal(100) },
          ],
        }),
      )
      // Lecturas de filas: conservar (Σ 10 = cabecera 10, nada que congelar) y el recorte la ven; después ya no hay filas.
      mockPrisma.orderDiscount.findMany
        .mockResolvedValueOnce([dirigida])
        .mockResolvedValueOnce([dirigida])
        .mockResolvedValueOnce([dirigida])
        .mockResolvedValueOnce([dirigida])
      mockPrisma.orderItem.findMany.mockResolvedValueOnce([
        { id: 'item-1', appliedDiscountId: null, isCortesia: false, discountAmount: new Decimal(0) },
      ])
      mockPrisma.order.update.mockResolvedValue(makeUpdatedOrder())

      await compItems(VENUE_ID, ORDER_ID, { itemIds: ['item-1'], reason: 'Invitación', staffId: STAFF_ID })

      expect(mockPrisma.orderDiscount.delete).toHaveBeenCalledWith({ where: { id: 'dir' } })
      expect(mockPrisma.orderDiscount.create).not.toHaveBeenCalled()
      expect(mockPrisma.order.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ discountAmount: 0, total: 100 }) }),
      )
    })
  })

  // ── compItems: whole-order comp on an order that ALREADY has a discount ─────
  //
  // Reproduced on hardware (order cmsetvfft0001c9jxv33p26gl): subtotal $253.00,
  // an existing $25.30 discount already applied, then "cortesía toda la
  // cuenta" (itemIds: []). compAmount is the comped items' GROSS total (253),
  // and the old code did `order.discountAmount + compAmount` unclamped, so the
  // pre-existing discount got double-counted on top of the 100% comp:
  // discountAmount ended at $278.30 (> subtotal) and total at -$25.30 — a
  // negative sale rendered on the terminal as "$-25.30". remainingBalance was
  // already clamped so nobody was undercharged, but the stored money fields —
  // and every report reading them — were corrupted.
  //
  // Fix: a whole-order comp means the guest owes nothing, full stop, regardless
  // of what was already discounted — discountAmount must never exceed
  // subtotal, total must never go negative.
  describe('compItems: whole-order comp never drives discountAmount above subtotal or total below zero', () => {
    it('comping the entire order clamps discountAmount to subtotal and total to 0, even with a pre-existing discount', async () => {
      const order = makeOrder({
        subtotal: new Decimal(253.0),
        total: new Decimal(227.7), // 253.00 - 25.30 (already discounted before the comp)
        discountAmount: new Decimal(25.3), // pre-existing discount, NOT related to the comp
        items: [
          { id: 'item-1', productName: 'Whole check', product: { name: 'Whole check' }, sentToKitchenAt: null, total: new Decimal(253.0) },
        ],
      })
      mockPrisma.order.findUnique.mockResolvedValue(order)
      mockPrisma.order.update.mockResolvedValue(makeUpdatedOrder())

      await compItems(VENUE_ID, ORDER_ID, { itemIds: [], reason: 'Cortesía toda la cuenta', staffId: STAFF_ID })

      const call = mockPrisma.order.update.mock.calls[0][0]
      // 🔴 The money assertions that a false-green sabotage test skipped before:
      // without them, `{ discountAmount: 278.3, total: -25.3 }` would also pass.
      expect(call.data.discountAmount).toBe(253) // clamped to subtotal, NOT 278.3
      expect(call.data.total).toBe(0) // clamped to 0, NOT -25.3
      expect(call.data.discountAmount).toBeLessThanOrEqual(253)
      expect(call.data.total).toBeGreaterThanOrEqual(0)
    })

    it('regression: comping a SUBSET of items on a discounted order still adds normally when it does not exceed subtotal', async () => {
      // Sanity check the clamp doesn't change the ordinary (non-overflow) case:
      // subtotal 100, existing discount 10, comp item worth 30 → 10+30=40 ≤ 100.
      const order = makeOrder({
        subtotal: new Decimal(100),
        total: new Decimal(90),
        discountAmount: new Decimal(10),
      })
      mockPrisma.order.findUnique.mockResolvedValue(order)
      mockPrisma.order.update.mockResolvedValue(makeUpdatedOrder())

      await compItems(VENUE_ID, ORDER_ID, { itemIds: ['item-1'], reason: 'Food quality issue', staffId: STAFF_ID })

      // item-1.total = 60; discountAmount 10 -> 70; total 100 -> 30 (unclamped math, unaffected by the fix)
      expect(mockPrisma.order.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ discountAmount: 70, total: 30 }) }),
      )
    })
  })

  // ── voidItems ──────────────────────────────────────────────────────────────

  describe('voidItems → ITEM_VOIDED', () => {
    // «Anular producto» (Codex r2 #7): `ITEM_VOIDED` se escribe DENTRO de la transacción (`writeLegacyActivityAuditTx`), no con
    // `logAction` después del commit: la anulación no puede quedar sin su asiento en la bitácora del dueño.
    const anulado = () => mockPrisma.activityLog.create.mock.calls.map((c: any[]) => c[0].data).find((d: any) => d.action === 'ITEM_VOIDED')

    it('writes ITEM_VOIDED in the transaction, with the OrderAction', async () => {
      const order = makeOrder()
      mockPrisma.order.findUnique.mockResolvedValue(order)
      mockPrisma.orderItem.deleteMany.mockResolvedValue({ count: 1 })
      mockPrisma.order.update.mockResolvedValue(makeUpdatedOrder())

      await voidItems(VENUE_ID, ORDER_ID, {
        itemIds: ['item-1'],
        reason: 'Wrong item',
        staffId: STAFF_ID,
        expectedVersion: 1,
      })

      expect(mockPrisma.orderAction.create).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ actionType: 'VOID' }) }),
      )

      expect(anulado()).toEqual(
        expect.objectContaining({
          action: 'ITEM_VOIDED',
          entity: 'Order',
          entityId: ORDER_ID,
          venueId: VENUE_ID,
          staffId: STAFF_ID,
          data: expect.objectContaining({ amount: 60, reason: 'Wrong item' }),
        }),
      )
      expect(mockLogAction.mock.calls.find(c => c[0].action === 'ITEM_VOIDED')).toBeUndefined()
      // Sin sesión (no debería pasar en /tpv), como antes: sin nota de vendedor.
      expect(anulado().data).not.toHaveProperty('vendedorSegunElAparato')
    })

    // hz:87f4b879:D1: el autor de anular es quien está en SESIÓN (A, `actorId`), no el vendedor elegido en la terminal (B).
    it('🔴 D1: sesión A, vendedor B ⇒ OrderAction y bitácora de anular a nombre de A; B queda como nota', async () => {
      mockPrisma.order.findUnique.mockResolvedValue(makeOrder())
      mockPrisma.orderItem.deleteMany.mockResolvedValue({ count: 1 })
      mockPrisma.order.update.mockResolvedValue(makeUpdatedOrder())

      await voidItems(VENUE_ID, ORDER_ID, {
        itemIds: ['item-1'],
        reason: 'Error',
        staffId: 'staff-B',
        expectedVersion: 1,
        actorId: 'user-A',
      })

      expect(mockPrisma.orderAction.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ actionType: 'VOID', performedById: 'user-A' }),
      })
      expect(anulado()).toEqual(
        expect.objectContaining({
          action: 'ITEM_VOIDED',
          staffId: 'user-A',
          data: expect.objectContaining({ amount: 60, reason: 'Error', vendedorSegunElAparato: 'staff-B' }),
        }),
      )
      // El vendedor sigue siendo a quien se valida (la venta es suya); la cuenta queda igual que antes.
      expect(mockPrisma.staff.findUnique).toHaveBeenCalledWith({ where: { id: 'staff-B' } })
      expect(mockPrisma.order.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ subtotal: 40, total: 40 }) }),
      )
    })

    it('D1: la sesión ES el vendedor ⇒ sin nota de vendedor', async () => {
      mockPrisma.order.findUnique.mockResolvedValue(makeOrder())
      mockPrisma.orderItem.deleteMany.mockResolvedValue({ count: 1 })
      mockPrisma.order.update.mockResolvedValue(makeUpdatedOrder())

      await voidItems(VENUE_ID, ORDER_ID, {
        itemIds: ['item-1'],
        reason: 'Error',
        staffId: STAFF_ID,
        expectedVersion: 1,
        actorId: STAFF_ID,
      })

      const log = anulado()
      expect(log.staffId).toBe(STAFF_ID)
      expect(log.data).not.toHaveProperty('vendedorSegunElAparato')
    })

    it('🔴 D1: anular un renglón con canje de puntos ⇒ los puntos vuelven a nombre de la sesión (A), no del vendedor (B)', async () => {
      conCanjeDePuntosEnItem1()
      mockPrisma.orderItem.deleteMany.mockResolvedValue({ count: 1 })

      await voidItems(VENUE_ID, ORDER_ID, {
        itemIds: ['item-1'],
        reason: 'Error',
        staffId: 'staff-B',
        expectedVersion: 1,
        actorId: 'user-A',
      })

      esperaDevolucionDePuntosFirmadaPor('sv-A', 'user-A')
      expect(anulado()).toEqual(
        expect.objectContaining({
          action: 'ITEM_VOIDED',
          staffId: 'user-A',
          data: expect.objectContaining({
            descuentosRetirados: [expect.objectContaining({ id: 'canje', pointsRefunded: 500 })],
            vendedorSegunElAparato: 'staff-B',
          }),
        }),
      )
    })
  })

  // ── applyDiscount ──────────────────────────────────────────────────────────

  describe('applyDiscount → DISCOUNT_APPLIED', () => {
    it('fires logAction with action DISCOUNT_APPLIED after orderAction.create', async () => {
      const order = makeOrder()
      mockPrisma.order.findUnique.mockResolvedValue(order)
      mockPrisma.order.update.mockResolvedValue(makeUpdatedOrder({ discountAmount: new Decimal(10) }))

      await applyDiscount(VENUE_ID, ORDER_ID, {
        type: 'FIXED_AMOUNT',
        value: 10,
        reason: 'Promo code',
        staffId: STAFF_ID,
        expectedVersion: 1,
      })

      expect(mockPrisma.orderAction.create).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ actionType: 'DISCOUNT' }) }),
      )

      expect(mockLogAction).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'DISCOUNT_APPLIED',
          entity: 'Order',
          entityId: ORDER_ID,
          venueId: VENUE_ID,
          staffId: STAFF_ID,
          data: expect.objectContaining({ amount: 10, reason: 'Promo code' }),
        }),
      )
    })

    // hz:f34960c5:D5: antes la fila no guardaba autor y la bitácora/OrderAction eran del vendedor elegido (`staffId` del cuerpo).
    it('🔴 D5: sesión A, vendedor B ⇒ fila con la membresía de A, OrderAction y bitácora de A; B queda como nota', async () => {
      mockPrisma.order.findUnique.mockResolvedValue(makeOrder())
      mockPrisma.order.update.mockResolvedValue(makeUpdatedOrder({ discountAmount: new Decimal(10) }))
      mockPrisma.staffVenue.findFirst.mockImplementation(async ({ where }: any) =>
        where.staffId === 'user-A' && where.venueId === VENUE_ID && where.active === true ? { id: 'sv-A' } : null,
      )

      await applyDiscount(VENUE_ID, ORDER_ID, {
        type: 'FIXED_AMOUNT',
        value: 10,
        reason: 'Promo',
        staffId: 'staff-B',
        expectedVersion: 1,
        performedBy: 'user-A',
      })

      // D28: el motivo del personal nunca es el nombre que lee el cliente.
      expect(mockPrisma.orderDiscount.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ appliedById: 'sv-A', name: 'Descuento', reason: 'Promo' }),
      })
      expect(mockPrisma.orderAction.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ actionType: 'DISCOUNT', performedById: 'user-A' }),
      })
      expect(mockLogAction).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'DISCOUNT_APPLIED',
          staffId: 'user-A',
          data: expect.objectContaining({ amount: 10, vendedorSegunElAparato: 'staff-B' }),
        }),
      )
    })

    it('D5: sin sesión (no debería pasar) ⇒ como hoy: sin autor en la fila, a nombre del `staffId` del cuerpo', async () => {
      mockPrisma.order.findUnique.mockResolvedValue(makeOrder())
      mockPrisma.order.update.mockResolvedValue(makeUpdatedOrder({ discountAmount: new Decimal(10) }))

      await applyDiscount(VENUE_ID, ORDER_ID, { type: 'FIXED_AMOUNT', value: 10, reason: 'Promo', staffId: STAFF_ID, expectedVersion: 1 })

      expect(mockPrisma.staffVenue.findFirst).not.toHaveBeenCalled()
      expect(mockPrisma.orderDiscount.create.mock.calls[0][0].data.appliedById).toBeUndefined()
      expect(mockLogAction).toHaveBeenCalledWith(expect.objectContaining({ action: 'DISCOUNT_APPLIED', staffId: STAFF_ID }))
    })
  })

  // ── removeOrderItem ────────────────────────────────────────────────────────

  describe('removeOrderItem → ITEM_REMOVED', () => {
    it('fires logAction with action ITEM_REMOVED (sin sesión, sin autor: como antes)', async () => {
      const order = makeOrder()
      mockPrisma.order.findUnique.mockResolvedValue(order)
      mockPrisma.orderItem.delete.mockResolvedValue({})
      mockPrisma.order.update.mockResolvedValue(makeUpdatedOrder({ subtotal: new Decimal(40), total: new Decimal(40) }))

      await removeOrderItem(VENUE_ID, ORDER_ID, 'item-1', /* expectedVersion */ 1)

      expect(mockLogAction).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'ITEM_REMOVED',
          entity: 'Order',
          entityId: ORDER_ID,
          venueId: VENUE_ID,
          staffId: null, // sin `actorId` (llamadas internas y pruebas viejas)
          data: expect.objectContaining({ itemId: 'item-1', amount: 60 }),
        }),
      )
    })

    it('hz:87f4b879:D5: con la sesión (`actorId`), ITEM_REMOVED queda a su nombre', async () => {
      const order = makeOrder()
      mockPrisma.order.findUnique.mockResolvedValue(order)
      mockPrisma.orderItem.delete.mockResolvedValue({})
      mockPrisma.order.update.mockResolvedValue(makeUpdatedOrder({ subtotal: new Decimal(40), total: new Decimal(40) }))

      await removeOrderItem(VENUE_ID, ORDER_ID, 'item-1', 1, { actorId: STAFF_ID })

      expect(mockLogAction).toHaveBeenCalledWith(expect.objectContaining({ action: 'ITEM_REMOVED', staffId: STAFF_ID }))
    })

    it('🔴 D5: quitar un renglón con canje de puntos ⇒ los puntos vuelven a nombre de la sesión', async () => {
      conCanjeDePuntosEnItem1()

      await removeOrderItem(VENUE_ID, ORDER_ID, 'item-1', 1, { actorId: 'user-A' })

      esperaDevolucionDePuntosFirmadaPor('sv-A', 'user-A')
    })

    it('does NOT fire logAction when item is not found', async () => {
      const order = makeOrder()
      mockPrisma.order.findUnique.mockResolvedValue(order)

      await expect(removeOrderItem(VENUE_ID, ORDER_ID, 'item-MISSING', 1)).rejects.toThrow()
      expect(mockLogAction).not.toHaveBeenCalled()
    })
  })
})
