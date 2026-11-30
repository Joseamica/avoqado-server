/**
 * hz:bbfddc5d:D2: el catálogo de un negocio con ~1,000 productos se armaba de un jalón y retenía el hilo único del SERVIDOR
 * hasta 1.3 s. Ahora se lee en tandas (ids en orden, luego las filas) y se convierte a JSON en tandas. Contra un Postgres de
 * verdad, con más de dos tandas de productos, lo que sale tiene que ser IDÉNTICO, byte por byte, a como se armaba antes.
 *
 * TEST_DATABASE_URL=… npx jest --selectProjects=integration --runInBand --runTestsByPath tests/integration/dashboard/catalogoEnTandas.integration.test.ts
 */
import prisma from '@/utils/prismaClient'
import * as productService from '@/services/dashboard/product.dashboard.service'
import { computeInventoryAvailability } from '@/services/dashboard/product.dashboard.service'
import { getMenus } from '@/services/dashboard/menu.dashboard.service'
import { listProducts } from '@/controllers/mobile/product.mobile.controller'
import { getProductsHandler } from '@/controllers/dashboard/product.dashboard.controller'
import { vaciarCacheDelCatalogoMovil } from '@/services/mobile/catalogoMovil.cache'
import { createProductWithVariants } from '@/services/product-variants/productGroup.service'
import { productGroupInclude, withVariantFields } from '@/services/product-variants/variantPayload'
import { toLegacyProductPayload } from '@/utils/legacyProductPayload'
import { TANDA_DEL_CATALOGO } from '@/utils/enTandas'
import { crearNegocio, NegocioDePrueba } from '../product-variants/fixtures'

jest.mock('@/communication/sockets', () => ({ __esModule: true, default: { getBroadcastingService: () => null } }))

jest.setTimeout(180_000)

const replacer = (key: string, value: unknown) => (key === 'angelpayWebhookSecret' ? undefined : value)
const SUELTOS = TANDA_DEL_CATALOGO * 2 + 30 // más de dos tandas

/** El `include` del listado del panel/TPV tal cual estaba antes (con receta y modificadores, los defaults). */
const includeDelPanel = {
  category: true,
  inventory: true,
  ...productGroupInclude,
  modifierGroups: {
    include: { group: { include: { modifiers: { where: { active: true } } } } },
    orderBy: { displayOrder: 'asc' as const },
  },
  recipe: {
    include: {
      lines: {
        include: {
          rawMaterial: {
            select: {
              id: true,
              name: true,
              sku: true,
              unit: true,
              currentStock: true,
              minimumStock: true,
              avgCostPerUnit: true,
              active: true,
            },
          },
        },
      },
    },
  },
}

/** `getProducts` de antes: una sola lectura. */
async function productosDeAntes(venueId: string, orderBy: 'displayOrder' | 'name' = 'displayOrder') {
  const products = await prisma.product.findMany({
    where: { venueId, deletedAt: null },
    include: includeDelPanel,
    orderBy: orderBy === 'name' ? { name: 'asc' } : { displayOrder: 'asc' },
  })
  return products.map(p => ({ ...p, ...computeInventoryAvailability(p) })).map(withVariantFields)
}

/** `listProducts` del POS de antes: una sola lectura y `res.json`. */
async function cuerpoMovilDeAntes(venueId: string, catalogAt: string) {
  const products = await prisma.product.findMany({
    where: { venueId, active: true, deletedAt: null },
    include: {
      category: true,
      inventory: true,
      ...productGroupInclude,
      modifierGroups: {
        include: { group: { include: { modifiers: { where: { active: true } } } } },
        orderBy: { displayOrder: 'asc' as const },
      },
      recipe: {
        include: { lines: { include: { rawMaterial: { select: { id: true, name: true, currentStock: true, unit: true } } } } },
      },
    },
    orderBy: [{ category: { displayOrder: 'asc' } }, { displayOrder: 'asc' }, { name: 'asc' }],
  })
  const data = products.map(p => {
    const l = withVariantFields(toLegacyProductPayload(p))
    return { ...l, ...computeInventoryAvailability(l) }
  })
  return JSON.stringify({ success: true, data, catalogAt }, replacer)
}

