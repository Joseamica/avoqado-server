import { Router, type RequestHandler } from 'express'
import { MovementType } from '@prisma/client'
import { z } from 'zod'
import { validateRequest } from '../../middlewares/validation'
import { checkPermission } from '../../middlewares/checkPermission.middleware'
import { checkTodosLosPermisos } from '../../middlewares/permissionFlag.middleware'
import { exigirVerCostos } from '../../middlewares/ocultarCostos.middleware'
import { altaConPiezasSinCosto, edicionSinCosto, entradaConCosto, insumoSinCosto } from '../../middlewares/costoQueNoSeVe.middleware'
import { checkFeatureAccess, requestIsSuperAdmin } from '../../middlewares/checkFeatureAccess.middleware'
import { venueHasFeatureAccess } from '../../services/access/basePlan.service'
import { conClave } from '../../middlewares/simCustodyIdempotency.middleware'
import { checkInterVenueTransferCancelPermission } from '../../middlewares/interVenueTransferCancelPermission.middleware'
import * as autoReorderController from '../../controllers/dashboard/auto-reorder.controller'

// Import controllers
import * as rawMaterialController from '../../controllers/dashboard/inventory/rawMaterial.controller'
import * as rawMaterialPresentationController from '../../controllers/dashboard/inventory/rawMaterialPresentation.controller'
import * as recipeController from '../../controllers/dashboard/inventory/recipe.controller'
import * as pricingController from '../../controllers/dashboard/inventory/pricing.controller'
import * as supplierController from '../../controllers/dashboard/inventory/supplier.controller'
import * as purchaseOrderController from '../../controllers/dashboard/inventory/purchaseOrder.controller'
import * as purchaseOrderMobileController from '../../controllers/mobile/purchase-order.mobile.controller'
import * as purchaseOrderInvoiceController from '../../controllers/dashboard/inventory/purchaseOrderInvoice.controller'
import {
  SupplierInvoiceInboxSchema,
  SupplierInvoiceCatalogSchema,
  SupplierInvoiceConfirmationSchema,
  SupplierInvoiceIdentificationSchema,
} from '../../schemas/dashboard/supplierInvoiceInventory.schema'
import * as alertController from '../../controllers/dashboard/inventory/alert.controller'
import * as reportController from '../../controllers/dashboard/inventory/report.controller'
import * as productWizardController from '../../controllers/dashboard/inventory/productWizard.controller'
import { altaPideInventarioPremium, productoLlevaInventario } from '../../services/dashboard/productoLlevaInventario'
import { verifyAccess } from '../../middlewares/verifyAccess.middleware'
import * as productInventoryController from '../../controllers/dashboard/productInventory.controller'
import * as productLabelController from '../../controllers/dashboard/inventory/productLabel.controller'
import * as stockCountController from '../../controllers/dashboard/inventory/stockCount.controller'
import * as stockBatchController from '../../controllers/dashboard/inventory/stockBatch.controller'
import * as inventoryTransferController from '../../controllers/dashboard/inventory/inventoryTransfer.controller'
import * as interVenueTransferController from '../../controllers/dashboard/inventory/interVenueTransfer.controller'
import * as exportController from '../../controllers/dashboard/inventory/export.controller'
import { listWasteReportsHandler } from '../../controllers/dashboard/inventory/wasteReports.controller'
import {
  ConsolidatedInterVenueInventorySchema,
  CreateInterVenueTransferSchema,
  DispatchInterVenueTransferSchema,
  GetInterVenueTransferSchema,
  ListInterVenueTransfersSchema,
  ReceiveInterVenueTransferSchema,
  ResolveInterVenueTransferVarianceSchema,
  TransferActionSchema,
  TransferDecisionSchema,
  SuppliedByAreaSchema,
  TransferDestinationAreasSchema,
} from '../../schemas/dashboard/interVenueTransfer.schema'

// Import schemas
import {
  CreateRawMaterialSchema,
  UpdateRawMaterialSchema,
  AdjustStockSchema,
  RegisterProductionSchema,
  ListProductionRunsSchema,
  UndoProductionSchema,
  ListProducedInHouseSchema,
  GetRawMaterialsQuerySchema,
  RawMaterialIdParamsSchema,
  SetRawMaterialPresentationsSchema,
  CreateRecipeSchema,
  UpdateRecipeSchema,
  AddRecipeLineSchema,
  UpdateRecipeLineSchema,
  ProductIdParamsSchema,
  CreatePricingPolicySchema,
  UpdatePricingPolicySchema,
  CalculatePriceSchema,
  CreateSupplierSchema,
  UpdateSupplierSchema,
  SupplierIdParamsSchema,
  CreateSupplierPricingSchema,
  GetSupplierRecommendationsSchema,
  CreatePurchaseOrderSchema,
  UpdatePurchaseOrderSchema,
  ReceivePurchaseOrderSchema,
  RejectPurchaseOrderSchema,
  GetPurchaseOrdersQuerySchema,
  PurchaseOrderIdParamsSchema,
  YaPedidoQuerySchema,
  UpdatePurchaseOrderFeesSchema,
  CerrarLoQueFaltaSchema,
  UpdatePurchaseOrderItemStatusSchema,
  ReceiveAllItemsSchema,
  ReceiveNoItemsSchema,
  GenerateLabelsSchema,
  GenerateProductLabelsSchema,
  GetAlertsQuerySchema,
  AcknowledgeAlertSchema,
  ResolveAlertSchema,
  GetPMIXReportSchema,
  GetProfitabilityReportSchema,
  GetIngredientUsageReportSchema,
  GetStockCoverageReportSchema,
  // NEW: Product Wizard schemas
  ProductWizardStep1Schema,
  ProductWizardStep2Schema,
  ProductWizardStep3SimpleStockSchema,
  ProductWizardStep3RecipeSchema,
  EditProductWithInventorySchema,
  // NEW: Product Inventory (QUANTITY tracking) schemas
  AdjustProductInventoryStockSchema,
  CreateProductWithInventorySchema,
  GetWizardProgressSchema,
  SetProductInventoryMethodSchema,
  PreviewCostChangeSchema,
  TriggerCostRecalculationSchema,
  GetRecipeCostVariancesSchema,
  VenueIdParamsSchema,
  // NEW: Modifier Inventory schemas
  ConfigureVariableIngredientSchema,
  GetGlobalMovementsQuerySchema,
  // Batches: quarantine and release
  QuarantineBatchSchema,
  ReleaseBatchSchema,
} from '../../schemas/dashboard/inventory.schema'
import { MandarCorreoDeLaOrdenSchema } from '../../schemas/mobile/purchaseOrder.mobile.schema'

const router = Router({ mergeParams: true })

// ===========================================
// «VER COSTOS Y MÁRGENES» (hz:e255fb63:D1): lo que sin esa casilla contesta 403
// ===========================================
// Mover cantidades (recibir una orden, contar, merma, producir, traspasar) no la pide. Lo demás del inventario contesta sin los importes: los
// tapa la salida (`ocultarCostos`), y un costo escrito a mano lo detiene `costoQueNoSeVe`.
/** Sólo es dinero: sin los importes no queda nada que enseñar. */
const SOLO_DINERO = [
  '/pricing-analysis',
  '/profitability',
  '/products/:productId/calculate-price',
  '/products/:productId/apply-suggested-price',
  '/products/:productId/market-benchmark',
  '/market-benchmark/bulk',
  '/raw-materials/:rawMaterialId/supplier-pricing',
  '/raw-materials/:rawMaterialId/supplier-recommendations',
  '/raw-materials/:rawMaterialId/preview-cost-change',
  '/raw-materials/:rawMaterialId/trigger-cost-recalculation',
  '/suppliers/:supplierId/performance',
  '/suppliers/:supplierId/pricing',
  '/supplier-invoices',
  '/purchase-invoices',
  '/purchase-orders/:purchaseOrderId/invoices',
  '/purchase-orders/:purchaseOrderId/fees',
  '/purchase-orders/:purchaseOrderId/pdf', // el pedido con sus precios, como se le manda al proveedor
  '/reports/profitability',
  '/reports/cost-variance',
  '/reports/valuation',
  '/stale-recipes',
  '/recalculate-stale-recipes',
  '/recalculate-all-recipes',
  '/recipe-cost-variances',
  '/auto-reorder',
]
/** Pone un precio de compra, o se lo manda al proveedor. */
const PONE_UN_PRECIO = [
  '/raw-materials',
  '/purchase-orders',
  '/purchase-orders/:purchaseOrderId/approve',
  '/purchase-orders/:purchaseOrderId/email',
  '/purchase-orders/:purchaseOrderId/confirm-auto-reorder',
  '/purchase-orders/:purchaseOrderId/resend-auto-reorder-email',
  '/products/:productId/pricing-policy',
  '/products/:productId/wizard/step3-simple',
]
router.use(SOLO_DINERO, exigirVerCostos)
router.post(PONE_UN_PRECIO, exigirVerCostos)

// ===========================================
// ALTA DE PRODUCTO POR EL ASISTENTE — antes del candado general, a propósito (D8, 16-nov-2026)
// ===========================================
// «Nuevo producto» y «Crear servicio» del DASHBOARD guardan SIEMPRE por aquí, también sin inventario. Con el candado
// general delante, un negocio nuevo en Gratis o Pro (no exento ni demo) no podía dar de alta ni un producto: 403.
// Dar de alta un producto SIN inventario es de todos los planes (D8). Y desde el 17-nov también CON inventario por PIEZAS: contar
// piezas por producto es de todos los planes (founder, 29-sep, «B»; tarjeta `hz:nube0000:na1d52b5`). Sólo el alta por RECETA (o
// cualquier método que no sea piezas) pide INVENTORY_TRACKING (`altaPideInventarioPremium`, la misma regla con que el servicio decide).
// El cuerpo se valida ANTES de decidir, para que el candado lea lo mismo que va a leer el servicio.
// Editar las piezas de un producto que ya existe con el asistente (`wizard/progress`, `step3-simple`…) sigue detrás del
// candado general (ajustarlas con «Ajustar existencias» ya no: D2, más abajo): abrirlo pide resolver antes recetas, ventas en medio y saldos negativos (Codex r1 de na1d52b5).
const candadoSiPidePremium: RequestHandler = (req, res, next) =>
  altaPideInventarioPremium(req.body?.inventory) ? checkFeatureAccess('INVENTORY_TRACKING')(req, res, next) : next()

