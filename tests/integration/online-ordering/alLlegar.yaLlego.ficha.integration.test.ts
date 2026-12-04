// tests/integration/online-ordering/alLlegar.yaLlego.ficha.integration.test.ts
/**
 * Integration (REAL DB) — pedir sin caja prendida, pieza 4c2: «Ya llegó» y la ficha de la clienta (`FICHA_INACTIVA`). La ficha se
 * revisa con candado (`FOR SHARE`) dentro de la transacción que convierte, después del canje (el orden del escritor de hoy: descuento →
 * ficha), nunca al principio. Lo que los simulacros no prueban: la baja de la ficha cruzada con la conversión (gana una u otra, nunca un
 * canje con la ficha ya inactiva), que una ficha inactiva no canjea nada aunque el motor haya escrito antes, y que «Ya llegó» no se
 * traba con la cancelación de otro folio de la misma clienta que devuelve la misma promoción y sus puntos.
 * Va aparte de `alLlegar.yaLlego.integration.test.ts` (ya pasa de 1,100 líneas) con sus mismos datos de prueba, recortados.
 */
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import logger from '@/config/logger'
import socketManager from '@/communication/sockets/managers/socketManager'
import { terminalRegistry } from '@/communication/sockets/terminal-registry'
import { assertOrderingPlan } from '@/middlewares/requirePublicVenueFeatureStrict.middleware'
import * as motorDeDescuentos from '@/services/dashboard/discountEngine.service'
import { deleteCustomer } from '@/services/dashboard/customer.dashboard.service'
import type { EleccionDeBeneficios } from '@/services/online-ordering/beneficios.service'
import { clearPublicMenuCache } from '@/services/online-ordering/menu.service'
import { generateOrderNumber } from '@/services/online-ordering/orderNumber'
import type { CartItemInput } from '@/services/online-ordering/quote.service'
import { generateTrackingToken } from '@/services/online-ordering/trackingToken'
import { cancelOnlineOrderByStaff } from '@/services/online-ordering/transitions.service'
import { escribirGuardadoEnTx } from '@/services/online-ordering/alLlegar/guardado.service'
import { yaLlego } from '@/services/online-ordering/alLlegar/yaLlego.service'
import { aTiempo, aparcarLaSiguienteTransaccion, esperarBloqueado } from '@tests/__helpers__/candadosDePostgres'

// El guardia global rechaza `av-db-25` y hosts remotos; esta suite exige además una base desechable o la propia de la fase.
const database = new URL(process.env.TEST_DATABASE_URL ?? '')
if (
  !['localhost', '127.0.0.1'].includes(database.hostname) ||
  !/^\/(avoqado_[a-z0-9_]+_test_[a-z0-9_]+|av-db-25-[a-z0-9-]+)$/.test(database.pathname)
) {
  throw new Error('Esta suite sólo corre contra una base desechable (avoqado_<tarea>_test_<fecha> o av-db-25-<fase>) en localhost.')
}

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
jest.mock('@/services/kds/kitchenTicketAuthoring.service', () => ({
  ...jest.requireActual('@/services/kds/kitchenTicketAuthoring.service'),
  armarComandasTrasCommit: jest.fn(async () => undefined),
}))
// La bitácora sin `tx` (la baja de la ficha, cancelar) se escribe sin esperarla: aquí no se cuenta y no debe llegar tarde a la limpieza.
jest.mock('@/services/dashboard/activity-log.service', () => ({
  ...jest.requireActual('@/services/dashboard/activity-log.service'),
  logAction: jest.fn(async () => undefined),
}))
jest.mock('@/services/superadmin/platformSettings.service', () => ({
  ...jest.requireActual('@/services/superadmin/platformSettings.service'),
  getVatRateBps: jest.fn(async () => 1600),
}))
jest.mock('@/middlewares/requirePublicVenueFeatureStrict.middleware', () => ({
  ...jest.requireActual('@/middlewares/requirePublicVenueFeatureStrict.middleware'),
  assertOrderingPlan: jest.fn(async () => undefined),
}))

jest.setTimeout(120_000)

const RUN = Date.now()
const SELLO = String(RUN).slice(-6)
const TZ = 'America/Mexico_City'

