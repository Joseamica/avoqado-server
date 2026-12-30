import { z } from 'zod'
import { existingId } from '../common/existingId.schema'
import { InventoryMethod, MenuType, ProductType } from '@prisma/client'
import {
  aceptaPrecioCero,
  isNonInventoriable,
  NON_INVENTORIABLE_MESSAGE,
  PRECIO_MAYOR_A_CERO,
} from '../../services/dashboard/quantityInventoryRow'
import { MARCA_MAX } from '../../services/menus/marcaDelProducto'
import { Decimal } from '@prisma/client/runtime/library'
import { fitsQuantityColumnV1 } from '../../services/dashboard/recipe-cost-calculator'

/**
 * Cantidades de una columna `Decimal(12, 3)` (renglón de receta, extra con inventario): un valor menor a 0.0005 pasa
 * `.positive()` y Postgres lo guarda como 0.000. La receta se vuelve ineditable (4-sep-2026) y el extra deja de descontar del
 * almacén sin que nadie lo note (hz:7dc9092c:D6). Se rechaza al guardar con el MISMO redondeo de la base.
 */
export const noSeGuardaComoCero = (value: number) => value <= 0 || new Decimal(value).toDecimalPlaces(3, Decimal.ROUND_HALF_UP).gt(0) // cero o negativo: lo dice `.positive()`, un solo aviso
/** Y el otro extremo: más de 999,999,999.999 no cabe y la base contestaba un 500 («error inesperado», hz:090f52b0:D2). */
// Función y texto propios, no referencias de otro módulo al cargar: hay un ciclo de imports (el texto es `CANTIDAD_MUY_GRANDE`).
export const cantidadCabeEnLaColumna = (value: number) => fitsQuantityColumnV1(value)
export const CANTIDAD_NO_CABE = 'La cantidad es demasiado grande: el máximo es 999,999,999.999'

/** Cuánto descuenta del almacén cada vez que se elige el extra: `Modifier.quantityPerUnit` es Decimal(12,3). */
const cantidadDelExtra = () =>
  z
    .number({ invalid_type_error: 'La cantidad debe ser un número' })
    .positive('La cantidad debe ser mayor a cero')
    .refine(noSeGuardaComoCero, {
      message: 'La cantidad se guarda con 3 decimales: usa al menos 0.001 (o cambia la unidad del extra, por ejemplo de kg a g)',
    })
    .refine(cantidadCabeEnLaColumna, { message: CANTIDAD_NO_CABE })

// Common patterns and constants
const TIME_REGEX = /^([01]\d|2[0-3]):([0-5]\d)$/ // HH:mm format
const DAYS_OF_WEEK = ['MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT', 'SUN'] as const
/**
 * SKU: letras sin acento (las dos cajas), números, guion, guion bajo, punto y espacio entre caracteres (nunca en las
 * orillas). Espacio y punto entraron el 30-oct (D3) porque los códigos de otros POS los traen (MyBusiness: «Q. AHUMADO»,
 * «LALA1.5»). La Ñ y los acentos siguen fuera: no caben en el Code 128/39 del vale de caja externa.
 * 🔴 Quien GENERA un SKU (variantes, el MCP al derivarlo del nombre, Shopify) usa su propia regla, más estricta: cambiar
 * ésta no debe cambiar los códigos que ellos producen.
 */
export const SKU_REGEX = /^[A-Za-z0-9._-](?:[A-Za-z0-9 ._-]*[A-Za-z0-9._-])?$/
/** El mismo texto en la API, el MCP y las variantes: la validación lo enseña tal cual al usuario. */
export const SKU_FORMAT_MESSAGE = 'El SKU sólo puede llevar letras sin acento, números, espacios, puntos, guion y guion bajo'
/** Para una fila concreta (variantes): «El SKU «X» sólo puede llevar …». */
export const skuFormatMessageFor = (sku: string) =>
  `El SKU «${sku}» sólo puede llevar letras sin acento, números, espacios, puntos, guion y guion bajo.`
/** Longest gtin (barcode) the product schemas accept: GTIN-14. The Shopify loader drops longer ones before importing. */
export const GTIN_MAX_LENGTH = 14

/** Claves SAT (CFDI 4.0): UNA regla para el producto suelto y para el producto con variantes (productGroup.schema). */
export const satProductKeySchema = z
  .string()
  .trim()
  .regex(/^\d{8}$/, 'La clave de producto SAT debe tener 8 dígitos')
export const satUnitKeySchema = z
  .string()
  .trim()
  .min(1, 'La clave de unidad SAT es requerida')
  .max(20, 'La clave de unidad SAT no puede exceder 20 caracteres')

/** Máximo del SKU de un extra; el MCP (Task 5) usa el mismo. */
export const MODIFIER_SKU_MAX = 64
/** Formato del SKU de un extra: el MCP muestra el mismo texto que la API (el agente no ve un «Invalid» pelón). */
export const MODIFIER_SKU_FORMAT_MESSAGE = SKU_FORMAT_MESSAGE

// SKU de un extra: el código con el que el OTRO POS (caja externa) lo tiene dado de alta.
// Mismo formato que el del producto; vacío = sin SKU. Mensajes en español: los ve el usuario.
const ModifierSkuSchema = z.preprocess(
  value => (typeof value === 'string' ? value.trim() || null : value),
  z
    .string()
    .max(MODIFIER_SKU_MAX, `El SKU del extra no puede pasar de ${MODIFIER_SKU_MAX} caracteres`)
    .regex(SKU_REGEX, MODIFIER_SKU_FORMAT_MESSAGE)
    .nullable()
    .optional(),
)

