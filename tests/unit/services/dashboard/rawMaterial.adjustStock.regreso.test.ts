/**
 * E15/E16 (hz:77bc0e80:D41, T8): el regreso de un reembolso en `adjustStock`, las dos mitades del interruptor.
 *
 * Apagado: el `data` y los números exactos de hoy, sin buscar la venta ni su clase. Prendido: la venta nueva toma su crédito del
 * fondo (una sola autoridad) y la de antes de la carga sigue con la regla de hoy (D33 valúa por renglón a 4 decimales; D30 al costo
 * vigente, a centavos). Las consultas de la clase y del fondo se prueban contra Postgres en
 * tests/integration/inventory/lotesConImporte.regresos.integration.test.ts; aquí, el cableado.
 */
import { Unit, RawMaterialMovementType } from '@prisma/client'
import { Decimal } from '@prisma/client/runtime/library'
import { adjustStock } from '@/services/dashboard/rawMaterial.service'
import { crearLoteEnTx, leerSaldoConCandado } from '@/services/dashboard/fifoBatch.service'
import { valorDelRegreso } from '@/services/inventory/costoDelRegreso'
import { fijarInterruptorDeLotes } from '@/services/inventory/importeDelLote'
import { claseDeLaVenta, creditoDeVentaNueva, guardarCreditoDelRegreso, ventaDelReembolso } from '@/services/inventory/regresoConImporte'
import prisma from '@/utils/prismaClient'

jest.mock('@/services/dashboard/fifoBatch.service', () => {
  const actual = jest.requireActual('@/services/dashboard/fifoBatch.service')
  return { ...actual, deductStockFIFO: jest.fn(), crearLoteEnTx: jest.fn(), leerSaldoConCandado: jest.fn() }
})
jest.mock('@/services/inventory/costoDelRegreso', () => {
  const actual = jest.requireActual('@/services/inventory/costoDelRegreso')
  return { ...actual, valorDelRegreso: jest.fn() }
})
jest.mock('@/services/inventory/regresoConImporte', () => ({
  ventaDelReembolso: jest.fn(),
  claseDeLaVenta: jest.fn(),
  creditoDeVentaNueva: jest.fn(),
  guardarCreditoDelRegreso: jest.fn(),
}))
jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    rawMaterial: { findFirst: jest.fn(), findUnique: jest.fn(), update: jest.fn() },
    rawMaterialMovement: { create: jest.fn() },
    activityLog: { create: jest.fn() },
    lowStockAlert: { findFirst: jest.fn(), create: jest.fn() },
    $transaction: jest.fn(),
  },
}))
jest.mock('@/services/dashboard/notification.service', () => ({ sendLowStockAlertNotification: jest.fn() }))
jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))

const VENUE = 'venue-1'
const RM = 'rm-carne'
const REEMBOLSO = 'pago-reembolso-1'
const REGRESO = { postingLineId: 'linea-1', orderId: 'orden-1', orderItemId: 'renglon-1' }

const carne = (stock: number) => ({
  id: RM,
  venueId: VENUE,
  name: 'Carne',
  unit: Unit.KILOGRAM,
  currentStock: new Decimal(stock),
  reorderPoint: new Decimal(0),
  costPerUnit: new Decimal('55'),
  perishable: false,
  shelfLifeDays: null,
  lastCountAt: null,
})

const m = <T extends (...a: never[]) => unknown>(f: T) => f as unknown as jest.Mock
const ajuste = (quantity: number, type: RawMaterialMovementType = RawMaterialMovementType.ADJUSTMENT) =>
  ({ quantity, type, reason: 'Reembolso', reference: REEMBOLSO }) as Parameters<typeof adjustStock>[2]
const lote = () => m(crearLoteEnTx).mock.calls[0][2] as { prendido: boolean; importe?: Decimal; costPerUnit: number; quantity: number }
const movimiento = () => m(prisma.rawMaterialMovement.create).mock.calls[0][0] as { data: Record<string, unknown> }

