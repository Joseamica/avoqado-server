/**
 * 🔴 DINERO (hz:3d4be3d8:D3) · contra PostgreSQL y por las puertas reales de Mesas (la ruta con internet, la cola sin red y, con
 * hz:2eb4740a:D13, la ruta de la terminal): cada renglón nuevo de la ronda guarda el descuento que la caja puso solo, y lo que ya había en
 * la cuenta (otro descuento, el cobro por servicio, un abono, lo anulado, lo reenviado) sigue saliendo como siempre.
 *
 * Sólo contra una base DESECHABLE (`avq-verify` la crea), nunca av-db-25.
 */
import { randomUUID } from 'crypto'
import { Prisma } from '@prisma/client'
import express, { type ErrorRequestHandler } from 'express'
import request from 'supertest'

import { generateAccessToken } from '@/jwt.service'
import { runWithContext } from '@/observability/executionContext'
import mobileRoutes from '@/routes/mobile.routes'
import tpvRoutes from '@/routes/tpv.routes'
import { firmarReglaDeCaja, generateAccessToken as tokenDeLaTerminal, type ReglaDeCaja, StaffRole } from '@/security'
import { deleteDiscount, updateDiscount } from '@/services/dashboard/discount.dashboard.service'
import { compOrderItem } from '@/services/mobile/comp-item.mobile.service'
import {
  applyOrderDiscount,
  cancelOrder,
  mergeOrders,
  payCashOrder,
  removeOrderDiscount,
  splitOrderBySeat,
  splitOrderItems,
} from '@/services/mobile/order.mobile.service'
import { processIntents } from '@/services/mobile/sync.mobile.service'
import { voidOrderItem } from '@/services/mobile/void-item.mobile.service'
import * as automatico from '@/services/shared/decidirAutomatico'
import { applyPredefinedDiscount, removeDiscount } from '@/services/tpv/discount.tpv.service'
import { addItemsToOrder, createOrderWithItems, voidItems } from '@/services/tpv/order.tpv.service'
import { assignTable, moveOrderToTable } from '@/services/tpv/table.tpv.service'
import prisma from '@/utils/prismaClient'
import { aparcarLaSiguienteTransaccion, aTiempo, enEspera, esperarBloqueado } from '@tests/__helpers__/candadosDePostgres'
import { crearNegocioDePrueba, limpiarNegocioDePrueba } from '../giftCards/sembrarTarjetasDeRegalo'

jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn(), broadcastToUser: jest.fn() },
}))
// El módulo real, con una espía para meter al dueño (o a otra mesa) justo antes o después de que la ronda toma sus descuentos.
jest.mock('@/services/shared/decidirAutomatico', () => {
  const real = jest.requireActual('@/services/shared/decidirAutomatico')
  return { ...real, desligarBorradosEnTx: jest.fn(real.desligarBorradosEnTx) }
})

jest.setTimeout(120_000)

const MINUTO = 60_000
const hace = (minutos: number) => new Date(Date.now() - minutos * MINUTO)
const D = (n: number) => new Prisma.Decimal(n)
let organizationId: string
let venueId: string
let staffId: string
let categoryId: string
let descuento: { id: string }
let seq = 0

const caja = express()
caja.use(express.json())
caja.use((_req, _res, next) => runWithContext({ correlationId: randomUUID(), source: 'http', entrypoint: 'prueba' }, () => next()))
caja.use('/m', mobileRoutes)
caja.use('/t', tpvRoutes)
const errores: ErrorRequestHandler = (e, _req, res, _next) => {
  res.status(e.statusCode ?? 500).json({ code: e.code, message: e.message })
}
caja.use(errores)

/** La regla de 20 % como bajó a la caja una hora antes de vender, firmada. */
const firmada = (cambio: Partial<ReglaDeCaja> = {}, negocio = venueId, vendida = Date.now()) => ({
  firma: firmarReglaDeCaja(
    negocio,
    {
      id: descuento.id,
      name: 'Tardes',
      value: 20,
      validFrom: null,
      validUntil: null,
      daysOfWeek: [],
      timeFrom: null,
      timeUntil: null,
      ...cambio,
    },
    new Date(vendida - 60 * MINUTO),
  ),
  addedAt: new Date(vendida).toISOString(),
})
const crearDescuento = (cambio: object = {}) =>
  prisma.discount.create({
    data: { venueId, name: 'Tardes', type: 'PERCENTAGE', value: D(20), scope: 'ITEM', autoApplyInPos: true, ...cambio },
    select: { id: true },
  })
const producto = (precio = 100, cambio: object = {}) =>
  prisma.product.create({ data: { venueId, categoryId, sku: randomUUID(), name: 'Café', price: D(precio), ...cambio } })
const renglon = (productId: string, autoDiscount: unknown = firmada(), extra: object = {}) => ({
  productId,
  quantity: 1,
  ...(autoDiscount === undefined ? {} : { autoDiscount }),
  ...extra,
})
const sin = (productId: string, extra: object = {}) => ({ productId, quantity: 1, ...extra })

async function mesa(covers = 2): Promise<string> {
  const { id } = await prisma.table.create({ data: { venueId, number: randomUUID(), capacity: 8, qrCode: randomUUID() } })
  return (await assignTable(venueId, id, staffId, covers)).order.id
}
// Entre dos rondas manda la hora: `externalId` empieza con la llave de la ronda, que es al azar.
const enSuOrden = [{ createdAt: 'asc' as const }, { sequence: 'asc' as const }, { externalId: 'asc' as const }]
const guardada = (id: string) =>
  prisma.order.findUniqueOrThrow({
    where: { id },
    include: { items: { orderBy: enSuOrden }, orderDiscounts: { orderBy: { createdAt: 'asc' } } },
  })
type Cuenta = Awaited<ReturnType<typeof guardada>>

/** «Enviar» con internet, por la ruta real. */
async function pedir(orderId: string, items: object[]) {
  const { version } = await prisma.order.findUniqueOrThrow({ where: { id: orderId }, select: { version: true } })
  return request(caja)
    .post(`/m/venues/${venueId}/orders/${orderId}/items`)
    .set('Authorization', `Bearer ${generateAccessToken(staffId, organizationId, venueId, StaffRole.CASHIER)}`)
    .send({ items, version })
}
async function enviar(orderId: string, items: object[]): Promise<Cuenta> {
  const r = await pedir(orderId, items)
  expect([r.status, r.body.message]).toEqual([200, `Added ${items.length} item(s) to order`])
  return guardada(orderId)
}
/** El carrito que manda la terminal con internet, por su ruta real. Sin `version`, la de ahora. */
async function pedirDeLaTerminal(orderId: string, items: object[], o: { version?: number; serie?: string } = {}) {
  const sesion = { userId: staffId, staffId, orgId: organizationId, venueId, role: StaffRole.CASHIER, terminalSerialNumber: o.serie }
  return request(caja)
    .patch(`/t/venues/${venueId}/orders/${orderId}/items`)
    .set('Authorization', `Bearer ${tokenDeLaTerminal(sesion)}`)
    .send({ items, version: o.version ?? (await guardada(orderId)).version })
}
async function deLaTerminal(orderId: string, items: object[], serie?: string): Promise<Cuenta> {
  const r = await pedirDeLaTerminal(orderId, items, { serie })
  expect([r.status, r.body.message]).toEqual([200, `Added ${items.length} item(s) to order`])
  return guardada(orderId)
}
/** La misma ronda, por la cola sin red. `id` es la llave de la ronda. La sube quien no puede dar cortesías. */
async function deLaCola(orderId: string, items: object[], o: { id?: string; haceMinutos?: number } = {}) {
  const intent = {
    id: o.id ?? randomUUID(),
    seq: ++seq,
    type: 'ADD_ITEMS' as const,
    payload: { orderId, items },
    createdAtLocal: hace(o.haceMinutos ?? 1).getTime(),
  }
  const authorizeIntent = (_intent: unknown, permiso: string) => permiso !== 'orders:comp'
  const [ack] = await processIntents({ venueId, staffId, deviceId: 'tablet', intents: [intent] as any, authorizeIntent })
  expect([ack.status, ack.message]).toEqual(['ACKED', undefined])
  return ack
}
const encolar = async (orderId: string, items: object[]) => {
  await deLaCola(orderId, items)
  return guardada(orderId)
}
const PUERTAS = [
  ['con internet', enviar],
  ['de la cola', encolar],
] as const

const dinero = (o: Cuenta) => [o.subtotal, o.discountAmount, o.total].map(Number)
const usos = async (id = descuento.id) => (await prisma.discount.findUnique({ where: { id } }))?.currentUses
const rastros = (orderId: string) =>
  prisma.activityLog.findMany({ where: { venueId, entityId: orderId, action: 'ORDER_AUTO_DISCOUNT_UNVERIFIED' }, take: 5 })
const motivos = async (orderId: string) => (await rastros(orderId)).map(r => (r.data as any).renglones.map((x: any) => x.motivo))
const conDescuento = (o: Cuenta) => o.items.find(i => i.appliedDiscountId)!
const anular = (o: Cuenta, itemId: string) =>
  voidOrderItem({ venueId, orderId: o.id, itemId, reason: 'Se pidió por error', actorId: staffId })
const anularEnLaTerminal = (o: Cuenta, itemId: string) =>
  voidItems(venueId, o.id, { itemIds: [itemId], reason: 'Se pidió por error', staffId, expectedVersion: o.version })

beforeAll(async () => {
  ;({ organizationId, venueId, staffId } = await crearNegocioDePrueba('automatico-mesas'))
  await prisma.venue.update({ where: { id: venueId }, data: { seatCapExempt: true, type: 'RESTAURANT' } })
  await prisma.venueSettings.create({ data: { venueId, enableShifts: false, requirePinLogin: false } })
  categoryId = (await prisma.menuCategory.create({ data: { venueId, name: 'Bebidas', slug: randomUUID() }, select: { id: true } })).id
})
beforeEach(async () => {
  descuento = await crearDescuento()
})
afterAll(async () => {
  if (!venueId) return // sin negocio, un deleteMany sin filtro borraría tablas enteras
  await limpiarNegocioDePrueba(venueId)
  await prisma.table.deleteMany({ where: { venueId } })
  await prisma.activityLog.deleteMany({ where: { venueId } })
  await prisma.discount.deleteMany({ where: { venueId } })
  await prisma.promotion.deleteMany({ where: { venueId } })
  await prisma.product.deleteMany({ where: { venueId } })
  await prisma.menuCategory.deleteMany({ where: { venueId } })
})