// ==========================================
// MENU SCHEMAS
// ==========================================

export const MenuSchema = z.object({
  id: z.string().cuid(),
  venueId: z.string().cuid(),
  name: z.string().min(1, 'El nombre del menú es obligatorio').max(255),
  description: z.string().nullable().optional(),
  type: z.nativeEnum(MenuType),
  displayOrder: z.number().int().min(0).default(0),
  isDefault: z.boolean().default(false),
  active: z.boolean().default(true),
  startDate: z.date().nullable().optional(),
  endDate: z.date().nullable().optional(),
  availableFrom: z.string().regex(TIME_REGEX, 'Formato de hora inválido. Se esperaba HH:mm').nullable().optional(),
  availableUntil: z.string().regex(TIME_REGEX, 'Formato de hora inválido. Se esperaba HH:mm').nullable().optional(),
  availableDays: z.array(z.enum(DAYS_OF_WEEK)).max(7).default([]),
  createdAt: z.date(),
  updatedAt: z.date(),
})

export const CreateMenuSchema = z.object({
  body: z.object({
    name: z.string().min(1, 'El nombre del menú es obligatorio').max(255),
    description: z.string().optional().nullable(),
    type: z.nativeEnum(MenuType).default(MenuType.REGULAR),
    displayOrder: z.number().int().min(0).optional(),
    isDefault: z.boolean().optional(),
    active: z.boolean().optional(),
    startDate: z.string().datetime().optional().nullable(),
    endDate: z.string().datetime().optional().nullable(),
    availableFrom: z.string().regex(TIME_REGEX, 'Formato de hora inválido. Se esperaba HH:mm').optional().nullable(),
    availableUntil: z.string().regex(TIME_REGEX, 'Formato de hora inválido. Se esperaba HH:mm').optional().nullable(),
    availableDays: z.array(z.enum(DAYS_OF_WEEK)).max(7).optional(),
    categoryIds: z.array(existingId('El ID de la categoría no es válido')).optional(), // Categories to assign to menu
    // «¿Dónde se usa?» (Menú del aparato). Sólo la forma: el true por default y la regla de «al menos una» (MENU_SIN_USO) son del
    // servicio, porque al editar dependen de lo guardado.
    appliesToDevices: z.boolean({ invalid_type_error: 'Aparatos debe ser verdadero o falso' }).optional(),
    appliesToOnline: z.boolean({ invalid_type_error: 'Tienda en línea debe ser verdadero o falso' }).optional(),
  }),
  params: z.object({
    venueId: z.string().cuid('El ID del negocio no es válido'),
  }),
})
export type CreateMenuDto = z.infer<typeof CreateMenuSchema>['body']

export const UpdateMenuSchema = z.object({
  body: CreateMenuSchema.shape.body.partial(),
  params: z.object({
    venueId: z.string().cuid('El ID del negocio no es válido'),
    menuId: z.string().cuid('El ID del menú no es válido'),
  }),
})
export type UpdateMenuDto = z.infer<typeof UpdateMenuSchema>['body']

export const GetMenuParamsSchema = z.object({
  params: z.object({
    venueId: z.string().cuid('El ID del negocio no es válido'),
    menuId: z.string().cuid('El ID del menú no es válido'),
  }),
})

export const CloneMenuSchema = z.object({
  body: z.object({
    name: z.string().min(1, 'El nombre del menú es obligatorio').max(255),
    copyCategories: z.boolean().default(true),
    copyProducts: z.boolean().default(true),
    copyModifiers: z.boolean().default(true),
  }),
  params: z.object({
    venueId: z.string().cuid('El ID del negocio no es válido'),
    menuId: z.string().cuid('El ID del menú no es válido'),
  }),
})
export type CloneMenuDto = z.infer<typeof CloneMenuSchema>['body']

// ==========================================
// PRODUCT SCHEMAS
// ==========================================

export const createProductSchema = z.object({
  body: z.object({
    name: z.string().min(3, 'El nombre del producto debe tener al menos 3 caracteres'),
    price: z.number().positive('El precio debe ser mayor a cero'),
    description: z.string().optional(),
    // Add other product fields as necessary
  }),
})

export const ProductSchema = z.object({
  id: z.string().cuid(),
  venueId: z.string().cuid(),
  sku: z.string().regex(SKU_REGEX, SKU_FORMAT_MESSAGE),
  gtin: z.string().max(GTIN_MAX_LENGTH).nullable().optional(),
  name: z.string().min(1, 'El nombre del producto es obligatorio').max(255),
  description: z.string().nullable().optional(),
  categoryId: z.string().cuid(),
  type: z.nativeEnum(ProductType),
  price: z.number().positive('El precio debe ser mayor a cero').multipleOf(0.01),
  cost: z.number().positive('El costo debe ser mayor a cero').multipleOf(0.01).nullable().optional(),
  // Sin `.default(0.16)`: un default de esquema haría que TODO create mande `taxRate`
  // y dispare la comparación de normalizarIvaDeProducto. El default fiscal real vive en
  // `Product.ivaTratamiento @default(IVA_16)` (ver src/services/fiscal/ivaTratamiento.ts).
  taxRate: z.number().min(0).max(1).optional(),
  ivaTratamiento: z
    .enum(['IVA_16', 'IVA_0', 'EXENTO'], { errorMap: () => ({ message: 'IVA inválido: usa 16 %, 0 % o Exento.' }) })
    .optional(),
  imageUrl: z.string().url().nullable().optional(),
  displayOrder: z.number().int().min(0).default(0),
  featured: z.boolean().default(false),
  tags: z.array(z.string()).default([]),
  allergens: z.array(z.string()).default([]),
  calories: z.number().int().positive().nullable().optional(),
  prepTime: z.number().int().positive().nullable().optional(), // minutes
  cookingNotes: z.string().nullable().optional(),
  trackInventory: z.boolean().default(false),
  inventoryMethod: z.enum(['QUANTITY', 'RECIPE']).nullable().optional(),
  unit: z.string().nullable().optional(),
  active: z.boolean().default(true),
  availableFrom: z.date().nullable().optional(),
  availableUntil: z.date().nullable().optional(),
  createdAt: z.date(),
  updatedAt: z.date(),
})

