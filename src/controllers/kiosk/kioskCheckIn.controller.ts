/**
 * Fase 5 del kiosco — HTTP del reto de check-in.
 *
 * Dos caras del mismo mecanismo:
 *
 *   · el APARATO (TPV) pide un reto y luego pregunta "¿ya lo resolvió alguien?";
 *   · el TELÉFONO del cliente lo consume con SU sesión, desde el widget.
 *
 * El aparato nunca ve quién fue. Es lo que permite poner esto en una pantalla que mira
 * la fila entera.
 */

import { NextFunction, Request, Response } from 'express'
import { z } from 'zod'

import {
  CHALLENGE_TTL_SECONDS,
  CHECK_IN_NOT_FOUND,
  checkInByIdentifier,
  consumeKioskCheckInChallenge,
  createKioskCheckInChallenge,
  getKioskCheckInChallengeStatus,
  getKioskRoster,
  kioskCheckInReservation,
} from '@/services/reservation/kioskCheckIn.service'
import { BadRequestError, NotFoundError, UnauthorizedError } from '@/errors/AppError'
import { paqueteMostradoSchema } from '@/schemas/dashboard/creditPack.schema'
import { kioscoConCodigo } from '@/services/reservation/kioskCapacidad'
import { consumeKioskQr, issueKioskQrKey } from '@/services/reservation/kioskQr.service'
import { codigoRequerido, confirmKioskCode, estadoDelCodigo, requestKioskCode } from '@/services/reservation/kioskCheckInCode.service'
import { createKioskPackCheckout, getAvailablePacks, getKioskPackCheckoutStatus } from '@/services/dashboard/creditPack.public.service'
import { canVenueChargeOnline } from '@/services/payments/ecommerceCapability'
import { checarCoachEnKiosco, DemasiadosIntentosError } from '@/services/mobile/kioskCoachClock.service'

/** Nada de esto se cachea, y el secreto no debe viajar en un `Referer`. */
function harden(res: Response) {
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('Referrer-Policy', 'no-referrer')
}

/**
 * El local sale del token de la terminal (carril TPV) o de la ruta (carril móvil, que es
 * por donde entra avoqado-android: el kiosco corre con la sesión que la app ya tiene).
 * Cuando vienen los dos, tienen que coincidir — un token de un local no opera otro.
 */
function resolveVenueId(req: Request): string {
  const fromToken = req.authContext?.venueId
  const fromRoute = req.params.venueId
  if (fromRoute && fromToken && fromRoute !== fromToken) {
    throw new UnauthorizedError('Tu sesión es de otra sucursal', 'CUSTOMER_TOKEN_VENUE_MISMATCH')
  }
  const venueId = fromRoute || fromToken
  if (!venueId) throw new UnauthorizedError('Sesión sin sucursal')
  return venueId
}

/** POST /api/v1/tpv/kiosk/challenge */
export async function createChallenge(req: Request, res: Response, next: NextFunction) {
  try {
    harden(res)
    const venueId = resolveVenueId(req)
    const stationKey = String(req.body?.stationKey ?? 'B').slice(0, 8)
    const kioskSessionId = String(req.body?.kioskSessionId ?? '').slice(0, 64)
    if (!kioskSessionId) throw new BadRequestError('kioskSessionId es requerido')

    const out = await createKioskCheckInChallenge({
      venueId,
      terminalId: req.authContext?.terminalSerialNumber ?? null,
      stationKey,
      kioskSessionId,
      now: new Date(),
    })

    res.status(201).json({
      challengeId: out.id,
      secret: out.secret,
      expiresAt: out.expiresAt,
      ttlSeconds: CHALLENGE_TTL_SECONDS,
    })
  } catch (error) {
    next(error)
  }
}

