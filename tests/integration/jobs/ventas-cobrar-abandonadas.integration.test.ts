/**
 * hz:e82938e1:D36 · la limpieza de ventas de Cobrar abandonadas contra Postgres REAL (decisión del founder «A con ensayo»).
 *
 * Una venta de Cobrar que cumple TODO (TPV, para llevar, sin mesa, pendiente, con productos, sin cliente o con la marca «se cobra
 * ahora», sin cobros ni solicitudes del POS, quieta hace más de 24 h) se ANULA con su bitácora; con cliente y sin esa marca, con un
 * pago, con una solicitud del POS, de menos de 24 h o en ENSAYO, se queda como está.
 *
 * Correr (base desechable; nunca av-db-25):
 *   TEST_DATABASE_URL='postgresql://…/avoqado_d36_test_20261120' \
 *   npx jest --selectProjects=integration --runInBand --runTestsByPath tests/integration/jobs/ventas-cobrar-abandonadas.integration.test.ts
 */
import '../../__helpers__/integration-setup'
import { randomUUID } from 'crypto'
import { Prisma, type OrderSource, type OrderType } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import {
  anularVentaDeCobrarAbandonada,
  CAMINO_LIMPIEZA_COBRAR,
  type Candidata,
  VentasCobrarAbandonadasJob,
} from '@/jobs/ventas-cobrar-abandonadas.job'
import { firmarReglaDeCaja } from '@/security'
import { createOrderWithItems } from '@/services/mobile/order.mobile.service'
import { esVentaDeCobrar, SQL_ES_VENTA_DE_COBRAR } from '@/services/shared/ventaDeCobrar'
import { recordOrderPayment } from '@/services/tpv/payment.tpv.service'
import { getOrders } from '@/services/tpv/order.tpv.service'
import { onOrderCancelled } from '@/services/referrals/referralRefund.service'
import { socketManager } from '@/communication/sockets/managers/socketManager'

// El cobro tardío de la cola (efectivo) registra su dinero de verdad; sólo se apagan la caja y la cola de mensajes, que no son de esta prueba.
jest.mock('@/services/shared/cashDrawerPosting', () => ({ postCashSaleToDrawer: jest.fn().mockResolvedValue(undefined) }))
jest.mock('@/communication/rabbitmq/publisher', () => ({ publishCommand: jest.fn() }))
// Codex r2 #2: la limpieza ya no manda referidos a VOID después de anular. El efecto real corre igual; sólo se mira si se llamó.
jest.mock('@/services/referrals/referralRefund.service', () => {
  const real = jest.requireActual('@/services/referrals/referralRefund.service')
  return { ...real, onOrderCancelled: jest.fn(real.onOrderCancelled) }
})

// Anula ventas reales: sólo corre en una base de prueba local y desechable.
const url = new URL(process.env.TEST_DATABASE_URL ?? '')
if (
  !['localhost', '127.0.0.1'].includes(url.hostname) ||
  !/^\/(codex_testarudo_test_|avoqado_(?:[a-z0-9]+|cambio_r5)_test_)/.test(url.pathname)
) {
  throw new Error('Exige una base de prueba local y desechable (p. ej. avoqado_d36_test_20261120).')
}

const HACE_DOS_DIAS = () => new Date(Date.now() - 48 * 60 * 60 * 1000)
const HACE_UNA_HORA = () => new Date(Date.now() - 60 * 60 * 1000)

let organizationId: string
let venueId: string
let staffId: string

async function venta(
  clave: string,
  extra: Partial<{
    customerId: string
    createdAt: Date
    updatedAt: Date
    sinProductos: boolean
    source: OrderSource
    status: 'PENDING' | 'CONFIRMED'
    payLater: boolean | null
    type: OrderType
    /** Por omisión, la llave de Cobrar (UUID); `null` = sin llave. */
    externalId: string | null
    reservationId: string
    tableId: string
  }> = {},
) {
  const creada = await prisma.order.create({
    data: {
      venueId,
      orderNumber: `D36-${clave}-${Date.now()}`,
      type: extra.type ?? 'TAKEOUT',
      source: extra.source ?? 'TPV',
      status: extra.status ?? 'PENDING',
      payLater: extra.payLater ?? null,
      paymentStatus: 'PENDING',
      customerId: extra.customerId ?? null,
      externalId: extra.externalId === undefined ? randomUUID() : extra.externalId,
      reservationId: extra.reservationId ?? null,
      tableId: extra.tableId ?? null,
      subtotal: 100,
      taxAmount: 0,
      total: 100,
      remainingBalance: 100,
      createdAt: extra.createdAt ?? HACE_DOS_DIAS(),
      updatedAt: extra.updatedAt ?? HACE_DOS_DIAS(),
    },
  })
  if (!extra.sinProductos) {
    await prisma.orderItem.create({ data: { orderId: creada.id, quantity: 1, unitPrice: 100, taxAmount: 0, total: 100 } })
    // Agregar el renglón toca `updatedAt`: se regresa a la fecha de la prueba, como una venta vieja de verdad.
    await prisma.$executeRaw`UPDATE "Order" SET "updatedAt" = ${extra.updatedAt ?? HACE_DOS_DIAS()} WHERE id = ${creada.id}`
  }
  return creada.id
}

const estado = async (orderId: string) =>
  (await prisma.order.findUniqueOrThrow({ where: { id: orderId }, select: { status: true } })).status

const activo = () => new VentasCobrarAbandonadasJob({ modo: 'ACTIVO' })

/** El efectivo que la cola de una TPV vieja manda días después: $100, sin `cobroNuevo` (dinero ya capturado). */
const efectivoDeLaCola = () =>
  ({
    venueId,
    amount: 10000,
    tip: 0,
    status: 'COMPLETED',
    method: 'CASH',
    source: 'TPV',
    splitType: 'FULLPAYMENT',
    tpvId: 'd36-tpv-vieja',
    staffId,
    paidProductsId: [],
    idempotencyKey: randomUUID(),
    currency: 'MXN',
    isInternational: false,
  }) as any

