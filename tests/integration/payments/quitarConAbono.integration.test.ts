/**
 * D3 «B · como Square» (founder, 7-dic, hz:bfdfe409:D3): con un abono registrado, la TPV no regala, quita, anula ni baja la
 * cantidad de un producto; primero se devuelve el pago. Antes la cortesía y «quitar producto» dejaban la cuenta debajo de lo cobrado
 * con saldo $0 y nadie lo veía. Postgres real, base aislada elegida por quien corre la suite.
 */
import { randomUUID } from 'crypto'
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import socketManager from '@/communication/sockets/managers/socketManager'
import { addItemsToOrder, compItems, removeOrderItem, voidItems } from '@/services/tpv/order.tpv.service'
import { compOrderItem, compWholeOrder } from '@/services/mobile/comp-item.mobile.service'
import { applyServiceCharge, removeServiceCharge, syncAutomaticServiceCharges } from '@/services/mobile/service-charge.mobile.service'
import {
  mergeOrders,
  removeOrderDiscount,
  removeOrderDiscountInTransaction,
  splitOrderBySeat,
  splitOrderItems,
  updateOrderDetails,
} from '@/services/mobile/order.mobile.service'
import { redeemPointsToOrder } from '@/services/mobile/loyalty.mobile.service'
import { removeDiscountFromOrder } from '@/services/dashboard/discountEngine.service'
import { addItemsToOrder as rondaDelPos } from '@/controllers/mobile/order.mobile.controller'
import type { TxConReintento } from '@/utils/serializableRetry'
import { CUENTA_CON_COBRO_SIN_DIVIDIR, CUENTA_CON_COBRO_SIN_SEPARAR } from '@/services/shared/cuentaConAbono'

jest.mock('@/communication/sockets/managers/socketManager', () => {
  const sm = { getServer: jest.fn(), getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn() }
  return { __esModule: true, default: sm, socketManager: sm }
})
jest.mock('@/communication/sockets/terminal-registry', () => ({
  normalizeTerminalId: (id: string) => jest.requireActual('@/utils/terminalSerial').terminalIdentityKey(id),
  terminalRegistry: { getTerminal: jest.fn(), getAllTerminalIds: jest.fn(() => []) },
}))
jest.mock('@/services/alerts/opsAlert.service', () => ({ sendOpsAlert: jest.fn() }))

const fixture = `quitarconabono-${randomUUID()}`
const venueId = fixture
let staffId: string
let panId: string
let quesoId: string
let chicleId: string

const CON_ABONO = 'Esta cuenta ya tiene un pago: para quitar o regalar productos, primero devuelve el pago.'
const CARGOS_CON_ABONO = 'Esta cuenta ya tiene un pago: para poner o quitar cargos por servicio, primero devuelve el pago.'
const CARGOS_DEVUELTO =
  'El pago de esta cuenta ya se devolvió, pero sigue aplicado a sus productos: ya no se le pueden poner ni quitar cargos por servicio. Cobra lo que falta tal como está.'
const DEVUELTO =
  'El pago de esta cuenta ya se devolvió, pero sigue aplicado a sus productos: ya no se le pueden quitar ni regalar productos. Cobra lo que falta tal como está.'
// D3 «D»: la puerta común de todo lo que baja el total.
const EN_LO_COBRADO_O_DEBAJO =
  'Esta cuenta ya tiene un pago y este cambio la dejaría en lo ya cobrado o por debajo: primero devuelve el pago.'
// D3 «A» (founder, 8-dic): con abono, una pesada ya guardada no sube de peso; los gramos de más van como otro producto.
const PESADA_RECHAZADA = {
  statusCode: 400,
  code: 'PESADA_CON_ABONO',
  message: 'Esta cuenta ya tiene un pago: agrega los gramos de más como otro producto.',
}
const BAJARIA_CON_TERMINAL =
  'Hay un cobro con tarjeta en curso en la terminal para esta cuenta y este cambio bajaría su total: espera a que termine.'

beforeAll(async () => {
  const url = new URL(process.env.TEST_DATABASE_URL ?? '')
  expect(['localhost', '127.0.0.1']).toContain(url.hostname)
  expect(url.pathname).toMatch(/^\/(codex_testarudo_test_|avoqado_(?:[a-z0-9]+|cambio_r5)_test_)/)
  await prisma.organization.create({ data: { id: fixture, name: fixture, email: `${fixture}@example.test`, phone: '5500000000' } })
  await prisma.venue.create({ data: { id: venueId, organizationId: fixture, name: fixture, slug: fixture } })
  staffId = (await prisma.staff.create({ data: { email: `${fixture}@staff.test`, firstName: 'Prueba', lastName: 'Abono' } })).id
  const categoria = await prisma.menuCategory.create({ data: { venueId, name: 'Comida', slug: `comida-${venueId}` } })
  panId = (await prisma.product.create({ data: { venueId, categoryId: categoria.id, name: 'Pan', sku: 'D3-PAN', price: 50 } })).id
  quesoId = (
    await prisma.product.create({
      data: { venueId, categoryId: categoria.id, name: 'Queso', sku: 'D3-QUESO', price: 100, soldByWeight: true },
    })
  ).id
  chicleId = (await prisma.product.create({ data: { venueId, categoryId: categoria.id, name: 'Chicle', sku: 'D3-CHICLE', price: 2 } })).id
  ;(socketManager.getServer as jest.Mock).mockReturnValue({ sockets: { sockets: new Map() }, to: () => ({ emit: jest.fn() }) })
})

afterAll(async () => {
  await prisma.terminalPaymentRequest.deleteMany({ where: { venueId } })
  await prisma.orderServiceCharge.deleteMany({ where: { order: { venueId } } })
  await prisma.serviceCharge.deleteMany({ where: { venueId } })
  await prisma.payment.deleteMany({ where: { venueId } })
  await prisma.activityLog.deleteMany({ where: { venueId } })
  await prisma.orderAction.deleteMany({ where: { order: { venueId } } })
  await prisma.orderDiscount.deleteMany({ where: { order: { venueId } } })
  await prisma.orderItem.deleteMany({ where: { order: { venueId } } })
  await prisma.modifierGroup.deleteMany({ where: { venueId } })
  await prisma.order.deleteMany({ where: { venueId } })
  await prisma.product.deleteMany({ where: { venueId } })
  await prisma.menuCategory.deleteMany({ where: { venueId } })
  if (staffId) await prisma.staff.deleteMany({ where: { id: staffId } })
  await prisma.venue.deleteMany({ where: { id: venueId } })
  await prisma.organization.deleteMany({ where: { id: fixture } })
})

/** Una cuenta de $100 con dos renglones de $50. */
async function cuenta() {
  const orden = await prisma.order.create({
    data: {
      venueId,
      orderNumber: `${fixture}-${randomUUID().slice(0, 8)}`,
      subtotal: new Prisma.Decimal(100),
      taxAmount: new Prisma.Decimal(0),
      total: new Prisma.Decimal(100),
      remainingBalance: new Prisma.Decimal(100),
    } as Prisma.OrderUncheckedCreateInput,
  })
  for (let i = 0; i < 2; i++) {
    await prisma.orderItem.create({
      data: {
        orderId: orden.id,
        productName: `Artículo ${i + 1}`,
        quantity: 1,
        unitPrice: new Prisma.Decimal(50),
        taxAmount: new Prisma.Decimal(0),
        total: new Prisma.Decimal(50),
      } as Prisma.OrderItemUncheckedCreateInput,
    })
  }
  const items = await prisma.orderItem.findMany({ where: { orderId: orden.id }, select: { id: true }, orderBy: { id: 'asc' } })
  return { id: orden.id, version: orden.version, itemIds: items.map(i => i.id) }
}

/** El abono: un cobro COMPLETED, como lo deja la caja (la cabecera la mueve el registro; aquí sólo importa el cobro). */
async function abonar(orderId: string, monto = 30, extra: Partial<Prisma.PaymentUncheckedCreateInput> = {}) {
  await prisma.payment.create({
    data: {
      venueId,
      orderId,
      amount: new Prisma.Decimal(monto),
      method: 'CASH',
      status: 'COMPLETED',
      feePercentage: new Prisma.Decimal(0),
      feeAmount: new Prisma.Decimal(0),
      netAmount: new Prisma.Decimal(monto),
      ...extra,
    } as Prisma.PaymentUncheckedCreateInput,
  })
  await prisma.order.update({
    where: { id: orderId },
    data: { paymentStatus: 'PARTIAL', paidAmount: new Prisma.Decimal(monto), remainingBalance: new Prisma.Decimal(100 - monto) },
  })
}

/** Devuelve el abono: reabierto (D19, vuelve a deberse) o sin reabrir (por artículos, o de antes de D19). */
async function devolver(orderId: string, monto = 30, reabrir = true) {
  await prisma.payment.create({
    data: {
      venueId,
      orderId,
      type: 'REFUND',
      amount: new Prisma.Decimal(-monto),
      method: 'CASH',
      status: 'COMPLETED',
      feePercentage: new Prisma.Decimal(0),
      feeAmount: new Prisma.Decimal(0),
      netAmount: new Prisma.Decimal(-monto),
      ...(reabrir ? { reopenedAmount: new Prisma.Decimal(monto) } : {}),
    } as Prisma.PaymentUncheckedCreateInput,
  })
  // Como D19 (`saldoReabiertoAlReembolsar`): lo que se vuelve a deber baja lo pagado de la cabecera, que sigue PARTIAL.
  if (reabrir)
    await prisma.order.update({
      where: { id: orderId },
      data: { paidAmount: { decrement: monto }, remainingBalance: { increment: monto } },
    })
}

async function foto(orderId: string) {
  const o = await prisma.order.findUniqueOrThrow({ where: { id: orderId }, include: { items: { orderBy: { id: 'asc' } } } })
  return {
    total: Number(o.total),
    version: o.version,
    renglones: o.items.map(i => ({
      id: i.id,
      cantidad: i.quantity,
      peso: i.weightQuantity == null ? null : Number(i.weightQuantity),
      total: Number(i.total),
      cortesia: i.isCortesia,
    })),
  }
}

