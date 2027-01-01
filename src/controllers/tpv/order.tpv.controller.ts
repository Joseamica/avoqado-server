import { NextFunction, Request, Response } from 'express'
import { UnauthorizedError } from '../../errors/AppError'

import logger from '../../config/logger'
import { tienePermisoEnVenue } from '../../middlewares/permissionFlag.middleware'
import { conCortesiaSiRegala, descuentoDeCuentaDelRequest, tieneCortesiaAutorizada } from '../../middlewares/cortesiaPidePermiso.middleware'
import { membresiaDeQuienLlama } from '../../services/tpv/discount.tpv.service'
import { customerAttributionActor } from '../../middlewares/customerAttribution.middleware'
import * as orderTpvService from '../../services/tpv/order.tpv.service'
import { veElContacto } from '@/middlewares/veElContacto'
import { cuentasPorCobrar } from '../../services/tpv/cuentasPorCobrar.service'
import { registrarReferidoDeLaVenta } from '../../services/referrals/referidoDeLaVenta'
import { llegadaDeLaPeticion } from '../../services/shared/horaRealDelAparato'
import { parseHttpOperation } from '../../services/mobile/http-operation.mobile.service'
import { sendHttpOperationReply } from '../mobile/http-operation.mobile.controller'

export async function getOrders(req: Request<{ venueId: string }>, res: Response, next: NextFunction): Promise<void> {
  try {
    const orgId = req.authContext?.orgId // 1. Extract from req (Controller)
    const venueId: string = req.params.venueId // 3. Extract from req (Controller, already validated)

    // Read query parameters for pay-later filtering
    const includePayLater = req.query.includePayLater === 'true'
    const onlyPayLater = req.query.onlyPayLater === 'true'

    // 4. Call service with clean data (Controller delegates)
    const orders = await orderTpvService.getOrders(venueId, orgId, {
      includePayLater,
      onlyPayLater,
    })

    // 5. Send HTTP response wrapped in standard format (Controller)
    res.status(200).json({
      success: true,
      data: orders,
    })
  } catch (error) {
    next(error) // 6. HTTP error handling (Controller)
  }
}

/**
 * Get pay-later orders (orders with customer linkage and pending payment)
 * Used by TPV to display "Pendientes de Pago" filter
 */
export async function getPayLaterOrders(req: Request<{ venueId: string }>, res: Response, next: NextFunction): Promise<void> {
  try {
    const orgId = req.authContext?.orgId
    const venueId: string = req.params.venueId

    // Call service with onlyPayLater flag
    const orders = await orderTpvService.getOrders(venueId, orgId, { onlyPayLater: true })

    res.status(200).json({
      success: true,
      data: orders,
    })
  } catch (error) {
    next(error)
  }
}

/** hz:0e9fdf20:D11 · «Cuentas por cobrar» de la terminal: citas que ya llegaron y «Pagar después». */
export async function getCuentasPorCobrar(req: Request<{ venueId: string }>, res: Response, next: NextFunction): Promise<void> {
  try {
    const { q, orderId } = req.query as { q?: string; orderId?: string }
    const sinContacto = !(await veElContacto(req))
    res.status(200).json({ success: true, data: await cuentasPorCobrar(req.params.venueId, { q, orderId, sinContacto }) })
  } catch (error) {
    next(error)
  }
}

export async function getOrder(req: Request<{ venueId: string; orderId: string }>, res: Response, next: NextFunction): Promise<void> {
  try {
    const orgId = req.authContext?.orgId // 1. Extract from req (Controller)
    const venueId: string = req.params.venueId // 3. Extract from req (Controller, already validated)
    const orderId: string = req.params.orderId // 4. Extract from req (Controller, already validated)

    // 5. Call service with clean data (Controller delegates)
    const order = await orderTpvService.getOrder(venueId, orderId, orgId)

    // 6. Send HTTP response wrapped in standard format (Controller)
    res.status(200).json({
      success: true,
      data: order,
    })
  } catch (error) {
    next(error) // 7. HTTP error handling (Controller)
  }
}