describe('pedir sin caja prendida · 4c2: «Ya llegó» y la ficha de la clienta (integration, real DB)', () => {
  let orgId: string | undefined
  let venueId: string | undefined
  let productoP: string
  let cajeraA: string
  const staffIds: string[] = []
  let seq = 0

  /** Un pedido guardado como lo deja el POST público (el escritor real): por default 2 × P = $200. */
  const guardado = (
    o: {
      items?: CartItemInput[]
      total?: string
      customerId?: string | null
      telefono?: string
      beneficios?: EleccionDeBeneficios | null
    } = {},
  ) => {
    const n = ++seq
    const llave = `yallego-ficha-${RUN}-${n}`.padEnd(40, 'x')
    const total = o.total ?? '200.00'
    const telefono = o.telefono ?? `+5258${SELLO}${String(n % 100).padStart(2, '0')}`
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
      valeHasta: new Date(Date.now() + 60 * 60_000),
      abrimos: null,
    })
  }
  const convertir = (id: string, o: Partial<Parameters<typeof yaLlego>[0]> = {}) =>
    yaLlego({ venueId: venueId!, guardadoId: id, staffId: cajeraA, ...o })
  const llegadas = (id: string) => prisma.activityLog.count({ where: { venueId: venueId!, action: 'ONLINE_ORDER_ARRIVED', entityId: id } })
  const cuentaDe = (orderId: string) =>
    prisma.order.findUniqueOrThrow({ where: { id: orderId }, select: { total: true, customerId: true } })
  /** Nada escrito por «Ya llegó»: ni cuenta `guardado:<id>` ni bitácora, y el guardado sigue esperando. */
  const sinEscribir = async (g: { id: string }) => {
    expect(await prisma.onlineOrderGuardado.findUniqueOrThrow({ where: { id: g.id } })).toMatchObject({
      status: 'GUARDADO',
      orderId: null,
      llegoAt: null,
    })
    expect(await prisma.order.count({ where: { venueId: venueId!, externalId: `guardado:${g.id}` } })).toBe(0)
    expect(await llegadas(g.id)).toBe(0)
  }
  /**
   * Un cruce forzado: `primero` corre hasta dejar su transacción con los candados tomados y sin commit; entonces arranca `segundo` y se
   * COMPRUEBA en Postgres que espera a la primera en una consulta que case con `espera`. Luego se suelta y se devuelven los dos.
   */
  const cruce = async <A, B>(primero: () => Promise<A>, segundo: () => Promise<B>, espera: RegExp) => {
    const aparcada = aparcarLaSiguienteTransaccion(prisma)
    const corriendo: Promise<unknown>[] = []
    let a!: Promise<A>
    let b!: Promise<B>
    let bloqueado: unknown = null
    try {
      a = primero()
      corriendo.push(a)
      const pid = await aTiempo(aparcada.pid, 15_000, 'la primera transacción no llegó a su commit')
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
  let nClienta = 0
  /** Una clienta con sus `puntos`; con `grupo`, sola en un grupo suyo (para un descuento automático sólo de ella). */
  const clienta = async (o: { puntos?: number; grupo?: boolean } = {}) => {
    const n = ++nClienta
    const phone = `+5257${SELLO}${String(n).padStart(2, '0')}`
    const grupoId = o.grupo ? (await prisma.customerGroup.create({ data: { venueId: venueId!, name: `grupo-ficha-${n}` } })).id : null
    const c = await prisma.customer.create({
      data: { venueId: venueId!, firstName: `Clienta ${n}`, phone, loyaltyPoints: o.puntos ?? 0, customerGroupId: grupoId },
    })
    return { id: c.id, phone, grupoId }
  }
  let nDescuento = 0
  /** Un cupón de cuenta del 10 % sobre lo que queda. */
  const cupon = async () => {
    const n = ++nDescuento
    const d = await prisma.discount.create({
      data: { venueId: venueId!, name: `Diez F${n}`, type: 'PERCENTAGE', value: 10, scope: 'ORDER', isAutomatic: false, active: true },
    })
    const codigo = `YF${n}${SELLO}`
    const couponCodeId = (await prisma.couponCode.create({ data: { discountId: d.id, code: codigo } })).id
    return { discountId: d.id, codigo, couponCodeId }
  }
  /** Una promoción automática de `monto` pesos para el grupo de una sola clienta; con `tope`, cuenta sus usos. */
  const automatico = (grupoId: string, monto = 10, tope: number | null = null) =>
    prisma.discount.create({
      data: {
        venueId: venueId!,
        name: `Grupo F${++nDescuento}`,
        type: 'FIXED_AMOUNT',
        value: monto,
        scope: 'ORDER',
        customerGroupId: grupoId,
        isAutomatic: true,
        isStackable: true,
        active: true,
        maxTotalUses: tope,
      },
    })
  const puntosDe = async (id: string) => (await prisma.customer.findUniqueOrThrow({ where: { id } })).loyaltyPoints
  const usosDe = async (id: string) => (await prisma.discount.findUniqueOrThrow({ where: { id } })).currentUses

  beforeAll(async () => {
    const org = await prisma.organization.create({
      data: {
        name: 'ITEST Ya llego ficha Org',
        slug: `itest-yallego-ficha-org-${RUN}`,
        email: `itest-yallego-ficha-${RUN}@test.com`,
        phone: '5550000000',
      },
    })
    orgId = org.id
    const venue = await prisma.venue.create({
      data: { name: 'ITEST Ya llego ficha', slug: `itest-yallego-ficha-${RUN}`, organizationId: org.id, timezone: TZ },
    })
    venueId = venue.id
    const categoria = await prisma.menuCategory.create({ data: { venueId, name: 'Flautas', slug: `flautas-ficha-${RUN}` } })
    productoP = (
      await prisma.product.create({
        data: { venueId, name: 'Flautas', sku: `YALLEGO-F-${RUN}`, price: 100, categoryId: categoria.id, availableOnline: true },
      })
    ).id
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
    const s = await prisma.staff.create({
      data: { email: `itest-yallego-ficha-a-${RUN}@test.com`, firstName: 'Caja', lastName: 'ITEST', active: true },
    })
    staffIds.push(s.id)
    await prisma.staffVenue.create({ data: { venueId, staffId: s.id, role: 'CASHIER' } })
    cajeraA = s.id
    clearPublicMenuCache()
  })

  beforeEach(() => {
    jest.clearAllMocks()
    ;(socketManager.getServer as jest.Mock).mockReturnValue({ sockets: { sockets: new Map() }, to: () => ({ emit: jest.fn() }) })
    ;(terminalRegistry.getTerminal as jest.Mock).mockReturnValue(undefined)
    jest
      .mocked(assertOrderingPlan)
      .mockReset()
      .mockResolvedValue(undefined as never)
  })

  afterAll(async () => {
    // Limpieza acotada: sin venueId NO se borra nada.
    if (!venueId) return
    const v = { venueId }
    await prisma.kdsOrderItem.deleteMany({ where: { kdsOrder: v } })
    await prisma.kdsOrder.deleteMany({ where: v })
    await prisma.paymentEffect.deleteMany({ where: v })
    await prisma.inventoryPosting.deleteMany({ where: v })
    await prisma.payment.deleteMany({ where: v })
    await prisma.notification.deleteMany({ where: v })
    await prisma.posSyncIntent.deleteMany({ where: v })
    await prisma.walletPassOutbox.deleteMany({ where: v })
    await prisma.loyaltyTransaction.deleteMany({ where: { customer: v } })
    await prisma.onlineOrderGuardado.deleteMany({ where: v })
    await prisma.onlineOrder.deleteMany({ where: v })
    await prisma.couponRedemption.deleteMany({ where: { couponCode: { discount: v } } })
    await prisma.order.deleteMany({ where: v })
    await prisma.couponCode.deleteMany({ where: { discount: v } })
    await prisma.discount.deleteMany({ where: v })
    await prisma.activityLog.deleteMany({ where: v })
    await prisma.product.deleteMany({ where: v })
    await prisma.menuCategory.deleteMany({ where: v })
    await prisma.customer.deleteMany({ where: v })
    await prisma.customerGroup.deleteMany({ where: v })
    await prisma.loyaltyConfig.deleteMany({ where: v })
    await prisma.onlineOrderingSettings.deleteMany({ where: v })
    await prisma.staffVenue.deleteMany({ where: v })
    if (staffIds.length > 0) await prisma.staff.deleteMany({ where: { id: { in: staffIds } } })
    await prisma.venue.deleteMany({ where: { id: venueId } })
    if (orgId) await prisma.organization.deleteMany({ where: { id: orgId } })
  })

  // ── cruces (primero: aquí se espía `$transaction` y el motor) ──────────────────────────────────────────────────────────────────

  it('baja de la ficha con barrera después de leerla, gana la conversión: la baja espera la ficha tomada y el canje queda antes', async () => {
    const c = await clienta()
    const cc = await cupon()
    // $200 − $20 (10 %) = $180. Sólo el cupón: crear la cuenta y su canje toman la ficha con FOR KEY SHARE (llave foránea), que no
    // detiene la baja; la detiene sólo el FOR SHARE de la revisión.
    const g = await guardado({ customerId: c.id, telefono: c.phone, beneficios: { cupon: cc.codigo }, total: '180.00' })

    const [r] = await cruce(
      () => convertir(g.id),
      () => deleteCustomer(venueId!, c.id),
      /UPDATE "public"\."Customer"/,
    )

    expect(r).toEqual({ outcome: 'OK', orderId: expect.any(String), folio: g.folio, pagado: false, estadoFolio: 'POR_PAGAR' })
    expect(await cuentaDe(r.orderId!)).toMatchObject({ customerId: c.id, total: new Prisma.Decimal('180.00') })
    expect(await prisma.orderDiscount.count({ where: { orderId: r.orderId!, couponCodeId: cc.couponCodeId } })).toBe(1)
    // La baja entró después del commit de la conversión.
    expect((await prisma.customer.findUniqueOrThrow({ where: { id: c.id } })).active).toBe(false)
  })

  it('baja de la ficha con barrera, gana la baja: «Ya llegó» espera la ficha, la encuentra dada de baja y no canjea nada', async () => {
    const c = await clienta()
    const cc = await cupon()
    const g = await guardado({ customerId: c.id, telefono: c.phone, beneficios: { cupon: cc.codigo }, total: '180.00' })

    const [, r] = await cruce(
      () => deleteCustomer(venueId!, c.id),
      () => convertir(g.id),
      /FROM "Customer"[\s\S]*FOR SHARE/,
    )

    expect(r).toEqual({
      outcome: 'CAMBIO_DE_TOTAL',
      folio: g.folio,
      antes: '180.00',
      ahora: '200.00',
      quitar: ['CUPON'],
      motivo: 'FICHA_INACTIVA',
    })
    await sinEscribir(g)
    expect(await prisma.orderDiscount.count({ where: { couponCodeId: cc.couponCodeId } })).toBe(0)

    // La caja confirma: nace sin ficha, sin el cupón y al total sin beneficios.
    const confirmado = await convertir(g.id, { totalAceptado: '200.00', quitarBeneficios: ['CUPON'] })
    expect(confirmado).toMatchObject({ outcome: 'OK', folio: g.folio, estadoFolio: 'POR_PAGAR' })
    expect(await cuentaDe(confirmado.orderId!)).toMatchObject({ customerId: null, total: new Prisma.Decimal('200.00') })
    expect(await prisma.orderDiscount.count({ where: { couponCodeId: cc.couponCodeId } })).toBe(0)
  })

  it('«Ya llegó» de una clienta y cancelación de otro folio suyo con la misma promoción y puntos, con barrera tras tomar el descuento: sin bloqueo cruzado', async () => {
    const c = await clienta({ puntos: 1000, grupo: true })
    const promo = await automatico(c.grupoId!, 10, 100)
    // Cada folio: $200 − $10 (promoción) − $5 (500 puntos a $0.01) = $185.
    const g1 = await guardado({ customerId: c.id, telefono: c.phone, beneficios: { puntos: 500 }, total: '185.00' })
    const r1 = await convertir(g1.id)
    expect(r1).toMatchObject({ outcome: 'OK' })
    expect(await puntosDe(c.id)).toBe(500)
    expect(await usosDe(promo.id)).toBe(1)
    const g2 = await guardado({ customerId: c.id, telefono: c.phone, beneficios: { puntos: 500 }, total: '185.00' })

    // La cancelación del folio 1 se detiene justo después de tomar la promoción (antes de devolver los puntos a la ficha).
    const original = motorDeDescuentos.bloquearDescuentosEnOrdenEnTx
    let avisar: (pid: number) => void = () => undefined
    const pid = new Promise<number>(r => (avisar = r))
    let soltar: () => void = () => undefined
    const puedeSeguir = new Promise<void>(r => (soltar = r))
    const espia = jest.spyOn(motorDeDescuentos, 'bloquearDescuentosEnOrdenEnTx').mockImplementationOnce(async (tx, venue, ids) => {
      const filas = await original(tx, venue, ids)
      const [{ pid: propio }] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`
      avisar(Number(propio))
      await puedeSeguir
      return filas
    })
    const avisos = jest.spyOn(logger, 'warn')
    const corriendo: Promise<unknown>[] = []
    let bloqueado: unknown = null
    let cancelando!: ReturnType<typeof cancelOnlineOrderByStaff>
    let llegando!: ReturnType<typeof convertir>
    try {
      cancelando = cancelOnlineOrderByStaff({ venueId: venueId!, orderId: r1.orderId!, staffId: cajeraA })
      corriendo.push(cancelando)
      const deLaCancelacion = await aTiempo(pid, 15_000, 'la cancelación no llegó a tomar la promoción')
      llegando = convertir(g2.id)
      corriendo.push(llegando)
      // «Ya llegó» espera la promoción ANTES de tocar la ficha: el mismo orden que la cancelación (descuento → ficha).
      bloqueado = await esperarBloqueado(prisma, { bloqueadoPor: [deLaCancelacion], consulta: /"Discount"/ })
    } finally {
      soltar()
      await Promise.allSettled(corriendo)
      espia.mockRestore()
    }
    expect(bloqueado).not.toBeNull()
    expect(await cancelando).toMatchObject({ outcome: 'OK' })
    expect(await llegando).toMatchObject({ outcome: 'OK', folio: g2.folio })
    // Ningún interbloqueo (40P01): ninguna de las dos se repitió.
    expect(avisos.mock.calls.filter(([m]) => String(m).includes('interbloqueo'))).toEqual([])
    avisos.mockRestore()
    // 1000 − 500 (folio 1) + 500 (devueltos al cancelarlo) − 500 (folio 2); la promoción: +1 − 1 + 1.
    expect(await puntosDe(c.id)).toBe(500)
    expect(await usosDe(promo.id)).toBe(1)
  })

  // ── la ficha inactiva no canjea nada ─────────────────────────────────────────────────────────────────────────────────────────────

  it('ficha dada de baja entre guardar y llegar: nunca canjea sus puntos; CAMBIO_DE_TOTAL con FICHA_INACTIVA y, confirmado, nace sin ficha', async () => {
    const c = await clienta({ puntos: 500 })
    // $200 − $5 (500 puntos a $0.01) = $195.
    const g = await guardado({ customerId: c.id, telefono: c.phone, beneficios: { puntos: 500 }, total: '195.00' })
    await deleteCustomer(venueId!, c.id)

    expect(await convertir(g.id)).toEqual({
      outcome: 'CAMBIO_DE_TOTAL',
      folio: g.folio,
      antes: '195.00',
      ahora: '200.00',
      quitar: ['PUNTOS'],
      motivo: 'FICHA_INACTIVA',
    })
    await sinEscribir(g)
    expect(await puntosDe(c.id)).toBe(500)
    expect(await prisma.loyaltyTransaction.count({ where: { customerId: c.id } })).toBe(0)

    const r = await convertir(g.id, { totalAceptado: '200.00', quitarBeneficios: ['PUNTOS'] })
    expect(r).toMatchObject({ outcome: 'OK', folio: g.folio, pagado: false, estadoFolio: 'POR_PAGAR' })
    expect(await cuentaDe(r.orderId!)).toMatchObject({ customerId: null, total: new Prisma.Decimal('200.00') })
    expect(await puntosDe(c.id)).toBe(500)
    expect(await prisma.loyaltyTransaction.count({ where: { customerId: c.id } })).toBe(0)
    expect(await llegadas(g.id)).toBe(1)
  })

  it('ficha inactiva y precio que baja lo suficiente: CAMBIO_DE_TOTAL con FICHA_INACTIVA y el primer toque no escribió nada', async () => {
    const c = await clienta({ puntos: 500, grupo: true })
    const promo = await automatico(c.grupoId!, 10)
    // $200 − $10 (promoción) − $5 (puntos) = $185. Con P a $90: con ficha $165 (R2 pasa) y sin ficha $180, menos que lo guardado:
    // igual pregunta, porque pierde sus puntos.
    const g = await guardado({ customerId: c.id, telefono: c.phone, beneficios: { puntos: 500 }, total: '185.00' })
    await deleteCustomer(venueId!, c.id)
    await prisma.product.update({ where: { id: productoP }, data: { price: 90 } })
    clearPublicMenuCache()
    try {
      expect(await convertir(g.id)).toEqual({
        outcome: 'CAMBIO_DE_TOTAL',
        folio: g.folio,
        antes: '185.00',
        ahora: '180.00',
        quitar: ['PUNTOS'],
        motivo: 'FICHA_INACTIVA',
      })
    } finally {
      await prisma.product.update({ where: { id: productoP }, data: { price: 100 } })
      clearPublicMenuCache()
    }
    // El motor (la promoción) y los puntos escribieron antes de la revisión de la ficha: todo se deshizo.
    await sinEscribir(g)
    expect(await puntosDe(c.id)).toBe(500)
    expect(await prisma.loyaltyTransaction.count({ where: { customerId: c.id } })).toBe(0)
    expect(await usosDe(promo.id)).toBe(0)
    expect(await prisma.orderDiscount.count({ where: { discountId: promo.id } })).toBe(0)
  })

  it('ficha inactiva sin beneficios elegidos: nace sin ficha (customerId null) si R2 pasa; también si su teléfono ya es otro', async () => {
    const c = await clienta()
    const g = await guardado({ customerId: c.id, telefono: c.phone })
    await deleteCustomer(venueId!, c.id)

    const r = await convertir(g.id)
    expect(r).toEqual({ outcome: 'OK', orderId: expect.any(String), folio: g.folio, pagado: false, estadoFolio: 'POR_PAGAR' })
    expect(await cuentaDe(r.orderId!)).toMatchObject({ customerId: null, total: new Prisma.Decimal('200.00') })
    expect(await llegadas(g.id)).toBe(1)

    // Activa, pero ya no es de este teléfono: tampoco es de esta cuenta.
    const otra = await clienta()
    const g2 = await guardado({ customerId: otra.id, telefono: otra.phone })
    await prisma.customer.update({ where: { id: otra.id }, data: { phone: `+5259${SELLO}99` } })
    const r2 = await convertir(g2.id)
    expect(r2).toMatchObject({ outcome: 'OK', folio: g2.folio })
    expect(await cuentaDe(r2.orderId!)).toMatchObject({ customerId: null })
  })

  it('ficha inactiva sin beneficios elegidos que sin ficha sale más caro (perdió su promoción): CAMBIO_DE_TOTAL con FICHA_INACTIVA', async () => {
    const c = await clienta({ grupo: true })
    const promo = await automatico(c.grupoId!, 10)
    // $200 − $10 (promoción de su grupo) = $190; sin ficha no hay promoción: $200.
    const g = await guardado({ customerId: c.id, telefono: c.phone, total: '190.00' })
    await deleteCustomer(venueId!, c.id)

    expect(await convertir(g.id)).toEqual({
      outcome: 'CAMBIO_DE_TOTAL',
      folio: g.folio,
      antes: '190.00',
      ahora: '200.00',
      quitar: [],
      motivo: 'FICHA_INACTIVA',
    })
    await sinEscribir(g)
    expect(await usosDe(promo.id)).toBe(0)

    const r = await convertir(g.id, { totalAceptado: '200.00' })
    expect(r).toMatchObject({ outcome: 'OK', folio: g.folio })
    expect(await cuentaDe(r.orderId!)).toMatchObject({ customerId: null, total: new Prisma.Decimal('200.00') })
    expect(await usosDe(promo.id)).toBe(0)
  })
})
