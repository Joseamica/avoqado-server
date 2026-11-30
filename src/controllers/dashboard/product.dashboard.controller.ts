import { Request, Response, NextFunction } from 'express'
import * as productService from '../../services/dashboard/product.dashboard.service'
import AppError from '../../errors/AppError'
import logger from '../../config/logger'
import { toLegacyProductPayload } from '../../utils/legacyProductPayload'
import { resolveLegacyCatalogActor } from '../../services/master-catalog/catalogGovernance.service'
import { estadoIvaPorProducto } from '../../services/fiscal/encendidoIva.service'
import { listaJsonEnTandas } from '../../utils/enTandas'

/**
 * Cómo lee la query el listado de productos. La terminal arma con esto su llave de caché (D20): una opción nueva aquí entra
 * sola a la llave y nunca se sirve la copia de otra combinación.
 */
export const opcionesDelListadoDeProductos = (req: Request) => {
  const { includeRecipe, includeModifiers, includePricingPolicy, categoryId, orderBy } = req.query
  // The modifier + recipe trees default ON (backward-compatible — this list always loaded them).
  // Callers that only need id/name/price opt OUT with ?includeRecipe=false / ?includeModifiers=false
  // to skip the deep includes (big speed win on large catalogs). Only an explicit 'false' turns it off.
  return {
    includeRecipe: includeRecipe !== 'false',
    includeModifiers: includeModifiers !== 'false',
    includePricingPolicy: includePricingPolicy === 'true',
    categoryId: categoryId as string | undefined,
    orderBy: (orderBy === 'name' ? 'name' : 'displayOrder') as 'name' | 'displayOrder',
  }
}

/**
 * Cuerpo común del listado de productos: lo usan el panel (`getProductsHandler`) y la terminal
 * (`menu.tpv.controller.getProducts`, que le suma `catalogAt`). Devuelve el sobre
 * `{ message, data, correlationId }` tal cual lo responde el panel.
 */
export const buildProductsListResponse = async (req: Request) => {
  const { venueId } = req.params
  const { categoryId, orderBy } = req.query
  const correlationId = (req as any).correlationId
  const opciones = opcionesDelListadoDeProductos(req)

  logger.info(`Fetching products for venue ${venueId}`, {
    correlationId,
    includeRecipe: opciones.includeRecipe,
    includeModifiers: opciones.includeModifiers,
    includePricingPolicy: opciones.includePricingPolicy,
    categoryId: categoryId || undefined,
    orderBy: orderBy || 'displayOrder',
  })

  const products = await productService.getProducts(venueId, opciones)

  return {
    message: `Products for venue ${venueId}`,
    data: products.map(toLegacyProductPayload),
    correlationId,
  }
}

/**
 * Get all products for a venue
 */
export const getProductsHandler = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const { message, data, correlationId } = await buildProductsListResponse(req)
    // hz:bbfddc5d:D2: lo mismo que escribiría `res.json(body)`, pero `data` se convierte en tandas (con ~1,000 productos, de
    // un jalón retenía el hilo). Sin correlationId la llave no sale, como con res.json.
    const replacer = req.app?.get('json replacer')
    const dataJson = await listaJsonEnTandas(data, replacer)
    const cola = JSON.stringify({ correlationId }, replacer)
    res
      .status(200)
      .type('json')
      .send(`{"message":${JSON.stringify(message)},"data":${dataJson}${cola === '{}' ? '}' : `,${cola.slice(1)}`}`)
  } catch (error) {
    next(error)
  }
}

/**
 * Get a single product by ID
 */
export const getProductHandler = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const { venueId, productId } = req.params
    const correlationId = (req as any).correlationId

    logger.info(`Fetching product ${productId} for venue ${venueId}`, { correlationId })

    const product = await productService.getProduct(venueId, productId)

    if (!product) {
      throw new AppError(`Product with ID ${productId} not found in venue ${venueId}`, 404)
    }

    res.status(200).json({
      message: `Product ${productId} details`,
      data: toLegacyProductPayload(product),
      correlationId,
    })
  } catch (error) {
    next(error)
  }
}

/**
 * Create a new product
 */
export const createProductHandler = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const { venueId } = req.params
    const productData = req.body
    const correlationId = (req as any).correlationId

    logger.info(`Creating product in venue ${venueId}`, {
      correlationId,
      productName: productData.name,
      authContext: req.authContext,
    })

    const product = await productService.createProduct(
      venueId,
      productData,
      resolveLegacyCatalogActor(req.authContext!.userId, Boolean(req.authContext?.isImpersonating)),
    )

    res.status(201).json({
      message: `Product '${product.name}' created successfully`,
      data: toLegacyProductPayload(product),
      correlationId,
    })
  } catch (error) {
    next(error)
  }
}

/**
 * IVA por producto (plan 6b, spec §5.1): el estado del negocio — encendido o apagado, contabilidad y avisos. Informativo y SIN revisión: el
 * dashboard lo pide en cada carga de Productos y los bloqueos reales los toma del 409 al guardar (`revisado: false`, T5-a).
 */