export async function createOrder(
  req: Request<
    { venueId: string },
    any,
    { tableId?: string; covers?: number; waiterId?: string; orderType?: string; terminalId?: string; source?: string; externalId?: string }
  >,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const venueId: string = req.params.venueId
    const { tableId, covers, waiterId, orderType, terminalId, source, externalId } = req.body

    const order = await orderTpvService.createOrder(venueId, {
      tableId,
      covers,
      waiterId,
      orderType: orderType as 'DINE_IN' | 'TAKEOUT' | 'DELIVERY' | 'PICKUP',
      terminalId, // Track which terminal created this order
      deviceSerialNumber: req.authContext?.terminalSerialNumber, // Auto-resolve terminalId from JWT if terminalId not provided
      source: source as 'TPV' | 'KIOSK' | 'QR' | 'WEB' | 'APP' | 'PHONE' | 'POS', // KIOSK orders excluded from pay-later lists
      externalId,
    })

    res.status(201).json({
      success: true,
      data: order,
      message: 'Order created successfully',
    })
  } catch (error) {
    next(error)
  }
}

/** `X-App-Version-Code` como entero, o `null` si falta o no es un número (sólo dígitos, hasta 9). */
function versionDeLaTpv(valor: unknown): number | null {
  return typeof valor === 'string' && /^\d{1,9}$/.test(valor) ? Number(valor) : null
}

export async function createOrderWithItems(req: Request<{ venueId: string }, any, any>, res: Response, next: NextFunction): Promise<void> {
  try {
    const venueId = req.params.venueId
    const items = req.body.items
    const needsCompAuthority =
      !!req.body.orderDiscountId || !!req.body.couponCode || items.some((item: any) => item.isCortesia === true || !!item.itemDiscountId)
    const canCompItems = needsCompAuthority && (tieneCortesiaAutorizada(req) || (await tienePermisoEnVenue(req, 'orders:comp')))

    // hz:e0b12f00:D1: si el descuento libre resulta dejar la cuenta en $0, el servicio lo dice y aquí se pide `orders:comp` (PIN).
    const order = await conCortesiaSiRegala(req, res, async cortesia =>
      orderTpvService.createOrderWithItems(venueId, {
        ...req.body,
        // Después del spread: son del actor autenticado, nunca campos del cliente ni del vendedor seleccionado.
        canCompItems: canCompItems || !!cortesia,
        // Codex r2 #1: el gerente del PIN o la membresía de quien COBRA (no el vendedor elegido en `staffId`).
        // Codex r3 #1: también cuando el permiso llegó por otra razón (un descuento de artículo activa `canCompItems`).
        regaloAutorizadoPor:
          cortesia?.porPin ?? (canCompItems || cortesia ? await membresiaDeQuienLlama(venueId, req.authContext?.userId) : undefined),
        performedBy: req.authContext?.userId,
        // 4d: lo que la ruta acreditó del descuento a mano (permiso propio o PIN del encabezado); nunca del cuerpo.
        descuentoDeCuenta: descuentoDeCuentaDelRequest(req),
        deviceSerialNumber: req.authContext?.terminalSerialNumber,
        // D13: la versión de la TPV decide si los extras fuera de regla se rechazan (sólo la que entiende el código) o sólo se marcan.
        appVersionCode: versionDeLaTpv(req.headers?.['x-app-version-code']),
      }),
    )
    if (!order) return
    await registrarReferidoDeLaVenta(req, order.id)

    res.status(201).json({
      success: true,
      data: order,
      message: 'Order with items created successfully',
    })
  } catch (error) {
    next(error)
  }
}

