// src/services/shared/cashDrawerPosting.ts

/**
 * 🔴 LOS DOS LADOS DEL CAJÓN, EN UN SOLO ARCHIVO: la venta suma, el reembolso resta.
 *
 * `postCashSaleToDrawer` (2026-08-16) cerró el lado de la VENTA. El mismo día, con la
 * app y con `curl`, se midió el defecto espejo: el reembolso que la app usa de verdad
 * (`refund.dashboard.service`) tampoco restaba, así que el cajón inventaba un SOBRANTE
 * del tamaño de lo devuelto. Ver `postCashRefundToDrawer`, abajo.
 *
 * ── El lado de la VENTA ───────────────────────────────────────────────────────
 *
 * Un reembolso en efectivo crea automáticamente un `CashDrawerEvent` PAY_OUT
 * (`refund.mobile.service.ts`), pero NINGÚN servicio del servidor creaba el evento
 * simétrico al COBRAR. El tipo `CASH_SALE` existía en el enum y en `calculateExpectedAmount`,
 * pero la única forma de que naciera era el push del cliente a `/cash-drawer/sync`
 * —fire-and-forget, sin cola de reintento, y que la TPV ni siquiera tiene—.
 *
 * Medido en PRODUCCIÓN el 2026-08-16: PAY_OUT = 5 eventos por $1,496.00 ·
 * CASH_SALE = 1 evento por $13.50. O sea que el cajón sólo bajaba: cualquier negocio
 * que prendiera la caja veía un FALTANTE del tamaño de sus ventas del día, y el
 * cierre se lo cobraba al cajero.
 *
 * ── Por qué UN helper compartido y no un `create` en cada servicio ─────────────
 *
 * NO existe un único escritor de `Payment` en este repo (hay ~14 `payment.create`).
 * Lo que sí existe es un único juego de servicios por los que pasa TODO cobro de un
 * punto de venta, y son los que llaman aquí:
 *
 *   · `order.mobile.service.payCashOrder`   → POS móvil en línea **y** la reproducción
 *                                              del outbox offline (intent `PAY_CASH`)
 *   · `payment.tpv.service.recordOrderPayment` → cobro de una cuenta desde la TPV
 *   · `payment.tpv.service.recordFastPayment`  → venta rápida; la usan la TPV **y** el
 *                                              POS móvil (`POST /mobile/venues/:id/fast`)
 *
 * Concentrar la decisión aquí es lo que evita que cada punto de entrada vuelva a
 * decidir por su cuenta "¿esto es efectivo?" y las respuestas se separen — que es
 * exactamente cómo nacieron las tres definiciones distintas de "efectivo esperado"
 * que documenta `tenderSemantics.ts`.
 *
 * ── Reglas duras que este archivo respeta ─────────────────────────────────────
 *
 * 1. **NUNCA lanza.** El cajón no autoriza ventas: si no hay caja abierta, si la
 *    escritura falla o si la base no responde, el cobro sigue su curso. En este
 *    dominio el "fail-safe" no puede ser impedir un cobro.
 * 2. **"¿Está en el cajón?" la contesta `tenderSemantics`**, nunca un `method === 'CASH'`
 *    local (regla del CLAUDE.md del repo). Así un vale que cuenta como efectivo físico
 *    (`tenderCountsAsCash`) entra igual que el efectivo.
 * 3. **Idempotente por construcción.** El `localId` se DERIVA del `paymentId`, y el
 *    índice `@@unique([venueId, localId])` es el candado. Reproducir el mismo pago del
 *    outbox —o un reintento del cliente— es un no-op, no un segundo movimiento de caja.
 */

import { Prisma } from '@prisma/client'
import { Decimal } from '@prisma/client/runtime/library'

import prisma from '../../utils/prismaClient'
import logger from '../../config/logger'
import { ConflictError } from '../../errors/AppError'
import { logAction } from '../dashboard/activity-log.service'
import { paymentCountsAsDrawerCash, TenderSemanticsPayment } from './tenderSemantics'
import { type Caja, cajaKey, sesionAbiertaWhere } from './cajaDelAparato'
import { businessDayStart } from './cashDrawerAutoClose'
import { DEFAULT_TIMEZONE, formatInVenueTimezone, isValidTimezone } from '../../utils/datetime'
import { utcTs } from '../../utils/sqlDates'

/**
 * Prefijo de la llave de idempotencia de los eventos que crea el SERVIDOR.
 * Se distingue a propósito de los UUID locales que mandan las apps por `/sync`.
 */
const SERVER_CASH_SALE_LOCAL_ID_PREFIX = 'srv-cash-sale:'

/**
 * Prefijo de la llave del movimiento de un REEMBOLSO creado por el SERVIDOR.
 * Distinto del de la venta a propósito: un mismo id jamás debe colisionar entre
 * las dos direcciones del dinero.
 */
const SERVER_REFUND_LOCAL_ID_PREFIX = 'srv-refund:'

/**
 * Rappi 2b (F7): prefijo de la entrada (PAY_IN) del dinero que el negocio cobró por cuenta de un tercero (la tarifa de Rappi).
 * Una por cobro, derivada del `paymentId` como la venta: el índice único la hace idempotente.
 */
const SERVER_THIRD_PARTY_LOCAL_ID_PREFIX = 'srv-third-party:'

/** `Shift.cashDifference` is Decimal(10,2); the drawer itself has the wider Decimal(12,2). */
const SHIFT_CASH_DIFFERENCE_MAX = new Decimal('99999999.99')

type LateShiftPendingReason =
  | 'MISSING_SHIFT_RELATION'
  | 'SHIFT_NOT_FOUND_OR_CROSS_VENUE'
  | 'SHIFT_NOT_CLOSED'
  | 'SHIFT_MISSING_CASH_DECLARED'
  | 'SHIFT_COUNT_MISMATCH'
  | 'SHIFT_DIFFERENCE_OVERFLOW'
  | 'SHIFT_CONCURRENT_WRITE_LOST'

interface LateClosedDrawerAudit {
  staffId?: string
  venueId: string
  sessionId: string
  linkedShiftId: string | null
  cause: string
  localId: string | null
  amountPesos: string
  expectedAfterPesos: string
  overShortBeforePesos: string | null
  overShortAfterPesos: string
  shiftReconciliationStatus: 'APPLIED' | 'PENDING'
  pendingReason?: LateShiftPendingReason
  shiftDifferenceBeforePesos?: string | null
}

interface LateEventTransactionResult {
  result: { count: number }
  audit?: LateClosedDrawerAudit
}

/**
 * 🔴 CONTRATO CON EL POS, NO COSMÉTICA. El corte de caja del POS separa los
 * reembolsos del resto de los retiros por el PREFIJO de la nota
 * (`CorteTicketBuilder.PREFIJO_REEMBOLSO` en Android, misma cadena en iOS:
 * `note.startsWith("Reembolso:")`). Si el servidor escribe otra cosa, el dinero
 * sí baja del cajón pero el ticket del corte lo cuenta como un retiro a mano y el
 * dueño no puede explicar el hueco. Por eso la nota la arma ESTE archivo y no cada
 * llamador: un solo lugar puede romper —o mantener— el contrato.
 */
export const DRAWER_REFUND_NOTE_PREFIX = 'Reembolso:'

/** La llave del movimiento de caja de un pago. Determinista: mismo pago → misma llave. */
export function cashSaleDrawerLocalId(paymentId: string): string {
  return `${SERVER_CASH_SALE_LOCAL_ID_PREFIX}${paymentId}`
}

/** El inverso de [cashSaleDrawerLocalId]: el `paymentId` de una venta que escribió el SERVIDOR, o `null` si la llave no es de las suyas. */
export function paymentIdDeLaVentaDelServidor(localId: string | null | undefined): string | null {
  if (!localId?.startsWith(SERVER_CASH_SALE_LOCAL_ID_PREFIX)) return null
  return localId.slice(SERVER_CASH_SALE_LOCAL_ID_PREFIX.length) || null
}

/** La llave de la entrada de caja de lo cobrado por cuenta de un tercero (Rappi 2b). Determinista: mismo pago → misma llave. */
export function cashThirdPartyDrawerLocalId(paymentId: string): string {
  return `${SERVER_THIRD_PARTY_LOCAL_ID_PREFIX}${paymentId}`
}

/** 🔴 Texto del corte: el POS y el dueño lo leen en la línea propia de la entrada. Lo arma SÓLO este archivo. */
export function notaDeCobroPorCuentaDeRappi(orderNumber: string | null | undefined): string {
  return `Cobrado por cuenta de Rappi · pedido #${orderNumber ?? 's/n'}`
}

/** La llave del movimiento de caja de un reembolso. Determinista: mismo reembolso → misma llave. */
export function cashRefundDrawerLocalId(refundPaymentId: string): string {
  return `${SERVER_REFUND_LOCAL_ID_PREFIX}${refundPaymentId}`
}

