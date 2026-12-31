/**
 * Product Mobile Controller
 *
 * CRUD endpoints for iOS/Android product management.
 * Returns payloads with category, inventory, and modifierGroups included.
 * Response format: { success: true, data: <payload> }
 */

import { NextFunction, Request, Response } from 'express'
import prisma from '../../utils/prismaClient'
import {
  archivarProductos,
  computeInventoryAvailability,
  negarSiVieneEnCompraAbierta,
  productoCambioError,
} from '../../services/dashboard/product.dashboard.service'
import { Prisma, Unit, type ProductType } from '@prisma/client'
import logger from '../../config/logger'
import { taparCostos } from '../../lib/costosOcultos'
import { veLosCostos } from '../../middlewares/ocultarCostos.middleware'
import { ClassLayoutConfigSchema } from '../../schemas/dashboard/menu.schema'
import { toLegacyProductPayload } from '../../utils/legacyProductPayload'
import { productGroupInclude, withVariantFields } from '../../services/product-variants/variantPayload'
import { assertNoGroupOwnedChanges } from '../../services/product-variants/groupOwnedFields'
import { groupOwnedFieldError, isGroupWriterViolation } from '../../services/product-variants/variantErrors'
import { logAction } from '../../services/dashboard/activity-log.service'
import {
  ensureQuantityInventoryRow,
  inventoryMethodForNewProduct,
  costoGuardadoError,
  costoViejoNoAplica,
  isNonInventoriable,
  NON_INVENTORIABLE_MESSAGE,
} from '../../services/dashboard/quantityInventoryRow'
import AppError from '../../errors/AppError'
import {
  assertLegacyCatalogGovernanceForVenue,
  assertLegacyProductReferencesForVenue,
  assertLegacyCatalogProductUpdateGovernance,
  resolveLegacyCatalogActor,
  writeLegacyServiceProductCreationAuditForVenue,
} from '../../services/master-catalog/catalogGovernance.service'
import type { CatalogActor } from '../../types/master-catalog'
import { normalizarIvaDeProducto, traducirErrorDeIva } from '../../services/fiscal/normalizarIvaDeProducto'
import { bloquearParaCambiarIva } from '../../services/fiscal/exclusionContable'
import { exigirTipoFijo } from '../../services/reservation/tipoFijo'
import { registrarCambioDeIva } from '../../services/fiscal/encendidoIva.service'
import { ajustarParejaAlProducto } from '../../services/commerce-channels/shopify/shopify.store.service'
import { categoriaParaProductoSinCategoria } from '../../services/mobile/categoriaGeneral.service'
import { automaticosDeLaCaja } from '../../services/mobile/automaticosDeLaCaja.service'
import {
  catalogoMovilCacheado,
  guardarCatalogoMovil,
  leerConSuVersion,
  versionDelCatalogoMovil,
} from '../../services/mobile/catalogoMovil.cache'

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * hz:00e03653:D5: el catálogo sólo guarda un precio fijo. Las apps ya instaladas ofrecen «Precio variable» y lo mandan aquí: antes el
 * alta quedaba en $0 y la edición lo ignoraba, diciendo que se guardó.
 */
const PRECIO_VARIABLE_NO_EXISTE = 'Todavía no se puede guardar un producto con precio variable: elige precio fijo y escribe el precio.'

/**
 * Shared Prisma include for product queries (matches dashboard shape).
 */
const productInclude = {
  category: true,
  inventory: true,
  // Variantes: los 4 campos opcionales del contrato (productGroupId/Name/ImageUrl, variantOptions). Nunca `variants`.
  ...productGroupInclude,
  modifierGroups: {
    include: {
      group: {
        include: {
          modifiers: { where: { active: true }, orderBy: { id: 'asc' as const } },
        },
      },
    },
    orderBy: { displayOrder: 'asc' as const },
  },
  recipe: {
    include: {
      lines: {
        include: {
          rawMaterial: {
            // name/unit: el modal de "agotado" del POS explica QUÉ insumo falta.
            select: { id: true, name: true, currentStock: true, unit: true },
          },
        },
      },
    },
  },
}