/** Una cuenta con un renglón suelto por importe (sin producto), para armar casos con montos exactos. */
async function cuentaDe(...importes: number[]) {
  const total = importes.reduce((a, b) => a + b, 0)
  const orden = await prisma.order.create({
    data: {
      venueId,
      orderNumber: `${fixture}-${randomUUID().slice(0, 8)}`,
      subtotal: new Prisma.Decimal(total),
      taxAmount: new Prisma.Decimal(0),
      total: new Prisma.Decimal(total),
      remainingBalance: new Prisma.Decimal(total),
    } as Prisma.OrderUncheckedCreateInput,
  })
  for (const importe of importes)
    await prisma.orderItem.create({
      data: {
        orderId: orden.id,
        productName: `Artículo de ${importe}`,
        quantity: 1,
        unitPrice: new Prisma.Decimal(importe),
        taxAmount: new Prisma.Decimal(0),
        total: new Prisma.Decimal(importe),
      } as Prisma.OrderItemUncheckedCreateInput,
    })
  return orden
}

const regalar = (orden: { id: string }, itemIds: string[]) => compItems(venueId, orden.id, { itemIds, reason: 'prueba', staffId })
const anular = (orden: { id: string; version: number; itemIds: string[] }) =>
  voidItems(venueId, orden.id, { itemIds: [orden.itemIds[0]], reason: 'prueba', staffId, expectedVersion: orden.version })
const quitar = (orden: { id: string; version: number; itemIds: string[] }) =>
  removeOrderItem(venueId, orden.id, orden.itemIds[0], orden.version)

describe('D3: con un abono, la TPV no quita ni regala productos', () => {
  it.each([
    ['la cortesía de un renglón', (o: Awaited<ReturnType<typeof cuenta>>) => regalar(o, [o.itemIds[0]])],
    ['la cortesía de toda la cuenta', (o: Awaited<ReturnType<typeof cuenta>>) => regalar(o, [])],
    ['quitar un producto', quitar],
    ['anular un producto', anular],
  ])('%s se rechaza con «primero devuelve el pago» y la cuenta queda igual', async (_caso, accion) => {
    const o = await cuenta()
    await abonar(o.id)
    const antes = await foto(o.id)
    await expect(accion(o)).rejects.toMatchObject({ statusCode: 400, code: 'CUENTA_CON_ABONO', message: CON_ABONO })
    expect(await foto(o.id)).toEqual(antes)
  })

  it.each([
    ['la cortesía de un renglón', (o: Awaited<ReturnType<typeof cuenta>>) => regalar(o, [o.itemIds[0]])],
    ['quitar un producto', quitar],
    ['anular un producto', anular],
  ])('%s vuelve a dejar con el abono devuelto y reabierto', async (_caso, accion) => {
    const o = await cuenta()
    await abonar(o.id)
    await devolver(o.id)
    await expect(accion(o)).resolves.toBeDefined()
  })

  it('con el pago devuelto SIN reabrir la cuenta, el texto dice que se cobre tal como está', async () => {
    const o = await cuenta()
    await abonar(o.id)
    await devolver(o.id, 30, false)
    await expect(regalar(o, [o.itemIds[0]])).rejects.toMatchObject({ statusCode: 400, code: 'CUENTA_CON_ABONO', message: DEVUELTO })
  })

  it('con la terminal cobrando la cuenta (sin abono) tampoco: espera a que termine', async () => {
    const o = await cuenta()
    await prisma.terminalPaymentRequest.create({
      data: {
        requestId: randomUUID(),
        venueId,
        terminalId: `${fixture}-t-${randomUUID().slice(0, 8)}`,
        orderId: o.id,
        amountCents: 10000,
        status: 'PENDING',
        expiresAt: new Date(Date.now() + 60_000),
        deliveryProvenance: { deliveries: [] },
      },
    })
    const antes = await foto(o.id)
    await expect(regalar(o, [o.itemIds[0]])).rejects.toMatchObject({
      statusCode: 409,
      message: 'Hay un cobro con tarjeta en curso en la terminal para esta cuenta: espera a que termine para quitar o regalar productos.',
    })
    await expect(quitar(o)).rejects.toMatchObject({ statusCode: 409 })
    expect(await foto(o.id)).toEqual(antes)
  })

  // Codex r8 #5 de la publicación: «Cortesía en la cuenta» del POS (COMP_ORDER de la cola) tampoco regala mientras la terminal cobra el
  // importe anterior; con #897 la cola lo reintenta en vez de mandarlo a cuarentena.
  it('«Cortesía en la cuenta» del POS con la terminal cobrando también espera (409, la cuenta intacta)', async () => {
    const o = await cuenta()
    await prisma.terminalPaymentRequest.create({
      data: {
        requestId: randomUUID(),
        venueId,
        terminalId: `${fixture}-t-${randomUUID().slice(0, 8)}`,
        orderId: o.id,
        amountCents: 10000,
        status: 'PENDING',
        expiresAt: new Date(Date.now() + 60_000),
        deliveryProvenance: { deliveries: [] },
      },
    })
    const antes = await foto(o.id)
    await expect(compWholeOrder({ venueId, orderId: o.id, reason: 'prueba', staffId })).rejects.toMatchObject({
      statusCode: 409,
      code: 'ORDER_CANCEL_BLOCKED_BY_TERMINAL_CHARGE',
    })
    expect(await foto(o.id)).toEqual(antes)
  })

  it('regresión: sin abono, la cortesía, quitar y anular siguen como hoy', async () => {
    const a = await cuenta()
    await regalar(a, [a.itemIds[0]])
    expect((await foto(a.id)).renglones[0].cortesia).toBe(true)
    const b = await cuenta()
    await quitar(b)
    expect((await foto(b.id)).renglones).toHaveLength(1)
    const c = await cuenta()
    await anular(c)
    expect((await foto(c.id)).total).toBe(50)
  })
})