describe('🔴 la ronda guarda el descuento que la caja puso solo', () => {
  it.each(PUERTAS)('%s: dos cafés de $100, uno con 20 %% ⇒ 200 − 20 = 180, una fila, un uso y sin rastro', async (_n, mandar) => {
    const p = await producto()
    const cuenta = await mandar(await mesa(), [renglon(p.id), sin(p.id)])

    expect(dinero(cuenta)).toEqual([200, 20, 180])
    expect(Number(cuenta.remainingBalance)).toBe(180)
    const conEl = conDescuento(cuenta)
    expect([conEl.total, conEl.discountAmount].map(Number)).toEqual([100, 20])
    expect(cuenta.items.filter(i => i.id !== conEl.id).map(i => [Number(i.discountAmount), i.appliedDiscountId])).toEqual([[0, null]])
    expect(cuenta.orderDiscounts).toHaveLength(1)
    expect(cuenta.orderDiscounts[0]).toMatchObject({
      discountId: descuento.id,
      name: 'Tardes',
      isAutomatic: true,
      isManual: false,
      appliedById: null,
      authorizedById: null,
      appliedToItemIds: [conEl.id],
      reparto: { espejo: true, renglones: { [conEl.id]: 2000 } },
    })
    expect(await usos()).toBe(1)
    expect(await motivos(cuenta.id)).toEqual([])

    // La siguiente ronda no trae automático: el primero conserva el suyo.
    const despues = await mandar(cuenta.id, [sin(p.id)])
    expect(dinero(despues)).toEqual([300, 20, 280])
    expect(despues.orderDiscounts.map(f => f.id)).toEqual([cuenta.orderDiscounts[0].id])
    expect(await usos()).toBe(1)
  })

  it('queda igual que un producto con su descuento elegido a mano en una mesa, menos quién lo puso y la marca de su uso', async () => {
    const p = await producto()
    const automatico = await enviar(await mesa(), [renglon(p.id)])
    const { id: tableId } = await prisma.table.create({ data: { venueId, number: randomUUID(), capacity: 4, qrCode: randomUUID() } })
    const aMano = await createOrderWithItems(venueId, {
      staffId,
      tableId,
      items: [{ productId: p.id, quantity: 1, unitPrice: 100, itemDiscountId: descuento.id }],
      taxAmount: 0,
      subtotal: 100,
      total: 80,
      tip: 0,
    }).then(o => guardada(o.id))

    expect(dinero(automatico)).toEqual(dinero(aMano))
    const delRenglon = (o: Cuenta) => {
      const { total, discountAmount, unitPrice, taxAmount, quantity, isCortesia, appliedDiscountId } = o.items[0]
      return { dinero: [total, discountAmount, unitPrice, taxAmount].map(Number), quantity, isCortesia, appliedDiscountId }
    }
    expect(delRenglon(automatico)).toEqual(delRenglon(aMano))
    const deLaFila = (o: Cuenta) => {
      const { id, orderId, createdAt, appliedToItemIds, reparto, ...resto } = o.orderDiscounts[0]
      expect([id, orderId, createdAt]).toEqual([expect.any(String), o.id, expect.any(Date)])
      const iguales = JSON.parse(
        JSON.stringify({ ...resto, reparto })
          .split(o.items[0].id)
          .join('EL RENGLÓN'),
      )
      return { ...iguales, esSuRenglon: appliedToItemIds[0] === o.items[0].id }
    }
    expect(deLaFila(automatico)).toEqual({
      ...deLaFila(aMano),
      isAutomatic: true,
      isManual: false,
      appliedById: null,
      usoContado: true,
    })
  })

  it('el % va sobre el importe con extras y cantidad, sobre el peso, y sobre el precio que vio el cliente', async () => {
    const cafe = await producto(50)
    const queso = await producto(99.9, { soldByWeight: true })
    const grupo = await prisma.modifierGroup.create({ data: { venueId, name: randomUUID() } })
    const avena = await prisma.modifier.create({ data: { groupId: grupo.id, name: 'Leche de avena', price: D(10) } })
    const catalogAt = new Date().toISOString()
    await prisma.product.update({ where: { id: cafe.id }, data: { price: D(70) } })
    const cuenta = await enviar(await mesa(), [
      renglon(cafe.id, firmada(), {
        quantity: 3,
        modifierIds: [avena.id],
        displayedUnitPrice: 5000,
        displayedModifierPrices: { [avena.id]: 1000 },
        catalogAt,
      }),
      renglon(queso.id, firmada(), { weightQuantity: 0.333 }),
    ])
    // (50 + 10) × 3 = 180 ⇒ 36. 99.90 × 0.333 = 33.27 ⇒ 6.65.
    expect(cuenta.items.map(i => [Number(i.total), Number(i.discountAmount)]).sort((a, b) => b[0] - a[0])).toEqual([
      [180, 36],
      [33.27, 6.65],
    ])
    expect(dinero(cuenta)).toEqual([213.27, 42.65, 170.62])
  })

  it('una rebaja de 0 centavos no deja nada', async () => {
    const p = await producto(0.01)
    const cuenta = await enviar(await mesa(), [renglon(p.id)])
    expect(dinero(cuenta)).toEqual([0.01, 0, 0.01])
    expect([cuenta.items[0].appliedDiscountId, cuenta.orderDiscounts, await usos()]).toEqual([null, [], 0])
  })

  it('sólo en un producto sin otra rebaja: ni en una cortesía ni en un importe libre, aunque su firma sea mala', async () => {
    const p = await producto()
    const orderId = await mesa()
    const { version } = await guardada(orderId)
    // Directo al servicio: por la ruta, regalar pide otro permiso.
    await addItemsToOrder(
      venueId,
      orderId,
      [
        renglon(p.id, 'x', { isCortesia: true, cortesiaReason: 'Cumpleaños' }),
        { customName: 'Descorche', customUnitPriceCents: 5000, quantity: 1, autoDiscount: firmada() },
      ] as any,
      version,
      true,
    )
    const cuenta = await guardada(orderId)
    expect(cuenta.items.map(i => [Number(i.total), Number(i.discountAmount)]).sort((x, y) => x[0] - y[0])).toEqual([
      [0, 100],
      [50, 0],
    ])
    expect([Number(cuenta.total), cuenta.orderDiscounts.filter(f => f.isAutomatic), await usos(), await motivos(orderId)]).toEqual([
      50,
      [],
      0,
      [],
    ])
  })

  it('junto a un combo: el combo conserva su precio, aunque traiga el campo, y sólo el producto suelto se rebaja', async () => {
    const p = await producto()
    const pan = await producto(30)
    const promo = await prisma.promotion.create({
      data: {
        venueId,
        name: 'Combo pan',
        type: 'BUNDLE',
        pricingMode: 'FIXED_TOTAL',
        priceCents: 2500,
        status: 'PUBLISHED',
        daysOfWeek: [],
        groups: { create: [{ name: 'Pan', displayOrder: 0, options: { create: [{ productId: pan.id }] } }] },
      },
      include: { groups: { include: { options: true } } },
    })
    const [grupo] = promo.groups
    const combo = {
      quantity: 1,
      autoDiscount: firmada(),
      promotionRef: {
        promotionId: promo.id,
        promotionInstanceId: randomUUID(),
        selections: [{ groupId: grupo.id, optionId: grupo.options[0].id }],
      },
    }
    const solo = await enviar(await mesa(), [{ ...combo, promotionRef: { ...combo.promotionRef, promotionInstanceId: randomUUID() } }])
    const cuenta = await enviar(await mesa(), [combo, renglon(p.id)])
    expect(Number(solo.total)).toBe(25)
    expect(dinero(cuenta)).toEqual([Number(solo.subtotal) + 100, Number(solo.discountAmount) + 20, 105])
    expect(cuenta.orderDiscounts.filter(f => f.isAutomatic).map(f => f.appliedToItemIds)).toEqual([[conDescuento(cuenta).id]])
    expect(await usos()).toBe(1)
  })

  it('un renglón de la TERMINAL sin su llave lo ignora: guarda lo de siempre', async () => {
    const p = await producto()
    const cuenta = await deLaTerminal(await mesa(), [renglon(p.id, 'x'), renglon(p.id), sin(p.id)])
    expect(cuenta.items.map(i => [i.quantity, Number(i.total), Number(i.discountAmount)])).toEqual([[3, 300, 0]])
    expect([dinero(cuenta), cuenta.orderDiscounts, await usos()]).toEqual([[300, 0, 300], [], 0])
  })

  // Fija lo que pasa HOY, no lo que debería: al cambiar la cantidad de un renglón ya guardado, la terminal no vuelve a sacar el %.
  it.each([
    [20, { antes: [200, 40, 160], despues: [100, 40, 60], fila: 40 }],
    [60, { antes: [200, 120, 80], despues: [100, 120, 0], fila: 120 }],
  ])('la TERMINAL baja de 2 a 1 un renglón que ya traía su automático de %s %%: conserva los pesos rebajados', async (value, hoy) => {
    const p = await producto()
    const antes = await enviar(await mesa(), [renglon(p.id, firmada({ value }), { quantity: 2 })])
    expect(dinero(antes)).toEqual(hoy.antes)
    // La terminal manda como llave el id del renglón que bajó del servidor. Aunque traiga otra vez su regla, ya no es nuevo.
    const cuenta = await deLaTerminal(antes.id, [renglon(p.id, firmada({ value }), { externalId: antes.items[0].id })])
    expect({
      cuenta: dinero(cuenta),
      renglones: cuenta.items.map(i => [i.quantity, Number(i.total), Number(i.discountAmount), i.appliedDiscountId]),
      filas: cuenta.orderDiscounts.map(f => [f.discountId, Number(f.amount), Object.values((f.reparto as any).renglones)]),
      usos: await usos(),
    }).toEqual({
      cuenta: hoy.despues,
      renglones: [[1, 100, hoy.fila, descuento.id]],
      filas: [[descuento.id, hoy.fila, [hoy.fila * 100]]],
      usos: 1,
    })
  })
})

