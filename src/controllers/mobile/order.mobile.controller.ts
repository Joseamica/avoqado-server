/**
 * Mobile Order Controller
 *
 * Order management endpoints for mobile apps (iOS, Android).
 * Supports the dual-mode payment flow where iOS creates an order
 * with items, then sends orderId to TPV for payment processing.
 */

import { alcanceDeHistorialDeLaPeticion } from '@/services/shared/alcanceDeHistorial'
import {
  esAjusteConForma,
  esModoDeRedondeo,
  importesEnterosConAjuste,
  MENSAJE_IMPORTES_CON_FRACCION,
} from '../../services/shared/redondeoDeEfectivo'
import { NextFunction, Request, Response } from 'express'
import { customerAttributionActor } from '../../middlewares/customerAttribution.middleware'
import logger from '../../config/logger'
import * as orderMobileService from '../../services/mobile/order.mobile.service'
import { leerLlaveDeSeparar } from '../../services/mobile/separarCuenta/desenlaceDeLaLlave'
import { leerDeshacerSeparacion } from '../../services/mobile/separarCuenta/unirPartes'
import { esperadoDeAnular, esperadoDeUnir } from '../../services/shared/lugarEsperado'
import { liberarLlaveDePagarDespues } from '../../services/mobile/pagarDespuesLlave'
import * as orderTpvService from '../../services/tpv/order.tpv.service'
import { BadRequestError, ForbiddenError, UnauthorizedError } from '@/errors/AppError'
import { parseHttpOperation, manifestSchema, executeHttpOperation } from '@/services/mobile/http-operation.mobile.service'
import { unirCuentasConRecibo } from '@/services/mobile/unirCuentas.mobile.service'
import { sendHttpOperationReply } from './http-operation.mobile.controller'
import { logAction } from '@/services/dashboard/activity-log.service'
import { avisarQueCambioLaCuenta } from '@/services/shared/avisoDeCuentaCambiada'
import { tienePermisoEnVenue } from '@/middlewares/permissionFlag.middleware'
import { autorizacionDelRequest } from '@/middlewares/conAutorizacionAtada.middleware'
import {
  aprobacionDelDescuento,
  aprobacionDeEseDescuento,
  conCortesiaSiRegala,
  conPermisoDelDescuentoDeCuenta,
  descuentoDeCuentaDelRequest,
  type DescuentoDeCuentaDelRequest,
  mesaSinAplicarDescuentos,
  pinDeLaCortesia,
  tieneCortesiaAutorizada,
  tieneDescuentoConPermisoPropio,
  traeAjusteDePrecio,
} from '@/middlewares/cortesiaPidePermiso.middleware'
import { membresiaDeQuienLlama } from '@/services/tpv/discount.tpv.service'
import { versionAlMenos } from '@/services/dashboard/receiptLayout/readiness.service'
import { cuerpoMesaAjena, MesaAjenaSoloRecuperacion } from '@/services/shared/cuentaCancelada'
import { metodoNormalizado, payLaterDesdeMetodoDePago } from '@/services/shared/porCobrar'
import { revisarCortesiaPendiente } from '@/services/mobile/cortesia-pendiente.mobile.service'
import { parseCourtesyReviewPublicInput, toCourtesyReviewPublicReply } from '@/services/mobile/cortesia-pendiente.public'
import { avisarBeneficiosCortesiaPendiente } from '@/services/mobile/cortesia-pendiente-notice.mobile.service'
import { esTpvQueTruncaElDescuento } from '../../services/shared/descuentoDeTpvVieja'
import { motivoDelDescuento } from '../../services/shared/motivoDelDescuento'
import { llaveDeRondaEnLinea, llavesDeLaRonda } from '../../services/mobile/llaveDeRonda'
import { llegadaDeLaPeticion } from '../../services/shared/horaRealDelAparato'

/** La ruta ya validó shape/permiso; identidad y contexto siempre vienen de la sesión autenticada. */
export async function reviewPendingCourtesy(req: Request, res: Response, next: NextFunction) {
  try {
    const auth = req.authContext as (NonNullable<Request['authContext']> & { overrideAuthorizedBy?: string }) | undefined
    if (!auth?.userId) throw new UnauthorizedError('Autenticación requerida')
    const input =
      (res.locals.courtesyReviewInput as ReturnType<typeof parseCourtesyReviewPublicInput> | undefined) ??
      parseCourtesyReviewPublicInput(req.body)
    const reply = await revisarCortesiaPendiente(
      req.params.venueId,
      {
        actorId: auth.userId,
        isImpersonating: auth.isImpersonating === true,
        ...(auth.overrideAuthorizedBy ? { overrideAuthorizedBy: auth.overrideAuthorizedBy } : {}),
      },
      input,
    )
    avisarBeneficiosCortesiaPendiente(req.params.venueId, reply)
    return res.json({ success: true, data: toCourtesyReviewPublicReply(reply) })
  } catch (error) {
    next(error)
  }
}

/**
 * List orders for a venue (paginated)
 * AUTHENTICATED endpoint - requires valid JWT
 *
 * @route GET /api/v1/mobile/venues/:venueId/orders
 */
export const listOrders = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { venueId } = req.params
    const { page = '1', pageSize = '20', search, status, paymentStatus } = req.query

    const result = await orderMobileService.listOrders(venueId, {
      page: Number(page),
      pageSize: Number(pageSize),
      search: search as string | undefined,
      status: status as string | undefined,
      paymentStatus: paymentStatus as string | undefined,
      alcance: await alcanceDeHistorialDeLaPeticion(req, venueId),
    })

    res.status(200).json({
      success: true,
      data: result.data,
      meta: result.meta,
    })
  } catch (error) {
    logger.error('Error in listOrders controller:', error)
    next(error)
  }
}

/**
 * «Cobrar sin red» (D4): `shiftIdDeLaVenta`, el turno en que se VENDIÓ. Sólo cuenta en un replay de la cola (`isOfflineReplay` true
 * literal); sin esa marca se ignora y todo queda como hoy. Misma forma que en `/tpv` (`recordPaymentBodySchema`): texto de hasta 64.
 * Otra cosa es un 400 (como el 400 de Zod de `/tpv`): visible para la cola, y nunca un valor sin tope en la bitácora.
 * `''` y `null` son «no viene».
 */
function turnoDeLaVentaDelCuerpo(body: Record<string, unknown>): { valido: false } | { valido: true; turno: string | null } {
  const id = idDeLaColaDelCuerpo(body, 'shiftIdDeLaVenta')
  return id.valido ? { valido: true, turno: id.id } : id
}

/**
 * S3 «Efectivo sin red en el turno correcto»: `cashDrawerSessionId`, la caja que el POS (ANDROID/iOS) tenía abierta al cobrar. Misma
 * frontera que `shiftIdDeLaVenta`: texto de hasta 64, otra cosa es un 400. El servicio la convierte en el turno de la venta por la liga
 * 1:1 caja↔turno. Al crear la orden sólo cuenta en un replay de la cola; al pagar (`enElCobro`), también en línea (vc-r7 #2): el primer
 * envío de un cobro hecho con la caja A abierta va a A, o aparte si ya la firmaron, nunca a la que se abrió después.
 */
function cajaDeLaVentaDelCuerpo(
  body: Record<string, unknown>,
  enElCobro = false,
): { valido: false } | { valido: true; caja: string | null } {
  const id = idDeLaColaDelCuerpo(body, 'cashDrawerSessionId', enElCobro)
  return id.valido ? { valido: true, caja: id.id } : id
}

function idDeLaColaDelCuerpo(
  body: Record<string, unknown>,
  campo: string,
  tambienEnLinea = false,
): { valido: false } | { valido: true; id: string | null } {
  const valor = body[campo]
  if (valor === undefined || valor === null || valor === '') return { valido: true, id: null }
  if (typeof valor !== 'string' || valor.length > 64) return { valido: false }
  return { valido: true, id: tambienEnLinea || body.isOfflineReplay === true ? valor : null }
}

/**
 * Descuento del cliente (fase 2, spec B4): `discount` ya ES el descuento del cliente y la etiqueta dice de quién y cuánto. Exige el
 * cliente de la venta y el mismo monto; nunca con catálogo ni cupón (ese camino recalcula). Con 0 no hay nada que autorizar ni
 * registrar: la venta sigue sin etiqueta.
 */
function descuentoDelClienteDelCuerpo(
  body: Record<string, any>,
): { error: string } | { valor: { discountId: string; montoCents: number } | null } {
  const etiqueta = body.descuentoDelCliente
  if (etiqueta == null) return { valor: null }
  const { discountId, montoCents } = etiqueta
  if (typeof discountId !== 'string' || !discountId || discountId.length > 64 || !Number.isInteger(montoCents) || montoCents < 0) {
    return { error: 'descuentoDelCliente requiere discountId y montoCents (centavos enteros, 0 o más)' }
  }
  if (typeof body.customerId !== 'string' || !body.customerId.trim()) {
    return { error: 'El descuento del cliente requiere el cliente de la venta (customerId)' }
  }
  if (montoCents !== body.discount) return { error: 'montoCents del descuento del cliente debe ser igual a discount' }
  if (body.orderDiscountId != null || body.couponCode != null) {
    return { error: 'El descuento del cliente no se combina con un descuento de catálogo ni con un cupón' }
  }
  if (body.stampRewardId != null) return { error: 'El descuento del cliente no se combina con un premio de sellos.' }
  return { valor: montoCents > 0 ? { discountId, montoCents } : null }
}

const TURNO_DE_LA_VENTA_INVALIDO = 'shiftIdDeLaVenta debe ser texto de hasta 64 caracteres'
const CAJA_DE_LA_VENTA_INVALIDA = 'cashDrawerSessionId debe ser texto de hasta 64 caracteres'
const EFECTIVO_DEL_COMBO_INVALIDO =
  'stampRewardCash debe traer receivedCents y tipCents como centavos enteros (0 o más) y roundingMode OFF, DOWN, NEAREST o UP'

/** S4: `stampRewardCash` del cuerpo. Ausente o null ⇒ sin valor; con forma ⇒ el valor; cualquier otra cosa ⇒ inválido. */
function efectivoDelComboDelCuerpo(
  crudo: unknown,
): { valido: true; valor?: NonNullable<orderMobileService.CreateOrderInput['stampRewardCash']> } | { valido: false } {
  if (crudo === undefined || crudo === null) return { valido: true }
  if (typeof crudo !== 'object' || Array.isArray(crudo)) return { valido: false }
  const { receivedCents, tipCents, roundingMode } = crudo as Record<string, unknown>
  const centavos = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0
  if (!centavos(receivedCents) || !centavos(tipCents)) return { valido: false }
  if (roundingMode !== undefined && roundingMode !== null && !esModoDeRedondeo(roundingMode)) return { valido: false }
  return { valido: true, valor: { receivedCents, tipCents, roundingMode: roundingMode ?? null } }
}

/**
 * S5 (hz:ca384958:D3, «Usar sin …»): `stampRewardSkipParts` del cuerpo. Ausente, null o `[]` ⇒ sin valor (el combo completo). Un arreglo
 * de 1 a 4 objetos con exactamente uno de `productId`/`categoryId` (texto no vacío) ⇒ el valor normalizado. Cualquier otra forma ⇒
 * `'INVALIDA'`: NO tumba la venta; el canje no aplica el premio (`STAMP_REWARD_SKIP_INVALID`) y la venta sigue.
 */
