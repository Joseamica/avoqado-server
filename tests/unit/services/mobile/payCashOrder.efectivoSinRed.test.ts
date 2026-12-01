/**
 * 🔴 S1 y S2 del efectivo cobrado SIN RED (Codex, auditoría de sellos tardíos, recheck 17, hallazgos #2 y #3).
 *
 * El aparato A cobra $100 sin red y lo encola; al volver la red, el servidor ya cambió:
 *   · S1: otra caja YA cerró la venta (PAID o REFUNDED). Antes: 400 «Order is already paid» o 409 tras 3 intentos, el intento queda
 *     en cuarentena ⇒ $200 en el cajón y $100 en la base.
 *   · S2: otra caja abonó $50 antes del reenvío. Antes: Payment de $50 y $50 de «cambio» que nadie entregó.
 *
 * La regla que ya existe (founder 3-oct; ronda 8 de sellos, `estadoDeCobroAlRecibirDinero`): el dinero ya capturado se registra
 * ÍNTEGRO, deduplicado por su llave; la venta cerrada se queda cerrada, sin repetir inventario, lealtad, comanda ni referido, y sale
 * el aviso 🚨 [Sobrepago] + `SOBREPAGO_DETECTADO`, como en la TPV. El cobro NUEVO en vivo sigue rechazándose / recortando como hoy.
 */

jest.mock('@/services/tpv/paymentEffects.service', () => ({
  enqueuePaymentCommissionInTx: jest.fn().mockResolvedValue(undefined),
  enqueuePaymentEffect: jest.fn().mockResolvedValue(undefined),
  // S3: el reintento idempotente asegura el aviso de una venta apartada (aquí ninguna lo es); su lógica se prueba en su propia suite.
  asegurarAvisoDeVentaApartada: jest.fn().mockResolvedValue(undefined),
}))
jest.mock('@/services/venueSalesGuard', () => ({ __esModule: true, assertVenueSalesEnabled: jest.fn() }))
jest.mock('@/communication/sockets', () => ({ __esModule: true, default: { getBroadcastingService: jest.fn(() => null) } }))
jest.mock('@/services/dashboard/receipt.dashboard.service', () => ({
  generateAndStoreReceipt: jest.fn().mockResolvedValue({ id: 'receipt-1' }),
}))
jest.mock('@/services/tpv/payment.tpv.service', () => ({
  mapDigitalReceiptResponse: jest.fn(() => null),
  resolveAutofacturaAvailable: jest.fn().mockResolvedValue(false),
}))
jest.mock('@/services/inventory/inventoryPosting.service', () => ({
  createSalePostingInTx: jest.fn().mockResolvedValue({ id: 'posting-1' }),
  applySalePosting: jest.fn().mockResolvedValue(null),
}))
jest.mock('@/services/dashboard/autoReorder.service', () => ({ runAutoReorderForVenue: jest.fn().mockResolvedValue(undefined) }))
jest.mock('@/services/referrals/referralQualification.service', () => ({ onOrderPaid: jest.fn().mockResolvedValue(undefined) }))
jest.mock('@/services/shared/loyaltyOnPaidOrder', () => ({ awardLoyaltyForPaidOrder: jest.fn().mockResolvedValue(undefined) }))
jest.mock('@/services/shared/cashDrawerPosting', () => ({ postCashSaleToDrawer: jest.fn().mockResolvedValue('POSTED') }))
jest.mock('@/services/kds/kitchenDisplayStations', () => ({
  ...jest.requireActual('@/services/kds/kitchenDisplayStations'),
  debeMarcarCocina: jest.fn().mockResolvedValue(true),
}))
jest.mock('@/services/kds/kitchenTicketAuthoring.service', () => ({
  ...jest.requireActual('@/services/kds/kitchenTicketAuthoring.service'),
  armarComandasTrasCommit: jest.fn().mockResolvedValue(undefined),
}))

import { Decimal } from '@prisma/client/runtime/library'

import logger from '@/config/logger'
import { payCashOrder } from '@/services/mobile/order.mobile.service'
import { createSalePostingInTx } from '@/services/inventory/inventoryPosting.service'
import { onOrderPaid } from '@/services/referrals/referralQualification.service'
import { awardLoyaltyForPaidOrder } from '@/services/shared/loyaltyOnPaidOrder'
import { postCashSaleToDrawer } from '@/services/shared/cashDrawerPosting'
import { enqueuePaymentEffect } from '@/services/tpv/paymentEffects.service'
import { armarComandasTrasCommit } from '@/services/kds/kitchenTicketAuthoring.service'
import socketManager from '@/communication/sockets'
import { logAction } from '@/services/dashboard/activity-log.service'
import { prismaMock } from '../../../__helpers__/setup'

type Estado = 'PENDING' | 'PARTIAL' | 'PAID' | 'REFUNDED'
interface Pago {
  id: string
  amount: number
  tipAmount: number
  type: 'REGULAR' | 'REFUND'
  /** R5-2: el estado REAL de la fila (los retornos idempotentes sólo devuelven un cobro COMPLETED). */
  status: 'COMPLETED' | 'FAILED' | 'PENDING'
  method: string
  idempotencyKey: string | null
}

/** Base falsa con CAS real (como `payCashOrder.concurrency.test.ts`): cada `await` cede el turno y la llave es única. */
function instalarBase(inicial: { paymentStatus: Estado; status?: string; total: number }, previos: Array<Partial<Pago>> = []) {
  const row = {
    id: 'order-1',
    orderNumber: 'ORD-1',
    venueId: 'venue-1',
    paymentStatus: inicial.paymentStatus as string,
    status: inicial.status ?? (inicial.paymentStatus === 'PAID' || inicial.paymentStatus === 'REFUNDED' ? 'COMPLETED' : 'CONFIRMED'),
    subtotal: new Decimal(inicial.total),
    discountAmount: new Decimal(0),
    serviceChargeAmount: new Decimal(0),
    taxAmount: new Decimal(0),
    contratoDePrecio: 'IVA_INCLUIDO',
    originSystem: 'AVOQADO',
    total: new Decimal(inicial.total),
    paidAmount: new Decimal(0),
    remainingBalance: new Decimal(0),
    version: 1,
    areaTicketCode: null,
    areaTicketCheckoutSession: null,
    tableId: null,
    customerId: null,
    customer: null,
  }
  const pagos: Pago[] = previos.map((p, i) => ({
    id: `previo-${i + 1}`,
    amount: 0,
    tipAmount: 0,
    type: 'REGULAR',
    status: 'COMPLETED',
    method: 'CASH',
    idempotencyKey: null,
    ...p,
  }))
  const cas: any[] = []
  const turno = () => new Promise(resolve => setImmediate(resolve))

  prismaMock.$transaction.mockImplementation(async (cb: any) => cb(prismaMock))
  prismaMock.order.findUnique.mockImplementation(async () => {
    await turno()
    return { ...row }
  })
  prismaMock.order.updateMany.mockImplementation(async ({ where, data }: any) => {
    await turno()
    const version = where.version === undefined || where.version === row.version
    const estado =
      where.paymentStatus === undefined ||
      (typeof where.paymentStatus === 'string'
        ? where.paymentStatus === row.paymentStatus
        : where.paymentStatus.in.includes(row.paymentStatus))
    if (!version || !estado) return { count: 0 }
    cas.push({ where, data })
    row.paymentStatus = data.paymentStatus ?? row.paymentStatus
    row.status = data.status ?? row.status
    row.paidAmount = new Decimal(data.paidAmount ?? row.paidAmount)
    row.remainingBalance = new Decimal(data.remainingBalance ?? row.remainingBalance)
    if (data.version?.increment) row.version += data.version.increment
    return { count: 1 }
  })
  // La reapertura de una cancelada (`reabrirSiRecibeDinero`) escribe el estado operativo.
  prismaMock.order.update.mockImplementation(async ({ data }: any) => {
    await turno()
    row.status = data.status ?? row.status
    return { ...row }
  })
  prismaMock.payment.findMany.mockImplementation(async () => {
    await turno()
    return pagos.map(p => ({ amount: new Decimal(p.amount), tipAmount: new Decimal(p.tipAmount), type: p.type }))
  })
  prismaMock.payment.create.mockImplementation(async ({ data }: any) => {
    await turno()
    if (data.idempotencyKey && pagos.some(p => p.idempotencyKey === data.idempotencyKey)) {
      throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002' })
    }
    const nuevo: Pago = {
      id: `payment-${pagos.length + 1}`,
      amount: Number(data.amount),
      tipAmount: Number(data.tipAmount),
      type: 'REGULAR',
      status: 'COMPLETED',
      method: data.method,
      idempotencyKey: data.idempotencyKey ?? null,
    }
    pagos.push(nuevo)
    return { ...nuevo, createdAt: new Date(), receipts: [] }
  })
  prismaMock.payment.findUnique.mockImplementation(async ({ where }: any) => {
    await turno()
    const p = pagos.find(x => x.idempotencyKey && x.idempotencyKey === where?.venueId_idempotencyKey?.idempotencyKey)
    return p ? { ...p, orderId: 'order-1', amount: new Decimal(p.amount), tipAmount: new Decimal(p.tipAmount), receipts: [] } : null
  })
  prismaMock.venueTransaction.create.mockResolvedValue({ id: 'vtx-1' })
  prismaMock.paymentAllocation.create.mockResolvedValue({ id: 'alloc-1' })
  prismaMock.orderItem.findMany.mockResolvedValue([])
  prismaMock.shift.findFirst.mockResolvedValue(null)
  prismaMock.cashDrawerSession.findFirst.mockResolvedValue({ id: 'caja-1' })
  prismaMock.activityLog.create.mockResolvedValue({})
  prismaMock.staff.findUnique.mockResolvedValue({ id: 'staff-1' })
  prismaMock.staffVenue.findFirst.mockResolvedValue({ id: 'sv-1', staffId: 'staff-1', venueId: 'venue-1', active: true })
  return { row, pagos, cas }
}

/** Lo que manda la cola sin red: lo que el aparato aplicó, con su llave y `isOfflineReplay`. */
const cola = (amount: number, idempotencyKey: string) => ({ amount, tip: 0, staffId: 'staff-1', idempotencyKey, isOfflineReplay: true })
const avisos = () => (logger.error as jest.Mock).mock.calls.filter(c => String(c[0]).startsWith('🚨 [Sobrepago] Se cobró MÁS'))
const bitacoras = () =>
  (prismaMock.activityLog.create as jest.Mock).mock.calls.map(c => c[0].data).filter(d => d.action === 'SOBREPAGO_DETECTADO')