/** Lo que se toca al lado de la venta (comanda, cupón) puede mover `updatedAt`: se regresa a la fecha de la prueba. */
const otraVezVieja = (id: string) => prisma.$executeRaw`UPDATE "Order" SET "updatedAt" = ${HACE_DOS_DIAS()} WHERE id = ${id}`

/** La candidata tal como la eligió la vuelta (versión incluida). */
async function candidata(id: string): Promise<Candidata> {
  const o = await prisma.order.findUniqueOrThrow({ where: { id }, select: { id: true, venueId: true, orderNumber: true, version: true } })
  return o
}
const UMBRAL = () => new Date(Date.now() - 24 * 60 * 60 * 1000)

beforeAll(async () => {
  const org = await prisma.organization.create({
    data: { name: 'Org D36 limpieza Cobrar', email: `d36-cobrar-${Date.now()}@test.com`, phone: '5550000000' },
  })
  organizationId = org.id
  const venue = await prisma.venue.create({
    data: {
      name: 'D36 limpieza Cobrar',
      slug: `d36-cobrar-${Date.now()}`,
      organizationId,
      address: 'Test',
      city: 'Test',
      state: 'Test',
      country: 'MX',
      zipCode: '12345',
      timezone: 'America/Mexico_City',
    },
  })
  venueId = venue.id
  const staff = await prisma.staff.create({ data: { email: `d36-cobrar-${Date.now()}@test.com`, firstName: 'Cajera', lastName: 'D36' } })
  staffId = staff.id
  await prisma.staffVenue.create({ data: { venueId, staffId, role: 'CASHIER' } })
})

afterAll(async () => {
  if (!venueId) return
  await prisma.activityLog.deleteMany({ where: { venueId } })
  await prisma.referral.deleteMany({ where: { venueId } })
  await prisma.orderCustomer.deleteMany({ where: { order: { venueId } } })
  await prisma.orderDiscount.deleteMany({ where: { order: { venueId } } })
  await prisma.couponCode.deleteMany({ where: { discount: { venueId } } })
  await prisma.discount.deleteMany({ where: { venueId } })
  await prisma.providerEventLog.deleteMany({ where: { venueId } })
  await prisma.terminalPaymentAttemptLink.deleteMany({ where: { venueId } })
  await prisma.terminalPaymentRequest.deleteMany({ where: { venueId } })
  await prisma.payment.deleteMany({ where: { venueId } })
  await prisma.orderItem.deleteMany({ where: { order: { venueId } } })
  await prisma.order.deleteMany({ where: { venueId } })
  await prisma.product.deleteMany({ where: { venueId } })
  await prisma.menuCategory.deleteMany({ where: { venueId } })
  await prisma.table.deleteMany({ where: { venueId } })
  await prisma.reservation.deleteMany({ where: { venueId } })
  await prisma.customer.deleteMany({ where: { venueId } })
  await prisma.staffVenue.deleteMany({ where: { venueId } })
  if (staffId) await prisma.staff.deleteMany({ where: { id: staffId } })
  await prisma.venue.deleteMany({ where: { id: venueId } })
  await prisma.organization.deleteMany({ where: { id: organizationId } })
  await prisma.$disconnect()
})

