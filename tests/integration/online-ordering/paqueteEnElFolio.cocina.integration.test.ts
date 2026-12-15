/**
 * Integración (base REAL desechable) — hz:433063d4:D18, Task 11: cocina, estado y lo que leen las apps.
 *
 * Un folio de «Nadie» sólo de paquetes no va a cocina: sin comanda pendiente (`needsPrint` falso, el reclamo de papel se niega), pasa a
 * «Entregado» al quedar pagado por sus TRES entradas (la aceptación, el barrido de folios cerrados y la reapertura dentro del cobro), y
 * ni el evento ni la respuesta dicen «Aceptado», ni sale el aviso por correo o WhatsApp (`notifyOrderEvent`). Un folio MIXTO (paquete y
 * shake) se porta como hoy: «Por entregar», con aviso y con su comanda.
 */
import '../../__helpers__/integration-setup'
import cuid from 'cuid'
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { payCashOrder } from '@/services/mobile/order.mobile.service'
import { expireOnlineOrder } from '@/services/online-ordering/transitions.service'
import { estadoDeFolioPagado, prepararFolioPagado, syncPaidClosedFolios } from '@/services/online-ordering/folios.service'
import { claimOnlineOrderPrint } from '@/services/online-ordering/printClaim.service'
import { getInboxOrder } from '@/services/online-ordering/inbox.service'
import { getTrackingByToken } from '@/services/online-ordering/order.service'
import { armarComandasTrasCommit, authorKitchenTickets } from '@/services/kds/kitchenTicketAuthoring.service'
import { notifyOrderEvent } from '@/services/online-ordering/notifications.service'
import { socketManager } from '@/communication/sockets/managers/socketManager'
import { buildCreditPackSnapshot } from '@/services/shared/creditPacksOnPaidOrder'

jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn() },
}))
jest.mock('@/communication/sockets/managers/socketManager', () => ({
  __esModule: true,
  socketManager: { getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn(), broadcastToUser: jest.fn() },
  default: { getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn(), broadcastToUser: jest.fn() },
}))
jest.mock('@/services/dashboard/receipt.dashboard.service', () => ({ generateAndStoreReceipt: jest.fn(async () => undefined) }))
jest.mock('@/services/tpv/digitalReceipt.tpv.service', () => ({ generateDigitalReceipt: jest.fn(async () => null) }))
jest.mock('@/services/wallet/notifyPassUpdated.service', () => ({
  notifyCustomerPassUpdated: jest.fn(),
  reintentarAvisosDeTarjeta: jest.fn().mockResolvedValue({ avisados: 0, fallidos: 0, ocupados: 0 }),
}))
jest.mock('@/services/wallet/firstStampEmail.service', () => ({ sendFirstStampEmailIfDue: jest.fn() }))
jest.mock('@/services/kds/kitchenTicketAuthoring.service', () => ({
  ...jest.requireActual('@/services/kds/kitchenTicketAuthoring.service'),
  armarComandasTrasCommit: jest.fn(),
}))
jest.mock('@/services/online-ordering/notifications.service', () => ({ notifyOrderEvent: jest.fn() }))
jest.mock('@/services/alerts/opsAlert.service', () => ({ sendOpsAlert: jest.fn() }))
jest.mock('@/services/access/basePlan.service', () => ({
  ...jest.requireActual('@/services/access/basePlan.service'),
  venueHasFeatureAccess: jest.fn().mockResolvedValue(true),
}))

jest.setTimeout(120_000)

const run = cuid()
let venueId: string
let orgId: string
let staffId: string
let shakeId: string
let paqueteA: string // $1,000 · 10 clases
const D = (n: number | string) => new Prisma.Decimal(n)

