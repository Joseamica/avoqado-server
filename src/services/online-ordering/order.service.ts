// src/services/online-ordering/order.service.ts
import {
  ContratoDePrecio,
  KitchenStatus,
  NotificationChannel,
  NotificationPriority,
  NotificationType,
  OnlineOrderChargeStatus,
  OnlineOrderPaymentMode,
  OnlineOrderStatus,
  OrderSource,
  OrderStatus,
  OrderType,
  OriginSystem,
  PaymentStatus,
  Prisma,
  type OnlineOrderRejectReason,
} from '@prisma/client'
import { createHash } from 'node:crypto'
import logger from '@/config/logger'
import prisma from '@/utils/prismaClient'
import { withDeadlockRetry } from '@/utils/serializableRetry'
import { ORDER_LOCK_WAIT_BUDGET } from '@/services/shared/paymentShiftClaim'
import AppError, { BadRequestError, ConflictError, UnauthorizedError } from '@/errors/AppError'
import { socketManager } from '@/communication/sockets/managers/socketManager'
import { SocketEventType } from '@/communication/sockets/types'
import { canonicalPhoneE164, phonesMatch } from '@/utils/phone'
import { ponerNombreSiFalta } from '@/services/customer/customerName'
import {
  ACCEPT_TIMEOUT_MINUTES,
  FOLIO_TIMEOUT_MINUTES,
  MAX_PENDING_PER_PHONE,
  MAX_PENDING_PER_VENUE,
  MAX_UNPAID_FOLIOS_PER_VENUE,
  OPEN_ORDER_STATUSES,
  SALIDA_VIGENCIA_HORAS,
  awaitingAcceptanceWhere,
  cargoDeNadie,
  liveCardDraftsWhere,
  unpaidFoliosWhere,
} from './constants'
import { closesAt, isWithinHours } from './hours'
import type { AcceptingState, OnlineOrderingConfig, Reloj } from './types'
import { admisionAlLlegar, estadoAlEscribir, mismaVentana, type AdmisionAlLlegar } from './alLlegar/admision'
import { decisionDeLaLlave } from './alLlegar/decisionDeLaLlave'
import {
  escribirGuardadoEnTx,
  enQueVa,
  guardadoComoResultado,
  guardadoDeLaLlave,
  type GuardadoCreado,
  type PedidoGuardadoRequest,
} from './alLlegar/guardado.service'
import { exigirLugarAlLlegar } from './alLlegar/tope'
import { guardadoVivoWhere } from './alLlegar/vivo'
import { admitirSalida, leerSuSalida, rechazoDeSalida, siYaPidio } from './salida/oferta'
import { paraElla } from './salida/enEspera'
import { plazosDeFolios, plazosDeSalida, salidaALaVista, valeHastaDeHoy, type SalidaALaVista } from './salida/proyeccion'
import type { SalidaDeReserva } from './salida/salidaDeLaReserva'
import { esperasDeSalida } from './salida/tocaPreparar'
import { tomarReservaDeHoy } from '@/services/reservation/createOrderFromReservation'
import { CUENTA_SALDADA, FOLIO_CERRADO, MAX_GERENTES_AVISADOS, ROLES_QUE_RECIBEN_EL_AVISO } from '@/services/shared/cuentaCancelada'
import { esVentaCerrada } from '@/services/shared/orderBalance'
import { generateOrderNumber } from './orderNumber'
import { getAcceptingStatus } from './presence.service'
import { buildVenueContact, getSettings, type VenueContact } from './settings.service'
import {
  cubrir,
  loQueVio,
  quoteCart,
  toPublicQuote,
  type CartItemInput,
  type PricedLine,
  type PricedPackLine,
  type QuoteResult,
} from './quote.service'
import type { CreditPackSnapshot } from '@/services/shared/creditPacksOnPaidOrder'
import { errorDePaquete, textoDePaquete } from '@/services/creditPacks/erroresDelPaquete'
import { gastarPaqueteEnTx, partesDelRenglon, PaqueteNoAlcanza, type RenglonPorCubrir } from '@/services/credits/paqueteDelPedido'
import { traePaquete, versionDelPaquete } from './paqueteDeLaTienda'
import { generateTrackingToken } from './trackingToken'
import { CAPTURED_OUTSIDE, confirmCardAuthorization } from './card/confirm.service'
import { chargeMerchant, cardOnlineAvailable } from './card/merchant'
import {
  DEVOLUCIONES_PUBLICAS,
  ESTADO_PUBLICO_SELECT,
  PUBLIC_CARD_STATUS,
  devolucionPublica,
  estadoPublicoDeAlLlegar,
  sigueEnEspera,
  type AlLlegarPublico,
  type DevolucionPublica,
  type PublicCardStatus,
} from './card/estadoPublico'
export type { DevolucionPublica, PublicCardStatus }
import { getProvider } from '@/services/payments/provider-registry'
import { nombreParaElCliente } from '@/services/shared/ticketTotals'
import type { TxConReintento } from '@/utils/serializableRetry'
import type { LogActionParams } from '@/services/dashboard/activity-log.service'
import { validateCouponCode } from '@/services/dashboard/coupon.dashboard.service'
import {
  BENEFIT_UNAVAILABLE,
  aplicarBeneficiosEnTx,
  cotizarConBeneficios,
  type BeneficioElegido,
  type EleccionDeBeneficios,
} from './beneficios.service'
import { cerrarFolioEnCeroEnTx, prepararCierreEnCero, trasCerrarFolioEnCero, type CierreEnCero } from './folios.service'
import { despertarPasesTrasCommit } from './cortesiaDeFolio'
import { PRECIO_CAMBIO_AL_CONFIRMAR } from './card/confirm.service'
import {
  BENEFICIOS_SELECT,
  CLIENTA_ID_SELECT,
  HORA_DEL_PAGO_SELECT,
  beneficioRegresado,
  beneficiosDeLaCuenta,
  clientaIdDeLaCuenta,
  horaDelPago,
  lealtadDeLaCuenta,
  type LealtadDeLaCuenta,
} from './beneficiosDeLaCuenta'

/** S11 (E4): una elección sin nada que usar es «sin beneficios» (así la huella de hoy no cambia); el cupón, recortado y en mayúsculas. */
export function eleccionNormalizada(e: EleccionDeBeneficios | null | undefined): EleccionDeBeneficios | null {
  const cupon = e?.cupon?.trim().toUpperCase() || undefined
  const n: EleccionDeBeneficios = {
    ...(e?.premioId ? { premioId: e.premioId } : {}),
    ...(e?.puntos ? { puntos: e.puntos } : {}),
    ...(cupon ? { cupon } : {}),
  }
  return Object.keys(n).length ? n : null
}

/**
 * S11 (R1'): la decisión de PRECIO (`PRICE_CHANGED`) es UNA por negocio y llave, la misma para toda identidad y medio de pago: la leen
 * pagar al recoger y el borrador de tarjeta antes de crear nada. Pedir sin caja prendida (plan 2, tarea 0): la misma fila guarda
 * también el rechazo definitivo del borrador de tarjeta por tienda que ya no recibe así (`MODALIDAD_CAMBIO`, `ORDERING_*`). El nombre
 * y el sufijo `#precio` se quedan (las filas guardadas se buscan por él). Los prefijos no chocan con las decisiones por identidad de
 * hoy (`rejectionKey`): ningún staff se llama `llave` y el endpoint lleva su sufijo.
 */
export const decisionDePrecio = (venueId: string, idempotencyKey: string) => ({
  organizationId: `venue:${venueId}`,
  actorStaffId: 'llave',
  endpoint: 'POST /public/ordering/orders#precio',
  idempotencyKey,
})

const conflictoDeLlave = () =>
  final(new ConflictError('Esa llave ya se usó para otro pedido. Vuelve a armar tu pedido.', 'IDEMPOTENCY_KEY_CONFLICT'))

/** El error que se guardó como decisión de una llave, tal cual. */
export const errorDeLaDecision = (fila: { responseStatus: number; responseBody: Prisma.JsonValue }) => {
  const body = fila.responseBody as { code?: string; message: string; details?: unknown }
  return final(new AppError(body.message, fila.responseStatus, true, body.code, body.details))
}

/**
 * S11 (R1'): bajo el candado de la llave. La misma solicitud recibe la decisión guardada (el `PRICE_CHANGED`, o el `MODALIDAD_CAMBIO` /
 * `ORDERING_*` del borrador de tarjeta); otra huella con esa llave choca.
 */
export async function leerDecisionDePrecio(tx: Prisma.TransactionClient, venueId: string, idempotencyKey: string, requestHash: string) {
  const fila = await tx.idempotencyRequest.findUnique({
    where: { organizationId_actorStaffId_endpoint_idempotencyKey: decisionDePrecio(venueId, idempotencyKey) },
  })
  if (!fila) return
  if (fila.requestHash !== requestHash) throw conflictoDeLlave()
  throw errorDeLaDecision(fila)
}

/**
 * S11 (R1'): guarda el `PRICE_CHANGED` (y, del borrador de tarjeta, el `MODALIDAD_CAMBIO` o el `ORDERING_*`) como LA decisión de la
 * llave, en la transacción que confirma, bajo el candado de la llave.
 */
export async function guardarDecisionDePrecio(
  tx: Prisma.TransactionClient,
  d: { venueId: string; idempotencyKey: string; requestHash: string; error: AppError; now: Date },
) {
  await tx.idempotencyRequest.create({
    data: {
      ...decisionDePrecio(d.venueId, d.idempotencyKey),
      requestHash: d.requestHash,
      responseStatus: d.error.statusCode,
      responseBody: JSON.parse(JSON.stringify({ code: d.error.code, message: d.error.message, details: d.error.details })),
      expiresAt: new Date(d.now.getTime() + 24 * 3600_000),
    },
  })
  return final(d.error)
}

/** S11 (P2-4): la sesión se cerró entre cotizar y pedir y la solicitud trae beneficios: el precio sin ellos. */
export const sinSesion = (quote: QuoteResult) =>
  new ConflictError('Tu sesión se cerró: entra otra vez para usar tus beneficios, o confirma el precio sin ellos.', 'PRICE_CHANGED', {
    quote: toPublicQuote(quote),
    motivo: 'SIN_SESION',
  })

/**
 * S11: lo que se decide DESPUÉS de escribir la cuenta y aplicar los beneficios (el total estricto mayor que lo que vio, o pagar al
 * recoger en una tienda de sólo tarjeta con total positivo). Se lanza para revertir el intento entero, y se guarda después.
 */
class RechazoTrasElCanje extends Error {
  constructor(readonly rechazo: AppError | null) {
    super('rechazo tras el canje')
  }
}

/** Una fila de bitácora del canje (R7), como la escribiría `logAction`, pero con el `tx` del folio. */
const filaDeBitacora = (a: LogActionParams): Prisma.ActivityLogCreateManyInput => ({
  staffId: a.staffId ?? null,
  venueId: a.venueId ?? null,
  action: a.action,
  entity: a.entity ?? null,
  entityId: a.entityId ?? null,
  data: a.data,
})

export interface CreateOnlineOrderInput {
  venueId: string
  idempotencyKey: string
  items: CartItemInput[]
  paymentMode: 'PAY_AT_PICKUP'
  /** R5: el total que el comensal vio y confirmó, en pesos con 2 decimales («206.00»). */
  expectedTotal: string
  /** T7: en «Nadie» basta el nombre; el teléfono sólo cuenta si es el que probó la sesión (pestaña vieja o «Mi equipo»). */
  customer: { name: string; phone?: string | null; email?: string | null }
  /** De la sesión de cliente (`req.customerAuth`, por `clientaDeLaSesion.ts`), nunca del cuerpo. */
  customerId: string | null
  /** S11 (P2-4): lo que la clienta eligió usar (premio, puntos, cupón). Sólo cuenta con sesión; sin ella es `PRICE_CHANGED` (P2-4). */
  beneficios?: EleccionDeBeneficios | null
  /** R6/H1: el teléfono que probó el OTP de WhatsApp (reclamo `verifiedPhone` del token de PEDIDOS, tarea 7b). */
  verifiedPhone: string | null
  /** Tienda híbrida: por dónde llegó la clienta (`?canal=qr` del QR de «Compartir tu tienda»), sólo para medir. */
  channel?: 'QR' | 'LINK' | null
  note?: string | null
  whatsappConsent?: boolean
  /**
   * Pedir sin caja prendida (§3.3): lo que la tienda le enseñó a la clienta. `AL_LLEGAR` guarda el pedido con la MISMA ventana que vio
   * (`abrimosVisto`, `valeHastaVisto`); `AHORA`, el pedido de hoy. Sin el campo (tienda vieja), como hoy y con la misma huella.
   */
  modalidad?: 'AL_LLEGAR' | 'AHORA'
  abrimosVisto?: string | null
  valeHastaVisto?: string
  /**
   * Shake al salir (hz:a5bfc2b4:D1): un guardado para cuando termine su clase. El código de su reserva y la salida que la tienda le enseñó
   * (ISO). Sólo con `AL_LLEGAR`; sin él, todo como hoy.
   */
  salidaCodigo?: string | null
  salidaVista?: string
  /** Una hora fija (pruebas). Sin ella se lee `reloj` (o el del sistema): al empezar, y otra vez justo antes de escribir (R52). */
  now?: Date
  reloj?: Reloj
}

export interface CreateOnlineOrderOptions {
  /**
   * P1-06: lo que sólo un pedido NUEVO exige (negocio operativo, plan). Corre ANTES de mirar si la tienda abre y fuera de toda
   * transacción (Codex r4); su rechazo se decide después de buscar la repetición: un reintento de un pedido ya creado recibe SU
   * pedido aunque el plan haya vencido o el negocio ya no opere.
   * OBLIGATORIO: ningún llamador crea un pedido sin decir cómo se revisan plan y negocio.
   */
  assertCanCreate: () => Promise<void>
}

export interface CreateOnlineOrderResult {
  orderId: string
  onlineOrderId: string
  trackingToken: string
  status: OnlineOrderStatus
  orderNumber: string
  total: string
  acceptDeadlineAt: string
  replay: boolean
  /** hz:be9ff982:D1: sólo al repetir uno pagado con tarjeta que espera a que llegue, como en el seguimiento. Opcional. */
  alLlegar?: AlLlegarPublico
}