/** GET /api/v1/tpv/kiosk/challenge/:challengeId — sondeo SIN PII. */
export async function getChallenge(req: Request, res: Response, next: NextFunction) {
  try {
    harden(res)
    const venueId = resolveVenueId(req)
    const out = await getKioskCheckInChallengeStatus({
      venueId,
      challengeId: req.params.challengeId,
      now: new Date(),
    })
    res.json(out)
  } catch (error) {
    next(error)
  }
}

// Los dos juntos o ninguno: vacío = tecleado en vivo; con ellos = guardado sin red y mandado después.
const queuedPhoneBody = z
  .object({
    occurredAt: z.string({ invalid_type_error: 'Hora inválida' }).datetime({ message: 'Hora inválida' }),
    opId: z.string({ invalid_type_error: 'Operación inválida' }).min(8, 'Operación inválida').max(64, 'Operación inválida'),
  })
  .partial()
  .refine(b => !b.occurredAt === !b.opId, 'Manda occurredAt y opId juntos')

/**
 * POST /api/v1/tpv/kiosk/check-in-by-code  (D9)
 *
 * El respaldo de "no aparezco en la lista": se teclea el TELÉFONO (o el código de
 * confirmación) en el propio kiosco. Lo protege un límite de intentos DURABLE por terminal, cara, IP y
 * reserva — y una respuesta genérica, para que no se pueda usar como buscador de códigos.
 */
export async function checkInByCode(req: Request, res: Response, next: NextFunction) {
  try {
    harden(res)
    const venueId = resolveVenueId(req)
    // hz:d46b99a0: la app nueva llega con el código que le mandamos; teclear el teléfono ya no registra. Su cola vieja se
    // reproduce SIN el encabezado y sigue como hoy.
    if (kioscoConCodigo(req.headers)) throw codigoRequerido()
    // Se acepta `identifier` (teléfono o código); `code` sigue funcionando por si algún
    // cliente ya lo manda así — quitar un campo de una API rompe versiones viejas.
    const identifier = String(req.body?.identifier ?? req.body?.code ?? '').trim()
    if (!identifier) throw new BadRequestError('identifier es requerido')
    // Asistencia verificada (D-D): la cola sin red del kiosco manda la hora en que se tecleó y el id de su fila.
    const cola = queuedPhoneBody.safeParse(req.body ?? {})
    if (!cola.success) throw new BadRequestError(cola.error.issues[0]?.message ?? 'Solicitud incorrecta')

    const out = await checkInByIdentifier({
      venueId,
      terminalId: req.authContext?.terminalSerialNumber ?? null,
      stationKey: String(req.body?.stationKey ?? 'B').slice(0, 8),
      identifier,
      now: new Date(),
      ip: req.ip,
      ...(cola.data.occurredAt ? { occurredAt: new Date(cola.data.occurredAt) } : {}),
      ...(cola.data.opId ? { opId: cola.data.opId } : {}),
    })
    res.json(out)
  } catch (error) {
    next(error)
  }
}

// Sin `.cuid()`: puede haber ids viejos con otro formato y un 400 falso dejaría la lista vacía.
const rosterQuery = z
  .object({
    classSessionId: z.string().min(1).max(64).optional(),
    cursor: z.string().min(1).max(64).optional(),
  })
  .refine(q => !q.cursor || q.classSessionId, 'cursor sin classSessionId')

/**
 * GET /api/v1/mobile/venues/:venueId/kiosk/roster  (0.e)
 *
 * La clase del kiosco ahora mismo. Sin `from/to`: la ventana la calcula el servidor (un rango del
 * aparato sólo podría ampliarla). `closesAt`/`closesInMs` son para la cola sin red del aparato.
 */
export async function kioskRoster(req: Request, res: Response, next: NextFunction) {
  try {
    harden(res)
    const venueId = resolveVenueId(req)
    const q = rosterQuery.safeParse(req.query)
    if (!q.success) throw new BadRequestError('Solicitud incorrecta')
    res.json({
      roster: await getKioskRoster({ venueId, now: new Date(), conNombres: kioscoConCodigo(req.headers), ...q.data }),
    })
  } catch (error) {
    next(error)
  }
}

