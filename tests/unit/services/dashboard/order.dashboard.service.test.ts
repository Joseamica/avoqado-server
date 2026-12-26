// FT-GRAVES T2: este cobro encola su comisión en la transacción, con el MISMO gancho que la terminal. No es objeto de esta
// suite (sus pruebas son tests/integration/commission/cobrosDelDashboard y cobrosEnLineaYCripto).
jest.mock('@/services/tpv/paymentEffects.service', () => ({
  ...jest.requireActual('@/services/tpv/paymentEffects.service'),
  enqueuePaymentCommissionInTx: jest.fn().mockResolvedValue(undefined),
}))
import { PaymentType } from '@prisma/client'

const deductInventoryForProductMock = jest.fn()
jest.mock('@/services/dashboard/productInventoryIntegration.service', () => ({
  deductInventoryForProduct: (...a: unknown[]) => deductInventoryForProductMock(...a),
  getProductInventoryMethod: jest.fn(),
  getProductInventoryMethods: jest.fn(),
}))
import { mapOrderPaymentsWithRefunds } from '@/services/dashboard/order.dashboard.service'

describe('order.dashboard.service — mapOrderPaymentsWithRefunds', () => {
  it('hoists originalPaymentId and refundReason from processorData on REFUND payments', () => {
    const payments = [
      { id: 'p-original', type: PaymentType.REGULAR, amount: 100, processorData: {} },
      {
        id: 'p-refund',
        type: PaymentType.REFUND,
        amount: -25,
        processorData: { originalPaymentId: 'p-original', refundReason: 'Producto defectuoso', amount: 25 },
      },
    ] as any[]

    const result = mapOrderPaymentsWithRefunds(payments)
    const refund = result.find(p => p.id === 'p-refund')!

    expect(refund.originalPaymentId).toBe('p-original')
    expect(refund.refundReason).toBe('Producto defectuoso')
  })

  it('attaches a refunds[] array to the original payment', () => {
    const payments = [
      { id: 'p-original', type: PaymentType.REGULAR, amount: 100, processorData: {} },
      {
        id: 'p-refund',
        type: PaymentType.REFUND,
        amount: -25,
        createdAt: new Date('2026-04-17T11:35:00Z'),
        processorData: { originalPaymentId: 'p-original', refundReason: 'Cliente insatisfecho' },
      },
    ] as any[]

    const result = mapOrderPaymentsWithRefunds(payments)
    const original = result.find(p => p.id === 'p-original')!

    expect(original.refunds).toHaveLength(1)
    expect(original.refunds[0]).toMatchObject({
      id: 'p-refund',
      amount: -25,
      refundReason: 'Cliente insatisfecho',
    })
  })

  it('handles orphan refund (no matching original payment) without throwing', () => {
    const payments = [
      {
        id: 'p-orphan-refund',
        type: PaymentType.REFUND,
        amount: -10,
        processorData: { originalPaymentId: 'p-missing', refundReason: 'x' },
      },
    ] as any[]

    expect(() => mapOrderPaymentsWithRefunds(payments)).not.toThrow()
    const refund = mapOrderPaymentsWithRefunds(payments)[0]
    expect(refund.originalPaymentId).toBe('p-missing')
  })

  it('does not mutate non-refund payments beyond adding empty refunds[]', () => {
    const payments = [{ id: 'p1', type: PaymentType.REGULAR, amount: 50, processorData: {} }] as any[]
    const result = mapOrderPaymentsWithRefunds(payments)
    expect(result[0].refunds).toEqual([])
    expect(result[0].id).toBe('p1')
  })

  it('handles missing or null processorData on a refund (defensive default)', () => {
    const payments = [{ id: 'p-refund', type: PaymentType.REFUND, amount: -5, processorData: null }] as any[]
    const result = mapOrderPaymentsWithRefunds(payments)
    expect(result[0].originalPaymentId).toBeNull()
    expect(result[0].refundReason).toBeNull()
  })

  it('aggregates multiple partial refunds against the same original payment', () => {
    const payments = [
      {
        id: 'p-original',
        type: PaymentType.REGULAR,
        amount: 100,
        createdAt: new Date('2026-04-17T11:00:00Z'),
        processorData: {},
      },
      {
        id: 'r1',
        type: PaymentType.REFUND,
        amount: -30,
        createdAt: new Date('2026-04-17T11:30:00Z'),
        processorData: { originalPaymentId: 'p-original', refundReason: 'Item dañado' },
      },
      {
        id: 'r2',
        type: PaymentType.REFUND,
        amount: -20,
        createdAt: new Date('2026-04-17T12:00:00Z'),
        processorData: { originalPaymentId: 'p-original', refundReason: 'Cliente cambió de opinión' },
      },
    ] as any[]

    const result = mapOrderPaymentsWithRefunds(payments)
    const original = result.find(p => p.id === 'p-original')!

    expect(original.refunds).toHaveLength(2)
    expect(original.refunds.map((r: { id: string }) => r.id)).toEqual(['r1', 'r2'])
    expect(original.refunds.reduce((s: number, r: { amount: number }) => s + Number(r.amount), 0)).toBe(-50)
  })

  it('does NOT attach a refund to another refund (cascading-refund guard)', () => {
    const payments = [
      { id: 'p-original', type: PaymentType.REGULAR, amount: 100, createdAt: new Date(), processorData: {} },
      {
        id: 'r1',
        type: PaymentType.REFUND,
        amount: -50,
        createdAt: new Date(),
        processorData: { originalPaymentId: 'p-original' },
      },
      {
        // Bogus: a refund pointing at another refund. Should NOT be attached.
        id: 'r2-of-r1',
        type: PaymentType.REFUND,
        amount: -10,
        createdAt: new Date(),
        processorData: { originalPaymentId: 'r1' },
      },
    ] as any[]

    const result = mapOrderPaymentsWithRefunds(payments)
    const r1 = result.find(p => p.id === 'r1')!
    expect(r1.refunds).toHaveLength(0)
  })
})