describe('🔴 hz:2eb4740a:D14 · «$10 menos» en cada pieza', () => {
  const menos10 = (vendida?: number) => firmada({ value: undefined, montoCents: 1000 }, venueId, vendida)
  beforeEach(async () => {
    descuento = await crearDescuento({ type: 'FIXED_AMOUNT', value: D(10) })
  })
  /** Lo guardado: el dinero de la cuenta y de cada renglón, y la fila que lo explica. */
  const loGuardado = (o: Cuenta) => ({
    cuenta: [...dinero(o), Number(o.remainingBalance)],
    renglones: o.items.map(i => [Number(i.total), Number(i.discountAmount), i.isCortesia, i.appliedDiscountId]),
    filas: o.items.flatMap(i =>
      o.orderDiscounts
        .filter(f => f.appliedToItemIds[0] === i.id)
        .map(f => [f.type, Number(f.value), Number(f.amount), f.discountId, f.isAutomatic, f.isComp, (f.reparto as any).renglones[i.id]]),
    ),
  })

  // Las mismas cuentas en los cuatro caminos que guardan una venta. Quien la manda es CAJERO: no puede dar cortesías.
  it.each([...PUERTAS, ['de la terminal', deLaTerminal] as const])(
    '%s: tres cafés de $50, uno de $8, uno de $8 con un extra de $5 y medio kilo a $180: cada quien su fila en pesos y su uso',
    async (_n, mandar) => {
      const [cafe, pan, queso] = [await producto(50), await producto(8), await producto(180, { soldByWeight: true })]
      const { id: groupId } = await prisma.modifierGroup.create({ data: { venueId, name: randomUUID() } })
      const { id: avena } = await prisma.modifier.create({ data: { groupId, name: 'Leche de avena', price: D(5) } })
      const ronda = randomUUID()
      const lineas = [
        renglon(cafe.id, menos10(), { quantity: 3 }),
        renglon(pan.id, menos10()),
        renglon(pan.id, menos10(), { modifierIds: [avena] }),
        renglon(queso.id, menos10(), { weightQuantity: 0.5 }),
      ]
      const cuenta = await mandar(
        await mesa(),
        lineas.map((l, n) => ({ ...l, externalId: `sync:${ronda}:${n}` })),
      )
      expect(loGuardado(cuenta)).toEqual({
        cuenta: [261, 53, 208, 208],
        renglones: [
          [150, 30, false, descuento.id],
          [8, 8, false, descuento.id],
          [13, 10, false, descuento.id],
          [90, 5, false, descuento.id],
        ],
        filas: [30, 8, 10, 5].map(rebaja => ['FIXED_AMOUNT', 10, rebaja, descuento.id, true, false, rebaja * 100]),
      })
      expect(cuenta.orderDiscounts).toHaveLength(4)
      expect([await usos(), await motivos(cuenta.id)]).toEqual([4, []]) // en Mesas, uno por producto rebajado
    },
  )

  it('1.005 kg a $180 el kilo con «$5 menos»: rebaja $5.03, por gramos enteros', async () => {
    descuento = await crearDescuento({ type: 'FIXED_AMOUNT', value: D(5) })
    const p = await producto(180, { soldByWeight: true })
    const cuenta = await enviar(await mesa(), [renglon(p.id, firmada({ value: undefined, montoCents: 500 }), { weightQuantity: 1.005 })])
    expect(loGuardado(cuenta)).toEqual({
      cuenta: [180.9, 5.03, 175.87, 175.87],
      renglones: [[180.9, 5.03, false, descuento.id]],
      filas: [['FIXED_AMOUNT', 5, 5.03, descuento.id, true, false, 503]],
    })
  })

  it.each(PUERTAS)('%s: uno de $8 deja la cuenta en $0.00 y abierta; lo que llega después se debe completo', async (_n, mandar) => {
    const p = await producto(8)
    const enCero = await mandar(await mesa(), [renglon(p.id, menos10())])
    expect(loGuardado(enCero)).toMatchObject({ cuenta: [8, 8, 0, 0], renglones: [[8, 8, false, descuento.id]] })
    expect([enCero.paymentStatus, enCero.completedAt]).toEqual(['PENDING', null])

    const libre = { customName: 'Descorche', customUnitPriceCents: 2000, quantity: 1, autoDiscount: menos10() }
    const conLibre = await mandar(enCero.id, [libre])
    expect(loGuardado(conLibre)).toMatchObject({
      cuenta: [28, 8, 20, 20],
      renglones: [
        [8, 8, false, descuento.id],
        [20, 0, false, null],
      ],
    })
    expect(conLibre.orderDiscounts).toHaveLength(1)
    expect(await usos()).toBe(1)
  })

  it('la cuenta en $0.00 se cierra como cualquier otra de $0', async () => {
    const p = await producto(8)
    const { id } = await enviar(await mesa(), [renglon(p.id, menos10())])
    await payCashOrder(venueId, id, { amount: 0, tip: 0, staffId, idempotencyKey: randomUUID() })
    const cerrada = await guardada(id)
    expect([cerrada.paymentStatus, ...dinero(cerrada), Number(cerrada.remainingBalance)]).toEqual(['PAID', 8, 8, 0, 0])
  })

  it('la mesa ya cobrada y el dueño ya lo subió a $15: la ronda tardía entra en su cuenta aparte con los $10 que vio el cliente', async () => {
    const p = await producto(50)
    const orderId = (await enviar(await mesa(), [sin(p.id)])).id
    await payCashOrder(venueId, orderId, { amount: 5000, tip: 0, staffId, idempotencyKey: randomUUID() })
    const cobrada = await guardada(orderId)
    const id = randomUUID()
    const items = [renglon(p.id, menos10(), { quantity: 3 })]
    await prisma.discount.update({ where: { id: descuento.id }, data: { value: D(15) } })

    const subir = async () => ((await deLaCola(orderId, items, { id })).result as any).cuentaAparte.orderId as string
    const aparte = await guardada(await subir())
    expect(aparte.id).not.toBe(orderId)
    expect(loGuardado(aparte)).toEqual({
      cuenta: [150, 30, 120, 120],
      renglones: [[150, 30, false, descuento.id]],
      filas: [['FIXED_AMOUNT', 10, 30, descuento.id, true, false, 3000]],
    })
    expect([await usos(), await motivos(aparte.id)]).toEqual([1, [['DESCUENTO_CAMBIO']]])
    expect(await guardada(orderId)).toEqual(cobrada)

    // Reenviada: con la respuesta guardada y, si el servidor murió antes de guardarla, procesándola otra vez.
    const cuentas = await prisma.order.count({ where: { venueId } })
    for (const olvidar of [false, true]) {
      if (olvidar) expect((await prisma.posSyncIntent.deleteMany({ where: { venueId, idempotencyKey: id } })).count).toBe(1)
      expect(await subir()).toBe(aparte.id)
      expect([await guardada(aparte.id), await guardada(orderId), await usos()]).toEqual([aparte, cobrada, 1])
      expect([await prisma.order.count({ where: { venueId } }), await motivos(aparte.id)]).toEqual([cuentas, [['DESCUENTO_CAMBIO']]])
    }
  })

  it('la misma ronda tres días después, con el descuento ya borrado: haya entrado o no, una sola vez y con lo que vio el cliente', async () => {
    const p = await producto(50)
    const [id, otra] = [randomUUID(), randomUUID()]
    const haceMinutos = 3 * 24 * 60
    const vendida = hace(haceMinutos).getTime()
    const deRonda = (ronda: string) => [renglon(p.id, menos10(vendida), { quantity: 3, externalId: `sync:${ronda}:0` })]
    const [yaEntro, noHabiaLlegado] = [deRonda(id), deRonda(otra)]
    const primera = await enviar(await mesa(), yaEntro)
    const segunda = await mesa()
    await prisma.discount.delete({ where: { id: descuento.id } })

    await deLaCola(primera.id, yaEntro, { id, haceMinutos })
    await deLaCola(segunda, noHabiaLlegado, { id: otra, haceMinutos })
    for (const [orderId, dichos] of [
      [primera.id, []],
      [segunda, [['DESCUENTO_BORRADO']]],
    ] as const) {
      expect(loGuardado(await guardada(orderId))).toEqual({
        cuenta: [150, 30, 120, 120],
        renglones: [[150, 30, false, null]],
        filas: [['FIXED_AMOUNT', 10, 30, null, true, false, 3000]],
      })
      expect(await motivos(orderId)).toEqual(dichos)
    }
  })

  // Lo que pasa después con la cuenta: el importe viaja entero con su renglón y la fila sigue diciendo 10 por pieza y 30 en total.
  describe.each(PUERTAS)('%s: tres cafés de $50 y un pan de $20, y luego el dueño lo sube a $15', (_n, mandar) => {
    const elPan = [20, 0, false, null]
    const elCafe = () => [150, 30, false, descuento.id]
    const suFila = () => ['FIXED_AMOUNT', 10, 30, descuento.id, true, false, 3000]
    const soloElCafe = () => ({ cuenta: [150, 30, 120, 120], renglones: [elCafe()], filas: [suFila()] })
    const soloElPan = { cuenta: [20, 0, 20, 20], renglones: [elPan], filas: [] }
    /** El pan es del puesto 1, que al dividir se queda; los cafés, del 2. */
    const laCuenta = async () => {
      const [cafe, pan] = [await producto(50), await producto(20)]
      const { id } = await mandar(await mesa(), [sin(pan.id, { seat: 1 })])
      const cuenta = await mandar(id, [renglon(cafe.id, menos10(), { quantity: 3, seat: 2 })])
      await prisma.discount.update({ where: { id: descuento.id }, data: { value: D(15), name: 'Otro' } })
      expect(loGuardado(cuenta)).toEqual({ cuenta: [170, 30, 140, 140], renglones: [elPan, elCafe()], filas: [suFila()] })
      const [elDelPan, elDelCafe] = cuenta.items.map(i => i.id)
      return { cuenta, pan, elDelPan, elDelCafe }
    }
    const lasDos = async (una: string, otra: string) => [loGuardado(await guardada(una)), loGuardado(await guardada(otra))]

    it('separar los cafés y deshacer: la cuenta de antes, con la misma fila y sin gastar otro uso', async () => {
      const { cuenta, elDelCafe } = await laCuenta()
      const nueva = (await splitOrderItems(venueId, cuenta.id, [elDelCafe], staffId)).created.id
      expect(await lasDos(cuenta.id, nueva)).toEqual([soloElPan, soloElCafe()])
      expect((await guardada(nueva)).orderDiscounts).toEqual([{ ...cuenta.orderDiscounts[0], orderId: nueva }])

      await mergeOrders(venueId, cuenta.id, nueva, staffId, { porCuenta: true, deshacerSeparacion: true })
      const deVuelta = await guardada(cuenta.id)
      expect(loGuardado(deVuelta)).toEqual(loGuardado(cuenta))
      expect(deVuelta.orderDiscounts).toEqual(cuenta.orderDiscounts)
      expect([await usos(), await motivos(cuenta.id), await motivos(nueva)]).toEqual([1, [], []])
    })

    it('dividir por puesto, y otro pan en cada cuenta: cada quien paga lo suyo', async () => {
      const { cuenta, pan } = await laCuenta()
      const [{ id: delDos }] = (await splitOrderBySeat(venueId, cuenta.id, staffId)).created
      expect(await lasDos(cuenta.id, delDos)).toEqual([soloElPan, soloElCafe()])
      await mandar(cuenta.id, [sin(pan.id)])
      await mandar(delDos, [sin(pan.id)])
      expect(await lasDos(cuenta.id, delDos)).toEqual([
        { cuenta: [40, 0, 40, 40], renglones: [elPan, elPan], filas: [] },
        { cuenta: [170, 30, 140, 140], renglones: [elCafe(), elPan], filas: [suFila()] },
      ])
      expect(await usos()).toBe(1)
    })

    it('mover la cuenta a otra mesa, y otro pan ahí: los cafés siguen en $120', async () => {
      const { cuenta, pan } = await laCuenta()
      const { id: tableId } = await prisma.table.create({ data: { venueId, number: randomUUID(), capacity: 4, qrCode: randomUUID() } })
      await moveOrderToTable(venueId, cuenta.id, tableId)
      const movida = await guardada(cuenta.id)
      expect([movida.tableId, loGuardado(movida), movida.orderDiscounts]).toEqual([tableId, loGuardado(cuenta), cuenta.orderDiscounts])
      expect(loGuardado(await mandar(cuenta.id, [sin(pan.id)]))).toEqual({
        cuenta: [190, 30, 160, 160],
        renglones: [elPan, elCafe(), elPan],
        filas: [suFila()],
      })
      expect(await usos()).toBe(1)
    })

    it.each([
      ['la tableta', anular],
      ['la terminal', anularEnLaTerminal],
    ])('en %s, anular el pan no toca los cafés; anular los cafés baja los $150 y sus $30, y devuelve su uso', async (_donde, anula) => {
      const una = await laCuenta()
      await anula(una.cuenta, una.elDelPan)
      expect([loGuardado(await guardada(una.cuenta.id)), await usos()]).toEqual([soloElCafe(), 1])

      descuento = await crearDescuento({ type: 'FIXED_AMOUNT', value: D(10) })
      const otra = await laCuenta()
      await anula(otra.cuenta, otra.elDelCafe)
      expect([loGuardado(await guardada(otra.cuenta.id)), await usos()]).toEqual([soloElPan, 0])
    })
  })
})

