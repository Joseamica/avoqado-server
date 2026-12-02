/**
 * hz:5fad4f26:D13: `POST /tpv/.../orders/with-items` revisa los límites de cada grupo de extras del producto. La TPV crea la orden
 * ANTES de cobrar, así que un 400 no deja dinero cobrado. Caso: la CAJERA arma «Verde ×2», el DUEÑO baja el máximo de «Salsas» a 1.
 */
import { prismaMock } from '../../../__helpers__/setup'

jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { getBroadcastingService: jest.fn().mockReturnValue(null) },
}))

import { createOrderWithItems } from '@/services/tpv/order.tpv.service'

const salsas = {
  id: 'g-salsas',
  name: 'Salsas',
  active: true,
  required: false,
  allowMultiple: true,
  allowRepeat: false,
  minSelections: 0,
  maxSelections: 1,
}
const tortilla = { ...salsas, id: 'g-tortilla', name: 'Tortilla', required: true, minSelections: 1, maxSelections: 1 }

const venta = (modifierIds: string[]) =>
  ({
    staffId: 's1',
    items: [{ productId: 'p1', quantity: 1, modifierIds }],
    subtotal: 100 + modifierIds.length * 5,
    taxAmount: 0,
    discount: 0,
    total: 100 + modifierIds.length * 5,
  }) as any

beforeEach(() => {
  jest.clearAllMocks()
  prismaMock.venue.findUnique.mockResolvedValue({ id: 'v1', name: 'Un negocio', salesEnabled: true } as any)
  prismaMock.staffVenue.findUnique.mockResolvedValue({ id: 'sv1', active: true, staff: { id: 's1', active: true } } as any)
  prismaMock.product.findMany.mockResolvedValue([
    { id: 'p1', name: 'Flautas', price: 100, categoryId: 'c1', soldByWeight: false, category: { name: 'Comida' } },
  ] as any)
  prismaMock.modifier.findMany.mockImplementation(((args: any) =>
    Promise.resolve(
      ['verde', 'roja', 'maiz']
        .filter(id => args.where.id.in.includes(id))
        .map(id => ({ id, groupId: id === 'maiz' ? 'g-tortilla' : 'g-salsas', price: 5, maxQuantity: null, name: id })),
    )) as any)
  prismaMock.productModifierGroup.findMany.mockResolvedValue([
    { productId: 'p1', group: salsas },
    { productId: 'p1', group: tortilla },
  ] as any)
})

it('el caso de la tarjeta: dos salsas con máximo 1 ⇒ 400 EXTRAS_FUERA_DE_REGLA y no crea la orden', async () => {
  const error = await createOrderWithItems('v1', venta(['verde', 'roja', 'maiz'])).catch(e => e)
  expect(error).toMatchObject({ statusCode: 400, code: 'EXTRAS_FUERA_DE_REGLA' })
  expect(error.message).toContain('«Flautas»')
  expect(error.message).toContain('«Salsas» permite elegir máximo 1')
  expect(prismaMock.order.create).not.toHaveBeenCalled()
  expect(prismaMock.$transaction).not.toHaveBeenCalled()
})

it('un grupo obligatorio vacío ⇒ 400', async () => {
  const error = await createOrderWithItems('v1', venta(['verde'])).catch(e => e)
  expect(error).toMatchObject({ statusCode: 400, code: 'EXTRAS_FUERA_DE_REGLA' })
  expect(error.message).toContain('«Tortilla» es obligatorio')
})

it('la lectura de los grupos va por páginas, en orden fijo y sólo por los productos de la venta (Codex r1 #6)', async () => {
  await createOrderWithItems('v1', venta(['verde', 'roja', 'maiz'])).catch(() => null)
  const args = prismaMock.productModifierGroup.findMany.mock.calls[0][0] as any
  expect(args.where.productId.in).toEqual(['p1'])
  expect(args.take).toBeGreaterThan(0)
  expect(args.orderBy).toEqual({ id: 'asc' })
})

it('una falta en la SEGUNDA página de grupos también se rechaza (nada se recorta)', async () => {
  const relleno = Array.from({ length: 1000 }, (_, k) => ({
    id: `l${String(k).padStart(4, '0')}`,
    productId: 'p1',
    group: { ...salsas, id: `g-otro-${k}`, name: `Otro ${k}`, maxSelections: null },
  }))
  prismaMock.productModifierGroup.findMany
    .mockResolvedValueOnce(relleno as any)
    .mockResolvedValueOnce([{ id: 'l9999', productId: 'p1', group: salsas }] as any)
  const error = await createOrderWithItems('v1', venta(['verde', 'roja'])).catch(e => e)
  expect(error).toMatchObject({ statusCode: 400, code: 'EXTRAS_FUERA_DE_REGLA' })
  const segunda = prismaMock.productModifierGroup.findMany.mock.calls[1][0] as any
  expect(segunda.where.id).toEqual({ gt: 'l0999' })
})

it('reintento con la misma llave cuya orden ya existe (Codex r1 #7): devuelve la orden, no el 400', async () => {
  prismaMock.order.findUnique
    .mockResolvedValueOnce(null) // la búsqueda idempotente de arriba: el primer intento todavía no se confirmaba
    .mockResolvedValueOnce({ id: 'o-ganadora' } as any) // al revisar los extras ya existe
  ;(prismaMock.order as any).findUniqueOrThrow = jest.fn().mockResolvedValue({ id: 'o-ganadora', items: [], payments: [], table: null })
  const r = await createOrderWithItems('v1', { ...venta(['verde', 'roja', 'maiz']), externalId: 'llave-1' }).catch(e => e)
  expect(r).not.toBeInstanceOf(Error)
  expect(r).toMatchObject({ id: 'o-ganadora' })
  expect(prismaMock.order.create).not.toHaveBeenCalled()
})

it('regresión: dentro de los límites no se rechaza por los extras', async () => {
  const error = await createOrderWithItems('v1', venta(['verde', 'maiz'])).catch(e => e)
  expect(error?.code).not.toBe('EXTRAS_FUERA_DE_REGLA')
})

it('regresión: un renglón sin producto del catálogo (importe libre) no se revisa', async () => {
  prismaMock.product.findMany.mockResolvedValue([] as any)
  const error = await createOrderWithItems('v1', {
    staffId: 's1',
    items: [{ productId: null, quantity: 1, unitPrice: 50, name: 'Otro importe' }],
    subtotal: 50,
    taxAmount: 0,
    discount: 0,
    total: 50,
  } as any).catch(e => e)
  expect(error?.code).not.toBe('EXTRAS_FUERA_DE_REGLA')
  expect(prismaMock.productModifierGroup.findMany).not.toHaveBeenCalled()
})
