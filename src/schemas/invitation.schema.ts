import { z } from 'zod'
import { pinNuevoSchema } from './common/pin.schema'

// El código lo pone la base (cuid). Las invitaciones del alta asistida anteriores a hz:77148fd2:D1 llevan 64 hex, y
// «Reenviar» conserva el código: sin aceptarlo aquí, su correo reenviado abre «Invitación inválida» (Codex r2 #2).
const cuidDeLaBase = z.string().cuid()
const tokenDeInvitacion = z
  .string()
  .refine(t => cuidDeLaBase.safeParse(t).success || /^[0-9a-f]{64}$/.test(t), 'Formato de token de invitación inválido')

// Schema for validating invitation token in URL params
export const InvitationTokenParamsSchema = z.object({
  params: z.object({
    token: tokenDeInvitacion,
  }),
})

// Schema for accepting an invitation
export const AcceptInvitationSchema = z.object({
  params: z.object({
    token: tokenDeInvitacion,
  }),
  body: z.object({
    // Optional for existing users (already have account); required for new users (validated in service)
    firstName: z.string().min(1).max(50, 'El nombre debe tener máximo 50 caracteres').optional(),
    lastName: z.string().min(1).max(50, 'El apellido debe tener máximo 50 caracteres').optional(),
    // Password format is validated in the service layer only for NEW accounts.
    // Existing users send their current password for verification (bcrypt compare),
    // so we must not enforce format rules here — their legacy password may not comply.
    password: z.string().min(1, 'La contraseña es requerida').optional(),
    pin: pinNuevoSchema.optional().nullable(),
  }),
})

export type InvitationTokenParams = z.infer<typeof InvitationTokenParamsSchema>
export type AcceptInvitationRequest = z.infer<typeof AcceptInvitationSchema>
