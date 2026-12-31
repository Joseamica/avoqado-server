/**
 * 🔴 DINERO (hz:3d4be3d8:D3) · contra PostgreSQL y la ruta real de la caja: la venta de Cobrar guarda el descuento que la caja puso sola
 * tal como lo vio el cliente, aunque el dueño ya lo haya cambiado, apagado o borrado, y desde ahí todo lo demás (cobrar, dividir, pagar con
 * saldo, reembolsar, «Cambio») sale con lo que de verdad se pagó.
 *
 * Sólo contra una base DESECHABLE (`avq-verify` la crea), nunca av-db-25.
 */
import { randomUUID } from 'crypto'
import { Prisma } from '@prisma/client'
import express, { type ErrorRequestHandler } from 'express'
import request from 'supertest'

import { generateAccessToken } from '@/jwt.service'
import mobileRoutes from '@/routes/mobile.routes'
import { firmarReglaDeCaja, type ReglaDeCaja, StaffRole } from '@/security'
import { listarDescuentosAplicados } from '@/services/dashboard/descuentosAplicados.service'
import { deleteDiscount, getDiscountStats, updateDiscount } from '@/services/dashboard/discount.dashboard.service'
import { issueRefund } from '@/services/dashboard/refund.dashboard.service'
import { getSalesSummary } from '@/services/dashboard/sales-summary.dashboard.service'
import { createExchange } from '@/services/exchanges/exchange.service'
import { loadOrderForCfdiFromDb } from '@/services/fiscal/cfdi.service'
import { decryptGiftCardCode } from '@/services/giftCards/giftCardCode'
import { payCashOrder, payGiftCardBalanceOnOrder } from '@/services/mobile/order.mobile.service'
import * as automatico from '@/services/shared/decidirAutomatico'
import { recordOrderPayment } from '@/services/tpv/payment.tpv.service'
import prisma from '@/utils/prismaClient'
import { aTiempo, enEspera, esperarBloqueado } from '@tests/__helpers__/candadosDePostgres'
import { apagarIvaPorProducto, encenderIvaPorProducto } from '@tests/__helpers__/iva-por-producto'
import { crearNegocioDePrueba, limpiarNegocioDePrueba, sembrarVentaDeTarjetas } from '../giftCards/sembrarTarjetasDeRegalo'

jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn(), broadcastToUser: jest.fn() },
}))
jest.mock('@/services/wallet/notifyPassUpdated.service', () => ({
  ...jest.requireActual('@/services/wallet/notifyPassUpdated.service'),
  notifyCustomerPassUpdated: jest.fn().mockResolvedValue({ notified: 0 }),
}))
jest.mock('@/services/dashboard/receipt.dashboard.service', () => ({ generateAndStoreReceipt: jest.fn().mockResolvedValue(undefined) }))
// El módulo real, con una espía para meter al dueño justo antes o después de que la venta toma sus descuentos.
jest.mock('@/services/shared/decidirAutomatico', () => {
  const real = jest.requireActual('@/services/shared/decidirAutomatico')
  return { ...real, desligarBorradosEnTx: jest.fn(real.desligarBorradosEnTx) }
})

jest.setTimeout(120_000)

const HACE_UNA_HORA = new Date(Date.now() - 3_600_000)
const D = (n: number) => new Prisma.Decimal(n)
let organizationId: string
let venueId: string
let staffId: string
let bebidas: string
let otraCategoria: string
let descuento: { id: string }

const caja = express()
caja.use(express.json())
caja.use('/m', mobileRoutes)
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
    new Date(vendida - 3_600_000),
  ),
  addedAt: new Date(vendida).toISOString(),
})
/** «$10 menos» por pieza (hz:2eb4740a:D14). */
const menos10 = (vendida?: number) => firmada({ value: undefined, montoCents: 1000 }, venueId, vendida)
const crearDescuento = (cambio: object = {}) =>
  prisma.discount.create({
    data: { venueId, name: 'Tardes', type: 'PERCENTAGE', value: D(20), scope: 'ITEM', autoApplyInPos: true, ...cambio },
    select: { id: true },
  })
const producto = (precio = 50, cambio: object = {}) =>
  prisma.product.create({ data: { venueId, categoryId: bebidas, sku: randomUUID(), name: 'Café', price: D(precio), ...cambio } })
const renglon = (productId: string, autoDiscount: unknown = firmada(), extra: object = {}) => ({
  productId,
  quantity: 1,
  externalId: randomUUID(),
  autoDiscount,
  ...extra,
})

const pedir = (items: object[], cuerpo: object = {}) =>
  request(caja)
    .post(`/m/venues/${venueId}/orders`)
    .set('Authorization', `Bearer ${generateAccessToken(staffId, organizationId, venueId, StaffRole.CASHIER)}`)
    .send({ staffId, source: 'AVOQADO_ANDROID', paymentMethod: 'CASH', externalId: randomUUID(), items, ...cuerpo })
const DE_LA_COLA = () => ({ isOfflineReplay: true, createdAtLocal: Date.now() - 60_000 })
/** Vende y regresa lo que quedó GUARDADO. */
async function vender(items: object[], cuerpo: object = {}) {
  const r = await pedir(items, cuerpo)
  expect([r.status, r.body.message]).toEqual([201, undefined])
  return guardada(r.body.order.id)
}
const guardada = (id: string) =>
  prisma.order.findUniqueOrThrow({
    where: { id },
    include: { items: { orderBy: { sequence: 'asc' } }, orderDiscounts: { orderBy: { createdAt: 'asc' } } },
  })
