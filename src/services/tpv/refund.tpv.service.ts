import { olvidarDevolucionEnTerminal } from '../storeCredit/terminalRefundMarker'
import { enqueueRefundPaymentEffectsInTx } from './paymentEffects.service'
import { createHash } from 'crypto'
import {
  PaymentFundsFlow,
  PaymentMethod,
  PaymentSource,
  PaymentType,
  TransactionStatus,
  CardBrand,
  CardEntryMode,
  Prisma,
} from '@prisma/client'
import { cajaParaDevolverEnTx, marcaDeLaCajaAlGuardar, postCashRefundToDrawer, salidaDelReembolsoEnTx } from '../shared/cashDrawerPosting'
import { cajaDelCobroDeLaPeticion, prepararCajaDelCobro } from '../shared/cajaDelCobro'
import { cajaDelPago } from '../shared/cajaDelAparato'
import { decidirDestinoDelReembolso, errorDeNoAdmitido, esTenderDeSaldo, type PermisoDeReembolso } from '../shared/destinoDelReembolso'
import { isExchangeCreditTenderKind } from '../exchanges/exchangePredicates'
import { isReservationPrepaymentTenderKind } from '../reservation/reservationPrepaymentPredicates'
import {
  ORDER_LOCK_WAIT_BUDGET,
  claimShiftForRefund,
  lockExistingOrderForPayment,
  recordRefundAuthorityReconciliation,
  recordPendingPaymentShiftReconciliation,
  refundAuthorityReassignmentWasRecorded,
  resolvePaymentShiftReconciliationEnabled,
} from '../shared/paymentShiftClaim'
import { assertCardRefundGoesThroughOnlineOrders } from '../online-ordering/card/guards'
import {
  acumuladoPersistido,
  ajustarRepartoAComponentesRestantes,
  centavosDevueltosPorComponente,
  centavosYaDevueltos,
  esCantidadNoNegativaEnCentavos,
  esCantidadPositivaEnCentavos,
} from '../shared/devueltoDeUnCobro'
import logger from '../../config/logger'
import { taparLoEscrito } from '@/observability/contactosTapados'
import { BadRequestError, ConflictError, ForbiddenError, InternalServerError, NotFoundError } from '../../errors/AppError'
import prisma from '../../utils/prismaClient'
import { withDeadlockRetry } from '../../utils/serializableRetry'
import { generateDigitalReceipt } from './digitalReceipt.tpv.service'
import { RECIBO_CANONICO } from '../shared/reciboCanonico'
import { Decimal } from '@prisma/client/runtime/library'
import { asegurarObligacionDeCostoNegativo, costearYProyectarReembolso } from '../payments/deferredTransactionCost.service'
import { restockOrderItems } from '../dashboard/inventoryRestock.service'
import { logAction } from '../dashboard/activity-log.service'
import { resolveAutofacturaAvailable } from './payment.tpv.service'
import { GiftCardError } from '../giftCards/giftCardErrors'
import {
  alRegistrarReembolsoEnTx,
  avisarVentaDeTarjetasCanceladaPorReembolso,
  bloquearSobresDelReembolsoEnTx,
} from '../giftCards/giftCardCancel.service'
import { isGiftCardTenderKind } from '../giftCards/giftCardTender'
import {
  avisarYCongelarSaldoDuplicadoEnTx,
  casoDeDevolucionSinRegistrar,
  llaveParaLaHuella,
  traeEvidenciaDelBanco,
  centavosQueNoPasaronPorElBanco,
  centavosQueUsaronLosCambios,
  duplicadoCents,
  laTerminalYaDevolvio,
  mandarCambiosARevisarEnTx,
  sobresDeSaldoDelCobroEnTx,
} from '../exchanges/exchangeTerminalRefund'
import { avisarQueCambioLaCuenta } from '../shared/avisoDeCuentaCambiada'
import { fijarSaldoReabiertoEnTx, subirVersionDeValesTrasCommit } from '../shared/saldoReabiertoAlReembolsar'
import { anotarRegresoDeLaVentaEnTx, quedaTodaDevueltaEnTx } from '../inventory/reponerLoQueFalta'
import { abrirCasos } from '../moneyCases/abrirCasos'
import { applyCustomerReturnPosting } from '../inventory/inventoryPosting.service'
import { estadoDelPaqueteEnTx, recalcularCasoDelPaqueteEnTx } from '../creditPacks/paqueteEnElFolio'

/**
 * Refund request data from TPV Android app
 *
 * **CRITICAL - Multi-Merchant Routing:**
 * The refund MUST be processed by the same merchant that processed the original payment.
 */
interface RefundRequestData {
  venueId: string
  originalPaymentId: string
  originalOrderId?: string | null
  amount: number // In cents (5000 = $50.00)
  reason: string // RefundReason.name (e.g., "CUSTOMER_REQUEST")
  /** Legacy wire field. Never authoritative; the authenticated `userId` wins. */
  staffId?: string
  // 🔴 NO hay `shiftId`: el turno lo resuelve el SERVIDOR (`../shared/turnoDeCaja.ts`).
  // El DTO de la PAX DECLARA el campo (`RefundRequest.kt` → `RefundRecorder.kt:265`), pero su
  // VALOR es siempre `null` y Gson omite los nulos: la llave no llega (medido el 3-sep-2026,
  // evidencia en el STEP 3). El contrato HTTP no cambia y la calle no se rompe.
  merchantAccountId?: string | null
  tpvId?: string | null // Terminal that processed this refund (for sales attribution)
  // Blumon serial: REQUIRED for Blumon/PAX refunds (used for SDK merchant switch
  // tracking), OPTIONAL/empty for AngelPay/Nexgo refunds (the AngelPay SDK
  // resolves the merchant via its own auth context, no serial needed).
  blumonSerialNumber?: string | null
  authorizationNumber: string
  referenceNumber: string
  maskedPan?: string | null
  cardBrand?: string | null
  entryMode?: string | null
  isPartialRefund: boolean
  currency: string
  /**
   * Payment processor that handled the original transaction. Persisted into
   * `Payment.processor` for the refund row so reports/reconciliation can
   * separate Blumon vs AngelPay refunds.
   *
   * Backwards compatible: omitting it defaults to `'blumon'`, matching the
   * legacy behavior used by all TPV builds before this field existed.
   * Accepted values: `'blumon'` (PAX) | `'angelpay'` (Nexgo).
   */
  processor?: string
  /**
   * Optional explicit tip portion of the refund, in cents. When omitted, TPV
   * splits proportional to the original sale/tip ratio. When set, the caller
   * requests how much of the refund comes from tip vs sale (0 = keep staff
   * tip intact, equal to amount = tip-only refund, etc.). Under the row lock,
   * impossible splits are rebalanced to the remaining components so money already
   * returned by the processor is never left without a refund row.
   */
  tipRefundCents?: number
  /**
   * 🛡️ Llave de idempotencia del reembolso — UUID generado UNA vez por intento lógico en
   * el cliente y reusado por su cola durable. El servidor la persiste en
   * `Payment.idempotencyKey`, protegida por el `@@unique([venueId, idempotencyKey])` que ya
   * existía en el modelo y que nadie poblaba para reembolsos.
   *
   * OPCIONAL a propósito: el APK que hay hoy en la calle NO la manda
   * (`PaymentContext.RefundPayment.idempotencyKey` tiene default `null`, nadie la puebla, y
   * Gson omite los nulos). Sin llave el camino se comporta EXACTAMENTE como antes.
   */
  idempotencyKey?: string | null
  /** La terminal que la registra, de su sesión firmada: sólo suelta SU marca de «está devolviendo» (hz:801a9cf9:D2). */
  terminalSerial?: string | null
  /** Sólo del servidor (`avisoDelMotor.ts`), nunca de una petición: Blumon canceló el cobro y el cliente ya se llevó la mercancía. */
  noRegresaAlInventario?: boolean
}

/**
 * Refund response matching what Android app expects
 */
interface RefundResponse {
  id: string
  originalPaymentId: string
  amount: number // In pesos (decimal)
  status: string
  authorizationNumber?: string | null
  referenceNumber?: string | null
  digitalReceipt?: {
    id: string
    accessKey: string
    receiptUrl: string
    autofacturaAvailable: boolean
  } | null
}

/**
 * Record a refund for an existing payment
 *
 * **Flow:**
 * 1. Find original payment and validate
 * 2. Validate refund amount doesn't exceed original
 * 3. Create new Payment record with type=REFUND
 * 4. Update original payment's processorData with refund tracking
 * 5. Generate digital receipt
 * 6. Return response
 *
 * @param venueId Venue ID from route params
 * @param refundData Refund request data from TPV
 * @param userId Current user ID (from auth context)
 * @param orgId Organization ID (from auth context)
 */
/**
 * Busca el reembolso que YA se registró con esta llave.
 *
 * La llave compuesta se llama `venueId_idempotencyKey` en el cliente de Prisma (el `map:`
 * del modelo sólo renombra la restricción en la base, no la entrada del cliente) — es la
 * misma que usa el camino de cobro en `payment.tpv.service.ts`.
 */
/**
 * ¿Este `P2002` es del índice `@@unique([venueId, idempotencyKey])` y no de otro?
 *
 * Prisma reporta el índice en `meta.target`, a veces como los nombres de las columnas y a
 * veces como el nombre mapeado de la restricción. Se aceptan las dos formas; cualquier otra
 * cosa NO es esta carrera y el error debe propagarse.
 */
function chocoLaLlaveDeIdempotencia(error: Prisma.PrismaClientKnownRequestError): boolean {
  const target = (error.meta as { target?: unknown } | undefined)?.target
  const partes = Array.isArray(target) ? target.map(String) : typeof target === 'string' ? [target] : []
  return partes.some(t => t.includes('idempotencyKey') || t === 'Payment_venueId_idempotencyKey_key')
}

/** `Payment.idempotencyKey` es `@db.VarChar(64)`. */
const LLAVE_IDEMPOTENCIA_MAX = 64

// Read one extra row so an abnormal refund history fails visibly. Truncating this
// list would undercount money already returned and could permit an over-refund.
const MAX_REFUND_ROWS_PER_PAYMENT = 1_000

/** Las devoluciones previas del cobro: lo que mide el tope y, si no cabe, lo que lee quien revisa el caso (hz:8c55a053:D1). */
const FILA_DE_REEMBOLSO_SELECT = {
  id: true,
  createdAt: true,
  authorizationNumber: true,
  referenceNumber: true,
  amount: true,
  tipAmount: true,
  status: true,
  processorData: true,
  tenderType: { select: { systemKind: true } },
} satisfies Prisma.PaymentSelect

/**
 * hz:ac5a6c53:D1 · Un rechazo que ya decidió su caso por saldo (#1097): la capa que abre caso en los demás rechazos de la terminal
 * (`reembolsoRechazadoConCaso.ts`) no lo toca, para no cambiar sus reglas (p. ej. más que el cobro entero no abre caso).
 */
export class RechazoPorSaldo extends BadRequestError {}

/** D1 (choques): se pide devolver más de lo que queda, casi siempre porque otro reembolso del mismo cobro entró primero. */
const sinSaldoParaDevolver = (pedidoPesos: number, quedanPesos: number) =>
  new RechazoPorSaldo(
    `No se puede devolver $${pedidoPesos.toFixed(2)}: de este cobro sólo quedan $${Math.max(0, quedanPesos).toFixed(2)} por devolver. Puede que alguien ya haya hecho otro reembolso de este cobro; actualiza la pantalla.`,
  )

/** Lo que el rechazo por saldo necesita para abrir el caso de la terminal (hz:8c55a053:D1). */
interface RechazoSinSaldo {
  venueId: string
  refundData: RefundRequestData
  userId: string
  cobro: { id: string; orderId: string | null; processor: string | null } & Parameters<typeof laTerminalYaDevolvio>[0]
  orderNumber: string | null
  quedabanCents: number
  totalDelCobroCents: number
  devueltoAntesCents: number
  filas: Parameters<typeof casoDeDevolucionSinRegistrar>[0]['filas']
}

/**
 * hz:8c55a053:D1 · El rechazo bajo el candado lleva lo que vio AHÍ (saldo y devoluciones): el caso se abre afuera, cuando la
 * transacción del reembolso ya se deshizo.
 */