const referidos = () => (enqueuePaymentEffect as jest.Mock).mock.calls.filter(c => c[1]?.kind === 'REFERRAL')

/** Lo que NO se repite sobre una venta que ya estaba cerrada: inventario, lealtad, comanda, referido, cierre y marca de cocina. */
function sinEfectosDeSaldar(cas: any[]) {
  expect(createSalePostingInTx).not.toHaveBeenCalled()
  expect(awardLoyaltyForPaidOrder).not.toHaveBeenCalled()
  expect(onOrderPaid).not.toHaveBeenCalled()
  expect(armarComandasTrasCommit).not.toHaveBeenCalled()
  expect(referidos()).toHaveLength(0)
  for (const { data } of cas) {
    expect([data.status, data.loyaltyEligibleAt, data.kitchenPendingAt]).toEqual([undefined, undefined, undefined])
  }
}

describe('S1: el reenvío del efectivo sobre una venta que otra caja YA cerró', () => {
  it('🔴 U1 PAID: A cobró $100 sin red, B cobró $100 en vivo ⇒ el reenvío se registra ÍNTEGRO, la venta sigue PAID con saldo 0, 🚨 + bitácora, cajón +$100 (hoy: 400 y $100 fuera)', async () => {
    const { row, pagos, cas } = instalarBase({ paymentStatus: 'PAID', total: 100 }, [{ amount: 100 }])

    const r = await payCashOrder('venue-1', 'order-1', cola(10000, 'cola-A'))

    expect(pagos.map(p => p.amount)).toEqual([100, 100])
    expect([row.paymentStatus, row.status, Number(row.remainingBalance), Number(row.paidAmount)]).toEqual(['PAID', 'COMPLETED', 0, 200])
    expect(cas[0].where.paymentStatus).toBe('PAID')
    expect(r).toMatchObject({ amount: 10000, changeCents: 0, orderPaymentStatus: 'PAID', remainingBalanceCents: 0, totalPaidCents: 20000 })
    expect(avisos()).toHaveLength(1)
    expect(avisos()[0][1]).toMatchObject({
      orderId: 'order-1',
      venueId: 'venue-1',
      overpaidBy: 100,
      wasAlreadyPaid: true,
      paymentId: 'payment-2',
    })
    expect(bitacoras()).toEqual([
      expect.objectContaining({
        entity: 'Order',
        entityId: 'order-1',
        venueId: 'venue-1',
        staffId: 'staff-1',
        data: expect.objectContaining({ overpaidBy: 100, wasAlreadyPaid: true, paymentId: 'payment-2' }),
      }),
    ])
    expect(postCashSaleToDrawer).toHaveBeenCalledWith(
      expect.objectContaining({ paymentId: 'payment-2', amount: 100, targetSessionId: 'caja-1' }),
    )
    sinEfectosDeSaldar(cas)
  })

  it('🔴 U2 REFUNDED: la venta se cobró y se devolvió; el reenvío de $100 se registra y la venta SIGUE REFUNDED (hoy: 409 tras 3 intentos)', async () => {
    const { row, pagos, cas } = instalarBase({ paymentStatus: 'REFUNDED', total: 100 }, [{ amount: 100 }, { amount: -100, type: 'REFUND' }])

    const r = await payCashOrder('venue-1', 'order-1', cola(10000, 'cola-R'))

    expect(pagos.filter(p => p.type === 'REGULAR').map(p => p.amount)).toEqual([100, 100])
    expect([row.paymentStatus, Number(row.remainingBalance)]).toEqual(['REFUNDED', 0])
    expect(cas[0].where.paymentStatus).toBe('REFUNDED')
    expect(r).toMatchObject({ amount: 10000, changeCents: 0, orderPaymentStatus: 'PAID', remainingBalanceCents: 0 })
    expect(avisos()).toHaveLength(1)
    expect(avisos()[0][1]).toMatchObject({ wasAlreadyPaid: true })
    expect(bitacoras()).toHaveLength(1)
    sinEfectosDeSaldar(cas)
  })

  it('U3 control: el efectivo NUEVO en vivo sobre una venta PAID sigue respondiendo 400 sin escribir nada', async () => {
    const { pagos } = instalarBase({ paymentStatus: 'PAID', total: 100 }, [{ amount: 100 }])
    await expect(payCashOrder('venue-1', 'order-1', { amount: 10000, tip: 0, staffId: 'staff-1' })).rejects.toThrow('Order is already paid')
    expect([pagos.length, avisos().length, bitacoras().length]).toEqual([1, 0, 0])
  })

  it('U3 control: el efectivo NUEVO en vivo sobre una venta REFUNDED se rechaza con 400 antes de tomar el dinero (hoy: 409 tras 3 intentos)', async () => {
    const { pagos } = instalarBase({ paymentStatus: 'REFUNDED', total: 100 }, [{ amount: 100 }, { amount: -100, type: 'REFUND' }])
    await expect(
      payCashOrder('venue-1', 'order-1', { amount: 10000, tip: 0, staffId: 'staff-1', idempotencyKey: 'vivo-R' }),
    ).rejects.toMatchObject({
      statusCode: 400,
      message: 'Order is already paid',
    })
    expect(pagos).toHaveLength(2)
  })

  it('U3 control: un reenvío de $0 sobre una venta cerrada no registra nada (400 como hoy)', async () => {
    const { pagos } = instalarBase({ paymentStatus: 'PAID', total: 100 }, [{ amount: 100 }])
    await expect(payCashOrder('venue-1', 'order-1', cola(0, 'cola-cero'))).rejects.toThrow('Order is already paid')
    expect(pagos).toHaveLength(1)
  })

  // hz:3642d917:D6 (founder, 30-nov «A, rechazarlo»): U4 cambia. Lo que la caja REGISTRA en vivo (una tarjeta cobrada en otra
  // terminal, un vale, una transferencia) es una declaración: sobre una venta cerrada recibe el 400 del efectivo y la caja lo
  // retiene en «Cobros por revisar». La MISMA tarjeta que llega por la cola (ya capturada) sigue entrando con 🚨 (S1).
  it('🔴 U4 → D6: una tarjeta de una terminal ajena registrada EN VIVO sobre una venta PAID ⇒ 400 y nada se escribe; por la cola sí entra con 🚨', async () => {
    const { row, pagos, cas } = instalarBase({ paymentStatus: 'PAID', total: 100 }, [{ amount: 100 }])
    const tarjeta = { amount: 10000, tip: 0, method: 'CREDIT_CARD', externalSource: 'Terminal BBVA', staffId: 'staff-1' } as const

    await expect(payCashOrder('venue-1', 'order-1', { ...tarjeta, idempotencyKey: 'vivo-tarjeta' })).rejects.toThrow(
      'Order is already paid',
    )
    expect(pagos.map(p => [p.amount, p.method])).toEqual([[100, 'CASH']])
    expect([row.paymentStatus, avisos().length, bitacoras().length]).toEqual(['PAID', 0, 0])

    const r = await payCashOrder('venue-1', 'order-1', { ...tarjeta, idempotencyKey: 'cola-tarjeta', isOfflineReplay: true })

    expect(pagos.map(p => [p.amount, p.method])).toEqual([
      [100, 'CASH'],
      [100, 'CREDIT_CARD'],
    ])
    expect([row.paymentStatus, r.changeCents, r.orderPaymentStatus]).toEqual(['PAID', 0, 'PAID'])
    expect([avisos().length, bitacoras().length]).toEqual([1, 1])
    sinEfectosDeSaldar(cas)
  })
})

describe('S2: el reenvío registra lo que el aparato aplicó, no lo recalcula contra el saldo de hoy', () => {
  it('🔴 U5: otra caja abonó $50 antes del reenvío de $100 ⇒ Payment de $100, PAID, efectos UNA vez, 🚨 sobrepago $50 y cambio 0 (hoy: $50 y $50 de «cambio» que nadie entregó)', async () => {
    const { row, pagos } = instalarBase({ paymentStatus: 'PARTIAL', total: 100 }, [{ amount: 50 }])

    const r = await payCashOrder('venue-1', 'order-1', cola(10000, 'cola-S2'))

    expect(pagos.map(p => p.amount)).toEqual([50, 100])
    expect([row.paymentStatus, row.status]).toEqual(['PAID', 'COMPLETED'])
    expect(r).toMatchObject({ amount: 10000, changeCents: 0, orderPaymentStatus: 'PAID', remainingBalanceCents: 0, totalPaidCents: 15000 })
    expect(avisos()).toHaveLength(1)
    expect(avisos()[0][1]).toMatchObject({ overpaidBy: 50, wasAlreadyPaid: false })
    expect(bitacoras()).toHaveLength(1)
    // Esta venta la saldó ESTE cobro: sus efectos corren una vez.
    expect([
      (createSalePostingInTx as jest.Mock).mock.calls.length,
      (awardLoyaltyForPaidOrder as jest.Mock).mock.calls.length,
      referidos().length,
    ]).toEqual([1, 1, 1])
    expect(postCashSaleToDrawer).toHaveBeenCalledWith(expect.objectContaining({ amount: 100 }))
  })

  it('U5: cuenta de $120 y reenvío de $100 ⇒ $100 registrados, PARTIAL, faltan $20, sin aviso', async () => {
    const { row, pagos } = instalarBase({ paymentStatus: 'PENDING', total: 120 })

    const r = await payCashOrder('venue-1', 'order-1', cola(10000, 'cola-120'))

    expect(pagos.map(p => p.amount)).toEqual([100])
    expect(row.paymentStatus).toBe('PARTIAL')
    expect(r).toMatchObject({ amount: 10000, changeCents: 0, orderPaymentStatus: 'PARTIAL', remainingBalanceCents: 2000 })
    expect([avisos().length, bitacoras().length]).toEqual([0, 0])
  })

  it('U3 control: el efectivo en vivo de $100 con $50 ya abonados sigue registrando $50 y devolviendo $50 de cambio', async () => {
    const { pagos } = instalarBase({ paymentStatus: 'PARTIAL', total: 100 }, [{ amount: 50 }])

    const r = await payCashOrder('venue-1', 'order-1', { amount: 10000, tip: 0, staffId: 'staff-1', idempotencyKey: 'vivo-50' })

    expect(pagos.map(p => p.amount)).toEqual([50, 50])
    expect([r.amount, r.changeCents, r.orderPaymentStatus]).toEqual([5000, 5000, 'PAID'])
    expect(avisos()).toHaveLength(0)
  })
})

