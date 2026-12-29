import type { Request, Response } from 'express'
import logger from '@/config/logger'
import { UnauthorizedError } from '@/errors/AppError'
import prisma from '@/utils/prismaClient'
import type { CustomerAuthContext } from '@/middlewares/customerAuth.middleware'
import { assertOrderingPlan } from '@/middlewares/requirePublicVenueFeatureStrict.middleware'
import { assertOperationalVenue } from '@/middlewares/resolveOperationalVenueBySlug.middleware'
import { ACCEPT_TIMEOUT_MINUTES } from '@/services/online-ordering/constants'
import { closesAt } from '@/services/online-ordering/hours'
import { getPublicMenu } from '@/services/online-ordering/menu.service'
import { createCardOnlineDraft } from '@/services/online-ordering/card/draft.service'
import { abandonCardPayment, createOnlineOrder } from '@/services/online-ordering/order.service'
import { clientaDeLaSesion } from '@/services/online-ordering/clientaDeLaSesion'
import { getAcceptingStatus } from '@/services/online-ordering/presence.service'
import { admisionAlLlegar } from '@/services/online-ordering/alLlegar/admision'
import { tarjetaAlLlegar } from '@/services/online-ordering/alLlegar/tarjetaAlLlegar'
import { cardOnlineAvailable } from '@/services/online-ordering/card/merchant'
import { storeCreditAvailable } from '@/services/storeCredit/storeCreditTender'
import { cuentaConBeneficios } from '@/services/online-ordering/cuentaConBeneficios'
import { buildVenueContact } from '@/services/online-ordering/settings.service'
import { toPublicQuote } from '@/services/online-ordering/quote.service'
import { cotizarConBeneficios, type EleccionDeBeneficios } from '@/services/online-ordering/beneficios.service'
import { resolverLlave } from '@/services/online-ordering/resolverLlave.service'
import { cancelarDesdeSeguimiento, seguimientoPorToken } from '@/services/online-ordering/alLlegar/cancelar.service'
import { leerSuSalida, ofertaParaLaTienda, ofertaPublicaDeSalida } from '@/services/online-ordering/salida/oferta'

/** R8: de 32 a 64 caracteres. Una llave corta se adivina; la repetición además exige al mismo cliente (servicio). */
const IDEMPOTENCY_KEY = /^[A-Za-z0-9_-]{32,64}$/
const venueOf = (req: Request) => (req as any).publicVenue as { id: string; slug: string }

function fail(res: Response, error: any, fallback: string) {
  const status: number = error?.statusCode ?? 500
  // Nombre y pila SÓLO al log del servidor (para diagnosticar un 5xx en producción); al comensal, el texto genérico.
  if (status >= 500) logger.error('[OnlineOrdering] error público', { error: error?.message, name: error?.name, stack: error?.stack })
  // Un 5xx no expone su código interno (p. ej. el de Prisma). Excepción explícita: «no pudimos verificar el plan» (503 nuestro,
  // con texto para el comensal) conserva su código: la tienda sabe que puede reintentar. Igual «no pudimos abrir la página de
  // pago» (502 nuestro, fase 2): el reintento con la misma llave recupera la sesión.
  // S11 (R2''): «no pudimos calcular tus beneficios» (503 nuestro) también: el reintento con la misma llave la vuelve a calcular.
  const expose =
    status < 500 ||
    (status === 503 && error?.code === 'FEATURE_CHECK_UNAVAILABLE') ||
    (status === 503 && error?.code === 'BENEFITS_CALCULATION_UNAVAILABLE') ||
    (status === 502 && error?.code === 'CARD_PROVIDER_UNAVAILABLE')
  return res.status(status).json({
    success: false,
    code: expose ? error?.code : undefined,
    // D661 (D1): el 400 que antes daba el validador traía `message`; una tienda publicada que sólo lee ese campo lo sigue leyendo.
    message: error?.conMensajeDelValidador === true ? error.message : undefined,
    error: expose ? error.message : fallback,
    details: expose ? error?.details : undefined,
    // Codex r4: decisión DURABLE sobre la llave del pedido (`final()` en order.service): sólo con ella la tienda suelta un 404.
    final: error?.final === true ? true : undefined,
  })
}

