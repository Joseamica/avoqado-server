import prisma from '@/utils/prismaClient'
import { ConflictError } from '@/errors/AppError'
import { writeLegacyActivityAuditTx } from '@/services/activityAudit.service'
import { elPlanConcede } from '@/services/access/basePlan.service'
import { hayVersionConFunciones, tomarCandadoDeLaOferta } from '@/services/billing/planOffer'
import { isTransientDbConnectionError } from '@/utils/retry'
import { finDeLaConcesion } from './hybridCoverage'

/**
 * Funciones que entraron a PRO y PREMIUM cuando ya había contratos de plan vivos: SERVICE_PAY (founder D3, 5-oct),
 * GIFT_CARDS (founder D1, 14-oct) y DEVICE_MENUS (founder, 30-oct), KITCHEN_DISPLAY y CUSTOMER_DISPLAY_PROMOS (D4, 31-oct). Lista CERRADA: poner al día un contrato escribe accesos
 * pagados de otro, así que sólo se hace con una función que el código ya concede a los dos planes.
 */
export const PLAN_CATCH_UP_CODES = ['SERVICE_PAY', 'GIFT_CARDS', 'DEVICE_MENUS', 'KITCHEN_DISPLAY', 'CUSTOMER_DISPLAY_PROMOS'] as const
export type PlanCatchUpCode = (typeof PLAN_CATCH_UP_CODES)[number]
const TIERS = ['PRO', 'PREMIUM']
const LOTE = 100
/**
 * Las fronteras de periodo son segundos enteros (Stripe): las ampliaciones de una puesta al día viven dentro del segundo
 * que empieza en la frontera. ⭐ Una sola definición para los dos lados: la entrega (`hybridDelivery.service.ts`) lee el historial
 * con `lt finDelSegundoDeLaFrontera(start)` y esta puesta al día escribe dentro de ese mismo segundo. Nadie más escribe
 * `effectiveAt` con milisegundos (guarda: tests/unit/architecture/seleccionDeContratoHibrido.test.ts).
 */
export const SEGUNDO_DE_LA_FRONTERA_MS = 1000

/** El primer instante DESPUÉS del segundo que empieza en `frontera` (límite exclusivo de la ventana). */
export function finDelSegundoDeLaFrontera(frontera: Date): Date {
  return new Date(frontera.getTime() + SEGUNDO_DE_LA_FRONTERA_MS)
}

const mismoConjunto = (a: string[], b: string[]) => a.length === b.length && a.every(code => b.includes(code))

function assertCatchUpCode(code: string): asserts code is PlanCatchUpCode {
  const enLista = (PLAN_CATCH_UP_CODES as readonly string[]).includes(code)
  if (!enLista || !elPlanConcede('PRO', code) || !elPlanConcede('PREMIUM', code))
    throw new Error(`${code} no es una función de plan que se pueda poner al día en los contratos vivos`)
}

const YA_LLEGA_POR_LA_VERSION =
  'Desde que la oferta de los planes publica sus funciones, lo que se agrega a Pro o Premium les llega a los contratos de plan por ' +
  'la versión vigente; esta puesta al día podría regalarles algo que ya se quitó.'

/**
 * 🔴 Task 12c (Codex r6 #3): la puesta al día se niega en cuanto existe una versión de la oferta CON funciones (`features`). Desde
 * entonces lo que se agrega a un plan les llega a los contratos por la regla 6, y escribirlo en su composición congelada podría
 * regalar algo que la versión ya quitó. Antes de escribir nada; los scripts que la llaman la revisan también antes de su primera
 * escritura.
 */
export async function exigirPuestaAlDiaPermitida(): Promise<void> {
  if (!(await hayVersionConFunciones())) return
  throw new ConflictError(
    `La puesta al día de los contratos de plan ya no se usa. ${YA_LLEGA_POR_LA_VERSION}`,
    'PLAN_OFFER_OWNS_PLAN_FEATURES',
  )
}

/** Se publicó una versión con funciones a media corrida (la vio un contrato con el candado de la oferta): la corrida se detiene. */
class CorridaDetenida extends Error {}

/** Un contrato que no se puede poner al día sin adivinar: se reporta con su motivo y la corrida sigue con los demás. */
class SkipContract extends Error {
  constructor(readonly reason: string) {
    super(reason)
  }
}

/** Lo que aborta la corrida entera: la base no está (conexión, pool, transacción que no arranca), no un contrato raro. */
const abortsTheRun = (error: unknown) => isTransientDbConnectionError(error) || (error as { code?: unknown } | null)?.code === 'P2028'

