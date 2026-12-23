/**
 * 🔴 DINERO, contra PostgreSQL real — hz:cf2c4372:D4, Task 10: las apps ya instaladas separan, cobran y agregan contra el SERVIDOR nuevo,
 * cada una por su camino. La TPV no manda llave; el POS de ANDROID 2.22 la genera al encolar.
 *
 * Una aplicación, importes por producto (founder, 21-dic-2026, «T-S»): docs/superpowers/specs/2026-12-20-separar-cuenta-un-solo-camino-design.md
 *
 * La mesa es la Mesa 4 de `mesaSeparada` ($247.50): separada, «Mesa 4» queda en $118.80 y «Mesa 4 - 2» en $128.70.
 */
import { randomUUID } from 'crypto'
import type { Request, Response } from 'express'
import prisma from '@/utils/prismaClient'
import { splitOrder as separarEnElPos } from '@/controllers/mobile/order.mobile.controller'
import { splitOrder } from '@/controllers/tpv/order-table.tpv.controller'
import { addItemsToOrder } from '@/controllers/tpv/order.tpv.controller'
import { processIntents, type SyncIntentInput } from '@/services/mobile/sync.mobile.service'
import { getOrder } from '@/services/tpv/order.tpv.service'
import { recordOrderPayment } from '@/services/tpv/payment.tpv.service'
import { borrarLasMesas, dinero, linea, mesa4 } from '@tests/__helpers__/mesaSeparada'

jest.mock('@/communication/sockets', () => ({ __esModule: true, default: { getBroadcastingService: jest.fn(() => null) } }))
jest.mock('@/communication/sockets/managers/socketManager', () => {
  const sm = { getServer: jest.fn(), getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn() }
  return { __esModule: true, default: sm, socketManager: sm }
})
jest.mock('@/services/alerts/opsAlert.service', () => ({ sendOpsAlert: jest.fn() }))
jest.mock('@/services/wallet/notifyPassUpdated.service', () => ({ notifyCustomerPassUpdated: jest.fn() }))

jest.setTimeout(180_000)
afterAll(borrarLasMesas) // las cuentas cobradas se quedan como evidencia

type Mesa = Awaited<ReturnType<typeof mesa>>

/** La Mesa 4 en un negocio de prueba (TRIAL: sin candados de plan). */
async function mesa() {
  const m = await mesa4()
  await prisma.venue.update({ where: { id: m.venueId }, data: { status: 'TRIAL' } })
  return m
}

type Ruta = (req: any, res: Response, next: (e?: any) => void) => Promise<unknown>

/** Una petición por su controlador, como llega de la app. La TPV contesta el error ella misma; el POS lo pasa a `next`. */
async function pedir(handler: Ruta, m: Mesa, orderId: string, body: Record<string, unknown>) {
  let respuesta: { status: number; json?: any } = { status: 200 }
  const res = {
    status(status: number) {
      respuesta.status = status
      return this
    },
    json(json: unknown) {
      respuesta = { ...respuesta, json }
    },
  }
  const req = { params: { venueId: m.venueId, orderId }, body, authContext: { userId: m.staffId } }
  await handler(req as unknown as Request, res as unknown as Response, e => {
    respuesta = { status: e.statusCode, json: { code: e.code, message: e.message } }
  })
  return respuesta
}
/** Una petición de la terminal que sale bien. Devuelve el `data` de la respuesta. */
async function comoLaTpv(handler: Ruta, m: Mesa, orderId: string, body: Record<string, unknown>) {
  const respuesta = await pedir(handler, m, orderId, body)
  expect(respuesta).toMatchObject({ status: 200, json: { success: true } })
  return respuesta.json.data
}
/** La TPV instalada separa Refresco y Pozole: no manda `newLocalOrderId`. */
const separarEnLaTpv = async (m: Mesa): Promise<string> =>
  (await comoLaTpv(splitOrder, m, m.orderId, { itemIds: [m.refresco, m.pozole] })).created.id

const cobrar = (m: Mesa, orderId: string, amount: number, splitType: 'FULLPAYMENT' | 'PERPRODUCT', paidProductsId: string[] = []) =>
  recordOrderPayment(
    m.venueId,
    orderId,
    {
      venueId: m.venueId,
      amount,
      tip: 0,
      status: 'COMPLETED',
      method: 'CASH',
      source: 'TPV',
      splitType,
      tpvId: 'tpv-vieja',
      staffId: m.staffId,
      paidProductsId,
      currency: 'MXN',
      isInternational: false,
    },
    m.staffId,
  )

