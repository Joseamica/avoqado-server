import { AreaTicketCheckoutStatus, AreaTicketInventoryTarget, AreaTicketPaymentAttemptStatus, Prisma } from '@prisma/client'

import logger from '@/config/logger'
import {
  cerrarSesionDeValesAlCerrarLaVenta,
  cerrarSesionDeVentaCerradaPorOtroCanal,
  finalizeAreaTicketPaymentInTransaction,
  lockAreaTicketCheckoutForPayment,
} from '@/services/mobile/areaTicketV7.mobile.service'
import { prismaMock } from '../../../__helpers__/setup'

const venueId = 'venue-inventory'
const orderId = 'order-paid'
const sessionId = 'checkout-session'
const attemptId = 'payment-attempt'

function sqlText(query: unknown): string {
  if (Array.isArray(query)) return query.join(' ')
  if (query && typeof query === 'object' && 'strings' in query) {
    return Array.from((query as { strings: readonly string[] }).strings).join(' ')
  }
  return String(query)
}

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
}

function finalize() {
  return finalizeAreaTicketPaymentInTransaction(prismaMock, {
    venueId,
    orderId,
    paymentId: 'payment-paid',
    fullyPaid: true,
    staffId: 'staff-paid',
    locked: { sessionId, attemptId },
  })
}

describe('AreaTicket v7 inventory finalization', () => {
  beforeEach(() => {
    primePaidCheckout()
  })

  it('🔴 D16 (hz:ddfcd1d0:D16): una línea por piezas sin existencia libre se cobra y queda en negativo, como una venta normal', async () => {
    prismaMock.orderItem.findMany.mockResolvedValue([
      {
        id: 'item-none',
        areaTicketLineId: 'line-none',
        quantity: 2,
        weightQuantity: null,
        product: {
          id: 'product-none',
          name: 'Producto NONE',
          trackInventory: true,
          inventoryMethod: 'QUANTITY',
          inventory: { id: 'inventory-none' },
          recipe: null,
        },
        modifiers: [],
      },
    ])
    prismaMock.$queryRaw.mockImplementation(async (query: unknown) => {
      const sql = sqlText(query)
      if (sql.includes('UPDATE "Inventory"')) {
        return [{ id: 'inventory-none', currentStock: new Prisma.Decimal('-1.000'), previousStock: new Prisma.Decimal('1.000') }]
      }
      if (sql.includes('FROM "Inventory"')) {
        return [{ id: 'inventory-none', currentStock: new Prisma.Decimal('1.000') }]
      }
      return []
    })

    await expect(finalize()).resolves.toBeDefined()

    expect(prismaMock.inventoryMovement.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        inventoryId: 'inventory-none',
        type: 'SALE',
        quantity: new Prisma.Decimal(2).neg(),
        previousStock: new Prisma.Decimal('1.000'),
        newStock: new Prisma.Decimal('-1.000'),
      }),
    })
  })

  it('D16: con la existencia ya en negativo, se cobra igual y baja más (antes: 409 «Disponible: 0.000»)', async () => {
    prismaMock.orderItem.findMany.mockResolvedValue([
      {
        id: 'item-none',
        areaTicketLineId: 'line-none',
        quantity: 2,
        weightQuantity: null,
        product: {
          id: 'product-none',
          name: 'Producto NONE',
          trackInventory: true,
          inventoryMethod: 'QUANTITY',
          inventory: { id: 'inventory-none' },
          recipe: null,
        },
        modifiers: [],
      },
    ])
    prismaMock.$queryRaw.mockImplementation(async (query: unknown) => {
      const sql = sqlText(query)
      if (sql.includes('UPDATE "Inventory"')) {
        return [{ id: 'inventory-none', currentStock: new Prisma.Decimal('-5.000'), previousStock: new Prisma.Decimal('-3.000') }]
      }
      if (sql.includes('FROM "Inventory"')) {
        return [{ id: 'inventory-none', currentStock: new Prisma.Decimal('-3.000') }]
      }
      return []
    })

    await expect(finalize()).resolves.toBeDefined()
    expect(prismaMock.inventoryMovement.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ previousStock: new Prisma.Decimal('-3.000'), newStock: new Prisma.Decimal('-5.000') }),
    })
  })

  it('D16: una línea normal que comparte inventario con apartados de otros vales se cobra (lo apartado ya no la frena)', async () => {
    const currentReservation = {
      id: 'reservation-current',
      areaTicketLineId: 'line-held',
      inventoryKind: AreaTicketInventoryTarget.QUANTITY_INVENTORY,
      inventoryId: 'inventory-shared',
      quantityBaseUnits: new Prisma.Decimal('2.000'),
    }
    prismaMock.areaTicketInventoryReservation.findMany.mockImplementation(async ({ where }: any) => {
      if (where.areaTicket?.checkoutSessionId) return [currentReservation]
      return [currentReservation]
    })
    prismaMock.areaTicketInventoryReservation.aggregate.mockResolvedValue({
      _sum: { quantityBaseUnits: new Prisma.Decimal('4.000') },
    })
    prismaMock.inventoryMovement.create.mockResolvedValue({ id: 'movement-reservation' })
    prismaMock.orderItem.findMany.mockResolvedValue([
      {
        id: 'item-held',
        areaTicketLineId: 'line-held',
        quantity: 2,
        weightQuantity: null,
        product: {
          id: 'product-shared',
          name: 'Producto reservado',
          trackInventory: true,
          inventoryMethod: 'QUANTITY',
          inventory: { id: 'inventory-shared' },
          recipe: null,
        },
        modifiers: [],
      },
      {
        id: 'item-normal',
        areaTicketLineId: null,
        quantity: 5,
        weightQuantity: null,
        product: {
          id: 'product-shared',
          name: 'Producto de caja',
          trackInventory: true,
          inventoryMethod: 'QUANTITY',
          inventory: { id: 'inventory-shared' },
          recipe: null,
        },
        modifiers: [],
      },
    ])
    prismaMock.$queryRaw.mockImplementation(async (query: unknown) => {
      const sql = sqlText(query)
      if (sql.includes('UPDATE "Inventory"')) {
        return [
          {
            id: 'inventory-shared',
            currentStock: new Prisma.Decimal('8.000'),
            previousStock: new Prisma.Decimal('10.000'),
          },
        ]
      }
      if (sql.includes('FROM "Inventory"')) {
        // Hay 8 físicas y 4 pertenecen a otro vale: antes frenaba (sólo 4 libres para 5). Desde D16 se resta y ese vale, al cobrarse,
        // también restará aunque ya no alcance: nada frena después del dinero.
        return [{ id: 'inventory-shared', currentStock: new Prisma.Decimal('8.000') }]
      }
      return []
    })

    await expect(finalize()).resolves.toBeDefined()
    // El apartado propio (2) y la línea normal (5) dejan su salida.
    expect(prismaMock.inventoryMovement.create).toHaveBeenCalledTimes(2)
  })

  it('bloquea la unión de reservas y líneas normales en un único orden determinista', async () => {
    const rawReservation = {
      id: 'reservation-z',
      areaTicketLineId: 'line-z',
      inventoryKind: AreaTicketInventoryTarget.RAW_MATERIAL,
      inventoryId: 'raw-z',
      quantityBaseUnits: new Prisma.Decimal('1.000'),
    }
    prismaMock.areaTicketInventoryReservation.findMany.mockImplementation(async ({ where }: any) => {
      if (where.areaTicket?.checkoutSessionId) return [rawReservation]
      return []
    })
    prismaMock.orderItem.findMany.mockResolvedValue([
      {
        id: 'item-a',
        areaTicketLineId: null,
        quantity: 1,
        weightQuantity: null,
        product: {
          id: 'product-a',
          name: 'Producto A',
          trackInventory: true,
          inventoryMethod: 'QUANTITY',
          inventory: { id: 'inventory-a' },
          recipe: null,
        },
        modifiers: [],
      },
    ])
    prismaMock.areaTicketInventoryReservation.aggregate.mockResolvedValue({
      _sum: { quantityBaseUnits: new Prisma.Decimal('0.000') },
    })
    prismaMock.inventoryMovement.create.mockResolvedValue({ id: 'movement-a' })
    prismaMock.rawMaterialMovement.create.mockResolvedValue({ id: 'movement-z' })

    const footprintLocks: string[] = []
    prismaMock.$queryRaw.mockImplementation(async (query: unknown) => {
      const sql = sqlText(query)
      if (sql.includes('SELECT id') && sql.includes('FROM "Inventory"')) {
        footprintLocks.push('QUANTITY_INVENTORY')
        return [{ id: 'inventory-a', currentStock: new Prisma.Decimal('5.000') }]
      }
      if (sql.includes('SELECT id') && sql.includes('FROM "RawMaterial"')) {
        footprintLocks.push('RAW_MATERIAL')
        return [{ id: 'raw-z', currentStock: new Prisma.Decimal('5.000'), unit: 'KILOGRAM' }]
      }
      if (sql.includes('FROM "StockBatch"')) {
        return [
          {
            id: 'batch-z',
            remainingQuantity: new Prisma.Decimal('5.000'),
            costPerUnit: new Prisma.Decimal('1.000'),
          },
        ]
      }
      if (sql.includes('UPDATE "Inventory"')) {
        return [
          {
            id: 'inventory-a',
            currentStock: new Prisma.Decimal('4.000'),
            previousStock: new Prisma.Decimal('5.000'),
          },
        ]
      }
      return []
    })

    await expect(finalize()).resolves.toEqual({ areaTicketOrder: true, sessionId })

    expect(footprintLocks.slice(0, 2)).toEqual(['QUANTITY_INVENTORY', 'RAW_MATERIAL'])
  })

  it('consume el remanente cuando una reserva legacy cubre sólo parte de la demanda de la línea', async () => {
    const partialReservation = {
      id: 'reservation-partial',
      areaTicketLineId: 'line-partial',
      inventoryKind: AreaTicketInventoryTarget.QUANTITY_INVENTORY,
      inventoryId: 'inventory-partial',
      quantityBaseUnits: new Prisma.Decimal('2.000'),
    }
    prismaMock.areaTicketInventoryReservation.findMany.mockImplementation(async ({ where }: any) => {
      if (where.areaTicket?.checkoutSessionId) return [partialReservation]
      return [partialReservation]
    })
    prismaMock.areaTicketInventoryReservation.aggregate.mockResolvedValue({ _sum: { quantityBaseUnits: null } })
    prismaMock.inventoryMovement.create
      .mockResolvedValueOnce({ id: 'movement-reservation' })
      .mockResolvedValueOnce({ id: 'movement-remainder' })
    prismaMock.orderItem.findMany.mockResolvedValue([
      {
        id: 'item-partial',
        areaTicketLineId: 'line-partial',
        quantity: 3,
        weightQuantity: null,
        product: {
          id: 'product-partial',
          name: 'Producto con reserva parcial',
          trackInventory: true,
          inventoryMethod: 'QUANTITY',
          inventory: { id: 'inventory-partial' },
          recipe: null,
        },
        modifiers: [],
      },
    ])
    let inventoryUpdates = 0
    prismaMock.$queryRaw.mockImplementation(async (query: unknown) => {
      const sql = sqlText(query)
      if (sql.includes('UPDATE "Inventory"')) {
        inventoryUpdates += 1
        return inventoryUpdates === 1
          ? [
              {
                id: 'inventory-partial',
                currentStock: new Prisma.Decimal('8.000'),
                previousStock: new Prisma.Decimal('10.000'),
              },
            ]
          : [
              {
                id: 'inventory-partial',
                currentStock: new Prisma.Decimal('7.000'),
                previousStock: new Prisma.Decimal('8.000'),
              },
            ]
      }
      if (sql.includes('FROM "Inventory"')) {
        return [{ id: 'inventory-partial', currentStock: new Prisma.Decimal('8.000') }]
      }
      return []
    })

    await expect(finalize()).resolves.toEqual({ areaTicketOrder: true, sessionId })

    expect(prismaMock.inventoryMovement.create).toHaveBeenCalledTimes(2)
    expect(prismaMock.inventoryMovement.create).toHaveBeenLastCalledWith({
      data: expect.objectContaining({
        inventoryId: 'inventory-partial',
        quantity: new Prisma.Decimal('-1.000'),
        reference: orderId,
      }),
    })
  })

  // D14 (founder, 2-dic: «Sí, que reste»): la liquidación es de una venta YA cobrada. Antes, un extra de insumo sin existencia
  // tumbaba la transacción (409) con la tarjeta cobrada; ahora se resta igual y el insumo queda en negativo, como en la venta
  // ordinaria. Lo de por piezas no cambia aquí (la prueba de arriba sigue rechazando una línea NONE sin stock).
  it('D14: un extra de insumo sin existencia ni lotes ya no tumba la venta cobrada: el producto baja y el insumo queda en negativo', async () => {
    prismaMock.orderItem.findMany.mockResolvedValue([
      {
        id: 'item-with-modifier',
        areaTicketLineId: null,
        quantity: 1,
        weightQuantity: null,
        product: {
          id: 'product-base',
          name: 'Producto base',
          trackInventory: true,
          inventoryMethod: 'QUANTITY',
          inventory: { id: 'inventory-base' },
          recipe: null,
        },
        modifiers: [
          {
            quantity: 1,
            modifier: {
              id: 'modifier-cheese',
              groupId: 'group-cheese',
              rawMaterialId: 'raw-cheese',
              quantityPerUnit: new Prisma.Decimal('0.200'),
              unit: 'KILOGRAM',
              inventoryMode: 'ADDITION',
              rawMaterial: { id: 'raw-cheese', name: 'Queso', unit: 'KILOGRAM' },
            },
          },
        ],
      },
    ])
    prismaMock.inventoryMovement.create.mockResolvedValue({ id: 'mov-base' })
    prismaMock.rawMaterialMovement.create.mockImplementation(async ({ data }: any) => ({ id: 'mov-queso', ...data }))
    prismaMock.rawMaterial.update.mockResolvedValue({})
    prismaMock.$queryRaw.mockImplementation(async (query: unknown) => {
      const sql = sqlText(query)
      if (sql.includes('UPDATE "Inventory"')) {
        return [{ id: 'inventory-base', currentStock: new Prisma.Decimal('9.000'), previousStock: new Prisma.Decimal('10.000') }]
      }
      if (sql.includes('FROM "Inventory"')) {
        return [{ id: 'inventory-base', currentStock: new Prisma.Decimal('10.000') }]
      }
      if (sql.includes('FROM "RawMaterial"')) {
        return [{ id: 'raw-cheese', currentStock: new Prisma.Decimal('0.100'), unit: 'KILOGRAM', costPerUnit: new Prisma.Decimal('50') }]
      }
      return [] // sin lotes activos
    })

    await expect(finalize()).resolves.toEqual({ areaTicketOrder: true, sessionId })

    expect(prismaMock.inventoryMovement.create).toHaveBeenCalledTimes(1)
    const queso = (prismaMock.rawMaterialMovement.create as jest.Mock).mock.calls.map(([{ data }]: any) => data)
    expect(queso).toHaveLength(1)
    expect(queso[0]).toMatchObject({ rawMaterialId: 'raw-cheese', batchId: null, type: 'USAGE', reference: orderId })
    expect(new Prisma.Decimal(queso[0].quantity).toNumber()).toBe(-0.2)
    expect(new Prisma.Decimal(queso[0].newStock).toNumber()).toBe(-0.1)
    expect(new Prisma.Decimal(queso[0].costImpact).toNumber()).toBe(-10) // 0.2 kg × $50
    expect(prismaMock.rawMaterial.update).toHaveBeenCalledWith({
      where: { id: 'raw-cheese' },
      data: { currentStock: new Prisma.Decimal('-0.1') },
    })
  })

  it('Codex D14 r3 #2: un extra de 0.4 g sobre un insumo en kg resta 0.001 kg al liquidar, no 0.000', async () => {
    prismaMock.orderItem.findMany.mockResolvedValue([
      {
        id: 'item-con-sal',
        areaTicketLineId: null,
        quantity: 1,
        weightQuantity: null,
        product: { id: 'product-sin-inv', name: 'Taco', trackInventory: false, inventoryMethod: null, inventory: null, recipe: null },
        modifiers: [
          {
            quantity: 1,
            modifier: {
              id: 'modifier-sal',
              groupId: 'group-extras',
              rawMaterialId: 'raw-sal',
              quantityPerUnit: new Prisma.Decimal('0.4'),
              unit: 'GRAM',
              inventoryMode: 'ADDITION',
              rawMaterial: { id: 'raw-sal', name: 'Sal', unit: 'KILOGRAM' },
            },
          },
        ],
      },
    ])
    prismaMock.rawMaterialMovement.create.mockImplementation(async ({ data }: any) => ({ id: 'mov-sal', ...data }))
    prismaMock.rawMaterial.update.mockResolvedValue({})
    prismaMock.$queryRaw.mockImplementation(async (query: unknown) => {
      const sql = sqlText(query)
      if (sql.includes('FROM "RawMaterial"')) {
        return [{ id: 'raw-sal', currentStock: new Prisma.Decimal('0'), unit: 'KILOGRAM', costPerUnit: new Prisma.Decimal('20') }]
      }
      return [] // sin lotes activos
    })

    await expect(finalize()).resolves.toEqual({ areaTicketOrder: true, sessionId })

    const sal = (prismaMock.rawMaterialMovement.create as jest.Mock).mock.calls.map(([{ data }]: any) => data)
    expect(sal).toHaveLength(1)
    expect(new Prisma.Decimal(sal[0].quantity).toNumber()).toBe(-0.001)
  })

  it('D14: el apartado de insumo de un vale cuyos lotes ya no alcanzan se consume igual al liquidar (parte por lote, resto sin lote)', async () => {
    const rawReservation = {
      id: 'reservation-queso',
      areaTicketLineId: 'line-queso',
      inventoryKind: AreaTicketInventoryTarget.RAW_MATERIAL,
      inventoryId: 'raw-queso',
      quantityBaseUnits: new Prisma.Decimal('0.300'),
    }
    prismaMock.areaTicketInventoryReservation.findMany.mockImplementation(async ({ where }: any) => {
      if (where.areaTicket?.checkoutSessionId) return [rawReservation]
      return []
    })
    prismaMock.areaTicketInventoryReservation.update.mockResolvedValue({})
    prismaMock.orderItem.findMany.mockResolvedValue([])
    prismaMock.stockBatch.update.mockResolvedValue({})
    prismaMock.rawMaterial.update.mockResolvedValue({})
    let n = 0
    prismaMock.rawMaterialMovement.create.mockImplementation(async ({ data }: any) => ({ id: `mov-${++n}`, ...data }))
    prismaMock.$queryRaw.mockImplementation(async (query: unknown) => {
      const sql = sqlText(query)
      if (sql.includes('FROM "RawMaterial"')) {
        return [{ id: 'raw-queso', currentStock: new Prisma.Decimal('0.100'), unit: 'KILOGRAM', costPerUnit: new Prisma.Decimal('50') }]
      }
      if (sql.includes('FROM "StockBatch"')) {
        return [{ id: 'lote-queso', remainingQuantity: new Prisma.Decimal('0.100'), costPerUnit: new Prisma.Decimal('40') }]
      }
      return []
    })

    await expect(finalize()).resolves.toEqual({ areaTicketOrder: true, sessionId })

    const movs = (prismaMock.rawMaterialMovement.create as jest.Mock).mock.calls.map(([{ data }]: any) => data)
    expect(movs.map(m => [m.batchId, new Prisma.Decimal(m.quantity).toNumber(), new Prisma.Decimal(m.newStock).toNumber()])).toEqual([
      ['lote-queso', -0.1, 0],
      [null, -0.2, -0.2],
    ])
    expect(prismaMock.rawMaterial.update).toHaveBeenCalledWith({
      where: { id: 'raw-queso' },
      data: { currentStock: new Prisma.Decimal('-0.2') },
    })
    expect(prismaMock.areaTicketInventoryReservation.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'reservation-queso' },
        data: expect.objectContaining({ status: 'CONSUMED', inventoryMovementId: 'mov-1' }),
      }),
    )
  })

  it('no vuelve a consumir inventario cuando el mismo pago ya finalizó la sesión', async () => {
    prismaMock.areaTicketCheckoutSession.findFirst.mockResolvedValue({
      id: sessionId,
      orderId,
      status: AreaTicketCheckoutStatus.PAID,
    })
    prismaMock.areaTicketPaymentAttempt.findFirst.mockResolvedValue({
      id: attemptId,
      status: AreaTicketPaymentAttemptStatus.SUCCEEDED,
      paymentId: 'payment-paid',
    })

    await expect(finalize()).resolves.toEqual({ areaTicketOrder: true, sessionId })

    expect(prismaMock.orderItem.findMany).not.toHaveBeenCalled()
    expect(prismaMock.areaTicketInventoryReservation.findMany).not.toHaveBeenCalled()
    expect(prismaMock.inventoryMovement.create).not.toHaveBeenCalled()
    expect(prismaMock.rawMaterialMovement.create).not.toHaveBeenCalled()
  })

  it('reconcilia los totales de la orden con el Payment ya capturado antes de consumir inventario', async () => {
    prismaMock.order.findFirst.mockResolvedValue({
      paymentStatus: 'PENDING',
      status: 'PENDING',
      subtotal: new Prisma.Decimal('100.00'),
      discountAmount: new Prisma.Decimal('10.00'),
      serviceChargeAmount: new Prisma.Decimal('5.00'),
      servedById: null,
      createdById: null,
    })
    prismaMock.payment.findMany.mockResolvedValue([{ amount: new Prisma.Decimal('95.00'), tipAmount: new Prisma.Decimal('0.00') }])
    prismaMock.orderItem.findMany.mockResolvedValue([])

    const result = await finalizeAreaTicketPaymentInTransaction(prismaMock, {
      venueId,
      orderId,
      paymentId: 'payment-paid',
      fullyPaid: false,
      staffId: 'staff-paid',
      locked: { sessionId, attemptId },
      reconcileCapturedPayment: true,
    } as any)

    expect(prismaMock.order.update).toHaveBeenCalledWith({
      where: { id: orderId },
      data: expect.objectContaining({
        paymentStatus: 'PAID',
        status: 'COMPLETED',
        paidAmount: new Prisma.Decimal('95.00'),
        remainingBalance: new Prisma.Decimal('0.00'),
        tipAmount: new Prisma.Decimal('0.00'),
        total: new Prisma.Decimal('95.00'),
        loyaltyEligibleAt: expect.any(Date),
        loyaltyStaffId: 'staff-paid',
      }),
    })
    // R10-3: este cobro es el primer saldado ⇒ quien llama corre sus efectos una vez.
    expect(result).toEqual({ areaTicketOrder: true, sessionId, fullyPaid: true, primerSaldado: true })
  })
})

