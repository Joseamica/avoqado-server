import { AsyncLocalStorage } from 'async_hooks'
import { operationHash } from '@/utils/operationHash'
import { text } from './respond'

/**
 * hz:39ee10e9:D4 (dirección del founder, 26-dic). Lo que la herramienta le dice al catálogo sobre su propia vista previa, en vez de que el
 * catálogo lo adivine por los argumentos: en quién cae lo que buscó y si repetirlo hace daño. No sale en la respuesta ni cambia su esquema.
 */
type Vista = { venueId?: unknown; visto?: string; cae?: string; repite?: string }
const actual = new AsyncLocalStorage<Vista>()

/** `visto`: en quién cayó la vista previa que se está confirmando. */
export const conVista = <T>(vista: Vista, correr: () => T): T => actual.run(vista, correr)

/**
 * Una búsqueda por texto se repite al confirmar y hoy puede caer en otra ficha. Se llama con los ids que encontró, ANTES de separar vista
 * previa y confirmación: `if (otro) return otro`.
 */
export function cayoEnOtro(ids: unknown) {
  const vista = actual.getStore()
  if (!vista) return null
  vista.cae = operationHash([ids])
  if (vista.visto === undefined || vista.visto === vista.cae) return null
  return text({
    ok: false,
    stale: true,
    needsInput: true,
    error: 'Lo que encontró la búsqueda ya no es lo que mostró la vista previa: no se aplicó nada. Pide otra vista previa y muéstrala.',
  })
}

/**
 * Sólo en la vista previa de lo que, pedido otra vez, suma, resta, cobra, manda o crea de nuevo: con qué se reconoce que es el mismo cambio
 * (la ficha exacta y cuánto, no las palabras). Con eso se avisa «ya se confirmó hace 3 min». Lo que fija un valor no lo llama.
 */
export function siSeRepite(cambio: unknown): void {
  const vista = actual.getStore()
  if (vista) vista.repite = operationHash([vista.venueId ?? null, cambio])
}
