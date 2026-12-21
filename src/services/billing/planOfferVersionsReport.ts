/**
 * Planes editables B3 (Task 2): la tabla «Versiones» del SUPERADMIN. Por cada versión publicada de la oferta, cuántos se
 * registraron mientras regía (su ventana: `ventanasDeVersiones`) y dónde están HOY, con las reglas del CRM (dirección C).
 *
 * Dónde está hoy cada organización se decide POR SUCURSAL real y después se junta (r3 #3-#5):
 * - paga = una fila clásica del plan con suscripción, en su ventana, sin fin, SIN gracia de cobranza (ni vigente ni vencida) y sin
 *   una pausa vigente de ESA suscripción; o la concesión comercial de ese nivel en esa sucursal (`concesionComercialSql`);
 * - en pausa = la fila clásica en su ventana con esa pausa; cobro rechazado = la sucursal CONSERVA el acceso (la fila en su
 *   ventana) y tiene la gracia puesta. Un pago la limpia (`invoice.payment_succeeded` y `subscription.updated` activa escriben
 *   `gracePeriodEndsAt: null`), así que una gracia vencida de quien sigue con acceso (el recurrente, hasta el 4.º intento) sigue
 *   siendo cobro rechazado y nunca «paga». Quien ya perdió el acceso por no pagar (tras la prueba vencen la gracia y el fin, que
 *   son la misma fecha) sale de ahí, como una prueba que venció (codex-b3-code r3 #1);
 * - en prueba = una fila del plan en su ventana, con fin todavía por llegar y fuera de la gracia;
 * - si no, se quedó en el alta (`altaPendienteSql`) o el resto.
 *
 * Versiones y conteos se leen en UNA transacción `RepeatableRead`: publicar a media lectura no mezcla dos fotos (r3 #6).
 * Dinero: centavos SIN IVA (la forma de la oferta); el MCP los pasa a pesos. Una versión PASADA que no se puede leer sale con
 * `oferta: null` y sus conteos (la historia no tumba la tabla); sólo la vigente ilegible da el 503 de siempre. Cada versión, v1 o v2,
 * se lee por `aV2` (Planes libres, A4): su `oferta` es la de sus planes Gratis, Pro y Premium.
 */
import { Prisma } from '@prisma/client'
import logger from '../../config/logger'
import prisma from '../../utils/prismaClient'
import { utcTs, utcTsOrNull } from '../../utils/sqlDates'
import { altaPendienteSql, concesionComercialSql, ventanaDeAccesoSql } from '../crm/clientFacts'
import { REAL_VENUE_SQL } from '../crm/realVenueSql'
import { estadosDelPlanPorLote, GRACIA_DIAS } from '../planesLibres/planQueManda'
import { ServiceUnavailableError } from '../../errors/AppError'
import { registroContableSql } from '../superadmin/registrosDelAlta'
import { leerDefinicionGuardada, numeroDeLaVigente, ofertaRota } from './planOffer'
import { aV2, planDeLaOferta, planDePagoDe, type EstadoDelPlan, type PlanDePagoDeLaVersion } from './planOfferV2'
import { armarConteos, ventanasDeVersiones, type Conteo, type FilaDeConteo } from './planOfferVersionsReport.core'

export const PAGE_SIZE = 10

export interface PlanVisto {
  displayName: string
  onSale: boolean
  requiresCard: boolean
  trialDays: number
  monthlyNetCents: number
}
/** P4: cada plan de la versión (v1 o v2, por `aV2`), en su orden; Gratis sin precio ni términos. */
export interface PlanDeLaVersionVisto {
  id: string
  displayName: string
  rango: number
  estado: EstadoDelPlan
  usuarios: number | null
  monthlyNetCents: number | null
  requiresCard: boolean | null
  trialDays: number | null
}
export interface VersionConResultados extends Conteo {
  number: number
  vigente: boolean
  desde: string
  hasta: string | null
  recortada: boolean
  /** El nombre de quien la publicó (en la v1, quien sembró la oferta). */
  publicadaPor: string | null
  /** `null` = una versión pasada cuya oferta guardada no se puede leer (sus conteos sí salen). */
  oferta: { FREE: { displayName: string }; PRO: PlanVisto; PREMIUM: PlanVisto; planes: PlanDeLaVersionVisto[] } | null
}
export interface VersionesConResultados {
  versiones: VersionConResultados[]
  total: number
  page: number
  pageSize: number
}

