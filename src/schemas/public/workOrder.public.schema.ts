/** Encargos, la página del cliente: sólo la forma del cuerpo de «Aprobar». */
import { z } from 'zod'

export const aprobarPorLigaSchema = z.object({
  body: z.object({
    quoteNumber: z.number().int().min(1).max(2_147_483_647), // lo que cabe en la columna
    /** Qué nombre vale y qué se contesta si no vale lo dice `aprobarPorLiga`, también cuando falta. */
    name: z.string().catch(''),
  }),
})