/**
 * 🔴 R8-1 (Codex recheck-12 P2): conciliar el cobro capturado de una sesión de vales (dinero que ENTRA) nunca reabre una venta
 * cerrada. La sesión sólo admite OPEN/PARTIALLY_PAID, pero la venta pudo saldarse por otro camino y luego corregirse su cobro.
 */
describe('🔴 R8-1: el cobro capturado de una sesión de vales sobre una venta PAID', () => {
  beforeEach(() => primePaidCheckout())

  const conciliar = (pagos: string[]) => {
    // La venta la cerró OTRO canal: su vale de inventario SALE existe (R10-3: sin él la habría cerrado el barrido).
    prismaMock.inventoryPosting.findUnique.mockResolvedValue({ id: 'posting-del-otro-canal' })
    prismaMock.order.findFirst.mockResolvedValue({
      paymentStatus: 'PAID',
      status: 'COMPLETED',
      subtotal: new Prisma.Decimal('100.00'),
      discountAmount: new Prisma.Decimal('0.00'),
      serviceChargeAmount: new Prisma.Decimal('0.00'),
      servedById: 'staff-paid',
      createdById: 'staff-paid',
    })
    prismaMock.payment.findMany.mockResolvedValue(
      pagos.map(p => ({ amount: new Prisma.Decimal(p), tipAmount: new Prisma.Decimal('0.00') })),
    )
    prismaMock.orderItem.findMany.mockResolvedValue([])
    return finalizeAreaTicketPaymentInTransaction(prismaMock, {
      venueId,
      orderId,
      paymentId: 'payment-paid',
      fullyPaid: false,
      staffId: 'staff-paid',
      locked: { sessionId, attemptId },
      reconcileCapturedPayment: true,
    } as any)
  }
  const escrito = () => (prismaMock.order.update as jest.Mock).mock.calls.at(-1)?.[0]?.data

  it('🔴 $80 + $10 ($90 < $100) ⇒ sigue PAID con saldo 0 (antes: PARTIAL con $10 por cobrar)', async () => {
    await conciliar(['80.00', '10.00'])
    const data = escrito()
    expect([data.paymentStatus, Number(data.remainingBalance), Number(data.paidAmount)]).toEqual(['PAID', 0, 90])
    expect([data.status, data.completedAt, data.loyaltyEligibleAt]).toEqual([undefined, undefined, undefined])
  })

  it('🔴 $80 + $20 que vuelve a cubrir ⇒ sin cierre con fecha nueva ni lealtad otra vez', async () => {
    await conciliar(['80.00', '20.00'])
    const data = escrito()
    expect([data.paymentStatus, Number(data.remainingBalance)]).toEqual(['PAID', 0])
    expect([data.status, data.completedAt, data.loyaltyEligibleAt, data.loyaltyStaffId]).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
    ])
  })
})

/**
 * 🔴 R9-1 (Codex recheck-13 #3): la venta ya estaba CERRADA (PAID, leída bajo el `FOR UPDATE` de la orden) antes de que entrara el
 * cobro de la sesión de vales. La cadena: la sesión cobra un abono (PARTIALLY_PAID) → otro canal salda la venta (el pago manual, que
 * no conoce la sesión, ya descontó TODO el inventario con su vale) → el panel corrige ese cobro → llega un cobro tardío por la sesión.
 * R8-1 dejó la venta PAID con saldo 0, pero la sesión quedaba PARTIALLY_PAID (Android e iOS la restauran como carrito cobrable) y, si
 * los importes cubrían, se volvía a consumir el inventario. Ahora la sesión cierra como pagada y no se repite ningún efecto de saldar.
 * «No se repite» exige que el primer cierre lo haya hecho: el barrido de pagadas-abiertas cierra SIN vale ni descuento, y ahí el
 * consumo de la sesión es el primero.
 */
