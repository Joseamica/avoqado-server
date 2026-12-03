// tests/integration/online-ordering/alLlegar.yaLlego.integration.test.ts
/**
 * Integration (REAL DB) — pedir sin caja prendida, piezas 4b y 4c1: «Ya llegó». La caja convierte el pedido que la clienta guardó con
 * la tienda cerrada en el folio normal de pagar en caja. Lo que los simulacros no prueban: los candados reales (llave `guardado:<id>` →
 * admisión → `FOR UPDATE`) y sus cruces (dos cajas a la vez, contra cancelar, un desenlace de error contra una conversión), la
 * transacción que se revierte, la cuenta que nace por el escritor de la tienda en modo caja (precio, menú, extras, canje, cierre en
 * $0 con su vale y su comanda), lo que contesta al repetir y las rutas reales del POS y de la TPV con sus permisos.
 * 4c1: el `CAMBIO_DE_TOTAL` completo, con el `ahora` exacto del motor y lo que se quita, medido por una prueba que se revierte vuelta
 * por vuelta, también cuando otra caja gasta un beneficio o convierte entre el intento real y la prueba.
 * Los espías de `$transaction` y los cruces van primero: después ya corre trabajo en segundo plano (vales de inventario, cobros).
 */
import { randomUUID } from 'node:crypto'
import express from 'express'
import request from 'supertest'
import cuid from 'cuid'
import { Prisma } from '@prisma/client'
import { formatInTimeZone } from 'date-fns-tz'
import prisma from '@/utils/prismaClient'
import socketManager from '@/communication/sockets/managers/socketManager'
import sockets from '@/communication/sockets'
import { terminalRegistry } from '@/communication/sockets/terminal-registry'
import { SocketEventType } from '@/communication/sockets/types'
import { ForbiddenError } from '@/errors/AppError'
import { ORDERING_UNAVAILABLE_MESSAGE, assertOrderingPlan } from '@/middlewares/requirePublicVenueFeatureStrict.middleware'
import { armarComandasTrasCommit, authorKitchenTickets } from '@/services/kds/kitchenTicketAuthoring.service'
import { payCashOrder } from '@/services/mobile/order.mobile.service'
import type { EleccionDeBeneficios } from '@/services/online-ordering/beneficios.service'
import { foliosPorPagarWhere, unpaidFoliosWhere } from '@/services/online-ordering/constants'
import { listFolios } from '@/services/online-ordering/folios.service'
import { clearPublicMenuCache } from '@/services/online-ordering/menu.service'
import { emitOnlineOrderCreated } from '@/services/online-ordering/order.service'
import { generateOrderNumber } from '@/services/online-ordering/orderNumber'
import { quoteCart, type CartItemInput } from '@/services/online-ordering/quote.service'
import { generateTrackingToken } from '@/services/online-ordering/trackingToken'
import { cancelOnlineOrderByStaff, markOnlineOrderDelivered, markOnlineOrderReady } from '@/services/online-ordering/transitions.service'
import { escribirGuardadoEnTx } from '@/services/online-ordering/alLlegar/guardado.service'
import { guardadoVivoWhere } from '@/services/online-ordering/alLlegar/vivo'
import { yaLlego } from '@/services/online-ordering/alLlegar/yaLlego.service'
import { notifyCustomerPassUpdated } from '@/services/wallet/notifyPassUpdated.service'
import mobileRouter from '@/routes/mobile/onlineOrders.mobile.routes'
import tpvRouter from '@/routes/tpv/onlineOrders.tpv.routes'
import { aTiempo, aparcarLaSiguienteTransaccion, esperarBloqueado } from '@tests/__helpers__/candadosDePostgres'

// El guardia global rechaza `av-db-25` y hosts remotos; esta suite exige además una base desechable o la propia de la fase.
const database = new URL(process.env.TEST_DATABASE_URL ?? '')
if (
  !['localhost', '127.0.0.1'].includes(database.hostname) ||
  !/^\/(avoqado_[a-z0-9_]+_test_[a-z0-9_]+|av-db-25-[a-z0-9-]+)$/.test(database.pathname)
) {
  throw new Error('Esta suite sólo corre contra una base desechable (avoqado_<tarea>_test_<fecha> o av-db-25-<fase>) en localhost.')
}

// La sesión de la caja (el JWT) la dan las cabeceras de la prueba; el puesto, el permiso y la sucursal se resuelven de verdad en la base.
jest.mock('@/middlewares/authenticateToken.middleware', () => ({
  __esModule: true,
  authenticateTokenMiddleware: (req: any, _res: any, next: any) => {
    req.authContext = { userId: req.headers['x-test-staff'], venueId: req.headers['x-test-venue'], role: 'CASHIER' }
    next()
  },
}))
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

const RUN = Date.now()
const SELLO = String(RUN).slice(-6)
const TZ = 'America/Mexico_City'
const dia = { enabled: true, ranges: [{ open: '09:00', close: '21:00' }] }
const HORARIO = { monday: dia, tuesday: dia, wednesday: dia, thursday: dia, friday: dia, saturday: dia, sunday: dia }
const cerrado = { enabled: false, ranges: [] as Array<{ open: string; close: string }> }
const SIN_HORARIO = {
  monday: cerrado,
  tuesday: cerrado,
  wednesday: cerrado,
  thursday: cerrado,
  friday: cerrado,
  saturday: cerrado,
  sunday: cerrado,
}
const DIAS = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT']
/** Un día que no es hoy en el negocio: un menú sólo de ese día no aplica hoy en la tienda. */
const OTRO_DIA = DIAS[((Number(formatInTimeZone(new Date(), TZ, 'i')) % 7) + 3) % 7]
const PESOS = (v: Prisma.Decimal | number | string) => new Prisma.Decimal(v).toFixed(2)
const planPerdido = () => new ForbiddenError(ORDERING_UNAVAILABLE_MESSAGE, 'PLAN_REQUIRED')
const dormir = (ms: number) => new Promise(r => setTimeout(r, ms))
const hastaQue = async (listo: () => Promise<boolean>, ms = 5_000) => {
  const fin = Date.now() + ms
  while (!(await listo()) && Date.now() < fin) await dormir(25)
}

