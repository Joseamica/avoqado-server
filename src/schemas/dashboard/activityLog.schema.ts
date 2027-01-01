import { z } from 'zod'

export const activityLogQuerySchema = z.object({
  query: z.object({
    page: z.coerce.number().int().min(1).optional(),
    pageSize: z.coerce.number().int().min(1).max(100).optional(),
    staffId: z.string().optional(),
    action: z.string().optional(),
    entity: z.string().optional(),
    search: z.string().optional(),
    searchActions: z.string().optional(),
    startDate: z.string().optional(),
    endDate: z.string().optional(),
    // La fecha la valida el filtro (`inicioDelDiaDeNegocio`): así responde igual la descarga, que no pasa por aquí.
    businessDay: z.string().optional(),
  }),
})

/** Una fecha real del calendario (`2026-12-10`) o un instante ISO con zona: «31 de febrero» o «ayer» se rechazan. */
const fechaValida = z
  .union([z.string().date(), z.string().datetime({ offset: true })], {
    errorMap: () => ({ message: 'La fecha no es válida (usa AAAA-MM-DD o una fecha ISO)' }),
  })
  // La forma ISO deja pasar zonas imposibles (`+24:00`) que JavaScript no sabe leer: llegarían a la base como 500.
  .refine(v => !Number.isNaN(Date.parse(v)), { message: 'La fecha no es válida (usa AAAA-MM-DD o una fecha ISO)' })

/** Texto de filtro: PostgreSQL rechaza el carácter nulo con un 500; aquí sale 400. */
const textoDeFiltro = z.string().refine(v => !v.includes('\u0000'), { message: 'El texto trae un carácter no permitido' })

/** Sólo dígitos: un `page[x]=1` (objeto) o `1e308` se rechazan con 400, nunca tumban la conversión con un 500. */
const enteroEntre = (min: number, max: number) =>
  z
    .string()
    .regex(/^\d{1,9}$/, { message: 'Debe ser un número entero' })
    .transform(Number)
    .pipe(z.number().int().min(min).max(max))

/**
 * Bitácora de la ORGANIZACIÓN (`GET /dashboard/organizations/:orgId/activity-log`). La ruta leía `page` y `pageSize` con
 * `parseInt` sin tope: `pageSize=100000` devolvía toda la bitácora en una respuesta y `page=-5` tronaba con 500 y el
 * error interno (hz:b18b3ed3:D5). Mismo tope que la de sucursal (100); sin `page`/`pageSize`, el servicio pone 1 y 25.
 */
export const orgActivityLogQuerySchema = z.object({
  query: z.object({
    page: enteroEntre(1, 100_000).optional(),
    pageSize: enteroEntre(1, 100).optional(),
    venueId: textoDeFiltro.optional(),
    staffId: textoDeFiltro.optional(),
    action: textoDeFiltro.optional(),
    entity: textoDeFiltro.optional(),
    search: textoDeFiltro.optional(),
    searchActions: textoDeFiltro.optional(),
    startDate: fechaValida.optional(),
    endDate: fechaValida.optional(),
  }),
})