/** GET /info */
export async function getInfo(req: Request, res: Response) {
  try {
    const venue = venueOf(req)
    const now = new Date()
    const [state, row, conCuenta] = await Promise.all([
      getAcceptingStatus(venue.id, now),
      prisma.venue.findUnique({
        where: { id: venue.id },
        select: {
          name: true,
          timezone: true,
          currency: true,
          logo: true,
          logoFull: true,
          primaryColor: true,
          secondaryColor: true,
          heroImageUrl: true,
          address: true,
          city: true,
          state: true,
          zipCode: true,
          phone: true,
        },
      }),
      // D16: si falla, la tienda no se cae: sale sin el campo y enseña «Entrar» como antes.
      cuentaConBeneficios(venue.id).catch((error: any) => {
        logger.warn('[OnlineOrdering] /info sin cuentaConBeneficios: no se pudo calcular', { venueId: venue.id, error: error?.message })
        return undefined
      }),
    ])
    // Fase 2: la tienda sólo anuncia tarjeta si el switch está prendido Y el comercio puede cobrar hoy.
    const cardOnline = await cardOnlineAvailable(state.config, prisma, venue.id)
    // Sin ningún medio de pago vivo (pagar al recoger apagado y la tarjeta ya no cobra) la tienda no puede recibir pedidos: no se
    // anuncia OPEN. Se calcula aquí y no en `getAcceptingStatus` (esa lectura está en el camino caliente de crear pedidos).
    const noPaymentMode = state.status === 'OPEN' && !state.config.acceptsPayAtPickup && !cardOnline
    const status = noPaymentMode ? 'PAUSED' : state.status
    const reason = noPaymentMode ? 'NO_PAYMENT_MODE' : state.reason
    // Pedir sin caja prendida (aditivo): `null` si la función no aplica a esta tienda (apagada, «Mi equipo» o sólo tarjeta); si aplica,
    // si ahora se ofrece «al llegar» y con qué ventana. La tienda la devuelve tal cual al pedir (`abrimosVisto`, `valeHastaVisto`).
    const admision = state.config.prepareOnArrival
      ? await admisionAlLlegar(state, venue.id, row?.timezone || 'America/Mexico_City', now)
      : null
    const alLlegar =
      !admision || (!admision.permitido && ['APAGADO', 'NO_NADIE', 'SIN_PAGO_EN_CAJA'].includes(admision.motivo))
        ? null
        : admision.permitido
          ? { permitido: true, abrimos: admision.abrimos?.toISOString() ?? null, valeHasta: admision.valeHasta.toISOString() }
          : { permitido: false, abrimos: null, valeHasta: null }
    // hz:be9ff982:D1 (aditivo y opcional): con la caja apagada, ¿se ofrece pagar con tarjeta al pedir? Con qué ventana. `paymentModes.cardOnline`
    // (la tarjeta de AHORA) no cambia: la tienda decide con las dos. Si la regla falla, la tienda no se cae: sale sin la oferta.
    // Lo que `/info` ya midió (la tarjeta de ahora y el contacto de la ficha) se le pasa a la regla: no se lee dos veces ni puede discrepar.
    const contact = buildVenueContact(row ?? {})
    const tarjeta = await tarjetaAlLlegar(state, venue.id, row?.timezone || 'America/Mexico_City', now, prisma, {
      cardOnlineAhora: cardOnline,
      contacto: contact,
    }).catch((error: any) => {
      logger.warn('[OnlineOrdering] /info sin tarjetaAlLlegar: no se pudo calcular', { venueId: venue.id, error: error?.message })
      return null
    })
    const tarjetaAlLlegarInfo = tarjeta?.permitido
      ? { valeHasta: tarjeta.valeHasta.toISOString(), abrimos: tarjeta.abrimos?.toISOString() ?? null }
      : null
    return res.json({
      success: true,
      data: {
        venue: { slug: venue.slug, name: row?.name ?? null, timezone: row?.timezone ?? null, currency: row?.currency ?? 'MXN' },
        brand: {
          logo: row?.logo ?? null,
          logoFull: row?.logoFull ?? null,
          primaryColor: row?.primaryColor ?? null,
          secondaryColor: row?.secondaryColor ?? null,
          // Tienda rediseñada (aditivo): la misma `Venue.heroImageUrl` de la página de reservas; sin foto, null.
          heroImageUrl: row?.heroImageUrl ?? null,
        },
        status,
        reason,
        // S2: la pausa de 15/30/60 min de la bandeja y la del gerente comparten `reason`; la hora sólo se anuncia en la primera
        // (la del gerente no termina sola) y mientras siga vigente. La tienda dice «Volvemos a recibir pedidos a las HH:MM».
        pausedUntil:
          state.status === 'PAUSED' &&
          state.reason === 'MANUAL_PAUSE' &&
          !state.config.manualPause &&
          // D662 parte 2: pausada sola no termina con la hora (sólo con «Reanudar»): no se anuncia «volvemos a las HH:MM».
          !state.autoPausedAt &&
          state.config.pausedUntil &&
          new Date(state.config.pausedUntil) > new Date()
            ? state.config.pausedUntil
            : null,
        hours: state.config.hours,
        // T8 (aditivos): el modo de la tienda («Nadie» = false) y a qué hora cierra la franja vigente (ISO; null sin horario o fuera de él).
        requiresAcceptance: state.config.requiresAcceptance !== false,
        closesAt: closesAt(state.config.hours, new Date(), row?.timezone || 'America/Mexico_City')?.toISOString() ?? null,
        paymentModes: { payAtPickup: state.config.acceptsPayAtPickup, cardOnline },
        // D661 (aditivo): ¿el negocio puede devolver como saldo a favor? Con él (y una cuenta con teléfono) la tienda avisa antes de
        // pagar «si cancelas o no recoges, te queda como saldo a favor»; sin él, «el negocio decide cómo devolverte».
        storeCredit: storeCreditAvailable(),
        minOrderAmount: state.config.minOrderAmount,
        estimatedPrepMinutes: state.config.defaultPrepMinutes,
        acceptTimeoutMinutes: ACCEPT_TIMEOUT_MINUTES,
        // 1b: a quién y dónde reclamar (LFPC 76 Bis) y su aviso integral (LFPDPPP). La ruta es relativa al API público
        // (`GET /api/v1/public/venues/:venueId/privacy-notice`); la tienda le antepone su base.
        contact,
        privacyNoticePath: `/venues/${venue.id}/privacy-notice`,
        // D16 (aditivo): `false` = ninguna clienta tiene nada de cuenta aquí ⇒ la tienda no invita a «Entrar»; sin el campo, como antes.
        ...(conCuenta === undefined ? {} : { cuentaConBeneficios: conCuenta }),
        alLlegar,
        tarjetaAlLlegar: tarjetaAlLlegarInfo,
      },
    })
  } catch (error) {
    return fail(res, error, 'No se pudo cargar la información de la tienda')
  }
}

