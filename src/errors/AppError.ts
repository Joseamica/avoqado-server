// src/errors/AppError.ts
class AppError extends Error {
  public statusCode: number
  public isOperational: boolean
  public status: string // 'fail' or 'error'
  public code?: string // Error code for frontend detection (Stripe/GitHub pattern)
  public details?: unknown

  constructor(message: string, statusCode: number, isOperational: boolean = true, code?: string, details?: unknown) {
    super(message)
    this.statusCode = statusCode
    this.isOperational = isOperational
    this.code = code
    this.details = details
    // Adjusted status logic: 4xx is 'fail', 5xx is 'error'
    this.status = statusCode >= 400 && statusCode < 500 ? 'fail' : statusCode >= 500 && statusCode < 600 ? 'error' : 'error'

    // Mantener el stack trace adecuado para nuestra subclase de Error
    Object.setPrototypeOf(this, new.target.prototype) // Use new.target for correct prototype chain

    // Capturar el stack trace, excluyendo la llamada al constructor
    if (Error.captureStackTrace) {
      Error.captureStackTrace(this, this.constructor)
    }
  }
}

export class BadRequestError extends AppError {
  constructor(message: string = 'Solicitud incorrecta', code?: string, details?: unknown) {
    super(message, 400, true, code, details)
  }
}

export class NotFoundError extends AppError {
  // `code` y `details` son opcionales y llegaron después (Fase 5 del kiosco): era la única
  // de esta familia que no dejaba mandar un código legible por máquina, y el 404 genérico
  // del check-in necesita decir CHECK_IN_NOT_FOUND sin distinguirse de los demás 404.
  constructor(message: string = 'Recurso no encontrado', code?: string, details?: unknown) {
    super(message, 404, true, code, details)
  }
}

export class ConflictError extends AppError {
  constructor(message: string = 'Conflicto de recurso', code?: string, details?: unknown) {
    super(message, 409, true, code, details)
  }
}

export class UnauthorizedError extends AppError {
  constructor(message: string = 'No autorizado', code?: string) {
    super(message, 401, true, code)
  }
}

export class InternalServerError extends AppError {
  constructor(message: string = 'Error interno del servidor') {
    super(message, 500)
  }
}

/**
 * 503 — the request could not be served right now, but the SAME request is
 * expected to work on a retry. Use it for TRANSIENT infrastructure failures
 * (dropped DB connection, upstream blip), never for a business rejection.
 *
 * Exists because the alternative is worse than a wrong status code: a transient
 * DB error swallowed inside an authorization check reads to the user as
 * "you lost access" (real incident 2026-07-27, see verifyAccess.middleware.ts).
 * A 503 says "try again"; a 403 says "you are not allowed" — they must not be
 * interchangeable.
 */
export class ServiceUnavailableError extends AppError {
  constructor(message: string = 'Servicio no disponible temporalmente. Intenta de nuevo.', code?: string) {
    super(message, 503, true, code)
  }
}

/**
 * 502 — el proveedor de pagos NO contestó (timeout, red caída, 5xx del
 * gateway) DESPUÉS de que le mandamos la autorización: el cargo pudo haberse
 * aprobado del otro lado. Es la categoría opuesta a un rechazo definitivo
 * (declinada, fondos insuficientes → BadRequestError): aquí REINTENTAR puede
 * COBRAR DOS VECES. Quien atrape este error debe dejar la operación en su
 * estado "en curso" para reconciliación, nunca liberarla para reintento.
 */
export class PaymentOutcomeUnknownError extends AppError {
  constructor(message: string = 'No se pudo confirmar el resultado del cobro. No lo intentes de nuevo: verifica el estado del pago.') {
    super(message, 502, true, 'PAYMENT_OUTCOME_UNKNOWN')
  }
}

/**
 * El catálogo del SAT (ClaveProdServ / ClaveUnidad) no se pudo consultar. Dos causas
 * con DOS códigos distintos, porque el arreglo de cada una es distinto:
 *
 *  - `PROVIDER_ERROR` → **502**: Facturapi falló o rechazó la llamada. Reintentar puede servir.
 *  - `NO_KEY` → **400**: a este negocio le falta el emisor fiscal (o su llave de organización).
 *    Reintentar NO sirve: hay que configurar la facturación. Mismo criterio que la exportación
 *    de gastos (`accounting.export.controller.ts`), que responde 400 cuando falta el RFC —
 *    un 500, o una lista vacía, esconderían una causa que el usuario SÍ puede arreglar.
 *
 * Existe porque el controlador clasificaba por expresión regular sobre el texto del error
 * (`/facturapi|catalog/i`), y el mensaje real de Facturapi al rechazar una llave —
 * «La API key proporcionada no es válida» — no casa ninguna de las dos palabras: un fallo
 * del proveedor salía como 500 (incidente de producción, 2026-09-07). Quien sabe a quién
 * llamó es el servicio; la clasificación viaja desde ahí, no se adivina aquí.
 */
