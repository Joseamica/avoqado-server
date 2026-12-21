/**
 * Planes libres, B5 (E1 y E3): la prueba gratis SIN tarjeta de un plan de la oferta v2, al terminar el alta o al convertir una demo.
 *
 * Una sola regla para las dos entradas (`puedeEmpezarPruebaLocal`) y un solo escritor dentro de la transacción de quien llama
 * (`escribirPruebaLocal`). La prueba se usa UNA vez por negocio (R2; índice único `ContratoLocal_una_prueba_por_negocio`): una segunda
 * llamada, con otra llave u otro navegador, contesta la que ya existe, aunque ya haya terminado, sin mover su plazo.
 *
 * Candados (R6/R12): obligaciones del negocio (esperando) → `Organization FOR UPDATE` (sólo el alta) → escritura. Nada más se toma
 * dentro de la transacción del cierre, y nadie vuelve solo por la prueba (rumbo B de hz:4f44541a:D13).
 */
import type { ContratoLocal, Prisma } from '@prisma/client'
import { Prisma as P } from '@prisma/client'
import { ConflictError } from '@/errors/AppError'
import { ofertaVigente, type OfertaVigente } from '@/services/billing/planOffer'
import { PLANES_LIBRES_LISTOS } from '@/services/billing/planesLibresListos'
import { aV2, planDe, planDisponibleParaVender, type PlanDeLaVersion } from '@/services/billing/planOfferV2'
import { terminarAltaCobrada } from '@/services/onboarding/terminarAltaCobrada'
import { mandarBienvenidaDelAlta } from '@/services/onboarding/bienvenidaDelAlta'
import { DEMO_VENUE_STATUSES } from '@/lib/venueStatus.constants'
import { PAID_PLAN_TIER_CODES } from '@/services/access/repartoDePlanes'
import { ventanaDeAccesoWhere } from '@/services/access/ventanaDeAcceso'
import prisma from '@/utils/prismaClient'
import { crearContratoLocal } from './contratoLocal.service'
import { cobroEnCursoSiVencio, planQueManda, tomarCandadoDeObligaciones } from './planQueManda'
import { exigirQueStripeNoCobreUnPlan, TIMEOUT_CON_STRIPE_MS } from './sinPlanQueStripeCobre'

export const MENSAJE_PLANES_LIBRES_APAGADO = 'Esta forma de empezar todavía no está disponible.'
export const MENSAJE_PLAN_SIN_PRUEBA_LOCAL = 'Este plan no tiene prueba gratis sin tarjeta. Elige otro plan o agrega tu tarjeta.'
export const MENSAJE_PLAN_YA_ACTIVO = 'Este negocio ya tiene un plan pagado. La prueba gratis no aplica.'
export const MENSAJE_NEGOCIO_EN_DEMO = 'Tu negocio todavía está en modo demo. Conviértelo desde tu panel para empezar tu prueba.'
export const MENSAJE_ALTA_YA_PAGADA = 'Tu plan ya está pagado. Termina tu registro para empezar a usarlo.'

export type PuedeEmpezar =
  | { ok: true; plan: PlanDeLaVersion & { trialDays: number } }
  | { ok: false; codigo: 'PLANES_LIBRES_APAGADO' | 'PLAN_FUERA_DE_VENTA' | 'PLAN_SIN_PRUEBA_LOCAL'; mensaje: string }

/**
 * ¿Se puede crear cobertura NUEVA de un plan v2? El interruptor prendido y una v2 publicada como vigente (nunca el respaldo ni una
 * v1). La usan la prueba local y la cortesía del SUPERADMIN (B6): una sola regla.
 */
export function planesLibresAbiertos(vigente: OfertaVigente): boolean {
  return PLANES_LIBRES_LISTOS && !vigente.respaldo && vigente.definition.schemaVersion === 2
}

/**
 * ¿Se puede empezar la prueba local de `planId` con la vigente? Pura, y la MISMA para el alta y la demo. En orden: el interruptor; una
 * v2 publicada (nunca sobre el respaldo ni una v1); el plan a la venta (OCULTO sólo con su liga: el mismo 409 para una liga equivocada
 * que para un plan escondido, así no se sabe si una liga existe); y que el plan tenga prueba sin tarjeta (ni Gratis, ni `requiresCard`,
 * ni menos de un día).
 */
