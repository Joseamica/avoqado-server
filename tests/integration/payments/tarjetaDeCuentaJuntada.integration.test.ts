/**
 * S7 (hz:14c40593:D4) · la terminal registra una tarjeta ya cobrada sobre una cuenta que se juntó con otra en esos segundos, contra
 * PostgreSQL real. Antes revivía la que se juntó, vacía y pagada, y la mesa volvía a pedir ese dinero. Ahora el pago queda en la cuenta
 * donde están sus productos, y su reintento (por llave o por referencia) encuentra el mismo pago.
 *
 * S11 · la terminal sola cobra la cuenta completa y, en lo que el banco contesta, otro aparato ya la había separado: esa separación se
 * junta otra vez y nadie vuelve a pedir lo que ya se pagó.
 */
import { randomUUID } from 'crypto'
import type { Request, Response } from 'express'
import logger from '@/config/logger'
import * as casosDeDinero from '@/services/moneyCases/abrirCasos'
import prisma from '@/utils/prismaClient'
import type { TxConReintento } from '@/utils/serializableRetry'
import { recordPayment } from '@/controllers/tpv/payment.tpv.controller'
import { logAction } from '@/services/dashboard/activity-log.service'
import {
  mergeOrders,
  mergeOrdersInTransaction,
  splitOrderItems,
  splitOrderItemsInTransaction,
} from '@/services/mobile/order.mobile.service'
import { recordPaymentBodySchema } from '@/schemas/tpv.schema'
import { recordOrderPayment } from '@/services/tpv/payment.tpv.service'
import socketManager from '@/communication/sockets/managers/socketManager'
import { terminalRegistry } from '@/communication/sockets/terminal-registry'
import { hastaQueAlguienEspere, pausa, recalcular, renglon, ronda } from '@tests/__helpers__/mesaSeparada'
import { crearFixture, exigirBaseDesechable, type Fixture } from './webhookCheckpoint.fixture'

jest.mock('@/communication/sockets/managers/socketManager', () => {
  const sm = { getServer: jest.fn(), getBroadcastingService: jest.fn(() => null) }
  return { __esModule: true, default: sm, socketManager: sm }
})
jest.mock('@/communication/sockets/terminal-registry', () => ({
  normalizeTerminalId: (id: string) => jest.requireActual('@/utils/terminalSerial').terminalIdentityKey(id),
  terminalRegistry: { getTerminal: jest.fn(), getAllTerminalIds: jest.fn(() => []) },
}))
jest.mock('@/services/alerts/opsAlert.service', () => ({ sendOpsAlert: jest.fn() }))
jest.setTimeout(60_000)

let f: Fixture
beforeAll(async () => {
  exigirBaseDesechable()
  f = await crearFixture('juntada')
})
beforeEach(() => {
  jest.clearAllMocks()
  const socket = { emit: jest.fn(), timeout: () => ({ emit: jest.fn() }) }
  ;(socketManager.getServer as jest.Mock).mockReturnValue({
    sockets: { sockets: new Map([['fixture-socket', socket]]) },
    to: () => ({ emit: jest.fn() }),
  })
  ;(terminalRegistry.getTerminal as jest.Mock).mockImplementation((terminalId: string) => ({
    terminalId,
    venueId: f.venueId,
    socketId: 'fixture-socket',
    terminalPaymentAckVersion: 1,
  }))
})
afterEach(async () => {
  jest.restoreAllMocks()
  await prisma.separacionDeCuenta.deleteMany({ where: { venueId: f.venueId } })
  await prisma.posSyncIntent.deleteMany({ where: { venueId: f.venueId } })
  await f.limpiar()
})
afterAll(() => f.destruir())

