/**
 * «Lotes con importe», F1 (hz:77bc0e80:D41), E19: cancelar una venta regresa lo que salió.
 *
 * Prendido (T8a), lo que regresa vale `I` = Σ de lo que esas salidas tomaron (su `costImpact`; una de un lote sin él, `cantidad ×
 * costo vigente` del insumo, como E20; una sin lote y sin él, $0; a centavos); se reparte con R2
 * usando lo que pagó deuda con el saldo de ANTES de regresar: sólo `valorDelLote` va al lote (el de origen o uno nuevo) y el
 * movimiento lleva `+I`. A un lote retenido le suma `I` entero (sin deuda) y su movimiento sigue en 0 sin importe.
 *
 * Apagado, como hoy: mismo SQL, mismo `data` y sin importe en el movimiento.
 *
 * En los dos modos el costo del insumo no se toca: la venta no lo movió (hz:nube0000:na8087e3).
 */
import { BatchStatus, Prisma } from '@prisma/client'
import { prismaMock } from '../../../__helpers__/setup'
import { reverseSalePosting } from '@/services/inventory/reverseSalePosting.service'
import { crearLoteEnTx } from '@/services/dashboard/fifoBatch.service'
import { fijarInterruptorDeLotes } from '@/services/inventory/importeDelLote'

jest.mock('@/services/dashboard/fifoBatch.service', () => ({
  ...jest.requireActual('@/services/dashboard/fifoBatch.service'),
  crearLoteEnTx: jest.fn(),
}))

const D = (v: Prisma.Decimal.Value) => new Prisma.Decimal(v)
const cancelar = () => reverseSalePosting({ venueId: 'v1', orderId: 'o1', reason: 'cancelado' })
const datosDelLote = () => (crearLoteEnTx as jest.Mock).mock.calls[0][2]
const movimiento = () => prismaMock.rawMaterialMovement.create.mock.calls[0][0].data as Record<string, unknown>
/** El SQL completo de una llamada a `$queryRaw` (texto y fragmentos), para ver qué columnas lee. */
const sqlDe = (llamada: number) => JSON.stringify(prismaMock.$queryRaw.mock.calls[llamada])

type Salida = { quantity: Prisma.Decimal; rawMaterialId: string; batchId: string | null; unit: string; costImpact: Prisma.Decimal | null }

function venta(salidas: Salida[]) {
  prismaMock.rawMaterialMovement.findMany.mockResolvedValue(salidas as never)
}

beforeEach(() => {
  jest.clearAllMocks()
  prismaMock.$transaction.mockImplementation((async (cb: (tx: typeof prismaMock) => unknown) => cb(prismaMock)) as never)
  // Candado del vale SALE (aplicado); los demás `$queryRaw` los fija cada prueba.
  prismaMock.$queryRaw.mockResolvedValueOnce([{ id: 'p1', status: 'APPLIED' }] as never)
  prismaMock.inventoryPosting.findFirst.mockResolvedValue(null)
  prismaMock.inventoryPosting.findUnique.mockResolvedValue({ id: 'p1', lines: [{ id: 'l1' }] } as never)
  prismaMock.inventoryMovement.findMany.mockResolvedValue([])
  prismaMock.inventoryPosting.create.mockResolvedValue({ id: 'rev' } as never)
  prismaMock.rawMaterialMovement.create.mockResolvedValue({} as never)
  prismaMock.inventoryPostingLine.create.mockResolvedValue({} as never)
  prismaMock.stockBatch.update.mockResolvedValue({} as never)
  prismaMock.rawMaterial.findUniqueOrThrow.mockResolvedValue({ negativeStockQuantity: null, negativeStockValue: null } as never)
  ;(crearLoteEnTx as jest.Mock).mockResolvedValue({ id: 'lote-nuevo' })
})
afterEach(() => fijarInterruptorDeLotes(null))