/**
 * POST /tpv/venues/:venueId/orders/:orderId/retirar-sin-cobro — hz:e82938e1:D36. La TPV regresó en «Cobrar» sin ningún intento de
 * cobro: el servidor vuelve a comprobarlo todo bajo el candado y anula la venta (`anularVentaDeCobrarSinCobro`). 200
 * `{ estado: 'RETIRADA' | 'YA_RETIRADA' }`; un 4xx dice por qué se queda como está (la terminal ya no reintenta).
 * El staff y la terminal salen del token, nunca del cuerpo.
 */
export async function retirarVentaSinCobro(req: Request<{ venueId: string; orderId: string }>, res: Response, next: NextFunction) {
  try {
    const { anularVentaDeCobrarSinCobro } = await import('../../services/tpv/ventaDeCobrarSinCobro.tpv.service')
    const resultado = await anularVentaDeCobrarSinCobro(req.params.venueId, req.params.orderId, {
      staffId: req.authContext?.userId,
      terminalSerial: req.authContext?.terminalSerialNumber,
    })
    res.status(200).json({ success: true, data: resultado })
  } catch (error) {
    next(error)
  }
}

export async function addItemsToOrder(
  req: Request<{ venueId: string; orderId: string }, any, { items: any[]; version: number }>,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const venueId: string = req.params.venueId
    const orderId: string = req.params.orderId
    const { items, version } = req.body

    const updatedOrder = await orderTpvService.addItemsToOrder(venueId, orderId, items, version, false, undefined, undefined, {
      precioMostrado: { horaDeLaVenta: llegadaDeLaPeticion(), staffId: req.authContext?.userId ?? null },
    })

    res.status(200).json({
      success: true,
      data: updatedOrder,
      message: `Added ${items.length} item(s) to order`,
    })
  } catch (error) {
    next(error)
  }
}

export async function removeOrderItem(
  req: Request<{ venueId: string; orderId: string; itemId: string }, any, any>,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const venueId: string = req.params.venueId
    const orderId: string = req.params.orderId
    const orderItemId: string = req.params.itemId
    const expectedVersion: number = parseInt(req.query.version as string, 10)

    // hz:87f4b879:D5: quien quita el producto es la sesión (el cuerpo no trae vendedor).
    const updatedOrder = await orderTpvService.removeOrderItem(venueId, orderId, orderItemId, expectedVersion, {
      actorId: req.authContext?.userId,
    })

    res.status(200).json({
      success: true,
      data: updatedOrder,
      message: 'Order item removed successfully',
    })
  } catch (error) {
    next(error)
  }
}

export async function updateGuestInfo(
  req: Request<{ venueId: string; orderId: string }, any, any>,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const venueId: string = req.params.venueId
    const orderId: string = req.params.orderId
    const { covers, customerName, customerPhone, specialRequests } = req.body

    // R3-4 (ronda 3): en una venta cobrada, `Order.customerId` sólo con `payments:create` (el servicio decide bajo el candado).
    // Como hoy, el `customerId` del body NO se reenvía (la TPV lo manda; esta ruta nunca lo escribió). R4-3 (ronda 4): por eso
    // aquí no se resuelve el permiso (no decidiría nada); la guarda del servicio queda con su default CERRADO.
    const updatedOrder = await orderTpvService.updateGuestInfo(venueId, orderId, {
      covers,
      customerName,
      customerPhone,
      specialRequests,
    })

    res.status(200).json({
      success: true,
      data: updatedOrder,
      message: 'Guest information updated successfully',
    })
  } catch (error) {
    next(error)
  }
}

