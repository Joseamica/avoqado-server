/**
 * Planes editables F2 (Task 8): los repartos de las versiones PUBLICADAS de la oferta, para el acceso y para vender.
 *
 * Lee las versiones con número (`PUBLISHED` o `SUPERSEDED`, en orden) y el puntero `vigente` en UNA sola sentencia SQL, que en
 * Postgres ve una sola foto (Task 10: sin abrir otra transacción, ver `leer`). Las funciones de cada una salen de su definición,
 * v1 o v2, leída por `aV2` (Planes libres, A4): `porPlan`, cada plan por su id, y de ahí `reparto` (Gratis, Pro y Premium; una v1
 * sin listas trae las de `REPARTO_V1`).
 *
 * 🔴 Una definición que no pasa el esquema:
 * - para el ACCESO hereda el reparto de la versión anterior (o el de la v1) y lo dice con `logger.error` y su número. Con el
 *   trigger de la migración `planes_f2_versiones_inmutables` sólo pasa si alguien lo quita a mano (Codex r2 #10);
 * - para VENDER (`estricto`), una vigente dañada es el mismo 503 `PLAN_NOT_CONFIGURED` que el lector comercial (`ofertaRota`),
 *   también si la caché guarda una lectura del acceso (Codex r5-6).
 */
import type { Prisma } from '@prisma/client'
import prisma from '../../utils/prismaClient'
import logger from '../../config/logger'
import { leerDefinicionGuardada, ofertaRota } from '../billing/planOffer'
import { aV2, type CualquierDefinicion } from '../billing/planOfferV2'
import {
  funcionesClasicas,
  REPARTO_V1,
  REPARTOS_V1,
  repartoVigente,
  type RepartoDePlanes,
  type Repartos,
  type VersionPublicada,
} from './repartoDePlanes'

const TTL_MS = 30_000
/** Las versiones se publican una por una a mano: pasar de aquí es un error, no una página más. El publicador no deja pasarlo (b23 #8). */
export const TOPE_DE_VERSIONES = 1000

type Lectura = { valor: Repartos; rota: { versionId: string; motivo: string } | null }

// ponytail: caché por proceso; con dos instancias, la otra tarda ≤30 s en ver una versión nueva.
let cache: (Lectura & { hasta: number }) | null = null
/** Sube con cada `olvidarRepartos`: una lectura que empezó antes ya no llena la caché ni se comparte. */
let generacion = 0
/** La lectura en camino que comparten quienes no piden `sinCache` (sin ella, cada petición abría su transacción). */
let enCamino: Promise<Lectura> | null = null

/** Tira la caché: la siguiente lectura va a la base. Se llama al publicar y al sembrar, después de su transacción. */
export function olvidarRepartos(): void {
  cache = null
  enCamino = null
  generacion++
}

type FuncionesDeLaVersion = Pick<VersionPublicada, 'reparto' | 'porPlan'>

/** Las funciones de cada plan de `def`, congeladas: `porPlan` por id y `reparto` con esas mismas listas de Gratis, Pro y Premium. */
export function funcionesDeLaDefinicion(def: CualquierDefinicion): FuncionesDeLaVersion {
  const porPlan = Object.freeze(Object.fromEntries(aV2(def).planes.map(p => [p.id, Object.freeze([...p.features])])))
  return { porPlan, reparto: Object.freeze({ FREE: porPlan.FREE, PRO: porPlan.PRO, PREMIUM: porPlan.PREMIUM }) }
}

export async function repartosPublicados(
  /**
   * `db` (Task 12): la MISMA sentencia con la conexión de una transacción que ya tiene el candado de la oferta (la aceptación de una
   * compra híbrida): no pide otra conexión del pool mientras otras esperan ese candado. Va a la base siempre y no toca la caché.
   */
  o: { sinCache?: boolean; estricto?: boolean; db?: Prisma.TransactionClient } = {},
): Promise<Repartos> {
  const l = o.db ? await leer(o.db) : o.sinCache ? await leerYGuardar() : cache && cache.hasta > Date.now() ? cache : await compartida()
  if (o.estricto && l.rota) throw ofertaRota(l.rota.versionId, l.rota.motivo)
  return l.valor
}

