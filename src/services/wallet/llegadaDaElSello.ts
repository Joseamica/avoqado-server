/**
 * Tarjeta de sellos, fase 3 (hz:ca384958:D4): ¿esta llegada a una clase da sello?
 *
 * Sella la llegada marcada (CHECKED_IN o COMPLETED con su hora de llegada) que no es de un pase, cuyo lugar lo pagó un paquete y cuyo
 * servicio pagado está en «¿Qué da sello?». «Lo pagó un paquete» es la MISMA regla que la cuenta del check-in: el neto de créditos de
 * la reserva por servicio (`creditosDeLaReserva`); nunca los saldos. Una llegada marcada vale aunque después cancelen la clase: desde
 * la fase 3 ningún camino marca una llegada NUEVA en una clase cancelada (r4 #2), así que aquí ni se lee la clase.
 *
 * No importa `stampLedger` (sólo su tipo), para que el libro de sellos lo pueda importar sin ciclo.
 */
import { Prisma } from '@prisma/client'
import { lineaCoincide } from '../loyalty/promotions/evaluarPromo'
import { creditosDeLaReserva, productIdsDeLaReserva, productosPagadosConPaquete } from '../reservation/loYaPagadoDeLaReserva'
import type { StampConfigView } from './stampLedger.service'

export type LlegadaNoSella = 'NOT_ARRIVED' | 'PASS_BOOKING' | 'NOT_PACKAGE' | 'NOT_QUALIFYING'

/** Una llegada da un sello; sus asientos son uno por cada vez que se marcó (deshacer y volver a marcar). */
const TOPE_DE_ASIENTOS = 200

export async function llegadaDaElSello(
  db: Prisma.TransactionClient,
  a: {
    venueId: string
    reservationId: string
    config: Pick<StampConfigView, 'stampEarnProductIds' | 'stampEarnCategoryIds' | 'stampEarnCategoryProductIds'>
  },
): Promise<{ da: true } | { da: false; motivo: LlegadaNoSella }> {
  const r = await db.reservation.findFirst({
    where: { id: a.reservationId, venueId: a.venueId },
    select: {
      status: true,
      checkedInAt: true,
      productId: true,
      productIds: true,
      partySize: true,
      aggregatorBooking: { select: { id: true } },
    },
  })
  if (!r || (r.status !== 'CHECKED_IN' && r.status !== 'COMPLETED') || !r.checkedInAt) return { da: false, motivo: 'NOT_ARRIVED' }
  if (r.aggregatorBooking) return { da: false, motivo: 'PASS_BOOKING' }

  const creditos = await creditosDeLaReserva(db, { venueId: a.venueId, reservationId: a.reservationId })
  const pagados = productosPagadosConPaquete(productIdsDeLaReserva(r), r.partySize ?? 1, creditos)
  if (pagados.length === 0) return { da: false, motivo: 'NOT_PACKAGE' }

  const listas = {
    productIds: a.config.stampEarnProductIds ?? [],
    categoryIds: a.config.stampEarnCategoryIds ?? [],
    categoryProductIds: a.config.stampEarnCategoryProductIds ?? [],
    categoryNames: [],
  }
  if (listas.productIds.length === 0 && listas.categoryIds.length === 0) return { da: false, motivo: 'NOT_QUALIFYING' }

  const productos = await db.product.findMany({
    where: { id: { in: pagados }, venueId: a.venueId },
    select: { id: true, categoryId: true },
    take: pagados.length,
  })
  const categoriaDe = new Map(productos.map(p => [p.id, p.categoryId]))
  // «lo pagó el paquete»: el renglón vale aunque la cuenta lo deje en $0, por eso el neto es simbólico
  const neto = new Prisma.Decimal(1)
  const coincide = pagados.some(productId =>
    lineaCoincide(listas, { productId, categoryIdActual: categoriaDe.get(productId) ?? null, categoryName: null, neto }),
  )
  return coincide ? { da: true } : { da: false, motivo: 'NOT_QUALIFYING' }
}

/** Partes EARN de la llegada sin REVERSAL de su misma parte (de cualquier cliente: una llegada da un sello). */
export async function partesVivasDeLaLlegada(
  db: Prisma.TransactionClient,
  a: { venueId: string; reservationId: string },
): Promise<Array<{ part: number; stampCardId: string }>> {
  const asientos = await db.stampEvent.findMany({
    where: { venueId: a.venueId, reservationId: a.reservationId, type: { in: ['EARN', 'REVERSAL'] } },
    select: { type: true, part: true, stampCardId: true },
    orderBy: { part: 'desc' },
    // ponytail: tope de 200 asientos por llegada (100 ciclos de deshacer y volver a marcar); paginar si algún día se acerca
    take: TOPE_DE_ASIENTOS,
  })
  const revertidas = new Set(asientos.filter(e => e.type === 'REVERSAL').map(e => e.part))
  return asientos.filter(e => e.type === 'EARN' && !revertidas.has(e.part)).map(e => ({ part: e.part, stampCardId: e.stampCardId }))
}