// ── deleteOrder: guard contra borrar órdenes con dinero (auditoría 2026-08-12) ──
// El DELETE del dashboard cancelaba CUALQUIER orden sin mirar paymentStatus: una
// orden PAGADA (dinero cobrado + stock deducido) quedaba CANCELLED — invisible
// para reportes, sin reembolso y sin reposición. El guard exige reembolsar primero.
import { deleteOrder, updateOrder } from '@/services/dashboard/order.dashboard.service'
import { prismaMock } from '../../../__helpers__/setup'

jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))

describe('order.dashboard.service — deleteOrder guard de pagos', () => {
  beforeEach(() => jest.clearAllMocks())

  // Diseño §C.6: el DELETE corre en una transacción, con el candado de la orden (`$queryRaw … FOR UPDATE`), la relectura
  // bajo el candado (`findUnique`) y la consulta del cobro de terminal vivo (`terminalPaymentRequest.findFirst`).
  const arrange = (order: Record<string, unknown>, completedPayments = 0) => {
    prismaMock.$transaction.mockImplementation(async (cb: any) => cb(prismaMock))
    // hz:a8104ac8:D1: la búsqueda de canjes de lealtad (`"OrderDiscount"`) no encuentra ninguno en estas órdenes de prueba.
    // D25: tampoco hay platillos de comanda que vivan en otra cuenta (`"KdsOrderItem"`).
    prismaMock.$queryRaw.mockImplementation((async (q: { raw?: readonly string[] }) =>
      q?.raw?.join('').includes('"OrderDiscount"') || q?.raw?.join('').includes('"KdsOrderItem"') ? [] : [{ id: 'order-1' }]) as any)
    prismaMock.order.findFirst.mockResolvedValue(order as any)
    prismaMock.order.findUnique.mockResolvedValue(order as any)
    // No legacy or tracked kitchen tickets exist in these payment-guard fixtures.
    prismaMock.kdsOrder.findMany.mockResolvedValue([])
    prismaMock.kdsOrderItem.findMany.mockResolvedValue([])
    prismaMock.payment.count.mockResolvedValue(completedPayments as any)
    prismaMock.terminalPaymentRequest.findFirst.mockResolvedValue(null)
    // Empty kitchen history for these financial guards; the cancellation writer now pages both ticket versions.
    prismaMock.kdsOrder.findMany.mockResolvedValue([])
    prismaMock.kdsOrderItem.findMany.mockResolvedValue([])
    prismaMock.kdsOrder.updateMany.mockResolvedValue({ count: 0 })
    prismaMock.order.update.mockResolvedValue({ id: 'order-1', venueId: 'venue-1', status: 'CANCELLED' } as any)
  }

  it('rechaza cancelar una orden PAID', async () => {
    arrange({ id: 'order-1', paymentStatus: 'PAID' })

    await expect(deleteOrder('venue-1', 'order-1')).rejects.toThrow(/pago|reembols/i)
    expect(prismaMock.order.update).not.toHaveBeenCalled()
  })

  it('rechaza cancelar una orden PARTIAL (ya tiene dinero adentro)', async () => {
    arrange({ id: 'order-1', paymentStatus: 'PARTIAL' })

    await expect(deleteOrder('venue-1', 'order-1')).rejects.toThrow(/pago|reembols/i)
    expect(prismaMock.order.update).not.toHaveBeenCalled()
  })

  it('rechaza si hay Payments COMPLETED aunque el paymentStatus diga PENDING (estado inconsistente)', async () => {
    arrange({ id: 'order-1', paymentStatus: 'PENDING' }, 1)

    await expect(deleteOrder('venue-1', 'order-1')).rejects.toThrow(/pago|reembols/i)
    expect(prismaMock.order.update).not.toHaveBeenCalled()
  })

  it('sigue cancelando una orden PENDING sin pagos (regresión)', async () => {
    arrange({ id: 'order-1', paymentStatus: 'PENDING' }, 0)

    const res = await deleteOrder('venue-1', 'order-1')

    expect(res.status).toBe('CANCELLED')
    expect(prismaMock.order.update).toHaveBeenCalled()
  })

  // hz:e82938e1:D39: como `cancelOrderInTransaction` (D38). El DELETE retira las comandas; si dejaba la marca de «por mandar a cocina»
  // (la de una ronda) y el dinero ya capturado reabría la cuenta antes del barrido (cada minuto), el barrido armaba la comanda de una
  // cancelada reabierta (regla S1: no vuelve a la cocina).
  it('🔴 D39: el DELETE limpia la marca de «por mandar a cocina» en la misma escritura que la anula', async () => {
    arrange({ id: 'order-1', paymentStatus: 'PENDING' }, 0)

    await deleteOrder('venue-1', 'order-1')

    expect(prismaMock.order.update).toHaveBeenCalledWith({
      where: { id: 'order-1' },
      data: { status: 'CANCELLED', kitchenPendingAt: null, version: { increment: 1 } },
    })
  })

  it('un cobro de terminal vivo sobre la orden la bloquea con el 409 del contrato y no escribe', async () => {
    arrange({ id: 'order-1', paymentStatus: 'PENDING' }, 0)
    prismaMock.terminalPaymentRequest.findFirst.mockResolvedValue({ requestId: 'REQ-VIVO' } as any)

    await expect(deleteOrder('venue-1', 'order-1')).rejects.toMatchObject({
      statusCode: 409,
      code: 'ORDER_CANCEL_BLOCKED_BY_TERMINAL_CHARGE',
      details: { requestId: 'REQ-VIVO' },
    })
    expect(prismaMock.order.update).not.toHaveBeenCalled()
  })

  it('cuenta los pagos con `type` nulo (legacy) como dinero, no sólo los REGULAR', async () => {
    arrange({ id: 'order-1', paymentStatus: 'PENDING' }, 0)

    await deleteOrder('venue-1', 'order-1')

    expect(prismaMock.payment.count).toHaveBeenCalledWith({
      where: expect.objectContaining({ status: 'COMPLETED', OR: [{ type: null }, { type: { not: 'REFUND' } }] }),
    })
  })
})

