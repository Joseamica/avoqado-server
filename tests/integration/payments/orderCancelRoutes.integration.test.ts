/**
 * Diseño §C.6 (11-sep): TODA ruta que cancela o anula una orden respeta el candado de la orden y el cobro de
 * terminal vivo, igual que `cancelOrder` móvil (T22). Postgres real, base aislada elegida por quien corre la suite.
 *
 * Por ruta:
 *  (a) una ADMISIÓN retiene el candado → la ruta espera → 409 `ORDER_CANCEL_BLOCKED_BY_TERMINAL_CHARGE` y la orden no
 *      queda cancelada;
 *  (b) un REGISTRO pone PAID mientras retiene → la ruta espera y no cancela: las rutas con scope rechazan la
 *      carrera exacta de topología; una petición posterior con PAID estable conserva el 400 original;
 *  (c) al revés: la RUTA retiene el candado → la admisión espera → 400 `ORDER_CANCELLED_NO_NEW_CHARGE`, sin fila;
 *  (d) control sin bloqueador.
 * Más: fusiones cruzadas A→B / B→A concurrentes, y anular todo mientras aterriza un pago con tarjeta que NO sube la
 * versión de la orden (el CAS no lo ve; el candado sí).
 */
import { randomUUID } from 'crypto'
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import logger from '@/config/logger'
import { terminalPaymentService } from '@/services/terminal-payment.service'
import socketManager from '@/communication/sockets/managers/socketManager'
import { terminalRegistry } from '@/communication/sockets/terminal-registry'
import { logAction } from '@/services/dashboard/activity-log.service'
import { deleteOrder, updateOrder } from '@/services/dashboard/order.dashboard.service'
import { voidItems } from '@/services/tpv/order.tpv.service'
import { mergeOrders } from '@/services/mobile/order.mobile.service'
import { cancelAreaTicketCheckout } from '@/services/mobile/areaTicketV7.mobile.service'
import { processPosOrderDeleteEvent } from '@/services/pos-sync/posSyncOrder.service'
import { cancelDeliveryOrder } from '@/services/delivery-channels/core/cancelDeliveryOrder.service'
import * as referralRefund from '@/services/referrals/referralRefund.service'
import { BadRequestError } from '@/errors/AppError'
import { OrderTableTopologyChanged } from '@/services/shared/tableOrderLock'
import { SocketEventType } from '@/communication/sockets/types'

jest.mock('@/communication/sockets/managers/socketManager', () => {
  const sm = { getServer: jest.fn(), getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn() }
  return { __esModule: true, default: sm, socketManager: sm }
})
jest.mock('@/communication/sockets/terminal-registry', () => ({
  normalizeTerminalId: (id: string) => jest.requireActual('@/utils/terminalSerial').terminalIdentityKey(id),
  terminalRegistry: { getTerminal: jest.fn(), getAllTerminalIds: jest.fn(() => []) },
}))
jest.mock('@/services/alerts/opsAlert.service', () => ({ sendOpsAlert: jest.fn() }))

const fixture = `cancelroutes-${randomUUID()}`
const venueId = fixture
let staffId: string
let directEmit: jest.Mock

beforeAll(async () => {
  const url = new URL(process.env.TEST_DATABASE_URL ?? '')
  expect(['localhost', '127.0.0.1']).toContain(url.hostname)
  // La base de este trabajo en la Mac, o la de CI (`avoqado_*_test_*`): nunca otra.
  expect(url.pathname).toMatch(/^\/(codex_testarudo_test_|avoqado_(?:[a-z0-9]+|cambio_r5)_test_)/)
  await prisma.organization.create({ data: { id: fixture, name: fixture, email: `${fixture}@example.test`, phone: '5500000000' } })
  await prisma.venue.create({ data: { id: venueId, organizationId: fixture, name: fixture, slug: fixture } })
  const staff = await prisma.staff.create({ data: { email: `${fixture}@staff.test`, firstName: 'Prueba', lastName: 'Cancelaciones' } })
  staffId = staff.id
})

beforeEach(() => {
  jest.clearAllMocks()
  directEmit = jest.fn()
  const socket = { emit: directEmit, timeout: () => ({ emit: directEmit }) }
  ;(socketManager.getServer as jest.Mock).mockReturnValue({
    sockets: { sockets: new Map([['fixture-socket', socket]]) },
    to: () => ({ emit: jest.fn() }),
  })
  ;(terminalRegistry.getTerminal as jest.Mock).mockImplementation((terminalId: string) => ({
    terminalId,
    venueId,
    socketId: 'fixture-socket',
    terminalPaymentAckVersion: 1,
  }))
})

afterEach(async () => {
  jest.restoreAllMocks()
  await prisma.terminalPaymentRequest.deleteMany({ where: { venueId } })
  await prisma.payment.deleteMany({ where: { venueId } })
})

afterAll(async () => {
  await prisma.areaTicketCheckoutSession.deleteMany({ where: { venueId } })
  await prisma.orderAction.deleteMany({ where: { order: { venueId } } })
  await prisma.orderItem.deleteMany({ where: { order: { venueId } } })
  await prisma.order.deleteMany({ where: { venueId } })
  await prisma.terminal.deleteMany({ where: { venueId } })
  await prisma.staff.deleteMany({ where: { id: staffId } })
  await prisma.venue.deleteMany({ where: { id: venueId } })
  await prisma.organization.deleteMany({ where: { id: fixture } })
})

// ─── Helpers (copiados de terminalPaymentRecovery.integration.test.ts, que otra tarea edita) ─────────────────────────

const nextRequest = () => randomUUID()
const esperar = (ms: number) => new Promise(r => setTimeout(r, ms))

function nuevaOrden(extra: Record<string, unknown> = {}) {
  return prisma.order.create({
    data: {
      venueId,
      orderNumber: `${fixture}-${randomUUID().slice(0, 8)}`,
      subtotal: new Prisma.Decimal(100),
      taxAmount: new Prisma.Decimal(0),
      total: new Prisma.Decimal(100),
      remainingBalance: new Prisma.Decimal(100),
      ...extra,
    } as Prisma.OrderUncheckedCreateInput,
  })
}

/** Una orden con `n` renglones de $50: lo mínimo que exigen anular y fusionar. */
async function nuevaOrdenConArticulos(n = 2, extra: Record<string, unknown> = {}) {
  const orden = await nuevaOrden({
    subtotal: new Prisma.Decimal(50 * n),
    total: new Prisma.Decimal(50 * n),
    remainingBalance: new Prisma.Decimal(50 * n),
    ...extra,
  })
  for (let i = 0; i < n; i++) {
    await prisma.orderItem.create({
      data: {
        orderId: orden.id,
        productName: `Artículo ${i + 1}`,
        quantity: 1,
        unitPrice: new Prisma.Decimal(50),
        taxAmount: new Prisma.Decimal(0),
        total: new Prisma.Decimal(50),
      } as Prisma.OrderItemUncheckedCreateInput,
    })
  }
  const items = await prisma.orderItem.findMany({ where: { orderId: orden.id }, select: { id: true }, orderBy: { id: 'asc' } })
  return { ...orden, itemIds: items.map(i => i.id) }
}

