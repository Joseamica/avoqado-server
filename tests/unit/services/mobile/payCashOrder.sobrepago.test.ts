// FT-GRAVES S-EF: payCashOrder encola la comisión del cobro en su transacción, igual que la terminal. No es objeto de esta
// suite (su prueba es tests/integration/commission/efectivoPosMovil.integration.test.ts).
jest.mock('@/services/tpv/paymentEffects.service', () => ({
  ...jest.requireActual('@/services/tpv/paymentEffects.service'),
  enqueuePaymentCommissionInTx: jest.fn().mockResolvedValue(undefined),
}))
jest.mock('@/services/venueSalesGuard', () => ({
  __esModule: true,
  assertVenueSalesEnabled: jest.fn(),
}))

jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { getBroadcastingService: jest.fn(() => null) },
}))

jest.mock('@/services/dashboard/receipt.dashboard.service', () => ({
  generateAndStoreReceipt: jest.fn().mockResolvedValue({ id: 'receipt-1' }),
}))

jest.mock('@/services/tpv/payment.tpv.service', () => ({
  mapDigitalReceiptResponse: jest.fn(() => null),
  resolveAutofacturaAvailable: jest.fn().mockResolvedValue(false),
}))

jest.mock('@/services/inventory/inventoryPosting.service', () => ({
  createSalePostingInTx: jest.fn().mockResolvedValue(null),
  applySalePosting: jest.fn().mockResolvedValue(null),
}))

jest.mock('@/services/dashboard/autoReorder.service', () => ({
  runAutoReorderForVenue: jest.fn().mockResolvedValue(undefined),
}))

jest.mock('@/services/referrals/referralQualification.service', () => ({
  onOrderPaid: jest.fn().mockResolvedValue(undefined),
}))

jest.mock('@/services/shared/loyaltyOnPaidOrder', () => ({
  awardLoyaltyForPaidOrder: jest.fn().mockResolvedValue(undefined),
}))

import { Decimal } from '@prisma/client/runtime/library'

import logger from '@/config/logger'
import { payCashOrder } from '@/services/mobile/order.mobile.service'
import { computeOrderBalance } from '@/services/shared/orderBalance'
import { prismaMock } from '../../../__helpers__/setup'

/**
 * 🔴 Un cobro en efectivo MAYOR al saldo no es una venta mayor: es cambio.
 *
 * Medido el 2026-09-01 (/full-testing): `POST …/orders/:id/pay` con `amount: 3000`
 * sobre una cuenta de $25 registraba un `Payment` de $30.00 —y con
 * `999999999999`, uno de $9,999,999,999.99— e inflaba ventas y `VenueTransaction`.
 * La app manda siempre el total exacto y calcula el cambio en el aparato, así que
 * el hoyo sólo se abre por API cruda con sesión válida. El pago manual del
 * dashboard ya rechaza el exceso (400).
 *
 * Contrato: el servidor se comporta como una caja de verdad. Lo que se registra
 * como pago es como máximo lo que la cuenta DEBE (sin propina); lo que sobra
 * regresa en la respuesta como `changeCents`. La propina va aparte y no se toca.
 */
function seedOrder(overrides: Record<string, unknown> = {}) {
  prismaMock.$transaction.mockImplementation(async (cb: any) => cb(prismaMock))
  prismaMock.order.findUnique.mockResolvedValue({
    id: 'order-1',
    orderNumber: 'ORD-1',
    paymentStatus: 'PENDING',
    subtotal: new Decimal(90),
    discountAmount: new Decimal(0),
    serviceChargeAmount: new Decimal(0),
    total: new Decimal(90),
    remainingBalance: new Decimal(90),
    version: 1,
    venueId: 'venue-1',
    areaTicketCheckoutSession: null,
    customerId: 'cust-1',
    customer: { id: 'cust-1', firstName: 'Ana', lastName: 'Ruiz' },
    // Tarea 6a: la columna es `NOT NULL DEFAULT AVOQADO`; un doble sin ella se leería como cuenta externa.
    originSystem: 'AVOQADO',
    ...overrides,
  })
  // Codex r14 #2: `clearAllMocks` conserva las respuestas; sin esto, el pago ajeno de «la llave de otra orden» haría
  // responder 409 a la consulta rápida de los casos con llave de abajo.
  prismaMock.payment.findUnique.mockReset()
  prismaMock.payment.findUnique.mockResolvedValue(null)
  prismaMock.payment.findMany.mockResolvedValue([])
  prismaMock.orderItem.findMany.mockResolvedValue([])
  prismaMock.staff.findUnique.mockResolvedValue({ id: 'staff-1' })
  prismaMock.staffVenue.findFirst.mockResolvedValue({ id: 'sv-1', staffId: 'staff-1', venueId: 'venue-1', active: true })
  prismaMock.shift.findFirst.mockResolvedValue(null)
  prismaMock.payment.create.mockResolvedValue({ id: 'payment-1', receipts: [] })
  prismaMock.venueTransaction.create.mockResolvedValue({ id: 'vtx-1' })
  prismaMock.paymentAllocation.create.mockResolvedValue({ id: 'alloc-1' })
  prismaMock.order.updateMany.mockResolvedValue({ count: 1 })
}

function pagoRegistrado() {
  return (prismaMock.payment.create as jest.Mock).mock.calls[0][0].data
}

