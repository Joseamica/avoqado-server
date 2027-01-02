/**
 * Tarjeta de sellos, fase 3 (hz:ca384958:D4), tarea S2: el conteo de VISITAS del día y el freno del núcleo de reversa, contra
 * Postgres real.
 *
 * `visitasDelDia` es la ÚNICA cuenta del tope del día de ventas y llegadas: la parte 0 de cada venta + cada reserva con sello de
 * llegada, UNA vez, en el día del NEGOCIO, hasta `hasta`. Con filtros de Prisma (sin SQL crudo, r3 #2) y `groupBy` en Postgres
 * (sin `distinct` en memoria, r4 #1). Debe dar lo mismo con la sesión en UTC o en la zona de México.
 *
 * `quitarSellosEnTx` con `frenarPremioEnCuentaSinCobrar` (sólo deshacer la llegada, r3 #1): si la regla de niveles saca el sello
 * de una cartilla cuyo premio está canjeado en una cuenta sin cobrar, lanza el freno y no escribe nada. Sin la opción (la
 * devolución) se comporta como hoy.
 */
import '../../__helpers__/integration-setup'
import prisma from '@/utils/prismaClient'
import { Prisma, StampEventType } from '@prisma/client'

jest.mock('@/services/wallet/notifyPassUpdated.service', () => ({ notifyCustomerPassUpdated: jest.fn() }))
jest.mock('@/services/wallet/firstStampEmail.service', () => ({ sendFirstStampEmailIfDue: jest.fn() }))

import { quitarSellosEnTx, visitasDelDia } from '@/services/wallet/stampLedger.service'
import { withDeadlockRetry } from '@/utils/serializableRetry'
import { ConflictError } from '@/errors/AppError'

const TZ = 'America/Mexico_City'
/** Hoy en el negocio: 3-dic-2026 a mediodía en México (UTC−6). Su día va de 06:00Z del 3 a 05:59:59.999Z del 4. */
const REF = new Date('2026-12-03T18:00:00Z')
const HOY = new Date('2026-12-03T16:00:00Z')
/** Ayer a las 23:59 en la zona del negocio. */
const AYER_2359 = new Date('2026-12-03T05:59:00Z')

const sello = `${Date.now()}${Math.random().toString(36).slice(2, 6)}`
let orgId: string | undefined
let venueId: string | undefined
let n = 0

async function cliente(): Promise<string> {
  return (await prisma.customer.create({ data: { venueId: venueId!, firstName: `Visitas ${++n}` } })).id
}

async function cartilla(customerId: string, extra: Partial<Prisma.StampCardUncheckedCreateInput> = {}): Promise<string> {
  const cycle = (await prisma.stampCard.count({ where: { venueId, customerId } })) + 1
  return (
    await prisma.stampCard.create({
      data: { venueId: venueId!, customerId, cycle, stampsRequired: 10, stampsEarned: 0, ...extra },
    })
  ).id
}

async function venta(paymentStatus: 'PAID' | 'PENDING' = 'PAID'): Promise<string> {
  return (
    await prisma.order.create({
      data: {
        venueId: venueId!,
        orderNumber: `ORD-VISITAS-${sello}-${++n}`,
        subtotal: 50,
        taxAmount: 0,
        total: 50,
        status: paymentStatus === 'PAID' ? 'COMPLETED' : 'PENDING',
        paymentStatus,
      },
    })
  ).id
}

type Asiento = { orderId?: string | null; reservationId?: string | null }
async function evento(stampCardId: string, a: Asiento & { type?: StampEventType; part?: number; quantity?: number; createdAt?: Date }) {
  await prisma.stampEvent.create({
    data: {
      stampCardId,
      venueId: venueId!,
      type: a.type ?? StampEventType.EARN,
      part: a.part ?? 0,
      quantity: a.quantity ?? 1,
      orderId: a.orderId ?? null,
      reservationId: a.reservationId ?? null,
      createdAt: a.createdAt ?? HOY,
    },
  })
}

const reserva = () => `cres${sello}${++n}`.slice(0, 25)

