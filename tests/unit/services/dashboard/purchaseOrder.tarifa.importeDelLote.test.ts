/**
 * «Lotes con importe», F1, T6 (hz:77bc0e80:D41): la tarifa del renglón de compra (R3) y la cantidad de cada entrega del POST
 * `/receive` (T6a). Con el interruptor prendido, un renglón que nace con la tarifa guarda su marca en su primera entrega y cada
 * entrega vale `centavos(total × Δ ÷ ordenado)`; el POST mide `Δ` contra la meta acumulada menos lo que ya traen sus lotes. Un
 * renglón con algo recibido antes y sin marca sigue la regla de hoy, en centavos. Apagado, ni se lee ni se escribe la marca.
 */
import { BatchStatus, PurchaseOrderItemStatus, Unit } from '@prisma/client'
import { Decimal } from '@prisma/client/runtime/library'
import { prismaMock } from '../../../__helpers__/setup'
import { applyItemReceiveStatusInTx, receivePurchaseOrder } from '@/services/dashboard/purchaseOrder.service'
import { crearLoteEnTx } from '@/services/dashboard/fifoBatch.service'
import { fijarInterruptorDeLotes } from '@/services/inventory/importeDelLote'

jest.mock('@/services/dashboard/fifoBatch.service', () => ({
  ...jest.requireActual('@/services/dashboard/fifoBatch.service'),
  crearLoteEnTx: jest.fn(),
}))

const VENUE_ID = 'venue-1'
const PO_ID = 'po-1'
const insumo = {
  id: 'rm-1',
  venueId: VENUE_ID,
  name: 'Harina',
  unit: Unit.KILOGRAM,
  currentStock: new Decimal(0),
  costPerUnit: new Decimal(200),
  perishable: false,
  shelfLifeDays: null,
}
/** 1 lb por $100 de un insumo en kilos: ordenado = 0.454 kg. */
const renglon = (o: Record<string, unknown> = {}) => ({
  id: 'poi-1',
  productId: null,
  product: null,
  rawMaterial: insumo,
  rawMaterialId: insumo.id,
  quantityOrdered: new Decimal(1),
  quantityReceived: new Decimal(0),
  unit: Unit.POUND,
  unitPrice: new Decimal(100),
  total: new Decimal(100),
  presentationFactor: null,
  ...o,
})
const orden = (item = renglon()) => ({ id: PO_ID, venueId: VENUE_ID, orderNumber: 'PO-001', status: 'CONFIRMED', items: [item] })

/** El POST `/receive`: `vigente` es lo que lee bajo el candado; `lotes`, lo que ya traen los lotes del renglón. */
function prepararPost(o: { vigente?: Decimal; marca?: boolean | null; lotes?: { n: number; suma: string }; item?: any } = {}) {
  const item = o.item ?? renglon()
  prismaMock.purchaseOrder.findFirst.mockResolvedValue(orden(item))
  prismaMock.purchaseOrder.findUnique.mockResolvedValue(orden(item))
  prismaMock.purchaseOrderItem.findFirst.mockResolvedValue({
    quantityReceived: o.vigente ?? new Decimal(0),
    quantityOrdered: item.quantityOrdered,
    valuedAtLineRate: o.marca ?? null,
    total: item.total,
  } as any)
  prismaMock.stockBatch.aggregate.mockResolvedValue({
    _sum: { initialQuantity: o.lotes ? new Decimal(o.lotes.suma) : null },
    _count: { _all: o.lotes?.n ?? 0 },
  } as any)
}
const recibirPost = (cantidad: number) =>
  receivePurchaseOrder(
    VENUE_ID,
    PO_ID,
    { receivedDate: new Date().toISOString(), items: [{ purchaseOrderItemId: 'poi-1', quantityReceived: cantidad }] } as any,
    'staff-1',
  )
const datosDelLote = () => (crearLoteEnTx as jest.Mock).mock.calls[0][2]
const movimiento = () => prismaMock.rawMaterialMovement.create.mock.calls[0][0].data as any
const datosDelRenglon = () => prismaMock.purchaseOrderItem.update.mock.calls[0][0].data as any