export async function compItems(
  req: Request<{ venueId: string; orderId: string }, any, any>,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const venueId: string = req.params.venueId
    const orderId: string = req.params.orderId
    const { itemIds, reason, staffId, notes } = req.body
    // D5: el autor es la sesión; `staffId` del cuerpo sigue siendo el vendedor elegido en la terminal.
    const performedBy = req.authContext?.userId
    const cortesia = { itemIds: itemIds || [], reason, staffId, notes, performedBy }

    // hz:552def0b:D1: la de toda la cuenta con la llave del toque se decide una sola vez, también si la cola la reenvía. Una terminal
    // anterior no manda llave, y los productos sueltos nunca van a la cola: siguen igual.
    const operation = cortesia.itemIds.length === 0 ? parseHttpOperation(req.body) : undefined
    if (operation) {
      if (!performedBy) throw new UnauthorizedError('Autenticación requerida')
      const reply = await orderTpvService.cortesiaDeCuentaConRecibo(venueId, orderId, { ...cortesia, performedBy }, operation)
      if (reply.kind === 'TERMINAL' && reply.envelope.outcome === 'APPLIED' && reply.envelope.action === 'compWholeOrder') {
        res.status(200).json({
          success: true,
          data: { id: orderId, ...reply.envelope.originalResponse.body.data },
          message: 'Comped entire order',
          httpOperation: { ...operation, outcome: 'APPLIED' },
        })
      } else sendHttpOperationReply(res, operation, reply)
      return
    }

    const updatedOrder = await orderTpvService.compItems(venueId, orderId, cortesia)

    res.status(200).json({
      success: true,
      data: updatedOrder,
      message: itemIds && itemIds.length > 0 ? `Comped ${itemIds.length} item(s)` : 'Comped entire order',
    })
  } catch (error) {
    next(error)
  }
}

export async function voidItems(
  req: Request<{ venueId: string; orderId: string }, any, any>,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const venueId: string = req.params.venueId
    const orderId: string = req.params.orderId
    const { itemIds, reason, staffId, expectedVersion } = req.body

    const updatedOrder = await orderTpvService.voidItems(venueId, orderId, {
      itemIds,
      reason,
      staffId,
      expectedVersion,
      actorId: (req as any).authContext?.userId,
    })

    res.status(200).json({
      success: true,
      data: updatedOrder,
      message: `Voided ${itemIds.length} item(s)`,
    })
  } catch (error) {
    next(error)
  }
}

export async function applyDiscount(
  req: Request<{ venueId: string; orderId: string }, any, any>,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const venueId: string = req.params.venueId
    const orderId: string = req.params.orderId
    const { type, value, reason, staffId, itemIds, expectedVersion } = req.body

    // hz:e0b12f00:D1: si deja la cuenta en $0, el servicio lo dice y aquí se pide `orders:comp` (con el PIN de un gerente).
    const updatedOrder = await conCortesiaSiRegala(req, res, cortesia =>
      orderTpvService.applyDiscount(venueId, orderId, {
        type,
        value,
        reason,
        staffId,
        itemIds,
        expectedVersion,
        puedeRegalar: !!cortesia,
        // D5: el autor es la sesión; `staffId` del cuerpo sigue siendo el vendedor elegido en la terminal.
        performedBy: req.authContext?.userId,
      }),
    )
    if (!updatedOrder) return

    res.status(200).json({
      success: true,
      data: updatedOrder,
      message: 'Discount applied successfully',
    })
  } catch (error) {
    next(error)
  }
}

// ============================================================================
// Order-Customer Relationship Controllers (Multi-Customer Support)
// ============================================================================

export async function getOrderCustomers(
  req: Request<{ venueId: string; orderId: string }>,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const venueId: string = req.params.venueId
    const orderId: string = req.params.orderId

    const orderCustomers = await orderTpvService.getOrderCustomers(venueId, orderId)

    res.status(200).json({
      success: true,
      data: orderCustomers,
    })
  } catch (error) {
    next(error)
  }
}

/**
 * 🔴 MEDIO-1 (full-testing, 15-oct-2026; decisión «A» del founder): el permiso que da el sello y los puntos al ligar un cliente
 * a una venta YA pagada. Es el MISMO que exige el «Agregar cliente» del POS (`POST /mobile/venues/:venueId/payments/:paymentId/
 * customer`) y la tool MCP `attach_customer_to_sale`. Las dos rutas de la TPV de abajo sólo exigen `orders:update` (lo tiene un
 * KITCHEN): con eso se liga, pero no se sella.
 */
