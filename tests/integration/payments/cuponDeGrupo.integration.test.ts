/**
 * hz:2d85d6fc:D22 (2-ene-2027): el código de un descuento «sólo para un grupo de clientes» se lo llevaba cualquiera en Mesas, y en
 * «Cobrar», la terminal y la tienda se le negaba hasta a su gente. Por todas las puertas, contra PostgreSQL real.
 * Promesa: `docs/audit/2027-01-02-d22-cupon-de-grupo/promesa.md` (workspace).
 */
import { randomUUID } from 'crypto'
import express from 'express'
import request from 'supertest'
import prisma from '@/utils/prismaClient'
import { validateCoupon as validarEnPos } from '@/controllers/mobile/coupon.mobile.controller'
import { compItems, createOrderWithItems as crearEnTerminal } from '@/services/tpv/order.tpv.service'
import {
  createOrderWithItems as crearEnPos,
  payCashOrder,
  removeOrderDiscount,
  splitOrderItems,
  updateOrderDetails,
} from '@/services/mobile/order.mobile.service'
import { applyCouponCode, validateCoupon as validarEnTerminal } from '@/services/tpv/discount.tpv.service'
import { deleteCustomerGroup } from '@/services/dashboard/customerGroup.dashboard.service'
import { CAMBIO_DE_CLIENTA_CON_ABONO } from '@/services/shared/descuentoDelCliente.service'

jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))
jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn() },
}))
jest.mock('@/services/wallet/notifyPassUpdated.service', () => ({
  notifyCustomerPassUpdated: jest.fn().mockResolvedValue({ notified: 0 }),
}))

const database = new URL(process.env.TEST_DATABASE_URL ?? '')
if (!['localhost', '127.0.0.1'].includes(database.hostname) || !/^\/avoqado_[a-z0-9_]+_test/.test(database.pathname)) {
  throw new Error('Esta suite exige una base local aislada (avoqado_<x>_test…), nunca av-db-25.')
}

const SIN_CLIENTE = 'Este cupón es sólo para un grupo de clientes. Elige primero al cliente y vuelve a ponerlo.'
const NO_ES_DEL_GRUPO = 'Este cupón es sólo para un grupo de clientes y este cliente no está en él.'

const venueId = `cupon-grupo-${randomUUID()}`
let staffId: string, staffVenueId: string, cafeId: string, grupoId: string
/** Ana y Clara son del grupo; Beto es de otro; Eva estaba en uno que el dueño eliminó. */
let ana: string, clara: string, beto: string, eva: string
/** El de grupo (20 %), uno que era de grupo y el dueño pasó a «Orden Completa», el de un grupo eliminado y el de siempre, para todos. */
let codigo: string, deCuentaConGrupo: string, deGrupoEliminado: string, paraTodos: string

const grupo = (name: string) => prisma.customerGroup.create({ data: { venueId, name } }).then(g => g.id)
const cliente = (firstName: string, customerGroupId: string | null) =>
  prisma.customer.create({ data: { venueId, firstName, customerGroupId, phone: `55${Math.floor(Math.random() * 1e8)}` } }).then(c => c.id)
async function cupon(
  scope: 'ORDER' | 'CUSTOMER_GROUP',
  customerGroupId: string | null,
  type: 'PERCENTAGE' | 'FIXED_AMOUNT' = 'PERCENTAGE',
) {
  const d = await prisma.discount.create({
    data: { venueId, name: 'Empleados', type, value: 20, scope, customerGroupId, active: true },
  })
  const code = `G${randomUUID().slice(0, 8)}`.toUpperCase()
  await prisma.couponCode.create({ data: { discountId: d.id, code } })
  return code
}