describe('🔴 R9-1: la sesión de vales de una venta que YA estaba cerrada', () => {
  const RESERVA = {
    id: 'reservation-r9',
    areaTicketLineId: 'line-r9',
    inventoryKind: AreaTicketInventoryTarget.QUANTITY_INVENTORY,
    inventoryId: 'inventory-r9',
    quantityBaseUnits: new Prisma.Decimal('1.000'),
  }

  beforeEach(() => {
    primePaidCheckout()
    // Un vale para llevar y otro que se guarda, una reserva ACTIVE y un producto suelto: todo lo que la finalización consumiría.
    prismaMock.areaTicket.findMany.mockResolvedValue([
      { id: 'ticket-ya', fulfillmentModeSnapshot: 'IMMEDIATE' },
      { id: 'ticket-guardado', fulfillmentModeSnapshot: 'HOLD_UNTIL_PAID' },
    ])
    prismaMock.areaTicketInventoryReservation.findMany.mockResolvedValue([RESERVA])
    prismaMock.orderItem.findMany.mockResolvedValue([
      {
        id: 'item-suelto',
        areaTicketLineId: null,
        quantity: 1,
        weightQuantity: null,
        product: {
          id: 'product-suelto',
          name: 'Producto suelto',
          trackInventory: true,
          inventoryMethod: 'QUANTITY',
          inventory: { id: 'inventory-suelto' },
          recipe: null,
        },
        modifiers: [],
      },
    ])
    prismaMock.inventoryMovement.create.mockResolvedValue({ id: 'movement-r9' })
    prismaMock.$queryRaw.mockImplementation(async (query: unknown) => {
      const sql = sqlText(query)
      if (sql.includes('UPDATE "Inventory"')) {
        return [{ id: 'inventory-r9', currentStock: new Prisma.Decimal('9.000'), previousStock: new Prisma.Decimal('10.000') }]
      }
      if (sql.includes('FROM "Inventory"')) return [{ id: 'inventory-suelto', currentStock: new Prisma.Decimal('10.000') }]
      return []
    })
  })

  /**
   * `valeDeInventario`: el primer cierre dejó su vale SALE (el pago manual, el panel, cripto o la terminal: descontaron TODOS los
   * renglones). Sin él, la cerró el barrido de pagadas-abiertas, que no descuenta nada.
   */
  const conciliar = (paymentStatus: 'PAID' | 'PARTIAL' | 'PENDING', pagos: string[], valeDeInventario = true) => {
    prismaMock.inventoryPosting.findUnique.mockResolvedValue(valeDeInventario ? { id: 'posting-del-primer-cierre' } : null)
    prismaMock.order.findFirst.mockResolvedValue({
      paymentStatus,
      status: paymentStatus === 'PAID' ? 'COMPLETED' : 'PENDING',
      subtotal: new Prisma.Decimal('100.00'),
      discountAmount: new Prisma.Decimal('0.00'),
      serviceChargeAmount: new Prisma.Decimal('0.00'),
      servedById: 'staff-paid',
      createdById: 'staff-paid',
      areaTicketCode: 'VALE-R9',
    })
    prismaMock.payment.findMany.mockResolvedValue(
      pagos.map(p => ({ amount: new Prisma.Decimal(p), tipAmount: new Prisma.Decimal('0.00') })),
    )
    return finalizeAreaTicketPaymentInTransaction(prismaMock, {
      venueId,
      orderId,
      paymentId: 'payment-tardio',
      fullyPaid: false,
      staffId: 'staff-paid',
      locked: { sessionId, attemptId },
      reconcileCapturedPayment: true,
    } as any)
  }
  const estadoDeLaSesion = () =>
    (prismaMock.areaTicketCheckoutSession.update as jest.Mock).mock.calls.map(([a]: any[]) => a?.data?.status).filter(Boolean)
  const consumioInventario = () =>
    (prismaMock.$queryRaw as jest.Mock).mock.calls.some(([q]: any[]) => sqlText(q).includes('UPDATE "Inventory"')) ||
    (prismaMock.inventoryMovement.create as jest.Mock).mock.calls.length > 0 ||
    (prismaMock.rawMaterialMovement.create as jest.Mock).mock.calls.length > 0 ||
    (prismaMock.areaTicketInventoryReservation.update as jest.Mock).mock.calls.length > 0
  const ultimaOrden = () => (prismaMock.order.update as jest.Mock).mock.calls.at(-1)?.[0]?.data

  it.each([
    ['$80 + $10 ($90 < $100)', ['80.00', '10.00'], 90],
    ['$80 + $20 que vuelve a cubrir', ['80.00', '20.00'], 100],
  ])(
    '🔴 PAID con %s ⇒ la sesión cierra PAID (antes: PARTIALLY_PAID o un segundo consumo), sin inventario y con el dinero registrado',
    async (_caso, pagos, pagado) => {
      const resultado = await conciliar('PAID', pagos as string[])

      expect(estadoDeLaSesion()).toEqual([AreaTicketCheckoutStatus.PAID])
      expect(prismaMock.areaTicketCheckoutSession.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ activePaymentAttemptId: null }) }),
      )
      expect(prismaMock.areaTicketPaymentAttempt.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ status: 'SUCCEEDED', paymentId: 'payment-tardio' }) }),
      )
      // Ningún efecto de saldar otra vez: ni reservas, ni productos sueltos (el primer cierre ya descontó).
      expect(consumioInventario()).toBe(false)
      expect(prismaMock.orderItem.findMany).not.toHaveBeenCalled()
      // El dinero, como hoy (R8-1): todo lo cobrado, saldo 0 y la venta sigue PAID sin otro cierre.
      expect([ultimaOrden().paymentStatus, Number(ultimaOrden().remainingBalance), Number(ultimaOrden().paidAmount)]).toEqual([
        'PAID',
        0,
        pagado,
      ])
      expect([ultimaOrden().status, ultimaOrden().completedAt, ultimaOrden().loyaltyEligibleAt]).toEqual([undefined, undefined, undefined])
      // La TPV recibe «PAID» y quien la llama sabe que la venta ya estaba cerrada (no repite cupones, referido, lealtad ni comanda).
      expect(resultado).toEqual({ areaTicketOrder: true, sessionId, fullyPaid: true, ventaYaCerrada: true, primerSaldado: false })
    },
  )

  it('🔴 PAID: los vales de la sesión quedan como los de una venta pagada (sólo los CLAIMED) y se suelta el reclamo de la terminal', async () => {
    await conciliar('PAID', ['80.00', '10.00'])

    const vales = (prismaMock.areaTicket.updateMany as jest.Mock).mock.calls.map(([a]: any[]) => [
      a.where.id.in,
      a.where.status,
      a.data.status,
    ])
    expect(vales).toEqual([
      [['ticket-ya'], 'CLAIMED', 'DELIVERED'],
      [['ticket-guardado'], 'CLAIMED', 'PAID'],
    ])
    expect([ultimaOrden().claimedByTerminalId, ultimaOrden().claimedAt]).toEqual([null, null])
  })

  it('🔴 PAID que cerró el barrido (SIN vale de inventario) ⇒ la sesión cierra PAID y SÍ consume, una vez: es el primer descuento, no una repetición', async () => {
    const resultado = await conciliar('PAID', ['100.00'], false)

    expect(estadoDeLaSesion()).toEqual([AreaTicketCheckoutStatus.PAID])
    expect(prismaMock.inventoryPosting.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { venueId_sourceKind_sourceId_effectKind: { venueId, sourceKind: 'ORDER', sourceId: orderId, effectKind: 'SALE' } },
      }),
    )
    expect(prismaMock.areaTicketInventoryReservation.update).toHaveBeenCalledTimes(1)
    expect(prismaMock.areaTicketInventoryReservation.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: RESERVA.id }, data: expect.objectContaining({ status: 'CONSUMED' }) }),
    )
    expect(prismaMock.orderItem.findMany).toHaveBeenCalled()
    // La venta no se vuelve a cerrar (ni estado ni fecha nuevos); R10-3: el barrido no le dio lealtad ⇒ este cobro la deja durable
    // y es su primer saldado (quien llama corre sus efectos UNA vez).
    expect([ultimaOrden().paymentStatus, ultimaOrden().status, ultimaOrden().completedAt]).toEqual(['PAID', undefined, undefined])
    expect([ultimaOrden().loyaltyEligibleAt, ultimaOrden().loyaltyStaffId]).toEqual([expect.any(Date), 'staff-paid'])
    expect(resultado).toEqual({ areaTicketOrder: true, sessionId, fullyPaid: true, ventaYaCerrada: true, primerSaldado: true })
  })

  it('regresión: una venta PARTIAL que no se cubre ⇒ la sesión queda PARTIALLY_PAID y sin consumir (como hoy)', async () => {
    const resultado = await conciliar('PARTIAL', ['50.00', '10.00'])

    expect(estadoDeLaSesion()).toEqual([AreaTicketCheckoutStatus.PARTIALLY_PAID])
    expect(consumioInventario()).toBe(false)
    expect([ultimaOrden().paymentStatus, Number(ultimaOrden().remainingBalance)]).toEqual(['PARTIAL', 40])
    expect(resultado).toEqual({ areaTicketOrder: true, sessionId, fullyPaid: false, primerSaldado: false })
  })

  it.each(['PENDING', 'PARTIAL'] as const)(
    'regresión: una venta %s que el cobro de la sesión salda ⇒ consume reservas y sueltos UNA vez y cierra PAID (como hoy)',
    async previo => {
      const resultado = await conciliar(previo, ['50.00', '50.00'])

      expect(estadoDeLaSesion()).toEqual([AreaTicketCheckoutStatus.PAID])
      expect(prismaMock.areaTicketInventoryReservation.update).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: RESERVA.id }, data: expect.objectContaining({ status: 'CONSUMED' }) }),
      )
      expect(prismaMock.orderItem.findMany).toHaveBeenCalled()
      expect([ultimaOrden().paymentStatus, ultimaOrden().status]).toEqual(['PAID', 'COMPLETED'])
      expect(resultado).toEqual({ areaTicketOrder: true, sessionId, fullyPaid: true, primerSaldado: true })
    },
  )
})

/**
 * 🔴 Ronda 10 (Codex recheck-14): la venta de vales $100 (un vale de $60 con su reserva + un producto suelto de $40).
 *   · R10-1: la sesión que consume deja su vale SALE `SKIPPED / AREA_TICKET_TRANSACTIONAL` en la MISMA transacción; con él, «existe un
 *     vale SALE» es la señal fiel de «alguien ya tiene la obligación de inventario» y un reenvío no vuelve a consumir.
 *   · R10-2: si el vale SALE es de otro canal (ya descontó TODO), las reservas ACTIVE de la sesión se sueltan sin mover stock.
 *   · R10-3: la venta que cerró el barrido (sin vale ni efectos) recupera con ESTE cobro su lealtad durable y su marca de cocina.
 *   · R10-4: la salida temprana (este mismo cobro ya se finalizó) dice lo PERSISTIDO y no corre efectos.
 */
