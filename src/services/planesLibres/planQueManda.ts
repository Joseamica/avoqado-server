/**
 * Planes libres (B2): el ÚNICO lector de «qué plan manda» en un negocio, de «hasta cuándo está pagado» y de los candados del plan.
 * Diseño: «Planes libres» §3.2 (gracia, `pagadoHasta`), R24/R39 (un prepago pegado alarga la cobertura), Codex plan b1b r4 #3/#5/#6/#9.
 *
 * Candidatos (gana el rango más alto; a igual rango, el que termina después; lo clásico no termina). El rango de TODOS se mide en
 * UNA escala, la de la vigente (I-1): un contrato se ubica por su `planId` en la vigente, o por su `baseTier` si la vigente no lo trae;
 * sus funciones, su tope y su nombre de respaldo siguen siendo los de su versión (congelados):
 *   - LOCAL: `ContratoLocal` sin `endedAt` con `startsAt <= ahora < endsAt + GRACIA` (PRORROGA: `< endsAt`, sin gracia);
 *   - HIBRIDO: `HybridContract` con `planId`, sin `endedAt`, con un periodo válido (`revertidoAt` nulo, su `composition` lo nombra)
 *     tal que `startsAt <= ahora < endsAt + GRACIA` — por el periodo, nunca por `paidThrough` ni por concesiones;
 *   - CLASICO: filas PLAN_PRO/PLAN_PREMIUM en ventana de acceso y contratos híbridos sin `planId` de Pro/Premium con concesión viva.
 * Todo con el `db` y el `ahora` de quien llama (una transacción ve lo suyo). Lo leen el tope de usuarios, /plan-tier y «Tu plan» (B4).
 */
import { Prisma, type CobroAlVencer, type PlanTier, type PrismaClient, type VenueStatus } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import logger from '@/config/logger'
import AppError from '@/errors/AppError'
import { ofertaDeRespaldo, ofertasPorNumeros, ofertaVigente } from '@/services/billing/planOffer'
import {
  aPlanTierDeVenue,
  aV2,
  baseTierDelPlan,
  planDe,
  planDeLaOferta,
  planDePagoDe,
  tierParaAppsViejas,
  type CualquierDefinicion,
  type PlanOfferDefinitionV2,
} from '@/services/billing/planOfferV2'
import { PAID_PLAN_TIER_CODES } from '@/services/access/repartoDePlanes'
import { ventanaDeAccesoWhere } from '@/services/access/ventanaDeAcceso'
import { lockSeatCap } from '@/services/access/seatCap.service'
import { esEsperaVencida } from '@/utils/esperaDeCandados'
import { isDatabaseUnavailableError } from '@/utils/serializableRetry'
import { zonaValida } from '@/utils/datetime'
import { NON_OPERATIONAL_VENUE_STATUSES } from '@/lib/venueStatus.constants'
import { formatInTimeZone } from 'date-fns-tz'

export const GRACIA_DIAS = 3
const GRACIA_MS = GRACIA_DIAS * 86_400_000
export const masGracia = (d: Date) => new Date(d.getTime() + GRACIA_MS)
/** R7: hasta cuándo da acceso UN contrato local por sí solo: su fin + la gracia (una PRORROGA no tiene gracia). */
export const finDeGraciaDe = (tipo: string, endsAt: Date): Date => (tipo === 'PRORROGA' ? endsAt : masGracia(endsAt))

type Db = Prisma.TransactionClient | PrismaClient
type TierClasico = 'FREE' | 'PRO' | 'PREMIUM'
type TipoLocal = 'PRUEBA' | 'PREPAGO' | 'CORTESIA' | 'PRORROGA'

export interface PlanQueManda {
  fuente: 'LOCAL' | 'HIBRIDO' | 'CLASICO' | 'NINGUNO'
  tipo: TipoLocal | 'SUSCRIPCION' | null
  contratoId: string | null
  /** 'FREE' con NINGUNO; 'PRO'/'PREMIUM' con CLASICO. */
  planId: string
  /** De la vigente; un plan retirado (o que la vigente ya no trae) conserva el nombre de su versión. */
  planName: string
  rango: number
  baseTier: TierClasico
  /**
   * Sólo lo que es suyo: con LOCAL o HIBRIDO, las funciones del contrato. Con CLASICO y NINGUNO es `null`: las funciones se
   * preguntan a `elPlanIncluye` (la regla de hoy, «conservan los que pagan», con su versión de entrada).
   */
  featureCodes: string[] | null
  /**
   * Con LOCAL o HIBRIDO, el tope del contrato (`null` = sin límite). Con CLASICO y NINGUNO es `null` y NO quiere decir «sin
   * límite»: el tope sale de `getVenueSeatCap`, que ya cuenta el Básico viejo y los exentos.
   */
  seatCap: number | null
  /** «Pagado hasta», sin la gracia. */
  finDeCobertura: Date | null
  /** finDeCobertura + GRACIA_DIAS. */
  finDeGracia: Date | null
  /**
   * El fin del contrato que manda (Codex b2-s1 r3 #2): el de SU tramo, no el de la cadena (una prueba de 5 días bajo una cortesía de 20
   * dice 5). Con un híbrido, el fin de su periodo vivo más lejano. `null` con CLASICO y NINGUNO (lo clásico lo dice su suscripción).
   */
  finDelContrato: Date | null
}

// ---------------------------------------------------------------------------------------------------------------------
// Lectura
// ---------------------------------------------------------------------------------------------------------------------

interface Tramo {
  startsAt: Date
  endsAt: Date
}
export interface Local extends Tramo {
  id: string
  tipo: string
  planId: string
  ofertaNumero: number
  featureCodes: string[]
  seatCap: number | null
  endedAt: Date | null
  /** La que pide «Corregir fin» del SUPERADMIN. */
  revision: number
}
/** Lo que decide si una suscripción cobra y cuándo. Sólo lo lee el estado común, y sólo de los contratos que pueden cobrar. */
interface CobroDelContrato {
  paidThrough: Date | null
  revision: number
  publication: { definition: unknown } | null
  venue: { timezone: string | null; status: VenueStatus } | null
  purchase: { status: string; operations: { id: string }[] } | null
}
interface ContratoV2 {
  id: string
  stripeSubscriptionId: string
  /** Baja programada: ya no se renueva (no es obligación de cobro). */
  cancelAt: Date | null
  planId: string
  ofertaNumero: number | null
  featureCodes: string[]
  seatCap: number | null
  periodos: Tramo[]
  /** El fin de su último periodo, también uno devuelto (que no da acceso): el día en que Stripe cobra otra vez y del que cuenta el corte. */
  finDelCiclo: Date | null
}
interface Leido {
  locales: Local[]
  hibridos: ContratoV2[]
  clasico: 'PRO' | 'PREMIUM' | null
}
/**
 * Ola 9 (el conciliador): `incompleta` si una lectura del lote se pasó de su tope o no se pudo leer la vigente o la versión de un
 * contrato. Con una lectura así el plan puede salir de menos (un contrato que no se vio): quien repara no repara con ella.
 * Ola 10 (Codex b1d r10 #2): `ilegibles`, los negocios con un contrato VIVO cuya versión falta o no se puede interpretar. Para el acceso
 * ese contrato no cuenta (igual que siempre); para el conciliador, ese negocio no se repara.
 * Ola 13 (Codex b1d r13 #1): la vigente rota ya no deja incompleto el lote entero: sólo salen ilegibles los negocios con algún
 * candidato (la vigente los ordena y los nombra). Uno sin nada vivo ni clásico no la necesita: «no lo cubre nada» lo dicen las consultas.
 */
interface Lectura {
  incompleta: boolean
  ilegibles?: Set<string>
  /**
   * B4 (Codex código r3 H2): el error de la consulta de la vigente o de las versiones, si fue la CONSULTA la que falló (no una versión
   * rota). Aquí no lanza, para no quitarle el acceso a nadie; quien lee muchos lo relanza, porque una base que no contesta no es lo
   * mismo que un negocio que no se puede leer.
   */
  causa?: unknown
}

/**
 * Ola 12 (parada tras Codex b1d r12): el lector es ESTRICTO por omisión. Si la lectura no es completa (falló la consulta de versiones
 * o la vigente, la versión de un contrato vivo falta o está rota, un tope se llenó), lanza {@link LecturaIncompletaError} en vez de
 * contestar de menos: quien decide algo (un corte, el tier, un correo, el recorte del equipo, una cotización, un alta) no escribe nada
 * y lo repite después. En la ola 11 cada consumidor tenía que PEDIR la lectura completa y cada ronda encontraba uno que no la pedía.
 *
 * Sólo degrada quien MUESTRA algo o abre una puerta y lo pide con `degradar: true` (una versión que no se leyó no cuenta, como antes:
 * el acceso no se cae por ella): la puerta de las funciones y las apps (`getVenuePlanInfo`, también el MCP), «Tu plan», el estado del
 * equipo y la sugerencia de los toques. La lista es fija: `tests/unit/architecture/lectorDelPlanDegrada.test.ts`.
 */
export interface ComoLeer {
  degradar?: boolean
}
export const LECTURA_INCOMPLETA = 'LECTURA_INCOMPLETA'
export class LecturaIncompletaError extends AppError {
  constructor(venueIds: string[]) {
    super('No pudimos leer completo el plan del negocio. Intenta de nuevo en un minuto.', 503, true, LECTURA_INCOMPLETA, { venueIds })
  }
}
const lecturaPara = (o: ComoLeer): Lectura => (o.degradar ? { incompleta: false } : { incompleta: false, ilegibles: new Set() })
/** Salvo con `degradar`, lanza si la lectura de alguno de `venueIds` no quedó completa. */
function exigir(lectura: Lectura, venueIds: string[], o: ComoLeer): void {
  if (o.degradar) return
  const incompletos = lectura.incompleta ? venueIds : venueIds.filter(id => lectura.ilegibles?.has(id))
  if (incompletos.length) throw new LecturaIncompletaError(incompletos)
}

