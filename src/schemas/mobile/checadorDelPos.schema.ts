import { z } from 'zod'
import { entradaDeCampoBodySchema } from '../tpv/campo.schema'

// Lo que además manda la terminal de cobro (hz:47a60776:D2), con las mismas reglas que la App de campo.
const { latitude, longitude, accuracy, checkInPhotoUrl: foto } = entradaDeCampoBodySchema.shape

/**
 * Una checada del reloj del POS (hz:45c542ef:D4). La persona sale de la `firma` que la caja recibió al identificarla. `edadMs` es cuánto esperó
 * en la caja, medido con el reloj que nadie mueve a mano; sin él, la hora sale de `ocurrioAt` y de `X-Device-Time`.
 */
const checadaDelPosBodySchema = z
  .object({
    tipo: z.enum(['ENTRADA', 'SALIDA', 'INICIO_DESCANSO', 'FIN_DESCANSO'], {
      errorMap: () => ({ message: 'El tipo de checada no es válido.' }),
    }),
    llave: z.string().uuid({ message: 'La llave de la checada debe ser un UUID.' }),
    firma: z.string().min(1, { message: 'Falta la firma de quien checó.' }).max(2048),
    ocurrioAt: z.string().datetime({ offset: true, message: 'La hora de la checada debe ser ISO 8601.' }),
    edadMs: z.number().int().nonnegative({ message: 'La espera no puede ser negativa.' }).nullish(),
    // La entrada de la que habla: su id si la caja la conoce, o su llave si sigue en la fila. Sin ninguno, la del turno.
    timeEntryId: z.string().min(1).max(64).nullish(),
    llaveEntrada: z.string().uuid({ message: 'La llave de la entrada debe ser un UUID.' }).nullish(),
    // En una SALIDA que nombra su turno por `timeEntryId`: la entrada que la persona tocó justo antes en ese mismo aparato (`DelPos.entradaDeAntes`).
    entradaDeAntes: z.string().uuid({ message: 'La llave de la entrada debe ser un UUID.' }).nullish(),
    // En una SALIDA: todas las entradas que tocó ahí antes y que ese aparato sigue sin dar por registradas (`DelPos.entradasSinConfirmar`).
    entradasSinConfirmar: z
      .array(z.string().uuid({ message: 'La llave de la entrada debe ser un UUID.' }))
      .max(50, { message: 'Son demasiadas entradas sin confirmar.' })
      .nullish(),
    descanso: z.string().min(1).max(64).nullish(), // en FIN_DESCANSO, el descanso que la caja conoce: su id, o la llave con que lo pidió
    // La app entiende «guardado: true» sin turno: su toque de descanso espera en el SERVIDOR a que suba la entrada (hz:47a60776:D7).
    sinEsperar: z.boolean().optional(),
    nota: z.string().max(500, { message: 'La nota es demasiado larga.' }).nullish(),
    checkInPhoto: z.string().nullish(), // base64 (JPEG); su tamaño lo revisa `decodificarSelfie`
    // Sólo la terminal: sube sus fotos por su cuenta y manda la dirección.
    latitude,
    longitude,
    accuracy,
    checkInPhotoUrl: foto,
    facadePhotoUrl: foto,
    checkOutPhotoUrl: foto,
    depositPhotoUrl: foto,
    skipReason: z.string().max(500, { message: 'El motivo es demasiado largo.' }).optional(),
  })
  .refine(b => !(b.timeEntryId && b.llaveEntrada), { message: 'Manda timeEntryId o llaveEntrada, sólo uno.' })

export const checadaDelPosSchema = z.object({ body: checadaDelPosBodySchema })
export type ChecadaDelPosBody = z.infer<typeof checadaDelPosBodySchema>

/** Lo que una caja tiene por subir de una persona. Cada checada se revisa por separado: una mala no detiene a las demás. */
export const checadasDelPosSchema = z.object({
  body: z.object({
    checadas: z
      .array(z.record(z.unknown()))
      .min(1, { message: 'Faltan las checadas.' })
      .max(50, { message: 'Son demasiadas checadas juntas.' }),
  }),
})
export type ChecadasDelPosBody = z.infer<typeof checadasDelPosSchema>['body']
