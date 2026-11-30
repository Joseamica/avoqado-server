/**
 * hz:bbfddc5d:D2: leer y convertir el catálogo en tandas, cediendo el hilo entre una y otra, sin cambiar ni un byte de lo
 * que sale. Un negocio con ~1,000 productos retenía el hilo único del SERVIDOR hasta 1.3 s por bajada.
 */
import { Prisma } from '@prisma/client'
import { leerEnTandas, listaJsonEnTandas, TANDA_DEL_CATALOGO } from '@/utils/enTandas'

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
