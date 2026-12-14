/**
 * Pone la coma de miles a un monto que ya viene escrito como texto («1000.00» → «1,000.00»), para lo que lee el proveedor (PDF y
 * correo). Sólo toca la parte entera: los decimales quedan como llegaron, sin pasar por un número de punto flotante.
 */
export const conMiles = (monto: string): string =>
  monto.replace(/^(-?)(\d+)/, (_, signo: string, entero: string) => signo + entero.replace(/\B(?=(\d{3})+(?!\d))/g, ','))