/**
 * Los contratos que pueden contar ahora o alargar la cobertura (su fin + gracia es posterior a `ahora`), de un lote de negocios:
 * UNA consulta por tabla con `venueId IN (...)`, sin importar cuántos (I-2). Un negocio sin nada sale con listas vacías.
 */
async function leerLote(
  venueIds: string[],
  ahora: Date,
  db: Db,
  conClasico: boolean,
  lectura: Lectura = { incompleta: false },
): Promise<Map<string, Leido>> {
  const ids = [...new Set(venueIds)]
  const porNegocio = new Map<string, Leido>(ids.map(id => [id, { locales: [], hibridos: [], clasico: null }]))
  if (!ids.length) return porNegocio
  const desde = new Date(ahora.getTime() - GRACIA_MS)
  const n = ids.length
  // Los topes son de CADA negocio (C11; B4, Codex código r2 #1): la consulta lleva el suyo × n, así que un negocio sano nunca sale corto
  // por culpa de otro, y contesta lo mismo solo que acompañado. Quien se pasa del suyo es ilegible (F2: se grita con 🚨, nunca en silencio).
  // Ola 9: se lee UNA fila de más para saber si de verdad faltó algo (justo el tope no es «lleno»: un negocio con su Pro y su Premium
  // trae 2 de 2); si falta, la lectura queda incompleta, y con ella no decide nadie (ola 12: el lector estricto lanza). Cada tope es uno
  // que un negocio real no alcanza (olas 11 y 12):
  // - 500 locales vivos o futuros (52 prepagos semanales seguidos son 52 filas);
  // - 200 contratos híbridos de plan sin terminar (uno por suscripción de plan; una recompra al mes por 15 años, 180);
  // - 1000 periodos pagados vivos o futuros (uno por mes pagado; más de 80 años de mensualidades por adelantado);
  // - las filas clásicas son exactas: una por (negocio, código de plan pagado), y sólo se leen esos códigos.
  const topeLocales = 500 * n
  const topeHibridos = 200 * n
  const topePeriodos = 1000 * n
  const tope = <T extends { venueId: string }>(tabla: string, filas: T[], take: number): T[] => {
    const lleno = filas.length > take
    const cuantas = new Map<string, number>()
    for (const f of filas) cuantas.set(f.venueId, (cuantas.get(f.venueId) ?? 0) + 1)
    const pasados = [...cuantas].filter(([, k]) => k > take / n).map(([id]) => id)
    if (!lleno && !pasados.length) return filas
    if (lleno) lectura.incompleta = true
    for (const id of pasados) lectura.ilegibles?.add(id)
    logger.error('🚨 planQueManda: un negocio llenó su tope en una lectura; puede faltar algún contrato (paginar)', {
      tabla,
      filas: take,
      take,
      negociosEnElLote: n,
      pasados: pasados.slice(0, 5),
    })
    return filas.slice(0, take)
  }
  const locales = tope(
    'ContratoLocal',
    await db.contratoLocal.findMany({
      where: { venueId: { in: ids }, endedAt: null, endsAt: { gt: desde } },
      select: {
        id: true,
        venueId: true,
        tipo: true,
        planId: true,
        ofertaNumero: true,
        featureCodes: true,
        seatCap: true,
        startsAt: true,
        endsAt: true,
        endedAt: true,
        revision: true,
      },
      orderBy: [{ startsAt: 'asc' }, { id: 'asc' }],
      take: topeLocales + 1,
    }),
    topeLocales,
  ).filter(c => !c.endedAt)

  const concesionViva = { revokedAt: null, startsAt: { lte: ahora }, endsAt: { gt: ahora } }
  const contratos = tope(
    'HybridContract',
    await db.hybridContract.findMany({
      where: {
        venueId: { in: ids },
        endedAt: null,
        OR: [{ planId: { not: null } }, ...(conClasico ? [{ planId: null, planTier: { in: ['PRO', 'PREMIUM'] } }] : [])],
      },
      select: {
        id: true,
        venueId: true,
        stripeSubscriptionId: true,
        planId: true,
        ofertaNumero: true,
        planTier: true,
        featureCodes: true,
        seatCap: true,
        endedAt: true,
        cancelAt: true,
        ...(conClasico ? { grants: { where: concesionViva, select: { id: true }, take: 1 } } : {}),
      },
      // Los más nuevos sobreviven al tope.
      orderBy: { id: 'desc' },
      take: topeHibridos + 1,
    }),
    topeHibridos,
  ).filter(c => !c.endedAt) as Array<{
    id: string
    venueId: string
    stripeSubscriptionId: string
    planId: string | null
    ofertaNumero: number | null
    planTier: string | null
    featureCodes: string[]
    seatCap: number | null
    cancelAt?: Date | null
    grants?: { id: string }[]
  }>

  const v2 = contratos.filter(c => c.planId !== null)
  const periodos = v2.length
    ? tope(
        'HybridPaymentPeriod',
        await db.hybridPaymentPeriod.findMany({
          where: {
            venueId: { in: [...new Set(v2.map(c => c.venueId))] },
            stripeSubscriptionId: { in: [...new Set(v2.map(c => c.stripeSubscriptionId))] },
            endsAt: { gt: desde },
          },
          select: { venueId: true, stripeSubscriptionId: true, startsAt: true, endsAt: true, composition: true, revertidoAt: true },
          orderBy: [{ startsAt: 'asc' }, { id: 'asc' }],
          take: topePeriodos + 1,
        }),
        topePeriodos,
      )
    : []
  const llave = (x: { venueId: string; stripeSubscriptionId: string }) => `${x.venueId} ${x.stripeSubscriptionId}`
  const periodosDe = new Map<string, typeof periodos>()
  for (const p of periodos) {
    const suyos = periodosDe.get(llave(p))
    if (suyos) suyos.push(p)
    else periodosDe.set(llave(p), [p])
  }
  const nombra = (composition: unknown, contractId: string) =>
    Array.isArray(composition) && composition.some(l => (l as { contractId?: unknown } | null)?.contractId === contractId)

  for (const c of locales) porNegocio.get(c.venueId)?.locales.push(c as Local)
  for (const c of v2) {
    const suyos = periodosDe.get(llave(c)) ?? []
    porNegocio.get(c.venueId)?.hibridos.push({
      id: c.id,
      stripeSubscriptionId: c.stripeSubscriptionId,
      cancelAt: c.cancelAt ?? null,
      planId: c.planId as string,
      ofertaNumero: c.ofertaNumero,
      featureCodes: c.featureCodes,
      seatCap: c.seatCap,
      periodos: suyos.filter(p => !p.revertidoAt && nombra(p.composition, c.id)).map(p => ({ startsAt: p.startsAt, endsAt: p.endsAt })),
      finDelCiclo: suyos.reduce<Date | null>((fin, p) => (fin && fin >= p.endsAt ? fin : p.endsAt), null),
    })
  }

  if (conClasico) {
    const tiers = new Map<string, string[]>()
    const agrega = (venueId: string, tier: string | null) => tier && tiers.set(venueId, [...(tiers.get(venueId) ?? []), tier])
    for (const c of contratos) if (c.planId === null && c.grants?.length) agrega(c.venueId, c.planTier)
    const filas = tope(
      'VenueFeature',
      await db.venueFeature.findMany({
        where: { venueId: { in: ids }, ...ventanaDeAccesoWhere(ahora), feature: { code: { in: [...PAID_PLAN_TIER_CODES] } } },
        select: { venueId: true, feature: { select: { code: true } } },
        take: PAID_PLAN_TIER_CODES.length * n + 1,
      }),
      PAID_PLAN_TIER_CODES.length * n,
    )
    for (const f of filas) agrega(f.venueId, f.feature.code === 'PLAN_PREMIUM' ? 'PREMIUM' : 'PRO')
    for (const [venueId, t] of tiers) {
      const l = porNegocio.get(venueId)
      if (l) l.clasico = t.includes('PREMIUM') ? 'PREMIUM' : t.includes('PRO') ? 'PRO' : null
    }
  }
  return porNegocio
}

/** El fin de la cadena continua que contiene `ahora`; si ninguna, el de la más reciente que sigue en su gracia; si no, null. */
function coberturaDe(l: Leido, ahora: Date): Date | null {
  const tramos: Tramo[] = [...l.locales.filter(c => c.tipo !== 'PRORROGA'), ...l.hibridos.flatMap(c => c.periodos)]
    .filter(t => t.endsAt > t.startsAt)
    .sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime())
  const cadenas: Tramo[] = []
  for (const t of tramos) {
    const ultima = cadenas.at(-1)
    if (ultima && t.startsAt <= ultima.endsAt) {
      if (t.endsAt > ultima.endsAt) ultima.endsAt = t.endsAt
    } else cadenas.push({ startsAt: t.startsAt, endsAt: t.endsAt })
  }
  const contiene = cadenas.find(c => c.startsAt <= ahora && ahora < c.endsAt)
  if (contiene) return contiene.endsAt
  return cadenas.filter(c => c.endsAt <= ahora && ahora < masGracia(c.endsAt)).at(-1)?.endsAt ?? null
}

// ---------------------------------------------------------------------------------------------------------------------
// Versiones
// ---------------------------------------------------------------------------------------------------------------------

/**
 * La vigente como v2 (sin v2 publicada, la v1: FREE 0 < PRO 1 < PREMIUM 2). Rota (el 503 de `ofertaRota`, que ya registró el 🚨) o sin
 * leer (`lectura.causa`): null; `decidir` usa el respaldo y sólo la exige a un negocio con candidatos (ola 13).
 */
