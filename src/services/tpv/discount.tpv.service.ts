import { bloquearCuentaParaEditar } from '../shared/cuentaCancelada'
/**
 * Discount TPV Service
 *
 * Optimized for fast discount operations at checkout.
 * Integrates with discountEngine for automatic discounts, BOGO, and coupons.
 *
 * @see docs/CUSTOMER_DISCOUNT_IMPLEMENTATION_PLAN.md - Phase 2 TPV Integration
 */

import prisma from '@/utils/prismaClient'
import { withDeadlockRetry } from '@/utils/serializableRetry'
import { BadRequestError, ForbiddenError, NotFoundError } from '@/errors/AppError'
import logger from '@/config/logger'
import { logAction, type LogActionParams } from '@/services/dashboard/activity-log.service'
import { executeHttpOperation, type HttpOperation, type OperationReply } from '@/services/mobile/http-operation.mobile.service'
import { avisarQueCambioLaCuenta } from '../shared/avisoDeCuentaCambiada'
import { DiscountScope, DiscountType, Prisma } from '@prisma/client'
import * as discountEngine from '@/services/dashboard/discountEngine.service'
import * as couponService from '@/services/dashboard/coupon.dashboard.service'
import { CUPON_DIRIGIDO_EN_CAJA, apartarCupon, textoDeRechazoDeCupon } from '../shared/cuponDeLaVenta'
import { computeStoredOrderTotal } from '@/services/shared/orderBalance'
import { rechazarSiEsImportada } from '../shared/ordenImportada'
import { rechazarSiEsCuentaDeTarjetas } from '../giftCards/cuentaDeTarjetas'
import { ORDER_LOCK_WAIT_BUDGET } from '../shared/paymentShiftClaim'
import { assertCardOrderMoneyFrozenInTx } from '../online-ordering/card/guards'
import { baseDeCargos, recalcularCargosPorServicio } from '../shared/serviceCharges'
import {
  aCentavos,
  capacidadRestante,
  comoJson,
  esFilaDeValeV7,
  importesDeLasFilas,
  nuevoRepartoDeCuenta,
  porcentajeEnCentavos,
} from '../shared/repartoDescuento'
import { conservarDescuentoHistorico, filasDeLaOrden, renglonesParaReparto, sincronizarRepartos } from '../shared/repartoDescuentoTx'
import { baseSinPaqueteDeLaCuentaEnTx, libreSinPaquete } from '../shared/baseSinPaqueteTx'
import { esRenglonDePaquete } from '../shared/baseSinPaquete'
import { ORDER_CANCEL_BLOCKED_BY_TERMINAL_CHARGE } from '../shared/orderCancelGuard'
import {
  CUENTA_CON_ABONO,
  CUENTA_CON_ABONO_SIN_CUPONES,
  DESCUENTO_CON_COBRO_EN_LA_TERMINAL,
  cobroDeTerminalEnCurso,
  abonoDeLaCuentaEnTx,
  textoDeCuentaConAbono,
} from '../shared/cuentaConAbono'

// ==========================================
// TYPES & INTERFACES
// ==========================================

export interface AvailableDiscount {
  id: string
  name: string
  type: DiscountType
  value: number
  scope: string
  description: string | null
  isAutomatic: boolean
  requiresApproval: boolean
  estimatedSavings: number
}

export interface ApplyCouponResult {
  success: boolean
  orderDiscountId?: string
  /** Interno (bitácora de D5); el controlador no lo responde. */
  discountId?: string
  couponId?: string
  discountName: string
  amount: number
  newOrderTotal: number
  error?: string
  /** D1 (Codex r4 #4): el código estable del rechazo (`CUENTA_CON_ABONO`, `ORDER_CANCEL_BLOCKED_BY_TERMINAL_CHARGE`). Aditivo. */
  errorCode?: string
}

export interface OrderDiscountSummary {
  id: string
  name: string
  type: string
  value: number
  amount: number
  isAutomatic: boolean
  isManual: boolean
  isCoupon: boolean
  couponCode?: string
  appliedBy: string | null
  createdAt: Date
}

/**
 * D3 (hz:f34960c5:D3): la membresía activa (`StaffVenue.id`) de quien llama en este negocio. La sesión de la TPV no trae
 * `staffVenueId` (ver `AuthContext` en `security.ts`) y `OrderDiscount.appliedById` es FK a `StaffVenue`. Sin membresía
 * (superadmin) → `undefined`: el descuento se aplica igual, sin autor.
 */
export async function membresiaDeQuienLlama(venueId: string, userId?: string): Promise<string | undefined> {
  if (!userId) return undefined
  return (await prisma.staffVenue.findFirst({ where: { venueId, staffId: userId, active: true }, select: { id: true } }))?.id
}

// ==========================================
// GET AVAILABLE DISCOUNTS
// ==========================================

/**
 * Get all available discounts for an order
 * Used by TPV to show discount options to cashier
 *
 * @param venueId - Venue ID
 * @param orderId - Order ID
 * @param customerId - Customer ID (optional, for customer-specific discounts)
 */