/**
 * hz:00e03653:D3: el alta y la edición desde el POS dejan el MISMO renglón de la Bitácora que el panel
 * (product.dashboard.service.ts). Se llama DESPUÉS del commit; `logAction` nunca lanza, así que no cambia la respuesta.
 */
function registrarEnBitacora(
  action: 'PRODUCT_CREATED' | 'PRODUCT_UPDATED',
  venueId: string,
  productId: string,
  actor: CatalogActor,
  data: Prisma.InputJsonObject,
) {
  void logAction({
    venueId,
    staffId: actor.type === 'HUMAN' ? actor.staffId : undefined,
    action,
    entity: 'Product',
    entityId: productId,
    data: {
      ...data,
      ...(actor.type === 'SERVICE' ? { servicePrincipalId: actor.servicePrincipalId } : actor.impersonating ? { impersonating: true } : {}),
    },
  })
}

/** The only product types avoqado-android knows (ArticlesModels.kt `productType`); anything else it reads as REGULAR. */
const ANDROID_KNOWN_PRODUCT_TYPES: readonly string[] = ['REGULAR', 'FOOD_AND_BEV', 'APPOINTMENTS_SERVICE', 'OTHER']

/**
 * Attach computed availability to a product — the SAME shape the TPV/dashboard
 * clients get (availableQuantity + limitingIngredient + insufficientIngredients),
 * so the POS "agotado" modal can explain exactly WHAT ran out. Additive fields:
 * old clients keep reading availableQuantity and ignore the rest.
 */
function withAvailableQuantity(product: any) {
  const legacyProduct = withVariantFields(toLegacyProductPayload(product))
  return { ...legacyProduct, ...computeInventoryAvailability(legacyProduct) }
}

// ---------------------------------------------------------------------------
// GET /api/v1/mobile/venues/:venueId/products
// ---------------------------------------------------------------------------

/**
 * List all active, non-deleted products for a venue.
 * Includes category, inventory, and modifierGroups (with modifiers).
 * Ordered by category.displayOrder, then product.displayOrder, then name.
 * `automaticos`, en la raíz: los descuentos que la caja pone sola (hz:3d4be3d8:D3). Se leen en cada bajada, fuera del JSON guardado: cambiar
 * uno no mueve la versión del catálogo.
 */
export async function listProducts(req: Request, res: Response, next: NextFunction) {
  try {
    const { venueId } = req.params

    // "Se cobra el precio que vio el cliente": la hora del catálogo la sella el SERVIDOR ANTES de leer, para que un
    // cambio de precio ocurrido durante la lectura nunca quede "antes" del catálogo que la tablet ya trae. Formato
    // fijo (ISO UTC con milisegundos, 24 caracteres): iOS lo parsea con fracciones y ambas apps lo comparan como fecha.
    const catalogAt = new Date().toISOString()

    // D6: los POS piden esto cada pocos minutos; armarlo (1,022 productos en La Galeterie) retenía el hilo 0.2–1 s. Si la
    // versión no cambió, se reutiliza el JSON ya armado. La versión se lee ANTES que los productos: un cambio a media lectura
    // deja guardado algo más nuevo que su versión, y la siguiente bajada lo vuelve a armar.
    const [version, automaticos] = await Promise.all([versionDelCatalogoMovil(venueId), automaticosDeLaCaja(venueId, new Date(catalogAt))])
    // Sale sin pasar por `res.json`: quien no ve costos tiene su propia copia, y se decide ANTES de leer ninguna (hz:e255fb63:D1).
    const conCostos = await veLosCostos(req)
    const llave = conCostos ? venueId : JSON.stringify([venueId, 'sin-costos'])
    let dataJson = version ? catalogoMovilCacheado(llave, version) : undefined
    if (dataJson === undefined) {
      const leer = (db: Prisma.TransactionClient) =>
        db.product.findMany({
          where: {
            venueId,
            active: true,
            deletedAt: null,
          },
          include: productInclude,
          orderBy: [{ category: { displayOrder: 'asc' } }, { displayOrder: 'asc' }, { name: 'asc' }],
        })
      // D2 (30-nov): la huella y los productos de una sola foto; la copia se guarda con la huella de ESA foto.
      const { version: deLaFoto, valor: products } = version
        ? await leerConSuVersion(venueId, leer)
        : { version: null, valor: await leer(prisma) }
      const todo = products.map(withAvailableQuantity)
      const data = conCostos ? todo : taparCostos(todo, req.originalUrl)
      // `catalogAt` y `automaticos` son aditivos y sólo viven en la raíz: `data` no cambia para las apps viejas.
      if (!deLaFoto) return res.json({ success: true, data, catalogAt, automaticos })
      // Con el mismo replacer de la app que usa `res.json` (app.ts): el cuerpo sale idéntico byte por byte.
      dataJson = JSON.stringify(data, req.app?.get('json replacer'))
      guardarCatalogoMovil(llave, deLaFoto, dataJson)
    }

    // Lo mismo que escribiría `res.json({ success: true, data, catalogAt, automaticos })`, sin volver a convertir `data`.
    const raiz = `"catalogAt":${JSON.stringify(catalogAt)},"automaticos":${JSON.stringify(automaticos)}`
    return res.type('json').send(`{"success":true,"data":${dataJson},${raiz}}`)
  } catch (error) {
    next(error)
  }
}