// Los dos o ninguno: vacío = toque en vivo; con ellos = toque guardado sin red (hora = closesAt − msBeforeClose).
const reservationCheckInBody = z
  .object({
    closesAt: z.string({ invalid_type_error: 'Hora de cierre inválida' }).datetime({ message: 'Hora de cierre inválida' }),
    // Tope de 24 h: un número enorme volvería inválida la hora del toque (y un 500 en vez de un 400).
    msBeforeClose: z
      .number({ invalid_type_error: 'Tiempo inválido' })
      .int('Tiempo inválido')
      .positive('Tiempo inválido')
      .max(24 * 60 * 60_000, 'Tiempo fuera de rango'),
  })
  .partial()
  .refine(b => !b.closesAt === !b.msBeforeClose, 'Manda closesAt y msBeforeClose juntos')

/** hz:d46b99a0 · Codex r4 #3: la clase que la D3 enseña; si la reserva ya está en otra, 409 KIOSK_CLASS_CHANGED. */
const claseVisible = z
  .string({ required_error: 'Falta la clase', invalid_type_error: 'Clase inválida' })
  .min(1, 'Falta la clase')
  .max(64, 'Clase inválida')

// hz:d46b99a0 — la llegada con el código (app nueva). `attemptId` lo genera el aparato y se repite igual en cada reintento.
const codeConfirmBody = z.object({
  code: z.string({ required_error: 'Falta el código', invalid_type_error: 'Código inválido' }).regex(/^\d{2}$/, 'El código son 2 dígitos'),
  attemptId: z
    .string({ required_error: 'Falta el intento', invalid_type_error: 'Intento inválido' })
    .min(8, 'Intento inválido')
    .max(64, 'Intento inválido'),
  classSessionId: claseVisible,
})
const codeRequestBody = z.object({ classSessionId: claseVisible })

function exigirAppConCodigo(req: Request) {
  if (!kioscoConCodigo(req.headers)) {
    throw new BadRequestError('Esta versión del kiosco no pide códigos de llegada', 'KIOSK_CAPABILITY_REQUIRED')
  }
}

/**
 * POST /api/v1/mobile/venues/:venueId/kiosk/reservations/:reservationId/check-in  (0.e)
 *
 * body opcional `{ closesAt, msBeforeClose }` → `{ reservationId, orderId, correction? }`. Apps viejas y su cola: el código NO
 * se confirma aquí (Codex r4 #1: un SERVIDOR anterior tiraba `code` y registraba por nombre). Con `x-kiosk-capabilities`:
 * 409 KIOSK_CODE_REQUIRED (la app nueva confirma en `…/code/confirm`).
 * `correction: { id, pending }` (D4, opcional): el SERVIDOR corrigió un «No asistió» con este toque, o la reserva ya
 * tiene esa corrección sin resolver (repetición). Las apps viejas lo ignoran.
 * 422 CHECK_IN_OUTSIDE_WINDOW · 422 CHECK_IN_TOO_OLD · 409 RESERVATION_NOT_CHECKINABLE.
 */
export async function kioskReservationCheckIn(req: Request, res: Response, next: NextFunction) {
  try {
    harden(res)
    const venueId = resolveVenueId(req)
    // La app nueva no registra por nombre sin código; su cola vieja (sin el encabezado) sigue como hoy.
    if (kioscoConCodigo(req.headers)) {
      const estado = await estadoDelCodigo(venueId, req.params.reservationId)
      if (!estado) throw new NotFoundError('No encontramos esa reservación lista para registrar su llegada', CHECK_IN_NOT_FOUND)
      throw codigoRequerido(estado)
    }
    const parsed = reservationCheckInBody.safeParse(req.body ?? {})
    if (!parsed.success) throw new BadRequestError(parsed.error.issues[0]?.message ?? 'Solicitud incorrecta')
    const { closesAt, msBeforeClose } = parsed.data

    const out = await kioskCheckInReservation({
      venueId,
      reservationId: req.params.reservationId,
      now: new Date(),
      tapped: closesAt && msBeforeClose ? { closesAt: new Date(closesAt), msBeforeClose } : undefined,
      byStaffId: req.authContext?.userId ?? null,
    })
    res.json(out)
  } catch (error) {
    next(error)
  }
}

