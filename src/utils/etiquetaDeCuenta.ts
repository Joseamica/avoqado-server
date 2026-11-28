import { nombreDeFicha } from '../services/tpv/fichas.service'

/**
 * El texto que se muestra de la mesa de una orden: una ficha de barra enseña el nombre de la cuenta (o «Barra N» si no tiene);
 * una mesa normal, «Mesa N» como siempre; sin mesa, null.
 */
export function etiquetaDeCuenta(o: {
  table?: { number: string; isTabSlot?: boolean | null } | null
  customerName?: string | null
}): string | null {
  if (!o.table) return null
  if (o.table.isTabSlot) return nombreDeFicha({ customerName: o.customerName, table: o.table }) ?? o.table.number
  return `Mesa ${o.table.number}`
}
