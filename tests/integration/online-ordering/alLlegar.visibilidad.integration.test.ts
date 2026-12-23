/**
 * Integración (base REAL desechable) — hz:be9ff982:D1, «La regla central»: un pedido pagado con tarjeta que se prepara AL LLEGAR es venta
 * desde el pago y no existe para quien prepara, reimprime o cuenta existencias hasta «Ya llegó». Los tres gemelos de `visibilidad.ts` contra
 * las mismas filas, los lectores operativos, el conteo, el autor de comandas y el dinero sobre una cancelada. Nadie crea todavía estos
 * pedidos: aquí se siembran. El de salida (hz:a5bfc2b4:D1) comparte el estado y va en cada caso: no se esconde.
 */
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
jest.mock('@/services/dashboard/activity-log.service', () => ({
  ...jest.requireActual('@/services/dashboard/activity-log.service'),
  logAction: jest.fn(async () => undefined),
}))
// El alcance del MCP (permisos y plan) no es lo que se prueba; el filtro por negocio es el de siempre.
jest.mock('@/mcp/guard', () => ({
  createGuard: () => ({
    venueFilter: (v: string) => ({ venueId: { in: [v] } }),
    requirePermission: jest.fn(),
    tienePermiso: (permiso: string) => permiso === 'orders:read',
  }),
}))

import { Prisma, type OnlineOrderChargeStatus } from '@prisma/client'
import cuid from 'cuid'
import type { McpScope } from '@/mcp/scope'
import { registerOrderTools } from '@/mcp/tools/orders'
import { registerOverviewTools } from '@/mcp/tools/overview'
import assistant from '@/services/dashboard/assistant.dashboard.service'
import { listOpenOrdersBrief } from '@/services/dashboard/openOrders.service'
import { SharedQueryService } from '@/services/dashboard/shared-query.service'
import { getOrder } from '@/services/mobile/order.mobile.service'
import { loDeDespuesDelInsumo, loDeDespuesDelProducto } from '@/services/mobile/stockCountBase'
import {
  NO_ESPERA_LLEGADA,
  NO_RETENIDA_HASTA_LLEGADA,
  comandaRetenida,
  esperaLlegada,
  retenidaHastaLlegada,
  sqlNoEsperaLlegada,
} from '@/services/online-ordering/alLlegar/visibilidad'
import { reabrirSiRecibeDinero } from '@/services/shared/cuentaCancelada'
import prisma from '@/utils/prismaClient'
import { mundoYaLlego } from './alLlegar.mundo'

jest.setTimeout(120_000)

/** Un día fijo: las horas del conteo se siembran a mano. */
const H = (hhmm: string) => new Date(`2026-12-15T${hhmm}:00.000Z`)
const PLAZO = H('23:00')
const SALIDA = 'reserva-itest'
type Pedido = Omit<Prisma.OnlineOrderUncheckedCreateWithoutOrderInput, 'venueId' | 'trackingToken' | 'acceptDeadlineAt' | 'paymentMode'>
type Cuenta = Partial<Prisma.OrderUncheckedCreateInput>
const PAGADA: Cuenta = { status: 'COMPLETED', paymentStatus: 'PAID', remainingBalance: 0 }

