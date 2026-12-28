/**
 * Tarjeta de sellos, fase 3 (hz:ca384958:D4): ¿esta llegada a una clase da sello?
 *
 * Sella la llegada marcada (CHECKED_IN o COMPLETED con su hora de llegada) que no es de un pase, cuyo lugar lo pagó un paquete y cuyo
 * servicio pagado está en «¿Qué da sello?». «Lo pagó un paquete» es la MISMA regla que la cuenta del check-in: el neto de créditos de
 * la reserva, por las clases que paga cada saldo (`creditosDeLaReserva`); nunca lo que le queda al saldo. Una llegada marcada vale
 * aunque después cancelen la clase: desde la fase 3 ningún camino marca una llegada NUEVA en una clase cancelada (r4 #2), así que aquí
 * ni se lee la clase.
 *
 * No importa `stampLedger` (sólo su tipo), para que el libro de sellos lo pueda importar sin ciclo.
 */
import { Prisma } from '@prisma/client'
import { lineaCoincide } from '../loyalty/promotions/evaluarPromo'
import { creditosDeLaReserva, productIdsDeLaReserva, productosPagadosConPaquete } from '../reservation/loYaPagadoDeLaReserva'
import type { StampConfigView } from './stampLedger.service'

export type LlegadaNoSella = 'NOT_ARRIVED' | 'PASS_BOOKING' | 'NOT_PACKAGE' | 'NOT_QUALIFYING'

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

/**
 * Partes EARN de la llegada sin REVERSAL de su misma parte (de cualquier cliente: una llegada da un sello). Exacta sin importar cuántas
 * veces se deshizo y se volvió a marcar (código r1 #4): el `NOT EXISTS` sólo deja las vivas, así que el `LIMIT` nunca separa un sello
 * de su reversa. Vivas hay a lo más una (`ALREADY_STAMPED` frena la segunda); el `LIMIT` sólo acota.
 */
export async function partesVivasDeLaLlegada(
  db: Prisma.TransactionClient,
  a: { venueId: string; reservationId: string },
): Promise<Array<{ part: number; stampCardId: string }>> {
  return db.$queryRaw<Array<{ part: number; stampCardId: string }>>`
    SELECT e.part, e."stampCardId"
      FROM "StampEvent" e
     WHERE e."venueId" = ${a.venueId} AND e."reservationId" = ${a.reservationId} AND e.type = 'EARN'
       AND NOT EXISTS (
             SELECT 1 FROM "StampEvent" r
              WHERE r."venueId" = e."venueId" AND r."reservationId" = e."reservationId" AND r.type = 'REVERSAL' AND r.part = e.part)
     ORDER BY e.part DESC
     LIMIT 20`
}