/** Shake al salir (hz:a5bfc2b4:D1): la clienta de la sesión, o 401. */
function clientaParaSuSalida(req: Request): string {
  const customerId = clientaDeLaSesion((req as any).customerAuth as CustomerAuthContext | null)
  if (!customerId) throw new UnauthorizedError('Entra a tu cuenta para pedir algo para tu salida.', 'CUSTOMER_AUTH_REQUIRED')
  return customerId
}
/** A qué hora termina la clase de esa reserva, si es de la clienta de la sesión (401 sin sesión; 404 si no es suya). */
const horaDeSuSalida = async (req: Request, confirmationCode: string): Promise<Date> =>
  (await leerSuSalida(prisma, { venueId: venueOf(req).id, customerId: clientaParaSuSalida(req), confirmationCode })).salida

/**
 * GET /menu — la carta es un objeto COMPARTIDO de la caché (60 s): se responde tal cual, nunca se modifica aquí. Con `?salida=`, la de la
 * hora en que ella sale de su clase (sin caché) y, en `salida`, cuál es: la tienda la compara con la de su oferta (hz:a5bfc2b4:D1).
 */
export async function getMenu(req: Request, res: Response) {
  try {
    const venueId = venueOf(req).id
    const codigo = req.query.salida as string | undefined
    if (!codigo) return res.json({ success: true, data: await getPublicMenu(venueId) })
    const aLas = await horaDeSuSalida(req, codigo)
    const carta = await getPublicMenu(venueId, new Date(), { aLas })
    return res.json({ success: true, data: { ...carta, salida: aLas.toISOString() } })
  } catch (error) {
    return fail(res, error, 'No se pudo cargar el menú')
  }
}