export async function getAvailableDiscounts(venueId: string, orderId: string, customerId?: string): Promise<AvailableDiscount[]> {
  logger.debug(`🎟️ TPV Getting available discounts`, { venueId, orderId, customerId })

  // Get order for context
  const order = await prisma.order.findUnique({
    where: { id: orderId, venueId },
    include: discountEngine.ORDER_EVALUATION_INCLUDE,
  })

  if (!order) {
    throw new NotFoundError('Order not found')
  }

  // hz:b269897f:D16: la «Compra mínima» contra lo que queda tras los descuentos ya puestos, como al aplicarlo y como Mesas del POS.
  const baseDelMinimo = discountEngine.baseDeLaCompraMinima(order)

  // Get eligible discounts from engine
  const eligibleDiscounts = await discountEngine.getEligibleDiscounts(venueId, customerId || order.customerId || undefined, baseDelMinimo)

  // Get customer-specific discounts if customer is identified
  let customerDiscounts: typeof eligibleDiscounts = []
  if (customerId || order.customerId) {
    customerDiscounts = await discountEngine.getCustomerDiscounts(venueId, customerId || order.customerId!, baseDelMinimo)
  }

  // Combine and deduplicate
  const allDiscounts = [...eligibleDiscounts, ...customerDiscounts]
  const uniqueDiscounts = allDiscounts.filter((d, i, arr) => arr.findIndex(x => x.id === d.id) === i)

  // Filter out already applied discounts. Tarjeta na24531d (Codex r6 #1): la fila marcada de un cobro de vales V7 es sólo reporte y no
  // esconde el descuento (la caja ofrece lo mismo que antes del arreglo).
  const appliedDiscountIds = order.orderDiscounts
    .filter(od => !esFilaDeValeV7(od.reparto))
    .map(od => od.discountId)
    .filter(Boolean)
  // hz:2a215c44:D4: el que tiene cupón sólo se da con su código, salvo el asignado que la clienta puede usar hoy (su lista, arriba).
  const conCupon = await discountEngine.conCuponActivo(
    prisma,
    uniqueDiscounts.map(d => d.id),
  )
  const suyos = new Set(customerDiscounts.map(d => d.id))
  const availableDiscounts = uniqueDiscounts.filter(d => !appliedDiscountIds.includes(d.id) && (!conCupon.has(d.id) || suyos.has(d.id)))

  const cuantoBaja = discountEngine.cotizarLaLista(order, eligibleDiscounts, order.customerId ? customerDiscounts : [])

  const result: AvailableDiscount[] = availableDiscounts.map(discount => {
    return {
      id: discount.id,
      name: discount.name,
      type: discount.type,
      value: discount.value,
      scope: discount.scope,
      description: null, // Could fetch from database if needed
      isAutomatic: discount.isAutomatic,
      requiresApproval: discount.requiresApproval,
      estimatedSavings: cuantoBaja(discount.id), // D3: lo que va a bajar la cuenta
    }
  })

  logger.info(`✅ Found ${result.length} available discounts`, { venueId, orderId })

  return result
}

// ==========================================
// APPLY AUTOMATIC DISCOUNTS
// ==========================================

/**
 * Apply all eligible automatic discounts to an order
 * Called when order is ready for checkout
 *
 * @param venueId - Venue ID
 * @param orderId - Order ID
 * @param staffVenueId - Staff venue ID applying the discounts
 */
export async function applyAutomaticDiscounts(
  venueId: string,
  orderId: string,
  staffVenueId?: string,
): Promise<{ applied: number; totalSavings: number; discounts: OrderDiscountSummary[] }> {
  logger.info(`🎟️ TPV Applying automatic discounts`, { venueId, orderId })

  // The engine locks this venue's Order and rechecks existence/PAID on the locked photo (404 / 400 as before).
  const result = await discountEngine.applyAutomaticDiscounts(orderId, staffVenueId, venueId)

  // Get the updated discount summary
  const discounts = await getOrderDiscounts(venueId, orderId)

  logger.info(`✅ Applied ${result.applied.length} automatic discounts, total savings: $${result.total}`, {
    venueId,
    orderId,
  })

  return {
    applied: result.applied.length,
    totalSavings: result.total,
    discounts,
  }
}

// ==========================================
// APPLY PREDEFINED DISCOUNT
// ==========================================

/**
 * Apply a predefined discount to an order
 * Used when cashier selects a discount from the list
 *
 * @param venueId - Venue ID
 * @param orderId - Order ID
 * @param discountId - Discount ID to apply
 * @param staffVenueId - Staff venue ID applying the discount
 * @param cortesia - Sólo si quien aplica tiene `orders:comp` (D1; falla cerrado sin él), como en `applyManualDiscount`.
 *   D2 (hz:f34960c5:D2): el autorizador ya no lo manda el cliente; es el gerente del PIN o quien aplica (`staffVenueId`, D3).
 */