function vigenteV2(db: Db, lectura: Lectura): Promise<PlanOfferDefinitionV2 | null> {
  return ofertaVigente(db).then(
    o => aV2(o.definition),
    error => {
      if (!(error instanceof AppError)) lectura.causa ??= error
      return null
    },
  )
}

/**
 * Las versiones que nombran los contratos, en UNA consulta (ola 9; antes, una por número). Una que no existe (o rota) no cuenta y se
 * grita; si la consulta falla, ninguna cuenta y la lectura queda incompleta.
 */
async function versionesV2(numeros: number[], db: Db, lectura: Lectura): Promise<Map<number, PlanOfferDefinitionV2 | null>> {
  const versiones = new Map<number, PlanOfferDefinitionV2 | null>()
  if (!numeros.length) return versiones
  let leidas = new Map<number, CualquierDefinicion>()
  try {
    leidas = await ofertasPorNumeros(numeros, db)
  } catch (error) {
    lectura.incompleta = true
    lectura.causa ??= error
    logger.error('🚨 planQueManda: no se pudieron leer las versiones de los contratos; no cuentan', { numeros, error: String(error) })
  }
  for (const numero of numeros) {
    const definicion = leidas.get(numero)
    if (!definicion && !lectura.incompleta)
      logger.error('🚨 planQueManda: no se pudo leer la versión de un contrato; no cuenta', { ofertaNumero: numero })
    versiones.set(numero, definicion ? aV2(definicion) : null)
  }
  return versiones
}

// ---------------------------------------------------------------------------------------------------------------------
// planQueManda
// ---------------------------------------------------------------------------------------------------------------------

interface Candidato {
  fuente: 'LOCAL' | 'HIBRIDO' | 'CLASICO'
  tipo: PlanQueManda['tipo']
  contratoId: string | null
  planId: string
  nombreDeSuVersion: string
  rango: number
  baseTier: TierClasico
  featureCodes: string[] | null
  seatCap: number | null
  fin: number
}

/**
 * El núcleo puro: decide con lo ya leído (`l`), la vigente y las versiones de los contratos. Lo usan `planQueManda` (un negocio) y
 * `contratosNuevosQueMandan` (un lote): una sola regla.
 *
 * I-1: UNA escala de rango, la de la vigente. El rango de cada candidato se lee en la vigente por su `planId` (los ids nunca se
 * borran ni se reusan); si la vigente no lo trae (p. ej. el respaldo v1 con un plan nuevo), el de su `baseTier` en la vigente.
 * Funciones, tope, `baseTier` y nombre de respaldo siguen siendo los de la versión del contrato (congelados).
 */
function decidir(
  venueId: string,
  l: Leido,
  ahora: Date,
  vigenteLeida: PlanOfferDefinitionV2 | null,
  versiones: Map<number, PlanOfferDefinitionV2 | null>,
  ilegibles?: Set<string>,
): PlanQueManda {
  const finDeCobertura = coberturaDe(l, ahora)

  type Nuevo = Omit<Candidato, 'nombreDeSuVersion' | 'rango' | 'baseTier'> & { ofertaNumero: number | null }
  const nuevos: Nuevo[] = [
    ...l.locales
      .filter(c => c.startsAt <= ahora && ahora < (c.tipo === 'PRORROGA' ? c.endsAt : masGracia(c.endsAt)))
      .map(c => ({
        fuente: 'LOCAL' as const,
        tipo: c.tipo as TipoLocal,
        contratoId: c.id,
        planId: c.planId,
        ofertaNumero: c.ofertaNumero,
        featureCodes: c.featureCodes,
        seatCap: c.seatCap,
        fin: c.endsAt.getTime(),
      })),
    ...l.hibridos.flatMap(c => {
      const fines = c.periodos.filter(p => p.startsAt <= ahora && ahora < masGracia(p.endsAt)).map(p => p.endsAt.getTime())
      return fines.length
        ? [
            {
              fuente: 'HIBRIDO' as const,
              tipo: 'SUSCRIPCION' as const,
              contratoId: c.id,
              planId: c.planId,
              ofertaNumero: c.ofertaNumero,
              featureCodes: c.featureCodes,
              seatCap: c.seatCap,
              fin: Math.max(...fines),
            },
          ]
        : []
    }),
  ]
  // Ola 13 (Codex b1d r13 #1): la vigente sólo ordena y nombra a los candidatos. Sin ninguno (nada vivo ni clásico), «no lo cubre nada»
  // ya lo probaron las consultas y se decide con el respaldo, completo. Con candidatos y la vigente rota, este negocio no se decide
  // (estricto) o se decide con el respaldo (quien degrada, como antes).
  const vigente = vigenteLeida ?? aV2(ofertaDeRespaldo())
  if (!vigenteLeida && (nuevos.length || l.clasico)) ilegibles?.add(venueId)

  const candidatos: Candidato[] = []
  for (const c of nuevos) {
    const version = c.ofertaNumero === null ? null : (versiones.get(c.ofertaNumero) ?? null)
    const plan = version && planDe(version, c.planId)
    if (!version || !plan) {
      // 🚨 a propósito: un contrato que nombra un plan que su versión no trae es un error nuestro; no se inventa su plan.
      logger.error('🚨 planQueManda: el contrato nombra un plan que su versión no trae; no cuenta', {
        venueId,
        contratoId: c.contratoId,
        planId: c.planId,
        ofertaNumero: c.ofertaNumero,
      })
      ilegibles?.add(venueId)
      continue
    }
    const baseTier = baseTierDelPlan(plan, version.planes)
    const rango = (planDe(vigente, c.planId) ?? planDeLaOferta(vigente, baseTier)).rango
    candidatos.push({ ...c, nombreDeSuVersion: plan.displayName, rango, baseTier })
  }
  if (l.clasico) {
    const plan = planDeLaOferta(vigente, l.clasico)
    candidatos.push({
      fuente: 'CLASICO',
      tipo: null,
      contratoId: null,
      planId: l.clasico,
      nombreDeSuVersion: plan.displayName,
      rango: plan.rango,
      baseTier: l.clasico,
      featureCodes: null,
      seatCap: null,
      fin: Number.POSITIVE_INFINITY,
    })
  }

  const gana = candidatos.reduce<Candidato | null>(
    (mejor, c) => (!mejor || c.rango > mejor.rango || (c.rango === mejor.rango && c.fin > mejor.fin) ? c : mejor),
    null,
  )
  const cobertura = { finDeCobertura, finDeGracia: finDeCobertura && masGracia(finDeCobertura) }
  if (!gana) {
    const gratis = planDeLaOferta(vigente, 'FREE')
    return {
      fuente: 'NINGUNO',
      tipo: null,
      contratoId: null,
      planId: 'FREE',
      planName: gratis.displayName,
      rango: gratis.rango,
      baseTier: 'FREE',
      featureCodes: null,
      seatCap: null,
      ...cobertura,
      finDelContrato: null,
    }
  }
  return {
    fuente: gana.fuente,
    tipo: gana.tipo,
    contratoId: gana.contratoId,
    planId: gana.planId,
    planName: planDe(vigente, gana.planId)?.displayName ?? gana.nombreDeSuVersion,
    rango: gana.rango,
    baseTier: gana.baseTier,
    featureCodes: gana.featureCodes,
    seatCap: gana.seatCap,
    ...cobertura,
    finDelContrato: gana.fuente === 'CLASICO' ? null : new Date(gana.fin),
  }
}

/** Lee el lote (consultas fijas), la vigente y las versiones que nombran sus contratos (una consulta), y decide en memoria. */
async function resolverLote(
  venueIds: string[],
  ahora: Date,
  db: Db,
  lectura: Lectura = { incompleta: false },
): Promise<Map<string, PlanQueManda>> {
  return decidirLote(await leerLote(venueIds, ahora, db, true, lectura), ahora, db, lectura)
}

/**
 * Ola 9 (el conciliador del tier): los cuatro resultados de `planQueManda` (LOCAL, HIBRIDO, CLASICO y NINGUNO) de un lote, y si la
 * lectura quedó completa. Incompleta = se pasó un tope o falló la consulta de versiones: con eso nunca se repara (un resultado
 * incompleto jamás baja a Gratis). Ola 10: `ilegibles`, los negocios con un contrato vivo cuya versión falta o no se puede interpretar
 * (su plan sale igual que en `planQueManda`, pero tampoco se repara con él); ola 13: también los que tienen candidatos con la vigente
 * rota (los que no tienen ninguno se reparan: no los cubre nada).
 */
export async function resolverLoteCompleto(
  venueIds: string[],
  ahora: Date,
  db: Db = prisma,
): Promise<{ planes: Map<string, PlanQueManda>; completa: boolean; ilegibles: Set<string> }> {
  const lectura: Lectura & { ilegibles: Set<string> } = { incompleta: false, ilegibles: new Set() }
  const planes = await resolverLote(venueIds, ahora, db, lectura)
  return { planes, completa: !lectura.incompleta, ilegibles: lectura.ilegibles }
}

/** La vigente y las versiones que nombran los contratos de lo ya leído. */
async function versionesDe(leidos: Iterable<Leido>, db: Db, lectura: Lectura = { incompleta: false }) {
  const numeros = new Set<number>()
  for (const l of leidos) for (const c of [...l.locales, ...l.hibridos]) if (c.ofertaNumero !== null) numeros.add(c.ofertaNumero)
  const vigente = await vigenteV2(db, lectura)
  return { vigente, versiones: await versionesV2([...numeros], db, lectura) }
}