describe('payCashOrder — un cobro mayor al saldo registra el saldo y devuelve cambio', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('P1 un cobro mayor al saldo registra SÓLO el saldo y devuelve el resto como cambio', async () => {
    seedOrder() // debe $90

    const result = await payCashOrder('venue-1', 'order-1', { amount: 15000, tip: 0, staffId: 'staff-1' })

    expect(pagoRegistrado().amount).toBe(90)
    expect(result.amount).toBe(9000)
    expect(result.changeCents).toBe(6000)
    expect(result.orderPaymentStatus).toBe('PAID')
    expect(result.totalPaidCents).toBe(9000)
  })

  it('un cobro exacto o parcial no tiene cambio', async () => {
    seedOrder()

    const parcial = await payCashOrder('venue-1', 'order-1', { amount: 4000, tip: 0, staffId: 'staff-1' })

    expect(pagoRegistrado().amount).toBe(40)
    expect(parcial.amount).toBe(4000)
    expect(parcial.changeCents).toBe(0)
    expect(parcial.orderPaymentStatus).toBe('PARTIAL')
  })

  it('un pago externo mayor al saldo registra todo lo realmente capturado y nunca lo llama cambio', async () => {
    seedOrder()

    const result = await payCashOrder('venue-1', 'order-1', {
      amount: 15000,
      tip: 0,
      method: 'CREDIT_CARD',
      externalSource: 'Terminal externa',
      staffId: 'staff-1',
    })

    expect(pagoRegistrado()).toMatchObject({
      amount: 150,
      method: 'CREDIT_CARD',
      fundsFlow: 'EXTERNAL_RECORDED',
    })
    expect(result.amount).toBe(15000)
    expect(result.changeCents).toBe(0)
    expect(result.totalPaidCents).toBe(15000)
  })

  it('la propina va aparte: no se recorta ni cuenta como cambio', async () => {
    seedOrder()

    const result = await payCashOrder('venue-1', 'order-1', { amount: 15000, tip: 500, staffId: 'staff-1' })

    expect(pagoRegistrado().amount).toBe(90)
    expect(pagoRegistrado().tipAmount).toBe(5)
    expect(result.tipAmount).toBe(500)
    expect(result.changeCents).toBe(6000)
  })

  it('con abonos previos, el saldo es lo que FALTA, no el total de la cuenta', async () => {
    seedOrder()
    prismaMock.payment.findMany.mockResolvedValue([{ amount: new Decimal(50), tipAmount: new Decimal(0), type: 'REGULAR' }])

    const result = await payCashOrder('venue-1', 'order-1', { amount: 9000, tip: 0, staffId: 'staff-1' })

    expect(pagoRegistrado().amount).toBe(40)
    expect(result.amount).toBe(4000)
    expect(result.changeCents).toBe(5000)
    expect(result.orderPaymentStatus).toBe('PAID')
  })

  it('con devoluciones previas, lo DEVUELTO se puede volver a cobrar: el saldo no revive, el dinero sí se registra', async () => {
    // Diseño existente (payCashOrder.refund.test.ts): una devolución no reabre el
    // saldo, pero un cobro nuevo sobre esa cuenta se registra —el dinero es real—
    // y queda marcado para revisión. El recorte no puede dejarlo en cero.
    seedOrder({ subtotal: new Decimal(200), total: new Decimal(200), remainingBalance: new Decimal(0), paymentStatus: 'PARTIAL' })
    prismaMock.payment.findMany.mockResolvedValue([
      { amount: new Decimal(200), tipAmount: new Decimal(0), type: 'REGULAR' },
      { amount: new Decimal(-200), tipAmount: new Decimal(0), type: 'REFUND' },
    ])

    const result = await payCashOrder('venue-1', 'order-1', { amount: 20000, tip: 0, staffId: 'staff-1' })

    expect(pagoRegistrado().amount).toBe(200)
    expect(result.amount).toBe(20000)
    expect(result.changeCents).toBe(0)
  })

  it('con devoluciones previas, el tope es lo devuelto: más que eso también es cambio', async () => {
    seedOrder({ subtotal: new Decimal(200), total: new Decimal(200), remainingBalance: new Decimal(0), paymentStatus: 'PARTIAL' })
    prismaMock.payment.findMany.mockResolvedValue([
      { amount: new Decimal(200), tipAmount: new Decimal(0), type: 'REGULAR' },
      { amount: new Decimal(-200), tipAmount: new Decimal(0), type: 'REFUND' },
    ])

    const result = await payCashOrder('venue-1', 'order-1', { amount: 30000, tip: 0, staffId: 'staff-1' })

    expect(pagoRegistrado().amount).toBe(200)
    expect(result.changeCents).toBe(10000)
  })

  it('un reintento idempotente devuelve el MISMO cambio: lo pedido menos lo que quedó registrado', async () => {
    // El outbox offline reintenta con la misma llave y el mismo `amount`; el
    // cajero tiene que ver el mismo cambio que la primera vez, y ningún pago nuevo.
    seedOrder()
    prismaMock.payment.findUnique.mockResolvedValue({
      id: 'payment-previo',
      orderId: 'order-1',
      amount: new Decimal(90),
      tipAmount: new Decimal(0),
      method: 'CASH',
      status: 'COMPLETED',
      receipts: [],
    })

    const result = await payCashOrder('venue-1', 'order-1', { amount: 15000, tip: 0, staffId: 'staff-1', idempotencyKey: 'k-1' })

    expect(result.paymentId).toBe('payment-previo')
    expect(result.amount).toBe(9000)
    expect(result.changeCents).toBe(6000)
    expect(prismaMock.payment.create).not.toHaveBeenCalled()
  })

  it('rechaza una idempotencyKey que ya pertenece a otra orden', async () => {
    seedOrder()
    prismaMock.payment.findUnique.mockResolvedValue({
      id: 'payment-de-otra-orden',
      orderId: 'order-2',
      amount: new Decimal(90),
      tipAmount: new Decimal(0),
      method: 'CASH',
      status: 'COMPLETED',
      receipts: [],
    })

    await expect(
      payCashOrder('venue-1', 'order-1', { amount: 9000, tip: 0, staffId: 'staff-1', idempotencyKey: 'k-reusada' }),
    ).rejects.toThrow(/idempotencyKey.*otra orden/i)
    expect(prismaMock.payment.create).not.toHaveBeenCalled()
  })

  it('el recorte deja rastro en el log: la app nunca manda de más, así que es un cliente raro', async () => {
    seedOrder()
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => logger)

    await payCashOrder('venue-1', 'order-1', { amount: 15000, tip: 0, staffId: 'staff-1' })

    expect(warn).toHaveBeenCalledWith(expect.stringContaining('cambio'), expect.objectContaining({ orderId: 'order-1', cambioCents: 6000 }))
  })
})

