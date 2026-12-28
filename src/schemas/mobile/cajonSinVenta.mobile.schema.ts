import { z } from 'zod'

const cajonSinVentaBodySchema = z.object({
  localId: z.string().uuid({ message: 'La llave de la apertura debe ser un UUID.' }),
  openedAt: z.string().datetime({ offset: true, message: 'La hora de la apertura debe ser ISO 8601.' }),
  result: z.enum(['SENT', 'FAILED', 'UNKNOWN'], { errorMap: () => ({ message: 'El resultado de la apertura no es válido.' }) }),
  /** Quien tocó «Abrir cajón». Puede no ser quien tiene la sesión cuando vuelve internet. */
  staffId: z.string().min(1).max(64).nullish(),
})

export const cajonSinVentaSchema = z.object({ body: cajonSinVentaBodySchema })
export type CajonSinVentaBody = z.infer<typeof cajonSinVentaBodySchema>