beforeEach(() => {
  jest.clearAllMocks()
  prismaMock.$transaction.mockImplementation(async (arg: any) => (typeof arg === 'function' ? arg(prismaMock) : Promise.all(arg)))
  prismaMock.$queryRaw.mockResolvedValue([] as any)
  prismaMock.purchaseOrder.update.mockResolvedValue({} as any)
  prismaMock.purchaseOrderItem.update.mockResolvedValue({} as any)
  prismaMock.purchaseOrderItem.findMany.mockResolvedValue([] as any)
  prismaMock.rawMaterial.update.mockResolvedValue({ ...insumo, currentStock: new Decimal(1) } as any)
  prismaMock.rawMaterialMovement.create.mockResolvedValue({} as any)
  prismaMock.stockBatch.create.mockResolvedValue({ id: 'lote-n', batchNumber: 'B-2' } as any)
  prismaMock.stockBatch.findFirst.mockResolvedValue(null)
  ;(crearLoteEnTx as jest.Mock).mockResolvedValue({ id: 'lote-1', batchNumber: 'B-1', costPerUnit: new Decimal('220.26') })
})
afterEach(() => fijarInterruptorDeLotes(null))

describe('POST /receive (E8) · T6a', () => {
  it('apagado: ni lee la marca ni los lotes, y la entrega vale como hoy (1 lb a $100 → $100.00, no $100.0899)', async () => {
    prepararPost()

    await recibirPost(1)

    expect(prismaMock.stockBatch.aggregate).not.toHaveBeenCalled()
    expect(datosDelRenglon()).not.toHaveProperty('valuedAtLineRate')
    expect(datosDelLote().importe).toBeUndefined()
    expect(new Decimal(movimiento().costImpact).toFixed(2)).toBe('100.00')
    expect(new Decimal(movimiento().quantity).toString()).toBe('0.453592') // hoy: 1 lb = 0.453592 kg, sin redondear
  })

  it('prendido, primera entrega: marca el renglón y vale la tarifa (0.454 kg por $100.00)', async () => {
    fijarInterruptorDeLotes(new Date())
    prepararPost()

    await recibirPost(1)

    expect(datosDelRenglon().valuedAtLineRate).toBe(true)
    expect(datosDelLote().quantity).toBe(0.454)
    expect(datosDelLote().unit).toBe(Unit.KILOGRAM)
    expect(new Decimal(datosDelLote().importe).toFixed(2)).toBe('100.00')
    expect(new Decimal(movimiento().quantity).toString()).toBe('0.454')
    expect(new Decimal(movimiento().costImpact).toFixed(2)).toBe('100.00')
    expect(prismaMock.rawMaterial.update.mock.calls[0][0].data.currentStock).toEqual({ increment: new Decimal('0.454') })
  })

  it('prendido, con la marca: la meta acumulada menos los lotes (0.2 lb → 0.091 − 0.045 = 0.046 kg por $10.13)', async () => {
    fijarInterruptorDeLotes(new Date())
    prepararPost({ vigente: new Decimal('0.1'), marca: true, lotes: { n: 1, suma: '0.045' } })

    await recibirPost(0.1)

    expect(datosDelRenglon()).not.toHaveProperty('valuedAtLineRate') // ya tenía su marca
    expect(datosDelLote().quantity).toBe(0.046)
    expect(new Decimal(datosDelLote().importe).toFixed(2)).toBe('10.13')
    expect(new Decimal(movimiento().costImpact).toFixed(2)).toBe('10.13')
  })

  it('prendido, Δ = 0 (la meta no mueve los gramos guardados): sube lo recibido, sin lote, sin movimiento y sin saldo', async () => {
    fijarInterruptorDeLotes(new Date())
    const item = renglon({ unit: Unit.MILLIGRAM, quantityOrdered: new Decimal(3000), total: new Decimal(3) })
    prepararPost({ item, vigente: new Decimal(600), marca: true, lotes: { n: 1, suma: '0.001' } })

    await recibirPost(600)

    expect(datosDelRenglon().quantityReceived).toEqual(new Decimal(1200))
    expect(crearLoteEnTx).not.toHaveBeenCalled()
    expect(prismaMock.rawMaterialMovement.create).not.toHaveBeenCalled()
    expect(prismaMock.rawMaterial.update).not.toHaveBeenCalled()
  })

  it('prendido, Δ negativo (los lotes traen más que la meta): 409 sin tocar la existencia', async () => {
    fijarInterruptorDeLotes(new Date())
    prepararPost({ vigente: new Decimal('0.1'), marca: true, lotes: { n: 1, suma: '0.2' } })

    await expect(recibirPost(0.1)).rejects.toMatchObject({ statusCode: 409 })
    expect(prismaMock.purchaseOrderItem.update).not.toHaveBeenCalled()
    expect(crearLoteEnTx).not.toHaveBeenCalled()
    expect(prismaMock.rawMaterial.update).not.toHaveBeenCalled()
  })

  it('prendido, total negativo (orden de antes de T0b): 400 sin tocar la existencia', async () => {
    fijarInterruptorDeLotes(new Date())
    prepararPost({ item: renglon({ total: new Decimal(-5) }) })

    await expect(recibirPost(1)).rejects.toMatchObject({ statusCode: 400 })
    expect(prismaMock.purchaseOrderItem.update).not.toHaveBeenCalled()
    expect(crearLoteEnTx).not.toHaveBeenCalled()
  })

  it('prendido, renglón con algo recibido antes y sin marca: regla de hoy (cada entrega sola) en centavos, sin marcar', async () => {
    fijarInterruptorDeLotes(new Date())
    prepararPost({ vigente: new Decimal('0.001'), marca: null, lotes: { n: 0, suma: '0' } })

    await recibirPost(0.999)

    expect(datosDelRenglon()).not.toHaveProperty('valuedAtLineRate')
    // hoy: 0.999 lb = 0.453138408 kg (sin redondear), a $100 / 0.453592 kg = $99.90
    expect(new Decimal(movimiento().quantity).toString()).toBe('0.453138408')
    expect(new Decimal(datosDelLote().importe).toFixed(2)).toBe('99.90')
    expect(new Decimal(movimiento().costImpact).toFixed(2)).toBe('99.90')
  })

  it('la entrega que sola convierte a 0.000 sigue en 400, apagado y prendido (ajuste 2)', async () => {
    const item = renglon({ unit: Unit.MILLIGRAM, quantityOrdered: new Decimal(3000), total: new Decimal(3) })
    prepararPost({ item })
    await expect(recibirPost(400)).rejects.toMatchObject({ statusCode: 400 })
    fijarInterruptorDeLotes(new Date())
    prepararPost({ item })
    await expect(recibirPost(400)).rejects.toMatchObject({ statusCode: 400 })
    expect(crearLoteEnTx).not.toHaveBeenCalled()
  })
})