describe('🔴 hz:2eb4740a:D13 · la ronda con internet de la TERMINAL', () => {
  const conLlave = (id: string, n: number) => ({ externalId: `sync:${id}:${n}` })
  /** Lo que se cobra y lo que quedó escrito, sin la versión de la cuenta, que sí se mueve al reenviar. */
  const loGuardado = async (orderId: string) => {
    const o = await guardada(orderId)
    const renglones = o.items.map(i => [i.id, i.externalId, i.quantity, Number(i.total), Number(i.discountAmount), i.appliedDiscountId])
    return { cuenta: [...dinero(o), Number(o.remainingBalance)], renglones, filas: o.orderDiscounts, usos: await usos() }
  }

  it('un renglón nuevo entra rebajado, con su fila y su uso, y la cuenta que relee la terminal dice de cuál es', async () => {
    const p = await producto()
    const id = randomUUID()
    const cuenta = await deLaTerminal(await mesa(), [
      renglon(p.id, firmada(), { ...conLlave(id, 0), quantity: 2 }),
      sin(p.id, conLlave(id, 1)),
    ])
    expect(dinero(cuenta)).toEqual([300, 40, 260])
    expect(Number(cuenta.remainingBalance)).toBe(260)
    const conEl = conDescuento(cuenta)
    expect([conEl.externalId, conEl.quantity, Number(conEl.total), Number(conEl.discountAmount)]).toEqual([`sync:${id}:0`, 2, 200, 40])
    expect(cuenta.orderDiscounts).toMatchObject([
      { discountId: descuento.id, isAutomatic: true, usoContado: true, reparto: { espejo: true, renglones: { [conEl.id]: 4000 } } },
    ])
    expect([await usos(), await motivos(cuenta.id)]).toEqual([1, []])

    const releida = await request(caja)
      .get(`/t/venues/${venueId}/orders/${cuenta.id}`)
      .set('Authorization', `Bearer ${generateAccessToken(staffId, organizationId, venueId, StaffRole.CASHIER)}`)
    expect(releida.body.data.orderDiscounts).toMatchObject([{ discountId: descuento.id, type: 'PERCENTAGE', itemId: conEl.id }])
  })

  it('la misma ronda otra vez no cambia nada: con la versión vieja 409, con la de ahora, ni al subir también por la cola', async () => {
    const p = await producto()
    const id = randomUUID()
    const orderId = await mesa()
    const { version } = await guardada(orderId)
    const items = [renglon(p.id, firmada(), conLlave(id, 0)), sin(p.id, conLlave(id, 1))]
    await deLaTerminal(orderId, items)
    const antes = await loGuardado(orderId)
    expect(antes).toMatchObject({ cuenta: [200, 20, 180, 180], filas: [{ discountId: descuento.id }], usos: 1 })

    const vieja = await pedirDeLaTerminal(orderId, items, { version })
    expect([vieja.status, vieja.body.code]).toEqual([409, 'VERSION_CONFLICT'])
    expect(await loGuardado(orderId)).toEqual(antes)
    await deLaTerminal(orderId, items)
    expect(await loGuardado(orderId)).toEqual(antes)
    // Lo ya guardado no vuelve a mirar su firma: una que ya no se pueda leer no rechaza la ronda.
    await deLaTerminal(orderId, [renglon(p.id, 'x', conLlave(id, 0)), items[1]])
    expect(await loGuardado(orderId)).toEqual(antes)
    await deLaCola(orderId, items, { id })
    expect(await loGuardado(orderId)).toEqual(antes)
  })

  it('dos iguales con distinta regla: cada uno con la suya', async () => {
    const p = await producto()
    const otro = await crearDescuento({ name: 'Diez', value: D(10) })
    const id = randomUUID()
    const cuenta = await deLaTerminal(await mesa(), [
      renglon(p.id, firmada(), conLlave(id, 0)),
      renglon(p.id, firmada({ id: otro.id, name: 'Diez', value: 10 }), conLlave(id, 1)),
    ])
    expect(cuenta.items.map(i => [i.quantity, Number(i.discountAmount), i.appliedDiscountId])).toEqual([
      [1, 20, descuento.id],
      [1, 10, otro.id],
    ])
    expect(dinero(cuenta)).toEqual([200, 30, 170])
  })

  it('una firma de otro negocio: 400 y la ronda entera no entra', async () => {
    const p = await producto()
    const antes = await guardada(await mesa())
    const id = randomUUID()
    const r = await pedirDeLaTerminal(antes.id, [sin(p.id, conLlave(id, 0)), renglon(p.id, firmada({}, 'otro-negocio'), conLlave(id, 1))])
    expect([r.status, r.body.code]).toEqual([400, 'AUTO_DISCOUNT_INVALIDO'])
    expect(await guardada(antes.id)).toEqual(antes)
  })

  it('el dueño lo cambió: entra como lo vio el cliente y el rastro dice qué terminal lo mandó, con internet y por la cola', async () => {
    const serie = `SERIE-${randomUUID()}`
    const { id: terminalId } = await prisma.terminal.create({
      data: { venueId, serialNumber: serie, name: 'Terminal', type: 'TPV_ANDROID', status: 'ACTIVE' },
      select: { id: true },
    })
    const p = await producto()
    await updateDiscount(venueId, descuento.id, { value: 10 })
    const orderId = await mesa()
    const cuenta = await deLaTerminal(orderId, [renglon(p.id, firmada(), conLlave(randomUUID(), 0))], serie)
    expect(dinero(cuenta)).toEqual([100, 20, 80])
    await runWithContext({ correlationId: 'c', source: 'http', entrypoint: 'prueba', terminalSerial: serie }, () =>
      deLaCola(orderId, [renglon(p.id)]),
    )
    await enviar(orderId, [renglon(p.id)]) // desde la tableta
    const datos = (await rastros(orderId)).map(({ data }: any) => [data.renglones[0].motivo, data.enLaCola, data.terminalId])
    expect(datos.sort((a, b) => String(a[2]).localeCompare(String(b[2])) || Number(a[1]) - Number(b[1]))).toEqual([
      ['DESCUENTO_CAMBIO', false, terminalId],
      ['DESCUENTO_CAMBIO', true, terminalId],
      ['DESCUENTO_CAMBIO', false, undefined],
    ])
  })
})