/**
 * A1 (P1-01): huella de la solicitud normalizada. La repetición idempotente la compara en vez del total de la cuenta (la caja
 * puede cambiarlo) y del cliente solo (otro carrito del mismo total pasaría). Renglones en el orden recibido; las opciones de
 * cada renglón ordenadas por id (sin cantidad = 1); nota recortada; nombre y teléfono tal como se guardan en la cuenta.
 * S11 (E4): la elección de beneficios entra sólo si trae algo (normalizada, al final): una huella sin beneficios es la de hoy.
 * Paquete en el folio (hz:433063d4:D18): un renglón de paquete agrega al final su `creditPackId` y la versión que la clienta confirmó; sin
 * paquetes, la huella es la de hoy, byte por byte (`huellaSinPaquetes.test.ts`).
 * Créditos en el carrito (hz:a5bfc2b4:D1): cuántas unidades vio pagadas con su paquete, sólo si alguna; `aparte` no entra (sólo sirve para
 * la cotización de un 409): la huella de un cuerpo sin esos campos es la de siempre.
 * Shake al salir (hz:a5bfc2b4:D1): el código de la reserva, TAL COMO LO MANDÓ la tienda, al final y sólo si viene. Nunca la reserva a la que
 * lleva hoy ni la salida que vio: las dos cambian, y el reintento de un pedido ya hecho dejaría de ser el suyo.
 */
export function onlineOrderRequestHash(r: {
  venueId: string
  customerId: string
  paymentMode: string
  expectedTotal: string | Prisma.Decimal
  items: CartItemInput[]
  customerName: string
  customerPhone: string
  beneficios?: EleccionDeBeneficios | null
  salidaCodigo?: string | null
}): string {
  const beneficios = eleccionNormalizada(r.beneficios)
  const normalized = {
    venueId: r.venueId,
    customerId: r.customerId,
    paymentMode: r.paymentMode,
    expectedTotal: new Prisma.Decimal(r.expectedTotal).toFixed(2),
    items: r.items.map(i => ({
      productId: i.productId,
      quantity: i.quantity,
      note: i.note?.trim() || null,
      modifiers: (i.modifiers ?? [])
        .map(m => ({ modifierId: m.modifierId, quantity: m.quantity ?? 1 }))
        .sort((a, b) => (a.modifierId === b.modifierId ? a.quantity - b.quantity : a.modifierId < b.modifierId ? -1 : 1)),
      ...(i.creditPackId ? { creditPackId: i.creditPackId, packVersion: i.packVersion } : {}),
      ...(i.conPaquete ? { conPaquete: i.conPaquete } : {}),
    })),
    customer: { name: r.customerName, phone: r.customerPhone },
    ...(beneficios ? { beneficios } : {}),
    ...(r.salidaCodigo ? { salidaCodigo: r.salidaCodigo } : {}),
  }
  return createHash('sha256').update(JSON.stringify(normalized)).digest('hex')
}

/**
 * Pedido ya creado con esta llave. Lo decide SÓLO la huella (M-3/A1): se repite si es la MISMA solicitud; con otro carrito o total
 * la llave choca (el comensal creería que pidió lo nuevo). R8: la huella guarda la identidad con la que NACIÓ el pedido, así que
 * otro cliente también choca. T7 (codex-plan-r6 #2): no se compara `Order.customerId`, que la caja cambia al ligar un cliente
 * (`order.mobile.service.ts`); el reintento de un folio anónimo ya cobrado recibe SU folio. Sin huella guardada, también choca.
 */
async function findReplay(
  db: Prisma.TransactionClient,
  venueId: string,
  externalId: string,
  requestHash: string,
): Promise<CreateOnlineOrderResult | null> {
  const existing = await db.order.findUnique({
    where: { venueId_externalId: { venueId, externalId } },
    select: {
      id: true,
      orderNumber: true,
      total: true,
      onlineOrder: { select: { ...ESTADO_PUBLICO_SELECT, id: true, trackingToken: true, acceptDeadlineAt: true, requestHash: true } },
    },
  })
  if (!existing?.onlineOrder) return null
  if (existing.onlineOrder.requestHash !== requestHash) {
    throw final(
      new ConflictError(
        'Ya hiciste un pedido distinto con esta misma solicitud. Recarga la página para empezar uno nuevo.',
        'IDEMPOTENCY_KEY_CONFLICT',
      ),
    )
  }
  return {
    orderId: existing.id,
    onlineOrderId: existing.onlineOrder.id,
    trackingToken: existing.onlineOrder.trackingToken,
    ...estadoPublicoDeAlLlegar(existing.onlineOrder, new Date()),
    orderNumber: existing.orderNumber,
    total: new Prisma.Decimal(existing.total).toFixed(2),
    acceptDeadlineAt: existing.onlineOrder.acceptDeadlineAt.toISOString(),
    replay: true,
  }
}

/** R4: la admisión de pedidos de un negocio se serializa con este candado consultivo de Postgres (sin Redis). */
export function lockAdmission(tx: Prisma.TransactionClient, venueId: string) {
  return tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'online-order-admission:' + venueId}))`
}

/**
 * Codex r2: un solo envío de esta llave a la vez mientras DECIDE (repetición, rechazo guardado, topes y creación). Un reintento
 * espera a que el envío vivo termine: si creó, recibe su pedido. Siempre ANTES del candado del negocio (sin abrazo mortal).
 */
export function lockKey(tx: Prisma.TransactionClient, venueId: string, externalId: string) {
  return tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'online-order-key:' + venueId + ':' + externalId}))`
}

/**
 * Codex r3: la primera DECISIÓN sobre una llave es durable (como Stripe, que también guarda el resultado de un error). Sin
 * migración, en la tabla genérica `IdempotencyRequest` (custodia de SIMs y comandos de la TPV): los prefijos `venue:` y
 * `customer:` nunca chocan con sus ids de organización y de staff. ponytail: SIN purga. Desde R85 cada POST anónimo distinto en
 * «Mi equipo» también deja una fila (acotado por el limitador por IP, no por volumen): la tabla crece sin tope hasta que alguien
 * barra por `expiresAt` (ya indexado); ver `docs/audit/deuda-encontrada.md` (2026-11-06, IdempotencyRequest).
 */
export const rejectionKey = (venueId: string, customerId: string | null, idempotencyKey: string) => ({
  organizationId: `venue:${venueId}`,
  // T7: el folio anónimo de «Nadie» no tiene cliente: la llave misma (`anon:` nunca choca con `customer:<id>`).
  actorStaffId: customerId ? `customer:${customerId}` : `anon:${idempotencyKey}`,
  endpoint: 'POST /public/ordering/orders',
  idempotencyKey,
})

/**
 * El rechazo que la tienda da por definitivo y con el que suelta la llave: todo 4xx salvo 401, 408 y 429 (`isDefinitive`). Shake al salir
 * (hz:a5bfc2b4:D1): «esa reserva no es tuya» tampoco decide la llave (nada de una reserva ajena queda guardado).
 */
export const isDefinitiveRejection = (error: unknown): error is AppError =>
  error instanceof AppError &&
  error.statusCode >= 400 &&
  error.statusCode < 500 &&
  ![401, 408, 429].includes(error.statusCode) &&
  error.code !== 'SALIDA_NO_ENCONTRADA'

/**
 * Codex r4: decisión DURABLE sobre la llave (rechazo guardado, o la llave ya es de otro pedido). El controlador la responde con
 * `final: true` y sólo con ella la tienda puede soltar la llave ante un 404 (el del resolver, previo a decidir, no la lleva).
 */
export const final = <E extends AppError>(error: E): E & { final: true } => Object.assign(error, { final: true as const })

export const TX_OPTIONS = { timeout: 15_000, maxWait: 5_000 }

/**
 * S11 (R1', Codex r5–r6): UNA regla para los dos creadores (pagar al recoger y el borrador de tarjeta). Un error que sale ANTES de la
 * transacción final y que no es una decisión que se guarde (el 503 del plan, un 500, Prisma, 401/408/429, un error sin status, o un
 * rechazo definitivo que el creador no guarda) nunca tapa lo ya decidido sobre la llave: antes de dejarlo salir, `leer` —el lector de
 * ese creador, bajo `lockKey`— se corre en una transacción corta. Lo que encuentra gana: lanza la decisión guardada o el conflicto de
 * otra elección, o devuelve lo ya creado (SU pedido, SU borrador). Con la llave libre sale el error original; si la lectura misma
 * falla, también (sigue siendo reintentable). Decisión = lo que el lector lanza con `final` (Codex r7). Un envío que validó con la
 * llave libre y falló después ve lo que otro decidió mientras.
 */
export async function loDecididoOEste<T>(leer: (tx: Prisma.TransactionClient) => Promise<T | null>, error: unknown): Promise<T> {
  let previo: T | null
  try {
    previo = await prisma.$transaction(tx => leer(tx), TX_OPTIONS)
  } catch (decision) {
    // Codex r7: una decisión RECUPERADA lleva su marca durable (`final`, la de todo lo que los lectores lanzan de lo guardado), sea el
    // código que sea, también el 401 guardado de «Mi equipo». Cualquier otro error es un fallo al leerla: sale el original.
    if (decision instanceof AppError && (decision as { final?: unknown }).final === true) throw decision
    throw error
  }
  if (previo) return previo
  throw error
}

/**
 * Folio corto que no choque (dentro del candado de admisión) con otra cuenta ABIERTA del mismo negocio, con un folio «Por entregar»
 * (pagado y sin entregar, también el cerrado en $0: lo dice su pedido en línea, no la cuenta; el que espera la salida de su clase,
 * hz:a5bfc2b4:D1; y el pagado con tarjeta que espera a que ella llegue, hz:be9ff982:D1), con uno de «Nadie» ya cobrado que aún espera
 * pasar a «Por entregar», ni con un pedido guardado vivo (§3.3).
 */
export async function pickOrderNumber(tx: Prisma.TransactionClient, venueId: string, now: Date = new Date()): Promise<string> {
  for (let attempt = 0; attempt < 8; attempt++) {
    const candidate = generateOrderNumber()
    const clash =
      (await tx.order.findFirst({
        where: { venueId, orderNumber: candidate, status: { in: [...OPEN_ORDER_STATUSES] as OrderStatus[] } },
        select: { id: true },
      })) ??
      (await tx.onlineOrder.findFirst({
        where: {
          venueId,
          order: { orderNumber: candidate },
          OR: [
            { status: { in: [OnlineOrderStatus.ACCEPTED, OnlineOrderStatus.READY, OnlineOrderStatus.AWAITING_ARRIVAL] } },
            // Codex C1: el folio de «Nadie» ya cobrado que la pasada aún no mueve a «Por entregar» (el criterio de `syncPaidFolios`).
            { requiresAcceptance: false, status: OnlineOrderStatus.PENDING_ACCEPTANCE, order: CUENTA_SALDADA },
          ],
        },
        select: { id: true },
      })) ??
      (await tx.onlineOrderGuardado.findFirst({ where: { ...guardadoVivoWhere(venueId, now), folio: candidate }, select: { id: true } }))
    if (!clash) return candidate
  }
  throw new ConflictError('No se pudo asignar un folio. Intenta de nuevo.', 'ORDER_NUMBER_UNAVAILABLE')
}

/** Fase 2: la cotización guardable en JSON (el borrador de tarjeta la guarda y crea la cuenta al autorizarse). Decimal como texto. */
export interface QuoteSnapshot {
  subtotal: string
  total: string
  lines: Array<
    Omit<PricedLine, 'unitPrice' | 'lineTotal' | 'modifiers'> & {
      unitPrice: string
      lineTotal: string
      modifiers: Array<Omit<PricedLine['modifiers'][number], 'unitPrice'> & { unitPrice: string }>
    }
  >
  /** Paquete en el folio (hz:433063d4:D18): sólo si el carrito trae paquetes (una foto de antes no lo tiene). */
  packs?: Array<{
    lineIndex: number
    creditPackId: string
    name: string
    unitPrice: string
    lineTotal: string
    snapshot: CreditPackSnapshot
  }>
}
type QuoteForOrder = Pick<QuoteResult, 'subtotal' | 'total' | 'lines'> & { packs?: PricedPackLine[] }

/** `toFixed()` sin decimales fijos: el texto exacto, sin notación exponencial. */
export function toQuoteSnapshot(q: QuoteForOrder): QuoteSnapshot {
  return {
    subtotal: q.subtotal.toFixed(),
    total: q.total.toFixed(),
    lines: q.lines.map(l => ({
      ...l,
      unitPrice: l.unitPrice.toFixed(),
      lineTotal: l.lineTotal.toFixed(),
      modifiers: l.modifiers.map(m => ({ ...m, unitPrice: m.unitPrice.toFixed() })),
    })),
    // Sin paquetes, la foto es la de siempre (sin el campo).
    ...(q.packs?.length ? { packs: q.packs.map(p => ({ ...p, unitPrice: p.unitPrice.toFixed(), lineTotal: p.lineTotal.toFixed() })) } : {}),
  }
}

export function fromQuoteSnapshot(s: QuoteSnapshot): QuoteForOrder {
  const D = (v: string) => new Prisma.Decimal(v)
  return {
    subtotal: D(s.subtotal),
    total: D(s.total),
    lines: s.lines.map(l => ({
      ...l,
      unitPrice: D(l.unitPrice),
      lineTotal: D(l.lineTotal),
      modifiers: l.modifiers.map(m => ({ ...m, unitPrice: D(m.unitPrice) })),
    })),
    ...(s.packs?.length ? { packs: s.packs.map(p => ({ ...p, unitPrice: D(p.unitPrice), lineTotal: D(p.lineTotal) })) } : {}),
  }
}

/** Lo que necesita la cuenta (`Order`) de un pedido en línea; el folio de verdad le agrega su `OnlineOrder` (`writeOnlineOrderInTx`). */
export interface CuentaDelPedido {
  venueId: string
  externalId: string
  orderNumber: string
  quote: QuoteSnapshot
  customer: { name: string; phone: string | null; email: string | null }
  customerId: string | null
  note: string | null
  paymentMode: OnlineOrderPaymentMode
}

