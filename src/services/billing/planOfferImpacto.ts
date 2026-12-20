/**
 * Planes editables F2 (Task 13): a qué negocios reales les toca una versión de la oferta. Sólo LEE (la base y Stripe).
 *
 * - {@link conservanYPierden}: por cada función que un plan deja de traer, cuántos negocios la siguen teniendo y cuántos la
 *   pierden, con su ACCESO EFECTIVO antes (las versiones publicadas) y después (la nueva como vigente, simulada, sin escribir).
 *   Decide el mismo resolvedor por lote de las rutas (`venuesWithFeatureAccess`; `COMMISSIONS` por `venuesWithCommissionsAccess`,
 *   que también entra por el módulo de la organización): concesiones propias, exención, módulos, dos planes y las reglas 3 y 6.
 * - {@link pagadasAparteDeLaVersion} / {@link pagadasAparteTrasPublicar} y la vista previa: por cada función que entra al plan
 *   ACTUAL de un negocio (Gratis incluido), quiénes ya la pagan aparte: una fila suelta con vínculo de Stripe (activa, suspendida o
 *   vencida) o un contrato híbrido sin plan y sin terminar cuya lista la trae (de una función, o de varias, marcado `enPaquete`).
 *   Cada una se confirma en Stripe con la regla de `assertSinCobroDobleAlSubir` (`suscripcionPuedeCobrar`: `canceled`/
 *   `incomplete_expired` o «no existe» no cuentan; `past_due` sí).
 *   Si Stripe no contesta, cuenta (marcada `sinConfirmar`): nada se cancela solo y soporte lo revisa a mano (Decisión C).
 *
 * 🔴 Stripe nunca se espera sin límite (fix round 1, I1): cada consulta lleva 5 s y sin reintentos, la vista previa deja de preguntar
 * a los 10 s y lo que faltaba sale `sinConfirmar` (nunca se tira ni se da por «no paga»), y el aviso tras publicar se rinde a los 8 s:
 * la pantalla del SUPERADMIN corta a los 20 s, y un publicar que ya quedó no puede verse como «error al publicar».
 * Los negocios que cuentan en `conservan`/`pierden` son los reales (I2): ni cerrados ni de demo.
 *
 * Cada negocio cuenta UNA vez por función: en su plan más alto (`planMasAltoWhere`). Los negocios se recorren de 500 en 500 por id;
 * por página, un número fijo de consultas (el resolvedor por lote) y Stripe de 10 en 10.
 */
import { Prisma, VenueStatus } from '@prisma/client'
import prisma from '../../utils/prismaClient'
import logger from '../../config/logger'
import { NotFoundError } from '../../errors/AppError'
import { planMasAltoWhere, venuesWithCommissionsAccess, venuesWithFeatureAccess } from '../access/basePlan.service'
import { repartosPublicados } from '../access/repartosDeLaOferta'
import { funcionesClasicas, type PlanTier, type RepartoDePlanes, type Repartos } from '../access/repartoDePlanes'
import { suscripcionPuedeCobrar } from '../stripe.service'
import { PRODUCTION_VENUE_STATUSES } from '../../lib/venueStatus.constants'
import { utcTs } from '../../utils/sqlDates'
import { GRACIA_DIAS } from '../planesLibres/planQueManda'

const PAGINA = 500
const STRIPE_A_LA_VEZ = 10
/** Cada consulta a Stripe: 5 s y sin los reintentos del SDK (80 s × 3 por default). Si se acaba, la fila sale `sinConfirmar`. */
export const STRIPE_SIN_ESPERA = { timeout: 5_000, maxNetworkRetries: 0 } as const
/** La vista previa deja de preguntarle a Stripe a los 10 s de empezar a leer negocios (la pantalla corta a los 20 s). */
export const PLAZO_DE_STRIPE_EN_LA_VISTA_PREVIA_MS = 10_000
/** Tras publicar: Stripe hasta los 6 s y la respuesta, pase lo que pase, a los 8 s. */
export const PLAZO_DE_STRIPE_TRAS_PUBLICAR_MS = 6_000
export const PLAZO_TRAS_PUBLICAR_MS = 8_000
/**
 * Los negocios reales que cuentan en `conservan`/`pierden`: los de producción (`PRODUCTION_VENUE_STATUSES`, que ya deja fuera los
 * de demo) menos los CERRADOS para siempre. Ojo: el filtro del SUPERADMIN (`superadmin.service.ts`) sí cuenta los cerrados.
 */