/**
 * Mapa de lugares de una clase (tapetes, reformers, bicis). UNA regla para el alta y la edición del producto
 * (`ProductBodyBase`) y para el asistente de alta (`CreateProductWithInventorySchema`).
 * Una casilla APAGADA (`enabled: false`) no es un lugar: el editor del panel la manda con `label: ''` y así se acepta
 * (antes, `min(1)` en todas tumbaba el mapa «dado» con un 400 «No puede quedar vacío»). Una casilla PRENDIDA sigue
 * necesitando su número. Quien reserva sólo acepta ids de casillas prendidas (filtran por `enabled`).
 */
export const CLASS_LAYOUT_SPOT_SIN_NUMERO = 'Cada lugar activo necesita su número'
/** Un mapa con TODAS las casillas apagadas dejaba la clase «con cupo» y sin ningún lugar que elegir en la página de reservas. */
export const CLASS_LAYOUT_SIN_LUGARES = 'El mapa necesita al menos un lugar activo'

/** Una casilla fuera de la cuadrícula o encimada en otra no se dibuja: nadie la puede elegir, pero contaría en el cupo (hz:02940462:D2). */
export const CLASS_LAYOUT_LUGAR_QUE_NO_SE_VE = 'El mapa tiene lugares encimados o fuera de la cuadrícula'

export const ClassLayoutConfigSchema = z
  .object({
    iconType: z.enum(['circle', 'bike', 'mat', 'reformer', 'bed', 'chair', 'generic']),
    rows: z.number().int().min(1).max(20),
    cols: z.number().int().min(1).max(20),
    showInstructor: z.boolean().optional(),
    spots: z
      .array(
        z
          .object({
            id: z.string().min(1),
            row: z.number().int().min(0),
            col: z.number().int().min(0),
            label: z.string(),
            enabled: z.boolean(),
          })
          .refine(spot => !spot.enabled || spot.label.length > 0, { message: CLASS_LAYOUT_SPOT_SIN_NUMERO, path: ['label'] }),
      )
      .refine(spots => spots.some(spot => spot.enabled), { message: CLASS_LAYOUT_SIN_LUGARES }),
  })
  .refine(
    ({ rows, cols, spots }) =>
      spots.every(s => s.row < rows && s.col < cols) && new Set(spots.map(s => `${s.row}-${s.col}`)).size === spots.length,
    { message: CLASS_LAYOUT_LUGAR_QUE_NO_SE_VE, path: ['spots'] },
  )

// De puros espacios sale sin nombre en la caja (hz:e8fc64b1:D6). No se recorta: en una variante contaría como cambiar un dato del padre.
export const NOMBRE_DE_PRODUCTO_OBLIGATORIO = 'El nombre del producto es obligatorio'
export const nombreDeProducto = z.string().regex(/\S/, NOMBRE_DE_PRODUCTO_OBLIGATORIO)

