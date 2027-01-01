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
import { processIntents } from '@/services/mobile/sync.mobile.service'
import * as automatico from '@/services/shared/decidirAutomatico'
import { assignTable } from '@/services/tpv/table.tpv.service'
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
let seq = 0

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
const producto = (precio = 50, cambio: object = {}) =>
  prisma.product.create({
    data: { venueId, categoryId, sku: randomUUID(), name: 'Café', price: D(precio), ...cambio },
    select: { id: true },
  })
const renglon = (productId: string, autoDiscount: unknown = firmada(), extra: object = {}) => ({
  productId,
  quantity: 1,
  autoDiscount,
  ...extra,
})

const sesionDeLaTerminal = () =>
  `Bearer ${tokenDeLaTerminal({ userId: staffId, staffId, orgId: organizationId, venueId, role: StaffRole.CASHIER, terminalSerialNumber: SERIE })}`
/** «Cobrar» en la terminal: lo que suma en su pantalla y su carrito. */
const pedir = (items: object[], subtotal: number, total: number, cuerpo: object = {}) =>
  request(app)
    .post(`/t/venues/${venueId}/orders/with-items`)
    .set('Authorization', sesionDeLaTerminal())
    .send({ staffId, items, taxAmount: 0, subtotal, total, externalId: randomUUID(), ...cuerpo })
/** Vende y regresa lo que quedó GUARDADO. */
async function vender(...venta: Parameters<typeof pedir>) {
  const r = await pedir(...venta)
  expect([r.status, r.body.message]).toEqual([201, 'Order with items created successfully'])
  return guardada(r.body.data.id)
}
/** «Cobrar» en la caja, con internet. */
async function enLaCaja(items: object[], cuerpo: object = {}) {
  const r = await request(app)
    .post(`/m/venues/${venueId}/orders`)
    .set('Authorization', `Bearer ${generateAccessToken(staffId, organizationId, venueId, StaffRole.CASHIER)}`)
    .send({ staffId, source: 'AVOQADO_ANDROID', paymentMethod: 'CASH', externalId: randomUUID(), items, ...cuerpo })
  expect([r.status, r.body.message]).toEqual([201, undefined])
  return guardada(r.body.order.id)
}
/** La misma venta cuando sube por la cola sin red: entra por la puerta de la caja. */
const deLaCola = (items: object[], externalId: string, cuando = Date.now() - 60_000) =>
  enLaCaja(items, { source: 'TPV', externalId, isOfflineReplay: true, createdAtLocal: cuando })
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
  await prisma.table.deleteMany({ where: { venueId } })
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

