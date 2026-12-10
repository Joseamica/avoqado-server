import { z } from 'zod'

/** Casos de dinero — lo que entra (forma). Los mensajes salen en español: el middleware se los enseña al operador tal cual. */

export const listMoneyCasesSchema = z.object({
  query: z.object({
    estado: z
      .enum(['abiertos', 'cerrados'], { errorMap: () => ({ message: 'El estado debe ser abiertos o cerrados' }) })
      .default('abiertos'),
    cursor: z.string().max(300, 'El cursor no es válido').optional(),
    // Un límite fuera de rango NO es error: el servidor lo recorta a 1..50 (nunca se confía en el del cliente).
    limit: z.coerce
      .number({ invalid_type_error: 'El límite debe ser un número' })
      .int('El límite debe ser un entero')
      .default(50)
      .transform(n => Math.min(Math.max(n, 1), 50)),
  }),
})

export const closeMoneyCaseSchema = z.object({
  params: z.object({ id: z.string().min(1, 'Falta el caso') }),
  body: z.object({
    tipo: z.enum(['DEVUELTO', 'EXPLICADO'], { errorMap: () => ({ message: 'El tipo debe ser DEVUELTO o EXPLICADO' }) }),
    texto: z
      .string({ required_error: 'Escribe cómo se resolvió', invalid_type_error: 'Escribe cómo se resolvió' })
      .trim()
      .min(5, 'Escribe al menos 5 caracteres')
      .max(500, 'Escribe máximo 500 caracteres'),
    /** El monto que la persona vio al decidir (null = el caso no tenía monto). Si cambió mientras tanto, no se cierra. */
    montoVisto: z
      .string({ required_error: 'Falta el monto que viste', invalid_type_error: 'El monto no es válido' })
      .regex(/^-?\d{1,10}(\.\d{1,2})?$/, 'El monto no es válido')
      .nullable(),
  }),
})