// ---------------------------------------------------------------------------
// POST /api/v1/mobile/venues/:venueId/products
// ---------------------------------------------------------------------------

/**
 * hz:310453f8:D14: el SKU o el código de barras ya es de otro producto (lo más común: el alta anterior, cuya respuesta se
 * perdió). Antes era un 500. Dice cuál es y si se ve: «eliminar» sólo archiva y el código sigue ocupado. Se pregunta DESPUÉS
 * de la transacción: la que chocó ya no contesta consultas. Al editar (hz:8241b8ca:D9) `salida` cambia: ahí no hay «recién guardado».
 */
async function explicarCodigoRepetido(
  error: unknown,
  venueId: string,
  sku: string,
  gtin: string | undefined,
  salida = 'Si lo acabas de guardar, búscalo en tu Catálogo.',
): Promise<never> {
  const { code, meta } = error as { code?: string; meta?: { target?: unknown } }
  const columnas = code === 'P2002' ? String(meta?.target) : ''
  const porGtin = columnas.includes('gtin')
  if (!porGtin && !columnas.includes('sku')) throw error

  const otro = await prisma.product.findFirst({
    where: porGtin ? { venueId, gtin } : { venueId, sku },
    select: { name: true, active: true, deletedAt: true },
  })
  const codigo = porGtin ? `El código de barras «${gtin}»` : `El SKU «${sku}»`
  if (otro?.deletedAt) throw new AppError(`${codigo} es de «${otro.name}», que está eliminado. Usa otro.`, 409)
  if (otro && !otro.active) {
    throw new AppError(`${codigo} es de «${otro.name}», que está apagado y no sale en la caja. Actívalo en el panel o usa otro.`, 409)
  }
  const dueno = otro ? `«${otro.name}»` : 'otro producto'
  throw new AppError(`${codigo} ya lo tiene ${dueno}. ${salida}`, 409)
}

/**
 * Create a new product.
 * Requires `name`. Generates SKU if not provided.
 * Defaults: type FOOD_AND_BEV, taxRate 0.16.
 */
