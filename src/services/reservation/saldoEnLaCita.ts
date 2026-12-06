import { Prisma } from '@prisma/client'

/**
 * Lo que una cita con anticipo en línea deja para pagar en el local (hz:cf6cbc51:D1, Codex r3 #6): servicios + extras, por las
 * personas, menos el anticipo. Lo leen el correo que sale al pagar en Stripe y «Tu Reservación» al volver de Stripe; antes
 * sólo decían «Pagado hoy» y la clienta no veía lo que le faltaba.
 *
 * Usa los precios de hoy, los mismos con que la caja abre la cuenta al llegar. Sólo aplica con anticipo en línea (PENDING o
 * PAID): sin anticipo la reserva no lo necesita (la confirmación ya lo dice) y una cita con paquete nunca lleva anticipo.
 */
export function saldoEnLaCitaConAnticipo(e: {
  precios: Array<Prisma.Decimal | number | string | null | undefined>
  extras: Array<{ price: Prisma.Decimal | number | string; quantity: number }>
  personas: number
  depositAmount: Prisma.Decimal | number | string | null | undefined
  depositStatus: string | null | undefined
}): number | null {
  if (e.depositAmount == null || (e.depositStatus !== 'PENDING' && e.depositStatus !== 'PAID')) return null
  if (e.precios.length === 0) return null
  let total = new Prisma.Decimal(0)
  for (const p of e.precios) if (p != null) total = total.plus(p)
  for (const x of e.extras) total = total.plus(new Prisma.Decimal(x.price).mul(x.quantity))
  total = total.mul(Math.max(e.personas, 1))
  const saldo = Prisma.Decimal.max(total.minus(e.depositAmount), 0).toDecimalPlaces(2)
  return saldo.toNumber()
}