beforeAll(async () => {
  await prisma.organization.create({ data: { id: venueId, name: venueId, email: `${venueId}@test.example`, phone: '5500000000' } })
  await prisma.venue.create({ data: { id: venueId, organizationId: venueId, name: venueId, slug: venueId } })
  staffId = (await prisma.staff.create({ data: { email: `${venueId}@staff.test`, firstName: 'Caja', lastName: 'Cupon' } })).id
  staffVenueId = (await prisma.staffVenue.create({ data: { venueId, staffId, role: 'MANAGER' } })).id
  const categoria = await prisma.menuCategory.create({ data: { venueId, name: 'Café', slug: `cafe-${venueId}` } })
  cafeId = (await prisma.product.create({ data: { venueId, categoryId: categoria.id, name: 'Café', sku: 'CG-CAFE', price: 100 } })).id
  grupoId = await grupo('Empleados')
  const eliminado = await grupo('Temporada pasada')
  ana = await cliente('Ana', grupoId)
  clara = await cliente('Clara', grupoId)
  beto = await cliente('Beto', await grupo('VIP'))
  eva = await cliente('Eva', eliminado)
  codigo = await cupon('CUSTOMER_GROUP', grupoId)
  deCuentaConGrupo = await cupon('ORDER', grupoId)
  deGrupoEliminado = await cupon('CUSTOMER_GROUP', eliminado)
  paraTodos = await cupon('ORDER', null)
  await deleteCustomerGroup(venueId, eliminado)
})

afterAll(async () => {
  const ordenes = (await prisma.order.findMany({ where: { venueId }, select: { id: true }, take: 200 })).map(o => o.id)
  await prisma.couponRedemption.deleteMany({ where: { orderId: { in: ordenes } } })
  await prisma.orderDiscount.deleteMany({ where: { orderId: { in: ordenes } } })
  await prisma.orderCustomer.deleteMany({ where: { orderId: { in: ordenes } } })
  await prisma.paymentAllocation.deleteMany({ where: { orderId: { in: ordenes } } })
  await prisma.orderItem.deleteMany({ where: { orderId: { in: ordenes } } })
  await prisma.payment.deleteMany({ where: { orderId: { in: ordenes } } })
  await prisma.order.deleteMany({ where: { id: { in: ordenes } } })
  await prisma.activityLog.deleteMany({ where: { venueId } })
  await prisma.customer.deleteMany({ where: { venueId } })
  await prisma.discount.deleteMany({ where: { venueId } })
  await prisma.customerGroup.deleteMany({ where: { venueId } })
  await prisma.product.deleteMany({ where: { venueId } })
  await prisma.menuCategory.deleteMany({ where: { venueId } })
  await prisma.staffVenue.deleteMany({ where: { venueId } })
  await prisma.staff.deleteMany({ where: { id: staffId } })
  await prisma.venue.deleteMany({ where: { id: venueId } })
  await prisma.organization.deleteMany({ where: { id: venueId } })
})

const app = express()
app.use(express.json())
app.post('/venues/:venueId/coupons/validate', validarEnPos)

const mesa = async (customerId: string | null, cafes = 1) =>
  (
    await prisma.order.create({
      data: {
        venueId,
        customerId,
        orderNumber: randomUUID(),
        subtotal: 100 * cafes,
        taxAmount: 0,
        total: 100 * cafes,
        remainingBalance: 100 * cafes,
        items: {
          create: Array.from({ length: cafes }, () => ({
            productId: cafeId,
            productName: 'Café',
            quantity: 1,
            unitPrice: 100,
            total: 100,
            taxAmount: 0,
          })),
        },
      },
    })
  ).id
const ventaPos = (code: string, customerId: string | null) =>
  crearEnPos(venueId, {
    staffId,
    source: 'AVOQADO_ANDROID',
    orderType: 'TAKEOUT',
    items: [{ productId: cafeId, quantity: 1 }],
    couponCode: code,
    ...(customerId ? { customerId } : {}),
  } as any)
const ventaTerminal = (code: string, customerId: string | null) =>
  crearEnTerminal(venueId, {
    items: [{ productId: cafeId, quantity: 1 }],
    staffId,
    taxAmount: 0,
    subtotal: 100,
    discount: 20,
    total: 80,
    tip: 0,
    couponCode: code,
    ...(customerId ? { customerId } : {}),
  } as any)
const cuponesDe = (orderId: string) => prisma.orderDiscount.count({ where: { orderId, couponCodeId: { not: null } } })
const totalDe = async (id: string) => Number((await prisma.order.findUniqueOrThrow({ where: { id } })).total)

