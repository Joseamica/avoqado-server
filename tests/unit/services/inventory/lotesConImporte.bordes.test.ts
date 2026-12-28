/**
 * «Lotes con importe», F1, T10 (hz:77bc0e80:D41): los bordes. Prendido, una cantidad de más de 3 decimales se rechaza con 400
 * («excede la precisión del inventario») ANTES de cualquier escritura o candado; apagado, cada camino sigue a su transacción, donde
 * la columna la redondea como hoy. Y los dos topes de importe (el del ajuste que agrega y el del alta, R12) rechazan prendido desde
 * $999,999.995: a centavos ese importe ya es $1,000,000.00 y no cabe en `costImpact`.
 *
 * Cómo se distinguen las dos mitades sin armar la transacción entera: la transacción de cada camino (o su reintento) está
 * sustituida por una que falla con «SIGUE»; llegar a ella es lo de hoy, y el 400 de T10 sale sin tocarla. Excepción, el traslado
 * (Codex r1 #8): su 400 sale DENTRO de la transacción, después de buscar la constancia con la misma llave y antes de escribir nada.
 *
 * E20 (cancelar un vale por área): prendido, si el costo por unidad que se enseñaría no cabe, manda el importe y sólo el costo que
 * se enseña cae al vigente.
 *
 * Contra Postgres real: `tests/integration/inventory/lotesConImporte.bordes.integration.test.ts`.
 */
import { createHash } from 'crypto'
import { Decimal } from '@prisma/client/runtime/library'
import { InterVenueTransferVarianceReason, Prisma, RawMaterialMovementType, Unit } from '@prisma/client'

import { prismaMock } from '../../../__helpers__/setup'
import { fijarInterruptorDeLotes } from '@/services/inventory/importeDelLote'
import { rechazarSiExcedeLaPrecision, textoDePrecision } from '@/services/inventory/precisionDelInventario'
import { withDeadlockRetry, withSerializableRetry } from '@/utils/serializableRetry'
import { adjustStock, createRawMaterial } from '@/services/dashboard/rawMaterial.service'
import { deductStockFIFO } from '@/services/dashboard/fifoBatch.service'
import { receivePurchaseOrder, updatePurchaseOrderItemStatus } from '@/services/dashboard/purchaseOrder.service'
import { receiveStock } from '@/services/mobile/purchase-order.mobile.service'
import { updateStockCount } from '@/services/mobile/inventory.mobile.service'
import { receiveInterVenueTransfer, resolveInterVenueTransferVariance } from '@/services/dashboard/interVenueTransfer.service'
import { costoConQueSalioLaReserva } from '@/services/mobile/areaTicketV7.mobile.service'
import type { AdjustStockDto, CreateRawMaterialDto } from '@/schemas/dashboard/inventory.schema'

const SIGUE = 'SIGUE: llegó a la transacción, como hoy'

jest.mock('@/utils/serializableRetry', () => ({
  ...jest.requireActual('@/utils/serializableRetry'),
  withDeadlockRetry: jest.fn(),
  withSerializableRetry: jest.fn(),
}))
jest.mock('@/services/dashboard/fifoBatch.service', () => ({
  ...jest.requireActual('@/services/dashboard/fifoBatch.service'),
  deductStockFIFO: jest.fn(),
}))
jest.mock('@/services/access/basePlan.service', () => ({
  ...jest.requireActual('@/services/access/basePlan.service'),
  venueHasFeatureAccess: jest.fn().mockResolvedValue(true),
}))
jest.mock('@/services/dashboard/notification.service', () => ({ sendLowStockAlertNotification: jest.fn() }))

const D = (v: Decimal.Value) => new Decimal(v)
const VENUE = 'venue-1'
const RM = 'rm-1'
const TEXTO = /excede la precisión del inventario/

const insumo = (costo: string) => ({
  id: RM,
  venueId: VENUE,
  name: 'Harina',
  unit: Unit.KILOGRAM,
  currentStock: D(100),
  reorderPoint: D(0),
  costPerUnit: D(costo),
  perishable: false,
  shelfLifeDays: null,
  lastCountAt: null,
})

const ajuste = (quantity: number): AdjustStockDto => ({ quantity, type: RawMaterialMovementType.ADJUSTMENT })
const alta = (currentStock: number, costPerUnit: number) =>
  ({ name: 'Harina', sku: 'HAR-1', unit: Unit.KILOGRAM, currentStock, costPerUnit }) as unknown as CreateRawMaterialDto