describe('sin lote (lo que salió en negativo, D14), ya sin deuda', () => {
  beforeEach(() => {
    // Restó 3 piezas SIN lote, valuadas en $1.50 (el vigente × cantidad daría $1.01); el saldo pasa de 2 a 5 y las 3 van a un
    // lote nuevo.
    venta([{ quantity: D(-3), rawMaterialId: 'rm-1', batchId: null, unit: 'PIECE', costImpact: D('-1.50') }])
    prismaMock.rawMaterial.update.mockResolvedValue({
      currentStock: D(5),
      costPerUnit: D('0.335'),
      producedInHouse: false,
    } as never)
  })

  it('apagado: el lote nuevo no recibe nada nuevo, el movimiento sigue sin costImpact y el costo no se toca', async () => {
    await cancelar()

    expect(datosDelLote().prendido).toBe(false) // la lectura de quien llama baja siempre, también apagado
    expect(datosDelLote().importe).toBeUndefined()
    expect(movimiento()).not.toHaveProperty('costImpact')
    expect(movimiento().batchId).toBe('lote-nuevo')
    expect(prismaMock.rawMaterial.update).toHaveBeenCalledTimes(1) // sólo el saldo
  })

  it('prendido: el lote nuevo vale lo que salió ($1.50, no el vigente × cantidad = $1.01) y el movimiento lleva +$1.50', async () => {
    fijarInterruptorDeLotes(new Date())

    await cancelar()

    expect(datosDelLote().prendido).toBe(true)
    expect(D(datosDelLote().importe).toString()).toBe('1.5')
    expect(D(movimiento().costImpact as Prisma.Decimal).toString()).toBe('1.5')
  })

  it('prendido: el costo del insumo ($0.335) tampoco se toca, aunque lo que regresa valga otra cosa ($0.50 por pieza)', async () => {
    fijarInterruptorDeLotes(new Date())

    await cancelar()

    expect(prismaMock.rawMaterial.update.mock.calls.map((llamada: any[]) => llamada[0].data)).toEqual([
      { currentStock: { increment: D(3) } },
    ])
  })
})

describe('caso exacto de la deuda: 2 kg sin existencia a $20, repuesto 1 kg (saldo −1)', () => {
  beforeEach(() => {
    venta([{ quantity: D(-2), rawMaterialId: 'rm-1', batchId: null, unit: 'KILOGRAM', costImpact: D('-20.00') }])
    // −1 + 2 = 1: 1 kg paga deuda y 1 kg va a un lote nuevo.
    prismaMock.rawMaterial.update.mockResolvedValue({ currentStock: D(1), costPerUnit: D(10), producedInHouse: false } as never)
  })

  it('prendido: $10 pagan deuda y $10 van al lote; el movimiento lleva los $20', async () => {
    fijarInterruptorDeLotes(new Date())

    await cancelar()

    expect(datosDelLote().quantity).toBe(1)
    expect(D(datosDelLote().importe).toString()).toBe('10')
    expect(D(movimiento().costImpact as Prisma.Decimal).toString()).toBe('20')
  })

  it('apagado: igual que hoy, sin importe', async () => {
    await cancelar()

    expect(datosDelLote().quantity).toBe(1)
    expect(datosDelLote().importe).toBeUndefined()
    expect(movimiento()).not.toHaveProperty('costImpact')
  })
})

it('prendido, con el saldo en −2: todo paga deuda, no se crea lote y el movimiento lleva los $20 sin lote', async () => {
  venta([{ quantity: D(-2), rawMaterialId: 'rm-1', batchId: null, unit: 'KILOGRAM', costImpact: D('-20.00') }])
  prismaMock.rawMaterial.update.mockResolvedValue({ currentStock: D(0), costPerUnit: D(10), producedInHouse: false } as never)
  fijarInterruptorDeLotes(new Date())

  await cancelar()

  expect(crearLoteEnTx).not.toHaveBeenCalled()
  expect(movimiento().batchId).toBeNull()
  expect(D(movimiento().costImpact as Prisma.Decimal).toString()).toBe('20')
  // El saldo y lo que se debe (hz:77bc0e80:D41); el costo del insumo no se toca.
  expect(prismaMock.rawMaterial.update.mock.calls.map((llamada: any[]) => Object.keys(llamada[0].data))).toEqual([
    ['currentStock'],
    ['negativeStockQuantity', 'negativeStockValue'],
  ])
})