export async function applyPredefinedDiscount(
  venueId: string,
  orderId: string,
  discountId: string,
  staffVenueId: string | undefined,
  cortesia?: { porPin?: string },
): Promise<{ success: boolean; amount: number; newOrderTotal: number; error?: string }> {
  logger.info(`🎟️ TPV Applying predefined discount`, { venueId, orderId, discountId })

  // The engine decides everything on the locked Order, in its own transaction: tenant (404), PAID (400), catalog
  // rule active (404), eligibility with the hand-picked id forced (400, see `forceDiscountId`), amount and tax.
  // D2: una regla que «requiere aprobación» sólo la aprueba ese autorizador, y el motor sólo lo acepta en una cortesía.
  const authorizedById = cortesia ? (cortesia.porPin ?? staffVenueId) : undefined
  return discountEngine.applyDiscountToOrder(orderId, discountId, staffVenueId, authorizedById, venueId, cortesia !== undefined)
}

/**
 * 🔴 hz:nube0000:na12cf2a · un registro por toque, como el POS (`aplicarDescuentoConRecibo`, hz:a3cf9914:D23) y el cargo por servicio. La
 * TPV manda en `httpOperation.id` el id con que ese toque iría a la cola: si el POST entró y se perdió la respuesta, el reenvío recibe este
 * recibo. No revive lo que el GERENTE quitó ni sale «por revisar» porque llegó otra ronda. Las reglas siguen siendo las del motor.
 */
export async function aplicarPredefinidoConRecibo(p: {
  venueId: string
  orderId: string
  discountId: string
  staffId: string
  staffVenueId: string | undefined
  operation: HttpOperation
  cortesia?: { porPin?: string }
}): Promise<OperationReply> {
  const { venueId, orderId, discountId, staffId, staffVenueId, cortesia } = p
  // Uno borrado no puede probar su recibo (503 para siempre: la terminal lo guardaría como «sin conexión»). El texto del motor, antes de apartar nada.
  if (!(await prisma.discount.findFirst({ where: { id: discountId, venueId }, select: { id: true } })))
    throw new NotFoundError('Este descuento ya no está disponible')
  const manifest = { action: 'applyOrderDiscount' as const, refs: { orderId, discountId }, payload: {} }
  const reply = await executeHttpOperation({ venueId, actorId: staffId, operation: p.operation, manifest }, async tx => {
    const audits: LogActionParams[] = []
    const autorizo = cortesia ? (cortesia.porPin ?? staffVenueId) : undefined
    const r = await discountEngine.applyDiscountToOrderInTx(tx, audits, orderId, discountId, staffVenueId, autorizo, venueId, !!cortesia)
    if (!r.success || !r.orderDiscountId) throw new BadRequestError(r.error ?? 'Este descuento no aplica a esta cuenta')
    const fila = await tx.orderDiscount.findUniqueOrThrow({ where: { id: r.orderDiscountId }, select: { name: true } })
    const cuenta = await tx.order.findUniqueOrThrow({
      where: { id: orderId, venueId },
      select: { subtotal: true, discountAmount: true, serviceChargeAmount: true, total: true, version: true },
    })
    return {
      audit: audits,
      response: {
        status: 200 as const,
        body: {
          success: true as const,
          data: {
            orderDiscountId: r.orderDiscountId,
            name: fila.name,
            amount: r.amount,
            subtotal: Number(cuenta.subtotal),
            discountAmount: Number(cuenta.discountAmount),
            serviceChargeAmount: Number(cuenta.serviceChargeAmount),
            total: Number(cuenta.total),
            version: cuenta.version,
          },
        },
      },
      affectedRefs: [
        { kind: 'Order' as const, id: orderId },
        { kind: 'OrderDiscount' as const, id: r.orderDiscountId },
      ],
    }
  })
  if (reply.kind === 'TERMINAL' && reply.appliedNow && reply.envelope.outcome === 'APPLIED') {
    avisarQueCambioLaCuenta(venueId, orderId)
    discountEngine.anotarDescuentosAplicados((reply.audit ?? []) as LogActionParams[])
  }
  return reply
}

// ==========================================
// APPLY MANUAL DISCOUNT
// ==========================================

/**
 * Apply a manual (on-the-fly) discount to an order
 * Used when cashier needs to apply a custom discount
 *
 * @param venueId - Venue ID
 * @param orderId - Order ID
 * @param type - Discount type (PERCENTAGE, FIXED_AMOUNT, COMP)
 * @param value - Discount value
 * @param reason - Reason for the discount
 * @param staffVenueId - Staff venue ID applying the discount
 * @param authorizedById - Ignorado en una cortesía (D1)
 * @param cortesia - Sólo si quien aplica tiene `orders:comp` (D1; falla cerrado sin él): si usó el PIN de gerente, la membresía
 *   de quien lo tecleó. La cortesía la autoriza ese gerente o, sin PIN, quien la aplica (`staffVenueId`).
 * @param quienLlama - `userId` de la sesión (Staff.id): firma la bitácora (hz:f34960c5:D5).
 */
