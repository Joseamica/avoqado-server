/**
 * D1 (hz:bfdfe409:D1): el abono se lee de los cobros registrados (`tieneAbonoEnTx` → `payment.groupBy`), no de la cabecera. Las
 * pruebas que expresan «cuenta con abono» con `paymentStatus: 'PARTIAL'` lo traducen aquí a un cobro COMPLETED de $10; las demás,
 * a ninguno.
 */
export function cobrosDeLaCuenta(orden: { paymentStatus?: string } | null | undefined) {
  return orden?.paymentStatus === 'PARTIAL'
    ? [{ type: 'REGULAR', _sum: { amount: 10, tipAmount: 0, reopenedAmount: null, reopenedTipAmount: null } }]
    : []
}