beforeEach(() => {
  jest.clearAllMocks()
  m(prisma.$transaction).mockImplementation(async (cb: (tx: typeof prisma) => Promise<unknown>) => cb(prisma))
  m(prisma.lowStockAlert.findFirst).mockResolvedValue(null)
  m(prisma.rawMaterial.findFirst).mockResolvedValue(carne(10))
  m(prisma.rawMaterial.update).mockResolvedValue(carne(12))
  m(crearLoteEnTx).mockResolvedValue({ id: 'lote-1', batchNumber: 'LOTE-1', costPerUnit: new Decimal('55') })
  m(prisma.rawMaterialMovement.create).mockResolvedValue({ id: 'mov-1' })
  m(valorDelRegreso).mockResolvedValue({ valor: new Decimal('30.0048'), porUnidad: new Decimal('15.0024') })
})
afterEach(() => fijarInterruptorDeLotes(null))

describe('apagado: el regreso es el de hoy, al pie de la letra', () => {
  it('🔴 D33 (con renglón): el lote y el movimiento con el valor de hoy a 4 decimales; no busca la venta ni su clase', async () => {
    fijarInterruptorDeLotes(null)
    await adjustStock(VENUE, RM, ajuste(2), 'staff-1', REGRESO)

    expect(lote()).toEqual(expect.objectContaining({ prendido: false, importe: undefined, costPerUnit: 15.0024, quantity: 2 }))
    expect(movimiento().data).toEqual({
      rawMaterialId: RM,
      venueId: VENUE,
      batchId: 'lote-1',
      type: RawMaterialMovementType.ADJUSTMENT,
      quantity: 2,
      unit: Unit.KILOGRAM,
      previousStock: new Decimal(10),
      newStock: new Decimal(12),
      costImpact: new Decimal('30.0048'),
      reason: 'Reembolso',
      reference: REEMBOLSO,
      postingLineId: 'linea-1',
      createdBy: 'staff-1',
    })
    expect(leerSaldoConCandado).toHaveBeenCalledTimes(1)
    for (const f of [ventaDelReembolso, claseDeLaVenta, creditoDeVentaNueva, guardarCreditoDelRegreso]) expect(f).not.toHaveBeenCalled()
  })

  it('🔴 D30 (sin renglón): el costo vigente sin redondear, sin búsqueda del reembolso', async () => {
    fijarInterruptorDeLotes(null)
    await adjustStock(VENUE, RM, ajuste(2), 'staff-1', null)

    expect(lote()).toEqual(expect.objectContaining({ prendido: false, importe: undefined, costPerUnit: 55 }))
    expect(movimiento().data).toEqual(
      expect.objectContaining({ costImpact: new Decimal(110), reference: REEMBOLSO, postingLineId: undefined }),
    )
    for (const f of [ventaDelReembolso, claseDeLaVenta, creditoDeVentaNueva, guardarCreditoDelRegreso, valorDelRegreso])
      expect(f).not.toHaveBeenCalled()
  })
})

