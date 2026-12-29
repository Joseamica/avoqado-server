/**
 * 🔴 DINERO (hz:2eb4740a:D13) · contra PostgreSQL y por su ruta real (con Zod): la venta de «Cobrar» de la terminal guarda el descuento que ella
 * puso sola tal como lo vio el cliente, una sola vez aunque suba por dos caminos, y sin estorbar a otra venta ni al dueño.
 *
 * Sólo contra una base DESECHABLE (`avq-verify` la crea), nunca av-db-25.
 */
import { randomUUID } from 'crypto'
import { Prisma } from '@prisma/client'
import express, { type ErrorRequestHandler } from 'express'
import request from 'supertest'

import { generateAccessToken } from '@/jwt.service'
import mobileRoutes from '@/routes/mobile.routes'
import tpvRoutes from '@/routes/tpv.routes'
import { firmarReglaDeCaja, generateAccessToken as tokenDeLaTerminal, type ReglaDeCaja, StaffRole } from '@/security'
import { payCashOrder } from '@/services/mobile/order.mobile.service'
import * as automatico from '@/services/shared/decidirAutomatico'
import prisma from '@/utils/prismaClient'
import { aTiempo } from '@tests/__helpers__/candadosDePostgres'
import { crearNegocioDePrueba, limpiarNegocioDePrueba } from '../giftCards/sembrarTarjetasDeRegalo'

jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn(), broadcastToUser: jest.fn() },
}))
// El módulo real, con una espía para meter al dueño o a otra venta justo antes de que ésta toma sus descuentos.
jest.mock('@/services/shared/decidirAutomatico', () => {
  const real = jest.requireActual('@/services/shared/decidirAutomatico')
  return { ...real, desligarBorradosEnTx: jest.fn(real.desligarBorradosEnTx) }
})

jest.setTimeout(120_000)

const DIA = 86_400_000
const D = (n: number) => new Prisma.Decimal(n)
const SERIE = `SERIE-${randomUUID()}`
let organizationId: string
let venueId: string
let staffId: string
let terminalId: string
let categoryId: string
let descuento: { id: string }

const app = express()
app.use(express.json())
app.use('/m', mobileRoutes)
app.use('/t', tpvRoutes)
const errores: ErrorRequestHandler = (e, _req, res, _next) => {
  res.status(e.statusCode ?? 500).json({ code: e.code, message: e.message })
}
app.use(errores)

/** La regla de 20 % como bajó a la terminal hace una hora, firmada. */
const firmada = (cambio: Partial<ReglaDeCaja> = {}, emitida = new Date(Date.now() - 3_600_000), addedAt = new Date()) => ({
  firma: firmarReglaDeCaja(
    venueId,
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
    emitida,
  ),
  addedAt: addedAt.toISOString(),
})
const crearDescuento = (cambio: object = {}) =>
  prisma.discount.create({
    data: { venueId, name: 'Tardes', type: 'PERCENTAGE', value: D(20), scope: 'ITEM', autoApplyInPos: true, ...cambio },
    select: { id: true },
  })
const producto = (precio = 50) =>
  prisma.product.create({ data: { venueId, categoryId, sku: randomUUID(), name: 'Café', price: D(precio) }, select: { id: true } })
const renglon = (productId: string, autoDiscount: unknown = firmada(), extra: object = {}) => ({
  productId,
  quantity: 1,
  autoDiscount,
  ...extra,
})

/** «Cobrar» en la terminal: lo que suma en su pantalla y su carrito. */
const pedir = (items: object[], subtotal: number, total: number, cuerpo: object = {}) =>
  request(app)
    .post(`/t/venues/${venueId}/orders/with-items`)
    .set(
      'Authorization',
      `Bearer ${tokenDeLaTerminal({ userId: staffId, staffId, orgId: organizationId, venueId, role: StaffRole.CASHIER, terminalSerialNumber: SERIE })}`,
    )
    .send({ staffId, items, taxAmount: 0, subtotal, total, externalId: randomUUID(), ...cuerpo })