describe('al lote de origen', () => {
  const lote = (status: BatchStatus, remainingValue: string | null) => ({
    id: 'lote-a',
    status,
    expirationDate: null,
    batchNumber: 'L-1',
    remainingQuantity: D(3),
    costPerUnit: D(5),
    remainingValue: remainingValue === null ? null : D(remainingValue),
  })

  beforeEach(() => {
    prismaMock.$queryRaw.mockResolvedValueOnce([]) // su lote no es de una producción deshecha
    // Salieron 2 kg del lote A por $10.00 (dos líneas de la venta: 1.5 kg por $7.50 y 0.5 kg por $2.50).
    venta([
      { quantity: D('-1.5'), rawMaterialId: 'rm-1', batchId: 'lote-a', unit: 'KILOGRAM', costImpact: D('-7.50') },
      { quantity: D('-0.5'), rawMaterialId: 'rm-1', batchId: 'lote-a', unit: 'KILOGRAM', costImpact: D('-2.50') },
    ])
  })

  it('apagado: el candado del lote lee lo de hoy y el lote recibe sólo la cantidad', async () => {
    prismaMock.$queryRaw.mockResolvedValueOnce([lote(BatchStatus.ACTIVE, null)] as never)
    prismaMock.rawMaterial.update.mockResolvedValue({ currentStock: D(5), costPerUnit: D(5), producedInHouse: false } as never)

    await cancelar()

    expect(sqlDe(2)).not.toContain('remainingValue')
    expect(prismaMock.stockBatch.update.mock.calls[0][0].data).toEqual({
      remainingQuantity: { increment: D(2) },
      status: BatchStatus.ACTIVE,
      depletedAt: null,
    })
    expect(movimiento()).not.toHaveProperty('costImpact')
  })

  it('prendido, con deuda de 1 kg: $5 pagan deuda, $5 se suman al lote ($15 → $20) y el movimiento lleva +$10', async () => {
    fijarInterruptorDeLotes(new Date())
    prismaMock.$queryRaw.mockResolvedValueOnce([lote(BatchStatus.ACTIVE, '15.00')] as never)
    // −1 + 2 = 1: paga 1 kg de deuda y regresa 1 kg al lote.
    prismaMock.rawMaterial.update.mockResolvedValue({ currentStock: D(1), costPerUnit: D(5), producedInHouse: false } as never)

    await cancelar()

    expect(sqlDe(2)).toContain('remainingValue')
    const datos = prismaMock.stockBatch.update.mock.calls[0][0].data
    expect(datos.remainingQuantity).toEqual({ increment: D(1) })
    expect(D(datos.remainingValue as Prisma.Decimal).toString()).toBe('20')
    expect(D(movimiento().costImpact as Prisma.Decimal).toString()).toBe('10')
    expect(movimiento().batchId).toBe('lote-a')
  })

  it('prendido, lote nacido apagado (importe nulo): parte de su importe inicial (3 × $5 = $15)', async () => {
    fijarInterruptorDeLotes(new Date())
    prismaMock.$queryRaw.mockResolvedValueOnce([lote(BatchStatus.DEPLETED, null)] as never)
    prismaMock.rawMaterial.update.mockResolvedValue({ currentStock: D(5), costPerUnit: D(5), producedInHouse: false } as never)

    await cancelar()

    expect(D(prismaMock.stockBatch.update.mock.calls[0][0].data.remainingValue as Prisma.Decimal).toString()).toBe('25')
  })

  it('prendido, lote RETENIDO: suma los $10 enteros a su importe y el movimiento sigue en 0 sin importe', async () => {
    fijarInterruptorDeLotes(new Date())
    prismaMock.$queryRaw
      .mockResolvedValueOnce([lote(BatchStatus.QUARANTINED, '4.00')] as never)
      .mockResolvedValueOnce([{ currentStock: D(0), costPerUnit: D(5) }] as never)

    await cancelar()

    // La cantidad, con el lote y nombrando el importe que ya tenía (la base rechaza una cantidad sin importe, F1b); lo que suma,
    // después, con el insumo ya bloqueado (su candado trae el costo vigente).
    expect(prismaMock.stockBatch.update.mock.calls[0][0].data).toEqual({ remainingQuantity: { increment: D(2) }, remainingValue: D(4) })
    expect(sqlDe(3)).toContain('costPerUnit')
    const valor = prismaMock.stockBatch.update.mock.calls[1][0]
    expect(valor.where).toEqual({ id: 'lote-a' })
    expect(D(valor.data.remainingValue as Prisma.Decimal).toString()).toBe('14')
    expect(D(movimiento().quantity as Prisma.Decimal).toString()).toBe('0')
    expect(movimiento()).not.toHaveProperty('costImpact')
    expect(prismaMock.rawMaterial.update).not.toHaveBeenCalled()
  })

  it('apagado, lote RETENIDO: sólo la cantidad, como hoy', async () => {
    prismaMock.$queryRaw
      .mockResolvedValueOnce([lote(BatchStatus.QUARANTINED, null)] as never)
      .mockResolvedValueOnce([{ currentStock: D(0) }] as never)

    await cancelar()

    expect(sqlDe(3)).not.toContain('costPerUnit')
    expect(prismaMock.stockBatch.update).toHaveBeenCalledTimes(1)
    expect(prismaMock.stockBatch.update.mock.calls[0][0].data).toEqual({ remainingQuantity: { increment: D(2) } })
  })

  it('prendido, lote RETENIDO con una salida sin costo guardado: ésa vale 0.5 kg × $6 vigente ($7.50 + $3 = $10.50)', async () => {
    venta([
      { quantity: D('-1.5'), rawMaterialId: 'rm-1', batchId: 'lote-a', unit: 'KILOGRAM', costImpact: D('-7.50') },
      { quantity: D('-0.5'), rawMaterialId: 'rm-1', batchId: 'lote-a', unit: 'KILOGRAM', costImpact: null },
    ])
    fijarInterruptorDeLotes(new Date())
    prismaMock.$queryRaw
      .mockResolvedValueOnce([lote(BatchStatus.QUARANTINED, '4.00')] as never)
      .mockResolvedValueOnce([{ currentStock: D(0), costPerUnit: D(6) }] as never)

    await cancelar()

    expect(D(prismaMock.stockBatch.update.mock.calls[1][0].data.remainingValue as Prisma.Decimal).toString()).toBe('14.5')
  })

  it('prendido, lote nacido apagado que el candado trajo sin su cantidad: truena, no inventa $0', async () => {
    fijarInterruptorDeLotes(new Date())
    const sinCantidad: Partial<ReturnType<typeof lote>> = lote(BatchStatus.ACTIVE, null)
    delete sinCantidad.remainingQuantity
    prismaMock.$queryRaw.mockResolvedValueOnce([sinCantidad] as never)
    prismaMock.rawMaterial.update.mockResolvedValue({ currentStock: D(5), costPerUnit: D(5), producedInHouse: false } as never)

    await expect(cancelar()).rejects.toThrow('se leyó sin su cantidad o su costo')
    expect(prismaMock.stockBatch.update).not.toHaveBeenCalled()
  })
})