export function partesSinUsarDelCuerpo(crudo: unknown): orderMobileService.CreateOrderInput['stampRewardSkipParts'] {
  if (crudo === undefined || crudo === null) return undefined
  if (!Array.isArray(crudo)) return 'INVALIDA'
  if (crudo.length === 0) return undefined
  if (crudo.length > 4) return 'INVALIDA'
  const partes: Array<{ productId: string } | { categoryId: string }> = []
  for (const e of crudo) {
    if (!e || typeof e !== 'object' || Array.isArray(e)) return 'INVALIDA'
    const llaves = Object.keys(e)
    const valor = (e as Record<string, unknown>)[llaves[0]]
    if (llaves.length !== 1 || typeof valor !== 'string' || valor.trim() === '') return 'INVALIDA'
    if (llaves[0] === 'productId') partes.push({ productId: valor })
    else if (llaves[0] === 'categoryId') partes.push({ categoryId: valor })
    else return 'INVALIDA'
  }
  return partes
}

/**
 * La validación y el armado de `CreateOrderInput` de una venta de mostrador (antes, el cuerpo de `createOrder`; extraído sin
 * cambiarlo, S2b). La usan `createOrder` (`conPropinaDeOrden: true`, como siempre) y `pay-new-order` (`false`: ahí `tip` es la
 * propina DEL COBRO en pesos y la lee esa ruta aparte). `usuario` es el de la sesión: el vendedor por omisión (Q76).
 */
export function leerVentaDeMostrador(
  body: any,
  opciones: { conPropinaDeOrden: boolean; venueId: string; usuario?: string },
): { input: orderMobileService.CreateOrderInput } | { error: string } {
  const {
    items,
    staffId,
    orderType,
    source,
    tableId,
    customerId,
    customerName,
    customerPhone,
    specialRequests,
    discount,
    orderDiscountId,
    couponCode,
    tip,
    note,
    splitType,
    reservationId,
    personasDeLaCita,
    externalId,
    stampRewardId,
    stampRewardAware,
    stampRewardPartsAware,
    stampRewardComboAware,
    stampRewardVersion,
    stampRewardCash,
    stampRewardSkipParts,
    stampRewardExpectedDiscount,
    stampRewardExpectedTotal,
    isOfflineReplay,
    createdAtLocal,
    paymentMethod,
    cortesiaDeCuentaConPin,
  } = body
  const turnoDeLaVenta = turnoDeLaVentaDelCuerpo(body)
  if (!turnoDeLaVenta.valido) return { error: TURNO_DE_LA_VENTA_INVALIDO }
  const cajaDeLaVenta = cajaDeLaVentaDelCuerpo(body)
  if (!cajaDeLaVenta.valido) return { error: CAJA_DE_LA_VENTA_INVALIDA }
  // S4 (hz:ca384958:D3): con un combo en efectivo, lo que recibió la caja. Uno mal formado es 400 sin crear la venta.
  const efectivoDelCombo = efectivoDelComboDelCuerpo(stampRewardCash)
  const partesSinUsar = partesSinUsarDelCuerpo(stampRewardSkipParts)
  if (!efectivoDelCombo.valido) return { error: EFECTIVO_DEL_COMBO_INVALIDO }
  if (
    stampRewardVersion !== undefined &&
    stampRewardVersion !== null &&
    (typeof stampRewardVersion !== 'string' || stampRewardVersion.length > 64)
  ) {
    return { error: 'stampRewardVersion debe ser texto de hasta 64 caracteres' }
  }

  // Validate required fields
  if (!items || !Array.isArray(items) || items.length === 0) {
    return { error: 'Se requiere al menos un producto' }
  }

  // Validate each item has required fields.
  // Accepts either a product item (with productId), a custom line item
  // (no productId, but must have name + unitPrice — e.g. "Otro importe"),
  // or a promotion line (promotionRef).
  for (const item of items) {
    if (item?.isCortesia !== undefined && typeof item.isCortesia !== 'boolean') {
      return { error: 'isCortesia debe ser true o false' }
    }
    if (item?.isCortesia === true) {
      if (typeof item.cortesiaReason !== 'string' || !item.cortesiaReason.trim()) {
        return { error: 'La razón de cortesía es requerida.' }
      }
      if (item.discountId) return { error: 'Un producto no puede tener cortesía y descuento al mismo tiempo.' }
      if (item.promotionRef) return { error: 'Una promoción no puede darse de cortesía al crear la cuenta' }
    }
    // Una línea de promoción no trae productId ni precio: trae QUÉ promoción
    // tocó el cajero y QUÉ eligió la persona (el cliente NUNCA manda precios
    // de promoción — el server resuelve sus líneas), así que las reglas de
    // abajo —quantity, productId o (name + unitPrice)— no le aplican.
    //
    // 🔴 El criterio es el MISMO que el del servicio y el de la ruta: basta
    // que `promotionRef` venga. Y si viene, su FORMA se valida aquí, en la
    // frontera — un promotionRef a medias que pasara de largo entraría al
    // motor con ids undefined y reventaría como 500 DESPUÉS de crear la
    // orden, en vez de decirle al POS qué mandó mal.
    if (item?.promotionRef) {
      const ref = item.promotionRef
      const formaValida =
        typeof ref.promotionId === 'string' &&
        ref.promotionId.length > 0 &&
        typeof ref.promotionInstanceId === 'string' &&
        ref.promotionInstanceId.length > 0 &&
        Array.isArray(ref.selections)
      if (!formaValida) {
        return { error: 'promotionRef requiere promotionId, promotionInstanceId y selections' }
      }
      // 🔴 Una línea es promoción O producto, nunca las dos. El servicio manda
      // al motor todo lo que traiga promotionRef, así que un item mixto
      // perdería su producto EN SILENCIO: se cobraría el combo y no la
      // hamburguesa que el cajero también capturó. Es subcobro, así que se
      // rechaza en vez de adivinar cuál de los dos quiso decir.
      const traeLineaNormal =
        (typeof item.productId === 'string' && item.productId.length > 0) ||
        (typeof item.name === 'string' && item.name.length > 0) ||
        typeof item.unitPrice === 'number'
      if (traeLineaNormal) {
        return { error: 'Un renglón no puede ser producto y promoción a la vez: manda la promoción en su propio renglón' }
      }
      // 🔴 El motor cobra UNA instancia por `promotionRef` y la cantidad se
      // ignora: 3 combos entraban al ticket como 1 — subcobro de 2/3 del
      // valor. El contrato es una instancia por combo. Se tolera `quantity: 1`
      // porque es lo que emite un carrito normal (su modelo de línea trae
      // quantity=1 por default) y no cambia un centavo.
      if (item.quantity != null && item.quantity !== 1) {
        return { error: 'Una promoción no lleva cantidad: manda una línea por combo, cada una con su propio promotionInstanceId' }
      }
      continue
    }
    if (!item.quantity || item.quantity < 1) {
      return { error: 'Cada item requiere quantity >= 1' }
    }
    const hasProductId = typeof item.productId === 'string' && item.productId.length > 0
    const hasCustomFields = typeof item.name === 'string' && item.name.length > 0 && typeof item.unitPrice === 'number'
    if (!hasProductId && !hasCustomFields) {
      return { error: 'Cada item requiere productId o (name + unitPrice)' }
    }
    // 🔴 Un «Otro importe» negativo bajaba la venta sin el permiso de descuentos
    // (falda $500 + «Otro importe» −$300 = $200). Igual que la terminal (tpv.schema.ts).
    if (!hasProductId && item.unitPrice < 0) {
      return { error: 'El precio de un «Otro importe» no puede ser negativo' }
    }
    if (item.discountId != null && typeof item.discountId !== 'string') {
      return { error: 'discountId debe ser un string' }
    }
  }

  if (orderDiscountId != null && (typeof orderDiscountId !== 'string' || orderDiscountId.length === 0)) {
    return { error: 'orderDiscountId debe ser el id de un descuento' }
  }

  if (couponCode != null && (typeof couponCode !== 'string' || couponCode.trim().length < 3 || couponCode.trim().length > 30)) {
    return { error: 'couponCode debe ser un código de 3 a 30 caracteres' }
  }
  if (couponCode != null && orderDiscountId != null) {
    return { error: 'Una venta no puede llevar cupón y descuento de catálogo a la vez' }
  }
  const delCliente = descuentoDelClienteDelCuerpo(body)
  if ('error' in delCliente) return delCliente
  // D4: la etiqueta del descuento de cuenta del catálogo que viaja como importe (`discount`). Sólo dispara la revisión de su aprobación.
  const { descuentoDeCatalogoId } = body
  if (
    descuentoDeCatalogoId != null &&
    (typeof descuentoDeCatalogoId !== 'string' || !descuentoDeCatalogoId || descuentoDeCatalogoId.length > 64)
  ) {
    return { error: 'descuentoDeCatalogoId debe ser el id de un descuento' }
  }
  // D5 (Codex r1 #3): el premio cambia el total después de crear la cuenta y la caja ajusta sólo su parte; con un cupón que el servidor
  // recalcula, lo cobrado podía no ser la cuenta. Hasta resolverlo junto, no se combinan.
  if (couponCode != null && typeof stampRewardId === 'string') {
    return { error: 'Un cupón y un premio de sellos no se combinan en la misma venta. Quita uno de los dos.' }
  }

  // 🔴 Propina NEGATIVA = descuento disfrazado. El servicio suma la propina al
  // total SIN clamp (`tipDecimal = tip/100`), así que un tip de -500 rebajaba
  // el total en silencio. El descuento sí se clampa (`max(0, discount)`); la
  // propina debe recibir el mismo trato en la frontera. La ruta /fast ya lo
  // valida por Zod (`tip: min(0)`, tpv.schema.ts) — estos dos endpoints eran
  // los únicos sin la regla. Medido en full-testingv2 2026-08-09: tip -500
  // aceptado con 200 dejó la orden inconciliable (paidAmount ≠ suma de pagos).
  if (opciones.conPropinaDeOrden && tip !== undefined && (typeof tip !== 'number' || !Number.isFinite(tip) || tip < 0)) {
    return { error: 'tip no puede ser negativo (en centavos)' }
  }

  // Use authenticated user's ID if staffId not provided
  const effectiveStaffId = staffId || opciones.usuario

  if (!effectiveStaffId) {
    return { error: 'staffId es requerido' }
  }

  if (typeof stampRewardId === 'string' && stampRewardAware !== true) {
    // Nada se ignora en silencio: si esto aparece, hay una caja vieja ofreciendo premios.
    logger.warn('Premio de cartilla ignorado: la caja no declara que lo descuenta (versión vieja)', {
      venueId: opciones.venueId,
      stampRewardId,
    })
  }

  return {
    input: {
      items,
      staffId: effectiveStaffId,
      orderType: orderType || 'TAKEOUT',
      source: source || 'AVOQADO_IOS',
      tableId,
      customerId,
      customerName,
      customerPhone,
      specialRequests,
      discount: typeof discount === 'number' ? discount : 0,
      // Descuento de catálogo de la cuenta (como `/tpv/with-items`); validado arriba.
      orderDiscountId: typeof orderDiscountId === 'string' ? orderDiscountId : null,
      // Encargo f998c8: el motivo del descuento de la cuenta. Opcional y nunca rechaza (el servicio lo recorta); una app vieja no lo manda.
      ...(typeof body.orderDiscountReason === 'string' ? { orderDiscountReason: body.orderDiscountReason } : {}),
      ...(typeof body.orderDiscountReasonComment === 'string' ? { orderDiscountReasonComment: body.orderDiscountReasonComment } : {}),
      // D5: validado arriba; el servicio lo revalida y calcula en línea.
      couponCode: typeof couponCode === 'string' ? couponCode.trim() : null,
      ...(typeof descuentoDeCatalogoId === 'string' ? { descuentoDeCatalogoId } : {}),
      // Descuento del cliente (fase 2): la etiqueta de `discount`, validada arriba. La autorización la decide la sesión (el guard)
      // o el PIN del cuerpo; el marcador del permiso propio nunca sale del cuerpo (`autoridadDeLaVenta`). Sin ellos, el input de hoy.
      ...(delCliente.valor ? { descuentoDelCliente: delCliente.valor } : {}),
      ...(typeof body.autorizacionDelDescuento === 'string' && body.autorizacionDelDescuento.trim()
        ? { autorizacionDelDescuento: body.autorizacionDelDescuento.trim() }
        : {}),
      // D21: el carrito que pidió el PIN del descuento de cuenta y el subtotal bruto que vio la caja (centavos). Opcionales: sólo las
      // cajas nuevas los mandan, y sólo los lee el juicio de su llave atada; uno mal formado se ignora (la llave no cuadrará).
      ...(typeof body.ventaDelDescuento === 'string' && /^[A-Za-z0-9-]{8,64}$/.test(body.ventaDelDescuento)
        ? { ventaDelDescuento: body.ventaDelDescuento }
        : {}),
      ...(typeof body.subtotal === 'number' && Number.isSafeInteger(body.subtotal) && body.subtotal >= 0
        ? { subtotalDeLaCaja: body.subtotal }
        : {}),
      tip: opciones.conPropinaDeOrden && typeof tip === 'number' ? tip : 0,
      note,
      splitType,
      reservationId: typeof reservationId === 'string' ? reservationId : null,
      // hz:539f3754:D1: con cuántas personas se armó el carrito de la cita. Sólo un entero válido; si no, no se revisa (como una app vieja).
      personasDeLaCita:
        Number.isInteger(personasDeLaCita) && (personasDeLaCita as number) > 0 && (personasDeLaCita as number) < 10000
          ? (personasDeLaCita as number)
          : null,
      externalId: typeof externalId === 'string' ? externalId : null,
      // «Pagar después» (fiado) como Toast: el POS manda `PAY_LATER` sólo desde su botón «Pagar después»; un cobro normal
      // manda su método (CARD, CASH…) y, si falla, la cuenta NO es deuda del cliente. Sin método: null, la regla de antes.
      payLater: payLaterDesdeMetodoDePago(paymentMethod),
      // 🔴 Premio de cartilla a aplicar EN LA CREACIÓN — pero SÓLO para una caja que
      // declara `stampRewardAware: true`, o sea, que resta el premio de lo que cobra.
      // Hasta Android 2.19.1 / iOS 1.12.0 la caja mandaba el premio y cobraba el precio
      // completo: se quemaba el premio y el cliente pagaba de más. A esas versiones se
      // les ignora: cobran completo, pero el premio no se gasta.
      stampRewardId: typeof stampRewardId === 'string' && stampRewardAware === true ? stampRewardId : null,
      // Cuánto descontó la caja al cobrar (centavos): si el servidor no lo confirma igual, queda rastro.
      // Codex r1 #2: un negativo no es un importe confirmado; llega como ausente (un combo con saldo lo rechaza con «un solo pago»).
      stampRewardExpectedDiscount:
        typeof stampRewardExpectedDiscount === 'number' && Number.isFinite(stampRewardExpectedDiscount) && stampRewardExpectedDiscount >= 0
          ? stampRewardExpectedDiscount
          : null,
      // D7 B (hz:ca384958:D7): el total que vio el cliente (centavos, sin propina). Con premio, el SERVIDOR revisa antes de crear.
      stampRewardExpectedTotal:
        Number.isInteger(stampRewardExpectedTotal) && stampRewardExpectedTotal >= 0 ? (stampRewardExpectedTotal as number) : null,
      // Tarjeta de sellos fase 1: la caja nueva estima el premio con su PARTE; sin la marca, el canje calcula como hoy. Sólo el `true`.
      stampRewardPartsAware: stampRewardPartsAware === true,
      // S4: la caja sabe canjear un combo (sólo el `true`), la generación que escaneó, el método del momento y su efectivo.
      ...(stampRewardComboAware === true ? { stampRewardComboAware: true } : {}),
      ...(typeof stampRewardVersion === 'string' && stampRewardVersion !== '' ? { stampRewardVersion } : {}),
      metodoDePago: metodoNormalizado(paymentMethod),
      ...(efectivoDelCombo.valor ? { stampRewardCash: efectivoDelCombo.valor } : {}),
      // S5: la elección «Usar sin …», sólo cuando viene (la huella de un cuerpo viejo no cambia).
      ...(partesSinUsar !== undefined ? { stampRewardSkipParts: partesSinUsar } : {}),
      // «Se cobra el precio que vio el cliente»: la cola sin red («la venta ya ocurrió») nunca recibe el 409 de precio
      // cambiado. Sólo el `true` literal cuenta. La hora de captura la interpreta el servicio; los campos de línea, también.
      isOfflineReplay: isOfflineReplay === true,
      // hz:e0b12f00:D2: «esta app pide el PIN de gerente antes de mandar un descuento de cuenta que regala». Sólo el `true` literal.
      cortesiaDeCuentaConPin: cortesiaDeCuentaConPin === true,
      createdAtLocal: typeof createdAtLocal === 'number' || typeof createdAtLocal === 'string' ? createdAtLocal : null,
      // «Cobrar sin red» (D4): el turno en que se vendió, sólo en un replay de la cola. Sólo puede dejar la orden sin turno.
      shiftIdDeLaVenta: turnoDeLaVenta.turno,
      // S3: la caja que el POS tenía abierta al vender, sólo en un replay de la cola. El servicio la convierte en el turno de la venta.
      cashDrawerSessionId: cajaDeLaVenta.caja,
    },
  }
}