/** Vende y regresa lo que quedó GUARDADO. */
async function vender(...venta: Parameters<typeof pedir>) {
  const r = await pedir(...venta)
  expect([r.status, r.body.message]).toEqual([201, 'Order with items created successfully'])
  return guardada(r.body.data.id)
}
/** La misma venta cuando sube por la cola sin red: entra por la puerta de la caja. */
async function deLaCola(items: object[], externalId: string, cuando = Date.now() - 60_000) {
  const r = await request(app)
    .post(`/m/venues/${venueId}/orders`)
    .set('Authorization', `Bearer ${generateAccessToken(staffId, organizationId, venueId, StaffRole.CASHIER)}`)
    .send({ staffId, source: 'TPV', paymentMethod: 'CASH', externalId, isOfflineReplay: true, createdAtLocal: cuando, items })
  expect([r.status, r.body.message]).toEqual([201, undefined])
  return guardada(r.body.order.id)
}
const guardada = (id: string) =>
  prisma.order.findUniqueOrThrow({
    where: { id },
    include: { items: { orderBy: { createdAt: 'asc' } }, orderDiscounts: { orderBy: { createdAt: 'asc' } } },
  })
type Venta = Awaited<ReturnType<typeof guardada>>
const dinero = (o: Venta) => [o.subtotal, o.discountAmount, o.total].map(Number)
const usos = async (id = descuento.id) => (await prisma.discount.findUnique({ where: { id } }))?.currentUses
const rastros = async (entityId: string) =>
  (await prisma.activityLog.findMany({ where: { venueId, entityId, action: 'ORDER_AUTO_DISCOUNT_UNVERIFIED' }, take: 5 })).map(
    ({ data }: any) => ({ enLaCola: data.enLaCola, terminalId: data.terminalId, motivos: data.renglones.map((r: any) => r.motivo) }),
  )
const cuantas = () => prisma.order.count({ where: { venueId } })

beforeAll(async () => {
  ;({ organizationId, venueId, staffId } = await crearNegocioDePrueba('automatico-terminal'))
  await prisma.venue.update({ where: { id: venueId }, data: { seatCapExempt: true } })
  const terminal = { venueId, serialNumber: SERIE, name: 'Terminal', type: 'TPV_ANDROID' as const, status: 'ACTIVE' as const }
  terminalId = (await prisma.terminal.create({ data: terminal, select: { id: true } })).id
  categoryId = (await prisma.menuCategory.create({ data: { venueId, name: 'Barra', slug: randomUUID() }, select: { id: true } })).id
})
beforeEach(async () => {
  descuento = await crearDescuento()
})
afterAll(async () => {
  if (!venueId) return // sin negocio, un deleteMany sin filtro borraría tablas enteras
  await limpiarNegocioDePrueba(venueId)
  await prisma.activityLog.deleteMany({ where: { venueId } })
  await prisma.discount.deleteMany({ where: { venueId } })
  await prisma.product.deleteMany({ where: { venueId } })
  await prisma.menuCategory.deleteMany({ where: { venueId } })
  await prisma.terminal.deleteMany({ where: { venueId } })
})