export async function applyManualDiscount(
  venueId: string,
  orderId: string,
  type: DiscountType,
  value: number,
  reason: string,
  staffVenueId: string | undefined,
  authorizedById?: string,
  cortesia?: { porPin?: string },
  quienLlama?: string,
): Promise<{ success: boolean; amount: number; newOrderTotal: number; error?: string }> {
  logger.info(`🎟️ TPV Applying manual discount`, { venueId, orderId, type, value, reason })

  // The engine locks this venue's Order and rechecks existence/PAID on the locked photo (404 / 400 as before).
  // D1 (hz:f34960c5:D1): una cortesía manual pide `orders:comp`; antes bastaba cualquier `authorizedById` que mandara el
  // cliente, sin verificar. La autoriza el gerente del PIN o, sin PIN, la membresía de quien la aplica (D3: el controlador la
  // resuelve con `membresiaDeQuienLlama`). Sin membresía activa (dueño de la organización, superadmin) queda sin autorizador.
  if (type === 'COMP') {
    if (!cortesia) throw new ForbiddenError('No tienes permiso para dar cortesías', 'PERMISSION_DENIED')
    authorizedById = cortesia.porPin ?? staffVenueId
  }
  // hz:e0b12f00:D1: un % o fijo que deja la cuenta en $0 también es cortesía; el motor lo decide bajo su candado.
  const autorizadorSiRegala = cortesia ? (cortesia.porPin ?? staffVenueId) : undefined
  const result = await discountEngine.applyManualDiscount(
    orderId,
    type,
    value,
    reason,
    staffVenueId,
    authorizedById,
    undefined,
    venueId,
    !!cortesia,
    autorizadorSiRegala,
  )
  // D5: el motor ya hizo commit; la bitácora sale después y sólo si quedó aplicado.
  if (result.success) {
    void logAction({
      staffId: quienLlama ?? null,
      venueId,
      action: 'DISCOUNT_APPLIED',
      entity: 'Order',
      entityId: orderId,
      data: { orderDiscountId: result.orderDiscountId, amount: result.amount, type, value, reason, source: 'manual' },
    })
  }
  return result
}

// ==========================================
// APPLY COUPON CODE
// ==========================================

/** hz:9520ac8a:D2: el mismo cupón otra vez (también el segundo toque tras perder la respuesta). */
export const CUPON_YA_EN_LA_CUENTA = 'Este cupón ya está en la cuenta.'
/** hz:9520ac8a:D2 (antes en inglés): un cupón cuyo descuento pide aprobación todavía no tiene aprobador en caja. */
export const CUPON_CON_APROBACION = 'Este cupón pide la aprobación de un gerente y todavía no se puede usar en caja.'

/**
 * Validate and apply a coupon code to an order
 * Used when customer provides a coupon code at checkout
 *
 * @param venueId - Venue ID
 * @param orderId - Order ID
 * @param couponCode - Coupon code to apply
 * @param staffVenueId - Staff venue ID applying the coupon
 * @param puedeRegalar - Quien llama tiene `orders:comp`. Falla cerrado: sin él, un cupón de cortesía (COMP) se rechaza con 403 (D14).
 * @param quienLlama - `userId` de la sesión (Staff.id): firma la bitácora (hz:f34960c5:D5).
 */