/**
 * Lo que la venta de mostrador toma de la SESIÓN, nunca del cuerpo. Lo comparten `createOrder` y `pay-new-order` (una venta
 * pagada con saldo también nace con cortesías o descuentos de catálogo): la autoridad de cortesía (S9) y la terminal del token
 * (S6). Va después de `leerVentaDeMostrador`, así el 400 de un cuerpo inválido sigue saliendo antes que el 403.
 */
export async function autoridadDeLaVenta(
  req: Request,
  venta: orderMobileService.CreateOrderInput,
): Promise<
  Pick<
    orderMobileService.CreateOrderInput,
    'canCompItems' | 'performedBy' | 'sesionStaffId' | 'terminalSerialNumber' | 'descuentoConPermisoPropio' | 'aprobacionDelDescuento'
  >
> {
  const hasCortesias = venta.items.some(item => item.isCortesia === true)
  // El catálogo puede pasar de FIXED a COMP después del middleware. Transportar autoridad incluso si la prelectura no vio COMP;
  // el escritor decide si la necesita sobre la fila que realmente calcula. Nunca tomarla del vendedor ni del body.
  // hz:e0b12f00:D2: también el descuento de cuenta libre (puede dejar los productos en $0; sólo el servicio lo sabe).
  const needsCompAuthority =
    hasCortesias ||
    !!venta.orderDiscountId ||
    !!venta.couponCode ||
    venta.items.some(item => !!item.discountId) ||
    traeDescuentoDeCuentaLibre(venta)
  const canCompItems = needsCompAuthority && (tieneCortesiaAutorizada(req) || (await tienePermisoEnVenue(req, 'orders:comp')))
  if (hasCortesias && !canCompItems) throw new ForbiddenError('No tienes permiso para dar cortesías')
  return {
    ...(needsCompAuthority ? { canCompItems, performedBy: req.authContext?.userId } : {}),
    // Encargo 1afe04 (Codex r1 #1): el «Ajuste de precio» guarda la SESIÓN que lo aplicó y, con su permiso, como quien lo aprobó;
    // sin otro descuento nadie más pasaba `performedBy` (la fila se quedaba con el vendedor elegido y sin aprobador).
    ...(!needsCompAuthority && traeAjusteDePrecio(venta.items) ? { performedBy: req.authContext?.userId } : {}),
    // D4: la aprobación de un % o fijo con «Requiere aprobación», sólo si la comprobó el guard de ESTE request (PIN o permiso propio).
    ...(aprobacionDelDescuento(req) ? { aprobacionDelDescuento: aprobacionDelDescuento(req) } : {}),
    // S6: la terminal que vende, del TOKEN (nunca del body): orden con su `terminalId` y fuente `TPV`.
    terminalSerialNumber: req.authContext?.terminalSerialNumber ?? null,
    // D13: la sesión del TOKEN; una venta de la cola con un vendedor dado de baja queda a su nombre.
    sesionStaffId: req.authContext?.userId,
  }
}

/** D6 · B: la venta puede aplicar algo que pide `discounts:apply` (descuento de cuenta o promoción): vale la pena mirar el permiso. */
export const puedePedirDescuentoDeCuenta = (venta: orderMobileService.CreateOrderInput): boolean =>
  !!venta.orderDiscountId || (venta.discount ?? 0) > 0 || venta.items.some(item => !!item.promotionRef)

/**
 * D6 · B: lo que el escritor recibe para juzgar el descuento de cuenta: el permiso propio de la SESIÓN (también lo lee el descuento
 * del cliente) y el gerente de un PIN por encabezado. El PIN del cuerpo lo valida y lo gasta el escritor.
 */
export const credencialDelDescuentoDeCuenta = (
  req: Request,
  cuenta: DescuentoDeCuentaDelRequest,
): Pick<orderMobileService.CreateOrderInput, 'descuentoConPermisoPropio' | 'descuentoDeCuentaAutorizadoPor'> => ({
  descuentoConPermisoPropio: cuenta.conPermisoPropio === true || tieneDescuentoConPermisoPropio(req),
  ...(cuenta.autorizadoPor ? { descuentoDeCuentaAutorizadoPor: cuenta.autorizadoPor } : {}),
})

/** hz:e0b12f00:D2: `discount` libre (sin catálogo ni cupón validado en línea), como `traeDescuentoManual` del middleware. */
function traeDescuentoDeCuentaLibre(venta: orderMobileService.CreateOrderInput): boolean {
  return (venta.discount ?? 0) > 0 && !venta.orderDiscountId && !(venta.couponCode && venta.isOfflineReplay !== true)
}

/**
 * Create order with items
 * AUTHENTICATED endpoint - requires valid JWT
 *
 * Creates an order with products/items. Returns the orderId which
 * should be sent to the TPV via BLE for payment processing.
 *
 * @route POST /api/v1/mobile/venues/:venueId/orders
 */