describe('🔴 R10: constancia del consumo, reservas de otro canal, recuperación tras el barrido y salida temprana', () => {
  const RESERVA = {
    id: 'reservation-r10',
    areaTicketLineId: 'line-r10',
    inventoryKind: AreaTicketInventoryTarget.QUANTITY_INVENTORY,
    inventoryId: 'inventory-r10',
    quantityBaseUnits: new Prisma.Decimal('1.000'),
  }

  beforeEach(() => {
    primePaidCheckout()
    prismaMock.areaTicket.findMany.mockResolvedValue([{ id: 'ticket-r10', fulfillmentModeSnapshot: 'HOLD_UNTIL_PAID' }])
    prismaMock.areaTicketInventoryReservation.findMany.mockResolvedValue([RESERVA])
    prismaMock.areaTicketInventoryReservation.updateMany.mockResolvedValue({ count: 1 } as any)
    prismaMock.orderItem.findMany.mockResolvedValue([
      {
        id: 'item-suelto',
        areaTicketLineId: null,
        quantity: 1,
        weightQuantity: null,
        product: {
          id: 'product-suelto',
          name: 'Producto suelto',
          trackInventory: true,
          inventoryMethod: 'QUANTITY',
          inventory: { id: 'inventory-suelto' },
          recipe: null,
        },
        modifiers: [],
      },
    ])
    prismaMock.inventoryMovement.create.mockResolvedValue({ id: 'movement-r10' })
    prismaMock.inventoryPosting.create.mockResolvedValue({ id: 'posting-de-la-sesion', status: 'SKIPPED' } as any)
    prismaMock.$queryRaw.mockImplementation(async (query: unknown) => {
      const sql = sqlText(query)
      if (sql.includes('UPDATE "Inventory"')) {
        return [{ id: 'inventory-r10', currentStock: new Prisma.Decimal('9.000'), previousStock: new Prisma.Decimal('10.000') }]
      }
      if (sql.includes('FROM "Inventory"')) return [{ id: 'inventory-suelto', currentStock: new Prisma.Decimal('10.000') }]
      return []
    })
  })

  /** `vale`: el vale SALE de la venta (de otro canal o de la propia sesión), o `null` si no hay (la cerró el barrido). */
  const conciliar = (
    paymentStatus: 'PAID' | 'PARTIAL' | 'PENDING',
    pagos: string[],
    opciones: {
      vale?: { id: string; status?: string; skipReason?: string } | null
      orden?: Record<string, unknown>
      cocina?: boolean
    } = {},
  ) => {
    prismaMock.inventoryPosting.findUnique.mockResolvedValue((opciones.vale ?? null) as any)
    prismaMock.order.findFirst.mockResolvedValue({
      paymentStatus,
      status: paymentStatus === 'PAID' ? 'COMPLETED' : 'PENDING',
      subtotal: new Prisma.Decimal('100.00'),
      discountAmount: new Prisma.Decimal('0.00'),
      serviceChargeAmount: new Prisma.Decimal('0.00'),
      servedById: 'staff-paid',
      createdById: 'staff-paid',
      areaTicketCode: 'VALE-R10',
      loyaltyEligibleAt: null,
      kitchenPendingAt: null,
      ...opciones.orden,
    })
    prismaMock.payment.findMany.mockResolvedValue(
      pagos.map(p => ({ amount: new Prisma.Decimal(p), tipAmount: new Prisma.Decimal('0.00') })),
    )
    return finalizeAreaTicketPaymentInTransaction(prismaMock, {
      venueId,
      orderId,
      paymentId: 'payment-r10',
      fullyPaid: false,
      staffId: 'staff-del-cobro',
      marcarCocina: opciones.cocina ?? false,
      locked: { sessionId, attemptId },
      reconcileCapturedPayment: true,
    } as any)
  }
  const ultimaOrden = () => (prismaMock.order.update as jest.Mock).mock.calls.at(-1)?.[0]?.data
  const valesCreados = () => (prismaMock.inventoryPosting.create as jest.Mock).mock.calls.map(([a]: any[]) => a.data)
  const consumio = () =>
    (prismaMock.$queryRaw as jest.Mock).mock.calls.some(([q]: any[]) => sqlText(q).includes('UPDATE "Inventory"')) ||
    (prismaMock.inventoryMovement.create as jest.Mock).mock.calls.length > 0 ||
    (prismaMock.areaTicketInventoryReservation.update as jest.Mock).mock.calls.length > 0
  const reservasSoltadas = () =>
    (prismaMock.areaTicketInventoryReservation.updateMany as jest.Mock).mock.calls.filter(([a]: any[]) => a?.data?.status === 'RELEASED')

  describe('R10-1: la constancia durable del consumo de la sesión', () => {
    it('🔴 la venta que el cobro de la sesión salda ⇒ consume UNA vez y deja su vale SALE SKIPPED AREA_TICKET_TRANSACTIONAL en la misma tx', async () => {
      await conciliar('PARTIAL', ['50.00', '50.00'])

      expect(consumio()).toBe(true)
      expect(valesCreados()).toEqual([
        expect.objectContaining({
          venueId,
          sourceKind: 'ORDER',
          sourceId: orderId,
          effectKind: 'SALE',
          orderId,
          status: 'SKIPPED',
          skipReason: 'AREA_TICKET_TRANSACTIONAL',
        }),
      ])
      // Sin renglones: nadie aplica ni revierte este vale (los movimientos ya los escribió la sesión).
      expect(valesCreados()[0].lines).toBeUndefined()
    })

    it('🔴 el efectivo del POS (sin conciliar) también deja el vale SKIPPED al consumir', async () => {
      prismaMock.inventoryPosting.findUnique.mockResolvedValue(null as any)

      await finalize()

      expect(consumio()).toBe(true)
      expect(valesCreados()).toEqual([expect.objectContaining({ status: 'SKIPPED', skipReason: 'AREA_TICKET_TRANSACTIONAL' })])
    })

    it('🔴 la cadena de Codex: la sesión ya consumió (su vale SKIPPED) y un catch tardío la degradó ⇒ el reenvío NO vuelve a consumir (10 → 9, no → 8)', async () => {
      const resultado = await conciliar('PAID', ['100.00'], {
        vale: { id: 'posting-de-la-sesion', status: 'SKIPPED', skipReason: 'AREA_TICKET_TRANSACTIONAL' },
      })

      expect(consumio()).toBe(false)
      expect(valesCreados()).toEqual([])
      expect(prismaMock.areaTicketCheckoutSession.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ status: AreaTicketCheckoutStatus.PAID }) }),
      )
      // No es el primer saldado: los efectos ya corrieron con quien finalizó primero.
      expect(resultado).toEqual({ areaTicketOrder: true, sessionId, fullyPaid: true, ventaYaCerrada: true, primerSaldado: false })
    })

    it('regresión: un abono parcial (no salda) no consume ni deja vale', async () => {
      await conciliar('PENDING', ['50.00'])

      expect(consumio()).toBe(false)
      expect(valesCreados()).toEqual([])
    })
  })

  describe('R10-2: las reservas de una venta que cerró otro canal', () => {
    it('🔴 venta PAID con el vale SALE de otro canal ⇒ sus reservas ACTIVE pasan a RELEASED SIN mover stock', async () => {
      await conciliar('PAID', ['80.00', '20.00'], { vale: { id: 'posting-del-pago-manual', status: 'APPLIED' } })

      expect(reservasSoltadas()).toEqual([
        [
          {
            where: { venueId, areaTicket: { checkoutSessionId: sessionId }, status: 'ACTIVE' },
            data: { status: 'RELEASED', releasedAt: expect.any(Date) },
          },
        ],
      ])
      expect(consumio()).toBe(false)
      expect(valesCreados()).toEqual([])
    })

    it('regresión: cuando la sesión consume (primer descuento) las reservas se CONSUMEN, no se sueltan', async () => {
      await conciliar('PENDING', ['100.00'])

      expect(reservasSoltadas()).toEqual([])
      expect(prismaMock.areaTicketInventoryReservation.update).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: RESERVA.id }, data: expect.objectContaining({ status: 'CONSUMED' }) }),
      )
    })
  })

  describe('R10-3: la venta que cerró el barrido recupera su lealtad con ESTE cobro', () => {
    it('🔴 PAID sin vale (barrido) ⇒ consume, lealtad durable con el empleado del cobro, marca de cocina y primer saldado', async () => {
      const resultado = await conciliar('PAID', ['100.00'], { cocina: true })

      expect(consumio()).toBe(true)
      expect(ultimaOrden()).toMatchObject({
        paymentStatus: 'PAID',
        loyaltyEligibleAt: expect.any(Date),
        loyaltyStaffId: 'staff-del-cobro',
        kitchenPendingAt: expect.any(Date),
      })
      // No se vuelve a cerrar: ni estado ni fecha de cierre nuevos.
      expect([ultimaOrden().status, ultimaOrden().completedAt]).toEqual([undefined, undefined])
      expect(resultado).toEqual({ areaTicketOrder: true, sessionId, fullyPaid: true, ventaYaCerrada: true, primerSaldado: true })
    })

    it('🔴 no pisa la lealtad ni la marca que la venta ya tenga (una liga tardía con permiso ya abrió la suya, con SU actor)', async () => {
      const antes = new Date('2026-10-16T10:00:00Z')
      await conciliar('PAID', ['100.00'], { cocina: true, orden: { loyaltyEligibleAt: antes, kitchenPendingAt: antes } })

      expect([ultimaOrden().loyaltyEligibleAt, ultimaOrden().loyaltyStaffId, ultimaOrden().kitchenPendingAt]).toEqual([
        undefined,
        undefined,
        undefined,
      ])
    })

    it('regresión: la venta que cerró OTRO canal (con su vale) no es primer saldado: ni lealtad ni marca otra vez', async () => {
      const resultado = await conciliar('PAID', ['80.00', '20.00'], { cocina: true, vale: { id: 'posting-del-pago-manual' } })

      expect([ultimaOrden().loyaltyEligibleAt, ultimaOrden().loyaltyStaffId, ultimaOrden().kitchenPendingAt]).toEqual([
        undefined,
        undefined,
        undefined,
      ])
      expect(resultado.primerSaldado).toBe(false)
    })
  })

  describe('R10-4: la salida temprana (este mismo cobro ya se finalizó) dice lo persistido', () => {
    const yaFinalizado = (estadoDeLaSesion: AreaTicketCheckoutStatus) => {
      prismaMock.areaTicketPaymentAttempt.findFirst.mockResolvedValue({
        id: attemptId,
        status: AreaTicketPaymentAttemptStatus.SUCCEEDED,
        paymentId: 'payment-r10',
      })
      prismaMock.areaTicketCheckoutSession.findFirst.mockResolvedValue({ id: sessionId, orderId, status: estadoDeLaSesion })
    }

    it.each([
      ['$80 + $10 (la aritmética dice «parcial»)', ['80.00', '10.00']],
      ['$80 + $20 (vuelve a cubrir)', ['80.00', '20.00']],
    ])('🔴 venta cerrada, %s ⇒ PAID (la sesión guardada), venta cerrada y SIN efectos', async (_caso, pagos) => {
      yaFinalizado(AreaTicketCheckoutStatus.PAID)

      const resultado = await conciliar('PAID', pagos as string[], { vale: { id: 'posting-del-pago-manual' } })

      expect(resultado).toEqual({ areaTicketOrder: true, sessionId, fullyPaid: true, ventaYaCerrada: true, primerSaldado: false })
      expect(consumio()).toBe(false)
      expect(valesCreados()).toEqual([])
      expect(prismaMock.areaTicketCheckoutSession.update).not.toHaveBeenCalled()
      expect(prismaMock.areaTicketPaymentAttempt.update).not.toHaveBeenCalled()
    })

    it('regresión: el abono parcial ya finalizado ⇒ PARTIALLY_PAID (la sesión guardada) y sin efectos', async () => {
      yaFinalizado(AreaTicketCheckoutStatus.PARTIALLY_PAID)

      const resultado = await conciliar('PARTIAL', ['50.00'])

      expect(resultado).toEqual({ areaTicketOrder: true, sessionId, fullyPaid: false, primerSaldado: false })
    })
  })
})

/**
 * 🔴 Ronda 11 (Codex recheck-15): la venta de vales $100 (un vale de $60 con su reserva + un producto suelto de $40).
 *   · R11-3: una finalización de ANTES de la constancia de R10-1 ya consumió (vales con `paidAt`, sin vale SALE) y el `catch` viejo
 *     degradó la sesión: el reenvío no vuelve a consumir (9 se queda en 9); con evidencia ambigua no consume y la deja en conciliación.
 *   · R11-5: la salida temprana SUCCEEDED es de sólo lectura (ni totales, ni lealtad, ni marca).
 *   · R11-7: con el vale SALE de otro canal todavía PENDIENTE de aplicar, la finalización no suelta las reservas (su aplicador lo hará).
 *   · R11-8: un abono no le quita la sesión a otro intento vivo; el dinero ya capturado nunca recibe 409; el cierre por otro canal.
 */
