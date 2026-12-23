/**
 * Planes libres E2: comprar un plan v2 con tarjeta por la compra híbrida de hoy (su lista `PLAN:<id>` o `PLAN:<id>:YEARLY`).
 *
 * - `cotizarPlan`: la cotización de «Pagar con tarjeta» de «Tu plan». La titular (su contrato del mismo plan, vigente o en sus 3 días)
 *   cotiza la publicación de SU contrato aunque la vigente ya sea otra o el plan esté retirado (R19, R26, §3.9); los demás, la de la
 *   vigente, con el mensaje de A7 si no está a la venta (§3.6, §3.8).
 * - `derechoALaPublicacion`: quién puede comprar una publicación que ya no es la vigente de su lista (la titular o el apunte de cobro).
 * - `exigirQueSeCobreHoy`: con tarjeta, un plan se cobra hoy (R31) salvo que ese mismo plan ya esté cubierto (R34: se guarda la
 *   tarjeta) o que un prepago lo cubra (§3.3: el cambio va por «Ya te pagué»).
 *
 * La compra híbrida (`hybridPurchase.service.ts`) llama a las dos últimas sólo para una línea de plan por su id: lo clásico no lee nada
 * nuevo. Todo detrás de `PLANES_LIBRES_LISTOS`, salvo el apunte de cobro, que cuenta como compra ya aceptada (R8, R36).
 */
import { getDowngradePreview, type DowngradePreview } from '@/services/dashboard/seatReconciliation.service'
import type { Prisma, PrismaClient } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import AppError, { BadRequestError, ConflictError } from '@/errors/AppError'
import { PLANES_LIBRES_LISTOS } from '@/services/billing/planesLibresListos'
import { ofertaVigente } from '@/services/billing/planOffer'
import { aV2, planDe, planDisponibleParaVender } from '@/services/billing/planOfferV2'
import { planNoDisponible } from '@/services/billing/opcionesDeCompra'
import { clienteDeStripeVivo, tarjetaQueCobraria } from '@/services/billing/tarjetaQueCobraria'
import { formatoPesos } from '@/services/giftCards/giftCardLimits'
import { clasificarEstado } from '@/services/access/obligacionesDeCobro'
import { ventanaDeAccesoWhere } from '@/services/access/ventanaDeAcceso'
import { stripe, STRIPE_DENTRO_DEL_CANDADO, stripeAfirmaQueNoExiste } from '@/services/stripe.service'
import { COMPRA_PAGADA, estadoDelPlan, pagadoPorAdelantado, type EstadoDelPlan } from './planQueManda'
import { ofertaDeLaTitular } from './pagoManual/cotizacion'
import { tarjetaQueHereda } from '@/services/launchCampaigns/hybridSources'
import type { hybridPurchaseView, HybridQuoteSnapshot } from '@/services/launchCampaigns/hybridPurchase.service'

type Db = Prisma.TransactionClient | PrismaClient

/** `APUNTE`: la compra de un apunte de cobro (E5, E8). `TITULAR`: la de su contrato. `null`: la de cualquiera (la vigente). */
export type DerechoALaPublicacion = 'APUNTE' | 'TITULAR' | null

export const MENSAJE_COMPRA_DE_PLAN_APAGADA = 'Comprar un plan con tarjeta todavía no está disponible. Escríbenos.'

/** La compra de un apunte ya no es la que guardó la dueña (otro negocio, otra publicación, otro carrito). */
export const apunteCambio = () => new ConflictError('El cobro guardado cambió. Revisa tu plan antes de pagar.', 'HYBRID_QUOTE_STALE')

/** Las listas de una versión publicada (`{ PRO: <id>, 'PRO:YEARLY': <id> }`), o null si no existe. */
export async function listasDeLaVersion(db: Db, numero: number): Promise<Record<string, unknown> | null> {
  const fila = await db.planOfferVersion.findFirst({
    where: { number: numero, status: { in: ['PUBLISHED', 'SUPERSEDED'] } },
    select: { hybridPublicationIds: true },
  })
  const ids = fila?.hybridPublicationIds
  return ids && typeof ids === 'object' && !Array.isArray(ids) ? (ids as Record<string, unknown>) : null
}