type Venta = Awaited<ReturnType<typeof guardada>>
const dinero = (o: Venta) => [o.subtotal, o.discountAmount, o.total].map(Number)
const usos = async () => (await prisma.discount.findUnique({ where: { id: descuento.id } }))?.currentUses
const rastros = (orderId: string) =>
  prisma.activityLog.findMany({ where: { venueId, entityId: orderId, action: 'ORDER_AUTO_DISCOUNT_UNVERIFIED' }, take: 5 })
const motivos = async (orderId: string) => (await rastros(orderId)).flatMap(r => (r.data as any).renglones.map((x: any) => x.motivo))
const cobrar = (o: Venta, centavos = Math.round(Number(o.total) * 100)) =>
  payCashOrder(venueId, o.id, { amount: centavos, tip: 0, staffId, idempotencyKey: randomUUID() })
const elCobro = (orderId: string) => prisma.payment.findFirstOrThrow({ where: { orderId, status: 'COMPLETED', type: 'REGULAR' } })

beforeAll(async () => {
  ;({ organizationId, venueId, staffId } = await crearNegocioDePrueba('automatico'))
  // Ropa: el giro que trae «Cambio» prendido.
  await prisma.venue.update({ where: { id: venueId }, data: { seatCapExempt: true, type: 'CLOTHING' } })
  await prisma.giftCardSettings.create({ data: { venueId, enabled: true, suggestedAmounts: [500] } })
  const categoria = (name: string) => prisma.menuCategory.create({ data: { venueId, name, slug: randomUUID() }, select: { id: true } })
  bebidas = (await categoria('Bebidas')).id
  otraCategoria = (await categoria('Otra')).id
})
beforeEach(async () => {
  descuento = await crearDescuento()
})
afterAll(async () => {
  if (!venueId) return // sin negocio, un deleteMany sin filtro borraría tablas enteras
  await prisma.exchangeCreditLink.deleteMany({ where: { venueId } })
  await prisma.exchange.deleteMany({ where: { venueId } })
  await limpiarNegocioDePrueba(venueId)
  await prisma.activityLog.deleteMany({ where: { venueId } })
  await prisma.discount.deleteMany({ where: { venueId } })
  await prisma.product.deleteMany({ where: { venueId } })
  await prisma.menuCategory.deleteMany({ where: { venueId } })
})

