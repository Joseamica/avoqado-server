/**
 * Tarjeta de sellos, fase 3 (hz:ca384958:D4), Codex código r1 #6: el sello de la llegada en un negocio DEMO, de punta a punta.
 *
 * El barrido REAL (`barrerLlegadasConSello` → `sellarLlegada` → `efectosTrasSellar` → `sendFirstStampEmailIfDue` → `emailService`)
 * contra Postgres real. El espía está en el borde del transporte: el cliente de Resend es un falso. Control: la misma llegada en un
 * negocio real sí le entrega el correo a Resend; en el demo, no (lo frena la capa 2 del candado demo, con el negocio que fija
 * `conNegocio` en cada llegada).
 */
import '../../__helpers__/integration-setup'
import prisma from '@/utils/prismaClient'
import { Prisma, StampEventType } from '@prisma/client'

jest.mock('@/services/wallet/notifyPassUpdated.service', () => ({
  notifyCustomerPassUpdated: jest.fn().mockResolvedValue({ notified: 0 }),
}))
// `email.service` crea su cliente de Resend al importarse, sólo si hay llave: ésta es de prueba y el cliente, un falso. La llave de
// antes se guarda en `globalThis` (el factory corre antes que las constantes del archivo) y se regresa al final.
jest.mock('resend', () => {
  ;(globalThis as Record<string, unknown>).__llaveDeResendAntesDelSelloDemo = process.env.RESEND_API_KEY
  process.env.RESEND_API_KEY = 're_falsa_de_pruebas'
  return { Resend: jest.fn().mockImplementation(() => ({ emails: { send: (...args: unknown[]) => mockResendSend(...args) } })) }
})
// El correo del primer sello sólo sale con una dirección pública (no `localhost`) para armar las ligas de la tarjeta.
jest.mock('@/config/env', () => {
  const real = jest.requireActual('@/config/env')
  return { ...real, env: { ...real.env, BASE_URL: 'https://api.pruebas-sellos.mx' } }
})

const mockResendSend = jest.fn()

import { barrerLlegadasConSello } from '@/services/wallet/selloDeLlegada.service'
import { esperarEfectosDeSellos } from '@/services/wallet/stampLedger.service'
import { __olvidarNegociosDemoParaPruebas } from '@/services/demo/candadoDemo'

const sello = `${Date.now()}${Math.random().toString(36).slice(2, 6)}`
const HOY = new Date('2026-12-03T16:00:00Z')
const fetchOriginal = global.fetch
let orgId: string | undefined
const venues: string[] = []
let n = 0

/** Un negocio con una clase en «¿Qué da sello?», un paquete y la tarjeta prendida. */
async function negocio(status: 'LIVE_DEMO' | 'ACTIVE') {
  const venueId = (
    await prisma.venue.create({
      data: {
        name: `itest-llegada-${status}-${sello}`,
        slug: `itest-llegada-${status.toLowerCase().replace('_', '-')}-${sello}`,
        organizationId: orgId!,
        timezone: 'America/Mexico_City',
        seatCapExempt: true,
        status,
      },
    })
  ).id
  venues.push(venueId)
  const categoria = await prisma.menuCategory.create({ data: { venueId, name: 'Clases', slug: `clases-${status}-${sello}` } })
  const yoga = (
    await prisma.product.create({
      data: { venueId, sku: `LLEGADA-${status}-${sello}`, name: 'Yoga', type: 'CLASS', categoryId: categoria.id, price: 150 },
      select: { id: true },
    })
  ).id
  const pack = (await prisma.creditPack.create({ data: { venueId, name: 'Paquete', price: new Prisma.Decimal(1000) } })).id
  await prisma.loyaltyConfig.create({
    data: {
      venueId,
      active: true,
      stampsEnabled: true,
      stampsRequired: 10,
      maxStampsPerDay: 0,
      stampEarnProductIds: [yoga],
      stampEarnCategoryIds: [],
      stampEarnCategoryProductIds: [],
      stampRewardType: 'FREE_PRODUCT',
      stampRewardLabel: 'Una clase gratis',
    },
  })
  return { venueId, yoga, pack }
}

/** La primera llegada de una clienta con correo, con su lugar pagado por el paquete (el canje que deja el kiosco). */
async function llegada(o: { venueId: string; yoga: string; pack: string }, email: string) {
  const customerId = (await prisma.customer.create({ data: { venueId: o.venueId, firstName: `Clienta ${++n}`, email } })).id
  const r = await prisma.reservation.create({
    data: {
      venueId: o.venueId,
      confirmationCode: `LLEGADA-DEMO-${sello}-${++n}`,
      startsAt: HOY,
      endsAt: new Date(HOY.getTime() + 3_600_000),
      blockedEndsAt: new Date(HOY.getTime() + 3_600_000),
      duration: 60,
      status: 'CHECKED_IN',
      customerId,
      productId: o.yoga,
      checkedInAt: HOY,
      checkInMethod: 'STAFF',
      stampEligibleAt: HOY,
    },
    select: { id: true },
  })
  const compra = await prisma.creditPackPurchase.create({
    data: {
      venueId: o.venueId,
      customerId,
      creditPackId: o.pack,
      amountPaid: new Prisma.Decimal(1000),
      itemBalances: { create: [{ productId: o.yoga, originalQuantity: 5, remainingQuantity: 4 }] },
    },
    select: { id: true, itemBalances: { select: { id: true } } },
  })
  await prisma.creditTransaction.create({
    data: {
      venueId: o.venueId,
      customerId,
      creditPackPurchaseId: compra.id,
      creditItemBalanceId: compra.itemBalances[0].id,
      type: 'REDEEM',
      quantity: -1,
      reservationId: r.id,
    },
  })
  return r.id
}