describe('🔴 «Cobrar» guarda lo que vio el cliente', () => {
  it('un café de $50 con 20 %: bruto, rebaja, liga, fila con su reparto y un uso', async () => {
    const p = await producto()
    const venta = await vender([renglon(p.id)], 50, 40)
    expect([...dinero(venta), Number(venta.remainingBalance)]).toEqual([50, 10, 40, 40])
    const [item] = venta.items
    expect([Number(item.total), Number(item.discountAmount), item.appliedDiscountId, item.isCortesia]).toEqual([
      50,
      10,
      descuento.id,
      false,
    ])
    expect(venta.orderDiscounts).toHaveLength(1)
    expect(venta.orderDiscounts[0]).toMatchObject({
      discountId: descuento.id,
      name: 'Tardes',
      isAutomatic: true,
      isManual: false,
      appliedById: null,
      appliedToItemIds: [item.id],
      reparto: { espejo: true, renglones: { [item.id]: 1000 } },
    })
    expect([await usos(), await rastros(venta.id)]).toEqual([1, []])
  })

  it('con el mismo descuento puesto a mano a toda la cuenta: pega sobre lo que queda, un solo uso, y se salda con lo que se vio', async () => {
    const p = await producto()
    const venta = await vender([renglon(p.id), renglon(p.id, null)], 100, 72, { orderDiscountId: descuento.id, discount: 18 })
    expect(dinero(venta)).toEqual([100, 28, 72]) // 10 del automático + 20 % de 90
    expect(venta.orderDiscounts.map(f => [f.isAutomatic, Number(f.amount)])).toEqual([
      [true, 10],
      [false, 18],
    ])
    expect(await usos()).toBe(1)
    await payCashOrder(venueId, venta.id, { amount: 7200, tip: 0, staffId, idempotencyKey: randomUUID() })
    const pagada = await guardada(venta.id)
    expect([pagada.paymentStatus, ...dinero(pagada), Number(pagada.remainingBalance)]).toEqual(['PAID', 100, 28, 72, 0])
  })

  it('el dueño ya lo cambió: entra lo firmado y queda dicho, con la terminal que lo mandó', async () => {
    const p = await producto()
    await prisma.discount.update({ where: { id: descuento.id }, data: { value: D(10), name: 'Otro' } })
    const venta = await vender([renglon(p.id)], 50, 40)
    expect(dinero(venta)).toEqual([50, 10, 40])
    expect(venta.orderDiscounts[0]).toMatchObject({ name: 'Tardes', value: D(20) })
    expect(await rastros(venta.id)).toEqual([{ enLaCola: false, terminalId, motivos: ['DESCUENTO_CAMBIO'] }])
  })

  it('una firma alterada: 400, sin venta ni uso; y la misma llave ya sin él sí entra', async () => {
    const p = await producto()
    const externalId = randomUUID()
    const buena = firmada()
    const antes = await cuantas()
    const r = await pedir([renglon(p.id, { ...buena, firma: `${buena.firma.slice(0, -4)}AAAA` })], 50, 40, { externalId })
    expect([r.status, r.body.code, await cuantas(), await usos()]).toEqual([400, 'AUTO_DISCOUNT_INVALIDO', antes, 0])
    expect(dinero(await vender([renglon(p.id, null)], 50, 50, { externalId }))).toEqual([50, 0, 50])
  })
})

describe('🔴 junto con «se cobra el precio que vio el cliente» (hz:2790c379:D3)', () => {
  /** La terminal bajó el café a $69; luego el dueño le puso otro precio. */
  async function cafeQueCambioA(precio: number) {
    const p = await producto(69)
    await new Promise(r => setTimeout(r, 15)) // el historial se fecha en milisegundos
    const visto = { displayedUnitPrice: 6900, catalogAt: new Date().toISOString() }
    await prisma.product.update({ where: { id: p.id }, data: { price: D(precio) } })
    return renglon(p.id, firmada(), visto)
  }

  it('lo subió a $80: el 20 % se calcula sobre los $69 que vio', async () => {
    expect(dinero(await vender([await cafeQueCambioA(80)], 69, 55.2))).toEqual([69, 13.8, 55.2])
  })

  it('lo bajó a $50: 409 con el precio nuevo, sin venta ni uso', async () => {
    const antes = await cuantas()
    const r = await pedir([await cafeQueCambioA(50)], 69, 55.2)
    expect([r.status, r.body.code, await cuantas(), await usos()]).toEqual([409, 'ORDER_PRICE_CHANGED', antes, 0])
  })
})

