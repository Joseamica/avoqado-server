/**
 * 🔴 DINERO, contra PostgreSQL real — hz:cf2c4372:D4, Task 7: el camino de regreso de «Separar cuenta».
 *
 * Una aplicación, importes por producto (founder, 21-dic-2026, «T-S»): docs/superpowers/specs/2026-12-20-separar-cuenta-un-solo-camino-design.md
 *
 * - «Deshacer separación» (`deshacerSeparacion: true`): la pareja exacta, una vez y sólo si nada cambió. Vuelve la cuenta de antes, tal cual.
 * - «Juntar cuentas» (sin el campo): las partes de una aplicación se funden en una. Lo que ya estaba al separar conserva sus centavos; lo
 *   agregado después se reparte como en una cuenta sin separar.
 *
 * La mesa es la Mesa 4 de `mesaSeparada`: $247.50 sin separar; separada, «Mesa 4» $118.80 y «Mesa 4 - 2» $128.70.
 */
import { randomUUID } from 'crypto'
import { Prisma } from '@prisma/client'
import type { Request, Response } from 'express'
import prisma from '@/utils/prismaClient'
import { cancelOrder as cancelarEnElPos, mergeOrders as unirEnElPos } from '@/controllers/mobile/order.mobile.controller'
import { cancelOrder as cancelarEnLaTpv, mergeOrders as unirEnLaTpv } from '@/controllers/tpv/order-table.tpv.controller'
import { syncIntents } from '@/controllers/mobile/sync.mobile.controller'
import { firmarAutorTpv } from '@/security'
import { createManualPayment } from '@/services/dashboard/manualPayment.service'
import { cancelarCuentaSinCobrar, settleOrder } from '@/services/dashboard/order.dashboard.service'
import { compOrderItem } from '@/services/mobile/comp-item.mobile.service'
import { previaDelCanjeEnCuenta, redeemPointsToOrder } from '@/services/mobile/loyalty.mobile.service'
import {
  applyOrderDiscount,
  cancelOrderInTransaction,
  mergeOrders,
  payCashOrder,
  splitOrderItems,
} from '@/services/mobile/order.mobile.service'
import { processIntents } from '@/services/mobile/sync.mobile.service'
import { removePromotionFromOrder } from '@/services/promotions/promotion.service'
import { apartadosDeCupones } from '@/services/shared/aplicacionDelDescuento'
import { nuevoRepartoDeCuenta } from '@/services/shared/repartoDescuento'
import { sePuedeQuitarElCliente } from '@/services/shared/ligaDeClienteEnVenta'
import { applyCouponCode } from '@/services/tpv/discount.tpv.service'
import { voidItems } from '@/services/tpv/order.tpv.service'
import * as activityLog from '@/services/dashboard/activity-log.service'
import * as candado from '@/services/shared/tableOrderLock'
import type { TxConReintento } from '@/utils/serializableRetry'
import {
  borrarLasMesas,
  cambiarCantidad,
  cerveza,
  combo,
  delCatalogo,
  dinero,
  mesa4,
  mesaConIvaAparte,
  mitadDelPozole,
  parteDeCargo,
  parteDeDescuento,
  quitarLoPuesto,
  recalcular,
  renglon,
  separarRefrescoYPozole,
  tercera,
} from '@tests/__helpers__/mesaSeparada'

jest.mock('@/communication/sockets', () => ({ __esModule: true, default: { getBroadcastingService: jest.fn(() => null) } }))
jest.mock('@/communication/sockets/managers/socketManager', () => {
  const sm = { getServer: jest.fn(), getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn() }
  return { __esModule: true, default: sm, socketManager: sm }
})
jest.mock('@/communication/sockets/terminal-registry', () => ({
  normalizeTerminalId: (id: string) => jest.requireActual('@/utils/terminalSerial').terminalIdentityKey(id),
  terminalRegistry: { getTerminal: jest.fn(), getAllTerminalIds: jest.fn(() => []) },
}))
jest.mock('@/services/alerts/opsAlert.service', () => ({ sendOpsAlert: jest.fn() }))
jest.mock('@/services/wallet/notifyPassUpdated.service', () => ({ notifyCustomerPassUpdated: jest.fn() }))

jest.setTimeout(180_000)
afterAll(borrarLasMesas)

type Mesa = { venueId: string; staffId: string; tableId: string; orderId: string }
const DESHACER = { porCuenta: true, deshacerSeparacion: true as const }
const DISTINTOS = 'Las dos cuentas tienen descuentos o cargos distintos: quita uno o cóbralas por separado.'
const CAMBIO = {
  statusCode: 409,
  code: 'SEPARACION_CAMBIO',
  message: 'La cuenta cambió después de separar. Para unirlas usa «Fusionar cuentas»: se quedan los importes de ahora.',
}

const deshacer = (m: Mesa, nueva: string, original = m.orderId) => mergeOrders(m.venueId, original, nueva, m.staffId, DESHACER)
const juntar = (m: Mesa, destino: string, origen: string) => mergeOrders(m.venueId, destino, origen, m.staffId)
const separar = async (m: Mesa, orderId: string, itemIds: string[]) =>
  (await splitOrderItems(m.venueId, orderId, itemIds, m.staffId, { newLocalOrderId: `llave-${randomUUID()}` })).created.id
const total = async (orderId: string) => Number((await dinero(orderId)).total)
type Mapas = { renglones: Record<string, number>; guardadoPorRenglon?: Record<string, number>; tope?: number }
const mapasDe = (fila: { reparto: unknown }) => fila.reparto as Mapas

/** Todo lo de dinero de una cuenta: cabecera (sin la versión), renglones, descuentos, cargos, combos y canjes. */
async function foto(orderId: string) {
  const cabecera = await prisma.order.findUniqueOrThrow({
    where: { id: orderId },
    select: {
      subtotal: true,
      discountAmount: true,
      serviceChargeAmount: true,
      taxAmount: true,
      total: true,
      remainingBalance: true,
      status: true,
    },
  })
  const de = { where: { orderId }, orderBy: { id: 'asc' as const }, take: 50 }
  return JSON.parse(
    JSON.stringify({
      cabecera,
      renglones: (await prisma.orderItem.findMany(de)).map(r => ({ ...r, updatedAt: null })),
      descuentos: await prisma.orderDiscount.findMany(de),
      cargos: await prisma.orderServiceCharge.findMany(de),
      combos: await prisma.orderPromotion.findMany(de),
      canjes: await prisma.couponRedemption.findMany(de),
    }),
  )
}
const filasQueQuedan = async (orderId: string) => ({
  descuentos: await prisma.orderDiscount.count({ where: { orderId } }),
  cargos: await prisma.orderServiceCharge.count({ where: { orderId } }),
  renglones: await prisma.orderItem.count({ where: { orderId } }),
  combos: await prisma.orderPromotion.count({ where: { orderId } }),
})
const NADA = { descuentos: 0, cargos: 0, renglones: 0, combos: 0 }

/** Un cupón de `pesos` de toda la cuenta, como lo pone la terminal. */
async function cuponFijo(m: Mesa, orderId: string, pesos: number) {
  const code = `FIJO-${randomUUID()}`.toUpperCase()
  await prisma.discount.create({
    data: {
      venueId: m.venueId,
      name: 'Cupón fijo',
      type: 'FIXED_AMOUNT',
      value: pesos,
      scope: 'ORDER',
      couponCodes: { create: { code } },
    },
  })
  expect(await applyCouponCode(m.venueId, orderId, code, undefined)).toMatchObject({ success: true, amount: pesos })
}
const anular = async (m: Mesa, orderId: string, itemId: string) =>
  voidItems(m.venueId, orderId, {
    itemIds: [itemId],
    reason: 'Se equivocó',
    staffId: m.staffId,
    expectedVersion: (await dinero(orderId)).version,
  })