/** Lo que su paquete paga de cada renglón: lo que se gasta. */
export const porCubrir = (lines: Array<{ lineIndex?: number; productId: string; conPaquete?: number }>): RenglonPorCubrir[] =>
  lines.flatMap((l, i) => (l.conPaquete ? [{ lineIndex: l.lineIndex ?? i, productId: l.productId, unidades: l.conPaquete }] : []))

/**
 * La cuenta del pedido en línea (`Order` con renglones y extras + `OnlineOrder`) y el nombre del cliente si le faltaba, en la
 * transacción de quien ya tomó los candados de admisión. La comparten pagar al recoger y la tarjeta (fase 2).
 *
 * S11 (P2-4): con `beneficios`, se canjean UNA vez aquí: cuenta → `aplicarBeneficiosEnTx` ESTRICTO → `OnlineOrder` (así no la frenan
 * las guardas de tarjeta, `card/guards.ts`) → nombre. Secuencia de candados, tras llave y admisión (R3): cuenta nueva → asesor del cupón
 * → `Discount` → premio → `Customer` de los puntos → `Customer` del nombre (la MISMA fila). Los `KEY SHARE` sobre la cuenta NUEVA no
 * cuentan: nadie más la ve. Créditos en el carrito (hz:a5bfc2b4:D1): entre la cuenta y el cupón, sus saldos y sus compras, por id
 * (`gastarPaqueteEnTx`); siempre ANTES de los beneficios. `validarTotal` (de quien llama) decide con el total estricto ANTES del
 * `OnlineOrder`; lanzar revierte todo.
 * La bitácora de cada canje (R7) va con este `tx`: un intento revertido se la lleva.
 */
export async function writeOnlineOrderInTx(
  tx: TxConReintento,
  i: CuentaDelPedido & {
    trackingToken: string
    requestHash: string
    acceptDeadlineAt: Date
    whatsappConsent: boolean
    requiresAcceptance: boolean
    channel: 'QR' | 'LINK' | null
    /** hz:be9ff982:D1: `AWAITING_ARRIVAL` = nace pagado en espera de la llegada, y vale hasta `pickupDeadlineAt`. Sin ellos, por aceptar. */
    status?: OnlineOrderStatus
    pickupDeadlineAt?: Date
    /** Shake al salir (hz:a5bfc2b4:D1): la reserva para cuya salida se pidió; sólo el folio que abre «Ya llegó». */
    salidaDeReservaId?: string | null
    /** `cuponYaPuesto` (hz:2eb4740a:D4): el pedido se hizo antes con ese cupón y aquí sólo nace su cuenta; ver `aplicarBeneficiosEnTx`. */
    beneficios?: { customerId: string; eleccion: EleccionDeBeneficios | null; cuponYaPuesto?: true } | null
    /**
     * Lo cubierto con su paquete: `GASTAR` = se gasta aquí, con esta cuenta (si ya no alcanza, `PaqueteNoAlcanza` revierte todo);
     * `YA_GASTADO` = lo gastó el guardado al pedir. Obligatorio: quien llama lo decide.
     */
    paquete: 'GASTAR' | 'YA_GASTADO'
    /** El reloj de verdad (qué créditos valen ahora), nunca la hora de la salida. */
    ahora: Date
    validarTotal?: (total: Prisma.Decimal) => void
  },
): Promise<{ orderId: string; onlineOrderId: string; total: Prisma.Decimal; premio: boolean }> {
  const order = await crearCuentaDelPedidoEnTx(tx, i)
  if (i.paquete === 'GASTAR') {
    await gastarPaqueteEnTx(tx, {
      venueId: i.venueId,
      customerId: i.customerId,
      origen: { orderId: order.orderId },
      folio: i.orderNumber,
      renglones: porCubrir(i.quote.lines),
      ahora: i.ahora,
    })
  }
  const canje = i.beneficios
    ? await aplicarBeneficiosEnTx(tx, {
        venueId: i.venueId,
        orderId: order.orderId,
        customerId: i.beneficios.customerId,
        eleccion: i.beneficios.eleccion ?? {},
        cuponYaPuesto: i.beneficios.cuponYaPuesto,
      })
    : null
  const total = canje ? canje.total : new Prisma.Decimal(i.quote.total)
  i.validarTotal?.(total)
  if (canje?.auditorias?.length) await tx.activityLog.createMany({ data: canje.auditorias.map(filaDeBitacora) })

  const online = await tx.onlineOrder.create({
    data: {
      orderId: order.orderId,
      venueId: i.venueId,
      status: i.status ?? OnlineOrderStatus.PENDING_ACCEPTANCE,
      pickupDeadlineAt: i.pickupDeadlineAt,
      paymentMode: i.paymentMode,
      trackingToken: i.trackingToken,
      requestHash: i.requestHash,
      acceptDeadlineAt: i.acceptDeadlineAt,
      whatsappConsent: i.whatsappConsent,
      requiresAcceptance: i.requiresAcceptance,
      channel: i.channel,
      ...(i.salidaDeReservaId ? { salidaDeReservaId: i.salidaDeReservaId } : {}),
    },
  })
  // S3: `verify` para PEDIR no pone nombre (R7: no activa la cuenta de reservas) y la tienda no lo manda al verificar; sin esto
  // el Customer nacía vacío y «Clientes» lo mostraba sin nombre. Sólo llena si estaba vacío, nunca pisa lo del negocio, y una
  // repetición ya salió antes sin llegar aquí. No toca la cuenta de reservas.
  if (i.customerId) {
    const cliente = await tx.customer.findFirst({ where: { id: i.customerId, venueId: i.venueId } })
    if (cliente) await ponerNombreSiFalta(tx, cliente, i.customer.name)
  }
  // Codex r8: si se canjeó el premio lo dice su fila (`premio`), no el desglose, que puede venir recortado (MAX_APLICADOS).
  return { orderId: order.orderId, onlineOrderId: online.id, total, premio: canje?.premio === true }
}

/**
 * S10 (P2-4): sólo la cuenta (`Order` con renglones y extras), en la transacción de quien llama. La usan el folio de verdad
 * (`writeOnlineOrderInTx`) y la simulación de la cotización con beneficios, que la deshace entera (`beneficios.service.ts`). Con
 * `customerId`, crearla toma el `FOR KEY SHARE` implícito de esa `Customer` (R6).
 * Paquete en el folio (hz:433063d4:D18): cada renglón toma su lugar del carrito (`lineIndex`; una cotización guardada antes de
 * publicar no lo trae y toma su lugar en `lines`, como antes: sin paquetes es lo mismo). El renglón del paquete nace con su foto y,
 * en la misma escritura, su titular (la clienta de la sesión): sin clienta no hay renglón de paquete (`PACK_NEEDS_SESSION`).
 */
export async function crearCuentaDelPedidoEnTx(tx: TxConReintento, i: CuentaDelPedido): Promise<{ orderId: string }> {
  const quote = fromQuoteSnapshot(i.quote)
  const zero = new Prisma.Decimal(0)
  const packs = quote.packs ?? []
  if (packs.length > 0 && !i.customerId) throw errorDePaquete('PACK_NEEDS_SESSION')
  // 🔴 NO se estampa `shiftId`, y es DELIBERADO — no lo "arregles": el pedido nace desde el teléfono del comensal, no en el
  // mostrador con el cajero enfrente (criterio de `tests/unit/services/shared/ordenLlevaElTurno.guard.test.ts`, donde la
  // tarea 15b lo clasifica). El dinero SÍ cae en el turno: `payCashOrder` estampa `Payment.shiftId` al cobrar (tarea 15).
  const order = await tx.order.create({
    data: {
      venueId: i.venueId,
      orderNumber: i.orderNumber,
      type: OrderType.PICKUP,
      source: OrderSource.WEB,
      originSystem: OriginSystem.AVOQADO,
      externalId: i.externalId,
      status: OrderStatus.PENDING,
      kitchenStatus: KitchenStatus.PENDING,
      paymentStatus: PaymentStatus.PENDING,
      contratoDePrecio: ContratoDePrecio.IVA_INCLUIDO,
      subtotal: quote.subtotal,
      discountAmount: zero,
      taxAmount: zero, // el IVA ya va incluido en el precio
      tipAmount: zero, // propina fuera de la v1
      total: quote.total,
      paidAmount: zero,
      remainingBalance: quote.total,
      customerName: i.customer.name,
      customerPhone: i.customer.phone,
      customerEmail: i.customer.email,
      specialRequests: i.note,
      customerId: i.customerId,
      // Codex r1 C1: la tarjeta se cobra en el momento; nunca es fiado («Liquidar saldo», saldo y antigüedad del cliente), aunque
      // la TPV le ligue un cliente después. Pagar al recoger queda como hoy («no se sabe»).
      ...(i.paymentMode === OnlineOrderPaymentMode.CARD_ONLINE ? { payLater: false } : {}),
      items: {
        create: [
          ...quote.lines.flatMap((line, idx) => {
            const lugar = line.lineIndex ?? idx
            // hz:a5bfc2b4:D1: lo que pagó su paquete va en su propio renglón, en $0 más sus extras y con el mismo lugar del carrito; lo
            // demás, a su precio. Sin paquete, un solo renglón, el de siempre.
            const extrasCubiertos = line.modifiers.reduce((s, m) => s.plus(m.unitPrice.mul(m.quantity)), zero).mul(line.conPaquete ?? 0)
            return partesDelRenglon(line).map(({ cubierta, quantity, note }) => ({
              quantity,
              unitPrice: cubierta ? zero : line.unitPrice,
              total: cubierta ? extrasCubiertos : line.lineTotal.minus(extrasCubiertos),
              notes: note,
              externalId: `${i.externalId}-${lugar}${cubierta ? 'p' : ''}`,
              productId: line.productId,
              productName: line.productName,
              productSku: line.productSku,
              // R3: la foto de la categoría, como TPV y móvil (los reportes la leen del renglón).
              categoryName: line.categoryName,
              discountAmount: zero,
              taxAmount: zero,
              originSystem: OriginSystem.AVOQADO,
              sequence: lugar,
              modifiers: line.modifiers.length
                ? {
                    create: line.modifiers.map(m => ({
                      modifierId: m.modifierId,
                      name: m.name,
                      // 🔴 F2 (founder, 15-oct): como la terminal y el POS móvil. `price` = precio POR UNIDAD del extra y
                      // `quantity` = cuántos por unidad del platillo. La factura reconstruye Σ(price × quantity) × cantidad
                      // (`examinarRenglon`); con el precio ya multiplicado el renglón no cuadraría.
                      quantity: m.quantity,
                      price: m.unitPrice,
                    })),
                  }
                : undefined,
            }))
          }),
          // El paquete: su precio sin descuento ni IVA aparte (va incluido), el IVA de su foto (el mismo en todos sus productos) y la
          // titular en su propia fila, nunca en la foto (la foto la leen todos los lectores de renglones).
          ...packs.map(p => ({
            productName: p.name,
            quantity: 1,
            unitPrice: p.unitPrice,
            discountAmount: zero,
            taxAmount: zero,
            total: p.lineTotal,
            ivaTratamiento: p.snapshot.items[0]?.ivaTratamiento ?? null,
            creditPackId: p.creditPackId,
            creditPackSnapshot: p.snapshot as unknown as Prisma.InputJsonValue,
            originSystem: OriginSystem.AVOQADO,
            externalId: `${i.externalId}-${p.lineIndex}`,
            sequence: p.lineIndex,
            creditPackLineTitular: { create: { venueId: i.venueId, customerId: i.customerId! } }, // exigida arriba
          })),
        ],
      },
    },
  })
  return { orderId: order.id }
}

/** El aviso de cuenta nueva a las apps del negocio, después del commit. Nunca lanza. */
export function emitOnlineOrderCreated(venueId: string, r: { orderId: string; orderNumber: string; externalId: string }, now: Date): void {
  try {
    socketManager.broadcastToVenue(venueId, SocketEventType.ORDER_CREATED, {
      orderId: r.orderId,
      orderNumber: r.orderNumber,
      venueId,
      status: OrderStatus.PENDING,
      paymentStatus: PaymentStatus.PENDING,
      source: OrderSource.WEB,
      externalId: r.externalId,
      eventType: 'created',
      timestamp: now.toISOString(),
    })
  } catch (error) {
    logger.error('[OnlineOrdering] socket emit falló (no fatal)', { orderId: r.orderId, error })
  }
}

/** T3b: la acción de bitácora del aviso «se llenaron los folios por pagar» (una por hora y negocio). */
const UNPAID_FOLIOS_FULL_ACTION = 'ONLINE_ORDERING_UNPAID_FOLIOS_FULL'

/**
 * T3b: tope propio de folios SIN dinero (R18: uno con abono no ocupa lugar), dentro del candado de admisión. Al llenarse, la tienda
 * sigue abierta (se ve el menú) y se recupera sola: cada folio vence en 30 min o menos. El aviso al negocio sale una vez por hora,
 * con su bitácora, en la misma transacción (que confirma: el rechazo se guarda), como `cuentaCancelada.ts`.
 */