export class SatCatalogUnavailableError extends AppError {
  public readonly reason: 'NO_KEY' | 'PROVIDER_ERROR'

  constructor(reason: 'NO_KEY' | 'PROVIDER_ERROR', message: string) {
    super(message, reason === 'NO_KEY' ? 400 : 502, true, `SAT_CATALOG_${reason}`)
    this.reason = reason
  }
}

/**
 * 502 — un proveedor de delivery (Uber, etc.) no contestó a una consulta de LECTURA (p.ej.
 * "¿quién trae este pedido?"). Distinto de `PaymentOutcomeUnknownError`: aquí no hay dinero
 * en vuelo, así que reintentar es simplemente seguro — el 502 sólo dice "vuelve a intentar".
 */
export class ProviderUnavailableError extends AppError {
  constructor(message: string = 'El proveedor de delivery no contestó. Intenta de nuevo.') {
    super(message, 502, true, 'PROVIDER_UNAVAILABLE')
  }
}

// Consider re-adding other specific error classes if they were used elsewhere and are now missing:
export class AuthenticationError extends AppError {
  constructor(message: string = 'No autenticado', code?: string) {
    super(message, 401, true, code)
  }
}

export class ForbiddenError extends AppError {
  constructor(message: string = 'Acceso prohibido', code?: string) {
    super(message, 403, true, code)
  }
}

/**
 * hz:e0b12f00:D1: el servicio descubrió, con el importe que él calcula y bajo su candado, que un descuento manual deja en $0 lo
 * que queda de los productos sin que quien llama tenga `orders:comp`. El controlador lo convierte en el 403 canónico de
 * `checkPermission` (PIN de gerente incluido) con `conCortesiaSiRegala`; si sale suelto, es un 403 normal.
 */
export class RegaloSinPermisoError extends ForbiddenError {
  constructor() {
    super('No tienes permiso para dar cortesías', 'PERMISSION_DENIED')
  }
}

/**
 * D6 · B (hz:1d10e3f9:D6, «el escritor es el único juez»): quien escribe la venta (o la mesa) aplica un descuento de cuenta que pide
 * `discounts:apply` y no trae con qué: ni el permiso de la sesión, ni el PIN de ESE descuento, ni el de encabezado. El controlador
 * lo convierte en el 403 canónico de `checkPermission` (teclado de gerente incluido) con `conPermisoDelDescuentoDeCuenta`; si sale
 * suelto, es un 403 normal.
 */
export class DescuentoDeCuentaSinPermisoError extends ForbiddenError {
  constructor() {
    super("Permission 'discounts:apply' required", 'PERMISSION_DENIED')
  }
}

/**
 * D6 · B v2: el gerente que autorizó (PIN de D4, del encabezado, de #847 o de la cortesía) ya no está activo en el negocio. Se resuelve
 * con el PIN de OTRO gerente y la MISMA llave del cobro con saldo, así que nunca se sella (`giftCardPayKey`, Codex código r2 #5).
 */
export class GerenteQueAutorizoNoActivoError extends ForbiddenError {
  constructor() {
    super('El gerente que autorizó ya no está activo en el negocio. Pide el código de otro gerente.', 'PERMISSION_DENIED')
  }
}

export class ValidationError extends AppError {
  constructor(message: string = 'Error de validación', code?: string, details?: unknown) {
    super(message, 422, true, code, details)
  }
}

/**
 * 410 — el recurso existió y ya no. Distinto de 404 a propósito: al cliente del kiosco
 * hay que poder decirle "este QR ya venció, pide otro" sin dejarlo adivinando.
 */
export class GoneError extends AppError {
  constructor(message: string = 'El recurso ya no está disponible', code?: string, details?: unknown) {
    super(message, 410, true, code, details)
  }
}

export class TooManyRequestsError extends AppError {
  constructor(message: string = 'Demasiadas solicitudes. Intenta de nuevo más tarde.') {
    super(message, 429)
  }
}

export class IncompatibleDeviceError extends AppError {
  constructor(message: string = 'Dispositivo incompatible con el procesador de pagos') {
    super(message, 409, true, 'INCOMPATIBLE_DEVICE')
  }
}

/**
 * Task 12 / validation point #3: thrown when `Terminal.brand` is mutated to a
 * value that would orphan currently-assigned merchants. The dashboard catches
 * this (HTTP 409, code `TERMINAL_BRAND_CHANGE_BLOCKED`), reads
 * `incompatibleMerchants` from the response payload, and prompts the operator
 * to confirm. On confirm, it re-issues the PATCH with `forceUnassign: true`,
 * which prunes the incompatible merchants atomically with the brand change.
 *
 */