/** La ruta real (POS o TPV), con o sin la llave del toque. */
async function post(ruta: typeof unirEnElPos | typeof unirEnLaTpv, m: Mesa, destino: string, body: Record<string, unknown>) {
  let status = 200
  let cuerpo: any
  const res: any = { status: (c: number) => ((status = c), res), json: (b: unknown) => ((cuerpo = b), res) }
  const req = { params: { venueId: m.venueId, orderId: destino }, body, authContext: { userId: m.staffId } }
  let error: any
  await ruta(req as unknown as Request, res as Response, (e: unknown) => {
    error = e
  })
  return error ? { status: error.statusCode, body: { code: error.code, message: error.message } } : { status, body: cuerpo }
}
const llaveDelToque = () => ({ version: 1, id: randomUUID(), deviceId: randomUUID() })

describe('«Deshacer separación»: la pareja exacta, una vez', () => {
  it('deshacer justo después: vuelve el 10 % y el servicio %, $247.50, una cuenta, cupón 49/50 con 1 apartado', async () => {
    const m = await mesa4()
    const antes = await foto(m.orderId)
    const nueva = await separarRefrescoYPozole(m)
    const { version } = await dinero(m.orderId)
    const audit = jest.spyOn(activityLog, 'logAction')

    const r = await deshacer(m, nueva)

    // La cuenta de antes, fila por fila: el 10 % vivo (sin aplicación ni centavos guardados), el servicio % y el uso como estaban.
    expect(await foto(m.orderId)).toEqual(antes)
    expect(r.target).toMatchObject({ id: m.orderId, total: 247.5, version: version + 1 })
    expect(await prisma.order.findUniqueOrThrow({ where: { id: nueva } })).toMatchObject({
      status: 'CANCELLED',
      mergedIntoOrderId: m.orderId,
    })
    expect(await filasQueQuedan(nueva)).toEqual(NADA)
    expect(await prisma.order.count({ where: { venueId: m.venueId, tableId: m.tableId, status: { not: 'CANCELLED' } } })).toBe(1)
    expect((await prisma.table.findUniqueOrThrow({ where: { id: m.tableId } })).currentOrderId).toBe(m.orderId)
    const cupon = await prisma.couponCode.findFirstOrThrow({ where: { discount: { venueId: m.venueId } } })
    expect([cupon.currentUses, cupon.maxUses]).toEqual([49, 50])
    expect(await apartadosDeCupones(prisma, m.venueId, { couponCodeId: cupon.id })).toBe(1)
    const separacion = await prisma.separacionDeCuenta.findUniqueOrThrow({ where: { newOrderId: nueva } })
    expect(separacion.deshechaAt).not.toBeNull()
    // 7-h: la bitácora de siempre dice que fue un «deshacer» y cuál.
    expect(audit.mock.calls.map(([a]) => a).find(a => a.action === 'ORDERS_MERGED' && a.entityId === m.orderId)?.data).toMatchObject({
      sourceOrderId: nueva,
      deshacerSeparacion: true,
      separacionId: separacion.id,
    })
    audit.mockRestore()

    // Y sigue siendo la cuenta de siempre: lo que llega después lleva su 10 % y su servicio.
    await cerveza(m.venueId, m.orderId)
    expect(await total(m.orderId)).toBe(346.5)
  })

  it('el canje que esta separación ligó vuelve a quedar como estaba; el que ya tenía su aplicación, se queda (7-e)', async () => {
    const m = await mesa4()
    const cupon = await prisma.couponCode.findFirstOrThrow({ where: { discount: { venueId: m.venueId } } })
    await prisma.couponRedemption.create({ data: { couponCodeId: cupon.id, orderId: m.orderId, amountSaved: 25 } })
    const antes = await foto(m.orderId)
    const canje = () => prisma.couponRedemption.findUniqueOrThrow({ where: { orderId: m.orderId } })

    const primera = await separarRefrescoYPozole(m)
    const ligado = (await canje()).aplicacionId
    expect(ligado).not.toBeNull()
    const segunda = await separar(m, primera, [m.pozole])
    await deshacer(m, segunda, primera)
    expect((await canje()).aplicacionId).toBe(ligado)
    await deshacer(m, primera)
    expect(await foto(m.orderId)).toEqual(antes)
  })

  it('con IVA aparte vuelve el IVA de antes, sin tocar un centavo', async () => {
    const m = await mesaConIvaAparte()
    const antes = await foto(m.orderId)
    await deshacer(m, await separar(m, m.orderId, [m.pozole]))
    expect(await foto(m.orderId)).toEqual(antes)
    expect(Number((await dinero(m.orderId)).taxAmount)).toBe(34.65)
  })

  it('un servicio automático que un gerente quitó antes de separar no reaparece al deshacer (7-b)', async () => {
    const m = await mesa4()
    await prisma.orderServiceCharge.deleteMany({ where: { orderId: m.orderId } })
    await recalcular(m.orderId)
    const antes = await foto(m.orderId)
    await deshacer(m, await separarRefrescoYPozole(m))
    expect(await foto(m.orderId)).toEqual(antes)
  })

  it('deshacer con el mismo recibo dos veces devuelve la misma respuesta', async () => {
    const m = await mesa4()
    const nueva = await separarRefrescoYPozole(m)
    const body = { sourceOrderId: nueva, porCuenta: true, deshacerSeparacion: true, httpOperation: llaveDelToque() }
    const primera = await post(unirEnElPos, m, m.orderId, body)
    expect(primera).toMatchObject({ status: 200, body: { data: { target: { total: 247.5 } }, httpOperation: { outcome: 'APPLIED' } } })
    const despues = await foto(m.orderId)
    expect(await post(unirEnElPos, m, m.orderId, body)).toEqual(primera)
    expect(await foto(m.orderId)).toEqual(despues)
    // La misma llave para «juntar» es otra petición: el recibo no la confunde con el deshacer.
    expect((await post(unirEnElPos, m, m.orderId, { ...body, deshacerSeparacion: undefined })).status).toBe(409)
  })

  it('deshacer otra vez sin recibo (TPV) contesta 409 SEPARACION_YA_DESHECHA', async () => {
    const m = await mesa4()
    const nueva = await separarRefrescoYPozole(m)
    const body = {
      sourceOrderId: nueva,
      deshacerSeparacion: true,
      esperado: { destino: { tableId: m.tableId }, origenes: [{ orderId: nueva, tableId: m.tableId }] },
    }
    expect(await post(unirEnLaTpv, m, m.orderId, body)).toMatchObject({ status: 200, body: { data: { target: { total: 247.5 } } } })
    // 7-a: la pareja se contesta antes que «esa cuenta cambió de lugar» o «esta cuenta está cancelada».
    expect(await post(unirEnLaTpv, m, m.orderId, body)).toMatchObject({
      status: 409,
      body: { code: 'SEPARACION_YA_DESHECHA', message: 'Esta separación ya se deshizo.' },
    })
    expect(await total(m.orderId)).toBe(247.5)
  })

  it('deshacer «Mesa 4 - 2» contra otra cuenta de la mesa contesta 409 SEPARACION_NO_ES_ESTA_PAREJA', async () => {
    const m = await mesa4()
    const nueva = await separarRefrescoYPozole(m)
    const otra = await tercera(m, 100)
    const NO_ES = {
      statusCode: 409,
      code: 'SEPARACION_NO_ES_ESTA_PAREJA',
      message: 'Estas dos cuentas no salieron de la misma separación.',
    }
    await expect(deshacer(m, nueva, otra.id)).rejects.toMatchObject(NO_ES)
    await expect(deshacer(m, otra.id)).rejects.toMatchObject(NO_ES)
    expect(await total(nueva)).toBe(128.7)
    expect(await total(otra.id)).toBe(100)
  })

  it('deshacer la primera separación cuando la nueva se volvió a separar contesta 409 SEPARACION_CAMBIO', async () => {
    const m = await mesa4()
    const antes = await foto(m.orderId)
    const nueva = await separarRefrescoYPozole(m)
    const segunda = await separar(m, nueva, [m.pozole])
    await expect(deshacer(m, nueva)).rejects.toMatchObject(CAMBIO)
    // En orden inverso, sí: cada una regresa exactamente a lo de antes.
    await deshacer(m, segunda, nueva)
    expect(await total(nueva)).toBe(128.7)
    await deshacer(m, nueva)
    expect(await foto(m.orderId)).toEqual(antes)
  })

  it('deshacer tras agregar un producto o borrar el descuento en el catálogo contesta 409 y no borra nada', async () => {
    const cambios: Record<string, (m: Mesa, nueva: string) => Promise<unknown>> = {
      'un producto en la nueva': (m, nueva) => cerveza(m.venueId, nueva),
      'un producto en la original': m => cerveza(m.venueId, m.orderId),
      'el descuento borrado del catálogo': m => prisma.discount.deleteMany({ where: { venueId: m.venueId } }),
      'los comensales': (_m, nueva) => prisma.order.update({ where: { id: nueva }, data: { covers: 3 } }),
    }
    for (const [caso, cambiar] of Object.entries(cambios)) {
      const m = await mesa4()
      const nueva = await separarRefrescoYPozole(m)
      await cambiar(m, nueva)
      const antes = [await foto(m.orderId), await foto(nueva)]
      await expect(deshacer(m, nueva)).rejects.toMatchObject(CAMBIO)
      expect({ caso, fotos: [await foto(m.orderId), await foto(nueva)] }).toEqual({ caso, fotos: antes })
      expect((await prisma.separacionDeCuenta.findUniqueOrThrow({ where: { newOrderId: nueva } })).deshechaAt).toBeNull()
    }
  })

  it.each<[que: string, ponerYQuitar: (m: Awaited<ReturnType<typeof mesa4>>, nueva: string) => Promise<unknown>]>([
    [
      'un 50 % sólo al Pozole',
      async (m, nueva) => {
        const { productId } = await prisma.orderItem.findUniqueOrThrow({ where: { id: m.pozole }, select: { productId: true } })
        await mitadDelPozole(m.venueId, nueva, productId!)
        await quitarLoPuesto(m, nueva)
      },
    ],
    [
      'otro Refresco',
      async (m, nueva) => {
        const { productId } = await prisma.orderItem.findUniqueOrThrow({ where: { id: m.refresco }, select: { productId: true } })
        await cambiarCantidad(m.venueId, nueva, productId!, m.refresco, 2)
        await cambiarCantidad(m.venueId, nueva, productId!, m.refresco, 1)
      },
    ],
    [
      '$50 fijos de toda la cuenta',
      async (m, nueva) => {
        await applyOrderDiscount(m.venueId, nueva, { type: 'FIXED_AMOUNT', value: 50, name: '$50', llave: randomUUID() }, m.staffId, true)
        await quitarLoPuesto(m, nueva)
      },
    ],
  ])('poner y quitar %s en «Mesa 4 - 2» y luego deshacer: la cuenta de antes, $247.50', async (_que, ponerYQuitar) => {
    const m = await mesa4()
    await delCatalogo(m.venueId, m.refresco, 'Refresco', 40)
    await delCatalogo(m.venueId, m.pozole, 'Pozole', 90)
    const antes = await foto(m.orderId)
    const nueva = await separarRefrescoYPozole(m)
    await ponerYQuitar(m, nueva)
    await deshacer(m, nueva)
    expect(await foto(m.orderId)).toEqual(antes)
    expect(await total(m.orderId)).toBe(247.5)
  })

  it.each([
    ['0 %', 0],
    ['16 %', 19.25],
  ])('IVA aparte de %s: el Pozole pasa de 1 a 2 y regresa a 1, y «Deshacer» deja la cuenta de antes', async (_tasa, iva) => {
    const m = await mesaConIvaAparte(iva)
    const productId = await delCatalogo(m.venueId, m.pozole, 'Pozole', 120.3)
    const antes = await foto(m.orderId)
    const nueva = await separar(m, m.orderId, [m.pozole])
    await cambiarCantidad(m.venueId, nueva, productId, m.pozole, 2)
    await cambiarCantidad(m.venueId, nueva, productId, m.pozole, 1)
    await deshacer(m, nueva)
    expect(await foto(m.orderId)).toEqual(antes)
  })

  it('juntar esa misma pareja con un pago en una sigue diciendo lo de siempre', async () => {
    const m = await mesa4()
    const nueva = await separarRefrescoYPozole(m)
    await abonar(m, nueva)
    await expect(juntar(m, m.orderId, nueva)).rejects.toMatchObject({
      statusCode: 400,
      message: 'La cuenta origen ya tiene pagos; no se puede fusionar. Cobra lo que falte de cada una por separado.',
    })
  })

  const abonar = (m: Mesa, orderId: string) =>
    payCashOrder(m.venueId, orderId, { amount: 5000, tip: 0, staffId: m.staffId, idempotencyKey: randomUUID() })
  const CON_ABONO = 'Una de las dos cuentas ya tiene pagos: cobra lo que falte de cada una por separado.'
  const yaNo = (que: string) => `La otra cuenta ya se ${que}: esta separación ya no se puede deshacer.`
  const enSuMesa = (m: Mesa, nueva: string) => ({
    destino: { tableId: m.tableId },
    origenes: [{ orderId: nueva, tableId: m.tableId }],
  })
  const cobrar = async (m: Mesa, orderId: string) =>
    payCashOrder(m.venueId, orderId, {
      amount: Math.round((await total(orderId)) * 100),
      tip: 0,
      staffId: m.staffId,
      idempotencyKey: randomUUID(),
    })

  // Nadie la movió de mesa: decía «Esa cuenta cambió de lugar; vuelve a elegirla.» (o «La cuenta destino ya está cerrada»).
  it.each<[string, (m: Mesa, nueva: string) => Promise<unknown>, message: string]>([
    ['cobraron la original', m => cobrar(m, m.orderId), yaNo('cobró')],
    ['abonaron a la original', m => abonar(m, m.orderId), CON_ABONO],
    ['abonaron a la nueva', (m, nueva) => abonar(m, nueva), CON_ABONO],
    [
      'abonaron a la original y su cabecera todavía no lo dice',
      async m => {
        await abonar(m, m.orderId)
        await prisma.order.update({ where: { id: m.orderId }, data: { paymentStatus: 'PENDING', paidAmount: 0 } })
      },
      CON_ABONO,
    ],
    ['cobraron la nueva', (m, nueva) => cobrar(m, nueva), yaNo('cobró')],
    ['cancelaron la original', m => prisma.order.update({ where: { id: m.orderId }, data: { status: 'CANCELLED' } }), yaNo('cerró')],
    ['juntaron la original con otra', async m => juntar(m, (await tercera(m, 100)).id, m.orderId), yaNo('cerró')],
  ])('si ya %s, deshacer dice eso por todas las puertas, una vez, y no mueve nada', async (_que, cerrar, message) => {
    const m = await mesa4({ conCupon: false }) // con cupón, la original no se junta con otra
    await prisma.venue.update({ where: { id: m.venueId }, data: { status: 'TRIAL' } }) // la cola, sin candados de plan
    const nueva = await separarRefrescoYPozole(m)
    await cerrar(m, nueva)
    const antes = [await foto(m.orderId), await foto(nueva)]
    const code = 'SEPARACION_COBRADA'
    const rechazo = { status: 409, body: { code, message } }
    const body = { sourceOrderId: nueva, porCuenta: true, deshacerSeparacion: true }
    const esperado = enSuMesa(m, nueva)

    for (const donde of [{}, { esperado }]) {
      expect(await post(unirEnLaTpv, m, m.orderId, { ...body, ...donde })).toMatchObject(rechazo)
      expect(await post(unirEnElPos, m, m.orderId, { ...body, ...donde })).toMatchObject(rechazo)
      const intent = {
        id: randomUUID(),
        type: 'MERGE_ORDERS' as const,
        payload: { orderId: m.orderId, sourceOrderId: nueva, porCuenta: true, deshacerSeparacion: true, ...donde },
      }
      const subir = async () =>
        (
          await processIntents({
            venueId: m.venueId,
            staffId: m.staffId,
            deviceId: 'caja-1',
            intents: [intent],
            authorizeIntent: () => true,
          })
        )[0]
      expect(await subir()).toMatchObject({ status: 'REJECTED', errorCode: code, message })
      expect(await subir()).toMatchObject({ status: 'REJECTED', errorCode: code }) // decidido: no vuelve a la fila
    }
    // Con la llave del toque, el recibo contesta lo mismo aunque la app repita.
    const conRecibo = { ...body, esperado, httpOperation: llaveDelToque() }
    const primera = await post(unirEnElPos, m, m.orderId, conRecibo)
    expect(primera).toMatchObject({ status: 409, body: { code, message, httpOperation: { outcome: 'REJECTED' } } })
    expect(await post(unirEnElPos, m, m.orderId, conRecibo)).toEqual(primera)
    expect([await foto(m.orderId), await foto(nueva)]).toEqual(antes)
  })

  it('si la cobran justo mientras deshacer espera su turno, también dice que ya se cobró', async () => {
    const m = await mesa4()
    const nueva = await separarRefrescoYPozole(m)
    await cobrar(m, m.orderId)
    // El candado encontró la cuenta distinta de como la leyó al empezar.
    jest.spyOn(candado, 'lockTableOrderScope').mockRejectedValueOnce(new candado.OrderTableTopologyChanged())
    const body = { sourceOrderId: nueva, porCuenta: true, deshacerSeparacion: true, esperado: enSuMesa(m, nueva) }
    expect(await post(unirEnElPos, m, m.orderId, body)).toEqual({
      status: 409,
      body: { code: 'SEPARACION_COBRADA', message: yaNo('cobró') },
    })
  })

  it('si de verdad la movieron de mesa, deshacer sigue diciendo que cambió de lugar', async () => {
    const m = await mesa4()
    const nueva = await separarRefrescoYPozole(m)
    const mesa9 = await prisma.table.create({
      data: { venueId: m.venueId, number: '9', capacity: 4, qrCode: randomUUID() },
      select: { id: true },
    })
    await prisma.order.update({ where: { id: m.orderId }, data: { tableId: mesa9.id } })
    const body = { sourceOrderId: nueva, porCuenta: true, deshacerSeparacion: true, esperado: enSuMesa(m, nueva) }
    expect(await post(unirEnElPos, m, m.orderId, body)).toEqual({
      status: 409,
      body: { code: 'ORDER_MOVED', message: 'Esa cuenta cambió de lugar; vuelve a elegirla.' },
    })
  })

  it('deshacer con un combo en la nueva lo regresa a la original', async () => {
    const m = await mesa4()
    const suCombo = await combo(m.venueId, m.orderId, 200)
    const antes = await foto(m.orderId)
    const nueva = await separar(m, m.orderId, [m.pozole, suCombo])
    expect((await filasQueQuedan(nueva)).combos).toBe(1)
    await deshacer(m, nueva)
    expect(await foto(m.orderId)).toEqual(antes)
    expect(await filasQueQuedan(nueva)).toEqual(NADA)
  })

  it('por la cola sin red: deshace; repetirlo con otra llave o tras un cambio es REJECTED con su código, nunca RETRY (7-i, 7-j)', async () => {
    const m = await mesa4()
    await prisma.venue.update({ where: { id: m.venueId }, data: { seatCapExempt: true } }) // «Mesas» es de plan
    const nueva = await separarRefrescoYPozole(m)
    const subir = async (deshacerSeparacion: unknown, origen = nueva) =>
      (
        await processIntents({
          venueId: m.venueId,
          staffId: m.staffId,
          deviceId: 'caja-1',
          intents: [
            {
              id: randomUUID(),
              type: 'MERGE_ORDERS',
              payload: { orderId: m.orderId, sourceOrderId: origen, porCuenta: true, deshacerSeparacion },
            },
          ],
          authorizeIntent: () => true,
        })
      )[0]
    // Un «deshacer» mal formado nunca se vuelve un «juntar».
    expect(await subir('true')).toMatchObject({ status: 'REJECTED', errorCode: 'INVALID_PAYLOAD' })
    expect(await total(nueva)).toBe(128.7)
    expect(await subir(true)).toMatchObject({ status: 'ACKED', result: { orderId: m.orderId, mergedFromOrderId: nueva } })
    expect(await total(m.orderId)).toBe(247.5)
    expect(await subir(true)).toMatchObject({ status: 'REJECTED', errorCode: 'SEPARACION_YA_DESHECHA' })
    const otra = await separarRefrescoYPozole(m as Awaited<ReturnType<typeof mesa4>>)
    await cerveza(m.venueId, otra)
    expect(await subir(true, otra)).toMatchObject({ status: 'REJECTED', errorCode: 'SEPARACION_CAMBIO', message: CAMBIO.message })
    expect(await subir(true, (await tercera(m, 10)).id)).toMatchObject({ status: 'REJECTED', errorCode: 'SEPARACION_NO_ES_ESTA_PAREJA' })
  })
})

