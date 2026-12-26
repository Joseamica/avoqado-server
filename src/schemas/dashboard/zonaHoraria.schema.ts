import { z } from 'zod'

const coordenada = (limite: number) => z.string().trim().min(1).pipe(z.coerce.number().min(-limite).max(limite))

export const zonaHorariaQuerySchema = z.object({
  query: z.object({ latitude: coordenada(90), longitude: coordenada(180) }),
})