/** Decide lo ya leído con la vigente y las versiones de sus contratos. */
async function decidirLote(leidos: Map<string, Leido>, ahora: Date, db: Db, lectura?: Lectura): Promise<Map<string, PlanQueManda>> {
  const { vigente, versiones } = await versionesDe(leidos.values(), db, lectura)
  return new Map([...leidos].map(([id, l]) => [id, decidir(id, l, ahora, vigente, versiones, lectura?.ilegibles)]))
}

/**
 * `Venue.planTier` (lo que leen las apps viejas) que corresponde a un ganador, en UN solo lugar (ola 9): lo escriben
 * `sincronizarTierDelNegocio` y el conciliador. Con LOCAL o HIBRIDO, `tierParaAppsViejas` de SUS funciones; con CLASICO o NINGUNO,
 * su tier clásico. Nunca el máximo de los dos (r4 #1).
 */
export function tierDeLasAppsViejas(ganador: PlanQueManda): PlanTier {
  const nuevo = (ganador.fuente === 'LOCAL' || ganador.fuente === 'HIBRIDO') && ganador.featureCodes
  return aPlanTierDeVenue(nuevo ? tierParaAppsViejas(ganador.featureCodes as string[]) : ganador.baseTier)
}

export async function planQueManda(venueId: string, ahora: Date, db: Db = prisma, o: ComoLeer = {}): Promise<PlanQueManda> {
  const lectura = lecturaPara(o)
  const plan = (await resolverLote([venueId], ahora, db, lectura)).get(venueId) as PlanQueManda
  exigir(lectura, [venueId], o)
  return plan
}

export async function finDeCobertura(venueId: string, ahora: Date, db: Db = prisma, o: ComoLeer = {}): Promise<Date | null> {
  const lectura = lecturaPara(o)
  const l = (await leerLote([venueId], ahora, db, false, lectura)).get(venueId) as Leido
  exigir(lectura, [venueId], o)
  return coberturaDe(l, ahora)
}

/**
 * Ola r7 (A y C, Codex b1e r5 #1 y #3): los contratos de plan v2 pagados por delante de `ahora`, con el fin de su último periodo VÁLIDO:
 * los mismos que cuenta el estado común (sin revertir —reembolso o disputa— y que nombran al contrato), nunca `paidThrough`. Estricto.
 */
export async function pagadoPorAdelantado(
  venueId: string,
  ahora: Date,
  db: Db = prisma,
): Promise<Array<{ planId: string; stripeSubscriptionId: string; hasta: Date }>> {
  return (await ultimosPeriodosValidos(venueId, ahora, db)).filter(p => p.hasta > ahora)
}

/**
 * Ola r8 (B, Codex b1e r6 #2): hasta cuándo da acceso lo pagado de la suscripción de un plan v2 vivo, con la gracia (el fin de su último
 * periodo VÁLIDO + GRACIA_DIAS), o null si ya pasó. El mismo lector que el estado común: no depende de que el plan traiga funciones
 * (un plan que sólo sube el tope de usuarios no tiene concesiones). Estricto.
 */
export async function finDeLaGraciaPagada(
  venueId: string,
  stripeSubscriptionId: string,
  ahora: Date,
  db: Db = prisma,
): Promise<Date | null> {
  const fin = (await ultimosPeriodosValidos(venueId, ahora, db))
    .filter(p => p.stripeSubscriptionId === stripeSubscriptionId)
    .map(p => masGracia(p.hasta))
    .sort((a, b) => b.getTime() - a.getTime())[0]
  return fin && fin > ahora ? fin : null
}

/** El fin del último periodo VÁLIDO de una suscripción (el lote no trae los sellados), o null sin ninguno. */
const finDeLoValido = (c: { periodos: { endsAt: Date }[] }) =>
  c.periodos.reduce<Date | null>((m, p) => (!m || p.endsAt > m ? p.endsAt : m), null)

/** Cada contrato de plan v2 vivo con el fin de su último periodo válido que el lector ve (los que terminan en la gracia, también). */
async function ultimosPeriodosValidos(venueId: string, ahora: Date, db: Db) {
  const lectura = lecturaPara({})
  const l = (await leerLote([venueId], ahora, db, false, lectura)).get(venueId) as Leido
  exigir(lectura, [venueId], {})
  return l.hibridos.flatMap(c => {
    const hasta = finDeLoValido(c)
    return hasta ? [{ planId: c.planId, stripeSubscriptionId: c.stripeSubscriptionId, hasta }] : []
  })
}

export interface LoQueVence {
  /** El plan que manda hoy (lo de `planQueManda`). */
  manda: PlanQueManda
  /**
   * Hasta dónde llega de verdad el acceso de hoy, sin la gracia: el fin contractual del ÚLTIMO periodo de la cadena (un periodo local
   * que empieza dentro de la gracia del anterior la continúa; Codex b1d r4 #2); null sin cobertura. No es «pagado hasta»: ése sigue
   * siendo `finDeCobertura`.
   */
  fin: Date | null
  /** El plan que TERMINA esa cobertura: el que mandaría en su último instante (Codex b1d r1 #3); null sin cobertura. */
  alFin: PlanQueManda | null
  /**
   * El primer instante SIN el acceso de esa cobertura: el fin de la cadena más su gracia, o el fin de la prórroga que la alarga. Ahí se
   * le pregunta al lector si manda otro plan (ola 14, Codex b1d r14 #1); null sin cobertura.
   */
  accesoHasta: Date | null
  /** Hay un plan clásico (Pro o Premium sin contrato nuevo) con acceso en `ahora`. Puede terminar antes que la cobertura (una prueba). */
  quedaClasico: boolean
}

/**
 * Lo que necesita un aviso de vencimiento, de UNA lectura (Codex b1d r2 #1 y #5): el plan que manda hoy, el fin de la cobertura, el
 * plan que la termina, hasta cuándo da acceso y si hoy hay un clásico. Dos lecturas podían mezclar el nombre de una cobertura con la
 * fecha de otra si el negocio renovaba entre las dos. Con una cortesía Pro hasta el 14 sobre un prepago Básico hasta el 20, hoy manda
 * el Pro, pero lo que vence el 20 es el Básico. Misma regla que `planQueManda` (`decidir` y `coberturaDe`).
 *
 * La pérdida REAL (Codex b1d r4 #2): un periodo local que empieza antes o justo cuando termina la gracia del anterior (`endsAt` + 3 d)
 * no deja ningún hueco sin acceso, así que la cadena sigue hasta su fin, y se repite. Sin esto, una cortesía que termina el 14 con un
 * prepago ya pagado desde el 16 recibía «tu plan vence» por una pérdida que no iba a pasar. Una PRÓRROGA puede tender el puente hasta su
 * `endsAt` (sin gracia), pero nunca es lo que vence. Sólo alargan la cadena los periodos locales; lo híbrido y lo clásico, como antes.
 */
export async function loQueVence(venueId: string, ahora: Date, db: Db = prisma, o: ComoLeer = {}): Promise<LoQueVence> {
  const lectura = lecturaPara(o)
  return (await leerVences([venueId], ahora, db, lectura, () => exigir(lectura, [venueId], o))).vences.get(venueId) as LoQueVence
}

type Versiones = Awaited<ReturnType<typeof versionesDe>>['versiones']

/** Lee un lote y decide lo que USA cada negocio. `comprobar` corre después de cada decisión (el lector estricto lanza ahí). */
async function leerVences(
  ids: string[],
  ahora: Date,
  db: Db,
  lectura: Lectura,
  comprobar: () => void = () => {},
): Promise<{ vences: Map<string, LoQueVence>; leidos: Map<string, Leido>; versiones: Versiones }> {
  const leidos = await leerLote(ids, ahora, db, true, lectura)
  const { vigente, versiones } = await versionesDe(leidos.values(), db, lectura)
  const vences = new Map(
    ids.map(id => [id, venceDeLeido(id, leidos.get(id) as Leido, ahora, vigente, versiones, lectura.ilegibles, comprobar)]),
  )
  return { vences, leidos, versiones }
}

/** Lo que decide de `loQueVence`, sin leer nada. */
function venceDeLeido(
  venueId: string,
  l: Leido,
  ahora: Date,
  vigente: PlanOfferDefinitionV2 | null,
  versiones: Versiones,
  ilegibles: Set<string> | undefined,
  comprobar: () => void,
): LoQueVence {
  const cobertura = coberturaDe(l, ahora)
  const manda = decidir(venueId, l, ahora, vigente, versiones, ilegibles)
  comprobar()
  if (!cobertura) return { manda, fin: null, alFin: null, accesoHasta: null, quedaClasico: l.clasico !== null }
  let fin = cobertura
  let accesoHasta = masGracia(cobertura)
  // M2 (revisión de r4): la cadena sólo sigue si el último tramo de la cobertura es LOCAL; si es el periodo de una tarjeta, vence ese
  // periodo, como antes (sus correos son de la tarjeta).
  if (l.locales.some(c => c.tipo !== 'PRORROGA' && c.endsAt.getTime() === cobertura.getTime()))
    for (const c of [...l.locales].sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime())) {
      if (c.startsAt > accesoHasta) break
      if (c.endsAt <= fin) continue
      const finDeSuAcceso = finDeGraciaDe(c.tipo, c.endsAt)
      if (c.tipo !== 'PRORROGA') fin = c.endsAt
      if (finDeSuAcceso > accesoHasta) accesoHasta = finDeSuAcceso
    }
  const t = fin.getTime()
  const terminaAlFin: Leido = {
    locales: l.locales.filter(c => c.tipo !== 'PRORROGA' && c.endsAt.getTime() === t),
    hibridos: l.hibridos
      .map(c => ({ ...c, periodos: c.periodos.filter(p => p.endsAt.getTime() === t) }))
      .filter(c => c.periodos.length > 0),
    clasico: null,
  }
  // El periodo que termina la cobertura puede empezar después de hoy: su versión se revisa aquí.
  const alFin = decidir(venueId, terminaAlFin, new Date(t - 1), vigente, versiones, ilegibles)
  comprobar()
  return { manda, fin, alFin: alFin.fuente === 'NINGUNO' ? null : alFin, accesoHasta, quedaClasico: l.clasico !== null }
}

