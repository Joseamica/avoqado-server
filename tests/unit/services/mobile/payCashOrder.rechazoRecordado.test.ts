/**
 * 🔴 hz:52819893:D6 (MESAS → PAGAR, dos cajas). CAJERA B liquida la mesa; el efectivo EN VIVO de CAJERA A recibe 400 «Order is already
 * paid» (o el 409 ORDER_BALANCE_CHANGED, o el 400 de cuenta cancelada) y no se escribe nada. Si la app de A muere antes de borrar su
 * apartado, el barrido lo da por cobrado y la cola manda la MISMA llave con `isOfflineReplay`: por S1 («lo ya capturado se registra»)
 * el servidor lo registraba sobre la cuenta. Ahora el rechazo en vivo queda guardado por llave en la MISMA transacción y cualquier
 * envío posterior de esa llave recibe la misma respuesta sin escribir nada. Integración contra Postgres:
 * `tests/integration/mobile/rechazoRecordado.integration.test.ts`.
 */
jest.mock('@/services/tpv/paymentEffects.service', () => ({
  ...jest.requireActual('@/services/tpv/paymentEffects.service'),
  enqueuePaymentCommissionInTx: jest.fn().mockResolvedValue(undefined),
}))
jest.mock('@/services/venueSalesGuard', () => ({ __esModule: true, assertVenueSalesEnabled: jest.fn() }))
jest.mock('@/communication/sockets', () => ({ __esModule: true, default: { getBroadcastingService: jest.fn(() => null) } }))
jest.mock('@/services/dashboard/receipt.dashboard.service', () => ({ generateAndStoreReceipt: jest.fn().mockResolvedValue({ id: 'r-1' }) }))
jest.mock('@/services/tpv/payment.tpv.service', () => ({
  mapDigitalReceiptResponse: jest.fn(() => null),
  resolveAutofacturaAvailable: jest.fn().mockResolvedValue(false),
}))
jest.mock('@/services/inventory/inventoryPosting.service', () => ({
  createSalePostingInTx: jest.fn().mockResolvedValue(null),
  applySalePosting: jest.fn().mockResolvedValue(null),
}))
jest.mock('@/services/dashboard/autoReorder.service', () => ({ runAutoReorderForVenue: jest.fn().mockResolvedValue(undefined) }))
jest.mock('@/services/referrals/referralQualification.service', () => ({ onOrderPaid: jest.fn().mockResolvedValue(undefined) }))
jest.mock('@/services/shared/loyaltyOnPaidOrder', () => ({ awardLoyaltyForPaidOrder: jest.fn().mockResolvedValue(undefined) }))

import { Decimal } from '@prisma/client/runtime/library'

import logger from '@/config/logger'
import { payCashOrder } from '@/services/mobile/order.mobile.service'
import { prismaMock } from '../../../__helpers__/setup'

function seedOrder(overrides: Record<string, unknown> = {}) {
  prismaMock.$transaction.mockImplementation(async (cb: any) => cb(prismaMock))
  prismaMock.order.findUnique.mockResolvedValue({
    id: 'order-1',
    orderNumber: 'ORD-1',
    paymentStatus: 'PENDING',
    status: 'PENDING',
    subtotal: new Decimal(90),
    discountAmount: new Decimal(0),
    serviceChargeAmount: new Decimal(0),
    total: new Decimal(90),
    remainingBalance: new Decimal(90),
    version: 1,
    venueId: 'venue-1',
    areaTicketCheckoutSession: null,
    customerId: null,
    customer: null,
    originSystem: 'AVOQADO',
    ...overrides,
  })
  prismaMock.payment.findUnique.mockReset()
  prismaMock.payment.findUnique.mockResolvedValue(null)
  prismaMock.cobroRechazado.findUnique.mockReset()
  prismaMock.cobroRechazado.findUnique.mockResolvedValue(null)
  prismaMock.cobroRechazado.createMany.mockReset()
  prismaMock.cobroRechazado.createMany.mockResolvedValue({ count: 1 })
  prismaMock.payment.findMany.mockResolvedValue([])
  prismaMock.orderItem.findMany.mockResolvedValue([])
  prismaMock.staff.findUnique.mockResolvedValue({ id: 'staff-1' })
  prismaMock.staffVenue.findFirst.mockResolvedValue({ id: 'sv-1', staffId: 'staff-1', venueId: 'venue-1', active: true })
  prismaMock.shift.findFirst.mockResolvedValue(null)
  prismaMock.payment.create.mockResolvedValue({ id: 'payment-1', receipts: [] })
  prismaMock.venueTransaction.create.mockResolvedValue({ id: 'vtx-1' })
  prismaMock.paymentAllocation.create.mockResolvedValue({ id: 'alloc-1' })
  prismaMock.order.updateMany.mockResolvedValue({ count: 1 })
  prismaMock.activityLog.create.mockResolvedValue({})
}