describe('🔴 lo que ya había en la cuenta', () => {
  it('un 10 % de toda la cuenta se recalcula sobre lo ya rebajado', async () => {
    const p = await producto()
    const orderId = (await enviar(await mesa(), [sin(p.id)])).id
    const diez = await crearDescuento({ name: 'Diez', value: D(10), scope: 'ORDER', autoApplyInPos: false })
    await applyOrderDiscount(venueId, orderId, diez.id, staffId)
    const cuenta = await enviar(orderId, [renglon(p.id)])
    expect(dinero(cuenta)).toEqual([200, 38, 162]) // 20 del producto + 10 % de 180
    expect(cuenta.orderDiscounts.map(f => [f.discountId, Number(f.amount)])).toEqual([
      [diez.id, 18],
      [descuento.id, 20],
    ])
  })

  // El mesero ya puso en la TERMINAL, a mano, el mismo «10 % en Bebidas» que la caja pone sola: esa fila se recalcula con cada ronda. El
  // renglón conserva el que vio el cliente y la fila puesta a mano no lo cubre. Con un monto (hz:2eb4740a:D14) la de mano es fija: rebaja una
  // vez lo que había al ponerla y no crece con lo que llega.
  describe.each([
    [
      '10 %',
      {
        type: 'PERCENTAGE' as const,
        rebaja: (value: number): Partial<ReglaDeCaja> => ({ value }),
        ponerlo: (value: number): Promise<unknown> => updateDiscount(venueId, descuento.id, { value }),
        conOtraSinElSuyo: { cuenta: [300, 30, 270], pagan: [90, 90, 90], deMano: 20 },
        conElDeFabrica: { cuenta: [200, 40, 160], deMano: 20 }, // 10 % de 200 + 20 % del nuevo
        conOtroIgual: { cuenta: [200, 30, 170], deMano: 20 }, // 10 % de 200 + 10 % del nuevo
      },
    ],
    [
      '$10 menos',
      {
        type: 'FIXED_AMOUNT' as const,
        rebaja: (value: number): Partial<ReglaDeCaja> => ({ value: undefined, montoCents: value * 100 }),
        // Directo en la base: por el panel todavía no se puede cambiar uno marcado.
        ponerlo: (value: number): Promise<unknown> => prisma.discount.update({ where: { id: descuento.id }, data: { value } }),
        conOtraSinElSuyo: { cuenta: [300, 20, 280], pagan: [90, 90, 100], deMano: 10 },
        conElDeFabrica: { cuenta: [200, 30, 170], deMano: 10 }, // $10 de la primera + 20 % del nuevo
        conOtroIgual: { cuenta: [200, 20, 180], deMano: 10 }, // $10 de la primera + $10 del nuevo
      },
    ],
  ])('el mismo descuento (%s) ya estaba puesto a mano en la cuenta', (_forma, forma) => {
    const crearDiez = () =>
      crearDescuento({ name: 'Diez', type: forma.type, value: D(10), scope: 'CATEGORY', targetCategoryIds: [categoryId] })
    const conElDiez = async (precio = 100) => {
      descuento = await crearDiez()
      const p = await producto(precio)
      const orderId = (await enviar(await mesa(), [sin(p.id)])).id
      await ponerAMano(orderId)
      return { p, orderId, diez: () => firmada({ name: 'Diez', ...forma.rebaja(10) }) }
    }
    const ponerAMano = async (orderId: string) =>
      expect(await applyPredefinedDiscount(venueId, orderId, descuento.id, undefined)).toMatchObject({ success: true })
    const laDeMano = async (orderId: string) => (await guardada(orderId)).orderDiscounts.find(f => !f.isAutomatic)!
    const borrarlo = () => deleteDiscount(venueId, descuento.id)
    /** Una fila escrita antes de guardar de qué descuento salió: al borrarlo sólo quedan su nombre y su tipo. */
    const comoLasDeAntes = async (orderId: string) => {
      for (const { id, reparto } of (await guardada(orderId)).orderDiscounts) {
        const deAntes = { ...(reparto as Prisma.JsonObject) }
        delete deAntes.descuentoId
        await prisma.orderDiscount.update({ where: { id }, data: { reparto: deAntes as Prisma.InputJsonValue } })
      }
    }
    /** Lo que paga cada renglón, en su orden: su importe menos lo suyo y menos lo que le reparte la fila de la cuenta. Suman el total. */
    const pagan = (o: Cuenta) => {
      const deLaCuenta = o.orderDiscounts.map(f => f.reparto as any).filter(r => !r.espejo)
      const cents = o.items.map(
        i => Math.round((Number(i.total) - Number(i.discountAmount)) * 100) - deLaCuenta.reduce((s, r) => s + (r.renglones[i.id] ?? 0), 0),
      )
      expect(cents.reduce((s, c) => s + c, 0)).toBe(Math.round(Number(o.total) * 100))
      return cents.map(c => c / 100)
    }
    /** El total solo no dice cuál descuento rebajó: con un monto, el de mano y el nuevo pueden sumar lo mismo. */
    const quienRebaja = (o: Cuenta) => ({
      cuenta: dinero(o),
      filas: o.orderDiscounts.map(f => [f.discountId, Number(f.amount), f.isAutomatic]),
    })

    it.each(PUERTAS)('%s: otra bebida de $100 conserva el suyo y paga $90, no $80', async (_n, mandar) => {
      const { p, orderId, diez } = await conElDiez()
      const antes = (await usos())!
      const cuenta = await mandar(orderId, [renglon(p.id, diez())])
      expect([dinero(cuenta), pagan(cuenta)]).toEqual([
        [200, 20, 180],
        [90, 90],
      ])
      expect(cuenta.items.map(i => [Number(i.discountAmount), i.appliedDiscountId])).toEqual([
        [0, null],
        [10, descuento.id],
      ])
      expect(cuenta.orderDiscounts.map(f => [f.discountId, f.type, Number(f.value), Number(f.amount), f.isAutomatic])).toEqual([
        [descuento.id, forma.type, 10, 10, false],
        [descuento.id, forma.type, 10, 10, true],
      ])
      expect([await usos(), await motivos(orderId)]).toEqual([antes + 1, []])
      // La siguiente bebida sin automático sí la cubre la de mano si es un %; la que ya traía el suyo sigue fuera.
      const despues = await mandar(orderId, [sin(p.id)])
      expect({ cuenta: dinero(despues), pagan: pagan(despues), deMano: Number((await laDeMano(orderId)).amount) }).toEqual(
        forma.conOtraSinElSuyo,
      )
    })

    it('al centavo, dos de $99.95: el nuevo entra a lo que enseñó la caja y el primero sigue pagando lo suyo', async () => {
      const { p, orderId, diez } = await conElDiez(99.95)
      expect(pagan(await guardada(orderId))).toEqual([89.95])
      const cuenta = await enviar(orderId, [renglon(p.id, diez())])
      expect(pagan(cuenta)).toEqual([89.95, 89.95]) // 99.95 − 10.00
    })

    it.each(PUERTAS)('%s: el dueño ya lo subió a 20: el producto nuevo se vio a $80 y se guarda a $80', async (_n, mandar) => {
      const { p, orderId } = await conElDiez()
      await forma.ponerlo(20)
      const cuenta = await mandar(orderId, [renglon(p.id, firmada({ name: 'Diez', ...forma.rebaja(20) }))])
      expect([dinero(cuenta), pagan(cuenta), await motivos(orderId)]).toEqual([[200, 30, 170], [90, 80], []])
    })

    it.each(PUERTAS)('%s: si la fila de mano no cubre el producto nuevo, entra con el suyo', async (_n, mandar) => {
      const { orderId, diez } = await conElDiez()
      // El dueño le agregó Postres después de que el mesero lo puso: la fila de la cuenta conserva lo que decía ese día.
      const postres = await prisma.menuCategory.create({ data: { venueId, name: 'Postres', slug: randomUUID() }, select: { id: true } })
      await prisma.discount.update({ where: { id: descuento.id }, data: { targetCategoryIds: [categoryId, postres.id] } })
      const flan = await producto(100, { categoryId: postres.id })
      const cuenta = await mandar(orderId, [renglon(flan.id, diez())])
      expect([dinero(cuenta), pagan(cuenta)]).toEqual([
        [200, 20, 180],
        [90, 90],
      ])
    })

    it('otro descuento del mismo alcance no lo estorba: cada uno rebaja lo suyo', async () => {
      const { p, orderId } = await conElDiez()
      const { id: elDeMano } = descuento
      const [antes, { cuenta, deMano }] = [await usos(elDeMano), forma.conElDeFabrica]
      descuento = await crearDescuento()
      expect(quienRebaja(await enviar(orderId, [renglon(p.id)]))).toEqual({
        cuenta,
        filas: [
          [elDeMano, deMano, false],
          [descuento.id, 20, true],
        ],
      })
      expect([await usos(elDeMano), await usos()]).toEqual([antes, 1])
    })

    it.each(PUERTAS)('%s: otro que se llama igual, con el primero ya borrado, también rebaja lo suyo', async (_n, mandar) => {
      const { p, orderId, diez } = await conElDiez()
      await borrarlo()
      descuento = await crearDiez()
      const { cuenta, deMano } = forma.conOtroIgual
      expect(quienRebaja(await mandar(orderId, [renglon(p.id, diez())]))).toEqual({
        cuenta,
        filas: [
          [null, deMano, false],
          [descuento.id, 10, true],
        ],
      })
      expect(await usos()).toBe(1)
    })

    describe.each([
      ['', async () => {}],
      [', con filas escritas antes de guardar de qué descuento salieron', comoLasDeAntes],
    ] as const)('el dueño ya lo borró%s', (_n, envejecer) => {
      it('una ronda de la cola: el producto se vio a $90 y se guarda a $90', async () => {
        const { p, orderId, diez } = await conElDiez()
        await envejecer(orderId)
        const traia = [renglon(p.id, diez())]
        await borrarlo()
        const cuenta = await encolar(orderId, traia)
        expect([dinero(cuenta), pagan(cuenta), await motivos(orderId)]).toEqual([[200, 20, 180], [90, 90], [['DESCUENTO_BORRADO']]])
      })

      it('juntar dos mesas: una lo traía a mano y la otra sola', async () => {
        const { p, orderId, diez } = await conElDiez()
        const otra = await enviar(await mesa(), [renglon(p.id, diez())])
        await envejecer(orderId)
        await envejecer(otra.id)
        await borrarlo()
        await mergeOrders(venueId, orderId, otra.id, staffId)
        const junta = await guardada(orderId)
        expect([dinero(junta), pagan(junta)]).toEqual([
          [200, 20, 180],
          [90, 90],
        ])
      })

      it('borrado antes de que la otra mesa mandara la suya', async () => {
        const { p, orderId, diez } = await conElDiez()
        const traia = [renglon(p.id, diez())]
        await envejecer(orderId)
        await borrarlo()
        const otra = await encolar(await mesa(), traia)
        await mergeOrders(venueId, orderId, otra.id, staffId)
        expect(dinero(await guardada(orderId))).toEqual([200, 20, 180])
      })
    })

    it('al juntar una cuenta que ya traía el suyo, tampoco se rebaja dos veces', async () => {
      const { p, orderId, diez } = await conElDiez()
      const otra = await enviar(await mesa(), [renglon(p.id, diez())])
      expect(dinero(otra)).toEqual([100, 10, 90])
      await mergeOrders(venueId, orderId, otra.id, staffId)
      expect(dinero(await guardada(orderId))).toEqual([200, 20, 180])
    })

    it('al revés: si la caja ya lo puso sola, no se vuelve a poner a mano; y la cuenta que lo trae a mano no se junta en otra', async () => {
      const { p, orderId, diez } = await conElDiez()
      const otra = await enviar(await mesa(), [renglon(p.id, diez()), sin(p.id)])
      await expect(applyPredefinedDiscount(venueId, otra.id, descuento.id, undefined)).rejects.toMatchObject({ statusCode: 400 })
      await expect(mergeOrders(venueId, otra.id, orderId, staffId)).rejects.toMatchObject({ statusCode: 400 })
      expect([dinero(await guardada(otra.id)), dinero(await guardada(orderId))]).toEqual([
        [200, 10, 190],
        [100, 10, 90],
      ])
    })

    it('quitar después el de mano: el producto conserva el que vio el cliente', async () => {
      const { p, orderId, diez } = await conElDiez()
      await enviar(orderId, [renglon(p.id, diez())])
      await removeOrderDiscount(venueId, orderId, (await laDeMano(orderId)).id, staffId)
      const cuenta = await guardada(orderId)
      expect([dinero(cuenta), pagan(cuenta)]).toEqual([
        [200, 10, 190],
        [100, 90],
      ])
    })

    it('con un abono: entra a lo que vio el cliente y lo que falta cuadra', async () => {
      const { p, orderId, diez } = await conElDiez()
      await payCashOrder(venueId, orderId, { amount: 5000, tip: 0, staffId, idempotencyKey: randomUUID() })
      const cuenta = await enviar(orderId, [renglon(p.id, diez())])
      expect([dinero(cuenta), pagan(cuenta), cuenta.paymentStatus, Number(cuenta.remainingBalance)]).toEqual([
        [200, 20, 180],
        [90, 90],
        'PARTIAL',
        130,
      ])
    })

    it('separar, deshacer y juntar: cada producto sigue en lo suyo', async () => {
      const { p, orderId, diez } = await conElDiez()
      const { items } = await enviar(orderId, [renglon(p.id, diez())])
      const suyo = items.find(i => Number(i.discountAmount) > 0)!.id
      // Con el de mano puesto, la cuenta no se separa (la regla de siempre).
      await expect(splitOrderItems(venueId, orderId, [suyo], staffId)).rejects.toMatchObject({ statusCode: 400 })
      await removeOrderDiscount(venueId, orderId, (await laDeMano(orderId)).id, staffId)
      const comoQuedo = async () => {
        const o = await guardada(orderId)
        return { cuenta: dinero(o), porPagar: Number(o.remainingBalance), pagan: pagan(o), filas: o.orderDiscounts }
      }
      const antes = await comoQuedo()
      expect(antes).toMatchObject({ cuenta: [200, 10, 190], porPagar: 190, pagan: [100, 90] })
      const separar = async () => (await splitOrderItems(venueId, orderId, [suyo], staffId)).created.id
      const una = await separar()
      expect([pagan(await guardada(orderId)), pagan(await guardada(una))]).toEqual([[100], [90]])
      await mergeOrders(venueId, orderId, una, staffId, { porCuenta: true, deshacerSeparacion: true })
      expect(await comoQuedo()).toEqual(antes)
      // Ya separadas, el mesero lo pone a mano en la primera y luego las junta.
      const dos = await separar()
      await ponerAMano(orderId)
      await mergeOrders(venueId, orderId, dos, staffId, { porCuenta: true })
      const junta = await guardada(orderId)
      expect([dinero(junta), pagan(junta)]).toEqual([
        [200, 20, 180],
        [90, 90],
      ])
    })

    it('la misma ronda dos veces: nada cambia, ni el uso', async () => {
      const { p, orderId, diez } = await conElDiez()
      const id = randomUUID()
      const items = [renglon(p.id, diez(), { externalId: `sync:${id}:0` })]
      const cuenta = await enviar(orderId, items)
      const gastados = await usos()
      await deLaCola(orderId, items, { id })
      expect([await guardada(orderId), await usos()]).toEqual([cuenta, gastados])
      // Reenviada junto con otra bebida: sólo entra la nueva.
      expect(pagan(await enviar(orderId, [...items, sin(p.id, { externalId: `sync:${id}:1` })]))).toEqual(forma.conOtraSinElSuyo.pagan)
    })

    it('la TERMINAL vuelve a mandar su carrito con otra cantidad: la de mano sigue sin cubrirlo', async () => {
      const { p, orderId, diez } = await conElDiez()
      const suyo = (await enviar(orderId, [renglon(p.id, diez())])).items.find(i => Number(i.discountAmount) > 0)!
      const cuenta = await deLaTerminal(orderId, [sin(p.id, { externalId: suyo.id, quantity: 2 })])
      expect(dinero(cuenta)).toEqual([300, 20, 280]) // conserva los $10 del renglón
    })
  })

  it('un descuento viejo que sólo vive en el resumen se conserva y se suma el nuevo, también en las rondas que siguen', async () => {
    const p = await producto()
    const orderId = (await enviar(await mesa(), [sin(p.id)])).id
    await prisma.order.update({ where: { id: orderId }, data: { discountAmount: D(15), total: D(85), remainingBalance: D(85) } })
    const cuenta = await enviar(orderId, [renglon(p.id)])
    expect(dinero(cuenta)).toEqual([200, 35, 165])
    expect(cuenta.orderDiscounts.map(f => [f.name, Number(f.amount), f.isAutomatic])).toEqual([
      ['Descuento anterior', 15, false],
      ['Tardes', 20, true],
    ])
    expect(dinero(await enviar(orderId, [sin(p.id)]))).toEqual([300, 35, 265])
  })

  it('el mismo descuento viejo, con una ronda sin automático: como siempre, sin filas nuevas', async () => {
    const p = await producto()
    const orderId = (await enviar(await mesa(), [sin(p.id)])).id
    await prisma.order.update({ where: { id: orderId }, data: { discountAmount: D(15), total: D(85), remainingBalance: D(85) } })
    const cuenta = await enviar(orderId, [sin(p.id)])
    expect([dinero(cuenta), cuenta.orderDiscounts]).toEqual([[200, 15, 185], []])
  })

  it('el cobro por servicio automático se calcula sobre lo ya rebajado', async () => {
    const cargo = await prisma.serviceCharge.create({
      data: { venueId, name: 'Servicio', type: 'PERCENTAGE', value: 10, taxable: true, autoApplyMinCovers: 6, updatedAt: new Date(0) },
    })
    const p = await producto()
    const cuenta = await enviar(await mesa(6), [renglon(p.id)])
    await prisma.serviceCharge.update({ where: { id: cargo.id }, data: { active: false } })
    expect([...dinero(cuenta), Number(cuenta.serviceChargeAmount)]).toEqual([100, 20, 88, 8])
  })

  it('con un abono: el producto entra rebajado, el total sólo sube', async () => {
    const p = await producto()
    const orderId = (await enviar(await mesa(), [sin(p.id)])).id
    await payCashOrder(venueId, orderId, { amount: 9000, tip: 0, staffId, idempotencyKey: randomUUID() })
    const cuenta = await enviar(orderId, [renglon(p.id)])
    expect(dinero(cuenta)).toEqual([200, 20, 180])
    expect([cuenta.paymentStatus, Number(cuenta.remainingBalance)]).toEqual(['PARTIAL', 90])
  })

  it('la mesa ya cobrada: la ronda tardía cae en su cuenta aparte con su automático', async () => {
    const p = await producto()
    const orderId = (await enviar(await mesa(), [sin(p.id)])).id
    await payCashOrder(venueId, orderId, { amount: 10000, tip: 0, staffId, idempotencyKey: randomUUID() })
    const cobrada = await guardada(orderId)
    const ack = await deLaCola(orderId, [renglon(p.id)])
    const aparte = await guardada((ack.result as any).cuentaAparte.orderId)
    expect(aparte.id).not.toBe(orderId)
    expect(dinero(aparte)).toEqual([100, 20, 80])
    expect(aparte.orderDiscounts).toMatchObject([{ discountId: descuento.id, isAutomatic: true }])
    expect(await usos()).toBe(1)
    expect(await guardada(orderId)).toEqual(cobrada)
  })
})

