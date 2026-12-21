/**
 * Tarjeta de sellos, fase 3 (hz:ca384958:D4), tarea S3: `sellarLlegada` contra Postgres real.
 *
 * La llegada a una clase pagada con paquete, marcada (`stampEligibleAt`), la procesa el barrido: decide, sella y cierra
 * (`stampProcessedAt`) en UNA transacción. Es una cola que nunca hace esperar a nadie: la reserva con `SKIP LOCKED` y por su
 * generación (`stampGeneration`, que suben los escritores de la llegada: código r3 #2), el cliente con `pg_try_advisory_xact_lock`,
 * y topes de 1 s para todo lo demás (candado, sentencia, la tx y la inactividad: código r3 #1).
 */
import '../../__helpers__/integration-setup'
import prisma from '@/utils/prismaClient'
import { Prisma, StampEventType } from '@prisma/client'
import { Client } from 'pg'

jest.mock('@/services/wallet/notifyPassUpdated.service', () => ({ notifyCustomerPassUpdated: jest.fn() }))
jest.mock('@/services/wallet/firstStampEmail.service', () => ({ sendFirstStampEmailIfDue: jest.fn() }))

import { barrerLlegadasConSello, ESPERA_TRAS_FALLA_MS, sellarLlegada, type MotivoDeLlegada } from '@/services/wallet/selloDeLlegada.service'
import { partesVivasDeLaLlegada } from '@/services/wallet/llegadaDaElSello'
import { redeemCreditsForReservation } from '@/services/reservation/creditRedemption.service'
import { grantStamp, PRESUPUESTO_DEL_SELLO } from '@/services/wallet/stampLedger.service'
import { sendFirstStampEmailIfDue } from '@/services/wallet/firstStampEmail.service'
import { notifyCustomerPassUpdated } from '@/services/wallet/notifyPassUpdated.service'
import { redeemStampReward, refundStampRewardForOrderDiscount } from '@/services/wallet/redeemStampReward.service'
import { topeDelDiaAlcanzado } from '@/services/shared/loyaltyOnLateCustomer'
import { undoNoShow } from '@/services/reservation/undoNoShow.service'
import { checkInReservation, undoCheckIn, undoCheckInConSello } from '@/services/reservation/checkIn.service'
import { withDeadlockRetry } from '@/utils/serializableRetry'
import { ConflictError } from '@/errors/AppError'
import { aTiempo, aparcarLaSiguienteTransaccion, esperarBloqueado } from '@tests/__helpers__/candadosDePostgres'

const TZ = 'America/Mexico_City'
/** 3-dic-2026 a las 10:00 en el negocio (UTC−6). */
const HOY = new Date('2026-12-03T16:00:00Z')
const AYER = new Date('2026-12-02T16:00:00Z')
/** 3-dic 23:50 y 4-dic 00:10 en el negocio: días distintos. */
const NOCHE_2350 = new Date('2026-12-04T05:50:00Z')
const MADRUGADA_0010 = new Date('2026-12-04T06:10:00Z')
const MADRUGADA_0005 = new Date('2026-12-04T06:05:00Z')

const sello = `${Date.now()}${Math.random().toString(36).slice(2, 6)}`
let orgId: string | undefined
let venueId: string | undefined
let staffId: string | undefined
let staffVenueId: string | undefined
let yoga: string
let pilates: string
let pack: string
let n = 0

async function cliente(): Promise<string> {
  return (await prisma.customer.create({ data: { venueId: venueId!, firstName: `Llegada ${++n}` } })).id
}

async function programa(o: { tope?: number; meta?: number; lista?: string[]; stampsEnabled?: boolean; premio?: string } = {}) {
  const datos = {
    active: true,
    stampsEnabled: o.stampsEnabled ?? true,
    stampsRequired: o.meta ?? 10,
    maxStampsPerDay: o.tope ?? 0,
    stampEarnProductIds: o.lista ?? [yoga],
    stampEarnCategoryIds: [],
    stampEarnCategoryProductIds: [],
    stampRewardType: 'FREE_PRODUCT' as const,
    stampRewardProductId: o.premio ?? null,
  }
  await prisma.loyaltyConfig.upsert({
    where: { venueId: venueId! },
    create: { venueId: venueId!, stampRewardLabel: 'Una clase gratis', ...datos },
    update: datos,
  })
}

/** Un canje del paquete para la reserva (REDEEM −1), como deja el widget o el kiosco. */
async function canje(customerId: string, reservationId: string, productId = yoga) {
  const compra = await prisma.creditPackPurchase.create({
    data: {
      venueId: venueId!,
      customerId,
      creditPackId: pack,
      amountPaid: new Prisma.Decimal(1000),
      itemBalances: { create: [{ productId, originalQuantity: 5, remainingQuantity: 4 }] },
    },
    select: { id: true, itemBalances: { select: { id: true } } },
  })
  await prisma.creditTransaction.create({
    data: {
      venueId: venueId!,
      customerId,
      creditPackPurchaseId: compra.id,
      creditItemBalanceId: compra.itemBalances[0].id,
      type: 'REDEEM',
      quantity: -1,
      reservationId,
    },
  })
  return compra.id
}

/**
 * El canje REAL del paquete (`redeemCreditsForReservation`, el que reabre la marca), como la cita en línea que canjea en su propia
 * transacción. La compra se crea antes; lo que devuelve corre el canje.
 */
async function prepararCanje(customerId: string, reservationId: string) {
  const compra = await prisma.creditPackPurchase.create({
    data: {
      venueId: venueId!,
      customerId,
      creditPackId: pack,
      amountPaid: new Prisma.Decimal(1000),
      itemBalances: { create: [{ productId: yoga, originalQuantity: 5, remainingQuantity: 5 }] },
    },
    select: { itemBalances: { select: { id: true } } },
  })
  return () =>
    prisma.$transaction(tx =>
      redeemCreditsForReservation(tx, {
        venueId: venueId!,
        reservationId,
        confirmationCode: 'LLEGADA',
        balanceIds: [compra.itemBalances[0].id],
        creditsPerBalance: 1,
        customerId,
        expectedProductIds: [yoga],
      }),
    )
}

/** Una llegada marcada (lo que deja el check-in de S4): CHECKED_IN con su hora y la marca abierta. */
async function llegada(
  o: { customerId?: string | null; checkedInAt?: Date; productId?: string; classSessionId?: string; pagada?: boolean; por?: string } = {},
) {
  const customerId = o.customerId === undefined ? await cliente() : o.customerId
  const checkedInAt = o.checkedInAt ?? HOY
  const r = await prisma.reservation.create({
    data: {
      venueId: venueId!,
      confirmationCode: `LLEGADA-${sello}-${++n}`,
      startsAt: checkedInAt,
      endsAt: new Date(checkedInAt.getTime() + 3_600_000),
      blockedEndsAt: new Date(checkedInAt.getTime() + 3_600_000),
      duration: 60,
      status: 'CHECKED_IN',
      customerId,
      productId: o.productId ?? yoga,
      classSessionId: o.classSessionId,
      checkedInAt,
      checkInMethod: 'STAFF',
      checkedInByStaffId: o.por,
      stampEligibleAt: customerId ? checkedInAt : null,
    },
    select: { id: true },
  })
  if (customerId && o.pagada !== false) await canje(customerId, r.id, o.productId ?? yoga)
  // La generación que el barrido pasa a `sellarLlegada` es `stampGeneration`: 0 en una reserva recién creada (código r3 #2).
  return { id: r.id, customerId: customerId as string, checkedInAt, stampEligibleAt: checkedInAt, generacion: 0 }
}

async function venta(o: { customerId?: string; soldAt?: Date; reservationId?: string; ceroConExtra?: boolean } = {}) {
  const precio = o.ceroConExtra ? 0 : 150
  const extra = o.ceroConExtra ? 30 : 0
  return (
    await prisma.order.create({
      data: {
        venueId: venueId!,
        orderNumber: `ORD-LLEGADA-${sello}-${++n}`,
        subtotal: precio + extra,
        taxAmount: 0,
        total: precio + extra,
        status: 'COMPLETED',
        paymentStatus: 'PAID',
        customerId: o.customerId,
        reservationId: o.reservationId,
        loyaltySaleAt: o.soldAt ?? HOY,
        items: {
          create: [
            {
              productId: yoga,
              productName: 'Yoga',
              quantity: 1,
              unitPrice: precio,
              taxAmount: 0,
              total: precio + extra,
              notes: o.ceroConExtra ? 'Pagada con paquete' : null,
              ...(extra ? { modifiers: { create: [{ name: 'Tapete', price: extra }] } } : {}),
            },
          ],
        },
      },
      select: { id: true },
    })
  ).id
}

const sellar = (r: { id: string; generacion: number }) => sellarLlegada(venueId!, r.id, r.generacion, new Date())
const earnsDeLaLlegada = (reservationId: string) => prisma.stampEvent.findMany({ where: { reservationId, type: StampEventType.EARN } })
const sellosDe = async (customerId: string) =>
  (await prisma.stampCard.aggregate({ where: { venueId, customerId }, _sum: { stampsEarned: true } }))._sum.stampsEarned ?? 0
const marca = (id: string) =>
  prisma.reservation.findUniqueOrThrow({
    where: { id },
    select: { stampEligibleAt: true, stampProcessedAt: true, stampGeneration: true, updatedAt: true },
  })

/** Una transacción que deja abierta hasta `soltar()`, con lo que `antes` tomó. */
function txAbierta(antes: (tx: Prisma.TransactionClient) => Promise<unknown>) {
  let soltar: () => void = () => undefined
  const puedeTerminar = new Promise<void>(r => (soltar = r))
  let avisar: () => void = () => undefined
  const tomada = new Promise<void>(r => (avisar = r))
  const fin = prisma.$transaction(
    async tx => {
      await antes(tx)
      avisar()
      await puedeTerminar
    },
    { timeout: 30_000 },
  )
  return { tomada, soltar: () => soltar(), fin }
}

beforeAll(async () => {
  orgId = (
    await prisma.organization.create({
      data: { name: `ITEST Llegada ${sello}`, email: `itest-llegada-${sello}@test.com`, phone: '5550000000' },
    })
  ).id
  // Con el plan resuelto por la exención: la prueba de NO_FEATURE la apaga.
  venueId = (
    await prisma.venue.create({
      data: { name: `itest-llegada-${sello}`, slug: `itest-llegada-${sello}`, organizationId: orgId, timezone: TZ, seatCapExempt: true },
    })
  ).id
  const categoria = await prisma.menuCategory.create({ data: { venueId, name: 'Clases', slug: `clases-llegada-${sello}` } })
  const producto = async (name: string) =>
    (
      await prisma.product.create({
        data: { venueId: venueId!, sku: `LLEGADA-${name}-${sello}`, name, type: 'CLASS', categoryId: categoria.id, price: 150 },
        select: { id: true },
      })
    ).id
  yoga = await producto('Yoga')
  pilates = await producto('Pilates')
  pack = (await prisma.creditPack.create({ data: { venueId, name: 'Paquete', price: new Prisma.Decimal(1000) } })).id
  staffId = (
    await prisma.staff.create({ data: { email: `itest-llegada-${sello}@example.test`, firstName: 'Recepción', lastName: 'Prueba' } })
  ).id
  staffVenueId = (await prisma.staffVenue.create({ data: { venueId, staffId, role: 'MANAGER' } })).id
})