const ESTADOS_QUE_CUENTAN = PRODUCTION_VENUE_STATUSES.filter(s => s !== VenueStatus.CLOSED)
/** Los nombres que viajan en la vista previa y en el aviso de publicar; la lista completa sale paginada del MCP. */
export const TOPE_DE_NOMBRES = 200
export const PAGINA_DE_PAGADAS = 50
const TIERS: readonly PlanTier[] = ['FREE', 'PRO', 'PREMIUM']

export interface CambioDelPlan {
  plan: PlanTier
  gana: string[]
  pierde: string[]
}
export interface Alcance {
  plan: PlanTier
  code: string
  negocios: number
}
export interface NegocioQuePaga {
  venueId: string
  nombre: string
  /** Stripe no contestó: se cuenta, sin confirmar. */
  sinConfirmar?: true
  /**
   * La paga dentro de un contrato híbrido de VARIAS funciones (un paquete fijo o un «elige N» de más de una), no como función sola
   * (Codex b23 #6): soporte lo resuelve a mano. Se lee la lista guardada del contrato: tras una renovación con cambio de selección
   * puede traer la anterior hasta que se procesa el aviso de Stripe (r2 #3, límite aceptado: sólo lectura y se corrige solo).
   */
  enPaquete?: true
}
export interface PagadaAparte {
  code: string
  plan: PlanTier
  total: number
  /** A lo más {@link TOPE_DE_NOMBRES} en TODA la lista; el resto, con `plan_offer_paid_apart`. */
  negocios: NegocioQuePaga[]
  sinConfirmar?: number
}
type Par = { plan: PlanTier; code: string }

/** Por plan, lo que entra (`gana`) y lo que sale (`pierde`) de `antes` a `despues`, ordenado. */
export function diferenciaPorPlan(antes: RepartoDePlanes, despues: RepartoDePlanes): CambioDelPlan[] {
  return TIERS.map(plan => ({
    plan,
    gana: despues[plan].filter(c => !antes[plan].includes(c)).sort(),
    pierde: antes[plan].filter(c => !despues[plan].includes(c)).sort(),
  }))
}

const pares = (cambios: CambioDelPlan[], lado: 'gana' | 'pierde'): Par[] =>
  cambios.flatMap(c => c[lado].map(code => ({ plan: c.plan, code })))

/**
 * P3b (planes libres): cuántos negocios (de los que cuentan) tienen HOY cada plan por un contrato nuevo, local o híbrido v2. Esos
 * conservan la lista congelada de su contrato: quitarle una función al plan no les quita nada (agregar una a Gratis sí les llega, como a
 * todos). Una sola consulta, con las MISMAS condiciones de cobertura que el estado común (`planQueManda`, Codex b2-s1 r1 #4): el local
 * ya empezado y dentro de sus 3 días de gracia (la prórroga, sin gracia); el híbrido con un periodo pagado, no revertido, que lo nombra
 * y que cubre hoy con su gracia. Un prepago que empieza el mes que entra o una tarjeta sin su primer cobro no cuentan.
 */
