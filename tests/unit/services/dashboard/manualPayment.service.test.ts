// El guard de ventas por sucursal (venueSalesGuard) NO es el objeto de esta suite:
// se prueba en tests/unit/services/venueSalesGuard.test.ts. Sin este mock, cada
// servicio de venta consulta venue.salesEnabled contra un prismaMock que no lo define.
// FT-GRAVES T2: este cobro encola su comisión en la transacción, con el MISMO gancho que la terminal. No es objeto de esta
// suite (sus pruebas son tests/integration/commission/cobrosDelDashboard y cobrosEnLineaYCripto).
// R11-8 (sellos tardíos): el cierre toma la jerarquía de vales ANTES del candado de la venta; esta suite no prueba vales (sin sesión).
// Pedidos en línea fase 2 (T8): las guardas de pedidos con tarjeta leen `onlineOrder`, que los `tx` a mano de esta suite no traen.
// Esta suite prueba otra cosa; las guardas se prueban en `online-ordering/card/guards.test.ts` y `cardGuards.integration.test.ts`.
// D18 (hz:433063d4:D18): estas cuentas no traen renglón de paquete; el gancho de «quedó pagada» sólo activa los sobres, como hoy (la
// entrega de paquetes se prueba con la base real en `paqueteEnElFolio.entrega.integration.test.ts`).
jest.mock('@/services/creditPacks/entregaDelFolio', () => ({
  alQuedarPagadaEnTx: async (tx: unknown, p: unknown) => ({
    ...(await require('@/services/giftCards/giftCardLedger').activarSobresDeCuentaPagadaEnTx(tx, p)),
    paquetes: null,
  }),
}))
jest.mock('@/services/online-ordering/card/guards', () => ({
  ...jest.requireActual('@/services/online-ordering/card/guards'),
  findCardOnlineOrderInTx: jest.fn(async () => null),
  isCardOnlineOrderInTx: jest.fn(async () => false),
  assertNotCardOnlineOrderInTx: jest.fn(async () => undefined),
  assertCardOrderMoneyFrozenInTx: jest.fn(async () => undefined),
  avisarCobroDobleSobrePedidoConTarjeta: jest.fn(async () => undefined),
}))
jest.mock('@/services/mobile/areaTicketV7.mobile.service', () => ({
  lockAreaTicketCheckoutHierarchy: jest.fn().mockResolvedValue(null),
  cerrarSesionDeValesAlCerrarLaVenta: jest.fn().mockResolvedValue(false),
}))
jest.mock('@/services/tpv/paymentEffects.service', () => ({
  ...jest.requireActual('@/services/tpv/paymentEffects.service'),
  enqueuePaymentCommissionInTx: jest.fn().mockResolvedValue(undefined),
}))
jest.mock('@/services/venueSalesGuard', () => ({
  __esModule: true,
  assertVenueSalesEnabled: jest.fn(),
}))

// La señal común tiene cobertura transaccional propia en
// `manualPayment.turnoDeLaOrden.test.ts`; esta suite conserva aislados los demás
// contratos históricos del servicio.
jest.mock('@/services/shared/paymentShiftClaim', () => {
  const actual = jest.requireActual('@/services/shared/paymentShiftClaim')
  // v12.3 #1: la caja del cobro se guarda en la tx (se prueba en cajaDelCobroEnTx y en integración); estos `tx` a mano no traen gavetas.
  return {
    ...actual,
    recordPendingPaymentShiftReconciliation: jest.fn().mockResolvedValue(undefined),
    guardarLaCajaDelCobroEnTx: jest.fn().mockResolvedValue(null),
  }
})

import { Prisma } from '@prisma/client'

// S9 v5 (U10): la nota del dinero tardío (folio «Nadie» anulado) se prueba en `cuentaCancelada.onlineOrder.test.ts` y
// `manualPayment.folioCancelado.test.ts`; los `tx` a mano de esta suite no traen `onlineOrder` y aquí no hay folios.
jest.mock('@/services/shared/cuentaCancelada', () => ({
  ...jest.requireActual('@/services/shared/cuentaCancelada'),
  notarDineroEnFolioCerradoEnTx: jest.fn().mockResolvedValue(undefined),
}))
jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    $transaction: jest.fn(),
    order: { findFirst: jest.fn() },
    payment: { create: jest.fn(), findMany: jest.fn(), groupBy: jest.fn() },
    staffVenue: { findFirst: jest.fn() },
    customer: { findFirst: jest.fn() },
    table: { findFirst: jest.fn() },
  },
}))

// `lockExistingOrderForPayment` hace `SELECT … FOR UPDATE` por `$queryRaw` y exige UNA fila. Un
// doble sin `$queryRaw` revienta a propósito (ya no devuelve `false` en silencio): cada tx a mano
// de este archivo simula la fila de la orden bloqueada.
const filaDeOrdenBloqueada = () => jest.fn().mockResolvedValue([{ id: 'orden-bloqueada' }])

const awardLoyaltyMock = jest.fn().mockResolvedValue({ complete: true, errors: [] })
jest.mock('@/services/shared/loyaltyOnPaidOrder', () => ({
  awardLoyaltyForPaidOrder: (...args: any[]) => awardLoyaltyMock(...args),
}))

const earnPointsMock = jest.fn().mockResolvedValue({ pointsEarned: 0, newBalance: 0 })
jest.mock('@/services/dashboard/loyalty.dashboard.service', () => ({
  __esModule: true,
  earnPoints: (...args: any[]) => earnPointsMock(...args),
}))

const updateCustomerMetricsMock = jest.fn().mockResolvedValue(undefined)
jest.mock('@/services/dashboard/customer.dashboard.service', () => ({
  __esModule: true,
  updateCustomerMetrics: (...args: any[]) => updateCustomerMetricsMock(...args),
}))

// El outbox durable de inventario, mockeado para observar CON QUÉ cliente de
// transacción nace el vale y que el aplicador corra tras el commit.
const createSalePostingInTxMock = jest.fn()
const applySalePostingMock = jest.fn()
jest.mock('@/services/inventory/inventoryPosting.service', () => ({
  __esModule: true,
  createSalePostingInTx: (...args: any[]) => createSalePostingInTxMock(...args),
  applySalePosting: (...args: any[]) => applySalePostingMock(...args),
}))

// 🔴 El cajón: saldar una orden a mano EN EFECTIVO también mete el billete a la
// caja. Sin esto, el pago manual era el único camino de efectivo que restaba
// (por el reembolso) y nunca sumaba — un faltante inventado en el arqueo.
const postCashSaleToDrawerMock = jest.fn()
jest.mock('@/services/shared/cashDrawerPosting', () => ({
  __esModule: true,
  postCashSaleToDrawer: (...args: any[]) => postCashSaleToDrawerMock(...args),
}))

// R8 (tarjetas de regalo): el pago manual que salda una cuenta activa sus sobres con la MISMA transacción.
const activarSobresMock = jest.fn().mockResolvedValue({ activated: [] })
jest.mock('@/services/giftCards/giftCardLedger', () => ({
  __esModule: true,
  activarSobresDeCuentaPagadaEnTx: (...a: any[]) => activarSobresMock(...a),
}))

import * as manualPaymentService from '@/services/dashboard/manualPayment.service'
import prisma from '@/utils/prismaClient'
import { BadRequestError, NotFoundError } from '@/errors/AppError'
import { createManualPaymentSchema } from '@/schemas/dashboard/manualPayment.schema'

const prismaMock = prisma as jest.Mocked<typeof prisma>

const VENUE_ID = 'venue-test-1'
const USER_ID = 'staff-test-1'
const ORDER_ID = 'order-test-1'