beforeAll(async () => {
  orgId = (await prisma.organization.create({ data: { name: run, email: `${run}@example.test`, phone: '5550000000' } })).id
  venueId = (
    await prisma.venue.create({
      data: { organizationId: orgId, name: run, slug: `${run}-a`, status: 'LIVE_DEMO', timezone: 'America/Mexico_City' },
    })
  ).id
  staffId = (
    await prisma.staff.create({
      data: { email: `${run}-staff@example.test`, firstName: 'Caja', lastName: 'D18', venues: { create: { venueId, role: 'MANAGER' } } },
    })
  ).id
  // Un negocio con pantalla de cocina: el armado REAL (`authorKitchenTickets`) decide qué renglones salen en ella.
  await prisma.printStation.create({
    data: { venueId, name: 'Cocina', isDefault: true, hasKitchenDisplay: true, kitchenDisplaySince: new Date(Date.now() - 24 * 3_600_000) },
  })
  const categoria = await prisma.menuCategory.create({ data: { venueId, name: 'Tienda', slug: `tienda-${run}` } })
  shakeId = (
    await prisma.product.create({
      data: { venueId, sku: `SH-${run}`, name: 'Shake', categoryId: categoria.id, price: D(100), availableOnline: true },
    })
  ).id
  const yoga = (
    await prisma.product.create({
      data: { venueId, sku: `YO-${run}`, name: 'Yoga', type: 'CLASS', categoryId: categoria.id, price: D(200) },
    })
  ).id
  paqueteA = (
    await prisma.creditPack.create({
      data: { venueId, name: '10 clases', price: D(1000), validityDays: 30, items: { create: [{ productId: yoga, quantity: 10 }] } },
    })
  ).id
})

afterAll(async () => {
  const step = (fn: () => Promise<unknown>) => fn().catch(() => {})
  await step(() => prisma.kdsOrderItem.deleteMany({ where: { kdsOrder: { venueId } } }))
  await step(() => prisma.kdsOrder.deleteMany({ where: { venueId } }))
  await step(() => prisma.printStation.deleteMany({ where: { venueId } }))
  await step(() => prisma.creditTransaction.deleteMany({ where: { venueId } }))
  await step(() => prisma.creditItemBalance.deleteMany({ where: { creditPackPurchase: { venueId } } }))
  await step(() => prisma.creditPackPurchase.deleteMany({ where: { venueId } }))
  await step(() => prisma.moneyAnomaly.deleteMany({ where: { expectedState: { path: ['venueId'], equals: venueId } } }))
  await step(() => prisma.posSyncIntent.deleteMany({ where: { venueId } }))
  await step(() => prisma.paymentEffect.deleteMany({ where: { venueId } }))
  await step(() => prisma.walletPassOutbox.deleteMany({ where: { venueId } }))
  await step(() => prisma.paymentAllocation.deleteMany({ where: { order: { venueId } } }))
  await step(() => prisma.payment.deleteMany({ where: { venueId } }))
  await step(() => prisma.order.deleteMany({ where: { venueId } }))
  await step(() => prisma.shift.deleteMany({ where: { venueId } }))
  await step(() => prisma.creditPackItem.deleteMany({ where: { creditPack: { venueId } } }))
  await step(() => prisma.creditPack.deleteMany({ where: { venueId } }))
  await step(() => prisma.product.deleteMany({ where: { venueId } }))
  await step(() => prisma.menuCategory.deleteMany({ where: { venueId } }))
  await step(() => prisma.customer.deleteMany({ where: { venueId } }))
  await step(() => prisma.activityLog.deleteMany({ where: { venueId } }))
  await step(() => prisma.notification.deleteMany({ where: { venueId } }))
  await step(() => prisma.staffVenue.deleteMany({ where: { venueId } }))
  await step(() => prisma.venue.deleteMany({ where: { id: venueId } }))
  await step(() => prisma.staff.deleteMany({ where: { id: staffId } }))
  await step(() => prisma.organization.deleteMany({ where: { id: orgId } }))
  await prisma.$disconnect()
})

beforeEach(() => jest.clearAllMocks())

