import { z } from 'zod'

/** Los renglones de UNA comanda pendiente. El tope cubre de sobra una hoja de cocina y acota el trabajo de la consulta. */
export const comandaCanceladaSchema = z.object({
  params: z.object({ venueId: z.string().min(1, 'El negocio es requerido') }),
  body: z.object({
    llaves: z
      .array(z.string().min(1, 'La llave del producto es requerida').max(200, 'La llave del producto es muy larga'), {
        required_error: 'Faltan los productos de la comanda',
        invalid_type_error: 'Los productos de la comanda no son válidos',
      })
      .min(1, 'Faltan los productos de la comanda')
      .max(300, 'La comanda trae demasiados productos'),
  }),
})
