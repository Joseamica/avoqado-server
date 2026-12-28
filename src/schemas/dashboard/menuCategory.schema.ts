import { z } from 'zod'
import { existingId } from '../common/existingId.schema'
import { AREA_MAX } from '../../services/menus/areaDeReportes'

const TIME_REGEX = /^([01]\d|2[0-3]):([0-5]\d)$/ // HH:mm format
const DAYS_OF_WEEK = ['MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT', 'SUN'] as const

export const MenuCategorySchema = z.object({
  id: z.string().cuid(),
  venueId: z.string().cuid(),
  name: z.string().min(1, 'El nombre de la categoría es obligatorio'),
  description: z.string().nullable().optional(),
  slug: z.string(),
  displayOrder: z.number().int().default(0),
  imageUrl: z.string().url().nullable().optional(),
  color: z.string().nullable().optional(), // Could add hex validation
  icon: z.string().nullable().optional(),
  parentId: z.string().cuid().nullable().optional(),
  active: z.boolean().default(true),
  availableFrom: z.string().regex(TIME_REGEX, 'Formato de hora inválido. Se esperaba HH:mm').nullable().optional(),
  availableUntil: z.string().regex(TIME_REGEX, 'Formato de hora inválido. Se esperaba HH:mm').nullable().optional(),
  availableDays: z.array(z.enum(DAYS_OF_WEEK)).nullable().optional(),
  createdAt: z.date(),
  updatedAt: z.date(),
})

export const CreateMenuCategorySchema = z.object({
  body: z.object({
    name: z.string().min(1, 'El nombre de la categoría es obligatorio'),
    description: z.string().optional().nullable(), // Ensure nullable aligns with Prisma optional strings
    displayOrder: z.number().int().optional(),
    imageUrl: z.string().url().optional().nullable(),
    color: z.string().optional().nullable(),
    icon: z.string().optional().nullable(),
    parentId: existingId('El ID de la categoría no es válido').optional().nullable(), // This can be string (cuid) or null
    active: z.boolean().optional(),
    availableFrom: z.union([z.string().regex(TIME_REGEX, 'Formato de hora inválido. Se esperaba HH:mm'), z.null()]).optional(),
    availableUntil: z.union([z.string().regex(TIME_REGEX, 'Formato de hora inválido. Se esperaba HH:mm'), z.null()]).optional(),
    availableDays: z.array(z.enum(DAYS_OF_WEEK)).max(7).optional().nullable(),
    avoqadoMenus: z
      .array(
        z.object({
          value: z.string().cuid(),
          label: z.string(),
          disabled: z.boolean().optional(),
        }),
      )
      .optional(),
    avoqadoProducts: z
      .array(
        z.object({
          value: existingId('El ID del producto no es válido'),
          label: z.string(),
          disabled: z.boolean().optional(),
        }),
      )
      .optional(),

    // ═══════════════════════════════════════════════════════════════
    // Campos fiscales SAT (CFDI 4.0) — defaults para productos de la categoría
    // ═══════════════════════════════════════════════════════════════
    defaultSatProductKey: z
      .string()
      .trim()
      .regex(/^\d{8}$/, 'La clave de producto SAT debe tener 8 dígitos')
      .optional()
      .nullable(),
    defaultSatUnitKey: z
      .string()
      .trim()
      .min(1, 'La clave de unidad SAT es requerida')
      .max(20, 'La clave de unidad SAT no puede exceder 20 caracteres')
      .optional()
      .nullable(),

    // Estación de impresión (ruteo de comandas)
    printStationId: z.string().min(1, 'La estación es requerida').nullable().optional(),

    // Área para reportes (hz:5fad4f26:D1): opcional; vacía o null = sin área. El servicio reusa la equivalente que ya exista.
    reportArea: z.string().trim().max(AREA_MAX, `El área no puede tener más de ${AREA_MAX} caracteres`).nullable().optional(),
  }),
  params: z.object({
    venueId: z.string().cuid('El ID del negocio no es válido'),
  }),
})
export type CreateMenuCategoryDto = z.infer<typeof CreateMenuCategorySchema>['body']

/** Tope de productos que se quitan en un guardado de la ficha. */
export const MAX_PRODUCTOS_QUITADOS = 1000

export const UpdateMenuCategorySchema = z.object({
  body: CreateMenuCategorySchema.shape.body.partial().extend({
    // Los que el dueño quitó con la ✕ (hz:5fad4f26:D11): pasan a «Sin categoría». Explícitos, para que una ficha abierta desde
    // antes no saque lo que otro agregó mientras tanto. Sin la lista no se saca nada (un panel viejo sigue igual).
    removedProductIds: z
      .array(existingId('El ID del producto no es válido'))
      .max(MAX_PRODUCTOS_QUITADOS, `No se pueden quitar más de ${MAX_PRODUCTOS_QUITADOS} productos a la vez`)
      .optional(),
  }), // All fields optional
  params: z.object({
    venueId: z.string().cuid('El ID del negocio no es válido'),
    categoryId: existingId('El ID de la categoría no es válido'),
  }),
})
export type UpdateMenuCategoryDto = z.infer<typeof UpdateMenuCategorySchema>['body']

// Schema for validating just the parameters for routes like GET /:venueId/menucategories/:categoryId
export const GetMenuCategoryParamsSchema = z.object({
  params: z.object({
    venueId: z.string().cuid('El ID del negocio no es válido'),
    categoryId: existingId('El ID de la categoría no es válido'),
  }),
})

// Schema for validating venueId param, used in list or top-level POST for a venue
export const VenueIdParamsSchema = z.object({
  params: z.object({
    venueId: z.string().cuid('El ID del negocio no es válido'),
  }),
})

export const ReorderMenuCategoriesSchema = z.object({
  body: z
    .array(
      z.object({
        id: existingId('El ID de la categoría no es válido'),
        displayOrder: z.number().int(),
      }),
    )
    .min(1, 'Indica al menos una categoría para reordenar'),
  params: z.object({
    venueId: z.string().cuid('El ID del negocio no es válido'),
  }),
})
export type ReorderMenuCategoriesDto = z.infer<typeof ReorderMenuCategoriesSchema>['body']