describe('D3 (Codex r1 #2): la cortesía del POS, el MCP y la cola leen los cobros registrados, no sólo la cabecera', () => {
  it('con un cobro registrado y la cabecera todavía en PENDING (vales, cuentas viejas), la cortesía se rechaza', async () => {
    const o = await cuenta()
    await abonar(o.id)
    await prisma.order.update({ where: { id: o.id }, data: { paymentStatus: 'PENDING' } })
    const antes = await foto(o.id)
    await expect(compOrderItem({ venueId, orderId: o.id, itemId: o.itemIds[0], reason: 'prueba', staffId })).rejects.toMatchObject({
      statusCode: 400,
      code: 'CUENTA_CON_ABONO',
      message: CON_ABONO,
    })
    await expect(compWholeOrder({ venueId, orderId: o.id, reason: 'prueba', staffId })).rejects.toMatchObject({ code: 'CUENTA_CON_ABONO' })
    expect(await foto(o.id)).toEqual(antes)
  })

  it('con el abono devuelto y reabierto (cabecera PARTIAL con pagado $0), la cortesía del POS vuelve a dejar (Codex r2 #4)', async () => {
    const o = await cuenta()
    await abonar(o.id)
    await devolver(o.id)
    await compOrderItem({ venueId, orderId: o.id, itemId: o.itemIds[0], reason: 'prueba', staffId })
    expect((await foto(o.id)).renglones[0].cortesia).toBe(true)
  })

  it('una cuenta vieja con el pago sólo en la cabecera (PARTIAL $70, sin cobros) sigue sin cortesía (Codex r3 #5)', async () => {
    const o = await cuenta()
    await prisma.order.update({ where: { id: o.id }, data: { paymentStatus: 'PARTIAL', paidAmount: new Prisma.Decimal(70) } })
    const antes = await foto(o.id)
    await expect(compOrderItem({ venueId, orderId: o.id, itemId: o.itemIds[0], reason: 'prueba', staffId })).rejects.toMatchObject({
      statusCode: 400,
      message: 'No se puede dar cortesía en una orden ya pagada',
    })
    expect(await foto(o.id)).toEqual(antes)
  })

  it('con el abono devuelto y reabierto, «Quitar» el cargo por servicio vuelve a dejar (Codex r3 #4)', async () => {
    const o = await cuenta()
    const cargo = await prisma.orderServiceCharge.create({
      data: { orderId: o.id, name: 'Servicio', type: 'FIXED_AMOUNT', value: new Prisma.Decimal(20), amount: new Prisma.Decimal(20) },
    })
    await abonar(o.id)
    await devolver(o.id)
    await removeServiceCharge(venueId, o.id, cargo.id, staffId)
    expect(await prisma.orderServiceCharge.count({ where: { id: cargo.id } })).toBe(0)
  })

  it('«Cortesía» de UN producto sobre una cuenta con abono dice «primero devuelve el pago», no «orden ya pagada» (hz:518a5782:D11)', async () => {
    const o = await cuenta()
    await abonar(o.id)
    const antes = await foto(o.id)
    await expect(compOrderItem({ venueId, orderId: o.id, itemId: o.itemIds[0], reason: 'prueba', staffId })).rejects.toMatchObject({
      statusCode: 400,
      code: 'CUENTA_CON_ABONO',
      message: CON_ABONO,
    })
    expect(await foto(o.id)).toEqual(antes)
  })

  it('poner o quitar un cargo por servicio con abono dice «primero devuelve el pago», no «orden ya pagada» (hz:518a5782:D11)', async () => {
    const o = await cuenta()
    const cargo = await prisma.orderServiceCharge.create({
      data: { orderId: o.id, name: 'Servicio', type: 'FIXED_AMOUNT', value: new Prisma.Decimal(20), amount: new Prisma.Decimal(20) },
    })
    const regla = await prisma.serviceCharge.create({
      data: { venueId, name: 'Descorche', type: 'FIXED_AMOUNT', value: new Prisma.Decimal(20) },
    })
    await abonar(o.id)
    const rechazo = { statusCode: 400, code: 'CUENTA_CON_ABONO', message: CARGOS_CON_ABONO }
    await expect(removeServiceCharge(venueId, o.id, cargo.id, staffId)).rejects.toMatchObject(rechazo)
    await expect(applyServiceCharge(venueId, o.id, regla.id, staffId)).rejects.toMatchObject(rechazo)
    expect((await prisma.orderServiceCharge.findMany({ where: { orderId: o.id } })).map(c => c.id)).toEqual([cargo.id])
  })

  it('una cuenta vieja con el pago sólo en la cabecera sigue sin poder tocar sus cargos (hz:518a5782:D11)', async () => {
    const o = await cuenta()
    const cargo = await prisma.orderServiceCharge.create({
      data: { orderId: o.id, name: 'Servicio', type: 'FIXED_AMOUNT', value: new Prisma.Decimal(20), amount: new Prisma.Decimal(20) },
    })
    await prisma.order.update({ where: { id: o.id }, data: { paymentStatus: 'PARTIAL', paidAmount: new Prisma.Decimal(70) } })
    await expect(removeServiceCharge(venueId, o.id, cargo.id, staffId)).rejects.toMatchObject({
      statusCode: 400,
      message: 'No se puede modificar una orden ya pagada',
    })
    expect(await prisma.orderServiceCharge.count({ where: { id: cargo.id } })).toBe(1)
  })

  // Codex r1 #1: devolver el dinero de una venta cerrada no la reabre, así que «primero devuelve el pago» mandaría a devolver para nada.
  it('una cuenta pagada completa sigue diciendo «orden ya pagada» en la cortesía y en el cargo (hz:518a5782:D11)', async () => {
    const o = await cuenta()
    const cargo = await prisma.orderServiceCharge.create({
      data: { orderId: o.id, name: 'Servicio', type: 'FIXED_AMOUNT', value: new Prisma.Decimal(20), amount: new Prisma.Decimal(20) },
    })
    await abonar(o.id, 100)
    await prisma.order.update({ where: { id: o.id }, data: { paymentStatus: 'PAID' } })
    await expect(compOrderItem({ venueId, orderId: o.id, itemId: o.itemIds[0], reason: 'prueba', staffId })).rejects.toMatchObject({
      statusCode: 400,
      message: 'No se puede dar cortesía en una orden ya pagada',
    })
    await expect(removeServiceCharge(venueId, o.id, cargo.id, staffId)).rejects.toMatchObject({
      statusCode: 400,
      message: 'No se puede modificar una orden ya pagada',
    })
  })

  // Codex r1 #2: devolución que no reabre (por artículos): el texto habla del cargo, no de descuentos.
  it('con el pago devuelto que sigue aplicado, el rechazo del cargo habla de cargos (hz:518a5782:D11)', async () => {
    const o = await cuenta()
    const cargo = await prisma.orderServiceCharge.create({
      data: { orderId: o.id, name: 'Servicio', type: 'FIXED_AMOUNT', value: new Prisma.Decimal(20), amount: new Prisma.Decimal(20) },
    })
    await abonar(o.id)
    await devolver(o.id, 30, false)
    await expect(removeServiceCharge(venueId, o.id, cargo.id, staffId)).rejects.toMatchObject({
      statusCode: 400,
      code: 'CUENTA_CON_ABONO',
      message: CARGOS_DEVUELTO,
    })
  })

  describe('el cargo automático al bajar «Comensales» (Codex r2 #2, r3 #2)', () => {
    async function cuentaConCargoAutomatico() {
      const o = await cuenta()
      const regla = await prisma.serviceCharge.create({
        data: {
          venueId,
          name: 'Servicio 4+',
          type: 'FIXED_AMOUNT',
          value: new Prisma.Decimal(20),
          autoApplyMinCovers: 4,
          updatedAt: new Date(0),
        },
      })
      // Como lo deja el cargo automático: la fila y la cabecera con el cargo (la puerta de «D» compara la cabecera).
      await prisma.order.update({
        where: { id: o.id },
        data: { covers: 2, serviceChargeAmount: new Prisma.Decimal(20), total: new Prisma.Decimal(120) },
      })
      const cargo = await prisma.orderServiceCharge.create({
        data: {
          orderId: o.id,
          serviceChargeId: regla.id,
          name: regla.name,
          type: 'FIXED_AMOUNT',
          value: new Prisma.Decimal(20),
          amount: new Prisma.Decimal(20),
          isAutomatic: true,
        },
      })
      return { o, regla, cargo }
    }
    afterEach(() => prisma.serviceCharge.updateMany({ where: { venueId }, data: { active: false } }))

    it('regresión: sin cobros, bajar de 4 comensales quita el cargo automático', async () => {
      const { o, cargo } = await cuentaConCargoAutomatico()
      await syncAutomaticServiceCharges(venueId, o.id)
      expect(await prisma.orderServiceCharge.count({ where: { id: cargo.id } })).toBe(0)
    })

    it('con un cobro registrado que la cabecera aún no refleja, el cargo automático se queda', async () => {
      const { o, cargo } = await cuentaConCargoAutomatico()
      await prisma.payment.create({
        data: {
          venueId,
          orderId: o.id,
          amount: new Prisma.Decimal(110),
          method: 'CASH',
          status: 'COMPLETED',
          feePercentage: new Prisma.Decimal(0),
          feeAmount: new Prisma.Decimal(0),
          netAmount: new Prisma.Decimal(110),
        } as Prisma.PaymentUncheckedCreateInput,
      })
      expect(await syncAutomaticServiceCharges(venueId, o.id)).toBeNull()
      expect(await prisma.orderServiceCharge.count({ where: { id: cargo.id } })).toBe(1)
    })

    it('con la terminal cobrando la cuenta, quitar el cargo automático espera (409, «D») y el cargo se queda', async () => {
      const { o, cargo } = await cuentaConCargoAutomatico()
      await prisma.terminalPaymentRequest.create({
        data: {
          requestId: randomUUID(),
          venueId,
          terminalId: `${fixture}-t-${randomUUID().slice(0, 8)}`,
          orderId: o.id,
          amountCents: 12000,
          status: 'PENDING',
          expiresAt: new Date(Date.now() + 60_000),
          deliveryProvenance: { deliveries: [] },
        },
      })
      await expect(syncAutomaticServiceCharges(venueId, o.id)).rejects.toMatchObject({ statusCode: 409, message: BAJARIA_CON_TERMINAL })
      expect(await prisma.orderServiceCharge.count({ where: { id: cargo.id } })).toBe(1)
    })
  })

  it('quitar el cargo por servicio con la terminal cobrando la cuenta se rechaza (Codex r2 #2)', async () => {
    const o = await cuenta()
    const cargo = await prisma.orderServiceCharge.create({
      data: { orderId: o.id, name: 'Servicio', type: 'FIXED_AMOUNT', value: new Prisma.Decimal(20), amount: new Prisma.Decimal(20) },
    })
    await prisma.order.update({
      where: { id: o.id },
      data: { serviceChargeAmount: new Prisma.Decimal(20), total: new Prisma.Decimal(120) },
    })
    await prisma.terminalPaymentRequest.create({
      data: {
        requestId: randomUUID(),
        venueId,
        terminalId: `${fixture}-t-${randomUUID().slice(0, 8)}`,
        orderId: o.id,
        amountCents: 12000,
        status: 'PENDING',
        expiresAt: new Date(Date.now() + 60_000),
        deliveryProvenance: { deliveries: [] },
      },
    })
    await expect(removeServiceCharge(venueId, o.id, cargo.id, staffId)).rejects.toMatchObject({
      statusCode: 409,
      message: BAJARIA_CON_TERMINAL,
    })
    expect(await prisma.orderServiceCharge.count({ where: { id: cargo.id } })).toBe(1)
  })

  it('regresión: sin abono, la cortesía del POS sigue como hoy', async () => {
    const o = await cuenta()
    await compOrderItem({ venueId, orderId: o.id, itemId: o.itemIds[0], reason: 'prueba', staffId })
    expect((await foto(o.id)).renglones[0].cortesia).toBe(true)
  })
})