describe('🔴 la misma venta, en línea y desde la cola, aunque el dueño haya movido el descuento', () => {
  const SIN_CAMBIO = [descuentoIgual, null, true] as const
  async function descuentoIgual() {}
  const casos = [
    ['sin tocarlo', ...SIN_CAMBIO],
    ['apagado', () => updateDiscount(venueId, descuento.id, { active: false }), 'DESCUENTO_CAMBIO', true],
    ['vencido', () => updateDiscount(venueId, descuento.id, { validUntil: new Date(Date.now() - 1000) }), 'DESCUENTO_CAMBIO', true],
    ['cambiado a 10 % y otro nombre', () => updateDiscount(venueId, descuento.id, { value: 10, name: 'Otro' }), 'DESCUENTO_CAMBIO', true],
    ['borrado', () => deleteDiscount(venueId, descuento.id), 'DESCUENTO_BORRADO', false],
  ] as const

  it.each(casos.flatMap(c => [[c[0], 'en línea', c, () => ({})] as const, [c[0], 'de la cola', c, DE_LA_COLA] as const]))(
    '%s, %s: entra con lo que vio el cliente',
    async (_n, _camino, [, mover, motivo, conLiga], cuerpo) => {
      const p = await producto(33.33)
      const linea = renglon(p.id, firmada(), { quantity: 3 })
      await mover()
      const venta = await vender([linea], cuerpo())

      expect(dinero(venta)).toEqual([99.99, 20, 79.99])
      const liga = conLiga ? descuento.id : null
      expect(venta.items).toHaveLength(1)
      expect(venta.items[0]).toMatchObject({ appliedDiscountId: liga })
      expect([venta.items[0].total, venta.items[0].discountAmount].map(Number)).toEqual([99.99, 20])
      expect(venta.orderDiscounts).toHaveLength(1)
      expect(venta.orderDiscounts[0]).toMatchObject({
        discountId: liga,
        name: 'Tardes',
        isAutomatic: true,
        isManual: false,
        appliedById: null,
        authorizedById: null,
        reason: null,
        appliedToItemIds: [venta.items[0].id],
        reparto: { espejo: true, renglones: { [venta.items[0].id]: 2000 } },
      })
      expect([venta.orderDiscounts[0].value, venta.orderDiscounts[0].amount].map(Number)).toEqual([20, 20])
      if (conLiga) expect(await usos()).toBe(1)
      expect(await motivos(venta.id)).toEqual(motivo ? [motivo] : [])
    },
  )

  it('el producto cambia de categoría antes de que suba la venta: el total es el de la caja', async () => {
    await prisma.discount.update({ where: { id: descuento.id }, data: { scope: 'CATEGORY', targetCategoryIds: [bebidas] } })
    const p = await producto()
    const linea = renglon(p.id)
    await prisma.product.update({ where: { id: p.id }, data: { categoryId: otraCategoria } })
    const venta = await vender([linea], DE_LA_COLA())
    expect(dinero(venta)).toEqual([50, 10, 40])
    expect(await motivos(venta.id)).toEqual(['PRODUCTO_NO_PARTICIPA'])
  })

  it('con un cupón de 10 % para toda la cuenta encima: el cupón pega sobre lo ya rebajado', async () => {
    const cupon = await crearDescuento({ name: 'Cupón', value: D(10), scope: 'ORDER', autoApplyInPos: false })
    const code = randomUUID().slice(0, 8).toUpperCase()
    await prisma.couponCode.create({ data: { discountId: cupon.id, code } })
    const p = await producto()
    const venta = await vender([renglon(p.id), renglon(p.id, null)], { couponCode: code })
    expect(dinero(venta)).toEqual([100, 19, 81]) // 10 del automático + 10 % de 90
    expect(venta.orderDiscounts.map(f => [f.discountId, Number(f.amount)]).sort((x, y) => Number(y[1]) - Number(x[1]))).toEqual([
      [descuento.id, 10],
      [cupon.id, 9],
    ])
  })

  // La primera ya deja rastro (el dueño le cambió el nombre): el reenvío no debe dejar otro, ni uno distinto.
  const entreEnvios = [
    ['sin tocarlo', async () => {}, true],
    ['cambiado a 10 %', () => updateDiscount(venueId, descuento.id, { value: 10 }), true],
    ['borrado', () => deleteDiscount(venueId, descuento.id), false],
  ] as const
  it.each(entreEnvios.flatMap(c => [[...c, 'en línea', () => ({})] as const, [...c, 'de la cola', DE_LA_COLA] as const]))(
    'reenviada con la misma llave y el descuento %s en medio: una venta, una fila, un uso y un rastro',
    async (_n, mover, sigue, _camino, cuerpo) => {
      const p = await producto()
      const externalId = randomUUID()
      const lineas = [renglon(p.id)]
      await updateDiscount(venueId, descuento.id, { name: 'Otro' })
      const primera = await vender(lineas, { externalId, ...cuerpo() })
      expect([await usos(), await motivos(primera.id)]).toEqual([1, ['DESCUENTO_CAMBIO']])
      await mover()

      const segunda = await vender(lineas, { externalId, ...cuerpo() })
      expect(segunda.id).toBe(primera.id)
      expect(dinero(segunda)).toEqual([50, 10, 40])
      expect(segunda.orderDiscounts).toMatchObject([
        { id: primera.orderDiscounts[0].id, discountId: sigue ? descuento.id : null, name: 'Tardes' },
      ])
      expect(await prisma.order.count({ where: { venueId, externalId } })).toBe(1)
      expect(await usos()).toBe(sigue ? 1 : undefined)
      expect(await motivos(primera.id)).toEqual(['DESCUENTO_CAMBIO'])
    },
  )
})

