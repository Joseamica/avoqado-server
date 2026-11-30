/**
 * hz:bbfddc5d:D2: leer y convertir el catálogo en tandas, cediendo el hilo entre una y otra, sin cambiar ni un byte de lo
 * que sale. Un negocio con ~1,000 productos retenía el hilo único del SERVIDOR hasta 1.3 s por bajada.
 */
import { Prisma } from '@prisma/client'
import { jsonEnTandas, leerEnTandas, listaJsonEnTandas, TANDA_DEL_CATALOGO } from '@/utils/enTandas'

/** El replacer de src/app.ts. */
const replacer = (key: string, value: unknown) => (key === 'angelpayWebhookSecret' ? undefined : value)

/** Cuántas vueltas del event loop pasaron mientras corría `fn` (si nunca cede, 0). */
async function vueltasDurante<T>(fn: () => Promise<T>): Promise<{ resultado: T; vueltas: number }> {
  let vueltas = 0
  let corriendo = true
  const girar = () => {
    if (!corriendo) return
    vueltas++
    setImmediate(girar)
  }
  setImmediate(girar)
  const resultado = await fn()
  corriendo = false
  return { resultado, vueltas }
}

describe('leerEnTandas', () => {
  it('nunca pide más de una tanda, devuelve en el orden de los ids aunque la base conteste en otro, y omite lo que ya no está', async () => {
    const ids = Array.from({ length: 250 }, (_, i) => `id-${249 - i}`)
    const pedidos: string[][] = []
    const filas = await leerEnTandas(ids, async tanda => {
      pedidos.push(tanda)
      return [...tanda]
        .sort()
        .filter(id => id !== 'id-7')
        .map(id => ({ id, n: Number(id.slice(3)) }))
    })

    expect(pedidos.map(t => t.length)).toEqual([100, 100, 50])
    expect(pedidos.flat()).toEqual(ids)
    expect(filas.map(f => f.id)).toEqual(ids.filter(id => id !== 'id-7'))
  })

  it('cede el hilo entre tanda y tanda (aunque cada lectura conteste al instante)', async () => {
    const ids = Array.from({ length: TANDA_DEL_CATALOGO * 3 }, (_, i) => `id-${i}`)
    const { vueltas } = await vueltasDurante(() => leerEnTandas(ids, async tanda => tanda.map(id => ({ id }))))
    expect(vueltas).toBeGreaterThanOrEqual(2)
  })

  it('sin ids no lee nada', async () => {
    const leer = jest.fn()
    expect(await leerEnTandas([], leer)).toEqual([])
    expect(leer).not.toHaveBeenCalled()
  })
})

describe('listaJsonEnTandas', () => {
  const producto = (i: number) => ({
    id: `p${i}`,
    price: new Prisma.Decimal(`${i}.50`),
    cost: null,
    createdAt: new Date(Date.UTC(2026, 10, 1, 12, 0, i % 60)),
    description: undefined, // undefined no sale, como en JSON.stringify
    name: `Café «${i}» \u2028 "x"`,
    angelpayWebhookSecret: 'nunca-sale',
    category: { id: 'c1', angelpayWebhookSecret: 'tampoco' },
    tags: ['a', undefined, () => 1],
    modifierGroups: [{ group: { modifiers: [{ price: new Prisma.Decimal('12.00') }] } }],
  })

  it('el texto es idéntico, byte por byte, a JSON.stringify(lista, replacer) — con Decimal, Date, undefined y el replacer de la app', async () => {
    const lista = Array.from({ length: 250 }, (_, i) => producto(i))
    expect(await listaJsonEnTandas(lista, replacer)).toBe(JSON.stringify(lista, replacer))
    expect(await listaJsonEnTandas(lista)).toBe(JSON.stringify(lista))
  })

  it('elementos raros salen igual que dentro de una lista (undefined y funciones como null), y la lista vacía es []', async () => {
    const lista = [undefined, null, 1, 'x', () => 1, { a: 1 }]
    expect(await listaJsonEnTandas(lista, replacer)).toBe(JSON.stringify(lista, replacer))
    expect(await listaJsonEnTandas([], replacer)).toBe('[]')
  })

  it('cede el hilo cada tanda', async () => {
    const lista = Array.from({ length: TANDA_DEL_CATALOGO * 3 }, (_, i) => producto(i))
    const { resultado, vueltas } = await vueltasDurante(() => listaJsonEnTandas(lista, replacer))
    expect(resultado).toBe(JSON.stringify(lista, replacer))
    expect(vueltas).toBeGreaterThanOrEqual(2)
  })
})

describe('jsonEnTandas (menús: entra hasta los productos)', () => {
  const RUTA = ['*', 'categories', '*', 'category', 'products', '*']
  const producto = (i: number) => ({
    id: `p${i}`,
    price: new Prisma.Decimal(`${i}.50`),
    createdAt: new Date(Date.UTC(2026, 10, 1, 12, 0, i % 60)),
    description: undefined,
    angelpayWebhookSecret: 'nunca-sale',
    variantOptions: i % 2 ? null : [{ name: 'Talla', value: 'M' }],
  })
  const menus = (porCategoria: number[]) => [
    {
      id: 'm1',
      name: 'Menú «uno»',
      createdAt: new Date('2026-11-01T00:00:00.000Z'),
      availableDays: ['MON', undefined],
      angelpayWebhookSecret: 'no',
      nota: undefined,
      categories: porCategoria.map((n, c) => ({
        id: `a${c}`,
        displayOrder: c,
        category: {
          id: `c${c}`,
          name: `Cat ${c}`,
          products: Array.from({ length: n }, (_, i) => producto(c * 1000 + i)),
          extra: undefined,
        },
      })),
      updatedAt: new Date('2026-11-02T00:00:00.000Z'),
    },
    { id: 'm2', categories: [], vacio: null },
  ]

  it('idéntico byte por byte a JSON.stringify(menus, replacer), con Decimal, Date, undefined y llaves que el replacer quita', async () => {
    for (const forma of [[3, 0, 250], [], [1]]) {
      const m = menus(forma)
      expect(await jsonEnTandas(m, RUTA, replacer)).toBe(JSON.stringify(m, replacer))
      expect(await jsonEnTandas(m, RUTA)).toBe(JSON.stringify(m))
    }
    expect(await jsonEnTandas([], RUTA, replacer)).toBe('[]')
  })

  it('cede el hilo dentro de UN menú grande: cada tanda de productos, aunque vengan en muchas categorías chicas', async () => {
    for (const forma of [[TANDA_DEL_CATALOGO * 3], Array.from({ length: 60 }, () => 5)]) {
      const m = menus(forma)
      const { resultado, vueltas } = await vueltasDurante(() => jsonEnTandas(m, RUTA, replacer))
      expect(resultado).toBe(JSON.stringify(m, replacer))
      expect(vueltas).toBeGreaterThanOrEqual(2)
    }
  })
})