describe('🔴 R11: consumo viejo, salida de sólo lectura, reservas del vale pendiente y la sesión de otro intento', () => {
  const RESERVA = {
    id: 'reservation-r11',
    areaTicketLineId: 'line-r11',
    inventoryKind: AreaTicketInventoryTarget.QUANTITY_INVENTORY,
    inventoryId: 'inventory-r11',
    quantityBaseUnits: new Prisma.Decimal('1.000'),
  }
  const PAGADO_ANTES = new Date('2026-10-10T18:00:00Z')

  beforeEach(() => {
    primePaidCheckout()
    prismaMock.areaTicket.findMany.mockResolvedValue([{ id: 'ticket-r11', fulfillmentModeSnapshot: 'HOLD_UNTIL_PAID', paidAt: null }])
    prismaMock.areaTicketInventoryReservation.findMany.mockResolvedValue([RESERVA])
    prismaMock.areaTicketInventoryReservation.updateMany.mockResolvedValue({ count: 1 } as any)
    prismaMock.areaTicketInventoryReservation.count.mockResolvedValue(0)
    prismaMock.orderItem.findMany.mockResolvedValue([
      {
        id: 'item-suelto',
        areaTicketLineId: null,
        quantity: 1,
        weightQuantity: null,
        product: {
          id: 'product-suelto',
          name: 'Producto suelto',
          trackInventory: true,
          inventoryMethod: 'QUANTITY',
          inventory: { id: 'inventory-suelto' },
          recipe: null,
        },
        modifiers: [],
      },
    ])
    prismaMock.inventoryMovement.create.mockResolvedValue({ id: 'movement-r11' })
    prismaMock.inventoryPosting.create.mockResolvedValue({ id: 'posting-de-la-sesion', status: 'SKIPPED' } as any)
    prismaMock.$queryRaw.mockImplementation(async (query: unknown) => {
      const sql = sqlText(query)
      if (sql.includes('UPDATE "Inventory"')) {
        return [{ id: 'inventory-r11', currentStock: new Prisma.Decimal('8.000'), previousStock: new Prisma.Decimal('9.000') }]
      }
      if (sql.includes('FROM "Inventory"')) return [{ id: 'inventory-suelto', currentStock: new Prisma.Decimal('9.000') }]
      return []
    })
  })

  const conciliar = (
    paymentStatus: 'PAID' | 'PARTIAL' | 'PENDING',
    pagos: string[],
    opciones: { vale?: { id: string; status?: string } | null; intento?: Record<string, unknown>; sesion?: Record<string, unknown> } = {},
  ) => {
    prismaMock.inventoryPosting.findUnique.mockResolvedValue((opciones.vale ?? null) as any)
    if (opciones.intento) prismaMock.areaTicketPaymentAttempt.findFirst.mockResolvedValue({ id: attemptId, ...opciones.intento })
    if (opciones.sesion) prismaMock.areaTicketCheckoutSession.findFirst.mockResolvedValue({ id: sessionId, orderId, ...opciones.sesion })
    prismaMock.order.findFirst.mockResolvedValue({
      paymentStatus,
      status: paymentStatus === 'PAID' ? 'COMPLETED' : 'PENDING',
      subtotal: new Prisma.Decimal('100.00'),
      discountAmount: new Prisma.Decimal('0.00'),
      serviceChargeAmount: new Prisma.Decimal('0.00'),
      servedById: 'staff-paid',
      createdById: 'staff-paid',
      areaTicketCode: 'VALE-R11',
      loyaltyEligibleAt: null,
      kitchenPendingAt: null,
    })
    prismaMock.payment.findMany.mockResolvedValue(
      pagos.map(p => ({ amount: new Prisma.Decimal(p), tipAmount: new Prisma.Decimal('0.00') })),
    )
    return finalizeAreaTicketPaymentInTransaction(prismaMock, {
      venueId,
      orderId,
      paymentId: 'payment-r11',
      fullyPaid: false,
      staffId: 'staff-del-cobro',
      marcarCocina: true,
      locked: { sessionId, attemptId },
      reconcileCapturedPayment: true,
    } as any)
  }
  const consumio = () =>
    (prismaMock.$queryRaw as jest.Mock).mock.calls.some(([q]: any[]) => sqlText(q).includes('UPDATE "Inventory"')) ||
    (prismaMock.inventoryMovement.create as jest.Mock).mock.calls.length > 0 ||
    (prismaMock.areaTicketInventoryReservation.update as jest.Mock).mock.calls.length > 0
  const valesCreados = () => (prismaMock.inventoryPosting.create as jest.Mock).mock.calls.map(([a]: any[]) => a.data)
  const reservasSoltadas = () =>
    (prismaMock.areaTicketInventoryReservation.updateMany as jest.Mock).mock.calls.filter(([a]: any[]) => a?.data?.status === 'RELEASED')
  const ninguneEscritura = () => ({
    orden: (prismaMock.order.update as jest.Mock).mock.calls.length,
    intento: (prismaMock.areaTicketPaymentAttempt.update as jest.Mock).mock.calls.length,
    sesion: (prismaMock.areaTicketCheckoutSession.update as jest.Mock).mock.calls.length,
    vales: (prismaMock.areaTicket.updateMany as jest.Mock).mock.calls.length,
    inventario: consumio(),
    constancia: valesCreados().length,
  })

  describe('R11-3: la sesión que degradó el catch viejo DESPUÉS de consumir', () => {
    it('🔴 venta PAID sin vale SALE, su vale con `paidAt`, intento UNKNOWN con `completedAt`, sin reservas vivas ⇒ NO vuelve a consumir (9 se queda en 9); cierra la sesión, deja la constancia y no es primer saldado', async () => {
      prismaMock.areaTicket.findMany.mockResolvedValue([
        { id: 'ticket-r11', fulfillmentModeSnapshot: 'HOLD_UNTIL_PAID', paidAt: PAGADO_ANTES },
      ])
      const resultado = await conciliar('PAID', ['100.00'], {
        intento: { status: AreaTicketPaymentAttemptStatus.UNKNOWN, paymentId: 'payment-r11', completedAt: PAGADO_ANTES },
        sesion: { status: AreaTicketCheckoutStatus.RECONCILIATION_REQUIRED, activePaymentAttemptId: attemptId },
      })

      expect(consumio()).toBe(false)
      expect(prismaMock.orderItem.findMany).not.toHaveBeenCalled()
      expect(valesCreados()).toEqual([expect.objectContaining({ status: 'SKIPPED', skipReason: 'AREA_TICKET_TRANSACTIONAL' })])
      expect(prismaMock.areaTicketCheckoutSession.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ status: AreaTicketCheckoutStatus.PAID, activePaymentAttemptId: null }) }),
      )
      expect(prismaMock.areaTicketPaymentAttempt.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ status: 'SUCCEEDED', paymentId: 'payment-r11' }) }),
      )
      // Ni lealtad ni marca de cocina nuevas: los efectos ya corrieron con quien la finalizó.
      const orden = (prismaMock.order.update as jest.Mock).mock.calls.at(-1)?.[0]?.data
      expect([orden.loyaltyEligibleAt, orden.kitchenPendingAt]).toEqual([undefined, undefined])
      expect(resultado).toEqual({ areaTicketOrder: true, sessionId, fullyPaid: true, ventaYaCerrada: true, primerSaldado: false })
    })

    it.each([
      [
        'unos vales con `paidAt` y otros no',
        [
          { id: 'ticket-a', fulfillmentModeSnapshot: 'IMMEDIATE', paidAt: PAGADO_ANTES },
          { id: 'ticket-b', fulfillmentModeSnapshot: 'HOLD_UNTIL_PAID', paidAt: null },
        ],
        0,
      ],
      [
        'todos con `paidAt` pero una reserva sigue ACTIVE',
        [{ id: 'ticket-a', fulfillmentModeSnapshot: 'IMMEDIATE', paidAt: PAGADO_ANTES }],
        1,
      ],
    ])('🔴 evidencia ambigua (%s) ⇒ NO consume, no escribe nada y lanza para que se quede en conciliación', async (_caso, vales, vivas) => {
      prismaMock.areaTicket.findMany.mockResolvedValue(vales as any)
      prismaMock.areaTicketInventoryReservation.count.mockResolvedValue(vivas as number)

      await expect(
        conciliar('PAID', ['100.00'], { intento: { status: AreaTicketPaymentAttemptStatus.UNKNOWN, paymentId: 'payment-r11' } }),
      ).rejects.toMatchObject({ code: 'AREA_TICKET_PRIOR_CONSUMPTION_UNCERTAIN' })
      expect(ninguneEscritura()).toEqual({ orden: 0, intento: 0, sesion: 0, vales: 0, inventario: false, constancia: 0 })
    })

    it('regresión: `completedAt` SOLO no prueba consumo (un abono también lo tiene): la venta que cerró el barrido se consume UNA vez', async () => {
      const resultado = await conciliar('PAID', ['100.00'], {
        intento: { status: AreaTicketPaymentAttemptStatus.UNKNOWN, paymentId: 'payment-r11', completedAt: PAGADO_ANTES },
      })

      expect(consumio()).toBe(true)
      expect(resultado.primerSaldado).toBe(true)
    })
  })

  describe('R11-5: la salida temprana SUCCEEDED es de sólo lectura', () => {
    it.each([
      ['$80 + $20 sobre una venta que cerró el barrido (sin vale ni lealtad)', 'PAID', ['80.00', '20.00'], AreaTicketCheckoutStatus.PAID],
      ['$80 + $10 (la aritmética dice «parcial»)', 'PAID', ['80.00', '10.00'], AreaTicketCheckoutStatus.PAID],
      ['un abono ya finalizado', 'PARTIAL', ['50.00'], AreaTicketCheckoutStatus.PARTIALLY_PAID],
    ] as const)('🔴 %s ⇒ ni totales, ni lealtad, ni marca de cocina, ni sesión ni intento', async (_caso, estado, pagos, sesion) => {
      const resultado = await conciliar(estado, [...pagos], {
        intento: { status: AreaTicketPaymentAttemptStatus.SUCCEEDED, paymentId: 'payment-r11' },
        sesion: { status: sesion },
      })

      expect(ninguneEscritura()).toEqual({ orden: 0, intento: 0, sesion: 0, vales: 0, inventario: false, constancia: 0 })
      expect(resultado).toMatchObject({ fullyPaid: sesion === AreaTicketCheckoutStatus.PAID, primerSaldado: false })
    })
  })

  describe('R12-2 (revierte R11-7; Codex recheck-16 #2/#3): las reservas de una venta que otro canal cerró', () => {
    it.each(['PENDING', 'APPLYING', 'PARTIAL_FAILED', 'APPLIED'])(
      '🔴 vale SALE del otro canal %s ⇒ la finalización tardía suelta las reservas ACTIVE, sin mover stock (la obligación vive en el vale)',
      async status => {
        await conciliar('PAID', ['80.00', '20.00'], { vale: { id: 'posting-del-pago-manual', status } })

        expect(reservasSoltadas()).toHaveLength(1)
        expect(consumio()).toBe(false)
      },
    )
  })

  describe('R12-4: al cerrar PAID, el intento UNKNOWN hermano cuyo cobro ya contó queda SUCCEEDED', () => {
    it('🔴 la finalización que cierra la sesión PAID resuelve los intentos UNKNOWN con su cobro COMPLETED de ESTA venta', async () => {
      await conciliar('PAID', ['80.00', '20.00'], { vale: { id: 'posting-del-pago-manual', status: 'APPLIED' } })

      expect(prismaMock.areaTicketPaymentAttempt.updateMany).toHaveBeenCalledWith({
        where: { checkoutSessionId: sessionId, orderId, status: 'UNKNOWN', payment: { is: { status: 'COMPLETED', orderId } } },
        data: { status: 'SUCCEEDED', completedAt: expect.any(Date), lastCheckedAt: expect.any(Date) },
      })
    })

    it('regresión: un abono que no cierra la sesión no toca a los hermanos', async () => {
      await conciliar('PENDING', ['30.00'], {
        sesion: { status: AreaTicketCheckoutStatus.PAYMENT_PENDING, activePaymentAttemptId: attemptId },
      })

      expect(prismaMock.areaTicketPaymentAttempt.updateMany).not.toHaveBeenCalled()
    })
  })

  describe('R11-8: un abono no le quita la sesión a otro intento', () => {
    it.each([AreaTicketCheckoutStatus.RECONCILIATION_REQUIRED, AreaTicketCheckoutStatus.PAYMENT_PENDING])(
      '🔴 sesión %s de OTRO intento ⇒ este abono queda SUCCEEDED y la sesión no se toca',
      async estado => {
        const resultado = await conciliar('PENDING', ['30.00'], { sesion: { status: estado, activePaymentAttemptId: 'otro-intento' } })

        expect(prismaMock.areaTicketPaymentAttempt.update).toHaveBeenCalledWith(
          expect.objectContaining({ data: expect.objectContaining({ status: 'SUCCEEDED' }) }),
        )
        expect(prismaMock.areaTicketCheckoutSession.update).not.toHaveBeenCalled()
        expect(resultado).toEqual({ areaTicketOrder: true, sessionId, fullyPaid: false, primerSaldado: false })
      },
    )

    it('regresión: el abono del intento que tiene la sesión ⇒ PARTIALLY_PAID, como siempre', async () => {
      await conciliar('PENDING', ['30.00'], {
        sesion: { status: AreaTicketCheckoutStatus.PAYMENT_PENDING, activePaymentAttemptId: attemptId },
      })

      expect(prismaMock.areaTicketCheckoutSession.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ status: AreaTicketCheckoutStatus.PARTIALLY_PAID }) }),
      )
    })
  })
})

/**
 * 🔴 R11-8 (decisión A del controlador para R10-5): el dinero YA capturado nunca recibe 409 de la sesión; sólo el cobro NUEVO se
 * rechaza. Y cuando otro canal cierra la venta, su sesión cierra con ella (salvo la de un intento vivo o en conciliación).
 */
describe('🔴 R11-8: la sesión de vales ante el dinero capturado y ante el cierre por otro canal', () => {
  const sesionBloqueada = (status: AreaTicketCheckoutStatus, activePaymentAttemptId: string | null = null) => ({
    id: sessionId,
    orderId,
    status,
    activePaymentAttemptId,
    tickets: [
      { id: 'ticket-ya', fulfillmentModeSnapshot: 'IMMEDIATE' },
      { id: 'ticket-guardado', fulfillmentModeSnapshot: 'HOLD_UNTIL_PAID' },
    ],
    paymentAttempts: [{ sequence: 2 }],
  })
  const preparar = (status: AreaTicketCheckoutStatus, activo: string | null = null) => {
    prismaMock.areaTicketCheckoutSession.findFirst.mockResolvedValue(sesionBloqueada(status, activo) as any)
    prismaMock.areaTicketPaymentAttempt.findUnique.mockResolvedValue(null)
    prismaMock.areaTicketPaymentAttempt.create.mockResolvedValue({ id: 'intento-nuevo' } as any)
    prismaMock.$queryRaw.mockResolvedValue([])
  }
  const registrar = (dineroCapturado?: boolean) =>
    lockAreaTicketCheckoutForPayment(prismaMock, {
      venueId,
      orderId,
      idempotencyKey: 'llave-nueva-de-la-terminal',
      amount: new Prisma.Decimal('50.00'),
      method: 'CARD' as any,
      ...(dineroCapturado === undefined ? {} : { dineroCapturado }),
    })

  it.each([
    ['PAID (otro canal la cerró)', AreaTicketCheckoutStatus.PAID, null],
    ['RECONCILIATION_REQUIRED (otro intento en conciliación)', AreaTicketCheckoutStatus.RECONCILIATION_REQUIRED, 'intento-viejo'],
    ['PAYMENT_PENDING con otro intento vivo', AreaTicketCheckoutStatus.PAYMENT_PENDING, 'intento-vivo'],
  ] as const)(
    '🔴 dinero capturado sobre una sesión %s ⇒ se crea SU intento y la sesión no se toca (antes: 409, el dinero se perdía)',
    async (_caso, status, activo) => {
      preparar(status, activo)

      await expect(registrar(true)).resolves.toEqual({ sessionId, attemptId: 'intento-nuevo' })
      expect(prismaMock.areaTicketPaymentAttempt.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ sequence: 3, status: 'PENDING', idempotencyKey: 'llave-nueva-de-la-terminal' }),
        }),
      )
      expect(prismaMock.areaTicketCheckoutSession.update).not.toHaveBeenCalled()
    },
  )

  it.each([AreaTicketCheckoutStatus.PAID, AreaTicketCheckoutStatus.RECONCILIATION_REQUIRED])(
    'regresión: un cobro NUEVO (sin decir que ya se capturó) sobre una sesión %s ⇒ 409 antes de tomar el dinero, sin escribir',
    async status => {
      preparar(status, status === AreaTicketCheckoutStatus.RECONCILIATION_REQUIRED ? 'intento-viejo' : null)

      await expect(registrar()).rejects.toMatchObject({ statusCode: 409, code: 'CHECKOUT_PAYMENT_NOT_ALLOWED' })
      expect(prismaMock.areaTicketPaymentAttempt.create).not.toHaveBeenCalled()
    },
  )

  it('🔴 la MISMA llave sobre una sesión en conciliación con dinero capturado ⇒ devuelve su intento (no 409)', async () => {
    preparar(AreaTicketCheckoutStatus.RECONCILIATION_REQUIRED, 'intento-viejo')
    prismaMock.areaTicketPaymentAttempt.findUnique.mockResolvedValue({ id: 'intento-preparado', status: 'PREPARED' } as any)

    await expect(registrar(true)).resolves.toEqual({ sessionId, attemptId: 'intento-preparado' })
    expect(prismaMock.areaTicketPaymentAttempt.create).not.toHaveBeenCalled()
  })

  it('regresión: sesión materializada ⇒ como siempre, PAYMENT_PENDING con el intento nuevo', async () => {
    preparar(AreaTicketCheckoutStatus.MATERIALIZED)

    await registrar(true)

    expect(prismaMock.areaTicketCheckoutSession.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: 'PAYMENT_PENDING', activePaymentAttemptId: 'intento-nuevo' }) }),
    )
  })

  describe('el cierre por otro canal (`cerrarSesionDeValesAlCerrarLaVenta`)', () => {
    it.each([AreaTicketCheckoutStatus.PARTIALLY_PAID, AreaTicketCheckoutStatus.MATERIALIZED])(
      '🔴 sesión %s ⇒ PAID, sus vales CLAIMED pagados (DELIVERED / PAID con paidAt) y se suelta el reclamo de la terminal',
      async status => {
        const cerro = await cerrarSesionDeValesAlCerrarLaVenta(prismaMock, sesionBloqueada(status) as any, { venueId, orderId })

        expect(cerro).toBe(true)
        expect(
          (prismaMock.areaTicket.updateMany as jest.Mock).mock.calls.map(([a]: any[]) => [a.where.id.in, a.where.status, a.data.status]),
        ).toEqual([
          [['ticket-ya'], 'CLAIMED', 'DELIVERED'],
          [['ticket-guardado'], 'CLAIMED', 'PAID'],
        ])
        expect(prismaMock.areaTicketCheckoutSession.update).toHaveBeenCalledWith(
          expect.objectContaining({ data: expect.objectContaining({ status: 'PAID', activePaymentAttemptId: null }) }),
        )
        expect(prismaMock.order.updateMany).toHaveBeenCalledWith({
          where: { id: orderId, venueId, areaTicketCode: { not: null } },
          data: { claimedByTerminalId: null, claimedAt: null },
        })
        // Ni inventario ni reservas: el vale SALE del cierre ya tomó la obligación y soltó las reservas al crearse (R10-2/R12-2).
        expect(prismaMock.areaTicketInventoryReservation.updateMany).not.toHaveBeenCalled()
        // R12-4: el intento UNKNOWN hermano cuyo cobro ya contó deja de pedir conciliación.
        expect(prismaMock.areaTicketPaymentAttempt.updateMany).toHaveBeenCalledWith({
          where: { checkoutSessionId: sessionId, orderId, status: 'UNKNOWN', payment: { is: { status: 'COMPLETED', orderId } } },
          data: { status: 'SUCCEEDED', completedAt: expect.any(Date), lastCheckedAt: expect.any(Date) },
        })
      },
    )

    it.each([
      ['en conciliación (su intento la recupera con su evidencia)', AreaTicketCheckoutStatus.RECONCILIATION_REQUIRED, 'intento-viejo'],
      ['con un intento vivo (llegará por la rama de la venta cerrada)', AreaTicketCheckoutStatus.PAYMENT_PENDING, 'intento-vivo'],
      ['ya PAID', AreaTicketCheckoutStatus.PAID, null],
    ] as const)('🔴 sesión %s ⇒ no se toca nada', async (_caso, status, activo) => {
      const cerro = await cerrarSesionDeValesAlCerrarLaVenta(prismaMock, sesionBloqueada(status, activo) as any, { venueId, orderId })

      expect(cerro).toBe(false)
      expect(prismaMock.areaTicket.updateMany).not.toHaveBeenCalled()
      expect(prismaMock.areaTicketCheckoutSession.update).not.toHaveBeenCalled()
      expect(prismaMock.order.updateMany).not.toHaveBeenCalled()
    })
  })
})