/** Lo que la terminal ENSEÑA al abrir la cuenta: sus filas, su tarjeta y lo que falta. */
async function alAbrir(m: Mesa, orderId: string) {
  const c = (await getOrder(m.venueId, orderId)) as any
  return {
    descuentos: c.orderDiscounts.map((d: any) => [d.name, Number(d.amount)]),
    cargos: c.serviceCharges.map((s: any) => [s.name, Number(s.amount)]),
    tarjeta: c.tarjeta.renglones.map((r: any) => [r.tipo, r.importe]),
    total: c.tarjeta.total,
    falta: c.amount_left,
    pagados: c.paidItemIds,
  }
}
const SERVICIO = 'Servicio 10 % desde 6 personas'
const enPantalla = (subtotal: number, descuento: number, servicio: number, total: number) => ({
  descuentos: [['Cupón 10 %', descuento]],
  cargos: [[SERVICIO, servicio]],
  tarjeta: [
    ['SUBTOTAL', subtotal],
    ['DESCUENTO', -descuento],
    ['CARGO', servicio],
  ],
  total,
  falta: total,
  pagados: [],
})

/** Lo guardado de cada cuenta del negocio: cabecera, renglones, filas de descuento y de servicio. */
async function guardado(m: Mesa) {
  const cuentas = await prisma.order.findMany({
    where: { venueId: m.venueId },
    include: { items: { orderBy: { createdAt: 'asc' } }, orderDiscounts: true, serviceCharges: true },
    orderBy: { createdAt: 'asc' },
    take: 10,
  })
  return cuentas.map(c => ({
    id: c.id,
    cabecera: [c.subtotal, c.discountAmount, c.serviceChargeAmount, c.total, c.paidAmount, c.remainingBalance].map(Number),
    pago: c.paymentStatus,
    renglones: c.items.map(i => i.productName),
    descuentos: c.orderDiscounts.map(d => Number(d.amount)),
    servicios: c.serviceCharges.map(s => Number(s.amount)),
  }))
}
const cobros = async (m: Mesa) =>
  (await prisma.payment.findMany({ where: { venueId: m.venueId }, orderBy: { createdAt: 'asc' }, take: 10 })).map(p => [
    p.orderId,
    Number(p.amount),
    p.status,
  ])
const usos = async (m: Mesa) => {
  const cupon = await prisma.couponCode.findFirstOrThrow({
    where: { discount: { venueId: m.venueId } },
    select: { currentUses: true, discount: { select: { currentUses: true } } },
  })
  return { cupon: cupon.currentUses, descuento: cupon.discount.currentUses }
}