export interface CashSaleDrawerPosting extends TenderSemanticsPayment {
  venueId: string
  paymentId: string
  /**
   * Varias cajas (Task 5): la caja del cobro (la guardada en el pago, `cajaDelPago`). Sin `targetSessionId`, el movimiento va a la gaveta
   * abierta de ESA caja; «Ninguna» no entra a ningún cajón (`NOT_DRAWER_CASH`).
   */
  caja: Caja
  /** `Payment.status` — sólo un cobro COMPLETED movió dinero. */
  status: string
  /** `Payment.type` — REGULAR / FAST / REFUND / TEST. */
  type?: string | null
  /** Importe de la venta, en unidades mayores (pesos), sin propina. */
  amount: Decimal | number | string
  /** Propina, en unidades mayores (pesos). */
  tipAmount?: Decimal | number | string | null
  /**
   * Rappi 2b: lo cobrado por cuenta de un tercero (`Payment.thirdPartyCashAmount`). Entra al cajón como PAY_IN propio, en la MISMA
   * sesión que la venta, nunca como venta.
   */
  thirdPartyCashAmount?: Decimal | number | string | null
  /**
   * Redondeo de efectivo (`Payment.cashRoundingAmount`, pesos con signo): lo que la cajera cobró de más o de menos para no dar
   * centavos. Entra al CASH_SALE (el billete está en el cajón) y se guarda aparte en el evento. Sin él, 0 (como hoy).
   */
  cashRoundingAmount?: Decimal | number | string | null
  /** Para la nota del PAY_IN; si falta, se lee de la orden. */
  orderNumber?: string | null
  staffId?: string | null
  staffName?: string | null
  orderId?: string | null
  /**
   * Fase 3 (barrido de reconciliación): la sesión EXACTA en la que ocurrió el movimiento. Sin
   * esto el helper toma la caja OPEN de AHORA — correcto para el cobro inline, pero un barrido
   * que repone una venta del martes la metería en la caja abierta del jueves. El barrido
   * resuelve la sesión por ventana [openedAt, closedAt] y la pasa aquí.
   */
  targetSessionId?: string | null
  /**
   * Cobro inline con su caja fijada al cobrar (plan 2026-10-13-sync-retoma-por-llave): va a ESA sesión y sólo si sigue
   * OPEN. Si ya se cerró, no toca un corte firmado (P1 del 27-ago) y lo repone el conciliador en su ventana. Sin esto,
   * un proceso que despierta tarde metía el efectivo en la caja abierta de AHORA.
   */
  exigirAbierta?: boolean
  /**
   * S3 (Codex r6 código #1): con `exigirAbierta`, acepta también la caja que cerró el SISTEMA sin conteo (`isAutoClosedSession`). Es la
   * caja que el POS capturó al cobrar sin red: el billete está ahí y nadie firmó un corte, así que se anota sin recalcular nada. Una caja
   * contada se sigue rechazando bajo el mismo candado.
   */
  admiteCerradaSinConteo?: boolean
  /**
   * «Cobrar sin red» (D4): venta tardía de un turno ya cerrado (`esVentaDeTurnoCerrado`, `paymentShiftClaim.ts`). Su efectivo ya lo
   * contó el cajón de SU turno: no entra a la caja abierta de hoy (su cierre firmaría un faltante falso) ni a la cerrada.
   */
  ventaDeTurnoCerrado?: boolean
  /** Task 7 (regla 2): la nota del CASH_SALE adoptado de antes de abrir (`notaAntesDeAbrir`). Sin ella, sin nota (como siempre). */
  nota?: string | null
  /**
   * Codex vc-codigo-r1 #1: `Payment.horaDelCobro` y `Payment.createdAt`. Sin `targetSessionId`, un cobro hecho ANTES de que abriera la
   * caja abierta de ahora no entra por su llegada: lo decide `cajonQueAdoptaElCobro` (regla 2 con su nota, o «Sin caja»).
   */
  horaDelCobro?: Date | null
  llegada?: Date | null
}

export type CashSaleDrawerOutcome =
  /** Se creó el movimiento. */
  | 'POSTED'
  /** Ya existía (reintento / replay del outbox): el índice único lo saltó. */
  | 'ALREADY_POSTED'
  /** El dinero no entró al cajón (tarjeta, transferencia, reembolso, $0, prueba). */
  | 'NOT_DRAWER_CASH'
  /** El pago todavía no está cobrado. */
  | 'NOT_COMPLETED'
  /** El negocio no trae caja abierta — normal, no todos usan el cajón. */
  | 'NO_OPEN_DRAWER'
  /** La caja se cerró entre encontrarla y escribir: el movimiento NO entra a una caja cerrada (fail-open). */
  | 'DRAWER_CLOSED'
  /** Falló la escritura. Se loguea y el cobro sigue: NUNCA se propaga. */
  | 'FAILED'

/**
 * Registra la venta en efectivo como movimiento de caja. Devuelve SIEMPRE, nunca lanza.
 *
 * 🔴 LA PROPINA ENTRA AL CAJÓN. El dinero físico que queda en la caja incluye la
 * propina en efectivo hasta que se le entrega al mesero — y cuando se le entrega, esa
 * salida ya se registra como PAY_OUT. Sumar sólo la venta dejaría el arqueo corto por
 * el total de las propinas del turno y volvería a acusar un faltante inventado.
 * No es una decisión nueva: es la convención que ya siguen los otros dos caminos de
 * arqueo del repo —`cashCloseout.dashboard.service.ts` suma `amount + tipAmount`, y
 * `calculateCashReconciliation` lo documenta como "ventas en efectivo **+ propina
 * cobrada en efectivo**"—. Que el cajón sumara distinto sería la cuarta definición de
 * "efectivo esperado" y no cuadraría con el corte del dashboard.
 */
export async function postCashSaleToDrawer(posting: CashSaleDrawerPosting): Promise<CashSaleDrawerOutcome> {
  try {
    return await registrarVenta(prisma, null, posting)
  } catch (error) {
    // 🔴 El cobro YA está commiteado cuando se llega aquí. Propagar convertiría una
    // venta exitosa en una pantalla de Error y el cajero volvería a cobrar.
    logger.error('❌ [CASH-DRAWER] No se pudo sumar la venta en efectivo al cajón (el cobro NO se ve afectado)', {
      venueId: posting.venueId,
      paymentId: posting.paymentId,
      error: error instanceof Error ? error.message : String(error),
    })
    return 'FAILED'
  }
}

/**
 * D1 v9.1 · un solo escritor por caja (U1): la venta en efectivo se escribe DENTRO de la transacción que guarda el pago, con su `tx`
 * (que ya tomó el candado de la caja como primera sentencia). Nunca abre otra transacción y NO se traga el error: si el movimiento
 * no se puede escribir, el cobro entero se revierte y el aparato repite con su llave. Nunca queda un pago sin su movimiento.
 * La gaveta que el cobro ya decidió (`targetSessionId` con `exigirAbierta`, también la cerrada sin conteo de S3) se respeta aquí (Codex
 * v9-plan r3 #6). La reposición en una caja ya firmada (`targetSessionId` sin `exigirAbierta`, el conciliador) recalcula su corte y sigue
 * por `postCashSaleToDrawer`.
 */
export async function postCashSaleToDrawerEnTx(
  tx: Prisma.TransactionClient,
  posting: CashSaleDrawerPosting,
): Promise<CashSaleDrawerOutcome> {
  if (posting.targetSessionId && posting.exigirAbierta !== true)
    throw new Error('La reposición en una caja cerrada va por postCashSaleToDrawer, no dentro del cobro')
  return registrarVenta(tx, tx, posting)
}

/** `tx` = la transacción del cobro (escribe bajo el candado de la gaveta en ella), o null (abre la suya, como siempre). */
async function registrarVenta(
  db: Prisma.TransactionClient,
  tx: Prisma.TransactionClient | null,
  posting: CashSaleDrawerPosting,
): Promise<CashSaleDrawerOutcome> {
  if (posting.status !== 'COMPLETED') return 'NOT_COMPLETED'

  // Un REEMBOLSO no pasa por aquí: `refund.*.service` ya crea su propio PAY_OUT, y
  // el Payment del reembolso viaja con monto NEGATIVO + status COMPLETED. Tomarlo
  // aquí restaría el reembolso DOS veces. Un pago de prueba (demo en vivo) no es
  // dinero real.
  if (posting.type === 'REFUND' || posting.type === 'TEST') return 'NOT_DRAWER_CASH'
  // D4: el de una venta tardía ya está en el cajón de su turno cerrado; ningún otro lo vuelve a contar.
  if (posting.ventaDeTurnoCerrado) return 'NOT_DRAWER_CASH'
  // Varias cajas: el aparato «Ninguna» no maneja efectivo; su cobro no entra a ningún cajón.
  if (posting.caja.tipo === 'NINGUNA') return 'NOT_DRAWER_CASH'

  // 🔴 La ÚNICA respuesta válida a "¿este dinero está en el cajón?".
  if (!paymentCountsAsDrawerCash(posting)) return 'NOT_DRAWER_CASH'

  const venta = new Decimal(String(posting.amount ?? 0)).plus(new Decimal(String(posting.tipAmount ?? 0)))
  // Redondeo de efectivo: venta + propina + ajuste, topado en 0 (recorte por sobrepago); el evento guarda el ajuste que quedó.
  const ajustePedido = new Decimal(String(posting.cashRoundingAmount ?? 0))
  const ajuste = venta.plus(ajustePedido).isNegative() ? venta.negated() : ajustePedido
  const total = venta.plus(ajuste)
  // Rappi 2b: un cobro que sólo cubrió la tarifa de Rappi (venta y propina en $0) SÍ movió efectivo.
  const terceros = new Decimal(String(posting.thirdPartyCashAmount ?? 0))
  // Un cobro en $0 (cuenta cortesiada al 100%) es una venta legítima que NO movió
  // efectivo: un movimiento de caja en cero sólo ensucia el listado del corte.
  if (total.plus(terceros.isNegative() ? 0 : terceros).lessThanOrEqualTo(0)) return 'NOT_DRAWER_CASH'

  let nota = posting.nota ?? null
  let session = posting.targetSessionId
    ? await db.cashDrawerSession.findFirst({
        where: { id: posting.targetSessionId, venueId: posting.venueId },
        select: { id: true },
      })
    : await db.cashDrawerSession.findFirst({
        where: sesionAbiertaWhere(posting.venueId, posting.caja),
        select: { id: true, openedAt: true },
      })
  // Codex vc-codigo-r1 #1: la regla 1 es la LLEGADA salvo que el aparato diga que cobró antes de que abriera esa caja.
  const abrio = session && 'openedAt' in session ? (session.openedAt as Date | null) : null
  if (session && abrio && posting.horaDelCobro && posting.horaDelCobro < abrio) {
    const decision = await cajonQueAdoptaElCobro(db, {
      venueId: posting.venueId,
      caja: posting.caja,
      llegada: posting.llegada ?? new Date(),
      horaDelCobro: posting.horaDelCobro,
      porCuentaDeTercero: new Decimal(String(posting.thirdPartyCashAmount ?? 0)).greaterThan(0),
    })
    session = decision ? { id: decision.sesionId } : null
    if (decision?.antesDeAbrir) nota = await notaAntesDeAbrirDelNegocio(posting.venueId, posting.horaDelCobro, db)
  }
  // 🔴 FAIL-OPEN: sin caja abierta no pasa nada y el cobro sigue. La caja PREVIENE
  // descuadres, no autoriza ventas.
  if (!session) return 'NO_OPEN_DRAWER'

  // El nombre del cajero se ve en el listado de movimientos del corte. Los servicios
  // de cobro sólo tienen el id a la mano, así que se resuelve aquí — y sólo aquí,
  // cuando ya sabemos que hay caja abierta y que el dinero sí entró: es la rama menos
  // frecuente, no una consulta extra en cada venta.
  const staffName = posting.staffName || (await resolveStaffName(posting.staffId, db))

  const requireOpen = posting.exigirAbierta ?? !posting.targetSessionId
  // Rappi 2b: la entrada de lo cobrado por cuenta de Rappi, en la MISMA sesión que la venta (idempotente por su llave). La venta y
  // esa entrada van en UNA transacción bajo el candado de la sesión (Codex código de apps r3): nadie lee una sin la otra (un iPad
  // que cuadra en medio contaría $10 de más) y la caja no puede cerrarse entre las dos.
  const filas: Prisma.CashDrawerEventCreateManyInput[] = []
  if (terceros.greaterThan(0)) {
    filas.push({
      sessionId: session.id,
      venueId: posting.venueId,
      type: 'PAY_IN',
      amount: terceros,
      staffId: posting.staffId || 'SYSTEM',
      staffName,
      orderId: posting.orderId || null,
      note: notaDeCobroPorCuentaDeRappi(
        posting.orderNumber ??
          (posting.orderId
            ? (
                await db.order.findFirst({
                  where: { id: posting.orderId, venueId: posting.venueId },
                  select: { orderNumber: true },
                })
              )?.orderNumber
            : null),
      ),
      localId: cashThirdPartyDrawerLocalId(posting.paymentId),
    })
  }
  // `createMany` + `skipDuplicates` en vez de `create`: con `create`, el replay de un
  // intent del outbox chocaría con el índice único y lanzaría P2002 DESPUÉS de que el
  // cobro ya está commiteado — un error en la respuesta de una venta que sí ocurrió.
  if (total.greaterThan(0)) {
    filas.push({
      sessionId: session.id,
      venueId: posting.venueId,
      type: 'CASH_SALE',
      amount: total,
      cashRoundingAmount: ajuste,
      staffId: posting.staffId || 'SYSTEM',
      staffName,
      orderId: posting.orderId || null,
      note: nota,
      localId: cashSaleDrawerLocalId(posting.paymentId),
    })
  }
  if (filas.length === 0) return 'DRAWER_CLOSED'
  const result = tx
    ? ((await escribirBajoElCandado(tx, session.id, requireOpen, filas, posting.admiteCerradaSinConteo === true))?.result ?? null)
    : await createEventUnderSessionLock(session.id, requireOpen, filas, posting.admiteCerradaSinConteo === true)
  if (!result) {
    logger.info('💵 [CASH-DRAWER] La caja se cerró mientras se registraba el movimiento — no entra a una caja cerrada', {
      venueId: posting.venueId,
      sessionId: session.id,
    })
    return 'DRAWER_CLOSED'
  }

  if (result.count === 0) {
    logger.info('💵 [CASH-DRAWER] Venta en efectivo ya registrada en el cajón (replay) — no se duplica', {
      venueId: posting.venueId,
      paymentId: posting.paymentId,
    })
    return 'ALREADY_POSTED'
  }

  logger.info('💵 [CASH-DRAWER] Venta en efectivo sumada al cajón', {
    venueId: posting.venueId,
    paymentId: posting.paymentId,
    sessionId: session.id,
    amount: total.toFixed(2),
  })
  return 'POSTED'
}