describe('U6: el reenvío repetido no duplica nada', () => {
  it('🔴 la MISMA llave dos veces sobre la venta cerrada ⇒ un Payment, un aviso, un movimiento de cajón; la repetición responde lo mismo', async () => {
    const { pagos } = instalarBase({ paymentStatus: 'PAID', total: 100 }, [{ amount: 100 }])

    const primero = await payCashOrder('venue-1', 'order-1', cola(10000, 'cola-rep'))
    const repeticion = await payCashOrder('venue-1', 'order-1', cola(10000, 'cola-rep'))

    expect(pagos).toHaveLength(2)
    expect([avisos().length, bitacoras().length, (postCashSaleToDrawer as jest.Mock).mock.calls.length]).toEqual([1, 1, 1])
    expect([
      repeticion.paymentId,
      repeticion.amount,
      repeticion.changeCents,
      repeticion.orderPaymentStatus,
      repeticion.remainingBalanceCents,
    ]).toEqual([primero.paymentId, 10000, 0, 'PAID', 0])
  })

  it('🔴 la repetición sobre una venta REFUNDED responde PAID con saldo 0, igual que el primer envío (no «PARTIAL con 0»)', async () => {
    instalarBase({ paymentStatus: 'REFUNDED', total: 100 }, [{ amount: 100 }, { amount: -100, type: 'REFUND' }])

    const primero = await payCashOrder('venue-1', 'order-1', cola(10000, 'cola-rep-R'))
    const repeticion = await payCashOrder('venue-1', 'order-1', cola(10000, 'cola-rep-R'))

    expect([repeticion.paymentId, repeticion.orderPaymentStatus, repeticion.remainingBalanceCents]).toEqual([primero.paymentId, 'PAID', 0])
    expect(avisos()).toHaveLength(1)
  })

  it('🔴 carrera: la MISMA llave en dos peticiones simultáneas ⇒ un Payment y un aviso', async () => {
    const { pagos } = instalarBase({ paymentStatus: 'PAID', total: 100 }, [{ amount: 100 }])

    const resultados = await Promise.all([
      payCashOrder('venue-1', 'order-1', cola(10000, 'cola-carrera')),
      payCashOrder('venue-1', 'order-1', cola(10000, 'cola-carrera')),
    ])

    expect(pagos).toHaveLength(2)
    expect(resultados[0].paymentId).toBe(resultados[1].paymentId)
    expect([avisos().length, bitacoras().length, (postCashSaleToDrawer as jest.Mock).mock.calls.length]).toEqual([1, 1, 1])
  })

  it('dos reenvíos DISTINTOS (dos entregas de dinero) sobre la venta cerrada ⇒ dos Payments y dos avisos', async () => {
    const { pagos, row } = instalarBase({ paymentStatus: 'PAID', total: 100 }, [{ amount: 100 }])

    await Promise.all([
      payCashOrder('venue-1', 'order-1', cola(10000, 'cola-A1')),
      payCashOrder('venue-1', 'order-1', cola(10000, 'cola-A2')),
    ])

    expect(pagos.map(p => p.amount)).toEqual([100, 100, 100])
    expect([row.paymentStatus, Number(row.paidAmount)]).toEqual(['PAID', 300])
    expect(avisos()).toHaveLength(2)
  })
})

/**
 * 🔴 Ronda 2 (revisiones de ceba0df1f: opus y Codex, 17/18-oct-2026).
 *   · R2-1: Android/Windows ≤ 2.23 (defecto H1) reenvía el TOTAL de la cuenta en vez de su parte; para esa cola, como antes de S1/S2.
 *   · R2-2: una venta CANCELLED + REFUNDED que recibe dinero capturado no se reabre.
 *   · R2-4: el aviso de sobrepago sólo si de verdad sobra dinero (> $0.01), como la TPV.
 *   · R2-5: el socket emite el estado guardado (REFUNDED), no un PAID que no existe.
 *   · R2-6: dinero capturado en una mesa reasignada: se registra con su autor y queda rastro de la mesa ajena.
 */
describe('R2-1: la cola de Android/Windows ≤ 2.23 (H1) se porta como antes de S1/S2', () => {
  // H1: el aparato manda el TOTAL de la cuenta aunque sólo cobró su parte del split. El controller marca esa cola.
  const colaH1 = (amount: number, idempotencyKey: string) => ({ ...cola(amount, idempotencyKey), colaConDefectoH1: true })

  it('🔴 cuenta $100 en 2×$50: B abonó $50 y la cola ≤ 2.23 de A manda el TOTAL ($100) ⇒ $50 registrados y $50 de cambio, PAID, sin aviso (S2 registraba $100: faltante falso de $50)', async () => {
    const { row, pagos } = instalarBase({ paymentStatus: 'PARTIAL', total: 100 }, [{ amount: 50 }])

    const r = await payCashOrder('venue-1', 'order-1', colaH1(10000, 'h1-split'))

    expect(pagos.map(p => p.amount)).toEqual([50, 50])
    expect(row.paymentStatus).toBe('PAID')
    expect(r).toMatchObject({ amount: 5000, changeCents: 5000, orderPaymentStatus: 'PAID', remainingBalanceCents: 0 })
    expect([avisos().length, bitacoras().length]).toEqual([0, 0])
    expect(postCashSaleToDrawer).toHaveBeenCalledWith(expect.objectContaining({ amount: 50 }))
  })

  it('🔴 orden 2×$50 toda sin red: el primer reenvío ya la dejó PAID ⇒ el segundo (también por el TOTAL) recibe 400 como antes, nada se escribe (S1 registraba $200 por $100)', async () => {
    const { pagos } = instalarBase({ paymentStatus: 'PAID', total: 100 }, [{ amount: 100 }])

    await expect(payCashOrder('venue-1', 'order-1', colaH1(10000, 'h1-paid'))).rejects.toMatchObject({
      statusCode: 400,
      message: 'Order is already paid',
    })
    expect([pagos.length, avisos().length, bitacoras().length]).toEqual([1, 0, 0])
  })

  it('🔴 venta REFUNDED ⇒ 409 tras los intentos, como antes, y nada se escribe', async () => {
    const { pagos } = instalarBase({ paymentStatus: 'REFUNDED', total: 100 }, [{ amount: 100 }, { amount: -100, type: 'REFUND' }])

    await expect(payCashOrder('venue-1', 'order-1', colaH1(10000, 'h1-refunded'))).rejects.toMatchObject({
      statusCode: 409,
      code: 'ORDER_PAYMENT_CONFLICT',
    })
    expect(pagos).toHaveLength(2)
  })

  it('control: la MISMA cola sin la marca (iOS, Android ≥ 2.24) sigue con S2: $100 registrados', async () => {
    const { pagos } = instalarBase({ paymentStatus: 'PARTIAL', total: 100 }, [{ amount: 50 }])
    const r = await payCashOrder('venue-1', 'order-1', cola(10000, 'sin-h1'))
    expect([pagos.map(p => p.amount), r.amount, r.changeCents]).toEqual([[50, 100], 10000, 0])
  })
})

describe('R2-2: recibir dinero nunca reabre una venta cerrada (CANCELLED + REFUNDED)', () => {
  const reaperturas = () =>
    (prismaMock.activityLog.create as jest.Mock).mock.calls
      .map(c => c[0].data)
      .filter(d => d.action === 'ORDER_REOPENED_BY_CAPTURED_PAYMENT')

  it('🔴 venta devuelta y luego cancelada + reenvío de $100 ⇒ el Payment queda, sigue CANCELLED/REFUNDED con saldo 0 y 🚨, sin reabrirse (antes: PENDING/REFUNDED + ORDER_REOPENED_BY_CAPTURED_PAYMENT)', async () => {
    const { row, pagos, cas } = instalarBase({ paymentStatus: 'REFUNDED', status: 'CANCELLED', total: 100 }, [
      { amount: 100 },
      { amount: -100, type: 'REFUND' },
    ])

    const r = await payCashOrder('venue-1', 'order-1', cola(10000, 'cancelada-devuelta'))

    expect(pagos.filter(p => p.type === 'REGULAR').map(p => p.amount)).toEqual([100, 100])
    expect([row.status, row.paymentStatus, Number(row.remainingBalance)]).toEqual(['CANCELLED', 'REFUNDED', 0])
    expect(reaperturas()).toHaveLength(0)
    expect(r).toMatchObject({ amount: 10000, changeCents: 0, orderPaymentStatus: 'PAID', remainingBalanceCents: 0 })
    expect(avisos()).toHaveLength(1)
    sinEfectosDeSaldar(cas)
  })

  it('control: la cancelada que DEBE (PENDING) sigue reabriéndose al recibir el dinero capturado', async () => {
    const { row } = instalarBase({ paymentStatus: 'PENDING', status: 'CANCELLED', total: 100 })

    await payCashOrder('venue-1', 'order-1', cola(10000, 'cancelada-debe'))

    expect(reaperturas()).toHaveLength(1)
    expect([row.paymentStatus, row.status]).toEqual(['PAID', 'COMPLETED'])
  })
})

/**
 * 🔴 R4-2 (Codex r3, P2; la misma raíz que R2-2 en el POS): una venta CERRADA conserva su estado operativo (sigue cancelada), pero su
 * aritmética es la de cuando se cobró: base E IVA aparte. Con la aritmética de cancelada el IVA desaparecía del total: venta de
 * $100 + $16 devuelta y cancelada + propina sola de $50 guardaba $150 contra $166 cobrados y gritaba un sobrepago FALSO de $16.
 */