export async function applyCouponCode(
  venueId: string,
  orderId: string,
  couponCode: string,
  staffVenueId: string | undefined,
  puedeRegalar = false,
  quienLlama?: string,
): Promise<ApplyCouponResult> {
  logger.info(`🎟️ TPV Applying coupon code`, { venueId, orderId, couponCode })

  // 🔴 Everything that decides the coupon — status, subtotal, applied discounts, customer, the coupon catalog and
  // its per-customer usage — is read under the canonical Order lock, in the SAME transaction that writes it.
  const result = await withDeadlockRetry(
    async (tx): Promise<ApplyCouponResult> => {
      if (!(await bloquearCuentaParaEditar(tx, { venueId, orderId }))) {
        throw new NotFoundError('Order not found')
      }
      // Pedidos en línea fase 2: un pedido de tarjeta sin cobrar tiene un total fijo (el de la tarjeta apartada).
      const enLinea = await assertCardOrderMoneyFrozenInTx(tx, { venueId, orderId }, { soloRebaja: true })
      const order = await tx.order.findUnique({
        where: { id: orderId, venueId },
        // hz:b269897f:D16: los renglones, para medir la compra mínima como Mesas.
        include: { orderDiscounts: true, items: { include: { product: { select: { categoryId: true } } } } },
      })

      if (!order) {
        throw new NotFoundError('Order not found')
      }
      // R11 (Codex r5): la cabecera de una importada manda y sus renglones traen el IVA dentro y por pieza; rearmarla aquí cobraría
      // el IVA dos veces (P12). Esos cambios se hacen en el POS externo.
      rechazarSiEsImportada(order)
      await rechazarSiEsCuentaDeTarjetas(tx, orderId, 'cupones')

      // hz:9520ac8a:D2 (Codex r1 #9): «ya está aplicado» va ANTES de todo rechazo (pagada, abono, terminal cobrando): el segundo toque
      // tras perder la respuesta dice que el cupón ya entró aunque mientras tanto alguien abonara o empezara a cobrar. No escribe nada.
      // Codex r2 #4 (D16): «ya está aplicado» se decide antes que la compra mínima: si entre la respuesta perdida y el segundo toque
      // otra cajera bajó la cuenta, el aviso sigue siendo el de hoy y no el del mínimo. Sólo mira los cupones de ESTA cuenta.
      const cuponesPuestos = order.orderDiscounts.flatMap(od => (od.couponCodeId ? [od.couponCodeId] : []))
      const yaPuesto =
        cuponesPuestos.length > 0
          ? await tx.couponCode.findFirst({
              where: { id: { in: cuponesPuestos }, code: couponCode.toUpperCase() },
              select: { id: true },
            })
          : null
      if (yaPuesto) {
        return {
          success: false,
          discountName: order.orderDiscounts.find(od => od.couponCodeId === yaPuesto.id)?.name ?? '',
          amount: 0,
          newOrderTotal: Number(order.total),
          error: CUPON_YA_EN_LA_CUENTA,
        }
      }

      if (order.paymentStatus === 'PAID') {
        return {
          success: false,
          discountName: '',
          amount: 0,
          newOrderTotal: Number(order.total),
          error: 'Esta cuenta ya está pagada y ya no admite cupones. Si cobraste de más, reembolsa la diferencia.',
        }
      }
      const abono = await abonoDeLaCuentaEnTx(tx, order.venueId, order)
      if (abono) {
        // D1: con un abono, el cupón se pone antes de cobrar (o primero se devuelve el pago).
        return {
          success: false,
          discountName: '',
          amount: 0,
          newOrderTotal: Number(order.total),
          error: textoDeCuentaConAbono(abono, CUENTA_CON_ABONO_SIN_CUPONES),
          errorCode: CUENTA_CON_ABONO,
        }
      }
      if (await cobroDeTerminalEnCurso(tx, { venueId, orderId })) {
        // D1 (Codex r3 #3): la terminal está cobrando esta cuenta con el importe de antes; el cupón espera a que termine.
        return {
          success: false,
          discountName: '',
          amount: 0,
          newOrderTotal: Number(order.total),
          error: DESCUENTO_CON_COBRO_EN_LA_TERMINAL,
          errorCode: ORDER_CANCEL_BLOCKED_BY_TERMINAL_CHARGE,
        }
      }

      // Validate coupon. hz:b269897f:D16: su compra mínima contra lo que queda tras los descuentos ya puestos (la del catálogo igual).
      // Sin las filas de cupón (Codex r1 #4): una cuenta con cupón se rechaza abajo de todos modos («ya está aplicado» / «ya tiene un
      // cupón»), y así el que se vuelve a teclear tras perder la respuesta no se mide contra sí mismo y conserva su aviso de hoy.
      const validation = await couponService.validateCouponCode(
        venueId,
        couponCode.toUpperCase(),
        discountEngine.baseDeLaCompraMinima(order, od => od.couponCodeId != null),
        order.customerId ?? undefined,
        tx,
        // hz:2eb4740a:D4: igual con su horario: a una cuenta que ya trae un cupón se le contesta eso (abajo), no «fuera de horario».
        { yaPuesto: order.orderDiscounts.some(od => od.couponCodeId != null) },
      )

      if (!validation.valid || !validation.coupon) {
        return {
          success: false,
          discountName: '',
          amount: 0,
          newOrderTotal: Number(order.total),
          // hz:9520ac8a:D2: el texto de la cajera, no el inglés del validador (lo pinta la TPV y ahora Mesas del POS).
          error: textoDeRechazoDeCupon(validation),
        }
      }

      const { coupon } = validation
      const { discount } = coupon

      // D6 (hz:518a5782): un cupón de producto o categoría se calculaba sobre toda la cuenta y se guardaba como descuento de cuenta ($40
      // en vez de $120). Se rechaza con el texto de la venta nueva y la tienda, antes de apartarlo: nada se mueve. Los de alcance de
      // cuenta (orden y grupo de clientes, como los trata el motor) siguen como hoy (Codex r3 #2).
      if (!discountEngine.ALCANCE_DE_CUENTA.has(discount.scope as DiscountScope)) {
        return { success: false, discountName: discount.name, amount: 0, newOrderTotal: Number(order.total), error: CUPON_DIRIGIDO_EN_CAJA }
      }

      // Check if this coupon's discount is already applied
      const existingCouponDiscount = order.orderDiscounts.find(od => od.couponCodeId === coupon.id)
      if (existingCouponDiscount) {
        return {
          success: false,
          discountName: discount.name,
          amount: 0,
          newOrderTotal: Number(order.total),
          error: CUPON_YA_EN_LA_CUENTA,
        }
      }
      // D5 (Codex r3 #3): una orden lleva UN cupón: el canje es uno por orden (`CouponRedemption.orderId` único) y el segundo nunca contaría.
      if (order.orderDiscounts.some(od => od.couponCodeId)) {
        return {
          success: false,
          discountName: discount.name,
          amount: 0,
          newOrderTotal: Number(order.total),
          error: 'Esta cuenta ya tiene un cupón. Quítalo antes de aplicar otro.',
        }
      }
      // hz:a5bfc2b4:D1: un cupón que regala es una cortesía: la guarda de arriba, ahora sin `soloRebaja`.
      if (discount.type === 'COMP' && enLinea) await assertCardOrderMoneyFrozenInTx(tx, { venueId, orderId })
      // D14: regalar la cuenta con un cupón pide el permiso de cortesía, igual que la venta de D5 (`order.tpv.service.ts`). Antes del apartado.
      if (discount.type === 'COMP' && !puedeRegalar) throw new ForbiddenError('No tienes permiso para dar cortesías')
      // D2 (Codex D1 r3 #1): un cupón no es la puerta de atrás de la «aprobación de gerente». Igual que el catálogo: una cortesía
      // la aprueba `orders:comp` (arriba); un % o fijo que pide aprobación todavía no tiene aprobador y se rechaza.
      if (discount.requiresApproval && discount.type !== 'COMP') {
        return {
          success: false,
          discountName: discount.name,
          amount: 0,
          newOrderTotal: Number(order.total),
          error: CUPON_CON_APROBACION,
        }
      }
      // D5 (Codex r3 #1): el mismo apartado que la venta nueva, bajo el mismo candado del descuento (lanza el 400 del límite).
      await apartarCupon(tx, venueId, { id: coupon.id, code: coupon.code, discount: { id: discount.id }, minimo: null }, order.customerId)

      // 🔴 MONEY: contra lo que QUEDA por descontar, no contra el subtotal completo. Apilar
      // descuentos (cupón + predefinido + manual) descontaba más que la cuenta y dejaba `total`
      // NEGATIVO, enmascarado como pagada por el Math.max(0,…) de remainingBalance. Bug real en prod
      // (2026-07-30) por el camino gemelo del dashboard; este archivo tenía el defecto DUPLICADO.
      // La rama COMP ya restaba lo aplicado; ahora las tres comparten base.
      const subtotal = Number(order.subtotal)
      const alreadyDiscounted = Number(order.discountAmount)
      // hz:433063d4:D18: con un paquete en la cuenta, a lo más lo que no es paquete (el paquete se cobra a su precio).
      const remainingDiscountable = libreSinPaquete(
        Math.round(Math.max(0, subtotal - alreadyDiscounted) * 100) / 100,
        order.items.some(esRenglonDePaquete) ? await baseSinPaqueteDeLaCuentaEnTx(tx, orderId) : null,
      )

      if (remainingDiscountable <= 0) {
        return {
          success: false,
          discountName: discount.name,
          amount: 0,
          newOrderTotal: Number(order.total),
          error: 'La cuenta ya está completamente descontada; no se puede aplicar otro descuento.',
        }
      }

      let discountAmount = 0
      if (discount.type === 'PERCENTAGE') {
        // D2: en centavos enteros, mitad hacia arriba, como la TPV y la venta nueva (`montoDelCupon`): antes $2.13 por 10 % de $21.35.
        discountAmount = porcentajeEnCentavos(aCentavos(remainingDiscountable), discount.value) / 100
      } else if (discount.type === 'FIXED_AMOUNT') {
        discountAmount = Math.min(Number(discount.value), remainingDiscountable)
      } else if (discount.type === 'COMP') {
        discountAmount = remainingDiscountable
      }

      // Apply max discount cap — un tope que no es nulo cuenta, incluido 0 (Codex r1).
      if (discount.maxDiscountAmount != null) {
        discountAmount = Math.min(discountAmount, Number(discount.maxDiscountAmount))
      }

      // Defensa final: nunca más de lo que queda por descontar.
      discountAmount = Math.min(Math.round(discountAmount * 100) / 100, remainingDiscountable)

      // hz:39c8d06e:D5 (founder, 11-dic: «B»): un cupón FIJO rebaja también el combo (como el POS y Square; así cuadraba hasta el 9-dic).
      // 🔴 hz:6bbbf4a8:D1: la cortesía regala toda la cuenta, el combo incluido (su importe ya lo cuenta), como «Cortesía en la cuenta» del
      // POS y la cola sin red; repartida sin él, guardaba más de lo que repartía y la factura no cuadraba. Un AUTOMÁTICO no, igual que en
      // el motor: nada automático se encima a un combo (Codex r3 #2). Sólo el % de cuenta deja fuera las promociones (D5 de hz:518a5782).
      const conPromociones = (discount.type === 'FIXED_AMOUNT' || discount.type === 'COMP') && !discount.isAutomatic
      // Un fijo o una cortesía que se reparte SIN las promociones guarda a lo más lo que les queda a los renglones sin promoción (como el
      // motor, que los saca de su base): si no, guardaba la cuenta entera y repartía menos, y la factura no cuadraba (D1 tras juntar D5).
      // El % no: lo re-deriva la ronda (abajo).
      if (!conPromociones && discount.type !== 'PERCENTAGE') {
        const renglonesAntes = await renglonesParaReparto(tx, orderId)
        if (renglonesAntes.length > 0) {
          const queda = capacidadRestante(renglonesAntes, await filasDeLaOrden(tx, orderId))
          const sinPromocion = renglonesAntes.filter(r => !r.orderPromotionId).reduce((suma, r) => suma + (queda.get(r.id) ?? 0), 0)
          discountAmount = Math.min(discountAmount, sinPromocion / 100)
        }
      }

      // Codex r1 P1: lo que la cabecera trae fuera de toda fila (orden anterior a B2…) queda en su fila antes de crear ésta.
      await conservarDescuentoHistorico(tx, orderId, order.discountAmount)
      // Create order discount record
      const orderDiscount = await tx.orderDiscount.create({
        data: {
          orderId,
          discountId: discount.id,
          couponCodeId: coupon.id,
          type: discount.type,
          name: `${discount.name} (${couponCode.toUpperCase()})`,
          value: Number(discount.value),
          amount: discountAmount,
          taxReduction: 0,
          isAutomatic: false,
          isManual: false,
          appliedById: staffVenueId,
          // B2: % de lo que queda (con promociones) ⇒ fila de CUENTA. R6: el tope del catálogo viaja en el reparto para que el
          // siguiente recálculo lo respete (todo tope no nulo, incluido 0 — Codex r1 —, igual que el móvil y el motor).
          reparto: comoJson(
            // hz:9520ac8a:D2: nace como la deja la ronda (D5: el % de cuenta no cuenta los combos); el recálculo de abajo la confirma.
            nuevoRepartoDeCuenta({
              // Con o sin las promociones: ver `conPromociones` arriba (hz:39c8d06e:D5, hz:6bbbf4a8:D1).
              conPromociones,
              tope: discount.type === 'PERCENTAGE' && discount.maxDiscountAmount != null ? Number(discount.maxDiscountAmount) : null,
            }),
          ),
        },
      })
      // Bajo el candado y ANTES de los totales: un fallo al escribirlos revierte también el reparto. B2b (D16): la
      // sincronización ya escribió en `Order.taxAmount` lo que devolvió al re-repartir las filas marcadas.
      // hz:9520ac8a:D2 (aviso de hz:feb65e93:D1, condición de hz:6d7988af:D2): con la regla ÚNICA de los recalculadores (D5, founder
      // 8-dic «A»), igual que el motor y el POS. Antes se guardaba el % sobre lo que quedaba de la CABECERA (que cuenta los combos) y la
      // siguiente ronda lo re-derivaba sin la promoción: un 50 % sobre $100 + combo $100 guardaba $100 y luego la cuenta SUBÍA $50.
      // Ahora lo que se ve al aplicar es lo que deja la ronda. Sin renglones (cuenta sin productos) se queda lo calculado arriba.
      const renglones = await renglonesParaReparto(tx, orderId)
      const recalcula = renglones.length > 0
      const filas = recalcula ? await filasDeLaOrden(tx, orderId) : []
      const { montosRederivados, descuento } = recalcula
        ? importesDeLasFilas(renglones, filas)
        : { montosRederivados: new Map<string, number>(), descuento: alreadyDiscounted + discountAmount }
      const montoFinal = montosRederivados.get(orderDiscount.id) ?? discountAmount
      // Si con la regla de la ronda no rebaja nada, se deshace TODO (también el uso apartado): se lanza, no se regresa.
      if (montoFinal <= 0)
        throw new BadRequestError(`El cupón "${couponCode.toUpperCase()}" no rebaja nada en esta cuenta, así que no se aplicó.`)
      const sincronizado = await sincronizarRepartos(tx, orderId, recalcula ? { renglones, filas, montosRederivados } : undefined)

      // Update order totals. El recorte de arriba ya garantiza newDiscountAmount <= subtotal;
      // el clamp de la mercancía es cinturón-y-tirantes.
      //
      // 🔴 MONEY: la suma vive en `computeStoredOrderTotal` (shared/orderBalance.ts), no aquí.
      // Escrita a mano OMITÍA `serviceChargeAmount` —ingreso gravable que SUMA al total y entra
      // al corte y al CFDI—, así que aplicar un cupón borraba el cargo del total guardado.
      const newDiscountAmount = descuento
      // 🔴 MONEY: un cargo por servicio PORCENTUAL se mueve CON la base (subtotal − descuentos),
      // y `order.serviceChargeAmount` es el snapshot CONGELADO. Regla compartida en
      // `shared/serviceCharges.ts`; se persiste abajo porque `computeOrderBalance` —lo que de
      // verdad se cobra— lee el snapshot y no las filas.
      const newServiceChargeAmount = await recalcularCargosPorServicio(tx, orderId, baseDeCargos(subtotal, newDiscountAmount))
      const newTotal = computeStoredOrderTotal({
        subtotal,
        discountAmount: newDiscountAmount,
        // P12: el IVA entra con la regla compartida (contrato y estado de la relectura bajo el candado).
        contratoDePrecio: order.contratoDePrecio,
        taxAmount: new Prisma.Decimal(order.taxAmount).plus(sincronizado.impuestoDevuelto),
        status: order.status,
        serviceChargeAmount: newServiceChargeAmount,
        tipAmount: order.tipAmount,
      }).toNumber()

      await tx.order.update({
        where: { id: orderId },
        data: {
          discountAmount: newDiscountAmount,
          serviceChargeAmount: newServiceChargeAmount,
          total: newTotal,
          remainingBalance: Math.max(0, newTotal - Number(order.paidAmount)),
        },
      })

      // NOTE: Coupon redemption and usage counter increment moved to payment completion
      // See finalizeCouponsForOrder() in payment.tpv.service.ts
      // This follows Toast/Square best practice: coupons are "applied" at checkout
      // but only "redeemed" (counted against limits) when payment succeeds.

      return {
        success: true,
        orderDiscountId: orderDiscount.id,
        discountId: discount.id,
        couponId: coupon.id,
        discountName: discount.name,
        amount: montoFinal,
        newOrderTotal: newTotal,
      }
    },
    { etiqueta: 'applyCouponCode', ...ORDER_LOCK_WAIT_BUDGET },
  )

  if (result.success) {
    logger.info(`✅ Coupon applied: ${couponCode} (-$${result.amount})`, { venueId, orderId })
    // D5: fuera de `withDeadlockRetry`, ya con commit: un intento abortado no deja bitácora.
    void logAction({
      staffId: quienLlama ?? null,
      venueId,
      action: 'DISCOUNT_APPLIED',
      entity: 'Order',
      entityId: orderId,
      data: {
        orderDiscountId: result.orderDiscountId,
        discountId: result.discountId,
        couponCode: couponCode.toUpperCase(),
        amount: result.amount,
        source: 'coupon',
      },
    })
  }

  return result
}

