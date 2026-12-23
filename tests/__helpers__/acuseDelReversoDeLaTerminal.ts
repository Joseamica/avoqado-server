/**
 * Copia en TypeScript del analizador de respuestas de la TPV para `POST …/attempts/:folio/reverso/resultado`
 * (`ReversoDelServidorHttp.reportarResultado` + `acuse`, módulo `:cobropropio` de avoqado-tpv). Es el fixture de las pruebas de
 * «la forma de la respuesta»: si el SERVIDOR contesta algo que este analizador no toma como `Guardado` o `Conflicto`, la terminal
 * vuelve a mandar el reporte (o se rinde con `Final`). Sigue al Kotlin regla por regla; no se «mejora» aquí.
 *
 *  · 401 ⇒ `Reintentar` (la terminal renueva el token).
 *  · `code` se lee SIEMPRE primero: presente y con otra forma que `^[A-Z_]{1,64}$` ⇒ `Reintentar`, sea cual sea el estado HTTP.
 *  · 200 ⇒ `Guardado` sólo con `estado` (minúsculas de un valor de `EstadoDelReversoEnServidor`), `eventLogId` con forma de id y
 *    `attemptId` igual al folio; `paymentId` es opcional pero, si viene, con forma de id. Si no, `Reintentar`.
 *  · 409 con `code` `REVERSAL_RESULT_CONFLICT` ⇒ `Conflicto(estado)`, o `Final` si no trae `estado`.
 *  · 404 ⇒ `NoEncontrado` · 408, 429 y ≥ 500 ⇒ `Reintentar` · cualquier otro ⇒ `Final`.
 *  · Un campo presente (no `null`) que no es una cadena con su forma ⇒ `Reintentar`. Sólo se leen los primeros 64 KB del cuerpo.
 */

export type EstadoDelReversoEnServidor = 'REVERSING' | 'REVERSED' | 'REVERSE_FAILED' | 'REVERSE_UNCONFIRMED' | 'CONTRADICTION'

export type AcuseDelResultado =
  | { tipo: 'Guardado'; estado: EstadoDelReversoEnServidor; eventLogId: string; paymentId: string | null }
  | { tipo: 'Conflicto'; estadoGuardado: EstadoDelReversoEnServidor }
  | { tipo: 'NoEncontrado' }
  | { tipo: 'Final'; http: number; code: string | null }
  | { tipo: 'Reintentar' }

const ESTADOS: EstadoDelReversoEnServidor[] = ['REVERSING', 'REVERSED', 'REVERSE_FAILED', 'REVERSE_UNCONFIRMED', 'CONTRADICTION']
const MAXIMO_CUERPO = 64 * 1024
const ID = /^[A-Za-z0-9_-]{1,64}$/
const CODIGO = /^[A-Z_]{1,64}$/
const CODIGO_MINUSCULAS = /^[a-z_]{1,32}$/

class CampoInvalido extends Error {}

type Json = Record<string, unknown>

/** `JsonParser.parseString(s).takeIf { it.isJsonObject }`; cualquier error ⇒ null. */
function leer(s: string): Json | null {
  try {
    const v: unknown = JSON.parse(s)
    return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : null
  } catch {
    return null
  }
}

/** `siEsta` + `texto`: ausente o `null` ⇒ null; presente y no es una cadena con la forma ⇒ `CampoInvalido`. */
function texto(o: Json | null, campo: string, forma: RegExp): string | null {
  if (o === null) return null
  const e = o[campo]
  if (e === undefined || e === null) return null
  if (typeof e !== 'string' || !forma.test(e)) throw new CampoInvalido()
  return e
}

function estado(o: Json | null): EstadoDelReversoEnServidor | null {
  const s = texto(o, 'estado', CODIGO_MINUSCULAS)
  return s === null ? null : (ESTADOS.find(e => e.toLowerCase() === s) ?? null)
}

/** Lo que concluye la terminal de una respuesta (`http` y su cuerpo tal cual llegó) al reporte del folio `folio`. */
export function acuseDeLaTerminal(http: number, cuerpo: string, folio: string): AcuseDelResultado {
  if (http === 401) return { tipo: 'Reintentar' }
  const json = leer(Buffer.from(cuerpo, 'utf8').subarray(0, MAXIMO_CUERPO).toString('utf8'))
  try {
    const code = texto(json, 'code', CODIGO)
    if (http === 200) {
      const e = estado(json)
      const evento = texto(json, 'eventLogId', ID)
      if (e === null || evento === null || texto(json, 'attemptId', ID) !== folio) return { tipo: 'Reintentar' }
      return { tipo: 'Guardado', estado: e, eventLogId: evento, paymentId: texto(json, 'paymentId', ID) }
    }
    if (http === 409 && code === 'REVERSAL_RESULT_CONFLICT') {
      const e = estado(json)
      return e === null ? { tipo: 'Final', http, code } : { tipo: 'Conflicto', estadoGuardado: e }
    }
    if (http === 404) return { tipo: 'NoEncontrado' }
    if (http === 408 || http === 429 || http >= 500) return { tipo: 'Reintentar' }
    return { tipo: 'Final', http, code }
  } catch (e) {
    if (e instanceof CampoInvalido) return { tipo: 'Reintentar' }
    throw e
  }
}