export async function createProduct(req: Request, res: Response, next: NextFunction) {
  try {
    const { venueId } = req.params
    const {
      name,
      price,
      cost,
      active,
      sku,
      gtin,
      categoryId,
      type,
      description,
      taxRate,
      ivaTratamiento,
      trackInventory,
      inventoryMethod,
      duration,
      durationMinutes,
      maxParticipants,
      layoutConfig,
      unit,
      soldByWeight,
    } = req.body

    if (!name || !name.trim()) {
      return res.status(400).json({ success: false, message: 'name es requerido' })
    }
    if (req.body.priceType === 'VARIABLE') {
      return res.status(400).json({ success: false, message: PRECIO_VARIABLE_NO_EXISTE })
    }
    // Misma regla que el dashboard: una clase o una cita no llevan existencias (la venta les descontaba).
    if (isNonInventoriable(type ?? 'FOOD_AND_BEV', trackInventory)) {
      return res.status(400).json({ success: false, message: NON_INVENTORIABLE_MESSAGE })
    }

    // Mismo mapa que valida el dashboard: de sus lugares sale el cupo en línea (hz:02940462:D2).
    const mapa = ClassLayoutConfigSchema.nullish().safeParse(layoutConfig)
    if (!mapa.success) {
      return res.status(400).json({ success: false, message: mapa.error.issues[0].message })
    }

    // Un precio que no cabe en la base contestaba 500, y la caja lo leería como «no sé si se guardó».
    if (price && !(Math.abs(parseFloat(price)) < 100_000_000)) {
      return res.status(400).json({ success: false, message: 'El precio no es válido: el máximo es $99,999,999.99' })
    }
    // hz:8241b8ca:D2: el costo se tiraba sin avisar. Misma lectura que `updateProduct`; vacío o ausente = sin costo.
    const textoDelCosto = String(cost ?? '').trim()
    const costo = textoDelCosto ? parseFloat(textoDelCosto) : null
    if (costo !== null && !(costo >= 0 && costo <= 99_999_999.99)) {
      return res.status(400).json({ success: false, message: 'El costo no es válido: va de $0 a $99,999,999.99' })
    }

    // Generate SKU if not provided
    const finalSku = sku || `SKU-${Date.now().toString(36).toUpperCase()}`

    // Validate the optional unit against the Prisma enum (string → Unit).
    const parsedUnit: Unit | undefined =
      typeof unit === 'string' && (Object.values(Unit) as string[]).includes(unit.trim()) ? (unit.trim() as Unit) : undefined

    const actor = resolveLegacyCatalogActor(req.authContext!.userId, Boolean(req.authContext?.isImpersonating))
    let categoriaCreada: string | null = null
    const alta = prisma.$transaction(async tx => {
      // Plan 4: con un campo de IVA, la organización se bloquea PRIMERO (orden del catálogo), antes del cerco del negocio.
      if ([ivaTratamiento, taxRate].some(v => v !== undefined && v !== null)) await bloquearParaCambiarIva(tx, { venueId })
      await assertLegacyCatalogGovernanceForVenue(tx, {
        venueId,
        operation: 'CREATE',
        willBeVendable: true,
        actor,
      })
      // Sin categoría: la primera del negocio, o «General» si todavía no tiene ninguna (cuenta nueva).
      const categoria = categoryId ? { id: categoryId as string, creada: false } : await categoriaParaProductoSinCategoria(tx, venueId)
      const finalCategoryId = categoria.id
      if (categoria.creada) categoriaCreada = categoria.id
      await assertLegacyProductReferencesForVenue(tx, { venueId, categoryId: finalCategoryId })
      // IVA por producto: sólo se escribe `ivaTratamiento` (el trigger deriva taxRate/objetoImp).
      // `actual = null` porque el producto todavía no existe.
      const encendido = (await tx.venueIvaPorProducto.count({ where: { venueId } })) > 0
      let created
      try {
        created = await tx.product.create({
          data: {
            name: name.trim(),
            venueId,
            createdById: actor.type === 'HUMAN' ? actor.staffId : null,
            sku: finalSku,
            gtin: gtin?.trim() || null,
            description: description || null,
            categoryId: finalCategoryId,
            type: type || 'FOOD_AND_BEV',
            price: price ? parseFloat(price) : 0,
            cost: costo,
            // Sólo nace apagado si se pidió: quien no manda `active` (Cobrar, iOS, apps viejas) sigue creando activo.
            active: active !== false,
            trackInventory: trackInventory ?? false,
            // Android e iOS mandan el método al crear; antes se tiraba y el producto nacía sin él.
            inventoryMethod: inventoryMethodForNewProduct(trackInventory, inventoryMethod),
            duration: duration ?? null,
            durationMinutes: durationMinutes || null,
            maxParticipants: maxParticipants ?? null,
            layoutConfig: mapa.data ?? undefined,
            // Optional measurement unit (validated against the Prisma Unit enum;
            // invalid values are ignored, not fatal — additive field, older
            // clients that don't send it are unaffected).
            unit: parsedUnit,
            // Venta por peso: price becomes precio POR KG; the POS captures the
            // weight at sale time. Forces KILOGRAM as unit when enabled.
            soldByWeight: soldByWeight === true,
            ...(soldByWeight === true ? { unit: 'KILOGRAM' as Unit } : {}),
            ...normalizarIvaDeProducto({ ivaTratamiento, taxRate }, null, encendido),
          },
          include: productInclude,
        })
      } catch (e) {
        traducirErrorDeIva(e)
        throw e
      }
      await ensureQuantityInventoryRow(tx, created)
      // Plan 6b (H14): el móvil nunca enciende (D2), pero su alta con otro IVA deja rastro en la misma transacción.
      await registrarCambioDeIva(tx, {
        venueId,
        productId: created.id,
        producto: created.name,
        antes: null,
        despues: created.ivaTratamiento,
        staffId: actor.type === 'HUMAN' ? actor.staffId : null,
        origen: 'MOVIL',
      })
      // El `include` se leyó antes de la fila: la respuesta lleva la que quedó en la base.
      if (!created.inventory && created.trackInventory && created.inventoryMethod === 'QUANTITY') {
        created.inventory = await tx.inventory.findUnique({ where: { productId: created.id } })
      }
      if (actor.type === 'SERVICE') {
        await writeLegacyServiceProductCreationAuditForVenue(tx, { venueId, productId: created.id, actor })
      }
      return created
    })
    const product = await alta.catch((e: unknown) => explicarCodigoRepetido(e, venueId, finalSku, gtin?.trim()))

    registrarEnBitacora('PRODUCT_CREATED', venueId, product.id, actor, { name: product.name })
    if (categoriaCreada) {
      void logAction({
        staffId: req.authContext?.userId,
        venueId,
        action: 'MENU_CATEGORY_CREATED',
        entity: 'MenuCategory',
        entityId: categoriaCreada,
        data: { name: 'General', automatica: true, motivo: 'primer producto sin categoría', productId: product.id },
      })
    }

    // Las apps de iPhone publicadas leen esta respuesta como producto plano (Artículos) o como `{ message, data }` (caja);
    // con sólo `{ success, data }` pintaban «error» sobre un alta que SÍ se guardó y el cliente la repetía. Se mandan las
    // tres formas (sólo se agregan campos: Android y las apps viejas siguen leyendo `data`).
    const creado = withAvailableQuantity(product)
    return res.status(201).json({ ...creado, success: true, message: 'Producto creado', data: creado })
  } catch (error) {
    const esDelCliente = error instanceof AppError && error.statusCode < 500
    logger[esDelCliente ? 'warn' : 'error']('Error creating product (mobile)', {
      error: error instanceof Error ? error.message : 'Unknown error',
      venueId: req.params.venueId,
    })
    next(error)
  }
}