export async function titularesPorPlan(planIds: string[], ahora = new Date()): Promise<Map<string, number>> {
  if (!planIds.length) return new Map()
  const ids = Prisma.join(planIds)
  const conGracia = new Date(ahora.getTime() - GRACIA_DIAS * 86_400_000)
  const filas = await prisma.$queryRaw<{ planId: string; n: number }[]>`
    SELECT x."planId", COUNT(DISTINCT x."venueId")::int AS n FROM (
      SELECT "planId", "venueId" FROM "ContratoLocal"
       WHERE "planId" IN (${ids}) AND "endedAt" IS NULL AND "startsAt" <= ${utcTs(ahora)}
         AND "endsAt" > CASE WHEN "tipo" = 'PRORROGA' THEN ${utcTs(ahora)} ELSE ${utcTs(conGracia)} END
      UNION ALL
      SELECT c."planId", c."venueId" FROM "HybridContract" c
       WHERE c."planId" IN (${ids}) AND c."endedAt" IS NULL AND EXISTS (
         SELECT 1 FROM "HybridPaymentPeriod" p
          WHERE p."venueId" = c."venueId" AND p."stripeSubscriptionId" = c."stripeSubscriptionId" AND p."revertidoAt" IS NULL
            AND p."startsAt" <= ${utcTs(ahora)} AND p."endsAt" > ${utcTs(conGracia)}
            AND p."composition" @> jsonb_build_array(jsonb_build_object('contractId', c."id")))
    ) x JOIN "Venue" v ON v."id" = x."venueId" AND v."status"::text IN (${Prisma.join(ESTADOS_QUE_CUENTAN)})
    GROUP BY x."planId"`
  return new Map(filas.map(f => [f.planId, f.n]))
}

/** Recorre de {@link PAGINA} en {@link PAGINA} por id: `leer` trae los que van después de `despuesDe`, en orden y con `take`. */
async function recorrerPorId<T extends { id: string }>(leer: (despuesDe: string) => Promise<T[]>, hacer: (filas: T[]) => Promise<void>) {
  for (let despuesDe = ''; ; ) {
    const filas = await leer(despuesDe)
    if (filas.length) await hacer(filas)
    if (filas.length < PAGINA) return
    despuesDe = filas[filas.length - 1].id
  }
}

const acceso = (ids: string[], code: string, repartos: Repartos) =>
  code === 'COMMISSIONS' ? venuesWithCommissionsAccess(ids, { repartos }) : venuesWithFeatureAccess(ids, code, { repartos })

/**
 * Por cada (plan, función) que se pierde: de los negocios cuyo plan más alto es ese plan y que HOY la tienen, cuántos la siguen
 * teniendo (`conservan`) y cuántos no (`pierden`). Una entrada por par en cada lado, también con 0.
 */
async function conservanYPierden(perdidas: Par[], antes: Repartos, despues: Repartos) {
  const ahora = new Date()
  const conservan: Alcance[] = []
  const pierden: Alcance[] = []
  for (const { plan, code } of perdidas) {
    let conserva = 0
    let pierde = 0
    await recorrerPorId(
      despuesDe =>
        prisma.venue.findMany({
          where: { AND: [planMasAltoWhere(plan, ahora), { status: { in: ESTADOS_QUE_CUENTAN } }, { id: { gt: despuesDe } }] },
          select: { id: true },
          orderBy: { id: 'asc' },
          take: PAGINA,
        }),
      async pagina => {
        const ids = pagina.map(v => v.id)
        const tenia = await acceso(ids, code, antes)
        const tiene = await acceso(ids, code, despues)
        for (const id of ids) {
          if (!tenia.has(id)) continue
          if (tiene.has(id)) conserva++
          else pierde++
        }
      },
    )
    conservan.push({ plan, code, negocios: conserva })
    pierden.push({ plan, code, negocios: pierde })
  }
  return { conservan, pierden }
}

/**
 * Cada par con TODOS los negocios que lo pagan aparte (confirmados en Stripe), por nombre. Desde `hasta` (epoch ms) ya no se le
 * pregunta a Stripe: lo que falta sale `sinConfirmar`.
 */
