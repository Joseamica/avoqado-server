/**
 * «Lotes con importe», F1, T3 (hz:77bc0e80:D41): las dos salidas de lotes de los vales por área (el apartado de insumo que se
 * consume al liquidar, y la orden sin apartar) pasan por R1 con el interruptor prendido, y siguen como hoy apagado.
 *
 * Apagado: el mismo SQL del candado, el `data` del lote sin la columna nueva y `costImpact = −usado × costo` sin redondear; el
 * faltante a 4 decimales. Prendido: el candado trae el importe, el lote guarda lo que le queda y el movimiento lleva `−tomado`; el
 * faltante en centavos.
 */
import { AreaTicketCheckoutStatus, AreaTicketInventoryTarget, AreaTicketPaymentAttemptStatus, Prisma } from '@prisma/client'

import { finalizeAreaTicketPaymentInTransaction } from '@/services/mobile/areaTicketV7.mobile.service'
import { fijarInterruptorDeLotes } from '@/services/inventory/importeDelLote'
import { prismaMock } from '../../../__helpers__/setup'

const venueId = 'venue-importe'
const orderId = 'order-importe'
const sessionId = 'checkout-importe'
const attemptId = 'attempt-importe'
const D = (v: Prisma.Decimal.Value) => new Prisma.Decimal(v)

/** El SQL que de verdad sale, con los fragmentos anidados ya pegados. */
function sqlEmitido(args: unknown[]): string {
  const [strings, ...values] = args as [readonly string[], ...unknown[]]
  return Prisma.sql(strings, ...(values as any[])).sql
}
const candadosDeLotes = () =>
  (prismaMock.$queryRaw as jest.Mock).mock.calls.map(sqlEmitido).filter(s => s.includes('FROM "StockBatch"') && s.includes('costPerUnit'))
const datosDeLotes = () => (prismaMock.stockBatch.update as jest.Mock).mock.calls.map(([{ data }]: any) => data)
const movimientos = () => (prismaMock.rawMaterialMovement.create as jest.Mock).mock.calls.map(([{ data }]: any) => data)

function primePaidCheckout() {
  prismaMock.areaTicketCheckoutSession.findFirst.mockResolvedValue({
    id: sessionId,
    orderId,
    status: AreaTicketCheckoutStatus.PAYMENT_PENDING,
  })
  prismaMock.areaTicket.findMany.mockResolvedValue([])
  prismaMock.order.findFirst.mockResolvedValue({ paymentStatus: 'PAID', status: 'COMPLETED' })
  prismaMock.areaTicketPaymentAttempt.findFirst.mockResolvedValue({
    id: attemptId,
    status: AreaTicketPaymentAttemptStatus.PENDING,
    paymentId: null,
  })
  prismaMock.areaTicketInventoryReservation.findMany.mockResolvedValue([])
  prismaMock.areaTicketInventoryReservation.aggregate.mockResolvedValue({ _sum: { quantityBaseUnits: null } })
  prismaMock.areaTicketPaymentAttempt.update.mockResolvedValue({})
  prismaMock.areaTicketCheckoutSession.update.mockResolvedValue({})
  prismaMock.stockBatch.update.mockResolvedValue({})
  prismaMock.rawMaterial.update.mockResolvedValue({})
  let n = 0
  prismaMock.rawMaterialMovement.create.mockImplementation(async ({ data }: any) => ({ id: `mov-${++n}`, ...data }))
}

const finalize = () =>
  finalizeAreaTicketPaymentInTransaction(prismaMock, {
    venueId,
    orderId,
    paymentId: 'payment-importe',
    fullyPaid: true,
    staffId: 'staff-importe',
    locked: { sessionId, attemptId },
  })

/** Insumo y lotes que contesta el candado (con su importe sólo si el SQL lo pide, como Postgres). */
function primeInsumo(
  insumo: { id: string; stock: string; costo: string },
  lotes: Array<{ id: string; rq: string; costo: string; rv: string }>,
) {
  ;(prismaMock.$queryRaw as jest.Mock).mockImplementation(async (...args: unknown[]) => {
    const sql = sqlEmitido(args)
    if (sql.includes('FROM "RawMaterial"'))
      return [{ id: insumo.id, currentStock: D(insumo.stock), unit: 'KILOGRAM', costPerUnit: D(insumo.costo) }]
    if (sql.includes('FROM "StockBatch"')) {
      const conImporte = sql.includes('"remainingValue"')
      return lotes.map(l => ({
        id: l.id,
        remainingQuantity: D(l.rq),
        costPerUnit: D(l.costo),
        ...(conImporte ? { remainingValue: D(l.rv) } : {}),
      }))
    }
    return []
  })
}

/** E3: el apartado de 0.300 kg de un vale: un lote de 0.100 kg alcanza en parte y 0.200 kg salen sin lote. */
function primeApartado() {
  const apartado = {
    id: 'reservation-harina',
    areaTicketLineId: 'line-harina',
    inventoryKind: AreaTicketInventoryTarget.RAW_MATERIAL,
    inventoryId: 'raw-harina',
    quantityBaseUnits: D('0.300'),
  }
  prismaMock.areaTicketInventoryReservation.findMany.mockImplementation(async ({ where }: any) =>
    where.areaTicket?.checkoutSessionId ? [apartado] : [],
  )
  prismaMock.areaTicketInventoryReservation.update.mockResolvedValue({})
  prismaMock.orderItem.findMany.mockResolvedValue([])
  primeInsumo({ id: 'raw-harina', stock: '0.100', costo: '10.005' }, [{ id: 'lote-harina', rq: '0.100', costo: '33.3333', rv: '3.33' }])
}

