import { llaveDeCobrarAjena } from '@/lib/llavesDeCuenta'
import prisma from '@/utils/prismaClient'
import type { DbDelPin } from './permission-override.mobile.service'

/** Sólo para usar el índice `[venueId, createdAt]`: ninguna cuenta sigue abierta tanto. No es un vencimiento. */
const HASTA_HACE_MS = 60 * 24 * 60 * 60 * 1000

/**
 * ¿Un gerente autorizó con su PIN a ESTA persona a cobrar ESTA cuenta de otro mesero? Vale al darla, y para todos los cobros de esa cuenta.
 *
 * Permisos 4e-5 (hz:1c2e2347:D7): a propósito no mira si venció, el interruptor ni si el gerente sigue: el cobro puede subir horas después,
 * con el efectivo ya en la caja. No gasta el PIN ni escribe bitácora (la suya se escribió al darlo). Si la base falla, lanza.
 */
export async function autorizadoACobrarAjena(
  p: { venueId: string; orderId: string; staffId: string },
  db: DbDelPin = prisma,
): Promise<boolean> {
  const pidio = await db.staffVenue.findFirst({ where: { staffId: p.staffId, venueId: p.venueId }, select: { id: true } })
  if (!pidio) return false
  const autorizacion = await db.permissionOverride.findFirst({
    where: {
      venueId: p.venueId,
      permission: 'tables:pay-any',
      operationKey: llaveDeCobrarAjena(p.orderId),
      requestedById: pidio.id,
      createdAt: { gte: new Date(Date.now() - HASTA_HACE_MS) },
    },
    select: { id: true },
  })
  return !!autorizacion
}