/**
 * D5 (mesas40, 14-oct): el efectivo RECIBIDO no tiene tope en el server, y NO se le pone uno que recorte ni rechace:
 * - recortar el cambio altera el pago registrado (aplicado = recibido − cambio);
 * - un 400 en línea perdería lo que `/pay` registra YA OCURRIDO (tarjeta de una terminal ajena, transferencia).
 * El tope va en el teclado del aparato ANTES de confirmar. El server conserva los importes exactos y sólo deja
 * `🚨 [Sobrepago]` en el log cuando lo recibido pasa de `MAX_TERMINAL_PAYMENT_CENTS` ($1,000,000.00).
 */
describe('D5: efectivo recibido gigante — importes exactos, un solo pago y 🚨 [Sobrepago] en el log', () => {
  beforeEach(() => jest.clearAllMocks())
  // El importe medido el 1-sep por API cruda: $9,999,999,999.99 «recibidos» sobre una cuenta de $90.
  const GIGANTE = 999_999_999_999
  const gritosDeSobrepago = (spy: jest.SpyInstance) => spy.mock.calls.filter(c => String(c[0]).includes('🚨 [Sobrepago]'))

  it('🔴 primer envío y repetición dan el MISMO pago y el MISMO cambio; un solo Payment; recibido = aplicado + cambio; grita en el log', async () => {
    seedOrder() // debe $90
    const error = jest.spyOn(logger, 'error').mockImplementation(() => logger)
    const pedido = { amount: GIGANTE, tip: 0, staffId: 'staff-1', idempotencyKey: 'k-gigante' }

    const primero = await payCashOrder('venue-1', 'order-1', pedido)
    // La repetición (la cola o el reintento del POS) encuentra el pago que dejó el primer envío.
    prismaMock.payment.findUnique.mockResolvedValue({
      id: 'payment-1',
      orderId: 'order-1',
      amount: new Decimal(pagoRegistrado().amount),
      tipAmount: new Decimal(0),
      method: 'CASH',
      status: 'COMPLETED',
      receipts: [],
    })
    const repeticion = await payCashOrder('venue-1', 'order-1', pedido)

    expect(prismaMock.payment.create).toHaveBeenCalledTimes(1)
    expect(pagoRegistrado().amount).toBe(90)
    expect([primero.paymentId, primero.amount, primero.changeCents]).toEqual(['payment-1', 9000, GIGANTE - 9000])
    expect([repeticion.paymentId, repeticion.amount, repeticion.changeCents]).toEqual([
      primero.paymentId,
      primero.amount,
      primero.changeCents,
    ])
    expect(primero.amount + primero.changeCents).toBe(GIGANTE)
    expect(gritosDeSobrepago(error)).toHaveLength(2)
    expect(gritosDeSobrepago(error)[0][1]).toMatchObject({ venueId: 'venue-1', orderId: 'order-1', amountCents: GIGANTE })
  })

  it.each(['CREDIT_CARD', 'BANK_TRANSFER'] as const)(
    '%s registrado a mano por un importe gigante: se conserva COMPLETO (ya ocurrió), sin cambio ni rechazo, y grita en el log',
    async method => {
      seedOrder()
      const error = jest.spyOn(logger, 'error').mockImplementation(() => logger)

      const r = await payCashOrder('venue-1', 'order-1', {
        amount: GIGANTE,
        tip: 0,
        method,
        externalSource: 'Terminal BBVA',
        staffId: 'staff-1',
        idempotencyKey: `k-${method}`,
      })

      expect(pagoRegistrado()).toMatchObject({ amount: GIGANTE / 100, method, fundsFlow: 'EXTERNAL_RECORDED' })
      expect([r.amount, r.changeCents]).toEqual([GIGANTE, 0])
      expect(gritosDeSobrepago(error)).toHaveLength(1)
    },
  )

  it('control: justo en el tope ($1,000,000.00) no grita; el exceso sobre el saldo sigue siendo cambio como hoy', async () => {
    seedOrder()
    const error = jest.spyOn(logger, 'error').mockImplementation(() => logger)

    const r = await payCashOrder('venue-1', 'order-1', { amount: 100_000_000, tip: 0, staffId: 'staff-1' })

    expect([pagoRegistrado().amount, r.amount, r.changeCents]).toEqual([90, 9000, 100_000_000 - 9000])
    expect(gritosDeSobrepago(error)).toHaveLength(0)
  })
})

