import type { Prisma } from '@prisma/client'

/**
 * hz:c222f6db:D1 · Un paquete traído de otro sistema se reconoce por su llave de entrega: `importado:` + la huella de lo que decía el Excel.
 * No es una venta: el dinero lo cobró el negocio antes de usar Avoqado.
 */
export const PREFIJO_IMPORTADA = 'importado:'

export const esImportada = (compra: { deliveryKey: string | null }): boolean => compra.deliveryKey?.startsWith(PREFIJO_IMPORTADA) === true

/** 🔴 En SQL, `NOT LIKE` sobre un NULL no es verdadero: sin el primer caso se perderían todas las ventas sin llave. */
export const NO_IMPORTADA = {
  OR: [{ deliveryKey: null }, { NOT: { deliveryKey: { startsWith: PREFIJO_IMPORTADA } } }],
} satisfies Prisma.CreditPackPurchaseWhereInput
