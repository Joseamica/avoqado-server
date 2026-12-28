/**
 * La regla común de compra (diseño v5.1, V5-A paso 4, 22-sep-2026).
 *
 * TODO camino que abre una confirmación de pago (checkout de plan, checkout de función, cambio de plan) pasa por aquí
 * antes de crearla. Bajo un candado POR NEGOCIO (sin espera, sin Redis):
 *   0. si el alta del negocio está cobrando, no se abre nada;
 *   1. se expiran las confirmaciones abiertas NUESTRAS del cliente (también las legacy de plan) — si una ya se completó,
 *      no se abre otra: su entrega la resuelve;
 *   2. se lee lo que el negocio tiene VIVO en Stripe (no el acceso local);
 *   3. se evalúa la compatibilidad (un plan, sin sueltas absorbidas, sin duplicadas, sin desconocidas);
 *   4. sólo entonces se crea, y lo creado se devuelve DESPUÉS de confirmar (una transacción abortada nunca lo publica).
 */
import AppError from '@/errors/AppError'
import type { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { stripe, STRIPE_DENTRO_DEL_CANDADO } from '@/services/stripe.service'
import { elPlanTraeAlComprar, elPlanTraeConEntrada } from './repartoDePlanes'
import { repartosPublicados } from './repartosDeLaOferta'
import { ofertaRota } from '@/services/billing/planOffer'
import { PLANES_LIBRES_LISTOS } from '@/services/billing/planesLibresListos'
import { avisarConflictoCreado, registrarConflictoDeObligacion } from './conflictosDeObligacion.service'
import { inventarioDeObligaciones, type InventarioDeObligaciones } from './inventarioDeObligaciones'
import { evaluarCompatibilidad, type CodigoDeIncompatibilidad, type Intencion } from './obligacionesDeCobro'
import { hayObligacionLocal, MENSAJE_PLAN_LOCAL_PARA_EL_DUENO, PLAN_LOCAL_VIGENTE } from '@/services/planesLibres/planQueManda'

const STRIPE = STRIPE_DENTRO_DEL_CANDADO

/**
 * 🔴 Codex C3: nada de lo que corre bajo el candado puede sobrevivir a su transacción. Cada llamada a Stripe tiene 15 s y
 * ningún reintento del SDK; las LECTURAS (confirmaciones abiertas + inventario) tienen este presupuesto y, si se agota, no
 * se crea nada (503, ningún dinero se movió); y la transacción dura más que el peor caso de lecturas + creación.
 */
export const PRESUPUESTO_LECTURAS_MS = 45_000
export const TIMEOUT_DE_LA_TRANSACCION_MS = 150_000

/**
 * Cuánto puede estar EN VUELO el cobro del carril viejo del alta: la marca temprana (`OnboardingProgress.completedAt`)
 * la pone la misma petición que cobra, y ninguna petición vive 15 min. Pasado eso, una marca sin la de la organización es
 * un alta que se quedó a medias (Berthe, 8-dic-2025, la única en producción al 22-sep), no un cobro en curso: lo que
 * protege entonces es el inventario de Stripe, que ve la suscripción si el cobro ocurrió.
 */
const VENTANA_DEL_ALTA_MS = 15 * 60_000

const MENSAJES: Record<CodigoDeIncompatibilidad, string> = {
  OBLIGACION_DESCONOCIDA: 'Este negocio tiene un cobro en Stripe que no reconocemos. Lo revisamos y te avisamos.',
  // B4 P6: la pantalla de los planes nuevos no tiene «cambio de plan».
  get PLAN_YA_CONTRATADO() {
    return PLANES_LIBRES_LISTOS
      ? 'Tu negocio ya paga un plan con su tarjeta. Escríbenos y hacemos el cambio contigo; no se cobró nada.'
      : 'Este negocio ya tiene un plan que Stripe sigue cobrando (aunque esté suspendido). Para cambiarlo, usa el cambio de plan.'
  },
  PLAN_ABSORBE_SUELTA: 'Ese plan incluye una función que ya pagas por separado. Escríbenos para hacer el cambio sin cobrarte dos veces.',
  FUNCION_YA_CONTRATADA: 'Esa función ya está contratada.',
  INCLUIDA_EN_EL_PLAN: 'Esa función ya viene incluida en tu plan.',
  OTRO_PLAN_VIVO: 'Este negocio tiene más de un plan cobrando. Lo revisamos y te avisamos.',
  SIN_PLAN_QUE_CAMBIAR: 'No encontramos un plan vigente que cambiar.',
  CAMBIO_AMBIGUO: 'Tu suscripción tiene una forma que no podemos cambiar automáticamente. Escríbenos.',
  OBLIGACIONES_INCOMPATIBLES: 'Este negocio tiene cobros que se enciman. Lo revisamos antes de abrir otro.',
}

/**
 * El 409 de vender un plan clásico encima de una obligación local (prueba, prepago o cortesía, vigente o futura; B4, E10 · r4 #6), o
 * null. Lo usan la regla común (bajo su candado) y «Tu plan» (coherencia B1 r1 #6: no ofrece lo que aquí se niega, con el mismo código
 * y el mismo texto). `conContratosNuevos` es la marca del negocio; sin ella, las consultas de develop.
 */
export async function rechazoPorPlanLocal(
  venueId: string,
  ahora: Date,
  db: Prisma.TransactionClient | typeof prisma,
  conContratosNuevos: boolean,
): Promise<AppError | null> {
  return conContratosNuevos && (await hayObligacionLocal(venueId, ahora, db))
    ? new AppError(MENSAJE_PLAN_LOCAL_PARA_EL_DUENO, 409, true, PLAN_LOCAL_VIGENTE)
    : null
}

/**
 * Ola r3 #9 (coherencia r2 #4): el 409 de vender un plan clásico encima de un plan v2 con tarjeta vivo, o null. Sin leer Stripe (lo
 * usa «Tu plan»): el contrato v2 sin terminar se proyecta como lo hace el inventario (un plan por su id) y decide la misma regla de la
 * compra (`evaluarCompatibilidad`, PLAN_YA_CONTRATADO), con su texto.
 */
export async function rechazoPorUnPlanV2(
  venueId: string,
  tier: 'PRO' | 'PREMIUM',
  db: Prisma.TransactionClient | typeof prisma,
): Promise<AppError | null> {
  const contrato = await db.hybridContract.findFirst({
    where: { venueId, planId: { not: null }, endedAt: null },
    select: { stripeSubscriptionId: true, planId: true, featureCodes: true },
  })
  if (!contrato?.planId) return null
  const viva = {
    subscriptionId: contrato.stripeSubscriptionId,
    proyecciones: [{ tipo: 'PLAN' as const, tier: null, planId: contrato.planId, featureCodes: contrato.featureCodes }],
  }
  const compat = evaluarCompatibilidad([viva], { tipo: 'PLAN', tier }, () => false)
  return compat.ok ? null : new AppError(MENSAJES[compat.codigo], 409, true, compat.codigo)
}

/** ¿Es una confirmación de pago NUESTRA? Las nuevas llevan `kind`; las de plan anteriores, `tierCode`. */
const esNuestra = (metadata: Record<string, string> | null | undefined) =>
  Boolean(metadata && (metadata.kind === 'PLAN_CHECKOUT' || metadata.kind === 'FEATURE_PURCHASE' || metadata.tierCode))

type Resultado<T> = { creado: T; auditar: string[] } | { rechazo: AppError; auditar: string[] }

/** Las confirmaciones de pago de PLAN nuestras (no las de una función suelta). La usa quien da cobertura local (D8, Astra). */
export const esDePlan = (metadata: Record<string, string> | null | undefined) =>
  Boolean(metadata && (metadata.kind === 'PLAN_CHECKOUT' || metadata.tierCode))

/**
 * Lo que puede estar cobrando EN ESTE MOMENTO sin verse todavía en Stripe: una compra híbrida pendiente, o el alta económica en
 * curso (el lease de `activatePlan` o una marca temprana reciente del carril viejo). Dentro de la transacción del candado
 * `stripe-obligaciones`. Devuelve el rechazo, o `null`, y la marca del negocio leída en la misma consulta (D8 parada 10 (a)).
 */
export async function barreraDeCobrosEnCurso(
  tx: Prisma.TransactionClient,
  venueId: string,
  desdeElAlta: boolean,
): Promise<{ rechazo: AppError | null; conContratosNuevos: boolean }> {
  const pendingHybrid = await tx.hybridPurchase.findFirst({
    where: { venueId, status: { notIn: ['QUOTED', 'COMPLETED', 'EXPIRED', 'CANCELLED'] } },
    select: { id: true },
  })
  if (pendingHybrid)
    return {
      rechazo: new AppError(
        'Ya hay una compra pendiente. Retoma ese intento para confirmar su resultado.',
        409,
        true,
        'HYBRID_PURCHASE_IN_PROGRESS',
        { purchaseId: pendingHybrid.id },
      ),
      conContratosNuevos: false, // no se leyó: con rechazo no hace falta
    }

  // 0. El alta económica en curso (su cobro todavía puede aparecer) no convive con otra compra.
  const venue = await tx.venue.findUnique({
    where: { id: venueId },
    select: {
      conContratosNuevos: true,
      organization: {
        select: {
          onboardingCompletedAt: true,
          onboardingProgress: { select: { completedAt: true, planActivationStatus: true, planActivationLeaseUntil: true } },
        },
      },
    },
  })
  const conContratosNuevos = venue?.conContratosNuevos === true
  const org = venue?.organization
  const progreso = org?.onboardingProgress
  // La barrera cubre SÓLO el cobro que puede estar en vuelo (su suscripción quizá aún no se ve en Stripe): el lease de
  // `activatePlan` o una marca temprana reciente del carril viejo. Una marca vieja o un lease vencido no bloquean para
  // siempre: el inventario ya ve lo que ese cobro haya dejado vivo.
  const ahora = Date.now()
  const activatePlanEnVuelo =
    progreso?.planActivationStatus === 'IN_PROGRESS' && (progreso.planActivationLeaseUntil?.getTime() ?? 0) > ahora
  const altaViejaEnVuelo = Boolean(progreso?.completedAt && progreso.completedAt.getTime() > ahora - VENTANA_DEL_ALTA_MS)
  if (!desdeElAlta && progreso && !org?.onboardingCompletedAt && (activatePlanEnVuelo || altaViejaEnVuelo)) {
    const rechazo = new AppError(
      'El alta de este negocio todavía está confirmando su pago. Inténtalo cuando termine.',
      409,
      true,
      'ONBOARDING_BILLING_IN_PROGRESS',
    )
    return { rechazo, conContratosNuevos }
  }
  return { rechazo: null, conContratosNuevos }
}

/**
 * Paso 1: se expiran las confirmaciones abiertas del cliente que `cuales` reconoce (completar y expirar son excluyentes). Si una ya
 * se completó, el rechazo (su entrega la resuelve); si no se pudo cerrar ni saber cómo quedó, 503.
 */
export async function expirarConfirmacionesAbiertas(
  customerId: string,
  aTiempo: () => void,
  cuales: (metadata: Record<string, string> | null | undefined) => boolean,
): Promise<AppError | null> {
  aTiempo()
  const abiertas = await stripe.checkout.sessions.list({ customer: customerId, status: 'open', limit: 100 }, STRIPE)
  if (abiertas.has_more)
    throw new AppError('No pudimos revisar todas las compras abiertas. Inténtalo en unos minutos.', 503, true, 'OBLIGATIONS_UNVERIFIED')
  for (const sesion of abiertas.data) {
    if (!cuales(sesion.metadata as Record<string, string> | null)) continue
    aTiempo()
    try {
      await stripe.checkout.sessions.expire(sesion.id, {}, STRIPE)
    } catch (error) {
      let estado: string | null = null
      try {
        estado = (await stripe.checkout.sessions.retrieve(sesion.id, {}, STRIPE)).status ?? null
      } catch {
        estado = null
      }
      if (estado === 'complete') {
        return new AppError(
          'Tu compra anterior ya se pagó; la estamos activando. Revisa en unos momentos.',
          409,
          true,
          'PURCHASE_ALREADY_COMPLETED',
        )
      }
      if (estado !== 'expired') {
        throw Object.assign(
          new AppError('No pudimos cerrar una compra abierta. Inténtalo en unos minutos.', 503, true, 'OBLIGATIONS_UNVERIFIED'),
          {
            cause: error,
          },
        )
      }
    }
  }
  return null
}

/**
 * Planes libres C1 (r7 #1): lo mismo que lista {@link expirarConfirmacionesAbiertas}, pero sin vencer nada: ¿hay alguna confirmación
 * abierta del cliente que `cuales` reconoce? Una lista que no cabe en una página es 503 (`OBLIGATIONS_UNVERIFIED`), nunca «no hay».
 */
export async function hayConfirmacionesAbiertas(
  customerId: string,
  aTiempo: () => void,
  cuales: (metadata: Record<string, string> | null | undefined) => boolean,
): Promise<boolean> {
  aTiempo()
  const abiertas = await stripe.checkout.sessions.list({ customer: customerId, status: 'open', limit: 100 }, STRIPE)
  if (abiertas.has_more)
    throw new AppError('No pudimos revisar todas las compras abiertas. Inténtalo en unos minutos.', 503, true, 'OBLIGATIONS_UNVERIFIED')
  return abiertas.data.some(sesion => cuales(sesion.metadata as Record<string, string> | null))
}

/** C1 (r7 #1): un cobro con tarjeta de un plan está abierto y no se vence: hay que esperar su resultado (409). */
export const COMPRA_CON_TARJETA_ABIERTA = 'COMPRA_CON_TARJETA_ABIERTA'
export const MENSAJE_COMPRA_CON_TARJETA_ABIERTA = 'Espera el resultado del cobro con tarjeta'

export async function autorizarObligacionNueva<T>(
  venueId: string,
  customerId: string,
  intencion: Intencion,
  /** C1 (r19 #2): el tercer argumento es la marca del negocio (`conContratosNuevos`) que la barrera ya leyó bajo el candado. */
  crear: (tx: Prisma.TransactionClient, inventory: InventarioDeObligaciones, conContratosNuevos: boolean) => Promise<T>,
  /**
   * `desdeElAlta`: la llama el propio carril del alta, que marca «cobro en curso» ANTES de cobrar; sin esto se bloquearía
   * a sí mismo en el paso 0. Todo lo demás (candado, confirmaciones abiertas, lo vivo en Stripe) aplica igual.
   */
  opciones: {
    desdeElAlta?: boolean
    /**
     * La versión con la que ENTRA el plan que se compra (la cotizada o aceptada, la misma que va a `planFeaturesVersion`). Con ella
     * el solape «el plan ya trae esa suelta» se mide con la regla del ACCESO de quien paga desde esa versión: lo que trae ella o una
     * posterior (Codex b23 #3 y r2 #1: una aceptación de Pro v2 con la v3 vigente). Si no está entre las publicadas, 503 como la
     * lectura estricta. Sin ella, la vigente.
     */
    versionDelPlan?: number
  } = {},
): Promise<T> {
  const limite = Date.now() + PRESUPUESTO_LECTURAS_MS
  const aTiempo = () => {
    if (Date.now() > limite) {
      throw new AppError(
        'No pudimos revisar los cobros de este negocio a tiempo. Inténtalo en unos minutos.',
        503,
        true,
        'OBLIGATIONS_UNVERIFIED',
      )
    }
  }
  // Task 12: lo que trae el plan que se compra es la VIGENTE, leída estricta y sin caché ANTES de tocar Stripe (dañada → 503
  // `PLAN_NOT_CONFIGURED`; ninguna confirmación abierta se vence). Una sola sentencia, sin transacción (guardia S5b).
  const repartos = await repartosPublicados({ sinCache: true, estricto: true })
  const v = opciones.versionDelPlan
  if (v !== undefined && !repartos.versiones.some(x => x.numero === v))
    throw ofertaRota(`numero:${v}`, 'la versión cotizada no está publicada')
  const resultado = await prisma.$transaction(
    async (tx): Promise<Resultado<T>> => {
      const [candado] = await tx.$queryRaw<{ tomado: boolean }[]>`
        SELECT pg_try_advisory_xact_lock(hashtext(${`stripe-obligaciones:${venueId}`})) AS tomado`
      if (!candado?.tomado) {
        return {
          rechazo: new AppError(
            'Ya hay una compra en curso para este negocio. Inténtalo en un momento.',
            409,
            true,
            'PURCHASE_IN_PROGRESS',
          ),
          auditar: [],
        }
      }

      // Completion claims and hybrid acceptance must observe each other atomically during onboarding.
      // Completed organizations keep the existing per-venue concurrency.
      if (intencion.tipo === 'HYBRID')
        await tx.$queryRaw`
          SELECT o.id FROM "Organization" o JOIN "Venue" v ON v."organizationId" = o.id
          WHERE v.id = ${venueId} AND o."onboardingCompletedAt" IS NULL FOR UPDATE OF o`

      const enCurso = await barreraDeCobrosEnCurso(tx, venueId, Boolean(opciones.desdeElAlta))
      if (enCurso.rechazo) return { rechazo: enCurso.rechazo, auditar: [] }

      // Planes libres (B4, E10 · r4 #6): un Checkout o un cambio clásico no vende encima de una obligación local (prueba, prepago o
      // cortesía, vigente o futura), aunque una fila clásica de mayor rango gane hoy. Todo lo que no es HYBRID se niega (por defecto):
      // hoy las funciones sueltas se compran como HYBRID, así que esto no las frena; una intención nueva tiene que decidirlo aquí.
      // D8 (Astra #9, el sentido inverso): en la compra híbrida, sólo una línea de PLAN por tier (la clásica); lo demás pasa y decide
      // el camino nuevo. Planes libres E2 (R31): la línea de un plan v2 (por `planId`, sin tier) es como se sale de la prueba con
      // tarjeta; qué se cobra hoy encima de un contrato local lo decide `exigirQueSeCobreHoy` de la compra, bajo este candado.
      // D8 parada 10 (a): se pregunta con la marca que la barrera ya leyó (bajo este mismo candado, que toma quien crea una), después
      // de comprobar el alta en curso y antes de tocar Stripe. Con «no», las consultas de develop.
      const chocaConUnPlanLocal = intencion.tipo !== 'HYBRID' || intencion.proyecciones.some(p => p.tipo === 'PLAN' && p.tier !== null)
      const porPlanLocal = chocaConUnPlanLocal ? await rechazoPorPlanLocal(venueId, new Date(), tx, enCurso.conContratosNuevos) : null
      if (porPlanLocal) return { rechazo: porPlanLocal, auditar: [] }

      // 1. A lo sumo una confirmación nuestra abierta: se expiran las que hay (completar y expirar son excluyentes).
      const yaPagada = await expirarConfirmacionesAbiertas(customerId, aTiempo, esNuestra)
      if (yaPagada) return { rechazo: yaPagada, auditar: [] }

      // 2 y 3. Lo vivo en Stripe y su compatibilidad con lo que se quiere abrir.
      const inventory = await inventarioDeObligaciones(venueId, { limite, repartos })
      const { vivas, detalle, conCambiosProgramados } = inventory
      if (conCambiosProgramados.length) {
        return {
          rechazo: Object.assign(
            new AppError(
              'Este negocio tiene un cambio programado en su suscripción. Escríbenos para hacer la compra sin que se encimen.',
              409,
              true,
              'CAMBIOS_PROGRAMADOS',
            ),
            { suscripciones: conCambiosProgramados },
          ),
          auditar: [],
        }
      }
      const auditar: string[] = []
      for (const v of vivas) {
        if (!v.proyecciones.some(p => p.tipo === 'DESCONOCIDO')) continue
        const r = await registrarConflictoDeObligacion(tx, {
          venueId,
          subscriptionId: v.subscriptionId,
          customerId: detalle[v.subscriptionId]?.customerId ?? null,
          kind: 'UNKNOWN_PRODUCT',
          conflictsWith: [],
          detectedBy: 'autorizarObligacionNueva',
        })
        if (r === 'CREADO') auditar.push(v.subscriptionId)
      }
      const compat = evaluarCompatibilidad(vivas, intencion, (tier, code) =>
        v === undefined ? elPlanTraeAlComprar(tier, code, repartos) : elPlanTraeConEntrada(tier, code, v, repartos),
      )
      if (!compat.ok) {
        return {
          rechazo: Object.assign(new AppError(MENSAJES[compat.codigo], 409, true, compat.codigo), { suscripciones: compat.suscripciones }),
          auditar,
        }
      }

      // Legacy purchases can also consume balance created by an earlier hybrid replacement.
      const transferred = await tx.hybridCreditAllocation.findFirst({
        where: { status: 'CONSUMED', purchase: { stripeCustomerId: customerId } },
        select: { id: true },
      })
      if (transferred) {
        aTiempo()
        const customer = await stripe.customers.retrieve(customerId, {}, STRIPE)
        if (customer.deleted) throw new AppError('El perfil de facturación necesita revisión.', 409, true, 'HYBRID_FUNDING_UNVERIFIED')
        const { assertHybridBalanceUsable } = await import('@/services/launchCampaigns/hybridFundingGraph')
        await assertHybridBalanceUsable(venueId, customerId, customer.balance)
      }

      // Se crea sólo si queda presupuesto: la creación (con sus reintentos) cabe en lo que resta de la transacción.
      aTiempo()
      return { creado: await crear(tx, inventory, enCurso.conContratosNuevos), auditar }
    },
    { maxWait: 10_000, timeout: TIMEOUT_DE_LA_TRANSACCION_MS },
  )

  // Auditoría DESPUÉS de confirmar: un conflicto que no se guardó no deja rastro.
  for (const subscriptionId of resultado.auditar) {
    avisarConflictoCreado({ venueId, subscriptionId, kind: 'UNKNOWN_PRODUCT', detectedBy: 'autorizarObligacionNueva' })
  }
  if ('rechazo' in resultado) throw resultado.rechazo
  return resultado.creado
}
