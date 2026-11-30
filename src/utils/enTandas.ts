import { Prisma } from '@prisma/client'

/**
 * hz:bbfddc5d:D2 (29-nov-2026): un negocio con ~1,000 productos retenía el hilo único del SERVIDOR 0.5–1.3 s por cada bajada
 * del catálogo (Better Stack, `[event-loop] hilo retenido`, `cpu-alta`). Medido: casi todo es Prisma convirtiendo la respuesta
 * entera del motor de un jalón, y luego `JSON.stringify` recorriéndola entera de otro. Las dos cosas corren en la misma vuelta
 * del event loop: mientras tanto nadie más se atiende, cobros incluidos.
 *
 * Estas piezas hacen EL MISMO trabajo en tandas y dejan pasar lo que espera entre una y otra: el bloque más largo ya no crece
 * con el catálogo. La respuesta no cambia.
 */

/**
 * Productos por tanda. Medido en local con 1,100 productos: el bloque más largo es ~12 ms con 100, ~30 con 200 y ~50 con 400;
 * en producción el mismo trabajo tardó ~6 veces más. Más chica, más idas a la base (cada tanda son ~9 consultas cortas).
 */
export const TANDA_DEL_CATALOGO = 100

/**
 * Todo lo de UNA descarga se lee dentro de una transacción REPEATABLE READ con estas opciones (Codex r3): leída en tandas sin
 * una misma foto, la respuesta podía mostrar un catálogo que nunca existió entero (dos variantes archivadas juntas que caían
 * en tandas distintas salían una sí y la otra no; un producto movido de categoría salía en la vieja con la nueva). Postgres
 * toma la foto en la primera consulta y todas las tandas la ven igual; sólo se lee, así que nunca choca con una escritura.
 * Entre tanda y tanda se sigue cediendo el hilo. Holgado: con ~3,300 productos la descarga tarda ~2 s en local.
 */
export const EN_UNA_SOLA_FOTO = {
  isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
  maxWait: 10_000,
  timeout: 60_000,
}

/** Suelta el hilo una vuelta: entra lo que estaba formado (otras peticiones, cobros). */
export const cederElHilo = () => new Promise<void>(resolve => setImmediate(resolve))

/**
 * Lee las filas de `ids` en tandas (`leer` recibe a lo más `tanda` ids) y las devuelve en el orden de `ids`, que es el de la
 * consulta original. Una fila que ya no vuelve (la borraron entre la lista y la tanda) se omite, como si se hubiera leído un
 * instante después.
 */
export async function leerEnTandas<T extends { id: string }>(
  ids: readonly string[],
  leer: (tanda: string[]) => Promise<T[]>,
  tanda = TANDA_DEL_CATALOGO,
): Promise<T[]> {
  const porId = new Map<string, T>()
  for (let i = 0; i < ids.length; i += tanda) {
    if (i > 0) await cederElHilo()
    for (const fila of await leer(ids.slice(i, i + tanda))) porId.set(fila.id, fila)
  }
  return ids.flatMap(id => {
    const fila = porId.get(id)
    return fila ? [fila] : []
  })
}

type Replacer = (this: unknown, key: string, value: unknown) => unknown

/**
 * El mismo texto que `JSON.stringify(lista, replacer)`, armado elemento por elemento y cediendo el hilo cada `tanda`.
 * Idéntico mientras el replacer deje pasar la llave '' (la raíz de cada elemento): el de `app.ts` sólo quita una llave con
 * nombre. Un elemento que JSON no representa (undefined, función) sale `null`, igual que dentro de una lista.
 */
export async function listaJsonEnTandas(lista: readonly unknown[], replacer?: Replacer, tanda = TANDA_DEL_CATALOGO): Promise<string> {
  const partes: string[] = []
  for (let i = 0; i < lista.length; i++) {
    if (i > 0 && i % tanda === 0) await cederElHilo()
    partes.push(JSON.stringify(lista[i], replacer as (key: string, value: unknown) => unknown) ?? 'null')
  }
  return `[${partes.join(',')}]`
}

/** Dónde están los productos en la respuesta de `getMenus`: menú → categorías → asignación → categoría → productos. */
export const RUTA_A_LOS_PRODUCTOS_DEL_MENU = ['*', 'categories', '*', 'category', 'products', '*'] as const

/**
 * El mismo texto que `JSON.stringify(valor, replacer)` para un árbol de objetos simples, entrando por `ruta` (una llave de
 * objeto, o '*' = cada elemento de una lista) y cediendo el hilo cada `tanda` elementos de la lista del final, cuenten de la
 * lista que cuenten. Lo que queda fuera de la ruta se convierte con el `JSON.stringify` de siempre. Mismas condiciones que
 * `listaJsonEnTandas`. Lo usan los menús (Codex r3: un menú de 1,000 productos se convertía sin una sola pausa).
 */
export async function jsonEnTandas(
  valor: unknown,
  ruta: readonly string[],
  replacer?: Replacer,
  tanda = TANDA_DEL_CATALOGO,
  hechos = { n: 0 },
): Promise<string | undefined> {
  const nativo = (v: unknown) => JSON.stringify(v, replacer as (key: string, value: unknown) => unknown)
  const [paso, ...resto] = ruta
  const conToJson = typeof (valor as { toJSON?: unknown } | null)?.toJSON === 'function'
  if (paso === undefined || valor === null || typeof valor !== 'object' || conToJson) return nativo(valor)
  if (paso === '*') {
    if (!Array.isArray(valor)) return nativo(valor)
    const partes: string[] = []
    for (const elemento of valor) {
      if (resto.length === 0) {
        if (hechos.n > 0 && hechos.n % tanda === 0) await cederElHilo()
        hechos.n++
      }
      partes.push((await jsonEnTandas(elemento, resto, replacer, tanda, hechos)) ?? 'null')
    }
    return `[${partes.join(',')}]`
  }
  if (Array.isArray(valor)) return nativo(valor)
  const partes: string[] = []
  for (const llave of Object.keys(valor)) {
    const actual = (valor as Record<string, unknown>)[llave]
    if (llave !== paso) {
      const par = nativo({ [llave]: actual }) // `{"llave":…}` o `{}` si no sale: mismo toJSON(llave) y replacer(llave)
      if (par !== '{}') partes.push(par!.slice(1, -1))
      continue
    }
    const v = replacer ? replacer.call(valor, llave, actual) : actual
    const texto = v === undefined ? undefined : await jsonEnTandas(v, resto, replacer, tanda, hechos)
    if (texto !== undefined) partes.push(`${JSON.stringify(llave)}:${texto}`)
  }
  return `{${partes.join(',')}}`
}