const PERMISO_DE_LEALTAD_TARDIA = 'payments:create'

/**
 * ¿Quien liga puede otorgar la lealtad? Con el resolvedor EFECTIVO de siempre (`tienePermisoEnVenue`: el mismo de
 * `checkPermission`, con las personalizaciones del negocio y los conjuntos de permisos; `permissionEquivalence.test.ts` los
 * mantiene iguales). Falla CERRADO: si no se puede resolver, se liga sin sello (lo seguro) y queda en el log.
 */
async function puedeOtorgarLealtadTardia(req: Request<any, any, any>): Promise<boolean> {
  try {
    return await tienePermisoEnVenue(req as unknown as Request, PERMISO_DE_LEALTAD_TARDIA)
  } catch (error) {
    logger.warn('[TPV] No se pudo resolver payments:create para el sello tardío: se liga sin sello', {
      error: error instanceof Error ? error.message : String(error),
    })
    return false
  }
}

export async function addCustomerToOrder(
  req: Request<{ venueId: string; orderId: string }, any, { customerId: string }>,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const venueId: string = req.params.venueId
    const orderId: string = req.params.orderId
    const { customerId } = req.body

    // El actor del sello tardío es quien LIGA (el usuario autenticado), y sólo sella si tiene `payments:create` (MEDIO-1).
    const otorgarLealtad = await puedeOtorgarLealtadTardia(req)
    const { orderCustomers, loyalty } = await orderTpvService.addCustomerToOrder(venueId, orderId, customerId, req.authContext?.userId, {
      otorgarLealtad,
      customerAttribution: await customerAttributionActor(req),
    })

    res.status(201).json({
      success: true,
      data: orderCustomers,
      // Hermano de `data` (no dentro): `data` es el arreglo que la TPV publicada parsea como lista. Campo nuevo y opcional.
      loyalty,
      message: 'Customer added to order successfully',
    })
  } catch (error) {
    next(error)
  }
}

export async function removeCustomerFromOrder(
  req: Request<{ venueId: string; orderId: string; customerId: string }>,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const venueId: string = req.params.venueId
    const orderId: string = req.params.orderId
    const customerId: string = req.params.customerId

    // Ronda 2: en una venta cobrada, quitar al primario sólo promueve al siguiente si quien quita tiene `payments:create`.
    const otorgarLealtad = await puedeOtorgarLealtadTardia(req)
    const orderCustomers = await orderTpvService.removeCustomerFromOrder(venueId, orderId, customerId, {
      otorgarLealtad,
      customerAttribution: await customerAttributionActor(req),
    })

    res.status(200).json({
      success: true,
      data: orderCustomers,
      message: 'Customer removed from order successfully',
    })
  } catch (error) {
    next(error)
  }
}

export async function createAndAddCustomerToOrder(
  req: Request<{ venueId: string; orderId: string }, any, { firstName?: string; phone?: string; email?: string }>,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const venueId: string = req.params.venueId
    const orderId: string = req.params.orderId
    const { firstName, phone, email } = req.body

    // MEDIO-1: igual que `addCustomerToOrder`, el cliente NUEVO sólo sella si quien liga tiene `payments:create`.
    const otorgarLealtad = await puedeOtorgarLealtadTardia(req)
    const { orderCustomers, loyalty } = await orderTpvService.createAndAddCustomerToOrder(
      venueId,
      orderId,
      { firstName, phone, email },
      req.authContext?.userId,
      { otorgarLealtad, customerAttribution: await customerAttributionActor(req) },
    )

    res.status(201).json({
      success: true,
      data: orderCustomers,
      // Hermano de `data`, igual que en `addCustomerToOrder`.
      loyalty,
      message: 'Customer created and added to order successfully',
    })
  } catch (error) {
    next(error)
  }
}