// ---------------------------------------------------------------------------------------------------------------------
// Estado común (ola E r4): lo que USA hoy (acceso) y lo que AUTORIZÓ pagar (obligación), de UNA lectura
// ---------------------------------------------------------------------------------------------------------------------

/** La tarjeta guardada de una obligación `APUNTE` (sus columnas que leen «Tu plan», «Cambiar tarjeta» y «Pagar ahora»). */
export type ApunteDeLaObligacion = Pick<
  CobroAlVencer,
  | 'id'
  | 'estado'
  | 'planId'
  | 'publicationId'
  | 'intervalo'
  | 'importeCents'
  | 'ofertaNumero'
  | 'tarjetaMarca'
  | 'tarjetaUltimos4'
  | 'purchaseId'
  | 'revision'
  | 'updatedAt'
>

/**
 * Lo que la dueña autorizó pagar, nunca una cortesía (que sólo mueve la fecha del apunte):
 * - `SUSCRIPCION`: el contrato v2 más nuevo sin terminar ni baja programada. Se cobra cuando termina SU último periodo, también uno que se
 *   le devolvió (lo renueva Stripe), dé acceso otro plan o ninguno. `FALLO` cuando ese periodo ya terminó y sigue en sus 3 días (la
 *   renovación no se cobró).
 * - `APUNTE`: la tarjeta guardada para el fin de la cobertura continua (R34): pendiente o cobrándose, o su FALLO/REVISAR de ESTE ciclo
 *   en la gracia. Si la cobertura la termina otro plan que ella pagó (prepago o compra), no es obligación: el cobro la reemplaza.
 * Sin ninguna: `null` (Gratis, prueba o cortesía sin tarjeta, suscripción con baja programada).
 */
export interface ObligacionDeCobro {
  tipo: 'SUSCRIPCION' | 'APUNTE'
  /** El contrato o el apunte. */
  id: string
  /** B2-S2: la revisión del contrato o del apunte; con `id`, «Quitar tarjeta» quita sólo la obligación que vio la dueña. */
  revision: number
  planId: string
  ofertaNumero: number | null
  intervalo: 'MONTHLY' | 'YEARLY' | null
  /** Con IVA: el del apunte, o el de la suscripción en la versión de su contrato (ola r5, D); null si esa versión no se puede leer. */
  importeCents: number | null
  /**
   * El próximo cobro (o el que no pasó): el fin del último periodo de la suscripción, o el fin de la cobertura continua del apunte. Null si
   * no se sabe, o si está al día y la sucursal suspendida (no se cobra mientras siga así).
   */
  seCobraEl: Date | null
  /** Ese fin + 3 días, también con la sucursal suspendida. */
  hasta: Date | null
  /**
   * B4 P6: hasta cuándo llega lo que ya pagó (o su prueba) de ESTE plan, si es después de ahora; si no, null. No es `seCobraEl`: con la
   * renovación devuelta se cobra el mes que viene y ya no hay nada pagado; con otro plan al final de la cobertura, ese día no es suyo.
   */
  sigueHasta: Date | null
  estado: 'AL_DIA' | 'COBRANDO' | 'FALLO' | 'REVISAR'
  stripeSubscriptionId?: string
  apunte?: ApunteDeLaObligacion
}

export interface EstadoDelPlan extends LoQueVence {
  obligacion: ObligacionDeCobro | null
  /**
   * Ola r5 (revisión r4, Minor 3): la suscripción pagada que ya pasó sus 3 días y el barrido todavía no corta (unos minutos). Mientras
   * siga viva en Stripe, guardar o pagar con tarjeta se rechaza (`TARJETA_VIVA`): «Tu plan» no ofrece esos botones. Null sin ninguna.
   */
  porCortar: string | null
  /** (B4 P5) Corre hoy un periodo pagado, de tarjeta o prepago, aunque otro plan mande encima (ver {@link correAlgoPagado}). */
  yaPago: boolean
}

/**
 * M1 (revisión de r1): el apunte se cierra REEMPLAZADO sólo si la cobertura la termina otro plan que ella pagó o contrató (un prepago
 * confirmado por transferencia, una compra). Una cortesía (o una prueba) de otro plan no: «Tu plan» y los correos prometieron cobrar su
 * tarjeta al fin de la cobertura (`loQueVence.fin`), y ese día se cobra el plan que ella eligió.
 */
export function loReemplazaOtroPlan(alFin: PlanQueManda | null, apunte: { planId: string }): alFin is PlanQueManda {
  return !!alFin && alFin.planId !== apunte.planId && (alFin.fuente === 'HIBRIDO' || alFin.tipo === 'PREPAGO')
}

/**
 * El FALLO o REVISAR es de ESTE ciclo si falló después del fin de la cobertura de hoy: uno de un ciclo anterior (la dueña pagó después
 * por transferencia y ese periodo también terminó) no se cobra aquí. El momento del fallo:
 * - con compra automática (E5), su `acceptedAt`: se escribe una sola vez y E5 sólo acepta con la cobertura ya terminada, así que es
 *   ≥ el fin de su ciclo;
 * - sin compra (la tarjeta ya no estaba ligada), `updatedAt`: E5 lo pasa a FALLO con la cobertura terminada, y ningún escritor deja
 *   un FALLO en FALLO (todos lo sacan a HECHO, VENCIDO, QUITADO o REEMPLAZADO).
 */
export async function esDeEsteCiclo(
  venueId: string,
  apunte: { purchaseId: string | null; updatedAt: Date },
  fin: Date,
  db: Pick<Db, 'hybridPurchase'> = prisma,
): Promise<boolean> {
  // Codex b1e r2: la compra se lee con su negocio.
  const compra = apunte.purchaseId
    ? await db.hybridPurchase.findFirst({ where: { id: apunte.purchaseId, venueId }, select: { acceptedAt: true } })
    : null
  return falloDesde(apunte, compra?.acceptedAt, fin)
}
/** La regla de {@link esDeEsteCiclo}, ya con su compra leída. */
const falloDesde = (apunte: { updatedAt: Date }, compraAceptadaEn: Date | null | undefined, fin: Date) =>
  (compraAceptadaEn ?? apunte.updatedAt) >= fin

const SELECT_APUNTE = {
  id: true,
  estado: true,
  planId: true,
  publicationId: true,
  intervalo: true,
  importeCents: true,
  ofertaNumero: true,
  tarjetaMarca: true,
  tarjetaUltimos4: true,
  purchaseId: true,
  revision: true,
  updatedAt: true,
} as const

const intervaloDe = (definition: unknown): ObligacionDeCobro['intervalo'] => {
  const i = (definition as { terms?: { interval?: unknown } } | null)?.terms?.interval
  return i === 'MONTHLY' || i === 'YEARLY' ? i : null
}

/** Ola r5 (A): una compra que ya se pagó; las demás (su primera factura abierta o rechazada, o cerrada) no son una suscripción que cobre. */
export const COMPRA_PAGADA = ['PAID', 'DELIVERING', 'COMPLETED']

/** La fecha de calendario de `instante` en `zona`, como medianoche UTC: la llave `paraFecha` de los avisos (`avisosDelPlan.diaLocal`). */
const diaDelAviso = (instante: Date, zona: string | null | undefined) =>
  new Date(`${formatInTimeZone(instante, zonaValida(zona), 'yyyy-MM-dd')}T00:00:00.000Z`)

/** `d` más `n` días de 24 h (para ventanas de avisos, medidas en UTC como su llave `paraFecha`). */
const diasMas = (d: Date, n: number) => new Date(d.getTime() + n * 86_400_000)

/** El precio con IVA de la suscripción en la versión de su contrato (ola r5, D); null si la versión o su precio no se pueden leer. */
function importeDeLaSuscripcion(versiones: Versiones, c: ContratoV2, intervalo: ObligacionDeCobro['intervalo']): number | null {
  const version = c.ofertaNumero === null ? null : versiones.get(c.ofertaNumero)
  if (!version || !c.planId || !intervalo) return null
  try {
    return planDePagoDe(version, c.planId)[intervalo === 'YEARLY' ? 'annual' : 'monthly'].grossCents
  } catch {
    return null
  }
}

/** Ventana del aviso `COBRO_FALLIDO` de un ciclo (B4 T3a): ±2 días del día local, y creado desde 2 días antes del fin del periodo. */
function ventanaDelAviso(seCobraEl: Date, zona: string | null | undefined) {
  const dia = diaDelAviso(seCobraEl, zona)
  return { desde: diasMas(dia, -2), hasta: diasMas(dia, 2), creadoDesde: diasMas(seCobraEl, -2) }
}

/**
 * Lo que la decisión del cobro puede necesitar además de lo que trae el lote, con tres estados: `undefined` = no se ha leído (se pide),
 * `null` o `false` = no hay, lo demás = lo leído. «No lo pregunté» nunca se confunde con «no existe».
 */
