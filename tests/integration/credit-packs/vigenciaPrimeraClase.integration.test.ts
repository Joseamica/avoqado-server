/**
 * Integración (base REAL) — vigencia del paquete desde la primera clase (hz:79185340:D6, tarea 1).
 *
 * Los movimientos se siembran a mano y se llama directo a `recalcularVigencia`: aquí se prueba la REGLA (qué uso cuenta y desde qué
 * hora), no los caminos que la llaman (eso es de la tarea 2). Zona del negocio: Ciudad de México; 30 días.
 */
process.env.NODE_ENV = process.env.NODE_ENV || 'test'

import '../../__helpers__/integration-setup'

import { Prisma, CreditPurchaseStatus, CreditTransactionType, ReservationStatus } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { recalcularVigencia, recalcularVigenciaDeReservas } from '@/services/credits/vigenciaDesdePrimeraClase'

const RUN = Date.now()
const H = 3_600_000
const ENE10 = new Date('2027-01-10T15:00:00Z')
const ENE15 = new Date('2027-01-15T15:00:00Z')
const ENE20 = new Date('2027-01-20T15:00:00Z')
/** Fin del día (Ciudad de México) que cae 30 días después del 15-ene: sirve todo el 14-feb. */
const FIN_14_FEB = '2027-02-15T05:59:59.999Z'
const FIN_9_FEB = '2027-02-10T05:59:59.999Z'

