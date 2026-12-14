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
import { Prisma, type PrismaClient } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import logger from '@/config/logger'
import AppError from '@/errors/AppError'
import { ofertaDeRespaldo, ofertaPorNumero, ofertaVigente } from '@/services/billing/planOffer'
import { aV2, baseTierDelPlan, planDe, planDeLaOferta, type PlanOfferDefinitionV2 } from '@/services/billing/planOfferV2'
import { PAID_PLAN_TIER_CODES } from '@/services/access/repartoDePlanes'
import { ventanaDeAccesoWhere } from '@/services/access/ventanaDeAcceso'
import { lockSeatCap } from '@/services/access/seatCap.service'
import { esEsperaVencida } from '@/utils/esperaDeCandados'

export const GRACIA_DIAS = 3
const GRACIA_MS = GRACIA_DIAS * 86_400_000
const masGracia = (d: Date) => new Date(d.getTime() + GRACIA_MS)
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
}

// ---------------------------------------------------------------------------------------------------------------------
// Lectura
// ---------------------------------------------------------------------------------------------------------------------

interface Tramo {
  startsAt: Date
  endsAt: Date
}
interface Local extends Tramo {
  id: string
  tipo: string
  planId: string
  ofertaNumero: number
  featureCodes: string[]
  seatCap: number | null
  endedAt: Date | null
}
interface ContratoV2 {
  id: string
  planId: string
  ofertaNumero: number | null
  featureCodes: string[]
  seatCap: number | null
  periodos: Tramo[]
}
interface Leido {
  locales: Local[]
  hibridos: ContratoV2[]
  clasico: 'PRO' | 'PREMIUM' | null
}

/**
 * Los contratos que pueden contar ahora o alargar la cobertura (su fin + gracia es posterior a `ahora`), de un lote de negocios:
 * UNA consulta por tabla con `venueId IN (...)`, sin importar cuántos (I-2). Un negocio sin nada sale con listas vacías.
 */