describe('🔴 hz:2eb4740a:D14 · «$10 menos» en cada pieza, en «Cobrar»', () => {
  const menos10 = (vendida = new Date()) =>
    firmada({ value: undefined, montoCents: 1000 }, new Date(vendida.getTime() - 3_600_000), vendida)
  const filas = (v: Venta) => v.orderDiscounts.map(f => [f.type, Number(f.value), Number(f.amount), f.discountId, f.isAutomatic, f.isComp])
  beforeEach(async () => {
    descuento = await crearDescuento({ type: 'FIXED_AMOUNT', value: D(10) })
  })

  // Quien cobra es CAJERO: no puede dar cortesías.
  it('uno de $8 queda en $0.00: nace pagada como cualquier venta de $0, sin ser cortesía', async () => {
    const p = await producto(8)
    const venta = await vender([renglon(p.id, menos10())], 8, 0)
    expect([...dinero(venta), Number(venta.remainingBalance)]).toEqual([8, 8, 0, 0])
    expect([venta.status, venta.paymentStatus]).toEqual(['COMPLETED', 'PAID'])
    expect(venta.items.map(i => [Number(i.discountAmount), i.isCortesia, i.appliedDiscountId])).toEqual([[8, false, descuento.id]])
    expect(filas(venta)).toEqual([['FIXED_AMOUNT', 10, 8, descuento.id, true, false]])
    expect([await usos(), await rastros(venta.id)]).toEqual([1, []])
  })

  it('junto a otro importe: el de $8 queda en $0.00, el importe libre no lleva nada y se cobra completo', async () => {
    const p = await producto(8)
    const venta = await vender(
      [renglon(p.id, menos10()), { name: 'Otro importe', unitPrice: 20, quantity: 1, autoDiscount: menos10() }],
      28,
      20,
    )
    expect([...dinero(venta), Number(venta.remainingBalance), venta.paymentStatus]).toEqual([28, 8, 20, 20, 'PENDING'])
    expect(venta.items.map(i => [Number(i.total), Number(i.discountAmount)]).sort((a, b) => a[0] - b[0])).toEqual([
      [8, 8],
      [20, 0],
    ])
    expect(filas(venta)).toHaveLength(1)
  })

  it('lo que se vende por peso se sigue rechazando: ni venta ni uso', async () => {
    const p = await producto(180, { soldByWeight: true })
    const antes = await cuantas()
    const r = await pedir([renglon(p.id, menos10())], 180, 170)
    expect([r.status, await cuantas(), await usos()]).toEqual([400, antes, 0])
    expect(r.body.message).toContain('se vende por peso')
  })

  it.each([
    ['ya había entrado y se perdió la respuesta', true],
    ['no había llegado', false],
  ])('la venta %s: sube por la cola tres días después, con el descuento ya borrado, y es una venta con una rebaja', async (_n, yaEntro) => {
    const p = await producto()
    const vendida = new Date(Date.now() - 3 * DIA)
    const linea = renglon(p.id, menos10(vendida), { quantity: 3 })
    const externalId = randomUUID()
    const primera = yaEntro ? await vender([linea], 150, 120, { externalId }) : null
    await prisma.discount.delete({ where: { id: descuento.id } })

    const lineasDeLaCola = [{ ...linea, externalId: randomUUID() }]
    const subir = () => deLaCola(lineasDeLaCola, externalId, vendida.getTime())
    const venta = await subir()
    if (primera) expect([venta.id, venta.orderDiscounts[0].id]).toEqual([primera.id, primera.orderDiscounts[0].id])
    expect(dinero(venta)).toEqual([150, 30, 120])
    expect(filas(venta)).toEqual([['FIXED_AMOUNT', 10, 30, null, true, false]])
    expect((await rastros(venta.id)).map(r => r.motivos)).toEqual(yaEntro ? [] : [['DESCUENTO_BORRADO']])
    expect(await subir()).toEqual(venta)
    expect(await prisma.order.count({ where: { venueId, externalId } })).toBe(1)
  })
})