describe('La cajera tiene abierta «Mesa 4 - 2» y otra tablet ya la deshizo', () => {
  it.each<[que: string, code: string, tocar: (m: Mesa, cuenta: string) => Promise<unknown>]>([
    [
      'cobrar en efectivo',
      'ORDER_CANCELLED_NO_NEW_CHARGE',
      (m, cuenta) => payCashOrder(m.venueId, cuenta, { amount: 12_870, tip: 0, staffId: m.staffId, idempotencyKey: randomUUID() }),
    ],
    ['mandar una ronda', 'ORDER_CANCELLED_NO_EDIT', (m, cuenta) => cerveza(m.venueId, cuenta)],
    ['poner un cupón', 'ORDER_CANCELLED_NO_EDIT', (m, cuenta) => applyCouponCode(m.venueId, cuenta, 'DIEZ', undefined)],
  ])('%s le dice dónde seguir, no que abra otra; en una cancelada o borrada, lo de siempre', async (_que, code, tocar) => {
    const m = await mesa4()
    const nueva = await separarRefrescoYPozole(m)
    await deshacer(m, nueva)
    const message = 'Esta cuenta ya se juntó con otra. Búscala en el plano de mesas y sigue ahí.'
    await expect(tocar(m, nueva)).rejects.toMatchObject({ statusCode: 400, code, message })

    for (const status of ['CANCELLED', 'DELETED'] as const) {
      const { id } = await tercera(m, 100)
      await prisma.order.update({ where: { id }, data: { status } })
      await expect(tocar(m, id)).rejects.toMatchObject({ statusCode: 400, code, message: 'Esta cuenta está cancelada, abre una nueva.' })
    }
  })
})