describe('Founder 3-oct + Codex r10 #2: sobre una cancelada, el efectivo en vivo se rechaza y lo ya capturado la reabre', () => {
  beforeEach(() => jest.clearAllMocks())
  const bitacoras = (accion: string) =>
    (prismaMock.activityLog.create as jest.Mock).mock.calls.map(c => c[0].data).filter(d => d.action === accion)
  /** Cancelada de Avoqado, $116 por cobrar con IVA incluido (para que el importe no dependa de P12). */
  const cancelada = {
    status: 'CANCELLED',
    subtotal: new Decimal(116),
    total: new Decimal(116),
    remainingBalance: new Decimal(116),
    contratoDePrecio: 'IVA_INCLUIDO',
    taxAmount: new Decimal(0),
  }

  it('🔴 founder 3-oct: EFECTIVO en vivo sobre una cancelada ⇒ 400 con el texto del founder; no se escribe nada (hoy: la registra y la cierra)', async () => {
    seedOrder(cancelada)
    await expect(payCashOrder('venue-1', 'order-1', { amount: 11600, tip: 0, staffId: 'staff-1' })).rejects.toMatchObject({
      statusCode: 400,
      code: 'ORDER_CANCELLED_NO_NEW_CHARGE',
      message: 'Esta cuenta está cancelada, abre una nueva.',
    })
    expect([
      prismaMock.payment.create.mock.calls.length,
      prismaMock.order.update.mock.calls.length,
      prismaMock.order.updateMany.mock.calls.length,
    ]).toEqual([0, 0, 0])
  })

  it('🔴 la COLA sobre una cancelada de Avoqado registra lo que debía y la reabre, con una bitácora (hoy: la cierra COMPLETED sin rastro)', async () => {
    seedOrder(cancelada)
    await payCashOrder('venue-1', 'order-1', { amount: 11600, tip: 0, staffId: 'staff-1', idempotencyKey: 'cola-1', isOfflineReplay: true })
    expect(pagoRegistrado().amount).toBe(116)
    expect(prismaMock.order.update).toHaveBeenCalledWith(expect.objectContaining({ data: { status: 'PENDING' } }))
    expect(bitacoras('ORDER_REOPENED_BY_CAPTURED_PAYMENT')[0].data).toMatchObject({
      estadoAnterior: 'CANCELLED',
      canal: 'payCashOrder:cola',
      idempotencyKey: 'cola-1',
    })
  })

  it.each(['CREDIT_CARD', 'BANK_TRANSFER'] as const)(
    '🔴 r10 #2: %s de una terminal ajena o una transferencia registradas EN VIVO sobre una cancelada se conservan y la reabren (la v10: 400 y sin registro de un dinero ya cobrado)',
    async method => {
      seedOrder(cancelada)
      const r = await payCashOrder('venue-1', 'order-1', {
        amount: 11600,
        tip: 0,
        method,
        externalSource: 'Terminal BBVA',
        staffId: 'staff-1',
        idempotencyKey: `vivo-${method}`,
      })
      expect([pagoRegistrado().amount, pagoRegistrado().fundsFlow, r.changeCents]).toEqual([116, 'EXTERNAL_RECORDED', 0])
      expect(bitacoras('ORDER_REOPENED_BY_CAPTURED_PAYMENT')[0].data).toMatchObject({
        estadoAnterior: 'CANCELLED',
        canal: 'payCashOrder:registro',
      })
    },
  )

  it('🔴 Codex r12 #5 (contra la v12; lo de hoy): $50 de la COLA sobre una cuenta de la PLATAFORMA ya cancelada no cubren lo que debía: sigue CANCELADA, sin reapertura ni bitácora (la v12 la reabría)', async () => {
    seedOrder({ ...cancelada, originSystem: 'DELIVERY_PLATFORM' })
    await payCashOrder('venue-1', 'order-1', {
      amount: 5000,
      tip: 0,
      staffId: 'staff-1',
      idempotencyKey: 'cola-uber-50',
      isOfflineReplay: true,
    })
    expect((prismaMock.order.update as jest.Mock).mock.calls.some(c => c[0].data?.status === 'PENDING')).toBe(false)
    expect(bitacoras('ORDER_REOPENED_BY_CAPTURED_PAYMENT')).toHaveLength(0)
    expect((prismaMock.order.updateMany as jest.Mock).mock.calls[0][0].data.status).toBeUndefined() // como hoy: no la cierra
  })
  it('control — r13 #1: si la COLA salda esa cuenta de la plataforma, termina COMPLETED como hoy, ahora con su bitácora', async () => {
    seedOrder({ ...cancelada, originSystem: 'DELIVERY_PLATFORM' })
    await payCashOrder('venue-1', 'order-1', {
      amount: 11600,
      tip: 0,
      staffId: 'staff-1',
      idempotencyKey: 'cola-uber',
      isOfflineReplay: true,
    })
    expect(bitacoras('ORDER_REOPENED_BY_CAPTURED_PAYMENT')).toHaveLength(1)
    expect((prismaMock.order.updateMany as jest.Mock).mock.calls[0][0].data.status).toBe('COMPLETED')
  })

  /** Codex r13 #1: importada de SoftRestaurant, $100 + $16 aparte, que SoftRestaurant canceló. */
  const importada = {
    status: 'CANCELLED',
    originSystem: 'POS_SOFTRESTAURANT',
    contratoDePrecio: 'DESCONOCIDO',
    subtotal: new Decimal(100),
    taxAmount: new Decimal(16),
    total: new Decimal(116),
    remainingBalance: new Decimal(116),
    paymentStatus: 'PENDING',
  }
  /** El estado que queda PERSISTIDO: el de la CAS si la cierra; si no, la última escritura que lo nombra; si no, el leído. */
  const estadoFinal = (cas: any) =>
    cas.status ??
    [...(prismaMock.order.update as jest.Mock).mock.calls].reverse().find(c => c[0].data?.status)?.[0].data.status ??
    importada.status
  it.each([
    [10000, 'PENDING', 'PARTIAL', 116, 16, 1],
    [11599, 'COMPLETED', 'PAID', 116, 0.01, 1],
    [11600, 'COMPLETED', 'PAID', 116, 0, 1],
    [5000, 'CANCELLED', 'PARTIAL', 100, 50, 0], // control (lo de hoy): no cubre ni lo que debía como cancelada
  ] as const)(
    '🔴 Codex r13 #1: la COLA cobra %s centavos de una IMPORTADA que SoftRestaurant canceló ⇒ se calcula con el estado FINAL (%s/%s, total %s, saldo %s guardado = reconstruido; la v13, con los tres importes: $100 registrados —recortaba $115.99 y $116 con un «cambio» que nadie entregó—, COMPLETED y PAGADA con total $100 y $16 reconstruidos)',
    async (centavos, estado, pago, total, saldo, reaperturas) => {
      seedOrder(importada)
      await payCashOrder('venue-1', 'order-1', {
        amount: centavos,
        tip: 0,
        staffId: 'staff-1',
        idempotencyKey: `imp-${centavos}`,
        isOfflineReplay: true,
      })
      const cas = (prismaMock.order.updateMany as jest.Mock).mock.calls[0][0].data
      const final = estadoFinal(cas)
      // Codex r14 #3: se reconstruye con lo que DE VERDAD se registró, no con lo solicitado (la cola puede recortar al saldo, :2590).
      const registrado = pagoRegistrado().amount
      const reconstruido = Number(
        computeOrderBalance({ ...importada, status: final } as any, [{ amount: registrado, tipAmount: 0 }]).remainingBalance,
      )
      expect([final, cas.paymentStatus, Number(cas.total), Number(cas.remainingBalance), reconstruido]).toEqual([
        estado,
        pago,
        total,
        saldo,
        saldo,
      ])
      expect([registrado, bitacoras('ORDER_REOPENED_BY_CAPTURED_PAYMENT').length]).toEqual([centavos / 100, reaperturas])
    },
  )

  it('🔴 Codex r13 #2: carrera idempotente — las dos consultas rápidas no ven nada, gana la primera ($40), SoftRestaurant cancela la cuenta y la segunda sigue con la MISMA llave ⇒ el mismo pago, respuesta exitosa, ningún segundo Payment (la v13: 400)', async () => {
    seedOrder({ ...importada, paymentStatus: 'PARTIAL' })
    const ganador = {
      id: 'pay-ganador',
      orderId: 'order-1',
      amount: new Decimal(40),
      tipAmount: new Decimal(0),
      method: 'CASH',
      status: 'COMPLETED',
      receipts: [],
    }
    // Codex r14 #2: las tres consultas, explícitas —la rápida (:2372), antes del commit del ganador ⇒ ausente; bajo el candado ⇒ el
    // ganador; la recuperación de la carrera (:2808) ⇒ el ganador—.
    prismaMock.payment.findUnique.mockReset()
    prismaMock.payment.findUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(ganador as any)
      .mockResolvedValueOnce(ganador as any)
    // El índice único `[venueId, idempotencyKey]`: si alguien intentara crear otro, la base lo rechazaría (así sale hoy, por el P2002).
    prismaMock.payment.create.mockRejectedValue(
      Object.assign(new Error('Unique constraint'), { code: 'P2002', meta: { target: ['venueId', 'idempotencyKey'] } }),
    )
    const r = await payCashOrder('venue-1', 'order-1', { amount: 4000, tip: 0, staffId: 'staff-1', idempotencyKey: 'k-carrera' })
    expect([r.paymentId, r.status, r.amount]).toEqual(['pay-ganador', 'COMPLETED', 4000])
    expect(prismaMock.payment.create).not.toHaveBeenCalled() // v14: sale ANTES de intentar crear (hoy llega a crear y el índice lo rechaza)
    expect(bitacoras('ORDER_REOPENED_BY_CAPTURED_PAYMENT')).toHaveLength(0)
  })
  it('control — r13 #2: sin pago con esa llave, el efectivo en vivo sobre la cancelada sigue respondiendo 400', async () => {
    seedOrder(importada) // `payment.findUnique` ⇒ null en las dos consultas (Codex r14 #2)
    await expect(
      payCashOrder('venue-1', 'order-1', { amount: 4000, tip: 0, staffId: 'staff-1', idempotencyKey: 'k-nueva' }),
    ).rejects.toMatchObject({ code: 'ORDER_CANCELLED_NO_NEW_CHARGE' })
    expect(prismaMock.payment.create).not.toHaveBeenCalled()
  })
  it('🔴 regla (iii) de la revisión de 6a-1: si el pago que se vio bajo el candado ya no se puede releer, la carrera responde 409 (reintentar), nunca un 500', async () => {
    seedOrder({ ...importada, paymentStatus: 'PARTIAL' })
    prismaMock.payment.findUnique.mockReset()
    prismaMock.payment.findUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: 'pay-ganador', orderId: 'order-1', status: 'COMPLETED', type: 'REGULAR' } as any)
      .mockResolvedValueOnce(null)
    await expect(
      payCashOrder('venue-1', 'order-1', { amount: 4000, tip: 0, staffId: 'staff-1', idempotencyKey: 'k-perdido' }),
    ).rejects.toMatchObject({
      statusCode: 409,
      code: 'ORDER_PAYMENT_CONFLICT',
    })
    expect(prismaMock.payment.create).not.toHaveBeenCalled()
  })

  it('control (lo de hoy): EFECTIVO en vivo sobre una cuenta pagada sigue respondiendo «Order is already paid» y no escribe nada', async () => {
    seedOrder({ status: 'COMPLETED', paymentStatus: 'PAID' })
    await expect(payCashOrder('venue-1', 'order-1', { amount: 9000, tip: 0, staffId: 'staff-1' })).rejects.toThrow('Order is already paid')
    expect(prismaMock.payment.create).not.toHaveBeenCalled()
  })

  // Revisión de 6a-2, I-1: lo que excluye a los vales de la reapertura es la SESIÓN de vales v7 (`lockedAreaCheckout`), no
  // `areaTicketCode` — ese campo sólo lo escriben los vales v6, que no tienen sesión; las órdenes v7 no lo llevan.
  /** Cancelada de Avoqado de $100 + $16 aparte. */
  const ivaAparteCancelada = {
    status: 'CANCELLED',
    contratoDePrecio: 'IVA_APARTE',
    subtotal: new Decimal(100),
    taxAmount: new Decimal(16),
    total: new Decimal(116),
    remainingBalance: new Decimal(116),
  }
  it('🔴 I-1: un vale v6 (con `areaTicketCode`, SIN sesión) cancelado que recibe $116 de la COLA se reabre y se cobra vivo con su IVA, con bitácora (con `!areaTicketCode`: $100 registrados, $16 de «cambio», CANCELADA y PARCIAL — y la terminal sí la reabría)', async () => {
    seedOrder({ ...ivaAparteCancelada, areaTicketCode: 'A-7' })
    await payCashOrder('venue-1', 'order-1', {
      amount: 11600,
      tip: 0,
      staffId: 'staff-1',
      idempotencyKey: 'cola-v6',
      isOfflineReplay: true,
    })
    const cas = (prismaMock.order.updateMany as jest.Mock).mock.calls[0][0].data
    expect(prismaMock.order.update).toHaveBeenCalledWith(expect.objectContaining({ data: { status: 'PENDING' } }))
    expect([pagoRegistrado().amount, cas.status, cas.paymentStatus, Number(cas.total), Number(cas.remainingBalance)]).toEqual([
      116,
      'COMPLETED',
      'PAID',
      116,
      0,
    ])
    expect(bitacoras('ORDER_REOPENED_BY_CAPTURED_PAYMENT')).toHaveLength(1)
  })
  // 🔴 R6-1 (efectivo sin red, Codex r5 #1) REEMPLAZA a la prueba de I-1 que fijaba aquí el 409 `CHECKOUT_ORDER_NOT_PAYABLE`: con la
  // venta de vales cancelada por la ruta GENERAL (la sesión seguía MATERIALIZED) ese 409 revertía todo y el dinero de la cola se
  // perdía. Ahora queda como cuando se cancela por la ruta de vales (R12-1): sesión CANCELLED y vales liberados, sin intento de vales,
  // y el dinero se registra a nivel venta (la cuenta cancelada se reabre, con su bitácora). Lo que I-1 protegía sigue: no hay
  // finalización de vales que corra sobre una venta reabierta.
  it('🔴 R6-1: una orden de una sesión de vales v7 cancelada por la ruta GENERAL que recibe dinero de la COLA ⇒ la sesión se cancela como por la ruta de vales y el dinero se registra a nivel venta, reabierta y con bitácora (antes: 409 `CHECKOUT_ORDER_NOT_PAYABLE` y todo se revertía)', async () => {
    seedOrder({ ...ivaAparteCancelada, areaTicketCheckoutSession: { id: 'ses-1' } })
    // La sesión v7 de verdad, MATERIALIZED (la ruta general no la toca); la orden, bajo el candado de la jerarquía, CANCELLED.
    // R8: la jerarquía se toma dos veces en la misma transacción (antes del punto de la llave y en las guardas de la sesión; reentrante).
    const sesion = { id: 'ses-1', status: 'MATERIALIZED', activePaymentAttemptId: null, tickets: [], paymentAttempts: [] }
    prismaMock.areaTicketCheckoutSession.findFirst
      .mockResolvedValueOnce({ id: 'ses-1' })
      .mockResolvedValueOnce(sesion)
      .mockResolvedValueOnce({ id: 'ses-1' })
      .mockResolvedValueOnce(sesion)
    prismaMock.order.findFirst.mockResolvedValueOnce({ status: 'CANCELLED' })
    prismaMock.areaTicket.updateMany.mockResolvedValueOnce({ count: 1 })
    prismaMock.areaTicketCheckoutSession.update.mockResolvedValueOnce({})
    prismaMock.moneyAnomaly.createMany.mockResolvedValueOnce({ count: 1 })

    await payCashOrder('venue-1', 'order-1', {
      amount: 11600,
      tip: 0,
      staffId: 'staff-1',
      idempotencyKey: 'cola-v7',
      isOfflineReplay: true,
    })

    expect(prismaMock.areaTicketPaymentAttempt.create).not.toHaveBeenCalled()
    expect(prismaMock.areaTicket.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ checkoutSessionId: 'ses-1', status: 'CLAIMED' }) }),
    )
    expect(prismaMock.areaTicketCheckoutSession.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'ses-1' },
        data: expect.objectContaining({ status: 'CANCELLED', activePaymentAttemptId: null }),
      }),
    )
    expect(bitacoras('AREA_TICKET_CHECKOUT_CANCELLED')).toEqual([
      expect.objectContaining({ entityId: 'ses-1', data: expect.objectContaining({ motivo: 'ORDEN_CANCELADA_POR_LA_RUTA_GENERAL' }) }),
    ])
    expect(prismaMock.order.update).toHaveBeenCalledWith(expect.objectContaining({ data: { status: 'PENDING' } }))
    expect(pagoRegistrado().amount).toBe(116)
    expect(bitacoras('ORDER_REOPENED_BY_CAPTURED_PAYMENT')).toHaveLength(1)
    // hz:310453f8:D2: los vales liberados pudieron cobrarse en otra venta ⇒ además queda un caso de dinero.
    expect(prismaMock.moneyAnomaly.createMany.mock.calls.flatMap(([a]: any) => a.data)).toEqual([
      expect.objectContaining({
        category: 'CARD_APPROVED_LATE',
        stripeEventId: 'vales-soltados:order-1:cola-v7',
        amount: new Decimal(116),
      }),
    ])
  })
})