describe('🔴 la misma ronda dos veces', () => {
  /** Con internet se guarda, se pierde la respuesta y la cola la manda otra vez con las mismas llaves. */
  const rondaConLlaves = (productId: string) => {
    const id = randomUUID()
    return { id, items: [renglon(productId, firmada(), { externalId: `sync:${id}:0` }), sin(productId, { externalId: `sync:${id}:1` })] }
  }

  it('reenviada después de que el dueño le cambió el nombre: mismas filas, un uso y ningún rastro', async () => {
    const p = await producto()
    const { id, items } = rondaConLlaves(p.id)
    const cuenta = await enviar(await mesa(), items)
    await updateDiscount(venueId, descuento.id, { name: 'Otro' })
    await deLaCola(cuenta.id, items, { id })
    expect(await guardada(cuenta.id)).toEqual(cuenta)
    // Reenviada junto con algo nuevo: lo guardado tampoco se repite.
    const conNuevo = await enviar(cuenta.id, [...items, sin(p.id, { externalId: `sync:${id}:2` })])
    expect(dinero(conNuevo)).toEqual([300, 20, 280])
    expect(conNuevo.orderDiscounts.map(f => f.id)).toEqual(cuenta.orderDiscounts.map(f => f.id))
    expect([await usos(), await motivos(cuenta.id)]).toEqual([1, []])
  })

  it('con el renglón ya anulado, o en otra cuenta, no vuelve ni gasta otro uso', async () => {
    const p = await producto()
    const { id, items } = rondaConLlaves(p.id)
    const cuenta = await enviar(await mesa(), items)
    await anular(cuenta, conDescuento(cuenta).id)
    const anulada = await guardada(cuenta.id)
    await deLaCola(cuenta.id, items, { id })
    expect(await guardada(cuenta.id)).toEqual(anulada)

    const otra = rondaConLlaves(p.id)
    const segunda = await enviar(await mesa(), otra.items)
    const suRenglon = conDescuento(segunda).id
    await splitOrderItems(venueId, segunda.id, [suRenglon], staffId)
    const { orderId: destino } = await prisma.orderItem.findUniqueOrThrow({ where: { id: suRenglon }, select: { orderId: true } })
    expect(destino).not.toBe(segunda.id)
    const antes = [await guardada(segunda.id), await guardada(destino), await usos()]
    await deLaCola(segunda.id, otra.items, { id: otra.id })
    expect([await guardada(segunda.id), await guardada(destino), await usos()]).toEqual(antes)
    expect(await motivos(segunda.id)).toEqual([])
  })
})