/** Espera a que Postgres muestre una sesión ESPERANDO un lock sobre "Order": así la prueba no depende del reloj. */
async function esperarBloqueoEnOrder() {
  for (let i = 0; i < 200; i++) {
    const [{ n }] = await prisma.$queryRaw<Array<{ n: number }>>`
      SELECT count(*)::int AS n FROM pg_stat_activity
       WHERE datname = current_database() AND wait_event_type = 'Lock' AND query ILIKE '%"Order"%'`
    if (n > 0) return
    await esperar(25)
  }
  throw new Error('Nadie quedó esperando el lock de la orden')
}

/** Una transacción que TOMA el lock de la orden y sólo termina su trabajo cuando se le suelta. */
function retenerOrden(id: string, dentro: (tx: Prisma.TransactionClient) => Promise<unknown>) {
  let soltar!: () => void
  const liberar = new Promise<void>(r => (soltar = r))
  let avisarTomado!: () => void
  const lockTomado = new Promise<void>(r => (avisarTomado = r))
  const tx = prisma.$transaction(
    async t => {
      await t.$queryRaw`SELECT "id" FROM "Order" WHERE "id" = ${id} FOR UPDATE`
      avisarTomado()
      await liberar
      await dentro(t)
    },
    { timeout: 20_000, maxWait: 10_000 },
  )
  return { lockTomado, soltar: () => soltar(), tx }
}

/** Una admisión de cobro a medio camino: crea la fila viva de la terminal cuando se le suelta. */
const admisionQueRetiene = (orderId: string) =>
  retenerOrden(orderId, t =>
    t.terminalPaymentRequest.create({
      data: {
        requestId: nextRequest(),
        venueId,
        terminalId: `${fixture}-adm-${randomUUID().slice(0, 8)}`,
        orderId,
        amountCents: 10000,
        status: 'PENDING',
        expiresAt: new Date(Date.now() + 60_000),
        deliveryProvenance: { deliveries: [] },
      },
    }),
  )

/** Un registro de dinero a medio camino: pone PAID SIN subir la versión (así registra hoy un cobro con tarjeta). */
const registroQueRetiene = (orderId: string) =>
  retenerOrden(orderId, t => t.order.update({ where: { id: orderId }, data: { paymentStatus: 'PAID' } }))

function conPlazo<T>(p: Promise<T>, ms: number, mensaje: string): Promise<T> {
  return Promise.race([p, esperar(ms).then(() => Promise.reject(new Error(mensaje)))])
}

/**
 * Detiene a la RUTA dentro de su transacción, en la consulta del cobro vivo (que ya corre con el candado de la orden
 * tomado), hasta que la prueba la suelte. Si la ruta nunca consulta el cobro bajo el candado, `tomado` vence.
 */
function retenerRutaEnLaConsultaDelCobro() {
  const original = terminalPaymentService.findChargeBlockingOrderCancel.bind(terminalPaymentService)
  let soltar!: () => void
  const liberar = new Promise<void>(r => (soltar = r))
  let avisar!: () => void
  const tomado = new Promise<void>(r => (avisar = r))
  jest.spyOn(terminalPaymentService, 'findChargeBlockingOrderCancel').mockImplementationOnce(async (...args) => {
    avisar()
    await liberar
    return original(...args)
  })
  return { tomado: conPlazo(tomado, 5_000, 'La ruta nunca consultó el cobro vivo bajo el candado de la orden'), soltar: () => soltar() }
}

const resultadoDe = (p: Promise<unknown>) =>
  p.then(
    v => ({ ok: true as const, v }),
    (e: unknown) => ({ ok: false as const, e }),
  )

/** (a): la ruta espera a la admisión y después rechaza con el 409 del contrato. Devuelve el requestId bloqueador. */
async function escenarioAdmisionRetiene(orderId: string, ejecutar: () => Promise<unknown>) {
  const admision = admisionQueRetiene(orderId)
  try {
    await admision.lockTomado
    let resuelta = false
    const r = resultadoDe(ejecutar()).finally(() => (resuelta = true))
    await esperarBloqueoEnOrder()
    expect(resuelta).toBe(false) // la ruta está esperando el lock de la orden
    admision.soltar()
    await admision.tx
    const bloqueador = await prisma.terminalPaymentRequest.findFirstOrThrow({ where: { venueId, orderId }, select: { requestId: true } })
    const res = await r
    expect(res.ok).toBe(false)
    expect((res as { e: unknown }).e).toMatchObject({
      statusCode: 409,
      code: 'ORDER_CANCEL_BLOCKED_BY_TERMINAL_CHARGE',
      details: expect.objectContaining({ requestId: bloqueador.requestId }),
    })
    return bloqueador.requestId
  } finally {
    admision.soltar()
    await admision.tx.catch(() => undefined)
  }
}

/** Complete fixture state, including timestamps after a raced transaction has settled. */
async function estadoCompletoOrdenes(ids: string[]) {
  const orders = await prisma.order.findMany({ where: { venueId, id: { in: ids } }, orderBy: { id: 'asc' }, take: ids.length })
  return {
    orders,
    items: await prisma.orderItem.findMany({ where: { orderId: { in: ids } }, orderBy: { id: 'asc' }, take: 100 }),
    payments: await prisma.payment.count({ where: { orderId: { in: ids } } }),
    actions: await prisma.orderAction.count({ where: { orderId: { in: ids } } }),
    terminalRequests: await prisma.terminalPaymentRequest.count({ where: { venueId, orderId: { in: ids } } }),
  }
}

/** (b): preserve legacy 400 routes; scoped routes prove the race and the later stable business guard. */
async function escenarioRegistroRetiene(
  orderId: string,
  ejecutar: () => Promise<unknown>,
  topology?: { stableMessage: string; otherOrderIds?: string[] },
) {
  const ids = [orderId, ...(topology?.otherOrderIds ?? [])]
  const before = topology ? await estadoCompletoOrdenes(ids) : undefined
  const auditCalls = (logAction as jest.Mock).mock.calls.length
  const publicationCalls = (socketManager.getBroadcastingService as jest.Mock).mock.calls.length
  const referralCalls = jest.spyOn(referralRefund, 'onOrderCancelled')
  const registro = registroQueRetiene(orderId)
  let r: ReturnType<typeof resultadoDe> | undefined
  try {
    await registro.lockTomado
    let resuelta = false
    r = resultadoDe(ejecutar()).finally(() => (resuelta = true))
    await esperarBloqueoEnOrder()
    expect(resuelta).toBe(false)
    registro.soltar()
    await registro.tx
    const res = await r
    expect(res.ok).toBe(false)
    const error = (res as { e: unknown }).e
    if (topology && before) {
      expect(error).toBeInstanceOf(OrderTableTopologyChanged)
      expect(error).toMatchObject({ message: 'ORDER_TABLE_TOPOLOGY_CHANGED' })
      const expected = {
        ...before,
        orders: before.orders.map(order =>
          order.id === orderId ? { ...order, paymentStatus: 'PAID', updatedAt: expect.any(Date) } : order,
        ),
      }
      const assertUnchanged = async () => {
        expect(await estadoCompletoOrdenes(ids)).toEqual(expected)
        expect((logAction as jest.Mock).mock.calls).toHaveLength(auditCalls)
        expect((socketManager.getBroadcastingService as jest.Mock).mock.calls).toHaveLength(publicationCalls)
        expect(referralCalls).not.toHaveBeenCalled()
      }
      await assertUnchanged()
      const paidState = await estadoCompletoOrdenes(ids)
      const stable = await resultadoDe(ejecutar())
      expect(stable.ok).toBe(false)
      expect((stable as { e: unknown }).e).toBeInstanceOf(BadRequestError)
      expect((stable as { e: unknown }).e).toMatchObject({ statusCode: 400, message: topology.stableMessage })
      expect(await estadoCompletoOrdenes(ids)).toEqual(paidState)
      await assertUnchanged()
    } else {
      expect(error).toMatchObject({ statusCode: 400 })
    }
    const final = await prisma.order.findUniqueOrThrow({ where: { id: orderId } })
    expect(['CANCELLED', 'DELETED']).not.toContain(final.status)
    expect(final.paymentStatus).toBe('PAID')
  } finally {
    registro.soltar()
    await registro.tx.catch(() => undefined)
    await r
  }
}

