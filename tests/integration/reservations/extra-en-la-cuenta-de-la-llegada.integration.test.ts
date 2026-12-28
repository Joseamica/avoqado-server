/**
 * Integration (REAL DB) — hz:nube0000:na59c6c6 (bloque 2): agregarle un producto a la cuenta que abrió la llegada de una cita.
 *
 * Antes: ANA llegaba a su corte de $200, quería también un shampoo de $150 y la caja no tenía dónde agregarlo: dos ventas, dos cobros.
 * Ahora el POS lo agrega a su cuenta. Aquí se prueba lo que sostiene el SERVIDOR: qué cuentas lo aceptan, que sobre la misma cuenta que vio
 * la CAJERA sólo entra un envío, y que la pantalla de cocina lo recibe al cobrar, con lo demás.
 */
process.env.NODE_ENV = process.env.NODE_ENV || 'test'

import '../../__helpers__/integration-setup'
import { randomUUID } from 'node:crypto'
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { runWithContext } from '@/observability/executionContext'
import { leerHistorialDeCocina } from '@/services/dashboard/historialDeCocina.service'
import { checkInReservationAndOpenOrder } from '@/services/reservation/checkIn.service'
import { cancelOrder, createOrderWithItems, getOrder, payCashOrder } from '@/services/mobile/order.mobile.service'
import { authorKitchenTickets } from '@/services/kds/kitchenTicketAuthoring.service'
import { marcarCobroDeLaPeticion } from '@/services/shared/cajaDelCobro'
import { addItemsToOrder } from '@/services/tpv/order.tpv.service'

jest.mock('@/communication/sockets/managers/socketManager', () => {
  const broadcastToVenue = jest.fn()
  const sm = { getServer: jest.fn(), getBroadcastingService: jest.fn(() => ({ broadcastToVenue })), broadcastToVenue }
  return { __esModule: true, default: sm, socketManager: sm }
})
jest.mock('@/services/alerts/opsAlert.service', () => ({ sendOpsAlert: jest.fn() }))
jest.mock('@/services/dashboard/receipt.dashboard.service', () => ({ generateAndStoreReceipt: jest.fn().mockResolvedValue(undefined) }))

const RUN = `${Date.now()}${Math.random().toString(36).slice(2, 6)}`