// ---------------------------------------------------------------------------
// PUT /api/v1/mobile/venues/:venueId/products/:productId
// ---------------------------------------------------------------------------

/**
 * Update an existing product's fields. Whitelists writable fields so a client
 * sending unknown keys (e.g. a new iOS/Android build with a field that hasn't
 * shipped to the schema yet) returns a clean 200 instead of Prisma's
 * "Unknown argument" 500.
 */
export async function updateProduct(req: Request, res: Response, next: NextFunction) {
  try {
    const { venueId, productId } = req.params
    if (req.body?.priceType === 'VARIABLE') {
      return res.status(400).json({ success: false, message: PRECIO_VARIABLE_NO_EXISTE })
    }
    if (req.body?.name !== undefined && !String(req.body.name ?? '').trim()) {
      return res.status(400).json({ success: false, message: 'El nombre del producto es obligatorio' })
    }

    // Verify the product belongs to this venue and is not deleted
    const existing = await prisma.product.findFirst({
      where: { id: productId, venueId, deletedAt: null },
      select: {
        id: true,
        active: true,
        productGroupId: true,
        name: true,
        description: true,
        type: true,
        imageUrl: true,
        categoryId: true,
        ivaTratamiento: true,
        taxRate: true,
        objetoImp: true,
      },
    })

    if (!existing) {
      return res.status(404).json({ success: false, message: 'Producto no encontrado' })
    }

    // Whitelist: only these fields may be updated via the mobile endpoint.
    // Anything else in req.body (e.g. `id`, relations) is ignored.
    // `taxRate` NO está en esta lista: el IVA se escribe SÓLO como `ivaTratamiento`
    // (ver normalizarIvaDeProducto más abajo) — el trigger de Product deriva la tupla.
    const allowed = [
      'name',
      'description',
      'type',
      'sku',
      'gtin',
      'imageUrl',
      'price',
      'cost',
      'active',
      'featured',
      'trackInventory',
      'categoryId',
      'displayOrder',
      'tags',
      'allergens',
      'calories',
      'prepTime',
      'cookingNotes',
      'isAlcoholic',
      'kitchenName',
      'abbreviation',
      'durationMinutes',
      'inventoryMethod',
      'unit',
      'soldByWeight',
      'suggestedAmounts',
      'allowCustomAmount',
    ] as const

    const data: Record<string, unknown> = {}
    for (const key of allowed) {
      if (key in req.body) data[key] = (req.body as Record<string, unknown>)[key]
    }

    // Coerce numeric fields that may arrive as strings from older mobile builds.
    if (data.price !== undefined && data.price !== null) data.price = parseFloat(String(data.price))
    if (data.cost !== undefined && data.cost !== null) data.cost = parseFloat(String(data.cost))

    // Android maps every type it doesn't know to REGULAR and sends `type` on every save (ArticlesModels.kt `productType`,
    // ArticlesViewModel.updateProduct). On a type Android can't show (CLASS, EVENT, RETAIL, FOOD…) that echo is not a change:
    // drop it, with or without a variant family — otherwise editing a class from the POS turned it «Regular» and it left the
    // schedule (hz:nube0000:na75cfd0). iOS DOES know CLASS and lets
    // the user pick «Producto» on purpose, so its REGULAR is a real change (it identifies itself with x-device-platform: IOS).
    const esIos = String(req.headers?.['x-device-platform'] ?? '').toUpperCase() === 'IOS'
    if (!esIos && data.type === 'REGULAR' && !ANDROID_KNOWN_PRODUCT_TYPES.includes(existing.type)) delete data.type
    // iOS no conoce el tipo viejo `SERVICE`: lo pinta y lo manda como alimentos en cada guardado (ProductDetailView.swift). Tampoco es un cambio.
    if (esIos && data.type === 'FOOD_AND_BEV' && existing.type === 'SERVICE') delete data.type

    // Variantes (spec §6): nombre, categoría, foto, tipo e IVA son del padre; la app manda el formulario entero y sólo un
    // cambio REAL responde 409. Una carrera con el agrupado la cierra el trigger (mapeado abajo).
    await assertNoGroupOwnedChanges(prisma, existing, { ...data, ivaTratamiento: req.body?.ivaTratamiento, taxRate: req.body?.taxRate })

    // hz:e8fc64b1:D7: con qué forma de venta vio la app el precio, el costo o la unidad que manda. Si ya es otra, 409: $28 por pieza no
    // puede quedar como $28 por kilo (igual que el panel). Opcional, y no es un campo del producto.
    const esperado = req.body?.expectedSoldByWeight
    const comoSeVio = typeof esperado === 'boolean' ? { soldByWeight: esperado } : null

    const actor = resolveLegacyCatalogActor(req.authContext!.userId, Boolean(req.authContext?.isImpersonating))
    const cambios: Record<string, Prisma.InputJsonValue> = {} // hz:00e03653:D3: para la Bitácora
    const veCostos = await veLosCostos(req)
    const edicion = prisma.$transaction(async tx => {
      // Plan 4: con un campo de IVA, la organización se bloquea PRIMERO (orden del catálogo), antes del cerco negocio → producto.
      if ([req.body?.ivaTratamiento, req.body?.taxRate].some(v => v !== undefined && v !== null)) {
        await bloquearParaCambiarIva(tx, { venueId })
      }
      await assertLegacyCatalogProductUpdateGovernance(tx, {
        venueId,
        productId,
        requestedActive: data.active === true,
        actor,
      })
      await assertLegacyProductReferencesForVenue(tx, {
        venueId,
        categoryId: typeof data.categoryId === 'string' ? data.categoryId : undefined,
      })
      // IVA por producto: sólo se escribe `ivaTratamiento` (nunca `taxRate`/`objetoImp`
      // directo) — el trigger de Product deriva la tupla desde ese único valor.
      const actual = await tx.product.findFirstOrThrow({
        where: { id: productId, venueId },
        select: {
          ...{ name: true, type: true },
          ...{ ivaTratamiento: true, taxRate: true, objetoImp: true, price: true, soldByWeight: true, cost: true },
        },
      })
      exigirTipoFijo(actual, data.type as ProductType | undefined)
      const encendido = (await tx.venueIvaPorProducto.count({ where: { venueId } })) > 0
      Object.assign(
        data,
        normalizarIvaDeProducto(
          { ivaTratamiento: req.body?.ivaTratamiento, taxRate: req.body?.taxRate },
          { ivaTratamiento: actual.ivaTratamiento, taxRate: Number(actual.taxRate), objetoImp: actual.objetoImp },
          encendido,
        ),
      )
      let updated
      try {
        updated = await tx.product.update({ where: { id: productId, ...comoSeVio }, data, include: productInclude })
      } catch (e) {
        if (comoSeVio && (e as { code?: string }).code === 'P2025') throw productoCambioError()
        if (isGroupWriterViolation(e)) throw groupOwnedFieldError('con variantes')
        traducirErrorDeIva(e)
        throw e
      }
      // Plan 6b (H14, §5.7): antes → después, autor y origen, en la MISMA transacción del cambio.
      await registrarCambioDeIva(tx, {
        venueId,
        productId,
        producto: updated.name,
        antes: actual.ivaTratamiento,
        despues: updated.ivaTratamiento,
        staffId: actor.type === 'HUMAN' ? actor.staffId : null,
        origen: 'MOVIL',
      })
      // Con el estado FINAL (el tipo puede no venir en el cuerpo): revierte toda la escritura.
      if (isNonInventoriable(updated.type, updated.trackInventory)) throw new AppError(NON_INVENTORIABLE_MESSAGE, 400)
      // hz:fadcb147:D29: cambiar pieza ↔ peso sin el costo nuevo dejaría el de la pieza como el del kilo: se vacía (misma regla que
      // la ficha). Un costo ilegible («abc» → NaN) no es un costo escrito: `null` sí (vaciarlo a propósito).
      if (costoViejoNoAplica(actual, updated, data.cost === null || Number.isFinite(data.cost))) {
        if (!veCostos) throw costoGuardadoError()
        updated = await tx.product.update({ where: { id: productId }, data: { cost: null }, include: productInclude })
        cambios.costCleared = { from: Number(actual.cost), reason: 'SOLD_BY_WEIGHT_CHANGED' }
      }
      // Desde el precio vigente bajo el candado, y sólo si ESTA petición lo cambió (igual que el panel).
      if (data.price !== undefined && Number(actual.price) !== Number(updated.price)) {
        cambios.price = { from: Number(actual.price), to: Number(updated.price) }
      }
      // P1-2 (Shopify): pasar a kilo o «por peso», a receta o sin control de existencias suspende la pareja; volver a pieza
      // pide el cuadre. Después del Product y ANTES de Inventory (orden de candados del conector).
      await ajustarParejaAlProducto(tx, updated)
      // Artículos de Android e iOS activan «por cantidad» por aquí, no por el servicio del dashboard.
      await ensureQuantityInventoryRow(tx, updated)
      // El `include` se leyó ANTES de la fila: la haya creado el helper o, en carrera, el asistente,
      // la respuesta de un producto por cantidad describe lo que quedó en la base. Los demás no
      // pagan la lectura ni cambian su respuesta (contrato H1A congelado).
      if (!updated.inventory && updated.trackInventory && updated.inventoryMethod === 'QUANTITY') {
        updated.inventory = await tx.inventory.findUnique({ where: { productId } })
      }
      return updated
    })
    const product = await edicion.catch((e: unknown) =>
      explicarCodigoRepetido(e, venueId, data.sku as string, data.gtin as string | undefined, 'Usa otro.'),
    )

    // Con el nombre, para que el dueño sepa cuál: la Bitácora sólo pinta la clave del producto.
    registrarEnBitacora('PRODUCT_UPDATED', venueId, productId, actor, { name: product.name, changes: Object.keys(data), ...cambios })
    return res.json({ success: true, data: withAvailableQuantity(product) })
  } catch (error) {
    const meta = {
      error: error instanceof Error ? error.message : 'Unknown error',
      venueId: req.params.venueId,
      productId: req.params.productId,
    }
    // A 4xx is an expected rejection (e.g. renaming a variant → 409): a warn, not a false alert (/full-testing I-5).
    if (error instanceof AppError && error.statusCode < 500) logger.warn('Product update rejected (mobile)', meta)
    else logger.error('Error updating product (mobile)', meta)
    next(error)
  }
}