async function admitFolio(tx: Prisma.TransactionClient, venueId: string, now: Date): Promise<void> {
  const sinPagar = await tx.onlineOrder.count({ where: unpaidFoliosWhere(venueId) })
  if (sinPagar < MAX_UNPAID_FOLIOS_PER_VENUE) return
  const avisado = await tx.activityLog.findFirst({
    where: { venueId, action: UNPAID_FOLIOS_FULL_ACTION, createdAt: { gte: new Date(now.getTime() - 3600_000) } },
    select: { id: true },
  })
  if (!avisado) {
    const data = { sinPagar, tope: MAX_UNPAID_FOLIOS_PER_VENUE }
    await tx.activityLog.create({
      data: { action: UNPAID_FOLIOS_FULL_ACTION, entity: 'Venue', entityId: venueId, venueId, data, createdAt: now },
    })
    const gerentes = await tx.staffVenue.findMany({
      where: { venueId, active: true, role: { in: ROLES_QUE_RECIBEN_EL_AVISO } },
      select: { staffId: true },
      orderBy: { staffId: 'asc' },
      take: MAX_GERENTES_AVISADOS,
    })
    if (gerentes.length === MAX_GERENTES_AVISADOS) {
      logger.warn('⚠️ [OnlineOrdering] página llena de gerentes al avisar que se llenaron los folios; puede haber más sin aviso', {
        venueId,
        tope: MAX_GERENTES_AVISADOS,
      })
    }
    if (gerentes.length > 0) {
      await tx.notification.createMany({
        data: gerentes.map(g => ({
          recipientId: g.staffId,
          venueId,
          type: NotificationType.ALERT,
          priority: NotificationPriority.HIGH,
          channels: [NotificationChannel.IN_APP],
          entityType: 'Venue',
          entityId: venueId,
          title: 'Se llenaron los pedidos por pagar',
          message: `Hay ${sinPagar} pedidos en línea esperando pago en caja y la tienda no recibe más hasta que se cobren o venzan. Cancela los que no vengan desde «Por pagar».`,
          metadata: data,
        })),
      })
    }
    logger.warn('🧾 [OnlineOrdering] se llenaron los folios por pagar', { venueId, ...data, gerentesAvisados: gerentes.length })
  }
  throw new ConflictError('Hay muchos pedidos esperando pago. Pide directo en caja.', 'TOO_MANY_UNPAID_FOLIOS')
}

/**
 * Pedir sin caja prendida (§3.3): lo que la clienta vio ya no vale (otra ventana, ya no se admite «al llegar», o pidió «ahora» sin caja
 * viva con «al llegar» admitido). La tienda enseña lo nuevo y la clienta confirma otra vez, con otra llave (es un rechazo definitivo).
 */
export const modalidadCambio = (state: AcceptingState, a: AdmisionAlLlegar) =>
  new ConflictError('Cambió cómo puedes pedir en este momento. Revisa tu pedido y confirma otra vez.', 'MODALIDAD_CAMBIO', {
    status: state.status,
    reason: state.reason,
    alLlegar: a.permitido
      ? { permitido: true, abrimos: a.abrimos?.toISOString() ?? null, valeHasta: a.valeHasta.toISOString() }
      : { permitido: false, abrimos: null, valeHasta: null },
  })

/** Lo que crea (o repite) un envío: la cuenta de hoy o, con `modalidad: 'AL_LLEGAR'`, un pedido guardado. */
type Resultado = CreateOnlineOrderResult | GuardadoCreado

