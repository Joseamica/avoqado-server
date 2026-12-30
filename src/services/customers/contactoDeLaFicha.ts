import { BadRequestError, NotFoundError } from '@/errors/AppError'
import { idVigente } from '@/services/customer/fichaVigente'
import prisma from '@/utils/prismaClient'

/** El teléfono y el correo de una ficha activa del negocio (la que quedó, si se juntó con otra). hz:e255fb63:D1 */
async function contactoDeLaFicha(venueId: string, customerId: string) {
  const id = (await idVigente(venueId, customerId)) as string
  return prisma.customer.findFirst({ where: { id, venueId, active: true }, select: { phone: true, email: true } })
}

/** A dónde va el recibo cuando la app dice de QUIÉN y no a qué número o correo, porque quien cobra no lo ve. */
export async function contactoParaElRecibo(venueId: string, customerId: unknown, campo: 'phone' | 'email'): Promise<string> {
  // La caja no valida con esquema: un objeto aquí sería un filtro de Prisma.
  const ficha = typeof customerId === 'string' ? await contactoDeLaFicha(venueId, customerId) : null
  if (!ficha) throw new NotFoundError('No encontramos a este cliente en la sucursal.')
  const contacto = ficha[campo]?.trim()
  if (!contacto) throw new BadRequestError(`Este cliente no tiene ${campo === 'phone' ? 'teléfono' : 'correo'} guardado.`)
  return contacto
}

/** Quien agenda sin ver el contacto no lo puede mandar: la reserva se lleva el de la ficha elegida. */
export async function conContactoDeLaFicha<
  T extends { customerId?: string | null; guestPhone?: string | null; guestEmail?: string | null },
>(venueId: string, reserva: T): Promise<T> {
  if (!reserva.customerId || (reserva.guestPhone && reserva.guestEmail)) return reserva
  const ficha = await contactoDeLaFicha(venueId, reserva.customerId)
  if (!ficha) return reserva // lo rechaza el alta, con su aviso de siempre
  return {
    ...reserva,
    guestPhone: reserva.guestPhone || ficha.phone || undefined,
    guestEmail: reserva.guestEmail || ficha.email || undefined,
  }
}
