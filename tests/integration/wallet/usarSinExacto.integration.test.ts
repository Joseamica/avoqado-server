/**
 * 🔴 DINERO. S4 del rumbo A (hz:ca384958:D3) contra Postgres REAL: «Usar sin …» sólo deja las partes que de verdad faltan. Si el combo
 * completo ya cabe en la venta (o faltan otras), el canje rechaza ANTES de escribir con `STAMP_REWARD_AMOUNT_CHANGED`, por los caminos de
 * rechazo de siempre: en `/orders` con el total que vio el cliente (D7) y en `pay-new-order`. Sin venta, sin débito y el premio intacto.
 * Si faltan exactamente esas, pasa como hoy.
 *
 * Correr (base desechable de la nube; nunca av-db-25):
 *   cd /Users/amieva/Documents/Programming/Avoqado && AVQ_TREE=avoqado-server/.worktrees/sellos-fase-2 \
 *     ./scripts/avq-verify.sh avoqado-server npx jest --selectProjects=integration --runInBand \
 *     --runTestsByPath tests/integration/wallet/usarSinExacto.integration.test.ts --ci
 */
jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn() },
  broadcastTpvStatusUpdate: jest.fn(),
}))
jest.mock('@/services/wallet/notifyPassUpdated.service', () => ({
  notifyCustomerPassUpdated: jest.fn().mockResolvedValue({ notified: 0 }),
}))
jest.mock('@/services/wallet/firstStampEmail.service', () => ({ sendFirstStampEmailIfDue: jest.fn() }))
jest.mock('@/services/dashboard/receipt.dashboard.service', () => ({ generateAndStoreReceipt: jest.fn().mockResolvedValue(undefined) }))
jest.mock('@/services/shared/cashDrawerPosting', () => ({
  ...jest.requireActual('@/services/shared/cashDrawerPosting'),
  postCashSaleToDrawer: jest.fn().mockResolvedValue(undefined),
  postCashRefundToDrawer: jest.fn().mockResolvedValue('NOT_DRAWER_CASH'),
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
import { createOrderWithItems, payGiftCardBalanceOnOrder, payGiftCardOnNewOrder } from '@/services/mobile/order.mobile.service'
import { COMBO_CON_TARJETA_DE_REGALO } from '@/services/wallet/ventaConCombo'
import { crearNegocioDePrueba, limpiarNegocioDePrueba } from '../giftCards/sembrarTarjetasDeRegalo'

jest.setTimeout(90_000)

const D = (v: number) => new Prisma.Decimal(v)
const SUF = `usarsin-${process.pid}-${Date.now()}`
let organizationId: string
let venueId: string
let staffId: string
let clienteId: string
let panId: string
let cafeId: string
let jugoId: string
let n = 0

beforeAll(async () => {
  ;({ organizationId, venueId, staffId } = await crearNegocioDePrueba('usarsin'))
  await prisma.giftCardSettings.create({ data: { venueId, enabled: true, suggestedAmounts: [500, 1000, 2000] } })
  await ensureGiftCardTender(prisma, venueId)
  clienteId = (await prisma.customer.create({ data: { venueId, firstName: 'Ana', lastName: 'Combo' } })).id
  const categoryId = (await prisma.menuCategory.create({ data: { venueId, name: 'Barra', slug: `barra-${SUF}` } })).id
  const producto = async (name: string, price: number) =>
    (await prisma.product.create({ data: { venueId, categoryId, sku: `${SUF}-${name}`, name, type: 'REGULAR', price: D(price) } })).id
  panId = await producto('Pan', 60)
  cafeId = await producto('Cafe', 40)
  jugoId = await producto('Jugo', 100)
})

beforeEach(() => reiniciarSellosParaPruebas())
// Dirección A: «Tarjeta de regalo» con combo sale apagada; las pruebas del mecanismo guardado la prenden y aquí vuelve a como sale.
const COMBO_CON_REGALO_DE_FABRICA = COMBO_CON_TARJETA_DE_REGALO.encendido
afterEach(() => {
  COMBO_CON_TARJETA_DE_REGALO.encendido = COMBO_CON_REGALO_DE_FABRICA
})

afterAll(async () => {
  if (!venueId) return
  await prisma.stampReward.updateMany({ where: { venueId }, data: { orderDiscountId: null } })
  await prisma.stampReward.deleteMany({ where: { venueId } })
  await prisma.stampCard.deleteMany({ where: { venueId } })
  await limpiarNegocioDePrueba(venueId)
})

/** «Pan y café» PENDIENTE en su propia cartilla. */
async function combo() {
  n += 1
  const cartilla = await prisma.stampCard.create({
    data: { customerId: clienteId, venueId, cycle: n, stampsRequired: 5, stampsEarned: 5, completedAt: new Date() },
  })
  const r = await prisma.stampReward.create({
    data: {
      stampCardId: cartilla.id,
      customerId: clienteId,
      venueId,
      rewardType: 'FREE_PRODUCT',
      rewardLabel: 'Pan y café',
      parts: [
        { tipo: 'PRODUCTO', productId: panId, nombre: 'Pan' },
        { tipo: 'PRODUCTO', productId: cafeId, nombre: 'Café' },
      ],
    },
  })
  return { rewardId: r.id, version: r.createdAt.toISOString() }
}

/** Un sobre ACTIVE con su código real y su ACTIVATE. */
async function tarjeta(monto: number) {
  const c = generateGiftCardCode()
  const s = await prisma.giftCard.create({
    data: {
      venueId,
      organizationId,
      codeHash: hashGiftCardCode(c.normalized),
      codeEnc: encryptGiftCardCode(c.normalized),
      codeLast4: c.last4,
      pageToken: generateOpaqueToken(),
      initialAmount: D(monto),
      balance: D(monto),
      status: 'ACTIVE',
      activatedAt: new Date(),
      termsVersion: '2026-10-14',
      deliveryChannel: 'PRINTED',
    },
  })
  await prisma.giftCardActivity.create({ data: { giftCardId: s.id, venueId, type: 'ACTIVATE', amount: D(monto), balanceAfter: D(monto) } })
  return { id: s.id, codigo: c.display }
}

/** La caja nueva con «Usar sin Café» y el importe que confirmó: el Pan, $60. */
const usarSinCafe = (c: { rewardId: string; version: string }, productos: string[]) => ({
  staffId,
  orderType: 'TAKEOUT' as const,
  source: 'AVOQADO_ANDROID' as const,
  customerId: clienteId,
  items: productos.map(productId => ({ productId, quantity: 1 })),
  stampRewardId: c.rewardId,
  stampRewardVersion: c.version,
  stampRewardPartsAware: true,
  stampRewardComboAware: true,
  stampRewardExpectedDiscount: 6000,
  stampRewardSkipParts: [{ productId: cafeId }],
})

const premioDe = (id: string) => prisma.stampReward.findUniqueOrThrow({ where: { id }, select: { status: true, updatedAt: true } })
const saldoDe = async (id: string) => (await prisma.giftCard.findUniqueOrThrow({ where: { id } })).balance.toFixed(2)

describe('S4 · «Usar sin …» exacto (Postgres real)', () => {
  it('🔴 /orders (D7): el Café SÍ está y la caja manda «sin Café» ⇒ 409 y no nace nada; el premio intacto', async () => {
    const c = await combo()
    const antes = await premioDe(c.rewardId)
    const llave = `${SUF}-orders-rechazo`

    const error = await createOrderWithItems(venueId, {
      ...usarSinCafe(c, [panId, cafeId, jugoId]),
      externalId: llave,
      metodoDePago: 'CARD',
      stampRewardExpectedTotal: 14000,
    } as never).catch(e => e)

    expect(error).toMatchObject({ statusCode: 409 })
    expect(await prisma.order.count({ where: { venueId, externalId: llave } })).toBe(0)
    expect(await premioDe(c.rewardId)).toEqual(antes)
    expect(await prisma.walletPassOutbox.count({ where: { venueId, customerId: clienteId } })).toBe(0)
  })

  it('/orders: falta exactamente el Café ⇒ pasa como hoy (regala el Pan)', async () => {
    const c = await combo()
    const r = await createOrderWithItems(venueId, {
      ...usarSinCafe(c, [panId, jugoId]),
      externalId: `${SUF}-orders-pasa`,
      metodoDePago: 'CARD',
      stampRewardExpectedTotal: 10000,
    } as never)

    expect(r.stampReward).toMatchObject({ applied: true, amountDueCents: 10000 })
    expect((await premioDe(c.rewardId)).status).toBe('REDEEMED')
  })

  it('🔴 pay-new-order: el Café SÍ está y la caja manda «sin Café» ⇒ 409 STAMP_REWARD_AMOUNT_CHANGED, sin cuenta ni débito', async () => {
    COMBO_CON_TARJETA_DE_REGALO.encendido = true
    const c = await combo()
    const t = await tarjeta(1000)
    const antes = await premioDe(c.rewardId)
    const llave = `${SUF}-pno-rechazo`.slice(-60)

    await expect(
      payGiftCardOnNewOrder(venueId, {
        ...usarSinCafe(c, [panId, cafeId]),
        idempotencyKey: llave,
        proof: { kind: 'CODE', code: t.codigo },
        amount: D(40),
        tip: D(0),
        deviceId: null,
        procesadoPor: staffId,
      } as never),
    ).rejects.toMatchObject({ statusCode: 409, code: 'STAMP_REWARD_AMOUNT_CHANGED' })

    expect(await prisma.order.count({ where: { venueId, externalId: `giftpay:${llave}` } })).toBe(0)
    expect(await premioDe(c.rewardId)).toEqual(antes)
    expect(await saldoDe(t.id)).toBe('1000.00')
    expect(await prisma.payment.count({ where: { venueId, idempotencyKey: llave } })).toBe(0)
  })

  it('🔴 dirección A: de fábrica, pay-new-order con un combo ⇒ 409 STAMP_COMBO_NO_GIFT_CARD, sin cuenta ni débito; el premio intacto', async () => {
    expect(COMBO_CON_REGALO_DE_FABRICA).toBe(false)
    const c = await combo()
    const t = await tarjeta(1000)
    const antes = await premioDe(c.rewardId)
    const llave = `${SUF}-pno-apagado`.slice(-60)

    await expect(
      payGiftCardOnNewOrder(venueId, {
        ...usarSinCafe(c, [panId, jugoId]),
        idempotencyKey: llave,
        proof: { kind: 'CODE', code: t.codigo },
        amount: D(100),
        tip: D(0),
        deviceId: null,
        procesadoPor: staffId,
      } as never),
    ).rejects.toMatchObject({ statusCode: 409, code: 'STAMP_COMBO_NO_GIFT_CARD' })

    expect(await prisma.order.count({ where: { venueId, externalId: `giftpay:${llave}` } })).toBe(0)
    expect(await premioDe(c.rewardId)).toEqual(antes)
    expect(await saldoDe(t.id)).toBe('1000.00')
    expect(await prisma.payment.count({ where: { venueId, idempotencyKey: llave } })).toBe(0)
  })

  it('pay-new-order (mecanismo guardado, prendido): falta exactamente el Café ⇒ cobra $100 del saldo y regala el Pan', async () => {
    COMBO_CON_TARJETA_DE_REGALO.encendido = true
    const c = await combo()
    const t = await tarjeta(1000)
    const llave = `${SUF}-pno-pasa`.slice(-60)

    const r = await payGiftCardOnNewOrder(venueId, {
      ...usarSinCafe(c, [panId, jugoId]),
      idempotencyKey: llave,
      proof: { kind: 'CODE', code: t.codigo },
      amount: D(100),
      tip: D(0),
      deviceId: null,
      procesadoPor: staffId,
    } as never)

    expect(r).toMatchObject({ amount: 100, orderRemaining: 0 })
    expect((await premioDe(c.rewardId)).status).toBe('REDEEMED')
    expect(await saldoDe(t.id)).toBe('900.00')
  })
})

/**
 * Dirección B (15-dic, hz:ca384958:D3): «Ya pagó de otra forma» (o un tipo de pago sin cajón) con un combo. La caja manda el total de D7,
 * igual que en efectivo: si el SERVIDOR calcula otro, no nace nada y el premio queda intacto; la cajera, con la clienta enfrente, vuelve a
 * cobrar. Viaja como CASH, con lo recibido igual al total que vio la clienta y el redondeo apagado.
 */
describe('Dirección B · combo con el dinero cobrado por fuera (Postgres real)', () => {
  /** Pan + Café + Jugo = $200; el combo completo regala $100 ⇒ la clienta debe $100. */
  const porFuera = (c: { rewardId: string; version: string }, llave: string, totalCents: number, extra: Record<string, unknown> = {}) => ({
    ...usarSinCafe(c, [panId, cafeId, jugoId]),
    stampRewardSkipParts: undefined,
    stampRewardExpectedDiscount: 10000,
    externalId: llave,
    metodoDePago: 'CASH',
    stampRewardCash: { receivedCents: totalCents, tipCents: 0, roundingMode: 'OFF' },
    stampRewardExpectedTotal: totalCents,
    ...extra,
  })
  const filaDelPremio = (orderId: string) =>
    prisma.orderDiscount.findMany({ where: { orderId }, select: { name: true, amount: true }, take: 5 })

  it('con el total que vio la clienta, la venta nace con el premio y debe justo lo que pagó', async () => {
    const c = await combo()
    const r: any = await createOrderWithItems(venueId, porFuera(c, `${SUF}-fuera-a`, 10000) as never)

    expect(r.stampReward).toMatchObject({ applied: true, amountDueCents: 10000 })
    expect((await premioDe(c.rewardId)).status).toBe('REDEEMED')
    expect((await filaDelPremio(r.id)).map(f => f.amount.toFixed(2))).toEqual(['100.00'])
  })

  it.each([
    ['subió', 9000],
    ['bajó', 11000],
  ])(
    '🔴 el total %s mientras la clienta pagaba ⇒ 409 ORDER_TOTAL_CHANGED: no nace nada y el premio queda intacto',
    async (_que, pagado) => {
      const c = await combo()
      const antes = await premioDe(c.rewardId)
      const llave = `${SUF}-fuera-b${pagado}`

      await expect(createOrderWithItems(venueId, porFuera(c, llave, pagado as number) as never)).rejects.toMatchObject({
        statusCode: 409,
        code: 'ORDER_TOTAL_CHANGED',
      })
      expect(await prisma.order.count({ where: { venueId, externalId: llave } })).toBe(0)
      expect(await premioDe(c.rewardId)).toEqual(antes)

      // El segundo «Cobrar», ya con el total de hoy, crea UNA venta con su premio.
      const r: any = await createOrderWithItems(venueId, porFuera(c, llave, 10000) as never)
      expect(r.stampReward).toMatchObject({ applied: true, amountDueCents: 10000 })
      expect(await prisma.order.count({ where: { venueId, externalId: llave } })).toBe(1)
    },
  )

  it('🔴 «sin Café» con el Café en la venta ⇒ 409 sin venta; el premio intacto', async () => {
    const c = await combo()
    const antes = await premioDe(c.rewardId)
    const llave = `${SUF}-fuera-c`

    await expect(
      createOrderWithItems(
        venueId,
        porFuera(c, llave, 14000, { stampRewardSkipParts: [{ productId: cafeId }], stampRewardExpectedDiscount: 6000 }) as never,
      ),
    ).rejects.toMatchObject({ statusCode: 409 })
    expect(await prisma.order.count({ where: { venueId, externalId: llave } })).toBe(0)
    expect(await premioDe(c.rewardId)).toEqual(antes)
  })

  it('en una réplica de la cola el combo pide red (STAMP_REWARD_NEEDS_NETWORK); el premio intacto', async () => {
    const c = await combo()
    const antes = await premioDe(c.rewardId)
    const r: any = await createOrderWithItems(venueId, porFuera(c, `${SUF}-fuera-d`, 10000, { isOfflineReplay: true }) as never)

    expect(r.stampReward).toMatchObject({ applied: false, code: 'STAMP_REWARD_NEEDS_NETWORK' })
    expect(await premioDe(c.rewardId)).toEqual(antes)
  })

  it('🔴 Codex r3 #5: una venta que YA existe con un combo no se paga con saldo mientras esté apagado; prendido, sí', async () => {
    expect(COMBO_CON_REGALO_DE_FABRICA).toBe(false)
    const c = await combo()
    const venta: any = await createOrderWithItems(venueId, porFuera(c, `${SUF}-fuera-g`, 10000) as never)
    expect(venta.stampReward).toMatchObject({ applied: true, amountDueCents: 10000 })
    const t = await tarjeta(1000)
    const cobro = (llave: string) =>
      payGiftCardBalanceOnOrder(venueId, venta.id, {
        idempotencyKey: `${SUF}-${llave}`.slice(-60),
        proof: { kind: 'CODE', code: t.codigo },
        amount: D(100),
        tip: D(0),
        staffId,
        deviceId: null,
      } as never)

    await expect(cobro('g-apagado')).rejects.toMatchObject({ statusCode: 409, code: 'STAMP_COMBO_NO_GIFT_CARD' })
    expect(await saldoDe(t.id)).toBe('1000.00')
    expect(await prisma.payment.count({ where: { venueId, orderId: venta.id } })).toBe(0)

    COMBO_CON_TARJETA_DE_REGALO.encendido = true
    await expect(cobro('g-prendido')).resolves.toBeTruthy()
    expect(await saldoDe(t.id)).toBe('900.00')
  })
})
