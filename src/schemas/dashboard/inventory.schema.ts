import { z } from 'zod'
import { existingId } from '../common/existingId.schema'
import {
  RawMaterialCategory,
  PurchaseOrderStatus,
  PurchaseOrderItemStatus,
  PricingStrategy,
  RawMaterialMovementType,
  MovementType,
  AlertType,
  AlertStatus,
  Unit,
} from '@prisma/client'
import { Decimal } from '@prisma/client/runtime/library'
import { WASTE_REASON_CODES } from '../../services/shared/wasteReasons'
import { DECIMALES_DEL_COSTO_POR_UNIDAD } from '../../services/inventory/decimalesDelCosto'
import {
  calcularTotalesDeOrden,
  calcularTotalesPorRenglon,
  importeDelRenglon,
  IVAS_DE_COMPRA,
  type IvaCompra,
  purchaseOrderAmountOverflow,
  purchaseOrderHeaderOverflow,
  subtotalDeRenglones,
} from '../../services/shared/purchaseOrderAmounts'
import { WASTE_KEY_PATTERN } from '../../services/shared/wasteKey'
import { loQueVioEsValido, MENSAJE_LO_QUE_VIO } from '../../services/shared/llaveDeLaRecepcion'
import {
  CANTIDAD_NO_CABE,
  ClassLayoutConfigSchema,
  ProductBodyBase,
  UpdateProductSchema,
  cantidadCabeEnLaColumna,
  noSeGuardaComoCero,
} from './menu.schema'

// D8 (S5): el IVA de compra de un insumo o de un renglón, con el mensaje en español que el panel enseña tal cual.
const ivaCompraSchema = z.enum(IVAS_DE_COMPRA as [IvaCompra, ...IvaCompra[]], {
  errorMap: () => ({ message: 'El IVA de compra debe ser 16 %, Tasa 0 % o Exento.' }),
})

// Some legacy products and raw materials in production use non-cuid-v1 IDs
// (e.g. "rb44l0fgk30kp0soskrlys5c", "prod_ad_blanq_003", UUIDs). Strict z.cuid()
// rejects them with 400 before the controller can 404. Use cuidLikeId() for
// productId and rawMaterialId only — venueId/supplierId/etc. remain cuid.
const cuidLikeId = () => existingId()

/**
 * Campos NUEVOS y OPCIONALES de las dos rutas `adjust-stock` (spec §4.5): sólo los lee la merma
 * (SPOILAGE / LOSS negativa), que desde la tarea 10 entra al libro de merma; el resto de los
 * movimientos los ignora. `null` = ausente (familia del reembolso del 11-sep): un cliente que
 * serializa los opcionales vacíos como `null` no recibe un 400.
 */
const dashboardWasteFields = {
  reasonCode: z
    .enum(WASTE_REASON_CODES, { errorMap: () => ({ message: 'El motivo de la merma no es válido.' }) })
    .nullish()
    .transform(value => value ?? undefined),
  idempotencyKey: z
    .string({ invalid_type_error: 'El folio (idempotencyKey) debe ser un UUID.' })
    // El MISMO patrón que el servicio: `.uuid()` de Zod deja pasar el nulo y la versión 0.
    .regex(WASTE_KEY_PATTERN, 'El folio (idempotencyKey) debe ser un UUID.')
    .nullish()
    .transform(value => value ?? undefined),
}

/**
 * «¿Es otro?» (hz:5b427945:D1 y D2): lo que la ventana ya enseñó de ajustes iguales. `null` = todavía nada (pregunta si hay uno); sin el campo
 * (paneles viejos) no se pregunta. No se interpreta: es el `lastMovementId` del 409 `STOCK_ADJUST_LOOKS_REPEATED`, tal cual.
 */
const lastSeenMovementId = z.string().max(50_000, 'Hay demasiados ajustes iguales: actualiza la pantalla.').nullable().optional()

/** Sólo un recuento: la existencia que enseñaba la pantalla (`loQueSeVio.ts`, hz:5b427945:D4). Si ya es otra, 409 `STOCK_CHANGED_SINCE_SEEN`. */
const expectedStock = z.number().finite('La existencia que enseñaba la pantalla debe ser un número finito').optional()

// RecipeLine.quantity persists as Decimal(12,3). A value below 0.0005 passes
// `.positive()` here and is then stored as 0 by Postgres, which makes the cost
// calculator reject the line on EVERY later recipe mutation — the recipe becomes
// permanently uneditable the moment it is created (Testarudo Cafe, 2026-09-04:
// POST /recipe 201, then six POST /recipe/lines 422 in a row). Reject at the
// boundary using the same rounding the database applies.
const recipeLineQuantity = () =>
  z
    .number()
    .positive()
    .refine(noSeGuardaComoCero, {
      message: 'La cantidad se guarda con 3 decimales: usa al menos 0.001 (o cambia la unidad del renglón, por ejemplo de kg a g)',
    })
    .refine(cantidadCabeEnLaColumna, { message: CANTIDAD_NO_CABE })
    // Como queda en la base: con 0.0015 se guardaba 0.002 y el costo era el de 0.0015 (hz:2cf27d4c:D3).
    .transform(quantity => new Decimal(quantity).toDecimalPlaces(3, Decimal.ROUND_HALF_UP).toNumber())

// ==========================================
// RAW MATERIAL SCHEMAS
// ==========================================

export const COSTO_MAYOR_A_CERO =
  'El costo por unidad debe ser mayor a cero. Si lo hacen ustedes y su costo ya va en la receta, marca «Lo hacemos aquí».'
// El costo por unidad (y el precio del proveedor) se guarda con 8 decimales (hz:ca369b5a:D1): un costo positivo más chico se guardaba
// en $0 con un «creado» de confirmación (Codex D1 código r2 #5). El negativo o el cero los rechaza `.positive()` con su texto.
const seGuardaMayorACero = (v: number) => v <= 0 || new Decimal(v).toDecimalPlaces(DECIMALES_DEL_COSTO_POR_UNIDAD).gt(0)
const COSTO_NO_CABE = 'El costo es tan chico que se guardaría en $0 (admite hasta 8 decimales): usa una unidad más grande'
// La columna (Decimal(14,8)) guarda menos de un millón: más grande, la base contestaba con un error de servidor (Codex D1 código r3 #7).
const cabeEnLaColumna = (v: number) => new Decimal(v).toDecimalPlaces(DECIMALES_DEL_COSTO_POR_UNIDAD).lt(1_000_000)
const COSTO_MUY_GRANDE = 'El costo por unidad debe ser menor a $1,000,000'
/** Un costo o precio por unidad que se guarda tal cual en una columna de 8 decimales (los seis de hz:ca369b5a:D1). */
export const costoQueSeGuarda = (mayorACero: string) =>
  z.number().positive(mayorACero).refine(seGuardaMayorACero, COSTO_NO_CABE).refine(cabeEnLaColumna, COSTO_MUY_GRANDE)
/** Como `costoQueSeGuarda`, pero admite $0: un insumo «Lo hacemos aquí» (hz:ddfcd1d0:D4). El $0 sin la casilla lo rechazan el refine
 *  del alta y `updateRawMaterial`, que ven lo guardado. */
const costoQueSeGuardaOCero = (negativo: string) =>
  z.number().min(0, negativo).refine(seGuardaMayorACero, COSTO_NO_CABE).refine(cabeEnLaColumna, COSTO_MUY_GRANDE)

/** «Precio de surtido» de una presentación (CEDIS fase 2, hz:5e629f81:D4), en pesos con IVA. null lo quita. Lo usan el panel y el MCP. */
export const precioDeSurtido = () =>
  z
    .number({ invalid_type_error: 'El precio de surtido debe ser un número' })
    .finite('El precio de surtido debe ser un número finito')
    .min(0, 'El precio de surtido debe ser 0 o más')
    .max(9_999_999.99, 'El precio de surtido excede el máximo permitido')
    .refine(n => Number(n.toFixed(2)) === n, 'El precio de surtido lleva hasta 2 decimales')
    .nullable()

/** «Ubicación en almacén» (CEDIS fase 2, hz:5e629f81:D4): texto libre («A1-P2»). Vacío = sin ubicación; sin el campo se conserva. */
const ubicacionEnAlmacen = z
  .string()
  .trim()
  .max(40, 'La ubicación lleva hasta 40 letras')
  .nullable()
  .transform(v => v || null)
  .optional()