const earns = (reservationId: string) => prisma.stampEvent.findMany({ where: { reservationId, type: StampEventType.EARN } })
const destinatarios = () => mockResendSend.mock.calls.flatMap(c => [(c[0] as { to: string | string[] }).to].flat())

beforeAll(async () => {
  // Red de seguridad: si algo intentara salir a la red, la prueba truena en vez de mandar.
  global.fetch = jest.fn(async () => {
    throw new Error('🔴 prueba sin red: nada sale de aquí')
  }) as unknown as typeof global.fetch
  __olvidarNegociosDemoParaPruebas()
  orgId = (
    await prisma.organization.create({
      data: { name: `ITEST Llegada demo ${sello}`, email: `itest-llegada-demo-${sello}@test.com`, phone: '5550000000' },
    })
  ).id
})

beforeEach(() => mockResendSend.mockReset().mockResolvedValue({ data: { id: 'correo-falso' }, error: null }))

afterAll(async () => {
  global.fetch = fetchOriginal
  const llaveAntes = (globalThis as Record<string, unknown>).__llaveDeResendAntesDelSelloDemo as string | undefined
  if (llaveAntes === undefined) delete process.env.RESEND_API_KEY
  else process.env.RESEND_API_KEY = llaveAntes
  __olvidarNegociosDemoParaPruebas()
  // 🔴 Sin fixture no se limpia NADA: un filtro con ids vacíos o undefined borraría tablas enteras.
  if (!orgId) return
  const paso = (fn: () => Promise<unknown>) => fn().catch(() => undefined)
  if (venues.length > 0) {
    const venueId = { in: venues }
    await paso(() => prisma.walletPassOutbox.deleteMany({ where: { venueId } }))
    await paso(() => prisma.stampReward.deleteMany({ where: { venueId } }))
    await paso(() => prisma.stampEvent.deleteMany({ where: { venueId } }))
    await paso(() => prisma.stampCard.deleteMany({ where: { venueId } }))
    await paso(() => prisma.creditTransaction.deleteMany({ where: { venueId } }))
    await paso(() => prisma.creditItemBalance.deleteMany({ where: { creditPackPurchase: { venueId } } }))
    await paso(() => prisma.creditPackPurchase.deleteMany({ where: { venueId } }))
    await paso(() => prisma.creditPack.deleteMany({ where: { venueId } }))
    await paso(() => prisma.reservation.deleteMany({ where: { venueId } }))
    await paso(() => prisma.product.deleteMany({ where: { venueId } }))
    await paso(() => prisma.menuCategory.deleteMany({ where: { venueId } }))
    await paso(() => prisma.loyaltyConfig.deleteMany({ where: { venueId } }))
    await paso(() => prisma.customer.deleteMany({ where: { venueId } }))
    await paso(() => prisma.activityLog.deleteMany({ where: { venueId } }))
    await paso(() => prisma.venue.deleteMany({ where: { id: venueId } }))
  }
  await paso(() => prisma.organization.deleteMany({ where: { id: orgId } }))
  await prisma.$disconnect()
})

describe('sello de llegada en un negocio demo (barrido real, Postgres real)', () => {
  it('control: en un negocio real, el barrido sella la primera llegada y el correo del primer sello llega a Resend', async () => {
    const real = await negocio('ACTIVE')
    const r = await llegada(real, `clienta-real-${sello}@pruebas-sellos.mx`)
    await barrerLlegadasConSello()
    await esperarEfectosDeSellos({ maxMs: 10_000 })
    expect(await earns(r)).toHaveLength(1)
    expect(destinatarios()).toContain(`clienta-real-${sello}@pruebas-sellos.mx`)
  })

  it('negocio demo: el barrido sella la llegada, pero el correo del primer sello NO llega a Resend', async () => {
    const demo = await negocio('LIVE_DEMO')
    const r = await llegada(demo, `clienta-demo-${sello}@pruebas-sellos.mx`)
    await barrerLlegadasConSello()
    await esperarEfectosDeSellos({ maxMs: 10_000 })
    expect(await earns(r)).toHaveLength(1)
    expect(destinatarios()).not.toContain(`clienta-demo-${sello}@pruebas-sellos.mx`)
  })
})