describe('limpieza de ventas de Cobrar abandonadas (D36)', () => {
  it('🔴 en ENSAYO no escribe NADA: la venta que cumple sigue pendiente y no hay bitácora; su negocio cuenta exactamente 1', async () => {
    const id = await venta('ensayo')
    const r = await new VentasCobrarAbandonadasJob({ modo: 'ENSAYO' }).correrAhora()

    expect(r.negocios.find(n => n.venueId === venueId)).toEqual({ venueId, cuantas: 1 })
    expect(await estado(id)).toBe('PENDING')
    expect(await prisma.activityLog.count({ where: { entityId: id } })).toBe(0)
  })

  it('ACTIVO: la venta que cumple TODO se ANULA (no se borra) con UNA bitácora de su camino, sin persona', async () => {
    const id = await venta('cumple')
    await activo().correrAhora()

    expect(await estado(id)).toBe('CANCELLED')
    expect(await prisma.orderItem.count({ where: { orderId: id } })).toBe(1)
    const bitacora = await prisma.activityLog.findMany({ where: { entityId: id, action: 'ORDER_CANCELLED' } })
    expect(bitacora).toHaveLength(1)
    expect(bitacora[0].staffId).toBeNull()
    expect(bitacora[0].data).toMatchObject({ camino: CAMINO_LIMPIEZA_COBRAR })
  })

  // hz:b2fe21f7:D1: la TPV dice si la venta «se cobra ahora» (`payLater` false). Con cliente, sólo ésa es una venta a medias.
  it('🔴 con cliente: se anula sólo la que dice «se cobra ahora»; un «Pagar después» y la de una TPV vieja (sin marca) se quedan', async () => {
    const cliente = await prisma.customer.create({ data: { venueId } })
    const conCliente = async (clave: string, payLater: boolean | null) => {
      const enLaVenta = await venta(`${clave}-venta`, { payLater, customerId: cliente.id })
      // La TPV guarda al cliente también en su tabla; una fila puede traer sólo ese vínculo.
      const enSuTabla = await venta(`${clave}-tabla`, { payLater })
      await prisma.orderCustomer.create({ data: { orderId: enSuTabla, customerId: cliente.id, isPrimary: true } })
      return [enLaVenta, enSuTabla]
    }
    const paraCobrar = [
      ...(await conCliente('cobrar', false)),
      await venta('cobrar-local', { payLater: false, type: 'DINE_IN', customerId: cliente.id }),
    ]
    const fiadas = [...(await conCliente('fiado', true)), ...(await conCliente('tpv-vieja', null))]
    // Sin red: la cuenta subió (`/mobile`, CONFIRMED) y su efectivo viene atrás.
    const deLaCola = await venta('cola', { payLater: false, customerId: cliente.id, status: 'CONFIRMED' })

    const ensayo = await new VentasCobrarAbandonadasJob({ modo: 'ENSAYO' }).correrAhora()
    expect(ensayo.negocios.find(n => n.venueId === venueId)?.cuantas).toBeGreaterThanOrEqual(paraCobrar.length)
    await activo().correrAhora()

    for (const id of paraCobrar) expect(await estado(id)).toBe('CANCELLED')
    for (const id of fiadas) expect(await estado(id)).toBe('PENDING')
    expect(await estado(deLaCola)).toBe('CONFIRMED')
  })

  it('🔴 una con un pago (de cualquier estado) NO se toca', async () => {
    const id = await venta('pago')
    await prisma.payment.create({
      data: {
        venueId,
        orderId: id,
        amount: 100,
        method: 'CRYPTOCURRENCY',
        status: 'PENDING',
        type: 'REGULAR',
        feePercentage: 0,
        feeAmount: 0,
        netAmount: 100,
      },
    })
    await activo().correrAhora()
    expect(await estado(id)).toBe('PENDING')
  })

  it('🔴 una con una solicitud del POS a la terminal NO se toca', async () => {
    const id = await venta('pos')
    await prisma.terminalPaymentRequest.create({
      data: {
        requestId: `d36-${id}-${Math.random()}`,
        venueId,
        terminalId: `terminal-${id}`,
        orderId: id,
        amountCents: 10000,
        expiresAt: new Date(Date.now() + 60_000),
      },
    })
    await activo().correrAhora()
    expect(await estado(id)).toBe('PENDING')
  })

  it('🔴 una creada hace menos de 24 h NO se toca, aunque nadie la haya tocado desde hace más', async () => {
    const id = await venta('reciente', { createdAt: HACE_UNA_HORA(), updatedAt: HACE_DOS_DIAS() })
    await activo().correrAhora()
    expect(await estado(id)).toBe('PENDING')
  })

  it('🔴 una vieja que alguien tocó hace menos de 24 h NO se toca', async () => {
    const id = await venta('tocada', { createdAt: HACE_DOS_DIAS(), updatedAt: HACE_UNA_HORA() })
    await activo().correrAhora()
    expect(await estado(id)).toBe('PENDING')
  })

  it('🔴 Codex r3 #4: una con una solicitud del POS RECHAZADA (la terminal estaba ocupada) tampoco se toca', async () => {
    const id = await venta('pos-rechazada')
    await prisma.terminalPaymentRequest.create({
      data: {
        requestId: `d36-${id}-${Math.random()}`,
        venueId,
        terminalId: `terminal-${id}`,
        orderId: id,
        amountCents: 10000,
        expiresAt: new Date(Date.now() + 60_000),
        status: 'FAILED',
        failureCode: 'REJECTED_TERMINAL_BUSY',
      },
    })
    await activo().correrAhora()
    expect(await estado(id)).toBe('PENDING')
  })

  it('🔴 Codex r3 #2: sólo la llave de Cobrar; las de otros flujos (libreta de «Órdenes», tarjetas de regalo) y las de reserva se quedan', async () => {
    const deCobrar = await venta('llave-cobrar', { externalId: randomUUID() })
    const ordenes = await venta('ordenes', { externalId: `local_${randomUUID()}` })
    const tarjetas = await venta('tarjetas', { externalId: `giftcard:${randomUUID()}` })
    const reserva = await prisma.reservation.create({
      data: {
        venueId,
        confirmationCode: `D36${Date.now()}`,
        startsAt: HACE_DOS_DIAS(),
        endsAt: HACE_DOS_DIAS(),
        duration: 60,
        blockedEndsAt: HACE_DOS_DIAS(),
      },
    })
    const deReserva = await venta('reserva', { reservationId: reserva.id })
    // Codex r4 #1: la cuenta que nace al SEPARAR una cuenta (ruta de la TPV) hereda «para llevar» y queda sin llave.
    const separada = await venta('separada', { externalId: null })
    await activo().correrAhora()

    expect(await estado(deCobrar)).toBe('CANCELLED')
    expect(await estado(ordenes)).toBe('PENDING')
    expect(await estado(tarjetas)).toBe('PENDING')
    expect(await estado(deReserva)).toBe('PENDING')
    expect(await estado(separada)).toBe('PENDING')
  })

  it('🔴 hz:0dc01bdd:D2: la de una TPV nueva («En el local», DINE_IN) también se anula; una cuenta de MESA de la terminal, nunca', async () => {
    const nueva = await venta('d2-nueva', { type: 'DINE_IN', payLater: false })
    const vieja = await venta('d2-vieja', { type: 'TAKEOUT' })
    // Hoy ninguna terminal manda estos dos: los mandará el selector de «Cobrar» (hz:0dc01bdd:D3).
    const aDomicilio = await venta('d2-domicilio', { type: 'DELIVERY', payLater: false })
    const paraRecoger = await venta('d2-recoger', { type: 'PICKUP', payLater: false })
    // Una cuenta de mesa de la TPV también es TPV + DINE_IN y sin cobrar: con su mesa, y zafada (al abrir la mesa otra vez, su cuenta
    // vieja se queda sin `tableId`: `table.tpv.service.ts`).
    const mesa = await prisma.table.create({ data: { venueId, number: 'D2', capacity: 4, qrCode: randomUUID() } })
    const deMesa = await venta('d2-mesa', { type: 'DINE_IN', tableId: mesa.id, externalId: null })
    const zafada = await venta('d2-zafada', { type: 'DINE_IN', externalId: null })
    // Cada una cumple todo menos UNA seña de Cobrar.
    const deMesaConTodo = await venta('d2-mesa-con-todo', { type: 'DINE_IN', payLater: false, tableId: mesa.id })
    const sinIntencion = await venta('d2-sin-intencion', { type: 'DINE_IN', payLater: null })
    const separada = await venta('d2-separada', { type: 'DINE_IN', payLater: false, externalId: null })
    const pagarDespues = await venta('d2-pagar-despues', { type: 'DINE_IN', payLater: true })
    const recogerSinLlave = await venta('d2-recoger-sin-llave', { type: 'PICKUP', payLater: false, externalId: null })
    const recogerDeLaWeb = await venta('d2-recoger-web', { type: 'PICKUP', payLater: false, source: 'WEB' })
    const deCobrar = [nueva, vieja, aDomicilio, paraRecoger]
    const deOtroFlujo = [deMesa, zafada, deMesaConTodo, sinIntencion, separada, pagarDespues, recogerSinLlave, recogerDeLaWeb]
    await activo().correrAhora()

    for (const id of deCobrar) expect(await estado(id)).toBe('CANCELLED')
    for (const id of deOtroFlujo) expect(await estado(id)).toBe('PENDING')

    // La regla sobre una fila leída (el retiro de la terminal) y la de SQL (las limpiezas) dicen lo mismo de cada una.
    const ids = [...deCobrar, ...deOtroFlujo]
    const leidas = await prisma.order.findMany({ where: { id: { in: ids } } })
    const porSql = await prisma.$queryRaw<Array<{ id: string }>>`
      SELECT o.id FROM "Order" o WHERE o.id = ANY(${ids}::text[]) AND ${SQL_ES_VENTA_DE_COBRAR}`
    expect(
      leidas
        .filter(esVentaDeCobrar)
        .map(o => o.id)
        .sort(),
    ).toEqual([...deCobrar].sort())
    expect(porSql.map(o => o.id).sort()).toEqual([...deCobrar].sort())
  })

  it.each([
    // Cada caso mueve UNA sola cosa: si se quitara esa comprobación bajo el candado, su caso se pondría rojo (Codex r4).
    [
      'le guardan un nombre (sólo cambia `updatedAt`)',
      (id: string) => prisma.order.update({ where: { id }, data: { customerName: 'Ana' } }),
    ],
    [
      'el panel la pasa a CONFIRMED (sólo cambia el estado)',
      (id: string) => prisma.$executeRaw`UPDATE "Order" SET status = 'CONFIRMED' WHERE id = ${id}`,
    ],
    [
      'le cambian un renglón (sólo cambia la versión)',
      (id: string) => prisma.$executeRaw`UPDATE "Order" SET version = version + 1 WHERE id = ${id}`,
    ],
  ])('🔴 Codex r3 #3: entre la elección y el candado %s ⇒ se queda, sin escribir nada', async (_caso, cambiar) => {
    const id = await venta('carrera')
    const elegida = await candidata(id)
    // Lo que otra caja o el panel hace en ese hueco.
    await cambiar(id)

    expect(await anularVentaDeCobrarAbandonada(elegida, UMBRAL())).toBe('seQueda')
    expect(await estado(id)).not.toBe('CANCELLED')
    expect(await prisma.activityLog.count({ where: { entityId: id } })).toBe(0)
    // La de la versión sigue cumpliendo la regla al elegir (la versión se compara bajo el candado): que no cuente abajo.
    await prisma.$executeRaw`UPDATE "Order" SET "updatedAt" = now() WHERE id = ${id}`
  })

  it('🔴 Codex r3 #5: el total del ENSAYO, calculado por Postgres, es la suma de todos los negocios', async () => {
    await venta('total-1')
    await venta('total-2')
    const r = await new VentasCobrarAbandonadasJob({ modo: 'ENSAYO' }).correrAhora()

    expect(r.negocios.find(n => n.venueId === venueId)?.cuantas).toBe(2)
    expect(r.anularia).toBe(r.negocios.reduce((suma, n) => suma + n.cuantas, 0))
    // Que no se queden para las pruebas de abajo.
    await activo().correrAhora()
  })

  it('🔴 Codex r4: con más de un lote de candidatas que se quedan, la 101 recibe turno en la vuelta siguiente', async () => {
    const hace = (minutos: number) => new Date(Date.UTC(2025, 0, 1, 0, minutos))
    const ids: string[] = []
    for (let i = 0; i < 101; i++) ids.push(await venta(`lote-${i}`, { createdAt: hace(i), updatedAt: hace(i) }))
    const vistas: string[] = []
    const job = new VentasCobrarAbandonadasJob({
      modo: 'ACTIVO',
      anular: async c => {
        vistas.push(c.id)
        return 'seQueda'
      },
    })

    await job.correrAhora()
    expect(vistas).toHaveLength(100)
    expect(vistas).not.toContain(ids[100])
    await job.correrAhora()
    expect(vistas).toContain(ids[100])
    // Que no se queden para las pruebas de abajo.
    await prisma.$executeRaw`UPDATE "Order" SET "updatedAt" = now() WHERE "venueId" = ${venueId} AND "orderNumber" LIKE 'D36-lote-%'`
  })

  it('🔴 Codex r3 #1: el efectivo que la cola de una TPV vieja manda DESPUÉS de la limpieza reabre la venta con rastro', async () => {
    const id = await venta('cobro-tardio')
    await activo().correrAhora()
    expect(await estado(id)).toBe('CANCELLED')

    const avisos = jest.spyOn(socketManager, 'broadcastToVenue')
    const respuesta: any = await recordOrderPayment(venueId, id, efectivoDeLaCola(), staffId)

    expect(await estado(id)).not.toBe('CANCELLED')
    expect(await prisma.payment.count({ where: { orderId: id } })).toBe(1)
    expect(await prisma.activityLog.count({ where: { entityId: id, action: 'ORDER_REOPENED_BY_CAPTURED_PAYMENT' } })).toBe(1)
    // Codex r2 #4: no basta con que entre el pago; la venta reabierta queda PAGADA, sin saldo de más ni de menos.
    const cobrada = await prisma.order.findUniqueOrThrow({ where: { id }, select: { paymentStatus: true, remainingBalance: true } })
    expect(cobrada.paymentStatus).toBe('PAID')
    expect(cobrada.remainingBalance.toNumber()).toBe(0)
    // Codex r3: la respuesta del cobro y el aviso en vivo dicen lo que quedó guardado, no la copia anulada que se leyó antes de cobrar.
    expect(respuesta.order).toMatchObject({ status: 'COMPLETED', paymentStatus: 'PAID' })
    const avisosDeLaVenta = avisos.mock.calls.filter(([, evento, datos]: any[]) => evento === 'order_updated' && datos?.orderId === id)
    // Uno solo, en el lugar de siempre, con lo que el cierre guardó bajo el candado (founder «B»).
    expect(avisosDeLaVenta.map(([, , datos]: any[]) => [datos.status, datos.paymentStatus])).toEqual([['COMPLETED', 'PAID']])
    avisos.mockRestore()
  })

  it('🔴 hz:b2fe21f7:D1: el efectivo tardío de una con cliente también la reabre: pagada, sin saldo y con su cliente', async () => {
    const cliente = await prisma.customer.create({ data: { venueId } })
    const id = await venta('cobro-tardio-cliente', { payLater: false, customerId: cliente.id })
    await prisma.orderCustomer.create({ data: { orderId: id, customerId: cliente.id, isPrimary: true } })
    await otraVezVieja(id)
    await activo().correrAhora()
    expect(await estado(id)).toBe('CANCELLED')

    await recordOrderPayment(venueId, id, efectivoDeLaCola(), staffId)

    const cobrada = await prisma.order.findUniqueOrThrow({
      where: { id },
      select: {
        status: true,
        paymentStatus: true,
        remainingBalance: true,
        customerId: true,
        orderCustomers: { select: { customerId: true } },
      },
    })
    expect(cobrada).toMatchObject({ status: 'COMPLETED', paymentStatus: 'PAID', customerId: cliente.id })
    expect(cobrada.remainingBalance.toNumber()).toBe(0)
    expect(cobrada.orderCustomers).toEqual([{ customerId: cliente.id }])
    expect(await prisma.payment.count({ where: { orderId: id } })).toBe(1)
    expect(await prisma.activityLog.count({ where: { entityId: id, action: 'ORDER_REOPENED_BY_CAPTURED_PAYMENT' } })).toBe(1)
  })

  it('🔴 founder «B»: un ABONO tardío sobre la venta anulada la reabre debiendo, y el acuse y el aviso dicen PENDING/PARTIAL con su saldo', async () => {
    const id = await venta('abono-tardio')
    await activo().correrAhora()
    expect(await estado(id)).toBe('CANCELLED')

    const avisos = jest.spyOn(socketManager, 'broadcastToVenue')
    const respuesta: any = await recordOrderPayment(
      venueId,
      id,
      { ...efectivoDeLaCola(), amount: 4000, splitType: 'CUSTOMAMOUNT' },
      staffId,
    )

    const guardada = await prisma.order.findUniqueOrThrow({
      where: { id },
      select: { status: true, paymentStatus: true, remainingBalance: true },
    })
    expect(guardada).toMatchObject({ status: 'PENDING', paymentStatus: 'PARTIAL' })
    expect(guardada.remainingBalance.toNumber()).toBe(60)
    expect(respuesta.order).toMatchObject({ status: 'PENDING', paymentStatus: 'PARTIAL' })
    expect(Number(respuesta.order.remainingBalance)).toBe(60)
    // Codex r6 #3: el `order` del acuse es la fila guardada completa, no una mezcla de antes y después del cierre.
    const fila = await prisma.order.findUniqueOrThrow({ where: { id }, select: { splitType: true, servedById: true } })
    expect({ splitType: respuesta.order.splitType, servedById: respuesta.order.servedById }).toEqual(fila)
    const avisosDeLaVenta = avisos.mock.calls.filter(([, evento, datos]: any[]) => evento === 'order_updated' && datos?.orderId === id)
    expect(avisosDeLaVenta.map(([, , datos]: any[]) => [datos.status, datos.paymentStatus])).toEqual([['PENDING', 'PARTIAL']])
    avisos.mockRestore()
  })

  it('una sin productos o que no es de la TPV (kiosco) NO se toca', async () => {
    const vacia = await venta('vacia', { sinProductos: true })
    const kiosco = await venta('kiosco', { source: 'KIOSK' })
    await activo().correrAhora()
    expect(await estado(vacia)).toBe('PENDING')
    expect(await estado(kiosco)).toBe('PENDING')
  })
})