interface DatosDelCobro {
  /** El cobro de sus suscripciones sin baja programada, por contrato. Se lee para todas antes de decidir. */
  cobros: Map<string, CobroDelContrato>
  /** El apunte vivo más recientemente tocado. */
  apunte?: ApunteDeLaObligacion | null
  /** La sucursal de ese apunte está suspendida. */
  suspendida?: boolean
  /** El `acceptedAt` de la compra automática de ese apunte. */
  compraAceptadaEn?: Date | null
  /** Stripe avisó de un intento rechazado en ESTE ciclo. */
  avisoDeFallo?: boolean
}
type Pide = { pide: 'APUNTE' } | { pide: 'COMPRA'; purchaseId: string } | ({ pide: 'AVISO' } & ReturnType<typeof ventanaDelAviso>)
type Cobro = Pick<EstadoDelPlan, 'obligacion' | 'porCortar'>

/** B4 P6 (founder, 22-dic): con la sucursal suspendida no se cobra su plan; decir el día sería prometer un cobro que no va a pasar. */
export const estaSuspendida = (venue: { status: VenueStatus } | null | undefined) =>
  !!venue && NON_OPERATIONAL_VENUE_STATUSES.includes(venue.status)

/** Pura: la obligación de la tarjeta guardada, `null` si no lo es, o lo que falta leer para saberlo. */
function decidirApunte(vence: LoQueVence, ahora: Date, d: DatosDelCobro): ObligacionDeCobro | Pide | null {
  if (d.apunte === undefined) return { pide: 'APUNTE' }
  const { apunte } = d
  if (!apunte) return null
  const base = {
    tipo: 'APUNTE' as const,
    id: apunte.id,
    revision: apunte.revision,
    planId: apunte.planId,
    ofertaNumero: apunte.ofertaNumero,
    intervalo: apunte.intervalo === 'YEARLY' ? ('YEARLY' as const) : ('MONTHLY' as const),
    importeCents: apunte.importeCents,
    sigueHasta: vence.fin && vence.fin > ahora && vence.alFin?.planId === apunte.planId ? vence.fin : null,
    apunte,
  }
  if (apunte.estado === 'PENDIENTE' || apunte.estado === 'COBRANDO') {
    if (apunte.estado === 'PENDIENTE' && loReemplazaOtroPlan(vence.alFin, apunte)) return null
    const { fin } = vence
    const alDia = apunte.estado === 'PENDIENTE'
    return { ...base, seCobraEl: alDia && d.suspendida ? null : fin, hasta: fin && masGracia(fin), estado: alDia ? 'AL_DIA' : 'COBRANDO' }
  }
  // FALLO o REVISAR: sólo en la gracia de la cobertura y si es de ESTE ciclo (`esDeEsteCiclo`, lo que acepta «Pagar ahora»).
  const cobertura = vence.manda.finDeCobertura
  if (!cobertura || cobertura > ahora) return null
  if (apunte.purchaseId && d.compraAceptadaEn === undefined) return { pide: 'COMPRA', purchaseId: apunte.purchaseId }
  if (!falloDesde(apunte, d.compraAceptadaEn, cobertura)) return null
  return { ...base, seCobraEl: cobertura, hasta: masGracia(cobertura), estado: apunte.estado === 'FALLO' ? 'FALLO' : 'REVISAR' }
}

/**
 * (B4 P5 T0, Codex r4 H5) Lo que ya se pagó y corre en `ahora`: un prepago o el periodo de una tarjeta, mande o no, y aunque ya no se
 * renueve. No cuentan el que no empieza, el que sólo está en sus 3 días ni el devuelto (`leerLote` no lo trae).
 */
const correAlgoPagado = (l: Leido, ahora: Date) =>
  [...l.locales.filter(c => c.tipo === 'PREPAGO'), ...l.hibridos.flatMap(c => c.periodos)].some(
    t => t.startsAt <= ahora && ahora < t.endsAt,
  )

/** Las suscripciones que pueden cobrar: una con la baja programada ya no se renueva, y su detalle ni se pide (Codex código r3 H4). */
const puedenCobrar = (l: Leido) => l.hibridos.filter(c => !c.cancelAt)

/** Pura: lo que el negocio autorizó pagar y lo que está por cortar, o lo que falta leer para saberlo. */
function decidirCobro(l: Leido, vence: LoQueVence, ahora: Date, versiones: Versiones, d: DatosDelCobro): Cobro | Pide {
  // El lote viene del más nuevo al más viejo (id descendente). Ola r5 (A): la suscripción que cobra es la primera sin baja programada
  // que de verdad se renueva: su compra ya se pagó (una impagada no es «al día»: manda su apunte en FALLO, con «Pagar ahora») y nadie la
  // canceló en sus 3 días («Quitar tarjeta» o el corte: su `CANCEL_AT_CUT` ya hecho; su acceso sigue hasta el fin de la gracia, sin
  // cobro). Una que canceló la cobranza de Stripe sigue siendo la renovación que falló (con sus 3 días), salvo con la factura pagada (R21:
  // la entrega anota su `CANCEL_AT_CUT`) o con una tarjeta guardada después.
  let porCortar: string | null = null
  for (const sub of puedenCobrar(l)) {
    const c = d.cobros.get(sub.id)
    if (!c?.purchase || !COMPRA_PAGADA.includes(c.purchase.status) || c.purchase.operations.length) continue
    // B4 P6: devuelto o no, Stripe cobra otra vez al fin de su último periodo.
    const seCobraEl = sub.finDelCiclo
    const hasta = seCobraEl && masGracia(seCobraEl)
    // Pasados sus 3 días el barrido la corta: ya no se cobra. El lote sólo trae los periodos que siguen en su gracia: sin ninguno, lo
    // entregado (`paidThrough`) dice si ya venció; si no (aún sin entregar), se cobra sin fecha conocida.
    const vencida = hasta ? hasta <= ahora : !!c.paidThrough && masGracia(c.paidThrough) <= ahora
    // Ola r6 (O): una vencida queda «por cortar» y se sigue: una más vieja que sigue viva es la que cobra.
    if (vencida) {
      porCortar ??= sub.stripeSubscriptionId
      continue
    }
    const terminado = !!seCobraEl && seCobraEl <= ahora
    if (terminado) {
      // Ola r6 (B, b1e r4 #1): con su periodo terminado, una tarjeta guardada DESPUÉS es lo que ella autorizó (sólo se guarda sin tarjeta
      // viva: la cobranza de Stripe ya canceló esta; p. ej. con una cortesía encima). Sin esa tarjeta, sigue la renovación que falló.
      const apunte = decidirApunte(vence, ahora, d)
      if (apunte) return 'pide' in apunte ? apunte : { obligacion: apunte, porCortar }
      // Ola r5 (revisión r4, Minor 5): su periodo terminó, pero «no se pudo cobrar» sólo con la evidencia de un intento rechazado: el
      // aviso `invoice.payment_failed` de Stripe, que registra el COBRO_FALLIDO de ese día. Sin ella, Stripe todavía la está cobrando.
      if (d.avisoDeFallo === undefined) return { pide: 'AVISO', ...ventanaDelAviso(seCobraEl, c.venue?.timezone) }
    }
    const intervalo = intervaloDe(c.publication?.definition)
    const pagado = finDeLoValido(sub)
    return {
      obligacion: {
        tipo: 'SUSCRIPCION',
        id: sub.id,
        revision: c.revision,
        planId: sub.planId,
        ofertaNumero: sub.ofertaNumero,
        intervalo,
        importeCents: importeDeLaSuscripcion(versiones, sub, intervalo),
        seCobraEl: !terminado && estaSuspendida(c.venue) ? null : seCobraEl,
        hasta,
        sigueHasta: pagado && pagado > ahora ? pagado : null,
        estado: !terminado ? 'AL_DIA' : d.avisoDeFallo ? 'FALLO' : 'COBRANDO',
        stripeSubscriptionId: sub.stripeSubscriptionId,
      },
      porCortar,
    }
  }
  const apunte = decidirApunte(vence, ahora, d)
  return apunte && 'pide' in apunte ? apunte : { obligacion: apunte, porCortar }
}

/** Lo que dice si cobran estas suscripciones, en UNA consulta para todas. */
async function leerCobros(contratos: { id: string; venueId: string }[], db: Db): Promise<DatosDelCobro['cobros']> {
  if (!contratos.length) return new Map()
  const filas = await db.hybridContract.findMany({
    where: { id: { in: contratos.map(c => c.id) }, venueId: { in: [...new Set(contratos.map(c => c.venueId))] } },
    select: {
      id: true,
      paidThrough: true,
      revision: true,
      publication: { select: { definition: true } },
      venue: { select: { timezone: true, status: true } },
      purchase: {
        select: { status: true, operations: { where: { step: 'CANCEL_AT_CUT', status: 'OBSERVED' }, select: { id: true }, take: 1 } },
      },
    },
    take: contratos.length,
  })
  return new Map(filas.map(({ id, ...cobro }) => [id, cobro]))
}

/**
 * B4 (plan v5): el ÚNICO lector del estado común. `estadoDelPlan` es un lote de UN negocio y `estadosDelPlanPorLote`, de muchos: las
 * mismas consultas, la misma decisión y las mismas preguntas. Primero, el cobro de todas las suscripciones que pueden cobrar; luego
 * `decidirCobro` contesta o dice qué le falta, y cada etapa lee, en UNA consulta para todos los que lo piden, sólo eso: un negocio ya
 * decidido no pregunta nada (una suscripción al corriente nunca lee la tarjeta guardada). El orden APUNTE → COMPRA → AVISO es el de la
 * decisión y nadie pide hacia atrás: tres etapas bastan siempre.
 */
