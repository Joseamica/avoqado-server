import { sinNombresDeReservas } from '../product.dashboard.controller'
import { Request, Response, NextFunction } from 'express'
import * as productWizardService from '../../../services/dashboard/productWizard.service'
import * as productInventoryService from '../../../services/dashboard/productInventoryIntegration.service'
import * as costRecalculationService from '../../../services/dashboard/costRecalculationTrigger.service'
import * as recipeRecalculationService from '../../../services/dashboard/recipeRecalculation.service'
import logger from '@/config/logger'
import { requestIsSuperAdmin } from '@/middlewares/checkFeatureAccess.middleware'
import { veLosCostos } from '@/middlewares/ocultarCostos.middleware'
import { canAccessFeature, hasPermission, type UserAccess } from '@/services/access/access.service'
import { resolveLegacyCatalogActor } from '@/services/master-catalog/catalogGovernance.service'

/**
 * Check if venue should use inventory (recommendations)
 */
export async function shouldUseInventory(req: Request, res: Response, next: NextFunction) {
  try {
    const { venueId } = req.params

    // Mismo criterio que el candado de plan: superadmin de verdad y sin suplantar (con suplantación el token trae el rol suplantado).
    const quienPreguntaEsSuperadmin = await requestIsSuperAdmin((req as any).authContext)
    // El acceso EFECTIVO que dejó `verifyAccess` en la ruta (marca blanca y suplantación ya resueltas): la opción de piezas sólo se ofrece a
    // quien puede guardarla sin Premium, con los mismos permisos que pide el alta (Codex r11 #2).
    const acceso = (req as any).access as UserAccess | undefined
    // Encargo 27fd34 (Codex r13 #2 de na1d52b5): una sesión de soporte «ver como» es SIEMPRE de sólo lectura (`impersonationGuard`
    // rechaza todo lo que no sea lectura); los permisos del rol simulado no la dejan guardar.
    const esDeSoloLectura = (req as any).authContext?.isImpersonating === true
    // Encargo 27fd34 (Codex r1 #2): lo que pide el alta CON inventario en cualquier plan (`inventory:update` con la función de marca
    // blanca, `permisoEfectivoSiLlevaInventario`). Con Premium basta; sin Premium, además el del alta normal.
    const puedeGuardarConInventario = esDeSoloLectura
      ? false
      : acceso
        ? hasPermission(acceso, 'inventory:update') && canAccessFeature(acceso, 'AVOQADO_INVENTORY').allowed
        : undefined
    const puedeGuardarPiezasSinPremium =
      puedeGuardarConInventario === undefined
        ? undefined
        : puedeGuardarConInventario && hasPermission(acceso!, 'menu:create') && canAccessFeature(acceso!, 'AVOQADO_MENU').allowed
    const recommendations = await productInventoryService.shouldProductUseInventory(venueId, {
      quienPreguntaEsSuperadmin,
      puedeGuardarPiezasSinPremium,
      puedeGuardarConInventario,
    })

    res.json({
      success: true,
      data: recommendations,
    })
  } catch (error) {
    next(error)
  }
}

/**
 * Wizard Step 1: Create basic product
 */
export async function createProductStep1(req: Request, res: Response, next: NextFunction) {
  try {
    const { venueId } = req.params
    const data = req.body

    const result = await productWizardService.createProductStep1(
      venueId,
      data,
      resolveLegacyCatalogActor(req.authContext!.userId, Boolean(req.authContext?.isImpersonating)),
    )

    res.status(201).json({
      success: true,
      message: result.message,
      data: result,
    })
  } catch (error) {
    next(error)
  }
}

/**
 * Wizard Step 2: Configure inventory method
 */
export async function configureInventoryStep2(req: Request, res: Response, next: NextFunction) {
  try {
    const { venueId, productId } = req.params
    const data = req.body

    const result = await productWizardService.configureInventoryStep2(venueId, productId, data)

    res.json({
      success: true,
      message: result.message,
      data: result,
    })
  } catch (error) {
    next(error)
  }
}

/**
 * Wizard Step 3A: Setup quantity tracking (for retail/jewelry)
 */
export async function setupSimpleStockStep3(req: Request, res: Response, next: NextFunction) {
  try {
    const { venueId, productId } = req.params
    const data = req.body

    const result = await productWizardService.setupSimpleStockStep3(venueId, productId, data)

    res.json({
      success: true,
      message: result.message,
      data: result,
    })
  } catch (error) {
    next(error)
  }
}

/**
 * Wizard Step 3B: Setup recipe (for restaurants)
 */
export async function setupRecipeStep3(req: Request, res: Response, next: NextFunction) {
  try {
    const { venueId, productId } = req.params
    const data = req.body

    const result = await productWizardService.setupRecipeStep3(venueId, productId, data)

    res.json({
      success: true,
      message: result.message,
      data: result,
    })
  } catch (error) {
    next(error)
  }
}

/**
 * Get wizard progress for a product
 */
export async function getWizardProgress(req: Request, res: Response, next: NextFunction) {
  try {
    const { venueId, productId } = req.params

    const progress = await productWizardService.getWizardProgress(venueId, productId)

    res.json({
      success: true,
      data: progress,
    })
  } catch (error) {
    next(error)
  }
}

/**
 * All-in-one: Create product with inventory in single call
 */
export async function createProductWithInventory(req: Request, res: Response, next: NextFunction) {
  try {
    const { venueId } = req.params
    const data = req.body

    const result = await productWizardService.createProductWithInventory(
      venueId,
      data,
      resolveLegacyCatalogActor(req.authContext!.userId, Boolean(req.authContext?.isImpersonating)),
    )

    res.status(201).json({
      success: true,
      message: result.message,
      data: result,
    })
  } catch (error) {
    next(error)
  }
}

