/**
 * receivePurchaseOrder (camino legacy "Recibir todo") — fase 3 del plan de
 * inventario: los lotes se crean DENTRO de la transacción.
 *
 * Antes, `createStockBatch` corría FUERA de la $transaction (forma de arreglo,
 * sin cliente `tx`): si la transacción fallaba después, los lotes ya estaban
 * commiteados — inventario fantasma en FIFO sin saldo ni movimiento que los
 * respalde (misma clase de bug que la firma #27 de adjustStock). Además, el
 * kardex escribía previousStock/newStock desde la lectura hecha al INICIO de
 * la función, no del valor real al aplicar.
 *
 * Fix: forma de callback — lote + renglón + increment + movimiento + metadata
 * en UNA transacción; el kardex deriva previousStock/newStock del RESULTADO
 * del increment atómico.
 */

import { Unit, RawMaterialMovementType } from '@prisma/client'
import { Decimal } from '@prisma/client/runtime/library'
import { prismaMock } from '../../../__helpers__/setup'
import { receivePurchaseOrder } from '../../../../src/services/dashboard/purchaseOrder.service'
import { crearLoteEnTx } from '../../../../src/services/dashboard/fifoBatch.service'

jest.mock('../../../../src/services/dashboard/fifoBatch.service', () => {
  const actual = jest.requireActual('../../../../src/services/dashboard/fifoBatch.service')
  return {
    ...actual,
    crearLoteEnTx: jest.fn(),
  }
})

const VENUE_ID = 'venue-1'
const PO_ID = 'po-1'
const STAFF_ID = 'staff-1'

const mockRawMaterial = () => ({
  id: 'rm-harina',
  venueId: VENUE_ID,
  name: 'Harina',
  unit: Unit.GRAM,
  currentStock: new Decimal(100),
  perishable: false,
  shelfLifeDays: null,
})

const mockOrder = () => ({
  id: PO_ID,
  venueId: VENUE_ID,
  orderNumber: 'PO-001',
  status: 'CONFIRMED',
  items: [
    {
      id: 'poi-1',
      productId: null,
      product: null,
      rawMaterial: mockRawMaterial(),
      rawMaterialId: 'rm-harina',
      quantityOrdered: new Decimal(500),
      quantityReceived: new Decimal(0),
      unit: Unit.GRAM,
      unitPrice: new Decimal('0.02'),
      presentationFactor: null,
    },
  ],
})