/** O (Tacos $120) y K (Refresco $100), cada una con lo suyo. */
async function dosCuentas() {
  const [o, k] = [await f.nuevaVenta(0), await f.nuevaVenta(0)]
  await renglon(o.id, 'Tacos', 120, 0, 1)
  await renglon(k.id, 'Refresco', 100, 0, 2)
  for (const { id } of [o, k]) await recalcular(id)
  return { o: o.id, k: k.id, folioDeO: o.orderNumber }
}
async function juntadas() {
  const cuentas = await dosCuentas()
  await mergeOrders(f.venueId, cuentas.o, cuentas.k, f.staffId)
  return cuentas
}
/** «Mesa 4»: Tacos $120 y Refresco $100, sin separar. */
async function completa() {
  const { id } = await f.nuevaVenta(0)
  await renglon(id, 'Tacos', 120, 0, 1)
  const refresco = await renglon(id, 'Refresco', 100, 0, 2)
  await recalcular(id)
  return { o: id, refresco }
}
type Registro = Parameters<Fixture['registroDeLaTerminal']>[0]
const registrar = (orderId: string, registro: Registro, extra: object = {}) =>
  recordOrderPayment(f.venueId, orderId, { ...f.registroDeLaTerminal(registro), ...extra }, f.staffId)
/** Lo que el servidor le contesta a la terminal. */
async function contestado(orderId: string, body: object) {
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn() }
  const next = jest.fn()
  const authContext = { userId: f.staffId, orgId: f.venueId, terminalSerialNumber: f.serial }
  const req = { params: { venueId: f.venueId, orderId }, body: { ...body }, authContext }
  await recordPayment(req as unknown as Request, res as unknown as Response, next)
  expect(next).not.toHaveBeenCalled()
  expect(res.status).toHaveBeenCalledWith(201)
  return res.json.mock.calls[0][0].data
}
const pagos = () =>
  prisma.payment.findMany({ where: { venueId: f.venueId }, select: { id: true, orderId: true, status: true, amount: true }, take: 5 })
const cuenta = (id: string) => prisma.order.findUniqueOrThrow({ where: { id } })
const rastro = () =>
  prisma.activityLog.findMany({ where: { venueId: f.venueId, action: 'COBRO_EN_CUENTA_JUNTADA', entityId: { not: null } }, take: 20 })
/** El aviso de sobrepago se escribe después del cobro, sin esperarlo y a propósito (`avisarSobrepago`): se espera a que asiente. */
async function sobrepagos(orderId: string) {
  const contar = () => prisma.activityLog.count({ where: { venueId: f.venueId, action: 'SOBREPAGO_DETECTADO', entityId: orderId } })
  await f.esperar(async () => (await contar()) > 0)
  return contar()
}
/** Lo que un reintento no debe dejar: una alarma, ni la bitácora de un registro que contradice al guardado. */
const alarmas = () => ({
  gritos: jest.mocked(logger.error).mock.calls.filter(([m]) => String(m).includes('🚨')),
  contradicciones: jest.mocked(logAction).mock.calls.filter(([l]) => l.action === 'TERMINAL_PAYMENT_ENRICHMENT_CONTRADICTION'),
})

/** O recibió los $100, K sigue juntada, en $0 y sin pagos. */
async function quedoEnO({ o, k }: { o: string; k: string }, paymentId: string) {
  expect((await pagos()).map(p => ({ ...p, amount: Number(p.amount) }))).toEqual([
    { id: paymentId, orderId: o, status: 'COMPLETED', amount: 100 },
  ])
  expect(Number((await cuenta(o)).remainingBalance)).toBe(120)
  const juntada = await cuenta(k)
  expect({ ...juntada, total: Number(juntada.total) }).toMatchObject({ status: 'CANCELLED', mergedIntoOrderId: o, total: 0 })
  expect((await rastro()).filter(r => r.entityId === o).map(r => [r.staffId, r.data])).toEqual([
    [f.staffId, { cuentaPedida: k, paymentId, importe: 100 }],
  ])
}

