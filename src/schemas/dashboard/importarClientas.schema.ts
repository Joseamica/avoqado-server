import { z } from 'zod'

/**
 * hz:c222f6db:D1 · Aquí sólo la FORMA. Lo que la dueña puede corregir (un teléfono, una fecha, una celda larguísima) lo dice `decidir` en SU renglón:
 * un 400 de Zod tumbaría el archivo completo por una celda.
 */
export const MAX_RENGLONES_DEL_ARCHIVO = 1000
export const MAX_RENGLONES_POR_TANDA = 50

const celda = z.string().max(500, 'Una celda no puede pasar de 500 letras')
const renglon = z.object({
  fila: z.number().int().positive(),
  nombre: celda,
  apellidos: celda.optional(),
  telefono: celda,
  correo: celda.optional(),
  paquete: celda.optional(),
  fechaDeCompra: celda.optional(),
  quedan: celda.optional(),
  vence: celda.optional(),
  nota: celda.optional(),
})
const confirmado = renglon.extend({
  huella: z.string().max(200),
  aceptados: z.array(z.enum(['MISMO_NOMBRE', 'OTROS_DATOS', 'YA_TIENE_PAQUETE', 'NOTA', 'SIN_ESTRENAR', 'NO_SE_PUEDE_USAR'])).max(10),
})

const cuerpo = <T extends typeof renglon>(uno: T, tope: number) =>
  z.object({
    params: z.object({ venueId: z.string().min(1) }),
    body: z.object({
      rows: z
        .array(uno)
        .min(1, 'El archivo no trae renglones')
        .max(tope, `A lo más ${tope} renglones: súbelo en dos partes`)
        .refine(filas => new Set(filas.map(r => r.fila)).size === filas.length, 'Hay renglones con el mismo número'),
    }),
  })

export const PrevisualizarImportacionSchema = cuerpo(renglon, MAX_RENGLONES_DEL_ARCHIVO)
export const ImportarClientasSchema = cuerpo(confirmado, MAX_RENGLONES_POR_TANDA)
