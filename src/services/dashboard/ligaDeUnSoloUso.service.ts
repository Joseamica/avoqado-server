/**
 * Una liga de pago de UN SOLO USO tiene un solo pago abierto a la vez (hz:57ef22f9:D4). Decide quien de verdad cobra:
 * - Stripe (lo confirma el navegador del cliente): el `client_secret` nuevo sólo se entrega cuando los intentos anteriores de la liga
 *   ya están cancelados EN Stripe (`abrirPagoDeStripe`). De los secretos entregados, sólo el último se puede pagar.
 * - Mercado Pago y Blumon (cobra el SERVIDOR): la sesión pasa a CHARGING con la fila de la liga tomada y sólo si ninguna otra
 *   sesión de esa liga está cobrando, en espera o cobrada (`reclamarCobro`).
 * Si aun así entra un segundo cobro, la venta se registra y nace un caso de dinero (`abrirCasoSiYaEstabaUsada`).
 *
 * Orden de candados: sesión y luego liga, el de los tres finalizadores. La apertura toma la liga e INSERTA su sesión (una fila que
 * nadie más puede tener tomada), así que no se cruza con ellos.
 */
import type Stripe from 'stripe'
import type { CheckoutStatus, Prisma } from '@prisma/client'
import logger from '@/config/logger'
import { BadRequestError, ConflictError } from '@/errors/AppError'
import { abrirCasos } from '@/services/moneyCases/abrirCasos'
import { errorPermanenteDelIntento } from '@/services/payments/errorPermanenteDeStripe'
import prisma from '@/utils/prismaClient'
import { withDeadlockRetry, type TxConReintento } from '@/utils/serializableRetry'

export const LIGA_NO_DISPONIBLE = 'Esta liga de pago no está disponible'
export const LIGA_YA_USADA = 'Esta liga de pago ya fue utilizada'
export const PAGO_EN_PROCESO = 'Hay un pago en proceso para esta liga. Espera la confirmación antes de intentar de nuevo.'

/** Estados de un intento de Stripe que el cliente todavía puede confirmar: también los que se pueden cancelar. */
export const INTENTO_REUSABLE = new Set(['requires_payment_method', 'requires_confirmation', 'requires_action'])

/**
 * Consulta un intento y lo cancela si sigue abierto. Encargo 51ecc0 (13-nov): Stripe contesta `payment_intent_unexpected_state` si el
 * intento cambió entre consultar y cancelar (el cliente lo está confirmando, u otra solicitud ya lo canceló). Se vuelve a consultar y
 * manda su estado real.
 */
export async function consultarYCancelar(
  stripe: Stripe,
  id: string,
  opciones: Stripe.RequestOptions,
  cancelable: (pi: Stripe.PaymentIntent) => boolean = pi => INTENTO_REUSABLE.has(pi.status),
): Promise<Stripe.PaymentIntent> {
  const pi = await stripe.paymentIntents.retrieve(id, undefined, opciones)
  if (!cancelable(pi)) return pi
  try {
    return await stripe.paymentIntents.cancel(id, undefined, opciones)
  } catch (err) {
    if ((err as { code?: string } | null)?.code !== 'payment_intent_unexpected_state') throw err
    return stripe.paymentIntents.retrieve(id, undefined, opciones)
  }
}

/** El cliente está en la pantalla de su banco (3D Secure). Lo demás es una ficha ya emitida (OXXO, SPEI): no se le cancela. */
const EN_PANTALLA = new Set(['redirect_to_url', 'use_stripe_sdk'])
const sinFichaEmitida = (pi: Stripe.PaymentIntent) =>
  INTENTO_REUSABLE.has(pi.status) && (!pi.next_action || EN_PANTALLA.has(pi.next_action.type))