const fotoDe = async (packId: string) =>
  buildCreditPackSnapshot(
    await prisma.creditPack.findUniqueOrThrow({
      where: { id: packId },
      select: {
        id: true,
        name: true,
        price: true,
        currency: true,
        validityDays: true,
        items: { select: { productId: true, quantity: true } },
      },
    }),
  )

/** Un folio de «Nadie» con la forma de `crearCuentaDelPedidoEnTx`: el renglón del paquete (sin producto) y, si se pide, un shake. */
async function folio(o: { shake?: boolean } = {}) {
  const clienta = (await prisma.customer.create({ data: { venueId, firstName: 'Ana' } })).id
  const foto = await fotoDe(paqueteA)
  const total = 1000 + (o.shake ? 100 : 0)
  const orden = await prisma.order.create({
    data: {
      venueId,
      orderNumber: cuid(),
      source: 'WEB',
      type: 'PICKUP',
      originSystem: 'AVOQADO',
      contratoDePrecio: 'IVA_INCLUIDO',
      customerId: clienta,
      subtotal: D(total),
      discountAmount: D(0),
      taxAmount: D(0),
      total: D(total),
      remainingBalance: D(total),
      createdById: staffId,
      status: 'PENDING',
      paymentStatus: 'PENDING',
      orderCustomers: { create: { customerId: clienta, isPrimary: true } },
    },
  })
  const linea = await prisma.orderItem.create({
    data: {
      orderId: orden.id,
      productId: null,
      productName: foto.name,
      quantity: 1,
      unitPrice: D(1000),
      discountAmount: D(0),
      taxAmount: D(0),
      total: D(1000),
      sequence: 0,
      creditPackId: paqueteA,
      creditPackSnapshot: foto as unknown as Prisma.InputJsonValue,
      creditPackLineTitular: { create: { venueId, customerId: clienta } },
    },
  })
  if (o.shake) {
    await prisma.orderItem.create({
      data: {
        orderId: orden.id,
        productId: shakeId,
        productName: 'Shake',
        quantity: 1,
        unitPrice: D(100),
        taxAmount: D(0),
        total: D(100),
        sequence: 1,
      },
    })
  }
  const online = await prisma.onlineOrder.create({
    data: {
      venueId,
      orderId: orden.id,
      trackingToken: cuid(),
      paymentMode: 'PAY_AT_PICKUP',
      requiresAcceptance: false,
      channel: 'QR',
      status: 'PENDING_ACCEPTANCE',
      acceptDeadlineAt: new Date(Date.now() + 30 * 60_000),
    },
  })
  return { orderId: orden.id, onlineOrderId: online.id, lineaId: linea.id, total, token: online.trackingToken }
}

/** La cuenta pagada y cerrada, sin pasar por ninguna entrada del folio (como la dejaría la caja antes de aceptarlo). */
const pagada = (orderId: string, monto: number) =>
  prisma.order.update({
    where: { id: orderId },
    data: { paymentStatus: 'PAID', status: 'COMPLETED', paidAmount: D(monto), remainingBalance: D(0), completedAt: new Date() },
  })
const online = (id: string) => prisma.onlineOrder.findUniqueOrThrow({ where: { id } })
const efectivoDelPos = (orderId: string, centavos: number, extra: { isOfflineReplay?: boolean } = {}) =>
  payCashOrder(venueId, orderId, { amount: centavos, tip: 0, staffId, idempotencyKey: cuid(), ...extra })
const publicados = () =>
  (socketManager.broadcastToVenue as jest.Mock).mock.calls.map(c => c[2] as { orderId: string; onlineStatus?: string })
const publicadoDe = (orderId: string) =>
  publicados()
    .filter(p => p.orderId === orderId)
    .map(p => p.onlineStatus)
const avisosDe = (orderId: string) => (notifyOrderEvent as jest.Mock).mock.calls.filter(c => c[0] === orderId)