describe('receivePurchaseOrder — lotes dentro de la transacción', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    prismaMock.$transaction.mockImplementation(async (arg: any) => (typeof arg === 'function' ? arg(prismaMock) : Promise.all(arg)))
    prismaMock.purchaseOrder.findFirst.mockResolvedValue(mockOrder())
    prismaMock.purchaseOrder.findUnique.mockResolvedValue(mockOrder())
    prismaMock.purchaseOrder.update.mockResolvedValue({})
    prismaMock.purchaseOrderItem.update.mockResolvedValue({})
    // Lo ya recibido se relee con la orden bloqueada (hz:a66e7173:D1); aquí nada se había recibido antes.
    prismaMock.purchaseOrderItem.findFirst.mockResolvedValue({
      quantityReceived: new Decimal(0),
      quantityOrdered: new Decimal(1_000_000),
    } as any)
    // Los renglones con «vi» se releen con la orden bloqueada antes de escribir (hz:b269897f:D1): siguen como la lectura de antes.
    prismaMock.purchaseOrderItem.findMany.mockResolvedValue([{ id: 'poi-1', quantityReceived: new Decimal(0) }] as any)
    prismaMock.rawMaterialMovement.create.mockResolvedValue({})
    ;(crearLoteEnTx as jest.Mock).mockResolvedValue({
      id: 'batch-1',
      batchNumber: 'BATCH-20260813-001',
      costPerUnit: new Decimal('0.02'),
    })
  })

  const receive = () =>
    receivePurchaseOrder(
      VENUE_ID,
      PO_ID,
      { receivedDate: '2026-08-13', items: [{ purchaseOrderItemId: 'poi-1', quantityReceived: 50 }] } as any,
      STAFF_ID,
    )

  it('🔴 revalida «no excede lo ordenado» con la orden BLOQUEADA: si otra recepción entró en medio, 409 y nada se crea (hz:a66e7173:D1)', async () => {
    // La lectura de antes de la transacción decía 0 recibidos; bajo el candado ya hay 480 de 500 («Recibir todo» entró en medio).
    prismaMock.purchaseOrderItem.findFirst.mockResolvedValue({
      quantityReceived: new Decimal(480),
      quantityOrdered: new Decimal(500),
    } as any)

    // Sin «vi», el 409 de `develop` (Codex r5 #1): sin el código de «La orden cambió».
    const error = await receive().catch(e => e)
    expect(error).toMatchObject({ statusCode: 409 })
    expect(error.code).toBeUndefined()
    expect(error.message).toMatch(/alguien más ya registró una recepción/)
    expect(crearLoteEnTx).not.toHaveBeenCalled()
    expect(prismaMock.rawMaterial.update).not.toHaveBeenCalled()
    // El candado de la orden va antes de la relectura.
    const candado = prismaMock.$queryRaw.mock.invocationCallOrder[0]
    const relectura = prismaMock.purchaseOrderItem.findFirst.mock.invocationCallOrder[0]
    expect(candado).toBeLessThan(relectura)
  })

  // Codex r5 #1: un cliente viejo (sin «vi») se porta exactamente como `develop`. El POST manda un DELTA: si otra recepción metió
  // 100 antes y todavía cabe, estos 50 se suman sobre los 100 que hay bajo el candado (150), sin «La orden cambió».
  it('🔴 cliente viejo sin «vi», otra recepción entró antes: suma sobre lo que hay bajo el candado (como develop)', async () => {
    prismaMock.purchaseOrderItem.findFirst.mockResolvedValue({
      quantityReceived: new Decimal(100),
      quantityOrdered: new Decimal(500),
    } as any)
    prismaMock.rawMaterial.update.mockResolvedValue({ ...mockRawMaterial(), currentStock: new Decimal(150) })

    await receive()

    expect(prismaMock.purchaseOrderItem.findMany).not.toHaveBeenCalled()
    expect(crearLoteEnTx).toHaveBeenCalledTimes(1)
    expect(prismaMock.purchaseOrderItem.update.mock.calls[0][0].data.quantityReceived.toString()).toBe('150')
  })

  // hz:b269897f:D1, dirección 1: cada renglón trae lo que vio quien capturó y se compara con la orden bloqueada. El POST ya no lee
  // `Idempotency-Key` (Codex r5 #6/#7): un reintento con «vi» vuelve a chocar solo.
  describe('lo que vio quien recibe (quantityReceivedBefore)', () => {
    beforeEach(() => {
      prismaMock.rawMaterial.update.mockResolvedValue({ ...mockRawMaterial(), currentStock: new Decimal(150) })
    })
    const recibir = (...renglones: Record<string, unknown>[]) =>
      receivePurchaseOrder(
        VENUE_ID,
        PO_ID,
        {
          receivedDate: '2026-08-13T12:00:00.000Z',
          items: renglones.map(r => ({ purchaseOrderItemId: 'poi-1', quantityReceived: 50, ...r })),
        } as any,
        STAFF_ID,
      )

    it('🔴 un cruce contesta 409 «La orden cambió» sin escribir nada', async () => {
      prismaMock.purchaseOrderItem.findMany.mockResolvedValue([{ id: 'poi-1', quantityReceived: new Decimal(480) }] as any)

      const error = await recibir({ quantityReceivedBefore: 0 }).catch(e => e)

      expect(error).toMatchObject({ statusCode: 409, code: 'RECEIVE_ORDER_CHANGED' })
      expect(crearLoteEnTx).not.toHaveBeenCalled()
      expect(prismaMock.purchaseOrderItem.update).not.toHaveBeenCalled()
      expect(prismaMock.purchaseOrder.update).not.toHaveBeenCalled()
    })

    // Codex r5 #5: con «vi», el mismo renglón dos veces no se puede comparar con lo recibido bajo el candado (la segunda copia pisa
    // a la primera): 400 antes de escribir nada.
    it('🔴 un renglón repetido con «vi» se rechaza (400) sin escribir nada', async () => {
      const error = await recibir({ quantityReceivedBefore: 0 }, { quantityReceivedBefore: 0 }).catch(e => e)

      expect(error).toMatchObject({ statusCode: 400, message: 'Un renglón viene repetido en la recepción. Vuelve a abrir la orden.' })
      expect(prismaMock.$transaction).not.toHaveBeenCalled()
      expect(crearLoteEnTx).not.toHaveBeenCalled()
      expect(prismaMock.purchaseOrderItem.update).not.toHaveBeenCalled()
    })

    // Codex r7 #8: 0.0004 kg sube el inventario 0.4 g pero «Ya recibidos» (3 decimales) sigue en 0.000, así que repetir el mismo cuerpo
    // volvía a pasar «vi 0» y sumaba otra vez. Con «vi», a lo más 3 decimales, como el POST móvil con número de envío.
    it('🔴 con «vi», una cantidad de más de 3 decimales se rechaza (400) sin escribir nada; sin «vi», como develop', async () => {
      const error = await recibir({ quantityReceived: 0.0004, quantityReceivedBefore: 0 }).catch(e => e)

      expect(error).toMatchObject({ statusCode: 400, message: 'La cantidad recibida lleva a lo más 3 decimales.' })
      expect(prismaMock.$transaction).not.toHaveBeenCalled()
      expect(crearLoteEnTx).not.toHaveBeenCalled()

      prismaMock.purchaseOrderItem.findMany.mockResolvedValue([{ id: 'poi-1', quantityReceived: new Decimal(480) }] as any)
      await recibir({ quantityReceived: 0.001, quantityReceivedBefore: 480 })
      expect(crearLoteEnTx).toHaveBeenCalledTimes(1)
    })

    it('🔴 compara con lo que vio: vio 480 y bajo el candado hay 480 ⇒ entra aunque la lectura de antes dijera 0', async () => {
      prismaMock.purchaseOrderItem.findMany.mockResolvedValue([{ id: 'poi-1', quantityReceived: new Decimal(480) }] as any)

      await recibir({ quantityReceivedBefore: 480 })

      expect(crearLoteEnTx).toHaveBeenCalledTimes(1)
    })

    it('🔴 con lo que vio y la orden ya cerrada por otra recepción: 409 «La orden cambió», no el 400 del estado', async () => {
      prismaMock.purchaseOrder.findFirst.mockResolvedValue({ ...mockOrder(), status: 'RECEIVED' } as any)
      prismaMock.purchaseOrderItem.findMany.mockResolvedValue([{ id: 'poi-1', quantityReceived: new Decimal(500) }] as any)

      const error = await recibir({ quantityReceivedBefore: 0 }).catch(e => e)

      expect(error).toMatchObject({ statusCode: 409, code: 'RECEIVE_ORDER_CHANGED' })
      expect(crearLoteEnTx).not.toHaveBeenCalled()
    })

    // Codex r6 #6: con «vi» en algún renglón, las revisiones que leen la orden de ANTES del candado no se adelantan a la comparación.
    // Si el renglón con «vi» cambió, el motivo es «La orden cambió», aunque otro renglón (sin «vi») ya no quepa o la compra del XML
    // haya vuelto a quedar sin autorizar. No se escribe nada en ningún caso.
    it('🔴 un renglón con «vi» que cambió + otro sin «vi» que ya no cabe: 409 «La orden cambió», no el 400 del tope (r6 #6)', async () => {
      const orden = mockOrder()
      orden.items.push({ ...orden.items[0], id: 'poi-2', quantityReceived: new Decimal(500) })
      prismaMock.purchaseOrder.findFirst.mockResolvedValue(orden as any)
      prismaMock.purchaseOrderItem.findMany.mockResolvedValue([{ id: 'poi-1', quantityReceived: new Decimal(480) }] as any)

      const error = await recibir({ quantityReceivedBefore: 0 }, { purchaseOrderItemId: 'poi-2' }).catch(e => e)

      expect(error).toMatchObject({ statusCode: 409, code: 'RECEIVE_ORDER_CHANGED' })
      expect(crearLoteEnTx).not.toHaveBeenCalled()
      expect(prismaMock.purchaseOrderItem.update).not.toHaveBeenCalled()
    })

    it('🔴 compra del XML que volvió a quedar sin autorizar y el renglón con «vi» cambió: 409 «La orden cambió» (r6 #6)', async () => {
      const sinAutorizar = { ...mockOrder(), invoices: [{ id: 'inv-1' }], approvedBy: null, approvedAt: null }
      prismaMock.purchaseOrder.findFirst.mockResolvedValue(sinAutorizar as any)
      prismaMock.purchaseOrderItem.findMany.mockResolvedValue([{ id: 'poi-1', quantityReceived: new Decimal(480) }] as any)

      const error = await recibir({ quantityReceivedBefore: 0 }).catch(e => e)

      expect(error).toMatchObject({ statusCode: 409, code: 'RECEIVE_ORDER_CHANGED' })
      expect(crearLoteEnTx).not.toHaveBeenCalled()
    })

    it('control: la misma compra sin autorizar, sin «vi», sigue con el 409 de autorización de siempre', async () => {
      const sinAutorizar = { ...mockOrder(), invoices: [{ id: 'inv-1' }], approvedBy: null, approvedAt: null }
      prismaMock.purchaseOrder.findFirst.mockResolvedValue(sinAutorizar as any)

      const error = await recibir({}).catch(e => e)

      expect(error).toMatchObject({
        statusCode: 409,
        message: 'La compra preparada desde XML debe ser autorizada antes de recibir mercancía.',
      })
      expect(crearLoteEnTx).not.toHaveBeenCalled()
    })

    it('con lo que vio igual y la orden ya cerrada desde antes: el 400 de siempre', async () => {
      prismaMock.purchaseOrder.findFirst.mockResolvedValue({ ...mockOrder(), status: 'RECEIVED' } as any)

      const error = await recibir({ quantityReceivedBefore: 0 }).catch(e => e)

      expect(error).toMatchObject({ statusCode: 400 })
      expect(error.message).toMatch(/Current status: RECEIVED/)
    })
  })

  it('🔴 calcula el estado de la orden DENTRO de la transacción, con la orden bloqueada (Codex r4 #2, hz:a66e7173:D1)', async () => {
    // Después del commit, un «Dañado» guardado en medio quedaba pisado por un estado calculado con una lectura vieja.
    let dentroDeLaTx = false
    prismaMock.$transaction.mockImplementation(async (arg: any) => {
      dentroDeLaTx = true
      try {
        return await arg(prismaMock)
      } finally {
        dentroDeLaTx = false
      }
    })
    prismaMock.rawMaterial.update.mockResolvedValue({ ...mockRawMaterial(), currentStock: new Decimal(150) })
    prismaMock.purchaseOrder.findUnique.mockResolvedValue({
      ...mockOrder(),
      receivedBy: STAFF_ID,
      items: [{ ...mockOrder().items[0], receiveStatus: 'RECEIVED' }],
    } as any)
    const estadoEscritoDentro: boolean[] = []
    prismaMock.purchaseOrder.update.mockImplementation((async ({ data }: any) => {
      if (data.status) estadoEscritoDentro.push(dentroDeLaTx)
      return {}
    }) as any)

    await receive()

    expect(estadoEscritoDentro).toEqual([true])
  })

  it('el lote se crea con el cliente tx y sin bitácora adentro (nunca fuera de la transacción)', async () => {
    // Con el increment atómico el update devuelve el saldo YA resuelto.
    prismaMock.rawMaterial.update.mockResolvedValue({ ...mockRawMaterial(), currentStock: new Decimal(150) })

    await receive()

    const call = (crearLoteEnTx as jest.Mock).mock.calls[0]
    // 4º argumento = cliente de transacción (en el mock, prismaMock hace de tx). `crearLoteEnTx` no escribe la bitácora: el
    // caller la escribe DESPUÉS del commit, y un intento repetido por bloqueo mutuo no deja un asiento fantasma (D1).
    expect(call[3]).toBe(prismaMock)
    expect(call).toHaveLength(4)
  })

  it('el kardex deriva previousStock/newStock del increment atómico, no de la lectura inicial', async () => {
    // Lectura al inicio: 100. Otra recepción concurrente metió +30 → la base
    // resuelve 100 + 30 + 50 = 180.
    prismaMock.rawMaterial.update.mockResolvedValue({ ...mockRawMaterial(), currentStock: new Decimal(180) })

    await receive()

    const movement = prismaMock.rawMaterialMovement.create.mock.calls[0][0]
    expect(movement.data.type).toBe(RawMaterialMovementType.PURCHASE)
    expect(Number(movement.data.previousStock)).toBe(130)
    expect(Number(movement.data.newStock)).toBe(180)
    expect(movement.data.batchId).toBe('batch-1')
  })

  // hz:a66e7173:D11: el Historial del insumo pinta `reason` tal cual; antes salía en inglés entre renglones en español.
  it('el motivo del movimiento va en español, con el número de la orden y del lote', async () => {
    prismaMock.rawMaterial.update.mockResolvedValue({ ...mockRawMaterial(), currentStock: new Decimal(150) })

    await receive()

    const movement = prismaMock.rawMaterialMovement.create.mock.calls[0][0]
    expect(movement.data.reason).toBe('Orden de compra PO-001 recibida (lote BATCH-20260813-001)')
  })

  // D32: la caducidad del lote son shelfLifeDays × 24 h desde la recepción, sin importar la zona horaria del proceso
  // (con setDate en America/Los_Angeles, cruzar el fin del horario de verano agregaba una hora).
  it('lote perecedero: expirationDate = recepción + shelfLifeDays exactos, también cruzando el cambio de horario', async () => {
    const perecedero = { ...mockRawMaterial(), perishable: true, shelfLifeDays: 7 }
    const orden = mockOrder()
    orden.items[0].rawMaterial = perecedero as any
    prismaMock.purchaseOrder.findFirst.mockResolvedValue(orden)
    prismaMock.rawMaterial.update.mockResolvedValue({ ...perecedero, currentStock: new Decimal(150) })

    await receivePurchaseOrder(
      VENUE_ID,
      PO_ID,
      { receivedDate: '2026-10-30T18:00:00.000Z', items: [{ purchaseOrderItemId: 'poi-1', quantityReceived: 50 }] } as any,
      STAFF_ID,
    )

    const datos = (crearLoteEnTx as jest.Mock).mock.calls[0][2]
    expect(datos.expirationDate.toISOString()).toBe('2026-11-06T18:00:00.000Z')
  })

  // D14: el lote (`crearLoteEnTx`) toma el candado del insumo (para pagar la deuda de un saldo negativo con el saldo real). La
  // re-recepción por renglón bloquea renglón → insumo; aquí tiene que ser el mismo orden, o dos recepciones del mismo
  // renglón al mismo tiempo podrían trabarse una a la otra.
  it('actualiza el renglón ANTES de crear el lote (mismo orden de candados renglón → insumo que la re-recepción)', async () => {
    prismaMock.rawMaterial.update.mockResolvedValue({ ...mockRawMaterial(), currentStock: new Decimal(150) })

    await receive()

    const renglon = prismaMock.purchaseOrderItem.update.mock.invocationCallOrder[0]
    const lote = (crearLoteEnTx as jest.Mock).mock.invocationCallOrder[0]
    expect(renglon).toBeLessThan(lote)
  })

  it('el saldo se escribe con { increment }, nunca como valor absoluto', async () => {
    prismaMock.rawMaterial.update.mockResolvedValue({ ...mockRawMaterial(), currentStock: new Decimal(150) })

    await receive()

    expect(prismaMock.rawMaterial.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ currentStock: { increment: expect.anything() } }),
      }),
    )
  })

  it('💰 POST /receive mueve el costo del insumo en el MISMO update del saldo (hz:a66e7173:D10)', async () => {
    // 100 g a $0.02 antes; la orden trae $0.03 por gramo.
    prismaMock.$queryRaw.mockResolvedValue([{ currentStock: new Decimal(100), costPerUnit: new Decimal('0.02') }] as any)
    const orden = mockOrder()
    orden.items[0].unitPrice = new Decimal('0.03')
    prismaMock.purchaseOrder.findFirst.mockResolvedValue(orden)
    prismaMock.rawMaterial.update.mockResolvedValue({ ...mockRawMaterial(), currentStock: new Decimal(150) })

    await receive()

    const { data } = prismaMock.rawMaterial.update.mock.calls[0][0] as any
    expect(data.currentStock.increment.toString()).toBe('50')
    // El costo es el promedio, en los dos campos: (100 × 0.02 + 50 × 0.03) / 150 = 0.02333…, a 8 decimales (hz:ca369b5a:D1)
    expect(data.costPerUnit.toString()).toBe('0.02333333')
    expect(data.avgCostPerUnit.toString()).toBe('0.02333333')
  })

  // Codex r2 #2: el lote guarda su costo redondeado; el insumo se calcula con el precio de la orden, sin ese redondeo.
  it('POST /receive usa el precio de la orden por unidad del insumo, no el costo ya redondeado del lote', async () => {
    prismaMock.$queryRaw.mockResolvedValue([{ currentStock: new Decimal(1000), costPerUnit: new Decimal('0.0054') }] as any)
    const orden = mockOrder()
    orden.items[0].unit = 'KILOGRAM' as any
    orden.items[0].unitPrice = new Decimal('5.49') as any
    orden.items[0].rawMaterial = { ...mockRawMaterial(), unit: 'GRAM' } as any
    prismaMock.purchaseOrder.findFirst.mockResolvedValue(orden)
    ;(crearLoteEnTx as jest.Mock).mockResolvedValue({ id: 'batch-1', batchNumber: 'B-1', costPerUnit: new Decimal('0.0055') })
    prismaMock.rawMaterial.update.mockResolvedValue({ ...mockRawMaterial(), currentStock: new Decimal(2000) })

    await receivePurchaseOrder(
      VENUE_ID,
      PO_ID,
      { receivedDate: '2026-10-30T18:00:00.000Z', items: [{ purchaseOrderItemId: 'poi-1', quantityReceived: 1 }] } as any,
      STAFF_ID,
    )

    const { data } = prismaMock.rawMaterial.update.mock.calls[0][0] as any
    // (1000 × 0.0054 + 1000 × 0.00549) / 2000 = 0.005445, no (5.4 + 5.5) / 2000 = 0.00545
    expect(data.costPerUnit.toString()).toBe('0.005445')
    expect(data.avgCostPerUnit.toString()).toBe('0.005445')
    // …y la entrada del Historial vale lo que costó (1 kg a $5.49), no el lote redondeado × cantidad ($5.50): la corrección del
    // renglón usa el mismo precio, así que entrada y corrección cuadran (Codex D1 r1 #3).
    const { data: entrada } = prismaMock.rawMaterialMovement.create.mock.calls[0][0] as any
    expect(new Decimal(entrada.costImpact).toString()).toBe('5.49')
  })

  // Codex r8 #6 (hz:b269897f:D1): el POST escribía «Recibido 0.4 g» sin lote ni saldo (0.0004 kg se redondea a 0.000) y podía cerrar
  // la orden. Igual que la corrección del renglón (r6 #3): una entrega que al convertir queda en 0 no se guarda.
  it('🔴 POST /receive: 0.4 g de un insumo en kilos queda en 0 kg al convertir ⇒ 400 sin escribir nada', async () => {
    const orden = mockOrder()
    orden.items[0].rawMaterial = { ...mockRawMaterial(), unit: 'KILOGRAM' } as any
    prismaMock.purchaseOrder.findFirst.mockResolvedValue(orden)

    const error = await receivePurchaseOrder(
      VENUE_ID,
      PO_ID,
      { receivedDate: '2026-10-30T18:00:00.000Z', items: [{ purchaseOrderItemId: 'poi-1', quantityReceived: 0.4 }] } as any,
      STAFF_ID,
    ).catch(e => e)

    expect(error).toMatchObject({ statusCode: 400 })
    expect(error.message).toContain('es menos de lo que el inventario registra')
    expect(crearLoteEnTx).not.toHaveBeenCalled()
    expect(prismaMock.purchaseOrderItem.update).not.toHaveBeenCalled()
  })

  // Codex D1 código r2 #2: 1 onza son 28.3495 g y el lote guarda 28.350 g (3 decimales). La entrada vale lo pagado ($600), no precio
  // por gramo × 28.350 ($600.0106); la corrección del renglón resta también lo pagado (purchaseOrderItemStatus.service.test.ts).
  it('POST /receive valora la entrada de 1 oz a $600 en gramos por lo pagado, $600', async () => {
    prismaMock.$queryRaw.mockResolvedValue([{ currentStock: new Decimal(0), costPerUnit: new Decimal(0) }] as any)
    const orden = mockOrder()
    orden.items[0].unit = 'OUNCE' as any
    orden.items[0].unitPrice = new Decimal('600') as any
    orden.items[0].rawMaterial = { ...mockRawMaterial(), unit: 'GRAM' } as any
    prismaMock.purchaseOrder.findFirst.mockResolvedValue(orden)
    ;(crearLoteEnTx as jest.Mock).mockResolvedValue({ id: 'batch-1', batchNumber: 'B-1', costPerUnit: new Decimal('21.16439443') })
    prismaMock.rawMaterial.update.mockResolvedValue({ ...mockRawMaterial(), currentStock: new Decimal('28.350') })

    await receivePurchaseOrder(
      VENUE_ID,
      PO_ID,
      { receivedDate: '2026-10-30T18:00:00.000Z', items: [{ purchaseOrderItemId: 'poi-1', quantityReceived: 1 }] } as any,
      STAFF_ID,
    )

    const { data: entrada } = prismaMock.rawMaterialMovement.create.mock.calls[0][0] as any
    expect(new Decimal(entrada.costImpact).toDecimalPlaces(4).toString()).toBe('600')
  })
})