// Base object — shared between Create and Update (allows .partial())
export const ProductBodyBase = z.object({
  sku: z.string().trim().regex(SKU_REGEX, SKU_FORMAT_MESSAGE),
  gtin: z.string().max(GTIN_MAX_LENGTH).optional().nullable(),
  name: nombreDeProducto.max(255, 'El nombre del producto no puede pasar de 255 letras'),
  description: z.string().optional().nullable(),
  // Marca (hz:5fad4f26:D18), sólo para reportes. Vacía o null = sin marca; el servicio la limpia y reusa la forma que ya usa el
  // negocio (`resolverMarca`). Sin esta línea Zod haría strip del campo y la marca nunca se guardaría.
  brand: z.string().trim().max(MARCA_MAX, `La marca no puede tener más de ${MARCA_MAX} caracteres`).optional().nullable(),
  categoryId: existingId('El ID de la categoría no es válido'),
  type: z.nativeEnum(ProductType).default(ProductType.FOOD), // Keep FOOD default for backwards compatibility
  // $0 sólo en lo que `aceptaPrecioCero`: el alta lo revisa abajo y la edición, que no suele traer el tipo, en `updateProduct`.
  price: z.number().min(0, PRECIO_MAYOR_A_CERO).multipleOf(0.01),
  cost: z.number().positive('El costo debe ser mayor a cero').multipleOf(0.01).optional().nullable(),
  taxRate: z.number().min(0).max(1).optional(),
  ivaTratamiento: z
    .enum(['IVA_16', 'IVA_0', 'EXENTO'], { errorMap: () => ({ message: 'IVA inválido: usa 16 %, 0 % o Exento.' }) })
    .optional(),
  imageUrl: z.string().url().nullable().optional(),
  displayOrder: z.number().int().min(0).optional(),
  featured: z.boolean().optional(),
  tags: z.array(z.string()).optional(),
  allergens: z.array(z.string()).optional(),
  calories: z.number().int().positive().optional().nullable(),
  prepTime: z.number().int().positive().optional().nullable(),
  cookingNotes: z.string().optional().nullable(),
  trackInventory: z.boolean().optional(),
  inventoryMethod: z.enum(['QUANTITY', 'RECIPE']).optional().nullable(),
  unit: z.string().optional().nullable(),
  active: z.boolean().optional(),
  availableFrom: z.string().datetime().optional().nullable(),
  availableUntil: z.string().datetime().optional().nullable(),
  modifierGroupIds: z.array(existingId('Grupo de extras inválido')).optional(),

  // ═══════════════════════════════════════════════════════════════
  // Square-aligned contextual fields
  // ═══════════════════════════════════════════════════════════════
  isAlcoholic: z.boolean().optional(),
  kitchenName: z.string().max(50, 'El nombre para cocina debe tener 50 caracteres o menos').optional().nullable(),
  abbreviation: z.string().max(24, 'La abreviatura debe tener 24 caracteres o menos').optional().nullable(),
  duration: z.number().int().min(1).max(1440).optional().nullable(),
  // Tiempo de limpieza/preparación DESPUÉS del servicio. Aparta agenda pero NO
  // mueve la hora de fin que ve el cliente. Misma advertencia que `duration`:
  // sin esta línea Zod haría strip del campo y el dashboard guardaría en vacío.
  bufferAfterMin: z.number().int().min(0).max(240).optional().nullable(),
  // Venta por peso (charcutería/granel): cuando es true, `price` es el precio POR
  // KILOGRAMO y el POS captura el peso al cobrar; el server fuerza unit=KILOGRAM.
  // Sin esta línea, Zod haría strip del campo y el flag nunca llegaría al service.
  soldByWeight: z.boolean().optional(),
  // Upsell "¿Algo más?": permiso del dueño para que este producto pueda sugerirse
  // en la pantalla del cliente. Es un VETO, no una regla: en false no lo sugiere
  // ninguna capa, ni siquiera la IA. Misma advertencia que soldByWeight arriba —
  // sin esta línea Zod haría strip del campo y el interruptor nunca guardaría.
  upsellEnabled: z.boolean().optional(),

  // Class fields (for CLASS type)
  maxParticipants: z.number().int().min(1).optional().nullable(),
  layoutConfig: ClassLayoutConfigSchema.optional().nullable(),

  // Event fields (for EVENT type)
  eventDate: z.string().datetime().optional().nullable(),
  eventTime: z
    .string()
    .regex(/^([01]\d|2[0-3]):([0-5]\d)$/, 'Formato de hora inválido. Se esperaba HH:mm')
    .optional()
    .nullable(),
  eventEndTime: z
    .string()
    .regex(/^([01]\d|2[0-3]):([0-5]\d)$/, 'Formato de hora inválido. Se esperaba HH:mm')
    .optional()
    .nullable(),
  eventCapacity: z.number().int().min(1).optional().nullable(),
  eventLocation: z.string().max(500).optional().nullable(),

  // Digital fields (for DIGITAL type)
  downloadUrl: z.string().url().optional().nullable(),
  downloadLimit: z.number().int().min(1).optional().nullable(),
  fileSize: z.string().max(50).optional().nullable(),

  // Donation fields (for DONATION type)
  suggestedAmounts: z.array(z.number().positive('El monto de donación debe ser positivo')).optional(),
  allowCustomAmount: z.boolean().optional(),
  donationCause: z.string().max(500).optional().nullable(),

  // Credit Packs
  allowCreditRedemption: z.boolean().optional(),
  requireCreditForBooking: z.boolean().optional(),
  // Pago anticipado al reservar (Product.upfrontPolicy). Sin esta línea Zod lo tiraba y la política del servicio
  // nunca se guardaba (hz:cf6cbc51:D6). Los mismos valores que lee la reserva pública.
  upfrontPolicy: z
    .enum(['inherit', 'required', 'at_venue', 'optional'], {
      errorMap: () => ({ message: 'La política de pago anticipado no es válida' }),
    })
    .optional(),

  // ═══════════════════════════════════════════════════════════════
  // Campos fiscales SAT (CFDI 4.0)
  // ═══════════════════════════════════════════════════════════════
  satProductKey: satProductKeySchema.optional().nullable(),
  satUnitKey: satUnitKeySchema.optional().nullable(),
  objetoImp: z.enum(['01', '02', '03', '04'], { invalid_type_error: 'ObjetoImp inválido' }).optional(),

  // Estación de impresión (ruteo de comandas)
  printStationId: z.string().min(1, 'La estación es requerida').nullable().optional(),
})

const nonInventoriableRefine = <T extends { type?: string; trackInventory?: boolean }>(data: T) =>
  !isNonInventoriable(data.type, data.trackInventory)
const nonInventoriableMessage = {
  message: NON_INVENTORIABLE_MESSAGE,
  path: ['trackInventory'],
}