beforeEach(() => {
  jest.clearAllMocks()
  ;(withDeadlockRetry as jest.Mock).mockRejectedValue(new Error(SIGUE))
  ;(withSerializableRetry as jest.Mock).mockRejectedValue(new Error(SIGUE))
  prismaMock.$transaction.mockRejectedValue(new Error(SIGUE))
  ;(deductStockFIFO as jest.Mock).mockRejectedValue(new Error(SIGUE))
})
afterEach(() => fijarInterruptorDeLotes(null))

const prender = () => fijarInterruptorDeLotes(new Date())

describe('la regla: más de 3 decimales, contados con Decimal', () => {
  it.each([['1.000'], ['0.001'], ['1.0000'], [1], [0.001]])('prendido, %s pasa', cantidad => {
    expect(() => rechazarSiExcedeLaPrecision(true, cantidad)).not.toThrow()
  })
  it.each([['1.0004'], ['0.0001'], [1.0004], [0.0001]])('prendido, %s se rechaza con 400 y el texto de la factura', cantidad => {
    expect(() => rechazarSiExcedeLaPrecision(true, cantidad)).toThrow(TEXTO)
    try {
      rechazarSiExcedeLaPrecision(true, cantidad)
    } catch (e) {
      expect(e).toMatchObject({ statusCode: 400 })
    }
  })
  it('apagado no rechaza nada (lo de hoy)', () => {
    expect(() => rechazarSiExcedeLaPrecision(false, '1.0004')).not.toThrow()
  })
  // Arreglo r1 (Importante 1): el panel calcula la cantidad con números de JS (`3 - 2.9` = 0.10000000000000009). Un `number` se
  // cuenta con sus 15 dígitos significativos; un texto o un Decimal, tal cual.
  it.each([
    ['0.1 + 0.2', 0.1 + 0.2],
    ['3 - 2.9', 3 - 2.9],
    ['123456789.123', 123456789.123],
    ['1234567890123.456 (16 dígitos: a 15 queda en .46 y pasa)', 1234567890123.456],
  ])('prendido, el número %s pasa', (_n, cantidad) => {
    expect(() => rechazarSiExcedeLaPrecision(true, cantidad)).not.toThrow()
  })
  it.each([
    ['1.0004', 1.0004],
    ['0.0005', 0.0005],
    ['1e-7', 1e-7],
    ['999999999.9994', 999999999.9994],
    ['el texto «0.10000000000000009»', '0.10000000000000009'],
  ])('prendido, %s se sigue rechazando', (_n, cantidad) => {
    expect(() => rechazarSiExcedeLaPrecision(true, cantidad)).toThrow(TEXTO)
  })
  // Arreglo r1 (Menor 2): lo que no es un número finito sale 400 y no un DecimalError (500).
  it.each([
    ['null', null],
    ['undefined', undefined],
    ['NaN', NaN],
    ['Infinity', Infinity],
    ['-Infinity', -Infinity],
    ['«abc»', 'abc'],
    ['«NaN» en texto', 'NaN'],
  ])('prendido, %s responde 400 «debe ser un número»', (_n, cantidad) => {
    expect(() => rechazarSiExcedeLaPrecision(true, cantidad)).toThrow(/La cantidad debe ser un número/)
    try {
      rechazarSiExcedeLaPrecision(true, cantidad)
    } catch (e) {
      expect(e).toMatchObject({ statusCode: 400 })
    }
  })
  it.each([[null], [undefined], [NaN], ['abc']])('apagado, %s no se revisa aquí (lo de hoy)', cantidad => {
    expect(() => rechazarSiExcedeLaPrecision(false, cantidad)).not.toThrow()
  })
  it('el texto dice la cantidad y, si lo hay, el insumo', () => {
    expect(textoDePrecision('1.0004', 'Harina')).toBe(
      'La cantidad de "Harina" (1.0004) excede la precisión del inventario: lleva a lo más 3 decimales.',
    )
    expect(textoDePrecision(0.0001)).toBe('La cantidad (0.0001) excede la precisión del inventario: lleva a lo más 3 decimales.')
  })
})