/** El reparto de la vigente para MOSTRAR (catálogo, lista de precios): no estricto, nunca lanza por una versión dañada. */
export async function repartoDeLaVigente(): Promise<RepartoDePlanes> {
  return repartoVigente(await repartosPublicados())
}

/** Lee y guarda en la caché SÓLO si nadie la tiró mientras tanto (una lectura vieja no pisa a una nueva). */
async function leerYGuardar(): Promise<Lectura> {
  const g = generacion
  const l = await leer()
  if (g === generacion) cache = { ...l, hasta: Date.now() + TTL_MS }
  return l
}

function compartida(): Promise<Lectura> {
  if (enCamino) return enCamino
  const p: Promise<Lectura> = leerYGuardar().finally(() => {
    if (enCamino === p) enCamino = null
  })
  return (enCamino = p)
}

/** Una fila de la lectura: la versión y el puntero `vigente` de la MISMA foto (repetido en cada fila). */
interface FilaLeida {
  id: string
  number: number
  status: string
  publishedAt: Date | null
  definition: unknown
  currentVersionId: string | null
}

/**
 * 🔴 Una sola foto en UNA sola sentencia: en Postgres una sentencia y sus subconsultas ven el mismo snapshot, así que una
 * publicación a media lectura no deja el puntero en una versión que la lista no trae (la garantía de Task 8). NO abre una
 * transacción: el acceso la lee en cada petición y se alcanza desde cuerpos de `withDeadlockRetry` (guardia S5b,
 * `ordenDeCandadosParte2`). Sin `@@map` en el esquema: tablas y columnas con su nombre de Prisma.
 */
async function leer(db: Prisma.TransactionClient = prisma): Promise<Lectura> {
  // Plantilla etiquetada, no `$queryRaw(Prisma.sql…)` (b23 #10): quien espía `$queryRaw` recibe las cadenas como en las demás lecturas.
  const filas = await db.$queryRaw<FilaLeida[]>`
    SELECT v."id", v."number", v."status"::text AS "status", v."publishedAt", v."definition",
      (SELECT p."currentVersionId" FROM "PlanOfferPointer" p WHERE p."id" = 'vigente') AS "currentVersionId"
    FROM "PlanOfferVersion" v
    WHERE v."number" IS NOT NULL AND v."status" IN ('PUBLISHED', 'SUPERSEDED')
    ORDER BY v."number" ASC
    LIMIT ${TOPE_DE_VERSIONES + 1}`
  if (!filas.length) return { valor: REPARTOS_V1, rota: null }
  if (filas.length > TOPE_DE_VERSIONES) throw new Error(`repartosPublicados: más de ${TOPE_DE_VERSIONES} versiones publicadas`)
  const puntero = filas[0].currentVersionId

  let rota: { versionId: string; motivo: string } | null = null
  let anterior: FuncionesDeLaVersion = funcionesClasicas(REPARTO_V1)
  const versiones: VersionPublicada[] = []
  for (const f of filas) {
    const leida = leerDefinicionGuardada(f.definition)
    if (leida.ok) anterior = funcionesDeLaDefinicion(leida.definicion)
    else {
      const { motivo } = leida
      logger.error('🚨 repartosPublicados: una versión publicada no pasa el esquema; el acceso usa el reparto de la anterior', {
        number: f.number,
        versionId: f.id,
        motivo,
      })
      if (f.id === puntero) rota = { versionId: f.id, motivo }
    }
    versiones.push(Object.freeze({ numero: f.number, publicadaEn: f.publishedAt, ...anterior }))
  }

  const actual = filas.find(f => f.id === puntero)
  if (actual?.status !== 'PUBLISHED') {
    const motivo = `el puntero no apunta a una versión publicada (${actual?.status ?? 'ninguna'})`
    logger.error('🚨 repartosPublicados: el acceso usa la última versión publicada', {
      versionId: puntero,
      motivo,
    })
    rota = { versionId: puntero ?? 'sin-puntero', motivo }
  }
  const vigente = actual?.status === 'PUBLISHED' ? actual.number : filas[filas.length - 1].number
  return { valor: Object.freeze({ vigente, versiones: Object.freeze(versiones) }), rota }
}