// ==========================================
// REMOVE DISCOUNT
// ==========================================

/**
 * Remove a discount from an order
 *
 * @param venueId - Venue ID
 * @param orderId - Order ID
 * @param orderDiscountId - OrderDiscount record ID to remove
 */
export async function removeDiscount(
  venueId: string,
  orderId: string,
  orderDiscountId: string,
  staffId?: string,
): Promise<{ success: boolean; amount: number; newOrderTotal: number; error?: string }> {
  logger.info(`🗑️ TPV Removing discount`, { venueId, orderId, orderDiscountId })

  // The engine locks this venue's Order and rechecks existence/PAID on the locked photo (404 / 400 as before);
  // the actor is threaded for the audit log.
  return discountEngine.removeDiscountFromOrder(orderId, orderDiscountId, staffId, venueId)
}

// ==========================================
// GET ORDER DISCOUNTS
// ==========================================

/**
 * Get all discounts applied to an order
 *
 * @param venueId - Venue ID
 * @param orderId - Order ID
 */
export async function getOrderDiscounts(venueId: string, orderId: string): Promise<OrderDiscountSummary[]> {
  // Verify order exists and belongs to venue
  const order = await prisma.order.findUnique({
    where: { id: orderId, venueId },
  })

  if (!order) {
    throw new NotFoundError('Order not found')
  }

  const summary = await discountEngine.getOrderDiscountsSummary(orderId)

  return summary.map(d => ({
    id: d.id,
    name: d.name,
    type: d.type,
    value: d.value,
    amount: d.amount,
    isAutomatic: d.isAutomatic,
    isManual: d.isManual,
    isCoupon: !!d.couponCode,
    couponCode: d.couponCode?.code,
    appliedBy: d.appliedBy,
    createdAt: d.createdAt,
  }))
}