export const createOrder = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { venueId } = req.params
    // D652 (founder, 13-nov: «1, por cobrar»): la TPV 2.14.0–2.16.1 sube su «Cobrar» sin red con cupón como `orderDiscountId: ""`
    // (no sabe qué cupón fue). Sólo de la cola de una TERMINAL (token + `isOfflineReplay` literal) que COBRÓ algo (`total` en centavos
    // > 0) entra sin descuento identificado: la venta ya ocurrió. Sin versión: una TPV ya actualizada reintenta el MISMO cuerpo. Una
    // sesión del POS, una venta en línea o una en $0 (Codex r1 #1: su cobro de $0 no cabe en una cuenta que debe): el 400 de hoy.
    const cuponSinIdentificar =
      req.body?.orderDiscountId === '' &&
      req.body?.isOfflineReplay === true &&
      !!req.authContext?.terminalSerialNumber &&
      Number.isInteger(req.body?.total) &&
      req.body.total > 0
    const cuerpo = cuponSinIdentificar ? { ...req.body, orderDiscountId: null } : req.body
    const venta = leerVentaDeMostrador(cuerpo, { conPropinaDeOrden: true, venueId, usuario: req.authContext?.userId })
    if ('error' in venta) {
      return res.status(400).json({
        success: false,
        message: venta.error,
      })
    }

    const autoridad = await autoridadDeLaVenta(req, venta.input)
    // hz:e0b12f00:D2: si el descuento de cuenta deja los productos en $0 sin permiso, el servicio lo dice y aquí se pide `orders:comp`
    // (consume el `X-Permission-Override` o contesta el 403 canónico con `overridable`) y la venta se vuelve a crear entera.
    // D6 · B: lo mismo con `discounts:apply` del descuento de cuenta, que juzga el escritor (`conPermisoDelDescuentoDeCuenta`).
    const order = await conCortesiaSiRegala(req, res, async cortesia =>
      conPermisoDelDescuentoDeCuenta(req, res, puedePedirDescuentoDeCuenta(venta.input), async cuenta =>
        orderMobileService.createOrderWithItems(venueId, {
          ...venta.input,
          ...autoridad,
          ...credencialDelDescuentoDeCuenta(req, cuenta),
          // D2 · B: la TPV ≤ 2.16.1 truncó el % de catálogo; su venta sin red se registra como lo cobró. Sólo con el token de una
          // TERMINAL (Codex r2 #1: una sesión del POS no puede pedir la excepción con encabezados o cuerpo armados).
          ...(req.authContext?.terminalSerialNumber
            ? {
                ventaDeTerminal: {
                  truncaPorVersion: esTpvQueTruncaElDescuento(req.headers),
                  totalCents: Number.isInteger(req.body?.total) ? (req.body.total as number) : null,
                },
              }
            : {}),
          // D652: lo que cobró la terminal (centavos), para decir cuánto quedó debiendo.
          ...(cuponSinIdentificar ? { cuponSinIdentificar: { totalCents: req.body.total as number } } : {}),
          ...(cortesia ? { canCompItems: true, performedBy: req.authContext?.userId } : {}),
          // El gerente del PIN o la membresía de QUIEN COBRA (nunca el vendedor elegido), sólo si hay descuento de cuenta libre.
          regaloAutorizadoPor:
            cortesia?.porPin ??
            ((autoridad.canCompItems || cortesia) && traeDescuentoDeCuentaLibre(venta.input)
              ? await membresiaDeQuienLlama(venueId, req.authContext?.userId)
              : undefined),
        }),
      ),
    )
    if (!order) return

    res.status(201).json({
      success: true,
      order,
    })
  } catch (error) {
    logger.error('Error in createOrder controller:', error)
    next(error)
  }
}

/**
 * S1 del rumbo A (hz:ca384958:D3): qué regala el premio combo en esta venta nueva, con el MISMO cuerpo del alta. No crea nada ni gasta
 * ningún PIN: el SERVIDOR hace el alta y la deshace. 200 con la cotización; un «no» del canje sale como `aplica:false`.
 *
 * @route POST /api/v1/mobile/venues/:venueId/orders/stamp-reward-quote
 */
export const quoteStampReward = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { venueId } = req.params
    const venta = leerVentaDeMostrador(req.body, { conPropinaDeOrden: true, venueId, usuario: req.authContext?.userId })
    if ('error' in venta) {
      return res.status(400).json({ success: false, message: venta.error })
    }
    const quote = await orderMobileService.cotizarComboEnVentaNueva(venueId, {
      ...venta.input,
      // Como `autoridadDeLaVenta`: la terminal y la sesión del TOKEN, nunca del cuerpo. El permiso propio de descuentos, el real (S2c).
      terminalSerialNumber: req.authContext?.terminalSerialNumber ?? null,
      sesionStaffId: req.authContext?.userId,
      performedBy: req.authContext?.userId,
      descuentoConPermisoPropio: await tienePermisoEnVenue(req, 'discounts:apply'),
    })
    res.status(200).json({ success: true, quote })
  } catch (error) {
    next(error)
  }
}

/**
 * hz:62375354:D2: antes de recibir el dinero, ¿la cita del carrito todavía se puede cobrar? 200 siempre que se pudo revisar:
 * `{ chargeable: true }` o `{ chargeable: false, code, message }`, con el código y el texto con que la venta se rechazaría.
 *
 * @route GET /api/v1/mobile/venues/:venueId/orders/reservation-check/:reservationId
 */
export const revisarCitaAntesDeCobrar = async (req: Request, res: Response, next: NextFunction) => {
  try {
    // hz:539f3754:D1: las apps nuevas mandan con cuántas personas armaron el carrito y cuántos lugares trae; un dato raro se ignora.
    const entero = (v: unknown) => (typeof v === 'string' && /^\d{1,4}$/.test(v) ? Number(v) : null)
    const personas = entero(req.query.personas)
    const lugares = entero(req.query.lugares)
    const carrito = personas != null && lugares != null ? { personas, lugares } : undefined
    const rechazo = await orderMobileService.rechazoDeCobrarLaCita(req.params.venueId, req.params.reservationId, carrito)
    res.status(200).json({ success: true, chargeable: !rechazo, ...rechazo })
  } catch (error) {
    next(error)
  }
}

/**
 * D9: «cerrar la llave» de una «Pagar después» que el SERVIDOR rechazó al reenviarse. 200 `{ released: true }` si la cuenta no
 * existe (y ya no podrá crearse), o `{ released: false, order }` si existe. Ver `services/mobile/pagarDespuesLlave.ts`.
 *
 * @route POST /api/v1/mobile/venues/:venueId/orders/by-external-id/:externalId/release
 */
export const releaseOrderKey = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { venueId, externalId } = req.params
    const resultado = await liberarLlaveDePagarDespues(venueId, externalId, req.authContext?.userId ?? null)
    res.status(200).json({ success: true, ...resultado })
  } catch (error) {
    logger.error('Error in releaseOrderKey controller:', error)
    next(error)
  }
}

/**
 * Get order details
 * AUTHENTICATED endpoint - requires valid JWT
 *
 * @route GET /api/v1/mobile/venues/:venueId/orders/:orderId
 */
export const getOrder = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { venueId, orderId } = req.params

    const order = await orderMobileService.getOrder(venueId, orderId)

    res.status(200).json({
      success: true,
      order,
    })
  } catch (error) {
    logger.error('Error in getOrder controller:', error)
    next(error)
  }
}

/**
 * 🔴 H1 — la cola de cobros de Android ≤ 2.23 (y de su app de Windows, el mismo código: `x-device-platform: ANDROID`,
 * `x-app-version` «2.23.0-escritorio») reenvía el TOTAL de la cuenta aunque el aparato sólo cobró su parte del split
 * (`queueCashPayment(orderRequest = buildOrderRequest(cart))` ⇒ `amountCents = total − propina`; arreglado en avoqado-android
 * `8c21d450`, que entra en `v2.24.0-64` y `tienda-windows/v2.24.0`). Antes de S1/S2 el recorte al saldo lo tapaba por accidente;
 * con S1/S2 se registrarían $100 por $50 cobrados y el cajero firmaría un faltante falso. Para ESA cola, `payCashOrder` se porta
 * como antes (`colaConDefectoH1`). Una versión ilegible de Android cuenta como vieja. El intent `PAY_CASH` de esas versiones sí
 * manda la parte correcta: no pasa por aquí.
 *
 * Se puede QUITAR cuando no quede flota ≤ 2.23 (POS_ANDROID con latido en los últimos 30 días; medido el 17-oct-2026: 10 aparatos
 * en 7 negocios con 2.22.2–2.23.0).
 */
export function esColaConDefectoH1(plataforma: unknown, version: unknown): boolean {
  if (typeof plataforma !== 'string' || plataforma.trim().toUpperCase() !== 'ANDROID') return false
  return !versionAlMenos(typeof version === 'string' ? version : null, '2.24.0')
}

/**
 * Pay order with cash
 * AUTHENTICATED endpoint - requires valid JWT
 *
 * Records a cash payment for an order. No TPV terminal involved.
 * Payment goes directly to backend.
 *
 * @route POST /api/v1/mobile/venues/:venueId/orders/:orderId/pay
 */