describe('el ajuste (E14 y el que quita)', () => {
  beforeEach(() => prismaMock.rawMaterial.findFirst.mockResolvedValue(insumo('10') as never))

  it('apagado, agregar 1.0004 kg sigue a su transacción como hoy, con UNA lectura del interruptor', async () => {
    await expect(adjustStock(VENUE, RM, ajuste(1.0004), 'staff-1')).rejects.toThrow(SIGUE)
  })
  it('prendido, agregar 1.0004 kg responde 400 sin abrir la transacción', async () => {
    prender()
    await expect(adjustStock(VENUE, RM, ajuste(1.0004), 'staff-1')).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringMatching(TEXTO),
    })
    expect(withDeadlockRetry).not.toHaveBeenCalled()
  })
  it.each([[1], [0.001]])('prendido, agregar %s pasa', async q => {
    prender()
    await expect(adjustStock(VENUE, RM, ajuste(q), 'staff-1')).rejects.toThrow(SIGUE)
  })
  it('prendido, agregar 0.0001 responde 400', async () => {
    prender()
    await expect(adjustStock(VENUE, RM, ajuste(0.0001), 'staff-1')).rejects.toMatchObject({ statusCode: 400 })
  })

  it('apagado, quitar 0.0004 kg sigue a la salida FIFO como hoy', async () => {
    await expect(adjustStock(VENUE, RM, ajuste(-0.0004), 'staff-1')).rejects.toThrow(SIGUE)
    expect(deductStockFIFO).toHaveBeenCalledWith(VENUE, RM, 0.0004, RawMaterialMovementType.ADJUSTMENT, expect.anything())
  })
  it('prendido, quitar 0.0004 kg responde 400 sin tocar los lotes', async () => {
    prender()
    await expect(adjustStock(VENUE, RM, ajuste(-0.0004), 'staff-1')).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringMatching(TEXTO),
    })
    expect(deductStockFIFO).not.toHaveBeenCalled()
  })
  // F1b: el modo con el que se calcula lo lee la salida FIFO en SU transacción. Pasárselo ya leído la dejaría calculando con la cuenta
  // vieja si la carga pasa en medio.
  it('🔴 prendido, quitar 1 kg no le pasa el modo a la salida FIFO: lo lee ella', async () => {
    prender()
    await expect(adjustStock(VENUE, RM, ajuste(-1), 'staff-1')).rejects.toThrow(SIGUE)
    expect((deductStockFIFO as jest.Mock).mock.calls[0][4]).not.toHaveProperty('prendido')
  })
})

describe('el tope del ajuste que agrega (a centavos)', () => {
  beforeEach(() => prismaMock.rawMaterial.findFirst.mockResolvedValue(insumo('1') as never))

  it('prendido, +$999,999.99 pasa', async () => {
    prender()
    await expect(adjustStock(VENUE, RM, ajuste(999_999.99), 'staff-1')).rejects.toThrow(SIGUE)
  })
  it('prendido, $999,999.995 se rechaza: a centavos ya es $1,000,000.00', async () => {
    prender()
    await expect(adjustStock(VENUE, RM, ajuste(999_999.995), 'staff-1')).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringMatching(/impacto de costo/),
    })
    expect(withDeadlockRetry).not.toHaveBeenCalled()
  })
  it('apagado, $999,999.995 pasa y $1,000,000 se rechaza, como hoy', async () => {
    await expect(adjustStock(VENUE, RM, ajuste(999_999.995), 'staff-1')).rejects.toThrow(SIGUE)
    await expect(adjustStock(VENUE, RM, ajuste(1_000_000), 'staff-1')).rejects.toMatchObject({ statusCode: 400 })
  })
})

describe('el alta con existencia (E21, R12)', () => {
  beforeEach(() => prismaMock.rawMaterial.findFirst.mockResolvedValue(null))
  // F1b: el modo se lee al empezar la transacción, así que el 400 sale DENTRO de ella, antes de crear nada.
  const dentroDeLaTransaccion = () => prismaMock.$transaction.mockImplementation((async (fn: any) => fn(prismaMock)) as never)

  it('apagado, 1.0004 kg sigue a su transacción como hoy', async () => {
    await expect(createRawMaterial(VENUE, alta(1.0004, 10))).rejects.toThrow(SIGUE)
  })
  it('prendido, 1.0004 kg responde 400 sin crear nada', async () => {
    prender()
    dentroDeLaTransaccion()
    await expect(createRawMaterial(VENUE, alta(1.0004, 10))).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringMatching(TEXTO),
    })
    expect(prismaMock.rawMaterial.create).not.toHaveBeenCalled()
  })
  it('prendido, R12: una existencia que vale $999,999.995 se rechaza con el texto del tope del ajuste', async () => {
    prender()
    dentroDeLaTransaccion()
    await expect(createRawMaterial(VENUE, alta(999_999.995, 1))).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringMatching(/impacto de costo/),
    })
    expect(prismaMock.rawMaterial.create).not.toHaveBeenCalled()
  })
  it('prendido, R12: $999,999.99 pasa', async () => {
    prender()
    await expect(createRawMaterial(VENUE, alta(999_999.99, 1))).rejects.toThrow(SIGUE)
  })
  it('apagado, R12 no existe: $999,999.995 sigue como hoy', async () => {
    await expect(createRawMaterial(VENUE, alta(999_999.995, 1))).rejects.toThrow(SIGUE)
  })
})