/**
 * POST /quote — S10: con sesión de la clienta, además sus beneficios (`req.body.beneficios` = lo que eligió usar). Con `salidaCodigo`
 * (hz:a5bfc2b4:D1), lo que se vende a la hora de su salida; con `usarPaquetes`, lo que ya pagó con su paquete sale en $0.
 */
export async function postQuote(req: Request, res: Response) {
  try {
    const auth = (req as any).customerAuth as CustomerAuthContext | null
    const codigo = req.body.salidaCodigo as string | undefined
    // S11 (E11): la MISMA regla de quién es la clienta que al crear el folio.
    const q = await cotizarConBeneficios(venueOf(req).id, req.body.items, {
      customerId: clientaDeLaSesion(auth),
      eleccion: req.body.beneficios ?? null,
      usarPaquetes: req.body.usarPaquetes,
      ...(codigo ? { now: await horaDeSuSalida(req, codigo) } : {}),
    })
    return res.json({ success: true, data: toPublicQuote(q) })
  } catch (error) {
    return fail(res, error, 'No se pudo calcular tu pedido')
  }
}

/** GET /salida/:codigo — shake al salir (hz:a5bfc2b4:D1): sólo para la clienta de la sesión y su reserva. */
export async function getSalida(req: Request, res: Response) {
  try {
    const customerId = clientaParaSuSalida(req)
    const o = await ofertaPublicaDeSalida({ venueId: venueOf(req).id, codigo: req.params.codigo, customerId, now: new Date() })
    return res.json({ success: true, data: ofertaParaLaTienda(o) })
  } catch (error) {
    return fail(res, error, 'No se pudo consultar tu reserva')
  }
}

/** La `Idempotency-Key` de la solicitud, o `null` si no viene o no tiene la forma de una. */
const llaveDe = (req: Request) => {
  const key = (req.header('Idempotency-Key') ?? '').trim()
  return IDEMPOTENCY_KEY.test(key) ? key : null
}
const faltaLaLlave = (res: Response) =>
  res.status(400).json({
    success: false,
    code: 'IDEMPOTENCY_KEY_REQUIRED',
    error: 'Falta la llave de idempotencia (cabecera Idempotency-Key, de 32 a 64 caracteres).',
  })

