/**
 * Integración (base REAL desechable) — hz:be9ff982:D1: «Ya llegó» de un pedido que YA se pagó con tarjeta y espera a que la clienta llegue.
 * Lo suelta a la cocina y descuenta su inventario, las dos cosas una sola vez, sin cobrar, sin dar puntos y sin recotizar. Por el servicio
 * y por las rutas reales de la TPV y del POS. El pedido se siembra como lo deja el cobro (`tarjetaAlLlegar.integration.test.ts` prueba
 * que lo deja así). `armarComandasTrasCommit` y `applySalePosting` corren de verdad; una prueba los apaga para simular que el SERVIDOR
 * murió justo después del commit.
 */
// La sesión (el JWT) la dan las cabeceras de la prueba; el puesto, el permiso y la sucursal se resuelven de verdad en la base.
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
jest.mock('@/services/online-ordering/notifications.service', () => ({
  ...jest.requireActual('@/services/online-ordering/notifications.service'),
  notifyOrderEvent: jest.fn(async () => undefined),
}))
/** Lo que corre después del commit, para esperarlo. */
const mockTrasCommit: Promise<unknown>[] = []
jest.mock('@/services/kds/kitchenTicketAuthoring.service', () => {
  const real = jest.requireActual('@/services/kds/kitchenTicketAuthoring.service')
  const armarComandasTrasCommit = jest.fn((...de: unknown[]) => {
    const armado = real.armarComandasTrasCommit(...de)
    mockTrasCommit.push(armado)
    return armado
  })
  return { ...real, armarComandasTrasCommit }
})
jest.mock('@/services/inventory/inventoryPosting.service', () => {
  const real = jest.requireActual('@/services/inventory/inventoryPosting.service')
  const applySalePosting = jest.fn((...de: unknown[]) => {
    const aplicado = real.applySalePosting(...de)
    mockTrasCommit.push(aplicado)
    return aplicado
  })
  return { ...real, applySalePosting }
})
// La bitácora que se escribe sin esperarla no llega tarde a la limpieza; la que va dentro de una transacción es la real.
jest.mock('@/services/dashboard/activity-log.service', () => ({
  ...jest.requireActual('@/services/dashboard/activity-log.service'),
  logAction: jest.fn(async () => undefined),
}))

import { randomUUID } from 'node:crypto'
import cuid from 'cuid'
import express from 'express'
import request from 'supertest'
import type { OnlineOrderChargeStatus, Prisma } from '@prisma/client'
import { InventoryPostingSweeperJob } from '@/jobs/inventory-posting-sweeper.job'
import { KitchenTicketsReconciliationJob } from '@/jobs/kitchen-tickets-reconciliation.job'
import mobileRouter from '@/routes/mobile/onlineOrders.mobile.routes'
import tpvRouter from '@/routes/tpv/onlineOrders.tpv.routes'
import { applySalePosting } from '@/services/inventory/inventoryPosting.service'
import { armarComandasTrasCommit, authorKitchenTickets } from '@/services/kds/kitchenTicketAuthoring.service'
import { createKdsOrder } from '@/services/mobile/kds.mobile.service'
import { yaLlegoPagado } from '@/services/online-ordering/alLlegar/yaLlegoPagado.service'
import { llaveDeFolio, type AccionDeFolio } from '@/services/online-ordering/llavesDeAutorizacion'
import { notifyOrderEvent } from '@/services/online-ordering/notifications.service'
import { claimOnlineOrderPrint, comandasPorImprimirWhere } from '@/services/online-ordering/printClaim.service'
import { casTransitionInTx } from '@/services/online-ordering/transitions.service'
import { ORDER_LOCK_WAIT_BUDGET } from '@/services/shared/paymentShiftClaim'
import prisma from '@/utils/prismaClient'
import { withDeadlockRetry } from '@/utils/serializableRetry'
import { mundoYaLlego } from './alLlegar.mundo'

jest.setTimeout(120_000)