describe('hz:79185340:D6 · recalcularVigencia (base real)', () => {
  let orgId: string | undefined
  let venueId: string | undefined
  let yoga: string
  let ana: string
  let pack: string
  let n = 0

  beforeAll(async () => {
    const org = await prisma.organization.create({
      data: { name: 'ITEST Vigencia Org', email: `itest-vigencia-${RUN}@test.com`, phone: '5550000000' },
    })
    orgId = org.id
    venueId = (
      await prisma.venue.create({
        data: {
          name: 'ITEST Vigencia',
          slug: `itest-vigencia-${RUN}`,
          organizationId: org.id,
          address: 'X',
          city: 'X',
          state: 'X',
          country: 'MX',
          zipCode: '00000',
          timezone: 'America/Mexico_City',
          status: 'TRIAL' as any,
        },
        select: { id: true },
      })
    ).id
    const category = await prisma.menuCategory.create({ data: { venueId, name: 'Clases', slug: `clases-vigencia-${RUN}` } })
    yoga = (
      await prisma.product.create({
        data: { venueId, sku: `VIG-Yoga-${RUN}`, name: 'Yoga', type: 'CLASS', categoryId: category.id, price: new Prisma.Decimal(200) },
        select: { id: true },
      })
    ).id
    ana = (await prisma.customer.create({ data: { venueId, email: `ana-vigencia-${RUN}@test.com`, firstName: 'Ana', active: true } })).id
    pack = (await prisma.creditPack.create({ data: { venueId, name: 'Pack', price: new Prisma.Decimal(1000) } })).id
  })

  afterAll(async () => {
    const step = (fn: () => Promise<unknown>) => fn().catch(() => {})
    if (venueId) {
      const where = { venueId }
      await step(() => prisma.creditTransaction.deleteMany({ where }))
      await step(() => prisma.creditItemBalance.deleteMany({ where: { creditPackPurchase: where } }))
      await step(() => prisma.creditPackPurchase.deleteMany({ where }))
      await step(() => prisma.creditPack.deleteMany({ where }))
      await step(() => prisma.reservation.deleteMany({ where }))
      await step(() => prisma.classSession.deleteMany({ where }))
      await step(() => prisma.product.deleteMany({ where }))
      await step(() => prisma.menuCategory.deleteMany({ where }))
      await step(() => prisma.customer.deleteMany({ where }))
      await step(() => prisma.venue.deleteMany({ where: { id: venueId } }))
    }
    if (orgId) await step(() => prisma.organization.deleteMany({ where: { id: orgId } }))
  })

  /** Una compra de Ana con un solo saldo. `dias` null = compra normal. */
  const compra = async (opts: { dias?: number | null; expiresAt?: Date | null; status?: CreditPurchaseStatus } = {}) => {
    const c = await prisma.creditPackPurchase.create({
      data: {
        venueId: venueId!,
        customerId: ana,
        creditPackId: pack,
        amountPaid: new Prisma.Decimal(1000),
        daysFromFirstClass: opts.dias === undefined ? 30 : opts.dias,
        expiresAt: opts.expiresAt ?? null,
        status: opts.status ?? CreditPurchaseStatus.ACTIVE,
        itemBalances: { create: [{ productId: yoga, originalQuantity: 10, remainingQuantity: 10 }] },
      },
      select: { id: true, itemBalances: { select: { id: true } } },
    })
    return { id: c.id, balanceId: c.itemBalances[0].id }
  }
  const clase = async (startsAt: Date) =>
    (
      await prisma.classSession.create({
        data: { venueId: venueId!, productId: yoga, startsAt, endsAt: new Date(startsAt.getTime() + H), duration: 60, capacity: 10 },
        select: { id: true },
      })
    ).id
  const reserva = async (
    startsAt: Date,
    opts: {
      classSessionId?: string
      status?: ReservationStatus
      cancelledAt?: Date
      cancellationReason?: string
      changedToReservationId?: string
    } = {},
  ) => {
    n += 1
    const endsAt = new Date(startsAt.getTime() + H)
    return (
      await prisma.reservation.create({
        data: {
          venueId: venueId!,
          confirmationCode: `VIG-${RUN}-${n}`,
          startsAt,
          endsAt,
          blockedEndsAt: endsAt,
          duration: 60,
          status: opts.status ?? 'CONFIRMED',
          customerId: ana,
          productId: yoga,
          classSessionId: opts.classSessionId,
          cancelledAt: opts.cancelledAt,
          cancellationReason: opts.cancellationReason,
          changedToReservationId: opts.changedToReservationId,
        },
        select: { id: true },
      })
    ).id
  }
  const mov = (
    c: { id: string; balanceId: string },
    type: CreditTransactionType,
    quantity: number,
    opts: { reservationId?: string; createdAt?: Date } = {},
  ) =>
    prisma.creditTransaction.create({
      data: {
        venueId: venueId!,
        customerId: ana,
        creditPackPurchaseId: c.id,
        creditItemBalanceId: c.balanceId,
        type,
        quantity,
        reservationId: opts.reservationId,
        createdAt: opts.createdAt,
      },
    })
  /** Reserva de una clase con su canje de 1. */
  const canjeEnClase = async (c: { id: string; balanceId: string }, startsAt: Date, opts: Parameters<typeof reserva>[1] = {}) => {
    const reservationId = await reserva(startsAt, { classSessionId: await clase(startsAt), ...opts })
    await mov(c, 'REDEEM', -1, { reservationId })
    return reservationId
  }
  const recalcular = (ids: string[]) => prisma.$transaction(tx => recalcularVigencia(tx, ids))
  const leer = (id: string) => prisma.creditPackPurchase.findUniqueOrThrow({ where: { id }, select: { expiresAt: true, updatedAt: true } })
  const vence = async (c: { id: string }) => {
    const mapa = await recalcular([c.id])
    const guardado = (await leer(c.id)).expiresAt
    expect(mapa.get(c.id) ?? null).toEqual(guardado)
    return guardado?.toISOString() ?? null
  }

  describe('la primera clase reservada fija el vencimiento', () => {
    it('sin movimientos → sin estrenar; el 15-ene → fin del 14-feb; otra el 10-ene → fin del 9-feb', async () => {
      const c = await compra()
      expect(await vence(c)).toBeNull()
      await canjeEnClase(c, ENE15)
      expect(await vence(c)).toBe(FIN_14_FEB)
      await canjeEnClase(c, ENE10)
      expect(await vence(c)).toBe(FIN_9_FEB)
    })

    it('escribe siempre, aunque la fecha no cambie', async () => {
      const c = await compra()
      await canjeEnClase(c, ENE15)
      await recalcular([c.id])
      const antes = await leer(c.id)
      await recalcular([c.id])
      const despues = await leer(c.id)
      expect(despues.expiresAt).toEqual(antes.expiresAt)
      expect(despues.updatedAt.getTime()).toBeGreaterThan(antes.updatedAt.getTime())
    })

    it('varias compras en una llamada, cada una con lo suyo', async () => {
      const a = await compra()
      const b = await compra()
      await canjeEnClase(a, ENE15)
      const mapa = await recalcular([a.id, b.id])
      expect(mapa.get(a.id)?.toISOString()).toBe(FIN_14_FEB)
      expect(mapa.has(b.id)).toBe(true)
      expect(mapa.get(b.id)).toBeNull()
    })
  })

  describe('qué uso está vivo', () => {
    it('REDEEM -1 y REFUND +1 → no cuenta', async () => {
      const c = await compra()
      const r = await canjeEnClase(c, ENE15)
      await mov(c, 'REFUND', 1, { reservationId: r })
      expect(await vence(c)).toBeNull()
    })

    it('REDEEM -3 y REFUND +1 (devolución parcial) → cuenta', async () => {
      const c = await compra()
      const r = await reserva(ENE15, { classSessionId: await clase(ENE15) })
      await mov(c, 'REDEEM', -3, { reservationId: r })
      await mov(c, 'REFUND', 1, { reservationId: r })
      expect(await vence(c)).toBe(FIN_14_FEB)
    })

    it('«No llegó» sin devolución → cuenta', async () => {
      const c = await compra()
      await canjeEnClase(c, ENE15, { status: 'NO_SHOW' })
      expect(await vence(c)).toBe(FIN_14_FEB)
    })

    it('canje a mano (sin reserva) → cuenta con su createdAt', async () => {
      const c = await compra()
      await mov(c, 'REDEEM', -1, { createdAt: ENE15 })
      expect(await vence(c)).toBe(FIN_14_FEB)
    })

    it('ADJUST y PURCHASE → no cuentan', async () => {
      const c = await compra()
      await mov(c, 'PURCHASE', 10, { createdAt: ENE10 })
      await mov(c, 'ADJUST', -1, { createdAt: ENE15 })
      expect(await vence(c)).toBeNull()
    })
  })

  describe('la hora del uso', () => {
    it.each(['CONFIRMED', 'NO_SHOW', 'COMPLETED'] as const)('reserva %s con la clase en otra hora → la de la clase', async status => {
      const c = await compra()
      const r = await reserva(ENE20, { classSessionId: await clase(ENE15), status })
      await mov(c, 'REDEEM', -1, { reservationId: r })
      expect(await vence(c)).toBe(FIN_14_FEB)
    })

    it('cita sin clase → la de la reserva', async () => {
      const c = await compra()
      const r = await reserva(ENE15)
      await mov(c, 'REDEEM', -1, { reservationId: r })
      expect(await vence(c)).toBe(FIN_14_FEB)
    })
  })

  describe('cambiar de clase', () => {
    const cambiada = async (cancelledAt: Date, opts: { conLiga: boolean; motivo?: string }) => {
      const c = await compra()
      const nueva = opts.conLiga ? await reserva(ENE20, { classSessionId: await clase(ENE20) }) : undefined
      const r = await canjeEnClase(c, ENE15, {
        status: 'CANCELLED',
        cancelledAt,
        changedToReservationId: nueva,
        cancellationReason: opts.motivo,
      })
      await mov(c, 'REFUND', 1, { reservationId: r })
      return c
    }

    it('con liga y cancelada después de empezar la clase, crédito devuelto → cuenta', async () => {
      const c = await cambiada(new Date(ENE15.getTime() + H), { conLiga: true })
      expect(await vence(c)).toBe(FIN_14_FEB)
    })

    it('con liga y cancelada antes de empezar → no cuenta', async () => {
      const c = await cambiada(new Date(ENE15.getTime() - 24 * H), { conLiga: true })
      expect(await vence(c)).toBeNull()
    })

    it('«Cambio a otra clase» escrito a mano, sin liga, después de empezar → no cuenta', async () => {
      const c = await cambiada(new Date(ENE15.getTime() + H), { conLiga: false, motivo: 'Cambio a otra clase' })
      expect(await vence(c)).toBeNull()
    })
  })

  describe('lo que no se toca', () => {
    it('compra normal → expiresAt y updatedAt intactos, y no sale en el mapa', async () => {
      const expiresAt = new Date('2027-03-01T05:59:59.999Z')
      const c = await compra({ dias: null, expiresAt })
      await canjeEnClase(c, ENE15)
      const antes = await leer(c.id)
      const mapa = await recalcular([c.id])
      expect(mapa.size).toBe(0)
      expect(await leer(c.id)).toEqual(antes)
      expect(antes.expiresAt).toEqual(expiresAt)
    })

    it('compra REFUNDED → intacta', async () => {
      const c = await compra({ status: CreditPurchaseStatus.REFUNDED })
      await canjeEnClase(c, ENE15)
      const antes = await leer(c.id)
      const mapa = await recalcular([c.id])
      expect(mapa.size).toBe(0)
      expect(await leer(c.id)).toEqual(antes)
      expect(antes.expiresAt).toBeNull()
    })

    it('sin compras → mapa vacío', async () => {
      expect((await recalcular([])).size).toBe(0)
    })
  })

  it('recalcularVigenciaDeReservas recalcula las compras de esas reservas', async () => {
    const c = await compra()
    const r = await canjeEnClase(c, ENE15)
    expect((await leer(c.id)).expiresAt).toBeNull()
    await prisma.$transaction(tx => recalcularVigenciaDeReservas(tx, { id: r }))
    expect((await leer(c.id)).expiresAt?.toISOString()).toBe(FIN_14_FEB)
  })
})