describe('prendido: la venta nueva toma su crédito del fondo; la de antes sigue con la regla de hoy', () => {
  beforeEach(() => fijarInterruptorDeLotes(new Date()))

  it('🔴 D33 de una venta nueva: lote = crédito = costImpact ($55), sin valuar por renglón, y guarda su crédito', async () => {
    m(claseDeLaVenta).mockResolvedValue('NUEVA')
    const credito = { importe: new Decimal('55.00'), cantidad: new Decimal(1), vioLaReversa: false }
    m(creditoDeVentaNueva).mockResolvedValue(credito)

    await adjustStock(VENUE, RM, ajuste(1), 'staff-1', REGRESO)

    expect(ventaDelReembolso).not.toHaveBeenCalled() // la venta del regreso con renglón ya viene en su renglón
    expect(claseDeLaVenta).toHaveBeenCalledWith(prisma, { venueId: VENUE, orderId: 'orden-1', loadedAt: expect.any(Date) })
    expect(creditoDeVentaNueva).toHaveBeenCalledWith(prisma, { venueId: VENUE, orderId: 'orden-1', rawMaterialId: RM, cantidad: 1 })
    expect(valorDelRegreso).not.toHaveBeenCalled()
    expect(lote()).toEqual(expect.objectContaining({ prendido: true, importe: new Decimal('55.00') }))
    expect(movimiento().data).toEqual(expect.objectContaining({ costImpact: new Decimal('55.00'), postingLineId: 'linea-1' }))
    expect(guardarCreditoDelRegreso).toHaveBeenCalledWith(prisma, 'mov-1', credito)
    // El candado del insumo primero: todo lo demás se lee ya con él.
    const candado = m(leerSaldoConCandado).mock.invocationCallOrder[0]
    expect(candado).toBeLessThan(m(claseDeLaVenta).mock.invocationCallOrder[0])
    expect(candado).toBeLessThan(m(creditoDeVentaNueva).mock.invocationCallOrder[0])
  })

  it('🔴 D30 de una venta nueva: busca la venta del reembolso, toma el candado y el regreso de más entra a $0', async () => {
    m(ventaDelReembolso).mockResolvedValue('orden-7')
    m(claseDeLaVenta).mockResolvedValue('NUEVA')
    const credito = { importe: new Decimal(0), cantidad: new Decimal(0), vioLaReversa: true }
    m(creditoDeVentaNueva).mockResolvedValue(credito)

    await adjustStock(VENUE, RM, ajuste(1), 'staff-1', null)

    expect(ventaDelReembolso).toHaveBeenCalledWith(prisma, VENUE, REEMBOLSO)
    expect(leerSaldoConCandado).toHaveBeenCalledWith(prisma, VENUE, RM)
    expect(m(leerSaldoConCandado).mock.invocationCallOrder[0]).toBeLessThan(m(claseDeLaVenta).mock.invocationCallOrder[0])
    expect(lote()).toEqual(expect.objectContaining({ prendido: true, importe: new Decimal(0) }))
    expect(movimiento().data).toEqual(
      expect.objectContaining({ costImpact: new Decimal(0), reference: REEMBOLSO, postingLineId: undefined }),
    )
    expect(guardarCreditoDelRegreso).toHaveBeenCalledWith(prisma, 'mov-1', credito)
  })

  it('🔴 D33 de una venta de antes: valúa por renglón; el movimiento a 4 decimales ($0.0054) y el lote a centavos ($0.01)', async () => {
    m(claseDeLaVenta).mockResolvedValue('DE_ANTES')
    m(valorDelRegreso).mockResolvedValue({ valor: new Decimal('0.0054'), porUnidad: new Decimal('0.003') })

    await adjustStock(VENUE, RM, ajuste(1.8), 'staff-1', REGRESO)

    expect(creditoDeVentaNueva).not.toHaveBeenCalled()
    expect(lote()).toEqual(expect.objectContaining({ prendido: true, importe: new Decimal('0.01') }))
    expect(movimiento().data).toEqual(expect.objectContaining({ costImpact: new Decimal('0.0054') }))
    expect(guardarCreditoDelRegreso).not.toHaveBeenCalled()
  })

  it('🔴 D30 de una venta de antes: lote y movimiento a centavos del costo vigente, sin las columnas del regreso', async () => {
    m(ventaDelReembolso).mockResolvedValue('orden-7')
    m(claseDeLaVenta).mockResolvedValue('DE_ANTES')
    m(prisma.rawMaterial.findFirst).mockResolvedValue({ ...carne(10), costPerUnit: new Decimal('0.3333') })

    await adjustStock(VENUE, RM, ajuste(1), 'staff-1')

    expect(lote()).toEqual(expect.objectContaining({ prendido: true, importe: new Decimal('0.33') }))
    expect(movimiento().data).toEqual(expect.objectContaining({ costImpact: new Decimal('0.33') }))
    expect(creditoDeVentaNueva).not.toHaveBeenCalled()
    expect(guardarCreditoDelRegreso).not.toHaveBeenCalled()
  })

  it('un ajuste que agrega sin reembolso (E14) no busca una clase, y toma el insumo antes de leer su costo (hz:bda06625:D1)', async () => {
    m(ventaDelReembolso).mockResolvedValue(null)

    await adjustStock(VENUE, RM, ajuste(1), 'staff-1')

    // El mismo candado que toma el lote al crearse, adelantado: el costo se lee ya con el insumo tomado.
    expect(leerSaldoConCandado).toHaveBeenCalledTimes(1)
    expect(claseDeLaVenta).not.toHaveBeenCalled()
    expect(movimiento().data).toEqual(expect.objectContaining({ costImpact: new Decimal('55.00') }))
  })

  it('una compra (no ADJUSTMENT) con un folio cualquiera no es un regreso', async () => {
    await adjustStock(VENUE, RM, ajuste(1, RawMaterialMovementType.PURCHASE), 'staff-1')
    expect(ventaDelReembolso).not.toHaveBeenCalled()
    expect(claseDeLaVenta).not.toHaveBeenCalled()
  })
})