/**
 * POST /api/v1/mobile/venues/:venueId/kiosk/reservations/:reservationId/code  (hz:d46b99a0)
 *
 * Pedir (o «Reenviar») el código de llegada. body `{ classSessionId }` (la clase que enseña la D3; sin ella, 400) → 200
 * `KioskCodeRequestResult` (`reused` trae `retryInSeconds`). Sólo la app nueva del kiosco (`x-kiosk-capabilities:
 * checkin-code-v1`); sin el encabezado, 400 `KIOSK_CAPABILITY_REQUIRED`.
 * 404 CHECK_IN_NOT_FOUND · 409 RESERVATION_NOT_CHECKINABLE | KIOSK_CLASS_CHANGED · 422 CHECK_IN_OUTSIDE_WINDOW · 429.
 */
export async function kioskReservationCode(req: Request, res: Response, next: NextFunction) {
  try {
    harden(res)
    const venueId = resolveVenueId(req)
    exigirAppConCodigo(req)
    const parsed = codeRequestBody.safeParse(req.body ?? {})
    if (!parsed.success) throw new BadRequestError(parsed.error.issues[0]?.message ?? 'Solicitud incorrecta')
    const aparato = (req.header('x-device-id') ?? '').trim().slice(0, 100)
    // Contador propio (`codigo-ip:`): no comparte el de 30/min de la búsqueda por teléfono (`ip:`).
    const scopes = [...(req.ip ? [`codigo-ip:${req.ip}`] : []), ...(aparato ? [`aparato:${aparato}`] : [])]
    res.json(
      await requestKioskCode({
        venueId,
        reservationId: req.params.reservationId,
        classSessionId: parsed.data.classSessionId,
        now: new Date(),
        scopes,
      }),
    )
  } catch (error) {
    next(error)
  }
}

/**
 * POST /api/v1/mobile/venues/:venueId/kiosk/reservations/:reservationId/code/confirm  (hz:d46b99a0, Codex r4 #1)
 *
 * La llegada con el código, en su PROPIA ruta: un SERVIDOR que no la conoce contesta 404 en vez de registrar por nombre.
 * body `{ attemptId, code: "07", classSessionId }` → `{ reservationId, orderId, outcome, method, checkedInNow, attemptsLeft,
 * display, arrivedCount, expectedCount }`. Sólo la app nueva (sin el encabezado, 400 KIOSK_CAPABILITY_REQUIRED).
 * 400 · 404 CHECK_IN_NOT_FOUND · 422 KIOSK_CODE_WRONG | CHECK_IN_OUTSIDE_WINDOW · 409 KIOSK_CODE_LOCKED |
 * KIOSK_CODE_CONTACT_CHANGED | KIOSK_CODE_NOT_SENT | KIOSK_CLASS_CHANGED | RESERVATION_NOT_CHECKINABLE. Los del código llevan
 * `details: { attemptsLeft, checkedInNow }`.
 */
export async function kioskReservationCodeConfirm(req: Request, res: Response, next: NextFunction) {
  try {
    harden(res)
    const venueId = resolveVenueId(req)
    exigirAppConCodigo(req)
    const parsed = codeConfirmBody.safeParse(req.body ?? {})
    if (!parsed.success) throw new BadRequestError(parsed.error.issues[0]?.message ?? 'Solicitud incorrecta')
    res.json(await confirmKioskCode({ venueId, reservationId: req.params.reservationId, ...parsed.data, now: new Date() }))
  } catch (error) {
    next(error)
  }
}