describe('el conteo del POS (lo contado se guarda con 3 decimales)', () => {
  it('apagado, contar 1.0004 sigue a su transacción como hoy', async () => {
    await expect(updateStockCount('conteo-1', VENUE, [{ id: 'l1', counted: 1.0004 }])).rejects.toThrow(SIGUE)
  })
  // F1b (requisitos 3 y 10): la columna ya guarda 3 decimales y el ajuste sale de lo guardado, así que no hay importe que se
  // descuadre. Rechazarlo perdía un conteo hecho sin red en una tableta vieja, y el envío repetido contestaba 400.
  it('prendido, contar 1.0004 sigue a su transacción igual que apagado', async () => {
    prender()
    await expect(updateStockCount('conteo-1', VENUE, [{ id: 'l1', counted: 1.0004 }])).rejects.toThrow(SIGUE)
  })
  it('prendido, contar algo que no es número (null) responde 400 sin abrir la transacción', async () => {
    prender()
    const items: Array<{ id: string; counted: number }> = [{ id: 'l1', counted: null as unknown as number }]
    await expect(updateStockCount('conteo-1', VENUE, items)).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringMatching(/La cantidad debe ser un número/),
    })
    expect(prismaMock.$transaction).not.toHaveBeenCalled()
  })
  it('prendido, contar 1.000 pasa', async () => {
    prender()
    await expect(updateStockCount('conteo-1', VENUE, [{ id: 'l1', counted: 1 }])).rejects.toThrow(SIGUE)
  })
})

describe('la recepción de compra (lo que hoy todavía redondea)', () => {
  const orden = () => ({
    id: 'po-1',
    venueId: VENUE,
    status: 'CONFIRMED',
    invoices: [],
    items: [
      {
        id: 'poi-1',
        productId: null,
        product: null,
        rawMaterialId: RM,
        rawMaterial: { ...insumo('10'), name: 'Harina' },
        quantityOrdered: D(10),
        quantityReceived: D(0),
        unit: Unit.KILOGRAM,
      },
    ],
  })
  beforeEach(() => prismaMock.purchaseOrder.findFirst.mockResolvedValue(orden() as never))
  const post = (quantityReceived: number, quantityReceivedBefore?: number) =>
    receivePurchaseOrder(VENUE, 'po-1', {
      receivedDate: new Date().toISOString(),
      items: [{ purchaseOrderItemId: 'poi-1', quantityReceived, quantityReceivedBefore }],
    })

  it('POST sin «vi», apagado: 1.0004 sigue a su transacción como hoy', async () => {
    await expect(post(1.0004)).rejects.toThrow(SIGUE)
  })
  it('POST sin «vi», prendido: 1.0004 responde 400 con el insumo, sin abrir la transacción', async () => {
    prender()
    await expect(post(1.0004)).rejects.toMatchObject({ statusCode: 400, message: expect.stringMatching(/"Harina".*excede la precisión/) })
    expect(withDeadlockRetry).not.toHaveBeenCalled()
  })
  it.each([[false], [true]])('POST con «vi» (prendido=%s): el rechazo de hoy no cambia', async prendido => {
    if (prendido) prender()
    await expect(post(1.0004, 0)).rejects.toMatchObject({ statusCode: 400, message: 'La cantidad recibida lleva a lo más 3 decimales.' })
  })

  const put = (quantityReceived?: number) =>
    updatePurchaseOrderItemStatus(VENUE, 'po-1', 'poi-1', { receiveStatus: 'RECEIVED', quantityReceived }, 'staff-1')
  it('por renglón, apagado: 1.0004 sigue a su transacción como hoy', async () => {
    await expect(put(1.0004)).rejects.toThrow(SIGUE)
  })
  // F1b: el modo se lee al empezar la transacción, así que el 400 sale DENTRO de ella, antes de bloquear la orden.
  it('por renglón, prendido: 1.0004 responde 400 sin bloquear ni escribir nada', async () => {
    prender()
    ;(withDeadlockRetry as jest.Mock).mockImplementation(async (fn: any) => fn(prismaMock))
    await expect(put(1.0004)).rejects.toMatchObject({ statusCode: 400, message: expect.stringMatching(TEXTO) })
    expect(prismaMock.$queryRaw).not.toHaveBeenCalled()
  })
  it('por renglón, prendido: sin cantidad (recibe lo ordenado) o con 1.000, pasa', async () => {
    prender()
    await expect(put()).rejects.toThrow(SIGUE)
    await expect(put(1)).rejects.toThrow(SIGUE)
  })

  const movil = (receivedQuantity: number, llave?: string) =>
    receiveStock('po-1', VENUE, [{ itemId: 'poi-1', receivedQuantity }], 'staff-1', llave)
  it('móvil y «Recibir artículo» sin número de envío, apagado: 1.0004 sigue a su transacción como hoy', async () => {
    await expect(movil(1.0004)).rejects.toThrow(SIGUE)
  })
  it('móvil sin número de envío, prendido: 1.0004 responde 400 con el insumo, sin abrir la transacción', async () => {
    prender()
    await expect(movil(1.0004)).rejects.toMatchObject({ statusCode: 400, message: expect.stringMatching(/"Harina".*excede la precisión/) })
    expect(withDeadlockRetry).not.toHaveBeenCalled()
  })
  it.each([[false], [true]])('móvil con número de envío (prendido=%s): el rechazo de hoy no cambia', async prendido => {
    if (prendido) prender()
    await expect(movil(1.0004, 'llave-123456')).rejects.toMatchObject({ message: 'La cantidad recibida lleva a lo más 3 decimales.' })
  })
})