// ── settleOrder: CAS atómico — dos settles concurrentes = UN solo pago ──
// (auditoría 2026-08-12, hallazgo 7 de Codex: el guard leía fuera de la
// transacción y el update era ciego; dos settles simultáneos creaban dos
// Payments CASH por el mismo saldo.)
import { settleOrder } from '@/services/dashboard/order.dashboard.service'

describe('order.dashboard.service — settleOrder atómico', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    prismaMock.$transaction.mockImplementation(async (cb: any) => cb(prismaMock))
    // La fuente de verdad del saldo son los Payments: por default no hay pagos.
    prismaMock.payment.aggregate.mockResolvedValue({ _sum: { amount: 0, tipAmount: 0 } } as any)
  })

  const ORDER = {
    id: 'order-1',
    orderNumber: 'ORD-1',
    total: 100,
    remainingBalance: 100,
    paymentStatus: 'PENDING',
  }

  it('liquida con CAS: transición condicional + UN pago por el restante', async () => {
    prismaMock.order.findFirst.mockResolvedValue(ORDER as any)
    prismaMock.order.updateMany.mockResolvedValue({ count: 1 } as any)
    prismaMock.payment.create.mockResolvedValue({ id: 'pay-1' } as any)

    const res = await settleOrder('venue-1', 'order-1')

    expect(prismaMock.order.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: 'order-1', venueId: 'venue-1', paymentStatus: { in: ['PENDING', 'PARTIAL'] } }),
      }),
    )
    expect(prismaMock.payment.create).toHaveBeenCalledTimes(1)
    expect(res.settledAmount).toBe(100)
  })

  it('el settle que PIERDE la carrera no crea un segundo pago', async () => {
    prismaMock.order.findFirst.mockResolvedValue(ORDER as any)
    prismaMock.order.updateMany.mockResolvedValue({ count: 0 } as any)

    const res = await settleOrder('venue-1', 'order-1')

    expect(prismaMock.payment.create).not.toHaveBeenCalled()
    expect(res.settledAmount).toBe(0)
  })

  it('orden ya PAID no crea pago (regresión)', async () => {
    prismaMock.order.findFirst.mockResolvedValue({ ...ORDER, paymentStatus: 'PAID', remainingBalance: 0 } as any)

    const res = await settleOrder('venue-1', 'order-1')

    expect(prismaMock.payment.create).not.toHaveBeenCalled()
    expect(res.settledAmount).toBe(0)
  })

  // 🔴 Auditoría 2026-08-13: el CAS de estados protegía la transición pero el
  // MONTO venía del snapshot pre-tx. Un pago parcial concurrente ($60 en la
  // TPV) dejaba la orden PARTIAL con $40 restantes; el settle seguía pasando
  // (PARTIAL está permitido) y creaba un Payment por los $100 VIEJOS: $160 de
  // pagos contra una orden de $100.
  it('el monto sale de la RELECTURA dentro de la tx, no del snapshot viejo', async () => {
    prismaMock.order.findFirst
      .mockResolvedValueOnce(ORDER as any) // snapshot pre-tx: $100 restantes
      .mockResolvedValueOnce({ ...ORDER, paymentStatus: 'PARTIAL', remainingBalance: 40, version: 7 } as any) // dentro de la tx: ya entró un parcial de $60
    prismaMock.order.updateMany.mockResolvedValue({ count: 1 } as any)
    prismaMock.payment.create.mockResolvedValue({ id: 'pay-1' } as any)

    const res = await settleOrder('venue-1', 'order-1')

    // El Payment y la respuesta reflejan los $40 REALES, nunca los $100 viejos.
    expect(prismaMock.payment.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ amount: 40, netAmount: 40 }) }),
    )
    expect(res.settledAmount).toBe(40)
    // Y la transición va amarrada a la versión releída: si algo cambia después
    // de la relectura, el CAS pierde y no se cobra nada.
    // Amarrado a version Y remainingBalance: no todos los escritores
    // incrementan version (updateOrderTotalsForStandalonePayment no lo hace),
    // pero ninguno aterriza un pago sin mover remainingBalance.
    expect(prismaMock.order.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ version: 7, remainingBalance: 40 }) }),
    )
  })

  // 🔴 Ronda 3 del audit: el escritor legacy del TPV commitea el Payment
  // PRIMERO y actualiza los totales de la orden DESPUÉS, sin CAS ni version.
  // En esa ventana el denormalizado (remainingBalance=100) miente; la SUMA de
  // Payments es la fuente de verdad y limita el monto a liquidar.
  it('🔴 escritor legacy tardío: el monto se limita por la SUMA de Payments, no por el denormalizado', async () => {
    prismaMock.order.findFirst.mockResolvedValue(ORDER as any) // la orden aún dice 100 pendientes
    prismaMock.payment.aggregate.mockResolvedValue({ _sum: { amount: 60, tipAmount: 0 } } as any) // pero ya hay $60 cobrados
    prismaMock.order.updateMany.mockResolvedValue({ count: 1 } as any)
    prismaMock.payment.create.mockResolvedValue({ id: 'pay-1' } as any)

    const res = await settleOrder('venue-1', 'order-1')

    expect(prismaMock.payment.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ amount: 40, netAmount: 40 }) }),
    )
    expect(res.settledAmount).toBe(40)
  })

  it('si los Payments ya cubren el total (denormalizado stale), NO se crea ningún pago', async () => {
    prismaMock.order.findFirst.mockResolvedValue(ORDER as any)
    prismaMock.payment.aggregate.mockResolvedValue({ _sum: { amount: 100, tipAmount: 0 } } as any)

    const res = await settleOrder('venue-1', 'order-1')

    expect(prismaMock.payment.create).not.toHaveBeenCalled()
    expect(res.settledAmount).toBe(0)
  })

  it('si la orden cambia ENTRE la relectura y el CAS (version pisada), no se crea pago', async () => {
    prismaMock.order.findFirst.mockResolvedValueOnce(ORDER as any).mockResolvedValueOnce({ ...ORDER, version: 3 } as any)
    prismaMock.order.updateMany.mockResolvedValue({ count: 0 } as any) // la versión ya no coincide

    const res = await settleOrder('venue-1', 'order-1')

    expect(prismaMock.payment.create).not.toHaveBeenCalled()
    expect(res.settledAmount).toBe(0)
  })
})