/**
 * Lo que una anulación devuelve y un cobro tardío ya no vuelve a contar (auditorías de Codex del 21-nov, antes de pasar a ACTIVO):
 * esas ventas se quedan como están. Y la lista legacy de «Órdenes» de la TPV ya no ofrece una anulada.
 */
describe('limpieza de Cobrar: lo que no se puede gastar dos veces (21-nov)', () => {
  async function descuento(id: string, fila: { cupon?: boolean; usoContado?: boolean }) {
    const d = await prisma.discount.create({ data: { venueId, name: 'Descuento D36', type: 'FIXED_AMOUNT', value: 10, maxTotalUses: 1 } })
    const cupon = fila.cupon
      ? await prisma.couponCode.create({ data: { discountId: d.id, code: `D36${Date.now()}${Math.random()}`.slice(0, 30), maxUses: 1 } })
      : null
    await prisma.orderDiscount.create({
      data: {
        orderId: id,
        discountId: d.id,
        couponCodeId: cupon?.id ?? null,
        usoContado: fila.usoContado ?? false,
        type: 'FIXED_AMOUNT',
        name: 'Descuento D36',
        value: 10,
        amount: 10,
      },
    })
    await otraVezVieja(id)
  }

  it.each([
    ['un CUPÓN (su uso queda apartado; otra venta podría tomar el último)', { cupon: true }],
    ['un descuento con su uso CONTADO (D24, el del POS; el «primeros N» se pasaría)', { usoContado: true }],
    ['un descuento de catálogo (el que pone la TPV al crearla) o un canje (se borraría y quedaría una deuda que no hubo)', {}],
  ])('🔴 una con %s no se toca: sólo se anulan carritos sin ningún descuento', async (_caso, fila) => {
    const id = await venta('descuento')
    await descuento(id, fila)

    const ensayo = await new VentasCobrarAbandonadasJob({ modo: 'ENSAYO' }).correrAhora()
    expect(ensayo.negocios.find(n => n.venueId === venueId)).toBeUndefined()
    await activo().correrAhora()
    expect(await estado(id)).toBe('PENDING')
  })

  it('🔴 una que un REFERIDO usa como venta que lo califica no se toca: anularla lo mandaría a VOID y el cobro tardío ya no lo califica', async () => {
    const id = await venta('referido')
    const [quienRefiere, referida] = await Promise.all([
      prisma.customer.create({ data: { venueId } }),
      prisma.customer.create({ data: { venueId } }),
    ])
    await prisma.referral.create({
      data: { venueId, referrerCustomerId: quienRefiere.id, referredCustomerId: referida.id, qualifyingOrderId: id },
    })
    await otraVezVieja(id)
    await activo().correrAhora()
    expect(await estado(id)).toBe('PENDING')
  })

  it('🔴 Codex r2 #2: al anular, la limpieza ya no manda referidos a VOID (uno capturado en el instante después queda para el cobro)', async () => {
    const id = await venta('sin-referidos')
    ;(onOrderCancelled as jest.Mock).mockClear()
    await activo().correrAhora()
    expect(await estado(id)).toBe('CANCELLED')
    expect(onOrderCancelled).not.toHaveBeenCalledWith(expect.objectContaining({ orderId: id }))
  })

  it('🔴 la lista legacy de «Órdenes» de la TPV deja de ofrecer la venta anulada, aunque su pago siga PENDING', async () => {
    const id = await venta('lista')
    expect((await getOrders(venueId)).map(o => o.id)).toContain(id)
    await activo().correrAhora()

    const anulada = await prisma.order.findUniqueOrThrow({ where: { id }, select: { status: true, paymentStatus: true } })
    expect(anulada).toEqual({ status: 'CANCELLED', paymentStatus: 'PENDING' })
    expect((await getOrders(venueId)).map(o => o.id)).not.toContain(id)
    expect((await getOrders(venueId, undefined, { includePayLater: true })).map(o => o.id)).not.toContain(id)
  })

  it('🔴 la lista tampoco ofrece una BORRADA ni un «Pagar después» anulado, aunque su pago siga PENDING', async () => {
    const borrada = await venta('borrada')
    await prisma.$executeRaw`UPDATE "Order" SET status = 'DELETED' WHERE id = ${borrada}`
    const cliente = await prisma.customer.create({ data: { venueId } })
    const fiado = await venta('fiado-anulado')
    await prisma.orderCustomer.create({ data: { orderId: fiado, customerId: cliente.id } })
    expect((await getOrders(venueId, undefined, { onlyPayLater: true })).map(o => o.id)).toContain(fiado)
    await prisma.$executeRaw`UPDATE "Order" SET status = 'CANCELLED' WHERE id = ${fiado}`

    expect((await getOrders(venueId)).map(o => o.id)).not.toContain(borrada)
    expect((await getOrders(venueId, undefined, { onlyPayLater: true })).map(o => o.id)).not.toContain(fiado)
  })
})

