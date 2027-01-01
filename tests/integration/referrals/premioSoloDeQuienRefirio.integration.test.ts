/**
 * hz:3f9045b4:D1 (8-dic-2026): un premio de referidos es sólo de la clienta que lo ganó. El «descuento permanente» nace como
 * descuento automático del negocio; el motor tomaba todos los automáticos del negocio, así que el % de Ana se le ponía solo a
 * cualquier cuenta (caja y tienda en línea, que usan el mismo lote). Contra PostgreSQL real, con el premio creado por el emisor
 * real de referidos, por las puertas de caja: el lote automático (`aplicarDescuentosDelMotorEnTx`, también el de la tienda en línea), la
 * lista de la TPV y aplicar a mano desde esa lista. Promesa:
 * `docs/audit/2026-12-08-d1-referido-permanente/promesa.md` (workspace).
 * hz:9520ac8a:D4 (9-dic): también el POS (ANDROID/WINDOWS): su lista de descuentos ya no los trae y Mesas rechaza ponerlos por su id
 * en la cuenta de otra persona (la cola sin red sí entra). Promesa: `docs/audit/2026-12-09-d4-premio-de-otra-clienta/promesa.md`.
 */
import { randomUUID } from 'crypto'
import prisma from '@/utils/prismaClient'
import { withDeadlockRetry } from '@/utils/serializableRetry'
import { emitTierRewards } from '@/services/referrals/referralQualification.service'
import { applyAutomaticDiscounts } from '@/services/dashboard/discountEngine.service'
import { getAvailableDiscounts, applyPredefinedDiscount } from '@/services/tpv/discount.tpv.service'
import { applyOrderDiscount } from '@/services/mobile/order.mobile.service'
import { listDiscounts } from '@/controllers/mobile/discount.mobile.controller'
import { scanWalletPass } from '@/services/wallet/scanWalletPass.service'

jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))

const database = new URL(process.env.TEST_DATABASE_URL ?? '')
if (!['localhost', '127.0.0.1'].includes(database.hostname) || !/^\/avoqado_[a-z0-9_]+_test/.test(database.pathname)) {
  throw new Error('Esta suite exige una base local aislada (avoqado_<x>_test…), nunca av-db-25.')
}

const venueId = `premio-referido-${randomUUID()}`
let staffVenueId: string, staffId: string, productId: string
let ana: { id: string; firstName: string; lastName: string | null }
let betoId: string
let permanenteId: string, cuponId: string, promocionId: string

const nuevaOrden = (customerId: string | null) =>
  prisma.order.create({
    data: {
      venueId,
      customerId,
      orderNumber: randomUUID(),
      subtotal: 100,
      taxAmount: 0,
      total: 100,
      remainingBalance: 100,
      items: { create: { productId, productName: 'Café', quantity: 1, unitPrice: 100, total: 100, taxAmount: 0 } },
    },
  })

beforeAll(async () => {
  await prisma.organization.create({ data: { id: venueId, name: venueId, email: `${venueId}@test.example`, phone: '5500000000' } })
  await prisma.venue.create({
    data: { id: venueId, organizationId: venueId, name: venueId, slug: venueId, timezone: 'America/Mexico_City' },
  })
  staffId = (await prisma.staff.create({ data: { email: `${venueId}@staff.test`, firstName: 'Caja', lastName: 'Referidos' } })).id
  staffVenueId = (await prisma.staffVenue.create({ data: { venueId, staffId, role: 'MANAGER' } })).id
  const categoria = await prisma.menuCategory.create({ data: { venueId, name: 'Café', slug: `cafe-${venueId}` } })
  productId = (await prisma.product.create({ data: { venueId, categoryId: categoria.id, name: 'Café', sku: 'REF-CAFE', price: 100 } })).id
  ana = (await prisma.customer.create({
    data: { venueId, firstName: 'Ana', lastName: 'Refiere', phone: `55${Math.floor(Math.random() * 1e8)}` },
    select: { id: true, firstName: true, lastName: true },
  })) as typeof ana
  betoId = (await prisma.customer.create({ data: { venueId, firstName: 'Beto', phone: `56${Math.floor(Math.random() * 1e8)}` } })).id

  // El nivel 3 da los dos premios de % (el panel hoy sólo deja elegir el cupón; el MCP y los datos viejos traen el permanente).
  const config = await prisma.referralProgramConfig.create({ data: { venueId, active: true, codePrefix: 'REF' } })
  await prisma.referralTierReward.create({
    data: { configId: config.id, tierLevel: 3, rewardType: 'PERMANENT_DISCOUNT', rewardPercent: 5 },
  })
  await prisma.referralTierReward.create({ data: { configId: config.id, tierLevel: 3, rewardType: 'PERCENT_COUPON', rewardPercent: 20 } })
  const emitidos = await withDeadlockRetry(tx => emitTierRewards(tx, { venueId, customer: ana, tierLevel: 3, config }), {
    etiqueta: 'prueba-premio-referido',
  })
  permanenteId = emitidos.find(e => e.grant.rewardType === 'PERMANENT_DISCOUNT')!.discount!.id
  cuponId = emitidos.find(e => e.grant.rewardType === 'PERCENT_COUPON')!.discount!.id

  // Control: una promoción automática normal del negocio (sin origen) le sigue llegando a todos.
  promocionId = (
    await prisma.discount.create({
      data: {
        venueId,
        name: 'Promo de la casa',
        type: 'PERCENTAGE',
        value: 1,
        scope: 'ORDER',
        active: true,
        isAutomatic: true,
        isStackable: true,
      },
    })
  ).id
  // Que el permanente se acumule con la promoción, para leer cada uno solo (el emisor lo crea sin acumular).
  await prisma.discount.update({ where: { id: permanenteId }, data: { isStackable: true } })
})

