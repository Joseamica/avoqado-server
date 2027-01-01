// tests/integration/online-ordering/alLlegar.yaLlego.integration.test.ts
/**
 * Integration (REAL DB) — pedir sin caja prendida, piezas 4b, 4c1 y 4d: «Ya llegó» convierte el pedido que la clienta guardó con la
 * tienda cerrada en el folio normal de pagar en caja. Aquí, la conversión: la cuenta que nace por el escritor de la tienda en modo caja
 * (precio, menú, categoría, extras, canje, cierre en $0 con su vale y su comanda), el `CAMBIO_DE_TOTAL` con el `ahora` exacto del motor
 * y lo que se quita, lo que la caja no pide (tienda cerrada, pausada, mínimo, horario del día) y lo que contesta al repetir.
 * Los demás temas, cada uno en su archivo: `alLlegar.yaLlego.cruces` (candados y transacciones), `alLlegar.yaLlego.caja` (rutas, las
 * excepciones de la caja por HTTP, cocina, reportes), `alLlegar.yaLlego.tienda` (de la cotización de la tienda a la conversión, los 60
 * folios, el plan real) y `alLlegar.yaLlego.ficha` (FICHA_INACTIVA). El negocio de prueba y los ayudantes: `alLlegar.mundo.ts`.
 */
import { randomUUID } from 'node:crypto'
import { Prisma } from '@prisma/client'
import { formatInTimeZone } from 'date-fns-tz'
import prisma from '@/utils/prismaClient'
import { assertOrderingPlan } from '@/middlewares/requirePublicVenueFeatureStrict.middleware'
import { armarComandasTrasCommit } from '@/services/kds/kitchenTicketAuthoring.service'
import { payCashOrder } from '@/services/mobile/order.mobile.service'
import { foliosPorPagarWhere, unpaidFoliosWhere } from '@/services/online-ordering/constants'
import { listFolios } from '@/services/online-ordering/folios.service'
import { clearPublicMenuCache } from '@/services/online-ordering/menu.service'
import { quoteCart } from '@/services/online-ordering/quote.service'
import { cancelOnlineOrderByStaff, markOnlineOrderDelivered, markOnlineOrderReady } from '@/services/online-ordering/transitions.service'
import { guardadoVivoWhere } from '@/services/online-ordering/alLlegar/vivo'
import { notifyCustomerPassUpdated } from '@/services/wallet/notifyPassUpdated.service'
import { OTRO_DIA, PESOS, SIN_HORARIO, TZ, hastaQue, mundoYaLlego, planPerdido } from './alLlegar.mundo'

jest.mock('@/communication/sockets/managers/socketManager', () => {
  const sm = { getServer: jest.fn(), getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn(), broadcastToUser: jest.fn() }
  return { __esModule: true, default: sm, socketManager: sm }
})
jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn(), broadcastToUser: jest.fn() },
}))
jest.mock('@/communication/sockets/terminal-registry', () => ({
  normalizeTerminalId: (id: string) => jest.requireActual('@/utils/terminalSerial').terminalIdentityKey(id),
  terminalRegistry: { getTerminal: jest.fn(), getAllTerminalIds: jest.fn(() => []) },
}))
jest.mock('@/services/alerts/opsAlert.service', () => ({ sendOpsAlert: jest.fn() }))
jest.mock('@/services/dashboard/receipt.dashboard.service', () => ({ generateAndStoreReceipt: jest.fn().mockResolvedValue(undefined) }))
jest.mock('@/services/tpv/digitalReceipt.tpv.service', () => ({ generateDigitalReceipt: jest.fn().mockResolvedValue(null) }))
jest.mock('@/services/wallet/notifyPassUpdated.service', () => ({
  notifyCustomerPassUpdated: jest.fn(async () => ({ notified: 0 })),
  reintentarAvisosDeTarjeta: jest.fn().mockResolvedValue({ avisados: 0, fallidos: 0, ocupados: 0 }),
}))
jest.mock('@/services/wallet/firstStampEmail.service', () => ({ sendFirstStampEmailIfDue: jest.fn() }))
jest.mock('@/services/online-ordering/notifications.service', () => ({
  ...jest.requireActual('@/services/online-ordering/notifications.service'),
  notifyOrderEvent: jest.fn(async () => undefined),
}))
// La comanda se arma después del commit sin esperarla: aquí se cuenta la llamada y se arma a mano (`comandas`).
jest.mock('@/services/kds/kitchenTicketAuthoring.service', () => ({
  ...jest.requireActual('@/services/kds/kitchenTicketAuthoring.service'),
  armarComandasTrasCommit: jest.fn(async () => undefined),
}))
jest.mock('@/services/superadmin/platformSettings.service', () => ({
  ...jest.requireActual('@/services/superadmin/platformSettings.service'),
  getVatRateBps: jest.fn(async () => 1600),
}))
// «Ya llegó» pide el plan antes de convertir; aquí pasa salvo en las pruebas que lo quitan. El negocio operativo es el real.
jest.mock('@/middlewares/requirePublicVenueFeatureStrict.middleware', () => ({
  ...jest.requireActual('@/middlewares/requirePublicVenueFeatureStrict.middleware'),
  assertOrderingPlan: jest.fn(async () => undefined),
}))