/** Una fila de plan (`vf`) de la sucursal `v` con alguno de esos códigos, que además cumple `condicion`. */
const filaDelPlan = (codigos: Prisma.Sql, condicion: Prisma.Sql) => Prisma.sql`EXISTS (
  SELECT 1 FROM "VenueFeature" vf JOIN "Feature" ft ON ft."id" = vf."featureId"
  WHERE vf."venueId" = v."id" AND ft."code" IN (${codigos}) AND ${condicion}
)`
const codigoDe = (tier: 'PRO' | 'PREMIUM') => (tier === 'PREMIUM' ? Prisma.sql`'PLAN_PREMIUM'` : Prisma.sql`'PLAN_PRO'`)
const LOS_DOS_PLANES = Prisma.sql`'PLAN_PRO', 'PLAN_PREMIUM'`

/** Una sucursal real de `o` cumple `condicion` (sobre `v`). */
const algunaSucursal = (condicion: Prisma.Sql) =>
  Prisma.sql`EXISTS (SELECT 1 FROM "Venue" v WHERE v."organizationId" = o."id" AND ${REAL_VENUE_SQL} AND (${condicion}))`

/**
 * Dónde está HOY `o` (un `ResultadoDeHoy`), sobre el alias `o`. Se exporta también para que la integración vea a cada
 * organización por separado. Siempre uno de los siete: cada pregunta es un `EXISTS` (nunca NULL).
 */
/** Los rangos de la v1 (Gratis 0, Pro 1, Premium 2): los que valen sin una vigente v2 que diga otros. */
const RANGOS_DE_LA_V1: Readonly<Record<string, number>> = { FREE: 0, PRO: 1, PREMIUM: 2 }

/**
 * `rangos`: el rango de cada plan en la vigente (`aV2`). Con varios planes pagados en las sucursales de `o`, cuenta el de rango más
 * alto, sea clásico o v2 (Codex b2-s1 r1 #6); con el mismo rango gana el clásico, y entre dos v2, el pago más reciente.
 * `rechazadosV2`: las sucursales con su plan v2 en cobro rechazado hoy (`estadoDeLasCandidatas`). `ilegibles` (B4): las candidatas cuyo
 * estado no se pudo decidir; una organización con alguna y SIN otra sucursal que pague sale `INDETERMINADA` (cuenta como registro,
 * nunca como «resto» ni como «sin cobro»).
 */
