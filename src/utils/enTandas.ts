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