// La duración de un APPOINTMENTS_SERVICE es OPCIONAL a propósito (decisión de
// producto, founder 2026-08-09): hay locales que no quieren fijar tiempos por
// servicio, y obligarlos les impedía dar de alta el servicio.
//
// Es seguro porque el motor de reservas ya resuelve el caso sin duración propia:
// `resolveAppointmentWindow` y `sumServiceDurations` caen al `defaultDurationMin`
// del venue y NUNCA aportan cero minutos (ese cero fue el incidente RES-PY45XU de
// Amaena, 2026-07-20, ya corregido). El rango 1..1440 se sigue validando en
// `ProductBodyBase` cuando el usuario SÍ escribe un valor.
//
// Y no es silencioso: la lista de servicios del dashboard marca
// "Usa la duración predeterminada del local" en los que no tienen una propia.
export const CreateProductSchema = z.object({
  body: ProductBodyBase.refine(nonInventoriableRefine, nonInventoriableMessage).refine(p => p.price > 0 || aceptaPrecioCero(p.type), {
    message: PRECIO_MAYOR_A_CERO,
    path: ['price'],
  }),
  params: z.object({
    venueId: z.string().cuid('El ID del negocio no es válido'),
  }),
})
export type CreateProductDto = z.infer<typeof CreateProductSchema>['body']

export const UpdateProductSchema = z.object({
  body: ProductBodyBase.partial()
    // Versión que el panel obtuvo en su paso anterior (asistente de producto): si cambió en medio, 409 PRODUCT_CHANGED. Opcional.
    .extend({
      expectedUpdatedAt: z.string().datetime({ message: 'La versión del producto no es válida' }).optional(),
      // «Guardar de todas formas» tras el 409 LUGARES_RESERVADOS: la `huella` de las reservas que aceptó dejar sin su lugar del mapa.
      lugaresReservadosVistos: z.string().max(64).optional(),
      // Con qué forma de venta se vio el precio que viaja (por kilo o por pieza): si ya es otra, el mismo 409. Opcional.
      expectedSoldByWeight: z.boolean({ invalid_type_error: 'La forma de venta esperada no es válida' }).optional(),
      // Con qué método de inventario se vio (null = sin inventario): si ya es otro, el mismo 409. Opcional.
      expectedInventoryMethod: z
        .nativeEnum(InventoryMethod, { errorMap: () => ({ message: 'El inventario esperado no es válido' }) })
        .nullish(),
    })
    .refine(nonInventoriableRefine, nonInventoriableMessage),
  params: z.object({
    venueId: z.string().cuid('El ID del negocio no es válido'),
    productId: existingId('El ID del producto no es válido'),
  }),
})
export type UpdateProductDto = z.infer<typeof UpdateProductSchema>['body']

export const GetProductParamsSchema = z.object({
  params: z.object({
    venueId: z.string().cuid('El ID del negocio no es válido'),
    productId: existingId('El ID del producto no es válido'),
  }),
})

// ==========================================
// MODIFIER SCHEMAS
// ==========================================

export const ModifierGroupSchema = z.object({
  id: z.string().cuid(),
  venueId: z.string().cuid(),
  name: z.string().min(1, 'El nombre del grupo de extras es obligatorio').max(255),
  description: z.string().nullable().optional(),
  required: z.boolean().default(false),
  allowMultiple: z.boolean().default(false),
  allowRepeat: z.boolean().default(false),
  minSelections: z.number().int().min(0).default(0),
  maxSelections: z.number().int().positive().nullable().optional(),
  displayOrder: z.number().int().min(0).default(0),
  active: z.boolean().default(true),
  createdAt: z.date(),
  updatedAt: z.date(),
})

export const CreateModifierGroupSchema = z.object({
  body: z
    .object({
      name: z.string().min(1, 'El nombre del grupo de extras es obligatorio').max(255),
      description: z.string().optional().nullable(),
      required: z.boolean().optional(),
      allowMultiple: z.boolean().optional(),
      allowRepeat: z.boolean().optional(),
      minSelections: z.number().int().min(0).optional(),
      maxSelections: z.number().int().positive().optional().nullable(),
      displayOrder: z.number().int().min(0).optional(),
      active: z.boolean().optional(),
      modifiers: z
        .array(
          z.object({
            name: z.string().min(1, 'El nombre del extra es obligatorio').max(255),
            price: z.number().min(0).multipleOf(0.01).default(0),
            active: z.boolean().optional(),
            sku: ModifierSkuSchema,
          }),
        )
        .optional(),
    })
    .refine(
      data => {
        // Validation: if maxSelections is provided, it should be >= minSelections
        if (data.maxSelections && data.minSelections) {
          return data.maxSelections >= data.minSelections
        }
        return true
      },
      {
        message: 'El máximo de selecciones debe ser mayor o igual al mínimo',
      },
    ),
  params: z.object({
    venueId: z.string().cuid('El ID del negocio no es válido'),
  }),
})
export type CreateModifierGroupDto = z.infer<typeof CreateModifierGroupSchema>['body']

