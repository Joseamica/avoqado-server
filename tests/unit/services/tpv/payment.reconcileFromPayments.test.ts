import { Prisma } from '@prisma/client'
/**
 * Tests: `reconcileOrderFromPayments` cierra —SIN cobro nuevo— la orden cuyos `Payment`
 * COMPLETED ya la cubren pero que se quedó abierta (CONFIRMED/PENDING).
 *
 * Caso semilla ORD-1788276418170 (Testarudo, 1-sep-2026): el cobro quedó COMPLETED y la
 * transición a PAID nunca aterrizó, así que la cuenta seguía pidiendo dinero que el cliente
 * ya había pagado. Lo que fijan estos tests:
 *
 *   1. el cierre lo hace la MISMA transacción del camino de cobro
 *      (`updateOrderTotalsForStandalonePayment`), no una escritura paralela; y NO nace ningún
 *      `Payment` — un cobro fantasma de $0 sería peor que la orden abierta;
 *   2. una orden cuyos cobros NO la cubren se queda como estaba (PARTIAL): reconciliar no
 *      puede cerrar una cuenta a medio pagar.
 *
 * El andamiaje de mocks se copia de `payment.posting-atomicity.test.ts`: la función envuelta
 * arrastra medio módulo (vales por área, inventario, posting durable, lealtad), y necesita a
 * todos sus colaboradores en pie para poder correr de verdad bajo mocks.
 */

import { Decimal } from '@prisma/client/runtime/library'

// D18 (hz:433063d4:D18): estas cuentas no traen renglón de paquete; el gancho de «quedó pagada» sólo activa los sobres, como hoy (la
// entrega de paquetes se prueba con la base real en `paqueteEnElFolio.entrega.integration.test.ts`).
jest.mock('@/services/creditPacks/entregaDelFolio', () => ({
  alQuedarPagadaEnTx: async (tx: unknown, p: unknown) => ({
    ...(await require('@/services/giftCards/giftCardLedger').activarSobresDeCuentaPagadaEnTx(tx, p)),
    paquetes: null,
  }),
}))
jest.mock('@/services/venueSalesGuard', () => ({
  __esModule: true,
  assertVenueSalesEnabled: jest.fn(),
}))

const lockAreaTicketCheckoutMock = jest.fn()
const finalizeAreaTicketPaymentMock = jest.fn()
jest.mock('@/services/mobile/areaTicketV7.mobile.service', () => ({
  // S0 (13-sep): el registrador toma la jerarquía de vales ANTES de arbitrar; aquí no hay sesión (null).
  lockAreaTicketCheckoutHierarchy: jest.fn().mockResolvedValue(null),
  __esModule: true,
  lockAreaTicketCheckoutForPayment: (...a: unknown[]) => lockAreaTicketCheckoutMock(...a),
  finalizeAreaTicketPaymentInTransaction: (...a: unknown[]) => finalizeAreaTicketPaymentMock(...a),
  getAreaTicketLineIdsCoveredByInventoryReservations: jest.fn().mockResolvedValue(new Set()),
}))

jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    order: { findUnique: jest.fn(), update: jest.fn() },
    payment: { create: jest.fn(), findFirst: jest.fn(), findUnique: jest.fn(), findMany: jest.fn() },
    venueTransaction: { create: jest.fn() },
    shift: { findFirst: jest.fn(), update: jest.fn() },
    staffVenue: { findFirst: jest.fn() },
    paymentAllocation: { create: jest.fn() },
    review: { create: jest.fn() },
    serializedItem: { updateMany: jest.fn() },
    areaTicketInventoryReservation: { findMany: jest.fn() },
    areaTicketCheckoutSession: { findFirst: jest.fn(), updateMany: jest.fn() },
    areaTicketPaymentAttempt: { findFirst: jest.fn(), updateMany: jest.fn() },
    rawMaterial: { findUnique: jest.fn() },
    orderCustomer: { findMany: jest.fn() },
    activityLog: { create: jest.fn().mockResolvedValue({}) },
    inventoryPosting: { findUnique: jest.fn(), create: jest.fn(), updateMany: jest.fn() },
    inventoryPostingLine: { findMany: jest.fn() },
    $transaction: jest.fn(),
  },
}))