export function createOnlineOrder(
  input: CreateOnlineOrderInput & { modalidad?: 'AHORA' },
  opts: CreateOnlineOrderOptions,
): Promise<CreateOnlineOrderResult>
export function createOnlineOrder(input: CreateOnlineOrderInput, opts: CreateOnlineOrderOptions): Promise<Resultado>
export async function createOnlineOrder(input: CreateOnlineOrderInput, opts: CreateOnlineOrderOptions): Promise<Resultado> {
  const fija = input.now
  const reloj: Reloj = input.reloj ?? (fija ? () => fija : () => new Date())
  const now = reloj()
  const externalId = `web:${input.idempotencyKey}`
  // Pedir sin caja prendida (§3.3): «al llegar» es su propio camino de la llave. Exige el teléfono que probó la SESIÓN: el cuerpo del
  // widget de «Nadie» sólo trae el nombre, así que de la sesión salen el número canónico, el tope por teléfono y la huella (Codex r11).
  const alLlegar = input.modalidad === 'AL_LLEGAR'
  // Shake al salir (hz:a5bfc2b4:D1): sólo existe «al llegar», que exige la sesión: con él, `customerId` nunca es nulo tras el 401 de abajo.
  const salidaCodigo = alLlegar ? input.salidaCodigo : null

  // 1. T7: la identidad sale de la sesión sólo si probó el teléfono del PEDIDO por el OTP de WhatsApp (R6: tenerlo en la ficha no
  //    prueba nada); si no, el pedido es anónimo (cliente y teléfono nulos).
  const sessionPhone =
    input.customerId && input.verifiedPhone && (alLlegar || phonesMatch(input.verifiedPhone, input.customer.phone))
      ? input.verifiedPhone
      : null
  // R47: sin esa sesión, «Mi equipo» responde 401 de inmediato, sin plan ni tienda ni cotización: lo único que se lee primero es el
  // modo de la tienda (su fila de ajustes, por su llave). R85: ese 401 SÍ se registra como la decisión de la llave (fila `anon:<llave>`,
  // más abajo): una decisión por llave; si no, el original tardío —que aún cotiza fuera de su transacción— crea un segundo pedido
  // (Codex fase 2 r1–r3). La tienda suelta la llave tras este 401; el reintento con sesión verificada usa `customer:<id>` y no choca.
  // En «Nadie» esa misma lectura es la de la tienda (paso 3).
  const ajustesSinSesion = sessionPhone ? undefined : await getSettings(input.venueId)
  // S11 (E1, E11): en «Nadie» la clienta es la de la sesión con algún contacto probado (el controlador ya la filtró con
  // `clientaDeLaSesion`, la MISMA regla de cotizar), sin teléfono si no lo probó; en «Mi equipo», como hoy, la del teléfono probado.
  const customerId = sessionPhone || ajustesSinSesion?.requiresAcceptance === false ? input.customerId : null
  const eleccion = eleccionNormalizada(input.beneficios)
  // R23: la forma canónica de la casa (la misma que compara `phonesMatch`: `+521…` → `+52…`); si no la entiende, «+» y sólo
  // dígitos.
  const phone = sessionPhone ? (canonicalPhoneE164(sessionPhone) ?? `+${sessionPhone.replace(/\D/g, '')}`) : null
  // R5: el total que vio el comensal (el Zod de la ruta ya validó «206.00»).
  const expectedTotal = new Prisma.Decimal(input.expectedTotal)
  // A1: la huella decide si una repetición es SU pedido (M-3); se guarda al crear. T7: la anónima lleva cliente y teléfono ''.
  const requestHash = onlineOrderRequestHash({
    venueId: input.venueId,
    customerId: customerId ?? '',
    // El medio es parte de la huella: un guardado nunca empata con la cuenta de hoy (sin `modalidad`, la huella es la de hoy).
    paymentMode: alLlegar ? 'AL_LLEGAR' : input.paymentMode,
    expectedTotal,
    items: input.items,
    customerName: input.customer.name,
    customerPhone: phone ?? '',
    beneficios: eleccion,
    salidaCodigo,
  })

  // Pedir sin caja prendida: un guardado sin teléfono probado recibe ESTE mismo 401 (la tienda lo verifica y reenvía la misma llave).
  if (ajustesSinSesion && (ajustesSinSesion.requiresAcceptance !== false || alLlegar)) {
    // R85 (Codex fase 2 r3): UNA decisión por llave. Bajo el MISMO candado de la creación (`lockKey`), en una transacción corta:
    //  1. si el original ya confirmó con esta huella, el reintento recibe SU folio (R79/R82);
    //  2. si no, este 401 se REGISTRA como la decisión de la llave (el almacén de rechazos de `decidedBefore`, mismo `anon:<llave>`):
    //     un original que aún cotiza fuera de su transacción, al llegar a ella, encuentra el rechazo y NO crea (recibe el mismo 401).
    //  Sin esto la tienda soltaba la llave tras el 401 y el original terminaba creando: dos pedidos.
    // Un pedido de esa llave con OTRA huella (p. ej. nació con sesión, R47 T7a) sigue siendo 401, nunca 409, y no registra nada.
    // Misma espera que la creación (`TX_OPTIONS`); un P2028 sale tal cual (5xx: la tienda conserva la llave), jamás como 401.
    const rechazo = new UnauthorizedError('Verifica tu teléfono por WhatsApp para pedir y pagar al recoger.', 'PHONE_VERIFICATION_REQUIRED')
    const decisionAnonima = rejectionKey(input.venueId, null, input.idempotencyKey)
    const folio = await prisma.$transaction(async tx => {
      await lockKey(tx, input.venueId, externalId)
      try {
        const replay = alLlegar ? null : await findReplay(tx, input.venueId, externalId, requestHash)
        if (replay) return replay
      } catch (e) {
        if (e instanceof AppError && e.code === 'IDEMPOTENCY_KEY_CONFLICT') return null
        throw e
      }
      // Pedir sin caja prendida (Codex r10 R7-01): si otro camino ya decidió la llave, se responde eso y no se escribe la fila anónima.
      const otro = await decisionDeLaLlave(tx, {
        venueId: input.venueId,
        idempotencyKey: input.idempotencyKey,
        camino: alLlegar ? 'GUARDADO' : 'CUENTA',
        customerId,
        huellas: [requestHash],
      })
      if (otro) return otro.error
      const yaRegistrado = await tx.idempotencyRequest.findUnique({
        where: { organizationId_actorStaffId_endpoint_idempotencyKey: decisionAnonima },
      })
      // Una decisión por llave: si ya hay una con ESTA huella (el 401 de antes, o la que fuera: PRICE_CHANGED…), ésa se devuelve.
      if (yaRegistrado && yaRegistrado.requestHash === requestHash) return yaRegistrado
      if (!yaRegistrado) {
        await tx.idempotencyRequest.create({
          data: {
            ...decisionAnonima,
            requestHash,
            responseStatus: rechazo.statusCode,
            responseBody: JSON.parse(JSON.stringify({ code: rechazo.code, message: rechazo.message, details: rechazo.details })),
            expiresAt: new Date(now.getTime() + 24 * 3600_000),
          },
        })
      }
      return null
    }, TX_OPTIONS)
    if (folio instanceof AppError) throw folio
    if (folio && 'orderId' in folio) return folio
    if (folio) {
      const body = folio.responseBody as { code?: string; message: string; details?: unknown }
      throw final(new AppError(body.message, folio.responseStatus, true, body.code, body.details))
    }
    throw rechazo
  }

  const trackingToken = generateTrackingToken()
  const note = input.note?.trim() ? input.note.trim() : null

  const keyOfRejection = rejectionKey(input.venueId, customerId, input.idempotencyKey)

  /**
   * Bajo el candado de la llave, lo ya decidido gana: SU pedido (R8) o, Codex r3, el MISMO rechazo guardado aunque plan, tienda o
   * precio ya cambiaron (la tienda soltó la llave con él; un envío tardío que creara duplicaría el pedido del siguiente intento).
   */
  const decidedBefore = async (tx: Prisma.TransactionClient): Promise<Resultado | null> => {
    await lockKey(tx, input.venueId, externalId)
    if (alLlegar) return guardadoPropio(tx)
    // Codex r2 #5: la llave ya abrió un borrador de TARJETA (mismo candado y mismo `externalId`): nunca otro pedido con ella.
    const card = await tx.onlineOrderCharge.findUnique({
      where: { venueId_idempotencyKey: { venueId: input.venueId, idempotencyKey: input.idempotencyKey } },
      select: { id: true },
    })
    if (card) throw final(new ConflictError('Esa llave ya se usó para otro pedido. Vuelve a armar tu pedido.', 'IDEMPOTENCY_KEY_CONFLICT'))
    const replay = await findReplay(tx, input.venueId, externalId, requestHash)
    if (replay) return replay
    // Pedir sin caja prendida (Codex r13 R13-03): a la cuenta de hoy sólo se le agrega «¿un guardado ya tiene esta llave?».
    const otro = await decisionDeLaLlave(tx, {
      venueId: input.venueId,
      idempotencyKey: input.idempotencyKey,
      camino: 'CUENTA',
      customerId,
    })
    if (otro) throw otro.error
    // S11 (R1'): la decisión de precio es UNA por negocio y llave, para toda identidad y medio de pago.
    await leerDecisionDePrecio(tx, input.venueId, input.idempotencyKey, requestHash)
    const rejected = await tx.idempotencyRequest.findUnique({
      where: { organizationId_actorStaffId_endpoint_idempotencyKey: keyOfRejection },
    })
    if (!rejected) return null
    if (rejected.requestHash !== requestHash) {
      throw final(new ConflictError('Esa llave ya se usó para otro pedido. Vuelve a armar tu pedido.', 'IDEMPOTENCY_KEY_CONFLICT'))
    }
    const body = rejected.responseBody as { code?: string; message: string; details?: unknown }
    throw final(new AppError(body.message, rejected.responseStatus, true, body.code, body.details))
  }
  /** Pedir sin caja prendida: SU guardado (repetición; con otra huella la llave es de otro pedido) o lo que otro camino ya decidió. */
  const guardadoPropio = async (tx: Prisma.TransactionClient): Promise<GuardadoCreado | null> => {
    const propio = await guardadoDeLaLlave(tx, input.venueId, input.idempotencyKey)
    if (propio) {
      if (propio.requestHash !== requestHash) throw conflictoDeLlave()
      if (!propio.salidaDeReservaId) return guardadoComoResultado(propio, true, await enQueVa(tx, propio, reloj()))
      // Shake al salir: el cierre de HOY, nunca el techo guardado.
      const valeHasta = valeHastaDeHoy(propio, (await plazosDeSalida(tx, [propio])).get(propio.id), reloj())
      return guardadoComoResultado({ ...propio, valeHasta }, true)
    }
    const otro = await decisionDeLaLlave(tx, {
      venueId: input.venueId,
      idempotencyKey: input.idempotencyKey,
      camino: 'GUARDADO',
      customerId,
      huellas: [requestHash],
    })
    if (otro) throw otro.error
    return null
  }
  /** La zona del negocio y el estado de la tienda al cotizar (los lee la admisión «al llegar»; la rama nocturna los reusa). */
  let zona = 'America/Mexico_City'
  let estadoAlCotizar: AcceptingState | null = null
  /** Shake al salir: ¿este pedido entra a la salida que ella vio? (`admitirSalida`), con los ajustes y la hora de quien pregunta. */
  const admitir = (db: Prisma.TransactionClient, salida: SalidaDeReserva, ajustes: OnlineOrderingConfig, ahora: Date) =>
    admitirSalida(db, {
      venueId: input.venueId,
      salida,
      customerId: customerId!,
      ajustes,
      timezone: zona,
      now: ahora,
      vista: input.salidaVista,
      piezas: input.items.reduce((suma, i) => suma + i.quantity, 0),
    })
  /**
   * Shake al salir: después de la llave, la admisión y los ajustes, el último candado que se toma a propósito es su reserva de hoy: un
   * cambio de clase que cruza espera y se lleva el pedido. Con ella tomada se releen la clase y el reloj, y se decide otra vez. Se mira de
   * quién es ANTES de tomarla: la fila de otra clienta nunca se bloquea.
   * 🔴 Escribir el guardado toma uno más: `ficha_juntada_OnlineOrderGuardado` lee su ficha con `FOR KEY SHARE`. Juntar dos fichas va al
   * revés (`juntarFichas.service.ts`: la ficha y luego sus reservas): si se cruzan, Postgres tumba una (40P01) y `withDeadlockRetry` la
   * repite. No quites ese reintento.
   */
  const tomarSalida = async (tx: Prisma.TransactionClient, ajustes: OnlineOrderingConfig) => {
    const suya = { venueId: input.venueId, customerId: customerId! }
    const { reservaDeHoyId } = await leerSuSalida(tx, { ...suya, confirmationCode: salidaCodigo! })
    const reservaId = await tomarReservaDeHoy(tx, { reservationId: reservaDeHoyId, venueId: input.venueId })
    return admitir(tx, await leerSuSalida(tx, { ...suya, reservaId }), ajustes, reloj())
  }
  /**
   * Pedir sin caja prendida (§3.3): la rama nocturna, ya con los candados de la llave y de admisión. Reloj y ajustes leídos OTRA vez
   * (la fila con `FOR SHARE`: un `/pause` o un `PUT /settings` confirmado mientras se esperaba el candado se ve aquí y gana), la
   * admisión otra vez, los topes de guardados vivos y un folio libre. Un cambio es un rechazo definitivo: lo guarda quien llama. Lo
   * último es la escritura del guardado: aquí nada la sigue, porque un rechazo después de ella se confirmaría con el guardado vivo. Sin
   * cuenta, sin cargo y sin canje: los beneficios se aplican al llegar. Lo cubierto con su paquete lo gasta quien llama, ya fuera de ese
   * `try` (hz:a5bfc2b4:D1).
   * Con `salidaCodigo`, lo mismo con la admisión de la salida (`tomarSalida`), que trae su propio tope: el de la barra.
   */
  const guardarEnTx = async (tx: TxConReintento): Promise<{ id: string; ahora: Date; creado: GuardadoCreado }> => {
    // Paquete en el folio (hz:433063d4:D18): un pedido con paquete nunca se guarda para después (su escritor también lo exige).
    if (traePaquete(input.items)) throw errorDePaquete('PACK_NOT_FOR_LATER')
    const alEscribir = reloj()
    await tx.$queryRaw`SELECT 1 FROM "OnlineOrderingSettings" WHERE "venueId" = ${input.venueId} FOR SHARE`
    const config = await getSettings(input.venueId, tx)
    const salida = salidaCodigo ? await tomarSalida(tx, config) : null
    // El techo de lo apuntado; antes lo cierra el trabajo periódico, con la clase de hoy.
    const ventana = salida
      ? { valeHasta: new Date(salida.salida.getTime() + SALIDA_VIGENCIA_HORAS * 3_600_000), abrimos: null }
      : await admitirDeHoy(tx, config, alEscribir)
    const request: PedidoGuardadoRequest = {
      items: input.items,
      expectedTotal: input.expectedTotal,
      customer: { name: input.customer.name, phone: phone!, email: input.customer.email ?? null },
      note,
      channel: input.channel ?? null,
      whatsappConsent: input.whatsappConsent === true,
      beneficios: eleccion,
    }
    const guardado = await escribirGuardadoEnTx(tx, {
      venueId: input.venueId,
      folio: await pickOrderNumber(tx, input.venueId, alEscribir),
      trackingToken,
      idempotencyKey: input.idempotencyKey,
      requestHash,
      request,
      total: expectedTotal,
      verifiedPhone: phone!,
      customerId,
      valeHasta: ventana.valeHasta,
      abrimos: ventana.abrimos,
      salidaDeReservaId: salida?.reservaDeHoyId ?? null,
    })
    const creado = guardadoComoResultado(salida ? { ...guardado, valeHasta: salida.cierre } : guardado, false)
    return { id: guardado.id, ahora: alEscribir, creado }
  }
  /** Un guardado normal: la ventana que vio y el tope «al llegar», que comparte con la tarjeta (`alLlegar/tope.ts`). */
  const admitirDeHoy = async (tx: Prisma.TransactionClient, config: OnlineOrderingConfig, alEscribir: Date) => {
    const estado = estadoAlEscribir(estadoAlCotizar!, config, alEscribir)
    const admision = await admisionAlLlegar(estado, input.venueId, zona, alEscribir, tx, { alCrear: true })
    if (!admision.permitido || !mismaVentana(admision, input)) throw modalidadCambio(estado, admision)
    await exigirLugarAlLlegar(tx, input.venueId, { customerId, telefono: phone }, alEscribir)
    return { valeHasta: admision.valeHasta, abrimos: admision.abrimos }
  }
  /** Codex r3: el rechazo definitivo se guarda y la transacción CONFIRMA devolviéndolo; se lanza después del commit. */
  const saveRejection = async (tx: Prisma.TransactionClient, error: AppError) => {
    // S11 (R1'): un `PRICE_CHANGED` es la decisión de la llave para todos (y, hz:433063d4:D18, un `PACK_CHANGED`); los demás rechazos, por
    // identidad, como hoy.
    if (error.code === 'PRICE_CHANGED' || error.code === 'PACK_CHANGED') {
      return guardarDecisionDePrecio(tx, { venueId: input.venueId, idempotencyKey: input.idempotencyKey, requestHash, error, now })
    }
    await tx.idempotencyRequest.create({
      data: {
        ...keyOfRejection,
        requestHash,
        responseStatus: error.statusCode,
        responseBody: JSON.parse(JSON.stringify({ code: error.code, message: error.message, details: error.details })),
        expiresAt: new Date(now.getTime() + 24 * 3600_000),
      },
    })
    return final(error)
  }

  // 2-5. Codex r4: plan, tienda y cotización se leen ANTES y FUERA de la transacción (cliente raíz). Una transacción abierta que
  //      esperara otra conexión del pool atascaría una ráfaga. No necesitan el candado: un envío que leyó datos viejos encuentra,
  //      ya bajo la llave, el rechazo que guardó su reintento.
  let quote: QuoteResult
  /** Tienda híbrida: se copia del ajuste al pedido y nunca cambia (`false` = folio de «Nadie»). */
  let requiresAcceptance: boolean
  let acceptDeadlineAt: Date
  /** R52 (Codex f1 r5): el horario con el que se comprueba, justo antes de escribir, que el folio nace vigente (sólo folios). */
  let horarioDelFolio: { hours: OnlineOrderingConfig['hours']; timezone: string } | null = null
  /** S11 (R8, R8'): una tienda de sólo tarjeta con sesión y elección: el rechazo de hoy, decidido con el total estricto (> 0). */
  let rechazoDeRecoger: AppError | null = null
  /** S11: con sesión en «Nadie», lo que pide cerrar un folio que el canje deje en $0 (leído fuera de la transacción). */
  let cierreEnCero: { marcarCocina: boolean; minutes: number } | null = null
  /** Créditos en el carrito (hz:a5bfc2b4:D1): lo que ella vio pagado con su paquete. Se cubre EXACTAMENTE eso, ni más ni menos. */
  const visto = loQueVio(input.items)
  /** La hora con la que se vende: la de la salida de su clase; sin ella, la de ahora. La cotización de un 409 usa la misma. */
  let horaDeVenta: Date | undefined
  try {
    // Shake al salir: antes que el plan y la tienda, de quién es la reserva y si ya pidió para ella (siempre vuelve a su pedido).
    let salida: SalidaDeReserva | null = null
    if (salidaCodigo) {
      const suya = { venueId: input.venueId, customerId: customerId! }
      salida = await leerSuSalida(prisma, { ...suya, confirmationCode: salidaCodigo })
      const yaPidio = await siYaPidio(prisma, { ...suya, salida, now })
      if (yaPidio) throw rechazoDeSalida(yaPidio)
      horaDeVenta = salida.salida
    }

    // 2. P1-06: lo que exige un pedido NUEVO (negocio operativo y plan).
    await opts.assertCanCreate()

    // 3. ¿La tienda está recibiendo pedidos?
    const state = await getAcceptingStatus(input.venueId, now, ajustesSinSesion)
    // «Nadie» sólo con `=== false` (como `getAcceptingStatus`): un ajuste sin el campo es «Mi equipo». R6/R47: un anónimo sólo
    // llega aquí en «Nadie» (la tienda se leyó con los mismos ajustes del paso 1).
    requiresAcceptance = state.config.requiresAcceptance !== false
    // Paquete en el folio (hz:433063d4:D18): la puerta de verdad (la cotización lo avisa antes, con otra lectura). «Nadie» se decide
    // con el MISMO valor que nace en el folio; un pedido con paquete se pide ahora y con la clienta de la sesión (su titular).
    // Rechazos definitivos: se guardan bajo la llave (paso 5).
    if (traePaquete(input.items)) {
      if (requiresAcceptance) throw errorDePaquete('PACK_NADIE_ONLY')
      if (alLlegar) throw errorDePaquete('PACK_NOT_FOR_LATER')
      if (!customerId) throw errorDePaquete('PACK_NEEDS_SESSION')
    }
    // Pedir sin caja prendida (§3.3): con `modalidad` la tienda dice qué vio. AL_LLEGAR entra con la MISMA ventana (si no, o si ya no se
    // admite, MODALIDAD_CAMBIO) y salta la exigencia de OPEN; AHORA sin caja viva y con «al llegar» admitido, también MODALIDAD_CAMBIO.
    if (alLlegar || (input.modalidad === 'AHORA' && state.status !== 'OPEN')) {
      const venue = await prisma.venue.findUnique({ where: { id: input.venueId }, select: { timezone: true } })
      zona = venue?.timezone || 'America/Mexico_City'
      if (salida) await admitir(prisma, salida, state.config, now)
      else {
        estadoAlCotizar = state
        const admision = await admisionAlLlegar(state, input.venueId, zona, now, undefined, { alCrear: alLlegar })
        if (alLlegar ? !admision.permitido || !mismaVentana(admision, input) : admision.permitido) throw modalidadCambio(state, admision)
      }
    }
    if (!alLlegar && state.status !== 'OPEN') {
      throw new ConflictError('La tienda no está recibiendo pedidos en este momento.', `ORDERING_${state.status}`, {
        status: state.status,
        reason: state.reason,
      })
    }
    if (!state.config.acceptsPayAtPickup) {
      // S8: la tienda vieja abierta en una pestaña muestra este texto ante un código que no conoce. Si la tarjeta SÍ está disponible
      // (misma regla que `paymentModes.cardOnline` de GET /info), le dice qué hacer. El código no cambia.
      const cardOnline = await cardOnlineAvailable(state.config, prisma, input.venueId)
      const rechazo = new BadRequestError(
        cardOnline
          ? 'Este negocio ahora cobra con tarjeta en línea. Recarga la página para pagar con tarjeta.'
          : 'Este negocio no acepta pagar al recoger.',
        'PAYMENT_MODE_NOT_ACCEPTED',
      )
      // S11 (R8'): sólo una solicitud con sesión Y elección de beneficios, o algo cubierto con su paquete (hz:a5bfc2b4:D1), puede calificar
      // para el folio en $0; ésa sigue hasta la puerta de la transacción (R8). Todas las demás, como hoy, antes de cotizar.
      if (!customerId || (!eleccion && visto.size === 0)) throw rechazo
      rechazoDeRecoger = rechazo
    }

    // 4. Cotizar en el servidor (única fuente de verdad) y exigir el total que vio el comensal (R5).
    //    Lo que se pide para la salida, a la hora de la salida: el desayuno se puede pedir desde la noche anterior.
    quote = await prepararPedido({ venueId: input.venueId, items: input.items, now: horaDeVenta ?? now, customerId })
    // Paquete en el folio (hz:433063d4:D18): lo que va a recibir tiene que ser lo que confirmó. Va antes que el total: menos clases al mismo
    // precio, o un paquete que sube lo que otro renglón baja, no cambian el total. La versión sale de la foto que guarda la cuenta.
    if (quote.packs?.some(p => input.items[p.lineIndex].packVersion !== versionDelPaquete(p.snapshot))) {
      throw await precioCambiadoConBeneficios(input.venueId, input.items, customerId, eleccion, null, horaDeVenta, 'PACK_CHANGED')
    }
    // S11 (P2-4): sin sesión el precio es el de lista, como hoy; una elección sin sesión es una sesión que se cerró entre cotizar y pedir.
    // Con sesión, el precio lo decide el canje estricto dentro de la transacción (R2).
    if (!customerId && (eleccion || visto.size > 0)) throw sinSesion(quote)
    if (!customerId && !quote.total.equals(expectedTotal)) {
      throw new ConflictError('El precio de tu pedido cambió. Revisa el nuevo total antes de confirmar.', 'PRICE_CHANGED', {
        quote: toPublicQuote(quote),
      })
    }
    // hz:2eb4740a:D4: el cupón se PONE al pedir, y un guardado no canjea nada hasta que llega: si hoy no sirve (sus días y horas, su
    // vigencia, sus usos) se dice aquí, como en el pedido normal. Al llegar su horario ya no se mira; lo demás, sí.
    if (
      alLlegar &&
      eleccion?.cupon &&
      !(await validateCouponCode(input.venueId, eleccion.cupon, undefined, customerId ?? undefined)).valid
    ) {
      throw await precioCambiadoConBeneficios(input.venueId, input.items, customerId, eleccion, 'CUPON', horaDeVenta)
    }
    if (requiresAcceptance) {
      acceptDeadlineAt = new Date(now.getTime() + ACCEPT_TIMEOUT_MINUTES * 60_000)
    } else {
      // Codex r3 #4: el cobro del POS da por «Pagado» un saldo cero sin registrar nada; un folio de $0 nunca pasaría a preparación.
      if (quote.total.isZero()) throw new BadRequestError('Tu pedido no tiene costo: pídelo directo en caja.', 'ZERO_TOTAL')
      // R23: mín(ahora + 30 min, cierre de la franja vigente) en la zona del negocio; sin cierre, sólo 30 min. Se guarda y no se
      // recalcula si cambia el horario.
      const venue = await prisma.venue.findUnique({ where: { id: input.venueId }, select: { timezone: true } })
      horarioDelFolio = { hours: state.config.hours, timezone: venue?.timezone || 'America/Mexico_City' }
      const cierre = closesAt(state.config.hours, now, horarioDelFolio.timezone)
      const plazo = new Date(now.getTime() + FOLIO_TIMEOUT_MINUTES * 60_000)
      acceptDeadlineAt = cierre && cierre < plazo ? cierre : plazo
      if (customerId) cierreEnCero = await prepararCierreEnCero(input.venueId)
    }
    // Lo último: todo lo de arriba (sin sesión, `ZERO_TOTAL`) se decide con el precio de lista.
    quote = cubrir(quote, visto)
  } catch (error) {
    // 5. Un rechazo definitivo se decide en una transacción corta, bajo la llave: si ya hay pedido es SU pedido (R8, aunque el plan
    //    venza o la tienda cierre); si ya hay rechazo guardado, ése; si no, se guarda éste. Cualquier otro error sale tal cual.
    if (!isDefinitiveRejection(error)) return loDecididoOEste(decidedBefore, error)
    const rejection = error
    const decided = await prisma.$transaction(async tx => (await decidedBefore(tx)) ?? saveRejection(tx, rejection), TX_OPTIONS)
    if (decided instanceof AppError) throw decided
    return decided
  }

  try {
    const result = await withDeadlockRetry(
      async (tx): Promise<Creado | AppError> => {
        const before = await decidedBefore(tx)
        if (before) return { r: before }

        // 6. R4: la admisión se serializa por negocio. Dentro del candado se repiten la repetición, los topes y el folio:
        //    dos pedidos simultáneos no pasan juntos un tope ni toman el mismo folio. Sin Redis ni tabla de candados.
        await lockAdmission(tx, input.venueId)
        // Pedir sin caja prendida: la rama nocturna se separa AQUÍ, donde hoy siguen los topes de «Mi equipo», `admitFolio`, la segunda
        // revisión de horario y el escritor de la cuenta (Codex r9 R9-01, r10): en su lugar guarda el pedido tal como llegó.
        if (alLlegar) {
          let guardado: Awaited<ReturnType<typeof guardarEnTx>>
          try {
            guardado = await guardarEnTx(tx)
          } catch (error) {
            if (!isDefinitiveRejection(error)) throw error
            return saveRejection(tx, error)
          }
          // El gasto, fuera del `try` como en la cuenta normal (hz:a5bfc2b4:D1): cualquier error suyo revierte también el guardado.
          await gastarPaqueteEnTx(tx, {
            venueId: input.venueId,
            customerId,
            origen: { guardadoId: guardado.id },
            folio: guardado.creado.orderNumber,
            renglones: porCubrir(quote.lines),
            ahora: guardado.ahora,
          })
          return { r: guardado.creado }
        }

        let orderNumber: string
        try {
          // Sólo lecturas y candados. La primera escritura (la cuenta) va fuera de este bloque: un rechazo guardado nunca confirma
          // un pedido a medias.
          const again = await findReplay(tx, input.venueId, externalId, requestHash)
          if (again) return { r: again }

          // Fase 2: los pedidos por aceptar MÁS los borradores de tarjeta con su sesión vigente. T7: sólo con teléfono.
          if (phone) {
            const pendingByPhone =
              (await tx.onlineOrder.count({
                where: { ...awaitingAcceptanceWhere(input.venueId), order: { customerPhone: phone } },
              })) + (await tx.onlineOrderCharge.count({ where: { ...liveCardDraftsWhere(input.venueId, now), customerPhone: phone } }))
            if (pendingByPhone >= MAX_PENDING_PER_PHONE) {
              throw new ConflictError('Ya tienes pedidos esperando respuesta en este negocio.', 'TOO_MANY_PENDING_ORDERS')
            }
          }
          const pendingInVenue =
            (await tx.onlineOrder.count({ where: awaitingAcceptanceWhere(input.venueId) })) +
            (await tx.onlineOrderCharge.count({ where: liveCardDraftsWhere(input.venueId, now) }))
          if (pendingInVenue >= MAX_PENDING_PER_VENUE) {
            throw new ConflictError('La tienda no está recibiendo pedidos en este momento.', 'ORDERING_PAUSED', {
              status: 'PAUSED',
              reason: 'TOO_BUSY',
            })
          }
          if (!requiresAcceptance) await admitFolio(tx, input.venueId, now)

          orderNumber = await pickOrderNumber(tx, input.venueId, now)
          // R52 (Codex f1 r5): el plazo se calculó con la hora de la petición (R23) y no se estira. Justo antes de escribir, con el reloj
          // de ESTE momento, el folio tiene que nacer vigente y con la tienda abierta (la misma regla de apertura); si cotizar y esperar
          // los candados cruzó el cierre (pidió 20:59:59, se escribe 21:00:05), la misma respuesta que fuera de horario, guardada igual.
          if (horarioDelFolio) {
            const alEscribir = reloj()
            if (
              acceptDeadlineAt.getTime() <= alEscribir.getTime() ||
              !isWithinHours(horarioDelFolio.hours, alEscribir, horarioDelFolio.timezone)
            ) {
              throw new ConflictError('La tienda no está recibiendo pedidos en este momento.', 'ORDERING_CLOSED', {
                status: 'CLOSED',
                reason: 'OUTSIDE_HOURS',
              })
            }
          }
        } catch (error) {
          if (!isDefinitiveRejection(error)) throw error
          return saveRejection(tx, error)
        }

        // D662 parte 2 (Codex p2-r6 #1): en «Mi equipo» la hora límite cuenta desde que el pedido de verdad nace. Si cotizar y esperar
        // los candados tardó, no nace con su hora límite ya cerca o pasada: la pausa sola asume que todo pedido nace antes de su hora límite
        // (el corte nunca deja atrás un pedido que todavía no existía). Los folios conservan su regla (R23/R52, arriba).
        // Variable local del cuerpo reintentable (S5b): nada de afuera se reescribe aquí.
        const plazo = requiresAcceptance
          ? new Date(Math.max(acceptDeadlineAt.getTime(), reloj().getTime() + ACCEPT_TIMEOUT_MINUTES * 60_000))
          : acceptDeadlineAt
        const created = await crearCuentaEnTx(
          tx,
          {
            venueId: input.venueId,
            externalId,
            orderNumber,
            quote: toQuoteSnapshot(quote),
            customer: { name: input.customer.name, phone, email: input.customer.email ?? null },
            customerId,
            note,
            paymentMode: OnlineOrderPaymentMode.PAY_AT_PICKUP,
            trackingToken,
            requestHash,
            acceptDeadlineAt: plazo,
            whatsappConsent: input.whatsappConsent === true,
            requiresAcceptance,
            channel: input.channel ?? null,
            beneficios: customerId ? { customerId, eleccion } : null,
            paquete: 'GASTAR',
            ahora: reloj(),
            validarTotal: total => {
              // R8: en una tienda de sólo tarjeta, pagar al recoger sólo entra si el canje deja el total en $0 exacto.
              if (rechazoDeRecoger && total.gt(0)) throw new RechazoTrasElCanje(rechazoDeRecoger)
              // R2: nunca un folio más caro que lo que vio; si queda más barato, nace con el total menor (y la cuenta lo dice).
              if (customerId && total.gt(expectedTotal)) throw new RechazoTrasElCanje(null)
            },
          },
          { cierreEnCero, reloj },
        )
        return {
          r: {
            orderId: created.orderId,
            onlineOrderId: created.onlineOrderId,
            trackingToken,
            status: created.porEntregar ? OnlineOrderStatus.ACCEPTED : OnlineOrderStatus.PENDING_ACCEPTANCE,
            orderNumber,
            total: created.total.toFixed(2),
            acceptDeadlineAt: plazo.toISOString(),
            replay: false,
          },
          cerrado: created.cerrado,
          premio: created.premio,
        }
      },
      // S11: canjea en la cuenta nueva (el premio la bloquea; el $0 pasa a «Por entregar»): el presupuesto único del candado de la
      // orden, los mismos 15 s / 5 s de `TX_OPTIONS`.
      { etiqueta: 'createOnlineOrder', ...ORDER_LOCK_WAIT_BUDGET },
    )
    if (result instanceof AppError) throw result // Codex r3: el rechazo ya quedó guardado
    const creado = result.r
    if ('guardado' in creado) return creado // sin avisos: el pedido guardado no es una cuenta (A12)

    // T7: un folio sin pagar no se anuncia: las apps viejas lo tratarían como cuenta nueva (sale de las listas hasta pagarse).
    if (!creado.replay && requiresAcceptance) {
      emitOnlineOrderCreated(input.venueId, { orderId: creado.orderId, orderNumber: creado.orderNumber, externalId }, now)
    }
    // Lo de después del commit (nunca dentro del cuerpo reintentable): el folio en $0 y Wallet del premio (si no, su barrido).
    if (result.cerrado && cierreEnCero) {
      trasCerrarFolioEnCero({ venueId: input.venueId, orderId: creado.orderId, staffId: null, ...cierreEnCero }, result.cerrado)
    }
    if (result.premio && customerId) despertarPasesTrasCommit(input.venueId, [customerId])
    return creado
  } catch (error) {
    // Dos peticiones con la misma llave a la vez: gana una, la otra recibe al ganador (si es del mismo cliente, R8).
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      const again = alLlegar ? await guardadoPropio(prisma) : await findReplay(prisma, input.venueId, externalId, requestHash)
      if (again) return again
    }
    // S11: el canje revirtió el intento entero (ni folio ni canjes). R1: la respuesta se GUARDA como la decisión de la llave, en su
    // propia escritura bajo el candado de la llave (un envío tardío con la misma llave nunca crea). R2: `descartados` sale del error
    // estricto, no de la recotización (que puede salir degradada).
    const perdido = error instanceof AppError && error.code === BENEFIT_UNAVAILABLE
    // Créditos en el carrito (hz:a5bfc2b4:D1): su paquete ya no alcanza para lo que vio. Lo mismo: nada quedó escrito, y la respuesta es
    // el precio de hoy, guardado como la decisión de la llave.
    if (error instanceof RechazoTrasElCanje || error instanceof PaqueteNoAlcanza || perdido) {
      const cual = perdido ? ((error.details as { cual?: BeneficioElegido } | undefined)?.cual ?? null) : null
      let rechazo: AppError
      try {
        rechazo =
          error instanceof RechazoTrasElCanje && error.rechazo
            ? error.rechazo
            : await precioCambiadoConBeneficios(input.venueId, input.items, customerId, eleccion, cual, horaDeVenta)
      } catch (recotizar) {
        // La recotización que falla (no la degradación de S10, que nunca lanza) tampoco tapa lo ya decidido.
        return loDecididoOEste(decidedBefore, recotizar)
      }
      const decided = await prisma.$transaction(async tx => (await decidedBefore(tx)) ?? saveRejection(tx, rechazo), TX_OPTIONS)
      if (decided instanceof AppError) throw decided
      return decided
    }
    throw error
  }
}