describe('🔴 hz:2eb4740a:D14 · lo que cada producto recuerda, en «Cobrar»: qué le quitaron a mano y cuándo se agregó', () => {
  it.each<[string, (items: object[], externalId: string) => Promise<Venta>]>([
    ['la terminal', (items, externalId) => vender(items, 300, 290, { externalId })],
    ['la caja', (items, externalId) => enLaCaja(items, { externalId })],
    ['la cola', (items, externalId) => deLaCola(items, externalId)],
  ])('por %s: se guarda, lo que no cuadra se ignora, y la misma venta otra vez es la misma', async (_n, mandar) => {
    const p = await producto()
    const [externalId, seis58] = [randomUUID(), new Date(Date.now() - 180_000)]
    const suyo = firmada()
    const carrito = (addedAt: Date, removedAutoDiscounts: string[]) => [
      renglon(p.id, suyo, { externalId: randomUUID() }),
      renglon(p.id, null, { externalId: randomUUID(), quantity: 2, addedAt: addedAt.toISOString(), removedAutoDiscounts }),
      renglon(p.id, null, { externalId: randomUUID(), quantity: 3, addedAt: 'ayer', removedAutoDiscounts: ['x'.repeat(41)] }),
    ]
    const venta = await mandar(carrito(seis58, ['HF']), externalId)
    expect(dinero(venta)).toEqual([300, 10, 290])
    expect(JSON.stringify(venta)).not.toMatch(/automaticosQuitados|agregadoEn/)
    expect((await deLaCola(carrito(new Date(), ['OTRO']), externalId)).id).toBe(venta.id)

    const select = { quantity: true, automaticosQuitados: true, agregadoEn: true }
    expect(await prisma.orderItem.findMany({ where: { orderId: venta.id }, orderBy: { quantity: 'asc' }, select, take: 5 })).toEqual([
      { quantity: 1, automaticosQuitados: [], agregadoEn: new Date(suyo.addedAt) },
      { quantity: 2, automaticosQuitados: ['HF'], agregadoEn: seis58 },
      { quantity: 3, automaticosQuitados: [], agregadoEn: null },
    ])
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

describe('🔴 todos los caminos de una venta dan los mismos centavos', () => {
  async function mesa() {
    const { id } = await prisma.table.create({ data: { venueId, number: randomUUID(), capacity: 4, qrCode: randomUUID() } })
    return (await assignTable(venueId, id, staffId, 2)).order
  }
  const caminos: Record<string, (items: object[], bruto: number, total: number) => Promise<Venta>> = {
    'Cobrar en la terminal': (items, bruto, total) => vender(items, bruto, total),
    'Cobrar en la caja': items => enLaCaja(items),
    'Cobrar desde la cola sin red': items => deLaCola(items, randomUUID()),
    'ronda de la terminal': async items => {
      const { id, version } = await mesa()
      const r = await request(app)
        .patch(`/t/venues/${venueId}/orders/${id}/items`)
        .set('Authorization', sesionDeLaTerminal())
        .send({ items, version })
      expect([r.status, r.body.message]).toEqual([200, `Added ${items.length} item(s) to order`])
      return guardada(id)
    },
    'ronda de la cola sin red': async items => {
      const { id: orderId } = await mesa()
      const ronda = {
        id: randomUUID(),
        seq: ++seq,
        type: 'ADD_ITEMS',
        payload: { orderId, items },
        createdAtLocal: Date.now() - 60_000,
      }
      // La sube quien no puede dar cortesías: un renglón que queda en $0.00 no lo pide.
      const authorizeIntent = (_intent: unknown, permiso: string) => permiso !== 'orders:comp'
      const [ack] = await processIntents({ venueId, staffId, deviceId: SERIE, intents: [ronda] as any, authorizeIntent })
      expect([ack.status, ack.message]).toEqual(['ACKED', undefined])
      return guardada(orderId)
    },
  }

  /** Lo guardado de una venta, lo más caro primero: entre dos renglones de la misma venta no hay otro orden. */
  const loQueQuedo = async (venta: Venta) => ({
    cuenta: dinero(venta),
    renglones: venta.items
      .map(i => [Number(i.total), Number(i.discountAmount), i.appliedDiscountId === descuento.id] as const)
      .sort((a, b) => b[0] - a[0]),
    filas: venta.orderDiscounts
      .map(f => [f.type, Number(f.value), Number(f.amount), f.isAutomatic, f.discountId === descuento.id] as const)
      .sort((a, b) => b[2] - a[2]),
    usos: await usos(),
    rastros: await rastros(venta.id),
  })

  /** `precio`, `extra` y `quantity` del renglón ⇒ su bruto, su rebaja y el total, iguales por todos los caminos. */
  type Cuenta = [precio: number, extra: number, quantity: number, bruto: number, rebaja: number, total: number]
  async function igualEnTodos(regla: Partial<ReglaDeCaja>, type: string, value: number, ...cuenta: Cuenta) {
    const [precio, extra, quantity, bruto, rebaja, total] = cuenta
    const p = await producto(precio)
    const grupo = await prisma.modifierGroup.create({ data: { venueId, name: randomUUID() } })
    const { id: modifierId } = await prisma.modifier.create({ data: { groupId: grupo.id, name: 'Extra', price: D(extra) } })
    const quedo: Record<string, unknown> = {}
    for (const [camino, mandar] of Object.entries(caminos)) {
      descuento = await crearDescuento({ type, value: D(value) })
      const llave = { externalId: `sync:${randomUUID()}:0` }
      const linea = renglon(p.id, firmada(regla), { quantity, modifierIds: extra ? [modifierId] : [], ...llave })
      quedo[camino] = await loQueQuedo(await mandar([linea], bruto, total))
    }
    const igual = {
      cuenta: [bruto, rebaja, total],
      renglones: [[bruto, rebaja, rebaja > 0]],
      filas: rebaja > 0 ? [[type, value, rebaja, true, true]] : [], // una rebaja de $0.00 no deja fila ni uso
      usos: rebaja > 0 ? 1 : 0,
      rastros: [],
    }
    expect(quedo).toEqual(Object.fromEntries(Object.keys(caminos).map(camino => [camino, igual])))
  }

  it.each([
    // %, precio, extra, cantidad ⇒ bruto, rebaja, total
    [12.5, 33.33, 0, 1, 33.33, 4.17, 29.16],
    [15, 33.35, 0, 3, 100.05, 15.01, 85.04],
    [99.5, 1, 0, 1, 1, 1, 0],
    [0.01, 10, 0, 1, 10, 0, 10],
    [15, 50, 7.77, 1, 57.77, 8.67, 49.1],
    [12.5, 19.99, 0, 7, 139.93, 17.49, 122.44],
    [5.1, 15, 0, 1, 15, 0.76, 14.24], // con el redondeo del descuento de cuenta serían $0.77: aquí todos usan el de la caja
  ])('%d %% de $%d con un extra de $%d, × %d', (value, ...cuenta) => igualEnTodos({ value }, 'PERCENTAGE', value, ...(cuenta as Cuenta)))

  it.each<Cuenta>([
    [50, 0, 3, 150, 30, 120],
    [8, 0, 1, 8, 8, 0],
    [8, 5, 1, 13, 10, 3],
    [4.35, 0, 1, 4.35, 4.35, 0], // 4.35 × 100 = 434.99999999999994: sin redondear quedaba a deber un centavo
    [33.33, 0, 7, 233.31, 70, 163.31],
  ])('🔴 hz:2eb4740a:D14 · «$10 menos» en uno de $%d con un extra de $%d, × %d', (...cuenta) =>
    igualEnTodos({ value: undefined, montoCents: 1000 }, 'FIXED_AMOUNT', 10, ...cuenta),
  )

  it('🔴 hz:2eb4740a:D14 · tres cafés y un pan con «$10 menos», y el dueño ya lo subió a $15: el mismo dinero; en «Cobrar» un uso por venta, en Mesas uno por producto', async () => {
    const [cafe, pan] = [await producto(50), await producto(20)]
    const quedo: Record<string, unknown> = {}
    for (const [camino, mandar] of Object.entries(caminos)) {
      descuento = await crearDescuento({ type: 'FIXED_AMOUNT', value: D(10) })
      const menos10 = firmada({ value: undefined, montoCents: 1000 })
      await prisma.discount.update({ where: { id: descuento.id }, data: { value: D(15) } })
      const ronda = randomUUID()
      const lineas = [
        renglon(cafe.id, menos10, { quantity: 3, externalId: `sync:${ronda}:0` }),
        renglon(pan.id, menos10, { externalId: `sync:${ronda}:1` }),
      ]
      quedo[camino] = await loQueQuedo(await mandar(lineas, 170, 130))
    }
    const igual = {
      cuenta: [170, 40, 130],
      renglones: [
        [150, 30, true],
        [20, 10, true],
      ],
      filas: [
        ['FIXED_AMOUNT', 10, 30, true, true],
        ['FIXED_AMOUNT', 10, 10, true, true],
      ],
    }
    const rastro = (enLaCola: boolean, terminalId?: string) => [{ enLaCola, terminalId, motivos: ['DESCUENTO_CAMBIO', 'DESCUENTO_CAMBIO'] }]
    expect(quedo).toEqual({
      'Cobrar en la terminal': { ...igual, usos: 1, rastros: rastro(false, terminalId) },
      'Cobrar en la caja': { ...igual, usos: 1, rastros: rastro(false) },
      'Cobrar desde la cola sin red': { ...igual, usos: 1, rastros: rastro(true) },
      // Cuál terminal la mandó sale del contexto de la petición, que aquí no se arma: lo prueba `automaticoEnMesas`.
      'ronda de la terminal': { ...igual, usos: 2, rastros: rastro(false) },
      'ronda de la cola sin red': { ...igual, usos: 2, rastros: rastro(true) },
    })
  })
})