export const UpdateModifierGroupSchema = z.object({
  body: z
    .object({
      name: z.string().min(1, 'El nombre del grupo de extras es obligatorio').max(255).optional(),
      description: z.string().nullable().optional(),
      required: z.boolean().optional(),
      allowMultiple: z.boolean().optional(),
      allowRepeat: z.boolean().optional(),
      minSelections: z.number().int().min(0).optional(),
      maxSelections: z.number().int().min(1).nullable().optional(),
      displayOrder: z.number().int().min(0).optional(),
      active: z.boolean().optional(),
      modifiers: z
        .array(
          z.object({
            name: z.string().min(1, 'El nombre del extra es obligatorio').max(255),
            price: z.number().min(0).multipleOf(0.01).default(0),
            active: z.boolean().optional(),
          }),
        )
        .optional(),
    })
    .refine(
      data => {
        // Validation: if maxSelections is provided, it should be >= minSelections
        if (data.maxSelections && data.minSelections) {
          return data.maxSelections >= data.minSelections
        }
        return true
      },
      {
        message: 'El máximo de selecciones debe ser mayor o igual al mínimo',
      },
    ),
  params: z.object({
    venueId: z.string().cuid('El ID del negocio no es válido'),
    modifierGroupId: existingId('El ID del grupo de extras no es válido'),
  }),
})
export type UpdateModifierGroupDto = z.infer<typeof UpdateModifierGroupSchema>['body']

export const ModifierSchema = z.object({
  id: z.string().cuid(),
  groupId: z.string().cuid(),
  name: z.string().min(1, 'El nombre del extra es obligatorio').max(255),
  price: z.number().min(0).multipleOf(0.01).default(0),
  active: z.boolean().default(true),
})

export const CreateModifierSchema = z.object({
  body: z.object({
    name: z.string().min(1, 'El nombre del extra es obligatorio').max(255),
    price: z.number().min(0).multipleOf(0.01).default(0),
    active: z.boolean().optional(),
    sku: ModifierSkuSchema,
    durationMin: z.number().int().min(0).max(480).nullable().optional(),
    /** Veces que se puede elegir esta opción en un grupo que deja repetir (encargo a508f4). null = hasta el máximo del grupo. */
    maxQuantity: z
      .number({ invalid_type_error: 'El máximo de veces debe ser un número' })
      .int('El máximo de veces debe ser un número entero')
      .min(1, 'El máximo de veces debe ser al menos 1')
      .max(99, 'El máximo de veces no puede pasar de 99')
      .nullable()
      .optional(),
    rawMaterialId: existingId('El ID del insumo no es válido').nullable().optional(),
    quantityPerUnit: cantidadDelExtra().nullable().optional(),
    unit: z
      .enum(['UNIT', 'KILOGRAM', 'GRAM', 'LITER', 'MILLILITER', 'OUNCE', 'POUND', 'CUP', 'TABLESPOON', 'TEASPOON'])
      .nullable()
      .optional(),
    inventoryMode: z.enum(['ADDITION', 'SUBSTITUTION']).nullable().optional(),
    /** Platillo del menú que este extra «es» (encargo 27771e): al venderse descuenta su inventario. null lo quita. */
    linkedProductId: existingId('El ID del producto ligado no es válido').nullable().optional(),
  }),
  params: z.object({
    venueId: z.string().cuid('El ID del negocio no es válido'),
    modifierGroupId: existingId('El ID del grupo de extras no es válido'),
  }),
})
export type CreateModifierDto = z.infer<typeof CreateModifierSchema>['body']

export const UpdateModifierSchema = z.object({
  body: CreateModifierSchema.shape.body.partial(),
  params: z.object({
    venueId: z.string().cuid('El ID del negocio no es válido'),
    modifierGroupId: existingId('El ID del grupo de extras no es válido'),
    modifierId: existingId('El ID del extra no es válido'),
  }),
})
export type UpdateModifierDto = z.infer<typeof UpdateModifierSchema>['body']

// ==========================================
// MODIFIER INVENTORY CONFIGURATION SCHEMA
// ==========================================

/**
 * Schema for configuring modifier inventory tracking
 * Use this for bulk configuration of modifiers with inventory
 */
export const ConfigureModifierInventorySchema = z.object({
  body: z.object({
    rawMaterialId: existingId('El ID del insumo no es válido').nullable(),
    quantityPerUnit: cantidadDelExtra(),
    unit: z.enum(['UNIT', 'KILOGRAM', 'GRAM', 'LITER', 'MILLILITER', 'OUNCE', 'POUND', 'CUP', 'TABLESPOON', 'TEASPOON']),
    inventoryMode: z.enum(['ADDITION', 'SUBSTITUTION']),
  }),
  params: z.object({
    venueId: z.string().cuid('El ID del negocio no es válido'),
    modifierGroupId: existingId('El ID del grupo de extras no es válido'),
    modifierId: existingId('El ID del extra no es válido'),
  }),
})
export type ConfigureModifierInventoryDto = z.infer<typeof ConfigureModifierInventorySchema>['body']

// ==========================================
// ASSIGNMENT SCHEMAS
// ==========================================

export const MenuCategoryAssignmentSchema = z.object({
  id: z.string().cuid(),
  menuId: z.string().cuid(),
  categoryId: z.string().cuid(),
  displayOrder: z.number().int().min(0).default(0),
})

export const AssignCategoryToMenuSchema = z.object({
  body: z.object({
    categoryId: existingId('El ID de la categoría no es válido'),
    displayOrder: z.number().int().min(0).optional(),
  }),
  params: z.object({
    venueId: z.string().cuid('El ID del negocio no es válido'),
    menuId: z.string().cuid('El ID del menú no es válido'),
  }),
})
export type AssignCategoryToMenuDto = z.infer<typeof AssignCategoryToMenuSchema>['body']

export const ProductModifierGroupAssignmentSchema = z.object({
  id: z.string().cuid(),
  productId: z.string().cuid(),
  groupId: z.string().cuid(),
  displayOrder: z.number().int().min(0).default(0),
})

