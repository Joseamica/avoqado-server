/**
 * hz:99e19f75:D2 · Una clase o una cita pueden costar $0 («Gratis»); un producto normal no.
 *
 * El alta del panel ya aceptaba $0 y la edición no: el estudio con clases de cooperación voluntaria las dejaba en $1, y cada llegada
 * abría una cuenta de $1 por cobrar.
 */
import { Decimal } from '@prisma/client/runtime/library'
import { prismaMock } from '../../__helpers__/setup'
import { BulkUpdateProductsSchema, CreateProductSchema, UpdateProductSchema } from '@/schemas/dashboard/menu.schema'
import { updateProduct } from '@/services/dashboard/product.dashboard.service'

jest.mock('@/services/master-catalog/catalogGovernance.service', () => ({
  assertLegacyCatalogGovernanceForVenue: jest.fn().mockResolvedValue(undefined),
  assertLegacyCatalogProductUpdateGovernance: jest.fn().mockResolvedValue({ id: 'p1', active: true }),
  assertLegacyProductReferencesForVenue: jest.fn().mockResolvedValue(undefined),
  writeLegacyServiceProductCreationAuditForVenue: jest.fn().mockResolvedValue(undefined),
}))
jest.mock('@/services/fiscal/encendidoIva.service', () => ({
  ...jest.requireActual('@/services/fiscal/encendidoIva.service'),
  registrarCambioDeIva: jest.fn().mockResolvedValue(undefined),
}))
jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { getBroadcastingService: jest.fn().mockReturnValue(null) },
}))

const CUID = 'cjld2cjxh0000qzrmn831i7rn'
const HUMAN = { type: 'HUMAN' as const, staffId: 'staff-1', impersonating: false }
const alta = (type: string, price: number) =>
  CreateProductSchema.safeParse({ params: { venueId: CUID }, body: { name: 'Yoga', sku: 'Y1', categoryId: CUID, type, price } })
const edicion = (body: Record<string, unknown>) => UpdateProductSchema.safeParse({ params: { venueId: CUID, productId: CUID }, body })

describe('el precio de $0 en el alta y la edición (hz:99e19f75:D2)', () => {
  it.each(['CLASS', 'APPOINTMENTS_SERVICE'])('%s se da de alta en $0', type => {
    expect(alta(type, 0).success).toBe(true)
  })

  it.each(['FOOD', 'REGULAR', 'SERVICE', 'EVENT'])('%s en $0 se rechaza con el mensaje de siempre', type => {
    const r = alta(type, 0)
    expect(r.success).toBe(false)
    if (!r.success) expect(r.error.issues[0]).toMatchObject({ message: 'El precio debe ser mayor a cero', path: ['body', 'price'] })
  })

  it('la edición deja pasar $0: el tipo guardado lo decide updateProduct', () => {
    expect(edicion({ price: 0 }).success).toBe(true)
  })

  it('un precio negativo o con milésimas se rechaza en todos', () => {
    for (const precio of [-1, 0.004]) {
      expect(alta('CLASS', precio).success).toBe(false)
      expect(edicion({ price: precio }).success).toBe(false)
    }
  })

  it('el cambio masivo sigue sin aceptar $0', () => {
    expect(
      BulkUpdateProductsSchema.safeParse({ params: { venueId: CUID }, body: { productIds: [CUID], updates: { price: 0 } } }).success,
    ).toBe(false)
  })
})

describe('updateProduct decide con el tipo que queda guardado', () => {
  const guardado = (type: string, price: number) => ({
    id: 'p1',
    venueId: 'venue-1',
    name: 'Yoga',
    type,
    price: new Decimal(price),
    active: true,
    trackInventory: false,
    soldByWeight: false,
    category: { name: 'Clases' },
    modifierGroups: [],
  })
  const conProducto = (antes: { type: string; price: number }, despues: { type: string; price: number }) => {
    prismaMock.product.findFirst.mockResolvedValue(guardado(antes.type, antes.price) as never)
    prismaMock.product.findFirstOrThrow.mockResolvedValue(guardado(antes.type, antes.price) as never)
    prismaMock.product.update.mockResolvedValue(guardado(despues.type, despues.price) as never)
  }

  it.each(['CLASS', 'APPOINTMENTS_SERVICE'])('%s de $1 pasa a $0', async type => {
    conProducto({ type, price: 1 }, { type, price: 0 })
    await expect(updateProduct('venue-1', 'p1', { price: 0 } as never, HUMAN)).resolves.toMatchObject({ id: 'p1' })
  })

  it('una bebida no pasa a $0, aunque la edición no traiga el tipo', async () => {
    conProducto({ type: 'BEVERAGE', price: 50 }, { type: 'BEVERAGE', price: 0 })
    await expect(updateProduct('venue-1', 'p1', { price: 0 } as never, HUMAN)).rejects.toThrow('El precio debe ser mayor a cero')
  })

  it('una clase gratis no se vuelve producto normal en $0', async () => {
    conProducto({ type: 'CLASS', price: 0 }, { type: 'FOOD', price: 0 })
    // hz:3b3000c9:D4: lo que se agenda ya no cambia de tipo, así que se niega antes de mirar el precio.
    await expect(updateProduct('venue-1', 'p1', { type: 'FOOD' } as never, HUMAN)).rejects.toThrow('no se le puede cambiar el tipo')
  })

  it('un producto viejo en $0 deja cambiar lo demás', async () => {
    conProducto({ type: 'FOOD', price: 0 }, { type: 'FOOD', price: 0 })
    await expect(updateProduct('venue-1', 'p1', { name: 'Agua' } as never, HUMAN)).resolves.toMatchObject({ id: 'p1' })
  })
})
