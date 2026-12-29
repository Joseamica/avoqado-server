/**
 * mergeOrders — zombie table when the source order came from a SPLIT
 * (Defect 2, 2026-08 hardware repro).
 *
 * Root cause (confirmed by reading splitOrderItems/splitOrderBySeat and
 * mergeOrders in src/services/mobile/order.mobile.service.ts): a child order
 * created by SPLIT_ORDER/SPLIT_BY_SEAT NEVER gets `Table.currentOrderId` set
 * to it — the comment on splitOrderItems says so explicitly ("The table stays
 * OCCUPIED; currentOrderId keeps pointing at the source"). mergeOrders' own
 * table-release step only frees/repoints a table when
 * `Table.currentOrderId === source.id` — a split child never satisfies that,
 * so when it is later the table's LAST open order and gets merged away, the
 * lookup misses, the free-up silently no-ops, and the table stays OCCUPIED
 * with openOrders: [] forever ("zombie table", already seen live on a
 * tablet). The endpoint's own response admits it (`tableFreed: false`).
 *
 * `mergeOrders` is SHARED: /mobile (avoqado-android/ios), /tpv
 * (order-table.tpv.controller.ts) and the offline sync reducer (MERGE_ORDERS
 * intent) all call this exact function. The /tpv controller already
 * reconciled from its own layer (`reconcileTableAfterOrderRemoved`, 2026-08-07);
 * R2-TABLE-01 (auditoría Mesas 40, 2026-10-05) closes the same gap for /mobile
 * and the reducer: when the pointer lookup misses, the shared service calls
 * the same idempotent helper by the order's own `tableId`.
 */

jest.mock('@/services/venueSalesGuard', () => ({
  __esModule: true,
  assertVenueSalesEnabled: jest.fn(),
}))

jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { getBroadcastingService: jest.fn(() => null) },
}))

jest.mock('@/services/mobile/service-charge.mobile.service', () => ({
  __esModule: true,
  syncAutomaticServiceCharges: jest.fn().mockResolvedValue(null),
  syncAutomaticServiceChargesInTransaction: jest.fn().mockResolvedValue(null),
}))

import { Decimal } from '@prisma/client/runtime/library'
import type { Prisma } from '@prisma/client'
import { mergeOrders } from '@/services/mobile/order.mobile.service'
import { prismaMock } from '../../../__helpers__/setup'
// D3 (hz:bfdfe409:D3): separar, dividir y fusionar leen los cobros registrados y pasan el origen por la puerta de lo que baja el
// total; aquí no hay cobros ni terminal (lo prueban las de integración, `quitarConAbono`).
jest.mock('@/services/shared/cuentaConAbono', () => ({
  ...jest.requireActual('@/services/shared/cuentaConAbono'),
  abonoDeLaCuentaEnTx: jest.fn(),
  alBajarElTotalEnTx: jest.fn(),
}))

const VENUE_ID = 'venue-1'
const TARGET_ID = 'target-order-1'
// The order being merged AWAY. It was created by splitOrderItems earlier in
// its life — no `Table` row was ever written with currentOrderId pointing at
// it, exactly as splitOrderItems/splitOrderBySeat leave things.
const SPLIT_CHILD_SOURCE_ID = 'split-child-order-1'
const SOURCE_TABLE_ID = 'table-1'