afterAll(async () => {
  const ordenes = (await prisma.order.findMany({ where: { venueId }, select: { id: true }, take: 200 })).map(o => o.id)
  await prisma.orderDiscount.deleteMany({ where: { orderId: { in: ordenes } } })
  await prisma.orderItem.deleteMany({ where: { orderId: { in: ordenes } } })
  await prisma.order.deleteMany({ where: { id: { in: ordenes } } })
  await prisma.referralRewardGrant.deleteMany({ where: { venueId } })
  await prisma.walletPass.deleteMany({ where: { venueId } })
  await prisma.couponCode.deleteMany({ where: { discount: { venueId } } })
  await prisma.customerDiscount.deleteMany({ where: { discount: { venueId } } })
  await prisma.referralProgramConfig.deleteMany({ where: { venueId } })
  await prisma.activityLog.deleteMany({ where: { venueId } })
  await prisma.customer.deleteMany({ where: { venueId } })
  await prisma.discount.deleteMany({ where: { venueId } })
  await prisma.product.deleteMany({ where: { venueId } })
  await prisma.menuCategory.deleteMany({ where: { venueId } })
  await prisma.staffVenue.deleteMany({ where: { venueId } })
  await prisma.staff.deleteMany({ where: { email: `${venueId}@staff.test` } })
  await prisma.venue.deleteMany({ where: { id: venueId } })
  await prisma.organization.deleteMany({ where: { id: venueId } })
})

/** Lo que contesta `GET /mobile/venues/:venueId/discounts?active=true` (la lista del POS), sin HTTP. */
const listaDelPos = async (): Promise<string[]> => {
  const res: any = { status: jest.fn(() => res), json: jest.fn(() => res) }
  await listDiscounts({ params: { venueId }, query: { active: 'true' } } as any, res)
  return res.json.mock.calls[0][0].data.map((d: { id: string }) => d.id)
}

const descuentosDe = async (orderId: string) =>
  (await prisma.orderDiscount.findMany({ where: { orderId }, select: { discountId: true } })).map(d => d.discountId)

describe.each([
  ['Beto (otra clienta)', () => betoId],
  ['una cuenta sin clienta', () => null],
])('premio de Ana en la cuenta de %s', (_quien, cliente) => {
  it('el lote automático (su motor es el mismo de la tienda en línea) no le pone el permanente, pero sí la promoción normal', async () => {
    const orden = await nuevaOrden(cliente())
    await applyAutomaticDiscounts(orden.id, staffVenueId, venueId)
    const puestos = await descuentosDe(orden.id)
    expect(puestos).not.toContain(permanenteId)
    expect(puestos).toContain(promocionId)
  })

  it('la lista de la TPV no le ofrece ninguno de los dos premios de Ana', async () => {
    const orden = await nuevaOrden(cliente())
    const ofrecidos = (await getAvailableDiscounts(venueId, orden.id)).map(d => d.id)
    expect(ofrecidos).not.toContain(permanenteId)
    expect(ofrecidos).not.toContain(cuponId)
    expect(ofrecidos).toContain(promocionId)
  })

  it('🔴 D4: Mesas del POS rechaza por su id el permanente de Ana y no deja fila', async () => {
    const orden = await nuevaOrden(cliente())
    await expect(applyOrderDiscount(venueId, orden.id, permanenteId, staffId)).rejects.toThrow(/premio de referidos/)
    expect(await descuentosDe(orden.id)).toEqual([])
  })

  it('🔴 D4: lo que la mesa ya dio sin red (la cola) entra igual: nunca va a cuarentena', async () => {
    const orden = await nuevaOrden(cliente())
    await applyOrderDiscount(venueId, orden.id, permanenteId, staffId, false, undefined, {}, { enLaCola: true })
    expect(await descuentosDe(orden.id)).toEqual([permanenteId])
  })

  it('aplicar a mano desde la lista de la TPV un premio de Ana se rechaza', async () => {
    const orden = await nuevaOrden(cliente())
    await expect(applyPredefinedDiscount(venueId, orden.id, permanenteId, staffVenueId)).rejects.toThrow(
      'Este descuento no aplica a esta cuenta',
    )
    expect(await descuentosDe(orden.id)).toEqual([])
  })
})

