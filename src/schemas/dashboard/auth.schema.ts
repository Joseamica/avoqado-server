import { z } from 'zod'
import { SignupSchema } from '../onboarding.schema'
import { optionalClearablePinSchema } from '../common/pin.schema'
import { contrasenaNuevaSchema } from '../../utils/contrasenaNueva'

const codeEmail = z.string().trim().max(254).email().toLowerCase()

export const requestEmailCodeSchema = z.object({
  body: z.object({ email: codeEmail, intent: z.enum(['signup', 'login']), resendOf: z.string().cuid().max(40).optional() }),
})

export const verifyEmailCodeSchema = z.object({
  body: z.object({
    email: codeEmail,
    challengeId: z.string().cuid().max(40),
    signupReceipt: z
      .string()
      .regex(/^[a-f0-9]{32}$/)
      .optional(),
    code: z.string().regex(/^\d{6}$/),
    signup: SignupSchema.shape.body
      .pick({
        legalVersion: true,
        launchCampaignCode: true,
        hybridOfferSlug: true,
        ligaDelPlan: true,
        utm: true,
        referrer: true,
      })
      .extend({ legalVersion: z.string().trim().min(1).max(40) })
      .optional(),
  }),
})

export type RequestEmailCode = z.infer<typeof requestEmailCodeSchema.shape.body>
export type VerifyEmailCode = z.infer<typeof verifyEmailCodeSchema.shape.body>

export const loginSchema = z.object({
  body: z.object({
    email: z.string({ required_error: 'El email es requerido.' }).email({ message: 'Email inválido.' }),
    password: z
      .string({ required_error: 'La contraseña es requerida.' })
      .min(4, { message: 'La contraseña debe tener al menos 4 caracteres.' }),
    venueId: z
      .string({ required_error: 'El ID de la sucursal es requerido.' })
      .cuid({ message: 'El ID de la sucursal debe ser un CUID válido.' })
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
    venueId: z.string().cuid({ message: 'El ID de la sucursal es requerido y debe ser un CUID válido.' }),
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