describe('D3: el carrito completo de la TPV (PATCH) con un abono', () => {
  /** Una cuenta con 2 panes en un renglón con llave (como lo manda la TPV ≥ 1.4). */
  async function cuentaConPanes() {
    const orden = await prisma.order.create({
      data: {
        venueId,
        orderNumber: `${fixture}-${randomUUID().slice(0, 8)}`,
        subtotal: new Prisma.Decimal(0),
        taxAmount: new Prisma.Decimal(0),
        total: new Prisma.Decimal(0),
        remainingBalance: new Prisma.Decimal(0),
      } as Prisma.OrderUncheckedCreateInput,
    })
    const llave = `d3-${randomUUID()}`
    await addItemsToOrder(venueId, orden.id, [{ productId: panId, quantity: 2, externalId: llave }], orden.version)
    return { id: orden.id, llave }
  }
  const carrito = async (o: { id: string; llave: string }, cantidad: number) => {
    const { version } = await prisma.order.findUniqueOrThrow({ where: { id: o.id }, select: { version: true } })
    return addItemsToOrder(venueId, o.id, [{ productId: panId, quantity: cantidad, externalId: o.llave }], version)
  }

  it('bajar de 2 a 1 se rechaza y nada cambia', async () => {
    const o = await cuentaConPanes()
    await abonar(o.id)
    const antes = await foto(o.id)
    await expect(carrito(o, 1)).rejects.toMatchObject({ statusCode: 400, code: 'CUENTA_CON_ABONO', message: CON_ABONO })
    expect(await foto(o.id)).toEqual(antes)
  })

  it('reenviar el mismo carrito (misma cantidad) pasa', async () => {
    const o = await cuentaConPanes()
    await abonar(o.id)
    await expect(carrito(o, 2)).resolves.toBeDefined()
    expect((await foto(o.id)).renglones[0].cantidad).toBe(2)
  })

  it('si el precio bajó, subir de 2 a 3 pasa: lo cobrado conserva su precio y la pieza nueva va al de hoy (Codex r3 #3)', async () => {
    const o = await cuentaConPanes()
    await abonar(o.id, 30)
    await prisma.product.update({ where: { id: panId }, data: { price: 30 } })
    try {
      await expect(carrito(o, 3)).resolves.toBeDefined()
      expect((await foto(o.id)).total).toBe(130)
    } finally {
      await prisma.product.update({ where: { id: panId }, data: { price: 50 } })
    }
  })

  it('si el precio bajó en el catálogo, reenviar el mismo carrito pasa y conserva lo cobrado (Codex r1 #3, r2 #1)', async () => {
    const o = await cuentaConPanes()
    await abonar(o.id, 90)
    await prisma.product.update({ where: { id: panId }, data: { price: 40 } })
    try {
      await expect(carrito(o, 2)).resolves.toBeDefined()
      expect((await foto(o.id)).total).toBe(100)
    } finally {
      await prisma.product.update({ where: { id: panId }, data: { price: 50 } })
    }
  })

  it('reenviar lo mismo y agregar un producto nuevo pasa (Codex r1 #3)', async () => {
    const o = await cuentaConPanes()
    await abonar(o.id)
    const { version } = await prisma.order.findUniqueOrThrow({ where: { id: o.id }, select: { version: true } })
    await addItemsToOrder(
      venueId,
      o.id,
      [
        { productId: panId, quantity: 2, externalId: o.llave },
        { productId: panId, quantity: 1, externalId: `d3-${randomUUID()}` },
      ],
      version,
    )
    expect((await foto(o.id)).total).toBe(150)
  })

  it('bajar el peso de una pesada se rechaza aunque el importe no baje (Codex r1 #4)', async () => {
    const orden = await prisma.order.create({
      data: {
        venueId,
        orderNumber: `${fixture}-${randomUUID().slice(0, 8)}`,
        subtotal: new Prisma.Decimal(0),
        taxAmount: new Prisma.Decimal(0),
        total: new Prisma.Decimal(0),
        remainingBalance: new Prisma.Decimal(0),
      } as Prisma.OrderUncheckedCreateInput,
    })
    const llave = `d3-${randomUUID()}`
    await addItemsToOrder(venueId, orden.id, [{ productId: quesoId, quantity: 1, weightQuantity: 1, externalId: llave }], orden.version)
    await abonar(orden.id)
    await prisma.product.update({ where: { id: quesoId }, data: { price: 200 } })
    try {
      const antes = await foto(orden.id)
      const { version } = await prisma.order.findUniqueOrThrow({ where: { id: orden.id }, select: { version: true } })
      await expect(
        addItemsToOrder(venueId, orden.id, [{ productId: quesoId, quantity: 1, weightQuantity: 0.5, externalId: llave }], version),
      ).rejects.toMatchObject({ statusCode: 400, code: 'CUENTA_CON_ABONO' })
      expect(await foto(orden.id)).toEqual(antes)
    } finally {
      await prisma.product.update({ where: { id: quesoId }, data: { price: 100 } })
    }
  })

  it('subir de 2 a 3 pasa (agregar sigue igual)', async () => {
    const o = await cuentaConPanes()
    await abonar(o.id)
    await carrito(o, 3)
    expect((await foto(o.id)).total).toBe(150)
  })

  /**
   * Un % de cuenta guardado con un importe que el recálculo del carrito va a subir: simula el caso de Codex r4 #2 (un descuento por
   * categoría que, tras mover un producto a esa categoría, alcanza a más renglones). Lo que importa es que el recálculo BAJA el total.
   */
  async function descuentoQueVaASubir(orderId: string) {
    await prisma.orderDiscount.create({
      data: { orderId, type: 'PERCENTAGE', name: 'Prueba 50 %', value: new Prisma.Decimal(50), amount: new Prisma.Decimal(0) },
    })
  }

  it('#2 (Codex r4, «B»): con un abono, un reenvío cuyo recálculo dejaría la cuenta debajo de lo cobrado se rechaza y nada cambia', async () => {
    const o = await cuentaConPanes()
    await descuentoQueVaASubir(o.id)
    await abonar(o.id, 80)
    const antes = await foto(o.id)
    await expect(carrito(o, 2)).rejects.toMatchObject({
      statusCode: 400,
      code: 'CUENTA_CON_ABONO',
      message: EN_LO_COBRADO_O_DEBAJO,
    })
    expect(await foto(o.id)).toEqual(antes)
  })

  it('#2 (Codex r4, «B»): con un abono, una RONDA nueva cuyo recálculo dejaría la cuenta debajo de lo cobrado también se rechaza', async () => {
    const o = await cuentaConPanes()
    await descuentoQueVaASubir(o.id)
    await abonar(o.id, 80)
    const antes = await foto(o.id)
    const { version } = await prisma.order.findUniqueOrThrow({ where: { id: o.id }, select: { version: true } })
    await expect(
      addItemsToOrder(venueId, o.id, [{ productId: panId, quantity: 1, externalId: `d3-${randomUUID()}` }], version, true),
    ).rejects.toMatchObject({ statusCode: 400, code: 'CUENTA_CON_ABONO' })
    expect(await foto(o.id)).toEqual(antes)
  })

  it('«B»: con un abono, un recálculo que baja la cuenta sin pasar de lo cobrado entra (es del motor de descuentos, Codex r5 #2)', async () => {
    const o = await cuentaConPanes()
    await descuentoQueVaASubir(o.id)
    await abonar(o.id, 30)
    await expect(carrito(o, 2)).resolves.toBeDefined()
    expect((await foto(o.id)).total).toBe(50)
  })

  it('#4 (Codex r5): con un abono que trajo propina (el cobro guarda el total con ella), reenviar el mismo carrito entra', async () => {
    const o = await cuentaConPanes()
    await abonar(o.id, 30, { tipAmount: new Prisma.Decimal(20) })
    await prisma.order.update({ where: { id: o.id }, data: { total: new Prisma.Decimal(120) } })
    await expect(carrito(o, 2)).resolves.toBeDefined()
    expect((await foto(o.id)).total).toBe(100)
  })

  it('regresión: sin abono, el mismo recálculo baja el total como hoy', async () => {
    const o = await cuentaConPanes()
    await descuentoQueVaASubir(o.id)
    await expect(carrito(o, 2)).resolves.toBeDefined()
    expect((await foto(o.id)).total).toBe(50)
  })

  // D3 «A» (founder, 8-dic; Codex r4 #3, r5 #6, r6 #7, r7 #4, r8 #3): con abono, la pesada ya guardada no sube de peso.
  it('#3 (Codex r4, «A»): con abono, subir el peso de una pesada (aunque el precio haya bajado) se rechaza y nada cambia', async () => {
    const orden = await prisma.order.create({
      data: {
        venueId,
        orderNumber: `${fixture}-${randomUUID().slice(0, 8)}`,
        subtotal: new Prisma.Decimal(0),
        taxAmount: new Prisma.Decimal(0),
        total: new Prisma.Decimal(0),
        remainingBalance: new Prisma.Decimal(0),
      } as Prisma.OrderUncheckedCreateInput,
    })
    const llave = `d3-${randomUUID()}`
    await addItemsToOrder(venueId, orden.id, [{ productId: quesoId, quantity: 1, weightQuantity: 1, externalId: llave }], orden.version)
    await abonar(orden.id, 90)
    await prisma.product.update({ where: { id: quesoId }, data: { price: 80 } })
    try {
      const { version } = await prisma.order.findUniqueOrThrow({ where: { id: orden.id }, select: { version: true } })
      const antes = await foto(orden.id)
      await expect(
        addItemsToOrder(venueId, orden.id, [{ productId: quesoId, quantity: 1, weightQuantity: 1.1, externalId: llave }], version),
      ).rejects.toMatchObject(PESADA_RECHAZADA)
      expect(await foto(orden.id)).toEqual(antes)
    } finally {
      await prisma.product.update({ where: { id: quesoId }, data: { price: 100 } })
    }
  })

  it('#6 (Codex r5, «A»): una pesada guardada por otro camino, con abono, no sube de peso: se rechaza y nada cambia', async () => {
    const orden = await prisma.order.create({
      data: {
        venueId,
        orderNumber: `${fixture}-${randomUUID().slice(0, 8)}`,
        subtotal: new Prisma.Decimal(0),
        taxAmount: new Prisma.Decimal(0),
        total: new Prisma.Decimal(0),
        remainingBalance: new Prisma.Decimal(0),
      } as Prisma.OrderUncheckedCreateInput,
    })
    const llave = `d3-${randomUUID()}`
    await prisma.product.update({ where: { id: quesoId }, data: { price: 100.5 } })
    try {
      await addItemsToOrder(
        venueId,
        orden.id,
        [{ productId: quesoId, quantity: 1, weightQuantity: 0.57, externalId: llave }],
        orden.version,
      )
      // Como lo deja el servicio móvil: el mismo renglón, un centavo abajo del redondeo de la TPV.
      const renglon = await prisma.orderItem.findFirstOrThrow({ where: { orderId: orden.id } })
      await prisma.orderItem.update({ where: { id: renglon.id }, data: { total: new Prisma.Decimal(57.28) } })
      await prisma.order.update({
        where: { id: orden.id },
        data: { subtotal: new Prisma.Decimal(57.28), total: new Prisma.Decimal(57.28) },
      })
      await abonar(orden.id, 20)
      const { version } = await prisma.order.findUniqueOrThrow({ where: { id: orden.id }, select: { version: true } })
      const antes = await foto(orden.id)
      await expect(
        addItemsToOrder(venueId, orden.id, [{ productId: quesoId, quantity: 1, weightQuantity: 1, externalId: llave }], version),
      ).rejects.toMatchObject(PESADA_RECHAZADA)
      expect(await foto(orden.id)).toEqual(antes)
    } finally {
      await prisma.product.update({ where: { id: quesoId }, data: { price: 100 } })
    }
  })

  it('regresión: sin abono, bajar de 2 a 1 sigue como hoy', async () => {
    const o = await cuentaConPanes()
    await carrito(o, 1)
    expect((await foto(o.id)).total).toBe(50)
  })
})

/** Un cobro registrado que la cabecera todavía no refleja (cripto con el cierre fallido, vales): la cuenta sigue en PENDING. */
async function cobroSinCabecera(orderId: string, monto = 60) {
  await prisma.payment.create({
    data: {
      venueId,
      orderId,
      amount: new Prisma.Decimal(monto),
      method: 'CASH',
      status: 'COMPLETED',
      feePercentage: new Prisma.Decimal(0),
      feeAmount: new Prisma.Decimal(0),
      netAmount: new Prisma.Decimal(monto),
    } as Prisma.PaymentUncheckedCreateInput,
  })
}
async function terminalCobrando(orderId: string) {
  await prisma.terminalPaymentRequest.create({
    data: {
      requestId: randomUUID(),
      venueId,
      terminalId: `${fixture}-t-${randomUUID().slice(0, 8)}`,
      orderId,
      amountCents: 12000,
      status: 'PENDING',
      expiresAt: new Date(Date.now() + 60_000),
      deliveryProvenance: { deliveries: [] },
    },
  })
}

