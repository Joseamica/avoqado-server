/**
 * D42 (hz:77bc0e80:D42, Codex r1 #5 y #8): el precio con descuento por volumen es UNO solo —el que se compara entre proveedores, el
 * que lleva la orden y el que lee el proveedor en el correo—.
 */
jest.mock('../../../../src/utils/prismaClient', () => ({
  __esModule: true,
  default: { rawMaterial: { findFirst: jest.fn() }, supplier: { findMany: jest.fn() } },
}))

import { Decimal } from '@prisma/client/runtime/library'
import prisma from '../../../../src/utils/prismaClient'
import { getSupplierRecommendations, precioPorEstaCantidad } from '../../../../src/services/dashboard/supplier.service'
import { precioUnitarioDelCorreo, totalDelRenglonEnElCorreo } from '../../../../src/services/dashboard/purchaseOrder.service'

const tarifa = (precio: string, descuento: string | null, minimo = '1') => ({
  pricePerUnit: new Decimal(precio),
  minimumQuantity: new Decimal(minimo),
  bulkDiscount: descuento === null ? null : new Decimal(descuento),
})

describe('precioPorEstaCantidad', () => {
  it('aplica el escalón sólo desde la cantidad mínima, a 8 decimales', () => {
    expect(precioPorEstaCantidad(tarifa('10.5', '0.0461', '10'), 9)).toBe(10.5)
    expect(precioPorEstaCantidad(tarifa('10.5', '0.0461', '10'), 10)).toBe(10.01595) // 10.5 × 0.9539
    expect(precioPorEstaCantidad(tarifa('0.0345', '0.1', '1'), 500)).toBe(0.03105) // por gramo: no se recorta a centavos
  })
})

describe('precioUnitarioDelCorreo', () => {
  it('🔴 Codex r1 #5: el proveedor lee el precio que se aprobó, no uno recortado a centavos', () => {
    expect(precioUnitarioDelCorreo(new Decimal('10.0151'))).toBe('10.0151') // antes «10.02»
    expect(precioUnitarioDelCorreo(new Decimal('0.0345'))).toBe('0.0345') // antes «0.03»
    expect(precioUnitarioDelCorreo(new Decimal('12.5'))).toBe('12.50')
    expect(precioUnitarioDelCorreo(new Decimal('3'))).toBe('3.00')
  })
})

describe('totalDelRenglonEnElCorreo', () => {
  it('🔴 D51: el proveedor lee el importe que guarda la orden, al centavo, para que los renglones sumen el subtotal', () => {
    expect(totalDelRenglonEnElCorreo({ total: new Decimal('297.29') })).toBe('297.29')
    expect(totalDelRenglonEnElCorreo({ total: new Decimal('100') })).toBe('100.00')
    expect(totalDelRenglonEnElCorreo({ total: new Decimal('500.2') })).toBe('500.20')
  })
})

describe('getSupplierRecommendations', () => {
  it('🔴 Codex r1 #8: dos tarifas que quedan al mismo precio empatan en precio (antes salían 0 y 0)', async () => {
    ;(prisma.rawMaterial.findFirst as jest.Mock).mockResolvedValue({ id: 'rm_1' })
    ;(prisma.supplier.findMany as jest.Mock).mockResolvedValue([
      {
        id: 's1',
        name: 'A',
        leadTimeDays: 2,
        reliabilityScore: null,
        rating: null,
        minimumOrder: null,
        pricing: [{ ...tarifa('10.00001', '0.0001'), unit: 'KILOGRAM' }],
      },
      {
        id: 's2',
        name: 'B',
        leadTimeDays: 2,
        reliabilityScore: null,
        rating: null,
        minimumOrder: null,
        pricing: [{ ...tarifa('9.99901', null), unit: 'KILOGRAM' }],
      },
    ])
    const recs = await getSupplierRecommendations('v_1', 'rm_1', 5)
    expect(recs.map(r => r.pricing.effectivePrice)).toEqual([9.99901, 9.99901])
    expect(recs.map(r => r.analysis.scores.priceScore)).toEqual([100, 100])
  })
})
