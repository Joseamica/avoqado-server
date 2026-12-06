/**
 * Tarjeta de sellos, fase 3 (hz:ca384958:D4), tarea S3: `sellarLlegada` contra Postgres real.
 *
 * La llegada a una clase pagada con paquete, marcada (`stampEligibleAt`), la procesa el barrido: decide, sella y cierra
 * (`stampProcessedAt`) en UNA transacción. Es una cola que nunca hace esperar a nadie: la reserva con `SKIP LOCKED` y por su
 * generación (`checkedInAt`), el cliente con `pg_try_advisory_xact_lock`, y `lock_timeout` de 1 s para todo lo demás.
 */
import '../../__helpers__/integration-setup'
import prisma from '@/utils/prismaClient'
import { Prisma, StampEventType } from '@prisma/client'

jest.mock('@/services/wallet/notifyPassUpdated.service', () => ({ notifyCustomerPassUpdated: jest.fn() }))
jest.mock('@/services/wallet/firstStampEmail.service', () => ({ sendFirstStampEmailIfDue: jest.fn() }))

import { sellarLlegada } from '@/services/wallet/selloDeLlegada.service'
import { grantStamp } from '@/services/wallet/stampLedger.service'
import { sendFirstStampEmailIfDue } from '@/services/wallet/firstStampEmail.service'
import { topeDelDiaAlcanzado } from '@/services/shared/loyaltyOnLateCustomer'
import { undoNoShow } from '@/services/reservation/undoNoShow.service'
import { aTiempo, aparcarLaSiguienteTransaccion } from '@tests/__helpers__/candadosDePostgres'

const TZ = 'America/Mexico_City'
/** 3-dic-2026 a las 10:00 en el negocio (UTC−6). */
const HOY = new Date('2026-12-03T16:00:00Z')
const AYER = new Date('2026-12-02T16:00:00Z')
/** 3-dic 23:50 y 4-dic 00:10 en el negocio: días distintos. */
const NOCHE_2350 = new Date('2026-12-04T05:50:00Z')
const MADRUGADA_0010 = new Date('2026-12-04T06:10:00Z')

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
  return { id: r.id, customerId: customerId as string, checkedInAt }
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

const sellar = (r: { id: string; checkedInAt: Date }) => sellarLlegada(venueId!, r.id, r.checkedInAt, new Date())
const earnsDeLaLlegada = (reservationId: string) => prisma.stampEvent.findMany({ where: { reservationId, type: StampEventType.EARN } })
const sellosDe = async (customerId: string) =>
  (await prisma.stampCard.aggregate({ where: { venueId, customerId }, _sum: { stampsEarned: true } }))._sum.stampsEarned ?? 0
const marca = (id: string) =>
  prisma.reservation.findUniqueOrThrow({ where: { id }, select: { stampEligibleAt: true, stampProcessedAt: true, updatedAt: true } })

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
    expect((await sellarLlegada(venueId!, r.id, new Date(r.checkedInAt.getTime() + 1), new Date())).motivo).toBe('SKIPPED')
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

  it('lock_timeout: con la ficha del cliente tomada (FOR UPDATE), falla con 55P03 en ~1 s y no deja nada', async () => {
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
      expect(String((error as Error | null)?.message)).toMatch(/55P03|lock timeout/)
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