/**
 * ¿Con qué derecho se compra `publicationId` (de un plan por su id)? Con un apunte: el del negocio y con ESA publicación (si no, la
 * cotización ya no es la que vio la dueña: 409 STALE). Sin él, y con el interruptor prendido: la titular de `planId` si la publicación
 * es una de las listas (mensual o anual) de la versión de su contrato. Con `db` = la tx del candado, se lee ahí.
 */
export async function derechoALaPublicacion(
  db: Db,
  a: { venueId: string; publicationId: string; planId: string; cobroAlVencerId: string | null; ahora: Date },
): Promise<{ derecho: DerechoALaPublicacion; version: number | null }> {
  const sin = { derecho: null, version: null }
  if (a.cobroAlVencerId) {
    const apunte = await db.cobroAlVencer.findFirst({
      where: { id: a.cobroAlVencerId, venueId: a.venueId },
      select: { publicationId: true },
    })
    if (apunte?.publicationId !== a.publicationId) throw apunteCambio()
    return { derecho: 'APUNTE', version: null }
  }
  if (!PLANES_LIBRES_LISTOS) return sin
  const numero = await ofertaDeLaTitular(db, a.venueId, a.planId, a.ahora)
  if (numero === null) return sin
  const ids = await listasDeLaVersion(db, numero)
  // Ola r3 #1: la titular lleva la versión de su contrato hasta el contrato nuevo (una versión más nueva puede reusar su publicación).
  return ids && (ids[a.planId] === a.publicationId || ids[`${a.planId}:YEARLY`] === a.publicationId)
    ? { derecho: 'TITULAR', version: numero }
    : sin
}

/**
 * Con tarjeta un plan se cobra hoy (R31), salvo tres casos que se leen de los contratos locales vivos (también los que empiezan
 * después) y de los periodos ya pagados:
 * - el MISMO plan ya está cubierto (prueba, prepago, cortesía o un periodo pagado que no se reemplaza): 409 `GUARDA_LA_TARJETA`; se
 *   guarda la tarjeta y se cobra al vencer (R34, E4);
 * - un periodo pagado de otro plan que esta compra no reemplaza: 409 `PLAN_PAGADO_VIGENTE`, con la fecha en que termina;
 * - un prepago de otro plan: 409 `PREPAGO_VIGENTE`; ya pagó por adelantado, el cambio va por transferencia (§3.3).
 * La prueba o la cortesía de otro plan no frenan: el plan nuevo empieza y se cobra hoy. Con el interruptor apagado no lee nada.
 *
 * `reemplaza`: las suscripciones que esta compra reemplaza (la cotización y la aceptación pasan las suyas). Una viva que se reemplaza
 * no protege nada: se cambia con crédito por lo no usado (R31).
 */
/**
 * Ola r7 (ronda 1, M3): los periodos pagados con tarjeta (válidos: sin revertir) por delante de `ahora` que una compra que reemplaza
 * `reemplaza` NO reemplaza. UNA regla: con uno, comprar otro plan da 409 `PLAN_PAGADO_VIGENTE` y el mismo, `GUARDA_LA_TARJETA`
 * (`exigirQueSeCobreHoy`, en la cotización y en la aceptación), y «Tu plan» y los correos no ofrecen «Sube a…» (`sugerenciaDeSubida`).
 * Apagado, ninguno (develop).
 */
async function pagadosQueNoSeReemplazan(db: Db, venueId: string, ahora: Date, reemplaza: readonly string[] = []) {
  if (!PLANES_LIBRES_LISTOS) return []
  return (await pagadoPorAdelantado(venueId, ahora, db)).filter(p => !reemplaza.includes(p.stripeSubscriptionId))
}