describe('🔴 hz:2eb4740a:D14 · «$10 menos» en cada pieza', () => {
  beforeEach(async () => {
    descuento = await crearDescuento({ type: 'FIXED_AMOUNT', value: D(10) })
  })
  const conExtra = async () => {
    const { id: groupId } = await prisma.modifierGroup.create({ data: { venueId, name: randomUUID() } })
    const { id } = await prisma.modifier.create({ data: { groupId, name: 'Leche de avena', price: D(5) } })
    return { modifierIds: [id] }
  }
  /** Lo guardado de una venta de un renglón: el dinero de la cuenta, el del renglón y su fila. */
  const loGuardado = (v: Venta) => ({
    cuenta: [...dinero(v), Number(v.remainingBalance)],
    renglones: v.items.map(i => [Number(i.total), Number(i.discountAmount), i.isCortesia, i.appliedDiscountId]),
    filas: v.orderDiscounts.map(f => [f.type, Number(f.value), Number(f.amount), f.discountId, f.isAutomatic, f.isComp]),
  })

  // Las mismas cuentas en los cuatro caminos que guardan una venta. Quien cobra es CAJERO: no puede dar cortesías.
  const cuentas = [
    ['tres cafés de $50', 50, {}, async () => ({ quantity: 3 }), [150, 30, 120]],
    ['uno de $8, que queda en $0.00', 8, {}, async () => ({}), [8, 8, 0]],
    ['uno de $8 con un extra de $5', 8, {}, conExtra, [13, 10, 3]],
    ['medio kilo a $180 el kilo', 180, { soldByWeight: true }, async () => ({ weightQuantity: 0.5 }), [90, 5, 85]],
  ] as const
  const puertas = [
    ['en línea', () => ({})],
    ['de la cola', DE_LA_COLA],
    ['«Pagar después»', () => ({ paymentMethod: 'PAY_LATER' })],
  ] as const
  it.each(cuentas.flatMap(c => puertas.map(([puerta, cuerpo]) => [c[0], puerta, c, cuerpo] as const)))(
    '%s, %s: el renglón, su fila en pesos y un uso; y se salda con lo que vio el cliente',
    async (_n, _puerta, [, precio, delCatalogo, linea, [bruto, rebaja, total]], cuerpo) => {
      const p = await producto(precio, delCatalogo)
      const venta = await vender([renglon(p.id, menos10(), await linea())], cuerpo())
      expect(loGuardado(venta)).toEqual({
        cuenta: [bruto, rebaja, total, total],
        renglones: [[bruto, rebaja, false, descuento.id]],
        filas: [['FIXED_AMOUNT', 10, rebaja, descuento.id, true, false]],
      })
      expect(venta.orderDiscounts[0]).toMatchObject({
        name: 'Tardes',
        appliedById: null,
        appliedToItemIds: [venta.items[0].id],
        reparto: { espejo: true, renglones: { [venta.items[0].id]: rebaja * 100 } },
      })
      expect([await usos(), await motivos(venta.id)]).toEqual([1, []])

      // La de $0.00 también queda pendiente hasta que la caja la cierra, como cualquier venta de $0.
      expect(venta.paymentStatus).toBe('PENDING')
      await cobrar(venta)
      const pagada = await guardada(venta.id)
      expect([pagada.paymentStatus, ...dinero(pagada), Number(pagada.remainingBalance)]).toEqual(['PAID', bruto, rebaja, total, 0])
    },
  )

  it('1.005 kg a $180 el kilo con «$5 menos»: rebaja $5.03, por gramos enteros', async () => {
    descuento = await crearDescuento({ type: 'FIXED_AMOUNT', value: D(5) })
    const p = await producto(180, { soldByWeight: true })
    const venta = await vender([renglon(p.id, firmada({ value: undefined, montoCents: 500 }), { weightQuantity: 1.005 })])
    expect(loGuardado(venta)).toEqual({
      cuenta: [180.9, 5.03, 175.87, 175.87],
      renglones: [[180.9, 5.03, false, descuento.id]],
      filas: [['FIXED_AMOUNT', 5, 5.03, descuento.id, true, false]],
    })
    expect(await motivos(venta.id)).toEqual([])
  })

  it('junto a otro importe: el de $8 queda en $0.00, el importe libre no lleva nada y se cobra completo', async () => {
    const p = await producto(8)
    const libre = { name: 'Otro importe', unitPrice: 2000, quantity: 1, externalId: randomUUID(), autoDiscount: menos10() }
    const { cuenta, renglones, filas } = loGuardado(await vender([renglon(p.id, menos10()), libre]))
    expect(cuenta).toEqual([28, 8, 20, 20])
    expect(renglones.sort((a, b) => Number(a[0]) - Number(b[0]))).toEqual([
      [8, 8, false, descuento.id],
      [20, 0, false, null],
    ])
    expect(filas).toHaveLength(1)
  })

  it.each([
    ['ya había entrado y se perdió la respuesta', true],
    ['no había llegado', false],
  ])('la venta %s: sube por la cola tres días después, con el descuento ya borrado, y es una venta con una rebaja', async (_n, yaEntro) => {
    const p = await producto()
    const vendida = Date.now() - 3 * 86_400_000
    const lineas = [renglon(p.id, menos10(vendida), { quantity: 3 })]
    const externalId = randomUUID()
    const primera = yaEntro ? await vender(lineas, { externalId }) : null
    await deleteDiscount(venueId, descuento.id)

    const deLaCola = () => vender(lineas, { externalId, isOfflineReplay: true, createdAtLocal: vendida })
    const venta = await deLaCola()
    if (primera) expect([venta.id, venta.orderDiscounts[0].id]).toEqual([primera.id, primera.orderDiscounts[0].id])
    expect(loGuardado(venta)).toEqual({
      cuenta: [150, 30, 120, 120],
      renglones: [[150, 30, false, null]],
      filas: [['FIXED_AMOUNT', 10, 30, null, true, false]],
    })
    expect(venta.orderDiscounts[0].name).toBe('Tardes')
    expect(await motivos(venta.id)).toEqual(yaEntro ? [] : ['DESCUENTO_BORRADO'])
    expect(await deLaCola()).toEqual(venta)
    expect(await prisma.order.count({ where: { venueId, externalId } })).toBe(1)
  })
})

describe('🔴 una firma que no es nuestra', () => {
  const FOLIO = (o: { orderNumber: string }) => Number(o.orderNumber.replace('ORD-', ''))
  const malas = [
    ['alterada', () => ({ ...firmada(), firma: `${firmada().firma.slice(0, -4)}AAAA` })],
    ['de otro negocio', () => firmada({}, 'otro-negocio')],
    ['mal formada', () => 'x'],
  ] as const

  it.each(malas)('%s, en línea: 400 sin venta, sin folio y sin estorbar la misma llave ya corregida', async (_n, mala) => {
    const p = await producto()
    const antes = await vender([renglon(p.id, null)])
    const externalId = randomUUID()
    const linea = renglon(p.id, mala())
    const r = await pedir([linea], { externalId })
    expect([r.status, r.body]).toEqual([
      400,
      { code: 'AUTO_DISCOUNT_INVALIDO', message: 'Un descuento de esta venta no se pudo comprobar. Quítalo y vuelve a cobrar.' },
    ])
    expect(await prisma.order.count({ where: { venueId, externalId } })).toBe(0)

    const corregida = await vender([{ ...linea, autoDiscount: undefined }], { externalId })
    expect(dinero(corregida)).toEqual([50, 0, 50])
    expect(FOLIO(corregida)).toBe(FOLIO(antes) + 1)
  })

  it.each(malas)('%s, de la cola: la venta entra completa, sin descuento y con rastro', async (_n, mala) => {
    const p = await producto()
    const venta = await vender([renglon(p.id, mala()), renglon(p.id)], DE_LA_COLA())
    expect(dinero(venta)).toEqual([100, 10, 90])
    expect(venta.orderDiscounts).toHaveLength(1)
    expect(await motivos(venta.id)).toEqual(['FIRMA'])
    expect((await rastros(venta.id))[0]).toMatchObject({ staffId, entity: 'Order', data: { enLaCola: true } })
  })
})