async function quienesPaganAparte(ganancias: Par[], hasta = Infinity): Promise<Array<Par & { negocios: NegocioQuePaga[] }>> {
  const ahora = new Date()
  const out: Array<Par & { negocios: NegocioQuePaga[] }> = []
  for (const { plan, code } of ganancias) {
    const pagan = new Map<string, NegocioQuePaga>()
    const revisar = async (filas: Array<{ venueId: string; nombre: string; stripe: string; enPaquete?: true }>) => {
      for (let i = 0; i < filas.length; i += STRIPE_A_LA_VEZ) {
        await Promise.all(
          filas.slice(i, i + STRIPE_A_LA_VEZ).map(async f => {
            if (pagan.has(f.venueId) && !pagan.get(f.venueId)!.sinConfirmar) return // ya confirmado: no se pregunta otra vez
            const puede = Date.now() >= hasta ? 'INCIERTO' : await suscripcionPuedeCobrar(f.stripe, STRIPE_SIN_ESPERA)
            const paquete = f.enPaquete ? { enPaquete: f.enPaquete } : {}
            if (puede === 'SI') pagan.set(f.venueId, { venueId: f.venueId, nombre: f.nombre, ...paquete })
            else if (puede === 'INCIERTO' && !pagan.has(f.venueId))
              pagan.set(f.venueId, { venueId: f.venueId, nombre: f.nombre, sinConfirmar: true, ...paquete })
          }),
        )
      }
    }
    const delPlan = planMasAltoWhere(plan, ahora)
    await recorrerPorId(
      despuesDe =>
        prisma.venueFeature.findMany({
          where: { AND: [{ feature: { code }, stripeSubscriptionId: { not: null } }, { venue: delPlan }, { id: { gt: despuesDe } }] },
          select: { id: true, venueId: true, stripeSubscriptionId: true, venue: { select: { name: true } } },
          orderBy: { id: 'asc' },
          take: PAGINA,
        }),
      filas => revisar(filas.map(f => ({ venueId: f.venueId, nombre: f.venue.name, stripe: f.stripeSubscriptionId! }))),
    )
    // Contratos híbridos sin plan, de una función o de varias (Codex b23 #6), cuya lista guardada la trae. P3 (planes libres): un plan
    // v2 pagado con tarjeta también va con `planTier: null`, pero trae su `planId`: es un plan, no una función pagada aparte.
    await recorrerPorId(
      despuesDe =>
        prisma.hybridContract.findMany({
          where: {
            AND: [
              { endedAt: null, planTier: null, planId: null, featureCodes: { has: code } },
              { venue: delPlan },
              { id: { gt: despuesDe } },
            ],
          },
          select: { id: true, venueId: true, stripeSubscriptionId: true, featureCodes: true, venue: { select: { name: true } } },
          orderBy: { id: 'asc' },
          take: PAGINA,
        }),
      filas =>
        revisar(
          filas.map(f => ({
            venueId: f.venueId,
            nombre: f.venue.name,
            stripe: f.stripeSubscriptionId,
            ...(f.featureCodes.length > 1 ? { enPaquete: true as const } : {}),
          })),
        ),
    )
    const negocios = [...pagan.values()].sort((a, b) => a.nombre.localeCompare(b.nombre, 'es') || a.venueId.localeCompare(b.venueId))
    out.push({ plan, code, negocios })
  }
  return out
}

/** El resumen: el total de cada par y, entre todos, a lo más {@link TOPE_DE_NOMBRES} nombres. */
function resumen(listas: Array<Par & { negocios: NegocioQuePaga[] }>): PagadaAparte[] {
  let quedan = TOPE_DE_NOMBRES
  return listas.map(({ plan, code, negocios }) => {
    const nombres = negocios.slice(0, quedan)
    quedan -= nombres.length
    const sinConfirmar = negocios.filter(x => x.sinConfirmar).length
    return { code, plan, total: negocios.length, negocios: nombres, ...(sinConfirmar ? { sinConfirmar } : {}) }
  })
}

/** `r` con `reparto` publicado ahora como la vigente: el «después» de la vista previa (el editor clásico: Gratis, Pro y Premium). No escribe nada. */
function conLaNuevaVigente(r: Repartos, reparto: RepartoDePlanes): Repartos {
  const numero = Math.max(0, ...r.versiones.map(v => v.numero)) + 1
  return { vigente: numero, versiones: [...r.versiones, { numero, publicadaEn: new Date(), ...funcionesClasicas(reparto) }] }
}

/**
 * La parte de la vista previa que lee negocios: quién conserva y quién pierde lo que sale de cada plan, y quién ya paga aparte lo
 * que entra. Antes: las versiones publicadas (sin caché); después: `despues` como vigente.
 */