/**
 * POST /api/v1/public/venues/:venueSlug/customer/checkin/:challengeId
 *
 * Desde el teléfono del cliente, con SU sesión. El secreto va en el BODY —nunca en la
 * ruta ni en la query— porque esos sí quedan en logs y en el historial del navegador.
 */
export async function consumeChallenge(req: Request, res: Response, next: NextFunction) {
  try {
    harden(res)
    const auth = (req as any).customerAuth as { customerId: string; venueId: string } | null
    const venue = (req as any).publicVenue as { id: string } | undefined
    if (!auth) throw new UnauthorizedError('Inicia sesión para registrar tu llegada', 'CUSTOMER_AUTH_REQUIRED')
    if (!venue) throw new BadRequestError('Local no resuelto')

    // El middleware ya compara token ↔ venue; esto es el cinturón del cinturón.
    if (auth.venueId !== venue.id) {
      throw new UnauthorizedError('Tu sesión es de otra sucursal', 'CUSTOMER_TOKEN_VENUE_MISMATCH')
    }

    const secret = String(req.body?.secret ?? '')
    if (!secret) throw new BadRequestError('secret es requerido')

    const out = await consumeKioskCheckInChallenge({
      venueId: venue.id,
      challengeId: req.params.challengeId,
      secret,
      customerId: auth.customerId,
      sesion: { tipo: (auth as any).tipo, contactos: (auth as any).contactos ?? [] },
      now: new Date(),
      ip: req.ip,
    })
    res.json(out)
  } catch (error) {
    next(error)
  }
}

/**
 * GET /api/v1/mobile/venues/:venueId/kiosk/packs
 *
 * Los paquetes que el kiosco puede ofrecer. Precio de CATÁLOGO, sin excepción: el kiosco
 * no elige cuánto cobrar, y eso es lo que hace que un cobro sin PIN de empleado sea
 * seguro. (Decisión del founder: el autoservicio NO pide PIN — un kiosco que lo pide no
 * es un kiosco. La frontera no es "dinero sí/no", es quién decide el monto.)
 */
export async function kioskPacks(req: Request, res: Response, next: NextFunction) {
  try {
    harden(res)
    const venueId = resolveVenueId(req)

    // 🔴 Si el negocio no puede cobrar en línea, NO se ofrecen paquetes.
    //
    // El kiosco no debe presentar un camino que no puede terminar: el cliente elegiría un
    // paquete, esperaría el QR y se toparía con un error después de haber decidido comprar.
    // Es peor que no ofrecerlo. Se vio en la D3 con un venue sin Stripe conectado.
    //
    // `canSellOnline` viaja aparte del arreglo vacío para que la app pueda distinguir
    // "este negocio no vende paquetes" de "no puede cobrarlos todavía" — el segundo es un
    // pendiente de configuración del negocio, no una ausencia deliberada.
    const canSellOnline = await canVenueChargeOnline(venueId)
    const packs = canSellOnline ? await getAvailablePacks(venueId) : []
    res.json({ packs, canSellOnline })
  } catch (error) {
    next(error)
  }
}

const packCheckoutBody = z.object({
  packId: z.string().min(1, 'Elige un paquete'),
  // E.164 (máx. 15 dígitos con la lada). El kiosco compone «+<lada><número>»: 10 dígitos con +52 o +1, de 8 en
  // adelante con otra lada (Cuba: +53 y 8 dígitos = 10 en total).
  // 🔴 Al menos 11 dígitos: «+» + 10 lo lee `@/utils/phone` como celular mexicano mal guardado, y «+49 20123456» caería
  // en la ficha de «+52 4920123456» (Codex r2, D3). El kiosco ya no deja mandar uno así.
  phone: z.string().regex(/^\+\d{11,15}$/, 'Escribe tu teléfono completo'),
  // Lo que el kiosco enseñó; opcional (apps viejas). Si cambió en el catálogo, el servicio contesta «El paquete cambió».
  // hz:79185340:D6: el mismo esquema que la página de reservas, con `startsOnFirstClass` opcional.
  shown: paqueteMostradoSchema.optional(),
})

