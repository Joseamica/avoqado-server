import { Prisma } from '@prisma/client'
import { normalizeLegacyActivityActor } from '@/lib/activityAuditActor'
import { z } from 'zod'
import prisma from '@/utils/prismaClient'
import { BadRequestError, ConflictError, NotFoundError } from '@/errors/AppError'
import { FREE_TIER_CODES } from '@/services/access/basePlan.service'
import {
  codigosDelPlan,
  loQueDaElContrato,
  versionEn,
  type BaseTier,
  type PlanDelNegocio,
  type Repartos,
} from '@/services/access/repartoDePlanes'
import { repartosPublicados } from '@/services/access/repartosDeLaOferta'
import { FEATURE_CATALOG } from '@/config/featureCatalog'
import { listaDeNombres } from '@/services/credits/coberturaDelSaldo'
import { conQuienesSeCancela, DE_LA_COMPRA, funcionesVivas, pagadoHasta, recortarConcesiones, renovacionSinCobrar } from './hybridCoverage'
import { hybridOfferDefinition } from './hybridOffer.schema'
import { problemaDePago } from './launchCampaignEnums'
import { previewHybridOffer } from './hybridOffer.service'

export const hybridContractListQuery = z
  .object({ page: z.coerce.number().int().min(1).max(10000).default(1), pageSize: z.coerce.number().int().min(1).max(100).default(25) })
  .strict()
export const hybridSelectionBody = z
  .object({
    expectedRevision: z.number().int().positive(),
    featureCodes: z
      .array(z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/))
      .max(100)
      .nullable(),
  })
  .strict()
const stale = () => new ConflictError('El contrato cambió. Recarga sus condiciones antes de continuar.', 'HYBRID_CONTRACT_STALE')
const parse = <T extends z.ZodTypeAny>(schema: T, value: unknown): z.output<T> => {
  const result = schema.safeParse(value)
  if (!result.success) {
    // The owner's own reason/comment get their field's message; any other shape error is a stale or tampered request.
    const owner = result.error.issues.find(issue => issue.path[0] === 'reason' || issue.path[0] === 'comment')
    throw new BadRequestError(owner?.message ?? 'Revisa la selección y versión del contrato.', 'HYBRID_CONTRACT_INVALID')
  }
  return result.data
}
const PARA_LA_VISTA = {
  publication: true,
  purchase: { select: { lastIssue: true, contracts: DE_LA_COMPRA } },
  grants: { where: { revokedAt: null }, select: { endsAt: true }, orderBy: { endsAt: 'desc' as const }, take: 1 },
}
function hybridContractView(row: Prisma.HybridContractGetPayload<{ include: typeof PARA_LA_VISTA }>) {
  const definition = hybridOfferDefinition.parse(row.publication.definition)
  const sinCobrar = conQuienesSeCancela(row.purchase?.contracts ?? [], row.id)
  const acceso = row.grants?.[0]?.endsAt
  return {
    id: row.id,
    purchaseId: row.purchaseId,
    name: row.publication.name,
    kind: definition.kind,
    planTier: row.planTier,
    featureCodes: row.featureCodes,
    definition,
    price: definition.terms.price,
    startsAt: row.startsAt,
    paidThrough: row.paidThrough,
    cancelAt: row.cancelAt,
    endedAt: row.endedAt,
    revision: row.revision,
    pendingFeatureCodes: row.pendingFeatureCodes,
    pendingEffectiveAt: row.pendingEffectiveAt,
    paymentIssue: problemaDePago(row.purchase?.lastIssue),
    // Con quién se cancela: la ventana lo dice antes y lo devuelve en `alsoCancelContractIds`. `accessUntil`: hasta cuándo la conserva, de
    // su acceso de verdad (con el mes devuelto no hay); `null`, ya está apagada.
    unpaidRenewal: sinCobrar && { ...sinCobrar, accessUntil: acceso && acceso > new Date() ? acceso : null },
  }
}

