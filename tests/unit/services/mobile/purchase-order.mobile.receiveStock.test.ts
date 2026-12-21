/**
 * Regression tests for the mobile receiveStock flow (TPV/POS apps).
 *
 * Bug (auditoría FIFO 2026-06-11): receiveStock incrementaba
 * RawMaterial.currentStock y creaba el movimiento, pero NUNCA creaba el
 * StockBatch (stock invisible para FIFO), no convertía unidades OC→insumo
 * (recibir 5 KG de un insumo en GRAM sumaba 5 en vez de 5000), corría fuera
 * de transacción y aceptaba sobre-recepciones ilimitadas.
 *
 * Estos tests fallan con la implementación rota y pasan con el fix (que
 * delega en applyItemReceiveStatusInTx, la misma lógica del dashboard).
 */

import prisma from '@/utils/prismaClient'
import { receiveStock } from '@/services/mobile/purchase-order.mobile.service'
import { BadRequestError } from '@/errors/AppError'
import { Decimal } from '@prisma/client/runtime/library'
import { PurchaseOrderItemStatus, RawMaterialMovementType } from '@prisma/client'
import { logAction } from '@/services/dashboard/activity-log.service'

jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    purchaseOrder: { findFirst: jest.fn(), findUnique: jest.fn(), update: jest.fn() },
    purchaseOrderItem: { findFirst: jest.fn(), findMany: jest.fn(), update: jest.fn() },
    rawMaterial: { findFirst: jest.fn(), update: jest.fn() },
    stockBatch: { findFirst: jest.fn(), create: jest.fn(), update: jest.fn() },
    rawMaterialMovement: { create: jest.fn() },
    // La respuesta trae lo del correo al proveedor (hz:99a60f18:D1): sin envíos guardados.
    purchaseOrderEmail: { findFirst: jest.fn(async () => null), aggregate: jest.fn(async () => ({ _max: { revision: null } })) },
    $transaction: jest.fn(),
  },
}))

jest.mock('@/services/dashboard/activity-log.service', () => ({
  logAction: jest.fn(),
}))

const mockedPrisma = prisma as unknown as Record<string, Record<string, jest.Mock>> & { $transaction: jest.Mock }

const VENUE_ID = 'venue-1'
const PO_ID = 'po-1'
const ITEM_ID = 'item-1'
const RM_ID = 'rm-1'

/** Item de OC: 5 KILOGRAM ordenados a $5/KG de un insumo almacenado en GRAM con 1000g. */
function makeItem(overrides: Partial<any> = {}) {
  return {
    id: ITEM_ID,
    purchaseOrderId: PO_ID,
    rawMaterialId: RM_ID,
    quantityOrdered: new Decimal(5),
    quantityReceived: new Decimal(0),
    unit: 'KILOGRAM',
    receiveStatus: PurchaseOrderItemStatus.PENDING,
    unitPrice: new Decimal(5),
    total: new Decimal(25),
    notes: null,
    rawMaterial: {
      venueId: VENUE_ID,
      id: RM_ID,
      name: 'Harina',
      sku: 'HAR-01',
      unit: 'GRAM',
      currentStock: new Decimal(1000),
      perishable: false,
      shelfLifeDays: null,
    },
    batches: [],
    purchaseOrder: { id: PO_ID, orderNumber: 'PO-MOB-001' },
    ...overrides,
  }
}

function makePo(items: any[], status = 'CONFIRMED') {
  const now = new Date('2026-06-10T12:00:00.000Z')
  return {
    id: PO_ID,
    venueId: VENUE_ID,
    status,
    orderNumber: 'PO-MOB-001',
    supplier: { id: 'sup-1', name: 'Proveedor' },
    supplierId: 'sup-1',
    items,
    orderDate: now,
    expectedDeliveryDate: null,
    receivedDate: null,
    subtotal: new Decimal(25),
    taxAmount: new Decimal(0),
    total: new Decimal(25),
    notes: null,
    createdBy: 'staff-1',
    createdAt: now,
    updatedAt: now,
  }
}

function wireTransaction(overrides: Record<string, unknown> = {}) {
  mockedPrisma.$transaction.mockImplementation(async (cb: (tx: any) => Promise<any>) => {
    const tx = {
      ...overrides,
      purchaseOrder: overrides.purchaseOrder ?? mockedPrisma.purchaseOrder,
      purchaseOrderItem: mockedPrisma.purchaseOrderItem,
      purchaseOrderEmail: mockedPrisma.purchaseOrderEmail,
      rawMaterial: mockedPrisma.rawMaterial,
      stockBatch: mockedPrisma.stockBatch,
      rawMaterialMovement: mockedPrisma.rawMaterialMovement,
      // D14: la entrada lee el saldo del insumo bajo candado (FOR UPDATE) antes de subirlo.
      $queryRaw: jest.fn().mockResolvedValue([{ currentStock: new Decimal(1000) }]),
    }
    return cb(tx)
  })
}