// ── updateOrder ya NO deduce inventario por cambio de status ──
// (audit Codex xhigh 2026-08-14) `Order.status` es estado OPERATIVO, no evidencia
// de pago: deducir ahí contradice la regla del repo ("el stock se descuenta sólo
// al quedar pagada", payments.md) y —peor— lo hacía SIN posting, con movimientos
// `postingLineId: null` que el UNIQUE del vale no puede ver. Una orden marcada
// COMPLETED a mano y luego liquidada con settleOrder se deducía DOS veces.
describe('order.dashboard.service — updateOrder no toca inventario', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    prismaMock.$transaction.mockImplementation(async (cb: any) => cb(prismaMock))
    prismaMock.$queryRaw.mockImplementation(async (query: unknown) => {
      const sql = (Array.isArray(query) ? query : ((query as { strings?: string[] }).strings ?? [])).join(' ')
      if (sql.includes('ancestors(id) AS')) return [{ id: 'order-1' }]
      if (sql.includes('"KdsOrderItem"')) return [] // D25: sin platillos de comanda en otra cuenta
      if (sql.includes('FROM "Venue"')) return [{ id: 'venue-1' }]
      if (sql.includes('FROM "Order"')) return [{ id: 'order-1' }]
      throw new Error('Unexpected dashboard topology SQL')
    })
    prismaMock.order.findMany.mockResolvedValue([
      { id: 'order-1', tableId: null, status: 'PENDING', paymentStatus: 'PENDING', createdAt: new Date('2026-10-01T00:00:00Z') },
    ])
    prismaMock.table.findMany.mockResolvedValue([])
  })

  // Cobrada: desde el 23-oct el panel sólo cierra una cuenta cobrada (cuentas fuera del plano); lo que se prueba es el inventario.
  const orderConItems = (status: string) => ({
    id: 'order-1',
    venueId: 'venue-1',
    status,
    paymentStatus: 'PAID',
    items: [{ id: 'oi-1', productId: 'p1', quantity: 3, weightQuantity: null, modifiers: [] }],
  })

  it('pasar a COMPLETED NO deduce inventario', async () => {
    prismaMock.order.findFirst.mockResolvedValue(orderConItems('PENDING') as any)
    prismaMock.order.update.mockResolvedValue(orderConItems('COMPLETED') as any)

    await updateOrder('venue-1', 'order-1', { status: 'COMPLETED' } as any)

    expect(deductInventoryForProductMock).not.toHaveBeenCalled()
  })

  it('sigue actualizando la orden (regresión: el cambio de status funciona)', async () => {
    prismaMock.order.findFirst.mockResolvedValue(orderConItems('PENDING') as any)
    prismaMock.order.update.mockResolvedValue(orderConItems('COMPLETED') as any)

    const res = await updateOrder('venue-1', 'order-1', { status: 'COMPLETED' } as any)

    expect(prismaMock.order.update).toHaveBeenCalled()
    expect(res.status).toBe('COMPLETED')
  })
})