const pagada = { status: 'COMPLETED', paymentStatus: 'PAID', remainingBalance: new Decimal(0) }
const otraCajaAbono50 = () =>
  prismaMock.payment.findMany.mockResolvedValue([{ amount: new Decimal(50), tipAmount: new Decimal(0), type: 'REGULAR' }])
/** Lo que se guardó del rechazo (la fila de `createMany`). */
const filaGuardada = () => (prismaMock.cobroRechazado.createMany as jest.Mock).mock.calls[0][0]

describe('D6 · el servidor recuerda el efectivo que rechazó en vivo y repite la respuesta a la misma llave', () => {
  beforeEach(() => jest.clearAllMocks())

  it('R1 🔴 en vivo sobre una cuenta PAGADA: 400 «Order is already paid», nada de dinero y el rechazo queda guardado por llave', async () => {
    seedOrder(pagada)

    const error = await payCashOrder('venue-1', 'order-1', { amount: 9000, tip: 0, staffId: 'staff-1', idempotencyKey: 'k-a' }).catch(
      e => e,
    )

    expect(error).toMatchObject({ statusCode: 400, message: 'Order is already paid' })
    expect(prismaMock.payment.create).not.toHaveBeenCalled()
    expect(filaGuardada()).toEqual({
      data: [
        {
          venueId: 'venue-1',
          idempotencyKey: 'k-a',
          orderId: 'order-1',
          statusCode: 400,
          message: 'Order is already paid',
          code: null,
          amountCents: 9000,
          tipCents: 0,
        },
      ],
      skipDuplicates: true,
    })
  })

  it('R2 🔴 en vivo con el saldo cambiado (409 ORDER_BALANCE_CHANGED): se guarda con su code y sus details', async () => {
    seedOrder()
    otraCajaAbono50()

    const error = await payCashOrder('venue-1', 'order-1', {
      amount: 9000,
      tip: 0,
      staffId: 'staff-1',
      idempotencyKey: 'k-409',
      expectedRemainingCents: 9000,
    }).catch(e => e)

    expect(error).toMatchObject({ statusCode: 409, code: 'ORDER_BALANCE_CHANGED' })
    expect(prismaMock.payment.create).not.toHaveBeenCalled()
    expect(filaGuardada().data[0]).toEqual(
      expect.objectContaining({
        idempotencyKey: 'k-409',
        statusCode: 409,
        code: 'ORDER_BALANCE_CHANGED',
        message: error.message,
        details: { remainingCents: 4000, expectedRemainingCents: 9000 },
      }),
    )
  })

  it('R3 Codex r2 #1: el 400 de cuenta CANCELADA NO se recuerda (se reabre con dinero ya capturado y la app reusa la llave en «Reintentar»)', async () => {
    seedOrder({ status: 'CANCELLED' })

    const error = await payCashOrder('venue-1', 'order-1', { amount: 9000, tip: 0, staffId: 'staff-1', idempotencyKey: 'k-c' }).catch(
      e => e,
    )

    expect(error).toMatchObject({ statusCode: 400, code: 'ORDER_CANCELLED_NO_NEW_CHARGE' })
    expect(prismaMock.cobroRechazado.createMany).not.toHaveBeenCalled()
  })

  it('R4 🔴 la COLA reenvía la llave rechazada (isOfflineReplay): el MISMO 400 y ningún pago (antes: S1 lo registraba)', async () => {
    seedOrder(pagada)
    prismaMock.cobroRechazado.findUnique.mockResolvedValue({
      orderId: 'order-1',
      statusCode: 400,
      message: 'Order is already paid',
      code: null,
      details: null,
      createdAt: new Date('2026-11-30T18:00:00Z'),
    })

    const error = await payCashOrder('venue-1', 'order-1', {
      amount: 9000,
      tip: 0,
      staffId: 'staff-1',
      idempotencyKey: 'k-a',
      isOfflineReplay: true,
    }).catch(e => e)

    expect(error).toMatchObject({ statusCode: 400, message: 'Order is already paid' })
    // El cuerpo del manejador global sale igual que en vivo: sin `code` ni `details`.
    expect(error.code).toBeUndefined()
    expect(error.details).toBeUndefined()
    expect(prismaMock.payment.create).not.toHaveBeenCalled()
    expect(prismaMock.cobroRechazado.createMany).not.toHaveBeenCalled()
    expect(prismaMock.cobroRechazado.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { venueId_idempotencyKey: { venueId: 'venue-1', idempotencyKey: 'k-a' } } }),
    )
  })

  it('R5 la cola reenvía la llave del 409: el MISMO status, message, code y details', async () => {
    seedOrder()
    otraCajaAbono50()
    const guardado = {
      orderId: 'order-1',
      statusCode: 409,
      message: 'La cuenta ORD-1 cambió mientras se cobraba…',
      code: 'ORDER_BALANCE_CHANGED',
      details: { remainingCents: 4000, expectedRemainingCents: 9000 },
      createdAt: new Date(),
    }
    prismaMock.cobroRechazado.findUnique.mockResolvedValue(guardado)

    const error = await payCashOrder('venue-1', 'order-1', {
      amount: 9000,
      tip: 0,
      staffId: 'staff-1',
      idempotencyKey: 'k-409',
      isOfflineReplay: true,
    }).catch(e => e)

    expect(error).toMatchObject({ statusCode: 409, message: guardado.message, code: guardado.code, details: guardado.details })
    expect(prismaMock.payment.create).not.toHaveBeenCalled()
  })

  it('R6 una llave rechazada en OTRA cuenta: 409 IDEMPOTENCY_KEY_REUSED, como el pago de otra orden', async () => {
    seedOrder(pagada)
    prismaMock.cobroRechazado.findUnique.mockResolvedValue({
      orderId: 'order-otra',
      statusCode: 400,
      message: 'Order is already paid',
      code: null,
      details: null,
      createdAt: new Date(),
    })

    await expect(
      payCashOrder('venue-1', 'order-1', { amount: 9000, tip: 0, staffId: 'staff-1', idempotencyKey: 'k-a', isOfflineReplay: true }),
    ).rejects.toMatchObject({ statusCode: 409, code: 'IDEMPOTENCY_KEY_REUSED' })
    expect(prismaMock.payment.create).not.toHaveBeenCalled()
  })

  it('R7 si la llave ya tiene un COBRO, manda el cobro (idempotente), aunque exista un rechazo guardado', async () => {
    seedOrder(pagada)
    prismaMock.payment.findUnique.mockResolvedValue({
      id: 'payment-previo',
      orderId: 'order-1',
      amount: new Decimal(90),
      tipAmount: new Decimal(0),
      method: 'CASH',
      status: 'COMPLETED',
      type: 'REGULAR',
      receipts: [],
    })
    prismaMock.cobroRechazado.findUnique.mockResolvedValue({ orderId: 'order-1', statusCode: 400, message: 'Order is already paid' })

    const r = await payCashOrder('venue-1', 'order-1', {
      amount: 9000,
      tip: 0,
      staffId: 'staff-1',
      idempotencyKey: 'k-a',
      isOfflineReplay: true,
    })

    expect(r.paymentId).toBe('payment-previo')
    expect(prismaMock.payment.create).not.toHaveBeenCalled()
  })

  it('R8 sin llave no hay nada que recordar: el 400 de siempre y ninguna fila', async () => {
    seedOrder(pagada)

    await expect(payCashOrder('venue-1', 'order-1', { amount: 9000, tip: 0, staffId: 'staff-1' })).rejects.toThrow('Order is already paid')
    expect(prismaMock.cobroRechazado.createMany).not.toHaveBeenCalled()
  })

  it('R9 un rechazo de PERMISOS (mesa ajena bajo el candado) no se recuerda', async () => {
    seedOrder({ tableId: 'mesa-1', servedById: 'staff-otro', servedBy: { firstName: 'Beto', lastName: 'Ruiz' } })

    const error = await payCashOrder('venue-1', 'order-1', {
      amount: 9000,
      tip: 0,
      staffId: 'staff-1',
      idempotencyKey: 'k-ajena',
      propiedadDeMesa: { userId: 'staff-1', puedeCobrarAjena: async () => false },
    }).catch(e => e)

    expect(error?.constructor?.name).toBe('MesaAjenaSoloRecuperacion')
    expect(prismaMock.cobroRechazado.createMany).not.toHaveBeenCalled()
  })

  it('R11 si la base falla al guardar el rechazo, se responde el MISMO 400 (sin memoria, como antes), nunca un 500', async () => {
    seedOrder(pagada)
    prismaMock.cobroRechazado.createMany.mockRejectedValue(new Error('se cayó la conexión'))
    jest.spyOn(logger, 'error').mockImplementation(() => logger)

    const error = await payCashOrder('venue-1', 'order-1', { amount: 9000, tip: 0, staffId: 'staff-1', idempotencyKey: 'k-a' }).catch(
      e => e,
    )

    expect(error).toMatchObject({ statusCode: 400, message: 'Order is already paid' })
    expect(prismaMock.payment.create).not.toHaveBeenCalled()
  })

  it('R12 Codex r1 #3: un reintento EN VIVO con la llave rechazada se juzga con las reglas de hoy (si ya cabe, se cobra)', async () => {
    seedOrder() // la cuenta está abierta y debe $90
    prismaMock.cobroRechazado.findUnique.mockResolvedValue({
      orderId: 'order-1',
      statusCode: 409,
      message: 'La cuenta ORD-1 cambió mientras se cobraba…',
      code: 'ORDER_BALANCE_CHANGED',
      details: { remainingCents: 4000, expectedRemainingCents: 9000 },
      createdAt: new Date(),
    })

    const r = await payCashOrder('venue-1', 'order-1', { amount: 9000, tip: 0, staffId: 'staff-1', idempotencyKey: 'k-a' })

    expect(r.amount).toBe(9000)
    expect(prismaMock.payment.create).toHaveBeenCalledTimes(1)
    expect(prismaMock.cobroRechazado.findUnique).not.toHaveBeenCalled()
  })

  it('R13 Codex r1 #4: el cierre en $0 sobre una cuenta ya pagada no se recuerda (su reenvío se rechaza solo)', async () => {
    seedOrder(pagada)

    await expect(payCashOrder('venue-1', 'order-1', { amount: 0, tip: 0, staffId: 'staff-1', idempotencyKey: 'k-0' })).rejects.toThrow(
      'Order is already paid',
    )
    expect(prismaMock.cobroRechazado.createMany).not.toHaveBeenCalled()
  })

  it('R15 Codex r2 #4: una llave de 64 CARACTERES con letras de dos unidades UTF-16 se guarda (VARCHAR cuenta caracteres)', async () => {
    seedOrder(pagada)
    const llave = '😀'.repeat(33) // 33 caracteres, 66 unidades UTF-16

    await payCashOrder('venue-1', 'order-1', { amount: 9000, tip: 0, staffId: 'staff-1', idempotencyKey: llave }).catch(() => null)

    expect(filaGuardada().data[0].idempotencyKey).toBe(llave)
  })

  // 🔴 Founder 1-dic «B: arréglalo» (hz:3642d917:D6 × hz:52819893:D6): sólo se recuerda el cobro NUEVO (efectivo de cajón en vivo).
  // Una transferencia o una tarjeta ajena rechazada en vivo NO se recuerda: si después llega como dinero ya capturado («Sí, se
  // cobró», la cola), entra por S1 con su aviso de sobrepago. Recordarla dejaba dinero del banco fuera de Avoqado para siempre.
  it('R16 hz:3642d917:D6 una transferencia registrada EN VIVO sobre la cuenta pagada: el mismo 400, y NO se recuerda', async () => {
    seedOrder(pagada)

    const error = await payCashOrder('venue-1', 'order-1', {
      amount: 9000,
      tip: 0,
      method: 'BANK_TRANSFER',
      externalSource: 'Transferencia',
      staffId: 'staff-1',
      idempotencyKey: 'k-t',
    }).catch(e => e)

    expect(error).toMatchObject({ statusCode: 400, message: 'Order is already paid' })
    expect(prismaMock.cobroRechazado.createMany).not.toHaveBeenCalled()
    expect(prismaMock.payment.create).not.toHaveBeenCalled()
  })

  it('R10 control S1: la cola con una llave que NUNCA fue rechazada se registra sobre la cuenta pagada, como hoy', async () => {
    seedOrder(pagada)
    prismaMock.payment.findMany.mockResolvedValue([{ amount: new Decimal(90), tipAmount: new Decimal(0), type: 'REGULAR' }])
    jest.spyOn(logger, 'error').mockImplementation(() => logger)

    await payCashOrder('venue-1', 'order-1', { amount: 9000, tip: 0, staffId: 'staff-1', idempotencyKey: 'k-cola', isOfflineReplay: true })

    expect(prismaMock.payment.create).toHaveBeenCalledTimes(1)
    expect(prismaMock.cobroRechazado.createMany).not.toHaveBeenCalled()
  })
})