describe('🔴 en la misma venta de la cola, uno automático y otro puesto a mano que el dueño ya quitó (hz:2eb4740a:D1)', () => {
  const aMano = (cambio: object = {}) => crearDescuento({ name: 'Vecinos', value: D(10), autoApplyInPos: false, ...cambio })
  /** El rastro del puesto a mano; el del automático es `rastros`. */
  const quitados = async (orderId: string) =>
    (await prisma.activityLog.findMany({ where: { venueId, entityId: orderId, action: 'DISCOUNT_APPLIED' }, take: 5 })).map(r => r.data)
  const filas = (v: Venta) =>
    v.orderDiscounts
      .map(f => [f.name, f.discountId, f.isAutomatic, Number(f.amount), f.appliedToItemIds])
      .sort((x, y) => Number(y[3]) - Number(x[3]))

  it.each([
    ['intacto', 'borrado'],
    ['intacto', 'apagado'],
    ['borrado', 'borrado'],
    ['borrado', 'apagado'],
  ] as const)('automático %s y a mano %s: entra una vez con lo que se cobró, cada uno con su fila y su rastro', async (solo, mano) => {
    const p = await producto()
    const vecinos = await aMano()
    const lineas = [renglon(p.id), renglon(p.id, null, { discountId: vecinos.id })]
    if (solo === 'borrado') await deleteDiscount(venueId, descuento.id)
    if (mano === 'borrado') await deleteDiscount(venueId, vecinos.id)
    else await updateDiscount(venueId, vecinos.id, { active: false })

    // Lo que la caja calculó y cobró sin internet: 20 % de $50 y 10 % de $50.
    const cuerpo = { ...DE_LA_COLA(), externalId: randomUUID(), subtotal: 10_000, total: 8_500 }
    const primera = await vender(lineas, cuerpo)
    await cobrar(primera, 8_500)
    const comoQuedo = async (v: Venta) => {
      const o = await guardada(v.id)
      return {
        dinero: dinero(o),
        pagada: [o.paymentStatus, Number(o.remainingBalance)],
        ligas: lineas.map(l => o.items.find(i => i.externalId === l.externalId)?.appliedDiscountId),
        filas: filas(o),
        delAutomatico: (await rastros(o.id)).flatMap(r => (r.data as any).renglones.map((x: any) => [x.motivo, x.discountId, x.itemId])),
        delPuestoAMano: await quitados(o.id),
        usos: [await usos(), (await prisma.discount.findUnique({ where: { id: vecinos.id } }))?.currentUses],
      }
    }
    const [delSolo, delMano] = lineas.map(l => primera.items.find(i => i.externalId === l.externalId)?.id)
    const ligaSolo = solo === 'borrado' ? null : descuento.id
    const ligaMano = mano === 'borrado' ? null : vecinos.id
    const esperado = {
      dinero: [100, 15, 85],
      pagada: ['PAID', 0],
      ligas: [ligaSolo, ligaMano],
      filas: [
        ['Tardes', ligaSolo, true, 10, [delSolo]],
        ['Vecinos', ligaMano, false, 5, [delMano]],
      ],
      delAutomatico: solo === 'borrado' ? [['DESCUENTO_BORRADO', descuento.id, delSolo]] : [],
      delPuestoAMano: [{ discountId: vecinos.id, name: 'Vecinos', sinRed: true, estado: mano }],
      usos: [ligaSolo ? 1 : undefined, ligaMano ? 1 : undefined],
    }
    expect(await comoQuedo(primera)).toEqual(esperado)

    const reenviada = await vender(lineas, cuerpo)
    expect(reenviada.id).toBe(primera.id)
    expect(await prisma.order.count({ where: { venueId, externalId: cuerpo.externalId } })).toBe(1)
    expect(await comoQuedo(reenviada)).toEqual(esperado)
  })

  it.each([
    ['vivo', async () => {}, true],
    ['borrado', () => deleteDiscount(venueId, descuento.id), false],
  ] as const)('el MISMO descuento, solo en un renglón y a mano en otro, %s: dos filas y un solo uso', async (_n, mover, vive) => {
    const p = await producto()
    const lineas = [renglon(p.id), renglon(p.id, null, { discountId: descuento.id })]
    await mover()
    const venta = await vender(lineas, DE_LA_COLA())
    expect(dinero(venta)).toEqual([100, 20, 80])
    const liga = vive ? descuento.id : null
    expect(venta.orderDiscounts.map(f => [f.name, f.discountId, f.isAutomatic]).sort((x, y) => Number(y[2]) - Number(x[2]))).toEqual([
      ['Tardes', liga, true],
      ['Tardes', liga, false],
    ])
    expect(await usos()).toBe(vive ? 1 : undefined)
    expect(await motivos(venta.id)).toEqual(vive ? [] : ['DESCUENTO_BORRADO'])
    expect(await quitados(venta.id)).toEqual(vive ? [] : [{ discountId: descuento.id, name: 'Tardes', sinRed: true, estado: 'borrado' }])
  })

  it('el puesto a mano era de toda la cuenta y ya no existe: pega sobre lo que dejó el automático', async () => {
    const p = await producto()
    const deLaCuenta = await aMano({ scope: 'ORDER' })
    await deleteDiscount(venueId, deLaCuenta.id)
    const venta = await vender([renglon(p.id), renglon(p.id, null)], { ...DE_LA_COLA(), orderDiscountId: deLaCuenta.id })
    expect(dinero(venta)).toEqual([100, 19, 81]) // 10 del automático + 10 % de 90
    expect(filas(venta).map(f => f.slice(0, 4))).toEqual([
      ['Tardes', descuento.id, true, 10],
      ['Vecinos', null, false, 9],
    ])
    expect(await motivos(venta.id)).toEqual([])
    expect(await quitados(venta.id)).toMatchObject([{ discountId: deLaCuenta.id, sinRed: true, estado: 'borrado', amount: 9 }])
  })

  it('el dueño borra los dos justo mientras se guarda: el primer envío no deja nada (5xx, la caja lo repite) y el segundo entra una vez', async () => {
    const real = jest.requireActual<typeof automatico>('@/services/shared/decidirAutomatico').desligarBorradosEnTx
    const espia = automatico.desligarBorradosEnTx as jest.MockedFunction<typeof real>
    const p = await producto()
    const vecinos = await aMano()
    const lineas = [renglon(p.id), renglon(p.id, null, { discountId: vecinos.id })]
    const cuerpo = { ...DE_LA_COLA(), externalId: randomUUID() }
    espia.mockImplementationOnce(async (...a) => {
      await deleteDiscount(venueId, descuento.id)
      await deleteDiscount(venueId, vecinos.id)
      return real(...a)
    })
    expect((await pedir(lineas, cuerpo)).status).toBe(500)
    expect(await prisma.order.count({ where: { venueId, externalId: cuerpo.externalId } })).toBe(0)

    const venta = await vender(lineas, cuerpo)
    expect(dinero(venta)).toEqual([100, 15, 85])
    expect(filas(venta).map(f => f.slice(0, 4))).toEqual([
      ['Tardes', null, true, 10],
      ['Vecinos', null, false, 5],
    ])
    expect(await motivos(venta.id)).toEqual(['DESCUENTO_BORRADO'])
    expect(await quitados(venta.id)).toHaveLength(1)
  })
})