export function puedeEmpezarPruebaLocal(vigente: OfertaVigente, planId: string, ligaToken?: string): PuedeEmpezar {
  if (!planesLibresAbiertos(vigente)) return { ok: false, codigo: 'PLANES_LIBRES_APAGADO', mensaje: MENSAJE_PLANES_LIBRES_APAGADO }
  const venta = planDisponibleParaVender(vigente, planId, ligaToken)
  if (!venta.ok) return venta
  const plan = planDe(aV2(vigente.definition), planId)
  if (!plan || plan.id === 'FREE' || plan.requiresCard === true || !(typeof plan.trialDays === 'number' && plan.trialDays >= 1))
    return { ok: false, codigo: 'PLAN_SIN_PRUEBA_LOCAL', mensaje: MENSAJE_PLAN_SIN_PRUEBA_LOCAL }
  return { ok: true, plan: plan as PlanDeLaVersion & { trialDays: number } }
}

function exigir(r: PuedeEmpezar): PlanDeLaVersion & { trialDays: number } {
  if (!r.ok) throw new ConflictError(r.mensaje, r.codigo)
  return r.plan
}

/**
 * C1 + R3 (Codex b1b r2 #3): ¿lo que manda está PAGADO o lleva cobro programado? Un contrato híbrido, o un clásico con una fila de
 * plan con su suscripción de Stripe (o un contrato híbrido viejo vivo). Una prueba o un regalo clásico del SUPERADMIN sin Stripe no:
 * ahí la prueba local sí aplica, como antes de C1.
 */
export async function mandaUnPlanPagado(
  venueId: string,
  ahora: Date,
  db: Prisma.TransactionClient | typeof prisma = prisma,
): Promise<boolean> {
  const manda = await planQueManda(venueId, ahora, db)
  if (manda.fuente === 'HIBRIDO') return true
  if (manda.fuente !== 'CLASICO') return false
  const conStripe = await db.venueFeature.findFirst({
    where: {
      venueId,
      ...ventanaDeAccesoWhere(ahora),
      stripeSubscriptionId: { not: null },
      feature: { code: { in: [...PAID_PLAN_TIER_CODES] } },
    },
    select: { id: true },
  })
  if (conStripe) return true
  return !!(await db.hybridContract.findFirst({ where: { venueId, endedAt: null }, select: { id: true } }))
}

export const pruebaDe = (db: Prisma.TransactionClient | typeof prisma, venueId: string) =>
  db.contratoLocal.findFirst({ where: { venueId, tipo: 'PRUEBA' } })

export interface EntradaDeLaPrueba {
  planId: string
  clientKey?: string
  ligaToken?: string
  staffId?: string
}

/**
 * DENTRO de la transacción de quien llama, que ya tomó el candado de obligaciones del negocio (y, en el alta, la organización):
 * vuelve a leer la vigente y la regla (la oferta pudo cambiar desde la revisión de afuera) y escribe la PRUEBA, que dura los
 * `trialDays` del plan desde ahora y congela sus funciones, sus usuarios y el número de la vigente. Si el negocio ya tiene su PRUEBA
 * (aunque haya terminado), la devuelve tal cual: la prueba se usa una vez (R2).
 */