beforeEach(() => {
  jest.clearAllMocks()
  wireTransaction()
  const item = makeItem()
  mockedPrisma.purchaseOrder.findFirst.mockResolvedValue(makePo([item]))
  mockedPrisma.purchaseOrder.update.mockResolvedValue({})
  mockedPrisma.purchaseOrderItem.findFirst.mockResolvedValue(item)
  mockedPrisma.purchaseOrderItem.update.mockResolvedValue({})
  // Bajo el candado se relee lo recibido de cada renglón (hz:b269897f:D1); sin cruce, es lo mismo que la lectura de antes.
  mockedPrisma.purchaseOrderItem.findMany.mockImplementation(async ({ where }: any) => {
    const po = await mockedPrisma.purchaseOrder.findFirst.mock.results[0].value
    return po.items.filter((i: any) => where.id.in.includes(i.id)).map((i: any) => ({ id: i.id, quantityReceived: i.quantityReceived }))
  })
  mockedPrisma.rawMaterial.findFirst.mockResolvedValue(item.rawMaterial)
  mockedPrisma.rawMaterial.update.mockResolvedValue({})
  mockedPrisma.rawMaterialMovement.create.mockResolvedValue({})
  mockedPrisma.stockBatch.findFirst.mockResolvedValue(null)
  mockedPrisma.stockBatch.create.mockImplementation(async ({ data }: any) => ({ id: 'batch-new', ...data }))
})