describe('🔴 el dueño y otra caja, en el mismo segundo', () => {
  const real = jest.requireActual<typeof automatico>('@/services/shared/decidirAutomatico').desligarBorradosEnTx
  const espia = automatico.desligarBorradosEnTx as jest.MockedFunction<typeof real>

  it('lo borra entre que se decide y se guarda: 201, fila sin liga y con el nombre de la firma', async () => {
    const p = await producto()
    espia.mockImplementationOnce(async (...a) => {
      await prisma.discount.delete({ where: { id: descuento.id } })
      return real(...a)
    })
    const venta = await vender([renglon(p.id)])
    expect(dinero(venta)).toEqual([50, 10, 40])
    expect(venta.items[0].appliedDiscountId).toBeNull()
    expect(venta.orderDiscounts).toMatchObject([{ discountId: null, name: 'Tardes' }])
    expect(await motivos(venta.id)).toEqual(['DESCUENTO_BORRADO'])
  })

  it('lo borra cuando la venta ya lo tomó: el borrado espera a la venta, y ninguno de los dos falla', async () => {
    const p = await producto()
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
    const venta = await vender([renglon(p.id)])
    expect(espero).not.toBeNull()
    await aTiempo(borrado, 10_000, 'el borrado del descuento')
    const despues = await guardada(venta.id)
    expect(dinero(despues)).toEqual([50, 10, 40])
    expect(despues.items[0].appliedDiscountId).toBeNull()
    expect(despues.orderDiscounts).toMatchObject([{ discountId: null, name: 'Tardes' }])
  })

  it('dos ventas a la vez con los mismos dos descuentos, en orden contrario: entran las dos y cada descuento suma dos usos', async () => {
    const otro = await crearDescuento({ name: 'Diez', value: D(10) })
    const delOtro = () => firmada({ id: otro.id, name: 'Diez', value: 10 })
    const p = await producto()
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
    const ventas = await aTiempo(
      Promise.all([vender([renglon(p.id), renglon(p.id, delOtro())]), vender([renglon(p.id, delOtro()), renglon(p.id)])]),
      60_000,
      'las dos ventas',
    )
    expect(ventas.map(v => dinero(v))).toEqual([
      [100, 15, 85],
      [100, 15, 85],
    ])
    expect(await usos()).toBe(2)
    expect((await prisma.discount.findUniqueOrThrow({ where: { id: otro.id } })).currentUses).toBe(2)
  })
})

