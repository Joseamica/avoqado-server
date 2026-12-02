/**
 * hz:5fad4f26:D13: `POST /tpv/.../orders/with-items` revisa los límites de cada grupo de extras del producto. La TPV crea la orden
 * ANTES de cobrar, así que un 400 no deja dinero cobrado. Caso: la CAJERA arma «Verde ×2», el DUEÑO baja el máximo de «Salsas» a 1.
 * Sólo se rechaza desde la TPV 2.14.0 (versionCode 123): antes, el atajo del mosaico no pedía los extras (Codex r2 #1); con una TPV
 * vieja o sin versión la venta se crea y queda marcada en la bitácora.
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

const NUEVA = 123
const venta = (modifierIds: string[], extra: Record<string, unknown> = {}) =>
  ({
    staffId: 's1',
    items: [{ productId: 'p1', quantity: 1, modifierIds }],
    subtotal: 100 + modifierIds.length * 5,
    taxAmount: 0,
    discount: 0,
    total: 100 + modifierIds.length * 5,
    appVersionCode: NUEVA,
    ...extra,
  }) as any

const marcas = () =>
  (prismaMock.activityLog.create as jest.Mock).mock.calls.map(c => c[0].data).filter(d => d.action === 'VENTA_EXTRAS_FUERA_DE_REGLA')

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
    { id: 'l1', productId: 'p1', groupId: 'g-salsas' },
    { id: 'l2', productId: 'p1', groupId: 'g-tortilla' },
  ] as any)
  prismaMock.modifierGroup.findMany.mockImplementation(((args: any) =>
    Promise.resolve([salsas, tortilla].filter(g => args.where.id.in.includes(g.id)))) as any)
  prismaMock.$transaction.mockImplementation(async (cb: any) => (typeof cb === 'function' ? cb(prismaMock) : Promise.all(cb)))
  prismaMock.$queryRaw.mockResolvedValue([])
})

it('el caso de la tarjeta: dos salsas con máximo 1 ⇒ 400 EXTRAS_FUERA_DE_REGLA y no crea la orden', async () => {
  const error = await createOrderWithItems('v1', venta(['verde', 'roja', 'maiz'])).catch(e => e)
  expect(error).toMatchObject({ statusCode: 400, code: 'EXTRAS_FUERA_DE_REGLA' })
  expect(error.message).toContain('«Flautas»')
  expect(error.message).toContain('«Salsas» permite elegir máximo 1')
  expect(prismaMock.order.create).not.toHaveBeenCalled()
})

it('un grupo obligatorio vacío ⇒ 400', async () => {
  const error = await createOrderWithItems('v1', venta(['verde'])).catch(e => e)
  expect(error).toMatchObject({ statusCode: 400, code: 'EXTRAS_FUERA_DE_REGLA' })
  expect(error.message).toContain('«Tortilla» es obligatorio')
})

it('TPV anterior a la 2.14.0 (Codex r2 #1): no se rechaza; la venta se crea y queda marcada en la bitácora', async () => {
  prismaMock.order.create.mockResolvedValue({ id: 'o1' } as any)
  const error = await createOrderWithItems('v1', venta(['verde'], { appVersionCode: 122, externalId: 'k1' })).catch(e => e)
  expect(error?.code).not.toBe('EXTRAS_FUERA_DE_REGLA')
  expect(prismaMock.order.create).toHaveBeenCalledTimes(1)
  expect(marcas()).toEqual([
    expect.objectContaining({
      staffId: null,
      entity: 'Order',
      entityId: 'o1',
      data: expect.objectContaining({ faltas: [expect.stringContaining('«Tortilla» es obligatorio')], appVersionCode: 122 }),
    }),
  ])
})

it('TPV sin versión: tampoco se rechaza', async () => {
  prismaMock.order.create.mockResolvedValue({ id: 'o1' } as any)
  const error = await createOrderWithItems('v1', venta(['verde'], { appVersionCode: null })).catch(e => e)
  expect(error?.code).not.toBe('EXTRAS_FUERA_DE_REGLA')
  expect(prismaMock.order.create).toHaveBeenCalledTimes(1)
})

it('las reglas de los grupos salen de UNA consulta (Codex r2 #3), y las ligas por páginas y sólo de los productos de la venta', async () => {
  await createOrderWithItems('v1', venta(['verde', 'roja', 'maiz'])).catch(() => null)
  const ligas = prismaMock.productModifierGroup.findMany.mock.calls[0][0] as any
  expect(ligas.where.productId.in).toEqual(['p1'])
  expect(ligas.orderBy).toEqual({ id: 'asc' })
  expect(ligas.take).toBeGreaterThan(0)
  expect(prismaMock.modifierGroup.findMany).toHaveBeenCalledTimes(1)
  expect((prismaMock.modifierGroup.findMany.mock.calls[0][0] as any).where.id.in.sort()).toEqual(['g-salsas', 'g-tortilla'])
})

it('una falta en un grupo de la SEGUNDA página de ligas también se rechaza (nada se recorta)', async () => {
  const relleno = Array.from({ length: 1000 }, (_, k) => ({ id: `l${String(k).padStart(4, '0')}`, productId: 'p1', groupId: 'g-tortilla' }))
  prismaMock.productModifierGroup.findMany
    .mockResolvedValueOnce(relleno as any)
    .mockResolvedValueOnce([{ id: 'l9999', productId: 'p1', groupId: 'g-salsas' }] as any)
  const error = await createOrderWithItems('v1', venta(['verde', 'roja', 'maiz'])).catch(e => e)
  expect(error).toMatchObject({ statusCode: 400, code: 'EXTRAS_FUERA_DE_REGLA' })
  expect((prismaMock.productModifierGroup.findMany.mock.calls[1][0] as any).where.id).toEqual({ gt: 'l0999' })
})

it('reintento con la misma llave cuya orden ya existe (Codex r1 #7, r2 #4): espera el candado de la llave y devuelve la orden', async () => {
  prismaMock.order.findUnique
    .mockResolvedValueOnce(null) // la búsqueda idempotente de arriba: el primer intento todavía no se confirmaba
    .mockResolvedValueOnce({ id: 'o-ganadora' } as any) // ya con el candado de la llave
  ;(prismaMock.order as any).findUniqueOrThrow = jest.fn().mockResolvedValue({ id: 'o-ganadora', items: [], payments: [], table: null })
  const r = await createOrderWithItems('v1', venta(['verde', 'roja', 'maiz'], { externalId: 'llave-1' })).catch(e => e)
  expect(r).not.toBeInstanceOf(Error)
  expect(r).toMatchObject({ id: 'o-ganadora' })
  expect(prismaMock.$queryRaw).toHaveBeenCalled()
  expect(prismaMock.order.create).not.toHaveBeenCalled()
})

it('regresión: dentro de los límites no se rechaza ni se marca', async () => {
  const error = await createOrderWithItems('v1', venta(['verde', 'maiz'])).catch(e => e)
  expect(error?.code).not.toBe('EXTRAS_FUERA_DE_REGLA')
  expect(marcas()).toEqual([])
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
    appVersionCode: NUEVA,
  } as any).catch(e => e)
  expect(error?.code).not.toBe('EXTRAS_FUERA_DE_REGLA')
  expect(prismaMock.productModifierGroup.findMany).not.toHaveBeenCalled()
})
