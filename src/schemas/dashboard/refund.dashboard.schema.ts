import { z } from 'zod'
import { CARD_REFUND_KEY_PATTERN, CARD_REFUND_REASONS } from '@/services/online-ordering/constants'

const centavos = (campo: string) =>
  z
    .number({ invalid_type_error: `${campo} va en centavos, como número entero` })
    .int(`${campo} va en centavos, como número entero`)
    .safe(`${campo} es demasiado grande`)
const id = (mensaje: string) => z.string({ required_error: mensaje, invalid_type_error: mensaje }).min(1, mensaje).max(64, mensaje)
const params = z.object({ venueId: id('Indica la sucursal'), paymentId: id('Indica el pago') })
const note = z.string({ invalid_type_error: 'La nota debe ser texto' }).trim().max(500, 'La nota admite hasta 500 caracteres').nullish()

/** hz:866db0a4:D5: «A su tarjeta». El mismo cuerpo que «Sólo anotarlo», con la llave y lo que vio quien confirma obligatorios. */
export const cardRefundDelPagoSchema = z.object({
  params,
  body: z
    .object({
      amount: centavos('El importe').positive('El importe debe ser mayor que cero').nullish(),
      items: z
        .array(
          z.object({
            orderItemId: id('Producto inválido'),
            quantity: z
              .number({ invalid_type_error: 'La cantidad debe ser un número' })
              .positive('La cantidad debe ser mayor que cero')
              .optional(),
          }),
          { invalid_type_error: 'Los productos deben venir en una lista' },
        )
        .max(500, 'Son demasiados productos en un solo reembolso')
        .nullish(),
      restockItemIds: z
        .array(id('Producto inválido'), { invalid_type_error: 'Los productos por regresar deben venir en una lista' })
        .max(500, 'Son demasiados productos en un solo reembolso')
        .nullish(),
      tipRefundCents: centavos('La propina').nonnegative('La propina no puede ser negativa').nullish(),
      reason: z.enum(CARD_REFUND_REASONS, { errorMap: () => ({ message: 'Motivo inválido' }) }),
      note,
      idempotencyKey: z
        .string({ required_error: 'Falta la llave del reembolso', invalid_type_error: 'La llave del reembolso debe ser texto' })
        .regex(CARD_REFUND_KEY_PATTERN, 'La llave del reembolso debe tener de 8 a 64 letras, números, guiones o guiones bajos'),
      devolucionesVistas: z
        .array(id('Los reembolsos que viste deben ser ids'), {
          required_error: 'Faltan los reembolsos que viste (una lista vacía si no hay ninguno)',
          invalid_type_error: 'Los reembolsos que viste deben venir en una lista',
        })
        .max(500, 'Son demasiados reembolsos'),
    })
    .refine(b => b.amount != null || !!b.items?.length, 'Indica el importe o los productos a reembolsar'),
})

/** hz:866db0a4:D5: «Ya se lo devolví en…», de un reembolso a la tarjeta que el banco regresó. */
export const cerrarReboteSchema = z.object({
  params: params.extend({ cardRefundId: id('Reembolso inválido') }),
  body: z.object({
    method: z.enum(['CASH', 'BANK_TRANSFER', 'STRIPE'], {
      errorMap: () => ({ message: 'Di por dónde se lo devolviste: efectivo, transferencia o directo en tu Stripe' }),
    }),
    note,
  }),
})