// ── updateOrder NO escribe dinero a mano (rebanada 0 de "propina fuera del total") ──
// Decisión del founder 2026-08-18: `Order.total`, `tipAmount` y `subtotal` se DERIVAN de
// los renglones y los pagos (Toast/Square/SAT). El diálogo de superadmin dejaba
// teclear "Total" y "Propina" y el PUT las escribía tal cual sobre la orden — con la
// semántica vieja (propina dentro del total) y sin tocar los pagos: números que
// después ningún reporte podía cuadrar. Ahora esos campos se IGNORAN (con warn).
describe('order.dashboard.service — updateOrder ignora total/tipAmount/subtotal', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    prismaMock.$transaction.mockImplementation(async (cb: any) => cb(prismaMock))
    prismaMock.$queryRaw.mockImplementation(async (query: unknown) => {
      const sql = (Array.isArray(query) ? query : ((query as { strings?: string[] }).strings ?? [])).join(' ')
      if (sql.includes('ancestors(id) AS')) return [{ id: 'order-1' }]
      if (sql.includes('"KdsOrderItem"')) return [] // D25: sin platillos de comanda en otra cuenta
      if (sql.includes('FROM "Venue"')) return [{ id: 'venue-1' }]
      if (sql.includes('FROM "Order"')) return [{ id: 'order-1' }]
      throw new Error('Unexpected dashboard topology SQL')
    })
    prismaMock.order.findMany.mockResolvedValue([
      { id: 'order-1', tableId: null, status: 'PENDING', paymentStatus: 'PENDING', createdAt: new Date('2026-10-01T00:00:00Z') },
    ])
    prismaMock.table.findMany.mockResolvedValue([])
  })

  const orden = () => ({ id: 'order-1', venueId: 'venue-1', status: 'PENDING', paymentStatus: 'PENDING', items: [] })

  it('un PUT con total, tipAmount y subtotal NO los escribe en la orden', async () => {
    prismaMock.order.findFirst.mockResolvedValue(orden() as any)
    prismaMock.order.update.mockResolvedValue({ ...orden(), customerName: 'Ana' } as any)

    await updateOrder('venue-1', 'order-1', { customerName: 'Ana', total: 999, tipAmount: 50, subtotal: 900 } as any)

    expect(prismaMock.order.update).toHaveBeenCalledTimes(1)
    const data = prismaMock.order.update.mock.calls[0][0].data
    expect(data).not.toHaveProperty('total')
    expect(data).not.toHaveProperty('tipAmount')
    expect(data).not.toHaveProperty('subtotal')
    expect(data.customerName).toBe('Ana')
  })
})

