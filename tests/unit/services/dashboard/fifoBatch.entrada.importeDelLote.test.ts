/**
 * «Lotes con importe», F1, T5 (hz:77bc0e80:D41): todo lote que NACE (`crearLoteEnTx` y `createStockBatch`) recibe su importe con
 * el interruptor prendido, y nace exactamente como hoy apagado.
 *
 *  - apagado: el mismo `data` de hoy (sin la columna nueva, costo por unidad normalizado como siempre) y las mismas consultas;
 *  - prendido: el importe es obligatorio; el lote guarda `I − valorPagado` (R2 con lo que `pagarDeudaAlEntrar` se llevó a la deuda),
 *    muestra `I ÷ Q` a los decimales de D1 (o el costo vigente del insumo si eso no cabe) y la función devuelve `valorPagado`.
 */
import { Decimal } from '@prisma/client/runtime/library'
import { BatchStatus } from '@prisma/client'

import { crearLoteEnTx, createStockBatch } from '@/services/dashboard/fifoBatch.service'
import { fijarInterruptorDeLotes } from '@/services/inventory/importeDelLote'

jest.mock('@/utils/prismaClient', () => ({ __esModule: true, default: { $transaction: jest.fn() } }))
jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))
jest.mock('@/config/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }))

const VENUE = 'venue-1'
const RM = 'rm-1'
const D = (v: Decimal.Value) => new Decimal(v)

function armarTx(saldo: Decimal.Value, costoVigente: Decimal.Value = '2.5', unidad = 'GRAM') {
  const insumo = { id: RM, venueId: VENUE, name: 'Harina', unit: unidad, currentStock: D(999), costPerUnit: D(costoVigente) }
  return {
    rawMaterial: {
      findFirst: jest.fn().mockResolvedValue(insumo),
      findUniqueOrThrow: jest.fn().mockResolvedValue({ negativeStockQuantity: null, negativeStockValue: null }),
      update: jest.fn(),
    },
    stockBatch: {
      findFirst: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockImplementation(({ data }: any) => Promise.resolve({ id: 'lote-nuevo', batchNumber: 'B-1', ...data })),
    },
    $queryRaw: jest.fn().mockResolvedValue([{ currentStock: D(saldo) }]),
  }
}
type Tx = ReturnType<typeof armarTx>
const creado = (tx: Tx) => tx.stockBatch.create.mock.calls[0][0].data
const entrada = { quantity: 10, unit: 'GRAM' as any, costPerUnit: 3, receivedDate: new Date() }
// `crearLoteEnTx` ya no lee el interruptor: recibe la lectura de quien llama (`createStockBatch` sí la toma si no viene).
const apagada = { ...entrada, prendido: false }
const prendida = { ...entrada, prendido: true }

describe('apagado: el lote nace exactamente como hoy', () => {
  it('mismo `data` (sin `remainingValue`), mismas consultas y sin `valorPagado`', async () => {
    const tx = armarTx(4)

    const lote = await crearLoteEnTx(VENUE, RM, apagada, tx as any)

    const data = creado(tx)
    expect(data).not.toHaveProperty('remainingValue')
    expect(Object.keys(data).sort()).toEqual(
      [
        'venueId',
        'rawMaterialId',
        'purchaseOrderItemId',
        'batchNumber',
        'initialQuantity',
        'remainingQuantity',
        'unit',
        'costPerUnit',
        'receivedDate',
        'expirationDate',
        'status',
        'depletedAt',
      ].sort(),
    )
    expect(D(data.costPerUnit).toString()).toBe('3')
    expect(D(data.remainingQuantity).toNumber()).toBe(10)
    expect(tx.$queryRaw).toHaveBeenCalledTimes(1)
    expect(tx.rawMaterial.findFirst).toHaveBeenCalledTimes(1)
    expect(tx.stockBatch.findFirst).toHaveBeenCalledTimes(1)
    expect(lote).not.toHaveProperty('valorPagado')
  })

  it('costo por unidad normalizado como hoy (1 KG a $10 en un insumo en gramos = $0.01 el gramo), sin importe', async () => {
    const tx = armarTx(0)

    await crearLoteEnTx(VENUE, RM, { ...apagada, quantity: 1, unit: 'KILOGRAM' as any, costPerUnit: 10 }, tx as any)

    expect(D(creado(tx).costPerUnit).toString()).toBe('0.01')
    expect(creado(tx)).not.toHaveProperty('remainingValue')
  })

  it('con deuda, igual que hoy: sólo cantidades, ningún importe', async () => {
    const tx = armarTx(-2)

    await crearLoteEnTx(VENUE, RM, apagada, tx as any)

    expect(D(creado(tx).remainingQuantity).toNumber()).toBe(8)
    expect(creado(tx)).not.toHaveProperty('remainingValue')
  })
})

describe('prendido: el lote nace con su importe (R2)', () => {
  beforeEach(() => fijarInterruptorDeLotes(new Date()))
  afterEach(() => fijarInterruptorDeLotes(null))

  it('sin deuda: guarda todo el importe, muestra I ÷ Q y no pagó nada', async () => {
    const tx = armarTx(4)

    const lote: any = await crearLoteEnTx(VENUE, RM, { ...prendida, importe: D('31.00') }, tx as any)

    expect(D(creado(tx).remainingValue).toString()).toBe('31')
    expect(D(creado(tx).costPerUnit).toString()).toBe('3.1')
    expect(D(lote.valorPagado).toString()).toBe('0')
  })

  it('el costo que se muestra va a los decimales de D1 (8), mitad hacia arriba: $10.00 ÷ 3 = 3.33333333', async () => {
    const tx = armarTx(0)

    await crearLoteEnTx(VENUE, RM, { ...prendida, quantity: 3, importe: D('10.00') }, tx as any)

    expect(D(creado(tx).costPerUnit).toString()).toBe('3.33333333')
    expect(D(creado(tx).remainingValue).toString()).toBe('10')
  })

  it('el costo mostrado sale del importe, no del costo que trae quien llama', async () => {
    const tx = armarTx(0)

    await crearLoteEnTx(VENUE, RM, { ...prendida, quantity: 4, costPerUnit: 999, importe: D('10.00') }, tx as any)

    expect(D(creado(tx).costPerUnit).toString()).toBe('2.5')
  })

  it('con deuda parcial: la deuda se lleva su parte del importe y el lote queda con el resto (saldo −2, entra 10 por $30.00)', async () => {
    const tx = armarTx(-2)

    const lote: any = await crearLoteEnTx(VENUE, RM, { ...prendida, importe: D('30.00') }, tx as any)

    expect(D(creado(tx).remainingQuantity).toNumber()).toBe(8)
    expect(D(creado(tx).initialQuantity).toNumber()).toBe(10)
    expect(D(lote.valorPagado).toString()).toBe('6')
    expect(D(creado(tx).remainingValue).toString()).toBe('24')
    // I1: lo que pagó la deuda + lo que queda en el lote = el importe que entró, al centavo.
    expect(D(lote.valorPagado).add(creado(tx).remainingValue).toString()).toBe('30')
    expect(D(creado(tx).costPerUnit).toString()).toBe('3')
  })

  it('con deuda que se come todo el lote: todo el importe va a la deuda y el lote nace agotado con importe 0 (I2)', async () => {
    const tx = armarTx(-5)

    const lote: any = await crearLoteEnTx(VENUE, RM, { ...prendida, quantity: 3, importe: D('10.00') }, tx as any)

    expect(D(lote.valorPagado).toString()).toBe('10')
    expect(D(creado(tx).remainingValue).toString()).toBe('0')
    expect(D(creado(tx).remainingQuantity).toNumber()).toBe(0)
    expect(creado(tx).status).toBe(BatchStatus.DEPLETED)
  })

  it('el reparto con deuda redondea a centavos y suma exacto (saldo −1, entran 3 por $10.00 → $3.33 a la deuda, $6.67 al lote)', async () => {
    const tx = armarTx(-1)

    const lote: any = await crearLoteEnTx(VENUE, RM, { ...prendida, quantity: 3, importe: D('10.00') }, tx as any)

    expect(D(lote.valorPagado).toString()).toBe('3.33')
    expect(D(creado(tx).remainingValue).toString()).toBe('6.67')
  })

  it('en otra unidad: el costo mostrado es por unidad del insumo (1 KG por $50.00 en un insumo en gramos = $0.05 el gramo)', async () => {
    const tx = armarTx(0)

    await crearLoteEnTx(VENUE, RM, { ...prendida, quantity: 1, unit: 'KILOGRAM' as any, costPerUnit: 50, importe: D('50.00') }, tx as any)

    expect(D(creado(tx).initialQuantity).toNumber()).toBe(1000)
    expect(D(creado(tx).costPerUnit).toString()).toBe('0.05')
    expect(D(creado(tx).remainingValue).toString()).toBe('50')
  })

  it('si I ÷ Q no cabe en la columna, el lote muestra el costo vigente del insumo y el importe se guarda igual (nunca un 400)', async () => {
    const tx = armarTx(0, '7.25')

    await crearLoteEnTx(VENUE, RM, { ...prendida, quantity: 0.001, importe: D('5000.00') }, tx as any)

    expect(D(creado(tx).costPerUnit).toString()).toBe('7.25')
    expect(D(creado(tx).remainingValue).toString()).toBe('5000')
  })

  it('sin importe es un error de quien llama: lanza y no crea nada', async () => {
    const tx = armarTx(0)

    await expect(crearLoteEnTx(VENUE, RM, prendida, tx as any)).rejects.toThrow(/importe/)
    expect(tx.stockBatch.create).not.toHaveBeenCalled()
  })

  it('cantidad 0 con importe mayor que 0: lanza (no divide entre cero) y no crea nada', async () => {
    const tx = armarTx(0)

    await expect(crearLoteEnTx(VENUE, RM, { ...prendida, quantity: 0, importe: D('5.00') }, tx as any)).rejects.toThrow(/cantidad 0/)
    expect(tx.stockBatch.create).not.toHaveBeenCalled()
  })

  it('un importe negativo lanza (I2: ningún lote nace con importe negativo)', async () => {
    const tx = armarTx(0)

    await expect(crearLoteEnTx(VENUE, RM, { ...prendida, importe: D('-1.00') }, tx as any)).rejects.toThrow(/importe/)
    expect(tx.stockBatch.create).not.toHaveBeenCalled()
  })

  it('`createStockBatch` pasa el importe y devuelve `valorPagado`', async () => {
    const tx = armarTx(-2)

    const lote = await createStockBatch(VENUE, RM, { ...entrada, importe: D('30.00') }, 'staff-1', tx as any, { skipAudit: true })

    expect(D(creado(tx).remainingValue).toString()).toBe('24')
    expect(D(lote.valorPagado).toString()).toBe('6')
  })
})

describe('el interruptor que pasa quien llama manda (UNA lectura por operación)', () => {
  afterEach(() => fijarInterruptorDeLotes(null))

  it('`prendido: false` con el interruptor ya prendido: nace como hoy (quien llama decidió su movimiento apagado)', async () => {
    const tx = armarTx(0)
    fijarInterruptorDeLotes(new Date())

    const lote = await crearLoteEnTx(VENUE, RM, { ...entrada, prendido: false }, tx as any)

    expect(creado(tx)).not.toHaveProperty('remainingValue')
    expect(lote).not.toHaveProperty('valorPagado')
  })

  it('la operación leyó «apagado» y el interruptor se prende antes del lote: nace como hoy, sin lanzar (ya no se relee)', async () => {
    const tx = armarTx(0)
    const lectura = false // lo que leyó quien llama al empezar: no calculó importe
    fijarInterruptorDeLotes(new Date()) // la carga del encendido prende el interruptor a media operación

    const lote = await crearLoteEnTx(VENUE, RM, { ...entrada, prendido: lectura }, tx as any)

    expect(creado(tx)).not.toHaveProperty('remainingValue')
    expect(D(creado(tx).costPerUnit).toString()).toBe('3')
    expect(lote).not.toHaveProperty('valorPagado')
  })

  it('`prendido: true` con el interruptor apagado: nace con su importe', async () => {
    const tx = armarTx(0)

    await crearLoteEnTx(VENUE, RM, { ...entrada, prendido: true, importe: D('31.00') }, tx as any)

    expect(D(creado(tx).remainingValue).toString()).toBe('31')
  })
})