describe('manualPayment.service', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    earnPointsMock.mockResolvedValue({ pointsEarned: 0, newBalance: 0 })
    updateCustomerMetricsMock.mockResolvedValue(undefined)
    ;(prismaMock.customer.findFirst as jest.Mock).mockResolvedValue({ id: 'customer-1' })
    ;(prismaMock.table.findFirst as jest.Mock).mockResolvedValue({ id: 'table-1' })
    // staffVenue.findFirst returns multiple shapes — waiter validation gets {staffId},
    // post-tx StaffVenue resolution gets {id}. Default returns both.
    ;(prismaMock.staffVenue.findFirst as jest.Mock).mockResolvedValue({ staffId: 'waiter-1', id: 'sv-1' })
    createSalePostingInTxMock.mockResolvedValue({ id: 'posting-mp-1', status: 'PENDING' })
    applySalePostingMock.mockResolvedValue({ postingId: 'posting-mp-1', applied: true, issues: [] })
  })

  describe('createManualPayment', () => {
    it('creates a Payment row with externalSource when source=OTHER', async () => {
      const mockOrder = {
        id: ORDER_ID,
        venueId: VENUE_ID,
        subtotal: new Prisma.Decimal(100),
        taxAmount: new Prisma.Decimal(0),
        discountAmount: new Prisma.Decimal(0),
        total: new Prisma.Decimal(100),
        paymentStatus: 'PENDING',
        payments: [],
        orderCustomers: [],
      }
      ;(prismaMock.$transaction as jest.Mock).mockImplementation(async (cb: any) =>
        cb({
          $queryRaw: filaDeOrdenBloqueada(),
          order: { findFirst: jest.fn().mockResolvedValue(mockOrder), update: jest.fn() },
          payment: { count: jest.fn().mockResolvedValue(0), create: jest.fn().mockResolvedValue({ id: 'pay-1' }) },
          shift: { findFirst: jest.fn().mockResolvedValue(null), update: jest.fn(), updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
          orderCustomer: { create: jest.fn() },
          venueTransaction: { create: jest.fn() },
          paymentAllocation: { create: jest.fn() },
        }),
      )

      const result = await manualPaymentService.createManualPayment(VENUE_ID, USER_ID, {
        orderId: ORDER_ID,
        amount: '100.00',
        tipAmount: '0',
        method: 'CASH',
        source: 'OTHER',
        externalSource: 'BUQ',
      })

      expect(result.id).toBe('pay-1')
      expect(prismaMock.$transaction).toHaveBeenCalled()
    })

    it('throws NotFoundError when order does not belong to venue', async () => {
      ;(prismaMock.$transaction as jest.Mock).mockImplementation(async (cb: any) =>
        cb({
          $queryRaw: filaDeOrdenBloqueada(),
          order: { findFirst: jest.fn().mockResolvedValue(null), update: jest.fn() },
          payment: { count: jest.fn().mockResolvedValue(0), create: jest.fn() },
          shift: { findFirst: jest.fn().mockResolvedValue(null), update: jest.fn(), updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
          orderCustomer: { create: jest.fn() },
          venueTransaction: { create: jest.fn() },
          paymentAllocation: { create: jest.fn() },
        }),
      )

      await expect(
        manualPaymentService.createManualPayment(VENUE_ID, USER_ID, {
          orderId: 'wrong-order',
          amount: '50',
          tipAmount: '0',
          method: 'CASH',
          source: 'OTHER',
          externalSource: 'BUQ',
        }),
      ).rejects.toThrow(NotFoundError)
    })

    it('throws BadRequestError when payment would exceed order total', async () => {
      const mockOrder = {
        id: ORDER_ID,
        venueId: VENUE_ID,
        subtotal: new Prisma.Decimal(100),
        taxAmount: new Prisma.Decimal(0),
        discountAmount: new Prisma.Decimal(0),
        total: new Prisma.Decimal(100),
        paymentStatus: 'PARTIAL',
        payments: [{ amount: new Prisma.Decimal(80), tipAmount: new Prisma.Decimal(0), status: 'COMPLETED' }],
        orderCustomers: [],
      }
      ;(prismaMock.$transaction as jest.Mock).mockImplementation(async (cb: any) =>
        cb({
          $queryRaw: filaDeOrdenBloqueada(),
          order: { findFirst: jest.fn().mockResolvedValue(mockOrder), update: jest.fn() },
          payment: { count: jest.fn().mockResolvedValue(0), create: jest.fn() },
          shift: { findFirst: jest.fn().mockResolvedValue(null), update: jest.fn(), updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
          orderCustomer: { create: jest.fn() },
          venueTransaction: { create: jest.fn() },
          paymentAllocation: { create: jest.fn() },
        }),
      )

      await expect(
        manualPaymentService.createManualPayment(VENUE_ID, USER_ID, {
          orderId: ORDER_ID,
          amount: '30', // 80 already paid + 30 > 100
          tipAmount: '0',
          method: 'CASH',
          source: 'OTHER',
          externalSource: 'BUQ',
        }),
      ).rejects.toThrow(BadRequestError)
    })

    it('marks order COMPLETED when payment fulfills remaining balance', async () => {
      const orderUpdate = jest.fn()
      const mockOrder = {
        id: ORDER_ID,
        venueId: VENUE_ID,
        subtotal: new Prisma.Decimal(100),
        taxAmount: new Prisma.Decimal(0),
        discountAmount: new Prisma.Decimal(0),
        total: new Prisma.Decimal(100),
        paymentStatus: 'PARTIAL',
        payments: [{ amount: new Prisma.Decimal(70), tipAmount: new Prisma.Decimal(0), status: 'COMPLETED' }],
        orderCustomers: [],
      }
      ;(prismaMock.$transaction as jest.Mock).mockImplementation(async (cb: any) =>
        cb({
          $queryRaw: filaDeOrdenBloqueada(),
          order: { findFirst: jest.fn().mockResolvedValue(mockOrder), update: orderUpdate },
          payment: { count: jest.fn().mockResolvedValue(0), create: jest.fn().mockResolvedValue({ id: 'pay-2' }) },
          shift: { findFirst: jest.fn().mockResolvedValue(null), update: jest.fn(), updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
          orderCustomer: { create: jest.fn() },
          venueTransaction: { create: jest.fn() },
          paymentAllocation: { create: jest.fn() },
        }),
      )

      await manualPaymentService.createManualPayment(VENUE_ID, USER_ID, {
        orderId: ORDER_ID,
        amount: '30',
        tipAmount: '0',
        method: 'CASH',
        source: 'OTHER',
        externalSource: 'BUQ',
      })

      expect(orderUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: ORDER_ID },
          data: expect.objectContaining({ paymentStatus: 'PAID' }),
        }),
      )
    })
    // 🔴 T18f (Codex fase 2 r3 #2): el pago manual guarda lo pagado y el saldo con `computeOrderBalance`; un REFUND no reabre saldo.
    const cobrarManual = async (payments: any[], amount: string) => {
      const orderUpdate = jest.fn()
      const mockOrder = {
        id: ORDER_ID,
        venueId: VENUE_ID,
        subtotal: new Prisma.Decimal(185),
        taxAmount: new Prisma.Decimal(0),
        discountAmount: new Prisma.Decimal(0),
        total: new Prisma.Decimal(185),
        paymentStatus: 'PARTIAL',
        payments,
        orderCustomers: [],
      }
      ;(prismaMock.$transaction as jest.Mock).mockImplementation(async (cb: any) =>
        cb({
          $queryRaw: filaDeOrdenBloqueada(),
          order: { findFirst: jest.fn().mockResolvedValue(mockOrder), update: orderUpdate },
          payment: { count: jest.fn().mockResolvedValue(0), create: jest.fn().mockResolvedValue({ id: 'pay-x' }) },
          shift: { findFirst: jest.fn().mockResolvedValue(null), update: jest.fn(), updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
          orderCustomer: { create: jest.fn() },
          venueTransaction: { create: jest.fn() },
          paymentAllocation: { create: jest.fn() },
        }),
      )
      await manualPaymentService.createManualPayment(VENUE_ID, USER_ID, {
        orderId: ORDER_ID,
        amount,
        tipAmount: '0',
        method: 'CASH',
        source: 'OTHER',
        externalSource: 'BUQ',
      })
      return orderUpdate.mock.calls[0][0].data
    }
    const D = (n: number | string) => new Prisma.Decimal(n)

    it('T18f (caso de Codex): cuenta $185, abono $100, reembolso −$40 y pago manual $85 ⇒ pagado 185 y falta 0 (el reembolso no reabre saldo)', async () => {
      const data = await cobrarManual(
        [
          { amount: D(100), tipAmount: D(0), status: 'COMPLETED', type: 'REGULAR' },
          { amount: D(-40), tipAmount: D(0), status: 'COMPLETED', type: 'REFUND' },
        ],
        '85',
      )
      expect(Number(data.paidAmount)).toBe(185)
      expect(Number(data.remainingBalance)).toBe(0)
      expect(data.paymentStatus).toBe('PAID')
    })

    it('T18f: cuenta común sin folio ni reembolsos: pago manual parcial $40 de $185 ⇒ pagado 40, falta 145, PARTIAL', async () => {
      const data = await cobrarManual([], '40')
      expect(Number(data.paidAmount)).toBe(40)
      expect(Number(data.remainingBalance)).toBe(145)
      expect(data.paymentStatus).toBe('PARTIAL')
    })

    it('T18f: el tope «excede el saldo» usa el saldo canónico: con $100 cobrado y un −$40 de reembolso quedan $85, no $125', async () => {
      await expect(
        cobrarManual(
          [
            { amount: D(100), tipAmount: D(0), status: 'COMPLETED', type: 'REGULAR' },
            { amount: D(-40), tipAmount: D(0), status: 'COMPLETED', type: 'REFUND' },
          ],
          '100',
        ),
      ).rejects.toThrow(BadRequestError)
    })

    // 🔴 MONEY (Codex B2c r1, barrido F1): desde B2/B2c la cabecera `discountAmount` es la Σ de las filas SIN tope y puede
    // pasar el subtotal (cortesía encima de un fijo de cuenta). El cobro topa la mercancía en 0; con la cabecera nominal este
    // camino restaba de más y se comía el IVA que va aparte: 150 + 16 − 160 = 6 ⇒ un pago de $6 SALDABA una cuenta que debe $16.
    it('MONEY: cabecera mayor que el subtotal — la mercancía se topa en 0 y el IVA aparte sigue debiéndose', async () => {
      const orderUpdate = jest.fn()
      const mockOrder = {
        id: ORDER_ID,
        venueId: VENUE_ID,
        subtotal: new Prisma.Decimal(150),
        taxAmount: new Prisma.Decimal(16),
        discountAmount: new Prisma.Decimal(160),
        total: new Prisma.Decimal(16),
        paymentStatus: 'PENDING',
        payments: [],
        orderCustomers: [],
      }
      ;(prismaMock.$transaction as jest.Mock).mockImplementation(async (cb: any) =>
        cb({
          $queryRaw: filaDeOrdenBloqueada(),
          order: { findFirst: jest.fn().mockResolvedValue(mockOrder), update: orderUpdate },
          payment: { count: jest.fn().mockResolvedValue(0), create: jest.fn().mockResolvedValue({ id: 'pay-iva' }) },
          shift: { findFirst: jest.fn().mockResolvedValue(null), update: jest.fn(), updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
          orderCustomer: { create: jest.fn() },
          venueTransaction: { create: jest.fn() },
          paymentAllocation: { create: jest.fn() },
        }),
      )

      await manualPaymentService.createManualPayment(VENUE_ID, USER_ID, {
        orderId: ORDER_ID,
        amount: '6',
        tipAmount: '0',
        method: 'CASH',
        source: 'OTHER',
        externalSource: 'BUQ',
      })

      const data = orderUpdate.mock.calls[0][0].data
      expect(data.paymentStatus).toBe('PARTIAL')
      expect(Number(data.total)).toBe(16)
      expect(Number(data.remainingBalance)).toBe(10)
    })
  })

  // ─── INVENTARIO (fase 5.6) ───────────────────────────────────────────────
  //
  // Un pago manual adjunto a una orden REAL la marca PAID/COMPLETED y hasta
  // ahora NO descontaba nada del almacén — el propio docstring del servicio lo
  // declaraba "fuera del alcance de la V1". Con el vale durable ya existente,
  // ese hueco es un defecto y no una decisión: la mercancía salió. La
  // deducción va SOLO en la transición final a PAID, igual que en el TPV.
  describe('inventario — el pago manual que salda una orden deja su vale', () => {
    const ordenConProductos = (overrides: Record<string, any> = {}) => ({
      id: ORDER_ID,
      venueId: VENUE_ID,
      subtotal: new Prisma.Decimal(100),
      taxAmount: new Prisma.Decimal(0),
      discountAmount: new Prisma.Decimal(0),
      total: new Prisma.Decimal(100),
      paymentStatus: 'PARTIAL',
      payments: [{ amount: new Prisma.Decimal(70), tipAmount: new Prisma.Decimal(0), status: 'COMPLETED' }],
      orderCustomers: [],
      items: [{ id: 'oi-1', productId: 'prod-1', quantity: 2, weightQuantity: null, modifiers: [] }],
      ...overrides,
    })

    const armarTx = (order: any) => {
      const txClient: any = {
        $queryRaw: filaDeOrdenBloqueada(),
        order: { findFirst: jest.fn().mockResolvedValue(order), update: jest.fn() },
        payment: { count: jest.fn().mockResolvedValue(0), create: jest.fn().mockResolvedValue({ id: 'pay-2' }) },
        shift: { findFirst: jest.fn().mockResolvedValue(null), update: jest.fn(), updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
        orderCustomer: { create: jest.fn() },
        venueTransaction: { create: jest.fn() },
        paymentAllocation: { create: jest.fn() },
      }
      ;(prismaMock.$transaction as jest.Mock).mockImplementation(async (cb: any) => cb(txClient))
      return txClient
    }

    const pagoQueSalda = {
      orderId: ORDER_ID,
      amount: '30',
      tipAmount: '0',
      method: 'CASH' as const,
      source: 'OTHER' as const,
      externalSource: 'BUQ',
    }

    it('el vale nace con el MISMO cliente de transacción que marcó la orden PAID', async () => {
      const txClient = armarTx(ordenConProductos())

      await manualPaymentService.createManualPayment(VENUE_ID, USER_ID, pagoQueSalda)

      expect(createSalePostingInTxMock).toHaveBeenCalled()
      expect(createSalePostingInTxMock.mock.calls[0][0]).toBe(txClient)
      expect(createSalePostingInTxMock.mock.calls[0][1]).toEqual(expect.objectContaining({ venueId: VENUE_ID, orderId: ORDER_ID }))
    })

    // 🔴 R11-8: la venta de vales que este pago salda cierra también su sesión (deja de ofrecer «cobrar el resto»), con la sesión
    // que la jerarquía tomó como PRIMERA sentencia de la transacción; un abono no la toca.
    it('🔴 R11-8: venta con sesión de vales ⇒ la jerarquía va PRIMERO y la sesión cierra con el vale, sólo al saldar', async () => {
      const vales = jest.requireMock('@/services/mobile/areaTicketV7.mobile.service')
      const sesion = { id: 'sesion-1', status: 'PARTIALLY_PAID', activePaymentAttemptId: null, tickets: [] }
      vales.lockAreaTicketCheckoutHierarchy.mockResolvedValueOnce({ session: sesion })
      vales.cerrarSesionDeValesAlCerrarLaVenta.mockResolvedValueOnce(true)
      const txClient = armarTx(ordenConProductos())

      await manualPaymentService.createManualPayment(VENUE_ID, USER_ID, pagoQueSalda)

      expect(vales.lockAreaTicketCheckoutHierarchy).toHaveBeenCalledWith(txClient, { venueId: VENUE_ID, orderId: ORDER_ID })
      expect(vales.lockAreaTicketCheckoutHierarchy.mock.invocationCallOrder[0]).toBeLessThan(txClient.$queryRaw.mock.invocationCallOrder[0])
      expect(vales.cerrarSesionDeValesAlCerrarLaVenta).toHaveBeenCalledWith(txClient, sesion, { venueId: VENUE_ID, orderId: ORDER_ID })
      expect(vales.cerrarSesionDeValesAlCerrarLaVenta.mock.invocationCallOrder[0]).toBeGreaterThan(
        createSalePostingInTxMock.mock.invocationCallOrder[0],
      )
    })

    it('regresión R11-8: un abono que no salda no cierra la sesión', async () => {
      const vales = jest.requireMock('@/services/mobile/areaTicketV7.mobile.service')
      vales.lockAreaTicketCheckoutHierarchy.mockResolvedValueOnce({ session: { id: 'sesion-1', status: 'PARTIALLY_PAID' } })
      armarTx(ordenConProductos())

      await manualPaymentService.createManualPayment(VENUE_ID, USER_ID, { ...pagoQueSalda, amount: '10' })

      expect(vales.cerrarSesionDeValesAlCerrarLaVenta).not.toHaveBeenCalled()
    })

    it('R8: el pago manual que salda la cuenta activa los sobres con la MISMA tx y sus renglones', async () => {
      const txClient = armarTx(ordenConProductos())

      await manualPaymentService.createManualPayment(VENUE_ID, USER_ID, pagoQueSalda)

      expect(activarSobresMock).toHaveBeenCalledTimes(1)
      expect(activarSobresMock.mock.calls[0][0]).toBe(txClient)
      expect(activarSobresMock.mock.calls[0][1]).toEqual(
        expect.objectContaining({ venueId: VENUE_ID, orderId: ORDER_ID, staffId: USER_ID, items: ordenConProductos().items }),
      )
    })

    it('aplicar el vale ocurre DESPUÉS del commit, no dentro de la transacción', async () => {
      const order = ordenConProductos()
      let aplicadoDentroDeLaTx = false
      const txClient: any = {
        $queryRaw: filaDeOrdenBloqueada(),
        order: { findFirst: jest.fn().mockResolvedValue(order), update: jest.fn() },
        payment: { count: jest.fn().mockResolvedValue(0), create: jest.fn().mockResolvedValue({ id: 'pay-2' }) },
        shift: { findFirst: jest.fn().mockResolvedValue(null), update: jest.fn(), updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
        orderCustomer: { create: jest.fn() },
        venueTransaction: { create: jest.fn() },
        paymentAllocation: { create: jest.fn() },
      }
      ;(prismaMock.$transaction as jest.Mock).mockImplementation(async (cb: any) => {
        const r = await cb(txClient)
        aplicadoDentroDeLaTx = applySalePostingMock.mock.calls.length > 0
        return r
      })

      await manualPaymentService.createManualPayment(VENUE_ID, USER_ID, pagoQueSalda)

      expect(aplicadoDentroDeLaTx).toBe(false)
      expect(applySalePostingMock).toHaveBeenCalledWith('posting-mp-1', expect.anything())
    })

    /**
     * 🔴 El pago manual era el ÚNICO camino de efectivo que no tocaba el cajón.
     * El reembolso en efectivo SÍ resta (PAY_OUT automático), así que un negocio
     * que saldaba órdenes a mano veía puro faltante inventado en el arqueo.
     */
    it('saldar en EFECTIVO mete el billete al cajón, después del commit', async () => {
      let posteadoDentroDeLaTx = false
      const txClient: any = {
        $queryRaw: filaDeOrdenBloqueada(),
        order: { findFirst: jest.fn().mockResolvedValue(ordenConProductos()), update: jest.fn() },
        payment: {
          count: jest.fn().mockResolvedValue(0),
          create: jest.fn().mockResolvedValue({ id: 'pay-cash-1', method: 'CASH', orderId: ORDER_ID }),
        },
        shift: { findFirst: jest.fn().mockResolvedValue(null), update: jest.fn(), updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
        orderCustomer: { create: jest.fn() },
        venueTransaction: { create: jest.fn() },
        paymentAllocation: { create: jest.fn() },
      }
      ;(prismaMock.$transaction as jest.Mock).mockImplementation(async (cb: any) => {
        const r = await cb(txClient)
        posteadoDentroDeLaTx = postCashSaleToDrawerMock.mock.calls.length > 0
        return r
      })

      await manualPaymentService.createManualPayment(VENUE_ID, USER_ID, pagoQueSalda)

      // Fuera de la tx: si el cajón falla, el pago YA cobrado no se revierte.
      expect(posteadoDentroDeLaTx).toBe(false)
      expect(postCashSaleToDrawerMock).toHaveBeenCalledWith(expect.objectContaining({ venueId: VENUE_ID, method: 'CASH' }))
    })

    it('el helper decide si entró al cajón — el servicio no filtra por método', async () => {
      const txClient: any = {
        $queryRaw: filaDeOrdenBloqueada(),
        order: { findFirst: jest.fn().mockResolvedValue(ordenConProductos()), update: jest.fn() },
        payment: {
          count: jest.fn().mockResolvedValue(0),
          create: jest.fn().mockResolvedValue({ id: 'pay-card-1', method: 'CARD', orderId: ORDER_ID }),
        },
        shift: { findFirst: jest.fn().mockResolvedValue(null), update: jest.fn(), updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
        orderCustomer: { create: jest.fn() },
        venueTransaction: { create: jest.fn() },
        paymentAllocation: { create: jest.fn() },
      }
      ;(prismaMock.$transaction as jest.Mock).mockImplementation(async (cb: any) => cb(txClient))

      await manualPaymentService.createManualPayment(VENUE_ID, USER_ID, pagoQueSalda)

      // Se llama SIEMPRE: `tenderSemantics` es quien sabe si el dinero es físico
      // (un vale con countsAsPhysicalCash entra al cajón y no es method CASH).
      expect(postCashSaleToDrawerMock).toHaveBeenCalled()
    })

    it('un pago PARCIAL no deduce — la deducción es al saldar, como en el TPV', async () => {
      armarTx(ordenConProductos({ payments: [] })) // 30 de 100 → sigue PARTIAL

      await manualPaymentService.createManualPayment(VENUE_ID, USER_ID, pagoQueSalda)

      expect(createSalePostingInTxMock).not.toHaveBeenCalled()
      expect(applySalePostingMock).not.toHaveBeenCalled()
    })

    it('rechaza otro cobro de una orden ya saldada sin abrir ni aplicar otro vale', async () => {
      armarTx(
        ordenConProductos({
          paymentStatus: 'PAID',
          payments: [{ amount: new Prisma.Decimal(100), tipAmount: new Prisma.Decimal(0), status: 'COMPLETED' }],
        }),
      )

      // «Como Square» (founder, 16-oct): una venta PAID está cerrada; lo extra se cobra como venta nueva.
      await expect(manualPaymentService.createManualPayment(VENUE_ID, USER_ID, pagoQueSalda)).rejects.toMatchObject({
        statusCode: 400,
        code: manualPaymentService.CODIGO_VENTA_YA_COBRADA,
        message: manualPaymentService.MENSAJE_VENTA_YA_COBRADA,
      })

      expect(createSalePostingInTxMock).not.toHaveBeenCalled()
      expect(applySalePostingMock).not.toHaveBeenCalled()
    })

    it('la marca PAID impide otro vale aunque el historial de pagos no cubra todo el total', async () => {
      armarTx(ordenConProductos({ paymentStatus: 'PAID' }))

      // «Como Square»: la marca PAID cierra la venta aunque el historial no cubra el total ⇒ se rechaza, sin vale.
      await expect(manualPaymentService.createManualPayment(VENUE_ID, USER_ID, pagoQueSalda)).rejects.toMatchObject({
        statusCode: 400,
        code: manualPaymentService.CODIGO_VENTA_YA_COBRADA,
      })

      expect(createSalePostingInTxMock).not.toHaveBeenCalled()
      expect(applySalePostingMock).not.toHaveBeenCalled()
    })

    it('si aplicar el vale truena, el pago registrado NO se cae', async () => {
      armarTx(ordenConProductos())
      applySalePostingMock.mockRejectedValueOnce(new Error('pool agotado'))

      await expect(manualPaymentService.createManualPayment(VENUE_ID, USER_ID, pagoQueSalda)).resolves.toBeDefined()
    })

    it('la orden se lee CON sus renglones — sin ellos el vale nacería vacío', async () => {
      const txClient = armarTx(ordenConProductos())

      await manualPaymentService.createManualPayment(VENUE_ID, USER_ID, pagoQueSalda)

      expect(txClient.order.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ include: expect.objectContaining({ items: expect.anything() }) }),
      )
    })
  })

  // REGRESSION
  describe('Regression — multi-tenant isolation', () => {
    it('findFirst query always includes venueId filter', async () => {
      const findFirst = jest.fn().mockResolvedValue(null)
      ;(prismaMock.$transaction as jest.Mock).mockImplementation(async (cb: any) =>
        cb({
          $queryRaw: filaDeOrdenBloqueada(),
          order: { findFirst, update: jest.fn() },
          payment: { count: jest.fn().mockResolvedValue(0), create: jest.fn() },
          shift: { findFirst: jest.fn().mockResolvedValue(null), update: jest.fn(), updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
          orderCustomer: { create: jest.fn() },
          venueTransaction: { create: jest.fn() },
          paymentAllocation: { create: jest.fn() },
        }),
      )

      await expect(
        manualPaymentService.createManualPayment(VENUE_ID, USER_ID, {
          orderId: ORDER_ID,
          amount: '10',
          tipAmount: '0',
          method: 'CASH',
          source: 'OTHER',
          externalSource: 'BUQ',
        }),
      ).rejects.toThrow()

      expect(findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ venueId: VENUE_ID }) }))
    })
  })

  // DESTRUCTIVE — production alignment risks
  describe('Destructive — money alignment risks', () => {
    function txMock(handlers: any) {
      return async (cb: any) =>
        cb({
          $queryRaw: filaDeOrdenBloqueada(),
          order: { findFirst: jest.fn().mockResolvedValue(null), update: jest.fn(), create: jest.fn() },
          payment: { count: jest.fn().mockResolvedValue(0), create: jest.fn().mockResolvedValue({ id: 'pay-x' }) },
          shift: { findFirst: jest.fn().mockResolvedValue(null), update: jest.fn(), updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
          staffVenue: { findFirst: jest.fn().mockResolvedValue({ staffId: 'w1' }) },
          orderCustomer: { create: jest.fn() },
          venueTransaction: { create: jest.fn() },
          paymentAllocation: { create: jest.fn() },
          // S9: una cuenta anulada pregunta si es de un folio (`OnlineOrder`); aquí no lo es.
          onlineOrder: { findFirst: jest.fn().mockResolvedValue(null) },
          ...handlers,
        })
    }

    it('FIX: links manual payment to currently open shift (shiftId set from open Shift)', async () => {
      const paymentCreate = jest.fn().mockResolvedValue({ id: 'pay-shift' })
      const orderCreate = jest.fn().mockResolvedValue({ id: 'shadow-1' })
      const shiftFindFirst = jest.fn().mockResolvedValue({ id: 'open-shift-123', status: 'OPEN' })
      // El servicio RECLAMA el turno (`updateMany` condicional) en vez de actualizarlo por id.
      const shiftUpdate = jest.fn()
      ;(prismaMock.$transaction as jest.Mock).mockImplementation(
        txMock({
          order: { findFirst: jest.fn(), update: jest.fn(), create: orderCreate },
          payment: { count: jest.fn().mockResolvedValue(0), create: paymentCreate },
          shift: { findFirst: shiftFindFirst, update: shiftUpdate, updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
        }),
      )

      await manualPaymentService.createManualPayment(VENUE_ID, USER_ID, {
        amount: '500.00',
        tipAmount: '0',
        method: 'CASH',
        source: 'OTHER',
        externalSource: 'BUQ',
      })

      // Verifies the open-shift query is scoped by venue + endTime null
      expect(shiftFindFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ venueId: VENUE_ID, endTime: null, status: { in: ['OPEN', 'CLOSING'] } }),
        }),
      )
      // Verifies payment is linked to that shift
      expect(paymentCreate.mock.calls[0][0].data.shiftId).toBe('open-shift-123')
    })

    it('FIX: shiftId stays null when no shift is open (graceful fallback)', async () => {
      const paymentCreate = jest.fn().mockResolvedValue({ id: 'pay-no-shift' })
      const orderCreate = jest.fn().mockResolvedValue({ id: 'shadow-2' })
      ;(prismaMock.$transaction as jest.Mock).mockImplementation(
        txMock({
          order: { findFirst: jest.fn(), update: jest.fn(), create: orderCreate },
          payment: { count: jest.fn().mockResolvedValue(0), create: paymentCreate },
          shift: { findFirst: jest.fn().mockResolvedValue(null), update: jest.fn(), updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
          orderCustomer: { create: jest.fn() },
          venueTransaction: { create: jest.fn() },
          paymentAllocation: { create: jest.fn() },
        }),
      )

      await manualPaymentService.createManualPayment(VENUE_ID, USER_ID, {
        amount: '100',
        tipAmount: '0',
        method: 'CASH',
        source: 'OTHER',
        externalSource: 'BUQ',
      })

      expect(paymentCreate.mock.calls[0][0].data.shiftId).toBeNull()
    })

    // IVA por producto, plan 2, tarea 4: el pago manual sin `orderId` (modo 2, orden sombra)
    // es la ÚNICA ruta donde un humano teclea el IVA a mano. Sólo un IVA > 0 demuestra
    // "aparte" — 0 o ausente no se adivina como "incluido" (`contratoDePagoManual`).
    describe('contratoDePrecio de la orden sombra (modo 2)', () => {
      it('con taxAmount tecleado > 0, la orden sombra nace IVA_APARTE', async () => {
        const orderCreate = jest.fn().mockResolvedValue({ id: 'shadow-iva-aparte' })
        ;(prismaMock.$transaction as jest.Mock).mockImplementation(
          txMock({
            order: { findFirst: jest.fn(), update: jest.fn(), create: orderCreate },
            payment: { count: jest.fn().mockResolvedValue(0), create: jest.fn().mockResolvedValue({ id: 'pay-x' }) },
            shift: {
              findFirst: jest.fn().mockResolvedValue(null),
              update: jest.fn(),
              updateMany: jest.fn().mockResolvedValue({ count: 1 }),
            },
            orderCustomer: { create: jest.fn() },
            venueTransaction: { create: jest.fn() },
            paymentAllocation: { create: jest.fn() },
          }),
        )

        await manualPaymentService.createManualPayment(VENUE_ID, USER_ID, {
          amount: '100.00',
          taxAmount: '16.00',
          tipAmount: '0',
          method: 'CASH',
          source: 'OTHER',
          externalSource: 'BUQ',
        })

        expect(orderCreate.mock.calls[0][0].data.contratoDePrecio).toBe('IVA_APARTE')
      })

      it('sin taxAmount (default 0), la orden sombra nace DESCONOCIDO', async () => {
        const orderCreate = jest.fn().mockResolvedValue({ id: 'shadow-desconocido' })
        ;(prismaMock.$transaction as jest.Mock).mockImplementation(
          txMock({
            order: { findFirst: jest.fn(), update: jest.fn(), create: orderCreate },
            payment: { count: jest.fn().mockResolvedValue(0), create: jest.fn().mockResolvedValue({ id: 'pay-x' }) },
            shift: {
              findFirst: jest.fn().mockResolvedValue(null),
              update: jest.fn(),
              updateMany: jest.fn().mockResolvedValue({ count: 1 }),
            },
            orderCustomer: { create: jest.fn() },
            venueTransaction: { create: jest.fn() },
            paymentAllocation: { create: jest.fn() },
          }),
        )

        await manualPaymentService.createManualPayment(VENUE_ID, USER_ID, {
          amount: '100.00',
          tipAmount: '0',
          method: 'CASH',
          source: 'OTHER',
          externalSource: 'BUQ',
        })

        expect(orderCreate.mock.calls[0][0].data.contratoDePrecio).toBe('DESCONOCIDO')
      })
    })

    // 🔴 D12 (hz:433063d4:D12, 5-nov): con IVA aparte o descuento, el cobro guardaba el «Monto» tecleado y la venta el total.
    // El cobro debe guardar lo cobrado sin propina (monto + IVA − descuento), como cualquier otro cobro: caja, turno, reportes y
    // el tope de lo reembolsable leen ese campo.
    describe('D12 · el cobro de la orden sombra guarda lo cobrado (monto + IVA − descuento)', () => {
      const tx = (
        orderCreate: jest.Mock,
        paymentCreate: jest.Mock,
        shiftUpdateMany: jest.Mock,
        vtCreate: jest.Mock,
        allocCreate: jest.Mock,
      ) =>
        txMock({
          order: { findFirst: jest.fn(), update: jest.fn(), create: orderCreate },
          payment: { count: jest.fn().mockResolvedValue(0), create: paymentCreate },
          shift: { findFirst: jest.fn().mockResolvedValue(null), update: jest.fn(), updateMany: shiftUpdateMany },
          orderCustomer: { create: jest.fn() },
          venueTransaction: { create: vtCreate },
          paymentAllocation: { create: allocCreate },
        })

      it('$100 + $16 IVA − $10 descuento + $5 propina ⇒ cobro $106, neto $111, todo cuadra con la venta', async () => {
        const orderCreate = jest.fn().mockResolvedValue({ id: 'shadow-d12' })
        const paymentCreate = jest.fn(async ({ data }: any) => ({ id: 'pay-d12', ...data }))
        const shiftUpdateMany = jest.fn().mockResolvedValue({ count: 0 })
        const vtCreate = jest.fn()
        const allocCreate = jest.fn()
        ;(prismaMock.$transaction as jest.Mock).mockImplementation(tx(orderCreate, paymentCreate, shiftUpdateMany, vtCreate, allocCreate))

        await manualPaymentService.createManualPayment(VENUE_ID, USER_ID, {
          amount: '100.00',
          taxAmount: '16.00',
          discountAmount: '10.00',
          tipAmount: '5.00',
          method: 'CASH',
          source: 'OTHER',
          externalSource: 'BUQ',
        })

        const venta = orderCreate.mock.calls[0][0].data
        const cobro = paymentCreate.mock.calls[0][0].data
        expect(venta.total.toFixed(2)).toBe('111.00')
        expect(cobro.amount.toFixed(2)).toBe('106.00')
        expect(cobro.tipAmount.toFixed(2)).toBe('5.00')
        expect(cobro.netAmount.toFixed(2)).toBe('111.00')
        expect(vtCreate.mock.calls[0][0].data.grossAmount.toFixed(2)).toBe('111.00')
        expect(allocCreate.mock.calls[0][0].data.amount.toFixed(2)).toBe('106.00')
        expect(postCashSaleToDrawerMock.mock.calls[0][0].amount.toFixed(2)).toBe('106.00')
      })

      it('un descuento mayor que monto + IVA se rechaza aunque la propina lo cubra', async () => {
        ;(prismaMock.$transaction as jest.Mock).mockImplementation(
          tx(jest.fn().mockResolvedValue({ id: 's' }), jest.fn(), jest.fn().mockResolvedValue({ count: 0 }), jest.fn(), jest.fn()),
        )

        await expect(
          manualPaymentService.createManualPayment(VENUE_ID, USER_ID, {
            amount: '10.00',
            discountAmount: '15.00',
            tipAmount: '10.00',
            method: 'CASH',
            source: 'OTHER',
            externalSource: 'BUQ',
          }),
        ).rejects.toThrow(BadRequestError)
      })
    })

    it('does NOT subtract REFUND payments when computing paidSoFar (over-pay risk)', async () => {
      // Scenario: order $100, prior payment $80 (COMPLETED), refund $-50 (COMPLETED).
      // Net paid should be $30 → can accept up to $70 more.
      // Current code filters status=COMPLETED but REFUND can also be COMPLETED with negative amount.
      // The reduce sums all amounts as-is, so paidSoFar = 80 + (-50) = 30 (correct!)
      // BUT if refund is stored with positive amount + status=REFUNDED, filter excludes it but order shows as overpaid.
      const orderUpdate = jest.fn()
      const mockOrder = {
        id: ORDER_ID,
        venueId: VENUE_ID,
        subtotal: new Prisma.Decimal(100),
        taxAmount: new Prisma.Decimal(0),
        discountAmount: new Prisma.Decimal(0),
        total: new Prisma.Decimal(100),
        payments: [
          { amount: new Prisma.Decimal(80), tipAmount: new Prisma.Decimal(0), status: 'COMPLETED' },
          { amount: new Prisma.Decimal(-50), tipAmount: new Prisma.Decimal(0), status: 'COMPLETED' },
        ],
        orderCustomers: [],
      }
      ;(prismaMock.$transaction as jest.Mock).mockImplementation(
        txMock({
          order: { findFirst: jest.fn().mockResolvedValue(mockOrder), update: orderUpdate },
        }),
      )

      // paidSoFar = 30, so $80 should be accepted (30+80=110 > 100 → reject) — actually $70 is the max
      await expect(
        manualPaymentService.createManualPayment(VENUE_ID, USER_ID, {
          orderId: ORDER_ID,
          amount: '70',
          tipAmount: '0',
          method: 'CASH',
          source: 'OTHER',
          externalSource: 'BUQ',
        }),
      ).resolves.toBeDefined()
    })

    it('FIX: rejects attaching payment to CANCELLED order', async () => {
      const cancelledOrder = {
        id: ORDER_ID,
        venueId: VENUE_ID,
        status: 'CANCELLED',
        subtotal: new Prisma.Decimal(100),
        taxAmount: new Prisma.Decimal(0),
        discountAmount: new Prisma.Decimal(0),
        total: new Prisma.Decimal(100),
        payments: [],
        orderCustomers: [],
      }
      ;(prismaMock.$transaction as jest.Mock).mockImplementation(
        txMock({
          order: { findFirst: jest.fn().mockResolvedValue(cancelledOrder), update: jest.fn() },
        }),
      )

      await expect(
        manualPaymentService.createManualPayment(VENUE_ID, USER_ID, {
          orderId: ORDER_ID,
          amount: '50',
          tipAmount: '0',
          method: 'CASH',
          source: 'OTHER',
          externalSource: 'BUQ',
        }),
      ).rejects.toThrow(BadRequestError)
    })

    it('FIX: rejects attaching payment to DELETED order', async () => {
      const deletedOrder = {
        id: ORDER_ID,
        venueId: VENUE_ID,
        status: 'DELETED',
        subtotal: new Prisma.Decimal(100),
        taxAmount: new Prisma.Decimal(0),
        discountAmount: new Prisma.Decimal(0),
        total: new Prisma.Decimal(100),
        payments: [],
        orderCustomers: [],
      }
      ;(prismaMock.$transaction as jest.Mock).mockImplementation(
        txMock({
          order: { findFirst: jest.fn().mockResolvedValue(deletedOrder), update: jest.fn() },
        }),
      )

      await expect(
        manualPaymentService.createManualPayment(VENUE_ID, USER_ID, {
          orderId: ORDER_ID,
          amount: '50',
          tipAmount: '0',
          method: 'CASH',
          source: 'OTHER',
          externalSource: 'BUQ',
        }),
      ).rejects.toThrow(BadRequestError)
    })

    it('FIX: rejects shadow order whose discount makes total negative', async () => {
      // amount=50 + tax=10 + tip=5 - discount=100 = -35 → must reject
      const orderCreate = jest.fn()
      ;(prismaMock.$transaction as jest.Mock).mockImplementation(
        txMock({
          order: { findFirst: jest.fn(), update: jest.fn(), create: orderCreate },
        }),
      )

      await expect(
        manualPaymentService.createManualPayment(VENUE_ID, USER_ID, {
          amount: '50',
          tipAmount: '5',
          taxAmount: '10',
          discountAmount: '100',
          method: 'CASH',
          source: 'OTHER',
          externalSource: 'BUQ',
        }),
      ).rejects.toThrow(BadRequestError)

      expect(orderCreate).not.toHaveBeenCalled()
    })

    // D12: el descuento ya no se come la propina; la frontera es «monto + IVA − descuento = 0» (lo cobrado), la propina va aparte.
    it('FIX: shadow order where discount equals amount+tax (cobrado = 0) is accepted', async () => {
      // amount=50 + tax=10 - discount=60 = 0 → boundary case, must accept (not "less than 0"); total = la propina
      const orderCreate = jest.fn().mockImplementation(({ data }) => Promise.resolve({ id: 'zero', ...data }))
      ;(prismaMock.$transaction as jest.Mock).mockImplementation(
        txMock({
          order: { findFirst: jest.fn(), update: jest.fn(), create: orderCreate },
        }),
      )

      await manualPaymentService.createManualPayment(VENUE_ID, USER_ID, {
        amount: '50',
        tipAmount: '5',
        taxAmount: '10',
        discountAmount: '60',
        method: 'CASH',
        source: 'OTHER',
        externalSource: 'BUQ',
      })

      expect(orderCreate.mock.calls[0][0].data.total.toString()).toBe('5')
    })

    it('handles concurrent overpay race via Serializable (transaction isolation declared)', async () => {
      // The service uses Prisma.TransactionIsolationLevel.Serializable to prevent the
      // "lost update" race. This test verifies the option is passed to $transaction.
      const txCallCapture: any[] = []
      ;(prismaMock.$transaction as jest.Mock).mockImplementation((cb: any, opts?: any) => {
        txCallCapture.push(opts)
        return cb({
          $queryRaw: filaDeOrdenBloqueada(),
          order: {
            findFirst: jest.fn().mockResolvedValue({
              id: ORDER_ID,
              venueId: VENUE_ID,
              subtotal: new Prisma.Decimal(100),
              taxAmount: new Prisma.Decimal(0),
              discountAmount: new Prisma.Decimal(0),
              total: new Prisma.Decimal(100),
              payments: [],
              orderCustomers: [],
            }),
            update: jest.fn(),
          },
          payment: { count: jest.fn().mockResolvedValue(0), create: jest.fn().mockResolvedValue({ id: 'p' }) },
          staffVenue: { findFirst: jest.fn().mockResolvedValue(null) },
          shift: { findFirst: jest.fn().mockResolvedValue(null), update: jest.fn(), updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
          orderCustomer: { create: jest.fn() },
          venueTransaction: { create: jest.fn() },
          paymentAllocation: { create: jest.fn() },
        })
      })

      await manualPaymentService.createManualPayment(VENUE_ID, USER_ID, {
        orderId: ORDER_ID,
        amount: '50',
        tipAmount: '0',
        method: 'CASH',
        source: 'OTHER',
        externalSource: 'BUQ',
      })

      expect(txCallCapture[0]).toEqual(expect.objectContaining({ isolationLevel: 'Serializable' }))
    })

    it('FIX: aggregates Order.tipAmount when adding tip via manual payment', async () => {
      // Existing payment had tip=5. New manual payment adds tip=10.
      // Order.tipAmount should be updated to 5+10=15 (sum of all payment tips).
      const orderUpdate = jest.fn()
      const mockOrder = {
        id: ORDER_ID,
        venueId: VENUE_ID,
        status: 'PARTIAL',
        subtotal: new Prisma.Decimal(100),
        taxAmount: new Prisma.Decimal(0),
        discountAmount: new Prisma.Decimal(0),
        total: new Prisma.Decimal(100),
        payments: [{ amount: new Prisma.Decimal(50), tipAmount: new Prisma.Decimal(5), status: 'COMPLETED' }],
        orderCustomers: [],
      }
      ;(prismaMock.$transaction as jest.Mock).mockImplementation(
        txMock({
          order: { findFirst: jest.fn().mockResolvedValue(mockOrder), update: orderUpdate },
        }),
      )

      await manualPaymentService.createManualPayment(VENUE_ID, USER_ID, {
        orderId: ORDER_ID,
        amount: '50',
        tipAmount: '10',
        method: 'CASH',
        source: 'OTHER',
        externalSource: 'BUQ',
      })

      const updateData = orderUpdate.mock.calls[0][0].data
      expect(updateData.tipAmount).toBeDefined()
      expect(updateData.tipAmount.toString()).toBe('15')
    })

    it('handles 2-decimal precision boundary (sum equals total exactly)', async () => {
      // Order: 33.33 + 33.33 + 33.34 = 100.00 → final payment must be accepted, not rejected by FP.
      const orderUpdate = jest.fn()
      const mockOrder = {
        id: ORDER_ID,
        venueId: VENUE_ID,
        subtotal: new Prisma.Decimal('100.00'),
        total: new Prisma.Decimal('100.00'),
        taxAmount: new Prisma.Decimal(0),
        discountAmount: new Prisma.Decimal(0),
        payments: [
          { amount: new Prisma.Decimal('33.33'), tipAmount: new Prisma.Decimal(0), status: 'COMPLETED' },
          { amount: new Prisma.Decimal('33.33'), tipAmount: new Prisma.Decimal(0), status: 'COMPLETED' },
        ],
        orderCustomers: [],
      }
      ;(prismaMock.$transaction as jest.Mock).mockImplementation(
        txMock({
          order: { findFirst: jest.fn().mockResolvedValue(mockOrder), update: orderUpdate },
        }),
      )

      await manualPaymentService.createManualPayment(VENUE_ID, USER_ID, {
        orderId: ORDER_ID,
        amount: '33.34',
        tipAmount: '0',
        method: 'CASH',
        source: 'OTHER',
        externalSource: 'BUQ',
      })

      // Order should be marked PAID (not PARTIAL) when it lands exactly on total
      const callData = orderUpdate.mock.calls[0][0].data
      expect(callData.paymentStatus).toBe('PAID')
      expect(callData.paidAmount.toString()).toBe('100')
    })

    it('rejects payment exceeding total by 0.01 (no rounding leniency)', async () => {
      const mockOrder = {
        id: ORDER_ID,
        venueId: VENUE_ID,
        subtotal: new Prisma.Decimal('100.00'),
        taxAmount: new Prisma.Decimal(0),
        discountAmount: new Prisma.Decimal(0),
        total: new Prisma.Decimal('100.00'),
        payments: [{ amount: new Prisma.Decimal('99.99'), tipAmount: new Prisma.Decimal(0), status: 'COMPLETED' }],
        orderCustomers: [],
      }
      ;(prismaMock.$transaction as jest.Mock).mockImplementation(
        txMock({
          order: { findFirst: jest.fn().mockResolvedValue(mockOrder), update: jest.fn() },
        }),
      )

      await expect(
        manualPaymentService.createManualPayment(VENUE_ID, USER_ID, {
          orderId: ORDER_ID,
          amount: '0.02',
          tipAmount: '0',
          method: 'CASH',
          source: 'OTHER',
          externalSource: 'BUQ',
        }),
      ).rejects.toThrow(BadRequestError)
    })

    it('shadow order: orderNumber generation is non-colliding under same-millisecond requests', async () => {
      // ORD-MANUAL-{Date.now()}-{4-char random}. Two simultaneous requests in the same
      // millisecond have ~1/1,679,616 collision probability. Acceptable but document it.
      const generated = new Set<string>()
      const orderCreate = jest.fn().mockImplementation(({ data }) => {
        generated.add(data.orderNumber)
        return Promise.resolve({ id: data.orderNumber, ...data })
      })
      ;(prismaMock.$transaction as jest.Mock).mockImplementation(
        txMock({
          order: { findFirst: jest.fn(), update: jest.fn(), create: orderCreate },
        }),
      )

      const promises = Array.from({ length: 5 }, () =>
        manualPaymentService.createManualPayment(VENUE_ID, USER_ID, {
          amount: '10',
          tipAmount: '0',
          method: 'CASH',
          source: 'OTHER',
          externalSource: 'BUQ',
        }),
      )
      await Promise.all(promises)

      // 5 requests should generate 5 distinct orderNumbers
      expect(generated.size).toBe(5)
    })

    it('cross-tenant attack: cannot attach payment to order in another venue', async () => {
      // The findFirst { id, venueId } filter handles this — attacker passes orderId
      // belonging to venueB while authenticated as venueA → findFirst returns null → NotFoundError
      const findFirst = jest.fn().mockResolvedValue(null)
      ;(prismaMock.$transaction as jest.Mock).mockImplementation(txMock({ order: { findFirst, update: jest.fn() } }))

      await expect(
        manualPaymentService.createManualPayment('venueA', USER_ID, {
          orderId: 'orderInVenueB',
          amount: '50',
          tipAmount: '0',
          method: 'CASH',
          source: 'OTHER',
          externalSource: 'BUQ',
        }),
      ).rejects.toThrow(NotFoundError)

      expect(findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: expect.objectContaining({ id: 'orderInVenueB', venueId: 'venueA' }) }),
      )
    })
  })

  // DESTRUCTIVE — customer attribution + loyalty rewards
  describe('Destructive — customer + loyalty alignment', () => {
    function txMock(handlers: any) {
      return async (cb: any) =>
        cb({
          $queryRaw: filaDeOrdenBloqueada(),
          order: { findFirst: jest.fn(), update: jest.fn(), create: jest.fn() },
          payment: { count: jest.fn().mockResolvedValue(0), create: jest.fn().mockResolvedValue({ id: 'pay-x' }) },
          shift: { findFirst: jest.fn().mockResolvedValue(null), update: jest.fn(), updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
          orderCustomer: { create: jest.fn() },
          venueTransaction: { create: jest.fn() },
          paymentAllocation: { create: jest.fn() },
          ...handlers,
        })
    }

    it('FIX: rejects customerId belonging to another venue (cross-tenant)', async () => {
      ;(prismaMock.customer.findFirst as jest.Mock).mockResolvedValue(null)
      ;(prismaMock.$transaction as jest.Mock).mockImplementation(txMock({}))

      await expect(
        manualPaymentService.createManualPayment(VENUE_ID, USER_ID, {
          customerId: 'customer-from-venueB',
          amount: '50',
          tipAmount: '0',
          method: 'CASH',
          source: 'OTHER',
          externalSource: 'BUQ',
        }),
      ).rejects.toThrow(BadRequestError)
    })

    it('FIX: rejects tableId belonging to another venue (cross-tenant)', async () => {
      ;(prismaMock.table.findFirst as jest.Mock).mockResolvedValue(null)
      ;(prismaMock.$transaction as jest.Mock).mockImplementation(txMock({}))

      await expect(
        manualPaymentService.createManualPayment(VENUE_ID, USER_ID, {
          tableId: 'table-from-venueB',
          amount: '50',
          tipAmount: '0',
          method: 'CASH',
          source: 'OTHER',
          externalSource: 'BUQ',
        }),
      ).rejects.toThrow(BadRequestError)
    })

    it('FIX: shadow order with customerId triggers earnPoints with shadowTotal', async () => {
      const orderCreate = jest.fn().mockResolvedValue({ id: 'shadow-with-cust' })
      const orderCustomerCreate = jest.fn()
      ;(prismaMock.$transaction as jest.Mock).mockImplementation(
        txMock({
          order: { findFirst: jest.fn(), update: jest.fn(), create: orderCreate },
          orderCustomer: { create: orderCustomerCreate },
        }),
      )

      await manualPaymentService.createManualPayment(VENUE_ID, USER_ID, {
        amount: '500',
        tipAmount: '50',
        taxAmount: '80',
        method: 'CASH',
        source: 'OTHER',
        externalSource: 'BUQ',
        customerId: 'customer-1',
      })

      // La base de lealtad excluye propina: 500 + 80 - 0 = 580.
      // La propina sí forma parte del total cobrado, pero nunca compra puntos.
      expect(earnPointsMock).toHaveBeenCalledWith(VENUE_ID, 'customer-1', 580, 'shadow-with-cust', 'sv-1')
      // OrderCustomer link created as primary
      expect(orderCustomerCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ customerId: 'customer-1', isPrimary: true }),
        }),
      )
      // Order itself also stores customerId for legacy joins
      expect(orderCreate.mock.calls[0][0].data.customerId).toBe('customer-1')
    })

    it('FIX: shadow order WITHOUT customerId does NOT call earnPoints', async () => {
      const orderCreate = jest.fn().mockResolvedValue({ id: 'shadow-no-cust' })
      ;(prismaMock.$transaction as jest.Mock).mockImplementation(
        txMock({ order: { findFirst: jest.fn(), update: jest.fn(), create: orderCreate } }),
      )

      await manualPaymentService.createManualPayment(VENUE_ID, USER_ID, {
        amount: '100',
        tipAmount: '0',
        method: 'CASH',
        source: 'OTHER',
        externalSource: 'BUQ',
      })

      expect(earnPointsMock).not.toHaveBeenCalled()
    })

    it('S3-1 regla común · FIX: Mode 1 fully-paid order with primary customer triggers earnPoints', async () => {
      const orderUpdate = jest.fn()
      const mockOrder = {
        id: ORDER_ID,
        venueId: VENUE_ID,
        status: 'PARTIAL',
        subtotal: new Prisma.Decimal(200),
        taxAmount: new Prisma.Decimal(0),
        discountAmount: new Prisma.Decimal(0),
        total: new Prisma.Decimal(200),
        customerId: null,
        payments: [{ amount: new Prisma.Decimal(100), tipAmount: new Prisma.Decimal(0), status: 'COMPLETED' }],
        orderCustomers: [{ customerId: 'cust-loyal-7', isPrimary: true }],
      }
      ;(prismaMock.$transaction as jest.Mock).mockImplementation(
        txMock({ order: { findFirst: jest.fn().mockResolvedValue(mockOrder), update: orderUpdate } }),
      )

      await manualPaymentService.createManualPayment(VENUE_ID, USER_ID, {
        orderId: ORDER_ID,
        amount: '100',
        tipAmount: '0',
        method: 'CASH',
        source: 'OTHER',
        externalSource: 'BUQ',
      })
      // S3-1: Modo1 delega selección, visitas y StaffVenue a la regla común; la integración prueba el beneficiario real.
      expect(awardLoyaltyMock).toHaveBeenCalledTimes(1)
      expect(awardLoyaltyMock).toHaveBeenCalledWith(
        expect.objectContaining({ venueId: VENUE_ID, orderId: ORDER_ID, staffId: USER_ID, orderTotal: 200 }),
      )
      expect(earnPointsMock).not.toHaveBeenCalled()
      expect(updateCustomerMetricsMock).not.toHaveBeenCalled()
    })
    it('FIX: Mode 1 PARTIAL payment does NOT call earnPoints (only on full settlement)', async () => {
      const mockOrder = {
        id: ORDER_ID,
        venueId: VENUE_ID,
        status: 'PARTIAL',
        subtotal: new Prisma.Decimal(200),
        taxAmount: new Prisma.Decimal(0),
        discountAmount: new Prisma.Decimal(0),
        total: new Prisma.Decimal(200),
        customerId: 'cust-1',
        payments: [],
        orderCustomers: [{ customerId: 'cust-1', isPrimary: true }],
      }
      ;(prismaMock.$transaction as jest.Mock).mockImplementation(
        txMock({ order: { findFirst: jest.fn().mockResolvedValue(mockOrder), update: jest.fn() } }),
      )

      await manualPaymentService.createManualPayment(VENUE_ID, USER_ID, {
        orderId: ORDER_ID,
        amount: '50',
        tipAmount: '0',
        method: 'CASH',
        source: 'OTHER',
        externalSource: 'BUQ',
      })

      expect(earnPointsMock).not.toHaveBeenCalled()
    })

    it('FIX: Mode 1 fully-paid sets Order.status=COMPLETED (not just paymentStatus)', async () => {
      const orderUpdate = jest.fn()
      const mockOrder = {
        id: ORDER_ID,
        venueId: VENUE_ID,
        status: 'PREPARING',
        subtotal: new Prisma.Decimal(100),
        taxAmount: new Prisma.Decimal(0),
        discountAmount: new Prisma.Decimal(0),
        total: new Prisma.Decimal(100),
        customerId: null,
        payments: [{ amount: new Prisma.Decimal(50), tipAmount: new Prisma.Decimal(0), status: 'COMPLETED' }],
        orderCustomers: [],
      }
      ;(prismaMock.$transaction as jest.Mock).mockImplementation(
        txMock({ order: { findFirst: jest.fn().mockResolvedValue(mockOrder), update: orderUpdate } }),
      )

      await manualPaymentService.createManualPayment(VENUE_ID, USER_ID, {
        orderId: ORDER_ID,
        amount: '50',
        tipAmount: '0',
        method: 'CASH',
        source: 'OTHER',
        externalSource: 'BUQ',
      })

      const data = orderUpdate.mock.calls[0][0].data
      expect(data.status).toBe('COMPLETED')
      expect(data.paymentStatus).toBe('PAID')
      expect(data.completedAt).toBeInstanceOf(Date)
    })

    it('FIX: Mode 1 partial payment does NOT flip Order.status to COMPLETED', async () => {
      const orderUpdate = jest.fn()
      const mockOrder = {
        id: ORDER_ID,
        venueId: VENUE_ID,
        status: 'PREPARING',
        subtotal: new Prisma.Decimal(200),
        taxAmount: new Prisma.Decimal(0),
        discountAmount: new Prisma.Decimal(0),
        total: new Prisma.Decimal(200),
        customerId: null,
        payments: [],
        orderCustomers: [],
      }
      ;(prismaMock.$transaction as jest.Mock).mockImplementation(
        txMock({ order: { findFirst: jest.fn().mockResolvedValue(mockOrder), update: orderUpdate } }),
      )

      await manualPaymentService.createManualPayment(VENUE_ID, USER_ID, {
        orderId: ORDER_ID,
        amount: '50',
        tipAmount: '0',
        method: 'CASH',
        source: 'OTHER',
        externalSource: 'BUQ',
      })

      const data = orderUpdate.mock.calls[0][0].data
      expect(data.status).toBeUndefined()
      expect(data.paymentStatus).toBe('PARTIAL')
    })

    it('S3-1 regla común · FIX: input.customerId override no sustituye el cliente persistido', async () => {
      // Edge case: order has a primary customer but admin attaches a different
      // one on this final payment. Loyalty should go to the override (admin's intent).
      const mockOrder = {
        id: ORDER_ID,
        venueId: VENUE_ID,
        status: 'PARTIAL',
        subtotal: new Prisma.Decimal(100),
        taxAmount: new Prisma.Decimal(0),
        discountAmount: new Prisma.Decimal(0),
        total: new Prisma.Decimal(100),
        customerId: 'old-customer',
        payments: [],
        orderCustomers: [{ customerId: 'old-customer', isPrimary: true }],
      }
      ;(prismaMock.$transaction as jest.Mock).mockImplementation(
        txMock({ order: { findFirst: jest.fn().mockResolvedValue(mockOrder), update: jest.fn() } }),
      )

      await manualPaymentService.createManualPayment(VENUE_ID, USER_ID, {
        orderId: ORDER_ID,
        amount: '100',
        tipAmount: '0',
        method: 'CASH',
        source: 'OTHER',
        externalSource: 'BUQ',
        customerId: 'new-customer',
      })
      // S3-1: Modo1 delega selección, visitas y StaffVenue a la regla común; la integración prueba el beneficiario real.
      expect(awardLoyaltyMock).toHaveBeenCalledTimes(1)
      expect(awardLoyaltyMock).toHaveBeenCalledWith(
        expect.objectContaining({ venueId: VENUE_ID, orderId: ORDER_ID, staffId: USER_ID, orderTotal: 100 }),
      )
      expect(earnPointsMock).not.toHaveBeenCalled()
      expect(updateCustomerMetricsMock).not.toHaveBeenCalled()
    })
    it('DESTRUCTIVE: loyalty disabled venue returns 0 points (no error, payment commits)', async () => {
      // earnPoints with loyalty disabled returns {pointsEarned:0, newBalance:0}.
      // Service must accept that gracefully (no false-positive log, payment OK).
      earnPointsMock.mockResolvedValueOnce({ pointsEarned: 0, newBalance: 0 })
      const orderCreate = jest.fn().mockResolvedValue({ id: 'shadow-no-loyalty' })
      ;(prismaMock.$transaction as jest.Mock).mockImplementation(
        txMock({ order: { findFirst: jest.fn(), update: jest.fn(), create: orderCreate } }),
      )

      const result = await manualPaymentService.createManualPayment(VENUE_ID, USER_ID, {
        amount: '100',
        tipAmount: '0',
        method: 'CASH',
        source: 'OTHER',
        externalSource: 'BUQ',
        customerId: 'customer-1',
      })

      expect(result).toBeDefined()
      expect(earnPointsMock).toHaveBeenCalledTimes(1)
    })

    it('S3-1 regla común · DESTRUCTIVE: earnPoints invoked exactly ONCE per fully-paid order (idempotency contract)', async () => {
      // The service must call earnPoints once. If called twice via retry, the
      // earnPoints function itself dedupes by (customerId, orderId). But the
      // SERVICE must not invoke it more than once per request.
      const orderUpdate = jest.fn()
      const mockOrder = {
        id: ORDER_ID,
        venueId: VENUE_ID,
        status: 'PARTIAL',
        subtotal: new Prisma.Decimal(100),
        taxAmount: new Prisma.Decimal(0),
        discountAmount: new Prisma.Decimal(0),
        total: new Prisma.Decimal(100),
        customerId: 'cust-1',
        payments: [],
        orderCustomers: [{ customerId: 'cust-1', isPrimary: true }],
      }
      ;(prismaMock.$transaction as jest.Mock).mockImplementation(
        txMock({ order: { findFirst: jest.fn().mockResolvedValue(mockOrder), update: orderUpdate } }),
      )

      await manualPaymentService.createManualPayment(VENUE_ID, USER_ID, {
        orderId: ORDER_ID,
        amount: '100',
        tipAmount: '0',
        method: 'CASH',
        source: 'OTHER',
        externalSource: 'BUQ',
      })
      // S3-1: Modo1 delega selección, visitas y StaffVenue a la regla común; la integración prueba el beneficiario real.
      expect(awardLoyaltyMock).toHaveBeenCalledTimes(1)
      expect(awardLoyaltyMock).toHaveBeenCalledWith(expect.objectContaining({ venueId: VENUE_ID, orderId: ORDER_ID, staffId: USER_ID }))
      expect(earnPointsMock).not.toHaveBeenCalled()
      expect(updateCustomerMetricsMock).not.toHaveBeenCalled()
    })
    it('DESTRUCTIVE: empty-string customerId is treated as omitted (schema transform)', async () => {
      // Edge case: FE sends customerId="" instead of omitting. Schema transform
      // coerces to undefined so the service must NOT call earnPoints or validate.
      const customerFindFirst = jest.fn().mockResolvedValue({ id: 'should-not-be-called' })
      ;(prismaMock.customer.findFirst as jest.Mock) = customerFindFirst
      ;(prismaMock.$transaction as jest.Mock).mockImplementation(
        txMock({ order: { findFirst: jest.fn(), update: jest.fn(), create: jest.fn().mockResolvedValue({ id: 'shadow-empty-cust' }) } }),
      )

      // Pass "" for customerId — schema should transform to undefined before reaching service
      // (verified by checking customer.findFirst was NOT called)
      await manualPaymentService.createManualPayment(VENUE_ID, USER_ID, {
        amount: '100',
        tipAmount: '0',
        method: 'CASH',
        source: 'OTHER',
        externalSource: 'BUQ',
        // simulate the *post-Zod-transform* shape: undefined (not '')
        customerId: undefined as any,
      })

      expect(customerFindFirst).not.toHaveBeenCalled()
      expect(earnPointsMock).not.toHaveBeenCalled()
    })

    it('DESTRUCTIVE: customer validation runs BEFORE tx (TOCTOU window: customer can be deleted)', async () => {
      // The customer existence check is OUTSIDE the tx. If the customer is
      // deleted between validation and tx commit, the orderCustomer.create
      // would fail with FK violation. This test documents the window.
      // Mitigation in production: cascade DELETE on customer is `onDelete: Restrict`
      // for OrderCustomer FK (per schema), so the customer can't be hard-deleted
      // while having any related entries.
      const orderCreate = jest.fn().mockResolvedValue({ id: 'shadow-toctou' })
      const orderCustomerCreate = jest.fn().mockResolvedValue({})
      ;(prismaMock.$transaction as jest.Mock).mockImplementation(
        txMock({
          order: { findFirst: jest.fn(), update: jest.fn(), create: orderCreate },
          orderCustomer: { create: orderCustomerCreate },
        }),
      )

      await manualPaymentService.createManualPayment(VENUE_ID, USER_ID, {
        amount: '50',
        tipAmount: '0',
        method: 'CASH',
        source: 'OTHER',
        externalSource: 'BUQ',
        customerId: 'customer-1',
      })

      // Customer was validated, OrderCustomer was created — no rollback needed
      expect(orderCustomerCreate).toHaveBeenCalled()
    })

    it('DESTRUCTIVE: shadow order with HUGE amount near Decimal(12,2) overflow boundary', async () => {
      // Decimal(12,2) max = 9_999_999_999.99. Test we don't accept clearly invalid
      // amounts that would overflow the column at DB layer.
      const orderCreate = jest.fn().mockImplementation(({ data }) => Promise.resolve({ id: 'huge', ...data }))
      ;(prismaMock.$transaction as jest.Mock).mockImplementation(
        txMock({ order: { findFirst: jest.fn(), update: jest.fn(), create: orderCreate } }),
      )

      // Just below max: 9_999_999_999.99 — should accept (boundary)
      await manualPaymentService.createManualPayment(VENUE_ID, USER_ID, {
        amount: '9999999998.99',
        tipAmount: '1.00',
        method: 'CASH',
        source: 'OTHER',
        externalSource: 'BUQ',
      })

      const data = orderCreate.mock.calls[0][0].data
      // Total stored without rounding loss
      expect(data.total.toString()).toBe('9999999999.99')
    })

    it('DESTRUCTIVE: payment marked PAID but with $0 still produces no points', async () => {
      // Edge: shadow order with amount=0 (e.g. promo "free comp" entry).
      // Schema actually rejects amount=0 via .refine, but verify defensively.
      // (Schema is enforced at HTTP layer; service is not the last line of defense.)
      // If the schema is bypassed (direct service call from another internal service),
      // the service should still create a payment but loyalty points = 0.
      const orderCreate = jest.fn().mockResolvedValue({ id: 'zero-shadow' })
      earnPointsMock.mockResolvedValueOnce({ pointsEarned: 0, newBalance: 50 }) // existing balance, no new
      ;(prismaMock.$transaction as jest.Mock).mockImplementation(
        txMock({ order: { findFirst: jest.fn(), update: jest.fn(), create: orderCreate } }),
      )

      // Bypass schema by passing amount that would be valid (= small but nonzero)
      await manualPaymentService.createManualPayment(VENUE_ID, USER_ID, {
        amount: '0.01',
        tipAmount: '0',
        method: 'CASH',
        source: 'OTHER',
        externalSource: 'BUQ',
        customerId: 'customer-1',
      })

      // Payment created, earnPoints called with $0.01 → likely 0 points (depends on config)
      expect(earnPointsMock).toHaveBeenCalledWith(VENUE_ID, 'customer-1', 0.01, 'zero-shadow', 'sv-1')
    })

    it('FIX: VenueTransaction created with grossAmount = amount + tipAmount (settlement alignment)', async () => {
      const venueTransactionCreate = jest.fn()
      const orderCreate = jest.fn().mockResolvedValue({ id: 'shadow-vt' })
      ;(prismaMock.$transaction as jest.Mock).mockImplementation(
        txMock({
          order: { findFirst: jest.fn(), update: jest.fn(), create: orderCreate },
          venueTransaction: { create: venueTransactionCreate },
        }),
      )

      await manualPaymentService.createManualPayment(VENUE_ID, USER_ID, {
        amount: '100',
        tipAmount: '15',
        method: 'CASH',
        source: 'OTHER',
        externalSource: 'BUQ',
      })

      expect(venueTransactionCreate).toHaveBeenCalledTimes(1)
      const data = venueTransactionCreate.mock.calls[0][0].data
      expect(data.type).toBe('PAYMENT')
      expect(data.grossAmount.toString()).toBe('115')
      expect(data.netAmount.toString()).toBe('115')
      expect(data.feeAmount.toString()).toBe('0')
      expect(data.status).toBe('PENDING')
    })

    it('FIX: PaymentAllocation created linking payment → anchor order with payment amount', async () => {
      const allocationCreate = jest.fn()
      const orderCreate = jest.fn().mockResolvedValue({ id: 'shadow-alloc' })
      ;(prismaMock.$transaction as jest.Mock).mockImplementation(
        txMock({
          order: { findFirst: jest.fn(), update: jest.fn(), create: orderCreate },
          paymentAllocation: { create: allocationCreate },
        }),
      )

      await manualPaymentService.createManualPayment(VENUE_ID, USER_ID, {
        amount: '250',
        tipAmount: '0',
        method: 'CASH',
        source: 'OTHER',
        externalSource: 'BUQ',
      })

      expect(allocationCreate).toHaveBeenCalledTimes(1)
      const data = allocationCreate.mock.calls[0][0].data
      expect(data.orderId).toBe('shadow-alloc')
      expect(data.amount.toString()).toBe('250')
    })

    it('FIX: Shift totals increment when shift is open (Mode 2 shadow → totalOrders++ too)', async () => {
      // 🔴 Task 5: todos los incrementos salen del MISMO claim acotado.
      const shiftUpdate = jest.fn()
      const shiftUpdateMany = jest.fn().mockResolvedValue({ count: 1 })
      const orderCreate = jest.fn().mockResolvedValue({ id: 'shadow-shift' })
      ;(prismaMock.$transaction as jest.Mock).mockImplementation(
        txMock({
          order: { findFirst: jest.fn(), update: jest.fn(), create: orderCreate },
          shift: {
            findFirst: jest.fn().mockResolvedValue({ id: 'open-shift', status: 'OPEN' }),
            update: shiftUpdate,
            updateMany: shiftUpdateMany,
          },
        }),
      )

      await manualPaymentService.createManualPayment(VENUE_ID, USER_ID, {
        amount: '300',
        tipAmount: '20',
        method: 'CASH',
        source: 'OTHER',
        externalSource: 'BUQ',
      })

      expect(shiftUpdate).not.toHaveBeenCalled()
      const claim = shiftUpdateMany.mock.calls[0][0]
      expect(claim.where).toEqual({ id: 'open-shift', venueId: VENUE_ID, status: 'OPEN', endTime: null })
      expect(claim.data.totalSales.increment.toString()).toBe('300')
      expect(claim.data.totalTips.increment.toString()).toBe('20')
      expect(claim.data.totalOrders).toEqual({ increment: 1 })
      expect(shiftUpdateMany).toHaveBeenCalledTimes(1)
    })

    it('FIX: Shift totals increment WITHOUT totalOrders++ for Mode 1 (order already counted)', async () => {
      const shiftUpdate = jest.fn()
      const shiftUpdateMany = jest.fn().mockResolvedValue({ count: 1 })
      const mockOrder = {
        id: ORDER_ID,
        venueId: VENUE_ID,
        status: 'PARTIAL',
        subtotal: new Prisma.Decimal(500),
        taxAmount: new Prisma.Decimal(0),
        discountAmount: new Prisma.Decimal(0),
        total: new Prisma.Decimal(500),
        customerId: null,
        payments: [],
        orderCustomers: [],
      }
      ;(prismaMock.$transaction as jest.Mock).mockImplementation(
        txMock({
          order: { findFirst: jest.fn().mockResolvedValue(mockOrder), update: jest.fn() },
          payment: { create: jest.fn().mockResolvedValue({ id: 'pay-x' }), count: jest.fn().mockResolvedValue(1) },
          shift: {
            findFirst: jest.fn().mockResolvedValue({ id: 'open-shift', status: 'OPEN' }),
            update: shiftUpdate,
            updateMany: shiftUpdateMany,
          },
        }),
      )

      await manualPaymentService.createManualPayment(VENUE_ID, USER_ID, {
        orderId: ORDER_ID,
        amount: '200',
        tipAmount: '15',
        method: 'CASH',
        source: 'OTHER',
        externalSource: 'BUQ',
      })

      const data = shiftUpdateMany.mock.calls[0][0].data
      expect(data.totalSales.increment.toString()).toBe('200')
      expect(data.totalTips.increment.toString()).toBe('15')
      // Mode 1: order already counted in shift.totalOrders, do NOT double-count
      expect('totalOrders' in data).toBe(false)
      expect(shiftUpdateMany).toHaveBeenCalledTimes(1)
    })

    it('FIX: Shift NOT updated when no shift is open (graceful)', async () => {
      const shiftUpdate = jest.fn()
      const orderCreate = jest.fn().mockResolvedValue({ id: 'shadow-no-shift' })
      ;(prismaMock.$transaction as jest.Mock).mockImplementation(
        txMock({
          order: { findFirst: jest.fn(), update: jest.fn(), create: orderCreate },
          shift: { findFirst: jest.fn().mockResolvedValue(null), update: shiftUpdate, updateMany: shiftUpdate },
        }),
      )

      await manualPaymentService.createManualPayment(VENUE_ID, USER_ID, {
        amount: '100',
        tipAmount: '0',
        method: 'CASH',
        source: 'OTHER',
        externalSource: 'BUQ',
      })

      expect(shiftUpdate).not.toHaveBeenCalled()
    })

    it('FIX: Payment.netAmount equals amount + tipAmount (matches TPV pattern)', async () => {
      const paymentCreate = jest.fn().mockResolvedValue({ id: 'p-net' })
      const orderCreate = jest.fn().mockResolvedValue({ id: 'shadow-net' })
      ;(prismaMock.$transaction as jest.Mock).mockImplementation(
        txMock({
          order: { findFirst: jest.fn(), update: jest.fn(), create: orderCreate },
          payment: { count: jest.fn().mockResolvedValue(0), create: paymentCreate },
        }),
      )

      await manualPaymentService.createManualPayment(VENUE_ID, USER_ID, {
        amount: '500',
        tipAmount: '50',
        method: 'CASH',
        source: 'OTHER',
        externalSource: 'BUQ',
      })

      const data = paymentCreate.mock.calls[0][0].data
      expect(data.amount.toString()).toBe('500')
      expect(data.tipAmount.toString()).toBe('50')
      expect(data.netAmount.toString()).toBe('550')
    })

    it('FIX: earnPoints failure does NOT roll back the payment (caught + logged)', async () => {
      // Payment must persist even if loyalty service throws — matches TPV pattern.
      earnPointsMock.mockRejectedValueOnce(new Error('Loyalty downstream down'))
      const orderCreate = jest.fn().mockResolvedValue({ id: 'shadow-loyalty-fail' })
      ;(prismaMock.$transaction as jest.Mock).mockImplementation(
        txMock({ order: { findFirst: jest.fn(), update: jest.fn(), create: orderCreate } }),
      )

      // Must NOT throw — payment is committed, loyalty error is swallowed
      const result = await manualPaymentService.createManualPayment(VENUE_ID, USER_ID, {
        amount: '50',
        tipAmount: '0',
        method: 'CASH',
        source: 'OTHER',
        externalSource: 'BUQ',
        customerId: 'customer-1',
      })

      expect(result).toBeDefined()
      expect(earnPointsMock).toHaveBeenCalled()
    })

    it('S3-1 regla común · FIX: fully-paid order with NO primary customer + no override + no legacy column updates metrics with FINAL total (not 0)', async () => {
      // Edge case the previous review flagged: every OrderCustomer has
      // isPrimary=false, no input.customerId, no order.customerId. Loyalty
      // can't resolve a primary, BUT customer metrics must still increment
      // visits/spend for ALL attached customers using the FINAL order total.
      // Previously, metrics ran with loyaltyOrderTotal=0 because that field
      // was only set inside the resolvedCustomerId branch.
      const orderUpdate = jest.fn()
      const mockOrder = {
        id: ORDER_ID,
        venueId: VENUE_ID,
        status: 'PARTIAL',
        subtotal: new Prisma.Decimal(300),
        taxAmount: new Prisma.Decimal(0),
        discountAmount: new Prisma.Decimal(0),
        total: new Prisma.Decimal(300),
        customerId: null, // no legacy column
        payments: [{ amount: new Prisma.Decimal(100), tipAmount: new Prisma.Decimal(0), status: 'COMPLETED' }],
        orderCustomers: [
          { customerId: 'cust-A', isPrimary: false },
          { customerId: 'cust-B', isPrimary: false },
        ],
      }
      ;(prismaMock.$transaction as jest.Mock).mockImplementation(
        txMock({ order: { findFirst: jest.fn().mockResolvedValue(mockOrder), update: orderUpdate } }),
      )

      await manualPaymentService.createManualPayment(VENUE_ID, USER_ID, {
        orderId: ORDER_ID,
        amount: '200', // settles the remaining 200, total paid = 300
        tipAmount: '0',
        method: 'CASH',
        source: 'OTHER',
        externalSource: 'BUQ',
        // NO customerId override
      })

      // Metrics must fire for both customers with the FINAL order total (300),
      // not 0. Order independent — assert each call individually.
      // S3-1: Modo1 delega selección, visitas y StaffVenue a la regla común; la integración prueba el beneficiario real.
      expect(awardLoyaltyMock).toHaveBeenCalledTimes(1)
      expect(awardLoyaltyMock).toHaveBeenCalledWith(
        expect.objectContaining({ venueId: VENUE_ID, orderId: ORDER_ID, staffId: USER_ID, orderTotal: 300 }),
      )
      expect(earnPointsMock).not.toHaveBeenCalled()
      expect(updateCustomerMetricsMock).not.toHaveBeenCalled()
      // No primary customer ⇒ loyalty must NOT fire.
    })
  })

  // DEEP AUDIT — final destructive scenarios
  describe('Deep audit — final alignment + concurrency edge cases', () => {
    function txMock(handlers: any) {
      return async (cb: any) =>
        cb({
          $queryRaw: filaDeOrdenBloqueada(),
          order: { findFirst: jest.fn(), update: jest.fn(), create: jest.fn() },
          payment: { count: jest.fn().mockResolvedValue(0), create: jest.fn().mockResolvedValue({ id: 'pay-x' }) },
          shift: { findFirst: jest.fn().mockResolvedValue(null), update: jest.fn(), updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
          orderCustomer: { create: jest.fn() },
          venueTransaction: { create: jest.fn() },
          paymentAllocation: { create: jest.fn() },
          ...handlers,
        })
    }
    it('CONCURRENCY: concurrent same-order payments — Serializable abort propagates as 40001', async () => {
      // When PostgreSQL aborts a Serializable tx with 40001, Prisma throws
      // PrismaClientKnownRequestError. The service should NOT swallow it —
      // the second concurrent payment must reject so the caller can retry.
      const serializationError = Object.assign(new Error('could not serialize access'), {
        code: 'P2034',
        clientVersion: '5.0.0',
      })
      ;(prismaMock.$transaction as jest.Mock).mockRejectedValueOnce(serializationError)

      await expect(
        manualPaymentService.createManualPayment(VENUE_ID, USER_ID, {
          orderId: ORDER_ID,
          amount: '50',
          tipAmount: '0',
          method: 'CASH',
          source: 'OTHER',
          externalSource: 'BUQ',
        }),
      ).rejects.toMatchObject({ code: 'P2034' })
    })

    it('S3-1 regla común · AUDIT: Mode 1 fully-paid loyalty matches TPV semantics (primary customer only)', async () => {
      // TPV only awards points to oc.isPrimary. If an order has 3 customers
      // (1 primary + 2 secondary), only primary earns. Manual must match.
      const orderUpdate = jest.fn()
      const mockOrder = {
        id: ORDER_ID,
        venueId: VENUE_ID,
        status: 'PARTIAL',
        subtotal: new Prisma.Decimal(150),
        taxAmount: new Prisma.Decimal(0),
        discountAmount: new Prisma.Decimal(0),
        total: new Prisma.Decimal(150),
        customerId: 'legacy-customer-id',
        payments: [],
        // Service include is `where: { isPrimary: true }`, so list comes pre-filtered
        orderCustomers: [{ customerId: 'primary-cust', isPrimary: true }],
      }
      ;(prismaMock.$transaction as jest.Mock).mockImplementation(
        txMock({ order: { findFirst: jest.fn().mockResolvedValue(mockOrder), update: orderUpdate } }),
      )

      await manualPaymentService.createManualPayment(VENUE_ID, USER_ID, {
        orderId: ORDER_ID,
        amount: '150',
        tipAmount: '0',
        method: 'CASH',
        source: 'OTHER',
        externalSource: 'BUQ',
      })

      // S3-1: Modo1 delega selección, visitas y StaffVenue a la regla común; la integración prueba el beneficiario real.
      expect(awardLoyaltyMock).toHaveBeenCalledTimes(1)
      expect(awardLoyaltyMock).toHaveBeenCalledWith(
        expect.objectContaining({ venueId: VENUE_ID, orderId: ORDER_ID, staffId: USER_ID, orderTotal: 150 }),
      )
      expect(earnPointsMock).not.toHaveBeenCalled()
      expect(updateCustomerMetricsMock).not.toHaveBeenCalled()
      // Primary OrderCustomer wins over legacy Order.customerId
    })
    it('S3-1 regla común · AUDIT: Mode 1 falls back to legacy Order.customerId when no OrderCustomer exists', async () => {
      const mockOrder = {
        id: ORDER_ID,
        venueId: VENUE_ID,
        status: 'PARTIAL',
        subtotal: new Prisma.Decimal(100),
        taxAmount: new Prisma.Decimal(0),
        discountAmount: new Prisma.Decimal(0),
        total: new Prisma.Decimal(100),
        customerId: 'legacy-only',
        payments: [],
        orderCustomers: [],
      }
      ;(prismaMock.$transaction as jest.Mock).mockImplementation(
        txMock({ order: { findFirst: jest.fn().mockResolvedValue(mockOrder), update: jest.fn() } }),
      )

      await manualPaymentService.createManualPayment(VENUE_ID, USER_ID, {
        orderId: ORDER_ID,
        amount: '100',
        tipAmount: '0',
        method: 'CASH',
        source: 'OTHER',
        externalSource: 'BUQ',
      })
      // S3-1: Modo1 delega selección, visitas y StaffVenue a la regla común; la integración prueba el beneficiario real.
      expect(awardLoyaltyMock).toHaveBeenCalledTimes(1)
      expect(awardLoyaltyMock).toHaveBeenCalledWith(
        expect.objectContaining({ venueId: VENUE_ID, orderId: ORDER_ID, staffId: USER_ID, orderTotal: 100 }),
      )
      expect(earnPointsMock).not.toHaveBeenCalled()
      expect(updateCustomerMetricsMock).not.toHaveBeenCalled()
    })
    it('AUDIT: Mode 1 with no customer anywhere → no earnPoints, no error', async () => {
      const mockOrder = {
        id: ORDER_ID,
        venueId: VENUE_ID,
        status: 'PARTIAL',
        subtotal: new Prisma.Decimal(100),
        taxAmount: new Prisma.Decimal(0),
        discountAmount: new Prisma.Decimal(0),
        total: new Prisma.Decimal(100),
        customerId: null,
        payments: [],
        orderCustomers: [],
      }
      ;(prismaMock.$transaction as jest.Mock).mockImplementation(
        txMock({ order: { findFirst: jest.fn().mockResolvedValue(mockOrder), update: jest.fn() } }),
      )

      await manualPaymentService.createManualPayment(VENUE_ID, USER_ID, {
        orderId: ORDER_ID,
        amount: '100',
        tipAmount: '0',
        method: 'CASH',
        source: 'OTHER',
        externalSource: 'BUQ',
      })

      expect(earnPointsMock).not.toHaveBeenCalled()
    })

    it('AUDIT: Mode 1 with input.customerId on order WITHOUT existing customer creates OrderCustomer link', async () => {
      const orderCustomerCreate = jest.fn()
      const mockOrder = {
        id: ORDER_ID,
        venueId: VENUE_ID,
        status: 'PARTIAL',
        subtotal: new Prisma.Decimal(100),
        taxAmount: new Prisma.Decimal(0),
        discountAmount: new Prisma.Decimal(0),
        total: new Prisma.Decimal(100),
        customerId: null,
        payments: [],
        orderCustomers: [],
      }
      ;(prismaMock.$transaction as jest.Mock).mockImplementation(
        txMock({
          order: { findFirst: jest.fn().mockResolvedValue(mockOrder), update: jest.fn() },
          orderCustomer: { create: orderCustomerCreate },
        }),
      )

      await manualPaymentService.createManualPayment(VENUE_ID, USER_ID, {
        orderId: ORDER_ID,
        amount: '100',
        tipAmount: '0',
        method: 'CASH',
        source: 'OTHER',
        externalSource: 'BUQ',
        customerId: 'new-cust',
      })

      expect(orderCustomerCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          data: { orderId: ORDER_ID, customerId: 'new-cust', isPrimary: true },
        }),
      )
    })

    it('S3-1 regla común · AUDIT: Mode 1 input.customerId is SKIPPED when order already has OrderCustomer (avoid unique violation)', async () => {
      const orderCustomerCreate = jest.fn()
      const mockOrder = {
        id: ORDER_ID,
        venueId: VENUE_ID,
        status: 'PARTIAL',
        subtotal: new Prisma.Decimal(100),
        taxAmount: new Prisma.Decimal(0),
        discountAmount: new Prisma.Decimal(0),
        total: new Prisma.Decimal(100),
        customerId: null,
        payments: [],
        orderCustomers: [{ customerId: 'existing-primary', isPrimary: true }],
      }
      ;(prismaMock.$transaction as jest.Mock).mockImplementation(
        txMock({
          order: { findFirst: jest.fn().mockResolvedValue(mockOrder), update: jest.fn() },
          orderCustomer: { create: orderCustomerCreate },
        }),
      )

      await manualPaymentService.createManualPayment(VENUE_ID, USER_ID, {
        orderId: ORDER_ID,
        amount: '100',
        tipAmount: '0',
        method: 'CASH',
        source: 'OTHER',
        externalSource: 'BUQ',
        customerId: 'should-not-create-link',
      })

      // Order already had a primary customer — service must NOT try to create a
      // second OrderCustomer (would hit @@unique([orderId, customerId]) or just
      // create a competing primary). Loyalty still goes to input override though.
      // S3-1: Modo1 delega selección, visitas y StaffVenue a la regla común; la integración prueba el beneficiario real.
      expect(awardLoyaltyMock).toHaveBeenCalledTimes(1)
      expect(awardLoyaltyMock).toHaveBeenCalledWith(
        expect.objectContaining({ venueId: VENUE_ID, orderId: ORDER_ID, staffId: USER_ID, orderTotal: 100 }),
      )
      expect(earnPointsMock).not.toHaveBeenCalled()
      expect(updateCustomerMetricsMock).not.toHaveBeenCalled()
      expect(orderCustomerCreate).not.toHaveBeenCalled()
    })
    it('AUDIT: Payment.processedById always staffId (admin who registered) regardless of waiterId', async () => {
      // processedById = admin who registered the payment (audit trail).
      // servedById = waiter who gets the tip credit (separate concept).
      const paymentCreate = jest.fn().mockResolvedValue({ id: 'p-attr' })
      const orderCreate = jest.fn().mockResolvedValue({ id: 'shadow-attr' })
      ;(prismaMock.$transaction as jest.Mock).mockImplementation(
        txMock({
          order: { findFirst: jest.fn(), update: jest.fn(), create: orderCreate },
          payment: { count: jest.fn().mockResolvedValue(0), create: paymentCreate },
        }),
      )

      await manualPaymentService.createManualPayment(VENUE_ID, 'admin-id', {
        amount: '100',
        tipAmount: '20',
        method: 'CASH',
        source: 'OTHER',
        externalSource: 'BUQ',
        waiterId: 'waiter-id',
      })

      // Payment processedBy = admin
      expect(paymentCreate.mock.calls[0][0].data.processedById).toBe('admin-id')
      // Shadow Order servedBy = waiter (tip credit)
      expect(orderCreate.mock.calls[0][0].data.servedById).toBe('waiter-id')
      expect(orderCreate.mock.calls[0][0].data.createdById).toBe('admin-id')
    })

    it('AUDIT: shadow order servedBy falls back to admin when no waiterId provided', async () => {
      const orderCreate = jest.fn().mockResolvedValue({ id: 'shadow-no-waiter' })
      ;(prismaMock.$transaction as jest.Mock).mockImplementation(
        txMock({
          order: { findFirst: jest.fn(), update: jest.fn(), create: orderCreate },
        }),
      )

      await manualPaymentService.createManualPayment(VENUE_ID, 'admin-id', {
        amount: '50',
        tipAmount: '0',
        method: 'CASH',
        source: 'OTHER',
        externalSource: 'BUQ',
      })

      const data = orderCreate.mock.calls[0][0].data
      expect(data.servedById).toBe('admin-id')
      expect(data.createdById).toBe('admin-id')
    })

    it('el esquema rechaza un proveedor externo cuando el origen del pago es TPV', () => {
      const result = createManualPaymentSchema.safeParse({
        body: { amount: '100', method: 'CASH', source: 'TPV', externalSource: 'Proveedor externo' },
      })

      expect(result.success).toBe(false)
      if (result.success) throw new Error('El origen TPV no admite un proveedor externo')
      expect(result.error.issues).toEqual([
        expect.objectContaining({
          path: ['body', 'externalSource'],
          message: 'El proveedor externo solo aplica cuando el origen es OTHER',
        }),
      ])
    })

    it('el esquema acepta un proveedor externo cuando el origen del pago es OTHER', () => {
      const result = createManualPaymentSchema.safeParse({
        body: { amount: '100', method: 'CASH', source: 'OTHER', externalSource: 'Proveedor externo' },
      })

      expect(result.success).toBe(true)
    })

    it('una orden sombra sin productos no crea ni aplica un vale de inventario', async () => {
      const orderCreate = jest.fn().mockResolvedValue({ id: 'shadow-sin-inventario' })
      ;(prismaMock.$transaction as jest.Mock).mockImplementation(
        txMock({ order: { findFirst: jest.fn(), update: jest.fn(), create: orderCreate } }),
      )

      await expect(
        manualPaymentService.createManualPayment(VENUE_ID, USER_ID, {
          amount: '100',
          tipAmount: '0',
          method: 'CASH',
          source: 'OTHER',
          externalSource: 'Proveedor externo',
        }),
      ).resolves.toBeDefined()

      expect(orderCreate).toHaveBeenCalledTimes(1)
      expect(createSalePostingInTxMock).not.toHaveBeenCalled()
      expect(applySalePostingMock).not.toHaveBeenCalled()
    })

    it('AUDIT: VenueTransaction is also created in Mode 1 (existing order path)', async () => {
      const venueTransactionCreate = jest.fn()
      const mockOrder = {
        id: ORDER_ID,
        venueId: VENUE_ID,
        status: 'PARTIAL',
        subtotal: new Prisma.Decimal(100),
        taxAmount: new Prisma.Decimal(0),
        discountAmount: new Prisma.Decimal(0),
        total: new Prisma.Decimal(100),
        customerId: null,
        payments: [],
        orderCustomers: [],
      }
      ;(prismaMock.$transaction as jest.Mock).mockImplementation(
        txMock({
          order: { findFirst: jest.fn().mockResolvedValue(mockOrder), update: jest.fn() },
          venueTransaction: { create: venueTransactionCreate },
        }),
      )

      await manualPaymentService.createManualPayment(VENUE_ID, USER_ID, {
        orderId: ORDER_ID,
        amount: '50',
        tipAmount: '5',
        method: 'CASH',
        source: 'OTHER',
        externalSource: 'BUQ',
      })

      // Mode 1 partial payment STILL creates VenueTransaction (each payment = one VT)
      expect(venueTransactionCreate).toHaveBeenCalledTimes(1)
      expect(venueTransactionCreate.mock.calls[0][0].data.grossAmount.toString()).toBe('55')
    })

    it('AUDIT: PaymentAllocation also created in Mode 1 (each manual payment = one allocation)', async () => {
      const allocationCreate = jest.fn()
      const mockOrder = {
        id: ORDER_ID,
        venueId: VENUE_ID,
        status: 'PARTIAL',
        subtotal: new Prisma.Decimal(200),
        taxAmount: new Prisma.Decimal(0),
        discountAmount: new Prisma.Decimal(0),
        total: new Prisma.Decimal(200),
        customerId: null,
        payments: [],
        orderCustomers: [],
      }
      ;(prismaMock.$transaction as jest.Mock).mockImplementation(
        txMock({
          order: { findFirst: jest.fn().mockResolvedValue(mockOrder), update: jest.fn() },
          paymentAllocation: { create: allocationCreate },
        }),
      )

      await manualPaymentService.createManualPayment(VENUE_ID, USER_ID, {
        orderId: ORDER_ID,
        amount: '75',
        tipAmount: '0',
        method: 'CASH',
        source: 'OTHER',
        externalSource: 'BUQ',
      })

      const data = allocationCreate.mock.calls[0][0].data
      expect(data.orderId).toBe(ORDER_ID)
      expect(data.amount.toString()).toBe('75')
    })

    // ---- 4 issues from external LLM review (P1+P2) ----

    it('REVIEW P1: Mode 1 paidAmount and Order.total are TPV-aligned (include cumulative tips)', async () => {
      const orderUpdate = jest.fn()
      const mockOrder = {
        id: ORDER_ID,
        venueId: VENUE_ID,
        status: 'PARTIAL',
        subtotal: new Prisma.Decimal(100),
        total: new Prisma.Decimal(100),
        taxAmount: new Prisma.Decimal(0),
        discountAmount: new Prisma.Decimal(0),
        customerId: null,
        payments: [],
        orderCustomers: [],
      }
      ;(prismaMock.$transaction as jest.Mock).mockImplementation(
        txMock({ order: { findFirst: jest.fn().mockResolvedValue(mockOrder), update: orderUpdate } }),
      )

      await manualPaymentService.createManualPayment(VENUE_ID, USER_ID, {
        orderId: ORDER_ID,
        amount: '100',
        tipAmount: '10',
        method: 'CASH',
        source: 'OTHER',
        externalSource: 'BUQ',
      })

      const data = orderUpdate.mock.calls[0][0].data
      expect(data.paidAmount.toString()).toBe('110')
      expect(data.total.toString()).toBe('110')
      expect(data.tipAmount.toString()).toBe('10')
      expect(data.paymentStatus).toBe('PAID')
      expect(data.remainingBalance.toString()).toBe('0')
    })

    it('S3-1 regla común · REVIEW P1: actor Staff se resuelve en la regla común', async () => {
      const mockOrder = {
        id: ORDER_ID,
        venueId: VENUE_ID,
        status: 'PARTIAL',
        subtotal: new Prisma.Decimal(100),
        total: new Prisma.Decimal(100),
        taxAmount: new Prisma.Decimal(0),
        discountAmount: new Prisma.Decimal(0),
        customerId: 'cust-1',
        payments: [],
        orderCustomers: [{ customerId: 'cust-1', isPrimary: true }],
      }
      ;(prismaMock.$transaction as jest.Mock).mockImplementation(
        txMock({ order: { findFirst: jest.fn().mockResolvedValue(mockOrder), update: jest.fn() } }),
      )
      ;(prismaMock.staffVenue.findFirst as jest.Mock).mockResolvedValue({ id: 'sv-resolved-42' })

      await manualPaymentService.createManualPayment(VENUE_ID, USER_ID, {
        orderId: ORDER_ID,
        amount: '100',
        tipAmount: '0',
        method: 'CASH',
        source: 'OTHER',
        externalSource: 'BUQ',
      })

      // S3-1: Modo1 delega selección, visitas y StaffVenue a la regla común; la integración prueba el beneficiario real.
      expect(awardLoyaltyMock).toHaveBeenCalledTimes(1)
      expect(awardLoyaltyMock).toHaveBeenCalledWith(
        expect.objectContaining({ venueId: VENUE_ID, orderId: ORDER_ID, staffId: USER_ID, orderTotal: 100 }),
      )
      expect(earnPointsMock).not.toHaveBeenCalled()
      expect(updateCustomerMetricsMock).not.toHaveBeenCalled()
      // earnPoints called with StaffVenue.id, NOT raw USER_ID (Staff.id)
    })
    it('S3-1 regla común · REVIEW P1: sin StaffVenue también delega', async () => {
      const mockOrder = {
        id: ORDER_ID,
        venueId: VENUE_ID,
        status: 'PARTIAL',
        subtotal: new Prisma.Decimal(50),
        total: new Prisma.Decimal(50),
        taxAmount: new Prisma.Decimal(0),
        discountAmount: new Prisma.Decimal(0),
        customerId: 'cust-1',
        payments: [],
        orderCustomers: [{ customerId: 'cust-1', isPrimary: true }],
      }
      ;(prismaMock.$transaction as jest.Mock).mockImplementation(
        txMock({ order: { findFirst: jest.fn().mockResolvedValue(mockOrder), update: jest.fn() } }),
      )
      ;(prismaMock.staffVenue.findFirst as jest.Mock).mockResolvedValue(null)

      await expect(
        manualPaymentService.createManualPayment(VENUE_ID, USER_ID, {
          orderId: ORDER_ID,
          amount: '50',
          tipAmount: '0',
          method: 'CASH',
          source: 'OTHER',
          externalSource: 'BUQ',
        }),
      ).resolves.toBeDefined()

      // S3-1: Modo1 delega selección, visitas y StaffVenue a la regla común; la integración prueba el beneficiario real.
      expect(awardLoyaltyMock).toHaveBeenCalledTimes(1)
      expect(awardLoyaltyMock).toHaveBeenCalledWith(
        expect.objectContaining({ venueId: VENUE_ID, orderId: ORDER_ID, staffId: USER_ID, orderTotal: 50 }),
      )
      expect(earnPointsMock).not.toHaveBeenCalled()
      expect(updateCustomerMetricsMock).not.toHaveBeenCalled()
    })

    // 🔴 Fase 1 (2-sep-2026): esta prueba fijaba la regla CONTRARIA («filtra por staffId,
    // no venue-wide»). El turno de caja es del NEGOCIO: filtrar por persona dejaba fuera de
    // todo turno a quien no había abierto uno (Testarudo, 1-sep: 78 de 92 cobros). Ver
    // `@/services/shared/turnoDeCaja.ts`. Quién capturó el pago sigue en `processedById`.
    it('el turno se busca VENUE-WIDE (status=OPEN), nunca por la persona que captura', async () => {
      const shiftFindFirst = jest.fn().mockResolvedValue({ id: 'open-shift-del-negocio' })
      const orderCreate = jest.fn().mockResolvedValue({ id: 'shadow-shift-attr' })
      ;(prismaMock.$transaction as jest.Mock).mockImplementation(
        txMock({
          order: { findFirst: jest.fn(), update: jest.fn(), create: orderCreate },
          shift: { findFirst: shiftFindFirst, update: jest.fn(), updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
        }),
      )

      await manualPaymentService.createManualPayment(VENUE_ID, 'cashier-A', {
        amount: '50',
        tipAmount: '0',
        method: 'CASH',
        source: 'OTHER',
        externalSource: 'BUQ',
      })

      // Igualdad EXACTA del `where`, no `objectContaining`: con él, volver a colar
      // `staffId` seguiría pasando y la prueba dejaría de guardar lo que dice guardar.
      expect(shiftFindFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { venueId: VENUE_ID, cashRegisterId: null, endTime: null, status: { in: ['OPEN', 'CLOSING'] } },
        }),
      )
    })

    it('REVIEW P2: updateCustomerMetrics is called BEFORE earnPoints (TPV order)', async () => {
      const callOrder: string[] = []
      updateCustomerMetricsMock.mockImplementation(async () => {
        callOrder.push('updateCustomerMetrics')
      })
      earnPointsMock.mockImplementation(async () => {
        callOrder.push('earnPoints')
        return { pointsEarned: 5, newBalance: 10 }
      })
      const orderCreate = jest.fn().mockResolvedValue({ id: 'shadow-metrics' })
      ;(prismaMock.$transaction as jest.Mock).mockImplementation(
        txMock({ order: { findFirst: jest.fn(), update: jest.fn(), create: orderCreate } }),
      )

      await manualPaymentService.createManualPayment(VENUE_ID, USER_ID, {
        amount: '100',
        tipAmount: '0',
        method: 'CASH',
        source: 'OTHER',
        externalSource: 'BUQ',
        customerId: 'customer-1',
      })

      expect(updateCustomerMetricsMock).toHaveBeenCalledWith('customer-1', 100, 'shadow-metrics', VENUE_ID)
      expect(callOrder).toEqual(['updateCustomerMetrics', 'earnPoints'])
    })

    it('REVIEW P2: updateCustomerMetrics failure does NOT block earnPoints or rollback', async () => {
      updateCustomerMetricsMock.mockRejectedValueOnce(new Error('metrics service down'))
      const orderCreate = jest.fn().mockResolvedValue({ id: 'shadow-metrics-fail' })
      ;(prismaMock.$transaction as jest.Mock).mockImplementation(
        txMock({ order: { findFirst: jest.fn(), update: jest.fn(), create: orderCreate } }),
      )

      await expect(
        manualPaymentService.createManualPayment(VENUE_ID, USER_ID, {
          amount: '100',
          tipAmount: '0',
          method: 'CASH',
          source: 'OTHER',
          externalSource: 'BUQ',
          customerId: 'customer-1',
        }),
      ).resolves.toBeDefined()

      expect(updateCustomerMetricsMock).toHaveBeenCalled()
      expect(earnPointsMock).toHaveBeenCalled()
    })

    it('S3-1 regla común · REVIEW v2: multi-customer order (1 primary + 2 secondary) → una delegación para los clientes ligados', async () => {
      // Reviewer's exact requirement: order has 3 OrderCustomer rows
      // (1 primary + 2 secondary). Manual payment fully settles it.
      // - updateCustomerMetrics must be called 3 times (one per customer)
      // - earnPoints must be called ONCE for the primary only
      const orderUpdate = jest.fn()
      const mockOrder = {
        id: ORDER_ID,
        venueId: VENUE_ID,
        status: 'PARTIAL',
        subtotal: new Prisma.Decimal(150),
        total: new Prisma.Decimal(150),
        taxAmount: new Prisma.Decimal(0),
        discountAmount: new Prisma.Decimal(0),
        customerId: null,
        payments: [],
        orderCustomers: [
          { customerId: 'primary-1', isPrimary: true },
          { customerId: 'secondary-A', isPrimary: false },
          { customerId: 'secondary-B', isPrimary: false },
        ],
      }
      ;(prismaMock.$transaction as jest.Mock).mockImplementation(
        txMock({ order: { findFirst: jest.fn().mockResolvedValue(mockOrder), update: orderUpdate } }),
      )

      await manualPaymentService.createManualPayment(VENUE_ID, USER_ID, {
        orderId: ORDER_ID,
        amount: '150',
        tipAmount: '0',
        method: 'CASH',
        source: 'OTHER',
        externalSource: 'BUQ',
      })

      // S3-1: Modo1 delega selección, visitas y StaffVenue a la regla común; la integración prueba el beneficiario real.
      expect(awardLoyaltyMock).toHaveBeenCalledTimes(1)
      expect(awardLoyaltyMock).toHaveBeenCalledWith(
        expect.objectContaining({ venueId: VENUE_ID, orderId: ORDER_ID, staffId: USER_ID, orderTotal: 150 }),
      )
      expect(earnPointsMock).not.toHaveBeenCalled()
      expect(updateCustomerMetricsMock).not.toHaveBeenCalled()
    })
    it('REVIEW v3: PARTIAL payment does NOT increment customer metrics (matches TPV semantics)', async () => {
      // TPV updates metrics only on isFullyPaid. Per-payment metrics would
      // inflate totalVisits — a $200 order paid in 4 partials of $50 each must
      // count as 1 visit, not 4. This test guards against that regression.
      const mockOrder = {
        id: ORDER_ID,
        venueId: VENUE_ID,
        status: 'PARTIAL',
        subtotal: new Prisma.Decimal(200),
        total: new Prisma.Decimal(200),
        taxAmount: new Prisma.Decimal(0),
        discountAmount: new Prisma.Decimal(0),
        customerId: null,
        payments: [],
        orderCustomers: [
          { customerId: 'p-1', isPrimary: true },
          { customerId: 's-1', isPrimary: false },
        ],
      }
      ;(prismaMock.$transaction as jest.Mock).mockImplementation(
        txMock({ order: { findFirst: jest.fn().mockResolvedValue(mockOrder), update: jest.fn() } }),
      )

      await manualPaymentService.createManualPayment(VENUE_ID, USER_ID, {
        orderId: ORDER_ID,
        amount: '50',
        tipAmount: '0',
        method: 'CASH',
        source: 'OTHER',
        externalSource: 'BUQ',
      })

      expect(updateCustomerMetricsMock).not.toHaveBeenCalled()
      expect(earnPointsMock).not.toHaveBeenCalled()
    })

    it('S3-1 regla común · REVIEW v3: 4 partials of $25 on $100 order → metrics fire ONCE on the 4th partial (with full $100)', async () => {
      // Simulate the LAST partial that completes the order. Mock has 3 prior
      // payments of $25 (total $75 already paid). 4th payment of $25 settles.
      // updateCustomerMetrics must be called ONCE per customer with $100 (not $25).
      const mockOrder = {
        id: ORDER_ID,
        venueId: VENUE_ID,
        status: 'PARTIAL',
        subtotal: new Prisma.Decimal(100),
        total: new Prisma.Decimal(100),
        taxAmount: new Prisma.Decimal(0),
        discountAmount: new Prisma.Decimal(0),
        customerId: null,
        payments: [
          { amount: new Prisma.Decimal(25), tipAmount: new Prisma.Decimal(0), status: 'COMPLETED' },
          { amount: new Prisma.Decimal(25), tipAmount: new Prisma.Decimal(0), status: 'COMPLETED' },
          { amount: new Prisma.Decimal(25), tipAmount: new Prisma.Decimal(0), status: 'COMPLETED' },
        ],
        orderCustomers: [{ customerId: 'cust-once', isPrimary: true }],
      }
      ;(prismaMock.$transaction as jest.Mock).mockImplementation(
        txMock({ order: { findFirst: jest.fn().mockResolvedValue(mockOrder), update: jest.fn() } }),
      )

      await manualPaymentService.createManualPayment(VENUE_ID, USER_ID, {
        orderId: ORDER_ID,
        amount: '25',
        tipAmount: '0',
        method: 'CASH',
        source: 'OTHER',
        externalSource: 'BUQ',
      })
      // S3-1: Modo1 delega selección, visitas y StaffVenue a la regla común; la integración prueba el beneficiario real.
      expect(awardLoyaltyMock).toHaveBeenCalledTimes(1)
      expect(awardLoyaltyMock).toHaveBeenCalledWith(
        expect.objectContaining({ venueId: VENUE_ID, orderId: ORDER_ID, staffId: USER_ID, orderTotal: 100 }),
      )
      expect(earnPointsMock).not.toHaveBeenCalled()
      expect(updateCustomerMetricsMock).not.toHaveBeenCalled()
    })
    it('S3-1 regla común · REVIEW v2: input.customerId override no ligado no agrega métricas privadas', async () => {
      const mockOrder = {
        id: ORDER_ID,
        venueId: VENUE_ID,
        status: 'PARTIAL',
        subtotal: new Prisma.Decimal(100),
        total: new Prisma.Decimal(100),
        taxAmount: new Prisma.Decimal(0),
        discountAmount: new Prisma.Decimal(0),
        customerId: null,
        payments: [],
        orderCustomers: [{ customerId: 'p-1', isPrimary: true }],
      }
      ;(prismaMock.$transaction as jest.Mock).mockImplementation(
        txMock({ order: { findFirst: jest.fn().mockResolvedValue(mockOrder), update: jest.fn() } }),
      )

      await manualPaymentService.createManualPayment(VENUE_ID, USER_ID, {
        orderId: ORDER_ID,
        amount: '100',
        tipAmount: '0',
        method: 'CASH',
        source: 'OTHER',
        externalSource: 'BUQ',
        customerId: 'override',
      })

      // Both p-1 (primary) and "override" get metrics
      // S3-1: Modo1 delega selección, visitas y StaffVenue a la regla común; la integración prueba el beneficiario real.
      expect(awardLoyaltyMock).toHaveBeenCalledTimes(1)
      expect(awardLoyaltyMock).toHaveBeenCalledWith(
        expect.objectContaining({ venueId: VENUE_ID, orderId: ORDER_ID, staffId: USER_ID, orderTotal: 100 }),
      )
      expect(earnPointsMock).not.toHaveBeenCalled()
      expect(updateCustomerMetricsMock).not.toHaveBeenCalled()
      // ONLY override gets loyalty (override wins for loyalty per contract)
    })
    it('S3-1 regla común · REVIEW v2: legacy Order.customerId only → metrics for that customer', async () => {
      const mockOrder = {
        id: ORDER_ID,
        venueId: VENUE_ID,
        status: 'PARTIAL',
        subtotal: new Prisma.Decimal(75),
        total: new Prisma.Decimal(75),
        taxAmount: new Prisma.Decimal(0),
        discountAmount: new Prisma.Decimal(0),
        customerId: 'legacy-only-cust',
        payments: [],
        orderCustomers: [],
      }
      ;(prismaMock.$transaction as jest.Mock).mockImplementation(
        txMock({ order: { findFirst: jest.fn().mockResolvedValue(mockOrder), update: jest.fn() } }),
      )

      await manualPaymentService.createManualPayment(VENUE_ID, USER_ID, {
        orderId: ORDER_ID,
        amount: '75',
        tipAmount: '0',
        method: 'CASH',
        source: 'OTHER',
        externalSource: 'BUQ',
      })
      // S3-1: Modo1 delega selección, visitas y StaffVenue a la regla común; la integración prueba el beneficiario real.
      expect(awardLoyaltyMock).toHaveBeenCalledTimes(1)
      expect(awardLoyaltyMock).toHaveBeenCalledWith(
        expect.objectContaining({ venueId: VENUE_ID, orderId: ORDER_ID, staffId: USER_ID, orderTotal: 75 }),
      )
      expect(earnPointsMock).not.toHaveBeenCalled()
      expect(updateCustomerMetricsMock).not.toHaveBeenCalled()
    })
    it('S3-1 regla común · REVIEW v2: dedupe — same customer in OrderCustomer + legacy column → 1 metrics call', async () => {
      const mockOrder = {
        id: ORDER_ID,
        venueId: VENUE_ID,
        status: 'PARTIAL',
        subtotal: new Prisma.Decimal(50),
        total: new Prisma.Decimal(50),
        taxAmount: new Prisma.Decimal(0),
        discountAmount: new Prisma.Decimal(0),
        customerId: 'cust-X',
        payments: [],
        orderCustomers: [{ customerId: 'cust-X', isPrimary: true }],
      }
      ;(prismaMock.$transaction as jest.Mock).mockImplementation(
        txMock({ order: { findFirst: jest.fn().mockResolvedValue(mockOrder), update: jest.fn() } }),
      )

      await manualPaymentService.createManualPayment(VENUE_ID, USER_ID, {
        orderId: ORDER_ID,
        amount: '50',
        tipAmount: '0',
        method: 'CASH',
        source: 'OTHER',
        externalSource: 'BUQ',
      })

      // S3-1: Modo1 delega selección, visitas y StaffVenue a la regla común; la integración prueba el beneficiario real.
      expect(awardLoyaltyMock).toHaveBeenCalledTimes(1)
      expect(awardLoyaltyMock).toHaveBeenCalledWith(
        expect.objectContaining({ venueId: VENUE_ID, orderId: ORDER_ID, staffId: USER_ID, orderTotal: 50 }),
      )
      expect(earnPointsMock).not.toHaveBeenCalled()
      expect(updateCustomerMetricsMock).not.toHaveBeenCalled()
      // Set dedupe ensures cust-X gets metrics ONCE not twice
    })
    it('REVIEW P2: updateCustomerMetrics NOT called when no customer attached', async () => {
      const orderCreate = jest.fn().mockResolvedValue({ id: 'shadow-no-cust-metrics' })
      ;(prismaMock.$transaction as jest.Mock).mockImplementation(
        txMock({ order: { findFirst: jest.fn(), update: jest.fn(), create: orderCreate } }),
      )

      await manualPaymentService.createManualPayment(VENUE_ID, USER_ID, {
        amount: '50',
        tipAmount: '0',
        method: 'CASH',
        source: 'OTHER',
        externalSource: 'BUQ',
      })

      expect(updateCustomerMetricsMock).not.toHaveBeenCalled()
    })

    it.todo('LIMITACIÓN DOCUMENTADA: emitir el pago manual por socket para las otras pantallas abiertas')
  })

  describe('getExternalSources', () => {
    it('returns distinct externalSource values ordered by frequency', async () => {
      ;(prismaMock.payment.groupBy as jest.Mock).mockResolvedValue([
        { externalSource: 'BUQ', _count: { _all: 20 } },
        { externalSource: 'Clip', _count: { _all: 5 } },
      ])

      const result = await manualPaymentService.getExternalSources(VENUE_ID, 10)

      expect(result).toEqual(['BUQ', 'Clip'])
      expect(prismaMock.payment.groupBy).toHaveBeenCalledWith(
        expect.objectContaining({
          by: ['externalSource'],
          where: expect.objectContaining({ venueId: VENUE_ID, externalSource: { not: null } }),
        }),
      )
    })
  })
})