function reasonOf(error: unknown): string {
  if (error instanceof SkipContract) return error.reason
  const code = (error as { code?: unknown } | null)?.code
  const message = error instanceof Error ? error.message.trim().split('\n').pop()!.trim() : String(error)
  return `${typeof code === 'string' ? `${code}: ` : ''}${message}`.slice(0, 200)
}

/**
 * Pago al personal entra a PRO y PREMIUM (decisión D3 del founder, 5-oct; spec fase 3 §10, Codex r2-8 y r3-2).
 *
 * Una publicación de plan CONGELA su composición (`compileHybridPublication`; la tabla es inmutable por trigger) y la
 * renovación de un contrato lee su selección vigente (`hybridDelivery.service.ts:149`), así que una función que entra al
 * plan después NO llega sola a los contratos vivos. Esto se la agrega una vez a cada contrato de plan sin terminar:
 *   1. a la selección que leen las renovaciones: fila NUEVA del historial (inmutable) desde el próximo periodo sin
 *      entregar + `featureCodes`, como hace la entrega al aplicar una selección programada — sin tocar `revision`;
 *   2. a cada periodo pagado que no ha terminado: un grant con el MISMO origen (`${periodo}:${contrato}`), periodo,
 *      ventana y estado (revocado o no) que sus hermanos; así un reembolso o una disputa lo revocan con ellos y ganar la
 *      disputa lo restaura con ellos.
 * Sólo compras COMPLETED (C1b ronda 1): a una a medio pagar, cambiarle `featureCodes` haría que `provisionHybridPurchase`
 * («Reanudar pago», `hybridProvision.service.ts:164`) respondiera HYBRID_CONTRACT_MISMATCH para siempre. Esas se cuentan en
 * `inFlightPurchases` y se ponen al día en la siguiente corrida, ya completadas. Un contrato que no se puede poner al día
 * (p. ej. su fila de historial ya existe sin sus `featureCodes`) va a `skippedContracts` y no detiene a los demás.
 * Corre bajo el candado de entrega de cada compra y es idempotente: se vuelve a correr después de republicar las ofertas.
 * Generalizada el 14-oct (tarjetas de regalo): el mismo camino para cualquier código de `PLAN_CATCH_UP_CODES`.
 * C2 r1: dos puestas al día en el MISMO periodo, en cualquier orden, ya no se pisan: la segunda agrega su fila después de la
 * de la primera, dentro del segundo de la frontera, y escribe su acceso (antes saltaba el contrato sin acceso).
 */