export function resultadoDeHoySql(
  now: Date,
  rangos: Readonly<Record<string, number>> = RANGOS_DE_LA_V1,
  rechazadosV2: readonly string[] = [],
  ilegibles: readonly string[] = [],
): Prisma.Sql {
  // La pausa de retención de ESA sucursal y ESA suscripción, todavía sin reanudar (la escribe `applyRetentionOffer`).
  const pausaVigente = Prisma.sql`EXISTS (
    SELECT 1 FROM "ActivityLog" al
    WHERE al."venueId" = v."id" AND al."action" = 'PLAN_RETENTION_PAUSE'
      AND al."data"->>'subscriptionId' = vf."stripeSubscriptionId"
      AND ((al."data"->>'resumesAt')::timestamptz AT TIME ZONE 'UTC') > ${utcTs(now)}
  )`
  const fueraDeLaGracia = Prisma.sql`(vf."gracePeriodEndsAt" IS NULL OR vf."gracePeriodEndsAt" < ${utcTs(now)})`
  // Un pago limpia la gracia; una puesta (vigente o vencida) es un cobro rechazado que no se ha pagado.
  const sinGracia = Prisma.sql`vf."gracePeriodEndsAt" IS NULL`
  const conSuscripcion = Prisma.sql`vf."stripeSubscriptionId" IS NOT NULL AND ${ventanaDeAccesoSql('vf', now)}`
  // B4 (Codex código r1 #6): un pago de una sucursal ILEGIBLE no cuenta: de ella no sabemos si el plan sigue vigente. Si otra sucursal
  // determinada paga, esa gana; si no, la organización sale INDETERMINADA.
  const determinada = ilegibles.length ? Prisma.sql`v."id" <> ALL(${[...ilegibles]}::text[])` : Prisma.sql`TRUE`
  const paga = (tier: 'PRO' | 'PREMIUM') =>
    algunaSucursal(Prisma.sql`${determinada} AND (${filaDelPlan(
      codigoDe(tier),
      Prisma.sql`${conSuscripcion} AND vf."endDate" IS NULL AND ${sinGracia} AND NOT ${pausaVigente}`,
    )}
      OR ${concesionComercialSql('v', now, tier)})`)
  const pausada = algunaSucursal(filaDelPlan(LOS_DOS_PLANES, Prisma.sql`${conSuscripcion} AND ${pausaVigente}`))
  // Conserva el acceso (su ventana) con la gracia puesta, vigente o vencida. Sin acceso (apagada, suspendida, o tras la prueba con la
  // gracia y el fin vencidos) ya no es «cobro rechazado».
  const enGracia = algunaSucursal(filaDelPlan(LOS_DOS_PLANES, Prisma.sql`${conSuscripcion} AND NOT ${sinGracia}`))
  const prueba = algunaSucursal(
    Prisma.sql`${filaDelPlan(
      LOS_DOS_PLANES,
      Prisma.sql`${ventanaDeAccesoSql('vf', now)} AND vf."endDate" >= ${utcTs(now)} AND ${fueraDeLaGracia}`,
    )} OR ${pruebaV2Sql(now)}`,
  )
  const rango = (id: string) => rangos[id] ?? -1
  const tablaDeRangos = Prisma.join(Object.entries(rangos).map(([id, r]) => Prisma.sql`(${id}, ${r}::int)`))
  const elPlanQuePagaMasAlto = Prisma.sql`SELECT y."etiqueta" FROM (
      SELECT 'PAGA_PREMIUM'::text AS "etiqueta", ${rango('PREMIUM')}::int AS "rango", 0 AS "orden", NULL::timestamp AS "desde"
        WHERE ${paga('PREMIUM')}
      UNION ALL SELECT 'PAGA_PRO', ${rango('PRO')}::int, 0, NULL WHERE ${paga('PRO')}
      UNION ALL SELECT 'PAGA_PLAN:' || x."planId", COALESCE(rk."rango", -1), 1, x."startsAt"
        FROM "Venue" v CROSS JOIN LATERAL (${prepagoV2(now)} UNION ALL ${tarjetaV2(now)}) x
        LEFT JOIN (VALUES ${tablaDeRangos}) rk("id", "rango") ON rk."id" = x."planId"
        WHERE v."organizationId" = o."id" AND ${REAL_VENUE_SQL} AND ${determinada}
    ) y ORDER BY y."rango" DESC, y."orden", y."desde" DESC NULLS LAST, y."etiqueta" LIMIT 1`
  return Prisma.sql`COALESCE((${elPlanQuePagaMasAlto}), CASE
    WHEN ${algunaSucursal(cobroRechazadoV2Sql(ilegibles))} THEN 'INDETERMINADA'
    WHEN ${pausada} THEN 'PAUSA'
    WHEN ${enGracia} OR ${algunaSucursal(cobroRechazadoV2Sql(rechazadosV2))} THEN 'COBRO_RECHAZADO'
    WHEN ${prueba} THEN 'PRUEBA'
    WHEN ${altaPendienteSql()} THEN 'ALTA'
    ELSE 'RESTO' END)`
}

/**
 * P4 (planes libres): la sucursal `v` tiene pagado HOY un plan v2: un prepago vigente (transferencia confirmada) o un contrato con
 * tarjeta abierto con un periodo pagado (sin revertir, que nombra a su contrato) que cubre hoy. Una cortesía o una prórroga no son pago.
 */
const prepagoV2 = (now: Date) => Prisma.sql`SELECT l."planId", l."startsAt" FROM "ContratoLocal" l
  WHERE l."venueId" = v."id" AND l."tipo" = 'PREPAGO' AND l."endedAt" IS NULL
    AND l."startsAt" <= ${utcTs(now)} AND l."endsAt" > ${utcTs(now)}`
const tarjetaV2 = (now: Date) => Prisma.sql`SELECT c."planId", p."startsAt" FROM "HybridContract" c
  JOIN "HybridPaymentPeriod" p ON p."venueId" = c."venueId" AND p."stripeSubscriptionId" = c."stripeSubscriptionId"
  WHERE c."venueId" = v."id" AND c."planId" IS NOT NULL AND c."endedAt" IS NULL AND p."revertidoAt" IS NULL
    AND p."startsAt" <= ${utcTs(now)} AND p."endsAt" > ${utcTs(now)}
    AND p."composition" @> jsonb_build_array(jsonb_build_object('contractId', c."id"))`