describe('🔴 lo que sigue después de la venta sale con lo que se pagó', () => {
  /** Dos cafés de $50, uno con el 20 %: $90. */
  const deDos = async (cuerpo: object = {}) => {
    const p = await producto()
    const venta = await vender([renglon(p.id), renglon(p.id, null)], cuerpo)
    expect(dinero(venta)).toEqual([100, 10, 90])
    return venta
  }
  const conDescuento = (o: Venta) => o.items.find(i => i.appliedDiscountId)!
  const ponerMonto = () => prisma.discount.update({ where: { id: descuento.id }, data: { type: 'FIXED_AMOUNT', value: D(10) } })
  const subirloA15 = () => prisma.discount.update({ where: { id: descuento.id }, data: { value: D(15), name: 'Otro' } })
  const pagada = async (orderId: string) => {
    const o = await guardada(orderId)
    expect([o.paymentStatus, Number(o.total), Number(o.remainingBalance)]).toEqual(['PAID', 90, 0])
    expect(o.orderDiscounts).toHaveLength(1)
  }

  it('«Pagar después»: la cuenta queda por el mismo total y se salda con él', async () => {
    const venta = await deDos({ paymentMethod: 'PAY_LATER' })
    expect([venta.payLater, Number(venta.remainingBalance)]).toEqual([true, 90])
    await cobrar(venta)
    await pagada(venta.id)
  })

  it('dividida por producto: cada quien paga lo suyo ya rebajado y no queda ni sobra nada', async () => {
    const venta = await deDos()
    const pagar = (id: string, centavos: number) =>
      recordOrderPayment(
        venueId,
        venta.id,
        {
          venueId,
          amount: centavos,
          tip: 0,
          status: 'COMPLETED',
          method: 'CASH',
          source: 'TPV',
          splitType: 'PERPRODUCT',
          staffId,
          paidProductsId: [id],
          currency: 'MXN',
          isInternational: false,
          idempotencyKey: randomUUID(),
        } as any,
        staffId,
      )
    const rebajado = conDescuento(venta)
    await pagar(rebajado.id, 4000)
    expect(Number((await guardada(venta.id)).remainingBalance)).toBe(50)
    await pagar(venta.items.find(i => i.id !== rebajado.id)!.id, 5000)
    await pagada(venta.id)
  })

  it('pagada con saldo de una tarjeta de regalo: descuenta el mismo total', async () => {
    const venta = await deDos()
    const { giftCardIds } = await sembrarVentaDeTarjetas({ venueId, organizationId, staffId, montos: [500], metodo: 'CASH' })
    const { codeEnc } = await prisma.giftCard.findUniqueOrThrow({ where: { id: giftCardIds[0] }, select: { codeEnc: true } })
    await payGiftCardBalanceOnOrder(venueId, venta.id, {
      idempotencyKey: randomUUID(),
      proof: { kind: 'CODE', code: decryptGiftCardCode(codeEnc!) },
      amount: venta.total,
      tip: D(0),
      staffId,
      deviceId: null,
    })
    await pagada(venta.id)
    expect(Number((await prisma.giftCard.findUniqueOrThrow({ where: { id: giftCardIds[0] } })).balance)).toBe(410)
  })

  /** Lo que se devuelve del renglón rebajado, y lo que todavía se puede devolver del cobro. */
  const devolver = async (venta: Venta, quantity?: number) => {
    const { id: paymentId } = await elCobro(venta.id)
    const items = [{ orderItemId: conDescuento(venta).id, quantity }]
    const r = await issueRefund({ venueId, paymentId, items, reason: 'RETURNED_GOODS', staffId })
    return [r.amount, r.remainingRefundable]
  }

  it('el reembolso por artículos del renglón rebajado devuelve $40, no $50', async () => {
    const venta = await deDos()
    await cobrar(venta)
    expect(await devolver(venta)).toEqual([40, 50])
  })

  it('🔴 hz:2eb4740a:D14 · tres cafés de $50 con «$10 menos» y el dueño ya lo subió a $15: devolver uno regresa $40.00, y los otros dos $80.00', async () => {
    await ponerMonto()
    const venta = await vender([renglon((await producto()).id, menos10(), { quantity: 3 })])
    await subirloA15()
    await cobrar(venta)
    expect(await devolver(venta, 1)).toEqual([40, 80])
    expect(await devolver(venta, 2)).toEqual([80, 0])
    const { items, orderDiscounts } = await guardada(venta.id)
    expect([items[0].discountAmount, orderDiscounts[0].value, orderDiscounts[0].amount].map(Number)).toEqual([30, 10, 30])
  })

  it('«Cambio» del renglón rebajado reconoce los $40 que pagó', async () => {
    const venta = await deDos()
    await cobrar(venta)
    const deCuarenta = await producto(40)
    const { exchange } = await createExchange({
      venueId,
      actorStaffId: staffId,
      body: {
        idempotencyKey: randomUUID(),
        originalPaymentId: (await elCobro(venta.id)).id,
        returned: [{ orderItemId: conDescuento(venta).id, quantity: 1, restock: false, reason: 'SIZE' }],
        taken: [{ productId: deCuarenta.id, quantity: 1 }],
        settlement: { kind: 'EVEN', method: null, expectedDifferenceCents: 0 },
        staffId,
        deviceId: 'caja-prueba',
        createdAtLocal: new Date().toISOString(),
      },
    })
    expect(exchange).toMatchObject({ status: 'COMPLETED', returnedCents: 4000, takenCents: 4000, differenceCents: 0 })
  })

  describe('lo que leen después el dueño, el SAT y el vendedor', () => {
    beforeAll(async () => {
      const emisor = { rfc: 'AAA010101AAA', legalName: 'Fiscal de prueba', regimenFiscal: '601', lugarExpedicion: '01000' }
      await prisma.fiscalEmisor.create({ data: { venueId, ...emisor } })
      await prisma.commissionConfig.create({
        data: {
          ...{ venueId, name: 'Bebidas 10 %', createdById: staffId, recipient: 'PROCESSOR', defaultRate: D(0.1), includeTax: true },
          ...{ filterByCategories: true, categoryIds: [bebidas], effectiveFrom: HACE_UNA_HORA },
        },
      })
    })
    afterEach(() => apagarIvaPorProducto(venueId))
    /** Vende y cobra esos renglones, y lee lo que sale después. */
    const loQueSale = async (lineas: object[]) => {
      const startDate = new Date().toISOString()
      const venta = await vender(lineas)
      await cobrar(venta)
      const { summary } = await getSalesSummary(venueId, { startDate, endDate: new Date().toISOString() })
      const factura = await loadOrderForCfdiFromDb(venta.id, { permitirEfectivo: true })
      // La comisión se congela al cobrar, en su efecto.
      const comisiones = await prisma.paymentEffect.findMany({ where: { orderId: venta.id, kind: 'COMMISSION' }, take: 5 })
      return {
        resumen: summary,
        factura: {
          conceptos: factura!.order.items.map(i => [i.quantity, i.unitPrice, i.discountAmount].map(Number)).sort((a, b) => b[0] - a[0]),
          importes: [factura!.subtotalCents, factura!.totalCents, factura!.paidCents],
          no: factura!.unsupportedReasons,
          clasificacion: factura!.order.clasificacion,
        },
        comisiones: comisiones.map(({ payload }) => [(payload as any).baseAmount, (payload as any).netCommission].map(Number)),
      }
    }

    it('el «Resumen de ventas», la factura y la comisión dicen lo mismo que con ese descuento escogido a mano', async () => {
      const p = await producto(33.33)
      /** Tres cafés con el 20 % y uno sin nada. */
      const conEl = (autoDiscount: unknown, extra: object = {}) =>
        loQueSale([renglon(p.id, autoDiscount, { quantity: 3, ...extra }), renglon(p.id, null)])
      const sola = await conEl(firmada())
      expect(sola).toEqual(await conEl(null, { discountId: descuento.id }))
      expect(sola.resumen).toMatchObject({ grossSales: 133.32, discounts: 20, netSales: 113.32, totalCollected: 113.32 })
      expect(sola.factura.conceptos).toEqual([
        [3, 33.33, 20],
        [1, 33.33, 0],
      ])
      expect([sola.factura.importes[2], sola.factura.no]).toEqual([11332, undefined])
      expect(sola.comisiones).toEqual([[113.32, 11.33]])
    })

    // El pan de $8 queda en $0.00: no va en la factura y no cambia el total.
    it.each([
      ['solos', false, { bruto: 150, rebaja: 30, cadaUno: [30], clase: 'TODO_16' }],
      ['con un pan de $8 sin IVA que quedó en $0.00', true, { bruto: 158, rebaja: 38, cadaUno: [30, 8], clase: 'MIXTA' }],
    ])('🔴 hz:2eb4740a:D14 · tres cafés de $50 con «$10 menos» que el dueño ya subió a $15, %s', async (_n, conPan, sale) => {
      await ponerMonto()
      const lineas = [renglon((await producto()).id, menos10(), { quantity: 3 })]
      if (conPan) {
        await encenderIvaPorProducto(venueId)
        const pan = await producto(8, { name: 'Pan', taxRate: D(0), ivaTratamiento: 'IVA_0' })
        lineas.push(renglon(pan.id, menos10()))
      }
      await subirloA15()
      const losDescuentos = async () => {
        const [{ totales }, { totalSaved }] = [await listarDescuentosAplicados(venueId), await getDiscountStats(venueId)]
        return [totales.count, totales.amount, totalSaved]
      }
      const veces = sale.cadaUno.length
      const antes = await losDescuentos()
      const { resumen, factura, comisiones } = await loQueSale(lineas)

      expect(resumen).toMatchObject({ grossSales: sale.bruto, discounts: sale.rebaja, netSales: 120, totalCollected: 120 })
      expect(factura).toMatchObject({ conceptos: [[3, 50, 30]], no: undefined, clasificacion: sale.clase })
      // $129.31 − $25.86 = $103.45 antes de IVA, y $16.55 de IVA: los $120.
      expect(factura.importes).toEqual([10345, 12000, 12000])
      expect(comisiones).toEqual([[120, 12]])
      expect((await losDescuentos()).map((n, i) => Math.round((n - antes[i]) * 100) / 100)).toEqual([veces, sale.rebaja, sale.rebaja])
      const renglones = (await listarDescuentosAplicados(venueId)).rows.slice(0, veces)
      expect(renglones.map(r => [r.name, r.type, r.isAutomatic, r.amount]).sort((a, b) => Number(b[3]) - Number(a[3]))).toEqual(
        sale.cadaUno.map(pesos => ['Tardes', 'FIXED_AMOUNT', true, pesos]),
      )
    })
  })
})
