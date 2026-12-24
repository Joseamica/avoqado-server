import { z } from 'zod'

/** «Cobros por servicio» (descorche, servicio por grupo): forma y límites de lo que se captura. El valor lleva el IVA adentro. */

export const serviceChargeVenueParamsSchema = z.object({ venueId: z.string().min(1, 'La sucursal es requerida') })
export const serviceChargeParamsSchema = serviceChargeVenueParamsSchema.extend({
  serviceChargeId: z.string().min(1, 'El cobro por servicio es requerido'),
})

export const PORCENTAJE_INVALIDO = 'El porcentaje debe ser un número entero entre 1 y 100.'
/** Sin decimales: las tablets y terminales instaladas lo enseñan redondeado, y cada una distinto (12.5 → «12%» y «13%»). */
export const esPorcentajeValido = (valor: number) => Number.isInteger(valor) && valor >= 1 && valor <= 100

const nombre = z
  .string({ required_error: 'El nombre es requerido', invalid_type_error: 'El nombre es requerido' })
  .trim()
  .min(1, 'El nombre es requerido')
  .max(60, 'El nombre no puede exceder 60 caracteres')
const tipo = z.enum(['PERCENTAGE', 'FIXED_AMOUNT'], { errorMap: () => ({ message: 'Elige porcentaje o monto fijo' }) })
const valor = z
  .number({ required_error: 'El valor es requerido', invalid_type_error: 'El valor debe ser un número' })
  .min(0.01, 'El valor debe ser mayor que cero')
  .max(99999.99, 'El valor no puede pasar de 99,999.99')
  .multipleOf(0.01, 'El valor lleva máximo dos decimales')
const personas = z
  .number({ invalid_type_error: 'El número de personas debe ser un número' })
  .int('El número de personas debe ser entero')
  .min(1, 'Debe ser al menos 1 persona')
  .max(200, 'El máximo son 200 personas')
  .nullable()

export const createServiceChargeBodySchema = z
  .object({ name: nombre, type: tipo, value: valor, autoApplyMinCovers: personas.optional() })
  .refine(b => b.type !== 'PERCENTAGE' || esPorcentajeValido(b.value), { message: PORCENTAJE_INVALIDO, path: ['value'] })

export const updateServiceChargeBodySchema = z
  .object({
    /** El `updatedAt` que vio quien edita: si alguien más ya lo cambió, 409. */
    expectedUpdatedAt: z.string().datetime('Recarga la lista e intenta de nuevo'),
    name: nombre.optional(),
    type: tipo.optional(),
    value: valor.optional(),
    autoApplyMinCovers: personas.optional(),
    active: z.boolean({ invalid_type_error: 'El estado debe ser encendido o apagado' }).optional(),
  })
  .refine(({ expectedUpdatedAt: _visto, ...cambios }) => Object.values(cambios).some(v => v !== undefined), {
    message: 'No hay nada que cambiar',
  })