async function leerEstados(
  ids: string[],
  ahora: Date,
  db: Db,
  lectura: Lectura,
  comprobar?: () => void,
): Promise<{ estados: Map<string, EstadoDelPlan>; leidos: Map<string, Leido> }> {
  const { leidos, vences, versiones } = await leerVences(ids, ahora, db, lectura, comprobar)
  const cobros = await leerCobros(
    ids.flatMap(venueId => puedenCobrar(leidos.get(venueId) as Leido).map(c => ({ id: c.id, venueId }))),
    db,
  )
  const datos = new Map<string, DatosDelCobro>(ids.map(id => [id, { cobros }]))
  const datosDe = (id: string) => datos.get(id) as DatosDelCobro
  const decide = (id: string) => decidirCobro(leidos.get(id) as Leido, vences.get(id) as LoQueVence, ahora, versiones, datosDe(id))
  const losQuePiden = <K extends Pide['pide']>(etapa: K) =>
    ids.flatMap(venueId => {
      const d = decide(venueId)
      return 'pide' in d && d.pide === etapa ? [{ venueId, ...(d as Extract<Pide, { pide: K }>) }] : []
    })

  const sinApunte = losQuePiden('APUNTE')
  if (sinApunte.length) {
    const filas = await db.cobroAlVencer.findMany({
      where: { venueId: { in: sinApunte.map(p => p.venueId) }, estado: { in: ['PENDIENTE', 'COBRANDO', 'FALLO', 'REVISAR'] } },
      // El más recientemente tocado de CADA negocio. Prisma aplica `distinct` y `take` en memoria, DESPUÉS de leer (la base no recibe
      // LIMIT): por eso uno con muchos no esconde el de otro (probado en Postgres).
      // ponytail: lee todos los suyos: a lo más uno vivo (índice único) más sus FALLO de ciclos anteriores, unos 12 al año; si algún día
      // son cientos por negocio, `DISTINCT ON` en SQL.
      distinct: ['venueId'],
      orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
      select: { ...SELECT_APUNTE, venueId: true, venue: { select: { status: true } } },
      take: sinApunte.length,
    })
    const vivos = new Map(filas.map(({ venueId, venue, ...apunte }) => [venueId, { apunte, suspendida: estaSuspendida(venue) }]))
    for (const { venueId } of sinApunte) datos.set(venueId, { cobros, apunte: null, ...vivos.get(venueId) })
  }

  const sinCompra = losQuePiden('COMPRA')
  if (sinCompra.length) {
    const filas = await db.hybridPurchase.findMany({
      where: { id: { in: sinCompra.map(p => p.purchaseId) }, venueId: { in: sinCompra.map(p => p.venueId) } },
      select: { id: true, venueId: true, acceptedAt: true },
      take: sinCompra.length,
    })
    // Codex b1e r2: la compra se lee con su negocio.
    const aceptadas = new Map(filas.map(f => [`${f.venueId} ${f.id}`, f.acceptedAt]))
    for (const p of sinCompra) datosDe(p.venueId).compraAceptadaEn = aceptadas.get(`${p.venueId} ${p.purchaseId}`) ?? null
  }

  const sinAviso = losQuePiden('AVISO')
  if (sinAviso.length) {
    const filas = await db.avisoDelPlan.findMany({
      where: {
        tipo: 'COBRO_FALLIDO',
        OR: sinAviso.map(p => ({
          venueId: p.venueId,
          paraFecha: { gte: p.desde, lte: p.hasta },
          createdAt: { gte: p.creadoDesde },
        })),
      },
      distinct: ['venueId'],
      select: { venueId: true },
      take: sinAviso.length,
    })
    const conFallo = new Set(filas.map(f => f.venueId))
    for (const { venueId } of sinAviso) datosDe(venueId).avisoDeFallo = conFallo.has(venueId)
  }

  const estados = new Map(
    ids.map(id => {
      const cobro = decide(id)
      // Inalcanzable (cada etapa le contesta a todos los que piden): nunca se decide con algo sin leer.
      if ('pide' in cobro) throw new LecturaIncompletaError([id])
      return [id, { ...(vences.get(id) as LoQueVence), ...cobro, yaPago: correAlgoPagado(leidos.get(id) as Leido, ahora) }]
    }),
  )
  return { estados, leidos }
}

/**
 * Ola E r4 (dirección de Astra, familia B): el estado común del negocio en `ahora`, de la MISMA lectura que `loQueVence`. Lo pintan
 * «Tu plan», el bot, el MCP, los correos del plan y el tope de usuarios; nadie lo recalcula. Las operaciones de dinero no confían en
 * él: lo vuelven a leer bajo los candados del plan (con su `db`). Estricto salvo `degradar`, como el lector.
 */
export async function estadoDelPlan(venueId: string, ahora: Date, db: Db = prisma, o: ComoLeer = {}): Promise<EstadoDelPlan> {
  const lectura = lecturaPara(o)
  return (await leerEstados([venueId], ahora, db, lectura, () => exigir(lectura, [venueId], o))).estados.get(venueId) as EstadoDelPlan
}

/** Cuántos negocios se leen de una vez. */
const NEGOCIOS_POR_LOTE = 200
/** Tantas lecturas seguidas sin resolver ya no son de un negocio (a uno solo entre 200 se le aísla en 9): es la base entera. */
const FALLAS_SEGUIDAS = 16

/**
 * B4 T1b: el estado común de MUCHOS negocios, con un número fijo de consultas por cada {@link NEGOCIOS_POR_LOTE}. Cada negocio sale en
 * `estados` (lo mismo que contesta `estadoDelPlan`) o en `ilegibles` (donde `estadoDelPlan` lanza `LECTURA_INCOMPLETA`), nunca en los
 * dos: quien cuenta o repara con esto trata aparte a los ilegibles, nunca como «sin cobro».
 *
 * `locales`: los contratos locales vivos o futuros de cada negocio de `estados`, de la MISMA lectura con la que se decidió (Codex código
 * r3 H1): «Corregir fin» del SUPERADMIN no los vuelve a leer con otro tope. Son internos (llevan su revisión): no salen al cliente.
 *
 * Si una lectura del lote falla o queda corta no se sabe de quién fue: se parte por la mitad hasta aislarlo, y los demás se deciden
 * normal. Si lo que falla es la base (`isDatabaseUnavailableError`, o {@link FALLAS_SEGUIDAS} lecturas seguidas) lanza
 * `LECTURA_INCOMPLETA` (503, «intenta de nuevo»): nunca un resultado a medias, ni una falla repetida por cada negocio.
 */
export async function estadosDelPlanPorLote(
  venueIds: readonly string[],
  ahora: Date,
  db: Db = prisma,
): Promise<{ estados: Map<string, EstadoDelPlan>; ilegibles: Set<string>; locales: Map<string, Local[]> }> {
  const estados = new Map<string, EstadoDelPlan>()
  const ilegibles = new Set<string>()
  const locales = new Map<string, Local[]>()
  let seguidas = 0
  const resolver = async (grupo: string[]): Promise<void> => {
    const suyos = new Set<string>()
    const lectura: Lectura = { incompleta: false, ilegibles: suyos }
    try {
      const lote = await leerEstados(grupo, ahora, db, lectura, () => {
        if (lectura.causa) throw lectura.causa
        // Corta = no se sabe de quién: nadie de este grupo se decide con ella. Los ilegibles sí tienen dueño y salen aparte.
        exigir({ incompleta: lectura.incompleta }, grupo, {})
      })
      seguidas = 0
      for (const [id, estado] of lote.estados) {
        if (suyos.has(id)) ilegibles.add(id)
        else {
          estados.set(id, estado)
          locales.set(id, (lote.leidos.get(id) as Leido).locales)
        }
      }
      return
    } catch (error) {
      const esLaBase = isDatabaseUnavailableError(error) || ++seguidas > FALLAS_SEGUIDAS
      logger.warn(`estadosDelPlanPorLote: ${esLaBase ? 'la base no contesta; se deja de intentar' : 'se parte para aislar al negocio'}`, {
        negocios: grupo.length,
        error: error instanceof Error ? error.message : String(error),
      })
      if (esLaBase) throw new LecturaIncompletaError(grupo)
    }
    if (grupo.length === 1) {
      ilegibles.add(grupo[0])
      return
    }
    const mitad = Math.ceil(grupo.length / 2)
    await resolver(grupo.slice(0, mitad))
    await resolver(grupo.slice(mitad))
  }
  const ids = [...new Set(venueIds)]
  for (let i = 0; i < ids.length; i += NEGOCIOS_POR_LOTE) await resolver(ids.slice(i, i + NEGOCIOS_POR_LOTE))
  return { estados, ilegibles, locales }
}

export async function sigueEnSuPlan(venueId: string, ahora: Date, db: Db = prisma): Promise<boolean> {
  const fin = await finDeCobertura(venueId, ahora, db)
  return fin !== null && ahora < masGracia(fin)
}

/** El filtro de «este negocio tiene un contrato nuevo que podría mandar». `getVenuePlanInfo` sólo llega aquí con `Venue.conContratosNuevos`. */
const dondeHayContratosNuevos = (ahora: Date) => ({
  contratosLocales: { endedAt: null, startsAt: { lte: ahora }, endsAt: { gt: new Date(ahora.getTime() - GRACIA_MS) } },
  hybridContracts: { endedAt: null, planId: { not: null } },
})

/**
 * Por lote (r4 #3, I-2): lo que leen los topes de usuarios. Sólo aparecen los negocios donde manda un contrato local o híbrido v2.
 * Con ninguno, UNA consulta y el mapa vacío (el lector de hoy decide igual que antes). Con alguno, un número fijo de consultas sin
 * importar cuántos negocios traiga el lote: una por tabla (`leerLote`), la vigente y una por cada versión distinta que se nombre.
 */
