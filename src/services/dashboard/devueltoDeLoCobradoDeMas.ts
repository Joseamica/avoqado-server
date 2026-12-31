/**
 * hz:89d0c1e8:D2 · devolver lo que se cobró DE MÁS no devuelve la venta. Una cuenta de $100 cobrada dos veces cuenta $100 en las ventas (sale de
 * `Order`, una vez); restarle completa la devolución del cobro que sobró la dejaba en $0 con $100 en la caja.
 *
 * La regla, la misma del inventario (`devolucionCubreLaVenta`, hz:15ec4b14:D9): lo primero que regresa es el dinero que sobró, y sólo lo que pasa
 * de ahí baja las ventas. Neto de la cuenta = min(lo que vale, cobrado − devuelto). Vive una vez porque la usan seis lecturas que deben cuadrar:
 * la cabecera del Resumen, «Por periodo», los canales, «Todos mis negocios», «Origen del pedido» del correo y lo vendido de encargos.
 * Sólo en la vista de ventas: con filtro de forma de pago o de comercio la vista es de movimientos, y ese dinero sí salió.
 *
 * Aparte de `salesSummaryPoblacion.ts` sólo porque no decide quién cuenta, sino cuánto de una devolución cuenta.
 */
import { sqlPaymentIsNotReservationPrepayment } from '@/services/reservation/reservationPrepaymentMarks'
import { liquidadoPorLaPlataformaSql } from '@/services/shared/pagadaPeroAbierta'
import { sqlLoQueCobraLaCuenta, sqlNoEsAjusteDeLaApp } from './salesSummaryPoblacion'

/**
 * Cuánto de la devolución `p` sólo regresó lo cobrado de más, en pesos y nunca negativo. Se resta de |importe| − `reopenedAmount`.
 *  - De más = cobros − lo que ya bajó la cuenta por otro lado (el ajuste de la app de reparto y el reverso del anticipo, completos; de las
 *    demás, el abono que volvió a deberse) − lo que cobra la cuenta. Un centavo es redondeo y no cuenta.
 *    Lo que liquidó la app de reparto nunca sobra: trae la bolsa y el envío del negocio, que las columnas de la venta no suman.
 *  - Lo consumen las devoluciones en el orden en que se guardaron, para que cada una caiga en su día y juntas den el neto de arriba.
 *  - No pide dos cobros: si a una cuenta pagada le bajaron el precio y devolvieron la diferencia, es lo mismo.
 * `p` es el alias de la devolución, que ya pasó los filtros de su lectura. Texto de confianza (código propio), nunca entrada de usuario.
 */
export function sqlDevueltoDeLoCobradoDeMas(p: 'p' | '"Payment"'): string {
  const bajaLaVenta = `r.type = 'REFUND' AND ${sqlPaymentIsNotReservationPrepayment('r').sql} AND ${sqlNoEsAjusteDeLaApp('r').sql}`
  const reabierto = (x: string) => `ABS(COALESCE(${x}."reopenedAmount", 0))`
  return `COALESCE((SELECT GREATEST(0, LEAST(ABS(${p}.amount) - ${reabierto(p)}, libro.de_mas - libro.antes))
    FROM "Order" o CROSS JOIN LATERAL (
      SELECT SUM(CASE WHEN r.type IS DISTINCT FROM 'REFUND' THEN r.amount WHEN ${bajaLaVenta} THEN -${reabierto('r')} ELSE -ABS(r.amount) END)
               - GREATEST(${sqlLoQueCobraLaCuenta('o')}, ${liquidadoPorLaPlataformaSql('o')}) AS de_mas,
             COALESCE(SUM(ABS(r.amount) - ${reabierto('r')}) FILTER (WHERE ${bajaLaVenta} AND (r."createdAt", r.id) < (${p}."createdAt", ${p}.id)), 0) AS antes
      FROM "Payment" r WHERE r."orderId" = o.id AND r.status = 'COMPLETED'
    ) libro
    WHERE o.id = ${p}."orderId" AND libro.de_mas > 0.01), 0)`
}
