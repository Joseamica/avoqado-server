/** Cada aviso de «Para revisar» en una frase: la misma para la IA y para el correo (hz:fefe1a4f:D11). */
import { DateTime } from 'luxon'

import { enLista } from '@/services/credits/coberturaDelSaldo'
import type { AvisoPorRevisar } from '@/services/negocios/porRevisar'
import { AVISAR } from '@/services/negocios/porRevisar/caja'
import type { AvisoDeVentas } from '@/services/negocios/porRevisar/ventas'

const cuantos = (n: number, uno: string, varios: string) => `${n} ${n === 1 ? uno : varios}`

/** «$1,240»: los centavos, sólo si los hay. */
const importe = (n: number, currency: string) =>
  new Intl.NumberFormat('es-MX', { style: 'currency', currency, minimumFractionDigits: Number.isInteger(n) ? 0 : 2 }).format(Math.abs(n))

/** Sólo los tipos que hubo. Una venta puede ser de varios: si se enciman, primero se dice cuántas ventas son. */
function cancelaciones({ count, kinds }: AvisoDeVentas): string {
  const { cancelled, voided, comped, discounted } = kinds!
  const seEnciman = cancelled + voided + comped + discounted > count
  const tipos: [number, string][] = [
    [cancelled, cancelled === 1 ? 'cancelada' : 'canceladas'],
    [voided, 'con productos cancelados'],
    [comped, 'con cortesía'],
    [discounted, 'con descuento'],
  ]
  const lista = enLista(
    tipos.filter(([n]) => n > 0).map(([n, cual], i) => `${i === 0 && !seEnciman ? cuantos(n, 'venta', 'ventas') : n} ${cual}`),
  )
  return seEnciman ? `En ${cuantos(count, 'venta', 'ventas')}: ${lista}` : lista
}

function texto(a: AvisoPorRevisar, currency: string): string {
  const cuanto = 'amount' in a ? importe(a.amount!, currency) : ''
  // El nombre puede traer ya la palabra: «Caja principal», «Caja 2».
  const caja = 'registerName' in a && a.registerName ? `La caja ${a.registerName.replace(/^caja\s+/i, '')}` : null
  switch (a.type) {
    case 'VOIDS':
      return `${cancelaciones(a)} por ${cuanto} ${a.staffName ? `con la sesión de ${a.staffName}` : 'en una misma sesión'}.`
    case 'REFUNDS':
      return `${cuantos(a.count, 'reembolso', 'reembolsos')} por ${cuanto}${a.staffName ? ` con la sesión de ${a.staffName}` : ''}.`
    case 'CASH_SHORT_AGAIN':
      return `${caja ?? 'La caja'} salió corta ${a.times} veces en ${AVISAR.enDias} días: ${cuanto} ayer.`
    case 'CASH_SHORT_BY_FLOAT':
      return `${caja ?? 'Tu caja'} sale corta por los ${cuanto} del fondo. Al cerrar, cuenta también el fondo.`
    case 'CASH_DIFFERENCE': {
      const dia = DateTime.fromISO(a.day, { locale: 'es' }).toFormat("d 'de' MMMM")
      return `${caja ?? 'La caja'} cerró con ${cuanto} ${a.amount! < 0 ? 'de menos' : 'de más'} el ${dia}.`
    }
    case 'CASH_NOT_COUNTED':
      return `${caja ?? 'La caja'} de anoche se cerró sola, sin conteo.`
    case 'PRODUCTS_OUT':
      return `${cuantos(a.count, 'producto agotado', 'productos agotados')}.`
    case 'SUPPLIES_OUT':
      return `${cuantos(a.count, 'insumo agotado', 'insumos agotados')}.`
  }
}

/** `currency` es la de esa sucursal; `sucursal`, su nombre, si quien lee tiene varias. */
export function frasePorRevisar(aviso: AvisoPorRevisar, currency: string, sucursal?: string): string {
  // Un nombre como «Luis P.» ya trae su punto.
  const frase = texto(aviso, currency).replace(/\.\.$/, '.')
  return sucursal ? `${sucursal}: ${frase}` : frase
}