beforeEach(() => jest.mocked(sendFirstStampEmailIfDue).mockClear())

afterAll(async () => {
  // 🔴 Sin fixture no se limpia NADA: un filtro con venueId undefined borraría tablas enteras.
  if (!venueId || !orgId) return
  const paso = (fn: () => Promise<unknown>) => fn().catch(() => undefined)
  await paso(() => prisma.walletPassOutbox.deleteMany({ where: { venueId } }))
  await paso(() => prisma.stampReward.deleteMany({ where: { venueId } }))
  await paso(() => prisma.orderDiscount.deleteMany({ where: { order: { venueId } } }))
  await paso(() => prisma.stampEvent.deleteMany({ where: { venueId } }))
  await paso(() => prisma.stampCard.deleteMany({ where: { venueId } }))
  await paso(() => prisma.creditTransaction.deleteMany({ where: { venueId } }))
  await paso(() => prisma.creditItemBalance.deleteMany({ where: { creditPackPurchase: { venueId } } }))
  await paso(() => prisma.creditPackPurchase.deleteMany({ where: { venueId } }))
  await paso(() => prisma.creditPack.deleteMany({ where: { venueId } }))
  await paso(() => prisma.order.deleteMany({ where: { venueId } }))
  await paso(() => prisma.reservation.deleteMany({ where: { venueId } }))
  await paso(() => prisma.classSession.deleteMany({ where: { venueId } }))
  await paso(() => prisma.product.deleteMany({ where: { venueId } }))
  await paso(() => prisma.menuCategory.deleteMany({ where: { venueId } }))
  await paso(() => prisma.loyaltyConfig.deleteMany({ where: { venueId } }))
  await paso(() => prisma.customer.deleteMany({ where: { venueId } }))
  await paso(() => prisma.activityLog.deleteMany({ where: { venueId } }))
  await paso(() => prisma.staffVenue.deleteMany({ where: { venueId } }))
  if (staffId) await paso(() => prisma.staff.deleteMany({ where: { id: staffId } }))
  await paso(() => prisma.venue.deleteMany({ where: { id: venueId } }))
  await paso(() => prisma.organization.deleteMany({ where: { id: orgId } }))
  await prisma.$disconnect()
})