describe('receiveStock (mobile) — invariante FIFO y conversión de unidades', () => {
  it('🔴 revisa el estado de la orden con la orden BLOQUEADA: si «No recibido» la canceló en medio, no mete nada (hz:a66e7173:D1)', async () => {
    // Antes de la transacción la orden estaba CONFIRMED; con el candado ya está CANCELLED.
    mockedPrisma.purchaseOrder.findFirst.mockResolvedValueOnce(makePo([makeItem()])).mockResolvedValueOnce({ status: 'CANCELLED' })

    await expect(receiveStock(PO_ID, VENUE_ID, [{ itemId: ITEM_ID, receivedQuantity: 2 }], 'staff-1')).rejects.toBeInstanceOf(
      BadRequestError,
    )
    expect(mockedPrisma.stockBatch.create).not.toHaveBeenCalled()
    expect(mockedPrisma.rawMaterial.update).not.toHaveBeenCalled()
  })

  it('crea un StockBatch por la cantidad recibida (en unidad del insumo, costo normalizado)', async () => {
    await receiveStock(PO_ID, VENUE_ID, [{ itemId: ITEM_ID, receivedQuantity: 5 }], 'staff-1')

    expect(mockedPrisma.stockBatch.create).toHaveBeenCalledTimes(1)
    const batch = mockedPrisma.stockBatch.create.mock.calls[0][0].data
    expect(new Decimal(batch.initialQuantity).toNumber()).toBe(5000) // 5 KG → 5000 g
    expect(new Decimal(batch.remainingQuantity).toNumber()).toBe(5000)
    expect(batch.unit).toBe('GRAM')
    expect(new Decimal(batch.costPerUnit).toNumber()).toBeCloseTo(0.005, 10) // $5/KG → $0.005/g
    expect(batch.purchaseOrderItemId).toBe(ITEM_ID)
  })

  it('convierte la cantidad a la unidad del insumo al actualizar currentStock y el movimiento', async () => {
    await receiveStock(PO_ID, VENUE_ID, [{ itemId: ITEM_ID, receivedQuantity: 5 }], 'staff-1')

    const stockArg = mockedPrisma.rawMaterial.update.mock.calls[0][0].data.currentStock
    // Incremento atómico: se aserta el DELTA (5000 g = 5 KG), no el resultado.
    expect(stockArg).toHaveProperty('increment')
    expect(new Decimal(stockArg.increment).toNumber()).toBe(5000) // 1000 g + 5000 g = 6000 g

    const movement = mockedPrisma.rawMaterialMovement.create.mock.calls[0][0].data
    expect(movement.type).toBe(RawMaterialMovementType.PURCHASE)
    expect(new Decimal(movement.quantity).toNumber()).toBe(5000)
    expect(movement.unit).toBe('GRAM')
    expect(movement.batchId).toBeDefined()
  })

  it('rechaza sobre-recepción: recibir más de lo ordenado lanza error y no toca inventario', async () => {
    const partialItem = makeItem({ quantityReceived: new Decimal(4) })
    mockedPrisma.purchaseOrder.findFirst.mockResolvedValue(makePo([partialItem]))
    mockedPrisma.purchaseOrderItem.findFirst.mockResolvedValue(partialItem)

    await expect(receiveStock(PO_ID, VENUE_ID, [{ itemId: ITEM_ID, receivedQuantity: 2 }], 'staff-1')).rejects.toThrow(BadRequestError)

    expect(mockedPrisma.stockBatch.create).not.toHaveBeenCalled()
    expect(mockedPrisma.rawMaterial.update).not.toHaveBeenCalled()
    expect(mockedPrisma.rawMaterialMovement.create).not.toHaveBeenCalled()
  })

  // Codex D14 r6: la bitácora se escribe al CONFIRMAR toda la recepción. Si un renglón posterior la rechaza, se deshace
  // completa y no puede quedar «Artículo de la orden recibido» del renglón anterior.
  it('🔴 un renglón posterior rechazado no deja en la bitácora el renglón anterior', async () => {
    const harina = makeItem()
    const azucar = makeItem({ id: 'item-2', quantityReceived: new Decimal(4) }) // otra encargada ya recibió 4 de 5
    mockedPrisma.purchaseOrder.findFirst.mockResolvedValue(makePo([harina, azucar]))

    await expect(
      receiveStock(
        PO_ID,
        VENUE_ID,
        [
          { itemId: ITEM_ID, receivedQuantity: 5 },
          { itemId: 'item-2', receivedQuantity: 2 },
        ],
        'staff-1',
      ),
    ).rejects.toThrow(BadRequestError)

    expect(mockedPrisma.rawMaterial.update).toHaveBeenCalledTimes(1) // la harina sí se aplicó dentro de la tx deshecha
    expect(logAction).not.toHaveBeenCalled()
  })

  it('la recepción confirmada deja su asiento en la bitácora', async () => {
    await receiveStock(PO_ID, VENUE_ID, [{ itemId: ITEM_ID, receivedQuantity: 5 }], 'staff-1')

    expect(logAction).toHaveBeenCalledWith(expect.objectContaining({ action: 'PURCHASE_ORDER_ITEM_RECEIVED' }))
  })

  it('🔴 calcula el estado de la orden DENTRO de la transacción, con la orden bloqueada (Codex r4 #2, hz:a66e7173:D1)', async () => {
    // La orden de la transacción es otro doble: lo que se escribe ahí queda bajo el candado; lo que se escribe con `prisma` va
    // después del commit, donde un «Dañado» guardado en medio quedaba pisado con «Recibida».
    const ordenEnLaTx = {
      findFirst: jest.fn().mockResolvedValueOnce({ status: 'CONFIRMED' }),
      findUnique: jest
        .fn()
        .mockResolvedValueOnce(makePo([makeItem({ quantityReceived: new Decimal(5), receiveStatus: PurchaseOrderItemStatus.RECEIVED })])),
      update: jest.fn().mockResolvedValue({}),
    }
    wireTransaction({ purchaseOrder: ordenEnLaTx })

    await receiveStock(PO_ID, VENUE_ID, [{ itemId: ITEM_ID, receivedQuantity: 5 }], 'staff-1')

    expect(ordenEnLaTx.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: 'RECEIVED' }) }))
    expect(mockedPrisma.purchaseOrder.update).not.toHaveBeenCalled()
  })

  // hz:b269897f:D1, dirección 1 (como `changeFromQuantity` de Shopify): cada renglón dice cuántos «Ya recibidos» vio quien capturó y
  // el SERVIDOR lo compara con la orden bloqueada. Un cruce no deja constancia: una copia atrasada vuelve a chocar sola.
  describe('lo que vio quien recibe (quantityReceivedBefore)', () => {
    const conConstancia = () => {
      const create = jest.fn().mockResolvedValue({})
      wireTransaction({
        venue: { findUnique: jest.fn().mockResolvedValue({ organizationId: 'org-1' }) },
        idempotencyRequest: { findUnique: jest.fn().mockResolvedValue(null), create },
      })
      return create
    }

    // Codex r7 #3: la tablet ya no olvida un envío en duda; si la orden se cerró (cancelada, «No recibido») mientras tanto, el 400 la
    // dejaba con «Confirmar» para siempre. Con número es «La orden cambió»: la tablet lo suelta y recarga.
    it('🔴 con número y la orden cerrada bajo el candado, sin cruce: 409 «La orden cambió» sin escribir ni constancia', async () => {
      const create = conConstancia()
      mockedPrisma.purchaseOrder.findFirst.mockResolvedValueOnce(makePo([makeItem()])).mockResolvedValueOnce({ status: 'CANCELLED' })
      mockedPrisma.purchaseOrderItem.findMany.mockResolvedValue([{ id: ITEM_ID, quantityReceived: new Decimal(0) }])

      const error = await receiveStock(
        PO_ID,
        VENUE_ID,
        [{ itemId: ITEM_ID, receivedQuantity: 1, quantityReceivedBefore: 0 }],
        'staff-1',
        'k1',
      ).catch(e => e)

      expect(error).toMatchObject({ statusCode: 409, code: 'RECEIVE_ORDER_CHANGED' })
      expect(create).not.toHaveBeenCalled()
      expect(mockedPrisma.stockBatch.create).not.toHaveBeenCalled()
    })

    it('🔴 con número, un cruce contesta 409 sin escribir y SIN guardar constancia', async () => {
      const create = conConstancia()
      mockedPrisma.purchaseOrderItem.findMany.mockResolvedValue([{ id: ITEM_ID, quantityReceived: new Decimal(2) }])

      const error = await receiveStock(
        PO_ID,
        VENUE_ID,
        [{ itemId: ITEM_ID, receivedQuantity: 1, quantityReceivedBefore: 0 }],
        'staff-1',
        'k1',
      ).catch(e => e)

      expect(error).toMatchObject({ statusCode: 409, code: 'RECEIVE_ORDER_CHANGED' })
      expect(create).not.toHaveBeenCalled()
      expect(mockedPrisma.stockBatch.create).not.toHaveBeenCalled()
    })

    it('🔴 compara con lo que vio y no con la lectura de antes: vio 2 y bajo el candado hay 2 ⇒ entra aunque antes se leyera 0', async () => {
      mockedPrisma.purchaseOrderItem.findMany.mockResolvedValue([{ id: ITEM_ID, quantityReceived: new Decimal(2) }])

      await receiveStock(PO_ID, VENUE_ID, [{ itemId: ITEM_ID, receivedQuantity: 1, quantityReceivedBefore: 2 }], 'staff-1')

      expect(mockedPrisma.stockBatch.create).toHaveBeenCalledTimes(1)
    })

    it('🔴 vio 1 y bajo el candado hay 0 (alguien lo bajó): 409 aunque la lectura de antes también diga 0', async () => {
      const error = await receiveStock(
        PO_ID,
        VENUE_ID,
        [{ itemId: ITEM_ID, receivedQuantity: 1, quantityReceivedBefore: 1 }],
        'staff-1',
      ).catch(e => e)

      expect(error).toMatchObject({ statusCode: 409, code: 'RECEIVE_ORDER_CHANGED' })
      expect(mockedPrisma.stockBatch.create).not.toHaveBeenCalled()
    })

    it('🔴 con lo que vio y la orden ya cerrada por otra recepción: 409 «La orden cambió», no el 400 del estado de antes', async () => {
      mockedPrisma.purchaseOrder.findFirst.mockResolvedValue(makePo([makeItem({ quantityReceived: new Decimal(5) })], 'RECEIVED'))
      mockedPrisma.purchaseOrderItem.findMany.mockResolvedValue([{ id: ITEM_ID, quantityReceived: new Decimal(5) }])

      const error = await receiveStock(
        PO_ID,
        VENUE_ID,
        [{ itemId: ITEM_ID, receivedQuantity: 1, quantityReceivedBefore: 0 }],
        'staff-1',
      ).catch(e => e)

      expect(error).toMatchObject({ statusCode: 409, code: 'RECEIVE_ORDER_CHANGED' })
    })

    it('🔴 con lo que vio y sin número, más de 3 decimales se rechaza (400) sin escribir nada (Codex r7 #8)', async () => {
      const error = await receiveStock(
        PO_ID,
        VENUE_ID,
        [{ itemId: ITEM_ID, receivedQuantity: 0.0004, quantityReceivedBefore: 0 }],
        'staff-1',
      ).catch(e => e)

      expect(error).toBeInstanceOf(BadRequestError)
      expect(error.message).toBe('La cantidad recibida lleva a lo más 3 decimales.')
      expect(mockedPrisma.stockBatch.create).not.toHaveBeenCalled()
    })

    it('🔴 con lo que vio, un renglón repetido se rechaza (400) aunque no traiga número', async () => {
      const error = await receiveStock(
        PO_ID,
        VENUE_ID,
        [
          { itemId: ITEM_ID, receivedQuantity: 1, quantityReceivedBefore: 0 },
          { itemId: ITEM_ID, receivedQuantity: 2, quantityReceivedBefore: 0 },
        ],
        'staff-1',
      ).catch(e => e)

      expect(error).toBeInstanceOf(BadRequestError)
      expect(mockedPrisma.stockBatch.create).not.toHaveBeenCalled()
    })

    // Codex r5 #1: un renglón SIN «vi» (tablet vieja, iOS) se porta exactamente como `develop`: la meta sale de la lectura de antes
    // del candado y sólo «vi» decide un cruce. Otra recepción ya metió 1 kg (bajo el candado hay 1) y esta tablet manda 1 sobre lo
    // que leyó (0): la meta es 1, que ya está, y no entra nada ni se sella la orden.
    describe('cliente viejo sin «vi», otra recepción entró antes', () => {
      beforeEach(() => {
        const yaRecibido = makeItem({
          quantityReceived: new Decimal(1),
          batches: [{ status: 'ACTIVE', initialQuantity: new Decimal(1000), remainingQuantity: new Decimal(1000) }],
        })
        mockedPrisma.purchaseOrderItem.findFirst.mockResolvedValue(yaRecibido)
        mockedPrisma.purchaseOrderItem.findMany.mockResolvedValue([{ id: ITEM_ID, quantityReceived: new Decimal(1) }])
        mockedPrisma.purchaseOrder.findUnique.mockResolvedValue({ ...makePo([yaRecibido], 'PARTIAL'), receivedBy: null })
      })

      it('🔴 sin número: 200 sin sumar otra vez ni sellar la orden (como develop)', async () => {
        await expect(receiveStock(PO_ID, VENUE_ID, [{ itemId: ITEM_ID, receivedQuantity: 1 }], 'staff-1')).resolves.toBeDefined()

        expect(mockedPrisma.stockBatch.create).not.toHaveBeenCalled()
        expect(mockedPrisma.rawMaterial.update).not.toHaveBeenCalled()
        expect(mockedPrisma.purchaseOrder.update).toHaveBeenCalledTimes(1)
        expect(mockedPrisma.purchaseOrder.update).toHaveBeenCalledWith({
          where: { id: PO_ID },
          data: { status: 'PARTIAL', updatedAt: expect.any(Date) },
        })
      })

      it('🔴 con número: 200 sin sumar otra vez y sin constancia (como develop)', async () => {
        const create = conConstancia()

        await expect(receiveStock(PO_ID, VENUE_ID, [{ itemId: ITEM_ID, receivedQuantity: 1 }], 'staff-1', 'k1')).resolves.toBeDefined()

        expect(mockedPrisma.stockBatch.create).not.toHaveBeenCalled()
        expect(mockedPrisma.rawMaterial.update).not.toHaveBeenCalled()
        expect(create).not.toHaveBeenCalled()
      })
    })
  })

  // CEDIS fase 1 (hz:8c61d087:D1): «Pesar en báscula». El panel manda lo que marcó la báscula y el cartón; entra el neto y la pesada
  // queda en la bitácora de la recepción. Todo en la unidad del renglón (kilos aquí).
  describe('pesada (recibir pesando)', () => {
    const pesada = { empaques: 2, bruto: 5, empaqueVacio: 1 } // 5 kg en báscula − 2 cajas × 0.5 kg = 4 kg

    it('🔴 entra el neto como cualquier recepción y la bitácora guarda bruto, cartón y neto', async () => {
      await receiveStock(PO_ID, VENUE_ID, [{ itemId: ITEM_ID, receivedQuantity: 4, pesadas: [pesada] }], 'staff-1')

      expect(new Decimal(mockedPrisma.rawMaterial.update.mock.calls[0][0].data.currentStock.increment).toNumber()).toBe(4000)
      expect(logAction).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'PURCHASE_ORDER_RECEIVED',
          data: expect.objectContaining({
            pesadas: [
              {
                itemId: ITEM_ID,
                unidad: 'KILOGRAM',
                pedido: '5',
                entra: '4',
                capturas: [{ empaques: 2, bruto: '5', empaqueVacio: '1', neto: '4', nota: null, entra: '4' }],
              },
            ],
          }),
        }),
      )
    })

    it('🔴 si el neto no es lo que se recibe, 400 sin escribir nada', async () => {
      await expect(receiveStock(PO_ID, VENUE_ID, [{ itemId: ITEM_ID, receivedQuantity: 5, pesadas: [pesada] }], 'staff-1')).rejects.toThrow(
        /báscula/i,
      )
      expect(mockedPrisma.rawMaterial.update).not.toHaveBeenCalled()
    })

    it('🔴 el cartón no puede pesar lo mismo o más que la báscula', async () => {
      await expect(
        receiveStock(
          PO_ID,
          VENUE_ID,
          [{ itemId: ITEM_ID, receivedQuantity: 1, pesadas: [{ empaques: 2, bruto: 1, empaqueVacio: 1 }] }],
          'staff-1',
        ),
      ).rejects.toThrow(BadRequestError)
      expect(mockedPrisma.rawMaterial.update).not.toHaveBeenCalled()
    })

    describe('en cajas: las cajas cuentan, los kilos pagan (v4.1)', () => {
      // 2 cajas de 22 kg estimados, a $748 la caja ($34 el kilo), de un insumo en kilos.
      const enCajas = () =>
        makeItem({
          presentationName: 'Caja',
          presentationFactor: new Decimal(22),
          quantityOrdered: new Decimal(2),
          unitPrice: new Decimal(748),
          total: new Decimal(1496),
          rawMaterial: { ...makeItem().rawMaterial, unit: 'KILOGRAM', currentStock: new Decimal(0) },
        })
      const usar = (item: any) => {
        mockedPrisma.purchaseOrder.findFirst.mockResolvedValue(makePo([item]))
        mockedPrisma.purchaseOrderItem.findFirst.mockResolvedValue(item)
        mockedPrisma.rawMaterial.findFirst.mockResolvedValue(item.rawMaterial)
        wireTransaction({ $queryRaw: jest.fn().mockResolvedValue([{ currentStock: new Decimal(0) }]) })
      }
      // 45 kg en báscula − 2 cajas × 2 kg de cartón = 41 kg; la nota dice 43 ⇒ entran 41 (no 44 = 2 × 22).
      const dosCajas = { empaques: 2, bruto: 45, empaqueVacio: 4, nota: 43 }

      it('🔴 suben 2 cajas a «Recibido» y el lote nace con los 41 kg pesados, a $34 el kilo', async () => {
        usar(enCajas())
        await receiveStock(
          PO_ID,
          VENUE_ID,
          [{ itemId: ITEM_ID, receivedQuantity: 2, quantityReceivedBefore: 0, pesadas: [dosCajas] }],
          'staff-1',
        )

        const lote = mockedPrisma.stockBatch.create.mock.calls[0][0].data
        expect(new Decimal(lote.initialQuantity).toNumber()).toBe(41)
        expect(new Decimal(lote.costPerUnit).toNumber()).toBe(34)
        const renglon = mockedPrisma.purchaseOrderItem.update.mock.calls.find((c: any) => c[0].where.id === ITEM_ID)[0].data
        expect(new Decimal(renglon.quantityReceived).toNumber()).toBe(2)
        expect(renglon.weighedAt).toBeInstanceOf(Date)
        const movimiento = mockedPrisma.rawMaterialMovement.create.mock.calls[0][0].data
        expect(new Decimal(movimiento.quantity).toNumber()).toBe(41)
        expect(logAction).toHaveBeenCalledWith(
          expect.objectContaining({
            action: 'PURCHASE_ORDER_RECEIVED',
            data: expect.objectContaining({ pesadas: [expect.objectContaining({ cajas: 2, entra: '41', presentacion: 'Caja' })] }),
          }),
        )
      })

      it('🔴 las cajas pesadas tienen que ser las que se reciben: 400 sin escribir', async () => {
        usar(enCajas())
        await expect(
          receiveStock(
            PO_ID,
            VENUE_ID,
            [{ itemId: ITEM_ID, receivedQuantity: 1, quantityReceivedBefore: 0, pesadas: [dosCajas] }],
            'staff-1',
          ),
        ).rejects.toThrow(/cajas/i)
        expect(mockedPrisma.stockBatch.create).not.toHaveBeenCalled()
      })

      it('🔴 cada pesada de cajas lleva al menos una caja', async () => {
        usar(enCajas())
        await expect(
          receiveStock(
            PO_ID,
            VENUE_ID,
            [
              {
                itemId: ITEM_ID,
                receivedQuantity: 2,
                quantityReceivedBefore: 0,
                pesadas: [dosCajas, { empaques: 0, bruto: 3, empaqueVacio: 0 }],
              },
            ],
            'staff-1',
          ),
        ).rejects.toThrow(/al menos una caja/i)
      })

      it('🔴 una caja cuyo estimado de la orden redondea a 0.000 kg no se recibe pesando (Codex r8 #3)', async () => {
        usar({ ...enCajas(), presentationFactor: new Decimal('0.0004'), quantityOrdered: new Decimal(1), total: new Decimal(100) })
        await expect(
          receiveStock(
            PO_ID,
            VENUE_ID,
            [
              {
                itemId: ITEM_ID,
                receivedQuantity: 1,
                quantityReceivedBefore: 0,
                pesadas: [{ empaques: 1, bruto: 0.001, empaqueVacio: 0, nota: 0.001 }],
              },
            ],
            'staff-1',
          ),
        ).rejects.toThrow(/no se puede recibir pesando/)
        expect(mockedPrisma.stockBatch.create).not.toHaveBeenCalled()
      })

      it('🔴 una caja de 4.4 g estimados (0.0044 kg) tampoco se pesa: la cuenta a 3 decimales cambiaría su tarifa (Codex r9 #3)', async () => {
        usar({ ...enCajas(), presentationFactor: new Decimal('0.0044'), quantityOrdered: new Decimal(1), total: new Decimal(100) })
        await expect(
          receiveStock(
            PO_ID,
            VENUE_ID,
            [
              {
                itemId: ITEM_ID,
                receivedQuantity: 1,
                quantityReceivedBefore: 0,
                pesadas: [{ empaques: 1, bruto: 0.005, empaqueVacio: 0, nota: 0.005 }],
              },
            ],
            'staff-1',
          ),
        ).rejects.toThrow(/no se puede recibir pesando/)
      })

      it('🔴 en cajas la nota es obligatoria: sin ella 400 sin escribir (Codex r6 #1)', async () => {
        usar(enCajas())
        await expect(
          receiveStock(
            PO_ID,
            VENUE_ID,
            [{ itemId: ITEM_ID, receivedQuantity: 2, quantityReceivedBefore: 0, pesadas: [{ empaques: 2, bruto: 45, empaqueVacio: 4 }] }],
            'staff-1',
          ),
        ).rejects.toThrow(/nota/i)
        expect(mockedPrisma.stockBatch.create).not.toHaveBeenCalled()
      })

      it('🔴 sin «lo que vio» (cliente que no es el panel) no se pesa en cajas', async () => {
        usar(enCajas())
        await expect(
          receiveStock(PO_ID, VENUE_ID, [{ itemId: ITEM_ID, receivedQuantity: 2, pesadas: [dosCajas] }], 'staff-1'),
        ).rejects.toThrow(/vuelve a abrir/i)
        expect(mockedPrisma.stockBatch.create).not.toHaveBeenCalled()
      })

      it('🔴 sin pesada, un renglón en cajas entra como siempre: cajas × factor, sin marca', async () => {
        usar(enCajas())
        await receiveStock(PO_ID, VENUE_ID, [{ itemId: ITEM_ID, receivedQuantity: 2 }], 'staff-1')

        expect(new Decimal(mockedPrisma.stockBatch.create.mock.calls[0][0].data.initialQuantity).toNumber()).toBe(44)
        const renglon = mockedPrisma.purchaseOrderItem.update.mock.calls.find((c: any) => c[0].where.id === ITEM_ID)[0].data
        expect(renglon.weighedAt).toBeUndefined()
      })
    })

    it('🔴 un renglón en piezas no se pesa: 400', async () => {
      const enPiezas = makeItem({ unit: 'UNIT', rawMaterial: { ...makeItem().rawMaterial, unit: 'UNIT' } })
      mockedPrisma.purchaseOrder.findFirst.mockResolvedValue(makePo([enPiezas]))
      await expect(receiveStock(PO_ID, VENUE_ID, [{ itemId: ITEM_ID, receivedQuantity: 4, pesadas: [pesada] }], 'staff-1')).rejects.toThrow(
        /kilos|peso/i,
      )
    })

    describe('la nota manda (se paga la nota; si falta peso, se descuenta)', () => {
      const pesadaDe = (r: number) =>
        (logAction as jest.Mock).mock.calls.find(c => c[0].action === 'PURCHASE_ORDER_RECEIVED')[0].data.pesadas[0].capturas[r]

      it('🔴 la báscula da MÁS que la nota: entra la nota y la bitácora guarda las dos', async () => {
        await receiveStock(PO_ID, VENUE_ID, [{ itemId: ITEM_ID, receivedQuantity: 3.5, pesadas: [{ ...pesada, nota: 3.5 }] }], 'staff-1')
        expect(new Decimal(mockedPrisma.rawMaterial.update.mock.calls[0][0].data.currentStock.increment).toNumber()).toBe(3500)
        expect(pesadaDe(0)).toEqual(expect.objectContaining({ neto: '4', nota: '3.5', entra: '3.5' }))
      })

      it('🔴 la báscula da MENOS que la nota: entra lo pesado', async () => {
        await receiveStock(PO_ID, VENUE_ID, [{ itemId: ITEM_ID, receivedQuantity: 4, pesadas: [{ ...pesada, nota: 4.5 }] }], 'staff-1')
        expect(new Decimal(mockedPrisma.rawMaterial.update.mock.calls[0][0].data.currentStock.increment).toNumber()).toBe(4000)
        expect(pesadaDe(0)).toEqual(expect.objectContaining({ neto: '4', nota: '4.5', entra: '4' }))
      })

      it('🔴 con nota, recibir el neto cuando la nota es menor: 400 sin escribir', async () => {
        await expect(
          receiveStock(PO_ID, VENUE_ID, [{ itemId: ITEM_ID, receivedQuantity: 4, pesadas: [{ ...pesada, nota: 3.5 }] }], 'staff-1'),
        ).rejects.toThrow(/nota/i)
        expect(mockedPrisma.rawMaterial.update).not.toHaveBeenCalled()
      })

      it('🔴 dos capturas con su nota: entra la suma de lo menor de cada una (no lo menor de la suma)', async () => {
        // 60 kg con nota 50 ⇒ 50; 40 kg con nota 50 ⇒ 40: entran 90 (lo menor de la suma serían 100).
        const una = { empaques: 0, bruto: 2, empaqueVacio: 0, nota: 1.5 } // entra 1.5
        const otra = { empaques: 0, bruto: 2, empaqueVacio: 0, nota: 3 } // entra 2
        await receiveStock(PO_ID, VENUE_ID, [{ itemId: ITEM_ID, receivedQuantity: 3.5, pesadas: [una, otra] }], 'staff-1')
        expect(new Decimal(mockedPrisma.rawMaterial.update.mock.calls[0][0].data.currentStock.increment).toNumber()).toBe(3500)
        await expect(
          receiveStock(PO_ID, VENUE_ID, [{ itemId: ITEM_ID, receivedQuantity: 4, pesadas: [una, otra] }], 'staff-1'),
        ).rejects.toThrow(/nota/i)
      })

      it.each([[], {}, 'x'])('🔴 pesadas que no son una lista con algo (%p): 400 sin escribir', async pesadas => {
        await expect(
          receiveStock(PO_ID, VENUE_ID, [{ itemId: ITEM_ID, receivedQuantity: 4, pesadas: pesadas as never }], 'staff-1'),
        ).rejects.toThrow(BadRequestError)
        expect(mockedPrisma.rawMaterial.update).not.toHaveBeenCalled()
      })

      it.each([0, -1, 1.2345, Number.NaN, '3'])('🔴 nota inválida (%p): 400 sin escribir', async nota => {
        await expect(
          receiveStock(PO_ID, VENUE_ID, [{ itemId: ITEM_ID, receivedQuantity: 4, pesadas: [{ ...pesada, nota }] as never }], 'staff-1'),
        ).rejects.toThrow(BadRequestError)
        expect(mockedPrisma.rawMaterial.update).not.toHaveBeenCalled()
      })
    })

    it('REGRESIÓN: sin pesada la bitácora no trae «pesadas»', async () => {
      await receiveStock(PO_ID, VENUE_ID, [{ itemId: ITEM_ID, receivedQuantity: 5 }], 'staff-1')
      const asiento = (logAction as jest.Mock).mock.calls.find(c => c[0].action === 'PURCHASE_ORDER_RECEIVED')[0]
      expect(asiento.data).not.toHaveProperty('pesadas')
    })
  })

  it('procesa la recepción dentro de una transacción (batch + stock + movimiento atómicos)', async () => {
    await receiveStock(PO_ID, VENUE_ID, [{ itemId: ITEM_ID, receivedQuantity: 5 }], 'staff-1')

    expect(mockedPrisma.$transaction).toHaveBeenCalled()
  })
})
