import { nombreDeFicha } from '../services/tpv/fichas.service'

/** Un número de mesa que ya es un nombre («Mesa 7», «Barra 7», «Bar 1», «Terraza»): trae al menos dos letras seguidas. */
const TRAE_NOMBRE = /\p{L}{2}/u

/**
 * El texto que se muestra de la mesa de una orden: una ficha de barra enseña el nombre de la cuenta (o «Barra N» si no tiene);
 * una mesa normal, su nombre propio si el número ya lo trae (regla del DASHBOARD #429 y de ANDROID; nunca «Mesa Mesa 7») o
 * «Mesa N»; sin mesa, null. La usan la TPV (`tableName`, la TPV vieja no tiene la regla), el MCP (`tableLabel`) y el soporte.
 */
export function etiquetaDeCuenta(o: {
  table?: { number: string; isTabSlot?: boolean | null } | null
  customerName?: string | null
}): string | null {
  if (!o.table) return null
  if (o.table.isTabSlot) return nombreDeFicha({ customerName: o.customerName, table: o.table }) ?? o.table.number
  return TRAE_NOMBRE.test(o.table.number) ? o.table.number : `Mesa ${o.table.number}`
}

/**
 * Ola 9 (r13 #4): el campo aditivo `etiqueta` que leen las apps del POS (cocina, detalle de la orden, Transacciones) sólo nombra una
 * FICHA (el nombre de la cuenta o «Barra N»). En una mesa normal va null y el POS aplica su propia regla de nombre propio: una sola regla.
 */
export function etiquetaDeFicha(o: Parameters<typeof etiquetaDeCuenta>[0]): string | null {
  return o.table?.isTabSlot ? etiquetaDeCuenta(o) : null
}
