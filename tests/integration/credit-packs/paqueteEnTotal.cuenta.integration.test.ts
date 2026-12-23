/**
 * Integración (base REAL desechable) — hz:cf6cbc51:D5: la cuenta que se abre al llegar no vuelve a cobrar lo que pagó un saldo para varias
 * clases, y la llegada sella por la clase a la que fue. El canje y la llegada son los de verdad, como en `check-in-ya-pagado`.
 */
import cuid from 'cuid'
import prisma from '@/utils/prismaClient'
import { checkInReservationAndOpenOrder } from '@/services/reservation/checkIn.service'
import { redeemCreditsForReservation } from '@/services/reservation/creditRedemption.service'
import { llegadaDaElSello } from '@/services/wallet/llegadaDaElSello'
import { sembrarEstudio } from './sembrarPaqueteEnTotal'

const H = 3_600_000
const PAGADA = 'Pagada con paquete'

describe('D5 · la llegada no cobra lo que ya pagó el total (integración, base real)', () => {
  let estudio: Awaited<ReturnType<typeof sembrarEstudio>>
  beforeEach(async () => {
    estudio = await sembrarEstudio('cuenta')
  })
  afterEach(() => estudio.limpiar())

  /** Una reserva de Ana para dentro de una hora, pagada con un saldo para todas esas clases: un crédito por servicio. */
  async function pagada(productIds: string[], cubre: string[]) {
    const venueId = estudio.venue.id
    const customerId = estudio.ana.id
    const { balanceId } = await estudio.saldo({ cubre, cantidad: 8 })
    const startsAt = new Date(Date.now() + H)
    const endsAt = new Date(startsAt.getTime() + H)
    const cita = { startsAt, endsAt, blockedEndsAt: endsAt, duration: 60, productId: productIds[0], productIds }
    const { id, confirmationCode } = await prisma.reservation.create({
      data: { venueId, customerId, guestName: 'Ana', confirmationCode: cuid(), status: 'CONFIRMED', ...cita },
    })
    await prisma.$transaction(tx =>
      redeemCreditsForReservation(tx, {
        venueId,
        reservationId: id,
        confirmationCode,
        balanceIds: productIds.map(() => balanceId),
        creditsPerBalance: 1,
        customerId,
        expectedProductIds: productIds,
      }),
    )
    return id
  }

  /** Recepción marca la llegada. De cada renglón de su cuenta: servicio, lugares, precio y nota. */
  async function llega(reservationId: string) {
    const actor = { type: 'HUMAN', staffId: estudio.staffId } as const
    const { orderId } = await checkInReservationAndOpenOrder({
      reservationId,
      venueId: estudio.venue.id,
      actor,
      source: 'DASHBOARD',
      now: new Date(),
    })
    const { total, items } = await prisma.order.findUniqueOrThrow({
      where: { id: orderId! },
      include: { items: { orderBy: { sequence: 'asc' } } },
    })
    return { total: Number(total), renglones: items.map(i => [i.productId, i.quantity, Number(i.unitPrice), i.notes]) }
  }

  it.each([
    ['sigue igual', {}],
    ['se apagó después de reservar', { allowCreditRedemption: false }],
    ['se archivó después de reservar', { active: false, deletedAt: new Date() }],
  ])('Yin pagada con el saldo de Hatha: cuenta de $0 con «Pagada con paquete» (%s)', async (_caso, despues) => {
    const { hatha, yin } = estudio.clases
    const id = await pagada([yin], [hatha, yin])
    await prisma.product.update({ where: { id: yin }, data: despues })
    expect(await llega(id)).toEqual({ total: 0, renglones: [[yin, 1, 0, PAGADA]] })
  })

  it('cita de masaje y facial que pasa de 1 a 2 personas: pagados los de la primera, por cobrar los de la segunda', async () => {
    const { masaje, facial } = estudio.servicios
    await prisma.product.update({ where: { id: masaje }, data: { price: 500 } }) // para que el total diga cuál se cobró
    const id = await pagada([masaje, facial], [masaje, facial])
    // Hoy el panel frena este cambio en una reserva pagada con créditos: así quedaron las de antes.
    await prisma.reservation.update({ where: { id }, data: { partySize: 2 } })
    expect(await llega(id)).toEqual({
      total: 700,
      renglones: [
        [masaje, 1, 0, PAGADA],
        [masaje, 1, 500, null],
        [facial, 1, 0, PAGADA],
        [facial, 1, 200, null],
      ],
    })
  })

  it('la llegada da el sello de Yin, no el de Hatha', async () => {
    const { hatha, yin } = estudio.clases
    const reservationId = await pagada([yin], [hatha, yin])
    await llega(reservationId)
    const sella = (clase: string) =>
      llegadaDaElSello(prisma, {
        venueId: estudio.venue.id,
        reservationId,
        config: { stampEarnProductIds: [clase], stampEarnCategoryIds: [], stampEarnCategoryProductIds: [] },
      })
    expect(await sella(yin)).toEqual({ da: true })
    expect(await sella(hatha)).toEqual({ da: false, motivo: 'NOT_QUALIFYING' })
  })
})