describe('el traslado: recepción (E12) y diferencia resuelta (E13)', () => {
  // El mock global de Prisma no trae `interVenueTransfer`: se le pone sólo la lectura que hace el traslado antes de su transacción.
  beforeEach(() =>
    Object.assign(prismaMock, {
      interVenueTransfer: { findFirst: jest.fn().mockResolvedValue({ sourceVenueId: 'venue-0', destinationVenueId: VENUE }) },
    }),
  )
  const recibir = (quantity: Prisma.Decimal.Value) =>
    receiveInterVenueTransfer(VENUE, 't-1', { idempotencyKey: 'k-1', items: [{ itemId: 'i-1', quantity }] }, 'staff-1')
  const resolver = (quantity: Prisma.Decimal.Value) =>
    resolveInterVenueTransferVariance(
      VENUE,
      't-1',
      { idempotencyKey: 'k-1', items: [{ itemId: 'i-1', quantity, reason: InterVenueTransferVarianceReason.LOST_IN_TRANSIT }] },
      'staff-1',
    )

  it('t9 · apagado, recibir 1.0004 kg sigue a su transacción (que guarda 1.000, como hoy)', async () => {
    await expect(recibir('1.0004')).rejects.toThrow(SIGUE)
  })
  /**
   * Codex r1 #8 (A5): prendido, el rechazo por precisión corre DENTRO de la transacción, después de buscar la constancia con la
   * misma llave y antes de escribir nada. La transacción corre con un `tx` falso cuya constancia es `prior`.
   */
  const conConstancia = (prior: { requestHash: string } | null) => {
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([{ id: 't-1' }]),
      interVenueTransferReceipt: { findUnique: jest.fn().mockResolvedValue(prior), create: jest.fn() },
      interVenueTransferVarianceResolution: { findUnique: jest.fn().mockResolvedValue(prior), create: jest.fn() },
      interVenueTransfer: { findFirst: jest.fn().mockRejectedValue(new Error(SIGUE)) },
    }
    let devolvio: unknown = 'sin correr'
    ;(withSerializableRetry as jest.Mock).mockImplementation(async (fn: (t: typeof tx) => Promise<unknown>) => {
      devolvio = await fn(tx)
      throw new Error('FIN: la transacción terminó')
    })
    return { tx, devolvio: () => devolvio }
  }
  const huella = (items: unknown[]) =>
    createHash('sha256')
      .update(JSON.stringify({ items, notes: null }))
      .digest('hex')

  it('t9 · prendido, recibir 1.0004 kg responde 400 dentro de la transacción, sin escribir nada', async () => {
    prender()
    const { tx } = conConstancia(null)
    await expect(recibir('1.0004')).rejects.toMatchObject({ statusCode: 400, message: expect.stringMatching(TEXTO) })
    expect(tx.interVenueTransferReceipt.findUnique).toHaveBeenCalledTimes(1)
    expect(tx.interVenueTransferReceipt.create).not.toHaveBeenCalled()
    expect(tx.interVenueTransfer.findFirst).not.toHaveBeenCalled()
  })
  it('prendido, repetir la recepción de 1.0004 que ya tiene su constancia (misma llave y cuerpo): la repetición, no 400', async () => {
    prender()
    const constancia = { requestHash: huella([{ itemId: 'i-1', quantity: '1.0004' }]) }
    const { tx, devolvio } = conConstancia(constancia)
    await expect(recibir('1.0004')).rejects.toThrow('FIN')
    expect(devolvio()).toEqual({ recibo: constancia, insumosRecibidos: null })
    expect(tx.interVenueTransferReceipt.create).not.toHaveBeenCalled()
  })
  it('prendido, la misma llave con otro cuerpo: el 409 de siempre, antes que la precisión', async () => {
    prender()
    conConstancia({ requestHash: 'otra' })
    await expect(recibir('1.0004')).rejects.toMatchObject({ statusCode: 409 })
  })
  it.each([['1.000'], ['0.001'], ['1.0000']])('prendido, recibir %s pasa', async q => {
    prender()
    await expect(recibir(q)).rejects.toThrow(SIGUE)
  })
  it('prendido, recibir 0.0001 responde 400', async () => {
    prender()
    conConstancia(null)
    await expect(recibir('0.0001')).rejects.toMatchObject({ statusCode: 400 })
  })
  // Arreglo r1: el caso exacto del revisor (el panel manda `3 - 2.9`).
  it.each([
    ['apagado', false],
    ['prendido', true],
  ])('%s, recibir 0.10000000000000009 (3 − 2.9 del panel) sigue a su transacción', async (_n, p) => {
    if (p) prender()
    await expect(recibir(0.10000000000000009)).rejects.toThrow(SIGUE)
  })
  it.each([
    ['apagado', false],
    ['prendido', true],
  ])('%s, resolver una diferencia de 0.10000000000000009 sigue a su transacción', async (_n, p) => {
    if (p) prender()
    await expect(resolver(0.10000000000000009)).rejects.toThrow(SIGUE)
  })
  it('apagado, resolver una diferencia de 1.0004 sigue a su transacción como hoy', async () => {
    await expect(resolver('1.0004')).rejects.toThrow(SIGUE)
  })
  it('prendido, resolver una diferencia de 1.0004 responde 400 dentro de la transacción, sin escribir nada', async () => {
    prender()
    const { tx } = conConstancia(null)
    await expect(resolver('1.0004')).rejects.toMatchObject({ statusCode: 400, message: expect.stringMatching(TEXTO) })
    expect(tx.interVenueTransferVarianceResolution.findUnique).toHaveBeenCalledTimes(1)
    expect(tx.interVenueTransferVarianceResolution.create).not.toHaveBeenCalled()
    expect(tx.interVenueTransfer.findFirst).not.toHaveBeenCalled()
  })
  it('prendido, repetir la diferencia de 1.0004 que ya tiene su constancia: la repetición, no 400', async () => {
    prender()
    const items = [{ itemId: 'i-1', quantity: '1.0004', reason: InterVenueTransferVarianceReason.LOST_IN_TRANSIT }]
    const { tx } = conConstancia({ requestHash: huella(items) })
    await expect(resolver('1.0004')).rejects.toThrow('FIN')
    expect(tx.interVenueTransferVarianceResolution.create).not.toHaveBeenCalled()
    expect(tx.interVenueTransfer.findFirst).not.toHaveBeenCalled()
  })
})