describe('Las apps ya instaladas con «Separar cuenta»', () => {
  it('la TPV sin llave separa como hoy, y al abrir y cobrar «Mesa 4 - 2» enseña $128.70 con −$13 y +$11.70', async () => {
    const m = await mesa()
    const nueva = await separarEnLaTpv(m)

    expect(await alAbrir(m, nueva)).toEqual(enPantalla(130, 13, 11.7, 128.7))
    expect(await alAbrir(m, m.orderId)).toEqual(enPantalla(120, 12, 10.8, 118.8))
    expect(await usos(m)).toEqual({ cupon: 49, descuento: 10 })

    await cobrar(m, nueva, 12_870, 'FULLPAYMENT')

    expect(await cobros(m)).toEqual([[nueva, 128.7, 'COMPLETED']])
    expect(await guardado(m)).toEqual([
      {
        id: m.orderId,
        cabecera: [120, 12, 10.8, 118.8, 0, 118.8],
        pago: 'PENDING',
        renglones: ['Tacos'],
        descuentos: [12],
        servicios: [10.8],
      },
      {
        id: nueva,
        cabecera: [130, 13, 11.7, 128.7, 128.7, 0],
        pago: 'PAID',
        renglones: ['Refresco', 'Pozole'],
        descuentos: [13],
        servicios: [11.7],
      },
    ])
    expect(await usos(m)).toEqual({ cupon: 50, descuento: 11 })
  })

  it.each<[string, Ruta]>([
    ['la TPV', splitOrder],
    ['el POS sin recibo', separarEnElPos],
  ])('%s: si uno de los productos elegidos ya se fue a otra cuenta, no se separa ninguno', async (_app, ruta) => {
    const m = await mesa()
    await comoLaTpv(splitOrder, m, m.orderId, { itemIds: [m.refresco] }) // otro mesero lo separa antes
    const antes = await guardado(m)
    expect(antes.map(c => c.cabecera[3])).toEqual([207.9, 39.6])

    expect(await pedir(ruta, m, m.orderId, { itemIds: [m.refresco, m.pozole] })).toMatchObject({
      status: 400,
      json: {
        code: 'SPLIT_ITEM_NOT_IN_SOURCE',
        message: 'Uno de los productos ya no está en esta cuenta. Ábrela otra vez y elige de nuevo.',
      },
    })
    expect(await guardado(m)).toEqual(antes)
  })

  it('ANDROID 2.22 con newLocalOrderId generado en la cola: una separación, los mismos importes', async () => {
    const m = await mesa()
    const llave = randomUUID()
    const intento: SyncIntentInput = {
      id: randomUUID(),
      type: 'SPLIT_ORDER',
      payload: { orderId: m.orderId, itemRefs: [{ id: m.refresco }, { id: m.pozole }], newLocalOrderId: llave },
    }
    const subir = () =>
      processIntents({
        venueId: m.venueId,
        staffId: m.staffId,
        deviceId: 'tableta-1',
        intents: [intento],
        authorizeIntent: () => true,
      })

    const [primera] = await subir()
    expect(primera).toMatchObject({ status: 'ACKED', result: { orderId: m.orderId, newLocalOrderId: llave } })
    expect((await subir())[0]).toEqual(primera) // la respuesta se perdió y la tableta lo manda otra vez

    const nueva = String(primera.result!.createdOrderId)
    expect((await guardado(m)).map(c => [c.id, c.cabecera, c.renglones, c.descuentos, c.servicios])).toEqual([
      [m.orderId, [120, 12, 10.8, 118.8, 0, 118.8], ['Tacos'], [12], [10.8]],
      [nueva, [130, 13, 11.7, 128.7, 0, 128.7], ['Refresco', 'Pozole'], [13], [11.7]],
    ])
    // La llave quedó guardada con su cuenta: es lo que deja encontrarla al efectivo cobrado sin red.
    expect(
      await prisma.separacionDeCuenta.findMany({
        where: { venueId: m.venueId },
        select: { newLocalOrderId: true, newOrderId: true },
        take: 10,
      }),
    ).toEqual([{ newLocalOrderId: llave, newOrderId: nueva }])
    expect(await usos(m)).toEqual({ cupon: 49, descuento: 10 })
  })

  it('PERPRODUCT de la TPV vieja sigue cobrando por artículo', async () => {
    const m = await mesa()
    const asignado = async () =>
      (await prisma.paymentAllocation.findMany({ where: { orderId: m.orderId }, orderBy: { createdAt: 'asc' }, take: 10 })).map(a => [
        a.orderItemId,
        Number(a.amount),
      ])

    // La terminal cobra los Tacos con su parte: 247.50 × 120 / 250 = $118.80. Vale desde la TPV del 17-dic; antes mandaba $120, y el SERVIDOR
    // lo registra igual.
    await cobrar(m, m.orderId, 11_880, 'PERPRODUCT', [m.tacos])

    expect(await asignado()).toEqual([[m.tacos, 120]]) // la asignación es el renglón completo, como hoy
    expect(await alAbrir(m, m.orderId)).toMatchObject({ total: 247.5, falta: 128.7, pagados: [m.tacos] })
    expect((await guardado(m)).map(c => [c.cabecera, c.pago, c.descuentos, c.servicios])).toEqual([
      [[250, 25, 22.5, 247.5, 118.8, 128.7], 'PARTIAL', [25], [22.5]],
    ])

    await cobrar(m, m.orderId, 12_870, 'PERPRODUCT', [m.refresco, m.pozole])

    expect((await asignado()).sort()).toEqual(
      [
        [m.tacos, 120],
        [m.refresco, 40],
        [m.pozole, 90],
      ].sort(),
    )
    expect(await cobros(m)).toEqual([
      [m.orderId, 118.8, 'COMPLETED'],
      [m.orderId, 128.7, 'COMPLETED'],
    ])
    expect((await guardado(m)).map(c => [c.cabecera, c.pago])).toEqual([[[250, 25, 22.5, 247.5, 247.5, 0], 'PAID']])
  })

  it('agregar un producto a una cuenta ya separada desde la TPV vieja: la cuenta enseña su −10 % y su servicio', async () => {
    const m = await mesa()
    const nueva = await separarEnLaTpv(m)
    const { version } = await dinero(nueva)

    await comoLaTpv(addItemsToOrder, m, nueva, { items: [linea('Cerveza', 100)], version })

    expect(await alAbrir(m, nueva)).toEqual(enPantalla(230, 23, 20.7, 227.7))
    expect(await alAbrir(m, m.orderId)).toEqual(enPantalla(120, 12, 10.8, 118.8))
    expect((await guardado(m)).map(c => [c.cabecera, c.renglones, c.descuentos, c.servicios])).toEqual([
      [[120, 12, 10.8, 118.8, 0, 118.8], ['Tacos'], [12], [10.8]],
      [[230, 23, 20.7, 227.7, 0, 227.7], ['Refresco', 'Pozole', 'Cerveza'], [23], [20.7]],
    ])
  })
})