export async function exigirQueSeCobreHoy(
  db: Db,
  venueId: string,
  planId: string,
  ahora: Date,
  reemplaza: readonly string[] = [],
): Promise<void> {
  if (!PLANES_LIBRES_LISTOS) return
  // Ola r7 (A y C, Codex b1e r5 #1 y #3): un periodo ya pagado con tarjeta que esta compra no reemplaza (la suscripción que Stripe ya
  // canceló nunca se reemplaza: no está viva) lo cubre, desde que se entrega y aunque todavía falte su `CANCEL_AT_CUT`. Se lee del
  // estado común: un periodo revertido (reembolso o disputa) ya no cubre nada. Comprarlo hoy cobraría otra vez esos días.
  const pagados = await pagadosQueNoSeReemplazan(db, venueId, ahora, reemplaza)
  const vivos = await db.contratoLocal.findMany({
    where: { venueId, endedAt: null, endsAt: { gt: ahora }, tipo: { in: ['PRUEBA', 'PREPAGO', 'CORTESIA'] } },
    select: { tipo: true, planId: true },
    orderBy: [{ endsAt: 'asc' }, { id: 'asc' }],
    take: 20,
  })
  // Ese mismo plan: se guarda la tarjeta y el periodo nuevo empieza cuando termina lo pagado (R34, como un prepago).
  if (pagados.some(p => p.planId === planId) || vivos.some(c => c.planId === planId))
    throw new ConflictError(
      'Tu plan sigue cubierto. Guarda tu tarjeta y se cobrará cuando termine; hoy no se te cobra nada.',
      'GUARDA_LA_TARJETA',
      { planId },
    )
  // Seguimiento r6 (punto 2): OTRO plan. Sin reemplazar esa suscripción no hay crédito por lo no usado, así que se rechaza antes de
  // cobrar; desde esa fecha se cobra hoy.
  const pagado = pagados.reduce<(typeof pagados)[number] | null>((m, p) => (!m || p.hasta > m.hasta ? p : m), null)
  if (pagado) {
    const venue = await db.venue.findUnique({ where: { id: venueId }, select: { timezone: true } })
    const { fechaCorta } = await import('@/services/depositos/depositos.service')
    throw new ConflictError(
      `Tu plan pagado sigue hasta el ${fechaCorta(pagado.hasta, venue?.timezone)}; podrás cambiarlo desde esa fecha`,
      'PLAN_PAGADO_VIGENTE',
      { planId: pagado.planId, paidThrough: pagado.hasta.toISOString() },
    )
  }
  if (vivos.some(c => c.tipo === 'PREPAGO'))
    throw new ConflictError(
      'Ya tienes un plan pagado por adelantado. Para cambiar de plan, págalo por transferencia con «Ya te pagué».',
      'PREPAGO_VIGENTE',
    )
}

/**
 * La suscripción de su plan que reemplaza la compra de otro (o de los 12 meses), con crédito por lo no usado (R31); desde la prueba, ninguna.
 * Ola E r4 (coherencia r2 #9): también la que COBRA con una cortesía mayor encima; si dejara dos planes cobrando, la compra la rechaza antes.
 * B4 P6: y la que ya tiene su baja programada, que sigue viva en Stripe hasta su último día y no es ni lo uno ni lo otro. La que empezó a
 * comprar y no pagó, no: la rechaza la compra. Tampoco la que Stripe ya canceló y la base lo sabe (R21): no hay qué reemplazar, y sus días
 * pagados se respetan.
 */
export async function suscripcionQueReemplaza(
  venueId: string,
  { manda, obligacion }: Pick<EstadoDelPlan, 'manda' | 'obligacion'>,
): Promise<string | null> {
  const elQueManda = manda.fuente === 'HIBRIDO' ? manda.contratoId : null
  if (!elQueManda && obligacion?.tipo === 'SUSCRIPCION' && obligacion.stripeSubscriptionId) return obligacion.stripeSubscriptionId
  const sinCancelar = { operations: { none: { step: 'CANCEL_AT_CUT', status: 'OBSERVED' } } } satisfies Prisma.HybridPurchaseWhereInput
  const contrato = await prisma.hybridContract.findFirst({
    where: elQueManda
      ? { id: elQueManda, venueId, purchase: sinCancelar }
      : { venueId, planId: { not: null }, endedAt: null, purchase: { status: { in: COMPRA_PAGADA }, ...sinCancelar } },
    orderBy: { id: 'desc' },
    select: { stripeSubscriptionId: true },
  })
  return contrato?.stripeSubscriptionId ?? null
}