/**
 * F12 (pedir sin caja prendida): cotizar el pedido FUERA de candados, la mitad que comparten la tienda en línea y la caja («Ya llegó»).
 * Un carrito que ya no se puede cotizar es CART_INVALID con sus avisos. Con `modoCaja` la cotización no exige el pedido mínimo ni el
 * horario del día (de la categoría y de sus menús); la vigencia por fecha de un menú, el producto a la venta y sus extras, sí. Con
 * `conHorario` (hz:a5bfc2b4:D1: se prepara para la salida de una clase), ese horario también, a la hora de `now`. Lo
 * demás que la tienda revisa antes de crear (caja viva, horario y R56, «sólo tarjeta», pausa y apagado, topes de «Mi equipo»,
 * `admitFolio`) vive sólo en `createOnlineOrder`: quien llama en modo caja no lo salta, simplemente no lo pide.
 * `customerId` = la clienta de la sesión (o la del pedido guardado): un paquete sin ella sale `PACK_NEEDS_SESSION`.
 */
export async function prepararPedido(
  i: { venueId: string; items: CartItemInput[]; now: Date; customerId: string | null },
  opciones: { modoCaja?: boolean; conHorario?: boolean } = {},
): Promise<QuoteResult> {
  const quote = await quoteCart(
    i.venueId,
    i.items,
    opciones.modoCaja
      ? { now: i.now, modoCaja: true, ...(opciones.conHorario ? { conHorario: true } : {}), customerId: i.customerId }
      : { now: i.now, customerId: i.customerId },
  )
  if (!quote.ok) {
    throw new BadRequestError('Tu pedido tiene productos que ya no están disponibles o datos incompletos.', 'CART_INVALID', {
      issues: quote.issues,
    })
  }
  return quote
}

/**
 * F12: el cuerpo que crea la cuenta del pedido DENTRO de la transacción de quien llama (nunca abre otra): cuenta, canje y
 * `OnlineOrder` (`writeOnlineOrderInTx`, con el `validarTotal` de quien llama: R2 y R8) y, si el canje la deja en $0 y hay
 * `cierreEnCero` («Nadie»), el cierre pagado en la misma transacción. La identidad (`externalId`, folio, token, hora límite) la da quien
 * llama: la tienda, la de la llave; la caja, la del pedido guardado. Lo de después del commit (`trasCerrarFolioEnCero`, Wallet, avisos)
 * es de quien abrió la transacción. A diferencia de `crearCuentaDelPedidoEnTx` (sólo la `Order`, sin canje, sin `OnlineOrder` ni cierre en
 * $0), ésta crea el pedido en línea completo. `validarTotal` es obligatorio: que olvidar R2 no compile.
 */