export const AssignModifierGroupToProductSchema = z.object({
  body: z.object({
    modifierGroupId: existingId('El ID del grupo de extras no es válido'),
    displayOrder: z.number().int().min(0).optional(),
  }),
  params: z.object({
    venueId: z.string().cuid('El ID del negocio no es válido'),
    productId: existingId('El ID del producto no es válido'),
  }),
})
export type AssignModifierGroupToProductDto = z.infer<typeof AssignModifierGroupToProductSchema>['body']

// Params schema for removing a modifier group assignment from a product
export const RemoveModifierGroupFromProductParamsSchema = z.object({
  params: z.object({
    venueId: z.string().cuid('El ID del negocio no es válido'),
    productId: existingId('El ID del producto no es válido'),
    modifierGroupId: existingId('El ID del grupo de extras no es válido'),
  }),
})

// ==========================================
// QUERY SCHEMAS
// ==========================================

export const MenuQuerySchema = z.object({
  query: z.object({
    page: z
      .string()
      .transform(val => parseInt(val, 10))
      .pipe(z.number().int().min(1))
      .optional(),
    limit: z
      .string()
      .transform(val => parseInt(val, 10))
      .pipe(z.number().int().min(1).max(100))
      .optional(),
    search: z.string().optional(),
    active: z
      .string()
      .transform(val => val === 'true')
      .pipe(z.boolean())
      .optional(),
    type: z.nativeEnum(MenuType).optional(),
    sortBy: z.enum(['name', 'displayOrder', 'createdAt', 'updatedAt']).optional(),
    sortOrder: z.enum(['asc', 'desc']).optional(),
  }),
  params: z.object({
    venueId: z.string().cuid('El ID del negocio no es válido'),
  }),
})

export const ProductQuerySchema = z.object({
  query: z.object({
    page: z
      .string()
      .transform(val => parseInt(val, 10))
      .pipe(z.number().int().min(1))
      .optional(),
    limit: z
      .string()
      .transform(val => parseInt(val, 10))
      .pipe(z.number().int().min(1).max(100))
      .optional(),
    search: z.string().optional(),
    active: z
      .string()
      .transform(val => val === 'true')
      .pipe(z.boolean())
      .optional(),
    categoryId: existingId('El ID de la categoría no es válido').optional(),
    type: z.nativeEnum(ProductType).optional(),
    featured: z
      .string()
      .transform(val => val === 'true')
      .pipe(z.boolean())
      .optional(),
    sortBy: z.enum(['name', 'price', 'displayOrder', 'createdAt', 'updatedAt']).optional(),
    sortOrder: z.enum(['asc', 'desc']).optional(),
  }),
  params: z.object({
    venueId: z.string().cuid('El ID del negocio no es válido'),
  }),
})

export const ModifierGroupQuerySchema = z.object({
  query: z.object({
    page: z
      .string()
      .transform(val => parseInt(val, 10))
      .pipe(z.number().int().min(1))
      .optional(),
    limit: z
      .string()
      .transform(val => parseInt(val, 10))
      .pipe(z.number().int().min(1).max(100))
      .optional(),
    search: z.string().optional(),
    active: z
      .string()
      .transform(val => val === 'true')
      .pipe(z.boolean())
      .optional(),
    sortBy: z.enum(['name', 'displayOrder', 'createdAt', 'updatedAt']).optional(),
    sortOrder: z.enum(['asc', 'desc']).optional(),
  }),
  params: z.object({
    venueId: z.string().cuid('El ID del negocio no es válido'),
  }),
})

// ==========================================
// BULK OPERATIONS SCHEMAS
// ==========================================

export const ReorderMenusSchema = z.object({
  body: z
    .array(
      z.object({
        id: z.string().cuid(),
        displayOrder: z.number().int().min(0),
      }),
    )
    .min(1, 'Indica al menos un menú para reordenar'),
  params: z.object({
    venueId: z.string().cuid('El ID del negocio no es válido'),
  }),
})
export type ReorderMenusDto = z.infer<typeof ReorderMenusSchema>['body']

export const ReorderProductsSchema = z.object({
  body: z
    .array(
      z.object({
        id: existingId('El ID del producto no es válido'),
        displayOrder: z.number().int().min(0),
      }),
    )
    .min(1, 'Indica al menos un producto para reordenar'),
  params: z.object({
    venueId: z.string().cuid('El ID del negocio no es válido'),
  }),
})
export type ReorderProductsDto = z.infer<typeof ReorderProductsSchema>['body']

export const BulkUpdateProductsSchema = z.object({
  body: z.object({
    productIds: z.array(existingId('El ID del producto no es válido')).min(1, 'Indica al menos un producto'),
    updates: z
      .object({
        active: z.boolean().optional(),
        categoryId: existingId('El ID de la categoría no es válido').optional(),
        price: z.number().positive().multipleOf(0.01).optional(),
        featured: z.boolean().optional(),
      })
      .refine(data => Object.keys(data).length > 0, {
        message: 'Indica al menos un cambio para actualizar',
      }),
  }),
  params: z.object({
    venueId: z.string().cuid('El ID del negocio no es válido'),
  }),
})
export type BulkUpdateProductsDto = z.infer<typeof BulkUpdateProductsSchema>['body']

// ==========================================
// MENU IMPORT SCHEMA
// ==========================================

