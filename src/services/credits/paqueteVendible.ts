import type { Prisma } from '@prisma/client'
import type { Banderas } from './coberturaDelSaldo'

/** Una clase, servicio o producto que hoy se puede pagar con un paquete: los acepta y no está borrado. */
export const CANJEABLE = { allowCreditRedemption: true, deletedAt: null } satisfies Prisma.ProductWhereInput

/** A CADA renglón del paquete le queda al menos una clase así: un renglón puede servir para varias (hz:cf6cbc51:D5). */
export function alMenosUna(usable: Prisma.ProductWhereInput) {
  return {
    items: { every: { OR: [{ product: usable }, { alsoCovers: { some: { product: usable } } }] } },
  } satisfies Prisma.CreditPackWhereInput
}

/**
 * hz:3a184f5b:D5: un paquete sólo se OFRECE y se vende si cada renglón trae una clase o servicio que acepta paquetes
 * (`allowCreditRedemption`) y no está borrado; si no, la clienta pagaría algo que no puede usar. Es la regla de la caja (la
 * tienda en línea, hz:433063d4:D18, la comparte). En línea se usa `PAQUETE_VENDIBLE_EN_LINEA`. «Activo» NO entra aquí: un producto oculto del menú se sigue
 * canjeando en mostrador (Codex D5 r1 #5). La ENTREGA de lo ya cobrado (foto firmada, cuenta cobrada, pago de Stripe, caja
 * vieja) nunca lo revisa: rechazar después de cobrar deja a la clienta sin nada (Codex D5 r1 #1).
 */
export const PAQUETE_TODO_CANJEABLE = alMenosUna(CANJEABLE)

/**
 * Lo que se vende EN LÍNEA (reservas, kiosco, pago con Stripe): además, esa clase activa («Disponible»), porque la reserva
 * en línea sólo acepta clases activas (Codex D5 r2 #2). En mostrador una oculta se sigue canjeando: ahí no se pide.
 */
export const PAQUETE_VENDIBLE_EN_LINEA = alMenosUna({ ...CANJEABLE, active: true })

/** `CANJEABLE`, para una clase ya leída. */
export function aceptaPaquetes(p: Banderas): boolean {
  return p.allowCreditRedemption && !p.deletedAt
}

/** Lo de `PAQUETE_VENDIBLE_EN_LINEA`, para una clase ya leída. */
export function seVendeEnLinea(p: Banderas): boolean {
  return aceptaPaquetes(p) && p.active
}

type Vista = { name?: string; allowCreditRedemption?: boolean; deletedAt?: Date | null }
const noSirve = (p?: Vista | null) => p?.allowCreditRedemption === false || p?.deletedAt != null

/**
 * Los renglones de un paquete que hoy impiden venderlo, por el nombre de su clase (para el aviso): los que ya no tienen NINGUNA que
 * sirva. Sólo cuenta lo que el dato AFIRMA (`false`, una fecha de borrado): una clase sin esos campos no bloquea. Quien decide de
 * verdad es `PAQUETE_TODO_CANJEABLE` en la base.
 */
export function clasesQueNoAceptanPaquetes(items: { product?: Vista | null; covers?: Vista[] }[]): string[] {
  return items.filter(i => (i.covers ?? [i.product]).every(noSirve)).map(i => i.product?.name ?? '(sin nombre)')
}
