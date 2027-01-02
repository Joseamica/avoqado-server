/**
 * Vales por área v7.
 *
 * A diferencia del flujo legacy (`areaTicket.mobile.service.ts`), emitir un vale
 * NO crea una Order. Cada área emite un AreaTicket inmutable; caja agrupa claims
 * en AreaTicketCheckoutSession y materializa una Order normal una sola vez.
 *
 * Jerarquía de locks (no invertir):
 *
 *   checkout session → area tickets (id asc) → order → payment attempt
 *   inventory targets (kind + id asc) se bloquean sólo durante emisión/consumo
 *
 * Las rutas legacy se conservan para clientes desplegados. Este archivo es la
 * autoridad del contrato v7.
 */

import { createHash, randomInt, randomUUID } from 'node:crypto'
import { esRechazoPorTopeEnVales } from '../shared/descuentoConTopeEnVales'
import { abrirCasos, CATEGORIA_APROBADO_TARDIO, llaveDeCobroTrasLiberar } from '../moneyCases/abrirCasos'
import {
  AreaSettlementRoute,
  AreaTicketCheckoutStatus,
  AreaTicketDeliveryVerificationMode,
  AreaTicketExternalHandoffState,
  AreaTicketExternalSettlementStatus,
  AreaTicketFulfillmentMethod,
  AreaTicketInventoryReservationMode,
  AreaTicketInventoryReservationStatus,
  AreaTicketInventoryTarget,
  AreaTicketPaymentAttemptStatus,
  AreaTicketPrintAttemptKind,
  AreaTicketPrintAttemptStatus,
  AreaTicketStatus,
  ExternalDeliveryTracking,
  FulfillmentMode,
  MovementType,
  PaymentMethod,
  Prisma,
  InventoryMethod,
  RawMaterialMovementType,
  Unit,
} from '@prisma/client'

import logger from '../../config/logger'
import AppError, { BadRequestError, ConflictError, ForbiddenError, NotFoundError } from '../../errors/AppError'
import { areaTicketCheckDigit } from '../../lib/areaTicketCode'
import { venueHasFeatureAccess } from '../access/basePlan.service'
import { logAction } from '../dashboard/activity-log.service'
import { writeLegacyActivityAuditTx } from '../activityAudit.service'
import { createStockBatch, escribirFaltanteSinLote } from '../dashboard/fifoBatch.service'
// Con alias: este archivo ya tiene su propio `centavos` (pesos → centavos enteros) para los descuentos de los vales.
import { centavos as aCentavos, tomarDelLote } from '../inventory/importeDelLote'
import { modoDeLotesEnTx } from '../inventory/modoDeLotes'
import { esInventarioDelExtra, type InventarioDelExtra } from '../inventory/inventarioDelExtra'
import { convertUnit } from '../../utils/unitConversion'
import { paraElAlmacen, porPorcion } from '../dashboard/recipe-cost-calculator'
import prisma from '../../utils/prismaClient'
import { withDeadlockRetry, withSerializableRetry } from '../../utils/serializableRetry'
import { lockOrdersForUpdate } from '../shared/tableOrderLock'
import { utcTs } from '../../utils/sqlDates'
import { validateStaffVenue } from '../../utils/staff-venue.util'
import { assertVenueSalesEnabled } from '../venueSalesGuard'
// La aritmética canónica del saldo: UNA sola definición de "cuánto se lleva
// pagado y cuánto falta" para los cuatro caminos de cobro.
import { claseDeEstado, computeOrderBalance, esVentaCerrada, estadoDeCobroAlRecibirDinero } from '../shared/orderBalance'
import { turnoAbiertoDeLaCaja } from '../shared/turnoDeCaja'
import { cajaDeLaPeticion } from '../shared/cajaDelAparato'
import { assertOrderCancellableUnderLock, avisarOrdenCancelada, devolverCanjesDeVentaAnuladaEnTx } from '../shared/orderCancelGuard'
import {
  anotarAutomaticosSinComprobarEnTx,
  type AutomaticoDelRenglon,
  desligarBorradosEnTx,
  idsDeAutomaticos,
} from '../shared/decidirAutomatico'
import { tipoYValor } from '../shared/descuentoSoloEnLaCaja'
import { buildItemDiscountRow, calculateDiscountCents, filaDeAjustesDePrecio } from '../shared/discount.service'
import { comoJson, nuevoRepartoDirigido } from '../shared/repartoDescuento'
import { agruparPorMotivo, motivoDelDescuento, type MotivoDeDescuento } from '../shared/motivoDelDescuento'
import { sumarUsosDeVentaEnTx } from '../shared/usoDelDescuento'
import { externalRouteBlockers } from './areaTicketExternalCodes'
import { textoDelValeNoDisponible } from './areaTicketTextos'
import { COSTO_POR_UNIDAD_MAXIMO, DECIMALES_DEL_COSTO_POR_UNIDAD } from '../inventory/decimalesDelCosto'
import {
  apartarActorDeLaAnulacion,
  cuentasDeSusComandas,
  retirarComandasDeVentaAnulada,
  tomarCandadoDeComandas,
} from '../kds/kitchenTicketAuthoring.service'
import {
  anotarPreciosRespetadosEnTx,
  anotarRenglonSinPermisoEnTx,
  buildOrderItemsData,
  CreateOrderItemInput,
  juzgarDescuentosDeRenglonEnTx,
  membresiaDeLaSesion,
  pideAprobacionDeGerente,
  ponerCortesias,
  opcionesDePreparacion,
  promocionesUnicasDe,
  registrarCortesiasEnTx,
  validarCortesias,
  type CreateOrderInput,
  type JuicioDeRenglones,
} from './order.mobile.service'
import { assertPreparationAuthoringAccess } from '../kds/kitchenDisplayStations'
import { applyPromotionToOrder } from '../promotions/promotion.service'
import { faltaDeLaPromocion } from '../promotions/validatePromotion'

const DEFAULT_CLAIM_TTL_SECONDS = 300
const DEFAULT_SESSION_MAX_AGE_MINUTES = 30
const MAX_PAGE_SIZE = 100

type DbClient = Prisma.TransactionClient | typeof prisma

export interface AreaTicketLineInput {
  clientLineId: string
  productId: string
  quantity: string
  weightKg?: string | null
  notes?: string | null
  modifierIds?: string[]
  discountId?: string | null
  /** D27: el código del gerente para el descuento de este producto, como en Mostrador. */
  autorizacionDelDescuento?: string | null
  /** D27: lo trajo una sugerencia de «¿Algo más?», no una persona. */
  descuentoSugerido?: boolean
  /** D4 (18-nov): motivo y comentario del descuento, como en Mostrador. Nunca rechaza: se recortan y se copian como texto. */
  discountReason?: string | null
  discountReasonComment?: string | null
  /** hz:2790c379:D8: el precio de catálogo que enseñaba la tablet (centavos), el de sus extras y la hora de esa lista. */
  displayedUnitPrice?: number | null
  displayedModifierPrices?: Record<string, number> | null
  catalogAt?: string | null
}

/** D27: con qué se juzga el descuento puesto a mano en un producto (`juzgarDescuentosDeRenglonEnTx`). */
type PermisoDelRenglon = Pick<CreateOrderInput, 'descuentoConPermisoPropio' | 'descuentoDeRenglonConPin' | 'ventaDelDescuento'>

export interface IssueAreaTicketInput
  extends Pick<CreateOrderInput, 'canCompItems' | 'performedBy' | 'aprobacionDelDescuento'>,
    PermisoDelRenglon {
  idempotencyKey: string
  deviceUid: string
  staffId?: string | null
  lines: AreaTicketLineInput[]
}

export interface CreateCheckoutInput {
  idempotencyKey: string
  deviceUid: string
  staffId?: string | null
}

export interface CheckoutMutationInput {
  idempotencyKey: string
  deviceUid: string
  staffId?: string | null
}

export interface MaterializeCheckoutInput
  extends CheckoutMutationInput,
    PermisoDelRenglon,
    Pick<CreateOrderInput, 'canCompItems' | 'performedBy' | 'aprobacionDelDescuento'> {
  normalItems?: CreateOrderItemInput[]
  source?: 'AVOQADO_IOS' | 'AVOQADO_ANDROID' | 'TPV' | 'POS'
  customerName?: string | null
  note?: string | null
  /**
   * hz:310453f8:D2: los renglones de vale que la caja tiene en pantalla (`{ lineId, totalCents, discountCents }`). Si no son los vivos de la
   * sesión, la venta no se arma. Una app vieja no lo manda.
   */
  expectedAreaTicketLines?: unknown
}

export interface SetAreaTicketLineQuantityInput {
  deviceUid: string
  staffId?: string | null
  /** Piezas que QUEDAN en el renglón: 0 lo quita. Es la cantidad final, así que repetir la llamada deja lo mismo. */
  quantity: number
}

export interface PreparePaymentInput extends CheckoutMutationInput {
  amount: string
  method: PaymentMethod
}

export interface RecordPrintAttemptInput extends CheckoutMutationInput {
  status: AreaTicketPrintAttemptStatus
  kind: AreaTicketPrintAttemptKind
  reason?: string | null
  errorCode?: string | null
}

export interface FulfillAreaTicketInput extends CheckoutMutationInput {
  method: AreaTicketFulfillmentMethod
}

export interface CancelAreaTicketInput extends CheckoutMutationInput {
  reason: string
}

interface SnapshotModifier {
  modifierId: string
  name: string
  quantity: number
  price: string
  /** SKU del extra en la caja externa, congelado al emitir. Fuera del hash a propósito: no es precio. */
  sku?: string | null
  /**
   * Qué inventario movía el extra AL EMITIR (encargo 27771e, Codex r3: «una sola foto»). Al cobrar, el consumo lee esto y no el extra
   * de ahora: si el dueño lo reconfigura entre emitir y cobrar, sale lo que se apartó, una sola vez. Fuera del hash y de la respuesta.
   */
  inventario?: InventarioDelExtra
}

interface SnapshotLine {
  clientLineId: string
  productId: string | null
  productNameSnapshot: string
  skuSnapshot: string | null
  categoryNameSnapshot: string | null
  modifiersSnapshot: SnapshotModifier[]
  quantity: string
  weightKg: string | null
  unitPrice: string
  discountAmount: string
  appliedDiscountId: string | null
  taxAmount: string
  total: string
  notes: string | null
}

interface ReservationSpec {
  lineIndex: number
  inventoryKind: AreaTicketInventoryTarget
  inventoryId: string
  quantityBaseUnits: Prisma.Decimal
  label: string
}

const ticketInclude = {
  fulfillmentArea: { select: { id: true, name: true, fulfillmentMode: true, sendsComanda: true } },
  sourceTerminal: { select: { id: true, name: true } },
  lines: {
    include: { orderItem: { select: { id: true } } },
    orderBy: [{ createdAt: 'asc' as const }, { id: 'asc' as const }],
  },
  fulfillment: {
    include: {
      deliveredByStaff: { select: { firstName: true, lastName: true } },
      terminal: { select: { id: true, name: true } },
    },
  },
  // null en la ruta AVOQADO — issueAreaTicket sólo crea el settlement cuando el área
  // es EXTERNAL (ver isExternal).
  externalSettlement: true,
} satisfies Prisma.AreaTicketInclude

const checkoutInclude = {
  terminal: { select: { id: true, name: true } },
  tickets: {
    include: ticketInclude,
    orderBy: [{ issuedAt: 'asc' as const }, { id: 'asc' as const }],
  },
  paymentAttempts: { orderBy: { sequence: 'asc' as const } },
  order: {
    select: {
      id: true,
      orderNumber: true,
      paymentStatus: true,
      paidAmount: true,
      remainingBalance: true,
      total: true,
      areaDeliveryCode: true,
      status: true,
    },
  },
} satisfies Prisma.AreaTicketCheckoutSessionInclude

// Exportado: `areaTicketExternal.mobile.service.ts` (cobro externo, §caja
// externa fase 1) lo reutiliza en vez de duplicar el mismo constructor de
// error de dominio en un segundo archivo.
export function domainError(statusCode: number, code: string, message: string, details?: unknown): AppError {
  return new AppError(message, statusCode, true, code, details)
}

function checkoutStatusIn(status: AreaTicketCheckoutStatus, allowed: AreaTicketCheckoutStatus[]): boolean {
  return allowed.includes(status)
}

function assertDeliveryMethodAllowed(verificationMode: AreaTicketDeliveryVerificationMode, method: AreaTicketFulfillmentMethod): void {
  const allowed =
    verificationMode === AreaTicketDeliveryVerificationMode.PAPER_OR_SCAN ||
    (verificationMode === AreaTicketDeliveryVerificationMode.PAPER_CONFIRMATION &&
      method === AreaTicketFulfillmentMethod.PAPER_CONFIRMATION) ||
    (verificationMode === AreaTicketDeliveryVerificationMode.RECEIPT_SCAN && method === AreaTicketFulfillmentMethod.RECEIPT_SCAN)
  if (allowed) return
  throw domainError(
    409,
    'AREA_TICKET_DELIVERY_METHOD_NOT_ALLOWED',
    method === AreaTicketFulfillmentMethod.RECEIPT_SCAN
      ? 'Esta sucursal no permite confirmar entregas escaneando el comprobante.'
      : 'Esta sucursal no permite confirmar entregas con el vale de papel.',
  )
}

// Caja externa (spec 2026-09-30 D5): no se imprime un vale que la otra caja no pueda cobrar completo.
function assertExternalRouteIssuable(snapshots: SnapshotLine[]): void {
  const { missingCodes, weighted, discounted } = externalRouteBlockers(snapshots)
  if (missingCodes.length > 0) {
    throw domainError(
      409,
      'EXTERNAL_CODE_MAPPING_MISSING',
      `Falta el SKU de caja externa para: ${missingCodes.join(', ')}. Captúralo en el dashboard, en el SKU del producto o del extra.`,
      { missing: missingCodes },
    )
  }
  if (weighted.length > 0) {
    throw domainError(
      409,
      'EXTERNAL_WEIGHT_NOT_SUPPORTED',
      `Los productos por peso todavía no se pueden mandar a la caja externa: ${weighted.join(', ')}.`,
      { products: weighted },
    )
  }
  if (discounted.length > 0) {
    throw domainError(
      409,
      'EXTERNAL_DISCOUNT_NOT_SUPPORTED',
      `El descuento se aplica en la caja principal, no en el vale. Quítalo de: ${discounted.join(', ')}.`,
      { products: discounted },
    )
  }
}

// Exportado por el mismo motivo que `domainError` — ver comentario arriba.
export function requireIdempotencyKey(value: string | null | undefined): string {
  const key = value?.trim()
  if (!key || key.length > 64) {
    throw new BadRequestError('idempotencyKey es requerido y debe tener máximo 64 caracteres.')
  }
  return key
}

function money(value: Prisma.Decimal.Value): string {
  return new Prisma.Decimal(value).toFixed(2)
}

function quantity(value: Prisma.Decimal.Value): string {
  return new Prisma.Decimal(value).toFixed(3)
}

/** hz:ddfcd1d0:D14: con D14 la existencia puede quedar en negativo; al personal se le dice «Disponible: 0.000», nunca «-450.000». */
function disponibleEnTexto(value: Prisma.Decimal.Value): string {
  return quantity(Prisma.Decimal.max(0, value))
}

function parsePositiveDecimal(value: string, field: string, scale: number): Prisma.Decimal {
  const raw = value?.trim()
  if (!raw || !/^\d+(?:\.\d+)?$/.test(raw)) {
    throw new BadRequestError(`${field} debe ser un decimal positivo.`)
  }
  const parsed = new Prisma.Decimal(raw)
  if (!parsed.isPositive()) {
    throw new BadRequestError(`${field} debe ser mayor que cero.`)
  }
  return parsed.toDecimalPlaces(scale, Prisma.Decimal.ROUND_HALF_UP)
}

export function canonicalSnapshotHash(currency: string, lines: SnapshotLine[]): string {
  const canonical = {
    version: 1,
    currency,
    lines: lines.map(line => ({
      productId: line.productId,
      productNameSnapshot: line.productNameSnapshot,
      skuSnapshot: line.skuSnapshot,
      categoryNameSnapshot: line.categoryNameSnapshot,
      modifiersSnapshot: line.modifiersSnapshot.map(modifier => ({
        modifierId: modifier.modifierId,
        name: modifier.name,
        quantity: modifier.quantity,
        price: money(modifier.price),
      })),
      quantity: quantity(line.quantity),
      weightKg: line.weightKg == null ? null : quantity(line.weightKg),
      unitPrice: money(line.unitPrice),
      discountAmount: money(line.discountAmount),
      appliedDiscountId: line.appliedDiscountId,
      taxAmount: money(line.taxAmount),
      total: money(line.total),
    })),
  }
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex')
}

function generateOpaqueCode(namespaceDigit: 8 | 9): string {
  const data = `${namespaceDigit}${randomInt(0, 100_000_000).toString().padStart(8, '0')}`
  return `${data}${areaTicketCheckDigit(data)}`
}

/** hz:310453f8:D2: un renglón que la caja quitó se queda en el vale con cantidad 0; ni se enseña ni se cobra. */
function esRenglonVivo(line: { quantity: Prisma.Decimal.Value }): boolean {
  return !new Prisma.Decimal(line.quantity).isZero()
}

/** Lo que traía el renglón al emitirse el vale. */
function loEmitido(line: any): { quantity: Prisma.Decimal; discountAmount: Prisma.Decimal; total: Prisma.Decimal } {
  return {
    quantity: new Prisma.Decimal(line.issuedQuantity ?? line.quantity),
    discountAmount: new Prisma.Decimal(line.issuedDiscountAmount ?? line.discountAmount),
    total: new Prisma.Decimal(line.issuedTotal ?? line.total),
  }
}

/**
 * hz:310453f8:D2: lo que vale UNA pieza del renglón (precio congelado + sus extras), o `null` si sólo se puede quitar entero: por peso, con
 * descuento (se calculó sobre todas las piezas) o si piezas × precio no da el importe emitido. Nunca se divide un total redondeado.
 */
function importePorPieza(line: any): Prisma.Decimal | null {
  const emitido = loEmitido(line)
  if (line.weightKg != null || !emitido.quantity.isInteger() || !emitido.discountAmount.isZero()) return null
  const extras: SnapshotModifier[] = Array.isArray(line.modifiersSnapshot) ? line.modifiersSnapshot : []
  const pieza = extras.reduce(
    (suma, extra) => suma.add(new Prisma.Decimal(extra.price).mul(extra.quantity)),
    new Prisma.Decimal(line.unitPrice),
  )
  return pieza.mul(emitido.quantity).equals(emitido.total) ? pieza : null
}

/** Exportada también para sus pruebas: la respuesta del vale (sin la foto interna de inventario de los extras). */
export function mapTicket(ticket: any) {
  return {
    id: ticket.id,
    code: ticket.code,
    status: ticket.status,
    fulfillmentModeSnapshot: ticket.fulfillmentModeSnapshot,
    // Ruta vigente AL EMITIR (§caja externa fase 1). AVOQADO para todo lo existente
    // — el default no cambia nada de lo que ya funciona.
    settlementRoute: ticket.settlementRoute,
    fulfillmentArea: ticket.fulfillmentArea ? { ...ticket.fulfillmentArea, fulfillmentMode: ticket.fulfillmentModeSnapshot } : null,
    sourceTerminal: ticket.sourceTerminal,
    currency: ticket.currency,
    subtotal: money(ticket.subtotal),
    discountAmount: money(ticket.discountAmount),
    taxAmount: money(ticket.taxAmount),
    total: money(ticket.total),
    pricingSnapshotHash: ticket.pricingSnapshotHash,
    printStatus: ticket.printStatus,
    version: ticket.version,
    issuedAt: ticket.issuedAt,
    printedAt: ticket.printedAt,
    claimedAt: ticket.claimedAt,
    claimExpiresAt: ticket.claimExpiresAt,
    paidAt: ticket.paidAt,
    expiresAt: ticket.expiresAt,
    orderId: ticket.orderId,
    checkoutSessionId: ticket.checkoutSessionId,
    lines: ticket.lines.filter(esRenglonVivo).map((line: any) => ({
      id: line.id,
      clientLineId: line.clientLineId,
      productId: line.productId,
      productNameSnapshot: line.productNameSnapshot,
      skuSnapshot: line.skuSnapshot,
      categoryNameSnapshot: line.categoryNameSnapshot,
      // La foto de inventario (`inventario`) es interna: no viaja en la respuesta (las apps no la conocen).
      modifiersSnapshot: (line.modifiersSnapshot ?? []).map(({ inventario: _inventario, ...modifier }: any) => modifier),
      quantity: quantity(line.quantity),
      weightKg: line.weightKg == null ? null : quantity(line.weightKg),
      unitPrice: money(line.unitPrice),
      discountAmount: money(line.discountAmount),
      appliedDiscountId: line.appliedDiscountId,
      taxAmount: money(line.taxAmount),
      total: money(line.total),
      notes: line.notes,
      // hz:310453f8:D2: lo que traía al emitirse y lo que vale una pieza (null = sólo se quita entero). Que venga `issuedQuantity` le dice
      // a la app que este SERVIDOR sabe quitar un solo renglón.
      issuedQuantity: quantity(loEmitido(line).quantity),
      pieceTotal: importePorPieza(line)?.toFixed(2) ?? null,
      orderItemId: line.orderItem?.id ?? null,
    })),
    fulfillment: ticket.fulfillment
      ? {
          id: ticket.fulfillment.id,
          method: ticket.fulfillment.method,
          deliveredAt: ticket.fulfillment.deliveredAt,
          deliveredBy: ticket.fulfillment.deliveredByStaff
            ? `${ticket.fulfillment.deliveredByStaff.firstName} ${ticket.fulfillment.deliveredByStaff.lastName}`.trim()
            : null,
          terminal: ticket.fulfillment.terminal,
        }
      : null,
    // Sólo existe si el área es EXTERNAL — null en la ruta AVOQADO.
    externalSettlement: ticket.externalSettlement
      ? {
          id: ticket.externalSettlement.id,
          status: ticket.externalSettlement.status,
          handoffState: ticket.externalSettlement.handoffState,
          confirmationMode: ticket.externalSettlement.confirmationMode,
          referenceAmount: money(ticket.externalSettlement.referenceAmount),
          externalAmount: ticket.externalSettlement.externalAmount == null ? null : money(ticket.externalSettlement.externalAmount),
          externalReference: ticket.externalSettlement.externalReference,
          confirmedAt: ticket.externalSettlement.confirmedAt,
        }
      : null,
  }
}

function mapCheckout(session: any) {
  return {
    id: session.id,
    status: session.status,
    terminal: session.terminal,
    order: session.order
      ? {
          ...session.order,
          paidAmount: money(session.order.paidAmount),
          remainingBalance: money(session.order.remainingBalance),
          total: money(session.order.total),
        }
      : null,
    activePaymentAttemptId: session.activePaymentAttemptId,
    version: session.version,
    lastHeartbeatAt: session.lastHeartbeatAt,
    expiresAt: session.expiresAt,
    createdAt: session.createdAt,
    tickets: session.tickets.map(mapTicket),
    paymentAttempts: session.paymentAttempts.map((attempt: any) => ({
      ...attempt,
      amount: money(attempt.amount),
    })),
    totals: {
      subtotal: money(session.tickets.reduce((sum: Prisma.Decimal, ticket: any) => sum.add(ticket.subtotal), new Prisma.Decimal(0))),
      discountAmount: money(
        session.tickets.reduce((sum: Prisma.Decimal, ticket: any) => sum.add(ticket.discountAmount), new Prisma.Decimal(0)),
      ),
      total: money(session.tickets.reduce((sum: Prisma.Decimal, ticket: any) => sum.add(ticket.total), new Prisma.Decimal(0))),
    },
  }
}

// Exportado por el mismo motivo que `domainError` — ver comentario arriba.
export async function resolveTerminal(venueId: string, deviceUid: string | null | undefined, client: DbClient = prisma) {
  const uid = deviceUid?.trim()
  if (!uid) {
    throw new BadRequestError('Falta el identificador del dispositivo (X-Device-Id).')
  }
  const terminal = await client.terminal.findFirst({
    where: { venueId, deviceUid: uid },
    select: {
      id: true,
      name: true,
      fulfillmentAreaId: true,
      canIssueAreaTickets: true,
      canCheckoutAreaTickets: true,
      canDeliverAreaTickets: true,
      defaultWorkspace: true,
      selfRegistered: true,
      areaRoleChosenAt: true,
      scaleProfile: {
        select: {
          id: true,
          name: true,
          location: true,
          model: true,
          allowedContexts: true,
          transport: true,
          vendorId: true,
          productId: true,
          baudRate: true,
          dataBits: true,
          parity: true,
          stopBits: true,
          frameParser: true,
          stableIndicator: true,
          unit: true,
          active: true,
        },
      },
      fulfillmentArea: {
        select: {
          id: true,
          name: true,
          fulfillmentMode: true,
          sendsComanda: true,
          active: true,
          settlementRoute: true,
          externalConfirmationMode: true,
        },
      },
    },
  })
  if (!terminal) {
    throw new ConflictError('Este dispositivo todavía no está registrado en la sucursal. Vuelve a iniciar sesión.', 'DEVICE_NOT_REGISTERED')
  }
  return terminal
}

async function getSettingsRecord(venueId: string, client: DbClient = prisma) {
  return client.venueAreaTicketSettings.findUnique({ where: { venueId } })
}

export async function assertAreaTicketsEnabled(venueId: string, client: DbClient = prisma) {
  const [entitled, settings] = await Promise.all([venueHasFeatureAccess(venueId, 'AREA_TICKETS'), getSettingsRecord(venueId, client)])
  if (!entitled || !settings?.enabled) {
    throw new ForbiddenError('Los vales por área no están habilitados para esta sucursal.', 'AREA_TICKETS_DISABLED')
  }
  return settings
}

function mapScaleIntegration(
  entitled: boolean,
  venueEnabled: boolean,
  profile: Awaited<ReturnType<typeof resolveTerminal>>['scaleProfile'],
) {
  const enabled = entitled && venueEnabled && profile?.active === true
  return {
    entitled,
    enabled,
    profile: enabled ? profile : null,
    manualFallbackAllowed: true,
  }
}

/**
 * Configuración de báscula independiente de vales por área.
 *
 * CEDIS usa la misma infraestructura desde inventario y no debe necesitar
 * `orders:read` ni que el módulo de vales esté activo.
 */
export async function getScaleSettings(venueId: string, deviceUid: string) {
  const [entitled, settings, terminal] = await Promise.all([
    venueHasFeatureAccess(venueId, 'SCALE_INTEGRATION'),
    prisma.venueScaleSettings.findUnique({ where: { venueId } }),
    resolveTerminal(venueId, deviceUid),
  ])
  return mapScaleIntegration(entitled, settings?.enabled === true, terminal.scaleProfile)
}

/** Tope de áreas que viajan a la app para elegir el papel del aparato; el total va aparte y la app avisa si hay más (D3). */
const AREA_ROLE_OPTIONS_MAX = 200

async function activeAreasForRoleChoice(venueId: string) {
  const where = { venueId, active: true }
  const [areas, areasTotal] = await Promise.all([
    prisma.fulfillmentArea.findMany({
      where,
      select: { id: true, name: true, sendsComanda: true },
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
      take: AREA_ROLE_OPTIONS_MAX,
    }),
    prisma.fulfillmentArea.count({ where }),
  ])
  return { areas, areasTotal }
}

export async function getAreaTicketSettings(venueId: string, deviceUid: string) {
  const [areaTicketsEntitled, scaleEntitled, variableBarcodeEntitled, settings, scaleSettings, terminal] = await Promise.all([
    venueHasFeatureAccess(venueId, 'AREA_TICKETS'),
    venueHasFeatureAccess(venueId, 'SCALE_INTEGRATION'),
    venueHasFeatureAccess(venueId, 'VARIABLE_WEIGHT_BARCODE'),
    getSettingsRecord(venueId),
    prisma.venueScaleSettings.findUnique({ where: { venueId } }),
    resolveTerminal(venueId, deviceUid),
  ])

  const areaTicketsEnabled = areaTicketsEntitled && settings?.enabled === true
  // D3: la app pregunta «¿Qué hará este aparato?» sólo a un aparato que se dio de alta solo y nunca eligió su papel.
  const { areas, areasTotal } = areaTicketsEnabled ? await activeAreasForRoleChoice(venueId) : { areas: [], areasTotal: 0 }
  return {
    venueId,
    areas,
    areasTotal,
    areaTickets: {
      entitled: areaTicketsEntitled,
      enabled: areaTicketsEnabled,
      allowMixedCart: settings?.allowMixedCart ?? true,
      claimTtlSeconds: settings?.claimTtlSeconds ?? DEFAULT_CLAIM_TTL_SECONDS,
      checkoutSessionMaxAgeMinutes: settings?.checkoutSessionMaxAgeMinutes ?? DEFAULT_SESSION_MAX_AGE_MINUTES,
      ticketExpiryPolicy: settings?.ticketExpiryPolicy ?? 'BUSINESS_DAY_CLOSE',
      ticketExpiryMinutes: settings?.ticketExpiryMinutes ?? null,
      deliveryVerificationMode: settings?.deliveryVerificationMode ?? 'PAPER_OR_SCAN',
      codeSymbology: settings?.codeSymbology ?? 'CODE128',
      inventoryReservationMode: settings?.inventoryReservationMode ?? AreaTicketInventoryReservationMode.NONE,
    },
    terminal: {
      id: terminal.id,
      name: terminal.name,
      fulfillmentArea: terminal.fulfillmentArea,
      canIssueAreaTickets: areaTicketsEnabled && terminal.canIssueAreaTickets,
      canCheckoutAreaTickets: areaTicketsEnabled && terminal.canCheckoutAreaTickets,
      canDeliverAreaTickets: areaTicketsEnabled && terminal.canDeliverAreaTickets,
      defaultWorkspace: terminal.defaultWorkspace,
      roleChoicePending: areaTicketsEnabled && terminal.selfRegistered && terminal.areaRoleChosenAt == null && areasTotal > 0,
    },
    scaleIntegration: mapScaleIntegration(scaleEntitled, scaleSettings?.enabled === true, terminal.scaleProfile),
    variableWeightBarcode: {
      entitled: variableBarcodeEntitled,
      enabled: variableBarcodeEntitled && scaleSettings?.variableBarcodeEnabled === true,
      format: 'EAN13_PLU5_WEIGHT5',
      prefix: scaleSettings?.variableBarcodePrefix ?? '20',
    },
  }
}

function normalizeIssueLines(lines: AreaTicketLineInput[]): CreateOrderItemInput[] {
  if (!Array.isArray(lines) || lines.length === 0) {
    throw new BadRequestError('lines es requerido y debe contener al menos un producto.')
  }
  const seen = new Set<string>()
  return lines.map((line, index) => {
    const clientLineId = line.clientLineId?.trim()
    if (!clientLineId || clientLineId.length > 64) {
      throw new BadRequestError(`lines[${index}].clientLineId es requerido y debe tener máximo 64 caracteres.`)
    }
    if (seen.has(clientLineId)) {
      throw new BadRequestError(`clientLineId duplicado: ${clientLineId}.`)
    }
    seen.add(clientLineId)

    const quantityValue = parsePositiveDecimal(line.quantity, `lines[${index}].quantity`, 3)
    if (!quantityValue.isInteger()) {
      throw new BadRequestError(`lines[${index}].quantity debe ser un entero; usa weightKg para productos por peso.`)
    }
    const weight = line.weightKg == null ? null : parsePositiveDecimal(line.weightKg, `lines[${index}].weightKg`, 3)
    return {
      productId: line.productId,
      quantity: quantityValue.toNumber(),
      weightQuantity: weight?.toNumber() ?? null,
      notes: line.notes,
      modifierIds: line.modifierIds,
      discountId: line.discountId,
      displayedUnitPrice: line.displayedUnitPrice,
      displayedModifierPrices: line.displayedModifierPrices,
      catalogAt: line.catalogAt,
    }
  })
}

function issueIntentFromInput(lines: AreaTicketLineInput[]) {
  const normalized = normalizeIssueLines(lines)
  return lines.map((line, index) => ({
    clientLineId: line.clientLineId.trim(),
    productId: line.productId,
    quantity: quantity(normalized[index].quantity),
    weightKg: normalized[index].weightQuantity == null ? null : quantity(normalized[index].weightQuantity),
    notes: line.notes ?? null,
    // Con repetidos (grupo que deja repetir, encargo a508f4): [X] y [X, X] son vales distintos. Un `Set` los igualaba y el
    // reintento con la misma llave devolvía el vale viejo con un extra de menos.
    modifierIds: [...(line.modifierIds ?? [])].sort(),
    discountId: line.discountId ?? null,
  }))
}

function issueIntentFromTicket(ticket: any) {
  return ticket.lines.map((line: any) => ({
    clientLineId: line.clientLineId,
    productId: line.productId,
    // Lo que PIDIÓ el área, no lo que dejó la caja: repetir la emisión después de quitar un renglón devuelve el mismo vale.
    quantity: quantity(loEmitido(line).quantity),
    weightKg: line.weightKg == null ? null : quantity(line.weightKg),
    notes: line.notes ?? null,
    // Un renglón de la foto por vez elegida: los repetidos se conservan, igual que en la entrada.
    modifierIds: (Array.isArray(line.modifiersSnapshot) ? line.modifiersSnapshot : [])
      .map((modifier: any) => modifier?.modifierId)
      .filter((modifierId: unknown): modifierId is string => typeof modifierId === 'string')
      .sort(),
    discountId: line.appliedDiscountId ?? null,
  }))
}

function assertIssueIdempotencyMatch(ticket: any, lines: AreaTicketLineInput[]): void {
  const incomingIntent = issueIntentFromInput(lines)
  const persistedIntent = issueIntentFromTicket(ticket)
  if (JSON.stringify(incomingIntent) !== JSON.stringify(persistedIntent)) {
    throw domainError(
      409,
      'AREA_TICKET_IDEMPOTENCY_CONFLICT',
      'La llave de idempotencia ya fue utilizada para un vale con productos o cantidades diferentes.',
    )
  }
}

export function buildSnapshotLines(
  inputs: AreaTicketLineInput[],
  itemsData: any[],
  modifierSkus: Record<string, string | null> = {},
  modifierInventory: Record<string, InventarioDelExtra> = {},
): SnapshotLine[] {
  return itemsData.map((item, index) => {
    const modifiers: SnapshotModifier[] = (item.modifiers?.create ?? []).map((modifier: any) => ({
      modifierId: modifier.modifierId,
      name: modifier.name,
      quantity: modifier.quantity,
      price: money(modifier.price),
      sku: modifierSkus[modifier.modifierId] ?? null,
      ...(modifierInventory[modifier.modifierId] ? { inventario: modifierInventory[modifier.modifierId] } : {}),
    }))
    return {
      clientLineId: inputs[index].clientLineId.trim(),
      productId: item.productId ?? null,
      productNameSnapshot: item.productName ?? 'Producto',
      skuSnapshot: item.productSku ?? null,
      categoryNameSnapshot: item.categoryName ?? null,
      modifiersSnapshot: modifiers,
      quantity: quantity(item.quantity),
      weightKg: item.weightQuantity == null ? null : quantity(item.weightQuantity),
      unitPrice: money(item.unitPrice),
      discountAmount: money(item.discountAmount ?? 0),
      appliedDiscountId: item.appliedDiscountId ?? null,
      taxAmount: money(item.taxAmount ?? 0),
      total: money(item.total),
      notes: item.notes ?? null,
    }
  })
}