describe('pedir sin caja prendida · 4b y 4c1: «Ya llegó» convierte el guardado en el folio de pagar en caja (integration, real DB)', () => {
  let orgId: string | undefined
  let venueId: string | undefined
  let productoP: string
  let productoB: string
  let productoX: string
  let categoriaB: string
  let extraM1: string
  let cajeraA: string
  let cajeraB: string
  let cocinera: string
  let soloCobra: string
  const staffIds: string[] = []
  let seq = 0

  /** Un pedido guardado como lo deja el POST público (el escritor real, sin pasar por el POST): por default 2 × P = $200. */
  const guardado = (
    o: {
      items?: CartItemInput[]
      total?: string
      customerId?: string | null
      telefono?: string
      beneficios?: EleccionDeBeneficios | null
      valeHasta?: Date
    } = {},
  ) => {
    const n = ++seq
    const llave = `yallego-${RUN}-${n}`.padEnd(40, 'x')
    const total = o.total ?? '200.00'
    const telefono = o.telefono ?? `+5256${SELLO}${String(n % 100).padStart(2, '0')}`
    return escribirGuardadoEnTx(prisma, {
      venueId: venueId!,
      folio: generateOrderNumber(),
      trackingToken: generateTrackingToken(),
      idempotencyKey: llave,
      requestHash: llave,
      request: {
        items: o.items ?? [{ productId: productoP, quantity: 2 }],
        expectedTotal: total,
        customer: { name: 'Clienta ITEST', phone: telefono, email: null },
        note: null,
        channel: 'QR',
        whatsappConsent: false,
        beneficios: o.beneficios ?? null,
      },
      total: new Prisma.Decimal(total),
      verifiedPhone: telefono,
      customerId: o.customerId ?? null,
      valeHasta: o.valeHasta ?? new Date(Date.now() + 60 * 60_000),
      abrimos: null,
    })
  }
  const convertir = (id: string, o: Partial<Parameters<typeof yaLlego>[0]> = {}) =>
    yaLlego({ venueId: venueId!, guardadoId: id, staffId: cajeraA, ...o })
  const llegadas = (id: string) => prisma.activityLog.count({ where: { venueId: venueId!, action: 'ONLINE_ORDER_ARRIVED', entityId: id } })
  const totalDe = async (orderId: string) => PESOS((await prisma.order.findUniqueOrThrow({ where: { id: orderId } })).total)
  /** Nada escrito por «Ya llegó»: ni cuenta `guardado:<id>` ni bitácora, y el guardado sigue en `status`. */
  const sinEscribir = async (g: { id: string }, status: 'GUARDADO' | 'CANCELADO' = 'GUARDADO') => {
    expect(await prisma.onlineOrderGuardado.findUniqueOrThrow({ where: { id: g.id } })).toMatchObject({
      status,
      orderId: null,
      llegoAt: null,
    })
    expect(await prisma.order.count({ where: { venueId: venueId!, externalId: `guardado:${g.id}` } })).toBe(0)
    expect(await llegadas(g.id)).toBe(0)
  }
  /** Cancelar simulado (Ruling 1): una transacción que toma la fila con `FOR UPDATE` y la pasa a CANCELADO con su `cerradoAt`. */
  const cancelar = (id: string) =>
    prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT 1 FROM "OnlineOrderGuardado" WHERE id = ${id} FOR UPDATE`
      return tx.onlineOrderGuardado.updateMany({
        where: { id, venueId: venueId!, status: 'GUARDADO' },
        data: { status: 'CANCELADO', cerradoAt: new Date() },
      })
    })
  /**
   * Un cruce forzado: `primero` corre hasta dejar su transacción con los candados tomados y sin commit; entonces arranca `segundo` y se
   * COMPRUEBA en Postgres que espera a la primera en una consulta que case con `espera`. Luego se suelta y se devuelven los dos.
   */
  const cruce = async <A, B>(primero: () => Promise<A>, segundo: () => Promise<B>, espera: RegExp, antesDelSegundo?: () => void) => {
    const aparcada = aparcarLaSiguienteTransaccion(prisma)
    const corriendo: Promise<unknown>[] = []
    let a!: Promise<A>
    let b!: Promise<B>
    let bloqueado: unknown = null
    try {
      a = primero()
      corriendo.push(a)
      const pid = await aTiempo(aparcada.pid, 15_000, 'la primera transacción no llegó a su commit')
      antesDelSegundo?.()
      b = segundo()
      corriendo.push(b)
      bloqueado = await esperarBloqueado(prisma, { bloqueadoPor: [pid], consulta: espera })
    } finally {
      aparcada.soltar()
      aparcada.restaurar()
      await Promise.allSettled(corriendo)
    }
    expect(bloqueado).not.toBeNull()
    return [await a, await b] as const
  }
  /** Los vales de inventario que corren sin esperarlos (cierre en $0, cobro) terminaron. */
  const postingsQuietos = () =>
    hastaQue(
      async () => (await prisma.inventoryPosting.count({ where: { venueId: venueId!, status: { in: ['PENDING', 'APPLYING'] } } })) === 0,
      10_000,
    )
  /** Las comandas de la cuenta, armándolas como lo haría el barrido (el armado tras el commit está simulado). */
  const comandas = async (orderId: string) => {
    for (let i = 0; i < 3; i++) {
      const marca = await prisma.order.findUnique({ where: { id: orderId }, select: { kitchenPendingAt: true } })
      if (!marca?.kitchenPendingAt) break
      await authorKitchenTickets({ venueId: venueId!, orderId, trigger: 'SWEEP' })
    }
    return prisma.kdsOrder.count({ where: { venueId: venueId!, orderId } })
  }
  let nClienta = 0
  /** Una clienta con su cartilla completa, un premio PENDING de `premio` pesos y sus `puntos`; con `grupo`, sola en un grupo suyo. */
  const clienta = async (premio: number, o: { puntos?: number; grupo?: boolean } = {}) => {
    const n = ++nClienta
    const phone = `+5255${SELLO}${String(n).padStart(2, '0')}`
    const grupoId = o.grupo ? (await prisma.customerGroup.create({ data: { venueId: venueId!, name: `grupo-${n}` } })).id : null
    const c = await prisma.customer.create({
      data: { venueId: venueId!, firstName: `Clienta ${n}`, phone, loyaltyPoints: o.puntos ?? 0, customerGroupId: grupoId },
    })
    const cartilla = await prisma.stampCard.create({
      data: { customerId: c.id, venueId: venueId!, cycle: 1, stampsRequired: 7, stampsEarned: 7, completedAt: new Date() },
    })
    const premioId = (
      await prisma.stampReward.create({
        data: {
          stampCardId: cartilla.id,
          customerId: c.id,
          venueId: venueId!,
          rewardType: 'FIXED_AMOUNT',
          rewardValue: premio,
          rewardLabel: 'Café gratis',
          status: 'PENDING',
        },
      })
    ).id
    return { id: c.id, phone, premioId, grupoId }
  }
  let nDescuento = 0
  /** Un cupón de cuenta del 10 % sobre lo que queda; `usos` es el tope de usos del código. */
  const cupon = async (usos: number | null = null) => {
    const n = ++nDescuento
    const d = await prisma.discount.create({
      data: { venueId: venueId!, name: `Diez ${n}`, type: 'PERCENTAGE', value: 10, scope: 'ORDER', isAutomatic: false, active: true },
    })
    const codigo = `YL${n}${SELLO}`
    const couponCodeId = (await prisma.couponCode.create({ data: { discountId: d.id, code: codigo, maxUses: usos } })).id
    return { discountId: d.id, codigo, couponCodeId }
  }
  /** Un descuento automático del motor, de `monto` pesos, para el grupo de una sola clienta. */
  const automatico = (grupoId: string, monto = 10) =>
    prisma.discount.create({
      data: {
        venueId: venueId!,
        name: `Grupo ${++nDescuento}`,
        type: 'FIXED_AMOUNT',
        value: monto,
        scope: 'ORDER',
        customerGroupId: grupoId,
        isAutomatic: true,
        isStackable: true,
        active: true,
      },
    })
  /** Otra caja gasta un beneficio: el código del cupón llega a su tope, el premio se canjea o los puntos se van en otra compra. */
  const agotarCupon = (id: string) => prisma.couponCode.update({ where: { id }, data: { currentUses: 1 } })
  const usarPremio = (id: string) => prisma.stampReward.update({ where: { id }, data: { status: 'REDEEMED', redeemedAt: new Date() } })
  const gastarPuntos = (id: string) => prisma.customer.update({ where: { id }, data: { loyaltyPoints: 0 } })
  /**
   * Otra caja entre el intento real de «Ya llegó» y su prueba: `otraCaja` corre en cuanto la transacción del intento real se revierte
   * (sus candados ya se soltaron) y antes de la primera vuelta de la prueba. Devuelve el espía, que cuenta todas las transacciones.
   */
  const entreElIntentoYLaPrueba = (otraCaja: () => Promise<unknown>) => {
    const original = prisma.$transaction.bind(prisma) as (...a: unknown[]) => Promise<unknown>
    return jest.spyOn(prisma, '$transaction').mockImplementationOnce(((cuerpo: unknown, opciones?: unknown) =>
      original(cuerpo, opciones).catch(async (e: unknown) => {
        await otraCaja()
        throw e
      })) as never)
  }
  /** Las rutas REALES de la caja (POS y TPV), con la sesión de quien toca. */
  const cajas = express()
  cajas.use(express.json())
  cajas.use('/m/venues/:venueId/online-orders', mobileRouter)
  cajas.use('/t/venues/:venueId/online-orders', tpvRouter)
  cajas.use((err: any, _req: any, res: any, _next: any) => res.status(err.statusCode ?? 500).json({ code: err.code, error: err.message }))
  const tocar = (ns: 'm' | 't', guardadoId: string, staffId: string, venueDeLaSesion = venueId!) =>
    request(cajas)
      .post(`/${ns}/venues/${venueId}/online-orders/guardados/${guardadoId}/ya-llego`)
      .set('x-test-staff', staffId)
      .set('x-test-venue', venueDeLaSesion)
      .send({})

  beforeAll(async () => {
    const org = await prisma.organization.create({
      data: { name: 'ITEST Ya llego Org', slug: `itest-yallego-org-${RUN}`, email: `itest-yallego-${RUN}@test.com`, phone: '5550000000' },
    })
    orgId = org.id
    const venue = await prisma.venue.create({
      data: { name: 'ITEST Ya llego', slug: `itest-yallego-${RUN}`, organizationId: org.id, timezone: TZ },
    })
    venueId = venue.id
    const producto = async (nombre: string, precio: number) => {
      const categoria = await prisma.menuCategory.create({
        data: { venueId: venueId!, name: nombre, slug: `${nombre.toLowerCase()}-${RUN}` },
      })
      const p = await prisma.product.create({
        data: {
          venueId: venueId!,
          name: nombre,
          sku: `YALLEGO-${nombre}-${RUN}`,
          price: precio,
          categoryId: categoria.id,
          availableOnline: true,
        },
      })
      return { productId: p.id, categoryId: categoria.id }
    }
    productoP = (await producto('Flautas', 100)).productId
    const b = await producto('Gorditas', 100)
    productoB = b.productId
    categoriaB = b.categoryId
    productoX = (await producto('Tacos', 100)).productId
    // Un grupo de extras obligatorio con dos opciones: retirar una deja el pedido que la eligió sin su extra.
    const grupo = await prisma.modifierGroup.create({
      data: { venueId, name: `Salsa ${RUN}`, required: true, minSelections: 1, maxSelections: 1 },
    })
    extraM1 = (await prisma.modifier.create({ data: { groupId: grupo.id, name: 'Verde', price: 10 } })).id
    await prisma.modifier.create({ data: { groupId: grupo.id, name: 'Roja', price: 5 } })
    await prisma.productModifierGroup.create({ data: { productId: productoX, groupId: grupo.id } })
    await prisma.onlineOrderingSettings.create({
      data: {
        venueId,
        enabled: true,
        minOrderAmount: 0,
        requiresAcceptance: false,
        acceptsPayAtPickup: true,
        acceptsCardOnline: false,
        prepareOnArrival: true,
      },
    })
    await prisma.loyaltyConfig.create({
      data: { venueId, active: true, stampsEnabled: true, pointsPerDollar: 1, redemptionRate: 0.01, minPointsRedeem: 1, stampsRequired: 7 },
    })
    // Un negocio con pantalla de cocina: el cierre en $0 marca la comanda y se puede contar.
    await prisma.printStation.create({
      data: {
        venueId,
        name: 'Cocina',
        isDefault: true,
        hasKitchenDisplay: true,
        kitchenDisplaySince: new Date(Date.now() - 24 * 3_600_000),
      },
    })
    const persona = async (clave: string, role: 'CASHIER' | 'KITCHEN', permissionSetId?: string) => {
      const s = await prisma.staff.create({
        data: { email: `itest-yallego-${clave}-${RUN}@test.com`, firstName: 'Caja', lastName: 'ITEST', active: true },
      })
      staffIds.push(s.id)
      await prisma.staffVenue.create({ data: { venueId: venueId!, staffId: s.id, role, ...(permissionSetId ? { permissionSetId } : {}) } })
      return s.id
    }
    cajeraA = await persona('a', 'CASHIER')
    cajeraB = await persona('b', 'CASHIER')
    cocinera = await persona('cocina', 'KITCHEN')
    const soloCobrar = await prisma.permissionSet.create({
      data: { venueId, name: `Solo cobrar ${RUN}`, permissions: ['payments:create', 'orders:read'] },
    })
    soloCobra = await persona('solo-cobra', 'CASHIER', soloCobrar.id)
    clearPublicMenuCache()
  })

  beforeEach(async () => {
    jest.clearAllMocks()
    ;(socketManager.getServer as jest.Mock).mockReturnValue({ sockets: { sockets: new Map() }, to: () => ({ emit: jest.fn() }) })
    ;(terminalRegistry.getTerminal as jest.Mock).mockReturnValue(undefined)
    jest
      .mocked(assertOrderingPlan)
      .mockReset()
      .mockResolvedValue(undefined as never)
    // «Nadie», encendida, sin pausa, con horario y sin caja viva: «Ya llegó» no depende de nada de esto.
    await prisma.onlineOrderingSettings.update({
      where: { venueId: venueId! },
      data: {
        enabled: true,
        minOrderAmount: 0,
        requiresAcceptance: false,
        acceptsPayAtPickup: true,
        acceptsCardOnline: false,
        prepareOnArrival: true,
        manualPause: false,
        pausedUntil: null,
        hours: HORARIO,
        lastToPayPollAt: null,
        lastInboxPollAt: null,
      },
    })
    clearPublicMenuCache()
  })

  afterAll(async () => {
    // Limpieza acotada: sin venueId NO se borra nada.
    if (!venueId) return
    await postingsQuietos()
    const v = { venueId }
    await prisma.idempotencyRequest.deleteMany({ where: { organizationId: `venue:${venueId}` } })
    await prisma.moneyAnomaly.deleteMany({ where: { expectedState: { path: ['venueId'], equals: venueId } } })
    await prisma.kdsOrderItem.deleteMany({ where: { kdsOrder: v } })
    await prisma.kdsOrder.deleteMany({ where: v })
    await prisma.paymentEffect.deleteMany({ where: v })
    await prisma.inventoryPosting.deleteMany({ where: v })
    await prisma.venueTransaction.deleteMany({ where: v })
    await prisma.payment.deleteMany({ where: v })
    await prisma.terminalPaymentRequest.deleteMany({ where: v })
    await prisma.notification.deleteMany({ where: v })
    await prisma.posSyncIntent.deleteMany({ where: v })
    await prisma.walletPassOutbox.deleteMany({ where: v })
    await prisma.stampReward.deleteMany({ where: v })
    await prisma.stampCard.deleteMany({ where: v })
    await prisma.loyaltyTransaction.deleteMany({ where: { customer: v } })
    await prisma.onlineOrderCharge.deleteMany({ where: v })
    await prisma.onlineOrderGuardado.deleteMany({ where: v })
    await prisma.onlineOrderingCajaSignal.deleteMany({ where: v })
    await prisma.onlineOrder.deleteMany({ where: v })
    await prisma.couponRedemption.deleteMany({ where: { couponCode: { discount: v } } })
    await prisma.order.deleteMany({ where: v })
    await prisma.couponCode.deleteMany({ where: { discount: v } })
    await prisma.discount.deleteMany({ where: v })
    await prisma.shift.deleteMany({ where: v })
    await prisma.activityLog.deleteMany({ where: v })
    await prisma.productModifierGroup.deleteMany({ where: { product: v } })
    await prisma.modifier.deleteMany({ where: { group: v } })
    await prisma.modifierGroup.deleteMany({ where: v })
    await prisma.menuCategoryAssignment.deleteMany({ where: { menu: v } })
    await prisma.menu.deleteMany({ where: v })
    await prisma.product.deleteMany({ where: v })
    await prisma.menuCategory.deleteMany({ where: v })
    await prisma.printStation.deleteMany({ where: v })
    await prisma.customer.deleteMany({ where: v })
    await prisma.customerGroup.deleteMany({ where: v })
    await prisma.loyaltyConfig.deleteMany({ where: v })
    await prisma.onlineOrderingSettings.deleteMany({ where: v })
    await prisma.staffVenue.deleteMany({ where: v })
    await prisma.permissionSet.deleteMany({ where: v })
    if (staffIds.length > 0) await prisma.staff.deleteMany({ where: { id: { in: staffIds } } })
    await prisma.venue.deleteMany({ where: { id: venueId } })
    if (orgId) await prisma.organization.deleteMany({ where: { id: orgId } })
  })

  // ── cruces y transacciones (primero: aquí se espía `$transaction`) ──────────────────────────────────────────────────────────────

  it('dos toques a la vez: uno convierte; el otro espera la llave y contesta YA_LLEGO con la misma cuenta; una sola bitácora', async () => {
    const g = await guardado()
    const [ra, rb] = await cruce(
      () => convertir(g.id),
      () => convertir(g.id, { staffId: cajeraB }),
      /pg_advisory_xact_lock/,
    )
    expect(ra).toEqual({ outcome: 'OK', orderId: expect.any(String), folio: g.folio, pagado: false, estadoFolio: 'POR_PAGAR' })
    expect(rb).toEqual({ outcome: 'YA_LLEGO', orderId: ra.orderId, folio: g.folio, estadoFolio: 'POR_PAGAR' })
    expect(await prisma.order.count({ where: { venueId: venueId!, externalId: `guardado:${g.id}` } })).toBe(1)
    const bitacora = await prisma.activityLog.findMany({
      where: { venueId: venueId!, action: 'ONLINE_ORDER_ARRIVED', entityId: g.id },
      select: { staffId: true },
      take: 5,
    })
    expect(bitacora).toEqual([{ staffId: cajeraA }])
  })

  it('un desenlace de error se relee bajo el candado: si otra caja ya lo convirtió, gana YA_LLEGO', async () => {
    const g = await guardado()
    // B leyó el guardado vivo (A aún no confirma) y su plan ya no está: sin releer contestaría NO_SE_PUEDE_CONVERTIR.
    const [ra, rb] = await cruce(
      () => convertir(g.id),
      () => convertir(g.id, { staffId: cajeraB }),
      /pg_advisory_xact_lock/,
      () => jest.mocked(assertOrderingPlan).mockRejectedValueOnce(planPerdido()),
    )
    expect(ra).toMatchObject({ outcome: 'OK' })
    expect(rb).toEqual({ outcome: 'YA_LLEGO', orderId: ra.orderId, folio: g.folio, estadoFolio: 'POR_PAGAR' })
  })

  it('ya llegó contra cancelar, cancelar primero: «Ya llegó» espera la fila y contesta CANCELADO sin escribir nada', async () => {
    const g = await guardado()
    const [cancelado, r] = await cruce(
      () => cancelar(g.id),
      () => convertir(g.id),
      /"OnlineOrderGuardado".*FOR UPDATE/,
    )
    expect(cancelado.count).toBe(1)
    expect(r).toEqual({ outcome: 'CANCELADO', folio: g.folio })
    await sinEscribir(g, 'CANCELADO')
  })

  it('ya llegó contra cancelar, «Ya llegó» primero: cancelar espera la fila y ya no la encuentra esperando', async () => {
    const g = await guardado()
    const [r, cancelado] = await cruce(
      () => convertir(g.id),
      () => cancelar(g.id),
      /"OnlineOrderGuardado".*FOR UPDATE/,
    )
    expect(r).toMatchObject({ outcome: 'OK', folio: g.folio })
    expect(cancelado.count).toBe(0)
    expect(await prisma.onlineOrderGuardado.findUniqueOrThrow({ where: { id: g.id } })).toMatchObject({
      status: 'LLEGO',
      cerradoAt: null,
      orderId: r.orderId,
    })
  })

  it('bitácora: sin renglón si la transacción se revierte; con el staffId de quien ganó; sin duplicar al repetir', async () => {
    const g = await guardado()
    const original = prisma.$transaction.bind(prisma) as (...a: unknown[]) => Promise<unknown>
    const espia = jest.spyOn(prisma, '$transaction').mockImplementationOnce(((
      cuerpo: (tx: unknown) => Promise<unknown>,
      opciones?: unknown,
    ) =>
      original(async (tx: unknown) => {
        await cuerpo(tx)
        throw new Error('falla después de escribir')
      }, opciones)) as never)
    try {
      await expect(convertir(g.id)).rejects.toThrow('falla después de escribir')
    } finally {
      espia.mockRestore()
    }
    await sinEscribir(g)

    const r = await convertir(g.id)
    expect(r).toMatchObject({ outcome: 'OK' })
    expect(await convertir(g.id, { staffId: cajeraB })).toMatchObject({ outcome: 'YA_LLEGO', orderId: r.orderId })
    const bitacora = await prisma.activityLog.findMany({
      where: { venueId: venueId!, action: 'ONLINE_ORDER_ARRIVED', entityId: g.id },
      select: { staffId: true, entity: true, data: true },
      take: 5,
    })
    expect(bitacora).toEqual([
      { staffId: cajeraA, entity: 'OnlineOrderGuardado', data: { folio: g.folio, orderId: r.orderId, total: '200.00' } },
    ])
  })

  it('otra cajera convierte entre el rechazo por precio y la prueba: la prueba relee el guardado y contesta YA_LLEGO, no un aviso de precio', async () => {
    const g = await guardado()
    await prisma.product.update({ where: { id: productoP }, data: { price: 110 } })
    // Con `as`: TypeScript no ve la asignación dentro del callback y, sin él, daría `deB` por `undefined` para siempre.
    let deB = undefined as Awaited<ReturnType<typeof yaLlego>> | undefined
    const espia = entreElIntentoYLaPrueba(async () => {
      deB = await convertir(g.id, { staffId: cajeraB, totalAceptado: '220.00' })
    })
    try {
      const ra = await convertir(g.id)
      expect(deB).toMatchObject({ outcome: 'OK', folio: g.folio })
      expect(ra).toEqual({ outcome: 'YA_LLEGO', orderId: deB!.orderId, folio: g.folio, estadoFolio: 'POR_PAGAR' })
    } finally {
      espia.mockRestore()
      await prisma.product.update({ where: { id: productoP }, data: { price: 100 } })
    }
    expect(await totalDe(deB!.orderId!)).toBe('220.00')
    expect(await llegadas(g.id)).toBe(1)
  })

  it('cupón y puntos gastados en otra compra: un solo CAMBIO_DE_TOTAL que quita los dos; cada vuelta es su transacción y no choca con la anterior', async () => {
    const c = await clienta(10, { puntos: 500 })
    const cc = await cupon(1)
    // $200 − $20 (10 %) − $5 (500 puntos a $0.01) = $175.
    const g = await guardado({ customerId: c.id, telefono: c.phone, beneficios: { cupon: cc.codigo, puntos: 500 }, total: '175.00' })
    await agotarCupon(cc.couponCodeId)
    await gastarPuntos(c.id)
    const espia = jest.spyOn(prisma, '$transaction')
    try {
      expect(await convertir(g.id)).toEqual({
        outcome: 'CAMBIO_DE_TOTAL',
        folio: g.folio,
        antes: '175.00',
        ahora: '200.00',
        quitar: ['CUPON', 'PUNTOS'],
      })
      // El intento real (falta el cupón), la vuelta que ya no encuentra los puntos y la que mide: cada una toma los candados que la
      // anterior soltó al revertirse.
      expect(espia).toHaveBeenCalledTimes(3)
    } finally {
      espia.mockRestore()
    }
    await sinEscribir(g)
  })

  it('los tres beneficios gastados por otra caja entre el intento real y la prueba: quita los tres y mide en la cuarta vuelta', async () => {
    const c = await clienta(10, { puntos: 500 })
    const cc = await cupon(1)
    // $200 − $20 (10 %) − $10 (premio) − $5 (500 puntos) = $165. Con el precio nuevo serían $183: R2 revierte el intento real.
    const g = await guardado({
      customerId: c.id,
      telefono: c.phone,
      beneficios: { cupon: cc.codigo, premioId: c.premioId, puntos: 500 },
      total: '165.00',
    })
    await prisma.product.update({ where: { id: productoP }, data: { price: 110 } })
    const espia = entreElIntentoYLaPrueba(async () => {
      await agotarCupon(cc.couponCodeId)
      await usarPremio(c.premioId)
      await gastarPuntos(c.id)
    })
    try {
      expect(await convertir(g.id)).toEqual({
        outcome: 'CAMBIO_DE_TOTAL',
        folio: g.folio,
        antes: '165.00',
        ahora: '220.00',
        quitar: ['CUPON', 'PREMIO', 'PUNTOS'],
      })
      // El intento real y cuatro vueltas: tres que encuentran un beneficio gastado y la que mide.
      expect(espia).toHaveBeenCalledTimes(5)
    } finally {
      espia.mockRestore()
      await prisma.product.update({ where: { id: productoP }, data: { price: 100 } })
    }
    await sinEscribir(g)
  })

  // ── la conversión ───────────────────────────────────────────────────────────────────────────────────────────────────────────────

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
    expect(await prisma.onlineOrderGuardado.count({ where: { ...guardadoVivoWhere(venueId!, leidaAntes), id: g.id } })).toBe(1)
    expect(await convertir(g.id, { now: new Date(valeHasta.getTime() + 1_000) })).toEqual({ outcome: 'VENCIDO', folio: g.folio })
    await sinEscribir(g)
  })

  it('precio que bajó: nace sin preguntar, con el total menor', async () => {
    const g = await guardado()
    await prisma.product.update({ where: { id: productoP }, data: { price: 90 } })
    try {
      const r = await convertir(g.id)
      expect(r).toMatchObject({ outcome: 'OK', pagado: false })
      expect(await totalDe(r.orderId!)).toBe('180.00')
    } finally {
      await prisma.product.update({ where: { id: productoP }, data: { price: 100 } })
    }
  })

  it('precio que subió en un pedido sin ficha: CAMBIO_DE_TOTAL con el ahora sin escribir nada; con `totalAceptado` nace una sola vez', async () => {
    const g = await guardado()
    await prisma.product.update({ where: { id: productoP }, data: { price: 110 } })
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
      expect(await prisma.order.count({ where: { venueId: venueId!, externalId: `guardado:${g.id}` } })).toBe(1)
      expect(await llegadas(g.id)).toBe(1)
    } finally {
      await prisma.product.update({ where: { id: productoP }, data: { price: 100 } })
    }
  })

  it('precio bajo el pedido mínimo: la caja no pide mínimo y nace', async () => {
    await prisma.onlineOrderingSettings.update({ where: { venueId: venueId! }, data: { minOrderAmount: 150 } })
    await prisma.product.update({ where: { id: productoP }, data: { price: 70 } })
    try {
      const g = await guardado({ total: '140.00' })
      const r = await convertir(g.id)
      expect(r).toMatchObject({ outcome: 'OK' })
      expect(await totalDe(r.orderId!)).toBe('140.00')
    } finally {
      await prisma.product.update({ where: { id: productoP }, data: { price: 100 } })
    }
  })

  it('el premio que eligió: nace con él aplicado, lo canjea y despierta su pase de Wallet después del commit', async () => {
    const c = await clienta(10)
    const g = await guardado({ customerId: c.id, telefono: c.phone, beneficios: { premioId: c.premioId }, total: '190.00' })
    const r = await convertir(g.id)
    expect(r).toMatchObject({ outcome: 'OK', pagado: false, estadoFolio: 'POR_PAGAR' })
    expect(await totalDe(r.orderId!)).toBe('190.00')
    expect(await prisma.stampReward.findUniqueOrThrow({ where: { id: c.premioId } })).toMatchObject({ status: 'REDEEMED' })
    const avisos = () => jest.mocked(notifyCustomerPassUpdated).mock.calls
    await hastaQue(async () => avisos().some(([v, cliente]) => v === venueId && cliente === c.id))
    expect(avisos()).toContainEqual([venueId, c.id])
  })

  it('premio ya usado: CAMBIO_DE_TOTAL sin escribir nada; con `quitarBeneficios` nace sin él', async () => {
    const c = await clienta(10)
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
    const c = await clienta(10, { puntos: 500 })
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
    const c = await clienta(10, { puntos: 500 })
    const cc = await cupon()
    // $200 − $20 (10 %) − $10 (premio) − $5 (500 puntos) = $165; con P a $110: $220 − $22 − $10 − $5 = $183.
    const g = await guardado({
      customerId: c.id,
      telefono: c.phone,
      beneficios: { cupon: cc.codigo, premioId: c.premioId, puntos: 500 },
      total: '165.00',
    })
    await prisma.product.update({ where: { id: productoP }, data: { price: 110 } })
    try {
      expect(await convertir(g.id)).toEqual({ outcome: 'CAMBIO_DE_TOTAL', folio: g.folio, antes: '165.00', ahora: '183.00', quitar: [] })
    } finally {
      await prisma.product.update({ where: { id: productoP }, data: { price: 100 } })
    }
    await sinEscribir(g)
  })

  it('confirmó quitar el cupón y antes del segundo toque se gastan los puntos: quita los dos y nunca vuelve a meter el cupón', async () => {
    const c = await clienta(10, { puntos: 500 })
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
    await prisma.onlineOrderingSettings.update({ where: { venueId: venueId! }, data: { minOrderAmount: 150 } })
    const c = await clienta(10)
    const cc = await cupon(1)
    // 1 × P: $100 − $10 (10 %) − $10 (premio) = $80.
    const g = await guardado({
      items: [{ productId: productoP, quantity: 1 }],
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
    const c = await clienta(10, { puntos: 500, grupo: true })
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
    const bitacoraDeBeneficios = () => prisma.activityLog.count({ where: { venueId: venueId!, action: { in: DE_BENEFICIOS } } })
    const vales = () => prisma.inventoryPosting.count({ where: { venueId: venueId! } })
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
    expect(await prisma.walletPassOutbox.count({ where: { venueId: venueId!, customerId: c.id } })).toBe(0)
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
    await prisma.onlineOrderingSettings.update({ where: { venueId: venueId! }, data: ajuste })
    const g = await guardado()
    expect(await convertir(g.id)).toMatchObject({ outcome: 'OK', folio: g.folio })
  })

  it('plan perdido: NO_SE_PUEDE_CONVERTIR con su motivo, sin escribir nada', async () => {
    const g = await guardado()
    jest.mocked(assertOrderingPlan).mockRejectedValueOnce(planPerdido())
    expect(await convertir(g.id)).toEqual({ outcome: 'NO_SE_PUEDE_CONVERTIR', motivo: 'PLAN', folio: g.folio })
    await sinEscribir(g)
  })

  it('respuesta perdida y luego producto retirado y plan perdido: el reintento contesta YA_LLEGO sin volver a preparar', async () => {
    const g = await guardado()
    const r = await convertir(g.id)
    await prisma.product.update({ where: { id: productoP }, data: { availableOnline: false } })
    jest.mocked(assertOrderingPlan).mockClear().mockRejectedValue(planPerdido())
    try {
      expect(await convertir(g.id)).toEqual({ outcome: 'YA_LLEGO', orderId: r.orderId, folio: g.folio, estadoFolio: 'POR_PAGAR' })
      expect(assertOrderingPlan).not.toHaveBeenCalled()
    } finally {
      await prisma.product.update({ where: { id: productoP }, data: { availableOnline: true } })
    }
  })

  it('un menú de otro día no frena a la caja (todo el día); la tienda sí lo ve no disponible', async () => {
    const pedido = [{ productId: productoB, quantity: 1 }]
    const sinMenu = await quoteCart(venueId!, pedido)
    expect(sinMenu.issues.filter(i => i.code === 'PRODUCT_UNAVAILABLE')).toEqual([])
    const menu = await prisma.menu.create({
      data: { venueId: venueId!, name: `Sólo otro día ${RUN}`, active: true, appliesToOnline: true, availableDays: [OTRO_DIA] },
    })
    await prisma.menuCategoryAssignment.create({ data: { menuId: menu.id, categoryId: categoriaB } })
    try {
      const tienda = await quoteCart(venueId!, pedido)
      expect(tienda.issues).toEqual(
        expect.arrayContaining([expect.objectContaining({ code: 'PRODUCT_UNAVAILABLE', productId: productoB })]),
      )
      const g = await guardado({ items: pedido, total: '100.00' })
      expect(await convertir(g.id)).toMatchObject({ outcome: 'OK' })
    } finally {
      await prisma.menuCategoryAssignment.deleteMany({ where: { menuId: menu.id } })
      await prisma.menu.delete({ where: { id: menu.id } })
    }
  })

  it('menú vencido por fecha: PRODUCTO_NO_DISPONIBLE con el nombre del platillo, sin escribir nada', async () => {
    const menu = await prisma.menu.create({
      data: {
        venueId: venueId!,
        name: `Vencido ${RUN}`,
        active: true,
        appliesToOnline: true,
        availableDays: [],
        endDate: new Date(Date.now() - 24 * 3_600_000),
      },
    })
    await prisma.menuCategoryAssignment.create({ data: { menuId: menu.id, categoryId: categoriaB } })
    try {
      const g = await guardado({ items: [{ productId: productoB, quantity: 1 }], total: '100.00' })
      expect(await convertir(g.id)).toEqual({ outcome: 'PRODUCTO_NO_DISPONIBLE', productos: ['Gorditas'], folio: g.folio })
      await sinEscribir(g)
    } finally {
      await prisma.menuCategoryAssignment.deleteMany({ where: { menuId: menu.id } })
      await prisma.menu.delete({ where: { id: menu.id } })
    }
  })

  it('extra retirado: PRODUCTO_NO_DISPONIBLE con el platillo; con el extra vigente nace con su precio', async () => {
    const conExtra = { items: [{ productId: productoX, quantity: 1, modifiers: [{ modifierId: extraM1 }] }], total: '110.00' }
    const r = await convertir((await guardado(conExtra)).id)
    expect(r).toMatchObject({ outcome: 'OK' })
    expect(await totalDe(r.orderId!)).toBe('110.00')
    await prisma.modifier.update({ where: { id: extraM1 }, data: { active: false } })
    try {
      const g = await guardado(conExtra)
      expect(await convertir(g.id)).toEqual({ outcome: 'PRODUCTO_NO_DISPONIBLE', productos: ['Tacos'], folio: g.folio })
      await sinEscribir(g)
    } finally {
      await prisma.modifier.update({ where: { id: extraM1 }, data: { active: true } })
    }
  })

  it('canje que la deja en $0: PAID, «Por entregar», cero pagos, un vale de inventario y una comanda; repetir ⇒ YA_LLEGO POR_ENTREGAR', async () => {
    const c = await clienta(100)
    const g = await guardado({
      items: [{ productId: productoP, quantity: 1 }],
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
    expect(await prisma.inventoryPosting.count({ where: { venueId: venueId!, sourceId: orderId, effectKind: 'SALE' } })).toBe(1)
    expect(
      await prisma.activityLog.count({
        where: { venueId: venueId!, entity: 'Order', entityId: orderId, action: 'ONLINE_ORDER_CLOSED_AT_ZERO' },
      }),
    ).toBe(1)
    expect(jest.mocked(armarComandasTrasCommit).mock.calls.filter(llamada => llamada[1] === orderId)).toEqual([[venueId, orderId, 'ROUND']])
    expect(await comandas(orderId)).toBe(1)
    await postingsQuietos()
    expect(await convertir(g.id)).toEqual({ outcome: 'YA_LLEGO', orderId, folio: g.folio, estadoFolio: 'POR_ENTREGAR' })
  })

  it('convertida y luego cancelada por la caja: repetir contesta YA_LLEGO con el folio CANCELADO', async () => {
    const g = await guardado()
    const r = await convertir(g.id)
    expect(await cancelOnlineOrderByStaff({ venueId: venueId!, orderId: r.orderId!, staffId: cajeraA })).toMatchObject({ outcome: 'OK' })
    expect(await convertir(g.id)).toEqual({ outcome: 'YA_LLEGO', orderId: r.orderId, folio: g.folio, estadoFolio: 'CANCELADO' })
  })

  it('estadoFolio sigue el saldo y el estado reales: abono ⇒ POR_PAGAR; saldado y listo ⇒ POR_ENTREGAR; entregado ⇒ ENTREGADO', async () => {
    const g = await guardado()
    const orderId = (await convertir(g.id)).orderId!
    const estado = async () => (await convertir(g.id)).estadoFolio
    await payCashOrder(venueId!, orderId, { amount: 5_000, tip: 0, staffId: cajeraA, idempotencyKey: randomUUID() })
    expect(await estado()).toBe('POR_PAGAR')
    await payCashOrder(venueId!, orderId, { amount: 15_000, tip: 0, staffId: cajeraA, idempotencyKey: randomUUID() })
    expect(await estado()).toBe('POR_ENTREGAR')
    await listFolios({ venueId: venueId! }) // la caja lee: el folio saldado pasa a «Por entregar» (ACCEPTED)
    expect(await prisma.onlineOrder.findUniqueOrThrow({ where: { orderId } })).toMatchObject({ status: 'ACCEPTED' })
    expect(await estado()).toBe('POR_ENTREGAR')
    expect(await markOnlineOrderReady({ venueId: venueId!, orderId, staffId: cajeraA })).toMatchObject({ outcome: 'OK' })
    expect(await estado()).toBe('POR_ENTREGAR')
    expect(await markOnlineOrderDelivered({ venueId: venueId!, orderId, staffId: cajeraA })).toMatchObject({ outcome: 'OK' })
    expect(await estado()).toBe('ENTREGADO')
    await postingsQuietos()
  })

  it('la cuenta que abrió «Ya llegó» sale en «Por pagar» de la caja y no ocupa el tope de los pedidos remotos', async () => {
    const g = await guardado()
    const orderId = (await convertir(g.id)).orderId!
    expect((await listFolios({ venueId: venueId! })).toPay.map(f => f.orderId)).toContain(orderId)
    expect(await prisma.onlineOrder.count({ where: { ...foliosPorPagarWhere(venueId!), orderId } })).toBe(1)
    expect(await prisma.onlineOrder.count({ where: { ...unpaidFoliosWhere(venueId!), orderId } })).toBe(0)
  })

  it('rutas del POS y de la TPV: sin «orders:update» o sin «payments:create» ⇒ 403; con los dos ⇒ 200 a nombre de quien tocó', async () => {
    const g = await guardado()
    for (const ns of ['m', 't'] as const) {
      const soloCobrar = await tocar(ns, g.id, soloCobra)
      expect(soloCobrar.status).toBe(403)
      expect(soloCobrar.body).toMatchObject({ error: 'Forbidden', required: 'orders:update' })
      const cocina = await tocar(ns, g.id, cocinera)
      expect(cocina.status).toBe(403)
      expect(cocina.body).toMatchObject({ error: 'Forbidden', required: 'payments:create' })
    }
    await sinEscribir(g)

    // La TPV con la sesión de otra sucursal no entra, aunque la persona tenga los permisos.
    const ajena = await tocar('t', g.id, cajeraB, cuid())
    expect(ajena.status).toBe(403)
    expect(ajena.body).toMatchObject({ success: false, message: 'No tienes acceso a este venue' })

    const ok = await tocar('t', g.id, cajeraB)
    expect(ok.status).toBe(200)
    expect(ok.body).toMatchObject({ success: true, data: { outcome: 'OK', folio: g.folio, estadoFolio: 'POR_PAGAR' } })
    const bitacora = await prisma.activityLog.findMany({
      where: { venueId: venueId!, action: 'ONLINE_ORDER_ARRIVED', entityId: g.id },
      select: { staffId: true },
      take: 5,
    })
    expect(bitacora).toEqual([{ staffId: cajeraB }])
    const repetido = await tocar('m', g.id, cajeraA)
    expect(repetido.status).toBe(200)
    expect(repetido.body.data).toMatchObject({ outcome: 'YA_LLEGO', orderId: ok.body.data.orderId })

    const noExiste = await tocar('m', cuid(), cajeraA)
    expect(noExiste.status).toBe(404)
    expect(noExiste.body).toMatchObject({ code: 'GUARDADO_NOT_FOUND' })
  })

  it('sin ORDER_CREATED después del commit (la tienda lo emite al crear un pedido remoto; aquí la caja que convierte ya lo sabe)', async () => {
    const g = await guardado()
    const r = await convertir(g.id)
    const creados = () =>
      [...jest.mocked(socketManager.broadcastToVenue).mock.calls, ...jest.mocked(sockets.broadcastToVenue).mock.calls].filter(
        llamada => llamada[1] === SocketEventType.ORDER_CREATED,
      )
    expect(creados()).toHaveLength(0)
    // Control: el emisor de la tienda sí pasa por este simulacro.
    emitOnlineOrderCreated(venueId!, { orderId: r.orderId!, orderNumber: g.folio, externalId: `guardado:${g.id}` }, new Date())
    expect(creados()).toHaveLength(1)
  })

  it('F12: el tope de 60 folios no cuenta la cuenta que abrió «Ya llegó» (externalId guardado:<id>); sí la remota y la que no trae externalId', async () => {
    const folio = async (externalId: string | null) => {
      const cuenta = await prisma.order.create({
        data: {
          venueId: venueId!,
          externalId,
          orderNumber: `T${randomUUID().slice(0, 8)}`,
          type: 'PICKUP',
          source: 'WEB',
          originSystem: 'AVOQADO',
          status: 'PENDING',
          paymentStatus: 'PENDING',
          contratoDePrecio: 'IVA_INCLUIDO',
          subtotal: 100,
          discountAmount: 0,
          taxAmount: 0,
          tipAmount: 0,
          total: 100,
          paidAmount: 0,
          remainingBalance: 100,
        },
      })
      await prisma.onlineOrder.create({
        data: {
          orderId: cuenta.id,
          venueId: venueId!,
          status: 'PENDING_ACCEPTANCE',
          paymentMode: 'PAY_AT_PICKUP',
          trackingToken: `${randomUUID()}${randomUUID()}`.replace(/-/g, '').slice(0, 40),
          acceptDeadlineAt: new Date(Date.now() + 30 * 60_000),
          requiresAcceptance: false,
        },
      })
      return cuenta.id
    }
    const antes = await prisma.onlineOrder.count({ where: unpaidFoliosWhere(venueId!) })
    const ids = [await folio(`web:${randomUUID()}`), await folio(`guardado:${randomUUID()}`), await folio(null)]
    try {
      // Postgres de verdad: `NOT (NULL LIKE 'guardado:%')` es NULL, así que la cuenta sin externalId sólo cuenta gracias al OR.
      expect(await prisma.onlineOrder.count({ where: unpaidFoliosWhere(venueId!) })).toBe(antes + 2)
      // La de «Ya llegó» sí sale en «Por pagar»: sólo deja de ocupar el cupo de los pedidos remotos.
      expect(await prisma.onlineOrder.count({ where: { ...foliosPorPagarWhere(venueId!), orderId: { in: ids } } })).toBe(3)
    } finally {
      await prisma.onlineOrder.deleteMany({ where: { orderId: { in: ids } } })
      await prisma.order.deleteMany({ where: { id: { in: ids } } })
    }
  })
})