// ── settleOrder: el fiado liquidado también deduce (fase 5) ──
// El pay-later crea órdenes con items REALES; la mercancía salió cuando se
// sirvió. Bajo la regla vigente ("se descuenta al quedar pagada"), liquidar es
// justo ese momento — y hasta ahora era el único camino de cobro que no lo hacía.
const createSalePostingSettleMock = jest.fn()
jest.mock('@/services/inventory/inventoryPosting.service', () => ({
  __esModule: true,
  createSalePostingInTx: (...a: unknown[]) => createSalePostingSettleMock(...a),
  applySalePosting: jest.fn().mockResolvedValue({ postingId: 'p-1', applied: true, issues: [] }),
}))

describe('settleOrder — crea el vale de deducción', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    prismaMock.$transaction.mockImplementation(async (cb: any) => cb(prismaMock))
    // Las consultas crudas de liquidar: los candados de la venta y, ya con ellos, la revisión de ventas bajo su candado (hz:ddfcd1d0:D5,
    // Codex r7 #2; la sucursal vende).
    prismaMock.$queryRaw.mockImplementation(async (query: unknown) => {
      const sql = (Array.isArray(query) ? query : ((query as { strings?: string[] }).strings ?? [])).join(' ')
      if (sql.includes('transaction_isolation')) return [{ nivel: 'read committed' }]
      if (sql.includes('pg_advisory_xact_lock_shared')) return [{}]
      if (sql.includes('AS vende')) return [{ vende: true }]
      if (sql.includes('ancestors(id) AS')) return [{ id: 'order-1' }]
      if (sql.includes('"KdsOrderItem"')) return []
      if (sql.includes('FROM "Venue"')) return [{ id: 'venue-1' }]
      if (sql.includes('FROM "Order"')) return [{ id: 'order-1' }]
      throw new Error(`SQL inesperado al liquidar: ${sql}`)
    })
    createSalePostingSettleMock.mockResolvedValue({ id: 'posting-settle-1' })
    prismaMock.orderItem.findMany.mockResolvedValue([
      { id: 'oi-1', productId: 'p1', quantity: 2, weightQuantity: null, modifiers: [] },
    ] as any)
  })

  const ORDEN_FIADO = { id: 'order-1', orderNumber: 'ORD-1', total: 100, remainingBalance: 100, paymentStatus: 'PENDING' }

  it('el vale nace en la MISMA transacción del CAS que marca PAID', async () => {
    prismaMock.order.findFirst.mockResolvedValue(ORDEN_FIADO as any)
    prismaMock.order.updateMany.mockResolvedValue({ count: 1 } as any)
    prismaMock.payment.create.mockResolvedValue({ id: 'pay-1' } as any)

    await settleOrder('venue-1', 'order-1')

    expect(createSalePostingSettleMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ venueId: 'venue-1', orderId: 'order-1' }),
    )
  })

  it('quien PIERDE el CAS no crea vale (no puede deducir dos veces)', async () => {
    prismaMock.order.findFirst.mockResolvedValue(ORDEN_FIADO as any)
    prismaMock.order.updateMany.mockResolvedValue({ count: 0 } as any)

    await settleOrder('venue-1', 'order-1')

    expect(createSalePostingSettleMock).not.toHaveBeenCalled()
  })
})

