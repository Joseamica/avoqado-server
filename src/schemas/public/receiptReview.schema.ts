import { z } from 'zod'
import { PREGUNTAS_EXTRA_MAX } from '../../utils/calificacion'

const ESTRELLAS = 'Elige de 1 a 5 estrellas.'
const estrellas = z.number({ required_error: ESTRELLAS, invalid_type_error: ESTRELLAS }).int(ESTRELLAS).min(1, ESTRELLAS).max(5, ESTRELLAS)
const texto = (tope: number, que: string) => z.string().max(tope, `${que} puede tener hasta ${tope} caracteres.`).nullish()

/** Ruta pública: la llave del ticket es la única credencial, así que todo lo que entra lleva tope. */
export const receiptReviewSchema = z.object({
  params: z.object({ accessKey: z.string() }),
  body: z.object({
    overallRating: estrellas,
    foodRating: estrellas.nullish(),
    serviceRating: estrellas.nullish(),
    ambienceRating: estrellas.nullish(),
    comment: texto(1000, 'El comentario'),
    customerName: texto(120, 'El nombre'),
    customerEmail: texto(200, 'El correo'),
    customerPhone: texto(30, 'El teléfono'),
    fromDevice: z.boolean().optional(),
    asked: z.string().max(2048).nullish(),
    answers: z.array(estrellas.nullable()).max(PREGUNTAS_EXTRA_MAX).nullish(),
  }),
})