jest.setTimeout(120_000)

describe('pedir sin caja prendida · «Ya llegó» convierte el guardado en el folio de pagar en caja (integration, real DB)', () => {
  const m = mundoYaLlego({ clave: 'conv' })
  const {
    guardado,
    convertir,
    llegadas,
    totalDe,
    sinEscribir,
    cerradoSinConvertir,
    postingsQuietos,
    comandas,
    clienta,
    cupon,
    automatico,
    agotarCupon,
    gastarPuntos,
  } = m

  it('crea el folio normal de 30 min con el mismo folio y token; repetir (respuesta perdida) contesta YA_LLEGO en «Por pagar»', async () => {
    const g = await guardado()
    const ahora = new Date()
    const r = await convertir(g.id, { now: ahora })
    expect(r).toEqual({ outcome: 'OK', orderId: expect.any(String), folio: g.folio, pagado: false, estadoFolio: 'POR_PAGAR' })
    const cuenta = await prisma.order.findUniqueOrThrow({ where: { id: r.orderId! }, include: { onlineOrder: true } })
    expect(cuenta).toMatchObject({ externalId: `guardado:${g.id}`, orderNumber: g.folio, paymentStatus: 'PENDING' })
    expect(PESOS(cuenta.total)).toBe('200.00')
    expect(cuenta.onlineOrder).toMatchObject({
      trackingToken: g.trackingToken,
      paymentMode: 'PAY_AT_PICKUP',
      requiresAcceptance: false,
      status: 'PENDING_ACCEPTANCE',
    })
    expect(cuenta.onlineOrder!.acceptDeadlineAt.getTime()).toBe(ahora.getTime() + 30 * 60_000)
    expect(await prisma.onlineOrderGuardado.findUniqueOrThrow({ where: { id: g.id } })).toMatchObject({
      status: 'LLEGO',
      llegoAt: ahora,
      orderId: r.orderId,
    })
    expect(await convertir(g.id)).toEqual({ outcome: 'YA_LLEGO', orderId: r.orderId, folio: g.folio, estadoFolio: 'POR_PAGAR' })
  })

  it('vencido con la lista leída antes: salía en la lista y al tocar ya venció ⇒ VENCIDO sin escribir nada', async () => {
    const valeHasta = new Date(Date.now() + 60 * 60_000)
    const g = await guardado({ valeHasta })
    // La caja leyó su lista un minuto antes de que venciera: ahí estaba.
    const leidaAntes = new Date(valeHasta.getTime() - 60_000)
    expect(await prisma.onlineOrderGuardado.count({ where: { ...guardadoVivoWhere(m.venueId, leidaAntes), id: g.id } })).toBe(1)
    expect(await convertir(g.id, { now: new Date(valeHasta.getTime() + 1_000) })).toEqual({ outcome: 'VENCIDO', folio: g.folio })
    await sinEscribir(g)
  })

  it('precio que bajó: nace sin preguntar, con el total menor', async () => {
    const g = await guardado()
    await prisma.product.update({ where: { id: m.productoP }, data: { price: 90 } })
    try {
      const r = await convertir(g.id)
      expect(r).toMatchObject({ outcome: 'OK', pagado: false })
      expect(await totalDe(r.orderId!)).toBe('180.00')
    } finally {
      await prisma.product.update({ where: { id: m.productoP }, data: { price: 100 } })
    }
  })

  it('precio que subió en un pedido sin ficha: CAMBIO_DE_TOTAL con el ahora sin escribir nada; con `totalAceptado` nace una sola vez', async () => {
    const g = await guardado()
    await prisma.product.update({ where: { id: m.productoP }, data: { price: 110 } })
    try {
      expect(await convertir(g.id)).toEqual({ outcome: 'CAMBIO_DE_TOTAL', folio: g.folio, antes: '200.00', ahora: '220.00', quitar: [] })
      await sinEscribir(g)
      const r = await convertir(g.id, { totalAceptado: '220.00' })
      expect(r).toMatchObject({ outcome: 'OK' })
      expect(await totalDe(r.orderId!)).toBe('220.00')
      // El segundo toque se repite (respuesta perdida) con el mismo `totalAceptado`: confirma lo que ya nació, no abre otra cuenta.
      expect(await convertir(g.id, { totalAceptado: '220.00' })).toEqual({
        outcome: 'YA_LLEGO',
        orderId: r.orderId,
        folio: g.folio,
        estadoFolio: 'POR_PAGAR',
      })
      expect(await prisma.order.count({ where: { venueId: m.venueId, externalId: `guardado:${g.id}` } })).toBe(1)
      expect(await llegadas(g.id)).toBe(1)
    } finally {
      await prisma.product.update({ where: { id: m.productoP }, data: { price: 100 } })
    }
  })

  it('precio bajo el pedido mínimo: la caja no pide mínimo y nace', async () => {
    await prisma.onlineOrderingSettings.update({ where: { venueId: m.venueId }, data: { minOrderAmount: 150 } })
    await prisma.product.update({ where: { id: m.productoP }, data: { price: 70 } })
    try {
      const g = await guardado({ total: '140.00' })
      const r = await convertir(g.id)
      expect(r).toMatchObject({ outcome: 'OK' })
      expect(await totalDe(r.orderId!)).toBe('140.00')
    } finally {
      await prisma.product.update({ where: { id: m.productoP }, data: { price: 100 } })
    }
  })

  it('el premio que eligió: nace con él aplicado, lo canjea y despierta su pase de Wallet después del commit', async () => {
    const c = await clienta({ premio: 10 })
    const g = await guardado({ customerId: c.id, telefono: c.phone, beneficios: { premioId: c.premioId }, total: '190.00' })
    const r = await convertir(g.id)
    expect(r).toMatchObject({ outcome: 'OK', pagado: false, estadoFolio: 'POR_PAGAR' })
    expect(await totalDe(r.orderId!)).toBe('190.00')
    expect(await prisma.stampReward.findUniqueOrThrow({ where: { id: c.premioId } })).toMatchObject({ status: 'REDEEMED' })
    const avisos = () => jest.mocked(notifyCustomerPassUpdated).mock.calls
    await hastaQue(async () => avisos().some(([v, cliente]) => v === m.venueId && cliente === c.id))
    expect(avisos()).toContainEqual([m.venueId, c.id])
  })

  // hz:8095744c:D14: un premio de varias partes elegido en la tienda para «Al llegar».
  it('el premio COMBO que eligió: nace con sus dos piezas gratis y lo canjea; si ya se usó, CAMBIO_DE_TOTAL sin escribir nada', async () => {
    const { categoryId } = await prisma.product.findUniqueOrThrow({ where: { id: m.productoP } })
    const pan = await prisma.product.create({
      data: { venueId: m.venueId, categoryId, name: 'Pan del combo', sku: `combo-${m.venueId}`, price: 50, availableOnline: true },
    })
    clearPublicMenuCache()
    const pide = async () => {
      const c = await clienta({ premio: 1 })
      await prisma.stampReward.update({
        where: { id: c.premioId },
        data: {
          rewardType: 'FREE_PRODUCT',
          rewardValue: null,
          parts: [
            { tipo: 'PRODUCTO', productId: m.productoP, nombre: 'P' },
            { tipo: 'PRODUCTO', productId: pan.id, nombre: 'Pan' },
          ],
        },
      })
      // 2 × P $100 + Pan $50 = $250; el combo regala un P y el Pan ⇒ $100.
      const items = [
        { productId: m.productoP, quantity: 2 },
        { productId: pan.id, quantity: 1 },
      ]
      const g = await guardado({ customerId: c.id, telefono: c.phone, beneficios: { premioId: c.premioId }, items, total: '100.00' })
      return { c, g }
    }

    const bien = await pide()
    const r = await convertir(bien.g.id)
    expect(r).toMatchObject({ outcome: 'OK', pagado: false, estadoFolio: 'POR_PAGAR' })
    expect(await totalDe(r.orderId!)).toBe('100.00')
    expect(await prisma.stampReward.findUniqueOrThrow({ where: { id: bien.c.premioId } })).toMatchObject({ status: 'REDEEMED' })
    expect(await prisma.orderDiscount.count({ where: { orderId: r.orderId! } })).toBe(1)

    const usado = await pide()
    await prisma.stampReward.update({ where: { id: usado.c.premioId }, data: { status: 'REDEEMED', redeemedAt: new Date() } })
    expect(await convertir(usado.g.id)).toMatchObject({ outcome: 'CAMBIO_DE_TOTAL' })
    expect(await prisma.order.count({ where: { venueId: m.venueId, customerId: usado.c.id } })).toBe(0)
  })

  it('premio ya usado: CAMBIO_DE_TOTAL sin escribir nada; con `quitarBeneficios` nace sin él', async () => {
    const c = await clienta({ premio: 10 })
    const g = await guardado({ customerId: c.id, telefono: c.phone, beneficios: { premioId: c.premioId }, total: '190.00' })
    await prisma.stampReward.update({ where: { id: c.premioId }, data: { status: 'REDEEMED', redeemedAt: new Date() } })
    expect(await convertir(g.id)).toEqual({
      outcome: 'CAMBIO_DE_TOTAL',
      folio: g.folio,
      antes: '190.00',
      ahora: '200.00',
      quitar: ['PREMIO'],
    })
    await sinEscribir(g)
    // Si no lo quitara, volvería a chocar con el premio usado.
    const r = await convertir(g.id, { quitarBeneficios: ['PREMIO'], totalAceptado: '200.00' })
    expect(r).toMatchObject({ outcome: 'OK' })
    expect(await totalDe(r.orderId!)).toBe('200.00')
  })

  it('puntos usados en otra compra: quita los puntos con el ahora exacto; con `quitarBeneficios` nace sin ellos y conserva el premio', async () => {
    const c = await clienta({ premio: 10, puntos: 500 })
    // $200 − $10 (premio) − $5 (500 puntos a $0.01) = $185.
    const g = await guardado({ customerId: c.id, telefono: c.phone, beneficios: { premioId: c.premioId, puntos: 500 }, total: '185.00' })
    await gastarPuntos(c.id)
    expect(await convertir(g.id)).toEqual({
      outcome: 'CAMBIO_DE_TOTAL',
      folio: g.folio,
      antes: '185.00',
      ahora: '190.00',
      quitar: ['PUNTOS'],
    })
    await sinEscribir(g)
    expect(await prisma.stampReward.findUniqueOrThrow({ where: { id: c.premioId } })).toMatchObject({ status: 'PENDING', redeemedAt: null })
    const r = await convertir(g.id, { quitarBeneficios: ['PUNTOS'], totalAceptado: '190.00' })
    expect(r).toMatchObject({ outcome: 'OK' })
    expect(await totalDe(r.orderId!)).toBe('190.00')
    expect(await prisma.stampReward.findUniqueOrThrow({ where: { id: c.premioId } })).toMatchObject({ status: 'REDEEMED' })
    expect(await prisma.loyaltyTransaction.count({ where: { customerId: c.id, type: 'REDEEM' } })).toBe(0)
  })

  it('precio que sube con todos los beneficios vigentes: el ahora exacto del motor, sin quitar nada', async () => {
    const c = await clienta({ premio: 10, puntos: 500 })
    const cc = await cupon()
    // $200 − $20 (10 %) − $10 (premio) − $5 (500 puntos) = $165; con P a $110: $220 − $22 − $10 − $5 = $183.
    const g = await guardado({
      customerId: c.id,
      telefono: c.phone,
      beneficios: { cupon: cc.codigo, premioId: c.premioId, puntos: 500 },
      total: '165.00',
    })
    await prisma.product.update({ where: { id: m.productoP }, data: { price: 110 } })
    try {
      expect(await convertir(g.id)).toEqual({ outcome: 'CAMBIO_DE_TOTAL', folio: g.folio, antes: '165.00', ahora: '183.00', quitar: [] })
    } finally {
      await prisma.product.update({ where: { id: m.productoP }, data: { price: 100 } })
    }
    await sinEscribir(g)
  })

  it('hz:2eb4740a:D4 · pidió con su cupón y llega fuera de sus días, o el dueño los cambió mientras: se respeta, sin «cambió el total»', async () => {
    const c = await clienta({})
    const cc = await cupon()
    const g = await guardado({ customerId: c.id, telefono: c.phone, beneficios: { cupon: cc.codigo }, total: '180.00' })
    const manana = Number(formatInTimeZone(new Date(Date.now() + 86_400_000), TZ, 'i')) % 7
    await prisma.discount.update({ where: { id: cc.discountId }, data: { daysOfWeek: [manana] } })
    const r = await convertir(g.id)
    expect(r).toMatchObject({ outcome: 'OK' })
    expect(await totalDe(r.orderId!)).toBe('180.00')
  })

  it('confirmó quitar el cupón y antes del segundo toque se gastan los puntos: quita los dos y nunca vuelve a meter el cupón', async () => {
    const c = await clienta({ premio: 10, puntos: 500 })
    const cc = await cupon(1)
    // $200 − $20 (10 %) − $5 (500 puntos) = $175.
    const g = await guardado({ customerId: c.id, telefono: c.phone, beneficios: { cupon: cc.codigo, puntos: 500 }, total: '175.00' })
    await agotarCupon(cc.couponCodeId)
    expect(await convertir(g.id)).toEqual({
      outcome: 'CAMBIO_DE_TOTAL',
      folio: g.folio,
      antes: '175.00',
      ahora: '195.00',
      quitar: ['CUPON'],
    })
    // Entre los dos toques el código vuelve a tener lugar (si la prueba lo metiera, el ahora sería $180) y los puntos se gastan.
    await prisma.couponCode.update({ where: { id: cc.couponCodeId }, data: { currentUses: 0 } })
    await gastarPuntos(c.id)
    expect(await convertir(g.id, { quitarBeneficios: ['CUPON'], totalAceptado: '195.00' })).toEqual({
      outcome: 'CAMBIO_DE_TOTAL',
      folio: g.folio,
      antes: '195.00',
      ahora: '200.00',
      quitar: ['CUPON', 'PUNTOS'],
    })
    await sinEscribir(g)
  })

  it('cupón agotado, premio válido y carrito bajo el mínimo: el ahora lleva el premio, el mínimo no lo rechaza y nace con él', async () => {
    await prisma.onlineOrderingSettings.update({ where: { venueId: m.venueId }, data: { minOrderAmount: 150 } })
    const c = await clienta({ premio: 10 })
    const cc = await cupon(1)
    // 1 × P: $100 − $10 (10 %) − $10 (premio) = $80.
    const g = await guardado({
      items: [{ productId: m.productoP, quantity: 1 }],
      customerId: c.id,
      telefono: c.phone,
      beneficios: { cupon: cc.codigo, premioId: c.premioId },
      total: '80.00',
    })
    await agotarCupon(cc.couponCodeId)
    expect(await convertir(g.id)).toEqual({ outcome: 'CAMBIO_DE_TOTAL', folio: g.folio, antes: '80.00', ahora: '90.00', quitar: ['CUPON'] })
    await sinEscribir(g)
    const r = await convertir(g.id, { quitarBeneficios: ['CUPON'], totalAceptado: '90.00' })
    expect(r).toMatchObject({ outcome: 'OK' })
    expect(await totalDe(r.orderId!)).toBe('90.00')
    expect(await prisma.stampReward.findUniqueOrThrow({ where: { id: c.premioId } })).toMatchObject({ status: 'REDEEMED' })
  })

  it('CAMBIO_DE_TOTAL no escribe nada aunque el motor, el cupón y el premio ya hubieran escrito antes de que faltaran los puntos', async () => {
    await postingsQuietos()
    const c = await clienta({ premio: 10, puntos: 500, grupo: true })
    const auto = await automatico(c.grupoId!, 10)
    const cc = await cupon()
    // $200 − $10 (automático) − $20 (el cupón nace con 10 % de lo que queda, $19, y el recálculo del canje del premio re-deriva
    // el % de cuenta sobre los renglones, `importesDeLasFilas`) − $10 (premio) − $5 (500 puntos) = $155; sin los puntos, $160.
    const g = await guardado({
      customerId: c.id,
      telefono: c.phone,
      beneficios: { cupon: cc.codigo, premioId: c.premioId, puntos: 500 },
      total: '155.00',
    })
    await gastarPuntos(c.id)
    const DE_BENEFICIOS = ['DISCOUNT_APPLIED', 'STAMP_REWARD_REDEEMED', 'LOYALTY_POINTS_REDEEMED']
    const bitacoraDeBeneficios = () => prisma.activityLog.count({ where: { venueId: m.venueId, action: { in: DE_BENEFICIOS } } })
    const vales = () => prisma.inventoryPosting.count({ where: { venueId: m.venueId } })
    const [bitacoraAntes, valesAntes] = [await bitacoraDeBeneficios(), await vales()]

    expect(await convertir(g.id)).toEqual({
      outcome: 'CAMBIO_DE_TOTAL',
      folio: g.folio,
      antes: '155.00',
      ahora: '160.00',
      quitar: ['PUNTOS'],
    })

    await sinEscribir(g)
    expect(await prisma.onlineOrder.count({ where: { trackingToken: g.trackingToken } })).toBe(0)
    expect(await prisma.customer.findUniqueOrThrow({ where: { id: c.id } })).toMatchObject({ loyaltyPoints: 0 })
    expect(await prisma.loyaltyTransaction.count({ where: { customerId: c.id } })).toBe(0)
    expect(await prisma.stampReward.findUniqueOrThrow({ where: { id: c.premioId } })).toMatchObject({
      status: 'PENDING',
      redeemedAt: null,
      orderDiscountId: null,
    })
    expect(await prisma.couponCode.findUniqueOrThrow({ where: { id: cc.couponCodeId } })).toMatchObject({ currentUses: 0 })
    expect(await prisma.couponRedemption.count({ where: { couponCodeId: cc.couponCodeId } })).toBe(0)
    expect(await prisma.discount.findUniqueOrThrow({ where: { id: cc.discountId } })).toMatchObject({ currentUses: 0 })
    expect(await prisma.discount.findUniqueOrThrow({ where: { id: auto.id } })).toMatchObject({ currentUses: 0 })
    expect(await prisma.walletPassOutbox.count({ where: { venueId: m.venueId, customerId: c.id } })).toBe(0)
    expect(await prisma.activityLog.count({ where: { entity: 'StampReward', entityId: c.premioId } })).toBe(0)
    expect(await bitacoraDeBeneficios()).toBe(bitacoraAntes)
    expect(await vales()).toBe(valesAntes)
    expect(jest.mocked(notifyCustomerPassUpdated).mock.calls.filter(([, cliente]) => cliente === c.id)).toEqual([])
  })

  it.each<[string, Prisma.OnlineOrderingSettingsUpdateInput]>([
    ['pausada', { manualPause: true }],
    ['apagada', { enabled: false }],
    ['de sólo tarjeta', { acceptsPayAtPickup: false, acceptsCardOnline: true }],
    ['fuera de horario', { hours: SIN_HORARIO }],
  ])('tienda %s: igual convierte (la caja no pide la tienda abierta)', async (_nombre, ajuste) => {
    await prisma.onlineOrderingSettings.update({ where: { venueId: m.venueId }, data: ajuste })
    const g = await guardado()
    expect(await convertir(g.id)).toMatchObject({ outcome: 'OK', folio: g.folio })
  })

  it('plan perdido: NO_SE_PUEDE_CONVERTIR con su motivo; el guardado queda cerrado con lo que contestó, sin cuenta', async () => {
    const g = await guardado()
    jest.mocked(assertOrderingPlan).mockRejectedValueOnce(planPerdido())
    expect(await convertir(g.id)).toEqual({ outcome: 'NO_SE_PUEDE_CONVERTIR', motivo: 'PLAN', folio: g.folio })
    await cerradoSinConvertir(g, { outcome: 'NO_SE_PUEDE_CONVERTIR', motivo: 'PLAN' })
  })

  it('respuesta perdida y luego producto retirado y plan perdido: el reintento contesta YA_LLEGO sin volver a preparar', async () => {
    const g = await guardado()
    const r = await convertir(g.id)
    await prisma.product.update({ where: { id: m.productoP }, data: { availableOnline: false } })
    jest.mocked(assertOrderingPlan).mockClear().mockRejectedValue(planPerdido())
    try {
      expect(await convertir(g.id)).toEqual({ outcome: 'YA_LLEGO', orderId: r.orderId, folio: g.folio, estadoFolio: 'POR_PAGAR' })
      expect(assertOrderingPlan).not.toHaveBeenCalled()
    } finally {
      await prisma.product.update({ where: { id: m.productoP }, data: { availableOnline: true } })
    }
  })

  it('un menú de otro día no frena a la caja (todo el día); la tienda sí lo ve no disponible', async () => {
    const pedido = [{ productId: m.productoB, quantity: 1 }]
    const sinMenu = await quoteCart(m.venueId, pedido)
    expect(sinMenu.issues.filter(i => i.code === 'PRODUCT_UNAVAILABLE')).toEqual([])
    const menu = await prisma.menu.create({
      data: { venueId: m.venueId, name: `Sólo otro día ${m.RUN}`, active: true, appliesToOnline: true, availableDays: [OTRO_DIA] },
    })
    await prisma.menuCategoryAssignment.create({ data: { menuId: menu.id, categoryId: m.categoriaB } })
    try {
      const tienda = await quoteCart(m.venueId, pedido)
      expect(tienda.issues).toEqual(
        expect.arrayContaining([expect.objectContaining({ code: 'PRODUCT_UNAVAILABLE', productId: m.productoB })]),
      )
      const g = await guardado({ items: pedido, total: '100.00' })
      expect(await convertir(g.id)).toMatchObject({ outcome: 'OK' })
    } finally {
      await prisma.menuCategoryAssignment.deleteMany({ where: { menuId: menu.id } })
      await prisma.menu.delete({ where: { id: menu.id } })
    }
  })

  it('una categoría fuera de su horario del día no frena a la caja; la tienda sí la ve no disponible', async () => {
    const pedido = [{ productId: m.productoB, quantity: 1 }]
    // Sólo otro día de la semana, sin menús: la regla es el horario PROPIO de la categoría (no el de un menú).
    await prisma.menuCategory.update({ where: { id: m.categoriaB }, data: { availableDays: [OTRO_DIA] } })
    clearPublicMenuCache()
    try {
      const tienda = await quoteCart(m.venueId, pedido)
      expect(tienda.issues).toEqual(
        expect.arrayContaining([expect.objectContaining({ code: 'PRODUCT_UNAVAILABLE', productId: m.productoB })]),
      )
      const g = await guardado({ items: pedido, total: '100.00' })
      const r = await convertir(g.id)
      expect(r).toMatchObject({ outcome: 'OK', folio: g.folio })
      expect(await totalDe(r.orderId!)).toBe('100.00')
    } finally {
      await prisma.menuCategory.update({ where: { id: m.categoriaB }, data: { availableDays: [] } })
      clearPublicMenuCache()
    }
  })

  it('menú vencido por fecha: PRODUCTO_NO_DISPONIBLE con el nombre del platillo; cierra el guardado, sin cuenta', async () => {
    const menu = await prisma.menu.create({
      data: {
        venueId: m.venueId,
        name: `Vencido ${m.RUN}`,
        active: true,
        appliesToOnline: true,
        availableDays: [],
        endDate: new Date(Date.now() - 24 * 3_600_000),
      },
    })
    await prisma.menuCategoryAssignment.create({ data: { menuId: menu.id, categoryId: m.categoriaB } })
    try {
      const g = await guardado({ items: [{ productId: m.productoB, quantity: 1 }], total: '100.00' })
      expect(await convertir(g.id)).toEqual({ outcome: 'PRODUCTO_NO_DISPONIBLE', productos: ['Gorditas'], folio: g.folio })
      await cerradoSinConvertir(g, { outcome: 'PRODUCTO_NO_DISPONIBLE', productos: ['Gorditas'] })
    } finally {
      await prisma.menuCategoryAssignment.deleteMany({ where: { menuId: menu.id } })
      await prisma.menu.delete({ where: { id: menu.id } })
    }
  })

  it('extra retirado: PRODUCTO_NO_DISPONIBLE con el platillo; con el extra vigente nace con su precio', async () => {
    const conExtra = { items: [{ productId: m.productoX, quantity: 1, modifiers: [{ modifierId: m.extraM1 }] }], total: '110.00' }
    const r = await convertir((await guardado(conExtra)).id)
    expect(r).toMatchObject({ outcome: 'OK' })
    expect(await totalDe(r.orderId!)).toBe('110.00')
    await prisma.modifier.update({ where: { id: m.extraM1 }, data: { active: false } })
    try {
      const g = await guardado(conExtra)
      expect(await convertir(g.id)).toEqual({ outcome: 'PRODUCTO_NO_DISPONIBLE', productos: ['Tacos'], folio: g.folio })
      await cerradoSinConvertir(g, { outcome: 'PRODUCTO_NO_DISPONIBLE', productos: ['Tacos'] })
    } finally {
      await prisma.modifier.update({ where: { id: m.extraM1 }, data: { active: true } })
    }
  })

  it('canje que la deja en $0: PAID, «Por entregar», cero pagos, un vale de inventario y una comanda; repetir ⇒ YA_LLEGO POR_ENTREGAR', async () => {
    const c = await clienta({ premio: 100 })
    const g = await guardado({
      items: [{ productId: m.productoP, quantity: 1 }],
      total: '0.00',
      customerId: c.id,
      telefono: c.phone,
      beneficios: { premioId: c.premioId },
    })
    const r = await convertir(g.id)
    expect(r).toEqual({ outcome: 'OK', orderId: expect.any(String), folio: g.folio, pagado: true, estadoFolio: 'POR_ENTREGAR' })
    const orderId = r.orderId!
    const cuenta = await prisma.order.findUniqueOrThrow({ where: { id: orderId } })
    expect(cuenta).toMatchObject({ paymentStatus: 'PAID', status: 'COMPLETED' })
    expect(PESOS(cuenta.total)).toBe('0.00')
    expect(PESOS(cuenta.remainingBalance)).toBe('0.00')
    expect(cuenta.completedAt).not.toBeNull()
    expect(cuenta.kitchenPendingAt).not.toBeNull()
    expect(await prisma.payment.count({ where: { orderId } })).toBe(0)
    expect(await prisma.onlineOrder.findUniqueOrThrow({ where: { orderId } })).toMatchObject({ status: 'ACCEPTED' })
    expect(await prisma.inventoryPosting.count({ where: { venueId: m.venueId, sourceId: orderId, effectKind: 'SALE' } })).toBe(1)
    expect(
      await prisma.activityLog.count({
        where: { venueId: m.venueId, entity: 'Order', entityId: orderId, action: 'ONLINE_ORDER_CLOSED_AT_ZERO' },
      }),
    ).toBe(1)
    expect(jest.mocked(armarComandasTrasCommit).mock.calls.filter(llamada => llamada[1] === orderId)).toEqual([
      [m.venueId, orderId, 'ROUND'],
    ])
    expect(await comandas(orderId)).toBe(1)
    await postingsQuietos()
    expect(await convertir(g.id)).toEqual({ outcome: 'YA_LLEGO', orderId, folio: g.folio, estadoFolio: 'POR_ENTREGAR' })
  })

  it('convertida y luego cancelada por la caja: repetir contesta YA_LLEGO con el folio CANCELADO', async () => {
    const g = await guardado()
    const r = await convertir(g.id)
    expect(await cancelOnlineOrderByStaff({ venueId: m.venueId, orderId: r.orderId!, staffId: m.cajeraA })).toMatchObject({ outcome: 'OK' })
    expect(await convertir(g.id)).toEqual({ outcome: 'YA_LLEGO', orderId: r.orderId, folio: g.folio, estadoFolio: 'CANCELADO' })
  })

  it('estadoFolio sigue el saldo y el estado reales: abono ⇒ POR_PAGAR; saldado y listo ⇒ POR_ENTREGAR; entregado ⇒ ENTREGADO', async () => {
    const g = await guardado()
    const orderId = (await convertir(g.id)).orderId!
    const estado = async () => (await convertir(g.id)).estadoFolio
    await payCashOrder(m.venueId, orderId, { amount: 5_000, tip: 0, staffId: m.cajeraA, idempotencyKey: randomUUID() })
    expect(await estado()).toBe('POR_PAGAR')
    await payCashOrder(m.venueId, orderId, { amount: 15_000, tip: 0, staffId: m.cajeraA, idempotencyKey: randomUUID() })
    expect(await estado()).toBe('POR_ENTREGAR')
    await listFolios({ venueId: m.venueId }) // la caja lee: el folio saldado pasa a «Por entregar» (ACCEPTED)
    expect(await prisma.onlineOrder.findUniqueOrThrow({ where: { orderId } })).toMatchObject({ status: 'ACCEPTED' })
    expect(await estado()).toBe('POR_ENTREGAR')
    expect(await markOnlineOrderReady({ venueId: m.venueId, orderId, staffId: m.cajeraA })).toMatchObject({ outcome: 'OK' })
    expect(await estado()).toBe('POR_ENTREGAR')
    expect(await markOnlineOrderDelivered({ venueId: m.venueId, orderId, staffId: m.cajeraA })).toMatchObject({ outcome: 'OK' })
    expect(await estado()).toBe('ENTREGADO')
    await postingsQuietos()
  })

  it('la cuenta que abrió «Ya llegó» sale en «Por pagar» de la caja y no ocupa el tope de los pedidos remotos', async () => {
    const g = await guardado()
    const orderId = (await convertir(g.id)).orderId!
    expect((await listFolios({ venueId: m.venueId })).toPay.map(f => f.orderId)).toContain(orderId)
    expect(await prisma.onlineOrder.count({ where: { ...foliosPorPagarWhere(m.venueId), orderId } })).toBe(1)
    expect(await prisma.onlineOrder.count({ where: { ...unpaidFoliosWhere(m.venueId), orderId } })).toBe(0)
  })
})