/** E4: una orden sin apartar con un extra de 0.100 kg de un insumo con un lote de 0.300 kg ($10.00). */
function primeOrdenSinApartar() {
  prismaMock.orderItem.findMany.mockResolvedValue([
    {
      id: 'item-taco',
      areaTicketLineId: null,
      quantity: 1,
      weightQuantity: null,
      product: { id: 'product-taco', name: 'Taco', trackInventory: false, inventoryMethod: null, inventory: null, recipe: null },
      modifiers: [
        {
          quantity: 1,
          modifier: {
            id: 'modifier-queso',
            groupId: 'group-extras',
            rawMaterialId: 'raw-queso',
            quantityPerUnit: D('0.100'),
            unit: 'KILOGRAM',
            inventoryMode: 'ADDITION',
            rawMaterial: { id: 'raw-queso', name: 'Queso', unit: 'KILOGRAM' },
          },
        },
      ],
    },
  ])
  primeInsumo({ id: 'raw-queso', stock: '0.300', costo: '30' }, [{ id: 'lote-queso', rq: '0.300', costo: '33.3333', rv: '10.00' }])
}

describe('vales por área — apagado = hoy', () => {
  beforeEach(primePaidCheckout)

  it('E3 apartado: el candado de siempre, el lote sin importe, el costo sin redondear y el faltante a 4 decimales', async () => {
    primeApartado()

    await expect(finalize()).resolves.toEqual({ areaTicketOrder: true, sessionId })

    expect(candadosDeLotes()).toEqual([
      `
    SELECT id, "remainingQuantity", "costPerUnit"
    FROM "StockBatch"
    WHERE "venueId" = ?
      AND "rawMaterialId" = ?
      AND status = 'ACTIVE'
      AND "remainingQuantity" > 0
    ORDER BY "receivedDate" ASC, id ASC
    FOR UPDATE
  `,
    ])
    expect(datosDeLotes()).toEqual([{ remainingQuantity: D(0), status: 'DEPLETED', depletedAt: expect.any(Date) }])
    // 0.1 × 33.3333 = 3.33333 (sin redondear) · 0.2 × 10.005 = 2.001 (4 decimales)
    expect(movimientos().map(m => [m.batchId, m.costImpact.toString()])).toEqual([
      ['lote-harina', '-3.33333'],
      [null, '-2.001'],
    ])
  })

  it('E4 orden sin apartar: el candado de siempre, el lote sin importe y el costo sin redondear', async () => {
    primeOrdenSinApartar()

    await expect(finalize()).resolves.toEqual({ areaTicketOrder: true, sessionId })

    expect(candadosDeLotes()).toEqual([
      `
      SELECT id, "remainingQuantity", "costPerUnit"
      FROM "StockBatch"
      WHERE "venueId" = ?
        AND "rawMaterialId" = ?
        AND status = 'ACTIVE'
        AND "remainingQuantity" > 0
      ORDER BY "receivedDate" ASC, id ASC
      FOR UPDATE
    `,
    ])
    expect(datosDeLotes()).toEqual([{ remainingQuantity: D('0.2'), status: 'ACTIVE', depletedAt: null }])
    expect(movimientos().map(m => [m.batchId, m.costImpact.toString()])).toEqual([['lote-queso', '-3.33333']])
  })
})

describe('vales por área — prendido = R1', () => {
  beforeEach(() => {
    primePaidCheckout()
    fijarInterruptorDeLotes(new Date())
    prismaMock.rawMaterial.findUniqueOrThrow.mockResolvedValue({ negativeStockQuantity: null, negativeStockValue: null } as never)
  })
  afterEach(() => fijarInterruptorDeLotes(null))

  it('E3 apartado: el lote se vacía y se lleva todo su importe; el faltante va en centavos', async () => {
    primeApartado()

    await expect(finalize()).resolves.toEqual({ areaTicketOrder: true, sessionId })

    expect(candadosDeLotes()[0]).toContain('"costPerUnit", "remainingValue"')
    expect(datosDeLotes()).toEqual([{ remainingQuantity: D(0), status: 'DEPLETED', depletedAt: expect.any(Date), remainingValue: D(0) }])
    // el lote: sus $3.33 completos · el faltante: 0.2 × 10.005 = 2.001 → $2.00
    expect(movimientos().map(m => [m.batchId, m.costImpact.toString()])).toEqual([
      ['lote-harina', '-3.33'],
      [null, '-2'],
    ])
  })

  it('E4 orden sin apartar: 0.100 de 0.300 kg con $10.00 se lleva $3.33 y deja $6.67', async () => {
    primeOrdenSinApartar()

    await expect(finalize()).resolves.toEqual({ areaTicketOrder: true, sessionId })

    expect(candadosDeLotes()[0]).toContain('"costPerUnit", "remainingValue"')
    expect(datosDeLotes()).toEqual([{ remainingQuantity: D('0.2'), status: 'ACTIVE', depletedAt: null, remainingValue: D('6.67') }])
    expect(movimientos().map(m => [m.batchId, m.costImpact.toString()])).toEqual([['lote-queso', '-3.33']])
  })
})
