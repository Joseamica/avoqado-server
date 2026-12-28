import { AsyncLocalStorage } from 'async_hooks'
import { LO_VISTO_CAMBIO } from '@/services/shared/loVistoCambio'
import { operationHash } from '@/utils/operationHash'
import { text } from './respond'

/**
 * hz:39ee10e9:D4 (dirección del founder, 26-dic). Lo que la herramienta le dice al catálogo sobre su propia vista previa, en vez de que el
 * catálogo lo adivine por los argumentos: en quién cae lo que buscó y si repetirlo hace daño. No sale en la respuesta ni cambia su esquema.
 */
type Vista = { visto?: string; cae?: string; repite?: { sin: string[]; con?: unknown; en?: unknown } }
const actual = new AsyncLocalStorage<Vista>()

/** Con uno de estos campos la herramienta reconoce sola la repetición: la base guarda esa llave con lo hecho. */
export const LLAVES_PROPIAS = ['idempotencyKey', 'clientKey', 'creationKey']

/** `visto`: en quién cayó la vista previa que se está confirmando. */
export const conVista = <T>(vista: Vista, correr: () => T): T => actual.run(vista, correr)

/**
 * Al confirmar se vuelve a leer la base, y hoy puede caer en otra ficha, otro precio u otro contenido. Se llama ANTES de separar vista previa
 * y confirmación con todo lo que la vista previa enseñó leído de la base y que el paso de aplicar vuelve a leer: `if (otro) return otro`.
 * Un saldo que sólo se enseña de referencia no va: cambiaría a cada rato y no cambia lo que se pidió.
 */
export function cayoEnOtro(visto: unknown) {
  const cambio = yaCambio(visto)
  return cambio && text(cambio)
}

/** También la contesta quien escribe con lo visto en su `where` y ya no lo encuentra, o su servicio (`loVistoCambio`). */
export const YA_CAMBIO = {
  ok: false,
  stale: true,
  needsInput: true,
  error: 'Lo que mostró la vista previa ya cambió: no se aplicó nada. Pide otra vista previa y muéstrala.',
}

/** Lo que sale después de guardar y puede fallar sin deshacer nada: nunca se da por hecho (Codex existencias r1 H12). */
export const saleAparte = (que: string) => `${que} sale aparte, y aquí no se confirma que haya llegado.`

/** Lo que se contesta cuando el servicio no pudo: `YA_CAMBIO` si se detuvo porque lo que se vio ya no era cierto; si no, su mensaje. */
export const porQueNo = (err: unknown) =>
  (err as { code?: string } | null)?.code === LO_VISTO_CAMBIO ? YA_CAMBIO : { ok: false, error: (err as Error).message }

/** Lo mismo, para la herramienta que contesta el objeto y no el texto. */
export function yaCambio(visto: unknown) {
  const vista = actual.getStore()
  if (!vista) return null
  vista.cae = operationHash([visto])
  if (vista.visto === undefined || vista.visto === vista.cae) return null
  return YA_CAMBIO
}

/**
 * Sólo en la vista previa de lo que, pedido otra vez, suma, resta, cobra, manda o crea de nuevo; lo que fija un valor no lo llama. La
 * herramienta sólo dice que repetir hace daño: con qué se reconoce lo decide `cambioPedido`, igual para todas.
 * - `sin`: los argumentos que sólo sirvieron para buscar (la ficha en que cayó ya va en `cayoEnOtro`) o que `con` dice mejor.
 * - `con`: lo que la vista previa CALCULÓ y la persona autoriza sin haberlo pedido (el total a devolver, la quincena en que cae). Sin él, dos
 *   cambios distintos pedidos con las mismas palabras parecerían el mismo (Codex r10 #4 y #5).
 * - `en`: en quién cae, cuando lo de `cayoEnOtro` trae además algo que este mismo cambio mueve (que un abono deje pagada la cuenta): con eso
 *   adentro, el segundo pedido se vería distinto y perdería su aviso (hz:39ee10e9:D9, Codex r2 #16).
 */
export function siSeRepite({ sin = [], con, en }: { sin?: string[]; con?: unknown; en?: unknown } = {}): void {
  const vista = actual.getStore()
  if (vista) vista.repite = { sin, con, en }
}

/** El motivo y la nota se redactan distinto cada vez, y el aviso lo dice; la llave es nueva en cada intento, y el id de otra creación no cambia nada. */
const NO_ES_EL_CAMBIO = ['reason', 'note', 'notes', 'nota', 'lastSeenCreationId', ...LLAVES_PROPIAS]

/**
 * Con qué se reconoce que piden lo mismo: TODO lo que se pidió, tal cual se escribió, y TODO lo que se vio. Escoger a mano qué comparar
 * juntaba cambios distintos (otro cliente, otro medio, otro premio: Codex r8 y r9), y pasar a minúsculas, dos referencias (r10 #6). Si algo
 * se escribió distinto, el aviso falta; nunca sobra.
 */
export function cambioPedido({ cae, repite }: Vista, pedido: Record<string, unknown>): string | undefined {
  if (!repite) return undefined
  const fuera = new Set([...NO_ES_EL_CAMBIO, ...repite.sin])
  const cambio = Object.entries(pedido).filter(([k, v]) => !fuera.has(k) && v !== undefined)
  return operationHash([repite.en ?? cae ?? null, repite.con ?? null, Object.fromEntries(cambio)])
}