// ============================================================================
// EL OTRO LADO: EL REEMBOLSO EN EFECTIVO
// ============================================================================

/**
 * 🔴 EL CAJÓN SUMABA LA VENTA PERO NO RESTABA EL REEMBOLSO QUE LA APP USA DE VERDAD.
 *
 * Medido con la app y con `curl` contra el backend el 2026-08-16: el cajón marcaba
 * $50,380 con $50,230 físicos. El SOBRANTE inventado era exactamente lo reembolsado
 * ($150) — el espejo del faltante que arregló `postCashSaleToDrawer`, y con el mismo
 * costo: el arqueo acusa al cajero por dinero que no está.
 *
 * Había DOS rutas de reembolso y sólo la que nadie llama movía la caja:
 *   · `POST /mobile/venues/:venueId/refunds` → `refund.mobile.service` → SÍ creaba el
 *     PAY_OUT… pero NINGÚN cliente consume esa ruta.
 *   · `POST /mobile/venues/:venueId/payments/:paymentId/refund` → `refund.dashboard.service`
 *     → NO tocaba el cajón. ES LA QUE USA LA APP.
 *
 * El arreglo NO fue mandar la app a la ruta gemela —sería un retroceso: el servicio del
 * dashboard trae candado contra doble reembolso, límite de lo que queda por devolver,
 * reembolso por artículo, reposición de inventario, reversa de comisión, recibo digital,
 * manejo de propina y el costo negativo para que liquidación cuadre—. Fue darle el cajón.
 * Y para que no vuelva a haber dos definiciones de "salió efectivo", el gemelo de mobile
 * también entra por aquí: UN solo lugar sabe restar.
 */

export interface CashRefundDrawerPosting extends TenderSemanticsPayment {
  venueId: string
  /** Id del `Payment` de tipo REFUND. De él se DERIVA la llave de idempotencia. */
  refundPaymentId: string
  /**
   * Varias cajas (Task 5, D-M15): la caja de la que sale el efectivo (la guardada en el reembolso). Sin `targetSessionId`, el PAY_OUT va a
   * la gaveta abierta de ESA caja; «Ninguna» no saca de ningún cajón.
   */
  caja: Caja
  /**
   * Efectivo devuelto, en unidades mayores (pesos). Se normaliza a POSITIVO: el
   * `Payment` del reembolso viaja en negativo y `calculateExpectedAmount` resta los
   * PAY_OUT, así que un monto negativo SUMARÍA al cajón — el mismo signo invertido
   * que originó este bug. Incluye la propina devuelta: salió del mismo cajón.
   */
  amount: Decimal | number | string
  staffId?: string | null
  staffName?: string | null
  orderId?: string | null
  /** Motivo, ya legible. La nota final la arma este archivo con el prefijo del contrato. */
  reason?: string | null
  /**
   * Fase 3 (barrido de reconciliación): la sesión EXACTA en la que ocurrió el movimiento. Sin
   * esto el helper toma la caja OPEN de AHORA — correcto para el cobro inline, pero un barrido
   * que repone una venta del martes la metería en la caja abierta del jueves. El barrido
   * resuelve la sesión por ventana [openedAt, closedAt] y la pasa aquí.
   */
  targetSessionId?: string | null
}

export type CashRefundDrawerOutcome = CashSaleDrawerOutcome

/**
 * Registra el reembolso en efectivo como salida de caja. Devuelve SIEMPRE, nunca lanza.
 *
 * 🔴 DECISIÓN — SÍ RESTA AUNQUE LA ORDEN VENGA DEL DASHBOARD WEB O DEL MCP, donde no hay
 * un cajón físico enfrente. Razón: el `CashDrawerEvent` mide DINERO FÍSICO DEL LOCAL, y la
 * pregunta que contesta es "¿salió efectivo de esa caja?", no "¿desde qué pantalla se
 * tecleó?". Si un cobro en efectivo se devuelve en efectivo, el dinero salió del cajón del
 * local — lo haya capturado el cajero en la tablet o el dueño desde su casa.
 *
 * La alternativa (restar sólo cuando el actor está en el POS) exige saber dónde está
 * parado quien opera, cosa que el servidor no puede saber; y su modo de fallar es
 * justamente el defecto que este archivo arregla: el caso más común —el dueño devolviendo
 * desde la laptop del mostrador, con la caja de ese mismo local abierta— volvería a
 * inventar un SOBRANTE mudo.
 *
 * CONSECUENCIA que se acepta a cambio, acotada por dos guardas que ya existen:
 * (a) sólo se registra si el dinero ORIGINAL estaba en el cajón —una devolución de tarjeta
 * nunca lo toca— y (b) sólo si hay una caja ABIERTA, así que un reembolso capturado a la
 * 1 AM con el local cerrado no mueve nada. Queda el caso raro del dueño que registra a
 * distancia un reembolso en efectivo que NO salió de esa caja: ahí el arqueo mostrará un
 * faltante… pero con un movimiento fechado, con nombre y con motivo que lo explica. Un
 * faltante explicado es infinitamente más barato que el sobrante mudo de hoy.
 *
 * ℹ️ El cajero puede escoger con qué devuelve (`refundMethod`): la semántica del cajón se resuelve
 * sobre cómo SALIÓ el dinero (lo escogido), no sobre cómo entró; sin elección, por donde entró.
 */
export async function postCashRefundToDrawer(posting: CashRefundDrawerPosting): Promise<CashRefundDrawerOutcome> {
  try {
    return await registrarReembolso(prisma, null, posting)
  } catch (error) {
    // 🔴 El reembolso YA está commiteado. Propagar convertiría una devolución exitosa en
    // una pantalla de Error y el cajero devolvería el dinero otra vez.
    logger.error('❌ [CASH-DRAWER] No se pudo restar el reembolso del cajón (el reembolso NO se ve afectado)', {
      venueId: posting.venueId,
      refundPaymentId: posting.refundPaymentId,
      error: error instanceof Error ? error.message : String(error),
    })
    return 'FAILED'
  }
}

/** D1 v9.1 (U2): el reembolso en efectivo DENTRO de la transacción de la devolución, igual que `postCashSaleToDrawerEnTx`. */
export async function postCashRefundToDrawerEnTx(
  tx: Prisma.TransactionClient,
  posting: CashRefundDrawerPosting,
): Promise<CashRefundDrawerOutcome> {
  if (posting.targetSessionId)
    throw new Error('La reposición en una caja cerrada va por postCashRefundToDrawer, no dentro de la devolución')
  return registrarReembolso(tx, tx, posting)
}