/** Cada puerta contesta lo mismo: `null` = entró con sus $20; si no, el texto que lee la cajera. */
const PUERTAS: Array<[string, (code: string, customerId: string | null) => Promise<string | null>]> = [
  [
    'POS · Cobrar, al teclearlo',
    async (code, customerId) => {
      const r = await request(app).post(`/venues/${venueId}/coupons/validate`).send({ code, orderTotal: 100, customerId })
      // Las apps instaladas sólo aceptan `scope: 'ORDER'`.
      if (r.body.data.valid) expect(r.body.data.coupon.discount).toMatchObject({ scope: 'ORDER', value: 20 })
      return r.body.data.valid ? null : r.body.data.error
    },
  ],
  [
    'TPV · Cobrar, al teclearlo',
    async (code, customerId) => {
      const r = await validarEnTerminal(venueId, code, 100, customerId ?? undefined)
      if (r.valid) expect(r).toMatchObject({ scope: 'ORDER', estimatedSavings: 20 })
      return r.valid ? null : r.message
    },
  ],
  [
    'POS · Cobrar, al crear la venta',
    async (code, customerId) => {
      try {
        const orden = await ventaPos(code, customerId)
        expect(Number(orden.total)).toBe(80)
        expect(await cuponesDe(orden.id)).toBe(1)
        return null
      } catch (e: any) {
        expect(e.statusCode).toBe(400)
        return e.message
      }
    },
  ],
  [
    'TPV · Cobrar, al crear la venta',
    async (code, customerId) => {
      try {
        const orden = await ventaTerminal(code, customerId)
        expect(Number(orden.total)).toBe(80)
        return null
      } catch (e: any) {
        expect(e.statusCode).toBe(400)
        return e.message
      }
    },
  ],
  [
    'Mesas (POS y TPV)',
    async (code, customerId) => {
      const orderId = await mesa(customerId)
      const r = await applyCouponCode(venueId, orderId, code, staffVenueId)
      expect(await cuponesDe(orderId)).toBe(r.success ? 1 : 0)
      expect(await totalDe(orderId)).toBe(r.success ? 80 : 100)
      return r.success ? null : (r.error ?? '')
    },
  ],
]

describe.each(PUERTAS)('🔴 D22 · %s', (_puerta, poner) => {
  it('el código del grupo entra para su gente', async () => {
    expect(await poner(codigo, ana)).toBeNull()
  })
  it('a alguien de otro grupo se le dice que no es para él', async () => {
    expect(await poner(codigo, beto)).toBe(NO_ES_DEL_GRUPO)
  })
  it('sin cliente, pide elegirlo primero', async () => {
    expect(await poner(codigo, null)).toBe(SIN_CLIENTE)
  })
  it('con el grupo eliminado ya no entra para nadie', async () => {
    expect(await poner(deGrupoEliminado, eva)).toBe(NO_ES_DEL_GRUPO)
  })
  it('uno que el dueño pasó de «Grupo de Clientes» a «Orden Completa» vale para todos, aunque conserve el grupo guardado (r1 #1)', async () => {
    expect(await poner(deCuentaConGrupo, null)).toBeNull()
    expect(await poner(deCuentaConGrupo, beto)).toBeNull()
  })
  it('control: el cupón para todos entra con y sin cliente', async () => {
    expect(await poner(paraTodos, null)).toBeNull()
    expect(await poner(paraTodos, beto)).toBeNull()
  })
})

