import { registerMenuTools } from '../../../src/mcp/tools/menu'
import type { McpScope } from '../../../src/mcp/scope'

const mockProductFindMany = jest.fn()
const mockProductFindFirst = jest.fn()

jest.mock('@/mcp/guard', () => ({
  createGuard: () => ({
    venueFilter: (v: string) => {
      if (v === 'foreign') throw new Error('ScopeError: venue out of scope')
      return { venueId: { in: [v] } }
    },
    requirePermission: jest.fn(),
  }),
}))
jest.mock('@/services/dashboard/product.dashboard.service', () => ({ updateProduct: jest.fn(), getProduct: jest.fn() }))
jest.mock('@/mcp/audit', () => ({ auditMcpWrite: jest.fn() }))
jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    product: {
      count: jest.fn().mockResolvedValue(0),
      findMany: (...a: unknown[]) => mockProductFindMany(...(a as [])),
      findFirst: (...a: unknown[]) => mockProductFindFirst(...(a as [])),
    },
  },
}))

const handlers = new Map<string, (a: Record<string, unknown>, e: unknown) => Promise<{ content: Array<{ text: string }> }>>()
const scope = { staffId: 's1', activeOrg: 'o1', allowedVenueIds: ['v1'], perVenueAccess: new Map() } as McpScope
const call = (args: Record<string, unknown>) => handlers.get('menu_item_detail')!(args, {})
const parse = (r: { content: Array<{ text: string }> }) => JSON.parse(r.content[0].text)

beforeAll(() => {
  registerMenuTools({ tool: (...a: unknown[]) => handlers.set(a[0] as string, a[a.length - 1] as never) } as never, scope)
})
beforeEach(() => jest.clearAllMocks())

describe('menu_item_detail', () => {
  it('rejects a venue outside the caller scope — no DB read (cross-tenant guard)', async () => {
    await expect(call({ venueId: 'foreign', name: 'x' })).rejects.toThrow('out of scope')
    expect(mockProductFindMany).not.toHaveBeenCalled()
  })

  it('returns the candidates (no detail fetch) when the name is ambiguous', async () => {
    mockProductFindMany.mockResolvedValueOnce([
      { id: 'p1', name: 'Hamburguesa Clásica', active: true, price: 120 },
      { id: 'p2', name: 'Hamburguesa BBQ', active: true, price: 150 },
    ])
    const out = parse(await call({ venueId: 'v1', name: 'hamburguesa' }))
    expect(out.found).toBe(false)
    expect(out.ambiguous).toBe(true)
    expect(mockProductFindFirst).not.toHaveBeenCalled()
  })

  it('computes real margin and maps modifier groups for a single match', async () => {
    mockProductFindMany.mockResolvedValueOnce([{ id: 'p1', name: 'Hamburguesa BBQ', active: true, price: 150 }])
    mockProductFindFirst.mockResolvedValueOnce({
      name: 'Hamburguesa BBQ',
      sku: 'BURG-BBQ',
      description: 'Con tocino',
      type: 'FOOD',
      price: 150,
      cost: 60,
      active: true,
      prepTime: 12,
      calories: 800,
      imageUrl: 'http://x/y.png',
      trackInventory: true,
      inventoryMethod: 'RECIPE',
      category: { name: 'Hamburguesas' },
      modifierGroups: [
        {
          group: {
            name: 'Extras',
            required: false,
            allowMultiple: true,
            minSelections: 0,
            maxSelections: 3,
            modifiers: [
              { name: 'Queso extra', price: 15 },
              { name: 'Tocino', price: 20 },
            ],
          },
        },
      ],
    })
    const out = parse(await call({ venueId: 'v1', name: 'bbq' }))

    expect(out.found).toBe(true)
    expect(out.item).toMatchObject({
      name: 'Hamburguesa BBQ',
      category: 'Hamburguesas',
      price: 150,
      cost: 60,
      hasImage: true,
      inventoryTracking: 'RECIPE',
    })
    expect(out.item.margin).toEqual({ amount: 90, percent: 60 })
    expect(out.item.modifierGroups[0]).toMatchObject({
      name: 'Extras',
      max: 3,
      options: [
        { name: 'Queso extra', extraPrice: 15 },
        { name: 'Tocino', extraPrice: 20 },
      ],
    })
  })

  it('returns margin: null (never estimated) when the item has no cost set', async () => {
    mockProductFindMany.mockResolvedValueOnce([{ id: 'p9', name: 'Agua', active: true, price: 25 }])
    mockProductFindFirst.mockResolvedValueOnce({
      name: 'Agua',
      sku: 'AGUA',
      description: null,
      type: 'BEVERAGE',
      price: 25,
      cost: null,
      active: true,
      prepTime: null,
      calories: null,
      imageUrl: null,
      trackInventory: false,
      inventoryMethod: null,
      category: { name: 'Bebidas' },
      modifierGroups: [],
    })
    const out = parse(await call({ venueId: 'v1', name: 'agua' }))
    expect(out.item.costSource).toBe('manual_product')
    expect(out.item.recipeStatus).toBe('not_checked')
    expect(out.item.recipeGuidance).toContain('get_recipe')
    expect(out.item.cost).toBeNull()
    expect(out.item.margin).toBeNull()
    expect(out.item.inventoryTracking).toBeNull()
  })

  it('muestra el SKU de cada extra (código en la caja externa) sólo cuando lo tiene', async () => {
    mockProductFindMany.mockResolvedValueOnce([{ id: 'p3', name: 'Latte', active: true, price: 60 }])
    mockProductFindFirst.mockResolvedValueOnce({
      name: 'Latte',
      sku: 'LATTE',
      description: null,
      type: 'BEVERAGE',
      price: 60,
      cost: null,
      active: true,
      prepTime: null,
      calories: null,
      imageUrl: null,
      trackInventory: false,
      inventoryMethod: null,
      category: { name: 'Bebidas' },
      modifierGroups: [
        {
          group: {
            name: 'Extras',
            required: false,
            allowMultiple: true,
            minSelections: 0,
            maxSelections: 2,
            modifiers: [
              { name: 'Shot de espresso', price: 15, sku: 'P000672' },
              { name: 'Sin azúcar', price: 0, sku: null }, // así lo devuelve la base cuando no tiene
            ],
          },
        },
      ],
    })
    const out = parse(await call({ venueId: 'v1', name: 'latte' }))
    expect(out.item.modifierGroups[0].options).toEqual([
      expect.objectContaining({ name: 'Shot de espresso', sku: 'P000672' }),
      { name: 'Sin azúcar', extraPrice: 0 }, // sin SKU no lleva la llave, ni siquiera con null
    ])
  })
})