export const CreateRawMaterialSchema = z.object({
  body: z
    .object({
      name: z.string().min(1, 'El nombre del insumo es obligatorio'),
      description: z.string().optional(),
      sku: z.string().min(1, 'El SKU del insumo es obligatorio'),
      gtin: z.string().optional(),
      category: z.nativeEnum(RawMaterialCategory),
      currentStock: z.number().min(0, 'El stock actual no puede ser negativo'),
      unit: z.nativeEnum(Unit, { errorMap: () => ({ message: 'La unidad de medida no es válida' }) }),
      minimumStock: z.number().min(0, 'El stock mínimo no puede ser negativo'),
      reorderPoint: z.number().min(0, 'El punto de reorden no puede ser negativo'),
      maximumStock: z.number().min(0).nullish(), // Accept null, undefined, or number
      costPerUnit: costoQueSeGuardaOCero('El costo por unidad no puede ser negativo'),
      // Codex código r1 #1 (hz:ddfcd1d0:D4): ≥ 0, no > 0. El panel manda el costo promedio igual al costo, y un insumo «Lo hacemos
      // aquí» se da de alta a $0; con «positive» el alta desde el panel fallaba siempre. El costo en sí lo cuida el refine de abajo.
      avgCostPerUnit: costoQueSeGuardaOCero('El costo promedio no puede ser negativo').nullish(),
      perishable: z.boolean().default(false),
      shelfLifeDays: z.number().int().positive().nullish(), // Accept null, undefined, or number
      notifyOnLowStock: z.boolean().optional(),
      // «Lo hacemos aquí» (hz:ddfcd1d0:D4): aparece en «Registrar producción».
      producedInHouse: z.boolean().optional(),
      // D8: el IVA con que se compra este insumo. Sin él, la columna pone IVA_16; uno fuera del vocabulario es 400 (nada se
      // vuelve IVA_16 en silencio).
      ivaCompra: ivaCompraSchema.optional(),
      storageLocation: ubicacionEnAlmacen,
    })
    // Costo $0 sólo para lo que se hace aquí: su costo ya va en la receta del producto que lo vende (la pieza horneada dentro de
    // la receta de la concha). Un insumo comprado sigue pidiendo su costo.
    .refine(data => data.costPerUnit > 0 || data.producedInHouse === true, {
      message: COSTO_MAYOR_A_CERO,
      path: ['costPerUnit'],
    })
    .refine(data => data.minimumStock <= data.reorderPoint, {
      message: 'El stock mínimo debe ser menor o igual al punto de reorden',
      path: ['minimumStock'],
    })
    .refine(
      data => {
        // Only validate if maximumStock is provided (not null and not undefined)
        if (data.maximumStock != null) {
          return data.reorderPoint <= data.maximumStock
        }
        return true
      },
      {
        message: 'El punto de reorden debe ser menor o igual al stock máximo',
        path: ['reorderPoint'],
      },
    )
    .refine(
      data => {
        // Only validate if maximumStock is provided (not null and not undefined)
        if (data.maximumStock != null) {
          return data.minimumStock <= data.maximumStock
        }
        return true
      },
      {
        message: 'El stock mínimo debe ser menor o igual al stock máximo',
        path: ['minimumStock'],
      },
    )
    .refine(
      data => {
        // Perishable items MUST have shelfLifeDays (used to calculate batch expiration dates)
        if (data.perishable && !data.shelfLifeDays) {
          return false
        }
        return true
      },
      {
        message: 'Los insumos perecederos necesitan los días de vida útil',
        path: ['shelfLifeDays'],
      },
    ),
})

export const UpdateRawMaterialSchema = z.object({
  params: z.object({
    venueId: z.string().cuid(),
    rawMaterialId: cuidLikeId(),
  }),
  body: z
    .object({
      name: z.string().min(1).optional(),
      description: z.string().optional(),
      sku: z.string().min(1).optional(),
      gtin: z.string().nullish(),
      category: z.nativeEnum(RawMaterialCategory).optional(),
      // Se ignora: la existencia sólo cambia con un ajuste (updateRawMaterial la quita). Sin tope en 0 porque el editor la
      // reenvía tal cual y una existencia negativa (vendido sin existencia) tumbaba el guardado con 400 (D40, Codex r1 #8).
      currentStock: z.number().optional(),
      unit: z.nativeEnum(Unit, { errorMap: () => ({ message: 'La unidad de medida no es válida' }) }).optional(),
      minimumStock: z.number().min(0).optional(),
      reorderPoint: z.number().min(0).optional(),
      maximumStock: z.number().min(0).nullish(), // Accept null, undefined, or number
      // Un $0 sólo vale con «Lo hacemos aquí»; como depende de lo guardado, lo decide `updateRawMaterial` (hz:ddfcd1d0:D4).
      costPerUnit: costoQueSeGuardaOCero('El costo por unidad no puede ser negativo').optional(),
      perishable: z.boolean().optional(),
      shelfLifeDays: z.number().int().positive().nullish(), // Accept null, undefined, or number
      active: z.boolean().optional(),
      notifyOnLowStock: z.boolean().optional(),
      producedInHouse: z.boolean().optional(),
      ivaCompra: ivaCompraSchema.optional(), // D8, como en el alta
      storageLocation: ubicacionEnAlmacen,
    })
    .refine(
      data => {
        // If both minimumStock and reorderPoint are provided, validate relationship
        if (data.minimumStock !== undefined && data.reorderPoint !== undefined) {
          return data.minimumStock <= data.reorderPoint
        }
        return true
      },
      {
        message: 'El stock mínimo debe ser menor o igual al punto de reorden',
        path: ['minimumStock'],
      },
    )
    .refine(
      data => {
        // If both reorderPoint and maximumStock are provided, validate relationship
        if (data.reorderPoint != null && data.maximumStock != null) {
          return data.reorderPoint <= data.maximumStock
        }
        return true
      },
      {
        message: 'El punto de reorden debe ser menor o igual al stock máximo',
        path: ['reorderPoint'],
      },
    )
    .refine(
      data => {
        // If both minimumStock and maximumStock are provided, validate relationship
        if (data.minimumStock != null && data.maximumStock != null) {
          return data.minimumStock <= data.maximumStock
        }
        return true
      },
      {
        message: 'El stock mínimo debe ser menor o igual al stock máximo',
        path: ['minimumStock'],
      },
    )
    .refine(
      data => {
        // If perishable is set to true, must have shelfLifeDays
        if (data.perishable === true && !data.shelfLifeDays) {
          return false
        }
        return true
      },
      {
        message: 'Los insumos perecederos necesitan los días de vida útil',
        path: ['shelfLifeDays'],
      },
    ),
})

export const AdjustStockSchema = z.object({
  params: z.object({
    venueId: z.string().cuid(),
    rawMaterialId: cuidLikeId(),
  }),
  body: z.object({
    quantity: z
      .number()
      .finite('La cantidad debe ser un número finito')
      .max(999_999_999.999, 'La cantidad excede el máximo permitido')
      .min(-999_999_999.999, 'La cantidad es menor al mínimo permitido'),
    type: z
      .nativeEnum(RawMaterialMovementType)
      .refine(
        value => value !== RawMaterialMovementType.TRANSFER_OUT && value !== RawMaterialMovementType.TRANSFER_IN,
        'Los movimientos de traslado solo pueden generarse desde el flujo de traslados entre sucursales',
      ),
    reason: z.string().optional(),
    reference: z.string().optional(),
    lastSeenMovementId,
    expectedStock,
    ...dashboardWasteFields,
  }),
})

export const GetRawMaterialsQuerySchema = z.object({
  query: z.object({
    category: z.nativeEnum(RawMaterialCategory).optional(),
    lowStock: z.enum(['true', 'false']).optional(),
    active: z.enum(['true', 'false']).optional(),
    search: z.string().optional(),
  }),
})

// ==========================================
// RECIPE SCHEMAS
// ==========================================

// Ingrediente que un extra de ese grupo puede sustituir al vender (hz:e8fc64b1:D5). Opcionales: si no viajan, el renglón conserva lo que tenía.
const ingredienteVariable = { isVariable: z.boolean().optional(), linkedModifierGroupId: cuidLikeId().nullish() }

export const CreateRecipeSchema = z.object({
  params: z.object({
    venueId: z.string().cuid(),
    productId: cuidLikeId(),
  }),
  body: z.object({
    portionYield: z.number().int().positive().default(1),
    prepTime: z.number().int().positive().nullish(), // Accept null or undefined
    cookTime: z.number().int().positive().nullish(), // Accept null or undefined
    notes: z.string().optional(),
    lines: z.array(
      z.object({
        rawMaterialId: cuidLikeId(),
        quantity: recipeLineQuantity(),
        unit: z.nativeEnum(Unit),
        isOptional: z.boolean().default(false),
        substituteNotes: z.string().nullish(), // Accept null, undefined, or string
        ...ingredienteVariable,
      }),
    ),
  }),
})

