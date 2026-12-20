/**
 * Planes editables (B4, Task 2): el nombre de los planes que dicen los correos, los avisos en la app y la descripción de la
 * suscripción en Stripe.
 *
 * Con una versión del editor (`versionQueCobra()` no nula) el nombre es el de esa versión; sin ella —o con la v1—, el de hoy,
 * byte por byte. 🔴 Un aviso nunca falla ni se detiene por esta lectura: si la oferta no se puede leer, se escribe el nombre de hoy
 * y queda un warn.
 */
import logger from '../../config/logger'
import { versionQueCobra, type OfertaVigente } from './planOffer'
import { planDeLaOferta } from './planOfferV2'

export interface NombresDeLosPlanes {
  FREE: string
  PRO: string
  PREMIUM: string
}

const DE_HOY: NombresDeLosPlanes = { FREE: 'Gratis', PRO: 'Pro', PREMIUM: 'Premium' }

/** Nunca lanza: sin versión del editor, o si leer la oferta falla (logger.warn), 'Gratis' / 'Pro' / 'Premium'. */
export async function nombresDeLosPlanes(): Promise<NombresDeLosPlanes> {
  return nombresDe(leerLaOferta())
}

/**
 * A7: la vigente SÓLO si es una v2 (`schemaVersion: 2`), para MOSTRAR (`data.plan`, «Tu plan»). Nunca lanza: con la v1, sin versión
 * del editor o si la lectura falla (warn), `null` y la respuesta sale como hoy.
 */
export async function vigenteV2ParaMostrar(): Promise<OfertaVigente | null> {
  return v2De(leerLaOferta())
}

/** B2-S2 (Codex d3 plan r2 H5): qué «Tu plan» pinta. */
export type ModoDelPlan = 'LIBRES' | 'CLASICO' | 'DESCONOCIDO'

/**
 * B2-S2: como {@link vigenteV2ParaMostrar}, pero una lectura que truena es `DESCONOCIDO` y no se confunde con la v1 (`CLASICO`). Nunca
 * lanza.
 */
export async function modoDeLaOferta(): Promise<ModoDelPlan> {
  try {
    return (await versionQueCobra())?.definition.schemaVersion === 2 ? 'LIBRES' : 'CLASICO'
  } catch (error) {
    logger.warn('modoDeLaOferta: no se pudo leer la oferta; «Tu plan» sale como DESCONOCIDO', {
      error: error instanceof Error ? error.message : String(error),
    })
    return 'DESCONOCIDO'
  }
}

/**
 * Codex r4 #1: las dos de arriba con UNA sola lectura de la oferta (`getVenuePlanInfo`, que corre en el poll del POS: con la v1
 * lee el puntero una vez, como antes de Planes libres). Cada una conserva su `catch` y su warn.
 */
export async function nombresYVigenteV2(): Promise<{ nombres: NombresDeLosPlanes; v2: OfertaVigente | null }> {
  const lectura = leerLaOferta()
  const [nombres, v2] = await Promise.all([nombresDe(lectura), v2De(lectura)])
  return { nombres, v2 }
}

/** Una lectura de la oferta; un error, aun síncrono, llega como rechazo para que lo atrape cada lector (como antes). */
const leerLaOferta = async () => versionQueCobra()

async function nombresDe(lectura: Promise<OfertaVigente | null>): Promise<NombresDeLosPlanes> {
  try {
    const version = await lectura
    if (!version) return { ...DE_HOY }
    const nombre = (id: keyof NombresDeLosPlanes) => planDeLaOferta(version.definition, id).displayName
    return { FREE: nombre('FREE'), PRO: nombre('PRO'), PREMIUM: nombre('PREMIUM') }
  } catch (error) {
    logger.warn('nombresDeLosPlanes: no se pudo leer la oferta; los avisos llevan el nombre de hoy', {
      error: error instanceof Error ? error.message : String(error),
    })
    return { ...DE_HOY }
  }
}

async function v2De(lectura: Promise<OfertaVigente | null>): Promise<OfertaVigente | null> {
  try {
    const version = await lectura
    return version?.definition.schemaVersion === 2 ? version : null
  } catch (error) {
    logger.warn('vigenteV2ParaMostrar: no se pudo leer la oferta; data.plan sale sin los campos de planes libres', {
      error: error instanceof Error ? error.message : String(error),
    })
    return null
  }
}

/**
 * Ola r6 (K): el nombre de Gratis de los textos del tope de usuarios. Con la v2 que pasa quien llama (la leída con el interruptor
 * prendido), el que publicó; sin ella, el de hoy. Quien llama no lee la oferta con el interruptor apagado: el texto de develop.
 */
export function nombreDeGratis(v2: OfertaVigente | null): string {
  const definicion = v2?.definition
  return (definicion?.schemaVersion === 2 && definicion.planes.find(p => p.id === 'FREE')?.displayName) || DE_HOY.FREE
}

/** «Plan Avoqado <nombre>» con una versión del editor; sin ella, o si la lectura falla, `nombreDeHoy` (el `Feature.name` de hoy). */
export async function nombreDelPlanParaAvisos(code: 'PLAN_PRO' | 'PLAN_PREMIUM', nombreDeHoy: string): Promise<string> {
  const version = await versionQueCobra().catch(error => {
    logger.warn('nombreDelPlanParaAvisos: no se pudo leer la oferta; el aviso lleva el nombre de hoy', {
      error: error instanceof Error ? error.message : String(error),
    })
    return null
  })
  if (!version) return nombreDeHoy
  return `Plan Avoqado ${planDeLaOferta(version.definition, code === 'PLAN_PRO' ? 'PRO' : 'PREMIUM').displayName}`
}

/**
 * Los días de la prueba de UNA suscripción, tal como los leyó Stripe: `ceil((trial_end − trial_start) / 86400)`. 🔴 Nunca de
 * «lo vigente»: la suscripción pudo abrirse con otra versión. Con `ceil`, una prueba de 14 días abierta 13 h después de su
 * cotización sigue diciendo «14» y una de 1 día, «1» (nunca cae a «30» si hay prueba). `undefined` sólo si no hubo prueba o
 * Stripe no trae las dos fechas (el correo cae a «30», como hoy).
 */
export function diasDeLaPrueba(trialStart: number | null | undefined, trialEnd: number | null | undefined): number | undefined {
  if (typeof trialStart !== 'number' || typeof trialEnd !== 'number') return undefined
  const dias = Math.ceil((trialEnd - trialStart) / 86400)
  return dias > 0 ? dias : undefined
}

/**
 * El nombre de una `Feature` para un aviso (en la app o por correo): un plan pagado (`PLAN_PRO` / `PLAN_PREMIUM`) lleva el nombre
 * del editor («Plan Avoqado <nombre>», `nombreDelPlanParaAvisos`); cualquier otra función, su `Feature.name` de siempre.
 */
export async function nombreDeLaFeatureParaAvisos(feature: { code: string; name: string }): Promise<string> {
  return feature.code === 'PLAN_PRO' || feature.code === 'PLAN_PREMIUM' ? nombreDelPlanParaAvisos(feature.code, feature.name) : feature.name
}