export const getIvaPorProductoHandler = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    res.status(200).json({ data: await estadoIvaPorProducto(req.params.venueId, new Date(), { conRevision: false }) })
  } catch (error) {
    next(error)
  }
}

/**
 * Update an existing product
 */
export const updateProductHandler = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const { venueId, productId } = req.params
    const productData = req.body
    const correlationId = (req as any).correlationId

    logger.info(`Updating product ${productId} in venue ${venueId}`, {
      correlationId,
      authContext: req.authContext,
    })

    const product = await productService.updateProduct(
      venueId,
      productId,
      productData,
      resolveLegacyCatalogActor(req.authContext!.userId, Boolean(req.authContext?.isImpersonating)),
    )

    res.status(200).json({
      message: `Product '${product.name}' updated successfully`,
      data: toLegacyProductPayload(product),
      correlationId,
    })
  } catch (error) {
    next(error)
  }
}

/**
 * Delete a product
 */
export const deleteProductHandler = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const { venueId, productId } = req.params
    const correlationId = (req as any).correlationId
    const userId = req.authContext?.userId

    if (!userId) {
      throw new AppError('User ID not found in authentication context', 401)
    }

    logger.info(`Deleting product ${productId} in venue ${venueId}`, {
      correlationId,
      authContext: req.authContext,
    })

    await productService.deleteProduct(venueId, productId, userId)

    res.status(200).json({
      message: `Product deleted successfully`,
      correlationId,
    })
  } catch (error) {
    next(error)
  }
}

/**
 * Reorder products
 */
export const reorderProductsHandler = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const { venueId } = req.params
    const reorderData = req.body
    const correlationId = (req as any).correlationId

    logger.info(`Reordering products in venue ${venueId}`, {
      correlationId,
      itemCount: reorderData.length,
    })

    await productService.reorderProducts(venueId, reorderData)

    res.status(200).json({
      message: 'Products reordered successfully',
      correlationId,
    })
  } catch (error) {
    next(error)
  }
}

/**
 * Assign a modifier group to a product
 */
export const assignModifierGroupToProductHandler = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const { venueId, productId } = req.params
    const assignmentData = req.body
    const correlationId = (req as any).correlationId

    logger.info(`Assigning modifier group to product ${productId} in venue ${venueId}`, {
      correlationId,
      modifierGroupId: assignmentData.modifierGroupId,
    })

    const assignment = await productService.assignModifierGroupToProduct(venueId, productId, assignmentData)

    res.status(201).json({
      message: 'Modifier group assigned to product successfully',
      data: assignment,
      correlationId,
    })
  } catch (error) {
    next(error)
  }
}

/**
 * Remove a modifier group from a product
 */
export const removeModifierGroupFromProductHandler = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const { venueId, productId, modifierGroupId } = req.params
    const correlationId = (req as any).correlationId

    logger.info(`Removing modifier group ${modifierGroupId} from product ${productId} in venue ${venueId}`, {
      correlationId,
    })

    await productService.removeModifierGroupFromProduct(venueId, productId, modifierGroupId)

    res.status(200).json({
      message: 'Modifier group removed from product successfully',
      correlationId,
    })
  } catch (error) {
    next(error)
  }
}

/**
 * Delete/clear the image from a product
 */
export const deleteProductImageHandler = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const { venueId, productId } = req.params
    const correlationId = (req as any).correlationId

    logger.info(`Removing image from product ${productId} in venue ${venueId}`, {
      correlationId,
      authContext: req.authContext,
    })

    const product = await productService.updateProduct(
      venueId,
      productId,
      { imageUrl: null },
      resolveLegacyCatalogActor(req.authContext!.userId, Boolean(req.authContext?.isImpersonating)),
    )

    res.status(200).json({
      message: 'Product image removed successfully',
      data: toLegacyProductPayload(product),
      correlationId,
    })
  } catch (error) {
    next(error)
  }
}

/**
 * Get available product types for a venue (Square-aligned)
 *
 * Returns product type configurations filtered by venue's industry type.
 * Types are sorted with recommended types first based on the venue's business category.
 */
export const getProductTypesHandler = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const { venueId } = req.params
    const correlationId = (req as any).correlationId

    logger.info(`Fetching product types for venue ${venueId}`, { correlationId })

    const result = await productService.getProductTypesForVenue(venueId)

    res.status(200).json({
      message: 'Product types retrieved successfully',
      data: result,
      correlationId,
    })
  } catch (error) {
    next(error)
  }
}

/**
 * Get all product type configurations (for reference/superadmin)
 */
export const getAllProductTypesHandler = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const correlationId = (req as any).correlationId

    logger.info('Fetching all product type configurations', { correlationId })

    const types = productService.getAllProductTypeConfigs()

    res.status(200).json({
      message: 'All product type configurations',
      data: { types },
      correlationId,
    })
  } catch (error) {
    next(error)
  }
}