export const UpdateRecipeSchema = z.object({
  params: z.object({
    venueId: z.string().cuid(),
    productId: cuidLikeId(),
  }),
  body: z
    .object({
      portionYield: z.number().int().positive().optional(),
      // .nullish() (= .optional().nullable()) so the dashboard can send null for
      // empty time fields. CreateRecipeSchema already does this; UpdateRecipeSchema
      // didn't and rejected legitimate "I cleared the field" submissions.
      prepTime: z.number().int().positive().nullish(),
      cookTime: z.number().int().positive().nullish(),
      notes: z.string().nullish(),
      lines: z
        .array(
          z.object({
            rawMaterialId: cuidLikeId(),
            quantity: recipeLineQuantity(),
            unit: z.nativeEnum(Unit),
            isOptional: z.boolean().default(false),
            substituteNotes: z.string().nullish(), // Accept null, undefined, or string
            ...ingredienteVariable,
          }),
        )
        .optional(),
      // La cantidad de UN ingrediente que ya está, junto con lo de arriba y sin mandar los demás. `unit`: en la que se escribió; si ya es otra, 409.
      lineQuantity: z.object({ rawMaterialId: cuidLikeId(), unit: z.nativeEnum(Unit), quantity: recipeLineQuantity() }).optional(),
    })
    .refine(b => !(b.lines && b.lineQuantity), { message: 'Manda la lista completa de ingredientes o la cantidad de uno, no las dos' }),
})

export const AddRecipeLineSchema = z.object({
  params: z.object({
    venueId: z.string().cuid(),
    productId: cuidLikeId(),
  }),
  body: z.object({
    rawMaterialId: cuidLikeId(),
    quantity: recipeLineQuantity(),
    unit: z.nativeEnum(Unit),
    isOptional: z.boolean().default(false),
    substituteNotes: z.string().nullish(), // Accept null, undefined, or string
    ...ingredienteVariable,
  }),
})

export const UpdateRecipeLineSchema = z.object({
  params: z.object({
    venueId: z.string().cuid(),
    productId: cuidLikeId(),
    recipeLineId: cuidLikeId(),
  }),
  body: z
    .object({
      quantity: recipeLineQuantity().optional(),
      unit: z.nativeEnum(Unit).optional(),
      isOptional: z.boolean().optional(),
      substituteNotes: z.string().nullish().optional(),
    })
    .refine(d => Object.keys(d).length > 0, { message: 'Cambia al menos un dato de la línea de la receta' }),
})

// ==========================================
// SUPPLIER SCHEMAS
// ==========================================

export const CreateSupplierSchema = z.object({
  body: z.object({
    name: z.string().min(1, 'El nombre del proveedor es obligatorio'),
    contactName: z.string().optional(),
    email: z.string().email().optional(),
    phone: z.string().optional(),
    website: z.string().url().optional(),
    address: z.string().optional(),
    city: z.string().optional(),
    state: z.string().optional(),
    country: z.string().default('MX'),
    zipCode: z.string().optional(),
    taxId: z.string().optional(),
    leadTimeDays: z.number().int().positive().default(3),
    minimumOrder: z.number().min(0).optional(),
    notes: z.string().optional(),
  }),
})

export const UpdateSupplierSchema = z.object({
  params: z.object({
    venueId: z.string().cuid(),
    supplierId: z.string().cuid(),
  }),
  body: z.object({
    name: z.string().min(1).optional(),
    contactName: z.string().optional(),
    email: z.string().email().optional(),
    phone: z.string().optional(),
    website: z.string().url().optional(),
    address: z.string().optional(),
    city: z.string().optional(),
    state: z.string().optional(),
    country: z.string().optional(),
    zipCode: z.string().optional(),
    taxId: z.string().optional(),
    rating: z.number().min(1).max(5).optional(),
    reliabilityScore: z.number().min(0).max(1).optional(),
    leadTimeDays: z.number().int().positive().optional(),
    minimumOrder: z.number().min(0).optional(),
    active: z.boolean().optional(),
    notes: z.string().optional(),
  }),
})

export const CreateSupplierPricingSchema = z.object({
  params: z.object({
    venueId: z.string().cuid(),
    supplierId: z.string().cuid(),
  }),
  body: z
    .object({
      rawMaterialId: cuidLikeId(),
      pricePerUnit: costoQueSeGuarda('El precio por unidad debe ser mayor a cero'),
      unit: z.nativeEnum(Unit),
      minimumQuantity: z.number().positive().default(1),
      // Menor a 1: con 100 % la orden salía a $0 (D42, Codex r1 #9; en producción 0 tarifas con descuento, 7-dic).
      bulkDiscount: z.number().min(0).lt(1, 'El descuento por volumen debe ser menor al 100 %').optional(),
      effectiveFrom: z.string().datetime(),
      effectiveTo: z.string().datetime().optional(),
      // D3 (hz:e0204fcf:D3): el panel liga proveedores al guardar un insumo sin pisar el precio de los que ya tenían.
      onlyIfMissing: z.boolean().optional(),
      // D2 (hz:b3f543f2:D2): el DUEÑO escribió el precio de un proveedor; es la tarifa que vio en el editor, o `null` si no tenía.
      replacesPricingId: cuidLikeId().nullable().optional(),
    })
    .refine(data => !(data.onlyIfMissing && data.replacesPricingId !== undefined), {
      message: 'Elige agregar el proveedor o cambiar su precio, no las dos cosas',
      path: ['replacesPricingId'],
    })
    // Codex r1 #9: cambiar el precio vale desde ahora y sin fecha final (con una ya pasada cerraba la vigente y dejaba una vencida).
    .refine(data => !(data.replacesPricingId !== undefined && data.effectiveTo), {
      message: 'Cambiar el precio vale desde ahora y sin fecha final',
      path: ['effectiveTo'],
    })
    .refine(
      data => {
        // If effectiveTo is provided, it must be after effectiveFrom
        if (data.effectiveTo) {
          return new Date(data.effectiveTo) > new Date(data.effectiveFrom)
        }
        return true
      },
      {
        message: 'La fecha final de vigencia debe ser posterior a la fecha inicial',
        path: ['effectiveTo'],
      },
    ),
})

export const GetSupplierRecommendationsSchema = z.object({
  params: z.object({
    venueId: z.string().cuid(),
    rawMaterialId: cuidLikeId(),
  }),
  query: z.object({
    quantity: z.string().transform(Number).optional(),
  }),
})

// ==========================================
// PURCHASE ORDER SCHEMAS
// ==========================================

const precisionDelRenglon = (decimales: number) => ({
  message: `Máximo ${decimales} decimales`,
  params: { code: 'PURCHASE_ORDER_ITEM_PRECISION', messageEn: `At most ${decimales} decimal places` },
})

/**
 * Renglón de orden de compra: insumo de cocina O producto de reventa, nunca los dos.
 *
 * Vive aparte y se comparte entre CREAR y EDITAR a propósito. Cuando cada esquema
 * tenía su propia copia, sólo se actualizó el de crear: el de editar siguió exigiendo
 * `rawMaterialId` y desconociendo `productId`, y como editar BORRA los renglones y los
 * recrea, cualquier edición de una orden con mercancía de tienda o la rechazaba con un
 * mensaje incomprensible o se llevaba esas líneas por delante, recalculando los totales
 * sobre lo que quedaba. Una sola definición hace imposible que vuelvan a divergir.
 */