/** Lo que hace falta leer del platillo ligado a un extra para apartarlo o consumirlo (encargo 27771e). */
const LINKED_PRODUCT_INVENTORY_SELECT = {
  id: true,
  name: true,
  venueId: true,
  trackInventory: true,
  inventoryMethod: true,
  soldByWeight: true,
  inventory: { select: { id: true } },
  recipe: {
    select: {
      portionYield: true,
      lines: {
        select: {
          quantity: true,
          unit: true,
          isOptional: true,
          rawMaterial: { select: { id: true, name: true, unit: true } },
        },
      },
    },
  },
} as const

type LinkedProductForInventory = Prisma.ProductGetPayload<{ select: typeof LINKED_PRODUCT_INVENTORY_SELECT }>

/**
 * Extra ligado a un PLATILLO del menú (encargo 27771e): qué inventario mueve `portions` porciones de ese platillo. Por piezas, su fila de
 * `Inventory`; por receta, cada ingrediente no opcional de su receta (sin sustituciones: el platillo ligado se vende sin extras). Igual que
 * `deductInventoryForProduct` en el cobro normal: un ligado sin inventario, por kilo, de otro negocio, o sin su fila/receta no mueve nada
 * (no se frena la venta por la configuración de un extra).
 */
function linkedProductTargets(
  venueId: string,
  product: LinkedProductForInventory | null | undefined,
  portions: Prisma.Decimal,
): Array<{ inventoryKind: AreaTicketInventoryTarget; inventoryId: string; quantityBaseUnits: Prisma.Decimal; label: string }> {
  if (!product || product.venueId !== venueId || !product.trackInventory || product.soldByWeight || portions.lessThanOrEqualTo(0)) return []
  // Receta vieja: `inventoryMethod` vacío con receta = por receta, igual que `getProductInventoryMethod` en el cobro normal (Codex r2 #2).
  const method = metodoDeInventario(product)
  if (method === 'QUANTITY') {
    if (!product.inventory) return []
    return [
      {
        inventoryKind: AreaTicketInventoryTarget.QUANTITY_INVENTORY,
        inventoryId: product.inventory.id,
        quantityBaseUnits: portions,
        label: product.name,
      },
    ]
  }
  if (method === 'RECIPE' && product.recipe) {
    return product.recipe.lines
      .filter(line => !line.isOptional)
      .map(line => ({
        inventoryKind: AreaTicketInventoryTarget.RAW_MATERIAL,
        inventoryId: line.rawMaterial.id,
        quantityBaseUnits: paraElAlmacen(
          porPorcion(convertUnit(line.quantity, line.unit, line.rawMaterial.unit), product.recipe!.portionYield).mul(portions),
        ),
        label: line.rawMaterial.name,
      }))
  }
  return []
}

/**
 * Cómo descuenta un producto que rastrea inventario: el de su columna o, si está vacía y tiene receta, por receta. La misma regla que la
 * venta normal (`getProductInventoryMethod`); apartar y cobrar un vale la usan las dos (Codex D1 r1 #3).
 */
function metodoDeInventario(product: { inventoryMethod: InventoryMethod | null; recipe: unknown }): InventoryMethod | null {
  return product.inventoryMethod ?? (product.recipe ? InventoryMethod.RECIPE : null)
}

/** Lo que aparta un extra de insumo: su cantidad por vez, en la unidad del insumo, por la cantidad del renglón. */
function apartadoDelExtra(
  lineIndex: number,
  rawMaterial: { id: string; name: string; unit: Unit },
  quantityPerUnit: Prisma.Decimal,
  unit: Unit,
  effectiveQuantity: Prisma.Decimal,
): ReservationSpec {
  return {
    lineIndex,
    inventoryKind: AreaTicketInventoryTarget.RAW_MATERIAL,
    inventoryId: rawMaterial.id,
    quantityBaseUnits: paraElAlmacen(convertUnit(quantityPerUnit, unit, rawMaterial.unit).mul(effectiveQuantity)), // mínimo 0.001 (Codex D14 r3 #2)
    label: rawMaterial.name,
  }
}

/** Exportada sólo para sus pruebas (encargo 27771e): qué inventario aparta cada renglón al emitir el vale. */
export async function buildReservationSpecs(
  venueId: string,
  inputs: AreaTicketLineInput[],
  snapshots: SnapshotLine[],
): Promise<ReservationSpec[]> {
  const productIds = [...new Set(snapshots.map(line => line.productId).filter((id): id is string => !!id))]
  if (productIds.length === 0) return []

  const products = await prisma.product.findMany({
    where: { venueId, id: { in: productIds } },
    include: {
      inventory: true,
      recipe: {
        include: {
          lines: { include: { rawMaterial: { select: { id: true, name: true, unit: true } } } },
        },
      },
    },
  })
  const modifiers = await prisma.modifier.findMany({
    where: {
      id: { in: inputs.flatMap(line => line.modifierIds ?? []) },
      group: { venueId },
    },
    include: {
      rawMaterial: { select: { id: true, name: true, unit: true } },
      linkedProduct: { select: LINKED_PRODUCT_INVENTORY_SELECT },
    },
  })

  // «Una sola foto» (Codex r4 #1): lo que se aparta sale de la MISMA foto que se guarda en el vale (`modifiersSnapshot[].inventario`),
  // no de una segunda lectura del extra: si el dueño lo cambia entre las dos, apartar B y consumir A descontaría los dos.
  const fotos = snapshots.flatMap(line => (line.modifiersSnapshot ?? []).map(m => m.inventario).filter((f): f is InventarioDelExtra => !!f))
  const rawIds = [...new Set(fotos.map(f => f.rawMaterialId).filter((id): id is string => !!id))]
  const linkedIds = [...new Set(fotos.map(f => f.linkedProductId).filter((id): id is string => !!id))]
  const [rawsDeFoto, ligadosDeFoto] = await Promise.all([
    rawIds.length
      ? prisma.rawMaterial.findMany({
          where: { id: { in: rawIds }, venueId },
          select: { id: true, name: true, unit: true },
          take: rawIds.length,
        })
      : [],
    linkedIds.length
      ? prisma.product.findMany({
          where: { id: { in: linkedIds }, venueId },
          select: LINKED_PRODUCT_INVENTORY_SELECT,
          take: linkedIds.length,
        })
      : [],
  ])
  const rawById = new Map(rawsDeFoto.map(r => [r.id, r]))
  const ligadoById = new Map(ligadosDeFoto.map(p => [p.id, p]))
  // Una entrada por VEZ elegida (encargo a508f4): con «2 de Cochinita» se apartan dos porciones, como consume el cobro (un renglón
  // por vez). Antes se recorría el catálogo (una fila por extra) y se apartaba una sola.
  const extrasDeLaLinea = (lineIndex: number) =>
    (inputs[lineIndex].modifierIds ?? [])
      .flatMap(id => {
        const modifier = modifiers.find(candidate => candidate.id === id)
        return modifier ? [modifier] : []
      })
      .map(modifier => {
        const foto = snapshots[lineIndex]?.modifiersSnapshot?.find(m => m.modifierId === modifier.id)?.inventario
        if (!foto) return modifier
        return {
          ...modifier,
          rawMaterial: foto.rawMaterialId ? (rawById.get(foto.rawMaterialId) ?? null) : null,
          quantityPerUnit: foto.quantityPerUnit != null ? new Prisma.Decimal(foto.quantityPerUnit) : null,
          unit: foto.unit as typeof modifier.unit,
          inventoryMode: (foto.inventoryMode ?? modifier.inventoryMode) as typeof modifier.inventoryMode,
          linkedProduct: foto.linkedProductId ? (ligadoById.get(foto.linkedProductId) ?? null) : null,
        }
      })

  const specs: ReservationSpec[] = []
  snapshots.forEach((snapshot, lineIndex) => {
    const product = products.find(candidate => candidate.id === snapshot.productId)
    if (!product) return
    const effectiveQuantity = new Prisma.Decimal(snapshot.weightKg ?? snapshot.quantity)

    // Los extras se apartan aunque el platillo principal no lleve inventario, igual que en el cobro (Codex r2 #3, encargo 27771e): antes
    // un principal sin inventario saltaba también sus extras, y al cobrar se consumían sin haberse apartado. Además, así la reserva es
    // la foto EXACTA de lo que el extra descontaba al emitir (`esExtraApartable`, usado al consumir).
    const extras = extrasDeLaLinea(lineIndex)
    // Un apartado de 0 (un extra viejo guardado en 0.000) no se crea: el cobro tampoco lo descuenta y trabaría el vale (Codex D1 r1 #2).
    const apartar = (spec: ReservationSpec) => {
      if (spec.quantityBaseUnits.gt(0)) specs.push(spec)
    }
    for (const modifier of extras) {
      // Extra ligado a un platillo: 1 porción por pieza del renglón (en una línea pesada la cantidad es 1: es por renglón).
      for (const target of linkedProductTargets(venueId, modifier.linkedProduct, new Prisma.Decimal(snapshot.quantity))) {
        specs.push({ lineIndex, ...target })
      }
      // Aquí sólo la ADICIÓN. Una SUSTITUCIÓN la aparta el renglón de receta que reemplaza (abajo), con la misma regla del cobro y de la
      // venta normal: sin receta que la use (producto por piezas, renglón opcional o grupo sin ligar) no baja nada (hz:090f52b0:D1).
      // Sin unidad, la del insumo, como la descuenta el cobro.
      if (modifier.inventoryMode !== 'ADDITION' || !modifier.rawMaterial || !modifier.quantityPerUnit) continue
      apartar(
        apartadoDelExtra(
          lineIndex,
          modifier.rawMaterial,
          modifier.quantityPerUnit,
          modifier.unit ?? modifier.rawMaterial.unit,
          effectiveQuantity,
        ),
      )
    }

    if (!product.trackInventory) return
    const metodo = metodoDeInventario(product)

    if (metodo === 'QUANTITY') {
      if (!product.inventory) {
        throw domainError(409, 'AREA_TICKET_INVENTORY_MISSING', `No existe inventario para "${product.name}".`)
      }
      specs.push({
        lineIndex,
        inventoryKind: AreaTicketInventoryTarget.QUANTITY_INVENTORY,
        inventoryId: product.inventory.id,
        quantityBaseUnits: effectiveQuantity,
        label: product.name,
      })
    } else if (metodo === 'RECIPE') {
      if (!product.recipe) {
        throw domainError(409, 'AREA_TICKET_INVENTORY_MISSING', `No existe receta para "${product.name}".`)
      }
      // Cada vez elegida de una sustitución del grupo ligado aparta lo suyo en vez de la base, UNA vez aunque reemplace dos renglones: el
      // mismo filtro y la misma cuenta que `buildUnreservedAreaOrderInventoryDemands` (con insumo y cantidad; sin unidad, la del insumo).
      // Sin ninguna, se aparta la base (hz:090f52b0:D1; Codex r1 #1).
      const sustituidas = new Set<number>() // por posición: «2 de Cochinita» son dos veces del mismo extra
      for (const recipeLine of product.recipe.lines) {
        if (recipeLine.isOptional) continue
        let sustituida = false
        extras.forEach((modifier, posicion) => {
          if (
            recipeLine.isVariable &&
            recipeLine.linkedModifierGroupId &&
            modifier.groupId === recipeLine.linkedModifierGroupId &&
            modifier.inventoryMode === 'SUBSTITUTION' &&
            modifier.rawMaterial &&
            modifier.quantityPerUnit
          ) {
            sustituidas.add(posicion)
            sustituida = true
          }
        })
        if (sustituida) continue
        const perSale = porPorcion(
          convertUnit(recipeLine.quantity, recipeLine.unit, recipeLine.rawMaterial.unit),
          product.recipe.portionYield,
        ) // D13
        apartar({
          lineIndex,
          inventoryKind: AreaTicketInventoryTarget.RAW_MATERIAL,
          inventoryId: recipeLine.rawMaterial.id,
          quantityBaseUnits: paraElAlmacen(perSale.mul(effectiveQuantity)),
          label: recipeLine.rawMaterial.name,
        })
      }
      for (const posicion of sustituidas) {
        const sust = extras[posicion]
        apartar(
          apartadoDelExtra(lineIndex, sust.rawMaterial!, sust.quantityPerUnit!, sust.unit ?? sust.rawMaterial!.unit, effectiveQuantity),
        )
      }
    }
  })

  const aggregated = new Map<string, ReservationSpec>()
  for (const spec of specs) {
    const key = `${spec.lineIndex}:${spec.inventoryKind}:${spec.inventoryId}`
    const current = aggregated.get(key)
    if (current) current.quantityBaseUnits = current.quantityBaseUnits.add(spec.quantityBaseUnits)
    else aggregated.set(key, { ...spec })
  }
  return [...aggregated.values()]
}

async function lockAndValidateReservations(
  tx: Prisma.TransactionClient,
  venueId: string,
  specs: ReservationSpec[],
  exigirExistencia: boolean,
): Promise<void> {
  const targets = [...new Map(specs.map(spec => [`${spec.inventoryKind}:${spec.inventoryId}`, spec])).values()].sort((a, b) =>
    `${a.inventoryKind}:${a.inventoryId}`.localeCompare(`${b.inventoryKind}:${b.inventoryId}`),
  )

  for (const target of targets) {
    const rows =
      target.inventoryKind === AreaTicketInventoryTarget.QUANTITY_INVENTORY
        ? await tx.$queryRaw<Array<{ id: string; currentStock: Prisma.Decimal }>>`
            SELECT id, "currentStock"
            FROM "Inventory"
            WHERE id = ${target.inventoryId} AND "venueId" = ${venueId}
            FOR UPDATE
          `
        : await tx.$queryRaw<Array<{ id: string; currentStock: Prisma.Decimal }>>`
            SELECT id, "currentStock"
            FROM "RawMaterial"
            WHERE id = ${target.inventoryId} AND "venueId" = ${venueId}
            FOR UPDATE
          `
    if (rows.length !== 1) {
      throw domainError(409, 'AREA_TICKET_INVENTORY_MISSING', `No se encontró inventario para "${target.label}".`)
    }
    if (!exigirExistencia) continue

    const requested = specs
      .filter(spec => spec.inventoryKind === target.inventoryKind && spec.inventoryId === target.inventoryId)
      .reduce((sum, spec) => sum.add(spec.quantityBaseUnits), new Prisma.Decimal(0))
    const reserved = await tx.areaTicketInventoryReservation.aggregate({
      where: {
        venueId,
        inventoryKind: target.inventoryKind,
        inventoryId: target.inventoryId,
        status: AreaTicketInventoryReservationStatus.ACTIVE,
      },
      _sum: { quantityBaseUnits: true },
    })
    const available = new Prisma.Decimal(rows[0].currentStock).sub(reserved._sum.quantityBaseUnits ?? 0)
    if (available.lessThan(requested)) {
      throw domainError(
        409,
        'AREA_TICKET_INSUFFICIENT_STOCK',
        `No hay existencia suficiente de "${target.label}". Disponible: ${disponibleEnTexto(available)}; requerida: ${quantity(requested)}.`,
      )
    }
  }
}

export async function issueAreaTicket(venueId: string, input: IssueAreaTicketInput) {
  const idempotencyKey = requireIdempotencyKey(input.idempotencyKey)
  const existing = await prisma.areaTicket.findUnique({
    where: { venueId_idempotencyKey: { venueId, idempotencyKey } },
    include: ticketInclude,
  })
  if (existing) {
    assertIssueIdempotencyMatch(existing, input.lines)
    return mapTicket(existing)
  }

  await assertVenueSalesEnabled(venueId)
  const [settings, terminal] = await Promise.all([assertAreaTicketsEnabled(venueId), resolveTerminal(venueId, input.deviceUid)])
  if (!terminal.canIssueAreaTickets || !terminal.fulfillmentAreaId || !terminal.fulfillmentArea?.active) {
    throw new ForbiddenError('Esta terminal no está configurada para emitir vales de un área activa.', 'TERMINAL_AREA_MISMATCH')
  }
  // El guard de arriba ya garantiza que ambos existen, pero TypeScript descarta el
  // estrechamiento de PROPIEDADES al entrar al callback de `prisma.$transaction`
  // (podrían mutar entre el chequeo y la ejecución). Fijarlos aquí es lo que hace
  // que adentro se lean sin `!`: la garantía queda en una constante, no en una
  // aserción que nadie vuelve a verificar.
  const fulfillmentAreaId = terminal.fulfillmentAreaId
  const fulfillmentArea = terminal.fulfillmentArea
  // Ruta vigente AL EMITIR — se congela en el vale (y, si aplica, en su settlement).
  // Cambiar la ruta del área después no reescribe vales ya emitidos.
  const isExternal = fulfillmentArea.settlementRoute === AreaSettlementRoute.EXTERNAL
  const staffId = await validateStaffVenue(input.staffId ?? undefined, venueId)
  const normalizedItems = normalizeIssueLines(input.lines)
  // 🔴 D11: un descuento con tope de usos no entra a un vale (`descuentoConTopeEnVales.ts`): lo revisa `buildOrderItemsData` con la
  // misma lectura que calcula la rebaja, antes de validar el descuento y de escribir nada. La ruta EXTERNAL sigue con su propio rechazo.
  // Si con esta llave ya hay un vale (el primer POST terminó mientras éste revisaba), se devuelve ése: la misma llave no da éxito y 400.
  // hz:2790c379:D8: el papel sale con el precio que vio el cliente en la tablet del área, como Mostrador y Mesas; nunca rechaza (lo que se
  // cobrará queda escrito en el papel). La caja externa no: la cobra otro sistema a su precio y el papel sólo es una referencia.
  const horaDeLaVenta = new Date()
  let construido: Awaited<ReturnType<typeof buildOrderItemsData>>
  try {
    construido = await buildOrderItemsData(
      venueId,
      normalizedItems,
      fulfillmentAreaId,
      isExternal ? undefined : { horaDeLaVenta, rechazarSiNoSeReconoce: false },
      undefined,
      input,
      isExternal ? undefined : { sinDescuentosConTope: 'VALE' },
    )
  } catch (error) {
    if (!esRechazoPorTopeEnVales(error)) throw error
    const ganador = await prisma.areaTicket.findUnique({
      where: { venueId_idempotencyKey: { venueId, idempotencyKey } },
      include: ticketInclude,
    })
    if (!ganador) throw error
    assertIssueIdempotencyMatch(ganador, input.lines)
    return mapTicket(ganador)
  }
  const { itemsData, subtotal, itemDiscountTotal, modifierSkus, modifierInventory, discounts, preciosRespetados } = construido
  const snapshots = buildSnapshotLines(input.lines, itemsData, modifierSkus, modifierInventory)
  // D4 (18-nov): el motivo del descuento se congela en el renglón (sólo si lleva descuento, como `buildOrderItemsData`).
  const motivos = snapshots.map((snapshot, index) =>
    snapshot.appliedDiscountId ? motivoDelDescuento(input.lines[index]?.discountReason, input.lines[index]?.discountReasonComment) : {},
  )
  if (isExternal) assertExternalRouteIssuable(snapshots)
  const snapshotHash = canonicalSnapshotHash('MXN', snapshots)
  const total = new Prisma.Decimal(subtotal).sub(itemDiscountTotal)
  // Caja externa: emitir = consumir (enmienda E3), también con «Consumir al pagar» (NONE, el default): Avoqado nunca ve ese cobro y sin
  // esto el inventario no bajaba nunca (hz:090f52b0:D3). Sólo «Reservar al emitir» exige existencia; si no, queda en negativo (D14, D16).
  const exigirExistencia = settings.inventoryReservationMode === AreaTicketInventoryReservationMode.HOLD_AVAILABLE_STOCK
  const reservationSpecs = isExternal || exigirExistencia ? await buildReservationSpecs(venueId, input.lines, snapshots) : []
  const expiresAt =
    settings.ticketExpiryPolicy === 'FIXED_DURATION' && settings.ticketExpiryMinutes
      ? new Date(Date.now() + settings.ticketExpiryMinutes * 60_000)
      : null

  let created: any
  for (let collisionAttempt = 0; collisionAttempt < 5; collisionAttempt++) {
    const code = generateOpaqueCode(9)
    try {
      // Dos vales a la vez del mismo inventario chocan (40001), o se traban con una venta normal, que toma el lote antes que el insumo
      // (40P01): se repite completa. Lo que sale de aquí sale de su retorno.
      created = await withSerializableRetry(
        async tx => {
          if (reservationSpecs.length > 0) {
            await lockAndValidateReservations(tx, venueId, reservationSpecs, exigirExistencia)
          }
          const ticket = await tx.areaTicket.create({
            data: {
              venueId,
              fulfillmentAreaId,
              fulfillmentModeSnapshot: fulfillmentArea.fulfillmentMode,
              settlementRoute: fulfillmentArea.settlementRoute,
              sourceTerminalId: terminal.id,
              issuedByStaffId: staffId ?? null,
              code,
              idempotencyKey,
              currency: 'MXN',
              subtotal: new Prisma.Decimal(subtotal),
              discountAmount: new Prisma.Decimal(itemDiscountTotal),
              taxAmount: new Prisma.Decimal(0),
              total,
              pricingSnapshotHash: snapshotHash,
              expiresAt,
            },
          })
          // D4: quién aprobó un descuento con «Requiere aprobación» = la sesión con permiso propio (aquí no hay PIN), como los sueltos.
          const aprobo =
            input.aprobacionDelDescuento && discounts.some(pideAprobacionDeGerente)
              ? await membresiaDeLaSesion(tx, venueId, input.performedBy)
              : null
          // D27: el descuento puesto a mano en un producto, con permiso propio o con el código del gerente de ESE renglón.
          const juicio = await juzgarDescuentosDeRenglonEnTx(tx, venueId, input, ticket.id, false, input.lines, discounts)
          const createdLines: Array<{ id: string }> = []
          for (const [index, snapshot] of snapshots.entries()) {
            const descuento = discounts.find(d => d.id === snapshot.appliedDiscountId)
            createdLines.push(
              await tx.areaTicketLine.create({
                data: {
                  areaTicketId: ticket.id,
                  clientLineId: snapshot.clientLineId,
                  productId: snapshot.productId,
                  productNameSnapshot: snapshot.productNameSnapshot,
                  skuSnapshot: snapshot.skuSnapshot,
                  categoryNameSnapshot: snapshot.categoryNameSnapshot,
                  modifiersSnapshot: snapshot.modifiersSnapshot as unknown as Prisma.InputJsonValue,
                  quantity: new Prisma.Decimal(snapshot.quantity),
                  weightKg: snapshot.weightKg == null ? null : new Prisma.Decimal(snapshot.weightKg),
                  unitPrice: new Prisma.Decimal(snapshot.unitPrice),
                  discountAmount: new Prisma.Decimal(snapshot.discountAmount),
                  appliedDiscountId: snapshot.appliedDiscountId,
                  discountReason: motivos[index].reason ?? null,
                  discountReasonComment: motivos[index].reasonComment ?? null,
                  discountAuthorizedById:
                    aprobo && pideAprobacionDeGerente(descuento)
                      ? aprobo
                      : ((descuento && juicio.firmas.get(descuento.id)?.autorizadoPor) ?? null),
                  taxAmount: new Prisma.Decimal(snapshot.taxAmount),
                  total: new Prisma.Decimal(snapshot.total),
                  notes: snapshot.notes,
                },
              }),
            )
          }
          for (const snapshot of snapshots) {
            const descuento = discounts.find(d => d.id === snapshot.appliedDiscountId)
            if (!descuento || !juicio.sinPermiso.has(descuento.id)) continue
            await anotarRenglonSinPermisoEnTx(tx, {
              venueId,
              entity: 'AreaTicket',
              entityId: ticket.id,
              staffId: input.performedBy ?? null,
              aplicadoPor: await membresiaDeLaSesion(tx, venueId, input.performedBy),
              discount: descuento,
              pesos: Number(snapshot.discountAmount),
              enLaCola: false,
            })
          }
          if (isExternal) {
            await tx.areaTicketExternalSettlement.create({
              data: {
                venueId,
                areaTicketId: ticket.id,
                status: AreaTicketExternalSettlementStatus.PENDING,
                handoffState: AreaTicketExternalHandoffState.PENDING,
                // Se congela: la política puede cambiar mañana, este vale se emitió bajo la de hoy.
                confirmationMode: fulfillmentArea.externalConfirmationMode,
                referenceAmount: total,
                idempotencyKey,
              },
            })
          }
          if (reservationSpecs.length > 0) {
            if (isExternal) {
              // El producto ya salió del área al emitir (enmienda E3): la reserva nace
              // CONSUMIDA con su movimiento en esta misma transacción, en vez de ACTIVA
              // a la espera de un pago que Avoqado nunca observa (cobra otra caja).
              await consumeReservationsAtIssue(
                tx,
                venueId,
                ticket.id,
                reservationSpecs.map(spec => ({ ...spec, areaTicketLineId: createdLines[spec.lineIndex].id })),
                staffId ?? undefined,
                !exigirExistencia,
              )
            } else {
              await tx.areaTicketInventoryReservation.createMany({
                data: reservationSpecs.map(spec => ({
                  venueId,
                  areaTicketId: ticket.id,
                  areaTicketLineId: createdLines[spec.lineIndex].id,
                  inventoryKind: spec.inventoryKind,
                  inventoryId: spec.inventoryId,
                  quantityBaseUnits: spec.quantityBaseUnits,
                })),
              })
            }
          }
          // Un precio respetado nunca queda sin rastro: va con el vale o no hay vale.
          if (preciosRespetados.length > 0) {
            await writeLegacyActivityAuditTx(tx, {
              staffId: staffId ?? null,
              venueId,
              action: 'ORDER_PREVIOUS_PRICE_HONORED',
              entity: 'AreaTicket',
              entityId: ticket.id,
              data: { code, horaDeLaVenta: horaDeLaVenta.toISOString(), lineas: preciosRespetados },
            })
          }
          return tx.areaTicket.findUniqueOrThrow({ where: { id: ticket.id }, include: ticketInclude })
        },
        { timeoutMs: 5_000, reintentarInterbloqueo: true, etiqueta: 'issueAreaTicket' },
      )
      break
    } catch (error: any) {
      // Otro envío con esta misma llave ganó: se devuelve su vale, venga el choque como venga. Con la última pieza el que pierde no
      // llega a la llave única (P2002): en su reintento ve la existencia que el ganador ya se llevó (Codex D3 r1 #2).
      const winner = await prisma.areaTicket.findUnique({
        where: { venueId_idempotencyKey: { venueId, idempotencyKey } },
        include: ticketInclude,
      })
      if (winner) {
        assertIssueIdempotencyMatch(winner, input.lines)
        return mapTicket(winner)
      }
      if (error?.code === 'P2002') continue
      throw error
    }
  }
  if (!created) {
    throw domainError(503, 'AREA_TICKET_CODE_EXHAUSTED', 'No fue posible generar un código único. Intenta de nuevo.')
  }

  void logAction({
    staffId,
    venueId,
    action: 'AREA_TICKET_ISSUED',
    entity: 'AreaTicket',
    entityId: created.id,
    data: { code: created.code, fulfillmentAreaId: created.fulfillmentAreaId, total: money(created.total) },
  })
  logger.info(`[AREA TICKETS v7] Vale emitido ${created.code}`, { venueId, ticketId: created.id })
  return mapTicket(created)
}

// Estados donde la otra caja YA cobró este vale, o se dio por cobrado sin que
// nadie lo verificara — cancelar en cualquiera de estos dispara la reversa de
// inventario (más abajo) sobre una venta que probablemente SÍ ocurrió.
// CONFIRMED y DISCREPANCY: alguien AFIRMÓ que la otra caja cobró (con o sin
// diferencia de importe, §caja externa fase 1 Task 7) — la devolución se hace
// ahí, no aquí. ASSUMED: se dio por cobrado sin verificar — cancelar directo
// sobre ese estado revertiría inventario de una venta que nadie ni confirmó
// ni negó; la salida es declarar primero, con `markExternalNotCharged`
// (archivo hermano, Task 8), que la otra caja NO cobró — eso mueve el
// settlement a NOT_CHARGED, y ahí sí se puede cancelar. Amplía el guard
// original de esta función (sólo CONFIRMED), que quedó corto en cuanto
// DISCREPANCY y ASSUMED se volvieron estados alcanzables (Task 7).
// Exportada (no module-private) porque es el criterio de elegibilidad de TODA la ruta
// externa y ya se consume desde fuera de este archivo: `getOperations`
// (`areaTicket.dashboard.service.ts`) lo necesita para que el panel de operación de la
// oficina vea la misma cola que el piso. Una segunda lista literal en otro archivo
// podría divergir en silencio, que es justo lo que la revisión de la Task 10 señaló
// como el valor de tener UNA sola constante.
export const YA_COBRADO_AFUERA: AreaTicketExternalSettlementStatus[] = [
  AreaTicketExternalSettlementStatus.CONFIRMED,
  AreaTicketExternalSettlementStatus.DISCREPANCY,
  AreaTicketExternalSettlementStatus.ASSUMED,
]

// Un solo constructor para los DOS puntos del guard (abajo) — así no pueden
// divergir en el mensaje. ASSUMED recibe una instrucción distinta de
// CONFIRMED/DISCREPANCY: para ASSUMED nadie ha AFIRMADO un cobro todavía
// (sólo se dio por hecho), así que decirle al usuario "la devolución se hace
// ahí" presupondría un cobro que nadie confirmó — lo correcto es señalar el
// paso previo real (`markExternalNotCharged`).
function buildExternalAlreadyChargedError(status: AreaTicketExternalSettlementStatus): AppError {
  if (status === AreaTicketExternalSettlementStatus.ASSUMED) {
    return domainError(
      409,
      'AREA_TICKET_EXTERNAL_ALREADY_CHARGED',
      'Este vale se dio por cobrado en la caja externa sin confirmarse. Antes de cancelarlo, declara si en realidad no se cobró.',
    )
  }
  return domainError(409, 'AREA_TICKET_EXTERNAL_ALREADY_CHARGED', 'Este vale ya se cobró en la caja externa. El reembolso se hace ahí.')
}

/**
 * Cancela un vale ISSUED — el único estado cancelable hoy. No existía ninguna
 * cancelación a nivel de vale individual antes de este cambio (sólo
 * `cancelAreaTicketCheckout`, que cancela una SESIÓN de caja completa y nunca
 * tocó `AreaTicketInventoryReservation`); esta función es nueva.
 *
 * Reservas `ACTIVE` (ruta AVOQADO, todavía sin pagar) sólo se sueltan — nunca
 * tocaron `currentStock` (son un hold validado contra el DISPONIBLE, ver
 * `lockAndValidateReservations`), así que soltarlas es 100% seguro.
 *
 * Reservas `CONSUMED` (ruta EXTERNAL, consumidas al emitir — Task 4) SÍ movieron
 * stock de verdad, así que revertirlas es la parte peligrosa de esta función:
 * o se devuelve el producto a existencia, o se registra como merma
 * (`VenueAreaTicketSettings.recordWasteOnCancel`) y el stock se queda como está.
 *
 * Idempotencia en DOS capas: (1) si el vale ya está CANCELLED, se corta antes
 * de tocar nada — ni siquiera se reabre la transacción; (2) por si acaso, cada
 * reserva revisa su propio `reversalMovementId` antes de moverse. Un vale sólo
 * se puede cancelar una vez, así que en la práctica la capa (1) sola ya
 * garantiza "una sola reversa" — la (2) es la misma defensa en profundidad que
 * pidió el brief.
 */
export async function cancelAreaTicket(venueId: string, ticketId: string, input: CancelAreaTicketInput) {
  const idempotencyKey = requireIdempotencyKey(input.idempotencyKey)
  const reason = input.reason?.trim()
  if (!reason) {
    throw new BadRequestError('Escribe por qué se cancela este vale.')
  }
  await assertAreaTicketsEnabled(venueId)
  // Sólo valida que el dispositivo pertenezca a este venue — igual que el
  // resto de las mutaciones de este archivo. No exige `canIssueAreaTickets`:
  // el brief no pide esa restricción y añadirla sin que nadie la pidiera
  // arriesgaba bloquear una llamada legítima que mis propios tests no
  // ejercitarían (yo mismo elijo qué probar).
  await resolveTerminal(venueId, input.deviceUid)
  const staffId = await validateStaffVenue(input.staffId ?? undefined, venueId)

  const existing = await prisma.areaTicket.findFirst({
    where: { id: ticketId, venueId },
    select: { id: true, status: true, externalSettlement: { select: { status: true } } },
  })
  if (!existing) {
    throw domainError(404, 'AREA_TICKET_NOT_FOUND', 'No encontramos ese vale en esta sucursal.')
  }
  if (existing.status === AreaTicketStatus.CANCELLED) {
    // Idempotente: ya cancelado. Ni siquiera se reabre la transacción — el
    // trabajo de reversa ya ocurrió (o nunca hizo falta) la primera vez.
    return mapTicket(await prisma.areaTicket.findUniqueOrThrow({ where: { id: ticketId }, include: ticketInclude }))
  }
  if (existing.externalSettlement && YA_COBRADO_AFUERA.includes(existing.externalSettlement.status)) {
    throw buildExternalAlreadyChargedError(existing.externalSettlement.status)
  }
  if (existing.status !== AreaTicketStatus.ISSUED) {
    throw domainError(409, 'AREA_TICKET_CANNOT_CANCEL', `Este vale está en estado ${existing.status} y no admite cancelación.`)
  }

  const settings = await getSettingsRecord(venueId)
  const wastes = settings?.recordWasteOnCancel === true

  const cancelled = await prisma.$transaction(async tx => {
    // Lotes con importe (hz:77bc0e80:D41): UNA lectura del modo por cancelación; baja a cada reserva que regresa.
    const { prendido } = await modoDeLotesEnTx(tx)
    // Mismo patrón que cancelAreaTicketCheckout: lock pesimista + relectura
    // dentro de la tx. Dos cancelaciones concurrentes del MISMO vale se
    // serializan aquí — la segunda ve el estado ya actualizado por la primera
    // y toma la rama idempotente de abajo.
    await tx.$queryRaw`SELECT id FROM "AreaTicket" WHERE id = ${ticketId} AND "venueId" = ${venueId} FOR UPDATE`
    const fresh = await tx.areaTicket.findFirst({
      where: { id: ticketId, venueId },
      include: { externalSettlement: { select: { status: true } } },
    })
    if (!fresh) throw new NotFoundError('No encontramos ese vale en esta sucursal.')
    if (fresh.status === AreaTicketStatus.CANCELLED) {
      return tx.areaTicket.findUniqueOrThrow({ where: { id: ticketId }, include: ticketInclude })
    }
    if (fresh.externalSettlement && YA_COBRADO_AFUERA.includes(fresh.externalSettlement.status)) {
      throw buildExternalAlreadyChargedError(fresh.externalSettlement.status)
    }
    if (fresh.status !== AreaTicketStatus.ISSUED) {
      throw domainError(409, 'AREA_TICKET_CANNOT_CANCEL', `Este vale está en estado ${fresh.status} y no admite cancelación.`)
    }

    const reservations = await tx.areaTicketInventoryReservation.findMany({
      where: {
        areaTicketId: ticketId,
        venueId,
        status: { in: [AreaTicketInventoryReservationStatus.ACTIVE, AreaTicketInventoryReservationStatus.CONSUMED] },
      },
      orderBy: [{ inventoryKind: 'asc' }, { inventoryId: 'asc' }, { id: 'asc' }],
    })

    for (const reservation of reservations) {
      if (reservation.status === AreaTicketInventoryReservationStatus.CONSUMED) {
        // Ya revertida: un reintento no debe volver a mover inventario.
        if (reservation.reversalMovementId) continue
        if (reservation.inventoryKind === AreaTicketInventoryTarget.QUANTITY_INVENTORY) {
          await releaseQuantityReservation(tx, venueId, reservation, ticketId, wastes, staffId ?? undefined)
        } else {
          await releaseRawMaterialReservation(tx, venueId, reservation, ticketId, wastes, prendido, staffId ?? undefined)
        }
      } else {
        // ACTIVE: la ruta AVOQADO reserva sin pagar todavía. Nunca tocó
        // currentStock (es sólo un hold), así que soltarla no mueve
        // inventario — sólo libera el cupo para que otra venta lo use.
        await tx.areaTicketInventoryReservation.update({
          where: { id: reservation.id },
          data: { status: AreaTicketInventoryReservationStatus.RELEASED, releasedAt: new Date() },
        })
      }
    }

    await tx.areaTicket.update({
      where: { id: ticketId },
      data: { status: AreaTicketStatus.CANCELLED, cancelledAt: new Date(), version: { increment: 1 } },
    })

    return tx.areaTicket.findUniqueOrThrow({ where: { id: ticketId }, include: ticketInclude })
  })

  void logAction({
    staffId,
    venueId,
    action: 'AREA_TICKET_CANCELLED',
    entity: 'AreaTicket',
    entityId: ticketId,
    // El idempotencyKey de ESTA llamada queda en la bitácora para trazabilidad
    // — el ancla real contra doble-reversa es `reversalMovementId` por
    // reserva (columna @unique, Task 1), no esta llave.
    data: { reason, idempotencyKey, settlementRoute: cancelled.settlementRoute, recordedAsWaste: wastes },
  })
  logger.info(`[AREA TICKETS v7] Vale cancelado ${cancelled.code}`, { venueId, ticketId })
  return mapTicket(cancelled)
}