export async function crearCuentaEnTx(
  tx: TxConReintento,
  cuenta: Parameters<typeof writeOnlineOrderInTx>[1] & { validarTotal: (total: Prisma.Decimal) => void },
  opciones: { cierreEnCero: { marcarCocina: boolean; minutes: number } | null; reloj: Reloj },
): Promise<Awaited<ReturnType<typeof writeOnlineOrderInTx>> & { cerrado: CierreEnCero | null; porEntregar: boolean }> {
  const created = await writeOnlineOrderInTx(tx, cuenta)
  // P2-4: un folio de «Nadie» que el canje deja en $0 se cierra pagado aquí mismo; el de «Mi equipo» espera a una persona.
  const cerrado =
    opciones.cierreEnCero && created.total.isZero()
      ? await cerrarFolioEnCeroEnTx(tx, {
          venueId: cuenta.venueId,
          orderId: created.orderId,
          ...opciones.cierreEnCero,
          reloj: opciones.reloj,
        })
      : null
  return { ...created, cerrado, porEntregar: cerrado?.cerrado === true && cerrado.cas.r === 'OK' }
}

/** Lo que confirma la transacción de crear: el folio (o su repetición) y lo de después del commit. */
type Creado = { r: Resultado; cerrado?: CierreEnCero | null; premio?: boolean }

/**
 * S11: el `PRICE_CHANGED` de un canje que cambió entre cotizar y pedir, con la recotización (tolerante, S10) y lo descartado. También el
 * `PACK_CHANGED` (hz:433063d4:D18): la misma cotización CON beneficios, o la tienda dejaría de mandar lo que la clienta eligió.
 * hz:a5bfc2b4:D1: a la hora con la que se vende (`horaDeVenta`: la de la salida de su clase), y con sus créditos sólo si su tienda los
 * conoce (mandó `conPaquete` o `aparte`). Una tienda vieja recibe el 409 de siempre: no sabría confirmar uno con créditos.
 */
async function precioCambiadoConBeneficios(
  venueId: string,
  items: CartItemInput[],
  customerId: string | null,
  eleccion: EleccionDeBeneficios | null,
  cual: BeneficioElegido | null,
  horaDeVenta: Date | undefined,
  code: 'PRICE_CHANGED' | 'PACK_CHANGED' = 'PRICE_CHANGED',
): Promise<ConflictError> {
  const q = await cotizarConBeneficios(venueId, items, {
    customerId,
    eleccion,
    ...(horaDeVenta ? { now: horaDeVenta } : {}),
    ...(items.some(i => i.conPaquete || i.aparte) ? { usarPaquetes: true } : {}),
  })
  const descartados = cual ? [cual] : null
  return new ConflictError(
    code === 'PACK_CHANGED'
      ? textoDePaquete(code)
      : cual
        ? 'Uno de tus beneficios ya no está disponible. Revisa el nuevo total antes de confirmar.'
        : 'El precio de tu pedido cambió. Revisa el nuevo total antes de confirmar.',
    code,
    { quote: { ...toPublicQuote(q), ...(descartados ? { descartados } : {}) }, ...(descartados ? { descartados } : {}) },
  )
}

type DraftCharge = { status: OnlineOrderChargeStatus; lastError: string | null }
/** S4 (Codex plan r2 #3): un borrador que sigue `PENDING_AUTH` pero ya se cobró fuera de Avoqado (`capturedOutside`). */
const draftCapturedOutside = (c: DraftCharge) => c.status === OnlineOrderChargeStatus.PENDING_AUTH && c.lastError === CAPTURED_OUTSIDE

/** Fase 2: el borrador de tarjeta todavía no es pedido: espera el pago, o ya no se pagó (vencido, liberado o cobrado fuera). */
export type CardDraftTrackingStatus = 'AWAITING_PAYMENT' | 'PAYMENT_NOT_COMPLETED'
export const cardDraftTrackingStatus = (c: DraftCharge): CardDraftTrackingStatus =>
  c.status === OnlineOrderChargeStatus.PENDING_AUTH && !draftCapturedOutside(c) ? 'AWAITING_PAYMENT' : 'PAYMENT_NOT_COMPLETED'

/** S4: el borrador también dice la verdad de su tarjeta (p. ej. `CAPTURED` sin pedido). */
const draftCardStatus = (c: DraftCharge): PublicCardStatus | null =>
  draftCapturedOutside(c) ? 'CAPTURED' : (PUBLIC_CARD_STATUS[c.status] ?? null)

export interface PublicTracking {
  orderNumber: string
  status: OnlineOrderStatus | CardDraftTrackingStatus
  paymentMode: OnlineOrderPaymentMode
  /** Fase 2: estado de la tarjeta; `null` al recoger y en el borrador que espera el pago. */
  cardStatus?: PublicCardStatus | null
  venueId: string
  venueName: string
  venueSlug: string
  /** 1b: zona del negocio para mostrar las horas del seguimiento (por omisión la de CDMX). */
  venueTimezone: string
  /** 1b: domicilio y teléfono del NEGOCIO (nunca los del comensal). */
  venueContact: VenueContact
  /** T18b: `unitPrice` y `total` del renglón en pesos (opcionales para quien ya lee esta respuesta). */
  items: Array<{
    name: string
    quantity: number
    note: string | null
    unitPrice?: number
    total?: number
    /** hz:433063d4:D18: `true` sólo en el renglón de un paquete (el WIDGET pinta «Paquete»); opcional para las apps viejas. */
    esPaquete?: boolean
    /** hz:433063d4:D18: sólo en el renglón de un paquete: ¿sus clases ya son de la clienta? (su compra existe y no está devuelta). Opcional. */
    creditPackDelivered?: boolean
    modifiers: Array<{ name: string; quantity: number }>
  }>
  total: number
  paid: boolean
  /** T18b: el nombre con que se hizo el pedido (nunca teléfono ni correo). */
  customerName?: string | null
  /** T18b: ISO del cobro COMPLETED más reciente de la cuenta pagada; `null` si no está pagada. D10: la del aparato si la saldó la cola sin red. */
  paidAt?: string | null
  /** R79: lo cobrado (cobros COMPLETED que no son REFUND) y lo que falta, en pesos; con abono el folio no vence (R18). Opcionales. */
  amountPaid?: number
  remaining?: number
  estimatedReadyAt: string | null
  acceptDeadlineAt: string
  rejectReason: OnlineOrderRejectReason | null
  createdAt: string
  canCancel: boolean
  /** T15: `false` = folio de «Nadie» (nadie lo acepta). Opcional para quien ya lee esta respuesta. */
  requiresAcceptance?: boolean
  /** T15: por dónde llegó el pedido; `null` con tarjeta o si no se midió. */
  channel?: 'QR' | 'LINK' | null
  /**
   * S11 (R4, R4'): sólo en un borrador de tarjeta que se liberó porque al confirmarlo el precio cambió (un beneficio ya no estaba, o el
   * total estricto no era lo autorizado). El total nuevo (`null` si no se pudo calcular) y lo descartado, para volver a confirmar.
   * «No se te cobró» sólo con la liberación confirmada (`RELEASED`).
   */
  precioNuevo?: { motivo: 'BENEFIT_GONE' | 'PRICE_CHANGED'; total: number | null; descartados: BeneficioElegido[]; mensaje: string }
  /** S14 (R1): las filas de descuento de la cuenta (hasta 10), en pesos, y cuántas son; opcionales para quien ya lee esta respuesta. */
  beneficios?: Array<{ nombre: string; monto: number }>
  beneficiosTotal?: number
  /**
   * S14 (P2-5): `true` = lo que la clienta usó en este folio ya regresó a su cuenta: el folio se anuló o, si usó créditos de su paquete
   * (hz:a5bfc2b4:D1), también si se le devolvió completo sin que lo recibiera.
   */
  beneficioRegresado?: boolean
  /**
   * S14 (P2-8): lo que sumó con esta cuenta ya pagada (sello y puntos), sólo con clienta y la función prendida; `null` si nada, y en uno de
   * salida devuelto completo (hz:a5bfc2b4:D1).
   */
  lealtad?: LealtadDeLaCuenta | null
  /** D661 (Task 4): ISO de cuando el cierre del día lo dio por «No lo recogió» (pagado con tarjeta en «Nadie», sin entregar); o `null`. */
  notPickedUpAt?: string | null
  /**
   * D661 (Task 4): ISO de cuando se cerró como «Devuelto» (devuelto el 100 %); o `null`. Uno de salida (hz:a5bfc2b4:D1) sale así desde que se
   * devuelve, espere su hora o ya haya salido a la barra, con la hora de su última devolución.
   */
  refundedAt?: string | null
  /** D661 (Task 4): la devolución del pago con tarjeta, leída de sus filas reales; sin devolución, no viene. */
  refund?: DevolucionPublica
  /**
   * Shake al salir (hz:a5bfc2b4:D1): sólo si se pidió para la salida de una clase y la cuenta no se ligó a otra clienta; la hora y la clase de
   * HOY. Con `sale`, ya está pagado y espera su hora, o salió y la barra lo confirma con ella: entonces viene aunque la clase se haya
   * cancelado (`motivo`), con la hora que tenía.
   */
  salida?: SalidaALaVista
  /** Shake al salir (hz:a5bfc2b4:D1): ya está pagado y todavía no se prepara, venga o no `salida`. Si no espera, no viene. */
  enEspera?: true
  /**
   * hz:be9ff982:D1: se pagó con tarjeta al pedirlo y se prepara cuando ella llegue (`status` dice `ACCEPTED`). Sólo mientras espera; con él,
   * `enEspera` viene nada más si está pagado, vale todavía y no se está devolviendo. Opcional: una tienda vieja no lo lee.
   */
  alLlegar?: AlLlegarPublico
}

const VENUE_PUBLIC_SELECT = {
  name: true,
  slug: true,
  timezone: true,
  address: true,
  city: true,
  state: true,
  zipCode: true,
  phone: true,
} as const
/** Fase 2: la página de regreso de Stripe confirma sola si el aviso no llegó en estos ms (sin martillar a Stripe en cada consulta). */
const DRAFT_CONFIRM_AFTER_MS = 5_000
/** hz:be9ff982:D1: confirmar también cobra, y Stripe puede tardar ~2 min en contestar: la clienta espera a lo más esto en TOTAL. */
const ESPERA_DE_LA_CLIENTA_MS = 5_000

/**
 * Confirma la tarjeta sin hacerla esperar de más: pasado el tope se le contesta con lo que haya en la base («Confirmando tu pago…») y la
 * confirmación sigue sola. Un error, antes o después del tope, se registra y no tumba nada: el conciliador la retoma.
 */
async function confirmarMientrasElla(
  chargeId: string,
  quien: 'seguimiento' | 'abandono',
  plazoMs = ESPERA_DE_LA_CLIENTA_MS,
): Promise<void> {
  let reloj: NodeJS.Timeout | undefined
  await Promise.race([
    confirmCardAuthorization(chargeId).catch(error =>
      logger.warn(`[OnlineOrdering] el ${quien} no pudo confirmar la tarjeta (sigue esperando)`, { chargeId, error }),
    ),
    new Promise(resolve => {
      reloj = setTimeout(resolve, plazoMs)
    }),
  ])
  clearTimeout(reloj)
}

/** Estado para la página de seguimiento (el canal garantizado de avisos, R18). Nunca devuelve teléfono ni correo. */
export async function getTrackingByToken(token: string, now?: Date): Promise<PublicTracking | null> {
  const order = await orderTracking(token, now)
  if (order) return order
  const charge = await prisma.onlineOrderCharge.findUnique({
    where: { trackingToken: token },
    select: { id: true, status: true, updatedAt: true },
  })
  if (!charge) return null
  if (charge.status === OnlineOrderChargeStatus.PENDING_AUTH && Date.now() - charge.updatedAt.getTime() > DRAFT_CONFIRM_AFTER_MS) {
    // Se aparta el turno (CAS sobre `updatedAt`): a lo más UNA consulta a Stripe cada 5 s por borrador, aunque lleguen varias
    // consultas a la vez. El conciliador elige por `checkoutExpiresAt`, así que refrescar `updatedAt` no le esconde nada.
    const claimed = await prisma.onlineOrderCharge.updateMany({
      where: { id: charge.id, status: OnlineOrderChargeStatus.PENDING_AUTH, updatedAt: charge.updatedAt },
      data: { updatedAt: new Date() },
    })
    if (claimed.count === 1) await confirmarMientrasElla(charge.id, 'seguimiento')
    const confirmed = await orderTracking(token, now)
    if (confirmed) return confirmed
  }
  return draftTracking(token, now)
}

/**
 * S5 (Codex plan r1 #5, r2 #2): el comensal regresó de Stripe sin pagar (`?pago=cancelado`). 🔴 Nunca cancela ni libera un pedido:
 * si el token ya es pedido (otra pestaña pagó), sólo responde su seguimiento. Con un borrador que espera el pago, vence su página
 * en la cuenta conectada de la FOTO del cargo y corre la MISMA confirmación, que relee la sesión: vencida ⇒ `ABANDONED`; completada
 * y apartada ⇒ nace el pedido. Repetir da lo mismo. `null` si el token no es de este negocio.
 */