const renglonOrdenDeCompra = z
  .object({
    // Ambos son opcionales aquí y la exclusividad se valida abajo. Esta es la capa
    // que da el mensaje LEGIBLE; la garantía dura la da el CHECK de la base
    // (`PurchaseOrderItem_insumo_xor_producto`), porque hay rutas de escritura
    // —/mobile, chatbot, autoReorder— que no pasan por este esquema.
    rawMaterialId: cuidLikeId().optional(),
    productId: cuidLikeId().optional(),
    // PurchaseOrderItem.quantityOrdered: Decimal(12,3), checked after the same rounding as Postgres.
    quantityOrdered: z
      .number()
      .finite('La cantidad debe ser un número finito')
      .positive('La cantidad debe ser mayor a cero')
      .refine(
        value => new Decimal(value).toDecimalPlaces(3, Decimal.ROUND_HALF_UP).lt(1_000_000_000),
        'La cantidad debe guardarse por debajo de 1,000,000,000 (se redondea a 3 decimales)',
      )
      .pipe(z.number().refine(value => new Decimal(value).decimalPlaces() <= 3, precisionDelRenglon(3))),
    // D41 · T0b: la regla de °C/°F (sólo en los mismos grados que su insumo) la aplica el servicio, que conoce el insumo.
    unit: z.nativeEnum(Unit),
    // El precio lo decide una sola regla, la misma de todo costo por unidad: se guarda a 8 decimales y se rechaza
    // sólo si no cabe o si se guardaría en $0. Aquí no se rechaza el noveno decimal (son milmillonésimas de peso).
    unitPrice: costoQueSeGuarda('El precio unitario debe ser mayor a cero'),
    // Presentación de compra del insumo ("caja"). Si viene, `quantityOrdered`
    // y `unitPrice` están EN ESA presentación (50 cajas a $360 la caja) y se
    // convierten a la unidad base al recibir. Si NO viene, el renglón se
    // comporta byte-idéntico a como se comportaba antes de existir esto.
    //
    // En EDITAR, el id del renglón permite conservar el factor de la presentación guardada.
    presentationName: z.string().trim().min(1).max(40).optional(),
    // D8: el IVA de compra del renglón. Opcional (una pestaña anterior no lo manda) y nunca `null`: ni 8 ni 'IVA_8'.
    // Todos los renglones lo traen o ninguno; eso lo valida la orden (`ivaPorRenglonTodosONinguno`).
    ivaCompra: ivaCompraSchema.optional(),
  })
  .superRefine((item, ctx) => {
    const overflow = purchaseOrderAmountOverflow('importe del renglón', importeDelRenglon(item))
    if (overflow) ctx.addIssue({ code: z.ZodIssueCode.custom, message: overflow, path: ['unitPrice'] })

    const insumo = !!item.rawMaterialId
    const producto = !!item.productId

    if (insumo && producto) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Un renglón no puede ser insumo y producto a la vez. Indica sólo uno.',
        path: ['productId'],
      })
    }
    if (!insumo && !producto) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Cada renglón debe indicar un insumo o un producto.',
        path: ['rawMaterialId'],
      })
    }
    if (producto && item.presentationName) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Las presentaciones de compra todavía no aplican a mercancía de reventa. Captura la cantidad en la unidad del producto.',
        path: ['presentationName'],
      })
    }
  })

// Both rates are stored as Decimal(5,4); the purchase order accepts fractions from 0 to 1.
const purchaseOrderRate = (message: string) => z.number().finite(message).min(0, message).max(1, message)
const purchaseOrderTaxRate = purchaseOrderRate('El impuesto debe estar entre 0 y 100 %')
const purchaseOrderCommissionRate = purchaseOrderRate('La comisión debe estar entre 0 y 100 %')

/** D8: o todos los renglones traen `ivaCompra` o ninguno (el modo lo dice la petición). Devuelve si todos lo traen. */
function ivaPorRenglonTodosONinguno(items: Array<{ ivaCompra?: IvaCompra }>, ctx: z.RefinementCtx): boolean {
  const conIva = items.filter(item => item.ivaCompra).length
  if (conIva > 0 && conIva < items.length) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Todos los renglones deben traer su IVA de compra, o ninguno.', path: ['items'] })
  }
  return conIva === items.length
}

const purchaseOrderOperationId = z.string().uuid('La llave del guardado no es válida').optional()

export const CreatePurchaseOrderSchema = z.object({
  body: z
    .object({
      operationId: purchaseOrderOperationId,
      allowDuplicateOf: z
        .array(z.string().cuid('El folio de la orden revisada no es válido'), {
          invalid_type_error: 'Indica los folios de las órdenes revisadas',
        })
        .max(100, 'Puedes confirmar hasta 100 folios revisados')
        .optional(),
      expectedStaffId: z.string().cuid('La cuenta de la captura no es válida').optional(),
      status: z
        .enum([PurchaseOrderStatus.DRAFT, PurchaseOrderStatus.CONFIRMED], {
          errorMap: () => ({ message: 'El alta sólo puede confirmarse o guardarse como borrador' }),
        })
        .optional(),
      supplierId: z.string().cuid(),
      orderDate: z.string().datetime(),
      expectedDeliveryDate: z.string().datetime().optional(),
      taxRate: purchaseOrderTaxRate.default(0.16),
      commissionRate: purchaseOrderCommissionRate.default(0),
      notes: z.string().optional(),
      // Shipping address (optional custom delivery location)
      shippingAddressType: z.enum(['VENUE', 'CUSTOM']).default('VENUE'),
      shippingAddress: z.string().optional(),
      shippingCity: z.string().optional(),
      shippingState: z.string().optional(),
      shippingZipCode: z.string().optional(),
      items: z.array(renglonOrdenDeCompra).min(1, 'La orden de compra necesita al menos un renglón'),
    })
    .superRefine(({ items, taxRate, commissionRate }, ctx) => {
      // Por renglón (todos con IVA) el impuesto sale de cada renglón; sin IVA, la llamada de D51 con el taxRate de cabecera.
      const totales = ivaPorRenglonTodosONinguno(items, ctx)
        ? calcularTotalesPorRenglon(
            items.map(item => ({ ...item, ivaCompra: item.ivaCompra as IvaCompra })),
            commissionRate,
          )
        : calcularTotalesDeOrden(subtotalDeRenglones(items), taxRate, commissionRate)
      const overflow = purchaseOrderHeaderOverflow(totales)
      if (overflow) ctx.addIssue({ code: z.ZodIssueCode.custom, message: overflow, path: ['items'] })
    }),
})

export const UpdatePurchaseOrderSchema = z.object({
  params: z.object({
    venueId: z.string().cuid(),
    purchaseOrderId: z.string().cuid(),
  }),
  body: z
    .object({
      operationId: purchaseOrderOperationId,
      status: z.nativeEnum(PurchaseOrderStatus).optional(),
      // D56: `null` borra el dato; omitirlo lo conserva (paneles anteriores).
      expectedDeliveryDate: z.string().datetime().nullable().optional(),
      notes: z.string().nullable().optional(),
      items: z
        .array(renglonOrdenDeCompra.and(z.object({ id: z.string().cuid('El id del renglón no es válido').nullish() })))
        .min(1, 'La orden de compra necesita al menos un renglón')
        .optional(),
      // D51: el `updatedAt` con que se abrió la orden. Si cambió desde entonces, 409 sin escribir nada.
      version: z.string().datetime({ message: 'La versión de la orden no es válida' }).optional(),
    })
    .superRefine(({ items }, ctx) => {
      if (!items) return
      ivaPorRenglonTodosONinguno(items, ctx)
      const overflow = purchaseOrderAmountOverflow('subtotal', subtotalDeRenglones(items))
      if (overflow) ctx.addIssue({ code: z.ZodIssueCode.custom, message: overflow, path: ['items'] })
    }),
})

// Lo que vio quien capturó: el «Ya recibidos» del renglón (hz:b269897f:D1, dirección 1). Opcional; `null` = sin dato, como hoy.
const loQueVioSchema = z
  .number({ invalid_type_error: MENSAJE_LO_QUE_VIO })
  .nullable()
  .optional()
  .refine(v => v == null || loQueVioEsValido(v), MENSAJE_LO_QUE_VIO)

export const ReceivePurchaseOrderSchema = z.object({
  params: z.object({
    venueId: z.string().cuid(),
    purchaseOrderId: z.string().cuid(),
  }),
  body: z.object({
    receivedDate: z.string().datetime(),
    items: z.array(
      z.object({
        purchaseOrderItemId: z.string().cuid(),
        quantityReceived: z.number().positive(),
        quantityReceivedBefore: loQueVioSchema,
      }),
    ),
  }),
})

export const GetPurchaseOrdersQuerySchema = z.object({
  query: z.object({
    // Accept array of statuses for multi-select filtering (e.g., status[]=SENT&status[]=CONFIRMED)
    status: z.array(z.nativeEnum(PurchaseOrderStatus)).optional(),
    supplierId: z.string().cuid().optional(),
    startDate: z.string().datetime().optional(),
    endDate: z.string().datetime().optional(),
    pendingOnly: z.enum(['true', 'false'], { message: 'El filtro Por enviar debe ser verdadero o falso' }).optional(),
    pendingCountOnly: z.enum(['true', 'false'], { message: 'El indicador de sólo conteo debe ser verdadero o falso' }).optional(),
    pendingPage: z.string().optional(),
    search: z.string().optional(),
  }),
})

// D54: ids separados por coma (un arreglo en la URL se rompe pasados 20 valores). Hasta 100 por lista; el servicio
// vuelve a contar las dos juntas.
const LISTA_DE_IDS = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}(,[A-Za-z0-9][A-Za-z0-9_-]{0,63}){0,99}$/
const listaDeIds = () =>
  z
    .string({ message: 'La lista de productos o insumos no es válida' })
    .regex(LISTA_DE_IDS, { message: 'La lista de productos o insumos no es válida (hasta 100, separados por coma)' })
    .optional()

