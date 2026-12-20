/**
 * Planes libres C3: la cotización congelada del pago de un plan por SPEI. `cotizar` decide el importe UNA vez (al instruir, C4, o al
 * elegir qué aplicar a un aviso sin instrucción, C5) y se guarda en el `IntentoDePago`; confirmar no lo vuelve a calcular.
 *
 * - NUEVO: la oferta vigente (un OCULTO sólo con su liga, un RETIRADO nunca).
 * - RENOVAR: sólo la titular, con los precios de la versión de SU contrato aunque el plan ya esté retirado.
 * - CAMBIO: los días que le quedan al contrato local que manda, al precio del destino de hoy, menos lo que no usó de lo pagado.
 *
 * Sólo lee: no escribe ni toma candados.
 */
import { Prisma, type PrismaClient } from '@prisma/client'
import { utcTs } from '@/utils/sqlDates'
import { BadRequestError, ConflictError } from '@/errors/AppError'
import { ofertaPorNumero, ofertaVigente, type OfertaVigente } from '@/services/billing/planOffer'
import { planDePagoDe, planDisponibleParaVender, type PlanDePagoDeLaVersion } from '@/services/billing/planOfferV2'
import { unusedPaidCredit } from '@/services/launchCampaigns/hybridQuote'
import { sumarMesesUtc } from '@/services/giftCards/giftCardLedger'
import { fechaCorta } from '@/services/depositos/depositos.service'
import {
  estadoDelPlan,
  GRACIA_DIAS,
  MENSAJE_PLAN_LOCAL_PARA_EL_DUENO,
  planQueManda,
  type EstadoDelPlan,
  type PlanQueManda,
} from '@/services/planesLibres/planQueManda'

type Db = Prisma.TransactionClient | PrismaClient

export type Opcion = 'MES' | 'TRES_MESES' | 'ANIO'
export const MESES_DE: Record<Opcion, number> = { MES: 1, TRES_MESES: 3, ANIO: 12 }
export const DIAS_DE_REFERENCIA: Record<Opcion, number> = { MES: 30, TRES_MESES: 90, ANIO: 365 }

export interface Cotizacion {
  motivo: 'NUEVO' | 'RENOVAR' | 'CAMBIO'
  planId: string
  planName: string
  ofertaNumero: number
  fuente: 'OFERTA_VIGENTE' | 'DERECHO_DE_TITULAR'
  featureCodes: string[]
  seatCap: number | null
  opcion: Opcion | null // NUEVO y RENOVAR
  cambio: {
    origenContratoId: string
    origenRevision: number
    dias: number
    referencia: Opcion
    destinoCents: number
    origenPagadoCents: number
    diasDelOrigen: number
    creditoCents: number
  } | null
  importeCents: number
  cotizadaEn: string
}

const DIA = 86_400_000
const GRACIA_MS = GRACIA_DIAS * DIA
const esOpcion = (o: unknown): o is Opcion => o === 'MES' || o === 'TRES_MESES' || o === 'ANIO'
/** El precio de lista de `plan` por `opcion` (lo usa C5 para enseñar el de hoy de un plan fuera de venta). */
export const precio = (plan: PlanDePagoDeLaVersion, opcion: Opcion) =>
  opcion === 'ANIO' ? plan.annual.grossCents : MESES_DE[opcion] * plan.monthly.grossCents

/** Un plan de pago de esa versión: Gratis no se paga. */
function planDePago(oferta: OfertaVigente, planId: string): PlanDePagoDeLaVersion {
  if (planId === 'FREE') throw new BadRequestError('El plan Gratis no se paga. Elige otro plan.', 'PLAN_GRATIS')
  return planDePagoDe(oferta.definition, planId)
}
/** NUEVO y CAMBIO: el mismo 409 si el plan no existe, es OCULTO sin su liga o está RETIRADO. */
function vendible(vigente: OfertaVigente, planId: string, ligaToken?: string): PlanDePagoDeLaVersion {
  const r = planDisponibleParaVender(vigente, planId, ligaToken)
  if (!r.ok) throw new ConflictError(r.mensaje, r.codigo)
  return planDePago(vigente, planId)
}