describe('E20 · cancelar un vale por área cuyo costo por unidad no cabe', () => {
  // 0.001 kg que se llevaron $1,500 de su lote: el costo por unidad sería $1,500,000/kg y no cabe en Decimal(14,8).
  const reserva = { id: 'res-1', inventoryId: RM, quantityBaseUnits: D('0.001'), inventoryMovementId: 'mov-1' }
  const material = { unit: 'KILOGRAM', costPerUnit: D(20) }
  const tx = (fila: Record<string, unknown>) => ({ $queryRaw: jest.fn().mockResolvedValue([fila]) }) as unknown as Prisma.TransactionClient
  const fila = { cantidad: D('0.001'), cantidadConCosto: D('0.001'), costo: D(1500), salio: D(1500), noCuadran: 0 }

  it('prendido: manda el importe ($1,500.00); sólo el costo que se enseña cae al vigente', async () => {
    const r = await costoConQueSalioLaReserva(tx(fila), VENUE, reserva, material, true)
    expect([r.porUnidad.toFixed(), r.importe?.toFixed()]).toEqual(['20', '1500'])
  })
  it('apagado: todo regresa al costo vigente, como hoy', async () => {
    const r = await costoConQueSalioLaReserva(tx(fila), VENUE, reserva, material, false)
    expect([r.porUnidad.toFixed(), r.importe]).toEqual(['20', undefined])
  })
  it('prendido, si cabe: el costo y el importe con que salió (sin cambio)', async () => {
    const r = await costoConQueSalioLaReserva(tx({ ...fila, costo: D(15), salio: D(15) }), VENUE, reserva, material, true)
    expect([r.porUnidad.toFixed(), r.importe?.toFixed()]).toEqual(['15000', '15'])
  })
  it('prendido, si el importe no cabe en su columna: al vigente, como antes', async () => {
    const grande = { ...fila, cantidad: D(1), cantidadConCosto: D(1), costo: D('1000000'), salio: D('1000000') }
    const r = await costoConQueSalioLaReserva(tx(grande), VENUE, { ...reserva, quantityBaseUnits: D(1) }, material, true)
    expect([r.porUnidad.toFixed(), r.importe?.toFixed()]).toEqual(['20', '20'])
  })

  // Codex r1 #2 (A2): apagado, el SQL sale letra por letra como el de la base (ed4da6084), sin una línea en blanco de más.
  const SQL_DE_HOY = `
    WITH primera AS (
      SELECT "createdAt"
        FROM "RawMaterialMovement"
       WHERE id = ?
         AND "venueId" = ?
         AND "rawMaterialId" = ?
    )
    SELECT SUM(-m.quantity) AS cantidad,
           SUM(-m.quantity) FILTER (WHERE m."costImpact" IS NOT NULL) AS "cantidadConCosto",
           SUM(CASE WHEN b.id IS NOT NULL THEN -m.quantity * b."costPerUnit" ELSE -m."costImpact" END)
             FILTER (WHERE m."costImpact" IS NOT NULL) AS costo,
           COUNT(*) FILTER (
             WHERE m.unit::text <> ?
                OR b.unit::text <> ?
                OR (m."costImpact" IS NOT NULL AND ABS(m."costImpact" - m.quantity * b."costPerUnit") > 0.0001)
           ) AS "noCuadran"
      FROM "RawMaterialMovement" m
      LEFT JOIN "StockBatch" b ON b.id = m."batchId"
      JOIN primera p
        ON m."createdAt" BETWEEN p."createdAt" - INTERVAL '1 minute' AND p."createdAt" + INTERVAL '10 minutes'
     WHERE m."venueId" = ?
       AND m."rawMaterialId" = ?
       AND m.reference = ?
       AND m.type = 'USAGE'
       AND m.quantity < 0
  `
  const textoDeLaConsulta = async (prendido: boolean) => {
    const consulta = jest.fn().mockResolvedValue([fila])
    await costoConQueSalioLaReserva({ $queryRaw: consulta } as unknown as Prisma.TransactionClient, VENUE, reserva, material, prendido)
    const [strings, ...values] = consulta.mock.calls[0] as [TemplateStringsArray, ...unknown[]]
    return Prisma.sql(strings, ...values).sql
  }
  it('apagado: el SQL es idéntico al de hoy', async () => {
    expect(await textoDeLaConsulta(false)).toBe(SQL_DE_HOY)
  })
  it('prendido: suma lo que salió y no compara contra el costo del lote', async () => {
    const sql = await textoDeLaConsulta(true)
    expect(sql).toContain(
      'AS costo,\n           SUM(-m."costImpact") FILTER (WHERE m."costImpact" IS NOT NULL) AS salio,\n           COUNT(*)',
    )
    expect(sql).not.toContain('ABS(m."costImpact"')
  })
})