describe('mergeOrders frees the source table even when the source order came from a split', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    prismaMock.$transaction.mockImplementation(async (callback: any) => callback(prismaMock))
    // Diseño §C.6: la fusión toma el candado de LAS DOS órdenes (`$queryRaw … FOR UPDATE`, 2 filas) y consulta el
    // cobro de terminal vivo del origen DENTRO de la tx.
    prismaMock.$queryRaw.mockImplementation(async (query: any, ...values: any[]) => {
      const sql = Array.isArray(query) ? query.join('?') : query.sql
      if (sql.includes('FROM "Venue"') && sql.includes('FOR KEY SHARE')) return [{ id: VENUE_ID }]
      if (sql.includes('FROM "Order"') && sql.includes('FOR UPDATE')) {
        if (sql.includes('ANY(')) return values[1].map((id: string) => ({ id }))
        return [{ id: SPLIT_CHILD_SOURCE_ID }, { id: TARGET_ID }]
      }
      if (sql.includes('FROM "Table"') && sql.includes('FOR NO KEY UPDATE')) return [{ id: SOURCE_TABLE_ID }]
      // Cuántos hay sentados al juntar (hz:dfe25992:D22): lo prueba en Postgres reservations/cupo-de-mesas.
      if (sql.includes('WITH RECURSIVE sube')) return []
      // D25: unir toma el candado de comandas del origen y pasa sus comandas al destino; aquí no hay comandas.
      if (sql.includes('pg_advisory_xact_lock') || sql.includes('"KdsOrderItem"')) return []
      throw new Error(`Unexpected raw statement: ${sql}`)
    })
    prismaMock.terminalPaymentRequest.findFirst.mockResolvedValue(null)
    // The real Task6 reconciliation helper consumes captured native-shaped topology.
    prismaMock.table.findMany.mockImplementation(async (args: any) =>
      args.where.currentOrderId ? [] : [{ id: SOURCE_TABLE_ID, number: '7', status: 'OCCUPIED', currentOrderId: null }],
    )
    prismaMock.order.findMany.mockImplementation(async (args: any) => {
      const source = {
        id: SPLIT_CHILD_SOURCE_ID,
        tableId: SOURCE_TABLE_ID,
        status: 'PENDING',
        paymentStatus: 'PENDING',
        createdAt: new Date(0),
      }
      const target = { id: TARGET_ID, tableId: null, status: 'CONFIRMED', paymentStatus: 'PENDING', createdAt: new Date(0) }
      return args.where.id ? [source, target].filter(row => args.where.id.in.includes(row.id)) : [source]
    })

    // order.findFirst is called for: target lookup, source lookup, freshSource,
    // freshTarget (all keyed by `where.id`), and — in a correct fix — the
    // sibling-on-this-table lookup (keyed by `where.tableId`). Route by args
    // instead of a fixed call sequence so this test doesn't depend on the
    // exact number/order of calls a future fix makes.
    prismaMock.order.findFirst.mockImplementation((args: any) => {
      const where = args?.where ?? {}
      if (where.id === TARGET_ID) {
        return Promise.resolve({
          id: TARGET_ID,
          orderNumber: 'ORD-TARGET',
          status: 'CONFIRMED',
          paymentStatus: 'PENDING',
          paidAmount: new Decimal(0),
          tableId: null,
          specialRequests: null,
          contratoDePrecio: 'IVA_INCLUIDO',
          cobrosPorServicioQuitados: [],
          orderDiscounts: [],
          serviceCharges: [],
          originSystem: null,
        })
      }
      if (where.id === SPLIT_CHILD_SOURCE_ID) {
        return Promise.resolve({
          id: SPLIT_CHILD_SOURCE_ID,
          orderNumber: 'ORD-SPLIT-CHILD',
          status: 'PENDING',
          paymentStatus: 'PENDING',
          tableId: SOURCE_TABLE_ID,
          customerName: null,
          specialRequests: null,
          contratoDePrecio: 'IVA_INCLUIDO',
          cobrosPorServicioQuitados: [],
          originSystem: null,
          taxAmount: new Decimal(0),
          items: [{ id: 'item-1' }],
          _count: { items: 1 },
          orderDiscounts: [],
          serviceCharges: [],
        })
      }
      if (where.tableId === SOURCE_TABLE_ID) {
        // The split child was the table's ONLY open order — no sibling to
        // repoint to, so the table must be released.
        return Promise.resolve(null)
      }
      return Promise.resolve(null)
    })

    // Split children never get a Table row pointing at them via currentOrderId
    // — this is the literal root cause, reproduced here.
    prismaMock.table.findFirst.mockImplementation((args: any) => {
      const where = args?.where ?? {}
      if (where.currentOrderId === SPLIT_CHILD_SOURCE_ID) return Promise.resolve(null)
      if (where.id === SOURCE_TABLE_ID) {
        return Promise.resolve({ id: SOURCE_TABLE_ID, number: 7, currentOrderId: 'some-earlier-closed-order' })
      }
      return Promise.resolve(null)
    })
    prismaMock.table.update.mockImplementation(async (args: Prisma.TableUpdateArgs) => ({ id: SOURCE_TABLE_ID, number: '7', ...args.data }))

    prismaMock.orderItem.updateMany.mockResolvedValue({ count: 1 })
    prismaMock.orderServiceCharge.deleteMany.mockResolvedValue({ count: 0 })
    prismaMock.orderItem.findMany.mockResolvedValue([{ id: 'item-1', orderPromotionId: null, total: new Decimal(100) }])
    prismaMock.orderDiscount.findMany.mockResolvedValue([])
    prismaMock.orderServiceCharge.findMany.mockResolvedValue([])
    prismaMock.order.update.mockResolvedValue({
      tableId: SOURCE_TABLE_ID,
      subtotal: new Decimal(100),
      discountAmount: new Decimal(0),
      serviceChargeAmount: new Decimal(0),
      total: new Decimal(100),
      version: 2,
    })
  })

  // R2-TABLE-01: este caso estuvo en skip mientras `/mobile` estaba congelado (sólo `/tpv` reconciliaba). Ahora el
  // servicio compartido reconcilia por el `tableId` propio de la orden cuando el puntero no la encuentra.
  it('releases table-1 (AVAILABLE, currentOrderId: null) after merging away its only order, a split child', async () => {
    const result = await mergeOrders(VENUE_ID, TARGET_ID, SPLIT_CHILD_SOURCE_ID, 'staff-1')

    expect(prismaMock.table.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: SOURCE_TABLE_ID },
        data: expect.objectContaining({ status: 'AVAILABLE', currentOrderId: null }),
      }),
    )
    expect(result.tableFreed).toBe(true)
  })

  // hz:e9a77248:D5: el origen se cancela con la marca de a qué cuenta se unió (el DASHBOARD y el MCP ya no la cuentan como
  // cancelación). El «Fusionada en …» se queda: las apps viejas lo enseñan.
  it('cancels the source with mergedIntoOrderId = target, in the same update, keeping «Fusionada en …»', async () => {
    await mergeOrders(VENUE_ID, TARGET_ID, SPLIT_CHILD_SOURCE_ID, 'staff-1')

    const cancelaElOrigen = prismaMock.order.update.mock.calls
      .map(([args]: any[]) => args)
      .filter((args: any) => args.where?.id === SPLIT_CHILD_SOURCE_ID && args.data?.status === 'CANCELLED')
    expect(cancelaElOrigen).toHaveLength(1)
    expect(cancelaElOrigen[0].data).toMatchObject({
      status: 'CANCELLED',
      mergedIntoOrderId: TARGET_ID,
      specialRequests: 'Fusionada en ORD-TARGET',
      total: 0,
    })
    // El destino nunca se marca a sí mismo.
    for (const [args] of prismaMock.order.update.mock.calls as any[])
      if (args.where?.id === TARGET_ID) expect(args.data).not.toHaveProperty('mergedIntoOrderId')
  })

  it('regression: when the table pointer DOES point at the source, repoints/frees through the pointer path as before', async () => {
    prismaMock.table.findMany.mockResolvedValue([
      { id: SOURCE_TABLE_ID, number: '7', status: 'OCCUPIED', currentOrderId: SPLIT_CHILD_SOURCE_ID },
    ])

    const result = await mergeOrders(VENUE_ID, TARGET_ID, SPLIT_CHILD_SOURCE_ID, 'staff-1')

    expect(prismaMock.table.update).toHaveBeenCalledTimes(1)
    expect(prismaMock.table.update).toHaveBeenCalledWith({
      where: { id: SOURCE_TABLE_ID },
      data: { status: 'AVAILABLE', currentOrderId: null },
      select: { id: true, number: true, status: true, currentOrderId: true },
    })
    expect(result.tableFreed).toBe(true)
  })

  // r5 #1: un POS viejo une TODAS las cuentas de la mesa que selecciona; en una ficha con dos cuentas vivas (dos clientes) eso las
  // mezcla. El POS nuevo manda `porCuenta: true`; sin la marca, la ruta del POS y la cola rechazan con 409.
  describe('ficha de barra con dos cuentas vivas', () => {
    const enFicha = (vivas: number) => {
      const base = prismaMock.order.findFirst.getMockImplementation() as any
      prismaMock.order.findFirst.mockImplementation(async (args: any) => {
        const row = await base(args)
        return row && args?.where?.id === SPLIT_CHILD_SOURCE_ID ? { ...row, table: { isTabSlot: true } } : row
      })
      prismaMock.order.count.mockImplementation(async (args: any) => (args?.where?.tableId === SOURCE_TABLE_ID ? vivas : 0))
    }

    it('sin porCuenta ⇒ 409 TAB_SLOT_MERGE_NEEDS_UPDATE y no mueve nada', async () => {
      enFicha(2)
      await expect(mergeOrders(VENUE_ID, TARGET_ID, SPLIT_CHILD_SOURCE_ID, 'staff-1', { porCuenta: false })).rejects.toMatchObject({
        statusCode: 409,
        code: 'TAB_SLOT_MERGE_NEEDS_UPDATE',
        message: 'Actualiza la app para unir cuentas de barra separadas',
      })
      expect(prismaMock.orderItem.updateMany).not.toHaveBeenCalled()
    })

    it('con porCuenta: true ⇒ une como siempre', async () => {
      enFicha(2)
      await expect(mergeOrders(VENUE_ID, TARGET_ID, SPLIT_CHILD_SOURCE_ID, 'staff-1', { porCuenta: true })).resolves.toBeDefined()
      expect(prismaMock.orderItem.updateMany).toHaveBeenCalled()
    })

    it('una ficha con UNA cuenta viva, sin porCuenta ⇒ une como siempre', async () => {
      enFicha(1)
      await expect(mergeOrders(VENUE_ID, TARGET_ID, SPLIT_CHILD_SOURCE_ID, 'staff-1', { porCuenta: false })).resolves.toBeDefined()
    })

    it('quien no pasa la opción (TPV, MCP) ⇒ une como siempre', async () => {
      enFicha(2)
      await expect(mergeOrders(VENUE_ID, TARGET_ID, SPLIT_CHILD_SOURCE_ID, 'staff-1')).resolves.toBeDefined()
    })
  })

  // Ola 4: el POS manda dónde vio el destino y el origen; si el origen ya no está ahí ⇒ 409 ORDER_MOVED y no se une nada.
  describe('esperado (Ola 4)', () => {
    it('destino y origen en su lugar ⇒ une', async () => {
      const esperado = { destino: { tableId: null }, origenes: [{ orderId: SPLIT_CHILD_SOURCE_ID, tableId: SOURCE_TABLE_ID }] }
      await expect(mergeOrders(VENUE_ID, TARGET_ID, SPLIT_CHILD_SOURCE_ID, 'staff-1', { porCuenta: true, esperado })).resolves.toBeDefined()
      expect(prismaMock.orderItem.updateMany).toHaveBeenCalled()
    })

    it('el origen se movió a otra mesa ⇒ 409 ORDER_MOVED y nada se une', async () => {
      const esperado = { destino: { tableId: null }, origenes: [{ orderId: SPLIT_CHILD_SOURCE_ID, tableId: 'otra-mesa' }] }
      await expect(mergeOrders(VENUE_ID, TARGET_ID, SPLIT_CHILD_SOURCE_ID, 'staff-1', { porCuenta: true, esperado })).rejects.toMatchObject(
        { statusCode: 409, code: 'ORDER_MOVED', details: { orderIds: [SPLIT_CHILD_SOURCE_ID] } },
      )
      expect(prismaMock.orderItem.updateMany).not.toHaveBeenCalled()
      expect(prismaMock.order.update).not.toHaveBeenCalled()
    })

    it('el destino se movió ⇒ 409 ORDER_MOVED con su id', async () => {
      const esperado = { destino: { tableId: 'mesa-9' }, origenes: [{ orderId: SPLIT_CHILD_SOURCE_ID, tableId: SOURCE_TABLE_ID }] }
      await expect(mergeOrders(VENUE_ID, TARGET_ID, SPLIT_CHILD_SOURCE_ID, 'staff-1', { porCuenta: true, esperado })).rejects.toMatchObject(
        { code: 'ORDER_MOVED', details: { orderIds: [TARGET_ID] } },
      )
      expect(prismaMock.orderItem.updateMany).not.toHaveBeenCalled()
    })
  })

  // Ola 5 (r9 #4): el origen desapareció antes del candado. Con `esperado` ⇒ 409 ORDER_MOVED con su id; sin él, el 404 de hoy.
  describe('cuenta desaparecida antes del candado (Ola 5)', () => {
    beforeEach(() => {
      prismaMock.order.findMany.mockImplementation(async (args: any) =>
        args.where.id
          ? [{ id: TARGET_ID, tableId: null, status: 'CONFIRMED', paymentStatus: 'PENDING', createdAt: new Date(0) }].filter(row =>
              args.where.id.in.includes(row.id),
            )
          : [],
      )
    })
    const esperado = { destino: { tableId: null }, origenes: [{ orderId: SPLIT_CHILD_SOURCE_ID, tableId: SOURCE_TABLE_ID }] }

    it('con esperado ⇒ 409 ORDER_MOVED con el id del origen', async () => {
      await expect(mergeOrders(VENUE_ID, TARGET_ID, SPLIT_CHILD_SOURCE_ID, 'staff-1', { porCuenta: true, esperado })).rejects.toMatchObject(
        { statusCode: 409, code: 'ORDER_MOVED', details: { orderIds: [SPLIT_CHILD_SOURCE_ID] } },
      )
      expect(prismaMock.orderItem.updateMany).not.toHaveBeenCalled()
    })

    it('sin esperado ⇒ el 404 de hoy', async () => {
      await expect(mergeOrders(VENUE_ID, TARGET_ID, SPLIT_CHILD_SOURCE_ID, 'staff-1')).rejects.toMatchObject({ statusCode: 404 })
    })
  })
})