describe('estadoDeFolioPagado', () => {
  it('«Entregado» sólo con renglones y todos de paquete; sin paquete o sin renglones, «Por entregar» como siempre', () => {
    expect(estadoDeFolioPagado([{ creditPackId: 'p1' }])).toBe('COMPLETED')
    expect(estadoDeFolioPagado([{ creditPackId: 'p1' }, { creditPackId: 'p2' }])).toBe('COMPLETED')
    expect(estadoDeFolioPagado([{ creditPackId: 'p1' }, { creditPackId: null }])).toBe('ACCEPTED')
    expect(estadoDeFolioPagado([{ creditPackId: null }])).toBe('ACCEPTED')
    expect(estadoDeFolioPagado([])).toBe('ACCEPTED')
  })
})

describe('folio sólo de paquetes: sin comanda pendiente, needsPrint false; pagado pasa a «Entregado», la respuesta y el evento dicen «Entregado» y no sale aviso de «Aceptado»', () => {
  it('entrada 1 · la aceptación (ACCEPT) lo deja «Entregado»: respuesta, evento, sin comanda ni aviso', async () => {
    const f = await folio()
    await pagada(f.orderId, f.total)
    const r = await prepararFolioPagado({ venueId, orderId: f.orderId, staffId })
    expect(r).toMatchObject({ outcome: 'OK', status: 'COMPLETED' })
    const o = await online(f.onlineOrderId)
    expect(o.status).toBe('COMPLETED')
    expect(o.completedAt).toBeInstanceOf(Date)
    expect(o.acceptedAt).toBeInstanceOf(Date)
    expect(publicadoDe(f.orderId)).toEqual(['COMPLETED'])
    expect(armarComandasTrasCommit).not.toHaveBeenCalled()
    expect(avisosDe(f.orderId)).toHaveLength(0)
    // Sin marca de cocina en la cuenta: nada que el barrido de comandas retome.
    expect((await prisma.order.findUniqueOrThrow({ where: { id: f.orderId } })).kitchenPendingAt).toBeNull()
  })

  it('entrada 2 · el barrido de folios cerrados lo revive «Entregado», lo publica así y no avisa «Aceptado»', async () => {
    const f = await folio()
    expect(await expireOnlineOrder({ venueId, orderId: f.orderId, now: new Date(Date.now() + 3_600_000) })).toMatchObject({ outcome: 'OK' })
    await pagada(f.orderId, f.total)
    jest.clearAllMocks()
    await syncPaidClosedFolios({ venueId }, () => new Date())
    expect((await online(f.onlineOrderId)).status).toBe('COMPLETED')
    expect((await online(f.onlineOrderId)).completedAt).toBeInstanceOf(Date)
    expect(publicadoDe(f.orderId)).toEqual(['COMPLETED'])
    expect(avisosDe(f.orderId)).toHaveLength(0)
    expect(armarComandasTrasCommit).not.toHaveBeenCalled()
  })

  it('entrada 3 · la reapertura dentro del cobro (cuenta cancelada que recibe efectivo ya capturado) lo deja «Entregado» y lo publica tras el commit', async () => {
    const f = await folio()
    // La cuenta se canceló por otra vía y nadie leyó la bandeja: el pedido en línea sigue «por aceptar».
    await prisma.order.update({ where: { id: f.orderId }, data: { status: 'CANCELLED' } })
    jest.clearAllMocks()
    await efectivoDelPos(f.orderId, f.total * 100, { isOfflineReplay: true })
    expect((await prisma.order.findUniqueOrThrow({ where: { id: f.orderId } })).paymentStatus).toBe('PAID')
    const o = await online(f.onlineOrderId)
    expect(o.status).toBe('COMPLETED')
    expect(o.completedAt).toBeInstanceOf(Date)
    expect(publicadoDe(f.orderId)).toContain('COMPLETED')
    expect(publicadoDe(f.orderId)).not.toContain('ACCEPTED')
    expect(avisosDe(f.orderId)).toHaveLength(0)
  })

  it('sin comanda pendiente: el reclamo de papel se niega y needsPrint es falso, aunque el pedido estuviera «Por entregar»', async () => {
    const f = await folio()
    await pagada(f.orderId, f.total)
    // Un dato que la regla debe ignorar: el pedido en «Por entregar» (como lo dejaba el camino de antes) sin que nada se prepare.
    await prisma.onlineOrder.update({ where: { id: f.onlineOrderId }, data: { status: 'ACCEPTED', acceptedAt: new Date() } })
    expect(await claimOnlineOrderPrint(venueId, f.orderId, 'caja-1')).toEqual({ claimed: false })
    const inbox = await getInboxOrder({ venueId, orderId: f.orderId })
    expect(inbox).toMatchObject({ status: 'ACCEPTED', needsPrint: false })
  })
})