/** `getMenus` de antes: los productos enteros dentro del árbol, una vez por menú. */
async function menusDeAntes(venueId: string) {
  const menus = await prisma.menu.findMany({
    where: { venueId },
    include: {
      categories: {
        where: { category: { deletedAt: null } },
        orderBy: { displayOrder: 'asc' },
        include: { category: { include: { products: { where: { deletedAt: null }, include: productGroupInclude } } } },
      },
    },
    orderBy: { displayOrder: 'asc' },
  })
  return menus.map(menu => ({
    ...menu,
    categories: menu.categories.map(a => ({ ...a, category: { ...a.category, products: a.category.products.map(withVariantFields) } })),
  }))
}

function respuestaFalsa() {
  let resolver: (texto: string) => void
  const texto = new Promise<string>(r => (resolver = r))
  const res: any = {
    status: () => res,
    type: () => res,
    json: (b: unknown) => resolver(JSON.stringify(b, replacer)),
    send: (b: string) => resolver(b),
  }
  return { res, texto }
}

/**
 * Codex r3: corre la descarga y, en cuanto termina su PRIMERA tanda de fichas, hace `escritura` desde otra conexión (como
 * otro aparato o el panel a la vez). Envuelve la transacción de la descarga para meterse entre tanda y tanda.
 */
async function conEscrituraEntreTandas<T>(descargar: () => Promise<T>, escritura: () => Promise<unknown>): Promise<T> {
  const original = prisma.$transaction.bind(prisma) as any
  let tandas = 0
  const espia = jest.spyOn(prisma, '$transaction').mockImplementation(((fn: any, opciones: any) =>
    original(async (tx: any) => {
      const product = new Proxy(tx.product, {
        get: (t, llave) =>
          llave !== 'findMany'
            ? t[llave]
            : async (args: any) => {
                const filas = await t.findMany(args)
                if (args.include && ++tandas === 1) await escritura()
                return filas
              },
      })
      return fn(new Proxy(tx, { get: (t, llave) => (llave === 'product' ? product : t[llave]) }))
    }, opciones)) as any)
  try {
    return await descargar()
  } finally {
    espia.mockRestore()
  }
}

