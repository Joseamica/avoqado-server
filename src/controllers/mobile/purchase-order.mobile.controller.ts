/**
 * Mobile Purchase Order Controller
 *
 * Handles purchase order management for POS mobile apps.
 */

import { NextFunction, Request, Response } from 'express'
import { Decimal } from '@prisma/client/runtime/library'
import * as poService from '../../services/mobile/purchase-order.mobile.service'
import logger from '../../config/logger'
import { BadRequestError } from '../../errors/AppError'
import { loQueVioEsValido, MENSAJE_LO_QUE_VIO, numeroDeEnvioValido } from '../../services/shared/llaveDeLaRecepcion'
import { motivoDeRenglonDeCompraInvalido } from '../../services/shared/renglonDeCompra'
import { CrearOrdenDeLaTabletSchema, MandarCorreoDeLaOrdenSchema } from '../../schemas/mobile/purchaseOrder.mobile.schema'
import { mandarCorreoDeLaOrden } from '../../services/dashboard/correoDeLaOrden.service'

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
 * Dos contratos, los distingue `operationId` (hz:99a60f18:D1):
 * - NUEVO: `{ operationId, supplierId, orderDate, items: [{ productId | rawMaterialId, quantity, unitCost (pesos), unit, ivaCompra }] }`.
 * - VIEJO (ANDROID 2.22, iOS 1.13 y anteriores): `{ supplierName, items: [{ productId | rawMaterialId, orderedQuantity | quantity,
 *   unitCost (pesos) | unitPrice (centavos)?, unit? }], notes?, expectedDeliveryDate | expectedDate }`. Sin costo, el servidor pone el
 *   sugerido; sin unidad, la del artículo.
 * Los dos guardan con el alta del panel, en borrador y sin correo al proveedor.
 */
export const createPurchaseOrder = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { venueId } = req.params
    const staffId = req.authContext?.userId || ''

    if (req.body?.operationId != null) {
      const leido = CrearOrdenDeLaTabletSchema.safeParse(req.body)
      if (!leido.success) throw new BadRequestError(leido.error.issues[0].message)
      const b = leido.data
      const result = await poService.createPurchaseOrder({
        venueId,
        staffId,
        operationId: b.operationId,
        supplierId: b.supplierId,
        orderDate: b.orderDate,
        expectedDeliveryDate: b.expectedDeliveryDate,
        notes: b.notes,
        items: b.items.map(i => ({
          id: (i.productId ?? i.rawMaterialId)!,
          tipo: i.productId ? ('PRODUCT' as const) : ('RAW_MATERIAL' as const),
          quantity: i.quantity,
          unitCostPesos: i.unitCost,
          unit: i.unit,
          ivaCompra: i.ivaCompra,
        })),
      })
      return res.status(201).json({ success: true, data: result })
    }

    const { supplierName, items, notes } = req.body
    // Accept both `expectedDeliveryDate` (Android) and `expectedDate` (legacy)
    const expectedDate = req.body.expectedDeliveryDate || req.body.expectedDate

    if (!supplierName) {
      return res.status(400).json({ success: false, message: 'supplierName es requerido' })
    }

    if (!items || !Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ success: false, message: 'Se requiere al menos un producto (items)' })
    }

    const mappedItems = items.map((item: any) => {
      // D41 · T0b: un texto sólo se recorta (« 12.50 » → «12.50», como en develop) y se revisa con el formato documentado. «» y lo
      // que no es número dan 400 en vez de volverse $0 o NaN (Codex t0b-r4 #2 y #3, r5 #2, r6 #2).
      const recortar = (x: unknown) => (typeof x === 'string' ? x.trim() : x)
      const cantidad = recortar(item.quantity ?? item.orderedQuantity) as number | string | undefined
      const precio = recortar(item.unitPrice ?? item.unitCost) as number | string | undefined
      // Se revisa ANTES de convertir: −$0.004 en centavos era $0 (Codex t0b-r1 #6).
      const motivo = motivoDeRenglonDeCompraInvalido({ unitPrice: precio, quantity: cantidad })
      if (motivo) throw new BadRequestError(motivo)
      // `unitPrice` viene en centavos; `unitCost`, en pesos (ANDROID e iOS). Sin ninguno, null: el servidor pone el sugerido. Se
      // divide por el texto, con Decimal, como en develop.
      const unitCostPesos =
        item.unitPrice != null
          ? new Decimal(String(precio)).div(100).toString()
          : item.unitCost != null
            ? (precio as number | string)
            : null
      return {
        id: item.rawMaterialId || item.productId,
        quantity: cantidad ?? 1,
        unitCostPesos,
        unit: item.unit || null,
      }
    })

    const result = await poService.createPurchaseOrder({
      venueId,
      staffId,
      supplierName,
      items: mappedItems,
      notes,
      expectedDeliveryDate: expectedDate,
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
    const { status, updatedAt } = req.body

    if (!status) {
      return res.status(400).json({ success: false, message: 'status es requerido' })
    }
    // hz:99a60f18:D1 (v6 #3): la versión de la orden que vio la tablet; opcional (las apps viejas no la mandan).
    if (updatedAt !== undefined && (typeof updatedAt !== 'string' || Number.isNaN(Date.parse(updatedAt)))) {
      return res.status(400).json({ success: false, message: 'La versión de la orden no es válida. Ábrela de nuevo.' })
    }

    const result = await poService.updateStatus(poId, venueId, status, staffId, updatedAt)

    return res.json({ success: true, data: result })
  } catch (error) {
    next(error)
  }
}

/**
 * Mandar la orden al proveedor por correo, en el momento (hz:99a60f18:D1, founder «A»).
 * @route POST /api/v1/mobile/venues/:venueId/purchase-orders/:poId/email
 * Encabezado `Idempotency-Key`: uuid, uno por confirmación. Body: { updatedAt: ISO, correo }.
 * Contesta { estado: ENVIADO | NO_SALIO | EN_DUDA, correo, mensaje?, orden } con la orden como quedó, para que la ficha no deduzca nada.
 */
export const mandarPorCorreo = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { venueId, poId } = req.params
    const parsed = MandarCorreoDeLaOrdenSchema.safeParse({ ...req.body, confirmationKey: req.header('Idempotency-Key') })
    if (!parsed.success) throw new BadRequestError(parsed.error.issues[0].message)
    const result = await mandarCorreoDeLaOrden({
      venueId,
      purchaseOrderId: poId,
      staffId: req.authContext?.userId || '',
      confirmationKey: parsed.data.confirmationKey,
      vista: parsed.data.updatedAt,
      correo: parsed.data.correo,
      provenance: { source: 'MOBILE' },
    })
    // El correo ya terminó: si la relectura falla, se contesta igual y la tablet relee la ficha.
    const orden = await poService.getPurchaseOrder(poId, venueId).catch(error => {
      logger.warn('No se pudo releer la orden tras mandar su correo', { venueId, poId, error: (error as Error).message })
      return null
    })
    return res.json({ success: true, data: { ...result, orden } })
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
        // «Pesar en báscula» (CEDIS, hz:8c61d087:D1): opcional, una por captura; el servicio las revisa contra su renglón.
        pesadas: item.pesadas ?? undefined,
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
