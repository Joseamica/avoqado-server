/**
 * Integración (base REAL desechable) — hz:cf6cbc51:D5: en «Movimientos» del panel, lo que se movió de un saldo para varias clases dice qué
 * clase o cita pagó y cuándo es. El canje, su devolución y el canje a mano son los de verdad.
 */
import cuid from 'cuid'
import prisma from '@/utils/prismaClient'
import { getTransactionHistory, redeemItemManually } from '@/services/dashboard/creditPack.dashboard.service'
import { refundCreditsForReservation } from '@/services/dashboard/creditPack.public.service'
import { redeemCreditsForReservation } from '@/services/reservation/creditRedemption.service'
import { sembrarEstudio } from './sembrarPaqueteEnTotal'

const H = 3_600_000
const HORA = new Date(Date.now() + 48 * H)

describe('D5 · Movimientos dice qué clase pagó (integración, base real)', () => {
  let estudio: Awaited<ReturnType<typeof sembrarEstudio>>
  beforeEach(async () => {
    estudio = await sembrarEstudio('movimientos')
  })
  afterEach(() => estudio.limpiar())

  /** Una reserva de Ana a la HORA, pagada con esos saldos: un crédito de cada uno. Con `classSessionId` es su lugar en esa clase. */
  async function pagada(balanceIds: string[], productIds: string[], classSessionId?: string) {
    const venueId = estudio.venue.id
    const customerId = estudio.ana.id
    const endsAt = new Date(HORA.getTime() + H)
    const cuando = { startsAt: HORA, endsAt, blockedEndsAt: endsAt, duration: 60 }
    const que = classSessionId ? { classSessionId, productId: productIds[0] } : { productId: productIds[0], productIds }
    const { id, confirmationCode } = await prisma.reservation.create({
      data: { venueId, customerId, guestName: 'Ana', confirmationCode: cuid(), status: 'CONFIRMED', ...cuando, ...que },
    })
    await prisma.$transaction(tx =>
      redeemCreditsForReservation(tx, {
        venueId,
        reservationId: id,
        confirmationCode,
        balanceIds,
        creditsPerBalance: 1,
        customerId,
        expectedProductIds: productIds,
      }),
    )
    return id
  }

  /** Lo que lee el panel, del más nuevo al más viejo. */
  const movimientos = async () => (await getTransactionHistory(estudio.venue.id, {})).transactions

  it('Yin reservada y luego cancelada: los dos dicen «Yin», a la hora que hoy tiene la clase', async () => {
    const { hatha, yin } = estudio.clases
    const { balanceId } = await estudio.saldo({ cubre: [hatha, yin], cantidad: 8 })
    const classSessionId = await estudio.clase(yin)
    const reservationId = await pagada([balanceId], [yin], classSessionId)
    const policy = { creditRefundMode: 'ALWAYS', creditFreeRefundHoursBefore: 12, creditLateRefundPercent: 0 } as const
    await refundCreditsForReservation({ venueId: estudio.venue.id, reservationId, startsAt: HORA, policy })
    // El estudio mueve la clase: una reserva cancelada conserva su hora de antes, así que la vigente es la de la clase.
    const startsAt = new Date(HORA.getTime() + 3 * H)
    await prisma.classSession.update({ where: { id: classSessionId }, data: { startsAt, endsAt: new Date(startsAt.getTime() + H) } })

    const usedFor = { name: 'Yin', startsAt: startsAt.toISOString() }
    expect(await movimientos()).toMatchObject([
      { type: 'REFUND', usedFor },
      { type: 'REDEEM', usedFor },
    ])
  })

  it('cita de masaje y facial: «Facial y Masaje» a la hora de la cita, aunque el facial ya se haya archivado', async () => {
    const { masaje, facial } = estudio.servicios
    const { balanceId } = await estudio.saldo({ cubre: [masaje, facial], cantidad: 8 })
    await pagada([balanceId, balanceId], [masaje, facial])
    await prisma.product.update({ where: { id: facial }, data: { active: false, deletedAt: new Date() } })

    const usedFor = { name: 'Facial y Masaje', startsAt: HORA.toISOString() }
    expect(await movimientos()).toMatchObject([{ usedFor }, { usedFor }])
  })

  it('cita de masaje y facial con un saldo que no cubre el facial: sólo «Masaje»', async () => {
    const { masaje, facial } = estudio.servicios
    const { balanceId } = await estudio.saldo({ cubre: [estudio.clases.hatha, masaje], cantidad: 8 })
    await pagada([balanceId], [masaje, facial])

    expect(await movimientos()).toMatchObject([{ usedFor: { name: 'Masaje', startsAt: HORA.toISOString() } }])
  })

  it('le cambiaron el servicio a la cita por uno que ese saldo no cubre: no dice ninguno, como un canje a mano', async () => {
    const { masaje, facial } = estudio.servicios
    const { balanceId } = await estudio.saldo({ cubre: [estudio.clases.hatha, masaje], cantidad: 8 })
    const id = await pagada([balanceId], [masaje])
    await prisma.reservation.update({ where: { id }, data: { productId: facial, productIds: [facial] } })

    const [canje] = await movimientos()
    expect(canje).not.toHaveProperty('usedFor')
    expect(canje.creditItemBalance.product.name).toBe('Hatha o Masaje')
  })

  it('la clase ya no existe: su nombre, a la hora de la reserva', async () => {
    const { hatha, yin } = estudio.clases
    const { balanceId } = await estudio.saldo({ cubre: [hatha, yin], cantidad: 8 })
    const classSessionId = await estudio.clase(yin)
    await pagada([balanceId], [yin], classSessionId)
    await prisma.classSession.delete({ where: { id: classSessionId } })

    expect(await movimientos()).toMatchObject([{ usedFor: { name: 'Yin', startsAt: HORA.toISOString() } }])
  })

  it('canje a mano: no dice cuál, y queda el nombre junto del saldo', async () => {
    const { hatha, yin } = estudio.clases
    const { balanceId } = await estudio.saldo({ cubre: [yin, hatha], cantidad: 8 })
    await redeemItemManually(estudio.venue.id, balanceId, estudio.staffVenueId)

    const [aMano] = await movimientos()
    expect(aMano).not.toHaveProperty('usedFor')
    expect(aMano.creditItemBalance.product).toEqual({ id: yin, name: 'Hatha o Yin' })
  })

  it('un saldo de una sola clase sale idéntico a hoy, aunque haya pagado la misma cita que uno para varias', async () => {
    const { masaje, facial } = estudio.servicios
    const varias = await estudio.saldo({ cubre: [masaje, estudio.clases.hatha], cantidad: 8 })
    const una = await estudio.saldo({ cubre: [facial], cantidad: 8 })
    await pagada([varias.balanceId, una.balanceId], [masaje, facial])

    const todos = await movimientos()
    const de = (balanceId: string) => todos.find(m => m.creditItemBalanceId === balanceId)
    expect(de(varias.balanceId)).toHaveProperty('usedFor.name', 'Masaje') // el facial lo pagó el otro
    // La consulta de antes de esta función, tal cual.
    const comoHoy = await prisma.creditTransaction.findFirst({
      where: { creditItemBalanceId: una.balanceId },
      include: {
        customer: { select: { id: true, firstName: true, lastName: true, email: true, phone: true } },
        creditItemBalance: { include: { product: { select: { id: true, name: true } } } },
        creditPackPurchase: { select: { creditPack: { select: { name: true } } } },
        createdBy: { select: { staff: { select: { firstName: true, lastName: true } } } },
      },
    })
    expect(JSON.stringify(de(una.balanceId))).toBe(JSON.stringify(comoHoy))
  })
})