export const payCash = async (req: Request, res: Response, next: NextFunction) => {
  // D93: cuándo ENTRÓ la petición, antes de cualquier espera: la cota de 24 h de la hora del aparato (`Payment.clientCreatedAt`).
  const llegada = new Date()
  try {
    const { venueId, orderId } = req.params
    const { amount, tip, staffId, idempotencyKey, method, externalSource, tenderTypeId, tenderRevision } = req.body
    const turnoDeLaVenta = turnoDeLaVentaDelCuerpo(req.body)
    if (!turnoDeLaVenta.valido) {
      return res.status(400).json({ success: false, message: TURNO_DE_LA_VENTA_INVALIDO })
    }
    const cajaDeLaVenta = cajaDeLaVentaDelCuerpo(req.body, true)
    if (!cajaDeLaVenta.valido) {
      return res.status(400).json({ success: false, message: CAJA_DE_LA_VENTA_INVALIDA })
    }

    // Métodos que el POS puede registrar a mano. NO incluye los que Avoqado
    // procesa de verdad (DIGITAL_WALLET, CRYPTOCURRENCY): esos los escribe el
    // flujo del procesador, y dejar que un cliente los declare aquí
    // inventaría ingresos procesados que nunca pasaron por nosotros.
    // 🔴 XOR: o un método fijo de siempre, o un tender del catálogo — nunca los dos.
    // Mandar ambos deja al server eligiendo cuál gana, que es justo la ambigüedad que
    // la auditoría marcó como P0. Mejor un 400 explícito que una precedencia silenciosa.
    if (tenderTypeId !== undefined && method !== undefined) {
      return res.status(400).json({
        success: false,
        message: 'Manda `method` o `tenderTypeId`, no ambos.',
      })
    }
    if (tenderTypeId !== undefined && typeof tenderRevision !== 'number') {
      return res.status(400).json({
        success: false,
        message: '`tenderRevision` es requerido junto con `tenderTypeId`.',
      })
    }

    const MANUAL_METHODS = ['CASH', 'CREDIT_CARD', 'DEBIT_CARD', 'BANK_TRANSFER', 'OTHER'] as const
    if (method !== undefined && !MANUAL_METHODS.includes(method)) {
      return res.status(400).json({
        success: false,
        message: `method inválido. Permitidos: ${MANUAL_METHODS.join(', ')}`,
      })
    }

    // Validate required fields
    //
    // 🔴 `amount === 0` SÍ es válido, y es el único caso nuevo: una cuenta
    // cortesiada al 100% (o con un descuento que se come el total) vale $0 y
    // tiene que poder CERRARSE. Antes se rechazaba junto con los negativos, y
    // esas cuentas se quedaban abiertas para siempre: `compWholeOrder` deja los
    // artículos en 0 pero nunca marca la orden como pagada, y este endpoint era
    // la única salida. Medido: ORD-1785877370147 llevaba 5 días abierta en $0.
    //
    // Quien decide si el 0 es legítimo es el SERVICIO, comparando contra el
    // saldo real de la orden — aquí sólo se deja pasar el tipo.
    if (typeof amount !== 'number' || !Number.isFinite(amount) || amount < 0) {
      return res.status(400).json({
        success: false,
        message: 'amount es requerido y no puede ser negativo (en centavos)',
      })
    }

    // 🔴 Propina NEGATIVA = descuento disfrazado (y peor: inconciliable).
    // payCashOrder suma `previousTips + tip/100` al total sin clamp: un tip de
    // -500 con 200 dejó una orden PAID con total mutado 45→40 y
    // `paidAmount (40) ≠ suma de pagos (45)` — medido en full-testingv2
    // 2026-08-09, la consulta de integridad subió 947→948 con UNA orden.
    // /fast ya lo rechaza por Zod; este endpoint era el único agujero de pago.
    if (tip !== undefined && (typeof tip !== 'number' || !Number.isFinite(tip) || tip < 0)) {
      return res.status(400).json({
        success: false,
        message: 'tip no puede ser negativo (en centavos)',
      })
    }

    // Redondeo de efectivo (opcional): la forma aquí; si corresponde al cobro lo decide el servicio (`esRedondeoValido`).
    const { cashRoundingCents, cashRoundingMode } = req.body
    if (cashRoundingCents != null && !esAjusteConForma(cashRoundingCents)) {
      return res.status(400).json({ success: false, message: 'El redondeo debe ser un número entero de centavos, de −49 a 49.' })
    }
    if (cashRoundingMode != null && !esModoDeRedondeo(cashRoundingMode)) {
      return res.status(400).json({ success: false, message: 'Modo de redondeo inválido.' })
    }
    if (!importesEnterosConAjuste(amount, tip, cashRoundingCents)) {
      return res.status(400).json({ success: false, message: MENSAJE_IMPORTES_CON_FRACCION })
    }

    // hz:52819893:D3: lo que faltaba según la caja que armó el cobro (pago mixto de Mesas). Mal formado se IGNORA con aviso: un dato
    // de protección nunca impide cobrar (como en `terminal-payment`). Las apps publicadas no lo mandan.
    const { expectedRemainingCents } = req.body
    const faltabaEnLaCaja =
      Number.isSafeInteger(expectedRemainingCents) && expectedRemainingCents >= 0 ? (expectedRemainingCents as number) : undefined
    if (expectedRemainingCents != null && faltabaEnLaCaja === undefined) {
      logger.warn('payCash: expectedRemainingCents inválido; se ignora y el cobro sigue', { venueId, orderId })
    }

    // Use authenticated user's staff ID if not provided
    const effectiveStaffId = staffId || req.authContext?.userId

    const result = await orderMobileService.payCashOrder(venueId, orderId, {
      amount,
      tip: tip || 0,
      staffId: effectiveStaffId,
      // D13: la sesión del token (nunca del cuerpo): con un vendedor dado de baja, el cobro de la cola queda a su nombre.
      sesionStaffId: req.authContext?.userId,
      // 🛡️ Antes se descartaba: los clientes SIEMPRE la mandan y su cola offline
      // espera un 409-duplicado para marcar el pago como sincronizado.
      idempotencyKey: typeof idempotencyKey === 'string' ? idempotencyKey : undefined,
      // Opcionales y ADITIVOS: sin ellos el cobro sigue siendo efectivo, así
      // que las versiones viejas de la app no cambian de comportamiento.
      method,
      externalSource: typeof externalSource === 'string' ? externalSource : undefined,
      tenderTypeId: typeof tenderTypeId === 'string' ? tenderTypeId : undefined,
      tenderRevision: typeof tenderRevision === 'number' ? tenderRevision : undefined,
      cashRoundingCents: cashRoundingCents ?? undefined,
      cashRoundingMode: cashRoundingMode ?? undefined,
      // 🔴 "Esta venta YA OCURRIÓ y viene de mi cola." Sólo lo manda la cola de
      // reintentos del POS. Con un tipo del catálogo se honra la revisión que el cajero
      // tenía enfrente al cobrar: si el negocio le subió la comisión el martes, las
      // ventas del lunes que no habían sincronizado NO pueden quedar atoradas para
      // siempre. Un desenlace ya ocurrido es un hecho, no se re-litiga.
      isOfflineReplay: req.body.isOfflineReplay === true,
      colaConDefectoH1:
        req.body.isOfflineReplay === true && esColaConDefectoH1(req.headers?.['x-device-platform'], req.headers?.['x-app-version']),
      // R2-6: la propiedad de mesa dejó pasar dinero ya capturado sobre una mesa ajena (`checkTableOwnership`, ruta de cobro).
      mesaAjena: res.locals?.mesaAjena,
      // R5-1: la propiedad de mesa sólo autorizó RECUPERAR el pago de esta llave (`checkTableOwnership`, ruta de cobro).
      soloRecuperarPago: res.locals?.soloRecuperarPago,
      // R6-3: la propiedad de mesa estaba encendida; el cobro la vuelve a revisar bajo el candado (`checkTableOwnership`, ruta de cobro).
      propiedadDeMesa: res.locals?.propiedadDeMesa,
      // «Cobrar sin red» (D4): el turno en que se vendió, sólo en un replay de la cola. Sólo puede dejar el pago sin turno.
      shiftIdDeLaVenta: turnoDeLaVenta.turno ?? undefined,
      // S3: la caja que el POS tenía abierta al cobrar (en un replay de la cola y, desde vc-r7 #2, también en línea).
      cashDrawerSessionId: cajaDeLaVenta.caja ?? undefined,
      // S6: la hora en que se cobró (sólo cuenta en un replay) y la terminal del TOKEN: pago de terminal y comanda tardía.
      createdAtLocal:
        typeof req.body.createdAtLocal === 'number' || typeof req.body.createdAtLocal === 'string' ? req.body.createdAtLocal : null,
      llegada,
      // Reloj monótono del aparato (ms desde la venta); sólo número: el servicio decide si es válido.
      edadDeLaVentaMs: typeof req.body.edadDeLaVentaMs === 'number' ? req.body.edadDeLaVentaMs : undefined,
      terminalSerialNumber: req.authContext?.terminalSerialNumber ?? null,
      // D1 «fotocopia del ticket»: los renglones que imprimió este cobro, opcional. El servicio la guarda sólo si cuadra con lo cobrado.
      lineasDelTicket: req.body.lineasDelTicket,
      expectedRemainingCents: faltabaEnLaCaja,
    })

    res.status(200).json({
      success: true,
      payment: result,
    })
  } catch (error) {
    // R5-1: el MISMO 403 que responde `checkTableOwnership` a una mesa ajena (el pago que sólo podía recuperarse ya no está).
    // R6-3: también cuando la cuenta resultó ajena hasta la relectura bajo el candado.
    if (error instanceof MesaAjenaSoloRecuperacion) {
      logger.info(`payCash: mesa ajena — el pago de la llave ya no existe; no se crea otro (${(error as Error).message})`)
      return res.status(403).json(cuerpoMesaAjena(error.dueno))
    }
    // Un rechazo de NEGOCIO (4xx: "ya está pagada", saldo, permisos) no es una falla del server:
    // logueado como `error:` ensuciaba el barrido de errores del log (/full-testing 2026-08-18).
    // El errorHandler ya lo registra con su nivel por status; aquí sólo se marca el 5xx real.
    const status = (error as any)?.statusCode
    if (typeof status === 'number' && status < 500) {
      logger.warn(`payCash rechazado (${status}): ${(error as Error)?.message}`)
    } else {
      logger.error('Error in payCash controller:', error)
    }
    next(error)
  }
}

/**
 * Cancel an unpaid order
 * AUTHENTICATED endpoint - requires valid JWT
 *
 * @route DELETE /api/v1/mobile/venues/:venueId/orders/:orderId
 */
export const cancelOrder = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { venueId, orderId } = req.params
    const { reason } = req.body
    const performedBy = (req as any).authContext?.userId as string | undefined
    // Ola 4: dónde vio la cuenta el POS (`{ tableId }`); el SERVIDOR lo compara bajo el candado (409 ORDER_MOVED). Sin él, como hoy.
    const esperado = esperadoDeAnular(req.body?.esperado)

    const operation = parseHttpOperation(req.body)
    // Permisos 4e-2 (hz:1c2e2347:D7): el PIN atado a la cuenta (`conAutorizacionAtada` ya lo revisó sin gastarlo) lo gasta la cancelación.
    const autorizacion = autorizacionDelRequest(req)
    if (!operation) {
      if (autorizacion) await orderMobileService.cancelOrder(venueId, orderId, reason, performedBy, undefined, esperado, autorizacion)
      else if (esperado) await orderMobileService.cancelOrder(venueId, orderId, reason, performedBy, undefined, esperado)
      else await orderMobileService.cancelOrder(venueId, orderId, reason, performedBy)
      res.status(200).json({ success: true, message: 'Orden cancelada exitosamente' })
      return
    }
    // El recibo de una operación guardada se repite sin pasar por el PIN: las dos cosas juntas no viajan.
    if (req.body?.autorizacion != null)
      throw new BadRequestError(
        'La autorización del gerente no viaja con una operación guardada. Vuelve a cancelar la cuenta.',
        'AUTORIZACION_CON_OPERACION',
      )
    if (!performedBy) throw new UnauthorizedError('Autenticación requerida')
    const parsed = manifestSchema.safeParse({
      action: 'cancelOrder',
      refs: { orderId },
      payload: { reason: reason ?? null, ...(esperado ? { esperado } : {}) },
    })
    if (!parsed.success || parsed.data.action !== 'cancelOrder')
      throw new BadRequestError('Datos de operación inválidos', 'HTTP_OPERATION_INVALID')
    const manifest = parsed.data
    const reply = await executeHttpOperation({ venueId, actorId: performedBy, operation, manifest }, async tx => {
      const result = await orderMobileService.cancelOrderInTransaction(
        tx,
        venueId,
        orderId,
        manifest.payload.reason ?? undefined,
        performedBy,
        undefined,
        esperado ? { esperado } : undefined,
      )
      return {
        response: { status: 200, body: { success: true, message: 'Orden cancelada exitosamente' } },
        affectedRefs: result.affectedRefs,
        cancelEffects: {
          version: 1 as const,
          phase: 'PENDING' as const,
          orderId,
          staffId: performedBy,
          reason: manifest.payload.reason,
          tableIds: result.tables.map(table => table.id),
          valesSoltados: result.valesSoltados ?? null,
          // hz:95925cb6:D1: ya estaba anulada; el barrido sólo avisa la mesa y audita los vales que esta vez sí se soltaron.
          ...(result.yaEstabaCancelada ? { repetida: true as const } : {}),
        },
      }
    })
    return sendHttpOperationReply(res, operation, reply)
  } catch (error) {
    logger.error('Error in cancelOrder controller:', error)
    next(error)
  }
}