// ── S5b (red por traba): lo que sale tras el commit es del intento GANADOR (R65 b) ──
import * as cashDrawer from '@/services/shared/cashDrawerPosting'
import * as areaTicketV7 from '@/services/mobile/areaTicketV7.mobile.service'
import { logAction as logActionMock } from '@/services/dashboard/activity-log.service'

describe('order.dashboard.service — la red por traba (40P01)', () => {
  const abortarElPrimerIntento = () => {
    let llamada = 0
    prismaMock.$transaction.mockImplementation(async (cb: any) => {
      const r = await cb(prismaMock)
      if (++llamada === 1) throw Object.assign(new Error('deadlock detected'), { code: '40P01' })
      return r
    })
    return () => llamada
  }
  afterEach(() => {
    jest.restoreAllMocks()
    prismaMock.$transaction.mockImplementation(((cb: any) => cb(prismaMock)) as any)
  })

  it('[repetirNoDuplica:deleteOrder] cancelar: los vales que se avisan son los del intento ganador, una sola vez', async () => {
    // D25: tampoco hay platillos de comanda que vivan en otra cuenta (`"KdsOrderItem"`).
    prismaMock.$queryRaw.mockImplementation((async (q: { raw?: readonly string[] }) =>
      q?.raw?.join('').includes('"OrderDiscount"') || q?.raw?.join('').includes('"KdsOrderItem"') ? [] : [{ id: 'order-1' }]) as any)
    prismaMock.order.findFirst.mockResolvedValue({ id: 'order-1', paymentStatus: 'PENDING' } as any)
    prismaMock.order.findUnique.mockResolvedValue({ id: 'order-1', paymentStatus: 'PENDING' } as any)
    prismaMock.kdsOrder.findMany.mockResolvedValue([])
    prismaMock.kdsOrderItem.findMany.mockResolvedValue([])
    prismaMock.kdsOrder.updateMany.mockResolvedValue({ count: 0 })
    prismaMock.payment.count.mockResolvedValue(0 as any)
    prismaMock.terminalPaymentRequest.findFirst.mockResolvedValue(null)
    prismaMock.order.update.mockResolvedValue({ id: 'order-1', venueId: 'venue-1', status: 'CANCELLED' } as any)
    jest
      .spyOn(areaTicketV7, 'soltarValesAlCancelarLaVenta')
      .mockResolvedValueOnce({ sessionId: 'sesion-1', ticketIds: ['t1'] } as any)
      .mockResolvedValueOnce({ sessionId: 'sesion-2', ticketIds: ['t2'] } as any)
    const intentos = abortarElPrimerIntento()
    ;(logActionMock as jest.Mock).mockClear()

    await deleteOrder('venue-1', 'order-1')

    expect(intentos()).toBe(2)
    const avisos = (logActionMock as jest.Mock).mock.calls.map(c => c[0]).filter(a => a.action === 'AREA_TICKET_CHECKOUT_CANCELLED')
    expect(avisos).toHaveLength(1)
    expect(avisos[0].entityId).toBe('sesion-2')
  })

  it('[repetirNoDuplica:settleOrder] liquidar: el cajón y el aviso salen con el pago del intento GANADOR, una sola vez', async () => {
    prismaMock.payment.aggregate.mockResolvedValue({ _sum: { amount: 0, tipAmount: 0 } } as any)
    prismaMock.order.findFirst.mockResolvedValue({
      id: 'order-1',
      orderNumber: 'ORD-1',
      total: 100,
      remainingBalance: 100,
      paymentStatus: 'PENDING',
    } as any)
    prismaMock.order.updateMany.mockResolvedValue({ count: 1 } as any)
    prismaMock.payment.create.mockResolvedValueOnce({ id: 'pay-1' } as any).mockResolvedValueOnce({ id: 'pay-2' } as any)
    const cajon = jest.spyOn(cashDrawer, 'postCashSaleToDrawer').mockResolvedValue(undefined as any)
    const intentos = abortarElPrimerIntento()

    const res = await settleOrder('venue-1', 'order-1')

    expect(intentos()).toBeGreaterThanOrEqual(2)
    expect(prismaMock.payment.create).toHaveBeenCalledTimes(2) // el primero se deshizo con su intento
    expect(res.settledAmount).toBe(100)
    expect(cajon).toHaveBeenCalledTimes(1)
    expect(cajon).toHaveBeenCalledWith(expect.objectContaining({ paymentId: 'pay-2' }))
  })
})