describe('🔴 lo que se quita devuelve su uso', () => {
  const conDos = async () => {
    const p = await producto()
    const cuenta = await enviar(await mesa(), [renglon(p.id), renglon(p.id), sin(p.id)])
    expect([dinero(cuenta), await usos()]).toEqual([[300, 40, 260], 2])
    return { p, cuenta, uno: conDescuento(cuenta).id }
  }

  it('anular un renglón baja juntos el total y el descuento, y devuelve sólo el suyo', async () => {
    const { cuenta, uno } = await conDos()
    await anular(cuenta, uno)
    const despues = await guardada(cuenta.id)
    expect(dinero(despues)).toEqual([200, 20, 180])
    expect(despues.orderDiscounts.map(f => f.appliedToItemIds)).toEqual([[conDescuento(despues).id]])
    expect(await usos()).toBe(1)
  })

  it('dar de cortesía ese renglón, igual', async () => {
    const { cuenta, uno } = await conDos()
    await compOrderItem({ venueId, orderId: cuenta.id, itemId: uno, reason: 'Se enfrió', staffId })
    const despues = await guardada(cuenta.id)
    expect([Number(despues.total), await usos()]).toEqual([180, 1])
  })

  it.each([
    ['cancelar la cuenta entera', (o: Cuenta) => cancelOrder(venueId, o.id, 'Se fueron', staffId)],
    [
      'anular todos sus renglones',
      (o: Cuenta) =>
        voidItems(venueId, o.id, { itemIds: o.items.map(i => i.id), reason: 'Se fueron', staffId, expectedVersion: o.version }),
    ],
  ])('%s devuelve los suyos, y no el de otra mesa', async (_n, vaciar) => {
    const { p, cuenta } = await conDos()
    await enviar(await mesa(), [renglon(p.id)])
    expect(await usos()).toBe(3)
    await vaciar(cuenta)
    expect(await usos()).toBe(1)
  })

  it('quitar el descuento devuelve su uso, y ni otra ronda ni el reenvío lo regresan', async () => {
    const { p, cuenta, uno } = await conDos()
    await removeOrderDiscount(venueId, cuenta.id, cuenta.orderDiscounts.find(f => f.appliedToItemIds[0] === uno)!.id, staffId)
    expect([dinero(await guardada(cuenta.id)), await usos()]).toEqual([[300, 20, 280], 1])
    const despues = await enviar(cuenta.id, [
      ...cuenta.items.map(i => ({ ...(i.appliedDiscountId ? renglon(p.id) : sin(p.id)), externalId: i.externalId })),
      sin(p.id, { externalId: `${cuenta.items[0].externalId!.replace(/\d+$/, '')}9` }),
    ])
    expect([dinero(despues), despues.orderDiscounts.length, await usos()]).toEqual([[400, 20, 380], 1, 1])
  })
})

describe('🔴 hz:2eb4740a:D14 · lo que cada producto recuerda: qué le quitaron a mano y cuándo se agregó', () => {
  const recuerdan = async (orderId: string) =>
    (
      await prisma.orderItem.findMany({
        where: { orderId },
        orderBy: enSuOrden,
        select: { automaticosQuitados: true, agregadoEn: true },
        take: 10,
      })
    ).map(r => [r.automaticosQuitados, r.agregadoEn])

  it.each<[string, (orderId: string, items: object[], id: string) => Promise<Cuenta>]>([
    ['con internet', enviar],
    ['de la cola', (orderId, items, id) => deLaCola(orderId, items, { id }).then(() => guardada(orderId))],
    ['de la terminal', (orderId, items) => deLaTerminal(orderId, items)],
  ])('%s: se guarda, no sale en la cuenta, y la misma ronda otra vez no lo cambia', async (_n, mandar) => {
    const p = await producto()
    const id = randomUUID()
    const seis58 = hace(3)
    const ronda = (addedAt: Date, removedAutoDiscounts: string[]) => [
      sin(p.id, { externalId: `sync:${id}:0`, addedAt: addedAt.toISOString(), removedAutoDiscounts }),
      renglon(p.id, firmada({}, venueId, seis58.getTime()), { externalId: `sync:${id}:1` }),
      sin(p.id, { externalId: `sync:${id}:2`, addedAt: 'ayer', removedAutoDiscounts: 5 }),
    ]
    const cuenta = await mandar(await mesa(), ronda(seis58, ['HF']), id)
    const esperado = [
      [['HF'], seis58],
      [[], seis58],
      [[], null],
    ]
    expect([dinero(cuenta), await recuerdan(cuenta.id)]).toEqual([[300, 20, 280], esperado])
    expect(JSON.stringify(cuenta)).not.toMatch(/automaticosQuitados|agregadoEn/)

    await mandar(cuenta.id, ronda(hace(1), ['OTRO']), id)
    await deLaCola(cuenta.id, ronda(hace(1), ['OTRO']), { id })
    expect(await recuerdan(cuenta.id)).toEqual(esperado)
  })

  it.each([
    ['la tableta', (o: Cuenta, fila: string) => removeOrderDiscount(venueId, o.id, fila, staffId)],
    ['la terminal', (o: Cuenta, fila: string) => removeDiscount(venueId, o.id, fila, staffId)],
  ])('«Quitar» en %s: cada producto recuerda el suyo, una sola vez, y se lo lleva a la cuenta separada', async (_n, quitar) => {
    const p = await producto()
    const deLaCuenta = await crearDescuento({ name: 'A mano', scope: 'ORDER', autoApplyInPos: false })
    const { id } = await enviar(await mesa(), [
      renglon(p.id),
      renglon(p.id, firmada(), { removedAutoDiscounts: [descuento.id] }), // ya lo decía
      sin(p.id),
    ])
    await applyOrderDiscount(venueId, id, deLaCuenta.id, staffId)
    const cuenta = await guardada(id)
    expect(cuenta.orderDiscounts).toHaveLength(3)
    for (const fila of cuenta.orderDiscounts) await quitar(cuenta, fila.id)

    const suyos = async (orderId: string) => (await recuerdan(orderId)).map(([quitados]) => quitados)
    expect([dinero(await guardada(id)), await suyos(id)]).toEqual([
      [300, 0, 300],
      [[descuento.id], [descuento.id], []],
    ])
    const { created } = await splitOrderItems(venueId, id, [cuenta.items[0].id], staffId)
    expect([await suyos(id), await suyos(created.id)]).toEqual([[[descuento.id], []], [[descuento.id]]])
  })
})

describe('🔴 lo que la caja mandó y hoy no cuadra', () => {
  const malas = [
    ['alterada', () => ({ ...firmada(), firma: `${firmada().firma.slice(0, -4)}AAAA` })],
    ['de otro negocio', () => firmada({}, 'otro-negocio')],
    ['mal formada', () => 'x'],
  ] as const

  it.each(malas)('firma %s, con internet: 400, nada escrito y la misma llave ya corregida sí entra', async (_n, mala) => {
    const p = await producto()
    const antes = await guardada(await mesa())
    const externalId = `sync:${randomUUID()}:0`
    const r = await pedir(antes.id, [renglon(p.id, mala(), { externalId }), sin(p.id)])
    expect([r.status, r.body]).toEqual([
      400,
      { code: 'AUTO_DISCOUNT_INVALIDO', message: 'Un descuento de esta ronda no se pudo comprobar. Quítalo y vuelve a enviarla.' },
    ])
    expect(await guardada(antes.id)).toEqual(antes)
    expect(await rastros(antes.id)).toEqual([])
    expect(dinero(await enviar(antes.id, [sin(p.id, { externalId })]))).toEqual([100, 0, 100])
  })

  it.each(malas)('firma %s, de la cola: la ronda entra completa, ese renglón a precio lleno y con rastro', async (_n, mala) => {
    const p = await producto()
    const cuenta = await encolar(await mesa(), [renglon(p.id, mala()), renglon(p.id)])
    expect(dinero(cuenta)).toEqual([200, 20, 180])
    expect(cuenta.orderDiscounts).toHaveLength(1)
    expect(await motivos(cuenta.id)).toEqual([['FIRMA']])
    expect((await rastros(cuenta.id))[0]).toMatchObject({
      staffId,
      entity: 'Order',
      data: { enLaCola: true, renglones: [{ producto: 'Café' }] },
    })
  })

  const movidas = [
    ['cambiado a 10 % y otro nombre', () => updateDiscount(venueId, descuento.id, { value: 10, name: 'Otro' }), 'DESCUENTO_CAMBIO', true],
    ['apagado', () => updateDiscount(venueId, descuento.id, { active: false }), 'DESCUENTO_CAMBIO', true],
    ['borrado', () => deleteDiscount(venueId, descuento.id), 'DESCUENTO_BORRADO', false],
  ] as const
  it.each(movidas.flatMap(m => PUERTAS.map(p => [m[0], p[0], m, p[1]] as const)))(
    '%s, %s: entra con lo que vio el cliente y deja UN rastro por ronda',
    async (_n, _puerta, [, mover, motivo, conLiga], mandar) => {
      const p = await producto()
      const items = [renglon(p.id), renglon(p.id)]
      const orderId = await mesa()
      await mover()
      const cuenta = await mandar(orderId, items)
      expect(dinero(cuenta)).toEqual([200, 40, 160])
      const liga = conLiga ? descuento.id : null
      expect(cuenta.items.map(i => i.appliedDiscountId)).toEqual([liga, liga])
      expect(cuenta.orderDiscounts).toMatchObject([
        { discountId: liga, name: 'Tardes', usoContado: conLiga },
        { discountId: liga, name: 'Tardes', usoContado: conLiga },
      ])
      expect(await motivos(orderId)).toEqual([[motivo, motivo]])
      expect(await usos()).toBe(conLiga ? 2 : undefined)
    },
  )

  it('sin la hora del renglón vale la de la ronda: la de cuando se tomó sin red, no la de su llegada', async () => {
    const p = await producto()
    const validUntil = hace(20)
    await prisma.discount.update({ where: { id: descuento.id }, data: { validUntil } })
    const linea = renglon(p.id, { firma: firmada({ validUntil: validUntil.toISOString() }).firma })
    const orderId = await mesa()
    await deLaCola(orderId, [linea], { haceMinutos: 30 })
    expect(await motivos(orderId)).toEqual([])
    await enviar(orderId, [linea])
    expect(await motivos(orderId)).toEqual([['HORA']])
    expect(dinero(await guardada(orderId))).toEqual([200, 40, 160])
  })
})

