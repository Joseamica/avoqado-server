/**
 * hz:e8fc64b1:D7: la app dice con qué forma de venta vio el precio que manda (`expectedSoldByWeight`). Si otra persona ya pasó el
 * producto de pieza a kilo, $28 por pieza no puede quedar como $28 por kilo: 409 y no se escribe nada. Opcional: sin él, igual que hoy.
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
jest.mock('@/services/fiscal/encendidoIva.service', () => ({ registrarCambioDeIva: jest.fn() }))
jest.mock('@/services/product-variants/groupOwnedFields', () => ({ assertNoGroupOwnedChanges: jest.fn() }))
jest.mock('@/services/commerce-channels/shopify/shopify.store.service', () => ({ ajustarParejaAlProducto: jest.fn() }))
jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))

import { Decimal } from '@prisma/client/runtime/library'
import prisma from '@/utils/prismaClient'
import { updateProduct } from '@/controllers/mobile/product.mobile.controller'
import { logAction } from '@/services/dashboard/activity-log.service'

const db = prisma as any
const noEncontrado = Object.assign(new Error('Record to update not found.'), { code: 'P2025' })

/** El producto guardado se vende por kilo; `update` se comporta como Prisma: si el `where` no casa, P2025. */
async function editar(body: Record<string, unknown>, fallo?: Error) {
  const guardado = { id: 'p1', type: 'REGULAR', soldByWeight: true, price: new Decimal(180), cost: null, trackInventory: false }
  db.product.findFirst = jest.fn().mockResolvedValue({ ...guardado, active: true, productGroupId: null })
  db.product.findFirstOrThrow = jest.fn().mockResolvedValue({ ...guardado, ivaTratamiento: 'IVA_16', taxRate: 0.16, objetoImp: '02' })
  db.venueIvaPorProducto.count = jest.fn().mockResolvedValue(0)
  db.product.update = jest.fn(async ({ where, data }: any) => {
    if (fallo) throw fallo
    if ('soldByWeight' in where && where.soldByWeight !== guardado.soldByWeight) throw noEncontrado
    return { ...guardado, venueId: 'v1', name: 'Queso', inventoryMethod: null, inventory: null, ...data }
  })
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

beforeEach(() => jest.clearAllMocks())

describe('PUT /mobile/venues/:venueId/products/:productId con la forma de venta que vio la app', () => {
  it('ya se vende por kilo y el precio se vio por pieza: 409 PRODUCT_CHANGED, sin Bitácora', async () => {
    const { res, next } = await editar({ price: 28, expectedSoldByWeight: false })

    expect(res.json).not.toHaveBeenCalled()
    expect(next.mock.calls[0][0]).toMatchObject({ statusCode: 409, code: 'PRODUCT_CHANGED' })
    expect(logAction).not.toHaveBeenCalled()
  })

  it('sigue como se vio: guarda, y lo esperado no se escribe como dato del producto', async () => {
    const { res, next } = await editar({ price: 200, expectedSoldByWeight: true })

    expect(next).not.toHaveBeenCalled()
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }))
    expect(db.product.update.mock.calls[0][0].data).toEqual({ price: 200 })
  })

  it.each([[undefined], [null], ['false']])(
    'COMPATIBILIDAD: sin un booleano (%p) no compara nada, como hoy',
    async expectedSoldByWeight => {
      const { next } = await editar({ price: 28, expectedSoldByWeight })

      expect(next).not.toHaveBeenCalled()
      expect(db.product.update.mock.calls[0][0].where).toEqual({ id: 'p1' })
    },
  )

  it('sin lo esperado, un P2025 sale tal cual: no se disfraza de «cambió mientras se guardaba»', async () => {
    const { next } = await editar({ price: 28 }, noEncontrado)

    expect(next).toHaveBeenCalledWith(noEncontrado)
  })
})