jest.mock('@/config/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}))

jest.mock('@/services/dashboard/productInventoryIntegration.service', () => ({
  deductInventoryForProduct: jest.fn(),
  getProductInventoryStatus: jest.fn(),
  getProductInventoryMethod: jest.fn(),
  getProductInventoryMethods: jest.fn(),
}))

jest.mock('@/services/dashboard/inventoryRestock.service', () => ({
  restockOrderItems: jest.fn(),
  restockItem: jest.fn(),
}))

jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))
jest.mock('@/services/referrals/referralQualification.service', () => ({ onOrderPaid: jest.fn() }))
jest.mock('@/services/tpv/digitalReceipt.tpv.service', () => ({ generateDigitalReceipt: jest.fn() }))
jest.mock('@/communication/sockets/managers/socketManager', () => ({
  __esModule: true,
  default: { getBroadcastingService: jest.fn(() => null) },
}))
jest.mock('@/services/payments/transactionCost.service', () => ({ createTransactionCost: jest.fn() }))
jest.mock('@/services/dashboard/autoReorder.service', () => ({ runAutoReorderForVenue: jest.fn() }))

// El vale de inventario se mockea para poder observar si NACE: reconciliar una orden que ya
// estaba cubierta no puede volver a mover stock.
const createSalePostingInTxMock = jest.fn()
jest.mock('@/services/inventory/inventoryPosting.service', () => ({
  __esModule: true,
  createSalePostingInTx: (...a: unknown[]) => createSalePostingInTxMock(...a),
  applySalePosting: jest.fn(),
}))

// R8 (tarjetas de regalo): el reconciliador que cierra una cuenta ya cubierta activa sus sobres aunque no nazca vale.
const activarSobresMock = jest.fn()
jest.mock('@/services/giftCards/giftCardLedger', () => ({
  __esModule: true,
  activarSobresDeCuentaPagadaEnTx: (...a: unknown[]) => activarSobresMock(...a),
}))

import prisma from '@/utils/prismaClient'
import logger from '@/config/logger'
import * as productInventoryService from '@/services/dashboard/productInventoryIntegration.service'
import { reconcileOrderFromPayments } from '@/services/tpv/payment.tpv.service'

const p = prisma as unknown as Record<string, Record<string, jest.Mock>> & { $transaction: jest.Mock }

/**
 * The write transaction double, distinct from the global client: Order lock (`$queryRaw`), reread of the inputs under
 * it (by default the same row the pre-read returned, i.e. nothing changed meanwhile), then the write.
 */
const lockedTx = (update: jest.Mock, reread: jest.Mock = jest.fn(() => p.order.findUnique.mock.results.slice(-1)[0]?.value)) => ({
  $queryRaw: jest.fn(async (_sql: unknown, ...values: unknown[]) => [{ id: values[0] }]),
  order: { findFirst: reread, update },
  inventoryPosting: { findUnique: jest.fn(), create: jest.fn() },
})