export async function abandonCardPayment(i: { venueId: string; trackingToken: string }): Promise<PublicTracking | null> {
  const charge = await prisma.onlineOrderCharge.findFirst({
    where: { trackingToken: i.trackingToken, venueId: i.venueId },
    select: { id: true, status: true, lastError: true, checkoutSessionId: true, ecommerceMerchantId: true, merchantSnapshot: true },
  })
  if (charge?.checkoutSessionId && cardDraftTrackingStatus(charge) === 'AWAITING_PAYMENT') {
    const merchant = chargeMerchant(charge)
    let expiredByUs = false
    const desde = Date.now()
    try {
      // Ella mira un «Cargando…»: a los 5 s se contesta lo mismo que sin respuesta, y al reintentar decide la confirmación.
      await getProvider(merchant).expireAuthorizationCheckout(merchant, charge.checkoutSessionId, {
        timeoutMs: ESPERA_DE_LA_CLIENTA_MS,
        plazoMs: ESPERA_DE_LA_CLIENTA_MS,
      })
      expiredByUs = true
    } catch (error: any) {
      // Stripe contestó que ya no se puede (vencida o completada): la confirmación decide. Sin respuesta, la página puede seguir
      // abierta y el comensal todavía podría pagar: no se afirma nada (el borrador sigue PENDING_AUTH) y la tienda reintenta.
      if (error?.type !== 'StripeInvalidRequestError') {
        logger.warn('[OnlineOrdering] no se pudo vencer la página de pago abandonada', { chargeId: charge.id, error: error?.message })
        throw new AppError('No pudimos cerrar la página de pago. Intenta de nuevo en un momento.', 502, true, 'CARD_PROVIDER_UNAVAILABLE')
      }
    }
    if (expiredByUs) {
      // Codex servidor r1 #1: Stripe ya la venció. Evidencia local ANTES de confirmar (CAS: sólo si sigue esperando), para que la
      // repetición del POST (S7) no vuelva a mandar esa URL aunque la confirmación de abajo falle.
      await prisma.onlineOrderCharge.updateMany({
        where: { id: charge.id, status: OnlineOrderChargeStatus.PENDING_AUTH },
        data: { checkoutExpiresAt: new Date() },
      })
    }
    // Cerrar la página y confirmar comparten el plazo: sin resto se contesta con lo que haya y la confirmación sigue sola.
    await confirmarMientrasElla(charge.id, 'abandono', Math.max(0, ESPERA_DE_LA_CLIENTA_MS - (Date.now() - desde)))
  }
  const tracking = (await orderTracking(i.trackingToken)) ?? (await draftTracking(i.trackingToken))
  return tracking?.venueId === i.venueId ? tracking : null
}

/** El borrador de tarjeta (sin pedido todavía): renglones y total del carrito guardado, sin folio. */
async function draftTracking(token: string, now?: Date): Promise<PublicTracking | null> {
  const c = await prisma.onlineOrderCharge.findUnique({
    where: { trackingToken: token },
    select: {
      id: true,
      status: true,
      lastError: true,
      request: true,
      amount: true,
      checkoutExpiresAt: true,
      createdAt: true,
      customerPhone: true,
      venueId: true,
      onlineOrderId: true,
      venue: { select: VENUE_PUBLIC_SELECT },
    },
  })
  if (!c) return null
  // hz:be9ff982:D1: el pago entró después de buscar el pedido. El cargo se liga a su pedido en la misma transacción: ya hay seguimiento, y
  // como borrador diría «no se completó tu pago» de uno que se está cobrando.
  if (c.onlineOrderId) return orderTracking(token, now)
  const quote = (c.request as unknown as { quote: QuoteSnapshot }).quote
  const precioNuevo = await precioNuevoDelBorrador(c)
  return {
    orderNumber: '', // el folio nace con el pedido
    status: cardDraftTrackingStatus(c),
    paymentMode: OnlineOrderPaymentMode.CARD_ONLINE,
    cardStatus: draftCardStatus(c),
    venueId: c.venueId,
    venueName: c.venue.name,
    venueSlug: c.venue.slug,
    venueTimezone: c.venue.timezone || 'America/Mexico_City',
    venueContact: buildVenueContact(c.venue),
    items: quote.lines.slice(0, 100).map(l => ({
      name: l.productName,
      quantity: l.quantity,
      note: l.note ?? null,
      modifiers: l.modifiers.map(m => ({ name: m.name, quantity: m.quantity })),
    })),
    total: Number(new Prisma.Decimal(c.amount).toFixed(2)),
    paid: false,
    estimatedReadyAt: null,
    acceptDeadlineAt: c.checkoutExpiresAt.toISOString(), // en el borrador, cuándo vence la página de pago
    rejectReason: null,
    createdAt: c.createdAt.toISOString(),
    canCancel: false,
    requiresAcceptance: !cargoDeNadie(c), // D661: el modo del borrador, no el de hoy de la tienda
    channel: null,
    ...(precioNuevo ? { precioNuevo } : {}),
  }
}

/**
 * S11 (R4, R4'): el motivo y el precio nuevo los guarda la liberación en la bitácora del cargo (índice `[entity, entityId]`), junto con
 * su decisión de liberar; ni la liberación ni la conciliación los borran. Así llegan aunque el aviso de Stripe haya confirmado primero
 * o el servidor se haya reiniciado.
 */
async function precioNuevoDelBorrador(c: { id: string; status: OnlineOrderChargeStatus }): Promise<PublicTracking['precioNuevo'] | null> {
  const liberado = c.status === OnlineOrderChargeStatus.RELEASED
  if (!liberado && c.status !== OnlineOrderChargeStatus.RELEASING) return null
  const fila = await prisma.activityLog.findFirst({
    where: { entity: 'OnlineOrderCharge', entityId: c.id, action: PRECIO_CAMBIO_AL_CONFIRMAR },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { data: true },
  })
  const d = fila?.data as { motivo?: string; totalEstricto?: string | null; descartados?: BeneficioElegido[] } | null | undefined
  if (d?.motivo !== 'BENEFIT_GONE' && d?.motivo !== 'PRICE_CHANGED') return null
  const causa = d.motivo === 'BENEFIT_GONE' ? 'Tu beneficio ya no estaba' : 'El total de tu pedido cambió'
  return {
    motivo: d.motivo,
    total: d.totalEstricto != null ? Number(d.totalEstricto) : null,
    descartados: d.descartados ?? [],
    mensaje: liberado ? `${causa}: no se te cobró. Confirma el precio nuevo.` : `${causa}: estamos liberando el apartado de tu tarjeta.`,
  }
}

/** Un cobro real: COMPLETED y `type` nulo o distinto de REFUND (`<> 'REFUND'` descartaría NULL; `orderBalance` cuenta NULL como cobro). */
const CHARGE_FILTER = { status: 'COMPLETED', OR: [{ type: null }, { type: { not: 'REFUND' } }] } satisfies Prisma.PaymentWhereInput

async function orderTracking(token: string, ahora = new Date()): Promise<PublicTracking | null> {
  const row = await prisma.onlineOrder.findUnique({
    where: { trackingToken: token },
    select: {
      id: true,
      salidaDeReservaId: true,
      pickupDeadlineAt: true,
      orderId: true,
      status: true,
      paymentMode: true,
      requiresAcceptance: true,
      channel: true,
      acceptDeadlineAt: true,
      estimatedReadyAt: true,
      rejectReason: true,
      createdAt: true,
      venueId: true,
      arrivedAt: true,
      notPickedUpAt: true,
      refundRequestedAt: true,
      refundedAt: true,
      // D661 (Task 4): la devolución, leída igual que en «Mi cuenta» (`card/estadoPublico.ts`).
      charge: { select: { status: true, cardRefunds: DEVOLUCIONES_PUBLICAS } },
      order: {
        select: {
          orderNumber: true,
          externalId: true,
          total: true,
          paidAmount: true,
          remainingBalance: true,
          paymentStatus: true,
          customerName: true,
          // S14: de la clienta sólo su id (para «Sumaste»), con la regla del otorgamiento; sus beneficios con tope y conteo, en esta
          // misma lectura.
          ...CLIENTA_ID_SELECT,
          ...BENEFICIOS_SELECT,
          // T18b + D10: la hora del pago (la del aparato si la saldó la cola sin red), con la misma función de la caja.
          ...HORA_DEL_PAGO_SELECT,
          venue: { select: VENUE_PUBLIC_SELECT },
          items: {
            take: 100,
            orderBy: [{ sequence: 'asc' }, { id: 'asc' }],
            select: {
              id: true,
              externalId: true,
              sequence: true,
              productName: true,
              quantity: true,
              notes: true,
              unitPrice: true,
              total: true,
              creditPackId: true,
              modifiers: { take: 50, select: { name: true, quantity: true } },
            },
          },
        },
      },
    },
  })
  if (!row) return null
  // R82: lo cobrado y lo que falta son los de la cuenta, calculados por la función CANÓNICA de saldo (`orderBalance`: propinas dentro
  // del total y de lo pagado, un reembolso no reabre saldo) cada vez que entra dinero. Son los mismos que la caja y `to-pay`, sin
  // sumar nada aparte (ni filas topadas, ni una suma propia que olvide la propina).
  const pending = row.status === OnlineOrderStatus.PENDING_ACCEPTANCE && row.order.paymentStatus === PaymentStatus.PENDING
  const paid = row.order.paymentStatus === PaymentStatus.PAID
  // S14: «Sumaste» sólo cuando ya se pagó (antes no hay nada que sumar, y el seguimiento se consulta seguido).
  const renglonesDePaquete = row.order.items.filter(i => i.creditPackId).map(i => i.id)
  const cerrado = FOLIO_CERRADO.includes(row.status)
  const [regresado, lealtad, entregados, plazo, espera] = await Promise.all([
    beneficioRegresado(row.orderId, row.order),
    paid ? lealtadDeLaCuenta({ venueId: row.venueId, orderId: row.orderId, customerId: clientaIdDeLaCuenta(row.order) }) : null,
    // Un pedido sin paquete no lee nada más.
    renglonesDePaquete.length > 0
      ? prisma.creditPackPurchase.findMany({
          where: { venueId: row.venueId, orderItemId: { in: renglonesDePaquete }, status: { not: 'REFUNDED' } },
          select: { orderItemId: true },
          take: renglonesDePaquete.length,
        })
      : [],
    // Shake al salir (hz:a5bfc2b4:D1): la hora es la de su clase de HOY y, sólo mientras se puede pagar, también el plazo (como la caja).
    // Uno que no es de salida no lee nada.
    row.status === OnlineOrderStatus.PENDING_ACCEPTANCE
      ? plazosDeFolios(prisma, [row]).then(p => p.get(row.id))
      : cerrado
        ? plazosDeSalida(prisma, [row]).then(p => ({ hoy: p.get(row.id), pagarAntesDe: row.acceptDeadlineAt }))
        : undefined,
    // Y ya pagado, hasta después de entregado: a qué hora sale, qué hay que revisar y si se devolvió.
    cerrado || (row.status === OnlineOrderStatus.PENDING_ACCEPTANCE && !esVentaCerrada(row.order.paymentStatus))
      ? undefined
      : esperasDeSalida(prisma, [row]).then(e => e.get(row.id)),
  ])
  const tarjeta = row.paymentMode === OnlineOrderPaymentMode.CARD_ONLINE
  const refund = devolucionPublica(row.charge?.cardRefunds ?? [])
  const deElla = paraElla({ ...row, paymentStatus: row.order.paymentStatus }, espera, ahora)
  const publico = estadoPublicoDeAlLlegar({ ...row, status: deElla.estado }, ahora)
  const hoy = (espera ?? plazo)?.hoy
  const salida = deElla.salida ?? (plazo?.hoy && salidaALaVista(plazo.hoy))
  return {
    orderNumber: row.order.orderNumber,
    ...publico,
    paymentMode: row.paymentMode,
    cardStatus: row.charge ? (PUBLIC_CARD_STATUS[row.charge.status] ?? null) : null,
    venueId: row.venueId,
    venueName: row.order.venue.name,
    venueSlug: row.order.venue.slug,
    venueTimezone: row.order.venue.timezone || 'America/Mexico_City',
    venueContact: buildVenueContact(row.order.venue),
    items: row.order.items.map(i => ({
      name: i.productName ?? '',
      quantity: i.quantity,
      note: i.notes ?? null,
      unitPrice: Number(new Prisma.Decimal(i.unitPrice).toFixed(2)),
      total: Number(new Prisma.Decimal(i.total).toFixed(2)),
      ...(i.creditPackId ? { esPaquete: true, creditPackDelivered: entregados.some(e => e.orderItemId === i.id) } : {}),
      modifiers: i.modifiers.map(m => ({ name: m.name ?? '', quantity: m.quantity })),
    })),
    total: Number(new Prisma.Decimal(row.order.total).toFixed(2)),
    paid,
    amountPaid: Number(new Prisma.Decimal(row.order.paidAmount).toFixed(2)),
    remaining: Prisma.Decimal.max(new Prisma.Decimal(row.order.remainingBalance), 0).toDecimalPlaces(2).toNumber(),
    customerName: row.order.customerName ?? null,
    paidAt: horaDelPago(row.order, row.createdAt),
    estimatedReadyAt: row.estimatedReadyAt ? row.estimatedReadyAt.toISOString() : null,
    acceptDeadlineAt: (plazo?.pagarAntesDe ?? row.acceptDeadlineAt).toISOString(),
    rejectReason: row.rejectReason ?? null,
    createdAt: row.createdAt.toISOString(),
    // R1: con dinero encima el comensal ya no cancela desde aquí (respondería HAS_PAYMENTS). Fase 2: con tarjeta, sólo apartada.
    // D661 (Task 4): en «Nadie» la clienta nunca cancela su pedido con tarjeta; lo abre una caja o se libera solo.
    canCancel: tarjeta ? row.requiresAcceptance !== false && pending && row.charge?.status === OnlineOrderChargeStatus.AUTHORIZED : pending,
    requiresAcceptance: row.requiresAcceptance,
    channel: (row.channel as 'QR' | 'LINK' | null) ?? null,
    ...beneficiosDeLaCuenta(row.order, nombreParaElCliente),
    beneficioRegresado: regresado,
    lealtad: row.salidaDeReservaId && deElla.refundedAt ? null : lealtad,
    notPickedUpAt: row.notPickedUpAt?.toISOString() ?? null,
    refundedAt: deElla.refundedAt?.toISOString() ?? null,
    ...(refund ? { refund } : {}),
    // La clase es de quien tiene la reserva: si una de las dos fichas de la cuenta (la primaria o la de «Mis pedidos») es de otra, no va.
    ...(salida && [row.order.orderCustomers[0]?.customerId, row.order.customerId].every(id => !id || id === hoy?.customerId)
      ? { salida }
      : {}),
    ...(deElla.enEspera && sigueEnEspera(publico.alLlegar, row) ? { enEspera: true } : {}),
  }
}