export async function escribirPruebaLocal(
  tx: Prisma.TransactionClient,
  venueId: string,
  i: EntradaDeLaPrueba,
  /**
   * D8 (Codex b1b r9 #3): la conversión de demo decide la oferta y el plan UNA vez, ANTES de limpiar la demo, y aquí no se vuelven a
   * decidir (como la conversión clásica): un cambio en medio ya no da 409 con la demo borrada. Lo de Stripe sí se revisa en su
   * transacción (`exigirQueStripeNoCobreUnPlan`, D8 parada 3).
   */
  decidida?: { vigente: OfertaVigente; plan: PlanDeLaVersion & { trialDays: number } },
): Promise<{ contrato: ContratoLocal; yaExistia: boolean }> {
  const previa = await pruebaDe(tx, venueId)
  if (previa) return { contrato: previa, yaExistia: true }
  const startsAt = new Date()
  const vigente = decidida?.vigente ?? (await ofertaVigente(tx))
  const plan = decidida?.plan ?? exigir(puedeEmpezarPruebaLocal(vigente, i.planId, i.ligaToken))
  if (!decidida) await exigirSinPlanPagado(tx, venueId, startsAt)
  // D8: sin el intento del candado de «Reactivar» (Codex b1b r4 #2: tras limpiar la demo daba 409). No hace falta: con un plan de
  // Stripe vivo no hay prueba (`exigirQueStripeNoCobreUnPlan`, que corre antes en la transacción de quien llama), así que
  // «Reactivar» no tiene nada que volver a cobrar encima.
  const contrato = await crearContratoLocal(tx, {
    venueId,
    tipo: 'PRUEBA',
    planId: plan.id,
    ofertaNumero: vigente.number,
    featureCodes: plan.features,
    seatCap: plan.usuarios,
    startsAt,
    endsAt: new Date(startsAt.getTime() + plan.trialDays * 86_400_000),
    clientKey: i.clientKey,
    creadoPorId: i.staffId ?? null,
  })
  return { contrato, yaExistia: false }
}

/**
 * C1 (Codex b1b r1 #1): una prueba local nunca nace encima de un plan pagado que ya manda. Con `tx`, bajo el candado de obligaciones
 * de quien llama. Lo que Stripe todavía puede cobrar (también un plan suspendido) lo revisa `exigirQueStripeNoCobreUnPlan` (D8).
 */
export async function exigirSinPlanPagado(db: Prisma.TransactionClient | typeof prisma, venueId: string, ahora: Date): Promise<void> {
  if (await mandaUnPlanPagado(venueId, ahora, db)) throw new ConflictError(MENSAJE_PLAN_YA_ACTIVO, 'PLAN_YA_ACTIVO')
}

export const MENSAJE_CLAVE_EN_USO = 'No pudimos empezar tu prueba. Intenta de nuevo.'

const esChoqueUnico = (e: unknown) => e instanceof P.PrismaClientKnownRequestError && e.code === 'P2002'

/**
 * E1: la dueña termina el alta con la prueba local de `planId`. El alta se cierra con la PRUEBA dentro de la MISMA transacción
 * (`terminarAltaCobrada` por `prueba-local`): si la escritura truena, el alta no se cierra.
 *
 * `yaExistia: true` devuelve la PRUEBA que el negocio ya tenía SIN tocarla, aunque ya haya terminado (R2: la prueba se usa una vez):
 * una repetición con otra llave, otro navegador o con el alta ya terminada por esta misma vía contesta lo mismo. El índice único
 * resuelve dos llamadas a la vez: la segunda contesta la que quedó, nunca un 500. Si el choque es de la llave de la petición
 * (`[venueId, clientKey]`, ya usada por otro contrato del negocio que no es su PRUEBA), 409 `CLAVE_EN_USO`.
 *
 * 🔴 El orden es a propósito: PRIMERO se lee la prueba previa y DESPUÉS la regla. Así es idempotente: una respuesta perdida que se
 * reintenta con el interruptor ya apagado (o con el plan ya retirado) contesta la MISMA prueba, no un 409.
 */