describe('folio mixto: la comanda sale con el shake, como hoy', () => {
  it('la aceptación lo deja «Por entregar», avisa «Aceptado» y arma la comanda; el reclamo y needsPrint siguen', async () => {
    const f = await folio({ shake: true })
    await pagada(f.orderId, f.total)
    const r = await prepararFolioPagado({ venueId, orderId: f.orderId, staffId })
    expect(r).toMatchObject({ outcome: 'OK', status: 'ACCEPTED' })
    expect((await online(f.onlineOrderId)).status).toBe('ACCEPTED')
    expect(publicadoDe(f.orderId)).toEqual(['ACCEPTED'])
    const inbox = await getInboxOrder({ venueId, orderId: f.orderId })
    expect(inbox).toMatchObject({ status: 'ACCEPTED', needsPrint: true })
    expect(await claimOnlineOrderPrint(venueId, f.orderId, 'caja-1')).toEqual({ claimed: true })
  })

  it('el barrido de folios cerrados lo revive «Por entregar» y avisa, como hoy', async () => {
    const f = await folio({ shake: true })
    expect(await expireOnlineOrder({ venueId, orderId: f.orderId, now: new Date(Date.now() + 3_600_000) })).toMatchObject({ outcome: 'OK' })
    await pagada(f.orderId, f.total)
    jest.clearAllMocks()
    await syncPaidClosedFolios({ venueId }, () => new Date())
    expect((await online(f.onlineOrderId)).status).toBe('ACCEPTED')
    expect(publicadoDe(f.orderId)).toEqual(['ACCEPTED'])
    expect(avisosDe(f.orderId)).toEqual([[f.orderId, 'ACCEPTED']])
  })
})

describe('folio sólo de paquetes: ni correo ni WhatsApp de «Aceptado» en sus tres entradas; folio mixto: el aviso de hoy', () => {
  it('sólo de paquetes: la aceptación no avisa; mixto: la aceptación avisa «Aceptado» una vez', async () => {
    const soloPaquete = await folio()
    await pagada(soloPaquete.orderId, soloPaquete.total)
    await prepararFolioPagado({ venueId, orderId: soloPaquete.orderId, staffId })
    expect(avisosDe(soloPaquete.orderId)).toHaveLength(0)

    const mixto = await folio({ shake: true })
    await pagada(mixto.orderId, mixto.total)
    await prepararFolioPagado({ venueId, orderId: mixto.orderId, staffId })
    expect(avisosDe(mixto.orderId)).toEqual([[mixto.orderId, 'ACCEPTED']])
  })
})

