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
  const renglon = (cantidad: string, precio: string, total: string) => ({
    quantityOrdered: new Decimal(cantidad),
    unitPrice: new Decimal(precio),
    total: new Decimal(total),
  })

  it('🔴 Codex r2 #4 y r3 #4: cantidad × precio exacto cuando da el importe guardado, para que la suma dé el subtotal', () => {
    expect(totalDelRenglonEnElCorreo(renglon('30', '9.909833', '297.29'))).toBe('297.29499') // recortado: «297.295» → $297.30
    expect(totalDelRenglonEnElCorreo(renglon('30', '9.9099', '297.30'))).toBe('297.297')
    expect(totalDelRenglonEnElCorreo(renglon('2', '50', '100'))).toBe('100.00')
  })

  it('🔴 Codex r4 #4: si la cantidad se guardó recortada (1.0004 kg → 1.000), va el importe guardado, como antes', () => {
    expect(totalDelRenglonEnElCorreo(renglon('1.000', '500', '500.20'))).toBe('500.20') // con el producto saldría «500.00»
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