describe('reconcileOrderFromPayments — la orden cobrada que quedó abierta (ORD-1788276418170)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    // Orden CONFIRMED/PENDING con un cobro COMPLETED que la cubre (65 + 9.75 de propina).
    p.order.findUnique.mockResolvedValue({
      id: 'ord-1',
      venueId: 'v1',
      status: 'CONFIRMED',
      paymentStatus: 'PENDING',
      subtotal: new Decimal(65),
      discountAmount: new Decimal(0),
      tipAmount: new Decimal(9.75),
      total: new Decimal(74.75),
      servedById: 'staff-1',
      createdById: 'staff-1',
      tableId: null,
      customer: null,
      payments: [{ amount: new Decimal(65), tipAmount: new Decimal(9.75), type: 'REGULAR' }],
      items: [
        {
          id: 'it-1',
          productId: 'prod-1',
          quantity: 1,
          areaTicketLineId: null,
          product: { id: 'prod-1', name: 'Café', trackInventory: false },
          modifiers: [],
          paymentAllocations: [],
        },
      ],
    })
    // Colaboradores del camino de cobro: no deciden nada aquí, pero la función envuelta los
    // consulta y sin ellos reventaría por el andamiaje, no por el comportamiento bajo prueba.
    createSalePostingInTxMock.mockResolvedValue({ id: 'posting-1', status: 'PENDING' })
    lockAreaTicketCheckoutMock.mockResolvedValue(null)
    finalizeAreaTicketPaymentMock.mockResolvedValue({ areaTicketOrder: false })
    p.orderCustomer.findMany.mockResolvedValue([])
    p.areaTicketInventoryReservation.findMany.mockResolvedValue([])
    p.inventoryPostingLine.findMany.mockResolvedValue([])
    p.inventoryPosting.updateMany.mockResolvedValue({ count: 1 })
    ;(productInventoryService.deductInventoryForProduct as jest.Mock).mockResolvedValue({ inventoryMethod: 'QUANTITY' })
    ;(productInventoryService.getProductInventoryStatus as jest.Mock).mockResolvedValue({
      inventoryMethod: 'QUANTITY',
      available: true,
      currentStock: 100,
    })
  })

  it('marca la orden PAID + COMPLETED con sus cobros existentes, sin crear ningún Payment nuevo', async () => {
    const fakeTx = lockedTx(
      jest.fn().mockResolvedValue({ id: 'ord-1', venueId: 'v1', status: 'COMPLETED', paymentStatus: 'PAID', items: [] }),
    )
    p.$transaction.mockImplementation(async (fn: (tx: unknown) => unknown) => fn(fakeTx))

    const resultado = await reconcileOrderFromPayments('ord-1')

    // El contrato que consume el barrido: la orden que cerró, su aviso de inventario y que SÍ escribió (T8-R3).
    expect(resultado).toEqual({ orderId: 'ord-1', warning: null, written: true })
    expect(p.$transaction).toHaveBeenCalledTimes(1)
    expect(fakeTx.order.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'ord-1' },
        data: expect.objectContaining({
          paymentStatus: 'PAID',
          status: 'COMPLETED',
          remainingBalance: 0,
          paidAmount: 74.75,
          total: 74.75,
          tipAmount: 9.75,
        }),
      }),
    )
    expect(p.payment.create).not.toHaveBeenCalled()
    // Los cobros ya cubrían la cuenta ANTES de este cierre (`settledBeforeThisPayment`), así
    // que no nace un segundo vale: reconciliar no puede volver a descontar mercancía.
    expect(createSalePostingInTxMock).not.toHaveBeenCalled()
  })

  it('[repetirNoDuplica:updateOrderTotalsForStandalonePayment] el intento ABORTADO (40P01) no deja nada: la pasada reintenta la escritura completa y sólo el ganador cuenta', async () => {
    // Intento 1: escribe (order.update) y se aborta; intento 2: escribe de nuevo y hace commit.
    const update = jest
      .fn()
      .mockResolvedValueOnce({ id: 'ord-ABORTADO', venueId: 'v1', status: 'COMPLETED', paymentStatus: 'PAID', items: [] })
      .mockResolvedValue({ id: 'ord-1', venueId: 'v1', status: 'COMPLETED', paymentStatus: 'PAID', items: [] })
    let llamada = 0
    p.$transaction.mockImplementation(async (fn: (tx: unknown) => unknown) => {
      llamada++
      const r = await fn(lockedTx(update))
      if (llamada === 1) throw Object.assign(new Error('deadlock detected'), { code: '40P01' })
      return r
    })

    const resultado = await reconcileOrderFromPayments('ord-1')

    expect(llamada).toBe(2)
    expect(update).toHaveBeenCalledTimes(2)
    expect(resultado).toEqual({ orderId: 'ord-1', warning: null, written: true })
    expect(createSalePostingInTxMock).not.toHaveBeenCalled()
  })

  it('R8: cerrar una cuenta ya cubierta activa sus sobres en la MISMA tx aunque no nazca vale (idempotente)', async () => {
    activarSobresMock.mockResolvedValue({ activated: ['gc-1'] })
    const renglones = [{ id: 'it-1', giftCardId: 'gc-1' }]
    const fakeTx = lockedTx(
      jest.fn().mockResolvedValue({ id: 'ord-1', venueId: 'v1', status: 'COMPLETED', paymentStatus: 'PAID', items: renglones }),
    )
    p.$transaction.mockImplementation(async (fn: (tx: unknown) => unknown) => fn(fakeTx))

    await reconcileOrderFromPayments('ord-1')

    expect(createSalePostingInTxMock).not.toHaveBeenCalled()
    expect(activarSobresMock).toHaveBeenCalledWith(fakeTx, expect.objectContaining({ venueId: 'v1', orderId: 'ord-1', items: renglones }))
  })

  it('no toca una orden cuyos cobros NO la cubren', async () => {
    p.order.findUnique.mockResolvedValue({
      id: 'ord-2',
      venueId: 'v1',
      status: 'CONFIRMED',
      paymentStatus: 'PARTIAL',
      subtotal: new Decimal(100),
      discountAmount: new Decimal(0),
      tipAmount: new Decimal(0),
      total: new Decimal(100),
      servedById: 'staff-1',
      createdById: 'staff-1',
      tableId: null,
      customer: null,
      payments: [{ amount: new Decimal(40), tipAmount: new Decimal(0), type: 'REGULAR' }],
      items: [],
    })
    const fakeTx = lockedTx(
      jest.fn().mockResolvedValue({ id: 'ord-2', venueId: 'v1', status: 'CONFIRMED', paymentStatus: 'PARTIAL', items: [] }),
    )
    p.$transaction.mockImplementation(async (fn: (tx: unknown) => unknown) => fn(fakeTx))

    await reconcileOrderFromPayments('ord-2')

    const data = fakeTx.order.update.mock.calls[0][0].data
    expect(data).not.toHaveProperty('status')
    expect(data).toMatchObject({ paymentStatus: 'PARTIAL', paidAmount: 40, remainingBalance: 60 })
  })

  // hz:nube0000:na386bd5: el centavo se compara en centavos enteros. En pesos flotantes 20 − 19.99 pasa de 0.01 y la cuenta
  // se quedaba PARTIAL aunque el cobro en vivo (Decimal) la da por pagada.
  it.each([
    [19.99, 'PAID'],
    [20, 'PAID'],
    [19.98, 'PARTIAL'],
  ])('una cuenta de $20.00 con un cobro de $%d queda %s', async (cobrado, paymentStatus) => {
    p.order.findUnique.mockResolvedValue({
      id: 'ord-3',
      venueId: 'v1',
      status: 'CONFIRMED',
      paymentStatus: 'PARTIAL',
      subtotal: new Decimal(20),
      discountAmount: new Decimal(0),
      tipAmount: new Decimal(0),
      total: new Decimal(20),
      servedById: 'staff-1',
      createdById: 'staff-1',
      tableId: null,
      customer: null,
      payments: [{ amount: new Decimal(cobrado), tipAmount: new Decimal(0), type: 'REGULAR' }],
      items: [],
    })
    const fakeTx = lockedTx(jest.fn().mockResolvedValue({ id: 'ord-3', venueId: 'v1', status: 'CONFIRMED', paymentStatus, items: [] }))
    p.$transaction.mockImplementation(async (fn: (tx: unknown) => unknown) => fn(fakeTx))

    await reconcileOrderFromPayments('ord-3')

    expect(fakeTx.order.update.mock.calls[0][0].data).toMatchObject({ paymentStatus, paidAmount: cobrado })
    // Ya estaba cubierta antes de este cierre: conciliar no puede abrir otro vale y volver a descontar mercancía.
    expect(createSalePostingInTxMock).not.toHaveBeenCalled()
  })

  it('reescribe la propina de la orden desde sus cobros (mismo comportamiento que un cobro en vivo)', async () => {
    // La orden trae 9.75 de propina y 74.75 de total, pero su ÚNICO cobro COMPLETED no lleva
    // propina. El cierre recalcula desde los pagos: gana la propina de los `Payment`, no la de la
    // orden — 0 de propina y 65 de total. No es daño colateral del barrido: es exactamente lo que
    // hace un cobro en vivo por este mismo camino.
    p.order.findUnique.mockResolvedValue({
      id: 'ord-3',
      venueId: 'v1',
      status: 'CONFIRMED',
      paymentStatus: 'PENDING',
      subtotal: new Decimal(65),
      discountAmount: new Decimal(0),
      tipAmount: new Decimal(9.75),
      total: new Decimal(74.75),
      servedById: 'staff-1',
      createdById: 'staff-1',
      tableId: null,
      customer: null,
      payments: [{ amount: new Decimal(65), tipAmount: new Decimal(0), type: 'REGULAR' }],
      items: [],
    })
    const fakeTx = lockedTx(
      jest.fn().mockResolvedValue({ id: 'ord-3', venueId: 'v1', status: 'COMPLETED', paymentStatus: 'PAID', items: [] }),
    )
    p.$transaction.mockImplementation(async (fn: (tx: unknown) => unknown) => fn(fakeTx))

    await reconcileOrderFromPayments('ord-3')

    expect(fakeTx.order.update.mock.calls[0][0].data).toMatchObject({
      paymentStatus: 'PAID',
      status: 'COMPLETED',
      tipAmount: 0,
      total: 65,
      paidAmount: 65,
      remainingBalance: 0,
    })
  })

  /**
   * 🔴 EL CARGO POR SERVICIO CUENTA — auditoría de Codex, 2-sep-2026.
   *
   * `Order.serviceChargeAmount` (propina automática por grupo, descorche, entrega) es, según el
   * propio schema, «INGRESO GRAVABLE del negocio: SUMA al total y entra al corte y al CFDI» — a
   * diferencia de la propina, que pasa al mesero. El recálculo del cierre lo omitía, así que una
   * cuenta de $100 + $10 de cargo con $100 cobrados se daba por SALDADA, se le reescribía el
   * total a $100 y se cerraba: $10 desaparecían del corte sin que nada fallara.
   *
   * `computeOrderBalance` (`shared/orderBalance.ts`) —la aritmética canónica que ya usan el
   * efectivo móvil y los vales por área— siempre lo sumó. Este camino era el que discrepaba.
   */
  const ordenConCargo = (payments: { amount: Decimal; tipAmount: Decimal; type: string }[]) => ({
    id: 'ord-svc',
    venueId: 'v1',
    status: 'CONFIRMED',
    paymentStatus: 'PARTIAL',
    subtotal: new Decimal(100),
    discountAmount: new Decimal(0),
    serviceChargeAmount: new Decimal(10),
    tipAmount: new Decimal(0),
    total: new Decimal(110),
    servedById: 'staff-1',
    createdById: 'staff-1',
    tableId: null,
    customer: null,
    payments,
    items: [],
  })

  const txDeCierre = () => {
    const fakeTx = lockedTx(
      jest.fn().mockResolvedValue({ id: 'ord-svc', venueId: 'v1', status: 'CONFIRMED', paymentStatus: 'PARTIAL', items: [] }),
    )
    p.$transaction.mockImplementation(async (fn: (tx: unknown) => unknown) => fn(fakeTx))
    return fakeTx
  }

  it('NO cierra una cuenta cuyos cobros cubren la mercancía pero no el cargo por servicio', async () => {
    p.order.findUnique.mockResolvedValue(ordenConCargo([{ amount: new Decimal(100), tipAmount: new Decimal(0), type: 'REGULAR' }]))
    const fakeTx = txDeCierre()

    await reconcileOrderFromPayments('ord-svc')

    const data = fakeTx.order.update.mock.calls[0][0].data
    // Sigue debiendo los $10 del cargo: ni PAID, ni COMPLETED, ni total reescrito a la baja.
    expect(data).not.toHaveProperty('status')
    expect(data).toMatchObject({ paymentStatus: 'PARTIAL', total: 110, paidAmount: 100, remainingBalance: 10 })
  })

  it('SÍ cierra la misma cuenta cuando los cobros cubren mercancía + cargo por servicio', async () => {
    p.order.findUnique.mockResolvedValue(ordenConCargo([{ amount: new Decimal(110), tipAmount: new Decimal(0), type: 'REGULAR' }]))
    const fakeTx = txDeCierre()

    await reconcileOrderFromPayments('ord-svc')

    expect(fakeTx.order.update.mock.calls[0][0].data).toMatchObject({
      paymentStatus: 'PAID',
      status: 'COMPLETED',
      total: 110,
      paidAmount: 110,
      remainingBalance: 0,
    })
  })

  it('la propina sigue FUERA de lo que la cuenta debe: se suma al total y también a lo pagado', async () => {
    // $100 de mercancía + $10 de cargo, cobrados con $110 y $15 de propina encima. El total
    // canónico lleva la propina (125) y lo pagado también (125): la cuenta queda saldada, y el
    // cargo NO se paga con la propina del mesero.
    p.order.findUnique.mockResolvedValue(ordenConCargo([{ amount: new Decimal(110), tipAmount: new Decimal(15), type: 'REGULAR' }]))
    const fakeTx = txDeCierre()

    await reconcileOrderFromPayments('ord-svc')

    expect(fakeTx.order.update.mock.calls[0][0].data).toMatchObject({
      paymentStatus: 'PAID',
      status: 'COMPLETED',
      tipAmount: 15,
      total: 125,
      paidAmount: 125,
      remainingBalance: 0,
    })
  })

  it('una orden SIN cargo por servicio se comporta exactamente igual que antes (regresión)', async () => {
    // El campo puede llegar ausente (mocks viejos, `select` parciales) o en 0: los dos casos
    // tienen que dar el MISMO resultado que daba el código anterior al arreglo.
    for (const cargo of [undefined, new Decimal(0)]) {
      jest.clearAllMocks()
      p.order.findUnique.mockResolvedValue({
        ...ordenConCargo([{ amount: new Decimal(100), tipAmount: new Decimal(0), type: 'REGULAR' }]),
        serviceChargeAmount: cargo,
        total: new Decimal(100),
      })
      const fakeTx = txDeCierre()

      await reconcileOrderFromPayments('ord-svc')

      expect(fakeTx.order.update.mock.calls[0][0].data).toMatchObject({
        paymentStatus: 'PAID',
        status: 'COMPLETED',
        total: 100,
        paidAmount: 100,
        remainingBalance: 0,
      })
    }
  })
  // ── Plan 3b T7-R1: a writer can commit between the pre-read and the write ─────────────────────
  describe('the write transaction locks the Order and rereads its inputs before writing', () => {
    const paidOpen = (subtotal: number) => ({
      id: 'ord-1',
      venueId: 'v1',
      status: 'CONFIRMED',
      paymentStatus: 'PENDING',
      subtotal: new Decimal(subtotal),
      discountAmount: new Decimal(0),
      serviceChargeAmount: new Decimal(0),
      tipAmount: new Decimal(0),
      total: new Decimal(subtotal),
      servedById: 'staff-1',
      createdById: 'staff-1',
      tableId: null,
      customer: null,
      payments: [{ amount: new Decimal(150), tipAmount: new Decimal(0), type: 'REGULAR' }],
      items: [],
    })
    const txReading = (reread: unknown) =>
      lockedTx(jest.fn().mockResolvedValue({ id: 'ord-1', venueId: 'v1', tableId: null, items: [] }), jest.fn().mockResolvedValue(reread))
    const skipWarning = [expect.stringContaining('[StandaloneTotals]'), expect.objectContaining({ orderId: 'ord-1', venueId: 'v1' })]
    // `mockImplementationOnce` / `mockResolvedValueOnce` queues survive `jest.clearAllMocks()`: none may leak into the next test.
    afterEach(() => {
      p.$transaction.mockReset()
      p.order.findUnique.mockReset()
    })

    it('takes the Order lock on the transaction, rereads under it, and only then writes', async () => {
      const fakeTx = lockedTx(
        jest.fn().mockResolvedValue({ id: 'ord-1', venueId: 'v1', status: 'COMPLETED', paymentStatus: 'PAID', items: [] }),
      )
      p.$transaction.mockImplementation(async (fn: (tx: unknown) => unknown) => fn(fakeTx))

      await reconcileOrderFromPayments('ord-1')

      const [lock] = fakeTx.$queryRaw.mock.invocationCallOrder
      const [reread] = fakeTx.order.findFirst.mock.invocationCallOrder
      const [write] = fakeTx.order.update.mock.invocationCallOrder
      expect(lock).toBeLessThan(reread)
      expect(reread).toBeLessThan(write)
      expect(
        Prisma.sql(fakeTx.$queryRaw.mock.calls[0][0] as TemplateStringsArray, ...fakeTx.$queryRaw.mock.calls[0].slice(1)).values,
      ).toEqual(['ord-1', 'v1'])
      expect(fakeTx.order.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'ord-1', venueId: 'v1' } }))
      // Distinct doubles: the global client has no `$queryRaw` and did only the pre-read.
      expect((prisma as unknown as { $queryRaw?: unknown }).$queryRaw).toBeUndefined()
      expect(p.order.findUnique).toHaveBeenCalledTimes(1)
    })

    it('inputs changed under the lock: writes nothing, reruns once from a fresh read and writes that', async () => {
      // Pre-read: $150 of goods covered by the $150 payment. Under the lock a $20 line is already there.
      p.order.findUnique.mockResolvedValueOnce(paidOpen(150)).mockResolvedValueOnce(paidOpen(170))
      const stale = txReading(paidOpen(170))
      const fresh = txReading(paidOpen(170))
      p.$transaction
        .mockImplementationOnce(async (fn: (tx: unknown) => unknown) => fn(stale))
        .mockImplementationOnce(async (fn: (tx: unknown) => unknown) => fn(fresh))

      await expect(reconcileOrderFromPayments('ord-1')).resolves.toEqual({ orderId: 'ord-1', warning: null, written: true })

      expect(stale.order.update).not.toHaveBeenCalled()
      expect(p.order.findUnique).toHaveBeenCalledTimes(2)
      expect(fresh.order.update).toHaveBeenCalledTimes(1)
      const data = fresh.order.update.mock.calls[0][0].data
      expect(data).toMatchObject({ paymentStatus: 'PARTIAL', total: 170, paidAmount: 150, remainingBalance: 20 })
      expect(data).not.toHaveProperty('status')
      expect(logger.warn).not.toHaveBeenCalledWith(...skipWarning)
    })

    it('inputs changed again during the rerun: writes nothing and warns — the sweep takes the order on its next tick', async () => {
      p.order.findUnique.mockResolvedValueOnce(paidOpen(150)).mockResolvedValueOnce(paidOpen(170))
      const first = txReading(paidOpen(170))
      const second = txReading(paidOpen(190))
      p.$transaction
        .mockImplementationOnce(async (fn: (tx: unknown) => unknown) => fn(first))
        .mockImplementationOnce(async (fn: (tx: unknown) => unknown) => fn(second))

      // T8-R3: the sweep must be able to tell this skip from a write — it audits ORDER_RECONCILED_PAID only for writes.
      await expect(reconcileOrderFromPayments('ord-1')).resolves.toEqual({ orderId: 'ord-1', warning: null, written: false })

      expect(first.order.update).not.toHaveBeenCalled()
      expect(second.order.update).not.toHaveBeenCalled()
      expect(p.$transaction).toHaveBeenCalledTimes(2)
      // Its payments already covered the order before this pass (settledBeforeThisPayment): no settlement effect is due,
      // so it keeps the warn — and the text no longer promises that the sweep runs settlement effects.
      expect(logger.warn).toHaveBeenCalledWith(...skipWarning)
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('never runs settlement effects'), expect.anything())
      expect(logger.error).not.toHaveBeenCalledWith(expect.stringContaining('F1_EFECTOS_OMITIDOS'), expect.anything())
    })

    it('a pass that would SETTLE the order, skipped twice, logs F1_EFECTOS_OMITIDOS at error with the effects not applied', async () => {
      // 100% courtesy with no payment yet: nothing left to pay, so this pass computes isFullyPaid && !settledBeforeThisPayment
      // — it is the pass that would create the inventory posting and award loyalty. The sweep never replays those (T8-R3).
      const courtesy = (subtotal: number) => ({ ...paidOpen(subtotal), discountAmount: new Decimal(subtotal), payments: [] })
      p.order.findUnique.mockResolvedValueOnce(courtesy(150)).mockResolvedValueOnce(courtesy(170))
      const first = txReading(courtesy(170))
      const second = txReading(courtesy(190))
      p.$transaction
        .mockImplementationOnce(async (fn: (tx: unknown) => unknown) => fn(first))
        .mockImplementationOnce(async (fn: (tx: unknown) => unknown) => fn(second))

      await expect(reconcileOrderFromPayments('ord-1')).resolves.toEqual({ orderId: 'ord-1', warning: null, written: false })

      expect(second.order.update).not.toHaveBeenCalled()
      expect(createSalePostingInTxMock).not.toHaveBeenCalled()
      expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('F1_EFECTOS_OMITIDOS'), {
        paymentId: null,
        orderId: 'ord-1',
        venueId: 'v1',
        efectosNoAplicados: [
          'vale de inventario (createSalePostingInTx)',
          'descuento de inventario (deductInventoryForProduct, markAsSold)',
          'lealtad (loyaltyEligibleAt, awardLoyaltyForPaidOrder)',
          'cupones (finalizeCouponsForOrder)',
          'referido (onOrderPaid)',
        ],
      })
      expect(logger.warn).not.toHaveBeenCalledWith(...skipWarning)
    })

    it('a lock that finds no Order keeps the not-found behavior and writes nothing', async () => {
      const fakeTx = lockedTx(jest.fn())
      fakeTx.$queryRaw.mockResolvedValue([])
      p.$transaction.mockImplementation(async (fn: (tx: unknown) => unknown) => fn(fakeTx))

      await expect(reconcileOrderFromPayments('ord-1')).rejects.toThrow('Order ord-1 not found for total update')
      expect(fakeTx.order.findFirst).not.toHaveBeenCalled()
      expect(fakeTx.order.update).not.toHaveBeenCalled()
    })
  })
})
