import { z } from 'zod'

export const activityLogQuerySchema = z.object({
  query: z.object({
    page: z.coerce.number().int().min(1).optional(),
    pageSize: z.coerce.number().int().min(1).max(100).optional(),
    staffId: z.string().optional(),
    action: z.string().optional(),
    entity: z.string().optional(),
    search: z.string().optional(),
    startDate: z.string().optional(),
    endDate: z.string().optional(),
  }),
})

const fechaValida = z.string().refine(v => !Number.isNaN(Date.parse(v)), { message: 'La fecha no es válida' })

/**
 * Bitácora de la ORGANIZACIÓN (`GET /dashboard/organizations/:orgId/activity-log`). La ruta leía `page` y `pageSize` con
 * `parseInt` sin tope: `pageSize=100000` devolvía toda la bitácora en una respuesta y `page=-5` tronaba con 500 y el
 * error interno (hz:b18b3ed3:D5). Mismo tope que la de sucursal (100); sin `page`/`pageSize`, el servicio pone 1 y 25.
 */
export const orgActivityLogQuerySchema = z.object({
  query: z.object({
    page: z.coerce.number().int().min(1).optional(),
    pageSize: z.coerce.number().int().min(1).max(100).optional(),
    venueId: z.string().optional(),
    staffId: z.string().optional(),
    action: z.string().optional(),
    entity: z.string().optional(),
    search: z.string().optional(),
    startDate: fechaValida.optional(),
    endDate: fechaValida.optional(),
  }),
})
