import { z } from 'zod'
import { clampPage, clampPageSize } from '@/services/dashboard/listSummary.shared'

/** «Reseñas» por páginas (hz:6297cec3:D3). Un filtro que no se entiende es un 400: ignorarlo contestaría otra pregunta. */
export const ReviewsPageQuery = z.object({
  /** Días del negocio (`YYYY-MM-DD`) o instantes; de un instante se toma su día completo. */
  fromDate: z.string().optional(),
  toDate: z.string().optional(),
  // El tope sólo evita un OFFSET que Postgres no sabe leer.
  page: z.unknown().transform(page => Math.min(1_000_000, clampPage(page))),
  pageSize: z.unknown().transform(clampPageSize),
  ratings: z
    .string()
    .regex(/^[1-5](,[1-5])*$/, 'Las calificaciones van del 1 al 5, separadas por comas.')
    .transform(lista => lista.split(',').map(Number))
    .optional(),
  sentiment: z.enum(['positive', 'neutral', 'negative']).optional(),
  search: z.string().optional(),
  sort: z.enum(['newest', 'oldest', 'highestRated', 'lowestRated', 'unresponded']).default('newest'),
})
export type ReviewsPageQuery = z.infer<typeof ReviewsPageQuery>