/** (c): la RUTA retiene el candado; una admisión que llega espera y después sale con 400 sin crear el cobro (sólo su lápida) ni emitir. */
async function escenarioRutaRetiene(orderId: string, ejecutar: () => Promise<unknown>) {
  const ruta = retenerRutaEnLaConsultaDelCobro()
  const r = resultadoDe(ejecutar())
  try {
    await ruta.tomado
    const requestId = nextRequest()
    let resuelta = false
    const admision = resultadoDe(
      terminalPaymentService.sendPaymentToTerminal({
        requestId,
        venueId,
        terminalId: `${fixture}-inv-${randomUUID().slice(0, 8)}`,
        amountCents: 10000,
        requestedBy: fixture,
        orderId,
      }),
    ).finally(() => (resuelta = true))
    await esperarBloqueoEnOrder()
    expect(resuelta).toBe(false) // la admisión espera el lock de la orden que tiene la ruta
    ruta.soltar()
    const resRuta = await r
    expect(resRuta.ok).toBe(true)
    const resAdm = await admision
    expect(resAdm.ok).toBe(false)
    expect((resAdm as { e: unknown }).e).toMatchObject({ statusCode: 400, code: 'ORDER_CANCELLED_NO_NEW_CHARGE', details: { requestId } })
    // Ningún cobro admitido: la única fila es la LÁPIDA del rechazo (H.5), FAILED y fuera de la ranura y del bloqueo.
    const filas = await prisma.terminalPaymentRequest.findMany({ where: { venueId, requestId } })
    expect(filas).toHaveLength(1)
    expect(filas[0]).toMatchObject({ status: 'FAILED', failureCode: 'REJECTED_ORDER_CANCELLED' })
    expect(directEmit).not.toHaveBeenCalled()
  } finally {
    ruta.soltar()
    await r
  }
}

const estado = async (id: string) =>
  prisma.order.findUniqueOrThrow({ where: { id }, select: { status: true, paymentStatus: true, version: true, kitchenPendingAt: true } })

// ═══════════════════════════════════════════════════════════════════════════════════════════════════════════════════
describe('DELETE del dashboard (deleteOrder)', () => {
  it('(a) espera a una admisión en curso y rechaza con el 409 del contrato: la orden no queda cancelada', async () => {
    const orden = await nuevaOrden()
    await escenarioAdmisionRetiene(orden.id, () => deleteOrder(venueId, orden.id))
    expect((await estado(orden.id)).status).not.toBe('CANCELLED')
  })

  it('(b) espera a un registro que pone PAID y rechaza con 400', async () => {
    const orden = await nuevaOrden()
    await escenarioRegistroRetiene(orden.id, () => deleteOrder(venueId, orden.id))
  })

  it('(c) una admisión que llega mientras el DELETE tiene el candado espera y sale con 400 sin crear fila', async () => {
    const orden = await nuevaOrden()
    await escenarioRutaRetiene(orden.id, () => deleteOrder(venueId, orden.id))
    expect((await estado(orden.id)).status).toBe('CANCELLED')
  })

  it('(d) control: sin bloqueador cancela y sube la versión (los escritores con CAS se enteran)', async () => {
    const orden = await nuevaOrden()
    await deleteOrder(venueId, orden.id)
    const final = await estado(orden.id)
    expect(final.status).toBe('CANCELLED')
    expect(final.version).toBe(orden.version + 1)
  })

  it('un pago COMPLETED con `type` nulo (legacy) cuenta como dinero: 400 y la orden no se cancela', async () => {
    const orden = await nuevaOrden()
    await prisma.payment.create({
      data: {
        venueId,
        orderId: orden.id,
        amount: new Prisma.Decimal(100),
        method: 'CASH',
        status: 'COMPLETED',
        type: null,
        feePercentage: new Prisma.Decimal(0),
        feeAmount: new Prisma.Decimal(0),
        netAmount: new Prisma.Decimal(100),
      } as Prisma.PaymentUncheckedCreateInput,
    })
    await expect(deleteOrder(venueId, orden.id)).rejects.toMatchObject({ statusCode: 400 })
    expect((await estado(orden.id)).status).not.toBe('CANCELLED')
  })
})