/**
 * POST /mobile/venues/:venueId/orders/:orderId/items
 * TABLE_SERVICE (PRO) — add a round of items to an OPEN order (table service).
 * Delegates to the same upsert-with-optimistic-concurrency service the TPV
 * uses: body carries { items: AddOrderItemInput[], version: number } and a
 * stale `version` answers 409 so the client refetches before retrying.
 */
export const addItemsToOrder = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { venueId, orderId } = req.params
    const { items, version } = req.body ?? {}

    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ success: false, message: 'items es requerido y no puede estar vacío' })
    }
    if (typeof version !== 'number') {
      return res.status(400).json({ success: false, message: 'version (número) es requerida para concurrencia optimista' })
    }

    // Mesas mandan RONDAS (deltas): cada Enviar crea sus propias filas (modelo Square). Cada renglón con la llave de su ronda
    // (`sync:<ronda>:<n>`, decisión 1 de D7): las apps ya la mandan, la misma que su reenvío por la cola; otra forma se reemplaza.
    const conLlave = llavesDeLaRonda(items, llaveDeRondaEnLinea(items))
    // Cobros automáticos por comensales: al crecer el subtotal la regla puede empezar a aplicar. Se sincronizan DENTRO de la ronda
    // (D3, Codex r8 #2): si el total final baja con la terminal cobrando, el rechazo llega a quien llamó, no se traga.
    const updatedOrder = await orderTpvService.addItemsToOrder(venueId, orderId, conLlave, version, true, undefined, undefined, {
      sincronizarCargosAutomaticos: true,
      // «Se cobra el precio que vio el cliente»: con red, la venta es ahora (`priceChanges` dice lo que se cobró distinto).
      precioMostrado: { horaDeLaVenta: llegadaDeLaPeticion(), staffId: (req as any).authContext?.userId ?? null },
    })

    return res.status(200).json({
      success: true,
      data: updatedOrder,
      message: `Added ${items.length} item(s) to order`,
    })
  } catch (error) {
    logger.error('Error in addItemsToOrder controller:', error)
    next(error)
  }
}

/**
 * Comp an order item ("Dar de cortesía") with a mandatory reason.
 * @route POST /api/v1/mobile/venues/:venueId/orders/:orderId/items/:itemId/comp
 */
export const compOrderItem = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { venueId, orderId, itemId } = req.params
    const { reason } = req.body
    const staffId = (req as any).authContext?.userId as string | undefined

    const operation = parseHttpOperation(req.body)
    if (!operation) {
      const { compOrderItem: compItem } = await import('../../services/mobile/comp-item.mobile.service')
      const result = await compItem({ venueId, orderId, itemId, reason, staffId })

      return res.json({ success: true, data: result })
    }
    if (!staffId) throw new UnauthorizedError('Autenticación requerida')
    const parsed = manifestSchema.safeParse({ action: 'compItem', refs: { orderId, itemId }, payload: { reason } })
    if (!parsed.success || parsed.data.action !== 'compItem')
      throw new BadRequestError('Datos de operación inválidos', 'HTTP_OPERATION_INVALID')
    const manifest = parsed.data
    const { compOrderItemInTransaction } = await import('../../services/mobile/comp-item.mobile.service')
    const reply = await executeHttpOperation({ venueId, actorId: staffId, operation, manifest }, async tx => {
      const r = await compOrderItemInTransaction(tx, {
        venueId,
        orderId,
        itemId,
        reason: manifest.payload.reason,
        staffId,
        captureBenefits: true,
      })
      const auditData = {
        orderId,
        reason: manifest.payload.reason,
        productName: r.item.productName,
        amount: Number(r.item.total),
        ...(r.recorte.retiradas.length ? { descuentosRetirados: r.recorte.retiradas } : {}),
      }
      if (!r.recorte.benefits) throw new Error('Missing in-transaction benefit capture')
      return {
        audit: auditData,
        response: { status: 200, body: { success: true, data: { itemId, reason: manifest.payload.reason, ...r.totals } } },
        effects: { discountBenefits: r.recorte.benefits },
        affectedRefs: [
          { kind: 'Order', id: orderId },
          { kind: 'OrderItem', id: itemId },
          ...r.recorte.retiradas.map(d => ({ kind: 'OrderDiscount' as const, id: d.id })),
          ...r.recorte.benefits.flatMap(b => [
            ...(b.loyaltyRefund
              ? [
                  { kind: 'Customer' as const, id: b.loyaltyRefund.customerId },
                  { kind: 'LoyaltyTransaction' as const, id: b.loyaltyRefund.transactionId },
                ]
              : []),
            ...(b.stampRefund
              ? [
                  { kind: 'Customer' as const, id: b.stampRefund.customerId },
                  { kind: 'StampReward' as const, id: b.stampRefund.rewardId },
                ]
              : []),
          ]),
        ],
      }
    })
    const auditData = reply.kind === 'TERMINAL' ? (reply.audit as Parameters<typeof logAction>[0]['data'] | undefined) : undefined
    if (reply.kind === 'TERMINAL' && reply.envelope.outcome === 'APPLIED' && reply.appliedNow) {
      avisarQueCambioLaCuenta(venueId, orderId)
      void logAction({ action: 'ORDER_ITEM_COMPED', entity: 'OrderItem', entityId: itemId, staffId, venueId, data: auditData })
    }
    return sendHttpOperationReply(res, operation, reply)
  } catch (error) {
    next(error)
  }
}

/**
 * «Anular producto» (Flautas, 20-nov): quita UN renglón de la cuenta de mesa, aunque ya esté en cocina. Firma la sesión.
 * @route POST /api/v1/mobile/venues/:venueId/orders/:orderId/items/:itemId/void
 */
export const voidOrderItem = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { venueId, orderId, itemId } = req.params
    const actorId = (req as any).authContext?.userId as string | undefined
    if (!actorId) throw new UnauthorizedError('Autenticación requerida')
    const { voidOrderItem: anular } = await import('../../services/mobile/void-item.mobile.service')
    const data = await anular({ venueId, orderId, itemId, reason: req.body.reason, actorId, expectedVersion: req.body.expectedVersion })
    return res.json({ success: true, data })
  } catch (error) {
    next(error)
  }
}

/**
 * hz:ffa5d034:D6: de los renglones de una comanda pendiente, cuáles ya se cancelaron.
 * @route POST /api/v1/mobile/venues/:venueId/comandas/canceladas
 */
export const comandasCanceladas = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { llavesCanceladas } = await import('../../services/mobile/comandaCancelada.mobile.service')
    return res.json({ success: true, data: { canceladas: await llavesCanceladas(req.params.venueId, req.body.llaves) } })
  } catch (error) {
    next(error)
  }
}

/** Las filas que una cortesía de cuenta retiró y los puntos o premios que regresó, para las referencias del recibo HTTP. */
type BeneficioRegresado = {
  loyaltyRefund: { customerId: string; transactionId: string } | null
  stampRefund: { customerId: string; rewardId: string } | null
}
const referenciasDeLoRetirado = (retiradas: Array<{ id: string }>, benefits: BeneficioRegresado[]) => [
  ...retiradas.map(d => ({ kind: 'OrderDiscount' as const, id: d.id })),
  ...benefits.flatMap(b => [
    ...(b.loyaltyRefund
      ? [
          { kind: 'Customer' as const, id: b.loyaltyRefund.customerId },
          { kind: 'LoyaltyTransaction' as const, id: b.loyaltyRefund.transactionId },
        ]
      : []),
    ...(b.stampRefund
      ? [
          { kind: 'Customer' as const, id: b.stampRefund.customerId },
          { kind: 'StampReward' as const, id: b.stampRefund.rewardId },
        ]
      : []),
  ]),
]

/**
 * POST /mobile/venues/:venueId/orders/:orderId/comp
 * TABLE_SERVICE — "Cortesía en la cuenta": comps EVERY line of the open
 * order with one reason. Body: { reason: string }
 */
export const compWholeOrder = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { venueId, orderId } = req.params
    const { reason } = req.body
    const staffId = (req as any).authContext?.userId as string | undefined

    const operation = parseHttpOperation(req.body)
    if (!operation) {
      const { compWholeOrder: compAll } = await import('../../services/mobile/comp-item.mobile.service')
      const result = await compAll({ venueId, orderId, reason, staffId })

      return res.json({ success: true, data: result })
    }
    if (!staffId) throw new UnauthorizedError('Autenticación requerida')
    const parsed = manifestSchema.safeParse({ action: 'compWholeOrder', refs: { orderId }, payload: { reason } })
    if (!parsed.success || parsed.data.action !== 'compWholeOrder')
      throw new BadRequestError('Datos de operación inválidos', 'HTTP_OPERATION_INVALID')
    const manifest = parsed.data
    const { compWholeOrderInTransaction } = await import('../../services/mobile/comp-item.mobile.service')
    const reply = await executeHttpOperation({ venueId, actorId: staffId, operation, manifest }, async tx => {
      const r = await compWholeOrderInTransaction(tx, { venueId, orderId, reason: manifest.payload.reason, staffId, captureBenefits: true })
      const auditData = {
        reason: manifest.payload.reason,
        items: r.items.length,
        amount: r.compedAmount,
        orderNumber: r.order.orderNumber,
        ...(r.recorte.retiradas.length ? { descuentosRetirados: r.recorte.retiradas } : {}),
      }
      if (!r.recorte.benefits) throw new Error('Missing in-transaction benefit capture')
      return {
        audit: auditData,
        response: {
          status: 200,
          body: {
            success: true,
            data: { itemsComped: r.items.length, compedAmount: r.compedAmount, reason: manifest.payload.reason, ...r.totals },
          },
        },
        effects: { discountBenefits: r.recorte.benefits },
        affectedRefs: [
          { kind: 'Order', id: orderId },
          ...r.items.map(x => ({ kind: 'OrderItem' as const, id: x.id })),
          ...referenciasDeLoRetirado(r.recorte.retiradas, r.recorte.benefits),
        ],
      }
    })
    const auditData = reply.kind === 'TERMINAL' ? (reply.audit as Parameters<typeof logAction>[0]['data'] | undefined) : undefined
    if (reply.kind === 'TERMINAL' && reply.envelope.outcome === 'APPLIED' && reply.appliedNow) {
      avisarQueCambioLaCuenta(venueId, orderId)
      void logAction({ action: 'ORDER_COMPED', entity: 'Order', entityId: orderId, staffId, venueId, data: auditData })
    }
    return sendHttpOperationReply(res, operation, reply)
  } catch (error) {
    next(error)
  }
}

/**
 * POST /mobile/venues/:venueId/orders/:orderId/details
 * TABLE_SERVICE — partial update of the check's metadata (never money):
 * Body: { name?, notes?, covers?, customerId? }
 */