class SinSaldoBajoCandado extends Error {
  constructor(readonly datos: RechazoSinSaldo) {
    super('El reembolso no cabe en lo que queda del cobro')
  }
}

/**
 * El 400 de «no cabe». 🔴 Si la terminal YA devolvió el dinero (tarjeta procesada por Avoqado), ese 400 lo marcaba FAILED para
 * siempre en la terminal y el dinero quedaba fuera sin rastro (hz:8c55a053:D1). No se anota —encima de la otra devolución se
 * contaría dos veces—, pero antes de contestar se abre su caso en la bandeja de casos de dinero, en su PROPIA escritura. Si el caso
 * no se puede guardar se contesta 500, que la terminal reintenta: nunca sale un 400 de dinero ya devuelto sin su caso.
 */
async function rechazoSinSaldo(r: RechazoSinSaldo): Promise<Error> {
  const pedidoPesos = r.refundData.amount / 100
  // Ahí no salió dinero y no hay caso: más que el cobro entero no lo aprueba el banco; la marca «OFFLINE» es del chip, sin banco
  // (Codex r2 #3: la PAX 1.2.0 la pone en la autorización y en la referencia), y sin autorización NI referencia no hay nada que diga
  // que el banco devolvió (Codex r4 #1). Basta UNA de las dos: la PAX puede mandar la autorización vacía (Codex r3 #1).
  const { authorizationNumber: aut, referenceNumber: ref } = r.refundData
  if (!laTerminalYaDevolvio(r.cobro) || r.refundData.amount > r.totalDelCobroCents || !traeEvidenciaDelBanco(aut, ref)) {
    return sinSaldoParaDevolver(pedidoPesos, r.quedabanCents / 100)
  }
  const datos = {
    venueId: r.venueId,
    originalPaymentId: r.cobro.id,
    orderId: r.cobro.orderId,
    orderNumber: r.orderNumber,
    terminalRefundCents: Math.round(r.refundData.amount),
    quedabanCents: r.quedabanCents,
    totalDelCobroCents: r.totalDelCobroCents,
    devueltoAntesCents: r.devueltoAntesCents,
    filas: r.filas,
    llaveDelCliente: llaveParaLaHuella(r.refundData.idempotencyKey),
    authorizationNumber: r.refundData.authorizationNumber ?? null,
    referenceNumber: r.refundData.referenceNumber ?? null,
    processor: r.refundData.processor ?? r.cobro.processor ?? null,
    serial: r.refundData.blumonSerialNumber ?? null,
    staffId: r.userId,
  }
  try {
    await abrirCasos(prisma, [casoDeDevolucionSinRegistrar(datos)])
  } catch (error) {
    logger.error('🚨 [Devolución sin registrar] La terminal ya devolvió y no se pudo abrir su caso: 500 para que reintente', {
      venueId: r.venueId,
      originalPaymentId: r.cobro.id,
      terminalRefundCents: datos.terminalRefundCents,
      error: error instanceof Error ? error.message : String(error),
    })
    return new InternalServerError('No se pudo registrar este reembolso todavía. La terminal lo volverá a intentar sola: NO lo repitas.')
  }
  // Better Stack vigila «🚨 [Devolución sin registrar]».
  logger.error('🚨 [Devolución sin registrar] La terminal ya devolvió a la tarjeta y el cobro no tenía saldo: caso abierto', {
    venueId: r.venueId,
    originalPaymentId: r.cobro.id,
    terminalRefundCents: datos.terminalRefundCents,
    quedabanCents: r.quedabanCents,
  })
  // La TPV reconoce «abrió un caso» para no pedirle al gerente que lo concilie a mano (hz:876d904b:D1): no lo cambies sin ella.
  return new RechazoPorSaldo(
    `No se pudo anotar el reembolso de $${pedidoPesos.toFixed(2)}: de este cobro sólo quedan $${(Math.max(0, r.quedabanCents) / 100).toFixed(2)} por reembolsar, porque otro reembolso se registró antes. Avoqado ya abrió un caso para revisarlo con tu gerente`,
  )
}

/**
 * 🔴 Prefijo obligatorio. `Payment.idempotencyKey` es UNA sola columna para cobros Y
 * reembolsos, bajo un `@@unique([venueId, idempotencyKey])` de toda la tabla. Un cliente que
 * genere llaves únicas POR ENDPOINT —que es lo correcto— podría mandar la misma cadena en un
 * cobro y en un reembolso, y sin prefijo la segunda operación chocaría contra la primera. Con
 * el namespace ese choque es imposible por construcción.
 */
const LLAVE_IDEMPOTENCIA_NS = 'refund:'

/** ¿Esta fila es de verdad el reembolso de ESTE pago original? */
type FilaDePago = NonNullable<Awaited<ReturnType<typeof buscarReembolsoPorLlave>>>

function esReembolsoDe(fila: Pick<FilaDePago, 'type' | 'processorData'>, originalPaymentId: string): boolean {
  if (fila.type !== PaymentType.REFUND) return false
  const dueño = ((fila.processorData as Record<string, unknown> | null) ?? {}).originalPaymentId
  return dueño === originalPaymentId
}

/**
 * La llave que se PERSISTE no es la del cliente: es la huella de (llave, pago original, monto).
 *
 * 🔴 Tres auditorías seguidas encontraron defectos alrededor de guardar la cadena cruda, y
 * todos eran la misma pregunta mal resuelta: «¿esta fila con mi llave es de verdad MI
 * reembolso?». Derivar la llave hace que la pregunta no exista —dos reembolsos distintos NO
 * pueden compartir llave— en vez de contestarla después con guardias:
 *
 * - **El pago original entra en la huella** ⇒ la misma cadena sobre dos cobros distintos da
 *   dos llaves distintas. Antes, el segundo se devolvía como «reintento» del primero.
 * - **El monto entra en la huella** ⇒ un segundo parcial que reuse la llave NO se traga. Antes
 *   se devolvía la fila vieja y su dinero —ya devuelto por el SDK— quedaba sin registrar.
 * - **El prefijo `refund:`** ⇒ `Payment.idempotencyKey` es UNA columna para cobros y
 *   reembolsos bajo un `@@unique` de toda la tabla; sin él, un cliente con llaves únicas POR
 *   ENDPOINT chocaba consigo mismo.
 * - **Todo se hashea** ⇒ el largo del cliente deja de importar. La columna es `VarChar(64)` y
 *   una cadena más larga tumbaba la transacción DESPUÉS de que el SDK ya devolvió el dinero.
 *
 * Vacía o en blanco sigue siendo «sin idempotencia»: no hay nada de donde derivar.
 */
function llaveDeIdempotencia(refundData: RefundRequestData, venueId: string): string | undefined {
  const raw = refundData.idempotencyKey
  if (typeof raw !== 'string') return undefined
  const llave = raw.trim()
  if (!llave) return undefined

  // 🔴 Qué entra y por qué. La huella tiene que identificar LA OPERACIÓN, no sólo la cadena del
  // cliente: dos devoluciones reales de $50 sobre el MISMO cobro, con la misma llave reusada,
  // daban la misma huella y la segunda se tragaba como «reintento» — su dinero, ya devuelto por
  // el SDK, quedaba sin registrar. La autorización y la referencia son la identidad que el
  // PROCESADOR le da a esa devolución concreta, y un reintento legítimo las reenvía idénticas
  // desde la cola, así que distinguen operaciones sin romper la deduplicación.
  //
  // El monto se redondea a centavos ENTEROS antes de entrar: la ruta no valida este body, y
  // `100.4` y `100.49` son el MISMO dinero (las columnas son `Decimal(,2)`) pero producían
  // llaves distintas — una forma de saltarse la deduplicación tecleando decimales.
  //
  // Separador `\u0000`: la llave del cliente SÍ podría traerlo (nadie valida ese body), pero las
  // otras cuatro partes salen de Postgres o son números y no pueden contenerlo, así que la
  // lectura desde el final sigue siendo inequívoca. El `trim()` de arriba hace la transformación
  // no inyectiva a propósito: `"abc"` y `" abc "` son la misma llave.
  const huella = createHash('sha256')
    .update(
      [
        llave,
        refundData.originalPaymentId,
        Math.round(Number(refundData.amount) || 0),
        refundData.authorizationNumber ?? '',
        refundData.referenceNumber ?? '',
      ].join('\u0000'),
    )
    .digest('hex')
  logger.info('Refund idempotencyKey derivada', { venueId, originalPaymentId: refundData.originalPaymentId })
  return `${LLAVE_IDEMPOTENCIA_NS}${huella}`.slice(0, LLAVE_IDEMPOTENCIA_MAX)
}

async function buscarReembolsoPorLlave(venueId: string, idempotencyKey: string) {
  return prisma.payment.findUnique({
    where: { venueId_idempotencyKey: { venueId, idempotencyKey } },
    include: { receipts: RECIBO_CANONICO },
  })
}

/** D1 · Codex r1 #1: ¿la fila guardada es EXACTAMENTE esta petición (monto, autorización y referencia), no sólo su llave? */
function esElMismoReembolso(
  fila: { authorizationNumber: string | null; referenceNumber: string | null; processorData: unknown },
  refundData: Pick<RefundRequestData, 'amount' | 'authorizationNumber' | 'referenceNumber'>,
): boolean {
  const datos = (fila.processorData as Record<string, unknown> | null) ?? {}
  return (
    Number(datos.amountCents) === Math.round(Number(refundData.amount)) &&
    (fila.authorizationNumber ?? '') === (refundData.authorizationNumber ?? '') &&
    (fila.referenceNumber ?? '') === (refundData.referenceNumber ?? '')
  )
}

/**
 * D1 (pizarrón hz:c2bad9c3:D1): el gemelo de ESTE reembolso (misma llave, la terminal lo reenvió mientras el primero seguía en
 * el servidor) lo guardó mientras éste esperaba el candado del cobro. Sale de la transacción —que todavía no escribió nada—
 * con la fila del gemelo, para devolverla como cualquier reintento.
 */
class ReembolsoGuardadoPorSuGemelo extends Error {
  constructor(readonly fila: NonNullable<Awaited<ReturnType<typeof buscarReembolsoPorLlave>>>) {
    super('El mismo reembolso ya quedó registrado por su gemelo')
  }
}

/**
 * Convierte un reembolso que ya existía en la MISMA respuesta que devuelve el camino normal
 * (STEP 8), para que la terminal no pueda distinguir un reintento de un primer envío.
 *
 * 🔴 NO genera un recibo digital: reusa el que la fila ya tenga. Generarlo aquí crearía un
 * segundo recibo del mismo reembolso en cada reintento — el mismo defecto de duplicación que
 * este bloque existe para evitar, una tabla más allá. Si el primer intento no alcanzó a
 * generarlo (el STEP 7 es fail-open), el reintento devuelve `null`, que es lo que el cliente
 * ya tolera (`RefundRecorder` lo lee con `?.`).
 */
async function respuestaDeReembolsoExistente(
  existente: {
    id: string
    amount: Prisma.Decimal | number
    tipAmount: Prisma.Decimal | number | null
    status: string
    authorizationNumber: string | null
    referenceNumber: string | null
    receipts: Array<{ id: string; accessKey: string }>
  },
  originalPaymentId: string,
  originalOrderId: string | null,
): Promise<RefundResponse> {
  const recibo = existente.receipts[0] ?? null
  return {
    id: existente.id,
    originalPaymentId,
    // Mismo cálculo que el STEP 8: la terminal espera el TOTAL (venta + propina), en positivo.
    amount: Math.abs(Number(existente.amount)) + Math.abs(Number(existente.tipAmount ?? 0)),
    status: existente.status,
    authorizationNumber: existente.authorizationNumber,
    referenceNumber: existente.referenceNumber,
    digitalReceipt: recibo
      ? {
          id: recibo.id,
          accessKey: recibo.accessKey,
          receiptUrl: `${process.env.FRONTEND_URL || 'https://dashboardv2.avoqado.io'}/receipts/public/${recibo.accessKey}?refund=true`,
          autofacturaAvailable: await resolveAutofacturaAvailable(originalOrderId),
        }
      : null,
  }
}