export const ImportMenuSchema = z.object({
  body: z.object({
    mode: z.enum(['merge', 'replace']).default('merge'),
    // La marca de la lista de precios de modificadores que la persona ya vio y aceptó; '' = ninguna (hz:2cf27d4c:D2). Un panel que no la
    // manda sigue como siempre.
    modifierPricesSeen: z.string().max(64).optional(),
    categories: z.array(
      z.object({
        name: z.string().min(1),
        slug: z.string().min(1),
        products: z.array(
          z.object({
            name: nombreDeProducto,
            sku: z.string().min(1),
            gtin: z.string().max(GTIN_MAX_LENGTH).optional(),
            price: z.number().nonnegative(),
            cost: z.number().nonnegative().optional(),
            description: z.string().optional(),
            // Marca (hz:5fad4f26:D18). Ausente o vacía = la columna no se toca (re-importar sin la columna no borra marcas).
            brand: z.string().trim().max(MARCA_MAX, `La marca no puede tener más de ${MARCA_MAX} caracteres`).optional(),
            type: z
              .enum([
                // Legacy types (backwards compatibility - keep first)
                'FOOD',
                'BEVERAGE',
                'ALCOHOL',
                'RETAIL',
                'SERVICE',
                'OTHER',
                // Square-aligned types (new)
                'REGULAR',
                'FOOD_AND_BEV',
                'APPOINTMENTS_SERVICE',
                'CLASS',
                'EVENT',
                'DIGITAL',
                'DONATION',
              ])
              .default('FOOD'), // Keep FOOD default for backwards compatibility
            // Minutos del servicio con cita. OPCIONAL a propósito (decisión de
            // producto): hay locales que no fijan tiempos y el motor de reservas
            // cae al `defaultDurationMin` del venue. Sin esta línea Zod hacía
            // strip del campo y NINGÚN import podía cargar duraciones — así
            // nacieron las filas con duration=null del incidente RES-PY45XU.
            duration: z.number().int().min(1).max(1440).optional().nullable(),
            tags: z.array(z.string()).optional(),
            allergens: z.array(z.string()).optional(),
            trackInventory: z.boolean().optional(),
            unit: z.string().optional(),
            currentStock: z.number().nonnegative().optional(),
            minStock: z.number().nonnegative().optional(),
            modifierGroups: z
              .array(
                z.object({
                  name: z.string().trim().min(1),
                  required: z.boolean(),
                  allowMultiple: z.boolean(),
                  minSelections: z.number().nonnegative(),
                  maxSelections: z.number().nonnegative().nullable(),
                  allowRepeat: z.boolean().optional(), // ausente = no se toca (hz:e8fc64b1:D9)
                  modifiers: z.array(
                    z.object({
                      name: z.string().trim().min(1),
                      price: z.number().nonnegative(),
                      maxQuantity: z.number().int().min(1).max(99).nullable().optional(),
                      durationMin: z.number().int().min(1).max(480).optional(), // ausente = no se toca (hz:15ec4b14:D16)
                    }),
                  ),
                }),
              )
              .optional(),
            // Variantes (bloque 5, V8): la familia de la fila. PERMISIVO a propósito (Codex r4 H4): sólo topes anti-abuso; los
            // límites de verdad los aplica el servicio por fila y una fila mala se reporta sin tumbar el archivo.
            family: z
              .object({
                key: z.string().max(1000, 'El identificador de la familia es demasiado largo.').optional(),
                name: z.string().max(1000, 'El nombre de la familia es demasiado largo.').optional(),
                options: z
                  .array(
                    z.object({
                      name: z.string().max(1000, 'El nombre de la opción es demasiado largo.').optional(),
                      value: z.string().max(1000, 'El valor de la opción es demasiado largo.').optional(),
                    }),
                  )
                  .max(20, 'Una familia lleva a lo más 20 opciones por fila.')
                  .optional(),
              })
              .optional(),
          }),
        ),
      }),
    ),
  }),
  params: z.object({
    venueId: z.string().cuid('El ID del negocio no es válido'),
  }),
})
export type ImportMenuDto = z.infer<typeof ImportMenuSchema>['body']

// ==========================================
// COMMON PARAMETER SCHEMAS
// ==========================================

export const VenueIdParamsSchema = z.object({
  params: z.object({
    venueId: z.string().cuid('El ID del negocio no es válido'),
  }),
})

export const GetModifierGroupParamsSchema = z.object({
  params: z.object({
    venueId: z.string().cuid('El ID del negocio no es válido'),
    modifierGroupId: existingId('El ID del grupo de extras no es válido'),
  }),
})

/**
 * Buscador del platillo que un extra «es» (encargo 27771e): página acotada en el servidor, nunca el menú entero.
 * `cursor` es el id del último platillo de la página anterior.
 */
export const SearchLinkableProductsSchema = z.object({
  params: z.object({
    venueId: z.string().cuid('El ID del negocio no es válido'),
  }),
  query: z.object({
    search: z.string().trim().max(100, 'La búsqueda es muy larga').optional(),
    cursor: existingId('El cursor no es válido').optional(),
    limit: z.coerce.number().int('El límite debe ser entero').min(1).optional(),
  }),
})
export type SearchLinkableProductsQuery = z.infer<typeof SearchLinkableProductsSchema>['query']

export const GetModifierParamsSchema = z.object({
  params: z.object({
    venueId: z.string().cuid('El ID del negocio no es válido'),
    modifierGroupId: existingId('El ID del grupo de extras no es válido'),
    modifierId: existingId('El ID del extra no es válido'),
  }),
})