async function registrarReembolso(
  db: Prisma.TransactionClient,
  tx: Prisma.TransactionClient | null,
  posting: CashRefundDrawerPosting,
): Promise<CashRefundDrawerOutcome> {
  // 🔴 La ÚNICA respuesta válida a "¿este dinero salió del cajón?" — evaluada sobre la
  // semántica del pago REAL (fundsFlow → snapshot del tender → legacy), nunca sobre un
  // `method === 'CASH'` que venga del cuerpo del cliente. Ese check frágil es lo que
  // tenía el gemelo de mobile: un cliente que omitiera `method` saltaba el movimiento
  // EN SILENCIO (comprobado con curl), y un vale que cuenta como efectivo físico
  // (`tenderCountsAsCash`) se quedaba fuera del arqueo.
  if (!paymentCountsAsDrawerCash(posting)) return 'NOT_DRAWER_CASH'
  if (posting.caja.tipo === 'NINGUNA') return 'NOT_DRAWER_CASH'

  // El Payment del reembolso es negativo; el PAY_OUT siempre es positivo.
  const total = new Decimal(String(posting.amount ?? 0)).abs()
  if (total.lessThanOrEqualTo(0)) return 'NOT_DRAWER_CASH'

  const session = posting.targetSessionId
    ? await db.cashDrawerSession.findFirst({
        where: { id: posting.targetSessionId, venueId: posting.venueId },
        select: { id: true },
      })
    : await db.cashDrawerSession.findFirst({
        where: sesionAbiertaWhere(posting.venueId, posting.caja),
        select: { id: true },
      })
  // 🔴 FAIL-OPEN: sin caja abierta no pasa nada y el reembolso sigue su curso. La caja
  // jamás puede impedir devolverle su dinero a un cliente.
  if (!session) return 'NO_OPEN_DRAWER'

  const staffName = posting.staffName || (await resolveStaffName(posting.staffId, db))
  const note = posting.reason ? `${DRAWER_REFUND_NOTE_PREFIX} ${posting.reason}` : DRAWER_REFUND_NOTE_PREFIX

  // `createMany` + `skipDuplicates`: el reembolso YA está commiteado cuando se llega
  // aquí, así que un P2002 de un reintento sería un error en la respuesta de una
  // devolución que sí ocurrió. El índice `@@unique([venueId, localId])` es el candado.
  const movimiento: Prisma.CashDrawerEventCreateManyInput = {
    sessionId: session.id,
    venueId: posting.venueId,
    type: 'PAY_OUT',
    amount: total,
    staffId: posting.staffId || 'SYSTEM',
    staffName,
    orderId: posting.orderId || null,
    note,
    localId: cashRefundDrawerLocalId(posting.refundPaymentId),
  }
  const result = tx
    ? ((await escribirBajoElCandado(tx, session.id, !posting.targetSessionId, [movimiento], false))?.result ?? null)
    : await createEventUnderSessionLock(session.id, !posting.targetSessionId, movimiento)
  if (!result) {
    logger.info('💵 [CASH-DRAWER] La caja se cerró mientras se registraba el movimiento — no entra a una caja cerrada', {
      venueId: posting.venueId,
      sessionId: session.id,
    })
    return 'DRAWER_CLOSED'
  }

  if (result.count === 0) {
    logger.info('💸 [CASH-DRAWER] Reembolso en efectivo ya registrado en el cajón (reintento) — no se resta dos veces', {
      venueId: posting.venueId,
      refundPaymentId: posting.refundPaymentId,
    })
    return 'ALREADY_POSTED'
  }

  logger.info('💸 [CASH-DRAWER] Reembolso en efectivo restado del cajón', {
    venueId: posting.venueId,
    refundPaymentId: posting.refundPaymentId,
    sessionId: session.id,
    amount: total.toFixed(2),
  })
  return 'POSTED'
}

/**
 * Pedidos en línea fase 2 (T10, Codex r5 #2): la salida de caja de «Devolver por otro medio» en efectivo, DENTRO de la transacción
 * de quien resuelve. A diferencia de `postCashRefundToDrawer` (post-commit, fail-open), aquí la caja SÍ autoriza: sin una caja
 * abierta lanza 409 y la resolución entera se revierte. Bloquea `FOR UPDATE` la caja abierta (un cierre en vuelo la saca del
 * `WHERE` al re-evaluarlo); la llave va en `localId` (única por negocio): repetir devuelve el movimiento ya escrito. Efectivo de
 * cajón siempre (no hereda el `fundsFlow` del cobro de Stripe). Devuelve el id del `CashDrawerEvent`.
 */
export async function postPayOutInTx(
  tx: Prisma.TransactionClient,
  i: { venueId: string; caja: Caja; amount: Decimal; reason: string; idempotencyKey: string; staffId: string; orderId?: string | null },
): Promise<string> {
  const previo = await tx.cashDrawerEvent.findFirst({
    where: { venueId: i.venueId, localId: i.idempotencyKey },
    select: { id: true },
  })
  if (previo) return previo.id
  const sessionId = await cajaAbiertaBloqueadaEnTx(tx, i.venueId, i.caja)
  if (!sessionId) throw new ConflictError('Abre caja para devolver en efectivo.', 'CASH_DRAWER_NOT_OPEN')
  const event = await tx.cashDrawerEvent.create({
    data: {
      sessionId,
      venueId: i.venueId,
      type: 'PAY_OUT',
      amount: new Decimal(i.amount.toString()).abs(),
      staffId: i.staffId,
      staffName: await resolveStaffName(i.staffId, tx),
      orderId: i.orderId ?? null,
      note: `${DRAWER_REFUND_NOTE_PREFIX} ${i.reason}`,
      localId: i.idempotencyKey,
    },
    select: { id: true },
  })
  return event.id
}

/**
 * La gaveta OPEN de la caja `caja`, bloqueada `FOR UPDATE` en `tx` (un cierre en vuelo la saca del `WHERE` al re-evaluarlo). `null` = no
 * hay (y «Ninguna» nunca tiene).
 */