export const updateOrderDetails = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { venueId, orderId } = req.params
    const { name, notes, covers, customerId, orderType } = req.body || {}

    const operation = parseHttpOperation(req.body)
    // 🔴 R4-2 (ronda 4 post-QA de sellos tardíos; decisión «A»): cambiar el cliente de una venta COBRADA exige `payments:create`
    // (el servicio decide bajo el candado de la venta). Sólo se resuelve si la petición trae un `customerId` (null = sin cambio).
    const opciones =
      customerId !== undefined && customerId !== null
        ? {
            puedeCambiarClienteEnVentaCobrada: await puedeCambiarClienteEnVentaCobrada(req),
            customerAttribution: await customerAttributionActor(req),
          }
        : {}
    if (!operation) {
      const result = await orderMobileService.updateOrderDetails(venueId, orderId, { name, notes, covers, customerId, orderType }, opciones)
      return res.json({ success: true, data: result })
    }
    const actorId = (req as any).authContext?.userId as string | undefined
    if (!actorId) throw new UnauthorizedError('Autenticación requerida')
    const parsed = manifestSchema.safeParse({
      action: 'updateOrderDetails',
      refs: { orderId },
      payload: { name, notes, covers, customerId, orderType },
    })
    if (!parsed.success || parsed.data.action !== 'updateOrderDetails')
      throw new BadRequestError('Datos de operación inválidos', 'HTTP_OPERATION_INVALID')
    const manifest = parsed.data
    const reply = await executeHttpOperation({ venueId, actorId, operation, manifest }, async tx => {
      const r = await orderMobileService.updateOrderDetailsInTransaction(tx, venueId, orderId, manifest.payload, opciones)
      return {
        response: { status: 200, body: { success: true, data: r.data } },
        // hz:1b1ff063:D1: lo que quitó el cambio de clienta sale en el retorno del intento ganador (R65 b), no afuera del cuerpo.
        audit: r.descuentosQuitados,
        affectedRefs: [
          { kind: 'Order', id: orderId },
          ...r.affectedServiceChargeIds.map(id => ({ kind: 'OrderServiceCharge' as const, id })),
          ...(manifest.payload.customerId ? [{ kind: 'Customer' as const, id: manifest.payload.customerId }] : []),
        ],
      }
    })
    if (reply.kind === 'TERMINAL' && reply.envelope.outcome === 'APPLIED' && reply.appliedNow) {
      avisarQueCambioLaCuenta(venueId, orderId)
      const descuentosQuitados = Array.isArray(reply.audit)
        ? (reply.audit as Awaited<ReturnType<typeof orderMobileService.updateOrderDetailsInTransaction>>['descuentosQuitados'])
        : []
      orderMobileService.registrarDescuentosQuitadosPorCambioDeClienta(venueId, orderId, descuentosQuitados, actorId)
    }
    return sendHttpOperationReply(res, operation, reply)
  } catch (error) {
    next(error)
  }
}

/**
 * ¿Quien edita el detalle de la cuenta tiene `payments:create`? Con el resolvedor EFECTIVO de siempre (`tienePermisoEnVenue`:
 * el de `checkPermission`, con personalizaciones del negocio y conjuntos de permisos). Falla CERRADO: si no se puede resolver,
 * no se cambia el cliente de una venta cobrada (403) y queda en el log.
 */
async function puedeCambiarClienteEnVentaCobrada(req: Request): Promise<boolean> {
  try {
    return await tienePermisoEnVenue(req, 'payments:create')
  } catch (error) {
    logger.warn('[ORDER.MOBILE] No se pudo resolver payments:create para cambiar el cliente: se trata como sin permiso', {
      error: error instanceof Error ? error.message : String(error),
    })
    return false
  }
}

/**
 * POST /mobile/venues/:venueId/orders/:orderId/discounts
 * TABLE_SERVICE — applies an ORDER-scope catalog discount to the open check.
 * Body: { discountId: string, reason?: string, reasonComment?: string } (motivo opcional, encargo f998c8: nunca rechaza)
 */
/**
 * D6: el gerente cuyo PIN dio `discounts:apply` en una mesa (`checkDescuentoDeMesa`), para la fila. Si el descuento es la cortesía
 * que ya autorizó un PIN (`orders:comp`), ese gerente (Codex un-pin r2 #2: si no, la cortesía quedaba sin autorizador).
 */
const delGerenteDeMesa = (
  req: Request,
  discountId: string,
): { autorizadoPor?: string; sinAplicarDescuentos?: 'aprobacion' | 'cortesia' } => {
  const salto = mesaSinAplicarDescuentos(req)
  // Codex D21 r5 #1 y r6: el PIN que dejó pasar ESE descuento (D4 o cortesía) firma, también si la sesión tiene «Aplicar descuentos»
  // propio y el DUEÑO le quita la aprobación a media petición; la cortesía de la misma petición no firma lo que dejó pasar D4.
  const pinDelSalto =
    salto === 'aprobacion' ? aprobacionDeEseDescuento(req, discountId)?.porPin : salto === 'cortesia' ? pinDeLaCortesia(req) : undefined
  const autorizadoPor = descuentoDeCuentaDelRequest(req)?.autorizadoPor ?? pinDelSalto ?? pinDeLaCortesia(req)
  // D21 (Codex r3 #3): si la guardia no pidió `discounts:apply` por ESE descuento, el escritor lo vuelve a juzgar. Ya acreditado (permiso
  // propio o el PIN del teclado que abrió el 403 de abajo), no hace falta.
  const sinAplicar = descuentoDeCuentaDelRequest(req) ? undefined : salto
  return { ...(autorizadoPor ? { autorizadoPor } : {}), ...(sinAplicar ? { sinAplicarDescuentos: sinAplicar } : {}) }
}

export const applyOrderDiscount = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { venueId, orderId } = req.params
    const { discountId } = req.body || {}
    const staffId = (req as any).authContext?.userId as string | undefined
    if (!discountId || typeof discountId !== 'string') {
      return res.status(400).json({ success: false, message: 'discountId is required' })
    }
    const operation = parseHttpOperation(req.body)
    // D21 (Codex r3 #3): si el escritor ya no ve el motivo por el que la guardia se saltó `discounts:apply`, lanza
    // `DescuentoDeCuentaSinPermisoError` y aquí se pide ese permiso como en la ruta (403 canónico con el teclado del gerente, o el permiso
    // propio y se repite). Lo que no viene de un salto corre igual que antes: el error no aparece.
    const posible = mesaSinAplicarDescuentos(req) !== undefined
    if (!operation) {
      const result = await conPermisoDelDescuentoDeCuenta(req, res, posible, () =>
        orderMobileService.applyOrderDiscount(
          venueId,
          orderId,
          discountId,
          staffId,
          tieneCortesiaAutorizada(req),
          // Codex D21 r5 #1: sólo la aprobación de ESE descuento (la guardia no dice cuál aprobó si el cuerpo traía otro).
          aprobacionDeEseDescuento(req, discountId),
          motivoDelDescuento(req.body?.reason, req.body?.reasonComment),
          delGerenteDeMesa(req, discountId),
        ),
      )
      if (result === undefined) return
      return res.json({ success: true, data: result })
    }
    if (!staffId) throw new UnauthorizedError('Autenticación requerida')
    const parsed = manifestSchema.safeParse({ action: 'applyOrderDiscount', refs: { orderId, discountId }, payload: {} })
    if (!parsed.success || parsed.data.action !== 'applyOrderDiscount')
      throw new BadRequestError('Datos de operación inválidos', 'HTTP_OPERATION_INVALID')
    const manifest = parsed.data
    const reply = await conPermisoDelDescuentoDeCuenta(req, res, posible, () =>
      executeHttpOperation({ venueId, actorId: staffId, operation, manifest }, async tx => {
        const r = await orderMobileService.applyOrderDiscountInTransaction(
          tx,
          venueId,
          orderId,
          manifest.refs.discountId,
          staffId,
          tieneCortesiaAutorizada(req),
          aprobacionDeEseDescuento(req, manifest.refs.discountId),
          motivoDelDescuento(req.body?.reason, req.body?.reasonComment),
          delGerenteDeMesa(req, manifest.refs.discountId),
        )
        const response = {
          status: 200 as const,
          body: {
            success: true as const,
            data: { orderDiscountId: r.row.id, name: r.row.name, amount: Number(r.row.amount), ...r.totals },
          },
        }
        // D13: la cortesía del catálogo sin tope regala los platillos como «Cortesía en la cuenta»: su bitácora, efectos y referencias.
        if (r.cortesia) {
          const benefits = r.cortesia.recorte.benefits ?? []
          return {
            audit: {
              accion: 'ORDER_COMPED',
              datos: orderMobileService.datosDeCortesiaDelCatalogo({ row: r.row, cortesia: r.cortesia }, manifest.refs.discountId),
            },
            response,
            effects: { discountBenefits: benefits },
            affectedRefs: [
              { kind: 'Order' as const, id: orderId },
              ...r.cortesia.itemIds.map(id => ({ kind: 'OrderItem' as const, id })),
              ...referenciasDeLoRetirado(r.cortesia.recorte.retiradas, benefits),
            ],
          }
        }
        return {
          audit: {
            accion: 'ORDER_DISCOUNT_APPLIED',
            datos: { discountId: manifest.refs.discountId, name: r.row.name, amount: Number(r.row.amount) },
          },
          response,
          affectedRefs: [
            { kind: 'Order' as const, id: orderId },
            { kind: 'OrderDiscount' as const, id: r.row.id },
          ],
        }
      }),
    )
    if (reply === undefined) return
    const audit =
      reply.kind === 'TERMINAL'
        ? (reply.audit as { accion: string; datos: Parameters<typeof logAction>[0]['data'] } | undefined)
        : undefined
    if (reply.kind === 'TERMINAL' && reply.envelope.outcome === 'APPLIED' && reply.appliedNow && audit) {
      avisarQueCambioLaCuenta(venueId, orderId)
      void logAction({ action: audit.accion, entity: 'Order', entityId: orderId, staffId, venueId, data: audit.datos })
    }
    return sendHttpOperationReply(res, operation, reply)
  } catch (error) {
    next(error)
  }
}

/**
 * POST /mobile/venues/:venueId/orders/:orderId/discounts/manual
 * Encargo 7133e3 (hz:0555ee15:D2): descuento MANUAL (% o fijo) de una cuenta de MESAS, como el de MOSTRADOR. El cuerpo ya lo validó
 * `manualOrderDiscountSchema`; el permiso (`discounts:apply`, con PIN de gerente) lo pidió la ruta. La misma `llave` contesta la fila
 * ya hecha (respuesta perdida, reintento, cola).
 * Body: { type: 'PERCENTAGE'|'FIXED_AMOUNT', value: number, name?: string, llave: uuid, reason?: string, reasonComment?: string }
 */
export const applyManualOrderDiscount = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { venueId, orderId } = req.params
    const staffId = (req as any).authContext?.userId as string | undefined
    const { type, value, name, llave, reason, reasonComment } = req.body as {
      type: 'PERCENTAGE' | 'FIXED_AMOUNT'
      value: number
      name?: string | null
      llave: string
      reason?: string | null
      reasonComment?: string | null
    }
    // hz:e0b12f00:D1: si la rebaja deja la cuenta en $0 es una cortesía; sólo el servicio lo sabe (bajo su candado y después de la
    // llave). Sin `orders:comp`, `conCortesiaSiRegala` pide el PIN como la ruta y repite la operación entera con la acreditación.
    const result = await conCortesiaSiRegala(req, res, cortesia =>
      orderMobileService.applyOrderDiscount(
        venueId,
        orderId,
        { type, value, name: name ?? '', llave },
        staffId,
        cortesia !== undefined,
        cortesia,
        motivoDelDescuento(reason, reasonComment),
      ),
    )
    if (!result) return
    return res.json({ success: true, data: result })
  } catch (error) {
    next(error)
  }
}

