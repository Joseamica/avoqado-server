import { z } from 'zod'

/**
 * «Terminar comanda» (hz:6ee38407:D2): lo que vio la cocina de cada fila. Sólo forma; que la revisión siga vigente lo decide el
 * servicio bajo el candado (409 `KDS_FINISH_STALE`). Tope = el de filas por comanda del servicio (5,000).
 */
export const finishKdsOrderSchema = z.object({
  params: z.object({
    venueId: z.string().min(1, { message: 'El ID del establecimiento es requerido.' }),
    id: z.string().min(1, { message: 'El ID de la comanda es requerido.' }),
  }),
  body: z.object({
    vistas: z
      .array(
        z.object({
          id: z.string().min(1, { message: 'Cada producto necesita su ID.' }).max(64, { message: 'ID de producto inválido.' }),
          preparationRevision: z
            .number({ invalid_type_error: 'La revisión debe ser un número.' })
            .int({ message: 'La revisión debe ser un número entero.' })
            .nonnegative({ message: 'La revisión no puede ser negativa.' }),
        }),
        { invalid_type_error: 'Manda los productos que viste de la comanda.' },
      )
      .min(1, { message: 'Manda los productos que viste de la comanda.' })
      .max(5000, { message: 'La comanda tiene demasiados productos.' }),
  }),
})
