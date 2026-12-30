import { NotFoundError } from '@/errors/AppError'
import { beneficiarioDeLaVenta } from '@/services/shared/beneficiarioDeLaVenta'
import prisma from '@/utils/prismaClient'

const FICHA = {
  select: {
    ...{ id: true, firstName: true, lastName: true, email: true, phone: true, loyaltyPoints: true, totalVisits: true, totalSpent: true },
    customerGroup: { select: { id: true, name: true, color: true } },
  },
} as const

/**
 * hz:20bf198f:D8 · A quién mandarle el ticket de ESTE cobro, para que la terminal no lo vuelva a pedir. Sólo cuando este cobro pagó la cuenta
 * entera: si la pagaron entre varios (o falta una parte), el cliente de la cuenta puede no ser quien pagó, y no se propone a nadie. Una parte
 * sigue siendo una parte aunque la cuenta se haya separado mientras se registraba y hoy cuadre con ella (`splitType`).
 */
export async function clienteDelCobro(venueId: string, paymentId: string) {
  const cobro = await prisma.payment.findFirst({
    where: { id: paymentId, venueId },
    select: {
      ...{ status: true, type: true, splitType: true },
      order: {
        select: {
          paymentStatus: true,
          customer: FICHA,
          orderCustomers: { where: { isPrimary: true }, take: 1, select: { customer: FICHA } },
          // Uno más ya dice que la cuenta se dividió.
          payments: {
            where: { id: { not: paymentId }, status: 'COMPLETED', OR: [{ type: null }, { type: { not: 'REFUND' } }] },
            ...{ take: 1, select: { id: true } },
          },
        },
      },
    },
  })
  if (!cobro) throw new NotFoundError('No encontramos este cobro en la sucursal.')
  const cuenta = cobro.order
  if (!cuenta || cobro.status !== 'COMPLETED' || cobro.type === 'REFUND' || cobro.splitType !== 'FULLPAYMENT') return null
  if (cuenta.paymentStatus !== 'PAID' || cuenta.payments.length > 0) return null
  return beneficiarioDeLaVenta(cuenta.orderCustomers[0]?.customer, cuenta.customer)
}