/** ¿La compra de OTRO plan se le aceptaría hoy? La misma regla que la rechaza, con un id que no es de ningún plan; no le pregunta a Stripe. */
export async function puedeComprarOtroPlan(venueId: string, ahora: Date, reemplaza: string | null): Promise<boolean> {
  try {
    await exigirQueSeCobreHoy(prisma, venueId, '', ahora, reemplaza ? [reemplaza] : [])
    return true
  } catch (error) {
    if (error instanceof ConflictError) return false
    throw error
  }
}

export interface CotizarPlan {
  planId: string
  intervalo: 'MONTHLY' | 'YEARLY'
  ligaToken?: string
  keepStaffVenueIds?: string[]
  /**
   * Coherencia B1 r1 #5: las funciones que la dueña confirma que deja al bajar a un plan menor (el mismo campo y la misma validación de
   * la compra híbrida: sin él, el 400 `HYBRID_PARTIAL_ABSORPTION` con la lista).
   */
  dropFeatureCodes?: string[]
}

/** Stripe no contestó: el mismo 503 del inventario. */
const sinRevisar = (cause: unknown): never => {
  throw Object.assign(
    new AppError(
      'No pudimos revisar todos los cobros de este negocio en Stripe (su plan actual). Inténtalo de nuevo en unos minutos.',
      503,
      true,
      'OBLIGATIONS_UNVERIFIED',
    ),
    { cause },
  )
}

/**
 * ¿La suscripción sigue viva en Stripe? Terminal o borrada, no (lo mismo que el inventario deja fuera de las vivas). Con la misma
 * lectura acotada que el inventario (15 s, sin reintentos del SDK) y su mismo 503 si Stripe no contesta. «Tu plan», que sólo muestra,
 * pasa su espera corta (E9, ruling #6).
 */
export async function sigueViva(
  subscriptionId: string,
  lectura: { timeout: number; maxNetworkRetries: number } = STRIPE_DENTRO_DEL_CANDADO,
) {
  try {
    return clasificarEstado((await stripe.subscriptions.retrieve(subscriptionId, {}, lectura)).status) !== 'TERMINAL'
  } catch (error) {
    if (stripeAfirmaQueNoExiste(error)) return false
    return sinRevisar(error)
  }
}

/**
 * La publicación que `cotizarPlan` compraría: la titular renueva lo suyo (también retirado, §3.9); los demás compran la vigente, si se vende
 * (A7, con la liga de un oculto). La usan la cotización y la vista de «quién se queda» (B2-S2): el mismo tope que revisa la compra.
 */
async function publicacionQueSeCotiza(
  venueId: string,
  i: Pick<CotizarPlan, 'planId' | 'intervalo' | 'ligaToken'>,
  ahora: Date,
  estado: Awaited<ReturnType<typeof estadoDelPlan>>,
): Promise<{ publicationId: string; vigente: Awaited<ReturnType<typeof ofertaVigente>> }> {
  const vigente = await ofertaVigente()
  if (!PLANES_LIBRES_LISTOS || vigente.respaldo || vigente.definition.schemaVersion !== 2)
    throw new ConflictError(MENSAJE_COMPRA_DE_PLAN_APAGADA, 'PLANES_LIBRES_APAGADO')
  if (i.planId === 'FREE') throw new BadRequestError('El plan Gratis no se paga. Elige otro plan.', 'PLAN_GRATIS')
  const numero = await ofertaDeLaTitular(prisma, venueId, i.planId, ahora, estado)
  if (numero === null && !planDisponibleParaVender(vigente, i.planId, i.ligaToken).ok) throw planNoDisponible(i.planId)
  const ids = await listasDeLaVersion(prisma, numero ?? vigente.number)
  const publicationId = ids?.[i.intervalo === 'YEARLY' ? `${i.planId}:YEARLY` : i.planId]
  if (typeof publicationId !== 'string') throw planNoDisponible(i.planId)
  return { publicationId, vigente }
}