/** La cuenta con la sesión de Postgres en la zona dada: no debe cambiar nada (los filtros son de Prisma, no SQL crudo). */
async function contarEnZona(zona: 'UTC' | typeof TZ, a: { customerId: string; hasta?: number; sinReservaId?: string }) {
  return prisma.$transaction(async tx => {
    await tx.$executeRawUnsafe(`SET LOCAL TIME ZONE '${zona}'`)
    return visitasDelDia(tx, {
      venueId: venueId!,
      customerId: a.customerId,
      tz: TZ,
      ref: REF,
      hasta: a.hasta ?? 10,
      sinReservaId: a.sinReservaId,
    })
  })
}

async function contar(a: { customerId: string; hasta?: number; sinReservaId?: string }): Promise<number> {
  const utc = await contarEnZona('UTC', a)
  const mexico = await contarEnZona(TZ, a)
  // r3 #2: la misma cuenta con la sesión en UTC (producción) y en la zona de México (la base local).
  expect(mexico).toBe(utc)
  return utc
}

beforeAll(async () => {
  orgId = (
    await prisma.organization.create({
      data: { name: `ITEST Visitas ${sello}`, email: `itest-visitas-${sello}@test.com`, phone: '5550000000' },
    })
  ).id
  venueId = (
    await prisma.venue.create({
      data: { name: `itest-visitas-${sello}`, slug: `itest-visitas-${sello}`, organizationId: orgId, timezone: TZ },
    })
  ).id
})

afterAll(async () => {
  // 🔴 Sin fixture no se limpia NADA: un filtro con venueId undefined borraría tablas enteras.
  if (!venueId || !orgId) return
  await prisma.walletPassOutbox.deleteMany({ where: { venueId } })
  await prisma.stampReward.deleteMany({ where: { venueId } })
  await prisma.stampEvent.deleteMany({ where: { venueId } })
  await prisma.stampCard.deleteMany({ where: { venueId } })
  await prisma.orderDiscount.deleteMany({ where: { order: { venueId } } })
  await prisma.order.deleteMany({ where: { venueId } })
  await prisma.customer.deleteMany({ where: { venueId } })
  await prisma.venue.deleteMany({ where: { id: venueId } })
  await prisma.organization.deleteMany({ where: { id: orgId } })
  await prisma.$disconnect()
})