export async function addPlanFeatureToLivePlanContracts(featureCode: PlanCatchUpCode, now: Date = new Date()) {
  assertCatchUpCode(featureCode)
  await exigirPuestaAlDiaPermitida()
  let contracts = 0
  let grants = 0
  const skippedContracts: Array<{ contractId: string; reason: string }> = []
  // 🔴 Task 12c (Codex r7 #3): el corte se fija al arrancar, ANTES de cualquier otra lectura: el id y la fecha más altos de los
  // contratos de plan que existen ahora. Un contrato comprado después de arrancar queda fuera aunque su id quedara antes en el orden.
  const { _max: corte } = await prisma.hybridContract.aggregate({ where: { planTier: { in: TIERS } }, _max: { id: true, createdAt: true } })
  // Antes de recorrer: una compra que se completa a media corrida queda contada y no se pierde en silencio.
  const inFlightPurchases = await countInFlightPurchases()
  let after: string | undefined
  for (;;) {
    if (!corte.id || !corte.createdAt) break
    const page = await prisma.hybridContract.findMany({
      where: {
        endedAt: null,
        planTier: { in: TIERS },
        purchase: { status: 'COMPLETED' },
        id: { lte: corte.id, ...(after ? { gt: after } : {}) },
        createdAt: { lte: corte.createdAt },
      },
      select: { id: true, purchaseId: true },
      orderBy: { id: 'asc' },
      take: LOTE,
    })
    for (const { id, purchaseId } of page) {
      let r: { selection: boolean; grants: number }
      try {
        r = await prisma.$transaction(
          async tx => {
            // El candado de `reconcileHybridInvoice`: ninguna entrega de esta compra corre a la mitad de esto.
            await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${`hybrid-delivery:${purchaseId}`}))::text`
            // 🔴 Task 12c (Codex r7 #3): el candado con el que se publica la oferta, y otra vez «¿ya hay una versión con funciones?»,
            // en la MISMA transacción que escribe: una publicación no se cuela entre revisar y escribir (si llegó antes, aquí se lee y
            // la corrida se detiene; si llega después, espera a que este contrato termine). Va DESPUÉS del de entrega, que puede
            // esperar minutos: así nunca se sostiene el de la oferta mientras se espera. Ningún dueño del de la oferta toma el de
            // entrega, así que este orden no se cruza. Sin Stripe en esta transacción.
            await tomarCandadoDeLaOferta(tx)
            if (await hayVersionConFunciones(tx)) throw new CorridaDetenida()
            const purchase = await tx.hybridPurchase.findUniqueOrThrow({ where: { id: purchaseId }, select: { status: true } })
            if (purchase.status !== 'COMPLETED') throw new SkipContract(`PURCHASE_NOT_COMPLETED:${purchase.status}`)
            const contract = await tx.hybridContract.findUniqueOrThrow({
              where: { id },
              include: { publication: { select: { definition: true } } },
            })
            if (contract.endedAt) return { selection: false, grants: 0 }
            const selection = !contract.featureCodes.includes(featureCode)
            if (selection) {
              const featureCodes = [...contract.featureCodes, featureCode].sort()
              // Rige desde el próximo periodo SIN entregar (los de Stripe son contiguos), no desde hoy: una renovación que
              // empezó antes y se entrega tarde la lee igual (historial `lt start + 1 s`, hybridDelivery.service.ts).
              const frontera = contract.paidThrough ?? contract.startsAt
              // El historial es inmutable POR TRIGGER (`hybrid_selection_immutable`): la fila que otra puesta al día ya dejó en
              // esta frontera no se amplía. Se agrega otra POSTERIOR dentro del mismo segundo (+1 ms sobre la última), que la
              // entrega lee como de la frontera (`lt start + 1 s`, hybridDelivery.service.ts). Sólo si la última refleja el
              // contrato: si no, no se adivina cuál vale.
              const ultima = await tx.hybridContractSelection.findFirst({
                where: { contractId: id, effectiveAt: { gte: frontera, lt: finDelSegundoDeLaFrontera(frontera) } },
                orderBy: { effectiveAt: 'desc' },
                select: { effectiveAt: true, featureCodes: true },
              })
              if (ultima && !mismoConjunto(ultima.featureCodes, contract.featureCodes))
                throw new SkipContract('SELECTION_ALREADY_AT_EFFECTIVE_DATE')
              const effectiveAt = ultima ? new Date(ultima.effectiveAt.getTime() + 1) : frontera
              if (effectiveAt.getTime() >= finDelSegundoDeLaFrontera(frontera).getTime()) throw new SkipContract('SELECTION_BOUNDARY_FULL')
              await tx.hybridContractSelection.create({ data: { contractId: id, effectiveAt, featureCodes } })
              await tx.hybridContract.update({ where: { id }, data: { featureCodes } })
            }
            // Un grant por periodo pagado de ESTE contrato que no ha terminado, enumerado desde los PERIODOS y no desde sus
            // grants (Codex plan r2): un periodo cuya primera conciliación salió inválida (disputa, fondos) quedó guardado SIN
            // grants y con su composición vieja, que la entrega reutiliza al ganar la disputa (hybridDelivery.service.ts:133).
            // Mismo origen y ventana que escribe la entrega; el estado se copia de sus hermanos y, sin hermanos (periodo nunca
            // válido), nace revocado: la entrega lo restaura con los demás cuando el pago se confirma (:279-289).
            const periodos = await tx.hybridPaymentPeriod.findMany({
              where: { venueId: contract.venueId, stripeSubscriptionId: contract.stripeSubscriptionId, endsAt: { gt: now } },
              select: { id: true, startsAt: true, endsAt: true, composition: true },
              orderBy: { id: 'asc' },
              take: 24, // ponytail: una suscripción tiene 1-2 periodos sin terminar (el actual y, a lo más, uno por adelantado)
            })
            let count = 0
            for (const periodo of periodos) {
              if (!(periodo.composition as unknown as Array<{ contractId: string }>).some(line => line.contractId === id)) continue
              const hermano = await tx.capabilityGrant.findFirst({
                where: { contractId: id, paymentPeriodId: periodo.id },
                select: { revokedAt: true },
              })
              const creado = await tx.capabilityGrant.createMany({
                data: [
                  {
                    venueId: contract.venueId,
                    featureCode: featureCode,
                    sourceId: `${periodo.id}:${id}`,
                    contractId: id,
                    paymentPeriodId: periodo.id,
                    startsAt: periodo.startsAt,
                    endsAt: finDeLaConcesion(contract, periodo.endsAt),
                    revokedAt: hermano ? hermano.revokedAt : now,
                  },
                ],
                skipDuplicates: true,
              })
              count += creado.count
            }
            if (selection || count)
              await writeLegacyActivityAuditTx(tx, {
                venueId: contract.venueId,
                action: 'HYBRID_PLAN_FEATURE_ADDED',
                entity: 'HybridContract',
                entityId: id,
                data: { featureCode: featureCode, planTier: contract.planTier, selection, grants: count },
              })
            return { selection, grants: count }
          },
          { timeout: 600000, maxWait: 5000 }, // espera lo que dure una entrega en curso (su candado vive hasta 10 min)
        )
      } catch (error) {
        if (error instanceof CorridaDetenida)
          throw new ConflictError(
            `La puesta al día se detuvo: se publicó una versión de los planes con funciones. Los ${contracts} contratos que ya se ` +
              `pusieron al día se quedan así; ${YA_LLEGA_POR_LA_VERSION}`,
            'PLAN_OFFER_OWNS_PLAN_FEATURES',
            { contracts, grants, skippedContracts },
          )
        // Una base caída detiene todo; un contrato raro (o un choque de llave única suyo) se reporta y se salta.
        if (abortsTheRun(error)) throw error
        skippedContracts.push({ contractId: id, reason: reasonOf(error) })
        continue
      }
      if (r.selection) contracts++
      grants += r.grants
    }
    if (page.length < LOTE) break
    after = page[page.length - 1].id
  }
  return { contracts, grants, staleCampaigns: await staleCampaigns(featureCode), inFlightPurchases, skippedContracts }
}

/** Pago al personal (fase 3): el nombre de siempre, que usan su script y sus pruebas de integración. */
export async function addServicePayToLivePlanContracts(now: Date = new Date()) {
  return addPlanFeatureToLivePlanContracts('SERVICE_PAY', now)
}

/** Compras con contratos de plan vivos que todavía no se completan, por estado: se ponen al día en otra corrida. */
async function countInFlightPurchases(): Promise<Array<{ status: string; purchases: number }>> {
  const rows = await prisma.hybridPurchase.groupBy({
    by: ['status'],
    where: { status: { not: 'COMPLETED' }, contracts: { some: { endedAt: null, planTier: { in: TIERS } } } },
    _count: { _all: true },
    orderBy: { status: 'asc' },
    take: 50, // acotado por los estados posibles de una compra, no por el volumen
  })
  return rows.map(row => ({ status: row.status, purchases: row._count._all }))
}

/**
 * Ofertas de plan en venta o pausadas cuya publicación vigente no trae la función: se republican en superadmin. Recorre TODAS
 * las campañas vivas en páginas de `LOTE` ordenadas por id, como los contratos de arriba (Codex Bloque C r1-2): con un solo
 * `take` sin seguir, 500 campañas ajenas (funciones sueltas, listas de precios) antes por id escondían una oferta PRO vieja y
 * el script terminaba sin pedir republicarla. `currentPublicationId` no es relación, así que el filtro de plan va por página.
 */
export async function staleCampaigns(featureCode: PlanCatchUpCode = 'SERVICE_PAY'): Promise<Array<{ id: string; code: string }>> {
  const stale: Array<{ id: string; code: string }> = []
  let after: string | undefined
  for (;;) {
    const page = await prisma.hybridCampaign.findMany({
      where: { status: { in: ['ACTIVE', 'PAUSED'] }, currentPublicationId: { not: null }, ...(after ? { id: { gt: after } } : {}) },
      select: { id: true, code: true, currentPublicationId: true },
      orderBy: { id: 'asc' },
      take: LOTE,
    })
    if (page.length) {
      const ids = page.map(c => c.currentPublicationId!)
      const viejas = await prisma.hybridOfferPublication.findMany({
        where: { id: { in: ids }, definition: { path: ['kind'], equals: 'PLAN' }, NOT: { includedFeatureCodes: { has: featureCode } } },
        select: { id: true },
        take: ids.length,
      })
      const set = new Set(viejas.map(p => p.id))
      for (const c of page) if (set.has(c.currentPublicationId!)) stale.push({ id: c.id, code: c.code })
    }
    if (page.length < LOTE) break
    after = page[page.length - 1].id
  }
  return stale
}
