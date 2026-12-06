/**
 * Integración (base REAL) — hz:cf6cbc51:D2, Codex r3 #1. La página da de alta la cita y canjea los créditos en DOS
 * transacciones. Si la RECEPCIÓN guarda otro número de personas justo mientras el canje tiene tomada la reserva, la edición
 * espera el candado y, al recibirlo, tiene que VER el canje recién terminado y frenarse (antes leía su foto vieja, sin canje,
 * y la cita quedaba con 3 personas y 2 créditos).
 */
process.env.NODE_ENV = process.env.NODE_ENV || 'test'

import '../../__helpers__/integration-setup'

jest.mock('@/services/email.service', () => ({
  __esModule: true,
  default: new Proxy({}, { get: () => jest.fn(async () => true) }),
}))
jest.mock('@/communication/rabbitmq/gcal-push-consumer', () => ({
  __esModule: true,
  publishPushNotification: jest.fn().mockResolvedValue(undefined),
}))

import { Prisma, PrismaClient, CreditPurchaseStatus } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { updateReservation } from '@/services/dashboard/reservation.dashboard.service'
import { redeemCreditsWithCompensation } from '@/controllers/public/reservation.public.controller'

const RUN = `${process.pid}-${Date.now()}`
const H = 3_600_000
const inspector = new PrismaClient()
const canjeador = new PrismaClient()

async function esperarBloqueadoPor(pid: number): Promise<void> {
  const limite = Date.now() + 10_000
  while (Date.now() < limite) {
    const [fila] = await inspector.$queryRaw<Array<{ n: bigint }>>`
      SELECT COUNT(*)::bigint AS n FROM pg_stat_activity WHERE ${pid} = ANY(pg_blocking_pids(pid))`
    if (Number(fila.n) >= 1) return
    await new Promise(r => setTimeout(r, 10))
  }
  throw new Error('la edición nunca esperó el candado de la reserva')
}