/** Codex r1 de D2: la veracidad de `processorData.isInternational` del cobro, la misma que lee el reporte (`IS_INTERNATIONAL_SQL`). */
function cobroInternacional(processorData: unknown): boolean {
  return !!processorData && typeof processorData === 'object' && !Array.isArray(processorData)
    ? !!(processorData as Record<string, unknown>).isInternational
    : false
}

export async function recordRefund(
  venueId: string,
  refundData: RefundRequestData,
  userId: string,
  _orgId?: string,
  /** Codex r2 (familia B): el permiso que concedió `permisoDeReembolsoSegunElCobro` en esta petición. */
  permisoConcedido?: PermisoDeReembolso,
): Promise<RefundResponse> {
  if (!esCantidadPositivaEnCentavos(refundData.amount)) {
    throw new BadRequestError('amount debe ser un entero seguro positivo expresado en centavos')
  }
  if (refundData.tipRefundCents !== undefined && !esCantidadNoNegativaEnCentavos(refundData.tipRefundCents)) {
    throw new BadRequestError('tipRefundCents debe ser un entero seguro no negativo expresado en centavos')
  }

  logger.info('Recording refund', {
    venueId,
    originalPaymentId: refundData.originalPaymentId,
    amount: refundData.amount,
    reason: taparLoEscrito(refundData.reason),
  })

  // ═══════════════════════════════════════════════════════════════════════════
  // STEP 1: Find and validate original payment
  // ═══════════════════════════════════════════════════════════════════════════
  const originalPayment = await prisma.payment.findFirst({
    where: { id: refundData.originalPaymentId, venueId },
    include: {
      order: true,
      receipts: RECIBO_CANONICO,
      // Tarjetas de regalo (B1): la marca del tender de sistema. El `tenderTypeId` de un cobro nunca cambia: se puede leer fuera del candado.
      tenderType: { select: { systemKind: true } },
    },
  })

  if (!originalPayment) {
    logger.error('Original payment not found', {
      originalPaymentId: refundData.originalPaymentId,
      venueId,
    })
    // hz:ac5a6c53:D1: en español, como los demás rechazos del registro (hz:876d904b:D1); el id va en el log de arriba.
    throw new NotFoundError('No se encontró el cobro de este reembolso en esta sucursal.')
  }

  // Validate payment is completed
  if (originalPayment.status !== 'COMPLETED') {
    logger.error('Cannot refund non-completed payment', {
      originalPaymentId: refundData.originalPaymentId,
      status: originalPayment.status,
    })
    throw new BadRequestError(`No se puede reembolsar este cobro: no quedó completado (estado ${originalPayment.status}).`)
  }

  // Tarjetas de regalo (spec §5.5, Review Focus 2): la terminal nunca devuelve lo pagado con saldo —ningún SDK movió ese dinero— y una
  // devolución registrada aquí no regresaría al saldo. Se rechaza antes de tocar nada.
  if (isGiftCardTenderKind(originalPayment.tenderType?.systemKind)) {
    throw new GiftCardError(
      'GIFT_CARD_REFUND_TO_BALANCE_ONLY',
      'Lo pagado con tarjeta de regalo no se devuelve en la terminal: devuélvelo desde el POS o el panel y regresa al saldo de la tarjeta.',
      400,
    )
  }

  // D5 (Codex servidor r3 #12): LA decisión de destino, la misma que autorizó la ruta. La TPV nunca escoge medio (`medio` vacío) y no
  // admite lo pagado con crédito de un Cambio (400 con «POS o panel»; con crédito, la respuesta no depende del origen de su raíz, que
  // la terminal no resuelve). El folio de un cobro no cambia una vez escrito: la decisión vale también bajo el candado de abajo.
  // H7 (Codex servidor r5): también lo pagado con saldo a favor (la tarjeta de regalo ya se rechazó arriba con su código): la terminal no
  // regresa dinero a un saldo, como dice la matriz.
  const destino = decidirDestinoDelReembolso({
    entrada: 'TPV',
    origen: originalPayment.cashMachineRef ? 'MAQUINA' : 'ORDINARIO',
    medio: undefined,
    esCreditoDeCambio: isExchangeCreditTenderKind(originalPayment.tenderType?.systemKind),
    esSaldo: esTenderDeSaldo(originalPayment.tenderType?.systemKind),
    // hz:fa9494ad:D14: el anticipo de una reserva pagado en línea no se devuelve en la terminal (ningún SDK movió ese dinero).
    esPagadoEnLinea: isReservationPrepaymentTenderKind(originalPayment.tenderType?.systemKind),
  })
  if (!destino.admitido) throw errorDeNoAdmitido(destino)

  // ═══════════════════════════════════════════════════════════════════════════
  // STEP 1.5: Reintento idempotente — se resuelve ANTES del guardia de importe
  // ═══════════════════════════════════════════════════════════════════════════
  //
  // 🔴 EL ORDEN NO ES COSMÉTICO. Un reintento de un reembolso TOTAL ya aplicado deja
  // `remainingRefundable` en 0, así que si esta comprobación fuera DESPUÉS del STEP 2 el
  // reintento rebotaría con el `BadRequestError` de «excede el monto reembolsable» — un 400
  // que el cliente NO puede distinguir de un rechazo real: su cola lo marcaría como fallo
  // PERMANENTE, alarmaría al cajero y bloquearía el cierre de turno por un reembolso que sí
  // había quedado registrado.
  //
  // Mismo patrón que el camino de COBRO (`payment.tpv.service.ts`, «Idempotent retry
  // detected by idempotencyKey»): el reintento devuelve 200 con la fila existente, nunca 409.
  let llaveIdempotencia = llaveDeIdempotencia(refundData, venueId)

  if (llaveIdempotencia) {
    const existente = await buscarReembolsoPorLlave(venueId, llaveIdempotencia)
    if (existente) {
      if (esReembolsoDe(existente, refundData.originalPaymentId)) {
        logger.info('🔄 Idempotent refund retry detected by idempotencyKey — returning existing refund', {
          venueId,
          idempotencyKey: llaveIdempotencia,
          existingRefundPaymentId: existente.id,
          originalPaymentId: refundData.originalPaymentId,
        })
        // 🔴 NO se repone aquí el `PAY_OUT` del cajón, y no es un olvido. Reponerlo sin
        // `targetSessionId` lo mete en la caja abierta AHORA: un reembolso de ayer cuyo posting
        // falló y se reintenta mañana produciría un faltante inventado para el cajero de mañana
        // — el mismo defecto que se mató en agosto. El job `cash-drawer-reconciler` ya repone
        // los `PAY_OUT` faltantes cada 5 min DENTRO de la ventana `[openedAt, closedAt]` que
        // corresponde, y reporta como `outsideDrawer` lo que no cabe en ninguna. Ésa es la
        // reparación buena; ésta sería una peor compitiendo con ella.
        //
        // ⚠️ Los demás efectos post-commit tampoco se reponen y se declara: reposición de
        // inventario, costo de transacción y comisión, reversión del sello y el recibo digital.
        return respuestaDeReembolsoExistente(existente, refundData.originalPaymentId, originalPayment.orderId)
      }

      // 🔴 La llave está ocupada por otra cosa. NO se responde 400: cuando esto corre el SDK YA
      // devolvió el dinero, así que rechazar deja la devolución hecha y sin asiento — el defecto
      // original por la puerta de atrás, y encima con un mensaje que miente. Se degrada
      // ruidosamente: el reembolso se registra, sin protección de idempotencia.
      logger.error('Refund idempotencyKey ocupada por otra operación — se registra SIN idempotencia', {
        venueId,
        idempotencyKey: llaveIdempotencia,
        filaHallada: existente.id,
        tipoHallado: existente.type,
        originalPaymentIdSolicitado: refundData.originalPaymentId,
      })
      llaveIdempotencia = undefined
    }
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // STEP 2: Validate refund amount
  // ═══════════════════════════════════════════════════════════════════════════

  const refundAmountInPesos = refundData.amount / 100
  const originalAmountNumber = Number(originalPayment.amount)
  // 💸 FIX: Include tip in refundable amount - tip is part of the total transaction
  const originalTipNumber = Number(originalPayment.tipAmount || 0)
  const totalOriginalAmount = originalAmountNumber + originalTipNumber

  // Calculate already refunded amount from processorData.
  // 🔴 La definición de «cuánto se ha devuelto ya» vive UNA sola vez, en
  // `shared/devueltoDeUnCobro.ts`, y es la misma que usa el riel del dashboard: **venta +
  // propina**, leída de los CENTAVOS enteros cuando están. Antes esto era
  // `Number(processorData.refundedAmount || 0)`, que ignoraba `refundedAmountCents` y trataba
  // un acumulado ilegible como 0 — y comparar contra `NaN` da `false`, o sea que un cobro con
  // el acumulado corrupto dejaba pasar TODOS los reembolsos.
  //
  // Esto es sólo el PRE-VUELO (fuera de la transacción). Quien autoriza de verdad es el mismo
  // cálculo bajo el `SELECT … FOR UPDATE` del STEP 4.
  //
  // Se compara en CENTAVOS ENTEROS, igual que el bloque bloqueado: sumar y restar pesos con
  // `+`/`-` teniendo los centavos a la mano deriva, y aquí el error de float es
  // consistentemente PERMISIVO (deja pasar un reembolso que el candado luego rechaza). Las
  // copias en pesos se conservan para el log y el mensaje, que hablan en pesos.
  const processorData = (originalPayment.processorData as Record<string, unknown>) || {}
  const yaDevueltoCentsPrevuelo = centavosYaDevueltos({ processorData })
  const totalOriginalCentsPrevuelo = Math.round(originalAmountNumber * 100) + Math.round(originalTipNumber * 100)
  const esteReembolsoCentsPrevuelo = Math.round(refundAmountInPesos * 100)
  const remainingRefundableCents = totalOriginalCentsPrevuelo - yaDevueltoCentsPrevuelo
  const alreadyRefunded = yaDevueltoCentsPrevuelo / 100
  const remainingRefundable = remainingRefundableCents / 100

  // Cambio de producto (rM1, decisión «A») y saldo a favor (S7): con tarjeta, el tope es lo que el BANCO todavía tiene; lo que un
  // cambio o un saldo a favor usó sin pasar por el banco se lee sólo en este caso raro (el bloque bloqueado es quien decide).
  // hz:8c55a053:D1: las mismas filas sirven para el caso si no cabe (con id, fecha y autorización para quien lo revisa).
  const filasPrevuelo =
    esteReembolsoCentsPrevuelo > remainingRefundableCents && laTerminalYaDevolvio(originalPayment)
      ? await prisma.payment.findMany({
          where: {
            venueId,
            type: PaymentType.REFUND,
            processorData: { path: ['originalPaymentId'], equals: refundData.originalPaymentId },
          },
          select: FILA_DE_REEMBOLSO_SELECT,
          take: MAX_REFUND_ROWS_PER_PAYMENT + 1,
        })
      : []
  const noPasoPorElBancoPrevuelo = centavosQueNoPasaronPorElBanco(filasPrevuelo)
  if (esteReembolsoCentsPrevuelo > remainingRefundableCents + noPasoPorElBancoPrevuelo) {
    logger.error('Refund amount exceeds remaining refundable', {
      originalPaymentId: refundData.originalPaymentId,
      requestedRefund: refundAmountInPesos,
      originalAmount: originalAmountNumber,
      originalTip: originalTipNumber,
      totalOriginalAmount,
      alreadyRefunded,
      remainingRefundable,
    })
    throw await rechazoSinSaldo({
      venueId,
      refundData,
      userId,
      cobro: originalPayment,
      orderNumber: originalPayment.order?.orderNumber ?? null,
      quedabanCents: remainingRefundableCents,
      totalDelCobroCents: totalOriginalCentsPrevuelo,
      devueltoAntesCents: yaDevueltoCentsPrevuelo,
      filas: filasPrevuelo,
    })
  }

  // Split between sale (Payment.amount) and tip (Payment.tipAmount). Default
  // is proportional; caller can override with `tipRefundCents` for explicit
  // control ("refund only the sale, keep staff tip intact", etc.).
  let tipRefundPedido = 0
  let salesRefundPedido = refundAmountInPesos

  if (typeof refundData.tipRefundCents === 'number') {
    const overrideTip = refundData.tipRefundCents / 100
    // This is the requested bookkeeping split, not yet the authorized split. The terminal
    // processor has already returned the money; the row-locked block below clamps this value
    // to the remaining sale/tip components instead of rejecting and orphaning the refund.
    tipRefundPedido = Math.round(overrideTip * 100) / 100
    salesRefundPedido = Math.round((refundAmountInPesos - tipRefundPedido) * 100) / 100
  } else if (originalTipNumber > 0 && totalOriginalAmount > 0) {
    // Default: proportional split.
    tipRefundPedido = Math.round(((refundAmountInPesos * originalTipNumber) / totalOriginalAmount) * 100) / 100
    tipRefundPedido = Math.min(tipRefundPedido, originalTipNumber)
    salesRefundPedido = Math.round((refundAmountInPesos - tipRefundPedido) * 100) / 100
    if (salesRefundPedido > originalAmountNumber) {
      const excess = salesRefundPedido - originalAmountNumber
      salesRefundPedido -= excess
      tipRefundPedido = Math.round((tipRefundPedido + excess) * 100) / 100
    }
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // STEP 3: el turno abierto del NEGOCIO — se resuelve DENTRO de la transacción (STEP 4)
  // ═══════════════════════════════════════════════════════════════════════════
  // Aquí NO queda nada: hasta el 3-sep-2026 este paso leía `refundData.shiftId` y sólo caía al
  // helper cuando venía vacío. El body SÍ llega crudo —la ruta valida con
  // `recordFastPaymentParamsSchema`, que declara sólo `params`, así que `validateRequest` no lo
  // parsea ni lo reemplaza—, y por eso se ignora a propósito.
  //
  // 🔴 CORRECCIÓN MEDIDA (3-sep-2026, sobre avoqado-tpv). Se escribió aquí que ese campo «venía
  // SIEMPRE lleno», y es FALSO. La PAX manda `shiftId` VACÍO en todos los reembolsos:
  //
  //   · Blumon: `PaymentScreen.kt:566` construye el `RefundPayment` con `shiftId = null`;
  //     `PaymentViewModel.startRefund` lo copia tal cual (`currentShiftId = context.shiftId`,
  //     con su propio «will be resolved later» que nunca ocurre) y `buildRefundPaymentContext`
  //     lo vuelve a leer (`currentShiftId ?: base.shiftId`) → null.
  //   · AngelPay/Nexgo: `RecordAngelPayRefundUseCase.kt:598` pone `shiftId = null` explícito.
  //   · `createRefundContext`, el ÚNICO helper que aceptaría un turno, sólo se usa en tests.
  //   · Retrofit usa `GsonConverterFactory.create()` sin `serializeNulls()` ⇒ Gson OMITE los
  //     nulos: la llave ni siquiera aparece en el JSON. `req.body.shiftId` es `undefined`.
  //
  // Nunca ha sido de otra forma: nació así con los reembolsos (`12d6e8b`, 16-dic-2025).
  //
  // 🔴 Y la consecuencia, para quien venga a «devolverle al cliente la autoridad del turno para
  // el reembolso TARDÍO»: no hay contexto que conservar, y tardío tampoco hay. Los reembolsos
  // NO tienen cola durable — Room sólo guarda `PendingPaymentEntity` (pagos); la libreta
  // declara `KIND_REFUND`/`ROUTE_REFUND` pero su cableado «ships later» y su sweep es sólo
  // observabilidad («NEVER records payments»)—, así que `RefundRecorder` hace UNA llamada con
  // `callTimeout` de 25 s y, si falla, el dinero ya volvió a la tarjeta y la app manda a
  // soporte. Entre el reembolso físico y este INSERT hay segundos, no horas.
  //
  // El porqué de resolverlo dentro de la transacción está en el bloque «turno» del STEP 4.

  // ═══════════════════════════════════════════════════════════════════════════
  // STEP 4: Create refund payment and update original in transaction
  // ═══════════════════════════════════════════════════════════════════════════
  const reconciliationEnabled = await resolvePaymentShiftReconciliationEnabled(prisma, venueId)
  const authorityUnavailable = () =>
    new ConflictError(
      'El cobro cambió mientras iniciaba el reembolso. Verifica su asignación antes de continuar.',
      'REFUND_AUTHORITY_UNAVAILABLE',
    )
  const ejecutarTransaccionDelReembolso = () =>
    withDeadlockRetry(
      async tx => {
        if (originalPayment.orderId) {
          const orderStillBelongsToVenue = await lockExistingOrderForPayment(tx, { venueId, orderId: originalPayment.orderId })
          if (!orderStillBelongsToVenue) throw authorityUnavailable()
        }
        // Pedidos en línea fase 2: el cobro de Stripe de un pedido con tarjeta no lo devolvió la terminal (no puede): se devuelve desde
        // Pedidos en línea. Otro cobro de esa cuenta (uno tardío de la TPV) sigue aquí como siempre. Bajo el candado de la Order.
        await assertCardRefundGoesThroughOnlineOrders(tx, {
          venueId,
          paymentId: originalPayment.id,
          payment: { orderId: originalPayment.orderId, processorId: originalPayment.processorId ?? null },
        })
        // 🔒 Row-lock the original payment for the duration of this tx so
        // concurrent refund attempts cannot both pass the "remaining refundable"
        // check with stale data and each create their own refund (D8 race).
        const expectedOrder = originalPayment.orderId ? Prisma.sql`"orderId" = ${originalPayment.orderId}` : Prisma.sql`"orderId" IS NULL`
        const lockedRows = await tx.$queryRaw<
          Array<{
            id: string
            venueId: string
            orderId: string | null
            status: string
            type: PaymentType
            method: PaymentMethod
            source: PaymentSource
            fundsFlow: PaymentFundsFlow | null
            amount: unknown
            tipAmount: unknown
            processorData: unknown
            merchantAccountId: string | null
            terminalId: string | null
            processedById: string | null
            tenderTypeId: string | null
            tenderRevision: number | null
            tenderLabel: string | null
            tenderCountsAsCash: boolean | null
            tenderCaptureTip: boolean | null
            tenderSatFormaPago: string | null
            processor: string | null
            cardBrand: CardBrand | null
            maskedPan: string | null
            entryMode: CardEntryMode | null
          }>
        >(Prisma.sql`
      SELECT
        id,
        "venueId",
        "orderId",
        status,
        type,
        "method",
        "source",
        "fundsFlow",
        amount,
        "tipAmount",
        "processorData",
        "merchantAccountId",
        "terminalId",
        "processedById",
        "tenderTypeId",
        "tenderRevision",
        "tenderLabel",
        "tenderCountsAsCash",
        "tenderCaptureTip",
        "tenderSatFormaPago",
        processor,
        "cardBrand",
        "maskedPan",
        "entryMode"
      FROM "Payment"
      WHERE id = ${refundData.originalPaymentId}
        AND "venueId" = ${venueId}
        AND ${expectedOrder}
      FOR UPDATE
    `)
        const locked = lockedRows[0]
        if (!locked) {
          throw authorityUnavailable()
        }
        if (locked.venueId !== venueId || locked.orderId !== originalPayment.orderId) {
          throw authorityUnavailable()
        }
        if (locked.status !== TransactionStatus.COMPLETED) {
          throw new BadRequestError(`No se puede reembolsar este cobro: no quedó completado (estado ${locked.status}).`)
        }
        if (locked.type === PaymentType.REFUND) {
          throw new BadRequestError('No se puede reembolsar un reembolso.')
        }
        // D1: el paso 1.5 buscó la llave ANTES del candado. Si el gemelo de este reembolso (misma llave) confirmó mientras
        // esperábamos el `FOR UPDATE`, su fila ya se ve aquí y el saldo de abajo ya la descuenta: sin esta búsqueda, el guardia
        // contestaba 400 «excede el monto reembolsable» y la terminal marcaba FAILED permanente —y bloqueaba el cierre de
        // turno— un reembolso que SÍ quedó registrado. Mismo patrón que el cobro (`salirSiLaLlaveYaTienePago`). Nada se ha
        // escrito todavía en esta transacción: salir aquí no deja nada a medias.
        if (llaveIdempotencia) {
          const gemelo = await tx.payment.findUnique({
            where: { venueId_idempotencyKey: { venueId, idempotencyKey: llaveIdempotencia } },
            include: { receipts: RECIBO_CANONICO },
          })
          // Sólo si es IDÉNTICO (Codex r1 #1): la huella une sus partes con `\u0000` y el cliente puede mandar ese carácter, así
          // que dos peticiones distintas pueden dar la misma llave. Si no coincide, sigue el camino de antes (el guardia de abajo).
          if (gemelo && esReembolsoDe(gemelo, refundData.originalPaymentId) && esElMismoReembolso(gemelo, refundData))
            throw new ReembolsoGuardadoPorSuGemelo(gemelo)
        }
        // 🔴 El `SELECT` de arriba declara su tipo A MANO, así que TypeScript NO comprueba que el
        // SQL devuelva de verdad estas columnas. Recortar una en una edición futura vuelve la
        // guarda del remanente INOFENSIVA, en silencio y para siempre:
        //
        //   · sin `amount` → `Number(undefined)` = `NaN` ⇒ `lockedRemaining` es `NaN` ⇒
        //     `refundAmountInPesos > NaN` es **false** ⇒ TODOS los reembolsos pasan la validación;
        //   · 🔴 sin `processorData` → aquí NO aparece ningún `NaN` que delate nada: el `?? {}` de
        //     abajo deja `lockedAlreadyRefunded` en 0 en CADA reembolso, el acumulado se reinicia
        //     solo y resucita el «$150 sobre $100» que este mismo bloque acaba de cerrar.
        //
        // Por eso se comprueba la PRESENCIA de la columna y no sólo que el número sea finito:
        // `Number.isFinite` es ciego al segundo caso. Y se mira la LLAVE, no el valor, porque
        // `tipAmount` y `processorData` son nulables: `null` es una fila normal (llave presente),
        // mientras que una columna que no se pidió no aparece en el objeto. Confundirlos
        // rechazaría reembolsos buenos.
        //
        // Falla RUIDOSO —y por tanto no registra el reembolso— a propósito: el dinero ya salió de
        // la terminal, así que ninguna de las dos salidas es buena, pero un rechazo sistemático se
        // nota en minutos y devolver de más no se nota nunca. Es 500 y no 4xx porque el fallo es
        // del servidor, no de quien llama, y así entra a las alertas por `logger.error`.
        for (const columna of ['amount', 'tipAmount', 'processorData'] as const) {
          if (!(columna in locked)) {
            logger.error('El SELECT … FOR UPDATE del reembolso dejó de traer una columna', {
              venueId,
              originalPaymentId: refundData.originalPaymentId,
              columnaFaltante: columna,
              columnasRecibidas: Object.keys(locked),
            })
            throw new InternalServerError(
              `El candado del reembolso no devolvió la columna "${columna}": no se puede validar el monto reembolsable. ` +
                'No se registró ningún reembolso.',
            )
          }
        }

        // Tarjetas de regalo (B1): sobres antes que el turno, como en `issueRefund` (Order → Payment → sobres → Shift).
        if (locked.orderId)
          await bloquearSobresDelReembolsoEnTx(tx, {
            venueId,
            originalPaymentId: locked.id,
            original: { orderId: locked.orderId, tenderSystemKind: originalPayment.tenderType?.systemKind ?? null },
          })

        const lockedProcessorData = (locked.processorData as Record<string, unknown> | null) ?? {}

        // 🔴 LAS FILAS DE REEMBOLSO, NO SÓLO EL ACUMULADO. Es una consulta más dentro de una
        // transacción que YA está abierta, y es lo que cierra el último paso de la fuga: un
        // cobro de $100 + $20 con `refundedAmount: 110` escrito por la regla vieja (dos
        // reembolsos del dashboard que en realidad suman 120) haría creer a la terminal que
        // quedan $10 y sacaría **$130 sobre $120**. Con el acumulado solo, lo que protegía este
        // riel era que ningún cobro vivo tuviera dos reembolsos — o sea una medición, no el
        // código. `centavosYaDevueltos` toma la MAYOR de las dos evidencias
        // (`shared/devueltoDeUnCobro.ts`).
        //
        // Va DESPUÉS del `FOR UPDATE`: el candado serializa a los escritores del mismo cobro,
        // así que esta lectura ve lo que ya commiteó quien ganó. Antes del candado sería una
        // foto vieja, que es exactamente el defecto que cerró la Task 5k.
        //
        // Es `findMany` y no `$queryRaw` a propósito: el `select` lo comprueba TypeScript, así
        // que aquí la columna `tipAmount` no se puede recortar en silencio — que es el descuido
        // del que esta tarea entera nació. La relación sigue pudiendo crecer, por eso se lee
        // `MAX + 1`: si existe esa fila extra se rechaza ruidosamente en vez de validar dinero
        // contra una historia truncada.
        const filasDeReembolso = await tx.payment.findMany({
          where: {
            venueId,
            type: PaymentType.REFUND,
            processorData: { path: ['originalPaymentId'], equals: refundData.originalPaymentId },
          },
          select: FILA_DE_REEMBOLSO_SELECT,
          take: MAX_REFUND_ROWS_PER_PAYMENT + 1,
        })

        if (filasDeReembolso.length > MAX_REFUND_ROWS_PER_PAYMENT) {
          logger.error('El cobro rebasa el máximo verificable de filas de reembolso', {
            venueId,
            originalPaymentId: refundData.originalPaymentId,
            maxRefundRows: MAX_REFUND_ROWS_PER_PAYMENT,
          })
          throw new InternalServerError(
            `El cobro tiene más de ${MAX_REFUND_ROWS_PER_PAYMENT} reembolsos registrados; no se puede validar el monto reembolsable. ` +
              'No se registró ningún reembolso.',
          )
        }

        // Misma definición ÚNICA que el pre-vuelo y que el riel del dashboard: venta + propina,
        // en centavos enteros (`shared/devueltoDeUnCobro.ts`). Se conserva la copia en pesos
        // porque la usan el aviso de concurrencia y los mensajes de error, que hablan en pesos.
        const lockedAlreadyRefundedCents = centavosYaDevueltos({ processorData: lockedProcessorData, filas: filasDeReembolso })
        const lockedAlreadyRefunded = lockedAlreadyRefundedCents / 100
        const lockedTotal = Number(locked.amount) + Number(locked.tipAmount ?? 0)
        // Cinturón además de los tirantes: la llave puede estar y el valor no ser un número
        // (una cadena que no parsea, por ejemplo). Comparar contra `NaN` da `false` igual.
        if (!Number.isFinite(lockedTotal)) {
          logger.error('El importe del pago bloqueado no es un número: no se puede validar el reembolso', {
            venueId,
            originalPaymentId: refundData.originalPaymentId,
            amount: locked.amount,
            tipAmount: locked.tipAmount,
          })
          throw new InternalServerError(
            'El importe del cobro original no es un número: no se puede validar el monto reembolsable. No se registró ningún reembolso.',
          )
        }
        // La comparación se hace en CENTAVOS ENTEROS. Antes se restaban pesos y hacía falta una
        // tolerancia de `+0.001` para absorber el error de punto flotante; con enteros no hay
        // residuo que tolerar y el límite es exacto. Los centavos de ESTE reembolso se derivan
        // igual que los que se guardan en la fila (`amountCents`, más abajo), así que la fila y
        // el acumulado no pueden desalinearse ni por un centavo.
        const esteReembolsoCents = Math.round(refundAmountInPesos * 100)
        const lockedTotalCents = Math.round(Number(locked.amount) * 100) + Math.round(Number(locked.tipAmount ?? 0) * 100)
        const lockedRemainingCents = lockedTotalCents - lockedAlreadyRefundedCents
        // Cambio de producto (rM1, decisión «A») y saldo a favor (S7): el SDK ya devolvió. Si un cambio o un saldo a favor usó este
        // cobro sin pasar por el banco, se anota hasta lo que el banco todavía tiene; el cambio va a revisar y el saldo se congela con
        // su anomalía (`exchangeTerminalRefund.ts`).
        const noPasoPorElBanco = laTerminalYaDevolvio(locked) ? centavosQueNoPasaronPorElBanco(filasDeReembolso) : 0
        if (esteReembolsoCents > lockedRemainingCents + noPasoPorElBanco) {
          throw new SinSaldoBajoCandado({
            venueId,
            refundData,
            userId,
            cobro: locked,
            orderNumber: originalPayment.order?.orderNumber ?? null,
            quedabanCents: lockedRemainingCents,
            totalDelCobroCents: lockedTotalCents,
            devueltoAntesCents: lockedAlreadyRefundedCents,
            filas: filasDeReembolso,
          })
        }
        const anotadaDeMas = esteReembolsoCents > lockedRemainingCents
        const anotadaTrasUnCambio = anotadaDeMas && centavosQueUsaronLosCambios(filasDeReembolso) > 0
        // S7: los sobres que recibieron saldo de este cobro se apartan AQUÍ, antes del turno (Order → Payment → sobres → Shift, como el
        // cobro con saldo). Sólo con exceso: sin él no hay nada duplicado.
        const saldoDelCobro = anotadaDeMas ? await sobresDeSaldoDelCobroEnTx(tx, { venueId, paymentId: locked.id }) : null

        // ═══════════════════════════════════════════════════════════════════════
        // Turno del NEGOCIO: observar → reclamar OPEN o conciliar post-corte
        // ═══════════════════════════════════════════════════════════════════════
        // `claimedAt`/CLOSING es el corte. El lookup ve el candidato más reciente aunque esté
        // CLOSING; sólo OPEN puede ganar un `updateMany` tenant-safe que decrementa venta/propina
        // y autoriza `shiftId`. CLOSING y claim-lost jamás se esperan, reintentan o mutan: el
        // Payment queda sin turno y, después de existir con su id real, se crea en esta misma
        // transacción una conciliación con candidato, estado, razón, canal y montos. Sin candidato
        // se conserva por ahora el comportamiento previo, excepto cuando el total histórico tiene
        // un delta venta/propina sin clasificar: esa anomalía se concilia aun sin candidato.
        // The total guard cannot protect the two accounting components on its own.
        // Example: sale $100 + tip $20, with $90 of sale already refunded. Another $30
        // sale-only refund fits the $30 total remainder, but cannot all be booked as sale.
        //
        // The processor has already returned the money when this endpoint runs. Rejecting an
        // impossible requested split would therefore leave real money without a refund row.
        // Clamp the requested tip portion to the feasible range instead: first consume the
        // requested component, then spill only the unavoidable remainder into the other one.
        // New TPVs prevent this combination in their UI; this branch keeps installed APKs and
        // retries safe during rollout.
        const { salesCents: refundedSalesCents, tipCents: refundedTipsCents } = centavosDevueltosPorComponente(filasDeReembolso)
        const classifiedRefundedCents = refundedSalesCents + refundedTipsCents
        const unclassifiedPriorRefundCents = Math.max(0, lockedAlreadyRefundedCents - classifiedRefundedCents)
        const originalSalesCents = Math.round(Number(locked.amount) * 100)
        const originalTipsCents = Math.round(Number(locked.tipAmount ?? 0) * 100)
        const requestedTipCents = Math.round(tipRefundPedido * 100)
        const reparto = ajustarRepartoAComponentesRestantes({
          originalSalesCents,
          originalTipsCents,
          // Si falta historia clasificable, estos ceros sólo validan que el split del EVENTO
          // actual cabe en los componentes originales; no pretenden asignar el delta histórico.
          refundedSalesCents: unclassifiedPriorRefundCents > 0 ? 0 : refundedSalesCents,
          refundedTipsCents: unclassifiedPriorRefundCents > 0 ? 0 : refundedTipsCents,
          refundCents: esteReembolsoCents,
          requestedTipCents,
        })

        if (reparto.tipRefundCents !== requestedTipCents) {
          logger.warn('Refund tip split adjusted to the remaining sale/tip balance', {
            venueId,
            originalPaymentId: refundData.originalPaymentId,
            requestedTipCents,
            feasibleTipCents: reparto.tipRefundCents,
            remainingSalesCents: reparto.remainingSalesCents,
            remainingTipsCents: reparto.remainingTipsCents,
            refundCents: esteReembolsoCents,
          })
        }

        // R65 b: el reparto vive DENTRO del cuerpo (un intento abortado por 40P01 no deja el del anterior) y sale en el retorno.
        const tipRefund = reparto.tipRefundCents / 100
        const salesRefund = reparto.salesRefundCents / 100

        const salesRefundPesos = new Decimal(salesRefund)
        const tipRefundPesos = new Decimal(tipRefund)
        // 🔴 Máquina de efectivo (R4-7 #4, la regla de A6): la TPV nunca escoge con qué devolver, así que una venta de la máquina se
        // devuelve con efectivo de la GAVETA. La caja abierta se bloquea antes del turno (caja → turno, como el cierre de caja); sin
        // ella, 409 y no se registra nada. El `PAY_OUT` va en esa caja y en esta transacción, justo después de la fila.
        // Codex r2 (familia B): `destino` es LA decisión de arriba (la misma que autorizó la ruta). Si va a la gaveta y el permiso
        // concedido no alcanza, 403 y no se escribe nada.
        if (destino.destinoEfectivo === 'GAVETA' && permisoConcedido && permisoConcedido !== destino.permisoRequerido) {
          throw new ForbiddenError(
            'Devolver una venta de la máquina saca billetes de la caja: necesita el permiso de devolver en efectivo.',
            'REFUND_NEEDS_REFUND_TO_CASH',
          )
        }
        const cajaQueAutoriza =
          destino.destinoEfectivo === 'GAVETA'
            ? await cajaParaDevolverEnTx(tx, venueId, await cajaDelCobroDeLaPeticion(tx, venueId, { pagoOriginalId: locked.id }))
            : null
        const shiftClaim = await claimShiftForRefund(tx, {
          venueId,
          salesRefundPesos,
          tipRefundPesos,
          forcePendingReason: unclassifiedPriorRefundCents > 0 ? ('UNCLASSIFIED_REFUND_COMPONENT_HISTORY' as const) : undefined,
          pagoOriginalId: locked.id,
        })
        const shiftId = shiftClaim.shiftId

        // Varias cajas (D-M4, D-M15): el reembolso sale de la caja del aparato que lo hace; sin aparato, de la del cobro original.
        const cajaDelReembolso = await prepararCajaDelCobro(tx, venueId, { pagoOriginalId: locked.id, clientCreatedAt: null })
        // hz:de3ca3e4:D1 (v12.1 B2): la gaveta abierta de su caja AL GUARDAR, o NINGUNA (= regla de hoy, con su venta).
        const cajaAlGuardar = await marcaDeLaCajaAlGuardar(tx, venueId, cajaDelReembolso)
        // Create new Payment record with type=REFUND
        const refundPayment = await tx.payment.create({
          data: {
            venueId,
            posRawData: cajaAlGuardar,
            orderId: locked.orderId, // Link to the Order proven by this locked row
            shiftId: shiftId || undefined,
            processedById: userId,
            // Merchant/terminal are tenant-bearing relations. The body is wire-compatible
            // input only; neither can override the Payment row held FOR UPDATE.
            merchantAccountId: locked.merchantAccountId,
            terminalId: locked.terminalId,

            // Negative amount/tip mirror the original split.
            amount: new Decimal(salesRefund === 0 ? 0 : -salesRefund),
            tipAmount: new Decimal(tipRefund === 0 ? 0 : -tipRefund),

            // Payment info
            method: locked.method,
            // 🔴 El reembolso hereda la IDENTIDAD y la SEMÁNTICA del tipo original, no sólo el
            // `method`. Un cobro del POS con un tipo del catálogo se puede devolver desde la
            // terminal: sin esto, devolver un vale que SÍ entraba al cajón caía al fallback
            // legacy (`method === 'CASH'` = false) y el arqueo seguiría exigiendo un efectivo
            // que YA salió. Espejo exacto de `refund.dashboard.service.ts`.
            //
            // La COMISIÓN no se hereda a propósito: que la plataforma devuelva su porcentaje
            // cuando el cliente cancela es un acuerdo comercial que no conocemos.
            tenderTypeId: locked.tenderTypeId || undefined,
            tenderRevision: locked.tenderTypeId && locked.tenderRevision != null ? locked.tenderRevision : undefined,
            tenderLabel: locked.tenderTypeId && locked.tenderLabel != null ? locked.tenderLabel : undefined,
            tenderCountsAsCash: locked.tenderTypeId && locked.tenderCountsAsCash != null ? locked.tenderCountsAsCash : undefined,
            tenderCaptureTip: locked.tenderTypeId && locked.tenderCaptureTip != null ? locked.tenderCaptureTip : undefined,
            tenderSatFormaPago: locked.tenderTypeId && locked.tenderSatFormaPago != null ? locked.tenderSatFormaPago : undefined,
            // La venta de la máquina se devuelve desde la gaveta: el dinero SÍ sale del cajón.
            fundsFlow: cajaQueAutoriza ? PaymentFundsFlow.CASH_DRAWER : locked.fundsFlow || undefined,
            source: locked.source,
            status: 'COMPLETED',
            type: PaymentType.REFUND,

            // Processor info — defaults to 'blumon' for backwards compat with
            // pre-2.31 TPVs that don't send the field. Newer TPVs send 'angelpay'
            // for Nexgo refunds so downstream reports can separate them.
            processor: locked.processor ?? 'blumon',

            // 🛡️ Sin esta línea el `@@unique([venueId, idempotencyKey])` del modelo no protege
            // NADA en los reembolsos: el índice existe desde siempre y nadie lo poblaba, así que
            // dos POST idénticos creaban dos filas. `undefined` (no `null`) para no tocar el
            // comportamiento de los APK viejos, que no mandan llave.
            idempotencyKey: llaveIdempotencia,
            processorData: {
              originalPaymentId: refundData.originalPaymentId,
              // Codex r1 de D2: es la misma tarjeta; si era internacional, la devolución también (el reporte la pone en su renglón).
              // D3 · Codex r1-1: de la fila BLOQUEADA — la foto de entrada puede ser anterior al REST que acreditó el país.
              ...(cobroInternacional(lockedProcessorData) ? { isInternational: true } : {}),
              refundReason: refundData.reason,
              isPartialRefund: refundData.isPartialRefund,
              currency: refundData.currency,
              blumonSerialNumber: refundData.blumonSerialNumber,
              // Parity fields with dashboard/mobile refunds so downstream
              // consumers (backfill script, reports) treat TPV refunds uniformly.
              amountCents: Math.round(refundAmountInPesos * 100),
              amount: refundAmountInPesos,
              // Sólo `true` cuando el decremento inline realmente ganó el claim. El backfill
              // exige además `shiftId`, así que un pendiente sin turno no puede atribuirse dos veces.
              shiftBackfilled: shiftId !== null,
              ...(unclassifiedPriorRefundCents > 0
                ? {
                    shiftAttributionStatus: 'PENDING',
                    shiftAttributionPendingReason: 'UNCLASSIFIED_REFUND_COMPONENT_HISTORY',
                  }
                : {}),
              // 🔴 LA INTENCIÓN DEL CAJERO VIAJA CON EL DINERO cuando no se pudo honrar.
              //
              // Aquí no se puede rechazar —el SDK ya devolvió el dinero, y rechazar dejaría un
              // reembolso REAL sin fila—, así que el reparto se re-encaja. Lo que no puede pasar
              // es que eso sea invisible: el asiento `REFUND_SPLIT_NOT_HONORED` va post-commit y
              // sin `await`, o sea que puede perderse (excepción tragada, proceso que muere) y
              // dejar cero rastro de que alguien pidió respetar la propina. Lo señaló una
              // auditoría adversarial (Codex gpt-6-astra, xhigh, 2026-09-12).
              //
              // Esto se escribe DENTRO de la misma transacción que crea el reembolso: si el
              // reembolso existe, la intención existe. La bitácora sigue —es lo que un dueño
              // audita— pero ya no es la única copia. Y sólo aparece cuando hubo discrepancia:
              // el camino normal no lleva estas llaves.
              ...(reparto.tipRefundCents !== requestedTipCents
                ? {
                    splitHonored: false,
                    requestedTipCents,
                    appliedTipCents: reparto.tipRefundCents,
                    remainingSalesCentsAtRefund: reparto.remainingSalesCents,
                    remainingTipsCentsAtRefund: reparto.remainingTipsCents,
                  }
                : {}),
            },

            // Authorization from Blumon SDK CancelIcc
            authorizationNumber: refundData.authorizationNumber,
            referenceNumber: refundData.referenceNumber,

            // Card identity belongs to the locked original Payment. A legacy
            // request may still send these fields, but it cannot fill or replace
            // durable authority when the original row has nulls.
            cardBrand: locked.cardBrand,
            maskedPan: locked.maskedPan,
            entryMode: locked.entryMode,

            // Fee calculation (no fees on refunds typically)
            feePercentage: new Decimal(0),
            feeAmount: new Decimal(0),
            netAmount: new Decimal(-refundAmountInPesos),
          },
        })

        if (cajaQueAutoriza) {
          await salidaDelReembolsoEnTx(tx, {
            venueId,
            sessionId: cajaQueAutoriza,
            refundPaymentId: refundPayment.id,
            // El cajón sólo ve billetes: venta + propina, como el enganche post-commit.
            amount: new Decimal(esteReembolsoCents).div(100),
            staffId: userId,
            orderId: locked.orderId,
            reason: refundData.reason ?? null,
          })
        }

        if (shiftClaim.pendingReason) {
          await recordPendingPaymentShiftReconciliation(tx, {
            reconciliationEnabled,
            claim: shiftClaim,
            venueId,
            paymentId: refundPayment.id,
            orderId: locked.orderId,
            // Actor de auditoría: identidad autenticada del request, nunca el staffId
            // declarativo del body que controla el cliente.
            staffId: userId,
            channel: 'recordRefund',
            amountPesos: salesRefundPesos.negated(),
            tipPesos: tipRefundPesos.negated(),
            unclassifiedPriorRefundPesos: unclassifiedPriorRefundCents > 0 ? new Decimal(unclassifiedPriorRefundCents).div(100) : undefined,
          })
        }

        // ═══════════════════════════════════════════════════════════════════════
        // Update original payment's processorData with refund tracking
        // ═══════════════════════════════════════════════════════════════════════
        // 🔴 TODO lo de aquí abajo sale de la foto BLOQUEADA (`lockedProcessorData`,
        // `lockedAlreadyRefunded`, `locked.amount`), NUNCA de `processorData` /
        // `alreadyRefunded` / `originalAmountNumber`, que se leyeron con el `findUnique` del
        // STEP 1 — FUERA de la transacción y, por tanto, antes de que existiera candado alguno.
        //
        // Hasta el 3-sep-2026 este bloque validaba con la foto bloqueada y ESCRIBÍA con la
        // vieja, y eso devolvía dinero de más. Cobro de $100, dos reembolsos concurrentes de
        // $60 y $40: los dos leen `refundedAmount = 0` fuera del candado; A escribe 60; B toma
        // el candado, ve correctamente `lockedRemaining = 40` y pasa — pero escribía
        // `0 + 40 = 40`, **borrando los 60 de A** y su historial. Un tercero de $50 leía «40
        // devueltos», pasaba, y salían **$150 sobre $100**.
        //
        // El `FOR UPDATE` de arriba serializa las transacciones, así que la foto bloqueada SÍ
        // ve lo que escribió quien ganó: acumular sobre ella es lo que cierra la carrera. Y el
        // spread tiene que partir de `lockedProcessorData` por lo mismo — con la foto vieja se
        // borra cualquier llave que otro escritor haya puesto en medio (el webhook de AngelPay
        // estampa `angelpayWebhook` sobre esta misma columna: `angelpay-webhook.service.ts`).
        //
        // Prueba: `tests/unit/services/tpv/refund.acumuladoBajoCandado.test.ts`, donde las dos
        // fotos DIFIEREN a propósito (exterior 0, bloqueada 60). Con el mismo valor en ambas la
        // prueba pasaría con el defecto vivo.
        // Se acumula en CENTAVOS ENTEROS y los dos campos persistidos se derivan del MISMO
        // entero (`acumuladoPersistido`): sumar pesos con `+` deriva, y derivar cada campo por
        // su cuenta es cómo empiezan a contradecirse.
        const nuevoDevueltoCents = lockedAlreadyRefundedCents + esteReembolsoCents
        const acumulado = acumuladoPersistido(nuevoDevueltoCents)
        const newRefundedAmount = acumulado.refundedAmount

        // 🔎 Si las dos fotos NO coinciden es que otro reembolso del MISMO cobro entró entre la
        // lectura del STEP 1 y este candado: exactamente la carrera de arriba. Con el defecto
        // vivo esto era invisible; dejarlo dicho es la única forma de saber si pasa de verdad
        // en producción. Importes en PESOS. No cambia el resultado: sólo lo cuenta.
        if (lockedAlreadyRefunded !== alreadyRefunded) {
          logger.warn('Reembolso concurrente sobre el mismo cobro: se acumula sobre la foto BLOQUEADA', {
            venueId,
            originalPaymentId: refundData.originalPaymentId,
            devueltoAlLeerFueraDelCandado: alreadyRefunded,
            devueltoBajoElCandado: lockedAlreadyRefunded,
            esteReembolso: refundAmountInPesos,
            totalDevueltoTrasEste: newRefundedAmount,
          })
        }
        // 🔴 Se compara contra el TOTAL (venta + propina), que es la misma base sobre la que se
        // mide el acumulado. Desde dic-2025 hasta la Task 5r esta línea usaba `locked.amount`
        // —la VENTA sola—, así que con propina el dato PERSISTIDO y el que el historial de la
        // terminal SIRVE se contradecían: devolver $100 de un cobro de $100 + $20 se guardaba
        // como «totalmente reembolsado» mientras `payment.tpv.service.ts:1439`, que recalcula
        // contra `amount + tipAmount`, respondía que no. Mismo cobro, dos respuestas.
        //
        // ⚠️ Sigue leyéndose del candado y no de `originalAmountNumber` por coherencia con el
        // resto del bloque: valen HOY lo mismo siempre —un reembolso nunca toca la columna
        // `amount` del cobro original, crea una fila aparte— y ninguna prueba puede
        // distinguirlas sin fabricar un estado imposible.
        const isFullyRefunded = nuevoDevueltoCents >= lockedTotalCents

        // Build refund history array safely as plain JSON
        const existingHistory = Array.isArray(lockedProcessorData.refundHistory) ? lockedProcessorData.refundHistory : []

        const newRefundEntry = {
          refundId: refundPayment.id,
          amount: refundAmountInPesos,
          reason: refundData.reason,
          staffId: userId,
          timestamp: new Date().toISOString(),
        }

        // Mirror the dashboard/mobile `refunds[]` schema so readers that only know
        // the new format (e.g. `transaction.mobile.service.ts:208`) can aggregate
        // TPV-originated refunds without special casing. Keep `refundHistory`
        // intact for backwards compatibility with legacy readers.
        const existingRefundsArray = Array.isArray(lockedProcessorData.refunds) ? (lockedProcessorData.refunds as Prisma.JsonArray) : []
        const newRefundsEntry = {
          refundPaymentId: refundPayment.id,
          amount: refundAmountInPesos,
          amountCents: esteReembolsoCents,
          reason: refundData.reason,
          at: new Date().toISOString(),
        }

        // Build updated processorData as plain object for Prisma JSON field
        const updatedProcessorData = {
          ...lockedProcessorData,
          // `refundedAmount` (pesos) y `refundedAmountCents` salen del MISMO entero, y su
          // significado es el ÚNICO de `shared/devueltoDeUnCobro.ts`: venta + propina.
          ...acumulado,
          isFullyRefunded,
          lastRefundId: refundPayment.id,
          lastRefundAt: new Date().toISOString(),
          refundHistory: [...(existingHistory as Prisma.JsonArray), newRefundEntry],
          refunds: [...existingRefundsArray, newRefundsEntry],
        } as Prisma.InputJsonValue

        await tx.payment.update({
          where: {
            id: refundData.originalPaymentId,
            venueId,
            orderId: locked.orderId,
            status: TransactionStatus.COMPLETED,
            type: locked.type,
          },
          data: {
            processorData: updatedProcessorData,
          },
        })

        // Mirror dashboard/mobile: create a VenueTransaction row so accounting
        // reports see the outgoing refund alongside the original charge.
        await tx.venueTransaction.create({
          data: {
            venueId,
            paymentId: refundPayment.id,
            type: 'REFUND',
            grossAmount: new Decimal(-refundAmountInPesos),
            feeAmount: new Decimal(0),
            netAmount: new Decimal(-refundAmountInPesos),
            status: 'SETTLED',
          },
        })

        // El decremento de `Shift.totalSales`/`totalTips` NO va aquí: ES el claim del bloque
        // «turno» de arriba, y tiene que ocurrir ANTES del `payment.create` para poder sellar el
        // pago sólo si ganó. Mismo split proporcional, una sola escritura.

        await enqueueRefundPaymentEffectsInTx(tx, refundPayment.id, originalPayment.id)
        // 🔴 D19 (founder 10-nov «A»): si la cuenta todavía debía, el abono devuelto vuelve a deberse. Una vez, aquí, con la orden ya
        // bloqueada (`lockExistingOrderForPayment`, arriba) y sus cobros de este momento; reescribe lo guardado en esta transacción.
        // Una venta cerrada o cubierta no cambia (18-ago). Un replay por llave regresa antes de llegar aquí.
        const saldoReabierto = locked.orderId
          ? await fijarSaldoReabiertoEnTx(tx, {
              venueId,
              orderId: locked.orderId,
              refundPaymentId: refundPayment.id,
              devueltoImporte: new Decimal(reparto.salesRefundCents).div(100),
              devueltoPropina: new Decimal(reparto.tipRefundCents).div(100),
            })
          : undefined
        // Tarjetas de regalo (B1/B2, R2): aquí el SDK YA devolvió el dinero. Una venta de tarjetas sin cancelación iniciada NO se rechaza
        // —dejaría el dinero fuera sin asiento y el sobre vivo—: sus sobres se desactivan y queda una anomalía para revisarla.
        const tarjetas = locked.orderId
          ? await alRegistrarReembolsoEnTx(tx, {
              venueId,
              originalPaymentId: locked.id,
              refundPaymentId: refundPayment.id,
              amount: new Decimal(refundData.amount).div(100),
              staffId: userId,
              dineroYaDevuelto: true,
              // A1 (cierre): la misma aritmética del tope de arriba, en centavos y bajo el candado del cobro.
              devuelveTodoElCobro: esteReembolsoCents >= lockedRemainingCents,
              original: { orderId: locked.orderId, tenderSystemKind: originalPayment.tenderType?.systemKind ?? null },
            })
          : { cuentaCancelada: false }
        // Codex R12-15: el costo negativo del reembolso es una obligación DURABLE (misma transacción, mutex del original).
        await asegurarObligacionDeCostoNegativo(tx, originalPayment.id, refundPayment.id)
        if (anotadaTrasUnCambio)
          await mandarCambiosARevisarEnTx(tx, {
            venueId,
            filas: filasDeReembolso,
            originalPaymentId: locked.id,
            refundPaymentId: refundPayment.id,
            refundCents: esteReembolsoCents,
            staffId: userId ?? null,
          })
        // S7 (opción 1): el saldo a favor de este cobro quedó duplicado con lo que devolvió el banco → anomalía y sobres congelados.
        if (saldoDelCobro)
          await avisarYCongelarSaldoDuplicadoEnTx(tx, {
            venueId,
            originalPaymentId: locked.id,
            refundPaymentId: refundPayment.id,
            refundCents: esteReembolsoCents,
            duplicadoCents: duplicadoCents({
              totalCents: lockedTotalCents,
              devueltoAntesCents: lockedAlreadyRefundedCents,
              esteCents: esteReembolsoCents,
            }),
            folio: originalPayment.order?.orderNumber ?? locked.id.slice(-6),
            staffId: userId,
            saldo: saldoDelCobro,
          })

        // hz:433063d4:D18: el dinero ya salió en la terminal, así que el paquete nunca rechaza aquí. Con renglón de paquete, el caso de la
        // cuenta sale de los números de ahora (la cuenta ya está bloqueada; el caso se toma después). Si la cuenta aparta algo, esta
        // devolución llevó venta y la regla sigue en orden, el folio lleva un aviso (uno por devolución: `refundPaymentId` es único).
        const paquete = locked.orderId ? await estadoDelPaqueteEnTx(tx, { venueId, orderId: locked.orderId }) : null
        if (paquete && locked.orderId) {
          await recalcularCasoDelPaqueteEnTx(tx, {
            venueId,
            orderId: locked.orderId,
            motivo: `Devolución en la terminal ${refundPayment.id}`,
            staffId: userId,
          })
          if (paquete.apartadoCents > 0 && reparto.salesRefundCents > 0 && !paquete.rota)
            await tx.folioPackNotice.create({
              data: { venueId, orderId: locked.orderId, refundPaymentId: refundPayment.id, amountCents: esteReembolsoCents },
            })
        }

        // «Regresa lo que salió menos lo que ya regresó» (28-oct): si con esta devolución la venta queda toda devuelta, lo que vuelve
        // al almacén se decide AQUÍ, bajo el candado de la orden, restando lo que ya regresó por un cambio o por el panel. El stock
        // se aplica después del commit (y el barrido lo recupera). Antes se decidía fuera de la transacción: dos devoluciones a la
        // vez reponían dos veces, y una pieza ya regresada volvía a entrar.
        const regreso =
          locked.orderId && !refundData.noRegresaAlInventario && (await quedaTodaDevueltaEnTx(tx, venueId, locked.orderId, salesRefund))
            ? await anotarRegresoDeLaVentaEnTx(tx, { venueId, orderId: locked.orderId, refundPaymentId: refundPayment.id, staffId: userId })
            : null

        return {
          refundPayment,
          tipRefund,
          salesRefund,
          postCommitAuthority: Object.freeze({
            regreso,
            saldoReabierto: saldoReabierto?.reabre ? saldoReabierto : null,
            orderId: locked.orderId,
            method: locked.method,
            fundsFlow: cajaQueAutoriza ? PaymentFundsFlow.CASH_DRAWER : locked.fundsFlow,
            // Máquina de efectivo: el `PAY_OUT` ya quedó en la transacción; el enganche post-commit no lo repite.
            salidaDeCajaEnTx: cajaQueAutoriza !== null,
            tenderTypeId: locked.tenderTypeId,
            tenderCountsAsCash: locked.tenderCountsAsCash,
            // Tarjetas de regalo (B1 r1): este reembolso dejó en $0 una venta de tarjetas sin pagar y la canceló en la misma tx.
            cuentaDeTarjetasCancelada: tarjetas.cuentaCancelada,
            // 🔴 El reparto que NO se pudo honrar viaja fuera de la transacción para dejar rastro.
            // Va aquí, y no como una escritura dentro de `tx`, por la misma razón que este riel no
            // rechaza: cuando esto corre el procesador YA devolvió el dinero, así que un fallo de
            // la bitácora no puede tumbar la transacción y dejar el reembolso sin asiento.
            repartoNoHonrado:
              reparto.tipRefundCents !== requestedTipCents
                ? Object.freeze({
                    requestedTipCents,
                    appliedTipCents: reparto.tipRefundCents,
                    remainingSalesCents: reparto.remainingSalesCents,
                    remainingTipsCents: reparto.remainingTipsCents,
                    refundCents: esteReembolsoCents,
                  })
                : null,
          }),
        }
      },
      { etiqueta: 'recordRefund', ...ORDER_LOCK_WAIT_BUDGET },
    )

  let transactionResult: Awaited<ReturnType<typeof ejecutarTransaccionDelReembolso>>
  try {
    transactionResult = await ejecutarTransaccionDelReembolso()
  } catch (error) {
    // hz:8c55a053:D1: no cupo bajo el candado (otra devolución entró mientras ésta esperaba). La transacción ya se deshizo.
    if (error instanceof SinSaldoBajoCandado) throw await rechazoSinSaldo(error.datos)
    if (error instanceof ReembolsoGuardadoPorSuGemelo) {
      logger.info('🔄 Refund gemelo — la misma llave se guardó mientras ésta esperaba el candado; se devuelve su fila', {
        venueId,
        idempotencyKey: llaveIdempotencia,
        existingRefundPaymentId: error.fila.id,
        originalPaymentId: refundData.originalPaymentId,
      })
      return respuestaDeReembolsoExistente(error.fila, refundData.originalPaymentId, originalPayment.orderId)
    }
    if (error instanceof ConflictError && error.code === 'REFUND_AUTHORITY_UNAVAILABLE') {
      const reassignmentWasRecorded = await refundAuthorityReassignmentWasRecorded(prisma, {
        venueId,
        orderId: originalPayment.orderId,
        sourceOrderUpdatedAt: originalPayment.order?.updatedAt ?? null,
      })
      if (reassignmentWasRecorded) {
        await recordRefundAuthorityReconciliation(prisma, {
          venueId,
          paymentId: refundData.originalPaymentId,
          expectedOrderId: originalPayment.orderId,
          staffId: userId ?? null,
          channel: 'recordRefund',
        })
        throw new ConflictError(
          'El cobro cambió mientras iniciaba el reembolso. Verifica su asignación antes de continuar.',
          'REFUND_AUTHORITY_CHANGED',
        )
      }
      throw error
    }
    // 🔴 La carrera que el STEP 1.5 no puede cubrir: dos reintentos del MISMO reembolso
    // pueden leer ambos `null` allá arriba y llegar los dos al `create`. Lo único que los
    // separa es el índice único de la base. El perdedor NO puede devolver un 500: su cola
    // lo reintentaría para siempre contra una fila que YA existe, y el cajero vería un
    // reembolso «pendiente» eterno bloqueando el cierre.
    //
    // 🔴 Y tiene que ser el índice DE LA LLAVE. La misma transacción puede violar el PK de
    // `Payment` o los únicos de `VenueTransaction`; aceptar cualquier `P2002` devolvería 201
    // sobre una transacción que nunca se escribió.
    if (
      llaveIdempotencia &&
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === 'P2002' &&
      chocoLaLlaveDeIdempotencia(error)
    ) {
      const ganador = await buscarReembolsoPorLlave(venueId, llaveIdempotencia)
      // 🔴 El MISMO guardia que el camino rápido: arreglar sólo aquél dejaba esta puerta abierta
      // y una venta concurrente con la misma llave se habría devuelto como reembolso exitoso.
      //
      // ⚠️ Si el ganador NO pasa el guardia se propaga el error, y eso es un 500 del que la
      // terminal de hoy NO se recupera: `RefundRecorder` convierte los 5xx en fallo, borra el
      // contexto y pide conciliación manual. Antes escribí aquí que «se cura solo» y era FALSO.
      // Con la llave derivada de (llave, pago, monto) esta rama es inalcanzable salvo colisión
      // de SHA-256: un choque significa que la petición es idéntica, y entonces el ganador SÍ
      // pasa el guardia y se devuelve su fila.
      if (ganador && esReembolsoDe(ganador, refundData.originalPaymentId)) {
        logger.info('🔄 Refund P2002 — otra petición ganó la carrera; se devuelve su fila', {
          venueId,
          idempotencyKey: refundData.idempotencyKey,
          existingRefundPaymentId: ganador.id,
        })
        return respuestaDeReembolsoExistente(ganador, refundData.originalPaymentId, originalPayment.orderId)
      }
    }
    throw error
  }

  const result = transactionResult.refundPayment
  const postCommitAuthority = transactionResult.postCommitAuthority
  olvidarDevolucionEnTerminal(refundData.originalPaymentId, refundData.terminalSerial)

  // D649 segunda vuelta: la sesión de vales estaba tomada por otra caja al reabrir el saldo; se sube ahora, ya sin la cuenta. Sin
  // `await`: espera a que esa otra transacción termine. No lanza.
  if (postCommitAuthority.saldoReabierto?.sesionDeValesOcupada)
    void subirVersionDeValesTrasCommit({ venueId, sessionId: postCommitAuthority.saldoReabierto.sesionDeValesOcupada })

  logger.info('Refund payment created', {
    refundPaymentId: result.id,
    originalPaymentId: refundData.originalPaymentId,
    amount: refundAmountInPesos,
  })

  // Fase 2 de la unificación de caja: el reembolso en efectivo desde la TPV BAJA el cajón.
  // Sus gemelos `refund.mobile` y `refund.dashboard` ya lo hacían; éste no, y devolver $200
  // desde la PAX dejaba el esperado $200 arriba ⇒ SOBRANTE falso al cerrar. El helper decide
  // con la semántica del pago REAL (fundsFlow → tender → legacy); tarjeta = NOT_DRAWER_CASH.
  // Después del commit y fail-open: el dinero ya salió, el cajón sólo lo refleja. La venta de la máquina ya lo dejó en la transacción.
  try {
    if (!postCommitAuthority.salidaDeCajaEnTx)
      await postCashRefundToDrawer({
        venueId,
        refundPaymentId: result.id,
        // Varias cajas (D-M15): sale del cajón de la caja guardada en el reembolso.
        caja: cajaDelPago(result),
        orderId: postCommitAuthority.orderId,
        // 🔴 El cajón sólo ve BILLETES: sale la venta MÁS la propina devuelta. El Payment
        // del reembolso guarda el split contable (`amount` = venta, `tipAmount` = propina),
        // pero el CASH_SALE original entró como `amount + tipAmount`, así que pasar sólo la
        // venta dejaba el esperado arriba por el importe de la propina ⇒ faltante inventado
        // al cerrar. Misma convención que `refund.dashboard` (pasa el total) y `refund.mobile`.
        amount: new Decimal(result.amount).plus(new Decimal(result.tipAmount ?? 0)),
        reason: refundData.reason ?? null,
        method: postCommitAuthority.method,
        fundsFlow: postCommitAuthority.fundsFlow,
        tenderTypeId: postCommitAuthority.tenderTypeId,
        tenderCountsAsCash: postCommitAuthority.tenderCountsAsCash,
        staffId: userId,
        staffName: null,
      })
  } catch (err) {
    logger.error('[CASH-DRAWER] Falló registrar el reembolso en el cajón (el reembolso NO se afecta)', {
      refundPaymentId: result.id,
      error: err instanceof Error ? err.message : String(err),
    })
  }

  // 🔴 EL REPARTO QUE NO SE PUDO HONRAR SE AUDITA, porque aquí no se puede rechazar.
  //
  // El riel del dashboard sí rechaza (ahí el dinero no se ha movido todavía); en la terminal
  // rechazar dejaría un reembolso REAL sin fila. Pero que el reequilibrio sea inevitable no lo
  // vuelve invisible: el cajero desmarcó «Incluir propina» y aun así se tomó propina del mesero.
  // Hasta el 2026-09-12 eso sólo dejaba un `logger.warn`, que nadie lee. Se registra como
  // ANOMALÍA —el criterio de la casa— y por eso el camino normal no escribe nada.
  const repartoNoHonrado = postCommitAuthority.repartoNoHonrado
  if (repartoNoHonrado) {
    const enPesos = (centavos: number) => (centavos / 100).toFixed(2)
    void logAction({
      staffId: userId,
      venueId,
      action: 'REFUND_SPLIT_NOT_HONORED',
      entity: 'Payment',
      entityId: result.id,
      data: {
        originalPaymentId: refundData.originalPaymentId,
        refundPesos: enPesos(repartoNoHonrado.refundCents),
        requestedTipPesos: enPesos(repartoNoHonrado.requestedTipCents),
        appliedTipPesos: enPesos(repartoNoHonrado.appliedTipCents),
        remainingSalesPesos: enPesos(repartoNoHonrado.remainingSalesCents),
        remainingTipsPesos: enPesos(repartoNoHonrado.remainingTipsCents),
        source: 'TPV',
      },
    })
  }

  void logAction({
    staffId: userId,
    venueId,
    action: 'REFUND_CREATED',
    entity: 'Payment',
    entityId: result.id,
    data: {
      amount: Number(refundAmountInPesos),
      reason: refundData.reason,
      method: postCommitAuthority.method,
      source: 'TPV',
    },
  })

  // D19: la cuenta todavía debía y este reembolso devolvió un abono: vuelve a deberse.
  if (postCommitAuthority.saldoReabierto && postCommitAuthority.orderId) {
    avisarQueCambioLaCuenta(venueId, postCommitAuthority.orderId) // hz:d9cc7052:D2: el plano de mesas dice lo que falta
    void logAction({
      staffId: userId,
      venueId,
      action: 'ORDER_BALANCE_REOPENED_BY_REFUND',
      entity: 'Order',
      entityId: postCommitAuthority.orderId,
      data: {
        refundPaymentId: result.id,
        reopenedAmount: postCommitAuthority.saldoReabierto.reopenedAmount.toNumber(), // pesos
        reopenedTipAmount: postCommitAuthority.saldoReabierto.reopenedTipAmount.toNumber(),
        source: 'TPV',
        // D649: la sesión de vales que se puso al día (versión, y PARTIALLY_PAID si seguía MATERIALIZED).
        ...(postCommitAuthority.saldoReabierto.sesionDeVales ? { sesionDeVales: postCommitAuthority.saldoReabierto.sesionDeVales } : {}),
        ...(postCommitAuthority.saldoReabierto.sesionDeValesOcupada
          ? { sesionDeValesSubidaTrasCommit: postCommitAuthority.saldoReabierto.sesionDeValesOcupada }
          : {}),
      },
    })
  }

  // Tarjetas de regalo (B1 r1, fix 1): si este reembolso cerró una venta de tarjetas sin pagar, se avisa como `deleteOrder`.
  if (postCommitAuthority.cuentaDeTarjetasCancelada && postCommitAuthority.orderId) {
    await avisarVentaDeTarjetasCanceladaPorReembolso({
      venueId,
      orderId: postCommitAuthority.orderId,
      refundPaymentId: result.id,
      staffId: userId,
    })
  }

  // El referido NO se revierte aquí: su obligación ya quedó encolada en la transacción de la devolución
  // (`enqueueRefundPaymentEffectsInTx`) y la cumple el worker (A6 F4, Codex bloque A r1).

  // ═══════════════════════════════════════════════════════════════════════════
  // STEP 4.5: Restock inventory when this refund fully reverses the order (Bug B)
  // ═══════════════════════════════════════════════════════════════════════════
  // Historically the TPV refund path never returned inventory, so every refund
  // of an inventory-tracked product silently under-counted stock. TPV refunds
  // are amount-based (no per-item breakdown), so we restock the order's items
  // only once the cumulative refunds reach the order total — i.e. the whole
  // order is reversed. Non-blocking (a restock failure must not fail the refund)
  // and processor-agnostic, so it covers both AngelPay and Blumon refunds.
  const regreso = postCommitAuthority.regreso
  if (regreso && postCommitAuthority.orderId) {
    try {
      if (regreso.postingId) await applyCustomerReturnPosting(regreso.postingId, userId)
      if (regreso.recetas.length)
        await restockOrderItems({
          venueId,
          orderId: postCommitAuthority.orderId,
          refundPaymentId: result.id,
          staffId: userId,
          items: regreso.recetas,
        })
      logger.info('Order fully refunded — inventory return posted', {
        orderId: postCommitAuthority.orderId,
        refundPaymentId: result.id,
        postingId: regreso.postingId,
        recetas: regreso.recetas.length,
      })
    } catch (error) {
      // Never fail the refund because restock failed — the money movement already succeeded. El barrido aplica el posting.
      logger.error('Failed to restock inventory on full refund', {
        refundPaymentId: result.id,
        orderId: postCommitAuthority.orderId,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // STEP 5: Create negative TransactionCost for refund (for accurate profit reporting)
  // ═══════════════════════════════════════════════════════════════════════════
  try {
    // Codex R13-5: crea el costo negativo si falta y PROYECTA el reembolso (Payment y VenueTransaction) desde el costo persistido.
    await costearYProyectarReembolso(result.id, refundData.originalPaymentId)
    logger.info('Refund TransactionCost created', { refundPaymentId: result.id })
  } catch (error) {
    // Don't fail the refund if TransactionCost creation fails
    logger.error('Failed to create refund TransactionCost', { error, refundPaymentId: result.id })
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // STEP 6: Revertir el sello que esta venta había otorgado
  //
  // 🔴 Sin esto el cliente avanza en su cartilla por una compra que devolvió, y acaba
  // cobrando un premio que no se ganó.
  //
  // 🔴 En try/catch a propósito, igual que el recibo de abajo: cuando esto corre, el
  // dinero YA se devolvió al cliente. Si un fallo al revertir el sello propagara, el
  // reembolso se vería fallido con el dinero fuera — infinitamente peor que un sello
  // de más. La reversión es idempotente, así que se puede reintentar después.
  //
  // 🔴 Sin `await` (24-oct, Codex D3-r1 #2): la reversa espera los candados de la venta y del cliente (los puntos de un cobro
  // en curso pueden retener el de la venta), y la terminal corta la llamada a los 12 s: vería pendiente una devolución ya
  // registrada. Igual que el POS, el panel y Uber.
  // ═══════════════════════════════════════════════════════════════════════════
  const orderIdDelSello = postCommitAuthority.orderId
  import('../wallet/stampLedger.service')
    .then(({ reverseStampForOrder }) => reverseStampForOrder(venueId, orderIdDelSello))
    .catch(error => {
      logger.error('No se pudo revertir el sello de una venta reembolsada', {
        venueId,
        orderId: orderIdDelSello,
        refundPaymentId: result.id,
        error: error instanceof Error ? error.message : String(error),
      })
    })

  // ═══════════════════════════════════════════════════════════════════════════
  // STEP 7: Generate digital receipt for refund
  // ═══════════════════════════════════════════════════════════════════════════
  let digitalReceipt = null
  try {
    const receipt = await generateDigitalReceipt(result.id)
    digitalReceipt = {
      id: receipt.id,
      accessKey: receipt.accessKey,
      // 💸 Add ?refund=true for frontend to detect refund and apply appropriate styling
      receiptUrl: `${process.env.FRONTEND_URL || 'https://dashboardv2.avoqado.io'}/receipts/public/${receipt.accessKey}?refund=true`,
      // 🧾 Same "can this ticket self-invoice" check as the original payment/order receipt.
      // Hot payment path: resolveAutofacturaAvailable never throws — any lookup error → false.
      autofacturaAvailable: await resolveAutofacturaAvailable(postCommitAuthority.orderId),
    }
    logger.info('Refund digital receipt generated', { receiptId: receipt.id })
  } catch (error) {
    // Don't fail the refund if receipt generation fails
    logger.error('Failed to generate refund receipt', { error, refundPaymentId: result.id })
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // STEP 8: Return response matching Android app's expected format
  // ═══════════════════════════════════════════════════════════════════════════
  return {
    id: result.id,
    originalPaymentId: refundData.originalPaymentId,
    // Total refund = abs(amount) + abs(tipAmount). Since the tip-split fix
    // (2026-04-19) Payment.amount holds only the sale portion and tipAmount
    // holds the tip portion. TPV Android expects the TOTAL refund amount.
    amount: Math.abs(Number(result.amount)) + Math.abs(Number(result.tipAmount ?? 0)),
    status: result.status,
    authorizationNumber: result.authorizationNumber,
    referenceNumber: result.referenceNumber,
    digitalReceipt,
  }
}

/**
 * ¿Este refund CRUZA el umbral de "orden completamente reembolsada" (y por
 * tanto debe reponer inventario)?
 *
 * La mercancía se mide como `max(0, total − propina)`: `Order.total` incluye la
 * propina acumulada, mientras los refunds suman solo la parte de VENTA
 * (`Payment.amount`; la propina reembolsada viaja aparte). Cruza exactamente UNA
 * vez: el refund cuyo acumulado alcanza la mercancía; los siguientes ya no
 * (idempotencia del restock entre parciales). Mercancía 0 (cuenta 100% propina)
 * jamás repone.
 */
export function crossedFullRefundThreshold(params: {
  orderTotal: number
  orderTipAmount: number
  totalRefundedSale: number
  salesRefundThisTime: number
}): boolean {
  const merchandiseTotal = Math.max(0, params.orderTotal - params.orderTipAmount)
  if (merchandiseTotal <= 0.01) return false
  const beforeThisRefund = params.totalRefundedSale - params.salesRefundThisTime
  return beforeThisRefund < merchandiseTotal - 0.01 && params.totalRefundedSale >= merchandiseTotal - 0.01
}