const HORA = 3_600_000
const hace = (horas: number) => new Date(Date.now() - horas * HORA)
/** El candado de la orden (`lockExistingOrderForPayment`): Postgres sólo guarda el principio de la consulta. */
const ORDEN = /WITH RECURSIVE input/

const cajas = express()
cajas.use(express.json())
cajas.use('/tpv/venues/:venueId/online-orders', tpvRouter)
cajas.use('/pos/venues/:venueId/online-orders', mobileRouter)
cajas.use((err: any, _req: any, res: any, _next: any) => res.status(err.statusCode ?? 500).json({ code: err.code, error: err.message }))

describe('hz:be9ff982:D1 · «Ya llegó» de un pedido ya pagado con tarjeta (integration, real DB)', () => {
  let otroVenueId = ''
  // Antes que la limpieza del mundo: la otra sucursal es de su misma organización. Sin su id no se borra nada.
  afterAll(async () => {
    if (!otroVenueId) return
    await prisma.staffVenue.deleteMany({ where: { venueId: otroVenueId } })
    await prisma.venue.deleteMany({ where: { id: otroVenueId } })
  })
  const m = mundoYaLlego({ clave: 'pagado', planSimulado: false, exento: true })
  let comercioId = ''
  let proveedorId = ''
  let gerenteSV = ''
  let soloCobraSV = ''
  let n = 0

  /** Un pedido pagado con tarjeta que espera su llegada, como lo deja el cobro: 2 × Flautas, $200, vigente una hora más. */
  const pagado = async (
    o: {
      cargo?: OnlineOrderChargeStatus
      /** Hace cuántas horas se pidió y se pagó. */
      hace?: number
      pedido?: Partial<Prisma.OnlineOrderUncheckedCreateWithoutOrderInput>
      cuenta?: Partial<Prisma.OrderUncheckedCreateInput>
    } = {},
  ) => {
    const { venueId } = m
    const cargo = o.cargo ?? 'CAPTURED'
    const cobrado = cargo === 'CAPTURED'
    const createdAt = hace(o.hace ?? 0)
    const pickupDeadlineAt = new Date(Date.now() + HORA)
    const orden = await prisma.order.create({
      data: {
        venueId,
        orderNumber: `L${String(++n).padStart(3, '0')}${cuid().slice(-4).toUpperCase()}`,
        source: 'WEB',
        type: 'PICKUP',
        subtotal: 200,
        taxAmount: 0,
        total: 200,
        status: cobrado ? 'COMPLETED' : 'PENDING',
        paymentStatus: cobrado ? 'PAID' : 'PENDING',
        paidAmount: cobrado ? 200 : 0,
        remainingBalance: cobrado ? 0 : 200,
        completedAt: cobrado ? createdAt : null,
        createdAt,
        ...o.cuenta,
        items: {
          create: {
            productId: m.productoP,
            productName: 'Flautas',
            quantity: 2,
            unitPrice: 100,
            taxAmount: 0,
            total: 200,
            createdAt,
            updatedAt: createdAt,
          },
        },
        onlineOrder: {
          create: {
            venueId,
            trackingToken: cuid(),
            acceptDeadlineAt: createdAt,
            paymentMode: 'CARD_ONLINE',
            requiresAcceptance: false,
            status: 'AWAITING_ARRIVAL',
            pickupDeadlineAt,
            createdAt,
            ...o.pedido,
          },
        },
      },
      select: { id: true, orderNumber: true, onlineOrder: { select: { id: true } } },
    })
    await prisma.onlineOrderCharge.create({
      data: {
        venueId,
        onlineOrderId: orden.onlineOrder!.id,
        ecommerceMerchantId: comercioId,
        idempotencyKey: cuid(),
        trackingToken: cuid(),
        customerPhone: '',
        request: {},
        requestHash: cuid(),
        checkoutExpiresAt: pickupDeadlineAt,
        platformFeeBps: 0,
        applicationFeeCents: 0,
        amount: 200,
        status: cargo,
        merchantSnapshot: {},
      },
    })
    return { orderId: orden.id, folio: orden.orderNumber }
  }

  const llega = (orderId: string, c: Partial<Parameters<typeof yaLlegoPagado>[0]> = {}) =>
    yaLlegoPagado({ venueId: m.venueId, orderId, staffId: m.cajeraA, ...c })
  /** Lo que corre tras el commit terminó. */
  const asentar = async () => {
    while (mockTrasCommit.length > 0) await Promise.allSettled(mockTrasCommit.splice(0))
  }
  /** El SERVIDOR muere justo después del siguiente commit: nada de lo de después corre. */
  const muereTrasElCommit = () => {
    jest.mocked(armarComandasTrasCommit).mockImplementationOnce(async () => undefined as never)
    jest.mocked(applySalePosting).mockImplementationOnce(async () => null)
  }
  const barridoDeInventario = () => new InventoryPostingSweeperJob({ now: () => new Date(Date.now() + HORA) }).runNow()
  const pedidoDe = (orderId: string) => prisma.onlineOrder.findUniqueOrThrow({ where: { orderId } })
  const cuentaDe = (orderId: string) => prisma.order.findUniqueOrThrow({ where: { id: orderId } })
  const vales = (orderId: string) =>
    prisma.inventoryPosting.findMany({ where: { venueId: m.venueId, sourceId: orderId }, select: { effectKind: true, status: true } })
  const comandas = (orderId: string) => prisma.kdsOrder.count({ where: { venueId: m.venueId, orderId } })
  const existencia = async () =>
    Number((await prisma.inventory.findFirstOrThrow({ where: { venueId: m.venueId, productId: m.productoP } })).currentStock)
  const llegadas = async (orderId: string) =>
    prisma.activityLog.findMany({
      where: { venueId: m.venueId, action: 'ONLINE_ORDER_ARRIVED', entityId: (await pedidoDe(orderId)).id },
      select: { entity: true, staffId: true, data: true },
    })
  const avisos = (orderId: string) =>
    jest
      .mocked(notifyOrderEvent)
      .mock.calls.filter(([id]) => id === orderId)
      .map(([, que]) => que)
  /** Todo lo que «Ya llegó» podría mover de ese pedido. */
  const foto = async (orderId: string) => ({
    pedido: await pedidoDe(orderId),
    cuenta: await cuentaDe(orderId),
    vales: await vales(orderId),
    comandas: await comandas(orderId),
    llegadas: await llegadas(orderId),
    avisos: avisos(orderId),
  })
  /** Contesta eso, y no se mueve nada. */
  const nadaCambia = async (orderId: string, esperado: Record<string, unknown>, c: Parameters<typeof llega>[1] = {}) => {
    const antes = await foto(orderId)
    expect(await llega(orderId, c)).toEqual(esperado)
    await asentar()
    expect(await foto(orderId)).toEqual(antes)
  }

  beforeAll(async () => {
    const codigo = `ITEST_YALLEGO_PAGADO_${m.RUN}`
    proveedorId = (await prisma.paymentProvider.create({ data: { code: codigo, name: codigo, type: 'PAYMENT_PROCESSOR' } })).id
    comercioId = (
      await prisma.ecommerceMerchant.create({
        data: {
          venueId: m.venueId,
          businessName: codigo,
          contactEmail: 'itest-yallego-pagado@example.test',
          publicKey: cuid(),
          secretKeyHash: cuid(),
          providerId: proveedorId,
          providerCredentials: {},
        },
      })
    ).id
    await prisma.product.update({ where: { id: m.productoP }, data: { trackInventory: true, inventoryMethod: 'QUANTITY' } })
    await prisma.inventory.create({ data: { venueId: m.venueId, productId: m.productoP, currentStock: 1000 } })
    const gerente = await prisma.staff.create({
      data: { email: `itest-yallego-pagado-gerente-${m.RUN}@test.com`, firstName: 'Gerente', lastName: 'ITEST', active: true },
    })
    m.staffIds.push(gerente.id)
    gerenteSV = (await prisma.staffVenue.create({ data: { venueId: m.venueId, staffId: gerente.id, role: 'MANAGER' } })).id
    soloCobraSV = (await prisma.staffVenue.findFirstOrThrow({ where: { venueId: m.venueId, staffId: m.soloCobra } })).id
    await prisma.venueSettings.create({ data: { venueId: m.venueId, managerPinOverrideEnabled: true } })
    // Otra sucursal de la misma organización, donde la cajera también trabaja.
    otroVenueId = (
      await prisma.venue.create({
        data: {
          name: 'ITEST ajena',
          slug: `itest-yallego-pagado-ajena-${m.RUN}`,
          organizationId: m.orgId!,
          timezone: 'America/Mexico_City',
        },
      })
    ).id
    await prisma.staffVenue.create({ data: { venueId: otroVenueId, staffId: m.cajeraA, role: 'CASHIER' } })
  })
  beforeEach(() => {
    mockTrasCommit.length = 0
  })
  afterEach(async () => {
    await asentar()
    // El vale que una prueba dejó sin aplicar no baja las existencias de la siguiente.
    await barridoDeInventario()
  })
  afterAll(async () => {
    if (!comercioId) return
    await prisma.ecommerceMerchant.deleteMany({ where: { id: comercioId } })
    await prisma.paymentProvider.deleteMany({ where: { id: proveedorId } })
  })

  describe('lo suelta', () => {
    it('OK: pasa a ACCEPTED con su hora, un vale SALE, la marca de cocina y su bitácora; el dinero no se toca', async () => {
      const { orderId, folio } = await pagado({ hace: 2 })
      const antes = await foto(orderId)
      const puntos = await prisma.loyaltyTransaction.count({ where: { customer: { venueId: m.venueId } } })
      muereTrasElCommit()
      expect(await llega(orderId)).toEqual({ outcome: 'OK', orderId, folio, pagado: true, estadoFolio: 'POR_ENTREGAR' })

      const pedido = await pedidoDe(orderId)
      expect(pedido).toMatchObject({ status: 'ACCEPTED', arrivedAt: expect.any(Date), acceptedAt: pedido.arrivedAt, completedAt: null })
      expect(pedido.estimatedReadyAt!.getTime()).toBeGreaterThan(pedido.arrivedAt!.getTime())
      expect(await vales(orderId)).toEqual([{ effectKind: 'SALE', status: 'PENDING' }])
      const cuenta = await cuentaDe(orderId)
      // De la cuenta sólo cambia la marca de cocina (y su hora y versión de escritura).
      const { updatedAt, version } = cuenta
      expect(cuenta).toEqual({ ...antes.cuenta, kitchenPendingAt: pedido.arrivedAt, updatedAt, version })
      expect(await prisma.payment.count({ where: { orderId } })).toBe(0) // el cobro ya estaba registrado: aquí no nace ninguno
      expect(await prisma.loyaltyTransaction.count({ where: { customer: { venueId: m.venueId } } })).toBe(puntos)
      expect(await llegadas(orderId)).toEqual([{ entity: 'OnlineOrder', staffId: m.cajeraA, data: { folio, orderId } }])
    })

    it('tras el commit las existencias bajan en seguida; si eso falla, el barrido las baja', async () => {
      const [enSeguida, falla] = [await pagado(), await pagado()]
      const alEmpezar = await existencia()
      await llega(enSeguida.orderId)
      await asentar()
      expect(await existencia()).toBe(alEmpezar - 2)
      expect(await vales(enSeguida.orderId)).toEqual([{ effectKind: 'SALE', status: 'APPLIED' }])

      jest.mocked(applySalePosting).mockRejectedValueOnce(new Error('la base se cayó'))
      expect((await llega(falla.orderId)).outcome).toBe('OK')
      await asentar()
      expect(await existencia()).toBe(alEmpezar - 2)
      await barridoDeInventario()
      expect(await existencia()).toBe(alEmpezar - 4)
    })

    it('el SERVIDOR muere justo después del commit: el barrido de cocina encuentra la marca y arma la comanda', async () => {
      const { orderId } = await pagado()
      muereTrasElCommit()
      await llega(orderId)
      expect(await comandas(orderId)).toBe(0)
      await new KitchenTicketsReconciliationJob({ now: () => new Date(Date.now() + 60_000) }).runNow()
      expect(await comandas(orderId)).toBe(1)
      expect((await cuentaDe(orderId)).kitchenPendingAt).toBeNull()
    })

    it('tras el commit arma la comanda una vez y avisa «aceptado» a la clienta', async () => {
      const { orderId } = await pagado()
      await llega(orderId)
      await asentar()
      expect([await comandas(orderId), avisos(orderId)]).toEqual([1, ['ACCEPTED']])
    })

    it('reabierta desde «Editar» del panel: la cuenta vuelve a COMPLETED, con su marca, y sale la comanda', async () => {
      const { orderId } = await pagado({ cuenta: { status: 'CONFIRMED' } })
      expect((await llega(orderId)).outcome).toBe('OK')
      await asentar()
      expect((await cuentaDe(orderId)).status).toBe('COMPLETED')
      expect(await comandas(orderId)).toBe(1)
    })

    it('pagado hace 13 h: la pantalla de cocina recibe sus renglones', async () => {
      const { orderId } = await pagado({ hace: 13 })
      await llega(orderId)
      await asentar()
      const { items } = await prisma.kdsOrder.findFirstOrThrow({ where: { orderId }, include: { items: true } })
      expect(items.map(i => [i.productName, i.quantity])).toEqual([['Flautas', 2]])
    })

    it('pagado hace 13 h, y hace 3 días: su papel se admite y sale en la lista de la caja, que cuenta desde que llegó', async () => {
      const enLaLista = async () =>
        (await prisma.onlineOrder.findMany({ where: comandasPorImprimirWhere(m.venueId, new Date()), select: { orderId: true } })).map(
          x => x.orderId,
        )
      const [trece, tresDias, viejo] = [await pagado({ hace: 13 }), await pagado({ hace: 72 }), await pagado({ hace: 72 })]
      await llega(trece.orderId)
      await llega(tresDias.orderId)
      // Llegó hace más de 48 h: como hoy, ya no se lista.
      await prisma.onlineOrder.update({ where: { orderId: viejo.orderId }, data: { status: 'ACCEPTED', arrivedAt: hace(49) } })
      expect(await enLaLista()).toEqual(expect.arrayContaining([trece.orderId, tresDias.orderId]))
      expect(await enLaLista()).not.toContain(viejo.orderId)
      expect(await claimOnlineOrderPrint(m.venueId, trece.orderId, 'caja-itest')).toEqual({ claimed: true })
      expect(await enLaLista()).not.toContain(trece.orderId)
      expect(await claimOnlineOrderPrint(m.venueId, tresDias.orderId, 'caja-itest')).toEqual({ claimed: true })
    })

    it('un cierre de antes de que llegara no le quita su comanda', async () => {
      const { orderId } = await pagado({ hace: 5, pedido: { status: 'ACCEPTED', arrivedAt: hace(1), expiredAt: hace(4) } })
      await prisma.order.update({ where: { id: orderId }, data: { kitchenPendingAt: hace(1) } })
      await authorKitchenTickets({ venueId: m.venueId, orderId, trigger: 'SWEEP' })
      expect(await comandas(orderId)).toBe(1)
    })
  })

  describe('una sola vez', () => {
    it('repetido sin PIN: YA_LLEGO con el estado de hoy; ni otro vale, ni otra comanda, ni otro aviso', async () => {
      const { orderId, folio } = await pagado()
      await llega(orderId)
      await asentar()
      await nadaCambia(orderId, { outcome: 'YA_LLEGO', orderId, folio, pagado: true, estadoFolio: 'POR_ENTREGAR' })
      expect([(await vales(orderId)).length, await comandas(orderId)]).toEqual([1, 1])
    })

    it('dos a la vez: uno OK y otro YA_LLEGO, con un solo vale', async () => {
      const { orderId } = await pagado()
      const r = await Promise.all([llega(orderId), llega(orderId, { staffId: m.cajeraB })])
      expect(r.map(x => x.outcome).sort()).toEqual(['OK', 'YA_LLEGO'])
      await asentar()
      expect([(await vales(orderId)).length, await comandas(orderId), (await llegadas(orderId)).length]).toEqual([1, 1, 1])
    })

    it('dos a la vez, el segundo formado detrás del primero: YA_LLEGO', async () => {
      const { orderId } = await pagado()
      const [a, b] = await m.cruce(
        () => llega(orderId),
        () => llega(orderId, { staffId: m.cajeraB }),
        ORDEN,
      )
      expect([a.outcome, b.outcome]).toEqual(['OK', 'YA_LLEGO'])
      await asentar()
      expect((await vales(orderId)).length).toBe(1)
    })

    it.each([
      ['listo', { status: 'READY', readyAt: new Date() }, 'POR_ENTREGAR'],
      ['entregado', { status: 'COMPLETED', completedAt: new Date() }, 'ENTREGADO'],
      ['devolviéndose', { refundRequestedAt: new Date() }, 'CANCELADO'],
      ['devuelto', { status: 'COMPLETED', completedAt: new Date(), refundRequestedAt: new Date(), refundedAt: new Date() }, 'CANCELADO'],
    ] as const)('después de llegar, ya %s: YA_LLEGO con su estado de hoy', async (_caso, data, estadoFolio) => {
      const { orderId, folio } = await pagado()
      await llega(orderId)
      await asentar()
      await prisma.onlineOrder.update({ where: { orderId }, data })
      await nadaCambia(orderId, { outcome: 'YA_LLEGO', orderId, folio, pagado: true, estadoFolio })
    })
  })

  describe('no lo suelta, y nada cambia', () => {
    it('vencido (también en el instante exacto de su plazo): VENCIDO_PAGADO', async () => {
      const { orderId, folio } = await pagado({ pedido: { pickupDeadlineAt: hace(0.01) } })
      await nadaCambia(orderId, { outcome: 'VENCIDO_PAGADO', orderId, folio, pagado: true })
      const plazo = new Date(Date.now() + HORA)
      const justo = await pagado({ pedido: { pickupDeadlineAt: plazo } })
      await nadaCambia(
        justo.orderId,
        { outcome: 'VENCIDO_PAGADO', orderId: justo.orderId, folio: justo.folio, pagado: true },
        { now: plazo },
      )
      expect((await llega(justo.orderId, { now: new Date(plazo.getTime() - 1) })).outcome).toBe('OK')
    })

    it.each([
      ['reservada', { refundRequestedAt: new Date() }],
      ['reservada y ya vencido', { refundRequestedAt: new Date(), pickupDeadlineAt: hace(1) }],
      ['hecha', { status: 'COMPLETED', completedAt: new Date(), refundRequestedAt: new Date(), refundedAt: new Date() }],
    ] as const)('con la devolución %s: CANCELADO', async (_caso, pedido) => {
      const { orderId, folio } = await pagado({ pedido })
      await nadaCambia(orderId, { outcome: 'CANCELADO', orderId, folio })
    })

    it('el banco todavía confirma (CAPTURING, sin Payment): CONFIRMANDO_PAGO', async () => {
      const { orderId, folio } = await pagado({ cargo: 'CAPTURING' })
      await nadaCambia(orderId, { outcome: 'CONFIRMANDO_PAGO', orderId, folio, pagado: false })
    })

    it('el cobro falló y el pedido se rechazó: CANCELADO', async () => {
      const { orderId, folio } = await pagado({
        cargo: 'CAPTURE_FAILED',
        cuenta: { status: 'CANCELLED' },
        pedido: { status: 'REJECTED', rejectedAt: new Date() },
      })
      await nadaCambia(orderId, { outcome: 'CANCELADO', orderId, folio })
    })

    it('«Ya se entregó» desde el panel, sin llegada: YA_LLEGO, entregado', async () => {
      const { orderId, folio } = await pagado({
        pedido: { status: 'COMPLETED', completedAt: new Date(), pickupDeadlineAt: hace(3), noArrivalAt: hace(3) },
      })
      await nadaCambia(orderId, { outcome: 'YA_LLEGO', orderId, folio, pagado: true, estadoFolio: 'ENTREGADO' })
    })

    it('la cuenta ya no está pagada completa: 409 con qué hacer, nunca OK; toda devuelta, CANCELADO', async () => {
      const debe = await pagado({ cuenta: { status: 'CONFIRMED', paymentStatus: 'PARTIAL', total: 250, remainingBalance: 50 } })
      const antes = await foto(debe.orderId)
      await expect(llega(debe.orderId)).rejects.toMatchObject({ statusCode: 409, code: 'PAYMENT_REQUIRED' })
      expect(await foto(debe.orderId)).toEqual(antes)
      const devuelta = await pagado({ cuenta: { paymentStatus: 'REFUNDED' } })
      await nadaCambia(devuelta.orderId, { outcome: 'CANCELADO', orderId: devuelta.orderId, folio: devuelta.folio })
    })

    it('uno para la salida de una clase usa el mismo estado y no es de aquí: 404, y la transición tampoco lo mueve', async () => {
      const { orderId } = await pagado({ pedido: { salidaDeReservaId: 'reserva-itest', paymentMode: 'PAY_AT_PICKUP' } })
      const antes = await foto(orderId)
      await expect(llega(orderId)).rejects.toMatchObject({ statusCode: 404, code: 'ORDER_NOT_FOUND' })
      const r = await withDeadlockRetry(
        tx => casTransitionInTx(tx, { kind: 'ARRIVE', venueId: m.venueId, orderId, onlineData: now => ({ arrivedAt: now }) }),
        { etiqueta: 'itest', ...ORDER_LOCK_WAIT_BUDGET },
      )
      expect(r).toMatchObject({ r: 'STALE', status: 'AWAITING_ARRIVAL' })
      expect(await foto(orderId)).toEqual(antes)
    })

    it('de otra sucursal, o que no existe: 404', async () => {
      const { orderId } = await pagado()
      const antes = await foto(orderId)
      await expect(llega(orderId, { venueId: otroVenueId })).rejects.toMatchObject({ statusCode: 404, code: 'ORDER_NOT_FOUND' })
      await expect(llega(cuid())).rejects.toMatchObject({ statusCode: 404, code: 'ORDER_NOT_FOUND' })
      expect(await foto(orderId)).toEqual(antes)
    })

    it('un guardado sin pagar sigue por su ruta de hoy, y su folio no entra por ésta', async () => {
      const g = await m.guardado()
      const r = await m.convertir(g.id)
      expect(r).toMatchObject({ outcome: 'OK', pagado: false, estadoFolio: 'POR_PAGAR' })
      await expect(llega(r.orderId!)).rejects.toMatchObject({ statusCode: 404, code: 'ORDER_NOT_FOUND' })
      expect((await pedidoDe(r.orderId!)).status).toBe('PENDING_ACCEPTANCE')
    })
  })

  it.each([
    ['que espera', {}],
    ['«Ya se entregó» sin llegada', { status: 'COMPLETED', completedAt: new Date(), pickupDeadlineAt: hace(3), noArrivalAt: hace(3) }],
  ] as const)('ninguna vía (pantalla, papel, POS viejo) arma la comanda de uno %s', async (_caso, pedido) => {
    const { orderId, folio } = await pagado({ pedido })
    // Aunque alguien le haya puesto la marca.
    await prisma.order.update({ where: { id: orderId }, data: { kitchenPendingAt: hace(0.01) } })
    await authorKitchenTickets({ venueId: m.venueId, orderId, trigger: 'SWEEP' })
    await createKdsOrder(m.venueId, { orderNumber: folio, orderId, items: [{ productName: 'Flautas', quantity: 2 }] } as never)
    expect(await comandas(orderId)).toBe(0)
    expect(await claimOnlineOrderPrint(m.venueId, orderId, 'caja-itest')).toEqual({ claimed: false })
    expect(await prisma.onlineOrder.count({ where: { ...comandasPorImprimirWhere(m.venueId, new Date()), orderId } })).toBe(0)
  })

  describe('por las rutas de la TPV y del POS', () => {
    const post = (app: 'tpv' | 'pos', ruta: string, staffId: string, body: object = {}, venueId = m.venueId) =>
      request(cajas)
        .post(`/${app}/venues/${venueId}/online-orders/${ruta}`)
        .set('x-test-staff', staffId)
        .set('x-test-venue', venueId)
        .send(body)
    /** Un PIN que el gerente ya tecleó para quien sólo cobra, atado a esa acción de ese pedido. */
    const pin = async (accion: AccionDeFolio, orderId: string) => {
      const token = randomUUID()
      await prisma.permissionOverride.create({
        data: {
          venueId: m.venueId,
          token,
          permission: 'orders:update',
          authorizedById: gerenteSV,
          requestedById: soloCobraSV,
          operationKey: llaveDeFolio(accion, orderId),
          expiresAt: new Date(Date.now() + HORA),
        },
      })
      return token
    }
    const gastado = async (token: string) => (await prisma.permissionOverride.findUniqueOrThrow({ where: { token } })).consumedAt != null

    it.each(['tpv', 'pos'] as const)('%s: con el permiso lo suelta; sin él ni PIN, 403 y nada cambia', async app => {
      const { orderId, folio } = await pagado()
      const antes = await foto(orderId)
      expect((await post(app, `${orderId}/ya-llego`, m.soloCobra)).status).toBe(403)
      expect(await foto(orderId)).toEqual(antes)
      const r = await post(app, `${orderId}/ya-llego`, m.cajeraA)
      expect([r.status, r.body]).toEqual([
        200,
        { success: true, data: { outcome: 'OK', orderId, folio, pagado: true, estadoFolio: 'POR_ENTREGAR' } },
      ])
    })

    it.each(['tpv', 'pos'] as const)('%s: con el PIN de un gerente, una vez; el mismo PIN otra vez, YA_LLEGO', async app => {
      const { orderId, folio } = await pagado()
      const autorizacion = await pin('ya-llego', orderId)
      const primera = await post(app, `${orderId}/ya-llego`, m.soloCobra, { autorizacion })
      expect([primera.status, primera.body.data?.outcome]).toEqual([200, 'OK'])
      expect(await gastado(autorizacion)).toBe(true)
      expect(await llegadas(orderId)).toEqual([
        { entity: 'OnlineOrder', staffId: m.soloCobra, data: { folio, orderId, autorizadoPor: gerenteSV } },
      ])
      await asentar()
      const antes = await foto(orderId)
      const otra = await post(app, `${orderId}/ya-llego`, m.soloCobra, { autorizacion })
      expect([otra.status, otra.body.data]).toEqual([
        200,
        { outcome: 'YA_LLEGO', orderId, folio, pagado: true, estadoFolio: 'POR_ENTREGAR' },
      ])
      await asentar()
      expect(await foto(orderId)).toEqual(antes)
    })

    it('el PIN de «Entregado» no sirve, y el que no soltó nada no se gasta', async () => {
      const { orderId } = await pagado({ pedido: { pickupDeadlineAt: hace(1) } })
      const deEntregar = await pin('entregado', orderId)
      const mal = await post('tpv', `${orderId}/ya-llego`, m.soloCobra, { autorizacion: deEntregar })
      expect([mal.status, mal.body.code]).toEqual([403, 'AUTORIZACION_NO_SIRVE'])
      const autorizacion = await pin('ya-llego', orderId)
      const vencido = await post('tpv', `${orderId}/ya-llego`, m.soloCobra, { autorizacion })
      expect([vencido.status, vencido.body.data?.outcome]).toEqual([200, 'VENCIDO_PAGADO'])
      expect([await gastado(deEntregar), await gastado(autorizacion)]).toEqual([false, false])
    })

    it('de otra sucursal, 404', async () => {
      const { orderId } = await pagado()
      const r = await post('pos', `${orderId}/ya-llego`, m.cajeraA, {}, otroVenueId)
      expect([r.status, r.body.code]).toEqual([404, 'ORDER_NOT_FOUND'])
    })
  })
})