describe('lo que leen las apps', () => {
  it('el inbox trae creditPackId en el renglón del paquete y nada más cambia', async () => {
    const f = await folio({ shake: true })
    const inbox = await getInboxOrder({ venueId, orderId: f.orderId })
    const paquete = inbox!.items.find(i => i.name === '10 clases')!
    const shake = inbox!.items.find(i => i.name === 'Shake')!
    expect(paquete.creditPackId).toBe(paqueteA)
    expect(paquete.productId).toBeNull()
    expect('creditPackId' in shake).toBe(false)
    expect(shake).toMatchObject({ productId: shakeId, quantity: 1, unitPrice: 100, total: 100 })
  })

  it('el seguimiento público marca esPaquete en el renglón del paquete (y sólo ahí)', async () => {
    const f = await folio({ shake: true })
    const t = await getTrackingByToken(f.token)
    const paquete = t!.items.find(i => i.name === '10 clases')!
    const shake = t!.items.find(i => i.name === 'Shake')!
    expect(paquete.esPaquete).toBe(true)
    expect('esPaquete' in shake).toBe(false)
  })

  it('el seguimiento público dice si las clases del paquete ya se entregaron: no al pedir, sí al pagar, no al devolverlo', async () => {
    const f = await folio({ shake: true })
    const entregado = async () => (await getTrackingByToken(f.token))!.items.map(i => [i.name, i.creditPackDelivered])
    const asi = (si: boolean) => [
      ['10 clases', si],
      ['Shake', undefined],
    ]
    expect(await entregado()).toEqual(asi(false))
    await efectivoDelPos(f.orderId, 40000)
    expect(await entregado()).toEqual(asi(false))
    await efectivoDelPos(f.orderId, 70000)
    expect(await entregado()).toEqual(asi(true))
    // Sus clases ya usadas o vencidas siguen siendo suyas: sólo una compra devuelta deja de contar.
    const compra = { where: { orderItemId: f.lineaId } }
    await prisma.creditPackPurchase.update({ ...compra, data: { status: 'EXPIRED' } })
    expect(await entregado()).toEqual(asi(true))
    await prisma.creditPackPurchase.update({ ...compra, data: { status: 'REFUNDED' } })
    expect(await entregado()).toEqual(asi(false))
  })

  it('el seguimiento de un pedido sin paquete no lee compras', async () => {
    const f = await folio({ shake: true })
    await prisma.orderItem.update({ where: { id: f.lineaId }, data: { creditPackId: null } })
    const compras = jest.spyOn(prisma.creditPackPurchase, 'findMany')
    try {
      expect((await getTrackingByToken(f.token))!.items.every(i => !('creditPackDelivered' in i))).toBe(true)
      expect(compras).not.toHaveBeenCalled()
    } finally {
      compras.mockRestore()
    }
  })
})

describe('la pantalla de cocina, con el armado real: el paquete no se cocina (hz:433063d4:D18)', () => {
  const enCocina = async (orderId: string) =>
    (await prisma.kdsOrderItem.findMany({ where: { kdsOrder: { venueId, orderId } }, select: { productName: true } }))
      .map(i => i.productName)
      .sort()
  const marcar = (orderId: string) => prisma.order.update({ where: { id: orderId }, data: { kitchenPendingAt: new Date() } })

  it('folio mixto: la pantalla de cocina sólo trae el shake', async () => {
    const f = await folio({ shake: true })
    await pagada(f.orderId, f.total)
    await marcar(f.orderId)
    await authorKitchenTickets({ venueId, orderId: f.orderId, trigger: 'PAID' })
    expect(await enCocina(f.orderId)).toEqual(['Shake'])
  })

  it('un paquete vendido en el POS (cuenta normal, sin folio) con un shake: tampoco sale en la pantalla de cocina', async () => {
    const f = await folio({ shake: true })
    // Sin pedido en línea: una cuenta del POS con el renglón del paquete y un shake.
    await prisma.onlineOrder.delete({ where: { id: f.onlineOrderId } })
    await pagada(f.orderId, f.total)
    await marcar(f.orderId)
    await authorKitchenTickets({ venueId, orderId: f.orderId, trigger: 'PAID' })
    expect(await enCocina(f.orderId)).toEqual(['Shake'])
  })

  it('sólo el paquete: no hay comanda y la marca de cocina se limpia', async () => {
    const f = await folio()
    await pagada(f.orderId, f.total)
    await marcar(f.orderId)
    await authorKitchenTickets({ venueId, orderId: f.orderId, trigger: 'PAID' })
    expect(await enCocina(f.orderId)).toEqual([])
    expect((await prisma.order.findUniqueOrThrow({ where: { id: f.orderId } })).kitchenPendingAt).toBeNull()
  })
})