describe('visitasDelDia (Postgres real)', () => {
  it('2 ventas el mismo día → 2', async () => {
    const c = await cliente()
    const card = await cartilla(c)
    await evento(card, { orderId: await venta() })
    await evento(card, { orderId: await venta() })
    expect(await contar({ customerId: c })).toBe(2)
  })

  it('101 llegadas distintas: con hasta 102 → 101 y con hasta 5 → 5 (exacto y acotado, r4 #1)', async () => {
    const c = await cliente()
    const card = await cartilla(c)
    await prisma.stampEvent.createMany({
      data: Array.from({ length: 101 }, () => ({
        stampCardId: card,
        venueId: venueId!,
        type: StampEventType.EARN,
        part: 0,
        quantity: 1,
        reservationId: reserva(),
        createdAt: HOY,
      })),
    })
    expect(await contar({ customerId: c, hasta: 102 })).toBe(101)
    expect(await contar({ customerId: c, hasta: 5 })).toBe(5)
  })

  it('una llegada deshecha y vuelta a sellar (EARN 0, REVERSAL 0, EARN 1) es UNA visita; sin esa reserva → 0', async () => {
    const c = await cliente()
    const card = await cartilla(c)
    const r = reserva()
    await evento(card, { reservationId: r, part: 0 })
    await evento(card, { reservationId: r, part: 0, type: StampEventType.REVERSAL, quantity: -1 })
    await evento(card, { reservationId: r, part: 1 })
    expect(await contar({ customerId: c })).toBe(1)
    expect(await contar({ customerId: c, sinReservaId: r })).toBe(0)
  })

  it('una venta con promo de 2 partes es UNA visita', async () => {
    const c = await cliente()
    const card1 = await cartilla(c)
    const card2 = await cartilla(c)
    const o = await venta()
    await evento(card1, { orderId: o, part: 0 })
    await evento(card2, { orderId: o, part: 1 })
    expect(await contar({ customerId: c })).toBe(1)
  })

  // hz:57ef22f9:D11 — cobró mal, devolvió y volvió a cobrar el mismo día: el cliente se quedaba sin su sello.
  it('una venta cuyo sello ya se quitó no es la visita de hoy; la otra, sin devolver, sí', async () => {
    const c = await cliente()
    const card = await cartilla(c)
    const devuelta = await venta()
    await evento(card, { orderId: devuelta })
    await evento(card, { orderId: devuelta, type: StampEventType.REVERSAL, quantity: -1 })
    expect(await contar({ customerId: c })).toBe(0)
    await evento(card, { orderId: await venta() })
    expect(await contar({ customerId: c })).toBe(1)
  })

  it('una llegada deshecha no es la visita de hoy; con varias, se cuentan sólo las que siguen', async () => {
    const c = await cliente()
    const card = await cartilla(c)
    const deshecha = reserva()
    await evento(card, { reservationId: deshecha })
    await evento(card, { reservationId: deshecha, type: StampEventType.REVERSAL, quantity: -1 })
    expect(await contar({ customerId: c, hasta: 1 })).toBe(0)
    await evento(card, { reservationId: reserva() })
    expect(await contar({ customerId: c, hasta: 1 })).toBe(1)
    expect(await contar({ customerId: c })).toBe(1)
  })

  it('si la reversa no pudo quitar nada (0 sellos), la venta sigue contando: el cliente conserva lo que ganó', async () => {
    const c = await cliente()
    const card = await cartilla(c)
    const o = await venta()
    await evento(card, { orderId: o })
    await evento(card, { orderId: o, type: StampEventType.REVERSAL, quantity: 0 })
    expect(await contar({ customerId: c })).toBe(1)
  })

  it('el sello de una venta que se borró (sin orderId) sigue contando', async () => {
    const c = await cliente()
    const card = await cartilla(c)
    await evento(card, {})
    expect(await contar({ customerId: c })).toBe(1)
  })

  it('un EARN de ayer a las 23:59 en la zona del negocio no cuenta hoy (venta ni llegada)', async () => {
    const c = await cliente()
    const card = await cartilla(c)
    await evento(card, { orderId: await venta(), createdAt: AYER_2359 })
    await evento(card, { reservationId: reserva(), createdAt: AYER_2359 })
    expect(await contar({ customerId: c })).toBe(0)
  })

  it('un ADJUST no cuenta', async () => {
    const c = await cliente()
    const card = await cartilla(c)
    await evento(card, { type: StampEventType.ADJUST, quantity: 3 })
    expect(await contar({ customerId: c })).toBe(0)
  })

  it('ventas y llegadas se suman, sin pasar de hasta; las de otra clienta no cuentan', async () => {
    const c = await cliente()
    const card = await cartilla(c)
    const otra = await cartilla(await cliente())
    await evento(card, { orderId: await venta() })
    await evento(card, { reservationId: reserva() })
    await evento(card, { reservationId: reserva() })
    await evento(otra, { orderId: await venta() })
    await evento(otra, { reservationId: reserva() })
    expect(await contar({ customerId: c })).toBe(3)
    expect(await contar({ customerId: c, hasta: 2 })).toBe(2)
    expect(await contar({ customerId: c, hasta: 1 })).toBe(1)
  })
})