// ==========================================
// VALIDATE COUPON (without applying)
// ==========================================

/**
 * Validate a coupon code without applying it
 * Used to show preview to cashier before applying
 *
 * @param venueId - Venue ID
 * @param couponCode - Coupon code to validate
 * @param orderTotal - Current order total
 * @param customerId - Customer ID (optional)
 */
export async function validateCoupon(
  venueId: string,
  couponCode: string,
  orderTotal: number,
  customerId?: string,
): Promise<{
  valid: boolean
  message: string
  discountName?: string
  discountType?: string
  discountValue?: number
  estimatedSavings?: number
  // D5: ADITIVOS, los lee la TPV ≥ 2.16.2; las viejas siguen leyendo lo de arriba.
  couponId?: string
  code?: string
  scope?: string
  maxDiscountAmount?: number | null
  errorCode?: string
}> {
  const validation = await couponService.validateCouponCode(venueId, couponCode.toUpperCase(), orderTotal, customerId)

  if (!validation.valid || !validation.coupon) {
    return {
      valid: false,
      message: textoDeRechazoDeCupon(validation),
      errorCode: validation.errorCode,
    }
  }

  const { discount } = validation.coupon

  // Calculate estimated savings
  let estimatedSavings = 0
  if (discount.type === 'PERCENTAGE') {
    estimatedSavings = porcentajeEnCentavos(aCentavos(orderTotal), discount.value) / 100 // D2: lo mismo que se aplica
  } else if (discount.type === 'FIXED_AMOUNT') {
    estimatedSavings = Math.min(Number(discount.value), orderTotal)
  } else if (discount.type === 'COMP') {
    estimatedSavings = orderTotal
  }

  if (discount.maxDiscountAmount) {
    estimatedSavings = Math.min(estimatedSavings, Number(discount.maxDiscountAmount))
  }

  return {
    valid: true,
    message: 'Coupon is valid',
    discountName: discount.name,
    discountType: discount.type,
    discountValue: Number(discount.value),
    estimatedSavings: Math.round(estimatedSavings * 100) / 100,
    couponId: validation.coupon.id,
    code: validation.coupon.code,
    scope: discount.scope,
    maxDiscountAmount: discount.maxDiscountAmount,
  }
}