export const YaPedidoQuerySchema = z.object({
  params: z.object({ venueId: z.string().cuid() }),
  query: z.object({
    rawMaterialIds: listaDeIds(),
    productIds: listaDeIds(),
    excludeOrderId: existingId('La orden que se edita no es válida').optional(),
  }),
})

export const SubmitForApprovalSchema = z.object({
  params: z.object({
    venueId: z.string().cuid(),
    purchaseOrderId: z.string().cuid(),
  }),
})

export const ApprovePurchaseOrderSchema = z.object({
  params: z.object({
    venueId: z.string().cuid(),
    purchaseOrderId: z.string().cuid(),
  }),
  body: z.object({
    autoSend: z.boolean().default(false), // Automatically send to supplier after approval
  }),
})

export const RejectPurchaseOrderSchema = z.object({
  params: z.object({
    venueId: z.string().cuid(),
    purchaseOrderId: z.string().cuid(),
  }),
  body: z.object({
    // Obligatorio a propósito, y en español porque este mensaje se le muestra tal cual
    // al usuario. Un rechazo sin motivo le hace perder el día a quien capturó la orden:
    // no sabe qué corregir y tiene que ir a preguntar.
    reason: z.string().trim().min(1, 'Escribe el motivo del rechazo').max(500, 'El motivo no puede pasar de 500 caracteres'),
  }),
})

export const TransitionPurchaseOrderStatusSchema = z.object({
  params: z.object({
    venueId: z.string().cuid(),
    purchaseOrderId: z.string().cuid(),
  }),
  body: z.object({
    newStatus: z.nativeEnum(PurchaseOrderStatus),
    reason: z.string().optional(),
    notes: z.string().optional(),
  }),
})

export const UpdatePurchaseOrderFeesSchema = z.object({
  params: z.object({
    venueId: z.string().cuid(),
    purchaseOrderId: z.string().cuid(),
  }),
  body: z.object({
    operationId: purchaseOrderOperationId,
    taxRate: purchaseOrderTaxRate.optional(),
    commissionRate: purchaseOrderCommissionRate.optional(),
    // D51: el `updatedAt` con que se abrió la orden. Si cambió desde entonces, 409 sin escribir nada.
    version: z.string().datetime({ message: 'La versión de la orden no es válida' }).optional(),
  }),
})

// «Cerrar lo que falta» (hz:5e629f81:D1): los renglones pendientes que se cierran y la versión de la orden que se vio. Con `dryRun`
// sólo se calcula la vista previa; sin él, el número de operación es obligatorio (un reintento no cierra dos veces).
export const CerrarLoQueFaltaSchema = z.object({
  params: z.object({
    venueId: z.string().cuid(),
    purchaseOrderId: z.string().cuid(),
  }),
  body: z
    .object({
      itemIds: z
        .array(existingId('El renglón no es válido'), { invalid_type_error: 'Indica los renglones que se cierran' })
        .min(1, 'Elige al menos un renglón para cerrar')
        .max(1000, 'Puedes cerrar hasta 1,000 renglones a la vez'),
      version: z.string().datetime({ message: 'La versión de la orden no es válida' }),
      dryRun: z.boolean().optional(),
      operationId: purchaseOrderOperationId,
    })
    .refine(b => b.dryRun === true || Boolean(b.operationId), {
      message: 'Falta el número de la operación del cierre',
      path: ['operationId'],
    }),
})

export const UpdatePurchaseOrderItemStatusSchema = z.object({
  params: z.object({
    venueId: z.string().cuid(),
    purchaseOrderId: z.string().cuid(),
    itemId: z.string().cuid(),
  }),
  body: z.object({
    receiveStatus: z.nativeEnum(PurchaseOrderItemStatus),
    quantityReceived: z.number().min(0).optional(), // For RECEIVED status
    quantityReceivedBefore: loQueVioSchema,
    notes: z.string().optional(),
    // Fecha en que se recibió la mercancía (opcional). Si no viene, se usa la fecha actual.
    // Sólo aplica cuando la transición resulta en stock entrante (→ RECEIVED).
    receivedDate: z.string().datetime({ message: 'receivedDate debe ser una fecha ISO válida' }).optional(),
  }),
})

export const ReceiveAllItemsSchema = z.object({
  params: z.object({
    venueId: z.string().cuid(),
    purchaseOrderId: z.string().cuid(),
  }),
  body: z.object({
    receivedDate: z.string().datetime().optional(),
  }),
})

export const ReceiveNoItemsSchema = z.object({
  params: z.object({
    venueId: z.string().cuid(),
    purchaseOrderId: z.string().cuid(),
  }),
  body: z.object({
    reason: z.string().optional(),
  }),
})

// ==========================================
// PRICING POLICY SCHEMAS
// ==========================================

export const CreatePricingPolicySchema = z.object({
  params: z.object({
    venueId: z.string().cuid(),
    productId: cuidLikeId(),
  }),
  body: z.object({
    pricingStrategy: z.nativeEnum(PricingStrategy),
    targetFoodCostPercentage: z.number().min(0).max(100).optional(),
    targetMarkupPercentage: z.number().min(0).optional(),
    minimumPrice: z.number().min(0).optional(),
  }),
})

export const UpdatePricingPolicySchema = z.object({
  params: z.object({
    venueId: z.string().cuid(),
    productId: cuidLikeId(),
  }),
  body: z.object({
    pricingStrategy: z.nativeEnum(PricingStrategy).optional(),
    targetFoodCostPercentage: z.number().min(0).max(100).optional(),
    targetMarkupPercentage: z.number().min(0).optional(),
    minimumPrice: z.number().min(0).optional(),
    currentPrice: z.number().min(0).optional(),
  }),
})

export const CalculatePriceSchema = z.object({
  params: z.object({
    venueId: z.string().cuid(),
    productId: cuidLikeId(),
  }),
})

// ==========================================
// ALERT SCHEMAS
// ==========================================

export const GetAlertsQuerySchema = z.object({
  query: z.object({
    status: z.nativeEnum(AlertStatus).optional(),
    alertType: z.nativeEnum(AlertType).optional(),
  }),
})

export const AcknowledgeAlertSchema = z.object({
  params: z.object({
    venueId: z.string().cuid(),
    alertId: z.string().cuid(),
  }),
})

export const ResolveAlertSchema = z.object({
  params: z.object({
    venueId: z.string().cuid(),
    alertId: z.string().cuid(),
  }),
})

// ==========================================
// REPORT SCHEMAS
// ==========================================

export const GetPMIXReportSchema = z.object({
  params: z.object({
    venueId: z.string().cuid(),
  }),
  query: z
    .object({
      startDate: z.string().datetime(),
      endDate: z.string().datetime(),
    })
    .refine(
      data => {
        return new Date(data.endDate) > new Date(data.startDate)
      },
      {
        message: 'La fecha final debe ser posterior a la fecha inicial',
        path: ['endDate'],
      },
    ),
})

export const GetProfitabilityReportSchema = z.object({
  params: z.object({
    venueId: z.string().cuid(),
  }),
  query: z.object({
    categoryId: existingId('El ID de la categoría no es válido').optional(),
  }),
})

export const GetIngredientUsageReportSchema = z.object({
  params: z.object({
    venueId: z.string().cuid(),
  }),
  query: z
    .object({
      startDate: z.string().datetime(),
      endDate: z.string().datetime(),
      rawMaterialId: cuidLikeId().optional(),
    })
    .refine(
      data => {
        return new Date(data.endDate) > new Date(data.startDate)
      },
      {
        message: 'La fecha final debe ser posterior a la fecha inicial',
        path: ['endDate'],
      },
    ),
})

// ==========================================
// COMMON SCHEMAS
// ==========================================

export const VenueIdParamsSchema = z.object({
  params: z.object({
    venueId: z.string().cuid(),
  }),
})

export const RawMaterialIdParamsSchema = z.object({
  params: z.object({
    venueId: z.string().cuid(),
    rawMaterialId: cuidLikeId(),
  }),
})

/**
 * Presentaciones de compra/salida de un insumo (CEDIS): "1 caja = 360 piezas".
 * El factor es explícito por producto, así que puede cruzar dimensiones
 * (kilos↔piezas) — el servicio valida duplicados y unicidad de compra/salida.
 */