describe('R4-2: venta cancelada ya cobrada con IVA aparte: lo guardado y el aviso salen del MISMO total', () => {
  const conIvaAparte = (row: any) => Object.assign(row, { taxAmount: new Decimal(16), contratoDePrecio: 'IVA_APARTE' })
  const devueltaYCancelada = () => {
    const base = instalarBase({ paymentStatus: 'REFUNDED', status: 'CANCELLED', total: 100 }, [
      { amount: 116 },
      { amount: -116, type: 'REFUND' },
    ])
    conIvaAparte(base.row)
    return base
  }

  it('🔴 propina sola de $50 ⇒ total guardado $166 (base + IVA + propina), sigue CANCELLED/REFUNDED, sin sobrepago falso', async () => {
    const { row, cas } = devueltaYCancelada()

    await payCashOrder('venue-1', 'order-1', { ...cola(0, 'r4-2-propina'), tip: 5000 })

    expect([row.status, row.paymentStatus, Number(row.remainingBalance)]).toEqual(['CANCELLED', 'REFUNDED', 0])
    expect(Number(cas.at(-1).data.total)).toBe(166)
    expect([avisos().length, bitacoras().length]).toEqual([0, 0])
    sinEfectosDeSaldar(cas)
  })

  it('🔴 $10 de más ⇒ total guardado $116 y el aviso dice el MISMO total y el sobrepago real de $10', async () => {
    const { cas } = devueltaYCancelada()

    await payCashOrder('venue-1', 'order-1', cola(1000, 'r4-2-diez'))

    expect(Number(cas.at(-1).data.total)).toBe(116)
    expect(avisos()).toHaveLength(1)
    expect(avisos()[0][1]).toMatchObject({ orderTotal: 116, totalPaid: 126, overpaidBy: 10 })
  })

  it('control: la cancelada que DEBE con IVA aparte se reabre y cobra su IVA como siempre ($100 de $116 ⇒ PARTIAL, faltan $16)', async () => {
    const { row, cas } = instalarBase({ paymentStatus: 'PENDING', status: 'CANCELLED', total: 100 })
    conIvaAparte(row)

    await payCashOrder('venue-1', 'order-1', cola(10000, 'r4-2-debe'))

    expect([row.status, row.paymentStatus, Number(row.remainingBalance), Number(cas.at(-1).data.total)]).toEqual([
      'PENDING',
      'PARTIAL',
      16,
      116,
    ])
  })
})

describe('R2-4: el aviso de sobrepago sólo si sobra dinero (como la TPV: > $0.01)', () => {
  it('🔴 reenvío de SÓLO propina ($50) sobre una venta PAID ⇒ se registra sin aviso: no sobra nada (antes: 🚨 «Se cobró MÁS» con $0)', async () => {
    const { pagos } = instalarBase({ paymentStatus: 'PAID', total: 100 }, [{ amount: 100 }])

    await payCashOrder('venue-1', 'order-1', { ...cola(0, 'solo-propina'), tip: 5000 })

    expect(pagos.map(p => [p.amount, p.tipAmount])).toEqual([
      [100, 0],
      [0, 50],
    ])
    expect([avisos().length, bitacoras().length]).toEqual([0, 0])
  })

  it('🔴 venta PAID con lo cobrado BAJO el total (el panel corrigió $100 → $80) + reenvío de $10 ⇒ sin aviso (antes: 🚨 con −$10)', async () => {
    instalarBase({ paymentStatus: 'PAID', total: 100 }, [{ amount: 80 }])

    await payCashOrder('venue-1', 'order-1', cola(1000, 'r8-1'))

    expect([avisos().length, bitacoras().length]).toEqual([0, 0])
  })
})

describe('R2-5: el socket emite el estado guardado', () => {
  it('🔴 reenvío sobre una venta REFUNDED ⇒ ORDER_UPDATED dice REFUNDED (antes: PAID, un estado que no existe); la respuesta sigue PAID/0', async () => {
    const broadcastToVenue = jest.fn()
    ;(socketManager.getBroadcastingService as jest.Mock).mockReturnValue({ broadcastToVenue })
    try {
      instalarBase({ paymentStatus: 'REFUNDED', total: 100 }, [{ amount: 100 }, { amount: -100, type: 'REFUND' }])

      const r = await payCashOrder('venue-1', 'order-1', cola(10000, 'socket-R'))

      const actualizadas = broadcastToVenue.mock.calls.filter(c => c[1] === 'order_updated')
      expect(actualizadas.map(c => c[2].paymentStatus)).toEqual(['REFUNDED'])
      expect(r.orderPaymentStatus).toBe('PAID')
    } finally {
      ;(socketManager.getBroadcastingService as jest.Mock).mockReturnValue(null)
    }
  })
})

describe('R2-6: dinero capturado en una mesa que reasignaron', () => {
  // `logAction` (fire-and-forget, fuera de la transacción) está simulado para toda la suite en `tests/__helpers__/setup.ts`.
  const marcas = () => (logAction as jest.Mock).mock.calls.map(c => c[0]).filter(d => d.action === 'CAPTURED_PAYMENT_ON_FOREIGN_TABLE')

  it('🔴 Ana cobró $100 sin red, la mesa pasó a Beto ⇒ el Payment es de Ana y queda rastro de la mesa ajena; el reintento no deja otro', async () => {
    const { pagos } = instalarBase({ paymentStatus: 'PENDING', total: 100 })
    const entrada = { ...cola(10000, 'mesa-ajena'), mesaAjena: { ownerId: 'staff-beto', ownerName: 'Beto Bravo' } }

    await payCashOrder('venue-1', 'order-1', entrada)
    await payCashOrder('venue-1', 'order-1', entrada)

    expect(pagos.map(p => p.amount)).toEqual([100])
    expect(prismaMock.payment.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ processedById: 'staff-1' }) }),
    )
    expect(marcas()).toEqual([
      expect.objectContaining({
        entity: 'Order',
        entityId: 'order-1',
        venueId: 'venue-1',
        staffId: 'staff-1',
        data: expect.objectContaining({ paymentId: 'payment-1', tableOwnerId: 'staff-beto', tableOwnerName: 'Beto Bravo' }),
      }),
    ])
  })

  it('control: sin mesa ajena no hay rastro', async () => {
    instalarBase({ paymentStatus: 'PENDING', total: 100 })
    await payCashOrder('venue-1', 'order-1', cola(10000, 'mesa-propia'))
    expect(marcas()).toHaveLength(0)
  })
})

/**
 * 🔴 R5-1 (Codex r4, P2 R): la propiedad de mesa deja pasar a Ana SÓLO a recuperar el pago de su llave K (mesa ya de Beto). Si un
 * administrador borra ese pago entre la consulta del middleware y la del servicio, antes se creaba un pago NUEVO en la mesa ajena.
 * Ahora `soloRecuperarPago` se comprueba antes de cualquier creación: sin el cobro, el mismo 403 de mesa ajena.
 */
describe('R5-1: autorizada sólo a recuperar el pago de su llave', () => {
  const BETO = { ownerId: 'staff-beto', ownerName: 'Beto Bravo' }
  const enVivo = (amount: number, idempotencyKey: string) => ({
    amount,
    tip: 0,
    staffId: 'staff-1',
    idempotencyKey,
    soloRecuperarPago: BETO,
  })

  it.each([
    ['$0 (cuenta cortesiada)', 0, { paymentStatus: 'PAID' as const, total: 0 }],
    ['$50 en vivo sobre una cuenta que debe', 5000, { paymentStatus: 'PARTIAL' as const, total: 100 }],
  ])('🔴 el pago de K se borró antes de releerlo ⇒ %s: 403 TABLE_OWNED_BY_OTHER y ningún pago nuevo', async (_caso, amount, base) => {
    const { pagos, cas } = instalarBase(base) // K ya no existe: lo borraron entre las dos consultas.

    const error = await payCashOrder('venue-1', 'order-1', enVivo(amount, 'llave-K')).catch(e => e)

    expect(error).toMatchObject({ statusCode: 403, code: 'TABLE_OWNED_BY_OTHER', dueno: BETO })
    expect(prismaMock.payment.create).not.toHaveBeenCalled()
    expect(prismaMock.$transaction).not.toHaveBeenCalled()
    expect([pagos.length, cas.length]).toEqual([0, 0])
  })

  it('🔴 la llave K es de OTRA orden ⇒ el mismo 403 (no el 409 de llave ajena), sin escribir nada', async () => {
    instalarBase({ paymentStatus: 'PARTIAL', total: 100 }, [{ amount: 20, idempotencyKey: 'llave-K' }])
    prismaMock.payment.findUnique.mockResolvedValueOnce({ id: 'otro', orderId: 'order-otra', status: 'COMPLETED', type: 'REGULAR' } as any)

    await expect(payCashOrder('venue-1', 'order-1', enVivo(5000, 'llave-K'))).rejects.toMatchObject({
      statusCode: 403,
      code: 'TABLE_OWNED_BY_OTHER',
    })
    expect(prismaMock.payment.create).not.toHaveBeenCalled()
  })

  it('control: el pago de K sigue ahí ⇒ se devuelve ESE pago ($20), sin crear otro ni rastro de mesa ajena', async () => {
    const { pagos } = instalarBase({ paymentStatus: 'PARTIAL', total: 100 }, [{ amount: 20, idempotencyKey: 'llave-K' }])

    const r = await payCashOrder('venue-1', 'order-1', enVivo(5000, 'llave-K'))

    expect([r.paymentId, r.amount, r.status]).toEqual(['previo-1', 2000, 'COMPLETED'])
    expect(pagos).toHaveLength(1)
    expect(prismaMock.payment.create).not.toHaveBeenCalled()
  })

  it('control: sin la marca, la misma llave borrada es un cobro nuevo como siempre (mesa propia)', async () => {
    const { pagos } = instalarBase({ paymentStatus: 'PENDING', total: 100 })
    await payCashOrder('venue-1', 'order-1', { amount: 5000, tip: 0, staffId: 'staff-1', idempotencyKey: 'llave-K' })
    expect(pagos.map(p => p.amount)).toEqual([50])
  })
})

/**
 * D20 (hz:72be07e6:D20): el reductor de la cola contesta un cobro que YA está en la base a otra sesión del mismo aparato (o sin el
 * permiso de hoy). Pide SÓLO la respuesta de ese cobro: `soloDevolverElCobroDeLaLlave` nunca llega al camino del pago nuevo.
 */