/**
 * 🔴 Ronda 12 (Codex recheck-16 #1 y #4): el dinero ya capturado sobre una sesión CANCELADA o EXPIRADA sigue la regla de nivel venta (como
 * una venta sin vales: se registra y la cuenta cancelada se reabre), sin apropiarse de los vales que la cancelación liberó; y la
 * recuperación de las reservas que dejó un cierre por otro canal ANTES de R10-2.
 */
describe('🔴 R12: dinero capturado sobre una sesión cancelada y reservas viejas de otro canal', () => {
  const sesion = (status: AreaTicketCheckoutStatus, activePaymentAttemptId: string | null = null) => ({
    id: sessionId,
    orderId,
    status,
    activePaymentAttemptId,
    tickets: [{ id: 'ticket-r12', fulfillmentModeSnapshot: 'HOLD_UNTIL_PAID' }],
    paymentAttempts: [{ sequence: 1 }],
  })
  const registrar = (dineroCapturado?: boolean) =>
    lockAreaTicketCheckoutForPayment(prismaMock, {
      venueId,
      orderId,
      idempotencyKey: 'llave-r12',
      amount: new Prisma.Decimal('100.00'),
      method: 'CASH' as any,
      ...(dineroCapturado === undefined ? {} : { dineroCapturado }),
    })
  beforeEach(() => {
    prismaMock.$queryRaw.mockResolvedValue([])
    prismaMock.areaTicketPaymentAttempt.findUnique.mockResolvedValue(null)
    prismaMock.areaTicketPaymentAttempt.create.mockResolvedValue({ id: 'intento-nuevo' } as any)
  })

  describe('R12-1: la sesión cancelada no es razón de 409 para el dinero ya capturado', () => {
    it.each([AreaTicketCheckoutStatus.CANCELLED, AreaTicketCheckoutStatus.EXPIRED])(
      '🔴 dinero capturado sobre una sesión %s ⇒ `null` (se registra como venta sin vales); ni intento, ni sesión, ni vales, y queda la alerta',
      async status => {
        prismaMock.areaTicketCheckoutSession.findFirst.mockResolvedValue(sesion(status) as any)

        await expect(registrar(true)).resolves.toBeNull()

        expect(prismaMock.areaTicketPaymentAttempt.findUnique).not.toHaveBeenCalled()
        expect(prismaMock.areaTicketPaymentAttempt.create).not.toHaveBeenCalled()
        expect(prismaMock.areaTicketCheckoutSession.update).not.toHaveBeenCalled()
        expect(prismaMock.areaTicket.updateMany).not.toHaveBeenCalled()
        expect(logger.error).toHaveBeenCalledWith(
          expect.stringContaining('🚨'),
          expect.objectContaining({ checkoutSessionId: sessionId, orderId, estadoDeLaSesion: status }),
        )
      },
    )

    it.each([AreaTicketCheckoutStatus.CANCELLED, AreaTicketCheckoutStatus.EXPIRED])(
      'regresión: un cobro NUEVO sobre una sesión %s ⇒ 409 antes de tomar el dinero',
      async status => {
        prismaMock.areaTicketCheckoutSession.findFirst.mockResolvedValue(sesion(status) as any)

        await expect(registrar()).rejects.toMatchObject({ statusCode: 409, code: 'CHECKOUT_PAYMENT_NOT_ALLOWED' })
        expect(prismaMock.areaTicketPaymentAttempt.create).not.toHaveBeenCalled()
      },
    )
  })

  describe('R12-3: la recuperación de una venta que otro canal cerró antes de R10-2 (`cerrarSesionDeVentaCerradaPorOtroCanal`)', () => {
    const preparar = (o: { sesion?: AreaTicketCheckoutStatus; activo?: string | null; venta?: string; vale?: boolean } = {}) => {
      prismaMock.areaTicketCheckoutSession.findFirst.mockResolvedValue(
        sesion(o.sesion ?? AreaTicketCheckoutStatus.PARTIALLY_PAID, o.activo ?? null) as any,
      )
      prismaMock.order.findFirst.mockResolvedValue({ paymentStatus: o.venta ?? 'PAID', status: 'COMPLETED' } as any)
      prismaMock.inventoryPosting.findUnique.mockResolvedValue((o.vale === false ? null : { id: 'vale-del-pago-manual' }) as any)
      prismaMock.areaTicketInventoryReservation.updateMany.mockResolvedValue({ count: 1 } as any)
    }

    it('🔴 venta PAID con el vale SALE del otro canal y su sesión PARTIALLY_PAID ⇒ la sesión cierra PAID y sus reservas ACTIVE se sueltan, sin stock, pagos ni efectos', async () => {
      preparar()

      await expect(cerrarSesionDeVentaCerradaPorOtroCanal(venueId, orderId)).resolves.toBe(true)

      // La jerarquía (sesión → vales → venta) es lo primero que se bloquea.
      expect(sqlText((prismaMock.$queryRaw as jest.Mock).mock.calls[0][0])).toContain('"AreaTicketCheckoutSession"')
      expect(prismaMock.areaTicketCheckoutSession.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ status: 'PAID', activePaymentAttemptId: null }) }),
      )
      expect(prismaMock.areaTicketInventoryReservation.updateMany).toHaveBeenCalledWith({
        where: { venueId, areaTicket: { checkoutSessionId: sessionId }, status: 'ACTIVE' },
        data: { status: 'RELEASED', releasedAt: expect.any(Date) },
      })
      expect(prismaMock.payment.create).not.toHaveBeenCalled()
      expect(prismaMock.inventoryMovement.create).not.toHaveBeenCalled()
      expect(prismaMock.inventoryPosting.create).not.toHaveBeenCalled()
      expect(prismaMock.order.update).not.toHaveBeenCalled()
    })

    /**
     * 🔴 R13-4 (re-revisión r12): una venta de vales ya REFUNDED, o una sesión PAYMENT_PENDING sin intento, conservaban la reserva
     * fantasma. El helper de R11-8 ya cierra la PAYMENT_PENDING sin intento; la venta devuelta sigue siendo una venta cerrada con su vale
     * SALE. Mismo cierre: sin pagos, sin lealtad, sin comanda, sin mover stock.
     */
    it.each([
      ['la venta ya está REFUNDED (sesión PARTIALLY_PAID)', { venta: 'REFUNDED' }],
      ['la sesión está PAYMENT_PENDING sin intento (venta PAID)', { sesion: AreaTicketCheckoutStatus.PAYMENT_PENDING }],
      ['venta REFUNDED y sesión PAYMENT_PENDING sin intento', { venta: 'REFUNDED', sesion: AreaTicketCheckoutStatus.PAYMENT_PENDING }],
    ] as const)('🔴 R13-4: %s ⇒ la sesión cierra y sus reservas ACTIVE se sueltan, sin stock, pagos ni efectos', async (_caso, o) => {
      preparar(o as any)

      await expect(cerrarSesionDeVentaCerradaPorOtroCanal(venueId, orderId)).resolves.toBe(true)
      expect(prismaMock.areaTicketCheckoutSession.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ status: 'PAID', activePaymentAttemptId: null }) }),
      )
      expect(prismaMock.areaTicketInventoryReservation.updateMany).toHaveBeenCalledWith({
        where: { venueId, areaTicket: { checkoutSessionId: sessionId }, status: 'ACTIVE' },
        data: { status: 'RELEASED', releasedAt: expect.any(Date) },
      })
      expect(prismaMock.payment.create).not.toHaveBeenCalled()
      expect(prismaMock.inventoryMovement.create).not.toHaveBeenCalled()
      expect(prismaMock.inventoryPosting.create).not.toHaveBeenCalled()
      expect(prismaMock.order.update).not.toHaveBeenCalled()
    })

    it.each([
      ['sin vale SALE (la cerró el barrido de estado: la retoma su propio camino)', { vale: false }],
      ['la venta no está cobrada', { venta: 'PARTIAL' }],
      ['la sesión está PAYMENT_PENDING CON su intento vivo', { sesion: AreaTicketCheckoutStatus.PAYMENT_PENDING, activo: 'intento-vivo' }],
      ['la sesión está en conciliación', { sesion: AreaTicketCheckoutStatus.RECONCILIATION_REQUIRED, activo: 'intento-viejo' }],
      ['la sesión ya está PAID', { sesion: AreaTicketCheckoutStatus.PAID }],
      ['la sesión está cancelada', { sesion: AreaTicketCheckoutStatus.CANCELLED }],
    ] as const)('regresión: %s ⇒ no toca nada', async (_caso, o) => {
      preparar(o as any)

      await expect(cerrarSesionDeVentaCerradaPorOtroCanal(venueId, orderId)).resolves.toBe(false)
      expect(prismaMock.areaTicketCheckoutSession.update).not.toHaveBeenCalled()
      expect(prismaMock.areaTicketInventoryReservation.updateMany).not.toHaveBeenCalled()
    })
  })
})

describe('🍟 Extra ligado a un platillo del menú en los vales por área (encargo 27771e)', () => {
  const platilloPorPiezas = (id: string, inventoryId: string, over: Record<string, unknown> = {}) => ({
    id,
    name: `Platillo ${id}`,
    venueId,
    trackInventory: true,
    inventoryMethod: 'QUANTITY',
    soldByWeight: false,
    inventory: { id: inventoryId },
    recipe: null,
    ...over,
  })
  const renglon = (areaTicketLineId: string | null, linkedProduct: unknown, quantity = 2) => ({
    id: 'item-burger',
    areaTicketLineId,
    quantity,
    weightQuantity: null,
    product: { id: 'p-burger', name: 'Hamburguesa', trackInventory: false, inventoryMethod: null, inventory: null, recipe: null },
    modifiers: [
      {
        quantity: 1,
        modifier: {
          id: 'mod-papas',
          groupId: 'g1',
          rawMaterialId: null,
          quantityPerUnit: null,
          unit: null,
          inventoryMode: 'ADDITION',
          rawMaterial: null,
          linkedProduct,
        },
      },
    ],
  })
  const foto = (linkedProductId: string | null, raw: { id: string; qty: string; unit: string } | null = null) => ({
    modifiersSnapshot: [
      {
        modifierId: 'mod-papas',
        name: 'Papas',
        quantity: 1,
        price: '0.00',
        inventario: {
          rawMaterialId: raw?.id ?? null,
          quantityPerUnit: raw?.qty ?? null,
          unit: raw?.unit ?? null,
          inventoryMode: 'ADDITION',
          linkedProductId,
        },
      },
    ],
  })
  const boundId = (values: unknown[]): string | undefined =>
    values.find((v): v is string => typeof v === 'string' && v.startsWith('inventory-'))

  beforeEach(() => {
    jest.clearAllMocks()
    primePaidCheckout()
    prismaMock.inventoryMovement.create.mockResolvedValue({ id: 'mov' })
    prismaMock.$queryRaw.mockImplementation((async (query: unknown, ...values: unknown[]) => {
      const sql = sqlText(query)
      const id = boundId(values) ?? 'inventory-x'
      if (sql.includes('UPDATE "Inventory"')) {
        return [{ id, currentStock: new Prisma.Decimal('8.000'), previousStock: new Prisma.Decimal('10.000') }]
      }
      if (sql.includes('FROM "Inventory"')) return [{ id, currentStock: new Prisma.Decimal('10.000') }]
      return []
    }) as any)
  })

  it('un renglón sin vale apartado consume el platillo ligado: 2 hamburguesas con «Papas» bajan 2 papas', async () => {
    prismaMock.orderItem.findMany.mockResolvedValue([renglon(null, platilloPorPiezas('p-papas', 'inventory-papas'))])

    await expect(finalize()).resolves.toEqual({ areaTicketOrder: true, sessionId })

    expect(prismaMock.inventoryMovement.create).toHaveBeenCalledTimes(1)
    expect(prismaMock.inventoryMovement.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ inventoryId: 'inventory-papas', quantity: new Prisma.Decimal('-2.000'), reference: orderId }),
    })
  })

  it('🔴 Codex r1 #3: si el vale ya apartó (con el ligado A) y hoy el extra está ligado a B, sólo sale A: nunca dos platillos', async () => {
    const apartadoA = {
      id: 'reservation-a',
      areaTicketLineId: 'line-burger',
      inventoryKind: AreaTicketInventoryTarget.QUANTITY_INVENTORY,
      inventoryId: 'inventory-papas',
      quantityBaseUnits: new Prisma.Decimal('2.000'),
    }
    prismaMock.areaTicketInventoryReservation.findMany.mockResolvedValue([apartadoA])
    // Al emitir estaba ligado a Papas (la foto del vale); hoy el extra está ligado a Aros.
    prismaMock.orderItem.findMany.mockResolvedValue([
      { ...renglon('line-burger', platilloPorPiezas('p-aros', 'inventory-aros')), areaTicketLine: foto('p-papas') },
    ])
    prismaMock.product.findMany.mockResolvedValue([platilloPorPiezas('p-papas', 'inventory-papas')])

    await expect(finalize()).resolves.toEqual({ areaTicketOrder: true, sessionId })

    const inventarios = (prismaMock.inventoryMovement.create as jest.Mock).mock.calls.map(c => c[0].data.inventoryId)
    expect(inventarios).not.toContain('inventory-aros')
  })

  it('un ligado de OTRO negocio, por kilo o sin inventario no mueve nada', async () => {
    for (const ligado of [
      platilloPorPiezas('p-x', 'inventory-x', { venueId: 'otro' }),
      platilloPorPiezas('p-x', 'inventory-x', { soldByWeight: true }),
      platilloPorPiezas('p-x', 'inventory-x', { trackInventory: false }),
    ]) {
      jest.clearAllMocks()
      primePaidCheckout()
      prismaMock.orderItem.findMany.mockResolvedValue([renglon(null, ligado)])
      await finalize()
      expect(prismaMock.inventoryMovement.create).not.toHaveBeenCalled()
    }
  })
})

