import { z } from 'zod'

export const CreatePermissionSetSchema = z.object({
  body: z.object({
    name: z.string().min(1, 'El nombre es requerido').max(50, 'El nombre no puede exceder 50 caracteres').trim(),
    description: z.string().max(200, 'La descripción no puede exceder 200 caracteres').trim().optional(),
    permissions: z.array(z.string().min(1)).min(1, 'Se requiere al menos un permiso'),
    // «Ver el historial de ventas de todo el equipo» se quitó A PROPÓSITO (ver `conHistorialDelEquipo`). No se guarda.
    withoutTeamSalesHistory: z.boolean().optional(),
    // El nivel de fábrica del que partió el editor (hz:1c2e2347:D3): lo que ya venía sin su dependencia no bloquea. No se guarda.
    nivel: z.enum(['CASHIER', 'MANAGER', 'ADMIN'], { message: 'Nivel no válido' }).optional(),
    color: z
      .string()
      .regex(/^#[0-9A-Fa-f]{6}$/, 'El color debe ser un código hexadecimal válido (ej: #7C3AED)')
      .optional(),
  }),
})

export const UpdatePermissionSetSchema = z.object({
  body: z.object({
    name: z.string().min(1, 'El nombre es requerido').max(50, 'El nombre no puede exceder 50 caracteres').trim().optional(),
    description: z.string().max(200, 'La descripción no puede exceder 200 caracteres').trim().nullable().optional(),
    permissions: z.array(z.string().min(1)).min(1, 'Se requiere al menos un permiso').optional(),
    // «Ver el historial de ventas de todo el equipo» se quitó A PROPÓSITO (ver `conHistorialDelEquipo`). No se guarda.
    withoutTeamSalesHistory: z.boolean().optional(),
    // La lista que el editor tenía al abrirse. Si `permissions` es la misma, quien guarda no la tocó: no se escribe (una pestaña
    // vieja no revive un permiso que otro quitó; hz:4f44541a:D3, Codex r4 #1). No se guarda.
    basePermissions: z.array(z.string().min(1)).optional(),
    color: z
      .string()
      .regex(/^#[0-9A-Fa-f]{6}$/, 'El color debe ser un código hexadecimal válido (ej: #7C3AED)')
      .nullable()
      .optional(),
  }),
})

export const DuplicatePermissionSetSchema = z.object({
  body: z.object({
    name: z.string().min(1, 'El nombre es requerido').max(50, 'El nombre no puede exceder 50 caracteres').trim(),
  }),
})

export type CreatePermissionSetInput = z.infer<typeof CreatePermissionSetSchema>['body']
export type UpdatePermissionSetInput = z.infer<typeof UpdatePermissionSetSchema>['body']
export type DuplicatePermissionSetInput = z.infer<typeof DuplicatePermissionSetSchema>['body']
