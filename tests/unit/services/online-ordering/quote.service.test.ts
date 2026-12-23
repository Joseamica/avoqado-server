// tests/unit/services/online-ordering/quote.service.test.ts
import { Prisma } from '@prisma/client'
import { prismaMock } from '@tests/__helpers__/setup'

jest.mock('@/services/online-ordering/menu.service', () => ({
  ...jest.requireActual('@/services/online-ordering/menu.service'),
  loadCategoryVisibility: jest.fn(),
}))
jest.mock('@/services/online-ordering/settings.service', () => ({ __esModule: true, getSettings: jest.fn() }))

import { loadCategoryVisibility, ONLINE_PRODUCT_WHERE } from '@/services/online-ordering/menu.service'
import { getSettings } from '@/services/online-ordering/settings.service'
import { quoteCart, toPublicQuote } from '@/services/online-ordering/quote.service'

const D = (v: string) => new Prisma.Decimal(v)
const mod = (id: string, price: string) => ({ id, name: `mod-${id}`, price: D(price) })
const group = (o: Record<string, unknown> = {}) => ({
  group: {
    id: 'g1',
    name: 'Salsa',
    required: true,
    allowMultiple: false,
    minSelections: 1,
    maxSelections: 1,
    modifiers: [mod('m1', '0.00'), mod('m2', '10.00')],
    ...o,
  },
})
const flautas = {
  id: 'p-flautas',
  name: 'Flautas de pollo',
  sku: 'FLA-1',
  description: null,
  price: D('93.00'),
  imageUrl: null,
  categoryId: 'c1',
  category: { name: 'Flautas', availableFrom: '08:00', availableUntil: '23:00', availableDays: [] },
  modifierGroups: [group()],
}
const agua = {
  id: 'p-agua',
  name: 'Agua',
  sku: 'AGU-1',
  description: null,
  price: D('30.00'),
  imageUrl: null,
  categoryId: 'c2',
  category: { name: 'Bebidas', availableFrom: null, availableUntil: null, availableDays: [] },
  modifierGroups: [],
}
let ROWS: any[] = []

beforeEach(() => {
  ROWS = [flautas, agua]
  prismaMock.product.findMany.mockImplementation((async (a: any) => ROWS.filter(r => a.where.id.in.includes(r.id))) as any)
  ;(loadCategoryVisibility as jest.Mock).mockResolvedValue(() => true)
  ;(getSettings as jest.Mock).mockResolvedValue({ minOrderAmount: 0 })
})