describe('D3 (Codex r4): separar, fusionar y comensales', () => {
  it('#1 «Separar cuenta» con un cobro registrado y la cabecera en PENDING se rechaza y nada cambia', async () => {
    const o = await cuenta()
    await cobroSinCabecera(o.id)
    const antes = await foto(o.id)
    await expect(splitOrderItems(venueId, o.id, [o.itemIds[0]], staffId)).rejects.toMatchObject({
      statusCode: 400,
      message: CUENTA_CON_COBRO_SIN_SEPARAR, // hz:26a49023:D7: la cuenta todavía debe
    })
    expect(await foto(o.id)).toEqual(antes)
  })

  it('#1 «Dividir por puesto» con un cobro registrado y la cabecera en PENDING se rechaza', async () => {
    const o = await cuenta()
    await cobroSinCabecera(o.id)
    await expect(splitOrderBySeat(venueId, o.id, staffId)).rejects.toMatchObject({
      statusCode: 400,
      message: CUENTA_CON_COBRO_SIN_DIVIDIR,
    })
  })

  it('#1 «Fusionar» con un cobro registrado en la cuenta origen (cabecera en PENDING) se rechaza y nada cambia', async () => {
    const destino = await cuenta()
    const origen = await cuenta()
    await cobroSinCabecera(origen.id)
    const [antesDestino, antesOrigen] = [await foto(destino.id), await foto(origen.id)]
    await expect(mergeOrders(venueId, destino.id, origen.id, staffId)).rejects.toMatchObject({
      statusCode: 400,
      message: 'La cuenta origen ya tiene pagos; no se puede fusionar. Cobra lo que falte de cada una por separado.',
    })
    expect(await foto(destino.id)).toEqual(antesDestino)
    expect(await foto(origen.id)).toEqual(antesOrigen)
  })

  it('#1 (Codex r5) «Separar cuenta» con la terminal cobrando la cuenta espera (409) y nada cambia', async () => {
    const o = await cuenta()
    await terminalCobrando(o.id)
    const antes = await foto(o.id)
    await expect(splitOrderItems(venueId, o.id, [o.itemIds[0]], staffId)).rejects.toMatchObject({
      statusCode: 409,
      code: 'ORDER_CANCEL_BLOCKED_BY_TERMINAL_CHARGE',
      message: BAJARIA_CON_TERMINAL,
    })
    expect(await foto(o.id)).toEqual(antes)
  })

  // «D»: la cuenta que se QUEDA sólo sube (decisión G3); la que desaparece sigue esperando a la terminal, después de los definitivos.
  it('«Fusionar» con la terminal cobrando la cuenta que DESAPARECE espera (409) y nada cambia', async () => {
    const destino = await cuenta()
    const origen = await cuenta()
    await terminalCobrando(origen.id)
    const [antesDestino, antesOrigen] = [await foto(destino.id), await foto(origen.id)]
    await expect(mergeOrders(venueId, destino.id, origen.id, staffId)).rejects.toMatchObject({
      statusCode: 409,
      code: 'ORDER_CANCEL_BLOCKED_BY_TERMINAL_CHARGE',
    })
    expect(await foto(destino.id)).toEqual(antesDestino)
    expect(await foto(origen.id)).toEqual(antesOrigen)
  })

  it('«Fusionar» con la terminal cobrando la cuenta que se QUEDA entra (sólo sube, G3)', async () => {
    const destino = await cuenta()
    const origen = await cuenta()
    await terminalCobrando(destino.id)
    await expect(mergeOrders(venueId, destino.id, origen.id, staffId)).resolves.toBeDefined()
    expect((await foto(destino.id)).total).toBe(200)
  })

  it('#4 bajar «Comensales» con la terminal cobrando, si eso quita el cargo automático, se rechaza y no se guarda nada', async () => {
    const o = await cuenta()
    const regla = await prisma.serviceCharge.create({
      data: {
        venueId,
        name: 'Servicio 4+',
        type: 'FIXED_AMOUNT',
        value: new Prisma.Decimal(20),
        autoApplyMinCovers: 4,
        updatedAt: new Date(0),
      },
    })
    try {
      const cargo = await prisma.orderServiceCharge.create({
        data: {
          orderId: o.id,
          serviceChargeId: regla.id,
          name: regla.name,
          type: 'FIXED_AMOUNT',
          value: new Prisma.Decimal(20),
          amount: new Prisma.Decimal(20),
          isAutomatic: true,
        },
      })
      await prisma.order.update({
        where: { id: o.id },
        data: { covers: 4, serviceChargeAmount: new Prisma.Decimal(20), total: new Prisma.Decimal(120) },
      })
      await terminalCobrando(o.id)
      await expect(updateOrderDetails(venueId, o.id, { covers: 3 })).rejects.toMatchObject({
        statusCode: 409,
        message: BAJARIA_CON_TERMINAL,
      })
      expect((await prisma.order.findUniqueOrThrow({ where: { id: o.id } })).covers).toBe(4)
      expect(await prisma.orderServiceCharge.count({ where: { id: cargo.id } })).toBe(1)
    } finally {
      await prisma.serviceCharge.update({ where: { id: regla.id }, data: { active: false } })
    }
  })

  it('#4 reenviar los mismos comensales con la terminal cobrando pasa (un reenvío no mueve el cargo)', async () => {
    const o = await cuenta()
    await prisma.order.update({ where: { id: o.id }, data: { covers: 4 } })
    await terminalCobrando(o.id)
    await expect(updateOrderDetails(venueId, o.id, { covers: 4, name: 'Mesa de prueba' })).resolves.toMatchObject({ covers: 4 })
  })

  it('regresión: sin terminal cobrando, cambiar «Comensales» sigue como hoy', async () => {
    const o = await cuenta()
    await prisma.order.update({ where: { id: o.id }, data: { covers: 4 } })
    await expect(updateOrderDetails(venueId, o.id, { covers: 3 })).resolves.toMatchObject({ covers: 3 })
  })
})

/**
 * D3 «D · una sola puerta» (founder, 8-dic): una prueba por hallazgo de Codex r6. Todo lo que baja el total pasa por la misma puerta:
 * con dinero cobrado nunca queda en lo cobrado o debajo (sin propina), y con la terminal cobrando nada que baje entra.
 */
describe('D3 «D» (Codex r6): una sola puerta para todo lo que baja el total', () => {
  async function cuentaConPanes() {
    const orden = await prisma.order.create({
      data: {
        venueId,
        orderNumber: `${fixture}-${randomUUID().slice(0, 8)}`,
        subtotal: new Prisma.Decimal(0),
        taxAmount: new Prisma.Decimal(0),
        total: new Prisma.Decimal(0),
        remainingBalance: new Prisma.Decimal(0),
      } as Prisma.OrderUncheckedCreateInput,
    })
    const llave = `d3-${randomUUID()}`
    await addItemsToOrder(venueId, orden.id, [{ productId: panId, quantity: 2, externalId: llave }], orden.version)
    return { id: orden.id, llave }
  }
  const version = async (orderId: string) =>
    (await prisma.order.findUniqueOrThrow({ where: { id: orderId }, select: { version: true } })).version
  const ronda = async (orderId: string, productId: string) =>
    addItemsToOrder(venueId, orderId, [{ productId, quantity: 1, externalId: `d3-${randomUUID()}` }], await version(orderId), true)

  it('#1 quitar un descuento (motor de la TPV) con el cobro sólo en sus filas (cabecera en $0) no deja la cuenta debajo', async () => {
    const o = await cuenta()
    // Un 50 % guardado en $0 que el recálculo sube a $50, y un fijo de $5 que se quita: la cuenta bajaría de $95 a $50.
    await prisma.orderDiscount.create({
      data: { orderId: o.id, type: 'PERCENTAGE', name: 'Cincuenta', value: new Prisma.Decimal(50), amount: new Prisma.Decimal(0) },
    })
    const fijo = await prisma.orderDiscount.create({
      data: { orderId: o.id, type: 'FIXED_AMOUNT', name: 'Cinco', value: new Prisma.Decimal(5), amount: new Prisma.Decimal(5) },
    })
    await prisma.order.update({
      where: { id: o.id },
      data: { discountAmount: new Prisma.Decimal(5), total: new Prisma.Decimal(95), remainingBalance: new Prisma.Decimal(95) },
    })
    await cobroSinCabecera(o.id, 70)
    const antes = await foto(o.id)
    await expect(removeDiscountFromOrder(o.id, fijo.id, staffId, venueId)).rejects.toMatchObject({
      statusCode: 400,
      code: 'CUENTA_CON_ABONO',
      message: EN_LO_COBRADO_O_DEBAJO,
    })
    expect(await foto(o.id)).toEqual(antes)
    expect(await prisma.orderDiscount.count({ where: { id: fijo.id } })).toBe(1)
  })

  it('#2 un recálculo que deja la cuenta EXACTAMENTE en lo cobrado también se rechaza (no queda mesa abierta con «Restante $0.00»)', async () => {
    const o = await cuentaConPanes()
    await prisma.orderDiscount.create({
      data: { orderId: o.id, type: 'PERCENTAGE', name: 'Prueba 50 %', value: new Prisma.Decimal(50), amount: new Prisma.Decimal(0) },
    })
    await abonar(o.id, 50)
    const antes = await foto(o.id)
    await expect(
      addItemsToOrder(venueId, o.id, [{ productId: panId, quantity: 2, externalId: o.llave }], await version(o.id)),
    ).rejects.toMatchObject({ statusCode: 400, code: 'CUENTA_CON_ABONO', message: EN_LO_COBRADO_O_DEBAJO })
    expect(await foto(o.id)).toEqual(antes)
  })

  it('#3 una ronda tras un abono con propina (total guardado con ella) entra aunque la terminal esté cobrando', async () => {
    const o = await cuentaConPanes()
    await abonar(o.id, 30, { tipAmount: new Prisma.Decimal(20) })
    await prisma.order.update({ where: { id: o.id }, data: { total: new Prisma.Decimal(120), tipAmount: new Prisma.Decimal(20) } })
    await terminalCobrando(o.id)
    await expect(ronda(o.id, chicleId)).resolves.toBeDefined()
    expect((await foto(o.id)).total).toBe(102)
  })

  it('#4 una cuenta vieja con el abono y la propina sólo en la cabecera no rechaza un alta que cubre lo cobrado', async () => {
    const o = await cuentaConPanes()
    // $70 de abono y $35 de propina, sólo en la cabecera (sin filas de cobro); el total guardado trae la propina.
    await prisma.order.update({
      where: { id: o.id },
      data: {
        paymentStatus: 'PARTIAL',
        paidAmount: new Prisma.Decimal(105),
        tipAmount: new Prisma.Decimal(35),
        total: new Prisma.Decimal(135),
        remainingBalance: new Prisma.Decimal(30),
      },
    })
    await expect(ronda(o.id, chicleId)).resolves.toBeDefined()
    expect((await foto(o.id)).total).toBe(102)
  })

  it('#5 los rechazos definitivos salen antes que el 409 de la terminal (fusionar con pagos; separar con un descuento)', async () => {
    const destino = await cuenta()
    const origen = await cuenta()
    await cobroSinCabecera(origen.id)
    await terminalCobrando(destino.id)
    await expect(mergeOrders(venueId, destino.id, origen.id, staffId)).rejects.toMatchObject({
      statusCode: 400,
      message: 'La cuenta origen ya tiene pagos; no se puede fusionar. Cobra lo que falte de cada una por separado.',
    })
    const conDescuento = await cuenta()
    await prisma.orderDiscount.create({
      data: { orderId: conDescuento.id, type: 'FIXED_AMOUNT', name: 'Cinco', value: new Prisma.Decimal(5), amount: new Prisma.Decimal(5) },
    })
    await terminalCobrando(conDescuento.id)
    await expect(splitOrderItems(venueId, conDescuento.id, [conDescuento.itemIds[0]], staffId)).rejects.toMatchObject({
      statusCode: 400,
      message: 'Quita los descuentos (o la recompensa) antes de separar la cuenta: su monto se calculó sobre la cuenta completa.',
    })
  })

  it('#6 cambiar «Comensales» sin cargo automático con la terminal cobrando se guarda (el total no cambia)', async () => {
    const o = await cuenta()
    await prisma.order.update({ where: { id: o.id }, data: { covers: 4 } })
    await terminalCobrando(o.id)
    await expect(updateOrderDetails(venueId, o.id, { covers: 3 })).resolves.toMatchObject({ covers: 3 })
    expect((await prisma.order.findUniqueOrThrow({ where: { id: o.id } })).covers).toBe(3)
  })

  it('#7 (Codex r6, «A»): una pesada guardada un centavo arriba por otro camino, con abono, no sube a 1 kg: se rechaza', async () => {
    await prisma.product.update({ where: { id: quesoId }, data: { price: 72.6 } })
    try {
      const orden = await prisma.order.create({
        data: {
          venueId,
          orderNumber: `${fixture}-${randomUUID().slice(0, 8)}`,
          subtotal: new Prisma.Decimal(0),
          taxAmount: new Prisma.Decimal(0),
          total: new Prisma.Decimal(0),
          remainingBalance: new Prisma.Decimal(0),
        } as Prisma.OrderUncheckedCreateInput,
      })
      const llave = `d3-${randomUUID()}`
      await addItemsToOrder(
        venueId,
        orden.id,
        [{ productId: quesoId, quantity: 1, weightQuantity: 0.575, externalId: llave }],
        orden.version,
      )
      // Como lo deja el POS: el mismo renglón, un centavo arriba del redondeo de la TPV.
      const renglon = await prisma.orderItem.findFirstOrThrow({ where: { orderId: orden.id } })
      const delPos = renglon.total.plus(new Prisma.Decimal('0.01'))
      await prisma.orderItem.update({ where: { id: renglon.id }, data: { total: delPos } })
      await prisma.order.update({ where: { id: orden.id }, data: { subtotal: delPos, total: delPos } })
      await abonar(orden.id, 20)
      const antes = await foto(orden.id)
      await expect(
        addItemsToOrder(
          venueId,
          orden.id,
          [{ productId: quesoId, quantity: 1, weightQuantity: 1, externalId: llave }],
          await version(orden.id),
        ),
      ).rejects.toMatchObject(PESADA_RECHAZADA)
      expect(await foto(orden.id)).toEqual(antes)
    } finally {
      await prisma.product.update({ where: { id: quesoId }, data: { price: 100 } })
    }
  })

  it('«Cortesía en la cuenta» del POS sobre una cuenta con abono dice «primero devuelve el pago», no «orden ya pagada»', async () => {
    const o = await cuenta()
    await abonar(o.id)
    await expect(compWholeOrder({ venueId, orderId: o.id, reason: 'prueba', staffId })).rejects.toMatchObject({
      statusCode: 400,
      code: 'CUENTA_CON_ABONO',
      message: CON_ABONO,
    })
  })

  it('regresión: sin terminal ni abono, quitar el descuento y separar siguen como hoy', async () => {
    const o = await cuenta()
    const fijo = await prisma.orderDiscount.create({
      data: { orderId: o.id, type: 'FIXED_AMOUNT', name: 'Cinco', value: new Prisma.Decimal(5), amount: new Prisma.Decimal(5) },
    })
    await prisma.order.update({ where: { id: o.id }, data: { discountAmount: new Prisma.Decimal(5), total: new Prisma.Decimal(95) } })
    await expect(removeDiscountFromOrder(o.id, fijo.id, staffId, venueId)).resolves.toMatchObject({ success: true })
    expect((await foto(o.id)).total).toBe(100)
    const s = await cuenta()
    await expect(splitOrderItems(venueId, s.id, [s.itemIds[0]], staffId)).resolves.toBeDefined()
    expect((await foto(s.id)).total).toBe(50)
  })
})