async function loadCheckout(venueId: string, sessionId: string) {
  const session = await prisma.areaTicketCheckoutSession.findFirst({
    where: { id: sessionId, venueId },
    include: checkoutInclude,
  })
  if (!session) throw new NotFoundError('La sesión de caja no existe.')
  return session
}

/**
 * 🔴 D3 (2-nov-2026, Codex r1 #3 y r2): quitarle la caja a un aparato le impide EMPEZAR cobros, no CERRAR los suyos. `close` =
 * consultar el cobro o un intento, soltar vales y cancelar: la propia terminal de la sesión lo hace aunque ya no sea caja, para que
 * un cobro a medias o un intento UNKNOWN no se quede sin quien lo aclare. `continue` (agregar vales, latido, armar la venta, preparar
 * un pago) sigue pidiendo caja. Otra terminal nunca toca una sesión ajena.
 */
export type CheckoutTerminalUse = 'continue' | 'close'

export function checkoutTerminalMismatch(
  terminal: { id: string; canCheckoutAreaTickets: boolean },
  session: { terminalId: string },
  use: CheckoutTerminalUse,
): boolean {
  if (terminal.id !== session.terminalId) return true
  return use === 'continue' && !terminal.canCheckoutAreaTickets
}

async function assertCheckoutTerminal(
  venueId: string,
  session: { terminalId: string },
  deviceUid: string,
  use: CheckoutTerminalUse = 'continue',
) {
  const terminal = await resolveTerminal(venueId, deviceUid)
  if (checkoutTerminalMismatch(terminal, session, use)) {
    throw new ForbiddenError('Esta sesión pertenece a otra caja o la terminal no puede cobrar vales.', 'CHECKOUT_TERMINAL_MISMATCH')
  }
  return terminal
}

export async function createAreaTicketCheckout(venueId: string, input: CreateCheckoutInput) {
  const idempotencyKey = requireIdempotencyKey(input.idempotencyKey)
  const existing = await prisma.areaTicketCheckoutSession.findUnique({
    where: { venueId_idempotencyKey: { venueId, idempotencyKey } },
    include: checkoutInclude,
  })
  if (existing) return mapCheckout(existing)

  const [settings, terminal] = await Promise.all([assertAreaTicketsEnabled(venueId), resolveTerminal(venueId, input.deviceUid)])
  if (!terminal.canCheckoutAreaTickets) {
    throw new ForbiddenError('Esta terminal no está configurada como caja de vales.', 'CHECKOUT_TERMINAL_MISMATCH')
  }
  const staffId = await validateStaffVenue(input.staffId ?? undefined, venueId)
  const now = new Date()
  const expiresAt = new Date(now.getTime() + settings.checkoutSessionMaxAgeMinutes * 60_000)

  try {
    const session = await prisma.areaTicketCheckoutSession.create({
      data: {
        venueId,
        terminalId: terminal.id,
        staffId: staffId ?? null,
        idempotencyKey,
        lastHeartbeatAt: now,
        expiresAt,
      },
      include: checkoutInclude,
    })
    void logAction({
      staffId,
      venueId,
      action: 'AREA_TICKET_CHECKOUT_CREATED',
      entity: 'AreaTicketCheckoutSession',
      entityId: session.id,
      data: { terminalId: terminal.id, expiresAt },
    })
    return mapCheckout(session)
  } catch (error: any) {
    if (error?.code === 'P2002') {
      const winner = await prisma.areaTicketCheckoutSession.findUnique({
        where: { venueId_idempotencyKey: { venueId, idempotencyKey } },
        include: checkoutInclude,
      })
      if (winner) return mapCheckout(winner)
    }
    throw error
  }
}

async function releaseExpiredClaims(tx: Prisma.TransactionClient, venueId: string, sessionId: string, now: Date) {
  const stale = await tx.areaTicketCheckoutSession.findFirst({
    where: { id: sessionId, venueId, status: AreaTicketCheckoutStatus.OPEN, expiresAt: { lte: now } },
    select: { id: true, version: true },
  })
  if (!stale) return false
  const expired = await tx.areaTicketCheckoutSession.updateMany({
    where: { id: stale.id, venueId, status: AreaTicketCheckoutStatus.OPEN, version: stale.version, expiresAt: { lte: now } },
    data: { status: AreaTicketCheckoutStatus.EXPIRED, version: { increment: 1 } },
  })
  if (expired.count === 0) return false
  await tx.areaTicket.updateMany({
    where: { venueId, checkoutSessionId: stale.id, status: AreaTicketStatus.CLAIMED },
    data: {
      status: AreaTicketStatus.ISSUED,
      checkoutSessionId: null,
      claimedAt: null,
      claimExpiresAt: null,
      version: { increment: 1 },
    },
  })
  return true
}

export async function addTicketToCheckout(venueId: string, sessionId: string, ticketCode: string, input: CheckoutMutationInput) {
  requireIdempotencyKey(input.idempotencyKey)
  const session = await loadCheckout(venueId, sessionId)
  await assertCheckoutTerminal(venueId, session, input.deviceUid)
  const settings = await assertAreaTicketsEnabled(venueId)

  await withSerializableRetry(async tx => {
    const now = new Date()
    await tx.$queryRaw`SELECT id FROM "AreaTicketCheckoutSession" WHERE id = ${sessionId} AND "venueId" = ${venueId} FOR UPDATE`
    const current = await tx.areaTicketCheckoutSession.findFirst({
      where: { id: sessionId, venueId },
      select: { id: true, status: true, version: true, expiresAt: true, terminalId: true },
    })
    if (!current) throw new NotFoundError('La sesión de caja no existe.')
    if (current.expiresAt <= now && current.status === AreaTicketCheckoutStatus.OPEN) {
      await releaseExpiredClaims(tx, venueId, current.id, now)
      throw domainError(409, 'CHECKOUT_SESSION_STALE', 'La sesión de caja venció. Abre una nueva.')
    }
    if (current.status !== AreaTicketCheckoutStatus.OPEN) {
      throw domainError(409, 'CHECKOUT_SESSION_FROZEN', 'La sesión ya se congeló y no admite más vales.')
    }

    await tx.$queryRaw`SELECT id FROM "AreaTicket" WHERE "venueId" = ${venueId} AND code = ${ticketCode.trim()} FOR UPDATE`
    let ticket = await tx.areaTicket.findUnique({
      where: { venueId_code: { venueId, code: ticketCode.trim() } },
      select: {
        id: true,
        status: true,
        version: true,
        checkoutSessionId: true,
        expiresAt: true,
        claimExpiresAt: true,
        settlementRoute: true,
      },
    })
    if (!ticket) {
      throw domainError(404, 'AREA_TICKET_NOT_FOUND', 'No encontramos ese vale en esta sucursal.')
    }
    // Un vale EXTERNAL se cobra en la caja del otro POS, nunca en una de Avoqado.
    // El CHECK "area_ticket_external_no_avoqado_circuit" ya lo impide en la base
    // (un vale EXTERNAL no puede traer checkoutSessionId ni status CLAIMED), pero
    // dejar que este código llegue al updateMany de abajo convierte esa defensa en
    // un 500 crudo de Postgres para el cajero. Rechazar aquí, ANTES de cualquier
    // escritura, es la puerta — el CHECK sigue siendo la red.
    if (ticket.settlementRoute === AreaSettlementRoute.EXTERNAL) {
      throw domainError(409, 'AREA_TICKET_IS_EXTERNAL', 'Este vale se cobra en la caja externa, no en Avoqado.')
    }
    if (ticket.checkoutSessionId === current.id && ticket.status === AreaTicketStatus.CLAIMED) {
      return
    }
    if (ticket.status === AreaTicketStatus.CLAIMED && ticket.checkoutSessionId) {
      const released = await releaseExpiredClaims(tx, venueId, ticket.checkoutSessionId, now)
      if (released) {
        ticket = await tx.areaTicket.findUniqueOrThrow({
          where: { id: ticket.id },
          select: {
            id: true,
            status: true,
            version: true,
            checkoutSessionId: true,
            expiresAt: true,
            claimExpiresAt: true,
            settlementRoute: true,
          },
        })
      }
    }
    if (ticket.expiresAt && ticket.expiresAt <= now && ticket.status === AreaTicketStatus.ISSUED) {
      await tx.areaTicket.updateMany({
        where: { id: ticket.id, venueId, status: AreaTicketStatus.ISSUED, version: ticket.version },
        data: { status: AreaTicketStatus.EXPIRED, version: { increment: 1 } },
      })
      throw domainError(409, 'AREA_TICKET_NOT_ISSUED', 'Este vale ya venció.')
    }
    if (ticket.status === AreaTicketStatus.CLAIMED) {
      throw domainError(409, 'AREA_TICKET_ALREADY_CLAIMED', 'Este vale está siendo cobrado en otra caja.', {
        checkoutSessionId: ticket.checkoutSessionId,
        claimExpiresAt: ticket.claimExpiresAt,
      })
    }
    if (ticket.status !== AreaTicketStatus.ISSUED || ticket.checkoutSessionId) {
      throw domainError(409, 'AREA_TICKET_NOT_ISSUED', textoDelValeNoDisponible(ticket.status, Boolean(ticket.checkoutSessionId)))
    }

    const claimExpiresAt = new Date(Math.min(current.expiresAt.getTime(), now.getTime() + settings.claimTtlSeconds * 1000))
    const claimed = await tx.areaTicket.updateMany({
      where: {
        id: ticket.id,
        venueId,
        status: AreaTicketStatus.ISSUED,
        version: ticket.version,
        checkoutSessionId: null,
      },
      data: {
        status: AreaTicketStatus.CLAIMED,
        checkoutSessionId: current.id,
        claimedAt: now,
        claimExpiresAt,
        version: { increment: 1 },
      },
    })
    if (claimed.count !== 1) {
      throw domainError(409, 'AREA_TICKET_ALREADY_CLAIMED', 'Otra caja reclamó el vale al mismo tiempo.')
    }
    const bumped = await tx.areaTicketCheckoutSession.updateMany({
      where: { id: current.id, venueId, status: AreaTicketCheckoutStatus.OPEN, version: current.version },
      data: { version: { increment: 1 }, lastHeartbeatAt: now },
    })
    if (bumped.count !== 1) {
      throw domainError(409, 'CHECKOUT_SESSION_STALE', 'La sesión cambió. Recárgala antes de continuar.')
    }
  })

  const updated = await loadCheckout(venueId, sessionId)
  return mapCheckout(updated)
}

export async function removeTicketFromCheckout(venueId: string, sessionId: string, ticketId: string, input: CheckoutMutationInput) {
  requireIdempotencyKey(input.idempotencyKey)
  const session = await loadCheckout(venueId, sessionId)
  await assertCheckoutTerminal(venueId, session, input.deviceUid, 'close')

  await prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM "AreaTicketCheckoutSession" WHERE id = ${sessionId} AND "venueId" = ${venueId} FOR UPDATE`
    const current = await tx.areaTicketCheckoutSession.findFirst({
      where: { id: sessionId, venueId },
      select: { id: true, status: true, version: true },
    })
    if (!current) throw new NotFoundError('La sesión de caja no existe.')
    // Ya no existe (venció o se canceló): se vuelve a escanear. «Congelada» es otra cosa: el cobro empezó.
    if (current.status === AreaTicketCheckoutStatus.EXPIRED || current.status === AreaTicketCheckoutStatus.CANCELLED) {
      throw domainError(409, 'CHECKOUT_SESSION_STALE', 'La sesión de caja venció. Abre una nueva.')
    }
    if (current.status !== AreaTicketCheckoutStatus.OPEN) {
      throw domainError(409, 'CHECKOUT_SESSION_FROZEN', 'La sesión ya se congeló; no puedes retirar vales.')
    }
    const ticket = await tx.areaTicket.findFirst({
      where: { id: ticketId, venueId },
      select: { id: true, status: true, version: true, checkoutSessionId: true, code: true, total: true },
    })
    if (!ticket) throw domainError(404, 'AREA_TICKET_NOT_FOUND', 'No encontramos ese vale en esta sucursal.')
    if (ticket.checkoutSessionId == null && ticket.status === AreaTicketStatus.ISSUED) return
    if (ticket.checkoutSessionId !== current.id || ticket.status !== AreaTicketStatus.CLAIMED) {
      throw domainError(409, 'AREA_TICKET_ALREADY_CLAIMED', 'Ese vale no pertenece a esta sesión.')
    }
    await soltarValeDeLaVenta(tx, { venueId, sessionId: current.id, ticket, staffId: input.staffId })
  })

  return mapCheckout(await loadCheckout(venueId, sessionId))
}

/**
 * El vale vuelve a emitido y la venta se queda sin él. CALLER_LOCKED: la sesión ya está bloqueada y el vale es suyo. La bitácora va en la
 * MISMA transacción (hz:310453f8:D2): el dueño ve quién sacó de la venta algo que el área ya había preparado.
 */
async function soltarValeDeLaVenta(
  tx: Prisma.TransactionClient,
  {
    venueId,
    sessionId,
    ticket,
    staffId,
  }: {
    venueId: string
    sessionId: string
    ticket: { id: string; version: number; code: string; total: Prisma.Decimal }
    staffId?: string | null
  },
): Promise<void> {
  const released = await tx.areaTicket.updateMany({
    where: { id: ticket.id, venueId, checkoutSessionId: sessionId, status: AreaTicketStatus.CLAIMED, version: ticket.version },
    data: {
      status: AreaTicketStatus.ISSUED,
      checkoutSessionId: null,
      claimedAt: null,
      claimExpiresAt: null,
      version: { increment: 1 },
    },
  })
  if (released.count !== 1) {
    throw domainError(409, 'CHECKOUT_SESSION_STALE', 'El vale cambió. Recarga la sesión.')
  }
  await tx.areaTicketCheckoutSession.update({ where: { id: sessionId }, data: { version: { increment: 1 } } })
  await writeLegacyActivityAuditTx(tx, {
    staffId,
    venueId,
    action: 'AREA_TICKET_REMOVED_FROM_SALE',
    entity: 'AreaTicket',
    entityId: ticket.id,
    data: { code: ticket.code, total: money(ticket.total) },
  })
}

/**
 * La caja deja `quantity` piezas en UN renglón del vale; 0 lo quita, sin llevarse el vale completo (founder, 22-dic-2026, hz:310453f8:D2:
 * docs/audit/2026-12-22-quitar-un-producto-de-un-vale). Sin motivo ni PIN; queda en la bitácora.
 *
 * Renglón, total del vale, huella y apartado de inventario cambian JUNTOS: lo que queda es como si el área hubiera emitido el vale así.
 * El renglón nunca se borra (queda en 0) y guarda lo que traía, para que «Deshacer» lo regrese exacto.
 */
export async function setAreaTicketLineQuantity(
  venueId: string,
  sessionId: string,
  ticketId: string,
  lineId: string,
  input: SetAreaTicketLineQuantityInput,
) {
  const piezas = input.quantity
  if (!Number.isInteger(piezas) || piezas < 0) {
    throw new BadRequestError('La cantidad debe ser un número entero de piezas, 0 para quitar el producto.')
  }
  await assertCheckoutTerminal(venueId, await loadCheckout(venueId, sessionId), input.deviceUid)

  await prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM "AreaTicketCheckoutSession" WHERE id = ${sessionId} AND "venueId" = ${venueId} FOR UPDATE`
    const session = await tx.areaTicketCheckoutSession.findFirst({
      where: { id: sessionId, venueId },
      select: { id: true, status: true, expiresAt: true },
    })
    if (!session) throw new NotFoundError('La sesión de caja no existe.')
    const yaNoExiste = session.status === AreaTicketCheckoutStatus.EXPIRED || session.status === AreaTicketCheckoutStatus.CANCELLED
    if (yaNoExiste || (session.status === AreaTicketCheckoutStatus.OPEN && session.expiresAt <= new Date())) {
      throw domainError(409, 'CHECKOUT_SESSION_STALE', 'La sesión de caja venció. Abre una nueva.')
    }
    if (session.status !== AreaTicketCheckoutStatus.OPEN) {
      throw domainError(409, 'CHECKOUT_SESSION_FROZEN', 'El cobro de esta venta ya empezó; no se le puede quitar un producto.')
    }
    await tx.$queryRaw`SELECT id FROM "AreaTicket" WHERE id = ${ticketId} AND "venueId" = ${venueId} FOR UPDATE`
    const ticket = await tx.areaTicket.findFirst({
      where: { id: ticketId, venueId },
      include: { lines: { orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], include: { reservations: true } } },
    })
    if (!ticket) throw domainError(404, 'AREA_TICKET_NOT_FOUND', 'No encontramos ese vale en esta sucursal.')
    if (ticket.checkoutSessionId !== session.id || ticket.status !== AreaTicketStatus.CLAIMED) {
      // Repetición de «quité el último»: el vale ya se soltó. Si no era el único vivo, contestar «listo» sacaría de la cuenta los demás
      // productos sin que nadie lo pidiera; y con otra cantidad, el producto tampoco está en la venta.
      const vivos = ticket.lines.filter(esRenglonVivo)
      const eraElUltimo = vivos.length === 1 && vivos[0].id === lineId
      if (piezas === 0 && eraElUltimo && ticket.checkoutSessionId == null && ticket.status === AreaTicketStatus.ISSUED) return
      throw domainError(409, 'AREA_TICKET_NOT_IN_CHECKOUT', 'Ese vale ya no está en esta venta. Vuelve a escanearlo.')
    }
    assertSnapshotIntegrity(ticket)

    const line = ticket.lines.find(candidate => candidate.id === lineId)
    if (!line) throw domainError(404, 'AREA_TICKET_LINE_NOT_FOUND', 'No encontramos ese producto en el vale.')
    const emitido = loEmitido(line)
    if (emitido.quantity.lessThan(piezas)) {
      throw new BadRequestError(`El vale traía ${emitido.quantity.toString()} de «${line.productNameSnapshot}»; no se le pueden agregar.`)
    }
    if (line.quantity.equals(piezas)) return
    if (piezas === 0 && ticket.lines.filter(esRenglonVivo).length === 1) {
      // Un vale nunca se queda vacío en la venta: se va completo, con lo que le quedaba.
      await soltarValeDeLaVenta(tx, { venueId, sessionId: session.id, ticket, staffId: input.staffId })
      return
    }

    const completo = emitido.quantity.equals(piezas)
    const pieza = importePorPieza(line)
    if (piezas > 0 && !completo && !pieza) {
      throw domainError(
        409,
        'AREA_TICKET_LINE_NOT_REDUCIBLE',
        `«${line.productNameSnapshot}» sólo se puede quitar completo: va por peso o trae descuento.`,
      )
    }
    const cero = new Prisma.Decimal(0)
    const vivo = {
      quantity: new Prisma.Decimal(piezas),
      discountAmount: completo ? emitido.discountAmount : cero,
      total: completo ? emitido.total : piezas === 0 ? cero : pieza!.mul(piezas),
    }
    await tx.areaTicketLine.update({
      where: { id: line.id },
      data: {
        ...vivo,
        issuedQuantity: emitido.quantity,
        issuedDiscountAmount: emitido.discountAmount,
        issuedTotal: emitido.total,
      },
    })

    // El apartado se achica en la misma proporción: lo que sigue en el vale sigue apartado, y el cobro consume sólo eso. Se tocan los
    // vivos y los que ESTA función dejó en cero; nunca uno consumido ni uno que soltó otro camino.
    const apartados = line.reservations.filter(
      ({ status, issuedQuantityBaseUnits }) =>
        status === AreaTicketInventoryReservationStatus.ACTIVE ||
        (status === AreaTicketInventoryReservationStatus.RELEASED && issuedQuantityBaseUnits !== null && line.quantity.isZero()),
    )
    for (const apartado of apartados) {
      const alEmitir = apartado.issuedQuantityBaseUnits ?? apartado.quantityBaseUnits
      await tx.areaTicketInventoryReservation.update({
        where: { id: apartado.id },
        data: {
          issuedQuantityBaseUnits: alEmitir,
          quantityBaseUnits: completo ? alEmitir : paraElAlmacen(alEmitir.mul(piezas).div(emitido.quantity)),
          status: piezas === 0 ? AreaTicketInventoryReservationStatus.RELEASED : AreaTicketInventoryReservationStatus.ACTIVE,
          releasedAt: piezas === 0 ? new Date() : null,
        },
      })
    }

    const vivos = ticket.lines.map(candidate => (candidate.id === line.id ? { ...candidate, ...vivo } : candidate)).filter(esRenglonVivo)
    const subtotal = vivos.reduce((suma, candidate) => suma.add(candidate.total), cero)
    const descuento = vivos.reduce((suma, candidate) => suma.add(candidate.discountAmount), cero)
    const total = subtotal.sub(descuento)
    await tx.areaTicket.update({
      where: { id: ticket.id },
      data: {
        subtotal,
        discountAmount: descuento,
        total,
        pricingSnapshotHash: canonicalSnapshotHash(ticket.currency, snapshotFromPersistedTicket({ lines: vivos })),
        version: { increment: 1 },
      },
    })
    await tx.areaTicketCheckoutSession.update({ where: { id: session.id }, data: { version: { increment: 1 } } })
    await writeLegacyActivityAuditTx(tx, {
      staffId: input.staffId,
      venueId,
      action: 'AREA_TICKET_LINE_ADJUSTED',
      entity: 'AreaTicket',
      entityId: ticket.id,
      data: {
        code: ticket.code,
        product: line.productNameSnapshot,
        fromQuantity: line.quantity.toNumber(),
        toQuantity: piezas,
        ...(line.weightKg == null ? {} : { weightKg: quantity(line.weightKg) }),
        amountBefore: money(line.total.sub(line.discountAmount)),
        amountAfter: money(vivo.total.sub(vivo.discountAmount)),
        ticketTotal: money(total),
        lineId: line.id,
      },
    })
  })

  return mapCheckout(await loadCheckout(venueId, sessionId))
}

export async function heartbeatAreaTicketCheckout(venueId: string, sessionId: string, input: CheckoutMutationInput) {
  requireIdempotencyKey(input.idempotencyKey)
  const session = await loadCheckout(venueId, sessionId)
  await assertCheckoutTerminal(venueId, session, input.deviceUid)
  if (session.status !== AreaTicketCheckoutStatus.OPEN) return mapCheckout(session)

  const settings = await getSettingsRecord(venueId)
  const now = new Date()
  const maxAgeMinutes = settings?.checkoutSessionMaxAgeMinutes ?? DEFAULT_SESSION_MAX_AGE_MINUTES
  const claimTtlSeconds = settings?.claimTtlSeconds ?? DEFAULT_CLAIM_TTL_SECONDS
  const absoluteMax = new Date(session.createdAt.getTime() + maxAgeMinutes * 60_000)
  const nextExpiry = new Date(Math.min(absoluteMax.getTime(), now.getTime() + claimTtlSeconds * 1000))
  if (nextExpiry <= now) {
    await prisma.$transaction(tx => releaseExpiredClaims(tx, venueId, session.id, now))
    throw domainError(409, 'CHECKOUT_SESSION_STALE', 'La sesión de caja venció. Abre una nueva.')
  }
  const updated = await prisma.$transaction(async tx => {
    const bump = await tx.areaTicketCheckoutSession.updateMany({
      where: { id: session.id, venueId, status: AreaTicketCheckoutStatus.OPEN, version: session.version },
      data: { lastHeartbeatAt: now, expiresAt: nextExpiry, version: { increment: 1 } },
    })
    if (bump.count !== 1) {
      throw domainError(409, 'CHECKOUT_SESSION_STALE', 'La sesión cambió. Recárgala.')
    }
    await tx.areaTicket.updateMany({
      where: { venueId, checkoutSessionId: session.id, status: AreaTicketStatus.CLAIMED },
      data: { claimExpiresAt: nextExpiry, version: { increment: 1 } },
    })
    return tx.areaTicketCheckoutSession.findUniqueOrThrow({ where: { id: session.id }, include: checkoutInclude })
  })
  return mapCheckout(updated)
}

export async function getAreaTicketCheckout(venueId: string, sessionId: string, deviceUid: string) {
  const session = await loadCheckout(venueId, sessionId)
  await assertCheckoutTerminal(venueId, session, deviceUid, 'close')
  return mapCheckout(session)
}

/** Lo que se cobra: los renglones vivos. La huella de un vale que nadie cambió es la misma de su emisión. */
function snapshotFromPersistedTicket(ticket: any): SnapshotLine[] {
  return ticket.lines.filter(esRenglonVivo).map((line: any) => ({
    clientLineId: line.clientLineId,
    productId: line.productId,
    productNameSnapshot: line.productNameSnapshot,
    skuSnapshot: line.skuSnapshot,
    categoryNameSnapshot: line.categoryNameSnapshot,
    modifiersSnapshot: Array.isArray(line.modifiersSnapshot) ? line.modifiersSnapshot : [],
    quantity: quantity(line.quantity),
    weightKg: line.weightKg == null ? null : quantity(line.weightKg),
    unitPrice: money(line.unitPrice),
    discountAmount: money(line.discountAmount),
    appliedDiscountId: line.appliedDiscountId,
    taxAmount: money(line.taxAmount),
    total: money(line.total),
    notes: line.notes,
  }))
}

function assertSnapshotIntegrity(ticket: any): void {
  const actual = canonicalSnapshotHash(ticket.currency, snapshotFromPersistedTicket(ticket))
  if (actual !== ticket.pricingSnapshotHash) {
    throw domainError(
      409,
      'AREA_TICKET_SNAPSHOT_MISMATCH',
      `El snapshot del vale ${ticket.code} no coincide. Reemítelo desde el área antes de cobrar.`,
    )
  }
}

function orderItemFromSnapshot(line: any, fulfillmentAreaId: string) {
  const modifiers: SnapshotModifier[] = Array.isArray(line.modifiersSnapshot) ? line.modifiersSnapshot : []
  const quantityValue = new Prisma.Decimal(line.quantity)
  if (!quantityValue.isInteger() || quantityValue.lessThanOrEqualTo(0)) {
    throw domainError(409, 'AREA_TICKET_SNAPSHOT_MISMATCH', 'Una línea de vale tiene cantidad inválida.')
  }
  return {
    productId: line.productId,
    productName: line.productNameSnapshot,
    productSku: line.skuSnapshot,
    categoryName: line.categoryNameSnapshot,
    quantity: quantityValue.toNumber(),
    unitPrice: line.unitPrice,
    discountAmount: line.discountAmount,
    appliedDiscountId: line.appliedDiscountId,
    taxAmount: line.taxAmount,
    total: line.total,
    weightQuantity: line.weightKg,
    weightUnit: line.weightKg == null ? null : ('KILOGRAM' as const),
    notes: line.notes,
    fulfillmentAreaId,
    areaTicketLineId: line.id,
    modifiers:
      modifiers.length === 0
        ? undefined
        : {
            create: modifiers.map(modifier => ({
              modifierId: modifier.modifierId,
              name: modifier.name,
              quantity: modifier.quantity,
              price: new Prisma.Decimal(modifier.price),
            })),
          },
  }
}

/** Lo que hace falta del catálogo para nombrar la fila espejo de un renglón de vale (y comprobar que su monto sigue saliendo así). */
const DESCUENTO_DEL_ESPEJO_SELECT = {
  id: true,
  type: true,
  name: true,
  value: true,
  compReason: true,
  maxDiscountAmount: true,
} as const

type DescuentoDelEspejo = Prisma.DiscountGetPayload<{ select: typeof DESCUENTO_DEL_ESPEJO_SELECT }>

/** El renglón de venta que nació de un renglón de vale, con su área y quien emitió ese vale. */
type RenglonDeValeCobrado = {
  id: string
  appliedDiscountId: string | null
  discountAmount: Prisma.Decimal
  total: Prisma.Decimal
  area: string
  emisor: string | null
  /** D4: lo que el renglón del vale congeló al emitir (vacío / null en un vale viejo). */
  motivo: MotivoDeDescuento
  aprobador: string | null
}

/** Un renglón suelto de la caja, recién creado. */
type RenglonSueltoCobrado = { id: string; appliedDiscountId: string | null; discountAmount: Prisma.Decimal }

/** Rebaja > $0 con liga: el único renglón que deja fila espejo (Codex r1 #8: una rebaja de $0.00 no es un descuento dado). */
const conRebaja = (r: { appliedDiscountId?: string | null; discountAmount?: unknown }): boolean =>
  !!r.appliedDiscountId && new Prisma.Decimal(String(r.discountAmount ?? 0)).greaterThan(0)

const centavos = (pesos: unknown): number => Math.round(new Prisma.Decimal(String(pesos ?? 0)).mul(100).toNumber())

/**
 * Tarjeta na24531d (17-nov): el catálogo de los descuentos que traen los renglones de los vales de la sesión. Se lee FUERA de la
 * transacción Serializable del cobro (el vale ya congeló el MONTO; esto sólo nombra la fila), así no la ata al contador de usos que
 * sube cada venta de Mostrador. Sin filtrar `active`: el descuento valía al emitir.
 */
async function descuentosDeLosVales(venueId: string, tickets: any[]): Promise<Map<string, DescuentoDelEspejo>> {
  const ids = [
    ...new Set<string>(
      tickets.flatMap((ticket: any) =>
        (ticket.lines ?? []).map((line: any) => line.appliedDiscountId).filter((id: unknown): id is string => typeof id === 'string'),
      ),
    ),
  ]
  if (ids.length === 0) return new Map()
  const filas = await prisma.discount.findMany({
    where: { venueId, id: { in: ids } },
    select: DESCUENTO_DEL_ESPEJO_SELECT,
    take: ids.length,
  })
  return new Map(filas.map(d => [d.id, d]))
}

/** `OrderDiscount.value` es `Decimal(10,4)`: un importe fijo más grande no cabe ahí (el `amount` sí). */
const VALOR_FIJO_MAXIMO_CENTS = 99_999_999

/** Una fila espejo de la venta de vales: lo que la describe y los centavos exactos de cada uno de sus renglones. */
type FilaDeLaVenta = {
  /** Lo que `buildItemDiscountRow` lee del descuento: el del catálogo, o su descripción como importe fijo (sin liga si se borró). */
  discount: { id: string | null; [key: string]: any }
  appliedById: string | null
  authorizedById?: string
  motivo: MotivoDeDescuento
  /** hz:3d4be3d8:D3: lo puso la caja sola, no una persona. */
  automatico?: boolean
  renglones: Array<{ id: string; cents: number }>
}

/**
 * Los datos de la fila espejo de UNA venta de vales: la de `buildItemDiscountRow`, dirigida a sus renglones con lo exacto de cada uno y
 * con la marca `deValeV7` (no se quita desde la caja; no cuenta como «ya aplicado» ni en los topes por cliente). Puro: la escribe quien
 * llama, en la transacción que crea la venta.
 */
function datosDeFilaDeLaVenta(orderId: string, f: FilaDeLaVenta): Prisma.OrderDiscountUncheckedCreateInput {
  const renglones = [...f.renglones].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  const totalCents = renglones.reduce((s, r) => s + r.cents, 0)
  return {
    ...buildItemDiscountRow({
      orderId,
      itemId: renglones[0].id,
      discount: f.discount,
      discountAmountPesos: totalCents / 100,
      appliedById: f.appliedById,
      automatico: f.automatico,
    }),
    ...f.motivo,
    ...(f.authorizedById ? { authorizedById: f.authorizedById } : {}),
    appliedToItemIds: renglones.map(r => r.id),
    reparto: comoJson(
      nuevoRepartoDirigido(totalCents / 100, Object.fromEntries(renglones.map(r => [r.id, r.cents / 100])), {
        espejo: true,
        deValeV7: true,
      }),
    ),
  }
}

/**
 * Tarjeta na24531d: los renglones de VALE con descuento ganan su fila espejo al cobrarse, UNA por (descuento, área, quien emitió el
 * vale) (Codex r2 #2, r3 #5), y desde D4 (18-nov) también por el motivo, el comentario y quien aprobó, que el renglón congeló al emitir.
 * Lo que el vale NO congeló no se inventa: quien lo dio es quien aprobó o, si nadie, el emisor (su membresía); un vale de antes de D4 sale
 * sin motivo ni `authorizedById`; el monto es el congelado y, si
 * el catálogo ya no lo reproduce en algún renglón (el dueño lo editó entre emitir y cobrar), la fila va como importe fijo por la suma,
 * salvo que no quepa en `value` (Codex r2 #5). Un descuento borrado del catálogo deja la fila sin liga. Rebaja $0 ⇒ sin fila.
 */
