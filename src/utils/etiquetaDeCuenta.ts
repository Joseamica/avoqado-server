import { nombreDeFicha } from '../services/tpv/fichas.service'

/** Un número de mesa que ya es un nombre («Mesa 7», «Barra 7», «Bar 1», «Terraza»): trae al menos dos letras seguidas. */
const TRAE_NOMBRE = /\p{L}{2}/u

/**
 * El texto que se muestra de la mesa de una orden: una ficha de barra enseña el nombre de la cuenta (o «Barra N» si no tiene);
 * una mesa normal, su nombre propio si el número ya lo trae (regla del DASHBOARD #429 y de ANDROID; nunca «Mesa Mesa 7») o
 * «Mesa N»; sin mesa, null. La usan cocina, la TPV (`tableName`), el detalle de la orden, Transacciones y el MCP.
 */
export function etiquetaDeCuenta(o: {
  table?: { number: string; isTabSlot?: boolean | null } | null
  customerName?: string | null
}): string | null {
  if (!o.table) return null
  if (o.table.isTabSlot) return nombreDeFicha({ customerName: o.customerName, table: o.table }) ?? o.table.number
  return TRAE_NOMBRE.test(o.table.number) ? o.table.number : `Mesa ${o.table.number}`
}