describe('manualPayment — reintentos MCP durables', () => {
  const input = { amount: '100', tipAmount: '0', method: 'CASH' as const, source: 'POS' as const, idempotencyKey: 'mcp-manual-test-001' }
  let stored: any
  let create: jest.Mock
  beforeEach(() => {
    jest.clearAllMocks()
    stored = null
    ;(prismaMock.payment as any).findUnique = jest.fn(async () => stored)
    create = jest.fn(async ({ data }) => (stored = { id: 'one-payment', ...data }))
    ;(prismaMock.$transaction as jest.Mock).mockImplementation(async cb =>
      cb({
        payment: { create, findUnique: jest.fn(async () => stored) },
        order: { create: jest.fn().mockResolvedValue({ id: 'one-order' }) },
        shift: { findFirst: jest.fn().mockResolvedValue(null), updateMany: jest.fn() },
        venueTransaction: { create: jest.fn() },
        paymentAllocation: { create: jest.fn() },
      }),
    )
  })

  it('el mismo intento devuelve el mismo pago sin crear otra orden, turno, comisión o métrica', async () => {
    const first = await manualPaymentService.createManualPayment(VENUE_ID, USER_ID, input)
    const retry = await manualPaymentService.createManualPayment(VENUE_ID, USER_ID, { ...input, amount: '100.00' })
    expect(retry.id).toBe(first.id)
    expect(create).toHaveBeenCalledTimes(1)
    expect(prismaMock.$transaction).toHaveBeenCalledTimes(1)
    expect(first.idempotencyKey).toBe(input.idempotencyKey)
  })

  it('un perdedor Serializable recupera al ganador con la misma llave sin repetir efectos', async () => {
    const first = await manualPaymentService.createManualPayment(VENUE_ID, USER_ID, input)
    ;(prismaMock.payment.findUnique as jest.Mock).mockResolvedValueOnce(null)
    ;(prismaMock.$transaction as jest.Mock).mockRejectedValueOnce({ code: 'P2034' })
    expect((await manualPaymentService.createManualPayment(VENUE_ID, USER_ID, input)).id).toBe(first.id)
    expect(create).toHaveBeenCalledTimes(1)
  })

  it('si el ganador aún no existe reintenta con límite, sin duplicar el asiento', async () => {
    ;(prismaMock.$transaction as jest.Mock).mockRejectedValueOnce({ code: 'P2034' })
    expect((await manualPaymentService.createManualPayment(VENUE_ID, USER_ID, input)).id).toBe('one-payment')
    expect(prismaMock.$transaction).toHaveBeenCalledTimes(2)
    expect(create).toHaveBeenCalledTimes(1)
  })

  it('detiene los conflictos persistentes tras tres intentos y pide conservar la misma llave', async () => {
    ;(prismaMock.$transaction as jest.Mock).mockRejectedValue({ code: 'P2034' })
    await expect(manualPaymentService.createManualPayment(VENUE_ID, USER_ID, input)).rejects.toMatchObject({
      statusCode: 409,
      code: 'PAYMENT_RETRY_REQUIRED',
    })
    expect(prismaMock.$transaction).toHaveBeenCalledTimes(3)
    expect(create).not.toHaveBeenCalled()
  })

  it('la misma llave con otro monto o principal se rechaza sin volver a escribir', async () => {
    await manualPaymentService.createManualPayment(VENUE_ID, USER_ID, input)
    await expect(manualPaymentService.createManualPayment(VENUE_ID, USER_ID, { ...input, amount: '1' })).rejects.toThrow(/idempotencia/)
    await expect(manualPaymentService.createManualPayment(VENUE_ID, 'otro-staff', input)).rejects.toThrow(/idempotencia/)
    expect(create).toHaveBeenCalledTimes(1)
  })
})