describe('Ninguna puerta dice «cancelada» de una cuenta que se juntó', () => {
  const YA_SE_JUNTO = 'Esta cuenta ya se juntó con otra. Búscala en el plano de mesas y sigue ahí.'
  /** Lo que lee la persona: el motivo si no se pudo, o «listo». */
  const queDice = (intento: Promise<unknown>): Promise<string> =>
    intento.then(
      r => (r as { error?: string; reason?: string } | null)?.error ?? (r as { reason?: string } | null)?.reason ?? 'listo',
      e => (e as Error).message,
    )
  async function lasDos() {
    const m = await mesa4()
    await prisma.venue.update({ where: { id: m.venueId }, data: { status: 'TRIAL' } }) // la cola, sin candados de plan
    const juntada = await separarRefrescoYPozole(m)
    await deshacer(m, juntada)
    const { id: cancelada } = await tercera(m, 100)
    // La del panel no es de mesa: las de mesa se cancelan en el POS.
    await prisma.order.updateMany({ where: { id: { in: [juntada, cancelada] } }, data: { tableId: null } })
    await prisma.order.update({ where: { id: cancelada }, data: { status: 'CANCELLED' } })
    return { m, juntada, cancelada }
  }
  /** Lo que contesta un controlador, por `res` o por `next`. */
  const porHttp = async (
    puerta: (...args: Parameters<typeof cancelarEnElPos>) => Promise<unknown>,
    m: Mesa,
    orderId: string,
    body: object = {},
  ) => {
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn(), setHeader: jest.fn() }
    const req = { params: { venueId: m.venueId, orderId }, body, authContext: { userId: m.staffId } }
    let error: unknown
    await puerta(req as unknown as Request, res as unknown as Response, e => (error = e))
    if (error) throw error
    if (res.status.mock.calls[0][0] !== 200) throw new Error(res.json.mock.calls[0][0].message)
  }
  const porLaCola = async (m: Mesa, orderId: string) => {
    const [ack] = await processIntents({
      venueId: m.venueId,
      staffId: m.staffId,
      deviceId: 'tableta-1',
      intents: [{ id: randomUUID(), type: 'CANCEL_ORDER', payload: { orderId } }],
      authorizeIntent: () => true,
    })
    if (ack.status !== 'ACKED') throw new Error(ack.message)
  }

  it.each<[puerta: string, cancelar: (m: Mesa, orderId: string) => Promise<unknown>, repetida: string]>([
    ['la terminal', (m, id) => porHttp(cancelarEnLaTpv, m, id), 'listo'],
    ['un POS viejo', (m, id) => porHttp(cancelarEnElPos, m, id), 'listo'],
    [
      'un POS viejo que guarda su operación',
      (m, id) => porHttp(cancelarEnElPos, m, id, { httpOperation: { version: 1, id: randomUUID(), deviceId: randomUUID() } }),
      'listo',
    ],
    ['la cola', porLaCola, 'listo'],
    [
      'el panel y el MCP',
      (m, id) => cancelarCuentaSinCobrar(m.venueId, id, 'La abrí por error', m.staffId),
      'Esta cuenta ya estaba cancelada.',
    ],
  ])('🔴 «Cancelar cuenta» desde %s: no contesta «cancelada» de algo que se sigue cobrando en la otra', async (_p, cancelar, repetida) => {
    const { m, juntada, cancelada } = await lasDos()
    expect([await queDice(cancelar(m, juntada)), await queDice(cancelar(m, cancelada))]).toEqual([YA_SE_JUNTO, repetida])
    expect(await total(m.orderId)).toBe(247.5)
  })

  it('lo que cancela el sistema (una cita, la limpieza) no truena porque su cuenta se juntó', async () => {
    const { m, juntada } = await lasDos()
    const r = await prisma.$transaction(tx =>
      cancelOrderInTransaction(tx as TxConReintento, m.venueId, juntada, 'Cita cancelada', m.staffId),
    )
    expect(r.yaEstabaCancelada).toBe(true)
  })

  const SIN_PUNTOS = 'Esta venta está cancelada: no se pueden canjear puntos.'
  it.each<[que: string, hacer: (m: Mesa, orderId: string) => Promise<unknown>, cancelada: string]>([
    ['🔴 liquidarla en el panel', (m, id) => settleOrder(m.venueId, id), 'Esta cuenta está cancelada, abre una nueva.'],
    [
      '🔴 registrarle un pago en el panel',
      (m, id) => createManualPayment(m.venueId, m.staffId, { orderId: id, amount: '10', method: 'CASH', source: 'AVOQADO' } as never),
      'No se puede registrar un pago en una orden cancelada o eliminada',
    ],
    [
      '🔴 ver cuántos puntos se le pueden usar',
      async (m, id) => {
        const { id: clienta } = await prisma.customer.create({ data: { venueId: m.venueId, firstName: 'Clienta' } })
        return previaDelCanjeEnCuenta(m.venueId, clienta, id, 10)
      },
      SIN_PUNTOS,
    ],
    [
      'usarle puntos',
      (m, id) => redeemPointsToOrder(m.venueId, id, m.staffId, 10, m.staffId),
      'Esta cuenta está cancelada, abre una nueva.',
    ],
    [
      '🔴 quitarle el cliente',
      (m, id) => sePuedeQuitarElCliente(prisma, { venueId: m.venueId, orderId: id }),
      'Esta venta está cancelada: ya no se le cambia el cliente.',
    ],
  ])('%s: dice dónde seguir; de una cancelada, lo de siempre', async (_que, hacer, texto) => {
    const { m, juntada, cancelada } = await lasDos()
    expect([await queDice(hacer(m, juntada)), await queDice(hacer(m, cancelada))]).toEqual([YA_SE_JUNTO, texto])
  })
})