export async function cotizar(
  db: Db,
  venueId: string,
  p: { motivo: 'NUEVO' | 'RENOVAR' | 'CAMBIO'; planId: string; opcion?: Opcion; ligaToken?: string },
  ahora: Date,
): Promise<Cotizacion> {
  const base = (oferta: OfertaVigente, plan: PlanDePagoDeLaVersion, fuente: Cotizacion['fuente']) => ({
    motivo: p.motivo,
    planId: plan.id,
    planName: plan.displayName,
    ofertaNumero: oferta.number,
    fuente,
    featureCodes: [...plan.features],
    seatCap: plan.usuarios,
    cotizadaEn: ahora.toISOString(),
  })

  if (p.motivo !== 'CAMBIO') {
    if (!esOpcion(p.opcion)) throw new BadRequestError('Elige 1 mes, 3 meses o 12 meses.', 'OPCION_INVALIDA')
    const opcion = p.opcion
    if (p.motivo === 'NUEVO') {
      const vigente = await ofertaVigente(db)
      const plan = vendible(vigente, p.planId, p.ligaToken)
      return { ...base(vigente, plan, 'OFERTA_VIGENTE'), opcion, cambio: null, importeCents: precio(plan, opcion) }
    }
    const numero = await ofertaDeLaTitular(db, venueId, p.planId, ahora)
    if (numero === null) throw new ConflictError('Ya no tienes este plan: elige uno de la oferta de hoy', 'SIN_DERECHO_DE_TITULAR')
    const suya = await ofertaPorNumero(numero, db)
    const plan = planDePago(suya, p.planId)
    return { ...base(suya, plan, 'DERECHO_DE_TITULAR'), opcion, cambio: null, importeCents: precio(plan, opcion) }
  }

  // CAMBIO
  const vigente = await ofertaVigente(db)
  const destino = vendible(vigente, p.planId, p.ligaToken)
  const manda = await planQueManda(venueId, ahora, db)
  if (manda.planId === p.planId) throw new ConflictError('Ya tienes este plan', 'CAMBIO_AL_MISMO_PLAN')
  const tipo = manda.tipo
  if (manda.fuente !== 'LOCAL' || !manda.contratoId || (tipo !== 'PRUEBA' && tipo !== 'PREPAGO' && tipo !== 'CORTESIA'))
    throw new ConflictError('No tienes un plan que cambiar: elige uno de la oferta de hoy', 'CAMBIO_SIN_ORIGEN')
  const origen = await db.contratoLocal.findUnique({
    where: { id: manda.contratoId },
    select: { id: true, tipo: true, startsAt: true, endsAt: true, revision: true },
  })
  if (!origen) throw new ConflictError('No tienes un plan que cambiar: elige uno de la oferta de hoy', 'CAMBIO_SIN_ORIGEN')

  const otro = await otroPrepagoVivo(db, venueId, origen.id, ahora)
  if (otro) {
    const venue = await db.venue.findUnique({ where: { id: venueId }, select: { timezone: true } })
    throw errorDePagoFuturo(otro, venue?.timezone)
  }

  const quedanMs = origen.endsAt.getTime() - ahora.getTime()
  if (quedanMs <= 0) throw new ConflictError('A tu plan ya no le quedan días: elige uno de la oferta de hoy', 'CAMBIO_SIN_DIAS')
  const dias = Math.max(1, Math.ceil(quedanMs / DIA))
  const diasDelOrigen = Math.ceil((origen.endsAt.getTime() - origen.startsAt.getTime()) / DIA)

  let referencia: Opcion = 'MES'
  let origenPagadoCents = 0
  if (origen.tipo === 'PREPAGO') {
    const intento = await db.intentoDePago.findUnique({ where: { contratoId: origen.id }, select: { id: true, cotizacion: true } })
    const suya = (intento?.cotizacion ?? null) as {
      opcion?: unknown
      cambio?: { referencia?: unknown; creditoCents?: unknown } | null
    } | null
    const ref = suya?.cambio?.referencia ?? suya?.opcion
    if (esOpcion(ref)) referencia = ref
    const deposito = intento
      ? await db.depositoRecibido.findUnique({ where: { intentoId: intento.id }, select: { aplicadoCents: true } })
      : null
    // Sin lo que pagó no hay crédito que calcular: un 0 en silencio le cobraría de más (revisión de C3). Hoy sólo C6 crea PREPAGO.
    if (!deposito)
      throw new ConflictError('No encontramos el pago de tu plan actual. Escríbenos para cambiarlo.', 'CAMBIO_SIN_PAGO_DEL_ORIGEN')
    const traia = suya?.cambio?.creditoCents
    origenPagadoCents = deposito.aplicadoCents + (Number.isSafeInteger(traia) ? (traia as number) : 0)
  }

  const destinoCents = Math.floor((precio(destino, referencia) * dias) / DIAS_DE_REFERENCIA[referencia])
  const creditoCents = origenPagadoCents
    ? Number(
        new Prisma.Decimal(
          unusedPaidCredit({
            paid: new Prisma.Decimal(origenPagadoCents).div(100).toFixed(2),
            refunded: '0',
            alreadyCredited: '0',
            start: origen.startsAt.getTime(),
            end: origen.endsAt.getTime(),
            effectiveAt: origen.endsAt.getTime() - dias * DIA,
          }),
        )
          .mul(100)
          .toFixed(0),
      )
    : 0
  const importeCents = destinoCents - creditoCents
  if (importeCents <= 0) throw new ConflictError(MENSAJE_PLAN_LOCAL_PARA_EL_DUENO, 'CAMBIO_SIN_COBRO')

  return {
    ...base(vigente, destino, 'OFERTA_VIGENTE'),
    opcion: null,
    cambio: {
      origenContratoId: origen.id,
      origenRevision: origen.revision,
      dias,
      referencia,
      destinoCents,
      origenPagadoCents,
      diasDelOrigen,
      creditoCents,
    },
    importeCents,
  }
}