describe('R21: salidas de un lote sin costo guardado valen cantidad × costo vigente (como E20)', () => {
  const deLote = (quantity: number, costImpact: Prisma.Decimal | null): Salida => ({
    quantity: D(quantity),
    rawMaterialId: 'rm-1',
    batchId: 'lote-a',
    unit: 'PIECE',
    costImpact,
  })
  const importeDelLote = () => D(prismaMock.stockBatch.update.mock.calls[0][0].data.remainingValue as Prisma.Decimal).toString()

  beforeEach(() => {
    prismaMock.$queryRaw.mockResolvedValueOnce([]) // su lote no es de una producción deshecha
    prismaMock.$queryRaw.mockResolvedValueOnce([
      {
        id: 'lote-a',
        status: BatchStatus.ACTIVE,
        expirationDate: null,
        batchNumber: 'L-1',
        remainingQuantity: D(3),
        costPerUnit: D(5),
        remainingValue: D(15),
      },
    ] as never)
    prismaMock.rawMaterial.update.mockResolvedValue({ currentStock: D(8), costPerUnit: D('0.335'), producedInHouse: false } as never)
  })

  it('prendido, mezcla en el mismo grupo: $1.50 guardados + 2 × $0.335 = $2.17 al lote ($15 → $17.17) y al movimiento', async () => {
    venta([deLote(-3, D('-1.50')), deLote(-2, null)])
    fijarInterruptorDeLotes(new Date())

    await cancelar()

    expect(importeDelLote()).toBe('17.17')
    expect(D(movimiento().costImpact as Prisma.Decimal).toString()).toBe('2.17')
  })

  it('prendido, todas sin costo: 3 × $0.335 = $1.005 → $1.01', async () => {
    venta([deLote(-3, null)])
    fijarInterruptorDeLotes(new Date())

    await cancelar()

    expect(importeDelLote()).toBe('16.01')
    expect(D(movimiento().costImpact as Prisma.Decimal).toString()).toBe('1.01')
  })
})

describe('sin lote y sin costo guardado (se vendió sin existencia un insumo sin costo)', () => {
  beforeEach(() => {
    venta([{ quantity: D(-3), rawMaterialId: 'rm-1', batchId: null, unit: 'PIECE', costImpact: null }])
    prismaMock.rawMaterial.update.mockResolvedValue({ currentStock: D(5), costPerUnit: D('0.335'), producedInHouse: false } as never)
  })

  // hz:77bc0e80:D41: el costo de ventas no la contó; regresarla al costo de hoy crearía dinero que nadie pagó.
  it('🔴 prendido: regresa a $0', async () => {
    fijarInterruptorDeLotes(new Date())

    await cancelar()

    expect(datosDelLote().quantity).toBe(3)
    expect(D(datosDelLote().importe).toString()).toBe('0')
    expect(D(movimiento().costImpact as Prisma.Decimal).toString()).toBe('0')
  })

  it('apagado: como hoy, sin importe', async () => {
    await cancelar()

    expect(datosDelLote().importe).toBeUndefined()
    expect(movimiento()).not.toHaveProperty('costImpact')
  })
})
