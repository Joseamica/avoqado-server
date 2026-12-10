/**
 * Mobile Purchase Order Controller
 *
 * Handles purchase order management for POS mobile apps.
 */

import { NextFunction, Request, Response } from 'express'
import * as poService from '../../services/mobile/purchase-order.mobile.service'
import { BadRequestError } from '../../errors/AppError'
import { loQueVioEsValido, MENSAJE_LO_QUE_VIO, numeroDeEnvioValido } from '../../services/shared/llaveDeLaRecepcion'
import { motivoDeRenglonDeCompraInvalido } from '../../services/shared/renglonDeCompra'

/**
 * List purchase orders
 * @route GET /api/v1/mobile/venues/:venueId/purchase-orders
 */
export const listPurchaseOrders = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { venueId } = req.params
    const page = parseInt(req.query.page as string) || 1
    const pageSize = Math.min(parseInt(req.query.pageSize as string) || 20, 50)

    const filters: poService.ListPOFilters = {}
    if (req.query.status) filters.status = req.query.status as string
    if (req.query.dateFrom) filters.dateFrom = req.query.dateFrom as string
    if (req.query.dateTo) filters.dateTo = req.query.dateTo as string
    if (req.query.search) filters.search = req.query.search as string

    const result = await poService.listPurchaseOrders(venueId, page, pageSize, filters)

    return res.json({ success: true, ...result })
  } catch (error) {
    next(error)
  }
}

/**
 * Create purchase order
 * @route POST /api/v1/mobile/venues/:venueId/purchase-orders
 *
 * BUG FIX (Bug 1): Android client sends items with field names:
 *   { productId, productName, orderedQuantity, unitCost }
 * But the service internally expects:
 *   { rawMaterialId, quantity, unitPrice (cents), unit, notes }
 * The controller must translate between the mobile API contract and the
 * internal service contract. We accept BOTH old and new field names for
 * backward compatibility with existing clients (e.g. iOS).
 *
 * Also note: Android sends `expectedDeliveryDate` whereas older clients may
 * send `expectedDate`. Accept both.
 */
export const createPurchaseOrder = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { venueId } = req.params
    const staffId = req.authContext?.userId || ''
    // Accept both `expectedDeliveryDate` (Android) and `expectedDate` (legacy)
    const { supplierName, items, notes } = req.body
    const expectedDate = req.body.expectedDeliveryDate || req.body.expectedDate

    if (!supplierName) {
      return res.status(400).json({ success: false, message: 'supplierName es requerido' })
    }

    if (!items || !Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ success: false, message: 'Se requiere al menos un producto (items)' })
    }

    // Map Android client field names to backend service field names.
    // Android sends: { productId, productName, orderedQuantity, unitCost (decimal dollars) }
    // Service expects: { rawMaterialId, quantity, unitPrice (integer cents), unit, notes }
    // The service has logic to resolve a Product ID into a RawMaterial automatically
    // (see purchase-order.mobile.service.ts lines 161-204).
    const mappedItems = items.map((item: any) => {
      // Prefer rawMaterialId if provided (legacy), else fall back to productId (Android)
      const rawMaterialId = item.rawMaterialId || item.productId

      // D41 · T0b: un texto sólo se recorta (« 12.50 » → «12.50», como en develop) y se revisa con el formato documentado; la
      // conversión de abajo es la de siempre. «» y lo que no es número dan 400 en vez de volverse $0 o NaN (Codex t0b-r4 #2 y
      // #3, r5 #2, r6 #2).
      const recortar = (x: unknown) => (typeof x === 'string' ? x.trim() : x)
      const cantidad = recortar(item.quantity ?? item.orderedQuantity) as number | string | undefined
      const precio = recortar(item.unitPrice ?? item.unitCost) as number | string | undefined

      // Unit price in cents. Accept either:
      //   - `unitPrice` (integer cents, legacy/iOS)
      //   - `unitCost` (decimal dollars, Android) → convert to cents
      // Se revisa ANTES de redondear: −$0.004 en centavos era $0 (Codex t0b-r1 #6).
      const motivo = motivoDeRenglonDeCompraInvalido({ unitPrice: precio, quantity: cantidad })
      if (motivo) throw new BadRequestError(motivo)
      // Prefer explicit `quantity` if provided, else use `orderedQuantity` (Android)
      // Como en develop, un texto («2.5») sigue de largo como texto: el servicio lo lee con Decimal.
      const quantity = (cantidad ?? 1) as number
      let unitPrice = 0
      if (item.unitPrice != null) {
        unitPrice = Number(precio)
      } else if (item.unitCost != null) {
        unitPrice = Math.round(Number(precio) * 100)
      }

      return {
        rawMaterialId,
        quantity,
        unitPrice,
        unit: item.unit || 'PIECE',
        notes: item.notes || null,
      }
    })

    const result = await poService.createPurchaseOrder({
      venueId,
      staffId,
      supplierName,
      items: mappedItems,
      notes,
      expectedDate,
    })

    return res.status(201).json({ success: true, data: result })
  } catch (error) {
    next(error)
  }
}