describe('«Juntar cuentas»: las partes de una separación se funden con sus centavos', () => {
  it('juntar tras agregar $100 a la nueva da $346.50, lo mismo que sin separar', async () => {
    const m = await mesa4()
    const nueva = await separarRefrescoYPozole(m)
    const id = await cerveza(m.venueId, nueva)
    const r = await juntar(m, m.orderId, nueva)

    expect(r.target.total).toBe(346.5)
    expect(await filasQueQuedan(nueva)).toEqual(NADA)
    const parte = await parteDeDescuento(m.orderId)
    expect(Number(parte.amount)).toBe(35)
    expect(mapasDe(parte).renglones).toEqual({ [m.tacos]: 1200, [m.refresco]: 400, [m.pozole]: 900, [id]: 1000 })
    // Lo agregado sigue sin guardarse: se recalcula solo.
    expect(mapasDe(parte).guardadoPorRenglon).toEqual({ [m.tacos]: 1200, [m.refresco]: 400, [m.pozole]: 900 })
    // La marca del uso no se pierde ni se duplica (7-f).
    const filas = await prisma.orderDiscount.findMany({ where: { orderId: m.orderId }, select: { usoContado: true }, take: 5 })
    expect(filas).toEqual([{ usoContado: true }])
    await cerveza(m.venueId, m.orderId)
    expect(await total(m.orderId)).toBe(445.5)
  })

  it('al revés («Mesa 4» dentro de «Mesa 4 - 2») da lo mismo y la marca del uso viaja', async () => {
    const m = await mesa4()
    const nueva = await separarRefrescoYPozole(m)
    expect((await juntar(m, nueva, m.orderId)).target.total).toBe(247.5)
    const filas = await prisma.orderDiscount.findMany({ where: { orderId: nueva }, select: { usoContado: true, amount: true }, take: 5 })
    expect(filas.map(f => [f.usoContado, Number(f.amount)])).toEqual([[true, 25]])
    expect(await filasQueQuedan(m.orderId)).toEqual(NADA)
  })

  it('juntar conserva el servicio: 10.80 + 11.70 = 22.50 en una fila con 3 renglones', async () => {
    const m = await mesa4()
    const nueva = await separarRefrescoYPozole(m)
    await juntar(m, m.orderId, nueva)
    // 7-l: 6 comensales, y aun así un solo servicio.
    expect(await prisma.orderServiceCharge.count({ where: { orderId: m.orderId } })).toBe(1)
    const cargo = await parteDeCargo(m.orderId)
    expect(Number(cargo.amount)).toBe(22.5)
    expect(cargo.renglones).toEqual({
      [m.tacos]: { cents: 1080, base: 10800 },
      [m.refresco]: { cents: 360, base: 3600 },
      [m.pozole]: { cents: 810, base: 8100 },
    })
    expect(await total(m.orderId)).toBe(247.5)
  })

  it('juntar con IVA aparte vuelve a 3.85 y 34.65', async () => {
    const m = await mesaConIvaAparte()
    const antes = await dinero(m.orderId)
    const nueva = await separar(m, m.orderId, [m.pozole])
    await juntar(m, m.orderId, nueva)
    expect(Number((await parteDeDescuento(m.orderId)).taxReduction)).toBe(3.85)
    const cuenta = await dinero(m.orderId)
    expect(Number(cuenta.taxAmount)).toBe(34.65)
    expect(Number(cuenta.total)).toBe(Number(antes.total))
    // Otra pasada del recálculo no mueve el IVA.
    await recalcular(m.orderId)
    expect(Number((await dinero(m.orderId)).taxAmount)).toBe(34.65)
  })

  it('el tope del catálogo se suma: con 10 % y tope de $30, agregar y juntar, o juntar y agregar, da lo mismo que sin separar', async () => {
    const conTope = {
      type: 'PERCENTAGE' as const,
      name: '10 % hasta $30',
      value: 10,
      amount: 25,
      reparto: nuevoRepartoDeCuenta({ conPromociones: false, tope: 30 }) as unknown as Prisma.InputJsonValue,
    }
    const armar = () => mesa4({ conCupon: false, descuentos: [conTope], total: 247.5 })
    const descuentoYTotal = async (orderId: string) => {
      const cuenta = await dinero(orderId)
      return [Number(cuenta.discountAmount), Number(cuenta.total)]
    }
    const gemela = await armar()
    await cerveza(gemela.venueId, gemela.orderId)
    expect(await descuentoYTotal(gemela.orderId)).toEqual([30, 352]) // 350 − 30 + 32

    const agrega = await armar()
    const conCerveza = await separarRefrescoYPozole(agrega)
    await cerveza(agrega.venueId, conCerveza)
    await juntar(agrega, agrega.orderId, conCerveza)
    expect(await descuentoYTotal(agrega.orderId)).toEqual([30, 352])

    const junta = await armar()
    await juntar(junta, junta.orderId, await separarRefrescoYPozole(junta))
    expect(mapasDe(await parteDeDescuento(junta.orderId)).tope).toBe(30)
    await cerveza(junta.venueId, junta.orderId)
    expect(await descuentoYTotal(junta.orderId)).toEqual([30, 352])
  })

  it('juntar «Mesa 4 - 2» con una tercera cuenta sin descuento pasa la parte tal cual: $128.70 + lo de la tercera', async () => {
    const m = await mesa4()
    const nueva = await separarRefrescoYPozole(m)
    const otra = await tercera(m, 100, { covers: 6 })
    expect((await juntar(m, otra.id, nueva)).target.total).toBe(228.7)
    expect(Number((await parteDeDescuento(otra.id)).amount)).toBe(13)
    expect(Number((await parteDeCargo(otra.id)).amount)).toBe(11.7)
    // 7-l: la tercera es de 6 personas; no se le pone otro servicio.
    expect(await prisma.orderServiceCharge.count({ where: { orderId: otra.id } })).toBe(1)
    expect(await filasQueQuedan(nueva)).toEqual(NADA)
    // «Mesa 4» no se mueve y la aplicación sigue siendo una.
    expect(await total(m.orderId)).toBe(118.8)
    const cupon = await prisma.couponCode.findFirstOrThrow({ where: { discount: { venueId: m.venueId } } })
    expect(await apartadosDeCupones(prisma, m.venueId, { couponCodeId: cupon.id })).toBe(1)
  })

  it('después de juntar con la tercera cuenta, sus productos siguen a su precio también tras un recálculo', async () => {
    const m = await mesa4()
    const nueva = await separarRefrescoYPozole(m)
    const otra = await tercera(m, 100, { cortesia: true })
    await juntar(m, otra.id, nueva)
    await recalcular(otra.id)
    expect(await total(otra.id)).toBe(228.7)
    const { guardadoPorRenglon, renglones } = mapasDe(await parteDeDescuento(otra.id))
    expect([guardadoPorRenglon?.[otra.postre], renglones[otra.postre]]).toEqual([0, 0])
    // También los de cortesía: si se la quitan, vuelve a su precio, sin el % ni el servicio.
    await prisma.orderItem.update({ where: { id: otra.galleta! }, data: { isCortesia: false, total: 30 } })
    await recalcular(otra.id)
    expect(await total(otra.id)).toBe(258.7)
    // Lo que se agrega DESPUÉS sí lleva el % y el servicio: ya es una cuenta con ese descuento.
    await cerveza(m.venueId, otra.id)
    expect(await total(otra.id)).toBe(357.7)
  })

  it('juntar una cuenta sin descuento DENTRO de «Mesa 4 - 2»: sus productos llevan el 10 % y el servicio', async () => {
    const m = await mesa4()
    const nueva = await separarRefrescoYPozole(m)
    const otra = await tercera(m, 100)
    expect((await juntar(m, nueva, otra.id)).target.total).toBe(227.7)
  })

  it('juntar con una tercera cuenta que trae otro descuento rechaza con «Las dos cuentas tienen descuentos o cargos distintos…»', async () => {
    const m = await mesa4()
    const nueva = await separarRefrescoYPozole(m)
    const otra = await tercera(m, 100)
    await prisma.orderDiscount.create({
      data: {
        orderId: otra.id,
        type: 'PERCENTAGE',
        name: '5 %',
        value: 5,
        amount: 5,
        reparto: nuevoRepartoDeCuenta({ conPromociones: false }) as unknown as Prisma.InputJsonValue,
      },
    })
    await recalcular(otra.id)
    const antes = [await foto(otra.id), await foto(nueva)]
    await expect(juntar(m, otra.id, nueva)).rejects.toMatchObject({ statusCode: 400, message: DISTINTOS })
    expect([await foto(otra.id), await foto(nueva)]).toEqual(antes)
  })

  it('dos cuentas separadas, cada una con su cupón FIJO: una parte de cada una no se junta (al cobrar sólo se canjearía uno)', async () => {
    const m = await mesa4({ conCupon: false })
    await cuponFijo(m, m.orderId, 20)
    const nueva = await separarRefrescoYPozole(m)
    const otra = await tercera(m, 100)
    const cafe = await renglon(otra.id, 'Café', 50, 0, 42)
    await recalcular(otra.id)
    await cuponFijo(m, otra.id, 30)
    const suParte = await separar(m, otra.id, [cafe])
    const todas = () => Promise.all([m.orderId, nueva, otra.id, suParte].map(foto))

    const antes = await todas()
    await expect(juntar(m, suParte, nueva)).rejects.toMatchObject({ statusCode: 400, message: DISTINTOS })
    await expect(juntar(m, nueva, suParte)).rejects.toMatchObject({ statusCode: 400, message: DISTINTOS })
    expect(await todas()).toEqual(antes)
  })

  it('una parte de un cupón FIJO en una tercera cuenta: baja lo suyo, no crece con lo agregado y la tercera sigue a su precio', async () => {
    const m = await mesa4({ conCupon: false })
    await cuponFijo(m, m.orderId, 20)
    const nueva = await separarRefrescoYPozole(m)
    expect(await total(nueva)).toBe(131.56) // 130 − 10.40 + 11.96
    const otra = await tercera(m, 100)
    expect((await juntar(m, otra.id, nueva)).target.total).toBe(231.56)
    await cerveza(m.venueId, otra.id) // sus $100 y su 10 % de servicio
    expect(await total(otra.id)).toBe(341.56)
    expect(Number((await dinero(otra.id)).discountAmount)).toBe(10.4)
  })

  it('anular un producto de «Mesa 4 - 2» y juntar da lo mismo que anularlo sin separar: $207.90', async () => {
    const m = await mesa4()
    const nueva = await separarRefrescoYPozole(m)
    await anular(m, nueva, m.refresco)
    expect((await juntar(m, m.orderId, nueva)).target.total).toBe(207.9)
    const gemela = await mesa4()
    await anular(gemela, gemela.orderId, gemela.refresco)
    expect(await total(gemela.orderId)).toBe(207.9)
  })

  // Leer de menos sin avisar dejaría productos del destino sin su 0 guardado: empezarían a llevar el % y el servicio.
  it.each(['productos', 'descuentos', 'cargos'] as const)('una cuenta que pasa de 2,000 %s rechaza y no escribe nada', async que => {
    const m = await mesa4()
    const nueva = await separarRefrescoYPozole(m)
    const { id: orderId } = await tercera(m, 100)
    // Con el Postre (o con la parte de «Mesa 4 - 2») son 2,001.
    const filas = Array.from({ length: 2000 }, () => ({ orderId, name: 'Relleno', type: 'FIXED_AMOUNT' as const, value: 0, amount: 0 }))
    if (que === 'productos')
      await prisma.orderItem.createMany({
        data: filas.map(() => ({ orderId, productName: 'Dulce', quantity: 1, unitPrice: 0, total: 0, taxAmount: 0 })),
      })
    if (que === 'descuentos') await prisma.orderDiscount.createMany({ data: filas })
    if (que === 'cargos') await prisma.orderServiceCharge.createMany({ data: filas })
    const todo = async () => [
      // La fila entera: `version` y `updatedAt` delatan cualquier escritura.
      await prisma.order.findMany({ where: { id: { in: [orderId, nueva] } }, orderBy: { id: 'asc' }, take: 2 }),
      await filasQueQuedan(orderId),
      await foto(nueva),
    ]
    const antes = await todo()
    await expect(juntar(m, orderId, nueva)).rejects.toMatchObject({ statusCode: 400, code: 'CUENTA_DEMASIADO_GRANDE' })
    expect(await todo()).toEqual(antes)
  })

  it('la cortesía de un producto viaja con él; otro descuento puesto después de separar rechaza', async () => {
    const m = await mesa4()
    const nueva = await separarRefrescoYPozole(m)
    const otra = await tercera(m, 100)
    const cafe = await renglon(otra.id, 'Café', 50, 0, 42)
    await recalcular(otra.id)
    await compOrderItem({ venueId: m.venueId, orderId: otra.id, itemId: cafe, reason: 'Tardó la cocina', staffId: m.staffId })
    expect(await total(otra.id)).toBe(100)
    expect((await juntar(m, otra.id, nueva)).target.total).toBe(228.7)

    // El Refresco en cortesía dentro de «Mesa 4 - 2»: $247.50 menos sus $39.60.
    const b = await mesa4()
    const separada = await separarRefrescoYPozole(b)
    await compOrderItem({ venueId: b.venueId, orderId: separada, itemId: b.refresco, reason: 'Tardó la cocina', staffId: b.staffId })
    expect((await juntar(b, b.orderId, separada)).target.total).toBe(207.9)

    // Otro descuento que «Mesa 4 - 2» recibió después no viene de la separación.
    const c = await mesa4()
    const conOtro = await separarRefrescoYPozole(c)
    await prisma.orderDiscount.create({
      data: {
        orderId: conOtro,
        type: 'FIXED_AMOUNT',
        name: '$5 menos',
        value: 5,
        amount: 5,
        reparto: nuevoRepartoDeCuenta({ conPromociones: false }) as unknown as Prisma.InputJsonValue,
      },
    })
    await recalcular(conOtro)
    await expect(juntar(c, c.orderId, conOtro)).rejects.toMatchObject({ statusCode: 400, message: DISTINTOS })
  })

  it('separar sólo un combo de una cuenta con 10 % y otro descuento fijo, y juntarla (o deshacerla): todo como antes', async () => {
    const fijo = {
      type: 'FIXED_AMOUNT' as const,
      name: '$20 menos',
      value: 20,
      amount: 20,
      reparto: nuevoRepartoDeCuenta({ conPromociones: false }) as unknown as Prisma.InputJsonValue,
    }
    for (const descuentos of [[], [fijo]]) {
      const armar = async () => {
        const m = await mesa4(descuentos.length ? { descuentos, total: 225.5 } : {})
        const suCombo = await combo(m.venueId, m.orderId, 200)
        const antes = await foto(m.orderId)
        const nueva = await separar(m, m.orderId, [suCombo])
        // La parte del 10 % nace en $0: el combo no lo lleva.
        expect(Number((await parteDeDescuento(nueva)).amount)).toBe(0)
        return { m, antes, nueva }
      }
      const a = await armar()
      expect((await juntar(a.m, a.m.orderId, a.nueva)).target.total).toBe(Number(a.antes.cabecera.total))
      expect(await filasQueQuedan(a.nueva)).toEqual(NADA)
      expect(Number((await dinero(a.m.orderId)).discountAmount)).toBe(Number(a.antes.cabecera.discountAmount))

      const b = await armar()
      await deshacer(b.m, b.nueva)
      expect(await foto(b.m.orderId)).toEqual(b.antes)
    }
  })

  it('juntar mueve el combo con sus productos: «Quitar combo» funciona en la cuenta que queda (7-c)', async () => {
    const m = await mesa4()
    const otra = await tercera(m, 100)
    await combo(m.venueId, otra.id, 200)
    const { id } = await prisma.orderPromotion.findFirstOrThrow({ where: { orderId: otra.id } })
    await juntar(m, m.orderId, otra.id)
    expect(await filasQueQuedan(otra.id)).toEqual(NADA)
    const conCombo = await total(m.orderId)
    await removePromotionFromOrder({ venueId: m.venueId, orderId: m.orderId, orderPromotionId: id })
    // El combo de $200 y su 10 % de servicio.
    expect(conCombo - (await total(m.orderId))).toBeCloseTo(220, 2)
  })
})