/**
 * 🔴 hz:52819893:D3 (MESAS → PAGAR, pago mixto). La caja A leyó que faltaban $90 y cobra esos $90 en efectivo; en ese mismo segundo
 * otra caja abonó $50. Hoy el servidor recorta el efectivo de A a los $40 que faltan y el cambio real crece en $50: si A recibe la
 * respuesta lo ve, pero si la respuesta se pierde el cajero entrega el cambio que calculó y al cliente le faltan $50. Con lo que la caja
 * leyó (`expectedRemainingCents`, el mismo dato que la tarjeta del pago mixto ya manda) el servidor ya no recorta: rechaza y la caja
 * relee. Sólo el efectivo de cajón EN VIVO; lo ya capturado nunca se rechaza (S1/S2, D5·B2b). Sin el dato, como hoy.
 */
describe('D3: Mesas — el efectivo cuyo saldo bajó desde que la caja lo leyó se rechaza en vez de recortarse', () => {
  beforeEach(() => jest.clearAllMocks())
  const otraCajaAbono50 = () =>
    prismaMock.payment.findMany.mockResolvedValue([{ amount: new Decimal(50), tipAmount: new Decimal(0), type: 'REGULAR' }])
  const gritosDeSobrepago = (spy: jest.SpyInstance) => spy.mock.calls.filter(c => String(c[0]).includes('🚨 [Sobrepago]'))

  it('D3-1 🔴 en vivo con lo que leyó la caja: 409 ORDER_BALANCE_CHANGED, nada se escribe y dice cuánto falta', async () => {
    seedOrder() // debe $90
    otraCajaAbono50() // ahora faltan $40

    const error = await payCashOrder('venue-1', 'order-1', {
      amount: 9000,
      tip: 0,
      staffId: 'staff-1',
      idempotencyKey: 'k-d3',
      expectedRemainingCents: 9000,
    }).catch(e => e)

    expect(error).toMatchObject({
      statusCode: 409,
      code: 'ORDER_BALANCE_CHANGED',
      details: { remainingCents: 4000, expectedRemainingCents: 9000 },
    })
    expect(error.message).toMatch(/ahora falta \$40\.00/)
    expect(error.message).toMatch(/No se registró este efectivo/)
    expect(prismaMock.payment.create).not.toHaveBeenCalled()
    expect(prismaMock.order.updateMany).not.toHaveBeenCalled()
  })

  it('D3-2 sin el dato (apps publicadas, Mostrador): recorta al saldo y devuelve el cambio como hoy', async () => {
    seedOrder()
    otraCajaAbono50()

    const r = await payCashOrder('venue-1', 'order-1', { amount: 9000, tip: 0, staffId: 'staff-1', idempotencyKey: 'k-vieja' })

    expect(pagoRegistrado().amount).toBe(40)
    expect([r.amount, r.changeCents, r.orderPaymentStatus]).toEqual([4000, 5000, 'PAID'])
  })

  it('D3-3 el abono todavía cabe en lo que falta: se registra completo, sin rechazo ni cambio', async () => {
    seedOrder()
    otraCajaAbono50()

    const r = await payCashOrder('venue-1', 'order-1', {
      amount: 3000,
      tip: 0,
      staffId: 'staff-1',
      idempotencyKey: 'k-cabe',
      expectedRemainingCents: 9000,
    })

    expect(pagoRegistrado().amount).toBe(30)
    expect([r.amount, r.changeCents, r.orderPaymentStatus]).toEqual([3000, 0, 'PARTIAL'])
  })

  it.each([
    ['el saldo no cambió', 9000],
    ['el saldo SUBIÓ (otra caja agregó productos)', 6000],
  ])('D3-4 %s: se registra como siempre', async (_caso, leido) => {
    seedOrder() // debe $90 y nadie abonó

    const r = await payCashOrder('venue-1', 'order-1', {
      amount: 6000,
      tip: 0,
      staffId: 'staff-1',
      idempotencyKey: `k-${leido}`,
      expectedRemainingCents: leido,
    })

    expect(pagoRegistrado().amount).toBe(60)
    expect([r.amount, r.changeCents]).toEqual([6000, 0])
  })

  it('D3-5 lo ya capturado (la cola de una respuesta perdida) nunca se rechaza: registra lo aplicado y grita el sobrepago', async () => {
    seedOrder()
    otraCajaAbono50()
    const error = jest.spyOn(logger, 'error').mockImplementation(() => logger)
    // El aviso de sobrepago deja su bitácora (`SOBREPAGO_DETECTADO`) fuera de la transacción.
    prismaMock.activityLog.create.mockResolvedValue({} as any)

    const r = await payCashOrder('venue-1', 'order-1', {
      amount: 9000,
      tip: 0,
      staffId: 'staff-1',
      idempotencyKey: 'k-cola',
      isOfflineReplay: true,
      expectedRemainingCents: 9000,
    })

    expect(pagoRegistrado().amount).toBe(90)
    expect([r.amount, r.changeCents]).toEqual([9000, 0])
    expect(gritosDeSobrepago(error)).toHaveLength(1)
    expect(prismaMock.activityLog.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ action: 'SOBREPAGO_DETECTADO', entityId: 'order-1' }) }),
    )
  })

  it('D3-6 el reintento de una llave que ya tiene su cobro devuelve ese cobro aunque el saldo de hoy ya no sea el leído', async () => {
    seedOrder()
    otraCajaAbono50()
    prismaMock.payment.findUnique.mockResolvedValue({
      id: 'payment-previo',
      orderId: 'order-1',
      amount: new Decimal(90),
      tipAmount: new Decimal(0),
      method: 'CASH',
      status: 'COMPLETED',
      receipts: [],
    })

    const r = await payCashOrder('venue-1', 'order-1', {
      amount: 9000,
      tip: 0,
      staffId: 'staff-1',
      idempotencyKey: 'k-previa',
      expectedRemainingCents: 9000,
    })

    expect(r.paymentId).toBe('payment-previo')
    expect(prismaMock.payment.create).not.toHaveBeenCalled()
  })

  it('D3-7 una tarjeta de terminal ajena registrada en vivo ya se cobró: el dato no la rechaza', async () => {
    seedOrder()
    otraCajaAbono50()

    await payCashOrder('venue-1', 'order-1', {
      amount: 9000,
      tip: 0,
      method: 'CREDIT_CARD',
      externalSource: 'Terminal BBVA',
      staffId: 'staff-1',
      idempotencyKey: 'k-tarjeta',
      expectedRemainingCents: 9000,
    })

    expect(pagoRegistrado()).toMatchObject({ amount: 90, method: 'CREDIT_CARD' })
  })
})