/**
 * La ventana del producto: el producto con sus existencias o su receta, en una sola petición.
 */
export async function editProductWithInventory(req: Request, res: Response, next: NextFunction) {
  try {
    const { venueId, productId } = req.params
    const actor = resolveLegacyCatalogActor(req.authContext!.userId, Boolean(req.authContext?.isImpersonating))
    const data = await productWizardService.editProductWithInventory(venueId, productId, req.body, actor, await veLosCostos(req))
    res.json({ success: true, message: 'Producto guardado', data })
  } catch (error) {
    next(await sinNombresDeReservas(req, error))
  }
}

/**
 * Get product inventory status
 */
export async function getProductInventoryStatus(req: Request, res: Response, next: NextFunction) {
  try {
    const { venueId, productId } = req.params

    const status = await productInventoryService.getProductInventoryStatus(venueId, productId)

    res.json({
      success: true,
      data: status,
    })
  } catch (error) {
    next(error)
  }
}

/**
 * Get product inventory method
 */
export async function getProductInventoryMethod(req: Request, res: Response, next: NextFunction) {
  try {
    const { venueId, productId } = req.params

    const inventoryMethod = await productInventoryService.getProductInventoryMethod(productId, venueId)

    res.json({
      success: true,
      data: { inventoryMethod },
    })
  } catch (error) {
    next(error)
  }
}

/**
 * Set product inventory method
 */
export async function setProductInventoryMethod(req: Request, res: Response, next: NextFunction) {
  try {
    const { venueId, productId } = req.params
    const { inventoryMethod } = req.body

    const result = await productInventoryService.setProductInventoryMethod(venueId, productId, inventoryMethod, {
      staffId: req.authContext?.userId,
    })

    res.json({
      success: true,
      message: result.message,
      data: result,
    })
  } catch (error) {
    next(error)
  }
}

/**
 * Preview cost change impact (what-if analysis)
 */
export async function previewCostChange(req: Request, res: Response, next: NextFunction) {
  try {
    const { rawMaterialId } = req.params
    const { proposedNewCost } = req.query

    if (!proposedNewCost) {
      return res.status(400).json({
        success: false,
        error: 'proposedNewCost is required',
      })
    }

    const preview = await costRecalculationService.previewCostChange(rawMaterialId, Number(proposedNewCost))

    res.json({
      success: true,
      data: preview,
    })
  } catch (error) {
    next(error)
  }
}

/**
 * Trigger cost recalculation (called when costPerUnit changes)
 */
export async function triggerCostRecalculation(req: Request, res: Response, next: NextFunction) {
  try {
    const { rawMaterialId } = req.params
    const { oldCost, newCost } = req.body

    const result = await costRecalculationService.onRawMaterialCostChange(rawMaterialId, oldCost, newCost)

    res.json({
      success: true,
      data: result,
    })
  } catch (error) {
    next(error)
  }
}

/**
 * Get stale recipes (ingredients updated more recently than recipe)
 */
export async function getStaleRecipes(req: Request, res: Response, next: NextFunction) {
  try {
    const { venueId } = req.params

    const staleRecipes = await recipeRecalculationService.getStaleRecipes(venueId)

    res.json({
      success: true,
      data: staleRecipes,
    })
  } catch (error) {
    next(error)
  }
}

/**
 * Recalculate all stale recipes
 */
export async function recalculateStaleRecipes(req: Request, res: Response, next: NextFunction) {
  try {
    const { venueId } = req.params

    const result = await recipeRecalculationService.recalculateStaleRecipes(venueId)

    res.json({
      success: true,
      message: result.message,
      data: result,
    })
  } catch (error) {
    next(error)
  }
}

/**
 * Force recalculation of all recipes (maintenance)
 */
export async function recalculateAllRecipes(req: Request, res: Response, next: NextFunction) {
  try {
    const { venueId } = req.params

    const result = await recipeRecalculationService.recalculateAllRecipes(venueId)

    res.json({
      success: true,
      message: result.message,
      data: result,
    })
  } catch (error) {
    next(error)
  }
}

/**
 * Get recipes with cost variances (poor margins)
 */
export async function getRecipeCostVariances(req: Request, res: Response, next: NextFunction) {
  try {
    const { venueId } = req.params
    const { minVariancePercentage, sort } = req.query

    const result = await recipeRecalculationService.getRecipeCostVariances(venueId, {
      minVariancePercentage:
        minVariancePercentage === undefined || minVariancePercentage === '' ? undefined : Number(minVariancePercentage),
      sort: sort as 'highest' | 'lowest' | 'alphabetical' | undefined,
    })

    res.json({
      success: true,
      data: result,
    })
  } catch (error) {
    next(error)
  }
}

/**
 * Switch inventory method (auto-conversion)
 * Handles conversion between QUANTITY ↔ RECIPE
 */
export async function switchInventoryMethod(req: Request, res: Response, next: NextFunction) {
  try {
    logger.info('🔧 [DEBUG] Controller req.params:', req.params)
    logger.info('🔧 [DEBUG] Controller req.body:', req.body)

    const { venueId, productId } = req.params
    const { inventoryMethod } = req.body

    if (!inventoryMethod) {
      return res.status(400).json({
        success: false,
        error: 'inventoryMethod is required (QUANTITY or RECIPE)',
      })
    }

    const result = await productWizardService.switchInventoryMethod(venueId, productId, inventoryMethod, undefined, await veLosCostos(req))

    res.json({
      success: true,
      message: result.message,
      data: result,
    })
  } catch (error) {
    next(error)
  }
}