/** D3 (Codex r7): los cuatro que la ronda 7 encontró como regresiones de «D». */
describe('D3 (Codex r7): fusionar, carrito y cortesía en cuentas viejas, y la pesada con extras', () => {
  it('#1 «Fusionar» que BAJA el destino mientras la terminal lo cobra ($36 → $21) espera (409) y nada cambia', async () => {
    const destino = await cuenta()
    // $100 con 40 % ($40) y 40 % de lo que queda ($24) = $36; al juntar $5, los dos % se re-derivan sobre $105 y la cuenta baja a $21.
    for (const [nombre, monto] of [
      ['Cuarenta A', 40],
      ['Cuarenta B', 24],
    ] as const)
      await prisma.orderDiscount.create({
        data: { orderId: destino.id, type: 'PERCENTAGE', name: nombre, value: new Prisma.Decimal(40), amount: new Prisma.Decimal(monto) },
      })
    await prisma.order.update({
      where: { id: destino.id },
      data: { discountAmount: new Prisma.Decimal(64), total: new Prisma.Decimal(36), remainingBalance: new Prisma.Decimal(36) },
    })
    const origen = await cuentaDe(5)
    await terminalCobrando(destino.id)
    const [antesDestino, antesOrigen] = [await foto(destino.id), await foto(origen.id)]
    await expect(mergeOrders(venueId, destino.id, origen.id, staffId)).rejects.toMatchObject({
      statusCode: 409,
      code: 'ORDER_CANCEL_BLOCKED_BY_TERMINAL_CHARGE',
      message: BAJARIA_CON_TERMINAL,
    })
    expect(await foto(destino.id)).toEqual(antesDestino)
    expect(await foto(origen.id)).toEqual(antesOrigen)
  })

  it('#1 «Fusionar» que SUBE el destino ($110 → $150, con un cargo automático viejo) entra aunque la terminal lo cobre', async () => {
    const destino = await cuenta()
    const regla = await prisma.serviceCharge.create({
      data: {
        venueId,
        name: 'Servicio 4+',
        type: 'FIXED_AMOUNT',
        value: new Prisma.Decimal(10),
        autoApplyMinCovers: 4,
        updatedAt: new Date(0),
      },
    })
    try {
      // El cargo automático de $10 que ya no corresponde (2 comensales, mínimo 4): la cuenta guardada vale $110.
      await prisma.orderServiceCharge.create({
        data: {
          orderId: destino.id,
          serviceChargeId: regla.id,
          name: regla.name,
          type: 'FIXED_AMOUNT',
          value: new Prisma.Decimal(10),
          amount: new Prisma.Decimal(10),
          isAutomatic: true,
        },
      })
      await prisma.order.update({
        where: { id: destino.id },
        data: { covers: 2, serviceChargeAmount: new Prisma.Decimal(10), total: new Prisma.Decimal(110) },
      })
      const origen = await cuentaDe(50)
      await terminalCobrando(destino.id)
      await expect(mergeOrders(venueId, destino.id, origen.id, staffId)).resolves.toBeDefined()
      expect((await foto(destino.id)).total).toBe(150)
    } finally {
      await prisma.serviceCharge.update({ where: { id: regla.id }, data: { active: false } })
    }
  })

  it('#2 cuenta vieja con el abono y la propina sólo en el resumen: bajar el carrito de 3 a 2 se rechaza y nada cambia', async () => {
    const orden = await prisma.order.create({
      data: {
        venueId,
        orderNumber: `${fixture}-${randomUUID().slice(0, 8)}`,
        subtotal: new Prisma.Decimal(0),
        taxAmount: new Prisma.Decimal(0),
        total: new Prisma.Decimal(0),
        remainingBalance: new Prisma.Decimal(0),
      } as Prisma.OrderUncheckedCreateInput,
    })
    const llave = `d3-${randomUUID()}`
    await addItemsToOrder(venueId, orden.id, [{ productId: panId, quantity: 3, externalId: llave }], orden.version)
    // $70 de abono y $35 de propina, sólo en el resumen (sin filas de cobro).
    await prisma.order.update({
      where: { id: orden.id },
      data: {
        paymentStatus: 'PARTIAL',
        paidAmount: new Prisma.Decimal(105),
        tipAmount: new Prisma.Decimal(35),
        total: new Prisma.Decimal(185),
        remainingBalance: new Prisma.Decimal(80),
      },
    })
    const antes = await foto(orden.id)
    const { version } = await prisma.order.findUniqueOrThrow({ where: { id: orden.id }, select: { version: true } })
    await expect(addItemsToOrder(venueId, orden.id, [{ productId: panId, quantity: 2, externalId: llave }], version)).rejects.toMatchObject(
      { statusCode: 400, code: 'CUENTA_CON_ABONO', message: CON_ABONO },
    )
    expect(await foto(orden.id)).toEqual(antes)
  })

  it('#3 «Cortesía en la cuenta» en una cuenta vieja ya pagada en el resumen sale rechazada (400), no espera a la terminal (409)', async () => {
    const o = await cuenta()
    await prisma.order.update({
      where: { id: o.id },
      data: { paymentStatus: 'PARTIAL', paidAmount: new Prisma.Decimal(105), tipAmount: new Prisma.Decimal(35) },
    })
    await terminalCobrando(o.id)
    const antes = await foto(o.id)
    await expect(compWholeOrder({ venueId, orderId: o.id, reason: 'prueba', staffId })).rejects.toMatchObject({
      statusCode: 400,
      message: 'No se puede dar cortesía en una orden ya pagada',
    })
    expect(await foto(o.id)).toEqual(antes)
  })

  it('#4 (Codex r7, «A»): pesada con un extra cuyo precio cambió: con abono, volver a pesarla más se rechaza y nada cambia', async () => {
    const grupo = await prisma.modifierGroup.create({ data: { venueId, name: 'Extras D3' } })
    const extra = await prisma.modifier.create({ data: { groupId: grupo.id, name: 'Nuez', price: new Prisma.Decimal(10) } })
    const orden = await prisma.order.create({
      data: {
        venueId,
        orderNumber: `${fixture}-${randomUUID().slice(0, 8)}`,
        subtotal: new Prisma.Decimal(0),
        taxAmount: new Prisma.Decimal(0),
        total: new Prisma.Decimal(0),
        remainingBalance: new Prisma.Decimal(0),
      } as Prisma.OrderUncheckedCreateInput,
    })
    const llave = `d3-${randomUUID()}`
    const renglon = { productId: quesoId, quantity: 1, modifierIds: [extra.id], externalId: llave }
    await addItemsToOrder(venueId, orden.id, [{ ...renglon, weightQuantity: 1 }], orden.version)
    expect((await foto(orden.id)).renglones[0]).toMatchObject({ peso: 1, total: 110 })
    await abonar(orden.id, 50)
    await prisma.modifier.update({ where: { id: extra.id }, data: { price: new Prisma.Decimal(8) } })
    const { version } = await prisma.order.findUniqueOrThrow({ where: { id: orden.id }, select: { version: true } })
    const antes = await foto(orden.id)
    await expect(addItemsToOrder(venueId, orden.id, [{ ...renglon, weightQuantity: 1.1 }], version)).rejects.toMatchObject(PESADA_RECHAZADA)
    expect(await foto(orden.id)).toEqual(antes)
  })

  it('regresión: sin abono, la pesada que sube va al precio de hoy (como siempre)', async () => {
    const orden = await prisma.order.create({
      data: {
        venueId,
        orderNumber: `${fixture}-${randomUUID().slice(0, 8)}`,
        subtotal: new Prisma.Decimal(0),
        taxAmount: new Prisma.Decimal(0),
        total: new Prisma.Decimal(0),
        remainingBalance: new Prisma.Decimal(0),
      } as Prisma.OrderUncheckedCreateInput,
    })
    const llave = `d3-${randomUUID()}`
    await addItemsToOrder(venueId, orden.id, [{ productId: quesoId, quantity: 1, weightQuantity: 1, externalId: llave }], orden.version)
    await prisma.product.update({ where: { id: quesoId }, data: { price: 80 } })
    try {
      const { version } = await prisma.order.findUniqueOrThrow({ where: { id: orden.id }, select: { version: true } })
      await addItemsToOrder(venueId, orden.id, [{ productId: quesoId, quantity: 1, weightQuantity: 1.1, externalId: llave }], version)
      expect((await foto(orden.id)).renglones[0]).toMatchObject({ peso: 1.1, total: 88 })
    } finally {
      await prisma.product.update({ where: { id: quesoId }, data: { price: 100 } })
    }
  })
})