/**
 * POST /api/v1/mobile/venues/:venueId/kiosk/pack-checkout · body `{ packId, phone }`
 *
 * Devuelve `{ url, sessionId, expiresAt }`: la URL se enseña como QR y `sessionId` sirve para
 * preguntar si ya se pagó.
 *
 * 🔴 El cliente paga en SU teléfono, no en la pantalla del kiosco. Es lo que dice el spec
 * ("CreditPack → PAX o Stripe Checkout como QR") y resuelve dos cosas de una:
 *   · nadie mete su tarjeta en un aparato compartido de la entrada; y
 *   · reutiliza el carril de pago en línea que YA existe y ya está probado, en vez de
 *     estrenar código nuevo en el camino del dinero.
 * El teléfono es para que las clases caigan a SU nombre (D3: sin contacto, Stripe cobraba y el
 * webhook no podía entregar). La respuesta no dice nada de la ficha encontrada.
 */
export async function kioskPackCheckout(req: Request, res: Response, next: NextFunction) {
  try {
    harden(res)
    const venueId = resolveVenueId(req)
    const parsed = packCheckoutBody.safeParse(req.body ?? {})
    if (!parsed.success) throw new BadRequestError(parsed.error.issues[0]?.message ?? 'Solicitud incorrecta')

    res.json(await createKioskPackCheckout({ venueId, packId: parsed.data.packId, phone: parsed.data.phone, shown: parsed.data.shown }))
  } catch (error) {
    next(error)
  }
}

/**
 * GET /api/v1/mobile/venues/:venueId/kiosk/pack-checkout/:sessionId/status
 *
 * El kiosco pregunta cada pocos segundos si ya se pagó. `PAID` sólo cuando las clases ya son
 * suyas (el webhook ya entregó); este sondeo nunca entrega nada.
 */
export async function kioskPackCheckoutStatus(req: Request, res: Response, next: NextFunction) {
  try {
    harden(res)
    const venueId = resolveVenueId(req)
    const sessionId = String(req.params.sessionId ?? '')
    if (!/^cs_[A-Za-z0-9_]+$/.test(sessionId)) throw new BadRequestError('Pago no encontrado')

    // `{ status }` como siempre; con PAID también `purchase` (el recibo, sin nombre ni correo).
    res.json(await getKioskPackCheckoutStatus({ venueId, sessionId }))
  } catch (error) {
    next(error)
  }
}

const coachClockBody = z.object({
  pin: z
    .string({ required_error: 'Escribe tu PIN', invalid_type_error: 'PIN inválido' })
    .regex(/^\d{4,10}$/, 'El PIN es de 4 a 10 dígitos'),
  actionId: z
    .string({ required_error: 'Falta el identificador del registro', invalid_type_error: 'Registro inválido' })
    .uuid('Registro inválido'),
})

/**
 * POST /api/v1/mobile/venues/:venueId/kiosk/coach-clock · body `{ pin, actionId }`
 *
 * Botón «Coach» de UN paso (contrato §1): el servidor decide entrada o salida y la aplica en el mismo toque.
 * 200 `{ result, firstName, at, staleStartedAt? }` · 422 PIN_INCORRECTO (nunca 401: tumbaría la sesión de la D3) ·
 * 429 `{ code: 'DEMASIADOS_INTENTOS', retryAfterSeconds }` · 409 PHOTO_REQUIRED · 400 cuerpo mal formado.
 */
