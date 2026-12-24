/**
 * hz:8241b8ca:D9: al EDITAR un producto desde el POS con un SKU o un código de barras que ya usa otro, contesta 409 diciendo quién
 * lo tiene (como el alta), no «Ocurrió un error inesperado en el servidor.».
 */
jest.mock('@/services/master-catalog/catalogGovernance.service', () => ({
  assertLegacyProductReferencesForVenue: jest.fn(),
  assertLegacyCatalogProductUpdateGovernance: jest.fn(),
  resolveLegacyCatalogActor: jest.fn(() => ({ type: 'HUMAN', staffId: 'staff-1' })),
}))
jest.mock('@/services/fiscal/normalizarIvaDeProducto', () => ({
  normalizarIvaDeProducto: jest.fn(() => ({})),
  traducirErrorDeIva: jest.fn(),
}))
jest.mock('@/services/fiscal/exclusionContable', () => ({ bloquearParaCambiarIva: jest.fn() }))
jest.mock('@/services/product-variants/groupOwnedFields', () => ({ assertNoGroupOwnedChanges: jest.fn() }))
jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))

import prisma from '@/utils/prismaClient'
import { updateProduct } from '@/controllers/mobile/product.mobile.controller'
import { logAction } from '@/services/dashboard/activity-log.service'

const db = prisma as any

async function editar(body: Record<string, unknown>, error: unknown, duenoDelCodigo: unknown = null) {
  db.product.findFirst = jest
    .fn()
    .mockResolvedValueOnce({ id: 'p1', active: true, productGroupId: null, type: 'REGULAR' })
    .mockResolvedValueOnce(duenoDelCodigo)
  db.product.findFirstOrThrow = jest.fn().mockResolvedValue({ ivaTratamiento: 'IVA_16', taxRate: 0.16, objetoImp: '02' })
  db.venueIvaPorProducto.count = jest.fn().mockResolvedValue(0)
  db.product.update = jest.fn().mockRejectedValue(error)
  const res: any = {}
  res.status = jest.fn(() => res)
  res.json = jest.fn(() => res)
  const next = jest.fn()
  await updateProduct(
    { params: { venueId: 'v1', productId: 'p1' }, body, headers: {}, authContext: { userId: 'staff-1' } } as any,
    res,
    next,
  )
  return { res, next }
}

const choque = (columna: string) =>
  Object.assign(new Error('Unique constraint failed'), { code: 'P2002', meta: { target: ['venueId', columna] } })

beforeEach(() => jest.clearAllMocks())

describe('PUT /mobile/venues/:venueId/products/:productId con un código que ya es de otro producto', () => {
  it.each([
    ['gtin', { gtin: '750' }, 'El código de barras «750» ya lo tiene «Latte». Usa otro.'],
    ['sku', { sku: 'ABC-1' }, 'El SKU «ABC-1» ya lo tiene «Latte». Usa otro.'],
  ])('%s: 409 que dice quién lo tiene', async (columna, body, mensaje) => {
    const { res, next } = await editar(body, choque(columna), { name: 'Latte', active: true, deletedAt: null })

    expect(res.json).not.toHaveBeenCalled()
    expect(logAction).not.toHaveBeenCalled()
    expect(next.mock.calls[0][0]).toMatchObject({ statusCode: 409, message: mensaje })
    expect(db.product.findFirst).toHaveBeenLastCalledWith(expect.objectContaining({ where: { venueId: 'v1', ...body } }))
  })

  it('el dueño está eliminado (su código sigue ocupado): lo dice', async () => {
    const { next } = await editar({ gtin: '750' }, choque('gtin'), { name: 'Latte', active: false, deletedAt: new Date() })

    expect(next.mock.calls[0][0].message).toBe('El código de barras «750» es de «Latte», que está eliminado. Usa otro.')
  })

  it('regresión: otro error se lanza tal cual', async () => {
    const otro = new Error('sin conexión con la base')

    const { next } = await editar({ gtin: '750' }, otro)

    expect(next).toHaveBeenCalledWith(otro)
  })
})