// ---------------------------------------------------------------------------
// DELETE /api/v1/mobile/venues/:venueId/products/:productId
// ---------------------------------------------------------------------------

/**
 * Soft-delete a product (sets deletedAt + active=false).
 */
export async function deleteProduct(req: Request, res: Response, next: NextFunction) {
  try {
    const { venueId, productId } = req.params

    // Verify the product belongs to this venue and is not already deleted
    const existing = await prisma.product.findFirst({
      where: { id: productId, venueId, deletedAt: null },
      select: { id: true, name: true },
    })

    if (!existing) {
      return res.status(404).json({ success: false, message: 'Producto no encontrado' })
    }

    // hz:78d02b29:D1: con una compra abierta que lo trae, no se archiva (dice el folio y la salida).
    await negarSiVieneEnCompraAbierta(venueId, productId, existing.name)

    // Plan 5 (D1): la misma función de archivado que el dashboard y «Reemplazar menú». En transacción: si era la última
    // variante viva, el padre se archiva con ella (decisión 3c).
    const staffId = req.authContext?.userId || null
    const padresArchivados: string[] = []
    const archivados = await prisma.$transaction(tx => archivarProductos(tx, { venueId, id: productId }, staffId, padresArchivados))
    if (archivados) {
      void logAction({ staffId, venueId, action: 'PRODUCT_DELETED', entity: 'Product', entityId: productId, data: { name: existing.name } })
    }
    // Ronda 1 (N2): el padre archivado con su última variante deja su renglón (después del commit).
    for (const groupId of padresArchivados) {
      void logAction({
        staffId,
        venueId,
        action: 'PRODUCT_GROUP_ARCHIVED',
        entity: 'ProductGroup',
        entityId: groupId,
        data: { reason: 'LAST_VARIANT_ARCHIVED', productId },
      })
    }

    return res.json({ success: true, data: { id: productId } })
  } catch (error) {
    logger.error('Error deleting product (mobile)', {
      error: error instanceof Error ? error.message : 'Unknown error',
      venueId: req.params.venueId,
      productId: req.params.productId,
    })
    next(error)
  }
}

// ---------------------------------------------------------------------------
// GET /api/v1/mobile/venues/:venueId/categories
// (kept here for backwards compat — also available via category controller)
// ---------------------------------------------------------------------------

/**
 * Returns simplified category list for mobile apps (create product flow).
 */
export async function listCategories(req: Request, res: Response, next: NextFunction) {
  try {
    const { venueId } = req.params

    const categories = await prisma.menuCategory.findMany({
      where: { venueId, active: true },
      orderBy: { displayOrder: 'asc' },
      select: {
        id: true,
        name: true,
        color: true,
      },
    })

    return res.json({ success: true, data: categories })
  } catch (error) {
    next(error)
  }
}