async function leerLote(venueIds: string[], ahora: Date, db: Db, conClasico: boolean): Promise<Map<string, Leido>> {
  const ids = [...new Set(venueIds)]
  const porNegocio = new Map<string, Leido>(ids.map(id => [id, { locales: [], hibridos: [], clasico: null }]))
  if (!ids.length) return porNegocio
  const desde = new Date(ahora.getTime() - GRACIA_MS)
  const n = ids.length
  // ponytail (C11): los `take` son del LOTE entero, no por negocio: 50 × n locales, 20 × n híbridos, 100 × n periodos y 2 × n filas
  // clásicas en total. Un negocio con muchos puede comerse el cupo de otro del mismo lote; hoy cada uno trae a lo más 2-3. Si una
  // lectura llena su tope (F2: se grita con 🚨, nunca en silencio), paginar por negocio.
  const tope = <T>(tabla: string, filas: T[], take: number): T[] => {
    if (filas.length >= take)
      logger.error('🚨 planQueManda: una lectura del lote llenó su tope; puede faltar algún contrato (paginar)', {
        tabla,
        filas: filas.length,
        take,
        negociosEnElLote: n,
      })
    return filas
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
      },
      orderBy: [{ startsAt: 'asc' }, { id: 'asc' }],
      take: 50 * n,
    }),
    50 * n,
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
        ...(conClasico ? { grants: { where: concesionViva, select: { id: true }, take: 1 } } : {}),
      },
      // Los más nuevos sobreviven al tope.
      orderBy: { id: 'desc' },
      take: 20 * n,
    }),
    20 * n,
  ).filter(c => !c.endedAt) as Array<{
    id: string
    venueId: string
    stripeSubscriptionId: string
    planId: string | null
    ofertaNumero: number | null
    planTier: string | null
    featureCodes: string[]
    seatCap: number | null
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
            revertidoAt: null,
            endsAt: { gt: desde },
          },
          select: { venueId: true, stripeSubscriptionId: true, startsAt: true, endsAt: true, composition: true, revertidoAt: true },
          orderBy: [{ startsAt: 'asc' }, { id: 'asc' }],
          take: 100 * n,
        }),
        100 * n,
      ).filter(p => !p.revertidoAt)
    : []
  const nombra = (composition: unknown, contractId: string) =>
    Array.isArray(composition) && composition.some(l => (l as { contractId?: unknown } | null)?.contractId === contractId)

  for (const c of locales) porNegocio.get(c.venueId)?.locales.push(c as Local)
  for (const c of v2)
    porNegocio.get(c.venueId)?.hibridos.push({
      id: c.id,
      planId: c.planId as string,
      ofertaNumero: c.ofertaNumero,
      featureCodes: c.featureCodes,
      seatCap: c.seatCap,
      periodos: periodos
        .filter(p => p.venueId === c.venueId && p.stripeSubscriptionId === c.stripeSubscriptionId && nombra(p.composition, c.id))
        .map(p => ({ startsAt: p.startsAt, endsAt: p.endsAt })),
    })

  if (conClasico) {
    const tiers = new Map<string, string[]>()
    const agrega = (venueId: string, tier: string | null) => tier && tiers.set(venueId, [...(tiers.get(venueId) ?? []), tier])
    for (const c of contratos) if (c.planId === null && c.grants?.length) agrega(c.venueId, c.planTier)
    const filas = tope(
      'VenueFeature',
      await db.venueFeature.findMany({
        where: { venueId: { in: ids }, ...ventanaDeAccesoWhere(ahora), feature: { code: { in: [...PAID_PLAN_TIER_CODES] } } },
        select: { venueId: true, feature: { select: { code: true } } },
        take: 2 * n,
      }),
      2 * n,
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
// Versiones (cache por llamada: un lote no relee la misma versión)
// ---------------------------------------------------------------------------------------------------------------------

interface Versiones {
  vigente?: Promise<PlanOfferDefinitionV2>
  porNumero: Map<number, Promise<PlanOfferDefinitionV2 | null>>
}
const nuevasVersiones = (): Versiones => ({ porNumero: new Map() })

/** La vigente como v2 (sin v2 publicada, la v1: FREE 0 < PRO 1 < PREMIUM 2). Rota: el respaldo; el acceso no se cae por ella. */
function vigenteV2(db: Db, cache: Versiones): Promise<PlanOfferDefinitionV2> {
  cache.vigente ??= ofertaVigente(db).then(
    o => aV2(o.definition),
    () => aV2(ofertaDeRespaldo()), // `ofertaVigente` ya registró el 🚨
  )
  return cache.vigente
}

function versionV2(numero: number, db: Db, cache: Versiones): Promise<PlanOfferDefinitionV2 | null> {
  let p = cache.porNumero.get(numero)
  if (!p) {
    p = ofertaPorNumero(numero, db).then(
      o => aV2(o.definition),
      error => {
        logger.error('🚨 planQueManda: no se pudo leer la versión de un contrato; no cuenta', {
          ofertaNumero: numero,
          error: String(error),
        })
        return null
      },
    )
    cache.porNumero.set(numero, p)
  }
  return p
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
  vigente: PlanOfferDefinitionV2,
  versiones: Map<number, PlanOfferDefinitionV2 | null>,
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
  }
}

/** Lee el lote (consultas fijas), la vigente y las versiones que nombran sus contratos (una por número), y decide en memoria. */
async function resolverLote(venueIds: string[], ahora: Date, db: Db): Promise<Map<string, PlanQueManda>> {
  const cache = nuevasVersiones()
  const leidos = await leerLote(venueIds, ahora, db, true)
  const vigente = await vigenteV2(db, cache)
  const versiones = new Map<number, PlanOfferDefinitionV2 | null>()
  for (const l of leidos.values())
    for (const c of [...l.locales, ...l.hibridos])
      if (c.ofertaNumero !== null && !versiones.has(c.ofertaNumero))
        versiones.set(c.ofertaNumero, await versionV2(c.ofertaNumero, db, cache))
  return new Map([...leidos].map(([id, l]) => [id, decidir(id, l, ahora, vigente, versiones)]))
}

export async function planQueManda(venueId: string, ahora: Date, db: Db = prisma): Promise<PlanQueManda> {
  return (await resolverLote([venueId], ahora, db)).get(venueId) as PlanQueManda
}

export async function finDeCobertura(venueId: string, ahora: Date, db: Db = prisma): Promise<Date | null> {
  return coberturaDe((await leerLote([venueId], ahora, db, false)).get(venueId) as Leido, ahora)
}

export async function sigueEnSuPlan(venueId: string, ahora: Date, db: Db = prisma): Promise<boolean> {
  const fin = await finDeCobertura(venueId, ahora, db)
  return fin !== null && ahora < masGracia(fin)
}

// ---------------------------------------------------------------------------------------------------------------------
// ¿Existe ALGÚN contrato nuevo en la base? (D8, Codex b1b r12–r15: el POS)
// ---------------------------------------------------------------------------------------------------------------------
// Memoria del proceso (una sola instancia): se carga UNA vez al arrancar (`cargarSiHayContratosNuevos`, server.ts) y se pone en «sí» al
// crear uno (`crearContratoLocal`; E2, el escritor de los contratos híbridos v2, debe llamar `marcarQueHayContratosNuevos`). Con «no»
// ya no se vuelve a consultar (Codex b1b r19 #1: ni una consulta de más mientras no exista ninguno). Si la carga del arranque falló, se
// reintenta cada minuto hasta saberlo. Con el interruptor apagado no existe ninguno: el lector caliente del POS (`getVenuePlanInfo`) hace
// las lecturas de develop.
let hayContratosNuevos: boolean | null = null
let revisadoEn = 0
let cargaPedida = false
let cargando: Promise<void> | null = null
const REVISAR_CADA_MS = 60_000

export function marcarQueHayContratosNuevos(): void {
  hayContratosNuevos = true
}

/** Para las pruebas: la memoria como recién arrancado el proceso (como `reiniciarCursorDelVigilante`). */
export function olvidarContratosNuevos(): void {
  hayContratosNuevos = null
  revisadoEn = 0
  cargaPedida = false
}

export function cargarSiHayContratosNuevos(): Promise<void> {
  cargaPedida = true
  cargando ??= (async () => {
    try {
      const [local, hibrido] = await Promise.all([
        prisma.contratoLocal.findFirst({ select: { id: true } }),
        prisma.hybridContract.findFirst({ where: { planId: { not: null } }, select: { id: true } }),
      ])
      if (local || hibrido) hayContratosNuevos = true
      else if (hayContratosNuevos !== true) hayContratosNuevos = false
      revisadoEn = Date.now()
    } catch (error) {
      revisadoEn = Date.now() // se reintenta en un minuto (Codex b1b r16 #2), sin martillar la base
      logger.warn('No se pudo saber si hay contratos nuevos; se leen como si los hubiera', { error })
    } finally {
      cargando = null
    }
  })()
  return cargando
}

/**
 * Sin esperar ni consultar: `false` sólo si se sabe que no hay ninguno. Si todavía no se sabe porque la carga del arranque falló,
 * contesta «no» por ahora y la vuelve a pedir cada minuto (Codex b1b r18 #1: el POS nunca espera esa
 * carga; con contratos y la base recién recuperada, una sola respuesta del plan sale como la de develop). Sin carga pedida (sin servidor,
 * en pruebas), «sí».
 */
export function quizasHayContratosNuevos(): boolean {
  if (hayContratosNuevos === null && cargaPedida && Date.now() - revisadoEn > REVISAR_CADA_MS) void cargarSiHayContratosNuevos()
  if (hayContratosNuevos === null) return !cargaPedida
  return hayContratosNuevos
}

/** El filtro de «este negocio tiene un contrato nuevo que podría mandar», en UN lugar (lo usan este lote y `getVenuePlanInfo`). */
export const dondeHayContratosNuevos = (ahora: Date) => ({
  contratosLocales: { endedAt: null, startsAt: { lte: ahora }, endsAt: { gt: new Date(ahora.getTime() - GRACIA_MS) } },
  hybridContracts: { endedAt: null, planId: { not: null } },
})

/**
 * Por lote (r4 #3, I-2): lo que leen los topes de usuarios. Sólo aparecen los negocios donde manda un contrato local o híbrido v2.
 * Con ninguno, UNA consulta y el mapa vacío (el lector de hoy decide igual que antes). Con alguno, un número fijo de consultas sin
 * importar cuántos negocios traiga el lote: una por tabla (`leerLote`), la vigente y una por cada versión distinta que se nombre.
 */
export async function contratosNuevosQueMandan(venueIds: string[], ahora: Date, db: Db = prisma): Promise<Map<string, PlanQueManda>> {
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
  for (const [id, plan] of await resolverLote(
    conContratos.map(v => v.id),
    ahora,
    db,
  ))
    if (plan.fuente === 'LOCAL' || plan.fuente === 'HIBRIDO') mapa.set(id, plan)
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
/** E10 (B4): el mismo 409, con el texto para el dueño (Checkout, cambio clásico y, C14, reactivar la renovación clásica). */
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