describe('Una tarjeta aprobada sobre una cuenta que se juntó queda donde están sus productos (S7)', () => {
  it.each<[string, Registro, Registro]>([
    ['por su llave', { attemptId: 'A', ref: 'REF-1' }, { attemptId: 'A', ref: 'REF-1' }],
    [
      'por su referencia (una terminal vieja, sin llave)',
      { attemptId: 'A', ref: 'REF-2', sinLlave: true },
      { attemptId: 'B', ref: 'REF-2', sinLlave: true },
    ],
    ['por su referencia, con el primero ya con llave', { attemptId: 'A', ref: 'REF-3' }, { attemptId: 'B', ref: 'REF-3', sinLlave: true }],
  ])('la terminal sola; el reintento %s contesta el mismo pago, sin alarmas ni contradicción', async (_como, primero, segundo) => {
    const cuentas = await juntadas()
    const llaves = { A: randomUUID(), B: randomUUID() } as Record<string, string>
    const [uno, dos] = [primero, segundo].map(r => ({ ...r, attemptId: llaves[r.attemptId], ref: `${r.ref}-${llaves.A.slice(0, 6)}` }))
    const pago = await registrar(cuentas.k, uno)
    await quedoEnO(cuentas, pago.id)

    jest.clearAllMocks()
    jest.spyOn(logger, 'error')
    expect((await registrar(cuentas.k, dos)).id).toBe(pago.id)
    expect(alarmas()).toEqual({ gritos: [], contradicciones: [] })
    await quedoEnO(cuentas, pago.id)
  })

  it('pedida desde el POS: el pago queda ligado a su solicitud, y su reintento no deja alarmas', async () => {
    const cuentas = await dosCuentas()
    // La terminal ya había dicho «no se cobró», por eso se pudieron juntar; el banco sí la aprobó.
    const { requestId } = await f.solicitud({ orderId: cuentas.k, status: 'CANCELLED', cancelDisposition: 'ACCEPTED' })
    await mergeOrders(f.venueId, cuentas.o, cuentas.k, f.staffId)
    const registro = { attemptId: randomUUID(), requestId }
    const pago = await registrar(cuentas.k, registro)

    await quedoEnO(cuentas, pago.id)
    expect(pago.terminalPaymentRequestId).toBe(requestId)
    const ligada = { status: 'COMPLETED', paymentId: pago.id, orderId: cuentas.o }
    expect(await prisma.terminalPaymentRequest.findUnique({ where: { requestId } })).toMatchObject(ligada)

    jest.clearAllMocks()
    jest.spyOn(logger, 'error')
    expect((await registrar(cuentas.k, registro)).id).toBe(pago.id)
    expect(alarmas()).toEqual({ gritos: [], contradicciones: [] })
    expect(await prisma.terminalPaymentRequest.findUnique({ where: { requestId } })).toMatchObject(ligada)
  })

  it('si la terminal no dice con qué solicitud cobró, no se adivina por el importe: la solicitud se queda como está', async () => {
    const cuentas = await dosCuentas()
    const { requestId } = await f.solicitud({ orderId: cuentas.k, status: 'CANCELLED', cancelDisposition: 'ACCEPTED' })
    await mergeOrders(f.venueId, cuentas.o, cuentas.k, f.staffId)

    const pago = await registrar(cuentas.k, { attemptId: randomUUID() })

    await quedoEnO(cuentas, pago.id)
    expect(await prisma.terminalPaymentRequest.findUnique({ where: { requestId } })).toMatchObject({
      status: 'CANCELLED',
      paymentId: null,
      orderId: cuentas.k,
    })
  })

  it('se juntan justo antes de que la terminal tome la cuenta: queda en la buena y la que se juntó no revive', async () => {
    const cuentas = await dosCuentas()
    const { espera: adentro, seguir: avisar } = pausa()
    const { espera, seguir } = pausa()
    const union = prisma.$transaction(
      async tx => {
        await mergeOrdersInTransaction(tx as TxConReintento, f.venueId, cuentas.o, cuentas.k, f.staffId)
        avisar()
        await espera
      },
      { timeout: 30_000 },
    )
    await adentro
    const cobro = registrar(cuentas.k, { attemptId: randomUUID() })
    await hastaQueAlguienEspere()
    seguir()
    await union

    await quedoEnO(cuentas, (await cobro).id)
  })

  it('la respuesta a la terminal nombra la cuenta que ella cobró y, aparte, donde quedó; también al reintentar', async () => {
    const { o, k, folioDeO } = await juntadas()
    const body = f.registroDeLaTerminal({ attemptId: randomUUID() })
    const primera = await contestado(k, body)
    expect(primera).toMatchObject({ orderId: k, cuentaAparte: { orderId: o, orderNumber: folioDeO } })
    expect(await contestado(k, body)).toMatchObject({ id: primera.id, orderId: k, cuentaAparte: { orderId: o, orderNumber: folioDeO } })
  })

  it('🔴 la deshicieron y volvieron a separar lo mismo: queda en la cuenta donde están hoy, y la respuesta la nombra', async () => {
    const { o, refresco } = await completa()
    const separar = async () => (await splitOrderItems(f.venueId, o, [refresco], f.staffId, { newLocalOrderId: randomUUID() })).created
    const k = (await separar()).id
    await mergeOrders(f.venueId, o, k, f.staffId, { porCuenta: true, deshacerSeparacion: true })
    const otra = await separar()

    const body = f.registroDeLaTerminal({ attemptId: randomUUID() })
    const primera = await contestado(k, body)
    const cuentaAparte = { orderId: otra.id, orderNumber: otra.orderNumber }
    expect(primera).toMatchObject({ orderId: k, cuentaAparte })
    expect(await contestado(k, body)).toMatchObject({ id: primera.id, orderId: k, cuentaAparte })
    expect((await pagos()).map(p => [p.orderId, Number(p.amount)])).toEqual([[otra.id, 100]])
    expect(Number((await cuenta(otra.id)).remainingBalance)).toBe(0)

    // Otra tarjeta más sobre la misma: ya está pagada, así que se registra ahí y queda anotada como dinero de más.
    await registrar(k, { attemptId: randomUUID() })
    expect((await pagos()).map(p => p.orderId)).toEqual([otra.id, otra.id])
    expect(await sobrepagos(otra.id)).toBe(1)
  })

  it('🔴 la versión que leyó era de la que se juntó: no se compara con la de la cuenta donde quedó', async () => {
    const { o, refresco } = await completa()
    const cafe = await renglon(o, 'Café', 30, 0, 3)
    const tacos = await renglon(o, 'Tacos', 120, 0, 4)
    await recalcular(o)
    const llevarse = async (...productos: string[]) =>
      (await splitOrderItems(f.venueId, o, productos, f.staffId, { newLocalOrderId: randomUUID() })).created.id
    const k = await llevarse(refresco, cafe)
    const versionVista = (await cuenta(k)).version
    await mergeOrders(f.venueId, o, k, f.staffId, { porCuenta: true, deshacerSeparacion: true })
    const deOtros = await llevarse(refresco, tacos)
    await prisma.orderItem.deleteMany({ where: { orderId: o, id: { not: cafe } } })
    await recalcular(o)
    await registrar(k, { attemptId: randomUUID(), amount: 13_000 }, { versionVista })
    expect((await pagos()).map(p => p.orderId)).toEqual([o])
    expect(await cuenta(deOtros)).toMatchObject({ mergedIntoOrderId: null, paymentStatus: 'PENDING' })
  })

  it('lo que no cambia: un cobro que ya estaba en la que se juntó, uno rechazado por el banco y el efectivo todavía por cobrar', async () => {
    const { o, k } = await dosCuentas()
    // Un cobro de antes de este cambio, que había revivido la que se juntó.
    const registro = { attemptId: randomUUID() }
    const deAntes = await registrar(k, registro)
    await prisma.order.update({ where: { id: k }, data: { mergedIntoOrderId: o } })
    expect((await registrar(k, registro)).id).toBe(deAntes.id)

    const rechazado = await registrar(k, { attemptId: randomUUID() }, { status: 'FAILED' })
    expect(await prisma.payment.findUnique({ where: { id: rechazado.id } })).toMatchObject({ orderId: k, status: 'FAILED' })

    await prisma.order.update({ where: { id: k }, data: { status: 'CANCELLED' } })
    const porCobrar = { method: 'CASH', merchantAccountId: undefined, cobroNuevo: true }
    await expect(registrar(k, { attemptId: randomUUID(), sinMerchant: true }, porCobrar)).rejects.toMatchObject({
      code: 'ORDER_CANCELLED_NO_NEW_CHARGE',
      message: 'Esta cuenta ya se juntó con otra. Búscala en el plano de mesas y sigue ahí.',
    })
    expect(await prisma.payment.count({ where: { orderId: o } })).toBe(0)
  })
})