// Codex r9 #1 y r10 #1-#2 de na1d52b5: con marca blanca e Inventario apagado, `checkPermission` evalúa el rol sin ese filtro, y el
// filtro deja pasar el comodín `inventory:*` de Admin y Dueño. Por eso se pide también la FUNCIÓN de marca blanca (`AVOQADO_INVENTORY`;
// fuera de marca blanca siempre pasa), con la suplantación resuelta (`verifyAccess`). La usan el alta CON inventario y la recomendación,
// para no ofrecer piezas que no se pueden guardar.
const inventarioDeMarcaBlanca = (permission: string) => verifyAccess({ permission, featureCode: 'AVOQADO_INVENTORY' })
const permisoEfectivoSiLlevaInventario: RequestHandler = (req, res, next) =>
  productoLlevaInventario(req.body?.inventory) ? inventarioDeMarcaBlanca('inventory:update')(req, res, next) : next()

// Codex r5 #1 de na1d52b5: donde el alta por el asistente era 403 (negocio SIN inventario Premium), ahora pasa; ahí pide también el
// permiso del alta normal (`menu:create`), para no ampliar lo que puede un rol personalizado con sólo `inventory:update`. Con inventario
// Premium (o exento, demo o superadmin) queda como siempre, con `inventory:update`: Recetas da de alta así (Codex r3 #4).
// Quien entró sin `inventory:update` (abajo) entró por `menu:create`: a esa persona se le pide siempre, con el filtro de marca blanca.
const permisoDelAltaSinPremium: RequestHandler = async (req, res, next) => {
  try {
    const conPremium =
      (await requestIsSuperAdmin((req as any).authContext)) || (await venueHasFeatureAccess(req.params.venueId, 'INVENTORY_TRACKING'))
    // Con el filtro de marca blanca: Menú apagado no da de alta, aunque el rol tenga `menu:create` (Codex r11 #1).
    return conPremium && !(req as any).altaSinPermisoDeInventario
      ? next()
      : verifyAccess({ permission: 'menu:create', featureCode: 'AVOQADO_MENU' })(req, res, next)
  } catch (error) {
    next(error)
  }
}

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/inventory/wizard/complete:
 *   post:
 *     tags: [Inventory - Product Wizard]
 *     summary: "All-in-one: Create product with inventory"
 */
router.post(
  '/wizard/complete',
  // El permiso de siempre (`inventory:update`) y, sin inventario Premium, también el del alta normal (`menu:create`, Codex r5 #1).
  // Si falta `inventory:update` y el alta NO lleva inventario (un producto suelto, un servicio o una clase con su cupo), basta
  // `menu:create`, que es dar de alta (hz:nube0000:na678329). Lee el cuerpo sin validar: `permisoEfectivoSiLlevaInventario` lo vuelve a
  // mirar ya validado.
  checkPermission('inventory:update', {
    otroPermiso: {
      permiso: 'menu:create',
      basta: async req => ((req as any).altaSinPermisoDeInventario = !productoLlevaInventario(req.body?.inventory)),
    },
  }),
  altaConPiezasSinCosto,
  validateRequest(CreateProductWithInventorySchema),
  candadoSiPidePremium,
  permisoDelAltaSinPremium,
  permisoEfectivoSiLlevaInventario,
  productWizardController.createProductWithInventory,
)

/**
 * La recomendación del asistente «Nuevo producto»: qué inventario puede elegir este negocio. De TODOS los planes (sólo lee el plan):
 * detrás del candado general, Gratis y Pro recibían 403 y la sección se quedaba en «Cargando…» para siempre (na1d52b5).
 *
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/inventory/should-use-inventory:
 *   get:
 *     tags: [Inventory - Product Wizard]
 *     summary: Check if venue should use inventory (recommendations)
 */
router.get(
  '/should-use-inventory',
  checkPermission('inventory:read'),
  inventarioDeMarcaBlanca('inventory:read'),
  validateRequest(VenueIdParamsSchema),
  productWizardController.shouldUseInventory,
)

// ===========================================
// AJUSTAR LAS PIEZAS DE UN PRODUCTO QUE YA EXISTE — antes del candado general (D2, 18-nov-2026)
// ===========================================
// Contar piezas por producto es de todos los planes (founder, 29-sep, «B»): una tienda Gratis/Pro que dio de alta un producto con
// piezas también las corrige con «Ajustar existencias» de la lista de Artículos. Sin inventario Premium sólo pasa el AJUSTE SIMPLE
// (`esAjusteSimpleDePiezas`: tipo ADJUSTMENT, sin costo ni proveedor; suma o resta con `increment`, deja su movimiento y quién lo
// hizo; el servicio rechaza, releyéndolo dentro de la transacción, uno que ya no cuenta piezas o está archivado). La merma (LOSS, al libro de merma), la compra
// con costo y los demás tipos siguen pidiendo INVENTORY_TRACKING. Con Premium (o exento, demo o superadmin) todo queda como antes.
// El historial (`movements`) sigue detrás del candado general: trae compras, conteos y mermas de cuando el negocio era Premium (Codex
// r1 #1 de D2). Editar el producto con el asistente (`wizard/progress`, `step3-simple`…) también (Codex r1 de na1d52b5).
// Plan y marca blanca se deciden ANTES de `checkPermission`, como cuando el candado general iba primero: un rechazo de plan no gasta la
// autorización de un gerente (Codex r2 #7). Por eso se lee el cuerpo sin validar: un `type` o un campo raro sólo puede llevar al
// candado de siempre, nunca a saltárselo; la validación corre después, igual que antes. Sin Premium, la función de marca blanca
// (`AVOQADO_INVENTORY`) se pide SIN pedir otra vez el permiso (Codex r1 #3). Con Premium, exento, demo o superadmin, como antes.
// `conClave`: con `Idempotency-Key`, un reintento tras perder la respuesta devuelve la del primero y no suma dos veces (Codex r1 #7,
// r2 #3; el mismo de Comisiones). Sin la llave, como siempre.
const esAjusteSimpleDePiezas = (body: unknown): boolean => {
  const b = (body ?? {}) as { type?: unknown; unitCost?: unknown; supplier?: unknown }
  return b.type === MovementType.ADJUSTMENT && b.unitCost === undefined && b.supplier === undefined
}
const candadoDelAjusteDePiezas: RequestHandler = async (req, res, next) => {
  try {
    if (!esAjusteSimpleDePiezas(req.body)) return checkFeatureAccess('INVENTORY_TRACKING')(req, res, next)
    const conPremium =
      (await requestIsSuperAdmin((req as any).authContext)) || (await venueHasFeatureAccess(req.params.venueId, 'INVENTORY_TRACKING'))
    return conPremium ? next() : verifyAccess({ featureCode: 'AVOQADO_INVENTORY' })(req, res, next)
  } catch (error) {
    next(error)
  }
}

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/inventory/products/{productId}/adjust-stock:
 *   post:
 *     tags: [Inventory - Product Stock]
 *     summary: Adjust stock for a product with QUANTITY tracking
 *     description: >-
 *       Increase or decrease stock for products using simple count-based inventory (not recipe-based). A simple ADJUSTMENT (no
 *       unitCost, no supplier) is available on every plan (D2); LOSS, PURCHASE and the other movement types require
 *       INVENTORY_TRACKING. Optional `Idempotency-Key` header. Optional `lastSeenMovementId` in the body: send `null` when the screen has not
 *       shown any equal adjustment yet; if someone saved the same one (item, type and signed quantity) by hand in the last 12 hours, nothing
 *       is written and it answers 409 `STOCK_ADJUST_LOOKS_REPEATED` with `details` (`lastMovementId`, `itemName`, `quantity`, `count`,
 *       `createdAt`, `createdByName`). To save another one, send that `lastMovementId` back. Without the field nothing is asked.
 *       Optional `expectedStock`, for a recount: the stock the screen was showing. If it is no longer that, nothing is written and it answers
 *       409 `STOCK_CHANGED_SINCE_SEEN` with `details` (`itemName`, `currentStock`); send the new difference with that `currentStock`.
 *       `unitCost` accepts 0 (a gift) and then does not change the product's cost.
 */
router.post(
  '/products/:productId/adjust-stock',
  candadoDelAjusteDePiezas,
  checkPermission('inventory:adjust'), // same reasoning as the raw-material route below
  entradaConCosto,
  validateRequest(AdjustProductInventoryStockSchema),
  conClave,
  productInventoryController.adjustInventoryStockHandler,
)

// ===========================================
// PLAN GATE — whole inventory namespace
// ===========================================
// INVENTORY_TRACKING is a PREMIUM-only differentiator (PREMIUM_ONLY_CODES ↔ plan-catalog.ts).
// Grandfathered/demo venues, explicit VenueFeature grants and superadmins all pass inside
// checkFeatureAccess. The auto-reorder routes below ADDITIONALLY gate on AUTO_REORDER (their
// own premium code). Mirrors the dashboard's <FeatureGate feature="INVENTORY_TRACKING"> and
// the MCP's planGateMessage — this closes the server side of that same paywall. The only routes
// registered above it are the product wizard's «complete» (its own conditional gate), «should-use-inventory» (read-only) and, since
// D2, a product's «adjust-stock» (its own conditional gate: only a simple ADJUSTMENT skips it).
router.use(checkFeatureAccess('INVENTORY_TRACKING'))