/** Codex b2-s1 r1 #7 y r2 #5: la sucursal `v` es una de las que tienen su plan v2 en cobro rechazado hoy. */
const cobroRechazadoV2Sql = (ids: readonly string[]) => (ids.length ? Prisma.sql`v."id" = ANY(${[...ids]}::text[])` : Prisma.sql`FALSE`)

const DIA_MS = 86_400_000
/** Las candidatas se leen por cursor, de esta tanda; ninguna se queda fuera. */
const TANDA_DE_CANDIDATAS = 500
/** Cuántas candidatas decide el lector común en cada llamada al lote (sus lecturas son fijas, no una por sucursal). */
const TANDA_DEL_LOTE = 200

/**
 * Codex b2-s1 r1 #7 y r2 #5 (B4: en lote y dentro de la transacción del informe): las sucursales con su plan v2 en cobro rechazado HOY
 * (`rechazadas`: lo que se le cobra en FALLO o REVISAR, sin pagar y en sus 3 días, como «Suscripciones» y «Tu plan») y las que no se
 * pudieron decidir con certeza (`ilegibles`). Lo decide el estado común (`estadosDelPlanPorLote`), no el aviso solo: un rechazo que ya
 * se resolvió (guardó otra tarjeta, quitó la suya) no cuenta. Sólo se pregunta por las candidatas: con la marca `conContratosNuevos`
 * y un aviso COBRO_FALLIDO de los últimos días o un apunte en FALLO o REVISAR. Si pagó después, ya «paga» (va antes). Una lectura que
 * falla deja a toda la tanda ilegible: nunca «sin cobro rechazado».
 */
export async function estadoDeLasCandidatas(
  now: Date,
  db: Prisma.TransactionClient | typeof prisma = prisma,
  /** Codex código r1 #7: sólo las organizaciones registradas en estas ventanas (las de la página pedida); sin ellas, todas. */
  ventanas?: ReadonlyArray<{ desde: Date; hasta: Date | null }>,
): Promise<{ rechazadas: string[]; ilegibles: string[] }> {
  // Codex b2-s1 r3 #5: el aviso se guarda con el DÍA LOCAL de su fin (medianoche UTC) y la gracia se mide en hora local. Desde el inicio
  // del día UTC de hoy, menos la gracia y dos días, cubre ese día en cualquier zona. Es un superconjunto: el estado común decide.
  // r3 #6: el apunte también por fecha (sólo cuenta si falló después del fin de una cobertura que sigue en su gracia, `esDeEsteCiclo`),
  // así uno viejo que se quedó en FALLO no ocupa lugar.
  const hoy = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())
  const desde = new Date(hoy - (GRACIA_DIAS + 2) * DIA_MS)
  const ids: string[] = []
  for (let cursor: string | null = null; ; ) {
    const tanda: { id: string }[] = await db.venue.findMany({
      where: {
        conContratosNuevos: true,
        ...(cursor ? { id: { gt: cursor } } : {}),
        ...(ventanas
          ? { organization: { OR: ventanas.map(w => ({ createdAt: { gte: w.desde, ...(w.hasta ? { lt: w.hasta } : {}) } })) } }
          : {}),
        OR: [
          { avisosDelPlan: { some: { tipo: 'COBRO_FALLIDO', paraFecha: { gte: desde } } } },
          { cobrosAlVencer: { some: { estado: { in: ['FALLO', 'REVISAR'] }, updatedAt: { gte: desde } } } },
        ],
      },
      select: { id: true },
      orderBy: { id: 'asc' },
      take: TANDA_DE_CANDIDATAS,
    })
    ids.push(...tanda.map(c => c.id))
    if (tanda.length < TANDA_DE_CANDIDATAS) break
    cursor = tanda[tanda.length - 1].id
  }
  const rechazadas: string[] = []
  const ilegibles: string[] = []
  for (let i = 0; i < ids.length; i += TANDA_DEL_LOTE) {
    const tanda = ids.slice(i, i + TANDA_DEL_LOTE)
    try {
      const lote = await estadosDelPlanPorLote(tanda, now, db)
      for (const id of tanda) {
        const estado = lote.estados.get(id)
        if (lote.ilegibles.has(id) || !estado) ilegibles.push(id)
        else if (estado.obligacion?.estado === 'FALLO' || estado.obligacion?.estado === 'REVISAR') rechazadas.push(id)
      }
    } catch (err) {
      logger.warn('[planOffer/versiones] no se pudo leer el estado del plan de una tanda; sus organizaciones salen INDETERMINADAS', {
        sucursales: tanda.length,
        error: err instanceof Error ? err.message : String(err),
      })
      ilegibles.push(...tanda)
    }
  }
  return { rechazadas, ilegibles }
}
/** P4: una prueba v2 vigente de la sucursal `v` (`start-local-trial`). */
const pruebaV2Sql = (now: Date) => Prisma.sql`EXISTS (
  SELECT 1 FROM "ContratoLocal" l WHERE l."venueId" = v."id" AND l."tipo" = 'PRUEBA' AND l."endedAt" IS NULL
    AND l."startsAt" <= ${utcTs(now)} AND l."endsAt" > ${utcTs(now)}
)`

