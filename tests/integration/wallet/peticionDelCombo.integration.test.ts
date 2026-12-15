/**
 * S5 (hz:ca384958:D3) contra Postgres REAL: la petición guardada del combo (`Order.stampRewardRequest`).
 *  (a) un combo rechazado dentro de `SAVEPOINT canje_del_combo` (le falta una parte): la venta nace, la petición queda RECHAZADO con su
 *      código y motivo (escritos DESPUÉS del ROLLBACK TO) y el premio sigue PENDING;
 *  (b) un combo canjeado: la petición queda CANJEADO y el reintento con la misma llave no quema nada más;
 *  (c) `pay-new-order` con combo y «Se calcula al cobrar» (importe null): 409 STAMP_COMBO_ONE_PAYMENT, sin débito, sin canje, sin venta.
 *
 * Correr (base desechable; nunca av-db-25): en la nube, con el comando de integración del CI (docs/agentes/verificacion.md, «La nube»).
 */
jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn() },
}))
jest.mock('@/communication/rabbitmq/publisher', () => ({ publishCommand: jest.fn() }))
jest.mock('@/services/wallet/notifyPassUpdated.service', () => ({
  notifyCustomerPassUpdated: jest.fn().mockResolvedValue({ notified: 0 }),
}))
jest.mock('@/services/access/basePlan.service', () => ({
  ...jest.requireActual('@/services/access/basePlan.service'),
  venueHasFeatureAccess: jest.fn().mockResolvedValue(true),
}))

import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { encryptGiftCardCode, generateGiftCardCode, generateOpaqueToken, hashGiftCardCode } from '@/services/giftCards/giftCardCode'
import { ensureGiftCardTender } from '@/services/giftCards/giftCardTender'
import { reiniciarSellosParaPruebas } from '@/services/giftCards/giftCardPayKey'
import { createOrderWithItems, payGiftCardOnNewOrder } from '@/services/mobile/order.mobile.service'
import { COMBO_CON_TARJETA_DE_REGALO } from '@/services/wallet/ventaConCombo'
import { crearNegocioDePrueba, limpiarNegocioDePrueba } from '../giftCards/sembrarTarjetasDeRegalo'

jest.setTimeout(120_000)

const D = (v: number) => new Prisma.Decimal(v)
const SUF = `peticion-${process.pid}-${Date.now()}`
let venueId: string
let organizationId: string
let staffId: string
let pan: string
let cafe: string
let jugo: string
let n = 0

beforeAll(async () => {
  ;({ organizationId, venueId, staffId } = await crearNegocioDePrueba('peticion'))
  await prisma.giftCardSettings.create({ data: { venueId, enabled: true, suggestedAmounts: [500, 1000] } })
  await ensureGiftCardTender(prisma, venueId)
  const categoria = await prisma.menuCategory.create({ data: { venueId, name: 'Menú', slug: `menu-${SUF}` } })
  const producto = async (nombre: string, precio: number) =>
    (await prisma.product.create({ data: { venueId, categoryId: categoria.id, name: nombre, sku: `${nombre}-${SUF}`, price: precio } })).id
  pan = await producto('Pan', 90)
  cafe = await producto('Cafe', 45)
  jugo = await producto('Jugo', 50)
})

beforeEach(() => reiniciarSellosParaPruebas())

afterAll(async () => {
  await limpiarNegocioDePrueba(venueId)
  await prisma.$disconnect()
})

/** Un cliente con su premio combo (pan + café) PENDIENTE. */
async function clienteConCombo() {
  n += 1
  const customerId = (await prisma.customer.create({ data: { venueId, firstName: `C${n}` } })).id
  const cartilla = await prisma.stampCard.create({
    data: { customerId, venueId, cycle: 1, stampsRequired: 5, stampsEarned: 5, completedAt: new Date() },
  })
  const premio = await prisma.stampReward.create({
    data: {
      stampCardId: cartilla.id,
      customerId,
      venueId,
      rewardType: 'FREE_PRODUCT',
      rewardLabel: 'Pan y café',
      parts: [
        { tipo: 'PRODUCTO', productId: pan, nombre: 'Pan' },
        { tipo: 'PRODUCTO', productId: cafe, nombre: 'Café' },
      ],
    },
  })
  return { customerId, rewardId: premio.id, version: premio.createdAt.toISOString() }
}