describe('sin el campo, lo de siempre', () => {
  it('sin deshacerSeparacion, la unión de siempre y su manifiesto no cambian', async () => {
    const m = await mesa4({ conCupon: false })
    const [a, b] = [await tercera(m, 100), await tercera(m, 50)]
    const operation = llaveDelToque()
    const r = await post(unirEnElPos, m, a.id, { sourceOrderId: b.id, porCuenta: true, httpOperation: operation })
    expect(r.status).toBe(200)
    expect(Object.keys(r.body.data).sort()).toEqual(['merged', 'tableFreed', 'target'])
    expect(r.body.data).toMatchObject({ target: { id: a.id, total: 150 }, merged: { id: b.id, items: 1 }, tableFreed: false })

    // Los textos de hoy, cuando ninguna de las dos se ha separado.
    const conDescuento = await mesa4()
    const limpia = await tercera(conDescuento, 100)
    await expect(juntar(conDescuento, limpia.id, conDescuento.orderId)).rejects.toMatchObject({
      message: 'Quita los descuentos (o la recompensa) de la cuenta origen antes de fusionarla: su monto se calculó sobre esa cuenta.',
    })
    // Un servicio automático sin partir de la origen no estorba (7-d) y pasa con su grupo de 6 al destino (hz:bbceb700:D9): $350 + 10 %.
    const c = await tercera(m, 100)
    expect((await juntar(m, c.id, m.orderId)).target.total).toBe(385)
    // Un cargo puesto a mano, sí.
    await prisma.orderServiceCharge.create({
      data: { orderId: a.id, name: 'Descorche', type: 'FIXED_AMOUNT', value: 50, amount: 50, taxable: true, isAutomatic: false },
    })
    await expect(juntar(m, c.id, a.id)).rejects.toMatchObject({
      message: 'Quita los cobros por servicio de la cuenta origen antes de fusionarla.',
    })
  })
})