/**
 * hz:1c778b64:D1 (founder «a», 10-dic): la venta de «Cobrar» del POS cuyos intentos con la terminal terminaron TODOS en «no se cobró»
 * comprobado, sin pagos ni descuentos y quieta más de 24 h, también se anula. Medido en producción: de 702 ventas del POS cobradas
 * después de un fallo, ninguna tardó más de 4 min; 23 seguían abiertas para siempre en «Cuentas por cobrar».
 */
describe('limpieza de Cobrar: ventas del POS con la tarjeta fallida (hz:1c778b64:D1)', () => {
  /** Como la crea el POS al tocar «Cobrar»: CONFIRMED, llave UUID y «se cobra ahora» (`payLater = false`). */
  const ventaDelPos = (clave: string, extra: Parameters<typeof venta>[1] = {}) =>
    venta(clave, { source: 'AVOQADO_ANDROID', status: 'CONFIRMED', payLater: false, type: 'DINE_IN', ...extra })

  async function intento(
    orderId: string,
    fila: {
      status: 'FAILED' | 'CANCELLED' | 'PENDING' | 'UNKNOWN'
      failureCode?: string
      cancelDisposition?: string
      createdAt?: Date
      /** Su último movimiento (por omisión, cuando nació): un rechazo que llega hoy a un intento viejo lo mueve. */
      updatedAt?: Date
      resultJson?: object
    },
  ) {
    const creada = await prisma.terminalPaymentRequest.create({
      data: {
        requestId: `d1-${orderId}-${Math.random()}`,
        venueId,
        terminalId: `terminal-d1-${Math.random()}`,
        orderId,
        amountCents: 10000,
        expiresAt: new Date(Date.now() + 60_000),
        status: fila.status,
        failureCode: fila.failureCode ?? null,
        cancelDisposition: fila.cancelDisposition ?? null,
        createdAt: fila.createdAt ?? HACE_DOS_DIAS(),
        updatedAt: fila.updatedAt ?? fila.createdAt ?? HACE_DOS_DIAS(),
        ...(fila.resultJson ? { resultJson: fila.resultJson } : {}),
      },
    })
    await otraVezVieja(orderId)
    return creada
  }
  /** Lo que el POS ve cuando la terminal estaba ocupada y cuando la cajera canceló y la terminal lo aceptó. */
  const dosFallidos = async (id: string) => {
    await intento(id, { status: 'FAILED', failureCode: 'REJECTED_TERMINAL_BUSY' })
    await intento(id, { status: 'CANCELLED', cancelDisposition: 'ACCEPTED' })
  }

  it('🔴 con todos sus intentos fallidos (terminal ocupada, cancel aceptado) y 2 días quieta se ANULA, con la bitácora de la limpieza', async () => {
    const id = await ventaDelPos('pos-fallida')
    await dosFallidos(id)

    const ensayo = await new VentasCobrarAbandonadasJob({ modo: 'ENSAYO' }).correrAhora()
    expect(ensayo.negocios.find(n => n.venueId === venueId)).toEqual({ venueId, cuantas: 1 })
    await activo().correrAhora()

    expect(await estado(id)).toBe('CANCELLED')
    expect(await prisma.orderItem.count({ where: { orderId: id } })).toBe(1)
    const bitacora = await prisma.activityLog.findMany({ where: { entityId: id, action: 'ORDER_CANCELLED' } })
    expect(bitacora).toHaveLength(1)
    expect(bitacora[0].data).toMatchObject({ camino: CAMINO_LIMPIEZA_COBRAR })
  })

  it('también la del POS con cliente (en el POS el cliente no la vuelve «Pagar después») y la cerrada por silencio de 10 s', async () => {
    const cliente = await prisma.customer.create({ data: { venueId } })
    const conCliente = await ventaDelPos('pos-cliente', { customerId: cliente.id })
    await intento(conCliente, { status: 'FAILED', failureCode: 'BANK_DECLINED' })
    const silencio = await ventaDelPos('pos-silencio', { source: 'AVOQADO_IOS' })
    await intento(silencio, { status: 'FAILED', failureCode: 'NO_EVIDENCE_AFTER_WINDOW' })

    await activo().correrAhora()

    expect(await estado(conCliente)).toBe('CANCELLED')
    expect(await estado(silencio)).toBe('CANCELLED')
  })

  it.each([
    ['un intento FAILED sin código acreditado (no se sabe si se cobró)', { status: 'FAILED' as const }],
    ['un cancel que la terminal NO aceptó', { status: 'CANCELLED' as const, cancelDisposition: 'TIMEOUT' }],
    ['un intento en vuelo', { status: 'PENDING' as const }],
    ['un intento «sin respuesta» (UNKNOWN)', { status: 'UNKNOWN' as const }],
    [
      'un intento de la última hora (la cajera la puede estar cobrando desde «Pedidos»)',
      { status: 'FAILED' as const, failureCode: 'BANK_DECLINED', createdAt: HACE_UNA_HORA() },
    ],
    // Codex r1 #3: el rechazo del banco llega HOY a un intento de hace 2 días; la cajera acaba de ver «puedes volver a cobrar».
    [
      'un intento viejo que se movió en la última hora (su rechazo acaba de llegar)',
      { status: 'FAILED' as const, failureCode: 'BANK_DECLINED', updatedAt: HACE_UNA_HORA() },
    ],
    // Codex r1 #1: la terminal afirmó que cobró; la afirmación se guarda antes que el estado y un negativo no le gana.
    [
      'un intento cerrado «no cobrado» con la afirmación de cobro de la terminal',
      {
        status: 'FAILED' as const,
        failureCode: 'NO_EVIDENCE_AFTER_WINDOW',
        resultJson: { claimedSuccess: { approvedAt: '2026-12-08T10:00:00Z' } },
      },
    ],
  ])('🔴 con %s junto a otro rechazado NO se toca', async (_caso, fila) => {
    const id = await ventaDelPos('pos-duda')
    await intento(id, { status: 'FAILED', failureCode: 'REJECTED_TERMINAL_BUSY' })
    await intento(id, fila)

    await activo().correrAhora()
    expect(await estado(id)).toBe('CONFIRMED')
  })

  it('🔴 Codex r2 #1: con el APROBADO del banco ya guardado para un intento ligado (el pago todavía sin registrar) NO se toca', async () => {
    const id = await ventaDelPos('pos-aprobado-guardado')
    await intento(id, { status: 'FAILED', failureCode: 'REJECTED_TERMINAL_BUSY' })
    const solicitud = await intento(id, { status: 'FAILED', failureCode: 'NO_EVIDENCE_AFTER_WINDOW' })
    const attemptId = randomUUID()
    await prisma.terminalPaymentAttemptLink.create({
      data: { attemptId, requestId: solicitud.requestId, venueId, terminalId: solicitud.terminalId },
    })
    await prisma.providerEventLog.create({
      data: {
        provider: 'PAYMENT_PROCESSOR',
        venueId,
        attemptId,
        type: 'send_transaction',
        status: 'PENDING',
        payload: { event: 'send_transaction', payload: { status: 'approved', amount: '10000', integratorReference: attemptId } },
      },
    })
    await otraVezVieja(id)

    await activo().correrAhora()
    expect(await estado(id)).toBe('CONFIRMED')
  })

  it('🔴 apps viejas (11-dic): el «Pagar después» de ANDROID < 2.25.15 (`payLater` null) con cliente es un fiado y NO se toca; sin cliente ni marca, sí', async () => {
    const cliente = await prisma.customer.create({ data: { venueId } })
    const fiadoViejo = await ventaDelPos('pos-fiado-viejo', { payLater: null, customerId: cliente.id })
    await dosFallidos(fiadoViejo)
    const fiadoViejoConVinculo = await ventaDelPos('pos-fiado-viejo-vinculo', { payLater: null })
    await prisma.orderCustomer.create({ data: { orderId: fiadoViejoConVinculo, customerId: cliente.id, isPrimary: true } })
    await dosFallidos(fiadoViejoConVinculo)
    const fantasmaVieja = await ventaDelPos('pos-fantasma-vieja', { payLater: null })
    await dosFallidos(fantasmaVieja)

    await activo().correrAhora()

    expect(await estado(fiadoViejo)).toBe('CONFIRMED')
    expect(await estado(fiadoViejoConVinculo)).toBe('CONFIRMED')
    expect(await estado(fantasmaVieja)).toBe('CANCELLED')
  })

  it('🔴 sin ningún intento a la terminal NO se toca (D14, 5-dic: sin rastro no se sabe si se cobró en efectivo sin red)', async () => {
    const id = await ventaDelPos('pos-sin-intento')
    await activo().correrAhora()
    expect(await estado(id)).toBe('CONFIRMED')
  })

  it('🔴 un «Pagar después», una con descuento o una con un pago NO se tocan', async () => {
    const pagarDespues = await ventaDelPos('pos-pagar-despues', { payLater: true })
    await dosFallidos(pagarDespues)
    const conDescuento = await ventaDelPos('pos-descuento')
    await dosFallidos(conDescuento)
    const d = await prisma.discount.create({ data: { venueId, name: 'Descuento D1', type: 'FIXED_AMOUNT', value: 10 } })
    await prisma.orderDiscount.create({
      data: { orderId: conDescuento, discountId: d.id, type: 'FIXED_AMOUNT', name: 'Descuento D1', value: 10, amount: 10 },
    })
    await otraVezVieja(conDescuento)
    const conPago = await ventaDelPos('pos-pago')
    await dosFallidos(conPago)
    await prisma.payment.create({
      data: {
        venueId,
        orderId: conPago,
        amount: 100,
        method: 'CASH',
        status: 'PENDING',
        type: 'REGULAR',
        feePercentage: 0,
        feeAmount: 0,
        netAmount: 100,
      },
    })
    await otraVezVieja(conPago)

    await activo().correrAhora()

    expect(await estado(pagarDespues)).toBe('CONFIRMED')
    expect(await estado(conDescuento)).toBe('CONFIRMED')
    expect(await estado(conPago)).toBe('CONFIRMED')
  })

  // hz:3d4be3d8:D3: el descuento que la caja puso sola no aparta ni canjea nada, y no puede tener tope: esa venta también se limpia.
  describe('con el descuento que la caja puso sola', () => {
    /** La venta real de la caja, dos renglones con el mismo automático de 10 %, con la tarjeta fallida y quieta hace 2 días. */
    async function conAutomatico() {
      const categoria = await prisma.menuCategory.create({ data: { venueId, name: 'Bebidas', slug: randomUUID() } })
      const p = await prisma.product.create({ data: { venueId, categoryId: categoria.id, sku: randomUUID(), name: 'Café', price: 100 } })
      const d = await prisma.discount.create({
        data: { venueId, name: 'Diez', type: 'PERCENTAGE', value: 10, scope: 'ITEM', targetItemIds: [p.id], autoApplyInPos: true },
      })
      const regla = {
        id: d.id,
        name: 'Diez',
        value: 10,
        validFrom: null,
        validUntil: null,
        daysOfWeek: [],
        timeFrom: null,
        timeUntil: null,
      }
      const autoDiscount = { firma: firmarReglaDeCaja(venueId, regla, HACE_UNA_HORA()), addedAt: new Date().toISOString() }
      const linea = () => ({ productId: p.id, quantity: 1, externalId: randomUUID(), autoDiscount })
      const { id } = await createOrderWithItems(venueId, {
        staffId,
        source: 'AVOQADO_ANDROID',
        payLater: false,
        externalId: randomUUID(),
        items: [linea(), linea()],
      } as any)
      await prisma.order.update({ where: { id }, data: { createdAt: HACE_DOS_DIAS() } })
      await dosFallidos(id)
      return { id, usos: async () => (await prisma.discount.findUniqueOrThrow({ where: { id: d.id } })).currentUses }
    }
    const filas = (orderId: string) => prisma.orderDiscount.findMany({ where: { orderId }, orderBy: { id: 'asc' } })

    it('🔴 se anula; sus filas y el contador quedan como estaban, y si su efectivo llega tarde se cobra lo mismo', async () => {
      const { id, usos } = await conAutomatico()
      const antes = await filas(id)
      expect(antes.map(f => [Number(f.amount), f.isAutomatic, f.usoContado])).toEqual([
        [10, true, false],
        [10, true, false],
      ])
      expect(await usos()).toBe(1) // en Cobrar, uno por venta

      await activo().correrAhora()
      await activo().correrAhora()
      expect(await estado(id)).toBe('CANCELLED')
      expect(await prisma.activityLog.count({ where: { entityId: id, action: 'ORDER_CANCELLED' } })).toBe(1)
      expect([await filas(id), await usos()]).toEqual([antes, 1])

      await recordOrderPayment(venueId, id, { ...efectivoDeLaCola(), amount: 18000 }, staffId)
      const cobrada = await prisma.order.findUniqueOrThrow({ where: { id } })
      expect([cobrada.paymentStatus, Number(cobrada.total), Number(cobrada.remainingBalance), await usos()]).toEqual(['PAID', 180, 0, 1])
    })

    it.each([
      ['su uso contado', async (id: string) => void (await prisma.orderDiscount.update({ where: { id }, data: { usoContado: true } }))],
      [
        'un cupón',
        async (id: string) => {
          const { discountId } = await prisma.orderDiscount.findUniqueOrThrow({ where: { id } })
          const cupon = await prisma.couponCode.create({ data: { discountId: discountId!, code: randomUUID().slice(0, 20) } })
          await prisma.orderDiscount.update({ where: { id }, data: { couponCodeId: cupon.id } })
        },
      ],
      [
        'un reparto que no es de un producto (el automático de la cuenta)',
        async (id: string) => void (await prisma.orderDiscount.update({ where: { id }, data: { reparto: Prisma.DbNull } })),
      ],
    ])('🔴 si una de sus filas trae %s, se queda', async (_caso, cambiar) => {
      const { id } = await conAutomatico()
      await cambiar((await filas(id))[0].id)
      await otraVezVieja(id)
      await activo().correrAhora()
      expect(await estado(id)).toBe('CONFIRMED')
    })
  })
})