/** La venta de mostrador de la caja nueva, cobrada con tarjeta al momento. */
function ventaDeCaja(c: Awaited<ReturnType<typeof clienteConCombo>>, productos: string[], externalId: string, extra: object = {}) {
  return {
    staffId,
    orderType: 'TAKEOUT',
    externalId,
    customerId: c.customerId,
    items: productos.map(productId => ({ productId, quantity: 1 })),
    stampRewardId: c.rewardId,
    stampRewardVersion: c.version,
    stampRewardPartsAware: true,
    stampRewardComboAware: true,
    stampRewardExpectedDiscount: 13500,
    stampRewardExpectedTotal: 5000,
    metodoDePago: 'CARD',
    ...extra,
  } as any
}

const peticionDe = async (orderId: string) =>
  (await prisma.order.findUniqueOrThrow({ where: { id: orderId }, select: { stampRewardRequest: true } })).stampRewardRequest as Record<
    string,
    unknown
  > | null
const premioDe = (id: string) => prisma.stampReward.findUniqueOrThrow({ where: { id }, select: { status: true, updatedAt: true } })
const descuentosDe = (orderId: string) => prisma.orderDiscount.count({ where: { orderId } })

describe('S5 · petición guardada del combo · Postgres real', () => {
  it('🔴 Codex rumbo A r5 #6: una caja que sabe de combos y no manda el total que vio la clienta ⇒ 400, sin venta y el premio intacto', async () => {
    const c = await clienteConCombo()
    const llave = `${SUF}-sin-total`
    await expect(
      createOrderWithItems(venueId, ventaDeCaja(c, [pan, cafe, jugo], llave, { stampRewardExpectedTotal: null })),
    ).rejects.toMatchObject({ statusCode: 400, code: 'STAMP_REWARD_UPDATE_APP' })
    expect(await prisma.order.count({ where: { venueId, externalId: llave } })).toBe(0)
    expect((await premioDe(c.rewardId)).status).toBe('PENDING')
  })

  it('(a) una caja publicada que no sabe de combos: la venta nace sin él, la petición queda RECHAZADO con código y motivo, el premio sigue PENDING', async () => {
    const c = await clienteConCombo()
    const r = await createOrderWithItems(
      venueId,
      ventaDeCaja(c, [pan, jugo], `${SUF}-a`, { stampRewardComboAware: undefined, stampRewardExpectedTotal: null }),
    )

    // La caja recibe el porqué (`reason`; este código no está en la lista que viaja como `code`) y el saldo definitivo SIN el premio.
    expect(r.stampReward).toMatchObject({ applied: false, amountDueCents: 14000 })
    expect(typeof r.stampReward?.reason).toBe('string')
    expect(await prisma.order.count({ where: { id: r.id, venueId } })).toBe(1)
    const guardada = await peticionDe(r.id)
    expect(guardada).toMatchObject({ rewardId: c.rewardId, metodo: 'CARD', resultado: 'RECHAZADO', codigo: 'STAMP_REWARD_UPDATE_APP' })
    expect(typeof guardada?.motivo).toBe('string')
    expect((await premioDe(c.rewardId)).status).toBe('PENDING')
    expect(await descuentosDe(r.id)).toBe(0)
  })

  it('(b) combo canjeado: la petición queda CANJEADO y el reintento con la misma llave no quema nada', async () => {
    const c = await clienteConCombo()
    const llave = `${SUF}-b`
    const r = await createOrderWithItems(venueId, ventaDeCaja(c, [pan, cafe, jugo], llave))

    expect(r.stampReward).toMatchObject({ applied: true, combo: true, cobrable: true, amountDueCents: 5000 })
    expect(await peticionDe(r.id)).toMatchObject({ rewardId: c.rewardId, metodo: 'CARD', resultado: 'CANJEADO' })
    const antes = await premioDe(c.rewardId)
    expect(antes.status).not.toBe('PENDING')
    expect(await descuentosDe(r.id)).toBe(1)

    const otra = await createOrderWithItems(venueId, ventaDeCaja(c, [pan, cafe, jugo], llave))

    expect(otra.id).toBe(r.id)
    expect(otra.stampReward).toMatchObject({ applied: true, combo: true, amountDueCents: 5000 })
    expect(await prisma.order.count({ where: { venueId, externalId: llave } })).toBe(1)
    expect(await descuentosDe(r.id)).toBe(1)
    expect(await premioDe(c.rewardId)).toEqual(antes)
  })

  // Dirección A: con tarjeta de regalo el combo sale apagado; (c) prueba el mecanismo guardado, prendido.
  const comboConRegaloDeFabrica = COMBO_CON_TARJETA_DE_REGALO.encendido
  afterEach(() => {
    COMBO_CON_TARJETA_DE_REGALO.encendido = comboConRegaloDeFabrica
  })

  it('(c) pay-new-order con combo e importe null (mecanismo guardado, prendido): 409 STAMP_COMBO_ONE_PAYMENT, sin débito, premio sin quemar, sin venta', async () => {
    COMBO_CON_TARJETA_DE_REGALO.encendido = true
    const c = await clienteConCombo()
    const codigo = generateGiftCardCode()
    const sobre = await prisma.giftCard.create({
      data: {
        venueId,
        organizationId,
        codeHash: hashGiftCardCode(codigo.normalized),
        codeEnc: encryptGiftCardCode(codigo.normalized),
        codeLast4: codigo.last4,
        pageToken: generateOpaqueToken(),
        initialAmount: D(500),
        balance: D(500),
        status: 'ACTIVE',
        activatedAt: new Date(),
        termsVersion: '2026-10-14',
        deliveryChannel: 'PRINTED',
      },
    })
    await prisma.giftCardActivity.create({
      data: { giftCardId: sobre.id, venueId, type: 'ACTIVATE', amount: D(500), balanceAfter: D(500) },
    })
    const llave = `${SUF}-c`.slice(-60)

    await expect(
      payGiftCardOnNewOrder(venueId, {
        items: [pan, cafe, jugo].map(productId => ({ productId, quantity: 1 })),
        staffId,
        orderType: 'TAKEOUT',
        source: 'AVOQADO_ANDROID',
        customerId: c.customerId,
        idempotencyKey: llave,
        proof: { kind: 'CODE', code: codigo.display },
        amount: D(50),
        tip: D(0),
        deviceId: null,
        procesadoPor: staffId,
        stampRewardId: c.rewardId,
        stampRewardVersion: c.version,
        stampRewardPartsAware: true,
        stampRewardComboAware: true,
        stampRewardExpectedDiscount: null,
      } as any),
    ).rejects.toMatchObject({ statusCode: 409, code: 'STAMP_COMBO_ONE_PAYMENT' })

    expect((await prisma.giftCard.findUniqueOrThrow({ where: { id: sobre.id } })).balance.toFixed(2)).toBe('500.00')
    expect(await prisma.giftCardActivity.count({ where: { giftCardId: sobre.id, type: 'REDEEM' } })).toBe(0)
    expect((await premioDe(c.rewardId)).status).toBe('PENDING')
    expect(await prisma.order.count({ where: { venueId, externalId: `giftpay:${llave}` } })).toBe(0)
    expect(await prisma.payment.count({ where: { venueId, idempotencyKey: llave } })).toBe(0)
  })
})