describe('hz:bbfddc5d:D2 — catálogo en tandas: misma respuesta que de un jalón', () => {
  let n: NegocioDePrueba
  const extras: { menus: string[]; materias: string[]; grupos: string[] } = { menus: [], materias: [], grupos: [] }

  beforeAll(async () => {
    n = await crearNegocio('d2-tandas')
    const { venueId } = n
    const s = Date.now().toString(36)
    const cats = [n.categoryId, n.otraCategoriaId]
    for (let i = 0; i < 3; i++) {
      const c = await prisma.menuCategory.create({
        data: { venueId, name: `Extra ${i} ${s}`, slug: `extra-${i}-${s}`, displayOrder: 10 + i } as any,
      })
      cats.push(c.id)
    }
    await prisma.menuCategory.update({ where: { id: n.categoryId }, data: { displayOrder: 2 } })
    await prisma.menuCategory.update({ where: { id: n.otraCategoriaId }, data: { displayOrder: 1 } })
    for (let i = 0; i < 4; i++) {
      const g = await prisma.modifierGroup.create({
        data: { venueId, name: `Extras ${i} ${s}`, modifiers: { create: [0, 1, 2].map(k => ({ name: `Extra ${i}-${k}`, price: k * 5 })) } },
      })
      extras.grupos.push(g.id)
    }
    for (let i = 0; i < 5; i++) {
      const m = await prisma.rawMaterial.create({
        data: {
          venueId,
          name: `Insumo ${i} ${s}`,
          sku: `INS-${i}-${s}`,
          currentStock: 100 + i,
          unit: 'KILOGRAM',
          unitType: 'WEIGHT',
          minimumStock: 1,
          reorderPoint: 2,
          costPerUnit: 20,
          avgCostPerUnit: 20,
        } as any,
      })
      extras.materias.push(m.id)
    }
    const productos = await prisma.product.createManyAndReturn({
      data: Array.from({ length: SUELTOS }, (_, i) => ({
        venueId,
        categoryId: cats[i % cats.length],
        sku: `D2-${i}-${s}`,
        name: `Producto ${String(SUELTOS - i).padStart(4, '0')}`, // por nombre sale al revés que por displayOrder
        description: i % 2 ? `Descripción «${i}»` : null,
        price: 10 + (i % 50) + 0.5,
        displayOrder: i,
        active: i % 17 !== 0, // algunos inactivos: el POS no los manda, el panel sí
        trackInventory: i % 3 !== 0,
        inventoryMethod: i % 5 === 0 ? 'RECIPE' : i % 3 !== 0 ? 'QUANTITY' : null,
      })) as any,
      select: { id: true, inventoryMethod: true },
    })
    await prisma.inventory.createMany({ data: productos.map((p, i) => ({ productId: p.id, venueId, currentStock: 5 + (i % 9) })) as any })
    await prisma.productModifierGroup.createMany({
      data: productos.flatMap((p, i) =>
        Array.from({ length: i % 3 }, (_, k) => ({ productId: p.id, groupId: extras.grupos[(i + k) % 4], displayOrder: k })),
      ) as any,
    })
    for (const [i, p] of productos.entries()) {
      if (p.inventoryMethod !== 'RECIPE') continue
      const r = await prisma.recipe.create({ data: { productId: p.id, totalCost: 10, portionYield: 1 } as any })
      await prisma.recipeLine.createMany({
        data: [0, 1].map(k => ({
          recipeId: r.id,
          rawMaterialId: extras.materias[(i + k) % 5],
          quantity: 0.25 * (k + 1),
          unit: 'KILOGRAM',
        })) as any,
      })
    }
    await createProductWithVariants(
      venueId,
      {
        name: `Playera ${s}`,
        categoryId: n.categoryId,
        options: [
          { name: 'Talla', values: ['S', 'M'] },
          { name: 'Color', values: ['Rojo', 'Azul'] },
        ],
        variants: ['S', 'M'].flatMap(t => ['Rojo', 'Azul'].map(c => ({ values: [t, c], price: 199 }))),
      } as any,
      n.actor,
    )
    // Dos menús que comparten categorías: antes cada producto se leía una vez por menú.
    for (const [i, ids] of [cats, cats.slice(0, 3)].entries()) {
      const m = await prisma.menu.create({ data: { venueId, name: `Menú ${i} ${s}`, displayOrder: i } as any })
      extras.menus.push(m.id)
      await prisma.menuCategoryAssignment.createMany({
        data: ids.map((categoryId, j) => ({ menuId: m.id, categoryId, displayOrder: j })) as any,
      })
    }
  })

  afterAll(async () => {
    if (!n?.venueId) return
    const { venueId } = n
    await prisma.menuCategoryAssignment.deleteMany({ where: { menuId: { in: extras.menus } } })
    await prisma.menu.deleteMany({ where: { id: { in: extras.menus } } })
    await prisma.recipeLine.deleteMany({ where: { recipe: { product: { venueId } } } })
    await prisma.recipe.deleteMany({ where: { product: { venueId } } })
    await prisma.rawMaterial.deleteMany({ where: { id: { in: extras.materias } } })
    await prisma.productModifierGroup.deleteMany({ where: { product: { venueId } } })
    await prisma.productVariantValue.deleteMany({ where: { product: { venueId } } })
    await n.limpiar()
  })

  it('getProducts (panel y TPV): mismas filas, mismo orden, mismo JSON — por displayOrder y por nombre', async () => {
    for (const orderBy of ['displayOrder', 'name'] as const) {
      const nuevo = await productService.getProducts(n.venueId, { orderBy })
      const antes = await productosDeAntes(n.venueId, orderBy)
      expect(nuevo.length).toBeGreaterThan(TANDA_DEL_CATALOGO * 2)
      expect(JSON.stringify(nuevo, replacer)).toBe(JSON.stringify(antes, replacer))
    }
  })

  it('GET /dashboard/venues/:venueId/products: el cuerpo es el mismo que con res.json del sobre completo', async () => {
    const { res, texto } = respuestaFalsa()
    const req: any = { params: { venueId: n.venueId }, query: {}, app: { get: () => replacer }, correlationId: 'corr-d2' }
    await getProductsHandler(req, res, e => expect(e).toBeUndefined())
    const data = (await productosDeAntes(n.venueId)).map(toLegacyProductPayload)
    expect(await texto).toBe(JSON.stringify({ message: `Products for venue ${n.venueId}`, data, correlationId: 'corr-d2' }, replacer))
  })

  it('GET /mobile/venues/:venueId/products: idéntico al de antes (sin caché, como tras una venta)', async () => {
    vaciarCacheDelCatalogoMovil()
    const { res, texto } = respuestaFalsa()
    await listProducts({ params: { venueId: n.venueId }, app: { get: () => replacer } } as any, res, e => expect(e).toBeUndefined())
    const cuerpo = await texto
    expect(cuerpo).toBe(await cuerpoMovilDeAntes(n.venueId, JSON.parse(cuerpo).catalogAt))
  })

  it('Codex r3 · dos productos archivados JUNTOS a media descarga, en tandas distintas: salen los dos o ninguno (una sola foto)', async () => {
    const antes = await productService.getProducts(n.venueId)
    const [primero, ultimo] = [antes[0].id, antes[antes.length - 1].id]
    const archivarJuntos = () => prisma.product.updateMany({ where: { id: { in: [primero, ultimo] } }, data: { deletedAt: new Date() } })
    const restaurar = () => prisma.product.updateMany({ where: { id: { in: [primero, ultimo] } }, data: { deletedAt: null } })
    try {
      // Panel y TPV (`getProducts`)
      const panel = await conEscrituraEntreTandas(() => productService.getProducts(n.venueId), archivarJuntos)
      expect(panel.map(p => p.id)).toEqual(antes.map(p => p.id))
      await restaurar()
      // POS (`/mobile`), sin copia
      vaciarCacheDelCatalogoMovil()
      const movilAntes = JSON.parse(await cuerpoMovilDeAntes(n.venueId, 'X')).data.map((p: any) => p.id)
      const { res, texto } = respuestaFalsa()
      await conEscrituraEntreTandas(
        () => listProducts({ params: { venueId: n.venueId }, app: { get: () => replacer } } as any, res, e => expect(e).toBeUndefined()),
        () =>
          prisma.product.updateMany({
            where: { id: { in: [movilAntes[0], movilAntes[movilAntes.length - 1]] } },
            data: { deletedAt: new Date() },
          }),
      )
      expect(JSON.parse(await texto).data.map((p: any) => p.id)).toEqual(movilAntes)
      await prisma.product.updateMany({
        where: { id: { in: [movilAntes[0], movilAntes[movilAntes.length - 1]] } },
        data: { deletedAt: null },
      })
    } finally {
      await restaurar()
    }
  })

  it('Codex r3 · un producto movido de categoría a media descarga sale donde estaba, con su categoría de entonces (menús)', async () => {
    const antes = await getMenus(n.venueId)
    const asignaciones = antes[0].categories
    const origen = asignaciones[asignaciones.length - 1].category
    const destino = asignaciones[0].category
    const movido = (origen.products as any[])[origen.products.length - 1]
    expect(movido.categoryId).toBe(origen.id)
    try {
      const menus = await conEscrituraEntreTandas(
        () => getMenus(n.venueId),
        () => prisma.product.update({ where: { id: movido.id }, data: { categoryId: destino.id } }),
      )
      expect(JSON.stringify(menus, replacer)).toBe(JSON.stringify(antes, replacer))
    } finally {
      await prisma.product.update({ where: { id: movido.id }, data: { categoryId: origen.id } })
    }
  })

  it('getMenus (panel y TPV): idéntico al de antes, con categorías compartidas entre menús', async () => {
    const nuevo = await getMenus(n.venueId)
    expect(nuevo).toHaveLength(2)
    expect(JSON.stringify(nuevo, replacer)).toBe(JSON.stringify(await menusDeAntes(n.venueId), replacer))
  })
})