describe('D20: sólo devolver el cobro que ya tiene esta llave', () => {
  const soloDevolver = (amount: number, idempotencyKey: string) => ({
    amount,
    tip: 0,
    staffId: 'staff-1',
    idempotencyKey,
    isOfflineReplay: true,
    soloDevolverElCobroDeLaLlave: true as const,
  })

  it('con el cobro de la llave ⇒ devuelve ESE cobro, igual que un reintento, sin crear otro', async () => {
    const { pagos, cas } = instalarBase({ paymentStatus: 'PAID', total: 50 }, [{ amount: 50, idempotencyKey: 'llave-K' }])

    const r = await payCashOrder('venue-1', 'order-1', soloDevolver(5000, 'llave-K'))

    expect([r.paymentId, r.amount, r.changeCents, r.status]).toEqual(['previo-1', 5000, 0, 'COMPLETED'])
    expect(pagos).toHaveLength(1)
    expect(cas).toHaveLength(0)
    expect(prismaMock.payment.create).not.toHaveBeenCalled()
    expect(prismaMock.$transaction).not.toHaveBeenCalled()
  })

  it.each([
    ['no hay pago con la llave', [] as Array<Partial<Pago>>, null],
    ['el pago de la llave no se completó', [{ amount: 50, status: 'FAILED' as const, idempotencyKey: 'llave-K' }], null],
    ['la llave es de una devolución', [{ amount: -50, type: 'REFUND' as const, idempotencyKey: 'llave-K' }], null],
    ['la llave es de OTRA cuenta', [] as Array<Partial<Pago>>, { id: 'otro', orderId: 'order-otra', status: 'COMPLETED', type: 'REGULAR' }],
  ])('🔴 %s ⇒ 409 COBRO_DE_LA_LLAVE_NO_ENCONTRADO y nada se escribe', async (_caso, previos, deOtraCuenta) => {
    const { pagos, cas } = instalarBase({ paymentStatus: 'PARTIAL', total: 100 }, previos)
    if (deOtraCuenta) prismaMock.payment.findUnique.mockResolvedValueOnce({ ...deOtraCuenta, receipts: [] } as any)

    const error = await payCashOrder('venue-1', 'order-1', soloDevolver(5000, 'llave-K')).catch(e => e)

    expect(error).toMatchObject({ statusCode: 409, code: 'COBRO_DE_LA_LLAVE_NO_ENCONTRADO' })
    expect(prismaMock.payment.create).not.toHaveBeenCalled()
    expect(prismaMock.$transaction).not.toHaveBeenCalled()
    expect([pagos.length, cas.length]).toEqual([previos.length, 0])
  })
})

/**
 * 🔴 R5-2 (Codex r4, P2 E): el retorno idempotente respondía `status: 'COMPLETED'` fijo con lo que encontrara la llave. Un intento
 * FAILED de $100 se presentaba como cobro de $100 (la cuenta seguía debiendo $100) y una devolución de −$100 como cobro con $100 de
 * cambio. Sólo un cobro completado de esta orden es «la misma operación»; lo demás ⇒ 409 sin escribir nada.
 */
describe('R5-2: la llave de un intento fallido o de una devolución no es «el mismo cobro»', () => {
  it.each([
    ['un intento FAILED de $100', { amount: 100, status: 'FAILED' as const, idempotencyKey: 'llave-F' }, 10000, 'llave-F'],
    ['una devolución (REFUND) de −$100', { amount: -100, type: 'REFUND' as const, idempotencyKey: 'llave-R' }, 0, 'llave-R'],
  ])('🔴 %s ⇒ 409 IDEMPOTENCY_KEY_REUSED, ni COMPLETED ni cambio ni pago nuevo', async (_caso, previo, amount, llave) => {
    const { pagos, cas } = instalarBase({ paymentStatus: 'PARTIAL', total: 100 }, [previo])

    await expect(payCashOrder('venue-1', 'order-1', { amount, tip: 0, staffId: 'staff-1', idempotencyKey: llave })).rejects.toMatchObject({
      statusCode: 409,
      code: 'IDEMPOTENCY_KEY_REUSED',
    })
    expect(prismaMock.payment.create).not.toHaveBeenCalled()
    expect([pagos.length, cas.length]).toEqual([1, 0])
  })

  it('🔴 la cola sin red (isOfflineReplay) con la llave de un intento FAILED ⇒ el mismo 409: no se afirma un cobro que no ocurrió', async () => {
    instalarBase({ paymentStatus: 'PENDING', total: 100 }, [{ amount: 100, status: 'FAILED', idempotencyKey: 'cola-F' }])
    await expect(payCashOrder('venue-1', 'order-1', cola(10000, 'cola-F'))).rejects.toMatchObject({
      statusCode: 409,
      code: 'IDEMPOTENCY_KEY_REUSED',
    })
    expect(prismaMock.payment.create).not.toHaveBeenCalled()
  })

  it('🔴 carrera: bajo el candado la llave resulta ser de un intento FAILED ⇒ 409 por la red de la carrera, sin crear', async () => {
    instalarBase({ paymentStatus: 'PENDING', total: 100 })
    // Ni la consulta rápida ni el punto bajo el candado (R8) ven la llave; al crear choca con el índice único (P2002: la escribió otra
    // orden después del punto) y el «ganador» es un intento FAILED. La red de la carrera sigue aplicando R5-2.
    prismaMock.payment.findUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        id: 'f-1',
        orderId: 'order-1',
        status: 'FAILED',
        type: 'REGULAR',
        amount: new Decimal(100),
        tipAmount: new Decimal(0),
        receipts: [],
      } as any)
    prismaMock.payment.create.mockRejectedValueOnce(Object.assign(new Error('Unique constraint failed'), { code: 'P2002' }))

    await expect(
      payCashOrder('venue-1', 'order-1', { amount: 10000, tip: 0, staffId: 'staff-1', idempotencyKey: 'llave-c' }),
    ).rejects.toMatchObject({
      statusCode: 409,
      code: 'IDEMPOTENCY_KEY_REUSED',
    })
  })
})

/**
 * 🔴 R6-2 (Codex r5 #2, P2): A y B mandan la MISMA llave; B consultó la llave antes de que A confirmara. Bajo el candado veía la venta
 * cerrada (o el saldo) y rechazaba con 400 en vez de devolver el cobro de A. Ahora, antes de esos rechazos, la llave se busca otra vez
 * bajo el candado y sale por la red de la carrera, con las reglas de R5-2 (un intento FAILED o una devolución ⇒ 409).
 */
describe('R6-2: el reintento simultáneo con la misma llave', () => {
  it.each([
    ['en vivo, $100', 10000, {}, 100],
    ['cola Android/Windows ≤ 2.23 (H1), $100', 10000, { isOfflineReplay: true, colaConDefectoH1: true }, 100],
    ['cortesía de $0', 0, {}, 0],
  ])(
    '🔴 %s: la consulta rápida no vio a A y bajo el candado la venta ya está PAID ⇒ el MISMO cobro de A, sin 400 ni pago nuevo',
    async (_caso, amount, extra, total) => {
      const { pagos, cas } = instalarBase({ paymentStatus: 'PAID', total }, [{ amount: total, idempotencyKey: 'llave-K' }])
      prismaMock.payment.findUnique.mockResolvedValueOnce(null) // la consulta rápida de B, antes de que A confirmara

      const r = await payCashOrder('venue-1', 'order-1', { amount, tip: 0, staffId: 'staff-1', idempotencyKey: 'llave-K', ...extra })

      expect([r.paymentId, r.status, r.amount]).toEqual(['previo-1', 'COMPLETED', total * 100])
      expect([pagos.length, cas.length]).toEqual([1, 0])
      expect(prismaMock.payment.create).not.toHaveBeenCalled()
    },
  )

  it('🔴 por saldo: un $0 con la llave que bajo el candado ya tiene su cobro ⇒ ese cobro, no «Esta cuenta debe…»', async () => {
    const { pagos } = instalarBase({ paymentStatus: 'PENDING', total: 100 }, [{ amount: 0, idempotencyKey: 'llave-0' }])
    prismaMock.payment.findUnique.mockResolvedValueOnce(null)

    const r = await payCashOrder('venue-1', 'order-1', { amount: 0, tip: 0, staffId: 'staff-1', idempotencyKey: 'llave-0' })

    expect([r.paymentId, r.status]).toEqual(['previo-1', 'COMPLETED'])
    expect(pagos).toHaveLength(1)
  })

  it('🔴 bajo el candado la llave es de un intento FAILED ⇒ 409 IDEMPOTENCY_KEY_REUSED (R5-2), no el 400 de «ya pagada»', async () => {
    instalarBase({ paymentStatus: 'PAID', total: 100 }, [{ amount: 100 }, { amount: 100, status: 'FAILED', idempotencyKey: 'llave-F' }])
    prismaMock.payment.findUnique.mockResolvedValueOnce(null)

    await expect(
      payCashOrder('venue-1', 'order-1', { amount: 10000, tip: 0, staffId: 'staff-1', idempotencyKey: 'llave-F' }),
    ).rejects.toMatchObject({ statusCode: 409, code: 'IDEMPOTENCY_KEY_REUSED' })
    expect(prismaMock.payment.create).not.toHaveBeenCalled()
  })

  it('control: sin pago con esa llave, la venta cerrada sigue rechazando el cobro nuevo con 400 «ya pagada»', async () => {
    instalarBase({ paymentStatus: 'PAID', total: 100 }, [{ amount: 100 }])
    await expect(
      payCashOrder('venue-1', 'order-1', { amount: 10000, tip: 0, staffId: 'staff-1', idempotencyKey: 'llave-nueva' }),
    ).rejects.toMatchObject({ statusCode: 400, message: 'Order is already paid' })
    expect(prismaMock.payment.create).not.toHaveBeenCalled()
  })
})

/**
 * 🔴 R6-3 (Codex r5 #3, P2): la propiedad de mesa se revisaba antes del candado. Si la cuenta pasa a Beto en esa ventana, el cobro NUEVO
 * de Ana (un $0 que cierra la cortesía, o efectivo en vivo) se creaba sobre la mesa de Beto. Ahora se vuelve a revisar bajo el candado
 * con la MISMA regla (`propiedadDeMesa`, marca interna del middleware o del reducer). El dinero capturado sigue y deja su rastro.
 */
