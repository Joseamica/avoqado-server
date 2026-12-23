// Una aplicación, importes por producto (founder, 21-dic-2026, «T-S»): docs/superpowers/specs/2026-12-20-separar-cuenta-un-solo-camino-design.md
import type { Prisma } from '@prisma/client'
import { cobradoPorRenglon, type CuentaDeMezcla, type RenglonDeMezcla } from '@/services/fiscal/mezclaDeOrden'
import { baseDelCargo } from '@/services/shared/cargoPorRenglones'
import { aCentavos, leerReparto } from '@/services/shared/repartoDescuento'
import { partirCargo, type FilaCargo } from './partirAplicacion'

/**
 * Lo que vale cada producto en su cuenta, en centavos: su precio menos lo que le toca de los descuentos más su parte de cada cargo por
 * servicio. Son las cuentas con que se separa, así que es lo que valdrá la cuenta que se lo lleve (hz:14c40593:D4). `null` = no se puede
 * decir al centavo (IVA aparte, un descuento que no se atribuye, un cargo ilegible): la app no inventa y la cuenta abre igual.
 */
export function partesDeLosRenglones(
  cuenta: Omit<CuentaDeMezcla, 'orderDiscounts'> & {
    total: Prisma.Decimal
    items: Array<Omit<RenglonDeMezcla, 'id' | 'total' | 'product'> & { id: string; total: Prisma.Decimal; createdAt: Date }>
    orderDiscounts: Array<{ amount: Prisma.Decimal; reparto: unknown }>
    serviceCharges: FilaCargo[]
  },
): Map<string, number> | null {
  try {
    // En el orden de separar (`createdAt`, `id`): el centavo que sobra cae en el mismo producto.
    const items = cuenta.items
      .map(i => ({ ...i, product: null })) // aquí la tasa no mueve centavos
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || (a.id < b.id ? -1 : 1))
    const { atribuible, renglones } = cobradoPorRenglon(items, cuenta)
    if (!atribuible) return null
    const partes = new Map(renglones.map(r => [r.llave, r.cents]))
    const base = baseDelCargo(
      items,
      cuenta.orderDiscounts.map(d => leerReparto(d.reparto)),
    )
    const cobran = new Set(Object.keys(base))
    for (const cargo of cuenta.serviceCharges) {
      const suyos = partirCargo(cargo, base, new Set(), cobran).queda.renglones
      for (const id of cobran) partes.set(id, partes.get(id)! + (suyos[id]?.cents ?? 0))
    }
    return [...partes.values()].reduce((s, c) => s + c, 0) === aCentavos(cuenta.total) ? partes : null
  } catch {
    return null
  }
}