// hz:14c40593:D7: la terminal sube su cola con la sesión de quien está ADENTRO; cada operación trae la firma de quien la hizo.
describe('Lo que se hizo sin internet en la terminal y lo sube la sesión de otra persona', () => {
  const SERIAL = 'AVQD-PRUEBA-1'
  /** La Mesa 4 con un MESERO (puede separar) y un HOST (no puede). `sube`: el lote por el controlador, con la firma de quien lo hizo. */
  async function mesaDeDos() {
    const m = await mesa4()
    await prisma.venue.update({ where: { id: m.venueId }, data: { status: 'TRIAL' } }) // la cola, sin candados de plan
    const persona = async (role: 'WAITER' | 'HOST') => {
      const { id } = await prisma.staff.create({
        data: { email: `${randomUUID()}@staff.test`, firstName: role, lastName: 'Prueba', active: true },
      })
      await prisma.staffVenue.create({ data: { venueId: m.venueId, staffId: id, role, active: true } })
      return id
    }
    const [mesero, host] = [await persona('WAITER'), await persona('HOST')]
    const sube = async (sesion: string, hizo: string, operaciones: Array<[type: string, payload: object]>) => {
      const firmaDeAutor = firmarAutorTpv({ staffId: hizo, venueId: m.venueId, terminalSerialNumber: SERIAL })
      const res = { status: jest.fn().mockReturnThis(), json: jest.fn() }
      const intents = operaciones.map(([type, payload]) => ({ id: randomUUID(), type, payload, firmaDeAutor }))
      const authContext = { userId: sesion, venueId: m.venueId, terminalSerialNumber: SERIAL }
      const req = { params: { venueId: m.venueId }, body: { deviceId: 'terminal-1', intents }, authContext }
      await syncIntents(req as unknown as Request, res as unknown as Response)
      return (res.json.mock.calls[0][0].data as Array<{ status: string; errorCode?: string }>).map(a => a.errorCode ?? a.status)
    }
    const K = `llave-${randomUUID()}`
    const separar: [string, object] = [
      'SPLIT_ORDER',
      { orderId: m.orderId, itemRefs: [{ id: m.refresco }, { id: m.pozole }], newLocalOrderId: K },
    ]
    const deshacer: [string, object] = [
      'MERGE_ORDERS',
      { orderId: m.orderId, sourceLocalOrderId: K, porCuenta: true, deshacerSeparacion: true },
    ]
    return { m, mesero, host, sube, K, separar, deshacer }
  }
  const autores = async (venueId: string) =>
    new Set((await prisma.posSyncIntent.findMany({ where: { venueId }, select: { staffId: true }, take: 20 })).map(i => i.staffId))

  it('el MESERO separa y deshace, y lo sube quien no puede separar: se revisa con el permiso del MESERO y queda a su nombre', async () => {
    const { m, mesero, host, sube, separar, deshacer } = await mesaDeDos()
    const bitacora = jest.spyOn(activityLog, 'logAction')
    expect(await sube(host, mesero, [separar, deshacer])).toEqual(['ACKED', 'ACKED'])
    expect(await total(m.orderId)).toBe(247.5)
    expect(await autores(m.venueId)).toEqual(new Set([mesero]))
    await new Promise(setImmediate)
    const deshizo = bitacora.mock.calls.map(([nota]) => nota).filter(n => n.venueId === m.venueId && n.action === 'ORDERS_MERGED')
    expect(deshizo).toEqual([expect.objectContaining({ staffId: mesero, data: expect.objectContaining({ deshacerSeparacion: true }) })])
  })

  it('al revés, el permiso no se presta: lo que deshizo quien no puede no entra porque lo suba el MESERO', async () => {
    const { m, mesero, host, sube, separar, deshacer } = await mesaDeDos()
    expect(await sube(mesero, mesero, [separar])).toEqual(['ACKED'])
    expect(await sube(mesero, host, [deshacer])).toEqual(['PERMISSION_DENIED'])
    expect(await total(m.orderId)).toBe(118.8)
  })

  it('el efectivo que el MESERO cobró de una cuenta que otra tablet deshizo cae en «Mesa 4» a nombre del MESERO', async () => {
    const { m, mesero, host, sube, K, separar } = await mesaDeDos()
    expect(await sube(mesero, mesero, [separar])).toEqual(['ACKED'])
    await deshacer(m, (await prisma.order.findFirstOrThrow({ where: { venueId: m.venueId, id: { not: m.orderId } } })).id)
    expect(await sube(host, mesero, [['PAY_CASH', { localOrderId: K, amountCents: 12_870, idempotencyKey: randomUUID() }]])).toEqual([
      'ACKED',
    ])
    const pagos = await prisma.payment.findMany({ where: { orderId: m.orderId }, select: { amount: true, processedById: true }, take: 5 })
    expect(pagos.map(p => [Number(p.amount), p.processedById])).toEqual([[128.7, mesero]])
  })
})
