/**
 * hz:bbfddc5d:D2: `getMenus` (DASHBOARD y TPV) leía cada producto una vez POR MENÚ, todo de un jalón: con ~1,000 productos
 * y varios menús retenía el hilo. Ahora el menú sólo trae los ids y los productos se leen aparte, en tandas y una vez cada
 * uno. Lo que sale tiene que ser idéntico a lo de antes.
 */
import { Prisma } from '@prisma/client'
import { prismaMock } from '@tests/__helpers__/setup'
import * as menuService from '@/services/dashboard/menu.dashboard.service'
import { withVariantFields } from '@/services/product-variants/variantPayload'
import { TANDA_DEL_CATALOGO } from '@/utils/enTandas'

jest.mock('@/communication/sockets', () => ({ __esModule: true, default: { getBroadcastingService: jest.fn().mockReturnValue(null) } }))

const producto = (i: number, categoryId: string) => ({
  id: `p${String(i).padStart(3, '0')}`,
  categoryId,
  name: `Producto ${i}`,
  price: new Prisma.Decimal(`${i}.50`),
  createdAt: new Date(Date.UTC(2026, 10, 1, 12, 0, i % 60)),
  productGroupId: i % 3 === 0 ? 'g1' : null,
  productGroup: i % 3 === 0 ? { id: 'g1', name: 'Playera', imageUrl: null } : null,
  variantValues:
    i % 3 === 0
      ? [
          { option: { name: 'Color', position: 1 }, optionValue: { value: 'Rojo', position: 0 } },
          { option: { name: 'Talla', position: 0 }, optionValue: { value: 'M', position: 1 } },
        ]
      : [],
})

/** Lo que Prisma devolvía con el `include` completo: cada menú con sus categorías y, dentro, los productos enteros. */
function arbolCompleto() {
  const c1 = { id: 'c1', name: 'Bebidas', displayOrder: 0, products: Array.from({ length: 90 }, (_, i) => producto(i, 'c1')) }
  const c2 = { id: 'c2', name: 'Panes', displayOrder: 1, products: Array.from({ length: 80 }, (_, i) => producto(100 + i, 'c2')) }
  const asignar = (menuId: string, c: any, displayOrder: number) => ({
    id: `${menuId}-${c.id}`,
    menuId,
    categoryId: c.id,
    displayOrder,
    category: c,
  })
  return [
    { id: 'm1', name: 'Mañana', displayOrder: 0, categories: [asignar('m1', c1, 0), asignar('m1', c2, 1)] },
    { id: 'm2', name: 'Tarde', displayOrder: 1, categories: [asignar('m2', c2, 0)] },
  ]
}

/** `getMenus` tal cual era antes: el árbol completo, y `withVariantFields` a cada producto de cada menú. */
const comoAntes = (menus: any[]) =>
  menus.map(menu => ({
    ...menu,
    categories: menu.categories.map((a: any) => ({
      ...a,
      category: { ...a.category, products: a.category.products.map(withVariantFields) },
    })),
  }))

describe('hz:bbfddc5d:D2 — getMenus lee los productos en tandas, una vez cada uno', () => {
  it('mismo resultado que antes, sin leer de más ni pedir más de una tanda por consulta', async () => {
    const completo = arbolCompleto()
    const porId = new Map(completo.flatMap(m => m.categories.flatMap((a: any) => a.category.products)).map((p: any) => [p.id, p]))
    // El menú ahora trae sólo los ids (con el mismo filtro y en el mismo orden).
    prismaMock.menu.findMany.mockResolvedValue(
      completo.map(m => ({
        ...m,
        categories: m.categories.map((a: any) => ({
          ...a,
          category: { ...a.category, products: a.category.products.map((p: any) => ({ id: p.id })) },
        })),
      })) as never,
    )
    prismaMock.product.findMany.mockImplementation((async (arg: any) =>
      [...arg.where.id.in].reverse().map((id: string) => porId.get(id))) as never)

    const menus = await menuService.getMenus('venue-1')

    expect(JSON.stringify(menus)).toBe(JSON.stringify(comoAntes(completo)))
    const lecturas = prismaMock.product.findMany.mock.calls.map(([arg]: any[]) => arg)
    expect(lecturas.flatMap((l: any) => l.where.id.in).sort()).toEqual([...porId.keys()].sort()) // c2 está en dos menús: se lee una vez
    expect(lecturas.every((l: any) => l.where.id.in.length <= TANDA_DEL_CATALOGO && l.where.deletedAt === null)).toBe(true)
    expect(lecturas).toHaveLength(Math.ceil(porId.size / TANDA_DEL_CATALOGO))
  })

  it('un producto que se borró entre las dos lecturas ya no sale (como si se hubiera leído un instante después)', async () => {
    prismaMock.menu.findMany.mockResolvedValue([
      { id: 'm1', categories: [{ categoryId: 'c1', category: { id: 'c1', products: [{ id: 'p1' }, { id: 'p2' }] } }] },
    ] as never)
    prismaMock.product.findMany.mockResolvedValue([{ id: 'p2', productGroup: null, variantValues: [] }] as never)

    const [menu] = await menuService.getMenus('venue-1')

    expect((menu.categories[0].category.products as any[]).map(p => p.id)).toEqual(['p2'])
  })
})