/** D3 (Codex r8): la TPV con cuentas viejas pagadas sólo en el resumen, y la ronda del POS con su cargo automático. */
describe('D3 (Codex r8): cortesía, quitar y anular de la TPV; ronda con cargo automático', () => {
  /** Cuenta vieja de $100 (2 × $50) con un abono anotado SÓLO en el resumen: $50 de pago, sin filas de cobro. */
  async function cuentaVieja() {
    const o = await cuenta()
    await prisma.order.update({
      where: { id: o.id },
      data: { paymentStatus: 'PARTIAL', paidAmount: new Prisma.Decimal(50), remainingBalance: new Prisma.Decimal(50) },
    })
    return o
  }

  it.each([
    ['la cortesía de un renglón (TPV)', (o: Awaited<ReturnType<typeof cuenta>>) => regalar(o, [o.itemIds[0]])],
    ['quitar un producto (TPV)', quitar],
    ['anular un producto (TPV), que lo dejaría justo en lo cobrado', anular],
  ])('#1 %s en una cuenta vieja con abono sólo en el resumen se rechaza y nada cambia', async (_caso, accion) => {
    const o = await cuentaVieja()
    const antes = await foto(o.id)
    await expect(accion(o)).rejects.toMatchObject({ statusCode: 400, code: 'CUENTA_CON_ABONO', message: CON_ABONO })
    expect(await foto(o.id)).toEqual(antes)
  })

  /** $100 + un cargo automático de $20 que ya no corresponde (3 comensales, mínimo 4) = $120, con la terminal cobrando $120. */
  async function mesaConCargoViejo() {
    const o = await cuenta()
    const regla = await prisma.serviceCharge.create({
      data: {
        venueId,
        name: 'Servicio 4+',
        type: 'FIXED_AMOUNT',
        value: new Prisma.Decimal(20),
        autoApplyMinCovers: 4,
        updatedAt: new Date(0),
      },
    })
    const cargo = await prisma.orderServiceCharge.create({
      data: {
        orderId: o.id,
        serviceChargeId: regla.id,
        name: regla.name,
        type: 'FIXED_AMOUNT',
        value: new Prisma.Decimal(20),
        amount: new Prisma.Decimal(20),
        isAutomatic: true,
      },
    })
    await prisma.order.update({
      where: { id: o.id },
      data: { covers: 3, serviceChargeAmount: new Prisma.Decimal(20), total: new Prisma.Decimal(120) },
    })
    await terminalCobrando(o.id)
    return { o, regla, cargo }
  }
  /** La ronda del POS por su controlador (la ruta con red), como la manda ANDROID. */
  async function rondaPorElPos(orderId: string, cantidadDeChicles: number) {
    const { version } = await prisma.order.findUniqueOrThrow({ where: { id: orderId }, select: { version: true } })
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() }
    const next = jest.fn()
    await rondaDelPos(
      {
        params: { venueId, orderId },
        body: { items: [{ productId: chicleId, quantity: cantidadDeChicles, externalId: `sync:${randomUUID()}:0` }], version },
      } as any,
      res as any,
      next,
    )
    return { res, next }
  }

  it('#2 una ronda que SUBE la cuenta aunque se vaya el cargo viejo entra, y el cargo se va ($120 → $130)', async () => {
    const { regla, o, cargo } = await mesaConCargoViejo()
    try {
      const { res, next } = await rondaPorElPos(o.id, 15) // $30
      expect(next).not.toHaveBeenCalled()
      expect(res.status).toHaveBeenCalledWith(200)
      expect(await prisma.orderServiceCharge.count({ where: { id: cargo.id } })).toBe(0)
      expect((await foto(o.id)).total).toBe(130)
    } finally {
      await prisma.serviceCharge.update({ where: { id: regla.id }, data: { active: false } })
    }
  })

  it('#2 una ronda que BAJA la cuenta al irse el cargo viejo, con la terminal cobrando, llega rechazada (409) y nada cambia', async () => {
    const { regla, o, cargo } = await mesaConCargoViejo()
    try {
      const antes = await foto(o.id)
      const { res, next } = await rondaPorElPos(o.id, 2) // $4: $124 con el cargo, $104 sin él (< $120)
      expect(res.status).not.toHaveBeenCalledWith(200)
      expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 409, code: 'ORDER_CANCEL_BLOCKED_BY_TERMINAL_CHARGE' }))
      expect(await foto(o.id)).toEqual(antes)
      expect(await prisma.orderServiceCharge.count({ where: { id: cargo.id } })).toBe(1)
    } finally {
      await prisma.serviceCharge.update({ where: { id: regla.id }, data: { active: false } })
    }
  })
})

/** D3 «A» (founder, 8-dic): con abono, la pesada ya guardada no sube de peso; lo demás de la pesada sigue igual. */
describe('D3 «A»: la pesada con abono', () => {
  async function ordenVacia() {
    return prisma.order.create({
      data: {
        venueId,
        orderNumber: `${fixture}-${randomUUID().slice(0, 8)}`,
        subtotal: new Prisma.Decimal(0),
        taxAmount: new Prisma.Decimal(0),
        total: new Prisma.Decimal(0),
        remainingBalance: new Prisma.Decimal(0),
      } as Prisma.OrderUncheckedCreateInput,
    })
  }
  const version = async (orderId: string) =>
    (await prisma.order.findUniqueOrThrow({ where: { id: orderId }, select: { version: true } })).version
  const pesar = async (orderId: string, llave: string, kg: number) =>
    addItemsToOrder(venueId, orderId, [{ productId: quesoId, quantity: 1, weightQuantity: kg, externalId: llave }], await version(orderId))

  it('#3 (Codex r8): recotizada ANTES del abono y pesada más DESPUÉS: se rechaza con el texto de la pesada y nada cambia', async () => {
    const orden = await ordenVacia()
    const llave = `d3-${randomUUID()}`
    await pesar(orden.id, llave, 1)
    await prisma.product.update({ where: { id: quesoId }, data: { price: 140 } })
    try {
      await pesar(orden.id, llave, 1) // reenvío sin abono: se recotiza al precio de hoy ($140)
      expect((await foto(orden.id)).renglones[0]).toMatchObject({ peso: 1, total: 140 })
      await abonar(orden.id, 50)
      const antes = await foto(orden.id)
      await expect(pesar(orden.id, llave, 1.1)).rejects.toMatchObject(PESADA_RECHAZADA)
      expect(await foto(orden.id)).toEqual(antes)
    } finally {
      await prisma.product.update({ where: { id: quesoId }, data: { price: 100 } })
    }
  })

  it('regresión: con abono, el mismo peso no cambia nada', async () => {
    const orden = await ordenVacia()
    const llave = `d3-${randomUUID()}`
    await pesar(orden.id, llave, 1)
    await abonar(orden.id, 50)
    await prisma.product.update({ where: { id: quesoId }, data: { price: 80 } })
    try {
      await expect(pesar(orden.id, llave, 1)).resolves.toBeDefined()
      expect((await foto(orden.id)).renglones[0]).toMatchObject({ peso: 1, total: 100 })
    } finally {
      await prisma.product.update({ where: { id: quesoId }, data: { price: 100 } })
    }
  })

  it('regresión: con abono, los gramos de más como renglón NUEVO entran y se cobran completos al precio de hoy', async () => {
    const orden = await ordenVacia()
    const llave = `d3-${randomUUID()}`
    await pesar(orden.id, llave, 1)
    await abonar(orden.id, 50)
    await prisma.product.update({ where: { id: quesoId }, data: { price: 80 } })
    try {
      await addItemsToOrder(
        venueId,
        orden.id,
        [
          { productId: quesoId, quantity: 1, weightQuantity: 1, externalId: llave },
          { productId: quesoId, quantity: 1, weightQuantity: 0.1, externalId: `d3-${randomUUID()}` },
        ],
        await version(orden.id),
      )
      const despues = await foto(orden.id)
      expect(despues.renglones.map(r => r.total).sort((a, b) => a - b)).toEqual([8, 100])
      expect(despues.total).toBe(108)
    } finally {
      await prisma.product.update({ where: { id: quesoId }, data: { price: 100 } })
    }
  })
})