export class TerminalBrandChangeBlocked extends AppError {
  public details: { incompatibleMerchants: Array<{ id: string; name: string; code: string }> }
  constructor(incompatibleMerchants: Array<{ id: string; name: string; code: string }>) {
    super(
      'Cambiar la marca del terminal dejaría huérfanos a uno o más comercios asignados. Confirma para continuar.',
      409,
      true,
      'TERMINAL_BRAND_CHANGE_BLOCKED',
    )
    this.details = { incompatibleMerchants }
  }
}

/**
 * Thrown when a charge is sent to a PAX terminal that is already processing
 * another payment (terminal payment arbitration, Slice 0). A physical terminal
 * runs ONE EMV transaction at a time, so a concurrent second request must be
 * rejected fast — never silently emitted (which would double-charge).
 *
 * The mobile controller maps this to HTTP 409 with body
 * `{ status: 'failed', code: 'TERMINAL_BUSY', errorMessage, blockingRequest }`.
 * `status: 'failed'` is deliberate: old iOS/Desktop clients parse the body
 * `status` field and already degrade `failed` safely; new clients branch on
 * `code`/`blockingRequest` to offer "pick another terminal".
 */
export interface TerminalBusyBlockingRequest {
  requestId: string
  amountCents?: number
  senderDevice?: string
  ageSeconds: number
}

export class TerminalBusyError extends AppError {
  public details: { blockingRequest: TerminalBusyBlockingRequest; requestId?: string; scope?: 'TERMINAL' | 'ORDER' }
  /**
   * `requestId` = la solicitud RECHAZADA (la del POS), no la que bloquea. Sólo viaja cuando el servidor dejó su
   * lápida (H.5/H.6): es la correlación con la que el POS sabe que ESE cobro no se creó.
   * `scope` (A5, 20-oct; opcional, aditivo): `TERMINAL` = el APARATO está ocupado; `ORDER` = la VENTA tiene un cobro
   * pendiente de confirmar (en cualquier terminal). El POS nuevo decide por él qué ofrecer; los viejos lo ignoran.
   */
  constructor(message: string, blockingRequest: TerminalBusyBlockingRequest, requestId?: string, scope?: 'TERMINAL' | 'ORDER') {
    super(message, 409, true, 'TERMINAL_BUSY')
    this.details = { blockingRequest, ...(requestId ? { requestId } : {}), ...(scope ? { scope } : {}) }
  }
}

/**
 * Un POS pidió cobrar una orden que YA está saldada (`paymentStatus === 'PAID'`).
 * Se lanza ANTES de despachar el cobro a la terminal — todavía no hay dinero movido,
 * así que rechazar duro es seguro. Ver el candado en `terminal-payment.service.ts`
 * (caso Mindform 2026-06-21: $354 de sobrecobro por una lista de órdenes rancia).
 */
export class OrderAlreadyPaidError extends AppError {
  constructor(message: string, details?: unknown) {
    super(message, 409, true, 'ORDER_ALREADY_PAID', details)
  }
}

/**
 * La terminal elegida no puede recibir ESTE cobro: no está en el registro (404 `TERMINAL_NOT_CONNECTED`), está
 * registrada sin socket (422 `TERMINAL_NO_SOCKET`) o pertenece a otro establecimiento (403 `TERMINAL_NOT_IN_VENUE`).
 * Los tres se deciden en la admisión del cobro remoto, bajo el candado de la terminal y con lápida
 * (`terminal-payment.service.ts`), así que la misma solicitud repite el mismo rechazo.
 */
export type TerminalUnavailableCode = 'TERMINAL_NOT_CONNECTED' | 'TERMINAL_NO_SOCKET' | 'TERMINAL_NOT_IN_VENUE'
export class TerminalUnavailableError extends AppError {
  constructor(message: string, statusCode: 403 | 404 | 422, code: TerminalUnavailableCode, details?: unknown) {
    super(message, statusCode, true, code, details)
  }
}

/**
 * La transacción de admisión del cobro remoto no pudo decidir (P2028 tiempo agotado / P2034 conflicto). NO afirma
 * «no se creó»: significa «reintenta con el MISMO requestId; todavía no se sabe». Un reintento con la misma llave
 * reproduce lo que haya quedado (cobro creado o lápida) y nunca cobra dos veces.
 */
export class TerminalPaymentAdmissionRetryError extends AppError {
  constructor(details?: { requestId: string }) {
    super(
      'No pudimos confirmar si el cobro se creó. Consulta su estado antes de volver a pasar la tarjeta.',
      503,
      true,
      'TERMINAL_PAYMENT_ADMISSION_RETRY',
      details,
    )
  }
}

export default AppError // Keep default export for the base class if used elsewhere