/**
 * hz:3642d917:D6 (founder, 30-nov «A, rechazarlo»): dos cajas cobran la misma mesa. Si la cuenta ya quedó pagada, lo que la caja
 * REGISTRA EN VIVO —un vale, una transferencia, una tarjeta cobrada en otra terminal— se rechaza igual que el efectivo
 * («Order is already paid», sin escribir nada): es una declaración de la caja, no dinero que un aparato de Avoqado capturó, y lo
 * más común es que dos cajeras registren la MISMA transferencia. La caja lo retiene en «Cobros por revisar» («Si el cliente sí
 * pagó, devuélveselo»). Lo ya capturado —la cola sin red, «Sí se cobró», la máquina de efectivo— se sigue registrando (S1).
 */
describe('D6: un pago registrado en vivo sobre una cuenta ya pagada se rechaza como el efectivo', () => {
  beforeEach(() => jest.clearAllMocks())
  const gritosDeSobrepago = (spy: jest.SpyInstance) => spy.mock.calls.filter(c => String(c[0]).includes('🚨 [Sobrepago]'))
  const valeDelNegocio = () => {
    prismaMock.venueTenderType.findFirst.mockResolvedValue({
      id: 'tender-vale',
      baseMethod: 'OTHER',
      active: true,
      revision: 1,
      name: 'Vale',
      systemKind: null,
    } as any)
    prismaMock.venueTenderTypeRevision.findFirst.mockResolvedValue({
      revision: 1,
      name: 'Vale',
      countsAsPhysicalCash: false,
      captureTip: true,
      satFormaPago: null,
      commissionPercent: null,
    } as any)
  }

  it('D6-1 🔴 una transferencia en vivo sobre una cuenta pagada ⇒ «Order is already paid» y no se escribe nada (hoy: se registra de más)', async () => {
    seedOrder({ status: 'COMPLETED', paymentStatus: 'PAID' })
    await expect(
      payCashOrder('venue-1', 'order-1', { amount: 9000, tip: 0, method: 'BANK_TRANSFER', staffId: 'staff-1', idempotencyKey: 'k-tr' }),
    ).rejects.toThrow('Order is already paid')
    expect(prismaMock.payment.create).not.toHaveBeenCalled()
  })

  it('D6-2 🔴 una tarjeta cobrada en otra terminal y registrada en vivo ⇒ igual', async () => {
    seedOrder({ status: 'COMPLETED', paymentStatus: 'PAID' })
    await expect(
      payCashOrder('venue-1', 'order-1', {
        amount: 9000,
        tip: 0,
        method: 'CREDIT_CARD',
        externalSource: 'Terminal BBVA',
        staffId: 'staff-1',
        idempotencyKey: 'k-tj',
      }),
    ).rejects.toThrow('Order is already paid')
    expect(prismaMock.payment.create).not.toHaveBeenCalled()
  })

  it('D6-3 🔴 un vale del negocio (no cuenta como efectivo) en vivo ⇒ igual', async () => {
    seedOrder({ status: 'COMPLETED', paymentStatus: 'PAID' })
    valeDelNegocio()
    await expect(
      payCashOrder('venue-1', 'order-1', {
        amount: 9000,
        tip: 0,
        tenderTypeId: 'tender-vale',
        tenderRevision: 1,
        staffId: 'staff-1',
        idempotencyKey: 'k-vale',
      }),
    ).rejects.toThrow('Order is already paid')
    expect(prismaMock.payment.create).not.toHaveBeenCalled()
  })

  it('D6-4 🔴 también sobre una venta ya cobrada y reembolsada (REFUNDED), como el panel', async () => {
    seedOrder({ status: 'COMPLETED', paymentStatus: 'REFUNDED' })
    await expect(
      payCashOrder('venue-1', 'order-1', { amount: 9000, tip: 0, method: 'BANK_TRANSFER', staffId: 'staff-1', idempotencyKey: 'k-ref' }),
    ).rejects.toThrow('Order is already paid')
    expect(prismaMock.payment.create).not.toHaveBeenCalled()
  })

  it('D6-5 control (S1): la MISMA transferencia de la cola (ya capturada) sobre la cuenta pagada se registra y grita el sobrepago', async () => {
    seedOrder({ status: 'COMPLETED', paymentStatus: 'PAID', remainingBalance: new Decimal(0) })
    prismaMock.payment.findMany.mockResolvedValue([{ amount: new Decimal(90), tipAmount: new Decimal(0), type: 'REGULAR' }])
    const error = jest.spyOn(logger, 'error').mockImplementation(() => logger)
    prismaMock.activityLog.create.mockResolvedValue({} as any)

    await payCashOrder('venue-1', 'order-1', {
      amount: 9000,
      tip: 0,
      method: 'BANK_TRANSFER',
      staffId: 'staff-1',
      idempotencyKey: 'k-cola-tr',
      isOfflineReplay: true,
    })

    expect(pagoRegistrado()).toMatchObject({ amount: 90, method: 'BANK_TRANSFER' })
    expect(gritosDeSobrepago(error)).toHaveLength(1)
  })

  it('D6-6 control: sobre una cuenta que todavía debe, la transferencia en vivo se registra como hoy', async () => {
    seedOrder()
    await payCashOrder('venue-1', 'order-1', { amount: 9000, tip: 0, method: 'BANK_TRANSFER', staffId: 'staff-1', idempotencyKey: 'k-ok' })
    expect(pagoRegistrado()).toMatchObject({ amount: 90, method: 'BANK_TRANSFER' })
  })
})