describe('🍟 Vales por área: la reserva es la foto de los extras al emitir (Codex r2, encargo 27771e)', () => {
  const { buildReservationSpecs } = jest.requireActual('@/services/mobile/areaTicketV7.mobile.service')

  it('Codex r2 #3: con el platillo principal SIN inventario, el extra ligado y el de insumo igual se apartan', async () => {
    prismaMock.product.findMany.mockResolvedValue([
      { id: 'p-burger', name: 'Hamburguesa', trackInventory: false, inventoryMethod: null, inventory: null, recipe: null },
    ])
    prismaMock.modifier.findMany.mockResolvedValue([
      {
        id: 'mod-papas',
        groupId: 'g1',
        inventoryMode: 'ADDITION',
        rawMaterial: null,
        quantityPerUnit: null,
        unit: null,
        linkedProduct: {
          id: 'p-papas',
          name: 'Papas',
          venueId,
          trackInventory: true,
          inventoryMethod: null,
          soldByWeight: false,
          inventory: null,
          // Codex r2 #2: receta vieja (sin método escrito) también cuenta como receta.
          recipe: {
            lines: [
              {
                quantity: new Prisma.Decimal('150'),
                unit: 'GRAM',
                isOptional: false,
                rawMaterial: { id: 'raw-papa', name: 'Papa', unit: 'GRAM' },
              },
            ],
          },
        },
      },
      {
        id: 'mod-queso',
        groupId: 'g1',
        inventoryMode: 'ADDITION',
        rawMaterial: { id: 'raw-queso', name: 'Queso', unit: 'GRAM' },
        quantityPerUnit: new Prisma.Decimal('30'),
        unit: 'GRAM',
        linkedProduct: null,
      },
    ])

    const specs = await buildReservationSpecs(
      venueId,
      [{ clientLineId: 'l1', modifierIds: ['mod-papas', 'mod-queso'] }],
      [{ productId: 'p-burger', quantity: '2', weightKg: null }],
    )

    const porDestino = Object.fromEntries(specs.map((s: any) => [s.inventoryId, s.quantityBaseUnits.toString()]))
    expect(porDestino).toEqual({ 'raw-papa': '300', 'raw-queso': '60' })
  })

  it('Codex r2 #1: apartó «Papas» (platillo) y hoy el extra descuenta el insumo «Aceite» ⇒ al cobrar sólo sale lo apartado', async () => {
    primePaidCheckout()
    prismaMock.inventoryMovement.create.mockResolvedValue({ id: 'mov' })
    prismaMock.rawMaterialMovement.create.mockResolvedValue({ id: 'mov-raw' })
    prismaMock.areaTicketInventoryReservation.findMany.mockResolvedValue([
      {
        id: 'reservation-papas',
        areaTicketLineId: 'line-burger',
        inventoryKind: AreaTicketInventoryTarget.QUANTITY_INVENTORY,
        inventoryId: 'inventory-papas',
        quantityBaseUnits: new Prisma.Decimal('1.000'),
      },
    ])
    prismaMock.orderItem.findMany.mockResolvedValue([
      {
        id: 'item-burger',
        areaTicketLineId: 'line-burger',
        quantity: 1,
        weightQuantity: null,
        product: { id: 'p-burger', name: 'Hamburguesa', trackInventory: false, inventoryMethod: null, inventory: null, recipe: null },
        // La foto del vale: al emitir, el extra estaba ligado al platillo Papas.
        areaTicketLine: {
          modifiersSnapshot: [
            {
              modifierId: 'mod-papas',
              inventario: { rawMaterialId: null, quantityPerUnit: null, unit: null, inventoryMode: 'ADDITION', linkedProductId: 'p-papas' },
            },
          ],
        },
        modifiers: [
          {
            quantity: 1,
            modifier: {
              id: 'mod-papas',
              groupId: 'g1',
              rawMaterialId: 'raw-aceite',
              quantityPerUnit: new Prisma.Decimal('10'),
              unit: 'MILLILITER',
              inventoryMode: 'ADDITION',
              rawMaterial: { id: 'raw-aceite', name: 'Aceite', unit: 'MILLILITER' },
              linkedProduct: null,
            },
          },
        ],
      },
    ])
    const tocados: string[] = []
    prismaMock.$queryRaw.mockImplementation((async (query: unknown, ...values: unknown[]) => {
      const sql = sqlText(query)
      const id = values.find((v): v is string => typeof v === 'string' && (v.startsWith('inventory-') || v.startsWith('raw-')))
      if (id) tocados.push(id)
      if (sql.includes('UPDATE "Inventory"')) {
        return [{ id, currentStock: new Prisma.Decimal('9.000'), previousStock: new Prisma.Decimal('10.000') }]
      }
      if (sql.includes('FROM "Inventory"')) return [{ id, currentStock: new Prisma.Decimal('10.000') }]
      if (sql.includes('FROM "RawMaterial"')) return [{ id, currentStock: new Prisma.Decimal('1000'), unit: 'MILLILITER' }]
      if (sql.includes('FROM "StockBatch"'))
        return [{ id: 'b', remainingQuantity: new Prisma.Decimal('1000'), costPerUnit: new Prisma.Decimal('1') }]
      return []
    }) as any)

    prismaMock.product.findMany.mockResolvedValue([
      {
        id: 'p-papas',
        name: 'Papas',
        venueId,
        trackInventory: true,
        inventoryMethod: 'QUANTITY',
        soldByWeight: false,
        inventory: { id: 'inventory-papas' },
        recipe: null,
      },
    ])

    await finalize()

    expect(tocados).not.toContain('raw-aceite')
    expect(prismaMock.rawMaterialMovement.create).not.toHaveBeenCalled()
  })

  it('Codex r3 #1: apartó «Papas» y el principal; hoy el extra está ligado al MISMO principal ⇒ el principal sale una vez, no dos', async () => {
    primePaidCheckout()
    prismaMock.inventoryMovement.create.mockResolvedValue({ id: 'mov' })
    const apartado = (inventoryId: string) => ({
      id: `reservation-${inventoryId}`,
      areaTicketLineId: 'line-burger',
      inventoryKind: AreaTicketInventoryTarget.QUANTITY_INVENTORY,
      inventoryId,
      quantityBaseUnits: new Prisma.Decimal('1.000'),
    })
    prismaMock.areaTicketInventoryReservation.findMany.mockResolvedValue([apartado('inventory-papas'), apartado('inventory-burger')])
    const burger = {
      id: 'p-burger',
      name: 'Hamburguesa',
      venueId,
      trackInventory: true,
      inventoryMethod: 'QUANTITY',
      soldByWeight: false,
      inventory: { id: 'inventory-burger' },
      recipe: null,
    }
    prismaMock.orderItem.findMany.mockResolvedValue([
      {
        id: 'item-burger',
        areaTicketLineId: 'line-burger',
        areaTicketLine: {
          modifiersSnapshot: [
            {
              modifierId: 'mod-papas',
              inventario: { rawMaterialId: null, quantityPerUnit: null, unit: null, inventoryMode: 'ADDITION', linkedProductId: 'p-papas' },
            },
          ],
        },
        quantity: 1,
        weightQuantity: null,
        product: burger,
        modifiers: [
          {
            quantity: 1,
            modifier: {
              id: 'mod-papas',
              groupId: 'g1',
              rawMaterialId: null,
              quantityPerUnit: null,
              unit: null,
              inventoryMode: 'ADDITION',
              rawMaterial: null,
              linkedProduct: burger,
            },
          },
        ],
      },
    ])
    prismaMock.product.findMany.mockResolvedValue([
      {
        id: 'p-papas',
        name: 'Papas',
        venueId,
        trackInventory: true,
        inventoryMethod: 'QUANTITY',
        soldByWeight: false,
        inventory: { id: 'inventory-papas' },
        recipe: null,
      },
    ])
    const descontado: Record<string, number> = {}
    prismaMock.$queryRaw.mockImplementation((async (query: unknown, ...values: unknown[]) => {
      const sql = sqlText(query)
      const id = values.find((v): v is string => typeof v === 'string' && v.startsWith('inventory-'))
      if (sql.includes('UPDATE "Inventory"') && id) {
        const qty = values.find(v => v instanceof Prisma.Decimal) as Prisma.Decimal | undefined
        descontado[id] = (descontado[id] ?? 0) + Number(qty ?? 0)
        return [{ id, currentStock: new Prisma.Decimal('9.000'), previousStock: new Prisma.Decimal('10.000') }]
      }
      if (sql.includes('FROM "Inventory"')) return [{ id, currentStock: new Prisma.Decimal('10.000') }]
      return []
    }) as any)

    await finalize()

    expect(descontado['inventory-burger'] ?? 0).toBeLessThanOrEqual(1)
  })

  it('regresión: un insumo SIN unidad propia nunca se apartó (no está en la foto) y se sigue consumiendo al cobrar', async () => {
    primePaidCheckout()
    prismaMock.rawMaterialMovement.create.mockResolvedValue({ id: 'mov-raw' })
    prismaMock.inventoryMovement.create.mockResolvedValue({ id: 'mov' })
    prismaMock.areaTicketInventoryReservation.findMany.mockResolvedValue([
      {
        id: 'reservation-base',
        areaTicketLineId: 'line-cafe',
        inventoryKind: AreaTicketInventoryTarget.QUANTITY_INVENTORY,
        inventoryId: 'inventory-cafe',
        quantityBaseUnits: new Prisma.Decimal('1.000'),
      },
    ])
    prismaMock.orderItem.findMany.mockResolvedValue([
      {
        id: 'item-cafe',
        areaTicketLineId: 'line-cafe',
        quantity: 1,
        weightQuantity: null,
        product: {
          id: 'p-cafe',
          name: 'Café',
          trackInventory: true,
          inventoryMethod: 'QUANTITY',
          inventory: { id: 'inventory-cafe' },
          recipe: null,
        },
        modifiers: [
          {
            quantity: 1,
            modifier: {
              id: 'mod-leche',
              groupId: 'g1',
              rawMaterialId: 'raw-leche',
              quantityPerUnit: new Prisma.Decimal('50'),
              unit: null,
              inventoryMode: 'ADDITION',
              rawMaterial: { id: 'raw-leche', name: 'Leche', unit: 'MILLILITER' },
              linkedProduct: null,
            },
          },
        ],
      },
    ])
    const tocados: string[] = []
    prismaMock.$queryRaw.mockImplementation((async (query: unknown, ...values: unknown[]) => {
      const sql = sqlText(query)
      const id = values.find((v): v is string => typeof v === 'string' && (v.startsWith('inventory-') || v.startsWith('raw-')))
      if (id) tocados.push(id)
      if (sql.includes('UPDATE "Inventory"')) {
        return [{ id, currentStock: new Prisma.Decimal('9.000'), previousStock: new Prisma.Decimal('10.000') }]
      }
      if (sql.includes('FROM "Inventory"')) return [{ id, currentStock: new Prisma.Decimal('10.000') }]
      if (sql.includes('FROM "RawMaterial"')) return [{ id, currentStock: new Prisma.Decimal('1000'), unit: 'MILLILITER' }]
      if (sql.includes('FROM "StockBatch"'))
        return [{ id: 'b', remainingQuantity: new Prisma.Decimal('1000'), costPerUnit: new Prisma.Decimal('1') }]
      return []
    }) as any)

    await finalize()

    expect(tocados).toContain('raw-leche')
  })
})