describe('corrección del renglón (E9) · applyItemReceiveStatusInTx', () => {
  /** El renglón que lee la corrección; la marca va en la misma fila (la lectura aparte de la marca la toma de ahí). */
  const renglonDeCorreccion = (o: Record<string, unknown> = {}) => ({
    ...renglon(),
    receiveStatus: PurchaseOrderItemStatus.PENDING,
    notes: null,
    batches: [],
    valuedAtLineRate: null,
    purchaseOrder: { id: PO_ID, orderNumber: 'PO-001', status: 'CONFIRMED', autoGenerated: false, invoices: [] },
    ...o,
  })
  const corregir = (cantidad: number, prendido: boolean) =>
    applyItemReceiveStatusInTx(
      prismaMock as any,
      VENUE_ID,
      PO_ID,
      'poi-1',
      { receiveStatus: PurchaseOrderItemStatus.RECEIVED, quantityReceived: cantidad } as any,
      'staff-1',
      [],
      new Set(),
      prendido,
    )
  const lote = () => prismaMock.stockBatch.create.mock.calls[0][0].data as any

  it('apagado: el lote nace sin importe, sin marca, y el movimiento lleva el costo de hoy', async () => {
    prismaMock.purchaseOrderItem.findFirst.mockResolvedValue(renglonDeCorreccion() as any)

    await corregir(1, false)

    expect(lote()).not.toHaveProperty('remainingValue')
    expect(datosDelRenglon()).not.toHaveProperty('valuedAtLineRate')
    expect(new Decimal(movimiento().costImpact).toFixed(4)).toBe('100.0000')
    // la marca ni se lee: sólo la lectura del renglón (y su relectura al ampliar)
    expect(prismaMock.purchaseOrderItem.findFirst.mock.calls.every((c: unknown[]) => !(c[0] as any).select)).toBe(true)
  })

  it('prendido, primera entrega: marca el renglón, el lote nace con el importe de la tarifa y el movimiento lo lleva', async () => {
    prismaMock.purchaseOrderItem.findFirst.mockResolvedValue(renglonDeCorreccion() as any)

    await corregir(1, true)

    expect(datosDelRenglon().valuedAtLineRate).toBe(true)
    expect(new Decimal(lote().initialQuantity).toString()).toBe('0.454')
    expect(new Decimal(lote().remainingValue).toFixed(2)).toBe('100.00')
    expect(new Decimal(lote().costPerUnit).toString()).toBe('220.26431718')
    expect(new Decimal(movimiento().costImpact).toFixed(2)).toBe('100.00')
  })

  it('prendido, con la marca: corregir de 10 lb a 11 lb vale sólo su entrega (0.454 kg por $100.08)', async () => {
    prismaMock.purchaseOrderItem.findFirst.mockResolvedValue(
      renglonDeCorreccion({
        quantityOrdered: new Decimal(11),
        total: new Decimal(1100),
        quantityReceived: new Decimal(10),
        receiveStatus: PurchaseOrderItemStatus.RECEIVED,
        valuedAtLineRate: true,
        batches: [
          {
            id: 'lote-1',
            status: BatchStatus.ACTIVE,
            initialQuantity: new Decimal('4.536'),
            remainingQuantity: new Decimal('4.536'),
            receivedDate: new Date('2026-12-01'),
          },
        ],
      }) as any,
    )

    await corregir(11, true)

    expect(datosDelRenglon()).not.toHaveProperty('valuedAtLineRate')
    expect(new Decimal(lote().initialQuantity).toString()).toBe('0.454')
    expect(new Decimal(lote().remainingValue).toFixed(2)).toBe('100.08')
    expect(new Decimal(movimiento().costImpact).toFixed(2)).toBe('100.08')
  })

  it('prendido, renglón con lotes y sin marca: regla de hoy en centavos, sin marcar', async () => {
    prismaMock.purchaseOrderItem.findFirst.mockResolvedValue(
      renglonDeCorreccion({
        quantityOrdered: new Decimal(3),
        total: new Decimal('1300'),
        unit: Unit.KILOGRAM,
        unitPrice: new Decimal('411.5233'),
        quantityReceived: new Decimal(1),
        receiveStatus: PurchaseOrderItemStatus.RECEIVED,
        batches: [
          {
            id: 'lote-1',
            status: BatchStatus.ACTIVE,
            initialQuantity: new Decimal(1),
            remainingQuantity: new Decimal(1),
            receivedDate: new Date('2026-12-01'),
          },
        ],
      }) as any,
    )

    await corregir(3, true)

    expect(datosDelRenglon()).not.toHaveProperty('valuedAtLineRate')
    // hoy: 411.5233 × 2 = 823.0466 → $823.05; la tarifa daría 1300 × 2 ÷ 3 = $866.67: el total no decide, decide el precio
    expect(new Decimal(lote().remainingValue).toFixed(2)).toBe('823.05')
    expect(new Decimal(movimiento().costImpact).toFixed(2)).toBe('823.05')
  })

  it('prendido, total negativo: 400 sin tocar la existencia', async () => {
    prismaMock.purchaseOrderItem.findFirst.mockResolvedValue(renglonDeCorreccion({ total: new Decimal(-1) }) as any)

    await expect(corregir(1, true)).rejects.toMatchObject({ statusCode: 400 })
    expect(prismaMock.stockBatch.create).not.toHaveBeenCalled()
    expect(prismaMock.rawMaterial.update).not.toHaveBeenCalled()
  })

  it('prendido, la entrega que no mueve los gramos guardados sigue en 400 (ajuste 2)', async () => {
    prismaMock.purchaseOrderItem.findFirst.mockResolvedValue(
      renglonDeCorreccion({ unit: Unit.MILLIGRAM, quantityOrdered: new Decimal(3000), total: new Decimal(3) }) as any,
    )

    await expect(corregir(400, true)).rejects.toMatchObject({ statusCode: 400 })
    expect(prismaMock.stockBatch.create).not.toHaveBeenCalled()
  })
})
