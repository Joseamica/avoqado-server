import prisma from '@/utils/prismaClient'
import { avisarEfectivoSinCorte, avisarLoQueLlegoDespues, pagoDelMovimiento } from '@/services/shared/avisosDeCaja'

/**
 * hz:de3ca3e4:D1 (plan v12 §8): el aviso de una venta apartada ya no es el efecto `AVISO_TURNO_CERRADO`, sino el del barrido del
 * conciliador: «llegó después» (debajo del corte de su caja) o «Efectivo sin corte». Corre los dos barridos hasta vaciarlos (son
 * globales: la base es compartida) y devuelve los pagos de la sucursal que quedaron avisados, uno por pago.
 */
export async function avisosNuevosDeCaja(venueId: string): Promise<{ paymentId: string }[]> {
  const desde = new Date(Date.now() - 24 * 3_600_000)
  const hasta = new Date(Date.now() + 60_000)
  while ((await avisarLoQueLlegoDespues(500)) + (await avisarEfectivoSinCorte(desde, hasta, 500)) > 0) {
    /* cada vuelta marca lo que avisó */
  }
  const filas = await prisma.notification.findMany({
    where: { venueId, entityType: { in: ['CajaLlegoDespues', 'EfectivoSinCorte'] } },
    select: { entityType: true, entityId: true },
    take: 100,
  })
  const eventos = await prisma.cashDrawerEvent.findMany({
    // ve-posteriores: prueba; traduce el movimiento avisado a su pago
    where: { id: { in: filas.filter(f => f.entityType === 'CajaLlegoDespues').map(f => f.entityId!) } },
    select: { id: true, localId: true },
  })
  const pagoDe = new Map(eventos.map(e => [e.id, pagoDelMovimiento(e.localId)]))
  const pagos = filas.map(f => (f.entityType === 'EfectivoSinCorte' ? f.entityId : pagoDe.get(f.entityId!))).filter(Boolean) as string[]
  return [...new Set(pagos)].map(paymentId => ({ paymentId }))
}