describe('La terminal cobró la cuenta completa cuando otro aparato ya la había separado (S11)', () => {
  async function separada(newLocalOrderId = randomUUID()) {
    const { o, refresco } = await completa()
    const { created } = await splitOrderItems(f.venueId, o, [refresco], f.staffId, { newLocalOrderId })
    return { o, k: created.id }
  }
  const quedo = async (id: string) => {
    const { total, remainingBalance, mergedIntoOrderId } = await cuenta(id)
    return mergedIntoOrderId ? 'juntada' : { vale: Number(total), pide: Number(remainingBalance) }
  }
  const cobrado = async () => (await pagos()).map(p => [p.orderId, p.status, Number(p.amount)])

  it('queda pagada exacta y la separación se junta otra vez; el reintento contesta el mismo pago', async () => {
    const { o, k } = await separada()
    const registro = { attemptId: randomUUID(), amount: 22_000, tip: 1_000 }
    const pago = await registrar(o, registro)
    expect((await registrar(o, registro)).id).toBe(pago.id)
    expect(await cobrado()).toEqual([[o, 'COMPLETED', 220]])
    // La cuenta suma la propina que se cobró.
    expect([await quedo(o), await quedo(k)]).toEqual([{ vale: 230, pide: 0 }, 'juntada'])
    expect(
      jest
        .mocked(logAction)
        .mock.calls.filter(([l]) => l.action === 'ORDERS_MERGED')
        .map(([l]) => l.data),
    ).toEqual([expect.objectContaining({ sourceOrderId: k, motivo: 'COBRARON_LA_CUENTA_COMPLETA' })])
  })

  // Sin la versión se junta sólo por el importe: siempre queda un caso para que alguien lo coteje (founder, 26-dic; hz:1122f93f:D3).
  const dudas = async (k: string) => {
    const { id } = await prisma.separacionDeCuenta.findUniqueOrThrow({ where: { newOrderId: k }, select: { id: true } })
    return (await prisma.moneyAnomaly.findMany({ where: { stripeEventId: `union-por-importe:${id}` }, take: 5 })).map(c => [
      c.category,
      c.amount?.toFixed(2),
    ])
  }

  it('juntarla sólo por el importe deja un caso, y el reintento no lo repite', async () => {
    const { o, k } = await separada()
    const registro = { attemptId: randomUUID(), amount: 22_000 }
    await registrar(o, registro)
    await registrar(o, registro)
    expect(await quedo(k)).toBe('juntada')
    expect(await dudas(k)).toEqual([['SPLIT_MERGED_BY_AMOUNT', '100.00']])
  })

  it('si el caso no se puede abrir no se junta: la tarjeta se registra una vez y el reintento contesta el mismo pago', async () => {
    const { o, k } = await separada()
    jest.spyOn(casosDeDinero, 'abrirCasos').mockRejectedValueOnce(new Error('la base no contestó'))
    const registro = { attemptId: randomUUID(), amount: 22_000 }
    const pago = await registrar(o, registro)
    expect((await registrar(o, registro)).id).toBe(pago.id)
    expect(await cobrado()).toEqual([[o, 'COMPLETED', 220]])
    expect(await quedo(k)).toEqual({ vale: 100, pide: 100 })
    expect(await dudas(k)).toEqual([])
    expect(await sobrepagos(o)).toBe(1)
  })

  it('la separan justo antes de que la terminal tome la cuenta', async () => {
    const { o, refresco } = await completa()
    const { espera: adentro, seguir: avisar } = pausa()
    const { espera, seguir } = pausa()
    const separacion = prisma.$transaction(
      async tx => {
        await splitOrderItemsInTransaction(tx as TxConReintento, f.venueId, o, [refresco], f.staffId)
        avisar()
        await espera
      },
      { timeout: 30_000 },
    )
    await Promise.race([adentro, separacion])
    const cobro = registrar(o, { attemptId: randomUUID(), amount: 22_000 })
    await hastaQueAlguienEspere()
    seguir()
    await separacion
    await cobro
    const { newOrderId: k } = await prisma.separacionDeCuenta.findFirstOrThrow({ where: { sourceOrderId: o } })
    expect(await cobrado()).toEqual([[o, 'COMPLETED', 220]])
    expect([await quedo(o), await quedo(k)]).toEqual([{ vale: 220, pide: 0 }, 'juntada'])
  })

  it('no se toca nada si la separó ella misma, si cobró sólo una parte o si el banco la rechazó', async () => {
    const llave = randomUUID()
    const { o, k } = await separada(llave)
    // Su cola guarda el serial como lo lee del aparato; el token, con «AVQD-».
    await prisma.posSyncIntent.create({
      data: {
        venueId: f.venueId,
        deviceId: f.serialCrudo,
        type: 'SPLIT_ORDER',
        idempotencyKey: randomUUID(),
        status: 'ACKED',
        localRefCreado: llave,
      },
    })
    await registrar(o, { attemptId: randomUUID(), amount: 22_000 })
    // Una parte ($123 de $220) no dice que haya visto la cuenta completa: los $3 de más quedan con su aviso.
    const parte = await separada()
    await registrar(parte.o, { attemptId: randomUUID(), amount: 12_300 })
    const rechazada = await separada()
    await registrar(rechazada.o, { attemptId: randomUUID(), amount: 22_000 }, { status: 'FAILED' })

    for (const id of [k, parte.k, rechazada.k]) expect(await quedo(id)).toEqual({ vale: 100, pide: 100 })
  })

  it('🔴 no se toca nada si la leyó ya separada, pidieron más y, mientras la tarjeta viajaba, otro aparato canceló algo', async () => {
    const { o, k } = await separada()
    const cervezas = [await renglon(o, 'Cerveza', 45, 0, 3), await renglon(o, 'Cerveza', 45, 0, 4), await renglon(o, 'Cerveza', 45, 0, 5)]
    await recalcular(o)
    expect(await quedo(o)).toEqual({ vale: 255, pide: 255 })
    await prisma.orderItem.delete({ where: { id: cervezas[0] } })
    await recalcular(o)
    await registrar(o, { attemptId: randomUUID(), amount: 25_500 })
    expect(await cobrado()).toEqual([[o, 'COMPLETED', 255]])
    expect([await quedo(o), await quedo(k)]).toEqual([
      { vale: 210, pide: 0 },
      { vale: 100, pide: 100 },
    ])
  })

  // «Lo que hoy vale más lo que se llevaron» sólo dice que no la conocía si pidió algo después de que la separaran.
  it('🔴 no se toca nada si nadie pidió nada después, aunque los importes coincidan: el dinero de más queda con su aviso', async () => {
    const { id: o } = await f.nuevaVenta(0)
    await renglon(o, 'Tacos', 120, 0, 1)
    const cervezas = [await renglon(o, 'Cerveza', 45, 0, 2), await renglon(o, 'Cerveza', 45, 0, 3), await renglon(o, 'Cerveza', 45, 0, 4)]
    await recalcular(o)
    const { created } = await splitOrderItems(f.venueId, o, [cervezas[0]], f.staffId, { newLocalOrderId: randomUUID() })
    expect(await quedo(o)).toEqual({ vale: 210, pide: 210 })
    // La terminal ya cobra esos $210; mientras, otro aparato cancela otra Cerveza: $165 + los $45 separados = $210.
    await prisma.orderItem.delete({ where: { id: cervezas[1] } })
    await recalcular(o)
    await registrar(o, { attemptId: randomUUID(), amount: 21_000 })
    expect(await cobrado()).toEqual([[o, 'COMPLETED', 210]])
    expect([await quedo(o), await quedo(created.id)]).toEqual([
      { vale: 165, pide: 0 },
      { vale: 45, pide: 45 },
    ])
    expect(await sobrepagos(o)).toBe(1)
  })

  it('a propósito: con un descuento en pesos puesto sin saber que la separaron tampoco se junta; queda con su aviso', async () => {
    const { o, k } = await separada()
    await prisma.orderDiscount.create({ data: { orderId: o, type: 'FIXED_AMOUNT', name: '$20', value: 20, amount: 20, isManual: true } })
    await recalcular(o)
    // En su pantalla: $220 − $20.
    await registrar(o, { attemptId: randomUUID(), amount: 20_000 })
    expect([await quedo(o), await quedo(k)]).toEqual([
      { vale: 100, pide: 0 },
      { vale: 100, pide: 100 },
    ])
    expect(await sobrepagos(o)).toBe(1)
  })

  it('la terminal pidió un Café sin saber que la separaron y cobró todo: se junta', async () => {
    const { o, k } = await separada()
    await ronda(f.venueId, o, ['Café', 35])
    await registrar(o, { attemptId: randomUUID(), amount: 25_500 })
    expect([await quedo(o), await quedo(k)]).toEqual([{ vale: 255, pide: 0 }, 'juntada'])
  })

  it('dice qué versión de la cuenta leyó: con la de antes se junta aunque cobre la mitad; con la de después, no', async () => {
    const { o, refresco } = await completa()
    const versionVista = (await cuenta(o)).version
    const { created } = await splitOrderItems(f.venueId, o, [refresco], f.staffId, { newLocalOrderId: randomUUID() })
    await registrar(o, { attemptId: randomUUID(), amount: 12_300 }, { versionVista })
    expect([await quedo(o), await quedo(created.id)]).toEqual([{ vale: 220, pide: 97 }, 'juntada'])

    const sabia = await separada()
    await registrar(sabia.o, { attemptId: randomUUID(), amount: 22_000 }, { versionVista: (await cuenta(sabia.o)).version })
    expect(await quedo(sabia.k)).toEqual({ vale: 100, pide: 100 })
  })

  it('una versión mal formada no rechaza el cobro: llega hasta el servicio y ahí se ignora', async () => {
    const { o, k } = await separada()
    const registro = f.registroDeLaTerminal({ attemptId: randomUUID(), amount: 22_000 })
    const { body } = recordPaymentBodySchema.parse({ body: { ...registro, venueId: `c${'0'.repeat(24)}`, versionVista: 'dos' } })
    expect(body.versionVista).toBe('dos')
    await registrar(o, { attemptId: registro.idempotencyKey, amount: 22_000 }, { versionVista: body.versionVista })
    expect([await quedo(o), await quedo(k)]).toEqual([{ vale: 220, pide: 0 }, 'juntada'])
  })
})
