/**
 * hz:cf6cbc51:D5 · el único lugar que arma los saldos de lo que se vende (lo vigila `canjeUnicoDeReservas.test.ts`): cada renglón entrega UN
 * saldo que sirve para todas sus clases, la primera en `productId` y las demás en `alsoCovers`.
 */
import type { Prisma } from '@prisma/client'
import { renglonesVivos } from '@/services/credits/ilimitado'

export type RenglonVendido = {
  /** El `CreditPackItem` del catálogo (POS y kiosco lo mandan). `null` = renglón nacido de la FOTO (0.d). */
  id: string | null
  productId: string
  /** Las demás clases del renglón. Se manda siempre: si alguien las olvida, no compila (el importador las perdía sin que nadie avisara). */
  alsoProductIds: string[] | undefined
  quantity: number
  unlimited?: boolean
  /** Lo que le queda al nacer, si ya venía empezado. Sin él, `quantity`. */
  quedan?: number
}

/**
 * Con qué clases nace el saldo de un renglón ya vendido: todas las que existen, en su orden, y de primera la primera `viva` (sin `viva`,
 * cualquiera que exista). `null` = no le queda ninguna.
 */
export function clasesAEntregar(
  { productId, alsoProductIds = [] }: { productId: string; alsoProductIds?: string[] },
  existe: (id: string) => boolean,
  viva: (id: string) => boolean = existe,
): { productId: string; alsoProductIds: string[] } | null {
  const clases = [productId, ...alsoProductIds].filter(id => existe(id))
  const primera = clases.find(id => viva(id))
  return primera ? { productId: primera, alsoProductIds: clases.filter(id => id !== primera) } : null
}

/** Los renglones de una foto, para entregarlos completos: `null` si a alguno no le queda ninguna clase. */
export function renglonesDeLaFoto(
  items: { productId: string; alsoProductIds?: string[]; quantity: number; unlimited?: boolean }[],
  existe: (id: string) => boolean,
): RenglonVendido[] | null {
  const renglones: RenglonVendido[] = []
  for (const i of items) {
    const clases = clasesAEntregar(i, existe)
    if (!clases) return null
    renglones.push({ id: null, ...clases, quantity: i.quantity, unlimited: i.unlimited })
  }
  return renglones
}

export function datosDelSaldo({ productId, alsoProductIds, quantity, unlimited, quedan = quantity }: Omit<RenglonVendido, 'id'>) {
  return {
    productId,
    originalQuantity: quantity,
    remainingQuantity: quedan,
    // D679 (W7): el saldo copia la marca de lo vendido (renglón del catálogo o foto) y nunca la cambia.
    ...(unlimited ? { unlimited: true as const } : {}),
    ...(alsoProductIds?.length ? { alsoCovers: { create: alsoProductIds.map(id => ({ productId: id })) } } : {}),
  }
}

/** Un saldo y su movimiento PURCHASE por renglón. El movimiento lleva lo que le queda al nacer: los movimientos suman el saldo. */
export async function crearSaldos(
  tx: Prisma.TransactionClient,
  compra: { id: string; venueId: string; customerId: string },
  renglones: RenglonVendido[],
  movimiento: { reason?: string; createdById?: string } = {},
): Promise<void> {
  const vivos = await renglonesVivos(tx, renglones)
  for (const { id, ...vendido } of renglones) {
    const datos = datosDelSaldo(vendido)
    const saldo = await tx.creditItemBalance.create({
      data: { creditPackPurchaseId: compra.id, creditPackItemId: id && vivos.has(id) ? id : null, ...datos },
    })
    await tx.creditTransaction.create({
      data: {
        venueId: compra.venueId,
        customerId: compra.customerId,
        creditPackPurchaseId: compra.id,
        creditItemBalanceId: saldo.id,
        type: 'PURCHASE',
        quantity: datos.remainingQuantity,
        ...movimiento,
      },
    })
  }
}