export async function kioskCoachClock(req: Request, res: Response, next: NextFunction) {
  try {
    harden(res)
    const venueId = resolveVenueId(req)
    const parsed = coachClockBody.safeParse(req.body ?? {})
    if (!parsed.success) throw new BadRequestError(parsed.error.issues[0]?.message ?? 'Solicitud incorrecta')

    res.json(await checarCoachEnKiosco({ venueId, pin: parsed.data.pin, actionId: parsed.data.actionId }))
  } catch (error) {
    // La espera va ARRIBA del cuerpo (contrato §1): el manejador global la dejaría dentro de `details`.
    if (error instanceof DemasiadosIntentosError) {
      res.setHeader('Retry-After', String(error.retryAfterSeconds))
      return res.status(429).json({ code: error.code, message: error.message, retryAfterSeconds: error.retryAfterSeconds })
    }
    next(error)
  }
}

const qrKeyBody = z.object({
  deviceKey: z.string({ required_error: 'Falta el aparato' }).trim().min(8, 'Aparato inválido').max(128, 'Aparato inválido'),
})

/**
 * POST /api/v1/mobile/venues/:venueId/kiosk/qr-key · body `{ deviceKey }` → `{ keyId, secret, rotateSeconds }`
 *
 * Asistencia verificada: la llave con la que el kiosco firma su QR, una por aparato. El aparato la pide una vez con red
 * y la guarda; con ella pinta el QR aunque se caiga el internet. Pedir otra revoca la anterior del mismo aparato.
 */
export async function kioskQrKey(req: Request, res: Response, next: NextFunction) {
  try {
    harden(res)
    const venueId = resolveVenueId(req)
    const parsed = qrKeyBody.safeParse(req.body ?? {})
    if (!parsed.success) throw new BadRequestError(parsed.error.issues[0]?.message ?? 'Solicitud incorrecta')
    const out = await issueKioskQrKey({
      venueId,
      deviceKey: parsed.data.deviceKey,
      staffId: req.authContext?.userId ?? null,
      now: new Date(),
    })
    res.status(201).json(out)
  } catch (error) {
    next(error)
  }
}

const qrCheckInBody = z.object({
  keyId: z.string({ required_error: 'Código incompleto' }).min(1, 'Código incompleto').max(40, 'Código inválido'),
  ts: z
    .number({ required_error: 'Código incompleto', invalid_type_error: 'Código inválido' })
    .int('Código inválido')
    .positive('Código inválido'),
  sig: z.string({ required_error: 'Código incompleto' }).min(1, 'Código incompleto').max(100, 'Código inválido'),
})

/**
 * POST /api/v1/public/venues/:venueSlug/customer/checkin-qr · body `{ keyId, ts, sig }`
 *
 * Asistencia verificada: la alumna, desde SU celular y con SU sesión, presenta el QR que pinta el kiosco. Lo que va en
 * el QR viaja en el FRAGMENTO de la liga y aquí en el body, nunca en la ruta (logs, historial).
 */
export async function consumeQr(req: Request, res: Response, next: NextFunction) {
  try {
    harden(res)
    const auth = (req as any).customerAuth as { customerId: string; venueId: string; tipo: string; contactos?: any[] } | null
    const venue = (req as any).publicVenue as { id: string } | undefined
    if (!auth) throw new UnauthorizedError('Inicia sesión para registrar tu llegada', 'CUSTOMER_AUTH_REQUIRED')
    if (!venue) throw new BadRequestError('Local no resuelto')
    if (auth.venueId !== venue.id) throw new UnauthorizedError('Tu sesión es de otra sucursal', 'CUSTOMER_TOKEN_VENUE_MISMATCH')

    const parsed = qrCheckInBody.safeParse(req.body ?? {})
    if (!parsed.success) throw new BadRequestError(parsed.error.issues[0]?.message ?? 'Código inválido')

    res.json(
      await consumeKioskQr({
        venueId: venue.id,
        keyId: parsed.data.keyId,
        ts: parsed.data.ts,
        sig: parsed.data.sig,
        customerId: auth.customerId,
        sesion: { tipo: auth.tipo, contactos: auth.contactos ?? [] },
        now: new Date(),
        ip: req.ip,
      }),
    )
  } catch (error) {
    next(error)
  }
}