/** POST /orders — `Idempotency-Key` obligatoria (32–64) y `expectedTotal`; 201 al crear, 200 si es una repetición. */
export async function postOrder(req: Request, res: Response) {
  try {
    const venue = venueOf(req)
    const key = llaveDe(req)
    if (!key) return faltaLaLlave(res)

    const body = req.body as {
      items: any[]
      paymentMode: 'PAY_AT_PICKUP' | 'CARD_ONLINE'
      expectedTotal: string
      customer: { name: string; phone?: string; email?: string }
      note?: string
      whatsappConsent?: boolean
      channel?: 'QR' | 'LINK'
      beneficios?: EleccionDeBeneficios
      modalidad?: 'AL_LLEGAR' | 'AHORA'
      abrimosVisto?: string | null
      valeHastaVisto?: string
      salidaCodigo?: string
      salidaVista?: string
    }
    // P1-06: negocio operativo y plan sólo para un pedido NUEVO; su rechazo se decide después de buscar la repetición.
    const opts = { assertCanCreate: () => assertOperationalVenue(venue.id).then(() => assertOrderingPlan(venue.id)) }
    // R6/H1: el cliente y el teléfono PROBADO salen de la sesión, nunca del cuerpo. S11 (E11): la MISMA regla que cotizar.
    const auth = (req as any).customerAuth as CustomerAuthContext | null

    // Fase 2: con tarjeta no se pide OTP (la tarjeta apartada respalda el pedido): borrador + página de pago de Stripe.
    if (body.paymentMode === 'CARD_ONLINE') {
      const draft = await createCardOnlineDraft(
        {
          venueId: venue.id,
          venueSlug: venue.slug,
          idempotencyKey: key,
          items: body.items,
          expectedTotal: body.expectedTotal,
          // D661 (r1 #12): el teléfono lo decide el servicio según el modo («Mi equipo» lo exige; «Nadie» usa el de la sesión).
          // R29: el borrador de tarjeta no guarda canal.
          customer: { name: body.customer.name, phone: body.customer.phone ?? null, email: body.customer.email ?? null },
          note: body.note ?? null,
          whatsappConsent: body.whatsappConsent === true,
          // S11: en «Mi equipo» la clienta cuenta si su teléfono probado es el del pedido; en «Nadie» (D661) es la de la sesión, que
          // la tarjeta exige. Lo decide el servicio; con ella, sus beneficios.
          customerId: clientaDeLaSesion(auth),
          verifiedPhone: auth?.verifiedPhone ?? null,
          beneficios: body.beneficios ?? null,
          // Codex C5: `AHORA`, nada (la tienda vieja) o «al llegar» con la ventana que vio (hz:be9ff982:D1).
          modalidad: body.modalidad,
          abrimosVisto: body.abrimosVisto,
          valeHastaVisto: body.valeHastaVisto,
        },
        opts,
      )
      return res.status(draft.replay ? 200 : 201).json({ success: true, data: draft })
    }

    // En «Mi equipo» el servicio exige que el teléfono del pedido sea el probado (sin sesión, 401 PHONE_VERIFICATION_REQUIRED); en
    // «Nadie» basta el nombre y, con una sesión que probó algún contacto, el folio nace con su clienta (S11) o anónimo (T7).

    const result = await createOnlineOrder(
      {
        venueId: venue.id,
        idempotencyKey: key,
        items: body.items,
        paymentMode: 'PAY_AT_PICKUP',
        expectedTotal: body.expectedTotal,
        customer: { name: body.customer.name, phone: body.customer.phone ?? null, email: body.customer.email ?? null },
        customerId: clientaDeLaSesion(auth),
        verifiedPhone: auth?.verifiedPhone ?? null,
        beneficios: body.beneficios ?? null,
        channel: body.channel ?? null,
        note: body.note ?? null,
        whatsappConsent: body.whatsappConsent === true,
        modalidad: body.modalidad,
        abrimosVisto: body.abrimosVisto,
        valeHastaVisto: body.valeHastaVisto,
        salidaCodigo: body.salidaCodigo,
        salidaVista: body.salidaVista,
      },
      opts,
    )
    return res.status(result.replay ? 200 : 201).json({ success: true, data: result })
  } catch (error) {
    return fail(res, error, 'No se pudo crear tu pedido')
  }
}