/** Las versiones que ya rigieron o rigen (con número y fecha de publicación). También las lee el aviso de las altas a medias. */
export const PUBLICADAS = {
  status: { in: ['PUBLISHED', 'SUPERSEDED'] as Array<'PUBLISHED' | 'SUPERSEDED'> },
  number: { not: null },
  publishedAt: { not: null },
} satisfies Prisma.PlanOfferVersionWhereInput

/** `onSale`: sólo un plan EN_VENTA (uno oculto no está a la venta para todos; una v1 lo lee igual que antes por `aV2`). */
const planVisto = (p: PlanDePagoDeLaVersion): PlanVisto => ({
  displayName: p.displayName,
  onSale: p.estado === 'EN_VENTA',
  requiresCard: p.requiresCard,
  trialDays: p.trialDays,
  monthlyNetCents: p.monthly.netCents,
})

/**
 * Una página (10 versiones, la más nueva primero) con su total y los conteos de cada una. B4 H5: la foto tiene presupuesto de
 * duración; si no cabe, 503 «reintentar», nunca un conteo parcial.
 */
export async function versionesConResultados(opts: { page: number; now?: Date }): Promise<VersionesConResultados> {
  try {
    return await versionesEnUnaFoto(opts)
  } catch (error) {
    const code = (error as { code?: string } | null)?.code
    if (code === 'P2028' || code === 'P2024')
      throw new ServiceUnavailableError('«Versiones» tardó demasiado en contar. Intenta de nuevo.', 'VERSIONES_TARDARON')
    throw error
  }
}