/** Cierra en Stripe el pago de una sesión (`pi_…` o la página alojada `cs_…`) y, sólo si quedó cerrado, la marca CANCELLED. */
async function cerrarEnStripe(stripe: Stripe, sessionId: string, cuenta: string): Promise<'cerrado' | 'cobrado' | 'en_curso'> {
  const opciones: Stripe.RequestOptions = { stripeAccount: cuenta, timeout: 8_000, maxNetworkRetries: 1 }
  try {
    if (sessionId.startsWith('cs_')) {
      let s = await stripe.checkout.sessions.retrieve(sessionId, undefined, opciones)
      if (s.status === 'open') {
        // Stripe sólo vence una sesión `open`: si dejó de estarlo en este instante, manda su estado real.
        s = await stripe.checkout.sessions
          .expire(sessionId, undefined, opciones)
          .catch(() => stripe.checkout.sessions.retrieve(sessionId, undefined, opciones))
      }
      if (s.status !== 'expired') return s.status === 'complete' && s.payment_status !== 'unpaid' ? 'cobrado' : 'en_curso'
    } else {
      const pi = await consultarYCancelar(stripe, sessionId, opciones, sinFichaEmitida)
      if (pi.status !== 'canceled') return pi.status === 'succeeded' ? 'cobrado' : 'en_curso'
    }
  } catch (err) {
    // Lo pasajero sube. Lo permanente (ese intento ya no existe, o la cuenta ya no da acceso) nunca se podrá revisar: se da por cerrado
    // para no trabar la liga para siempre. Si aun así cobrara, `abrirCasoSiYaEstabaUsada` lo detecta.
    if (!errorPermanenteDelIntento(err)) throw err
    logger.warn('Pago anterior de la liga que Stripe ya no deja consultar: se da por cerrado', { sessionId, error: String(err) })
  }
  await prisma.checkoutSession.updateMany({
    where: { sessionId, status: { notIn: ['COMPLETED', 'CANCELLED'] } },
    data: { status: 'CANCELLED', cancelledAt: new Date() },
  })
  return 'cerrado'
}

const tomarLiga = async (tx: TxConReintento, linkId: string) =>
  (
    await tx.$queryRaw<Array<{ status: string; isReusable: boolean; paymentCount: number }>>`
      SELECT "status"::text AS "status", "isReusable", "paymentCount" FROM "PaymentLink" WHERE "id" = ${linkId} FOR UPDATE`
  )[0]

// ponytail: tope de sesiones por liga. Cada apertura cierra las anteriores, así que normalmente hay una; sólo una liga vieja con
// decenas de intentos lo alcanza, y al llegar al tope no se entrega (el siguiente intento ya encuentra menos).
const TOPE_DE_ANTERIORES = 50

/** FAILED cuenta: tras un rechazo, Stripe deja reintentar ese intento. */
const SIN_CERRAR = { status: { notIn: ['COMPLETED', 'CANCELLED'] } } satisfies Prisma.CheckoutSessionWhereInput

/** Las sesiones de Stripe de la liga que aún se podrían pagar. */
const abiertasEnStripe = (
  db: Pick<Prisma.TransactionClient, 'checkoutSession'>,
  linkId: string,
  tope: number,
  mas: Prisma.CheckoutSessionWhereInput = {},
) =>
  db.checkoutSession.findMany({
    where: { paymentLinkId: linkId, ...SIN_CERRAR, ...mas },
    select: { id: true, sessionId: true, createdAt: true },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: tope,
  })

/**
 * Guarda la sesión de un pago recién creado en Stripe y, en una liga de un solo uso, cierra los anteriores. 🔴 Quien llama entrega el
 * `client_secret` (o la dirección) SÓLO si esto termina bien. La fila tomada hace que cada apertura vea a todas las ya guardadas.
 * Vale la última que se PIDIÓ (`createdAt`, tomado antes de llamar a Stripe), no la última que Stripe contestó: quien tocó «Regresar» y
 * volvió a abrir se queda con el formulario que tiene enfrente. Con cualquier error, el pago nuevo se cancela: nadie lo recibió.
 */
export async function abrirPagoDeStripe(
  stripe: Stripe,
  cuenta: string,
  sesion: Prisma.CheckoutSessionUncheckedCreateInput & { paymentLinkId: string; createdAt: Date },
): Promise<void> {
  try {
    const anteriores = await withDeadlockRetry(
      async tx => {
        const liga = await tomarLiga(tx, sesion.paymentLinkId)
        // Pudo pausarse, archivarse o pagarse mientras Stripe creaba el pago.
        if (liga?.status !== 'ACTIVE') throw new BadRequestError(LIGA_NO_DISPONIBLE)
        if (!liga.isReusable && liga.paymentCount > 0) throw new ConflictError(LIGA_YA_USADA, 'PAYMENT_LINK_ALREADY_PAID')
        const previas = liga.isReusable ? [] : await abiertasEnStripe(tx, sesion.paymentLinkId, TOPE_DE_ANTERIORES)
        if (previas[0] && previas[0].createdAt > sesion.createdAt) throw new ConflictError(PAGO_EN_PROCESO, 'PAYMENT_IN_FLIGHT')
        await tx.checkoutSession.create({ data: sesion })
        return previas
      },
      { etiqueta: 'abrirPagoDeStripe' },
    )
    for (const anterior of anteriores) {
      const cierre = await cerrarEnStripe(stripe, anterior.sessionId, cuenta)
      if (cierre === 'cobrado') throw new ConflictError(LIGA_YA_USADA, 'PAYMENT_LINK_ALREADY_PAID')
      if (cierre === 'en_curso') throw new ConflictError(PAGO_EN_PROCESO, 'PAYMENT_IN_FLIGHT')
    }
    if (anteriores.length === TOPE_DE_ANTERIORES) throw new ConflictError(PAGO_EN_PROCESO, 'PAYMENT_IN_FLIGHT')
  } catch (error) {
    await cerrarEnStripe(stripe, sesion.sessionId, cuenta).catch(err =>
      logger.warn('No se pudo cancelar un pago de la liga que no se entregó', { sessionId: sesion.sessionId, error: String(err) }),
    )
    throw error
  }
}