/**
 * La versión del contrato de un plan que cubre al negocio (R19): la de su contrato local o híbrido; null sin contrato o sin versión. La
 * leen la tarjeta (`prepararTarjeta`) y la titular (`ofertaDeLaTitular`): las dos cotizan el mismo plan con la misma versión.
 */
export async function ofertaDelContrato(db: Db, venueId: string, cubre: PlanQueManda): Promise<number | null> {
  if (!cubre.contratoId) return null
  const c =
    cubre.fuente === 'LOCAL'
      ? await db.contratoLocal.findFirst({ where: { id: cubre.contratoId, venueId }, select: { ofertaNumero: true } })
      : cubre.fuente === 'HIBRIDO'
        ? await db.hybridContract.findFirst({ where: { id: cubre.contratoId, venueId }, select: { ofertaNumero: true } })
        : null
  return c?.ofertaNumero ?? null
}

/**
 * RENOVAR (y la compra con tarjeta de E2): la versión que la compra le vende de `planId` si es la titular: la de su contrato si ese plan
 * manda (también en su gracia) o, como la tarjeta, si es el que termina su cobertura (`alFin`: un prepago con una cortesía de otro plan
 * encima, ola r9 D); si no, la de lo que autorizó pagar de ese plan (su suscripción o su tarjeta guardada, ola E r4: una cortesía de otro
 * plan encima no se la quita); si no manda ningún contrato, la de una híbrida recién cerrada. Si no, null. Con `estado`, sin leer otra
 * vez (el tope de usuarios lo lee una vez para todos los planes).
 */
export async function ofertaDeLaTitular(
  db: Db,
  venueId: string,
  planId: string,
  ahora: Date,
  estado?: Pick<EstadoDelPlan, 'manda' | 'alFin' | 'obligacion'>,
): Promise<number | null> {
  const { manda, alFin, obligacion } = estado ?? (await estadoDelPlan(venueId, ahora, db))
  const conContrato = (manda.fuente === 'LOCAL' || manda.fuente === 'HIBRIDO') && !!manda.contratoId
  if (conContrato && manda.planId === planId) return ofertaDelContrato(db, venueId, manda)
  const alTerminar = alFin?.planId === planId ? await ofertaDelContrato(db, venueId, alFin) : null
  if (alTerminar !== null) return alTerminar
  if (obligacion?.planId === planId && obligacion.ofertaNumero !== null) return obligacion.ofertaNumero
  if (conContrato) return null
  return (await titularHibridaEnGracia(db, venueId, planId, ahora))?.ofertaNumero ?? null
}