// ═══════════════════════════════════════════════════════════════════════════════════════════════════════════════════
describe('PUT del dashboard con status CANCELLED / DELETED (updateOrder)', () => {
  it('(a) CANCELLED: espera a una admisión en curso y rechaza con el 409 del contrato', async () => {
    const orden = await nuevaOrden()
    await escenarioAdmisionRetiene(orden.id, () => updateOrder(venueId, orden.id, { status: 'CANCELLED' } as any))
    expect((await estado(orden.id)).status).not.toBe('CANCELLED')
  })

  it('(a) DELETED: la misma cancelación protegida', async () => {
    const orden = await nuevaOrden()
    await escenarioAdmisionRetiene(orden.id, () => updateOrder(venueId, orden.id, { status: 'DELETED' } as any))
    expect((await estado(orden.id)).status).not.toBe('DELETED')
  })

  it('(b) rechaza la carrera PAID sin efectos y conserva el 400 con PAID estable', async () => {
    const orden = await nuevaOrden()
    await escenarioRegistroRetiene(orden.id, () => updateOrder(venueId, orden.id, { status: 'CANCELLED' } as any), {
      stableMessage:
        'Esta orden tiene pagos registrados y no se puede eliminar. Si hay que devolver dinero, alguien con permiso lo hace con Reembolso en el POS o en el panel.',
    })
  })

  it('(c) una admisión que llega mientras el PUT tiene el candado espera y sale con 400 sin crear fila', async () => {
    const orden = await nuevaOrden()
    await escenarioRutaRetiene(orden.id, () => updateOrder(venueId, orden.id, { status: 'CANCELLED' } as any))
    expect((await estado(orden.id)).status).toBe('CANCELLED')
  })

  it('(d) control: sin bloqueador cancela, sube la versión y avisa a los referidos después del commit', async () => {
    const orden = await nuevaOrden()
    const referidos = jest.spyOn(referralRefund, 'onOrderCancelled')
    await updateOrder(venueId, orden.id, { status: 'CANCELLED' } as any)
    const final = await estado(orden.id)
    expect(final.status).toBe('CANCELLED')
    expect(final.version).toBe(orden.version + 1)
    expect(referidos).toHaveBeenCalledWith({ orderId: orden.id, venueId })
  })

  it('una cancelada con cobro vivo rechaza cambiar nombre; el reenvío idéntico de anulación continúa', async () => {
    const orden = await nuevaOrden({ status: 'CANCELLED' })
    await prisma.terminalPaymentRequest.create({
      data: {
        requestId: nextRequest(),
        venueId,
        terminalId: `${fixture}-vivo-${randomUUID().slice(0, 8)}`,
        orderId: orden.id,
        amountCents: 10000,
        status: 'PENDING',
        expiresAt: new Date(Date.now() + 60_000),
      },
    })
    const antes = await prisma.order.findUniqueOrThrow({ where: { id: orden.id }, include: { items: true, orderDiscounts: true } })
    await expect(updateOrder(venueId, orden.id, { status: 'CANCELLED', customerName: 'Ana' } as any)).rejects.toMatchObject({
      statusCode: 400,
      code: 'ORDER_CANCELLED_NO_EDIT',
    })
    expect(await prisma.order.findUniqueOrThrow({ where: { id: orden.id }, include: { items: true, orderDiscounts: true } })).toEqual(antes)
    const res = await updateOrder(venueId, orden.id, { status: 'CANCELLED', customerName: antes.customerName } as any)
    expect(res).toMatchObject({ status: 'CANCELLED', customerName: antes.customerName, version: antes.version })
  })
})

// ═══════════════════════════════════════════════════════════════════════════════════════════════════════════════════
describe('Anular artículos en la TPV (voidItems)', () => {
  const anularTodo = (orden: { id: string; version: number; itemIds: string[] }) => () =>
    voidItems(venueId, orden.id, { itemIds: orden.itemIds, reason: 'prueba', staffId, expectedVersion: orden.version })

  it('(a) anular todo espera a una admisión en curso y rechaza con el 409 del contrato: los renglones siguen ahí', async () => {
    const orden = await nuevaOrdenConArticulos()
    await escenarioAdmisionRetiene(orden.id, anularTodo(orden))
    expect((await estado(orden.id)).status).not.toBe('CANCELLED')
    expect(await prisma.orderItem.count({ where: { orderId: orden.id } })).toBe(2)
  })

  it('(a) G2: una anulación PARCIAL con un cobro vivo también se rechaza (bajaría el total bajo el cobro)', async () => {
    const orden = await nuevaOrdenConArticulos()
    await escenarioAdmisionRetiene(orden.id, () =>
      voidItems(venueId, orden.id, { itemIds: [orden.itemIds[0]], reason: 'prueba', staffId, expectedVersion: orden.version }),
    )
    expect(await prisma.orderItem.count({ where: { orderId: orden.id } })).toBe(2)
    expect(Number((await prisma.order.findUniqueOrThrow({ where: { id: orden.id } })).total)).toBe(100)
  })

  it('(b)/(f) anular todo mientras aterriza un pago con tarjeta que NO sube la versión: rechazo y la orden conserva PAID', async () => {
    const orden = await nuevaOrdenConArticulos()
    await escenarioRegistroRetiene(orden.id, anularTodo(orden))
    expect(await prisma.orderItem.count({ where: { orderId: orden.id } })).toBe(2)
  })

  it('(c) una admisión que llega mientras la anulación tiene el candado espera y sale con 400 sin crear fila', async () => {
    const orden = await nuevaOrdenConArticulos()
    await escenarioRutaRetiene(orden.id, anularTodo(orden))
    expect((await estado(orden.id)).status).toBe('CANCELLED')
  })

  it('(d) control: anular todo sin bloqueador cancela la orden', async () => {
    const orden = await nuevaOrdenConArticulos()
    await anularTodo(orden)()
    const final = await estado(orden.id)
    expect(final.status).toBe('CANCELLED')
    expect(final.paymentStatus).toBe('PENDING')
    expect(await prisma.orderItem.count({ where: { orderId: orden.id } })).toBe(0)
  })

  it('anular todo en una orden PARTIAL se rechaza como en cancelOrder: el dinero cobrado no se lleva a una orden cancelada', async () => {
    const orden = await nuevaOrdenConArticulos(2, { paymentStatus: 'PARTIAL', paidAmount: new Prisma.Decimal(40) })
    await expect(anularTodo(orden)()).rejects.toMatchObject({
      statusCode: 400,
      // D21: sin «Reembólsalos antes de…»; un reembolso no baja lo cobrado (`orderBalance.ts`).
      message:
        'Esta cuenta ya tiene pagos registrados y ya no se pueden cancelar todos sus productos. Si hay que devolver dinero, alguien con permiso lo hace con Reembolso en el POS o en el panel.',
    })
    const final = await estado(orden.id)
    expect(final.status).not.toBe('CANCELLED')
    expect(final.paymentStatus).toBe('PARTIAL')
    expect(await prisma.orderItem.count({ where: { orderId: orden.id } })).toBe(2)
  })

  it('PARTIAL con lo cobrado desfasado a $0: anular todo también se rechaza (la regla PARTIAL no depende del monto)', async () => {
    const orden = await nuevaOrdenConArticulos(2, { paymentStatus: 'PARTIAL', paidAmount: new Prisma.Decimal(0) })
    await expect(anularTodo(orden)()).rejects.toMatchObject({ statusCode: 400 })
    const final = await estado(orden.id)
    expect(final.status).not.toBe('CANCELLED')
    expect(await prisma.orderItem.count({ where: { orderId: orden.id } })).toBe(2)
  })

  // D3 (Codex r8 #1, hz:bfdfe409:D3): con lo cobrado anotado en el resumen ($40) ya no se anula una parte; el control es la cuenta
  // PARTIAL que ya no tiene dinero (abono devuelto y reabierto: pagado $0).
  it('control: anular UNA parte de una orden PARTIAL sin dinero cobrado (pagado $0) sigue permitido', async () => {
    const orden = await nuevaOrdenConArticulos(2, { paymentStatus: 'PARTIAL', paidAmount: new Prisma.Decimal(0) })
    await voidItems(venueId, orden.id, { itemIds: [orden.itemIds[0]], reason: 'prueba', staffId, expectedVersion: orden.version })
    expect(await prisma.orderItem.count({ where: { orderId: orden.id } })).toBe(1)
    expect((await estado(orden.id)).paymentStatus).toBe('PARTIAL')
  })
})