export async function getHybridContract(venueId: string, contractId: string) {
  const contract = await prisma.hybridContract.findUnique({
    where: { id: contractId, venueId },
    include: PARA_LA_VISTA,
  })
  if (!contract) throw new NotFoundError('Contrato no encontrado.')
  // Task 12b: lo que el dueño perdería al terminarlo (el diálogo lo enseña y lo devuelve en `dropFeatureCodes` al confirmar). Sin
  // caché, para que lo que ve sea lo que la confirmación recalcula; sólo de un contrato que todavía se puede terminar.
  // Task 12c: es un campo OPCIONAL. Si no se puede calcular (vigente dañada, más accesos de los que se revisan), el contrato se lee
  // como antes, sin él: la confirmación de «Terminar» lo recalcula de todos modos.
  let featureCodesLostOnCancel: string[] | undefined
  if (contract.paidThrough && !contract.endedAt && !contract.cancelAt) {
    try {
      featureCodesLostOnCancel = await perdidasAlTerminar(
        prisma,
        venueId,
        { ...contract, paidThrough: contract.paidThrough },
        await repartosPublicados({ sinCache: true }),
      )
    } catch (error) {
      logger.warn('[HybridContract] no se pudo calcular lo que se pierde al terminar; se responde sin el campo', {
        venueId,
        contractId,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }
  return { ...hybridContractView(contract), ...(featureCodesLostOnCancel ? { featureCodesLostOnCancel } : {}) }
}

export async function listHybridContracts(venueId: string, input: unknown) {
  const { page, pageSize } = parse(hybridContractListQuery, input)
  const where = { venueId }
  const [total, rows] = await Promise.all([
    prisma.hybridContract.count({ where }),
    prisma.hybridContract.findMany({
      where,
      include: PARA_LA_VISTA,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: pageSize,
      skip: (page - 1) * pageSize,
    }),
  ])
  return {
    total,
    page,
    pageSize,
    items: rows.map(hybridContractView),
  }
}

const CATALOG_CODES = FEATURE_CATALOG.flatMap(row => (row.featureCode ? [row.featureCode] : []))
const tierDeFila = (code: string): BaseTier | null => (code === 'PLAN_PREMIUM' ? 'PREMIUM' : code === 'PLAN_PRO' ? 'PRO' : null)

/**
 * 🔴 Task 12b: lo que el negocio tendrá en `fecha` sin el contrato `contractId` (Codex r6 #2, r7 #2). No cuenta lo que para entonces
 * habrá terminado: las concesiones que siguen, las filas vigentes en esa fecha, los contratos que renuevan (con su selección
 * programada) y lo que le da su plan por la regla (`elPlanIncluye`): Gratis vigente, las filas de plan que siguen (las pagadas, con
 * su entrada) y los contratos de plan que siguen (regla 6, entrada `versionEn(createdAt)`). Sólo códigos del catálogo, sin repetir.
 */
async function accesoEnLaFecha(db: Prisma.TransactionClient, venueId: string, contractId: string, fecha: Date, r: Repartos) {
  const [grants, legacy, continuing] = await Promise.all([
    db.capabilityGrant.groupBy({
      by: ['featureCode'],
      where: {
        venueId,
        featureCode: { in: CATALOG_CODES },
        revokedAt: null,
        startsAt: { lte: fecha },
        endsAt: { gt: fecha },
        OR: [{ contractId: null }, { contractId: { not: contractId } }],
      },
      orderBy: { featureCode: 'asc' },
      take: CATALOG_CODES.length,
    }),
    db.venueFeature.findMany({
      where: { venueId, active: true, suspendedAt: null, OR: [{ endDate: null }, { endDate: { gt: fecha } }] },
      select: { stripeSubscriptionId: true, planOfferVersionNumber: true, feature: { select: { code: true } } },
      orderBy: { id: 'asc' },
      take: 201,
    }),
    db.hybridContract.findMany({
      where: {
        venueId,
        id: { not: contractId },
        endedAt: null,
        startsAt: { lte: fecha },
        paidThrough: { not: null },
        OR: [{ cancelAt: null }, { cancelAt: { gt: fecha } }],
        purchase: { status: 'COMPLETED' },
      },
      select: { featureCodes: true, pendingFeatureCodes: true, pendingEffectiveAt: true, planTier: true, createdAt: true },
      orderBy: { id: 'asc' },
      take: 201,
    }),
  ])
  if (legacy.length > 200 || continuing.length > 200)
    throw new ConflictError('No pudimos revisar todos los accesos.', 'HYBRID_ACCESS_UNVERIFIED')
  // Paid grants stop at the boundary; renewing commercial commitments continue beyond it.
  const continuingCodes = continuing.flatMap(row => {
    if (!row.pendingEffectiveAt || !Array.isArray(row.pendingFeatureCodes)) return row.featureCodes
    const pending = row.pendingFeatureCodes.filter((code): code is string => typeof code === 'string')
    return row.pendingEffectiveAt <= fecha ? pending : [...row.featureCodes, ...pending]
  })
  const filas = legacy.flatMap(row => {
    const tier = tierDeFila(row.feature.code)
    return tier ? [{ tier, pagada: !!row.stripeSubscriptionId, entrada: row.planOfferVersionNumber ?? 1 }] : []
  })
  const deCampana = continuing.flatMap(row =>
    row.planTier === 'PRO' || row.planTier === 'PREMIUM' ? [{ tier: row.planTier as BaseTier, entrada: versionEn(r, row.createdAt) }] : [],
  )
  const plan: PlanDelNegocio = {
    legacy: filas.map(f => f.tier),
    campana: deCampana.map(c => c.tier),
    pagadas: [...filas.filter(f => f.pagada).map(({ tier, entrada }) => ({ tier, entrada })), ...deCampana],
  }
  return [
    ...new Set([...grants.map(g => g.featureCode), ...legacy.map(row => row.feature.code), ...continuingCodes, ...codigosDelPlan(plan, r)]),
  ].filter(code => CATALOG_CODES.includes(code))
}

/** Lo que el negocio pierde cuando el contrato termina al cerrar su periodo pagado: lo que da (regla 6) menos lo que sigue teniendo. */
async function perdidasAlTerminar(
  db: Prisma.TransactionClient,
  venueId: string,
  contract: { id: string; planTier: string | null; planId: string | null; featureCodes: string[]; createdAt: Date; paidThrough: Date },
  r: Repartos,
) {
  const sigue = new Set([...(await accesoEnLaFecha(db, venueId, contract.id, contract.paidThrough, r)), ...FREE_TIER_CODES])
  return loQueDaElContrato(contract, r).filter(code => !sigue.has(code))
}

/** Lo que impide programar la selección, sin candados ni escrituras: también la corre la vista previa del asistente (hz:3d4be3d8:D1). */
export async function juzgarSeleccion(
  db: Prisma.TransactionClient,
  venueId: string,
  contractId: string,
  body: z.output<typeof hybridSelectionBody>,
) {
  const contract = await db.hybridContract.findUnique({ where: { id: contractId, venueId }, include: { publication: true } })
  if (!contract) throw new NotFoundError('Contrato no encontrado.')
  if (contract.revision !== body.expectedRevision) throw stale()
  if (
    contract.endedAt ||
    contract.cancelAt ||
    !contract.paidThrough ||
    contract.paidThrough <= new Date() ||
    (contract.pendingEffectiveAt && contract.pendingEffectiveAt <= new Date())
  )
    throw new ConflictError('Resuelve la renovación pendiente antes de cambiar la selección.', 'HYBRID_RENEWAL_PENDING')
  const pending = await db.hybridPurchase.findFirst({
    where: { venueId, status: { notIn: ['QUOTED', 'COMPLETED', 'CANCELLED', 'EXPIRED'] } },
    select: { id: true },
  })
  const operation = await db.hybridBillingOperation.findFirst({
    where: {
      purchaseId: contract.purchaseId,
      OR: [{ step: { startsWith: 'SCHEDULE_CONFIGURE:' } }, { step: { startsWith: 'SCHEDULE_CANCEL_CREATE:' } }],
      resultHash: null,
    },
    select: { id: true },
  })
  if (pending || operation)
    throw new ConflictError('Hay otro cambio pendiente. Retómalo antes de modificar este contrato.', 'HYBRID_PROVIDER_UNKNOWN')
  const definition = hybridOfferDefinition.parse(contract.publication.definition)
  if (definition.kind !== 'CHOICE_BUNDLE') throw new BadRequestError('Esta oferta tiene funciones fijas.', 'HYBRID_OFFER_FIXED_SELECTION')
  {
    // Task 12b (Codex r6 #2, r7 #2): «ya está incluida y no consume un lugar» con el acceso real a la fecha en que EMPIEZA la
    // selección (la regla del plan con la vigente y la entrada de cada quien), nunca la regla fija de Pro de hoy.
    const repartos = await repartosPublicados({ estricto: true, db })
    const included = await accesoEnLaFecha(db, venueId, contractId, contract.paidThrough, repartos)
    const preview = previewHybridOffer({
      offer: definition,
      selectedFeatureCodes: body.featureCodes ?? contract.featureCodes,
      scenario: { planTier: 'FREE', grantedFeatureCodes: included },
    })
    if (!preview.selection.valid)
      throw new BadRequestError(preview.selection.issues.map(issue => issue.message).join(' '), 'HYBRID_OFFER_COMPOSITION')
  }
  return { ...contract, paidThrough: contract.paidThrough }
}

/** Changes only the next paid period; invoice delivery freezes each period's selection separately. */
export async function scheduleHybridSelection(venueId: string, contractId: string, staffId: string, input: unknown) {
  const body = parse(hybridSelectionBody, input)
  return prisma.$transaction(async tx => {
    const [lock] = await tx.$queryRaw<
      { taken: boolean }[]
    >`SELECT pg_try_advisory_xact_lock(hashtext(${`stripe-obligaciones:${venueId}`})) AS taken`
    if (!lock?.taken) throw stale()
    const contract = await juzgarSeleccion(tx, venueId, contractId, body)
    const selected = body.featureCodes?.slice().sort() ?? null
    const changed = await tx.hybridContract.updateMany({
      where: { id: contractId, venueId, revision: body.expectedRevision },
      data: {
        pendingFeatureCodes: selected ?? Prisma.DbNull,
        pendingEffectiveAt: selected ? contract.paidThrough : null,
        revision: { increment: 1 },
      },
    })
    if (!changed.count) throw stale()
    await tx.activityLog.create({
      data: {
        venueId,
        staffId,
        entity: 'HybridContract',
        entityId: contractId,
        action: selected ? 'HYBRID_SELECTION_SCHEDULED' : 'HYBRID_SELECTION_WITHDRAWN',
        data: { featureCodes: selected, effectiveAt: selected ? contract.paidThrough.toISOString() : null },
      },
    })
    return {
      contractId,
      revision: contract.revision + 1,
      pendingFeatureCodes: selected,
      effectiveAt: selected ? contract.paidThrough.toISOString() : null,
    }
  })
}

import type Stripe from 'stripe'
import { stripe, STRIPE_DENTRO_DEL_CANDADO as stripeOptions } from '@/services/stripe.service'
import { bajaAMedias, hybridHash, recordedStripeWrite, VENTANA_DE_LA_LLAVE_MS } from './hybridProvider'
import { conCandadoDeLaEntrega, reconcileHybridInvoice } from './hybridDelivery.service'
import { TIMEOUT_CON_ESPERA_DEL_CANDADO_MS, tomarCandadoDeObligaciones } from '@/services/planesLibres/planQueManda'
import { buildHybridCancellationPhases, hybridScheduleReceipt } from './hybridSchedule'
import logger from '@/config/logger'
import {
  cancellationAuditData,
  cancellationFields,
  toStripeCancellationDetails,
  type CancellationInput,
} from '@/services/shared/cancellationReason'
export const hybridCancellationBody = z
  .object({
    expectedRevision: z.number().int().positive(),
    ...cancellationFields,
    // Task 12b (Codex r7 #1): lo que el dueño vio que pierde (`featureCodesLostOnCancel`). Con ella, el SERVIDOR lo recalcula al
    // confirmar y rechaza si ahora pierde algo más. Opcional: sin ella, lo de siempre (el panel y el MCP de hoy no la mandan).
    dropFeatureCodes: z
      .array(z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/))
      .max(100)
      .optional()
      .describe('Las funciones que el dueño vio que pierde (featureCodesLostOnCancel); si ahora pierde más, se rechaza'),
    alsoCancelContractIds: z
      .array(z.string().min(1).max(64))
      .max(8)
      .optional()
      .describe('Con la renovación sin cobrar (unpaidRenewal): los contratos de cancelsWith que el dueño aceptó cancelar juntos'),
  })
  .strict()
/** Las que se cobran juntas se cancelan juntas: quien cancela una las aceptó todas. */
function exigirQueVayanJuntas(nombre: string, otras: { id: string; name: string }[], aceptadas: string[] | undefined): void {
  if (otras.every(otra => aceptadas?.includes(otra.id))) return
  throw new ConflictError(
    `${listaDeNombres([nombre, ...otras.map(otra => otra.name)])} se cobran juntas y se cancelan juntas. Recarga la página y cancélalas en «Tus contratos».`,
    'HYBRID_CANCEL_TOGETHER',
  )
}

/** Para la vista previa del asistente: una baja ya empezada (el cierre de todas o la de siempre de ésta) se retoma sin pedir la lista. */
export async function revisarQueVayanJuntas(
  { id, purchaseId, name }: { id: string; purchaseId: string; name: string },
  otras: { id: string; name: string }[],
  aceptadas: string[] | undefined,
): Promise<void> {
  const empezada = await prisma.hybridBillingOperation.count({
    where: {
      purchaseId,
      OR: [
        { step: { startsWith: PASO_DEL_CIERRE }, status: 'PENDING' },
        { step: { startsWith: `SCHEDULE_CONFIGURE:${id}:` }, resultHash: null },
      ],
    },
  })
  if (!empezada) exigirQueVayanJuntas(name, otras, aceptadas)
}

const perdidasCambiaron = () => new ConflictError('Cambió lo que pierdes; revísalo.', 'HYBRID_LOSSES_CHANGED')

/**
 * The reason an attempt carries. Once an attempt is saved, its reason wins (even "none", for attempts saved before
 * reasons existed): the recovery replays with only expectedRevision and the saved request must hash the same.
 */
export function cancellationForAttempt(body: CancellationInput, saved: unknown[]): CancellationInput | undefined {
  const first = saved.find(request => request != null) as { cancellation?: CancellationInput } | undefined
  if (first) return first.cancellation
  const given = cancellationAuditData(body)
  return given.reason || given.comment ? given : undefined
}
const idOf = (value: string | { id: string } | null | undefined) => (typeof value === 'string' ? value : value?.id)
/** Lo que comparten una suscripción y una fase de su calendario. */
type ConAjustes = {
  discounts?: unknown[] | null
  default_tax_rates?: unknown[] | null
  automatic_tax?: { enabled: boolean } | null
  items: Array<{ price: string | { id: string }; discounts?: unknown[] | null; tax_rates?: unknown[] | null }>
}
const conAjusteEspecial = () =>
  new ConflictError('Tu suscripción tiene un ajuste especial. Escríbenos y la cancelamos contigo.', 'HYBRID_CUSTOM_SUBSCRIPTION')

/** ¿Stripe todavía cobra este contrato? Una baja que quedó lo quita de la suscripción al terminar lo pagado. */
const sigueCobrandose = (
  sub: Stripe.Subscription,
  { stripePriceId, stripeRenewalPriceId }: { stripePriceId: string | null; stripeRenewalPriceId: string | null },
) => sub.items.data.some(item => [stripePriceId, stripeRenewalPriceId].includes(item.price.id))

export async function cancelHybridContract(venueId: string, contractId: string, staffId: string, input: unknown) {
  const body = parse(hybridCancellationBody, input)
  return (await cancelarSinCobrar(venueId, contractId, staffId, body)) ?? terminarAlFinDeLoPagado(venueId, contractId, staffId, body)
}

/** La baja con el mes pagado: deja de renovarse y conserva su acceso hasta el fin de lo pagado. */
async function terminarAlFinDeLoPagado(
  venueId: string,
  contractId: string,
  staffId: string,
  body: z.output<typeof hybridCancellationBody>,
) {
  const deadline = Date.now() + 120000
  const outcome = await prisma.$transaction(
    async tx => {
      const [lock] = await tx.$queryRaw<
        { taken: boolean }[]
      >`SELECT pg_try_advisory_xact_lock(hashtext(${`stripe-obligaciones:${venueId}`})) AS taken`
      if (!lock?.taken) throw stale()
      const contract = await tx.hybridContract.findUnique({
        where: { id: contractId, venueId },
        include: { publication: true, purchase: true },
      })
      if (!contract) throw new NotFoundError('Contrato no encontrado.')
      if (contract.cancelAt)
        return {
          contractId,
          revision: contract.revision,
          cancelAt: contract.cancelAt.toISOString(),
          endsSubscription: false as boolean,
          subscriptionId: contract.stripeSubscriptionId,
          cancellation: undefined as CancellationInput | undefined,
        }
      if (
        contract.revision !== body.expectedRevision ||
        contract.endedAt ||
        !contract.paidThrough ||
        contract.purchase.status !== 'COMPLETED'
      )
        throw stale()
      const [deliveryLock] = await tx.$queryRaw<
        { taken: boolean }[]
      >`SELECT pg_try_advisory_xact_lock(hashtext(${`hybrid-delivery:${contract.purchaseId}`})) AS taken`
      if (!deliveryLock?.taken) throw new ConflictError('Estamos revisando un pago. Inténtalo en un momento.', 'HYBRID_PROVIDER_UNKNOWN')
      const pending = await tx.hybridPurchase.findFirst({
        where: { venueId, status: { notIn: ['QUOTED', 'COMPLETED', 'CANCELLED', 'EXPIRED'] } },
        select: { id: true },
      })
      if (pending) throw new ConflictError('Resuelve primero la compra pendiente.', 'HYBRID_PROVIDER_UNKNOWN')
      // La base no deja renombrar ni borrar un paso: el que no quedó se cierra y el intento siguiente lleva su número (`:2`). Mientras el
      // contrato siga en esta revisión, un paso cerrado es de un intento que no quedó: la baja que queda la sube en la misma escritura.
      const primero = `SCHEDULE_CANCEL_CREATE:${contractId}:${body.expectedRevision}`
      const cerrados = await tx.hybridBillingOperation.count({
        where: {
          purchaseId: contract.purchaseId,
          resultHash: { not: null },
          OR: [{ step: primero }, { step: { startsWith: `${primero}:` } }],
        },
      })
      const intento = (numero: number) => `${contractId}:${body.expectedRevision}${numero > 1 ? `:${numero}` : ''}`
      let step = `SCHEDULE_CONFIGURE:${intento(cerrados + 1)}`
      let createStep = `SCHEDULE_CANCEL_CREATE:${intento(cerrados + 1)}`
      const unfinished = await tx.hybridBillingOperation.findFirst({
        where: {
          purchaseId: contract.purchaseId,
          OR: [{ step: { startsWith: 'SCHEDULE_CONFIGURE:' } }, { step: { startsWith: 'SCHEDULE_CANCEL_CREATE:' } }],
          step: { notIn: [step, createStep] },
          resultHash: null,
        },
        select: { id: true },
      })
      if (unfinished)
        throw new ConflictError('Hay otra cancelación pendiente. Retómala antes de cambiar este contrato.', 'HYBRID_PROVIDER_UNKNOWN')
      let savedOperation = await tx.hybridBillingOperation.findUnique({
        where: { purchaseId_step: { purchaseId: contract.purchaseId, step } },
      })
      const savedCreate = await tx.hybridBillingOperation.findUnique({
        where: { purchaseId_step: { purchaseId: contract.purchaseId, step: createStep } },
      })
      const cancellation = cancellationForAttempt(body, [savedCreate?.request, savedOperation?.request])
      // Task 12b: con la lista que el dueño vio, lo que pierde se recalcula aquí, ANTES de tocar Stripe, con la vigente leída en esta
      // conexión; si ahora pierde algo más (alguien publicó con el diálogo abierto), se rechaza. Un intento ya empezado en Stripe se
      // retoma sin revisar: el dueño ya confirmó esa cancelación.
      // ponytail: sin el candado de la oferta (aquí se llama a Stripe); una publicación en los segundos entre esta revisión y el
      // commit no se ve. Cerrarlo pediría revisar después de Stripe, y rechazar ahí dejaría la cancelación a medias.
      if (body.dropFeatureCodes && !savedCreate && !savedOperation) {
        const vio = new Set(body.dropFeatureCodes)
        const pierde = await perdidasAlTerminar(
          tx,
          venueId,
          { ...contract, paidThrough: contract.paidThrough },
          await repartosPublicados({ estricto: true, db: tx }),
        )
        if (pierde.some(code => !vio.has(code))) throw perdidasCambiaron()
      }
      const sub = await stripe.subscriptions.retrieve(contract.stripeSubscriptionId, {}, stripeOptions)
      const certify = (schedule: Stripe.SubscriptionSchedule) => {
        // Soltado también es suyo: así se reconoce la baja que sí quedó aunque Stripe ya haya terminado sus fases.
        const suya = idOf(schedule.subscription) ?? idOf(schedule.released_subscription)
        if (idOf(schedule.customer) !== contract.purchase.stripeCustomerId || suya !== sub.id) throw stale()
        return schedule
      }
      if (
        idOf(sub.customer) !== contract.purchase.stripeCustomerId ||
        sub.metadata.hybridPurchaseId !== contract.purchaseId ||
        sub.items.has_more ||
        !['active', 'past_due'].includes(sub.status)
      )
        throw stale()
      const effectiveAt = contract.paidThrough.getTime() / 1000
      type Request = {
        scheduleId: string
        effectiveAt: number
        params: Stripe.SubscriptionScheduleUpdateParams
        cancellation?: CancellationInput
      }
      // hz:126035cb:D19: un paso vale mientras su calendario siga puesto y su fecha no haya pasado. Si no, y Stripe la sigue cobrando, esa baja
      // no quedó ni puede quedar ya: se vuelve a empezar. Sin su respuesta al crearlo, se espera a que ya no pueda crearse.
      const anterior = savedOperation?.request as unknown as Request | undefined
      const suCalendario = anterior?.scheduleId ?? savedCreate?.providerId
      const sinCalendario = suCalendario
        ? suCalendario !== idOf(sub.schedule)
        : !!savedCreate && !sub.schedule && savedCreate.createdAt.getTime() + VENTANA_DE_LA_LLAVE_MS <= Date.now()
      // Tampoco si Stripe contestó 500 al cambiarlo: a esa llave se lo repite 24 h. Pasadas, y sin su marca, ya no va a quedar.
      const sinMarca = async () =>
        !!savedOperation &&
        !!anterior &&
        savedOperation.createdAt.getTime() + VENTANA_DE_LA_LLAVE_MS <= Date.now() &&
        certify(await stripe.subscriptionSchedules.retrieve(anterior.scheduleId, {}, stripeOptions)).metadata?.changeHash !==
          (anterior.params.metadata as Record<string, string>).changeHash
      const noQuedo =
        sigueCobrandose(sub, contract.publication) &&
        (sinCalendario || (!!anterior && anterior.effectiveAt <= Date.now() / 1000) || (await sinMarca()))
      if (noQuedo) savedOperation = null
      const precios = new Set(
        (
          await tx.hybridContract.findMany({
            where: { purchaseId: contract.purchaseId, venueId },
            select: { publication: { select: { stripePriceId: true, stripeRenewalPriceId: true } } },
            take: 9,
          })
        ).flatMap(c => [c.publication.stripePriceId, c.publication.stripeRenewalPriceId]),
      )
      // Un descuento, un impuesto o un precio puesto a mano: programar la baja lo borraría.
      const conAjustes = ({ discounts, default_tax_rates, automatic_tax, items }: ConAjustes) =>
        !!discounts?.length ||
        !!default_tax_rates?.length ||
        !!automatic_tax?.enabled ||
        items.some(item => !precios.has(idOf(item.price)!) || item.discounts?.length || item.tax_rates?.length)
      const revisar = async (schedule: Stripe.SubscriptionSchedule) => {
        // B4 P6: su baja anterior no cuenta. Con ella puesta sale arriba (`cancelAt`): si llega aquí, la reanudaron en Stripe y ese recibo ya
        // no describe el programa. Se revisan sus fases, como la primera vez.
        // hz:126035cb:D19: tampoco cuenta el recibo de OTRO programa: terminadas sus fases, Stripe suelta el suyo y éste es nuevo.
        const prior = await tx.hybridBillingOperation.findFirst({
          where: {
            purchaseId: contract.purchaseId,
            step: { startsWith: 'SCHEDULE_CONFIGURE', not: { startsWith: `SCHEDULE_CONFIGURE:${contractId}:` } },
            request: { path: ['scheduleId'], equals: schedule.id },
            resultHash: { not: null },
          },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        })
        // Sin un recibo suyo, tampoco un precio que no sea de esta compra (lo mismo que exige su entrega).
        if (prior ? prior.resultHash !== hybridScheduleReceipt(schedule) : schedule.phases.some(conAjustes)) throw conAjusteEspecial()
      }
      if (!savedOperation) {
        if (effectiveAt <= Date.now() / 1000 || sub.pending_update)
          throw new ConflictError('Resuelve la renovación pendiente antes de cancelar.', 'HYBRID_RENEWAL_PENDING')
        // Primero se revisa, luego se escribe: si no se puede cancelar sola, no queda un paso abierto.
        if (conAjustes({ ...sub, items: sub.items.data })) throw conAjusteEspecial()
        const puesto = idOf(sub.schedule)
        if (puesto && (noQuedo || !savedCreate))
          await revisar(certify(await stripe.subscriptionSchedules.retrieve(puesto, {}, stripeOptions)))
      }
      const nuevo = { from_subscription: sub.id, ...(cancellation ? { cancellation } : {}) }
      if (noQuedo) {
        const viejos = [step, createStep]
        step = `SCHEDULE_CONFIGURE:${intento(cerrados + 2)}`
        createStep = `SCHEDULE_CANCEL_CREATE:${intento(cerrados + 2)}`
        // Juntos, y fuera de esta transacción como todo lo que se anota de Stripe: si el SERVIDOR muere aquí, su petición sigue anotada.
        await prisma.$transaction([
          prisma.hybridBillingOperation.updateMany({
            where: { purchaseId: contract.purchaseId, step: { in: viejos }, resultHash: null },
            data: { resultHash: 'NO_QUEDO' },
          }),
          prisma.hybridBillingOperation.create({
            data: { purchaseId: contract.purchaseId, step: createStep, request: nuevo, requestHash: hybridHash(nuevo) },
          }),
        ])
      }
      const schedule = await recordedStripeWrite(
        contract.purchaseId,
        createStep,
        nuevo,
        async (saved, idempotencyKey) =>
          certify(
            await stripe.subscriptionSchedules.create({ from_subscription: saved.from_subscription }, { ...stripeOptions, idempotencyKey }),
          ),
        async providerId => {
          const live = await stripe.subscriptions.retrieve(sub.id, {}, stripeOptions)
          const scheduleId = providerId ?? idOf(live.schedule)
          return scheduleId ? certify(await stripe.subscriptionSchedules.retrieve(scheduleId, {}, stripeOptions)) : null
        },
      )
      let request: Request
      if (savedOperation) request = savedOperation.request as unknown as Request
      else {
        await revisar(schedule)
        const recipe = buildHybridCancellationPhases(
          schedule,
          Math.floor(Date.now() / 1000),
          effectiveAt,
          [contract.publication.stripePriceId!, contract.publication.stripeRenewalPriceId!].filter(Boolean),
        )
        request = {
          scheduleId: schedule.id,
          effectiveAt,
          params: {
            ...recipe,
            proration_behavior: 'none',
            metadata: {
              hybridPurchaseId: contract.purchaseId,
              venueId,
              changeHash: hybridHash({ contractId, revision: body.expectedRevision, recipe }),
            },
          },
          ...(cancellation ? { cancellation } : {}),
        }
      }
      const hash = (request.params.metadata as Record<string, string>).changeHash
      const configured = await recordedStripeWrite(
        contract.purchaseId,
        step,
        request,
        async (saved, idempotencyKey) =>
          certify(await stripe.subscriptionSchedules.update(saved.scheduleId, saved.params, { ...stripeOptions, idempotencyKey })),
        async () => {
          const live = certify(await stripe.subscriptionSchedules.retrieve(request.scheduleId, {}, stripeOptions))
          return live.metadata?.changeHash === hash ? live : null
        },
      )
      if (configured.metadata?.changeHash !== hash || Date.now() >= deadline) throw stale()
      const changed = await tx.hybridContract.updateMany({
        where: { id: contractId, venueId, revision: body.expectedRevision },
        data: {
          cancelAt: new Date(request.effectiveAt * 1000),
          pendingFeatureCodes: Prisma.DbNull,
          pendingEffectiveAt: null,
          revision: { increment: 1 },
        },
      })
      if (!changed.count) throw stale()
      // hz:126035cb:D20: canceló: su acceso termina con lo pagado, sin los 3 días de espera del cobro.
      await recortarConcesiones(tx, venueId, [contract], new Date(request.effectiveAt * 1000))
      await tx.hybridBillingOperation.update({
        where: { purchaseId_step: { purchaseId: contract.purchaseId, step } },
        data: { resultHash: hybridScheduleReceipt(configured) },
      })
      await tx.hybridBillingOperation.update({
        where: { purchaseId_step: { purchaseId: contract.purchaseId, step: createStep } },
        data: { resultHash: hybridScheduleReceipt(configured) },
      })
      // E5: el conciliador retoma con `quotedById`, que en el cobro al vencer puede ser 'SYSTEM' (sin persona). E6: un MASTER_ADMIN
      // queda en `data.unknownStaffId`.
      const actor = normalizeLegacyActivityActor(staffId, {
        cancelAt: new Date(request.effectiveAt * 1000).toISOString(),
        ...(request.cancellation ?? {}),
      })
      await tx.activityLog.create({
        data: {
          venueId,
          staffId: actor.staffId,
          entity: 'HybridContract',
          entityId: contractId,
          action: 'HYBRID_RENEWAL_CANCELLED',
          data: actor.data,
        },
      })
      return {
        contractId,
        revision: contract.revision + 1,
        cancelAt: new Date(request.effectiveAt * 1000).toISOString(),
        endsSubscription: request.params.end_behavior === 'cancel',
        subscriptionId: sub.id,
        cancellation: request.cancellation,
      }
    },
    { timeout: 150000, maxWait: 5000 },
  )
  // Stripe hears the reason only when this cancellation ends the whole subscription (other contracts may keep it alive).
  // Best effort after the commit: the audit row above is the record; a refused update never undoes the cancellation.
  const details = outcome.cancellation && toStripeCancellationDetails(outcome.cancellation)
  if (outcome.endsSubscription && details) {
    try {
      await stripe.subscriptions.update(
        outcome.subscriptionId,
        { cancellation_details: details },
        { ...stripeOptions, idempotencyKey: `hybrid-cancel-reason:${contractId}:${body.expectedRevision}` },
      )
    } catch (error) {
      logger.warn('Hybrid contract cancelled; Stripe did not take the reason (kept in ActivityLog)', {
        venueId,
        contractId,
        error: error instanceof Error ? error.message : 'Unknown error',
      })
    }
  }
  return { contractId: outcome.contractId, revision: outcome.revision, cancelAt: outcome.cancelAt }
}

/**
 * hz:126035cb:D19: el cierre de una compra cuya renovación no se cobró, un paso por periodo (`CLOSE_UNPAID:<fin de lo pagado>`). PENDING =
 * alguien pidió la baja y falta terminarla (la petición o, si murió, el conciliador). OBSERVED con `providerId` = la suscripción quedó
 * cancelada; sin él, no hay nada que terminar: el banco sí cobró y todas quedaron de baja, o se le pidió esperar.
 */
const PASO_DEL_CIERRE = 'CLOSE_UNPAID:'
const pasoDelCierre = (hasta: Date) => `${PASO_DEL_CIERRE}${hasta.toISOString()}`
type QuienCancela = { staffId: string; cancellation?: CancellationInput }

/**
 * La baja de una función suelta con su renovación sin cobrar: anula el cobro y cancela la suscripción, con todas las que se cobran juntas.
 * Contesta como la baja de siempre: con `cancelAt` pasado quedó cancelada; futuro, el banco sí había cobrado, conserva ese mes y no se
 * renueva. `null`: no es este caso, sigue la baja de siempre.
 */
async function cancelarSinCobrar(venueId: string, contractId: string, staffId: string, body: z.output<typeof hybridCancellationBody>) {
  const leer = (db: Prisma.TransactionClient) =>
    db.hybridContract.findUnique({
      where: { id: contractId, venueId },
      select: {
        purchaseId: true,
        stripeSubscriptionId: true,
        planId: true,
        revision: true,
        paidThrough: true,
        cancelAt: true,
        endedAt: true,
        publication: { select: { name: true, stripePriceId: true, stripeRenewalPriceId: true } },
        purchase: {
          select: {
            status: true,
            contracts: DE_LA_COMPRA,
            operations: {
              where: { step: { startsWith: PASO_DEL_CIERRE } },
              select: { step: true, status: true, providerId: true },
              take: 100,
            },
          },
        },
      },
    })
  const contrato = await leer(prisma)
  if (!contrato?.paidThrough || contrato.planId || contrato.purchase.status !== 'COMPLETED') return null
  const { purchaseId } = contrato
  const given = cancellationAuditData(body)
  const quien: QuienCancela = { staffId, ...(given.reason || given.comment ? { cancellation: given } : {}) }
  const respuesta = (c: { revision: number; endedAt: Date | null; cancelAt: Date | null; paidThrough: Date | null }) => ({
    contractId,
    revision: c.revision,
    cancelAt: (c.endedAt ?? c.cancelAt ?? c.paidThrough!).toISOString(),
  })

  // Un cierre a medias se termina, aunque la suya ya haya quedado: «Listo» es con todas.
  let step = contrato.purchase.operations.find(o => o.status === 'PENDING')?.step
  if (!step && contrato.endedAt) {
    // La terminó un cierre: es la misma respuesta. Terminada por otra cosa (la reemplazó otra compra), «El contrato cambió».
    const cierre = contrato.purchase.operations.find(o => o.step === pasoDelCierre(contrato.paidThrough!))
    return cierre?.providerId ? respuesta(contrato) : null
  }
  if (!step) {
    if (!renovacionSinCobrar(contrato.purchase.contracts, contractId)) return null
    // Se anota ANTES de tocar Stripe, con los candados de siempre: si el SERVIDOR muere, el conciliador sabe que ella ya pidió la baja.
    step = await prisma.$transaction(
      async tx => {
        await tomarCandadoDeObligaciones(tx, venueId, { esperar: true })
        const actual = await leer(tx)
        const sinCobrar = actual && renovacionSinCobrar(actual.purchase.contracts, contractId)
        if (!sinCobrar) return undefined
        if (actual.revision !== body.expectedRevision) throw stale()
        // Su baja normal ya quedó en Stripe (no le cobra este mes): termina ésa, sin arrastrar a las otras.
        const empezada =
          sinCobrar.otras.length > 0 &&
          (await tx.hybridBillingOperation.findFirst({
            where: { purchaseId, step: { startsWith: `SCHEDULE_CONFIGURE:${contractId}:` }, resultHash: null },
            select: { id: true },
          }))
        if (
          empezada &&
          !sigueCobrandose(await stripe.subscriptions.retrieve(actual.stripeSubscriptionId, {}, stripeOptions), actual.publication)
        )
          return undefined
        const pendiente = await tx.hybridPurchase.findFirst({
          where: { venueId, status: { notIn: ['QUOTED', 'COMPLETED', 'CANCELLED', 'EXPIRED'] } },
          select: { id: true },
        })
        if (pendiente) throw new ConflictError('Resuelve primero la compra pendiente.', 'HYBRID_PROVIDER_UNKNOWN')
        exigirQueVayanJuntas(
          actual.publication.name,
          sinCobrar.otras.map(otra => ({ id: otra.id, name: otra.publication.name })),
          body.alsoCancelContractIds,
        )
        const paso = pasoDelCierre(sinCobrar.hasta)
        const request = { subscriptionId: actual.stripeSubscriptionId, hasta: sinCobrar.hasta.toISOString(), ...quien }
        await tx.hybridBillingOperation.createMany({
          data: [{ purchaseId, step: paso, request, requestHash: hybridHash(request) }],
          skipDuplicates: true,
        })
        return paso
      },
      { timeout: TIMEOUT_CON_ESPERA_DEL_CANDADO_MS },
    )
    if (!step) return null
  }

  try {
    await terminarCierre(venueId, purchaseId, step, quien)
  } catch (error) {
    if ((error as { code?: string } | null)?.code === 'HYBRID_RENEWAL_PROCESSING') throw error
    logger.warn('Cancelar sin cobrar: no se confirmó; el conciliador lo termina', {
      venueId,
      purchaseId,
      contractId,
      error: error instanceof Error ? error.message : String(error),
    })
    throw Object.assign(
      new ConflictError(
        'No pudimos confirmar la cancelación. Seguimos intentándolo: revisa «Tus contratos» en unos minutos.',
        'HYBRID_PROVIDER_UNKNOWN',
      ),
      { cause: error },
    )
  }
  return respuesta((await leer(prisma))!)
}

/** El conciliador: termina, igual que la petición, la baja sin cobrar que se quedó a medias. */
export async function retomarCierreSinCobrar(venueId: string, purchaseId: string) {
  const paso = await prisma.hybridBillingOperation.findFirst({
    where: { purchaseId, step: { startsWith: PASO_DEL_CIERRE }, status: 'PENDING' },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: { step: true },
  })
  if (paso) await terminarCierre(venueId, purchaseId, paso.step)
}

/**
 * Una a la vez por compra. Cada vuelta relee lo pagado: si el banco sí cobró, la baja de siempre de CADA una (sin eso se le cobraría otro
 * mes a quien ya pidió cancelar); si no, anula lo que falte, cancela la suscripción y termina sus funciones. `quien`: la petición; sin él,
 * la retomada, que sólo sigue un paso todavía PENDING y lo deja así si el banco está procesando.
 */
async function terminarCierre(venueId: string, purchaseId: string, step: string, quien?: QuienCancela): Promise<void> {
  const where = { purchaseId_step: { purchaseId, step } }
  const soltar = () => prisma.hybridBillingOperation.update({ where, data: { status: 'OBSERVED' } })
  const cerrar = async () => {
    const paso = await prisma.hybridBillingOperation.findUniqueOrThrow({ where })
    if (!quien && paso.status !== 'PENDING') return
    // Otro toque pudo soltarlo mientras éste esperaba su turno: si aquí se corta, el conciliador tiene que verlo.
    if (paso.status !== 'PENDING' && !paso.providerId) await prisma.hybridBillingOperation.update({ where, data: { status: 'PENDING' } })
    const { staffId, cancellation } = quien ?? (paso.request as unknown as QuienCancela)
    // Import perezoso: el barrido importa la entrega, y la entrega al conciliador, que importa este archivo.
    const { cerrarLaSuscripcion } = await import('@/services/planesLibres/barrido.service')
    for (let vuelta = 0; vuelta < 3; vuelta++) {
      const contratos = await prisma.hybridContract.findMany({
        where: { purchaseId, venueId },
        ...DE_LA_COMPRA,
        take: DE_LA_COMPRA.take,
        select: { ...DE_LA_COMPRA.select, revision: true, stripeSubscriptionId: true, featureCodes: true },
      })
      const vivas = funcionesVivas(contratos)
      const hasta = pagadoHasta(contratos)!
      if (hasta > new Date()) {
        // Primero la que ya tenía su baja empezada: mientras no termine, la de siempre no deja empezar otra.
        const empezada = (await bajaAMedias(prisma, purchaseId))?.step.split(':')[1]
        for (const viva of [...vivas].sort((a, b) => Number(b.id === empezada) - Number(a.id === empezada)))
          await terminarAlFinDeLoPagado(venueId, viva.id, staffId, { expectedRevision: viva.revision, ...cancellation })
        await soltar()
        return
      }
      const [{ id, stripeSubscriptionId }] = vivas.length ? vivas : contratos
      const cierre = await cerrarLaSuscripcion(venueId, { id, purchaseId, stripeSubscriptionId }, hasta)
      if (cierre === 'EN_PROCESO') {
        // A ella se le dice que no se canceló nada: que nadie la cancele después por su cuenta.
        if (quien) await soltar()
        throw new ConflictError(
          'El banco todavía está procesando tu pago. No cancelamos nada: espera unos minutos y vuelve a intentarlo.',
          'HYBRID_RENEWAL_PROCESSING',
        )
      }
      if (cierre === 'ENTREGADA') continue
      const sub = await stripe.subscriptions.retrieve(stripeSubscriptionId, { expand: ['latest_invoice'] }, stripeOptions)
      const factura = sub.latest_invoice as Stripe.Invoice
      // El paso y la bitácora, antes de terminar las funciones: si se corta aquí, siguen abiertas y el conciliador todavía visita la compra.
      await prisma.$transaction(async tx => {
        const { count } = await tx.hybridBillingOperation.updateMany({
          where: { purchaseId, step, providerId: null },
          data: { status: 'OBSERVED', providerId: sub.id },
        })
        if (!count) return
        for (const viva of vivas) {
          const actor = normalizeLegacyActivityActor(staffId, {
            cancelAt: new Date().toISOString(),
            featureCodes: viva.featureCodes,
            ...(factura.status === 'void' ? { voidedInvoiceId: factura.id } : {}),
            ...cancellation,
          })
          await tx.activityLog.create({
            data: {
              venueId,
              staffId: actor.staffId,
              entity: 'HybridContract',
              entityId: viva.id,
              action: 'HYBRID_RENEWAL_CANCELLED',
              data: actor.data,
            },
          })
        }
      })
      await reconcileHybridInvoice(venueId, purchaseId, factura.id!)
      return
    }
    throw new ConflictError('La renovación cambió mientras la cerrábamos.', 'HYBRID_PROVIDER_UNKNOWN')
  }
  await conCandadoDeLaEntrega(purchaseId, cerrar, 'hybrid-close')
}