/**
 * Justo antes de cobrar (Mercado Pago, Blumon): la sesión pasa a CHARGING sólo si la liga sigue disponible y, si es de un solo uso,
 * ningún otro pago suyo está cobrando, en espera o cobrado. Con `PAYMENT_NOT_CHARGED` la página sabe que ESTE envío no se cobró. La
 * liga EXPIRED sí pasa: el pago se abrió a tiempo. Un CHARGING sin respuesta estorba hasta que haya evidencia: su aviso, o el barrido
 * de Mercado Pago que pregunta por la referencia (`mercadopago-cierre-perdido.job.ts`).
 * Devuelve la marca de ESTE envío (`updatedAt`): su rechazo sólo suelta la liga si ningún reintento la tomó después.
 * `mp`: la cuenta de Mercado Pago que recibe el envío queda anotada en la sesión, y un reintento frenado no dice «no se cobró»: el envío
 * anterior pudo cobrar.
 */
export async function reclamarCobro(
  sesion: { id: string; paymentLinkId: string; metadata?: Prisma.JsonValue },
  desde: CheckoutStatus,
  mp?: { cuenta: string; esReintento: boolean },
): Promise<Date> {
  const noSeCobro = (mensaje: string) =>
    mp?.esReintento ? new ConflictError(PAGO_EN_PROCESO, 'PAYMENT_IN_FLIGHT') : new ConflictError(mensaje, 'PAYMENT_NOT_CHARGED')
  return withDeadlockRetry(
    async tx => {
      const marca = new Date()
      const { count } = await tx.checkoutSession.updateMany({
        // Un primer envío que entre tanto ya tiene número de pago dejó de ser el primero.
        where: { id: sesion.id, status: desde, ...(mp && !mp.esReintento && { mpPaymentId: null }) },
        data: {
          status: 'CHARGING',
          updatedAt: marca,
          ...(mp && { metadata: { ...(sesion.metadata as Prisma.JsonObject | null), mpUserId: mp.cuenta } }),
        },
      })
      if (count === 0) throw new BadRequestError('Este cobro ya se está procesando. Espera el resultado; no lo intentes de nuevo.')
      const liga = await tomarLiga(tx, sesion.paymentLinkId)
      if (!liga || liga.status === 'ARCHIVED' || liga.status === 'PAUSED') throw noSeCobro(LIGA_NO_DISPONIBLE)
      if (liga.isReusable) return marca
      if (liga.paymentCount > 0) throw noSeCobro(LIGA_YA_USADA)
      const otra = await tx.checkoutSession.findFirst({
        where: {
          paymentLinkId: sesion.paymentLinkId,
          id: { not: sesion.id },
          OR: [{ status: { in: ['COMPLETED', 'CHARGING'] } }, { status: 'PENDING', mpPaymentId: { not: null } }],
        },
        select: { status: true },
      })
      if (otra) throw noSeCobro(otra.status === 'COMPLETED' ? LIGA_YA_USADA : PAGO_EN_PROCESO)
      return marca
    },
    { etiqueta: 'reclamarCobroDeLaLiga' },
  )
}

/**
 * El negocio conectó OTRA cuenta de Mercado Pago después de este envío (la anota `reclamarCobro`; sin anotar tampoco se sabe). La cuenta
 * nueva no sabe de él: su «no hay ningún pago» no prueba que no se cobró, y repetirle el envío sería un cobro nuevo.
 */