/**
 * B2-S2 (Codex d3 plan r2 H8): ¿quién se queda si compra ese plan? Contra el tope de la MISMA publicación que cotizaría (la de su contrato
 * si es titular), no el de la vigente; sin tope, nadie elige. El roster y el «required» son los de la bajada a Gratis de hoy.
 */
export async function quienSeQuedaAlComprar(
  venueId: string,
  i: Pick<CotizarPlan, 'planId' | 'intervalo' | 'ligaToken'>,
): Promise<DowngradePreview> {
  const ahora = new Date()
  const { publicationId } = await publicacionQueSeCotiza(venueId, i, ahora, await estadoDelPlan(venueId, ahora))
  // Import diferido: la compra híbrida importa este archivo (sus reglas de arriba).
  const tope = await (await import('@/services/launchCampaigns/hybridPurchase.service')).topeDelPlanV2([publicationId])
  if (tope === undefined) throw planNoDisponible(i.planId)
  return getDowngradePreview(venueId, tope === Infinity ? null : tope)
}

/**
 * B4 P6: a qué tarjeta irán los siguientes cobros de una compra que hoy no cobra nada: la que hereda o, sin ella, la predeterminada del
 * cliente, que es la que usa Stripe en una suscripción sin tarjeta propia. Por eso la entrega no la fija: así sigue la que ella marque después.
 */
async function tarjetaDeLosSiguientesCobros(venueId: string, origenes: HybridQuoteSnapshot['sources']) {
  const heredada = await tarjetaQueHereda(origenes)
  if (heredada) return heredada
  const venue = await prisma.venue.findUnique({ where: { id: venueId }, select: { stripeCustomerId: true } })
  const customer = await clienteDeStripeVivo(venue?.stripeCustomerId ?? null)
  return customer && tarjetaQueCobraria({ customer })
}