/**
 * POST /mobile/venues/:venueId/orders/:orderId/merge
 * "Fusionar cuentas": vuelca los artículos de sourceOrderId en esta cuenta. Con `deshacerSeparacion: true`, «Deshacer separación».
 */
export const mergeOrders = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { venueId, orderId } = req.params
    const { sourceOrderId } = req.body || {}
    // El POS nuevo une cuenta por cuenta y lo dice; sin la marca, una ficha con dos cuentas vivas no se une (POS viejo, 409).
    const staffId = (req as any).authContext?.userId as string | undefined
    if (!sourceOrderId || typeof sourceOrderId !== 'string') {
      return res.status(400).json({ success: false, message: 'sourceOrderId is required' })
    }
    // Ola 4: `esperado` = dónde vio el POS el destino y el origen (409 ORDER_MOVED si cambiaron).
    // Una aplicación, importes por producto (founder, 21-dic-2026, «T-S»): docs/superpowers/specs/2026-12-20-separar-cuenta-un-solo-camino-design.md
    // `deshacerSeparacion: true` = «Deshacer separación» de esa pareja; sin el campo, «Juntar» de siempre.
    const unir = {
      porCuenta: req.body?.porCuenta === true,
      esperado: esperadoDeUnir(req.body?.esperado, sourceOrderId),
      deshacerSeparacion: leerDeshacerSeparacion(req.body?.deshacerSeparacion),
    }
    const operation = parseHttpOperation(req.body)
    if (!operation) {
      const result = await orderMobileService.mergeOrders(venueId, orderId, sourceOrderId, staffId, unir)
      return res.json({ success: true, data: result })
    }
    if (!staffId) throw new UnauthorizedError('Autenticación requerida')
    const parsed = manifestSchema.safeParse({
      action: 'mergeOrders',
      refs: { orderId, sourceOrderId },
      payload: {
        ...(unir.porCuenta ? { porCuenta: true } : {}),
        ...(unir.esperado ? { esperado: unir.esperado } : {}),
        ...(unir.deshacerSeparacion ? { deshacerSeparacion: true } : {}),
      },
    })
    if (!parsed.success || parsed.data.action !== 'mergeOrders')
      throw new BadRequestError('Datos de operación inválidos', 'HTTP_OPERATION_INVALID')
    const { reply } = await unirCuentasConRecibo({
      venueId,
      orderId,
      sourceOrderId: parsed.data.refs.sourceOrderId,
      staffId,
      unir,
      operation,
    })
    return sendHttpOperationReply(res, operation, reply)
  } catch (error) {
    next(error)
  }
}

/**
 * POST /mobile/venues/:venueId/orders/:orderId/split-by-seat
 * "Dividir por puesto": un cheque por asiento, en una sola transacción.
 */
export const splitOrderBySeat = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { venueId, orderId } = req.params
    const staffId = (req as any).authContext?.userId as string | undefined
    const operation = parseHttpOperation(req.body)
    if (!operation) {
      const result = await orderMobileService.splitOrderBySeat(venueId, orderId, staffId)
      return res.json({ success: true, data: result })
    }
    if (!staffId) throw new UnauthorizedError('Autenticación requerida')
    const parsed = manifestSchema.safeParse({ action: 'splitOrderBySeat', refs: { orderId }, payload: {} })
    if (!parsed.success || parsed.data.action !== 'splitOrderBySeat')
      throw new BadRequestError('Datos de operación inválidos', 'HTTP_OPERATION_INVALID')
    const reply = await executeHttpOperation({ venueId, actorId: staffId, operation, manifest: parsed.data }, async tx => {
      const r = await orderMobileService.splitOrderBySeatInTransaction(tx, venueId, orderId, staffId)
      const auditData = { seats: r.seatsToMove, created: r.results.length }
      return {
        audit: auditData,
        response: {
          status: 200,
          body: {
            success: true,
            data: {
              source: { id: r.source.id, orderNumber: r.source.orderNumber, total: r.sourceTotals.total, seat: r.seats[0] },
              created: r.results,
            },
          },
        },
        affectedRefs: [
          { kind: 'Order', id: r.source.id },
          ...r.results.map(x => ({ kind: 'Order' as const, id: x.id })),
          ...r.movedItemIds.map(id => ({ kind: 'OrderItem' as const, id })),
        ],
      }
    })
    const auditData = reply.kind === 'TERMINAL' ? (reply.audit as Parameters<typeof logAction>[0]['data'] | undefined) : undefined
    if (reply.kind === 'TERMINAL' && reply.envelope.outcome === 'APPLIED' && reply.appliedNow) {
      void logAction({ action: 'ORDER_SPLIT_BY_SEAT', entity: 'Order', entityId: orderId, staffId, venueId, data: auditData })
      avisarQueCambioLaCuenta(venueId, orderId)
    }
    return sendHttpOperationReply(res, operation, reply)
  } catch (error) {
    next(error)
  }
}

/**
 * DELETE /mobile/venues/:venueId/orders/:orderId/discounts/:orderDiscountId
 * TABLE_SERVICE — removes one applied order discount.
 */
export const removeOrderDiscount = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { venueId, orderId, orderDiscountId } = req.params
    const staffId = (req as any).authContext?.userId as string | undefined
    const operation = parseHttpOperation(req.body)
    if (!operation) {
      const result = await orderMobileService.removeOrderDiscount(venueId, orderId, orderDiscountId, staffId)
      return res.json({ success: true, data: result })
    }
    if (!staffId) throw new UnauthorizedError('Autenticación requerida')
    const parsed = manifestSchema.safeParse({ action: 'removeOrderDiscount', refs: { orderId, orderDiscountId }, payload: {} })
    if (!parsed.success || parsed.data.action !== 'removeOrderDiscount')
      throw new BadRequestError('Datos de operación inválidos', 'HTTP_OPERATION_INVALID')
    const manifest = parsed.data
    const reply = await executeHttpOperation({ venueId, actorId: staffId, operation, manifest }, async tx => {
      const r = await orderMobileService.removeOrderDiscountInTransaction(tx, venueId, orderId, manifest.refs.orderDiscountId, staffId)
      const auditData = {
        orderDiscountId: manifest.refs.orderDiscountId,
        name: r.row.name,
        pointsRefunded: r.refund?.pointsRefunded ?? 0,
        stampRewardReturned: r.stampRefund?.rewardId ?? null,
        taxReturned: Number(r.row.taxReduction ?? 0),
      }
      return {
        audit: auditData,
        response: { status: 200, body: { success: true, data: r.totals } },
        effects: { loyaltyRefund: r.refund, stampRefund: r.stampRefund },
        affectedRefs: [
          { kind: 'Order', id: orderId },
          { kind: 'OrderDiscount', id: r.row.id },
          ...(r.refund
            ? [
                { kind: 'Customer' as const, id: r.refund.customerId },
                { kind: 'LoyaltyTransaction' as const, id: r.refund.transactionId },
              ]
            : []),
          ...(r.stampRefund
            ? [
                { kind: 'StampReward' as const, id: r.stampRefund.rewardId },
                { kind: 'Customer' as const, id: r.stampRefund.customerId },
              ]
            : []),
        ],
      }
    })
    const auditData = reply.kind === 'TERMINAL' ? (reply.audit as Parameters<typeof logAction>[0]['data'] | undefined) : undefined
    if (reply.kind === 'TERMINAL' && reply.envelope.outcome === 'APPLIED' && reply.appliedNow) {
      avisarQueCambioLaCuenta(venueId, orderId)
      void logAction({ action: 'ORDER_DISCOUNT_REMOVED', entity: 'Order', entityId: orderId, staffId, venueId, data: auditData })
    }
    return sendHttpOperationReply(res, operation, reply)
  } catch (error) {
    next(error)
  }
}

/**
 * POST /mobile/venues/:venueId/orders/:orderId/split
 * TABLE_SERVICE — separates selected items into a NEW check on the same
 * table (Square's separate checks). Body: { itemIds: string[] }
 */
export const splitOrder = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { venueId, orderId } = req.params
    const { itemIds } = req.body || {}
    // T-S (hz:cf2c4372:D4): la llave del aparato (el id local de la cuenta nueva), opcional para las apps viejas.
    const newLocalOrderId = leerLlaveDeSeparar(req.body?.newLocalOrderId)
    const staffId = (req as any).authContext?.userId as string | undefined
    const operation = parseHttpOperation(req.body)
    if (!operation) {
      const result = await orderMobileService.splitOrderItems(venueId, orderId, itemIds, staffId, { newLocalOrderId })
      return res.json({ success: true, data: result })
    }
    if (!staffId) throw new UnauthorizedError('Autenticación requerida')
    const parsed = manifestSchema.safeParse({
      action: 'splitOrder',
      refs: { orderId },
      payload: { itemIds, ...(newLocalOrderId ? { newLocalOrderId } : {}) },
    })
    if (!parsed.success || parsed.data.action !== 'splitOrder')
      throw new BadRequestError('Datos de operación inválidos', 'HTTP_OPERATION_INVALID')
    const manifest = parsed.data
    const reply = await executeHttpOperation({ venueId, actorId: staffId, operation, manifest }, async tx => {
      const r = await orderMobileService.splitOrderItemsInTransaction(tx, venueId, orderId, manifest.payload.itemIds, staffId, {
        newLocalOrderId: manifest.payload.newLocalOrderId,
      })
      const auditData = { newOrderId: r.newOrder.id, newOrderNumber: r.newOrder.orderNumber, items: r.movedCount }
      return {
        // Una llave ya aplicada devuelve lo que pasó: sin auditoría, no se audita ni se avisa otra vez.
        audit: r.repetida ? undefined : auditData,
        response: {
          status: 200,
          body: {
            success: true,
            data: {
              source: { id: r.source.id, orderNumber: r.source.orderNumber, total: r.sourceTotals.total, version: r.sourceTotals.version },
              created: { id: r.newOrder.id, orderNumber: r.newOrder.orderNumber, total: r.newTotals.total, version: r.newTotals.version },
            },
          },
        },
        affectedRefs: [
          { kind: 'Order', id: r.source.id },
          { kind: 'Order', id: r.newOrder.id },
          ...r.movedItemIds.map(id => ({ kind: 'OrderItem' as const, id })),
          ...r.movedPromotionIds.map(id => ({ kind: 'OrderPromotion' as const, id })),
        ],
      }
    })
    const auditData = reply.kind === 'TERMINAL' ? (reply.audit as Parameters<typeof logAction>[0]['data'] | undefined) : undefined
    if (reply.kind === 'TERMINAL' && reply.envelope.outcome === 'APPLIED' && reply.appliedNow && auditData) {
      void logAction({ action: 'ORDER_SPLIT', entity: 'Order', entityId: orderId, staffId, venueId, data: auditData })
      avisarQueCambioLaCuenta(venueId, orderId)
    }
    return sendHttpOperationReply(res, operation, reply)
  } catch (error) {
    next(error)
  }
}