describe('D2 · editar personas mientras el canje tiene la reserva (base real)', () => {
  let orgId: string | undefined
  let venueId: string | undefined
  let reservationId: string
  let customerId: string
  let purchaseId: string
  let balanceId: string
  let servicioId: string

  beforeAll(async () => {
    orgId = (await prisma.organization.create({ data: { name: 'ITEST D2', email: `itest-d2-${RUN}@test.com`, phone: '5550000000' } })).id
    venueId = (
      await prisma.venue.create({ data: { organizationId: orgId, name: `itest-d2-${RUN}`, slug: `itest-d2-${RUN}`, timezone: 'UTC' } })
    ).id
    const category = await prisma.menuCategory.create({ data: { venueId, name: 'Citas', slug: `citas-d2-${RUN}` } })
    const servicio = await prisma.product.create({
      data: {
        venueId,
        categoryId: category.id,
        sku: `D2-${RUN}`,
        name: 'Masaje',
        type: 'APPOINTMENTS_SERVICE',
        price: new Prisma.Decimal(0),
      },
    })
    servicioId = servicio.id
    customerId = (await prisma.customer.create({ data: { venueId, email: `d2-${RUN}@test.com`, firstName: 'Ana', active: true } })).id
    const pack = await prisma.creditPack.create({ data: { venueId, name: 'Paquete de 5', price: new Prisma.Decimal(1000) } })
    const compra = await prisma.creditPackPurchase.create({
      data: {
        venueId,
        customerId,
        creditPackId: pack.id,
        amountPaid: new Prisma.Decimal(1000),
        expiresAt: new Date(Date.now() + 30 * 24 * H),
        status: CreditPurchaseStatus.ACTIVE,
        itemBalances: { create: [{ productId: servicio.id, originalQuantity: 5, remainingQuantity: 5 }] },
      },
      select: { id: true, itemBalances: { select: { id: true } } },
    })
    purchaseId = compra.id
    balanceId = compra.itemBalances[0].id
    const startsAt = new Date(Date.now() + 48 * H)
    reservationId = (
      await prisma.reservation.create({
        data: {
          venueId,
          confirmationCode: `D2-${RUN}`,
          startsAt,
          endsAt: new Date(startsAt.getTime() + H),
          blockedEndsAt: new Date(startsAt.getTime() + H),
          duration: 60,
          status: 'CONFIRMED',
          partySize: 2,
          customerId,
        },
      })
    ).id
  })

  afterAll(async () => {
    const paso = (fn: () => Promise<unknown>) => fn().catch(() => {})
    if (venueId) {
      const v = venueId
      await paso(() => prisma.creditTransaction.deleteMany({ where: { venueId: v } }))
      await paso(() => prisma.creditItemBalance.deleteMany({ where: { creditPackPurchase: { venueId: v } } }))
      await paso(() => prisma.creditPackPurchase.deleteMany({ where: { venueId: v } }))
      await paso(() => prisma.creditPack.deleteMany({ where: { venueId: v } }))
      await paso(() => prisma.calendarSyncOutbox.deleteMany({ where: { venueId: v } }))
      await paso(() => prisma.reservation.deleteMany({ where: { venueId: v } }))
      await paso(() => prisma.product.deleteMany({ where: { venueId: v } }))
      await paso(() => prisma.menuCategory.deleteMany({ where: { venueId: v } }))
      await paso(() => prisma.customer.deleteMany({ where: { venueId: v } }))
      await paso(() => prisma.activityLog.deleteMany({ where: { venueId: v } }))
      await paso(() => prisma.venue.deleteMany({ where: { id: v } }))
    }
    if (orgId) await paso(() => prisma.organization.deleteMany({ where: { id: orgId } }))
    await Promise.allSettled([inspector.$disconnect(), canjeador.$disconnect()])
  })

  it('el canje termina mientras la edición espera el candado → la edición lo ve y se frena', async () => {
    let pid = 0
    let soltar!: () => void
    const permiso = new Promise<void>(r => (soltar = r))
    let listo!: () => void
    const tomado = new Promise<void>(r => (listo = r))

    // El canje de la página: toma la reserva (FOR UPDATE, como creditRedemption) y escribe −2, sin tocar la fila de la reserva.
    const canje = canjeador.$transaction(
      async tx => {
        pid = (await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`)[0].pid
        await tx.$queryRaw`SELECT id FROM "Reservation" WHERE id = ${reservationId} FOR UPDATE`
        await tx.creditTransaction.create({
          data: {
            venueId: venueId!,
            customerId,
            creditPackPurchaseId: purchaseId,
            creditItemBalanceId: balanceId,
            type: 'REDEEM',
            quantity: -2,
            reservationId,
          },
        })
        listo()
        await permiso
      },
      { timeout: 20_000 },
    )
    await tomado

    // RECEPCIÓN guarda 3 personas mientras el canje sigue abierto.
    const edicion = updateReservation(venueId!, reservationId, { partySize: 3 }, { writeOrigin: 'DASHBOARD' }, 'itest-d2-staff').catch(
      e => e,
    )
    await esperarBloqueadoPor(pid)
    soltar()
    await canje

    const err = await edicion
    // Sin el arreglo, la edición se guardaba: `err` era la reserva actualizada (partySize 3), sin código de error.
    expect({ code: err?.code, partySize: err?.partySize, message: err?.message }).toEqual(
      expect.objectContaining({ code: 'CREDIT_PACK_PARTY_SIZE_LOCKED', message: expect.stringContaining('se pagó con 2 créditos') }),
    )
    const fila = await prisma.reservation.findUniqueOrThrow({ where: { id: reservationId }, select: { partySize: true } })
    expect(fila.partySize).toBe(2)
  })

  it('la edición ganó el candado ANTES del canje (la reserva ya dice 3) → el canje no cobra y la reserva se cancela', async () => {
    const startsAt = new Date(Date.now() + 72 * H)
    const reserva = await prisma.reservation.create({
      data: {
        venueId: venueId!,
        confirmationCode: `D2B-${RUN}`,
        startsAt,
        endsAt: new Date(startsAt.getTime() + H),
        blockedEndsAt: new Date(startsAt.getTime() + H),
        duration: 60,
        status: 'CONFIRMED',
        partySize: 3,
        customerId,
      },
    })
    const antes = await prisma.creditItemBalance.findUniqueOrThrow({ where: { id: balanceId }, select: { remainingQuantity: true } })

    // La página pidió la cita para 2 y canjea 2.
    const err = await redeemCreditsWithCompensation({
      venueId: venueId!,
      reservationId: reserva.id,
      confirmationCode: reserva.confirmationCode,
      balanceIds: [balanceId],
      creditsPerBalance: 2,
      customerId,
      expectedProductIds: [servicioId],
    }).catch(e => e)

    expect(err?.code).toBe('RESERVATION_PARTY_SIZE_CHANGED')
    const despues = await prisma.creditItemBalance.findUniqueOrThrow({ where: { id: balanceId }, select: { remainingQuantity: true } })
    expect(despues.remainingQuantity).toBe(antes.remainingQuantity)
    expect(await prisma.creditTransaction.count({ where: { reservationId: reserva.id } })).toBe(0)
    const fila = await prisma.reservation.findUniqueOrThrow({ where: { id: reserva.id }, select: { status: true } })
    expect(fila.status).toBe('CANCELLED')
  })
})