/** La cotización de un plan v2 con tarjeta (R31): la compra híbrida de hoy con UNA línea, la lista del plan en su intervalo. */
export async function cotizarPlan(
  venueId: string,
  staffId: string,
  i: CotizarPlan,
): Promise<ReturnType<typeof hybridPurchaseView> & { aviso?: string }> {
  const ahora = new Date()
  // Ola E r4: UNA lectura del estado común (lo que usa y lo que paga).
  const estado = await estadoDelPlan(venueId, ahora)
  const { publicationId, vigente } = await publicacionQueSeCotiza(venueId, i, ahora, estado)
  const { manda, obligacion } = estado
  const suya = await suscripcionQueReemplaza(venueId, estado)
  // Si la cobranza de Stripe ya la canceló (en sus 3 días el contrato sigue mandando), no hay qué reemplazar ni qué acreditar: la
  // dueña paga sin ella (E2 menor #1; sin esto, 400 «No encontramos una suscripción de origen»).
  const origen = suya && (await sigueViva(suya)) ? suya : null
  const plan = planDe(aV2(vigente.definition), i.planId)
  const nombre = plan?.displayName ?? i.planId
  // B4 P6: lo mismo que ya paga no se compra otra vez. En 12 meses, otro plan o con su renovación rechazada, sí.
  if (
    origen &&
    obligacion?.estado === 'AL_DIA' &&
    obligacion.stripeSubscriptionId === origen &&
    obligacion.planId === i.planId &&
    obligacion.intervalo === i.intervalo
  )
    throw new ConflictError(`Ya pagas ${nombre} con tu tarjeta y se renueva solo. Míralo en «Tu plan».`, 'PLAN_YA_CONTRATADO')
  // Import diferido: la compra híbrida importa este archivo (sus reglas de arriba).
  const compra = await import('@/services/launchCampaigns/hybridPurchase.service')
  const quote = await compra.createHybridQuote(
    venueId,
    staffId,
    {
      lines: [{ publicationId }],
      ...(origen ? { replaceSubscriptionIds: [origen] } : {}),
      ...(i.keepStaffVenueIds ? { keepStaffVenueIds: i.keepStaffVenueIds } : {}),
      ...(i.dropFeatureCodes?.length ? { dropFeatureCodes: i.dropFeatureCodes } : {}),
    },
    // E9 (E2 menor #2): una suelta viva que el plan ya trae se reemplaza con él, con crédito, en vez de rechazar la compra.
    { reemplazarSueltasQueTrae: true, ...(i.ligaToken ? { ligaToken: i.ligaToken } : {}) },
  )
  const { dueNow, creditBalanceAfter, seSumaAlSiguiente, sources } = quote.quote as unknown as HybridQuoteSnapshot
  // B4 P6: con $0 hoy no se abre la página de Stripe, y los siguientes cobros van a una tarjeta que ya tenemos, también si la había quitado: se
  // le dice antes cuál. Sólo en la respuesta: `paymentMethodId` en la cotización quiere decir «se cobra hoy a ésta».
  const seCobraHoy = Number(dueNow) > 0
  const tarjeta = seCobraHoy ? null : await tarjetaDeLosSiguientesCobros(venueId, sources).catch(sinRevisar)
  const vista = compra.hybridPurchaseView({
    ...quote,
    paymentCard: tarjeta ? { last4: tarjeta.last4, brand: tarjeta.brand } : quote.paymentCard,
  })
  const avisos: string[] = []
  // E2 (fallo del revisor): su cortesía sigue corriendo y el plan nuevo se cobra hoy, sin descuento: se le dice hasta cuándo, sea de un
  // plan mayor (sigue mandando) o menor (R3-3). La del mismo plan no llega aquí mientras sigue (antes se le dice que guarde su tarjeta);
  // ya terminada, en sus 3 días, no se dice nada: no «sigue» (R4-1). La fecha es la de la cortesía, no la de la cobertura (que puede
  // seguir con un prepago después). B4 P6: también la cortesía o la prueba de hoy, sólo de un plan mayor, con la fecha de su fila.
  const deHoy = manda.fuente === 'CLASICO'
  const cortesiaViva = manda.tipo === 'CORTESIA' && !(manda.finDelContrato && manda.finDelContrato <= ahora)
  if (plan && (deHoy ? manda.rango > plan.rango : cortesiaViva)) {
    const [hasta, venue] = await Promise.all([
      deHoy
        ? prisma.venueFeature
            .findFirst({
              where: { venueId, ...ventanaDeAccesoWhere(ahora), feature: { code: `PLAN_${manda.baseTier}` } },
              select: { endDate: true },
            })
            .then(fila => fila?.endDate)
        : prisma.contratoLocal.findUnique({ where: { id: manda.contratoId! }, select: { endsAt: true } }).then(c => c?.endsAt),
      prisma.venue.findUnique({ where: { id: venueId }, select: { timezone: true } }),
    ])
    // Import diferido: la fecha corta vive con los depósitos (correo, almacenamiento), que esta cotización no necesita cargar.
    const { fechaCorta } = await import('@/services/depositos/depositos.service')
    const suyo = deHoy ? `Tu ${manda.planName} de hoy` : `Tu cortesía de ${manda.planName}`
    // El fin guardado es el primer instante SIN acceso: se dice el último día con él, como «Tu plan».
    const ultimoDia = hasta && fechaCorta(new Date(hasta.getTime() - 1), venue?.timezone)
    avisos.push(`${suyo} sigue${ultimoDia ? ` hasta el ${ultimoDia}` : ''}; ${nombre} ${seCobraHoy ? 'se cobra' : 'empieza'} hoy`)
  }
  if (manda.tipo === 'PRUEBA' && manda.planId !== i.planId)
    avisos.push(
      `${nombre} empieza hoy${seCobraHoy ? ` y se cobra hoy: ${formatoPesos(Number(dueNow))}` : ''}. Tu prueba de ${manda.planName} termina`,
    )
  if (Number(creditBalanceAfter) > 0)
    avisos.push(`Te quedan ${formatoPesos(Number(creditBalanceAfter))} a favor: se descuentan de tus siguientes cobros`)
  if (seSumaAlSiguiente) avisos.push(`Los ${formatoPesos(Number(seSumaAlSiguiente))} que faltan se suman a tu siguiente cobro`)
  return avisos.length ? { ...vista, aviso: avisos.join('. ') } : vista
}