describe('hz:be9ff982:D1 · quién ve un pedido pagado que se prepara al llegar (integration, real DB)', () => {
  const m = mundoYaLlego({ clave: 'visibilidad', planSimulado: false })

  /** Una cuenta de $100 con un renglón; `pedido` nulo es una venta normal. Con `cargo`, su cargo con tarjeta en ese estado. */
  const sembrar = async (pedido: Pedido | null, cuenta: Cuenta = {}, cargo?: OnlineOrderChargeStatus) => {
    const o = await prisma.order.create({
      data: {
        venueId: m.venueId,
        orderNumber: `V${cuid().slice(-8)}`,
        source: pedido ? 'WEB' : 'TPV',
        subtotal: 100,
        taxAmount: 0,
        total: 100,
        remainingBalance: 100,
        ...cuenta,
        items: { create: { productId: m.productoP, productName: 'Flautas', quantity: 1, unitPrice: 100, taxAmount: 0, total: 100 } },
        ...(pedido && {
          onlineOrder: {
            create: {
              venueId: m.venueId,
              trackingToken: cuid(),
              acceptDeadlineAt: H('08:15'),
              paymentMode: pedido.pickupDeadlineAt ? 'CARD_ONLINE' : 'PAY_AT_PICKUP',
              requiresAcceptance: false,
              ...pedido,
            },
          },
        }),
      },
      select: { id: true, items: { select: { id: true } }, onlineOrder: { select: { id: true } } },
    })
    if (cargo) {
      await prisma.onlineOrderCharge.create({
        data: {
          venueId: m.venueId,
          onlineOrderId: o.onlineOrder!.id,
          ecommerceMerchantId: comercioId,
          idempotencyKey: cuid(),
          trackingToken: cuid(),
          customerPhone: '+525555000000',
          request: {},
          requestHash: cuid(),
          checkoutExpiresAt: H('09:00'),
          platformFeeBps: 0,
          applicationFeeCents: 0,
          amount: 100,
          status: cargo,
          merchantSnapshot: {},
        },
      })
    }
    return { orderId: o.id, itemId: o.items[0].id }
  }
  let comercioId = ''
  let proveedorId = ''

  beforeAll(async () => {
    const codigo = `ITEST_VIS_${m.RUN}`
    proveedorId = (await prisma.paymentProvider.create({ data: { code: codigo, name: codigo, type: 'PAYMENT_PROCESSOR' } })).id
    comercioId = (
      await prisma.ecommerceMerchant.create({
        data: {
          venueId: m.venueId,
          businessName: codigo,
          contactEmail: 'itest-visibilidad@example.test',
          publicKey: cuid(),
          secretKeyHash: cuid(),
          providerId: proveedorId,
          providerCredentials: {},
        },
      })
    ).id
  })
  afterAll(async () => {
    if (!comercioId) return
    await prisma.onlineOrderCharge.deleteMany({ where: { ecommerceMerchantId: comercioId } })
    await prisma.ecommerceMerchant.deleteMany({ where: { id: comercioId } })
    await prisma.paymentProvider.deleteMany({ where: { id: proveedorId } })
  })

  const EN_ESPERA: Pedido = { status: 'AWAITING_ARRIVAL', pickupDeadlineAt: PLAZO }
  /** [caso, pedido, cuenta, espera la llegada, se le esconde a una caja vieja, se retiene su comanda, cargo] */
  const CASOS: Array<[string, Pedido | null, Cuenta, boolean, boolean, boolean, OnlineOrderChargeStatus?]> = [
    ['CAPTURING: el banco todavía confirma', EN_ESPERA, {}, true, true, true, 'CAPTURING'],
    ['CAPTURED: pagado, no llega', EN_ESPERA, PAGADA, true, true, true, 'CAPTURED'],
    ['llegó', { status: 'ACCEPTED', pickupDeadlineAt: PLAZO, arrivedAt: H('10:00') }, PAGADA, false, false, false, 'CAPTURED'],
    [
      'devuelto sin llegada',
      { status: 'COMPLETED', pickupDeadlineAt: PLAZO, refundedAt: H('10:00') },
      { ...PAGADA, paymentStatus: 'REFUNDED' },
      false,
      true,
      true,
      'CAPTURED',
    ],
    ['«Ya se entregó» sin llegada', { status: 'COMPLETED', pickupDeadlineAt: PLAZO }, PAGADA, false, true, true, 'CAPTURED'],
    ['de salida, en espera', { status: 'AWAITING_ARRIVAL', salidaDeReservaId: SALIDA }, PAGADA, false, false, true],
    [
      'de salida, en espera, aunque trajera plazo',
      { status: 'AWAITING_ARRIVAL', salidaDeReservaId: SALIDA, pickupDeadlineAt: PLAZO },
      PAGADA,
      false,
      false,
      true,
    ],
    ['de salida, ya soltada', { status: 'ACCEPTED', salidaDeReservaId: SALIDA, arrivedAt: H('10:00') }, PAGADA, false, false, false],
    ['venta normal', null, {}, false, false, false],
    ['folio «pagar en caja»', { status: 'PENDING_ACCEPTANCE' }, {}, false, false, false],
  ]

  it('🔴 la tabla de la regla: Prisma, SQL y memoria contestan lo mismo sobre las mismas filas', async () => {
    const ids = await Promise.all(CASOS.map(([, pedido, cuenta, , , , cargo]) => sembrar(pedido, cuenta, cargo).then(s => s.orderId)))
    const id = { in: ids }
    const filas = await prisma.order.findMany({ where: { id }, select: { id: true, onlineOrder: true }, take: ids.length })
    const enPrisma = async (regla: Prisma.OrderWhereInput) =>
      new Set((await prisma.order.findMany({ where: { id, ...regla }, select: { id: true }, take: ids.length })).map(o => o.id))
    const visibles = await enPrisma(NO_ESPERA_LLEGADA)
    const sinRetener = await enPrisma(NO_RETENIDA_HASTA_LLEGADA)
    const porAlias = await prisma.$queryRaw<Array<{ id: string }>>`
      SELECT o.id FROM "Order" o WHERE o.id = ANY(${ids}) AND ${sqlNoEsperaLlegada('o.id')}`
    const porTabla = await prisma.$queryRaw<Array<{ id: string }>>`
      SELECT "Order".id FROM "Order" WHERE "Order".id = ANY(${ids}) AND ${sqlNoEsperaLlegada('"Order".id')}`

    const medido = CASOS.map(([caso], i) => {
      const oo = filas.find(f => f.id === ids[i])!.onlineOrder
      return {
        caso,
        espera: [esperaLlegada(oo), !visibles.has(ids[i]), !porAlias.some(f => f.id === ids[i]), !porTabla.some(f => f.id === ids[i])],
        escondida: [retenidaHastaLlegada(oo), !sinRetener.has(ids[i])],
        comanda: comandaRetenida(oo),
      }
    })
    expect(medido).toEqual(
      CASOS.map(([caso, , , espera, escondida, comanda]) => ({
        caso,
        espera: [espera, espera, espera, espera],
        escondida: [escondida, escondida],
        comanda,
      })),
    )
  })

  it('🔴 con el cargo CAPTURING: open_orders, el resumen del MCP, getPendingOrders y ordenesPendientes no la cuentan ni suman su deuda', async () => {
    const tools = new Map<string, (a: Record<string, unknown>) => Promise<{ content: Array<{ text: string }> }>>()
    const server = { tool: (...a: unknown[]) => tools.set(a[0] as string, a[a.length - 1] as never) } as never
    const scope = { staffId: 's1', activeOrg: 'o1', allowedVenueIds: [m.venueId], perVenueAccess: new Map() } as McpScope
    registerOrderTools(server, scope)
    registerOverviewTools(server, scope)
    const tool = async (nombre: string, args: object = {}) =>
      JSON.parse((await tools.get(nombre)!({ venueId: m.venueId, ...args })).content[0].text)
    const abiertas = async () => {
      const lista = await tool('open_orders', { limit: 50 })
      return {
        lista: [lista.count, lista.outstanding.openOrders, lista.outstanding.totalOwed],
        resumen: (await tool('today_overview')).openTabs,
        soporte: (await listOpenOrdersBrief(m.venueId, new Date(0), 50)).total,
        asistente: (await SharedQueryService.getPendingOrders(m.venueId)).total,
        alertas: (await (assistant as any).getAlertsData(m.venueId)).ordenesPendientes,
      }
    }
    const antes = await abiertas()
    await sembrar(EN_ESPERA, { status: 'PENDING' }, 'CAPTURING')
    expect(await abiertas()).toEqual(antes)

    // Una cuenta de mesa, un folio por pagar y uno de salida que todavía debe salen igual que hoy.
    await sembrar(null, { status: 'PREPARING', paymentStatus: 'PARTIAL', remainingBalance: 40 })
    await sembrar({ status: 'PENDING_ACCEPTANCE' }, { remainingBalance: 30 })
    await sembrar({ status: 'AWAITING_ARRIVAL', salidaDeReservaId: SALIDA }, { paymentStatus: 'PARTIAL', remainingBalance: 20 })
    expect(await abiertas()).toEqual({
      lista: [antes.lista[0] + 3, antes.lista[1] + 3, antes.lista[2] + 90],
      resumen: { count: antes.resumen.count + 3, owed: antes.resumen.owed + 90 },
      soporte: antes.soporte + 3,
      asistente: antes.asistente + 3,
      alertas: antes.alertas + 3,
    })
  })

  it('🔴 el detalle del POS lo dice en `retenidaHastaLlegada` hasta «Ya llegó», y su nota sólo mientras de verdad espera', async () => {
    const AVISO = 'Pagado: se prepara cuando llegue'
    const detalle = async (orderId: string) => {
      const o = await getOrder(m.venueId, orderId)
      return [o.retenidaHastaLlegada, o.items[0].notes]
    }
    const { orderId } = await sembrar(EN_ESPERA, PAGADA, 'CAPTURED')
    expect(await detalle(orderId)).toEqual([true, AVISO])
    // En la base la nota se queda como estaba.
    expect(await prisma.orderItem.findFirst({ where: { orderId }, select: { notes: true } })).toEqual({ notes: null })
    const mover = (data: Prisma.OnlineOrderUpdateInput) => prisma.onlineOrder.update({ where: { orderId }, data })
    await mover({ status: 'COMPLETED' }) // «Ya se entregó» sin llegada: no se le ofrece la comanda, y ya no se va a preparar
    expect(await detalle(orderId)).toEqual([true, null])
    await mover({ status: 'ACCEPTED', arrivedAt: new Date() })
    expect(await detalle(orderId)).toEqual([undefined, null])
  })

  it('🔴 el autor de comandas no arma nada de un AWAITING_ARRIVAL de tarjeta aunque alguien haya puesto kitchenPendingAt', async () => {
    const marcada = { ...PAGADA, kitchenPendingAt: new Date() }
    const { orderId } = await sembrar(EN_ESPERA, marcada, 'CAPTURED')
    const deSalida = (await sembrar({ status: 'AWAITING_ARRIVAL', salidaDeReservaId: SALIDA }, marcada)).orderId
    expect([await m.comandas(orderId), await m.comandas(deSalida)]).toEqual([0, 0])
    expect(await prisma.order.count({ where: { id: { in: [orderId, deSalida] }, kitchenPendingAt: { not: null } } })).toBe(0)
    // Al llegar sí se arma.
    await prisma.onlineOrder.update({ where: { orderId }, data: { status: 'ACCEPTED', arrivedAt: new Date() } })
    await prisma.order.update({ where: { id: orderId }, data: { kitchenPendingAt: new Date() } })
    expect(await m.comandas(orderId)).toBe(1)
  })

  it('🔴 reabrirSiRecibeDinero no pasa a ACCEPTED un AWAITING_ARRIVAL de tarjeta', async () => {
    const recibe = async (pedido: Pedido) => {
      const { orderId } = await sembrar(pedido, { status: 'CANCELLED' })
      await prisma.$transaction(tx =>
        reabrirSiRecibeDinero(tx, {
          venueId: m.venueId,
          orderId,
          status: 'CANCELLED',
          originSystem: 'AVOQADO',
          cobrado: 100,
          cubreComoCancelada: true,
          canal: 'itest:visibilidad',
          staffId: m.cajeraA,
        }),
      )
      return (await prisma.onlineOrder.findUniqueOrThrow({ where: { orderId } })).status
    }
    expect(await recibe(EN_ESPERA)).toBe('AWAITING_ARRIVAL')
    expect(await recibe({ status: 'AWAITING_ARRIVAL', salidaDeReservaId: SALIDA })).toBe('AWAITING_ARRIVAL')
    expect(await recibe({ status: 'PENDING_ACCEPTANCE' })).toBe('ACCEPTED') // el folio por pagar, como hoy
  })

  describe('el conteo de inventario: la mercancía sale al llegar, no al pagar', () => {
    let inventarioId = ''
    let insumoId = ''
    beforeAll(async () => {
      inventarioId = (await prisma.inventory.create({ data: { venueId: m.venueId, productId: m.productoP, currentStock: 98 } })).id
      insumoId = (
        await prisma.rawMaterial.create({
          data: {
            venueId: m.venueId,
            name: 'Maíz ITEST',
            sku: cuid(),
            category: 'OTHER',
            unit: 'PIECE',
            unitType: 'COUNT',
            currentStock: 98,
            minimumStock: 0,
            reorderPoint: 0,
            costPerUnit: 1,
            avgCostPerUnit: 1,
          },
        })
      ).id
    })
    const sinMovimientos = async () => {
      if (inventarioId) await prisma.inventoryMovement.deleteMany({ where: { inventoryId: inventarioId } })
      if (insumoId) await prisma.rawMaterialMovement.deleteMany({ where: { rawMaterialId: insumoId } })
    }
    afterEach(sinMovimientos)
    afterAll(async () => {
      await sinMovimientos()
      if (insumoId) await prisma.rawMaterial.deleteMany({ where: { id: insumoId } })
      if (inventarioId) await prisma.inventory.deleteMany({ where: { id: inventarioId } })
    })

    /** Pide y paga a las 8:00; el vale nace y descuenta 2 a `sale`. Devuelve lo que un conteo de las 9:00 ve como DESPUÉS. */
    const contadoALas9 = async (pedido: Pedido | null, sale: { vale: string; movimiento: string }) => {
      const { orderId, itemId } = await sembrar(pedido, { ...PAGADA, createdAt: H('08:00') }, pedido ? 'CAPTURED' : undefined)
      await prisma.orderItem.update({ where: { id: itemId }, data: { createdAt: H('08:00') } })
      await prisma.payment.create({
        data: {
          venueId: m.venueId,
          orderId,
          amount: 100,
          method: 'CREDIT_CARD',
          status: 'COMPLETED',
          feePercentage: 0,
          feeAmount: 0,
          netAmount: 100,
          createdAt: H('08:00'),
        },
      })
      const { lines } = await prisma.inventoryPosting.create({
        data: {
          venueId: m.venueId,
          sourceKind: 'ORDER',
          sourceId: orderId,
          effectKind: 'SALE',
          orderId,
          status: 'APPLIED',
          createdAt: H(sale.vale),
          lines: { create: { effectKey: itemId, orderItemId: itemId, productId: m.productoP, expectedQuantityBase: 2 } },
        },
        select: { lines: { select: { id: true } } },
      })
      const movimiento = { quantity: -2, previousStock: 100, newStock: 98, postingLineId: lines[0].id, createdAt: H(sale.movimiento) }
      await prisma.inventoryMovement.create({ data: { inventoryId: inventarioId, type: 'SALE', ...movimiento } })
      await prisma.rawMaterialMovement.create({
        data: { venueId: m.venueId, rawMaterialId: insumoId, type: 'USAGE', unit: 'PIECE', ...movimiento },
      })
      const producto = await loDeDespuesDelProducto(prisma, inventarioId, H('09:00'))
      const insumo = await loDeDespuesDelInsumo(prisma, m.venueId, insumoId, H('09:00'))
      return [Number(producto.despues), Number(insumo.despues)]
    }
    const LLEGO_A_LAS_10: Pedido = { status: 'ACCEPTED', pickupDeadlineAt: PLAZO, arrivedAt: H('10:00') }
    const A_LAS_10 = { vale: '10:00', movimiento: '10:01' }

    it('🔴 paga 8:00, cuentan 9:00, «Ya llegó» 10:00: el descuento cuenta como DESPUÉS, en el producto y en el insumo', async () => {
      expect(await contadoALas9(LLEGO_A_LAS_10, A_LAS_10)).toEqual([-2, -2])
    })

    it('🔴 llegó 8:30 y cuentan 9:00: ANTES, aunque el vale se haya escrito tarde', async () => {
      const tarde = { vale: '09:20', movimiento: '09:21' }
      expect(await contadoALas9({ ...LLEGO_A_LAS_10, arrivedAt: H('08:30') }, tarde)).toEqual([0, 0])
    })

    it('de salida, «Ya se entregó» sin llegada y una venta normal: como hoy, desde el pago (ANTES)', async () => {
      expect(await contadoALas9({ ...LLEGO_A_LAS_10, salidaDeReservaId: SALIDA }, A_LAS_10)).toEqual([0, 0])
      await sinMovimientos()
      expect(await contadoALas9({ status: 'COMPLETED', pickupDeadlineAt: PLAZO }, A_LAS_10)).toEqual([0, 0])
      await sinMovimientos()
      expect(await contadoALas9(null, A_LAS_10)).toEqual([0, 0])
    })
  })
})