/**
 * B2-S2 (Codex d3 plan r2 H9, r3 H9): el motivo de «Pagar por transferencia», con UNA regla del SERVIDOR (la pantalla ya no lo elige):
 * - RENOVAR si es titular de ese plan (`ofertaDeLaTitular`): conserva el precio de su versión aunque la vigente cambió (R19, R26);
 * - CAMBIO si manda un PREPAGO local de OTRO plan (spec §3.3: «Cambiar a Pro» con prepago);
 * - NUEVO en lo demás (Gratis, prueba o cortesía de otro plan: empieza con la confirmación, como la tarjeta desde la prueba).
 */
export async function motivoDeLaTransferencia(db: Db, venueId: string, planId: string, ahora: Date): Promise<Cotizacion['motivo']> {
  if ((await ofertaDeLaTitular(db, venueId, planId, ahora)) !== null) return 'RENOVAR'
  const manda = await planQueManda(venueId, ahora, db)
  // Codex b2-s2 r1 #3: CAMBIO sólo con días que cambiar (spec §3.3); en sus 3 días ya no quedan y es una compra NUEVA.
  const conDias = !!manda.finDelContrato && manda.finDelContrato > ahora
  return manda.fuente === 'LOCAL' && manda.tipo === 'PREPAGO' && !!manda.contratoId && manda.planId !== planId && conDias
    ? 'CAMBIO'
    : 'NUEVO'
}

/** NUEVO/RENOVAR: los meses de su opción en el calendario UTC (31-ene + 1 mes = 28-feb); CAMBIO: sus días. */
export function coberturaDe(c: Cotizacion, inicio: Date): { startsAt: Date; endsAt: Date } {
  if (c.cambio) return { startsAt: inicio, endsAt: new Date(inicio.getTime() + c.cambio.dias * DIA) }
  if (!c.opcion) throw new Error('cotizacion: una cotización sin opción ni cambio')
  return { startsAt: inicio, endsAt: sumarMesesUtc(inicio, MESES_DE[c.opcion]) }
}

/**
 * «Pagado hasta» (R34): el fin más lejano de los contratos locales vivos que dan días (PRUEBA, PREPAGO, CORTESIA) y de los periodos
 * pagados de un contrato híbrido abierto con plan (mismo negocio y suscripción, sin revertir y con el contrato en su composición: una
 * función suelta de la misma suscripción no cuenta). Todo prepago nuevo empieza en `max(ahora, finPagado)`. Un número, sin tope.
 */
export async function finPagado(db: Db, venueId: string): Promise<Date | null> {
  const [fila] = await db.$queryRaw<{ fin: Date | null }[]>`
    SELECT GREATEST(
      (SELECT MAX(l."endsAt") FROM "ContratoLocal" l
        WHERE l."venueId" = ${venueId} AND l."endedAt" IS NULL AND l."tipo" IN ('PRUEBA', 'PREPAGO', 'CORTESIA')),
      (SELECT MAX(p."endsAt") FROM "HybridPaymentPeriod" p
        JOIN "HybridContract" c ON c."venueId" = p."venueId" AND c."stripeSubscriptionId" = p."stripeSubscriptionId"
        WHERE p."venueId" = ${venueId} AND p."revertidoAt" IS NULL AND c."endedAt" IS NULL AND c."planId" IS NOT NULL
          AND p."composition" @> jsonb_build_array(jsonb_build_object('contractId', c."id")))
    ) AS fin`
  return fila?.fin ?? null
}

/** CAMBIO con otro prepago vivo (r9 #4): el mismo 409 al cotizar (C3) y al confirmar (C6). */
export function errorDePagoFuturo(otro: { startsAt: Date; endsAt: Date }, tz: string | null | undefined): ConflictError {
  return new ConflictError(
    `Ya tienes pagado otro periodo, del ${fechaCorta(otro.startsAt, tz)} al ${fechaCorta(otro.endsAt, tz)}: podrás cambiar de plan cuando sea tu plan activo`,
    'CAMBIO_CON_PAGO_FUTURO',
    { startsAt: otro.startsAt.toISOString(), endsAt: otro.endsAt.toISOString() },
  )
}