describe('R6-3: la propiedad de mesa otra vez, bajo el candado', () => {
  const marcas = () => (logAction as jest.Mock).mock.calls.map(c => c[0]).filter(d => d.action === 'CAPTURED_PAYMENT_ON_FOREIGN_TABLE')
  const propiedad = (puede = false) => ({ userId: 'staff-1', puedeCobrarAjena: jest.fn().mockResolvedValue(puede) })
  const deMesa = (row: Record<string, unknown>, servedById: string | null) =>
    Object.assign(row, {
      tableId: 'mesa-1',
      servedById,
      servedBy: servedById === 'staff-beto' ? { firstName: 'Beto', lastName: 'Bravo' } : null,
    })

  it.each([
    ['$0 que cierra la cortesía', 0, 0],
    ['$50 en vivo', 5000, 100],
  ])(
    '🔴 %s de Ana; bajo el candado la cuenta ya es de Beto ⇒ 403 TABLE_OWNED_BY_OTHER con Beto y ningún pago',
    async (_caso, amount, total) => {
      const { row, pagos, cas } = instalarBase({ paymentStatus: 'PENDING', total })
      deMesa(row, 'staff-beto')

      const error = await payCashOrder('venue-1', 'order-1', {
        amount,
        tip: 0,
        staffId: 'staff-1',
        idempotencyKey: 'llave-nueva',
        propiedadDeMesa: propiedad(false),
      }).catch(e => e)

      expect(error).toMatchObject({
        statusCode: 403,
        code: 'TABLE_OWNED_BY_OTHER',
        dueno: { ownerId: 'staff-beto', ownerName: 'Beto Bravo' },
      })
      expect(prismaMock.payment.create).not.toHaveBeenCalled()
      expect([pagos.length, cas.length]).toEqual([0, 0])
    },
  )

  it('control: con `tables:pay-any` o `tables:manage-all` (la misma regla del middleware) ⇒ cobra la mesa de Beto', async () => {
    const { row, pagos } = instalarBase({ paymentStatus: 'PENDING', total: 100 })
    deMesa(row, 'staff-beto')
    const p = propiedad(true)

    await payCashOrder('venue-1', 'order-1', { amount: 10000, tip: 0, staffId: 'staff-1', idempotencyKey: 'k', propiedadDeMesa: p })

    expect(pagos.map(x => x.amount)).toEqual([100])
    expect(p.puedeCobrarAjena).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['sigue siendo de Ana', 'staff-1', 'mesa-1'],
    ['sin dueño', null, 'mesa-1'],
    ['mostrador (sin mesa)', 'staff-beto', null],
  ])('control: %s ⇒ cobra sin preguntar permisos', async (_caso, servedById, tableId) => {
    const { row, pagos } = instalarBase({ paymentStatus: 'PENDING', total: 100 })
    Object.assign(deMesa(row, servedById), { tableId })
    const p = propiedad(false)

    await payCashOrder('venue-1', 'order-1', { amount: 10000, tip: 0, staffId: 'staff-1', idempotencyKey: 'k', propiedadDeMesa: p })

    expect(pagos.map(x => x.amount)).toEqual([100])
    expect(p.puedeCobrarAjena).not.toHaveBeenCalled()
  })

  it('🔴 dinero CAPTURADO (la cola, $100) sobre la cuenta que pasó a Beto en esa ventana ⇒ se registra a nombre de Ana y deja el rastro de la mesa ajena', async () => {
    const { row, pagos } = instalarBase({ paymentStatus: 'PENDING', total: 100 })
    deMesa(row, 'staff-beto')

    await payCashOrder('venue-1', 'order-1', { ...cola(10000, 'cola-K'), propiedadDeMesa: propiedad(false) })

    expect(pagos.map(x => x.amount)).toEqual([100])
    expect(marcas()).toEqual([
      expect.objectContaining({
        staffId: 'staff-1',
        data: expect.objectContaining({ paymentId: 'payment-1', tableOwnerId: 'staff-beto', tableOwnerName: 'Beto Bravo' }),
      }),
    ])
  })

  /**
   * 🔴 R7-1 (Codex r6 #1, P1): la excepción de dinero capturado bajo el candado miraba la marca de replay. Una transferencia, una tarjeta
   * externa, OTHER o un tipo del catálogo con fondos externos registrados EN VIVO ya son dinero que el negocio recibió (`esCobroNuevo`
   * los clasifica así): si la cuenta pasa a Beto en esa ventana, recibían 403 y el dinero quedaba fuera. Ahora decide la MISMA
   * clasificación del servicio; el efectivo nuevo en vivo y el $0 siguen en 403.
   */
  it.each([['BANK_TRANSFER'], ['CREDIT_CARD'], ['DEBIT_CARD'], ['OTHER']])(
    '🔴 R7-1: %s EN VIVO de Ana ($100 ya recibidos) sobre la cuenta que pasó a Beto bajo el candado ⇒ se registra y deja el rastro UNA vez (antes: 403)',
    async method => {
      const { row, pagos } = instalarBase({ paymentStatus: 'PENDING', total: 100 })
      deMesa(row, 'staff-beto')

      await payCashOrder('venue-1', 'order-1', {
        amount: 10000,
        tip: 0,
        staffId: 'staff-1',
        idempotencyKey: `vivo-${method}`,
        method: method as never,
        propiedadDeMesa: propiedad(false),
      })

      expect(pagos.map(x => [x.amount, x.method])).toEqual([[100, method]])
      expect(marcas()).toEqual([
        expect.objectContaining({
          staffId: 'staff-1',
          data: expect.objectContaining({ paymentId: 'payment-1', tableOwnerId: 'staff-beto' }),
        }),
      ])
    },
  )

  describe('R7-1: tipo del catálogo', () => {
    const tender = (countsAsCash: boolean) => ({
      tenderTypeId: 'tender-1',
      tenderRevision: 1,
      method: (countsAsCash ? 'CASH' : 'OTHER') as never,
      tenderLabel: countsAsCash ? 'Efectivo dólares' : 'Uber Eats',
      tenderCountsAsCash: countsAsCash,
      tenderCaptureTip: true,
      tenderSatFormaPago: null,
      tenderCommissionPercent: null,
      fundsFlow: (countsAsCash ? 'CASH_DRAWER' : 'EXTERNAL_RECORDED') as never,
    })
    const conTender = (countsAsCash: boolean) =>
      jest
        .spyOn(require('@/services/dashboard/tenderType.dashboard.service'), 'resolveTenderForCharge')
        .mockResolvedValue(tender(countsAsCash))
    afterEach(() => jest.restoreAllMocks())

    it('🔴 con fondos externos EN VIVO ⇒ se registra con el rastro de la mesa ajena (antes: 403)', async () => {
      conTender(false)
      const { row, pagos } = instalarBase({ paymentStatus: 'PENDING', total: 100 })
      deMesa(row, 'staff-beto')

      await payCashOrder('venue-1', 'order-1', {
        amount: 10000,
        tip: 0,
        staffId: 'staff-1',
        idempotencyKey: 'vivo-uber',
        tenderTypeId: 'tender-1',
        tenderRevision: 1,
        propiedadDeMesa: propiedad(false),
      })

      expect(pagos.map(x => x.amount)).toEqual([100])
      expect(marcas()).toHaveLength(1)
    })

    it('control: un tipo del catálogo que ENTRA AL CAJÓN, en vivo, sigue siendo cobro nuevo ⇒ 403 y ningún pago', async () => {
      conTender(true)
      const { row, pagos } = instalarBase({ paymentStatus: 'PENDING', total: 100 })
      deMesa(row, 'staff-beto')

      await expect(
        payCashOrder('venue-1', 'order-1', {
          amount: 10000,
          tip: 0,
          staffId: 'staff-1',
          idempotencyKey: 'vivo-dolares',
          tenderTypeId: 'tender-1',
          tenderRevision: 1,
          propiedadDeMesa: propiedad(false),
        }),
      ).rejects.toMatchObject({ statusCode: 403, code: 'TABLE_OWNED_BY_OTHER' })
      expect(pagos).toHaveLength(0)
    })
  })

  it.each([
    ['efectivo nuevo en vivo, $100', 'CASH', 10000, 100],
    ['transferencia en vivo de $0 (cuenta cortesiada)', 'BANK_TRANSFER', 0, 0],
  ])('control R7-1: %s sobre la cuenta que pasó a Beto ⇒ sigue 403 y ningún pago', async (_caso, method, amount, total) => {
    const { row, pagos } = instalarBase({ paymentStatus: 'PENDING', total })
    deMesa(row, 'staff-beto')

    await expect(
      payCashOrder('venue-1', 'order-1', {
        amount,
        tip: 0,
        staffId: 'staff-1',
        idempotencyKey: `control-${method}`,
        method: method as never,
        propiedadDeMesa: propiedad(false),
      }),
    ).rejects.toMatchObject({ statusCode: 403, code: 'TABLE_OWNED_BY_OTHER' })
    expect(pagos).toHaveLength(0)
    expect(marcas()).toEqual([])
  })

  it('control: sin la marca (propiedad de mesa apagada) nada cambia: cobra la mesa ajena como siempre', async () => {
    const { row, pagos } = instalarBase({ paymentStatus: 'PENDING', total: 100 })
    deMesa(row, 'staff-beto')
    await payCashOrder('venue-1', 'order-1', { amount: 10000, tip: 0, staffId: 'staff-1', idempotencyKey: 'k' })
    expect(pagos.map(x => x.amount)).toEqual([100])
  })
})

/**
 * 🔴 R8 (rediseño; Codex r5 #2, r6 #2 y r7 #1 son la MISMA familia): «un reintento con la misma llave responde distinto a la primera
 * vez». La causa común: validaciones de estado que puede cambiar entre los dos (catálogo, venta cerrada o cancelada, saldo, sesión de
 * vales, propiedad de mesa, personal) corrían ANTES de buscar la llave bajo el candado. Ahora, ya con los candados, la llave decide
 * PRIMERO: un cobro completado de esta orden se devuelve sin correr ninguna otra regla. Modelo de la carrera: la consulta rápida de B
 * no vio el cobro de A (`mockResolvedValueOnce(null)`); bajo el candado ya está confirmado y, entre los dos, algo cambió.
 */
