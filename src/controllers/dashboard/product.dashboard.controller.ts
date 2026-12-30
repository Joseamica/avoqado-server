import { Request, Response, NextFunction } from 'express'
import * as productService from '../../services/dashboard/product.dashboard.service'
import AppError, { ConflictError } from '../../errors/AppError'
import logger from '../../config/logger'
import { toLegacyProductPayload } from '../../utils/legacyProductPayload'
import { resolveLegacyCatalogActor } from '../../services/master-catalog/catalogGovernance.service'
import { estadoIvaPorProducto } from '../../services/fiscal/encendidoIva.service'
import { marcasDelNegocio } from '../../services/menus/marcaDelProducto'
import { getUserAccess, hasPermission } from '../../services/access/access.service'
import { overrideDeImpersonacion } from './rh.dashboard.controller'
import { LUGARES_RESERVADOS } from '../../services/reservation/lugaresReservados'
import { Prisma } from '@prisma/client'
import { taparCostos } from '../../lib/costosOcultos'
import { veLosCostos } from '../../middlewares/ocultarCostos.middleware'
import {
  catalogoMovilCacheado,
  guardarCatalogoMovil,
  leerConSuVersion,
  versionDelCatalogoMovil,
} from '../../services/mobile/catalogoMovil.cache'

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

/** El `message` del listado: lo escriben igual el panel, la TPV y su copia. */
export const mensajeDelListado = (venueId: string) => `Products for venue ${venueId}`

/**
 * Cuerpo común del listado de productos: lo usan el panel (`getProductsHandler`) y la terminal
 * (`menu.tpv.controller.getProducts`, que le suma `catalogAt`). Devuelve el sobre
 * `{ message, data, correlationId }` tal cual lo responde el panel.
 */
export const buildProductsListResponse = async (req: Request, db?: Prisma.TransactionClient) => {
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

  const products = await productService.getProducts(venueId, opciones, db)

  return {
    message: mensajeDelListado(venueId),
    data: products.map(toLegacyProductPayload),
    correlationId,
  }
}

/**
 * El listado con su copia: la TPV (D20, 10-nov) y el panel (D2, 30-nov) arman el MISMO `data` con
 * `buildProductsListResponse`, así que comparten copia por combinación de la query. Si la huella del catálogo no cambió, se
 * entrega el `data` ya en JSON (armar el de un negocio de ~1,000 productos retenía el hilo único ~0.7 s, 39 veces en 4 días sólo desde el
 * panel). Si no hay huella, devuelve el `body` para responder como antes, sin guardar nada.
 */
export const listadoConCopia = async (
  req: Request,
): Promise<{ dataJson: string } | { body: Awaited<ReturnType<typeof buildProductsListResponse>> }> => {
  const { venueId } = req.params
  // Nunca choca con la llave del POS (el venueId suelto).
  // Sale sin pasar por `res.json`: quien no ve costos tiene su propia copia, y se decide ANTES de leer ninguna (hz:e255fb63:D1).
  const conCostos = await veLosCostos(req)
  const llave = JSON.stringify(['lista', venueId, opcionesDelListadoDeProductos(req), ...(conCostos ? [] : ['sin-costos'])])
  const version = await versionDelCatalogoMovil(venueId)
  const cacheado = version ? catalogoMovilCacheado(llave, version) : undefined
  if (cacheado !== undefined) return { dataJson: cacheado }
  // D2: la huella y los productos de una sola foto; la copia se guarda con la huella de ESA foto.
  const { version: deLaFoto, valor: body } = version
    ? await leerConSuVersion(venueId, db => buildProductsListResponse(req, db))
    : { version: null, valor: await buildProductsListResponse(req) }
  if (!deLaFoto) return { body }
  const data = conCostos ? body.data : taparCostos(body.data, req.originalUrl)
  const dataJson = JSON.stringify(data, req.app?.get('json replacer'))
  guardarCatalogoMovil(llave, deLaFoto, dataJson)
  return { dataJson }
}

/**
 * Get all products for a venue
 */
export const getProductsHandler = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const listado = await listadoConCopia(req)
    if ('body' in listado) {
      res.status(200).json(listado.body)
      return
    }
    // Lo mismo que escribiría `res.status(200).json({ message, data, correlationId })`, sin volver a convertir `data`.
    // Sin correlationId la llave no sale, como con `res.json`.
    const cola = JSON.stringify({ correlationId: (req as any).correlationId }, req.app?.get('json replacer'))
    res
      .status(200)
      .type('json')
      .send(
        `{"message":${JSON.stringify(mensajeDelListado(req.params.venueId))},"data":${listado.dataJson}${cola === '{}' ? '}' : `,${cola.slice(1)}`}`,
      )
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
 * Las marcas del negocio (hz:5fad4f26:D18) para el selector «Marca» de la ficha del producto: una por marca (sin repetir formas que
 * sólo cambian en mayúsculas, acentos o espacios), con cuántos productos vivos la llevan.
 */
export const getProductBrandsHandler = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    res.status(200).json({ data: await marcasDelNegocio(req.params.venueId) })
  } catch (error) {
    next(error)
  }
}

const puedeVerReservas = async (req: Request): Promise<boolean> =>
  hasPermission(
    await getUserAccess(req.authContext!.userId, req.params.venueId, undefined, overrideDeImpersonacion(req)),
    'reservations:read',
  )

/** Quien edita un producto no siempre puede ver las reservas: se entera de cuántas son, no de quién (hz:3558a552:D6). */
export const sinNombresDeReservas = async (req: Request, error: unknown): Promise<unknown> =>
  error instanceof ConflictError && error.code === LUGARES_RESERVADOS && !(await puedeVerReservas(req).catch(() => false))
    ? new ConflictError(error.message, error.code, { ...(error.details as object), reservas: [] })
    : error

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
      undefined,
      { veCostos: await veLosCostos(req) },
    )

    res.status(200).json({
      message: `Product '${product.name}' updated successfully`,
      data: toLegacyProductPayload(product),
      correlationId,
    })
  } catch (error) {
    next(await sinNombresDeReservas(req, error))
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
