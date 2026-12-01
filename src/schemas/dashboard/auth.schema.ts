import { z } from 'zod'
import { optionalClearablePinSchema } from '../common/pin.schema'
import { contrasenaNuevaSchema } from '../../utils/contrasenaNueva'

export const loginSchema = z.object({
  body: z.object({
    email: z.string({ required_error: 'El email es requerido.' }).email({ message: 'Email inválido.' }),
    password: z
      .string({ required_error: 'La contraseña es requerida.' })
      .min(4, { message: 'La contraseña debe tener al menos 4 caracteres.' }),
    venueId: z
      .string({ required_error: 'El ID del establecimiento (venue) es requerido.' })
      .cuid({ message: 'El ID del venue debe ser un CUID válido.' })
      .optional(),
    // fcmToken es opcional, lo manejaremos en el servicio si es necesario
    fcmToken: z.string().optional(),
    // rememberMe extends token expiration time
    rememberMe: z.boolean().optional(),
    purpose: z.literal('support-whatsapp').optional(),
  }),
})

export const switchVenueSchema = z.object({
  body: z.object({
    venueId: z.string().cuid({ message: 'El ID del venue es requerido y debe ser un CUID válido.' }),
  }),
})

// Contraseña nueva: 8 a 128 caracteres y que no sea una común; sin exigir mayúsculas, números ni símbolos.
// Se deja el nombre `strongPasswordSchema` para no tocar a sus consumidores.
const strongPasswordSchema = contrasenaNuevaSchema

export const updateAccountSchema = z.object({
  body: z
    .object({
      id: z.string().cuid().optional(),
      firstName: z.string().min(1, { message: 'El nombre es requerido.' }).optional(),
      lastName: z.string().min(1, { message: 'El apellido es requerido.' }).optional(),
      email: z.string().email({ message: 'Email inválido.' }).optional(),
      phone: z.string().optional(), // Phone is completely optional
      // Sólo la forma (como los lectores): la regla del PIN nuevo (nunca 8) la aplica el controlador si el PIN CAMBIA, porque el
      // DASHBOARD anterior reenvía el PIN guardado al cambiar sólo el teléfono y hay PINs de 8 ya guardados.
      pin: optionalClearablePinSchema, // PIN for TPV access (on StaffVenue)
      old_password: z.string().optional(),
      password: strongPasswordSchema.optional(),
    })
    .refine(
      data => {
        // Only validate password fields if either is provided
        if (data.password || data.old_password) {
          // If trying to change password, both fields are required
          if (data.password && !data.old_password) {
            return false
          }
          if (data.old_password && !data.password) {
            return false
          }
        }
        return true
      },
      {
        message: 'Para cambiar la contraseña, ambos campos (contraseña actual y nueva) son requeridos.',
        path: ['password'],
      },
    ),
})

export const requestPasswordResetSchema = z.object({
  body: z.object({
    email: z.string({ required_error: 'El email es requerido.' }).email({ message: 'Email inválido.' }),
  }),
})

export const resetPasswordSchema = z.object({
  body: z.object({
    token: z.string({ required_error: 'El token es requerido.' }).min(32, { message: 'Token inválido.' }),
    newPassword: strongPasswordSchema,
  }),
})

/** El enlace del cambio de correo: sólo su forma; la firma y el resto lo revisa el servicio. */
export const confirmEmailChangeSchema = z.object({
  body: z.object({
    token: z
      .string({ required_error: 'El enlace no trae su código.' })
      .min(20, { message: 'El enlace no es válido.' })
      .max(2048, { message: 'El enlace no es válido.' }),
  }),
})

// Inferimos el tipo para usarlo en el controlador y servicio
export type LoginDto = z.infer<typeof loginSchema.shape.body>
export type SwitchVenueDto = z.infer<typeof switchVenueSchema.shape.body>
export type UpdateAccountDto = z.infer<typeof updateAccountSchema.shape.body>
export type RequestPasswordResetDto = z.infer<typeof requestPasswordResetSchema.shape.body>
export type ResetPasswordDto = z.infer<typeof resetPasswordSchema.shape.body>

export const entrarConBoletoSchema = z.object({
  body: z.object({
    boleto: z.string({ required_error: 'El boleto es requerido.' }).max(2048, 'El boleto no es válido.'),
  }),
})