async function versionesEnUnaFoto(opts: { page: number; now?: Date }): Promise<VersionesConResultados> {
  const { page } = opts
  const now = opts.now ?? new Date()
  return prisma.$transaction(
    async tx => {
      // B4 (T3): TODO en la misma foto (RepeatableRead): el registro contable, las candidatas con su estado común y los conteos.
      const esRegistro = await registroContableSql({}, tx)
      const total = await tx.planOfferVersion.count({ where: PUBLICADAS })
      const filas = await tx.planOfferVersion.findMany({
        where: PUBLICADAS,
        orderBy: [{ number: 'desc' }, { id: 'desc' }],
        skip: (page - 1) * PAGE_SIZE,
        take: PAGE_SIZE,
        select: { id: true, number: true, publishedAt: true, publishedById: true, definition: true },
      })
      if (!filas.length) return { versiones: [], total, page, pageSize: PAGE_SIZE }

      // `PUBLICADAS` garantiza número y fecha.
      const delaPagina = filas.map(f => ({ ...f, number: f.number!, publishedAt: f.publishedAt! }))
      const siguiente = await tx.planOfferVersion.findFirst({
        where: { ...PUBLICADAS, number: { not: null, gt: delaPagina[0].number } },
        orderBy: { number: 'asc' },
        select: { number: true, publishedAt: true },
      })
      const vigente = await numeroDeLaVigente(tx)
      const ventanas = ventanasDeVersiones(
        [...delaPagina].reverse(),
        siguiente ? { number: siguiente.number!, publishedAt: siguiente.publishedAt! } : null,
        now,
      )
      // Sólo las candidatas de las organizaciones de ESTA página (Codex código r1 #7), dentro de la misma foto.
      const { rechazadas: rechazadosV2, ilegibles } = await estadoDeLasCandidatas(now, tx, ventanas)

      // El rango de cada plan sale de la vigente (#6), de esta página o leída aparte. Si no se puede leer, los de la v1: una página vieja
      // no se tumba por eso (la página de la vigente da su 503 abajo, como siempre).
      const guardada =
        vigente === null
          ? null
          : (delaPagina.find(f => f.number === vigente)?.definition ??
            (await tx.planOfferVersion.findFirst({ where: { ...PUBLICADAS, number: { equals: vigente } }, select: { definition: true } }))
              ?.definition)
      const leidaVigente = guardada == null ? null : leerDefinicionGuardada(guardada)
      const rangos = leidaVigente?.ok ? Object.fromEntries(aV2(leidaVigente.definicion).planes.map(p => [p.id, p.rango])) : undefined
      // ponytail: un agregado por página de 10 versiones; si un día pesa, precalcular por organización.
      const valores = Prisma.join(ventanas.map(w => Prisma.sql`(${w.number}::int, ${utcTs(w.desde)}, ${utcTsOrNull(w.hasta)})`))
      const conteo = await tx.$queryRaw<FilaDeConteo[]>(Prisma.sql`
        SELECT w."number", r."resultado", COUNT(*)::int AS "n"
        FROM (VALUES ${valores}) AS w("number", "desde", "hasta")
        JOIN "Organization" o ON o."createdAt" >= w."desde" AND (w."hasta" IS NULL OR o."createdAt" < w."hasta")
        CROSS JOIN LATERAL (SELECT ${resultadoDeHoySql(now, rangos, rechazadosV2, ilegibles)} AS "resultado") r
        WHERE ${esRegistro}
        GROUP BY w."number", r."resultado"`)
      const conteos = armarConteos(
        ventanas.map(w => w.number),
        conteo,
      )

      const autores = [...new Set(delaPagina.map(f => f.publishedById).filter((id): id is string => !!id))]
      const personas = autores.length
        ? await tx.staff.findMany({
            where: { id: { in: autores } },
            select: { id: true, firstName: true, lastName: true },
            take: autores.length,
          })
        : []
      const nombre = new Map(personas.map(p => [p.id, `${p.firstName} ${p.lastName}`.trim()]))
      const ventana = new Map(ventanas.map(w => [w.number, w]))

      const versiones = delaPagina.map((f): VersionConResultados => {
        const leida = leerDefinicionGuardada(f.definition)
        // La vigente ilegible no se vende: el 503 de siempre. Una pasada sólo pierde su oferta en la tabla.
        if (!leida.ok && f.number === vigente) throw ofertaRota(f.id, leida.motivo)
        if (!leida.ok) {
          logger.error('🚨 planOffer: una versión pasada de la oferta guardada no es válida — sale sin su oferta en «Versiones»', {
            versionId: f.id,
            number: f.number,
            motivo: leida.motivo,
          })
        }
        const w = ventana.get(f.number)!
        return {
          number: f.number,
          vigente: f.number === vigente,
          desde: w.desde.toISOString(),
          hasta: w.hasta ? w.hasta.toISOString() : null,
          recortada: w.recortada,
          publicadaPor: f.publishedById ? (nombre.get(f.publishedById) ?? null) : null,
          oferta: leida.ok
            ? {
                FREE: { displayName: planDeLaOferta(leida.definicion, 'FREE').displayName },
                PRO: planVisto(planDePagoDe(leida.definicion, 'PRO')),
                PREMIUM: planVisto(planDePagoDe(leida.definicion, 'PREMIUM')),
                planes: aV2(leida.definicion).planes.map(p => ({
                  id: p.id,
                  displayName: p.displayName,
                  rango: p.rango,
                  estado: p.estado,
                  usuarios: p.usuarios,
                  monthlyNetCents: p.monthly?.netCents ?? null,
                  requiresCard: p.requiresCard ?? null,
                  trialDays: p.trialDays ?? null,
                })),
              }
            : null,
          ...conteos.get(f.number)!,
        }
      })
      return { versiones, total, page, pageSize: PAGE_SIZE }
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: 20_000, maxWait: 5_000 },
  )
}