describe('R8: el punto único de la llave, bajo el candado, antes de cualquier regla de estado', () => {
  const tenderSvc = () => require('@/services/dashboard/tenderType.dashboard.service')
  const rechazoDelCatalogo = (mensaje: string) =>
    jest.spyOn(tenderSvc(), 'resolveTenderForCharge').mockRejectedValue(Object.assign(new Error(mensaje), { statusCode: 400 }))
  afterEach(() => jest.restoreAllMocks())

  const VIAS = [
    ['en vivo', {}],
    ['cola moderna', { isOfflineReplay: true }],
    ['cola Android/Windows ≤ 2.23 (H1)', { isOfflineReplay: true, colaConDefectoH1: true }],
  ] as const
  /** El abono de $50 de A con K ya confirmado (cuenta de $100); B no lo vio en su consulta rápida. */
  const abonoConfirmadoDeA = (base: { paymentStatus?: 'PARTIAL' | 'PAID' | 'REFUNDED'; status?: string } = {}) => {
    const db = instalarBase({ paymentStatus: base.paymentStatus ?? 'PARTIAL', status: base.status, total: 100 }, [
      { amount: 50, idempotencyKey: 'llave-K', method: 'OTHER' },
    ])
    prismaMock.payment.findUnique.mockResolvedValueOnce(null) // la consulta rápida de B, antes de que A confirmara
    return db
  }
  const reintentoDeB = (extra: Record<string, unknown> = {}) =>
    payCashOrder('venue-1', 'order-1', { amount: 5000, tip: 0, staffId: 'staff-1', idempotencyKey: 'llave-K', ...extra })
  /** EXACTAMENTE lo de la primera vez: el mismo pago, su importe y su método; ni cobro nuevo ni otra escritura. */
  const comoLaPrimeraVez = (r: Awaited<ReturnType<typeof payCashOrder>>, db: ReturnType<typeof instalarBase>) => {
    expect([r.paymentId, r.status, r.amount, r.tipAmount, r.method, r.changeCents]).toEqual(['previo-1', 'COMPLETED', 5000, 0, 'OTHER', 0])
    expect([db.pagos.length, db.cas.length]).toEqual([1, 0])
    expect(prismaMock.payment.create).not.toHaveBeenCalled()
  }

  describe.each(VIAS)('%s', (_via, via) => {
    it.each([
      ['el tipo del catálogo se RENOMBRÓ (cambió de versión)', 'El tipo de pago "Uber Eats" cambió (versión 1 → 2).'],
      ['el tipo del catálogo se DESACTIVÓ', 'El tipo de pago "Uber Eats" está desactivado.'],
    ])('🔴 %s entre los dos ⇒ el MISMO cobro, sin consultar el catálogo (antes en vivo: 400)', async (_caso, mensaje) => {
      const resolver = rechazoDelCatalogo(mensaje)
      const db = abonoConfirmadoDeA()

      const r = await reintentoDeB({ ...via, tenderTypeId: 'tender-1', tenderRevision: 1 })

      comoLaPrimeraVez(r, db)
      expect(resolver).not.toHaveBeenCalled()
    })

    it('🔴 desactivaron al cajero entre los dos ⇒ el MISMO cobro (antes: 400 «is not assigned to venue … or is inactive»)', async () => {
      const db = abonoConfirmadoDeA()
      prismaMock.staffVenue.findFirst.mockResolvedValue(null)

      comoLaPrimeraVez(await reintentoDeB(via), db)
    })

    it.each([
      ['la venta quedó PAID (otra caja cobró el resto)', { paymentStatus: 'PAID' as const }],
      ['la venta quedó REFUNDED', { paymentStatus: 'REFUNDED' as const }],
      ['la venta se CANCELÓ', { status: 'CANCELLED' }],
    ])('regresión: %s entre los dos ⇒ el MISMO cobro, sin crear', async (_caso, base) => {
      const db = abonoConfirmadoDeA(base)
      comoLaPrimeraVez(await reintentoDeB(via), db)
    })

    it('regresión: la mesa pasó a Beto entre los dos (propiedad de mesa encendida) ⇒ el MISMO cobro, sin 403 ni preguntar permisos', async () => {
      const db = abonoConfirmadoDeA()
      Object.assign(db.row, { tableId: 'mesa-1', servedById: 'staff-beto', servedBy: { firstName: 'Beto', lastName: 'Bravo' } })
      const propiedadDeMesa = { userId: 'staff-1', puedeCobrarAjena: jest.fn().mockResolvedValue(false) }

      comoLaPrimeraVez(await reintentoDeB({ ...via, propiedadDeMesa }), db)
      expect(propiedadDeMesa.puedeCobrarAjena).not.toHaveBeenCalled()
    })
  })

  it('🔴 $0 en secuencia: la cortesía ya se cerró con K y hoy la cuenta «debe» ⇒ el MISMO cobro, no «Esta cuenta debe…» (antes: 400)', async () => {
    const db = instalarBase({ paymentStatus: 'PAID', total: 0 }, [{ amount: 0, idempotencyKey: 'llave-0' }])
    db.row.remainingBalance = new Decimal(30) // p. ej. un ajuste del panel después del cierre

    const r = await payCashOrder('venue-1', 'order-1', { amount: 0, tip: 0, staffId: 'staff-1', idempotencyKey: 'llave-0' })

    expect([r.paymentId, r.status, r.amount]).toEqual(['previo-1', 'COMPLETED', 0])
    expect(prismaMock.$transaction).not.toHaveBeenCalled()
  })

  it('🔴 la llave bajo el candado es de un intento FAILED ⇒ 409 IDEMPOTENCY_KEY_REUSED en el MISMO punto, antes del catálogo', async () => {
    const resolver = rechazoDelCatalogo('cambió')
    instalarBase({ paymentStatus: 'PARTIAL', total: 100 }, [{ amount: 50, status: 'FAILED', idempotencyKey: 'llave-F' }])
    prismaMock.payment.findUnique.mockResolvedValueOnce(null)

    await expect(
      payCashOrder('venue-1', 'order-1', {
        amount: 5000,
        tip: 0,
        staffId: 'staff-1',
        idempotencyKey: 'llave-F',
        tenderTypeId: 'tender-1',
        tenderRevision: 1,
      }),
    ).rejects.toMatchObject({ statusCode: 409, code: 'IDEMPOTENCY_KEY_REUSED' })
    expect(resolver).not.toHaveBeenCalled()
    expect(prismaMock.payment.create).not.toHaveBeenCalled()
  })

  describe('controles: un cobro NUEVO (sin pago con su llave) con esas mismas condiciones sigue rechazado como hoy', () => {
    it('el tipo del catálogo cambió ⇒ 400 y ningún pago', async () => {
      rechazoDelCatalogo('El tipo de pago "Uber Eats" cambió (versión 1 → 2).')
      const { pagos } = instalarBase({ paymentStatus: 'PENDING', total: 100 })
      await expect(
        payCashOrder('venue-1', 'order-1', {
          amount: 5000,
          tip: 0,
          staffId: 'staff-1',
          idempotencyKey: 'nueva',
          tenderTypeId: 'tender-1',
          tenderRevision: 1,
        }),
      ).rejects.toMatchObject({ statusCode: 400 })
      expect(pagos).toHaveLength(0)
    })

    it('cajero inactivo CON llave ⇒ el mismo 400, ya bajo el candado, y ningún pago', async () => {
      const { pagos } = instalarBase({ paymentStatus: 'PENDING', total: 100 })
      prismaMock.staffVenue.findFirst.mockResolvedValue(null)
      await expect(
        payCashOrder('venue-1', 'order-1', { amount: 5000, tip: 0, staffId: 'staff-1', idempotencyKey: 'nueva' }),
      ).rejects.toMatchObject({ statusCode: 400, message: 'Staff staff-1 is not assigned to venue venue-1 or is inactive' })
      expect(pagos).toHaveLength(0)
      expect(prismaMock.payment.create).not.toHaveBeenCalled()
    })

    it('cajero inactivo SIN llave ⇒ el 400 de siempre, antes de abrir la transacción', async () => {
      instalarBase({ paymentStatus: 'PENDING', total: 100 })
      prismaMock.staffVenue.findFirst.mockResolvedValue(null)
      await expect(payCashOrder('venue-1', 'order-1', { amount: 5000, tip: 0, staffId: 'staff-1' })).rejects.toMatchObject({
        statusCode: 400,
      })
      expect(prismaMock.$transaction).not.toHaveBeenCalled()
    })

    it.each([
      ['venta PAID, efectivo en vivo', { paymentStatus: 'PAID' as const, total: 100 }, 'Order is already paid'],
      ['venta REFUNDED, efectivo en vivo', { paymentStatus: 'REFUNDED' as const, total: 100 }, 'Order is already paid'],
      [
        'venta CANCELLED, efectivo en vivo',
        { paymentStatus: 'PENDING' as const, status: 'CANCELLED', total: 100 },
        'Esta cuenta está cancelada, abre una nueva.',
      ],
    ])('%s ⇒ 400 y ningún pago', async (_caso, base, mensaje) => {
      const { pagos } = instalarBase(base, base.paymentStatus === 'PENDING' ? [] : [{ amount: 100 }])
      await expect(
        payCashOrder('venue-1', 'order-1', { amount: 5000, tip: 0, staffId: 'staff-1', idempotencyKey: 'nueva' }),
      ).rejects.toMatchObject({ statusCode: 400, message: mensaje })
      expect(pagos.filter(p => p.idempotencyKey === 'nueva')).toHaveLength(0)
    })

    it('$0 sobre una cuenta que debe ⇒ el 400 de la consulta rápida, sin transacción', async () => {
      instalarBase({ paymentStatus: 'PENDING', total: 100 }).row.remainingBalance = new Decimal(100)
      await expect(
        payCashOrder('venue-1', 'order-1', { amount: 0, tip: 0, staffId: 'staff-1', idempotencyKey: 'nueva' }),
      ).rejects.toMatchObject({ statusCode: 400 })
      expect(prismaMock.$transaction).not.toHaveBeenCalled()
    })

    it('mesa que pasó a Beto, efectivo nuevo en vivo ⇒ 403 y ningún pago', async () => {
      const { row, pagos } = instalarBase({ paymentStatus: 'PENDING', total: 100 })
      Object.assign(row, { tableId: 'mesa-1', servedById: 'staff-beto', servedBy: { firstName: 'Beto', lastName: 'Bravo' } })
      await expect(
        payCashOrder('venue-1', 'order-1', {
          amount: 5000,
          tip: 0,
          staffId: 'staff-1',
          idempotencyKey: 'nueva',
          propiedadDeMesa: { userId: 'staff-1', puedeCobrarAjena: jest.fn().mockResolvedValue(false) },
        }),
      ).rejects.toMatchObject({ statusCode: 403, code: 'TABLE_OWNED_BY_OTHER' })
      expect(pagos).toHaveLength(0)
    })
  })
})