export async function contratosNuevosQueMandan(
  venueIds: string[],
  ahora: Date,
  db: Db = prisma,
  o: ComoLeer = {},
): Promise<Map<string, PlanQueManda>> {
  const mapa = new Map<string, PlanQueManda>()
  const ids = [...new Set(venueIds)]
  if (!ids.length) return mapa
  const w = dondeHayContratosNuevos(ahora)
  const conContratos = await db.venue.findMany({
    where: { id: { in: ids }, OR: [{ contratosLocales: { some: w.contratosLocales } }, { hybridContracts: { some: w.hybridContracts } }] },
    select: { id: true },
    orderBy: { id: 'asc' },
    take: ids.length,
  })
  if (!conContratos.length) return mapa
  const lectura = lecturaPara(o)
  const leidos = conContratos.map(v => v.id)
  const planes = await resolverLote(leidos, ahora, db, lectura)
  exigir(lectura, leidos, o)
  for (const [id, plan] of planes) if (plan.fuente === 'LOCAL' || plan.fuente === 'HIBRIDO') mapa.set(id, plan)
  return mapa
}

/** ¿Hay una obligación local (PRUEBA, PREPAGO o CORTESIA) sin `endedAt` cuya gracia no ha terminado, vigente o futura? (r4 #6) */
export async function hayObligacionLocal(venueId: string, ahora: Date, db: Db = prisma): Promise<boolean> {
  const desde = new Date(ahora.getTime() - GRACIA_MS)
  const obligaciones = ['PRUEBA', 'PREPAGO', 'CORTESIA']
  const filas = await db.contratoLocal.findMany({
    where: { venueId, endedAt: null, tipo: { in: obligaciones }, endsAt: { gt: desde } },
    select: { tipo: true, endsAt: true, endedAt: true },
    take: 1,
  })
  return filas.some(f => !f.endedAt && obligaciones.includes(f.tipo) && ahora < masGracia(f.endsAt))
}

/** E10 (B4): el código del 409 cuando un camino clásico quiere vender o dar un plan encima de una obligación local. */
export const PLAN_LOCAL_VIGENTE = 'PLAN_LOCAL_VIGENTE'
/** E10 (B4): el mismo 409, con el texto para el dueño (Checkout y cambio clásico). */
export const MENSAJE_PLAN_LOCAL_PARA_EL_DUENO = 'Este negocio ya tiene un plan vigente. Para cambiarlo, espera a que termine o escríbenos.'
export const MENSAJE_PLAN_LOCAL_EN_EL_SUPERADMIN =
  'Este negocio tiene un plan nuevo vigente. Termínalo o espera a que venza antes de activar un plan clásico.'

/**
 * B4 (r4 #6, r5 #6): las acciones del SUPERADMIN que DAN o ACTIVAN cobertura clásica la llaman dentro de SU transacción, con el
 * candado de obligaciones ya tomado. Por existencia ({@link hayObligacionLocal}), no por quién gana. Las que la quitan no la llaman.
 */
export async function exigirSinObligacionLocal(tx: Prisma.TransactionClient, venueId: string, ahora: Date = new Date()): Promise<void> {
  if (await hayObligacionLocal(venueId, ahora, tx)) throw new AppError(MENSAJE_PLAN_LOCAL_EN_EL_SUPERADMIN, 409, true, PLAN_LOCAL_VIGENTE)
}

/** D8 (rumbo B del founder, 14-dic): un solo plan cobrando a la vez. Lo decide `exigirQueStripeNoCobreUnPlan` (sinPlanQueStripeCobre.ts). */
export const PLAN_CLASICO_CON_TARJETA = 'PLAN_CLASICO_CON_TARJETA'
export const MENSAJE_PLAN_CLASICO_CON_TARJETA =
  'Este negocio paga su plan con tarjeta. Para regalarle meses, ponle un descuento a su plan o espera a que termine.'

// ---------------------------------------------------------------------------------------------------------------------
// Candados
// ---------------------------------------------------------------------------------------------------------------------

/** F1: el 409 de una espera de candado vencida en los caminos de planes libres (nunca un 500 ni una conexión colgada). */
export const COBRO_EN_CURSO = 'COBRO_EN_CURSO'
export const MENSAJE_COBRO_EN_CURSO = 'Hay un cobro en curso en este negocio. Intenta de nuevo en un minuto.'
/**
 * F1: el `timeout` de las transacciones que esperan el candado de obligaciones. El `lock_timeout` (15 s, el de `grantTrialForVenue` y
 * `assignCompPlan`) vence ANTES; si varias esperas suman el plazo, el P2028 también sale 409 (R5b, {@link cobroEnCursoSiVencio}).
 */
export const TIMEOUT_CON_ESPERA_DEL_CANDADO_MS = 30_000

/**
 * F1: convierte una espera vencida (55P03) en el 409 `COBRO_EN_CURSO`; R5b: también un P2028 (el plazo de la transacción se agotó
 * sumando esperas). Sólo lo usan las transacciones nuevas de planes libres (cortesía, alta y conversión con prueba); cualquier otro
 * error pasa tal cual.
 */
export function cobroEnCursoSiVencio(e: unknown): unknown {
  const plazoAgotado = !(e instanceof AppError) && (e as { code?: unknown } | null)?.code === 'P2028'
  return plazoAgotado || esEsperaVencida(e) ? new AppError(MENSAJE_COBRO_EN_CURSO, 409, true, COBRO_EN_CURSO) : e
}

/**
 * F1 + R5: `lock_timeout` = 15 s SÓLO mientras `tomar` toma sus candados (vencer es 409 `COBRO_EN_CURSO`); después vuelve el valor
 * previo, para que lo que sigue en la transacción espere como antes (p. ej. el CAS de la conversión tras la limpieza de otra pestaña).
 */
async function conTopeDe15s(tx: Prisma.TransactionClient, tomar: () => Promise<unknown>): Promise<void> {
  const [{ previo }] = await tx.$queryRaw<Array<{ previo: string }>>`SELECT current_setting('lock_timeout') AS previo`
  await tx.$executeRaw`SET LOCAL lock_timeout = '15s'`
  try {
    await tomar()
  } catch (e) {
    throw cobroEnCursoSiVencio(e)
  }
  await tx.$queryRaw`SELECT set_config('lock_timeout', ${previo}, true)`
}

/**
 * `stripe-obligaciones:<venueId>`: sin esperar, `false` si otro lo tiene; esperando, la misma llave con `pg_advisory_xact_lock` y un
 * tope de 15 s ({@link conTopeDe15s}): `autorizarObligacionNueva` puede retener el candado hasta 150 s mientras habla con Stripe.
 */
export async function tomarCandadoDeObligaciones(tx: Prisma.TransactionClient, venueId: string, o: { esperar: boolean }): Promise<boolean> {
  const llave = `stripe-obligaciones:${venueId}`
  if (o.esperar) {
    await conTopeDe15s(tx, () => tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${llave}))::text`)
    return true
  }
  const [candado] = await tx.$queryRaw<{ tomado: boolean }[]>`SELECT pg_try_advisory_xact_lock(hashtext(${llave})) AS tomado`
  return !!candado?.tomado
}

/** R1: la llave del candado de «Terminar/Reactivar mi Pro» (`setCancelIntent`), escrita en UN solo lugar. */
export const llaveDeCancelarElPlan = (venueId: string) => `plan-cancel-intent:${venueId}`

/** Ola 2b: la expresión del candado de «Terminar/Reactivar mi Pro», en UN solo lugar (la toman `setCancelIntent` y el intento). */
export const candadoDeCancelarElPlanSql = (venueId: string) => Prisma.sql`hashtextextended(${llaveDeCancelarElPlan(venueId)}, 0)`

/**
 * R1 (Codex b1b r2 #1): INTENTA (sin esperar) el candado de `setCancelIntent`, que comprueba que no haya plan local y luego habla con
 * Stripe bajo ese candado. Quien crea cobertura local lo intenta DESPUÉS de los suyos: ocupado = «Reactivar» en curso. Nadie toma
 * esta llave y luego `stripe-obligaciones` (sólo `setCancelIntent` la toma, y no toma otra), y un intento no espera: no hay ciclo.
 */
export async function intentarCandadoDeCancelarElPlan(tx: Prisma.TransactionClient, venueId: string): Promise<boolean> {
  const [c] = await tx.$queryRaw<{ tomado: boolean }[]>`
    SELECT pg_try_advisory_xact_lock(${candadoDeCancelarElPlanSql(venueId)}) AS tomado`
  return !!c?.tomado
}

/** Las invitaciones pendientes del negocio (FOR UPDATE) → `lockSeatCap`. */
async function invitacionesYTope(tx: Prisma.TransactionClient, venueId: string): Promise<void> {
  await tx.$queryRaw`SELECT "id" FROM "Invitation" WHERE "venueId" = ${venueId} AND "status" = 'PENDING' FOR UPDATE`
  await lockSeatCap(tx, [venueId])
}

/**
 * obligaciones → invitaciones pendientes del negocio (FOR UPDATE) → `lockSeatCap` (r4 #5): el orden de aceptar una invitación (su
 * fila → seat-cap) y del recorte de hoy (invitaciones → equipo). El alta NO lo usa (r5 #5): toma obligaciones → organización.
 * Esperando, los tres bajo UN tope de 15 s que se devuelve al terminar (R5).
 */
export async function tomarCandadosDelPlan(tx: Prisma.TransactionClient, venueId: string, o: { esperar: boolean }): Promise<boolean> {
  if (o.esperar) {
    await conTopeDe15s(tx, async () => {
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${`stripe-obligaciones:${venueId}`}))::text`
      await invitacionesYTope(tx, venueId)
    })
    return true
  }
  if (!(await tomarCandadoDeObligaciones(tx, venueId, o))) return false
  try {
    await invitacionesYTope(tx, venueId)
  } catch (e) {
    throw cobroEnCursoSiVencio(e)
  }
  return true
}