describe('🔴 D22 · en una mesa, el cupón del grupo sigue a su gente', () => {
  const conCupon = async () => {
    const orderId = await mesa(ana)
    expect(await applyCouponCode(venueId, orderId, codigo, staffVenueId)).toMatchObject({ success: true, amount: 20 })
    return orderId
  }

  it('cambiar a Ana por Beto, o quitarla, se lleva el cupón y la cuenta vuelve a su total', async () => {
    for (const nuevo of [beto, '']) {
      const orderId = await conCupon()
      await updateOrderDetails(venueId, orderId, { customerId: nuevo })
      expect(await cuponesDe(orderId)).toBe(0)
      expect(await totalDe(orderId)).toBe(100)
    }
  })

  it('cambiar a Ana por Clara, del mismo grupo, lo conserva', async () => {
    const orderId = await conCupon()
    await updateOrderDetails(venueId, orderId, { customerId: clara })
    expect(await cuponesDe(orderId)).toBe(1)
    expect(await totalDe(orderId)).toBe(80)
  })

  it.each(['PERCENTAGE', 'FIXED_AMOUNT'] as const)('con una cortesía encima también se va, y al quitarla no regresa (%s)', async type => {
    const orderId = await mesa(ana)
    const code = await cupon('CUSTOMER_GROUP', grupoId, type)
    expect(await applyCouponCode(venueId, orderId, code, staffVenueId)).toMatchObject({ success: true, amount: 20 })
    const { id: cafe } = await prisma.orderItem.findFirstOrThrow({ where: { orderId } })
    await compItems(venueId, orderId, { itemIds: [cafe], reason: 'Q', staffId, performedBy: staffId })
    await updateOrderDetails(venueId, orderId, { customerId: beto })
    const cortesia = await prisma.orderDiscount.findFirstOrThrow({ where: { orderId, isComp: true } })
    await removeOrderDiscount(venueId, orderId, cortesia.id, staffId)
    expect(await cuponesDe(orderId)).toBe(0)
    expect(await totalDe(orderId)).toBe(100)
  })

  it('en la cuenta separada, que nace sin cliente, también se va al ponerle a alguien de fuera; con alguien del grupo se queda (r1 #2)', async () => {
    for (const [quien, cupones, total] of [
      [beto, 0, 100],
      [clara, 1, 80],
    ] as const) {
      const orderId = await mesa(ana, 2)
      await applyCouponCode(venueId, orderId, codigo, staffVenueId)
      const [item] = await prisma.orderItem.findMany({ where: { orderId }, select: { id: true }, take: 2 })
      const { created } = await splitOrderItems(venueId, orderId, [item.id], staffId)
      expect(await cuponesDe(created.id)).toBe(1)
      await updateOrderDetails(venueId, created.id, { customerId: quien })
      expect(await cuponesDe(created.id)).toBe(cupones)
      expect(await totalDe(created.id)).toBe(total)
    }
  })

  it('control: el cupón para todos, y el que pasó a «Orden Completa», se quedan al cambiar de cliente', async () => {
    for (const code of [paraTodos, deCuentaConGrupo]) {
      const orderId = await mesa(ana)
      await applyCouponCode(venueId, orderId, code, staffVenueId)
      await updateOrderDetails(venueId, orderId, { customerId: beto })
      expect(await totalDe(orderId)).toBe(80)
    }
  })

  it('con un abono ya recibido no se cambia al cliente: el total de la cuenta no se mueve', async () => {
    const orderId = await conCupon()
    await payCashOrder(venueId, orderId, { amount: 4000, tip: 0, staffId, idempotencyKey: `abono-${orderId}` })
    await expect(updateOrderDetails(venueId, orderId, { customerId: beto })).rejects.toMatchObject({ code: CAMBIO_DE_CLIENTA_CON_ABONO })
    expect((await prisma.order.findUniqueOrThrow({ where: { id: orderId } })).customerId).toBe(ana)
    expect(await totalDe(orderId)).toBe(80)
  })
})

it('🔴 D22 · la venta ya cobrada sin internet entra siempre, aunque el cliente no sea del grupo', async () => {
  const orden = await crearEnPos(venueId, {
    staffId,
    source: 'AVOQADO_ANDROID',
    orderType: 'TAKEOUT',
    items: [{ productId: cafeId, quantity: 1 }],
    couponCode: codigo,
    discount: 2000,
    customerId: beto,
    isOfflineReplay: true,
    externalId: `cola-${randomUUID()}`,
  } as any)
  expect(orden.id).toBeTruthy()
})

it('D22 · cobrada, cuenta un uso a nombre de quien sí es del grupo', async () => {
  const orden = await ventaPos(codigo, ana)
  await payCashOrder(venueId, orden.id, { amount: 8000, tip: 0, staffId, idempotencyKey: `c-${orden.id}` })
  expect(await prisma.couponRedemption.findUniqueOrThrow({ where: { orderId: orden.id } })).toMatchObject({ customerId: ana })
})