async function crearEspejosDeLosVales(
  tx: Prisma.TransactionClient,
  p: { venueId: string; orderId: string; renglones: RenglonDeValeCobrado[]; descuentos: Map<string, DescuentoDelEspejo> },
): Promise<void> {
  const conDescuento = p.renglones.filter(conRebaja)
  if (conDescuento.length === 0) return
  const emisores = [...new Set(conDescuento.map(r => r.emisor).filter((id): id is string => !!id))]
  const membresias = emisores.length
    ? await tx.staffVenue.findMany({
        where: { venueId: p.venueId, staffId: { in: emisores } },
        select: { id: true, staffId: true },
        take: emisores.length,
      })
    : []
  const membresiaDe = new Map(membresias.map(m => [m.staffId, m.id]))
  // D4: quien aprobó es una foto del id de su membresía (sin llave foránea); si la borraron entre emitir y cobrar, la fila va sin él.
  const aprobadores = [...new Set(conDescuento.map(r => r.aprobador).filter((id): id is string => !!id))]
  const vigentes = new Set(
    aprobadores.length
      ? (
          await tx.staffVenue.findMany({
            where: { venueId: p.venueId, id: { in: aprobadores } },
            select: { id: true },
            take: aprobadores.length,
          })
        ).map(m => m.id)
      : [],
  )
  const grupos = new Map<
    string,
    {
      descuentoId: string
      emisor: string | null
      motivo: MotivoDeDescuento
      aprobador: string | null
      renglones: Array<{ id: string; cents: number; reproduce: boolean }>
    }
  >()
  for (const r of conDescuento) {
    const cents = centavos(r.discountAmount)
    const catalogo = p.descuentos.get(r.appliedDiscountId!)
    const reproduce = catalogo != null && calculateDiscountCents(catalogo, centavos(r.total)) === cents
    // D4: también por motivo, comentario y aprobador, como los sueltos: el reporte por motivo cuadra al centavo.
    const aprobador = r.aprobador && vigentes.has(r.aprobador) ? r.aprobador : null
    const llave = JSON.stringify([
      r.appliedDiscountId,
      r.area,
      r.emisor,
      r.motivo.reason ?? null,
      r.motivo.reasonComment ?? null,
      aprobador,
    ])
    const grupo = grupos.get(llave) ?? {
      descuentoId: r.appliedDiscountId!,
      emisor: r.emisor,
      motivo: r.motivo,
      aprobador,
      renglones: [],
    }
    grupo.renglones.push({ id: r.id, cents, reproduce })
    grupos.set(llave, grupo)
  }
  for (const [, grupo] of [...grupos.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    const totalCents = grupo.renglones.reduce((s, r) => s + r.cents, 0)
    const catalogo = p.descuentos.get(grupo.descuentoId)
    const discount = !catalogo
      ? { id: null, type: 'FIXED_AMOUNT', name: 'Descuento del artículo', value: new Prisma.Decimal(totalCents).div(100) }
      : grupo.renglones.every(r => r.reproduce) || totalCents > VALOR_FIJO_MAXIMO_CENTS
        ? catalogo
        : { ...catalogo, type: 'FIXED_AMOUNT', value: new Prisma.Decimal(totalCents).div(100), compReason: null }
    await tx.orderDiscount.create({
      data: datosDeFilaDeLaVenta(p.orderId, {
        discount,
        appliedById: grupo.aprobador ?? ((grupo.emisor && membresiaDe.get(grupo.emisor)) || null),
        ...(grupo.aprobador ? { authorizedById: grupo.aprobador } : {}),
        motivo: grupo.motivo,
        renglones: grupo.renglones,
      }),
    })
  }
}

/**
 * Tarjeta na24531d (Codex r3 #3): los productos SUELTOS de la caja con descuento ganan su fila espejo agrupada por (descuento, motivo y
 * comentario, quien aprobó), como el «Ajuste de precio» de Mostrador (`agruparPorMotivo`): 200 sueltos con el mismo descuento dejan UNA
 * fila y el reporte por motivo cuadra al centavo. Quien lo dio = la caja (su membresía); con «Requiere aprobación», la sesión que aprobó
 * con su permiso propio (D4, igual que `crearEspejosDelVale`). Rebaja $0 ⇒ sin fila.
 *
 * hz:3d4be3d8:D3: los que la caja rebajó sola (`automaticos`) van aparte de los elegidos a mano, aunque sea el mismo descuento: una fila por
 * descuento, nombre y rebaja (% o monto) de la regla que vio el cliente, sin autor ni motivo.
 *
 * hz:afea9bc6:D2: el precio rebajado a mano va en su propia fila «Ajuste de precio» (una por motivo, con quien la aprobó), como en
 * Mostrador; la del catálogo sólo explica lo suyo.
 */
async function crearEspejosDeLosSueltos(
  tx: Prisma.TransactionClient,
  p: {
    venueId: string
    orderId: string
    staffId: string | null | undefined
    renglones: RenglonSueltoCobrado[]
    discounts: Array<{ id: string; [key: string]: any }>
    apruebaLaSesion?: string
    motivosPorRenglon: Map<string, MotivoDeDescuento>
    automaticos: AutomaticoDelRenglon[]
    ajustes: Array<{ itemId: string; pesos: number }>
    /** D27: quién autorizó con su código cada descuento puesto a mano. */
    firmas: JuicioDeRenglones['firmas']
  },
): Promise<void> {
  const grupos = new Map<string, FilaDeLaVenta>()
  const ajusteDe = new Map(p.ajustes.map(a => [a.itemId, a.pesos]))
  for (const { itemId, decision, pesos } of p.automaticos) {
    if (!decision.entra) continue
    const { discountId, name } = decision
    const { type, value } = tipoYValor(decision.rebaja)
    const llave = JSON.stringify(['AUTOMATICO', discountId, type, name, value])
    const grupo: FilaDeLaVenta = grupos.get(llave) ?? {
      discount: { id: discountId, type, name, value },
      appliedById: null,
      motivo: {},
      automatico: true,
      renglones: [],
    }
    grupo.renglones.push({ id: itemId, cents: centavos(pesos) })
    grupos.set(llave, grupo)
  }
  const conDescuento = p.renglones.filter(
    r => conRebaja(r) && p.discounts.some(d => d.id === r.appliedDiscountId) && !p.automaticos.some(a => a.itemId === r.id),
  )
  const hayAMano = conDescuento.length > 0
  const otorgadoPor =
    hayAMano && p.staffId
      ? ((await tx.staffVenue.findFirst({ where: { staffId: p.staffId, venueId: p.venueId }, select: { id: true } }))?.id ?? null)
      : null
  const aprobo =
    p.ajustes.length > 0 || (hayAMano && p.discounts.some(pideAprobacionDeGerente))
      ? await membresiaDeLaSesion(tx, p.venueId, p.apruebaLaSesion)
      : null
  for (const r of conDescuento) {
    const discount = p.discounts.find(d => d.id === r.appliedDiscountId)!
    const motivo = p.motivosPorRenglon.get(r.id) ?? {}
    const firma = p.firmas.get(discount.id)
    const aprobador = aprobo && pideAprobacionDeGerente(discount) ? aprobo : null
    const llave = JSON.stringify([discount.id, motivo.reason ?? null, motivo.reasonComment ?? null, aprobador])
    const grupo =
      grupos.get(llave) ??
      ({
        discount,
        appliedById: aprobador ?? firma?.aplico ?? otorgadoPor,
        ...((aprobador ?? firma) ? { authorizedById: aprobador ?? firma!.autorizadoPor } : {}),
        motivo,
        renglones: [],
      } as FilaDeLaVenta)
    grupo.renglones.push({ id: r.id, cents: centavos(r.discountAmount) - centavos(ajusteDe.get(r.id)) })
    grupos.set(llave, grupo)
  }
  for (const [, grupo] of [...grupos.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    await tx.orderDiscount.create({ data: datosDeFilaDeLaVenta(p.orderId, grupo) })
  }
  for (const { renglones, motivo } of agruparPorMotivo(p.ajustes, p.motivosPorRenglon)) {
    const fila = filaDeAjustesDePrecio({ orderId: p.orderId, renglones, appliedById: aprobo, deValeV7: true })
    await tx.orderDiscount.create({ data: { ...fila, authorizedById: aprobo, ...motivo } })
  }
}

/**
 * 🔴 D1 (21-oct-2026, tablero hz:11d84b54:D1; QA N86): un vale cuya venta se canceló DESPUÉS de armar su cuenta vuelve a ISSUED
 * (`liberarValesYCancelarSesion`), pero el renglón de esa cuenta cancelada conservaba `OrderItem.areaTicketLineId` (único) y el vale
 * quedaba incobrable con un 503 de «código de entrega». Al volver a cobrarlo, el renglón viejo SE QUEDA en su cuenta (producto, IVA,
 * peso, asignaciones) con la procedencia en `releasedAreaTicketLineId` y suelta el vínculo, que toma el renglón nuevo armado desde el
 * vale. Por qué así y no mudarlo ni borrarlo: R12-1 puede reabrir la cuenta cancelada con dinero ya capturado (Codex r1/r2/r3,
 * `docs/audit/2026-10-21-vale-cancelado-recobrable/`); `renglonDeVale.ts` dice cómo se lee esa procedencia.
 *
 * Jerarquía de vales: sesión → vales (ya bloqueados por quien llama) → TODAS las Orders en el orden canónico: el registro
 * del dinero tardío de esa cuenta toma su Order igual, así que no se cruzan. Sólo se suelta de una cuenta CANCELLED/DELETED; una cuenta viva
 * que tiene el vale se respeta y se dice con un 409. Devuelve las cuentas de las que se soltó (bitácora).
 */
async function soltarValesDeCuentasCanceladas(tx: Prisma.TransactionClient, venueId: string, lineIds: string[]): Promise<string[]> {
  if (lineIds.length === 0) return []
  const ocupados = await tx.orderItem.findMany({
    where: { areaTicketLineId: { in: lineIds } },
    select: { orderId: true },
    take: lineIds.length,
  })
  if (ocupados.length === 0) return []
  const ordenIds = [...new Set(ocupados.map(item => item.orderId))].sort()
  await lockOrdersForUpdate(tx, { venueId, orderIds: ordenIds })
  const renglones = await tx.orderItem.findMany({
    where: { areaTicketLineId: { in: lineIds } },
    select: { id: true, orderId: true, areaTicketLineId: true, order: { select: { venueId: true, status: true, orderNumber: true } } },
    take: lineIds.length,
  })
  for (const renglon of renglones) {
    if (renglon.order.venueId !== venueId || (renglon.order.status !== 'CANCELLED' && renglon.order.status !== 'DELETED')) {
      throw domainError(
        409,
        'AREA_TICKET_LINE_IN_OTHER_ORDER',
        `Este vale ya está en la cuenta ${renglon.order.orderNumber}. Revísala en Órdenes.`,
      )
    }
  }
  for (const renglon of renglones) {
    await tx.orderItem.update({
      where: { id: renglon.id },
      data: { areaTicketLineId: null, releasedAreaTicketLineId: renglon.areaTicketLineId },
    })
  }
  return [...new Set(renglones.map(renglon => renglon.orderId))].sort()
}

/** ¿Lo que la caja tiene en pantalla son exactamente los renglones vivos de estos vales? Algo mal formado no coincide con nada. */
function traeLosVivos(enPantalla: unknown, tickets: Array<{ lines: any[] }>): boolean {
  if (!Array.isArray(enPantalla)) return false
  const centavosDe = (importe: Prisma.Decimal) => importe.mul(100).toNumber()
  const vistos = enPantalla.map(renglon => JSON.stringify([renglon?.lineId, renglon?.totalCents, renglon?.discountCents])).sort()
  const vivos = tickets
    .flatMap(ticket => ticket.lines.filter(esRenglonVivo))
    .map(line => JSON.stringify([line.id, centavosDe(line.total), centavosDe(line.discountAmount)]))
    .sort()
  return JSON.stringify(vistos) === JSON.stringify(vivos)
}

export async function materializeAreaTicketCheckout(venueId: string, sessionId: string, input: MaterializeCheckoutInput) {
  const idempotencyKey = requireIdempotencyKey(input.idempotencyKey)
  const session = await loadCheckout(venueId, sessionId)
  await assertCheckoutTerminal(venueId, session, input.deviceUid)
  if (session.orderId) {
    if (session.materializeIdempotencyKey && session.materializeIdempotencyKey !== idempotencyKey) {
      throw domainError(409, 'CHECKOUT_SESSION_FROZEN', 'Esta sesión ya fue materializada con otra llave.')
    }
    return mapCheckout(session)
  }
  if (session.status !== AreaTicketCheckoutStatus.OPEN || session.expiresAt <= new Date()) {
    throw domainError(409, 'CHECKOUT_SESSION_STALE', 'La sesión no está abierta o ya venció.')
  }
  // hz:310453f8:D2: la caja cobra lo que tiene en pantalla. Si un cambio se quedó sin respuesta (quitar un producto, un escaneo), aquí se
  // detiene ANTES de armar: la sesión sigue abierta y basta con ponerse al día. La transacción de abajo exige esta misma versión.
  if (input.expectedAreaTicketLines !== undefined && !traeLosVivos(input.expectedAreaTicketLines, session.tickets)) {
    throw domainError(
      409,
      'CHECKOUT_TICKETS_CHANGED',
      'Los vales de esta venta cambiaron. No se cobró nada: revisa la cuenta y vuelve a cobrar.',
    )
  }
  if (session.tickets.length === 0) {
    throw new BadRequestError('Agrega al menos un vale antes de materializar la venta.')
  }
  session.tickets.forEach(assertSnapshotIntegrity)

  const settings = await getSettingsRecord(venueId)
  const normalItems = input.normalItems ?? []
  if (normalItems.length > 0 && settings?.allowMixedCart === false) {
    throw domainError(409, 'MIXED_CART_DISABLED', 'Esta sucursal no permite mezclar vales con productos de caja.')
  }
  // 🔴 hz:afea9bc6:D2: lo que la caja agrega a la venta de vales vale lo mismo que en Cobrar: los combos a su precio, el precio rebajado a
  // mano, la cortesía y el precio que vio el cliente. Con otra copia de esas reglas, la caja cobraba el combo y la cuenta quedaba debiendo
  // la diferencia: aquí se usan las MISMAS piezas de `order.mobile.service.ts`.
  const falta = normalItems.map(faltaDeLaPromocion).find(Boolean)
  if (falta) throw new BadRequestError(falta)
  validarCortesias(normalItems, input)
  const deCatalogo = normalItems.filter(item => !item.promotionRef)
  const promociones = promocionesUnicasDe(normalItems)
  if (promociones.length > 0) await assertPreparationAuthoringAccess(venueId, normalItems)
  const ahora = new Date()
  // 🔴 D11: un descuento con tope de usos no entra a un suelto de la venta de vales; lo revisa `buildOrderItemsData` con la misma lectura
  // que calcula la rebaja, antes de crear la orden (sin folio gastado). La venta no se arma y los vales siguen en la caja. Si con esta
  // llave la venta ya quedó armada (el primer POST terminó mientras éste revisaba), se devuelve ésa (Codex D11 r4 #2).
  const sueltos = async () => {
    try {
      // Un precio que no se reconoce no rechaza (las apps publicadas de iOS ya lo mandan y no sabrían qué hacer): se cobra el de la base.
      const precioMostrado = { horaDeLaVenta: ahora, rechazarSiNoSeReconoce: false }
      return await buildOrderItemsData(venueId, deCatalogo, null, precioMostrado, undefined, input, { sinDescuentosConTope: 'CAJA' })
    } catch (error) {
      if (!esRechazoPorTopeEnVales(error)) throw error
      const ganador = await loadCheckout(venueId, sessionId)
      if (ganador.orderId && ganador.materializeIdempotencyKey === idempotencyKey) return ganador
      throw error
    }
  }
  const construidoSueltos = deCatalogo.length > 0 ? await sueltos() : null
  if (construidoSueltos && 'orderId' in construidoSueltos) return mapCheckout(construidoSueltos)
  const normalBuild = construidoSueltos
    ? construidoSueltos
    : {
        itemsData: [] as any[],
        subtotal: 0,
        itemDiscountTotal: 0,
        discounts: [] as Array<{ id: string; [key: string]: any }>,
        motivosPorRenglon: new Map<string, MotivoDeDescuento>(),
        automaticos: [] as AutomaticoDelRenglon[],
        ajustesDePrecio: [] as Array<{ itemId: string; pesos: number }>,
        preciosRespetados: [],
      }
  const regalado = ponerCortesias(normalBuild.itemsData, deCatalogo)
  const staffId = await validateStaffVenue(input.staffId ?? undefined, venueId)
  // Tarjeta na24531d: el catálogo que nombra la fila espejo de cada renglón de vale con descuento (fuera de la transacción).
  const descuentosDeValesDeLaSesion = await descuentosDeLosVales(venueId, session.tickets)

  const ticketSubtotal = session.tickets.reduce((sum: Prisma.Decimal, ticket: any) => sum.add(ticket.subtotal), new Prisma.Decimal(0))
  const ticketDiscount = session.tickets.reduce((sum: Prisma.Decimal, ticket: any) => sum.add(ticket.discountAmount), new Prisma.Decimal(0))
  const subtotal = ticketSubtotal.add(normalBuild.subtotal)
  const discountAmount = ticketDiscount.add(normalBuild.itemDiscountTotal).add(regalado)
  const total = subtotal.sub(discountAmount)
  const sortedTicketIds = session.tickets.map(ticket => ticket.id).sort()

  let materialized: any
  // Las cuentas canceladas de las que se soltó un vale de esta venta (va a la bitácora).
  let soltadosDe: string[] = []
  // hz:3d4be3d8:D3: los descuentos que la caja puso solos, sólo si ESTA llamada armó la venta.
  let usosPorSumar: string[] = []
  for (let collisionAttempt = 0; collisionAttempt < 5; collisionAttempt++) {
    const deliveryCode = generateOpaqueCode(8)
    try {
      // Codex r4 #1 (D1): un cobro tardío puede reabrir la cuenta vieja de un vale mientras esta caja lo re-arma; su candado choca con la
      // foto Serializable (40001). Se reintenta con la MISMA regla de la casa, y el reintento ve la cuenta viva y contesta el 409 con ella.
      // Lo de afuera sale en el retorno: un intento que se deshace no deja nada.
      ;({
        sesion: materialized,
        soltadosDe,
        usosPorSumar,
      } = await withSerializableRetry(
        async tx => {
          await tx.$queryRaw`SELECT id FROM "AreaTicketCheckoutSession" WHERE id = ${sessionId} AND "venueId" = ${venueId} FOR UPDATE`
          if (sortedTicketIds.length > 0) {
            await tx.$queryRaw(
              Prisma.sql`SELECT id FROM "AreaTicket" WHERE "venueId" = ${venueId} AND id IN (${Prisma.join(
                sortedTicketIds,
              )}) ORDER BY id FOR UPDATE`,
            )
          }
          const fresh = await tx.areaTicketCheckoutSession.findFirst({
            where: { id: sessionId, venueId },
            include: {
              tickets: {
                include: { lines: { orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] } },
                orderBy: [{ issuedAt: 'asc' }, { id: 'asc' }],
              },
            },
          })
          if (!fresh) throw new NotFoundError('La sesión de caja no existe.')
          if (fresh.orderId) {
            const sesion = await tx.areaTicketCheckoutSession.findUniqueOrThrow({ where: { id: fresh.id }, include: checkoutInclude })
            return { sesion, soltadosDe: [], usosPorSumar: [] }
          }
          if (fresh.status !== AreaTicketCheckoutStatus.OPEN || fresh.version !== session.version || fresh.expiresAt <= new Date()) {
            throw domainError(409, 'CHECKOUT_SESSION_STALE', 'La sesión cambió o venció. Recárgala.')
          }
          if (fresh.tickets.length !== sortedTicketIds.length) {
            throw domainError(409, 'CHECKOUT_SESSION_STALE', 'Los vales de la sesión cambiaron. Recárgala.')
          }
          for (const ticket of fresh.tickets) {
            if (
              ticket.status !== AreaTicketStatus.CLAIMED ||
              ticket.checkoutSessionId !== fresh.id ||
              !sortedTicketIds.includes(ticket.id)
            ) {
              throw domainError(409, 'AREA_TICKET_NOT_ISSUED', `El vale ${ticket.code} ya no puede cobrarse.`)
            }
            assertSnapshotIntegrity(ticket)
          }
          const soltados = await soltarValesDeCuentasCanceladas(
            tx,
            venueId,
            fresh.tickets.flatMap(ticket => ticket.lines.map(line => line.id)),
          )
          const requiresDeliveryCode = fresh.tickets.some(ticket => ticket.fulfillmentModeSnapshot !== FulfillmentMode.IMMEDIATE)

          // 🔴 Cobro de vales en la caja: la orden nace en el turno abierto ahora
          // (`../shared/turnoDeCaja.ts`), con el cliente de la transacción. Opcional.
          const currentShift = await turnoAbiertoDeLaCaja(tx, venueId, await cajaDeLaPeticion(tx, venueId))

          // hz:3d4be3d8:D3: si el dueño borró el descuento después de que se leyó, el renglón entra sin liga.
          const automaticos = await desligarBorradosEnTx(tx, venueId, normalBuild.automaticos)

          const order = await tx.order.create({
            data: {
              venueId,
              shiftId: currentShift?.id ?? null,
              // D30: el folio lo pone la base (`order_number_next()`); el `ORD-<ms>-<4 al azar>` de antes podía repetirse.
              terminalId: fresh.terminalId,
              createdById: staffId ?? fresh.staffId ?? null,
              servedById: staffId ?? fresh.staffId ?? null,
              status: 'CONFIRMED',
              kitchenStatus: 'PENDING',
              paymentStatus: 'PENDING',
              type: 'TAKEOUT',
              source: input.source ?? 'AVOQADO_ANDROID',
              customerName: input.customerName ?? null,
              specialRequests: input.note ?? null,
              subtotal,
              discountAmount,
              taxAmount: new Prisma.Decimal(0),
              contratoDePrecio: 'IVA_INCLUIDO',
              tipAmount: new Prisma.Decimal(0),
              total,
              paidAmount: new Prisma.Decimal(0),
              remainingBalance: total,
              areaDeliveryCode: requiresDeliveryCode ? deliveryCode : null,
            },
          })

          const renglonesDeVale: RenglonDeValeCobrado[] = []
          for (const ticket of fresh.tickets) {
            // Sólo lo vivo; arriba, `soltarValesDeCuentasCanceladas` recibe TODOS para que la cuenta cancelada suelte el vale entero.
            for (const line of ticket.lines.filter(esRenglonVivo)) {
              const renglon = await tx.orderItem.create({
                data: {
                  orderId: order.id,
                  ...orderItemFromSnapshot(line, ticket.fulfillmentAreaId),
                },
                select: { id: true, appliedDiscountId: true, discountAmount: true, total: true },
              })
              renglonesDeVale.push({
                ...renglon,
                area: ticket.fulfillmentAreaId,
                emisor: ticket.issuedByStaffId ?? null,
                motivo: {
                  ...(line.discountReason ? { reason: line.discountReason } : {}),
                  ...(line.discountReasonComment ? { reasonComment: line.discountReasonComment } : {}),
                },
                aprobador: line.discountAuthorizedById ?? null,
              })
            }
          }
          const sueltos = []
          for (const item of normalBuild.itemsData) {
            const automatico = automaticos.find(a => a.itemId === item.id)?.decision
            sueltos.push(
              await tx.orderItem.create({
                data: {
                  orderId: order.id,
                  ...item,
                  ...(automatico?.entra ? { appliedDiscountId: automatico.discountId } : {}),
                  fulfillmentAreaId: null,
                },
                select: {
                  id: true,
                  appliedDiscountId: true,
                  discountAmount: true,
                  isCortesia: true,
                  total: true,
                  productId: true,
                  productName: true,
                  cortesiaReason: true,
                },
              }),
            )
          }
          // Los combos: crean sus renglones y recalculan la cuenta. Aquí, antes de cualquier fila de descuento, el recálculo conserva en la
          // cabecera el descuento de los vales y de los sueltos; y antes del freno de inventario, que también debe ver sus productos.
          for (const ref of promociones) {
            await applyPromotionToOrder(
              {
                venueId,
                orderId: order.id,
                promotionId: ref.promotionId,
                instanceId: ref.promotionInstanceId,
                selections: ref.selections,
                soldAt: ahora,
                addedAt: ref.addedAt,
              },
              tx,
              ...opcionesDePreparacion(ref),
            )
          }
          // 🔴 D5: antes de mandar la tarjeta a la terminal (o de recibir el efectivo), un freno de sólo lectura: si la liquidación de esta
          // venta va a rechazar por inventario, se dice ahora con su mismo 409 y todo se revierte (ni orden ni renglones; la sesión sigue
          // abierta con sus vales). La liquidación no cambia.
          await revisarInventarioAlArmar(tx, venueId, fresh.id, order.id)
          // 🔴 Tarjeta na24531d: cada renglón con descuento gana su fila ESPEJO MARCADA en ESTA transacción, como el vale viejo y
          // Mostrador; sin ella el descuento no salía en «Descuentos» ni en las estadísticas. Un reintento deshace las filas con todo lo
          // demás y una sesión ya cobrada sale arriba sin escribir: nunca nacen dos. Los usos de lo elegido a mano no se tocan (fase 1).
          await crearEspejosDeLosVales(tx, {
            venueId,
            orderId: order.id,
            renglones: renglonesDeVale,
            descuentos: descuentosDeValesDeLaSesion,
          })
          // D27: sólo lo que agrega la caja; lo que trae cada vale ya se juzgó al emitirlo.
          const juicio = await juzgarDescuentosDeRenglonEnTx(tx, venueId, input, order.id, false, deCatalogo, normalBuild.discounts)
          for (const suelto of sueltos) {
            const descuento = normalBuild.discounts.find(d => d.id === suelto.appliedDiscountId)
            if (!descuento || !juicio.sinPermiso.has(descuento.id) || automaticos.some(a => a.itemId === suelto.id)) continue
            await anotarRenglonSinPermisoEnTx(tx, {
              venueId,
              entity: 'Order',
              entityId: order.id,
              staffId: input.performedBy ?? null,
              aplicadoPor: await membresiaDeLaSesion(tx, venueId, input.performedBy),
              discount: descuento,
              pesos: Number(suelto.discountAmount),
              enLaCola: false,
            })
          }
          // Los sueltos de la caja: los dio la caja, con su motivo y la aprobación de esta sesión (como `addAreaTicketItems`).
          await crearEspejosDeLosSueltos(tx, {
            venueId,
            orderId: order.id,
            staffId,
            renglones: sueltos,
            discounts: normalBuild.discounts,
            motivosPorRenglon: normalBuild.motivosPorRenglon,
            automaticos,
            ajustes: normalBuild.ajustesDePrecio,
            firmas: juicio.firmas,
            ...(input.aprobacionDelDescuento && input.performedBy ? { apruebaLaSesion: input.performedBy } : {}),
          })
          await registrarCortesiasEnTx(tx, {
            venueId,
            orderId: order.id,
            actor: input.performedBy!,
            renglones: sueltos.filter(renglon => renglon.isCortesia),
            deValeV7: true,
          })
          await anotarPreciosRespetadosEnTx(tx, {
            venueId,
            staffId,
            order,
            source: order.source,
            enLaCola: false,
            horaDeLaVenta: ahora,
            lineas: normalBuild.preciosRespetados,
          })
          await anotarAutomaticosSinComprobarEnTx(tx, {
            venueId,
            orderId: order.id,
            staffId: staffId ?? null,
            automaticos,
            data: { orderNumber: order.orderNumber, source: order.source, enLaCola: false, subidaPor: input.performedBy ?? null },
          })

          const linked = await tx.areaTicket.updateMany({
            where: {
              id: { in: sortedTicketIds },
              venueId,
              checkoutSessionId: fresh.id,
              status: AreaTicketStatus.CLAIMED,
            },
            data: { orderId: order.id, version: { increment: 1 } },
          })
          if (linked.count !== sortedTicketIds.length) {
            throw domainError(409, 'CHECKOUT_SESSION_STALE', 'No fue posible congelar todos los vales.')
          }
          const frozen = await tx.areaTicketCheckoutSession.updateMany({
            where: {
              id: fresh.id,
              venueId,
              status: AreaTicketCheckoutStatus.OPEN,
              version: fresh.version,
              orderId: null,
            },
            data: {
              status: AreaTicketCheckoutStatus.MATERIALIZED,
              orderId: order.id,
              materializeIdempotencyKey: idempotencyKey,
              version: { increment: 1 },
            },
          })
          if (frozen.count !== 1) {
            throw domainError(409, 'CHECKOUT_SESSION_STALE', 'Otra caja cambió la sesión.')
          }
          const sesion = await tx.areaTicketCheckoutSession.findUniqueOrThrow({ where: { id: fresh.id }, include: checkoutInclude })
          return { sesion, soltadosDe: soltados, usosPorSumar: idsDeAutomaticos(automaticos) }
        },
        { timeoutMs: 5_000, reintentarInterbloqueo: true, etiqueta: 'materializeAreaTicketCheckout' },
      ))
      break
    } catch (error: any) {
      if (error?.code === 'P2002') {
        // Otra cuenta tomó el renglón del vale entre la revisión y el alta: no es un código de entrega repetido.
        if (String(error?.meta?.target ?? '').includes('areaTicketLineId')) {
          throw domainError(409, 'AREA_TICKET_LINE_IN_OTHER_ORDER', 'Este vale ya está en otra cuenta. Revísala en Órdenes.')
        }
        const winner = await loadCheckout(venueId, sessionId)
        if (winner.orderId) return mapCheckout(winner)
        continue
      }
      throw error
    }
  }
  if (!materialized) {
    throw domainError(503, 'AREA_DELIVERY_CODE_EXHAUSTED', 'No fue posible generar el código de entrega. Intenta de nuevo.')
  }

  // hz:3d4be3d8:D3: un uso por venta de cada descuento que la caja puso solo, después del commit y uno por transacción, como en Cobrar
  // (`terminarVentaDeMostrador`). Si falla, la venta ya quedó armada: no se pierde.
  for (const discountId of [...new Set(usosPorSumar)].sort()) {
    try {
      await withDeadlockRetry(
        tx =>
          sumarUsosDeVentaEnTx(tx, {
            venueId,
            orderId: materialized.orderId,
            discountIds: [discountId],
            quien: input.performedBy ?? staffId ?? null,
          }),
        { etiqueta: 'materializeAreaTicketCheckout' },
      )
    } catch (error) {
      logger.error('❌ [VALES] No se pudo sumar el uso de un descuento de la venta', {
        orderId: materialized.orderId,
        discountId,
        error: (error as Error).message,
      })
    }
  }

  void logAction({
    staffId,
    venueId,
    action: 'AREA_TICKET_ORDER_MATERIALIZED',
    entity: 'AreaTicketCheckoutSession',
    entityId: sessionId,
    data: {
      orderId: materialized.orderId,
      ticketIds: sortedTicketIds,
      total: materialized.order ? money(materialized.order.total) : money(total),
      ...(soltadosDe.length > 0 ? { valesSoltadosDeCuentasCanceladas: soltadosDe } : {}),
    },
  })
  return mapCheckout(materialized)
}

export async function prepareAreaTicketPayment(venueId: string, sessionId: string, input: PreparePaymentInput) {
  const idempotencyKey = requireIdempotencyKey(input.idempotencyKey)
  const amount = parsePositiveDecimal(input.amount, 'amount', 2)
  const session = await loadCheckout(venueId, sessionId)
  await assertCheckoutTerminal(venueId, session, input.deviceUid)
  if (!session.orderId || !session.order) {
    throw domainError(409, 'CHECKOUT_NOT_MATERIALIZED', 'Materializa la venta antes de preparar el pago.')
  }

  const existing = session.paymentAttempts.find(attempt => attempt.idempotencyKey === idempotencyKey)
  if (existing) return { checkout: mapCheckout(session), paymentAttemptId: existing.id, state: existing.status }
  if (!checkoutStatusIn(session.status, [AreaTicketCheckoutStatus.MATERIALIZED, AreaTicketCheckoutStatus.PARTIALLY_PAID])) {
    if (checkoutStatusIn(session.status, [AreaTicketCheckoutStatus.PAYMENT_PENDING, AreaTicketCheckoutStatus.RECONCILIATION_REQUIRED])) {
      return {
        checkout: mapCheckout(session),
        paymentAttemptId: session.activePaymentAttemptId,
        state: session.status,
      }
    }
    throw domainError(409, 'CHECKOUT_PAYMENT_NOT_ALLOWED', `La sesión está en estado ${session.status}.`)
  }
  if (amount.greaterThan(new Prisma.Decimal(session.order.remainingBalance).add('0.01'))) {
    throw new BadRequestError(`El abono excede el saldo de ${money(session.order.remainingBalance)}.`)
  }

  const attempt = await prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM "AreaTicketCheckoutSession" WHERE id = ${sessionId} AND "venueId" = ${venueId} FOR UPDATE`
    const fresh = await tx.areaTicketCheckoutSession.findFirst({
      where: { id: sessionId, venueId },
      include: { paymentAttempts: { orderBy: { sequence: 'desc' }, take: 1 } },
    })
    if (!fresh || !fresh.orderId) {
      throw domainError(409, 'CHECKOUT_NOT_MATERIALIZED', 'La sesión no tiene una orden.')
    }
    const duplicate = await tx.areaTicketPaymentAttempt.findUnique({
      where: { checkoutSessionId_idempotencyKey: { checkoutSessionId: fresh.id, idempotencyKey } },
    })
    if (duplicate) return duplicate
    if (!checkoutStatusIn(fresh.status, [AreaTicketCheckoutStatus.MATERIALIZED, AreaTicketCheckoutStatus.PARTIALLY_PAID])) {
      throw domainError(409, 'CHECKOUT_PAYMENT_PENDING', 'Ya existe un pago pendiente o la sesión no admite otro abono.')
    }
    const created = await tx.areaTicketPaymentAttempt.create({
      data: {
        checkoutSessionId: fresh.id,
        orderId: fresh.orderId,
        sequence: (fresh.paymentAttempts[0]?.sequence ?? 0) + 1,
        idempotencyKey,
        amount,
        method: input.method,
        status: AreaTicketPaymentAttemptStatus.PREPARED,
      },
    })
    await tx.areaTicketCheckoutSession.update({
      where: { id: fresh.id },
      data: {
        status: AreaTicketCheckoutStatus.PAYMENT_PENDING,
        activePaymentAttemptId: created.id,
        version: { increment: 1 },
      },
    })
    return created
  })

  return {
    checkout: mapCheckout(await loadCheckout(venueId, sessionId)),
    paymentAttemptId: attempt.id,
    state: attempt.status,
  }
}

export async function getAreaTicketPaymentAttempt(venueId: string, sessionId: string, attemptId: string, deviceUid: string) {
  const session = await loadCheckout(venueId, sessionId)
  await assertCheckoutTerminal(venueId, session, deviceUid, 'close')
  const attempt = session.paymentAttempts.find(candidate => candidate.id === attemptId)
  if (!attempt) throw new NotFoundError('El intento de pago no existe.')
  return { ...attempt, amount: money(attempt.amount), checkoutStatus: session.status }
}

export async function cancelAreaTicketCheckout(venueId: string, sessionId: string, input: CheckoutMutationInput) {
  const idempotencyKey = requireIdempotencyKey(input.idempotencyKey)
  const session = await loadCheckout(venueId, sessionId)
  await assertCheckoutTerminal(venueId, session, input.deviceUid, 'close')
  if (session.status === AreaTicketCheckoutStatus.CANCELLED && session.cancelIdempotencyKey === idempotencyKey) {
    return mapCheckout(session)
  }
  if (
    checkoutStatusIn(session.status, [
      AreaTicketCheckoutStatus.PARTIALLY_PAID,
      AreaTicketCheckoutStatus.PAYMENT_PENDING,
      AreaTicketCheckoutStatus.RECONCILIATION_REQUIRED,
      AreaTicketCheckoutStatus.PAID,
    ])
  ) {
    throw domainError(409, 'CHECKOUT_HAS_PAYMENT', 'Esta venta ya tiene o podría tener un pago; usa conciliación o reembolso.')
  }
  const staffId = await validateStaffVenue(input.staffId ?? undefined, venueId)

  // R65 b: lo que el cuerpo deja para después del commit nace DENTRO de cada intento y sale en el retorno.
  const { cancelled, ordenCancelada } = await withDeadlockRetry(
    async tx => {
      let ordenCancelada: string | null = null
      const cancelled = await (async () => {
        // hz:e82938e1:D40: los candados de las comandas de su orden (y de sus cuentas ligadas) van PRIMERO, en orden, como en
        // `cancelOrderInTransaction`: es el orden del armado (comandas → venta), y nadie que tenga la sesión espera una comanda. La orden
        // se lee sin candado DENTRO de cada intento (Codex d40-r1 #1: leída antes, el reintento de un 40P01 repetía la lectura vieja).
        // Si se materializó entre esta lectura y el candado de la sesión, el retiro toma su candado a media transacción; un bloqueo
        // mutuo con otra cancelación de la misma sesión lo repite `withDeadlockRetry`, y el intento nuevo ya la lee.
        // Codex d40-r3 #2: una venta ya cancelada (otra llave, o el reintento) no pide los candados: sale abajo sin tocar la cocina.
        const previa = await tx.areaTicketCheckoutSession.findFirst({
          where: { id: sessionId, venueId },
          select: { orderId: true, status: true },
        })
        const ordenARetirar = previa?.orderId && previa.status !== AreaTicketCheckoutStatus.CANCELLED ? previa.orderId : null
        // Codex d40-r4 #1 y r6: el cajero se aparta primero (sucursal → empleado → cocina → sesión) SÓLO si hay una venta que retirar:
        // una sesión vacía se cancela como antes de D40, sin esperar a la sucursal. Si ya no existe, se cancela sin actor.
        const actor = ordenARetirar ? await apartarActorDeLaAnulacion(tx, venueId, staffId) : staffId
        if (ordenARetirar)
          for (const id of (await cuentasDeSusComandas(tx, venueId, ordenARetirar)).sort()) await tomarCandadoDeComandas(tx, id)
        await tx.$queryRaw`SELECT id FROM "AreaTicketCheckoutSession" WHERE id = ${sessionId} AND "venueId" = ${venueId} FOR UPDATE`
        const fresh = await tx.areaTicketCheckoutSession.findFirst({
          where: { id: sessionId, venueId },
          include: { order: { include: { payments: { where: { status: 'COMPLETED' }, select: { id: true } } } } },
        })
        if (!fresh) throw new NotFoundError('La sesión de caja no existe.')
        if (fresh.status === AreaTicketCheckoutStatus.CANCELLED) {
          return tx.areaTicketCheckoutSession.findUniqueOrThrow({ where: { id: fresh.id }, include: checkoutInclude })
        }
        if (fresh.order?.payments.length) {
          throw domainError(409, 'CHECKOUT_HAS_PAYMENT', 'La venta ya tiene abonos; no puede cancelarse directamente.')
        }
        if (!checkoutStatusIn(fresh.status, [AreaTicketCheckoutStatus.OPEN, AreaTicketCheckoutStatus.MATERIALIZED])) {
          throw domainError(409, 'CHECKOUT_CANNOT_CANCEL', `La sesión está en estado ${fresh.status}.`)
        }
        // 🔴 Diseño §C.6: cancelar la venta CANCELA su orden, así que va bajo el MISMO candado de `Order` que la admisión de
        // un cobro de terminal y el registro del dinero, respetando la jerarquía de vales: sesión (arriba) → tickets
        // ORDER BY id → Order. Ya con el candado: relectura, sin dinero y sin cobro de terminal vivo (409 del contrato).
        await tx.$queryRaw`SELECT id FROM "AreaTicket" WHERE "venueId" = ${venueId} AND "checkoutSessionId" = ${fresh.id} ORDER BY id FOR UPDATE`
        if (fresh.orderId) {
          // hz:e82938e1:D40: la cocina deja de ver la venta cancelada. Los renglones de vale no van a cocina, pero un producto suelto
          // que el POS le agregó sí: su comanda pendiente se quedaba en la pantalla. Si la revisión de abajo la rechaza, todo se revierte.
          await retirarComandasDeVentaAnulada(tx, venueId, fresh.orderId, {
            staffId: actor,
            reason: 'Venta de vales cancelada',
          })
          await assertOrderCancellableUnderLock(tx, { venueId, orderId: fresh.orderId })
          // 🔴 LEALTAD (hz:a8104ac8:D1): el premio de sellos y los puntos canjeados vuelven al cliente, como al quitar el descuento.
          await devolverCanjesDeVentaAnuladaEnTx(tx, {
            venueId,
            orderId: fresh.orderId,
            staffId: actor,
            camino: 'cancelAreaTicketCheckout',
          })
          const cancelacion = await tx.order.updateMany({
            where: { id: fresh.orderId, venueId, paymentStatus: 'PENDING' },
            // hz:e82938e1:D39 (como D38 en `cancelOrderInTransaction`): la marca de «por mandar a cocina» se va con la anulación. Si se
            // quedaba y el dinero ya capturado reabría la cuenta antes del barrido (cada minuto), el barrido armaba la comanda de una
            // cancelada reabierta (regla S1: no vuelve a la cocina).
            data: { status: 'CANCELLED', kitchenPendingAt: null, version: { increment: 1 } },
          })
          if (cancelacion.count > 0) ordenCancelada = fresh.orderId
        }
        await liberarValesYCancelarSesion(tx, { venueId, sessionId: fresh.id, cancelIdempotencyKey: idempotencyKey })
        return tx.areaTicketCheckoutSession.findUniqueOrThrow({ where: { id: fresh.id }, include: checkoutInclude })
      })()
      return { cancelled, ordenCancelada }
    },
    { etiqueta: 'cancelAreaTicketCheckout', timeout: 15_000, maxWait: 5_000 },
  )

  // Las pantallas abiertas se enteran de que la orden de la venta ya no es una cuenta viva (auditoría Fable 11-sep,
  // P3-7). Sólo si ESTA llamada la canceló: un reintento idempotente sobre una venta ya cancelada no vuelve a avisar.
  if (ordenCancelada) await avisarOrdenCancelada(venueId, ordenCancelada, 'CANCELLED')

  void logAction({
    staffId,
    venueId,
    action: 'AREA_TICKET_CHECKOUT_CANCELLED',
    entity: 'AreaTicketCheckoutSession',
    entityId: sessionId,
    data: { orderId: cancelled.orderId, ticketIds: session.tickets.map(ticket => ticket.id) },
  })
  return mapCheckout(cancelled)
}

/**
 * Lo que la cancelación de una venta de vales le hace a SU sesión: los vales reclamados vuelven a ISSUED (sin venta) y la sesión queda
 * CANCELLED sin intento activo. CALLER_LOCKED: sesión → vales ya bloqueados. Lo comparten la ruta de vales (`cancelAreaTicketCheckout`)
 * y el registro del dinero ya capturado sobre una venta que se canceló por la ruta GENERAL (R6-1, `lockAreaTicketCheckoutForPayment`),
 * para que las dos cancelaciones lleguen al mismo estado.
 */
async function liberarValesYCancelarSesion(
  tx: Prisma.TransactionClient,
  a: { venueId: string; sessionId: string; cancelIdempotencyKey: string | null },
): Promise<void> {
  await tx.areaTicket.updateMany({
    where: { venueId: a.venueId, checkoutSessionId: a.sessionId, status: AreaTicketStatus.CLAIMED },
    data: {
      status: AreaTicketStatus.ISSUED,
      checkoutSessionId: null,
      orderId: null,
      claimedAt: null,
      claimExpiresAt: null,
      version: { increment: 1 },
    },
  })
  await tx.areaTicketCheckoutSession.update({
    where: { id: a.sessionId },
    data: {
      status: AreaTicketCheckoutStatus.CANCELLED,
      ...(a.cancelIdempotencyKey ? { cancelIdempotencyKey: a.cancelIdempotencyKey } : {}),
      activePaymentAttemptId: null,
      version: { increment: 1 },
    },
  })
}

/** `FOR UPDATE NOWAIT` sobre una fila que tiene otra transacción ⇒ `lock_not_available` (55P03), como `esFilaTomadaSinEsperar`. */
function esFilaTomadaPorOtraCaja(error: unknown): boolean {
  const texto = error instanceof Error ? error.message : String(error)
  const codigo = (error as { meta?: { code?: unknown } } | null)?.meta?.code
  return codigo === '55P03' || /55P03|could not obtain lock/i.test(texto)
}

/** Lo que soltó una cancelación general de una venta de vales (D2): su sesión y sus vales. */
export type ValesSoltados = { sessionId: string; ticketIds: string[] }

/**
 * 🔴 D2 (21-oct-2026, tablero hz:11d84b54:D2): la venta de vales también se cancela por la ruta GENERAL —el DELETE del POS, la terminal,
 * la cola sin red (`cancelOrderInTransaction`), el panel (`deleteOrder`, `updateOrder`) y «Anular» todo en la TPV (`voidItems`)—, que no
 * tocaba su sesión: quedaba MATERIALIZED con sus vales CLAIMED y nada los soltaba (`releaseExpiredClaims` sólo vence sesiones OPEN; el
 * barrido de R12-3 excluye ventas canceladas). Al re-escanear: «Este vale está siendo cobrado en otra caja», para siempre.
 *
 * Va DESPUÉS de `assertOrderCancellableUnderLock` (la orden ya bloqueada; el 400 de «tiene dinero» y el 409 del cobro de terminal
 * conservan su prioridad) y antes de escribir la cancelación. La venta queda como la deja la ruta de vales (`cancelAreaTicketCheckout`):
 * OPEN/MATERIALIZED ⇒ vales ISSUED y sesión CANCELLED; un cobro de vales que puede estar en camino ⇒ el MISMO 409; PAID (venta devuelta
 * y luego cancelada), CANCELLED o EXPIRED ⇒ nada.
 *
 * 🔴 La sesión y sus vales se toman SIN ESPERAR (Codex r1 #1 y r2 #1). La jerarquía de vales es sesión → vales → orden, y aquí la orden
 * (y las hermanas de su mesa) ya están tomadas: esperar la sesión podía cruzarse con un cobro, un armado, una liquidación de varias
 * cuentas o la cancelación de una hermana (40P01). Sin espera no hay ciclo: D2 no le agrega a la cancelación ninguna espera que no
 * tuviera. Si otra caja tiene la sesión o un vale, 409 `VERSION_CONFLICT` (la cola sin red lo reintenta) y la transacción entera se
 * revierte: la cancelación no se escribe.
 *
 * Devuelve lo que soltó (o `null`) para que quien llama lo anote con `auditarValesSoltados` DESPUÉS del commit (Codex r3 #1): una
 * bitácora dentro de la transacción revisa la liga al empleado con un candado implícito que sí espera.
 */
export async function soltarValesAlCancelarLaVenta(
  tx: Prisma.TransactionClient,
  input: { venueId: string; orderId: string },
): Promise<ValesSoltados | null> {
  const candidata = await tx.areaTicketCheckoutSession.findFirst({
    where: { venueId: input.venueId, orderId: input.orderId },
    select: { id: true },
  })
  if (!candidata) return null
  const sinEsperar = async (tomar: () => Promise<unknown>) => {
    try {
      await tomar()
    } catch (error) {
      if (esFilaTomadaPorOtraCaja(error)) {
        throw domainError(409, 'VERSION_CONFLICT', 'Esta venta de vales se está cobrando o cambiando en otra caja; vuelve a intentarlo.')
      }
      throw error
    }
  }
  await sinEsperar(
    () =>
      tx.$queryRaw`SELECT id FROM "AreaTicketCheckoutSession" WHERE id = ${candidata.id} AND "venueId" = ${input.venueId} FOR UPDATE NOWAIT`,
  )
  const sesion = await tx.areaTicketCheckoutSession.findFirst({
    where: { id: candidata.id, venueId: input.venueId, orderId: input.orderId },
    select: { id: true, status: true, tickets: { select: { id: true }, orderBy: { id: 'asc' } } },
  })
  if (!sesion) return null
  if (
    checkoutStatusIn(sesion.status, [
      AreaTicketCheckoutStatus.PAYMENT_PENDING,
      AreaTicketCheckoutStatus.PARTIALLY_PAID,
      AreaTicketCheckoutStatus.RECONCILIATION_REQUIRED,
    ])
  ) {
    throw domainError(409, 'CHECKOUT_HAS_PAYMENT', 'Esta venta ya tiene o podría tener un pago; usa conciliación o reembolso.')
  }
  if (!checkoutStatusIn(sesion.status, [AreaTicketCheckoutStatus.OPEN, AreaTicketCheckoutStatus.MATERIALIZED])) return null
  if (sesion.tickets.length > 0) {
    await sinEsperar(() =>
      tx.$queryRaw(
        Prisma.sql`SELECT id FROM "AreaTicket" WHERE "venueId" = ${input.venueId} AND id IN (${Prisma.join(
          sesion.tickets.map(ticket => ticket.id),
        )}) ORDER BY id FOR UPDATE NOWAIT`,
      ),
    )
  }
  await liberarValesYCancelarSesion(tx, { venueId: input.venueId, sessionId: sesion.id, cancelIdempotencyKey: null })
  return { sessionId: sesion.id, ticketIds: sesion.tickets.map(ticket => ticket.id) }
}

/** D2: la bitácora de los vales que soltó una cancelación general, después del commit (nunca lanza; Codex r3 #1). */
export function auditarValesSoltados(input: {
  venueId: string
  orderId: string
  staffId?: string | null
  soltados: ValesSoltados | null | undefined
}): void {
  if (!input.soltados) return
  void logAction({
    staffId: input.staffId ?? undefined,
    venueId: input.venueId,
    action: 'AREA_TICKET_CHECKOUT_CANCELLED',
    entity: 'AreaTicketCheckoutSession',
    entityId: input.soltados.sessionId,
    data: { orderId: input.orderId, motivo: 'ORDEN_CANCELADA_POR_LA_RUTA_GENERAL', ticketIds: input.soltados.ticketIds },
  })
}

export async function recordAreaTicketPrintAttempt(venueId: string, ticketId: string, input: RecordPrintAttemptInput) {
  const idempotencyKey = requireIdempotencyKey(input.idempotencyKey)
  const terminal = await resolveTerminal(venueId, input.deviceUid)
  const ticket = await prisma.areaTicket.findFirst({
    where: { id: ticketId, venueId },
    include: ticketInclude,
  })
  if (!ticket) throw domainError(404, 'AREA_TICKET_NOT_FOUND', 'No encontramos ese vale en esta sucursal.')
  if (terminal.id !== ticket.sourceTerminalId && !terminal.canIssueAreaTickets) {
    throw new ForbiddenError('Esta terminal no puede imprimir vales de área.', 'TERMINAL_AREA_MISMATCH')
  }
  if (input.kind === AreaTicketPrintAttemptKind.REPRINT && !input.reason?.trim()) {
    throw new BadRequestError('La reimpresión requiere un motivo.')
  }
  const staffId = await validateStaffVenue(input.staffId ?? undefined, venueId)
  const existing = await prisma.areaTicketPrintAttempt.findUnique({
    where: { areaTicketId_idempotencyKey: { areaTicketId: ticket.id, idempotencyKey } },
  })
  if (existing) return { attempt: existing, ticket: mapTicket(ticket) }

  const result = await prisma.$transaction(async tx => {
    const attempt = await tx.areaTicketPrintAttempt.create({
      data: {
        areaTicketId: ticket.id,
        idempotencyKey,
        terminalId: terminal.id,
        staffId: staffId ?? null,
        status: input.status,
        kind: input.kind,
        reason: input.reason?.trim() || null,
        errorCode: input.errorCode?.trim() || null,
      },
    })
    const printed = input.status === AreaTicketPrintAttemptStatus.PRINTED
    await tx.areaTicket.update({
      where: { id: ticket.id },
      data: {
        ...(printed
          ? {
              printStatus: 'PRINTED',
              ...(input.kind === AreaTicketPrintAttemptKind.ORIGINAL && !ticket.printedAt ? { printedAt: new Date() } : {}),
            }
          : ticket.printStatus === 'PRINTED'
            ? {}
            : { printStatus: 'PRINT_FAILED' }),
      },
    })
    const fresh = await tx.areaTicket.findUniqueOrThrow({ where: { id: ticket.id }, include: ticketInclude })
    return { attempt, ticket: fresh }
  })

  void logAction({
    staffId,
    venueId,
    action:
      input.kind === AreaTicketPrintAttemptKind.REPRINT
        ? 'AREA_TICKET_REPRINTED'
        : input.status === AreaTicketPrintAttemptStatus.FAILED
          ? 'AREA_TICKET_PRINT_FAILED'
          : 'AREA_TICKET_PRINTED',
    entity: 'AreaTicketPrintAttempt',
    entityId: result.attempt.id,
    data: {
      ticketId,
      code: ticket.code,
      kind: input.kind,
      status: input.status,
      reason: input.reason,
      errorCode: input.errorCode,
    },
  })
  return { attempt: result.attempt, ticket: mapTicket(result.ticket) }
}

export async function resolveAreaTicketScan(
  venueId: string,
  code: string,
  context: 'CHECKOUT' | 'AREA_DELIVERY' | 'PRODUCT_LOOKUP',
  deviceUid: string,
) {
  const normalized = code.trim()
  if (!normalized) throw new BadRequestError('code es requerido.')
  const terminal = await resolveTerminal(venueId, deviceUid)
  const [entitled, settings, product, ticket, deliveryOrder] = await Promise.all([
    venueHasFeatureAccess(venueId, 'AREA_TICKETS'),
    getSettingsRecord(venueId),
    prisma.product.findFirst({
      where: {
        venueId,
        active: true,
        deletedAt: null,
        OR: [{ gtin: normalized }, { sku: normalized }],
      },
      select: { id: true, name: true, sku: true, gtin: true, soldByWeight: true, price: true },
    }),
    prisma.areaTicket.findUnique({
      where: { venueId_code: { venueId, code: normalized } },
      include: ticketInclude,
    }),
    context === 'AREA_DELIVERY'
      ? prisma.order.findUnique({
          where: { venueId_areaDeliveryCode: { venueId, areaDeliveryCode: normalized } },
          select: { id: true, orderNumber: true, paymentStatus: true, status: true, areaDeliveryCode: true },
        })
      : Promise.resolve(null),
  ])
  const moduleEnabled = entitled && settings?.enabled === true
  const deliveryReceiptCandidate = moduleEnabled && context === 'AREA_DELIVERY' && deliveryOrder
  if (deliveryReceiptCandidate) {
    assertDeliveryMethodAllowed(settings.deliveryVerificationMode, AreaTicketFulfillmentMethod.RECEIPT_SCAN)
  }
  const candidates = [
    ...(product ? ['PRODUCT'] : []),
    ...(moduleEnabled && ticket ? [ticket.status === AreaTicketStatus.PAID ? 'PAID_AREA_TICKET' : 'AREA_TICKET'] : []),
    ...(deliveryReceiptCandidate ? ['DELIVERY_RECEIPT'] : []),
  ]
  if (candidates.length === 0) return { type: 'UNKNOWN', code: normalized }
  if (candidates.length > 1) {
    return { type: 'AMBIGUOUS', code: normalized, candidates }
  }
  if (candidates[0] === 'PRODUCT') {
    return {
      type: 'PRODUCT',
      code: normalized,
      product: product ? { ...product, price: money(product.price) } : null,
    }
  }
  if (candidates[0] === 'DELIVERY_RECEIPT') {
    return {
      type: 'DELIVERY_RECEIPT',
      code: normalized,
      order: deliveryOrder,
      terminalArea: terminal.fulfillmentArea,
    }
  }
  return {
    type: candidates[0],
    code: normalized,
    ticket: ticket ? mapTicket(ticket) : null,
  }
}

// Exportadas (Task 9, §caja externa fase 1): `areaTicketExternal.mobile.service.ts`
// reutiliza este MISMO par encode/decode para la cola de cobros por confirmar,
// en vez de duplicar el mecanismo de cursor estable en un segundo archivo.
export function encodePendingCursor(ticket: { issuedAt: Date; id: string }): string {
  return Buffer.from(`${ticket.issuedAt.toISOString()}|${ticket.id}`).toString('base64url')
}

export function decodePendingCursor(cursor?: string | null): { issuedAt: Date; id: string } | null {
  if (!cursor) return null
  try {
    const [date, id] = Buffer.from(cursor, 'base64url').toString('utf8').split('|')
    const issuedAt = new Date(date)
    if (!id || Number.isNaN(issuedAt.getTime())) throw new Error('invalid')
    return { issuedAt, id }
  } catch {
    throw new BadRequestError('El cursor de pendientes no es válido.')
  }
}

async function assertDeliveryTerminal(venueId: string, deviceUid: string) {
  const terminal = await resolveTerminal(venueId, deviceUid)
  if (!terminal.canDeliverAreaTickets || !terminal.fulfillmentAreaId || !terminal.fulfillmentArea?.active) {
    throw new ForbiddenError('Esta terminal no está configurada para entregar vales.', 'TERMINAL_AREA_MISMATCH')
  }
  return terminal
}

export async function listPendingAreaTicketFulfillment(
  venueId: string,
  input: { deviceUid: string; cursor?: string | null; limit?: number },
) {
  const terminal = await assertDeliveryTerminal(venueId, input.deviceUid)
  const cursor = decodePendingCursor(input.cursor)
  const limit = Math.max(1, Math.min(input.limit ?? 50, MAX_PAGE_SIZE))
  const tickets = await prisma.areaTicket.findMany({
    where: {
      venueId,
      fulfillmentAreaId: terminal.fulfillmentAreaId!,
      fulfillmentModeSnapshot: { not: FulfillmentMode.IMMEDIATE },
      fulfillment: null,
      // La lista es la UNIÓN, explícita por ruta — nunca "si no hay Order,
      // inclúyelo". Nativos: pagados como siempre. Externos: cobro ya
      // elegible (mismo conjunto que habilita entregar en `fulfillAreaTicket`)
      // Y el área en modo TRACKED — un área UNTRACKED entrega mirando el
      // papel y no debe acumular una cola que nadie va a vaciar.
      AND: [
        {
          OR: [
            {
              settlementRoute: AreaSettlementRoute.AVOQADO,
              status: AreaTicketStatus.PAID,
              order: { paymentStatus: 'PAID', status: { notIn: ['CANCELLED', 'DELETED'] } },
            },
            {
              settlementRoute: AreaSettlementRoute.EXTERNAL,
              status: AreaTicketStatus.ISSUED,
              fulfillmentArea: { externalDeliveryTracking: ExternalDeliveryTracking.TRACKED },
              externalSettlement: { status: { in: YA_COBRADO_AFUERA } },
            },
          ],
        },
        // Segundo elemento de `AND` (no un `OR` en el mismo nivel que el de
        // arriba): un objeto literal con dos claves `OR` colisionaría — la
        // segunda pisaría a la primera en silencio — así que el cursor viaja
        // en su PROPIA cláusula.
        ...(cursor ? [{ OR: [{ issuedAt: { gt: cursor.issuedAt } }, { issuedAt: cursor.issuedAt, id: { gt: cursor.id } }] }] : []),
      ],
    },
    include: ticketInclude,
    orderBy: [{ issuedAt: 'asc' }, { id: 'asc' }],
    take: limit + 1,
  })
  const hasMore = tickets.length > limit
  const page = hasMore ? tickets.slice(0, limit) : tickets
  return {
    fulfillmentArea: terminal.fulfillmentArea,
    tickets: page.map(mapTicket),
    nextCursor: hasMore ? encodePendingCursor(page[page.length - 1]) : null,
  }
}

export async function resolveAreaTicketFulfillment(venueId: string, deliveryCode: string, deviceUid: string) {
  const terminal = await assertDeliveryTerminal(venueId, deviceUid)
  const settings = await getSettingsRecord(venueId)
  assertDeliveryMethodAllowed(
    settings?.deliveryVerificationMode ?? AreaTicketDeliveryVerificationMode.PAPER_OR_SCAN,
    AreaTicketFulfillmentMethod.RECEIPT_SCAN,
  )
  const order = await prisma.order.findUnique({
    where: { venueId_areaDeliveryCode: { venueId, areaDeliveryCode: deliveryCode.trim() } },
    select: {
      id: true,
      orderNumber: true,
      paymentStatus: true,
      status: true,
      areaDeliveryCode: true,
      areaTickets: {
        where: { fulfillmentAreaId: terminal.fulfillmentAreaId! },
        include: ticketInclude,
        orderBy: [{ issuedAt: 'asc' }, { id: 'asc' }],
      },
    },
  })
  if (!order) throw domainError(404, 'AREA_TICKET_NOT_FOUND', 'No encontramos ese comprobante en esta sucursal.')
  if (order.paymentStatus === 'REFUNDED' || order.status === 'CANCELLED' || order.status === 'DELETED') {
    throw domainError(409, 'AREA_TICKET_ORDER_REFUNDED', 'La venta fue cancelada o reembolsada; no se puede entregar.')
  }
  if (order.paymentStatus !== 'PAID') {
    throw domainError(409, 'AREA_TICKET_NOT_PAID', 'El comprobante todavía no está completamente pagado.')
  }
  return {
    order: {
      id: order.id,
      orderNumber: order.orderNumber,
      areaDeliveryCode: order.areaDeliveryCode,
      paymentStatus: order.paymentStatus,
    },
    fulfillmentArea: terminal.fulfillmentArea,
    tickets: order.areaTickets.map(mapTicket),
  }
}

export async function fulfillAreaTicket(venueId: string, ticketId: string, input: FulfillAreaTicketInput) {
  const idempotencyKey = requireIdempotencyKey(input.idempotencyKey)
  const terminal = await assertDeliveryTerminal(venueId, input.deviceUid)
  const staffId = await validateStaffVenue(input.staffId ?? undefined, venueId)

  const result = await prisma.$transaction(
    async tx => {
      await tx.$queryRaw`SELECT id FROM "AreaTicket" WHERE id = ${ticketId} AND "venueId" = ${venueId} FOR UPDATE`
      const ticket = await tx.areaTicket.findFirst({
        where: { id: ticketId, venueId },
        include: {
          fulfillment: {
            include: {
              deliveredByStaff: { select: { firstName: true, lastName: true } },
              terminal: { select: { id: true, name: true } },
            },
          },
          order: {
            select: { id: true, paymentStatus: true, status: true },
          },
          // Sólo la rama EXTERNAL de abajo la lee — null en la ruta AVOQADO,
          // igual que en `ticketInclude` (issueAreaTicket sólo crea el
          // settlement cuando el área es EXTERNAL).
          externalSettlement: { select: { status: true } },
        },
      })
      if (!ticket) throw domainError(404, 'AREA_TICKET_NOT_FOUND', 'No encontramos ese vale en esta sucursal.')
      if (ticket.fulfillmentAreaId !== terminal.fulfillmentAreaId) {
        throw new ForbiddenError('El vale pertenece a otra área.', 'TERMINAL_AREA_MISMATCH')
      }
      if (ticket.fulfillment) {
        return { fulfillment: ticket.fulfillment, created: false }
      }
      if (ticket.fulfillmentModeSnapshot === FulfillmentMode.IMMEDIATE) {
        throw domainError(409, 'AREA_TICKET_FULFILLMENT_NOT_REQUIRED', 'Este vale se entregó al momento y no requiere confirmación manual.')
      }
      const settings = await getSettingsRecord(venueId, tx)
      assertDeliveryMethodAllowed(settings?.deliveryVerificationMode ?? AreaTicketDeliveryVerificationMode.PAPER_OR_SCAN, input.method)

      // Bifurcación EXPLÍCITA por ruta — nunca implícita ("si no hay orden,
      // sáltate la validación"). Cada rama nombra su propia ruta y trae su
      // propio predicado de elegibilidad; confundirlas convertiría cualquier
      // `orderId` nulo ACCIDENTAL de la ruta nativa en una entrega gratis.
      if (ticket.settlementRoute === AreaSettlementRoute.EXTERNAL) {
        // Ruta externa: no hay Order que pagar — la autorización sale del
        // cobro que alguien declaró en la caja externa. Mismo conjunto de
        // estados que `YA_COBRADO_AFUERA` ya usa en `cancelAreaTicket` para
        // "la otra caja cobró, o se dio por cobrado sin verificar": es el
        // MISMO hecho visto desde el otro lado — ahí bloquea cancelar, aquí
        // habilita entregar. DISCREPANCY entra a propósito: el producto ya se
        // cobró en la otra caja, retenerlo castigaría al cliente por un error
        // de captura del importe.
        //
        // Nota (Task 16, cierre de fase): esta rama NO revisa `ticket.status`
        // — sólo el settlement. Hoy es IMPOSIBLE que un vale CANCELLED o
        // EXPIRED llegue hasta aquí (es decir, con un settlement dentro de
        // `YA_COBRADO_AFUERA`), verificado por tres vías independientes:
        //   1. EXPIRED sólo se escribe en un sitio de todo el código:
        //      `addTicketToCheckout` (este archivo, ~línea 1246). Esa MISMA
        //      función rechaza cualquier vale EXTERNAL con
        //      `AREA_TICKET_IS_EXTERNAL` (~línea 1220) ANTES de llegar a esa
        //      escritura — mismo ticket, mismo bloque secuencial, sin
        //      re-fetch entre medias. Ningún otro código pone EXPIRED.
        //   2. Ida (elegible → CANCELLED): `cancelAreaTicket` (~líneas 1003 y
        //      1027) bloquea cancelar en cuanto `externalSettlement.status`
        //      ya está en `YA_COBRADO_AFUERA` — un vale que ya calificaría
        //      para entregarse no se puede cancelar después.
        //   3. Vuelta (CANCELLED → elegible): `confirmExternalSettlement`
        //      (`areaTicketExternal.mobile.service.ts:255`) — la ÚNICA
        //      función que escribe CONFIRMED o DISCREPANCY — exige
        //      `ticket.status === ISSUED` ANTES de tocar el settlement, así
        //      que un vale ya CANCELLED no puede volverse elegible después.
        //      (El tercer miembro de `YA_COBRADO_AFUERA`, ASSUMED, hoy no lo
        //      escribe ningún código de producción — Tasks 8/9.)
        // Las vías 2 y 3 cubren los dos órdenes posibles de cancelar/confirmar;
        // la 1 descarta EXPIRED sin importar el orden.
        //
        // El día que exista vencimiento de vales EXTERNAL (hoy NO existe: el
        // job de conciliación de la Task 12 sólo LEE `status: ISSUED`, nunca
        // escribe EXPIRED — `src/jobs/areaTicketExternalReconciliation.job.ts`),
        // esta rama sí podría recibir un vale vencido con settlement ya
        // confirmado, y hoy lo entregaría sin decir nada. Cuando eso se
        // construya, hay que decidir a propósito: ¿se entrega igual porque el
        // cliente ya pagó en la otra caja (bloquear castigaría un vencimiento
        // de bookkeeping interno, no una falta de pago — mismo razonamiento
        // que la Task 10 usó para dejar pasar DISCREPANCY), o se exige un paso
        // de reactivación primero? No cambiar este comportamiento sin decidir
        // esto explícitamente.
        const externalStatus = ticket.externalSettlement?.status
        if (!externalStatus || !YA_COBRADO_AFUERA.includes(externalStatus)) {
          throw domainError(409, 'AREA_TICKET_EXTERNAL_NOT_CONFIRMED', 'Confirma el cobro en la caja antes de entregar este vale.')
        }
      } else {
        // Ruta nativa (AVOQADO): idéntica a v7, sin tocar.
        if (!ticket.order || ticket.order.paymentStatus !== 'PAID' || ticket.status !== AreaTicketStatus.PAID) {
          throw domainError(409, 'AREA_TICKET_NOT_PAID', 'Este vale todavía no está completamente pagado.')
        }
        if (ticket.order.status === 'CANCELLED' || ticket.order.status === 'DELETED') {
          throw domainError(409, 'AREA_TICKET_ORDER_REFUNDED', 'La venta fue cancelada o reembolsada.')
        }
      }

      const fulfillment = await tx.areaTicketFulfillment.create({
        data: {
          areaTicketId: ticket.id,
          // `?? null` cubre las DOS rutas con la misma línea: en AVOQADO el
          // guard de arriba ya garantizó que `ticket.orderId` existe; en
          // EXTERNAL el CHECK `area_ticket_external_no_avoqado_circuit`
          // (Task 2) garantiza que siempre es null — esta ruta nunca crea Order.
          orderId: ticket.orderId ?? null,
          settlementRoute: ticket.settlementRoute,
          fulfillmentAreaId: terminal.fulfillmentAreaId!,
          method: input.method,
          idempotencyKey,
          deliveredByStaffId: staffId ?? null,
          terminalId: terminal.id,
        },
        include: {
          deliveredByStaff: { select: { firstName: true, lastName: true } },
          terminal: { select: { id: true, name: true } },
        },
      })

      if (ticket.settlementRoute !== AreaSettlementRoute.EXTERNAL) {
        // Sólo la ruta nativa transiciona `AreaTicket.status` (PAID → DELIVERED),
        // con concurrencia optimista sobre `version`. La ruta EXTERNAL NUNCA
        // toca `status` — el CHECK de la Task 2 sólo permite
        // ISSUED/CANCELLED/EXPIRED ahí; la entrega se lee de la EXISTENCIA del
        // fulfillment que se acaba de crear arriba, no de un estado del vale.
        const transitioned = await tx.areaTicket.updateMany({
          where: {
            id: ticket.id,
            venueId,
            status: AreaTicketStatus.PAID,
            version: ticket.version,
          },
          data: { status: AreaTicketStatus.DELIVERED, version: { increment: 1 } },
        })
        if (transitioned.count !== 1) {
          throw domainError(409, 'AREA_TICKET_FULFILLMENT_CONFLICT', 'Otra terminal entregó el vale al mismo tiempo.')
        }
      }

      return { fulfillment, created: true }
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
  )

  if (result.created) {
    void logAction({
      staffId,
      venueId,
      action: 'AREA_TICKET_FULFILLED',
      entity: 'AreaTicketFulfillment',
      entityId: result.fulfillment.id,
      data: {
        ticketId,
        fulfillmentAreaId: terminal.fulfillmentAreaId,
        terminalId: terminal.id,
        method: input.method,
      },
    })
  }
  return {
    alreadyFulfilled: !result.created,
    fulfillment: {
      id: result.fulfillment.id,
      method: result.fulfillment.method,
      deliveredAt: result.fulfillment.deliveredAt,
      deliveredBy: result.fulfillment.deliveredByStaff
        ? `${result.fulfillment.deliveredByStaff.firstName} ${result.fulfillment.deliveredByStaff.lastName}`.trim()
        : null,
      terminal: result.fulfillment.terminal,
    },
  }
}

export interface LockedAreaTicketPayment {
  sessionId: string
  attemptId: string
}

/**
 * Se llama DENTRO de la transacción del servicio de pago y ANTES de bloquear la
 * Order. Mantiene la jerarquía session → tickets → order y prepara un intento
 * aunque un cliente viejo no haya llamado explícitamente `prepare-payment`.
 */
/**
 * SÓLO los candados de la jerarquía de vales (session → tickets → Order), sin preparar nada. Existe porque el
 * registrador tiene que ARBITRAR (S0: ¿este intento es el ganador de la solicitud o una posible segunda captura?)
 * DESPUÉS de tomar los candados y ANTES de preparar el intento de vales — `lockAreaTicketCheckoutForPayment`
 * rechaza una sesión ya pagada, y eso dejaba fuera, sin evidencia, al segundo intento acreditado (Codex, P1-3).
 * `null` = la orden no tiene sesión de vales.
 */
export async function lockAreaTicketCheckoutHierarchy(
  tx: Prisma.TransactionClient,
  input: { venueId: string; orderId: string },
  options: { lockOrder?: boolean } = {},
) {
  const candidate = await tx.areaTicketCheckoutSession.findFirst({
    where: { venueId: input.venueId, orderId: input.orderId },
    select: { id: true },
  })
  if (!candidate) return null

  await tx.$queryRaw`SELECT id FROM "AreaTicketCheckoutSession" WHERE id = ${candidate.id} AND "venueId" = ${input.venueId} FOR UPDATE`
  const session = await tx.areaTicketCheckoutSession.findFirst({
    where: { id: candidate.id, venueId: input.venueId, orderId: input.orderId },
    include: {
      // R11-8: el modo de entrega lo usa el cierre por otro canal (`cerrarSesionDeValesAlCerrarLaVenta`) con los vales ya bloqueados.
      tickets: { select: { id: true, fulfillmentModeSnapshot: true }, orderBy: { id: 'asc' } },
      paymentAttempts: { orderBy: { sequence: 'desc' }, take: 1 },
    },
  })
  if (!session) throw domainError(409, 'CHECKOUT_SESSION_STALE', 'La sesión de vales ya no existe.')
  if (session.tickets.length > 0) {
    await tx.$queryRaw(
      Prisma.sql`SELECT id FROM "AreaTicket" WHERE "venueId" = ${input.venueId} AND id IN (${Prisma.join(
        session.tickets.map(ticket => ticket.id),
      )}) ORDER BY id FOR UPDATE`,
    )
  }
  // Un escritor de varias ventas difiere TODAS las Orders hasta tener TODAS las sesiones/vales.
  if (options.lockOrder !== false)
    await tx.$queryRaw`SELECT id FROM "Order" WHERE id = ${input.orderId} AND "venueId" = ${input.venueId} FOR UPDATE`
  return { session }
}

export async function lockAreaTicketCheckoutForPayment(
  tx: Prisma.TransactionClient,
  input: {
    venueId: string
    orderId: string
    idempotencyKey?: string | null
    amount: Prisma.Decimal
    method: PaymentMethod
    /**
     * 🔴 R11-8 (ronda 11): el dinero YA se capturó (la TPV registra lo que el banco aprobó o el efectivo que ya entró). Ese registro
     * nunca recibe 409 de la sesión. Sin decirlo, falla CERRADO como un cobro NUEVO (el efectivo del POS, `cobroNuevo`).
     */
    dineroCapturado?: boolean
    /** Lo que dirá el caso de dinero si la venta ya estaba cancelada. Sin decirlo, `amount` y `method`. */
    paraElCaso?: {
      /** Todo lo que entró, en pesos: venta + propina + ajuste de efectivo. */
      cobrado: Prisma.Decimal
      /** Con qué se pagó de verdad (la forma del catálogo del negocio), si no es `method`. */
      metodoDePago?: PaymentMethod
      /** `TerminalPaymentRequest.id` si este cobro es el de una solicitud POS → TPV: el vigilante abre el suyo con esa misma llave. */
      solicitud?: string
    }
  },
): Promise<LockedAreaTicketPayment | null> {
  // Los candados son reentrantes dentro de la misma transacción: si el registrador ya los tomó, aquí no cuestan.
  const locked = await lockAreaTicketCheckoutHierarchy(tx, { venueId: input.venueId, orderId: input.orderId })
  if (!locked) return null
  const { session } = locked
  // 🔴 R6-1 (efectivo sin red; Codex r5 #1): la venta también se cancela por la ruta GENERAL (DELETE móvil, la cola, el panel), que no
  // toca la sesión: queda MATERIALIZED (o PAID, si la venta se devolvió antes) con la orden CANCELLED, y la finalización rechazaba el
  // dinero capturado con 409 `CHECKOUT_ORDER_NOT_PAYABLE` (todo se revertía). Con la orden ya bloqueada aquí (la jerarquía la toma al
  // final), una orden anulada es lo mismo que una sesión cancelada: el dinero se registra a nivel venta. Si la sesión todavía no tenía
  // cobro (OPEN/MATERIALIZED), se deja como la deja la ruta de vales (vales liberados, sesión CANCELLED); una sesión ya PAID (venta
  // devuelta y cancelada) no se toca.
  const orden = input.dineroCapturado
    ? await tx.order.findFirst({ where: { id: input.orderId, venueId: input.venueId }, select: { status: true, orderNumber: true } })
    : null
  const ordenAnulada = ['CANCELLED', 'DELETED'].includes(orden?.status ?? '')
  if (ordenAnulada && checkoutStatusIn(session.status, [AreaTicketCheckoutStatus.OPEN, AreaTicketCheckoutStatus.MATERIALIZED])) {
    await liberarValesYCancelarSesion(tx, { venueId: input.venueId, sessionId: session.id, cancelIdempotencyKey: null })
    await tx.activityLog.create({
      data: {
        action: 'AREA_TICKET_CHECKOUT_CANCELLED',
        entity: 'AreaTicketCheckoutSession',
        entityId: session.id,
        venueId: input.venueId,
        data: { orderId: input.orderId, motivo: 'ORDEN_CANCELADA_POR_LA_RUTA_GENERAL', idempotencyKey: input.idempotencyKey ?? null },
      },
    })
  }
  // 🔴 R12-1 (ronda 12; Codex recheck-16 #1): $100 recibidos en la TPV, el registro se demora y un gerente cancela la sesión desde el
  // POS. El dinero ya capturado no recibe 409 por eso: sigue la MISMA regla de nivel venta que una venta sin vales cancelada (se registra
  // y la cuenta se reabre, `reabrirSiRecibeDinero`, con su bitácora `ORDER_REOPENED_BY_CAPTURED_PAYMENT`). Por eso `null`: ni intento,
  // ni sesión (sigue cancelada), ni los vales que la cancelación liberó (no se consumen ni se apropian: `createSalePostingInTx` deja
  // fuera el renglón cuyo vale liberó la cancelación o cuya reserva ya se consumió, R13-2). El cobro NUEVO sigue rechazado abajo,
  // antes de tomar el dinero.
  if (
    ordenAnulada ||
    (input.dineroCapturado && checkoutStatusIn(session.status, [AreaTicketCheckoutStatus.CANCELLED, AreaTicketCheckoutStatus.EXPIRED]))
  ) {
    logger.error(
      '🚨 [AREA TICKETS v7] Dinero capturado sobre una sesión de vales ya cerrada sin cobro: se registra a nivel venta; requiere conciliación',
      {
        venueId: input.venueId,
        orderId: input.orderId,
        checkoutSessionId: session.id,
        estadoDeLaSesion: session.status,
        ordenAnulada,
        idempotencyKey: input.idempotencyKey ?? null,
      },
    )
    // hz:310453f8:D2 («Dinero: siempre hay un control», founder 9-dic): los vales que quedaron libres pudieron cobrarse otra vez en otra
    // venta, y eso sólo lo coteja una persona. Un caso por venta y cobro (repetir la petición no abre otro), con el MISMO `tx`: si el
    // cobro se revierte, no queda caso. Una sesión con cobros (venta devuelta y luego cancelada) no soltó sus vales.
    const { cobrado, metodoDePago = input.method, solicitud } = input.paraElCaso ?? { cobrado: input.amount }
    const valesLibres = checkoutStatusIn(session.status, [
      AreaTicketCheckoutStatus.OPEN,
      AreaTicketCheckoutStatus.MATERIALIZED,
      AreaTicketCheckoutStatus.CANCELLED,
      AreaTicketCheckoutStatus.EXPIRED,
    ])
    if (cobrado.gt(0))
      await abrirCasos(tx, [
        {
          category: CATEGORIA_APROBADO_TARDIO,
          // Los dos registradores exigen llave en una venta de vales; si un día faltara, cada cobro abre el suyo (nunca se esconde uno).
          key: solicitud ? llaveDeCobroTrasLiberar(solicitud) : `vales-soltados:${input.orderId}:${input.idempotencyKey ?? randomUUID()}`,
          venueId: input.venueId,
          amount: cobrado,
          expectedState: {
            motivo: valesLibres
              ? 'Entró dinero de una venta de vales que ya se había cancelado y sus vales quedaron libres: revisa si se cobraron otra vez en otra venta. Si el cliente pagó dos veces, devuélvele una; si fue un solo pago, corrige una de las dos ventas.'
              : 'Entró dinero de una venta de vales que ya se había cancelado: revisa si se cobró de más y, si es así, devuélvelo.',
          },
          observedState: {
            orderId: input.orderId,
            orderNumber: orden?.orderNumber ?? null,
            metodoDePago,
            ...(solicitud ? { solicitud } : {}),
          },
        },
      ])
    return null
  }
  const idempotencyKey = requireIdempotencyKey(input.idempotencyKey)

  const existing = await tx.areaTicketPaymentAttempt.findUnique({
    where: { checkoutSessionId_idempotencyKey: { checkoutSessionId: session.id, idempotencyKey } },
  })
  if (existing) {
    if (
      !input.dineroCapturado &&
      (existing.status === AreaTicketPaymentAttemptStatus.UNKNOWN || session.status === AreaTicketCheckoutStatus.RECONCILIATION_REQUIRED)
    ) {
      // R7-2/R8: si el pago de ESTA llave existe, quien llama ya lo devolvió antes de llegar aquí (el punto de la llave, bajo los mismos
      // candados: `salirSiLaLlaveYaTienePago` en `payCashOrder` y en `recordOrderPayment`). Aquí sólo llega un cobro sin pago.
      throw domainError(
        409,
        'CHECKOUT_RECONCILIATION_REQUIRED',
        'El resultado de este pago todavía es incierto. Consulta el mismo intento; no cobres otra vez.',
        { paymentAttemptId: existing.id },
      )
    }
    return { sessionId: session.id, attemptId: existing.id }
  }
  // 🔴 R11-8: una sesión ya cerrada (PAID: la cerró su propio cobro u otro canal), en conciliación (RR) o con otro intento vivo
  // recibe el dinero capturado con SU intento y sin tocarla: ni vuelve a PAYMENT_PENDING ni pierde el intento que la tiene. La
  // finalización lo lleva por la rama de la venta cerrada (R9-1: se registra una vez, saldo 0, alerta de sobrepago, sin consumo ni
  // efectos) o, con la venta abierta, lo concilia leyendo TODOS los cobros capturados (el del intento viejo también cuenta).
  const sesionOcupada =
    session.status === AreaTicketCheckoutStatus.PAID ||
    session.status === AreaTicketCheckoutStatus.RECONCILIATION_REQUIRED ||
    (session.status === AreaTicketCheckoutStatus.PAYMENT_PENDING && Boolean(session.activePaymentAttemptId))
  if (input.dineroCapturado && sesionOcupada) {
    const attempt = await tx.areaTicketPaymentAttempt.create({
      data: {
        checkoutSessionId: session.id,
        orderId: input.orderId,
        sequence: (session.paymentAttempts[0]?.sequence ?? 0) + 1,
        idempotencyKey,
        amount: input.amount,
        method: input.method,
        status: AreaTicketPaymentAttemptStatus.PENDING,
      },
    })
    return { sessionId: session.id, attemptId: attempt.id }
  }
  if (
    !checkoutStatusIn(session.status, [
      AreaTicketCheckoutStatus.MATERIALIZED,
      AreaTicketCheckoutStatus.PARTIALLY_PAID,
      AreaTicketCheckoutStatus.PAYMENT_PENDING,
    ])
  ) {
    throw domainError(409, 'CHECKOUT_PAYMENT_NOT_ALLOWED', `La sesión está en estado ${session.status}.`)
  }
  if (session.status === AreaTicketCheckoutStatus.PAYMENT_PENDING && session.activePaymentAttemptId) {
    throw domainError(409, 'CHECKOUT_PAYMENT_PENDING', 'Ya existe otro abono pendiente. Confírmalo antes de iniciar uno nuevo.', {
      paymentAttemptId: session.activePaymentAttemptId,
    })
  }

  const attempt = await tx.areaTicketPaymentAttempt.create({
    data: {
      checkoutSessionId: session.id,
      orderId: input.orderId,
      sequence: (session.paymentAttempts[0]?.sequence ?? 0) + 1,
      idempotencyKey,
      amount: input.amount,
      method: input.method,
      status: AreaTicketPaymentAttemptStatus.PENDING,
    },
  })
  await tx.areaTicketCheckoutSession.update({
    where: { id: session.id },
    data: {
      status: AreaTicketCheckoutStatus.PAYMENT_PENDING,
      activePaymentAttemptId: attempt.id,
      version: { increment: 1 },
    },
  })
  return { sessionId: session.id, attemptId: attempt.id }
}

/**
 * `orderId` es NULLABLE a propósito: la ruta EXTERNAL consume al emitir y NUNCA tiene
 * Order (lo prohíbe el CHECK `area_ticket_external_no_avoqado_circuit`). Antes esa ruta
 * pasaba aquí el id del VALE para satisfacer un parámetro `string` — dos cuids del mismo
 * tipo, así que el compilador no podía ver la mentira. Hoy es inocuo (el valor sólo se
 * devuelve y ambos llamadores lo descartan), pero el día que alguien use `orderId` para
 * escribir, la ruta externa metería un id de vale en un campo de orden. `null` dice la
 * verdad: en esa ruta no hay orden a la cual atribuir el consumo.
 */
async function consumeQuantityReservation(
  tx: Prisma.TransactionClient,
  venueId: string,
  reservation: any,
  orderId: string | null,
  staffId?: string,
) {
  const updated = await tx.$queryRaw<
    Array<{
      id: string
      productId: string
      productName: string | null
      currentStock: Prisma.Decimal
      previousStock: Prisma.Decimal
      unitCost: Prisma.Decimal | null
    }>
  >`
    UPDATE "Inventory"
    SET "currentStock" = "currentStock" - ${reservation.quantityBaseUnits},
        "updatedAt" = NOW()
    WHERE id = ${reservation.inventoryId}
      AND "venueId" = ${venueId}
    RETURNING id, "productId", "currentStock", ("currentStock" + ${reservation.quantityBaseUnits}) AS "previousStock",
      (SELECT p.cost FROM "Product" p WHERE p.id = "Inventory"."productId") AS "unitCost",
      (SELECT p.name FROM "Product" p WHERE p.id = "Inventory"."productId") AS "productName"
  `
  // D16 (hz:ddfcd1d0:D16): se resta aunque ya no alcance y queda en negativo, como una venta normal desde el 12-ago. Sólo falla si
  // la fila del inventario ya no existe.
  if (updated.length !== 1) {
    throw domainError(409, 'AREA_TICKET_INVENTORY_FINALIZATION_FAILED', 'No se encontró el inventario apartado del vale.')
  }
  const movement = await tx.inventoryMovement.create({
    data: {
      inventoryId: reservation.inventoryId,
      type: 'SALE',
      quantity: new Prisma.Decimal(reservation.quantityBaseUnits).neg(),
      previousStock: updated[0].previousStock,
      newStock: updated[0].currentStock,
      reason: 'Venta de vale por área',
      reference: reservation.id,
      createdBy: staffId,
      unitCost: updated[0].unitCost, // costo vigente al vender, congelado, como `deductSimpleStock` (hz:7dc9092c:D20)
    },
  })
  await tx.areaTicketInventoryReservation.update({
    where: { id: reservation.id },
    data: {
      status: AreaTicketInventoryReservationStatus.CONSUMED,
      inventoryMovementId: movement.id,
      consumedAt: new Date(),
    },
  })
  const saldo = {
    productId: updated[0].productId,
    productName: updated[0].productName,
    previousStock: new Prisma.Decimal(updated[0].previousStock).toNumber(),
    newStock: new Prisma.Decimal(updated[0].currentStock).toNumber(),
  }
  return { movementId: movement.id, orderId, saldo }
}

/**
 * Lotes con importe (hz:77bc0e80:D41): el importe del lote en el candado, sólo prendido. Va pegado a `"costPerUnit"` en el texto:
 * apagado (`Prisma.empty`) el SQL que sale es, letra por letra, el de hoy.
 */
const importeEnElCandadoDeLotes = (prendido: boolean) => (prendido ? Prisma.sql`, "remainingValue"` : Prisma.empty)

async function consumeRawMaterialReservation(
  tx: Prisma.TransactionClient,
  venueId: string,
  reservation: any,
  staffId?: string,
  // D14 (founder, 2-dic: «Sí, que reste»): la LIQUIDACIÓN de una venta ya cobrada, y la emisión de un vale que cobra otra caja con
  // «Consumir al pagar» (hz:090f52b0:D3). Lo que los lotes no cubren se resta igual, sin lote, y el insumo queda en negativo. Con
  // «Reservar al emitir» la emisión externa sigue estricta.
  faltanteEnNegativo = false,
) {
  const materials = await tx.$queryRaw<
    Array<{ id: string; currentStock: Prisma.Decimal; unit: any; costPerUnit: Prisma.Decimal }>
  >`SELECT id, "currentStock", unit, "costPerUnit" FROM "RawMaterial" WHERE id = ${reservation.inventoryId} AND "venueId" = ${venueId} FOR UPDATE`
  if (materials.length !== 1) {
    throw domainError(409, 'AREA_TICKET_INVENTORY_FINALIZATION_FAILED', 'No encontramos el insumo reservado.')
  }
  // Una sola lectura del modo para el candado, cada lote y el faltante de este apartado.
  const { prendido } = await modoDeLotesEnTx(tx)
  const batches = await tx.$queryRaw<
    Array<{
      id: string
      remainingQuantity: Prisma.Decimal
      costPerUnit: Prisma.Decimal
      remainingValue?: Prisma.Decimal | null
    }>
  >`
    SELECT id, "remainingQuantity", "costPerUnit"${importeEnElCandadoDeLotes(prendido)}
    FROM "StockBatch"
    WHERE "venueId" = ${venueId}
      AND "rawMaterialId" = ${reservation.inventoryId}
      AND status = 'ACTIVE'
      AND "remainingQuantity" > 0
    ORDER BY "receivedDate" ASC, id ASC
    FOR UPDATE
  `
  let remaining = new Prisma.Decimal(reservation.quantityBaseUnits)
  let currentStock = new Prisma.Decimal(materials[0].currentStock)
  let firstMovementId: string | null = null
  for (const batch of batches) {
    if (remaining.lessThanOrEqualTo(0)) break
    const available = new Prisma.Decimal(batch.remainingQuantity)
    const used = Prisma.Decimal.min(available, remaining)
    if (used.lessThanOrEqualTo(0)) continue
    const previousStock = currentStock
    currentStock = currentStock.sub(used)
    // R1: apagado da `usado × costo` sin redondear (lo de hoy) y no escribe el importe.
    const tomado = tomarDelLote(
      { remainingQuantity: available, costPerUnit: batch.costPerUnit, remainingValue: batch.remainingValue ?? null },
      used,
      prendido,
    )
    const batchRemaining = tomado.remainingQuantity
    await tx.stockBatch.update({
      where: { id: batch.id },
      data: {
        remainingQuantity: batchRemaining,
        status: batchRemaining.isZero() ? 'DEPLETED' : 'ACTIVE',
        depletedAt: batchRemaining.isZero() ? new Date() : null,
        ...(prendido ? { remainingValue: tomado.remainingValue } : {}),
      },
    })
    const movement = await tx.rawMaterialMovement.create({
      data: {
        rawMaterialId: reservation.inventoryId,
        venueId,
        batchId: batch.id,
        type: 'USAGE',
        quantity: used.neg(),
        unit: materials[0].unit,
        previousStock,
        newStock: currentStock,
        costImpact: tomado.costo.neg(),
        reason: 'Venta de vale por área',
        reference: reservation.id,
        createdBy: staffId,
      },
    })
    firstMovementId ??= movement.id
    remaining = remaining.sub(used)
  }
  if (faltanteEnNegativo && remaining.greaterThan(0)) {
    const faltante = await escribirFaltanteSinLote(tx, {
      venueId,
      rawMaterialId: reservation.inventoryId,
      unit: materials[0].unit,
      costPerUnit: materials[0].costPerUnit,
      prendido,
      faltante: remaining,
      previousStock: currentStock,
      type: 'USAGE',
      reason: 'Venta de vale por área',
      reference: reservation.id,
      createdBy: staffId,
    })
    currentStock = currentStock.sub(remaining)
    firstMovementId ??= faltante.id
    remaining = new Prisma.Decimal(0)
  }
  // Un apartado en 0.000 (redondeo al emitir) no deja movimiento: sigue sin poder liquidarse, igual que antes.
  if (remaining.greaterThan(0) || !firstMovementId) {
    throw domainError(409, 'AREA_TICKET_INVENTORY_FINALIZATION_FAILED', 'Los lotes FIFO no cubren la reserva del vale.')
  }
  await tx.rawMaterial.update({
    where: { id: reservation.inventoryId },
    data: { currentStock },
  })
  await tx.areaTicketInventoryReservation.update({
    where: { id: reservation.id },
    data: {
      status: AreaTicketInventoryReservationStatus.CONSUMED,
      inventoryMovementId: firstMovementId,
      consumedAt: new Date(),
    },
  })
}

/**
 * Reversa de una reserva CONSUMED sobre `Inventory` (QUANTITY_INVENTORY) —
 * cancelación de un vale externo (Task 5).
 *
 * El signo es el espejo exacto de `consumeQuantityReservation`, unas líneas
 * arriba: ese helper resta con `"currentStock" - ${qty}` y registra
 * `quantity: qty.neg()` (negativo). Aquí se SUMA (`"currentStock" + ${qty}`) y
 * se registra `quantity: qty` en positivo — mismo patrón atómico
 * UPDATE...RETURNING (evita el race de leer-y-luego-escribir por separado),
 * sólo que en la dirección contraria. No hay una función de reversa
 * preexistente que reutilizar tal cual: `restockItem`
 * (`inventoryRestock.service.ts`, el restock por reembolso) resuelve por
 * `productId` y abre su PROPIA transacción, así que no puede participar en
 * ésta; pero de ahí sale el `MovementType` correcto para esto —
 * `ADJUSTMENT`, no `RETURN`/`WASTE` (ninguno de los dos existe en
 * `MovementType`; ver el enum real en schema.prisma:7215).
 *
 * `wastes=true` (merma, `VenueAreaTicketSettings.recordWasteOnCancel`): el
 * producto YA salió de `currentStock` cuando se consumió al emitir
 * (movimiento SALE de Task 4) — confirmarlo como merma NO es una segunda
 * baja, es sólo reclasificar esa salida ya ocurrida. `currentStock` no se
 * toca aquí; `previousStock`/`newStock` del movimiento quedan iguales a
 * propósito (cero cambio real de stock), mientras que `quantity` sí lleva el
 * signo negativo del monto perdido — así un reporte que sume `quantity`
 * agrupado por `type=LOSS` cuenta la merma real, sin que esta fila mienta
 * sobre el nivel de stock.
 */
async function releaseQuantityReservation(
  tx: Prisma.TransactionClient,
  venueId: string,
  reservation: { id: string; inventoryId: string; quantityBaseUnits: Prisma.Decimal },
  ticketId: string,
  wastes: boolean,
  staffId?: string,
) {
  const reference = `area-ticket-cancel:${ticketId}`

  if (wastes) {
    const current = await tx.inventory.findUniqueOrThrow({
      where: { id: reservation.inventoryId },
      select: { currentStock: true },
    })
    const movement = await tx.inventoryMovement.create({
      data: {
        inventoryId: reservation.inventoryId,
        type: MovementType.LOSS,
        quantity: new Prisma.Decimal(reservation.quantityBaseUnits).neg(),
        previousStock: current.currentStock,
        newStock: current.currentStock,
        reason: 'Vale por área externo cancelado — merma confirmada',
        reference,
        createdBy: staffId,
      },
    })
    await tx.areaTicketInventoryReservation.update({
      where: { id: reservation.id },
      data: { status: AreaTicketInventoryReservationStatus.WASTE, releasedAt: new Date(), reversalMovementId: movement.id },
    })
    return
  }

  const updated = await tx.$queryRaw<Array<{ id: string; currentStock: Prisma.Decimal; previousStock: Prisma.Decimal }>>`
    UPDATE "Inventory"
    SET "currentStock" = "currentStock" + ${reservation.quantityBaseUnits},
        "updatedAt" = NOW()
    WHERE id = ${reservation.inventoryId}
      AND "venueId" = ${venueId}
    RETURNING id, "currentStock", ("currentStock" - ${reservation.quantityBaseUnits}) AS "previousStock"
  `
  if (updated.length !== 1) {
    throw domainError(409, 'AREA_TICKET_INVENTORY_FINALIZATION_FAILED', 'No encontramos el inventario reservado para revertir.')
  }
  const movement = await tx.inventoryMovement.create({
    data: {
      inventoryId: reservation.inventoryId,
      type: MovementType.ADJUSTMENT,
      quantity: new Prisma.Decimal(reservation.quantityBaseUnits),
      previousStock: updated[0].previousStock,
      newStock: updated[0].currentStock,
      reason: 'Reversa de vale por área externo cancelado',
      reference,
      createdBy: staffId,
    },
  })
  await tx.areaTicketInventoryReservation.update({
    where: { id: reservation.id },
    data: { status: AreaTicketInventoryReservationStatus.RELEASED, releasedAt: new Date(), reversalMovementId: movement.id },
  })
}

/** Tope de `RawMaterialMovement.costImpact` (Decimal(10,4)). El de `StockBatch.costPerUnit` es `COSTO_POR_UNIDAD_MAXIMO`. */
const COSTO_MAXIMO_DECIMAL_10_4 = new Prisma.Decimal('999999.9999')

/**
 * Costo por unidad con que SALIÓ el insumo de una reserva consumida (hz:fadcb147:D39): lo que vale el lote que regresa al
 * cancelar sin merma un vale externo.
 *
 * La salida (`consumeRawMaterialReservation`) dejó, en UNA transacción, un USAGE por lote con `reference = reservation.id` y
 * `costImpact = −usado × costo del lote`, y una salida sin lote (D14, `escribirFaltanteSinLote`) también lo guarda; la primera
 * es `reservation.inventoryMovementId`. Con varios lotes es el promedio ponderado. Una salida sin costo guardado (vale viejo, o
 * `costImpact` nulo) entra al costo vigente. Una salida de lote se valora con el costo EXACTO de su lote (que debe cuadrar con
 * su `costImpact`, abajo): reconstruirlo del `costImpact` redondeado a 4 decimales movía centavos en cantidades chicas (Codex
 * r4). A 8 decimales: `StockBatch.costPerUnit` es Decimal(14,8) desde hz:ca369b5a:D1 (con 4, un vale en gramos o mg regresaba con
 * otro valor).
 *
 * Límite declarado de la regla (Codex r4, extremadamente raro): si el lote salió con un costo capturado por error y después
 * alguien corrigió sólo el insumo (no el lote agotado), el regreso vuelve con el costo con que salió, no con el corregido. No es
 * defecto (como D33, NetSuite y Odoo): regresar a ese mismo costo revierte EXACTO lo que se contabilizó al salir (el costo de
 * esa salida queda en neto 0); regresar al corregido dejaría una diferencia sin su salida. El costo mal capturado se corrige
 * en el lote, no en el regreso.
 *
 * Regresa al VIGENTE, como antes de D39, si lo guardado no es de fiar (Codex D39 r1):
 * - las salidas no suman exactamente la reserva (p. ej. un ajuste a mano con la misma referencia), o no hay primera salida;
 * - alguna salida, o el lote del que salió, está en otra unidad que la del insumo hoy (se cambió kg ↔ g antes o después de
 *   emitir: el costo por kg no vale por g);
 * - una salida de lote ya no cuadra con el costo de su lote (alguien corrigió el lote después de emitir: su costo guardado ya no
 *   es de fiar);
 * - el promedio es negativo, o él o el promedio por la cantidad que regresa no cabe en su columna: el lote de regreso no
 *   podría volver a salir de una vez (su USAGE no cabría) y la cancelación misma tronaría al guardar su ajuste.
 * Caer al vigente es exactamente lo que se hacía antes de D39.
 *
 * Prendido (lotes con importe, hz:77bc0e80:D41, T8a): el regreso vale lo que se llevaron sus salidas, Σ `−costImpact` a centavos
 * (`importe`; una salida sin costo guardado entra al vigente). Con R1 una salida de lote se lleva su parte del importe en centavos,
 * no `cantidad × costo del lote`, así que esa comparación (±0.0001) ya no aplica: sólo se revisan cantidades y unidades. Si lo
 * guardado no es de fiar, `centavos(vigente × cantidad)`. Apagado, `importe` no existe y la consulta es la de hoy.
 * Las salidas se buscan en una ventana de minutos alrededor de la primera: la misma transacción las escribió, y así la consulta
 * no recorre el historial entero del insumo (sólo hay índice por insumo y por fecha, no por `reference`).
 */
export async function costoConQueSalioLaReserva(
  tx: Prisma.TransactionClient,
  venueId: string,
  reservation: { id: string; inventoryId: string; quantityBaseUnits: Prisma.Decimal; inventoryMovementId: string | null },
  material: { unit: string; costPerUnit: Prisma.Decimal },
  prendido: boolean,
): Promise<{ porUnidad: Prisma.Decimal; importe: Prisma.Decimal | undefined }> {
  const vigente = new Prisma.Decimal(material.costPerUnit)
  // Prendido, lo que regresa al costo vigente vale `centavos(vigente × cantidad)`; apagado, no hay importe.
  const alVigente = () => ({
    porUnidad: vigente,
    importe: prendido ? aCentavos(vigente.mul(reservation.quantityBaseUnits)) : undefined,
  })
  if (!reservation.inventoryMovementId) return alVigente()
  // Prendido: suma lo que se llevaron (`salio`) y no compara el costImpact contra el costo del lote. Apagado: `Prisma.empty`, el SQL
  // de hoy letra por letra: el fragmento prendido trae su propio salto de línea y sangría (va pegado a `AS costo,`).
  const loQueSalio = prendido
    ? Prisma.sql`
           SUM(-m."costImpact") FILTER (WHERE m."costImpact" IS NOT NULL) AS salio,`
    : Prisma.empty
  const cuadraConElLote = prendido
    ? Prisma.empty
    : Prisma.sql`OR (m."costImpact" IS NOT NULL AND ABS(m."costImpact" - m.quantity * b."costPerUnit") > 0.0001)`
  const [fila] = await tx.$queryRaw<
    Array<{
      cantidad: Prisma.Decimal | null
      cantidadConCosto: Prisma.Decimal | null
      costo: Prisma.Decimal | null
      /** Sólo prendido. */
      salio?: Prisma.Decimal | null
      noCuadran: bigint | number | null
    }>
  >`
    WITH primera AS (
      SELECT "createdAt"
        FROM "RawMaterialMovement"
       WHERE id = ${reservation.inventoryMovementId}
         AND "venueId" = ${venueId}
         AND "rawMaterialId" = ${reservation.inventoryId}
    )
    SELECT SUM(-m.quantity) AS cantidad,
           SUM(-m.quantity) FILTER (WHERE m."costImpact" IS NOT NULL) AS "cantidadConCosto",
           SUM(CASE WHEN b.id IS NOT NULL THEN -m.quantity * b."costPerUnit" ELSE -m."costImpact" END)
             FILTER (WHERE m."costImpact" IS NOT NULL) AS costo,${loQueSalio}
           COUNT(*) FILTER (
             WHERE m.unit::text <> ${material.unit}
                OR b.unit::text <> ${material.unit}
                ${cuadraConElLote}
           ) AS "noCuadran"
      FROM "RawMaterialMovement" m
      LEFT JOIN "StockBatch" b ON b.id = m."batchId"
      JOIN primera p
        ON m."createdAt" BETWEEN p."createdAt" - INTERVAL '1 minute' AND p."createdAt" + INTERVAL '10 minutes'
     WHERE m."venueId" = ${venueId}
       AND m."rawMaterialId" = ${reservation.inventoryId}
       AND m.reference = ${reservation.id}
       AND m.type = 'USAGE'
       AND m.quantity < 0
  `
  const cantidad = new Prisma.Decimal(fila?.cantidad ?? 0)
  const cantidadConCosto = new Prisma.Decimal(fila?.cantidadConCosto ?? 0)
  if (cantidadConCosto.lessThanOrEqualTo(0)) return alVigente()
  const deFiar =
    cantidad.toDecimalPlaces(3).equals(new Prisma.Decimal(reservation.quantityBaseUnits).toDecimalPlaces(3)) &&
    Number(fila?.noCuadran ?? 0) === 0
  if (!deFiar) {
    logger.warn('[Vales por área] Las salidas de la reserva no cuadran (cantidad, unidad o lote): el insumo regresa al costo vigente', {
      reservationId: reservation.id,
      rawMaterialId: reservation.inventoryId,
      cantidadSalida: cantidad.toString(),
      cantidadReserva: new Prisma.Decimal(reservation.quantityBaseUnits).toString(),
      salidasQueNoCuadran: Number(fila?.noCuadran ?? 0),
    })
    return alVigente()
  }
  const sinCosto = cantidad.sub(cantidadConCosto).mul(vigente)
  const costo = new Prisma.Decimal((prendido ? fila?.salio : fila?.costo) ?? 0).add(sinCosto)
  const porUnidad = costo.div(cantidad).toDecimalPlaces(DECIMALES_DEL_COSTO_POR_UNIDAD)
  const importe = prendido ? aCentavos(costo) : undefined
  // E20 (T10), prendido: si sólo el costo por unidad que se enseña no cabe (p. ej. 0.001 kg que se llevaron $1,500), manda el importe
  // y sólo ese costo cae al vigente, como `importeAlNacer` al crear un lote. Antes todo el regreso caía al vigente y el lote nuevo
  // valía `vigente × cantidad`, no lo que salió.
  const porUnidadNoCabe =
    porUnidad.greaterThan(COSTO_POR_UNIDAD_MAXIMO) ||
    porUnidad.mul(reservation.quantityBaseUnits).toDecimalPlaces(4).greaterThan(COSTO_MAXIMO_DECIMAL_10_4)
  if (importe !== undefined && porUnidadNoCabe && !importe.isNegative() && !importe.greaterThan(COSTO_MAXIMO_DECIMAL_10_4)) {
    return { porUnidad: vigente, importe }
  }
  if (
    porUnidad.isNegative() ||
    porUnidad.greaterThan(COSTO_POR_UNIDAD_MAXIMO) ||
    porUnidad.mul(reservation.quantityBaseUnits).toDecimalPlaces(4).greaterThan(COSTO_MAXIMO_DECIMAL_10_4) ||
    // Prendido el movimiento lleva el importe: también debe caber en su columna.
    (importe !== undefined && importe.greaterThan(COSTO_MAXIMO_DECIMAL_10_4))
  ) {
    return alVigente()
  }
  return { porUnidad, importe }
}

/**
 * Reversa de una reserva CONSUMED sobre `RawMaterial` (RAW_MATERIAL) —
 * cancelación de un vale externo (Task 5).
 *
 * 🔴 Fix round 1 (revisión, Finding 1): la primera versión leía
 * `currentStock` con un `findFirst` normal — sin lock — y escribía de vuelta
 * un `newStock` calculado en JS con un `update` separado. Dos cancelaciones
 * CONCURRENTES de vales DISTINTOS que liberan reservas del MISMO
 * `rawMaterialId` no tienen nada que las serialice (`cancelAreaTicket` sólo
 * bloquea la fila de `AreaTicket`, que es distinta para cada una) — las dos
 * podían leer el mismo `currentStock`, calcular por su cuenta, y la segunda
 * escritura pisaba a la primera en silencio (lost update: se sub-acredita el
 * stock). Detectable sólo en el conteo físico, nunca en un test secuencial.
 *
 * El fix: `SELECT … FOR UPDATE` sobre `RawMaterial` como PRIMERA operación,
 * antes de leer `currentStock` y antes de `createStockBatch` — mismo patrón
 * que ya usa `consumeRawMaterialReservation` (la hermana de consumo, un poco
 * más arriba en este archivo). El lock serializa el cuerpo COMPLETO de la
 * función entre dos cancelaciones que compiten por el mismo insumo, así que
 * además cierra una segunda carrera que apareció al escribir el test de
 * concurrencia: `createStockBatch` genera su `batchNumber` con su propio
 * `SELECT` sin lock (`generateBatchNumber`, `fifoBatch.service.ts`), y dos
 * llamadas concurrentes pueden calcular el MISMO número y chocar contra
 * `@@unique([rawMaterialId, batchNumber])` (23505). Con el lock tomado
 * primero, la segunda transacción no arranca su propio `createStockBatch`
 * hasta que la primera ya commiteó — ve el lote nuevo y calcula el siguiente
 * número correctamente. (`UPDATE … SET currentStock = currentStock + qty …
 * RETURNING`, el patrón atómico de `releaseQuantityReservation`, habría
 * cerrado SÓLO la carrera de `currentStock` — no la de `createStockBatch`,
 * que ocurre antes del `UPDATE` y necesitaba su propia serialización de
 * todos modos.)
 *
 * `!wastes`: reutiliza `createStockBatch` (ya usado por `adjustStock` en
 * `rawMaterial.service.ts` para el caso hermano "reponer insumo por
 * reembolso", ver `inventoryRestock.service.ts`) para abrir un lote nuevo, en
 * vez de devolver a los lote(s) FIFO exactos de donde salió. El lote nuevo
 * sale al costo con que salió la reserva (`costoConQueSalioLaReserva`,
 * hz:fadcb147:D39), no al vigente. `createStockBatch` acepta un `tx` externo (a diferencia
 * de `adjustStock`/`deductStockFIFO`, que abren su propia transacción), así
 * que sí participa atómicamente en la de `cancelAreaTicket` y bajo el MISMO
 * lock adquirido arriba.
 *
 * `wastes`: igual que en QUANTITY_INVENTORY, no se toca `currentStock` — ya
 * bajó al consumir. `SPOILAGE` es el tipo real de `RawMaterialMovementType`
 * para esto (tampoco existe `WASTE` en ese enum).
 */
async function releaseRawMaterialReservation(
  tx: Prisma.TransactionClient,
  venueId: string,
  reservation: { id: string; inventoryId: string; quantityBaseUnits: Prisma.Decimal; inventoryMovementId: string | null },
  ticketId: string,
  wastes: boolean,
  // Lotes con importe (hz:77bc0e80:D41): la lectura de `cancelAreaTicket`, una por cancelación.
  prendido: boolean,
  staffId?: string,
) {
  const reference = `area-ticket-cancel:${ticketId}`
  const locked = await tx.$queryRaw<Array<{ id: string; currentStock: Prisma.Decimal; unit: any; costPerUnit: Prisma.Decimal }>>`
    SELECT id, "currentStock", unit, "costPerUnit"
    FROM "RawMaterial"
    WHERE id = ${reservation.inventoryId} AND "venueId" = ${venueId}
    FOR UPDATE
  `
  if (locked.length !== 1) {
    throw domainError(409, 'AREA_TICKET_INVENTORY_FINALIZATION_FAILED', 'No encontramos el insumo reservado para revertir.')
  }
  const material = locked[0]

  if (wastes) {
    const movement = await tx.rawMaterialMovement.create({
      data: {
        rawMaterialId: reservation.inventoryId,
        venueId,
        type: RawMaterialMovementType.SPOILAGE,
        quantity: new Prisma.Decimal(reservation.quantityBaseUnits).neg(),
        unit: material.unit,
        previousStock: material.currentStock,
        newStock: material.currentStock,
        reason: 'Vale por área externo cancelado — merma confirmada',
        reference,
        createdBy: staffId,
      },
    })
    await tx.areaTicketInventoryReservation.update({
      where: { id: reservation.id },
      data: { status: AreaTicketInventoryReservationStatus.WASTE, releasedAt: new Date(), reversalMovementId: movement.id },
    })
    return
  }

  // Regresa al costo con que SALIÓ, no al vigente (hz:fadcb147:D39): si el insumo bajó de precio desde la emisión, el lote de
  // regreso al vigente dejaba el inventario valuado de menos (y de más si subió).
  // Prendido, `importe` es lo que se llevaron sus salidas (spec §5, D39): el lote nuevo lo reparte con la deuda (R2) y el movimiento
  // lo lleva entero (I1).
  const { porUnidad: costoDelRegreso, importe } = await costoConQueSalioLaReserva(tx, venueId, reservation, material, prendido)
  const batch = await createStockBatch(
    venueId,
    reservation.inventoryId,
    {
      quantity: Number(reservation.quantityBaseUnits),
      unit: material.unit,
      costPerUnit: costoDelRegreso.toNumber(),
      receivedDate: new Date(),
      prendido,
      importe,
      esRegreso: true,
    },
    staffId,
    tx,
    { skipAudit: true },
  )
  const previousStock = material.currentStock
  const newStock = previousStock.add(reservation.quantityBaseUnits)
  await tx.rawMaterial.update({ where: { id: reservation.inventoryId }, data: { currentStock: newStock } })
  const movement = await tx.rawMaterialMovement.create({
    data: {
      rawMaterialId: reservation.inventoryId,
      venueId,
      batchId: batch.id,
      type: RawMaterialMovementType.ADJUSTMENT,
      quantity: new Prisma.Decimal(reservation.quantityBaseUnits),
      unit: material.unit,
      previousStock,
      newStock,
      // Prendido, la entrada lleva su importe (I1); apagado, el de hoy, sin redondear.
      costImpact: importe ?? batch.costPerUnit.mul(reservation.quantityBaseUnits),
      reason: 'Reversa de vale por área externo cancelado',
      reference,
      createdBy: staffId,
    },
  })
  await tx.areaTicketInventoryReservation.update({
    where: { id: reservation.id },
    data: { status: AreaTicketInventoryReservationStatus.RELEASED, releasedAt: new Date(), reversalMovementId: movement.id },
  })
}

async function consumeAreaTicketReservations(
  tx: Prisma.TransactionClient,
  venueId: string,
  sessionId: string,
  orderId: string,
  staffId?: string,
) {
  const reservations = await tx.areaTicketInventoryReservation.findMany({
    where: {
      venueId,
      areaTicket: { checkoutSessionId: sessionId },
      status: AreaTicketInventoryReservationStatus.ACTIVE,
    },
    orderBy: [{ inventoryKind: 'asc' }, { inventoryId: 'asc' }, { id: 'asc' }],
  })
  for (const reservation of reservations) {
    if (reservation.inventoryKind === AreaTicketInventoryTarget.QUANTITY_INVENTORY) {
      await consumeQuantityReservation(tx, venueId, reservation, orderId, staffId)
    } else {
      await consumeRawMaterialReservation(tx, venueId, reservation, staffId, true) // D14: la venta ya se cobró
    }
  }
}

/**
 * Ruta externa: consume la reserva EN EL MOMENTO DE EMITIR, no de pagar (enmienda E3
 * del spec — otro POS cobra en su propia caja y Avoqado nunca ve ese cobro). El
 * producto ya se rebanó y salió del área; esperar un pago que nunca llega dejaría el
 * stock inflado para siempre.
 *
 * Reutiliza `consumeQuantityReservation`/`consumeRawMaterialReservation` — las MISMAS
 * funciones que la ruta nativa dispara al pagar — para que el efecto contable (signo,
 * tipo de movimiento, orden FIFO de lotes) sea idéntico al de esa ruta. Lo único que
 * cambia es CUÁNDO: aquí la reserva nace y se consume en la misma transacción de
 * emisión, no al materializar/pagar un checkout.
 */
async function consumeReservationsAtIssue(
  tx: Prisma.TransactionClient,
  venueId: string,
  ticketId: string,
  specs: Array<ReservationSpec & { areaTicketLineId: string }>,
  staffId: string | undefined,
  // Con «Consumir al pagar» nadie revisó existencia: lo que no alcanza se resta igual (hz:090f52b0:D3).
  faltanteEnNegativo: boolean,
): Promise<void> {
  for (const spec of specs) {
    const reservation = await tx.areaTicketInventoryReservation.create({
      data: {
        venueId,
        areaTicketId: ticketId,
        areaTicketLineId: spec.areaTicketLineId,
        inventoryKind: spec.inventoryKind,
        inventoryId: spec.inventoryId,
        quantityBaseUnits: spec.quantityBaseUnits,
      },
    })
    if (spec.inventoryKind === AreaTicketInventoryTarget.QUANTITY_INVENTORY) {
      // `null`, no el ticketId: la ruta externa nunca tiene Order (lo prohíbe el CHECK
      // `area_ticket_external_no_avoqado_circuit`) y meter un id de vale en un
      // parámetro llamado `orderId` es una mentira que el compilador no puede atrapar
      // — los dos son cuids `string`. El vale queda ligado al movimiento por
      // `reservation.id` (el `reference`, igual que en la ruta nativa), que es el
      // vínculo correcto.
      const { saldo } = await consumeQuantityReservation(tx, venueId, reservation, null, staffId)
      if (saldo.newStock < 0) {
        const { productId, ...data } = saldo
        await anotarExistenciaEnNegativo(tx, {
          venueId,
          staffId,
          productId,
          data: { ...data, areaTicketId: ticketId, quantitySold: spec.quantityBaseUnits.toNumber() },
        })
      }
    } else {
      await consumeRawMaterialReservation(tx, venueId, reservation, staffId, faltanteEnNegativo)
    }
  }
}

/**
 * Locks the complete inventory footprint of a v7 checkout before the first
 * deduction. Reservations and ordinary cart lines can target the same rows in
 * opposite combinations across two concurrent payments; locking each subset
 * independently would allow a Z→A / A→Z deadlock. The union is therefore
 * acquired once in the same deterministic kind/id order used at issuance.
 */
async function lockAreaOrderInventoryFootprint(
  tx: Prisma.TransactionClient,
  venueId: string,
  sessionId: string,
  orderId: string,
): Promise<void> {
  const reservations = await tx.areaTicketInventoryReservation.findMany({
    where: {
      venueId,
      areaTicket: { checkoutSessionId: sessionId },
      status: AreaTicketInventoryReservationStatus.ACTIVE,
    },
    select: {
      inventoryKind: true,
      inventoryId: true,
    },
  })
  const unreservedDemands = await buildUnreservedAreaOrderInventoryDemands(tx, venueId, orderId)
  const targets = new Map<string, { inventoryKind: AreaTicketInventoryTarget; inventoryId: string }>()
  for (const target of [...reservations, ...unreservedDemands]) {
    const key = `${target.inventoryKind}:${target.inventoryId}`
    targets.set(key, {
      inventoryKind: target.inventoryKind,
      inventoryId: target.inventoryId,
    })
  }

  for (const target of [...targets.values()].sort((a, b) =>
    `${a.inventoryKind}:${a.inventoryId}`.localeCompare(`${b.inventoryKind}:${b.inventoryId}`),
  )) {
    const rows =
      target.inventoryKind === AreaTicketInventoryTarget.QUANTITY_INVENTORY
        ? await tx.$queryRaw<Array<{ id: string }>>`
            SELECT id
            FROM "Inventory"
            WHERE id = ${target.inventoryId} AND "venueId" = ${venueId}
            FOR UPDATE
          `
        : await tx.$queryRaw<Array<{ id: string }>>`
            SELECT id
            FROM "RawMaterial"
            WHERE id = ${target.inventoryId} AND "venueId" = ${venueId}
            FOR UPDATE
          `
    if (rows.length !== 1) {
      throw domainError(409, 'AREA_TICKET_INVENTORY_MISSING', 'No se encontró uno de los inventarios de la orden.')
    }

    if (target.inventoryKind === AreaTicketInventoryTarget.RAW_MATERIAL) {
      await tx.$queryRaw`
        SELECT id
        FROM "StockBatch"
        WHERE "venueId" = ${venueId}
          AND "rawMaterialId" = ${target.inventoryId}
          AND status = 'ACTIVE'
          AND "remainingQuantity" > 0
        ORDER BY "receivedDate" ASC, id ASC
        FOR UPDATE
      `
    }
  }
}

interface AreaOrderInventoryDemand {
  areaTicketLineId: string | null
  orderItemId: string
  inventoryKind: AreaTicketInventoryTarget
  inventoryId: string
  quantityBaseUnits: Prisma.Decimal
  label: string
}

interface AggregatedAreaOrderInventoryDemand {
  inventoryKind: AreaTicketInventoryTarget
  inventoryId: string
  quantityBaseUnits: Prisma.Decimal
  label: string
}

interface LockedAreaOrderInventoryTarget extends AggregatedAreaOrderInventoryDemand {
  currentStock: Prisma.Decimal
  unit?: any
  /** Costo vigente del insumo: el faltante sin lote de la liquidación (D14) se costea con él. */
  costPerUnit?: Prisma.Decimal
  batches?: Array<{
    id: string
    remainingQuantity: Prisma.Decimal
    costPerUnit: Prisma.Decimal
    /** Sólo con los lotes con importe prendidos. */
    remainingValue?: Prisma.Decimal | null
  }>
}

/**
 * «Una sola foto» (encargo 27771e, Codex r1 #3, r2 #1 y r3 #1): en los renglones de un vale por área, cada extra descuenta lo que
 * descontaba AL EMITIR (`modifiersSnapshot[].inventario`), no lo que el dueño le haya puesto después. Así la demanda del cobro
 * coincide con lo que se apartó (que se armó con la misma configuración) y un cambio de platillo, de platillo a insumo o de insumo a
 * insumo entre emitir y cobrar nunca descuenta dos cosas. Un vale anterior a la foto (o un renglón sin vale) usa el extra vivo, como
 * antes. Reemplaza en sitio la configuración de inventario de cada extra; dos lecturas acotadas para todo el pedido.
 */
async function aplicarFotoDeInventarioDeExtras(
  tx: Prisma.TransactionClient,
  venueId: string,
  items: Array<{
    areaTicketLine: { modifiersSnapshot: Prisma.JsonValue } | null
    modifiers: Array<{ modifier: any }>
  }>,
): Promise<void> {
  const fotoDe = (item: (typeof items)[number], modifierId: string): InventarioDelExtra | null => {
    const fotos = item.areaTicketLine?.modifiersSnapshot
    if (!Array.isArray(fotos)) return null
    const entrada = fotos.find((f: any) => f?.modifierId === modifierId) as { inventario?: unknown } | undefined
    return entrada && esInventarioDelExtra(entrada.inventario) ? entrada.inventario : null
  }
  const rawIds = new Set<string>()
  const linkedIds = new Set<string>()
  for (const item of items)
    for (const om of item.modifiers) {
      const foto = om.modifier ? fotoDe(item, om.modifier.id) : null
      if (foto?.rawMaterialId) rawIds.add(foto.rawMaterialId)
      if (foto?.linkedProductId) linkedIds.add(foto.linkedProductId)
    }
  const [raws, linked] = await Promise.all([
    rawIds.size
      ? tx.rawMaterial.findMany({
          where: { id: { in: [...rawIds] }, venueId },
          select: { id: true, name: true, unit: true },
          take: rawIds.size,
        })
      : [],
    linkedIds.size
      ? tx.product.findMany({
          where: { id: { in: [...linkedIds] }, venueId },
          select: LINKED_PRODUCT_INVENTORY_SELECT,
          take: linkedIds.size,
        })
      : [],
  ])
  const rawById = new Map(raws.map(r => [r.id, r]))
  const linkedById = new Map(linked.map(p => [p.id, p]))
  for (const item of items)
    for (const om of item.modifiers) {
      const foto = om.modifier ? fotoDe(item, om.modifier.id) : null
      if (!foto) continue
      om.modifier = {
        ...om.modifier,
        rawMaterialId: foto.rawMaterialId,
        rawMaterial: foto.rawMaterialId ? (rawById.get(foto.rawMaterialId) ?? null) : null,
        quantityPerUnit: foto.quantityPerUnit != null ? new Prisma.Decimal(foto.quantityPerUnit) : null,
        unit: foto.unit,
        inventoryMode: foto.inventoryMode ?? om.modifier.inventoryMode,
        linkedProduct: foto.linkedProductId ? (linkedById.get(foto.linkedProductId) ?? null) : null,
      }
    }
}

/**
 * Builds the inventory portion that was not already covered by an area-ticket
 * reservation. Coverage is target-specific, not line-wide: if an old ticket
 * reserved the base product but omitted an inventory modifier, the modifier is
 * still consumed here.
 */
async function buildUnreservedAreaOrderInventoryDemands(
  tx: Prisma.TransactionClient,
  venueId: string,
  orderId: string,
): Promise<AggregatedAreaOrderInventoryDemand[]> {
  const items = await tx.orderItem.findMany({
    where: { orderId, order: { venueId } },
    select: {
      id: true,
      areaTicketLineId: true,
      // La foto de inventario de cada extra al emitir (`modifiersSnapshot[].inventario`, encargo 27771e).
      areaTicketLine: { select: { modifiersSnapshot: true } },
      quantity: true,
      weightQuantity: true,
      product: {
        select: {
          id: true,
          name: true,
          trackInventory: true,
          inventoryMethod: true,
          inventory: { select: { id: true } },
          recipe: {
            select: {
              portionYield: true,
              lines: {
                select: {
                  quantity: true,
                  unit: true,
                  isOptional: true,
                  isVariable: true,
                  linkedModifierGroupId: true,
                  rawMaterial: { select: { id: true, name: true, unit: true } },
                },
              },
            },
          },
        },
      },
      modifiers: {
        select: {
          quantity: true,
          modifier: {
            select: {
              id: true,
              groupId: true,
              rawMaterialId: true,
              quantityPerUnit: true,
              unit: true,
              inventoryMode: true,
              rawMaterial: { select: { id: true, name: true, unit: true } },
              linkedProduct: { select: LINKED_PRODUCT_INVENTORY_SELECT },
            },
          },
        },
      },
    },
  })

  await aplicarFotoDeInventarioDeExtras(tx, venueId, items)

  const demands: AreaOrderInventoryDemand[] = []
  for (const item of items) {
    if (!item.product) continue
    const effectiveQuantity = new Prisma.Decimal(item.weightQuantity ?? item.quantity)
    if (effectiveQuantity.lessThanOrEqualTo(0)) continue
    const consumedSubstitutionModifierIds = new Set<string>()

    const metodo = item.product.trackInventory ? metodoDeInventario(item.product) : null
    if (metodo === 'QUANTITY') {
      if (!item.product.inventory) {
        throw domainError(409, 'AREA_TICKET_INVENTORY_MISSING', `No existe inventario para "${item.product.name}".`)
      }
      demands.push({
        areaTicketLineId: item.areaTicketLineId,
        orderItemId: item.id,
        inventoryKind: AreaTicketInventoryTarget.QUANTITY_INVENTORY,
        inventoryId: item.product.inventory.id,
        quantityBaseUnits: effectiveQuantity,
        label: item.product.name,
      })
    } else if (metodo === 'RECIPE') {
      if (!item.product.recipe) {
        throw domainError(409, 'AREA_TICKET_INVENTORY_MISSING', `No existe receta para "${item.product.name}".`)
      }
      for (const recipeLine of item.product.recipe.lines) {
        if (recipeLine.isOptional) continue
        // Cada SUSTITUCIÓN elegida del grupo ligado consume lo suyo (encargo a508f4, Codex r2 #1), igual que la venta normal
        // (`deductStockForRecipe`) y la reserva al emitir. Antes sólo contaba la primera y la segunda opción quedaba sin descontar.
        const substitutions =
          recipeLine.isVariable && recipeLine.linkedModifierGroupId
            ? item.modifiers.filter(
                candidate =>
                  candidate.modifier?.groupId === recipeLine.linkedModifierGroupId &&
                  candidate.modifier.inventoryMode === 'SUBSTITUTION' &&
                  candidate.modifier.rawMaterialId &&
                  candidate.modifier.quantityPerUnit,
              )
            : []
        if (substitutions.length > 0) {
          for (const substitution of substitutions) consumedSubstitutionModifierIds.add(substitution.modifier!.id)
          continue
        }
        const perSale = porPorcion(
          convertUnit(recipeLine.quantity, recipeLine.unit, recipeLine.rawMaterial.unit),
          item.product.recipe.portionYield,
        ) // D13
        demands.push({
          areaTicketLineId: item.areaTicketLineId,
          orderItemId: item.id,
          inventoryKind: AreaTicketInventoryTarget.RAW_MATERIAL,
          inventoryId: recipeLine.rawMaterial.id,
          quantityBaseUnits: paraElAlmacen(perSale.mul(effectiveQuantity)),
          label: recipeLine.rawMaterial.name,
        })
      }
    }

    for (const orderModifier of item.modifiers) {
      const modifier = orderModifier.modifier
      // Extra ligado a un platillo: 1 porción por selección y por pieza del renglón (por renglón en una línea pesada).
      for (const target of linkedProductTargets(
        venueId,
        modifier?.linkedProduct,
        new Prisma.Decimal(item.quantity).mul(orderModifier.quantity),
      )) {
        demands.push({ areaTicketLineId: item.areaTicketLineId, orderItemId: item.id, ...target })
      }
      if (!modifier?.rawMaterial || modifier.quantityPerUnit == null) continue
      const consumesInventory = modifier.inventoryMode === 'ADDITION' || consumedSubstitutionModifierIds.has(modifier.id)
      if (!consumesInventory) continue
      const modifierUnit = modifier.unit ?? modifier.rawMaterial.unit
      const perSelection = convertUnit(modifier.quantityPerUnit, modifierUnit, modifier.rawMaterial.unit)
      demands.push({
        areaTicketLineId: item.areaTicketLineId,
        orderItemId: item.id,
        inventoryKind: AreaTicketInventoryTarget.RAW_MATERIAL,
        inventoryId: modifier.rawMaterial.id,
        quantityBaseUnits: paraElAlmacen(perSelection.mul(effectiveQuantity).mul(orderModifier.quantity)), // mínimo 0.001 (Codex D14 r3 #2)
        label: modifier.rawMaterial.name,
      })
    }
  }

  const areaTicketLineIds = [...new Set(items.map(item => item.areaTicketLineId).filter((id): id is string => !!id))]
  const coveredTargets = new Map<string, Prisma.Decimal>()
  if (areaTicketLineIds.length > 0) {
    const reservations = await tx.areaTicketInventoryReservation.findMany({
      where: {
        venueId,
        areaTicketLineId: { in: areaTicketLineIds },
        status: {
          in: [AreaTicketInventoryReservationStatus.ACTIVE, AreaTicketInventoryReservationStatus.CONSUMED],
        },
      },
      select: { areaTicketLineId: true, inventoryKind: true, inventoryId: true, quantityBaseUnits: true },
    })
    for (const reservation of reservations) {
      const key = `${reservation.areaTicketLineId}:${reservation.inventoryKind}:${reservation.inventoryId}`
      coveredTargets.set(key, (coveredTargets.get(key) ?? new Prisma.Decimal(0)).add(reservation.quantityBaseUnits))
    }
  }

  // A single reservation can aggregate base + modifier demand for the same
  // line/target, so aggregate before matching it against reservation coverage.
  const byLineTarget = new Map<string, AreaOrderInventoryDemand>()
  for (const demand of demands) {
    const lineKey = demand.areaTicketLineId ?? `order-item:${demand.orderItemId}`
    const key = `${lineKey}:${demand.inventoryKind}:${demand.inventoryId}`
    const current = byLineTarget.get(key)
    if (current) current.quantityBaseUnits = current.quantityBaseUnits.add(demand.quantityBaseUnits)
    else byLineTarget.set(key, { ...demand })
  }

  const byTarget = new Map<string, AggregatedAreaOrderInventoryDemand>()
  for (const demand of byLineTarget.values()) {
    let uncoveredQuantity = demand.quantityBaseUnits
    if (demand.areaTicketLineId) {
      const coveredQuantity =
        coveredTargets.get(`${demand.areaTicketLineId}:${demand.inventoryKind}:${demand.inventoryId}`) ?? new Prisma.Decimal(0)
      uncoveredQuantity = Prisma.Decimal.max(new Prisma.Decimal(0), uncoveredQuantity.sub(coveredQuantity))
    }
    if (uncoveredQuantity.isZero()) continue
    const key = `${demand.inventoryKind}:${demand.inventoryId}`
    const current = byTarget.get(key)
    if (current) current.quantityBaseUnits = current.quantityBaseUnits.add(uncoveredQuantity)
    else {
      byTarget.set(key, {
        inventoryKind: demand.inventoryKind,
        inventoryId: demand.inventoryId,
        quantityBaseUnits: uncoveredQuantity,
        label: demand.label,
      })
    }
  }
  return [...byTarget.values()].sort((a, b) => `${a.inventoryKind}:${a.inventoryId}`.localeCompare(`${b.inventoryKind}:${b.inventoryId}`))
}

/** Tope de apartados que la revisión al armar lee; con más, no frena (decide la liquidación, como antes de D5). */
const TOPE_DE_APARTADOS_AL_ARMAR = 500

/** Lo que la revisión al armar lee de la base: sin dinero ni escrituras. */
export interface FotoParaFrenar {
  /** Los apartados ACTIVE de los vales de la sesión, en el orden en que la liquidación los consume (tipo, inventario, id). */
  apartados: Array<{ inventoryKind: AreaTicketInventoryTarget; inventoryId: string; quantityBaseUnits: Prisma.Decimal.Value }>
}

const claveDeInventario = (t: { inventoryKind: AreaTicketInventoryTarget; inventoryId: string }) => `${t.inventoryKind}:${t.inventoryId}`

/**
 * 🔴 D5 (pizarrón hz:0555ee15:D5): la decisión del freno al armar, pura (sin base). Garantía: con la misma foto, nunca frena una venta
 * que la liquidación (`finalizeAreaTicketPaymentInTransaction`, consumo al saldar) aceptaría. Desde D14 (insumos) y D16 (piezas,
 * hz:ddfcd1d0:D16; founder, «aviso»: el vale se emite y se cobra aunque falte existencia) la liquidación de una venta ya cobrada resta
 * todo aunque no alcance y deja el inventario en negativo. Lo único que todavía rechaza es un apartado de INSUMO guardado en 0.000
 * (`consumeRawMaterialReservation` no deja movimiento); las filas que faltan las revisa `revisarInventarioAlArmar`.
 * Devuelve el mismo 409 que daría la liquidación, o `null`.
 */
export function frenoAlArmar(foto: FotoParaFrenar): AppError | null {
  for (const apartado of foto.apartados) {
    if (
      apartado.inventoryKind === AreaTicketInventoryTarget.RAW_MATERIAL &&
      new Prisma.Decimal(apartado.quantityBaseUnits).lessThanOrEqualTo(0)
    ) {
      return domainError(409, 'AREA_TICKET_INVENTORY_FINALIZATION_FAILED', 'Los lotes FIFO no cubren la reserva del vale.')
    }
  }
  return null
}

/**
 * 🔴 D5: freno de sólo lectura AL ARMAR la venta de vales, antes de mandar la tarjeta a la terminal o de recibir el efectivo. Lee la
 * foto (sin `FOR UPDATE` ni escrituras) y decide con `frenoAlArmar`. Si la liquidación de esta venta va a rechazar por inventario, se
 * dice ahora con su mismo 409; antes salía al liquidar, con la tarjeta ya cobrada (sesión en conciliación). La liquidación NO cambia.
 * Lo que esto no ve sigue como hoy: cambios entre armar y liquidar y errores al ESCRIBIR los movimientos (Codex r4 #1).
 */
async function revisarInventarioAlArmar(tx: Prisma.TransactionClient, venueId: string, sessionId: string, orderId: string): Promise<void> {
  const demands = await buildUnreservedAreaOrderInventoryDemands(tx, venueId, orderId)
  const apartados = await tx.areaTicketInventoryReservation.findMany({
    where: { venueId, areaTicket: { checkoutSessionId: sessionId }, status: AreaTicketInventoryReservationStatus.ACTIVE },
    orderBy: [{ inventoryKind: 'asc' }, { inventoryId: 'asc' }, { id: 'asc' }],
    select: { inventoryKind: true, inventoryId: true, quantityBaseUnits: true },
    take: TOPE_DE_APARTADOS_AL_ARMAR + 1,
  })
  // ponytail: más de 500 apartados en una venta no se revisan (se leerían a medias); decide la liquidación, como antes de D5.
  if (apartados.length > TOPE_DE_APARTADOS_AL_ARMAR) return

  // Las filas, en el orden de `lockAreaOrderInventoryFootprint` (todas deben existir; su mismo rechazo).
  const vistas = new Set<string>()
  for (const target of [...apartados, ...demands].sort((a, b) => claveDeInventario(a).localeCompare(claveDeInventario(b)))) {
    const key = claveDeInventario(target)
    if (vistas.has(key)) continue
    vistas.add(key)
    const fila =
      target.inventoryKind === AreaTicketInventoryTarget.QUANTITY_INVENTORY
        ? await tx.inventory.findFirst({ where: { id: target.inventoryId, venueId }, select: { id: true } })
        : await tx.rawMaterial.findFirst({ where: { id: target.inventoryId, venueId }, select: { id: true } })
    if (!fila) throw domainError(409, 'AREA_TICKET_INVENTORY_MISSING', 'No se encontró uno de los inventarios de la orden.')
  }

  const freno = frenoAlArmar({ apartados })
  if (freno) throw freno
}

/**
 * Codex compat r6 #2 (D16): como la venta normal (`deductSimpleStock`), una pieza que queda en negativo deja STOCK_WENT_NEGATIVE en la
 * bitácora del dueño. Aquí va DENTRO de la transacción porque la venta con vales se cierra por seis caminos y este es el único punto
 * común; un SAVEPOINT hace que una falla de la bitácora nunca tumbe el cobro (lo mismo que garantiza el `void logAction` de afuera).
 */
async function anotarExistenciaEnNegativo(
  tx: Prisma.TransactionClient,
  p: { venueId: string; staffId?: string; productId: string; data: Prisma.InputJsonObject },
): Promise<void> {
  await tx.$executeRawUnsafe('SAVEPOINT vale_existencia_negativa')
  try {
    await writeLegacyActivityAuditTx(tx, {
      staffId: p.staffId ?? null,
      venueId: p.venueId,
      action: 'STOCK_WENT_NEGATIVE',
      entity: 'Inventory',
      entityId: p.productId,
      data: p.data,
    })
    await tx.$executeRawUnsafe('RELEASE SAVEPOINT vale_existencia_negativa')
  } catch (error) {
    await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT vale_existencia_negativa')
    logger.warn('[Inventario] No se pudo anotar la existencia en negativo de una venta con vales; la venta sigue', {
      venueId: p.venueId,
      productId: p.productId,
      error: error instanceof Error ? error.message : String(error),
    })
  }
}

/**
 * Applies non-reserved order inventory with the same row-lock protocol used by
 * reservation issuance. Every target is locked and validated before the first
 * mutation, and the caller's transaction rolls back reservation, recipe and
 * modifier writes together on any later failure.
 */
async function consumeUnreservedAreaOrderInventory(
  tx: Prisma.TransactionClient,
  venueId: string,
  orderId: string,
  staffId?: string,
): Promise<void> {
  const demands = await buildUnreservedAreaOrderInventoryDemands(tx, venueId, orderId)
  const lockedTargets: LockedAreaOrderInventoryTarget[] = []
  // Una sola lectura del interruptor para los candados, cada lote y los faltantes de esta orden (hz:77bc0e80:D41).
  const { prendido } = await modoDeLotesEnTx(tx)

  for (const demand of demands) {
    const rows =
      demand.inventoryKind === AreaTicketInventoryTarget.QUANTITY_INVENTORY
        ? await tx.$queryRaw<Array<{ id: string; currentStock: Prisma.Decimal }>>`
            SELECT id, "currentStock"
            FROM "Inventory"
            WHERE id = ${demand.inventoryId} AND "venueId" = ${venueId}
            FOR UPDATE
          `
        : await tx.$queryRaw<Array<{ id: string; currentStock: Prisma.Decimal; unit: any; costPerUnit: Prisma.Decimal }>>`
            SELECT id, "currentStock", unit, "costPerUnit"
            FROM "RawMaterial"
            WHERE id = ${demand.inventoryId} AND "venueId" = ${venueId}
            FOR UPDATE
          `
    if (rows.length !== 1) {
      throw domainError(409, 'AREA_TICKET_INVENTORY_MISSING', `No se encontró inventario para "${demand.label}".`)
    }

    // D14 (insumos) y D16 (piezas, hz:ddfcd1d0:D16): lo de una venta YA cobrada se resta aunque no alcance y queda en negativo.
    const currentStock = new Prisma.Decimal(rows[0].currentStock)

    if (demand.inventoryKind === AreaTicketInventoryTarget.QUANTITY_INVENTORY) {
      lockedTargets.push({ ...demand, currentStock })
      continue
    }

    const batches = await tx.$queryRaw<
      Array<{ id: string; remainingQuantity: Prisma.Decimal; costPerUnit: Prisma.Decimal; remainingValue?: Prisma.Decimal | null }>
    >`
      SELECT id, "remainingQuantity", "costPerUnit"${importeEnElCandadoDeLotes(prendido)}
      FROM "StockBatch"
      WHERE "venueId" = ${venueId}
        AND "rawMaterialId" = ${demand.inventoryId}
        AND status = 'ACTIVE'
        AND "remainingQuantity" > 0
      ORDER BY "receivedDate" ASC, id ASC
      FOR UPDATE
    `
    lockedTargets.push({ ...demand, currentStock, unit: (rows[0] as any).unit, costPerUnit: (rows[0] as any).costPerUnit, batches })
  }

  for (const target of lockedTargets) {
    if (target.inventoryKind === AreaTicketInventoryTarget.QUANTITY_INVENTORY) {
      const updated = await tx.$queryRaw<
        Array<{
          id: string
          productId: string
          productName: string | null
          currentStock: Prisma.Decimal
          previousStock: Prisma.Decimal
          unitCost: Prisma.Decimal | null
        }>
      >`
        UPDATE "Inventory"
        SET "currentStock" = "currentStock" - ${target.quantityBaseUnits},
            "updatedAt" = NOW()
        WHERE id = ${target.inventoryId}
          AND "venueId" = ${venueId}
        RETURNING id, "productId", "currentStock", ("currentStock" + ${target.quantityBaseUnits}) AS "previousStock",
          (SELECT p.cost FROM "Product" p WHERE p.id = "Inventory"."productId") AS "unitCost",
          (SELECT p.name FROM "Product" p WHERE p.id = "Inventory"."productId") AS "productName"
      `
      if (updated.length !== 1) {
        throw domainError(409, 'AREA_TICKET_INVENTORY_FINALIZATION_FAILED', 'No pudimos aplicar el inventario de la orden.')
      }
      await tx.inventoryMovement.create({
        data: {
          inventoryId: target.inventoryId,
          type: 'SALE',
          quantity: target.quantityBaseUnits.neg(),
          previousStock: updated[0].previousStock,
          newStock: updated[0].currentStock,
          reason: 'Venta de orden con vales por área',
          reference: orderId,
          createdBy: staffId,
          unitCost: updated[0].unitCost, // costo vigente al vender, congelado, como `deductSimpleStock` (hz:7dc9092c:D20)
        },
      })
      if (new Prisma.Decimal(updated[0].currentStock).lessThan(0)) {
        await anotarExistenciaEnNegativo(tx, {
          venueId,
          staffId,
          productId: updated[0].productId,
          data: {
            productName: updated[0].productName,
            orderId,
            previousStock: new Prisma.Decimal(updated[0].previousStock).toNumber(),
            newStock: new Prisma.Decimal(updated[0].currentStock).toNumber(),
            quantitySold: target.quantityBaseUnits.toNumber(),
          },
        })
      }
      continue
    }

    let remaining = new Prisma.Decimal(target.quantityBaseUnits)
    let currentStock = new Prisma.Decimal(target.currentStock)
    for (const batch of target.batches ?? []) {
      if (remaining.lessThanOrEqualTo(0)) break
      const batchAvailable = new Prisma.Decimal(batch.remainingQuantity)
      const used = Prisma.Decimal.min(batchAvailable, remaining)
      if (used.lessThanOrEqualTo(0)) continue
      const previousStock = currentStock
      currentStock = currentStock.sub(used)
      // R1: apagado da `usado × costo` sin redondear (lo de hoy) y no escribe el importe.
      const tomado = tomarDelLote(
        { remainingQuantity: batchAvailable, costPerUnit: batch.costPerUnit, remainingValue: batch.remainingValue ?? null },
        used,
        prendido,
      )
      const batchRemaining = tomado.remainingQuantity
      await tx.stockBatch.update({
        where: { id: batch.id },
        data: {
          remainingQuantity: batchRemaining,
          status: batchRemaining.isZero() ? 'DEPLETED' : 'ACTIVE',
          depletedAt: batchRemaining.isZero() ? new Date() : null,
          ...(prendido ? { remainingValue: tomado.remainingValue } : {}),
        },
      })
      await tx.rawMaterialMovement.create({
        data: {
          rawMaterialId: target.inventoryId,
          venueId,
          batchId: batch.id,
          type: 'USAGE',
          quantity: used.neg(),
          unit: target.unit,
          previousStock,
          newStock: currentStock,
          costImpact: tomado.costo.neg(),
          reason: 'Venta de orden con vales por área',
          reference: orderId,
          createdBy: staffId,
        },
      })
      remaining = remaining.sub(used)
    }
    // D14: lo que los lotes no cubren sale sin lote y el insumo queda en negativo (la venta ya se cobró).
    if (remaining.greaterThan(0)) {
      await escribirFaltanteSinLote(tx, {
        venueId,
        rawMaterialId: target.inventoryId,
        unit: target.unit,
        costPerUnit: target.costPerUnit,
        prendido,
        faltante: remaining,
        previousStock: currentStock,
        type: 'USAGE',
        reason: 'Venta de orden con vales por área',
        reference: orderId,
        createdBy: staffId,
      })
      currentStock = currentStock.sub(remaining)
    }
    await tx.rawMaterial.update({
      where: { id: target.inventoryId },
      data: { currentStock },
    })
  }
}

type ConsumoPrevioDeLaSesion = 'NINGUNO' | 'COMPLETO' | 'AMBIGUO'

/**
 * 🔴 R11-3 (Codex recheck-15 #1): ¿una finalización de ANTES de la constancia de R10-1 ya consumió esta venta? El caso: venta de
 * $100 (vale $60 + suelto $40); la finalización vieja descontó el suelto (10 → 9) y el `catch` viejo degradó la sesión a
 * RECONCILIATION_REQUIRED sin vale SALE; leída como «nadie consumió», el reenvío nuevo bajaba 9 → 8.
 *
 * La regla exacta (sólo se pregunta cuando la venta NO tiene vale SALE):
 *   · `AreaTicket.paidAt` lo escribe ÚNICAMENTE la rama final de esta finalización —y, desde R11-8, el cierre por otro canal,
 *     que siempre deja su vale SALE—, en la MISMA transacción que consume reservas y sueltos. Ningún vale con `paidAt` ⇒ nadie
 *     consumió (`NINGUNO`): se consume como siempre (el barrido, un abono: `completedAt` del intento solo NO prueba nada, también
 *     existe en los abonos).
 *   · venta cerrada + TODOS los vales con `paidAt` + ninguna reserva ACTIVE ⇒ el consumo completo ya ocurrió (`COMPLETO`): se
 *     cierra la sesión y queda la constancia, sin volver a consumir.
 *   · cualquier otra combinación (unos vales sí y otros no, reservas que siguen ACTIVE, la venta abierta) ⇒ `AMBIGUO`: no se
 *     consume y la sesión se queda en conciliación para una persona.
 * Los movimientos de inventario no se consultan: nacen en esa misma transacción que `paidAt` y las reservas CONSUMED.
 */
async function consumoPrevioDeLaSesion(
  tx: Prisma.TransactionClient,
  input: { venueId: string; sessionId: string; tickets: Array<{ paidAt: Date | null }>; ventaYaCerrada: boolean },
): Promise<ConsumoPrevioDeLaSesion> {
  const pagados = input.tickets.filter(ticket => ticket.paidAt != null).length
  if (pagados === 0) return 'NINGUNO'
  if (!input.ventaYaCerrada || pagados !== input.tickets.length) return 'AMBIGUO'
  const reservasVivas = await tx.areaTicketInventoryReservation.count({
    where: {
      venueId: input.venueId,
      areaTicket: { checkoutSessionId: input.sessionId },
      status: AreaTicketInventoryReservationStatus.ACTIVE,
    },
  })
  return reservasVivas > 0 ? 'AMBIGUO' : 'COMPLETO'
}

/**
 * La sesión queda como la de una venta pagada: sus vales CLAIMED ⇒ DELIVERED (para llevar) o PAID (se guardan) con `paidAt`, y la
 * sesión PAID sin intento activo. Lo comparten la rama final de la finalización y el cierre por otro canal (R11-8). Quien llama ya
 * tiene la sesión y sus vales bloqueados (sesión → vales → venta).
 */
async function cerrarSesionComoPagada(
  tx: Prisma.TransactionClient,
  input: { venueId: string; sessionId: string; orderId: string; tickets: Array<{ id: string; fulfillmentModeSnapshot: FulfillmentMode }> },
): Promise<void> {
  const paidAt = new Date()
  const immediateTicketIds = input.tickets.filter(ticket => ticket.fulfillmentModeSnapshot === FulfillmentMode.IMMEDIATE).map(t => t.id)
  const deferredTicketIds = input.tickets.filter(ticket => ticket.fulfillmentModeSnapshot !== FulfillmentMode.IMMEDIATE).map(t => t.id)
  const paidTicketUpdate = {
    paidAt,
    claimExpiresAt: null,
    version: { increment: 1 },
  }
  if (immediateTicketIds.length > 0) {
    await tx.areaTicket.updateMany({
      where: {
        id: { in: immediateTicketIds },
        venueId: input.venueId,
        checkoutSessionId: input.sessionId,
        orderId: input.orderId,
        status: AreaTicketStatus.CLAIMED,
      },
      data: { ...paidTicketUpdate, status: AreaTicketStatus.DELIVERED },
    })
  }
  if (deferredTicketIds.length > 0) {
    await tx.areaTicket.updateMany({
      where: {
        id: { in: deferredTicketIds },
        venueId: input.venueId,
        checkoutSessionId: input.sessionId,
        orderId: input.orderId,
        status: AreaTicketStatus.CLAIMED,
      },
      data: { ...paidTicketUpdate, status: AreaTicketStatus.PAID },
    })
  }
  await tx.areaTicketCheckoutSession.update({
    where: { id: input.sessionId },
    data: {
      status: AreaTicketCheckoutStatus.PAID,
      activePaymentAttemptId: null,
      version: { increment: 1 },
    },
  })
  // 🔴 R12-4 (re-revisión r11): el intento UNKNOWN hermano (A capturó, su finalización falló; B cerró) cuyo cobro está COMPLETED en esta
  // venta ya contó en el saldo que la cierra: queda SUCCEEDED, con su cobro como evidencia, y deja de pedir conciliación. Uno sin cobro
  // COMPLETED se queda UNKNOWN y sale en la cola (`sesionesPorConciliar`, el mismo predicado del contador).
  const ahora = new Date()
  await tx.areaTicketPaymentAttempt.updateMany({
    where: {
      checkoutSessionId: input.sessionId,
      orderId: input.orderId,
      status: AreaTicketPaymentAttemptStatus.UNKNOWN,
      payment: { is: { status: 'COMPLETED', orderId: input.orderId } },
    },
    data: { status: AreaTicketPaymentAttemptStatus.SUCCEEDED, completedAt: ahora, lastCheckedAt: ahora },
  })
}

/** Las reservas ACTIVE de los vales de la sesión pasan a RELEASED SIN mover stock: la obligación de inventario ya la tomó el vale SALE. */
async function soltarReservasDeLaSesion(tx: Prisma.TransactionClient, venueId: string, sessionId: string): Promise<void> {
  await tx.areaTicketInventoryReservation.updateMany({
    where: { venueId, areaTicket: { checkoutSessionId: sessionId }, status: AreaTicketInventoryReservationStatus.ACTIVE },
    data: { status: AreaTicketInventoryReservationStatus.RELEASED, releasedAt: new Date() },
  })
}

/**
 * 🔴 R11-8 (ronda 11; decisión A del controlador para R10-5): otro canal —pago manual, liquidar desde el panel, el saldo del cliente,
 * cripto— CERRÓ esta venta de vales y su vale SALE ya tomó todos los renglones. La sesión deja de presentarse como cobrable (Android
 * e iOS restauran una PARTIALLY_PAID como carrito y ofrecían «cobrar el resto»): cierra PAID con sus vales, y se suelta el reclamo de
 * la terminal sobre la venta. Las reservas ya las soltó ese vale al crearse (`createSalePostingInTx`, R10-2).
 *
 * `sesion` es la que devolvió `lockAreaTicketCheckoutHierarchy` como PRIMERA sentencia de la transacción del cierre: exigirla es la
 * prueba de que sesión → vales → venta ya se bloquearon en ese orden. Esta función NUNCA toma por primera vez el candado de la sesión
 * (sería venta → sesión, al revés de la finalización).
 *
 * No cierra una sesión en conciliación (su intento la recupera con su evidencia: `retomarCobroDeValesAtorado` la busca por ese
 * estado) ni la de un intento vivo (PAYMENT_PENDING con su intento): cuando ese cobro llegue, la finalización lo lleva por la rama
 * de la venta cerrada (R9-1). Devuelve si la cerró.
 */
export async function cerrarSesionDeValesAlCerrarLaVenta(
  tx: Prisma.TransactionClient,
  sesion: {
    id: string
    status: AreaTicketCheckoutStatus
    activePaymentAttemptId: string | null
    tickets: Array<{ id: string; fulfillmentModeSnapshot: FulfillmentMode }>
  },
  input: { venueId: string; orderId: string },
): Promise<boolean> {
  const cerrable =
    checkoutStatusIn(sesion.status, [AreaTicketCheckoutStatus.MATERIALIZED, AreaTicketCheckoutStatus.PARTIALLY_PAID]) ||
    (sesion.status === AreaTicketCheckoutStatus.PAYMENT_PENDING && !sesion.activePaymentAttemptId)
  if (!cerrable) return false
  await cerrarSesionComoPagada(tx, { venueId: input.venueId, sessionId: sesion.id, orderId: input.orderId, tickets: sesion.tickets })
  await tx.order.updateMany({
    where: { id: input.orderId, venueId: input.venueId, areaTicketCode: { not: null } },
    data: { claimedByTerminalId: null, claimedAt: null },
  })
  return true
}

/**
 * 🔴 R12-3 (ronda 12; Codex recheck-16 #4): las ventas que otro canal cerró ANTES de R10-2 (abono de la terminal $50 + pago manual
 * $50 ⇒ venta PAID, vale SALE APPLIED, stock 10 → 9) se quedaron con la reserva del vale ACTIVE y la sesión PARTIALLY_PAID:
 * disponibilidad 8. Nada lo disparaba (el rescate de R11-4 sólo mira sesiones en conciliación o pendientes).
 *
 * La selección del barrido: venta PAID o REFUNDED (ni cancelada ni borrada) con su vale SALE y su sesión sin cerrar (MATERIALIZED,
 * PARTIALLY_PAID o PAYMENT_PENDING, sin intento vivo: lo que el helper de R11-8 cierra; R13-4 agrega REFUNDED y PAYMENT_PENDING). Una
 * consulta, tope de quien llama, orden estable `(creación de la sesión, id)` y la ventana `since` del barrido (el rezago más viejo lo
 * alcanza el script a mano con su propio `since`). Sin reintentos: la que se cierra sale del predicado, y la recuperación revisa
 * EXACTAMENTE lo mismo bajo sus candados. Folio y estados van para la simulación del script, que los lista.
 */
export type SesionDeVentaCerradaPorOtroCanal = {
  venueId: string
  orderId: string
  orderNumber: string
  paymentStatus: string
  sessionStatus: string
}
export async function findSesionesDeVentasCerradasPorOtroCanal(
  db: Pick<typeof prisma, '$queryRaw'>,
  opts: { limit: number; since: Date },
): Promise<SesionDeVentaCerradaPorOtroCanal[]> {
  return db.$queryRaw<SesionDeVentaCerradaPorOtroCanal[]>`
    SELECT s."venueId", s."orderId", o."orderNumber", o."paymentStatus"::text AS "paymentStatus", s.status::text AS "sessionStatus"
    FROM "AreaTicketCheckoutSession" s
    JOIN "Order" o ON o.id = s."orderId" AND o."venueId" = s."venueId"
    WHERE s.status IN ('MATERIALIZED', 'PARTIALLY_PAID', 'PAYMENT_PENDING')
      AND s."activePaymentAttemptId" IS NULL
      AND o."paymentStatus" IN ('PAID', 'REFUNDED')
      AND o.status NOT IN ('CANCELLED', 'DELETED')
      AND EXISTS (
        SELECT 1 FROM "InventoryPosting" ip
        WHERE ip."venueId" = s."venueId" AND ip."sourceKind" = 'ORDER' AND ip."sourceId" = s."orderId" AND ip."effectKind" = 'SALE')
      AND s."createdAt" >= ${utcTs(opts.since)}
    ORDER BY s."createdAt" ASC, s.id ASC
    LIMIT ${opts.limit}
  `
}

/**
 * 🔴 R12-3: bajo la jerarquía de vales (sesión → vales → venta), la venta sigue cerrada con el vale SALE de otro canal y la sesión
 * sin cerrar ⇒ la sesión cierra con el MISMO helper de R11-8 y sus reservas ACTIVE se sueltan sin mover stock (el vale SALE ya tomó la
 * obligación). Sin pagos, sin descuentos, sin lealtad, sin comanda. Devuelve si la cerró. R13-4: también la venta ya REFUNDED y la
 * sesión PAYMENT_PENDING sin intento (las dos conservaban la reserva fantasma).
 */
export async function cerrarSesionDeVentaCerradaPorOtroCanal(venueId: string, orderId: string): Promise<boolean> {
  return prisma.$transaction(async tx => {
    const vales = await lockAreaTicketCheckoutHierarchy(tx, { venueId, orderId })
    if (!vales || vales.session.activePaymentAttemptId) return false
    if (
      !checkoutStatusIn(vales.session.status, [
        AreaTicketCheckoutStatus.MATERIALIZED,
        AreaTicketCheckoutStatus.PARTIALLY_PAID,
        AreaTicketCheckoutStatus.PAYMENT_PENDING,
      ])
    ) {
      return false
    }
    const venta = await tx.order.findFirst({ where: { id: orderId, venueId }, select: { paymentStatus: true, status: true } })
    if ((venta?.paymentStatus !== 'PAID' && venta?.paymentStatus !== 'REFUNDED') || claseDeEstado(venta.status) === 'CANCELADA') {
      return false
    }
    const valeDeVenta = await tx.inventoryPosting.findUnique({
      where: { venueId_sourceKind_sourceId_effectKind: { venueId, sourceKind: 'ORDER', sourceId: orderId, effectKind: 'SALE' } },
      select: { id: true },
    })
    if (!valeDeVenta) return false
    await cerrarSesionDeValesAlCerrarLaVenta(tx, vales.session, { venueId, orderId })
    await soltarReservasDeLaSesion(tx, venueId, vales.session.id)
    return true
  })
}

/**
 * Se llama después de crear Payment pero antes del COMMIT. Payment, Order,
 * sesión, vales y reservas quedan confirmados o revertidos juntos.
 */
export async function finalizeAreaTicketPaymentInTransaction(
  tx: Prisma.TransactionClient,
  input: {
    venueId: string
    orderId: string
    paymentId: string
    fullyPaid: boolean
    staffId?: string
    reconcileCapturedPayment?: boolean
    /** Etapa 3 del KDS: el cobro por terminal salda AQUÍ ⇒ la marca durable de cocina va en esta misma escritura. */
    marcarCocina?: boolean
    locked: LockedAreaTicketPayment | null
  },
): Promise<{
  areaTicketOrder: boolean
  sessionId?: string
  fullyPaid?: boolean
  /** R9-1: la venta ya estaba cerrada (PAID) antes de este cobro: quien llama NO repite cupones, referido, lealtad ni comanda. */
  ventaYaCerrada?: boolean
  /**
   * R10-3/R10-4 (sólo al conciliar un cobro capturado): ESTA finalización es el primer saldado de la venta —lo saldó este cobro, o
   * la cerró el barrido sin vale ni efectos y este cobro la recupera—. Quien llama corre UNA vez cupones, referido, lealtad y comanda;
   * con `false`, ninguno (ya los corrió quien cerró, o los correrá quien finalizó este mismo cobro).
   */
  primerSaldado?: boolean
}> {
  if (!input.locked) return { areaTicketOrder: false }
  await tx.$queryRaw`SELECT id FROM "AreaTicketCheckoutSession" WHERE id = ${input.locked.sessionId} AND "venueId" = ${input.venueId} FOR UPDATE`
  const tickets = await tx.areaTicket.findMany({
    where: { venueId: input.venueId, checkoutSessionId: input.locked.sessionId },
    // R11-3: `paidAt` es la huella de un consumo de ANTES de la constancia de R10-1 (ver `consumoPrevioDeLaSesion`).
    select: { id: true, fulfillmentModeSnapshot: true, paidAt: true },
    orderBy: { id: 'asc' },
  })
  if (tickets.length > 0) {
    await tx.$queryRaw(
      Prisma.sql`SELECT id FROM "AreaTicket" WHERE "venueId" = ${input.venueId} AND id IN (${Prisma.join(
        tickets.map(ticket => ticket.id),
      )}) ORDER BY id FOR UPDATE`,
    )
  }
  await tx.$queryRaw`SELECT id FROM "Order" WHERE id = ${input.orderId} AND "venueId" = ${input.venueId} FOR UPDATE`
  const lockedOrder = await tx.order.findFirst({
    where: { id: input.orderId, venueId: input.venueId },
    select: {
      paymentStatus: true,
      status: true,
      subtotal: true,
      discountAmount: true,
      serviceChargeAmount: true,
      // P12: el saldo suma el IVA que va aparte, con la regla compartida.
      contratoDePrecio: true,
      taxAmount: true,
      servedById: true,
      createdById: true,
      areaTicketCode: true,
      // R10-3: la recuperación tras el barrido no pisa una lealtad ni una marca de cocina que ya tenga la venta.
      loyaltyEligibleAt: true,
      kitchenPendingAt: true,
    },
  })
  if (!lockedOrder) {
    throw domainError(409, 'CHECKOUT_ORDER_MISSING', 'La orden materializada de esta sesión ya no existe.')
  }
  // S1 (efectivo sin red): una venta REFUNDED es una venta CERRADA. El dinero ya capturado (la terminal, la cola del POS) se concilia
  // por la rama de la venta cerrada (R8-1/R9-1: se registra, se queda REFUNDED, sin volver a consumir); antes recibía este 409 y todo
  // se revertía. Sólo el cobro sin conciliar (que no es dinero capturado) la sigue rechazando; una cancelada o borrada, siempre.
  if (
    (lockedOrder.paymentStatus === 'REFUNDED' && !input.reconcileCapturedPayment) ||
    lockedOrder.status === 'CANCELLED' ||
    lockedOrder.status === 'DELETED'
  ) {
    throw domainError(409, 'CHECKOUT_ORDER_NOT_PAYABLE', 'La orden materializada ya no admite pagos.')
  }
  const attempt = await tx.areaTicketPaymentAttempt.findFirst({
    where: {
      id: input.locked.attemptId,
      checkoutSessionId: input.locked.sessionId,
      orderId: input.orderId,
    },
  })
  if (!attempt) {
    throw domainError(409, 'CHECKOUT_PAYMENT_ATTEMPT_MISSING', 'No encontramos el intento de pago de esta sesión.')
  }
  // La sesión GUARDADA, bajo su candado: la salida temprana responde con ella y un abono no le quita el intento a otro (R11-8).
  const sesionGuardada = await tx.areaTicketCheckoutSession.findFirst({
    where: { id: input.locked.sessionId, venueId: input.venueId },
    select: { status: true, activePaymentAttemptId: true },
  })
  if (attempt.status === AreaTicketPaymentAttemptStatus.SUCCEEDED) {
    if (attempt.paymentId !== input.paymentId) {
      throw domainError(409, 'CHECKOUT_PAYMENT_ALREADY_FINALIZED', 'La sesión ya fue finalizada por otro pago; requiere conciliación.', {
        paymentAttemptId: attempt.id,
        paymentId: attempt.paymentId,
      })
    }
    // 🔴 R10-4 + R11-5 (Codex recheck-15 #5): otra petición de ESTE mismo cobro ya lo finalizó. Es de SÓLO LECTURA: va antes de
    // cualquier escritura (ni totales, ni lealtad, ni marca de cocina) y responde lo PERSISTIDO —con un cobro tardío de $10 sobre
    // una venta cerrada la aritmética dice «parcial», pero la sesión quedó PAID—. Los efectos de saldar son de quien finalizó.
    const ventaCerradaAlLeer = input.reconcileCapturedPayment === true && esVentaCerrada(lockedOrder.paymentStatus)
    return {
      areaTicketOrder: true,
      sessionId: input.locked.sessionId,
      ...(input.reconcileCapturedPayment
        ? { fullyPaid: sesionGuardada?.status === AreaTicketCheckoutStatus.PAID, primerSaldado: false }
        : {}),
      ...(ventaCerradaAlLeer ? { ventaYaCerrada: true } : {}),
    }
  }
  let finalFullyPaid = input.fullyPaid
  let ventaYaCerrada = false
  let inventarioYaTomado = false
  let consumoPrevio: ConsumoPrevioDeLaSesion = 'NINGUNO'
  let primerSaldado = false
  if (input.reconcileCapturedPayment) {
    // 🔴 `type` NO es decorativo: un reembolso vive como un `Payment` NEGATIVO
    // `type: REFUND` colgado de la MISMA orden. Sin ese campo, este recálculo
    // restaba lo devuelto de lo pagado y una venta ya reembolsada volvía a pedir
    // dinero sobre un vale entregado. Se leen TODOS los COMPLETED sin filtrar por
    // `type` en la consulta: la función pura necesita los REFUND para reportar
    // `refundState`, y filtrarlos aquí los escondería.
    const payments = await tx.payment.findMany({
      where: { orderId: input.orderId, venueId: input.venueId, status: 'COMPLETED' },
      select: { amount: true, tipAmount: true, type: true, reopenedAmount: true, reopenedTipAmount: true },
    })
    // La aritmética canónica compartida (`src/services/shared/orderBalance.ts`),
    // ya no una copia local: MISMA fórmula que efectivo, TPV y cripto, y con
    // ella la regla "un reembolso no reabre saldo" en un solo sitio.
    const balance = computeOrderBalance(lockedOrder, payments)
    const totalPaid = balance.paidAmount
    const totalTip = balance.tipAmount
    const total = balance.total
    const remainingBalance = balance.remainingBalance
    finalFullyPaid = balance.isFullyPaid

    // No se BLOQUEA nada: el dinero es real y registrarlo siempre gana. Pero un
    // cobro que aterriza sobre una cuenta con devoluciones merece una mirada
    // humana, así que queda un rastro greppable — MISMO token en los cuatro
    // canales de cobro.
    if (balance.refundState !== 'NONE') {
      logger.warn('⚠️ [Reembolso] cobro sobre una cuenta con reembolsos — el saldo NO los cuenta, revisar', {
        orderId: input.orderId,
        venueId: input.venueId,
        channel: 'areaTicketV7',
        refundState: balance.refundState,
        refundedAmount: balance.refundedAmount.toFixed(2),
      })
    }

    // 🔴 R8-1 (Codex recheck-12 P2): el cobro capturado ENTRA dinero y nunca reabre una venta cerrada (leída bajo el `FOR UPDATE` de
    // arriba; PAID o REFUNDED): conserva su estado, saldo 0, sin cierre nuevo ni lealtad ni marca de cocina otra vez.
    const cobro = estadoDeCobroAlRecibirDinero(lockedOrder.paymentStatus, true, {
      paymentStatus: finalFullyPaid ? 'PAID' : totalPaid.greaterThan(0) ? 'PARTIAL' : 'PENDING',
      remainingBalance,
    })
    const saldaAqui = finalFullyPaid && !cobro.cerrada
    ventaYaCerrada = cobro.cerrada
    // R9-1 / R10-1: ¿alguien ya tiene la obligación de inventario de esta venta? Todo cierre la deja en su vale SALE, en la MISMA
    // transacción que la pasa a PAID: el pago manual, liquidar desde el panel, cripto, la terminal y —desde R10-1— la propia sesión
    // (`AREA_TICKET_TRANSACTIONAL`, abajo). En CUALQUIER estado: PENDING/APPLYING/PARTIAL_FAILED los termina su dueño (el sweeper o
    // la conciliación manual); exigir APPLIED duplicaría lo ya aplicado. El barrido de pagadas-abiertas es el único que cierra sin él.
    inventarioYaTomado =
      ventaYaCerrada &&
      Boolean(
        await tx.inventoryPosting.findUnique({
          where: {
            venueId_sourceKind_sourceId_effectKind: {
              venueId: input.venueId,
              sourceKind: 'ORDER',
              sourceId: input.orderId,
              effectKind: 'SALE',
            },
          },
          select: { id: true },
        }),
      )
    // 🔴 R11-3 (Codex recheck-15 #1): antes de consumir una venta SIN vale SALE, la huella de una finalización de ANTES de la
    // constancia de R10-1 (que el `catch` viejo degradó): si acredita el consumo completo, no se repite; si es ambigua, no se
    // consume y la sesión se queda en conciliación (el `catch` de quien llama la congela, sin escribir nada aquí).
    if ((finalFullyPaid || ventaYaCerrada) && !inventarioYaTomado) {
      consumoPrevio = await consumoPrevioDeLaSesion(tx, {
        venueId: input.venueId,
        sessionId: input.locked.sessionId,
        tickets,
        ventaYaCerrada,
      })
      if (consumoPrevio === 'AMBIGUO') {
        throw domainError(
          409,
          'AREA_TICKET_PRIOR_CONSUMPTION_UNCERTAIN',
          'No podemos confirmar si el inventario de esta venta ya se descontó; requiere conciliación.',
        )
      }
    }
    // 🔴 R10-3 (Codex recheck-14 #3): cerrada SIN vale = la cerró el barrido (`ORDER_STATUS_ONLY`: sin lealtad, cupones ni comanda).
    // Este cobro, que la cubre, es su primer saldado real: deja la lealtad durable (el reconciliador la termina si lo de después
    // del commit falla) y la marca de cocina, sin pisar las que ya tenga (una liga tardía con permiso ya abrió la suya). R11-3: la
    // que ya consumió una finalización vieja no es primer saldado (sus efectos corrieron con quien la finalizó).
    const recuperaSaldado = ventaYaCerrada && !inventarioYaTomado && consumoPrevio === 'NINGUNO'
    primerSaldado = saldaAqui || recuperaSaldado
    await tx.order.update({
      where: { id: input.orderId },
      data: {
        paymentStatus: cobro.paymentStatus,
        // 🔴 Un cobro PARCIAL no toca `Order.status`: escribía `PENDING` y
        // devolvía a la etapa inicial una orden ya `CONFIRMED`/`PREPARING`.
        // `status` dice "¿la cuenta sigue abierta?" — el dinero lo dice
        // `paymentStatus`. Sólo AVANZA a COMPLETED al quedar saldada.
        ...(saldaAqui ? { status: 'COMPLETED' as const } : {}),
        paidAmount: totalPaid,
        remainingBalance: cobro.remainingBalance,
        tipAmount: totalTip,
        total,
        ...(saldaAqui
          ? {
              completedAt: new Date(),
              loyaltyEligibleAt: new Date(),
              loyaltyStaffId: input.staffId,
              ...(input.marcarCocina ? { kitchenPendingAt: new Date() } : {}),
            }
          : {}),
        ...(recuperaSaldado && !lockedOrder.loyaltyEligibleAt ? { loyaltyEligibleAt: new Date(), loyaltyStaffId: input.staffId } : {}),
        ...(recuperaSaldado && input.marcarCocina && !lockedOrder.kitchenPendingAt ? { kitchenPendingAt: new Date() } : {}),
        ...(!lockedOrder.servedById && input.staffId
          ? { servedById: input.staffId, createdById: lockedOrder.createdById ?? input.staffId }
          : {}),
        ...((finalFullyPaid || ventaYaCerrada) && lockedOrder.areaTicketCode ? { claimedByTerminalId: null, claimedAt: null } : {}),
      },
    })
  } else if ((lockedOrder.paymentStatus === 'PAID') !== finalFullyPaid) {
    throw domainError(
      409,
      'CHECKOUT_PAYMENT_STATE_MISMATCH',
      'El estado de pago de la orden cambió durante la confirmación; requiere conciliación.',
    )
  }
  // Sin condición A PROPÓSITO: la salida temprana de arriba ya cubre el caso SUCCEEDED —
  // o lanza CHECKOUT_PAYMENT_ALREADY_FINALIZED o retorna—, así que aquí el intento
  // siempre está pendiente. El `if (status !== SUCCEEDED)` que había era una
  // condición imposible de falsear, y leerla sugería una rama que nunca existió.
  await tx.areaTicketPaymentAttempt.update({
    where: { id: attempt.id },
    data: {
      status: AreaTicketPaymentAttemptStatus.SUCCEEDED,
      paymentId: input.paymentId,
      completedAt: new Date(),
      lastCheckedAt: new Date(),
    },
  })

  // 🔴 R9-1 (Codex recheck-13 #3): la venta YA estaba cerrada (PAID, leída arriba bajo el `FOR UPDATE` de la orden; la saldó otro
  // canal, como el pago manual, que no conoce la sesión) y entra un cobro tardío por la sesión. La sesión no se queda PARTIALLY_PAID
  // (Android e iOS la restauran como carrito cobrable): cierra PAID como una venta pagada, con sus vales.
  if (!finalFullyPaid && !ventaYaCerrada) {
    // R11-8: un abono registrado mientras OTRO intento tiene la sesión (en vuelo o en conciliación) no se la quita: ése la cierra o la
    // concilia leyendo todos los cobros, también éste.
    const otroIntentoLaTiene = Boolean(sesionGuardada?.activePaymentAttemptId) && sesionGuardada?.activePaymentAttemptId !== attempt.id
    if (!otroIntentoLaTiene) {
      await tx.areaTicketCheckoutSession.update({
        where: { id: input.locked.sessionId },
        data: {
          status: AreaTicketCheckoutStatus.PARTIALLY_PAID,
          activePaymentAttemptId: null,
          version: { increment: 1 },
        },
      })
    }
    return {
      areaTicketOrder: true,
      sessionId: input.locked.sessionId,
      ...(input.reconcileCapturedPayment ? { fullyPaid: false, primerSaldado: false } : {}),
    }
  }

  // R9-1: el inventario no se descuenta dos veces. Si el primer cierre ya lo tomó (`inventarioYaTomado`, arriba), la sesión no
  // consume nada. Si no lo tomó —el barrido de pagadas-abiertas cierra SIN vale ni descuento—, el consumo de la sesión es el PRIMERO
  // de la venta, no una repetición, y corre como siempre.
  if (!inventarioYaTomado) {
    if (consumoPrevio === 'NINGUNO') {
      await lockAreaOrderInventoryFootprint(tx, input.venueId, input.locked.sessionId, input.orderId)
      await consumeAreaTicketReservations(tx, input.venueId, input.locked.sessionId, input.orderId, input.staffId)
      await consumeUnreservedAreaOrderInventory(tx, input.venueId, input.orderId, input.staffId)
    }
    // 🔴 R10-1 (Codex recheck-14 #1): la constancia DURABLE de este consumo, en la misma transacción —como el efectivo del POS móvil—.
    // Sin ella, un `catch` tardío que degradara la sesión dejaba la venta PAID sin vale y el reenvío volvía a consumir (10 → 9 → 8).
    // Sin renglones ni foto: los movimientos ya los escribió la sesión (referencia = la orden o la reserva); nadie aplica ni revierte
    // este vale. Si ya existe uno (no debería: la venta no estaba cerrada o no tenía vale), lo devuelve sin tocar nada. R11-3: la
    // venta que consumió una finalización vieja también la recibe (sin volver a consumir), y ya no se vuelve a preguntar.
    const { createSalePostingInTx } = await import('../inventory/inventoryPosting.service')
    await createSalePostingInTx(tx, {
      venueId: input.venueId,
      orderId: input.orderId,
      items: [],
      staffId: input.staffId,
      skipReason: 'AREA_TICKET_TRANSACTIONAL',
    })
  } else {
    // 🔴 R10-2 (Codex recheck-14 #2): el vale de VENTA del otro cierre ya tomó TODOS los renglones, también los del vale. Sus reservas
    // ACTIVE quedaban apartando mercancía ya vendida para siempre (la expiración sólo libera sesiones OPEN). Se sueltan SIN mover stock,
    // como al cancelar un vale sin cobrar. Hoy el cierre ya las suelta al crear su vale (`createSalePostingInTx`); esto cubre las ventas
    // cerradas antes de ese cambio (sin cobro tardío, las recupera el barrido: `cerrarSesionDeVentaCerradaPorOtroCanal`, R12-3).
    await soltarReservasDeLaSesion(tx, input.venueId, input.locked.sessionId)
  }
  await cerrarSesionComoPagada(tx, { venueId: input.venueId, sessionId: input.locked.sessionId, orderId: input.orderId, tickets })
  return {
    areaTicketOrder: true,
    sessionId: input.locked.sessionId,
    ...(input.reconcileCapturedPayment ? { fullyPaid: true, primerSaldado } : {}),
    ...(ventaYaCerrada ? { ventaYaCerrada: true } : {}),
  }
}