// ===========================================
// WASTE REPORTS (folios de merma)
// ===========================================

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/inventory/waste-reports:
 *   get:
 *     tags: [Inventory - Waste]
 *     summary: Folios de merma aplicados (incluidos los que no pudieron descontar nada), paginados
 *     description: >
 *       Más recientes primero (desempate por id). Las lápidas de anulación no salen. Las fechas van en
 *       ISO 8601 CON zona horaria (una fecha sin hora ni zona se rechaza con 422 INVALID_WASTE_PAYLOAD).
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: venueId, in: path, required: true, schema: { type: string } }
 *       - { name: page, in: query, schema: { type: integer, minimum: 1, default: 1 } }
 *       - { name: pageSize, in: query, schema: { type: integer, minimum: 1, default: 100, maximum: 200 } }
 *       - { name: search, in: query, schema: { type: string, maxLength: 200 } }
 *       - { name: startDate, in: query, schema: { type: string, format: date-time } }
 *       - { name: endDate, in: query, schema: { type: string, format: date-time } }
 *     responses:
 *       200: { description: "{ success: true, data: { items, total, page, pageSize } }" }
 *       403: { description: "Sin plan INVENTORY_TRACKING (featureCode) o sin inventory:read" }
 *       422: { description: "Query inválida (INVALID_WASTE_PAYLOAD)" }
 */
router.get('/waste-reports', checkPermission('inventory:read'), listWasteReportsHandler)

// ===========================================
// RAW MATERIALS ROUTES
// ===========================================

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/inventory/raw-materials:
 *   get:
 *     tags: [Inventory - Raw Materials]
 *     summary: Get all raw materials for a venue
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: venueId, in: path, required: true, schema: { type: string } }
 *       - { name: category, in: query, schema: { type: string } }
 *       - { name: lowStock, in: query, schema: { type: string, enum: [true, false] } }
 *       - { name: active, in: query, schema: { type: string, enum: [true, false] } }
 *       - { name: search, in: query, schema: { type: string } }
 *     responses:
 *       200:
 *         description: List of raw materials
 */
router.get(
  '/raw-materials',
  checkPermission('inventory:read'),
  validateRequest(GetRawMaterialsQuerySchema),
  rawMaterialController.getRawMaterials,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/inventory/raw-materials/export:
 *   get:
 *     tags: [Inventory - Raw Materials]
 *     summary: Export current stock per raw material (CSV / XLSX / PDF)
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: venueId, in: path, required: true, schema: { type: string } }
 *       - { name: format, in: query, schema: { type: string, enum: [csv, xlsx, pdf] } }
 *       - { name: columns, in: query, schema: { type: string } }
 *       - { name: category, in: query, schema: { type: string } }
 *       - { name: lowStock, in: query, schema: { type: string, enum: [true, false] } }
 *       - { name: active, in: query, schema: { type: string, enum: [true, false] } }
 *       - { name: search, in: query, schema: { type: string } }
 *     responses:
 *       200:
 *         description: Export file
 *       413:
 *         description: Row count over the export cap
 */
// 🔴 Export routes go BEFORE any `/:param` in their family, or Express swallows "export" as
// the parameter value and the route is born dead — exactly what happened to
// `/purchase-orders/stats`.
router.get('/raw-materials/export', checkPermission('inventory:read'), exportController.exportRawMaterials)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/inventory/raw-materials/{rawMaterialId}:
 *   get:
 *     tags: [Inventory - Raw Materials]
 *     summary: Get a raw material by ID
 */