describe('Task4: el primer cierre en cero espera el desenlace acreditado de la terminal', () => {
  beforeEach(() => {
    prismaMock.$queryRaw.mockResolvedValue([{ id: 'order-1' }])
    prismaMock.terminalPaymentRequest.findFirst.mockResolvedValue(null)
  })

  const ordenDelCandado = () => {
    const index = prismaMock.$queryRaw.mock.calls.findIndex(([query]: any[]) => {
      const sql = Array.isArray(query) ? query.join(' ') : ''
      return sql.includes('FROM "Order"') && sql.includes('FOR UPDATE')
    })
    expect(index).toBeGreaterThanOrEqual(0)
    return prismaMock.$queryRaw.mock.invocationCallOrder[index]
  }

  const consultaRealDeTerminal = async () => {
    const { UNRESOLVED_FINANCIAL_OUTCOME } = await import('@/services/terminal-payment.service')
    expect(prismaMock.terminalPaymentRequest.findFirst).toHaveBeenCalledWith({
      where: { venueId: 'venue-1', orderId: 'order-1', ...UNRESOLVED_FINANCIAL_OUTCOME },
      select: { requestId: true },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    })
    const guard = prismaMock.terminalPaymentRequest.findFirst.mock.invocationCallOrder[0]
    expect(ordenDelCandado()).toBeLessThan(guard)
    return guard
  }

  it.each([
    ['en vivo', {}],
    ['de la cola sin red', { isOfflineReplay: true }],
  ] as const)('primer pago0 %s con cobro de terminal incierto rechaza antes del pago y del inventario', async (_via, extra) => {
    const { row, pagos, cas } = instalarBase({ paymentStatus: 'PENDING', total: 0 })
    const antes = { ...row }
    prismaMock.terminalPaymentRequest.findFirst.mockResolvedValue({ requestId: 'REQ-INCIERTO' })

    await expect(
      payCashOrder('venue-1', 'order-1', { amount: 0, tip: 0, staffId: 'staff-1', idempotencyKey: 'primer-cero', ...extra }),
    ).rejects.toMatchObject({ statusCode: 409, code: 'ORDER_CANCEL_BLOCKED_BY_TERMINAL_CHARGE', details: { requestId: 'REQ-INCIERTO' } })

    await consultaRealDeTerminal()
    expect(row).toEqual(antes)
    expect(pagos).toHaveLength(0)
    expect(cas).toHaveLength(0)
    expect(prismaMock.payment.create).not.toHaveBeenCalled()
    expect(prismaMock.order.update).not.toHaveBeenCalled()
    sinEfectosDeSaldar(cas)
  })

  it('K0 ya confirmada bajo el candado devuelve el mismo pago aunque haya una terminal incierta posterior', async () => {
    const { pagos, cas } = instalarBase({ paymentStatus: 'PAID', total: 0 }, [{ amount: 0, idempotencyKey: 'cero-ya-confirmado' }])
    prismaMock.payment.findUnique.mockResolvedValueOnce(null)
    prismaMock.terminalPaymentRequest.findFirst.mockResolvedValue({ requestId: 'REQ-POSTERIOR' })

    const result = await payCashOrder('venue-1', 'order-1', cola(0, 'cero-ya-confirmado'))

    expect(result).toMatchObject({ paymentId: 'previo-1', status: 'COMPLETED', amount: 0, tipAmount: 0 })
    ordenDelCandado()
    expect(prismaMock.payment.findUnique.mock.calls.length).toBeGreaterThanOrEqual(2)
    expect(prismaMock.terminalPaymentRequest.findFirst).not.toHaveBeenCalled()
    expect(prismaMock.payment.create).not.toHaveBeenCalled()
    expect(pagos).toHaveLength(1)
    expect(cas).toHaveLength(0)
    sinEfectosDeSaldar(cas)
  })

  it('efectivo positivo ya capturado sigue registrándose íntegro sobre venta cerrada con terminal incierta', async () => {
    const { row, pagos, cas } = instalarBase({ paymentStatus: 'PAID', total: 100 }, [{ amount: 100 }])
    prismaMock.terminalPaymentRequest.findFirst.mockResolvedValue({ requestId: 'REQ-POSTERIOR' })

    const result = await payCashOrder('venue-1', 'order-1', cola(10000, 'positivo-tardio'))

    expect(result).toMatchObject({ paymentId: 'payment-2', status: 'COMPLETED', amount: 10000, remainingBalanceCents: 0 })
    expect(pagos.map(p => p.amount)).toEqual([100, 100])
    expect([row.paymentStatus, Number(row.paidAmount)]).toEqual(['PAID', 200])
    // D10-B: la terminal no decide nada sobre dinero positivo. Sólo se le pregunta DESPUÉS del dinero, para dejar el rastro.
    const crearElPago = prismaMock.payment.create.mock.invocationCallOrder[0]
    for (const consulta of prismaMock.terminalPaymentRequest.findFirst.mock.invocationCallOrder)
      expect(consulta).toBeGreaterThan(crearElPago)
    expect(postCashSaleToDrawer).toHaveBeenCalledWith(expect.objectContaining({ paymentId: 'payment-2', amount: 100 }))
    sinEfectosDeSaldar(cas)
  })

  it('primer pago0 sin cobro de terminal pendiente cierra después de lock y consulta, con un solo posting', async () => {
    const { row, pagos } = instalarBase({ paymentStatus: 'PENDING', total: 0 })

    const result = await payCashOrder('venue-1', 'order-1', cola(0, 'cero-sin-bloqueador'))

    expect(result).toMatchObject({ paymentId: 'payment-1', status: 'COMPLETED', amount: 0, tipAmount: 0, remainingBalanceCents: 0 })
    const guard = await consultaRealDeTerminal()
    expect(guard).toBeLessThan(prismaMock.payment.create.mock.invocationCallOrder[0])
    expect([row.paymentStatus, Number(row.paidAmount)]).toEqual(['PAID', 0])
    expect(pagos).toHaveLength(1)
    expect(prismaMock.payment.create).toHaveBeenCalledTimes(1)
    expect(createSalePostingInTx).toHaveBeenCalledTimes(1)
    expect(prismaMock.payment.create.mock.invocationCallOrder[0]).toBeLessThan(
      (createSalePostingInTx as jest.Mock).mock.invocationCallOrder[0],
    )
  })
})

/**
 * D5 · bloque P (11-nov-2026, rulings-r5.md): la tablet cobró una mesa SIN RED creyendo que la cuenta debía X. Si al aplicarlo el
 * servidor dice otro saldo (otra tablet le agregó o le cobró algo, o una escritura propia de desenlace incierto), queda en la
 * bitácora `COBRO_SIN_RED_CON_DIFERENCIA`. Sólo rastro: el cobro se registra igual, con o sin el dato, y no reemplaza al aviso de
 * sobrepago.
 */
describe('D5 · bloque P: COBRO_SIN_RED_CON_DIFERENCIA', () => {
  const marcas = () => (logAction as jest.Mock).mock.calls.map(c => c[0]).filter(d => d.action === 'COBRO_SIN_RED_CON_DIFERENCIA')
  const conSaldo = (amount: number, llave: string, antesCents: number) => ({
    ...cola(amount, llave),
    saldoEsperadoSinRed: { antesCents, deviceId: 'tablet-1' },
  })

  it('🔴 otra caja abonó $30 que la tablet no vio: cobró $100 creyendo $100 ⇒ bitácora con esperado $100, real $70, diferencia $30', async () => {
    instalarBase({ paymentStatus: 'PARTIAL', total: 100 }, [{ amount: 30 }])

    await payCashOrder('venue-1', 'order-1', conSaldo(10000, 'dif-1', 10000))

    expect(marcas()).toEqual([
      {
        action: 'COBRO_SIN_RED_CON_DIFERENCIA',
        entity: 'Order',
        entityId: 'order-1',
        venueId: 'venue-1',
        staffId: 'staff-1',
        data: { paymentId: 'payment-2', saldoEsperado: 100, saldoDelServidor: 70, diferencia: 30, aparato: 'tablet-1' },
      },
    ])
    // No reemplaza al aviso de sobrepago: los dos salen.
    expect(bitacoras()).toHaveLength(1)
  })

  it('la tablet creía $50 y el servidor dice $100 (otra tablet agregó una ronda) ⇒ diferencia negativa: quedó debiendo', async () => {
    instalarBase({ paymentStatus: 'PENDING', total: 100 })

    const r = await payCashOrder('venue-1', 'order-1', conSaldo(5000, 'dif-2', 5000))

    expect(marcas()).toHaveLength(1)
    expect(marcas()[0].data).toEqual({
      paymentId: 'payment-1',
      saldoEsperado: 50,
      saldoDelServidor: 100,
      diferencia: -50,
      aparato: 'tablet-1',
    })
    expect(r).toMatchObject({ remainingBalanceCents: 5000, orderPaymentStatus: 'PARTIAL' })
  })

  it('coincide, o difiere en 1 centavo (tolerancia) ⇒ sin bitácora', async () => {
    instalarBase({ paymentStatus: 'PENDING', total: 100 })
    await payCashOrder('venue-1', 'order-1', conSaldo(5000, 'igual', 10000))
    instalarBase({ paymentStatus: 'PENDING', total: 100 })
    await payCashOrder('venue-1', 'order-1', conSaldo(5000, 'un-centavo', 10001))
    expect(marcas()).toHaveLength(0)
  })

  it('🔴 el dato no cambia el cobro: mismo pago y misma respuesta con y sin él', async () => {
    instalarBase({ paymentStatus: 'PARTIAL', total: 100 }, [{ amount: 30 }])
    const sin = await payCashOrder('venue-1', 'order-1', cola(10000, 'misma'))
    const pagosSin = prismaMock.payment.create.mock.calls.map((c: any) => c[0].data.amount)

    jest.clearAllMocks()
    instalarBase({ paymentStatus: 'PARTIAL', total: 100 }, [{ amount: 30 }])
    const con = await payCashOrder('venue-1', 'order-1', conSaldo(10000, 'misma', 10000))
    const pagosCon = prismaMock.payment.create.mock.calls.map((c: any) => c[0].data.amount)

    expect(con).toEqual(sin)
    expect(pagosCon).toEqual(pagosSin)
  })

  it('sin el campo (apps viejas) ⇒ sin bitácora aunque el saldo haya cambiado', async () => {
    instalarBase({ paymentStatus: 'PARTIAL', total: 100 }, [{ amount: 30 }])
    await payCashOrder('venue-1', 'order-1', cola(10000, 'viejo'))
    expect(marcas()).toHaveLength(0)
  })

  it('el reintento idempotente del mismo cobro no deja otra bitácora', async () => {
    instalarBase({ paymentStatus: 'PARTIAL', total: 100 }, [{ amount: 30 }])
    await payCashOrder('venue-1', 'order-1', conSaldo(10000, 'reintento', 10000))
    await payCashOrder('venue-1', 'order-1', conSaldo(10000, 'reintento', 10000))
    expect(marcas()).toHaveLength(1)
  })
})