export const SetRawMaterialPresentationsSchema = z.object({
  params: z.object({
    venueId: z.string().cuid(),
    rawMaterialId: cuidLikeId(),
  }),
  body: z.object({
    presentations: z
      .array(
        z.object({
          name: z
            .string()
            .trim()
            .min(1, 'El nombre de la presentación es requerido')
            .max(40, 'El nombre es demasiado largo')
            // Nombres de empaque reales ("caja", "cono", "costal", "bolsa 5 kg",
            // "media-caja", "1/2 tarima"). Se prohíben `<>` y demás marcado: este
            // nombre se congela en `PurchaseOrderItem.presentationName` y está
            // pensado para imprimirse después en la orden de compra / remisión,
            // donde ya no lo protege el escapado de React.
            .regex(/^[\p{L}\p{N} .,'/()-]+$/u, "El nombre sólo puede tener letras, números y . , ' / ( ) -"),
          factorToBase: z
            .number()
            .finite('El factor debe ser un número finito')
            .positive('El factor debe ser mayor que cero')
            .max(999_999.999999, 'El factor excede el máximo permitido'),
          // «Empaque vacío» (CEDIS, hz:8c61d087:D1), en la unidad base. Sin el campo se conserva el guardado; null lo quita.
          tareWeight: z
            .number()
            .finite('El empaque vacío debe ser un número finito')
            .min(0, 'El empaque vacío debe ser 0 o más')
            .max(999_999.999999, 'El empaque vacío excede el máximo permitido')
            .nullable()
            .optional(),
          transferPrice: precioDeSurtido().optional(),
          isPurchase: z.boolean().optional(),
          isDefaultOut: z.boolean().optional(),
        }),
      )
      .max(20, 'Máximo 20 presentaciones por insumo'),
    // Las que el panel tenía a la vista al editar (hz:5e629f81:D4): si ya cambiaron, 409 y no se guarda nada.
    expectedPresentations: z
      .array(
        z.object({
          name: z.string(),
          factorToBase: z.number(),
          tareWeight: z.number().nullable(),
          transferPrice: z.number().nullable(),
          isPurchase: z.boolean(),
          isDefaultOut: z.boolean(),
        }),
      )
      .max(100, 'Máximo 100 presentaciones')
      .optional(),
  }),
})

export const SupplierIdParamsSchema = z.object({
  params: z.object({
    venueId: z.string().cuid(),
    supplierId: z.string().cuid(),
  }),
})

export const PurchaseOrderIdParamsSchema = z.object({
  params: z.object({
    venueId: z.string().cuid(),
    purchaseOrderId: z.string().cuid(),
  }),
})

export const ProductIdParamsSchema = z.object({
  params: z.object({
    venueId: z.string().cuid(),
    productId: cuidLikeId(),
  }),
})

// ==========================================
// PRODUCT INVENTORY (QUANTITY TRACKING) SCHEMAS
// ==========================================

export const AdjustProductInventoryStockSchema = z.object({
  params: z.object({
    venueId: z.string().cuid(),
    productId: cuidLikeId(),
  }),
  body: z.object({
    quantity: z.number().finite('La cantidad debe ser un número finito'),
    type: z.nativeEnum(MovementType),
    reason: z.string().optional(),
    reference: z.string().optional(),
    // El 0 vale: mercancía regalada (hz:5b427945:D3). No pisa el costo del producto (`adjustInventoryStockInTx`).
    unitCost: z.number().finite('El costo unitario debe ser un número').nonnegative('El costo unitario no puede ser negativo').optional(),
    supplier: z.string().optional(),
    lastSeenMovementId,
    expectedStock,
    ...dashboardWasteFields,
  }),
})

// ==========================================
// PRODUCT WIZARD SCHEMAS (NEW)
// ==========================================

// ✅ WORLD-CLASS: Inventory tracking method (Toast/Square/Shopify pattern)
export const InventoryMethodEnum = z.enum(['QUANTITY', 'RECIPE'])

export const ProductWizardStep1Schema = z.object({
  params: z.object({
    venueId: z.string().cuid(),
  }),
  body: z.object({
    name: z.string().min(1, 'El nombre del producto es obligatorio'),
    description: z.string().optional(),
    price: z.number().positive('El precio debe ser mayor a cero'),
    categoryId: existingId('El ID de la categoría no es válido'),
    imageUrl: z.union([z.string().url(), z.literal('')]).optional(),
    // SKU optional — if omitted/empty, backend auto-generates.
    // GTIN optional — Global Trade Item Number (UPC/EAN barcode).
    sku: z.string().max(64).optional(),
    gtin: z.string().max(32).optional(),
    // Marca (hz:5fad4f26:D18): con la regla del alta normal.
    ...ProductBodyBase.pick({ brand: true }).shape,
    // Estación de impresión (ruteo de comandas)
    printStationId: z.string().min(1, 'La estación es requerida').nullable().optional(),
  }),
})

export const ProductWizardStep2Schema = z.object({
  // `venueId` se conserva: la validación REEMPLAZA req.params y el asistente lo necesita para no
  // tocar productos de otro negocio.
  params: z.object({
    venueId: z.string().cuid(),
    productId: cuidLikeId(),
  }),
  body: z
    .object({
      useInventory: z.boolean(),
      inventoryMethod: InventoryMethodEnum.optional(),
    })
    .refine(
      data => {
        // If useInventory is true, inventoryMethod must be provided
        if (data.useInventory && !data.inventoryMethod) {
          return false
        }
        return true
      },
      {
        message: 'Elige el método de inventario cuando el producto usa inventario',
        path: ['inventoryMethod'],
      },
    ),
})

export const ProductWizardStep3SimpleStockSchema = z.object({
  params: z.object({
    venueId: z.string().cuid(),
    productId: cuidLikeId(),
  }),
  body: z.object({
    // Opcional: sin existencias se guardan mínimo y costo y el saldo queda como esté (el panel ya no relee y reenvía el saldo).
    initialStock: z
      .number({ invalid_type_error: 'Escribe las existencias (puede ser 0)' })
      .min(0, 'Las existencias no pueden ser negativas')
      .optional(),
    reorderPoint: z.number({ invalid_type_error: 'Escribe el mínimo (puede ser 0)' }).min(0, 'El mínimo no puede ser negativo'),
    costPerUnit: z.number({ invalid_type_error: 'Escribe el costo por unidad' }).positive('El costo por unidad debe ser mayor que 0'),
    // Versión del producto que el panel vio en su paso anterior: si cambió en medio, 409 PRODUCT_CHANGED.
    expectedUpdatedAt: z.string().datetime({ message: 'La versión del producto no es válida' }).optional(),
  }),
})

export const ProductWizardStep3RecipeSchema = z.object({
  params: z.object({
    venueId: z.string().cuid(),
    productId: cuidLikeId(),
  }),
  body: z.object({
    portionYield: z.number().int().positive('Las porciones por receta deben ser mayores a cero'),
    prepTime: z.number().int().positive().nullish(), // Accept null or undefined
    cookTime: z.number().int().positive().nullish(), // Accept null or undefined
    notes: z.string().optional(),
    ingredients: z
      .array(
        z.object({
          rawMaterialId: cuidLikeId(),
          quantity: z.number().positive('La cantidad debe ser mayor a cero'),
          unit: z.nativeEnum(Unit),
          isOptional: z.boolean().default(false),
          substituteNotes: z.string().nullish(), // Accept null, undefined, or string
          ...ingredienteVariable,
        }),
      )
      .min(1, 'Agrega al menos un ingrediente'),
  }),
})

// La ventana del producto guarda en UNA petición (hz:2cf27d4c:D3): lo que cambió del producto, sus existencias o su receta, y lo que se vio
// al abrir. Lo que no viaja se queda como esté.
const renglonDeReceta = z.object({
  rawMaterialId: cuidLikeId(),
  quantity: recipeLineQuantity(),
  unit: z.nativeEnum(Unit),
  isOptional: z.boolean().default(false),
  substituteNotes: z.string().nullish(),
  ...ingredienteVariable,
})
export const EditProductWithInventorySchema = z.object({
  params: z.object({ venueId: z.string().cuid(), productId: cuidLikeId() }),
  body: z
    .object({
      product: UpdateProductSchema.shape.body,
      inventory: z.discriminatedUnion('method', [
        z.object({
          method: z.literal('QUANTITY'),
          initialStock: z
            .number({ invalid_type_error: 'Escribe las existencias (puede ser 0)' })
            .min(0, 'Las existencias no pueden ser negativas')
            .optional(),
          reorderPoint: z
            .number({ invalid_type_error: 'Escribe el mínimo (puede ser 0)' })
            .min(0, 'El mínimo no puede ser negativo')
            .optional(),
        }),
        z.object({
          method: z.literal('RECIPE'),
          recipe: z.object({
            portionYield: z.number().int().positive('Las porciones por receta deben ser mayores a cero').optional(),
            prepTime: z.number().int().positive().nullish(),
            cookTime: z.number().int().positive().nullish(),
            notes: z.string().nullish(),
            lines: z.array(renglonDeReceta).min(1, 'Agrega al menos un ingrediente').optional(),
          }),
        }),
      ]),
      // La receta que se leyó al abrir, completa; `null` = no había. Una sin ingredientes también es una receta.
      expectedRecipe: z
        .object({
          id: cuidLikeId(),
          portionYield: z.number(),
          prepTime: z.number().nullable(),
          cookTime: z.number().nullable(),
          notes: z.string().nullable(),
          // Se compara, no se guarda: un renglón viejo puede no cumplir las reglas de hoy.
          lines: z.array(
            z.object({
              rawMaterialId: z.string(),
              quantity: z.number(),
              unit: z.string(),
              isOptional: z.boolean(),
              substituteNotes: z.string().nullable(),
              isVariable: z.boolean(),
              linkedModifierGroupId: z.string().nullable(),
            }),
          ),
        })
        .nullable(),
    })
    .refine(body => body.product.expectedInventoryMethod !== undefined, {
      message: 'Falta cómo se llevaba el inventario al abrir. Vuelve a abrir el producto.',
      path: ['product', 'expectedInventoryMethod'],
    }),
})

export const CreateProductWithInventorySchema = z.object({
  params: z.object({
    venueId: z.string().cuid(),
  }),
  body: z.object({
    product: z.object({
      name: z.string().min(1),
      description: z.string().optional(),
      price: z.number().min(0),
      categoryId: existingId('El ID de la categoría no es válido'),
      imageUrl: z.union([z.string().url(), z.literal('')]).optional(),
      // Los mismos códigos que el paso 1. Sin declararlos zod los tira y el SKU se autogenera (La Galeterie, 5-oct).
      sku: z.string().max(64).optional(),
      gtin: z.string().max(32).optional(),
      // Lo demás que el asistente manda al crear, con las reglas del alta normal: antes también se tiraba.
      ...ProductBodyBase.pick({
        modifierGroupIds: true,
        soldByWeight: true,
        satProductKey: true,
        satUnitKey: true,
        objetoImp: true,
        // «Acepta paquetes», «Requiere crédito» y pago anticipado del servicio: sin declararlos se guardaban los de siempre (hz:cf6cbc51:D6).
        allowCreditRedemption: true,
        requireCreditForBooking: true,
        upfrontPolicy: true,
        // «Disponible»: sin declararlo, un servicio creado apagado nacía activo (hz:0adff0ce:D9).
        active: true,
        // «Tiempo de limpieza»: sin declararlo se perdía y la agenda ofrecía citas pegadas (hz:0adff0ce:D12).
        bufferAfterMin: true,
      }).shape,
      // Marca (hz:5fad4f26:D18): con la regla del alta normal. Sin declararla zod la tiraría.
      ...ProductBodyBase.pick({ brand: true }).shape,
      type: z
        .enum([
          'FOOD',
          'BEVERAGE',
          'ALCOHOL',
          'RETAIL',
          'SERVICE',
          'OTHER',
          'REGULAR',
          'FOOD_AND_BEV',
          'APPOINTMENTS_SERVICE',
          'CLASS',
          'EVENT',
          'DIGITAL',
          'DONATION',
        ])
        .optional(),
      duration: z.number().int().min(1).max(1440).optional(),
      maxParticipants: z.number().int().min(1).optional(),
      // Estación de impresión (ruteo de comandas)
      printStationId: z.string().min(1, 'La estación es requerida').nullable().optional(),
      // Misma regla que el alta y la edición: una casilla apagada puede ir sin etiqueta (mapa «dado»).
      layoutConfig: ClassLayoutConfigSchema.optional().nullable(),
    }),
    inventory: z.object({
      useInventory: z.boolean(),
      inventoryMethod: InventoryMethodEnum.optional(),
    }),
    simpleStock: z
      .object({
        initialStock: z.number().min(0),
        reorderPoint: z.number().min(0),
        costPerUnit: z.number().positive(),
      })
      .optional(),
    recipe: z
      .object({
        portionYield: z.number().int().positive(),
        prepTime: z.number().int().positive().nullish(), // Accept null or undefined
        cookTime: z.number().int().positive().nullish(), // Accept null or undefined
        notes: z.string().optional(),
        ingredients: z.array(
          z.object({
            rawMaterialId: cuidLikeId(),
            quantity: z.number().positive(),
            unit: z.nativeEnum(Unit),
            isOptional: z.boolean().default(false),
            substituteNotes: z.string().nullish(), // Accept null, undefined, or string
            ...ingredienteVariable,
          }),
        ),
      })
      .optional(),
  }),
})

export const GetWizardProgressSchema = z.object({
  params: z.object({
    venueId: z.string().cuid(),
    productId: cuidLikeId(),
  }),
})

export const SetProductInventoryMethodSchema = z.object({
  params: z.object({
    venueId: z.string().cuid(),
    productId: cuidLikeId(),
  }),
  body: z.object({
    inventoryMethod: InventoryMethodEnum,
  }),
})

export const PreviewCostChangeSchema = z.object({
  params: z.object({
    rawMaterialId: cuidLikeId(),
  }),
  query: z.object({
    // Lo mismo que acepta guardar (Codex D1 código r12 #3): si no, la vista previa enseñaba $0 de algo que guardar rechaza.
    proposedNewCost: z
      .string()
      .transform(val => Number(val))
      .pipe(costoQueSeGuarda('El costo propuesto debe ser mayor a cero')),
  }),
})

export const TriggerCostRecalculationSchema = z.object({
  params: z.object({
    rawMaterialId: cuidLikeId(),
  }),
  body: z.object({
    oldCost: z.number().min(0),
    newCost: z.number().min(0),
  }),
})

export const GetRecipeCostVariancesSchema = z.object({
  params: z.object({
    venueId: z.string().cuid(),
  }),
  query: z.object({
    minVariancePercentage: z.string().transform(Number).optional(),
    sort: z.enum(['highest', 'lowest', 'alphabetical']).optional(),
  }),
})

// ==========================================
// MODIFIER INVENTORY SCHEMAS (NEW)
// ==========================================

/**
 * Schema for configuring variable ingredients in recipes
 * ✅ WORLD-CLASS: Toast/Square pattern for modifier-based substitution
 */
export const ConfigureVariableIngredientSchema = z.object({
  params: z.object({
    venueId: z.string().cuid(),
    productId: cuidLikeId(),
    recipeLineId: z.string().cuid(),
  }),
  body: z.object({
    isVariable: z.boolean(),
    linkedModifierGroupId: z.string().cuid().nullable().optional(),
  }),
})

export const RecipeLineIdParamsSchema = z.object({
  params: z.object({
    venueId: z.string().cuid(),
    productId: cuidLikeId(),
  }),
})

/**
 * Los tipos que acepta el filtro del Historial de inventario: los alias de siempre (`RECEIVED`, `WASTE`) y los tipos
 * REALES de las dos tablas, que son las opciones del filtro «Tipo» de la pantalla. Antes sólo había 7 y elegir «Recibido»
 * (PURCHASE), «Uso», «Ajuste», «Pérdida» o «Desperdicio» contestaba 400. Lo usan esta ruta y el exporte del Historial;
 * cada tabla filtra sólo los suyos (`wheresDelHistorial`).
 */
export const TIPOS_DEL_FILTRO_HISTORIAL = [
  'ALL',
  'RECEIVED',
  'WASTE',
  ...new Set<string>([...Object.values(MovementType), ...Object.values(RawMaterialMovementType)]),
] as [string, ...string[]]

export const GetGlobalMovementsQuerySchema = z.object({
  query: z.object({
    page: z.string().transform(Number).default('1'),
    limit: z.string().transform(Number).default('50'),
    search: z.string().optional(),
    startDate: z.string().datetime().optional(),
    endDate: z.string().datetime().optional(),
    type: z.enum(TIPOS_DEL_FILTRO_HISTORIAL, { message: 'Tipo de movimiento no válido' }).optional(),
  }),
})

// ==========================================
// LABEL GENERATION SCHEMAS
// ==========================================

export const GenerateLabelsSchema = z.object({
  params: z.object({
    venueId: z.string().cuid(),
    purchaseOrderId: z.string().cuid(),
  }),
  body: z.object({
    labelType: z.string().min(1, 'El tipo de etiqueta es obligatorio'),
    barcodeFormat: z.enum(['SKU', 'GTIN'], {
      errorMap: () => ({ message: 'El formato del código de barras debe ser SKU o GTIN' }),
    }),
    details: z.object({
      sku: z.boolean(),
      gtin: z.boolean(),
      variantName: z.boolean(),
      price: z.boolean(),
      itemName: z.boolean(),
      unitAbbr: z.boolean(),
    }),
    items: z
      .array(
        z.object({
          itemId: z.string().cuid(),
          quantity: z.number().int().min(1, 'La cantidad debe ser al menos 1'),
        }),
      )
      .min(1, 'Agrega al menos un producto'),
  }),
})

export const GenerateProductLabelsSchema = z.object({
  params: z.object({
    venueId: z.string().cuid(),
  }),
  body: z.object({
    labelType: z.string().min(1, 'El tipo de etiqueta es requerido'),
    barcodeFormat: z.enum(['SKU', 'GTIN', 'NONE'], {
      errorMap: () => ({ message: 'El formato del código de barras debe ser SKU, GTIN o Ninguno' }),
    }),
    details: z.object({
      sku: z.boolean(),
      gtin: z.boolean(),
      variantName: z.boolean(),
      price: z.boolean(),
      itemName: z.boolean(),
      unitAbbr: z.boolean(),
    }),
    items: z
      .array(
        z.object({
          productId: cuidLikeId(),
          quantity: z.number().int().min(1, 'La cantidad debe ser al menos 1'),
        }),
      )
      .min(1, 'Se requiere al menos un producto'),
  }),
})

// Type exports for TypeScript
export type CreateRawMaterialDto = z.infer<typeof CreateRawMaterialSchema>['body']
export type UpdateRawMaterialDto = z.infer<typeof UpdateRawMaterialSchema>['body']
export type AdjustStockDto = z.infer<typeof AdjustStockSchema>['body']
export type CreateRecipeDto = z.infer<typeof CreateRecipeSchema>['body']
export type UpdateRecipeDto = z.infer<typeof UpdateRecipeSchema>['body']
export type CreateSupplierDto = z.infer<typeof CreateSupplierSchema>['body']
export type UpdateSupplierDto = z.infer<typeof UpdateSupplierSchema>['body']
export type CreatePurchaseOrderDto = z.infer<typeof CreatePurchaseOrderSchema>['body']
export type UpdatePurchaseOrderDto = z.infer<typeof UpdatePurchaseOrderSchema>['body']
export type ReceivePurchaseOrderDto = z.infer<typeof ReceivePurchaseOrderSchema>['body']
export type UpdatePurchaseOrderFeesDto = z.infer<typeof UpdatePurchaseOrderFeesSchema>['body']
export type UpdatePurchaseOrderItemStatusDto = z.infer<typeof UpdatePurchaseOrderItemStatusSchema>['body']
export type ReceiveAllItemsDto = z.infer<typeof ReceiveAllItemsSchema>['body']
export type ReceiveNoItemsDto = z.infer<typeof ReceiveNoItemsSchema>['body']
export type GenerateLabelsDto = z.infer<typeof GenerateLabelsSchema>['body']
export type CreatePricingPolicyDto = z.infer<typeof CreatePricingPolicySchema>['body']
export type UpdatePricingPolicyDto = z.infer<typeof UpdatePricingPolicySchema>['body']

export const GetStockCoverageReportSchema = z.object({
  params: z.object({
    venueId: z.string().cuid(),
  }),
  query: z
    .object({
      windowDays: z.coerce.number().int().positive().max(365).optional(),
      maxDays: z.coerce.number().nonnegative().optional(),
      limit: z.coerce.number().int().positive().max(1000).optional(),
    })
    .optional()
    .default({}),
})

export type GetStockCoverageReportQuery = z.infer<typeof GetStockCoverageReportSchema>['query']

// ── Inventory batches (traceability and quarantine) ──────────────────────────

/**
 * The reason is mandatory in both directions. Holding goods without saying why leaves the
 * warehouse frozen "just because", and releasing them without saying why erases the only
 * trace that somebody inspected and decided. It is the line an auditor reads months later.
 */
const batchActionReason = z
  .string()
  .trim()
  .min(1, 'Escribe el motivo: es lo que va a leer quien audite esta decisión.')
  .max(500, 'El motivo no puede pasar de 500 caracteres.')

export const QuarantineBatchSchema = z.object({
  params: z.object({
    venueId: z.string().cuid(),
    batchId: cuidLikeId(),
  }),
  body: z.object({ reason: batchActionReason }),
})

export const ReleaseBatchSchema = z.object({
  params: z.object({
    venueId: z.string().cuid(),
    batchId: cuidLikeId(),
  }),
  body: z.object({ reason: batchActionReason }),
})

export type QuarantineBatchDto = z.infer<typeof QuarantineBatchSchema>['body']
export type ReleaseBatchDto = z.infer<typeof ReleaseBatchSchema>['body']

// NEW: Product Wizard type exports
export type ProductWizardStep1Dto = z.infer<typeof ProductWizardStep1Schema>['body']
export type ProductWizardStep2Dto = z.infer<typeof ProductWizardStep2Schema>['body']
export type ProductWizardStep3SimpleStockDto = z.infer<typeof ProductWizardStep3SimpleStockSchema>['body']
export type ProductWizardStep3RecipeDto = z.infer<typeof ProductWizardStep3RecipeSchema>['body']
export type EditProductWithInventoryDto = z.infer<typeof EditProductWithInventorySchema>['body']
export type CreateProductWithInventoryDto = z.infer<typeof CreateProductWithInventorySchema>['body']

// ==========================================
// «REGISTRAR PRODUCCIÓN» (hz:ddfcd1d0:D4)
// ==========================================

// Codex código r2 #6: exacto, como el MCP. La tolerancia de antes dejaba pasar 1.0000000001 y el costo se calculaba con ella.
const conTresDecimales = (n: number) => new Decimal(n).decimalPlaces() <= 3

export const RegisterProductionSchema = z.object({
  params: z.object({
    venueId: z.string().cuid(),
  }),
  body: z.object({
    idempotencyKey: z
      .string()
      .regex(/^[A-Za-z0-9_-]{8,100}$/, 'La clave del registro no es válida. Cierra la ventana y vuelve a intentar.'),
    items: z
      .array(
        z.object({
          rawMaterialId: cuidLikeId(),
          quantity: z
            .number({ invalid_type_error: 'La cantidad debe ser un número' })
            .finite('La cantidad debe ser un número finito')
            // Codex código r1 #8: 0.001, no «> 0». La tolerancia de 3 decimales dejaba pasar 0.0000000001, que se guarda como 0.
            .min(0.001, 'La cantidad mínima es 0.001')
            .max(999_999, 'La cantidad es demasiado grande')
            .refine(conTresDecimales, 'La cantidad admite a lo más 3 decimales'),
          // Dirección A (7-dic): la última producción de este insumo que enseñaba el panel (`null`: ninguna). Obligatoria: un
          // panel que no la manda no puede saber si está repitiendo una tanda que ya entró.
          lastSeenProductionRunId: z
            .string({ required_error: 'Recarga la página para registrar la producción.' })
            .regex(/^[A-Za-z0-9_-]{1,100}$/, 'La última producción vista no es válida')
            .nullable(),
        }),
      )
      .min(1, 'Agrega al menos un insumo')
      // Con código: el panel deja la captura abierta y lo dice (Codex r2 #5 / r5 #4).
      .refine(items => items.length <= 100, {
        message: 'Registra a lo más 100 insumos a la vez',
        params: { code: 'PRODUCTION_TOO_MANY_ITEMS' },
      })
      .refine(items => new Set(items.map(i => i.rawMaterialId)).size === items.length, {
        message: 'Cada insumo va una sola vez en el registro',
        params: { code: 'PRODUCTION_DUPLICATE_ITEM' },
      }),
  }),
})

export type RegisterProductionDto = z.infer<typeof RegisterProductionSchema>['body']

/** «Últimas producciones» (historial con «Deshacer»). */
export const ListProductionRunsSchema = z.object({
  params: z.object({ venueId: z.string().cuid() }),
  query: z.object({
    offset: z.coerce.number().int('La página no es válida').min(0, 'La página no es válida').optional(),
    limit: z.coerce.number().int('El tamaño de página no es válido').min(1, 'El tamaño de página no es válido').optional(),
  }),
})

/** «Deshacer producción» (founder, 7-dic). */
export const UndoProductionSchema = z.object({
  params: z.object({ venueId: z.string().cuid(), runId: cuidLikeId() }),
})

export const ListProducedInHouseSchema = z.object({
  params: z.object({ venueId: z.string().cuid() }),
  query: z.object({
    search: z.string().max(100, 'La búsqueda es demasiado larga').optional(),
    offset: z.coerce.number().int('La página no es válida').min(0, 'La página no es válida').optional(),
    limit: z.coerce.number().int('El tamaño de página no es válido').min(1, 'El tamaño de página no es válido').optional(),
  }),
})