/** POST /orders/resolve — hz:16b4e757:D4: cómo terminó el pedido de esa `Idempotency-Key`; si no se creó, queda cerrada para siempre. */
export async function postResolve(req: Request, res: Response) {
  try {
    const key = llaveDe(req)
    if (!key) return faltaLaLlave(res)
    return res.json({ success: true, data: await resolverLlave(venueOf(req).id, key) })
  } catch (error) {
    return fail(res, error, 'No se pudo comprobar tu pedido')
  }
}

/** GET /orders/:trackingToken */
export async function getOrder(req: Request, res: Response) {
  try {
    // El token vale sólo dentro del venue de la URL; el venueId interno nunca sale. Sin cuenta, el pedido guardado (pedir sin caja).
    const seguimiento = await seguimientoPorToken(venueOf(req).id, req.params.trackingToken)
    if (!seguimiento) return res.status(404).json({ success: false, code: 'ORDER_NOT_FOUND', error: 'No encontramos ese pedido.' })
    if ('guardado' in seguimiento) return res.json({ success: true, data: { guardado: seguimiento.guardado } })
    const { venueId: _venueId, ...publicData } = seguimiento.hoy
    return res.json({ success: true, data: publicData })
  } catch (error) {
    return fail(res, error, 'No se pudo consultar tu pedido')
  }
}

/** POST /orders/:trackingToken/abandon-payment — S5: regresó de Stripe sin pagar. Nunca cancela; responde el seguimiento. */
export async function postAbandonPayment(req: Request, res: Response) {
  try {
    const tracking = await abandonCardPayment({ venueId: venueOf(req).id, trackingToken: req.params.trackingToken })
    if (!tracking) return res.status(404).json({ success: false, code: 'ORDER_NOT_FOUND', error: 'No encontramos ese pedido.' })
    const { venueId: _venueId, ...publicData } = tracking
    return res.json({ success: true, data: publicData })
  } catch (error) {
    return fail(res, error, 'No se pudo actualizar tu pago')
  }
}

/** POST /orders/:trackingToken/cancel */
export async function postCancel(req: Request, res: Response) {
  try {
    // Primero la cuenta (lo de hoy); sin cuenta, el pedido guardado. Un guardado responde su seguimiento con 200 (también vencido).
    const c = await cancelarDesdeSeguimiento(venueOf(req).id, req.params.trackingToken)
    if ('guardado' in c) return res.json({ success: true, data: { guardado: c.guardado } })
    const r = c.hoy
    if (r.outcome === 'OK') return res.json({ success: true, data: { status: r.status } })
    if (r.outcome === 'STALE') {
      return res.status(409).json({
        success: false,
        code: 'ORDER_STATE_CHANGED',
        status: r.status,
        error: 'Tu pedido ya no está por aceptar, así que no se puede cancelar desde aquí. Revisa su estado o llama al negocio.',
      })
    }
    if (r.outcome === 'HAS_PAYMENTS') {
      return res.status(409).json({
        success: false,
        code: 'ORDER_HAS_PAYMENTS',
        error: 'Tu pedido ya tiene un cobro en curso o registrado. Para cancelarlo, llama al negocio.',
      })
    }
    if (r.outcome === 'NOT_FOUND') {
      return res.status(404).json({ success: false, code: 'ORDER_NOT_FOUND', error: 'No encontramos ese pedido.' })
    }
    if (r.outcome === 'CONFIRMING_PAYMENT') {
      return res.status(409).json({
        success: false,
        code: 'ONLINE_ORDER_CONFIRMING_PAYMENT',
        error: 'Confirmando el pago con el banco. Espera unos segundos.',
      })
    }
    // Un desenlace que cancelar no debería dar (p. ej. PAYMENT_REQUIRED) es un 500, nunca «no encontramos ese pedido».
    throw new Error(`Desenlace inesperado al cancelar un pedido en línea: ${r.outcome}`)
  } catch (error) {
    return fail(res, error, 'No se pudo cancelar tu pedido')
  }
}