export async function impactoEnLosNegocios(cambios: CambioDelPlan[], despues: RepartoDePlanes) {
  const hasta = Date.now() + PLAZO_DE_STRIPE_EN_LA_VISTA_PREVIA_MS
  const publicadas = await repartosPublicados({ sinCache: true })
  const { conservan, pierden } = await conservanYPierden(pares(cambios, 'pierde'), publicadas, conLaNuevaVigente(publicadas, despues))
  return { conservan, pierden, pagadasAparte: resumen(await quienesPaganAparte(pares(cambios, 'gana'), hasta)) }
}

/** Lo que la versión `numero` metió a cada plan frente a la publicada antes de ella (la primera no mete nada). */
function gananciasDeLaVersion(r: Repartos, numero: number): Par[] {
  const esta = r.versiones.find(v => v.numero === numero)
  if (!esta) throw new NotFoundError('No hay una versión publicada de la oferta con ese número.', 'PLAN_OFFER_VERSION_NOT_FOUND')
  const anteriores = r.versiones.filter(v => v.numero < numero)
  if (!anteriores.length) return []
  const previa = anteriores.reduce((a, v) => (v.numero > a.numero ? v : a))
  return pares(diferenciaPorPlan(previa.reparto, esta.reparto), 'gana')
}

/**
 * `plan_offer_paid_apart`: quiénes ya pagan aparte lo que la versión `version` (por default la vigente) metió a su plan actual,
 * recalculado AHORA (aunque alguien comprara después de la vista previa). `porFuncion` trae el total de cada par; `negocios`, la
 * página pedida de {@link PAGINA_DE_PAGADAS}, ordenada por función, plan y nombre.
 */
export async function pagadasAparteDeLaVersion(o: { version?: number; page?: number } = {}) {
  const r = await repartosPublicados({ sinCache: true })
  const version = o.version ?? r.vigente
  const listas = await quienesPaganAparte(gananciasDeLaVersion(r, version))
  const filas = listas.flatMap(({ plan, code, negocios }) => negocios.map(n => ({ code, plan, ...n })))
  const page = Math.max(1, o.page ?? 1)
  return {
    version,
    porFuncion: resumen(listas).map(({ negocios: _negocios, ...total }) => total),
    total: filas.length,
    page,
    pageSize: PAGINA_DE_PAGADAS,
    negocios: filas.slice((page - 1) * PAGINA_DE_PAGADAS, page * PAGINA_DE_PAGADAS),
  }
}

/**
 * El aviso de éxito al publicar (o reintentar): el mismo cálculo con la versión que quedó vigente. `undefined` si no metió nada a
 * ningún plan, si no se pudo leer o si no terminó en {@link PLAZO_TRAS_PUBLICAR_MS}: nunca tumba ni detiene la respuesta de una
 * publicación que ya se hizo (el conteo completo sigue en `plan_offer_paid_apart`).
 */
export async function pagadasAparteTrasPublicar(numero: number): Promise<PagadaAparte[] | undefined> {
  const avisar = (motivo: string) =>
    logger.warn('[PlanOffer] se publicó, pero no se pudo contar quién ya paga aparte lo que entró a su plan', { numero, motivo })
  let reloj: ReturnType<typeof setTimeout> | undefined
  const plazo = new Promise<'PLAZO'>(resolver => (reloj = setTimeout(() => resolver('PLAZO'), PLAZO_TRAS_PUBLICAR_MS)))
  const conteo = (async () => {
    const hasta = Date.now() + PLAZO_DE_STRIPE_TRAS_PUBLICAR_MS
    const ganancias = gananciasDeLaVersion(await repartosPublicados({ sinCache: true }), numero)
    return ganancias.length ? resumen(await quienesPaganAparte(ganancias, hasta)) : undefined
  })()
  try {
    const r = await Promise.race([conteo, plazo])
    if (r !== 'PLAZO') return r
    avisar(`no terminó en ${PLAZO_TRAS_PUBLICAR_MS} ms`)
    return undefined
  } catch (error) {
    avisar(error instanceof Error ? error.message : String(error))
    return undefined
  } finally {
    clearTimeout(reloj)
  }
}