export const enOtraCuentaDeMp = (metadata: unknown, mpUserId: string): boolean =>
  (metadata as { mpUserId?: string } | null)?.mpUserId !== mpUserId

/** El dinero ya entró: la venta se registra igual y queda un caso para que alguien lo devuelva o lo explique. */
export async function abrirCasoSiYaEstabaUsada(
  tx: TxConReintento,
  liga: { id: string; title: string; venueId: string; isReusable: boolean; paymentCount: number },
  cobro: { sessionId: string; amount: Prisma.Decimal },
): Promise<void> {
  if (liga.isReusable !== false || !(liga.paymentCount > 1)) return
  logger.error('🚨 [PaymentLink] Una liga de un solo uso se cobró más de una vez', {
    paymentLinkId: liga.id,
    venueId: liga.venueId,
    sessionId: cobro.sessionId,
  })
  await abrirCasos(tx, [
    {
      category: 'SINGLE_USE_LINK_PAID_TWICE',
      key: `liga-un-solo-uso:${cobro.sessionId}`,
      venueId: liga.venueId,
      amount: cobro.amount,
      expectedState: { cobros: 1 },
      observedState: { cobros: liga.paymentCount, liga: liga.title, paymentLinkId: liga.id, sessionId: cobro.sessionId },
    },
  ])
}

const POR_PAGINA = 20
/** ponytail: tope de 200 pagos abiertos por cambio (~7 s). De ahí en adelante son los más viejos; si alguien aún paga uno, se registra. */
const PAGINAS = 10

/**
 * La liga se pausó, se archivó o se volvió de un solo uso: se cierran en Stripe los pagos que alguien había abierto ANTES de ese cambio
 * (`antesDe`; Mercado Pago y Blumon se niegan al cobrar). Una pausa que se atrasa no toca el pago de quien abrió la liga ya reactivada.
 * Nunca lanza, y a propósito no hay reintento: si Stripe no contesta y alguien paga después, queda lo mismo que si hubiera pagado un
 * segundo antes del cambio (una venta normal), y dos pagos de una liga de un solo uso abren su caso. Las ligas por prenda no entran: su
 * barrido cierra cada apartado a los 15 min.
 */
export async function cerrarPagosAbiertos(linkId: string, antesDe: Date): Promise<void> {
  try {
    const liga = await prisma.paymentLink.findUnique({
      where: { id: linkId },
      select: { productGroupId: true, ecommerceMerchant: { select: { providerCredentials: true, provider: { select: { code: true } } } } },
    })
    const canal = liga?.ecommerceMerchant
    const cuenta = (canal?.providerCredentials as { connectAccountId?: string } | null | undefined)?.connectAccountId
    if (!liga || liga.productGroupId || canal?.provider?.code !== 'STRIPE_CONNECT' || !cuenta) return
    const StripeSdk = (await import('stripe')).default
    const stripe = new StripeSdk(process.env.STRIPE_SECRET_KEY || '', { apiVersion: '2026-02-25.clover' as any })
    const vistas: string[] = []
    for (let pagina = 0; pagina < PAGINAS; pagina++) {
      const abiertas = await abiertasEnStripe(prisma, linkId, POR_PAGINA, { createdAt: { lt: antesDe }, id: { notIn: vistas } })
      const cierres = await Promise.allSettled(abiertas.map(s => cerrarEnStripe(stripe, s.sessionId, cuenta)))
      const sinCerrar = cierres.flatMap((c, i) => (c.status === 'rejected' ? [abiertas[i].sessionId] : []))
      if (sinCerrar.length) logger.warn('Stripe no confirmó cerrar estos pagos de la liga', { linkId, sinCerrar })
      // Página completa sin respuesta: Stripe está caído; el dueño no espera nueve más.
      if (abiertas.length < POR_PAGINA || sinCerrar.length === abiertas.length) return
      vistas.push(...abiertas.map(s => s.id))
    }
  } catch (error) {
    logger.error('No se pudieron cerrar los pagos abiertos de una liga', { linkId, error: String(error) })
  }
}

/** Venció: sólo si sigue activa y con el vencimiento que se leyó. Una visita atrasada no pisa lo que el dueño acaba de archivar o ampliar. */
export const vencerLiga = (liga: { id: string; expiresAt: Date | null }) =>
  prisma.paymentLink.updateMany({ where: { id: liga.id, status: 'ACTIVE', expiresAt: liga.expiresAt }, data: { status: 'EXPIRED' } })
