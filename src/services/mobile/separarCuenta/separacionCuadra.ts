// Una aplicación, importes por producto (founder, 21-dic-2026, «T-S»): docs/superpowers/specs/2026-12-20-separar-cuenta-un-solo-camino-design.md
import type { Prisma } from '@prisma/client'
import logger from '@/config/logger'
import { BadRequestError } from '@/errors/AppError'
import { leerCobradoDeLaOrden } from '@/services/fiscal/cobradoDeLaOrden'
import { cobraElCargo, type CentavosDelCargo } from '@/services/shared/cargoPorRenglones'
import { aCentavos } from '@/services/shared/repartoDescuento'

/** Tope de filas que se leen de una cuenta al separar; más de 2000 lo rechaza `huellaDeLaCuentaEnTx` (CUENTA_DEMASIADO_GRANDE). */
export const TOPE_DE_FILAS_AL_SEPARAR = 2001

/**
 * La invariante de separar (plan, «Global Constraints»): las dos cuentas juntas son la de antes al centavo (total, descuento y cargos),
 * cada renglón cobra lo mismo que antes, el IVA aparte de cada una es el de sus renglones menos lo que sus descuentos restaron, y cada
 * cargo partido es la suma de lo que se acaba de guardar: en un %, para sus renglones vivos (después también cobra lo agregado y lo que
 * cambie de precio); en uno fijo, para todos. Si no, la transacción se deshace: nunca se deja dinero partido mal.
 */
export async function exigirQueLaSeparacionCuadre(
  tx: Prisma.TransactionClient,
  antes: {
    id: string
    contratoDePrecio: string | null
    total: Prisma.Decimal
    discountAmount: Prisma.Decimal
    serviceChargeAmount: Prisma.Decimal
    taxAmount: Prisma.Decimal
  },
  nuevaId: string,
  cobradoAntes: Awaited<ReturnType<typeof leerCobradoDeLaOrden>>,
) {
  const ids = [antes.id, nuevaId]
  const cuentas = await tx.order.findMany({
    where: { id: { in: ids } },
    select: { id: true, total: true, discountAmount: true, serviceChargeAmount: true, taxAmount: true },
    take: 2,
  })
  const renglones = await tx.orderItem.findMany({
    where: { orderId: { in: ids } },
    select: { id: true, orderId: true, taxAmount: true, isCortesia: true },
    take: TOPE_DE_FILAS_AL_SEPARAR,
  })
  const filas = await tx.orderDiscount.findMany({
    where: { orderId: { in: ids } },
    select: { orderId: true, taxReduction: true },
    take: TOPE_DE_FILAS_AL_SEPARAR,
  })
  const cargos = await tx.orderServiceCharge.findMany({
    where: { orderId: { in: ids } },
    select: { id: true, orderId: true, type: true, amount: true, renglones: true },
    take: TOPE_DE_FILAS_AL_SEPARAR,
  })
  const fallas: string[] = []
  const sumaDe = (campo: 'total' | 'discountAmount' | 'serviceChargeAmount' | 'taxAmount') =>
    cuentas.reduce((s, c) => s + aCentavos(c[campo]), 0)
  for (const campo of ['total', 'discountAmount', 'serviceChargeAmount'] as const) {
    if (sumaDe(campo) !== aCentavos(antes[campo])) fallas.push(`${campo}: ${sumaDe(campo)} ≠ ${aCentavos(antes[campo])}`)
  }
  const cobradoDespues = new Map<string, number>()
  for (const id of ids) for (const [renglon, c] of (await leerCobradoDeLaOrden(tx, id)).cobradoCents) cobradoDespues.set(renglon, c)
  for (const [renglon, c] of cobradoAntes.cobradoCents) {
    // Un renglón que ya no se sabe cuánto cobra (una cuenta que dejó de ser atribuible) también es una falla.
    if (cobradoDespues.get(renglon) !== c) fallas.push(`cobrado ${renglon}`)
  }
  if (antes.contratoDePrecio === 'IVA_APARTE') {
    if (sumaDe('taxAmount') !== aCentavos(antes.taxAmount)) fallas.push('taxAmount')
    for (const c of cuentas) {
      const iva =
        renglones.filter(r => r.orderId === c.id).reduce((s, r) => s + aCentavos(r.taxAmount), 0) -
        filas.filter(f => f.orderId === c.id).reduce((s, f) => s + aCentavos(f.taxReduction), 0)
      if (iva !== aCentavos(c.taxAmount)) fallas.push(`IVA de ${c.id}: ${aCentavos(c.taxAmount)} ≠ ${iva}`)
    }
  }
  for (const sc of cargos) {
    if (sc.renglones == null) continue
    // En un %, cobran los renglones de esa cuenta que no están en cortesía (los de una cortesía se guardan y no cobran).
    const vivos = new Set(renglones.filter(r => r.orderId === sc.orderId && cobraElCargo(r)).map(r => r.id))
    const suyos = Object.entries(sc.renglones as CentavosDelCargo).reduce(
      (s, [id, x]) => (sc.type !== 'PERCENTAGE' || vivos.has(id) ? s + x.cents : s),
      0,
    )
    if (suyos !== aCentavos(sc.amount)) fallas.push(`cargo ${sc.id}`)
  }
  if (fallas.length > 0) {
    logger.error('[separar cuenta] la separación no cuadra; se deshace', { orderId: antes.id, fallas })
    throw new BadRequestError(
      'Esta cuenta no se puede separar: sus importes no cuadran al centavo y no se movió nada. Pide a un gerente que revise la cuenta.',
      'SEPARAR_NO_CUADRA',
      {
        fallas,
      },
    )
  }
}