describe('plan 5 (D6) · el MCP no muestra ni «des-86» productos archivados', () => {
  const tool = (nombre: string) => (args: Record<string, unknown>) => handlers.get(nombre)!(args, {})
  const pideVigentes = expect.objectContaining({ where: expect.objectContaining({ deletedAt: null }) })

  it('list_menu', async () => {
    mockProductFindMany.mockResolvedValueOnce([])
    await tool('list_menu')({ venueId: 'v1' })
    expect(mockProductFindMany).toHaveBeenLastCalledWith(pideVigentes)
  })

  it('menu_item_detail y set_menu_item_active buscan el nombre sólo entre vigentes', async () => {
    mockProductFindMany.mockResolvedValueOnce([])
    await call({ venueId: 'v1', name: 'Café' })
    expect(mockProductFindMany).toHaveBeenLastCalledWith(pideVigentes)

    mockProductFindMany.mockResolvedValueOnce([])
    await tool('set_menu_item_active')({ venueId: 'v1', name: 'Café', active: false })
    expect(mockProductFindMany).toHaveBeenLastCalledWith(pideVigentes)
  })
})

// hz:cf6cbc51:D1 — el dueño pregunta por chat «¿este servicio cobra al reservar?»: la ficha lo dice.
describe('menu_item_detail — pago por adelantado del servicio', () => {
  const ficha = (type: string, upfrontPolicy: string | null) => ({
    name: 'Corte',
    sku: 'S1',
    description: null,
    type,
    price: 250,
    cost: null,
    active: true,
    prepTime: null,
    calories: null,
    imageUrl: null,
    upfrontPolicy,
    trackInventory: false,
    inventoryMethod: null,
    category: { name: 'Servicios' },
    modifierGroups: [],
  })

  it('un servicio trae su política; «inherit» si la base no dice nada', async () => {
    mockProductFindMany.mockResolvedValue([{ id: 'p1', name: 'Corte', active: true, price: 250 }])
    mockProductFindFirst.mockResolvedValueOnce(ficha('APPOINTMENTS_SERVICE', 'required'))
    expect(parse(await call({ venueId: 'v1', name: 'corte' })).item.upfrontPayment).toBe('required')
    mockProductFindFirst.mockResolvedValueOnce(ficha('CLASS', null))
    expect(parse(await call({ venueId: 'v1', name: 'corte' })).item.upfrontPayment).toBe('inherit')
  })

  it('un platillo no lo trae (no se reserva)', async () => {
    mockProductFindMany.mockResolvedValue([{ id: 'p1', name: 'Corte', active: true, price: 250 }])
    mockProductFindFirst.mockResolvedValueOnce(ficha('FOOD', 'inherit'))
    expect(parse(await call({ venueId: 'v1', name: 'corte' })).item).not.toHaveProperty('upfrontPayment')
  })
})