describe('🔴 la misma venta por dos caminos, o días después', () => {
  it('entró por la terminal, se perdió la respuesta y subió otra vez por la cola: la misma venta, una fila y un uso', async () => {
    const p = await producto()
    const externalId = randomUUID()
    const primera = await vender([renglon(p.id)], 50, 40, { externalId })
    const segunda = await deLaCola([renglon(p.id, firmada(), { externalId: randomUUID() })], externalId)
    expect(segunda).toEqual(primera)
    expect(await usos()).toBe(1)
  })

  it('subió 3 días después, con el descuento ya vencido: el total es el que vio el cliente', async () => {
    const p = await producto(33.33)
    const vendida = new Date(Date.now() - 3 * DIA)
    const validUntil = new Date(Date.now() - 2 * DIA)
    await prisma.discount.update({ where: { id: descuento.id }, data: { validUntil } })
    const firma = firmada({ validUntil: validUntil.toISOString() }, new Date(vendida.getTime() - 3_600_000), vendida)
    const venta = await deLaCola([renglon(p.id, firma, { quantity: 3, externalId: randomUUID() })], randomUUID(), vendida.getTime())
    expect(dinero(venta)).toEqual([99.99, 20, 79.99])
    expect([await usos(), await rastros(venta.id)]).toEqual([1, []])
  })
})

describe('🔴 el dueño y otra terminal, en el mismo segundo', () => {
  const real = jest.requireActual<typeof automatico>('@/services/shared/decidirAutomatico').desligarBorradosEnTx
  const espia = automatico.desligarBorradosEnTx as jest.MockedFunction<typeof real>

  it('lo borra entre que se decide y se guarda: la venta entra, sin liga y con el nombre de la firma', async () => {
    const p = await producto()
    espia.mockImplementationOnce(async (...a) => {
      await prisma.discount.delete({ where: { id: descuento.id } })
      return real(...a)
    })
    const venta = await vender([renglon(p.id)], 50, 40)
    expect(dinero(venta)).toEqual([50, 10, 40])
    expect(venta.items[0].appliedDiscountId).toBeNull()
    expect(venta.orderDiscounts).toMatchObject([{ discountId: null, name: 'Tardes' }])
    expect(await rastros(venta.id)).toEqual([{ enLaCola: false, terminalId, motivos: ['DESCUENTO_BORRADO'] }])
  })

  it.each(['el mismo descuento', 'dos descuentos en orden contrario'])(
    'dos ventas a la vez con %s: entran las dos y cada uno suma 2',
    async caso => {
      const otro = caso === 'el mismo descuento' ? null : await crearDescuento({ name: 'Diez', value: D(10) })
      const p = await producto()
      const conUno = () => renglon(p.id)
      const conOtro = () => renglon(p.id, otro ? firmada({ id: otro.id, name: 'Diez', value: 10 }) : null)
      // Las dos se esperan aquí: ya decidieron y ninguna ha tomado nada.
      let llegaron = 0
      let abrir!: () => void
      const juntas = new Promise<void>(r => (abrir = r))
      const alaVez: typeof real = async (...a) => {
        if (++llegaron === 2) abrir()
        await aTiempo(juntas, 10_000, 'la otra venta')
        return real(...a)
      }
      espia.mockImplementationOnce(alaVez).mockImplementationOnce(alaVez)
      const total = otro ? 85 : 90
      const ventas = await aTiempo(
        Promise.all([vender([conUno(), conOtro()], 100, total), vender([conOtro(), conUno()], 100, total)]),
        60_000,
        'las dos ventas',
      )
      expect(ventas.map(dinero)).toEqual([
        [100, 100 - total, total],
        [100, 100 - total, total],
      ])
      expect(await usos()).toBe(2)
      if (otro) expect(await usos(otro.id)).toBe(2)
    },
  )
})