// ── Filtro «Con productos anulados» (`withVoids`, hz:e9a77248:A): el listado (Prisma) y el resumen (SQL) se espejan ──
import { buildOrdersWhereClause } from '@/services/dashboard/order.dashboard.service'
import { ordersSqlScope } from '@/services/dashboard/orderSummary.dashboard.service'

describe('buildOrdersWhereClause — withVoids («Con productos anulados»)', () => {
  it('pide al menos una acción VOID y, sin estados elegidos, incluye PENDING (una cuenta abierta con un producto anulado cuenta)', () => {
    const where = buildOrdersWhereClause('v1', { withVoids: true })
    expect(where.actions).toEqual({ some: { actionType: 'VOID' } })
    expect(where.status).toEqual({ notIn: ['CANCELLED', 'DELETED'] })
    expect(where.venueId).toBe('v1')
  })

  it('con estados elegidos manda lo elegido (también CANCELLED)', () => {
    const where = buildOrdersWhereClause('v1', { statuses: ['CANCELLED'], withVoids: true })
    expect(where.status).toEqual({ in: ['CANCELLED'] })
    expect(where.actions).toEqual({ some: { actionType: 'VOID' } })
  })

  it('no pisa la búsqueda ni el filtro FAST (cada uno sigue en su propia llave)', () => {
    const where = buildOrdersWhereClause('v1', { withVoids: true, search: 'ana', types: ['FAST'] })
    expect(where.actions).toEqual({ some: { actionType: 'VOID' } })
    expect(Array.isArray(where.OR)).toBe(true)
    expect(Array.isArray(where.AND)).toBe(true)
  })

  // hz:0dc01bdd:D2 (Codex r1 #2): el pago rápido se guarda TAKEOUT y la lista le dice «Venta sin productos».
  it('«Para llevar» no trae los pagos rápidos; con «Venta sin productos» también elegida, sí', () => {
    const where = buildOrdersWhereClause('v1', { types: ['TAKEOUT'], search: 'ana' })
    expect(where.type).toEqual({ in: ['TAKEOUT'] })
    expect(where.orderNumber).toEqual({ not: { startsWith: 'FAST-' } })
    expect(Array.isArray(where.OR)).toBe(true)
    expect(buildOrdersWhereClause('v1', { types: ['FAST', 'TAKEOUT'] }).orderNumber).toBeUndefined()
  })

  it('sin el filtro queda como hoy: sin `actions` y sin PENDING/CANCELLED/DELETED', () => {
    for (const filters of [undefined, {}, { withVoids: false }, { withVoids: undefined, search: 'x' }]) {
      const where = buildOrdersWhereClause('v1', filters as any)
      expect(where.actions).toBeUndefined()
      expect(where.status).toEqual({ notIn: ['PENDING', 'CANCELLED', 'DELETED'] })
    }
  })
})

describe('ordersSqlScope — withVoids (espejo SQL de buildOrdersWhereClause)', () => {
  const texto = (f?: Parameters<typeof ordersSqlScope>[1]) => ordersSqlScope('v1', f).sql.replace(/\s+/g, ' ')

  it('con el filtro: EXISTS de una acción VOID y alcance sin CANCELLED/DELETED (incluye PENDING)', () => {
    const sql = texto({ withVoids: true })
    expect(sql).toContain(`EXISTS (SELECT 1 FROM "OrderAction" a WHERE a."orderId" = o."id" AND a."actionType" = 'VOID')`)
    expect(sql).toContain(`NOT IN ('CANCELLED', 'DELETED')`)
    expect(sql).not.toContain(`'PENDING'`)
  })

  it('con estados elegidos manda lo elegido y conserva el EXISTS', () => {
    const sql = ordersSqlScope('v1', { statuses: ['CANCELLED'], withVoids: true })
    expect(sql.sql).toContain('"OrderAction"')
    expect(sql.values).toEqual(expect.arrayContaining(['CANCELLED']))
    expect(sql.sql).not.toContain('NOT IN')
  })

  it('sin el filtro queda como hoy', () => {
    for (const f of [undefined, {}, { withVoids: false }]) {
      const sql = texto(f as any)
      expect(sql).not.toContain('OrderAction')
      expect(sql).toContain(`NOT IN ('PENDING', 'CANCELLED', 'DELETED')`)
    }
  })
})
