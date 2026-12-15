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
import {
  cerrarCobroConSaldo,
  cotizarComboEnVentaNueva,
  createOrderWithItems,
  payGiftCardOnNewOrder,
} from '@/services/mobile/order.mobile.service'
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

  it('pay-new-order: falta exactamente el Café ⇒ cobra $100 del saldo y regala el Pan', async () => {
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
 * 🔴 DINERO. hz:a029cb6b:D26: el dueño sube un extra en el panel con la venta abierta. La cotización respeta el precio que vio la clienta
 * (72 h) y el cobro con saldo tiene que deber lo MISMO: manda `displayedModifierPrices` igual que la cotización. Sin ellos, la venta
 * debería más que lo cotizado y cada intento acabaría en el 409 de un solo pago.
 */
describe('hz:a029cb6b:D26 · combo con tarjeta de regalo y un extra que subió con la venta abierta (Postgres real)', () => {
  /** Pan + Café con un extra de $10 que la clienta vio y que el dueño subió a $15 + Jugo. */
  async function ventaConExtraQueSubio(nombre: string) {
    const grupo = await prisma.modifierGroup.create({ data: { venueId, name: `${nombre} ${SUF}` } })
    const avena = await prisma.modifier.create({ data: { groupId: grupo.id, name: 'Avena', price: D(10) } })
    const catalogAt = new Date().toISOString()
    await prisma.modifier.update({ where: { id: avena.id }, data: { price: D(15) } })
    const c = await combo()
    const renglon = (productId: string, displayedUnitPrice: number) => ({ productId, quantity: 1, displayedUnitPrice, catalogAt })
    return {
      c,
      cuerpo: {
        staffId,
        orderType: 'TAKEOUT' as const,
        source: 'AVOQADO_ANDROID' as const,
        customerId: clienteId,
        items: [
          renglon(panId, 6000),
          { ...renglon(cafeId, 4000), modifierIds: [avena.id], displayedModifierPrices: { [avena.id]: 1000 } },
          renglon(jugoId, 10000),
        ],
        stampRewardId: c.rewardId,
        stampRewardVersion: c.version,
        stampRewardPartsAware: true,
        stampRewardComboAware: true,
      },
    }
  }
  const pagar = (cuerpo: object, codigo: string, llave: string, pesos: number, premioCents: number, propina = 0) =>
    payGiftCardOnNewOrder(venueId, {
      ...cuerpo,
      stampRewardExpectedDiscount: premioCents,
      idempotencyKey: llave,
      proof: { kind: 'CODE', code: codigo },
      amount: D(pesos),
      tip: D(propina),
      deviceId: null,
      procesadoPor: staffId,
    } as never)

  it('🔴 con los precios vistos: cobra exactamente el total cotizado, una sola vez aunque la caja reintente', async () => {
    const { c, cuerpo } = await ventaConExtraQueSubio('Leches')
    const t = await tarjeta(1000)
    const cotizada = await cotizarComboEnVentaNueva(venueId, cuerpo as never)
    expect(cotizada.aplica).toBe(true)
    const { totalCents, rewardCents } = cotizada.desglose
    const llave = `${SUF}-extra-visto`.slice(-60)

    const r = await pagar(cuerpo, t.codigo, llave, totalCents / 100, rewardCents)
    // La respuesta se perdió: la misma llave con el mismo cuerpo contesta el mismo cobro.
    const otra = await pagar(cuerpo, t.codigo, llave, totalCents / 100, rewardCents)

    expect(r).toMatchObject({ amount: totalCents / 100, orderRemaining: 0 })
    expect(otra).toMatchObject({ amount: totalCents / 100, orderRemaining: 0 })
    expect(await saldoDe(t.id)).toBe((1000 - totalCents / 100).toFixed(2))
    expect(await prisma.order.count({ where: { venueId, externalId: `giftpay:${llave}` } })).toBe(1)
    expect(await prisma.payment.count({ where: { venueId, idempotencyKey: llave } })).toBe(1)
    expect((await premioDe(c.rewardId)).status).toBe('REDEEMED')
  })

  it('con propina: cobra el total cotizado más la propina en el mismo pago', async () => {
    const { c, cuerpo } = await ventaConExtraQueSubio('Leches propina')
    const t = await tarjeta(1000)
    const { totalCents, rewardCents } = (await cotizarComboEnVentaNueva(venueId, cuerpo as never)).desglose
    const llave = `${SUF}-propina`.slice(-60)

    const r = await pagar(cuerpo, t.codigo, llave, totalCents / 100, rewardCents, 10)

    expect(r).toMatchObject({ amount: totalCents / 100, tipAmount: 10, orderRemaining: 0 })
    expect(await saldoDe(t.id)).toBe((1000 - totalCents / 100 - 10).toFixed(2))
    expect((await premioDe(c.rewardId)).status).toBe('REDEEMED')
  })

  it('sin los precios vistos (caja anterior a D26): 409 de un solo pago; ni venta, ni débito, ni premio gastado', async () => {
    const { c, cuerpo } = await ventaConExtraQueSubio('Leches viejas')
    const t = await tarjeta(1000)
    const antes = await premioDe(c.rewardId)
    const llave = `${SUF}-extra-sin-ver`.slice(-60)

    const { totalCents, rewardCents } = (await cotizarComboEnVentaNueva(venueId, cuerpo as never)).desglose
    const sinVistos = { ...cuerpo, items: cuerpo.items.map(i => ({ ...i, displayedModifierPrices: undefined })) }

    await expect(pagar(sinVistos, t.codigo, llave, totalCents / 100, rewardCents)).rejects.toMatchObject({ statusCode: 409 })

    expect(await prisma.order.count({ where: { venueId, externalId: `giftpay:${llave}` } })).toBe(0)
    expect(await saldoDe(t.id)).toBe('1000.00')
    expect(await premioDe(c.rewardId)).toEqual(antes)
  })
})

/**
 * Codex rumbo A código r1 #2: el dinero ya entró POR FUERA de la caja («Ya pagó de otra forma» o un tipo de pago sin cajón) y la caja
 * marca `stampRewardPaidOutside`. Sin el total de D7, en efectivo exacto: el canje respeta «Usar sin Café» aunque el Café esté en la
 * venta (S4 no aplica: la clienta ya pagó lo que vio). La marca no afloja D7 ni la cola sin red.
 */
describe('Codex rumbo A código r1 #2 · «Usar sin …» con el dinero cobrado por fuera (Postgres real)', () => {
  /** Pan + Café + Jugo = $200; «sin Café» regala el Pan ($60) ⇒ $140, en efectivo exacto. */
  const porFuera = (c: { rewardId: string; version: string }, llave: string, extra: Record<string, unknown> = {}) => ({
    ...usarSinCafe(c, [panId, cafeId, jugoId]),
    externalId: llave,
    metodoDePago: 'CASH',
    stampRewardCash: { receivedCents: 14000, tipCents: 0, roundingMode: 'OFF' },
    stampRewardPaidOutside: true,
    ...extra,
  })
  const filaDelPremio = (orderId: string) =>
    prisma.orderDiscount.findMany({ where: { orderId }, select: { name: true, amount: true }, take: 5 })

  it('(a) con la marca: el Café está y la venta nace con el premio «(sin Café)» por el importe confirmado', async () => {
    const c = await combo()
    const r: any = await createOrderWithItems(venueId, porFuera(c, `${SUF}-fuera-a`) as never)

    expect(r.stampReward).toMatchObject({ applied: true, amountDueCents: 14000 })
    expect((await premioDe(c.rewardId)).status).toBe('REDEEMED')
    const filas = await filaDelPremio(r.id)
    expect(filas.map(f => ({ name: f.name, amount: f.amount.toFixed(2) }))).toEqual([{ name: 'Pan y café (sin Café)', amount: '60.00' }])
  })

  it('🔴 dirección A (e): con la marca y lo declarado MENOR que lo que debe, la venta nace igual (el dinero ya entró); sin la marca, 409', async () => {
    // Combo completo: Pan + Café + Jugo = $200, regala $100 ⇒ debe $100; la caja declaró $90.
    const completo = (c: { rewardId: string; version: string }, llave: string, extra: Record<string, unknown> = {}) =>
      porFuera(c, llave, {
        stampRewardSkipParts: undefined,
        stampRewardExpectedDiscount: 10000,
        stampRewardCash: { receivedCents: 9000, tipCents: 0, roundingMode: 'OFF' },
        ...extra,
      })
    const c = await combo()
    const r: any = await createOrderWithItems(venueId, completo(c, `${SUF}-fuera-e`) as never)
    expect(r.stampReward).toMatchObject({ applied: true, amountDueCents: 10000 })
    expect((await premioDe(c.rewardId)).status).toBe('REDEEMED')

    const otro = await combo()
    const antes = await premioDe(otro.rewardId)
    const llave = `${SUF}-fuera-e2`
    const error = await createOrderWithItems(venueId, completo(otro, llave, { stampRewardPaidOutside: undefined }) as never).catch(e => e)
    expect(error).toMatchObject({ statusCode: 409, code: 'STAMP_COMBO_CASH_SHORT' })
    expect(await prisma.order.count({ where: { venueId, externalId: llave } })).toBe(0)
    expect(await premioDe(otro.rewardId)).toEqual(antes)
  })

  it('(b) el mismo cuerpo SIN la marca: como hoy, la venta nace sin el combo y con su motivo; el premio intacto', async () => {
    const c = await combo()
    const antes = await premioDe(c.rewardId)
    const r: any = await createOrderWithItems(venueId, porFuera(c, `${SUF}-fuera-b`, { stampRewardPaidOutside: undefined }) as never)

    expect(r.stampReward).toMatchObject({ applied: false, code: 'STAMP_REWARD_AMOUNT_CHANGED' })
    expect(await premioDe(c.rewardId)).toEqual(antes)
    expect(await filaDelPremio(r.id)).toEqual([])
  })

  it('(c) la marca con el total de D7: S4 sigue y da el 409 sin venta; el premio intacto', async () => {
    const c = await combo()
    const antes = await premioDe(c.rewardId)
    const llave = `${SUF}-fuera-c`

    const error = await createOrderWithItems(
      venueId,
      porFuera(c, llave, { metodoDePago: 'CARD', stampRewardCash: undefined, stampRewardExpectedTotal: 14000 }) as never,
    ).catch(e => e)

    expect(error).toMatchObject({ statusCode: 409 })
    expect(await prisma.order.count({ where: { venueId, externalId: llave } })).toBe(0)
    expect(await premioDe(c.rewardId)).toEqual(antes)
  })

  it('(d) la marca en una réplica de la cola: el combo pide red como hoy (STAMP_REWARD_NEEDS_NETWORK); el premio intacto', async () => {
    const c = await combo()
    const antes = await premioDe(c.rewardId)
    const r: any = await createOrderWithItems(venueId, porFuera(c, `${SUF}-fuera-d`, { isOfflineReplay: true }) as never)

    expect(r.stampReward).toMatchObject({ applied: false, code: 'STAMP_REWARD_NEEDS_NETWORK' })
    expect(await premioDe(c.rewardId)).toEqual(antes)
  })
})

/**
 * 🔴 DINERO. hz:a029cb6b:D26 (Codex r1 #1): la caja sólo suelta la venta con combo («No se cobró, cobra otra vez») cuando el SERVIDOR
 * CERRÓ la llave. Preguntar no basta: el primer envío podía seguir en camino y cobrar después de que la cajera cobró de otra forma.
 */
describe('hz:a029cb6b:D26 · cerrar un cobro con saldo en duda (Postgres real)', () => {
  const pagarCombo = (c: { rewardId: string; version: string }, codigo: string, llave: string) =>
    payGiftCardOnNewOrder(venueId, {
      ...usarSinCafe(c, [panId, jugoId]),
      idempotencyKey: llave,
      proof: { kind: 'CODE', code: codigo },
      amount: D(100),
      tip: D(0),
      deviceId: null,
      procesadoPor: staffId,
    } as never)

  it('🔴 sin cobro: la cierra, y el primer envío que llega tarde ya no cobra, no crea venta ni gasta el premio', async () => {
    const c = await combo()
    const t = await tarjeta(1000)
    const antes = await premioDe(c.rewardId)
    const llave = `${SUF}-cerrada`.slice(-60)

    expect(await cerrarCobroConSaldo(venueId, llave, staffId)).toBeNull()
    expect(await cerrarCobroConSaldo(venueId, llave, staffId)).toBeNull() // «Reintentar» otra vez: sigue cerrada
    reiniciarSellosParaPruebas() // Codex r2 #1: el SERVIDOR se reinicia (o contesta otro proceso) entre el cierre y el envío tardío
    await expect(pagarCombo(c, t.codigo, llave)).rejects.toMatchObject({ statusCode: 409, code: 'GIFT_CARD_PAYMENT_CLOSED' })

    expect(await saldoDe(t.id)).toBe('1000.00')
    expect(await premioDe(c.rewardId)).toEqual(antes)
    expect(await prisma.order.count({ where: { venueId, externalId: `giftpay:${llave}` } })).toBe(0)
  })

  it('ya cobrado: contesta ese cobro y no cierra nada', async () => {
    const c = await combo()
    const t = await tarjeta(1000)
    const llave = `${SUF}-ya-cobrada`.slice(-60)
    await pagarCombo(c, t.codigo, llave)

    expect(await cerrarCobroConSaldo(venueId, llave, staffId)).toMatchObject({ amount: 100, orderRemaining: 0 })
    expect(await pagarCombo(c, t.codigo, llave)).toMatchObject({ amount: 100, replay: true })
    expect(await saldoDe(t.id)).toBe('900.00')
  })

  it('🔴 al mismo tiempo que el cobro: o contesta el cobro, o lo cierra y no se cobra; nunca «no se cobró» con el saldo descontado', async () => {
    for (let i = 0; i < 6; i++) {
      const c = await combo()
      const t = await tarjeta(1000)
      const llave = `${SUF}-carrera-${i}`.slice(-60)
      const [cobro, cierre] = await Promise.allSettled([
        pagarCombo(c, t.codigo, llave),
        new Promise(r => setTimeout(r, i * 15)).then(() => cerrarCobroConSaldo(venueId, llave, staffId)),
      ])
      if (cierre.status === 'rejected') throw cierre.reason
      const cobrado = cierre.value !== null
      expect(cobro.status).toBe(cobrado ? 'fulfilled' : 'rejected')
      expect(await saldoDe(t.id)).toBe(cobrado ? '900.00' : '1000.00')
      expect((await premioDe(c.rewardId)).status).toBe(cobrado ? 'REDEEMED' : 'PENDING')
    }
  })
})