/**
 * Get purchase order detail
 * @route GET /api/v1/mobile/venues/:venueId/purchase-orders/:poId
 */
export const getPurchaseOrder = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { venueId, poId } = req.params

    const result = await poService.getPurchaseOrder(poId, venueId)

    return res.json({ success: true, data: result })
  } catch (error) {
    next(error)
  }
}

/**
 * hz:99a60f18:D1: costo sugerido, IVA de compra y si se puede comprar, por artículo.
 * @route GET /api/v1/mobile/venues/:venueId/purchase-orders/costos-sugeridos?supplierId=&ids=a,b
 */
export const getCostosSugeridos = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { venueId } = req.params
    const supplierId = typeof req.query.supplierId === 'string' && req.query.supplierId ? req.query.supplierId : null
    const ids =
      typeof req.query.ids === 'string'
        ? req.query.ids
            .split(',')
            .map(id => id.trim())
            .filter(Boolean)
        : []
    if (ids.length === 0) throw new BadRequestError('Indica al menos un artículo.')
    return res.json({ success: true, data: await poService.costosSugeridos(venueId, supplierId, ids) })
  } catch (error) {
    next(error)
  }
}

/**
 * Update purchase order status
 * @route PUT /api/v1/mobile/venues/:venueId/purchase-orders/:poId/status
 */
export const updateStatus = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { venueId, poId } = req.params
    const staffId = req.authContext?.userId || ''
    const { status } = req.body

    if (!status) {
      return res.status(400).json({ success: false, message: 'status es requerido' })
    }

    const result = await poService.updateStatus(poId, venueId, status, staffId)

    return res.json({ success: true, data: result })
  } catch (error) {
    next(error)
  }
}

/**
 * Receive stock from purchase order
 * @route POST /api/v1/mobile/venues/:venueId/purchase-orders/:poId/receive
 *
 * BUG FIX (Bug 2): Android client sends receive items with field names:
 *   { items: [{ purchaseOrderItemId, receivedQuantity }] }
 * But the service internally expects:
 *   { items: [{ itemId, receivedQuantity }] }
 * The controller must translate between the mobile API contract and the
 * internal service contract. We accept BOTH old and new field names for
 * backward compatibility, preferring `purchaseOrderItemId` (the more
 * descriptive name used by the Android client) when both are present.
 */
export const receiveStock = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { venueId, poId } = req.params
    const staffId = req.authContext?.userId || ''
    const { items } = req.body

    if (!items || !Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ success: false, message: 'Se requiere al menos un item (items)' })
    }

    // Map Android field name `purchaseOrderItemId` → service field `itemId`.
    // Prefer `purchaseOrderItemId` if both are provided (matches the mobile
    // contract); fall back to `itemId` for legacy clients.
    // Lo que vio quien capturó (hz:b269897f:D1, dirección 1): opcional; `null` o ausente = como hoy, otro valor no se adivina.
    if (items.some((item: any) => item?.quantityReceivedBefore != null && !loQueVioEsValido(item.quantityReceivedBefore))) {
      return res.status(400).json({ success: false, message: MENSAJE_LO_QUE_VIO })
    }
    // D41 · T0b (Codex t0b-r7 #3): «2,5» se volvía 0 y el renglón se saltaba con éxito. Mismo formato que al crear (founder «A»);
    // sin cantidad sigue siendo 0, como siempre.
    const mappedItems = items.map((item: any) => {
      const cantidad = typeof item.receivedQuantity === 'string' ? item.receivedQuantity.trim() : item.receivedQuantity
      const motivo = cantidad != null ? motivoDeRenglonDeCompraInvalido({ quantity: cantidad }) : null
      if (motivo) throw new BadRequestError(motivo)
      return {
        itemId: item.purchaseOrderItemId || item.itemId,
        receivedQuantity: Number(cantidad) || 0,
        quantityReceivedBefore: item.quantityReceivedBefore ?? undefined,
      }
    })

    // Número de envío de la tablet nueva (hz:a66e7173:D1, 2a): opcional; sin él, todo como hoy.
    const llave = req.get('Idempotency-Key')
    if (llave !== undefined && !numeroDeEnvioValido(llave)) {
      return res.status(400).json({ success: false, message: 'El número de envío no es válido' })
    }

    // La ruta del panel marca `res.locals.recepcionDelPanel` (hz:a66e7173:D14): ahí también se recibe sobre un borrador.
    const result = await poService.receiveStock(poId, venueId, mappedItems, staffId, llave, {
      permitirBorrador: res.locals.recepcionDelPanel === true,
      // «Sí, llegaron otras» tras el 409 `RECEIVE_LOOKS_REPEATED` (hz:b269897f:D1): sólo `true` literal confirma, y sin él no va la llave.
      ...(req.body?.confirmarRepetida === true ? { confirmarRepetida: true } : {}),
    })

    return res.json({ success: true, data: result })
  } catch (error) {
    next(error)
  }
}