describe('quoteCart', () => {
  it('suma precio + extras × cantidad, en pesos exactos, y lleva la categoría del renglón', async () => {
    const q = await quoteCart('v1', [{ productId: 'p-flautas', quantity: 2, modifiers: [{ modifierId: 'm2' }] }])
    expect(q.ok).toBe(true)
    // (93 + 10) × 2
    expect(q.lines[0].lineTotal.toFixed(2)).toBe('206.00')
    expect(q.lines[0].categoryName).toBe('Flautas')
    expect(q.subtotal.toFixed(2)).toBe('206.00')
    expect(q.total.toFixed(2)).toBe('206.00')
  })

  it('el mismo platillo con extras distintos son dos renglones', async () => {
    const q = await quoteCart('v1', [
      { productId: 'p-flautas', quantity: 1, modifiers: [{ modifierId: 'm1' }] },
      { productId: 'p-flautas', quantity: 1, modifiers: [{ modifierId: 'm2' }] },
    ])
    expect(q.ok).toBe(true)
    expect(q.lines).toHaveLength(2)
    expect(q.total.toFixed(2)).toBe('196.00')
  })

  it('consulta DIRECTO los productos pedidos con todos sus grupos; no usa la carta recortada (R17); evalúa sólo sus categorías con su horario propio (H4)', async () => {
    await quoteCart('v1', [
      { productId: 'p-flautas', quantity: 1, modifiers: [{ modifierId: 'm1' }] },
      { productId: 'p-flautas', quantity: 1, modifiers: [{ modifierId: 'm2' }] },
    ])
    const args = prismaMock.product.findMany.mock.calls[0][0] as any
    expect(args.where).toMatchObject({
      venueId: 'v1',
      id: { in: ['p-flautas'] },
      ...ONLINE_PRODUCT_WHERE,
      category: { active: true },
    })
    expect(args.take).toBe(50)
    expect(args.select.modifierGroups.take).toBe(21)
    expect(prismaMock.menuCategory.findMany).not.toHaveBeenCalled()
    expect(loadCategoryVisibility).toHaveBeenCalledWith('v1', expect.any(Date), [
      { id: 'c1', availableFrom: '08:00', availableUntil: '23:00', availableDays: [] },
    ])
  })

  it('un producto que no se vende en línea o es de otro negocio es PRODUCT_UNAVAILABLE', async () => {
    const q = await quoteCart('v1', [{ productId: 'otro-negocio', quantity: 1 }])
    expect(q.ok).toBe(false)
    expect(q.issues[0]).toMatchObject({ code: 'PRODUCT_UNAVAILABLE', productId: 'otro-negocio' })
  })

  it('con un grupo OBLIGATORIO más allá del tope de grupos, el renglón no se cotiza a medias (R17)', async () => {
    const opcional = (i: number) => group({ id: `g${i}`, required: false, minSelections: 0, modifiers: [mod(`x${i}`, '0.00')] })
    ROWS = [{ ...flautas, modifierGroups: [...Array.from({ length: 20 }, (_, i) => opcional(i)), group({ id: 'g-obligatorio' })] }]
    const q = await quoteCart('v1', [{ productId: 'p-flautas', quantity: 1 }])
    expect(q.ok).toBe(false)
    expect(q.issues[0]).toMatchObject({ code: 'PRODUCT_UNAVAILABLE', productId: 'p-flautas' })
  })

  it.each([
    ['obligatorio sin opciones activas', { modifiers: [] }],
    ['selección única con mínimo de 2', { minSelections: 2, maxSelections: null }],
    ['mínimo mayor que el máximo', { allowMultiple: true, minSelections: 2, maxSelections: 1 }],
  ])('M-4: un platillo con un grupo imposible (%s) es PRODUCT_UNAVAILABLE, igual que en la carta', async (_caso, o) => {
    ROWS = [{ ...flautas, modifierGroups: [group(o)] }]
    const q = await quoteCart('v1', [{ productId: 'p-flautas', quantity: 1, modifiers: [{ modifierId: 'm2' }] }])
    expect(q.ok).toBe(false)
    expect(q.issues).toEqual([
      { code: 'PRODUCT_UNAVAILABLE', productId: 'p-flautas', lineIndex: 0, message: 'Un producto de tu pedido ya no está disponible.' },
    ])
  })

  it('M-4: un grupo de VARIAS opciones con mínimo 3 y 2 activas se cotiza si se repite una (verde × 2 + roja × 1)', async () => {
    ROWS = [{ ...flautas, modifierGroups: [group({ allowMultiple: true, minSelections: 3, maxSelections: null })] }]
    const q = await quoteCart('v1', [
      { productId: 'p-flautas', quantity: 1, modifiers: [{ modifierId: 'm1', quantity: 2 }, { modifierId: 'm2' }] },
    ])
    expect(q.issues).toEqual([])
    expect(q.ok).toBe(true)
    expect(q.lines[0].lineTotal.toFixed(2)).toBe('103.00') // 93 + 0 × 2 + 10
  })

  it('M-5: cada aviso dice en qué renglón del carrito está (el mismo platillo puede ir dos veces)', async () => {
    const q = await quoteCart('v1', [
      { productId: 'p-flautas', quantity: 1, modifiers: [{ modifierId: 'm2' }] },
      { productId: 'p-flautas', quantity: 1 }, // le falta la salsa obligatoria
      { productId: 'p-agua', quantity: 0 },
      { productId: 'no-existe', quantity: 1 },
      { productId: 'p-flautas', quantity: 1, modifiers: [{ modifierId: 'de-otro-producto' }, { modifierId: 'm1' }] },
    ])
    expect(q.issues.map(i => [i.code, i.lineIndex])).toEqual([
      ['MODIFIER_GROUP_REQUIRED', 1],
      ['QUANTITY_INVALID', 2],
      ['PRODUCT_UNAVAILABLE', 3],
      ['MODIFIER_INVALID', 4],
    ])
    expect((await quoteCart('v1', [])).issues[0]).not.toHaveProperty('lineIndex') // los avisos del carrito entero no llevan renglón
  })

  it('un producto de una categoría cuyo menú no aplica ahora es PRODUCT_UNAVAILABLE', async () => {
    ;(loadCategoryVisibility as jest.Mock).mockResolvedValue(() => false)
    const q = await quoteCart('v1', [{ productId: 'p-agua', quantity: 1 }])
    expect(q.issues[0]).toMatchObject({ code: 'PRODUCT_UNAVAILABLE' })
  })

  it('un extra ajeno al producto es MODIFIER_INVALID y no inventa precio', async () => {
    const q = await quoteCart('v1', [{ productId: 'p-flautas', quantity: 1, modifiers: [{ modifierId: 'de-otro-producto' }] }])
    expect(q.ok).toBe(false)
    expect(q.issues.map(i => i.code)).toContain('MODIFIER_INVALID')
  })

  it('un grupo requerido sin selección es MODIFIER_GROUP_REQUIRED', async () => {
    const q = await quoteCart('v1', [{ productId: 'p-flautas', quantity: 1 }])
    expect(q.ok).toBe(false)
    expect(q.issues[0]).toMatchObject({ code: 'MODIFIER_GROUP_REQUIRED', groupId: 'g1' })
  })

  it('un grupo de selección única no admite dos opciones', async () => {
    const q = await quoteCart('v1', [{ productId: 'p-flautas', quantity: 1, modifiers: [{ modifierId: 'm1' }, { modifierId: 'm2' }] }])
    expect(q.ok).toBe(false)
    expect(q.issues.map(i => i.code)).toContain('MODIFIER_GROUP_SINGLE')
  })

  it('D6: un extra ×N se guarda por UNIDAD del platillo y el total lo multiplica por ambas cantidades', async () => {
    ROWS = [{ ...flautas, modifierGroups: [group({ allowMultiple: true, required: false, minSelections: 0, maxSelections: null })] }]
    const q = await quoteCart('v1', [{ productId: 'p-flautas', quantity: 3, modifiers: [{ modifierId: 'm2', quantity: 2 }] }])
    expect(q.ok).toBe(true)
    // (93 + 10 × 2) × 3
    expect(q.lines[0].lineTotal.toFixed(2)).toBe('339.00')
    // por unidad del platillo, y el precio del extra es el unitario (no multiplicado por la cantidad del platillo)
    expect(q.lines[0].modifiers[0].quantity).toBe(2)
    expect(q.lines[0].modifiers[0].unitPrice.toFixed(2)).toBe('10.00')
  })

  it('respeta el máximo de selecciones de un grupo múltiple', async () => {
    ROWS = [
      {
        ...flautas,
        modifierGroups: [
          group({
            allowMultiple: true,
            required: false,
            minSelections: 0,
            maxSelections: 1,
            modifiers: [mod('m1', '5.00'), mod('m2', '5.00')],
          }),
        ],
      },
    ]
    const q = await quoteCart('v1', [{ productId: 'p-flautas', quantity: 1, modifiers: [{ modifierId: 'm1' }, { modifierId: 'm2' }] }])
    expect(q.issues.map(i => i.code)).toContain('MODIFIER_GROUP_MAX')
  })

  it('rechaza cantidades fuera de rango y carritos vacíos', async () => {
    expect((await quoteCart('v1', [{ productId: 'p-agua', quantity: 0 }])).issues[0].code).toBe('QUANTITY_INVALID')
    expect((await quoteCart('v1', [{ productId: 'p-agua', quantity: 21 }])).issues[0].code).toBe('QUANTITY_INVALID')
    expect((await quoteCart('v1', [])).issues[0].code).toBe('EMPTY_CART')
  })

  it('avisa si no llega al mínimo del negocio', async () => {
    ;(getSettings as jest.Mock).mockResolvedValue({ minOrderAmount: 100 })
    const q = await quoteCart('v1', [{ productId: 'p-agua', quantity: 1 }])
    expect(q.ok).toBe(false)
    expect(q.issues[0]).toMatchObject({ code: 'BELOW_MINIMUM' })
    expect(q.minOrderAmount.toFixed(2)).toBe('100.00')
  })

  it('recorta la nota a 300 caracteres', async () => {
    const q = await quoteCart('v1', [{ productId: 'p-agua', quantity: 1, note: 'x'.repeat(500) }])
    expect(q.lines[0].note).toHaveLength(300)
  })

  // hz:05efe1a4:D2: el carrito dice «desde tu primera clase» o «desde tu primera cita» según lo que trae el paquete.
  it('packContents lleva los tipos de lo que trae sólo si el paquete cuenta desde la primera', async () => {
    const q = await quoteCart('v1', [{ productId: 'p-agua', quantity: 1 }])
    const snapshot = { name: 'Facial x8', validityDays: 30, items: [{ productId: 'facial', quantity: 8, unlimited: false }] }
    const pack = { lineIndex: 0, creditPackId: 'cp1', name: 'Facial x8', unitPrice: D('800'), lineTotal: D('800'), snapshot }
    const contenido = (extra: object) => toPublicQuote({ ...q, packs: [{ ...pack, ...extra }] } as never).packs![0].packContents
    expect(contenido({})).not.toHaveProperty('productTypes')
    expect(contenido({ productTypes: ['APPOINTMENTS_SERVICE'] })).toMatchObject({ productTypes: ['APPOINTMENTS_SERVICE'] })
  })

  it('toPublicQuote entrega números en pesos con 2 decimales', async () => {
    const q = await quoteCart('v1', [{ productId: 'p-agua', quantity: 2 }])
    const pub = toPublicQuote(q)
    expect(pub.total).toBe(60)
    expect(pub.lines[0]).toMatchObject({ productId: 'p-agua', quantity: 2, unitPrice: 30, lineTotal: 60 })
  })
})

