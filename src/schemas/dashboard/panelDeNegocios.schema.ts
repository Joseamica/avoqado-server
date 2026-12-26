import { z } from 'zod'

import type { PeriodoPedido } from '@/services/negocios/periodoDelPanel'

const dia = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Las fechas van como AAAA-MM-DD')

const venueIds = z
  .string()
  .transform(texto => [...new Set(texto.split(',').map(id => id.trim()))].filter(Boolean))
  .pipe(z.array(z.string()).min(1, 'Elige al menos una sucursal').max(500, 'Elige hasta 500 sucursales'))

/** Lo que recibe el controlador. */
export interface ConsultaDelPanel {
  periodo: PeriodoPedido
  /** Sin repetidas. Sin ella, todas las suyas. */
  venueIds?: string[]
}

/** `period`, `from` y `to` (días de negocio, sólo con `custom`) y `venueIds` separados por comas. */
export const panelDeNegociosSchema = z.object({
  query: z
    .object({
      period: z.enum(['today', 'yesterday', 'custom']).default('today'),
      from: dia.optional(),
      to: dia.optional(),
      venueIds: venueIds.optional(),
    })
    .transform(({ period, from, to, venueIds }, ctx): ConsultaDelPanel => {
      if (period !== 'custom') return { periodo: { period }, venueIds }
      if (from && to) return { periodo: { period, from, to }, venueIds }
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Elige la fecha inicial y la final' })
      return z.NEVER
    }),
})