export async function cajaAbiertaBloqueadaEnTx(tx: Prisma.TransactionClient, venueId: string, caja: Caja): Promise<string | null> {
  if (caja.tipo === 'NINGUNA') return null
  const id = cajaKey(caja)
  const deLaCaja = id ? Prisma.sql`"cashRegisterId" = ${id}` : Prisma.sql`"cashRegisterId" IS NULL`
  const [session] = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT id FROM "CashDrawerSession"
    WHERE "venueId" = ${venueId} AND ${deLaCaja} AND status = 'OPEN'
    ORDER BY "openedAt" DESC, id DESC
    LIMIT 1
    FOR UPDATE`
  return session?.id ?? null
}

/**
 * Máquina de efectivo (A6, R4-7 #4): la caja que AUTORIZA devolver en efectivo una venta de la máquina (`devuelveEfectivoDeLaMaquina`).
 * A diferencia de `postCashRefundToDrawer` (post-commit, fail-open), aquí la caja SÍ autoriza, como `postPayOutInTx`: el billete de esa
 * venta nunca entró al cajón, así que sin una caja abierta no hay de dónde sale el dinero ni dónde anotarlo, y el reembolso entero se
 * revierte (409). Se pide ANTES de reclamar el turno: Order → Payment → caja → Shift, el mismo orden que el cierre de caja (caja →
 * turno). Devuelve el id de la caja bloqueada; el `PAY_OUT` va con `salidaDelReembolsoEnTx` en ESA caja.
 */
export async function cajaParaDevolverEnTx(tx: Prisma.TransactionClient, venueId: string, caja: Caja): Promise<string> {
  const sessionId = await cajaAbiertaBloqueadaEnTx(tx, venueId, caja)
  if (!sessionId) throw new ConflictError('Abre la caja para devolver en efectivo', 'CASH_DRAWER_NOT_OPEN')
  return sessionId
}

/**
 * El `PAY_OUT` de la devolución de una venta de la máquina, en la caja que la autorizó (`cajaParaDevolverEnTx`) y en la MISMA
 * transacción que la fila REFUND: no hay reembolso confirmado sin su salida de caja, ni salida sin reembolso. Su llave es la de
 * `postCashRefundToDrawer` (`cashRefundDrawerLocalId`), así que cualquier enganche post-commit que la repita es un no-op.
 */
export async function salidaDelReembolsoEnTx(
  tx: Prisma.TransactionClient,
  i: {
    venueId: string
    sessionId: string
    refundPaymentId: string
    /** Lo que sale del cajón (venta + propina), en pesos; se guarda positivo. */
    amount: Decimal
    staffId?: string | null
    orderId?: string | null
    reason?: string | null
  },
): Promise<void> {
  await tx.cashDrawerEvent.create({
    data: {
      sessionId: i.sessionId,
      venueId: i.venueId,
      type: 'PAY_OUT',
      amount: new Decimal(i.amount.toString()).abs(),
      staffId: i.staffId || 'SYSTEM',
      staffName: await resolveStaffName(i.staffId, tx),
      orderId: i.orderId ?? null,
      note: i.reason ? `${DRAWER_REFUND_NOTE_PREFIX} ${i.reason}` : DRAWER_REFUND_NOTE_PREFIX,
      localId: cashRefundDrawerLocalId(i.refundPaymentId),
    },
    select: { id: true },
  })
}

/** Nombre legible del cajero para el listado de movimientos. Nunca lanza. */
/**
 * El candado de fila de la gaveta (UPDATE con `status='OPEN'`) y la escritura, con el `tx` que se recibe: el de
 * `createEventUnderSessionLock` o, desde D1 v9.1, el del propio cobro (`postCashSaleToDrawerEnTx`). `null` = la gaveta ya no admite
 * movimientos. Varios del mismo cobro (Rappi 2b) entran juntos; un repetido no truena (`skipDuplicates` por `localId`).
 */
async function escribirBajoElCandado(
  tx: Prisma.TransactionClient,
  sessionId: string,
  requireOpen: boolean,
  pedidas: Prisma.CashDrawerEventCreateManyInput[],
  admiteCerradaSinConteo: boolean,
): Promise<{ result: { count: number }; filas: Prisma.CashDrawerEventCreateManyInput[] } | null> {
  const abierta: Prisma.CashDrawerSessionWhereInput = admiteCerradaSinConteo
    ? { OR: [{ status: 'OPEN' }, { status: 'CLOSED', actualAmount: null, closedByStaffId: null }] }
    : { status: 'OPEN' }
  const lock = await tx.cashDrawerSession.updateMany({
    where: requireOpen ? { id: sessionId, venueId: pedidas[0].venueId, ...abierta } : { id: sessionId, venueId: pedidas[0].venueId },
    data: { updatedAt: new Date() },
  })
  if (!lock || lock.count === 0) return null
  // Varios del mismo cobro (Rappi 2b): sólo los que FALTAN (un replay parcial ya dejó uno), para que el aviso del barrido diga
  // lo que de verdad se agregó (Codex código de apps r4). Uno solo: como siempre, sin consulta extra.
  const yaEstan =
    pedidas.length > 1
      ? new Set(
          (
            await tx.cashDrawerEvent.findMany({
              where: { venueId: pedidas[0].venueId, localId: { in: pedidas.map(f => f.localId).filter((l): l is string => !!l) } },
              select: { localId: true },
              take: pedidas.length,
            })
          ).map(e => e.localId),
        )
      : new Set<string | null>()
  const filas = pedidas.filter(f => !f.localId || !yaEstan.has(f.localId))
  if (filas.length === 0) return { result: { count: 0 }, filas }
  const result = await tx.cashDrawerEvent.createMany({ data: filas, skipDuplicates: true })
  return { result, filas }
}

/**
 * P1 de la auditoría de Codex (27-ago): la venta tardía entraba a una caja YA CERRADA.
 *
 * El cierre (`closeSession`) toma su CAS a CLOSED y luego lee los eventos. Un movimiento que hubiera
 * encontrado la sesión OPEN un instante antes seguía insertándose después — el `overShort` firmado
 * no lo incluía. Aquí el insert va en una transacción que PRIMERO toca la fila de la sesión con
 * `status='OPEN'`: el UPDATE toma el candado de fila; si el cierre ya la marcó CLOSED (commiteado o
 * no), esperamos y al re-evaluar el WHERE no hay fila → `null`, y el helper responde DRAWER_CLOSED.
 * Con `targetSessionId` (el barrido de la fase 3 reparando una ventana cerrada) el candado NO exige
 * OPEN: ahí reparar una sesión cerrada es justo el propósito.
 */
async function createEventUnderSessionLock(
  sessionId: string,
  requireOpen: boolean,
  /** Uno, o varios del MISMO cobro (Rappi 2b: la venta y lo cobrado por cuenta de Rappi), que entran juntos o no entran. */
  movimientos: Prisma.CashDrawerEventCreateManyInput | Prisma.CashDrawerEventCreateManyInput[],
  // S3: con `requireOpen`, también la caja que cerró el sistema sin conteo (misma firma que `isAutoClosedSession`). El WHERE se re-evalúa
  // tras el candado de fila: si alguien la contó mientras tanto, no hay fila y no se toca su corte.
  admiteCerradaSinConteo = false,
): Promise<{ count: number } | null> {
  const pedidas = Array.isArray(movimientos) ? movimientos : [movimientos]
  const transactionResult = await prisma.$transaction(async (tx): Promise<LateEventTransactionResult | null> => {
    const escrito = await escribirBajoElCandado(tx, sessionId, requireOpen, pedidas, admiteCerradaSinConteo)
    if (!escrito) return null
    const { result, filas } = escrito
    if (filas.length === 0) return { result }
    const data = filas[0]
    // 🔴 P1 (Codex, 2ª auditoría): el barrido (fase 3) repone dentro de una caja YA CERRADA y contada.
    // Sin esto el esperado subía y el `overShort` firmado se quedaba viejo: "esperado 1,100 / contado
    // 1,000 / diferencia 0". Se recalcula con la MISMA fórmula del cierre, bajo el mismo candado.
    if (!requireOpen && result.count > 0) {
      const session = await tx.cashDrawerSession.findFirst({
        where: { id: sessionId, venueId: data.venueId },
        select: {
          venueId: true,
          status: true,
          shiftId: true,
          actualAmount: true,
          overShort: true,
          startingAmount: true,
          events: { select: { type: true, amount: true } },
        },
      })
      if (session && session.status === 'CLOSED' && session.actualAmount !== null) {
        const { calculateExpectedAmount } = await import('../mobile/cash-drawer.mobile.service')
        const expected = calculateExpectedAmount({ startingAmount: session.startingAmount, events: session.events })
        // `calculateExpectedAmount` is the drawer's existing authority and returns a number. The
        // signed difference itself is calculated and rounded with Decimal, then the SAME Decimal is
        // offered to both records; no provider centavos or JS subtraction can split their values.
        const expectedDecimal = new Decimal(expected.toString())
        const overShort = new Decimal(session.actualAmount.toString()).minus(expectedDecimal).toDecimalPlaces(2)
        await tx.cashDrawerSession.updateMany({ where: { id: sessionId, venueId: session.venueId }, data: { overShort } })

        let pendingReason: LateShiftPendingReason | undefined
        let shiftDifferenceBeforePesos: string | null | undefined

        if (!session.shiftId) {
          pendingReason = 'MISSING_SHIFT_RELATION'
        } else {
          // The explicit 1:1 relation is the only authority. A clock/window inference could attach
          // yesterday's physical count to another person's shift, so a missing same-tenant row is
          // deliberately one visible pending state.
          const shift = await tx.shift.findFirst({
            where: { id: session.shiftId, venueId: session.venueId },
            select: { id: true, venueId: true, status: true, cashDeclared: true, cashDifference: true },
          })

          if (!shift) {
            pendingReason = 'SHIFT_NOT_FOUND_OR_CROSS_VENUE'
          } else if (shift.status !== 'CLOSED') {
            pendingReason = 'SHIFT_NOT_CLOSED'
          } else if (shift.cashDeclared === null) {
            pendingReason = 'SHIFT_MISSING_CASH_DECLARED'
          } else if (!new Decimal(shift.cashDeclared.toString()).equals(new Decimal(session.actualAmount.toString()))) {
            pendingReason = 'SHIFT_COUNT_MISMATCH'
          } else if (overShort.absoluteValue().greaterThan(SHIFT_CASH_DIFFERENCE_MAX)) {
            pendingReason = 'SHIFT_DIFFERENCE_OVERFLOW'
          } else {
            shiftDifferenceBeforePesos = shift.cashDifference?.toFixed(2) ?? null
            // Tenant + state + physical count + prior signed value form the CAS. If an owner edits
            // the counted shift after our read, the stale late-posting repair cannot overwrite it.
            const shifted = await tx.shift.updateMany({
              where: {
                id: shift.id,
                venueId: session.venueId,
                status: 'CLOSED',
                cashDeclared: shift.cashDeclared,
                cashDifference: shift.cashDifference,
              },
              data: { cashDifference: overShort },
            })
            if (shifted.count !== 1) pendingReason = 'SHIFT_CONCURRENT_WRITE_LOST'
          }
        }

        const audit: LateClosedDrawerAudit = {
          staffId: data.staffId && data.staffId !== 'SYSTEM' ? data.staffId : undefined,
          venueId: session.venueId,
          sessionId,
          linkedShiftId: session.shiftId,
          cause: filas.map(f => f.type).join('+'),
          localId: data.localId ?? null,
          amountPesos: filas.reduce((s, f) => s.plus(new Decimal(f.amount.toString())), new Decimal(0)).toFixed(2),
          expectedAfterPesos: expectedDecimal.toFixed(2),
          overShortBeforePesos: session.overShort?.toFixed(2) ?? null,
          overShortAfterPesos: overShort.toFixed(2),
          shiftReconciliationStatus: pendingReason ? 'PENDING' : 'APPLIED',
          ...(pendingReason ? { pendingReason } : {}),
          ...(shiftDifferenceBeforePesos !== undefined ? { shiftDifferenceBeforePesos } : {}),
        }

        return { result, audit }
      }
    }
    return { result }
  })

  if (!transactionResult) return null
  if (!transactionResult.audit) return transactionResult.result

  const audit = transactionResult.audit
  logger.info('💵 [CASH-DRAWER] Movimiento repuesto en una caja cerrada: overShort recalculado', {
    sessionId,
    expected: audit.expectedAfterPesos,
    overShort: audit.overShortAfterPesos,
  })

  if (audit.pendingReason) {
    // Stable token for alerts/searches; the structured reason says why no Shift value was invented.
    logger.error('❌ [CASH-DRAWER] LATE_SHIFT_RECONCILIATION_PENDING', {
      venueId: audit.venueId,
      sessionId: audit.sessionId,
      linkedShiftId: audit.linkedShiftId,
      reason: audit.pendingReason,
    })
  }

  // Audit attempts happen only after the money transaction commits. `logAction` is best-effort and
  // never throws, so an audit outage cannot undo a valid late event or its signed drawer repair.
  await logAction({
    staffId: audit.staffId,
    venueId: audit.venueId,
    action: 'CASH_DRAWER_ADJUSTED_AFTER_CLOSE',
    entity: 'CashDrawerSession',
    entityId: audit.sessionId,
    data: {
      cause: audit.cause,
      localId: audit.localId,
      source: 'RECONCILER',
      // Preserve the original numeric audit contract while adding explicit Decimal-safe peso
      // strings for the linked correction. Existing audit consumers keep working unchanged.
      amount: Number(audit.amountPesos),
      overShortBefore: audit.overShortBeforePesos === null ? null : Number(audit.overShortBeforePesos),
      overShortAfter: Number(audit.overShortAfterPesos),
      expectedAfter: Number(audit.expectedAfterPesos),
      amountPesos: audit.amountPesos,
      expectedAfterPesos: audit.expectedAfterPesos,
      overShortBeforePesos: audit.overShortBeforePesos,
      overShortAfterPesos: audit.overShortAfterPesos,
      linkedShiftId: audit.linkedShiftId,
      shiftReconciliationStatus: audit.shiftReconciliationStatus,
      ...(audit.pendingReason ? { shiftReconciliationPendingReason: audit.pendingReason } : {}),
    },
  })

  if (audit.shiftReconciliationStatus === 'APPLIED' && audit.linkedShiftId) {
    await logAction({
      staffId: audit.staffId,
      venueId: audit.venueId,
      action: 'SHIFT_UPDATED',
      entity: 'Shift',
      entityId: audit.linkedShiftId,
      data: {
        cause: audit.cause,
        localId: audit.localId,
        source: 'RECONCILER',
        amountPesos: audit.amountPesos,
        cashDifferenceBeforePesos: audit.shiftDifferenceBeforePesos ?? null,
        cashDifferenceAfterPesos: audit.overShortAfterPesos,
        cashDrawerSessionId: audit.sessionId,
      },
    })
  }

  return transactionResult.result
}

/**
 * `db`: dentro de una transacción que ya tiene la caja y el turno, la MISMA transacción (Codex r1 #18): pedir otra conexión del pool
 * con los candados tomados puede vencer la transacción cuando el pool está lleno.
 */
async function resolveStaffName(staffId?: string | null, db: Pick<Prisma.TransactionClient, 'staff'> = prisma): Promise<string> {
  if (!staffId) return 'Sistema'
  try {
    const staff = await db.staff.findUnique({
      where: { id: staffId },
      select: { firstName: true, lastName: true },
    })
    const name = [staff?.firstName, staff?.lastName].filter(Boolean).join(' ').trim()
    return name || 'Sistema'
  } catch {
    return 'Sistema'
  }
}

// ============================================================================
// LA RED DE SEGURIDAD: EL EFECTIVO COBRADO ANTES DE ABRIR (Task 7, hz:de3ca3e4:D1)
// ============================================================================

/**
 * 🔴 CONTRATO CON EL POS, como `DRAWER_REFUND_NOTE_PREFIX`: el corte separa por este prefijo la venta que se cobró antes de abrir la
 * caja y se sumó a la apertura del mismo día. La nota la arma SÓLO `notaAntesDeAbrir`.
 */
export const NOTA_ANTES_DE_ABRIR = 'Antes de abrir la caja · '

/** «Antes de abrir la caja · 09:11», con la hora de pared de la sucursal. */
export function notaAntesDeAbrir(hora: Date, tz: string): string {
  return `${NOTA_ANTES_DE_ABRIR}${formatInVenueTimezone(hora, isValidTimezone(tz) ? tz : DEFAULT_TIMEZONE, 'HH:mm')}`
}

/** ¿El pago es efectivo del cajón? (`paymentCountsAsDrawerCash` en SQL). Lo usan la apertura, la hoja y el «Cierre del día». */
export const SQL_ES_EFECTIVO = (alias: 'p' | 'r') =>
  Prisma.sql`(${Prisma.raw(alias)}."fundsFlow" = 'CASH_DRAWER' OR (${Prisma.raw(alias)}."fundsFlow" IS NULL AND (${Prisma.raw(alias)}.method = 'CASH' OR ${Prisma.raw(alias)}."tenderCountsAsCash" = true)))`

/**
 * Venta y devoluciones juntas (regla 2): la venta `p` tiene un reembolso en efectivo del que no sabemos de qué cajón salió: sin hora
 * (panel, MCP) o hecho en un aparato «Ninguna» (M-1, decisión: «ninguno de los dos»; si la venta entrara y el reembolso no, el esperado
 * quedaría alto por lo devuelto). Aparta la venta entera: los dos quedan en «Sin caja», donde el gerente revisa lo que el sistema no
 * puede asignar. Lo usan la apertura, la hoja y el conciliador; `decidir` dice lo mismo con `reembolsosEnEfectivo`.
 */
export const SQL_REEMBOLSO_QUE_APARTA = Prisma.sql`EXISTS (
  SELECT 1 FROM "Payment" r
  WHERE r."venueId" = p."venueId" AND r.type = 'REFUND' AND r.status = 'COMPLETED'
    AND r."processorData" ->> 'originalPaymentId' = p.id
    AND ${SQL_ES_EFECTIVO('r')}
    AND (
      (r."processorData" -> 'exchange' IS NULL AND (r."horaDelCobro" IS NULL OR r."sinCaja" = true))
      -- Codex vc-codigo-r1 #3: la diferencia en efectivo de un «Cambio» hecho con la caja cerrada salió a «sin caja»; la venta tampoco entra.
      OR (r."processorData" -> 'exchange' ->> 'role' = 'DIFFERENCE' AND EXISTS (
        SELECT 1 FROM "Exchange" x
        WHERE x."venueId" = r."venueId" AND x.id = r."processorData" -> 'exchange' ->> 'exchangeId' AND x."cashDrawerSessionId" IS NULL
      ))
    )
)`

type Db = Pick<Prisma.TransactionClient, 'venue' | 'cashRegister' | 'cashDrawerSession'>
type Sesion = { id: string; openedAt: Date; closedAt: Date | null }

/** Lo que hace falta de un pago para decidir a qué sesión va su efectivo. */
export interface PagoParaElCajon {
  venueId: string
  caja: Caja
  /** `Payment.createdAt`: cuándo LLEGÓ al servidor. La regla 1 decide por ella. */
  llegada: Date
  /** `Payment.horaDelCobro`: la hora segura del aparato (Task 3). `null` = desconocida (TPV vieja, panel, MCP, hora descartada). */
  horaDelCobro: Date | null
  marcas?: { ventaDeTurnoCerrado?: boolean; cajaDeLaVentaCerrada?: boolean; cajaDeLaVenta?: string | null }
  /**
   * Sólo un abono de «Cambio»: `undefined` = no es Cambio; id = la sesión que eligió. `null` (hecho sin caja abierta) o una sesión que el
   * servidor no conoce: como cualquier cobro (ronda 6, regla 2).
   */
  exchangeEleccion?: string | null
  /**
   * Los reembolsos en efectivo de esta venta (sin los de un Cambio). Uno sin hora (panel, MCP) o de un aparato «Ninguna» aparta la venta
   * entera (`SQL_REEMBOLSO_QUE_APARTA`).
   */
  reembolsosEnEfectivo?: Array<{ horaDelCobro: Date | null; sinCaja?: boolean }>
  /** Rappi 2b: cobró algo por cuenta de un tercero. Queda fuera de la regla 2, igual que en la apertura (I-1). */
  porCuentaDeTercero?: boolean
}

/** El inicio del día de negocio (4:00 en la zona de la sucursal) en el que cae `t`. */
const inicioDelDia = (t: Date, tz: string) => businessDayStart(t, tz)
const DIA_Y_MAS_MS = 26 * 60 * 60 * 1000

/**
 * La decisión, sin base: `sesiones` son las de la caja del pago (pueden venir de más). Regla 1: la que cubre la LLEGADA, salvo que
 * el aparato diga que cobró antes de que abriera. Regla 2: con hora conocida, la primera que abrió DESPUÉS del cobro, si el pago llegó
 * antes de que cerrara, si el cobro es del mismo día de negocio que esa apertura y posterior al último cierre de la caja.
 */
function decidir(pago: PagoParaElCajon, sesiones: Sesion[], tz: string): { sesionId: string; antesDeAbrir: boolean } | null {
  const llegada = pago.llegada.getTime()
  const hora = pago.horaDelCobro?.getTime() ?? null
  const cubre = sesiones
    .filter(s => s.openedAt.getTime() <= llegada && (s.closedAt == null || llegada <= s.closedAt.getTime()))
    .sort((a, b) => b.openedAt.getTime() - a.openedAt.getTime())[0]
  if (cubre && (hora == null || hora >= cubre.openedAt.getTime())) return { sesionId: cubre.id, antesDeAbrir: false }

  if (hora == null) return null
  if (pago.porCuentaDeTercero) return null
  if ((pago.reembolsosEnEfectivo ?? []).some(r => r.horaDelCobro == null || r.sinCaja)) return null
  const siguiente = sesiones.filter(s => s.openedAt.getTime() > hora).sort((a, b) => a.openedAt.getTime() - b.openedAt.getTime())[0]
  if (!siguiente) return null
  if (siguiente.closedAt && llegada > siguiente.closedAt.getTime()) return null
  if (hora < inicioDelDia(siguiente.openedAt, tz).getTime()) return null
  const ultimoCierre = Math.max(
    0,
    ...sesiones.filter(s => s.closedAt && s.openedAt.getTime() < siguiente.openedAt.getTime()).map(s => s.closedAt!.getTime()),
  )
  if (hora < ultimoCierre) return null
  return { sesionId: siguiente.id, antesDeAbrir: true }
}

async function zonaDe(db: Pick<Prisma.TransactionClient, 'venue'>, venueId: string): Promise<string> {
  const v = await db.venue.findUnique({ where: { id: venueId }, select: { timezone: true } })
  return v?.timezone && isValidTimezone(v.timezone) ? v.timezone : DEFAULT_TIMEZONE
}

/** `notaAntesDeAbrir` con la zona de la sucursal (la leen el conciliador y el cobro de la cola). */
export async function notaAntesDeAbrirDelNegocio(venueId: string, hora: Date, db: Pick<Prisma.TransactionClient, 'venue'> = prisma) {
  return notaAntesDeAbrir(hora, await zonaDe(db, venueId))
}

async function cajaArchivada(db: Pick<Prisma.TransactionClient, 'cashRegister'>, venueId: string, cashRegisterId: string | null) {
  if (!cashRegisterId) return false
  const caja = await db.cashRegister.findFirst({ where: { id: cashRegisterId, venueId }, select: { archivedAt: true } })
  return !caja || caja.archivedAt != null
}

/**
 * ¿A qué sesión de caja va el efectivo de este pago? `null` = a ninguna («Sin caja»). Lo usan el conciliador y el cobro de la cola del
 * POS que llega con la caja ya abierta. `antesDeAbrir` = regla 2: el movimiento lleva la nota `notaAntesDeAbrir`.
 */
export async function cajonQueAdoptaElCobro(db: Db, pago: PagoParaElCajon): Promise<{ sesionId: string; antesDeAbrir: boolean } | null> {
  if (pago.caja.tipo === 'NINGUNA') return null
  if (pago.marcas?.ventaDeTurnoCerrado || pago.marcas?.cajaDeLaVentaCerrada) return null
  if (pago.marcas?.cajaDeLaVenta) return { sesionId: pago.marcas.cajaDeLaVenta, antesDeAbrir: false }
  if (pago.exchangeEleccion) {
    const elegida = await db.cashDrawerSession.findFirst({
      where: { id: pago.exchangeEleccion, venueId: pago.venueId },
      select: { id: true },
    })
    if (elegida) return { sesionId: elegida.id, antesDeAbrir: false }
  }
  const cashRegisterId = cajaKey(pago.caja)
  const hora = pago.horaDelCobro
  const desde = new Date(Math.min(pago.llegada.getTime(), hora?.getTime() ?? Infinity) - DIA_Y_MAS_MS)
  const hasta = new Date(Math.max(pago.llegada.getTime(), (hora?.getTime() ?? 0) + DIA_Y_MAS_MS))
  const sesiones = await db.cashDrawerSession.findMany({
    where: { venueId: pago.venueId, cashRegisterId, openedAt: { lte: hasta }, OR: [{ closedAt: null }, { closedAt: { gte: desde } }] },
    select: { id: true, openedAt: true, closedAt: true },
    orderBy: { openedAt: 'asc' },
    take: 50,
  })
  const decision = decidir(pago, sesiones, await zonaDe(db, pago.venueId))
  if (decision?.antesDeAbrir && (await cajaArchivada(db, pago.venueId, cashRegisterId))) return null
  return decision
}

interface FilaAntesDeAbrir {
  id: string
  orderId: string | null
  amount: Prisma.Decimal
  tipAmount: Prisma.Decimal | null
  cashRoundingAmount: Prisma.Decimal | null
  horaDelCobro: Date
  processedById: string | null
  method: string
  fundsFlow: string | null
  tenderTypeId: string | null
  tenderCountsAsCash: boolean | null
  ventaId?: string
}

interface Ventana {
  venueId: string
  cashRegisterId: string | null
  /** La apertura (real o la de ahora, para la hoja). Se adopta lo cobrado ANTES de ella. */
  openedAt: Date
  /** Si la sesión ya cerró: sólo lo que llegó antes del cierre. */
  closedAt: Date | null
  /** max(inicio del día de negocio de la apertura, último cierre de la caja). */
  desde: Date
}

/** La ventana de la regla 2 para una apertura de la caja. `null` si la caja está archivada. */
async function ventanaAntesDeAbrir(
  db: Pick<Prisma.TransactionClient, 'venue' | 'cashRegister' | 'cashDrawerSession'>,
  s: { venueId: string; cashRegisterId: string | null; openedAt: Date; closedAt: Date | null; excepto?: string },
): Promise<Ventana | null> {
  if (await cajaArchivada(db, s.venueId, s.cashRegisterId)) return null
  const tz = await zonaDe(db, s.venueId)
  const previa = await db.cashDrawerSession.findFirst({
    where: {
      venueId: s.venueId,
      cashRegisterId: s.cashRegisterId,
      openedAt: { lt: s.openedAt },
      closedAt: { not: null },
      ...(s.excepto ? { id: { not: s.excepto } } : {}),
    },
    select: { closedAt: true },
    orderBy: { closedAt: 'desc' },
  })
  const inicio = inicioDelDia(s.openedAt, tz)
  const desde = previa?.closedAt && previa.closedAt > inicio ? previa.closedAt : inicio
  return { venueId: s.venueId, cashRegisterId: s.cashRegisterId, openedAt: s.openedAt, closedAt: s.closedAt, desde }
}

const LOTE_ANTES_DE_ABRIR = 200

/**
 * La selección de la regla 2: ventas en efectivo de ESA caja cobradas en un aparato (con hora) antes de abrir, sin su movimiento, sin
 * marcas, sin un reembolso sin hora; y sus reembolsos en efectivo de antes de abrir. Usa el índice `Payment(venueId, status, createdAt)`
 * acotado por `desde` (la llegada nunca es anterior a la hora del cobro).
 */
async function seleccionAntesDeAbrir(
  db: Pick<Prisma.TransactionClient, '$queryRaw'>,
  v: Ventana,
  despuesDe: { hora: Date; id: string } | null,
): Promise<{ ventas: FilaAntesDeAbrir[]; reembolsos: FilaAntesDeAbrir[]; siguiente: { hora: Date; id: string } | null }> {
  const ventas = await db.$queryRaw<FilaAntesDeAbrir[]>`
    SELECT p.id, p."orderId", p.amount, p."tipAmount", p."cashRoundingAmount", p."horaDelCobro", p."processedById",
           p.method, p."fundsFlow", p."tenderTypeId", p."tenderCountsAsCash"
    FROM "Payment" p
    WHERE ${sqlVentasAntesDeAbrir(v)}
      ${despuesDe ? Prisma.sql`AND (p."horaDelCobro", p.id) > (${utcTs(despuesDe.hora)}, ${despuesDe.id})` : Prisma.empty}
    ORDER BY p."horaDelCobro" ASC, p.id ASC
    LIMIT ${LOTE_ANTES_DE_ABRIR}
  `
  // El cursor sale de la última fila LEÍDA (no de las filtradas): un lote lleno de no-efectivo no puede volver a leerse para siempre.
  const ultima = ventas.length === LOTE_ANTES_DE_ABRIR ? ventas[ventas.length - 1] : null
  const siguiente = ultima ? { hora: ultima.horaDelCobro, id: ultima.id } : null
  const efectivo = ventas.filter(f => paymentCountsAsDrawerCash(f))
  if (efectivo.length === 0) return { ventas: [], reembolsos: [], siguiente }
  const reembolsos = await db.$queryRaw<FilaAntesDeAbrir[]>`
    SELECT r.id, r."orderId", r.amount, r."tipAmount", NULL::decimal AS "cashRoundingAmount", r."horaDelCobro", r."processedById",
           r.method, r."fundsFlow", r."tenderTypeId", r."tenderCountsAsCash", r."processorData" ->> 'originalPaymentId' AS "ventaId"
    FROM "Payment" r
    WHERE ${sqlReembolsosAntesDeAbrir(v, Prisma.sql`(${Prisma.join(efectivo.map(f => f.id))})`)}
    ORDER BY r."horaDelCobro" ASC, r.id ASC
    LIMIT ${efectivo.length * 20}
  `
  return { ventas: efectivo, reembolsos: reembolsos.filter(f => paymentCountsAsDrawerCash(f)), siguiente }
}

const hastaElCierre = (v: Ventana, alias: 'p' | 'r') =>
  v.closedAt ? Prisma.sql`AND ${Prisma.raw(alias)}."createdAt" <= ${utcTs(v.closedAt)}` : Prisma.empty

/**
 * EL filtro de las ventas de la regla 2 (alias `p`), uno solo para la apertura (lotes que escribe) y la hoja (un agregado, Codex
 * vc-codigo-r2 #5): las dos dicen lo mismo por construcción (D-M8).
 */
function sqlVentasAntesDeAbrir(v: Ventana): Prisma.Sql {
  return Prisma.sql`p."venueId" = ${v.venueId}
      AND p.status = 'COMPLETED'
      AND p.type NOT IN ('REFUND', 'TEST')
      AND p."sinCaja" = false
      AND p."cashRegisterId" IS NOT DISTINCT FROM ${v.cashRegisterId}
      AND p."originSystem" = 'AVOQADO'
      AND p."createdAt" >= ${utcTs(v.desde)}
      ${hastaElCierre(v, 'p')}
      AND p."horaDelCobro" >= ${utcTs(v.desde)}
      AND p."horaDelCobro" < ${utcTs(v.openedAt)}
      AND ${SQL_ES_EFECTIVO('p')}
      -- ponytail: lo cobrado por cuenta de Rappi antes de abrir queda fuera (su PAY_IN lleva el número de pedido), también en decidir y
      -- en el conciliador (I-1); si un día pasa, se agrega en los tres.
      AND COALESCE(p."thirdPartyCashAmount", 0) = 0
      AND p."posRawData" ->> 'ventaDeTurnoCerrado' IS NULL
      AND p."posRawData" ->> 'cajaDeLaVentaCerrada' IS NULL
      AND p."posRawData" ->> 'cajaDeLaVenta' IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM "CashDrawerEvent" e WHERE e."venueId" = p."venueId" AND e."localId" = ${SERVER_CASH_SALE_LOCAL_ID_PREFIX} || p.id
      )
      -- Un abono de Cambio va a la caja que eligió el Cambio. Ronda 6 (regla 2): hecho sin caja abierta (o con una que el servidor no
      -- conoce), como cualquier cobro: lo adopta la que abre después el mismo día.
      AND NOT EXISTS (
        SELECT 1 FROM "Exchange" x
        WHERE x."venueId" = p."venueId" AND x."newOrderId" = p."orderId" AND ((x.result->'paymentIds') ? p.id)
          AND EXISTS (SELECT 1 FROM "CashDrawerSession" s WHERE s.id = x."cashDrawerSessionId" AND s."venueId" = p."venueId")
      )
      -- Venta y devoluciones juntas: un reembolso en efectivo sin hora o de un aparato «Ninguna» deja la venta entera en «Sin caja».
      AND NOT ${SQL_REEMBOLSO_QUE_APARTA}`
}

/** EL filtro de sus reembolsos (alias `r`), de las ventas `ventas` (una lista o una subconsulta de ids). */
function sqlReembolsosAntesDeAbrir(v: Ventana, ventas: Prisma.Sql): Prisma.Sql {
  return Prisma.sql`r."venueId" = ${v.venueId}
      AND r.type = 'REFUND'
      AND r.status = 'COMPLETED'
      AND r."sinCaja" = false
      AND r."createdAt" >= ${utcTs(v.desde)}
      ${hastaElCierre(v, 'r')}
      AND r."processorData" ->> 'originalPaymentId' IN ${ventas}
      AND r."processorData" -> 'exchange' IS NULL
      AND r."horaDelCobro" < ${utcTs(v.openedAt)}
      AND ${SQL_ES_EFECTIVO('r')}
      AND NOT EXISTS (
        SELECT 1 FROM "CashDrawerEvent" e WHERE e."venueId" = r."venueId" AND e."localId" = ${SERVER_REFUND_LOCAL_ID_PREFIX} || r.id
      )`
}

const totalDeLaVenta = (f: FilaAntesDeAbrir) => {
  const venta = new Decimal(String(f.amount ?? 0)).plus(new Decimal(String(f.tipAmount ?? 0)))
  const pedido = new Decimal(String(f.cashRoundingAmount ?? 0))
  const ajuste = venta.plus(pedido).isNegative() ? venta.negated() : pedido
  return { total: venta.plus(ajuste), ajuste }
}
const totalDelReembolso = (f: FilaAntesDeAbrir) => new Decimal(String(f.amount ?? 0)).plus(new Decimal(String(f.tipAmount ?? 0))).abs()

/**
 * Regla 2 dentro de la transacción de quien abre o cierra, con la sesión ya bajo `FOR UPDATE` (o recién creada): anota en ESA sesión lo
 * cobrado antes de abrir (y sus reembolsos), con su nota. Idempotente por la llave del movimiento. Devuelve cuántos movimientos escribió.
 * ponytail: lotes de 200 dentro de la MISMA transacción; pasar a varias transacciones si un día de una caja pasa de miles de cobros
 * antes de abrir.
 */
export async function adoptarLoDeAntesDeAbrir(
  tx: Prisma.TransactionClient,
  sesion: { id: string; venueId: string; cashRegisterId: string | null; openedAt: Date },
): Promise<number> {
  const v = await ventanaAntesDeAbrir(tx, { ...sesion, closedAt: null, excepto: sesion.id })
  if (!v) return 0
  const tz = await zonaDe(tx, sesion.venueId)
  const nombres = new Map<string, string>()
  const nombre = async (staffId: string | null) => {
    const k = staffId ?? ''
    if (!nombres.has(k)) nombres.set(k, await resolveStaffName(staffId, tx))
    return nombres.get(k)!
  }
  let escritos = 0
  let despuesDe: { hora: Date; id: string } | null = null
  for (;;) {
    const lote = await seleccionAntesDeAbrir(tx, v, despuesDe)
    const filas: Prisma.CashDrawerEventCreateManyInput[] = []
    for (const f of lote.ventas) {
      const { total, ajuste } = totalDeLaVenta(f)
      if (total.lessThanOrEqualTo(0)) continue
      filas.push({
        sessionId: sesion.id,
        venueId: sesion.venueId,
        type: 'CASH_SALE',
        amount: total,
        cashRoundingAmount: ajuste,
        staffId: f.processedById || 'SYSTEM',
        staffName: await nombre(f.processedById),
        orderId: f.orderId,
        note: notaAntesDeAbrir(f.horaDelCobro, tz),
        localId: cashSaleDrawerLocalId(f.id),
      })
    }
    for (const f of lote.reembolsos) {
      filas.push({
        sessionId: sesion.id,
        venueId: sesion.venueId,
        type: 'PAY_OUT',
        amount: totalDelReembolso(f),
        staffId: f.processedById || 'SYSTEM',
        staffName: await nombre(f.processedById),
        orderId: f.orderId,
        note: DRAWER_REFUND_NOTE_PREFIX,
        localId: cashRefundDrawerLocalId(f.id),
      })
    }
    if (filas.length > 0) escritos += (await tx.cashDrawerEvent.createMany({ data: filas, skipDuplicates: true })).count
    if (!lote.siguiente) break
    despuesDe = lote.siguiente
  }
  if (escritos > 0) {
    logger.info('💵 [CASH-DRAWER] Efectivo cobrado antes de abrir sumado a la caja', {
      venueId: sesion.venueId,
      sessionId: sesion.id,
      escritos,
    })
  }
  return escritos
}

/**
 * Lo que `adoptarLoDeAntesDeAbrir` anotaría, sin escribir (D-M8: la hoja «Antes de abrir» y la apertura dicen lo mismo). Con una sesión,
 * la suya; con una caja, una apertura AHORA (con la caja ya abierta, `null`). `null` = nada. `cents` = ventas − reembolsos;
 * `desde` = la hora del primer cobro.
 */
export async function efectivoAntesDeAbrir(
  db: Pick<Prisma.TransactionClient, 'venue' | 'cashRegister' | 'cashDrawerSession' | '$queryRaw'>,
  sesionOCaja:
    | { venueId: string; sesion: { id: string; cashRegisterId: string | null; openedAt: Date; closedAt?: Date | null } }
    | { venueId: string; caja: Caja; ahora?: Date },
): Promise<{ cents: number; desde: Date } | null> {
  let s: { venueId: string; cashRegisterId: string | null; openedAt: Date; closedAt: Date | null; excepto?: string }
  if ('sesion' in sesionOCaja) {
    const { sesion } = sesionOCaja
    s = {
      venueId: sesionOCaja.venueId,
      cashRegisterId: sesion.cashRegisterId,
      openedAt: sesion.openedAt,
      closedAt: sesion.closedAt ?? null,
      excepto: sesion.id,
    }
  } else {
    if (sesionOCaja.caja.tipo === 'NINGUNA') return null
    const abierta = await db.cashDrawerSession.findFirst({
      where: sesionAbiertaWhere(sesionOCaja.venueId, sesionOCaja.caja),
      select: { id: true },
    })
    // Codex vc-codigo-r1 #10: la hoja es de ANTES de abrir. Con la caja abierta (casi todo el día, también para las apps viejas que
    // llaman `/current` sin leer este campo) no se recorre nada: lo que llegue tarde lo anotan el conciliador o el barrido del cierre.
    if (abierta) return null
    s = {
      venueId: sesionOCaja.venueId,
      cashRegisterId: cajaKey(sesionOCaja.caja),
      openedAt: sesionOCaja.ahora ?? new Date(),
      closedAt: null,
    }
  }
  const v = await ventanaAntesDeAbrir(db, s)
  if (!v) return null
  // Codex vc-codigo-r2 #5: UN agregado en la base con la MISMA selección que la apertura (`sqlVentasAntesDeAbrir` /
  // `sqlReembolsosAntesDeAbrir`), en vez de recorrer los lotes de 200 uno tras otro: `/current` lo pide con la caja cerrada, también el
  // de las apps viejas que no leen el campo. El total de cada venta es el de `totalDeLaVenta` (venta + propina + redondeo, en 0 si el
  // recorte lo deja negativo; sólo cuentan las de total > 0 y la primera hora sale de ellas); los reembolsos son los de TODAS esas
  // ventas en efectivo, como en los lotes. Sin el tope de 20 reembolsos por venta de los lotes (nunca se acerca).
  const [fila] = await db.$queryRaw<
    Array<{ ventas: Prisma.Decimal | string | null; reembolsos: Prisma.Decimal | string | null; desde: Date | null }>
  >`
    WITH ventas AS (
      SELECT p.id, p."horaDelCobro",
             GREATEST(p.amount + COALESCE(p."tipAmount", 0) + COALESCE(p."cashRoundingAmount", 0), 0) AS total
      FROM "Payment" p
      WHERE ${sqlVentasAntesDeAbrir(v)}
    )
    SELECT (SELECT SUM(total) FROM ventas WHERE total > 0) AS ventas,
           (SELECT MIN("horaDelCobro") FROM ventas WHERE total > 0) AS desde,
           (SELECT SUM(ABS(r.amount + COALESCE(r."tipAmount", 0))) FROM "Payment" r
             WHERE ${sqlReembolsosAntesDeAbrir(v, Prisma.sql`(SELECT id FROM ventas)`)}) AS reembolsos
  `
  if (!fila?.desde) return null
  const aCentavos = (x: Prisma.Decimal | string | null) => new Decimal(String(x ?? 0)).times(100).round().toNumber()
  return { cents: aCentavos(fila.ventas) - aCentavos(fila.reembolsos), desde: new Date(fila.desde) }
}

/**
 * El barrido antes de cada firma (vc-r3 #2): dentro de la transacción del cierre, `SELECT … FOR UPDATE` de la sesión ABIERTA (patrón
 * de `cajaAbiertaBloqueadaEnTx`) → regla 2 → y después el CAS de quien cierra. Así «Debe haber» ya incluye lo cobrado antes de abrir.
 * Si la sesión ya no está abierta no hace nada: el CAS de quien cierra pierde igual, y como es la misma transacción no queda nada
 * escrito por el perdedor.
 */
export async function adoptarAntesDeFirmar(tx: Prisma.TransactionClient, venueId: string, sessionId: string): Promise<number> {
  const [sesion] = await tx.$queryRaw<Array<{ id: string; cashRegisterId: string | null; openedAt: Date; createdAt: Date }>>`
    SELECT id, "cashRegisterId", "openedAt", "createdAt" FROM "CashDrawerSession"
    WHERE id = ${sessionId} AND "venueId" = ${venueId} AND status = 'OPEN'
    FOR UPDATE`
  if (!sesion) return 0
  const deAntes = await adoptarLoDeAntesDeAbrir(tx, {
    id: sesion.id,
    venueId,
    cashRegisterId: sesion.cashRegisterId,
    openedAt: sesion.openedAt,
  })
  return deAntes + (await adoptarLoGuardadoParaLaGaveta(tx, venueId, sesion))
}

/**
 * hz:de3ca3e4:D1 (Codex a-plan r5 #1): el cobro ya guardado PARA esta gaveta (marca `cajaDeLaVenta`, por su id o por la llave de su
 * apertura) cuyo movimiento todavía no se anotó (el proceso lo anota justo después de guardar, o murió). Bajo el candado de quien
 * cierra, entra ANTES de firmar: así «Debe haber» ya lo trae, y el barrido no cambia después un corte firmado. Idempotente por la llave
 * del movimiento (el que lo anota después choca con el índice único). Lo apartado (turno o caja cerrados) no entra.
 * ponytail: un lote de 200 por cierre; el resto lo repone el barrido, como hoy.
 */
async function adoptarLoGuardadoParaLaGaveta(
  tx: Prisma.TransactionClient,
  venueId: string,
  sesion: { id: string; openedAt: Date; createdAt: Date },
): Promise<number> {
  // Codex a-codigo-r1 #1: también el cobro con efectivo por cuenta de un tercero (Rappi 2b), con sus DOS filas, como las escribe el cobro.
  const filas = await tx.$queryRaw<Array<FilaAntesDeAbrir & { thirdPartyCashAmount: Prisma.Decimal | null; orderNumber: string | null }>>`
    SELECT p.id, p."orderId", p.amount, p."tipAmount", p."cashRoundingAmount", p."horaDelCobro", p."processedById",
           p.method, p."fundsFlow", p."tenderTypeId", p."tenderCountsAsCash", p."thirdPartyCashAmount", o."orderNumber"
    FROM "Payment" p
    LEFT JOIN "Order" o ON o.id = p."orderId" AND o."venueId" = p."venueId"
    WHERE p."venueId" = ${venueId}
      -- El cobro nace después de su gaveta: acota la lectura al índice (venueId, createdAt).
      AND p."createdAt" >= ${utcTs(sesion.createdAt)}
      AND p."posRawData" ->> 'cajaDeLaVenta' = ${sesion.id}
      AND p.status = 'COMPLETED'
      AND p.type NOT IN ('REFUND', 'TEST')
      AND p."originSystem" = 'AVOQADO'
      AND ${SQL_ES_EFECTIVO('p')}
      AND p."posRawData" ->> 'ventaDeTurnoCerrado' IS NULL
      AND p."posRawData" ->> 'cajaDeLaVentaCerrada' IS NULL
      -- El cobro escribe sus dos filas en UNA transacción: con cualquiera de las dos, ya se anotó.
      AND NOT EXISTS (
        SELECT 1 FROM "CashDrawerEvent" e
        WHERE e."venueId" = p."venueId"
          AND e."localId" IN (${SERVER_CASH_SALE_LOCAL_ID_PREFIX} || p.id, ${SERVER_THIRD_PARTY_LOCAL_ID_PREFIX} || p.id)
      )
    ORDER BY p."createdAt" ASC, p.id ASC
    LIMIT ${LOTE_ANTES_DE_ABRIR}
  `
  const efectivo = filas.filter(f => paymentCountsAsDrawerCash(f))
  if (efectivo.length === 0) return 0
  const tz = await zonaDe(tx, venueId)
  const data: Prisma.CashDrawerEventCreateManyInput[] = []
  for (const f of efectivo) {
    const { total, ajuste } = totalDeLaVenta(f)
    const terceros = new Decimal(String(f.thirdPartyCashAmount ?? 0))
    if (total.lessThanOrEqualTo(0) && !terceros.greaterThan(0)) continue
    const staffId = f.processedById || 'SYSTEM'
    const staffName = await resolveStaffName(f.processedById, tx)
    if (terceros.greaterThan(0)) {
      data.push({
        sessionId: sesion.id,
        venueId,
        type: 'PAY_IN',
        amount: terceros,
        staffId,
        staffName,
        orderId: f.orderId,
        note: notaDeCobroPorCuentaDeRappi(f.orderNumber),
        localId: cashThirdPartyDrawerLocalId(f.id),
      })
    }
    if (total.greaterThan(0)) {
      data.push({
        sessionId: sesion.id,
        venueId,
        type: 'CASH_SALE',
        amount: total,
        cashRoundingAmount: ajuste,
        staffId,
        staffName,
        orderId: f.orderId,
        // Lo cobrado antes de abrir lleva su nota, como en la regla 2 (contrato con el POS).
        note: f.horaDelCobro && f.horaDelCobro < sesion.openedAt ? notaAntesDeAbrir(f.horaDelCobro, tz) : null,
        localId: cashSaleDrawerLocalId(f.id),
      })
    }
  }
  if (data.length === 0) return 0
  const { count } = await tx.cashDrawerEvent.createMany({ data, skipDuplicates: true })
  if (count > 0)
    logger.info('💵 [CASH-DRAWER] Cobro ya guardado para la caja anotado antes de firmar', { venueId, sessionId: sesion.id, count })
  return count
}