describe('🔴 el dueño y otra mesa, en el mismo segundo', () => {
  const real = jest.requireActual<typeof automatico>('@/services/shared/decidirAutomatico').desligarBorradosEnTx
  const espia = automatico.desligarBorradosEnTx as jest.MockedFunction<typeof real>
  beforeEach(() => espia.mockClear())

  /** La siguiente ronda se detiene con sus descuentos ya tomados y sin escribir nada, hasta `soltar`. */
  function detenerLaSiguiente() {
    let soltar!: () => void
    let avisar!: (pid: number) => void
    const puerta = new Promise<void>(r => (soltar = r))
    const pid = new Promise<number>(r => (avisar = r))
    espia.mockImplementationOnce(async (tx, ...a) => {
      const listos = await real(tx, ...a)
      const [fila] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`
      avisar(Number(fila.pid))
      await puerta
      return listos
    })
    return { pid: aTiempo(pid, 10_000, 'la ronda no llegó a tomar sus descuentos'), soltar }
  }

  it('lo borra entre que se decide y se guarda: la ronda entra, sin liga y con el nombre de la firma', async () => {
    const p = await producto()
    const orderId = await mesa()
    espia.mockImplementationOnce(async (...a) => {
      await prisma.discount.delete({ where: { id: descuento.id } })
      return real(...a)
    })
    const cuenta = await enviar(orderId, [renglon(p.id)])
    expect(dinero(cuenta)).toEqual([100, 20, 80])
    expect(cuenta.items[0].appliedDiscountId).toBeNull()
    expect(cuenta.orderDiscounts).toMatchObject([{ discountId: null, name: 'Tardes', usoContado: false }])
    expect(await motivos(orderId)).toEqual([['DESCUENTO_BORRADO']])
  })

  it('lo borra cuando la ronda ya lo tomó: el borrado espera, y ninguno de los dos falla', async () => {
    const p = await producto()
    const orderId = await mesa()
    let borrado!: Promise<unknown>
    let espero: unknown
    espia.mockImplementationOnce(async (tx, ...a) => {
      const listos = await real(tx, ...a)
      const [{ pid }] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`
      // `.then`: Prisma no manda la consulta hasta que alguien la espera.
      borrado = enEspera(prisma.discount.delete({ where: { id: descuento.id } }).then(d => d))
      espero = await esperarBloqueado(prisma, { bloqueadoPor: [Number(pid)], consulta: /DELETE FROM .*"Discount"/, ms: 5_000 })
      return listos
    })
    await enviar(orderId, [renglon(p.id)])
    expect(espero).not.toBeNull()
    await aTiempo(borrado, 10_000, 'el borrado del descuento')
    const despues = await guardada(orderId)
    expect(dinero(despues)).toEqual([100, 20, 80])
    expect(despues.items[0].appliedDiscountId).toBeNull()
    expect(despues.orderDiscounts).toMatchObject([{ discountId: null, name: 'Tardes' }])
  })

  it('dos mesas a la vez con los mismos dos descuentos, en orden contrario: entran las dos al primer intento', async () => {
    const otro = await crearDescuento({ name: 'Diez', value: D(10) })
    const delOtro = () => firmada({ id: otro.id, name: 'Diez', value: 10 })
    const p = await producto()
    const mesas = [await mesa(), await mesa()]
    // Las dos se esperan aquí: ya decidieron y ninguna ha tomado nada.
    let llegaron = 0
    let abrir!: () => void
    const juntas = new Promise<void>(r => (abrir = r))
    const alaVez: typeof real = async (...a) => {
      if (++llegaron === 2) abrir()
      await aTiempo(juntas, 10_000, 'la otra mesa')
      return real(...a)
    }
    espia.mockImplementationOnce(alaVez).mockImplementationOnce(alaVez)
    const cuentas = await aTiempo(
      Promise.all([
        enviar(mesas[0], [renglon(p.id), renglon(p.id, delOtro())]),
        enviar(mesas[1], [renglon(p.id, delOtro()), renglon(p.id)]),
      ]),
      60_000,
      'las dos rondas',
    )
    expect(cuentas.map(dinero)).toEqual([
      [200, 30, 170],
      [200, 30, 170],
    ])
    expect([await usos(), await usos(otro.id)]).toEqual([2, 2])
    // Una vez por ronda: ninguna se repitió por un bloqueo mutuo.
    expect(espia).toHaveBeenCalledTimes(2)
  })

  it('otra mesa con el mismo descuento no espera a que la primera termine de escribir', async () => {
    const p = await producto()
    const [lenta, rapida] = [await mesa(), await mesa()]
    const primera = detenerLaSiguiente()
    const enviando = enEspera(enviar(lenta, [renglon(p.id)]))
    try {
      await primera.pid
      expect(dinero(await aTiempo(enviar(rapida, [renglon(p.id)]), 10_000, 'la otra mesa se quedó esperando'))).toEqual([100, 20, 80])
      expect(await usos()).toBe(1)
    } finally {
      primera.soltar()
    }
    expect(dinero(await enviando)).toEqual([100, 20, 80])
    expect(await usos()).toBe(2)
  })

  it('dos mesas y el dueño que lo borra: la segunda espera sólo a la primera, nunca al borrado, y terminan los tres', async () => {
    const otro = await crearDescuento({ name: 'Diez', value: D(10) })
    const delOtro = () => firmada({ id: otro.id, name: 'Diez', value: 10 })
    const p = await producto()
    const mesas = [await mesa(), await mesa()]
    const [a, b] = [detenerLaSiguiente(), detenerLaSiguiente()]
    const guardaA = aparcarLaSiguienteTransaccion(prisma)
    const corriendo: Promise<unknown>[] = []
    let borrando: unknown
    let segunda: Awaited<ReturnType<typeof esperarBloqueado>> = null
    let pidA = 0
    try {
      corriendo.push(enEspera(enviar(mesas[0], [renglon(p.id), renglon(p.id, delOtro())])))
      pidA = await a.pid
      corriendo.push(enEspera(enviar(mesas[1], [renglon(p.id, delOtro()), renglon(p.id)])))
      await b.pid
      // Las dos lo tienen; el borrado ya está formado cuando cada una sube su candado para sumar el uso.
      corriendo.push(enEspera(prisma.discount.delete({ where: { id: descuento.id } }).then(d => d)))
      borrando = await esperarBloqueado(prisma, { bloqueadoPor: [pidA], consulta: /DELETE FROM .*"Discount"/, ms: 5_000 })
      a.soltar()
      expect(await aTiempo(guardaA.pid, 10_000, 'la primera no pudo sumar su uso')).toBe(pidA)
      b.soltar()
      segunda = await esperarBloqueado(prisma, { bloqueadoPor: [pidA], consulta: /FOR NO KEY UPDATE/, ms: 5_000 })
    } finally {
      a.soltar()
      b.soltar()
      guardaA.soltar()
      guardaA.restaurar()
      await Promise.allSettled(corriendo)
    }
    expect(borrando).not.toBeNull()
    expect(segunda?.bloqueadores).toEqual([pidA])
    await Promise.all(corriendo)
    for (const id of mesas) {
      const cuenta = await guardada(id)
      expect(dinero(cuenta)).toEqual([200, 30, 170])
      expect(cuenta.orderDiscounts.map(f => f.discountId).sort()).toEqual([otro.id, null])
    }
    expect([await usos(), await usos(otro.id)]).toEqual([undefined, 2])
    expect(espia).toHaveBeenCalledTimes(2)
  })

  const conSuDescuento = async () => {
    const p = await producto()
    return enviar(await mesa(), [renglon(p.id), sin(p.id)])
  }
  it.each<[string, () => Promise<() => Promise<unknown>>]>([
    ['el dueño lo edita', async () => () => updateDiscount(venueId, descuento.id, { name: 'Noches' })],
    ['otra mesa anula un producto que lo lleva', async () => conSuDescuento().then(o => () => anular(o, conDescuento(o).id))],
    [
      'otra mesa lo quita',
      async () => conSuDescuento().then(o => () => removeOrderDiscount(venueId, o.id, o.orderDiscounts[0].id, staffId)),
    ],
  ])('%s mientras la ronda ya lo tomó: no la espera, la ronda sí al sumar, y terminan los dos', async (_n, preparar) => {
    const otraCosa = await preparar()
    const p = await producto()
    const orderId = await mesa()
    const ronda = detenerLaSiguiente()
    const enviando = enEspera(enviar(orderId, [renglon(p.id)]))
    let haciendo: Promise<unknown> = Promise.resolve()
    let espero: unknown
    let aparcada: ReturnType<typeof aparcarLaSiguienteTransaccion> | undefined
    try {
      await ronda.pid
      aparcada = aparcarLaSiguienteTransaccion(prisma)
      haciendo = enEspera(otraCosa())
      const pid = await aTiempo(aparcada.pid, 10_000, 'se quedó esperando a la ronda')
      ronda.soltar()
      espero = await esperarBloqueado(prisma, { bloqueadoPor: [pid], consulta: /FOR NO KEY UPDATE/, ms: 5_000 })
    } finally {
      ronda.soltar()
      aparcada?.soltar()
      aparcada?.restaurar()
      await Promise.allSettled([haciendo, enviando])
    }
    expect(espero).not.toBeNull()
    await haciendo
    expect(dinero(await enviando)).toEqual([100, 20, 80])
    // El de la otra mesa, si lo había, ya regresó: queda sólo el de la ronda.
    expect(await usos()).toBe(1)
  })

  it('lo borra cuando ESTA cuenta ya lo llevaba: no espera a la ronda, y ella entra a la primera', async () => {
    const p = await producto()
    const { id } = await enviar(await mesa(), [renglon(p.id)])
    espia.mockClear()
    espia.mockImplementationOnce(async (...a) => {
      await aTiempo(deleteDiscount(venueId, descuento.id), 5_000, 'el borrado se quedó esperando a la ronda')
      return real(...a)
    })
    const cuenta = await enviar(id, [renglon(p.id)])
    expect(dinero(cuenta)).toEqual([200, 40, 160])
    expect(cuenta.orderDiscounts.map(f => [f.discountId, f.name])).toEqual([
      [null, 'Tardes'],
      [null, 'Tardes'],
    ])
    expect(espia).toHaveBeenCalledTimes(1)
  })
})