describe('🍟 La foto de inventario de los extras en el vale (encargo 27771e, Codex r3)', () => {
  const { buildReservationSpecs } = jest.requireActual('@/services/mobile/areaTicketV7.mobile.service')

  it('Codex r4 #1: lo que se aparta sale de la FOTO del vale (platillo A), no de una segunda lectura del extra (hoy B)', async () => {
    prismaMock.product.findMany.mockImplementation((async (args: any) => {
      if (args?.where?.id?.in?.includes('p-papas'))
        return [
          {
            id: 'p-papas',
            name: 'Papas',
            venueId,
            trackInventory: true,
            inventoryMethod: 'QUANTITY',
            soldByWeight: false,
            inventory: { id: 'inventory-papas' },
            recipe: null,
          },
        ]
      return [{ id: 'p-burger', name: 'Hamburguesa', trackInventory: false, inventoryMethod: null, inventory: null, recipe: null }]
    }) as any)
    prismaMock.rawMaterial.findMany.mockResolvedValue([])
    prismaMock.modifier.findMany.mockResolvedValue([
      {
        id: 'mod-papas',
        groupId: 'g1',
        inventoryMode: 'ADDITION',
        rawMaterial: null,
        quantityPerUnit: null,
        unit: null,
        linkedProduct: {
          id: 'p-aros',
          name: 'Aros',
          venueId,
          trackInventory: true,
          inventoryMethod: 'QUANTITY',
          soldByWeight: false,
          inventory: { id: 'inventory-aros' },
          recipe: null,
        },
      },
    ])
    const specs = await buildReservationSpecs(
      venueId,
      [{ clientLineId: 'l1', modifierIds: ['mod-papas'] }],
      [
        {
          productId: 'p-burger',
          quantity: '1',
          weightKg: null,
          modifiersSnapshot: [
            {
              modifierId: 'mod-papas',
              inventario: { rawMaterialId: null, quantityPerUnit: null, unit: null, inventoryMode: 'ADDITION', linkedProductId: 'p-papas' },
            },
          ],
        },
      ],
    )
    expect(specs.map((s: any) => s.inventoryId)).toEqual(['inventory-papas'])
  })

  it('Codex r3 #4: con el principal SIN inventario, una SUSTITUCIÓN no se aparta (no sustituye nada), una ADICIÓN sí', async () => {
    prismaMock.product.findMany.mockResolvedValue([
      { id: 'p-burger', name: 'Hamburguesa', trackInventory: false, inventoryMethod: null, inventory: null, recipe: null },
    ])
    const conInsumo = (id: string, mode: string, raw: string) => ({
      id,
      groupId: 'g1',
      inventoryMode: mode,
      rawMaterial: { id: raw, name: raw, unit: 'GRAM' },
      quantityPerUnit: new Prisma.Decimal('30'),
      unit: 'GRAM',
      linkedProduct: null,
    })
    prismaMock.modifier.findMany.mockResolvedValue([
      conInsumo('m-lechuga', 'SUBSTITUTION', 'raw-lechuga'),
      conInsumo('m-queso', 'ADDITION', 'raw-queso'),
    ])
    const specs = await buildReservationSpecs(
      venueId,
      [{ clientLineId: 'l1', modifierIds: ['m-lechuga', 'm-queso'] }],
      [{ productId: 'p-burger', quantity: '1', weightKg: null }],
    )
    expect(specs.map((s: any) => s.inventoryId)).toEqual(['raw-queso'])
  })
})

describe('Vale con dos sustituciones de la receta (encargo a508f4, Codex r2 #1)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    primePaidCheckout()
  })

  it('al cobrar, «2 de Cochinita + 1 de Papa» pide los dos rellenos: sin Papa en existencia, la Papa queda en negativo (D14)', async () => {
    const sustitucion = (id: string, raw: string, nombre: string) => ({
      quantity: 1,
      modifier: {
        id,
        name: nombre,
        groupId: 'g-flautas',
        inventoryMode: 'SUBSTITUTION',
        rawMaterialId: raw,
        rawMaterial: { id: raw, name: nombre, unit: 'GRAM' },
        quantityPerUnit: new Prisma.Decimal('40'),
        unit: 'GRAM',
        linkedProduct: null,
      },
    })
    prismaMock.orderItem.findMany.mockResolvedValue([
      {
        id: 'item-paquete',
        areaTicketLineId: null,
        quantity: 1,
        weightQuantity: null,
        product: {
          id: 'p-paquete',
          name: 'Paquete',
          trackInventory: true,
          inventoryMethod: 'RECIPE',
          inventory: null,
          recipe: {
            lines: [
              {
                isOptional: false,
                isVariable: true,
                linkedModifierGroupId: 'g-flautas',
                quantity: new Prisma.Decimal('100'),
                unit: 'GRAM',
                rawMaterial: { id: 'raw-relleno', name: 'Relleno', unit: 'GRAM' },
              },
            ],
          },
        },
        areaTicketLine: null,
        modifiers: [
          sustitucion('m-cochinita', 'raw-cochinita', 'Cochinita'),
          sustitucion('m-papa', 'raw-papa', 'Papa'),
          sustitucion('m-cochinita', 'raw-cochinita', 'Cochinita'),
        ],
      },
    ] as any)
    prismaMock.$queryRaw.mockImplementation((async (query: any, ...valores: unknown[]) => {
      const texto = sqlText(query)
      if (texto.includes('FROM "RawMaterial"')) {
        const id = valores.find((v): v is string => typeof v === 'string' && v.startsWith('raw-'))
        return [{ id, currentStock: new Prisma.Decimal(id === 'raw-papa' ? '0' : '1000'), unit: 'GRAM' }]
      }
      if (texto.includes('FROM "StockBatch"')) {
        const id = valores.find((v): v is string => typeof v === 'string' && v.startsWith('raw-'))
        return id === 'raw-papa'
          ? []
          : [{ id: `lote-${id}`, remainingQuantity: new Prisma.Decimal('1000'), costPerUnit: new Prisma.Decimal('1') }]
      }
      return []
    }) as any)

    prismaMock.rawMaterial.update.mockResolvedValue({})
    prismaMock.stockBatch.update.mockResolvedValue({})
    prismaMock.rawMaterialMovement.create.mockImplementation(async ({ data }: any) => ({ id: `mov-${data.rawMaterialId}`, ...data }))

    // La Cochinita tiene 1000 g: sólo la Papa (0 g) puede faltar. Sin el arreglo la Papa ni se pedía. Desde D14 (la venta ya se
    // cobró) la Papa no tumba la liquidación: se resta igual, sin lote, y queda en negativo.
    await expect(finalize()).resolves.toEqual({ areaTicketOrder: true, sessionId })
    const movs = (prismaMock.rawMaterialMovement.create as jest.Mock).mock.calls.map(([{ data }]: any) => data)
    expect(movs.map(m => [m.rawMaterialId, m.batchId, new Prisma.Decimal(m.quantity).toNumber()]).sort()).toEqual([
      ['raw-cochinita', 'lote-raw-cochinita', -80],
      ['raw-papa', null, -40],
    ])
  })
})

// 🔴 D16, Codex r1 #1 (hz:ddfcd1d0:D16): el renglón que se apartó al emitir se descuenta COMO SE APARTÓ. Si el dueño cambia el
// producto de piezas a receta (o al revés) con el vale por cobrar, el cobro no le suma la otra forma: antes bajaba la pieza (de 0 a −1,
// por el apartado) Y los ingredientes de la receta nueva.
describe('🔴 D16 · Codex r1 #1: el método de hoy no le suma un segundo descuento a lo apartado', () => {
  const receta = (raw: string, nombre: string) => ({
    portionYield: new Prisma.Decimal('1'),
    lines: [
      {
        isOptional: false,
        isVariable: false,
        linkedModifierGroupId: null,
        quantity: new Prisma.Decimal('50'),
        unit: 'GRAM',
        rawMaterial: { id: raw, name: nombre, unit: 'GRAM' },
      },
    ],
  })
  const apartado = (kind: AreaTicketInventoryTarget, inventoryId: string, qty = '1.000') => ({
    id: `res-${inventoryId}`,
    areaTicketLineId: 'line-concha',
    inventoryKind: kind,
    inventoryId,
    quantityBaseUnits: new Prisma.Decimal(qty),
  })
  let tocados: string[]

  beforeEach(() => {
    jest.clearAllMocks()
    primePaidCheckout()
    tocados = []
    prismaMock.inventoryMovement.create.mockResolvedValue({ id: 'mov' })
    prismaMock.rawMaterial.update.mockResolvedValue({})
    prismaMock.stockBatch.update.mockResolvedValue({})
    prismaMock.rawMaterialMovement.create.mockImplementation(async ({ data }: any) => ({ id: `mov-${data.rawMaterialId}`, ...data }))
    prismaMock.$queryRaw.mockImplementation((async (query: unknown, ...values: unknown[]) => {
      const sql = sqlText(query)
      const id = values.find((v): v is string => typeof v === 'string' && (v.startsWith('inventory-') || v.startsWith('raw-')))
      if (id && (sql.includes('UPDATE "Inventory"') || sql.includes('FROM "StockBatch"'))) tocados.push(id)
      if (sql.includes('UPDATE "Inventory"'))
        return [{ id, currentStock: new Prisma.Decimal('-1.000'), previousStock: new Prisma.Decimal('0.000') }]
      if (sql.includes('FROM "Inventory"')) return [{ id, currentStock: new Prisma.Decimal('0.000') }]
      if (sql.includes('FROM "RawMaterial"')) return [{ id, currentStock: new Prisma.Decimal('1000'), unit: 'GRAM' }]
      if (sql.includes('FROM "StockBatch"'))
        return [{ id: `lote-${id}`, remainingQuantity: new Prisma.Decimal('1000'), costPerUnit: new Prisma.Decimal('1') }]
      return []
    }) as any)
  })

  const renglon = (product: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
    id: 'item-concha',
    areaTicketLineId: 'line-concha',
    quantity: 1,
    weightQuantity: null,
    areaTicketLine: { modifiersSnapshot: null },
    modifiers: [],
    product: { id: 'p-concha', name: 'Concha', trackInventory: true, ...product },
    ...extra,
  })

  it('🔴 apartó 1 pieza y hoy es «Basado en recetas» ⇒ sólo baja la pieza (a −1), no la harina', async () => {
    prismaMock.areaTicketInventoryReservation.findMany.mockResolvedValue([
      apartado(AreaTicketInventoryTarget.QUANTITY_INVENTORY, 'inventory-concha'),
    ])
    prismaMock.orderItem.findMany.mockResolvedValue([
      renglon({ inventoryMethod: 'RECIPE', inventory: { id: 'inventory-concha' }, recipe: receta('raw-harina', 'Harina') }),
    ] as any)

    await expect(finalize()).resolves.toEqual({ areaTicketOrder: true, sessionId })

    expect([...new Set(tocados)]).toEqual(['inventory-concha'])
    expect(prismaMock.rawMaterialMovement.create).not.toHaveBeenCalled()
  })

  it('🔴 apartó la receta (harina) y hoy es «por piezas» ⇒ sólo baja la harina, no una pieza', async () => {
    prismaMock.areaTicketInventoryReservation.findMany.mockResolvedValue([
      apartado(AreaTicketInventoryTarget.RAW_MATERIAL, 'raw-harina', '50.000'),
    ])
    prismaMock.orderItem.findMany.mockResolvedValue([
      renglon({ inventoryMethod: 'QUANTITY', inventory: { id: 'inventory-concha' }, recipe: null }),
    ] as any)

    await expect(finalize()).resolves.toEqual({ areaTicketOrder: true, sessionId })

    expect(tocados).not.toContain('inventory-concha')
    expect(prismaMock.inventoryMovement.create).not.toHaveBeenCalled()
    expect(prismaMock.rawMaterialMovement.create).toHaveBeenCalledTimes(1)
  })

  it('🔴 un extra ligado a «Papas»: apartó 1 pieza de Papas y hoy Papas es receta ⇒ sólo baja la pieza de Papas', async () => {
    prismaMock.areaTicketInventoryReservation.findMany.mockResolvedValue([
      { ...apartado(AreaTicketInventoryTarget.QUANTITY_INVENTORY, 'inventory-papas'), areaTicketLineId: 'line-concha' },
    ])
    prismaMock.orderItem.findMany.mockResolvedValue([
      renglon(
        { trackInventory: false, inventoryMethod: null, inventory: null, recipe: null },
        {
          areaTicketLine: {
            modifiersSnapshot: [
              {
                modifierId: 'mod-papas',
                inventario: {
                  rawMaterialId: null,
                  quantityPerUnit: null,
                  unit: null,
                  inventoryMode: 'ADDITION',
                  linkedProductId: 'p-papas',
                },
              },
            ],
          },
          modifiers: [{ quantity: 1, modifier: { id: 'mod-papas', groupId: 'g1', inventoryMode: 'ADDITION', linkedProduct: null } }],
        },
      ),
    ] as any)
    prismaMock.product.findMany.mockResolvedValue([
      {
        id: 'p-papas',
        name: 'Papas',
        venueId,
        trackInventory: true,
        inventoryMethod: 'RECIPE',
        soldByWeight: false,
        inventory: { id: 'inventory-papas' },
        recipe: receta('raw-papa', 'Papa'),
      },
    ])

    await expect(finalize()).resolves.toEqual({ areaTicketOrder: true, sessionId })

    expect([...new Set(tocados)]).toEqual(['inventory-papas'])
    expect(prismaMock.rawMaterialMovement.create).not.toHaveBeenCalled()
  })

  it('regresión: sin apartado (vale sin «apartar existencia»), hoy receta ⇒ baja la receta de hoy, como siempre', async () => {
    prismaMock.areaTicketInventoryReservation.findMany.mockResolvedValue([])
    prismaMock.orderItem.findMany.mockResolvedValue([
      renglon({ inventoryMethod: 'RECIPE', inventory: { id: 'inventory-concha' }, recipe: receta('raw-harina', 'Harina') }),
    ] as any)

    await expect(finalize()).resolves.toEqual({ areaTicketOrder: true, sessionId })

    expect([...new Set(tocados)]).toEqual(['raw-harina'])
    expect(prismaMock.inventoryMovement.create).not.toHaveBeenCalled()
  })

  it('regresión: apartó la receta con harina y hoy la receta también pide azúcar ⇒ baja la harina apartada y el azúcar aparte', async () => {
    const conAzucar = receta('raw-harina', 'Harina')
    conAzucar.lines.push({ ...conAzucar.lines[0], rawMaterial: { id: 'raw-azucar', name: 'Azúcar', unit: 'GRAM' } })
    prismaMock.areaTicketInventoryReservation.findMany.mockResolvedValue([
      apartado(AreaTicketInventoryTarget.RAW_MATERIAL, 'raw-harina', '50.000'),
    ])
    prismaMock.orderItem.findMany.mockResolvedValue([renglon({ inventoryMethod: 'RECIPE', inventory: null, recipe: conAzucar })] as any)

    await expect(finalize()).resolves.toEqual({ areaTicketOrder: true, sessionId })

    expect([...new Set(tocados)].sort()).toEqual(['raw-azucar', 'raw-harina'])
    expect(prismaMock.inventoryMovement.create).not.toHaveBeenCalled()
  })
})
