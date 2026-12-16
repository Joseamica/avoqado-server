import type { Prisma } from '@prisma/client'

/**
 * hz:3a184f5b:D5: un paquete sólo se OFRECE y se vende si todas sus clases o servicios aceptan paquetes
 * (`allowCreditRedemption`) y no están borrados; si no, la clienta pagaría algo que no puede usar. Es la regla de la caja (la
 * tienda en línea, hz:433063d4:D18, la comparte). En línea se usa `PAQUETE_VENDIBLE_EN_LINEA`. «Activo» NO entra aquí: un producto oculto del menú se sigue
 * canjeando en mostrador (Codex D5 r1 #5). La ENTREGA de lo ya cobrado (foto firmada, cuenta cobrada, pago de Stripe, caja
 * vieja) nunca lo revisa: rechazar después de cobrar deja a la clienta sin nada (Codex D5 r1 #1).
 */
export const PAQUETE_TODO_CANJEABLE = {
  items: { every: { product: { allowCreditRedemption: true, deletedAt: null } } },
} satisfies Prisma.CreditPackWhereInput

/**
 * Lo que se vende EN LÍNEA (reservas, kiosco, pago con Stripe): además, cada clase activa («Disponible»), porque la reserva
 * en línea sólo acepta clases activas (Codex D5 r2 #2). En mostrador una oculta se sigue canjeando: ahí no se pide.
 */
export const PAQUETE_VENDIBLE_EN_LINEA = {
  items: { every: { product: { allowCreditRedemption: true, deletedAt: null, active: true } } },
} satisfies Prisma.CreditPackWhereInput

/**
 * Las clases de un paquete que hoy impiden venderlo, por nombre (para el aviso). Sólo cuenta lo que el dato AFIRMA (`false`, una
 * fecha de borrado): un renglón sin esos campos no bloquea. Quien decide de verdad es `PAQUETE_TODO_CANJEABLE` en la base.
 */
export function clasesQueNoAceptanPaquetes(
  items: { product?: { name?: string; allowCreditRedemption?: boolean; deletedAt?: Date | null } | null }[],
): string[] {
  return items
    .filter(i => i.product?.allowCreditRedemption === false || i.product?.deletedAt != null)
    .map(i => i.product?.name ?? '(sin nombre)')
}
