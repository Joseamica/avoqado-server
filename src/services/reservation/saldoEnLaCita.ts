import { Prisma } from '@prisma/client'

/**
 * Lo que la clienta aceptó al reservar una cita en línea (hz:cf6cbc51:D1, «Guardar lo aceptado», founder 6-dic). Se guarda en
 * `Reservation.cobroAceptado` en la misma escritura del alta y el correo y «Tu Reservación» lo leen tal cual: si la dueña cambia
 * un precio después, lo que se le prometió a la clienta no se mueve (Codex r4 #1). Pesos como texto exacto, nunca float.
 */
export interface CobroAceptado {
  v: 1
  total: string
  hoy: string
  enLaCita: string
  precioVariable: boolean
}

export function cobroAceptadoDe(c: {
  total: Prisma.Decimal
  hoy: Prisma.Decimal
  enLaCita: Prisma.Decimal
  precioVariable: boolean
}): CobroAceptado {
  const texto = (d: Prisma.Decimal) => d.toDecimalPlaces(2).toFixed(2)
  return { v: 1, total: texto(c.total), hoy: texto(c.hoy), enLaCita: texto(c.enLaCita), precioVariable: c.precioVariable }
}

/**
 * Lo que falta pagar en la cita según lo aceptado. `null` si no hay nada guardado (reserva del panel, con créditos, de clase, o el
 * personal cambió servicios o personas), si no queda saldo, o si la reserva ya no sigue viva (r4 #4: una cita cancelada no dice
 * «Pagas $250 en la cita»). Sin `status` (el correo del pago, que acaba de confirmarla) no se revisa el estado.
 */
export function enLaCitaAceptado(cobro: unknown, status?: string | null): number | null {
  if (status !== undefined && status !== 'PENDING' && status !== 'CONFIRMED') return null
  const texto = (cobro as Partial<CobroAceptado> | null)?.enLaCita
  if (typeof texto !== 'string') return null
  let monto: Prisma.Decimal
  try {
    monto = new Prisma.Decimal(texto)
  } catch {
    return null
  }
  return monto.isFinite() && monto.gt(0) ? monto.toDecimalPlaces(2).toNumber() : null
}