describe('quoteCart en modo caja (F12, «Ya llegó»: la clienta ya está en el mostrador)', () => {
  it('no exige el pedido mínimo y pide la visibilidad sin el horario del día', async () => {
    ;(getSettings as jest.Mock).mockResolvedValue({ minOrderAmount: 100 })
    const q = await quoteCart('v1', [{ productId: 'p-agua', quantity: 1 }], { modoCaja: true })
    expect(q.ok).toBe(true)
    expect(q.issues).toEqual([])
    expect(q.total.toFixed(2)).toBe('30.00')
    expect(loadCategoryVisibility).toHaveBeenCalledWith(
      'v1',
      expect.any(Date),
      [{ id: 'c2', availableFrom: null, availableUntil: null, availableDays: [] }],
      { modoCaja: true },
    )
  })

  it('lo demás no se salta: un producto que ya no se vende, uno cuyo menú venció por fecha y un extra ajeno siguen sin cotizarse', async () => {
    expect((await quoteCart('v1', [{ productId: 'otro-negocio', quantity: 1 }], { modoCaja: true })).issues[0]).toMatchObject({
      code: 'PRODUCT_UNAVAILABLE',
    })
    ;(loadCategoryVisibility as jest.Mock).mockResolvedValue(() => false) // lo que la visibilidad de caja descarta (p. ej. un menú vencido)
    expect((await quoteCart('v1', [{ productId: 'p-agua', quantity: 1 }], { modoCaja: true })).issues[0]).toMatchObject({
      code: 'PRODUCT_UNAVAILABLE',
    })
    ;(loadCategoryVisibility as jest.Mock).mockResolvedValue(() => true)
    const extra = await quoteCart('v1', [{ productId: 'p-flautas', quantity: 1, modifiers: [{ modifierId: 'ajeno' }] }], { modoCaja: true })
    expect(extra.ok).toBe(false)
    expect(extra.issues.map(i => i.code)).toContain('MODIFIER_INVALID')
  })
})