describe('quitarSellosEnTx · freno del premio en una cuenta sin cobrar (r3 #1)', () => {
  /**
   * La cartilla A del sello original ya no tiene sellos; la regla de niveles saca el sello de B (llena, premio canjeado en una
   * cuenta SIN cobrar). Con el freno → ConflictError y nada escrito. Sin él (la devolución) → igual que hoy: B pierde el sello y
   * lo cobrado no se quita.
   */
  async function escenario() {
    const c = await cliente()
    const a = await cartilla(c, { stampsRequired: 3, stampsEarned: 0, completedAt: new Date('2026-11-20T18:00:00Z') })
    const b = await cartilla(c, { stampsRequired: 3, stampsEarned: 3, completedAt: new Date('2026-12-01T18:00:00Z') })
    await cartilla(c, { stampsRequired: 3, stampsEarned: 0 })
    const cuenta = await venta('PENDING')
    const descuento = await prisma.orderDiscount.create({
      data: { orderId: cuenta, name: 'Premio de sellos', type: 'FIXED_AMOUNT', value: 50, amount: 50 },
    })
    await prisma.stampReward.create({
      data: {
        stampCardId: b,
        customerId: c,
        venueId: venueId!,
        status: 'REDEEMED',
        rewardType: 'FIXED_AMOUNT',
        rewardValue: 50,
        rewardLabel: 'Un café gratis',
        redeemedAt: new Date(),
        orderDiscountId: descuento.id,
      },
    })
    return { c, a, b, cuenta }
  }

  const quitar = (c: string, a: string, asiento: { orderId: string } | { reservationId: string }, frenar?: boolean) =>
    withDeadlockRetry(
      async tx => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${venueId!}), hashtext(${c}))`
        return quitarSellosEnTx(tx, {
          venueId: venueId!,
          customerId: c,
          cartillaOriginalId: a,
          cantidad: 1,
          asiento,
          parteInicial: 0,
          frenarPremioEnCuentaSinCobrar: frenar,
        })
      },
      { etiqueta: 'prueba-visitasDelDia' },
    )

  it('con el freno: ConflictError con el texto y la cuenta, y nada escrito', async () => {
    const { c, a, b, cuenta } = await escenario()
    const r = reserva()
    const error = await quitar(c, a, { reservationId: r }, true).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(ConflictError)
    expect((error as ConflictError).message).toBe('Quita el premio de la cuenta antes de deshacer la llegada.')
    expect((error as ConflictError).code).toBe('CHECK_IN_UNDO_NOT_APPLICABLE')
    expect((error as ConflictError).details).toEqual({ orderId: cuenta })
    expect(await prisma.stampEvent.count({ where: { venueId, reservationId: r } })).toBe(0)
    expect((await prisma.stampCard.findUniqueOrThrow({ where: { id: b } })).stampsEarned).toBe(3)
    expect((await prisma.stampReward.findUniqueOrThrow({ where: { stampCardId: b } })).status).toBe('REDEEMED')
  })

  it('con el freno y la cuenta ya cobrada: quita el sello de B y el premio se queda', async () => {
    const { c, a, b, cuenta } = await escenario()
    await prisma.order.update({ where: { id: cuenta }, data: { paymentStatus: 'PAID', status: 'COMPLETED' } })
    const r = reserva()
    expect(await quitar(c, a, { reservationId: r }, true)).toBe(1)
    const reversa = await prisma.stampEvent.findFirstOrThrow({ where: { venueId, reservationId: r } })
    expect(reversa).toMatchObject({ type: 'REVERSAL', part: 0, quantity: -1, stampCardId: b, orderId: null })
    expect((await prisma.stampCard.findUniqueOrThrow({ where: { id: b } })).stampsEarned).toBe(2)
  })

  it('sin el freno (la devolución): igual que hoy, B pierde el sello y lo cobrado no se quita', async () => {
    const { c, a, b } = await escenario()
    const o = await venta()
    expect(await quitar(c, a, { orderId: o })).toBe(1)
    const reversa = await prisma.stampEvent.findFirstOrThrow({ where: { venueId, orderId: o } })
    expect(reversa).toMatchObject({ type: 'REVERSAL', part: 0, quantity: -1, stampCardId: b, reservationId: null })
    const cardB = await prisma.stampCard.findUniqueOrThrow({ where: { id: b } })
    expect(cardB.stampsEarned).toBe(2)
    expect(cardB.completedAt).not.toBeNull()
    expect((await prisma.stampReward.findUniqueOrThrow({ where: { stampCardId: b } })).status).toBe('REDEEMED')
  })

  it('cartilla original que no existe → null, nada escrito', async () => {
    const c = await cliente()
    const r = reserva()
    expect(await quitar(c, 'cnoexiste000000000000000x', { reservationId: r }, true)).toBeNull()
    expect(await prisma.stampEvent.count({ where: { venueId, reservationId: r } })).toBe(0)
  })
})