router.get(
  '/raw-materials/:rawMaterialId',
  checkPermission('inventory:read'),
  validateRequest(RawMaterialIdParamsSchema),
  rawMaterialController.getRawMaterial,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/inventory/raw-materials/{rawMaterialId}/presentations:
 *   get:
 *     tags: [Inventory - Raw Materials]
 *     summary: Presentaciones de compra/salida del insumo (caja, cono, kilo)
 *   put:
 *     tags: [Inventory - Raw Materials]
 *     summary: Reemplaza el conjunto de presentaciones del insumo
 */
router.get(
  '/raw-materials/:rawMaterialId/presentations',
  checkPermission('inventory:read'),
  validateRequest(RawMaterialIdParamsSchema),
  rawMaterialPresentationController.getPresentations,
)
router.put(
  '/raw-materials/:rawMaterialId/presentations',
  checkPermission('inventory:update'),
  validateRequest(SetRawMaterialPresentationsSchema),
  rawMaterialPresentationController.setPresentations,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/inventory/raw-materials:
 *   post:
 *     tags: [Inventory - Raw Materials]
 *     summary: Create a new raw material
 */
router.post(
  '/raw-materials',
  checkPermission('inventory:create'),
  validateRequest(CreateRawMaterialSchema),
  rawMaterialController.createRawMaterial,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/inventory/raw-materials/{rawMaterialId}:
 *   put:
 *     tags: [Inventory - Raw Materials]
 *     summary: Update a raw material
 */
router.put(
  '/raw-materials/:rawMaterialId',
  checkPermission('inventory:update'),
  insumoSinCosto,
  validateRequest(UpdateRawMaterialSchema),
  rawMaterialController.updateRawMaterial,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/inventory/raw-materials/{rawMaterialId}:
 *   delete:
 *     tags: [Inventory - Raw Materials]
 *     summary: Delete a raw material
 */
router.delete(
  '/raw-materials/:rawMaterialId',
  checkPermission('inventory:delete'),
  validateRequest(RawMaterialIdParamsSchema),
  rawMaterialController.deleteRawMaterial,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/inventory/raw-materials/{rawMaterialId}/deactivate:
 *   put:
 *     tags: [Inventory - Raw Materials]
 *     summary: Deactivate a raw material (soft disable)
 *     description: Deactivates a raw material while preserving usage history in recipes
 */
router.put(
  '/raw-materials/:rawMaterialId/deactivate',
  checkPermission('inventory:update'),
  validateRequest(RawMaterialIdParamsSchema),
  rawMaterialController.deactivateRawMaterial,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/inventory/raw-materials/{rawMaterialId}/reactivate:
 *   put:
 *     tags: [Inventory - Raw Materials]
 *     summary: Reactivate a raw material
 *     description: Reactivates a previously deactivated raw material
 */
router.put(
  '/raw-materials/:rawMaterialId/reactivate',
  checkPermission('inventory:update'),
  validateRequest(RawMaterialIdParamsSchema),
  rawMaterialController.reactivateRawMaterial,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/inventory/raw-materials/{rawMaterialId}/adjust-stock:
 *   post:
 *     tags: [Inventory - Raw Materials]
 *     summary: Adjust stock for a raw material
 *     description: >-
 *       Optional `Idempotency-Key` header, `lastSeenMovementId` (409 `STOCK_ADJUST_LOOKS_REPEATED`) and `expectedStock` (409
 *       `STOCK_CHANGED_SINCE_SEEN`), same as a product's adjust-stock.
 */
// Moving stock is NOT the same authority as editing a raw material's record: one is
// catalogue, the other is money sitting in the warehouse. Both adjust-stock routes used to
// be gated on `inventory:update`, so anyone who could rename an item could also move its
// stock. `inventory:adjust` already existed and MANAGER+ satisfies it.
// Grandfathering checked against production on 2026-08-07: zero VenueRolePermission rows
// grant `inventory:update` without `inventory:adjust`, so nobody loses access.
router.post(
  '/raw-materials/:rawMaterialId/adjust-stock',
  checkPermission('inventory:adjust'),
  validateRequest(AdjustStockSchema),
  conClave, // un reintento tras perder la respuesta no entra dos veces (hz:5b427945:D1); la merma trae su folio en el cuerpo
  rawMaterialController.adjustStock,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/inventory/production:
 *   post:
 *     tags: [Inventory - Raw Materials]
 *     summary: Register in-house production («Registrar producción», hz:ddfcd1d0:D4)
 *     description: >-
 *       Adds stock to raw materials marked «Lo hacemos aquí» (`producedInHouse`), one batch per item at the raw
 *       material's cost, in ONE transaction that also stores the run with its `idempotencyKey`. Same key + same items returns the
 *       stored result (200, `replayed: true`) without adding again; same key + other items → 409 `PRODUCTION_KEY_REUSED`.
 *       Each item carries `lastSeenProductionRunId` (the last production the screen showed); if the raw material has a newer
 *       one, nothing is added and it answers 409 `PRODUCTION_NEWER_EXISTS` with the productions it had not seen.
 *       Same permission (`inventory:adjust`) and plan (INVENTORY_TRACKING) as a manual stock entry.
 */
/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/inventory/production/raw-materials:
 *   get:
 *     tags: [Inventory - Raw Materials]
 *     summary: Raw materials marked «Lo hacemos aquí» for the production dialog (hz:ddfcd1d0:D4)
 *     description: >-
 *       Active, in-house raw materials only, each with its `lastProduction`. Server-side `search`, pages of 50 (max 100)
 *       by name, with `total`, `hasMore` and `nextOffset`.
 */
router.get(
  '/production/raw-materials',
  checkPermission('inventory:adjust'),
  validateRequest(ListProducedInHouseSchema),
  rawMaterialController.listProducedInHouse,
)
router.post(
  '/production',
  checkPermission('inventory:adjust'),
  validateRequest(RegisterProductionSchema),
  rawMaterialController.registerProduction,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/inventory/production/runs:
 *   get:
 *     tags: [Inventory - Raw Materials]
 *     summary: Latest production runs, newest first, with who registered and who undid each (hz:ddfcd1d0:D4)
 *     description: Pages of 20 (max 50) with `total`, `hasMore` and `nextOffset`.
 * /api/v1/dashboard/venues/{venueId}/inventory/production/{runId}/undo:
 *   post:
 *     tags: [Inventory - Raw Materials]
 *     summary: Undo a production run («Deshacer producción», hz:ddfcd1d0:D4)
 *     description: >-
 *       Takes out what the run added (its own batch first, then FIFO; what was already sold leaves the stock
 *       negative, at the cost it entered with). The run is kept and marked undone with who and when. Idempotent:
 *       an undone run returns `alreadyUndone: true` without writing. 409 `PRODUCTION_BATCH_QUARANTINED` if its batch is on hold.
 */
router.get(
  '/production/runs',
  checkPermission('inventory:adjust'),
  validateRequest(ListProductionRunsSchema),
  rawMaterialController.listProductionRuns,
)
router.post(
  '/production/:runId/undo',
  checkPermission('inventory:adjust'),
  validateRequest(UndoProductionSchema),
  rawMaterialController.undoProduction,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/inventory/raw-materials/{rawMaterialId}/movements/export:
 *   get:
 *     tags: [Inventory - Raw Materials]
 *     summary: Export the kardex (stock movements) of a raw material (CSV / XLSX / PDF)
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: venueId, in: path, required: true, schema: { type: string } }
 *       - { name: rawMaterialId, in: path, required: true, schema: { type: string } }
 *       - { name: format, in: query, schema: { type: string, enum: [csv, xlsx, pdf] } }
 *       - { name: columns, in: query, schema: { type: string } }
 *       - { name: startDate, in: query, schema: { type: string } }
 *       - { name: endDate, in: query, schema: { type: string } }
 *     responses:
 *       200:
 *         description: Export file
 *       413:
 *         description: Row count over the export cap
 */
// 🔴 Declared BEFORE `/raw-materials/:rawMaterialId/movements` so the more specific path is
// matched first — the same ordering discipline that `/raw-materials/export` needs, and that
// `/purchase-orders/stats` did not get.
router.get('/raw-materials/:rawMaterialId/movements/export', checkPermission('inventory:read'), exportController.exportStockMovements)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/inventory/raw-materials/{rawMaterialId}/movements:
 *   get:
 *     tags: [Inventory - Raw Materials]
 *     summary: Get stock movements for a raw material
 */
router.get(
  '/raw-materials/:rawMaterialId/movements',
  checkPermission('inventory:read'),
  validateRequest(RawMaterialIdParamsSchema),
  rawMaterialController.getStockMovements,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/inventory/raw-materials/{rawMaterialId}/recipes:
 *   get:
 *     tags: [Inventory - Raw Materials]
 *     summary: Get recipes that use this raw material
 */
router.get(
  '/raw-materials/:rawMaterialId/recipes',
  checkPermission('inventory:read'),
  validateRequest(RawMaterialIdParamsSchema),
  rawMaterialController.getRawMaterialRecipes,
)

// ===========================================
// STOCK BATCH ROUTES (batches: traceability, expiration and quarantine)
// ===========================================
//
// All of this logic had been written and tested in `fifoBatch.service.ts` for a long time
// and was UNREACHABLE: there was not a single route. Listing, fetching, statistics and
// holding for quality all existed, and nobody could invoke them.
//
// 🔴 ORDER: `/batches/stats` goes BEFORE `/batches/:batchId`, or Express swallows "stats"
// as if it were an id and the route is dead on arrival. Exactly what happened to
// `/purchase-orders/stats`.

router.get(
  '/raw-materials/:rawMaterialId/batches',
  checkPermission('inventory:read'),
  validateRequest(RawMaterialIdParamsSchema),
  stockBatchController.getBatchesForRawMaterial,
)

router.get('/batches/stats', checkPermission('inventory:read'), stockBatchController.getBatchStatistics)

router.get('/batches/:batchId', checkPermission('inventory:read'), stockBatchController.getBatch)

// Holding and releasing move available stock: they go behind the ADJUST permission, not
// the read one and not the generic update one.
router.post(
  '/batches/:batchId/quarantine',
  checkPermission('inventory:adjust'),
  validateRequest(QuarantineBatchSchema),
  stockBatchController.quarantineBatch,
)

router.post(
  '/batches/:batchId/release',
  checkPermission('inventory:adjust'),
  validateRequest(ReleaseBatchSchema),
  stockBatchController.releaseBatchFromQuarantine,
)

// ===========================================
// RECIPES ROUTES
// ===========================================

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/inventory/products/{productId}/recipe:
 *   get:
 *     tags: [Inventory - Recipes]
 *     summary: Get recipe for a product
 */
router.get(
  '/products/:productId/recipe',
  checkPermission('inventory:read'),
  validateRequest(ProductIdParamsSchema),
  recipeController.getRecipe,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/inventory/products/{productId}/recipe:
 *   post:
 *     tags: [Inventory - Recipes]
 *     summary: Create a recipe for a product
 */
router.post(
  '/products/:productId/recipe',
  checkPermission('inventory:create'),
  validateRequest(CreateRecipeSchema),
  recipeController.createRecipe,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/inventory/products/{productId}/recipe:
 *   put:
 *     tags: [Inventory - Recipes]
 *     summary: Update a recipe
 */
router.put(
  '/products/:productId/recipe',
  checkPermission('inventory:update'),
  validateRequest(UpdateRecipeSchema),
  recipeController.updateRecipe,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/inventory/products/{productId}/recipe:
 *   delete:
 *     tags: [Inventory - Recipes]
 *     summary: Delete a recipe
 */
router.delete(
  '/products/:productId/recipe',
  checkPermission('inventory:delete'),
  validateRequest(ProductIdParamsSchema),
  recipeController.deleteRecipe,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/inventory/products/{productId}/recipe/lines:
 *   post:
 *     tags: [Inventory - Recipes]
 *     summary: Add ingredient to recipe
 */
router.post(
  '/products/:productId/recipe/lines',
  checkPermission('inventory:create'),
  validateRequest(AddRecipeLineSchema),
  recipeController.addRecipeLine,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/inventory/products/{productId}/recipe/lines/{recipeLineId}:
 *   delete:
 *     tags: [Inventory - Recipes]
 *     summary: Remove ingredient from recipe
 */
router.delete('/products/:productId/recipe/lines/:recipeLineId', checkPermission('inventory:delete'), recipeController.removeRecipeLine)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/inventory/products/{productId}/recipe/lines/{recipeLineId}:
 *   patch:
 *     tags: [Inventory - Recipes]
 *     summary: Update a single ingredient (inline edit)
 */
router.patch(
  '/products/:productId/recipe/lines/:recipeLineId',
  checkPermission('inventory:update'),
  validateRequest(UpdateRecipeLineSchema),
  recipeController.updateRecipeLine,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/inventory/products/{productId}/recipe/inventory-config:
 *   get:
 *     tags: [Inventory - Recipes]
 *     summary: Get recipe with full modifier inventory configuration
 *     description: Returns recipe lines with their linked modifier groups and raw materials
 */
router.get(
  '/products/:productId/recipe/inventory-config',
  checkPermission('inventory:read'),
  validateRequest(ProductIdParamsSchema),
  recipeController.getRecipeWithInventoryConfig,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/inventory/products/{productId}/recipe/lines/{recipeLineId}/variable:
 *   put:
 *     tags: [Inventory - Recipes]
 *     summary: Configure recipe line as variable ingredient
 *     description: Mark an ingredient as variable (can be substituted by modifier selections)
 */
router.put(
  '/products/:productId/recipe/lines/:recipeLineId/variable',
  checkPermission('inventory:update'),
  validateRequest(ConfigureVariableIngredientSchema),
  recipeController.configureVariableIngredient,
)

// ===========================================
// PRICING ROUTES
// ===========================================

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/inventory/products/{productId}/pricing-policy:
 *   get:
 *     tags: [Inventory - Pricing]
 *     summary: Get pricing policy for a product
 */
router.get(
  '/products/:productId/pricing-policy',
  checkPermission('inventory:read'),
  validateRequest(ProductIdParamsSchema),
  pricingController.getPricingPolicy,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/inventory/products/{productId}/pricing-policy:
 *   post:
 *     tags: [Inventory - Pricing]
 *     summary: Create pricing policy for a product
 */
router.post(
  '/products/:productId/pricing-policy',
  checkPermission('inventory:create'),
  validateRequest(CreatePricingPolicySchema),
  pricingController.createPricingPolicy,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/inventory/products/{productId}/pricing-policy:
 *   put:
 *     tags: [Inventory - Pricing]
 *     summary: Update pricing policy
 */
router.put(
  '/products/:productId/pricing-policy',
  exigirVerCostos,
  checkPermission('inventory:update'),
  validateRequest(UpdatePricingPolicySchema),
  pricingController.updatePricingPolicy,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/inventory/products/{productId}/calculate-price:
 *   get:
 *     tags: [Inventory - Pricing]
 *     summary: Calculate suggested price for a product
 */
router.get(
  '/products/:productId/calculate-price',
  checkPermission('inventory:read'),
  validateRequest(CalculatePriceSchema),
  pricingController.calculatePrice,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/inventory/products/{productId}/apply-suggested-price:
 *   post:
 *     tags: [Inventory - Pricing]
 *     summary: Apply suggested price to product
 */
router.post('/products/:productId/apply-suggested-price', checkPermission('inventory:update'), pricingController.applySuggestedPrice)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/inventory/pricing-analysis:
 *   get:
 *     tags: [Inventory - Pricing]
 *     summary: Get pricing analysis for all products
 */
router.get('/pricing-analysis', checkPermission('inventory:read'), pricingController.getPricingAnalysis)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/inventory/profitability:
 *   get:
 *     tags: [Inventory - Pricing]
 *     summary: Unified profitability — recipes + quantity-tracked products in one view
 */
router.get('/profitability', checkPermission('inventory:read'), pricingController.getProfitability)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/inventory/products/{productId}/market-benchmark:
 *   get:
 *     tags: [Inventory - Pricing]
 *     summary: AI-assisted price benchmark vs. competitors near the venue (advisory only)
 */
router.get('/products/:productId/market-benchmark', checkPermission('inventory:read'), pricingController.getMarketBenchmarkForProduct)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/inventory/market-benchmark/bulk:
 *   post:
 *     tags: [Inventory - Pricing]
 *     summary: Bulk AI price benchmark — consumes from the venue's chatbot token budget
 */
router.post('/market-benchmark/bulk', checkPermission('inventory:read'), pricingController.getBulkMarketBenchmark)

// ===========================================
// SUPPLIERS ROUTES
// ===========================================

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/inventory/suppliers:
 *   get:
 *     tags: [Inventory - Suppliers]
 *     summary: Get all suppliers
 */
router.get('/suppliers', checkPermission('inventory:read'), supplierController.getSuppliers)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/inventory/suppliers/export:
 *   get:
 *     tags: [Inventory - Suppliers]
 *     summary: Export the supplier directory (csv | xlsx | pdf)
 *     responses:
 *       413:
 *         description: Row count over the export cap
 */
// 🔴 BEFORE `/suppliers/:supplierId`: declared after it, Express captures "export" as the id,
// the cuid validation rejects it and the route is born dead — exactly what happened to
// `/purchase-orders/stats`.
router.get('/suppliers/export', checkPermission('inventory:read'), exportController.exportSuppliers)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/inventory/suppliers/{supplierId}:
 *   get:
 *     tags: [Inventory - Suppliers]
 *     summary: Get a supplier by ID
 */
router.get(
  '/suppliers/:supplierId',
  checkPermission('inventory:read'),
  validateRequest(SupplierIdParamsSchema),
  supplierController.getSupplier,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/inventory/suppliers:
 *   post:
 *     tags: [Inventory - Suppliers]
 *     summary: Create a new supplier
 */
router.post('/suppliers', checkPermission('inventory:create'), validateRequest(CreateSupplierSchema), supplierController.createSupplier)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/inventory/suppliers/{supplierId}:
 *   put:
 *     tags: [Inventory - Suppliers]
 *     summary: Update a supplier
 */
router.put(
  '/suppliers/:supplierId',
  checkPermission('inventory:update'),
  validateRequest(UpdateSupplierSchema),
  supplierController.updateSupplier,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/inventory/suppliers/{supplierId}:
 *   delete:
 *     tags: [Inventory - Suppliers]
 *     summary: Delete a supplier
 */
router.delete(
  '/suppliers/:supplierId',
  checkPermission('inventory:delete'),
  validateRequest(SupplierIdParamsSchema),
  supplierController.deleteSupplier,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/inventory/suppliers/{supplierId}/pricing:
 *   post:
 *     tags: [Inventory - Suppliers]
 *     summary: Create supplier pricing for a raw material
 */
router.post(
  '/suppliers/:supplierId/pricing',
  checkPermission('inventory:create'),
  validateRequest(CreateSupplierPricingSchema),
  supplierController.createSupplierPricing,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/inventory/raw-materials/{rawMaterialId}/supplier-pricing:
 *   get:
 *     tags: [Inventory - Suppliers]
 *     summary: Get supplier pricing history for a raw material
 */
router.get(
  '/raw-materials/:rawMaterialId/supplier-pricing',
  checkPermission('inventory:read'),
  supplierController.getSupplierPricingHistory,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/inventory/raw-materials/{rawMaterialId}/supplier-recommendations:
 *   get:
 *     tags: [Inventory - Suppliers]
 *     summary: Get supplier recommendations for a raw material
 */
router.get(
  '/raw-materials/:rawMaterialId/supplier-recommendations',
  checkPermission('inventory:read'),
  validateRequest(GetSupplierRecommendationsSchema),
  supplierController.getSupplierRecommendations,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/inventory/suppliers/{supplierId}/performance:
 *   get:
 *     tags: [Inventory - Suppliers]
 *     summary: Get supplier performance metrics
 */
router.get('/suppliers/:supplierId/performance', checkPermission('inventory:read'), supplierController.getSupplierPerformance)

// ===========================================
// PURCHASE ORDERS ROUTES
// ===========================================

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/inventory/purchase-orders:
 *   get:
 *     tags: [Inventory - Purchase Orders]
 *     summary: Get all purchase orders
 */
router.get(
  '/purchase-orders',
  checkPermission('inventory:read'),
  validateRequest(GetPurchaseOrdersQuerySchema),
  purchaseOrderController.getPurchaseOrders,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/inventory/purchase-orders/stats:
 *   get:
 *     tags: [Inventory - Purchase Orders]
 *     summary: Get purchase order statistics
 */
// 🔴 VA ANTES de `/purchase-orders/:purchaseOrderId`. Express resuelve por orden de
// registro: declarada después, la ruta dinámica capturaba "stats" como si fuera un id,
// la validación de cuid lo rechazaba y este endpoint era INALCANZABLE — devolvía 400
// para todo el mundo. Cualquier ruta ESTÁTICA de este grupo tiene que quedar arriba.
router.get('/purchase-orders/stats', checkPermission('inventory:read'), purchaseOrderController.getPurchaseOrderStats)
router.get('/purchase-orders/pending', checkPermission('inventory:read'), purchaseOrderController.getPendingPurchaseOrders)
// D54: lo que ya viene de estos artículos en OTRAS órdenes abiertas (aviso del asistente; sólo lee). Estática: va aquí arriba.
router.get(
  '/purchase-orders/on-order',
  checkPermission('inventory:read'),
  validateRequest(YaPedidoQuerySchema),
  purchaseOrderController.getYaPedido,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/inventory/purchase-orders/export:
 *   get:
 *     tags: [Inventory - Purchase Orders]
 *     summary: Export purchase orders, one row per LINE (csv | xlsx | pdf)
 *     responses:
 *       413:
 *         description: Row count over the export cap
 */
// 🔴 Same rule as `/purchase-orders/stats` right above: static BEFORE dynamic.
router.get('/purchase-orders/export', checkPermission('inventory:read'), exportController.exportPurchaseOrders)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/inventory/purchase-orders/{purchaseOrderId}:
 *   get:
 *     tags: [Inventory - Purchase Orders]
 *     summary: Get a purchase order by ID
 */
router.get(
  '/purchase-orders/:purchaseOrderId',
  checkPermission('inventory:read'),
  validateRequest(PurchaseOrderIdParamsSchema),
  purchaseOrderController.getPurchaseOrder,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/inventory/purchase-orders:
 *   post:
 *     tags: [Inventory - Purchase Orders]
 *     summary: Create a new purchase order
 */
router.post(
  '/purchase-orders',
  checkPermission('inventory:create'),
  validateRequest(CreatePurchaseOrderSchema),
  (req, res, next) => (req.body.status === 'CONFIRMED' ? checkPermission('inventory:update')(req, res, next) : next()),
  purchaseOrderController.createPurchaseOrder,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/inventory/purchase-orders/{purchaseOrderId}:
 *   put:
 *     tags: [Inventory - Purchase Orders]
 *     summary: Update a purchase order
 */
router.put(
  '/purchase-orders/:purchaseOrderId',
  exigirVerCostos,
  checkPermission('inventory:update'),
  validateRequest(UpdatePurchaseOrderSchema),
  purchaseOrderController.updatePurchaseOrder,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/inventory/purchase-orders/{purchaseOrderId}:
 *   delete:
 *     tags: [Inventory - Purchase Orders]
 *     summary: Delete a purchase order
 */
router.delete(
  '/purchase-orders/:purchaseOrderId',
  checkPermission('inventory:delete'),
  validateRequest(PurchaseOrderIdParamsSchema),
  purchaseOrderController.deletePurchaseOrder,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/inventory/purchase-orders/{purchaseOrderId}/approve:
 *   post:
 *     tags: [Inventory - Purchase Orders]
 *     summary: Approve a purchase order
 */
router.post(
  '/purchase-orders/:purchaseOrderId/confirm-auto-reorder',
  checkPermission('inventory:update'),
  validateRequest(
    z.object({
      params: z.object({
        venueId: z.string().cuid('Sucursal inválida'),
        purchaseOrderId: z.string().cuid('Orden de compra inválida'),
      }),
      body: z.object({ reviewKey: z.string().regex(/^[a-f0-9]{64}$/, 'Vuelve a abrir la orden para revisar su resumen') }),
    }),
  ),
  purchaseOrderController.confirmAutoReorderSend,
)

router.post(
  '/purchase-orders/:purchaseOrderId/resend-auto-reorder-email',
  checkPermission('inventory:update'),
  validateRequest(
    z.object({
      params: z.object({
        venueId: z.string().cuid('Sucursal inválida'),
        purchaseOrderId: z.string().cuid('Orden de compra inválida'),
      }),
      body: z.object({
        confirmationKey: z
          .string()
          .regex(/^(?:[a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i, 'La confirmación del reenvío no es válida'),
      }),
    }),
  ),
  purchaseOrderController.resendAutoReorder,
)

// hz:bac16d16:D1: el cuerpo trae lo que enseñaba la ficha, igual que en la tablet (`/mobile/…/purchase-orders/:poId/email`).
router.post(
  '/purchase-orders/:purchaseOrderId/email',
  checkPermission('inventory:update'),
  validateRequest(PurchaseOrderIdParamsSchema.extend({ body: MandarCorreoDeLaOrdenSchema })),
  purchaseOrderController.mandarPorCorreo,
)

router.post('/purchase-orders/:purchaseOrderId/approve', checkPermission('inventory:update'), purchaseOrderController.approvePurchaseOrder)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/inventory/purchase-orders/{purchaseOrderId}/receive:
 *   post:
 *     tags: [Inventory - Purchase Orders]
 *     summary: Receive a purchase order
 */
router.post(
  '/purchase-orders/:purchaseOrderId/receive',
  checkPermission('inventory:update'),
  validateRequest(ReceivePurchaseOrderSchema),
  purchaseOrderController.receivePurchaseOrder,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/inventory/purchase-orders/{purchaseOrderId}/submit-for-approval:
 *   post:
 *     tags: [Inventory - Purchase Orders]
 *     summary: Send a purchase order for approval (accepts DRAFT and REJECTED)
 */
// La captura la hace el comprador, así que basta el permiso de edición: enviar a
// autorización NO es autorizar.
router.post(
  '/purchase-orders/:purchaseOrderId/submit-for-approval',
  checkPermission('inventory:update'),
  purchaseOrderController.submitPurchaseOrderForApproval,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/inventory/purchase-orders/{purchaseOrderId}/reject:
 *   post:
 *     tags: [Inventory - Purchase Orders]
 *     summary: Reject a purchase order (requires a reason)
 */
// RECHAZAR NO ES CANCELAR. Hasta hoy el dashboard llamaba a /cancel desde su botón
// "Rechazar", por eso rejectedBy y rejectionReason estaban vacíos en toda la base.
router.post(
  '/purchase-orders/:purchaseOrderId/reject',
  checkPermission('inventory:update'),
  validateRequest(RejectPurchaseOrderSchema),
  purchaseOrderController.rejectPurchaseOrder,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/inventory/purchase-orders/{purchaseOrderId}/cancel:
 *   post:
 *     tags: [Inventory - Purchase Orders]
 *     summary: Cancel a purchase order
 */
router.post('/purchase-orders/:purchaseOrderId/cancel', checkPermission('inventory:update'), purchaseOrderController.cancelPurchaseOrder)
// «Cerrar lo que falta» (hz:5e629f81:D1): el mismo permiso que «Cancelar orden», que es lo que reemplaza en una orden con mercancía.
router.post(
  '/purchase-orders/:purchaseOrderId/close-remaining',
  checkPermission('inventory:update'),
  validateRequest(CerrarLoQueFaltaSchema),
  purchaseOrderController.cerrarLoQueFalta,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/inventory/purchase-orders/{purchaseOrderId}/fees:
 *   put:
 *     tags: [Inventory - Purchase Orders]
 *     summary: Update purchase order fees (tax and/or commission rates)
 */
router.put(
  '/purchase-orders/:purchaseOrderId/fees',
  checkPermission('inventory:update'),
  validateRequest(UpdatePurchaseOrderFeesSchema),
  purchaseOrderController.updatePurchaseOrderFees,
)
router.patch(
  '/purchase-orders/:purchaseOrderId/fees',
  checkPermission('inventory:update'),
  validateRequest(UpdatePurchaseOrderFeesSchema),
  purchaseOrderController.updatePurchaseOrderFees,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/inventory/purchase-orders/{purchaseOrderId}/items/{itemId}/status:
 *   put:
 *     tags: [Inventory - Purchase Orders]
 *     summary: Update individual purchase order item status
 */
router.put(
  '/purchase-orders/:purchaseOrderId/items/:itemId/status',
  checkPermission('inventory:update'),
  validateRequest(UpdatePurchaseOrderItemStatusSchema),
  purchaseOrderController.updatePurchaseOrderItemStatus,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/inventory/purchase-orders/{purchaseOrderId}/recalculate-status:
 *   post:
 *     tags: [Inventory - Purchase Orders]
 *     summary: Recalculate purchase order status based on current item statuses
 */
router.post(
  '/purchase-orders/:purchaseOrderId/recalculate-status',
  checkPermission('inventory:update'),
  purchaseOrderController.recalculateStatus,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/inventory/purchase-orders/{purchaseOrderId}/receive-all:
 *   post:
 *     tags: [Inventory - Purchase Orders]
 *     summary: Mark all items in a purchase order as RECEIVED
 */
router.post(
  '/purchase-orders/:purchaseOrderId/receive-all',
  checkPermission('inventory:update'),
  validateRequest(ReceiveAllItemsSchema),
  purchaseOrderController.receiveAllItems,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/inventory/purchase-orders/{poId}/receive-delivery:
 *   post:
 *     tags: [Inventory - Purchase Orders]
 *     summary: Receive what arrived now (a delta per item), with a mandatory Idempotency-Key per shipment
 */
// «Recibir artículo» del panel (hz:a66e7173:D14): el MISMO controlador y servicio que la tablet (suma lo que llegó ahora y, con el
// número de envío, un reintento por respuesta perdida contesta «ya entró» sin sumar otra vez). Aquí el número es OBLIGATORIO: sin él
// un reintento del panel sumaría dos veces.
const exigeNumeroDeEnvio: RequestHandler = (req, res, next) =>
  req.get('Idempotency-Key') === undefined
    ? void res.status(400).json({ success: false, message: 'Falta el número de envío (Idempotency-Key)' })
    : ((res.locals.recepcionDelPanel = true), next())
router.post(
  '/purchase-orders/:poId/receive-delivery',
  checkPermission('inventory:update'),
  exigeNumeroDeEnvio,
  purchaseOrderMobileController.receiveStock,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/inventory/purchase-orders/{poId}/receive-weighed-delivery:
 *   post:
 *     tags: [Inventory - Purchase Orders]
 *     summary: Same as receive-delivery, for a shipment weighed on a scale (items carry `pesadas`)
 */
// «Pesar en báscula» (hz:8c61d087:D1): lo mismo que `/receive-delivery`, con su propio nombre para que un SERVIDOR anterior conteste 404
// en vez de tirar las pesadas y recibir las cajas al peso estimado con «éxito» (pasaría sólo al regresar una versión).
router.post(
  '/purchase-orders/:poId/receive-weighed-delivery',
  checkPermission('inventory:update'),
  exigeNumeroDeEnvio,
  purchaseOrderMobileController.receiveStock,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/inventory/purchase-orders/{purchaseOrderId}/receive-none:
 *   post:
 *     tags: [Inventory - Purchase Orders]
 *     summary: Mark all items in a purchase order as NOT_PROCESSED
 */
router.post(
  '/purchase-orders/:purchaseOrderId/receive-none',
  checkPermission('inventory:update'),
  validateRequest(ReceiveNoItemsSchema),
  purchaseOrderController.receiveNoItems,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/inventory/purchase-orders/{purchaseOrderId}/labels:
 *   post:
 *     tags: [Inventory - Purchase Orders]
 *     summary: Generate labels for purchase order items
 */
router.post(
  '/purchase-orders/:purchaseOrderId/labels',
  checkPermission('inventory:read'),
  validateRequest(GenerateLabelsSchema),
  purchaseOrderController.generateLabels,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/inventory/purchase-orders/{purchaseOrderId}/pdf:
 *   get:
 *     tags: [Inventory - Purchase Orders]
 *     summary: Generate PDF for purchase order
 */
router.get('/purchase-orders/:purchaseOrderId/pdf', checkPermission('inventory:read'), purchaseOrderController.generatePDF)

// ── Factura del proveedor sobre la orden ──────────────────────────────────────
//
// La factura NO dice qué compraste: la orden ya lo sabe. Esto comprueba que te cobraron lo
// que pediste, y 🔴 NUNCA toca inventario ni costos — una diferencia se avisa vía
// `matchStatus`, no se corrige.
//
// Doble candado a propósito: el router entero ya exige INVENTORY_TRACKING (arriba), y esta
// ruta añade CFDI porque además lee un comprobante fiscal. Hoy ambos son PREMIUM; si algún
// día se separan, la ruta seguirá pidiendo las dos capacidades que de verdad usa.
router.get(
  '/purchase-orders/:purchaseOrderId/invoices',
  checkFeatureAccess('CFDI'),
  checkPermission('inventory:read'),
  purchaseOrderInvoiceController.listInvoices,
)
router.post(
  '/purchase-orders/:purchaseOrderId/invoices',
  checkFeatureAccess('CFDI'),
  checkPermission('inventory:update'),
  purchaseOrderInvoiceController.attachInvoice,
)

// Fase 2 — la factura que llegó SIN orden, y el aprendizaje de códigos del proveedor.
// Mismo doble candado: INVENTORY_TRACKING (router entero) + CFDI (lee un comprobante fiscal).
router.get('/supplier-invoices', checkFeatureAccess('CFDI'), checkPermission('inventory:read'), purchaseOrderInvoiceController.listAll)
router.get(
  '/supplier-invoices/inbox',
  checkFeatureAccess('CFDI'),
  checkPermission('inventory:read'),
  validateRequest(SupplierInvoiceInboxSchema),
  purchaseOrderInvoiceController.invoiceInbox,
)
router.get(
  '/supplier-invoices/catalog',
  checkFeatureAccess('CFDI'),
  checkPermission('inventory:read'),
  validateRequest(SupplierInvoiceCatalogSchema),
  purchaseOrderInvoiceController.inventoryCatalog,
)
router.get(
  '/supplier-invoices/:invoiceId/inventory',
  checkFeatureAccess('CFDI'),
  checkPermission('inventory:read'),
  purchaseOrderInvoiceController.previewInventory,
)
router.post(
  '/supplier-invoices/:invoiceId/inventory',
  checkFeatureAccess('CFDI'),
  checkPermission('inventory:create'),
  checkPermission('inventory:update'),
  validateRequest(SupplierInvoiceConfirmationSchema),
  purchaseOrderInvoiceController.confirmInventory,
)
router.post(
  '/supplier-invoices',
  checkFeatureAccess('CFDI'),
  checkPermission('inventory:update'),
  purchaseOrderInvoiceController.registerStandalone,
)
router.post(
  '/purchase-invoices/:invoiceId/lines/:lineId/identify',
  checkFeatureAccess('CFDI'),
  checkPermission('inventory:update'),
  validateRequest(SupplierInvoiceIdentificationSchema),
  purchaseOrderInvoiceController.identifyLine,
)

// ===========================================
// PRODUCT LABELS ROUTES
// ===========================================

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/inventory/product-labels:
 *   post:
 *     tags: [Inventory - Product Labels]
 *     summary: Generate barcode labels for products
 */
router.post(
  '/product-labels',
  checkPermission('inventory:read'),
  validateRequest(GenerateProductLabelsSchema),
  productLabelController.generateProductLabels,
)

// ===========================================
// ALERTS ROUTES
// ===========================================

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/inventory/alerts:
 *   get:
 *     tags: [Inventory - Alerts]
 *     summary: Get all alerts
 */
router.get('/alerts', checkPermission('inventory:read'), validateRequest(GetAlertsQuerySchema), alertController.getAlerts)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/inventory/alerts/count:
 *   get:
 *     tags: [Inventory - Alerts]
 *     summary: Get active alerts count
 */
router.get('/alerts/count', checkPermission('inventory:read'), alertController.getActiveAlertsCount)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/inventory/alerts/by-category:
 *   get:
 *     tags: [Inventory - Alerts]
 *     summary: Get alerts by category
 */
router.get('/alerts/by-category', checkPermission('inventory:read'), alertController.getAlertsByCategory)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/inventory/alerts/{alertId}/acknowledge:
 *   post:
 *     tags: [Inventory - Alerts]
 *     summary: Acknowledge an alert
 */
router.post(
  '/alerts/:alertId/acknowledge',
  checkPermission('inventory:update'),
  validateRequest(AcknowledgeAlertSchema),
  alertController.acknowledgeAlert,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/inventory/alerts/{alertId}/resolve:
 *   post:
 *     tags: [Inventory - Alerts]
 *     summary: Resolve an alert
 */
router.post(
  '/alerts/:alertId/resolve',
  checkPermission('inventory:update'),
  validateRequest(ResolveAlertSchema),
  alertController.resolveAlert,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/inventory/alerts/{alertId}/dismiss:
 *   post:
 *     tags: [Inventory - Alerts]
 *     summary: Dismiss an alert
 */
router.post('/alerts/:alertId/dismiss', checkPermission('inventory:update'), alertController.dismissAlert)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/inventory/raw-materials/{rawMaterialId}/alerts:
 *   get:
 *     tags: [Inventory - Alerts]
 *     summary: Get alert history for a raw material
 */
router.get('/raw-materials/:rawMaterialId/alerts', checkPermission('inventory:read'), alertController.getAlertHistory)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/inventory/alerts/stats:
 *   get:
 *     tags: [Inventory - Alerts]
 *     summary: Get alert statistics
 */
router.get('/alerts/stats', checkPermission('inventory:read'), alertController.getAlertStats)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/inventory/alerts:
 *   post:
 *     tags: [Inventory - Alerts]
 *     summary: Create manual alert
 */
router.post('/alerts', checkPermission('inventory:create'), alertController.createManualAlert)

// ===========================================
// REPORTS ROUTES
// ===========================================

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/inventory/reports/pmix:
 *   get:
 *     tags: [Inventory - Reports]
 *     summary: Get Product Mix (PMIX) report
 */
router.get('/reports/pmix', checkPermission('inventory:read'), validateRequest(GetPMIXReportSchema), reportController.getPMIXReport)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/inventory/reports/profitability:
 *   get:
 *     tags: [Inventory - Reports]
 *     summary: Get profitability report
 */
router.get(
  '/reports/profitability',
  checkPermission('inventory:read'),
  validateRequest(GetProfitabilityReportSchema),
  reportController.getProfitabilityReport,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/inventory/reports/ingredient-usage:
 *   get:
 *     tags: [Inventory - Reports]
 *     summary: Get ingredient usage report
 */
router.get(
  '/reports/ingredient-usage',
  checkPermission('inventory:read'),
  validateRequest(GetIngredientUsageReportSchema),
  reportController.getIngredientUsageReport,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/inventory/reports/stock-coverage:
 *   get:
 *     tags: [Inventory - Reports]
 *     summary: Days of stock coverage per raw material at the current consumption rate
 */
router.get(
  '/reports/stock-coverage',
  checkPermission('inventory:read'),
  validateRequest(GetStockCoverageReportSchema),
  reportController.getStockCoverageReport,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/inventory/reports/cost-variance:
 *   get:
 *     tags: [Inventory - Reports]
 *     summary: Get cost variance report
 */
router.get('/reports/cost-variance', checkPermission('inventory:read'), reportController.getCostVarianceReport)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/inventory/reports/valuation:
 *   get:
 *     tags: [Inventory - Reports]
 *     summary: Get inventory valuation report
 */
router.get('/reports/valuation', checkPermission('inventory:read'), reportController.getInventoryValuation)

// ===========================================
// PRODUCT WIZARD ROUTES (NEW)
// ===========================================

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/products/wizard/step1:
 *   post:
 *     tags: [Inventory - Product Wizard]
 *     summary: Wizard Step 1 - Create basic product
 */
router.post(
  '/wizard/step1',
  checkPermission('inventory:create'),
  validateRequest(ProductWizardStep1Schema),
  productWizardController.createProductStep1,
)

/**
 * @openapi
 * /api/v1/dashboard/products/{productId}/wizard/step2:
 *   post:
 *     tags: [Inventory - Product Wizard]
 *     summary: Wizard Step 2 - Configure inventory type
 */
router.post(
  '/products/:productId/wizard/step2',
  checkPermission('inventory:update'),
  validateRequest(ProductWizardStep2Schema),
  productWizardController.configureInventoryStep2,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/products/{productId}/wizard/step3-simple:
 *   post:
 *     tags: [Inventory - Product Wizard]
 *     summary: Wizard Step 3A - Setup simple stock (retail/jewelry)
 */
router.post(
  '/products/:productId/wizard/step3-simple',
  checkPermission('inventory:update'),
  validateRequest(ProductWizardStep3SimpleStockSchema),
  productWizardController.setupSimpleStockStep3,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/products/{productId}/wizard/step3-recipe:
 *   post:
 *     tags: [Inventory - Product Wizard]
 *     summary: Wizard Step 3B - Setup recipe (restaurants)
 */
router.post(
  '/products/:productId/wizard/step3-recipe',
  checkPermission('inventory:update'),
  validateRequest(ProductWizardStep3RecipeSchema),
  productWizardController.setupRecipeStep3,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/inventory/products/{productId}/wizard:
 *   put:
 *     tags: [Inventory - Product Wizard]
 *     summary: Edita un producto con sus existencias o su receta en una sola petición (todo o nada)
 */
router.put(
  '/products/:productId/wizard',
  // Los dos que pedían por separado el PUT del producto y los pasos del asistente, leídos juntos.
  checkTodosLosPermisos(
    ['menu:update', 'inventory:update'],
    'Tu puesto no puede cambiar este producto con su inventario. Pídeselo a un administrador.',
  ),
  edicionSinCosto(body => ({ campos: body?.product, metodo: body?.inventory?.method })),
  validateRequest(EditProductWithInventorySchema),
  productWizardController.editProductWithInventory,
)

/**
 * @openapi
 * /api/v1/dashboard/products/{productId}/wizard/progress:
 *   get:
 *     tags: [Inventory - Product Wizard]
 *     summary: Get wizard progress for a product
 */
router.get(
  '/products/:productId/wizard/progress',
  checkPermission('inventory:read'),
  validateRequest(GetWizardProgressSchema),
  productWizardController.getWizardProgress,
)

// ===========================================
// PRODUCT INVENTORY STATUS ROUTES (NEW)
// ===========================================

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/products/{productId}/inventory-status:
 *   get:
 *     tags: [Inventory - Product Status]
 *     summary: Get inventory status for a product
 */
router.get('/products/:productId/inventory-status', checkPermission('inventory:read'), productWizardController.getProductInventoryStatus)

/**
 * @openapi
 * /api/v1/dashboard/products/{productId}/inventory-method:
 *   get:
 *     tags: [Inventory - Product Status]
 *     summary: Get inventory method for a product
 */
router.get('/products/:productId/inventory-method', checkPermission('inventory:read'), productWizardController.getProductInventoryMethod)

/**
 * @openapi
 * /api/v1/dashboard/products/{productId}/inventory-method:
 *   put:
 *     tags: [Inventory - Product Status]
 *     summary: Set inventory method for a product
 */
router.put(
  '/products/:productId/inventory-method',
  checkPermission('inventory:update'),
  edicionSinCosto(),
  validateRequest(SetProductInventoryMethodSchema),
  productWizardController.setProductInventoryMethod,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/products/{productId}/switch-inventory-method:
 *   post:
 *     tags: [Inventory - Product Status]
 *     summary: Switch inventory method (auto-conversion between QUANTITY ↔ RECIPE)
 *     description: Automatically removes old configuration and switches to new inventory method
 */
router.post(
  '/products/:productId/switch-inventory-method',
  checkPermission('inventory:update'),
  edicionSinCosto(),
  validateRequest(SetProductInventoryMethodSchema), // Requires inventoryMethod in body (QUANTITY or RECIPE)
  productWizardController.switchInventoryMethod,
)

// ===========================================
// PRODUCT INVENTORY (QUANTITY TRACKING) ROUTES
// ===========================================

// `POST /products/:productId/adjust-stock` se registra ARRIBA, antes del candado general (D2, 18-nov-2026).

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/inventory/products/{productId}/movements:
 *   get:
 *     tags: [Inventory - Product Stock]
 *     summary: Get stock movements for a product with QUANTITY tracking
 *     description: View audit trail of stock changes for products using simple count-based inventory
 */
router.get(
  '/products/:productId/movements',
  checkPermission('inventory:read'),
  validateRequest(ProductIdParamsSchema),
  productInventoryController.getInventoryMovementsHandler,
)

// ===========================================
// COST RECALCULATION ROUTES (NEW)
// ===========================================

/**
 * @openapi
 * /api/v1/dashboard/raw-materials/{rawMaterialId}/preview-cost-change:
 *   get:
 *     tags: [Inventory - Cost Management]
 *     summary: Preview cost change impact (what-if analysis)
 */
router.get(
  '/raw-materials/:rawMaterialId/preview-cost-change',
  checkPermission('inventory:read'),
  validateRequest(PreviewCostChangeSchema),
  productWizardController.previewCostChange,
)

/**
 * @openapi
 * /api/v1/dashboard/raw-materials/{rawMaterialId}/trigger-cost-recalculation:
 *   post:
 *     tags: [Inventory - Cost Management]
 *     summary: Trigger cost recalculation for affected recipes
 */
router.post(
  '/raw-materials/:rawMaterialId/trigger-cost-recalculation',
  checkPermission('inventory:update'),
  validateRequest(TriggerCostRecalculationSchema),
  productWizardController.triggerCostRecalculation,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/inventory/stale-recipes:
 *   get:
 *     tags: [Inventory - Cost Management]
 *     summary: Get recipes with stale costs
 */
router.get(
  '/stale-recipes',
  checkPermission('inventory:read'),
  validateRequest(VenueIdParamsSchema),
  productWizardController.getStaleRecipes,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/inventory/recalculate-stale-recipes:
 *   post:
 *     tags: [Inventory - Cost Management]
 *     summary: Recalculate all stale recipes
 */
router.post(
  '/recalculate-stale-recipes',
  checkPermission('inventory:update'),
  validateRequest(VenueIdParamsSchema),
  productWizardController.recalculateStaleRecipes,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/inventory/recalculate-all-recipes:
 *   post:
 *     tags: [Inventory - Cost Management]
 *     summary: Force recalculation of all recipes
 */
router.post(
  '/recalculate-all-recipes',
  checkPermission('inventory:update'),
  validateRequest(VenueIdParamsSchema),
  productWizardController.recalculateAllRecipes,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/inventory/recipe-cost-variances:
 *   get:
 *     tags: [Inventory - Cost Management]
 *     summary: Get recipes with cost variances (poor margins)
 */
router.get(
  '/recipe-cost-variances',
  checkPermission('inventory:read'),
  validateRequest(GetRecipeCostVariancesSchema),
  productWizardController.getRecipeCostVariances,
)

// ===========================================
// GLOBAL INVENTORY MOVEMENTS (SQUARE STYLE)
// ===========================================

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/inventory/movements:
 *   get:
 *     tags: [Inventory - Movements]
 *     summary: Get unified global inventory movements (Products + Raw Materials)
 */
router.get(
  '/movements',
  checkPermission('inventory:read'),
  validateRequest(GetGlobalMovementsQuerySchema),
  productInventoryController.getGlobalMovementsHandler,
)

// ===========================================
// STOCK COUNTS (READ-ONLY AUDIT VIEW)
// ===========================================
// Stock counts are created by the mobile POS apps (iOS/Android).
// The dashboard provides READ-ONLY access so accountants and managers
// can audit the history. No create/update/delete endpoints here on
// purpose — those live under /api/v1/mobile/.

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/inventory/stock-counts:
 *   get:
 *     tags: [Inventory - Stock Counts]
 *     summary: List stock counts for a venue (read-only audit)
 *     parameters:
 *       - in: query
 *         name: status
 *         description: APPLYING no se expone — se mapea a IN_PROGRESS para los clientes.
 *         schema: { type: string, enum: [IN_PROGRESS, COMPLETED, CANCELLED] }
 *       - in: query
 *         name: type
 *         schema: { type: string, enum: [CYCLE, FULL] }
 *       - in: query
 *         name: startDate
 *         schema: { type: string, format: date-time }
 *       - in: query
 *         name: endDate
 *         schema: { type: string, format: date-time }
 *       - in: query
 *         name: page
 *         schema: { type: integer, default: 1 }
 *       - in: query
 *         name: pageSize
 *         description: El servidor RECORTA a 100 (STOCK_COUNT_PAGE_MAX); pedir más no falla, devuelve 100.
 *         schema: { type: integer, default: 50, maximum: 100 }
 */
router.get('/stock-counts', checkPermission('inventory:read'), stockCountController.listStockCounts)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/inventory/stock-counts/{countId}:
 *   get:
 *     tags: [Inventory - Stock Counts]
 *     summary: Get a single stock count with its items (read-only audit)
 */
router.get('/stock-counts/:countId', checkPermission('inventory:read'), stockCountController.getStockCount)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/inventory/stock-counts/{countId}/cancel:
 *   post:
 *     tags: [Inventory - Stock Counts]
 *     summary: Cancel an in-progress stock count ("dejarlo ir"). Never touches inventory.
 *     description: Only IN_PROGRESS counts can be cancelled. A completed count already adjusted stock (409); a count being applied must finish first (409).
 *     responses:
 *       200: { description: Count cancelled }
 *       404: { description: Not found in this venue }
 *       409: { description: Not cancellable in its current status }
 */
router.post('/stock-counts/:countId/cancel', checkPermission('inventory:update'), stockCountController.cancelStockCount)

// ===========================================
// INTER-VENUE RAW-MATERIAL TRANSFERS
// ===========================================
// Deliberately separate from legacy /transfers (mobile audit) and
// /stock/transfers (serialized inventory custody).

router.get(
  '/inter-venue-transfers/consolidated',
  checkPermission('inventory-transfers:read'),
  validateRequest(ConsolidatedInterVenueInventorySchema),
  interVenueTransferController.consolidatedInventory,
)
router.get(
  '/inter-venue-transfers',
  checkPermission('inventory-transfers:read'),
  validateRequest(ListInterVenueTransfersSchema),
  interVenueTransferController.listTransfers,
)
// CEDIS fase 2 (hz:5e629f81:D4). Antes de `/:transferId`, o Express la tomaría por un traslado llamado «destination-areas».
router.get(
  '/inter-venue-transfers/destination-areas',
  checkPermission('inventory-transfers:request'),
  validateRequest(TransferDestinationAreasSchema),
  interVenueTransferController.listDestinationAreas,
)
router.get(
  '/inter-venue-transfers/supplied-by-area',
  checkPermission('inventory-transfers:read'),
  validateRequest(SuppliedByAreaSchema),
  interVenueTransferController.suppliedByArea,
)
router.get(
  '/inter-venue-transfers/:transferId/remission',
  checkPermission('inventory-transfers:read'),
  validateRequest(GetInterVenueTransferSchema),
  interVenueTransferController.getRemission,
)
router.get(
  '/inter-venue-transfers/:transferId',
  checkPermission('inventory-transfers:read'),
  validateRequest(GetInterVenueTransferSchema),
  interVenueTransferController.getTransfer,
)
router.post(
  '/inter-venue-transfers',
  checkPermission('inventory-transfers:request'),
  validateRequest(CreateInterVenueTransferSchema),
  interVenueTransferController.createTransfer,
)
router.post(
  '/inter-venue-transfers/:transferId/approve',
  checkPermission('inventory-transfers:approve'),
  validateRequest(TransferActionSchema),
  interVenueTransferController.approveTransfer,
)
router.post(
  '/inter-venue-transfers/:transferId/reject',
  checkPermission('inventory-transfers:approve'),
  validateRequest(TransferDecisionSchema),
  interVenueTransferController.rejectTransfer,
)
router.post(
  '/inter-venue-transfers/:transferId/cancel',
  checkInterVenueTransferCancelPermission,
  validateRequest(TransferDecisionSchema),
  interVenueTransferController.cancelTransfer,
)
// hz:35560d5d:D1: la `Idempotency-Key` de despachar, recibir y cerrar diferencia la resuelve SÓLO el servicio (candado del traslado y
// único por traslado; el controlador exige el header). El control HTTP genérico era un segundo dueño: tras una caída dejaba la llave
// «en curso» 24 h, guardaba por la plantilla de la ruta (la misma llave en otro traslado contestaba lo del primero) y su 409 tenía
// otro formato. Prueba: tests/unit/routes/interVenueTransfer.unSoloDuenoDeLaLlave.test.ts.
router.post(
  '/inter-venue-transfers/:transferId/dispatch',
  checkPermission('inventory-transfers:dispatch'),
  validateRequest(DispatchInterVenueTransferSchema),
  interVenueTransferController.dispatchTransfer,
)
router.post(
  '/inter-venue-transfers/:transferId/receive',
  checkPermission('inventory-transfers:receive'),
  validateRequest(ReceiveInterVenueTransferSchema),
  interVenueTransferController.receiveTransfer,
)
router.post(
  '/inter-venue-transfers/:transferId/resolve-variance',
  checkPermission('inventory-transfers:receive'),
  validateRequest(ResolveInterVenueTransferVarianceSchema),
  interVenueTransferController.resolveVariance,
)

// ===========================================
// INVENTORY TRANSFERS (READ-ONLY AUDIT VIEW)
// ===========================================
// Inventory transfers are created by the mobile POS apps.
// Dashboard only exposes read endpoints for auditing.

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/inventory/transfers:
 *   get:
 *     tags: [Inventory - Transfers]
 *     summary: List inventory transfers for a venue (read-only audit)
 *     parameters:
 *       - in: query
 *         name: status
 *         schema: { type: string, enum: [DRAFT, IN_TRANSIT, COMPLETED, CANCELLED] }
 *       - in: query
 *         name: search
 *         schema: { type: string }
 *       - in: query
 *         name: startDate
 *         schema: { type: string, format: date-time }
 *       - in: query
 *         name: endDate
 *         schema: { type: string, format: date-time }
 *       - in: query
 *         name: page
 *         schema: { type: integer, default: 1 }
 *       - in: query
 *         name: pageSize
 *         schema: { type: integer, default: 50 }
 */
router.get('/transfers', checkPermission('inventory:read'), inventoryTransferController.listTransfers)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/inventory/transfers/{transferId}:
 *   get:
 *     tags: [Inventory - Transfers]
 *     summary: Get a single transfer with its items (read-only audit)
 */
router.get('/transfers/:transferId', checkPermission('inventory:read'), inventoryTransferController.getTransfer)

// ===========================================
// AUTO-REORDER (PREMIUM AUTO_REORDER)
// ===========================================

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/inventory/auto-reorder:
 *   get:
 *     tags: [Inventory - Auto-Reorder]
 *     summary: Get auto-reorder settings and live preview
 */
router.get('/auto-reorder', checkPermission('inventory:read'), autoReorderController.getSettings)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/inventory/auto-reorder:
 *   put:
 *     tags: [Inventory - Auto-Reorder]
 *     summary: Update auto-reorder settings (PREMIUM)
 */
router.put(
  '/auto-reorder',
  checkFeatureAccess('AUTO_REORDER'),
  checkPermission('inventory:update'),
  validateRequest(autoReorderController.updateAutoReorderSchema),
  autoReorderController.updateSettings,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/inventory/auto-reorder/run-now:
 *   post:
 *     tags: [Inventory - Auto-Reorder]
 *     summary: Execute auto-reorder immediately (PREMIUM)
 */
router.post('/auto-reorder/run-now', checkFeatureAccess('AUTO_REORDER'), checkPermission('inventory:update'), autoReorderController.runNow)

export default router