export async function empezarPruebaLocal(
  organizationId: string,
  staffId: string,
  i: { planId: string; clientKey: string; ligaToken?: string; language?: 'es' | 'en' },
): Promise<{ contrato: ContratoLocal; yaExistia: boolean }> {
  const venue = await prisma.venue.findFirst({
    where: { organizationId },
    select: { id: true, status: true },
    orderBy: { createdAt: 'asc' },
  })
  if (!venue) throw new ConflictError('Primero registra tu negocio.', 'ONBOARDING_VENUE_MISSING')
  const previa = await pruebaDe(prisma, venue.id)
  if (previa) return { contrato: previa, yaExistia: true }
  // R4 (Codex b1b r2 #4): el orden de los 409 es prueba previa → interruptor y regla del plan → demo → lo demás.
  exigir(puedeEmpezarPruebaLocal(await ofertaVigente(), i.planId, i.ligaToken))
  // C3 (Codex b1b r1 #3): un negocio en demo se convierte desde su panel (que limpia lo de prueba); esta vía no lo convierte.
  if (DEMO_VENUE_STATUSES.includes(venue.status)) throw new ConflictError(MENSAJE_NEGOCIO_EN_DEMO, 'NEGOCIO_EN_DEMO')

  const escrita: { valor?: { contrato: ContratoLocal; yaExistia: boolean } } = {}
  let r: Awaited<ReturnType<typeof terminarAltaCobrada>>
  try {
    r = await terminarAltaCobrada(organizationId, {
      via: 'prueba-local',
      staffId,
      // Codex D2 código r3 #5: el idioma del asistente, como lo guarda el cierre del navegador (sin él el negocio queda en español).
      ...(i.language ? { language: i.language } : {}),
      // F1: el lock_timeout de 15 s vence antes que este timeout: la espera sale 409, nunca P2028. D8: más las lecturas de Stripe.
      timeoutMs: TIMEOUT_CON_STRIPE_MS,
      antesDelCierre: async (tx, venueId) => {
        await tomarCandadoDeObligaciones(tx, venueId, { esperar: true })
        // D8 (parada 3): antes del FOR UPDATE de la organización, lo que Stripe todavía puede cobrar (una compra del alta abierta).
        await exigirQueStripeNoCobreUnPlan(tx, venueId, { desdeElAlta: true })
      },
      dentroDelCierre: async (tx, venueId) => {
        // R6: el SUPERADMIN pudo pasarlo a demo después de la lectura de afuera; dentro se vuelve a leer y no se escribe nada.
        const ahora = await tx.venue.findUnique({ where: { id: venueId }, select: { status: true } })
        if (ahora && DEMO_VENUE_STATUSES.includes(ahora.status)) throw new ConflictError(MENSAJE_NEGOCIO_EN_DEMO, 'NEGOCIO_EN_DEMO')
        escrita.valor = await escribirPruebaLocal(tx, venueId, { ...i, staffId })
      },
    })
  } catch (e) {
    // F1: una espera vencida (el candado de obligaciones o el de la organización) es 409 COBRO_EN_CURSO, nunca 500.
    if (!esChoqueUnico(e)) throw cobroEnCursoSiVencio(e)
    // Una PRUEBA del negocio (la otra llamada, o esta misma llave): la suya. Si no hay, la llave la usa otro contrato: 409.
    const ganadora = await pruebaDe(prisma, venue.id)
    if (!ganadora) throw new ConflictError(MENSAJE_CLAVE_EN_USO, 'CLAVE_EN_USO')
    return { contrato: ganadora, yaExistia: true }
  }

  const hecha = escrita.valor
  if (r.estado === 'TERMINADA' && hecha) {
    // r3 #5: el alta la cerró el SERVIDOR, no el navegador: la bienvenida va aquí, una vez (sólo quien la terminó).
    mandarBienvenidaDelAlta(r.venue)
    return hecha
  }
  if (r.estado !== 'NADA') {
    const ganadora = await pruebaDe(prisma, venue.id)
    if (ganadora) return { contrato: ganadora, yaExistia: true }
    throw new ConflictError('Este registro ya terminó', 'ONBOARDING_ALREADY_COMPLETED')
  }
  switch (r.motivo) {
    case 'PLAN_YA_PAGADO':
      throw new ConflictError(MENSAJE_ALTA_YA_PAGADA, 'ONBOARDING_YA_PAGADA')
    case 'SIN_TERMINOS':
      throw new ConflictError('Acepta los términos y el aviso de privacidad para continuar', 'TERMS_NOT_ACCEPTED')
    case 'SIN_NEGOCIO':
      throw new ConflictError('Primero registra tu negocio.', 'ONBOARDING_VENUE_MISSING')
    case 'PLAN_NO_CONFIRMADO':
      throw new ConflictError('Tu pago se está confirmando. Espera unos segundos.', 'PLAN_ACTIVATION_IN_PROGRESS')
    default:
      throw new ConflictError('Tu registro se está terminando. Vuelve a intentar en unos segundos.', 'PLAN_ACTIVATION_IN_PROGRESS')
  }
}