describe('sellarLlegada (Postgres real)', () => {
  it('GRANTED: un EARN de la llegada con su hora, la cartilla +1, quien la marcó, la marca cerrada y el correo una vez', async () => {
    await programa()
    const r = await llegada({ por: staffId })
    const res = await sellar(r)
    expect(res.motivo).toBe('GRANTED')
    const [earn, ...otros] = await earnsDeLaLlegada(r.id)
    expect(otros).toHaveLength(0)
    expect(earn).toMatchObject({
      reservationId: r.id,
      part: 0,
      quantity: 1,
      orderId: null,
      createdById: staffVenueId,
      stampCardId: res.stampCardId,
    })
    expect(earn.createdAt.toISOString()).toBe(r.checkedInAt.toISOString())
    expect(earn.reason).toBe('Llegada con paquete · STAFF')
    expect(await sellosDe(r.customerId)).toBe(1)
    expect((await marca(r.id)).stampProcessedAt).not.toBeNull()
    expect(sendFirstStampEmailIfDue).toHaveBeenCalledTimes(1)
    expect(await prisma.walletPassOutbox.count({ where: { venueId, customerId: r.customerId } })).toBeGreaterThan(0)
  })

  it('código r6: sellarLlegada espera el aviso al pase y el correo antes de regresar (el barrido deja a lo más uno en curso)', async () => {
    await programa()
    const r = await llegada({ por: staffId })
    let soltarAviso!: () => void
    jest
      .mocked(notifyCustomerPassUpdated)
      .mockImplementationOnce(() => new Promise(resolve => (soltarAviso = () => resolve({ notified: 1 }))))
    let termino = false
    const intento = sellar(r).then(res => {
      termino = true
      return res
    })
    await new Promise(resolve => setTimeout(resolve, 300))
    // Ya sellado y cerrado en la base, pero el intento no regresa mientras su aviso siga en curso.
    expect(await sellosDe(r.customerId)).toBe(1)
    expect(termino).toBe(false)
    soltarAviso()
    expect((await intento).motivo).toBe('GRANTED')
  })

  it('la 10ª llegada completa la cartilla: nace el premio con sus partes congeladas', async () => {
    await programa({ meta: 10, premio: yoga })
    const c = await cliente()
    await prisma.stampCard.create({ data: { venueId: venueId!, customerId: c, cycle: 1, stampsRequired: 10, stampsEarned: 9 } })
    const res = await sellar(await llegada({ customerId: c }))
    expect(res.motivo).toBe('GRANTED')
    expect(res.rewardIds).toHaveLength(1)
    const premio = await prisma.stampReward.findUniqueOrThrow({ where: { id: res.rewardIds![0] }, select: { status: true, parts: true } })
    expect(premio.status).toBe('PENDING')
    expect(premio.parts).toEqual([{ tipo: 'PRODUCTO', productId: yoga, nombre: 'Yoga' }])
  })

  it('repetir sobre una ya cerrada → SKIPPED sin escribir nada', async () => {
    await programa()
    const r = await llegada()
    expect((await sellar(r)).motivo).toBe('GRANTED')
    const antes = await marca(r.id)
    expect((await sellar(r)).motivo).toBe('SKIPPED')
    expect(await marca(r.id)).toEqual(antes)
    expect(await earnsDeLaLlegada(r.id)).toHaveLength(1)
  })

  it('marca reabierta (un canje tardío) y ya sellada → ALREADY_STAMPED y se cierra, sin otro sello', async () => {
    await programa()
    const r = await llegada()
    expect((await sellar(r)).motivo).toBe('GRANTED')
    await prisma.reservation.update({ where: { id: r.id }, data: { stampProcessedAt: null } })
    expect((await sellar(r)).motivo).toBe('ALREADY_STAMPED')
    expect((await marca(r.id)).stampProcessedAt).not.toBeNull()
    expect(await earnsDeLaLlegada(r.id)).toHaveLength(1)
    expect(sendFirstStampEmailIfDue).toHaveBeenCalledTimes(1)
  })

  it('dos a la vez: la segunda salta la reserva tomada (SKIPPED) y queda UN sello', async () => {
    await programa()
    const r = await llegada()
    const aparcada = aparcarLaSiguienteTransaccion(prisma)
    try {
      const primera = sellar(r)
      await aTiempo(aparcada.pid, 8_000, 'la primera no llegó al commit')
      expect((await aTiempo(sellar(r), 3_000, 'la segunda esperó')).motivo).toBe('SKIPPED')
      aparcada.soltar()
      expect((await primera).motivo).toBe('GRANTED')
    } finally {
      aparcada.restaurar()
    }
    expect(await earnsDeLaLlegada(r.id)).toHaveLength(1)
  })

  it('otra generación (la llegada se deshizo y se volvió a marcar) → SKIPPED sin escribir', async () => {
    await programa()
    const r = await llegada()
    const antes = await marca(r.id)
    expect((await sellarLlegada(venueId!, r.id, r.generacion + 1, new Date())).motivo).toBe('SKIPPED')
    expect(await marca(r.id)).toEqual(antes)
    expect(await earnsDeLaLlegada(r.id)).toHaveLength(0)
  })

  it('el candado del cliente lo tiene otro → SKIPPED sin escribir, y la reserva queda libre', async () => {
    await programa()
    const r = await llegada()
    const otra = txAbierta(tx => tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${venueId!}), hashtext(${r.customerId}))`)
    try {
      await aTiempo(otra.tomada, 5_000, 'no tomó el candado')
      const antes = await marca(r.id)
      expect((await aTiempo(sellar(r), 3_000, 'sellar esperó al cliente')).motivo).toBe('SKIPPED')
      expect(await marca(r.id)).toEqual(antes)
      // La reserva no se quedó tomada: otra transacción la toma sin esperar.
      await prisma.$transaction(tx => tx.$queryRaw`SELECT id FROM "Reservation" WHERE id = ${r.id} FOR UPDATE NOWAIT`)
    } finally {
      otra.soltar()
      await otra.fin
    }
    expect(await earnsDeLaLlegada(r.id)).toHaveLength(0)
    expect((await sellar(r)).motivo).toBe('GRANTED')
  })

  it('lock_timeout: con la ficha del cliente tomada (FOR UPDATE), falla en ~1 s (55P03, 57014 o la tx vencida: los tres topes son de 1 s desde código r2 #1) y no deja nada', async () => {
    await programa()
    const r = await llegada() // sin cartilla: abrirla pide KEY SHARE de la ficha del cliente
    const otra = txAbierta(tx => tx.$queryRaw`SELECT id FROM "Customer" WHERE id = ${r.customerId} FOR UPDATE`)
    try {
      await aTiempo(otra.tomada, 5_000, 'no tomó la ficha')
      const t0 = Date.now()
      const error = await aTiempo(
        sellar(r).then(
          () => null,
          (e: unknown) => e,
        ),
        5_000,
        'sellar se quedó esperando',
      )
      // Gana el primero de los tres topes de 1 s: el candado (55P03), la sentencia (57014) o la tx (Prisma la da por vencida).
      expect(String((error as Error | null)?.message)).toMatch(/55P03|lock timeout|57014|statement timeout|expired transaction|P2028/)
      expect(Date.now() - t0).toBeLessThan(3_500)
    } finally {
      otra.soltar()
      await otra.fin
    }
    expect(await earnsDeLaLlegada(r.id)).toHaveLength(0)
    expect((await marca(r.id)).stampProcessedAt).toBeNull()
  })

  it('con la reserva tomada por sellarLlegada, la cuenta del check-in (Order con su reservationId) entra sin esperar', async () => {
    await programa()
    const r = await llegada()
    const aparcada = aparcarLaSiguienteTransaccion(prisma)
    try {
      const sellando = sellar(r)
      await aTiempo(aparcada.pid, 8_000, 'sellar no llegó al commit')
      const orderId = await aTiempo(venta({ customerId: r.customerId, reservationId: r.id }), 3_000, 'la cuenta esperó a la reserva')
      expect(orderId).toBeTruthy()
      aparcada.soltar()
      expect((await sellando).motivo).toBe('GRANTED')
    } finally {
      aparcada.restaurar()
    }
  })

  it('r1 #2 y #5: la tx del sello trabada (sin sentencia en curso) → Prisma la corta a 1 s; «Completar» y el sello de una venta de la clienta entran en ≤ 2.5 s; la siguiente vuelta la sella', async () => {
    await programa()
    const r = await llegada()
    const orderId = await venta({ customerId: r.customerId })
    const aparcada = aparcarLaSiguienteTransaccion(prisma, { conSuTimeout: true })
    let sellando: Promise<unknown> = Promise.resolve(null)
    try {
      const t0 = Date.now()
      sellando = sellar(r).then(
        () => null,
        (e: unknown) => e,
      )
      await aTiempo(aparcada.pid, 8_000, 'sellar no llegó al commit')
      aparcada.restaurar()
      // RECEPCIÓN toca «Completar» y la CAJERA cobra una venta de la misma clienta mientras el sello sigue trabado.
      const [completar, cobro] = await Promise.all([
        aTiempo(
          prisma.reservation.update({ where: { id: r.id }, data: { status: 'COMPLETED' } }).then(() => Date.now() - t0),
          5_000,
          '«Completar» se quedó esperando',
        ),
        aTiempo(
          grantStamp(venueId!, r.customerId, orderId).then(g => ({ granted: g.granted, ms: Date.now() - t0 })),
          5_000,
          'el sello del cobro se quedó esperando',
        ),
      ])
      expect(completar).toBeLessThanOrEqual(2_500)
      expect(cobro).toMatchObject({ granted: true })
      expect(cobro.ms).toBeLessThanOrEqual(2_500)
    } finally {
      aparcada.soltar()
      aparcada.restaurar()
    }
    expect(String((await sellando) as Error)).toMatch(/expired|closed|P2028/i)
    expect(await earnsDeLaLlegada(r.id)).toHaveLength(0)
    expect((await marca(r.id)).stampProcessedAt).toBeNull()
    await barrerLlegadasConSello()
    expect(await earnsDeLaLlegada(r.id)).toHaveLength(1)
  })

  it('código r2 #1: la tx vence (1 s) con una sentencia lenta en curso → Prisma espera esa sentencia (1 s más, su statement_timeout) antes del ROLLBACK; «Completar» y el sello de una venta de la clienta entran en ≤ 2.5 s; la siguiente vuelta la sella', async () => {
    await programa()
    const r = await llegada()
    const orderId = await venta({ customerId: r.customerId })
    // El peor caso: el cuerpo del sello ya terminó y una sentencia arranca 100 ms antes de que venza el `timeout` que pidió la tx.
    const original = prisma.$transaction.bind(prisma) as (...a: unknown[]) => Promise<unknown>
    let avisar: () => void = () => undefined
    const lanzada = new Promise<void>(ok => (avisar = ok))
    let usada = false
    const espia = jest.spyOn(prisma, '$transaction').mockImplementation(((fn: unknown, opciones?: { timeout?: number }) => {
      if (usada || typeof fn !== 'function') return original(fn, opciones)
      usada = true
      const cuerpo = fn as (tx: Prisma.TransactionClient) => Promise<unknown>
      return original(async (tx: Prisma.TransactionClient) => {
        const arranque = Date.now()
        const hecho = await cuerpo(tx)
        await new Promise(ok => setTimeout(ok, Math.max(0, arranque + (opciones?.timeout ?? 0) - 100 - Date.now())))
        avisar()
        await tx.$queryRaw`SELECT pg_sleep(5)`
        return hecho
      }, opciones)
    }) as never)
    let sellando: Promise<unknown> = Promise.resolve(null)
    try {
      const t0 = Date.now()
      sellando = sellar(r).then(
        () => null,
        (e: unknown) => e,
      )
      await aTiempo(lanzada, 8_000, 'la sentencia lenta no arrancó')
      // RECEPCIÓN toca «Completar» y la CAJERA cobra una venta de la misma clienta mientras la sentencia sigue en curso.
      const [completar, cobro] = await Promise.all([
        aTiempo(
          prisma.reservation.update({ where: { id: r.id }, data: { status: 'COMPLETED' } }).then(() => Date.now() - t0),
          6_000,
          '«Completar» se quedó esperando',
        ),
        aTiempo(
          grantStamp(venueId!, r.customerId, orderId).then(g => ({ granted: g.granted, ms: Date.now() - t0 })),
          6_000,
          'el sello del cobro se quedó esperando',
        ),
      ])
      expect(completar).toBeLessThanOrEqual(2_500)
      expect(cobro).toMatchObject({ granted: true })
      expect(cobro.ms).toBeLessThanOrEqual(2_500)
    } finally {
      espia.mockRestore()
    }
    expect(String((await sellando) as Error)).toMatch(/expired|closed|P2028|57014|statement timeout|canceling statement/i)
    expect(await earnsDeLaLlegada(r.id)).toHaveLength(0)
    expect((await marca(r.id)).stampProcessedAt).toBeNull()
    await barrerLlegadasConSello()
    expect(await earnsDeLaLlegada(r.id)).toHaveLength(1)
  })

  it('código r3 #1: la tx del sello lleva sus tres topes de 1 s, también el de inactividad', async () => {
    await programa()
    const r = await llegada()
    const original = prisma.$transaction.bind(prisma) as (...a: unknown[]) => Promise<unknown>
    let topes: unknown
    let usada = false
    const espia = jest.spyOn(prisma, '$transaction').mockImplementation(((fn: unknown, opciones?: unknown) => {
      if (usada || typeof fn !== 'function') return original(fn, opciones)
      usada = true
      const cuerpo = fn as (tx: Prisma.TransactionClient) => Promise<unknown>
      return original(async (tx: Prisma.TransactionClient) => {
        const hecho = await cuerpo(tx)
        topes = await tx.$queryRaw`
          SELECT current_setting('lock_timeout') AS candado, current_setting('statement_timeout') AS sentencia,
                 current_setting('idle_in_transaction_session_timeout') AS inactividad`
        return hecho
      }, opciones)
    }) as never)
    const motivos: MotivoDeLlegada[] = []
    try {
      // Sólo esta llegada pasa por `sellarLlegada`: las pendientes de otras pruebas no llegan a la espía.
      await barrerLlegadasConSello({
        sellar: async (v, id, generacion, ahora) => {
          if (id !== r.id) return { motivo: 'SKIPPED' }
          const m = await sellarLlegada(v, id, generacion, ahora)
          motivos.push(m.motivo)
          return m
        },
      })
    } finally {
      espia.mockRestore()
    }
    expect(topes).toEqual([{ candado: '1s', sentencia: '1s', inactividad: '1s' }])
    expect(motivos).toEqual(['GRANTED'])
  })

  it('código r3 #1: el cliente se calla con la reserva tomada (se perdió la conexión, sin COMMIT ni ROLLBACK) → Postgres corta su sesión a ~1 s y «Completar» entra en ≤ 1.5 s', async () => {
    await programa()
    const r = await llegada()
    const crudo = new Client({ connectionString: process.env.TEST_DATABASE_URL, application_name: 'sello-de-llegada-callado' })
    const errores: string[] = []
    crudo.on('error', e => errores.push(String(e)))
    const terminada = new Promise<void>(ok => crudo.once('end', () => ok()))
    await crudo.connect()
    try {
      // Los mismos topes que la tx del sello; el de inactividad es el que suelta los candados cuando el cliente ya no habla.
      await crudo.query('BEGIN')
      await crudo.query("SET LOCAL lock_timeout = '1s'")
      await crudo.query("SET LOCAL statement_timeout = '1s'")
      await crudo.query("SET LOCAL idle_in_transaction_session_timeout = '1s'")
      await crudo.query('SELECT id FROM "Reservation" WHERE id = $1 FOR NO KEY UPDATE', [r.id])
      // …y ya no vuelve a hablar. RECEPCIÓN toca «Completar».
      const t0 = Date.now()
      await aTiempo(
        prisma.reservation.update({ where: { id: r.id }, data: { status: 'COMPLETED' } }),
        3_000,
        '«Completar» se quedó esperando',
      )
      const ms = Date.now() - t0
      expect(ms).toBeGreaterThanOrEqual(700) // de verdad esperó a la reserva tomada
      expect(ms).toBeLessThanOrEqual(1_500)
      await aTiempo(terminada, 2_000, 'Postgres no cortó la sesión callada')
    } finally {
      await aTiempo(crudo.end(), 2_000, 'no se cerró el cliente crudo').catch(() => undefined)
    }
    expect(errores.join(' ')).toMatch(/idle-in-transaction|terminating connection/i)
  })

  it('r1 #3 (dirección A): el DUEÑO apaga la tarjeta justo antes de la tx → la config se lee DENTRO de la tx y el mismo intento cierra STAMPS_DISABLED, sin sello', async () => {
    await programa()
    const r = await llegada()
    // Justo cuando la tx del sello va a empezar: la generación casa, sólo cambió la config.
    const original = prisma.$transaction.bind(prisma) as (...a: unknown[]) => Promise<unknown>
    let usada = false
    const espia = jest.spyOn(prisma, '$transaction').mockImplementation(((fn: unknown, opciones?: unknown) => {
      if (usada || typeof fn !== 'function') return original(fn, opciones)
      usada = true
      return (async () => {
        await programa({ stampsEnabled: false })
        return original(fn, opciones)
      })()
    }) as never)
    try {
      expect((await sellar(r)).motivo).toBe('STAMPS_DISABLED')
    } finally {
      espia.mockRestore()
    }
    expect((await marca(r.id)).stampProcessedAt).toBeInstanceOf(Date)
    expect(await earnsDeLaLlegada(r.id)).toHaveLength(0)
  })

  it('código r3 #2: el DUEÑO recupera el acceso a lealtad → RECEPCIÓN deshace la llegada y la vuelve a marcar en el MISMO milisegundo de la marca (escritor real): el intento viejo da SKIPPED sin escribir (no cierra NO_FEATURE) y la vuelta siguiente sella', async () => {
    await programa()
    await prisma.venue.update({ where: { id: venueId! }, data: { seatCapExempt: false } }) // sin acceso al plan
    const r = await llegada()
    let trasMarcar: Awaited<ReturnType<typeof marca>> | null = null
    // Entre la lectura del plan (antes de la tx: NO_FEATURE) y la tx del intento viejo.
    const original = prisma.$transaction.bind(prisma) as (...a: unknown[]) => Promise<unknown>
    let usada = false
    const espia = jest.spyOn(prisma, '$transaction').mockImplementation(((fn: unknown, opciones?: unknown) => {
      if (usada || typeof fn !== 'function') return original(fn, opciones)
      usada = true
      return (async () => {
        await prisma.venue.update({ where: { id: venueId! }, data: { seatCapExempt: true } })
        await deshacer(r)
        await volverAMarcarConElReloj(r, r.stampEligibleAt) // la marca nueva sale idéntica a la vieja
        trasMarcar = await marca(r.id)
        return original(fn, opciones)
      })()
    }) as never)
    const motivos: MotivoDeLlegada[] = []
    try {
      // Sólo esta llegada pasa por `sellarLlegada`: las pendientes de otras pruebas no llegan a la espía.
      await barrerLlegadasConSello({
        sellar: async (v, id, generacion, ahora) => {
          if (id !== r.id) return { motivo: 'SKIPPED' }
          const m = await sellarLlegada(v, id, generacion, ahora)
          motivos.push(m.motivo)
          return m
        },
      })
    } finally {
      espia.mockRestore()
      await prisma.venue.update({ where: { id: venueId! }, data: { seatCapExempt: true } })
    }
    expect(trasMarcar).toMatchObject({ stampEligibleAt: r.stampEligibleAt, stampProcessedAt: null }) // la misma marca
    expect(motivos).toEqual(['SKIPPED'])
    expect(await marca(r.id)).toEqual(trasMarcar) // no escribió nada
    expect(await earnsDeLaLlegada(r.id)).toHaveLength(0)
    await barrerLlegadasConSello()
    expect(await earnsDeLaLlegada(r.id)).toHaveLength(1)
  })

  it.each([
    [100, 'EARN primero'],
    [100, 'REVERSAL primero'],
    [101, 'EARN primero'],
    [101, 'REVERSAL primero'],
  ] as const)(
    'r1 #4 y código r2 #4: %i ciclos (EARN y REVERSAL de cada parte, %s) + la EARN viva → sólo la última está viva y deshacer deja su REVERSAL',
    async (ciclos, orden) => {
      await programa()
      const r = await llegada()
      const card = await prisma.stampCard.create({ data: { venueId: venueId!, customerId: r.customerId, cycle: 1, stampsRequired: 10 } })
      const asiento = (part: number, type: StampEventType) => ({
        stampCardId: card.id,
        venueId: venueId!,
        reservationId: r.id,
        type,
        part,
        quantity: type === StampEventType.EARN ? 1 : -1,
      })
      // Con 200 asientos de tope, la consulta de antes (r1) cortaba un par de la parte más baja y, según el orden del empate,
      // dejaba su EARN sin su REVERSAL: una parte «viva» fantasma. Los dos órdenes de inserción y dos cortes la obligan a salir.
      await prisma.stampEvent.createMany({
        data: Array.from({ length: ciclos }, (_, part) =>
          orden === 'EARN primero'
            ? [asiento(part, StampEventType.EARN), asiento(part, StampEventType.REVERSAL)]
            : [asiento(part, StampEventType.REVERSAL), asiento(part, StampEventType.EARN)],
        ).flat(),
      })
      expect((await sellar(r)).motivo).toBe('GRANTED') // la viva: part = ciclos
      expect(await prisma.$transaction(tx => partesVivasDeLaLlegada(tx, { venueId: venueId!, reservationId: r.id }))).toEqual([
        { part: ciclos, stampCardId: card.id },
      ])
      expect((await deshacer(r)).outcome).toBe('UNDONE')
      const rev = await reversas(r.id)
      expect(rev).toHaveLength(ciclos + 1)
      expect(rev.filter(e => e.part === ciclos)).toHaveLength(1)
    },
  )

  it('12 ciclos de deshacer y volver a marcar → el 13.º sella con part 12 y sin correo', async () => {
    await programa()
    const r = await llegada()
    const card = await prisma.stampCard.create({ data: { venueId: venueId!, customerId: r.customerId, cycle: 1, stampsRequired: 10 } })
    for (let part = 0; part < 12; part++) {
      for (const [type, quantity] of [
        [StampEventType.EARN, 1],
        [StampEventType.REVERSAL, -1],
      ] as const) {
        await prisma.stampEvent.create({ data: { stampCardId: card.id, venueId: venueId!, reservationId: r.id, type, part, quantity } })
      }
    }
    expect((await sellar(r)).motivo).toBe('GRANTED')
    const vivos = (await earnsDeLaLlegada(r.id)).map(e => e.part)
    expect(Math.max(...vivos)).toBe(12)
    expect(sendFirstStampEmailIfDue).not.toHaveBeenCalled()
  })

  it('cuenta con el renglón de $0 «Pagada con paquete» + un extra cobrado: la venta sella como hoy; tope 0 → 2 sellos, tope 1 → 1', async () => {
    for (const [tope, esperado] of [
      [0, 2],
      [1, 1],
    ] as const) {
      await programa({ tope })
      const r = await llegada()
      const orderId = await venta({ customerId: r.customerId, reservationId: r.id, ceroConExtra: true })
      expect((await grantStamp(venueId!, r.customerId, orderId)).granted).toBe(true)
      const res = await sellar(r)
      expect(res.motivo).toBe(tope === 0 ? 'GRANTED' : 'DAILY_LIMIT_REACHED')
      expect(await sellosDe(r.customerId)).toBe(esperado)
    }
  })

  it('tope 1: venta sellada hoy → la llegada DAILY_LIMIT_REACHED, cerrada y sin sello', async () => {
    await programa({ tope: 1 })
    const c = await cliente()
    expect((await grantStamp(venueId!, c, await venta({ customerId: c }))).granted).toBe(true)
    const r = await llegada({ customerId: c })
    expect((await sellar(r)).motivo).toBe('DAILY_LIMIT_REACHED')
    expect((await marca(r.id)).stampProcessedAt).not.toBeNull()
    expect(await earnsDeLaLlegada(r.id)).toHaveLength(0)
  })

  it('tope 1: llegada sellada hoy → la venta de hoy DAILY_LIMIT_REACHED y topeDelDiaAlcanzado', async () => {
    await programa({ tope: 1 })
    const r = await llegada()
    expect((await sellar(r)).motivo).toBe('GRANTED')
    const config = await prisma.loyaltyConfig.findUniqueOrThrow({ where: { venueId: venueId! } })
    expect(await topeDelDiaAlcanzado(venueId!, r.customerId, config, HOY)).toBe(true)
    expect(await grantStamp(venueId!, r.customerId, await venta({ customerId: r.customerId }))).toMatchObject({
      granted: false,
      reason: 'DAILY_LIMIT_REACHED',
    })
  })

  it('tope 1: llegada a las 23:50 y venta a las 00:10 (hora del negocio) → las dos sellan', async () => {
    await programa({ tope: 1 })
    const r = await llegada({ checkedInAt: NOCHE_2350 })
    expect((await sellar(r)).motivo).toBe('GRANTED')
    expect((await grantStamp(venueId!, r.customerId, await venta({ customerId: r.customerId, soldAt: MADRUGADA_0010 }))).granted).toBe(true)
    expect(await sellosDe(r.customerId)).toBe(2)
  })

  it('tope 0 es sin tope: venta + llegada del mismo día = 2 sellos', async () => {
    await programa({ tope: 0 })
    const c = await cliente()
    expect((await grantStamp(venueId!, c, await venta({ customerId: c }))).granted).toBe(true)
    expect((await sellar(await llegada({ customerId: c }))).motivo).toBe('GRANTED')
    expect(await sellosDe(c)).toBe(2)
  })

  it('llegada sin red reproducida hoy con hora de ayer: sella con la hora de ayer y cuenta en el tope de ayer', async () => {
    await programa({ tope: 1 })
    const r = await llegada({ checkedInAt: AYER })
    expect((await sellar(r)).motivo).toBe('GRANTED')
    expect((await earnsDeLaLlegada(r.id))[0].createdAt.toISOString()).toBe(AYER.toISOString())
    expect((await grantStamp(venueId!, r.customerId, await venta({ customerId: r.customerId, soldAt: AYER }))).reason).toBe(
      'DAILY_LIMIT_REACHED',
    )
    expect((await grantStamp(venueId!, r.customerId, await venta({ customerId: r.customerId, soldAt: HOY }))).granted).toBe(true)
  })

  it('clase cancelada y paquete reembolsado DESPUÉS de la llegada → sella igual, y el sello se queda', async () => {
    await programa()
    const clase = await prisma.classSession.create({
      data: { venueId: venueId!, productId: yoga, startsAt: HOY, endsAt: new Date(HOY.getTime() + 3_600_000), duration: 60, capacity: 10 },
    })
    const r = await llegada({ classSessionId: clase.id })
    await prisma.classSession.update({ where: { id: clase.id }, data: { status: 'CANCELLED' } })
    await prisma.creditPackPurchase.updateMany({ where: { venueId, customerId: r.customerId }, data: { status: 'REFUNDED' } })
    expect((await sellar(r)).motivo).toBe('GRANTED')
    expect(await sellosDe(r.customerId)).toBe(1)
  })

  it('una venta con el reservationId de la llegada ya sellada → la llegada sella igual (tope 0)', async () => {
    await programa({ tope: 0 })
    const r = await llegada()
    expect((await grantStamp(venueId!, r.customerId, await venta({ customerId: r.customerId, reservationId: r.id }))).granted).toBe(true)
    expect((await sellar(r)).motivo).toBe('GRANTED')
    expect(await sellosDe(r.customerId)).toBe(2)
  })

  it('sin paquete (pagó en caja) → NOT_PACKAGE; la clase pagada no está en la lista → NOT_QUALIFYING; cerradas y sin sello', async () => {
    await programa({ lista: [yoga] })
    const enCaja = await llegada({ pagada: false })
    expect((await sellar(enCaja)).motivo).toBe('NOT_PACKAGE')
    const otraClase = await llegada({ productId: pilates })
    expect((await sellar(otraClase)).motivo).toBe('NOT_QUALIFYING')
    for (const r of [enCaja, otraClase]) {
      expect((await marca(r.id)).stampProcessedAt).not.toBeNull()
      expect(await earnsDeLaLlegada(r.id)).toHaveLength(0)
    }
  })

  it('STAMPS_DISABLED, NO_FEATURE y NO_CUSTOMER: sin sello y cerradas', async () => {
    await programa({ stampsEnabled: false })
    const apagado = await llegada()
    expect((await sellar(apagado)).motivo).toBe('STAMPS_DISABLED')

    await programa()
    await prisma.venue.update({ where: { id: venueId! }, data: { seatCapExempt: false } })
    try {
      const sinPlan = await llegada()
      expect((await sellar(sinPlan)).motivo).toBe('NO_FEATURE')
      expect((await marca(sinPlan.id)).stampProcessedAt).not.toBeNull()
      expect(await earnsDeLaLlegada(sinPlan.id)).toHaveLength(0)
    } finally {
      await prisma.venue.update({ where: { id: venueId! }, data: { seatCapExempt: true } })
    }

    // Sin cliente: la marca no se pone (S4); si una vieja la trae, se cierra sin sello.
    const sinCliente = await llegada({ customerId: null })
    await prisma.reservation.update({ where: { id: sinCliente.id }, data: { stampEligibleAt: sinCliente.checkedInAt } })
    expect((await sellar(sinCliente)).motivo).toBe('NO_CUSTOMER')
    for (const r of [apagado, sinCliente]) {
      expect((await marca(r.id)).stampProcessedAt).not.toBeNull()
      expect(await earnsDeLaLlegada(r.id)).toHaveLength(0)
    }
  })

  it('marca borrada (se deshizo la llegada) → SKIPPED, sin sello y sin escribir', async () => {
    await programa()
    const r = await llegada()
    await prisma.reservation.update({ where: { id: r.id }, data: { stampEligibleAt: null } })
    const antes = await marca(r.id)
    expect((await sellar(r)).motivo).toBe('SKIPPED')
    expect(await marca(r.id)).toEqual(antes)
    expect(await earnsDeLaLlegada(r.id)).toHaveLength(0)
  })

  it('con D17 en la base: «Sí llegó» sobre una reserva NO_SHOW de una clase cancelada → 409 y sin marca de sello', async () => {
    await programa()
    const c = await cliente()
    const clase = await prisma.classSession.create({
      data: {
        venueId: venueId!,
        productId: yoga,
        startsAt: HOY,
        endsAt: new Date(HOY.getTime() + 3_600_000),
        duration: 60,
        capacity: 10,
        status: 'CANCELLED',
      },
    })
    const r = await prisma.reservation.create({
      data: {
        venueId: venueId!,
        confirmationCode: `LLEGADA-NS-${sello}-${++n}`,
        startsAt: HOY,
        endsAt: new Date(HOY.getTime() + 3_600_000),
        blockedEndsAt: new Date(HOY.getTime() + 3_600_000),
        duration: 60,
        status: 'NO_SHOW',
        noShowAt: HOY,
        customerId: c,
        productId: yoga,
        classSessionId: clase.id,
      },
      select: { id: true },
    })
    await expect(
      prisma.$transaction(tx =>
        undoNoShow(tx, {
          reservationId: r.id,
          venueId: venueId!,
          actor: { type: 'HUMAN', staffId: staffId! },
          source: 'DASHBOARD',
          now: new Date(),
        }),
      ),
    ).rejects.toMatchObject({ statusCode: 409, code: 'RESERVATION_NOT_CHECKINABLE' })
    expect(await prisma.reservation.findUniqueOrThrow({ where: { id: r.id }, select: { status: true, stampEligibleAt: true } })).toEqual({
      status: 'NO_SHOW',
      stampEligibleAt: null,
    })
  })
})

/** S5 y S7: deshacer, volver a marcar y leer, como el panel y el MCP. */
const cmd = (r: { id: string }) => ({
  reservationId: r.id,
  venueId: venueId!,
  actor: { type: 'HUMAN' as const, staffId: staffId! },
  source: 'DASHBOARD' as const,
  now: new Date(),
})
/** Como el panel y el MCP: la transacción la abre quien llama, con su red por traba. */
const deshacer = (r: { id: string }) =>
  withDeadlockRetry(tx => undoCheckInConSello(tx, cmd(r)), { etiqueta: 'undoCheckIn', ...PRESUPUESTO_DEL_SELLO })
/**
 * Lo que deja el check-in de S4 al volver a marcar: la llegada con la hora del toque, una marca nueva con la hora del servidor al
 * escribir y la generación + 1 (código r3 #2). Es otra generación.
 */
const volverAMarcar = async (r: { id: string; customerId: string }, at: Date) => {
  const stampEligibleAt = new Date()
  const { stampGeneration } = await prisma.reservation.update({
    where: { id: r.id },
    data: {
      status: 'CHECKED_IN',
      checkedInAt: at,
      checkInMethod: 'STAFF',
      stampEligibleAt,
      stampProcessedAt: null,
      stampGeneration: { increment: 1 },
    },
    select: { stampGeneration: true },
  })
  return { id: r.id, customerId: r.customerId, checkedInAt: at, stampEligibleAt, generacion: stampGeneration }
}
/**
 * Volver a marcar con el escritor REAL (`checkInReservation`, el CAS de panel, POS y kiosco) y el reloj del SERVIDOR detenido en
 * `reloj` (sólo `Date`; los temporizadores siguen): si `reloj` es la marca anterior, la marca nueva sale idéntica (código r3 #2).
 */
const volverAMarcarConElReloj = async (r: { id: string }, reloj: Date) => {
  jest.useFakeTimers({
    now: reloj,
    doNotFake: [
      'hrtime',
      'nextTick',
      'performance',
      'queueMicrotask',
      'requestAnimationFrame',
      'cancelAnimationFrame',
      'requestIdleCallback',
      'cancelIdleCallback',
      'setImmediate',
      'clearImmediate',
      'setInterval',
      'clearInterval',
      'setTimeout',
      'clearTimeout',
    ],
  })
  try {
    await prisma.$transaction(tx =>
      checkInReservation(tx, {
        venueId: venueId!,
        reservationId: r.id,
        actor: { type: 'HUMAN', staffId: staffId! },
        source: 'DASHBOARD',
        now: reloj,
      }),
    )
  } finally {
    jest.useRealTimers()
  }
  return prisma.reservation.findUniqueOrThrow({
    where: { id: r.id },
    select: { stampEligibleAt: true, stampProcessedAt: true, stampGeneration: true },
  })
}
const asientos = (reservationId: string) =>
  prisma.stampEvent.findMany({ where: { reservationId }, orderBy: [{ part: 'asc' }, { type: 'asc' }] })
const reversas = (reservationId: string) => prisma.stampEvent.findMany({ where: { reservationId, type: StampEventType.REVERSAL } })
const reserva = (id: string) =>
  prisma.reservation.findUniqueOrThrow({ where: { id }, select: { status: true, checkedInAt: true, stampEligibleAt: true } })

describe('deshacer la llegada quita su sello (S5, Postgres real)', () => {
  /** Una cuenta abierta (sin cobrar) de la clienta con una clase de $150, donde la CAJERA aplica el premio. */
  const cuentaAbierta = async (customerId: string) =>
    (
      await prisma.order.create({
        data: {
          venueId: venueId!,
          orderNumber: `ORD-ABIERTA-${sello}-${++n}`,
          subtotal: 150,
          taxAmount: 0,
          total: 150,
          status: 'PENDING',
          paymentStatus: 'PENDING',
          customerId,
          items: { create: [{ productId: yoga, productName: 'Yoga', quantity: 1, unitPrice: 150, taxAmount: 0, total: 150 }] },
        },
        select: { id: true },
      })
    ).id
  /** Premio canjeado en una cuenta (cobrada o no) sin pasar por el canje: el estado que deja, nada más. */
  const canjeadoEn = async (rewardId: string, orderId: string) => {
    const d = await prisma.orderDiscount.create({
      data: { orderId, name: 'Premio de sellos', type: 'FIXED_AMOUNT', value: 50, amount: 50 },
    })
    await prisma.stampReward.update({
      where: { id: rewardId },
      data: { status: 'REDEEMED', redeemedAt: new Date(), orderDiscountId: d.id },
    })
    return d.id
  }
  const cartillaLlena = (customerId: string, cycle: number, stampsEarned = 10) =>
    prisma.stampCard.create({
      data: { venueId: venueId!, customerId, cycle, stampsRequired: 10, stampsEarned, completedAt: new Date('2026-11-20T18:00:00Z') },
    })

  it('llegada sellada → deshacer: 1 REVERSAL de su parte, la cartilla −1, la marca borrada y STAMP_REVERSED', async () => {
    await programa()
    const r = await llegada()
    const { stampCardId } = await sellar(r)
    const res = await deshacer(r)
    expect(res.outcome).toBe('UNDONE')
    const [reversa, ...otras] = await reversas(r.id)
    expect(otras).toHaveLength(0)
    expect(reversa).toMatchObject({ reservationId: r.id, part: 0, quantity: -1, orderId: null, stampCardId })
    expect(await sellosDe(r.customerId)).toBe(0)
    expect(await reserva(r.id)).toMatchObject({ status: 'CONFIRMED', checkedInAt: null, stampEligibleAt: null })
    const log = await prisma.activityLog.findFirstOrThrow({ where: { venueId, action: 'STAMP_REVERSED', entityId: stampCardId } })
    expect(log).toMatchObject({ entity: 'StampCard', staffId })
    expect(log.data).toEqual({ reservationId: r.id, quantity: 1, motivo: 'Se deshizo la llegada' })
    expect(await prisma.walletPassOutbox.count({ where: { venueId, customerId: r.customerId } })).toBeGreaterThan(0)
  })

  it('el sello llenó la cartilla con premio PENDING → el premio se cancela y la cartilla se reabre', async () => {
    await programa({ meta: 10, premio: yoga })
    const c = await cliente()
    await prisma.stampCard.create({ data: { venueId: venueId!, customerId: c, cycle: 1, stampsRequired: 10, stampsEarned: 9 } })
    const r = await llegada({ customerId: c })
    const res = await sellar(r)
    await deshacer(r)
    const card = await prisma.stampCard.findUniqueOrThrow({ where: { id: res.stampCardId! }, include: { rewards: true } })
    expect(card).toMatchObject({ stampsEarned: 9, completedAt: null })
    expect(card.rewards[0].status).toBe('CANCELLED')
  })

  it('con avance en la siguiente cartilla → se quita ese avance y el premio pendiente se queda (regla de la devolución)', async () => {
    await programa({ meta: 10, premio: yoga })
    const c = await cliente()
    await prisma.stampCard.create({ data: { venueId: venueId!, customerId: c, cycle: 1, stampsRequired: 10, stampsEarned: 9 } })
    const r = await llegada({ customerId: c })
    const llena = (await sellar(r)).stampCardId!
    expect((await grantStamp(venueId!, c, await venta({ customerId: c }))).granted).toBe(true)
    await deshacer(r)
    const cartillas = await prisma.stampCard.findMany({
      where: { venueId, customerId: c },
      include: { rewards: true },
      orderBy: { cycle: 'asc' },
    })
    expect(cartillas.map(k => k.stampsEarned)).toEqual([10, 0])
    expect(cartillas[0].rewards[0].status).toBe('PENDING')
    expect((await reversas(r.id))[0]).toMatchObject({ part: 0, quantity: -1, stampCardId: cartillas[1].id })
    expect(cartillas[0].id).toBe(llena)
  })

  it('premio canjeado en una cuenta YA cobrada → el descuento se queda y la reversa cae al último nivel con su parte', async () => {
    await programa({ meta: 10, premio: yoga })
    const c = await cliente()
    await prisma.stampCard.create({ data: { venueId: venueId!, customerId: c, cycle: 1, stampsRequired: 10, stampsEarned: 9 } })
    const r = await llegada({ customerId: c })
    const res = await sellar(r)
    await canjeadoEn(res.rewardIds![0], await venta({ customerId: c }))
    await deshacer(r)
    expect((await reversas(r.id))[0]).toMatchObject({ part: 0, quantity: -1, stampCardId: res.stampCardId })
    const card = await prisma.stampCard.findUniqueOrThrow({ where: { id: res.stampCardId! }, include: { rewards: true } })
    expect(card.stampsEarned).toBe(9)
    expect(card.rewards[0].status).toBe('REDEEMED')
  })

  it('premio canjeado en una cuenta SIN cobrar → 409 del freno, la llegada sigue; quitado el descuento, deshacer pasa', async () => {
    await programa({ meta: 10, premio: yoga })
    const c = await cliente()
    await prisma.stampCard.create({ data: { venueId: venueId!, customerId: c, cycle: 1, stampsRequired: 10, stampsEarned: 9 } })
    const r = await llegada({ customerId: c })
    const res = await sellar(r)
    const cuenta = await cuentaAbierta(c)
    const descuento = await canjeadoEn(res.rewardIds![0], cuenta)

    const error = await deshacer(r).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(ConflictError)
    expect(error).toMatchObject({
      message: 'Quita el premio de la cuenta antes de deshacer la llegada.',
      code: 'CHECK_IN_UNDO_NOT_APPLICABLE',
      details: { orderId: cuenta },
    })
    expect(await reserva(r.id)).toMatchObject({ status: 'CHECKED_IN' })
    expect(await reversas(r.id)).toHaveLength(0)

    await withDeadlockRetry(tx => refundStampRewardForOrderDiscount(tx, venueId!, { id: descuento }), { etiqueta: 'prueba' })
    expect((await deshacer(r)).outcome).toBe('UNDONE')
    expect(await reversas(r.id)).toHaveLength(1)
    expect((await prisma.stampReward.findUniqueOrThrow({ where: { id: res.rewardIds![0] } })).status).toBe('CANCELLED')
  })

  it('carrera deshacer vs canje: el canje espera la fila del premio y rebota con el premio ya cancelado', async () => {
    await programa({ meta: 10, premio: yoga })
    const c = await cliente()
    await prisma.stampCard.create({ data: { venueId: venueId!, customerId: c, cycle: 1, stampsRequired: 10, stampsEarned: 9 } })
    const r = await llegada({ customerId: c })
    const premio = (await sellar(r)).rewardIds![0]
    const cuenta = await cuentaAbierta(c)
    const aparcada = aparcarLaSiguienteTransaccion(prisma)
    try {
      const deshaciendo = deshacer(r)
      const pid = await aTiempo(aparcada.pid, 8_000, 'deshacer no llegó al commit')
      const canjeando = redeemStampReward(venueId!, cuenta, premio, { origen: { tipo: 'PANEL' } }).then(
        () => 'canjeado',
        (e: Error) => e.message,
      )
      expect(await esperarBloqueado(prisma, { bloqueadoPor: [pid], consulta: /StampReward/ })).not.toBeNull()
      aparcada.soltar()
      expect((await deshaciendo).outcome).toBe('UNDONE')
      expect(await canjeando).toBe('Este premio ya fue canjeado.')
    } finally {
      aparcada.restaurar()
    }
    expect((await prisma.stampReward.findUniqueOrThrow({ where: { id: premio } })).status).toBe('CANCELLED')
    expect(await prisma.orderDiscount.count({ where: { orderId: cuenta } })).toBe(0)
  })

  it('carrera deshacer vs canje: si la reversa sale de otra cartilla, el canje pasa sin esperar y su premio queda respaldado', async () => {
    await programa({ meta: 10, premio: yoga })
    const c = await cliente()
    await prisma.stampCard.create({ data: { venueId: venueId!, customerId: c, cycle: 1, stampsRequired: 10, stampsEarned: 9 } })
    const r = await llegada({ customerId: c })
    const { rewardIds, stampCardId } = await sellar(r)
    expect((await grantStamp(venueId!, c, await venta({ customerId: c }))).granted).toBe(true)
    const cuenta = await cuentaAbierta(c)
    const aparcada = aparcarLaSiguienteTransaccion(prisma)
    try {
      const deshaciendo = deshacer(r)
      await aTiempo(aparcada.pid, 8_000, 'deshacer no llegó al commit')
      await aTiempo(redeemStampReward(venueId!, cuenta, rewardIds![0], { origen: { tipo: 'PANEL' } }), 5_000, 'el canje esperó')
      aparcada.soltar()
      expect((await deshaciendo).outcome).toBe('UNDONE')
    } finally {
      aparcada.restaurar()
    }
    const llena = await prisma.stampCard.findUniqueOrThrow({ where: { id: stampCardId! }, include: { rewards: true } })
    expect(llena.stampsEarned).toBe(10)
    expect(llena.rewards[0].status).toBe('REDEEMED')
  })

  it('r3 #1: la reversa sale de la cartilla B (no la del EARN) y su premio está en una cuenta sin cobrar → 409, B intacta', async () => {
    await programa({ meta: 10 })
    const c = await cliente()
    const r = await llegada({ customerId: c })
    // A: la del EARN, ya sin sellos y con su premio cobrado en otra cuenta. B: llena, con premio.
    const a = await cartillaLlena(c, 1, 0)
    await prisma.stampReward.create({
      data: {
        stampCardId: a.id,
        customerId: c,
        venueId: venueId!,
        rewardType: 'FIXED_AMOUNT',
        rewardValue: 50,
        rewardLabel: 'Una clase gratis',
      },
    })
    await canjeadoEn((await prisma.stampReward.findUniqueOrThrow({ where: { stampCardId: a.id } })).id, await venta({ customerId: c }))
    await prisma.stampEvent.create({
      data: { stampCardId: a.id, venueId: venueId!, reservationId: r.id, type: 'EARN', part: 0, quantity: 1 },
    })
    await prisma.reservation.update({ where: { id: r.id }, data: { stampProcessedAt: new Date() } })
    const b = await cartillaLlena(c, 2)
    const premioB = await prisma.stampReward.create({
      data: {
        stampCardId: b.id,
        customerId: c,
        venueId: venueId!,
        rewardType: 'FIXED_AMOUNT',
        rewardValue: 50,
        rewardLabel: 'Una clase gratis',
      },
    })
    // La CAJERA aplica el premio de B en una cuenta sin cobrar; después RECEPCIÓN deshace la llegada.
    const cuenta = await cuentaAbierta(c)
    await redeemStampReward(venueId!, cuenta, premioB.id, { origen: { tipo: 'PANEL' } })
    expect(await deshacer(r).catch((e: unknown) => e)).toMatchObject({ code: 'CHECK_IN_UNDO_NOT_APPLICABLE', details: { orderId: cuenta } })
    expect(await reserva(r.id)).toMatchObject({ status: 'CHECKED_IN' })
    expect(await reversas(r.id)).toHaveLength(0)
    expect((await prisma.stampCard.findUniqueOrThrow({ where: { id: b.id } })).stampsEarned).toBe(10)
    expect((await prisma.stampReward.findUniqueOrThrow({ where: { id: premioB.id } })).status).toBe('REDEEMED')
  })

  it('r3 #1 a la vez: el canje de B aparcado; el deshacer espera la fila del premio de B y rebota con el freno', async () => {
    await programa({ meta: 10 })
    const c = await cliente()
    const r = await llegada({ customerId: c })
    const a = await cartillaLlena(c, 1, 0)
    await prisma.stampEvent.create({
      data: { stampCardId: a.id, venueId: venueId!, reservationId: r.id, type: 'EARN', part: 0, quantity: 1 },
    })
    await prisma.reservation.update({ where: { id: r.id }, data: { stampProcessedAt: new Date() } })
    const b = await cartillaLlena(c, 2)
    const premioB = await prisma.stampReward.create({
      data: {
        stampCardId: b.id,
        customerId: c,
        venueId: venueId!,
        rewardType: 'FIXED_AMOUNT',
        rewardValue: 50,
        rewardLabel: 'Una clase gratis',
      },
    })
    const cuenta = await cuentaAbierta(c)
    const aparcada = aparcarLaSiguienteTransaccion(prisma)
    let deshacerTermino: unknown
    try {
      const canjeando = redeemStampReward(venueId!, cuenta, premioB.id, { origen: { tipo: 'PANEL' } })
      const pid = await aTiempo(aparcada.pid, 8_000, 'el canje no llegó al commit')
      const deshaciendo = deshacer(r).then(
        v => v,
        (e: unknown) => e,
      )
      expect(await esperarBloqueado(prisma, { bloqueadoPor: [pid], consulta: /StampReward/ })).not.toBeNull()
      aparcada.soltar()
      await canjeando
      deshacerTermino = await deshaciendo
    } finally {
      aparcada.restaurar()
    }
    // Uno de los dos rebota, nunca los dos pasan: el canje ganó, el deshacer se frenó.
    expect(deshacerTermino).toMatchObject({ code: 'CHECK_IN_UNDO_NOT_APPLICABLE', details: { orderId: cuenta } })
    expect((await prisma.stampReward.findUniqueOrThrow({ where: { id: premioB.id } })).status).toBe('REDEEMED')
    expect((await prisma.stampCard.findUniqueOrThrow({ where: { id: b.id } })).stampsEarned).toBe(10)
    expect(await reversas(r.id)).toHaveLength(0)
    expect(await reserva(r.id)).toMatchObject({ status: 'CHECKED_IN' })
  })

  it('deshacer → volver a marcar → sellar: EARN part 1 sin correo; deshacer otra vez → REVERSAL part 1', async () => {
    await programa()
    const r = await llegada()
    expect((await sellar(r)).motivo).toBe('GRANTED')
    await deshacer(r)
    const otra = await volverAMarcar(r, new Date(HOY.getTime() + 5 * 60_000))
    expect((await sellar(otra)).motivo).toBe('GRANTED')
    expect(sendFirstStampEmailIfDue).toHaveBeenCalledTimes(1)
    await deshacer(otra)
    expect((await asientos(r.id)).map(e => [e.type, e.part, e.quantity])).toEqual([
      ['EARN', 0, 1],
      ['REVERSAL', 0, -1],
      ['EARN', 1, 1],
      ['REVERSAL', 1, -1],
    ])
    expect(await sellosDe(r.customerId)).toBe(0)
  })

  it('tope 1: deshacer a las 23:52 y volver a marcar a las 00:05 → la llegada sella el día nuevo y una compra a las 00:10 no suma', async () => {
    await programa({ tope: 1 })
    const r = await llegada({ checkedInAt: NOCHE_2350 })
    expect((await sellar(r)).motivo).toBe('GRANTED')
    await deshacer(r)
    expect((await sellar(await volverAMarcar(r, MADRUGADA_0005))).motivo).toBe('GRANTED')
    expect(await grantStamp(venueId!, r.customerId, await venta({ customerId: r.customerId, soldAt: MADRUGADA_0010 }))).toMatchObject({
      granted: false,
      reason: 'DAILY_LIMIT_REACHED',
    })
  })

  it('tope 2: deshacer y volver a marcar a las 10:00 y 10:05 es UNA visita → otra compra a las 11:00 sí sella', async () => {
    await programa({ tope: 2 })
    const r = await llegada({ checkedInAt: HOY })
    expect((await sellar(r)).motivo).toBe('GRANTED')
    await deshacer(r)
    expect((await sellar(await volverAMarcar(r, new Date(HOY.getTime() + 5 * 60_000)))).motivo).toBe('GRANTED')
    const once = new Date(HOY.getTime() + 60 * 60_000)
    expect((await grantStamp(venueId!, r.customerId, await venta({ customerId: r.customerId, soldAt: once }))).granted).toBe(true)
  })

  it('deshacer ANTES del barrido → no hay sello que quitar; el barrido ya no la lee', async () => {
    await programa()
    const r = await llegada()
    expect((await deshacer(r)).outcome).toBe('UNDONE')
    expect(await reversas(r.id)).toHaveLength(0)
    expect((await reserva(r.id)).stampEligibleAt).toBeNull()
    expect((await sellar(r)).motivo).toBe('SKIPPED')
    expect(await asientos(r.id)).toHaveLength(0)
  })

  it('carrera deshacer vs barrido: con el barrido aparcado tras sellar, el deshacer espera al cliente y deja EARN + REVERSAL', async () => {
    await programa()
    const r = await llegada()
    const aparcada = aparcarLaSiguienteTransaccion(prisma)
    try {
      const sellando = sellar(r)
      const pid = await aTiempo(aparcada.pid, 8_000, 'sellar no llegó al commit')
      const deshaciendo = deshacer(r)
      expect(await esperarBloqueado(prisma, { bloqueadoPor: [pid], consulta: /pg_advisory_xact_lock/ })).not.toBeNull()
      aparcada.soltar()
      expect((await sellando).motivo).toBe('GRANTED')
      expect((await deshaciendo).outcome).toBe('UNDONE')
    } finally {
      aparcada.restaurar()
    }
    expect((await asientos(r.id)).map(e => e.type)).toEqual(['EARN', 'REVERSAL'])
    expect(await sellosDe(r.customerId)).toBe(0)
  })

  it('carrera deshacer vs barrido: con el deshacer aparcado, el barrido salta sin esperar ni escribir; después ya no la sella', async () => {
    await programa()
    const r = await llegada()
    const aparcada = aparcarLaSiguienteTransaccion(prisma)
    try {
      const deshaciendo = deshacer(r)
      await aTiempo(aparcada.pid, 8_000, 'deshacer no llegó al commit')
      const antes = await marca(r.id)
      expect((await aTiempo(sellar(r), 3_000, 'el barrido esperó al deshacer')).motivo).toBe('SKIPPED')
      expect(await marca(r.id)).toEqual(antes)
      aparcada.soltar()
      expect((await deshaciendo).outcome).toBe('UNDONE')
    } finally {
      aparcada.restaurar()
    }
    expect((await sellar(r)).motivo).toBe('SKIPPED')
    expect(await asientos(r.id)).toHaveLength(0)
  })

  it('un 40P01 en la primera vuelta → el deshacer se repite ENTERO y deja una sola REVERSAL', async () => {
    await programa()
    const r = await llegada()
    await sellar(r)
    let primera = true
    const res = await withDeadlockRetry(
      async tx => {
        const hecho = await undoCheckInConSello(tx, cmd(r))
        if (primera) {
          primera = false
          throw Object.assign(new Error('deadlock detected'), { code: '40P01' })
        }
        return hecho
      },
      { etiqueta: 'undoCheckIn', ...PRESUPUESTO_DEL_SELLO },
    )
    expect(res.outcome).toBe('UNDONE')
    expect(await reversas(r.id)).toHaveLength(1)
    expect(await sellosDe(r.customerId)).toBe(0)
    expect(
      await prisma.activityLog.count({ where: { venueId, action: 'STAMP_REVERSED', data: { path: ['reservationId'], equals: r.id } } }),
    ).toBe(1)
  })

  it('el deshacer de un pase (undoCheckIn, sin sellos) borra la marca y no escribe en el libro', async () => {
    await programa()
    const r = await llegada()
    await withDeadlockRetry(tx => undoCheckIn(tx, cmd(r)), { etiqueta: 'prueba' })
    expect((await reserva(r.id)).stampEligibleAt).toBeNull()
    expect((await sellar(r)).motivo).toBe('SKIPPED')
    expect(await asientos(r.id)).toHaveLength(0)
  })

  it('una llegada que corrigió un «No asistió» → el 409 de hoy, sin tocar sellos', async () => {
    await programa()
    const r = await llegada()
    await sellar(r)
    await prisma.reservationNoShowCorrection.create({
      data: { venueId: venueId!, reservationId: r.id, source: 'DASHBOARD', plan: {}, pending: [] },
    })
    expect(await deshacer(r).catch((e: unknown) => e)).toMatchObject({
      code: 'CHECK_IN_UNDO_NOT_APPLICABLE',
      message: 'Esta llegada corrigió un “No asistió”; no se puede deshacer el check-in.',
    })
    expect(await reversas(r.id)).toHaveLength(0)
    expect(await sellosDe(r.customerId)).toBe(1)
  })
})

describe('el barrido de llegadas (S7, Postgres real)', () => {
  /** Una transacción abierta con su pid, para saber a quién espera el barrido. */
  const tomada = (sql: (tx: Prisma.TransactionClient) => Promise<unknown>) => {
    let pid = 0
    const otra = txAbierta(async tx => {
      pid = Number((await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`)[0].pid)
      await sql(tx)
    })
    return { ...otra, pid: () => pid }
  }

  it('inanición: las 100 del frente fallan (se apartan) → la 101.ª se intenta en la misma vuelta', async () => {
    // Al frente de toda la fila (marcas de 2020) y sin cliente: sólo las decide el `sellar` de la prueba.
    const base = new Date('2020-01-01T00:00:00Z').getTime()
    const prefijo = `FRENTE-${sello}-`
    await prisma.reservation.createMany({
      data: Array.from({ length: 101 }, (_, i) => {
        const at = new Date(base + i * 1000)
        return {
          venueId: venueId!,
          confirmationCode: `${prefijo}${String(i).padStart(3, '0')}`,
          startsAt: at,
          endsAt: at,
          blockedEndsAt: at,
          duration: 60,
          status: 'CHECKED_IN' as const,
          checkedInAt: at,
          stampEligibleAt: at,
        }
      }),
    })
    const filas = await prisma.reservation.findMany({
      where: { venueId, confirmationCode: { startsWith: prefijo } },
      select: { id: true, confirmationCode: true },
      orderBy: { confirmationCode: 'asc' },
      take: 101,
    })
    const sana = filas[100].id
    const fallan = new Set(filas.slice(0, 100).map(f => f.id))
    const intentos: string[] = []
    try {
      await barrerLlegadasConSello({
        sellar: async (v, id, generacion, ahora) => {
          intentos.push(id)
          if (fallan.has(id)) throw new Error('falla siempre')
          if (id === sana) return { motivo: 'SKIPPED' }
          return sellarLlegada(v, id, generacion, ahora)
        },
      })
      expect(intentos).toContain(sana)
      expect(intentos.filter(id => fallan.has(id))).toHaveLength(100)
    } finally {
      await prisma.reservation.updateMany({
        where: { venueId, confirmationCode: { startsWith: prefijo } },
        data: { stampProcessedAt: new Date() },
      })
    }
  })

  it('sella una llegada pendiente y cierra la que no da sello (NOT_PACKAGE) en la misma vuelta', async () => {
    await programa()
    const buena = await llegada()
    const sinPaquete = await llegada({ pagada: false })
    await barrerLlegadasConSello()
    expect(await earnsDeLaLlegada(buena.id)).toHaveLength(1)
    expect((await marca(buena.id)).stampProcessedAt).toBeInstanceOf(Date)
    expect(await earnsDeLaLlegada(sinPaquete.id)).toHaveLength(0)
    expect((await marca(sinPaquete.id)).stampProcessedAt).toBeInstanceOf(Date)
  })

  it('lock_timeout: la ficha del cliente tomada → a ~1 s falla (55P03, 57014 o la tx vencida), suelta la reserva y se aparta 10 min; «Completar» entra en ≤ 1.5 s', async () => {
    await programa()
    const r = await llegada() // sin cartilla: abrirla pide KEY SHARE de la ficha del cliente
    const antes = (await marca(r.id)).stampEligibleAt!
    const otra = tomada(tx => tx.$queryRaw`SELECT id FROM "Customer" WHERE id = ${r.customerId} FOR UPDATE`)
    let vuelta: Awaited<ReturnType<typeof barrerLlegadasConSello>>
    try {
      await aTiempo(otra.tomada, 5_000, 'no tomó la ficha')
      const barriendo = barrerLlegadasConSello()
      expect(await esperarBloqueado(prisma, { bloqueadoPor: [otra.pid()], consulta: /.*/, ms: 5_000 })).not.toBeNull()
      // RECEPCIÓN toca «Completar» mientras el barrido espera la ficha con la reserva tomada.
      const t0 = Date.now()
      await aTiempo(
        prisma.reservation.update({ where: { id: r.id }, data: { status: 'COMPLETED' } }),
        3_000,
        '«Completar» se quedó esperando',
      )
      expect(Date.now() - t0).toBeLessThanOrEqual(1_500)
      vuelta = await aTiempo(barriendo, 10_000, 'el barrido no terminó')
    } finally {
      otra.soltar()
      await otra.fin
    }
    expect(vuelta.fallidas).toBeGreaterThanOrEqual(1)
    expect(await earnsDeLaLlegada(r.id)).toHaveLength(0)
    const despues = await marca(r.id)
    expect(despues.stampProcessedAt).toBeNull()
    expect(despues.stampEligibleAt!.getTime()).toBeGreaterThan(antes.getTime()) // apartada (código r4 #1)
    // Suelta la ficha: la vuelta de cuando le toca la sella (una llegada «Completada» sigue siendo llegada).
    await barrerLlegadasConSello({ reloj: () => Date.now() + ESPERA_TRAS_FALLA_MS })
    expect(await earnsDeLaLlegada(r.id)).toHaveLength(1)
  })

  it('dirección A: la config del programa bajo un candado (LOCK TABLE en otra tx) → sellarLlegada falla en ≤ 2.5 s sin sellar, y el barrido la aparta 10 min', async () => {
    await programa()
    const r = await llegada()
    // Sólo esta llegada pasa por `sellarLlegada`: las pendientes de otras pruebas no esperan la tabla.
    const soloEsta: typeof sellarLlegada = async (v, id, generacion, ahora) =>
      id === r.id ? sellarLlegada(v, id, generacion, ahora) : { motivo: 'SKIPPED' }
    const otra = tomada(tx => tx.$executeRaw`LOCK TABLE "LoyaltyConfig" IN ACCESS EXCLUSIVE MODE`)
    let vuelta: Awaited<ReturnType<typeof barrerLlegadasConSello>>
    let t1 = 0
    try {
      await aTiempo(otra.tomada, 5_000, 'no tomó la tabla de la config')
      const t0 = Date.now()
      const error = await aTiempo(
        sellar(r).then(
          () => null,
          (e: unknown) => e,
        ),
        2_500,
        'sellarLlegada se quedó esperando la config',
      )
      expect(error).toBeInstanceOf(Error)
      expect(Date.now() - t0).toBeLessThanOrEqual(2_500)
      t1 = Date.now()
      vuelta = await aTiempo(barrerLlegadasConSello({ sellar: soloEsta }), 5_000, 'el barrido se quedó esperando la config')
    } finally {
      otra.soltar()
      await otra.fin
    }
    expect(vuelta.fallidas).toBe(1)
    expect(await earnsDeLaLlegada(r.id)).toHaveLength(0)
    const despues = await marca(r.id)
    expect(despues.stampProcessedAt).toBeNull()
    expect(despues.stampEligibleAt!.getTime()).toBeGreaterThanOrEqual(t1 + ESPERA_TRAS_FALLA_MS) // apartada 10 min
    // Ya sin el candado, la vuelta de cuando le toca la sella.
    await barrerLlegadasConSello({ sellar: soloEsta, reloj: () => Date.now() + ESPERA_TRAS_FALLA_MS })
    expect(await earnsDeLaLlegada(r.id)).toHaveLength(1)
  })

  it('código r4 #1: tras una falla la marca queda ~10 min en el futuro; la vuelta siguiente no la lee hasta que toca, y entonces la sella', async () => {
    await programa()
    const r = await llegada()
    const intentos: boolean[] = []
    // Sólo esta llegada pasa por `sellarLlegada`: las pendientes de otras pruebas no cuentan.
    const conFalla =
      (falla: boolean): typeof sellarLlegada =>
      async (v, id, generacion, ahora) => {
        if (id !== r.id) return { motivo: 'SKIPPED' }
        intentos.push(falla)
        if (falla) throw new Error('falla rápido')
        return sellarLlegada(v, id, generacion, ahora)
      }
    const t0 = Date.now()
    expect((await barrerLlegadasConSello({ sellar: conFalla(true) })).fallidas).toBeGreaterThanOrEqual(1)
    const apartada = (await marca(r.id)).stampEligibleAt!.getTime()
    expect(apartada).toBeGreaterThanOrEqual(t0 + ESPERA_TRAS_FALLA_MS)
    expect(apartada).toBeLessThanOrEqual(Date.now() + ESPERA_TRAS_FALLA_MS)
    await barrerLlegadasConSello({ sellar: conFalla(false) })
    expect(intentos).toEqual([true]) // todavía no le toca: la vuelta ni la leyó
    await barrerLlegadasConSello({ sellar: conFalla(false), reloj: () => Date.now() + ESPERA_TRAS_FALLA_MS })
    expect(intentos).toEqual([true, false])
    expect(await earnsDeLaLlegada(r.id)).toHaveLength(1)
  })

  it('r1 #1: la escritura que la aparta, con la reserva tomada por otra tx, falla en ~1 s y el barrido no se cuelga', async () => {
    await programa()
    const r = await llegada()
    const antes = await marca(r.id)
    const otra = tomada(tx => tx.$queryRaw`SELECT id FROM "Reservation" WHERE id = ${r.id} FOR UPDATE`)
    try {
      await aTiempo(otra.tomada, 5_000, 'no tomó la reserva')
      const t0 = Date.now()
      const vuelta = await aTiempo(
        barrerLlegadasConSello({
          sellar: async (v, id, generacion, ahora) => {
            if (id === r.id) throw new Error('falla rápido')
            return sellarLlegada(v, id, generacion, ahora)
          },
        }),
        8_000,
        'el barrido se colgó en la escritura que la aparta',
      )
      expect(Date.now() - t0).toBeLessThan(4_000)
      expect(vuelta.fallidas).toBeGreaterThanOrEqual(1)
    } finally {
      otra.soltar()
      await otra.fin
    }
    expect(await marca(r.id)).toEqual(antes) // no se pudo mover: sigue donde estaba, abierta
    await barrerLlegadasConSello()
    expect(await earnsDeLaLlegada(r.id)).toHaveLength(1)
  })

  it('generación: leída, deshecha, vuelta a marcar y el programa apagado en medio → SKIPPED sin escribir; la siguiente vuelta decide con la config nueva', async () => {
    await programa()
    const r = await llegada()
    let nueva: Date | null = null
    const vuelta = await barrerLlegadasConSello({
      sellar: async (v, id, generacion, ahora) => {
        if (id === r.id) {
          await deshacer(r)
          nueva = (await volverAMarcar(r, new Date(HOY.getTime() + 10 * 60_000))).stampEligibleAt
          await programa({ stampsEnabled: false })
        }
        return sellarLlegada(v, id, generacion, ahora)
      },
    })
    expect(vuelta.saltadas).toBeGreaterThanOrEqual(1)
    expect(await earnsDeLaLlegada(r.id)).toHaveLength(0)
    expect(await marca(r.id)).toMatchObject({ stampEligibleAt: nueva, stampProcessedAt: null })
    await barrerLlegadasConSello()
    expect(await earnsDeLaLlegada(r.id)).toHaveLength(0)
    expect((await marca(r.id)).stampProcessedAt).toBeInstanceOf(Date) // cerrada STAMPS_DISABLED
  })

  it('generación (código r3 #2): deshacer y volver a marcar en el MISMO milisegundo de la marca (escritor real); si el intento viejo falla, la escritura que lo aparta no mueve la llegada nueva', async () => {
    await programa()
    const r = await llegada()
    let nueva: Awaited<ReturnType<typeof volverAMarcarConElReloj>> | null = null
    await barrerLlegadasConSello({
      sellar: async (v, id, generacion, ahora) => {
        if (id !== r.id) return sellarLlegada(v, id, generacion, ahora)
        await deshacer(r)
        nueva = await volverAMarcarConElReloj(r, r.stampEligibleAt) // la marca nueva sale idéntica a la vieja
        throw new Error('se cayó a media vuelta')
      },
    })
    expect(await marca(r.id)).toMatchObject({ stampEligibleAt: r.stampEligibleAt, stampProcessedAt: null }) // no se apartó
    expect(nueva).toMatchObject({ stampEligibleAt: r.stampEligibleAt, stampGeneration: 1 })
  })

  it('cruce con deshacer: con el deshacer aparcado (cliente y reserva tomados), el barrido la salta sin esperar y sin escribir', async () => {
    await programa()
    const r = await llegada()
    const antes = await marca(r.id)
    const aparcada = aparcarLaSiguienteTransaccion(prisma)
    try {
      const deshaciendo = deshacer(r)
      await aTiempo(aparcada.pid, 8_000, 'deshacer no llegó al commit')
      aparcada.restaurar()
      await aTiempo(barrerLlegadasConSello(), 5_000, 'el barrido esperó al deshacer')
      expect(await marca(r.id)).toEqual(antes)
      aparcada.soltar()
      expect((await deshaciendo).outcome).toBe('UNDONE')
    } finally {
      aparcada.restaurar()
    }
    expect(await earnsDeLaLlegada(r.id)).toHaveLength(0)
    expect((await reserva(r.id)).stampEligibleAt).toBeNull()
  })

  it('dos barridos a la vez (otra instancia aparcada tras sellar): éste la salta (SKIP LOCKED) y queda UN sello', async () => {
    await programa()
    const r = await llegada()
    const aparcada = aparcarLaSiguienteTransaccion(prisma)
    try {
      const otraInstancia = sellar(r)
      await aTiempo(aparcada.pid, 8_000, 'la otra instancia no llegó al commit')
      aparcada.restaurar()
      await aTiempo(barrerLlegadasConSello(), 5_000, 'el barrido esperó a la otra instancia')
      aparcada.soltar()
      expect((await otraInstancia).motivo).toBe('GRANTED')
    } finally {
      aparcada.restaurar()
    }
    expect(await earnsDeLaLlegada(r.id)).toHaveLength(1)
  })

  it('r1 #6: el canje REAL aparcado con la reserva tomada → el barrido la salta (SKIPPED) sin escribir; al guardarse el canje, la siguiente vuelta sella', async () => {
    await programa()
    const r = await llegada({ pagada: false })
    const canjear = await prepararCanje(r.customerId, r.id)
    const antes = await marca(r.id)
    const aparcada = aparcarLaSiguienteTransaccion(prisma)
    try {
      const canjeando = canjear()
      await aTiempo(aparcada.pid, 8_000, 'el canje no llegó al commit')
      aparcada.restaurar()
      const vuelta = await aTiempo(barrerLlegadasConSello(), 5_000, 'el barrido esperó al canje')
      expect(vuelta.saltadas).toBeGreaterThanOrEqual(1)
      expect(await marca(r.id)).toEqual(antes)
      aparcada.soltar()
      expect((await canjeando).redeemed).toBe(true)
    } finally {
      aparcada.soltar()
      aparcada.restaurar()
    }
    await barrerLlegadasConSello()
    expect(await earnsDeLaLlegada(r.id)).toHaveLength(1)
  })

  it('r1 #6: cerrada NOT_PACKAGE y el canje REAL llega tarde → el canje reabre la marca y la siguiente vuelta sella', async () => {
    await programa()
    const r = await llegada({ pagada: false })
    await barrerLlegadasConSello()
    expect((await marca(r.id)).stampProcessedAt).toBeInstanceOf(Date)
    expect(await earnsDeLaLlegada(r.id)).toHaveLength(0)
    const { stampGeneration } = await marca(r.id)
    const canjear = await prepararCanje(r.customerId, r.id)
    expect((await canjear()).redeemed).toBe(true)
    // La reabrió el canje, no la prueba, y sin tocar la generación (código r3 #2): es la misma llegada.
    expect(await marca(r.id)).toMatchObject({ stampProcessedAt: null, stampGeneration })
    await barrerLlegadasConSello()
    expect(await earnsDeLaLlegada(r.id)).toHaveLength(1)
  })

  it('el proceso muere a media transacción → ni sello ni cierre, y la siguiente vuelta la decide', async () => {
    await programa()
    const r = await llegada()
    const aparcada = aparcarLaSiguienteTransaccion(prisma)
    try {
      const sellando = sellar(r).catch((e: unknown) => e)
      const pid = await aTiempo(aparcada.pid, 8_000, 'sellar no llegó al commit')
      aparcada.restaurar()
      await prisma.$queryRaw`SELECT pg_terminate_backend(${pid}::int)` // el proceso que sellaba muere
      aparcada.soltar()
      await sellando
    } finally {
      aparcada.restaurar()
    }
    expect(await earnsDeLaLlegada(r.id)).toHaveLength(0)
    expect((await marca(r.id)).stampProcessedAt).toBeNull()
    await barrerLlegadasConSello()
    expect(await earnsDeLaLlegada(r.id)).toHaveLength(1)
  })
})