describe('hz:nube0000:na59c6c6 — agregar a la cuenta que abrió la llegada (integration, real DB)', () => {
  let orgId: string | undefined
  let venueId: string | undefined
  let staffId: string
  let corteId: string
  let shampooId: string
  let customerId: string
  let mesaId: string
  let k = 0

  const cita = (extra: Partial<Prisma.ReservationUncheckedCreateInput> = {}) =>
    prisma.reservation.create({
      data: {
        venueId: venueId!,
        confirmationCode: `ITEST-EXT-${RUN}-${++k}`,
        startsAt: new Date(Date.now() + 3600_000),
        endsAt: new Date(Date.now() + 7200_000),
        blockedEndsAt: new Date(Date.now() + 7200_000),
        duration: 60,
        status: 'CONFIRMED',
        productId: corteId,
        customerId,
        guestName: 'Ana',
        statusLog: [{ status: 'CONFIRMED', at: new Date(Date.now() - 60_000).toISOString(), by: null }],
        ...extra,
      },
    })

  /** Ese corte ya lo pagó un crédito de su paquete. */
  const pagarConPaquete = async (reservationId: string) => {
    const purchase = await prisma.creditPackPurchase.create({
      data: {
        venue: { connect: { id: venueId! } },
        customer: { connect: { id: customerId } },
        creditPack: {
          create: { venueId: venueId!, name: '5 cortes', price: 900, items: { create: [{ productId: corteId, quantity: 5 }] } },
        },
        amountPaid: 900,
        itemBalances: { create: [{ productId: corteId, originalQuantity: 5, remainingQuantity: 4 }] },
      },
      select: { id: true, itemBalances: { select: { id: true } } },
    })
    await prisma.creditTransaction.create({
      data: {
        venueId: venueId!,
        customerId,
        creditPackPurchaseId: purchase.id,
        creditItemBalanceId: purchase.itemBalances[0].id,
        type: 'REDEEM',
        quantity: -1,
        reservationId,
      },
    })
  }

  /** La clienta llega: nace su cuenta RES-… por el corte de $200. */
  const cuentaDeUnaLlegada = async (extra: Partial<Prisma.ReservationUncheckedCreateInput> = {}, conPaquete = false) => {
    const r = await cita(extra)
    if (conPaquete) await pagarConPaquete(r.id)
    const actor = { type: 'HUMAN' as const, staffId }
    const { orderId } = await checkInReservationAndOpenOrder({
      reservationId: r.id,
      venueId: venueId!,
      actor,
      source: 'DASHBOARD',
      now: new Date(),
    })
    return orderId!
  }

  /** Una venta de la caja («Inscribir y cobrar» en una clase, o «Pagar después»), ligada o no a una reserva. */
  const ventaEnLaCaja = async (extra: Record<string, unknown>) =>
    (
      await createOrderWithItems(venueId!, {
        staffId,
        source: 'AVOQADO_ANDROID',
        orderType: 'TAKEOUT',
        items: [{ productId: corteId, quantity: 1 }],
        externalId: randomUUID(),
        ...extra,
      } as any)
    ).id

  /** Lo que manda el POS: el shampoo, con su llave, sobre la versión de la cuenta que tiene en pantalla. */
  const agregarShampoo = (orderId: string, version: number, llave: string = randomUUID()) =>
    addItemsToOrder(venueId!, orderId, [{ productId: shampooId, quantity: 1, externalId: `sync:${llave}:0` }] as any, version, true)

  const cobrar = (orderId: string, pesos: number) =>
    payCashOrder(venueId!, orderId, { amount: pesos * 100, tip: 0, staffId, idempotencyKey: randomUUID() } as any)

  const shampoos = (orderId: string) => prisma.orderItem.count({ where: { orderId, productId: shampooId, removedAt: null } })

  beforeAll(async () => {
    orgId = (await prisma.organization.create({ data: { name: 'ITEST EXT Org', email: `itest-ext-${RUN}@test.com`, phone: '5550000000' } }))
      .id
    venueId = (
      await prisma.venue.create({
        data: {
          name: 'ITEST EXT Venue',
          slug: `itest-ext-${RUN}`,
          organizationId: orgId,
          address: 'X',
          city: 'X',
          state: 'X',
          country: 'MX',
          zipCode: '00000',
          timezone: 'America/Mexico_City',
          seatCapExempt: true, // trae el plan de la pantalla de cocina
        },
      })
    ).id
    staffId = (
      await prisma.staff.create({
        data: {
          email: `caja-ext-${RUN}@test.com`,
          firstName: 'Caja',
          lastName: 'ITEST',
          venues: { create: { venueId, role: 'CASHIER', active: true } },
        },
      })
    ).id
    // Un negocio con pantalla de cocina: ahí se ve cuándo sale lo agregado.
    await prisma.printStation.create({
      data: {
        venueId,
        name: 'Barra',
        isDefault: true,
        hasKitchenDisplay: true,
        kitchenDisplaySince: new Date(Date.now() - 60 * 60 * 1000),
      },
    })
    const category = await prisma.menuCategory.create({ data: { venueId, name: 'Servicios', slug: `serv-ext-${RUN}` } })
    const producto = async (name: string, price: number) =>
      (
        await prisma.product.create({
          data: { venueId: venueId!, sku: `EXT-${name}-${RUN}`, name, categoryId: category.id, price: new Prisma.Decimal(price) },
          select: { id: true },
        })
      ).id
    corteId = await producto('Corte', 200)
    shampooId = await producto('Shampoo', 150)
    customerId = (await prisma.customer.create({ data: { venueId, firstName: 'Ana' }, select: { id: true } })).id
    mesaId = (await prisma.table.create({ data: { venueId, number: '1', capacity: 4, qrCode: `ext-${RUN}` }, select: { id: true } })).id
  })

  afterAll(async () => {
    const step = (fn: () => Promise<unknown>) => fn().catch(() => {})
    // 🔴 Sin fixture no se limpia NADA.
    if (!venueId) return
    await step(() => prisma.kdsOrder.deleteMany({ where: { venueId } }))
    await step(() => prisma.paymentEffect.deleteMany({ where: { venueId } }))
    await step(() => prisma.paymentAllocation.deleteMany({ where: { order: { venueId } } }))
    await step(() => prisma.payment.deleteMany({ where: { venueId } }))
    await step(() => prisma.orderItem.deleteMany({ where: { order: { venueId } } }))
    await step(() => prisma.order.deleteMany({ where: { venueId } }))
    await step(() => prisma.activityLog.deleteMany({ where: { venueId } }))
    await step(() => prisma.creditTransaction.deleteMany({ where: { venueId } }))
    await step(() => prisma.creditPackPurchase.deleteMany({ where: { venueId } }))
    await step(() => prisma.creditPack.deleteMany({ where: { venueId } }))
    await step(() => prisma.reservation.deleteMany({ where: { venueId } }))
    await step(() => prisma.table.deleteMany({ where: { venueId } }))
    await step(() => prisma.customer.deleteMany({ where: { venueId } }))
    await step(() => prisma.product.deleteMany({ where: { venueId } }))
    await step(() => prisma.menuCategory.deleteMany({ where: { venueId } }))
    await step(() => prisma.printStation.deleteMany({ where: { venueId } }))
    await step(() => prisma.staffVenue.deleteMany({ where: { venueId } }))
    await step(() => prisma.venue.deleteMany({ where: { id: venueId } }))
    if (staffId) await step(() => prisma.staff.deleteMany({ where: { id: staffId } }))
    if (orgId) await step(() => prisma.organization.deleteMany({ where: { id: orgId } }))
    await prisma.$disconnect()
  })

  describe('a qué cuentas se les puede agregar (`aceptaProductos`)', () => {
    it('la que abrió la llegada sí, también con un abono', async () => {
      const orderId = await cuentaDeUnaLlegada()
      expect(await getOrder(venueId!, orderId)).toMatchObject({ aceptaProductos: true, esDeMesa: false })
      await cobrar(orderId, 50)
      expect(await getOrder(venueId!, orderId)).toMatchObject({ aceptaProductos: true, paymentStatus: 'PARTIAL' })
    })

    it('la que nace en $0 por un paquete también, y con lo agregado ya debe', async () => {
      const orderId = await cuentaDeUnaLlegada({}, true)
      const enCero = await getOrder(venueId!, orderId)
      expect(enCero).toMatchObject({ aceptaProductos: true, total: 0 })
      await agregarShampoo(orderId, enCero.version)
      expect(await getOrder(venueId!, orderId)).toMatchObject({ total: 150, preBillBalance: { remainingBalanceCents: 15000 } })
    })

    it('la ya cobrada y la cancelada no', async () => {
      const cobrada = await cuentaDeUnaLlegada()
      await cobrar(cobrada, 200)
      expect(await getOrder(venueId!, cobrada)).toMatchObject({ aceptaProductos: false, paymentStatus: 'PAID' })
      const cancelada = await cuentaDeUnaLlegada()
      await cancelOrder(venueId!, cancelada, 'ITEST', staffId)
      expect(await getOrder(venueId!, cancelada)).toMatchObject({ aceptaProductos: false, status: 'CANCELLED' })
    })

    it('🔴 la venta de la caja ligada a una clase no: una caja puede tener su resto en el carrito', async () => {
      const r = await cita()
      expect(await getOrder(venueId!, await ventaEnLaCaja({ reservationId: r.id }))).toMatchObject({ aceptaProductos: false })
    })

    it('la de «Pagar después» y la de una reserva con mesa tampoco: ésa se agrega en Mesas', async () => {
      expect(await getOrder(venueId!, await ventaEnLaCaja({ payLater: true }))).toMatchObject({ aceptaProductos: false })
      const conMesa = await cuentaDeUnaLlegada({ tableId: mesaId })
      expect(await getOrder(venueId!, conMesa)).toMatchObject({ aceptaProductos: false, esDeMesa: true })
    })
  })

  describe('sólo entra si la cuenta sigue como la vio la CAJERA', () => {
    it('entra una vez: el corte y el shampoo en un solo total, y la cuenta trae su llave', async () => {
      const orderId = await cuentaDeUnaLlegada()
      const { version } = await getOrder(venueId!, orderId)
      await agregarShampoo(orderId, version, 'llave-a')
      const despues = await getOrder(venueId!, orderId)
      expect(despues).toMatchObject({ total: 350, preBillBalance: { remainingBalanceCents: 35000 } })
      expect(despues.items.map(i => i.externalId)).toContain('sync:llave-a:0')
    })

    it('🔴 el mismo envío otra vez (doble toque, o el que venía atrasado en la red) se queda fuera', async () => {
      const orderId = await cuentaDeUnaLlegada()
      const { version } = await getOrder(venueId!, orderId)
      const envios = await Promise.allSettled([agregarShampoo(orderId, version, 'llave-b'), agregarShampoo(orderId, version, 'llave-b')])
      expect(envios.map(e => e.status).sort()).toEqual(['fulfilled', 'rejected'])
      expect(envios.find(e => e.status === 'rejected')).toMatchObject({ reason: { code: 'VERSION_CONFLICT' } })
      expect(await shampoos(orderId)).toBe(1)
    })

    it('🔴 dos cajas que agregan lo mismo sobre la misma cuenta: entra uno y a la otra se le dice que cambió', async () => {
      const orderId = await cuentaDeUnaLlegada()
      const { version } = await getOrder(venueId!, orderId)
      const envios = await Promise.allSettled([agregarShampoo(orderId, version), agregarShampoo(orderId, version)])
      expect(envios.map(e => e.status).sort()).toEqual(['fulfilled', 'rejected'])
      expect(await shampoos(orderId)).toBe(1)
    })

    it('🔴 el cobro de lo que decía antes entra después del extra: queda debiendo sólo el extra, y se puede seguir cobrando', async () => {
      const orderId = await cuentaDeUnaLlegada()
      const { version } = await getOrder(venueId!, orderId)
      await agregarShampoo(orderId, version)
      await cobrar(orderId, 200)
      expect(await getOrder(venueId!, orderId)).toMatchObject({
        paymentStatus: 'PARTIAL',
        total: 350,
        preBillBalance: { remainingBalanceCents: 15000 },
        aceptaProductos: true,
      })
    })

    it('otra caja la cobró mientras se elegía: no entra', async () => {
      const orderId = await cuentaDeUnaLlegada()
      const { version } = await getOrder(venueId!, orderId)
      await cobrar(orderId, 200)
      await expect(agregarShampoo(orderId, version)).rejects.toMatchObject({ code: 'VERSION_CONFLICT' })
      const pagada = await getOrder(venueId!, orderId)
      expect(pagada).toMatchObject({ paymentStatus: 'PAID', aceptaProductos: false })
      await expect(agregarShampoo(orderId, pagada.version)).rejects.toThrow('paid order')
      expect(await shampoos(orderId)).toBe(0)
    })
  })

  it('un producto que ya no está en el menú (el catálogo del aparato iba atrás): no entra nada, y lo dice sin jerga', async () => {
    const orderId = await cuentaDeUnaLlegada()
    const { version } = await prisma.order.findUniqueOrThrow({ where: { id: orderId }, select: { version: true } })
    const conUnoBorrado = [shampooId, `c${'0'.repeat(24)}`].map(productId => ({ productId, quantity: 1 }))
    await expect(addItemsToOrder(venueId!, orderId, conUnoBorrado as any, version, true)).rejects.toMatchObject({
      statusCode: 400,
      message: 'Uno de los productos ya no está en el menú. Quítalo y vuelve a intentar.',
    })
    expect(await shampoos(orderId)).toBe(0)
  })

  it('🔴 la pantalla de cocina recibe lo agregado al cobrar, en la misma comanda que lo de la cita', async () => {
    const orderId = await cuentaDeUnaLlegada()
    const { version } = await getOrder(venueId!, orderId)
    await agregarShampoo(orderId, version)
    expect(await prisma.kdsOrder.count({ where: { venueId, orderId } })).toBe(0)

    await cobrar(orderId, 350)
    await authorKitchenTickets({ venueId: venueId!, orderId, trigger: 'PAID' })

    const comandas = await prisma.kdsOrder.findMany({ where: { venueId, orderId }, include: { items: true }, take: 5 })
    expect(comandas.map(c => c.items.map(i => i.productName).sort())).toEqual([['Corte', 'Shampoo']])
  })

  describe('papel o pantalla se decide UNA vez, al guardar: con sello va en papel ahora; sin sello, a la pantalla al cobrar', () => {
    let barraId: string
    let cocinaId: string
    const estacion = (id: string, data: Prisma.PrintStationUpdateInput) => prisma.printStation.update({ where: { id }, data })
    const conPlan = (si: boolean) => prisma.venue.update({ where: { id: venueId! }, data: { seatCapExempt: si } })
    const hace1h = () => new Date(Date.now() - 60 * 60 * 1000)

    beforeAll(async () => {
      barraId = (await prisma.printStation.findFirstOrThrow({ where: { venueId } })).id
      cocinaId = (await prisma.printStation.create({ data: { venueId: venueId!, name: 'Lavado' } })).id
    })
    beforeEach(async () => {
      await conPlan(true)
      await estacion(barraId, { hasKitchenDisplay: true, kitchenDisplaySince: hace1h(), sendsComanda: true })
      await estacion(cocinaId, { active: true, hasKitchenDisplay: false })
      await prisma.product.update({ where: { id: shampooId }, data: { printStationId: null } })
    })
    afterAll(async () => {
      await conPlan(true)
      await prisma.product.update({ where: { id: shampooId }, data: { printStationId: null } })
      await prisma.printStation.deleteMany({ where: { id: cocinaId } })
    })

    /** Así lo lee la caja que perdió la respuesta: el sello de agregar es anterior al renglón; el que pone el cobro, posterior. */
    const releido = async (orderId: string, llave: string) => {
      const { items } = await getOrder(venueId!, orderId)
      const { sentToKitchenAt, createdAt } = (items as any[]).find(i => i.externalId === `sync:${llave}:0`)
      return sentToKitchenAt != null && sentToKitchenAt <= createdAt
    }
    /** Agrega un shampoo a la cuenta de una cita; [vaEnPapel] lo leen igual quien recibe la respuesta y quien relee la cuenta. */
    const agregado = async () => {
      const orderId = await cuentaDeUnaLlegada()
      const { version } = await getOrder(venueId!, orderId)
      const llave = randomUUID()
      const respuesta: any = await agregarShampoo(orderId, version, llave)
      const vaEnPapel = respuesta.items.find((i: any) => i.externalId === `sync:${llave}:0`).sentToKitchenAt != null
      expect(await releido(orderId, llave)).toBe(vaEnPapel)
      return { orderId, llave, vaEnPapel }
    }
    const enPantallaAlCobrar = async (orderId: string) => {
      await cobrar(orderId, 350)
      await authorKitchenTickets({ venueId: venueId!, orderId, trigger: 'PAID' })
      await authorKitchenTickets({ venueId: venueId!, orderId, trigger: 'SWEEP' })
      const comandas = await prisma.kdsOrder.findMany({ where: { venueId, orderId }, include: { items: true }, take: 5 })
      return comandas.flatMap(c => c.items.map(i => i.productName)).filter(n => n === 'Shampoo').length
    }

    it('estación con pantalla: sin sello, y sale una vez al cobrar', async () => {
      const { orderId, llave, vaEnPapel } = await agregado()
      expect(vaEnPapel).toBe(false)
      expect(await enPantallaAlCobrar(orderId)).toBe(1)
      expect(await releido(orderId, llave)).toBe(false) // el cobro la selló: quien perdió la respuesta no saca además una hoja
    })

    it('estación con sólo impresora: con sello, y el cobro no la repite', async () => {
      await prisma.product.update({ where: { id: shampooId }, data: { printStationId: cocinaId } })
      const { orderId, llave, vaEnPapel } = await agregado()
      expect(vaEnPapel).toBe(true)
      expect(await enPantallaAlCobrar(orderId)).toBe(0)
      expect(await releido(orderId, llave)).toBe(true)
    })

    describe('en el historial de cocina (hz:nube0000:na45839e), agregado a las 10:00 y cobrado a las 11:00', () => {
      const LAS_11 = Date.now()
      const [las10, unRatoAntes] = [60, 20].map(minutos => new Date(LAS_11 - minutos * 60_000))
      /** Lo que llega a las 11:00, con la hora en que se tocó en el aparato. */
      const llega = <T>(tocada: Date | undefined, fn: () => Promise<T>) =>
        runWithContext({ correlationId: randomUUID(), source: 'http', entrypoint: 'prueba', llegadaAt: LAS_11 }, () => {
          marcarCobroDeLaPeticion({ cajaDelCobro: null, deLaCola: !!tocada, createdAtLocal: tocada?.getTime() })
          return fn()
        })
      /** Sus comandas en el historial, tras el cobro y un barrido: qué productos traen y a qué hora entraron. */
      const historialTrasCobrar = async (cobrada?: Date) => {
        const orderId = await cuentaDeUnaLlegada()
        const { version } = await getOrder(venueId!, orderId)
        await llega(las10, () => agregarShampoo(orderId, version))
        await llega(cobrada, () => cobrar(orderId, 350))
        await authorKitchenTickets({ venueId: venueId!, orderId, trigger: 'SWEEP' })
        const { rows } = await leerHistorialDeCocina(venueId!)
        return rows.filter(r => r.orderId === orderId).map(r => ({ entro: r.entro, productos: r.productos.map(p => p.nombre).sort() }))
      }

      it('a la pantalla: una sola comanda, a la hora del cobro', async () => {
        const [comanda, ...mas] = await historialTrasCobrar()
        expect(mas).toEqual([])
        expect(comanda.productos).toEqual(['Corte', 'Shampoo'])
        expect(comanda.entro.getTime()).toBeGreaterThanOrEqual(LAS_11)
      })

      it('a la pantalla y cobrado sin internet: a la hora en que se cobró en el aparato', async () => {
        expect(await historialTrasCobrar(unRatoAntes)).toEqual([{ entro: unRatoAntes, productos: ['Corte', 'Shampoo'] }])
      })

      it('en papel: el historial no le inventa una comanda', async () => {
        await prisma.product.update({ where: { id: shampooId }, data: { printStationId: cocinaId } })
        expect(await historialTrasCobrar(unRatoAntes)).toEqual([{ entro: unRatoAntes, productos: ['Corte'] }])
      })

      it.each([
        ['con llave', () => ({ externalId: `sync:${randomUUID()}:0` })],
        ['sin llave', () => ({})],
      ])('%s: lo que espera al cobro no guarda a qué hora se agregó; lo que va en papel, sí', async (_como, llave) => {
        const orderId = await cuentaDeUnaLlegada()
        for (const printStationId of [null, cocinaId]) {
          await prisma.product.update({ where: { id: shampooId }, data: { printStationId } })
          const { version } = await getOrder(venueId!, orderId)
          const items = [{ productId: shampooId, quantity: 1, ...llave() }]
          await llega(las10, () => addItemsToOrder(venueId!, orderId, items as any, version, true))
        }
        const agregados = await prisma.orderItem.findMany({
          where: { orderId, productId: shampooId },
          select: { sentAt: true },
          orderBy: { createdAt: 'asc' },
          take: 5,
        })
        expect(agregados).toEqual([{ sentAt: null }, { sentAt: las10 }])
      })
    })

    it('🔴 su estación está apagada: le toca la predeterminada, que tiene pantalla (Codex r3 #1)', async () => {
      await prisma.product.update({ where: { id: shampooId }, data: { printStationId: cocinaId } })
      await estacion(cocinaId, { active: false })
      const { orderId, vaEnPapel } = await agregado()
      expect(vaEnPapel).toBe(false)
      expect(await enPantallaAlCobrar(orderId)).toBe(1)
    })

    it('🔴 el dueño prende la pantalla después de que se decidió papel: el cobro no la repite (Codex r1 #2, r3 #2)', async () => {
      await estacion(barraId, { hasKitchenDisplay: false })
      const { orderId, vaEnPapel } = await agregado()
      expect(vaEnPapel).toBe(true)
      await estacion(barraId, { hasKitchenDisplay: true, kitchenDisplaySince: new Date() })
      expect(await enPantallaAlCobrar(orderId)).toBe(0)
      // Codex r4 #1: la prendió antes pero se guardó después; tampoco el barrido la repite.
      await estacion(barraId, { hasKitchenDisplay: false })
      const cruzada = await agregado()
      await estacion(barraId, { hasKitchenDisplay: true, kitchenDisplaySince: hace1h() })
      expect(await enPantallaAlCobrar(cruzada.orderId)).toBe(0)
    })

    it('sin estación, con alguna pantalla en el negocio: sale en ellas; «No lleva comanda» no va en papel ni en pantalla', async () => {
      await estacion(barraId, { isDefault: false })
      try {
        const suelto = await agregado()
        expect(suelto.vaEnPapel).toBe(false)
        expect(await enPantallaAlCobrar(suelto.orderId)).toBe(1)
        await prisma.product.update({ where: { id: shampooId }, data: { printStationId: cocinaId } })
        await estacion(cocinaId, { sendsComanda: false })
        const callado = await agregado()
        expect(callado.vaEnPapel).toBe(false)
        expect(await enPantallaAlCobrar(callado.orderId)).toBe(0)
      } finally {
        await estacion(barraId, { isDefault: true })
        await estacion(cocinaId, { sendsComanda: true })
      }
    })

    it('sin el plan de la pantalla de cocina nadie la puede abrir: va en papel aunque la casilla siga puesta', async () => {
      await conPlan(false)
      const { orderId, vaEnPapel } = await agregado()
      expect(vaEnPapel).toBe(true)
      expect(await enPantallaAlCobrar(orderId)).toBe(0)
    })
  })

  it('una ronda en cualquier otra cuenta sigue saliendo marcada como enviada a cocina', async () => {
    const orderId = await ventaEnLaCaja({ payLater: true })
    const { version } = await getOrder(venueId!, orderId)
    await agregarShampoo(orderId, version)
    const renglon = await prisma.orderItem.findFirstOrThrow({ where: { orderId, productId: shampooId } })
    expect(renglon.sentToKitchenAt).toBeInstanceOf(Date)
  })
})
