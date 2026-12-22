import { Router } from 'express'
import { checkPermission } from '../../middlewares/checkPermission.middleware'
import { validateRequest } from '../../middlewares/validation'
import * as controller from '../../controllers/dashboard/creditPack.dashboard.controller'
import {
  createCreditPackSchema,
  updateCreditPackSchema,
  packIdParamsSchema,
  customerIdParamsSchema,
  redeemBodySchema,
  adjustBodySchema,
  refundBodySchema,
  changeExpirationBodySchema,
  purchasesQuerySchema,
  transactionsQuerySchema,
} from '../../schemas/dashboard/creditPack.schema'
import { fichaJuntadaEnRuta } from '../../middlewares/fichaJuntada.middleware'
import { loSuyoYaHecho } from '../../services/credits/llaveDelMovimiento'

// ==========================================
// CREDIT PACK ROUTES (Permission-gated)
// ==========================================

const router = Router({ mergeParams: true })
// hz:95925cb6:D13: leer una ficha juntada lleva a la que quedó; cambiarla a mano responde «Ábrela de nuevo» (409).
router.param('customerId', fichaJuntadaEnRuta)

// ---- Purchases (MUST be before /:packId to avoid shadowing) ----

router.get('/purchases', checkPermission('creditPacks:read'), validateRequest(purchasesQuerySchema), controller.getPurchases)

router.get(
  '/purchases/:customerId',
  checkPermission('creditPacks:read'),
  validateRequest(customerIdParamsSchema),
  controller.getCustomerPurchases,
)

router.post(
  '/purchases/:purchaseId/refund',
  checkPermission('creditPacks:delete'),
  validateRequest(refundBodySchema),
  controller.refundPurchase,
)

// Corregir el vencimiento es administrar, como «Ajustar» (hz:c222f6db:D2).
router.put(
  '/purchases/:purchaseId/expiration',
  checkPermission('creditPacks:update'),
  validateRequest(changeExpirationBodySchema),
  controller.changeExpiration,
)

// ---- Transactions (MUST be before /:packId to avoid shadowing) ----

router.get('/transactions', checkPermission('creditPacks:read'), validateRequest(transactionsQuerySchema), controller.getTransactions)

// ---- Balances (MUST be before /:packId to avoid shadowing) ----

// Canjear una sesión es OPERAR, no administrar el catálogo — mismo permiso acotado que
// usa el POS (`creditPacks:redeem`). Nadie pierde acceso: `creditPacks:update` lo implica
// vía PERMISSION_DEPENDENCIES, y MANAGER+ entra por el wildcard `creditPacks:*`.
// El `adjust` de abajo SÍ se queda en `:update`: corregir un saldo a mano es administrar.
// `loSuyoYaHecho` va antes del permiso en los dos: repetir lo que uno ya hizo no lo vuelve a pedir.
router.post(
  '/balances/:balanceId/redeem',
  loSuyoYaHecho('REDEEM'),
  checkPermission('creditPacks:redeem'),
  validateRequest(redeemBodySchema),
  controller.redeemItem,
)

router.post(
  '/balances/:balanceId/adjust',
  loSuyoYaHecho('ADJUST'),
  checkPermission('creditPacks:update'),
  validateRequest(adjustBodySchema),
  controller.adjustBalance,
)

// ---- CRUD ----

router.get('/', checkPermission('creditPacks:read'), controller.getCreditPacks)

router.post('/', checkPermission('creditPacks:create'), validateRequest(createCreditPackSchema), controller.createCreditPack)

router.get('/:packId', checkPermission('creditPacks:read'), validateRequest(packIdParamsSchema), controller.getCreditPackById)

router.patch('/:packId', checkPermission('creditPacks:update'), validateRequest(updateCreditPackSchema), controller.updateCreditPack)

router.delete('/:packId', checkPermission('creditPacks:delete'), validateRequest(packIdParamsSchema), controller.deactivateCreditPack)

export default router