/** CAMBIO: otro PREPAGO vivo del negocio que no es el origen, empezado o no (r8 #7, r9 #4): cambiar cobraría días que ya pagó. */
export async function otroPrepagoVivo(
  db: Db,
  venueId: string,
  origenContratoId: string,
  ahora: Date,
): Promise<{ contratoId: string; startsAt: Date; endsAt: Date } | null> {
  const otro = await db.contratoLocal.findFirst({
    where: { venueId, tipo: 'PREPAGO', endedAt: null, endsAt: { gt: ahora }, id: { not: origenContratoId } },
    orderBy: [{ startsAt: 'asc' }, { id: 'asc' }],
    select: { id: true, startsAt: true, endsAt: true },
  })
  return otro ? { contratoId: otro.id, startsAt: otro.startsAt, endsAt: otro.endsAt } : null
}

/**
 * B2 P1 (Codex r2): los planes de los que este negocio puede ser titular híbrida en gracia (`titularHibridaEnGracia`): los de sus
 * contratos con tarjeta ya cerrados cuyo periodo pagado (sin revertir y que nombra al contrato) terminó hace menos de `GRACIA_DIAS`.
 * Los filtra Postgres; la ventana de la gracia los deja en un puñado y no hace falta tope.
 */
export async function planesConGraciaHibrida(db: Db, venueId: string, ahora: Date): Promise<string[]> {
  const filas = await db.$queryRaw<{ planId: string }[]>`
    SELECT DISTINCT c."planId" FROM "HybridContract" c
    JOIN "HybridPaymentPeriod" p ON p."venueId" = c."venueId" AND p."stripeSubscriptionId" = c."stripeSubscriptionId"
    WHERE c."venueId" = ${venueId} AND c."planId" IS NOT NULL AND c."endedAt" IS NOT NULL AND c."ofertaNumero" IS NOT NULL
      AND p."revertidoAt" IS NULL AND p."endsAt" > ${utcTs(new Date(ahora.getTime() - GRACIA_MS))}
      AND p."composition" @> jsonb_build_array(jsonb_build_object('contractId', c."id"))`
  return filas.map(f => f.planId)
}

/**
 * RENOVAR (r9 #7): la titular híbrida que `planQueManda` ya no ve porque su contrato v2 ya se cerró (desde la ola r3 #5 lo cierra sólo
 * el barrido, al cortar). Lo es mientras el último periodo que pagó ESE contrato terminó hace menos de `GRACIA_DIAS`; los periodos se filtran
 * antes de tomar el último, como B (r10 #5): una función suelta que se sigue renovando no alarga la gracia del plan.
 */
export async function titularHibridaEnGracia(
  db: Db,
  venueId: string,
  planId: string,
  ahora: Date,
): Promise<{ contratoId: string; ofertaNumero: number } | null> {
  const contratos = await db.hybridContract.findMany({
    where: { venueId, planId, endedAt: { not: null }, ofertaNumero: { not: null } },
    select: { id: true, stripeSubscriptionId: true, ofertaNumero: true },
    orderBy: [{ endedAt: 'desc' }, { id: 'desc' }],
    take: 20,
  })
  if (!contratos.length) return null
  const periodos = await db.hybridPaymentPeriod.findMany({
    where: {
      venueId,
      stripeSubscriptionId: { in: [...new Set(contratos.map(c => c.stripeSubscriptionId))] },
      revertidoAt: null,
      endsAt: { gt: new Date(ahora.getTime() - GRACIA_MS) },
    },
    select: { stripeSubscriptionId: true, endsAt: true, composition: true },
    orderBy: [{ endsAt: 'desc' }, { id: 'desc' }],
    take: 100,
  })
  const nombra = (composition: unknown, id: string) =>
    Array.isArray(composition) && composition.some(l => (l as { contractId?: unknown } | null)?.contractId === id)
  let mejor: { contratoId: string; ofertaNumero: number; fin: number } | null = null
  for (const c of contratos) {
    const fin = Math.max(
      ...periodos
        .filter(p => p.stripeSubscriptionId === c.stripeSubscriptionId && nombra(p.composition, c.id))
        .map(p => p.endsAt.getTime()),
    )
    if (Number.isFinite(fin) && ahora.getTime() < fin + GRACIA_MS && (!mejor || fin > mejor.fin))
      mejor = { contratoId: c.id, ofertaNumero: c.ofertaNumero as number, fin }
  }
  return mejor && { contratoId: mejor.contratoId, ofertaNumero: mejor.ofertaNumero }
}