// ═══════════════════════════════════════════════════════════════════════════════════════════════════════════════════
describe('Fusión de cuentas (mergeOrders)', () => {
  it('(a) espera a una admisión en curso sobre el ORIGEN y rechaza con el 409 (details con requestId y orderId del origen)', async () => {
    const destino = await nuevaOrdenConArticulos(1)
    const origen = await nuevaOrdenConArticulos(1)
    const requestId = await escenarioAdmisionRetiene(origen.id, () => mergeOrders(venueId, destino.id, origen.id))
    expect(requestId).toBeTruthy()
    expect((await estado(origen.id)).status).not.toBe('CANCELLED')
    expect(await prisma.orderItem.count({ where: { orderId: origen.id } })).toBe(1)
  })

  it('(a) el 409 de la fusión dice cuál orden tiene el cobro vivo', async () => {
    const destino = await nuevaOrdenConArticulos(1)
    const origen = await nuevaOrdenConArticulos(1)
    await prisma.terminalPaymentRequest.create({
      data: {
        requestId: nextRequest(),
        venueId,
        terminalId: `${fixture}-vivo-${randomUUID().slice(0, 8)}`,
        orderId: origen.id,
        amountCents: 5000,
        status: 'PENDING',
        expiresAt: new Date(Date.now() + 60_000),
      },
    })
    await expect(mergeOrders(venueId, destino.id, origen.id)).rejects.toMatchObject({
      statusCode: 409,
      code: 'ORDER_CANCEL_BLOCKED_BY_TERMINAL_CHARGE',
      details: expect.objectContaining({ orderId: origen.id }),
    })
  })

  it('(b) rechaza la carrera PAID del ORIGEN sin mover artículos y conserva el 400 estable', async () => {
    const destino = await nuevaOrdenConArticulos(1)
    const origen = await nuevaOrdenConArticulos(1)
    await escenarioRegistroRetiene(origen.id, () => mergeOrders(venueId, destino.id, origen.id), {
      stableMessage: 'La cuenta origen ya tiene pagos; no se puede fusionar. Cobra lo que falte de cada una por separado.',
      otherOrderIds: [destino.id],
    })
    expect(await prisma.orderItem.count({ where: { orderId: origen.id } })).toBe(1)
  })

  it('(c) una admisión sobre el ORIGEN que llega mientras la fusión tiene el candado espera y sale con 400', async () => {
    const destino = await nuevaOrdenConArticulos(1)
    const origen = await nuevaOrdenConArticulos(1)
    await escenarioRutaRetiene(origen.id, () => mergeOrders(venueId, destino.id, origen.id))
    expect((await estado(origen.id)).status).toBe('CANCELLED')
  })

  it('(d) control: fusiona, sube la versión del origen y avisa a los referidos del origen después del commit', async () => {
    const destino = await nuevaOrdenConArticulos(1)
    const origen = await nuevaOrdenConArticulos(1)
    const referidos = jest.spyOn(referralRefund, 'onOrderCancelled')
    await mergeOrders(venueId, destino.id, origen.id)
    const final = await estado(origen.id)
    expect(final.status).toBe('CANCELLED')
    expect(final.version).toBe(origen.version + 1)
    expect(await prisma.orderItem.count({ where: { orderId: destino.id } })).toBe(2)
    expect(referidos).toHaveBeenCalledWith({ orderId: origen.id, venueId })
  })

  it('G3: un cobro vivo en el DESTINO no bloquea la fusión (sumar a una cuenta no crea sobrepago)', async () => {
    const destino = await nuevaOrdenConArticulos(1)
    const origen = await nuevaOrdenConArticulos(1)
    await prisma.terminalPaymentRequest.create({
      data: {
        requestId: nextRequest(),
        venueId,
        terminalId: `${fixture}-vivo-${randomUUID().slice(0, 8)}`,
        orderId: destino.id,
        amountCents: 5000,
        status: 'PENDING',
        expiresAt: new Date(Date.now() + 60_000),
      },
    })
    await mergeOrders(venueId, destino.id, origen.id)
    expect((await estado(origen.id)).status).toBe('CANCELLED')
  })

  it('(e) fusiones cruzadas: espera real, un ganador, rechazo de topología y posterior 400 estable sin interbloqueo', async () => {
    const a = await nuevaOrdenConArticulos(1)
    const b = await nuevaOrdenConArticulos(1)
    const before = await estadoCompletoOrdenes([a.id, b.id])
    const broadcast = jest.fn()
    const getBroadcastingService = socketManager.getBroadcastingService as jest.Mock
    const originalPublication = getBroadcastingService.getMockImplementation()
    const publicationBaseline = getBroadcastingService.mock.calls.length
    getBroadcastingService.mockImplementation(() => ({ broadcastToVenue: broadcast }))
    const original = terminalPaymentService.findChargeBlockingOrderCancel.bind(terminalPaymentService)
    let release!: () => void
    const resume = new Promise<void>(resolve => (release = resolve))
    let acquired!: (pid: number) => void
    const claimed = new Promise<number>(resolve => (acquired = resolve))
    jest.spyOn(terminalPaymentService, 'findChargeBlockingOrderCancel').mockImplementationOnce(async (...args) => {
      expect(args.slice(0, 2)).toEqual([venueId, a.id])
      const tx = args[2]
      if (!tx) throw new Error('The merge must query its terminal blocker on the real locked transaction')
      const [{ pid }] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid()::int AS pid`
      acquired(pid) // Scope has acquired both real ordered Order rows; no mutation yet.
      await resume
      return original(...args)
    })
    const referrals = jest.spyOn(referralRefund, 'onOrderCancelled')
    const winner = resultadoDe(mergeOrders(venueId, b.id, a.id))
    let loser: ReturnType<typeof resultadoDe> | undefined
    try {
      const holderPid = await conPlazo(claimed, 5_000, 'Winning merge never reached its real locked terminal check')
      let settled = false
      loser = resultadoDe(mergeOrders(venueId, a.id, b.id)).finally(() => (settled = true))
      let waiter: { pid: number; blockers: number[]; query: string } | undefined
      for (let i = 0; i < 200; i++) {
        // hz:381780f0:D3: la perdedora espera ya en los candados de comandas de las dos cuentas, que unir toma en orden antes que las
        // filas (antes llegaba a las filas y ahí esperaba). Sigue siendo una espera real detrás de la ganadora.
        const rows = await prisma.$queryRaw<Array<{ pid: number; blockers: number[]; query: string }>>`
          SELECT pid, pg_blocking_pids(pid) AS blockers, query FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'
            AND ${holderPid} = ANY(pg_blocking_pids(pid))
            AND query ILIKE '%pg_advisory_xact_lock%'`
        if (rows.length) {
          waiter = rows[0]
          break
        }
        await esperar(25)
      }
      expect(waiter).toBeDefined()
      expect(waiter?.blockers).toContain(holderPid)
      expect(settled).toBe(false)
      expect(await estadoCompletoOrdenes([a.id, b.id])).toEqual(before)
      release()
      const [won, lost] = await Promise.all([winner, loser])
      expect(won.ok).toBe(true)
      expect(lost.ok).toBe(false)
      const error = (lost as { e: unknown }).e
      expect(error).toBeInstanceOf(OrderTableTopologyChanged)
      expect(error).toMatchObject({ message: 'ORDER_TABLE_TOPOLOGY_CHANGED' })
      expect(String((error as Error).message)).not.toMatch(/40P01|deadlock|P2034/i)
    } finally {
      release()
      await Promise.all([winner, loser])
      getBroadcastingService.mockImplementation(originalPublication ?? (() => null))
    }
    const committed = await estadoCompletoOrdenes([a.id, b.id])
    expect(committed.orders.filter(order => order.status === 'CANCELLED')).toHaveLength(1)
    expect(committed.orders.find(order => order.id === a.id)).toMatchObject({ status: 'CANCELLED', version: a.version + 1 })
    expect(Number(committed.orders.find(order => order.id === a.id)?.total)).toBe(0)
    const surviving = committed.orders.find(order => order.id === b.id)!
    expect(surviving.status).toBe(b.status)
    expect(Number(surviving.subtotal)).toBe(100)
    expect(Number(surviving.total)).toBe(100)
    expect(Number(surviving.remainingBalance)).toBe(100)
    expect(committed.items.map(item => item.id)).toEqual([...a.itemIds, ...b.itemIds].sort())
    expect(committed.items.every(item => item.orderId === b.id)).toBe(true)
    expect(committed.payments).toBe(0)
    expect(committed.terminalRequests).toBe(0)
    expect(referrals).toHaveBeenCalledTimes(1)
    expect(referrals).toHaveBeenCalledWith({ orderId: a.id, venueId })
    const mergeAudits = (logAction as jest.Mock).mock.calls.filter(([entry]) => entry.action === 'ORDERS_MERGED')
    expect(mergeAudits).toHaveLength(1)
    expect(mergeAudits[0][0]).toMatchObject({ entityId: b.id, data: { sourceOrderId: a.id, items: 1 } })
    const auditCalls = (logAction as jest.Mock).mock.calls.length
    const publicationCalls = (socketManager.getBroadcastingService as jest.Mock).mock.calls.length
    // D2: one ORDER_UPDATED for the surviving target (its total changed); one from avisarOrdenCancelada for the source; the third
    // service acquisition checks the empty Table set.
    expect(publicationCalls - publicationBaseline).toBe(3)
    expect(broadcast.mock.calls).toEqual([
      [venueId, SocketEventType.ORDER_UPDATED, { orderId: b.id }],
      [venueId, SocketEventType.ORDER_UPDATED, { orderId: a.id, status: 'CANCELLED' }],
    ])
    const stable = await resultadoDe(mergeOrders(venueId, a.id, b.id))
    expect(stable.ok).toBe(false)
    expect((stable as { e: unknown }).e).toBeInstanceOf(BadRequestError)
    expect((stable as { e: unknown }).e).toMatchObject({
      statusCode: 400,
      code: 'ORDER_CANCELLED_NO_EDIT',
      message: 'Esta cuenta ya se juntó con otra. Búscala en el plano de mesas y sigue ahí.',
    })
    expect(await estadoCompletoOrdenes([a.id, b.id])).toEqual(committed)
    expect(referrals).toHaveBeenCalledTimes(1)
    expect((logAction as jest.Mock).mock.calls).toHaveLength(auditCalls)
    expect((socketManager.getBroadcastingService as jest.Mock).mock.calls).toHaveLength(publicationCalls)
    // La fusión rechazada no publica nada más: siguen los dos avisos de la fusión ganadora (D2: destino + origen).
    expect(broadcast).toHaveBeenCalledTimes(2)
  })
})

// ═══════════════════════════════════════════════════════════════════════════════════════════════════════════════════
describe('Checkout de vales (cancelAreaTicketCheckout)', () => {
  async function sesionDeVales() {
    const deviceUid = `${fixture}-uid-${randomUUID().slice(0, 8)}`
    const terminal = await prisma.terminal.create({
      data: {
        venueId,
        name: 'caja de vales',
        serialNumber: `${fixture}-ser-${randomUUID().slice(0, 8)}`,
        type: 'TPV_ANDROID',
        deviceUid,
        canCheckoutAreaTickets: true,
      } as Prisma.TerminalUncheckedCreateInput,
    })
    const orden = await nuevaOrden()
    const sesion = await prisma.areaTicketCheckoutSession.create({
      data: {
        venueId,
        terminalId: terminal.id,
        idempotencyKey: randomUUID(),
        expiresAt: new Date(Date.now() + 3_600_000),
        orderId: orden.id,
        status: 'MATERIALIZED',
      } as Prisma.AreaTicketCheckoutSessionUncheckedCreateInput,
    })
    const cancelar = () => cancelAreaTicketCheckout(venueId, sesion.id, { idempotencyKey: randomUUID(), deviceUid } as any)
    return { orden, sesion, cancelar }
  }

  it('(a) espera a una admisión en curso sobre la orden de la venta y rechaza con el 409: ni la venta ni la orden se cancelan', async () => {
    const { orden, sesion, cancelar } = await sesionDeVales()
    await escenarioAdmisionRetiene(orden.id, cancelar)
    expect((await estado(orden.id)).status).not.toBe('CANCELLED')
    expect((await prisma.areaTicketCheckoutSession.findUniqueOrThrow({ where: { id: sesion.id } })).status).not.toBe('CANCELLED')
  })

  it('(c) una admisión que llega mientras la cancelación de la venta tiene el candado espera y sale con 400', async () => {
    const { orden, cancelar } = await sesionDeVales()
    await escenarioRutaRetiene(orden.id, cancelar)
    expect((await estado(orden.id)).status).toBe('CANCELLED')
  })

  it('(d) control: sin bloqueador cancela la venta y su orden', async () => {
    const { orden, sesion, cancelar } = await sesionDeVales()
    await cancelar()
    expect((await estado(orden.id)).status).toBe('CANCELLED')
    expect((await prisma.areaTicketCheckoutSession.findUniqueOrThrow({ where: { id: sesion.id } })).status).toBe('CANCELLED')
  })

  it('🔴 D39: cancelar la venta de vales limpia la marca de «por mandar a cocina» de su orden', async () => {
    const { orden, cancelar } = await sesionDeVales()
    await prisma.order.update({ where: { id: orden.id }, data: { kitchenPendingAt: new Date() } })
    await cancelar()
    expect(await estado(orden.id)).toMatchObject({ status: 'CANCELLED', kitchenPendingAt: null })
  })
})

// hz:e82938e1:D39: como `cancelOrderInTransaction` (D38). Una cuenta con una ronda por mandar a cocina (su marca) que se anula por el
// panel: antes la marca sobrevivía y, si el dinero ya capturado reabría la cuenta antes del barrido (cada minuto), el barrido la armaba
// (regla S1: una cancelada reabierta no vuelve a la cocina). Sólo la anulación la limpia: otra edición la deja como estaba.
describe('D39: anular por el panel limpia la marca de «por mandar a cocina»', () => {
  const marcada = () => nuevaOrden({ kitchenPendingAt: new Date() })

  it('🔴 DELETE (deleteOrder)', async () => {
    const orden = await marcada()
    await deleteOrder(venueId, orden.id)
    expect(await estado(orden.id)).toMatchObject({ status: 'CANCELLED', kitchenPendingAt: null })
  })

  it.each(['CANCELLED', 'DELETED'])('🔴 PUT con status %s (updateOrder)', async status => {
    const orden = await marcada()
    await updateOrder(venueId, orden.id, { status } as any)
    expect(await estado(orden.id)).toMatchObject({ status, kitchenPendingAt: null })
  })

  it('control: un PUT que no anula deja la marca de la ronda como estaba', async () => {
    const orden = await marcada()
    await updateOrder(venueId, orden.id, { customerName: 'Ana' } as any)
    expect((await estado(orden.id)).kitchenPendingAt).toEqual(orden.kitchenPendingAt)
  })
})

// ═══════════════════════════════════════════════════════════════════════════════════════════════════════════════════
describe('DELETE de POS-sync (processPosOrderDeleteEvent): verdad externa, no se rechaza', () => {
  const eventoDeBorrado = (externalId: string) => processPosOrderDeleteEvent({ venueId, orderData: { externalId } } as any)

  it('con un cobro vivo marca DELETED igual, pero grita 🚨 y deja ActivityLog para conciliar', async () => {
    const externalId = `sr:1:${randomUUID().slice(0, 8)}`
    const orden = await nuevaOrden({ externalId })
    const vivo = await prisma.terminalPaymentRequest.create({
      data: {
        requestId: nextRequest(),
        venueId,
        terminalId: `${fixture}-vivo-${randomUUID().slice(0, 8)}`,
        orderId: orden.id,
        amountCents: 10000,
        status: 'PENDING',
        expiresAt: new Date(Date.now() + 60_000),
      },
    })
    await eventoDeBorrado(externalId)
    expect((await estado(orden.id)).status).toBe('DELETED')
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('🚨'),
      expect.objectContaining({ orderId: orden.id, requestId: vivo.requestId }),
    )
    expect(logAction).toHaveBeenCalledWith(
      expect.objectContaining({
        venueId,
        entity: 'Order',
        entityId: orden.id,
        action: 'ORDER_DELETED_WITH_LIVE_TERMINAL_CHARGE',
        data: expect.objectContaining({ requestId: vivo.requestId }),
      }),
    )
  })

  it('(c) una admisión que llega mientras el borrado de POS-sync tiene el candado espera y sale con 400', async () => {
    const externalId = `sr:1:${randomUUID().slice(0, 8)}`
    const orden = await nuevaOrden({ externalId })
    await escenarioRutaRetiene(orden.id, () => eventoDeBorrado(externalId))
    expect((await estado(orden.id)).status).toBe('DELETED')
  })

  it('control: sin cobro vivo marca DELETED sin alarma', async () => {
    const externalId = `sr:1:${randomUUID().slice(0, 8)}`
    const orden = await nuevaOrden({ externalId })
    await eventoDeBorrado(externalId)
    expect((await estado(orden.id)).status).toBe('DELETED')
    expect(logger.error).not.toHaveBeenCalledWith(expect.stringContaining('🚨'), expect.anything())
  })
})

// ═══════════════════════════════════════════════════════════════════════════════════════════════════════════════════
// Auditoría Fable 11-sep (P2-7): la cancelación de un pedido de delivery es verdad EXTERNA, igual que el borrado de
// POS-sync: no se rechaza, pero se marca bajo el candado de la orden y, si quedaba un cobro de terminal vivo, grita.
describe('Cancelación de delivery (cancelDeliveryOrder): verdad externa, no se rechaza', () => {
  const pedido = async () => {
    const externo = randomUUID().slice(0, 8)
    const orden = await nuevaOrden({ externalId: `RAPPI:${externo}`, status: 'CONFIRMED' })
    return { orden, cancelar: () => cancelDeliveryOrder(externo, 'RAPPI', 'prueba') }
  }

  it('con un cobro vivo cancela igual, pero grita 🚨 y deja ActivityLog para conciliar', async () => {
    const { orden, cancelar } = await pedido()
    const vivo = await prisma.terminalPaymentRequest.create({
      data: {
        requestId: nextRequest(),
        venueId,
        terminalId: `${fixture}-vivo-${randomUUID().slice(0, 8)}`,
        orderId: orden.id,
        amountCents: 10000,
        status: 'PENDING',
        expiresAt: new Date(Date.now() + 60_000),
      },
    })
    await expect(cancelar()).resolves.toMatchObject({ outcome: 'CANCELLED', orderId: orden.id })
    expect((await estado(orden.id)).status).toBe('CANCELLED')
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('cobro de terminal'),
      expect.objectContaining({ orderId: orden.id, requestId: vivo.requestId }),
    )
    expect(logAction).toHaveBeenCalledWith(
      expect.objectContaining({
        venueId,
        entity: 'Order',
        entityId: orden.id,
        action: 'ORDER_CANCELLED_WITH_LIVE_TERMINAL_CHARGE',
        data: expect.objectContaining({ requestId: vivo.requestId, source: 'DELIVERY', provider: 'RAPPI' }),
      }),
    )
  })

  it('(c) una admisión que llega mientras la cancelación de delivery tiene el candado espera y sale con 400', async () => {
    const { orden, cancelar } = await pedido()
    await escenarioRutaRetiene(orden.id, cancelar)
    expect((await estado(orden.id)).status).toBe('CANCELLED')
  })

  it('control: sin cobro vivo cancela sin alarma de cobro', async () => {
    const { orden, cancelar } = await pedido()
    await cancelar()
    expect((await estado(orden.id)).status).toBe('CANCELLED')
    expect(logger.error).not.toHaveBeenCalledWith(expect.stringContaining('cobro de terminal'), expect.anything())
  })
})

// ═══════════════════════════════════════════════════════════════════════════════════════════════════════════════════
// Auditoría Fable 11-sep (P2-8): con dinero YA registrado, una anulación parcial no puede dejar el total por debajo de
// lo cobrado. Antes quedaba `remainingBalance = max(0, total − pagado)` sin reembolso ni alerta: un sobrepago mudo.
describe('Anular artículos por debajo de lo ya cobrado (voidItems)', () => {
  const anularUno = (orden: { id: string; version: number; itemIds: string[] }) => () =>
    voidItems(venueId, orden.id, { itemIds: [orden.itemIds[0]], reason: 'prueba', staffId, expectedVersion: orden.version })

  // D3 (Codex r8 #1, hz:bfdfe409:D3): con lo cobrado anotado sólo en el resumen, la TPV ya no anula una parte (como con un cobro
  // registrado): primero se devuelve el pago. El tope de abajo (ORDER_VOID_BELOW_PAID) se queda de respaldo.
  it('PARTIAL con $80 cobrados sólo en el resumen: anular una parte ⇒ 400 «primero devuelve el pago» y nada cambia', async () => {
    const orden = await nuevaOrdenConArticulos(2, { paymentStatus: 'PARTIAL', paidAmount: new Prisma.Decimal(80) })
    await expect(anularUno(orden)()).rejects.toMatchObject({
      statusCode: 400,
      code: 'CUENTA_CON_ABONO',
      message: 'Esta cuenta ya tiene un pago: para quitar o regalar productos, primero devuelve el pago.',
    })
    expect(await prisma.orderItem.count({ where: { orderId: orden.id } })).toBe(2)
    expect(Number((await prisma.order.findUniqueOrThrow({ where: { id: orden.id } })).total)).toBe(100)
  })

  // D3 «como Square» (hz:bfdfe409:D3): con un cobro registrado ya ni siquiera se llega al tope: la TPV no anula una parte con abono.
  it('los Payment registrados cuentan aunque `Order.paidAmount` esté desfasado (estado histórico inconsistente)', async () => {
    const orden = await nuevaOrdenConArticulos(2)
    await prisma.payment.create({
      data: {
        venueId,
        orderId: orden.id,
        amount: new Prisma.Decimal(80),
        method: 'CASH',
        status: 'COMPLETED',
        feePercentage: new Prisma.Decimal(0),
        feeAmount: new Prisma.Decimal(0),
        netAmount: new Prisma.Decimal(80),
      } as Prisma.PaymentUncheckedCreateInput,
    })
    await expect(anularUno(orden)()).rejects.toMatchObject({ statusCode: 400, code: 'CUENTA_CON_ABONO' })
    expect(await prisma.orderItem.count({ where: { orderId: orden.id } })).toBe(2)
  })

  // D3 (Codex r8 #1): el cobro con propina que aterriza mientras espera deja la cuenta pagada en el resumen: la anulación parcial,
  // releída bajo el candado, ya no entra.
  it('un cobro con propina que aterriza MIENTRAS la anulación espera la frena (la cabecera se relee bajo el candado)', async () => {
    // Un cobro con propina NO sube `Order.version`: el CAS no lo ve. Si el total nuevo se armara con la propina de la
    // prelectura, la cuenta perdería la propina ya cobrada y el saldo por cobrar saldría corto.
    const orden = await nuevaOrdenConArticulos(2)
    const registro = retenerOrden(orden.id, t =>
      t.order.update({
        where: { id: orden.id },
        data: {
          paymentStatus: 'PARTIAL',
          paidAmount: new Prisma.Decimal(35),
          tipAmount: new Prisma.Decimal(5),
          total: new Prisma.Decimal(105),
        },
      }),
    )
    try {
      await registro.lockTomado
      const r = resultadoDe(anularUno(orden)())
      await esperarBloqueoEnOrder()
      registro.soltar()
      await registro.tx
      const res = await r
      expect(res.ok).toBe(false)
      expect((res as { e: unknown }).e).toMatchObject({ statusCode: 400, code: 'CUENTA_CON_ABONO' })
      expect(await prisma.orderItem.count({ where: { orderId: orden.id } })).toBe(2)
    } finally {
      registro.soltar()
      await registro.tx.catch(() => undefined)
    }
  })

  it('un registro que sube lo cobrado MIENTRAS la anulación espera el candado también la frena (relectura bajo el candado)', async () => {
    const orden = await nuevaOrdenConArticulos(2)
    const registro = retenerOrden(orden.id, t =>
      t.order.update({ where: { id: orden.id }, data: { paymentStatus: 'PARTIAL', paidAmount: new Prisma.Decimal(80) } }),
    )
    try {
      await registro.lockTomado
      const r = resultadoDe(anularUno(orden)())
      await esperarBloqueoEnOrder()
      registro.soltar()
      await registro.tx
      const res = await r
      expect(res.ok).toBe(false)
      expect((res as { e: unknown }).e).toMatchObject({ statusCode: 400, code: 'CUENTA_CON_ABONO' })
      expect(await prisma.orderItem.count({ where: { orderId: orden.id } })).toBe(2)
    } finally {
      registro.soltar()
      await registro.tx.catch(() => undefined)
    }
  })
})

// ═══════════════════════════════════════════════════════════════════════════════════════════════════════════════════
// Auditoría Fable 11-sep (P3-7): después del commit, las rutas que cancelan avisan ORDER_UPDATED como `cancelOrder`, para
// que las pantallas abiertas (POS, TPV, dashboard) no sigan mostrando una cuenta viva que ya no existe.
describe('Aviso en tiempo real ORDER_UPDATED después del commit', () => {
  const conAviso = () => {
    const broadcastToVenue = jest.fn()
    ;(socketManager.getBroadcastingService as jest.Mock).mockReturnValue({ broadcastToVenue })
    return broadcastToVenue
  }
  const avisoDe = (orderId: string, status: string) =>
    expect.arrayContaining([[venueId, 'order_updated', expect.objectContaining({ orderId, status })]])

  it('DELETE del dashboard', async () => {
    const orden = await nuevaOrden()
    const aviso = conAviso()
    await deleteOrder(venueId, orden.id)
    expect(aviso.mock.calls).toEqual(avisoDe(orden.id, 'CANCELLED'))
  })

  it('PUT del dashboard a DELETED', async () => {
    const orden = await nuevaOrden()
    const aviso = conAviso()
    await updateOrder(venueId, orden.id, { status: 'DELETED' } as any)
    expect(aviso.mock.calls).toEqual(avisoDe(orden.id, 'DELETED'))
  })

  it('fusión: el ORIGEN se avisa cancelado', async () => {
    const destino = await nuevaOrdenConArticulos(1)
    const origen = await nuevaOrdenConArticulos(1)
    const aviso = conAviso()
    await mergeOrders(venueId, destino.id, origen.id)
    expect(aviso.mock.calls).toEqual(avisoDe(origen.id, 'CANCELLED'))
  })

  it('checkout de vales: la orden de la venta se avisa cancelada', async () => {
    const deviceUid = `${fixture}-uid-${randomUUID().slice(0, 8)}`
    const terminal = await prisma.terminal.create({
      data: {
        venueId,
        name: 'caja de vales',
        serialNumber: `${fixture}-ser-${randomUUID().slice(0, 8)}`,
        type: 'TPV_ANDROID',
        deviceUid,
        canCheckoutAreaTickets: true,
      } as Prisma.TerminalUncheckedCreateInput,
    })
    const orden = await nuevaOrden()
    const sesion = await prisma.areaTicketCheckoutSession.create({
      data: {
        venueId,
        terminalId: terminal.id,
        idempotencyKey: randomUUID(),
        expiresAt: new Date(Date.now() + 3_600_000),
        orderId: orden.id,
        status: 'MATERIALIZED',
      } as Prisma.AreaTicketCheckoutSessionUncheckedCreateInput,
    })
    const aviso = conAviso()
    await cancelAreaTicketCheckout(venueId, sesion.id, { idempotencyKey: randomUUID(), deviceUid } as any)
    expect(aviso.mock.calls).toEqual(avisoDe(orden.id, 'CANCELLED'))
  })

  it('un rechazo NO avisa nada (el aviso va después del commit, nunca antes)', async () => {
    const orden = await nuevaOrden({ paymentStatus: 'PAID' })
    const aviso = conAviso()
    await expect(deleteOrder(venueId, orden.id)).rejects.toMatchObject({ statusCode: 400 })
    expect(aviso).not.toHaveBeenCalled()
  })
})
