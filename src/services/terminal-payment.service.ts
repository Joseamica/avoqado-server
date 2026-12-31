/**
 * Terminal Payment Service
 *
 * Bridges POS HTTP requests (iOS/Android/Desktop) to TPV terminals via Socket.IO.
 * POS sends POST → backend holds connection → emits to terminal →
 * terminal processes payment → emits result → backend resolves HTTP response.
 *
 * Concurrency (arbitration): a physical PAX runs ONE EMV transaction at a time.
 * The durable `TerminalPaymentRequest` row + its partial UNIQUE index on
 * terminalId (active statuses only) is the authoritative per-terminal mutex —
 * correct across process restarts and multiple server instances. The in-memory
 * `pendingPayments` Map is ONLY the transport that resolves the long-poll; it is
 * never the source of truth. Recovery (result lost, restart, TPV crash) is via
 * the row: the TPV's idempotent REST payment-record closes it, and a watchdog
 * reconciles stale rows against the Payment table (holding the slot on UNKNOWN,
 * never freeing it blind — which would risk a double charge).
 * See Avoqado-HQ/specs/2026-07-11-terminal-payment-arbitration.md.
 */

import { v4 as uuidv4 } from 'uuid'
import { Prisma, TerminalPaymentRequestStatus, TransactionStatus, PaymentMethod, PaymentType } from '@prisma/client'
import type { TerminalPaymentRequest as FilaDeCobroRemoto } from '@prisma/client'
import prisma from '../utils/prismaClient'
import { terminalRegistry, normalizeTerminalId } from '../communication/sockets/terminal-registry'
import { PATRON_SQL_TRIM_COMO_JS } from '../utils/terminalSerial'
import { estadoBancarioSql, rechazoDelIntentoSql } from './tpv/estadoBancario'
import { cobradoQueCubreEnTx } from './shared/saldoReabiertoAlReembolsar'
import {
  candadoDeIntento,
  candadoDeSolicitud,
  llaveDeIntento,
  NS_CANDADO_INTENTO,
  NS_CANDADO_SOLICITUD,
  OPCIONES_DE_TRANSACCION_DEL_INTENTO,
} from './tpv/candadoDeIntento'
import { puertaDelDinero } from './tpv/avisosNoGuardados'
import { solicitudDelRegistro } from './tpv/identidadDelCobro'
import {
  hayAprobadoVinculadoSql,
  aprobadoVinculadoDeLaFilaSql,
  evidenciaDeConciliacionDeLaFilaSql,
  hayDineroConEstaLlaveSql,
  hayDineroDeSusIntentosSql,
  hayDineroDeEstosIntentosSql,
  hayEvidenciaDeConciliacionSql,
  pagoLigadoDeLaFilaSql,
  hayPagoLigadoSql,
  pagosLigados,
  porQueHayEvidenciaPositiva,
  contradiccionDeProcedenciaSql,
  sinPagoLigadoSql,
  sinVetoDeDineroSql,
} from './tpv/evidenciaPositivaSql'
import { aprobadosDelMotorSql, cobradosDelMotorSql, esFolioDelMotor } from './tpv/avisoDelMotorSql'
import { withDeadlockRetry } from '../utils/serializableRetry'
import { utcTs, utcTsOrNull } from '../utils/sqlDates'
import { getContext, runOutsideContext, runWithContext } from '../observability/executionContext'
import { sondaReportoActiva } from './tpv/sondaActiva'
import socketManager from '../communication/sockets/managers/socketManager'
import logger from '../config/logger'
import { VENUE_SALES_DISABLED } from '@/utils/ventasApagadas'
import { NON_OPERATIONAL_VENUE_STATUSES, venueStatusMessage } from '@/lib/venueStatus.constants'
import AppError, {
  BadRequestError,
  ConflictError,
  OrderAlreadyPaidError,
  TerminalBusyError,
  TerminalPaymentAdmissionRetryError,
  TerminalUnavailableError,
  type TerminalBusyBlockingRequest,
} from '../errors/AppError'
import { exigirImporteQueRespete, resolveTerminalRefundTarget } from './tpv/terminalRefundTarget'
import {
  centavosYaDevueltos,
  esCantidadNoNegativaEnCentavos,
  esCantidadPositivaEnCentavos,
  repartoDelReembolso,
} from './shared/devueltoDeUnCobro'
import { exigirQueNoRijaSoloSaldoEnTerminal } from './storeCredit/soloSaldoEnTerminal'
import { aperturaEnviada, marcarDevolucionEnTerminal, olvidarAperturaRechazada } from './storeCredit/terminalRefundMarker'
import { lockExistingOrderForPayment, ORDER_LOCK_WAIT_BUDGET } from './shared/paymentShiftClaim'
import { esRappiEnEfectivo, MENSAJE_RAPPI_SOLO_EFECTIVO } from './shared/rappiEfectivoGuard'
import { TECHO_DE_LA_RANURA_MS, techoCumplidoSql, TOPE_DEL_BARRIDO_DEL_TECHO, VENTANA_DE_EJECUCION_MS } from './tpv/techoDeEjecucionViva'
import { computeOrderBalance } from './shared/orderBalance'
import { isCardOnlineOrderInTx, MENSAJE_PAGADO_CON_TARJETA, ONLINE_ORDER_PAID_BY_CARD } from './online-ordering/card/guards'
import { exigirCancelacionParaDevolverEnTerminal } from './giftCards/giftCardCancel.service'
import { ventaDeTarjetasSeDevuelveCompleta } from './giftCards/giftCardErrors'
import { INSTANCIA } from '../utils/instancia'
import { retry, shouldRetryDbConnectionError } from '../utils/retry'
import { logAction } from './dashboard/activity-log.service'
import { sendOpsAlert } from './alerts/opsAlert.service'
import { getVenuesEstrictos } from './terminal-payment-strictness'
import {
  APROBADO_SIN_REGISTRO_MS,
  entrarSinRespuesta,
  SIN_FINAL_TRAS_ACUSE_MS,
  sinRespuestaMs,
  TOPE_DE_UNA_LLAMADA_AL_SDK_MS,
  SIN_ACUSE_TRAS_ENVIO_MS,
  TOPE_DE_INTENTOS_POR_SOLICITUD,
  TOPE_SIGO_TRAS_CANCEL_MS,
  type CausaSinRespuesta,
} from './tpv/sinRespuesta'
import {
  procedenciaDelPagoDeSolicitud,
  whereElegibleComoCobroDeSolicitud,
  type PagoConProcedencia,
} from './shared/procedenciaDelPagoDeSolicitud'
import { textoDeCuentaAnulada } from './shared/cuentaCancelada'

export interface TerminalPaymentRequest {
  terminalId: string
  amountCents: number
  tipCents?: number
  rating?: number
  skipReview?: boolean
  /** La caja que cobra se encarga de la calificación. Sólo se guarda: ni viaja a la terminal ni distingue una réplica. */
  posHandlesReview?: boolean
  orderId?: string
  venueId: string
  requestedBy: string // userId
  senderDeviceName?: string
  processedByStaffId?: string
  requestId?: string // Client-generated for cancel tracking + idempotency
  /**
   * El cliente que el cajero eligió en el POS para esta venta.
   *
   * 🔴 Se persiste en la fila y NO se manda a la terminal. La TPV registra el cobro con
   * su propio payload (que no lleva cliente), así que sin esto la venta con TARJETA nace
   * anónima mientras la misma venta en efectivo sí lleva cliente. Mandarlo por el socket
   * sería PII viajando al aparato sin ningún consumidor — y obligaría a desplegar la TPV
   * (3-5 días por la firma PAX) para un arreglo que es sólo del server.
   */
  customerId?: string | null
  /** hz:f0195707:D2: el código de quien recomendó. Como `customerId`: se guarda en la fila y nunca se emite a la terminal. */
  referralCode?: string
  /**
   * 🔴 hz:e9ce0be7:D53 · lo que debía la cuenta (centavos, sin propina) cuando la caja armó ESTE cobro: el `remainingBalance` que le
   * devolvió el servidor al armar la venta de vales. Opcional: sólo lo manda ANDROID nuevo en el cobro de vales; las apps
   * publicadas no lo mandan y la admisión queda igual. Si el saldo guardado de la orden ya no es ése (alguien abonó en el panel
   * mientras se cobraba), no se cobra: 412 `ORDER_BALANCE_CHANGED`, con lápida y antes de tocar la terminal.
   */
  expectedBalanceBeforeCents?: number
  /**
   * 🔴 hz:bdd815fd:D5 · lo que faltaba de la cuenta (centavos, sin propina) según la pantalla que abrió ESTE cobro: el
   * `preBillBalance.remainingBalanceCents` de «Pedidos → detalle» (`saldoPorCobrar`). Distinto de [expectedBalanceBeforeCents]: ése
   * se compara con la columna guardada `Order.remainingBalance`, y la columna se descuadra con la propina (unos escritores guardan
   * `Order.total` con ella y otros sin ella), así que frenaría cobros buenos. Éste se compara con lo que falta calculado bajo el
   * candado con la MISMA cuenta que la pantalla (`faltaCents` de D7). Opcional: las apps publicadas no lo mandan y nada cambia.
   */
  expectedRemainingCents?: number
}

export interface TerminalPaymentResult {
  requestId: string
  status: 'success' | 'failed' | 'cancelled' | 'timeout'
  /** Per-result evidence; legacy negative outcomes remain uncertain without it. */
  outcomeEvidence?: 'PRE_AUTHORIZATION' | 'PROCESSOR_DECLINED'
  /**
   * Lo que la TERMINAL contestó antes de que el servidor degradara el resultado a `timeout` por venir sin evidencia (o su
   * propio `timeout`: «no pude verificar»). Se conserva sólo para diagnóstico y bitácora (qué código del SDK fue); NUNCA
   * acredita nada. Su presencia es lo que distingue TIMED_OUT (la terminal contestó: entra en la ventana de confirmación)
   * de UNKNOWN (nadie afirmó nada útil).
   */
  terminalResult?: { status: 'failed' | 'cancelled' | 'timeout'; errorMessage: string | null; outcomeEvidence: string | null }
  /**
   * Codex r1 (P1-D): lo que la TERMINAL AFIRMÓ en un `success` que el servidor no pudo acreditar (Payment inexistente o no
   * elegible, o error verificando). Se conserva tal cual —sólo las llaves presentes— al degradar a `timeout` SIN `terminalResult`
   * (la fila queda UNKNOWN, fuera de la ventana): la declaración del cajero lo lee como señal positiva y NO cierra encima. Un
   * negativo posterior de la terminal (camino `late`) reemplaza el sobre entero y lo pierde — coherente con el ruling (c) de la
   * Task 2: la terminal que contradice su propio `success` con un negativo sin evidencia entra en la ventana, y ahí el veto
   * bancario y `findReconcilablePayment` protegen el dinero.
   */
  claimedSuccess?: Record<string, unknown>
  /** La espera se cerró porque el cajero canceló desde el POS. Interna: el controlador baja el log a info y NO la expone. */
  cancelRequested?: true
  /** Cobro simple · S1: por qué quedó «sin respuesta» (en el sobre y, al cerrarla, en la respuesta). Aditivo. */
  noChargeCause?: CausaSinRespuesta
  paymentId?: string
  transactionId?: string
  cardDetails?: {
    lastFour?: string
    brand?: string
    entryMode?: string
  }
  errorMessage?: string
  receipt?: {
    receiptUrl?: string
    receiptAccessKey?: string
  }
}

export interface TerminalPaymentStatus {
  requestId: string
  venueId: string
  terminalId: string
  status: TerminalPaymentRequestStatus
  amount: number // PESOS (major units)
  tip: number // PESOS
  orderId: string | null
  paymentId: string | null
  senderDevice: string | null
  lateResult: boolean
  cancelDisposition?: string | null
  /**
   * Crudo, sólo diagnóstico. Una lápida de admisión sale FAILED con `REJECTED_…`: prueba que ese cobro no se creó
   * (las apps publicadas sólo leen `status` y con FAILED sueltan su llave).
   */
  failureCode?: string | null
  /* §8 C.1 — desenlace canónico. ADITIVO: opcionales, y `status` conserva sus valores de siempre. Un cliente nuevo
   * decide con `outcome`; los publicados siguen decidiendo con `status`, que se traduce para protegerlos. */
  outcome?: TerminalOutcome
  outcomeEvidence?: TerminalOutcomeEvidence | null
  evidenceClass?: TerminalEvidenceClass | null
  reconciliationRequired?: boolean
  /**
   * 🔴 El texto que el POS debe pintar, y SÓLO cuando lo escribió el SERVIDOR.
   *
   * Hoy se expone únicamente para `BANK_DECLINED` (el rechazo que el webhook del procesador acredita), donde
   * el servidor ya traduce el código del banco a nuestras palabras: «No tiene fondos suficientes», «No se leyó
   * bien la tarjeta: vuelve a pasarla». Sin esto el POS pinta su genérico y ese motivo —que es lo único
   * accionable para el cajero— nunca llega a la pantalla.
   *
   * Deliberadamente NO se expone el `errorMessage` de otros desenlaces: ésos los escribe la terminal o el SDK,
   * y la regla del repo es que el mensaje de un rechazo lo escribe el servidor.
   */
  errorMessage?: string | null
  /**
   * Cobro simple · S1: por qué quedó «no cobrado» por silencio (`NO_RESPONSE` · `ACK_TIMEOUT` · `TERMINAL_GONE`). ADITIVO y sólo con
   * `outcomeEvidence: NO_EVIDENCE_AFTER_WINDOW`: las apps publicadas lo ignoran y pintan ese desenlace como «puedes volver a cobrar».
   */
  noChargeCause?: CausaSinRespuesta | null
  createdAt: string // ISO
  updatedAt: string // ISO
}

/* S6 (checkpoint 1 del webhook): lo que la TERMINAL puede saber de SU intento. El resultado del INTENTO (el Payment
 * cuya llave es este `attemptId`, nunca el de otro) va aparte del estado de la SOLICITUD (la proyección de siempre).
 * Ningún valor de `AttemptOutcome` significa «no cobrado»: `NOT_RECORDED` es «este servidor no tiene dinero registrado
 * para este intento», y la evidencia del procesador viaja aparte (`DECLINED` tampoco es final: S7 admite un `approved`
 * posterior del mismo intento). */
/**
 * Checkpoint 2 · N0: la capacidad del servidor viaja EN la solicitud. La TPV sólo espera el ACK del vínculo intento→solicitud (S1,
 * `terminal:payment_attempt_opened`) si la solicitud que está cobrando trae `attemptLinkVersion ≥ 1`; una solicitud entregada o
 * reentregada por un servidor anterior (rollback, staging) no la trae y la terminal sigue por el camino legacy sin pagar la espera.
 * Va en los DOS payloads (entrega fresca y replay). Aditivo: ningún campo se quita.
 */
export const TERMINAL_ATTEMPT_LINK_VERSION = 1

export type AttemptOutcome = 'RECORDED' | 'SECOND_CAPTURE_EVIDENCE' | 'REFERENCE_COLLISION_EVIDENCE' | 'NOT_RECORDED'
export type AttemptProcessorEvidence = 'APPROVED' | 'DECLINED' | 'NONE'

export interface TerminalAttemptStatus {
  attemptId: string
  /** `null` en un cobro LOCAL (iniciado en la terminal): no hay solicitud del POS. El espejo del cliente ya lo tolera. */
  requestId: string | null
  attempt: {
    attemptId: string
    outcome: AttemptOutcome
    /** El Payment de ESTE intento (`idempotencyKey === attemptId`), o null. Nunca el ganador de otro intento. */
    paymentId: string | null
    paymentStatus: TransactionStatus | null
    recordedVia: 'terminal' | 'webhook' | null
    amountCents: number | null
    tipCents: number | null
    /** `true` sólo si el Payment de este intento es el que cerró la solicitud. */
    isWinner: boolean
    /** En `SECOND_CAPTURE_EVIDENCE`: el Payment que sí ganó la solicitud (el dinero de este intento se concilia). */
    winnerPaymentId: string | null
    processorEvidence: AttemptProcessorEvidence
    processorEvidenceAt: string | null
    /** Existe un Payment con la llave del intento que NO es atribuible a esta solicitud/terminal: se conservó la incertidumbre. */
    paymentContradiction: boolean
    /** Existe evidencia del procesador para este intento con el serial de OTRA terminal: no cuenta, y se declara. */
    evidenceContradiction: boolean
    /**
     * Hay evidencia del procesador de este intento que no se pudo atribuir a NADIE (sin vínculo y sin serial). No es
     * evidencia propia ni contradicción, pero existe — y mientras exista, una `resolution` NO puede usarse para soltar
     * la venta (Codex P1-3, 22-sep). Campo ADITIVO: un cliente que no lo conozca se comporta como antes.
     */
    unattributedEvidence: boolean
    /** `null` sin vinculo (cobro local). */
    linkedAt: string | null
    /**
     * La declaración del cajero «no se presentó tarjeta» sobre ESTE intento, o `null` si nadie declaró (22-sep).
     * 🔴 Es lo que destraba un cobro LOCAL: la señal de liberación que el cliente lee hoy viaja dentro de
     * `request.outcome`, y aquí no hay `request`. Campo ADITIVO: un APK de la calle lo ignora y se comporta igual.
     * Con solicitud sale del vínculo; sin ella, de `TerminalAttemptResolution`. Una aprobación tardía NO la borra:
     * conviven, y la contradicción se ve en `processorEvidence`.
     */
    resolution: unknown | null
  }
  /** `null` en un cobro LOCAL: no hay solicitud que proyectar. */
  request: (TerminalPaymentStatus & { closedVia: string | null; winnerAttemptId: string | null }) | null
}

/**
 * §8 C.2 — lo que contesta el POST de cancelación. `cancelIntent` dice si la INTENCIÓN quedó guardada; `payment` es
 * la MISMA proyección del GET, releída tras el CAS, para que el POS no tenga que adivinar el estado con un booleano.
 *
 * - `RECORDED`: la fila quedó en CANCEL_REQUESTED (sigue ocupando la terminal: cancelar no prueba que no se cobró).
 * - `ALREADY_FINAL`: existe, pero el CAS no aplicó — ya tenía desenlace, o no está en esa terminal. Lo aclara `payment`.
 * - `NOT_FOUND`: no hay fila con ese `requestId` en este establecimiento.
 * - `MISSING_REQUEST_ID`: sin identidad no se cancela un cobro cualquiera que esté vivo en la terminal.
 */
export interface CancelPaymentOutcome {
  cancelIntent: 'RECORDED' | 'ALREADY_FINAL' | 'NOT_FOUND' | 'MISSING_REQUEST_ID'
  /** Emitido a un socket del registro. NO prueba que la terminal lo recibiera. */
  cancelEmitted: boolean
  payment: TerminalPaymentStatus | null
}

export interface TerminalReceiptPrintRequest {
  terminalId: string
  venueId: string
  requestedBy: string
  requestId?: string
  receipt: Record<string, unknown>
}

export interface TerminalReceiptPrintResult {
  requestId: string
  status: 'success' | 'failed' | 'timeout'
  errorMessage?: string
}

export interface TerminalRefundRequest {
  terminalId: string
  venueId: string
  paymentId: string
  requestedBy: string
  requestId?: string
  reason?: string
  /**
   * hz:15ec4b14:D7: cuánto eligió la caja, en centavos y con la propina incluida. Sin él (cajas viejas, el asistente) la terminal abre con
   * todo lo que queda, como siempre.
   */
  amountCents?: number
  /** Cuánto de `amountCents` es propina. Sin él, la terminal la reparte como cuando la abre una persona. */
  tipRefundCents?: number
  /**
   * «Sólo saldo a favor» (spec 2026-10-30-saldo-a-favor §5.5): con el interruptor prendido, la excepción que marcó la cajera
   * (`DEFECTIVE` · `ACCIDENTAL_CHARGE` · `FRAUDULENT_CHARGE` · `CANCELLED_ORDER`). Opcional: apps viejas no lo mandan.
   */
  storeCreditOnlyException?: string
  /** D1: la ruta del POS lo prende para una app publicada que no sabe de «Sólo saldo a favor» (`posSinSoloSaldo.ts`). El MCP, nunca. */
  posSinSoloSaldo?: boolean
}

/**
 * 🔑 El desenlace de este evento es "¿se abrió la devolución en la terminal?",
 * NO "¿se devolvió el dinero?". La devolución la termina una persona en el
 * aparato (en Blumon hay que volver a pasar la tarjeta) y puede tardar
 * minutos; quedarse esperando eso congelaría al cajero. Cuando el dinero se
 * mueve, la propia TPV lo registra por la ruta REST de reembolsos que ya
 * existe, y ahí es donde aparece en Avoqado.
 */
export interface TerminalRefundResult {
  requestId: string
  status: 'opened' | 'rejected' | 'timeout'
  errorMessage?: string
  /** Lo más que se puede devolver, calculado al mandarla. */
  maxRefundableCents?: number
  /** Con cuánto dice la terminal que abrió. Sólo lo dice la que entiende `amountCents` (hz:15ec4b14:D7). */
  amountCents?: number
  /**
   * Para la caja: con cuánto quedó abierta. Falta si la terminal no lo dijo: una versión vieja contesta «abierta» al recibirla, y después
   * abre con todo lo que queda o ni encuentra el cobro.
   */
  openedAmountCents?: number
}

interface PendingPayment {
  resolve: (result: TerminalPaymentResult) => void
  reject: (error: Error) => void
  timeout: NodeJS.Timeout
  requestId: string
  terminalId: string
  venueId: string
  createdAt: Date
}

interface PendingRefundRequest {
  resolve: (result: TerminalRefundResult) => void
  reject: (error: Error) => void
  timeout: NodeJS.Timeout
  requestId: string
  terminalId: string
  venueId: string
  paymentId: string
  createdAt: Date
}

interface PendingReceiptPrint {
  resolve: (result: TerminalReceiptPrintResult) => void
  reject: (error: Error) => void
  timeout: NodeJS.Timeout
  requestId: string
  terminalId: string
  venueId: string
  createdAt: Date
}

const PAYMENT_TIMEOUT_MS = 300_000 // 5 minutes
/** Codex R1 (P2): el vencimiento del long-poll se acota por entorno SÓLO fuera de producción, para PROBAR el vencimiento real. */
function longPollMs(): number {
  const override = Number(process.env.TERMINAL_PAYMENT_LONG_POLL_MS)
  return Number.isFinite(override) && override >= 100 && process.env.NODE_ENV !== 'production' ? override : PAYMENT_TIMEOUT_MS
}
const PAYMENT_DELIVERY_ACK_TIMEOUT_MS = 5_000
const RECEIPT_PRINT_TIMEOUT_MS = 30_000 // 30 seconds
// Sólo se espera el ACK de "abrí la pantalla", no que alguien pase la tarjeta.
const REFUND_OPEN_TIMEOUT_MS = 20_000 // 20 seconds
/** Una petición repetida sola por la red llega en segundos. */
const REFUND_OPEN_MEMORY_MS = 3 * 60_000
// After an automatic/manual release, a payment recorded WITHOUT the request id (old queues) still
// has to reach the row: released rows are swept for this long.
const RELEASED_LATE_RECONCILE_WINDOW_MS = 30 * 60_000
/** D26: cuánto se barre, desde el cancel del POS, una solicitud soltada (el registro tardío de la cola, medido: 65 s – 3 h). */
const BARRIDO_DE_LAS_CANCELADAS_MS = 3 * 60 * 60_000
/**
 * Ronda 3 (P1-A): el horizonte de la RED DURABLE — «¿hay un Payment LIGADO a una solicitud liberada?» ya no depende de los 30
 * minutos de arriba. Se mide por `createdAt` (nunca por `updatedAt`, que la propia re-retención mueve) y son 7 días: acota el
 * recorrido y cubre con holgura el peor registro tardío medido (65 s – 3 h). Más antiguo que eso es conciliación manual.
 */
const HORIZONTE_DE_LA_RED_DURABLE_MS = 7 * 24 * 60 * 60_000
/** Una terminal que nadie ha usado en este rato no tiene nada en pantalla: un cobro (150 s) y una devolución abierta (3 min) caben de sobra. */
const TERMINAL_QUIETA_MS = 5 * 60_000
const RELEASE_FAILURE_CODES = ['AUTO_RELEASED', 'MANUAL_RELEASE']
/**
 * Los MARCADORES con los que la ventana de confirmación RETIENE una fila TIMED_OUT (siguen UNRESOLVED: orden y ranura bloqueadas,
 * en los dos regímenes) hasta que S4/el cierre común la cierre con el Payment, o hasta el destrabe de la ranura a los 20 min:
 *  · `BANK_APPROVED_AWAITING_PAYMENT` — el banco aprobó (webhook) y el Payment todavía no existe;
 *  · `PAYMENT_UNBOUND_AWAITING_REVIEW` — existe un Payment ligado a la solicitud (etiqueta, puntero o llave de intento) que la
 *    ventana no pudo LIGAR (atribuido a otra terminal, contrato, error): Codex r2 P2-N1 — antes se devolvía NOT_ELIGIBLE en
 *    silencio en cada pasada y la fila retenía ranura y venta indefinidamente sin marca ni asiento.
 * Ninguno está en `CODIGOS_SIN_COBRO`; un negativo ACREDITADO tardío tampoco los cierra (G2).
 */
const MARCADORES_DE_RETENCION_DE_LA_VENTANA = ['BANK_APPROVED_AWAITING_PAYMENT', 'PAYMENT_UNBOUND_AWAITING_REVIEW'] as const
/** Codex r1 (P1-B): el barrido de las filas liberadas avanza por keyset en lotes de 200, con tope de 25 lotes por pasada. */
const TAMANO_DEL_LOTE_LIBERADAS = 200
const LOTES_MAXIMOS_DE_LIBERADAS = 25
/**
 * Ronda 5 (Codex r10, P1-B): cuántas EVIDENCIAS de colisión de una misma solicitud liberada mira la red durable por pasada.
 *
 * 🔴 El defecto que cierra: el selector traía la evidencia con un `LIMIT 1` y la identidad acreditada (regla T10) se
 * comprobaba DESPUÉS, ya en el núcleo. Acotar ANTES de filtrar deja fuera para siempre a todas las demás: una evidencia de
 * OTRA terminal —que el núcleo rechaza correctamente— tapaba indefinidamente a la legítima que llegara después, y la
 * solicitud se quedaba liberada diciéndole al POS «Se puede volver a cobrar» con una posible segunda captura encima.
 *
 * Es un tope explícito y pequeño (el mismo de `pagosLigados`), y va en LOS DOS sitios a propósito: dentro del `LIMIT` del
 * LATERAL —para que la consulta no traiga más de lo que se va a mirar— y en el recorrido, para que «acotado» sea cierto por
 * construcción y no por confiar en la consulta.
 *
 * 🔴 Ronda 6 (Codex r11, P1-B): el tope es POR PASADA, no un máximo de evidencias. Codex lo demostró alcanzable —cinco ajenas
 * delante y una sexta legítima: cuatro barridos examinaron sólo E1–E5— y no existe invariante que limite a cinco (el registro
 * crea la colisión aunque el arbitraje haya rechazado la asociación). Por eso el recorrido AVANZA con un cursor persistido en
 * la fila (`TerminalPaymentRequest.collisionEvidenceCursor`), y la consulta trae UNA de más (`tope + 1`) sólo para saber si
 * hay página siguiente: se examinan como mucho cinco por pasada.
 */
const LIMITE_DE_EVIDENCIAS_DE_COLISION = 5

/**
 * Cuánto se espera, DESDE QUE VIMOS VOLVER a la terminal, antes de soltar su ranura.
 *
 * 🔴 20 min y no 5 (Square caduca su checkout a los 5): la cola offline de la PAX subía cada 15,
 * así que con 5 se soltaría antes de que el aparato tuviera ocasión de contar lo que pasó. Desde el
 * 7-sep la cola reintenta al instante (`PaymentSyncScheduler.runNow`), pero el plazo se queda en 20
 * hasta MEDIRLO en hardware: bajarlo es la dirección que cuesta dinero, y no hay plazo seguro
 * demostrado (auditoría de Codex, 12-sep).
 */
const UNKNOWN_AUTO_RELEASE_GRACE_MS = 20 * 60_000

/**
 * Un cobro con tarjeta que CUENTA como dinero movido: COMPLETED, tarjeta, y no un reembolso — NULL-seguro sobre `Payment.type`
 * (nullable en las filas legacy: un `type <> 'REFUND'` a secas las excluiría). Mismo predicado que `SIN_REEMBOLSOS` en
 * payment.tpv.service.ts, repetido aquí porque importarlo cerraría un ciclo. Lo usan el conteo de cobros posteriores a una
 * liberación por ventana y la guarda G1; `findReconcilablePayment` conserva su propio filtro (sin `type`) a propósito.
 */
const COBRO_CON_TARJETA_SIN_REEMBOLSO: Prisma.PaymentWhereInput = {
  status: TransactionStatus.COMPLETED,
  method: { in: [PaymentMethod.CREDIT_CARD, PaymentMethod.DEBIT_CARD] },
  OR: [{ type: null }, { type: { not: PaymentType.REFUND } }],
}

/**
 * Ventana de confirmación (plan 16-sep): un negativo de la terminal SIN evidencia del procesador (U100/U101/«Cancelled»/G505…)
 * se retiene este tiempo esperando al webhook (p99 3.5 s, máx 7 s medidos en 927 aprobaciones). Al vencer:
 *  · si TODAS las cuentas con las que pudo cobrar la terminal tienen el aviso del banco COMPROBADO (`avisoDelBancoComprobado`),
 *    el silencio sí es evidencia y se libera con `NO_EVIDENCE_AFTER_WINDOW` («no se cobró»);
 *  · si no (A8, founder 21-oct, D2 → «A»: sin aviso el silencio no prueba nada), se suelta SÓLO LA RANURA, como A4b
 *    (`TIMED_OUT/AUTO_RELEASED`): la VENTA queda en duda hasta que una persona declare (E2) o el banco la concilie.
 * Una aprobación posterior reabre la fila por `closeRowFromPaymentTx` y grita 🚨 (en los dos casos).
 * NO aplica a UNKNOWN (la terminal nunca contestó: su SDK puede seguir vivo) ni a AUTO_RELEASED (regla del 12-sep).
 */
export const UNPROVEN_NEGATIVE_WINDOW_MS = 30_000

/**
 * A4b y A8: lo que oye el POS que todavía espera la venta (long-poll) cuando el servidor suelta SÓLO LA RANURA y la venta queda en
 * duda — por el cese acreditado de la terminal (A4b) o por la ventana sin el aviso del banco comprobado (A8). Va con `timeout`
 * (sin desenlace): nunca dice «no se cobró».
 */
const TEXTO_RANURA_LIBRE_VENTA_EN_DUDA = 'La terminal ya quedó libre. Esta venta necesita confirmación: revisa en la terminal si se cobró.'

/**
 * A8: las cuentas con las que pudo cobrar la terminal de una fila de la ventana (`cuentasConLasQuePudoCobrar`). `providerCode` es
 * null cuando el id asignado a la terminal ya no existe (fix round 1).
 */
type UniversoDeCuentas = { motivo: 'OK' | 'TERMINAL_NOT_FOUND' | 'UNREADABLE'; cuentas: { id: string; providerCode: string | null }[] }
/**
 * A8: el aviso del banco de ese universo, medido dentro de la transacción de la ventana (`medirAvisosDelBanco`). `motivo` es null
 * sólo cuando está comprobado; si no, dice por qué falló cerrado. `cuentas`: id → true / false / null (`avisoDelBancoComprobado`).
 */
type MedicionDeAvisos = {
  comprobado: boolean
  motivo: 'TERMINAL_NOT_FOUND' | 'UNREADABLE' | 'EMPTY_SET' | 'ACCOUNT_NOT_FOUND' | 'NOT_ANGELPAY' | 'WEBHOOK_NOT_PROVEN' | null
  cuentas: Record<string, boolean | null>
}

/**
 * La regla de serial con que una fila (cuya `terminalId` es la llave normalizada) encuentra su `Terminal`: con o sin `AVQD-`, sin
 * distinguir mayúsculas — la del middleware del latido. La comparten `findTerminalForRow` y las cuentas de la ventana (A8).
 */
function serialDeLaFila(terminalId: string): Prisma.TerminalWhereInput[] {
  return [
    { serialNumber: { equals: terminalId, mode: 'insensitive' } },
    { serialNumber: { equals: `AVQD-${terminalId}`, mode: 'insensitive' } },
  ]
}

/**
 * S2 (A4b, decisión del founder del 21-oct): con el cese de la ejecución ACREDITADO por la terminal nueva (`executionClosedAt`),
 * lo que se espera antes de soltar la RANURA de esa terminal (Nexgo y PAX). El temporizador lo cumple en proceso; el barrido del
 * watchdog (cada 30 s) es la red: suelta entre 10 y 40 s. Nunca acredita «no se cobró»: la VENTA sigue en duda.
 */
export const SOLTAR_RANURA_TRAS_CIERRE_MS = 10_000
/** S2: cuántas filas con el cese acreditado mira el watchdog por pasada (cursor propio, el resto en la siguiente). */
const TOPE_DEL_BARRIDO_TRAS_CIERRE = 200

// A live request still awaiting its result.
const IN_FLIGHT: TerminalPaymentRequestStatus[] = [
  TerminalPaymentRequestStatus.PENDING,
  TerminalPaymentRequestStatus.SENT,
  TerminalPaymentRequestStatus.CANCEL_REQUESTED,
]
/**
 * 🔴 Cobro simple · S1 (22-nov): la RANURA de la terminal sólo existe mientras el cobro está EN VUELO (= el índice parcial de la
 * migración `20261122230000`). Antes también la retenía UNKNOWN («nunca liberar a ciegas»), y eso es lo que trabó terminales 25 y
 * 8 min en un negocio. Ahora una duda no aparta la terminal: la espera de ≤ 10 s es de ESA cuenta (`SIN_DESENLACE`).
 */
const SLOT_HELD: TerminalPaymentRequestStatus[] = IN_FLIGHT
/** S1: sin desenlace = en vuelo o en sus 10 s de «sin respuesta» (UNKNOWN). Lo que cerca la CUENTA y lo que admite un hecho tardío. */
export const ESTADOS_SIN_DESENLACE: TerminalPaymentRequestStatus[] = [...IN_FLIGHT, TerminalPaymentRequestStatus.UNKNOWN]

/**
 * Procedencia de una ENTREGA (Codex, 11-sep): se escribe ANTES de emitir, por solicitud. `LEGACY` = socket sin
 * capacidad de ACK (la app de entonces no tenía bandeja durable); `DURABLE` = socket con ACK. La lista vive en
 * `TerminalPaymentRequest.deliveryProvenance = { deliveries: [...] }`; `null` es procedencia DESCONOCIDA (fila
 * anterior a la columna) y nunca se lee como «no entregada».
 */
export type TerminalDeliveryRecord = {
  protocol: 'LEGACY' | 'DURABLE'
  ackVersion: number
  cancelDispositionVersion: number
  probeVersion: number
  /** ¿Sabe certificar el cese? Ausente en las entregas anteriores a este campo: esas TPV no saben. */
  executionVersion?: number
  socketId: string
  at: string
  replay: boolean
  /** Qué SERVIDOR la hizo (`INSTANCIA.id`): al publicar conviven dos. Ausente en las entregas anteriores a este campo. */
  proceso?: string
}
export function leerProcedencia(value: unknown): TerminalDeliveryRecord[] | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const deliveries = (value as { deliveries?: unknown }).deliveries
  if (!Array.isArray(deliveries)) return null
  // Una sola entrada que no se sabe leer vuelve DESCONOCIDA toda la procedencia. Filtrarla la convertiría en
  // «nunca se entregó» ([]), que es justo lo que autoriza a la sonda a liberar y al replay a reenviar.
  const legibles = deliveries.every(
    d =>
      !!d &&
      typeof d === 'object' &&
      ((d as TerminalDeliveryRecord).protocol === 'LEGACY' || (d as TerminalDeliveryRecord).protocol === 'DURABLE'),
  )
  return legibles ? (deliveries as TerminalDeliveryRecord[]) : null
}

/**
 * ¿El último que le mandó este cobro a la terminal fue OTRO servidor? Entonces «no está conectada aquí» no prueba que se fue: puede estar
 * cobrando con él (hz:fefe1a4f:D5). Si la entrega no dice quién fue, se trata como propia.
 */
const laEntregoOtroServidor = (deliveryProvenance: unknown): boolean => {
  const proceso = leerProcedencia(deliveryProvenance)?.at(-1)?.proceso
  return proceso !== undefined && proceso !== INSTANCIA.id
}

/* ── §8 C.1: el vocabulario de la LISTA BLANCA. Vive ARRIBA de los predicados a propósito: los `const` tienen zona
 * muerta temporal y el predicado se evalúa al cargar el módulo — declararlos después reventaría el arranque. ── */

/** Prefijo de las LÁPIDAS de admisión (H.5/H.6): el cobro se rechazó antes de existir. */
const PREFIJO_LAPIDA = 'REJECTED_'
/** La evidencia que la TERMINAL manda en el sobre y que sí acredita «no se cobró». */
const EVIDENCIA_ACREDITADA_DE_TERMINAL = ['PROCESSOR_DECLINED', 'PRE_AUTHORIZATION'] as const
/**
 * Códigos de FAILED que acreditan «no se cobró» por sí solos. `TPV_CONFIRMED_NO_CHARGE` NO está aquí: ése exige
 * además la evidencia dentro del sobre (la escribe `closeRow`, que degrada a `timeout` cualquier failed/cancelled
 * sin ella). Ninguno de estos cuatro lo escribe la TERMINAL: `TPV_NEVER_RECEIVED` lo escribe la sonda (NOT_FOUND sobre
 * una fila nunca entregada), `NO_EVIDENCE_AFTER_WINDOW` la ventana de confirmación (`releaseUnprovenNegative`),
 * `OPERATOR_RECONCILED_NO_CHARGE` la declaración del cajero «no se presentó tarjeta» (`no-instrument-resolution.service`,
 * plan 16-sep Task 4: testimonio de una PERSONA con permiso o elevada por PIN, nunca del procesador), y
 * `TPV_INBOX_NOT_FOUND` todavía no tiene escritor — lo escribirá A (identidad de bandeja).
 */
const CODIGOS_SIN_COBRO: Record<string, { evidencia: TerminalOutcomeEvidence; clase: TerminalEvidenceClass }> = {
  TPV_NEVER_RECEIVED: { evidencia: 'NEVER_DELIVERED', clase: 'SERVER' },
  TPV_INBOX_NOT_FOUND: { evidencia: 'NOT_FOUND_CONTINUOUS_INBOX', clase: 'TERMINAL' },
  OPERATOR_RECONCILED_NO_CHARGE: { evidencia: 'OPERATOR_RECONCILED', clase: 'OPERATOR' },
  // 🔴 Lo escribe SÓLO `releaseUnprovenNegative` (Task 2): una terminal que lo mande en su sobre se degrada igual que
  // cualquier negativo sin evidencia (`closeRow` sólo acredita PRE_AUTHORIZATION / PROCESSOR_DECLINED).
  NO_EVIDENCE_AFTER_WINDOW: { evidencia: 'NO_EVIDENCE_AFTER_WINDOW', clase: 'SERVER' },
  // 🔴 El webhook del procesador dijo que el banco RECHAZÓ (`reconcileBankDeclined`, 21-sep-2026). Sin esta
  // entrada la fila queda FAILED pero `desenlaceCanonico` devuelve SIN_DESENLACE, así que el POS pinta «no se
  // sabe si se cobró» — la pantalla exacta que ese trabajo existe para eliminar — con el veredicto del banco ya
  // en la base. La clase es SERVER (lo supo el servidor por el webhook, no el aparato) y la evidencia reusa
  // `PROCESSOR_DECLINED`, que ya significa justo eso y los clientes publicados ya leen.
  BANK_DECLINED: { evidencia: 'PROCESSOR_DECLINED', clase: 'SERVER' },
}

/**
 * «El sobre de la terminal NO trae una evidencia que acredite» — en SQL y NULL-safe.
 *
 * 🔴 Medido contra Postgres el 11-sep, no supuesto: Prisma NO acepta `NOT` alrededor de un filtro de ruta JSON (ni
 * `in`/`notIn` sobre una ruta), y un `NOT` sobre una columna que puede ser NULL devuelve NULL —o sea, EXCLUYE la
 * fila— en vez de TRUE. Las dos piezas de abajo son las únicas formas que sí expresan «no acredita» cubriendo
 * columna nula, llave ausente, sobre que no es objeto y cualquier otro valor.
 */
const EVIDENCIA_NO_ACREDITADA: Prisma.TerminalPaymentRequestWhereInput = {
  OR: [
    { resultJson: { path: ['outcomeEvidence'], equals: Prisma.DbNull } },
    { AND: EVIDENCIA_ACREDITADA_DE_TERMINAL.map(evidencia => ({ resultJson: { path: ['outcomeEvidence'], not: evidencia } })) },
  ],
}

/**
 * El predicado de BLOQUEO (ranura de la terminal y cancelación de la orden), EQUIVALENTE a
 * `desenlaceCanonico(row).outcome === 'UNRESOLVED'` — lo que incluye, a propósito, las filas EN VUELO.
 *
 * 🔴 Es la misma LISTA BLANCA de §8 C.1 escrita en SQL: bloquea salvo que la fila acredite un desenlace. Antes era
 * una lista NEGRA de tres códigos, así que un FAILED con cualquier otro código (histórico, manual o nuevo) liberaba
 * la terminal sin que nadie hubiera acreditado nada. La equivalencia con la función la fija una prueba de tabla
 * contra Postgres real (`terminalPaymentRecovery.integration.test.ts`), no una lectura del código.
 */
const SIN_DESENLACE_CANONICO: Prisma.TerminalPaymentRequestWhereInput = {
  OR: [
    // En vuelo, UNKNOWN y TIMED_OUT: ningún `failureCode` los acredita.
    { status: { in: [...ESTADOS_SIN_DESENLACE, TerminalPaymentRequestStatus.TIMED_OUT] } },
    // COMPLETED sin `Payment`: el estado dice «cerrada», pero nada prueba el dinero. La cadena VACÍA cuenta como
    // ausente igual que NULL (`paymentId` es referencia blanda, sin FK) — así el SQL dice lo mismo que la función.
    { status: TerminalPaymentRequestStatus.COMPLETED, OR: [{ paymentId: null }, { paymentId: '' }] },
    // FAILED sin código: no está en la lista blanca. (Va aparte porque un `NOT`/`notIn` deja fuera los NULL.)
    { status: TerminalPaymentRequestStatus.FAILED, failureCode: null },
    {
      status: TerminalPaymentRequestStatus.FAILED,
      AND: [
        { failureCode: { not: null } },
        // …ni lápida de admisión (probó que el cobro no se creó)…
        // ⚠️ Codex f1 r4: Prisma pasa `startsWith` a LIKE y su `_` es comodín ('REJECTEDX…' también coincide), mientras la función
        // (`codigo.startsWith`) y el SQL de los barridos (`left(...)`) comparan el prefijo literal. Hoy ningún escritor pone un código
        // 'REJECTED' + otra letra; si alguno llega a hacerlo, las tres formas dejan de decir lo mismo. No se cambia la guarda.
        { NOT: { failureCode: { startsWith: PREFIJO_LAPIDA } } },
        // …ni uno de los códigos que acreditan por sí solos…
        { failureCode: { notIn: Object.keys(CODIGOS_SIN_COBRO) } },
        // …ni un «la terminal confirmó que no cobró» CON su evidencia.
        { OR: [{ failureCode: { not: 'TPV_CONFIRMED_NO_CHARGE' } }, EVIDENCIA_NO_ACREDITADA] },
      ],
    },
    // Sólo la aceptación explícita de la terminal acredita una cancelación.
    { status: TerminalPaymentRequestStatus.CANCELLED, OR: [{ cancelDisposition: null }, { cancelDisposition: { not: 'ACCEPTED' } }] },
  ],
}

/**
 * 🔴 Cobro simple · S1 (22-nov): la CERCA de la CUENTA. Una venta no admite otro cobro (en ninguna terminal) ni se cancela mientras
 * su cobro está EN VUELO o en sus ≤ 10 s de «sin respuesta» (UNKNOWN). Después, libre: el «no cobrado» por silencio lo escribe
 * `cerrarSinRespuesta` y un aprobado tardío se registra igual, con aviso al dueño. Lo que antes quedaba «en duda» para siempre
 * (TIMED_OUT, FAILED sin código acreditado, CANCELLED sin `ACCEPTED`) ya no espera a que una persona lo declare: cerca sólo hasta que
 * el barrido lo cierra (Codex S1 r2, R2-2 y R2-9). Sí cerca, porque ahí el banco YA dijo que sí: COMPLETED sin `Payment` y la venta retenida con un aprobado conocido sin
 * registrar. La duda del DESENLACE (lo que ve el POS) la sigue
 * dando `desenlaceCanonico`; esto es sólo la cerca. Espejo SQL: `unresolvedFinancialOutcomeSql` (misma prueba contra Postgres).
 */
export const UNRESOLVED_FINANCIAL_OUTCOME: Prisma.TerminalPaymentRequestWhereInput = {
  OR: [
    { status: { in: ESTADOS_SIN_DESENLACE } },
    { status: TerminalPaymentRequestStatus.COMPLETED, OR: [{ paymentId: null }, { paymentId: '' }] },
    // Codex S1 r2 (R2-2): TODA TIMED_OUT sin `Payment`, como en develop. S1 ya no escribe TIMED_OUT; las viejas (con un aprobado
    // guardado o no) cercan hasta que el barrido las cierra (≤ 1 pasada), sin carrera al publicar.
    { status: TerminalPaymentRequestStatus.TIMED_OUT, OR: [{ paymentId: null }, { paymentId: '' }] },
    // Codex S1 r2 (R2-9): y, por lo mismo, las FAILED y CANCELLED viejas sin desenlace acreditado (la lista blanca de develop). Con
    // un aprobado conocido el barrido las pasa a UNKNOWN; sin él, a «no cobrado». Ninguna cerca dura más que una pasada.
    { AND: [SIN_DESENLACE_CANONICO, { status: { in: [TerminalPaymentRequestStatus.FAILED, TerminalPaymentRequestStatus.CANCELLED] } }] },
  ],
}

/**
 * R50 (tienda híbrida): `UNRESOLVED_FINANCIAL_OUTCOME` en SQL crudo, rama por rama y con las MISMAS constantes, para el `NOT EXISTS`
 * con el que los barridos acotados de vencer excluyen en su lectura la cuenta que la guarda de cancelar
 * (`findChargeBlockingOrderCancel`) rechazaría; Prisma no puede, porque `orderId` es referencia blanda (no hay relación desde `Order`).
 * `r` es el alias de la tabla en la consulta (código nuestro, nunca entrada). La tabla completa de
 * `terminalPaymentRecovery.integration.test.ts` prueba contra Postgres que las dos formas bloquean exactamente las mismas filas:
 * si cambias una, cambia la otra. La lápida se compara aquí como prefijo LITERAL (`left`), igual que `desenlaceCanonico`; el
 * `startsWith` de Prisma trata `_` como comodín (ver su nota): sólo difieren con un código 'REJECTED' + otra letra, que nadie escribe.
 */
export function unresolvedFinancialOutcomeSql(r: string): Prisma.Sql {
  const col = (nombre: string) => Prisma.raw(`${r}."${nombre}"`)
  const status = Prisma.raw(`${r}.status::text`)
  const sinPago = Prisma.sql`(${col('paymentId')} IS NULL OR ${col('paymentId')} = '')`
  const evidencia = Prisma.raw(`(${r}."resultJson" #> '{outcomeEvidence}')`)
  return Prisma.sql`(
    ${status} IN (${Prisma.join(ESTADOS_SIN_DESENLACE)})
    OR (${status} = ${TerminalPaymentRequestStatus.COMPLETED} AND ${sinPago})
    OR (${status} = ${TerminalPaymentRequestStatus.TIMED_OUT} AND ${sinPago})
    OR (${status} = ${TerminalPaymentRequestStatus.FAILED} AND ${col('failureCode')} IS NULL)
    OR (${status} = ${TerminalPaymentRequestStatus.FAILED} AND ${col('failureCode')} IS NOT NULL
      AND left(${col('failureCode')}, ${Prisma.raw(String(PREFIJO_LAPIDA.length))}) <> ${PREFIJO_LAPIDA}
      AND ${col('failureCode')} NOT IN (${Prisma.join(Object.keys(CODIGOS_SIN_COBRO))})
      AND (${col('failureCode')} <> 'TPV_CONFIRMED_NO_CHARGE' OR ${evidencia} IS NULL
        OR ${evidencia} NOT IN (${Prisma.join(EVIDENCIA_ACREDITADA_DE_TERMINAL.map(e => Prisma.sql`to_jsonb(${e}::text)`))})))
    OR (${status} = ${TerminalPaymentRequestStatus.CANCELLED} AND (${col('cancelDisposition')} IS NULL OR ${col('cancelDisposition')} <> 'ACCEPTED'))
  )`
}

/* ────────────────────────────────────────────────────────────────────────────────────────────────────────────────
 * EL INTERRUPTOR POR VENUE (I.6 del diseño v3, 11-sep-2026)
 *
 * 🔴 Por qué: la lista blanca de arriba es correcta, y desplegarla de golpe bloquearía 375 filas HISTÓRICAS de
 * producción (305 en la PAX de Testarudo, 53 y 12 en las Nexgo; medido el 11-sep en sólo lectura) — filas que
 * producción liberó por tiempo (`AUTO_RELEASED`) o que nacieron sin `cancelDisposition`, porque esa columna no
 * existía allá. Dejarían las terminales muertas, y **B —la conciliación documentada, única salida— todavía no
 * existe**. El auditor independiente RECHAZÓ el orden de despliegue anterior justamente por esto.
 *
 * La forma: `Venue.terminalPaymentStrictSince`. `null` = APAGADO; una fecha F = ENCENDIDO desde F. Una sola
 * columna resuelve las dos cosas que I.6 pide —el flag por venue Y la «migración acotada por fecha»—, y apagar es
 * volver a `null`, así que la marcha atrás no necesita despliegue.
 *
 * 🔑 Lo que hace correcta la composición: **el permisivo es un SUBCONJUNTO del estricto.** `SLOT_HELD` (en vuelo +
 * UNKNOWN) está dentro de la primera rama de `UNRESOLVED_FINANCIAL_OUTCOME`, así que «permisivo O rama estricta»
 * sólo puede AÑADIR filas al bloqueo, nunca quitarlas. Si fueran conjuntos cruzados, encender el flag podría
 * LIBERAR una fila que hoy retiene la ranura — la única dirección que cuesta dinero. Hay una prueba contra
 * Postgres que lo fija (`terminalPaymentStrictFlag.integration.test.ts`).
 *
 * 🔴 El flag es por el venue DE LA FILA, no por el que pregunta: `getBusyTerminalIds` consulta a propósito sin
 * filtrar venue (la reserva es FÍSICA, del aparato, y una terminal puede haber cambiado de sucursal). La pregunta
 * que responde el predicado es «¿esta fila tiene desenlace acreditado?», y eso depende de si las terminales de SU
 * venue ya están migradas.
 * ──────────────────────────────────────────────────────────────────────────────────────────────────────────────── */

/** Venues donde ya rige la lista blanca estricta, con la fecha desde la que rige. Vacío = nadie migró todavía. */
export type EstrictoPorVenue = ReadonlyMap<string, Date>

/**
 * El predicado de bloqueo REAL, parametrizado por qué venues ya migraron.
 *
 * Con el mapa vacío es el comportamiento de producción tal cual. Con un venue dentro, sus filas desde el corte se
 * juzgan además con la lista blanca estricta; las anteriores al corte, no (su verdad se concilia con B).
 */
export function predicadoDeBloqueo(estrictos: EstrictoPorVenue): Prisma.TerminalPaymentRequestWhereInput {
  // 🔴 Cobro simple · S1: la terminal sólo la aparta un cobro EN VUELO, en los dos regímenes. El interruptor estricto, la ventana
  // retenida y lo «soltado por política» ya no apartan nada (sus piezas se borran en S3). Ver `SLOT_HELD`.
  void estrictos
  return { status: { in: IN_FLIGHT } }
}

/**
 * Las filas que SÓLO bloquean en modo estricto: la diferencia exacta entre los dos regímenes.
 *
 * Es el número que decide si encender el flag en un venue es seguro — cada una de estas filas pasaría a reservar
 * su terminal, y sin la conciliación B no hay forma de liberarlas. Por eso se enseña en la vista previa antes de
 * confirmar, en vez de dejar que el operador lo descubra con las terminales ya muertas.
 */
export const SOLO_BLOQUEA_EN_ESTRICTO: Prisma.TerminalPaymentRequestWhereInput = {
  AND: [SIN_DESENLACE_CANONICO, { NOT: { status: { in: ESTADOS_SIN_DESENLACE } } }],
}

/** Lo mínimo que hay que leer de la fila para saber si retiene la ranura. */
export interface FilaDeBloqueo extends FilaDeDesenlace {
  venueId: string
  createdAt: Date
}

/**
 * La función ESPEJO de `predicadoDeBloqueo`: ¿esta fila retiene la ranura de su terminal?
 *
 * 🔴 Tiene que contestar lo MISMO que el SQL en los dos modos. Si divergieran, el mismo cobro diría una cosa al
 * admitir (que consulta la base) y otra al proyectar el estado (que consulta la función), y ese desacuerdo se
 * paga con un cobro doble o con una terminal muerta. La equivalencia la fija una prueba de tabla contra Postgres
 * real, no una lectura del código.
 */
export function bloqueaLaRanura(row: FilaDeBloqueo, estrictos: EstrictoPorVenue): boolean {
  // Cobro simple · S1: sólo en vuelo (ver `predicadoDeBloqueo`).
  void estrictos
  return SLOT_HELD.includes(row.status)
}

/** El espejo en función de `VENTANA_RETIENE_LA_RANURA`. Los dos tienen que contestar lo MISMO (prueba de tabla contra Postgres). */
export function ventanaRetieneLaRanura(row: FilaDeDesenlace): boolean {
  if (row.status !== TerminalPaymentRequestStatus.TIMED_OUT || row.paymentId) return false
  if ((MARCADORES_DE_RETENCION_DE_LA_VENTANA as readonly string[]).includes(row.failureCode ?? '')) return true
  // `!= null`: `FilaDeDesenlace.failureCode` es opcional y un llamador que no lo lee equivale a la columna NULL.
  if (row.failureCode != null) return false
  const sobre =
    row.resultJson && typeof row.resultJson === 'object' && !Array.isArray(row.resultJson)
      ? (row.resultJson as Record<string, unknown>)
      : null
  // Revisión final (17-sep, D): el sobre tiene que decir `timeout` — la misma definición que el SQL de arriba y que la ventana.
  if (sobre?.status !== 'timeout') return false
  const tr = sobre.terminalResult
  return !!tr && typeof tr === 'object' && typeof (tr as Record<string, unknown>).status === 'string'
}

/** El espejo en función de `SOLTADA_POR_POLITICA`. Los dos tienen que contestar lo MISMO. */
export function fueSoltadaPorPolitica(row: { status: TerminalPaymentRequestStatus; failureCode?: string | null }): boolean {
  return row.status === TerminalPaymentRequestStatus.TIMED_OUT && RELEASE_FAILURE_CODES.includes(row.failureCode ?? '')
}

/**
 * Filas a las que la SONDA les pregunta y que un resultado tardío puede cerrar: sin desenlace acreditado y ya fuera
 * de vuelo. Se DERIVA del predicado de bloqueo para que no puedan separarse — una fila que bloquea y que nadie puede
 * sondear ni cerrar sería una terminal ocupada para siempre.
 *
 * Se restan las filas EN VUELO (las gobiernan `replayPendingForTerminal` y el vigía) y las COMPLETED **con
 * `Payment`** (ésas sí son dinero registrado: no se sondean ni se reescriben).
 *
 * 🔴 Una COMPLETED **sin** `Payment` SÍ se sondea (P1-4 de la auditoría de Codex, 11-sep). Antes se excluían
 * TODAS las COMPLETED por «ser dinero registrado», y una sin pago no lo es: bloqueaba la terminal, la sonda no
 * le preguntaba nunca y la liberación manual sólo acepta `UNKNOWN` — o sea, terminal muerta sin salida. Medido
 * en producción ese día: **0 filas** en ese estado (1093 COMPLETED, todas con pago), así que esto cierra un
 * agujero teórico antes de que lo abra el primer escritor que se equivoque, no un incidente vivo.
 */
export const SIN_DESENLACE_ACREDITADO: Prisma.TerminalPaymentRequestWhereInput = {
  AND: [
    // S1: el DESENLACE sin acreditar (la lista blanca de siempre), no la cerca de la cuenta, que ahora es más chica.
    SIN_DESENLACE_CANONICO,
    { NOT: { status: { in: IN_FLIGHT } } },
    // COMPLETED se resta sólo cuando acredita: las que UNRESOLVED deja pasar son justo las que no tienen pago.
    { NOT: { AND: [{ status: TerminalPaymentRequestStatus.COMPLETED }, { paymentId: { not: null } }, { paymentId: { not: '' } }] } },
  ],
}
const PROBE_BATCH = 25
/**
 * Cuánto se deja de sondear una solicitud cuya última respuesta NO trajo evidencia acreditada. Preguntar
 * cada 30 s a una terminal que ya dijo «cancelado, sin más» no produce evidencia nueva: sólo ruido. Un
 * reinicio del servidor la vuelve a preguntar una vez, que es lo correcto.
 */
const PROBE_UNACCREDITED_BACKOFF_MS = 15 * 60_000

type ContratoDelCobro = {
  requested: { amountCents: number; tipCents: number; totalCents: number }
  reported: { amountCents: number; tipCents: number; totalCents: number }
}

/**
 * ¿El dinero cobrado coincide con el que pidió el POS? Devuelve el contrato SÓLO cuando
 * difieren; `null` cuando cuadra o cuando la fila no guarda importes comparables.
 *
 * 🔴 Vive en UNA sola función a propósito, y desde Codex r3 (P1-N2) la llama UN solo escritor: `closeRowFromPaymentTx`, el
 * cierre COMÚN por el que pasan las cinco rutas que cierran una fila con un Payment (la transacción del pago, el barrido de
 * vencidas, el de UNKNOWN, el de liberadas y la liberación manual). Antes cada barrido tenía su propio `updateMany` con su
 * propia marca (`marcaDeDescuadre`), y eso es lo que dejaba ganadores sin etiqueta y avisos que una ruta daba y otra no.
 *
 * Sin importes pedidos utilizables devuelve `null`: no hay contrato que comparar, y afirmar un
 * descuadre a partir de un dato ausente sería inventarlo.
 */
function contratoDescuadrado(
  pedido: { amountCents?: number | null; tipCents?: number | null },
  cobrado: { amountCents: number; tipCents: number },
): ContratoDelCobro | null {
  if (!Number.isSafeInteger(pedido.amountCents) || !Number.isSafeInteger(pedido.tipCents)) return null
  const requestedAmount = pedido.amountCents as number
  const requestedTip = pedido.tipCents as number
  const requested = {
    amountCents: requestedAmount,
    tipCents: requestedTip,
    totalCents: requestedAmount + requestedTip,
  }
  const reported = {
    amountCents: cobrado.amountCents,
    tipCents: cobrado.tipCents,
    totalCents: cobrado.amountCents + cobrado.tipCents,
  }
  const cuadra =
    reported.amountCents === requested.amountCents &&
    reported.tipCents === requested.tipCents &&
    reported.totalCents === requested.totalCents
  return cuadra ? null : { requested, reported }
}

/* ────────────────────────────────────────────────────────────────────────────────────────────────────────────────
 * §8 C.1 — DESENLACE CANÓNICO. Una sola función, LISTA BLANCA por `(status, failureCode)`.
 *
 * 🔴 Por qué lista blanca: la traducción anterior (`hasUnprovenLegacyOutcome`) enumeraba los códigos MALOS, así que
 * cualquier código nuevo, manual o desconocido salía como desenlace FINAL — y las apps publicadas leen FAILED como
 * «no se cobró» y sueltan su llave durable. Un código que nadie clasificó tiene que ser UNRESOLVED: es la única
 * dirección que no regala dinero. Todo escritor nuevo de `failureCode` se clasifica AQUÍ, o queda UNRESOLVED.
 * ──────────────────────────────────────────────────────────────────────────────────────────────────────────────── */

export type TerminalOutcome = 'CHARGED' | 'NOT_CHARGED' | 'UNRESOLVED'
export type TerminalOutcomeEvidence =
  | 'PAYMENT_RECORDED'
  | 'PROCESSOR_DECLINED'
  | 'PRE_AUTHORIZATION'
  | 'CANCEL_ACCEPTED'
  | 'NEVER_DELIVERED'
  | 'REJECTED_AT_ADMISSION'
  | 'NOT_FOUND_CONTINUOUS_INBOX'
  | 'OPERATOR_RECONCILED'
  /** La ventana de confirmación venció sin webhook, sin historial y sin cajero: el SERVIDOR libera y vigila 30 min (plan 16-sep). */
  | 'NO_EVIDENCE_AFTER_WINDOW'
/** Quién acredita el desenlace: la TERMINAL (lo dijo el aparato), el SERVIDOR (nunca salió de aquí) o un OPERADOR. */
export type TerminalEvidenceClass = 'TERMINAL' | 'SERVER' | 'OPERATOR'

export interface TerminalPaymentDesenlace {
  outcome: TerminalOutcome
  outcomeEvidence: TerminalOutcomeEvidence | null
  evidenceClass: TerminalEvidenceClass | null
  /** Sólo cuando va en `true`: el dinero salió pero no cuadra con lo que pidió el POS (`CONTRACT_MISMATCH`). */
  reconciliationRequired?: boolean
}

/** Lo mínimo que hay que leer de la fila para clasificarla. */
export interface FilaDeDesenlace {
  status: TerminalPaymentRequestStatus
  failureCode?: string | null
  cancelDisposition?: string | null
  paymentId?: string | null
  resultJson?: Prisma.JsonValue | null
  /** Cobro simple · S1: con valor, la fila está en sus 10 s de «sin respuesta» (o, si es UNKNOWN vieja, ya los cumplió). */
  noResponseAt?: Date | null
}

const SIN_DESENLACE: TerminalPaymentDesenlace = { outcome: 'UNRESOLVED', outcomeEvidence: null, evidenceClass: null }

/** La evidencia que la terminal dejó en el sobre, o `null` si el sobre no la trae legible. */
function evidenciaDelSobre(resultJson: Prisma.JsonValue | null | undefined): string | null {
  if (!resultJson || typeof resultJson !== 'object' || Array.isArray(resultJson)) return null
  const evidencia = (resultJson as Record<string, unknown>).outcomeEvidence
  return typeof evidencia === 'string' ? evidencia : null
}

/**
 * ¿Se cobró, no se cobró, o no se sabe? ÚNICA respuesta del servidor a esa pregunta: la usan el GET de estado, la
 * réplica idempotente del POST, el predicado de bloqueo y el MCP, para que no puedan divergir entre sí.
 */
export function desenlaceCanonico(row: FilaDeDesenlace): TerminalPaymentDesenlace {
  switch (row.status) {
    case TerminalPaymentRequestStatus.COMPLETED:
      // 🔴 Sin `Payment` no hay cobro acreditado: COMPLETED es el estado, el dinero lo prueba la fila de pago.
      // 🔴 La cadena VACÍA cuenta como ausente, y el SQL de abajo la cubre igual (P2-5 de Codex): `paymentId` es
      // una referencia BLANDA sin FK, así que `''` cabe en el esquema. Divergían —JS bloqueaba, el predicado no—
      // y la divergencia se resuelve hacia el lado SEGURO: sin un id de pago real no hay cobro acreditado, así
      // que se retiene la ranura. Alinearlo al revés habría acreditado un cobro inexistente.
      if (!row.paymentId) return SIN_DESENLACE
      return {
        outcome: 'CHARGED',
        outcomeEvidence: 'PAYMENT_RECORDED',
        evidenceClass: 'TERMINAL',
        // El dinero NO se rechaza (ya salió de la tarjeta); se marca para que un humano lo concilie.
        ...(row.failureCode === 'CONTRACT_MISMATCH' ? { reconciliationRequired: true } : {}),
      }

    case TerminalPaymentRequestStatus.FAILED: {
      const codigo = row.failureCode ?? ''
      if (codigo.startsWith(PREFIJO_LAPIDA)) {
        return { outcome: 'NOT_CHARGED', outcomeEvidence: 'REJECTED_AT_ADMISSION', evidenceClass: 'SERVER' }
      }
      // 🔴 `Object.hasOwn`, no el acceso pelón (P2-5 de la auditoría de Codex, 11-sep): un `failureCode` que se
      // llame `constructor` o `__proto__` encuentra una propiedad HEREDADA, sale truthy y acredita un
      // «no se cobró» con evidencia `undefined` — mientras el SQL lo mantiene bloqueado. Nadie escribe hoy esos
      // códigos, pero la equivalencia función↔SQL es lo único que impide que el mismo cobro diga dos cosas.
      // `hasOwnProperty.call` y no `Object.hasOwn`: el target de este proyecto es anterior a ES2022.
      const fijo = Object.prototype.hasOwnProperty.call(CODIGOS_SIN_COBRO, codigo) ? CODIGOS_SIN_COBRO[codigo] : undefined
      if (fijo) return { outcome: 'NOT_CHARGED', outcomeEvidence: fijo.evidencia, evidenceClass: fijo.clase }
      if (codigo === 'TPV_CONFIRMED_NO_CHARGE') {
        const evidencia = evidenciaDelSobre(row.resultJson)
        if ((EVIDENCIA_ACREDITADA_DE_TERMINAL as readonly string[]).includes(evidencia ?? '')) {
          return { outcome: 'NOT_CHARGED', outcomeEvidence: evidencia as TerminalOutcomeEvidence, evidenceClass: 'TERMINAL' }
        }
      }
      return SIN_DESENLACE
    }

    case TerminalPaymentRequestStatus.CANCELLED:
      // Sólo la aceptación EXPLÍCITA de la terminal antes de ejecutar acredita que no se cobró.
      return row.cancelDisposition === 'ACCEPTED'
        ? { outcome: 'NOT_CHARGED', outcomeEvidence: 'CANCEL_ACCEPTED', evidenceClass: 'TERMINAL' }
        : SIN_DESENLACE

    // PENDING / SENT / CANCEL_REQUESTED (en vuelo), UNKNOWN y TIMED_OUT: ningún código los acredita.
    default:
      return SIN_DESENLACE
  }
}

/** Lo único que deja a la terminal ejecutar el cobro de una solicitud: que siga en vuelo de verdad. Lo contestan S1 y la consulta por solicitud. */
const AUTORIZA_EJECUCION: TerminalPaymentRequestStatus[] = [TerminalPaymentRequestStatus.PENDING, TerminalPaymentRequestStatus.SENT]

/**
 * `cancelDisposition` tal como lo ve el cliente. Android 2.18.x e iOS 1.10.x evalúan `ACTIVE` ANTES que `status`, así
 * que una fila cerrada por otra vía con un `ACTIVE` viejo encima les dice «el cobro sigue activo» PARA SIEMPRE y su
 * llave durable no se suelta nunca (auditoría 11-sep, P1).
 * 🔴 `ACCEPTED` NUNCA se anula: es la única vía por la que esas mismas apps acreditan «no se cobró» por cancelación.
 */
export function proyectarCancelDisposition(guardada: string | null | undefined, desenlace: TerminalPaymentDesenlace): string | null {
  if (guardada === 'ACTIVE' && desenlace.outcome !== 'UNRESOLVED') return null
  return guardada ?? null
}

/**
 * `status` tal como lo ve el cliente. Las apps publicadas sólo leen `status`, y leen FAILED/CANCELLED como
 * «no se cobró»: un desenlace UNRESOLVED con esos estados se muestra UNKNOWN.
 * 🔴 Una LÁPIDA (`FAILED` + `REJECTED_…`) NO se traduce: sale FAILED, que es justo lo que permite a esas apps
 * soltar su llave sabiendo que el cobro nunca se creó.
 */
export function proyectarStatus(row: FilaDeDesenlace, desenlace: TerminalPaymentDesenlace): TerminalPaymentRequestStatus {
  // 🔴 Cobro simple · S1 (Codex S1 r1 #8): mientras el cierre de «sin respuesta» no DECIDE, la fila se proyecta EN VUELO. Las apps
  // publicadas (ANDROID 2.22, iOS 1.13) dejan de consultar con `inProgress: false` y pintarían «cobro sin confirmar» justo cuando
  // el SERVIDOR está por cerrarla; así siguen consultando y leen el «no cobrado» (o el cobro). Codex S1 r3 (R3-8): por ESTADO, no
  // por edad — un cierre diferido (candado ocupado, reinicio) no la saca de vuelo; sólo la decisión «aprobado, por registrar»,
  // que queda marcada en la fila, la proyecta UNKNOWN como en develop.
  if (enEsperaDelCierre(row)) return TerminalPaymentRequestStatus.SENT
  const traducible = row.status === TerminalPaymentRequestStatus.FAILED || row.status === TerminalPaymentRequestStatus.CANCELLED
  return traducible && desenlace.outcome === 'UNRESOLVED' ? TerminalPaymentRequestStatus.UNKNOWN : row.status
}

/**
 * La marca DURABLE con la que `aprobadoPorRegistrar` deja escrito que el cierre ya decidió «aprobado, por registrar». Vive en el
 * sobre (`resultJson`): los escritores que lo FUNDEN la conservan; si uno lo reemplaza con la fila aún UNKNOWN, la siguiente lectura
 * vuelve a cerrar y la vuelve a escribir.
 */
const MARCA_APROBADO_POR_REGISTRAR = 'aprobadoPorRegistrarAt'

/** ¿La fila está en «sin respuesta» y el cierre todavía no decidió? (la proyección en vuelo y la espera del long-poll). */
function enEsperaDelCierre(row: FilaDeDesenlace): boolean {
  if (row.status !== TerminalPaymentRequestStatus.UNKNOWN || !row.noResponseAt) return false
  const sobre =
    row.resultJson && typeof row.resultJson === 'object' && !Array.isArray(row.resultJson)
      ? (row.resultJson as Record<string, unknown>)
      : null
  return typeof sobre?.[MARCA_APROBADO_POR_REGISTRAR] !== 'string'
}

/** La fila que hace falta para proyectar el estado completo hacia el cliente. */
export interface FilaProyectable extends FilaDeDesenlace {
  requestId: string
  venueId: string
  terminalId: string
  amountCents: number
  tipCents: number
  orderId: string | null
  senderDevice: string | null
  lateResult: boolean
  createdAt: Date
  updatedAt: Date
}

/**
 * La proyección ÚNICA del estado de un cobro hacia cualquier cliente (GET móvil, POST cancel y MCP). Vive una sola
 * vez para que el POS y el operador no puedan leer dos verdades distintas de la misma fila.
 */
/** El `errorMessage` del sobre, sólo como texto acotado. Lo escribió el servidor; aun así no se confía a ciegas. */
function mensajeDelServidor(resultJson: Prisma.JsonValue | null | undefined): string | null {
  if (!resultJson || typeof resultJson !== 'object' || Array.isArray(resultJson)) return null
  const m = (resultJson as Record<string, unknown>).errorMessage
  return typeof m === 'string' && m.trim() ? m.trim().slice(0, 300) : null
}

/** S1: la causa del «no cobrado» por silencio, sólo si es una de las tres conocidas. */
function causaDelSobre(resultJson: Prisma.JsonValue | null | undefined): CausaSinRespuesta | null {
  if (!resultJson || typeof resultJson !== 'object' || Array.isArray(resultJson)) return null
  const c = (resultJson as Record<string, unknown>).noChargeCause
  return c === 'NO_RESPONSE' || c === 'ACK_TIMEOUT' || c === 'TERMINAL_GONE' ? c : null
}

export function proyectarEstado(row: FilaProyectable): TerminalPaymentStatus {
  const desenlace = desenlaceCanonico(row)
  // R2-3: mientras se proyecta EN VUELO, un ACTIVE guardado (del cancel automático) sale null: ANDROID 2.22 e iOS 1.13 lo leen antes
  // que el estado y cortarían la consulta con «el cobro sigue activo».
  const enEspera = enEsperaDelCierre(row)
  return {
    requestId: row.requestId,
    venueId: row.venueId,
    terminalId: row.terminalId,
    status: proyectarStatus(row, desenlace),
    amount: row.amountCents / 100,
    tip: row.tipCents / 100,
    orderId: row.orderId,
    paymentId: row.paymentId ?? null,
    senderDevice: row.senderDevice,
    lateResult: row.lateResult,
    // Revisión de iOS (3-nov): con la ranura ya suelta (filas viejas soltadas por política), «el cobro sigue activo» es falso.
    cancelDisposition: enEspera
      ? null
      : proyectarCancelDisposition(
          fueSoltadaPorPolitica(row) && row.cancelDisposition === 'ACTIVE' ? null : row.cancelDisposition,
          desenlace,
        ),
    // Una lápida (`REJECTED_…`) sale FAILED y con su motivo: NO se traduce a UNKNOWN, sí prueba que no se creó.
    failureCode: row.failureCode ?? null,
    outcome: desenlace.outcome,
    outcomeEvidence: desenlace.outcomeEvidence,
    evidenceClass: desenlace.evidenceClass,
    ...(desenlace.reconciliationRequired ? { reconciliationRequired: true } : {}),
    // hz:ce654971:D7 (Codex r1 #2): el «falta $X» también sale aquí: si se perdió la respuesta del POST, la caja lo recupera con esta
    // consulta y sin él decía «El cobro fue rechazado» (suena al banco) y reintentaba con el importe viejo.
    // D53: lo mismo para «la cuenta cambió mientras se cobraba».
    ...(row.failureCode === 'BANK_DECLINED' ||
    row.failureCode === 'REJECTED_ORDER_AMOUNT_OVER_BALANCE' ||
    row.failureCode === 'REJECTED_ORDER_BALANCE_CHANGED'
      ? { errorMessage: mensajeDelServidor(row.resultJson) }
      : {}),
    ...(desenlace.outcomeEvidence === 'NO_EVIDENCE_AFTER_WINDOW' ? { noChargeCause: causaDelSobre(row.resultJson) } : {}),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  }
}

/** Lo que lee el cajero cuando la VENTA tiene un cobro pendiente de confirmar (409 `TERMINAL_BUSY`, `scope: 'ORDER'`). */
const MENSAJE_ORDEN_OCUPADA = 'Esta venta tiene un cobro pendiente de confirmar. Consulta su resultado antes de volver a pasar la tarjeta.'

/**
 * What the cashier reads on the tablet when the terminal is busy (Android shows this string as-is).
 * "Ocupada" alone sent Testarudo into a reboot loop; the amount, the age and the sender let them
 * tell a live charge from an unresolved one without promising a blind release.
 */
function busyMessage(
  terminalId: string,
  blocker: { status: TerminalPaymentRequestStatus; amountCents: number; senderDevice: string | null; createdAt: Date } | null,
): string {
  if (!blocker) return `La terminal ${terminalId} está ocupada procesando otro cobro`
  const minutes = Math.max(0, Math.floor((Date.now() - blocker.createdAt.getTime()) / 60_000))
  const amount = `$${(blocker.amountCents / 100).toFixed(2)}`
  if (blocker.status === TerminalPaymentRequestStatus.UNKNOWN) {
    return `La terminal ${terminalId} está ocupada por un cobro de ${amount} que quedó sin respuesta hace ${minutes} min; confirma el resultado en la terminal antes de volver a cobrar`
  }
  const desde = blocker.senderDevice ? ` desde ${blocker.senderDevice}` : ''
  return `La terminal ${terminalId} está ocupada por un cobro de ${amount} enviado hace ${minutes} min${desde}`
}

/**
 * Codex R14-4: `FOR UPDATE NOWAIT` sobre una fila tomada por otra transacción ⇒ `lock_not_available` (55P03). Prisma lo entrega
 * como error de consulta cruda con `meta.code` o con el texto de Postgres («could not obtain lock on row»).
 */
function esFilaTomadaSinEsperar(error: unknown): boolean {
  const texto = error instanceof Error ? error.message : String(error)
  const codigo = (error as { meta?: { code?: unknown } } | null)?.meta?.code
  return codigo === '55P03' || /55P03|could not obtain lock/i.test(texto)
}

/** La proyección de un Payment con la que se juzga su procedencia (`procedenciaDelPagoDeSolicitud`). */
const SELECCION_DE_PROCEDENCIA = {
  processorData: true,
  amount: true,
  tipAmount: true,
  source: true,
  orderId: true,
  terminalPaymentRequestId: true,
  terminal: { select: { serialNumber: true } },
} as const

function isPrismaUniqueViolation(err: unknown): boolean {
  return (
    (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') ||
    (typeof err === 'object' && err !== null && (err as { code?: string }).code === 'P2002')
  )
}

function resultToStatus(status: TerminalPaymentResult['status']): TerminalPaymentRequestStatus {
  switch (status) {
    case 'success':
      return TerminalPaymentRequestStatus.COMPLETED
    case 'failed':
      return TerminalPaymentRequestStatus.FAILED
    case 'cancelled':
      return TerminalPaymentRequestStatus.CANCELLED
    case 'timeout':
    default:
      return TerminalPaymentRequestStatus.UNKNOWN
  }
}

/**
 * Codex r5 (P1-N5): «la terminal NO afirmó haber cobrado en este sobre». Fragmento SQL y espejo JS, que tienen que contestar lo
 * MISMO (prueba de tabla contra Postgres en la suite de la ventana): la llave ausente, `{}` y el `null` JSON cuentan como «sin
 * afirmación»; un objeto con cualquier llave (aunque su valor sea `""`) o un valor que no es objeto cuentan como afirmación.
 * `nullif(…, 'null')` porque `->` devuelve el `null` JSON (no SQL NULL) cuando la llave existe con ese valor.
 */
export const sinAfirmacionDeLaTerminalSql = (resultJson: Prisma.Sql): Prisma.Sql =>
  Prisma.sql`coalesce(nullif(${resultJson}->'claimedSuccess', 'null'::jsonb), '{}'::jsonb) = '{}'::jsonb`
/**
 * La instancia sin calificar, para los `UPDATE`/`WHERE` de una sola tabla. Ronda 4: el cuerpo se parametriza por la COLUMNA
 * para que el selector de la red durable —que sí vive en un join con alias— pregunte lo MISMO, sin una segunda copia.
 */
const SIN_AFIRMACION_DE_LA_TERMINAL_SQL = sinAfirmacionDeLaTerminalSql(Prisma.raw('"resultJson"'))
export function afirmacionDeLaTerminal(resultJson: Prisma.JsonValue | null): Record<string, unknown> | null {
  const sobre = resultJson && typeof resultJson === 'object' && !Array.isArray(resultJson) ? (resultJson as Record<string, unknown>) : null
  const afirmacion = sobre?.claimedSuccess
  if (afirmacion === undefined || afirmacion === null) return null
  if (typeof afirmacion === 'object' && !Array.isArray(afirmacion)) {
    return Object.keys(afirmacion as Record<string, unknown>).length === 0 ? null : (afirmacion as Record<string, unknown>)
  }
  return { valor: afirmacion }
}

/**
 * El instante en que el SERVIDOR soltó la fila sin cobro, tal como lo dejó escrito quien la soltó: la ventana o el cierre de 10 s
 * (`releasedAfterWindow.releasedAt`) o el rechazo del banco (`bankDeclined.at`, Codex S1 r3 R3-5: sin él, un Payment que llegaba tras
 * BANK_DECLINED y una re-retención se registraba sin el aviso del aprobado tardío). `null` si no está o no se lee.
 */
function instanteDeLiberacionPorVentana(resultJson: Prisma.JsonValue | null): Date | null {
  const sobre = resultJson && typeof resultJson === 'object' && !Array.isArray(resultJson) ? (resultJson as Record<string, unknown>) : null
  const leer = (llave: string, campo: string) => {
    const v = sobre?.[llave]
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>)[campo] : undefined
  }
  const releasedAt = leer('releasedAfterWindow', 'releasedAt') ?? leer('bankDeclined', 'at')
  if (typeof releasedAt !== 'string') return null
  const fecha = new Date(releasedAt)
  return Number.isNaN(fecha.getTime()) ? null : fecha
}

/** El instante en que el CAJERO declaró «no se presentó tarjeta», tal como lo dejó en el sobre; `null` si no está o no se lee. */
function instanteDeDeclaracion(resultJson: Prisma.JsonValue | null): Date | null {
  const sobre = resultJson && typeof resultJson === 'object' && !Array.isArray(resultJson) ? (resultJson as Record<string, unknown>) : null
  const declaracion = sobre?.operatorResolution
  const acceptedAt = declaracion && typeof declaracion === 'object' ? (declaracion as Record<string, unknown>).acceptedAt : undefined
  if (typeof acceptedAt !== 'string') return null
  const fecha = new Date(acceptedAt)
  return Number.isNaN(fecha.getTime()) ? null : fecha
}

/**
 * Revisión final (17-sep, B): los dos códigos con los que el SERVIDOR soltó una venta SIN evidencia del procesador — la ventana
 * (`NO_EVIDENCE_AFTER_WINDOW`) y el testimonio del cajero (`OPERATOR_RECONCILED_NO_CHARGE`). Son los que esta regla re-retiene
 * cuando el banco aprueba después sin Payment. Los «no se cobró» acreditados por otra vía (declinación del procesador, cancelación
 * aceptada por la terminal, lápidas de admisión, entrega nunca hecha) quedan fuera de ella a propósito.
 */
// 🔴 `BANK_DECLINED` entra aquí por el P1-4 de Codex (21-sep-2026): una liberación por rechazo del banco
// necesita LA MISMA red que la declaración del cajero. Sin esto, los caminos que vuelven a retener —aprobación
// tardía, pago que no pudo ligarse, recuperación de colas viejas— responden `NOT_APPLICABLE` y la fila se queda
// liberada con dinero real encima.
const CODIGOS_DE_LIBERACION_REVERSIBLE: readonly string[] = ['NO_EVIDENCE_AFTER_WINDOW', 'OPERATOR_RECONCILED_NO_CHARGE', 'BANK_DECLINED']
/** El espejo en JS del `WHERE` del CAS de re-retención: FAILED, con uno de esos códigos y sin ganador (`paymentId IS NULL`). */
export function esLiberacionReversible(row: {
  status: TerminalPaymentRequestStatus
  failureCode: string | null
  paymentId: string | null
}) {
  return liberadaSinCobroReversible(row)
}
function liberadaSinCobroReversible(row: { status: TerminalPaymentRequestStatus; failureCode: string | null; paymentId: string | null }) {
  return (
    row.status === TerminalPaymentRequestStatus.FAILED &&
    CODIGOS_DE_LIBERACION_REVERSIBLE.includes(row.failureCode ?? '') &&
    row.paymentId == null
  )
}

/** Reconstruct a client-facing result from a stored row (for idempotent replay). */
/** Codex r1 (P1-D): las llaves con las que una terminal AFIRMA haber cobrado en un `success`. Sólo las presentes; nada se inventa. */
const LLAVES_DE_LA_AFIRMACION = ['paymentId', 'authorizationCode', 'transactionId', 'reference', 'readMode', 'approved'] as const
function claimedSuccessDe(result: TerminalPaymentResult): Record<string, unknown> {
  const crudo = result as unknown as Record<string, unknown>
  // Codex S1 r2 (R2-1): el `success` mismo ES la afirmación. Una Nexgo que encola su registro lo manda sin ids; sin esta llave la
  // afirmación quedaba vacía, no se persistía y a los 10 s la venta salía «no cobrada» después de que la terminal dijo que sí.
  const afirmacion: Record<string, unknown> = { status: 'success' }
  for (const llave of LLAVES_DE_LA_AFIRMACION) if (crudo[llave] !== undefined) afirmacion[llave] = crudo[llave]
  return afirmacion
}

function resultFromRow(row: {
  requestId: string
  status: TerminalPaymentRequestStatus
  paymentId: string | null
  resultJson: Prisma.JsonValue | null
  failureCode?: string | null
  cancelDisposition?: string | null
}): TerminalPaymentResult {
  // 🔴 La réplica y el GET clasifican con la MISMA función (§8 C.1): si divergieran, el mismo cobro diría una cosa
  // al reintentar el POST y otra al consultar su estado.
  const desenlace = desenlaceCanonico(row)
  const sobre =
    row.resultJson && typeof row.resultJson === 'object' && !Array.isArray(row.resultJson)
      ? (row.resultJson as Record<string, unknown>)
      : null

  // A committed Payment is authoritative even if an earlier socket cancellation
  // remains in the stored response envelope.
  if (desenlace.outcome === 'CHARGED') {
    return { ...(sobre ?? {}), requestId: row.requestId, status: 'success', paymentId: row.paymentId ?? undefined } as TerminalPaymentResult
  }
  // Sin desenlace acreditado la réplica NO puede decir «falló» ni «cancelado»: las apps leen los dos como finales y
  // sueltan su llave. Se conserva el texto guardado sólo si ya era un `timeout` (el mensaje concreto ayuda al cajero).
  if (desenlace.outcome === 'UNRESOLVED') {
    const mensaje =
      sobre?.status === 'timeout' && typeof sobre.errorMessage === 'string'
        ? sobre.errorMessage
        : 'Resultado pendiente de confirmar en la terminal'
    return { requestId: row.requestId, status: 'timeout', errorMessage: mensaje }
  }
  if (sobre) {
    // 🔴 Cobro simple · S1 (Codex plan r1 #5): una fila con desenlace NO puede salir como `timeout` (el POST lo convertiría en 504
    // y la tablet se quedaría en «sin confirmar»). El sobre de una fila que pasó por «sin respuesta» guarda su `timeout` original.
    if (sobre.status !== 'failed' && sobre.status !== 'cancelled') {
      const status = row.status === TerminalPaymentRequestStatus.CANCELLED ? 'cancelled' : 'failed'
      return { ...(sobre as unknown as TerminalPaymentResult), requestId: row.requestId, status }
    }
    return sobre as unknown as TerminalPaymentResult
  }
  switch (row.status) {
    case TerminalPaymentRequestStatus.FAILED:
      return { requestId: row.requestId, status: 'failed', errorMessage: 'El cobro falló' }
    case TerminalPaymentRequestStatus.CANCELLED:
      return { requestId: row.requestId, status: 'cancelled', errorMessage: 'Cancelado' }
    case TerminalPaymentRequestStatus.TIMED_OUT:
      return { requestId: row.requestId, status: 'timeout', errorMessage: 'La terminal no respondió a tiempo' }
    case TerminalPaymentRequestStatus.UNKNOWN:
    default:
      return { requestId: row.requestId, status: 'timeout', errorMessage: 'Resultado desconocido — verifica el estado en la terminal' }
  }
}

function validateReplayContract(
  row: {
    venueId: string
    terminalId: string
    amountCents: number
    tipCents: number
    orderId: string | null
    customerId?: string | null
    processedByStaffId?: string | null
    rating?: number | null
    skipReview?: boolean
  },
  request: TerminalPaymentRequest,
): void {
  const conflict =
    row.venueId !== request.venueId ||
    normalizeTerminalId(row.terminalId) !== normalizeTerminalId(request.terminalId) ||
    row.amountCents !== request.amountCents ||
    row.tipCents !== (request.tipCents ?? 0) ||
    row.orderId !== (request.orderId ?? null) ||
    (request.customerId !== undefined && row.customerId !== request.customerId) ||
    (request.processedByStaffId !== undefined && row.processedByStaffId !== request.processedByStaffId) ||
    (request.rating !== undefined && row.rating !== request.rating) ||
    (request.skipReview !== undefined && row.skipReview !== request.skipReview)
  if (conflict) throw new BadRequestError('Esta solicitud ya pertenece a otro cobro. Consulta el resultado original antes de continuar.')
}

/**
 * Transacción de admisión del cobro remoto: espera el candado de la terminal y el de la orden (otra admisión o un
 * registro de dinero en curso). Si no puede decidir en ese tiempo sale con 503 «reintenta con la misma solicitud»
 * (P2028/P2034), nunca con un 500 sin código.
 */
const ADMISSION_TX_TIMEOUT_MS = 15_000
const ADMISSION_TX_MAX_WAIT_MS = 5_000

/**
 * Motivos de rechazo de la ADMISIÓN que dejan lápida (H.5/H.6, 11-sep). El prefijo `REJECTED_` es lo que distingue una
 * lápida —prueba de «este cobro no se creó»— de cualquier otro FAILED. Ninguno está en `UNRESOLVED_FINANCIAL_OUTCOME`
 * ni en `SIN_DESENLACE_ACREDITADO`: una lápida no ocupa la terminal (FAILED no está en el índice parcial de la
 * ranura), no bloquea la orden, no la pregunta la sonda, no la barre el vigía, no la reentrega el replay, y el GET la
 * devuelve FAILED tal cual.
 */
type MotivoDeRechazo =
  | 'REJECTED_TERMINAL_NOT_CONNECTED'
  | 'REJECTED_TERMINAL_NO_SOCKET'
  | 'REJECTED_TERMINAL_OTHER_VENUE'
  | 'REJECTED_TERMINAL_BUSY'
  | 'REJECTED_ORDER_BUSY'
  | 'REJECTED_ORDER_CANCELLED'
  | 'REJECTED_ORDER_PAID'
  | 'REJECTED_ORDER_NOT_FOUND'
  /** Rappi 2b: pedido de Rappi en efectivo (lo cobra el repartidor; se registra con «Cobrar» en efectivo). */
  | 'REJECTED_ORDER_RAPPI_CASH'
  /** Pedidos en línea fase 2: el pedido ya se pagó (o apartó) con tarjeta en línea. */
  | 'REJECTED_ORDER_PAID_BY_CARD'
  | 'REJECTED_EXCHANGE_CHARGE_MISMATCH'
  | 'REJECTED_EXCHANGE_DIFFERENCE_ALREADY_CHARGED'
  /** hz:ce654971:D7: la cuenta ya tiene un abono y el cobro (sin propina) pasa de lo que falta. */
  | 'REJECTED_ORDER_AMOUNT_OVER_BALANCE'
  /** hz:e9ce0be7:D53: el saldo de la cuenta ya no es el que vio la caja al armar este cobro (`expectedBalanceBeforeCents`). */
  | 'REJECTED_ORDER_BALANCE_CHANGED'
  /** hz:ddfcd1d0:D5 (Codex r7 #3): la sucursal tiene las ventas apagadas (almacén): no se manda un cobro nuevo a la terminal. */
  | 'REJECTED_VENUE_SALES_DISABLED'
  /** hz:77a30fe8:D2: la sucursal está suspendida o cerrada: no se manda un cobro nuevo a la terminal. */
  | 'REJECTED_VENUE_NOT_OPERATIONAL'

/**
 * hz:ce654971:D7 · margen para los redondeos de la caja al repartir una cuenta (dividir «por producto» reparte su total local y
 * puede diferir unos centavos del servidor). La copia vieja que se quiere frenar cobra de más el abono entero, que es mayor.
 */
const MARGEN_DE_REDONDEO_SOBRE_EL_SALDO_CENTS = 100
/** 412 y no 400/409: las apps vivas (ANDROID ≥ 2.22, iOS ≥ 1.13) muestran tal cual el texto de cualquier 4xx fuera de esos. */
const HTTP_COBRO_MAYOR_QUE_EL_SALDO = 412
const COBRO_MAYOR_QUE_EL_SALDO = 'AMOUNT_EXCEEDS_REMAINING_BALANCE'
/** hz:ddfcd1d0:D5: el mismo texto y código que el candado de ventas (`assertVenueSalesEnabled`). */
const MENSAJE_VENTAS_APAGADAS = 'Esta sucursal no está habilitada para registrar ventas'
/** hz:e9ce0be7:D53: mismo 412 que el «falta $X» (las apps vivas muestran el texto tal cual). */
const LA_CUENTA_CAMBIO = 'ORDER_BALANCE_CHANGED'
/**
 * hz:5bda0b30:D1 · pedido que no se cobra en la terminal (Rappi en efectivo, pagado con tarjeta en línea). Las otras puertas los
 * rechazan con 409; aquí va 412 por la misma razón que el «falta $X»: con 409 las apps vivas consultan el estado y sólo dicen
 * «El cobro fue rechazado» (suena al banco); con 412 muestran este motivo. La lápida guarda el 412 y su réplica responde igual.
 */
const pedidoQueNoSeCobraEnLaTerminal = (mensaje: string, code: string, details?: unknown) =>
  new AppError(mensaje, HTTP_COBRO_MAYOR_QUE_EL_SALDO, true, code, details)

/** Lo que decide la transacción de admisión. El rechazo se DEVUELVE (no se lanza: el throw revertiría la lápida). */
type Admision =
  | { tipo: 'replica'; fila: FilaDeCobroRemoto }
  | { tipo: 'rechazada'; error: AppError }
  | { tipo: 'creada'; terminalEntry: NonNullable<ReturnType<typeof terminalRegistry.getTerminal>>; socketId: string }

/** ¿Es la lápida de un rechazo de admisión? Una fila FAILED cuyo `failureCode` empieza con `REJECTED_`. */
function esLapida(row: { status: TerminalPaymentRequestStatus; failureCode?: string | null }): boolean {
  return (
    row.status === TerminalPaymentRequestStatus.FAILED && typeof row.failureCode === 'string' && row.failureCode.startsWith('REJECTED_')
  )
}

/** A5 · E3: ¿es la lápida que deja la declaración del cajero cuando el POST nunca llegó (`resultJson.tombstone === true`)? */
function esLapidaDeDeclaracion(row: { resultJson: Prisma.JsonValue | null }): boolean {
  const sobre = row.resultJson
  return !!sobre && typeof sobre === 'object' && !Array.isArray(sobre) && (sobre as Record<string, unknown>).tombstone === true
}

/**
 * El `resultJson` de una lápida: la respuesta original (`httpStatus`, `code`, `message`, `details`) para reproducirla
 * idéntica. `status: 'failed'` + `errorMessage` lo dejan legible también para `resultFromRow` (respaldo: la réplica
 * normal NO pasa por ahí, lanza el mismo error).
 */
function respuestaDeLapida(requestId: string, error: AppError): Prisma.InputJsonObject {
  return {
    requestId,
    status: 'failed',
    errorMessage: error.message,
    httpStatus: error.statusCode,
    code: error.code ?? null,
    message: error.message,
    details: (error.details ?? null) as Prisma.InputJsonValue | null,
  }
}

/**
 * Reconstruye el MISMO rechazo desde la lápida: clase de error por el `failureCode` (columna tipada), y mensaje,
 * `details` y estado HTTP desde lo guardado. Si lo guardado no se puede leer, se reproduce igual con un texto genérico:
 * la fila sigue probando que el cobro no se creó.
 */
function errorDeLapida(row: { failureCode?: string | null; resultJson: Prisma.JsonValue | null }, requestId: string): AppError {
  const guardada =
    row.resultJson && typeof row.resultJson === 'object' && !Array.isArray(row.resultJson)
      ? (row.resultJson as Record<string, unknown>)
      : {}
  const detallesGuardados =
    guardada.details && typeof guardada.details === 'object' && !Array.isArray(guardada.details)
      ? (guardada.details as Record<string, unknown>)
      : {}
  const details = { ...detallesGuardados, requestId }
  const mensaje = (porDefecto: string) =>
    typeof guardada.message === 'string' && guardada.message.length > 0 ? guardada.message : porDefecto
  switch (row.failureCode as MotivoDeRechazo) {
    case 'REJECTED_EXCHANGE_CHARGE_MISMATCH':
      return new BadRequestError(
        mensaje('Este cobro debe ser la diferencia exacta del cambio, sin propina.'),
        'EXCHANGE_CHARGE_MISMATCH',
        details,
      )
    case 'REJECTED_EXCHANGE_DIFFERENCE_ALREADY_CHARGED':
      return new ConflictError(
        mensaje('La diferencia de este cambio ya tiene un cargo. Consulta su resultado.'),
        'EXCHANGE_DIFFERENCE_ALREADY_CHARGED',
        details,
      )
    case 'REJECTED_ORDER_AMOUNT_OVER_BALANCE':
      return new AppError(
        mensaje('La cuenta ya tiene un abono y este cobro pasa de lo que falta. Actualiza la cuenta y vuelve a intentar.'),
        HTTP_COBRO_MAYOR_QUE_EL_SALDO,
        true,
        COBRO_MAYOR_QUE_EL_SALDO,
        details,
      )
    case 'REJECTED_ORDER_BALANCE_CHANGED':
      return new AppError(
        mensaje('La cuenta cambió mientras se cobraba. No se cobró la tarjeta. Sal del cobro y cobra el saldo pendiente.'),
        HTTP_COBRO_MAYOR_QUE_EL_SALDO,
        true,
        LA_CUENTA_CAMBIO,
        details,
      )
    case 'REJECTED_TERMINAL_NOT_CONNECTED':
      return new TerminalUnavailableError(mensaje('La terminal no está conectada'), 404, 'TERMINAL_NOT_CONNECTED', details)
    case 'REJECTED_TERMINAL_NO_SOCKET':
      return new TerminalUnavailableError(
        mensaje('La terminal está registrada pero no tiene conexión de socket. Reinicia la app de la terminal.'),
        422,
        'TERMINAL_NO_SOCKET',
        details,
      )
    case 'REJECTED_TERMINAL_OTHER_VENUE':
      return new TerminalUnavailableError(mensaje('La terminal no pertenece a esta sucursal'), 403, 'TERMINAL_NOT_IN_VENUE', details)
    case 'REJECTED_VENUE_SALES_DISABLED':
      return new AppError(mensaje(MENSAJE_VENTAS_APAGADAS), 403, true, VENUE_SALES_DISABLED, details)
    case 'REJECTED_VENUE_NOT_OPERATIONAL':
      return new AppError(mensaje('Esta sucursal no está operacional.'), 412, true, 'VENUE_NOT_OPERATIONAL', details)
    case 'REJECTED_TERMINAL_BUSY':
    case 'REJECTED_ORDER_BUSY': {
      const guardado = detallesGuardados.blockingRequest as Partial<TerminalBusyBlockingRequest> | undefined
      const blockingRequest: TerminalBusyBlockingRequest =
        guardado && typeof guardado === 'object' && typeof guardado.requestId === 'string'
          ? (guardado as TerminalBusyBlockingRequest)
          : { requestId: 'unknown', ageSeconds: 0 }
      // A5: el `scope` sale del MOTIVO (columna tipada), también para las lápidas anteriores que no lo guardaron.
      return new TerminalBusyError(
        mensaje('La terminal está ocupada procesando otro cobro'),
        blockingRequest,
        requestId,
        row.failureCode === 'REJECTED_ORDER_BUSY' ? 'ORDER' : 'TERMINAL',
      )
    }
    case 'REJECTED_ORDER_CANCELLED':
      return new BadRequestError(
        mensaje('La cuenta está cancelada: no se puede cobrar. Actualiza la lista de órdenes.'),
        'ORDER_CANCELLED_NO_NEW_CHARGE',
        details,
      )
    case 'REJECTED_ORDER_RAPPI_CASH':
      return pedidoQueNoSeCobraEnLaTerminal(mensaje(MENSAJE_RAPPI_SOLO_EFECTIVO), 'RAPPI_CASH_ORDER_CASH_ONLY', details)
    case 'REJECTED_ORDER_PAID_BY_CARD':
      return pedidoQueNoSeCobraEnLaTerminal(mensaje(MENSAJE_PAGADO_CON_TARJETA), ONLINE_ORDER_PAID_BY_CARD, details)
    case 'REJECTED_ORDER_PAID':
      return new OrderAlreadyPaidError(mensaje('La cuenta ya está pagada por completo. Actualiza la lista de órdenes.'), details)
    case 'REJECTED_ORDER_NOT_FOUND':
      return new BadRequestError(
        mensaje('La cuenta no existe en esta sucursal. Actualiza la lista de órdenes.'),
        'ORDER_NOT_FOUND',
        details,
      )
    default: {
      // Un motivo que este código no conoce (lo escribió una versión más nueva): se reproduce lo guardado tal cual.
      const httpStatus = typeof guardada.httpStatus === 'number' ? guardada.httpStatus : 400
      return new AppError(
        mensaje('Este cobro no se creó.'),
        httpStatus,
        true,
        typeof guardada.code === 'string' ? guardada.code : undefined,
        details,
      )
    }
  }
}

/**
 * El cobro que ocupa, tal como se le describe al cajero (monto, antigüedad, aparato). Sin claves en `undefined`: el
 * mismo objeto se guarda en la lápida y la réplica lo devuelve idéntico. `null` = el que ocupa es de OTRO venue y no
 * se describe (ni monto ni aparato ajenos).
 */
function bloqueadorVisible(
  row: { requestId: string; amountCents: number; senderDevice: string | null; createdAt: Date } | null,
): TerminalBusyBlockingRequest {
  if (!row) return { requestId: 'unknown', ageSeconds: 0 }
  return {
    requestId: row.requestId,
    amountCents: row.amountCents,
    ...(row.senderDevice ? { senderDevice: row.senderDevice } : {}),
    ageSeconds: Math.max(0, Math.floor((Date.now() - row.createdAt.getTime()) / 1000)),
  }
}

/** P2028 (tiempo agotado / transacción cerrada) o P2034 (conflicto o deadlock): la admisión no pudo decidir. */
function esContencionDeTransaccion(err: unknown): boolean {
  const code =
    err instanceof Prisma.PrismaClientKnownRequestError
      ? err.code
      : typeof err === 'object' && err !== null
        ? (err as { code?: unknown }).code
        : undefined
  return code === 'P2028' || code === 'P2034'
}

/** `details.requestId` sólo con llave del cliente: sin ella no hay nada durable que lo respalde. */
function detallesDelCliente(idDelCliente: string | null): { requestId: string } | undefined {
  return idDelCliente ? { requestId: idDelCliente } : undefined
}

/** S0 (Codex, 13-sep-2026): el veredicto del ARBITRAJE de un registro que dice pertenecer a una solicitud POS→terminal. */
export type FilaArbitrada = {
  id: string
  requestId: string
  status: TerminalPaymentRequestStatus
  orderId: string | null
  amountCents: number
  tipCents: number
}
export type ArbitrajeDeRegistro =
  | { kind: 'NO_REQUEST' }
  | {
      kind: 'INVALID_ASSOCIATION'
      reason: 'NO_TERMINAL_IDENTITY' | 'TERMINAL_MISMATCH' | 'ORDER_MISMATCH' | 'ATTEMPT_LINKED_ELSEWHERE'
    }
  | { kind: 'WINNER'; row: FilaArbitrada }
  | { kind: 'RETRY_OF_WINNER'; winnerPaymentId: string }
  | { kind: 'SECOND_CAPTURE'; winnerPaymentId: string; winnerOrderId: string; winnerIdempotencyKey: string | null; row: FilaArbitrada }

/** S0: lo que `closeRowFromPaymentTx` hizo de verdad. «No lanzó» ≠ ligó. */
export type CloseRowOutcome =
  | {
      bound: true
      reopened: boolean
      contractMismatch: boolean
      /** El estado de la fila ANTES de ligar el Payment. */
      previousStatus: TerminalPaymentRequestStatus
      /** EXACTAMENTE la condición de la alarma 🚨 de abajo (`reopened || CANCEL_REQUESTED`): dinero sobre una fila que ya dábamos por cerrada o en cancelación. */
      alarmed: boolean
      /**
       * Sólo cuando la fila venía LIBERADA sin evidencia del procesador — por la ventana (`FAILED/NO_EVIDENCE_AFTER_WINDOW`) o por el
       * cajero (`FAILED/OPERATOR_RECONCILED_NO_CHARGE`, ronda 2 del 17-sep) — y el banco aprobó DESPUÉS: cuántos cobros con tarjeta
       * recibió la orden desde la liberación, sin contar este Payment ni reembolsos (`null` = sin orden), y con qué código se había
       * liberado. Es «otros cobros registrados hasta ahora», no una prueba de doble cobro — quien revisa decide.
       */
      lateAfterWindow?: { otherCardPaymentsOnOrderAfterRelease: number | null; previousFailureCode?: string; releasedAt?: string }
    }
  | {
      bound: false
      reason:
        | 'NO_REQUEST'
        | 'ALREADY_BOUND'
        | 'PAYMENT_NOT_ELIGIBLE'
        | 'PAYMENT_BOUND_ELSEWHERE'
        | 'PAYMENT_TAGGED_FOR_ANOTHER_REQUEST'
        | 'NO_TERMINAL_IDENTITY'
        | 'TERMINAL_MISMATCH'
        | 'SOCKET_ATTRIBUTION_MISMATCH'
        | 'ERROR'
    }

/**
 * S1 (checkpoint 1 del webhook como primer confirmador, Codex 13-sep-2026): veredicto del vínculo intento → solicitud
 * que anuncia la terminal. Viaja ENTERO en el ack del socket — un booleano no le diría a la terminal si puede ejecutar.
 *  · `LINKED`          intento nuevo sobre una solicitud con la ranura retenida (en vuelo o UNKNOWN);
 *  · `ALREADY_LINKED`  el mismo vínculo repetido (idempotente, aunque la solicitud ya haya terminado);
 *  · `LATE_EVIDENCE`   intento nuevo sobre una solicitud ya cerrada: se guarda como evidencia para correlacionar un
 *                      webhook o una consulta por intento, pero `executionAuthorized: false` — no autoriza el SDK.
 *  `reason: 'ERROR'` sólo lo pone el cableado del socket cuando el handler revienta; el servicio nunca lo devuelve.
 */
export type AttemptLinkAck =
  | {
      success: true
      outcome: 'LINKED' | 'ALREADY_LINKED' | 'LATE_EVIDENCE'
      requestStatus: TerminalPaymentRequestStatus
      executionAuthorized: boolean
    }
  | { success: false; reason: 'INVALID' | 'NOT_OWNER' | 'ATTEMPT_OWNED_BY_OTHER_REQUEST' | 'ERROR' }

/**
 * Revisión final (17-sep): el desenlace de RE-RETENER una solicitud ya liberada sin evidencia del procesador (ventana o cajero).
 * `DEFERRED` = no se pudo decidir (candado ocupado, base caída) y nada se escribió: quien llama lo vuelve a pedir.
 */
/**
 * Ronda 3 (17-sep, P1-B): `IDENTITY_MISMATCH` = la señal existe pero la identidad ACREDITADA de quien la trae no es la
 * terminal de esa solicitud (regla T10). No se tocó la fila y NO hay nada que reintentar — a diferencia de `DEFERRED`.
 */
export type ResultadoDeReRetencion = 'HELD' | 'NOT_APPLICABLE' | 'DEFERRED' | 'IDENTITY_MISMATCH'
/** Revisión final (B): por qué el aviso APROBADO del banco no creó el Payment. */
export type MotivoDeRetencionPorAprobacion =
  | 'AMOUNT_MISMATCH'
  | 'PROCESSING_ERROR'
  | 'LINK_TERMINAL_MISMATCH'
  | 'POSSIBLE_REFERENCE_COLLISION'
/** Ronda 2 (P1): quién intentó ligar un cobro ligado a una solicitud ya liberada y no pudo (queda en el sobre y en el asiento). */
export type OrigenDeRetencionPorPago =
  | 'REST'
  | 'WEBHOOK'
  | 'SOCKET'
  | 'VENTANA'
  | 'BARRIDO_VENCIDAS'
  | 'BARRIDO_UNKNOWN'
  | 'BARRIDO_SOLTADAS'
  | 'BARRIDO_LIBERADAS'
  | 'LIBERACION_MANUAL'
  /** Ronda 3 (P1-A): el backfill del webhook, ANTES de sellar el evento con la llave del Payment. */
  | 'BACKFILL'
  /** Ronda 3 (P1-A): la red durable — el barrido de liberadas CON un Payment ligado, sin la ventana de 30 min. */
  | 'BARRIDO_LIGADOS'
  /** Ronda 4 (P1-B, P1-C): la MISMA red, sobre las señales que no producen Payment (colisión de referencia, afirmación). */
  | 'BARRIDO_SENALES'
/**
 * Las CUATRO variantes del núcleo `reRetenerSolicitudLiberada` — una por cada señal positiva que puede aparecer sobre una
 * solicitud ya liberada sin evidencia del procesador:
 *  · `APROBACION`               el banco aprobó un intento vinculado y no hay Payment       ⇒ `BANK_APPROVED_AWAITING_PAYMENT`
 *  · `PAGO_SIN_LIGAR`           hay un Payment ligado que nadie pudo LIGAR                  ⇒ `PAYMENT_UNBOUND_AWAITING_REVIEW`
 *  · `COLISION_DE_REFERENCIA`   hay EVIDENCIA PENDING de conciliación apuntada a la fila    ⇒ `PAYMENT_UNBOUND_AWAITING_REVIEW`
 *  · `AFIRMACION_DE_LA_TERMINAL` la propia terminal AFIRMÓ haber cobrado, sin Payment       ⇒ `PAYMENT_UNBOUND_AWAITING_REVIEW`
 */
type VarianteDeReRetencion =
  | { tipo: 'APROBACION'; attemptId: string; eventLogId: string; motivo: MotivoDeRetencionPorAprobacion }
  | { tipo: 'PAGO_SIN_LIGAR'; paymentId: string | null; origen: OrigenDeRetencionPorPago }
  | { tipo: 'COLISION_DE_REFERENCIA'; paymentId: string; capturedBySerial: string | null; origen: OrigenDeRetencionPorPago }
  | { tipo: 'AFIRMACION_DE_LA_TERMINAL'; origen: OrigenDeRetencionPorPago }

/**
 * Lo único que cambia entre las cuatro variantes del núcleo: la llave del sobre, la acción del asiento, el texto que lee el
 * POS, y los textos del 🚨 y del correo. Las dos primeras conservan su contrato EXACTO (la ronda 1 y la 2 tienen pruebas que
 * fijan el asunto y la forma de `data`). `instante` es el nombre del campo con la hora de la retención: `heldAt` es el
 * histórico de esas dos; las nuevas usan `at`, el del brief.
 */
const MARCA_DE_LA_RETENCION: Record<
  VarianteDeReRetencion['tipo'],
  { claveDelSobre: string; accion: string; mensaje: string; asunto: string; grito: string; instante: 'heldAt' | 'at' }
> = {
  APROBACION: {
    claveDelSobre: 'bankApprovedAfterRelease',
    accion: 'TERMINAL_PAYMENT_WINDOW_BANK_APPROVED_AWAITING_PAYMENT',
    mensaje: 'El banco aprobó este cobro después de liberarlo y todavía no está registrado. No lo cobres otra vez: se está revisando.',
    asunto: 'Aprobación del banco sobre un cobro ya liberado',
    grito: '',
    instante: 'heldAt',
  },
  PAGO_SIN_LIGAR: {
    claveDelSobre: 'unboundPaymentAfterRelease',
    accion: 'TERMINAL_PAYMENT_UNBOUND_PAYMENT_AFTER_RELEASE',
    mensaje:
      'Llegó un cobro con tarjeta de este intento después de liberarlo y no se pudo ligar. No lo cobres otra vez: se está revisando.',
    asunto: 'Cobro con tarjeta sin ligar sobre un cobro ya liberado',
    grito: '',
    instante: 'heldAt',
  },
  COLISION_DE_REFERENCIA: {
    claveDelSobre: 'referenceCollisionAfterRelease',
    accion: 'TERMINAL_PAYMENT_REFERENCE_COLLISION_AFTER_RELEASE',
    mensaje: 'Llegó un registro con la referencia de otro cobro después de liberar este intento. No lo cobres otra vez: se está revisando.',
    asunto: 'Colisión de referencia sobre un cobro ya liberado',
    grito: 'A reference-collision evidence landed on a request already RELEASED (window/cashier) — request held for review',
    instante: 'at',
  },
  AFIRMACION_DE_LA_TERMINAL: {
    claveDelSobre: 'terminalClaimedSuccessAfterRelease',
    accion: 'TERMINAL_PAYMENT_TERMINAL_CLAIM_AFTER_RELEASE',
    mensaje: 'La terminal afirmó haber cobrado este intento después de liberarlo. No lo cobres otra vez: se está revisando.',
    asunto: 'La terminal afirmó haber cobrado un cobro ya liberado',
    grito: 'The terminal CLAIMED it charged a request already RELEASED (window/cashier) and no Payment proves it — held for review',
    instante: 'at',
  },
}

/**
 * Correo ops de la aprobación tardía tras una liberación sin evidencia del procesador: la ventana o, desde la ronda 2 (17-sep), la
 * declaración del cajero. Corre DESPUÉS del commit y sin `await` encadenado: dentro de la
 * transacción podría salir y luego revertirse, y repetirse al reintentar (Codex, Task 0, P2). El asiento durable y único es
 * el `ActivityLog` de `closeRowFromPaymentTx`; el correo es best-effort y NO se promete «exactamente una vez».
 * La llaman los llamadores de `closeRowFromPaymentTx` tras su commit — el registrador REST/webhook (orden y venta rápida),
 * el registro repetido, el `success` de la terminal por SOCKET (`closeRow`), la ventana (`RECONCILED`), el barrido de 30 min
 * de las liberadas por la ventana y, desde Codex r4 (P2-N4), también el barrido de vencidas (`reconcileStaleRequests`), la
 * rama UNKNOWN de `reconcileUnknownRequests` y la liberación manual (`releaseUnknownRequest`): en los tres la fila puede
 * liberarse por la ventana y recibir su Payment ENTRE la lectura y el cierre, y reabierta ya no entra al barrido de 30 min.
 * El único cierre que no la llama es el barrido de las soltadas por política (`AUTO_RELEASED`/`MANUAL_RELEASE`), que manda
 * su propio correo de doble cobro en todo caso. Sin `lateAfterWindow` en el desenlace no hace nada. `sendOpsAlert` nunca rechaza.
 */
export function avisarAprobacionTardiaTrasVentana(
  cierre: CloseRowOutcome | null,
  ctx: { requestId: string; venueId: string; paymentId: string; terminalId: string | null; orderId: string | null },
): void {
  if (!cierre?.bound || !cierre.lateAfterWindow) return
  const otros = cierre.lateAfterWindow.otherCardPaymentsOnOrderAfterRelease
  // Ronda 2 (17-sep, hermano): la DECLARACIÓN del cajero dispara la misma detección; el asunto y la primera línea dicen cuál de las
  // dos liberaciones fue. Un desenlace sin código previo (construido antes de este cambio) es la ventana, como siempre.
  const porCajero = cierre.lateAfterWindow.previousFailureCode === 'OPERATOR_RECONCILED_NO_CHARGE'
  void sendOpsAlert({
    subject: `${porCajero ? 'Cobro aprobado tarde tras la declaración del cajero' : 'Cobro aprobado tarde tras la ventana'} — ${
      ctx.terminalId ?? 'terminal desconocida'
    }`,
    lines: [
      porCajero
        ? // 🔴 P3 de Codex (18-sep): hay DOS declaraciones y este texto atribuía siempre la de gerencia. Quien
          // declaró «revisé la terminal y no se cobró» no afirmó que nadie presentara tarjeta.
          `El banco aprobó un cobro (${ctx.paymentId}) de la solicitud ${ctx.requestId} después de que un operador declarara que ese cobro no había pasado.`
        : `El banco aprobó un cobro (${ctx.paymentId}) de la solicitud ${ctx.requestId} después de que se diera por no cobrado (sin respuesta del banco).`,
      otros === null
        ? 'Sin orden ligada: no se pudo contar otros cobros.'
        : otros > 0
          ? `🔴 La orden ${ctx.orderId} tiene ${otros} cobro(s) con tarjeta registrados después de liberarla: revisar si hay que devolver uno.`
          : 'La orden no muestra otro cobro con tarjeta posterior en esta orden: sólo confirmar que quedó registrado.',
    ],
  })
  // 🔴 Cobro simple · S1.6 (22-nov): el aviso al DUEÑO y a los GERENTES, en TODO aprobado tardío (la ventana, el «no cobrado» de los
  // 10 s o una declaración vieja), con el cómo devolver según el procesador. Fire-and-forget, después del commit.
  const desde = cierre.lateAfterWindow.releasedAt ? new Date(cierre.lateAfterWindow.releasedAt) : null
  void import('./tpv/avisoDeCobroTardio').then(m =>
    m.avisarAprobadoTardioDeLaSolicitud({
      requestId: ctx.requestId,
      venueId: ctx.venueId,
      paymentId: ctx.paymentId,
      orderId: ctx.orderId,
      desde,
    }),
  )
  // 18-sep: además del correo a operaciones, AVISAR AL CAJERO en su aparato. El correo llega a quien administra;
  // quien puede cobrar otra vez por error es la persona que declaró, y hasta hoy no se enteraba de nada.
  // Fire-and-forget y nunca lanza: un aviso no puede deshacer el registro de un cobro.
  if (porCajero) {
    void import('./tpv/avisoDeCobroTardio').then(m =>
      m.avisarCobroTardioAlCajero({
        requestId: ctx.requestId,
        venueId: ctx.venueId,
        paymentId: ctx.paymentId,
        terminalId: ctx.terminalId,
        orderId: ctx.orderId,
      }),
    )
  }
}

class TerminalPaymentService {
  private unknownCursor: { createdAt: Date; id: string } | null = null
  private pendingPayments = new Map<string, PendingPayment>()
  /** requestId → temporizador en proceso de la VENTANA DE CONFIRMACIÓN (la rapidez; el watchdog es la durabilidad). */
  private ventanasProgramadas = new Map<string, NodeJS.Timeout>()
  /** requestId → cuándo la terminal contestó a la sonda SIN evidencia acreditada (throttle del re-sondeo). */
  private unaccreditedProbeAnswers = new Map<string, number>()
  /**
   * B0-2 (20-oct): terminal normalizada → la última fila del lote anterior de la sonda. Sin él la sonda tomaba siempre
   * las 25 más antiguas y la 26 no llegaba nunca. Memoria de proceso a propósito: un reinicio vuelve a empezar por las
   * más antiguas, que es lo correcto. Sólo hay entrada mientras la terminal tiene más de un lote pendiente.
   */
  private probeCursors = new Map<string, { createdAt: Date; id: string }>()
  /** S2 (A4b): requestId → temporizador en proceso que suelta la RANURA 10 s tras el cese acreditado (el watchdog es la red). */
  private liberacionesTrasCierre = new Map<string, NodeJS.Timeout>()
  /** S2: cursor propio del barrido de las filas con el cese acreditado (`liberarTrasCierreDeEjecucion`). */
  private cierreCursor: { createdAt: Date; id: string } | null = null
  /** D3: al topar 5000 candidatas, la siguiente pasada continúa; al agotar vuelve al principio. */
  private positivasCursor: { createdAt: Date; id: string } | null = null
  /** Asientos de anomalías ya escritos en ESTE proceso (`acción:fila`). Atajo: la bitácora es la verdad entre reinicios. */
  private anomaliasAuditadas = new Set<string>()
  /**
   * Ronda 4: contradicciones de identidad (T10) que la RED DURABLE ya gritó en ESTE proceso (`venue:solicitud:evidencia`).
   * La fila no se toca, así que el selector la vuelve a traer cada 30 s: sin esto el mismo 🚨 saldría ~20 000 veces en el
   * horizonte de 7 días y taparía las alarmas reales. Es memoria de proceso a propósito (un reinicio vuelve a gritar UNA vez).
   */
  private contradiccionesDeLaRed = new Set<string>()
  private pendingReceiptPrints = new Map<string, PendingReceiptPrint>()
  private pendingRefundRequests = new Map<string, PendingRefundRequest>()
  /** terminal normalizada → cuándo le pidió ESTE proceso su último cobro, impresión o devolución. */
  private ultimoUso = new Map<string, number>()
  /** Las aperturas ya pedidas, por su número (`requestRefundOnTerminal`). */
  private aperturasDeDevolucion = new Map<string, { de: string; respuesta: Promise<TerminalRefundResult> }>()

  /** Best-effort busy flag for the terminal picker (authoritative gate is the send itself). */
  async isTerminalBusy(terminalId: string, venueId: string): Promise<boolean> {
    const lockKey = normalizeTerminalId(terminalId)
    const active = await prisma.terminalPaymentRequest.findFirst({
      where: { terminalId: lockKey, venueId, ...predicadoDeBloqueo(getVenuesEstrictos()) },
      select: { id: true },
    })
    return active !== null
  }

  /** Se llama ANTES de tocar la base: hasta que la fila queda guardada, y con una impresión o una devolución, sólo se sabe por aquí. */
  private anotarUso(terminalId: string): void {
    this.ultimoUso.set(normalizeTerminalId(terminalId), Date.now())
  }

  /** ¿ESTE proceso le pidió algo hace poco? Sin esperas. */
  terminalRecienUsada(terminalId: string): boolean {
    return Date.now() - (this.ultimoUso.get(normalizeTerminalId(terminalId)) ?? 0) < TERMINAL_QUIETA_MS
  }

  /**
   * Las terminales con un cobro en vuelo, o que se movió hace poco (terminara como terminara). El que nunca le llegó no cuenta: si no, el
   * «no está conectada» que le sale a la cajera en pleno relevo dejaría a esa terminal otros 90 s con el viejo.
   */
  async terminalesUsadasHacePoco(): Promise<Set<string>> {
    const filas = await prisma.terminalPaymentRequest.groupBy({
      by: ['terminalId'],
      where: {
        OR: [{ status: { in: IN_FLIGHT } }, { deliveryAttempts: { gt: 0 }, updatedAt: { gte: new Date(Date.now() - TERMINAL_QUIETA_MS) } }],
      },
    })
    return new Set(filas.map(f => f.terminalId))
  }

  /** Normalized terminalIds that currently hold a slot (batch for the picker). */
  async getBusyTerminalIds(venueId: string, candidateTerminalIds: readonly string[]): Promise<Set<string>> {
    void venueId // los candidatos ya llegan acotados al venue por el picker; ver el porqué abajo.
    const candidates = [...new Set(candidateTerminalIds.map(normalizeTerminalId))]
    const busy = new Set<string>()
    // The legacy picker remains complete. Aggregate only its live candidates in
    // sequential batches; historical duplicates never cross the database boundary.
    // 🔴 SIN filtro de venue a propósito: la reserva es FÍSICA, del aparato. Una terminal que
    // cambió de sucursal con un cobro sin resolver en la anterior se anunciaba LIBRE en la nueva
    // —la admisión sí la bloqueaba, pero el picker la ofrecía—, y ofrecerla es mandarle un
    // segundo cobro al mismo aparato. Los candidatos ya vienen acotados al venue por quien
    // llama, y esto devuelve SÓLO el conjunto de ocupados: ningún dato financiero ajeno sale.
    for (let offset = 0; offset < candidates.length; offset += 100) {
      const rows = await prisma.terminalPaymentRequest.groupBy({
        by: ['terminalId'],
        where: { terminalId: { in: candidates.slice(offset, offset + 100) }, ...predicadoDeBloqueo(getVenuesEstrictos()) },
        orderBy: { terminalId: 'asc' },
        take: 100,
      })
      for (const row of rows) busy.add(row.terminalId)
    }
    return busy
  }

  /**
   * Send a payment request to a terminal and wait for the result.
   * Returns a Promise that resolves when the terminal responds or times out.
   *
   * 🔴 Admisión (H.5/H.6, 11-sep): la réplica, la terminal (registro, venue, socket), la ranura y la orden se deciden
   * TODAS bajo el candado de la terminal. Todo rechazo que el POS pueda leer como «este cobro no se creó» deja, en la
   * MISMA transacción, una LÁPIDA para su `requestId` (FAILED, `failureCode` `REJECTED_…`, sin entregas, vencida) y el
   * error se lanza DESPUÉS del commit. Una copia posterior del MISMO POST (reintento de transporte, duplicado, entrega
   * tardía de un proxy) encuentra la lápida y repite el mismo rechazo: ya no crea ni entrega un cobro que la tablet dio
   * por no enviado (y que el cajero ya cobró de otra forma). Sin `requestId` del cliente no hay lápida: nadie podría
   * reproducirla.
   */
  async sendPaymentToTerminal(request: TerminalPaymentRequest): Promise<TerminalPaymentResult> {
    const { terminalId, venueId } = request
    this.anotarUso(terminalId)

    // NOTE: a registry socketId can be STALE (terminal dropped ungracefully; the HTTP
    // heartbeat preserves the old id — terminal-registry.ts). The emit below is
    // fire-and-forget, so a dead socket silently no-ops → the POS hangs the full 5 min →
    // watchdog parks the row UNKNOWN → the terminal is stuck-busy until manual reconcile.
    // The real fix is emit-with-ack + timeout (covers BOTH a fully-gone socket and a
    // half-open zombie), version-gated per the arbitration spec — deliberately NOT a
    // pre-INSERT liveness probe, which misses the half-open case we actually observe.

    // Use client-provided requestId if available, otherwise generate one
    const requestId = request.requestId || uuidv4()
    // La lápida sólo tiene sentido con la llave del CLIENTE: es la que traerá una copia posterior del mismo POST.
    const idDelCliente = request.requestId ? requestId : null
    // La MISMA normalización con la que el registro guarda sus entradas (`terminal-registry.ts`): candado, lápida y
    // fila quedan en la misma llave aunque la terminal no esté registrada.
    const lockKey = normalizeTerminalId(terminalId)

    // Acquire the durable per-terminal slot by INSERTing the row. The partial
    // UNIQUE index on terminalId (active statuses) is the mutex: a concurrent
    // second active charge fails with P2002 — correct across restarts and
    // multiple server instances, no in-memory lock needed.
    const persisted = true
    const reserve = async (tx: Prisma.TransactionClient): Promise<Admision> => {
      // Physical admission includes historical unresolved rows outside the partial UNIQUE index.
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))::text`
      const existing = await tx.terminalPaymentRequest.findFirst({ where: { requestId, venueId } })
      if (existing) return { tipo: 'replica', fila: existing }

      const detalles = idDelCliente ? { requestId: idDelCliente } : undefined
      /** El rechazo se DEVUELVE (no se lanza: el throw revertiría la lápida) y se lanza después del commit. */
      const rechazar = async (motivo: MotivoDeRechazo, error: AppError): Promise<Admision> => {
        if (idDelCliente) {
          await tx.terminalPaymentRequest.create({
            data: {
              requestId: idDelCliente,
              venueId,
              terminalId: lockKey,
              status: TerminalPaymentRequestStatus.FAILED,
              failureCode: motivo,
              amountCents: request.amountCents,
              tipCents: request.tipCents ?? 0,
              orderId: request.orderId ?? null,
              requestedById: request.requestedBy ?? null,
              senderDevice: request.senderDeviceName ?? null,
              customerId: request.customerId ?? null,
              processedByStaffId: request.processedByStaffId ?? null,
              rating: request.rating ?? null,
              skipReview: request.skipReview ?? true,
              // Vencida desde que nace y sin entregas: nadie la espera, nadie la reentrega y la sonda no la pregunta.
              expiresAt: new Date(),
              deliveryProvenance: { deliveries: [] },
              resultJson: respuestaDeLapida(idDelCliente, error),
            },
          })
        }
        logger.warn(`🪦 [TerminalPayment] Admission rejected${idDelCliente ? ' — tombstone written' : ''}`, {
          requestId,
          terminalId: lockKey,
          venueId,
          motivo,
        })
        return { tipo: 'rechazada', error }
      }
      /**
       * La VENTA tiene un cobro sin desenlace: motivo `REJECTED_ORDER_BUSY` y `scope: 'ORDER'`. Una sola forma para las dos
       * ramas que lo detectan (la de la orden y, desde I1, la de la terminal ocupada por un cobro de la MISMA orden), así
       * que el mensaje y el `blockingRequest` no pueden divergir. La réplica de la lápida deduce el `scope` del motivo.
       */
      const rechazarPorOrdenOcupada = (bloqueador: Parameters<typeof bloqueadorVisible>[0]): Promise<Admision> =>
        rechazar(
          'REJECTED_ORDER_BUSY',
          new TerminalBusyError(MENSAJE_ORDEN_OCUPADA, bloqueadorVisible(bloqueador), idDelCliente ?? undefined, 'ORDER'),
        )

      // 🔴 La terminal se revisa AQUÍ, bajo el candado y después de la réplica (H.5). Antes se revisaba fuera y antes
      // de buscar la fila: un «no está conectada» sin rastro dejaba pasar una copia posterior del mismo POST.
      const terminalEntry = terminalRegistry.getTerminal(terminalId)
      if (!terminalEntry) {
        logger.error(`❌ [TerminalPayment] Terminal not found in registry`, {
          terminalId,
          registeredTerminals: terminalRegistry.getAllTerminalIds(),
        })
        return rechazar(
          'REJECTED_TERMINAL_NOT_CONNECTED',
          new TerminalUnavailableError(`La terminal ${terminalId} no está conectada`, 404, 'TERMINAL_NOT_CONNECTED', detalles),
        )
      }
      if (terminalEntry.venueId !== venueId) {
        // Nunca se le habla a la terminal de otro negocio (antes lo cortaba el controlador, sin lápida).
        return rechazar(
          'REJECTED_TERMINAL_OTHER_VENUE',
          new TerminalUnavailableError('La terminal no pertenece a esta sucursal', 403, 'TERMINAL_NOT_IN_VENUE', detalles),
        )
      }
      // hz:ddfcd1d0:D5 (Codex r7 #3): una sucursal con las ventas apagadas no admite un cobro NUEVO, con orden o sin ella (el de sin
      // orden no pasa por el disparador de `Order`). Con lápida, como los demás rechazos: una copia tardía del mismo POST repite el
      // 403 aunque luego se prendan las ventas. Lo que la terminal YA cobró se sigue registrando (`recordFastPayment`, B).
      const sucursal = await tx.venue.findUnique({ where: { id: venueId }, select: { salesEnabled: true, status: true } })
      if (sucursal?.salesEnabled === false) {
        return rechazar('REJECTED_VENUE_SALES_DISABLED', new AppError(MENSAJE_VENTAS_APAGADAS, 403, true, VENUE_SALES_DISABLED, detalles))
      }
      // hz:77a30fe8:D2: suspendida o cerrada, tampoco. Sólo aquí: lo que ya se cobró se registra siempre (`venueSalesGuard`, su comentario).
      if (sucursal?.status && NON_OPERATIONAL_VENUE_STATUSES.includes(sucursal.status)) {
        return rechazar(
          'REJECTED_VENUE_NOT_OPERATIONAL',
          new AppError(venueStatusMessage(sucursal.status), 412, true, 'VENUE_NOT_OPERATIONAL', detalles),
        )
      }
      const socketId = terminalEntry.socketId
      if (!socketId) {
        return rechazar(
          'REJECTED_TERMINAL_NO_SOCKET',
          new TerminalUnavailableError(
            `La terminal ${terminalId} está registrada pero no tiene conexión de socket. Reinicia la app de la terminal.`,
            422,
            'TERMINAL_NO_SOCKET',
            detalles,
          ),
        )
      }

      const terminalBlocker = await tx.terminalPaymentRequest.findFirst({
        where: { terminalId: lockKey, ...predicadoDeBloqueo(getVenuesEstrictos()) },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      })
      if (terminalBlocker) {
        // I1 (re-revisión de C1 de ANDROID, 22-oct): si lo que ocupa la terminal es un cobro de la MISMA orden (mismo venue),
        // se contesta como la ORDEN ocupada. Con `TERMINAL` el POS lo leía como «otra venta» y, sin red, invitaba a cobrar
        // en efectivo una cuenta cuya tarjeta quizá ya pasó (el mesero la mandó desde su teléfono y quedó en duda). Se
        // compara sobre la fila ya leída: no cambia el orden de los candados ni se toma el de la orden. Sin `orderId`, o con
        // un bloqueador de otra orden o sin orden, sigue siendo `TERMINAL`.
        if (request.orderId && terminalBlocker.venueId === venueId && terminalBlocker.orderId === request.orderId) {
          return rechazarPorOrdenOcupada(terminalBlocker)
        }
        const visible = terminalBlocker.venueId === venueId ? terminalBlocker : null
        return rechazar(
          'REJECTED_TERMINAL_BUSY',
          new TerminalBusyError(busyMessage(terminalId, visible), bloqueadorVisible(visible), idDelCliente ?? undefined, 'TERMINAL'),
        )
      }
      if (request.orderId) {
        // All requests for a sale serialize here, even on different terminals.
        // The order lock is also used by payment settlement.
        await tx.$queryRaw`SELECT "id" FROM "Order" WHERE "id" = ${request.orderId} AND "venueId" = ${venueId} FOR UPDATE`
        const mine = await tx.terminalPaymentRequest.findFirst({ where: { requestId, venueId } })
        if (mine) return { tipo: 'replica', fila: mine }
        const order = await tx.order.findFirst({
          where: { id: request.orderId, venueId },
          select: {
            paymentStatus: true,
            orderNumber: true,
            status: true,
            thirdPartyCashDue: true,
            mergedIntoOrderId: true,
            // D7: lo que falta, con la misma cuenta que el saldo que ven las apps (`computeOrderBalance`).
            subtotal: true,
            discountAmount: true,
            serviceChargeAmount: true,
            contratoDePrecio: true,
            taxAmount: true,
            // D53: el saldo GUARDADO, la misma columna que la caja leyó al armar la venta de vales.
            remainingBalance: true,
          },
        })
        if (!order) {
          return rechazar(
            'REJECTED_ORDER_NOT_FOUND',
            new BadRequestError('La cuenta no existe en esta sucursal. Actualiza la lista de órdenes.', 'ORDER_NOT_FOUND', detalles),
          )
        }
        // Codex 11-sep (409, P1): bajo el MISMO lock que `cancelOrder`, una orden cancelada no admite una autorización
        // NUEVA. (Registrar una aprobación bancaria que YA ocurrió es otro camino y no se toca: ese dinero se registra.)
        if (order.status === 'CANCELLED' || order.status === 'DELETED') {
          // Con código y `requestId`: el servidor PRUEBA que este cobro no se creó (va después de la réplica y bajo el lock),
          // así que el POS puede soltar su llave en vez de leer un 400 ambiguo.
          return rechazar(
            'REJECTED_ORDER_CANCELLED',
            new BadRequestError(
              textoDeCuentaAnulada(
                order.mergedIntoOrderId,
                `La cuenta ${order.orderNumber ?? request.orderId} está cancelada: no se puede cobrar. Actualiza la lista de órdenes.`,
              ),
              'ORDER_CANCELLED_NO_NEW_CHARGE',
              // hz:14c40593:D4: con la marca, el POS enseña este texto en vez del suyo («abre una nueva»).
              order.mergedIntoOrderId ? { ...detalles, juntada: true } : detalles,
            ),
          )
        }
        // Rappi 2b (T7): una autorización NUEVA de tarjeta no cobra un pedido de Rappi en efectivo (no sabe repartir venta, propina y
        // lo de Rappi). Bajo el MISMO lock y antes de tocar la terminal: no hay dinero movido.
        if (esRappiEnEfectivo(order)) {
          return rechazar(
            'REJECTED_ORDER_RAPPI_CASH',
            pedidoQueNoSeCobraEnLaTerminal(MENSAJE_RAPPI_SOLO_EFECTIVO, 'RAPPI_CASH_ORDER_CASH_ONLY', detalles),
          )
        }
        // Pedidos en línea fase 2: un pedido pagado con tarjeta en línea no se manda a cobrar a la terminal. Mismo lock, sin dinero movido.
        if (await isCardOnlineOrderInTx(tx, { venueId, orderId: request.orderId })) {
          return rechazar(
            'REJECTED_ORDER_PAID_BY_CARD',
            pedidoQueNoSeCobraEnLaTerminal(MENSAJE_PAGADO_CON_TARJETA, ONLINE_ORDER_PAID_BY_CARD, detalles),
          )
        }
        const exchange = await tx.exchange.findUnique({
          where: { newOrderId: request.orderId, venueId },
          select: { id: true, status: true, differenceAmount: true },
        })
        if (exchange) {
          const { exchangeChargeEvidence } = await import('./exchanges/exchangeCharge')
          const evidence = await exchangeChargeEvidence(tx, venueId, request.orderId)
          if (evidence.kind === 'CHARGED' || (evidence.kind === 'UNRESOLVED' && evidence.positiveRequestId)) {
            return rechazar(
              'REJECTED_EXCHANGE_DIFFERENCE_ALREADY_CHARGED',
              new ConflictError(
                'La diferencia de este cambio ya tiene un cargo. Consulta su resultado antes de volver a pasar la tarjeta.',
                'EXCHANGE_DIFFERENCE_ALREADY_CHARGED',
                { ...detalles, exchangeId: exchange.id },
              ),
            )
          }
        }
        if (order.paymentStatus === 'PAID') {
          return rechazar(
            'REJECTED_ORDER_PAID',
            new OrderAlreadyPaidError(
              `La cuenta ${order.orderNumber ?? request.orderId} ya está pagada por completo. Actualiza la lista de órdenes.`,
              detalles,
            ),
          )
        }
        if (exchange?.status === 'PENDING_PAYMENT') {
          const amountCents = exchange.differenceAmount.mul(100).toDecimalPlaces(0).toNumber()
          if (request.amountCents !== amountCents || (request.tipCents ?? 0) !== 0) {
            return rechazar(
              'REJECTED_EXCHANGE_CHARGE_MISMATCH',
              new BadRequestError(
                `Este cobro es la diferencia de un cambio: se cobran exactamente $${exchange.differenceAmount.toFixed(2)}, sin propina.`,
                'EXCHANGE_CHARGE_MISMATCH',
                { ...detalles, exchangeId: exchange.id, amountCents, tipCents: 0 },
              ),
            )
          }
        }
        const blocker = await tx.terminalPaymentRequest.findFirst({
          where: {
            venueId,
            orderId: request.orderId,
            // 🔴 La ORDEN se juzga SIEMPRE con la lista blanca estricta, apagado el interruptor o no (decisión del
            // founder, 11-sep, tras la auditoría de Codex). El interruptor existe para destrabar APARATOS, no para
            // permitir un segundo cobro de la MISMA venta: el riesgo de que el primero sí haya cobrado no caduca.
            ...UNRESOLVED_FINANCIAL_OUTCOME,
          },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        })
        if (blocker) return rechazarPorOrdenOcupada(blocker)
        if (exchange?.status !== 'PENDING_PAYMENT') {
          // 🔴 hz:ce654971:D7 · una cuenta con un ABONO (efectivo, saldo, otra tarjeta) no se cobra por su total viejo: la caja que
          // no vio el abono mandaba $134 de una cuenta que ya sólo debía $84 y el cliente pagaba de más. Bajo el MISMO candado de
          // fila que el registro del pago, antes de tocar la terminal: no se mueve dinero. La propina va aparte y no cuenta. Una
          // cuenta sin abono no cambia (el Cambio ya exige su diferencia exacta, arriba). Una suma y no la lista de cobros: los
          // REFUND fuera, como `ligaDeClienteEnVenta`; la propina se cancela a los dos lados del saldo.
          // D19: menos lo reabierto por un abono devuelto (`cobradoQueCubreEnTx`): esa parte vuelve a cobrarse.
          const cobrado = await cobradoQueCubreEnTx(tx, { venueId, orderId: request.orderId })
          const saldo = computeOrderBalance(order, [{ amount: cobrado.amount, tipAmount: cobrado.tipAmount }])
          const faltaCents = saldo.remainingBalance.mul(100).toDecimalPlaces(0, Prisma.Decimal.ROUND_HALF_UP).toNumber()
          // 🔴 hz:e9ce0be7:D53 · la caja armó este cobro (su importe) cuando la cuenta debía `expectedBalanceBeforeCents`. Si un abono
          // del panel entró en medio, el importe ya no es el saldo: $0.50 de más cabe en el margen de D7, y en partes iguales quedaban
          // pesos sin pedir. Se compara la MISMA columna que la caja leyó (servidor contra servidor, sin la aritmética del carrito),
          // bajo el candado que también toma el pago manual. Sin el dato (apps publicadas) no cambia nada.
          const esperado = request.expectedBalanceBeforeCents
          if (esperado !== undefined) {
            const guardadoCents = new Prisma.Decimal(order.remainingBalance ?? 0)
              .mul(100)
              .toDecimalPlaces(0, Prisma.Decimal.ROUND_HALF_UP)
              .toNumber()
            if (guardadoCents !== esperado) {
              return rechazar(
                'REJECTED_ORDER_BALANCE_CHANGED',
                new AppError(
                  `La cuenta ${order.orderNumber ?? request.orderId} cambió mientras se cobraba: ahora falta $${(faltaCents / 100).toFixed(2)}. ` +
                    'No se cobró la tarjeta. Sal del cobro y cobra el saldo pendiente.',
                  HTTP_COBRO_MAYOR_QUE_EL_SALDO,
                  true,
                  LA_CUENTA_CAMBIO,
                  { ...detalles, remainingCents: faltaCents, expectedBalanceBeforeCents: esperado },
                ),
              )
            }
          }
          // 🔴 hz:bdd815fd:D5 · «Pedidos → Cobrar» de una cuenta abierta: la pantalla leyó que faltaban `expectedRemainingCents`. Si
          // desde entonces lo que falta BAJÓ (un abono del panel, otra caja) y el importe ya pasa de lo que falta, el importe salió de
          // una lectura vieja: es cobrar de más, y hasta $1 cabía en el margen de D7, que existe para redondeos de una cuenta que NO
          // cambió. Si lo que falta subió (otra caja agregó productos) o el importe sigue cabiendo (una parte), no hay cobro de más:
          // pasa como hoy y la pantalla ofrece el resto al releer (Codex D5 r2). Misma cuenta que la pantalla (`saldoPorCobrar` =
          // `faltaCents` aquí: Rappi en efectivo ya se rechazó arriba), nunca la columna guardada. Sin el dato no cambia nada.
          const loQueVioLaPantalla = request.expectedRemainingCents
          if (loQueVioLaPantalla !== undefined && faltaCents < loQueVioLaPantalla && request.amountCents > faltaCents) {
            return rechazar(
              'REJECTED_ORDER_BALANCE_CHANGED',
              new AppError(
                `La cuenta ${order.orderNumber ?? request.orderId} cambió mientras se cobraba: ahora falta $${(faltaCents / 100).toFixed(2)}. ` +
                  'No se cobró la tarjeta. Sal del cobro y cobra el saldo pendiente.',
                HTTP_COBRO_MAYOR_QUE_EL_SALDO,
                true,
                LA_CUENTA_CAMBIO,
                { ...detalles, remainingCents: faltaCents, expectedRemainingCents: loQueVioLaPantalla },
              ),
            )
          }
          if (saldo.paidAmount.greaterThan(0) && request.amountCents > faltaCents + MARGEN_DE_REDONDEO_SOBRE_EL_SALDO_CENTS) {
            const falta = (faltaCents / 100).toFixed(2)
            return rechazar(
              'REJECTED_ORDER_AMOUNT_OVER_BALANCE',
              new AppError(
                `La cuenta ${order.orderNumber ?? request.orderId} ya tiene un abono: falta $${falta}. Actualiza la cuenta y vuelve a intentar.`,
                HTTP_COBRO_MAYOR_QUE_EL_SALDO,
                true,
                COBRO_MAYOR_QUE_EL_SALDO,
                { ...detalles, remainingCents: faltaCents },
              ),
            )
          }
          // 🔴 D39 (Codex r2 #1, r3 #4 y r4 #3): un canje de puntos (Mesas, Pedidos) baja la cuenta SIN abono; una caja con la vista vieja
          // —un POS anterior a 2.25.53 no manda `expectedRemainingCents`— mandaba el total de antes y la terminal cobraba de más. Con un canje
          // en la cuenta, el importe no pasa de lo que falta, SIN el margen de D7 (100 puntos a $0.01 bajan justo $1, lo mismo que el margen).
          // Los POS de hoy cobran lo que dice el SERVIDOR al centavo. Sin canje, nada cambia. Bajo el MISMO candado.
          if (
            request.amountCents > faltaCents &&
            (await tx.orderDiscount.count({ where: { orderId: request.orderId, loyaltyTransactionId: { not: null } } })) > 0
          ) {
            const falta = (faltaCents / 100).toFixed(2)
            return rechazar(
              'REJECTED_ORDER_AMOUNT_OVER_BALANCE',
              new AppError(
                `La cuenta ${order.orderNumber ?? request.orderId} tiene puntos canjeados: falta $${falta}. Actualiza la cuenta y vuelve a intentar.`,
                HTTP_COBRO_MAYOR_QUE_EL_SALDO,
                true,
                COBRO_MAYOR_QUE_EL_SALDO,
                { ...detalles, remainingCents: faltaCents },
              ),
            )
          }
        }
      } else {
        // 🔴 EL RODEO DEL PAGO RÁPIDO (P1-2 de la auditoría de Codex, 11-sep). El candado de arriba sólo corre
        // `if (request.orderId)`: un cobro SIN orden no pasa por él. Así que la venta cuya cuenta quedó protegida
        // se puede volver a cobrar tecleando el monto a mano en la misma terminal.
        //
        // ⚠️ ALCANCE REAL, medido en producción el 11-sep (auditoría de Fable, P2-1): este camino —un cobro
        // REMOTO sin `orderId`— tiene **1 sola fila en toda la historia** contra 1477 con orden en 30 días. La
        // tablet siempre manda la cuenta. O sea que esto NO cierra el recobro realista, que es el **Pago rápido
        // LOCAL de la propia terminal**: ése no pasa por esta admisión ni por ningún candado del servidor, y
        // sigue siendo la decisión de producto pendiente («registro como Tarjeta (otra terminal)», relevo §8).
        // Este rastro cubre el camino remoto, que es el único que el servidor puede ver.
        //
        // NO se rechaza, y la razón importa: el servidor no puede distinguir «es la misma venta otra vez» de «es
        // una venta nueva legítima» — el cobro rápido no trae identidad. Rechazarlo volvería a trabar el aparato,
        // que es exactamente lo que el interruptor viene a evitar, y dejaría al cajero sin poder cobrarle al
        // siguiente cliente. Lo que sí se puede es dejar CONSTANCIA: quien concilie verá que sobre esa terminal
        // entró un cobro sin identidad mientras otro seguía sin desenlace, y podrá cruzar importes.
        //
        // Exige una acción deliberada del cajero (el sistema ya le dijo que la cuenta estaba bloqueada), así que
        // el rastro es la respuesta proporcionada; cerrarlo de verdad pide identidad en el cobro rápido.
        const sinIdentidad = await tx.terminalPaymentRequest.findFirst({
          where: { terminalId: lockKey, venueId, orderId: { not: null }, ...UNRESOLVED_FINANCIAL_OUTCOME },
          select: { requestId: true, orderId: true, amountCents: true, createdAt: true },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        })
        if (sinIdentidad) {
          // 🚨 token estable para la regla de Better Stack — NO renombrar.
          logger.error(
            '🚨 [Terminal-payment] Cobro SIN orden admitido en una terminal con una venta sin desenlace — posible recobro de la misma venta',
            {
              requestId,
              venueId,
              terminalId: lockKey,
              amountCents: request.amountCents,
              bloqueadorSinDesenlace: sinIdentidad.requestId,
              ordenDelBloqueador: sinIdentidad.orderId,
              montoDelBloqueador: sinIdentidad.amountCents,
              desde: sinIdentidad.createdAt.toISOString(),
            },
          )
        }
      }
      await tx.terminalPaymentRequest.create({
        data: {
          requestId,
          venueId,
          terminalId: lockKey,
          status: TerminalPaymentRequestStatus.PENDING,
          amountCents: request.amountCents,
          tipCents: request.tipCents ?? 0,
          orderId: request.orderId ?? null,
          requestedById: request.requestedBy ?? null,
          senderDevice: request.senderDeviceName ?? null,
          // El cliente de la venta viaja AQUÍ (no por el socket): es de donde
          // `recordFastPayment` lo recoge cuando la TPV registra el cobro.
          customerId: request.customerId ?? null,
          referralCode: request.referralCode ?? null,
          processedByStaffId: request.processedByStaffId ?? null,
          rating: request.rating ?? null,
          skipReview: request.skipReview ?? true,
          posHandlesReview: request.posHandlesReview ?? null,
          expiresAt: new Date(Date.now() + PAYMENT_TIMEOUT_MS),
          // `[]` = creada y todavía no entregada a ningún socket (distinto de `null` = procedencia desconocida).
          deliveryProvenance: { deliveries: [] },
        },
      })
      return { tipo: 'creada', terminalEntry, socketId }
    }

    const admitir = async (): Promise<Admision> => {
      for (let intento = 1; ; intento++) {
        try {
          return await prisma.$transaction(reserve, { timeout: ADMISSION_TX_TIMEOUT_MS, maxWait: ADMISSION_TX_MAX_WAIT_MS })
        } catch (err) {
          if (esContencionDeTransaccion(err)) {
            // No se sabe si la transacción alcanzó a confirmar: «reintenta con la MISMA solicitud», nunca «no se creó».
            logger.warn(
              `⏳ [TerminalPayment] Admission could not decide (transaction contention/timeout) — retry with the same requestId`,
              {
                requestId,
                terminalId: lockKey,
                venueId,
                error: err instanceof Error ? err.message : String(err),
              },
            )
            throw new TerminalPaymentAdmissionRetryError(detallesDelCliente(idDelCliente))
          }
          if (!isPrismaUniqueViolation(err)) throw err
          // Disambiguate WITHOUT parsing meta.target: look up MY requestId.
          // - my row exists  → another copy of this requestId won (its charge or its tombstone) → replay it
          // - my row absent  → the terminal slot is held by ANOTHER request the admission did not see
          const mine = await prisma.terminalPaymentRequest.findFirst({ where: { requestId, venueId } })
          if (mine) return { tipo: 'replica', fila: mine }
          if (!idDelCliente) return { tipo: 'rechazada', error: await this.busyTrasChoqueDeRanura(terminalId, lockKey, venueId, requestId) }
          // Con llave del cliente, un «no se creó» exige lápida: se re-decide UNA vez bajo el candado (verá a quien ocupa
          // la ranura ⇒ lápida + ocupada). Si aun así no se puede, se dice «todavía no se sabe», nunca «no se creó».
          if (intento >= 2) {
            logger.error(
              `❌ [TerminalPayment] Admission kept colliding without a visible holder — answering «retry», never «not created»`,
              {
                requestId,
                terminalId: lockKey,
                venueId,
              },
            )
            throw new TerminalPaymentAdmissionRetryError(detallesDelCliente(idDelCliente))
          }
        }
      }
    }

    const admision = await admitir()
    if (admision.tipo === 'replica') {
      // 🔴 A5 · E3: la LÁPIDA de la declaración («el POST nunca llegó; el cajero revisó y no se cobró») se reproduce ANTES de
      // validar el contrato: su monto es 0 y no trae terminal A PROPÓSITO, así que el POST tardío con su contrato original
      // nunca coincide. Recibe el desenlace de la fila («no se cobró», o el cobro si el dinero apareció después), sin crear
      // otra fila ni emitir nada.
      if (esLapidaDeDeclaracion(admision.fila)) {
        logger.info(`🪦 [TerminalPayment] Replaying the operator tombstone stored for requestId`, {
          requestId,
          status: admision.fila.status,
        })
        return resultFromRow(admision.fila)
      }
      validateReplayContract(admision.fila, request)
      if (esLapida(admision.fila)) {
        // La MISMA solicitud repite el MISMO rechazo (clase, código, mensaje y `details`), aunque el mundo haya cambiado.
        logger.info(`🪦 [TerminalPayment] Replaying the admission rejection stored for requestId`, {
          requestId,
          failureCode: admision.fila.failureCode,
        })
        throw errorDeLapida(admision.fila, requestId)
      }
      // Terminal (or UNKNOWN) state → idempotent replay of the stored outcome
      logger.info(`♻️ [TerminalPayment] Idempotent replay for requestId`, { requestId, status: admision.fila.status })
      return resultFromRow(admision.fila)
    }
    if (admision.tipo === 'rechazada') throw admision.error
    const { terminalEntry, socketId } = admision

    logger.info(`💳 [TerminalPayment] Sending payment request to terminal`, {
      requestId,
      terminalId,
      venueId,
      amountCents: request.amountCents,
      tipCents: request.tipCents,
      orderId: request.orderId,
      persisted,
    })

    const io = socketManager.getServer()
    if (!io) {
      // Never leak the slot if we bail before storing the pending payment.
      if (persisted)
        await this.closeRow(requestId, venueId, {
          requestId,
          status: 'failed',
          outcomeEvidence: 'PRE_AUTHORIZATION',
          errorMessage: 'Servidor no inicializado',
        })
      throw new Error('Servidor de Socket.IO no inicializado')
    }

    return new Promise<TerminalPaymentResult>((resolve, reject) => {
      // The in-memory timeout only resolves the long-poll (POS gets 'timeout').
      // It does NOT close the DB row — the charge may still have happened, so
      // the watchdog owns the row's fate (reconcile vs Payment, else UNKNOWN).
      const timeout = setTimeout(() => {
        if (!this.pendingPayments.has(requestId)) return
        this.pendingPayments.delete(requestId)
        // S5: antes de contestar «timeout», la FILA manda. El webhook pudo cerrarla desde otra instancia, o el aviso
        // en memoria perderse: contestar timeout con el Payment ya escrito manda al POS a consultar (o a un 504) por
        // un cobro que ya consta. Si la lectura falla, se contesta como siempre: incierto, nunca «no se cobró».
        void this.desenlaceDurableAlVencer(requestId, venueId).then(durable => {
          if (durable) {
            logger.info(`🔁 [TerminalPayment] Long-poll resolved from durable state at timeout`, {
              requestId,
              terminalId,
              paymentId: durable.paymentId,
            })
            resolve(durable)
            return
          }
          logger.warn(`⏰ [TerminalPayment] Long-poll timed out (row left for watchdog)`, { requestId, terminalId })
          resolve({
            requestId,
            status: 'timeout',
            errorMessage: 'La terminal no respondió en 5 minutos',
          })
        })
      }, longPollMs())

      this.pendingPayments.set(requestId, {
        resolve,
        reject,
        timeout,
        requestId,
        terminalId,
        venueId,
        createdAt: new Date(),
      })

      // 🔴 `customerId` NO va aquí, a propósito: la TPV no lo consume y sería PII enviada
      // al aparato sin ningún uso. El cliente vive en la fila de arbitraje, que el server
      // relee al registrar el cobro. Guardarraíl en
      // `tests/unit/services/terminal-payment.service.test.ts`.
      const paymentPayload = {
        requestId,
        terminalId,
        amountCents: request.amountCents,
        tipCents: request.tipCents ?? 0,
        rating: request.rating,
        skipReview: request.skipReview ?? true,
        orderId: request.orderId,
        senderDeviceName: request.senderDeviceName,
        processedByStaffId: request.processedByStaffId,
        venueId,
        timestamp: new Date().toISOString(),
        attemptLinkVersion: TERMINAL_ATTEMPT_LINK_VERSION,
      }

      const directSocket = io.sockets.sockets.get(socketId)
      if (!directSocket) {
        // Cobro simple · S1: «sin respuesta» (`failUndelivered` → `ACK_TIMEOUT`); el POS sigue esperando el cierre de los 10 s.
        if (persisted) {
          void this.failUndelivered(requestId, venueId, 'SOCKET_NOT_FOUND', terminalId).catch(err => {
            logger.error('❌ [TerminalPayment] Could not persist lost-socket delivery outcome', { requestId, error: String(err) })
          })
          return
        }
        clearTimeout(timeout)
        this.pendingPayments.delete(requestId)
        // 🔴 La entrega es INCIERTA, no un rechazo. El socket capturado pudo perderse DESPUÉS
        // de que la terminal recibiera y ejecutara el cobro (reconexión, reemplazo, o un replay
        // que ya entregó por otra vía). Un `BadRequestError` sale como HTTP 400, y para un POS
        // publicado eso significa «rechazado»: le da permiso para volver a pasar la tarjeta —
        // el doble cobro exacto que este carril existe para evitar.
        // Se responde con el MISMO desenlace canónico que el ACK perdido (HTTP 504 en los
        // clientes ya publicados) y la fila queda RETENIDA en UNKNOWN por `failUndelivered`;
        // se resuelve DESPUÉS de esa escritura, para no contestar «incierto» sobre una fila
        // que todavía dice PENDING.
        const inciertoPorSocketPerdido: TerminalPaymentResult = {
          requestId,
          status: 'timeout',
          errorMessage: 'No pudimos confirmar el cobro. Consulta su estado antes de volver a pasar la tarjeta.',
        }
        const retenerIncierto = persisted ? this.failUndelivered(requestId, venueId, 'SOCKET_NOT_FOUND') : Promise.resolve()
        void retenerIncierto
          .catch(err => {
            // PENDING sigue siendo una obligación durable protegida si esta escritura falla.
            logger.error('❌ [TerminalPayment] Could not persist lost-socket delivery outcome', { requestId, error: String(err) })
          })
          .then(() => resolve(inciertoPorSocketPerdido))
        return
      }

      const legacy = (terminalEntry.terminalPaymentAckVersion ?? 0) < 1
      const entregar = async () => {
        // 🔴 Procedencia durable ANTES de emitir (Codex 11-sep): protocolo, capacidades e identidad del socket, por
        // solicitud. Si no se puede escribir, NO se emite: una entrega sin rastro volvería a ser «nunca recibida»
        // para la sonda y liberaría a ciegas.
        const grabada = await this.entregarBajoCandado(requestId, venueId, terminalEntry, socketId, false, () => {
          if (legacy) {
            // Compatibilidad backend-first: APKs publicadas aún no conocen el ACK ni tienen inbox durable. Se entrega
            // una sola vez; la procedencia LEGACY (y `lastDeliveredAt` sin ACK) ya quedó escrita arriba.
            directSocket.emit('terminal:payment_request', paymentPayload)
            logger.info(`📡 [TerminalPayment] Emitted once to legacy socket ${socketId}`, { requestId, terminalId })
            return
          }
          emitirConAcuse()
        })
        if (!grabada) {
          if (!this.pendingPayments.has(requestId)) return
          // Cobro simple · S1: «sin respuesta»; el POS sigue esperando el cierre de los 10 s.
          await this.failUndelivered(requestId, venueId, 'DELIVERY_NOT_RECORDED', terminalId).catch(err => {
            logger.error('❌ [TerminalPayment] Could not retain the unrecorded delivery as uncertain', { requestId, error: String(err) })
          })
          return
        }
      }
      const emitirConAcuse = () => {
        directSocket
          .timeout(PAYMENT_DELIVERY_ACK_TIMEOUT_MS)
          .emit(
            'terminal:payment_request',
            paymentPayload,
            (error: Error | null, response?: { accepted?: boolean; requestId?: string }) => {
              const stillPending = this.pendingPayments.has(requestId)
              if (error || response?.accepted !== true || response.requestId !== requestId) {
                if (!stillPending) return
                // 🔴 Cobro simple · S1: sin acuse en 5 s (o acuse que no acepta) ⇒ «sin respuesta» (`ACK_TIMEOUT`): se le manda el
                // cancel a la terminal y a los 10 s queda «no cobrado · el cobro no llegó a la terminal». El POS SIGUE esperando en
                // el long-poll (lo despierta el cierre con un 422 `failed`), en vez del 504 de antes que lo dejaba «sin confirmar».
                // hz:a001a134:D14: sólo si nadie acusó y éste sigue siendo el ÚLTIMO envío registrado. Socket.IO vence este acuse aunque la
                // conexión ya haya muerto; si después se le reentregó por otra, decide el acuse de esa reentrega.
                void this.entrarSinRespuestaYProgramar(requestId, venueId, 'ACK_TIMEOUT', {
                  terminalId,
                  failureCode: error ? 'ACK_TIMEOUT' : 'ACK_REJECTED',
                  soloDesde: 'PENDING',
                  ultimoEnvioPor: socketId,
                  sobre: { errorMessage: 'El cobro no llegó a la terminal. Confirmando…', origin: 'SERVER' },
                })
                  // No entró: otro camino ya la movió (un resultado llegó antes que el error del acuse). Si ya es final, se contesta.
                  .then(entro => (entro ? false : this.resolverEsperaDelPos(requestId, venueId)))
                  .catch(err => {
                    // PENDING sigue siendo una obligación durable: el vigía la verá al vencer.
                    logger.error('❌ [TerminalPayment] Could not persist the no-ACK outcome', { requestId, error: String(err) })
                  })
                return
              }

              if (persisted) void this.markDelivered(requestId, venueId)
              logger.info(`📡 [TerminalPayment] Durable ACK received from socket ${socketId}`, { requestId, terminalId })
            },
          )
      }
      void entregar().catch(err => {
        logger.error('❌ [TerminalPayment] Delivery aborted before emit', { requestId, error: String(err) })
        if (!this.pendingPayments.has(requestId)) return
        // Cobro simple · S1: igual que el acuse perdido; el POS sigue esperando el cierre de los 10 s.
        void this.failUndelivered(requestId, venueId, 'DELIVERY_ABORTED', terminalId).catch(e =>
          logger.error('❌ [TerminalPayment] Could not persist the aborted delivery', { requestId, error: String(e) }),
        )
      })
    })
  }

  /**
   * Choque del índice de la ranura SIN `requestId` del cliente (legado): la ranura la tiene OTRA solicitud que la
   * admisión no vio bajo el candado. Sin llave del cliente no hay lápida posible (nadie podría reproducirla), así que
   * se contesta como siempre. Acotado al venue: la ranura es GLOBAL por terminal, y el cobro de otro venue (terminal
   * migrada) no se le describe al cajero de éste (`busyMessage` queda genérico).
   */
  private async busyTrasChoqueDeRanura(
    terminalId: string,
    lockKey: string,
    venueId: string,
    requestId: string,
  ): Promise<TerminalBusyError> {
    const blocker = await prisma.terminalPaymentRequest.findFirst({
      where: { terminalId: lockKey, venueId, ...predicadoDeBloqueo(getVenuesEstrictos()) },
      orderBy: { createdAt: 'desc' },
    })
    if (!blocker) {
      logger.warn(`🔒 [TerminalPayment] Slot held by a request of ANOTHER venue (migrated terminal?)`, { lockKey, venueId })
    }
    logger.warn(`🔒 [TerminalPayment] Terminal busy, rejecting`, {
      lockKey,
      blockerRequestId: blocker?.requestId,
      incomingRequestId: requestId,
    })
    return new TerminalBusyError(busyMessage(terminalId, blocker), bloqueadorVisible(blocker), undefined, 'TERMINAL')
  }

  /**
   * ¿Hay que escribir el asiento de esta anomalía de esta fila? `true` sólo la PRIMERA vez: ni en este proceso ni en la
   * bitácora. La marca se pone ANTES de consultar (dos llamadas concurrentes no escriben dos asientos) y se retira si la
   * consulta falla (si no, la fila perdería su única auditoría en este proceso). El filtro por `entity` usa el índice
   * `[entity, entityId]` de ActivityLog. Una sola regla para las cuatro anomalías (replay, dos de sonda, contradicción).
   */
  private async debeAuditar(action: string, rowId: string): Promise<boolean> {
    const clave = `${action}:${rowId}`
    if (this.anomaliasAuditadas.has(clave)) return false
    if (this.anomaliasAuditadas.size >= 10_000) this.anomaliasAuditadas.clear()
    this.anomaliasAuditadas.add(clave)
    try {
      return !(await prisma.activityLog.findFirst({
        where: { action, entity: 'TerminalPaymentRequest', entityId: rowId },
        select: { id: true },
      }))
    } catch (err) {
      this.anomaliasAuditadas.delete(clave)
      throw err
    }
  }

  /** Deja una fila sin re-sondear durante `PROBE_UNACCREDITED_BACKOFF_MS`: la misma respuesta no produce evidencia nueva. */
  private marcarEsperaDeSonda(requestId: string): void {
    if (this.unaccreditedProbeAnswers.size >= 10_000 && !this.unaccreditedProbeAnswers.has(requestId)) this.unaccreditedProbeAnswers.clear()
    this.unaccreditedProbeAnswers.set(requestId, Date.now())
  }

  private async auditReplaySkip(rowId: string, requestId: string, venueId: string, terminalId: string, reason: string): Promise<void> {
    if (!(await this.debeAuditar('TERMINAL_PAYMENT_REPLAY_SKIPPED', rowId))) return
    logger.warn('🔎 [TerminalPayment] Replay skipped: provenance does not allow re-delivery (operator)', { requestId, terminalId, reason })
    void logAction({
      venueId,
      action: 'TERMINAL_PAYMENT_REPLAY_SKIPPED',
      entity: 'TerminalPaymentRequest',
      entityId: rowId,
      data: { requestId, terminalId, reason },
    })
  }

  /**
   * Escribe la procedencia de UNA entrega de forma atómica (append en jsonb) y devuelve si la fila estaba en un
   * estado entregable. En el camino LEGACY deja además `lastDeliveredAt` sin `acknowledgedAt` (firma de «entregada
   * sin acuse»). Nunca lanza: un error se registra y se trata como «no grabada».
   */
  private async recordDelivery(
    requestId: string,
    venueId: string,
    entry: {
      terminalPaymentAckVersion?: number
      terminalPaymentCancelDispositionVersion?: number
      terminalPaymentProbeVersion?: number
      terminalPaymentExecutionVersion?: number
    },
    socketId: string,
    replay: boolean,
  ): Promise<boolean> {
    const ackVersion = entry.terminalPaymentAckVersion ?? 0
    const record: TerminalDeliveryRecord = {
      protocol: ackVersion < 1 ? 'LEGACY' : 'DURABLE',
      ackVersion,
      cancelDispositionVersion: entry.terminalPaymentCancelDispositionVersion ?? 0,
      probeVersion: entry.terminalPaymentProbeVersion ?? 0,
      executionVersion: entry.terminalPaymentExecutionVersion ?? 0,
      socketId,
      at: new Date().toISOString(),
      replay,
      proceso: INSTANCIA.id,
    }
    try {
      const count = await prisma.$executeRaw`
        UPDATE "TerminalPaymentRequest"
           SET "deliveryProvenance" = jsonb_build_object('deliveries', COALESCE("deliveryProvenance"->'deliveries', '[]'::jsonb) || ${JSON.stringify([record])}::jsonb),
               "deliveryAttempts" = "deliveryAttempts" + 1,
               "lastDeliveredAt" = CASE WHEN ${record.protocol === 'LEGACY'} THEN (now() AT TIME ZONE 'UTC') ELSE "lastDeliveredAt" END,
               "updatedAt" = (now() AT TIME ZONE 'UTC')
         WHERE "requestId" = ${requestId} AND "venueId" = ${venueId}
           AND status IN ('PENDING', 'SENT', 'CANCEL_REQUESTED')`
      if (count === 0) logger.warn('🛑 [TerminalPayment] Delivery not recorded: row is not in a deliverable state', { requestId, venueId })
      return count > 0
    } catch (err) {
      logger.error('❌ [TerminalPayment] Could not record delivery provenance', { requestId, error: String(err) })
      return false
    }
  }

  /**
   * Deja constancia DURABLE de la entrega y emite bajo exclusión por `requestId`.
   *
   * 🔴 Son DOS pasos a propósito, y el orden es la garantía. La versión del 20-sep metía los dos
   * dentro de una transacción, y Codex demostró el hueco al día siguiente: **si el commit falla o la
   * transacción vence DESPUÉS del `emit`, Postgres revierte la procedencia pero el paquete ya salió.**
   * Queda un cobro entregado sin rastro, y un `NOT_FOUND` de la sonda lo libera como
   * `TPV_NEVER_RECEIVED` — que es liberar a ciegas una terminal que sí recibió. Mi comentario de
   * entonces («el rollback deja la procedencia sin escribir, que es la verdad») era FALSO.
   *
   * 1. **La marca va primero y en su propia transacción** (autocommit), antes de cualquier efecto
   *    externo. Es conservadora: dice «pudo haberse entregado», y sobrevive a que todo lo demás falle.
   *    Su `WHERE status IN (PENDING, SENT, CANCEL_REQUESTED)` ya rechaza una fila que la declaración
   *    haya cerrado antes.
   * 2. **La emisión va bajo el MISMO `candadoDeSolicitud` que toma la declaración**, releyendo el
   *    estado vigente dentro de esa exclusión: si el cajero declaró entre la marca y el emit, no sale
   *    nada. Eso es lo que cierra el P1 original — la terminal pidiendo la tarjeta sobre una venta ya
   *    liberada.
   *
   * `emitir` es SÍNCRONO (socket.io no espera al ACK para retornar), así que la transacción dura lo
   * que una lectura.
   *
   * ⚠️ Al verificar esto con un sabotaje: mover la llamada a `recordDelivery` dentro del bloque de la
   * transacción **no reproduce** la regresión, porque escribe con el cliente global (autocommit) y el
   * rollback no la alcanza. El sabotaje fiel exige además pasarle el `tx`, que es lo que hacía la
   * versión del 20-sep. Comprobado: así cae la prueba, y sólo ella.
   */
  private async entregarBajoCandado(
    requestId: string,
    venueId: string,
    entry: { terminalPaymentAckVersion?: number; terminalPaymentCancelDispositionVersion?: number; terminalPaymentProbeVersion?: number },
    socketId: string,
    replay: boolean,
    emitir: () => void,
  ): Promise<boolean> {
    return prisma.$transaction(async tx => {
      await candadoDeSolicitud(tx, requestId)
      // 🔑 `recordDelivery` escribe con el cliente GLOBAL, en su propia conexión y con autocommit. Por
      // eso su marca no participa de esta transacción y SOBREVIVE a que el commit falle: es la
      // constancia conservadora que exige el hallazgo. Y su `WHERE status IN (…)` es la comprobación
      // del estado vigente, evaluada ya bajo el candado. No hace falta una lectura aparte.
      const grabada = await this.recordDelivery(requestId, venueId, entry, socketId, replay)
      if (!grabada) return false
      emitir()
      return true
    }, OPCIONES_DE_TRANSACCION_DEL_INTENTO)
  }

  /**
   * ACK de una REENTREGA (replay). Sólo confirma una fila PENDING —igual que `markDelivered` en el camino fresco—.
   * Re-auditoría 11-sep (P2-1): renovar la vigencia de una fila ya SENT en cada reconexión la dejaba «en curso» para
   * siempre, sin que el vigía la pasara nunca a UNKNOWN ni avisara. (P2-3): el filtro de estado es también lo único que
   * impide que un ACK tardío reviva una fila cerrada o en cancelación. Devuelve cuántas filas cambió.
   */
  private async registrarAckDeReplay(requestId: string, venueId: string): Promise<number> {
    const acknowledgedAt = new Date()
    const r = await prisma.terminalPaymentRequest.updateMany({
      where: { requestId, venueId, status: TerminalPaymentRequestStatus.PENDING },
      data: {
        status: TerminalPaymentRequestStatus.SENT,
        acknowledgedAt,
        lastDeliveredAt: acknowledgedAt,
        // Contado ya por `recordDelivery(…, replay: true)`: el ACK no es otra entrega.
        expiresAt: new Date(acknowledgedAt.getTime() + PAYMENT_TIMEOUT_MS),
      },
    })
    return r.count
  }

  private async markDelivered(requestId: string, venueId: string): Promise<void> {
    const acknowledgedAt = new Date()
    await prisma.terminalPaymentRequest.updateMany({
      where: { requestId, venueId, status: TerminalPaymentRequestStatus.PENDING },
      data: {
        status: TerminalPaymentRequestStatus.SENT,
        acknowledgedAt,
        lastDeliveredAt: acknowledgedAt,
        // `deliveryAttempts` lo suma `recordDelivery` al ENTREGAR; el ACK no es otra entrega.
        expiresAt: new Date(acknowledgedAt.getTime() + PAYMENT_TIMEOUT_MS),
      },
    })
  }

  /**
   * Cobro simple · S1: la entrega no se pudo hacer o no consta (socket perdido, procedencia sin grabar, emisión abortada) ⇒
   * «sin respuesta» con causa `ACK_TIMEOUT` («el cobro no llegó a la terminal»). Antes quedaba UNKNOWN reteniendo la terminal hasta
   * que una persona declarara (un caso duró 5.6 días). El sobre se FUNDE: una afirmación de cobro ya guardada se conserva.
   *
   * hz:a001a134:D14: sólo si NADIE lo ha entregado. Con una entrega registrada (la terminal volvió por otra conexión, o la
   * transacción falló después de emitir) el cobro pudo llegar: decide el acuse de esa entrega.
   */
  private async failUndelivered(requestId: string, venueId: string, failureCode: string, terminalId?: string): Promise<void> {
    const entro = await this.entrarSinRespuestaYProgramar(requestId, venueId, 'ACK_TIMEOUT', {
      terminalId,
      failureCode,
      entregasLeidas: 0,
      sobre: { errorMessage: 'El cobro no llegó a la terminal. Confirmando…', origin: 'SERVER' },
    })
    // Codex S1 r2 (R2-4): no entró porque otro camino ya la movió; si ya es final, el POS que espera recibe ese final ahora.
    if (!entro) await this.resolverEsperaDelPos(requestId, venueId)
  }

  /**
   * Reentrega al reconectar. Está capability-gated: una APK sin inbox durable no
   * recibe replays porque no podría distinguirlos de un cobro nuevo.
   */
  async replayPendingForTerminal(terminalId: string, venueId: string | undefined, socketId: string): Promise<void> {
    if (!venueId) return
    const entry = terminalRegistry.getTerminal(terminalId)
    if (!entry || entry.socketId !== socketId || entry.venueId !== venueId || (entry.terminalPaymentAckVersion ?? 0) < 1) return

    const io = socketManager.getServer()
    const directSocket = io?.sockets.sockets.get(socketId)
    if (!directSocket) return

    const normalizedTerminalId = normalizeTerminalId(terminalId)
    const rows = await prisma.terminalPaymentRequest.findMany({
      where: {
        terminalId: normalizedTerminalId,
        venueId,
        status: { in: IN_FLIGHT },
        OR: [{ expiresAt: { gt: new Date() } }, { status: TerminalPaymentRequestStatus.CANCEL_REQUESTED }],
      },
      orderBy: { createdAt: 'asc' },
      take: 1,
    })

    for (const row of rows) {
      // Codex 11-sep (3): una fila entregada a un socket SIN bandeja no se reenvía nunca (ni a la misma terminal ya
      // actualizada: su bandeja no la conoce y la ejecutaría otra vez); una de procedencia desconocida tampoco.
      const procedencia = leerProcedencia(row.deliveryProvenance)
      const motivo = procedencia === null ? 'UNKNOWN_PROVENANCE' : procedencia.some(d => d.protocol === 'LEGACY') ? 'LEGACY_DELIVERY' : null
      if (motivo) {
        await this.auditReplaySkip(row.id, row.requestId, venueId, terminalId, motivo)
        continue
      }
      if (row.status === TerminalPaymentRequestStatus.CANCEL_REQUESTED) {
        directSocket.emit('terminal:payment_cancel', {
          requestId: row.requestId,
          terminalId,
          reason: 'Cancelación pendiente durante reconexión',
          timestamp: new Date().toISOString(),
        })
        await this.probeUnresolvedForTerminal(terminalId, venueId, socketId, row.requestId).catch(error =>
          logger.warn('⚠️ [TerminalPayment] Cancellation probe deferred on reconnect', { requestId: row.requestId, error: String(error) }),
        )
        continue
      }

      const payload = {
        requestId: row.requestId,
        terminalId,
        amountCents: row.amountCents,
        tipCents: row.tipCents,
        rating: row.rating ?? undefined,
        skipReview: row.skipReview,
        orderId: row.orderId ?? undefined,
        senderDeviceName: row.senderDevice ?? undefined,
        processedByStaffId: row.processedByStaffId ?? undefined,
        venueId,
        timestamp: new Date().toISOString(),
        attemptLinkVersion: TERMINAL_ATTEMPT_LINK_VERSION,
      }
      // 🔴 P1 de Codex (20-sep): grabar y emitir, en la MISMA exclusión — un replay corre la misma carrera
      // contra la declaración del cajero que el envío original.
      await this.entregarBajoCandado(row.requestId, venueId, entry, socketId, true, () => {
        directSocket
          .timeout(PAYMENT_DELIVERY_ACK_TIMEOUT_MS)
          .emit('terminal:payment_request', payload, (error: Error | null, response?: { accepted?: boolean; requestId?: string }) => {
            if (error || response?.accepted !== true || response.requestId !== row.requestId) {
              // Codex S1 r3 (R3-10): la reentrega sin acuse de una fila que nunca acusó entra a «sin respuesta» como el primer envío.
              // Sólo desde PENDING: una SENT ya acusó y la gobierna la sonda (su reentrega no prueba nada nuevo).
              // hz:a001a134:D14: y sólo si es el ÚLTIMO envío; si la terminal volvió otra vez, decide el acuse del que siguió.
              void this.entrarSinRespuestaYProgramar(row.requestId, venueId, 'ACK_TIMEOUT', {
                terminalId,
                failureCode: error ? 'ACK_TIMEOUT' : 'ACK_REJECTED',
                soloDesde: 'PENDING',
                ultimoEnvioPor: socketId,
                sobre: { errorMessage: 'El cobro no llegó a la terminal. Confirmando…', origin: 'SERVER' },
              })
                .then(entro => (entro ? false : this.resolverEsperaDelPos(row.requestId, venueId)))
                .catch(err =>
                  logger.warn('⚠️ [TerminalPayment] Could not persist the replay no-ACK outcome', {
                    requestId: row.requestId,
                    error: String(err),
                  }),
                )
              return
            }
            // 🔴 Antes era `void prisma…updateMany(…)` pelón, y una consulta de Prisma es PEREZOSA: sin `await`/`.then`
            // no se ejecuta NUNCA, así que el ACK de un replay jamás se escribía. El método es `async` (corre al llamarlo)
            // y `.catch` evita un rechazo sin manejar, que `server.ts` convierte en gracefulShutdown.
            void this.registrarAckDeReplay(row.requestId, venueId).catch(err =>
              logger.warn('⚠️ [TerminalPayment] Could not record replay ACK', { requestId: row.requestId, error: String(err) }),
            )
          })
      })
    }
  }

  /**
   * Handle payment result from a terminal (socket 'terminal:payment_result').
   * The durable winner determines the HTTP response, including when a Payment
   * committed before a delayed cancellation arrived.
   */
  handlePaymentResult(result: TerminalPaymentResult): boolean {
    const pending = this.pendingPayments.get(result.requestId)

    if (!pending) {
      logger.warn(`⚠️ [TerminalPayment] No in-flight long-poll for requestId`, { requestId: result.requestId })
      return false
    }

    void this.closeRow(result.requestId, pending.venueId, result).then(outcome => pending.resolve(outcome))

    clearTimeout(pending.timeout)
    this.pendingPayments.delete(result.requestId)

    logger.info(`✅ [TerminalPayment] Payment result received`, {
      requestId: result.requestId,
      status: result.status,
      paymentId: result.paymentId,
      terminalId: pending.terminalId,
    })

    return true
  }

  /**
   * Frontera autenticada TPV → server. El requestId del payload no basta: se ata
   * a la terminal y venue derivados del socket, y sólo entonces puede cerrar dinero.
   */
  async handlePaymentResultFromSocket(
    result: TerminalPaymentResult,
    terminal: { socketId: string | null; terminalId: string; venueId: string },
  ): Promise<boolean> {
    if (!result.requestId || !['success', 'failed', 'cancelled', 'timeout'].includes(result.status)) return false
    const row = await prisma.terminalPaymentRequest.findFirst({
      where: {
        requestId: result.requestId,
        terminalId: normalizeTerminalId(terminal.terminalId),
        venueId: terminal.venueId,
      },
      select: { requestId: true, closedVia: true },
    })
    if (!row) {
      logger.warn('🛑 [TerminalPayment] Result rejected: request is not owned by authenticated terminal socket', {
        requestId: result.requestId,
        terminalId: terminal.terminalId,
        venueId: terminal.venueId,
        socketId: terminal.socketId,
      })
      return false
    }

    const pending = this.pendingPayments.get(result.requestId)
    const outcome = await this.closeRow(result.requestId, terminal.venueId, result)
    if (!pending) {
      // Sin espera HTTP hay dos historias. La normal desde S8: el WEBHOOK ya cerró la fila (`closedVia = 'webhook'`) y contestó
      // al POS antes de que la terminal mandara su propio resultado — no es tardío, es el orden de siempre (30-sep-2026: ~200
      // líneas/día en Testarudo, dos por cobro). La que sí importa: nadie había cerrado la fila y el POS ya no esperaba
      // (ventana vencida, servidor reiniciado) — la terminal cerró dinero sin nadie del otro lado, y eso sigue en warn.
      const aviso = { requestId: result.requestId, status: result.status, closedVia: row.closedVia ?? null }
      if (row.closedVia === 'webhook') {
        logger.info('[TerminalPayment] Terminal result arrived after the webhook already closed the row (no HTTP waiter)', aviso)
      } else {
        logger.warn(`⚠️ [TerminalPayment] Authenticated late result closed row without an HTTP waiter`, aviso)
      }
      return false
    }
    // Revisión final (17-sep, A): un `timeout` CON sobre de la terminal es la fila que ENTRÓ a la ventana de confirmación — todavía
    // no hay desenlace. Contestarle al POS en este instante era un 504 inmediato: sondeaba, leía TIMED_OUT sin veredicto y se
    // quedaba en «confirmando» hasta un «Volver a consultar» manual. La espera sigue viva y la contesta QUIEN DECIDE: la ventana
    // (`releaseUnprovenNegative` → `resolverEsperaDelPos`), la declaración del cajero, el dinero (`closeRow` de un `success`, S5
    // `confirmFromWebhook`, `resolvePendingFromDurableState`) o, si nadie decide, su propio plazo de siempre. Un `timeout` SIN
    // sobre (UNKNOWN: success inacreditable, error verificando) se contesta como siempre.
    // Cobro simple · S1: la fila en sus 10 s de «sin respuesta» la contesta el cierre (`cerrarSinRespuesta` → 422 `failed`) o el
    // dinero. Se mira la FILA, no el sobre: un `timeout` repetido sobre una fila que ya corre su reloj tampoco despierta al POS.
    // R4-A + Codex S1 r5 (R5-A): sólo un `success` se contesta con lo que devolvió `closeRow`; todo lo demás (también el ganador
    // releído) lo decide UNA lectura de la fila (`leerParaLaEspera`): el final durable gana, en «sin respuesta» el POS sigue esperando,
    // y si no hay ninguno de los dos se contesta un `timeout` — nunca el negativo en mano.
    const lectura = outcome.status === 'success' ? null : await this.leerParaLaEspera(result.requestId, terminal.venueId)
    if (this.pendingPayments.get(result.requestId) !== pending) return true
    if (lectura?.tipo === 'EN_ESPERA') {
      logger.info('⏳ [TerminalPayment] Result entered «sin respuesta» — the POS keeps waiting for the decision', {
        requestId: result.requestId,
        venueId: terminal.venueId,
      })
      return true
    }
    clearTimeout(pending.timeout)
    this.pendingPayments.delete(result.requestId)
    pending.resolve(
      lectura?.tipo === 'FINAL'
        ? lectura.resultado
        : !lectura || outcome.status === 'timeout'
          ? outcome
          : { requestId: result.requestId, status: 'timeout', errorMessage: 'El resultado sigue pendiente de confirmar' },
    )
    return true
  }

  /**
   * Revisión final (17-sep, A): entrega a la espera del POS (long-poll en memoria) el desenlace DURABLE de la fila — sólo si ya
   * hay uno (`desenlaceCanonico` ≠ UNRESOLVED: la liberación por ventana, la declaración del cajero, el dinero). Una fila sin
   * desenlace (en la ventana, retenida por el banco o por un Payment sin ligar) no se contesta: el POS sigue esperando. La
   * espera de OTRO venue no se toca, y sin espera en memoria no se consulta la base. Devuelve si despertó a alguien.
   * Excepción deliberada: cuando el servidor suelta SÓLO LA RANURA —`soltarRanuraTrasCierre` (A4b) y la ventana sin el aviso del
   * banco comprobado (A8)— se contesta en línea un `timeout` a una fila SIN desenlace, a propósito (`contestarRanuraLibreAlPos`).
   */
  async resolverEsperaDelPos(requestId: string, venueId: string): Promise<boolean> {
    const pending = this.pendingPayments.get(requestId)
    if (!pending || pending.venueId !== venueId) return false
    const lectura = await this.leerParaLaEspera(requestId, venueId)
    if (lectura.tipo !== 'FINAL') return false
    // La lectura es asíncrona: otro camino pudo contestar (y borrar) la espera mientras tanto. Sólo se resuelve la MISMA.
    if (this.pendingPayments.get(requestId) !== pending) return false
    clearTimeout(pending.timeout)
    this.pendingPayments.delete(requestId)
    pending.resolve(lectura.resultado)
    logger.info('🔔 [TerminalPayment] POS long-poll answered with the durable decision', {
      requestId,
      venueId,
      status: lectura.resultado.status,
    })
    return true
  }

  /**
   * 🔴 Codex S1 r4 (R4-A): LA regla para contestarle al POS que espera, desde UNA sola lectura de su fila. Tres salidas:
   *  · `FINAL`: la fila ya tiene desenlace ⇒ se le contesta ese final. Un «no cobrado» que trae una afirmación de cobro de la
   *    terminal guardada (`claimedSuccess`) NO cuenta como final para despertarlo (el «sí» manda; el GET de esa fila no cambia);
   *  · `EN_ESPERA`: la fila está en «sin respuesta» y el cierre todavía no decidió (`enEsperaDelCierre`) ⇒ el POS sigue esperando;
   *  · `SIN_FINAL`: ninguna de las dos ⇒ el `timeout` de siempre (lo prudente: «pendiente de confirmar»).
   * La usan `resolverEsperaDelPos` (todos los escritores que despiertan al POS), el resultado `timeout` de la terminal, el rescate
   * del vigía y el vencimiento del long-poll. Nadie más decide si la espera se contesta.
   */
  private async leerParaLaEspera(
    requestId: string,
    venueId: string,
  ): Promise<{ tipo: 'FINAL'; resultado: TerminalPaymentResult } | { tipo: 'EN_ESPERA' } | { tipo: 'SIN_FINAL' }> {
    const row = await prisma.terminalPaymentRequest.findFirst({
      where: { requestId, venueId },
      select: {
        requestId: true,
        status: true,
        paymentId: true,
        resultJson: true,
        failureCode: true,
        cancelDisposition: true,
        noResponseAt: true,
      },
    })
    if (!row) return { tipo: 'SIN_FINAL' }
    const outcome = desenlaceCanonico(row).outcome
    if (outcome === 'CHARGED' || (outcome === 'NOT_CHARGED' && !afirmacionDeLaTerminal(row.resultJson)))
      return { tipo: 'FINAL', resultado: resultFromRow(row) }
    return enEsperaDelCierre(row) ? { tipo: 'EN_ESPERA' } : { tipo: 'SIN_FINAL' }
  }

  /**
   * Transition a request row to its terminal status (CAS, immutable terminals).
   * - in-flight → terminal: normal close.
   * - TIMED_OUT/UNKNOWN → terminal: LATE result wins (flag lateResult); the POS
   *   was already told timeout, but the money truth is captured.
   * - already terminal: no-op (log the conflict).
   */
  private async closeRow(requestId: string, venueId: string, result: TerminalPaymentResult): Promise<TerminalPaymentResult> {
    // Codex R12-6: un resultado NO-success no tiene ganador. Un `paymentId` que venga en un timeout/failed/cancelled
    // no se escribe ni en la columna ni en `resultJson` ni viaja al POS: sólo el camino `success` (validado abajo
    // contra el Payment real) decide quién ganó. El campo se admite en la interfaz para cualquier estado, así que
    // aquí se descarta — y se deja rastro, porque un cliente que lo manda merece investigarse.
    // Revisión final (17-sep, C): la llave se descarta SIEMPRE que venga, pero el 🚨 sólo con un id real (`!= null`): la TPV
    // publicada (2.9.2) serializa `"paymentId": null` en TODO failed/cancelled, y eso no es una anomalía sino su forma de decir
    // «sin pago» — con `!== undefined` eran varias alertas falsas al día por terminal que tapaban las verdaderas.
    if (result.status !== 'success' && result.paymentId !== undefined) {
      if (result.paymentId != null) {
        logger.error('🚨 [TerminalPayment] Non-success socket result carried a paymentId — ignored, a negative outcome has no winner', {
          requestId,
          venueId,
          status: result.status,
          ignoredPaymentId: result.paymentId,
        })
      }
      const { paymentId: _ignorado, ...sinGanador } = result
      result = sinGanador
    }
    // Codex r2 (P1-A): el NEGATIVO de la terminal (failed/cancelled, acreditado o no, en vuelo o tardío) se decide y se ESCRIBE en
    // UNA transacción con el mismo orden de candados que la ventana. El pre-chequeo suelto de la ronda 1 dejaba un hueco: el
    // ingreso normal del webhook persistía el APROBADO (bajo el candado del intento, ANTES de crear el Payment) entre la consulta y
    // el `updateMany`, y el negativo escribía FAILED/TPV_CONFIRMED_NO_CHARGE ⇒ NOT_CHARGED con una aprobación durable y sin timeout.
    if (result.status === 'failed' || result.status === 'cancelled') return this.cerrarConNegativo(requestId, venueId, result)

    // Codex r1 (P1-D): lo que la terminal AFIRMÓ en un `success` se conserva aunque el Payment no acredite (ver abajo).
    const afirmacion = result.status === 'success' ? claimedSuccessDe(result) : undefined
    try {
      // La TERMINAL contestó su propio `timeout` («no pude verificar»): se conserva su sobre en `terminalResult` (diagnóstico)
      // y la fila entra en la VENTANA DE CONFIRMACIÓN (TIMED_OUT). Un `success` que no acredite Payment se degrada más abajo
      // SIN terminalResult y queda UNKNOWN: hubo una afirmación positiva y la ventana no lo toca (Codex, Task 0, P1).
      if (result.status === 'timeout' && !result.terminalResult) {
        result = { ...result, terminalResult: { status: 'timeout', errorMessage: result.errorMessage ?? null, outcomeEvidence: null } }
      }
      if (result.status === 'success') {
        const socketResult = result
        // El desenlace del cierre y la identidad de la fila salen de la transacción para avisar DESPUÉS del commit: el
        // camino del socket también reabre una fila liberada por la ventana (cola vieja: el registro llegó etiquetado sólo
        // en `processorData`, el registrador no ligó, y la terminal manda después su `success` con el paymentId).
        // Holder y no `let`: TS no ve las asignaciones dentro del closure (mismo patrón que `s0` en el registrador).
        const s0 = { cierre: null as CloseRowOutcome | null, fila: null as { terminalId: string; orderId: string | null } | null }
        const winner = socketResult.paymentId
          ? await prisma.$transaction(async tx => {
              s0.cierre = await this.closeRowFromPaymentTx(tx, requestId, socketResult.paymentId!, venueId, undefined, 'SOCKET')
              const row = await tx.terminalPaymentRequest.findFirst({ where: { requestId, venueId } })
              if (row) s0.fila = { terminalId: row.terminalId, orderId: row.orderId }
              if (row?.status !== TerminalPaymentRequestStatus.COMPLETED || !row.paymentId) return null
              if (row.paymentId !== socketResult.paymentId) return resultFromRow(row)
              const stored = row.resultJson && typeof row.resultJson === 'object' && !Array.isArray(row.resultJson) ? row.resultJson : {}
              const canonical = { ...socketResult, ...stored, requestId, status: 'success' as const, paymentId: row.paymentId }
              await tx.terminalPaymentRequest.updateMany({
                where: { requestId, venueId, status: TerminalPaymentRequestStatus.COMPLETED, paymentId: row.paymentId },
                data: { resultJson: canonical as unknown as Prisma.InputJsonValue },
              })
              return canonical
            })
          : null
        // Ya commiteado (una excepción de la transacción salta esto y cae al catch de abajo). `terminalId` es el de la FILA —
        // la misma identidad que pasan la ventana y el barrido—, que la comprobación de propiedad ya emparejó con el socket.
        if (socketResult.paymentId) {
          avisarAprobacionTardiaTrasVentana(s0.cierre, {
            requestId,
            venueId,
            paymentId: socketResult.paymentId,
            terminalId: s0.fila?.terminalId ?? null,
            orderId: s0.fila?.orderId ?? null,
          })
        }
        // Ronda 2 (17-sep, P1): un `success` cuyo Payment NO se pudo ligar sobre una solicitud ya LIBERADA (ventana o cajero) la
        // re-retiene si ese Payment está ligado a ella — el `success` degradado de abajo no toca una FAILED liberada (ya tiene
        // desenlace) y seguiría diciendo «puedes volver a cobrar». Después del commit y ANTES de fundir la afirmación: así la réplica
        // al POS ya lee la fila retenida. `ALREADY_BOUND` = otro la cerró: no hay nada que retener.
        if (socketResult.paymentId && s0.cierre && !s0.cierre.bound && s0.cierre.reason !== 'ALREADY_BOUND') {
          await this.retenerSolicitudLiberadaPorPagoSinLigar({ requestId, venueId, paymentId: socketResult.paymentId, origen: 'SOCKET' })
        }
        if (winner) return winner
        // P1-D: la afirmación de la terminal viaja en el sobre (sin `terminalResult`: la fila queda UNKNOWN, fuera de la ventana).
        // La FUSIÓN con la que la fila ya tenía la hace el propio UPDATE (`escribirSuccessDegradado`, jsonb): nunca encoge.
        result = {
          requestId,
          status: 'timeout',
          errorMessage: 'El pago sigue pendiente de confirmar en Avoqado',
          claimedSuccess: afirmacion ?? {},
        }
      }
    } catch (err) {
      logger.error('[TerminalPayment] Cannot verify socket payment evidence', {
        requestId,
        venueId,
        error: err instanceof Error ? err.message : String(err),
      })
      // Hubo una AFIRMACIÓN positiva que no se pudo verificar: la fila pasa a UNKNOWN (sin terminalResult ⇒ fuera de la
      // ventana) aunque antes fuera un negativo elegible. Nunca se libera una fila sobre la que alguien dijo «cobré».
      // (Antes se RETORNABA sin escribir, y una fila TIMED_OUT elegible conservaba su negativo — Codex, Task 0 R2, P1.)
      // P1-D: si hubo un `success`, su afirmación se conserva (la fusión con la previa la hace el UPDATE).
      result = {
        requestId,
        status: 'timeout',
        errorMessage: 'El resultado sigue pendiente de confirmar',
        ...(afirmacion ? { claimedSuccess: afirmacion } : {}),
      }
    }
    // TIMED_OUT = «la terminal contestó y no hay veredicto» (entra en la ventana); UNKNOWN = «nadie afirmó nada útil»
    // (success sin Payment acreditable, error verificando evidencia, plazo del watchdog). `resultToStatus` no cambia.
    const newStatus =
      result.status === 'timeout' && result.terminalResult ? TerminalPaymentRequestStatus.TIMED_OUT : resultToStatus(result.status)
    // Codex r3 (P1-D): un `success` degradado escribe con la FUSIÓN de `claimedSuccess` dentro del propio UPDATE (jsonb): dos
    // `success` simultáneos se serializan en el candado de fila de Postgres y cada uno funde sobre lo que dejó el otro. La
    // escritura NO depende de ninguna lectura previa en JS (una lectura + escritura separadas dejaba que el segundo borrara la
    // señal que el primero persistió en medio).
    if (result.claimedSuccess) {
      const escrito = await this.escribirSuccessDegradado(requestId, venueId, result, newStatus)
      // 🔴 Ronda 3 (P1-C): la afirmación ya está DURABLE en el sobre (la escribió la primera sentencia de arriba, que alcanza
      // también a una fila ya liberada). Si la fila estaba LIBERADA, esa afirmación positiva la RE-RETIENE para revisión — con
      // el marcador y la razón que la ventana usa un segundo antes de liberar— y eso recupera la ranura además de marcarla.
      // Va DESPUÉS de la escritura (el CAS exige la afirmación durable) y el resultado que se devuelve se relee: `escrito`
      // proyecta la fila ANTERIOR, que sobre una liberada dice «se puede volver a cobrar» — exactamente lo que ya no es cierto.
      //
      // 🔴 Ronda 4 (P1-C, Codex r9 — reproducido con dobles): la relectura NO puede depender de que gane MI llamada. Entre
      // `escribirSuccessDegradado` y esta línea, otro proceso puede RETENER la fila (mi núcleo devuelve `NOT_APPLICABLE`
      // porque ya no la ve liberada) o CERRARLA con su Payment (`COMPLETED`): en los dos casos `escrito` describe una fila
      // que ya no existe, y sobre una liberada dice «Se puede volver a cobrar» con una afirmación de cobro encima. Se relee
      // SIEMPRE y se proyecta con `resultFromRow` — la MISMA función con la que responden la réplica y el GET (§8 C.1).
      await this.retenerSolicitudLiberadaPorAfirmacionDeLaTerminal({ requestId, venueId, origen: 'SOCKET' })
      const fresca = await prisma.terminalPaymentRequest.findFirst({ where: { requestId, venueId } })
      const proyeccion = fresca ? resultFromRow(fresca) : escrito
      // 🔴 Y el piso de seguridad: con una AFIRMACIÓN de la terminal en la mano, la respuesta NUNCA puede ser «no se cobró».
      // Si la fila sigue liberada —la re-retención se difirió (`DEFERRED`, un candado ocupado) o la perdió—, se contesta
      // «pendiente de confirmar» y la red durable la retiene en la siguiente pasada: la afirmación ya quedó durable arriba.
      const estado: TerminalPaymentResult =
        proyeccion.status === 'failed' || proyeccion.status === 'cancelled'
          ? { requestId, status: 'timeout', errorMessage: 'El resultado sigue pendiente de confirmar' }
          : proyeccion
      // La proyección describe el ESTADO de la fila; `claimedSuccess` describe lo que la terminal ACABA de afirmar y viaja en
      // la respuesta desde Codex r1 (P1-D). Se conserva: de una respuesta ya publicada no se quita un campo.
      return { ...estado, claimedSuccess: result.claimedSuccess }
    }
    const data: Prisma.TerminalPaymentRequestUpdateManyMutationInput = {
      status: newStatus,
      resultJson: result as unknown as Prisma.InputJsonValue,
      failureCode: null,
    }
    try {
      // 🔴 Cobro simple · S1: la terminal contestó SIN veredicto (`timeout`: U101, G505, G506, sin respuesta de Momentum…) ⇒
      // «sin respuesta». Antes era la ventana de 30 s que sólo liberaba con el aviso del banco comprobado; ahora son 10 s para todos.
      if (newStatus === TerminalPaymentRequestStatus.TIMED_OUT) {
        const entro = await this.entrarSinRespuestaYProgramar(requestId, venueId, 'NO_RESPONSE', {
          sobre: result as unknown as Record<string, unknown>,
        })
        if (entro) return result
        const fila = await prisma.terminalPaymentRequest.findFirst({ where: { requestId, venueId } })
        return fila ? resultFromRow(fila) : result
      }
      const inFlight = await prisma.terminalPaymentRequest.updateMany({
        where: { requestId, venueId, status: { in: IN_FLIGHT } },
        data,
      })
      if (inFlight.count > 0) return result
      const late = await prisma.terminalPaymentRequest.updateMany({
        where: { requestId, venueId, ...this.brazoTardioDeCierre(newStatus) },
        data: { ...data, lateResult: true },
      })
      if (late.count > 0) {
        logger.warn(`🕰️ [TerminalPayment] Late result reconciled a stale row`, { requestId, newStatus })
        return result
      }
      // Neither matched → row already in a final immutable state (or never existed).
      logger.info(`ℹ️ [TerminalPayment] closeRow no-op (row absent or already final)`, { requestId, newStatus })
      const winner = await prisma.terminalPaymentRequest.findFirst({ where: { requestId, venueId } })
      if (winner) return resultFromRow(winner)
    } catch (err) {
      logger.error(`❌ [TerminalPayment] closeRow failed`, { requestId, error: err instanceof Error ? err.message : String(err) })
    }
    return { requestId, status: 'timeout', errorMessage: 'El resultado sigue pendiente de confirmar' }
  }

  /**
   * Codex r3 (P1-D) + r4 (P1-N3): la escritura del `success` DEGRADADO (UNKNOWN, sin `terminalResult`) en DOS sentencias:
   *  1. la AFIRMACIÓN, sola y SIN CAS de estado — `jsonb_set(resultJson, '{claimedSuccess}', <previo de la fila> || <nuevo no
   *     vacío>)` sobre cualquier fila de la solicitud sin ganador (`paymentId IS NULL`, `status <> COMPLETED`). No toca `status`,
   *     pero SÍ `updatedAt` (Codex r5, P1-N5: es lo que anula el CAS de la ventana). Queda persistida ANTES de pelear por el estado, así que un CAS que se agote
   *     ya no se la lleva (Codex r4: dos cambios de estado concurrentes —un `success` vacío que limpia el failureCode y el
   *     watchdog escribiendo AUTO_RELEASED— agotaban los dos intentos y la afirmación desaparecía con ellos: sin Payment ni
   *     webhook, era el único veto a la declaración «no se presentó tarjeta»).
   *  2. el ESTADO, con CAS por `id` + `status` + `failureCode` de la fila leída (no por `updatedAt`: otro `success` que sólo
   *     añada señales no debe hacernos perder la vuelta), hasta 3 vueltas, SIN volver a fundir: el sobre nuevo se escribe
   *     conservando el `claimedSuccess` ya persistido (`jsonb_set(sobre, '{claimedSuccess}', "resultJson"->'claimedSuccess')`).
   *     Si se agota, `warn` «afirmación persistida, estado no reescrito» y se devuelve la fila fresca: el estado ajeno se respeta,
   *     la afirmación no se pierde.
   * El brazo (en vuelo / tardío) es el mismo de la escritura normal (`brazoTardioDeCierre`). Nunca encoge; sólo un NEGATIVO
   * posterior de la terminal (brazo tardío de un failed/cancelled, ruling (c) de la Task 2) reemplaza el sobre entero.
   */
  /**
   * La AFIRMACIÓN que de verdad se va a persistir: el `claimedSuccess` filtrado de valores vacíos. `null` = no hay nada que
   * persistir (ninguna clave sobrevive al filtro), que NO es lo mismo que «falló la escritura».
   *
   * Separado del cuerpo para que la condición «¿hay algo que persistir?» se lea de un vistazo: es la que decide si el fallo
   * de esa escritura puede propagar (ronda 4, P1-1 residual).
   */
  private afirmacionAPersistir(result: TerminalPaymentResult): Record<string, unknown> | null {
    const nueva = Object.fromEntries(
      Object.entries(result.claimedSuccess ?? {}).filter(([, v]) => v !== undefined && v !== null && v !== '' && v !== false),
    )
    return Object.keys(nueva).length > 0 ? nueva : null
  }

  private async escribirSuccessDegradado(
    requestId: string,
    venueId: string,
    result: TerminalPaymentResult,
    newStatus: TerminalPaymentRequestStatus,
  ): Promise<TerminalPaymentResult> {
    const { claimedSuccess: _claimedSuccess, ...sobre } = result
    const nueva = this.afirmacionAPersistir(result) ?? {}
    let afirmacionPersistida = false
    // (1) La afirmación, FUERA del try y fuera del CAS de estado. Codex r5 (P1-N5): SÍ toca `updatedAt` — una afirmación
    // positiva es un hecho relevante para el estado, y el CAS de la ventana (`updatedAt` leído) tiene que perderlo: sin el
    // toque, la ventana ganaba su CAS entre esta sentencia y la (2) y reescribía el sobre desde su lectura previa, borrando
    // la afirmación y liberando.
    //
    // 🔴 Ronda 4 de Codex (P1-1 residual): va fuera del `try` A PROPÓSITO. Atrapada, esta excepción se devolvía como
    // `{status:'timeout'}` —un valor de TRANSPORTE, indistinguible de «la terminal no contestó»— y quien llama seguía
    // adelante: la sonda sellaba `probeResolvedAt`, levantaba el veto y la siguiente declaración del cajero pasaba sobre un
    // cobro que la terminal acababa de afirmar. Propagando, el sello no se alcanza y el veto se conserva, que es el lado
    // seguro; la terminal repregunta. El `catch` de abajo sigue cubriendo el CAS de ESTADO, cuyo fallo sí es tolerable
    // porque la afirmación —lo que protege el dinero— ya quedó durable aquí.
    if (Object.keys(nueva).length > 0) {
      const n = await prisma.$executeRaw`
          UPDATE "TerminalPaymentRequest"
          SET "resultJson" = jsonb_set(
                coalesce("resultJson", '{}'::jsonb),
                '{claimedSuccess}',
                (CASE WHEN jsonb_typeof("resultJson"->'claimedSuccess') = 'object' THEN "resultJson"->'claimedSuccess' ELSE '{}'::jsonb END)
                  || ${JSON.stringify(nueva)}::jsonb,
                true),
              "updatedAt" = (NOW() AT TIME ZONE 'UTC')
          WHERE "requestId" = ${requestId} AND "venueId" = ${venueId} AND "paymentId" IS NULL AND "status" <> 'COMPLETED'`
      afirmacionPersistida = n === 1
    }
    try {
      // (2) El estado, con CAS y sin volver a fundir.
      let vueltas = 0
      for (; vueltas < 3; vueltas++) {
        const fila = await prisma.terminalPaymentRequest.findFirst({
          where: { requestId, venueId, OR: [{ status: { in: IN_FLIGHT } }, this.brazoTardioDeCierre(newStatus)] },
          select: { id: true, status: true, failureCode: true },
        })
        if (!fila) break
        const late = !IN_FLIGHT.includes(fila.status)
        const n = await prisma.$executeRaw`
          UPDATE "TerminalPaymentRequest"
          SET "status" = ${newStatus}::"TerminalPaymentRequestStatus",
              "failureCode" = NULL,
              "resultJson" = (CASE WHEN jsonb_typeof("resultJson"->'claimedSuccess') = 'object'
                                THEN jsonb_set(${JSON.stringify(sobre)}::jsonb, '{claimedSuccess}', "resultJson"->'claimedSuccess', true)
                                ELSE ${JSON.stringify(sobre)}::jsonb END),
              "updatedAt" = (NOW() AT TIME ZONE 'UTC')
              ${late ? Prisma.sql`, "lateResult" = true` : Prisma.empty}
          WHERE "id" = ${fila.id} AND "status" = ${fila.status}::"TerminalPaymentRequestStatus"
            AND "failureCode" IS NOT DISTINCT FROM ${fila.failureCode}`
        if (n === 1) {
          if (late) logger.warn(`🕰️ [TerminalPayment] Late result reconciled a stale row`, { requestId, newStatus })
          if (newStatus === TerminalPaymentRequestStatus.TIMED_OUT) this.programarLiberacionPorVentana(requestId, venueId)
          return result
        }
      }
      if (vueltas === 3) {
        // El CAS perdió tres veces: otro escritor decide el estado; la afirmación (1) ya está en la fila. Se devuelve la fresca.
        logger.warn(`⚠️ [TerminalPayment] closeRow: afirmación persistida, estado no reescrito (el CAS de estado se agotó)`, {
          requestId,
          venueId,
          newStatus,
          afirmacionPersistida,
        })
      } else {
        // Neither matched → row already in a final immutable state (or never existed).
        logger.info(`ℹ️ [TerminalPayment] closeRow no-op (row absent or already final)`, { requestId, newStatus })
      }
      const winner = await prisma.terminalPaymentRequest.findFirst({ where: { requestId, venueId } })
      if (winner) return resultFromRow(winner)
    } catch (err) {
      logger.error(`❌ [TerminalPayment] closeRow failed`, { requestId, error: err instanceof Error ? err.message : String(err) })
    }
    return { requestId, status: 'timeout', errorMessage: 'El resultado sigue pendiente de confirmar' }
  }

  /**
   * El brazo TARDÍO del cierre: qué filas ya fuera de vuelo puede cerrar un resultado según el estado que va a escribir. Lo
   * comparten la escritura normal (timeout/UNKNOWN) y la del NEGATIVO bajo candado — una sola definición.
   *
   * Un resultado tardío CON evidencia (ya pasó el filtro de arriba: un failed/cancelled sin `outcomeEvidence` se degradó a
   * `timeout`) resuelve también las filas que quedaron FAILED por un ACK perdido o CANCELLED sin confirmación de la terminal
   * — antes sólo TIMED_OUT/UNKNOWN, y esas otras dos quedaban ocupando la terminal para siempre (PAX 2841548417, 10-sep).
   * 🔴 Un negativo tardío SIN evidencia (ya degradado a `timeout` + `terminalResult`) NO reabre una TIMED_OUT CON código:
   * ésa está RETENIDA por evidencia (`BANK_APPROVED_AWAITING_PAYMENT` / `PAYMENT_UNBOUND_AWAITING_REVIEW`) o SOLTADA por
   * política (`AUTO_RELEASED` / `MANUAL_RELEASE`), y devolverla a la ventana la re-retendría (segundo asiento) o re-tomaría una
   * ranura soltada a sabiendas (fix round 1, IMPORTANT 1). Una UNKNOWN sí entra aunque lleve código de ENTREGA (`ACK_TIMEOUT`,
   * `SOCKET_NOT_FOUND`…): la terminal que contesta demuestra que recibió el cobro, y su negativo es lo que la ventana decide.
   * Declarado y aceptado (Task 2, ruling sobre el inciso (c)): una UNKNOWN nacida de un `success` inacreditable que la
   * terminal contradice después con un negativo sin evidencia entra en la ventana; el veto bancario y `findReconcilablePayment`
   * protegen el dinero.
   * G2 (checkpoint 1: el webhook es el PRIMER confirmador): una fila RETENIDA por la ventana (marcadores de arriba) no la cierra
   * un negativo ACREDITADO tardío de la terminal — el banco ya aprobó, o hay un Payment ligado; S4 / el cierre común la cerrará
   * con el Payment. NULL-seguro como `NO_SOLTADA_POR_POLITICA` (un `NOT {…}` dejaría fuera la fila de la ventana, cuyo
   * `failureCode` es NULL); AUTO_RELEASED / MANUAL_RELEASE siguen entrando.
   */
  private brazoTardioDeCierre(newStatus: TerminalPaymentRequestStatus): Prisma.TerminalPaymentRequestWhereInput {
    // Cobro simple · S1: el brazo de «sin respuesta» (un negativo sin evidencia tardío) sólo arranca el reloj de una UNKNOWN que
    // todavía no lo tiene (o de una fila de la ventana vieja): nunca lo reinicia (los 10 s no se alargan con cada repetición).
    if (newStatus === TerminalPaymentRequestStatus.TIMED_OUT)
      return {
        OR: [
          { status: TerminalPaymentRequestStatus.UNKNOWN, noResponseAt: null },
          { status: TerminalPaymentRequestStatus.TIMED_OUT, failureCode: null },
        ],
      }
    return {
      AND: [
        SIN_DESENLACE_ACREDITADO,
        {
          OR: [
            { status: { not: TerminalPaymentRequestStatus.TIMED_OUT } },
            { failureCode: null },
            { failureCode: { notIn: [...MARCADORES_DE_RETENCION_DE_LA_VENTANA] } },
          ],
        },
      ],
    }
  }

  /** El sobre degradado de un negativo: `timeout` + `terminalResult` (la respuesta original, con su `outcomeEvidence` dentro). */
  private degradarNegativo(requestId: string, result: TerminalPaymentResult): TerminalPaymentResult {
    return {
      requestId,
      status: 'timeout',
      errorMessage: 'Confirmando con el banco…',
      noChargeCause: 'NO_RESPONSE',
      terminalResult: {
        status: result.status as 'failed' | 'cancelled',
        errorMessage: result.errorMessage ?? null,
        outcomeEvidence: result.outcomeEvidence ?? null,
      },
    }
  }

  /**
   * Codex r2 (P1-A): el NEGATIVO de la terminal, decidido y escrito bajo candado.
   *
   * En UNA transacción del protocolo (`OPCIONES_DE_TRANSACCION_DEL_INTENTO`), con el MISMO orden de candados que la ventana:
   *  1. `candadoDeSolicitud` (la publicación de un vínculo y el fallback del webhook toman el mismo);
   *  2. los vínculos se enumeran DENTRO, y se toma `candadoDeIntento` de cada uno (ordenados) — el ingreso normal del webhook
   *     espera aquí, así que un APROBADO no puede volverse durable «entre la consulta y la escritura»;
   *  3. `aprobacionBancariaConocida(tx)`: con APROBADO conocido, o sin evidencia acreditada, el resultado se DEGRADA a `timeout`
   *     + sobre (⇒ TIMED_OUT ⇒ la ventana decide y su veto la retiene);
   *  4. la escritura —brazo en vuelo o tardío, la misma lógica que la escritura normal— es UN `UPDATE` crudo condicional: el
   *     CAS de la fila leída (id, status, failureCode, updatedAt) y, cuando lo que se escribe es un negativo ACREDITADO
   *     (FAILED/CANCELLED), además el juego único de vetos de dinero (`sinVetoDeDineroSql`, B0-1): un escritor
   *     sin candado (fallback vencido dos veces) que aterrice aquí no deja pasar el NOT_CHARGED;
   *  5. si el UPDATE devuelve 0 se re-consulta la aprobación —y, desde B0-1, la contradicción de procedencia y la conciliación
   *     PENDING— en la MISMA transacción: si alguna consta, se degrada y se escribe el `timeout` + sobre (la ventana la retiene);
   *     si no, la fila cambió (otro escritor) y se relee UNA vez antes de darlo por no-op.
   * Sin vínculos (APK legacy): sólo el candado de la solicitud. El `success` NO pasa por aquí. Los temporizadores de la ventana se
   * programan DESPUÉS del commit. Un error de la transacción (lock_timeout, base) NO escribe nada: la fila conserva su estado y la
   * sonda/el watchdog vuelven a preguntar (antes tampoco se escribía: «closeRow failed»).
   */
  private async cerrarConNegativo(
    requestId: string,
    venueId: string,
    original: TerminalPaymentResult,
    // Codex S1 r3 (R3-2): el cancel ACCEPTED de la terminal es un negativo acreditado que entra por aquí, con los mismos vetos.
    opciones: { acreditado?: boolean } = {},
  ): Promise<TerminalPaymentResult> {
    const acreditado =
      opciones.acreditado === true ||
      original.outcomeEvidence === 'PRE_AUTHORIZATION' ||
      (original.status === 'failed' && original.outcomeEvidence === 'PROCESSOR_DECLINED')
    type Escrito =
      | { result: TerminalPaymentResult; newStatus: TerminalPaymentRequestStatus; late: boolean; sinRespuesta: boolean }
      | { result: null }
    let escrito: Escrito
    try {
      escrito = await prisma.$transaction(async tx => {
        await candadoDeSolicitud(tx, requestId)
        const attemptIds = (await tx.terminalPaymentAttemptLink.findMany({ where: { requestId, venueId }, select: { attemptId: true } }))
          .map(l => l.attemptId)
          .sort()
        for (const attemptId of attemptIds) await candadoDeIntento(tx, attemptId)
        const aprobacion = attemptIds.length ? await this.aprobacionBancariaConocida(tx, venueId, attemptIds) : null
        if (aprobacion) this.avisarNegativoDegradadoPorAprobacion(requestId, venueId, original, acreditado, aprobacion.eventLogId)
        // R3-2: una afirmación de cobro ya guardada (`claimedSuccess`) también es un aprobado conocido: el negativo se degrada.
        const afirmada = async () =>
          !!afirmacionDeLaTerminal(
            (await tx.terminalPaymentRequest.findFirst({ where: { requestId, venueId }, select: { resultJson: true } }))?.resultJson ??
              null,
          )
        let result: TerminalPaymentResult =
          !acreditado || aprobacion || (await afirmada()) ? this.degradarNegativo(requestId, original) : original
        for (let intento = 0; intento < 3; intento++) {
          // Cobro simple · S1: el negativo degradado (sin evidencia, o con un aprobado conocido) entra a «sin respuesta» (UNKNOWN +
          // `noResponseAt`), ya no a la ventana de 30 s (TIMED_OUT). El brazo tardío es el de la ventana: no reinicia un reloj.
          const sinRespuesta = result.status === 'timeout' && !!result.terminalResult
          const newStatus = sinRespuesta ? TerminalPaymentRequestStatus.UNKNOWN : resultToStatus(result.status)
          const brazo = this.brazoTardioDeCierre(sinRespuesta ? TerminalPaymentRequestStatus.TIMED_OUT : newStatus)
          const fila = await tx.terminalPaymentRequest.findFirst({
            where: { requestId, venueId, OR: [{ status: { in: IN_FLIGHT } }, brazo] },
            select: { id: true, status: true, failureCode: true, updatedAt: true, terminalId: true },
          })
          if (!fila) return { result: null }
          const late = !IN_FLIGHT.includes(fila.status)
          const negativoAcreditado = result.status === 'failed' || result.status === 'cancelled'
          const n = await tx.$executeRaw`
            UPDATE "TerminalPaymentRequest"
            SET "status" = ${newStatus}::"TerminalPaymentRequestStatus",
                -- R3-2: el sobre nuevo CONSERVA la afirmación de cobro ya guardada (nunca se borra un «sí»).
                "resultJson" = (CASE WHEN jsonb_typeof("resultJson"->'claimedSuccess') = 'object'
                                  THEN jsonb_set(${JSON.stringify(result)}::jsonb, '{claimedSuccess}', "resultJson"->'claimedSuccess', true)
                                  ELSE ${JSON.stringify(result)}::jsonb END),
                "failureCode" = ${result.status === 'failed' ? 'TPV_CONFIRMED_NO_CHARGE' : null},
                "updatedAt" = (NOW() AT TIME ZONE 'UTC')
                ${result.status === 'cancelled' ? Prisma.sql`, "cancelDisposition" = 'ACCEPTED'` : Prisma.empty}
                ${late ? Prisma.sql`, "lateResult" = true` : Prisma.empty}
                ${sinRespuesta ? Prisma.sql`, "noResponseAt" = COALESCE("noResponseAt", ${utcTs(new Date())})` : Prisma.empty}
            WHERE "id" = ${fila.id} AND "status" = ${fila.status}::"TerminalPaymentRequestStatus"
              AND "failureCode" IS NOT DISTINCT FROM ${fila.failureCode} AND "updatedAt" = ${utcTs(fila.updatedAt)}
              ${
                negativoAcreditado
                  ? Prisma.sql`AND ${SIN_AFIRMACION_DE_LA_TERMINAL_SQL} AND ${sinVetoDeDineroSql({ requestId, venueId, attemptIds, terminalId: fila.terminalId })}`
                  : Prisma.empty
              }`
          if (n === 1) return { result, newStatus, late, sinRespuesta }
          // 0 filas: o apareció evidencia de dinero (sólo puede frenar al negativo acreditado), o la fila cambió debajo.
          if (negativoAcreditado) {
            const tardia = attemptIds.length ? await this.aprobacionBancariaConocida(tx, venueId, attemptIds) : null
            if (tardia || (await afirmada())) {
              if (tardia) this.avisarNegativoDegradadoPorAprobacion(requestId, venueId, original, acreditado, tardia.eventLogId)
              result = this.degradarNegativo(requestId, original)
              continue
            }
            // 🔴 B0-1 · fix round 1 (ruling del controlador, 20-oct): los otros dos vetos del juego único tampoco dejan cerrar
            // «no se cobró». Mismo camino que la aprobación: se DEGRADA a la ventana (TIMED_OUT con el sobre), que la retiene
            // para revisión humana con su motivo.
            const veto = await this.otrosVetosDeDinero(tx, requestId, venueId, attemptIds, fila.terminalId)
            if (veto.contradiccionDeProcedencia || veto.conciliacion) {
              logger.warn('🏦 [TerminalPayment] Negative terminal result degraded to the confirmation window: money evidence is known', {
                requestId,
                venueId,
                terminalStatus: original.status,
                outcomeEvidence: original.outcomeEvidence ?? null,
                motivo: veto.contradiccionDeProcedencia ? 'PROVENANCE_CONTRADICTION' : 'RECONCILIATION_EVIDENCE',
              })
              result = this.degradarNegativo(requestId, original)
              continue
            }
          }
        }
        return { result: null }
      }, OPCIONES_DE_TRANSACCION_DEL_INTENTO)
    } catch (err) {
      logger.error(`❌ [TerminalPayment] closeRow failed`, { requestId, error: err instanceof Error ? err.message : String(err) })
      return { requestId, status: 'timeout', errorMessage: 'El resultado sigue pendiente de confirmar' }
    }
    if (escrito.result) {
      if (escrito.late) logger.warn(`🕰️ [TerminalPayment] Late result reconciled a stale row`, { requestId, newStatus: escrito.newStatus })
      if (escrito.sinRespuesta) this.programarCierreSinRespuesta(requestId, venueId)
      return escrito.result
    }
    // Neither matched → row already in a final immutable state (or never existed).
    const newStatus = acreditado ? resultToStatus(original.status) : TerminalPaymentRequestStatus.TIMED_OUT
    logger.info(`ℹ️ [TerminalPayment] closeRow no-op (row absent or already final)`, { requestId, newStatus })
    try {
      const winner = await prisma.terminalPaymentRequest.findFirst({ where: { requestId, venueId } })
      if (winner) return resultFromRow(winner)
    } catch (err) {
      logger.error(`❌ [TerminalPayment] closeRow failed`, { requestId, error: err instanceof Error ? err.message : String(err) })
    }
    return { requestId, status: 'timeout', errorMessage: 'El resultado sigue pendiente de confirmar' }
  }

  private avisarNegativoDegradadoPorAprobacion(
    requestId: string,
    venueId: string,
    original: TerminalPaymentResult,
    acreditado: boolean,
    eventLogId: string | null,
  ): void {
    logger.warn(
      '🏦 [TerminalPayment] Negative terminal result degraded to the confirmation window: a bank approval of a linked attempt is already known',
      {
        requestId,
        venueId,
        terminalStatus: original.status,
        outcomeEvidence: original.outcomeEvidence ?? null,
        acreditado,
        eventLogId,
      },
    )
  }

  /**
   * S0 (checkpoint 1 del webhook, Codex 13-sep-2026): el ARBITRAJE de un registro que dice pertenecer a una solicitud
   * POS→terminal. Corre DENTRO de la transacción del registrador, con la fila de la solicitud bajo `FOR UPDATE`
   * (orden de candados: [sesión de vales → tickets →] Order → TerminalPaymentRequest → Payment → Shift), ANTES de
   * reclamar turno o de crear cualquier Payment. Decide una de cinco cosas:
   *
   *  · `NO_REQUEST`          la solicitud no existe en este venue: cobro normal, sin ligar (como hoy);
   *  · `INVALID_ASSOCIATION` el payload nombra una solicitud que NO es de esta terminal AUTENTICADA, o de otra orden,
   *                          o el intento ya está vinculado (S1) a otra solicitud: el cobro se registra NORMAL (el
   *                          dinero es real y no se pierde) pero sin ligar ni tocar al ganador ajeno, con 🚨 — el
   *                          `requestId` del payload no puede decidir qué cobro se excluye de ventas (P1-2);
   *  · `WINNER`              todavía no hay ganador: este intento lo será (el vínculo lo escribe `closeRowFromPaymentTx`);
   *  · `RETRY_OF_WINNER`     el ganador existe y es ESTE mismo intento (misma llave): reintento idempotente;
   *  · `SECOND_CAPTURE`      el ganador existe y es OTRO intento: posible segunda captura — evidencia + conciliación.
   *
   * El ganador es `row.paymentId` (también en filas históricas ligadas sólo por `processorData`) o el Payment COMPLETED
   * no-REFUND con `Payment.terminalPaymentRequestId` (el índice único parcial garantiza a lo sumo uno). Un ganador
   * reembolsado después sigue siendo el ganador: la fila conserva su `paymentId`.
   */
  async arbitrarRegistroDeSolicitud(
    tx: Prisma.TransactionClient,
    input: {
      requestId: string
      venueId: string
      attemptKey: string | null
      targetOrderId: string | null
      authenticatedSerial: string | null
    },
  ): Promise<ArbitrajeDeRegistro> {
    await tx.$queryRaw`SELECT "id" FROM "TerminalPaymentRequest" /* arbitraje */ WHERE "requestId" = ${input.requestId} AND "venueId" = ${input.venueId} FOR UPDATE`
    const row = await tx.terminalPaymentRequest.findFirst({
      where: { requestId: input.requestId, venueId: input.venueId },
      select: {
        id: true,
        requestId: true,
        status: true,
        orderId: true,
        terminalId: true,
        paymentId: true,
        amountCents: true,
        tipCents: true,
      },
    })
    if (!row) return { kind: 'NO_REQUEST' }
    const rechazo = (reason: Extract<ArbitrajeDeRegistro, { kind: 'INVALID_ASSOCIATION' }>['reason']): ArbitrajeDeRegistro => {
      logger.error(
        '🚨 [TerminalPayment] Registro con una solicitud que NO le corresponde — se registra como cobro normal, sin ligar ni tocar al ganador',
        {
          requestId: input.requestId,
          venueId: input.venueId,
          reason,
          requestTerminalId: row.terminalId,
          authenticatedSerial: input.authenticatedSerial,
          requestOrderId: row.orderId,
          targetOrderId: input.targetOrderId,
          attemptKey: input.attemptKey,
        },
      )
      return { kind: 'INVALID_ASSOCIATION', reason }
    }
    if (!input.authenticatedSerial) return rechazo('NO_TERMINAL_IDENTITY')
    if (normalizeTerminalId(input.authenticatedSerial) !== normalizeTerminalId(row.terminalId)) return rechazo('TERMINAL_MISMATCH')
    if (input.targetOrderId && row.orderId && input.targetOrderId !== row.orderId) return rechazo('ORDER_MISMATCH')
    if (input.attemptKey) {
      const link = await tx.terminalPaymentAttemptLink.findUnique({ where: { attemptId: input.attemptKey }, select: { requestId: true } })
      if (link && link.requestId !== row.requestId) return rechazo('ATTEMPT_LINKED_ELSEWHERE')
    }
    const fila: FilaArbitrada = {
      id: row.id,
      requestId: row.requestId,
      status: row.status,
      orderId: row.orderId,
      amountCents: row.amountCents,
      tipCents: row.tipCents,
    }
    const seleccion = {
      id: true,
      orderId: true,
      idempotencyKey: true,
      processorData: true,
      terminalPaymentRequestId: true,
      terminal: { select: { serialNumber: true } },
    } as const
    // Codex R12-6: el puntero de la fila NO decide por sí solo. Un ganador histórico tiene que ser un cobro de ESTA
    // solicitud con el MISMO criterio que el cierre financiero (elegible, etiquetado con esta solicitud y cobrado en esta
    // terminal). Un puntero sin procedencia —o a un Payment que ya no existe en este venue— se ignora con 🚨 y bitácora,
    // y se cae a la columna del ganador (`Payment.terminalPaymentRequestId`, índice único parcial): así el cargo auténtico
    // liga la fila en vez de quedar como «segunda captura» de una venta ajena.
    let winner = row.paymentId
      ? await tx.payment.findFirst({
          where: { id: row.paymentId, venueId: input.venueId, ...whereElegibleComoCobroDeSolicitud(row, 'ganador') },
          select: seleccion,
        })
      : null
    let punteroIgnorado: { reason: string } | null = null
    if (row.paymentId) {
      const procedencia = winner ? procedenciaDelPagoDeSolicitud(winner, row, { fase: 'ganador' }) : null
      if (!procedencia?.acreditada) {
        punteroIgnorado = { reason: procedencia ? procedencia.reason : 'WINNER_MISSING' }
        winner = null
      }
    }
    if (!winner)
      winner = await tx.payment.findFirst({
        where: {
          venueId: input.venueId,
          terminalPaymentRequestId: row.requestId,
          ...(row.paymentId ? { id: { not: row.paymentId } } : {}),
          ...whereElegibleComoCobroDeSolicitud({ orderId: null }, 'ligar'),
        },
        select: seleccion,
      })
    if (punteroIgnorado && row.paymentId)
      this.punteroSinProcedencia(
        {
          requestId: row.requestId,
          venueId: input.venueId,
          ignoredPaymentId: row.paymentId,
          reason: punteroIgnorado.reason,
          origen: 'arbitraje',
        },
        // Si este intento va a ser el ganador, el cierre reemplaza el puntero y deja la bitácora; si no, nadie más lo hará.
        winner !== null,
      )
    if (!winner) return { kind: 'WINNER', row: fila }
    if (input.attemptKey && winner.idempotencyKey === input.attemptKey) return { kind: 'RETRY_OF_WINNER', winnerPaymentId: winner.id }
    return {
      kind: 'SECOND_CAPTURE',
      winnerPaymentId: winner.id,
      winnerOrderId: winner.orderId,
      winnerIdempotencyKey: winner.idempotencyKey,
      row: fila,
    }
  }

  /**
   * Codex R12-6: la fila apunta a un Payment que NO es un cobro acreditado de esta solicitud (fila histórica contaminada
   * por un resultado no-success del socket, o un ganador que ya no existe en este venue). Se deja rastro en el log (🚨) y en
   * la bitácora — fuera de la transacción del llamador, best-effort — y el llamador sigue como si no hubiera puntero.
   */
  private punteroSinProcedencia(
    ctx: {
      requestId: string
      venueId: string
      ignoredPaymentId: string
      reason: string
      origen: 'arbitraje' | 'cierre'
    },
    /** UNA entrada de bitácora por puntero ignorado: la escribe quien lo REEMPLAZA (el cierre), o el árbitro cuando nadie lo va a reemplazar. */
    bitacora: boolean,
  ) {
    logger.error('🚨 [TerminalPayment] The row points at a winner that is NOT an accredited charge of this request — pointer ignored', ctx)
    if (!bitacora) return
    void logAction({
      action: 'TERMINAL_PAYMENT_UNACCREDITED_WINNER_IGNORED',
      entity: 'TerminalPaymentRequest',
      entityId: ctx.requestId,
      venueId: ctx.venueId,
      data: {
        requestId: ctx.requestId,
        ignoredPaymentId: ctx.ignoredPaymentId,
        reason: ctx.reason,
        origen: ctx.origen,
        resolution:
          'El puntero no era un cobro acreditado de esta solicitud y se ignoró; el cargo auténtico liga la fila. Revisa por qué la fila apuntaba ahí.',
      },
    })
  }

  /**
   * Cierra la fila POS→terminal con un Payment REGISTRADO — la verdad de que el dinero se movió, que gana a
   * cualquier cancel/fail/timeout previo (reconcilia cualquier fila no ligada a COMPLETED para que el estado nunca
   * diga «cancelado» de un cobro que sí cayó, que es lo que invita al cajero a volver a cobrar). Camino ROBUSTO
   * (sobrevive a la caída del socket / reinicio): cuando la TPV manda `terminalPaymentRequestId` (= el requestId
   * del POS), un Payment registrado liga la fila; las TPV viejas no lo mandan → cierran por socket o por el vigía.
   * Best-effort: nunca lanza (no puede revertir una escritura real de dinero).
   *
   * S0 (checkpoint 1 del webhook, 13-sep-2026): DEVUELVE lo que hizo — «no lanzó» ≠ ligó (Codex). Escribe
   * `Payment.terminalPaymentRequestId` (la columna del ganador, con su índice único parcial) sólo si el CAS sobre la
   * fila ganó, y PRIMERO la fila, DESPUÉS el Payment: al revés, el perdedor de una carrera estampaba su Payment con
   * la columna y el índice reventaba DENTRO de la transacción del registrador, que en Postgres queda abortada — el
   * dinero del perdedor no se registraba. Y una fila ya COMPLETED pero SIN `paymentId` (cerrada por el socket antes
   * de que llegara el registro) SÍ liga: antes salía en falso y dejaba al primer registro sin vínculo, y al segundo
   * sin nadie que le dijera que era el segundo. Una fila YA ligada nunca cambia de ganador (idempotente).
   */
  async closeRowFromPaymentTx(
    tx: Prisma.TransactionClient,
    requestId: string,
    paymentId: string,
    venueId: string,
    reported?: { amountCents: number; tipCents: number },
    source: 'REST' | 'SOCKET' = 'REST',
    /**
     * Serial AUTENTICADO del aparato que registró el cobro: `paymentData.deviceSerialNumber`, que el
     * controlador inyecta desde `authContext.terminalSerialNumber` (el esquema del registro de cobro no
     * lo acepta del cuerpo). Es la procedencia cuando la FK `Payment.terminal` no resolvió.
     */
    capturedBySerial?: string | null,
    /** S8: quién cerró. Se escribe UNA vez, junto con `paymentId`, y conserva al ganador original. */
    closedVia: 'terminal' | 'webhook' = 'terminal',
    /**
     * Codex r3 (P1-N2): los BARRIDOS cierran por aquí (antes por un `updateMany` propio que no etiquetaba al Payment). Una fila
     * en vuelo pero VENCIDA (el POS ya recibió su timeout) se marca `lateResult` aunque `reopened` sea falso — es lo que el
     * barrido de vencidas escribía. No toca `alarmed` (una vencida en vuelo no es un cierre pisado).
     */
    opciones: { lateResult?: boolean } = {},
  ): Promise<CloseRowOutcome> {
    try {
      // P1-5 (Codex): el MISMO orden de candados que el registrador — la SOLICITUD antes que el Payment — también
      // cuando se llega desde el socket. (Payment → Request) contra (Request → Payment) es un interbloqueo.
      await tx.$queryRaw`SELECT "id" FROM "TerminalPaymentRequest" WHERE "requestId" = ${requestId} AND "venueId" = ${venueId} FOR UPDATE`
      const before = await tx.terminalPaymentRequest.findFirst({
        where: { requestId, venueId },
        select: {
          id: true,
          status: true,
          amountCents: true,
          tipCents: true,
          orderId: true,
          terminalId: true,
          paymentId: true,
          failureCode: true,
          updatedAt: true,
          resultJson: true,
        },
      })
      if (!before) return { bound: false, reason: 'NO_REQUEST' }
      const solicitud = { requestId, orderId: before.orderId, terminalId: before.terminalId }
      const seleccionDeProcedencia = {
        processorData: true,
        amount: true,
        tipAmount: true,
        source: true,
        orderId: true,
        terminalPaymentRequestId: true,
        terminal: { select: { serialNumber: true } },
      } as const
      // Codex R12-6: «ya ligada» sólo si el puntero es un cobro ACREDITADO de esta solicitud (el mismo criterio que el
      // árbitro). Un puntero sin procedencia (una fila histórica contaminada por un resultado no-success del socket) no
      // puede excluir al cargo auténtico: se reemplaza EXACTAMENTE ese puntero (CAS sobre su valor), con 🚨 y bitácora.
      // Certificación de 2442818d (controlador): «ya ligada» es «ya CERRADA con este Payment» (COMPLETED + el mismo puntero).
      // Una fila NO COMPLETED que ya apunta a este mismo Payment es un puntero SIN cierre (un cierre que escribió el ganador y
      // no terminó, `closedVia` nulo): este cierre lo TERMINA — pasa por las mismas comprobaciones que un candidato nuevo
      // (elegibilidad, reclamaciones ajenas, procedencia y atribución física), etiqueta al Payment si no lo estaba, escribe
      // `closedVia` y devuelve `bound: true` con `reopened`/`alarmed` como cualquier otro cierre. Antes salía `ALREADY_BOUND`,
      // el barrido la contaba como cerrada y la fila se quedaba UNKNOWN para siempre (regresión de Codex r3, P1-N2).
      const punteroPropioSinCierre = before.paymentId === paymentId && before.status !== TerminalPaymentRequestStatus.COMPLETED
      if (before.paymentId === paymentId && !punteroPropioSinCierre) return { bound: false, reason: 'ALREADY_BOUND' }
      let punteroAReemplazar: string | null = null
      if (before.paymentId && !punteroPropioSinCierre) {
        const actual = await tx.payment.findFirst({
          where: { id: before.paymentId, venueId, ...whereElegibleComoCobroDeSolicitud(before, 'ganador') },
          select: seleccionDeProcedencia,
        })
        const procedencia = actual ? procedenciaDelPagoDeSolicitud(actual, solicitud, { fase: 'ganador' }) : null
        if (procedencia?.acreditada) return { bound: false, reason: 'ALREADY_BOUND' }
        this.punteroSinProcedencia(
          {
            requestId,
            venueId,
            ignoredPaymentId: before.paymentId,
            reason: procedencia ? procedencia.reason : 'WINNER_MISSING',
            origen: 'cierre',
          },
          true,
        )
        punteroAReemplazar = before.paymentId
      }

      // Concurrent callbacks cannot bind the same Payment to two requests.
      await tx.$queryRaw`SELECT "id" FROM "Payment" WHERE "id" = ${paymentId} AND "venueId" = ${venueId} FOR UPDATE`
      const payment = await tx.payment.findFirst({
        where: { id: paymentId, venueId, ...whereElegibleComoCobroDeSolicitud(before, 'ligar') },
        select: seleccionDeProcedencia,
      })
      if (!payment) return { bound: false, reason: 'PAYMENT_NOT_ELIGIBLE' }
      // Codex R13-7: una reclamación de OTRA solicitud sobre este Payment sólo veta el cierre si está ACREDITADA por el mismo
      // criterio (elegible para ella, etiquetado con ella y cobrado en su terminal). Un puntero sin procedencia es un ALIAS
      // contaminado: se registra y se resuelve (CAS sobre su valor), y el cargo auténtico sigue cerrando ESTA solicitud.
      const ajenas = await this.reclamacionesAjenas(tx, { paymentId, venueId, requestId, origen: 'cierre' }, payment)
      if (ajenas.vetada) return { bound: false, reason: 'PAYMENT_BOUND_ELSEWHERE' }
      // El MISMO criterio de procedencia que el árbitro (`procedenciaDelPagoDeSolicitud`, fase «ligar»): la etiqueta de
      // OTRA solicitud rechaza; la de ésta la escribe este mismo cierre más abajo.
      const procedencia = procedenciaDelPagoDeSolicitud(payment, solicitud, { fase: 'ligar', capturedBySerial })
      if (!procedencia.acreditada && procedencia.reason === 'PAYMENT_TAGGED_FOR_ANOTHER_REQUEST') {
        logger.error('[TerminalPayment] Refused to bind one payment to a different request', { requestId, paymentId, venueId })
        return { bound: false, reason: 'PAYMENT_TAGGED_FOR_ANOTHER_REQUEST' }
      }
      // 🔴 ATRIBUCIÓN FÍSICA, en CUALQUIER origen. La estrictez de abajo estaba condicionada a
      // `source === 'SOCKET'`, y las dos llamadas reales (`payment.tpv.service.ts`, orden y venta rápida)
      // entran por el valor por DEFECTO, que es REST: un Payment cobrado en OTRO aparato cerraba
      // esta solicitud, liberaba el slot de una terminal que quizá seguía ejecutando el suyo y daba
      // por cobrado un importe que no salió de ahí. El Payment NO se toca ni se le estampa la
      // etiqueta: sólo se le niega cerrar ESTA petición.
      //
      // 🔑 De dónde sale la identidad, en orden: la `Terminal` ligada al Payment (resuelta al crearlo
      // desde el serial del token), el serial AUTENTICADO que pasa el llamador, y el serial que quedó
      // persistido en `processorData` (respaldo para recuperaciones posteriores). Todo token de TPV
      // lleva `terminalSerialNumber` —el login exige una `Terminal`—, así que un cierre SIN ninguna
      // de las tres no es un cliente viejo: es una llamada sin procedencia, y NO cierra (auditoría del
      // 10-sep: «la ausencia no prueba que el Payment sea del aparato reservado»). El Payment se
      // conserva y la fila queda para la recuperación.
      if (!procedencia.acreditada) {
        if (procedencia.reason === 'NO_TERMINAL_IDENTITY') {
          logger.error('🚨 [Terminal-payment] Refused to close a request: the Payment carries no accredited terminal identity', {
            requestId,
            paymentId,
            venueId,
            requestTerminalId: before.terminalId,
            source,
          })
          return { bound: false, reason: 'NO_TERMINAL_IDENTITY' }
        }
        logger.error('🚨 [Terminal-payment] Refused to close a request with a Payment captured by another terminal', {
          requestId,
          paymentId,
          venueId,
          requestTerminalId: before.terminalId,
          reason: procedencia.reason,
        })
        return { bound: false, reason: 'TERMINAL_MISMATCH' }
      }
      const { serial: serialDelPago, serialPersistido, metadata } = procedencia
      if (
        source === 'SOCKET' &&
        (metadata.terminalPaymentRequestId !== requestId ||
          payment.source !== 'TPV' ||
          !payment.terminal?.serialNumber ||
          normalizeTerminalId(payment.terminal.serialNumber) !== normalizeTerminalId(before.terminalId))
      )
        return { bound: false, reason: 'SOCKET_ATTRIBUTION_MISMATCH' }
      reported ??= { amountCents: Number(payment.amount.mul(100)), tipCents: Number(payment.tipAmount.mul(100)) }

      // `lateResult` = this row had already been closed/timed-out when the money truth
      // arrived (reopened), vs a normal in-flight close. Una fila COMPLETED sin `paymentId` la cerró la TERMINAL con
      // éxito antes de que llegara el registro (la secuencia normal de AngelPay): ligarla no es reabrirla.
      const cerradaConExitoSinPago = before.status === TerminalPaymentRequestStatus.COMPLETED
      const reopened = !IN_FLIGHT.includes(before.status) && !cerradaConExitoSinPago
      // La MISMA regla que aplica el barrido de recuperación, en un solo sitio.
      const descuadre = contratoDescuadrado(before, reported)
      const requested = descuadre?.requested
      const reportedContract = descuadre?.reported
      const contractMismatch = descuadre !== null

      // PRIMERO la fila: el CAS es «todavía sin ganador» (`paymentId: null`), no «todavía no COMPLETED» — o, Codex R12-6,
      // «todavía con el puntero sin procedencia que se va a reemplazar» (nunca un ganador acreditado escrito en medio) — o,
      // para el puntero PROPIO sin cierre, «sin ganador o con ESTE mismo» (`paymentId IN (NULL, paymentId)`), acotado a la fila
      // leída bajo el candado.
      const ganada = await tx.terminalPaymentRequest.updateMany({
        where: punteroPropioSinCierre
          ? { id: before.id, requestId, venueId, OR: [{ paymentId: null }, { paymentId }] }
          : { requestId, venueId, paymentId: punteroAReemplazar },
        data: {
          status: TerminalPaymentRequestStatus.COMPLETED,
          paymentId,
          closedVia,
          lateResult: reopened || !!opciones.lateResult,
          cancelDisposition: null,
          resultJson: { requestId, status: 'success', paymentId },
          ...(contractMismatch
            ? {
                failureCode: 'CONTRACT_MISMATCH',
                resultJson: {
                  requestId,
                  status: 'success',
                  paymentId,
                  reconciliationRequired: true,
                  requested,
                  reported: reportedContract,
                },
              }
            : {}),
        },
      })
      if (ganada.count !== 1) return { bound: false, reason: 'ALREADY_BOUND' }

      // DESPUÉS el Payment: la columna del ganador y la procedencia, en la misma transacción que la fila.
      await tx.payment.updateMany({
        where: { id: paymentId, venueId },
        data: {
          terminalPaymentRequestId: requestId,
          processorData: {
            ...metadata,
            terminalPaymentRequestId: requestId,
            // La procedencia se CONSERVA aunque la FK no haya resuelto: es lo que permite a la
            // recuperación acreditar este Payment después.
            ...(serialPersistido ? {} : { deviceSerialNumber: serialDelPago }),
          } as Prisma.InputJsonObject,
        },
      })

      if (contractMismatch) {
        logger.error('🚨 [Terminal-payment contract mismatch] Payment was recorded with values different from the POS request', {
          requestId,
          paymentId,
          venueId,
          requested,
          reported: reportedContract,
        })
      }

      // Money landed on a row that was NOT in flight (o sobre un cancel que perdió la carrera):
      // el cobro pasó A PESAR de que aquí ya lo dábamos por cerrado, y una persona tiene que
      // enterarse. 🚨 = the stable Better Stack token.
      //
      // 🔴 La condición cuelga de `reopened` (= NO estaba en vuelo), no de una lista escrita a
      // mano: ésa se quedó corta y dejó MUDOS a `TIMED_OUT` y `UNKNOWN` (auditoría 12-sep).
      // `TIMED_OUT` es justo donde más duele — una fila soltada por TIEMPO liberó la ranura por
      // POLÍTICA y sin evidencia de que no se cobró, así que un Payment posterior es el caso
      // con más probabilidad de ser un DOBLE COBRO, y era el único que se cerraba en silencio.
      // Colgarlo de `reopened` lo vuelve exhaustivo por construcción: un estado nuevo del enum
      // queda cubierto salvo que alguien lo declare explícitamente en IN_FLIGHT.
      const alarmed = reopened || before.status === TerminalPaymentRequestStatus.CANCEL_REQUESTED
      if (alarmed) {
        logger.error(
          `🚨 [Terminal-payment] Payment recorded for an already-${before.status} request — reconciled to COMPLETED (money moved despite cancel/close/release)`,
          {
            requestId,
            paymentId,
            venueId,
            priorStatus: before.status,
            closedVia,
          },
        )
      }
      let lateAfterWindow:
        | { otherCardPaymentsOnOrderAfterRelease: number | null; previousFailureCode: string; releasedAt: string }
        | undefined
      // Codex S1 r1 #3: también si la liberada se RE-RETUVO (marcador) antes de que su Payment se pudiera crear: sigue siendo un
      // aprobado tardío sobre un «no cobrado» (el sobre conserva `releasedAfterWindow`) y el dueño tiene que enterarse.
      const reRetenidaTrasLiberar =
        (MARCADORES_DE_RETENCION_DE_LA_VENTANA as readonly string[]).includes(before.failureCode ?? '') &&
        instanteDeLiberacionPorVentana(before.resultJson) !== null
      if (before.failureCode && (CODIGOS_DE_LIBERACION_REVERSIBLE.includes(before.failureCode) || reRetenidaTrasLiberar)) {
        // La ventana —o, desde la ronda 2 (17-sep, hermano), el CAJERO con su declaración «no se presentó tarjeta»— liberó esta
        // venta y el banco la aprobó DESPUÉS: el caso que la liberación acota pero no elimina (riesgo aceptado por el founder el
        // 16-sep: se ACOTA y se DETECTA). Las dos liberaciones disparan la MISMA detección.
        // Cuenta los cobros con tarjeta que la orden recibió DESDE la liberación hasta ahora: es «otros cobros registrados
        // hasta este momento», no una prueba de doble cobro — puede haber abonos parciales legítimos; quien lo revisa decide.
        // El instante de la liberación es el que la propia liberación dejó escrito (`releasedAfterWindow.releasedAt` de la
        // ventana, `operatorResolution.acceptedAt` de la declaración), leído bajo el candado ANTES de reabrir; `before.updatedAt`
        // sólo de respaldo — el toque best-effort del ingreso sin candado (angelpay-webhook) puede haberlo movido DESPUÉS de
        // liberar, y un recobro anterior a ese toque se quedaría sin contar.
        // Reembolsos fuera, NULL-seguro sobre `Payment.type` (`COBRO_CON_TARJETA_SIN_REEMBOLSO`).
        const porCajero = before.failureCode === 'OPERATOR_RECONCILED_NO_CHARGE'
        const liberadaEn =
          (porCajero ? instanteDeDeclaracion(before.resultJson) : instanteDeLiberacionPorVentana(before.resultJson)) ?? before.updatedAt
        const otros = before.orderId
          ? await tx.payment.count({
              where: {
                ...COBRO_CON_TARJETA_SIN_REEMBOLSO,
                venueId,
                orderId: before.orderId,
                id: { not: paymentId },
                createdAt: { gt: liberadaEn },
              },
            })
          : null
        lateAfterWindow = {
          otherCardPaymentsOnOrderAfterRelease: otros,
          previousFailureCode: before.failureCode,
          releasedAt: liberadaEn.toISOString(),
        }
        logger.error(
          porCajero
            ? '🚨 [Terminal-payment late approval after window] The bank approved a charge the cashier had declared as not presented'
            : '🚨 [Terminal-payment late approval after window] The bank approved a charge the window had released',
          {
            requestId,
            paymentId,
            venueId,
            orderId: before.orderId,
            terminalId: before.terminalId,
            otherCardPaymentsOnOrderAfterRelease: otros,
            previousFailureCode: before.failureCode,
            closedVia,
          },
        )
        // Asiento DENTRO de la transacción y sólo en la rama ganadora: una reapertura = un asiento (replays y callbacks
        // concurrentes pierden el CAS y no llegan aquí). `tx.activityLog.create` directo: `logAction` abre su propia conexión.
        await tx.activityLog.create({
          data: {
            action: 'TERMINAL_PAYMENT_LATE_APPROVAL_AFTER_WINDOW',
            entity: 'TerminalPaymentRequest',
            entityId: before.id,
            venueId,
            data: {
              requestId,
              paymentId,
              orderId: before.orderId,
              terminalId: before.terminalId,
              otherCardPaymentsOnOrderAfterRelease: otros,
              // Cuál de las dos liberaciones fue (la ventana o la declaración del cajero).
              previousFailureCode: before.failureCode,
              releasedAt: liberadaEn.toISOString(),
              closedVia,
            },
          },
        })
      }
      // `alarmed` viaja en el desenlace para que quien cierra por WEBHOOK deje bitácora con la MISMA condición (S8), no con otra lista.
      return {
        bound: true,
        reopened,
        contractMismatch,
        previousStatus: before.status,
        alarmed,
        ...(lateAfterWindow ? { lateAfterWindow } : {}),
      }
    } catch (err) {
      logger.error(`❌ [TerminalPayment] closeRowFromPaymentTx failed (non-fatal)`, {
        requestId,
        paymentId,
        error: err instanceof Error ? err.message : String(err),
      })
      return { bound: false, reason: 'ERROR' }
    }
  }

  /**
   * True when the order has a terminal charge that could still move money.
   * A requested cancellation is only an intent, not a confirmed financial result.
   * Used to block cancelOrder:
   * cancelling the order under one of these lets the charge land on a
   * CANCELLED order (recorded & settled, but excluded from reports).
   *
   */
  async hasChargeBlockingOrderCancel(venueId: string, orderId: string, client: Prisma.TransactionClient = prisma): Promise<boolean> {
    return (await this.findChargeBlockingOrderCancel(venueId, orderId, client)) !== null
  }

  /** El cobro que impide cancelar la orden (el más reciente), o `null`. Con `client` corre dentro de la transacción del llamador. */
  async findChargeBlockingOrderCancel(
    venueId: string,
    orderId: string,
    client: Prisma.TransactionClient = prisma,
  ): Promise<{ requestId: string } | null> {
    return client.terminalPaymentRequest.findFirst({
      where: {
        venueId,
        orderId,
        // 🔴 Estricto SIEMPRE: ver el bloqueador de orden de la admisión. Cancelar la orden es la otra forma de
        // eludir la protección del cobro incierto, así que comparte su régimen.
        ...UNRESOLVED_FINANCIAL_OUTCOME,
      },
      select: { requestId: true },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    })
  }

  /** Read a request's current status (mobile status endpoint + MCP tool). */
  async getPaymentStatus(requestId: string, venueId: string): Promise<TerminalPaymentStatus | null> {
    let row = await prisma.terminalPaymentRequest.findFirst({ where: { requestId, venueId } })
    if (!row) return null
    // Cobro simple · S1 (Review Focus 2): sin temporizador (publicación, reinicio), la primera lectura cierra la fila vencida.
    if (await this.cerrarSiVencio(row)) row = (await prisma.terminalPaymentRequest.findFirst({ where: { requestId, venueId } })) ?? row
    return proyectarEstado(row)
  }

  /**
   * Watchdog sweep: reconcile stale active rows. Runs every ~30s + at boot.
   * - stale in-flight (past expiresAt) or CANCEL_REQUESTED past a short grace:
   *   if a Payment exists for the order → COMPLETED (late); else → UNKNOWN
   *   (HOLD the slot, never free blind) and alert. Returns a small summary.
   * The entry read is retry-wrapped per .claude/rules/cron-jobs.md.
   */
  async reconcileStaleRequests(now: Date = new Date()): Promise<{ completed: number; unknown: number; cancelled: number }> {
    // 🔴 Cobro simple · S1: el cancel del POS sin respuesta de la terminal en 10 s entra a «sin respuesta». Si la terminal contestó
    // «sigo cobrando» (ACTIVE: una TPV 2.16/2.20 lo dice también con la pantalla muerta), se tolera 30 s desde el PRIMER cancel.
    const sinRespuestaAlCancel = new Date(now.getTime() - sinRespuestaMs())
    const topeSigo = new Date(now.getTime() - TOPE_SIGO_TRAS_CANCEL_MS)
    const sinActive = { OR: [{ cancelDisposition: null }, { cancelDisposition: { not: 'ACTIVE' } }] }
    const stale = await retry(
      () =>
        prisma.terminalPaymentRequest.findMany({
          where: {
            status: { in: IN_FLIGHT },
            OR: [
              { expiresAt: { lt: now } },
              {
                status: TerminalPaymentRequestStatus.CANCEL_REQUESTED,
                AND: [
                  sinActive,
                  {
                    OR: [
                      { cancelRequestedAt: { lt: sinRespuestaAlCancel } },
                      { cancelRequestedAt: null, updatedAt: { lt: sinRespuestaAlCancel } },
                    ],
                  },
                ],
              },
              {
                status: TerminalPaymentRequestStatus.CANCEL_REQUESTED,
                cancelDisposition: 'ACTIVE',
                OR: [{ cancelRequestedAt: { lt: topeSigo } }, { cancelRequestedAt: null, updatedAt: { lt: topeSigo } }],
              },
            ],
          },
          take: 200,
        }),
      { retries: 3, shouldRetry: shouldRetryDbConnectionError, context: 'terminal-payment-watchdog:findStale' },
    )

    let completed = 0
    let unknown = 0
    const cancelled = 0

    for (const row of stale) {
      // Reconcile only an exact request reference; other payments on the sale prove nothing.
      const payment = await this.findReconcilablePayment(row)

      if (payment) {
        // Codex r3 (P1-N2): por el cierre COMÚN, nunca por un `updateMany` propio. `closeRowFromPaymentTx` ETIQUETA al Payment
        // como ganador (columna + `processorData`), corre la procedencia de la fase «ganador» sobre un puntero previo, marca el
        // descuadre (CONTRACT_MISMATCH + su 🚨, el mismo token que el cierre en la transacción del pago) y respeta un ganador
        // ajeno. Un ganador sin etiqueta —lo que escribía el `updateMany`— hacía que el S0 del siguiente intento lo descartara
        // (`NOT_TAGGED_FOR_THIS_REQUEST`) y tratara la segunda captura como venta normal. `lateResult`: el POS ya recibió su
        // timeout (la fila está vencida).
        const cierre = await prisma.$transaction(tx =>
          this.closeRowFromPaymentTx(tx, row.requestId, payment.id, row.venueId, undefined, 'REST', undefined, 'terminal', {
            lateResult: true,
          }),
        )
        // `ALREADY_BOUND` = otro camino la cerró con este mismo Payment: cuenta como cerrada, sin avisos propios.
        if (cierre.bound || cierre.reason === 'ALREADY_BOUND') completed += 1
        // Codex r4 (P2-N4): si entre la lectura del barrido y este cierre la ventana la liberó y el banco aprobó después, el
        // cierre común reabrió con `lateAfterWindow` — y la fila ya no volverá a entrar al barrido de 30 min que manda ese
        // correo: se avisa aquí, tras el commit (sin `lateAfterWindow` no hace nada).
        avisarAprobacionTardiaTrasVentana(cierre, {
          requestId: row.requestId,
          venueId: row.venueId,
          paymentId: payment.id,
          terminalId: row.terminalId,
          orderId: row.orderId,
        })
        // Ronda 2 (P1): la misma carrera, cuando el cierre NO liga — la fila se liberó (ventana o cajero) entre la lectura y el
        // cierre con un Payment ligado que no se puede ligar: se re-retiene en vez de quedar en «puedes volver a cobrar».
        if (!cierre.bound && cierre.reason !== 'ALREADY_BOUND') {
          await this.retenerSolicitudLiberadaPorPagoSinLigar({
            requestId: row.requestId,
            venueId: row.venueId,
            paymentId: payment.id,
            origen: 'BARRIDO_VENCIDAS',
          })
        }
        // 🔴 El MISMO evento de dinero se descubre por dos rutas y sólo una avisaba:
        // closeRowFromPaymentTx dispara el 🚨 cuando la fila venía cancelada, y esta no
        // disparaba nada. Si el hallazgo llegaba por aquí, nadie se enteraba de que el
        // cajero canceló y el dinero se fue igual.
        //
        // No se puede prevenir en la caja: medido en esta base, el registro tardío llega
        // entre 65 s y 3 HORAS después del cobro. Retener la venta ese tiempo sería mucho
        // peor que el problema — dejaría un fantasma bloqueando cada venta cancelada
        // durante toda una tarde. Si no se puede prevenir, lo mínimo es que un humano se
        // entere y pueda devolver el dinero.
        //
        // 🚨 token estable que machea la regla de Better Stack — NO renombrar.
        if (cierre.bound && row.status === TerminalPaymentRequestStatus.CANCEL_REQUESTED) {
          logger.error(
            `🚨 [Terminal-payment watchdog] Payment recorded for an already-${row.status} request — reconciled to COMPLETED (money moved despite cancel)`,
            { requestId: row.requestId, paymentId: payment.id, priorStatus: row.status },
          )
        }
        continue
      }

      // 🔴 Cobro simple · S1: sin `Payment` ⇒ «sin respuesta» (el cancel otra vez a la terminal) y a los 10 s «no cobrado» solo. Antes
      // quedaba UNKNOWN reteniendo la terminal y la venta, con correo a operaciones y una persona que declarara.
      // Codex S1 r1 #7: sin `ahora` (el reloj empieza al escribir, no al arrancar el barrido) y respetando un «sigo cobrando» que la
      // terminal haya contestado mientras tanto, dentro de sus 30 s desde el cancel.
      const entro = await this.entrarSinRespuestaYProgramar(row.requestId, row.venueId, 'NO_RESPONSE', {
        terminalId: row.terminalId,
        failureCode: 'TIMED_OUT',
        emitirCancel: true,
        respetarActiveHasta: topeSigo,
      })
      if (entro) unknown += 1
    }

    if (completed || unknown || cancelled) {
      logger.info(`🧹 [Terminal-payment watchdog] reconciled`, { completed, unknown, cancelled, scanned: stale.length })
    }
    return { completed, unknown, cancelled }
  }

  /** Exact recorded request identity, completed card payment, and single ownership. */
  private async findReconcilablePayment(row: {
    id: string
    requestId: string
    orderId: string | null
    venueId: string
    terminalId: string
    createdAt: Date
  }): Promise<{ id: string; amount: Prisma.Decimal; tipAmount: Prisma.Decimal } | null> {
    // Codex r2 (P2-N1): también el Payment ligado SÓLO por la llave del intento (`idempotencyKey` = `attemptId` de un vínculo de
    // la solicitud), sin etiqueta y sin webhook — es la identidad que `sinPagoLigadoSql` veta en el CAS de la ventana, así que
    // tiene que poder conciliarse por aquí (con la misma atribución física y las mismas reclamaciones ajenas). No reembolso,
    // NULL-seguro sobre `type`; la rama etiquetada conserva su filtro de siempre.
    const attemptIds = (
      await prisma.terminalPaymentAttemptLink.findMany({
        where: { requestId: row.requestId, venueId: row.venueId },
        select: { attemptId: true },
      })
    ).map(l => l.attemptId)
    const candidate = await prisma.payment.findFirst({
      where: {
        ...(row.orderId ? { orderId: row.orderId } : {}),
        venueId: row.venueId,
        status: TransactionStatus.COMPLETED,
        method: { in: [PaymentMethod.CREDIT_CARD, PaymentMethod.DEBIT_CARD] },
        OR: [
          { processorData: { path: ['terminalPaymentRequestId'], equals: row.requestId } },
          ...(attemptIds.length
            ? [{ idempotencyKey: { in: attemptIds }, OR: [{ type: null }, { type: { not: PaymentType.REFUND } }] }]
            : []),
        ],
      },
      select: {
        id: true,
        source: true,
        amount: true,
        tipAmount: true,
        orderId: true,
        processorData: true,
        terminalPaymentRequestId: true,
        terminal: { select: { serialNumber: true } },
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    })
    if (!candidate) return null
    // 🔴 La MISMA atribución física que exige el camino del socket (ver `closeRowFromPaymentTx`),
    // que la recuperación se saltaba por entrar como 'REST': un Payment con la etiqueta correcta
    // y del mismo venue puede haberse cobrado en OTRO aparato. Cerrar la petición con él libera
    // el slot de una terminal que quizá sigue ejecutando el suyo — y da por cobrado un importe
    // que no salió de ahí. El Payment NO se toca: sólo se le niega cerrar ESTA petición.
    const serialRespaldo =
      candidate.processorData && typeof candidate.processorData === 'object' && !Array.isArray(candidate.processorData)
        ? (candidate.processorData as Record<string, unknown>).deviceSerialNumber
        : undefined
    const serialAcreditado = candidate.terminal?.serialNumber ?? (typeof serialRespaldo === 'string' ? serialRespaldo : null)
    if (candidate.source !== 'TPV' || !serialAcreditado || normalizeTerminalId(serialAcreditado) !== normalizeTerminalId(row.terminalId)) {
      logger.warn('[TerminalPayment] Recovery refused a Payment attributed to another terminal/source', {
        requestId: row.requestId,
        venueId: row.venueId,
        expectedTerminalId: row.terminalId,
      })
      return null
    }
    // Codex R13-7: el barrido aplica el MISMO criterio que el cierre — sólo una reclamación ajena ACREDITADA descarta al candidato;
    // un alias contaminado se registra, se resuelve y el cargo auténtico cierra la fila.
    // Codex R14-4: la limpieza ESCRIBE (CAS por alias con NOWAIT + SAVEPOINT), así que corre en una transacción REAL y con el
    // MISMO orden de candados que el cierre — la solicitud propia, después el Payment, y las ajenas sólo sin esperar.
    const ajenas = await prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT "id" FROM "TerminalPaymentRequest" WHERE "id" = ${row.id} FOR UPDATE`
      await tx.$queryRaw`SELECT "id" FROM "Payment" WHERE "id" = ${candidate.id} AND "venueId" = ${row.venueId} FOR UPDATE`
      return this.reclamacionesAjenas(
        tx,
        { paymentId: candidate.id, venueId: row.venueId, requestId: row.requestId, origen: 'barrido' },
        candidate,
      )
    })
    return ajenas.vetada ? null : candidate
  }

  /**
   * Codex R14-4: una fila UNKNOWN cuyo puntero NO es un cobro acreditado suyo — un alias que un cierre ajeno DIFIRIÓ (la fila
   * estaba tomada en ese instante) o una contaminación histórica — lo suelta en el barrido, aunque el cierre que lo difirió ya
   * haya terminado COMPLETED: el diferido queda recuperable por el propio barrido, no por una bitácora sin consumidor. Bajo el
   * candado de la fila (el primero del orden del cierre), releyendo el puntero y revalidando la procedencia antes del CAS. Un
   * puntero ACREDITADO (un cobro real suyo que todavía no cierra la fila) se conserva.
   */
  private async retirarAliasPropio(row: {
    id: string
    requestId: string
    orderId: string | null
    terminalId: string
    venueId: string
    paymentId: string | null
  }): Promise<boolean> {
    if (!row.paymentId) return false
    return prisma.$transaction(async tx => {
      const [vigente] = await tx.$queryRaw<{ paymentId: string | null }[]>`
        SELECT "paymentId" FROM "TerminalPaymentRequest" WHERE "id" = ${row.id} AND "status" = 'UNKNOWN' FOR UPDATE`
      if (!vigente?.paymentId) return false
      const pago = await tx.payment.findFirst({
        where: { id: vigente.paymentId, venueId: row.venueId, ...whereElegibleComoCobroDeSolicitud(row, 'ganador') },
        select: SELECCION_DE_PROCEDENCIA,
      })
      const procedencia = pago ? procedenciaDelPagoDeSolicitud(pago, row, { fase: 'ganador' }) : null
      if (procedencia?.acreditada) return false
      const retirado = await tx.terminalPaymentRequest.updateMany({
        where: { id: row.id, paymentId: vigente.paymentId },
        data: { paymentId: null },
      })
      if (retirado.count !== 1) return false
      const contexto = {
        requestId: row.requestId,
        paymentId: vigente.paymentId,
        venueId: row.venueId,
        reason: procedencia ? procedencia.reason : 'WINNER_MISSING',
        origen: 'barrido' as const,
      }
      logger.error('🚨 [TerminalPayment] UNKNOWN row pointed at a Payment WITHOUT provenance — stale alias retired by the sweep', contexto)
      void logAction({
        action: 'TERMINAL_PAYMENT_CONTAMINATED_ALIAS_RESOLVED',
        entity: 'TerminalPaymentRequest',
        entityId: row.requestId,
        venueId: row.venueId,
        data: {
          ...contexto,
          resolution:
            'La solicitud apuntaba a un Payment que no es un cobro acreditado suyo (alias diferido o contaminado); el barrido retiró ese puntero. Revisa por qué la fila apuntaba ahí.',
        },
      })
      return true
    })
  }

  /**
   * Codex R13-7: las reclamaciones de OTRAS solicitudes (del mismo venue) sobre un Payment que va a cerrar `requestId`. R12-6
   * corrigió «mi solicitud apunta a un Payment ajeno»; quedaba la inversa: «otra solicitud apunta a MI Payment», que vetaba el
   * cierre por MERA EXISTENCIA del puntero (`PAYMENT_BOUND_ELSEWHERE`), también en el barrido — una fila UNKNOWN contaminada por el
   * antiguo productor no-success podía dejar a la solicitud auténtica reteniendo la terminal con su cobro demostrado.
   *  · Una reclamación ACREDITADA por el criterio compartido (`procedenciaDelPagoDeSolicitud`, fase «ganador»: elegible para ESA
   *    solicitud —misma orden si la tiene—, etiquetado con ella y cobrado en su terminal) VETA: el dueño auténtico se conserva.
   *  · Un puntero sin procedencia es un ALIAS contaminado: 🚨, bitácora `TERMINAL_PAYMENT_CONTAMINATED_ALIAS_RESOLVED` y se
   *    retira EXACTAMENTE ese puntero (CAS sobre su valor) — nunca se sobrescribe una reclamación acreditada concurrente (si el
   *    valor ya cambió, el CAS no toca nada). Acotado: un Payment tiene una o dos reclamaciones; más es corrupción visible.
   */
  private async reclamacionesAjenas(
    db: Pick<Prisma.TransactionClient, 'terminalPaymentRequest' | '$queryRaw' | '$executeRaw'>,
    ctx: { paymentId: string; venueId: string; requestId: string; origen: 'cierre' | 'barrido' },
    pago: PagoConProcedencia & { orderId: string | null },
  ): Promise<{ vetada: true; por: string } | { vetada: false; aliasResueltos: number; aliasDiferidos: number }> {
    const otras = await db.terminalPaymentRequest.findMany({
      where: { paymentId: ctx.paymentId, venueId: ctx.venueId, requestId: { not: ctx.requestId } },
      select: { id: true, requestId: true, orderId: true, terminalId: true, status: true },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: 10,
    })
    let aliasResueltos = 0
    let aliasDiferidos = 0
    for (const otra of otras) {
      const elegible = !otra.orderId || pago.orderId === otra.orderId
      const procedencia = elegible ? procedenciaDelPagoDeSolicitud(pago, otra, { fase: 'ganador' }) : null
      if (procedencia?.acreditada) return { vetada: true, por: otra.requestId }
      const desenlace = await this.retirarAliasAjeno(db, ctx, pago, otra, procedencia ? procedencia.reason : 'ORDER_MISMATCH')
      if (desenlace === 'VETADA') return { vetada: true, por: otra.requestId }
      if (desenlace === 'RETIRADO') aliasResueltos++
      if (desenlace === 'DIFERIDO') aliasDiferidos++
    }
    return { vetada: false, aliasResueltos, aliasDiferidos }
  }

  /**
   * Codex R14-4: retira UN alias ajeno sin esperar jamás a otra solicitud. El cierre ya posee su solicitud y su Payment; esperar
   * aquí la fila de OTRA solicitud —que a su vez puede estar cerrando y esperando la nuestra— es la espera circular
   * (Q1→P2 / Q2→P1 con dos replays simultáneos). Por eso la fila ajena se toma con `FOR UPDATE NOWAIT` dentro de un SAVEPOINT:
   *  · tomada por otra transacción (55P03) ⇒ se revierte al savepoint (la transacción propia sigue sana) y el alias se DIFIERE
   *    con bitácora `TERMINAL_PAYMENT_CONTAMINATED_ALIAS_DEFERRED`; lo recupera el barrido (`retirarAliasPropio`) o el propio
   *    cierre de esa otra solicitud, que reemplaza su puntero sin procedencia;
   *  · cualquier otro error se propaga;
   *  · tomada ⇒ se RELEE el puntero bajo el candado (el `findMany` de arriba fue sin candado): si ya no apunta aquí, no hay nada
   *    que retirar; si sigue apuntando y ahora está ACREDITADA para ella, veta; si no, CAS exacto sobre su valor.
   */
  private async retirarAliasAjeno(
    db: Pick<Prisma.TransactionClient, 'terminalPaymentRequest' | '$queryRaw' | '$executeRaw'>,
    ctx: { paymentId: string; venueId: string; requestId: string; origen: 'cierre' | 'barrido' },
    pago: PagoConProcedencia & { orderId: string | null },
    otra: { id: string; requestId: string; status: TerminalPaymentRequestStatus },
    reason: string,
  ): Promise<'RETIRADO' | 'DIFERIDO' | 'VETADA' | 'SIN_CAMBIO'> {
    const base = {
      requestId: otra.requestId,
      paymentId: ctx.paymentId,
      authenticRequestId: ctx.requestId,
      venueId: ctx.venueId,
      origen: ctx.origen,
    }
    await db.$executeRaw`SAVEPOINT alias_ajeno`
    let vigente: { paymentId: string | null; orderId: string | null; terminalId: string; status: TerminalPaymentRequestStatus } | undefined
    try {
      ;[vigente] = await db.$queryRaw<NonNullable<typeof vigente>[]>`
        SELECT "paymentId", "orderId", "terminalId", "status" FROM "TerminalPaymentRequest" /* alias ajeno */ WHERE "id" = ${otra.id} FOR UPDATE NOWAIT`
    } catch (error) {
      if (!esFilaTomadaSinEsperar(error)) throw error
      await db.$executeRaw`ROLLBACK TO SAVEPOINT alias_ajeno`
      logger.error(
        '🚨 [TerminalPayment] Another request pointed at this Payment WITHOUT provenance — its row is held elsewhere: alias DEFERRED',
        {
          ...base,
          reason,
          priorStatus: otra.status,
        },
      )
      void logAction({
        action: 'TERMINAL_PAYMENT_CONTAMINATED_ALIAS_DEFERRED',
        entity: 'TerminalPaymentRequest',
        entityId: otra.requestId,
        venueId: ctx.venueId,
        data: {
          ...base,
          reason,
          priorStatus: otra.status,
          resolution:
            'La solicitud apuntaba a un Payment que no es un cobro acreditado suyo, pero su fila estaba tomada por otra transacción: no se esperó (evitaría una espera circular). El barrido o su propio cierre retiran el puntero.',
        },
      })
      return 'DIFERIDO'
    }
    await db.$executeRaw`RELEASE SAVEPOINT alias_ajeno`
    if (!vigente || vigente.paymentId !== ctx.paymentId) return 'SIN_CAMBIO'
    // Relectura: la fila pudo cambiar de orden/terminal/estado entre el `findMany` y el candado — se revalida con lo vigente.
    const elegibleAhora = !vigente.orderId || pago.orderId === vigente.orderId
    const procedenciaAhora = elegibleAhora
      ? procedenciaDelPagoDeSolicitud(
          pago,
          { requestId: otra.requestId, orderId: vigente.orderId, terminalId: vigente.terminalId },
          { fase: 'ganador' },
        )
      : null
    if (procedenciaAhora?.acreditada) return 'VETADA'
    const retirado = await db.terminalPaymentRequest.updateMany({
      where: { id: otra.id, paymentId: ctx.paymentId },
      data: { paymentId: null },
    })
    const contexto = {
      ...base,
      reason: procedenciaAhora ? procedenciaAhora.reason : 'ORDER_MISMATCH',
      priorStatus: vigente.status,
      retirado: retirado.count === 1,
    }
    logger.error('🚨 [TerminalPayment] Another request pointed at this Payment WITHOUT provenance — contaminated alias resolved', contexto)
    void logAction({
      action: 'TERMINAL_PAYMENT_CONTAMINATED_ALIAS_RESOLVED',
      entity: 'TerminalPaymentRequest',
      entityId: otra.requestId,
      venueId: ctx.venueId,
      data: {
        ...contexto,
        resolution:
          'La solicitud apuntaba a un Payment que no es un cobro acreditado suyo; se retiró ese puntero y el cargo cierra su solicitud auténtica. Revisa por qué la fila apuntaba ahí.',
      },
    })
    return retirado.count === 1 ? 'RETIRADO' : 'SIN_CAMBIO'
  }

  /**
   * Terminal row for a normalized lock key (serial with or without AVQD-, case-insensitive — the
   * serial rule of the heartbeat middleware). Deliberately NOT scoped by venue: `Terminal.serialNumber`
   * is globally unique and a terminal migrated to another venue still has to be recognised as "back",
   * or its old venue's UNKNOWN row would hold the global slot forever (the incident, again).
   */
  private async findTerminalForRow(row: { terminalId: string }): Promise<{ id: string; lastHeartbeat: Date | null } | null> {
    return prisma.terminal.findFirst({
      where: { OR: serialDeLaFila(row.terminalId) },
      select: { id: true, lastHeartbeat: true },
    })
  }

  /**
   * A8 (founder 21-oct, D2 → «A»): las cuentas con las que PUDO cobrar la terminal de la fila — las dos ramas del universo con que se
   * alimenta a la terminal (`getVisibleMerchants`):
   *  · EXACTA — la terminal tiene `assignedMerchantIds`: TODAS las asignadas, SIN filtrar `active` (fix round 1 de la revisión de A8,
   *    Minor 1). Una cuenta desactivada poco antes del cobro sigue en la caché de la TPV y pudo cobrar: entra al conjunto y
   *    `avisoDelBancoComprobado` la mide `false` (exige cuenta activa) ⇒ sólo la ranura. Un id asignado que ya no existe (la lista
   *    no tiene llave foránea) entra con `providerCode: null` ⇒ `ACCOUNT_NOT_FOUND`: falla cerrado, nunca se ignora en silencio.
   *  · UNIÓN del negocio — la terminal no tiene asignadas: `getVisibleMerchants(venueId)` (asignadas a sus terminales + los slots del
   *    payment config efectivo), que SÍ conserva el filtro `active`: una cuenta retirada del negocio no apaga la ventana para siempre.
   *  · La terminal se busca con la regla de serial de `findTerminalForRow` (con o sin `AVQD-`, sin distinguir mayúsculas), DENTRO
   *    del negocio de la fila — como la busca `getVisibleMerchants`. Si no está ⇒ `TERMINAL_NOT_FOUND` (falla cerrado).
   *  · Se lee ANTES de la transacción de la ventana, sin candados: cambia muy poco (una reasignación desde superadmin). La medición
   *    del aviso de CADA cuenta sí va dentro, con el cliente que tiene los candados (`medirAvisosDelBanco`).
   *  · Una lectura que truena falla CERRADO (`UNREADABLE`): suelta sólo la ranura, nunca un negativo financiero, y nunca congela.
   *  ⚠️ Residual declarado: una cuenta DESASIGNADA poco antes del cobro (y todavía en la caché de la TPV) ya no está en el conjunto;
   *    ni la solicitud ni el intento guardan con qué cuenta se cobró, así que no hay de dónde recuperarla.
   * Import diferido: `merchantRouting.service` arrastra planes y módulos, y nada de eso debe cargarse con este servicio.
   */
  private async cuentasConLasQuePudoCobrar(row: { requestId: string; venueId: string; terminalId: string }): Promise<UniversoDeCuentas> {
    try {
      const terminal = await prisma.terminal.findFirst({
        where: { venueId: row.venueId, OR: serialDeLaFila(row.terminalId) },
        select: { assignedMerchantIds: true },
      })
      if (!terminal) return { motivo: 'TERMINAL_NOT_FOUND', cuentas: [] }
      const asignadas = [...new Set(terminal.assignedMerchantIds)]
      if (asignadas.length > 0) {
        // Rama EXACTA: sin `active` a propósito (ver arriba). Acotada por la propia lista de la terminal (ids sin repetir).
        const existentes = await prisma.merchantAccount.findMany({
          where: { id: { in: asignadas } },
          select: { id: true, provider: { select: { code: true } } },
          take: asignadas.length,
        })
        const proveedor = new Map(existentes.map(c => [c.id, c.provider.code]))
        return { motivo: 'OK', cuentas: asignadas.map(id => ({ id, providerCode: proveedor.get(id) ?? null })) }
      }
      // Rama de la UNIÓN del negocio: la de `getVisibleMerchants` sin serial (la terminal no tiene asignadas), sólo `active`.
      const { getVisibleMerchants } = await import('./tpv/merchantRouting.service')
      const visibles = await getVisibleMerchants(row.venueId)
      return { motivo: 'OK', cuentas: visibles.map(c => ({ id: c.id, providerCode: c.providerCode })) }
    } catch (err) {
      logger.warn('⚠️ [TerminalPayment] window could not read the accounts the terminal could charge with — failing closed', {
        requestId: row.requestId,
        venueId: row.venueId,
        terminalId: row.terminalId,
        error: err instanceof Error ? err.message : String(err),
      })
      return { motivo: 'UNREADABLE', cuentas: [] }
    }
  }

  /**
   * A8: ¿el silencio del banco PRUEBA algo para esta terminal? Sólo si el conjunto no está vacío, todas sus cuentas EXISTEN, TODAS
   * son de AngelPay (una PAX/Blumon nunca manda aviso) y CADA una pasa `avisoDelBancoComprobado` (cuenta activa, avisos recibidos, cada uno de sus
   * últimos 10 cobros con tarjeta con su aviso propio y el canal sin fallas recientes). Se mide con el cliente de la transacción de
   * la ventana, que ya tiene los candados: medición y escritura son una sola foto (Codex servidor r3 #6). Falla CERRADO.
   */
  private async medirAvisosDelBanco(tx: Prisma.TransactionClient, venueId: string, universo: UniversoDeCuentas): Promise<MedicionDeAvisos> {
    const { avisoDelBancoComprobado } = await import('./tpv/avisoDelBancoComprobado')
    const cuentas: Record<string, boolean | null> = {}
    for (const c of universo.cuentas) cuentas[c.id] = await avisoDelBancoComprobado(tx, venueId, c.id)
    const motivo =
      universo.motivo !== 'OK'
        ? universo.motivo
        : universo.cuentas.length === 0
          ? 'EMPTY_SET'
          : universo.cuentas.some(c => c.providerCode === null)
            ? 'ACCOUNT_NOT_FOUND'
            : universo.cuentas.some(c => c.providerCode !== 'ANGELPAY')
              ? 'NOT_ANGELPAY'
              : Object.values(cuentas).some(v => v !== true)
                ? 'WEBHOOK_NOT_PROVEN'
                : null
    return { comprobado: motivo === null, motivo, cuentas }
  }

  /** El temporizador en proceso es la RAPIDEZ; el watchdog (cada 30 s) es la DURABILIDAD tras un reinicio. */
  private programarLiberacionPorVentana(requestId: string, venueId: string): void {
    if (this.ventanasProgramadas.has(requestId)) return
    const t = setTimeout(() => {
      this.ventanasProgramadas.delete(requestId)
      void this.releaseUnprovenNegative(requestId, venueId, 'TIMER').catch(err =>
        logger.error('[TerminalPayment] window release failed', { requestId, error: err instanceof Error ? err.message : String(err) }),
      )
    }, UNPROVEN_NEGATIVE_WINDOW_MS)
    t.unref?.()
    this.ventanasProgramadas.set(requestId, t)
  }

  /** ¿Es un negativo de la terminal sin evidencia, todavía sin liberar? (EXACTAMENTE la forma que escribe `closeRow`). */
  private esNegativoSinEvidencia(row: {
    status: TerminalPaymentRequestStatus
    failureCode: string | null
    paymentId: string | null
    resultJson: Prisma.JsonValue | null
  }): boolean {
    if (row.status !== TerminalPaymentRequestStatus.TIMED_OUT || row.failureCode !== null || row.paymentId) return false
    // Codex r5 (P1-N5): con una afirmación de la terminal en el sobre NO es un negativo sin evidencia (espejo de
    // `SIN_AFIRMACION_DE_LA_TERMINAL_SQL`, que el barrido y el CAS de liberación exigen).
    if (afirmacionDeLaTerminal(row.resultJson)) return false
    const sobre =
      row.resultJson && typeof row.resultJson === 'object' && !Array.isArray(row.resultJson)
        ? (row.resultJson as Record<string, unknown>)
        : null
    // «Fila de la ventana» se define igual en las cuatro lecturas (espejo `ventanaRetieneLaRanura`, predicado
    // `VENTANA_RETIENE_LA_RANURA`, barrido y aquí): el sobre dice `status: 'timeout'` y `terminalResult.status` es una cadena.
    const tr = sobre?.status === 'timeout' ? (sobre.terminalResult as Record<string, unknown> | null | undefined) : null
    return !!tr && typeof tr === 'object' && typeof tr.status === 'string'
  }

  /** S3 (hz:ca384958:D3): el MISMO veto bancario, de sólo lectura, para la comprobación antes de cancelar (`aprobacionPorRegistrarDeLaOrdenEnTx`). */
  aprobacionBancariaConocidaEnTx(db: Pick<Prisma.TransactionClient, '$queryRaw'>, venueId: string, attemptIds: string[]) {
    return this.aprobacionBancariaConocida(db, venueId, attemptIds)
  }

  /**
   * Veto de la ventana (Codex, Task 0, P3): un webhook APROBADO de cualquier intento vinculado a la solicitud —aunque el
   * registrador no haya creado el Payment (falló, importe distinto, PENDING)— ya es EVIDENCIA de cobro, no ausencia de señal.
   * Misma clasificación bancaria que el receptor (`estadoBancarioSql`, R14-3); de Blumon, el aviso del folio del motor ligado, si no consta
   * su reverso (`aprobadosDelMotorSql`). Se consulta con el cliente de la transacción
   * que YA tiene el candado de esos intentos (R2, P3): la consulta y la decisión son una sola fotografía frente al ingreso.
   */
  private async aprobacionBancariaConocida(
    db: Pick<Prisma.TransactionClient, '$queryRaw'>,
    venueId: string,
    attemptIds: string[],
  ): Promise<{ eventLogId: string | null } | null> {
    if (attemptIds.length === 0) return null
    // 🔴 Codex pasada final (P1-2): la aprobación de un intento vinculado que llegó FIRMADA y no se pudo guardar también es
    // evidencia bancaria conocida (sólo vive en la memoria del receptor, `avisosNoGuardados`). Sin esto la ventana liberaba
    // por silencio a los 30 s y el POS decía «puedes volver a cobrar». Sin evento guardado, `eventLogId` es null. Por LA PUERTA.
    if (attemptIds.some(puertaDelDinero)) return { eventLogId: null }
    const [fila] = await db.$queryRaw<{ id: string }[]>`
      SELECT a."id" FROM (
        SELECT e."id", e."attemptId", e."createdAt" FROM "ProviderEventLog" e
        WHERE e."provider" = 'PAYMENT_PROCESSOR' AND e."venueId" = ${venueId} AND e."type" = 'send_transaction'
          AND e."attemptId" IN (${Prisma.join(attemptIds)})
          AND ${estadoBancarioSql(Prisma.sql`e."payload"->'payload'->'status'`)} = 'APROBADO'
        UNION ALL ${aprobadosDelMotorSql(Prisma.join(attemptIds))}) a
      ORDER BY a."createdAt" ASC, a."id" ASC
      LIMIT 1`
    return fila ? { eventLogId: fila.id } : null
  }

  /**
   * B0-1 (20-oct): los vetos de dinero del juego único (`sinVetoDeDineroSql`) que NO son la aprobación propia — la contradicción
   * de procedencia de los intentos y la evidencia de conciliación PENDING (por el puntero o, desde F1 de Codex servidor r1, por la
   * llave de un intento: `hayDineroDeEstosIntentosSql`) — en UNA lectura, con el cliente de la transacción que
   * ya tiene los candados. La usan la ventana (para retener con su motivo) y el negativo acreditado (para degradarlo a la ventana).
   */
  private async otrosVetosDeDinero(
    db: Pick<Prisma.TransactionClient, '$queryRaw'>,
    requestId: string,
    venueId: string,
    attemptIds: string[],
    terminalId: string,
  ): Promise<{ contradiccionDeProcedencia: boolean; conciliacion: boolean }> {
    const [fila] = await db.$queryRaw<{ contradiccionDeProcedencia: boolean; conciliacion: boolean }[]>`
      SELECT ${contradiccionDeProcedenciaSql(attemptIds, venueId, terminalId)} AS "contradiccionDeProcedencia",
             (${hayEvidenciaDeConciliacionSql(requestId, venueId)} OR ${hayDineroDeEstosIntentosSql(attemptIds)}) AS "conciliacion"`
    return { contradiccionDeProcedencia: fila?.contradiccionDeProcedencia === true, conciliacion: fila?.conciliacion === true }
  }

  /**
   * La VENTANA DE CONFIRMACIÓN decide sobre UNA solicitud: un negativo de la terminal sin evidencia que lleve ≥ 30 s se
   * libera (`FAILED/NO_EVIDENCE_AFTER_WINDOW`), salvo que el pago EXACTO ya exista (se concilia) o que un webhook APROBADO
   * de un intento vinculado ya conste sin Payment (se RETIENE con `BANK_APPROVED_AWAITING_PAYMENT`, que sigue UNRESOLVED).
   * 🔴 A8 (founder 21-oct, D2 → «A»): el silencio del banco sólo es evidencia donde su aviso está COMPROBADO. Después de los vetos
   * de dinero y ANTES del UPDATE financiero, dentro de la misma transacción, se mide `avisoDelBancoComprobado` de TODAS las cuentas
   * con las que pudo cobrar la terminal (`cuentasConLasQuePudoCobrar`). Si alguna no lo está —o el conjunto está vacío, la terminal
   * no se encuentra o hay una cuenta que no es de AngelPay— NO se escribe «no se cobró»: se suelta SÓLO LA RANURA como A4b
   * (`TIMED_OUT/AUTO_RELEASED`, asiento `TERMINAL_PAYMENT_SLOT_RELEASED_WEBHOOK_NOT_PROVEN`) y devuelve
   * `SLOT_RELEASED_UNPROVEN_WEBHOOK`; la VENTA queda en duda hasta que una persona declare (E2) o el banco la concilie.
   * Idempotente por CAS: la llaman el temporizador en proceso (`TIMER`) y el barrido del watchdog (`WATCHDOG`).
   */
  async releaseUnprovenNegative(
    requestId: string,
    venueId: string,
    origen: 'TIMER' | 'WATCHDOG',
    now: Date = new Date(),
  ): Promise<
    'RELEASED' | 'SLOT_RELEASED_UNPROVEN_WEBHOOK' | 'RECONCILED' | 'HELD_BY_BANK_EVIDENCE' | 'HELD_BY_UNBOUND_PAYMENT' | 'NOT_ELIGIBLE'
  > {
    const row = await prisma.terminalPaymentRequest.findFirst({ where: { requestId, venueId } })
    if (!row) return 'NOT_ELIGIBLE'
    // Codex r5 (P1-N5, parte 4) — ANTES de cualquier otra decisión, determinista: una fila de la ventana (TIMED_OUT/null, sin
    // Payment) en cuyo sobre la terminal AFIRMÓ haber cobrado (`claimedSuccess` no vacío: queda así cuando el CAS de estado del
    // `success` degradado se agotó) no se libera NUNCA — y tampoco se queda retenida sin salida: se marca UNA vez como retenida
    // para revisión, con el MISMO marcador y asiento que el Payment sin ligar (motivo `TERMINAL_CLAIMED_SUCCESS`); la ranura se
    // suelta a los 20 min, la VENTA sigue bloqueada y la declaración del cajero queda vetada por la afirmación.
    const afirmacion =
      row.status === TerminalPaymentRequestStatus.TIMED_OUT && row.failureCode === null && !row.paymentId
        ? afirmacionDeLaTerminal(row.resultJson)
        : null
    if (afirmacion) {
      logger.error('🚨 [TerminalPayment] window found a terminal success claim without a Payment — holding for human review', {
        requestId,
        venueId,
        terminalId: row.terminalId,
        orderId: row.orderId,
        claimedSuccess: afirmacion,
        origen,
      })
      return this.retenerPorPagoSinLigar(row, { paymentId: null, reason: 'TERMINAL_CLAIMED_SUCCESS', claimedSuccess: afirmacion }, origen)
    }
    if (!this.esNegativoSinEvidencia(row)) return 'NOT_ELIGIBLE'
    if (row.updatedAt.getTime() > now.getTime() - UNPROVEN_NEGATIVE_WINDOW_MS) return 'NOT_ELIGIBLE'
    // Los CAS de abajo exigen el updatedAt LEÍDO: un resultado que renueve el reloj entre la lectura y la escritura anula la liberación.

    // 1) El pago EXACTO de esta solicitud (misma regla que el barrido): si existe, se concilia — nunca se libera un cobro hecho.
    const payment = await this.findReconcilablePayment(row)
    if (payment) {
      const cierre = await prisma.$transaction(tx => this.closeRowFromPaymentTx(tx, requestId, payment.id, venueId, undefined, 'REST'))
      if (cierre.bound) {
        logger.warn('🕰️ [TerminalPayment] window found the exact payment — reconciled instead of released', {
          requestId,
          venueId,
          paymentId: payment.id,
        })
        avisarAprobacionTardiaTrasVentana(cierre, {
          requestId,
          venueId,
          paymentId: payment.id,
          terminalId: row.terminalId,
          orderId: row.orderId,
        })
        // Revisión final (A): la espera del POS sigue viva desde que la fila entró a la ventana — se le contesta el cobro ya.
        await this.resolverEsperaDelPos(requestId, venueId).catch(err =>
          logger.warn('⚠️ [TerminalPayment] Could not answer the POS after the window reconciliation', {
            requestId,
            venueId,
            error: err instanceof Error ? err.message : String(err),
          }),
        )
        return 'RECONCILED'
      }
      // 🔴 Un Payment ligado a ESTA solicitud que no se pudo ligar (identidad, contrato, error) RETIENE: liberar aquí
      // sería soltar orden y ranura con dinero de por medio (fix round 1, IMPORTANT 2). `ALREADY_BOUND` = otro la cerró
      // primero: la siguiente lectura / el CAS lo ven. Codex r2 (P2-N1): se retiene CON MARCA y asiento, una vez.
      if (!cierre.bound && cierre.reason !== 'ALREADY_BOUND') {
        logger.error('🚨 [TerminalPayment] window found a payment it could not bind — holding for human review', {
          requestId,
          venueId,
          paymentId: payment.id,
          reason: cierre.reason,
        })
        const marcada = await this.retenerPorPagoSinLigar(row, { paymentId: payment.id, reason: cierre.reason }, origen)
        return marcada === 'HELD_BY_UNBOUND_PAYMENT' ? marcada : this.retenerSiSeLiberoEnMedio(requestId, venueId, payment.id)
      }
    } else {
      // 🔴 G1 (re-revisión de la Task 2, hermano de IMPORTANT 2): `findReconcilablePayment` devuelve `null` también cuando el
      // ÚNICO Payment ligado a esta solicitud está atribuido a otra terminal/origen (lo filtra antes de encontrarlo), y la
      // ventana liberaría orden y ranura con dinero de por medio. Regla: mientras exista un cobro con tarjeta COMPLETED (no
      // reembolso, NULL-seguro sobre `type`) LIGADO a la solicitud —por etiqueta, puntero o llave de intento: la MISMA pregunta
      // que el `NOT EXISTS` del CAS (`sinPagoLigadoSql`), sea de quien sea y de la orden que sea— NO se libera: se retiene con
      // MARCA para revisión humana (Codex r2, P2-N1: antes era NOT_ELIGIBLE en silencio en cada pasada, sin salida).
      const ligados = await pagosLigados(prisma, requestId, venueId)
      if (ligados.length > 0) {
        logger.error('🚨 [TerminalPayment] window found a tagged payment it could not attribute — holding for human review', {
          requestId,
          venueId,
          count: ligados.length,
          paymentId: ligados[0].id,
        })
        const marcada = await this.retenerPorPagoSinLigar(row, { paymentId: ligados[0].id, reason: 'PAYMENT_NOT_ATTRIBUTABLE' }, origen)
        return marcada === 'HELD_BY_UNBOUND_PAYMENT' ? marcada : this.retenerSiSeLiberoEnMedio(requestId, venueId, ligados[0].id)
      }
    }

    // 2+3) UNA fotografía bajo dos candados, revalidada en la ESCRITURA (Codex r1, P1-C):
    //  · candado de la SOLICITUD primero (orden fijo solicitud → intentos; lo toman también la publicación del vínculo y el
    //    fallback del webhook), y los vínculos se enumeran DENTRO, después de él: un vínculo que se publique mientras decidimos
    //    espera, y uno publicado antes se ve;
    //  · candado de CADA intento vinculado (el ingreso del webhook toma el mismo): un APROBADO que se persista después espera;
    //    uno que se persistió antes lo vemos (insertar el evento no toca el updatedAt de la solicitud, así que el CAS solo NO
    //    bastaba — Codex, Task 0 R2, P3);
    //  · el CAS de liberación lleva además el juego único de vetos de dinero (`sinVetoDeDineroSql`, B0-1: APROBADO vinculado,
    //    Payment ligado, evidencia de conciliación, contradicción de procedencia y dinero con la llave de un intento)
    //    sobre lo durable en ese instante: un escritor SIN candado (fallback vencido por lock_timeout, cola vieja etiquetando
    //    sólo `processorData`) que entre entre el veto y la escritura no libera. Un `$executeRaw` que devuelve 0 es NOT_ELIGIBLE.
    const previo =
      row.resultJson && typeof row.resultJson === 'object' && !Array.isArray(row.resultJson) ? (row.resultJson as Prisma.JsonObject) : {}
    // A8: el universo de cuentas se lee aquí, FUERA de la transacción (cambia muy poco); el aviso de cada una se mide DENTRO.
    const universo = await this.cuentasConLasQuePudoCobrar(row)
    /** A8: lo medido dentro de la transacción, para el aviso del log después del commit. */
    // `as`: se asigna dentro del callback de la transacción y TS no rastrea esa asignación (sin esto lo estrecharía a `null`).
    let medicion = null as MedicionDeAvisos | null
    let decision:
      | 'RELEASED'
      | 'SLOT_RELEASED_UNPROVEN_WEBHOOK'
      | 'HELD_BY_BANK_EVIDENCE'
      | 'NOT_ELIGIBLE'
      | 'PROVENANCE_CONTRADICTION'
      | 'RECONCILIATION_EVIDENCE'
    try {
      decision = await prisma.$transaction(async tx => {
        await candadoDeSolicitud(tx, requestId)
        // B0-1: la llave canónica, como la declaración del cajero (la misma que toma el ingreso del webhook en su candado).
        const attemptIds = (await tx.terminalPaymentAttemptLink.findMany({ where: { requestId, venueId }, select: { attemptId: true } }))
          .map(l => llaveDeIntento(l.attemptId))
          .filter((a): a is string => Boolean(a))
          .sort()
        for (const attemptId of attemptIds) await candadoDeIntento(tx, attemptId)
        // 🔴 B0-1 (20-oct): los OTROS dos vetos de dinero que la declaración del cajero ya miraba y la ventana no — un aprobado
        // del mismo intento recibido bajo OTRO negocio (contradicción de procedencia, sin Payment) o un Payment PENDING de
        // conciliación apuntado a la solicitud. Se leen ANTES que la aprobación propia pero se aplican DESPUÉS: la aprobación del
        // banco conserva su marcador (`BANK_APPROVED_AWAITING_PAYMENT`, la contradicción también la cuenta), y lo que se
        // persista después de las dos lecturas lo veta el CAS, que lleva el mismo juego (`sinVetoDeDineroSql`).
        const veto = await this.otrosVetosDeDinero(tx, requestId, venueId, attemptIds, row.terminalId)
        const aprobacion = await this.aprobacionBancariaConocida(tx, venueId, attemptIds)
        if (aprobacion) {
          // Evidencia bancaria conocida sin Payment: se RETIENE (sigue UNRESOLVED) y se marca UNA vez para no repetir el asiento.
          // (`updatedAt` explícito: un UPDATE crudo no pasa por `@updatedAt`, y el destrabe de la ranura a los 20 min lo lee.)
          const held = await tx.$executeRaw`
            UPDATE "TerminalPaymentRequest"
            SET "failureCode" = 'BANK_APPROVED_AWAITING_PAYMENT', "updatedAt" = (NOW() AT TIME ZONE 'UTC')
            WHERE "id" = ${row.id} AND "status" = 'TIMED_OUT' AND "failureCode" IS NULL AND "paymentId" IS NULL
              AND "updatedAt" = ${utcTs(row.updatedAt)}`
          if (held === 0) return 'NOT_ELIGIBLE'
          await tx.activityLog.create({
            data: {
              action: 'TERMINAL_PAYMENT_WINDOW_HELD_BY_BANK_EVIDENCE',
              entity: 'TerminalPaymentRequest',
              entityId: row.id,
              venueId,
              data: {
                requestId,
                terminalId: row.terminalId,
                orderId: row.orderId,
                amountCents: row.amountCents,
                eventLogId: aprobacion.eventLogId,
                origen,
              },
            },
          })
          logger.error('🚨 [TerminalPayment] Approved bank event without a Payment — the window will NOT release this request', {
            requestId,
            venueId,
            terminalId: row.terminalId,
            orderId: row.orderId,
            eventLogId: aprobacion.eventLogId,
            origen,
          })
          return 'HELD_BY_BANK_EVIDENCE'
        }
        // B0-1: sin aprobación propia, cualquier otro veto de dinero de la lectura de arriba retiene para revisión humana (fuera
        // de esta transacción, abajo).
        if (veto.contradiccionDeProcedencia) return 'PROVENANCE_CONTRADICTION'
        if (veto.conciliacion) return 'RECONCILIATION_EVIDENCE'
        // 🔴 A8 (founder 21-oct, D2 → «A»): DESPUÉS de los vetos de dinero y ANTES del UPDATE financiero, con el cliente que ya
        // tiene los candados — ¿el silencio de ESTE banco prueba algo? Sólo si todas las cuentas con las que pudo cobrar la
        // terminal tienen el aviso comprobado. Si no, se suelta SÓLO LA RANURA, como A4b (`soltarRanuraTrasCierre`): el MISMO
        // estado y código (`TIMED_OUT/AUTO_RELEASED`), CAS con el `updatedAt` leído, la venta en duda (UNRESOLVED) y un asiento en
        // esta misma transacción. Nunca FAILED ni `NO_EVIDENCE_AFTER_WINDOW`. El CAS lleva los MISMOS vetos que el financiero:
        // dinero o una afirmación de la terminal que aterricen entre la lectura y la escritura dejan la fila para la siguiente
        // pasada, que la retiene con su marcador (no se suelta la ranura con dinero por conciliar a la vista).
        medicion = await this.medirAvisosDelBanco(tx, venueId, universo)
        if (!medicion.comprobado) {
          const soltada = await tx.$executeRaw`
            UPDATE "TerminalPaymentRequest"
            SET "status" = 'TIMED_OUT', "failureCode" = 'AUTO_RELEASED', "updatedAt" = (NOW() AT TIME ZONE 'UTC')
            WHERE "id" = ${row.id} AND "status" = 'TIMED_OUT' AND "failureCode" IS NULL AND "paymentId" IS NULL
              AND "updatedAt" = ${utcTs(row.updatedAt)}
              AND ${SIN_AFIRMACION_DE_LA_TERMINAL_SQL}
              AND ${sinVetoDeDineroSql({ requestId, venueId, attemptIds, terminalId: row.terminalId })}`
          if (soltada === 0) {
            const motivo = await porQueHayEvidenciaPositiva(tx, requestId, venueId)
            logger.warn('⏱️ [TerminalPayment] window slot-release CAS lost — the request stays in the window', {
              requestId,
              venueId,
              origen,
              motivoProbable: motivo === 'NINGUNA' ? 'LA_FILA_CAMBIO' : motivo,
            })
            return 'NOT_ELIGIBLE'
          }
          await tx.activityLog.create({
            data: {
              action: 'TERMINAL_PAYMENT_SLOT_RELEASED_WEBHOOK_NOT_PROVEN',
              entity: 'TerminalPaymentRequest',
              entityId: row.id,
              venueId,
              data: {
                requestId,
                terminalId: row.terminalId,
                orderId: row.orderId,
                amountCents: row.amountCents,
                tipCents: row.tipCents,
                windowMs: UNPROVEN_NEGATIVE_WINDOW_MS,
                origen,
                cuentas: medicion.cuentas,
                motivo: medicion.motivo,
                terminalResult: ((previo as Record<string, unknown>).terminalResult ?? null) as Prisma.InputJsonValue | null,
                reason:
                  'La terminal contestó sin respuesta del banco y el aviso del banco de sus cuentas no está comprobado: se soltó la ' +
                  'terminal. Esa venta sigue pendiente de confirmar.',
              },
            },
          })
          return 'SLOT_RELEASED_UNPROVEN_WEBHOOK'
        }
        // CAS: sólo si sigue siendo exactamente el negativo sin evidencia (un cajero pudo adelantarse) Y sin evidencia positiva
        // durable en este instante (la revalidación del veto en la escritura). Codex r5 (P1-N5): el sobre liberado se FUNDE en
        // SQL sobre el `resultJson` ACTUAL (`||`), nunca desde la lectura previa en JS, y el CAS exige además que la terminal no
        // haya afirmado cobro en el sobre — una afirmación que aterrice entre la lectura y este UPDATE anula la liberación.
        const sobreLiberado = {
          requestId,
          status: 'failed',
          outcomeEvidence: 'NO_EVIDENCE_AFTER_WINDOW',
          errorMessage: 'No se confirmó el cobro en la ventana de 30 s. Se puede volver a cobrar.',
          releasedAfterWindow: { windowMs: UNPROVEN_NEGATIVE_WINDOW_MS, releasedAt: now.toISOString(), origen },
        }
        const r = await tx.$executeRaw`
          UPDATE "TerminalPaymentRequest"
          SET "status" = 'FAILED', "failureCode" = 'NO_EVIDENCE_AFTER_WINDOW',
              "resultJson" = coalesce("resultJson", '{}'::jsonb) || ${JSON.stringify(sobreLiberado)}::jsonb,
              "updatedAt" = (NOW() AT TIME ZONE 'UTC')
          WHERE "id" = ${row.id} AND "status" = 'TIMED_OUT' AND "failureCode" IS NULL AND "paymentId" IS NULL
            AND "updatedAt" = ${utcTs(row.updatedAt)}
            AND ${SIN_AFIRMACION_DE_LA_TERMINAL_SQL}
            AND ${sinVetoDeDineroSql({ requestId, venueId, attemptIds, terminalId: row.terminalId })}`
        if (r === 0) {
          const motivo = await porQueHayEvidenciaPositiva(tx, requestId, venueId)
          logger.warn('⏱️ [TerminalPayment] window release CAS lost — the request stays in the window', {
            requestId,
            venueId,
            origen,
            motivoProbable: motivo === 'NINGUNA' ? 'LA_FILA_CAMBIO' : motivo,
          })
          return 'NOT_ELIGIBLE'
        }
        await tx.activityLog.create({
          data: {
            action: 'TERMINAL_PAYMENT_RELEASED_AFTER_WINDOW',
            entity: 'TerminalPaymentRequest',
            entityId: row.id,
            venueId,
            data: {
              requestId,
              terminalId: row.terminalId,
              orderId: row.orderId,
              amountCents: row.amountCents,
              tipCents: row.tipCents,
              windowMs: UNPROVEN_NEGATIVE_WINDOW_MS,
              origen,
              terminalResult: ((previo as Record<string, unknown>).terminalResult ?? null) as Prisma.InputJsonValue | null,
            },
          },
        })
        return 'RELEASED'
      }, OPCIONES_DE_TRANSACCION_DEL_INTENTO)
    } catch (err) {
      // 55P03 (lock_timeout): el ingreso del webhook tiene el candado de este intento, o la publicación de un vínculo / el
      // fallback tienen el de la solicitud — esta pasada no decide; la siguiente (temporizador o watchdog a los 30 s) vuelve a
      // intentar y verá lo ya persistido.
      logger.warn('⏱️ [TerminalPayment] window release deferred — attempt lock busy or db error', {
        requestId,
        venueId,
        error: err instanceof Error ? err.message : String(err),
      })
      return 'NOT_ELIGIBLE'
    }
    if (decision === 'PROVENANCE_CONTRADICTION' || decision === 'RECONCILIATION_EVIDENCE') {
      logger.error('🚨 [TerminalPayment] window found money evidence the release must not ignore — holding for human review', {
        requestId,
        venueId,
        terminalId: row.terminalId,
        orderId: row.orderId,
        reason: decision,
        origen,
      })
      return this.retenerPorPagoSinLigar(row, { paymentId: null, reason: decision }, origen)
    }
    if (decision === 'SLOT_RELEASED_UNPROVEN_WEBHOOK') {
      // A8: después del commit, como A4b — el aviso con las cuentas NO comprobadas y la respuesta al POS que espera (la terminal
      // quedó libre; la venta necesita confirmación). Nunca «no se cobró».
      const cuentasMedidas = medicion?.cuentas ?? {}
      logger.warn(
        '🔓 [TerminalPayment] Window released only the terminal slot: the bank webhook of its accounts is not proven — the sale still needs confirmation',
        {
          requestId,
          venueId,
          terminalId: row.terminalId,
          orderId: row.orderId,
          amountCents: row.amountCents,
          origen,
          motivo: medicion?.motivo ?? null,
          cuentasNoComprobadas: Object.keys(cuentasMedidas).filter(id => cuentasMedidas[id] !== true),
        },
      )
      this.contestarRanuraLibreAlPos(requestId, venueId)
      return decision
    }
    if (decision !== 'RELEASED') return decision

    logger.warn('⏱️ [TerminalPayment] Unproven negative released after the confirmation window', {
      requestId,
      venueId,
      terminalId: row.terminalId,
      orderId: row.orderId,
      amountCents: row.amountCents,
      origen,
      terminalResult: (previo as Record<string, unknown>).terminalResult ?? null,
    })
    // Un POS que todavía espere en memoria recibe el desenlace ahora, no cuando venza su propio plazo (revisión final, A: su
    // espera sigue viva desde que la fila entró a la ventana). Por el MISMO camino que la declaración: la fila durable manda, y
    // un fallo al despertarlo no deshace la liberación ya confirmada (el POS la lee por el GET).
    await this.resolverEsperaDelPos(requestId, venueId).catch(err =>
      logger.warn('⚠️ [TerminalPayment] Could not answer the POS after the window release', {
        requestId,
        venueId,
        error: err instanceof Error ? err.message : String(err),
      }),
    )
    return 'RELEASED'
  }

  /**
   * Ronda 2 (17-sep, P1): la marca de la ventana (`retenerPorPagoSinLigar`) exige la fila TIMED_OUT sin código y con el `updatedAt`
   * leído. Si no aplicó porque la fila cambió debajo —el cajero la declaró, o la ventana de otra instancia la liberó, antes de que el
   * Payment ligado apareciera—, la fila puede estar LIBERADA con ese Payment encima: se re-retiene por la regla post-liberación. Si
   * tampoco aplica, es NOT_ELIGIBLE como siempre (la siguiente pasada vuelve a mirar).
   */
  private async retenerSiSeLiberoEnMedio(
    requestId: string,
    venueId: string,
    paymentId: string,
  ): Promise<'HELD_BY_UNBOUND_PAYMENT' | 'NOT_ELIGIBLE'> {
    const r = await this.retenerSolicitudLiberadaPorPagoSinLigar({ requestId, venueId, paymentId, origen: 'VENTANA' })
    return r === 'HELD' ? 'HELD_BY_UNBOUND_PAYMENT' : 'NOT_ELIGIBLE'
  }

  /**
   * Codex r2 (P2-N1): la ventana encontró un Payment ligado a la solicitud que NO puede ligar. Se marca UNA vez
   * (`failureCode = 'PAYMENT_UNBOUND_AWAITING_REVIEW'`, CAS sobre la fila leída) con UN asiento, y se devuelve
   * `HELD_BY_UNBOUND_PAYMENT`. La fila sigue UNRESOLVED (orden bloqueada) y retiene la ranura en los dos regímenes
   * (`VENTANA_RETIENE_LA_RANURA`); a los 20 min el destrabe de la ranura la suelta como `AUTO_RELEASED` y el barrido de 30 min la
   * concilia si el Payment se vuelve ligable. Si el CAS pierde (otra pasada ya la marcó o la fila cambió) ⇒ NOT_ELIGIBLE, sin asiento.
   */
  private async retenerPorPagoSinLigar(
    row: FilaDeCobroRemoto,
    /** Codex r5 (P1-N5): también la afirmación de la terminal sin Payment (`paymentId: null`, motivo `TERMINAL_CLAIMED_SUCCESS`). */
    pago: { paymentId: string | null; reason: string; claimedSuccess?: Record<string, unknown> },
    origen: 'TIMER' | 'WATCHDOG',
  ): Promise<'HELD_BY_UNBOUND_PAYMENT' | 'NOT_ELIGIBLE'> {
    try {
      const marcada = await prisma.$transaction(async tx => {
        const n = await tx.$executeRaw`
          UPDATE "TerminalPaymentRequest"
          SET "failureCode" = 'PAYMENT_UNBOUND_AWAITING_REVIEW', "updatedAt" = (NOW() AT TIME ZONE 'UTC')
          WHERE "id" = ${row.id} AND "status" = 'TIMED_OUT' AND "failureCode" IS NULL AND "paymentId" IS NULL
            AND "updatedAt" = ${utcTs(row.updatedAt)}`
        if (n === 0) return false
        await tx.activityLog.create({
          data: {
            action: 'TERMINAL_PAYMENT_WINDOW_HELD_BY_UNBOUND_PAYMENT',
            entity: 'TerminalPaymentRequest',
            entityId: row.id,
            venueId: row.venueId,
            data: {
              requestId: row.requestId,
              terminalId: row.terminalId,
              orderId: row.orderId,
              amountCents: row.amountCents,
              paymentId: pago.paymentId,
              reason: pago.reason,
              ...(pago.claimedSuccess ? { claimedSuccess: pago.claimedSuccess as Prisma.InputJsonValue } : {}),
              origen,
            },
          },
        })
        return true
      })
      return marcada ? 'HELD_BY_UNBOUND_PAYMENT' : 'NOT_ELIGIBLE'
    } catch (err) {
      logger.warn('⏱️ [TerminalPayment] could not mark the request as held by an unbound payment — next pass retries', {
        requestId: row.requestId,
        venueId: row.venueId,
        error: err instanceof Error ? err.message : String(err),
      })
      return 'NOT_ELIGIBLE'
    }
  }

  /**
   * Revisión final (17-sep, B — dinero): el banco APROBÓ un intento vinculado DESPUÉS de que la solicitud se liberara — por la
   * ventana (`FAILED/NO_EVIDENCE_AFTER_WINDOW`) o por el cajero (`FAILED/OPERATOR_RECONCILED_NO_CHARGE`) — y ese aviso NO creó el
   * Payment (importe distinto, el registrador cayó, el serial contradice el vínculo, colisión de referencia). Antes la fila seguía
   * FAILED y el POS decía «puedes volver a cobrar» con una aprobación del banco encima. Ahora vuelve a `TIMED_OUT` con el MISMO
   * marcador con el que la ventana la habría retenido un segundo antes (`BANK_APPROVED_AWAITING_PAYMENT`): orden y ranura
   * retenidas en los dos regímenes, UN asiento, 🚨 y correo; la ranura se suelta a los 20 min como siempre y el Payment, si
   * llega, la cierra por el cierre común.
   *
   * La regla es literalmente el veto de la ventana, revalidado EN LA ESCRITURA: el CAS exige la fila todavía liberada y sin
   * ganador, un APROBADO de un intento vinculado HOY del venue de la solicitud (`hayAprobadoVinculadoSql`) y ningún Payment ligado
   * (`sinPagoLigadoSql`) — con un Payment ligado aplica la regla hermana (`retenerSolicitudLiberadaPorPagoSinLigar`). La decisión
   * vive en el núcleo compartido (`reRetenerSolicitudLiberada`): candados, relectura, conteos, CAS, asiento, 🚨 y correo.
   *
   *  · `NOT_APPLICABLE` — la fila no está liberada así (o ya no lo está bajo el candado), o el CAS no aplicó: otra pasada ya la
   *    retuvo, apareció un Payment ligado o el aprobado no es de este venue.
   *  · `DEFERRED` — no se pudo decidir (55P03 del candado, base caída): nada se escribió; quien llama deja su evento PENDING para
   *    que el siguiente intento del worker lo repita. Nunca lanza.
   */
  async retenerSolicitudLiberadaPorAprobacion(input: {
    requestId: string
    venueId: string
    attemptId: string
    eventLogId: string
    motivo: MotivoDeRetencionPorAprobacion
  }): Promise<ResultadoDeReRetencion> {
    return this.reRetenerSolicitudLiberada(input.requestId, input.venueId, {
      tipo: 'APROBACION',
      attemptId: input.attemptId,
      eventLogId: input.eventLogId,
      motivo: input.motivo,
    })
  }

  /**
   * Revisión final · ronda 2 (17-sep, P1 — dinero, preexistente: Codex r7): llegó un cobro con tarjeta COMPLETED LIGADO a una
   * solicitud ya liberada (ventana o cajero) —por su puntero, su etiqueta legacy o la llave de uno de sus intentos— y el cierre común
   * NO lo pudo LIGAR (atribuido a otra terminal, contradicción en la consolidación, token ajeno, reclamación ajena, error). Antes la
   * fila seguía FAILED y el POS decía «puedes volver a cobrar» con un cobro encima. La guarda G1 de la ventana retiene ese caso ANTES
   * de liberar (`PAYMENT_UNBOUND_AWAITING_REVIEW`); esto lo hace DESPUÉS: la fila vuelve a `TIMED_OUT` con ESE MISMO marcador —orden y
   * ranura retenidas en los dos regímenes (`VENTANA_RETIENE_LA_RANURA`, cuyos predicados no dependen del sobre); la ventana, la
   * declaración y un negativo tardío ya no la tocan (G2)—, UN asiento (`TERMINAL_PAYMENT_UNBOUND_PAYMENT_AFTER_RELEASE`), 🚨 y
   * correo; la ranura se suelta a los 20 min como siempre y un cierre común posterior que SÍ pueda ligar la cierra.
   *
   * La llaman, DESPUÉS de su commit, todos los que intentan ligar un Payment y no pueden: el registrador (transacción principal,
   * retornos idempotentes y resolución por referencia, por las identidades del Payment: `retenerLiberadasPorPagoSinLigar`), el webhook
   * (antes de sellar), el `success` del socket, la ventana, los barridos y la liberación manual. Mismo núcleo, candados y contrato que
   * la re-retención por aprobación: el CAS exige la fila todavía liberada y sin ganador, y `hayPagoLigadoSql` evaluado EN la escritura.
   * `paymentId` es la pista de quien llama (qué cobro estaba procesando); el sobre y el asiento guardan además los Payments ligados
   * leídos bajo los candados.
   */
  async retenerSolicitudLiberadaPorPagoSinLigar(input: {
    requestId: string
    venueId: string
    paymentId?: string | null
    origen: OrigenDeRetencionPorPago
  }): Promise<ResultadoDeReRetencion> {
    return this.reRetenerSolicitudLiberada(input.requestId, input.venueId, {
      tipo: 'PAGO_SIN_LIGAR',
      paymentId: input.paymentId ?? null,
      origen: input.origen,
    })
  }

  /**
   * Ronda 3 (17-sep, P1-B — dinero, preexistente: Codex r8 respuesta 6 concern 2): un registro legacy que SÍ nombra la
   * solicitud pero sin llave de intento, con referencia ambigua y CONTRADICCIÓN acreditada, produce EVIDENCIA PENDING
   * (`POSSIBLE_REFERENCE_COLLISION`), responde éxito al cajero… y dejaba la solicitud liberada INTACTA, diciéndole al POS
   * «puedes volver a cobrar» con una posible segunda captura encima. El barrido no la veía: sólo busca Payments COMPLETED.
   *
   * Ahora esa evidencia RE-RETIENE la fila para REVISIÓN con el mismo marcador de la familia
   * (`PAYMENT_UNBOUND_AWAITING_REVIEW`) y razón propia `REFERENCE_COLLISION_AFTER_RELEASE`. Tres reglas, todas del brief:
   *
   *  (a) La señal viene del REGISTRADOR, no del cuerpo del cliente: `paymentId` es la evidencia que el registrador acaba de
   *      crear, y el CAS exige que esa evidencia CONSTE en la base apuntada a la solicitud (`hayEvidenciaDeConciliacionSql`)
   *      — no puede apoyarse en `hayPagoLigadoSql`, porque una evidencia PENDING no liga por ninguna de las tres identidades.
   *  (b) 🔴 Sólo re-retiene si la identidad ACREDITADA del llamador es la terminal de esa solicitud (misma precedencia T10
   *      del cierre por REST: `Payment.terminal` → serial autenticado → `processorData.deviceSerialNumber`). La etiqueta de
   *      la evidencia nace del cuerpo del cliente, así que sin esta comprobación una terminal podría retener la venta y la
   *      ranura de OTRA. Si no corresponde: la fila NO se toca, 🚨 con la contradicción y `IDENTITY_MISMATCH`.
   *  (c) UN asiento (`TERMINAL_PAYMENT_REFERENCE_COLLISION_AFTER_RELEASE`), 🚨 y correo, como el resto de las variantes.
   */
  async retenerSolicitudLiberadaPorColisionDeReferencia(input: {
    requestId: string
    venueId: string
    paymentId: string
    capturedBySerial?: string | null
    origen: OrigenDeRetencionPorPago
  }): Promise<ResultadoDeReRetencion> {
    return this.reRetenerSolicitudLiberada(input.requestId, input.venueId, {
      tipo: 'COLISION_DE_REFERENCIA',
      paymentId: input.paymentId,
      capturedBySerial: input.capturedBySerial ?? null,
      origen: input.origen,
    })
  }

  /**
   * Ronda 3 (17-sep, P1-C — dinero, preexistente: Codex r8 respuesta 6 concern 4): un `success` TARDÍO de la propia terminal
   * con `transactionId` pero SIN Payment acreditable funde su `claimedSuccess` sobre la fila FAILED ya liberada… y la fila
   * seguía proyectando NOT_CHARGED con la ranura YA LIBRE. Es exactamente el caso que la ventana RETIENE un segundo antes de
   * liberar (Codex r5 P1-N5: `retenerPorPagoSinLigar` con razón `TERMINAL_CLAIMED_SUCCESS`); esto lo hace DESPUÉS, con el
   * MISMO marcador y la MISMA razón — y al volver a `TIMED_OUT` **recupera la ranura** además de marcar la fila.
   *
   * El CAS es el POSITIVO del veto de la ventana (`NOT (SIN_AFIRMACION_DE_LA_TERMINAL_SQL)`): la afirmación tiene que constar
   * DURABLE en el sobre — la persiste `escribirSuccessDegradado` en su primera sentencia, antes de pelear por el estado. Lo
   * que la ventana no habría vetado (una afirmación vacía: ninguna llave útil) tampoco se retiene aquí.
   *
   * La identidad ya la comprobó quien entrega el resultado (`handlePaymentResultFromSocket` y `handleProbeResultFromSocket`
   * exigen que la solicitud sea de la terminal autenticada antes de llamar a `closeRow`): una afirmación de OTRA terminal no
   * llega hasta aquí, y tampoco puede escribir el `claimedSuccess` que este CAS exige.
   */
  async retenerSolicitudLiberadaPorAfirmacionDeLaTerminal(input: {
    requestId: string
    venueId: string
    origen: OrigenDeRetencionPorPago
  }): Promise<ResultadoDeReRetencion> {
    return this.reRetenerSolicitudLiberada(input.requestId, input.venueId, { tipo: 'AFIRMACION_DE_LA_TERMINAL', origen: input.origen })
  }

  /**
   * Ronda 2 (17-sep, P1): la misma re-retención, partiendo de un PAYMENT, para quien no sabe con certeza qué solicitud lo liga — el
   * registrador y su consolidación: un Payment del intento liga a la solicitud de SU vínculo aunque el payload nombre otra (asociación
   * inválida `ATTEMPT_LINKED_ELSEWHERE`). Las candidatas son EXACTAMENTE las tres identidades de `pagoLigadoSql`: el puntero
   * `Payment.terminalPaymentRequestId`, la etiqueta legacy `processorData.terminalPaymentRequestId` y la solicitud del vínculo de su
   * llave (del mismo venue); el CAS de cada una revalida todo lo demás. Sólo un cobro con tarjeta COMPLETED que no es reembolso puede
   * estar ligado (la misma regla del SQL). Nunca lanza: una lectura fallida del vínculo se registra y se sigue con las otras identidades.
   *
   * 🔴 Ronda 4 (P2 de Codex r9): esa lectura fallida devolvía una lista que el llamador no podía distinguir de «comprobé y no había
   * nada» — y la puerta del backfill la leía como comprobación TERMINADA y sellaba. Ahora deja una entrada `{ requestId: null,
   * resultado: 'DEFERRED' }`: «no pude comprobar» recibe el MISMO trato que un diferimiento, que es lo único honesto (la ausencia de
   * resultado no es un resultado). `requestId: null` = no se sabe cuál era.
   */
  async retenerLiberadasPorPagoSinLigar(
    pago: {
      id: string
      venueId: string
      status: string
      method: string | null
      type?: string | null
      idempotencyKey: string | null
      terminalPaymentRequestId?: string | null
      processorData?: unknown
    },
    origen: OrigenDeRetencionPorPago,
  ): Promise<{ requestId: string | null; resultado: ResultadoDeReRetencion }[]> {
    const esCobroConTarjeta =
      pago.status === TransactionStatus.COMPLETED &&
      (pago.method === PaymentMethod.CREDIT_CARD || pago.method === PaymentMethod.DEBIT_CARD) &&
      pago.type !== PaymentType.REFUND
    if (!esCobroConTarjeta) return []
    const resultados: { requestId: string | null; resultado: ResultadoDeReRetencion }[] = []
    const candidatas = new Set<string>()
    if (pago.terminalPaymentRequestId) candidatas.add(pago.terminalPaymentRequestId)
    const etiqueta = solicitudDelRegistro(pago.processorData)
    if (etiqueta) candidatas.add(etiqueta)
    const llave = llaveDeIntento(pago.idempotencyKey)
    if (llave) {
      try {
        const vinculo = await prisma.terminalPaymentAttemptLink.findUnique({
          where: { attemptId: llave },
          select: { requestId: true, venueId: true },
        })
        if (vinculo && vinculo.venueId === pago.venueId) candidatas.add(vinculo.requestId)
      } catch (err) {
        logger.warn('⚠️ [TerminalPayment] Could not read the attempt link of a card payment to re-hold its released request', {
          paymentId: pago.id,
          venueId: pago.venueId,
          origen,
          error: err instanceof Error ? err.message : String(err),
        })
        // 🔴 «No pude comprobar» ≠ «comprobé y no había nada»: se reporta como DIFERIDO para que quien decide con esto
        // (el backfill, que no sella con un `DEFERRED`) no lo lea como una comprobación terminada.
        resultados.push({ requestId: null, resultado: 'DEFERRED' })
      }
    }
    for (const requestId of candidatas) {
      resultados.push({
        requestId,
        resultado: await this.retenerSolicitudLiberadaPorPagoSinLigar({ requestId, venueId: pago.venueId, paymentId: pago.id, origen }),
      })
    }
    return resultados
  }

  /**
   * El NÚCLEO de la re-retención de una solicitud LIBERADA sin evidencia del procesador (ventana o cajero): UNA transacción del
   * protocolo para las dos variantes, sin duplicar SQL —
   *  · `APROBACION`     — el banco aprobó un intento vinculado y no hay Payment ⇒ `BANK_APPROVED_AWAITING_PAYMENT`;
   *  · `PAGO_SIN_LIGAR` — hay un Payment ligado que no se pudo ligar ⇒ `PAYMENT_UNBOUND_AWAITING_REVIEW`.
   *
   * (1) Lectura barata fuera de la transacción (la piden cada aviso sin dinero y cada cierre que no liga). (2) En
   * `OPCIONES_DE_TRANSACCION_DEL_INTENTO`, el MISMO orden de candados que la ventana y que el negativo de `closeRow` —solicitud →
   * vínculos enumerados DENTRO → cada intento (ordenado)—: no puede interbloquearse con ellos, con la publicación del vínculo ni con el
   * registrador (que no toma el de la solicitud); quien llama ya no sostiene ningún candado (su transacción commiteó). (3) Relectura bajo
   * los candados. (4) Conteos informativos desde el instante que dejó escrito QUIEN liberó (`releasedAt` de la ventana, `acceptedAt` de
   * la declaración; respaldo `updatedAt`): los cobros con tarjeta de la orden (sin los Payments ligados) y, en un campo aparte, las
   * solicitudes SIN desenlace de la misma orden admitidas después (un recobro en vuelo). (5) CAS con la evidencia de la variante evaluada
   * EN la escritura y el sobre FUNDIDO (`||`: conserva la liberación, la declaración y el sobre de la terminal, y deja de decir «se puede
   * volver a cobrar»). (6) CAS=1 ⇒ UN asiento dentro de la transacción; tras el commit 🚨 y `sendOpsAlert`. CAS=0 ⇒ nada. 55P03/error ⇒
   * `DEFERRED` + `warn`. Nunca lanza.
   */
  private async reRetenerSolicitudLiberada(
    requestId: string,
    venueId: string,
    variante: VarianteDeReRetencion,
  ): Promise<ResultadoDeReRetencion> {
    const porAprobacion = variante.tipo === 'APROBACION'
    // Lo que cada variante deja escrito en el sobre y en el asiento, resuelto aquí (sin estrechar la variante dentro de closures).
    const deLaVariante: Record<string, string | null> =
      variante.tipo === 'APROBACION'
        ? { eventLogId: variante.eventLogId, attemptId: variante.attemptId, reason: variante.motivo }
        : variante.tipo === 'COLISION_DE_REFERENCIA'
          ? { paymentId: variante.paymentId, reason: 'REFERENCE_COLLISION_AFTER_RELEASE', origen: variante.origen }
          : variante.tipo === 'AFIRMACION_DE_LA_TERMINAL'
            ? { reason: 'TERMINAL_CLAIMED_SUCCESS', origen: variante.origen }
            : { reportedPaymentId: variante.paymentId, origen: variante.origen }
    // La marca de cada variante: el código que se escribe, la llave del sobre, la acción del asiento y los textos. Los dos de
    // la ronda 1 y 2 conservan su contrato EXACTO (asunto, primera línea y forma de `data`).
    const marca = MARCA_DE_LA_RETENCION[variante.tipo]
    // Ronda 3 (P1-B): la contradicción de identidad se decide BAJO los candados y se grita DESPUÉS, sin escribir nada.
    let contradiccion: string | null = null
    try {
      // Sólo una fila LIBERADA sin cobro es asunto de esta regla; las demás (en la ventana, retenidas, cerradas) ya tienen quien
      // las decida.
      const vista = await prisma.terminalPaymentRequest.findFirst({ where: { requestId, venueId } })
      if (!vista || !liberadaSinCobroReversible(vista)) return 'NOT_APPLICABLE'
      // Ronda 3 (P1-C): sin afirmación en el sobre no hay nada que retener por esta variante — y no se abre transacción. Es el
      // espejo del veto de la ventana (`afirmacionDeLaTerminal` / `SIN_AFIRMACION_DE_LA_TERMINAL_SQL`), que el CAS revalida.
      if (variante.tipo === 'AFIRMACION_DE_LA_TERMINAL' && !afirmacionDeLaTerminal(vista.resultJson)) return 'NOT_APPLICABLE'

      type Retenida = {
        row: FilaDeCobroRemoto
        previousFailureCode: string
        otros: number | null
        solicitudesSinDesenlace: number | null
        ligados: string[]
        afirmacion: Record<string, unknown> | null
      }
      const retenida = await prisma.$transaction(async (tx): Promise<Retenida | null> => {
        await candadoDeSolicitud(tx, requestId)
        const attemptIds = (await tx.terminalPaymentAttemptLink.findMany({ where: { requestId, venueId }, select: { attemptId: true } }))
          .map(l => l.attemptId)
          .sort()
        for (const attemptId of attemptIds) await candadoDeIntento(tx, attemptId)
        // Relectura BAJO los candados: la ventana, el cajero o el cierre común pudieron moverla entre la vista y aquí.
        const row = await tx.terminalPaymentRequest.findFirst({ where: { requestId, venueId } })
        if (!row || !liberadaSinCobroReversible(row)) return null
        const previousFailureCode = row.failureCode as string
        // Los Payments ligados, leídos BAJO los candados: la misma pregunta que el CAS de la variante del cobro sin ligar.
        const ligados = variante.tipo === 'PAGO_SIN_LIGAR' ? (await pagosLigados(tx, requestId, venueId)).map(p => p.id) : []
        // La afirmación de la terminal, leída BAJO los candados: es lo que el CAS de su variante revalida en la escritura.
        const afirmacion = variante.tipo === 'AFIRMACION_DE_LA_TERMINAL' ? afirmacionDeLaTerminal(row.resultJson) : null
        // 🔴 Ronda 3 (P1-B), regla T10: la EVIDENCIA la lee el servidor —nunca se le cree al cuerpo del cliente— y su
        // procedencia se juzga con la MISMA precedencia y la MISMA función que el cierre por REST. Sin evidencia en la base no
        // hay señal (NOT_APPLICABLE); con identidad que no corresponde, la fila NO se toca.
        if (variante.tipo === 'COLISION_DE_REFERENCIA') {
          const evidencia = await tx.payment.findFirst({
            where: { id: variante.paymentId, venueId },
            select: { processorData: true, terminalPaymentRequestId: true, terminal: { select: { serialNumber: true } } },
          })
          if (!evidencia) return null
          const procedencia = procedenciaDelPagoDeSolicitud(
            evidencia as PagoConProcedencia,
            { requestId, orderId: row.orderId, terminalId: row.terminalId },
            { fase: 'ligar', capturedBySerial: variante.capturedBySerial },
          )
          if (!procedencia.acreditada) {
            contradiccion = procedencia.reason
            return null
          }
        }
        // Desde cuándo contar: el instante que dejó escrito QUIEN liberó (la ventana o la declaración del cajero, según el código);
        // `updatedAt` sólo de respaldo. Los conteos son informativos — puede haber abonos parciales legítimos; quien revisa decide.
        const liberadaEn =
          (previousFailureCode === 'OPERATOR_RECONCILED_NO_CHARGE'
            ? instanteDeDeclaracion(row.resultJson)
            : instanteDeLiberacionPorVentana(row.resultJson)) ?? row.updatedAt
        const otros = row.orderId
          ? await tx.payment.count({
              where: {
                ...COBRO_CON_TARJETA_SIN_REEMBOLSO,
                venueId,
                orderId: row.orderId,
                ...(ligados.length > 0 ? { id: { notIn: ligados } } : {}),
                createdAt: { gt: liberadaEn },
              },
            })
          : null
        // Ronda 2 (minor): un recobro EN VUELO —otra solicitud de la misma orden, admitida después de liberar y todavía sin
        // desenlace— es lo que más le importa a quien revisa: puede estar cobrándose ahora mismo. Campo aparte, aditivo.
        const solicitudesSinDesenlace = row.orderId
          ? await tx.terminalPaymentRequest.count({
              where: {
                ...UNRESOLVED_FINANCIAL_OUTCOME,
                venueId,
                orderId: row.orderId,
                requestId: { not: requestId },
                createdAt: { gt: liberadaEn },
              },
            })
          : null
        const ahora = new Date().toISOString()
        const detalle = {
          ...(variante.tipo === 'PAGO_SIN_LIGAR' ? { paymentIds: ligados } : {}),
          ...(afirmacion ? { claimedSuccess: afirmacion } : {}),
          ...deLaVariante,
          previousFailureCode,
          releasedAt: liberadaEn.toISOString(),
          otherCardPaymentsOnOrderAfterRelease: otros,
          otherUnresolvedRequestsOnOrderAfterRelease: solicitudesSinDesenlace,
          // `heldAt` es el nombre histórico de las dos primeras variantes; las nuevas lo llaman `at` (el del brief).
          ...(marca.instante === 'at' ? { at: ahora } : { heldAt: ahora }),
        }
        // El sobre se FUNDE (jsonb `||`) sobre el vigente: conserva la liberación, la declaración y el sobre de la terminal, y
        // deja de decir «se puede volver a cobrar» (la réplica y el GET leen `errorMessage` de un sobre `timeout`).
        const sobreRetenido = {
          requestId,
          status: 'timeout',
          outcomeEvidence: null,
          errorMessage: marca.mensaje,
          [marca.claveDelSobre]: detalle,
        }
        // La evidencia de la variante NO-aprobación, evaluada EN la escritura: exactamente lo que el veto de la ventana habría
        // visto un instante antes de liberar. Se arma AQUÍ, bajo los candados, junto al CAS que la usa.
        const evidenciaDeLaRetencion =
          variante.tipo === 'PAGO_SIN_LIGAR'
            ? hayPagoLigadoSql(requestId, venueId)
            : variante.tipo === 'COLISION_DE_REFERENCIA'
              ? hayEvidenciaDeConciliacionSql(requestId, venueId)
              : Prisma.sql`NOT (${SIN_AFIRMACION_DE_LA_TERMINAL_SQL})`
        const n = porAprobacion
          ? await tx.$executeRaw`
          UPDATE "TerminalPaymentRequest"
          SET "status" = 'TIMED_OUT', "failureCode" = 'BANK_APPROVED_AWAITING_PAYMENT',
              "resultJson" = coalesce("resultJson", '{}'::jsonb) || ${JSON.stringify(sobreRetenido)}::jsonb,
              "updatedAt" = (NOW() AT TIME ZONE 'UTC')
          WHERE "id" = ${row.id} AND "status" = 'FAILED' AND "failureCode" = ${previousFailureCode} AND "paymentId" IS NULL
            AND ${hayAprobadoVinculadoSql(requestId, venueId)}
            AND ${sinPagoLigadoSql(requestId, venueId)}`
          : await tx.$executeRaw`
          UPDATE "TerminalPaymentRequest"
          SET "status" = 'TIMED_OUT', "failureCode" = 'PAYMENT_UNBOUND_AWAITING_REVIEW',
              "resultJson" = coalesce("resultJson", '{}'::jsonb) || ${JSON.stringify(sobreRetenido)}::jsonb,
              "updatedAt" = (NOW() AT TIME ZONE 'UTC')
          WHERE "id" = ${row.id} AND "status" = 'FAILED' AND "failureCode" = ${previousFailureCode} AND "paymentId" IS NULL
            AND ${evidenciaDeLaRetencion}`
        if (n !== 1) return null
        // Asiento DENTRO de la transacción: una re-retención = un asiento (`logAction` abriría su propia conexión).
        await tx.activityLog.create({
          data: {
            action: marca.accion,
            entity: 'TerminalPaymentRequest',
            entityId: row.id,
            venueId,
            data: {
              requestId,
              ...(variante.tipo === 'PAGO_SIN_LIGAR' ? { paymentIds: ligados } : {}),
              ...(afirmacion ? { claimedSuccess: afirmacion as Prisma.InputJsonValue } : {}),
              ...deLaVariante,
              previousFailureCode,
              otherCardPaymentsOnOrderAfterRelease: otros,
              otherUnresolvedRequestsOnOrderAfterRelease: solicitudesSinDesenlace,
              terminalId: row.terminalId,
              orderId: row.orderId,
              amountCents: row.amountCents,
              releasedAt: liberadaEn.toISOString(),
            },
          },
        })
        return { row, previousFailureCode, otros, solicitudesSinDesenlace, ligados, afirmacion }
      }, OPCIONES_DE_TRANSACCION_DEL_INTENTO)
      if (!retenida) {
        // Ronda 3 (P1-B): la señal existe pero la trae quien no es la terminal de la solicitud. No se escribe nada y se grita:
        // es una contradicción que alguien tiene que mirar, no un reintento.
        if (contradiccion) {
          logger.error(
            '🚨 [TerminalPayment] A reconciliation evidence claims a RELEASED request from a terminal that does not own it — row untouched',
            {
              requestId,
              venueId,
              paymentId: variante.tipo === 'COLISION_DE_REFERENCIA' ? variante.paymentId : null,
              reason: contradiccion,
            },
          )
          return 'IDENTITY_MISMATCH'
        }
        return 'NOT_APPLICABLE'
      }

      const { row, previousFailureCode, otros, solicitudesSinDesenlace, ligados, afirmacion } = retenida
      const monto = `$${(row.amountCents / 100).toFixed(2)}`
      const liberacion =
        previousFailureCode === 'OPERATOR_RECONCILED_NO_CHARGE'
          ? 'el cajero declarara que no se presentó tarjeta'
          : 'la ventana de 30 s lo liberara'
      const lineaDeCobros =
        otros === null
          ? 'Sin orden ligada: no se pudo contar otros cobros.'
          : otros > 0
            ? `🔴 La orden ${row.orderId} tiene ${otros} cobro(s) con tarjeta registrados después de liberarla: revisar si hay que devolver uno.`
            : `La orden ${row.orderId} tiene ${otros} cobro(s) con tarjeta posteriores a la liberación.`
      // `typeof` y no `!== null`: sin orden no hay línea (la de arriba ya lo dice).
      const lineasDeRecobro =
        typeof solicitudesSinDesenlace !== 'number'
          ? []
          : solicitudesSinDesenlace > 0
            ? [
                `🔴 La orden ${row.orderId} tiene ${solicitudesSinDesenlace} solicitud(es) de cobro sin desenlace admitida(s) después de liberarla (un recobro en vuelo): revisarla(s) antes de devolver o conciliar.`,
              ]
            : [`La orden ${row.orderId} tiene 0 solicitud(es) de cobro sin desenlace admitidas después de liberarla.`]
      const contexto = {
        requestId,
        venueId,
        ...(variante.tipo === 'PAGO_SIN_LIGAR' ? { paymentIds: ligados } : {}),
        ...(afirmacion ? { claimedSuccess: afirmacion } : {}),
        ...deLaVariante,
        previousFailureCode,
        terminalId: row.terminalId,
        orderId: row.orderId,
        amountCents: row.amountCents,
        otherCardPaymentsOnOrderAfterRelease: otros,
        otherUnresolvedRequestsOnOrderAfterRelease: solicitudesSinDesenlace,
      }
      // Ronda 3: las dos señales nuevas. Mismo cuerpo (monto, cobros posteriores, recobros en vuelo y qué hacer) y su propia
      // primera línea: la del brief para la colisión, y la de la afirmación de la terminal.
      if (variante.tipo === 'COLISION_DE_REFERENCIA' || variante.tipo === 'AFIRMACION_DE_LA_TERMINAL') {
        logger.error(`🚨 [TerminalPayment] ${marca.grito}`, contexto)
        void sendOpsAlert({
          subject: `${marca.asunto} — ${row.terminalId}`,
          lines: [
            variante.tipo === 'COLISION_DE_REFERENCIA'
              ? `Un registro con la referencia de otro cobro (evidencia ${variante.paymentId}) llegó sobre la solicitud ${requestId} de ${monto} (orden ${row.orderId ?? 'sin orden'}) después de que ${liberacion}, y quedó como evidencia pendiente (origen ${variante.origen}).`
              : `La terminal AFIRMÓ haber cobrado la solicitud ${requestId} de ${monto} (orden ${row.orderId ?? 'sin orden'}) después de que ${liberacion}, y no hay Payment que lo acredite (${JSON.stringify(afirmacion ?? {})}).`,
            lineaDeCobros,
            ...lineasDeRecobro,
            'La solicitud volvió a TIMED_OUT/PAYMENT_UNBOUND_AWAITING_REVIEW: la venta queda bloqueada y la terminal se suelta a los 20 min. Confirmar en el portal del procesador si hubo cargo y conciliar a mano.',
          ],
        })
        return 'HELD'
      }
      if (variante.tipo === 'APROBACION') {
        logger.error(
          '🚨 [TerminalPayment] The bank approved a charge AFTER the request was released (window/cashier) and no Payment was created — request held again',
          contexto,
        )
        // Correo DESPUÉS del commit y sin `await` encadenado (mismo idioma que la aprobación tardía): `sendOpsAlert` nunca rechaza.
        void sendOpsAlert({
          subject: `Aprobación del banco sobre un cobro ya liberado — ${row.terminalId}`,
          lines: [
            `El banco aprobó el cobro de ${monto} (requestId ${requestId}, orden ${row.orderId ?? 'sin orden'}) después de que ${liberacion}, y el Payment no se creó (${variante.motivo}).`,
            lineaDeCobros,
            ...lineasDeRecobro,
            'La solicitud volvió a TIMED_OUT/BANK_APPROVED_AWAITING_PAYMENT: la venta queda bloqueada y la terminal se suelta a los 20 min. ' +
              (esFolioDelMotor(variante.attemptId)
                ? 'Es del motor propio: a los 90 s del aviso se registra solo' +
                  // El aviso al dueño sale si lo soltó el SERVIDOR; con la declaración del cajero, no (`instanteDeLiberacionPorVentana`).
                  (previousFailureCode === 'OPERATOR_RECONCILED_NO_CHARGE'
                    ? '. Avísale al dueño: a él no le llega. '
                    : ' y se le avisa al dueño. ') +
                  'Si algo no cuadra, a los 30 min abre su caso en «Casos de dinero».'
                : `Revisar el evento ${variante.eventLogId} y conciliar a mano.`),
          ],
        })
        return 'HELD'
      }
      logger.error(
        '🚨 [TerminalPayment] A card Payment linked to the request arrived AFTER it was released (window/cashier) and could not be bound — request held for review',
        contexto,
      )
      void sendOpsAlert({
        subject: `Cobro con tarjeta sin ligar sobre un cobro ya liberado — ${row.terminalId}`,
        lines: [
          `Llegó un cobro con tarjeta (${ligados.join(', ') || variante.paymentId || 'sin id'}) ligado a la solicitud ${requestId} de ${monto} (orden ${row.orderId ?? 'sin orden'}) después de que ${liberacion}, y no se pudo ligar (origen ${variante.origen}).`,
          lineaDeCobros,
          ...lineasDeRecobro,
          'La solicitud volvió a TIMED_OUT/PAYMENT_UNBOUND_AWAITING_REVIEW: la venta queda bloqueada y la terminal se suelta a los 20 min. Revisar el Payment (terminal, orden o contrato) y conciliar a mano.',
        ],
      })
      return 'HELD'
    } catch (err) {
      // 55P03 (candado ocupado) o base caída: no se decide. Nada se escribió — quien llama reintenta (el evento sigue PENDING; el
      // siguiente registro, el webhook repetido o el barrido la vuelven a pedir).
      logger.warn(
        porAprobacion
          ? '⏱️ [TerminalPayment] re-hold of a released request after a bank approval deferred — the event retries it'
          : variante.tipo === 'PAGO_SIN_LIGAR'
            ? '⏱️ [TerminalPayment] re-hold of a released request with an unbound card payment deferred — the next caller retries it'
            : `⏱️ [TerminalPayment] re-hold of a released request (${variante.tipo}) deferred — the next caller retries it`,
        { requestId, venueId, ...deLaVariante, error: err instanceof Error ? err.message : String(err) },
      )
      return 'DEFERRED'
    }
  }

  /** Respaldo durable del temporizador (reinicios, instancia distinta). Cada pasada del watchdog. */
  async releaseUnprovenNegativesAfterWindow(
    now: Date = new Date(),
  ): Promise<{ released: number; reconciled: number; held: number; heldUnbound: number }> {
    const cutoff = new Date(now.getTime() - UNPROVEN_NEGATIVE_WINDOW_MS)
    // SQL crudo a propósito: «existe `resultJson.terminalResult`» no se expresa con los filtros JSON de Prisma.
    // 🔴 `utcTs`, nunca el `Date` pelón: la columna guarda UTC sin zona y un bind crudo se compara con la zona de la SESIÓN.
    const filas = await retry(
      () =>
        prisma.$queryRaw<{ requestId: string; venueId: string }[]>`
          SELECT "requestId", "venueId" FROM "TerminalPaymentRequest"
          WHERE "status" = 'TIMED_OUT' AND "failureCode" IS NULL AND "paymentId" IS NULL
            AND "resultJson"->>'status' = 'timeout' AND jsonb_typeof("resultJson"->'terminalResult') = 'object'
            AND jsonb_typeof("resultJson"->'terminalResult'->'status') = 'string'
            AND ${SIN_AFIRMACION_DE_LA_TERMINAL_SQL}
            AND "updatedAt" <= ${utcTs(cutoff)}
          ORDER BY "updatedAt" ASC
          LIMIT 200`,
      { retries: 3, shouldRetry: shouldRetryDbConnectionError, context: 'terminal-payment-watchdog:findUnprovenNegatives' },
    )
    // Codex r5 (P1-N5, parte 4): las filas de la ventana en cuyo sobre la terminal AFIRMÓ cobrar (el CAS de estado del `success`
    // degradado se agotó) no son negativos elegibles —el SQL de arriba las excluye, como `esNegativoSinEvidencia`— pero tampoco
    // pueden quedarse sin salida cuando el temporizador en proceso ya no existe (reinicio): se les pasa por la misma decisión, que
    // las marca UNA vez como retenidas para revisión; el destrabe de los 20 min de abajo las cubre.
    const afirmadas = await retry(
      () =>
        prisma.$queryRaw<{ requestId: string; venueId: string }[]>`
          SELECT "requestId", "venueId" FROM "TerminalPaymentRequest"
          WHERE "status" = 'TIMED_OUT' AND "failureCode" IS NULL AND "paymentId" IS NULL
            AND NOT (${SIN_AFIRMACION_DE_LA_TERMINAL_SQL})
            AND "updatedAt" <= ${utcTs(cutoff)}
          ORDER BY "updatedAt" ASC
          LIMIT 200`,
      { retries: 3, shouldRetry: shouldRetryDbConnectionError, context: 'terminal-payment-watchdog:findClaimedInWindow' },
    )
    let released = 0
    /**
     * A8: filas en las que la ventana soltó SÓLO la ranura porque el aviso del banco de sus cuentas no está comprobado. Va al log de
     * la pasada y NO al resumen que se devuelve: ese resumen cuenta desenlaces de la ventana y su forma la fijan sus pruebas.
     */
    let slotReleased = 0
    let reconciled = 0
    let held = 0
    let heldUnbound = 0
    for (const f of [...filas, ...afirmadas]) {
      const r = await this.releaseUnprovenNegative(f.requestId, f.venueId, 'WATCHDOG', now)
      if (r === 'RELEASED') released += 1
      if (r === 'SLOT_RELEASED_UNPROVEN_WEBHOOK') slotReleased += 1
      if (r === 'RECONCILED') reconciled += 1
      if (r === 'HELD_BY_BANK_EVIDENCE') held += 1
      if (r === 'HELD_BY_UNBOUND_PAYMENT') heldUnbound += 1
    }
    if (released + slotReleased + reconciled + held + heldUnbound > 0)
      logger.info('⏱️ [Terminal-payment watchdog] confirmation window sweep', { released, slotReleased, reconciled, held, heldUnbound })

    // Retención ACOTADA (mismo plazo que el destrabe de la ranura del 12-sep): una fila retenida por evidencia bancaria cuyo
    // Payment S4 no logra crear (importe distinto, registrador caído), o por un Payment ligado que no se pudo LIGAR (Codex r2,
    // P2-N1), suelta LA RANURA a los 20 min como `AUTO_RELEASED` — la VENTA sigue bloqueada (TIMED_OUT es UNRESOLVED) y el
    // barrido de 30 min de `RELEASE_FAILURE_CODES` la concilia si el Payment aparece o se vuelve ligable.
    // 🔴 S2-bis (A4, Codex r2-5): con el cese de la ejecución ACREDITADO por la terminal nueva (`executionClosedAt`, A3) no hay que
    // esperar los 20 min — el aparato ya no cobra nada: se suelta la RANURA de inmediato (motivo `EXECUTION_CLOSED`). La VENTA
    // sigue cercada igual y nunca se declara «no se cobró»: el dinero pendiente de conciliar manda.
    // A4b: se queda aunque exista el destrabe general tras el cese (`soltarRanuraTrasCierre`): ése es el de las filas UNKNOWN
    // (el de 20 min de S4); éstas son TIMED_OUT RETENIDAS por la ventana con dinero que conciliar, y su aviso a operaciones dice cuál.
    const retenidas = await prisma.$queryRaw<
      {
        id: string
        requestId: string
        venueId: string
        terminalId: string
        orderId: string | null
        amountCents: number
        failureCode: string
        motivo: string | null
        cerrada: boolean
      }[]
    >`
      SELECT t."id", t."requestId", t."venueId", t."terminalId", t."orderId", t."amountCents", t."failureCode",
        -- B0-1 · fix round 1: el MOTIVO de la retención de la ventana (vive en su asiento), para que el aviso no diga
        -- «Payment ligado» cuando lo que la retuvo fue una contradicción de procedencia o una conciliación pendiente.
        (SELECT a."data"->>'reason' FROM "ActivityLog" a
          WHERE a."entity" = 'TerminalPaymentRequest' AND a."entityId" = t."id"
            AND a."action" = 'TERMINAL_PAYMENT_WINDOW_HELD_BY_UNBOUND_PAYMENT'
          ORDER BY a."createdAt" DESC LIMIT 1) AS "motivo",
        t."executionClosedAt" IS NOT NULL AS "cerrada"
      FROM "TerminalPaymentRequest" t
      WHERE "status" = 'TIMED_OUT' AND "failureCode" IN (${Prisma.join([...MARCADORES_DE_RETENCION_DE_LA_VENTANA])}) AND "paymentId" IS NULL
        AND ("updatedAt" <= ${utcTs(new Date(now.getTime() - UNKNOWN_AUTO_RELEASE_GRACE_MS))} OR "executionClosedAt" IS NOT NULL)
      ORDER BY "updatedAt" ASC, "id" ASC LIMIT 100`
    for (const r of retenidas) {
      const soltada = await prisma.terminalPaymentRequest.updateMany({
        where: { id: r.id, status: TerminalPaymentRequestStatus.TIMED_OUT, failureCode: r.failureCode, paymentId: null },
        data: { failureCode: 'AUTO_RELEASED' },
      })
      if (soltada.count === 0) continue
      const porBanco = r.failureCode === 'BANK_APPROVED_AWAITING_PAYMENT'
      const motivo = porBanco ? null : r.motivo
      const en20 = r.cerrada ? '' : ' en 20 min'
      const cobro = `cobro de $${(r.amountCents / 100).toFixed(2)} (requestId ${r.requestId}, orden ${r.orderId ?? 'sin orden'})`
      // El texto depende de QUÉ retuvo la fila: sólo PAYMENT_UNBOUND «de siempre» tiene un Payment ligado que revisar.
      const aviso = porBanco
        ? {
            log: 'an approved bank event and still no Payment',
            asunto: 'con aprobación bancaria sin Payment',
            hecho: `El banco aprobó el ${cobro} y el Payment no se pudo crear${en20}.`,
            revisar: 'revisar el evento del webhook (importe distinto o registrador)',
          }
        : motivo === 'PROVENANCE_CONTRADICTION'
          ? {
              log: 'a bank approval of that attempt in another venue or terminal',
              asunto: 'porque el banco aprobó ese intento en otro negocio o terminal',
              hecho: `El banco aprobó ese intento en otro negocio o terminal (${cobro}).`,
              revisar: 'revisar en el procesador antes de cobrar otra vez',
            }
          : motivo === 'RECONCILIATION_EVIDENCE'
            ? {
                log: 'a pending reconciliation payment tied to the request',
                asunto: 'con un cobro pendiente de conciliar',
                hecho: `Hay un cobro pendiente de conciliar ligado a esta solicitud (${cobro}).`,
                revisar: 'revisar ese cobro pendiente de conciliar',
              }
            : {
                log: 'a linked Payment nobody could bind',
                asunto: 'con un Payment ligado que nadie pudo conciliar',
                hecho: `Existe un Payment ligado al ${cobro} que no se pudo atribuir a esta terminal${en20}.`,
                revisar: 'revisar el Payment (terminal, orden o contrato)',
              }
      logger.error(
        `🚨 [Terminal-payment watchdog] Slot released ${r.cerrada ? 'once the terminal certified it stopped executing' : 'after 20 min'} with ${aviso.log} — the ORDER stays blocked`,
        {
          requestId: r.requestId,
          venueId: r.venueId,
          terminalId: r.terminalId,
          orderId: r.orderId,
          marcador: r.failureCode,
          motivo,
        },
      )
      await logAction({
        staffId: null,
        venueId: r.venueId,
        action: 'TERMINAL_PAYMENT_AUTO_RELEASED',
        entity: 'TerminalPaymentRequest',
        entityId: r.id,
        data: {
          requestId: r.requestId,
          terminalId: r.terminalId,
          orderId: r.orderId,
          amountCents: r.amountCents,
          reason: r.cerrada ? 'EXECUTION_CLOSED' : `${r.failureCode}_20MIN`,
          ...(r.cerrada ? { marcador: r.failureCode } : {}),
        },
      })
      // `sendOpsAlert` nunca rechaza (atrapa por dentro): mismo idioma que el resto de este archivo.
      void sendOpsAlert({
        subject: `Terminal ${r.terminalId} liberada ${r.cerrada ? 'al acreditar que ya no cobraba' : 'tras 20 min'} ${aviso.asunto} (${r.venueId})`,
        lines: [
          aviso.hecho,
          `Marcador degradado: ${r.failureCode}${motivo ? ` (${motivo})` : ''} → AUTO_RELEASED. El servidor liberó LA TERMINAL. La VENTA sigue protegida: ${aviso.revisar} y conciliar a mano.`,
        ],
      })
    }
    return { released, reconciled, held, heldUnbound }
  }

  /**
   * Qué se hace con UNA fila ya liberada sobre la que hay dinero: primero el cierre COMÚN (si el Payment es atribuible la
   * fila se CONCILIA a COMPLETED, que es lo correcto y lo que ya hacía el barrido de 30 min), y sólo si no se pudo LIGAR —o
   * si no hay Payment atribuible pero SÍ uno ligado (la guarda G1 tras liberar)— se RE-RETIENE para revisión.
   *
   * Ronda 3 (P1-A): vive en UN sitio porque ahora lo comparten el barrido de 30 min y la RED DURABLE. Si cada uno tuviera su
   * copia, el de la red podría acabar reteniendo para revisión un cobro que el otro habría conciliado — dos veredictos
   * distintos sobre el mismo dinero según quién llegara primero.
   */
  private async conciliarORetenerLiberada(
    row: FilaDeCobroRemoto,
    origen: OrigenDeRetencionPorPago,
  ): Promise<'RECONCILED' | 'HELD' | 'NADA'> {
    const retener = async (paymentId: string) =>
      (await this.retenerSolicitudLiberadaPorPagoSinLigar({ requestId: row.requestId, venueId: row.venueId, paymentId, origen })) === 'HELD'
        ? ('HELD' as const)
        : ('NADA' as const)
    const payment = await this.findReconcilablePayment(row)
    if (payment) {
      const cierre = await prisma.$transaction(tx =>
        this.closeRowFromPaymentTx(tx, row.requestId, payment.id, row.venueId, undefined, 'REST'),
      )
      if (cierre.bound) {
        avisarAprobacionTardiaTrasVentana(cierre, {
          requestId: row.requestId,
          venueId: row.venueId,
          paymentId: payment.id,
          terminalId: row.terminalId,
          orderId: row.orderId,
        })
        return 'RECONCILED'
      }
      if (cierre.reason === 'ALREADY_BOUND') return 'NADA'
      return retener(payment.id)
    }
    // G1 tras liberar: `findReconcilablePayment` descarta el Payment atribuido a otra terminal/origen, pero sigue LIGADO.
    const [ligado] = await pagosLigados(prisma, row.requestId, row.venueId)
    return ligado ? retener(ligado.id) : 'NADA'
  }

  /**
   * 🔴 Ronda 3 (17-sep, P1-A) y RONDA 4 (P1-B y P1-C(a), Codex r9). LA RED DURABLE.
   *
   * El barrido de liberadas de arriba filtra por `updatedAt` reciente (30 min), así que una señal positiva que apareciera
   * DESPUÉS no re-retenía nada: bastaba un registro encolado tardío sin socket ni webhook posteriores, o un intento previo
   * que salió `DEFERRED`. Esto contesta «¿hay alguna señal de que este cobro SÍ ocurrió?» sin depender de esa ventana ni de
   * que algo vuelva a pasar por ahí: **para CUALQUIERA de las tres señales sobre una solicitud liberada, la fila queda
   * re-retenida al alcanzarla el recorrido del watchdog**, que continúa entre pasadas al topar el límite.
   *
   * 🔑 Ronda 4 — la causa de fondo, y por eso el selector dejó de mirar SÓLO el Payment: `DEFERRED` («no pude ahora») no
   * tenía quién lo reintentara. La red de la ronda 3 sólo recogía las liberadas con un `Payment` COMPLETED ligado, así que
   * las dos señales que NO producen Payment se quedaban fuera para siempre:
   *
   *  · `ligado`    — un cobro con tarjeta COMPLETED ligado por cualquiera de sus tres identidades (`pagoLigadoDeLaFilaSql`);
   *  · `colision`  — la EVIDENCIA PENDING que el servidor escribe al detectar una colisión de referencia o una posible
   *                  segunda captura (`evidenciaDeConciliacionDeLaFilaSql`); no liga por ninguna identidad, por eso no la
   *                  veía nadie;
   *  · `afirmacion`— la propia terminal AFIRMÓ haber cobrado (`claimedSuccess` durable en el sobre), sin Payment que lo
   *                  acredite. Es una prueba sobre la MISMA fila, así que no cuesta un LATERAL.
   *
   * Coste acotado por construcción, igual que antes: NO pregunta fila por fila. Es UNA consulta por lote, el MISMO recorrido,
   * el MISMO keyset `(createdAt, id)` —índice `TerminalPaymentRequest_recovery_cursor_idx`—, el MISMO tamaño de lote y el
   * MISMO tope de lotes que el barrido de 30 min. En la pasada normal devuelve 0 filas y es UNA consulta. Las dos ramas
   * correlacionadas entran por sus índices (`Payment_terminalPaymentRequestId_idx`, `Payment_terminal_request_recovery_idx`,
   * `Payment_venueId_idempotencyKey_key`) y la tercera es una prueba jsonb sobre la fila que ya se leyó.
   *
   * Horizonte de 7 días por `createdAt` (no por `updatedAt`, que la propia re-retención mueve): acota el recorrido y cubre con
   * holgura el peor caso medido de registro tardío (65 s – 3 h). Una liberada más antigua que eso ya no es materia del
   * barrido automático: queda para conciliación manual, y se declara.
   */
  private async retenerLiberadasConSenalPositiva(now: Date = new Date()): Promise<{ conPago: number; sinPago: number }> {
    type Fila = {
      requestId: string
      venueId: string
      createdAt: Date
      id: string
      paymentId: string | null
      aprobacionId: string | null
      aprobacionAttemptId: string | null
      /**
       * Ronda 5: el CONJUNTO acotado de evidencias de colisión, no «la primera» (`NULL` cuando no hay ninguna). Ronda 6: es la
       * PÁGINA que sigue al cursor, en el orden de la base, con UNA de más para saber si hay página siguiente.
       */
      evidenciaIds: string[] | null
      afirmacion: boolean
      /** Ronda 6: hasta qué evidencia recorrió ya la red esta solicitud (`NULL` = desde el principio). */
      cursorDeEvidencias: string | null
    }
    const horizonte = new Date(now.getTime() - HORIZONTE_DE_LA_RED_DURABLE_MS)
    let cursor: { createdAt: Date; id: string } | null = this.positivasCursor
    const retenidas = { conPago: 0, sinPago: 0 }
    // La afirmación de la terminal, sobre la fila del recorrido: el MISMO cuerpo que el veto de la ventana y que el CAS.
    const hayAfirmacion = Prisma.sql`NOT (${sinAfirmacionDeLaTerminalSql(Prisma.raw('r."resultJson"'))})`
    for (let lote = 0; lote < LOTES_MAXIMOS_DE_LIBERADAS; lote++) {
      const desde: { createdAt: Date; id: string } | null = cursor
      // 🔴 `utcTs`, nunca un `Date` pelón: la columna guarda UTC sin zona y un bind crudo se compara con la zona de la SESIÓN.
      const keyset: Prisma.Sql = desde
        ? Prisma.sql`AND (r."createdAt" > ${utcTs(desde.createdAt)} OR (r."createdAt" = ${utcTs(desde.createdAt)} AND r."id" > ${desde.id}))`
        : Prisma.empty
      // `LEFT JOIN LATERAL` y no `EXISTS`: filtra igual (el `OR` de abajo exige al menos una señal) y de paso trae el id del
      // cobro y los de las evidencias para el aviso. Las dos piezas correlacionadas son LAS MISMAS que usan los CAS y el
      // EXPLAIN de la prueba de integración — nunca una copia.
      //
      // 🔴 Ronda 5 (Codex r10, P1-B): la evidencia viaja como CONJUNTO acotado (`array_agg` sobre las
      // `LIMITE_DE_EVIDENCIAS_DE_COLISION` primeras, `ORDER BY 1` para que el conjunto sea determinista), no como el `LIMIT 1`
      // de antes. La identidad acreditada de una evidencia NO se puede expresar aquí —la decide
      // `procedenciaDelPagoDeSolicitud`, bajo los candados, y reescribirla en SQL sería una SEGUNDA definición que puede
      // discrepar en los bordes (`deviceSerialNumber` no-cadena, serial vacío)—, así que lo que se arregla es la FORMA: se deja
      // de acotar antes de filtrar, y el recorrido decide. El filtro no cambia: `array_agg` sobre cero filas es `NULL`, o sea
      // exactamente el mismo `IS NOT NULL` que antes.
      //
      // 🔴 Ronda 6 (Codex r11, P1-B): la página es la que SIGUE al cursor persistido de la fila (`id > cursor ORDER BY id`),
      // con UNA de más para saber si hay página siguiente. El orden lo fija el AGREGADO (`array_agg(… ORDER BY …)`), no la
      // suerte del subquery: con cursor, el orden decide qué candidata se conserva ante un `DEFERRED`. Y la fila entra aunque
      // su página venga vacía si tiene cursor: es la única forma de REINICIARLO cuando el conjunto se agotó o cambió.
      const filas: Fila[] = await retry<Fila[]>(
        (): Promise<Fila[]> =>
          prisma.$queryRaw<Fila[]>`
            SELECT r."requestId", r."venueId", r."createdAt", r."id", /* liberadas-con-senal */
                   ligado."id" AS "paymentId", colision."ids" AS "evidenciaIds", (${hayAfirmacion}) AS "afirmacion",
                   aprobado."id" AS "aprobacionId", aprobado."attemptId" AS "aprobacionAttemptId",
                   r."collisionEvidenceCursor" AS "cursorDeEvidencias"
            FROM "TerminalPaymentRequest" r
            LEFT JOIN LATERAL (${pagoLigadoDeLaFilaSql('r')} LIMIT 1) ligado ON true
            LEFT JOIN LATERAL (${aprobadoVinculadoDeLaFilaSql('r')} ORDER BY e."createdAt", e."id" LIMIT 1) aprobado ON true
            LEFT JOIN LATERAL (
              SELECT array_agg(c."id" ORDER BY c."id") AS "ids"
              FROM (
                SELECT e."id" FROM (${evidenciaDeConciliacionDeLaFilaSql('r')}) e
                WHERE r."collisionEvidenceCursor" IS NULL OR e."id" > r."collisionEvidenceCursor"
                ORDER BY 1 LIMIT ${LIMITE_DE_EVIDENCIAS_DE_COLISION + 1}
              ) c
            ) colision ON true
            WHERE r."status" = 'FAILED' AND r."failureCode" IN (${Prisma.join([...CODIGOS_DE_LIBERACION_REVERSIBLE])})
              AND r."paymentId" IS NULL AND r."createdAt" >= ${utcTs(horizonte)}
              AND (ligado."id" IS NOT NULL OR aprobado."id" IS NOT NULL OR colision."ids" IS NOT NULL OR ${hayAfirmacion} OR r."collisionEvidenceCursor" IS NOT NULL)
              ${keyset}
            ORDER BY r."createdAt" ASC, r."id" ASC
            LIMIT ${TAMANO_DEL_LOTE_LIBERADAS}`,
        { retries: 3, shouldRetry: shouldRetryDbConnectionError, context: 'terminal-payment-watchdog:findReleasedWithPositiveSignal' },
      )
      for (const fila of filas) {
        // La consulta es sólo el SELECTOR barato (por eso una por lote); el VEREDICTO lo da el mismo camino que el barrido de
        // 30 min: conciliar si el cobro es atribuible, re-retener si está ligado y no se pudo ligar.
        const row = await prisma.terminalPaymentRequest.findFirst({ where: { requestId: fila.requestId, venueId: fila.venueId } })
        if (!row) continue
        // 🔴 El veredicto COMPARTIDO va PRIMERO, tenga o no cobro ligado el selector: `findReconcilablePayment` puede
        // encontrar un cobro que ninguna identidad etiquetó todavía, y cerrar la fila a COMPLETED es el desenlace correcto.
        const veredicto = await this.conciliarORetenerLiberada(row, 'BARRIDO_LIGADOS')
        if (veredicto === 'HELD') retenidas.conPago += 1
        if (veredicto !== 'NADA') continue
        if (fila.aprobacionId && fila.aprobacionAttemptId) {
          const aprobacion = await this.retenerSolicitudLiberadaPorAprobacion({
            requestId: fila.requestId,
            venueId: fila.venueId,
            attemptId: fila.aprobacionAttemptId,
            eventLogId: fila.aprobacionId,
            motivo: 'PROCESSING_ERROR',
          })
          if (aprobacion === 'HELD') retenidas.sinPago += 1
          if (aprobacion !== 'NOT_APPLICABLE') continue
        }
        // Sin dinero que conciliar ni que ligar: las señales que NO producen Payment, cada una por SU variante y SU CAS.
        if (await this.retenerPorSenalSinPago(row, fila)) retenidas.sinPago += 1
      }
      if (filas.length < TAMANO_DEL_LOTE_LIBERADAS) {
        this.positivasCursor = null
        return retenidas
      }
      const last: Fila = filas[filas.length - 1]
      cursor = { createdAt: last.createdAt, id: last.id }
      this.positivasCursor = cursor
      if (lote === LOTES_MAXIMOS_DE_LIBERADAS - 1)
        logger.warn('⚠️ [Terminal-payment watchdog] released-with-signal sweep hit the batch cap — the rest waits for the next pass', {
          lotes: LOTES_MAXIMOS_DE_LIBERADAS,
          filas: LOTES_MAXIMOS_DE_LIBERADAS * TAMANO_DEL_LOTE_LIBERADAS,
        })
    }
    return retenidas
  }

  /**
   * Ronda 4: las dos señales de la red que NO producen Payment, con las MISMAS variantes del núcleo (mismo marcador, mismo
   * CAS, mismo asiento) que usan sus caminos en vivo — aquí sólo cambia el ORIGEN (`BARRIDO_SENALES`).
   *
   * 🔴 La colisión pasa por la regla T10 igual que por REST, y aquí es más estricta: el barrido no aporta serial autenticado,
   * así que la identidad tiene que salir de lo DURABLE que escribió el servidor (`Payment.terminal` o
   * `processorData.deviceSerialNumber`, que el registrador siempre persiste). Si no corresponde, el núcleo no toca la fila y
   * grita — y esa contradicción se recuerda EN EL PROCESO (por EVIDENCIA, no por solicitud) para que el 🚨 no se repita en
   * cada pasada de 30 s: la evidencia no cambia, así que volver a gritarla no es información, es ruido que tapa alarmas
   * reales.
   *
   * 🔴 Ronda 5 (Codex r10, P1-B): se RECORREN las candidatas en vez de quedarse con la primera. Una evidencia que no acredita
   * identidad ya no puede tapar a otra que sí — antes la ajena se rechazaba (bien), se recordaba (bien) y el selector volvía a
   * devolver LA MISMA en cada pasada, así que la legítima no se examinaba jamás. Qué hace cada desenlace:
   *
   *  · `HELD`              — hecho: se para (dos legítimas no se procesan dos veces).
   *  · `IDENTITY_MISMATCH` — es de OTRA terminal: se recuerda y **se sigue buscando**. La fila ajena sigue intacta y el 🚨 se
   *                          emitió una vez; lo que cambia es que ya no cierra la puerta.
   *  · `DEFERRED`          — candado ocupado o base caída: no se recuerda (no es una contradicción) y se para, porque probar
   *                          otra candidata AHORA va a chocar con lo mismo. La pasada siguiente empieza de nuevo.
   *  · `NOT_APPLICABLE`    — o la fila dejó de estar liberada (ninguna candidata va a servir) o esa evidencia ya no consta en
   *                          la base (y entonces el selector deja de devolverla, así que la siguiente pasada prueba otra).
   *                          En los dos casos parar es correcto y se recupera solo.
   *
   * 🔴 Ronda 6 (Codex r11, P1-B): el recorrido AVANZA entre páginas con el cursor persistido de la fila, en los términos que
   * prescribió Codex. **Avanza** sobre cada evidencia examinada que resultó ajena y sobre las que la caché ya recordaba como
   * tales (una contradicción vieja no vuelve a gastar el cupo); ante `DEFERRED` o `NOT_APPLICABLE` **conserva** la candidata
   * —«no pude ahora» no es «ésta no sirve»—; y al **agotar** el conjunto (se recorrió la página entera y no había siguiente)
   * vuelve a `NULL`, para recoger evidencias con id anterior al punto donde quedó. La regla T10 sigue en el núcleo.
   *
   * Y si el conjunto se agota sin retener nada, la solicitud está ATASCADA por evidencias que no acreditan su terminal: ya no
   * es sólo un 🚨 en el log (Codex midió cero correos) — se avisa UNA vez por solicitud (`avisarEvidenciaSinIdentidad`).
   */
  private async retenerPorSenalSinPago(
    row: FilaDeCobroRemoto,
    senal: { evidenciaIds: string[] | null; afirmacion: boolean; cursorDeEvidencias?: string | null },
  ): Promise<boolean> {
    // La consulta trae UNA de más sólo para saber si hay página siguiente; se EXAMINAN como mucho el tope. «Acotado» tampoco
    // depende de que la consulta respete su `LIMIT`.
    const traidas = senal.evidenciaIds ?? []
    const pagina = traidas.slice(0, LIMITE_DE_EVIDENCIAS_DE_COLISION)
    const cursorLeido = senal.cursorDeEvidencias ?? null
    let cursor = cursorLeido
    let recorridas = 0
    for (const evidenciaId of pagina) {
      const clave = `${row.venueId}:${row.requestId}:${evidenciaId}`
      if (!this.contradiccionesDeLaRed.has(clave)) {
        const resultado = await this.retenerSolicitudLiberadaPorColisionDeReferencia({
          requestId: row.requestId,
          venueId: row.venueId,
          paymentId: evidenciaId,
          origen: 'BARRIDO_SENALES',
        })
        if (resultado === 'HELD') return true
        // DEFERRED o NOT_APPLICABLE: se para SIN pasar por encima — la candidata queda para la pasada siguiente.
        if (resultado !== 'IDENTITY_MISMATCH') break
        if (this.contradiccionesDeLaRed.size >= 10_000) this.contradiccionesDeLaRed.clear()
        this.contradiccionesDeLaRed.add(clave)
      }
      // Ajena, examinada ahora o recordada de antes: el cursor pasa por encima de ella.
      cursor = evidenciaId
      recorridas += 1
    }
    // Agotado = se recorrió la página ENTERA y la consulta no trajo una de más. Entonces el cursor vuelve al principio.
    const agotado = recorridas === pagina.length && traidas.length <= LIMITE_DE_EVIDENCIAS_DE_COLISION
    const cursorNuevo = agotado ? null : cursor
    if (cursorNuevo !== cursorLeido) await this.guardarCursorDeEvidencias(row, cursorLeido, cursorNuevo)
    if (
      senal.afirmacion &&
      (await this.retenerSolicitudLiberadaPorAfirmacionDeLaTerminal({
        requestId: row.requestId,
        venueId: row.venueId,
        origen: 'BARRIDO_SENALES',
      })) === 'HELD'
    )
      return true
    // `pagina.length > 0`: se examinaron evidencias en ESTA pasada. Una página vacía sólo llega aquí para reiniciar un cursor
    // (evidencias que desaparecieron o quedaron detrás de él): eso no prueba que la solicitud esté atascada.
    if (agotado && pagina.length > 0) await this.avisarEvidenciaSinIdentidad(row, pagina, cursorLeido !== null)
    return false
  }

  /**
   * Ronda 6: persiste hasta dónde recorrió la red durable las evidencias de una solicitud liberada. Es CONTABILIDAD del
   * barrido, no un cambio de la solicitud:
   *
   *  · no toca `updatedAt` — gobierna el barrido de 30 min y es la «última modificación real» de la fila; moverlo en cada
   *    pasada mantendría a una solicitud atascada dentro de ese barrido para siempre;
   *  · CAS sobre el valor LEÍDO (`IS NOT DISTINCT FROM`): si otra instancia ya lo movió, no se pisa con un valor viejo;
   *  · nunca lanza: un fallo aquí no puede tumbar la red para las demás solicitudes del lote. Perder una escritura sólo
   *    repite la página en la pasada siguiente (el núcleo es idempotente bajo sus candados y la caché ahorra el 🚨).
   */
  private async guardarCursorDeEvidencias(row: FilaDeCobroRemoto, anterior: string | null, nuevo: string | null): Promise<void> {
    try {
      await prisma.$executeRaw`
        UPDATE "TerminalPaymentRequest" SET "collisionEvidenceCursor" = ${nuevo}::text
        WHERE "id" = ${row.id} AND "collisionEvidenceCursor" IS NOT DISTINCT FROM ${anterior}::text`
    } catch (err) {
      logger.warn('⚠️ [Terminal-payment watchdog] no se pudo guardar el cursor de evidencias — la pasada siguiente repite la página', {
        requestId: row.requestId,
        venueId: row.venueId,
        anterior,
        nuevo,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }

  /**
   * Ronda 6 (el segundo hallazgo de Codex r11): una solicitud LIBERADA cuyas evidencias de colisión NO acreditan su terminal
   * se queda así —diciéndole al POS «Se puede volver a cobrar» con una posible segunda captura encima— y hasta ahora sólo lo
   * decía un 🚨 por evidencia en el log: `IDENTITY_MISMATCH` retorna antes del `sendOpsAlert`, que sólo corre tras una
   * retención efectiva. Codex midió cinco alarmas y cero correos.
   *
   * El equilibrio: **UN aviso por solicitud** (correo + asiento en la bitácora), cuando el recorrido AGOTA el conjunto sin
   * retener nada — no por evidencia (serían hasta N correos por un solo cobro, y podría salir antes de que la legítima que
   * viene detrás se examine) ni por pasada. El umbral es «se revisaron TODAS y ninguna acredita», no un conteo: una sola
   * evidencia ajena ya deja la venta liberada con el mismo riesgo, y un umbral de N silenciaría justo el caso más común.
   *
   * «Una vez» es DURABLE: `debeAuditar` busca el asiento en la bitácora, así que ni un reinicio ni otra instancia lo repiten
   * (salvo la carrera de dos instancias que ya aceptan los demás avisos de este archivo). Por eso el asiento se escribe
   * DIRECTO y ANTES del correo —como el de la re-retención—, no con `logAction`: aquí el asiento ES la memoria de «ya se
   * avisó», y `logAction` falla en silencio. Sin asiento no hay correo (un reinicio lo repetiría); se suelta la reserva en
   * proceso y la pasada siguiente reintenta los dos. Nunca lanza.
   */
  private async avisarEvidenciaSinIdentidad(row: FilaDeCobroRemoto, evidencias: string[], hubo: boolean): Promise<void> {
    const accion = 'TERMINAL_PAYMENT_EVIDENCE_NOT_ACCREDITED_AFTER_RELEASE'
    let reservado = false
    try {
      if (!(await this.debeAuditar(accion, row.id))) return
      reservado = true
      await prisma.activityLog.create({
        data: {
          staffId: null,
          venueId: row.venueId,
          action: accion,
          entity: 'TerminalPaymentRequest',
          entityId: row.id,
          data: {
            requestId: row.requestId,
            terminalId: row.terminalId,
            orderId: row.orderId,
            amountCents: row.amountCents,
            evidencePaymentIds: evidencias,
            previousPages: hubo,
          },
        },
      })
    } catch (err) {
      // La MISMA llave que reserva `debeAuditar` (`acción:fila`): soltarla es lo que deja reintentar en la pasada siguiente.
      if (reservado) this.anomaliasAuditadas.delete(`${accion}:${row.id}`)
      logger.warn('⚠️ [Terminal-payment watchdog] no se pudo auditar el aviso de evidencia sin identidad — se reintenta', {
        requestId: row.requestId,
        venueId: row.venueId,
        error: err instanceof Error ? err.message : String(err),
      })
      return
    }
    logger.error(
      '🚨 [TerminalPayment] A RELEASED request keeps collision evidence that never accredits its terminal — it stays released for review',
      { requestId: row.requestId, venueId: row.venueId, terminalId: row.terminalId, orderId: row.orderId, evidencePaymentIds: evidencias },
    )
    // `sendOpsAlert` nunca rechaza (atrapa por dentro): mismo idioma que el resto de este archivo.
    void sendOpsAlert({
      subject: `Cobro liberado con evidencia que no acredita su terminal — ${row.terminalId}`,
      lines: [
        `La solicitud ${row.requestId} de $${(row.amountCents / 100).toFixed(2)} (orden ${row.orderId ?? 'sin orden'}) sigue LIBERADA: el POS puede estar diciendo «Se puede volver a cobrar». Tiene evidencia de colisión de referencia que no acredita la terminal ${row.terminalId}, así que el servidor no la retuvo.`,
        `Evidencias revisadas en la última página (hasta ${LIMITE_DE_EVIDENCIAS_DE_COLISION}): ${evidencias.join(', ')}.${hubo ? ' Hubo más en páginas anteriores.' : ''}`,
        'Confirmar en el portal del procesador si hubo cargo y conciliar a mano. Este aviso se manda una sola vez por solicitud.',
      ],
    })
  }

  /**
   * Codex r1 (P1-B): recorre TODAS las filas de `where` por keyset (`updatedAt`, `id`), en lotes de 200 y con tope de 25 lotes
   * por pasada (5 000 filas; si se alcanza se avisa y el resto espera a la siguiente pasada). Sin cursor, el barrido releía las
   * primeras 200 en cada pasada y las de atrás —cuyo Payment sólo está etiquetado en `processorData`— podían cumplir los 30
   * minutos sin revisarse nunca.
   */
  private async paginarLiberadas(
    where: Prisma.TerminalPaymentRequestWhereInput,
    contexto: string,
    fn: (row: FilaDeCobroRemoto) => Promise<void>,
  ): Promise<void> {
    type Cursor = { updatedAt: Date; id: string } | null
    let cursor: Cursor = null
    for (let lote = 0; lote < LOTES_MAXIMOS_DE_LIBERADAS; lote++) {
      const desde: Cursor = cursor
      const rows: FilaDeCobroRemoto[] = await retry(
        () =>
          prisma.terminalPaymentRequest.findMany({
            where: desde
              ? { ...where, OR: [{ updatedAt: { gt: desde.updatedAt } }, { updatedAt: desde.updatedAt, id: { gt: desde.id } }] }
              : where,
            orderBy: [{ updatedAt: 'asc' }, { id: 'asc' }],
            take: TAMANO_DEL_LOTE_LIBERADAS,
          }),
        { retries: 3, shouldRetry: shouldRetryDbConnectionError, context: contexto },
      )
      for (const row of rows) await fn(row)
      if (rows.length < TAMANO_DEL_LOTE_LIBERADAS) return
      const last = rows[rows.length - 1]
      cursor = { updatedAt: last.updatedAt, id: last.id }
      if (lote === LOTES_MAXIMOS_DE_LIBERADAS - 1)
        logger.warn('⚠️ [Terminal-payment watchdog] released-rows sweep hit the batch cap — the rest waits for the next pass', {
          contexto,
          lotes: LOTES_MAXIMOS_DE_LIBERADAS,
          filas: LOTES_MAXIMOS_DE_LIBERADAS * TAMANO_DEL_LOTE_LIBERADAS,
        })
    }
  }

  /**
   * Reconcile UNKNOWN against recorded money. Connectivity stamps remain useful
   * diagnostics, but elapsed time and heartbeats never release an execution.
   * Previously released rows remain eligible for late financial reconciliation.
   */
  async reconcileUnknownRequests(now: Date = new Date()): Promise<{
    completed: number
    marked: number
    released: number
    lateReconciled: number
    aliasesRetirados: number
    /** Ronda 3 (P1-A): cuántas liberadas re-retuvo la RED DURABLE por un COBRO LIGADO (independiente de la ventana de 30 min). */
    heldWithLinkedPayment: number
    /** Ronda 4 (P1-B, P1-C): las que re-retuvo por una señal SIN Payment — evidencia de colisión o afirmación de la terminal. */
    heldWithoutPayment: number
  }> {
    const rows = await retry(
      () =>
        prisma.terminalPaymentRequest.findMany({
          where: {
            status: TerminalPaymentRequestStatus.UNKNOWN,
            ...(this.unknownCursor
              ? {
                  OR: [
                    { createdAt: { gt: this.unknownCursor.createdAt } },
                    { createdAt: this.unknownCursor.createdAt, id: { gt: this.unknownCursor.id } },
                  ],
                }
              : {}),
          },
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          take: 200,
        }),
      { retries: 3, shouldRetry: shouldRetryDbConnectionError, context: 'terminal-payment-watchdog:findUnknown' },
    )

    const last = rows[rows.length - 1]
    this.unknownCursor = rows.length === 200 && last ? { createdAt: last.createdAt, id: last.id } : null

    // El barrido no libera por tiempo. Lo que sí hace es PREGUNTAR: a cada terminal en línea e
    // identificada con capacidad de sonda, una vez por pasada, por sus filas sin desenlace.
    const terminalesVistas = new Set<string>()
    let sondasEnviadas = 0
    for (const row of rows) {
      if (terminalesVistas.has(row.terminalId)) continue
      terminalesVistas.add(row.terminalId)
      const entry = terminalRegistry.getTerminal(row.terminalId)
      if (entry?.socketId && entry.venueId === row.venueId) {
        sondasEnviadas += await this.probeUnresolvedForTerminal(row.terminalId, row.venueId, entry.socketId).catch(() => 0)
      }
    }
    if (sondasEnviadas > 0)
      logger.info('🔎 [TerminalPayment watchdog] probes sent', { terminals: terminalesVistas.size, rows: sondasEnviadas })

    let completed = 0
    const marked = 0
    const released = 0
    let lateReconciled = 0
    let aliasesRetirados = 0

    for (const row of rows) {
      const payment = await this.findReconcilablePayment(row)
      // Codex R14-4: sin cobro propio que la cierre, una fila UNKNOWN que apunta a un Payment SIN procedencia suelta ese alias
      // (diferido por un cierre ajeno, o contaminación histórica): recuperable desde el barrido, no sólo desde una bitácora.
      if (!payment && row.paymentId && (await this.retirarAliasPropio(row))) aliasesRetirados++
      if (payment) {
        if (await this.conciliarUnknownConSuPago(row, payment.id)) completed += 1
        continue
      }

      // 🔴 Cobro simple · S1: aquí estaba el reloj de 20 min con latido que soltaba la RANURA (`TIMED_OUT/AUTO_RELEASED`). Ya no
      // hace falta: una UNKNOWN no aparta la terminal, y la que corre su reloj la cierra `cerrarSinRespuesta` a los 10 s. Una UNKNOWN
      // con un aprobado conocido se queda así (cuenta cercada) hasta que su `Payment` la cierre arriba.
    }

    // Released rows are not forgotten: a payment recorded afterwards WITHOUT the request id (old
    // offline queues) never reaches closeRowFromPaymentTx, and the status endpoint would keep
    // answering "timeout" — an invitation to charge again. Sweep them for a bounded window.
    await this.paginarLiberadas(
      {
        status: TerminalPaymentRequestStatus.TIMED_OUT,
        failureCode: { in: RELEASE_FAILURE_CODES },
        // D26 (Codex r1 #3): una solicitud que el POS canceló y que se soltó temprano (el techo a los 30 s) se sigue barriendo 3 h
        // desde el cancel: el registro tardío de la cola (medido: 65 s – 3 h) llegaba antes dentro de los 20 + 30 min del reloj
        // viejo. Va dentro de un AND: `paginarLiberadas` agrega su propio `OR` de cursor.
        AND: [
          {
            OR: [
              { updatedAt: { gte: new Date(now.getTime() - RELEASED_LATE_RECONCILE_WINDOW_MS) } },
              { cancelRequestedAt: { gte: new Date(now.getTime() - BARRIDO_DE_LAS_CANCELADAS_MS) } },
            ],
          },
        ],
      },
      'terminal-payment-watchdog:findReleased',
      async row => {
        const payment = await this.findReconcilablePayment(row)
        if (!payment) return
        // Codex r2 (P2-N1): por el cierre COMÚN (como el barrido de la ventana, abajo), no por un `updateMany` propio: un Payment
        // ligado sólo por la llave del intento nace SIN etiqueta, y todo ganador tiene que llevarla (`procedenciaDelPagoDeSolicitud`,
        // fase «ganador») — `closeRowFromPaymentTx` la escribe, marca el descuadre con la misma regla y respeta un puntero ajeno.
        const cierre = await prisma.$transaction(tx =>
          this.closeRowFromPaymentTx(tx, row.requestId, payment.id, row.venueId, undefined, 'REST'),
        )
        if (!cierre.bound) {
          // Ronda 2 (P1): una soltada por política que el cajero declaró entre la lectura y un cierre que NO liga queda LIBERADA
          // con un Payment ligado encima: se re-retiene (en una soltada que sigue soltada, el helper no aplica).
          if (cierre.reason !== 'ALREADY_BOUND') {
            await this.retenerSolicitudLiberadaPorPagoSinLigar({
              requestId: row.requestId,
              venueId: row.venueId,
              paymentId: payment.id,
              origen: 'BARRIDO_SOLTADAS',
            })
          }
          return
        }
        lateReconciled += 1
        // 🚨 stable token for Better Stack — do NOT rename. This is the double-charge alarm: the slot
        // was freed and the money then showed up → someone must check the order is not paid twice.
        logger.error(
          `🚨 [Terminal-payment watchdog] Payment recorded for a RELEASED request — reconciled to COMPLETED (check the order for a double charge)`,
          {
            requestId: row.requestId,
            paymentId: payment.id,
            terminalId: row.terminalId,
            venueId: row.venueId,
            orderId: row.orderId,
            failureCode: row.failureCode,
          },
        )
        await logAction({
          venueId: row.venueId,
          action: 'TERMINAL_PAYMENT_LATE_RECONCILED',
          entity: 'TerminalPaymentRequest',
          entityId: row.id,
          data: {
            requestId: row.requestId,
            terminalId: row.terminalId,
            paymentId: payment.id,
            priorStatus: row.status,
            failureCode: row.failureCode,
          },
        })
        void sendOpsAlert({
          subject: `Terminal ${row.terminalId}: llegó el pago de un cobro YA liberado — revisar doble cobro (${row.venueId})`,
          lines: [
            `El cobro ${row.requestId} (orden ${row.orderId ?? 'sin orden'}) se había liberado como sin respuesta y ahora aparece un pago con tarjeta (${payment.id}).`,
            'Revisa que la orden no haya quedado pagada dos veces; si sí, hay que devolver uno de los dos cobros.',
          ],
        })
      },
    )

    // Ventana de confirmación (Task 3): una fila que la VENTANA liberó (`FAILED/NO_EVIDENCE_AFTER_WINDOW`) cuyo pago llega
    // después SIN pasar por el registrador con su requestId (cola vieja: la etiqueta viaja sólo en `processorData`) se
    // concilia por el cierre COMÚN, nunca por un `updateMany` propio: es `closeRowFromPaymentTx` quien cuenta los cobros
    // posteriores de la orden, deja el asiento único y devuelve `lateAfterWindow`; el correo sale después del commit.
    // Ronda 2 (17-sep): (hermano) las DECLARADAS por el cajero (`FAILED/OPERATOR_RECONCILED_NO_CHARGE`) tienen el MISMO barrido
    // —una consulta por código, así el cursor keyset de cada una es el suyo—; y (P1) si el Payment ligado no se puede ligar, o no
    // se puede atribuir pero está ligado (G1 tras liberar), la fila se RE-RETIENE en vez de quedar en «puedes volver a cobrar».
    for (const failureCode of CODIGOS_DE_LIBERACION_REVERSIBLE) {
      await this.paginarLiberadas(
        {
          status: TerminalPaymentRequestStatus.FAILED,
          failureCode,
          updatedAt: { gte: new Date(now.getTime() - RELEASED_LATE_RECONCILE_WINDOW_MS) },
        },
        failureCode === 'NO_EVIDENCE_AFTER_WINDOW'
          ? 'terminal-payment-watchdog:findReleasedByWindow'
          : 'terminal-payment-watchdog:findReleasedByOperator',
        async row => {
          if ((await this.conciliarORetenerLiberada(row, 'BARRIDO_LIBERADAS')) === 'RECONCILED') lateReconciled += 1
        },
      )
    }

    // 🔴 Ronda 3 (P1-A) y 4 (P1-B, P1-C): la RED DURABLE, en su propio try/catch — un fallo aquí no puede tumbar lo ya
    // conciliado en esta pasada (la siguiente vuelve a intentarlo, que es justamente la garantía que aporta).
    let heldWithLinkedPayment = 0
    let heldWithoutPayment = 0
    try {
      const red = await this.retenerLiberadasConSenalPositiva(now)
      heldWithLinkedPayment = red.conPago
      heldWithoutPayment = red.sinPago
    } catch (err) {
      logger.warn(
        '⚠️ [Terminal-payment watchdog] la red durable de las liberadas con señal positiva falló — se repite en la siguiente pasada',
        {
          error: err instanceof Error ? err.message : String(err),
        },
      )
    }

    if (completed || marked || released || lateReconciled || heldWithLinkedPayment || heldWithoutPayment) {
      logger.info(`🧹 [Terminal-payment watchdog] unknown sweep`, {
        completed,
        marked,
        released,
        lateReconciled,
        heldWithLinkedPayment,
        heldWithoutPayment,
        scanned: rows.length,
      })
    }
    return { completed, marked, released, lateReconciled, aliasesRetirados, heldWithLinkedPayment, heldWithoutPayment }
  }

  /**
   * Manual release (MCP / superadmin / a manager on the tablet). Same money rule as the
   * watchdog: if a reconcilable card payment exists the row is closed as COMPLETED and NOT
   * released — nobody frees a slot on top of money. Tenant-scoped by venueId in every query.
   */
  async releaseUnknownRequest(input: {
    requestId: string
    venueId: string
    actor: { staffId?: string | null; source: 'MCP' | 'SUPERADMIN' | 'MOBILE' | 'TPV' }
    reason: string
    /** La declaración del cajero «revisé la terminal y no se cobró». Sin ella, TODO sigue exactamente igual. */
    declaration?: unknown
  }): Promise<{
    requestId: string
    released: boolean
    status: TerminalPaymentRequestStatus | null
    paymentId?: string
    resolution?: { id: string; acceptedAt: string }
    outcome?: string
    outcomeEvidence?: string | null
    /** S6 (A6): soporte pidió soltar la terminal y hay rastro de dinero de ese cobro: no se soltó nada. */
    heldByMoneyEvidence?: boolean
    /** Hay un pago de ese cobro y no se pudo ligar: la solicitud sigue sin confirmar. */
    pagoSinLigar?: boolean
    /** A6 · fix 1: la fila no estaba en UNKNOWN; ¿sigue apartando su terminal? (el espejo del predicado de la admisión). */
    slotHeld?: boolean
  }> {
    const { requestId, venueId, actor, reason } = input

    // 🔴 La variante DECLARADA se despacha ANTES del filtro exclusivo de UNKNOWN: una fila TIMED_OUT todavía
    // incierta también aparta la terminal, y es la que más abunda entre las legacy que hay que limpiar. Sin
    // `declaration` no entra aquí y el comportamiento de siempre queda intacto — `reason` y un `confirm` NUNCA
    // se leen como declaración implícita.
    // 🔴 A5 · E3: y ANTES de buscar la fila. Sin fila (el POST nunca llegó) la declaración autorizada deja la LÁPIDA en el núcleo
    // (`reconcileUncharged`), que además autoriza ANTES de buscar nada; aquí ya no se devuelve «no existe» por ausencia de fila.
    if (input.declaration !== undefined && input.declaration !== null) {
      const { reconcileUncharged, hayContradiccionDeProcedencia } = await import('./tpv/uncharged-reconciliation.service')
      const resolution = await reconcileUncharged(
        { venueId, requestId, actorStaffId: actor.staffId ?? null, source: actor.source },
        input.declaration,
      )
      // 🔴 P1 de la auditoría de Codex (18-sep): `released` NO puede ser incondicional. En un REPLAY la
      // declaración se devuelve tal cual (es correcto: fue aceptada), pero entretanto pudo aparecer el dinero
      // y la fila estar COMPLETED o retenida por el banco. Decir «Terminal liberada» ahí es mentirle al cajero
      // justo en el momento en que más caro cuesta. El desenlace se deriva de la fila FRESCA.
      const fresh = await prisma.terminalPaymentRequest.findFirst({
        where: { requestId, venueId },
        // `desenlaceCanonico` necesita estos cuatro: sin ellos compila igual y clasifica MAL.
        select: { status: true, failureCode: true, paymentId: true, resultJson: true, cancelDisposition: true },
      })
      // 🔴 Ronda 2 de Codex (19-sep): no basta con mirar estado y puntero. Un `success` TARDÍO sin pago
      // acreditable persiste su afirmación en `resultJson.claimedSuccess` SIN cambiar todavía el estado: la
      // fila sigue FAILED/OPERATOR_RECONCILED_NO_CHARGE y el replay respondía «liberada» con una afirmación
      // de cobro durable encima.
      const sobreFresco =
        fresh?.resultJson && typeof fresh.resultJson === 'object' && !Array.isArray(fresh.resultJson)
          ? (fresh.resultJson as Record<string, unknown>)
          : {}
      const afirmacionDeCobro = Object.values(
        (sobreFresco.claimedSuccess && typeof sobreFresco.claimedSuccess === 'object' && !Array.isArray(sobreFresco.claimedSuccess)
          ? (sobreFresco.claimedSuccess as Record<string, unknown>)
          : {}) as Record<string, unknown>,
      ).some(v => v !== undefined && v !== null && v !== '' && v !== false)
      // 🔴 Ronda 4 de Codex (P1 residual): el REPLAY no puede fiarse sólo del estado de la fila. Una
      // aprobación bancaria durable, todavía pendiente de retención, no ha movido `status` ni `paymentId`,
      // así que la fila sigue diciendo «declarada» y el replay respondía `released:true` sobre un cobro que
      // el banco ya aprobó. Se revalida con el MISMO veto de evidencia que usa la declaración.
      let evidenciaActual = false
      try {
        const [e] = await prisma.$queryRaw<{ hay: boolean }[]>`
          SELECT (${hayAprobadoVinculadoSql(requestId, venueId)}
               OR ${hayPagoLigadoSql(requestId, venueId)}
               OR ${hayEvidenciaDeConciliacionSql(requestId, venueId)}) AS "hay"`
        // 🔴 P1 de Codex (20-sep): las tres preguntas de arriba miran SÓLO este venue, así que un aprobado
        // del mismo intento recibido por OTRO negocio (`LINK_VENUE_MISMATCH`, sin `Payment`) no movía nada y
        // el replay contestaba «liberada». La declaración NUEVA sí lo veta: el replay usa el MISMO veto.
        evidenciaActual = Boolean(e?.hay) || (await hayContradiccionDeProcedencia(prisma, requestId, venueId))
      } catch (err) {
        // Falla CERRADO: si no se puede comprobar, no se afirma que quedó liberada.
        evidenciaActual = true
        logger.warn('⚠️ [TerminalPayment] no se pudo revalidar la evidencia en el replay — se reporta sin liberar', {
          requestId,
          venueId,
          error: err instanceof Error ? err.message : String(err),
        })
      }
      const liberada =
        fresh?.status === TerminalPaymentRequestStatus.FAILED &&
        fresh.failureCode === 'OPERATOR_RECONCILED_NO_CHARGE' &&
        !fresh.paymentId &&
        !afirmacionDeCobro &&
        !evidenciaActual
      if (!liberada) {
        logger.error('🚨 [TerminalPayment] declaración aceptada pero la solicitud YA NO está liberada — apareció dinero', {
          requestId,
          venueId,
          status: fresh?.status,
          failureCode: fresh?.failureCode,
          paymentId: fresh?.paymentId,
          resolutionId: resolution.id,
        })
      } else {
        logger.info('🧾 [TerminalPayment] Cobro conciliado por declaración del operador', {
          requestId,
          venueId,
          staffId: actor.staffId,
          source: actor.source,
          resolutionId: resolution.id,
        })
        // La declaración ya no sale sólo del POS: desde la terminal, el POS puede seguir esperando el resultado, y se quedaría hasta
        // cinco minutos con el desenlace ya escrito. Mismo patrón que el rechazo del banco y «no presentó tarjeta»: después del commit y
        // sin depender de ello, porque el POS también lo lee por el GET.
        await this.resolverEsperaDelPos(requestId, venueId).catch(err =>
          logger.warn('⚠️ [TerminalPayment] declarada, pero no se pudo contestar al POS que esperaba: lo lee por el GET', {
            requestId,
            venueId,
            error: err instanceof Error ? err.message : String(err),
          }),
        )
      }
      // 🔴 P2-12 residual (Codex r2): el contrato del plan promete `requestId`, `outcome` y `outcomeEvidence`
      // en la respuesta, y sólo iban `released` y `status`. El POS los necesita para decidir sin re-preguntar.
      // 🔴 Ronda 3 de Codex (P1-5): `desenlaceCanonico` clasifica por el CÓDIGO de la fila, así que con una
      // afirmación de cobro durable encima seguía respondiendo `NOT_CHARGED / OPERATOR_RECONCILED` — decirle
      // al POS que no se cobró cuando la terminal acaba de afirmar lo contrario. Si no está liberada, el
      // desenlace que se reporta es el honesto: sigue sin resolverse.
      const desenlace = fresh ? desenlaceCanonico(fresh) : null
      return {
        requestId,
        released: liberada,
        status: fresh?.status ?? TerminalPaymentRequestStatus.FAILED,
        ...(fresh?.paymentId ? { paymentId: fresh.paymentId } : {}),
        // 🔴 Ronda 4 de Codex (P2 nuevo): `UNRESOLVED` se reserva para la evidencia positiva que TODAVÍA no
        // tiene desenlace acreditado. Con un `Payment` registrado, el desenlace canónico es la verdad y
        // decir «sin resolver» sería tan falso como decir «no cobrado»: el dinero ya consta.
        ...(desenlace
          ? liberada || fresh?.paymentId
            ? { outcome: desenlace.outcome, outcomeEvidence: desenlace.outcomeEvidence ?? null }
            : { outcome: 'UNRESOLVED', outcomeEvidence: null }
          : {}),
        resolution: { id: resolution.id, acceptedAt: resolution.acceptedAt },
      }
    }
    const row = await prisma.terminalPaymentRequest.findFirst({ where: { requestId, venueId } })
    if (!row) return { requestId, released: false, status: null }
    if (row.status !== TerminalPaymentRequestStatus.UNKNOWN) {
      return {
        requestId,
        released: false,
        status: row.status,
        paymentId: row.paymentId ?? undefined,
        slotHeld: bloqueaLaRanura(row, getVenuesEstrictos()),
      }
    }

    const payment = await this.findReconcilablePayment(row)
    if (payment) {
      // Codex r3 (P1-N2): por el cierre COMÚN (etiqueta al Payment, procedencia, CONTRACT_MISMATCH + 🚨), nunca por un `updateMany` propio.
      const cierre = await prisma.$transaction(tx => this.closeRowFromPaymentTx(tx, requestId, payment.id, venueId, undefined, 'REST'))
      if (!cierre.bound) {
        // Ronda 2 (P1): la fila pudo liberarse (ventana o cajero) entre la lectura y un cierre que NO liga: se re-retiene.
        if (cierre.reason !== 'ALREADY_BOUND') {
          await this.retenerSolicitudLiberadaPorPagoSinLigar({ requestId, venueId, paymentId: payment.id, origen: 'LIBERACION_MANUAL' })
        }
        // Someone else closed it first (late socket result / REST record): report what it became.
        const fresh = await prisma.terminalPaymentRequest.findFirst({
          where: { requestId, venueId },
          select: { status: true, paymentId: true },
        })
        return {
          requestId,
          released: false,
          status: fresh?.status ?? null,
          paymentId: fresh?.paymentId ?? undefined,
          ...(fresh?.status === TerminalPaymentRequestStatus.UNKNOWN && { pagoSinLigar: true }),
        }
      }
      // Codex r4 (P2-N4): misma carrera que los barridos — liberada por la ventana y pagada entre la lectura y el cierre.
      avisarAprobacionTardiaTrasVentana(cierre, {
        requestId,
        venueId,
        paymentId: payment.id,
        terminalId: row.terminalId,
        orderId: row.orderId,
      })
      logger.error(`🚨 [TerminalPayment] Manual release refused — a card payment exists for the UNKNOWN request; reconciled to COMPLETED`, {
        requestId,
        venueId,
        paymentId: payment.id,
        source: actor.source,
      })
      await logAction({
        staffId: actor.staffId ?? null,
        venueId,
        action: 'TERMINAL_PAYMENT_LATE_RECONCILED',
        entity: 'TerminalPaymentRequest',
        entityId: row.id,
        data: { requestId, terminalId: row.terminalId, paymentId: payment.id, priorStatus: row.status, source: actor.source, reason },
      })
      return { requestId, released: false, status: TerminalPaymentRequestStatus.COMPLETED, paymentId: payment.id }
    }

    // S6 (A6, 21-oct): SOPORTE de Avoqado —el origen lo ponen la ruta de superadmin y el MCP con `scope.isSuperAdmin`, nunca un
    // cuerpo— suelta LA TERMINAL: lo mismo que el reloj de 20 min, antes de tiempo. Es lo que se hizo a mano en Amaena.
    if (actor.source === 'SUPERADMIN') return this.soltarRanuraPorSoporte(row, actor.staffId ?? null, reason)

    // Neither elapsed time, a reconnect nor an operator's request proves that
    // the processor stopped executing. Keep the reservation until an explicit
    // terminal outcome or exact recorded payment resolves it.
    logger.warn('[TerminalPayment] Release awaits execution confirmation', { requestId, venueId, source: actor.source })
    return { requestId, released: false, status: TerminalPaymentRequestStatus.UNKNOWN }
  }

  /**
   * Cierra una fila UNKNOWN con SU Payment conciliable (`findReconcilablePayment`) por el cierre común. Lo usan el barrido de S4 y,
   * desde A4b (revisión, menor 1; Codex servidor r4), el destrabe de la ranura tras el cese —temporizador y barrido—: el dinero ya
   * registrado se concilia ANTES de soltar nada. Devuelve si la fila quedó cerrada con ese Payment (ligada ahora o ya ligada).
   */
  private async conciliarUnknownConSuPago(
    row: Pick<FilaDeCobroRemoto, 'id' | 'requestId' | 'venueId' | 'terminalId' | 'orderId' | 'status'>,
    paymentId: string,
  ): Promise<boolean> {
    // Codex r3 (P1-N2): por el cierre COMÚN (etiqueta al Payment, procedencia del ganador, CONTRACT_MISMATCH + 🚨), nunca
    // por un `updateMany` propio. `ALREADY_BOUND` = ya cerrada con este Payment: cuenta, sin avisos propios.
    const cierre = await prisma.$transaction(tx => this.closeRowFromPaymentTx(tx, row.requestId, paymentId, row.venueId, undefined, 'REST'))
    if (!cierre.bound && cierre.reason === 'ALREADY_BOUND') return true
    if (cierre.bound) {
      // Codex r4 (P2-N4): la fila pudo liberarse por la ventana y recibir su Payment ENTRE la lectura de arriba y este
      // cierre; reabierta aquí ya no entra al barrido de 30 min de las soltadas (en `reconcileUnknownRequests`), así que el
      // correo sale de este llamador.
      avisarAprobacionTardiaTrasVentana(cierre, {
        requestId: row.requestId,
        venueId: row.venueId,
        paymentId,
        terminalId: row.terminalId,
        orderId: row.orderId,
      })
      // 🚨 stable token for Better Stack — do NOT rename.
      logger.error(
        `🚨 [Terminal-payment watchdog] Payment recorded for an UNKNOWN request — reconciled to COMPLETED (money moved after the POS gave up)`,
        {
          requestId: row.requestId,
          paymentId,
          terminalId: row.terminalId,
          venueId: row.venueId,
        },
      )
      await logAction({
        venueId: row.venueId,
        action: 'TERMINAL_PAYMENT_LATE_RECONCILED',
        entity: 'TerminalPaymentRequest',
        entityId: row.id,
        data: { requestId: row.requestId, terminalId: row.terminalId, paymentId, priorStatus: row.status },
      })
      return true
    }
    // Ronda 2 (P1): la fila pudo liberarse (ventana o cajero) entre la lectura y un cierre que NO liga: se re-retiene.
    await this.retenerSolicitudLiberadaPorPagoSinLigar({
      requestId: row.requestId,
      venueId: row.venueId,
      paymentId,
      origen: 'BARRIDO_UNKNOWN',
    })
    return false
  }

  /**
   * S6 (A6): soporte suelta la RANURA de una fila UNKNOWN sin `Payment` conciliable — `TIMED_OUT / MANUAL_RELEASE`, el código que
   * `SOLTADA_POR_POLITICA` ya reconocía y que no tenía escritor. Es seguro por la misma razón que el reloj de 20 min: se suelta
   * CAPACIDAD, no la obligación. La fila sigue UNRESOLVED (la VENTA sigue cercada en cualquier terminal), la sonda le sigue
   * preguntando y un Payment tardío la concilia con 🚨 (barrido de liberadas y red durable).
   * Con rastro de dinero NO se suelta nada: el juego único de vetos (`sinVetoDeDineroSql`) y la afirmación de cobro de la terminal,
   * bajo los mismos candados que la ventana y la declaración (solicitud → cada intento) y revalidados en el CAS.
   */
  private async soltarRanuraPorSoporte(
    row: FilaDeCobroRemoto,
    staffId: string | null,
    reason: string,
  ): Promise<{
    requestId: string
    released: boolean
    status: TerminalPaymentRequestStatus | null
    heldByMoneyEvidence?: boolean
    slotHeld?: boolean
  }> {
    const { requestId, venueId } = row
    const decision = await prisma.$transaction(async tx => {
      await candadoDeSolicitud(tx, requestId)
      // Los vínculos de UNA solicitud (uno por intento): acotados por naturaleza.
      const attemptIds = (await tx.terminalPaymentAttemptLink.findMany({ where: { requestId, venueId }, select: { attemptId: true } }))
        .map(l => llaveDeIntento(l.attemptId))
        .filter((a): a is string => Boolean(a))
        .sort()
      for (const attemptId of attemptIds) await candadoDeIntento(tx, attemptId)
      const sinDinero = Prisma.sql`${sinVetoDeDineroSql({ requestId, venueId, attemptIds, terminalId: row.terminalId })}
        AND ${SIN_AFIRMACION_DE_LA_TERMINAL_SQL}`
      const [f] = await tx.$queryRaw<{ vigente: boolean; libre: boolean }[]>`
        SELECT ("status" = 'UNKNOWN' AND "paymentId" IS NULL) AS "vigente", ${sinDinero} AS "libre"
        FROM "TerminalPaymentRequest" WHERE "id" = ${row.id}`
      if (f?.vigente !== true) return 'CHANGED' as const
      if (f.libre !== true) return 'HELD' as const
      const n = await tx.$executeRaw`
        UPDATE "TerminalPaymentRequest"
        SET "status" = 'TIMED_OUT', "failureCode" = 'MANUAL_RELEASE', "updatedAt" = (NOW() AT TIME ZONE 'UTC')
        WHERE "id" = ${row.id} AND "status" = 'UNKNOWN' AND "paymentId" IS NULL AND ${sinDinero}`
      if (n === 0) return 'CHANGED' as const // un resultado tardío la cerró antes: su respuesta gana
      await tx.activityLog.create({
        data: {
          action: 'TERMINAL_PAYMENT_MANUAL_RELEASED',
          entity: 'TerminalPaymentRequest',
          entityId: row.id,
          venueId,
          staffId,
          data: {
            requestId,
            terminalId: row.terminalId,
            orderId: row.orderId,
            amountCents: row.amountCents,
            tipCents: row.tipCents,
            priorFailureCode: row.failureCode,
            terminalReturnedAt: row.terminalReturnedAt?.toISOString() ?? null,
            reason,
          },
        },
      })
      return 'RELEASED' as const
    }, OPCIONES_DE_TRANSACCION_DEL_INTENTO)

    if (decision === 'RELEASED') {
      logger.warn('🔓 [TerminalPayment] Support released the TERMINAL slot (not the sale) of an UNKNOWN request', {
        requestId,
        venueId,
        terminalId: row.terminalId,
        orderId: row.orderId,
        staffId,
      })
      return { requestId, released: true, status: TerminalPaymentRequestStatus.TIMED_OUT }
    }
    if (decision === 'HELD') {
      logger.warn('🏦 [TerminalPayment] Support asked to release a terminal, but that charge left a money trace — nothing released', {
        requestId,
        venueId,
        terminalId: row.terminalId,
        staffId,
      })
      return { requestId, released: false, status: TerminalPaymentRequestStatus.UNKNOWN, heldByMoneyEvidence: true }
    }
    const fresh = await prisma.terminalPaymentRequest.findFirst({ where: { requestId, venueId } })
    return {
      requestId,
      released: false,
      status: fresh?.status ?? null,
      ...(fresh ? { slotHeld: bloqueaLaRanura(fresh, getVenuesEstrictos()) } : {}),
    }
  }

  /**
   * Send a receipt print request to a terminal and wait for the result.
   */
  async printReceiptOnTerminal(request: TerminalReceiptPrintRequest): Promise<TerminalReceiptPrintResult> {
    const { terminalId, venueId } = request
    this.anotarUso(terminalId)
    const terminalEntry = terminalRegistry.getTerminal(terminalId)
    if (!terminalEntry) {
      throw new Error(`La terminal ${terminalId} no está conectada`)
    }
    if (!terminalEntry.socketId) {
      throw new Error(`La terminal ${terminalId} está registrada pero no tiene conexión de socket. Reinicia la app de la terminal.`)
    }
    const socketId = terminalEntry.socketId

    const io = socketManager.getServer()
    if (!io) {
      throw new Error('Servidor de Socket.IO no inicializado')
    }

    const requestId = request.requestId || uuidv4()

    return new Promise<TerminalReceiptPrintResult>((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pendingReceiptPrints.delete(requestId)
        logger.warn(`⏰ [TerminalReceiptPrint] Request timed out`, { requestId, terminalId })
        resolve({
          requestId,
          status: 'timeout',
          errorMessage: 'La terminal no respondió a la impresión',
        })
      }, RECEIPT_PRINT_TIMEOUT_MS)

      this.pendingReceiptPrints.set(requestId, {
        resolve,
        reject,
        timeout,
        requestId,
        terminalId,
        venueId,
        createdAt: new Date(),
      })

      io.to(socketId).emit('terminal:print_receipt_request', {
        requestId,
        terminalId,
        venueId,
        receipt: request.receipt,
        timestamp: new Date().toISOString(),
      })
      logger.info(`🖨️ [TerminalReceiptPrint] Emitted to socket ${socketId}`, { requestId, terminalId })
    })
  }

  /**
   * Handle receipt print result from a terminal.
   */
  handleReceiptPrintResult(result: TerminalReceiptPrintResult): boolean {
    const pending = this.pendingReceiptPrints.get(result.requestId)
    if (!pending) {
      logger.warn(`⚠️ [TerminalReceiptPrint] No pending print request for requestId`, {
        requestId: result.requestId,
      })
      return false
    }

    clearTimeout(pending.timeout)
    this.pendingReceiptPrints.delete(result.requestId)

    logger.info(`🖨️ [TerminalReceiptPrint] Result received`, {
      requestId: result.requestId,
      status: result.status,
      terminalId: pending.terminalId,
    })

    pending.resolve(result)
    return true
  }

  /**
   * Abrir en una terminal la devolución de un cobro con tarjeta.
   *
   * 🔴 Este evento NO autoriza que se mueva dinero: le dice a la terminal
   * "abre la pantalla de devolución de ESTE cobro". Quien la completa es una
   * persona en el aparato, y el registro en Avoqado sigue pasando por la ruta
   * de reembolsos de siempre —con su candado de fila y su validación de monto
   * reembolsable—. Por eso no hace falta una fila durable de arbitraje: si el
   * evento se pierde o se duplica, lo peor que pasa es que se abre una
   * pantalla de más, y ninguna devolución ocurre sin que alguien la confirme.
   *
   * Un número (`requestId`) es UNA apertura: la caja puede repetir sola la misma petición si se le corta la conexión, y la repetida recibe la
   * respuesta de la primera en vez de mandar otra. Con dos, la terminal contestaba «ya la tengo abierta» a la segunda y eso se leía como que no
   * abrió ninguna (hz:801a9cf9:D2). Lo que falla antes de salir no se recuerda. Con otro cobro u otra terminal no se manda: la terminal contesta
   * sólo con el número, y su «no la abrí» soltaría las dos.
   * ponytail: memoria del proceso (una sola instancia), como la marca de `terminalRefundMarker.ts`; con 2 pods va a una tabla.
   */
  async requestRefundOnTerminal(request: TerminalRefundRequest): Promise<TerminalRefundResult> {
    const { requestId } = request
    this.anotarUso(request.terminalId)
    if (request.amountCents !== undefined && !esCantidadPositivaEnCentavos(request.amountCents))
      throw new BadRequestError('El importe a reembolsar no es válido.')
    if (
      request.tipRefundCents !== undefined &&
      (!esCantidadNoNegativaEnCentavos(request.tipRefundCents) || request.tipRefundCents > (request.amountCents ?? 0))
    )
      throw new BadRequestError('La propina a reembolsar no es válida.')
    if (!requestId) return this.abrirDevolucionEnTerminal(request)
    const de = [request.venueId, request.paymentId, request.terminalId, request.amountCents, request.tipRefundCents].join('|')
    const yaPedida = this.aperturasDeDevolucion.get(requestId)
    if (yaPedida && yaPedida.de !== de)
      throw new ConflictError('Ese número ya abrió el reembolso de otro cobro. Vuelve a abrirlo.', 'REFUND_REQUEST_ID_REUSED')
    if (yaPedida) return yaPedida.respuesta
    const respuesta = this.abrirDevolucionEnTerminal(request)
    const olvidar = () => this.aperturasDeDevolucion.delete(requestId)
    this.aperturasDeDevolucion.set(requestId, { de, respuesta })
    respuesta.then(() => setTimeout(olvidar, REFUND_OPEN_MEMORY_MS).unref(), olvidar)
    return respuesta
  }

  /** Cuánto le queda por devolver en la terminal a este cobro, o por qué no se puede. */
  private async exigirDevolvibleEnTerminal(db: Pick<Prisma.TransactionClient, 'payment'>, request: TerminalRefundRequest) {
    const { terminalId, venueId, paymentId } = request

    const payment = await db.payment.findUnique({
      where: { id: paymentId },
      select: {
        id: true,
        venueId: true,
        orderId: true,
        status: true,
        method: true,
        source: true,
        amount: true,
        tipAmount: true,
        processorData: true,
      },
    })

    const processorData = (payment?.processorData ?? {}) as { refundedAmount?: number | string }
    const target = resolveTerminalRefundTarget(
      payment
        ? {
            id: payment.id,
            venueId: payment.venueId,
            status: payment.status,
            method: payment.method,
            source: payment.source,
            amount: Number(payment.amount),
            tipAmount: Number(payment.tipAmount),
            refundedAmount: Number(processorData.refundedAmount ?? 0),
          }
        : null,
      venueId,
    )

    if (!target.eligible) {
      logger.warn(`🚫 [TerminalRefund] Cobro no elegible para devolución en terminal`, {
        paymentId,
        venueId,
        terminalId,
        reason: target.reason,
      })
      throw new BadRequestError(target.message)
    }
    return { payment: payment!, orderId: payment?.orderId ?? null, remainingRefundableCents: target.remainingRefundableCents }
  }

  /**
   * hz:15ec4b14:D7: lo que eligió la caja, contra lo que queda (también de venta y de propina) y contra lo que esa terminal sabe devolver.
   * Contesta la propina que se le dice a la terminal: 0 si ya no queda, para que no anuncie que el reembolso la incluye.
   */
  private async exigirQueRespeteElImporte(
    { amountCents, tipRefundCents, terminalId, venueId, paymentId }: TerminalRefundRequest,
    { payment, remainingRefundableCents: quedanCents }: Awaited<ReturnType<typeof this.exigirDevolvibleEnTerminal>>,
  ): Promise<number | undefined> {
    const yaDevolvioUnaParte = Number((payment.processorData as { refundedAmount?: number | string } | null)?.refundedAmount ?? 0) > 0
    if (amountCents === undefined && !yaDevolvioUnaParte) return
    const terminal = await prisma.terminal.findFirst({
      where: { venueId, OR: serialDeLaFila(normalizeTerminalId(terminalId)) },
      select: { brand: true },
    })
    exigirImporteQueRespete({ amountCents, quedanCents, yaDevolvioUnaParte }, terminal?.brand)
    if (amountCents === undefined) return
    // Con otro reembolso de por medio, el registro ajustaría en silencio la propina que la caja eligió (`refund.tpv.service.ts`). Ahí ya no
    // se puede rechazar, porque el banco ya devolvió; aquí todavía sí.
    const filas = await prisma.payment.findMany({
      where: { venueId, type: PaymentType.REFUND, processorData: { path: ['originalPaymentId'], equals: paymentId } },
      select: { amount: true, tipAmount: true, status: true },
      take: 1_000,
    })
    const { tipRefundCents: quedaria } = repartoDelReembolso({
      cobro: payment,
      filas,
      yaDevueltoCents: centavosYaDevueltos({ processorData: payment.processorData, filas }),
      refundCents: amountCents,
      // Sin elegirla se pregunta por toda la que cupiera: 0 = ya no queda.
      requestedTipCents: tipRefundCents ?? amountCents,
    })
    if (tipRefundCents !== undefined && quedaria !== tipRefundCents)
      throw new BadRequestError(
        'De este cobro ya se devolvió otra parte y lo que elegiste ya no cabe igual. Vuelve a abrir la venta y elígelo otra vez.',
      )
    return quedaria === 0 ? 0 : tipRefundCents
  }

  private async abrirDevolucionEnTerminal(request: TerminalRefundRequest): Promise<TerminalRefundResult> {
    const { terminalId, venueId, paymentId } = request
    const { orderId, remainingRefundableCents } = await this.exigirDevolvibleEnTerminal(prisma, request)
    // A2 (cierre): una venta de tarjetas de regalo pagada sólo se devuelve con su cancelación iniciada (R2), igual que en el panel.
    const enCancelacion = orderId ? await exigirCancelacionParaDevolverEnTerminal(venueId, orderId) : undefined
    if (enCancelacion && request.amountCents !== undefined && request.amountCents < remainingRefundableCents)
      throw ventaDeTarjetasSeDevuelveCompleta()
    // «Sólo saldo a favor» (spec §5.5, Codex plan r2 h6): sin la excepción se rechaza ANTES de mandar nada a la terminal. El registro de
    // lo que la terminal YA devolvió (`refund.tpv.service.ts`) no pasa por aquí y nunca se rechaza por esto: el banco ya devolvió. Lo que
    // una cajera devuelve desde el menú de la terminal, sin el POS, el interruptor no lo alcanza.
    // D1: un POS publicado que no sabe del interruptor (ANDROID/WINDOWS ≤ 95, iOS ≤ 41, o sin cabeceras) no tiene cómo marcar la
    // excepción: devuelve como antes. Sólo lo marca la ruta del POS; el MCP sigue rechazando.
    if (!request.posSinSoloSaldo) await exigirQueNoRijaSoloSaldoEnTerminal(venueId, request.storeCreditOnlyException)

    const terminalEntry = terminalRegistry.getTerminal(terminalId)
    if (!terminalEntry) {
      throw new Error(`La terminal ${terminalId} no está conectada`)
    }
    if (terminalEntry.venueId !== venueId) {
      // Misma defensa que el cobro: nunca se le habla a la terminal de otro negocio.
      throw new BadRequestError('La terminal no pertenece a esta sucursal')
    }
    if (!terminalEntry.socketId) {
      throw new Error(`La terminal ${terminalId} está registrada pero no tiene conexión de socket. Reinicia la app de la terminal.`)
    }
    const socketId = terminalEntry.socketId

    // Una terminal hace UNA transacción EMV a la vez: si está a media venta,
    // abrirle una devolución encima le quitaría la pantalla al cliente que
    // está pagando. Se reporta QUIÉN la tiene ocupada, igual que en el cobro,
    // para que el cajero no se quede adivinando.
    const blocker = await prisma.terminalPaymentRequest.findFirst({
      where: { terminalId: normalizeTerminalId(terminalId), venueId, status: { in: SLOT_HELD } },
      select: { requestId: true, amountCents: true, senderDevice: true, createdAt: true },
      orderBy: { createdAt: 'desc' },
    })
    if (blocker) {
      throw new TerminalBusyError(`La terminal ${terminalId} está ocupada con un cobro. Espera a que termine e inténtalo de nuevo.`, {
        requestId: blocker.requestId,
        amountCents: blocker.amountCents,
        senderDevice: blocker.senderDevice ?? undefined,
        ageSeconds: Math.max(0, Math.floor((Date.now() - blocker.createdAt.getTime()) / 1000)),
      })
    }

    const io = socketManager.getServer()
    if (!io) {
      throw new Error('Servidor de Socket.IO no inicializado')
    }

    const requestId = request.requestId || uuidv4()

    // S7 (spec saldo a favor §5.5): la terminal devolverá al banco ANTES de avisar. Mientras tanto (3 min), el saldo a favor de este
    // cobro se rechaza (`terminalRefundMarker.ts`); lo que se cuele igual lo congela el registro tardío.
    // 🔴 El orden cuida el dinero (hz:801a9cf9:D2, Codex r27): primero la marca y luego, con la venta bloqueada, otra vez cuánto queda. Quien
    // pasa el cobro a saldo lee la marca con esa misma venta bloqueada: o la ve y no escribe, o ya escribió y aquí se nota.
    marcarDevolucionEnTerminal(paymentId, terminalId, requestId, false)
    let maxRefundableCents: number
    let tipRefundCents: number | undefined
    try {
      const alFinal = await withDeadlockRetry(
        async tx => {
          if (orderId) await lockExistingOrderForPayment(tx, { venueId, orderId })
          return this.exigirDevolvibleEnTerminal(tx, request)
        },
        { etiqueta: 'abrirDevolucionEnTerminal', ...ORDER_LOCK_WAIT_BUDGET },
      )
      if (alFinal.orderId !== orderId) throw new BadRequestError('Este cobro acaba de cambiar de cuenta. Ábrelo otra vez.')
      maxRefundableCents = alFinal.remainingRefundableCents
      tipRefundCents = await this.exigirQueRespeteElImporte(request, alFinal)
    } catch (error) {
      olvidarAperturaRechazada(requestId)
      throw error
    }

    const esParcial = request.amountCents !== undefined && request.amountCents < maxRefundableCents
    return new Promise<TerminalRefundResult>((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pendingRefundRequests.delete(requestId)
        logger.warn(`⏰ [TerminalRefund] La terminal no confirmó que abrió la devolución`, { requestId, terminalId, paymentId })
        resolve({
          requestId,
          status: 'timeout',
          errorMessage: 'La terminal no respondió. Revisa que la app esté abierta.',
        })
      }, REFUND_OPEN_TIMEOUT_MS)

      this.pendingRefundRequests.set(requestId, {
        resolve: ({ amountCents, ...r }) =>
          resolve({
            ...r,
            maxRefundableCents,
            ...(r.status === 'opened' && amountCents !== undefined && { openedAmountCents: amountCents }),
          }),
        reject,
        timeout,
        requestId,
        terminalId,
        venueId,
        paymentId,
        createdAt: new Date(),
      })
      aperturaEnviada(requestId)
      io.to(socketId).emit('terminal:refund_request', {
        requestId,
        terminalId,
        venueId,
        paymentId,
        // Informativo para la pantalla de la terminal: lo que manda al validar
        // es el servicio de reembolsos, no este número.
        maxRefundableCents,
        // Todo lo que queda es el reembolso completo de siempre: sin importe, así sirve en cualquier terminal.
        ...(esParcial && { amountCents: request.amountCents, tipRefundCents }),
        reason: request.reason,
        requestedBy: request.requestedBy,
        timestamp: new Date().toISOString(),
      })
      logger.info(`↩️ [TerminalRefund] Devolución enviada a la terminal`, { requestId, terminalId, paymentId, venueId })
    })
  }

  /**
   * ACK de la terminal: abrió (o no pudo abrir) la pantalla de devolución.
   */
  handleRefundRequestResult(result: TerminalRefundResult): boolean {
    // Dijo que NO la abrió, aunque ya nadie espere su respuesta: nadie tiene por qué esperarla a ella. Callada, la marca sigue, porque pudo
    // abrirla (hz:801a9cf9:D2).
    if (result.status === 'rejected') olvidarAperturaRechazada(result.requestId)
    const pending = this.pendingRefundRequests.get(result.requestId)
    if (!pending) {
      logger.warn(`⚠️ [TerminalRefund] Llegó un ACK sin solicitud pendiente`, { requestId: result.requestId })
      return false
    }

    clearTimeout(pending.timeout)
    this.pendingRefundRequests.delete(result.requestId)

    logger.info(`↩️ [TerminalRefund] ACK recibido`, {
      requestId: result.requestId,
      status: result.status,
      terminalId: pending.terminalId,
      paymentId: pending.paymentId,
    })
    pending.resolve(result)
    return true
  }

  /**
   * Cancel a pending payment and notify the terminal.
   * requestId ensures TPV only cancels if it's still processing THAT specific payment.
   * The row goes to CANCEL_REQUESTED (still holds the slot): if the card was
   * already authorized, a later result wins → COMPLETED. Silence from the
   * terminal leaves the outcome unknown and never certifies a cancellation.
   */
  async cancelPayment(
    terminalId: string,
    requestId: string | undefined,
    reason: string | undefined,
    venueId: string,
  ): Promise<CancelPaymentOutcome> {
    // Legacy callers without an identity cannot safely cancel an arbitrary live sale.
    if (!requestId) return { cancelIntent: 'MISSING_REQUEST_ID', cancelEmitted: false, payment: null }
    const terminalEntry = terminalRegistry.getTerminal(terminalId)

    // The cancel INTENT must be recorded even when the terminal is unreachable:
    // returning early used to leave the row PENDING/SENT holding the slot until
    // expiresAt (5 min) while the POS had already moved on. The row CAS + long-poll
    // resolve run regardless; only the socket emit needs a live terminal. `venueId`
    // scopes the write so a requestId alone can never touch another venue's row.
    if (requestId) {
      // Mark the durable row as cancel-requested (CAS, still holds the slot).
      try {
        const intent = await prisma.terminalPaymentRequest.updateMany({
          where: { requestId, venueId, terminalId: normalizeTerminalId(terminalId), status: { in: IN_FLIGHT } },
          data: { status: TerminalPaymentRequestStatus.CANCEL_REQUESTED },
        })
        if (intent.count === 0) {
          // 🔴 La intención no se registró. `payment` (releído) es lo que dice POR QUÉ y con qué desenlace quedó el
          // cobro: sin él, `success:false` mezclaba «no existe», «ya era final» y «terminal apagada» en un solo dato
          // que las apps no podían distinguir — y ninguna de las tres se parece a las otras.
          const fila = await prisma.terminalPaymentRequest.findFirst({ where: { requestId, venueId } })
          return fila
            ? { cancelIntent: 'ALREADY_FINAL', cancelEmitted: false, payment: proyectarEstado(fila) }
            : { cancelIntent: 'NOT_FOUND', cancelEmitted: false, payment: null }
        }
        await this.sellarPrimerCancel(requestId, venueId)
        this.programarRevisionDelCancel(requestId, venueId, terminalId)
      } catch (err) {
        logger.error(`❌ [TerminalPayment] cancel row update failed`, {
          requestId,
          error: err instanceof Error ? err.message : String(err),
        })
        // No command is sent unless the durable intent exists. A reconnect can
        // replay a saved cancellation, never an intent that disappeared on crash.
        throw err
      }

      // Resolve the long-poll so the POS UI unblocks (existing behavior).
      const pending = this.pendingPayments.get(requestId)
      if (pending) {
        clearTimeout(pending.timeout)
        this.pendingPayments.delete(requestId)
        pending.resolve({
          requestId,
          status: 'timeout',
          errorMessage: 'Cancelación solicitada. Confirma el resultado en la terminal antes de volver a cobrar.',
          cancelRequested: true,
        })
      }
    }

    // `cancelEmitted` significa EMITIDO a un socket del registro. No promete recepción: la terminal puede estar
    // dormida (Doze) con el socket todavía registrado, y el APK publicado ni siquiera contesta la disposición.
    const cancelEmitted = await this.emitCancelToTerminal(terminalEntry?.socketId, terminalId, requestId, reason)
    if (terminalEntry?.socketId) {
      await this.probeUnresolvedForTerminal(terminalId, venueId, terminalEntry.socketId, requestId).catch(error =>
        logger.warn('⚠️ [TerminalPayment] Cancellation probe deferred', { requestId, venueId, error: String(error) }),
      )
    }
    // Se relee DESPUÉS del CAS y de la emisión: la terminal puede haber contestado ACCEPTED en ese hueco, y la
    // proyección tiene que decir la verdad de ESTE instante, no la que se supuso al escribir la intención.
    const fila = await prisma.terminalPaymentRequest.findFirst({ where: { requestId, venueId } })
    return { cancelIntent: 'RECORDED', cancelEmitted, payment: fila ? proyectarEstado(fila) : null }
  }

  /**
   * S1 (checkpoint 1 del webhook como primer confirmador, Codex 13-sep-2026). La terminal anuncia
   * `terminal:payment_attempt_opened { requestId, attemptId }` tras abrir un intento en su libreta, y aquí se decide
   * el DUEÑO de ese intento una sola vez y para siempre:
   *
   *  · sólo la terminal AUTENTICADA dueña de la solicitud (mismo venue, misma llave de terminal) puede vincular —
   *    la identidad sale del socket, nunca del payload;
   *  · `attemptId` es único global: el mismo intento sobre OTRA solicitud es 🚨 y NO se guarda;
   *  · repetir el mismo vínculo es idempotente, aunque la solicitud ya haya terminado;
   *  · sobre una solicitud cerrada, un intento NUEVO se guarda como EVIDENCIA TARDÍA: correlaciona un webhook o una
   *    consulta por intento, pero no autoriza volver a ejecutar el SDK. Con la ranura retenida (UNKNOWN) el intento
   *    sigue siendo en vuelo: es justo la evidencia que a esa fila le faltaba.
   *
   * El ack sale DESPUÉS de que la fila quedó escrita (la escritura se espera antes de contestar); un timeout de ese
   * ack en la terminal no bloquea el cobro ni autoriza otro intento — el registro y la recuperación siguen su camino
   * actual. Dos entregas simultáneas del mismo vínculo las resuelve el índice único: el perdedor relee al dueño.
   * Sin `ActivityLog`: es tráfico de cada cobro, no una anomalía.
   */
  async handleAttemptOpenedFromSocket(
    event: { requestId?: unknown; attemptId?: unknown },
    terminal: { socketId: string | null; terminalId: string; venueId: string },
  ): Promise<AttemptLinkAck> {
    const requestId = typeof event.requestId === 'string' ? event.requestId.trim() : ''
    const attemptId = typeof event.attemptId === 'string' ? event.attemptId.trim() : ''
    if (!requestId || !attemptId || requestId.length > 64 || attemptId.length > 64) return { success: false, reason: 'INVALID' }

    const terminalKey = normalizeTerminalId(terminal.terminalId)
    const row = await prisma.terminalPaymentRequest.findFirst({
      where: { requestId, venueId: terminal.venueId, terminalId: terminalKey },
      select: { requestId: true, venueId: true, status: true },
    })
    if (!row) {
      logger.warn('🛑 [TerminalPayment] Attempt link rejected: request is not owned by authenticated terminal socket', {
        requestId,
        attemptId,
        terminalId: terminal.terminalId,
        venueId: terminal.venueId,
        socketId: terminal.socketId,
      })
      return { success: false, reason: 'NOT_OWNER' }
    }
    // Codex R1 (P2): el permiso de EJECUTAR se contesta con el estado VIGENTE tras escribir el vínculo (una cancelación o
    // confirmación entre la lectura y la escritura no puede colarse como «autorizado»), y sólo lo da una solicitud en
    // vuelo de verdad (PENDING/SENT): CANCEL_REQUESTED y UNKNOWN retienen la ranura y conservan la evidencia, pero no
    // autorizan otra ejecución.
    const veredicto = async (outcome: 'LINKED' | 'ALREADY_LINKED' | 'LATE_EVIDENCE'): Promise<AttemptLinkAck> => {
      // hz:a001a134:D14: abrir un intento PRUEBA que el cobro llegó, aunque su acuse se haya perdido: una PENDING pasa a SENT como si
      // hubiera acusado. Va ANTES de leer el permiso: o el acuse vencido ya ganó (UNKNOWN: no se autoriza), o ya no puede cerrarla.
      await this.markDelivered(requestId, terminal.venueId)
      const vigente = await prisma.terminalPaymentRequest.findFirst({
        where: { requestId, venueId: terminal.venueId },
        select: { status: true },
      })
      const status = vigente?.status ?? row.status
      return {
        success: true,
        outcome: outcome === 'ALREADY_LINKED' ? outcome : ESTADOS_SIN_DESENLACE.includes(status) ? 'LINKED' : 'LATE_EVIDENCE',
        requestStatus: status,
        executionAuthorized: AUTORIZA_EJECUCION.includes(status),
      }
    }
    const otroDueno = (requestIdDueno: string): AttemptLinkAck => {
      logger.error('🚨 [TerminalPayment] attemptId already belongs to ANOTHER request — link refused, nothing written', {
        attemptId,
        requestId,
        ownerRequestId: requestIdDueno,
        terminalId: terminal.terminalId,
        venueId: terminal.venueId,
      })
      return { success: false, reason: 'ATTEMPT_OWNED_BY_OTHER_REQUEST' }
    }

    // 🔴 El índice único de `attemptId` es el ÚNICO árbitro del dueño: no hay pre-lectura. Una lectura previa
    // «para ahorrarse la excepción» esconde la carrera entre entregas simultáneas y deja este `catch` como código
    // muerto — el sabotaje de quitarlo no tumbaba ninguna prueba (13-sep). Un vínculo repetido o un intento de
    // otra solicitud llegan aquí como P2002 y se contestan por lo que quedó ESCRITO, nunca por lo que se leyó antes.
    // Codex R4-5 / R5-5: un approved de ESTE intento que llegó ANTES del vínculo pudo caer en el matcher débil y quedar
    // PROCESSED sobre el Payment de OTRO cobro del mismo segundo. El vínculo y la REAPERTURA de esos eventos son UNA
    // transacción: no existe vínculo sin que se hayan reabierto (el worker los confirma después por el vínculo, S2). Si la
    // reapertura falla, el vínculo no se escribe y la terminal reintenta el anuncio — el ACK sólo llega con lo durable.
    const { recuperarEventosDebilesPorVinculo } = await import('./tpv/angelpay-webhook.service')
    const { OPCIONES_DE_TRANSACCION_DEL_INTENTO, candadoDeIntento, candadoDeSolicitud } = await import('./tpv/candadoDeIntento')
    try {
      await prisma.$transaction(async tx => {
        // Codex r1 (P1-C): el candado de la SOLICITUD va antes que el del intento (orden fijo solicitud → intentos, el mismo de
        // la ventana): un vínculo no se publica mientras la ventana decide sobre su solicitud, y la ventana que llegue después
        // lo ve al enumerar los vínculos bajo ese mismo candado.
        await candadoDeSolicitud(tx, requestId)
        // Codex R6-2: la EXCLUSIÓN por intento va ANTES del INSERT y de consultar eventos. Un escritor débil que
        // conozca esta llave espera aquí; cuando este commit lo suelte, verá el vínculo publicado y decidirá por él.
        await candadoDeIntento(tx, attemptId)
        // D26 (Codex r1 #5): la hora del vínculo en UTC desde aquí, no el `DEFAULT CURRENT_TIMESTAMP` de la columna (la hora de pared
        // de la SESIÓN: en una base no-UTC quedaba seis horas atrás y el techo tras el cancel no veía un intento recién abierto).
        await tx.terminalPaymentAttemptLink.create({
          data: { requestId, attemptId, venueId: row.venueId, terminalId: terminalKey, createdAt: new Date() },
        })
        await recuperarEventosDebilesPorVinculo(attemptId, requestId, tx)
      }, OPCIONES_DE_TRANSACCION_DEL_INTENTO)
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        const dueno = await prisma.terminalPaymentAttemptLink.findUnique({ where: { attemptId }, select: { requestId: true } })
        if (dueno?.requestId === requestId) {
          // Codex R5-5: el vínculo REPETIDO también vuelve a mirar los eventos débiles (idempotente y barato). Aquí va fuera
          // de la transacción del vínculo, que ya es durable: un fallo se registra y no cambia el ACK.
          try {
            await recuperarEventosDebilesPorVinculo(attemptId, requestId)
          } catch (reaperturaError) {
            logger.error('⚠️ [TerminalPayment] No se pudieron reabrir los eventos débiles al repetir el vínculo', {
              attemptId,
              requestId,
              error: reaperturaError instanceof Error ? reaperturaError.message : String(reaperturaError),
            })
          }
          return await veredicto('ALREADY_LINKED')
        }
        return otroDueno(dueno?.requestId ?? 'desconocido')
      }
      throw error
    }
    return await veredicto(ESTADOS_SIN_DESENLACE.includes(row.status) ? 'LINKED' : 'LATE_EVIDENCE')
  }

  /**
   * S5 (checkpoint 1): el webhook fue el PRIMER confirmador de la solicitud. Despierta al POS que sigue esperando en el
   * long-poll (hoy cerrar la fila no lo resolvía: 5 min y un 504) y avisa a la terminal por su socket, sin ACK
   * obligatorio — la terminal decide qué hacer con su libreta (checkpoint 2: nunca cierra AUTORIZANDO con el SDK
   * dentro). Si el aviso se pierde o el POS vive en otra instancia, el resultado durable ya está en la fila.
   */
  async confirmFromWebhook(input: {
    requestId: string
    venueId: string
    paymentId: string
    attemptId: string
    amountCents: number
    tipCents: number
    /**
     * La liga del recibo digital que el registrador ya generó para este Payment. 🔴 Sin ella el POS imprime el ticket SIN
     * QR de recibo/factura: dibuja el QR con `receipt.receiptUrl`, y cuando el webhook gana la carrera este aviso es lo
     * ÚNICO que recibe (la terminal ya no le manda su `receipt`, y el cierre por `closeRowFromPaymentTx` ocurre ANTES de
     * que exista el recibo). Testarudo, 18→21-sep: 0/389 cobros cerrados por webhook llevaban la liga; 21/21 cerrados por
     * la terminal sí. Va también a la fila para que el GET, la réplica del POST y el vigía la lean.
     */
    receipt?: { receiptUrl: string; receiptAccessKey: string } | null
  }): Promise<{ posAwakened: boolean; terminalNotified: boolean }> {
    let posAwakened = false
    const receipt = input.receipt ?? undefined
    const pending = this.pendingPayments.get(input.requestId)
    if (pending && pending.venueId === input.venueId) {
      clearTimeout(pending.timeout)
      this.pendingPayments.delete(input.requestId)
      pending.resolve({ requestId: input.requestId, status: 'success', paymentId: input.paymentId, ...(receipt ? { receipt } : {}) })
      posAwakened = true
    }
    if (receipt) {
      // Fusión jsonb sobre el sobre VIGENTE (nunca leer-modificar-escribir): un `success` tardío de la terminal funde su sobre
      // con `{ ...socket, ...stored }` —lo guardado gana—, así que la liga sobrevive aunque la terminal llegue sin ella.
      // Best-effort: un fallo aquí no puede dejar al POS esperando ni callar el aviso a la terminal.
      try {
        await prisma.$executeRaw`
          UPDATE "TerminalPaymentRequest"
          SET "resultJson" = coalesce("resultJson", '{}'::jsonb) || ${JSON.stringify({ receipt })}::jsonb
          WHERE "requestId" = ${input.requestId} AND "venueId" = ${input.venueId}
            AND "paymentId" = ${input.paymentId} AND "status" = 'COMPLETED'::"TerminalPaymentRequestStatus"`
      } catch (error) {
        logger.warn('⚠️ [TerminalPayment] No se pudo guardar la liga del recibo en la solicitud confirmada por webhook', {
          requestId: input.requestId,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }
    let terminalNotified = false
    const row = await prisma.terminalPaymentRequest.findFirst({
      where: { requestId: input.requestId, venueId: input.venueId },
      select: { terminalId: true },
    })
    const entry = row ? terminalRegistry.getTerminal(row.terminalId) : undefined
    const socket = entry?.socketId ? socketManager.getServer()?.sockets.sockets.get(entry.socketId) : undefined
    if (socket && entry?.venueId === input.venueId) {
      socket.emit('terminal:payment_confirmed', {
        requestId: input.requestId,
        attemptId: input.attemptId,
        paymentId: input.paymentId,
        amountCents: input.amountCents,
        tipCents: input.tipCents,
        via: 'webhook',
        timestamp: new Date().toISOString(),
        // Aditivo: la TPV publicada no lo lee; la que imprima su ticket desde este aviso lo necesita para el QR.
        ...(receipt ? { receipt } : {}),
      })
      terminalNotified = true
    }
    logger.info('📣 [TerminalPayment] Confirmado por webhook', {
      requestId: input.requestId,
      venueId: input.venueId,
      paymentId: input.paymentId,
      posAwakened,
      terminalNotified,
    })
    return { posAwakened, terminalNotified }
  }

  /** El dueño de un intento (S1), para el webhook (S2) y la consulta por intento (S6). `null` = intento desconocido. */
  async findAttemptLink(
    attemptId: string,
  ): Promise<{ requestId: string; venueId: string; terminalId: string; createdAt: Date; operatorResolution: unknown } | null> {
    if (!attemptId) return null
    // `operatorResolution` (22-sep): S6 publica la declaración del cajero en `attempt.resolution`, y con solicitud vive aquí.
    return prisma.terminalPaymentAttemptLink.findUnique({
      where: { attemptId },
      select: { requestId: true, venueId: true, terminalId: true, createdAt: true, operatorResolution: true },
    })
  }

  /**
   * S6: la consulta durable POR INTENTO que hace la terminal al reconectar (checkpoint 2, N3). Contesta dos cosas por
   * separado —qué pasó con ESTE intento y en qué está la solicitud— y sólo para intentos de la terminal autenticada y
   * del venue del token. Un intento desconocido, de otra terminal o de otro venue se contesta IGUAL (`null`): sin
   * evidencia. 🔴 Nunca se traduce a «no cobrado»: la ausencia de Payment, un timeout de la solicitud o un rechazo
   * aislado no acreditan ausencia de cargo (S7 admite un `approved` posterior del mismo intento).
   * Nunca atribuye a A el Payment de B: el Payment del intento es el de SU llave (`idempotencyKey === attemptId`);
   * el ganador de la solicitud viaja aparte, en `request`.
   */
  /**
   * 🔴 Pieza D (22-sep) — la consulta por SOLICITUD, hermana de S6.
   *
   * Nace de un hallazgo en hardware: una N86 llevaba **25 horas** mostrando «quedó un cobro de $50 sin confirmar»
   * sobre una solicitud que este servidor ya había resuelto (`FAILED / OPERATOR_RECONCILED_NO_CHARGE`). Su bandeja
   * seguía en `PROCESSING`, su libreta no tenía NINGÚN intento de esa solicitud, y nada podía alcanzarla: toda la
   * recuperación consulta por INTENTO, y esa fila no tiene intento. El cajero veía un aviso permanente —con el
   * contador subiendo— sobre dinero ya conciliado, y no tenía forma de quitarlo.
   *
   * Es SÓLO LECTURA y con la MISMA pertenencia que S6: venue del token y terminal del JWT. `resuelta` es la única
   * respuesta que la terminal necesita para cerrar su bandeja, y se calcula con el MISMO predicado que decide si
   * una solicitud sigue reteniendo la ranura (`UNRESOLVED_FINANCIAL_OUTCOME`): si el servidor aún la considera sin
   * desenlace, aquí también lo dice. Nunca acredita por sí sola ausencia de cobro — eso lo dicen `outcome` y
   * `outcomeEvidence` de la proyección, igual que siempre.
   */
  async consultarSolicitudDeTerminal(input: {
    requestId: string
    venueId: string
    terminalSerial: string
  }): Promise<{ request: TerminalPaymentStatus & { closedVia: string | null }; resuelta: boolean; ejecutable: boolean } | null> {
    const terminalKey = typeof input.terminalSerial === 'string' ? normalizeTerminalId(input.terminalSerial) : ''
    const requestId = typeof input.requestId === 'string' ? input.requestId.trim() : ''
    if (!requestId || !terminalKey || !input.venueId) return null

    // La pertenencia va en el WHERE: una solicitud de otra terminal o de otro venue no existe para quien pregunta.
    let row = await prisma.terminalPaymentRequest.findFirst({
      where: { requestId, venueId: input.venueId, terminalId: terminalKey },
    })
    if (!row) return null
    // Cobro simple · S1: la primera lectura cierra la fila vencida (ver `getPaymentStatus`).
    if (await this.cerrarSiVencio(row))
      row =
        (await prisma.terminalPaymentRequest.findFirst({ where: { requestId, venueId: input.venueId, terminalId: terminalKey } })) ?? row

    // `resuelta` = el servidor ya NO la cuenta como desenlace pendiente. Se mide con el MISMO predicado que retiene
    // la ranura, para que las dos respuestas no puedan divergir: preguntar aquí y preguntar allá dicen lo mismo.
    const sinDesenlace = await prisma.terminalPaymentRequest.count({
      where: { AND: [{ requestId, venueId: input.venueId }, UNRESOLVED_FINANCIAL_OUTCOME] },
    })
    // 🔴 Codex r6 (P2-7): ese predicado clasifica LA FILA de solicitud — no mira Payments ni eventos. Así que una
    // solicitud ya liberada a la que después entra una aprobación durable pendiente de re-retener salía `resuelta:true`,
    // y la terminal apagaba su último aviso sobre dinero que S6 sí veía. Se exige además que no conste evidencia
    // positiva, con las MISMAS dos preguntas que usa el CAS de la liberación (una sola definición de «consta dinero»).
    // 🔴 Codex r7 (P2-2): y el dinero con la llave de sus intentos por la regla ÚNICA (cualquier estado, llave recortada), más
    // la evidencia de conciliación pendiente: `hayPagoLigadoSql` sólo ve cobros COMPLETED, y un Payment PENDING del intento
    // —que S6 y el POST sí ven— salía `resuelta:true`.
    const [evidencia] = await prisma.$queryRaw<{ hay: boolean }[]>`
      SELECT (${hayAprobadoVinculadoSql(requestId, input.venueId)} OR ${hayPagoLigadoSql(requestId, input.venueId)}
           OR ${hayDineroDeSusIntentosSql(requestId, input.venueId)}
           OR ${hayEvidenciaDeConciliacionSql(requestId, input.venueId)}) AS "hay"`
    return {
      request: { ...proyectarEstado(row), closedVia: row.closedVia ?? null },
      resuelta: sinDesenlace === 0 && evidencia?.hay !== true,
      // hz:29b088b2:D1: con el estado GUARDADO, no con el proyectado: en los 10 s de «sin respuesta» la fila se enseña SENT aunque ya
      // se va a soltar. La PAX no anuncia su intento (S1) y lo pregunta aquí antes de abrir el lector.
      ejecutable: AUTORIZA_EJECUCION.includes(row.status),
    }
  }

  async consultarIntentoDeTerminal(input: {
    attemptId: string
    venueId: string
    terminalSerial: string
  }): Promise<TerminalAttemptStatus | null> {
    const attemptId = typeof input.attemptId === 'string' ? input.attemptId.trim() : ''
    const terminalKey = typeof input.terminalSerial === 'string' ? normalizeTerminalId(input.terminalSerial) : ''
    if (!attemptId || attemptId.length > 64 || !terminalKey || !input.venueId) return null

    // 🔴 «Ninguna terminal muerta» (founder, 22-sep): la consulta es POR INTENTO, y un **Pago rápido** —cobro iniciado EN la
    // terminal, sin solicitud del POS— no puede tener vínculo, porque `TerminalPaymentAttemptLink.requestId` es obligatorio con
    // FK a la solicitud. Antes eso devolvía `null` ⇒ 404 ⇒ la pantalla se quedaba sin reloj, sin botón y sin reintento, y su
    // fila `INDETERMINADO` sin `orderId` apartaba EL APARATO ENTERO (medido en la N86: 13 de 27 intentos son de esta clase).
    // Sin vínculo se contesta IGUAL, con lo que SÍ consta de ESTA terminal: la atribución del Payment cae entonces en la rama
    // por SERIAL que ya existía abajo (`terminalPaymentRequestId == null && serial === terminalKey`), que es exactamente el
    // cobro local. Lo que NO cambia: con vínculo se siguen exigiendo venue y terminal, y nada de esto acredita ausencia de
    // cargo — `NOT_RECORDED`/`NONE` es «no sé», y es justo lo que habilita la ventana de confirmación y la declaración.
    const link = await this.findAttemptLink(attemptId)
    if (link && (link.venueId !== input.venueId || normalizeTerminalId(link.terminalId) !== terminalKey)) return null
    let row = link ? await prisma.terminalPaymentRequest.findFirst({ where: { requestId: link.requestId, venueId: input.venueId } }) : null
    // Cobro simple · S1: la primera lectura cierra la fila vencida (ver `getPaymentStatus`).
    if (link && row && (await this.cerrarSiVencio(row)))
      row = (await prisma.terminalPaymentRequest.findFirst({ where: { requestId: link.requestId, venueId: input.venueId } })) ?? row
    // Un vínculo cuya solicitud no existe es un estado incoherente, no un cobro local: se conserva el 404 de siempre.
    if (link && !row) return null

    // La declaración del cajero sobre ESTE intento (22-sep, pieza B). Con vínculo vive en él; sin vínculo, en su propia
    // tabla. 🔴 Acotada a este venue Y esta terminal: la declaración de una terminal no la ve otra, igual que el resto.
    // 🔴 Codex r6 (P2-6): se lee SIEMPRE, también con vínculo. Declarar en local y que el vínculo aparezca DESPUÉS
    // (el POS reclama esa venta más tarde) dejaba `resolution:null`: el POST sí encontraba el testimonio previo y
    // prohibía otro, pero la consulta ya no lo publicaba — y el cliente, tras perder la respuesta original, se quedaba
    // sin una declaración recuperable. Manda la del vínculo si existe; si no, la local, que es igual de acreditada.
    const declaracionLocal = await prisma.terminalAttemptResolution.findFirst({
      where: { attemptId, venueId: input.venueId, terminalId: terminalKey },
      select: { resolution: true },
    })
    const resolution = (link ? link.operatorResolution : null) ?? declaracionLocal?.resolution ?? null

    // Codex R1 (P1-7 / P2): la EVIDENCIA se acota al venue del vínculo (un approved recibido por el merchant de OTRO venue
    // —LINK_VENUE_MISMATCH— no es evidencia de este intento — ver la consulta SQL de evidencia más abajo); y un Payment
    // con `type` NULL (fila vieja) cuenta igual que uno REGULAR.
    const [candidato, ganador] = await Promise.all([
      prisma.payment.findFirst({
        where: { venueId: input.venueId, idempotencyKey: attemptId, OR: [{ type: null }, { type: { not: PaymentType.REFUND } }] },
        select: {
          id: true,
          status: true,
          amount: true,
          tipAmount: true,
          idempotencyKey: true,
          terminalPaymentRequestId: true,
          processorData: true,
          terminal: { select: { serialNumber: true } },
        },
      }),
      row?.paymentId
        ? prisma.payment.findUnique({ where: { id: row.paymentId }, select: { id: true, idempotencyKey: true } })
        : Promise.resolve(null),
    ])

    // Codex R1 (P1-7): el Payment con la llave del intento sólo es de ESTE intento si su procedencia lo ata a esta
    // solicitud (columna, huella o conciliación de segunda captura) o, sin solicitud, a esta terminal. Un Payment con
    // la misma llave pero de otra solicitud u otra terminal es una CONTRADICCIÓN: se conserva la incertidumbre
    // (NOT_RECORDED) y se declara, nunca se presenta como dinero propio.
    const datosCandidato =
      candidato?.processorData && typeof candidato.processorData === 'object' && !Array.isArray(candidato.processorData)
        ? (candidato.processorData as Record<string, unknown>)
        : null
    const reconciliacionCandidato =
      datosCandidato?.reconciliation && typeof datosCandidato.reconciliation === 'object'
        ? (datosCandidato.reconciliation as Record<string, unknown>)
        : null
    const serialKey = (valor: unknown): string | null => (typeof valor === 'string' && valor.trim() ? normalizeTerminalId(valor) : null)
    // 🔴 Sin solicitud (cobro local) las tres comparaciones por `requestId` NO se evalúan: con `row?.requestId` valiendo
    // `undefined`, un `datosCandidato.terminalPaymentRequestId` AUSENTE daría `undefined === undefined` ⇒ atribuible sin
    // comprobar el serial, y un Payment de OTRA terminal se presentaría como dinero propio. Por eso van bajo `!!row`.
    const atribuiblePorSolicitud =
      !!candidato &&
      !!row &&
      (candidato.terminalPaymentRequestId === row.requestId ||
        datosCandidato?.terminalPaymentRequestId === row.requestId ||
        reconciliacionCandidato?.requestId === row.requestId)
    // 🔴 Codex P1-1 (22-sep): con un `OR`, un Payment cuyas DOS identidades DISCREPAN —snapshot de A en
    // `processorData.deviceSerialNumber`, relación de B en `Terminal`— era reclamado como propio por A **y** por B. Ese
    // estado lo produce el código actual: `payment.tpv.controller` resuelve `terminalId` con el `deviceSerialNumber` del
    // CUERPO y guarda en `processorData` el serial AUTENTICADO del JWT. Consecuencia medida: la terminal que NO cobró veía
    // `RECORDED`, su fila pasaba a REGISTRADO y soltaba la retención. Sin vínculo la pertenencia tiene que ser ACREDITADA:
    // debe haber al menos una identidad, y TODAS las presentes tienen que ser ésta. Una identidad que contradice no se
    // compensa con otra que coincide.
    const identidadesDelPago = [serialKey(datosCandidato?.deviceSerialNumber), serialKey(candidato?.terminal?.serialNumber)].filter(
      (s): s is string => s !== null,
    )
    // Toda referencia del Payment a una solicitud (columna, huella o conciliación). Codex (14-oct, P2): con UNA sola presente
    // —p. ej. sólo `reconciliation.requestId` de una solicitud ajena— la rama por serial lo acreditaba sin mirarla.
    const solicitudesDelPago = [
      candidato?.terminalPaymentRequestId,
      datosCandidato?.terminalPaymentRequestId,
      reconciliacionCandidato?.requestId,
    ].filter(r => r != null)
    const atribuiblePorTerminal =
      !!candidato && solicitudesDelPago.length === 0 && identidadesDelPago.length > 0 && identidadesDelPago.every(s => s === terminalKey)
    // 🔴 QA PAX (14-oct): el camino de cobro de la PAX/Blumon no emite `terminal:payment_attempt_opened`, así que su cobro
    // REMOTO nunca tiene vínculo (prod: 0 en 8 cobros remotos de PAX en 30 días) — y su Payment SÍ trae la solicitud. Ninguna
    // rama de arriba lo acreditaba y, tras reiniciar la app, S6 le publicaba una contradicción FALSA («posible cobro doble»).
    // Sin vínculo se acredita sólo si TODAS las referencias del Payment a una solicitud dicen la MISMA, esa solicitud es de
    // este venue y está ASIGNADA a esta terminal, y todas las identidades de serial son ésta. Con vínculo no aplica.
    const [primera] = solicitudesDelPago
    const solicitudDelPago =
      !link && typeof primera === 'string' && solicitudesDelPago.every(r => r === primera)
        ? await prisma.terminalPaymentRequest.findFirst({ where: { requestId: primera, venueId: input.venueId } })
        : null
    const atribuiblePorSolicitudDeEstaTerminal =
      !!solicitudDelPago &&
      normalizeTerminalId(solicitudDelPago.terminalId) === terminalKey &&
      identidadesDelPago.length > 0 &&
      identidadesDelPago.every(s => s === terminalKey)
    const atribuible = atribuiblePorSolicitud || atribuiblePorTerminal || atribuiblePorSolicitudDeEstaTerminal
    // Codex (14-oct, P1): la solicitud así acreditada se publica igual que la del vínculo —`requestId`, `request`, `isWinner`—:
    // sin ella la TPV no puede rechazar una respuesta de OTRA solicitud ni cerrar su bandeja con el ganador.
    const solicitud = row ?? (atribuiblePorSolicitudDeEstaTerminal ? solicitudDelPago : null)
    // 🔴 Codex r4-3 (22-sep): el candidato se busca por venue propio y llave EXACTA, mientras el veto del POST busca
    // GLOBAL y con la llave normalizada. La diferencia dejaba pasar por «declaración limpia» un pago que apareció
    // DESPUÉS, con la llave sucia o en otro negocio — y el cliente usa esta respuesta para soltar la venta. Aquí no se
    // publica NADA de ese pago (ni id, ni importe, ni negocio): sólo que existe algo que contradice.
    // 🔴 Codex r7 (P2-3): con la regla ÚNICA (`hayDineroConEstaLlaveSql`), no con SQL propio. Aquí había una copia de dos ramas
    // —`llave = A OR recorte = A`— que ni usaba el índice del recorte (esto corre cada 5 s en el sondeo) ni decía lo mismo que
    // el POST: excluía los REFUND, y el veto del POST no. Aceptar la declaración y poder usarla tienen que decir lo mismo.
    const dineroNoAtribuible =
      !candidato && (await prisma.$queryRaw<{ hay: boolean }[]>`SELECT ${hayDineroConEstaLlaveSql(attemptId)} AS "hay"`)[0]?.hay === true
    const paymentContradiction = (!!candidato && !atribuible) || dineroNoAtribuible
    if (paymentContradiction && candidato) {
      logger.error(
        '🚨 [TerminalPayment] Un Payment con la llave del intento NO es atribuible a esta solicitud/terminal — se conserva la incertidumbre',
        {
          attemptId,
          requestId: row?.requestId ?? null,
          terminalKey,
          paymentId: candidato.id,
          paymentRequestId: candidato.terminalPaymentRequestId,
        },
      )
    }
    const pago = atribuible ? candidato : null

    // Evidencia del procesador SOBRE ESTE INTENTO: un `approved` cuenta aunque no haya creado dinero (importe distinto ⇒
    // conciliación); un veredicto distinto de approved es DECLINED; un evento sin `status` legible no es veredicto.
    // Codex R2/R3/R4 (P1-7 / P2): la evidencia también exige PROCEDENCIA, y se resuelve EXACTA en una sola consulta —
    // sin presupuesto de páginas que un intento con miles de eventos pudiera agotar. Un webhook firmado del mismo venue cuyo
    // serial es de otra terminal (S2 lo rechazó: `LINK_TERMINAL_MISMATCH`, o su serial normalizado no es el de esta
    // terminal) no es evidencia — es una CONTRADICCIÓN que se declara (`evidenceContradiction`), sin descartar un approved
    // legítimo de esta terminal con importe discrepante. El serial se normaliza en SQL con la MISMA regla que
    // `terminalIdentityKey` (trim, sin prefijo AVQD-, minúsculas). Codex R14-3: el estado bancario se clasifica con la MISMA regla
    // que el receptor y el backfill (`estadoBancarioSql`: tipo JSON + trim como JS): sólo APROBADO cuenta como aprobación y sólo
    // RECHAZADO como rechazo; `null` presente, un número, un objeto o una cadena vacía NO son veredicto (antes `->>` volvía texto
    // un `123` o un `{}` y S6 publicaba DECLINED sin rechazo bancario acreditado).
    // Lógica trivalente de SQL: un `errorReason` NULL (evento sano) no puede volver NULL la contradicción entera — por eso
    // `IS NOT DISTINCT FROM` y no `=`; sin eso, el approved propio del evento CONFIRMADO desaparecía de la evidencia.
    const evidencia = await prisma.$queryRaw<
      { contradicciones: bigint | number; sinDueno: bigint | number; aprobadoAt: Date | null; veredictoAt: Date | null }[]
    >`
      WITH eventos AS (
        SELECT
          e."createdAt",
          e."errorReason",
          ${estadoBancarioSql(Prisma.sql`coalesce(e."payload"->'payload'->'status', e."payload"->'status')`)} AS estado,
          nullif(regexp_replace(coalesce(e."payload"->'payload'->>'terminalSerial', ''), ${PATRON_SQL_TRIM_COMO_JS}, '', 'g'), '') AS serial,
          -- 🔴 Codex r5-2 (22-sep): el filtro de venue se movió de la CLÁUSULA a una COLUMNA. Filtrarlo aquí borraba el
          -- evento de otro negocio ANTES de calcular ningún aviso, así que una declaración salía «limpia» aunque el POST
          -- la hubiera vetado por procedencia — y el cliente la usa para liberar. Se separa ATRIBUCIÓN de VETO: un evento
          -- ajeno no es dinero propio (no puede dar APPROVED), pero SÍ contradice. Nada de ese evento se publica.
          (e."venueId" IS NOT DISTINCT FROM ${input.venueId}) AS "deEsteVenue"
        FROM "ProviderEventLog" e
        WHERE e."provider" = 'PAYMENT_PROCESSOR'
          AND e."attemptId" = ${attemptId}
          AND e."eventId" LIKE 'angelpay-%'
      ), clasificados AS (
        SELECT
          "createdAt",
          estado,
          (
            "errorReason" IS NOT DISTINCT FROM 'LINK_TERMINAL_MISMATCH'
            OR (serial IS NOT NULL AND lower(regexp_replace(serial, '^AVQD-', '', 'i')) <> ${terminalKey})
            -- r5-2: recibido por OTRO negocio ⇒ contradice, exactamente como lo trata el veto del POST.
            OR NOT "deEsteVenue"
          ) AS contradice,
          -- 🔴 Codex P1-2 (22-sep): un serial AUSENTE se vuelve NULL, así que no «contradice» a nadie. CON vínculo eso da
          -- igual: la pertenencia la acredita el vínculo. SIN vínculo no hay nada más, y ese «approved» se publicaba como
          -- propio a CUALQUIER terminal del venue — que además el recuperador de la TPV guarda de forma DURABLE en la fila
          -- consultada. Sin vínculo, la pertenencia la da SÓLO el serial del evento: uno ausente no es evidencia de nadie.
          -- No es una contradicción (no acusa a otra terminal): simplemente no cuenta.
          ("deEsteVenue" AND (${!!link} OR serial IS NOT NULL)) AS "conDueno"
        FROM eventos
      )
      SELECT
        (SELECT count(*) FROM clasificados WHERE contradice) AS contradicciones,
        -- 🔴 Codex P1-3 (22-sep): un evento del procesador SIN serial y SIN vínculo no «contradice» (no acusa a otra
        -- terminal) y tampoco cuenta como evidencia propia — queda en tierra de nadie. Eso está bien para decidir el
        -- desenlace, pero dejaba publicar una declaración del cajero como si nada la desmintiera, y el cliente la usa
        -- para soltar la venta. Se cuenta aparte para poder DECIRLO.
        -- 🔴 Codex r4-4: sólo cuenta la evidencia que PODRÍA ser dinero. Un evento huérfano con veredicto RECHAZADO no
        -- puede ser un cobro de nadie —el propio veto del POST lo deja declarar—, y contarlo dejaba este aviso encendido
        -- para siempre: la declaración se aceptaba y luego no se podía usar. Aceptar y poder usar tienen que decir lo mismo.
        (SELECT count(*) FROM clasificados WHERE NOT contradice AND NOT "conDueno" AND estado IS DISTINCT FROM 'RECHAZADO') AS "sinDueno",
        (SELECT max("createdAt") FROM clasificados WHERE NOT contradice AND "conDueno" AND estado = 'APROBADO') AS "aprobadoAt",
        (SELECT max("createdAt") FROM clasificados WHERE NOT contradice AND "conDueno" AND estado = 'RECHAZADO') AS "veredictoAt"`
    const resumen = evidencia[0] ?? { contradicciones: 0, sinDueno: 0, aprobadoAt: null, veredictoAt: null }
    // Evidencia del procesador para este intento que no se pudo atribuir a nadie. NO cambia `processorEvidence` ni el
    // desenlace —seguiría siendo inventarle un dueño—: se publica aparte para que la terminal sepa que hay algo que
    // impide usar una declaración para liberar la venta.
    const unattributedEvidence = Number(resumen.sinDueno ?? 0) > 0
    const evidenceContradiction = Number(resumen.contradicciones) > 0
    const propioAprobado = resumen.aprobadoAt ? { createdAt: new Date(resumen.aprobadoAt) } : null
    const propioConVeredicto = resumen.veredictoAt ? { createdAt: new Date(resumen.veredictoAt) } : null
    if (evidenceContradiction) {
      logger.error(
        '🚨 [TerminalPayment] Evidencia del procesador con el serial de OTRA terminal para este intento — no cuenta como evidencia',
        {
          attemptId,
          requestId: row?.requestId ?? null,
          terminalKey,
        },
      )
    }
    const conVeredicto = propioAprobado ?? propioConVeredicto
    // 🔴 Codex final-2 (P1-2): la aprobación FIRMADA de este intento que llegó y la base no pudo guardar también es dinero — la
    // misma respuesta que un aprobado durable sin Payment. Sin esto, una liberación ANTERIOR (aceptada antes del aviso) se seguía
    // publicando limpia y la terminal la usaba para liberar. Se pregunta por LA PUERTA, que también despierta su reingreso.
    const aprobadoSinGuardar = puertaDelDinero(attemptId)
    if (aprobadoSinGuardar && !propioAprobado) {
      logger.warn('⚠️ [TerminalPayment] S6 publica como APPROVED una aprobación que la base todavía no guarda (reingreso en curso)', {
        attemptId,
        requestId: row?.requestId ?? null,
        terminalKey,
      })
    }
    const processorEvidence: AttemptProcessorEvidence =
      propioAprobado || aprobadoSinGuardar ? 'APPROVED' : conVeredicto ? 'DECLINED' : 'NONE'

    const datos = pago ? datosCandidato : null
    const reconciliacion =
      datos?.reconciliation && typeof datos.reconciliation === 'object' && !Array.isArray(datos.reconciliation)
        ? (datos.reconciliation as Record<string, unknown>)
        : null
    // Codex R5 (P2): la evidencia PENDING puede ser de dos tipos (segunda captura o COLISIÓN de referencia, R4-6); ninguna
    // es «cobrado» ni «no cobrado» — la terminal las ve como lo que son.
    const evidenciaPendiente = !!pago && pago.status !== TransactionStatus.COMPLETED ? reconciliacion?.kind : null
    const esSegundaCaptura = evidenciaPendiente === 'POSSIBLE_SECOND_CAPTURE'
    const outcome: AttemptOutcome =
      pago?.status === TransactionStatus.COMPLETED
        ? 'RECORDED'
        : esSegundaCaptura
          ? 'SECOND_CAPTURE_EVIDENCE'
          : evidenciaPendiente === 'POSSIBLE_REFERENCE_COLLISION'
            ? 'REFERENCE_COLLISION_EVIDENCE'
            : 'NOT_RECORDED'
    const centavos = (valor: Prisma.Decimal | number | string | null | undefined) =>
      valor === null || valor === undefined ? null : new Prisma.Decimal(valor).mul(100).round().toNumber()

    // El ganador de una solicitud acreditada sin vínculo no se conocía al leer `ganador` (iba por `row`).
    const ganadorDeLaSolicitud =
      ganador ??
      (!row && solicitud?.paymentId
        ? await prisma.payment.findUnique({ where: { id: solicitud.paymentId }, select: { id: true, idempotencyKey: true } })
        : null)
    let winnerAttemptId: string | null = null
    if (ganadorDeLaSolicitud?.idempotencyKey) {
      if (ganadorDeLaSolicitud.idempotencyKey === attemptId) winnerAttemptId = attemptId
      else {
        const vinculoDelGanador = await this.findAttemptLink(ganadorDeLaSolicitud.idempotencyKey)
        winnerAttemptId = !!solicitud && vinculoDelGanador?.requestId === solicitud.requestId ? ganadorDeLaSolicitud.idempotencyKey : null
      }
    }

    return {
      attemptId,
      requestId: solicitud?.requestId ?? null,
      attempt: {
        attemptId,
        outcome,
        paymentId: pago?.id ?? null,
        paymentStatus: pago?.status ?? null,
        recordedVia: pago ? (datos?.registradoVia === 'webhook' ? 'webhook' : 'terminal') : null,
        amountCents: pago ? centavos(pago.amount) : null,
        tipCents: pago ? centavos(pago.tipAmount) : null,
        isWinner: !!pago && solicitud?.paymentId === pago.id,
        winnerPaymentId: esSegundaCaptura
          ? ((typeof reconciliacion?.winnerPaymentId === 'string' ? reconciliacion.winnerPaymentId : null) ?? solicitud?.paymentId ?? null)
          : null,
        processorEvidence,
        processorEvidenceAt: conVeredicto?.createdAt.toISOString() ?? null,
        paymentContradiction,
        evidenceContradiction,
        unattributedEvidence,
        linkedAt: link?.createdAt.toISOString() ?? null,
        resolution,
      },
      request: solicitud ? { ...proyectarEstado(solicitud), closedVia: solicitud.closedVia ?? null, winnerAttemptId } : null,
    }
  }

  /**
   * S5: recuperación del long-poll desde la FILA. Un POS que sigue esperando en memoria mientras la solicitud ya quedó
   * COMPLETED con Payment (el webhook confirmó desde otra instancia, o el aviso —socket o webhook— se perdió) recibe
   * el resultado durable en vez de un 504 a los 5 min. Despierta con cualquier desenlace FINAL (Codex S1 r2, R2-4: también el
   * «no cobrado» que escribió otro camino); el incierto sigue esperando (nunca se inventa). La llama el vigía cada tick, por lotes.
   */
  async resolvePendingFromDurableState(): Promise<{ resolved: number; checked: number }> {
    const esperando = [...this.pendingPayments.values()]
    if (esperando.length === 0) return { resolved: 0, checked: 0 }
    // Codex R1 (P2): por LOTES acotados — el mapa en memoria no tiene tope y una consulta con cientos de ids no es una consulta.
    const LOTE = 100
    const seleccion = {
      requestId: true,
      venueId: true,
      status: true,
      paymentId: true,
      resultJson: true,
      failureCode: true,
      cancelDisposition: true,
    } as const
    const rows: Prisma.TerminalPaymentRequestGetPayload<{ select: typeof seleccion }>[] = []
    for (let i = 0; i < esperando.length; i += LOTE) {
      const lote = esperando.slice(i, i + LOTE)
      rows.push(
        ...(await prisma.terminalPaymentRequest.findMany({
          where: { requestId: { in: lote.map(p => p.requestId) } },
          take: lote.length,
          select: seleccion,
        })),
      )
    }
    let resolved = 0
    for (const row of rows) {
      const pending = this.pendingPayments.get(row.requestId)
      if (!pending || pending.venueId !== row.venueId) continue
      // R4-A: la foto del lote sólo elige candidatas; la respuesta sale de la lectura única de esa fila (`resolverEsperaDelPos`).
      if (desenlaceCanonico(row).outcome === 'UNRESOLVED') continue
      if (await this.resolverEsperaDelPos(row.requestId, row.venueId)) {
        resolved++
        logger.info('🔁 [TerminalPayment] Long-poll resolved from durable state (notice lost or confirmed elsewhere)', {
          requestId: row.requestId,
          venueId: row.venueId,
        })
      }
    }
    return { resolved, checked: esperando.length }
  }

  /** La fila al vencer el long-poll: el resultado durable si ya tiene desenlace FINAL (R2-4), o `null` (incierto, como siempre). */
  private async desenlaceDurableAlVencer(requestId: string, venueId: string): Promise<TerminalPaymentResult | null> {
    try {
      const lectura = await this.leerParaLaEspera(requestId, venueId)
      return lectura.tipo === 'FINAL' ? lectura.resultado : null
    } catch (error) {
      logger.error('❌ [TerminalPayment] Could not read durable state at long-poll timeout', { requestId, error: String(error) })
      return null
    }
  }

  /**
   * S2 · el temporizador en proceso que suelta la RANURA tras el cese acreditado (la RAPIDEZ). A3 lo llama la PRIMERA vez que se
   * sella `executionClosedAt`, con cualquier fila no COMPLETED: la elegibilidad la decide `soltarRanuraTrasCierre` al releer.
   * Idempotente por `requestId` y `unref`: no retiene el proceso. Tras un reinicio (o si el gancho no llegó a llamarse porque algo
   * tronó después del sello) la DURABILIDAD es del watchdog (`liberarTrasCierreDeEjecucion`).
   */
  private programarLiberacionTrasCierre(requestId: string, venueId: string): void {
    if (this.liberacionesTrasCierre.has(requestId)) return
    // Regla 8 de `contexto-de-ejecucion.md`: continúa la operación de la sonda ⇒ corre con una COPIA de su contexto.
    const contexto = getContext()
    const t = setTimeout(() => {
      this.liberacionesTrasCierre.delete(requestId)
      const vuelta = () =>
        this.soltarRanuraTrasCierre({ requestId, venueId }, new Date(), 'TIMER').catch(err =>
          logger.error('[TerminalPayment] slot release after the execution closed failed — the watchdog retries', {
            requestId,
            venueId,
            error: err instanceof Error ? err.message : String(err),
          }),
        )
      return contexto ? runWithContext({ ...contexto }, vuelta) : runOutsideContext(vuelta)
    }, SOLTAR_RANURA_TRAS_CIERRE_MS)
    t.unref?.()
    this.liberacionesTrasCierre.set(requestId, t)
  }

  /**
   * A4b (extraído en A8, sin cambiarlo): el POS que todavía espera esta venta en memoria (long-poll, hasta 5 min) recibe ya lo que
   * sabe el servidor tras soltar SÓLO LA RANURA: la terminal quedó libre y la venta necesita confirmación. `timeout` = sin desenlace
   * (las apps nunca lo leen como «no se cobró»); es lo mismo que recibiría a los 5 min, antes. Sólo la MISMA espera de ESTE negocio.
   * Lo usan el destrabe tras el cese acreditado (`soltarRanuraTrasCierre`) y la ventana sin el aviso del banco comprobado.
   */
  private contestarRanuraLibreAlPos(requestId: string, venueId: string): boolean {
    const espera = this.pendingPayments.get(requestId)
    if (!espera || espera.venueId !== venueId) return false
    clearTimeout(espera.timeout)
    this.pendingPayments.delete(requestId)
    espera.resolve({ requestId, status: 'timeout', errorMessage: TEXTO_RANURA_LIBRE_VENTA_EN_DUDA })
    return true
  }

  /**
   * S2 (A4b, decisión del founder del 21-oct: «el cajero, con un toque»): el destrabe de RANURA de 20 min de S4, sin esperar los
   * 20 min ni el latido, cuando la terminal NUEVA acreditó el cese de la ejecución (`executionClosedAt`) hace ≥ 10 s. Escribe lo
   * MISMO que ese destrabe (`TIMED_OUT / AUTO_RELEASED`): se suelta CAPACIDAD, no la obligación. La VENTA sigue en duda (TIMED_OUT
   * es UNRESOLVED, cercada en cualquier terminal) hasta que una persona declare «no se cobró» (E2) o el dinero la concilie por el
   * cierre común (un Payment tardío o el barrido de las soltadas por política). NUNCA escribe «no se cobró» ni mide el silencio
   * del banco: por eso no mira cuentas, avisos ni vetos de dinero — un Payment o un aprobado ligado no la retienen.
   *  · Sólo filas UNKNOWN: A3 pasa a UNKNOWN/EXECUTION_CLOSED las SENT y CANCEL_REQUESTED que sella. Las TIMED_OUT retenidas por la
   *    ventana las suelta S2-bis (en `releaseUnprovenNegativesAfterWindow`, con su aviso de dinero).
   *  · Sin la marca —TPV 2.12.5, NOT_FOUND de una TPV vieja— NUNCA: sigue el reloj de 20 min con latido (decisión «B»).
   *  · Sin latido: la terminal acaba de contestar la sonda. Pero un ACTIVE POSTERIOR sin desmentir contradice el certificado, y
   *    entonces la fila vuelve al camino de siempre.
   *  · El CAS revalida que la fila siga UNKNOWN, que el cese siga puesto y que no haya llegado otro ACTIVE; el asiento va en la
   *    MISMA transacción. Bajo el candado de la solicitud: la declaración del cajero se serializa con este destrabe.
   * Lo llaman el temporizador (`TIMER`) y el watchdog (`WATCHDOG`); entre los dos, un solo asiento. Los dos concilian antes un
   * Payment ya registrado (`RECONCILED`, revisión A4b y Codex servidor r4): ahí no se suelta nada.
   */
  async soltarRanuraTrasCierre(
    fila: Pick<FilaDeCobroRemoto, 'requestId' | 'venueId'>,
    now: Date,
    origen: 'TIMER' | 'WATCHDOG',
  ): Promise<'RELEASED' | 'RECONCILED' | 'NOT_ELIGIBLE'> {
    const { requestId, venueId } = fila
    const row = await prisma.terminalPaymentRequest.findFirst({ where: { requestId, venueId } })
    const cerradaEn = row?.executionClosedAt
    const corte = new Date(now.getTime() - SOLTAR_RANURA_TRAS_CIERRE_MS)
    if (!row || !cerradaEn || cerradaEn.getTime() > corte.getTime()) return 'NOT_ELIGIBLE'
    if (row.status !== TerminalPaymentRequestStatus.UNKNOWN || sondaReportoActiva(row)) return 'NOT_ELIGIBLE'

    // Revisión A4b (menor 1) + Codex servidor r4: el dinero que YA está registrado manda antes que soltar. Un Payment conciliable
    // cuyo propio cierre no llegó (p. ej. un lock_timeout) se concilia por el cierre común, como S4, en vez de soltar primero y que
    // el barrido de las soltadas lo reabra después con la alarma de doble cobro. En los DOS disparos: en el watchdog no se puede
    // dar por hecho que S4 ya pasó por la fila en la misma pasada (una fila que truena le corta el bucle; los cursores son
    // distintos con más de 200 UNKNOWN). Nunca escribe un negativo; sólo cambia el ORDEN cuando el dinero ya existe.
    const pago = await this.findReconcilablePayment(row)
    if (pago && (await this.conciliarUnknownConSuPago(row, pago.id))) {
      await this.resolverEsperaDelPos(requestId, venueId).catch(err =>
        logger.warn('⚠️ [TerminalPayment] Could not answer the POS after reconciling before the slot release', {
          requestId,
          venueId,
          error: err instanceof Error ? err.message : String(err),
        }),
      )
      return 'RECONCILED'
    }

    let soltada: boolean
    try {
      soltada = await prisma.$transaction(async tx => {
        await candadoDeSolicitud(tx, requestId)
        const n = await tx.$executeRaw`
          UPDATE "TerminalPaymentRequest"
          SET "status" = 'TIMED_OUT', "failureCode" = 'AUTO_RELEASED', "updatedAt" = (NOW() AT TIME ZONE 'UTC')
          WHERE "id" = ${row.id} AND "status" = 'UNKNOWN'
            AND "executionClosedAt" IS NOT NULL AND "executionClosedAt" <= ${utcTs(corte)}
            AND "probeActiveAt" IS NOT DISTINCT FROM ${utcTsOrNull(row.probeActiveAt)}`
        if (n === 0) return false // un resultado tardío, la declaración o el otro disparo llegaron antes: su escritura gana
        await tx.activityLog.create({
          data: {
            action: 'TERMINAL_PAYMENT_SLOT_RELEASED_EXECUTION_CLOSED',
            entity: 'TerminalPaymentRequest',
            entityId: row.id,
            venueId,
            data: {
              requestId,
              terminalId: row.terminalId,
              orderId: row.orderId,
              amountCents: row.amountCents,
              tipCents: row.tipCents,
              priorStatus: row.status,
              priorFailureCode: row.failureCode,
              executionClosedAt: cerradaEn.toISOString(),
              origen,
              reason: 'La terminal certificó que ya no estaba cobrando: se soltó la terminal. Esa venta sigue pendiente de confirmar.',
            },
          },
        })
        return true
      }, OPCIONES_DE_TRANSACCION_DEL_INTENTO)
    } catch (err) {
      // 55P03 (el candado de la solicitud ocupado) o base caída: esta pasada no decide; la siguiente sí.
      logger.warn('⏱️ [TerminalPayment] slot release after the execution closed deferred — lock busy or db error', {
        requestId,
        venueId,
        origen,
        error: err instanceof Error ? err.message : String(err),
      })
      return 'NOT_ELIGIBLE'
    }
    if (!soltada) return 'NOT_ELIGIBLE'

    this.contestarRanuraLibreAlPos(requestId, venueId)
    logger.warn(
      '🔓 [TerminalPayment] Terminal slot released: the terminal certified it stopped executing — the sale still needs confirmation',
      {
        requestId,
        venueId,
        terminalId: row.terminalId,
        orderId: row.orderId,
        amountCents: row.amountCents,
        priorFailureCode: row.failureCode,
        origen,
      },
    )
    return 'RELEASED'
  }

  /**
   * S2: la red durable del temporizador de 10 s (reinicio, otra instancia, o el gancho que nunca se llamó). Cada pasada del
   * watchdog, acotada y con cursor propio (el patrón de `unknownCursor`); entra por `(status, createdAt, id)`. Las retenidas por
   * dinero (S2-bis) no son de aquí. La decisión fila por fila es de `soltarRanuraTrasCierre`, cada una en su propio try/catch.
   */
  async liberarTrasCierreDeEjecucion(now: Date = new Date()): Promise<{ released: number; reconciled: number; scanned: number }> {
    const cursor = this.cierreCursor
    const filas = await retry(
      () =>
        prisma.terminalPaymentRequest.findMany({
          take: TOPE_DEL_BARRIDO_TRAS_CIERRE,
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          select: { id: true, requestId: true, venueId: true, createdAt: true },
          where: {
            status: TerminalPaymentRequestStatus.UNKNOWN,
            executionClosedAt: { not: null, lte: new Date(now.getTime() - SOLTAR_RANURA_TRAS_CIERRE_MS) },
            ...(cursor ? { OR: [{ createdAt: { gt: cursor.createdAt } }, { createdAt: cursor.createdAt, id: { gt: cursor.id } }] } : {}),
          },
        }),
      { retries: 3, shouldRetry: shouldRetryDbConnectionError, context: 'terminal-payment-watchdog:findExecutionClosed' },
    )
    const last = filas[filas.length - 1]
    this.cierreCursor = filas.length === TOPE_DEL_BARRIDO_TRAS_CIERRE && last ? { createdAt: last.createdAt, id: last.id } : null
    let released = 0
    /** Filas que NO se soltaron porque ya tenían su Payment registrado y se cerraron con él (Codex servidor r4). */
    let reconciled = 0
    for (const f of filas) {
      // Re-revisión A4 (fix round 3, regla del founder «nada congela»): una fila que truena no corta el barrido de las demás.
      try {
        const r = await this.soltarRanuraTrasCierre(f, now, 'WATCHDOG')
        if (r === 'RELEASED') released += 1
        if (r === 'RECONCILED') reconciled += 1
      } catch (err) {
        logger.error('❌ [Terminal-payment watchdog] execution-closed slot release failed for one request — the sweep goes on', {
          requestId: f.requestId,
          venueId: f.venueId,
          error: err instanceof Error ? err.message : String(err),
        })
      }
    }
    if (released > 0 || reconciled > 0)
      logger.info('⏱️ [Terminal-payment watchdog] execution-closed slot release sweep', { released, reconciled, scanned: filas.length })
    return { released, reconciled, scanned: filas.length }
  }

  /**
   * S1 · Evidencia válida de cese: ACTIVE (lo que entiende un servidor viejo) + `executionAlive=false` +
   * `closedForExecution=true`, de una terminal que anunció `terminalPaymentExecutionVersion >= 1` en un socket firmado.
   * Sin la capacidad o sin los DOS campos no es evidencia: un APK viejo o un cliente falso se tratan exactamente como hoy.
   */
  private ejecucionCerradaAcreditada(
    event: { disposition?: string; executionAlive?: boolean; closedForExecution?: boolean },
    terminal: { terminalPaymentExecutionVersion?: number },
  ): boolean {
    return (
      event.disposition === 'ACTIVE' &&
      event.executionAlive === false &&
      event.closedForExecution === true &&
      (terminal.terminalPaymentExecutionVersion ?? 0) >= 1
    )
  }

  /**
   * S1 · «La terminal cerró esa solicitud y no tiene ejecución viva». Contabilidad, no desenlace: nunca dice «no se cobró».
   *  - `executionClosedAt` se sella UNA vez: la TPV repite la respuesta en cada sonda y eso no mueve el reloj de S2.
   *  - Desmiente el ACTIVE previo con el MISMO CAS que la rama RESOLVED: `probeResolvedAt` sólo si `probeActiveAt` sigue
   *    siendo el leído (un ACTIVE nuevo entre medias conserva el veto). `probeActiveAt` NO se sella: ya no está activa.
   *  - Una fila en vuelo (SENT, E9; CANCEL_REQUESTED, E4) pasa a UNKNOWN/EXECUTION_CLOSED: ya no hay ejecución que
   *    esperar, pero el desenlace sigue sin acreditar, así que la ranura y la venta se conservan.
   *  - La PRIMERA vez deja `ActivityLog` `TERMINAL_PAYMENT_EXECUTION_CLOSED` en la MISMA transacción que el sello: si algo
   *    truena, no queda ni sello ni asiento, y la siguiente respuesta vuelve a ser «la primera».
   * @returns true si esta llamada selló `executionClosedAt` por primera vez.
   */
  private async marcarEjecucionCerrada(
    row: {
      id: string
      requestId: string
      status: TerminalPaymentRequestStatus
      probeActiveAt: Date | null
      probeResolvedAt: Date | null
      executionClosedAt: Date | null
    },
    terminal: { socketId: string | null; terminalId: string; venueId: string; terminalPaymentExecutionVersion?: number },
    origen: 'PROBE' | 'CANCEL_DISPOSITION',
  ): Promise<boolean> {
    const enVuelo: TerminalPaymentRequestStatus[] = [TerminalPaymentRequestStatus.SENT, TerminalPaymentRequestStatus.CANCEL_REQUESTED]
    // La ranura se sondea en cada pasada (~30 s) y la TPV repite la misma respuesta: si ya está sellada, no queda estado en
    // vuelo y el ACTIVE ya está desmentido, no hay nada que escribir (ni fila, ni `updatedAt`, ni aviso).
    const desmentida = !row.probeActiveAt || (!!row.probeResolvedAt && row.probeResolvedAt > row.probeActiveAt)
    if (row.executionClosedAt && !enVuelo.includes(row.status) && desmentida) return false

    const { primera, antes, despues } = await prisma.$transaction(async tx => {
      // RETURNING: el estado con la fila ya bloqueada por esta transacción, no el de la lectura previa.
      const sellada = await tx.$queryRaw<{ status: TerminalPaymentRequestStatus }[]>`
        UPDATE "TerminalPaymentRequest" SET "executionClosedAt" = (NOW() AT TIME ZONE 'UTC')
        WHERE "id" = ${row.id} AND "executionClosedAt" IS NULL
        RETURNING "status"`
      await tx.$executeRaw`
        UPDATE "TerminalPaymentRequest" SET "probeResolvedAt" = (NOW() AT TIME ZONE 'UTC')
        WHERE "id" = ${row.id} AND "probeActiveAt" IS NOT DISTINCT FROM ${utcTsOrNull(row.probeActiveAt)}`
      const antes = sellada[0]?.status ?? row.status
      // 🔴 Cobro simple · S1: la terminal certificó que nada ejecuta esa solicitud ⇒ «sin respuesta» (10 s y «no cobrado» si el
      // banco no avisa). Antes quedaba UNKNOWN y sólo se soltaba la RANURA (S2); la venta esperaba a una persona.
      const aUnknown = await entrarSinRespuesta(tx, {
        requestId: row.requestId,
        venueId: terminal.venueId,
        causa: 'NO_RESPONSE',
        failureCode: 'EXECUTION_CLOSED',
      })
      const despues = aUnknown ? TerminalPaymentRequestStatus.UNKNOWN : antes
      if (sellada.length > 0) {
        // `tx.activityLog.create` directo: `logAction` abre su propia conexión y se tragaría el fallo.
        await tx.activityLog.create({
          data: {
            venueId: terminal.venueId,
            action: 'TERMINAL_PAYMENT_EXECUTION_CLOSED',
            entity: 'TerminalPaymentRequest',
            entityId: row.id,
            data: {
              requestId: row.requestId,
              terminalId: normalizeTerminalId(terminal.terminalId),
              origen,
              socketId: terminal.socketId,
              executionVersion: terminal.terminalPaymentExecutionVersion ?? null,
              priorStatus: antes,
              status: despues,
            },
          },
        })
      }
      return { primera: sellada.length > 0, antes, despues }
    })
    logger.info('🔎 [TerminalPayment] La terminal cerró la solicitud y no tiene ejecución viva', {
      requestId: row.requestId,
      origen,
      priorStatus: antes,
      status: despues,
      primera,
    })
    if (despues === TerminalPaymentRequestStatus.UNKNOWN) this.programarCierreSinRespuesta(row.requestId, terminal.venueId)
    return primera
  }

  /** Authenticated cancellation admission; this is distinct from a payment result. */
  async handleCancelDispositionFromSocket(
    event: { requestId: string; disposition: string; executionAlive?: boolean; closedForExecution?: boolean },
    terminal: { socketId: string | null; terminalId: string; venueId: string; terminalPaymentExecutionVersion?: number },
  ): Promise<boolean> {
    if (!event.requestId || !['ACTIVE', 'ACCEPTED', 'ALREADY_RESOLVED'].includes(event.disposition)) return false
    const where = { requestId: event.requestId, venueId: terminal.venueId, terminalId: normalizeTerminalId(terminal.terminalId) }
    const row = await prisma.terminalPaymentRequest.findFirst({
      where,
      select: { id: true, status: true, probeActiveAt: true, probeResolvedAt: true, executionClosedAt: true },
    })
    if (!row) return false

    // A late/repeated cancellation cannot overwrite a financial result. The
    // terminal replays its actual result separately for ALREADY_RESOLVED.
    // Cobro simple · S1: también sobre una fila en sus 10 s de «sin respuesta»: un ACCEPTED de la terminal es su respuesta.
    if (event.disposition === 'ALREADY_RESOLVED' || !ESTADOS_SIN_DESENLACE.includes(row.status)) return true
    if (event.disposition === 'ACCEPTED') {
      // Codex S1 r3 (R3-2): el ACCEPTED es un negativo acreditado y pasa por el MISMO escritor que el negativo de la terminal (sus
      // candados, sus vetos de dinero y la afirmación de cobro, sin borrarla). Si lo vetan, la fila entra a «sin respuesta» y decide
      // el cierre: el POS no recibe `cancelled`.
      await this.cerrarConNegativo(
        event.requestId,
        terminal.venueId,
        { requestId: event.requestId, status: 'cancelled', errorMessage: 'Cancelado antes de iniciar el cobro' },
        { acreditado: true },
      )
      // R4-A: lo que recibe el POS lo decide la lectura única de su fila (CANCELLED/ACCEPTED es final; vetada, sigue esperando).
      await this.resolverEsperaDelPos(event.requestId, terminal.venueId)
    } else {
      await prisma.terminalPaymentRequest.updateMany({
        where: { ...where, status: { in: ESTADOS_SIN_DESENLACE } },
        data: { cancelDisposition: event.disposition },
      })
    }
    if (this.ejecucionCerradaAcreditada(event, terminal)) {
      await this.marcarEjecucionCerrada({ ...row, requestId: event.requestId }, terminal, 'CANCEL_DISPOSITION')
    }
    return true
  }

  /**
   * SONDA DE CONCILIACIÓN. Le pregunta a la terminal —sólo si está identificada y anunció la
   * capacidad— por sus filas sin desenlace acreditado. No cambia ningún estado al emitir: la
   * evidencia llega en `terminal:payment_probe_result` y se aplica en `handleProbeResultFromSocket`.
   * Un APK viejo no anuncia la capacidad ⇒ no se le pregunta ⇒ ninguna liberación falsa.
   */
  async probeUnresolvedForTerminal(terminalId: string, venueId: string | undefined, socketId: string, requestId?: string): Promise<number> {
    if (!venueId) return 0
    const entry = terminalRegistry.getTerminal(terminalId)
    if (
      !entry ||
      entry.socketId !== socketId ||
      entry.venueId !== venueId ||
      !entry.identityVerified ||
      (entry.terminalPaymentProbeVersion ?? 0) < 1
    )
      return 0
    const io = socketManager.getServer()
    const directSocket = io?.sockets.sockets.get(socketId)
    if (!directSocket) return 0

    const key = normalizeTerminalId(terminalId)
    const select = { id: true, requestId: true, amountCents: true, tipCents: true, status: true, createdAt: true } as const

    // B0-2 · 1. La fila que ocupa la ranura —la MISMA que la admisión reporta en el 409— va primero: es la que el cajero
    // tiene delante. Si está en vuelo sólo se pregunta (E9) cuando su ÚLTIMA entrega fue a OTRO socket: la app murió
    // con ella SENT y la terminal volvió con este; en vuelo en ESTE socket la gobiernan el replay y el vigía.
    const ranura = await prisma.terminalPaymentRequest.findFirst({
      where: { terminalId: key, ...predicadoDeBloqueo(getVenuesEstrictos()) },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: { ...select, venueId: true, deliveryProvenance: true },
    })
    let deLaRanura: typeof ranura = null
    // La sonda de UNA solicitud (cancelación, develop 23-oct) sólo pregunta por ésa: no suma la ranura ni mueve el cursor.
    if (!requestId && ranura?.venueId === venueId) {
      if (ranura.status === TerminalPaymentRequestStatus.SENT) {
        if (leerProcedencia(ranura.deliveryProvenance)?.at(-1)?.socketId !== socketId) deLaRanura = ranura
      } else if (
        await prisma.terminalPaymentRequest.findFirst({ where: { id: ranura.id, ...SIN_DESENLACE_ACREDITADO }, select: { id: true } })
      ) {
        deLaRanura = ranura
      }
    }

    // B0-2 · 2. El resto, por lotes con cursor: cada pasada sigue donde se quedó la anterior y al agotarse vuelve a empezar.
    const cursor = requestId ? undefined : this.probeCursors.get(key)
    // La ranura cuenta dentro del lote: una pasada nunca pregunta por más de PROBE_BATCH filas.
    const tope = requestId ? 1 : PROBE_BATCH - (deLaRanura ? 1 : 0)
    const rows = await prisma.terminalPaymentRequest.findMany({
      where: {
        terminalId: key,
        venueId,
        // A cancellation must not queue behind 25 historical obligations; never probe a new SENT/PENDING charge.
        ...(requestId
          ? { requestId, OR: [{ status: TerminalPaymentRequestStatus.CANCEL_REQUESTED }, SIN_DESENLACE_ACREDITADO] }
          : {
              AND: [
                SIN_DESENLACE_ACREDITADO,
                ...(cursor
                  ? [{ OR: [{ createdAt: { gt: cursor.createdAt } }, { createdAt: cursor.createdAt, id: { gt: cursor.id } }] }]
                  : []),
              ],
            }),
      },
      select,
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: tope,
    })
    if (!requestId) {
      const last = rows[rows.length - 1]
      if (rows.length === tope && last) this.probeCursors.set(key, { createdAt: last.createdAt, id: last.id })
      else this.probeCursors.delete(key)
    }

    const ahora = Date.now()
    const lote = [...(deLaRanura ? [deLaRanura] : []), ...rows.filter(row => row.id !== deLaRanura?.id)]
    // 🔴 Ruling del controlador (20-oct, B0-2): la fila de la RANURA no espera los 15 min (cambia P2-2 del 11-sep SÓLO para
    // ella): es la que el cajero tiene delante y la evidencia nueva (E9, A3) tiene que poder llegar en la pasada siguiente.
    // El ruido que P2-2 frenaba lo frenan ahora el asiento único y el 🚨 sólo en la primera contradicción de cada fila.
    // Ronda 2: una ranura TIMED_OUT NO se exime — la gobierna la VENTANA, y re-sondearla haría que el negativo repetido
    // moviera `updatedAt` (`cerrarConNegativo`) y aplazara la liberación de los 30 s. UNKNOWN y SENT (E9) sí se eximen.
    const candidatas = lote.filter(row => {
      if (row.id === deLaRanura?.id && row.status !== TerminalPaymentRequestStatus.TIMED_OUT) return true
      const contestadaSinEvidencia = this.unaccreditedProbeAnswers.get(row.requestId)
      return !(contestadaSinEvidencia && ahora - contestadaSinEvidencia < PROBE_UNACCREDITED_BACKOFF_MS)
    })
    for (const row of candidatas) {
      directSocket.timeout(PAYMENT_DELIVERY_ACK_TIMEOUT_MS).emit(
        'terminal:payment_probe',
        {
          requestId: row.requestId,
          terminalId,
          venueId,
          amountCents: row.amountCents,
          tipCents: row.tipCents,
          timestamp: new Date().toISOString(),
        },
        () => undefined, // la respuesta viaja por su propio evento; el ack sólo evita colgar el emit
      )
    }
    if (candidatas.length > 0) {
      logger.info('🔎 [TerminalPayment] Probe sent for unresolved rows', {
        terminalId,
        venueId,
        count: candidatas.length,
        enEspera: lote.length - candidatas.length,
      })
    }
    return candidatas.length
  }

  /**
   * Respuesta de la terminal a la sonda, desde su bandeja DURABLE (nunca desde la UI):
   *   RESOLVED / RECEIVED_CANCELLED ⇒ trae el resultado final; se aplica por `closeRow`, que exige
   *     `outcomeEvidence` para dar por no cobrado (sin ella se degrada a timeout y NO libera).
   *   ACTIVE    ⇒ la terminal sigue con ese intento: se conserva la reserva.
   *   NOT_FOUND ⇒ libera SÓLO una fila que NUNCA se entregó a ningún socket (procedencia exactamente `[]`,
   *     comprobado dentro del propio UPDATE). Una fila entregada —legacy, o durable con el ACK perdido— o de
   *     procedencia desconocida (`null`) se conserva y se audita UNA vez (`TERMINAL_PAYMENT_PROBE_UNACCREDITED`):
   *     la bandeja pudo haberse vaciado después de ejecutarla (downgrade, borrado de datos, reinstalación).
   *     Con ACK registrado, o sobre una fila todavía EN VUELO, NOT_FOUND es una contradicción —la terminal perdió
   *     una solicitud que sí persistió, o contesta por una que el servidor aún considera entregándose— y se conserva
   *     con 🚨, auditada UNA vez y sin re-sondear durante la ventana de espera.
   */
  async handleProbeResultFromSocket(
    event: {
      requestId?: string
      disposition?: string
      finalResult?: Partial<TerminalPaymentResult> | null
      executionAlive?: boolean
      closedForExecution?: boolean
    },
    terminal: { socketId: string | null; terminalId: string; venueId: string; terminalPaymentExecutionVersion?: number },
  ): Promise<boolean> {
    const { requestId, disposition } = event
    if (!requestId || !disposition || !['RESOLVED', 'RECEIVED_CANCELLED', 'ACTIVE', 'NOT_FOUND'].includes(disposition)) return false
    const where = { requestId, venueId: terminal.venueId, terminalId: normalizeTerminalId(terminal.terminalId) }
    const row = await prisma.terminalPaymentRequest.findFirst({
      where,
      select: {
        id: true,
        status: true,
        acknowledgedAt: true,
        lastDeliveredAt: true,
        deliveryProvenance: true,
        expiresAt: true,
        terminalId: true,
        // 🔴 La observación que se está resolviendo. Sin ella en el `select`, el CAS del sello comparaba SIEMPRE
        // contra `null` y una fila con `ACTIVE` observado no se sellaba NUNCA: el veto quedaba puesto para siempre
        // y el cajero volvía al callejón sin salida que esta función existe para quitar.
        probeActiveAt: true,
        // S1: para no reescribir la fila cuando la TPV repite la evidencia del cese.
        probeResolvedAt: true,
        executionClosedAt: true,
      },
    })
    if (!row) {
      logger.warn('🛑 [TerminalPayment] Probe answer rejected: request is not owned by the authenticated terminal', {
        requestId,
        terminalId: terminal.terminalId,
        venueId: terminal.venueId,
      })
      return false
    }
    if (row.status === TerminalPaymentRequestStatus.COMPLETED) return true

    if (disposition === 'ACTIVE') {
      // S1: el ACTIVE de una TPV nueva puede venir con la barrera ya puesta («cerré la solicitud, nada la ejecuta»).
      // Entonces DESMIENTE el ACTIVE previo en vez de sellar uno nuevo.
      if (this.ejecucionCerradaAcreditada(event, terminal)) {
        await this.marcarEjecucionCerrada({ ...row, requestId }, terminal, 'PROBE')
        return true
      }
      logger.info('🔎 [TerminalPayment] Probe: terminal still executing the attempt — reservation kept', { requestId })
      // 18-sep: la respuesta ACTIVE deja CONSTANCIA DURABLE. Es lo que consulta la declaración del cajero
      // («revisé la terminal y no se cobró») para no escribir encima de un cobro que sigue corriendo: antes
      // esto sólo iba al log y el veto del diseño no tenía dato que mirar. Contabilidad, no desenlace — por
      // eso NO toca `status`, `failureCode` ni `updatedAt`, y un fallo aquí no cambia la respuesta a la sonda.
      //
      // 🔴 Ronda 2 de Codex (19-sep): en COLUMNA PROPIA, no en `resultJson`. Ese sobre lo reemplaza entero
      // cualquier resultado posterior, y con él se borraba la evidencia de que el cobro seguía vivo.
      try {
        await prisma.$executeRaw`
          UPDATE "TerminalPaymentRequest" SET "probeActiveAt" = (NOW() AT TIME ZONE 'UTC') WHERE "id" = ${row.id}`
      } catch (err) {
        logger.warn('⚠️ [TerminalPayment] no se pudo sellar probeActiveAt — la reserva se conserva igual', {
          requestId,
          error: err instanceof Error ? err.message : String(err),
        })
      }
      return true
    }

    if (disposition === 'RESOLVED' || disposition === 'RECEIVED_CANCELLED') {
      const fr = event.finalResult
      if (!fr || fr.requestId !== requestId || !fr.status || !['success', 'failed', 'cancelled', 'timeout'].includes(fr.status))
        return false
      // Codex r2 (P1-D): TODAS las señales positivas del sobre de la bandeja viajan a `closeRow` (no sólo `paymentId`): un
      // `success` repetido por la sonda conserva así su `transactionId`/`authorizationCode`/… y la degradación las FUSIONA
      // con las ya guardadas. Sólo cadenas no vacías y `approved: true`; nada se inventa.
      const crudo = fr as Record<string, unknown>
      const senales: Record<string, unknown> = {}
      for (const llave of ['paymentId', 'transactionId', 'authorizationCode', 'reference', 'readMode'] as const)
        if (typeof crudo[llave] === 'string' && crudo[llave] !== '') senales[llave] = crudo[llave]
      if (crudo.approved === true) senales.approved = true
      const result: TerminalPaymentResult = {
        requestId,
        status: fr.status,
        ...(fr.outcomeEvidence === 'PRE_AUTHORIZATION' || fr.outcomeEvidence === 'PROCESSOR_DECLINED'
          ? { outcomeEvidence: fr.outcomeEvidence }
          : {}),
        ...senales,
        ...(typeof fr.errorMessage === 'string' ? { errorMessage: fr.errorMessage } : {}),
      }
      // Un `cancelled`/`failed` pelón (lo que guardó un APK anterior a `outcomeEvidence`) o un `timeout` no dicen si la
      // tarjeta se cobró: se audita UNA vez lo que la terminal guardó (evidencia «clase B») y no se vuelve a preguntar en la
      // ventana de espera — PERO el resultado sigue a `closeRow` (Codex r1, P2): un negativo DURABLE sin evidencia se degrada
      // a `timeout` + sobre ⇒ TIMED_OUT ⇒ la VENTANA DE CONFIRMACIÓN decide (webhook, Payment, cajero, o liberar a los 30 s).
      // Antes se retornaba aquí y una fila UNKNOWN cuyo resultado original se perdió nunca entraba a la ventana. La razón
      // histórica («closeRow re-marcaba UNKNOWN en cada barrido», medido en la PAX 2841548417 el 10-sep) ya no aplica:
      // `closeRow` escribe una vez (CAS en vuelo / tardío) y el backoff evita la segunda sonda. Un `success` entra igual:
      // `closeRow` va a buscar el Payment, que es la evidencia de verdad.
      const acreditado = result.status === 'success' || result.outcomeEvidence !== undefined
      if (!acreditado) {
        // Una vez por proceso y una vez por fila entre reinicios (bitácora): sin las dos, o se audita en cada
        // barrido o se pierde la única entrada al reiniciar. Y no se vuelve a preguntar en la ventana de espera.
        this.marcarEsperaDeSonda(requestId)
        const yaAuditada = !(await this.debeAuditar('TERMINAL_PAYMENT_PROBE_UNACCREDITED', row.id))
        logger.warn('🔎 [TerminalPayment] Probe answer carries no accredited evidence: handed to the confirmation window', {
          requestId,
          terminalId: row.terminalId,
          status: row.status,
          terminalStatus: fr.status,
          audited: !yaAuditada,
        })
        if (!yaAuditada) {
          const completedAt = (fr as { completedAt?: unknown }).completedAt
          await logAction({
            venueId: terminal.venueId,
            action: 'TERMINAL_PAYMENT_PROBE_UNACCREDITED',
            entity: 'TerminalPaymentRequest',
            entityId: row.id,
            data: {
              requestId,
              terminalId: row.terminalId,
              status: row.status,
              disposition,
              terminalOutcome: {
                status: fr.status,
                errorMessage: fr.errorMessage ?? null,
                completedAt: typeof completedAt === 'string' ? completedAt : null,
              },
            },
          })
        }
      } else {
        this.unaccreditedProbeAnswers.delete(requestId)
      }
      const outcome = await this.closeRow(requestId, terminal.venueId, result)

      // 🔴 Ronda 3 de Codex (P1-1): el sello va AQUÍ, DESPUÉS de que `closeRow` haya persistido el resultado
      // y sus señales positivas — no antes. Sellado arriba, retiraba la protección de `probeActiveAt` en la
      // ventana que va del sello a la escritura: otra instancia podía aceptar la declaración justo ahí, sobre
      // un cobro que la terminal acababa de confirmar. Y `NOT_FOUND` ya NO sella: que la bandeja no tenga la
      // solicitud no acredita que el intento terminara (esa respuesta tiene su propio tratamiento).
      // Su fallo no cambia el desenlace: sin sello, el veto SIGUE puesto, que es el lado seguro.
      // 🔴 Ronda 4 de Codex: el sello va con CAS sobre la observación que se está resolviendo. Sin él, un
      // `ACTIVE` que llegara MIENTRAS corría `closeRow` quedaba desmentido por una hora posterior que no
      // resolvió nada de ese ACTIVE nuevo. Si la observación cambió, no se sella: el veto se conserva.
      // 🔴 Ronda 4 de Codex (P1-1 residual): que `closeRow` RETORNE no significa que haya PERSISTIDO. El candado está
      // en el origen — la escritura de la afirmación ya no se traga su excepción (`escribirSuccessDegradado`, paso 1),
      // así que un fallo de persistencia PROPAGA y esta línea no se alcanza. Comprobarlo aquí, en cambio, sería inerte:
      // el `result` que arma la sonda nunca trae `claimedSuccess` — lo construye `closeRow` por dentro.
      const observacionAlEmpezar = row.probeActiveAt ?? null
      try {
        await prisma.$executeRaw`
          UPDATE "TerminalPaymentRequest" SET "probeResolvedAt" = (NOW() AT TIME ZONE 'UTC')
          WHERE "id" = ${row.id} AND "probeActiveAt" IS NOT DISTINCT FROM ${utcTsOrNull(observacionAlEmpezar)}`
      } catch (err) {
        logger.warn('⚠️ [TerminalPayment] no se pudo sellar probeResolvedAt — el veto se conserva', {
          requestId,
          error: err instanceof Error ? err.message : String(err),
        })
      }
      const after = await prisma.terminalPaymentRequest.findFirst({
        where,
        select: { status: true, failureCode: true, cancelDisposition: true },
      })
      const resuelta =
        !!after &&
        (after.status === TerminalPaymentRequestStatus.COMPLETED ||
          (after.status === TerminalPaymentRequestStatus.FAILED && after.failureCode === 'TPV_CONFIRMED_NO_CHARGE') ||
          (after.status === TerminalPaymentRequestStatus.CANCELLED && after.cancelDisposition === 'ACCEPTED'))
      if (resuelta && row.status !== after?.status) {
        void logAction({
          venueId: terminal.venueId,
          action: 'TERMINAL_PAYMENT_PROBE_RESOLVED',
          entity: 'TerminalPaymentRequest',
          entityId: row.id,
          data: {
            requestId,
            terminalId: row.terminalId,
            priorStatus: row.status,
            status: after?.status,
            outcome: outcome.status,
            evidence: result.outcomeEvidence ?? null,
          },
        })
      }
      // Un `success` que no logró ligar su Payment tampoco produce evidencia nueva en el siguiente
      // barrido: entra al mismo backoff (el barrido de UNKNOWN por Payment sigue vivo aparte).
      if (!resuelta) this.marcarEsperaDeSonda(requestId)
      // R4-A: el POS recibe el desenlace por la lectura única de su fila.
      if (resuelta) await this.resolverEsperaDelPos(requestId, terminal.venueId)
      return true
    }

    // NOT_FOUND
    const fueraDeVuelo = !IN_FLIGHT.includes(row.status)
    // 🔴 Cobro simple · S1 (Codex plan r1 #6): la terminal dice que no tiene esa solicitud que sí recibió (o que el servidor todavía
    // entrega) ⇒ nada la está cobrando ⇒ «sin respuesta» (10 s y «no cobrado» si el banco no avisa). Antes se conservaba la reserva
    // para una persona. Una UNKNOWN que ya corre su reloj no lo reinicia.
    if (
      (row.acknowledgedAt || !fueraDeVuelo) &&
      (await this.entrarSinRespuestaYProgramar(requestId, terminal.venueId, 'NO_RESPONSE', { failureCode: 'PROBE_NOT_FOUND' }))
    ) {
      this.preguntasSinFinal.delete(requestId)
      return true
    }
    if (row.acknowledgedAt || !fueraDeVuelo) {
      // Re-auditoría 11-sep (P2-2): la evidencia no cambia entre barridos. Sin la espera, cada barrido de 30 s volvía a
      // preguntar y escribía otro 🚨 y otro asiento (≈2 880 al día por fila).
      this.marcarEsperaDeSonda(requestId)
      const auditar = await this.debeAuditar('TERMINAL_PAYMENT_PROBE_CONTRADICTION', row.id)
      const aviso = {
        requestId,
        terminalId: row.terminalId,
        venueId: terminal.venueId,
        status: row.status,
        acknowledgedAt: row.acknowledgedAt,
        audited: auditar,
      }
      // La espera de arriba vive en memoria: cada reconexión de la terminal o reinicio del servidor vuelve a preguntar por
      // la MISMA fila (24-oct-2026: 9 filas de Testarudo del 9 y 10-sep ⇒ el correo «🚨 Terminal-payment crítico» varias
      // veces al día). El 🚨 es para la PRIMERA contradicción, que queda en ActivityLog; repetirla no trae evidencia nueva.
      if (auditar) {
        logger.error(
          '🚨 [Terminal-payment] Probe contradiction: the terminal acknowledged this request but no longer has it — reservation kept',
          aviso,
        )
      } else {
        logger.info('🔎 [TerminalPayment] Probe contradiction repeated on a row already kept for an operator (no new evidence)', aviso)
      }
      if (auditar)
        void logAction({
          venueId: terminal.venueId,
          action: 'TERMINAL_PAYMENT_PROBE_CONTRADICTION',
          entity: 'TerminalPaymentRequest',
          entityId: row.id,
          data: { requestId, terminalId: row.terminalId, status: row.status, acknowledgedAt: row.acknowledgedAt },
        })
      return true
    }
    // Codex 11-sep (3, 4): NOT_FOUND sólo acredita «nunca recibida» si la fila NUNCA se entregó a ningún socket
    // (procedencia `[]`). Con entregas (legacy o durable con ACK perdido) o con procedencia desconocida (fila anterior
    // a la columna), es evidencia clase B: se conserva la reserva, se audita UNA vez y no se re-sondea en la ventana.
    const procedencia = leerProcedencia(row.deliveryProvenance)
    const noAcreditable = procedencia === null ? 'NOT_FOUND_UNKNOWN_PROVENANCE' : procedencia.length > 0 ? 'NOT_FOUND_AFTER_DELIVERY' : null
    if (noAcreditable) {
      this.marcarEsperaDeSonda(requestId)
      const yaAuditada = !(await this.debeAuditar('TERMINAL_PAYMENT_PROBE_UNACCREDITED', row.id))
      const aviso = {
        requestId,
        terminalId: row.terminalId,
        status: row.status,
        evidence: noAcreditable,
        deliveries: procedencia?.length ?? null,
        audited: !yaAuditada,
      }
      // La terminal vuelve a sondear la MISMA fila en cada reconexión y la respuesta no cambia (30-sep-2026: 82 filas viejas de
      // Testarudo × ~6 reconexiones = 448 líneas/día, el aviso que más crecía). La primera vez es un aviso para el operador y
      // queda en ActivityLog; las repeticiones no traen evidencia nueva y salen en info. La fila sigue retenida igual.
      if (yaAuditada) {
        logger.info('🔎 [TerminalPayment] Probe NOT_FOUND repeated on a row already kept for an operator (no new evidence)', aviso)
      } else {
        logger.warn('🔎 [TerminalPayment] Probe NOT_FOUND cannot accredit non-receipt: reservation kept for an operator', aviso)
      }
      if (!yaAuditada) {
        void logAction({
          venueId: terminal.venueId,
          action: 'TERMINAL_PAYMENT_PROBE_UNACCREDITED',
          entity: 'TerminalPaymentRequest',
          entityId: row.id,
          data: { requestId, terminalId: row.terminalId, status: row.status, deliveries: procedencia, evidence: noAcreditable },
        })
      }
      return true
    }
    const result: TerminalPaymentResult = {
      requestId,
      status: 'failed',
      errorMessage: 'La terminal nunca recibió esta solicitud (nunca se entregó a ningún socket): no se inició ningún cobro',
    }
    // La condición «nunca entregada» va DENTRO del UPDATE (procedencia exactamente `{deliveries: []}`), no sólo en la
    // lectura de arriba: así la liberación es atómica frente a cualquier entrega que se grabe entre ambas, y una fila
    // con procedencia desconocida (`null`) nunca puede liberarse por esta vía aunque la lectura se equivoque.
    const r = await prisma.terminalPaymentRequest.updateMany({
      where: {
        id: row.id,
        acknowledgedAt: null,
        lastDeliveredAt: null,
        deliveryProvenance: { equals: { deliveries: [] } },
        ...SIN_DESENLACE_ACREDITADO,
      },
      data: {
        status: TerminalPaymentRequestStatus.FAILED,
        failureCode: 'TPV_NEVER_RECEIVED',
        lateResult: true,
        cancelDisposition: null,
        resultJson: result as unknown as Prisma.InputJsonValue,
      },
    })
    if (r.count > 0) {
      logger.warn('🔎 [TerminalPayment] Probe released a never-acknowledged request', {
        requestId,
        terminalId: row.terminalId,
        priorStatus: row.status,
      })
      void logAction({
        venueId: terminal.venueId,
        action: 'TERMINAL_PAYMENT_PROBE_RELEASED',
        entity: 'TerminalPaymentRequest',
        entityId: row.id,
        data: { requestId, terminalId: row.terminalId, priorStatus: row.status, evidence: 'NOT_FOUND_NEVER_DELIVERED' },
      })
      // R4-A: el POS recibe el desenlace por la lectura única de su fila.
      await this.resolverEsperaDelPos(requestId, terminal.venueId)
    }
    return true
  }

  /**
   * Emit the cancel to the terminal. Returns false when it couldn't be delivered.
   *
   * 🔴 P2-14 (2ª mitad) NO se implementa, y se declara por qué: registrar el cancel en `deliveryProvenance` con su
   * propia clase (`kind:'CANCEL'`) ROMPERÍA las dos reglas del plan D que dependen de esa columna, medido el 11-sep:
   *  - la sonda sólo libera con procedencia EXACTAMENTE `{deliveries: []}` (`equals` compara el objeto COMPLETO), así
   *    que cualquier llave hermana o entrada extra deja de coincidir y la fila se vuelve INLIBERABLE en silencio;
   *  - el replay descarta una fila si ALGUNA entrada es `LEGACY`, así que un cancel emitido a un socket viejo
   *    bloquearía para siempre la reentrega del COBRO.
   * Guardarlo aparte exige una columna nueva; es dato forense, no del camino del dinero, y no entra en este trabajo.
   * Mientras tanto el cancel sí deja rastro: la fila queda en CANCEL_REQUESTED y la emisión se registra en el log.
   */
  private async emitCancelToTerminal(
    socketId: string | null | undefined,
    terminalId: string,
    requestId?: string,
    reason?: string,
  ): Promise<boolean> {
    if (!socketId) {
      logger.warn(`⚠️ [TerminalPayment] Cannot notify terminal of cancel - not online (intent remains pending)`, { terminalId })
      return false
    }
    const io = socketManager.getServer()
    if (!io) return false

    logger.info(`🚫 [TerminalPayment] Sending cancel to terminal`, { terminalId, requestId, reason })
    io.to(socketId).emit('terminal:payment_cancel', {
      terminalId,
      requestId, // TPV checks: if currentRequestId !== requestId, ignore cancel
      reason: reason || 'Cancelado por el usuario',
      timestamp: new Date().toISOString(),
    })
    return true
  }

  /* ── D26 (22-nov) · el TECHO a «sigo cobrando» tras el cancel del POS (`./tpv/techoDeEjecucionViva.ts`). ── */

  private techoCursor: { createdAt: Date; id: string } | null = null

  /**
   * El origen del techo: cuándo pidió el POS cancelar por PRIMERA vez. Una sola escritura (los cancels repetidos no lo mueven) y sin
   * tocar `updatedAt`. Codex S1 r3 (R3-11): con el reloj del SERVIDOR, como `noResponseAt`: los cortes de 10 s y 30 s tras el cancel
   * (`reconcileStaleRequests`, `respetarActiveHasta`) se miden con ese mismo reloj. Nunca tumba el cancel: si no se puede sellar, esa fila no tiene techo (le queda el reloj de 20 min).
   * ⚠️ Límite (Codex r1 #6, arreglo revertido por la regla de parada tras la r2 #6): va DESPUÉS de la intención, no en su misma
   * transacción; si el proceso muere entre las dos, esa solicitud se queda sin techo.
   */
  private async sellarPrimerCancel(requestId: string, venueId: string): Promise<void> {
    try {
      await prisma.$executeRaw`
        UPDATE "TerminalPaymentRequest" SET "cancelRequestedAt" = ${utcTs(new Date())}
        WHERE "requestId" = ${requestId} AND "venueId" = ${venueId} AND "cancelRequestedAt" IS NULL`
    } catch (err) {
      logger.warn('⚠️ [TerminalPayment] could not stamp the first cancel — this request keeps the 20-min clock only', {
        requestId,
        venueId,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }

  /**
   * D26 · suelta la RANURA (nunca la venta) de una solicitud que el POS canceló hace ≥ 30 s y cuya terminal sigue contestando «sigo
   * cobrando» sin ningún intento abierto en los últimos 150 s ni señal de dinero: el residuo de la TPV 2.16.0/2.20.0 que trabó
   * Testarudo el 22-nov. La propia terminal es el juez de su lector: con un cobro trabajando en su pantalla rechaza la venta nueva
   * con `failed + PRE_AUTHORIZATION`. Escribe lo MISMO que el reloj de 20 min y S2 (`TIMED_OUT / AUTO_RELEASED`, que las apps
   * publicadas ya leen como «terminal libre, venta en duda»), con su asiento `TERMINAL_PAYMENT_SLOT_RELEASED_CANCEL_CEILING` en la
   * misma transacción. Nunca «no se cobró».
   *  · Un Payment ya registrado se concilia antes de soltar (como S2): nada se suelta encima de dinero.
   *  · Bajo el candado de la solicitud y el de cada intento ligado (el orden de la ventana): un vínculo o un aviso del banco que se
   *    publique mientras se decide espera; uno ya guardado lo ve el CAS (el MISMO predicado del techo y los MISMOS vetos de dinero que
   *    la ventana), y uno firmado que no se pudo guardar lo ve la puerta del dinero (Codex r1 #4).
   * Lo llama el vigía (`liberarPorTechoTrasCancelar`); idempotente por CAS.
   */
  async soltarRanuraPorTechoTrasCancelar(
    fila: Pick<FilaDeCobroRemoto, 'requestId' | 'venueId'>,
    now: Date = new Date(),
  ): Promise<'RELEASED' | 'RECONCILED' | 'NOT_ELIGIBLE'> {
    const { requestId, venueId } = fila
    const techo = techoCumplidoSql(now)
    const [elegible] = await prisma.$queryRaw<{ id: string }[]>`
      SELECT "id" FROM "TerminalPaymentRequest" WHERE "requestId" = ${requestId} AND "venueId" = ${venueId} AND ${techo}`
    if (!elegible) return 'NOT_ELIGIBLE'
    const row = await prisma.terminalPaymentRequest.findFirst({ where: { requestId, venueId } })
    if (!row) return 'NOT_ELIGIBLE'

    const pago = await this.findReconcilablePayment(row)
    if (pago && (await this.conciliarUnknownConSuPago(row, pago.id))) {
      await this.resolverEsperaDelPos(requestId, venueId).catch(err =>
        logger.warn('⚠️ [TerminalPayment] Could not answer the POS after reconciling before the cancel-ceiling release', {
          requestId,
          venueId,
          error: err instanceof Error ? err.message : String(err),
        }),
      )
      return 'RECONCILED'
    }

    let soltada: boolean
    try {
      soltada = await prisma.$transaction(async tx => {
        await candadoDeSolicitud(tx, requestId)
        const attemptIds = (await tx.terminalPaymentAttemptLink.findMany({ where: { requestId, venueId }, select: { attemptId: true } }))
          .map(l => llaveDeIntento(l.attemptId))
          .filter((a): a is string => Boolean(a))
          .sort()
        for (const attemptId of attemptIds) await candadoDeIntento(tx, attemptId)
        // Codex r1 #4: un APROBADO firmado que el receptor todavía no pudo guardar (sólo vive en su memoria) es dinero.
        if (attemptIds.some(puertaDelDinero)) return false
        const n = await tx.$executeRaw`
          UPDATE "TerminalPaymentRequest"
          SET "status" = 'TIMED_OUT', "failureCode" = 'AUTO_RELEASED', "updatedAt" = (NOW() AT TIME ZONE 'UTC')
          WHERE "id" = ${row.id} AND ${techo}
            AND ${SIN_AFIRMACION_DE_LA_TERMINAL_SQL}
            AND ${sinVetoDeDineroSql({ requestId, venueId, attemptIds, terminalId: row.terminalId })}`
        if (n === 0) return false // un resultado, un intento, dinero o el otro disparo llegaron antes: su escritura gana
        await tx.activityLog.create({
          data: {
            action: 'TERMINAL_PAYMENT_SLOT_RELEASED_CANCEL_CEILING',
            entity: 'TerminalPaymentRequest',
            entityId: row.id,
            venueId,
            data: {
              requestId,
              terminalId: row.terminalId,
              orderId: row.orderId,
              amountCents: row.amountCents,
              tipCents: row.tipCents,
              priorStatus: row.status,
              priorFailureCode: row.failureCode,
              cancelRequestedAt: row.cancelRequestedAt?.toISOString() ?? null,
              probeActiveAt: row.probeActiveAt?.toISOString() ?? null,
              techoMs: TECHO_DE_LA_RANURA_MS,
              ventanaDeEjecucionMs: VENTANA_DE_EJECUCION_MS,
              reason:
                'El punto de venta canceló este cobro y la terminal siguió diciendo que cobraba, sin intento reciente ni señal de dinero: ' +
                'se soltó la terminal. Esa venta sigue pendiente de confirmar.',
            },
          },
        })
        return true
      }, OPCIONES_DE_TRANSACCION_DEL_INTENTO)
    } catch (err) {
      // 55P03 (un candado ocupado) o base caída: esta pasada no decide; la siguiente (30 s) sí.
      logger.warn('⏱️ [TerminalPayment] cancel-ceiling slot release deferred — lock busy or db error', {
        requestId,
        venueId,
        error: err instanceof Error ? err.message : String(err),
      })
      return 'NOT_ELIGIBLE'
    }
    if (!soltada) {
      logger.info('🔎 [TerminalPayment] cancel-ceiling slot release not applied — the row changed or money evidence holds it', {
        requestId,
        venueId,
      })
      return 'NOT_ELIGIBLE'
    }

    this.contestarRanuraLibreAlPos(requestId, venueId)
    logger.warn(
      '🔓 [TerminalPayment] Terminal slot released: the POS cancelled and the terminal kept saying it was charging — the sale still needs confirmation',
      {
        requestId,
        venueId,
        terminalId: row.terminalId,
        orderId: row.orderId,
        amountCents: row.amountCents,
        cancelRequestedAt: row.cancelRequestedAt?.toISOString() ?? null,
      },
    )
    return 'RELEASED'
  }

  /** D26: la pasada del vigía, acotada y con cursor propio (el patrón de `liberarTrasCierreDeEjecucion`). */
  async liberarPorTechoTrasCancelar(now: Date = new Date()): Promise<{ released: number; reconciled: number; scanned: number }> {
    const cursor = this.techoCursor
    const keyset = cursor
      ? Prisma.sql`AND ("createdAt" > ${utcTs(cursor.createdAt)} OR ("createdAt" = ${utcTs(cursor.createdAt)} AND "id" > ${cursor.id}))`
      : Prisma.empty
    const techo = techoCumplidoSql(now)
    const filas = await retry(
      () =>
        prisma.$queryRaw<{ id: string; requestId: string; venueId: string; createdAt: Date }[]>`
          SELECT "id", "requestId", "venueId", "createdAt" FROM "TerminalPaymentRequest"
          WHERE ${techo} ${keyset}
          ORDER BY "createdAt" ASC, "id" ASC
          LIMIT ${TOPE_DEL_BARRIDO_DEL_TECHO}`,
      { retries: 3, shouldRetry: shouldRetryDbConnectionError, context: 'terminal-payment-watchdog:findCancelCeiling' },
    )
    const last = filas[filas.length - 1]
    this.techoCursor = filas.length === TOPE_DEL_BARRIDO_DEL_TECHO && last ? { createdAt: last.createdAt, id: last.id } : null
    let released = 0
    let reconciled = 0
    for (const f of filas) {
      // Una fila que truena no corta el barrido de las demás («nada congela»).
      try {
        const r = await this.soltarRanuraPorTechoTrasCancelar(f, now)
        if (r === 'RELEASED') released += 1
        if (r === 'RECONCILED') reconciled += 1
      } catch (err) {
        logger.error('❌ [Terminal-payment watchdog] cancel-ceiling slot release failed for one request — the sweep goes on', {
          requestId: f.requestId,
          venueId: f.venueId,
          error: err instanceof Error ? err.message : String(err),
        })
      }
    }
    if (released > 0 || reconciled > 0)
      logger.info('⏱️ [Terminal-payment watchdog] cancel-ceiling slot release sweep', { released, reconciled, scanned: filas.length })
    return { released, reconciled, scanned: filas.length }
  }

  /* ── Cobro simple · S1 (22-nov): «sin respuesta ⇒ 10 s ⇒ no cobrado» (`./tpv/sinRespuesta.ts`). ── */

  /** requestId → temporizador en proceso del cierre a los 10 s (la RAPIDEZ; el vigía y el GET son la red tras un reinicio). */
  private cierresSinRespuesta = new Map<string, NodeJS.Timeout>()
  /**
   * requestId → cuándo el vigía le preguntó a la terminal por esa solicitud SENT sin final y qué `probeActiveAt` tenía la fila al
   * preguntar. Codex S1 r3 (R3-9): «contestó ACTIVE» = el sello guardado CAMBIÓ desde entonces (base contra base, sin relojes).
   * `socketId`: la conexión por la que salió la pregunta (hz:a001a134:D14).
   */
  private preguntasSinFinal = new Map<string, { at: number; probeActiveAt: number | null; socketId: string }>()
  /**
   * terminal (llave) → la primera pasada del vigía que la vio SIN conexión (tras un reinicio las terminales tardan en volver). Se
   * borra cuando la terminal reconecta a este proceso (`alConectarseLaTerminal`, R3-9): una segunda caída empieza de cero.
   */
  private sinConexionVista = new Map<string, number>()
  /** terminal normalizada → temporizador de «se desconectó con un cobro en vuelo y no volvió en 10 s». */
  private desconexiones = new Map<string, NodeJS.Timeout>()

  /**
   * ENTRA a «sin respuesta» (CAS de `entrarSinRespuesta`) y, si entró: le manda el cancel a la terminal cuando la causa lo pide y
   * programa el cierre de los 10 s. Nunca lanza hacia un camino del socket: un error se registra y el vigía vuelve a mirar.
   */
  async entrarSinRespuestaYProgramar(
    requestId: string,
    venueId: string,
    causa: CausaSinRespuesta,
    opciones: {
      terminalId?: string
      failureCode?: string | null
      sobre?: Record<string, unknown>
      emitirCancel?: boolean
      ahora?: Date
      respetarActiveHasta?: Date
      soloDesde?: 'SENT' | 'PENDING'
      probeActiveAtLeido?: Date | null
      entregasLeidas?: number
      ultimoEnvioPor?: string
    } = {},
  ): Promise<boolean> {
    const entro = await entrarSinRespuesta(prisma, {
      requestId,
      venueId,
      causa,
      failureCode: opciones.failureCode,
      sobre: opciones.sobre,
      ahora: opciones.ahora,
      respetarActiveHasta: opciones.respetarActiveHasta,
      soloDesde: opciones.soloDesde,
      probeActiveAtLeido: opciones.probeActiveAtLeido,
      entregasLeidas: opciones.entregasLeidas,
      ultimoEnvioPor: opciones.ultimoEnvioPor,
    })
    if (!entro) return false
    logger.warn('⏳ [TerminalPayment] Sin respuesta: se espera el aviso del banco a lo más 10 s y luego queda «no cobrado»', {
      requestId,
      venueId,
      causa,
      failureCode: opciones.failureCode ?? null,
    })
    if ((opciones.emitirCancel ?? causa !== 'NO_RESPONSE') && opciones.terminalId) {
      const entry = terminalRegistry.getTerminal(opciones.terminalId)
      // Apps viejas #1 (23-nov): el cancel AUTOMÁTICO sólo va a la TPV que anuncia que lo contesta (2.10.0 en adelante). Una 2.9.x lo
      // obedece sin mirar de qué cobro es y puede sacar al cajero de OTRO cobro; con ella basta el cierre del servidor.
      if ((entry?.terminalPaymentCancelDispositionVersion ?? 0) >= 1)
        await this.emitCancelToTerminal(entry?.socketId, opciones.terminalId, requestId, 'Sin respuesta del cobro').catch(() => false)
    }
    this.programarCierreSinRespuesta(requestId, venueId)
    // R2-6: el rechazo que llegó mientras estaba en vuelo (sólo se guardó) decide ahora. Si falla, el cierre de los 10 s lo repite.
    await this.cerrarPorRechazoGuardado(requestId, venueId).catch(() => false)
    return true
  }

  /**
   * Codex S1 r1 #6: el cancel del POS sin respuesta de la terminal se revisa EN PROCESO a los 10 s (y, si contestó «sigo cobrando», a
   * los 30 s desde el cancel), no sólo en la pasada del vigía (cada 30 s), que alargaba la espera hasta ~49 s. El vigía sigue siendo la
   * red tras un reinicio.
   */
  private programarRevisionDelCancel(requestId: string, venueId: string, terminalId: string): void {
    const revisar = (siguiente: boolean) =>
      setTimeout(
        () => {
          void (async () => {
            const ahora = new Date()
            const entro = await this.entrarSinRespuestaYProgramar(requestId, venueId, 'NO_RESPONSE', {
              terminalId,
              failureCode: 'CANCEL_UNANSWERED',
              emitirCancel: true,
              respetarActiveHasta: new Date(ahora.getTime() - TOPE_SIGO_TRAS_CANCEL_MS),
            })
            if (!entro && siguiente) revisar(false)
          })().catch(err =>
            logger.warn('⚠️ [TerminalPayment] cancel follow-up failed — the watchdog covers it', { requestId, error: String(err) }),
          )
        },
        siguiente ? sinRespuestaMs() + 200 : TOPE_SIGO_TRAS_CANCEL_MS - sinRespuestaMs() + 200,
      ).unref?.()
    revisar(true)
  }

  /** El temporizador en proceso de los 10 s. Idempotente por `requestId`; `unref`: no retiene el proceso. */
  programarCierreSinRespuesta(requestId: string, venueId: string): void {
    if (this.cierresSinRespuesta.has(requestId)) return
    const contexto = getContext()
    // +200 ms: el sello lo escribió una transacción que pudo confirmar un instante después de programar esto.
    const t = setTimeout(() => {
      this.cierresSinRespuesta.delete(requestId)
      const vuelta = () =>
        this.cerrarSinRespuesta(requestId, venueId).catch(err =>
          logger.error('[TerminalPayment] no-response close failed — the watchdog retries', {
            requestId,
            venueId,
            error: err instanceof Error ? err.message : String(err),
          }),
        )
      return contexto ? runWithContext({ ...contexto }, vuelta) : runOutsideContext(vuelta)
    }, sinRespuestaMs() + 200)
    t.unref?.()
    this.cierresSinRespuesta.set(requestId, t)
  }

  /**
   * ¿Ya le tocan los 10 s? UNKNOWN con reloj, desde `noResponseAt`. Las filas de antes de S1 (S1.4), desde su última escritura:
   * UNKNOWN sin reloj y TIMED_OUT sin `Payment` sin código o soltadas por política (`AUTO_RELEASED`/`MANUAL_RELEASE`/`TIMED_OUT`).
   * Las TIMED_OUT retenidas con un aprobado conocido (`BANK_APPROVED_AWAITING_PAYMENT`…) no entran: ahí el banco ya dijo que sí.
   */
  private vencidaSinRespuesta(
    row: {
      status: TerminalPaymentRequestStatus
      noResponseAt: Date | null
      updatedAt: Date
      paymentId: string | null
      failureCode: string | null
    },
    ahora: Date,
  ): boolean {
    if (row.paymentId) return false
    const corte = ahora.getTime() - sinRespuestaMs()
    if (row.status === TerminalPaymentRequestStatus.UNKNOWN) return (row.noResponseAt ?? row.updatedAt).getTime() <= corte
    // Codex S1 r1 #10: TODA fila vieja sin desenlace fuera de vuelo (TIMED_OUT con cualquier código, FAILED sin código acreditado,
    // CANCELLED sin ACCEPTED) converge con la misma regla. Las retenidas con un aprobado conocido no: ahí el banco ya dijo que sí.
    if (IN_FLIGHT.includes(row.status) || row.status === TerminalPaymentRequestStatus.COMPLETED) return false
    if ((MARCADORES_DE_RETENCION_DE_LA_VENTANA as readonly string[]).includes(row.failureCode ?? '')) return false
    return (
      desenlaceCanonico({ ...row, cancelDisposition: (row as { cancelDisposition?: string | null }).cancelDisposition }).outcome ===
        'UNRESOLVED' && row.updatedAt.getTime() <= corte
    )
  }

  /**
   * EL CIERRE de los 10 s, para UNA solicitud. Bajo el candado de la solicitud y de cada intento ligado (el orden de siempre):
   *  1. un `Payment` del cobro ⇒ el cierre común (`COMPLETED`);
   *  2. un rechazo del banco guardado para TODOS sus intentos ⇒ `FAILED/BANK_DECLINED` (por `reconcileBankDeclined`);
   *  3. un aprobado conocido sin `Payment` (aviso guardado, aviso firmado que no se pudo guardar, la terminal afirmó cobro, o
   *     cualquier veto de dinero del CAS) ⇒ NO se cierra: «aprobado, por registrar», la cuenta sigue cercada y 🚨 a los 5 min;
   *  4. si no ⇒ «no cobrado»: `FAILED / NO_EVIDENCE_AFTER_WINDOW`, `noChargeCause`, `cancelDisposition` null, asiento
   *     `TERMINAL_PAYMENT_CLOSED_NO_RESPONSE` en la misma transacción, y despierta al POS que espera (422 `failed`).
   * Un aprobado que llegue DESPUÉS reabre por el cierre común con 🚨 y el aviso al dueño (S1.6). Lo llaman el temporizador, el
   * vigía (`cerrarSinRespuestaVencidas`) y los GET (`cerrarSiVencio`). Idempotente por CAS.
   */
  async cerrarSinRespuesta(
    requestId: string,
    venueId: string,
    ahora: Date = new Date(),
  ): Promise<'COMPLETED' | 'BANK_DECLINED' | 'APROBADO_POR_REGISTRAR' | 'NO_COBRADO' | 'NO_APLICA'> {
    const row = await prisma.terminalPaymentRequest.findFirst({ where: { requestId, venueId } })
    if (!row || !this.vencidaSinRespuesta(row, ahora)) return 'NO_APLICA'
    const historico = row.noResponseAt === null

    const pago = await this.findReconcilablePayment(row)
    if (pago) {
      const cierre = await prisma.$transaction(tx =>
        this.closeRowFromPaymentTx(tx, requestId, pago.id, venueId, undefined, 'REST', undefined, 'terminal', { lateResult: true }),
      )
      if (cierre.bound || cierre.reason === 'ALREADY_BOUND') {
        avisarAprobacionTardiaTrasVentana(cierre, {
          requestId,
          venueId,
          paymentId: pago.id,
          terminalId: row.terminalId,
          orderId: row.orderId,
        })
        await this.resolverEsperaDelPos(requestId, venueId).catch(() => false)
        return 'COMPLETED'
      }
      return this.aprobadoPorRegistrar(row, ahora, `PAYMENT_NOT_BOUND:${cierre.reason}`)
    }

    if (await this.cerrarPorRechazoGuardado(requestId, venueId)) return 'BANK_DECLINED'

    const causa = causaDelSobre(row.resultJson) ?? 'NO_RESPONSE'
    let decision: 'NO_COBRADO' | 'APROBADO_POR_REGISTRAR' | 'NO_APLICA'
    try {
      decision = await prisma.$transaction(async tx => {
        await candadoDeSolicitud(tx, requestId)
        const attemptIds = (
          await tx.terminalPaymentAttemptLink.findMany({
            where: { requestId, venueId },
            select: { attemptId: true },
            orderBy: { attemptId: 'asc' },
            take: TOPE_DE_INTENTOS_POR_SOLICITUD,
          })
        )
          .map(l => llaveDeIntento(l.attemptId))
          .filter((a): a is string => Boolean(a))
          .sort()
        for (const attemptId of attemptIds) await candadoDeIntento(tx, attemptId)
        // 🔴 Codex plan r1 #4: «el aprobado manda». Ningún cierre negativo gana a un aviso aprobado ya guardado de esta solicitud.
        if (afirmacionDeLaTerminal(row.resultJson) || (await this.aprobacionBancariaConocida(tx, venueId, attemptIds)))
          return 'APROBADO_POR_REGISTRAR'
        const sobre = {
          requestId,
          status: 'failed',
          outcomeEvidence: 'NO_EVIDENCE_AFTER_WINDOW',
          noChargeCause: causa,
          errorMessage: causa === 'ACK_TIMEOUT' ? 'El cobro no llegó a la terminal.' : 'El banco no confirmó este cobro.',
          // `releasedAt` lo lee el aviso del aprobado tardío (`closeRowFromPaymentTx`) para contar los cobros posteriores.
          releasedAfterWindow: { windowMs: sinRespuestaMs(), releasedAt: new Date().toISOString(), origen: 'SIN_RESPUESTA' },
        }
        const n = await tx.$executeRaw`
          UPDATE "TerminalPaymentRequest"
          SET "status" = 'FAILED', "failureCode" = 'NO_EVIDENCE_AFTER_WINDOW', "cancelDisposition" = NULL,
              "resultJson" = COALESCE("resultJson", '{}'::jsonb) || ${JSON.stringify(sobre)}::jsonb,
              "updatedAt" = (NOW() AT TIME ZONE 'UTC')
          WHERE "id" = ${row.id} AND "status" = ${row.status}::"TerminalPaymentRequestStatus" AND "paymentId" IS NULL
            AND "failureCode" IS NOT DISTINCT FROM ${row.failureCode}
            AND "noResponseAt" IS NOT DISTINCT FROM ${utcTsOrNull(row.noResponseAt)}
            AND ${SIN_AFIRMACION_DE_LA_TERMINAL_SQL}
            AND ${sinVetoDeDineroSql({ requestId, venueId, attemptIds, terminalId: row.terminalId })}`
        if (n === 0) {
          // O cambió la fila (un resultado tardío, otro cierre), o un veto de dinero la detuvo: si sigue igual, es lo segundo.
          const fresca = await tx.terminalPaymentRequest.findFirst({ where: { id: row.id }, select: { status: true, noResponseAt: true } })
          const igual = fresca?.status === row.status && (fresca.noResponseAt?.getTime() ?? null) === (row.noResponseAt?.getTime() ?? null)
          return igual ? 'APROBADO_POR_REGISTRAR' : 'NO_APLICA'
        }
        await tx.activityLog.create({
          data: {
            action: 'TERMINAL_PAYMENT_CLOSED_NO_RESPONSE',
            entity: 'TerminalPaymentRequest',
            entityId: row.id,
            venueId,
            data: {
              requestId,
              terminalId: row.terminalId,
              orderId: row.orderId,
              amountCents: row.amountCents,
              tipCents: row.tipCents,
              noChargeCause: causa,
              priorStatus: row.status,
              priorFailureCode: row.failureCode,
              noResponseAt: row.noResponseAt?.toISOString() ?? null,
              ...(historico ? { historico: true } : {}),
            },
          },
        })
        return 'NO_COBRADO'
      }, OPCIONES_DE_TRANSACCION_DEL_INTENTO)
    } catch (err) {
      // 55P03 (un candado ocupado: el ingreso de un aviso, por ejemplo) o base caída: esta pasada no decide; la siguiente sí.
      logger.warn('⏱️ [TerminalPayment] no-response close deferred — lock busy or db error', {
        requestId,
        venueId,
        error: err instanceof Error ? err.message : String(err),
      })
      return 'NO_APLICA'
    }
    if (decision === 'APROBADO_POR_REGISTRAR') return this.aprobadoPorRegistrar(row, ahora, 'BANK_APPROVAL_KNOWN')
    if (decision === 'NO_APLICA') return decision
    logger.warn('🔓 [TerminalPayment] Sin respuesta en 10 s: la venta quedó «no cobrada» y se puede volver a cobrar', {
      requestId,
      venueId,
      terminalId: row.terminalId,
      orderId: row.orderId,
      amountCents: row.amountCents,
      noChargeCause: causa,
      historico,
    })
    await this.resolverEsperaDelPos(requestId, venueId).catch(err =>
      logger.warn('⚠️ [TerminalPayment] Could not answer the POS after the no-response close', { requestId, error: String(err) }),
    )
    return 'NO_COBRADO'
  }

  /** «Aprobado, por registrar»: no se cierra. A los 5 min sin `Payment`, 🚨 y asiento, UNA vez por fila. */
  private async aprobadoPorRegistrar(
    row: {
      id: string
      requestId: string
      venueId: string
      terminalId: string
      orderId: string | null
      amountCents: number
      status: TerminalPaymentRequestStatus
      noResponseAt: Date | null
      updatedAt: Date
    },
    ahora: Date,
    motivo: string,
  ): Promise<'APROBADO_POR_REGISTRAR'> {
    // Codex S1 r1 #1: una fila vieja (TIMED_OUT, FAILED o CANCELLED sin desenlace) con un aprobado conocido pasa a UNKNOWN: así su
    // cuenta queda cercada mientras el `Payment` no llega (la cerca no mira esos estados viejos).
    if (row.status !== TerminalPaymentRequestStatus.UNKNOWN) {
      await prisma.$executeRaw`
        UPDATE "TerminalPaymentRequest" SET "status" = 'UNKNOWN', "noResponseAt" = COALESCE("noResponseAt", ${utcTs(new Date())}),
               "updatedAt" = (NOW() AT TIME ZONE 'UTC')
        WHERE "id" = ${row.id} AND "status" = ${row.status}::"TerminalPaymentRequestStatus" AND "paymentId" IS NULL`
    }
    const desde = row.noResponseAt ?? row.updatedAt
    const alarma = desde.getTime() + APROBADO_SIN_REGISTRO_MS <= ahora.getTime()
    // R3-8 + Codex S1 r4 (R4-A): la marca va con la ALARMA de los 5 min, no con la primera decisión: hasta entonces el POS sigue
    // esperando (el GET la proyecta en vuelo y un `timeout` de la terminal no corta el POST), por si el `Payment` llega. Idempotente
    // (no depende de `debeAuditar`, que es una vez por fila para el asiento) y sin mover `updatedAt`. Desde aquí, UNKNOWN como develop.
    if (alarma)
      await prisma.$executeRaw`
        UPDATE "TerminalPaymentRequest"
        SET "resultJson" = COALESCE("resultJson", '{}'::jsonb) || jsonb_build_object(${MARCA_APROBADO_POR_REGISTRAR}::text, ${new Date().toISOString()}::text)
        WHERE "id" = ${row.id} AND "status" = 'UNKNOWN' AND "paymentId" IS NULL
          AND jsonb_typeof(COALESCE("resultJson", '{}'::jsonb) -> ${MARCA_APROBADO_POR_REGISTRAR}::text) IS DISTINCT FROM 'string'`
    if (alarma && (await this.debeAuditar('TERMINAL_PAYMENT_APPROVED_NOT_RECORDED', row.id))) {
      const datos = { requestId: row.requestId, terminalId: row.terminalId, orderId: row.orderId, amountCents: row.amountCents, motivo }
      // 🚨 token estable para Better Stack — NO renombrar.
      logger.error('🚨 [TerminalPayment] El banco aprobó este cobro y a los 5 min sigue sin registrarse — revisar a mano', datos)
      await prisma.activityLog.create({
        data: {
          venueId: row.venueId,
          action: 'TERMINAL_PAYMENT_APPROVED_NOT_RECORDED',
          entity: 'TerminalPaymentRequest',
          entityId: row.id,
          data: datos,
        },
      })
      void sendOpsAlert({
        subject: `Terminal ${row.terminalId}: cobro aprobado sin registrar (${row.venueId})`,
        lines: [
          `El banco aprobó el cobro de $${(row.amountCents / 100).toFixed(2)} (requestId ${row.requestId}, orden ${row.orderId ?? 'sin orden'}) y a los 5 minutos todavía no hay un pago registrado.`,
          'La cuenta sigue cercada (no se vuelve a cobrar). Revisa por qué no se registró y concílialo.',
        ],
      })
    }
    return 'APROBADO_POR_REGISTRAR'
  }

  /**
   * Un rechazo del banco ya guardado para TODOS sus intentos cierra la solicitud `BANK_DECLINED` (fuera de vuelo; R2-6). Lo usan la
   * entrada a «sin respuesta» (el aviso que llegó mientras estaba en vuelo decide al entrar, sin esperar los 10 s) y el cierre.
   */
  private async cerrarPorRechazoGuardado(requestId: string, venueId: string): Promise<boolean> {
    const rechazo = await this.rechazoGuardadoDeTodosSusIntentos(requestId, venueId)
    if (!rechazo) return false
    const { reconcileBankDeclined } = await import('./tpv/uncharged-reconciliation.service')
    return (await reconcileBankDeclined({ venueId, requestId, origen: rechazo.origen, evidencia: rechazo })).closed
  }

  /** El rechazo del banco guardado para TODOS los intentos ligados (y al menos uno), o `null`. El más reciente. */
  private async rechazoGuardadoDeTodosSusIntentos(
    requestId: string,
    venueId: string,
  ): Promise<{ eventLogId: string; attemptId: string; origen: 'ANGELPAY' | 'BLUMON'; descripcion: string | null } | null> {
    const filas = await prisma.$queryRaw<{ id: string; attemptId: string; origen: 'ANGELPAY' | 'BLUMON'; descripcion: string | null }[]>`
      SELECT r."id", l."attemptId", r."origen", r."descripcion"
      FROM "TerminalPaymentAttemptLink" l
      CROSS JOIN LATERAL (${rechazoDelIntentoSql(Prisma.sql`l."attemptId"`, Prisma.sql`l."venueId"`)}) r
      WHERE l."requestId" = ${requestId} AND l."venueId" = ${venueId}
        AND NOT EXISTS (
          SELECT 1 FROM "TerminalPaymentAttemptLink" l2 WHERE l2."requestId" = l."requestId" AND l2."venueId" = l."venueId"
            AND NOT EXISTS (${rechazoDelIntentoSql(Prisma.sql`l2."attemptId"`, Prisma.sql`l2."venueId"`)}))
      ORDER BY r."createdAt" DESC, r."id" DESC
      LIMIT 1`
    const f = filas[0]
    return f ? { eventLogId: f.id, attemptId: f.attemptId, origen: f.origen, descripcion: f.descripcion } : null
  }

  /**
   * Review Focus 2: si la publicación del SERVIDOR mató el temporizador, la PRIMERA lectura (GET del POS, consulta de la TPV) cierra
   * la fila vencida antes de contestar. Devuelve si cambió algo (el llamador relee).
   */
  private async cerrarSiVencio(row: {
    requestId: string
    venueId: string
    status: TerminalPaymentRequestStatus
    noResponseAt: Date | null
  }): Promise<boolean> {
    if (row.status !== TerminalPaymentRequestStatus.UNKNOWN || !row.noResponseAt) return false
    if (row.noResponseAt.getTime() + sinRespuestaMs() > Date.now()) return false
    const r = await this.cerrarSinRespuesta(row.requestId, row.venueId).catch(() => 'NO_APLICA' as const)
    // R3-8: también «aprobado, por registrar»: dejó su marca en la fila y el llamador tiene que releerla.
    return r !== 'NO_APLICA'
  }

  /**
   * S1.3 + S1.4 · la red del temporizador (reinicio, publicación) y las filas de antes de S1: el vigía cierra cada 30 s lo vencido.
   * Lotes de 50, a lo más 500 por pasada, keyset por (createdAt, id). Una fila que truena no corta el barrido.
   *
   * Antes suelta las que un aprobado de Blumon volvió a apartar y que ya no es dinero (consta su reverso, o una persona lo devolvió:
   * `aprobadosDelMotorSql`, hz:4583764e:D4): sin aprobado que las retenga pasan a `AUTO_RELEASED`, sin mover `updatedAt`, y el cierre de
   * abajo las decide como a cualquier vencida, en vez de esperar los 20 min. Si eso falla, la siguiente vuelta: lo demás se cierra igual.
   */
  async cerrarSinRespuestaVencidas(
    now: Date = new Date(),
  ): Promise<Record<'COMPLETED' | 'BANK_DECLINED' | 'APROBADO_POR_REGISTRAR' | 'NO_COBRADO' | 'NO_APLICA', number>> {
    const corte = new Date(now.getTime() - sinRespuestaMs())
    const cuenta = { COMPLETED: 0, BANK_DECLINED: 0, APROBADO_POR_REGISTRAR: 0, NO_COBRADO: 0, NO_APLICA: 0 }
    await retry(
      () => prisma.$executeRaw`
        UPDATE "TerminalPaymentRequest" t SET "failureCode" = 'AUTO_RELEASED'
        WHERE t."status" = 'TIMED_OUT' AND t."failureCode" = 'BANK_APPROVED_AWAITING_PAYMENT' AND t."paymentId" IS NULL
          AND EXISTS (${cobradosDelMotorSql(Prisma.sql`SELECT l."attemptId" FROM "TerminalPaymentAttemptLink" l
            WHERE l."requestId" = t."requestId" AND l."venueId" = t."venueId"`)})
          AND NOT EXISTS (${aprobadoVinculadoDeLaFilaSql('t')})`,
      { retries: 3, shouldRetry: shouldRetryDbConnectionError, context: 'terminal-payment-watchdog:reversadas' },
    ).catch(err =>
      logger.error('❌ [Terminal-payment watchdog] no se pudieron soltar las solicitudes con su cobro reversado: la siguiente vuelta', {
        error: err instanceof Error ? err.message : String(err),
      }),
    )
    let cursor: { createdAt: Date; id: string } | null = null
    for (let lote = 0; lote < 10; lote++) {
      const desde: { createdAt: Date; id: string } | null = cursor
      const filas: { id: string; requestId: string; venueId: string; createdAt: Date }[] = await retry(
        () =>
          prisma.terminalPaymentRequest.findMany({
            where: {
              AND: [
                {
                  OR: [
                    { status: TerminalPaymentRequestStatus.UNKNOWN, noResponseAt: { lte: corte } },
                    { status: TerminalPaymentRequestStatus.UNKNOWN, noResponseAt: null, updatedAt: { lte: corte } },
                    {
                      AND: [
                        SIN_DESENLACE_ACREDITADO,
                        { status: { notIn: [TerminalPaymentRequestStatus.UNKNOWN, TerminalPaymentRequestStatus.COMPLETED] } },
                        { OR: [{ failureCode: null }, { failureCode: { notIn: [...MARCADORES_DE_RETENCION_DE_LA_VENTANA] } }] },
                        { updatedAt: { lte: corte }, paymentId: null },
                      ],
                    },
                  ],
                },
                ...(desde ? [{ OR: [{ createdAt: { gt: desde.createdAt } }, { createdAt: desde.createdAt, id: { gt: desde.id } }] }] : []),
              ],
            },
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
            take: 50,
            select: { id: true, requestId: true, venueId: true, createdAt: true },
          }),
        { retries: 3, shouldRetry: shouldRetryDbConnectionError, context: 'terminal-payment-watchdog:findNoResponse' },
      )
      for (const f of filas) {
        try {
          cuenta[await this.cerrarSinRespuesta(f.requestId, f.venueId, now)] += 1
        } catch (err) {
          logger.error('❌ [Terminal-payment watchdog] no-response close failed for one request — the sweep goes on', {
            requestId: f.requestId,
            error: err instanceof Error ? err.message : String(err),
          })
        }
      }
      const last = filas[filas.length - 1]
      if (filas.length < 50 || !last) break
      cursor = { createdAt: last.createdAt, id: last.id }
    }
    if (cuenta.NO_COBRADO || cuenta.COMPLETED || cuenta.BANK_DECLINED)
      logger.info('⏱️ [Terminal-payment watchdog] no-response close sweep', cuenta)
    return cuenta
  }

  /**
   * Codex plan r1 #6 (el patrón del 22-nov): la terminal acusó la solicitud, volvió a su inicio sin mandar final y sigue conectada.
   * El vigía le pregunta por cada SENT con acuse de hace > 60 s: si no contesta «sigo cobrando» (ACTIVE) para la siguiente pasada,
   * entra a «sin respuesta». Un ACTIVE se tolera hasta 150 s desde el acuse (el tope de una llamada al SDK). Una terminal que ya no
   * está conectada entra directo (`TERMINAL_GONE`). Una TPV que no sabe contestar la sonda (< 2.11) se espera hasta el tope.
   */
  async preguntarPorSolicitudesSinFinal(now: Date = new Date()): Promise<{ entradas: number; preguntas: number }> {
    const filas = await retry(
      () =>
        prisma.terminalPaymentRequest.findMany({
          where: { status: TerminalPaymentRequestStatus.SENT, acknowledgedAt: { lte: new Date(now.getTime() - SIN_FINAL_TRAS_ACUSE_MS) } },
          orderBy: [{ acknowledgedAt: 'asc' }, { id: 'asc' }],
          take: 50,
          select: {
            requestId: true,
            venueId: true,
            terminalId: true,
            acknowledgedAt: true,
            probeActiveAt: true,
            amountCents: true,
            tipCents: true,
            deliveryAttempts: true,
            deliveryProvenance: true,
          },
        }),
      { retries: 3, shouldRetry: shouldRetryDbConnectionError, context: 'terminal-payment-watchdog:findSentWithoutFinal' },
    )
    let entradas = 0
    let preguntas = 0
    // R2-7 (b): sólo desde SENT y SIN `ahora` (el reloj de los 10 s empieza al escribir, no al empezar la pasada). R3-9: por falta de
    // ACTIVE, además, sólo si `probeActiveAt` sigue siendo el que esta pasada leyó (un ACTIVE que se selle antes del UPDATE gana).
    const entrar = async (f: (typeof filas)[number], causa: CausaSinRespuesta, probeActiveAtLeido?: Date | null) => {
      if (
        await this.entrarSinRespuestaYProgramar(f.requestId, f.venueId, causa, {
          terminalId: f.terminalId,
          emitirCancel: true,
          soloDesde: 'SENT',
          // Publicación del 25-nov (Codex): sólo si no hubo otra entrega desde la lectura de esta pasada. Es el candado de R4-B y del
          // seguimiento de la desconexión: una terminal que reconectó y volvió a recibir su cobro no se da por ida, ni por callada
          // (hz:a001a134:D14: la pregunta sin contestar era de la conexión anterior). La siguiente pasada la vuelve a mirar.
          entregasLeidas: f.deliveryAttempts,
          ...(probeActiveAtLeido !== undefined ? { probeActiveAtLeido } : {}),
        })
      ) {
        this.preguntasSinFinal.delete(f.requestId)
        entradas += 1
      }
    }
    for (const f of filas) {
      try {
        const entry = terminalRegistry.getTerminal(f.terminalId)
        const topeCumplido = (f.acknowledgedAt?.getTime() ?? 0) + TOPE_DE_UNA_LLAMADA_AL_SDK_MS <= now.getTime()
        if (!entry?.socketId || entry.venueId !== f.venueId) {
          // R2-7 (c): la primera pasada que la ve fuera sólo lo anota; entra si ≥ 10 s después sigue fuera.
          const vista = this.sinConexionVista.get(f.terminalId)
          if (vista === undefined) this.sinConexionVista.set(f.terminalId, now.getTime())
          // Puede estar cobrando con el otro servidor, que la vigila; pasado el tope de una llamada al SDK ya no, y se cierra aquí.
          else if (now.getTime() - vista >= sinRespuestaMs() && (topeCumplido || !laEntregoOtroServidor(f.deliveryProvenance)))
            await entrar(f, 'TERMINAL_GONE')
          continue
        }
        this.sinConexionVista.delete(f.terminalId)
        if (topeCumplido) {
          await entrar(f, 'NO_RESPONSE')
          continue
        }
        if (!entry.identityVerified || (entry.terminalPaymentProbeVersion ?? 0) < 1) continue
        // hz:a001a134:D14: una pregunta que salió por otra conexión no cuenta como silencio; se vuelve a preguntar por ésta.
        const ultima = this.preguntasSinFinal.get(f.requestId)
        const preguntada = ultima?.socketId === entry.socketId ? ultima : undefined
        const selloLeido = f.probeActiveAt?.getTime() ?? null
        const contestoActiva = preguntada !== undefined && selloLeido !== preguntada.probeActiveAt
        if (preguntada !== undefined && now.getTime() - preguntada.at >= 20_000 && !contestoActiva) {
          await entrar(f, 'NO_RESPONSE', f.probeActiveAt ?? null)
          continue
        }
        if (preguntada === undefined || contestoActiva) {
          const socket = socketManager.getServer()?.sockets.sockets.get(entry.socketId)
          socket?.timeout(PAYMENT_DELIVERY_ACK_TIMEOUT_MS).emit(
            'terminal:payment_probe',
            {
              requestId: f.requestId,
              terminalId: f.terminalId,
              venueId: f.venueId,
              amountCents: f.amountCents,
              tipCents: f.tipCents,
              timestamp: now.toISOString(),
            },
            () => undefined,
          )
          this.preguntasSinFinal.set(f.requestId, { at: now.getTime(), probeActiveAt: selloLeido, socketId: entry.socketId })
          preguntas += 1
        }
      } catch (err) {
        logger.error('❌ [Terminal-payment watchdog] SENT-without-final check failed for one request — the sweep goes on', {
          requestId: f.requestId,
          error: err instanceof Error ? err.message : String(err),
        })
      }
    }
    entradas += await this.entrarPendientesSinAcuse(now)
    for (const [requestId, p] of this.preguntasSinFinal) if (now.getTime() - p.at > 10 * 60_000) this.preguntasSinFinal.delete(requestId)
    for (const [terminal, at] of this.sinConexionVista) if (now.getTime() - at > 10 * 60_000) this.sinConexionVista.delete(terminal)
    return { entradas, preguntas }
  }

  /**
   * La terminal se desconectó (socket) con un cobro en vuelo: si en 10 s no vuelve, sus solicitudes en vuelo entran a «sin
   * respuesta» (`TERMINAL_GONE`). Si vuelve, la sonda y la reentrega de la reconexión siguen como siempre y su resultado gana.
   * La red durable (reinicio en medio) es `preguntarPorSolicitudesSinFinal` y el vencimiento de 5 min.
   */
  /**
   * Codex S1 r3 (R3-10): las PENDING que nunca acusaron (un reinicio entre guardarlas y su acuse, o un acuse perdido de la reentrega)
   * entran a «sin respuesta» (`ACK_TIMEOUT`) a los 30 s de su último envío por el protocolo con acuse. Las de procedencia LEGACY
   * (TPV sin acuse: PENDING toda su vida) o desconocida no se tocan. Lote de 50, las más viejas primero.
   */
  private async entrarPendientesSinAcuse(now: Date): Promise<number> {
    const corte = now.getTime() - SIN_ACUSE_TRAS_ENVIO_MS
    const filas = await prisma.terminalPaymentRequest.findMany({
      where: { status: TerminalPaymentRequestStatus.PENDING, acknowledgedAt: null, createdAt: { lte: new Date(corte) } },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: 50,
      select: { requestId: true, venueId: true, terminalId: true, deliveryProvenance: true, deliveryAttempts: true },
    })
    let entradas = 0
    for (const f of filas) {
      const entregas = leerProcedencia(f.deliveryProvenance)
      if (!entregas || entregas.some(d => d.protocol === 'LEGACY')) continue
      const ultima = entregas.at(-1)?.at
      if (ultima && new Date(ultima).getTime() > corte) continue
      try {
        if (
          await this.entrarSinRespuestaYProgramar(f.requestId, f.venueId, 'ACK_TIMEOUT', {
            terminalId: f.terminalId,
            failureCode: 'ACK_TIMEOUT',
            soloDesde: 'PENDING',
            // R4-B: sólo si no hubo otra entrega desde esta lectura (cada entrega suma `deliveryAttempts` en `recordDelivery`).
            entregasLeidas: f.deliveryAttempts,
            emitirCancel: true,
            sobre: { errorMessage: 'El cobro no llegó a la terminal. Confirmando…', origin: 'SERVER' },
          })
        )
          entradas += 1
      } catch (err) {
        logger.error('❌ [Terminal-payment watchdog] PENDING-without-ACK check failed for one request — the sweep goes on', {
          requestId: f.requestId,
          error: err instanceof Error ? err.message : String(err),
        })
      }
    }
    return entradas
  }

  /**
   * La terminal (re)conectó a ESTE proceso: su observación de «sin conexión» del vigía se borra (R3-9), y también la revisión de los 10 s.
   * Si quedara, al publicar podría vencer cuando el viejo ya la soltó (hz:fefe1a4f:D5) y dar por ida a una que está en el nuevo.
   */
  alConectarseLaTerminal(terminalId: string): void {
    const llave = normalizeTerminalId(terminalId)
    this.sinConexionVista.delete(llave)
    clearTimeout(this.desconexiones.get(llave))
    this.desconexiones.delete(llave)
  }

  alDesconectarseLaTerminal(terminalId: string, venueId: string): void {
    const llave = normalizeTerminalId(terminalId)
    const previo = this.desconexiones.get(llave)
    if (previo) clearTimeout(previo)
    const t = setTimeout(() => {
      this.desconexiones.delete(llave)
      if (terminalRegistry.getTerminal(terminalId)?.socketId) return // volvió
      void (async () => {
        const filas = await prisma.terminalPaymentRequest.findMany({
          where: { terminalId: llave, venueId, status: { in: IN_FLIGHT } },
          select: { requestId: true, deliveryAttempts: true, deliveryProvenance: true },
          take: 10,
        })
        for (const f of filas) {
          if (laEntregoOtroServidor(f.deliveryProvenance)) continue // volvió, pero al servidor nuevo: ese cobro lo sigue él
          // Apps viejas #2 (23-nov): si volvió mientras se leían sus filas, no «se fue»: su cobro se le reentrega. Y una reentrega
          // registrada después de la lectura gana (el mismo candado de R4-B): nunca se cancela un cobro recién entregado.
          if (terminalRegistry.getTerminal(terminalId)?.socketId) return
          await this.entrarSinRespuestaYProgramar(f.requestId, venueId, 'TERMINAL_GONE', { terminalId, entregasLeidas: f.deliveryAttempts })
        }
      })().catch(err =>
        logger.warn('⚠️ [TerminalPayment] disconnect follow-up failed — the watchdog covers it', { terminalId, error: String(err) }),
      )
    }, sinRespuestaMs())
    t.unref?.()
    this.desconexiones.set(llave, t)
  }

  /**
   * Get count of pending payments (for monitoring).
   */
  getPendingCount(): number {
    return this.pendingPayments.size
  }
}

// Singleton
export const terminalPaymentService = new TerminalPaymentService()

const PAGINA_DE_SOLICITUDES = 50
const TOPE_DE_SOLICITUDES_POR_ORDEN = 1000

/** S3 (hz:ca384958:D3): «esta fila de solicitud (`alias`) NO es una lápida de admisión» (FAILED con `PREFIJO_LAPIDA`, comparado literal). */
export function noEsLapidaSql(alias: string): Prisma.Sql {
  if (!/^[a-z][a-z0-9_]*$/.test(alias)) throw new Error(`Alias de tabla inválido: ${alias}`)
  const col = (nombre: string) => Prisma.raw(`${alias}."${nombre}"`)
  return Prisma.sql`NOT (${col('status')} = 'FAILED' AND ${col('failureCode')} IS NOT NULL
    AND left(${col('failureCode')}, ${Prisma.raw(String(PREFIJO_LAPIDA.length))}) = ${PREFIJO_LAPIDA})`
}

/**
 * S3 (hz:ca384958:D3): antes de cancelar una venta con combo sin pagar, ¿alguna solicitud de cobro de la orden NO es «no se cobró»?
 * Devuelve la primera (en orden de creación) o null. SOLO LEE: no escribe nada y no espera candados.
 *
 * Por página de 50 (las lápidas de admisión ni se cuentan ni se toman): fija los ids sin candados; toma las filas con
 * `FOR UPDATE SKIP LOCKED` y los candados de solicitud e intento con `pg_try_…` (la transacción sigue viva si alguno está ocupado:
 * esa solicitud sale con `ocupada: true`); relee los vínculos bajo el candado; consulta el veto bancario una vez por página y los
 * demás vetos de dinero en SQL. Una solicitud cuenta si su desenlace canónico no es NOT_CHARGED, si la terminal afirmó cobro, si hay
 * una aprobación bancaria conocida o si la veta el juego único (`sinVetoDeDineroSql`). Más de 1000 solicitudes ⇒ 409 (no se decide).
 */
export async function aprobacionPorRegistrarDeLaOrdenEnTx(
  tx: Pick<Prisma.TransactionClient, '$queryRaw'>,
  { venueId, orderId }: { venueId: string; orderId: string },
): Promise<{ requestId: string; ocupada: boolean } | null> {
  const noLapida = noEsLapidaSql('r')
  const [{ n }] = await tx.$queryRaw<{ n: number }[]>`
    SELECT count(*)::int AS n FROM (
      SELECT 1 FROM "TerminalPaymentRequest" r
      WHERE r."venueId" = ${venueId} AND r."orderId" = ${orderId} AND ${noLapida}
      LIMIT ${TOPE_DE_SOLICITUDES_POR_ORDEN + 1}) x`
  if (n > TOPE_DE_SOLICITUDES_POR_ORDEN) {
    logger.warn('🚧 [TerminalPayment] order has too many charge requests to check before cancelling', { venueId, orderId })
    throw new ConflictError(
      'Esta venta tiene demasiados intentos de cobro para revisarlos. Pide ayuda a soporte antes de cancelarla.',
      'ORDER_CANCEL_BLOCKED_BY_TERMINAL_CHARGE',
      { orderId },
    )
  }

  let cursor: { createdAt: Date; id: string } | null = null
  for (;;) {
    const pagina: { id: string; requestId: string; terminalId: string; createdAt: Date }[] = await tx.$queryRaw`
      SELECT r.id, r."requestId", r."terminalId", r."createdAt" FROM "TerminalPaymentRequest" r
      WHERE r."venueId" = ${venueId} AND r."orderId" = ${orderId} AND ${noLapida}
        ${cursor ? Prisma.sql`AND (r."createdAt", r.id) > (${utcTs(cursor.createdAt)}, ${cursor.id})` : Prisma.empty}
      ORDER BY r."createdAt" ASC, r.id ASC
      LIMIT ${PAGINA_DE_SOLICITUDES}`
    if (pagina.length === 0) return null
    const ids = pagina.map(f => f.id)
    const requestIds = pagina.map(f => f.requestId)

    // Filas y candados, sin esperar. Un id que falta (fila tomada) o un candado ocupado ⇒ esa solicitud está ocupada.
    const tomadas = await tx.$queryRaw<{ id: string; tomada: boolean }[]>`
      WITH filas AS (
        SELECT r.id, r."requestId" FROM "TerminalPaymentRequest" r WHERE r.id IN (${Prisma.join(ids)}) FOR UPDATE SKIP LOCKED)
      SELECT f.id, (pg_try_advisory_xact_lock(${NS_CANDADO_SOLICITUD}::int, hashtext(f."requestId")) AND coalesce((
        SELECT bool_and(pg_try_advisory_xact_lock(${NS_CANDADO_INTENTO}::int, hashtext(v."attemptId"))) FROM (
          SELECT btrim(l."attemptId") AS "attemptId" FROM "TerminalPaymentAttemptLink" l
          WHERE l."requestId" = f."requestId" AND l."venueId" = ${venueId} AND btrim(l."attemptId") <> ''
          ORDER BY l."attemptId" ASC LIMIT ${TOPE_DE_INTENTOS_POR_SOLICITUD}) v), true)) AS tomada
      FROM filas f`
    const tomada = new Map(tomadas.map(t => [t.id, t.tomada]))
    const ocupada = pagina.find(f => tomada.get(f.id) !== true)
    if (ocupada) return { requestId: ocupada.requestId, ocupada: true }

    // Los vínculos, releídos bajo el candado de la solicitud (los candados consultivos son reentrantes).
    const vinculos = await tx.$queryRaw<{ requestId: string; attemptId: string; tomado: boolean }[]>`
      SELECT v."requestId", v."attemptId", pg_try_advisory_xact_lock(${NS_CANDADO_INTENTO}::int, hashtext(v."attemptId")) AS tomado
      FROM (
        SELECT l."requestId", btrim(l."attemptId") AS "attemptId",
               row_number() OVER (PARTITION BY l."requestId" ORDER BY l."attemptId" ASC) AS n
        FROM "TerminalPaymentAttemptLink" l
        WHERE l."venueId" = ${venueId} AND l."requestId" IN (${Prisma.join(requestIds)}) AND btrim(l."attemptId") <> '') v
      WHERE v.n <= ${TOPE_DE_INTENTOS_POR_SOLICITUD}`
    const intentos = new Map<string, string[]>(requestIds.map(r => [r, []]))
    for (const v of vinculos) {
      if (!v.tomado) return { requestId: v.requestId, ocupada: true }
      intentos.get(v.requestId)?.push(v.attemptId)
    }

    // El veto bancario, una vez por página; si aparece, se busca de qué solicitud es (camino raro).
    const todos = [...new Set(vinculos.map(v => v.attemptId))].sort()
    if (await terminalPaymentService.aprobacionBancariaConocidaEnTx(tx, venueId, todos)) {
      for (const f of pagina) {
        if (await terminalPaymentService.aprobacionBancariaConocidaEnTx(tx, venueId, intentos.get(f.requestId) ?? [])) {
          return { requestId: f.requestId, ocupada: false }
        }
      }
    }

    const vetos = Prisma.join(
      pagina.map(
        f =>
          Prisma.sql`WHEN ${f.id} THEN NOT (${sinVetoDeDineroSql({
            requestId: f.requestId,
            venueId,
            attemptIds: intentos.get(f.requestId) ?? [],
            terminalId: f.terminalId,
          })})`,
      ),
      ' ',
    )
    const estados = await tx.$queryRaw<(FilaDeDesenlace & { requestId: string; vetoDeDinero: boolean | null })[]>`
      SELECT r."requestId", r."status", r."failureCode", r."cancelDisposition", r."paymentId", r."resultJson", r."noResponseAt",
             CASE r.id ${vetos} END AS "vetoDeDinero"
      FROM "TerminalPaymentRequest" r WHERE r.id IN (${Prisma.join(ids)})`
    const porSolicitud = new Map(estados.map(e => [e.requestId, e]))
    for (const f of pagina) {
      const e = porSolicitud.get(f.requestId)
      // Sin fila (no debería pasar: la tenemos tomada) ⇒ no se acredita nada.
      if (
        !e ||
        desenlaceCanonico(e).outcome !== 'NOT_CHARGED' ||
        afirmacionDeLaTerminal(e.resultJson ?? null) ||
        e.vetoDeDinero !== false
      ) {
        return { requestId: f.requestId, ocupada: false }
      }
    }

    if (pagina.length < PAGINA_DE_SOLICITUDES) return null
    const ultima = pagina[pagina.length - 1]
    cursor = { createdAt: ultima.createdAt, id: ultima.id }
  }
}