/**
 * hz:26a49023:D1: con un abono, «usar puntos», «quitar descuento» y la cortesía de toda la cuenta dejan de decir «orden ya pagada».
 * Sólo cambia el aviso: lo que se rechazaba se rechaza y lo que entraba entra. Desde D6 (10-dic), quitar un descuento con abono entra.
 */
describe('hz:26a49023:D1: puntos, quitar descuento y cortesía de la cuenta dicen la verdad', () => {
  const PUNTOS_CON_ABONO =
    'Esta cuenta ya tiene un pago: los puntos se canjean antes de cobrar. Para canjearlos ahora, primero devuelve el pago.'
  const PUNTOS_DEVUELTO =
    'El pago de esta cuenta ya se devolvió, pero sigue aplicado a sus productos: ya no se le pueden canjear puntos. Cobra lo que falta tal como está.'
  const YA_PAGADA = 'No se puede modificar una orden ya pagada'
  let clienteId: string

  beforeAll(async () => {
    await prisma.loyaltyConfig.create({ data: { venueId, active: true, redemptionRate: new Prisma.Decimal(0.01), minPointsRedeem: 1 } })
    clienteId = (await prisma.customer.create({ data: { venueId, firstName: 'Prueba', loyaltyPoints: 5000 } })).id
  })

  afterAll(async () => {
    await prisma.orderDiscount.deleteMany({ where: { order: { venueId } } })
    await prisma.loyaltyTransaction.deleteMany({ where: { customerId: clienteId } })
    await prisma.order.updateMany({ where: { venueId, customerId: clienteId }, data: { customerId: null } })
    await prisma.customer.deleteMany({ where: { venueId } })
    await prisma.loyaltyConfig.deleteMany({ where: { venueId } })
  })

  async function conCliente() {
    const o = await cuenta()
    await prisma.order.update({ where: { id: o.id }, data: { customerId: clienteId } })
    return o
  }
  async function conDescuento() {
    const o = await cuenta()
    const fila = await prisma.orderDiscount.create({
      data: { orderId: o.id, type: 'FIXED_AMOUNT', name: 'Cinco', value: new Prisma.Decimal(5), amount: new Prisma.Decimal(5) },
    })
    await prisma.order.update({
      where: { id: o.id },
      data: { discountAmount: new Prisma.Decimal(5), total: new Prisma.Decimal(95), remainingBalance: new Prisma.Decimal(95) },
    })
    return { ...o, filaId: fila.id }
  }
  const puntos = async () => (await prisma.customer.findUniqueOrThrow({ where: { id: clienteId } })).loyaltyPoints
  const canjear = (orderId: string) => redeemPointsToOrder(venueId, orderId, clienteId, 100, staffId)
  const quitarDescuento = (o: { id: string; filaId: string }) => removeOrderDiscount(venueId, o.id, o.filaId, staffId)

  it('usar puntos con abono dice «primero devuelve el pago» y, devuelto el abono, sí entra', async () => {
    const o = await conCliente()
    await abonar(o.id)
    const [antes, saldo] = [await foto(o.id), await puntos()]
    await expect(canjear(o.id)).rejects.toMatchObject({ statusCode: 400, code: 'CUENTA_CON_ABONO', message: PUNTOS_CON_ABONO })
    expect(await foto(o.id)).toEqual(antes)
    expect(await puntos()).toBe(saldo)
    await devolver(o.id)
    await expect(canjear(o.id)).resolves.toMatchObject({ pointsRedeemed: 100 })
  })

  it('usar puntos con el pago devuelto que sigue aplicado habla de puntos', async () => {
    const o = await conCliente()
    await abonar(o.id)
    await devolver(o.id, 30, false)
    await expect(canjear(o.id)).rejects.toMatchObject({ statusCode: 400, code: 'CUENTA_CON_ABONO', message: PUNTOS_DEVUELTO })
  })

  it('usar puntos en una cuenta pagada completa sigue diciendo «orden ya pagada»', async () => {
    const o = await conCliente()
    await abonar(o.id, 100)
    await prisma.order.update({ where: { id: o.id }, data: { paymentStatus: 'PAID' } })
    await expect(canjear(o.id)).rejects.toMatchObject({ statusCode: 400, message: YA_PAGADA })
  })

  // hz:26a49023:D6 (founder, 10-dic, «B»): quitar un descuento SUBE la cuenta; con abono se deja, como en la TPV (D3: con abono, lo
  // que sube la cuenta se deja). Lo cobrado se conserva y «Por pagar» sube.
  const saldoDe = async (orderId: string) => Number((await prisma.order.findUniqueOrThrow({ where: { id: orderId } })).remainingBalance)

  it('D6: quitar un descuento con abono se deja y sube lo que falta', async () => {
    const o = await conDescuento()
    await abonar(o.id)
    await expect(quitarDescuento(o)).resolves.toMatchObject({ total: 100 })
    expect((await foto(o.id)).total).toBe(100)
    expect(await saldoDe(o.id)).toBe(70)
    expect(await prisma.orderDiscount.count({ where: { id: o.filaId } })).toBe(0)
  })

  it.each([
    ['devuelto y reabierto (D19)', true, 100],
    ['devuelto que sigue aplicado a sus productos', false, 70],
  ])('D6: quitar un descuento con el abono %s también se deja', async (_caso, reabrir, falta) => {
    const o = await conDescuento()
    await abonar(o.id)
    await devolver(o.id, 30, reabrir)
    await expect(quitarDescuento(o)).resolves.toMatchObject({ total: 100 })
    expect(await saldoDe(o.id)).toBe(falta)
    expect(await prisma.orderDiscount.count({ where: { id: o.filaId } })).toBe(0)
  })

  it('D6 (Codex r1 #1): una cuenta vieja con el pago sólo en el resumen sigue diciendo «orden ya pagada»', async () => {
    const o = await conDescuento()
    await prisma.order.update({ where: { id: o.id }, data: { paymentStatus: 'PARTIAL', paidAmount: new Prisma.Decimal(70) } })
    await expect(quitarDescuento(o)).rejects.toMatchObject({ statusCode: 400, message: YA_PAGADA })
    expect(await prisma.orderDiscount.count({ where: { id: o.filaId } })).toBe(1)
  })

  it('D6 (Codex r1 #2 y r2 #2): en la cuenta de un pedido en línea con abono, «Quitar» sigue rechazado (su precio lo pactó la clienta)', async () => {
    const o = await conDescuento()
    await prisma.onlineOrder.create({
      data: {
        venueId,
        orderId: o.id,
        trackingToken: randomUUID(),
        paymentMode: 'PAY_AT_PICKUP',
        requiresAcceptance: false,
        status: 'PENDING_ACCEPTANCE',
        acceptDeadlineAt: new Date(Date.now() + 30 * 60000),
      },
    })
    await abonar(o.id)
    await devolver(o.id)
    await expect(quitarDescuento(o)).rejects.toMatchObject({ statusCode: 400, code: 'CUENTA_CON_ABONO' })
    expect(await prisma.orderDiscount.count({ where: { id: o.filaId } })).toBe(1)
  })

  it('D6 (Codex r1 #3): una propina anotada sin cobro no se suma al quitar el descuento', async () => {
    const o = await conDescuento()
    await prisma.order.update({ where: { id: o.id }, data: { tipAmount: new Prisma.Decimal(15) } })
    await expect(quitarDescuento(o)).resolves.toMatchObject({ total: 100 })
    expect(await saldoDe(o.id)).toBe(100)
  })

  it('D6: una anulación sobre una cuenta con abono sigue rechazando (el rechazo se queda para `porAnulacion`)', async () => {
    const o = await conDescuento()
    await abonar(o.id)
    const anular = prisma.$transaction(tx =>
      removeOrderDiscountInTransaction(tx as unknown as TxConReintento, venueId, o.id, o.filaId, staffId, { porAnulacion: true }),
    )
    await expect(anular).rejects.toMatchObject({ statusCode: 400, code: 'CUENTA_CON_ABONO' })
    expect(await prisma.orderDiscount.count({ where: { id: o.filaId } })).toBe(1)
  })

  it('quitar un descuento en una cuenta pagada completa sigue diciendo «orden ya pagada»', async () => {
    const o = await conDescuento()
    await prisma.order.update({ where: { id: o.id }, data: { paymentStatus: 'PAID' } })
    await expect(quitarDescuento(o)).rejects.toMatchObject({ statusCode: 400, message: YA_PAGADA })
    expect(await prisma.orderDiscount.count({ where: { id: o.filaId } })).toBe(1)
  })

  it('regresión: con la cabecera en PENDING y un cobro registrado, quitar el descuento sigue entrando (sube la cuenta)', async () => {
    const o = await conDescuento()
    await abonar(o.id)
    await prisma.order.update({ where: { id: o.id }, data: { paymentStatus: 'PENDING' } })
    await expect(quitarDescuento(o)).resolves.toBeDefined()
    expect((await foto(o.id)).total).toBe(100)
  })

  it('D6 (Codex r3 #1): con la cabecera todavía en PENDING y un cobro con propina guardado, quitar el descuento conserva la propina', async () => {
    const o = await conDescuento()
    await abonar(o.id, 30, { tipAmount: new Prisma.Decimal(5) })
    await prisma.order.update({ where: { id: o.id }, data: { paymentStatus: 'PENDING', paidAmount: new Prisma.Decimal(0) } })
    await expect(quitarDescuento(o)).resolves.toMatchObject({ total: 105 })
  })

  it('«Cortesía en la cuenta» sobre una cuenta pagada completa dice «orden ya pagada», no que devuelvan', async () => {
    const o = await cuenta()
    await abonar(o.id, 100)
    await prisma.order.update({ where: { id: o.id }, data: { paymentStatus: 'PAID' } })
    const antes = await foto(o.id)
    await expect(compWholeOrder({ venueId, orderId: o.id, reason: 'prueba', staffId })).rejects.toMatchObject({
      statusCode: 400,
      message: 'No se puede dar cortesía en una orden ya pagada',
    })
    expect(await foto(o.id)).toEqual(antes)
  })
})