describe('D4: la lista de descuentos del POS', () => {
  it('🔴 no trae los premios de Ana (le llegan por su ficha), y la promoción del negocio sí', async () => {
    const ofrecidos = await listaDelPos()
    expect(ofrecidos).not.toContain(permanenteId)
    expect(ofrecidos).not.toContain(cuponId)
    expect(ofrecidos).toContain(promocionId)
  })
})

describe('🔴 D4 · B: al escanear su tarjeta, la clienta llega con su ficha (como desde «Clientes»)', () => {
  it('🔴 al escanear la tarjeta de Ana, viaja su descuento de la ficha (el permanente)', async () => {
    const qrToken = `qr-${randomUUID()}`
    await prisma.walletPass.create({
      data: { customerId: ana.id, venueId, platform: 'GOOGLE', serialNumber: `sn-${randomUUID()}`, authToken: 'x', qrToken },
    })
    const r = await scanWalletPass(venueId, qrToken, { conFicha: true })
    expect(r.found).toBe(true)
    expect(r.ficha?.descuentoDelCliente).toMatchObject({ discountId: permanenteId, type: 'PERCENTAGE', value: 5 })
  })

  it('y al escanear la de Beto, ningún descuento', async () => {
    const qrToken = `qr-${randomUUID()}`
    await prisma.walletPass.create({
      data: { customerId: betoId, venueId, platform: 'GOOGLE', serialNumber: `sn-${randomUUID()}`, authToken: 'x', qrToken },
    })
    expect((await scanWalletPass(venueId, qrToken, { conFicha: true })).ficha).toEqual({ customerGroup: null, descuentoDelCliente: null })
  })
})

// La lista va antes que el lote: el lote también le pone el cupón de un solo uso (su asignación se pone sola) y ya no se ofrecería.
describe('en la cuenta de Ana', () => {
  it('la lista de la TPV le ofrece sus premios', async () => {
    const orden = await nuevaOrden(ana.id)
    const ofrecidos = (await getAvailableDiscounts(venueId, orden.id)).map(d => d.id)
    expect(ofrecidos).toEqual(expect.arrayContaining([permanenteId, cuponId]))
  })

  it('D4: Mesas del POS sí le pone su permanente por su id', async () => {
    const orden = await nuevaOrden(ana.id)
    await applyOrderDiscount(venueId, orden.id, permanenteId, staffId)
    expect(await descuentosDe(orden.id)).toEqual([permanenteId])
  })

  it('🔴 D4 Codex r1 #3: ya puesto y luego la cuenta pasa a Beto, el reenvío dice «ya está aplicado» (no que elija a la clienta)', async () => {
    const orden = await nuevaOrden(ana.id)
    await applyOrderDiscount(venueId, orden.id, permanenteId, staffId)
    await prisma.order.update({ where: { id: orden.id }, data: { customerId: betoId } })
    await expect(applyOrderDiscount(venueId, orden.id, permanenteId, staffId)).rejects.toThrow('Ese descuento ya está aplicado a la cuenta')
    expect(await descuentosDe(orden.id)).toEqual([permanenteId])
  })

  it('el lote automático le pone su permanente y la promoción', async () => {
    const orden = await nuevaOrden(ana.id)
    await applyAutomaticDiscounts(orden.id, staffVenueId, venueId)
    const puestos = await descuentosDe(orden.id)
    expect(puestos).toContain(permanenteId)
    expect(puestos).toContain(promocionId)
  })

  // Codex r4 #1: a la dueña su premio le compite con la MISMA prioridad que antes. Con el permanente sin acumular (como lo emite el
  // emisor), una promoción manual mejor y de más prioridad sigue entrando; si el premio subiera a la prioridad de asignación (+100),
  // la desplazaría y la caja contestaría «Este descuento no aplica a esta cuenta».
  it('con su permanente sin acumular, la cajera le sigue pudiendo poner una promoción manual mejor', async () => {
    const promo20 = await prisma.discount.create({
      data: { venueId, name: 'Promo 20', type: 'PERCENTAGE', value: 20, scope: 'ORDER', active: true, isAutomatic: false, priority: 10 },
    })
    await prisma.discount.update({ where: { id: permanenteId }, data: { isStackable: false } })
    await prisma.discount.update({ where: { id: cuponId }, data: { active: false } }) // sólo compiten el permanente y la promo
    try {
      const orden = await nuevaOrden(ana.id)
      const r = await applyPredefinedDiscount(venueId, orden.id, promo20.id, staffVenueId)
      expect(r.amount).toBe(20)
      const puestos = await descuentosDe(orden.id)
      expect(puestos).toContain(promo20.id)
      expect(puestos).not.toContain(permanenteId)
    } finally {
      await prisma.discount.update({ where: { id: permanenteId }, data: { isStackable: true } })
      await prisma.discount.update({ where: { id: cuponId }, data: { active: true } })
      await prisma.discount.update({ where: { id: promo20.id }, data: { active: false } })
    }
  })
})
