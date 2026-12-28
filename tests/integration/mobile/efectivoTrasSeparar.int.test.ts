/**
 * El efectivo cobrado sin red sobre una cuenta separada encuentra su cuenta (hz:cf2c4372:D4, Task 9; R6-8, R6-9), contra PostgreSQL real.
 *
 * Una aplicación, importes por producto (founder, 21-dic-2026, «T-S»): docs/superpowers/specs/2026-12-20-separar-cuenta-un-solo-camino-design.md
 *
 * Sin red, la tableta separó Refresco y Pozole de la Mesa 4 ($247.50) y cobró «Mesa 4 - 2» en efectivo: $128.70. Ese cobro sólo sabe la
 * llave de la cuenta nueva. Al volver la red: ya separada ⇒ su cuenta; separándose ⇒ espera; rechazada ⇒ donde estén hoy juntos los
 * productos que pedía (S13) y, si no lo están, la original, porque el dinero que ya está en el cajón nunca se descarta; y si la cuenta se
 * juntó con otra mientras viajaba, la cuenta donde quedaron sus productos (S7). Y si cobraron la cuenta completa sin saber que otro aparato
 * la había separado, esa separación se junta otra vez (S11). El dinero de más lo abre sólo el vigilante.
 */
import { randomUUID } from 'crypto'
import type { Request, Response } from 'express'
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { payCash } from '@/controllers/mobile/order.mobile.controller'
import { moneyIntegrityWatchdogJob } from '@/jobs/money-integrity-watchdog.job'
import { logAction } from '@/services/dashboard/activity-log.service'
import { createTenderType } from '@/services/dashboard/tenderType.dashboard.service'
import {
  type CashPaymentInput,
  mergeOrders,
  mergeOrdersInTransaction,
  payCashOrder,
  splitOrderItems,
} from '@/services/mobile/order.mobile.service'
import * as cuentas from '@/services/mobile/order.mobile.service'
import * as casosDeDinero from '@/services/moneyCases/abrirCasos'
import { itemsSinResolver } from '@/services/mobile/separarCuenta/separarEnLaCola'
import { processIntents, type SyncIntentAck, type SyncIntentInput } from '@/services/mobile/sync.mobile.service'
import { CUENTA_CON_COBRO_SIN_SEPARAR } from '@/services/shared/cuentaConAbono'
import type { TxConReintento } from '@/utils/serializableRetry'
import {
  borrarLasMesas,
  delCatalogo,
  dinero,
  directaLenta,
  hastaQueAlguienEspere,
  linea,
  mesa4,
  pausa,
  recalcular,
  ronda,
  tercera,
} from '@tests/__helpers__/mesaSeparada'

jest.mock('@/communication/sockets', () => ({ __esModule: true, default: { getBroadcastingService: jest.fn(() => null) } }))
jest.mock('@/services/wallet/notifyPassUpdated.service', () => ({ notifyCustomerPassUpdated: jest.fn() }))
jest.setTimeout(120_000)

afterEach(() => jest.restoreAllMocks())
const negocios: string[] = []
afterAll(async () => {
  await prisma.moneyAnomaly.deleteMany({ where: { venueId: { in: negocios } } })
  await borrarLasMesas()
})

type Mesa = Awaited<ReturnType<typeof mesa>>

/** La Mesa 4 en un negocio de prueba (TRIAL: sin candados de plan) y la llave con que la tableta nombró a «Mesa 4 - 2». */
async function mesa(opciones?: Parameters<typeof mesa4>[0]) {
  const m = await mesa4(opciones)
  negocios.push(m.venueId)
  await prisma.venue.update({ where: { id: m.venueId }, data: { status: 'TRIAL' } })
  return { ...m, llave: randomUUID() }
}

const intento = (type: SyncIntentInput['type'], payload: Record<string, unknown>): SyncIntentInput => ({ id: randomUUID(), type, payload })
const separar = (m: Mesa) =>
  intento('SPLIT_ORDER', { orderId: m.orderId, itemRefs: [{ id: m.refresco }, { id: m.pozole }], newLocalOrderId: m.llave })
const cobrar = (localOrderId: string, amountCents = 12_870) => intento('PAY_CASH', { localOrderId, amountCents })
const agregarCafe = (localOrderId: string) => intento('ADD_ITEMS', { localOrderId, items: [linea('Café', 35)] })

const subir = (m: Mesa, intents: SyncIntentInput[], authorizeIntent: (i: SyncIntentInput) => boolean = () => true) =>
  processIntents({ venueId: m.venueId, staffId: m.staffId, deviceId: 'tableta-1', intents, authorizeIntent })
const subirUno = async (m: Mesa, intent: SyncIntentInput): Promise<SyncIntentAck> => (await subir(m, [intent]))[0]
/** El servidor rechaza las separaciones que manda (hoy no tiene permiso): la llave queda cerrada sin efecto. */
async function rechazar(m: Mesa, ...separaciones: SyncIntentInput[]) {
  for (const ack of await subir(m, separaciones, i => i.type !== 'SPLIT_ORDER')) expect(ack.status).toBe('REJECTED')
}
/** Otra tableta, con red, separa esos productos de «Mesa 4» con SU llave: la cuenta donde quedaron. */
const llevarse = async (m: Mesa, ...productos: string[]) =>
  (await splitOrderItems(m.venueId, m.orderId, productos, m.staffId, { newLocalOrderId: randomUUID() })).created.id
const separarDirecto = async (m: Mesa) =>
  (await splitOrderItems(m.venueId, m.orderId, [m.refresco, m.pozole], m.staffId, { newLocalOrderId: m.llave })).created.id

/** Los cobros del negocio: `[cuenta, pesos]`. */
const cobros = async (m: Mesa) =>
  (await prisma.payment.findMany({ where: { venueId: m.venueId, status: 'COMPLETED' }, orderBy: { createdAt: 'asc' }, take: 10 })).map(
    p => [p.orderId, Number(p.amount)],
  )
/** Las cuentas donde quedó un Café. */
const cafes = async (m: Mesa) =>
  (await prisma.orderItem.findMany({ where: { order: { venueId: m.venueId }, productName: 'Café' }, take: 10 })).map(r => r.orderId)
const cuenta = (id: string) =>
  prisma.order.findUniqueOrThrow({ where: { id }, select: { status: true, paymentStatus: true, paidAmount: true, remainingBalance: true } })
const reserva = (m: Mesa, id: string) =>
  prisma.posSyncIntent.findUnique({ where: { venueId_idempotencyKey: { venueId: m.venueId, idempotencyKey: id } } })
const casos = (m: Mesa) => prisma.moneyAnomaly.findMany({ where: { venueId: m.venueId }, take: 10 })
/**
 * Corre el vigilante hasta que le toca a estos negocios: escribe a lo más 1,000 casos por corrida, por id de cuenta, y otra prueba de la
 * misma base pudo dejar más (`httpOperationOutcome` deja 1,603 cuentas pagadas sin cobro).
 */
async function vigilar(...mesas: Mesa[]) {
  for (let corrida = 0; corrida < 5; corrida += 1) {
    await moneyIntegrityWatchdogJob.runNow()
    if ((await prisma.moneyAnomaly.count({ where: { venueId: { in: mesas.map(m => m.venueId) } } })) > 0) return
  }
  throw new Error('El vigilante corrió 5 veces y no apareció ningún caso de dinero de estos negocios')
}
/** El vigilante ya pasó por los negocios de antes: corre junto con otra mesa a la que sí le sobra dinero, hasta que le toca. */
async function yaPasoElVigilante() {
  const conDeMas = await mesa()
  await subir(
    conDeMas,
    [24_750, 100].map(amountCents => intento('PAY_CASH', { orderId: conDeMas.orderId, amountCents })),
  )
  await vigilar(conDeMas)
  expect(await casos(conDeMas)).toHaveLength(1)
}
/** Ningún caso de dinero, de ninguna categoría. */
async function esperarSinCasos(...mesas: Mesa[]) {
  await yaPasoElVigilante()
  for (const m of mesas) expect(await casos(m)).toEqual([])
}

describe('La cuenta del efectivo de una separación', () => {
  it.each([
    ['el efectivo', (llave: string) => cobrar(llave)],
    ['la ronda', (llave: string) => agregarCafe(llave)],
  ])('%s de una separación todavía en curso contesta RETRY SEPARACION_EN_CURSO y no escribe nada', async (_que, toque) => {
    const m = await mesa()
    const separacion = separar(m)
    const abierta = await prisma.posSyncIntent.create({
      data: {
        venueId: m.venueId,
        deviceId: 'tableta-1',
        staffId: m.staffId,
        type: 'SPLIT_ORDER',
        idempotencyKey: separacion.id,
        status: 'PROCESSING',
        origenOrderId: m.orderId,
        localRefCreado: m.llave,
        resultJson: { protocolo: 'huella-v1', retomable: true },
      },
    })
    const suyo = toque(m.llave)
    // Lo que sigue en su carril tampoco corre: la cola conserva su orden.
    expect(await subir(m, [suyo, cobrar(m.llave, 100)])).toEqual([
      {
        id: suyo.id,
        status: 'RETRY',
        errorCode: 'SEPARACION_EN_CURSO',
        message: 'La cuenta todavía se está separando. Se registra en unos segundos.',
      },
    ])
    expect(await cobros(m)).toEqual([])
    expect(await cafes(m)).toEqual([])
    expect(await reserva(m, suyo.id)).toBeNull()
    expect(await reserva(m, separacion.id)).toEqual(abierta)

    // La tableta retoma la separación que se interrumpió y vuelve a mandar lo suyo: cae en la nueva.
    await prisma.posSyncIntent.update({ where: { id: abierta.id }, data: { createdAt: new Date(Date.now() - 120_000) } })
    const [separada, registrado] = await subir(m, [separacion, suyo])
    expect(separada.status).toBe('ACKED')
    expect(registrado).toMatchObject({ status: 'ACKED', result: { orderId: separada.result!.createdOrderId } })
  })

  it('efectivo de una separación cerrada sin efecto cae en la original: $128.70 de abono en «Mesa 4»', async () => {
    const m = await mesa()
    await rechazar(m, separar(m))
    expect(await subirUno(m, cobrar(m.llave))).toMatchObject({ status: 'ACKED', result: { orderId: m.orderId } })
    expect(await cobros(m)).toEqual([[m.orderId, 128.7]])
    const original = await cuenta(m.orderId)
    expect(original.paymentStatus).toBe('PARTIAL')
    expect([Number(original.paidAmount), Number(original.remainingBalance)]).toEqual([128.7, 118.8])
  })

  it('otra tableta se llevó esos productos con otra llave: su efectivo va a la cuenta de ella y las dos quedan exactas (S13)', async () => {
    const m = await mesa()
    const deB = await llevarse(m, m.refresco, m.pozole)
    const [separada, cobrada] = await subir(m, [separar(m), cobrar(m.llave)])
    expect(separada).toMatchObject({ status: 'REJECTED', errorCode: 'ITEMS_NOT_RESOLVED' })
    expect(cobrada).toMatchObject({ status: 'ACKED', result: { orderId: deB } })
    expect(await cuenta(deB)).toMatchObject({ paymentStatus: 'PAID' })
    // «Mesa 4» sigue pidiendo sólo lo suyo.
    expect(await cuenta(m.orderId)).toMatchObject({ paymentStatus: 'PENDING' })
    expect(await subirUno(m, intento('PAY_CASH', { orderId: m.orderId, amountCents: 11_880 }))).toMatchObject({ status: 'ACKED' })
    expect(await cobros(m)).toEqual([
      [deB, 128.7],
      [m.orderId, 118.8],
    ])
    for (const id of [deB, m.orderId]) {
      const { paymentStatus, paidAmount, remainingBalance } = await cuenta(id)
      expect([paymentStatus, Number(paidAmount), Number(remainingBalance)]).toEqual(['PAID', Number((await dinero(id)).total), 0])
    }
    expect(await prisma.order.count({ where: { venueId: m.venueId } })).toBe(2)
    await esperarSinCasos(m)
  })

  it('una ronda de la cuenta cuya separación se rechazó se queda en «Mesa 4», y cancelarla no cancela «Mesa 4» (9-j.1, 9-k)', async () => {
    const m = await mesa()
    await rechazar(m, separar(m))
    expect(await subirUno(m, agregarCafe(m.llave))).toMatchObject({ status: 'ACKED', result: { orderId: m.orderId } })
    expect(await cafes(m)).toEqual([m.orderId])
    // Todavía sin un cobro encima, que es lo único más que frenaría la cancelación.
    expect(await subirUno(m, intento('CANCEL_ORDER', { localOrderId: m.llave }))).toMatchObject({
      status: 'REJECTED',
      errorCode: 'INVALID_PAYLOAD',
    })
    expect((await cuenta(m.orderId)).status).not.toBe('CANCELLED')
    expect(await subirUno(m, cobrar(m.llave))).toMatchObject({ status: 'ACKED', result: { orderId: m.orderId } })
    expect(await cobros(m)).toEqual([[m.orderId, 128.7]])
    expect(await prisma.orderItem.count({ where: { orderId: m.orderId } })).toBe(4)
  })

  it('después de su efectivo, un ADD_ITEMS de esa llave también cae en la original, donde están esos productos', async () => {
    const m = await mesa()
    await rechazar(m, separar(m))
    const [cobro, ronda] = await subir(m, [cobrar(m.llave), agregarCafe(m.llave)])
    expect(cobro.status).toBe('ACKED')
    expect(ronda).toMatchObject({ status: 'ACKED', result: { orderId: m.orderId } })
    // Y en otro envío, igual.
    expect(await subirUno(m, agregarCafe(m.llave))).toMatchObject({ status: 'ACKED', result: { orderId: m.orderId } })
    expect(await cafes(m)).toEqual([m.orderId, m.orderId])
  })

  it.each([
    ['la tableta de la caja', (m: Mesa) => ({ orderId: m.llave, localOrderId: m.llave })],
    ['una pantalla de cocina, que sólo sabe la comanda', () => ({})],
  ])('lo pedido en esa cuenta se marca «listo» desde %s, en el producto que ahora vive en «Mesa 4»', async (_quien, cuentaQueNombra) => {
    const m = await mesa()
    await rechazar(m, separar(m))
    const productId = await delCatalogo(m.venueId, m.tacos, 'Tacos', 120)
    const serviceCourse = { id: 'immediate', label: 'Inmediato', kind: 'IMMEDIATE', preparationVersion: 1 }
    const ronda = intento('ADD_ITEMS', { localOrderId: m.llave, items: [{ productId, quantity: 1, serviceCourse }] })
    expect(await subirUno(m, ronda)).toMatchObject({ status: 'ACKED', result: { orderId: m.orderId } })

    const externalId = `sync:${ronda.id}:0`
    const sourceKey = `round:${ronda.id}:none`
    const marcar = (action: string, expectedRevision: number) =>
      intento('KDS_ITEM_PROGRESS', {
        ...cuentaQueNombra(m),
        sourceKey,
        action,
        items: [{ externalId, sourceKey, stationId: null, expectedRevision, quantity: 1 }],
      })
    for (const ack of await subir(m, [marcar('START', 0), marcar('READY', 1)])) expect(ack).toMatchObject({ status: 'ACKED' })
    const suyo = await prisma.orderItem.findFirstOrThrow({ where: { orderId: m.orderId, externalId }, select: { id: true } })
    expect(
      await prisma.kdsOrderItem.findMany({
        where: { externalLineId: externalId },
        select: { orderItemId: true, preparationRevision: true, preparation: true, kdsOrder: { select: { orderId: true } } },
        take: 2,
      }),
    ).toEqual([
      {
        orderItemId: suyo.id,
        preparationRevision: 2,
        preparation: expect.objectContaining({ READY: 1 }),
        kdsOrder: { orderId: m.orderId },
      },
    ])
  })

  it.each([2, 6])('%i separaciones seguidas, todas rechazadas: el efectivo de la última cae en «Mesa 4» (9-b)', async cuantas => {
    const m = await mesa()
    const llaves = [m.llave, ...Array.from({ length: cuantas - 1 }, () => randomUUID())]
    const deLaAnterior = llaves
      .slice(1)
      .map((llave, i) => intento('SPLIT_ORDER', { localOrderId: llaves[i], itemRefs: [{ id: m.pozole }], newLocalOrderId: llave }))
    await rechazar(m, separar(m), ...deLaAnterior)
    expect(await subirUno(m, cobrar(llaves[cuantas - 1], 8_910))).toMatchObject({ status: 'ACKED', result: { orderId: m.orderId } })
    expect(await cobros(m)).toEqual([[m.orderId, 89.1]])
  })

  it('la primera sí se separó y la segunda se rechazó: el efectivo de la segunda cae en la primera (9-b)', async () => {
    const m = await mesa()
    const nueva = await separarDirecto(m)
    const segunda = randomUUID()
    await rechazar(m, intento('SPLIT_ORDER', { localOrderId: m.llave, itemRefs: [{ id: m.pozole }], newLocalOrderId: segunda }))
    expect(await subirUno(m, cobrar(segunda, 8_910))).toMatchObject({ status: 'ACKED', result: { orderId: nueva } })
    expect(await cobros(m)).toEqual([[nueva, 89.1]])
  })

  it('efectivo de una separación aplicada por la llamada directa (sin ack en la cola) cae en la nueva', async () => {
    const m = await mesa()
    const nueva = await separarDirecto(m)
    expect(await prisma.posSyncIntent.count({ where: { venueId: m.venueId } })).toBe(0)
    expect(await subirUno(m, cobrar(m.llave))).toMatchObject({ status: 'ACKED', result: { orderId: nueva } })
    expect(await cobros(m)).toEqual([[nueva, 128.7]])
    expect((await cuenta(nueva)).paymentStatus).toBe('PAID')
  })

  it('la llamada directa todavía separa: el efectivo la espera y cae en la nueva, no se rechaza', async () => {
    const m = await mesa()
    const { adentro, seguir, directa } = directaLenta(m, { newLocalOrderId: m.llave })
    await adentro
    const cobro = subirUno(m, cobrar(m.llave))
    await hastaQueAlguienEspere()
    seguir()
    const { newOrder } = await directa
    expect(await cobro).toMatchObject({ status: 'ACKED', result: { orderId: newOrder.id } })
  })

  it.each([
    ['la cola', async (m: Mesa) => String((await subirUno(m, separar(m))).result!.createdOrderId)],
    ['la llamada directa', separarDirecto],
  ])(
    'efectivo de «Mesa 4 - 2» que llega después de deshacer se cobra en «Mesa 4» y no revive «Mesa 4 - 2» (separó %s)',
    async (_quien, separarla) => {
      const m = await mesa()
      const nueva = await separarla(m)
      await mergeOrders(m.venueId, m.orderId, nueva, m.staffId, { porCuenta: true, deshacerSeparacion: true })

      const [cobrada, liberada] = await subir(m, [cobrar(m.llave), intento('CLEAR_TABLE', { tableId: m.tableId, localOrderId: m.llave })])
      expect(cobrada).toMatchObject({ status: 'ACKED', result: { orderId: nueva, cuentaAparte: { orderId: m.orderId } } })
      // Su «Liberar mesa» no suelta la mesa: «Mesa 4» todavía debe lo de los demás.
      expect(liberada).toMatchObject({ status: 'ACKED', result: { mesaSinCambios: true } })
      expect(await cobros(m)).toEqual([[m.orderId, 128.7]])
      expect((await cuenta(nueva)).status).toBe('CANCELLED')
    },
  )

  it('el mismo PAY_CASH repetido conserva su cuenta, importe y pago', async () => {
    const m = await mesa()
    await rechazar(m, separar(m))
    const cobro = cobrar(m.llave)
    // La primera vez el servidor se cae después de registrarlo, antes de cerrar su reserva.
    jest.spyOn(prisma.posSyncIntent, 'updateMany').mockRejectedValueOnce(new Error('se cayó antes de cerrar'))
    const primera = await subirUno(m, cobro)
    expect(primera).toMatchObject({ status: 'ACKED', result: { orderId: m.orderId } })
    const abierta = await prisma.posSyncIntent.updateMany({
      where: { venueId: m.venueId, idempotencyKey: cobro.id, status: 'PROCESSING' },
      data: { createdAt: new Date(Date.now() - 120_000) },
    })
    expect(abierta.count).toBe(1)
    for (let i = 0; i < 2; i += 1) {
      expect(await subirUno(m, cobro)).toMatchObject({
        status: 'ACKED',
        result: { orderId: m.orderId, paymentId: primera.result!.paymentId },
      })
    }
    expect(await cobros(m)).toEqual([[m.orderId, 128.7]])
  })

  it('ADD_ITEMS y PAY_CASH de una cuenta que no viene de separar resuelven como hoy', async () => {
    const m = await mesa()
    const abierta = randomUUID()
    await prisma.posSyncIntent.create({
      data: {
        venueId: m.venueId,
        deviceId: 'tableta-1',
        type: 'OPEN_TABLE',
        idempotencyKey: randomUUID(),
        localRef: abierta,
        status: 'ACKED',
        resultJson: { orderId: m.orderId },
      },
    })
    for (const ack of await subir(m, [agregarCafe(abierta), cobrar(abierta, 5_000)])) {
      expect(ack).toMatchObject({ status: 'ACKED', result: { orderId: m.orderId } })
    }
    // Una referencia que nadie conoce: el rechazo visible de siempre.
    for (const intent of [agregarCafe(randomUUID()), cobrar(randomUUID())]) {
      expect(await subirUno(m, intent)).toMatchObject({ status: 'REJECTED', errorCode: 'INVALID_PAYLOAD' })
    }
    expect(await cobros(m)).toEqual([[m.orderId, 50]])
  })
})

describe('La llave de una separación rechazada no es otro nombre de «Mesa 4» (9-j.2, 9-k)', () => {
  const NO_SE_CREO = 'La cuenta separada no se pudo crear. Revisa la cuenta original.'

  it.each<[string, (m: Mesa, cobro: SyncIntentInput, resto: SyncIntentInput[]) => Promise<SyncIntentAck[]>]>([
    ['en el mismo envío', async (m, cobro, resto) => (await subir(m, [cobro, ...resto])).slice(1)],
    [
      'en otro envío',
      async (m, cobro, resto) => {
        await subirUno(m, cobro)
        return subir(m, resto)
      },
    ],
    [
      'detrás del acuse repetido de su efectivo',
      async (m, cobro, resto) => {
        await subirUno(m, cobro)
        return (await subir(m, [cobro, ...resto])).slice(1)
      },
    ],
  ])('su efectivo cae en «Mesa 4»; descontar, mover o cancelar «Mesa 4 - 2» %s se rechaza y no toca «Mesa 4»', async (_cuando, mandar) => {
    const m = await mesa()
    await rechazar(m, separar(m))
    const otraMesa = await prisma.table.create({
      data: { venueId: m.venueId, number: randomUUID(), capacity: 4, qrCode: randomUUID() },
      select: { id: true },
    })

    const acks = await mandar(m, cobrar(m.llave), [
      intento('CLEAR_TABLE', { tableId: m.tableId, localOrderId: m.llave }),
      intento('APPLY_DISCOUNT', { localOrderId: m.llave, manual: { type: 'PERCENTAGE', value: 50, llave: randomUUID() } }),
      intento('MOVE_ORDER', { localOrderId: m.llave, targetTableId: otraMesa.id }),
      intento('CANCEL_ORDER', { localOrderId: m.llave }),
    ])

    expect(acks.map(({ id: _id, ...ack }) => ack)).toEqual([
      // Esa cuenta nunca nació: no hay nada suyo que liberar, y la mesa sigue con lo que debe «Mesa 4».
      { status: 'ACKED', result: { tableId: m.tableId, mesaSinCambios: true } },
      { status: 'REJECTED', errorCode: 'INVALID_PAYLOAD', message: NO_SE_CREO },
      { status: 'REJECTED', errorCode: 'INVALID_PAYLOAD', message: NO_SE_CREO },
      { status: 'REJECTED', errorCode: 'INVALID_PAYLOAD', message: NO_SE_CREO },
    ])
    const original = await prisma.order.findUniqueOrThrow({ where: { id: m.orderId } })
    expect(original).toMatchObject({ status: 'PENDING', paymentStatus: 'PARTIAL', tableId: m.tableId })
    expect([original.discountAmount, original.total, original.paidAmount, original.remainingBalance].map(Number)).toEqual([
      25, 247.5, 128.7, 118.8,
    ])
    expect(await prisma.table.findUniqueOrThrow({ where: { id: m.tableId } })).toMatchObject({
      status: 'OCCUPIED',
      currentOrderId: m.orderId,
    })
  })

  it.each([
    ['repetido', false],
    ['repetido que otra petición acababa de guardar', true],
  ])('la llave en el campo directo, detrás del acuse %s de su efectivo, es una cuenta que nadie conoce', async (_cual, tarde) => {
    const m = await mesa()
    await rechazar(m, separar(m))
    const cobro = { ...cobrar(m.llave), seq: 1 }
    await subirUno(m, cobro)
    // La primera búsqueda todavía no lo ve; lo encuentra la que protege la secuencia del aparato.
    if (tarde) jest.spyOn(prisma.posSyncIntent, 'findUnique').mockResolvedValueOnce(null)
    const [repetido, conLaLlave, desconocida, liberar] = await subir(m, [
      cobro,
      { ...intento('CANCEL_ORDER', { orderId: m.llave }), seq: 2 },
      { ...intento('CANCEL_ORDER', { orderId: randomUUID() }), seq: 3 },
      { ...intento('CLEAR_TABLE', { tableId: m.tableId, orderId: m.llave }), seq: 4 },
    ])
    expect(repetido).toMatchObject({ status: 'ACKED', result: { orderId: m.orderId } })
    expect(conLaLlave).toEqual({ ...desconocida, id: conLaLlave.id })
    expect(liberar).toMatchObject({ status: 'ACKED', result: { mesaSinCambios: true } })
    expect((await cuenta(m.orderId)).status).toBe('PENDING')
  })

  it('separarla, dividirla por asiento o deshacerla también dice qué revisar; una referencia que nadie conoce, lo de siempre', async () => {
    const m = await mesa()
    await rechazar(m, separar(m))
    const mensajes = async (localOrderId: string) =>
      (
        await subir(m, [
          intento('SPLIT_ORDER', { localOrderId, itemRefs: [{ id: m.pozole }], newLocalOrderId: randomUUID() }),
          intento('SPLIT_BY_SEAT', { localOrderId }),
          intento('MERGE_ORDERS', { orderId: m.orderId, sourceLocalOrderId: localOrderId, porCuenta: true, deshacerSeparacion: true }),
          intento('CANCEL_ORDER', { localOrderId }),
        ])
      ).map(a => [a.status, a.errorCode, a.message])

    expect(await mensajes(m.llave)).toEqual(Array(4).fill(['REJECTED', 'INVALID_PAYLOAD', NO_SE_CREO]))
    expect(await mensajes(randomUUID())).toEqual([
      ['REJECTED', 'INVALID_PAYLOAD', 'SPLIT_ORDER requiere orderId/localOrderId'],
      ['REJECTED', 'INVALID_PAYLOAD', 'SPLIT_BY_SEAT requiere orderId/localOrderId'],
      ['REJECTED', 'INVALID_PAYLOAD', 'MERGE_ORDERS requiere el cheque destino y el origen (orderId/localOrderId)'],
      ['REJECTED', 'INVALID_PAYLOAD', 'CANCEL_ORDER requiere orderId/localOrderId'],
    ])
  })
})

describe('El efectivo de una separación rechazada va a donde están sus productos (S13, hz:14c40593:D4)', () => {
  const pedir = (m: Mesa, itemRefs: unknown[], llave = m.llave, origen: Record<string, string> = { orderId: m.orderId }) =>
    intento('SPLIT_ORDER', { ...origen, itemRefs, newLocalOrderId: llave })

  it('se los llevaron después del rechazo: el efectivo y una ronda de esa llave caen con ellos', async () => {
    const m = await mesa()
    const separacion = separar(m)
    await rechazar(m, separacion)
    const deB = await llevarse(m, m.refresco, m.pozole)
    for (const toque of [agregarCafe(m.llave), cobrar(m.llave)]) {
      expect(await subirUno(m, toque)).toMatchObject({ status: 'ACKED', result: { orderId: deB } })
    }
    expect(await cafes(m)).toEqual([deB])
    expect(await cobros(m)).toEqual([[deB, 128.7]])
    // Lo que se guardó para encontrarlos no sale en el acuse repetido del rechazo.
    const repetido = await subirUno(m, separacion)
    expect(repetido).toMatchObject({ status: 'REJECTED', errorCode: 'PERMISSION_DENIED' })
    expect(repetido.result).toBeUndefined()
  })

  it('la tableta los nombra como los conocía antes de subirlos (`externalId`): igual', async () => {
    const m = await mesa()
    const externalId = randomUUID()
    await prisma.orderItem.update({ where: { id: m.refresco }, data: { externalId } })
    await rechazar(m, pedir(m, [{ externalId }, m.pozole]))
    const deB = await llevarse(m, m.refresco, m.pozole)
    expect(await subirUno(m, cobrar(m.llave))).toMatchObject({ status: 'ACKED', result: { orderId: deB } })
  })

  it('la otra tableta ya los cobró: queda con ellos y el vigilante ve que se cobraron dos veces', async () => {
    const m = await mesa()
    const deB = await llevarse(m, m.refresco)
    await subirUno(m, intento('PAY_CASH', { orderId: deB, amountCents: 3_960 }))
    const [separada, cobrada] = await subir(m, [pedir(m, [m.refresco]), cobrar(m.llave, 3_960)])
    expect(separada.status).toBe('REJECTED')
    expect(cobrada).toMatchObject({ status: 'ACKED', result: { orderId: deB } })
    await vigilar(m)
    expect((await casos(m)).map(c => [c.category, (c.expectedState as { orderId: string }).orderId, c.amount?.toFixed(2)])).toEqual([
      ['WATCHDOG_OVERPAYMENT', deB, '39.60'],
    ])
  })

  it('dos separaciones seguidas rechazadas: cada efectivo busca los productos de la suya', async () => {
    const m = await mesa()
    const segunda = randomUUID()
    await rechazar(m, separar(m), pedir(m, [m.pozole], segunda, { localOrderId: m.llave }))
    const deB = await llevarse(m, m.pozole)
    expect(await subirUno(m, cobrar(segunda, 8_910))).toMatchObject({ status: 'ACKED', result: { orderId: deB } })
    // Los de la primera ya no están juntos: «Mesa 4», como antes.
    expect(await subirUno(m, cobrar(m.llave, 3_960))).toMatchObject({ status: 'ACKED', result: { orderId: m.orderId } })
  })

  it.each<[string, (m: Mesa) => Promise<unknown>]>([
    ['quedaron repartidos en dos cuentas', m => llevarse(m, m.refresco)],
    [
      'uno ya se borró',
      async m => {
        await llevarse(m, m.refresco, m.pozole)
        await prisma.orderItem.delete({ where: { id: m.refresco } })
      },
    ],
    [
      'la separación se rechazó antes de este cambio y no guardó cuáles eran',
      async m => {
        await prisma.posSyncIntent.updateMany({
          where: { venueId: m.venueId, localRefCreado: m.llave },
          data: { resultJson: Prisma.DbNull },
        })
        await llevarse(m, m.refresco, m.pozole)
      },
    ],
  ])('%s: «Mesa 4», como antes', async (_que, despues) => {
    const m = await mesa()
    await rechazar(m, separar(m))
    await despues(m)
    expect(await subirUno(m, cobrar(m.llave))).toMatchObject({ status: 'ACKED', result: { orderId: m.orderId } })
    expect(await cobros(m)).toEqual([[m.orderId, 128.7]])
  })
})

describe('Las cuentas se juntaron mientras el dinero viajaba: sigue a sus productos (S7, hz:14c40593:D4)', () => {
  const DESHACER = { porCuenta: true, deshacerSeparacion: true } as const

  /** Las puertas del efectivo ya cobrado sin red: `PAY_CASH` y `POST /orders/:id/pay` con `isOfflineReplay` (la red se cayó a medio cobro). */
  type Puerta = (m: Mesa, nueva: string, cents: number, id: string) => Promise<Record<string, unknown>>
  const porLaCola = async (m: Mesa, cual: { orderId: string } | { localOrderId: string }, amountCents: number, id: string) => {
    const ack = await subirUno(m, { id, type: 'PAY_CASH', payload: { ...cual, amountCents } })
    expect(ack).toMatchObject({ status: 'ACKED' })
    return ack.result!
  }
  const porPay: Puerta = async (m, nueva, amount, id) => ({
    ...(await payCashOrder(m.venueId, nueva, { amount, staffId: m.staffId, idempotencyKey: id, isOfflineReplay: true })),
  })
  const PUERTAS: Array<[string, Puerta]> = [
    ['la cola, por la llave', (m, _nueva, cents, id) => porLaCola(m, { localOrderId: m.llave }, cents, id)],
    ['la cola, por el id', (m, orderId, cents, id) => porLaCola(m, { orderId }, cents, id)],
    ['«/pay»', porPay],
  ]

  async function deshecha(opciones?: Parameters<typeof mesa4>[0]) {
    const m = await mesa(opciones)
    const nueva = await separarDirecto(m)
    await mergeOrders(m.venueId, m.orderId, nueva, m.staffId, DESHACER)
    return { m, nueva }
  }
  /** Cómo se juntó «Mesa 4 - 2», cuánto le cobraron antes y en qué cuenta quedaron sus productos. */
  const UNIONES: Array<[string, () => Promise<{ m: Mesa; nueva: string; cents: number; final: string }>]> = [
    [
      'deshicieron la separación',
      async () => {
        const { m, nueva } = await deshecha()
        return { m, nueva, cents: 12_870, final: m.orderId }
      },
    ],
    [
      'las juntaron con «Fusionar cuentas» después de pedir algo más',
      async () => {
        const m = await mesa()
        const nueva = await separarDirecto(m)
        await ronda(m.venueId, nueva, ['Café', 35])
        const cents = Math.round(Number((await dinero(nueva)).total) * 100)
        await mergeOrders(m.venueId, m.orderId, nueva, m.staffId)
        return { m, nueva, cents, final: m.orderId }
      },
    ],
    [
      'la deshicieron y luego «Mesa 4» se juntó con otra cuenta',
      async () => {
        const { m, nueva } = await deshecha({ conCupon: false })
        const { id: final } = await tercera(m, 60)
        await mergeOrders(m.venueId, final, m.orderId, m.staffId)
        return { m, nueva, cents: 14_300, final }
      },
    ],
    [
      '🔴 la deshicieron y otra tablet volvió a separar lo mismo',
      async () => {
        const { m, nueva } = await deshecha()
        return { m, nueva, cents: 12_870, final: await llevarse(m, m.refresco, m.pozole) }
      },
    ],
    [
      '🔴 la deshicieron, cancelaron el Refresco y volvieron a separar el Pozole: lo que queda de ella',
      async () => {
        const { m, nueva } = await deshecha()
        await prisma.orderItem.delete({ where: { id: m.refresco } })
        await recalcular(m.orderId)
        return { m, nueva, cents: 12_870, final: await llevarse(m, m.pozole) }
      },
    ],
    [
      'la deshicieron y cancelaron todo lo que se había llevado: va a «Mesa 4»',
      async () => {
        const { m, nueva } = await deshecha()
        await prisma.orderItem.deleteMany({ where: { id: { in: [m.refresco, m.pozole] } } })
        await recalcular(m.orderId)
        return { m, nueva, cents: 12_870, final: m.orderId }
      },
    ],
    [
      'la deshicieron y otra tablet separó sólo una parte: ya no hay una cuenta con todo, así que va a «Mesa 4»',
      async () => {
        const { m, nueva } = await deshecha()
        await llevarse(m, m.refresco)
        return { m, nueva, cents: 12_870, final: m.orderId }
      },
    ],
  ]
  const rastro = (m: Mesa, action: string) =>
    prisma.activityLog.findMany({
      where: { venueId: m.venueId, action },
      select: { entity: true, entityId: true, staffId: true, data: true },
      take: 5,
    })
  const folio = async (id: string) => (await prisma.order.findUniqueOrThrow({ where: { id }, select: { orderNumber: true } })).orderNumber

  it.each(UNIONES.flatMap(([como, juntar]) => PUERTAS.map(([puerta, mandar]) => ({ como, juntar, puerta, mandar }))))(
    '$como: su efectivo, por $puerta, se cobra donde quedaron sus productos, una sola vez',
    async ({ juntar, mandar }) => {
      const { m, nueva, cents, final } = await juntar()
      const seDebe = Number((await dinero(final)).total)
      const cuentaAparte = { orderId: final, orderNumber: await folio(final) }
      const id = randomUUID()

      // La respuesta nombra la cuenta que pidió el aparato y, aparte, donde quedó; perdida y reenviada, contesta lo mismo.
      const primera = await mandar(m, nueva, cents, id)
      expect(primera).toMatchObject({ orderId: nueva, cuentaAparte })
      expect(await mandar(m, nueva, cents, id)).toMatchObject({ orderId: nueva, cuentaAparte, paymentId: primera.paymentId })

      expect(await cobros(m)).toEqual([[final, cents / 100]])
      expect(Number((await cuenta(final)).remainingBalance)).toBeCloseTo(Math.max(0, seDebe - cents / 100), 2)
      expect((await cuenta(nueva)).status).toBe('CANCELLED')
      expect(Number((await dinero(nueva)).total)).toBe(0)
      expect(await rastro(m, 'ORDER_REOPENED_BY_CAPTURED_PAYMENT')).toEqual([])
      expect(await rastro(m, 'COBRO_EN_CUENTA_JUNTADA')).toEqual([
        {
          entity: 'Order',
          entityId: final,
          staffId: m.staffId,
          data: { cuentaPedida: nueva, paymentId: primera.paymentId, importe: cents / 100 },
        },
      ])
    },
  )

  /** Se juntan justo cuando `mandar` ya leyó la cuenta y espera su candado. */
  async function mientrasSeJuntan(m: Mesa, nueva: string, mandar: () => Promise<unknown>) {
    const { espera: adentro, seguir: avisar } = pausa()
    const { espera, seguir } = pausa()
    const union = prisma.$transaction(
      async tx => {
        await mergeOrdersInTransaction(tx as TxConReintento, m.venueId, m.orderId, nueva, m.staffId, DESHACER)
        avisar()
        await espera
      },
      { timeout: 30_000 },
    )
    await Promise.race([adentro, union])
    const mandado = mandar()
    await hastaQueAlguienEspere()
    seguir()
    await union
    return mandado
  }

  it.each(PUERTAS)('se juntan justo antes de tomar la cuenta: queda en «Mesa 4» y «Mesa 4 - 2» no revive (%s)', async (_puerta, mandar) => {
    const m = await mesa()
    const nueva = await separarDirecto(m)
    const cobro = await mientrasSeJuntan(m, nueva, () => mandar(m, nueva, 12_870, randomUUID()))

    expect(cobro).toMatchObject({ orderId: nueva, cuentaAparte: { orderId: m.orderId } })
    expect(await cobros(m)).toEqual([[m.orderId, 128.7]])
    expect((await cuenta(nueva)).status).toBe('CANCELLED')
    expect(await rastro(m, 'COBRO_EN_CUENTA_JUNTADA')).toHaveLength(1)
  })

  it('«Mesa 4» ya se había cobrado completa: el efectivo queda ahí y el vigilante ve los $128.70 de más', async () => {
    const { m, nueva } = await deshecha()
    expect(await subirUno(m, intento('PAY_CASH', { orderId: m.orderId, amountCents: 24_750 }))).toMatchObject({ status: 'ACKED' })
    expect(await subirUno(m, cobrar(m.llave))).toMatchObject({
      status: 'ACKED',
      result: { orderId: nueva, cuentaAparte: { orderId: m.orderId } },
    })
    expect(await cobros(m)).toEqual([
      [m.orderId, 247.5],
      [m.orderId, 128.7],
    ])
    await vigilar(m)
    expect((await casos(m)).map(c => [c.category, (c.expectedState as { orderId: string }).orderId, c.amount?.toFixed(2)])).toEqual([
      ['WATCHDOG_OVERPAYMENT', m.orderId, '128.70'],
    ])
  })

  it.each(PUERTAS)('volvieron a separar lo mismo y esa cuenta ya está cobrada: queda ahí y el vigilante lo ve (%s)', async (_p, mandar) => {
    const { m, nueva } = await deshecha()
    const otra = await llevarse(m, m.refresco, m.pozole)
    await porPay(m, otra, 12_870, randomUUID())
    expect(await mandar(m, nueva, 12_870, randomUUID())).toMatchObject({ orderId: nueva, cuentaAparte: { orderId: otra } })
    expect(await cobros(m)).toEqual([
      [otra, 128.7],
      [otra, 128.7],
    ])
    await vigilar(m)
    expect((await casos(m)).map(c => [c.category, c.amount?.toFixed(2)])).toEqual([['WATCHDOG_OVERPAYMENT', '128.70']])
  })

  it('🔴 la versión que leyó era de «Mesa 4 - 2»: no se compara con la de «Mesa 4», y lo que separaron después sigue aparte', async () => {
    const enPay = (m: Mesa, nueva: string, version: number) =>
      payCashOrder(m.venueId, nueva, {
        amount: 12_870,
        staffId: m.staffId,
        idempotencyKey: randomUUID(),
        isOfflineReplay: true,
        loQueVio: { version, aparato: null },
      })
    const enCola = (m: Mesa, orderId: string, versionVista: number) =>
      subirUno(m, intento('PAY_CASH', { orderId, amountCents: 12_870, versionVista }))
    for (const cobra of [enPay, enCola]) {
      const { m, nueva } = await deshecha()
      const { version } = await dinero(nueva)
      const deOtros = await llevarse(m, m.refresco, m.tacos)
      await cobra(m, nueva, version)
      expect(await cobros(m)).toEqual([[m.orderId, 128.7]])
      expect(Number((await dinero(deOtros)).total)).toBe(158.4)
    }
  })

  it('si ese cobro ya estaba registrado, manda la cuenta donde está: se contesta ahí y no se cobra otra vez', async () => {
    // Uno de antes de este cambio, que revivió la que se juntó; y otro en una cuenta que después también se juntó.
    for (const [cual, conAparte] of [
      ['la que se juntó', false],
      ['la de en medio', true],
    ] as const) {
      const m = await mesa({ conCupon: false })
      const nueva = await separarDirecto(m)
      const suya = conAparte ? m.orderId : nueva
      const id = randomUUID()
      const { paymentId } = await porPay(m, suya, 14_300, id)
      const { id: otra } = await tercera(m, 60)
      await prisma.order.update({ where: { id: nueva }, data: { mergedIntoOrderId: m.orderId } })
      await prisma.order.update({ where: { id: m.orderId }, data: { mergedIntoOrderId: otra } })

      const otraVez = await porPay(m, nueva, 14_300, id)
      expect({ cual, ...otraVez }).toMatchObject({ cual, orderId: nueva, paymentId })
      expect(otraVez.cuentaAparte).toEqual(conAparte ? { orderId: m.orderId, orderNumber: await folio(m.orderId) } : undefined)
      expect(await cobros(m)).toEqual([[suya, 143]])
    }
  })

  it('ya quedó en «Mesa 4» y después sus productos cambiaron de cuenta: el reenvío contesta el mismo pago', async () => {
    const { m, nueva } = await deshecha()
    const id = randomUUID()
    const { paymentId } = await porPay(m, nueva, 12_870, id)
    const { id: otra } = await tercera(m, 60)
    await prisma.orderItem.updateMany({ where: { id: { in: [m.refresco, m.pozole] } }, data: { orderId: otra } })
    expect(await porPay(m, nueva, 12_870, id)).toMatchObject({ orderId: nueva, paymentId, cuentaAparte: { orderId: m.orderId } })
    expect(await cobros(m)).toEqual([[m.orderId, 128.7]])
  })

  it('lo que no cambia: el efectivo en vivo y un $0 sobre la que se juntó', async () => {
    const { m, nueva } = await deshecha()
    const enVivo = { amount: 12_870, staffId: m.staffId, idempotencyKey: randomUUID() }
    await expect(payCashOrder(m.venueId, nueva, enVivo)).rejects.toMatchObject({
      statusCode: 400,
      message: 'Esta cuenta ya se juntó con otra. Búscala en el plano de mesas y sigue ahí.',
    })
    // Cerrar en $0 una que era toda de cortesía no es dinero cobrado: no toca «Mesa 4» ni se rechaza por lo que ella debe.
    await prisma.order.update({ where: { id: nueva }, data: { remainingBalance: 0 } })
    expect(await subirUno(m, cobrar(m.llave, 0))).toMatchObject({ status: 'ACKED', result: { orderId: nueva } })
    expect(await cobros(m).then(filas => filas.filter(([orden]) => orden === m.orderId))).toEqual([])
    expect((await cuenta(m.orderId)).paymentStatus).toBe('PENDING')
  })

  describe('lo que la caja registra en vivo y ya se cobró por otro lado', () => {
    type Medio = Pick<CashPaymentInput, 'method' | 'externalSource' | 'tenderTypeId' | 'tenderRevision'>
    const registrar = (m: Mesa, orderId: string, id: string, medio: Medio, mas: Partial<CashPaymentInput> = {}) =>
      payCashOrder(m.venueId, orderId, { amount: 12_870, staffId: m.staffId, idempotencyKey: id, ...medio, ...mas })
    const propia = async (m: Mesa, countsAsPhysicalCash: boolean): Promise<Medio> => {
      const suya = { name: 'Vale', countsAsPhysicalCash, captureTip: false, satFormaPago: '01' }
      const { id, revision } = await createTenderType(m.venueId, suya, m.staffId)
      return { tenderTypeId: id, tenderRevision: revision }
    }
    const TRANSFERENCIA: Medio = { method: 'BANK_TRANSFER' }

    it.each<[string, (m: Mesa) => Promise<Medio>]>([
      ['una transferencia', async () => TRANSFERENCIA],
      ['una tarjeta de otra terminal', async () => ({ method: 'CREDIT_CARD', externalSource: 'OTRA_TERMINAL' })],
      ['una forma de pago externa', m => propia(m, false)],
    ])('%s: queda en «Mesa 4», una sola vez, y «Mesa 4 - 2» sigue juntada', async (_medio, con) => {
      const { m, nueva } = await deshecha()
      const [medio, id] = [await con(m), randomUUID()]
      const primera = await registrar(m, nueva, id, medio)
      expect(primera).toMatchObject({ orderId: nueva, cuentaAparte: { orderId: m.orderId, orderNumber: await folio(m.orderId) } })
      // La respuesta se perdió: la repite en vivo y después por su cola, con la misma llave.
      for (const otraVez of [{}, { isOfflineReplay: true }]) {
        expect(await registrar(m, nueva, id, medio, otraVez)).toMatchObject({ orderId: nueva, paymentId: primera.paymentId })
      }

      expect(await cobros(m)).toEqual([[m.orderId, 128.7]])
      expect(Number((await cuenta(m.orderId)).remainingBalance)).toBeCloseTo(118.8, 2)
      const juntada = await prisma.order.findUniqueOrThrow({ where: { id: nueva }, select: { status: true, mergedIntoOrderId: true } })
      expect(juntada).toEqual({ status: 'CANCELLED', mergedIntoOrderId: m.orderId })
      expect(await rastro(m, 'ORDER_REOPENED_BY_CAPTURED_PAYMENT')).toEqual([])
      expect(await rastro(m, 'COBRO_EN_CUENTA_JUNTADA')).toHaveLength(1)
    })

    it('se juntan justo antes de tomar la cuenta: queda en «Mesa 4» y «Mesa 4 - 2» no revive', async () => {
      const m = await mesa()
      const nueva = await separarDirecto(m)
      const cobro = await mientrasSeJuntan(m, nueva, () => registrar(m, nueva, randomUUID(), TRANSFERENCIA))
      expect(cobro).toMatchObject({ orderId: nueva, cuentaAparte: { orderId: m.orderId } })
      expect(await cobros(m)).toEqual([[m.orderId, 128.7]])
      expect((await cuenta(nueva)).status).toBe('CANCELLED')
    })

    it('una forma de pago propia que cuenta como efectivo se rechaza, como el efectivo', async () => {
      const { m, nueva } = await deshecha()
      await expect(registrar(m, nueva, randomUUID(), await propia(m, true))).rejects.toMatchObject({
        statusCode: 400,
        message: 'Esta cuenta ya se juntó con otra. Búscala en el plano de mesas y sigue ahí.',
      })
      expect(await cobros(m)).toEqual([])
    })

    it('«Mesa 4» ya está cobrada: el rechazo de siempre, y no se escribe nada', async () => {
      const { m, nueva } = await deshecha()
      expect(await subirUno(m, intento('PAY_CASH', { orderId: m.orderId, amountCents: 24_750 }))).toMatchObject({ status: 'ACKED' })
      await expect(registrar(m, nueva, randomUUID(), TRANSFERENCIA)).rejects.toMatchObject({
        statusCode: 400,
        message: 'Order is already paid',
      })
      expect(await cobros(m)).toEqual([[m.orderId, 247.5]])
      expect((await cuenta(nueva)).status).toBe('CANCELLED')
      expect(await rastro(m, 'COBRO_EN_CUENTA_JUNTADA')).toEqual([])
    })
  })

  it('no avisa una diferencia que no existe: lo que el aparato esperaba era el saldo de «Mesa 4 - 2»; el dinero de más sí se avisa', async () => {
    const avisos = (m: Mesa) =>
      jest
        .mocked(logAction)
        .mock.calls.map(([aviso]) => aviso)
        .filter(a => a.venueId === m.venueId && ['COBRO_SIN_RED_CON_DIFERENCIA', 'VENTA_SIN_RED_PRECIO_CAMBIADO'].includes(a.action))
        .map(a => [a.action, (a.data as { motivo?: string }).motivo])
    const deLaTerminal = async ({ m, nueva }: { m: Mesa; nueva: string }) => {
      const cobro = {
        amount: 12_870,
        staffId: m.staffId,
        idempotencyKey: randomUUID(),
        isOfflineReplay: true,
        terminalSerialNumber: 'TERMINAL-1',
        saldoEsperadoSinRed: { antesCents: 12_870, deviceId: 'terminal-1' },
      }
      await payCashOrder(m.venueId, nueva, cobro)
      await payCashOrder(m.venueId, nueva, cobro) // el reintento también avisa
    }
    const abierta = await deshecha()
    const pagada = await deshecha()
    await subirUno(pagada.m, intento('PAY_CASH', { orderId: pagada.m.orderId, amountCents: 24_750 }))
    await deLaTerminal(abierta)
    await deLaTerminal(pagada)

    // Los avisos salen después de contestar: cuando llega el de la segunda, el de la primera ya habría salido.
    for (let i = 0; i < 50 && avisos(pagada.m).length === 0; i += 1) await new Promise(seguir => setTimeout(seguir, 100))
    expect([...new Set(avisos(pagada.m).map(String))]).toEqual(['VENTA_SIN_RED_PRECIO_CAMBIADO,se registraron $128.70 de más'])
    expect(await rastro(pagada.m, 'SOBREPAGO_DETECTADO')).toHaveLength(1)
    expect(avisos(abierta.m)).toEqual([])
    expect(await rastro(abierta.m, 'COBRO_EN_CUENTA_JUNTADA')).toHaveLength(1)
  })

  describe('una ronda de la que se juntó', () => {
    const serviceCourse = { id: 'immediate', label: 'Inmediato', kind: 'IMMEDIATE', preparationVersion: 1 }
    const tacosDe = (m: Mesa) =>
      prisma.orderItem.findMany({ where: { order: { venueId: m.venueId }, productName: 'Tacos', id: { not: m.tacos } }, take: 5 })
    const comandasDe = (toque: SyncIntentInput) =>
      prisma.kdsOrder.findMany({ where: { sourceKey: { startsWith: `round:${toque.id}:` } }, select: { orderId: true }, take: 5 })
    async function deTacos(m: Mesa, cual: Record<string, string>) {
      const productId = await delCatalogo(m.venueId, m.tacos, 'Tacos', 120)
      return intento('ADD_ITEMS', { ...cual, items: [{ productId, quantity: 1, serviceCourse }] })
    }

    it.each([
      ['la llave', (m: Mesa) => ({ localOrderId: m.llave })],
      ['el id', (_m: Mesa, orderId: string) => ({ orderId })],
    ])('por %s: sus productos van a «Mesa 4», con una sola comanda, y reenviada no se repite', async (_por, cual) => {
      const { m, nueva } = await deshecha()
      const toque = await deTacos(m, cual(m, nueva))
      const primera = await subirUno(m, toque)
      const { version, total } = await dinero(m.orderId)
      expect(primera).toMatchObject({
        status: 'ACKED',
        result: {
          orderId: nueva,
          total: 0,
          cuentaAparte: { orderId: m.orderId, orderNumber: await folio(m.orderId), version, total: Number(total) },
        },
      })
      // El reenvío con su acuse guardado, y el de una ronda que la ruta con red ya había guardado (no hay acuse de la cola).
      expect(await subirUno(m, toque)).toEqual(primera)
      await prisma.posSyncIntent.deleteMany({ where: { venueId: m.venueId, idempotencyKey: toque.id } })
      expect(await subirUno(m, toque)).toMatchObject({ status: 'ACKED', result: { orderId: nueva } })

      expect((await tacosDe(m)).map(r => r.orderId)).toEqual([m.orderId])
      expect(await comandasDe(toque)).toEqual([{ orderId: m.orderId }])
      expect((await cuenta(nueva)).status).toBe('CANCELLED')
    })

    it('🔴 la deshicieron y otra tablet volvió a separar lo mismo: entra donde están hoy esos productos', async () => {
      const { m, nueva } = await deshecha()
      const otra = await llevarse(m, m.refresco, m.pozole)
      const toque = await deTacos(m, { localOrderId: m.llave })
      expect(await subirUno(m, toque)).toMatchObject({ status: 'ACKED', result: { orderId: nueva, cuentaAparte: { orderId: otra } } })
      expect((await tacosDe(m)).map(r => r.orderId)).toEqual([otra])
      expect(await comandasDe(toque)).toEqual([{ orderId: otra }])
    })

    it('se juntan justo antes de tomar la cuenta: entra en «Mesa 4», no se rechaza', async () => {
      const m = await mesa()
      const toque = await deTacos(m, { localOrderId: m.llave })
      const nueva = await separarDirecto(m)

      expect(await mientrasSeJuntan(m, nueva, () => subirUno(m, toque))).toMatchObject({
        status: 'ACKED',
        result: { orderId: nueva, cuentaAparte: { orderId: m.orderId } },
      })
      expect((await tacosDe(m)).map(r => r.orderId)).toEqual([m.orderId])
    })

    it('«Mesa 4» ya está cobrada: va a la cuenta aparte de siempre, y la respuesta nombra la que pidió el aparato', async () => {
      const { m, nueva } = await deshecha()
      expect(await subirUno(m, intento('PAY_CASH', { orderId: m.orderId, amountCents: 24_750 }))).toMatchObject({ status: 'ACKED' })
      const toque = await deTacos(m, { localOrderId: m.llave })
      const [servida, cobrada] = await subir(m, [toque, cobrar(m.llave, 12_000)])
      const aparte = await prisma.order.findFirstOrThrow({
        where: { venueId: m.venueId, rondaTardiaDeId: m.orderId },
        select: { id: true },
      })
      expect(servida).toMatchObject({ status: 'ACKED', result: { orderId: nueva, cuentaAparte: { orderId: aparte.id, total: 120 } } })
      expect((await tacosDe(m)).map(r => r.orderId)).toEqual([aparte.id])
      // Y su efectivo sigue a su ronda, no a la que ya estaba cobrada.
      expect(cobrada).toMatchObject({ status: 'ACKED', result: { orderId: nueva, cuentaAparte: { orderId: aparte.id } } })
      expect(await cobros(m)).toEqual([
        [m.orderId, 247.5],
        [aparte.id, 120],
      ])
    })
  })
})

describe('Tres comensales sin red: todo lo que mandó la tableta llega en un solo envío (hz:14c40593:D4)', () => {
  const SIN_PERMISO = 'No tienes permiso para reproducir SPLIT_ORDER.'

  const separarSolo = (m: Mesa, renglon: string, llave: string) =>
    intento('SPLIT_ORDER', { orderId: m.orderId, itemRefs: [{ id: renglon }], newLocalOrderId: llave })
  /** El efectivo de una cuenta, con lo que la tableta creía que debía, y su «Liberar mesa». */
  const cobrarYLiberar = (m: Mesa, cual: { orderId: string } | { localOrderId: string }, cents: number) => [
    intento('PAY_CASH', { ...cual, amountCents: cents, tipCents: 0, expectedBalanceBeforeCents: cents }),
    intento('CLEAR_TABLE', { tableId: m.tableId, ...cual }),
  ]
  /** Pozole ($89.10) y Refresco ($39.60), cada uno en su cuenta; Tacos ($118.80) se queda en «Mesa 4». */
  const tresComensales = (m: Mesa) => {
    const delRefresco = randomUUID()
    return [
      separarSolo(m, m.pozole, m.llave),
      ...cobrarYLiberar(m, { localOrderId: m.llave }, 8_910),
      separarSolo(m, m.refresco, delRefresco),
      ...cobrarYLiberar(m, { localOrderId: delRefresco }, 3_960),
      ...cobrarYLiberar(m, { orderId: m.orderId }, 11_880),
    ]
  }

  /** Lo sube todo junto y dice cómo quedó: qué hay que revisar, los cobros, cada cuenta (pago, total, cobrado, saldo) y la mesa. */
  async function subirTodo(m: Mesa, toques: SyncIntentInput[], sinPermiso?: SyncIntentInput) {
    const acks = await subir(m, toques, i => i.id !== sinPermiso?.id)
    // Un rechazo no corta el envío: cada toque tiene su acuse.
    expect(acks.map(a => a.id)).toEqual(toques.map(t => t.id))
    const cuentas = await prisma.order.findMany({
      where: { venueId: m.venueId, status: { not: 'CANCELLED' } },
      orderBy: { createdAt: 'asc' },
      take: 5,
    })
    return {
      porRevisar: acks.flatMap((a, i) => (a.status === 'ACKED' ? [] : [[toques[i].type, a.message]])),
      cobros: (await cobros(m)).map(([, pesos]) => pesos),
      cuentas: cuentas.map(o => [o.paymentStatus, ...[o.total, o.paidAmount, o.remainingBalance].map(Number)]),
      mesa: (await prisma.table.findUniqueOrThrow({ where: { id: m.tableId } })).status,
      // `COBRO_SIN_RED_CON_DIFERENCIA`: lo que la tableta creía que debía la cuenta y lo que de verdad debía.
      conOtroSaldo: jest
        .mocked(logAction)
        .mock.calls.filter(([l]) => l.venueId === m.venueId && l.action === 'COBRO_SIN_RED_CON_DIFERENCIA')
        .map(([l]) => l.data as { saldoEsperado: number; saldoDelServidor: number })
        .map(d => [d.saldoEsperado, d.saldoDelServidor]),
    }
  }

  it('cada cuenta queda pagada por lo suyo, la mesa libre, nada por revisar y el vigilante sin casos', async () => {
    const m = await mesa()
    expect(await subirTodo(m, tresComensales(m))).toEqual({
      porRevisar: [],
      cobros: [89.1, 39.6, 118.8],
      cuentas: [
        ['PAID', 118.8, 118.8, 0],
        ['PAID', 89.1, 89.1, 0],
        ['PAID', 39.6, 39.6, 0],
      ],
      mesa: 'AVAILABLE',
      conOtroSaldo: [],
    })
    await esperarSinCasos(m)
  })

  it('la segunda separación se rechaza y sus productos siguen en «Mesa 4»: $247.50 en dos cuentas exactas', async () => {
    const m = await mesa()
    const toques = tresComensales(m)
    expect(await subirTodo(m, toques, toques[3])).toEqual({
      porRevisar: [['SPLIT_ORDER', SIN_PERMISO]],
      cobros: [89.1, 39.6, 118.8],
      cuentas: [
        ['PAID', 158.4, 158.4, 0],
        ['PAID', 89.1, 89.1, 0],
      ],
      mesa: 'AVAILABLE',
      conOtroSaldo: [[39.6, 158.4]],
    })
  })

  it('otro aparato se llevó el Refresco: su efectivo lo sigue, las tres cuentas quedan exactas y el vigilante sin casos (S13)', async () => {
    const m = await mesa()
    await splitOrderItems(m.venueId, m.orderId, [m.refresco], m.staffId, { newLocalOrderId: randomUUID() })
    expect(await subirTodo(m, tresComensales(m))).toEqual({
      porRevisar: [['SPLIT_ORDER', itemsSinResolver().message]],
      cobros: [89.1, 39.6, 118.8],
      cuentas: [
        ['PAID', 118.8, 118.8, 0],
        ['PAID', 39.6, 39.6, 0],
        ['PAID', 89.1, 89.1, 0],
      ],
      mesa: 'AVAILABLE',
      conOtroSaldo: [],
    })
    await esperarSinCasos(m)
  })

  it('en cadena: se rechaza la primera, su efectivo es un abono de «Mesa 4» y con abono la segunda tampoco se separa', async () => {
    const m = await mesa()
    const toques = tresComensales(m)
    expect(await subirTodo(m, toques, toques[0])).toEqual({
      porRevisar: [
        ['SPLIT_ORDER', SIN_PERMISO],
        ['SPLIT_ORDER', CUENTA_CON_COBRO_SIN_SEPARAR],
      ],
      cobros: [89.1, 39.6, 118.8],
      cuentas: [['PAID', 247.5, 247.5, 0]],
      mesa: 'AVAILABLE',
      conOtroSaldo: [
        [89.1, 247.5],
        [39.6, 158.4],
      ],
    })
  })

  it('«Mesa 4» se cobró primero y la separación se rechaza: la mesa se libera con el último efectivo', async () => {
    const m = await mesa()
    const toques = [
      separarSolo(m, m.pozole, m.llave),
      ...cobrarYLiberar(m, { orderId: m.orderId }, 15_840),
      ...cobrarYLiberar(m, { localOrderId: m.llave }, 8_910),
    ]
    expect(await subirTodo(m, toques, toques[0])).toEqual({
      porRevisar: [
        ['SPLIT_ORDER', SIN_PERMISO],
        ['CLEAR_TABLE', expect.stringContaining('Cannot clear table with unpaid order')],
      ],
      cobros: [158.4, 89.1],
      cuentas: [['PAID', 247.5, 247.5, 0]],
      mesa: 'AVAILABLE',
      conOtroSaldo: [[158.4, 247.5]],
    })
  })

  it('separar, deshacer, volver a separar y cobrar las dos: entra todo y suma $247.50', async () => {
    const m = await mesa()
    const otraVez = randomUUID()
    const deshacer = intento('MERGE_ORDERS', {
      orderId: m.orderId,
      sourceLocalOrderId: m.llave,
      porCuenta: true,
      deshacerSeparacion: true,
      esperado: { destino: { tableId: m.tableId }, origenes: [{ orderId: m.llave, tableId: m.tableId }] },
    })
    const toques = [
      separarSolo(m, m.pozole, m.llave),
      deshacer,
      separarSolo(m, m.pozole, otraVez),
      ...cobrarYLiberar(m, { localOrderId: otraVez }, 8_910),
      ...cobrarYLiberar(m, { orderId: m.orderId }, 15_840),
    ]
    expect(await subirTodo(m, toques)).toEqual({
      porRevisar: [],
      cobros: [89.1, 158.4],
      cuentas: [
        ['PAID', 158.4, 158.4, 0],
        ['PAID', 89.1, 89.1, 0],
      ],
      mesa: 'AVAILABLE',
      conOtroSaldo: [],
    })
  })
})

describe('El dinero de más lo abre el vigilante (R6-9)', () => {
  it('dos cobros tardíos de $100 sobre una cuenta ya pagada: la corrida del vigilante deja UN caso WATCHDOG_OVERPAYMENT de $200', async () => {
    const m = await mesa()
    await rechazar(m, separar(m))
    expect(await subirUno(m, intento('PAY_CASH', { orderId: m.orderId, amountCents: 24_750 }))).toMatchObject({ status: 'ACKED' })
    expect((await cuenta(m.orderId)).paymentStatus).toBe('PAID')
    for (const ack of await subir(m, [cobrar(m.llave, 10_000), cobrar(m.llave, 10_000)])) {
      expect(ack).toMatchObject({ status: 'ACKED', result: { orderId: m.orderId } })
    }
    expect(await casos(m)).toEqual([])
    for (let corrida = 0; corrida < 2; corrida += 1) {
      await vigilar(m)
      const abiertos = await casos(m)
      expect(abiertos.map(c => [c.category, c.amount?.toFixed(2)])).toEqual([['WATCHDOG_OVERPAYMENT', '200.00']])
    }
  })

  it('el efectivo tardío que encuentra sus productos no abre ningún caso de dinero, de ninguna categoría', async () => {
    // Cada camino del efectivo tardío: a la original, a la nueva y, si la deshicieron, otra vez a la original (por las dos colas).
    const rechazada = await mesa()
    await rechazar(rechazada, separar(rechazada))
    const aplicada = await mesa()
    await separarDirecto(aplicada)
    const deshechas = [await mesa(), await mesa()]
    const nuevas = await Promise.all(deshechas.map(separarDirecto))
    for (const [i, m] of deshechas.entries()) {
      await mergeOrders(m.venueId, m.orderId, nuevas[i], m.staffId, { porCuenta: true, deshacerSeparacion: true })
    }
    for (const m of [rechazada, aplicada, deshechas[0]]) expect(await subirUno(m, cobrar(m.llave))).toMatchObject({ status: 'ACKED' })
    const porPay = deshechas[1]
    await payCashOrder(porPay.venueId, nuevas[1], {
      amount: 12_870,
      staffId: porPay.staffId,
      idempotencyKey: randomUUID(),
      isOfflineReplay: true,
    })
    await esperarSinCasos(rechazada, aplicada, ...deshechas)
  })
})

describe('Cobraron la cuenta completa sin saber que otro aparato ya la había separado (S11)', () => {
  /** Lo que sabe el aparato que cobra: el saldo que vio y la versión de la cuenta en esa lectura (las apps instaladas no la mandan). */
  type Vio = { expectedBalanceBeforeCents?: unknown; versionVista?: unknown; cashRoundingCents?: number; cashRoundingMode?: string }
  type Envio = { id?: string; aparato?: string; headers?: Record<string, string> }
  type Cola = (m: Mesa, amountCents: number, vio?: Vio, envio?: Envio) => Promise<void>
  const mandar = (m: Mesa, deviceId: string, ...intents: SyncIntentInput[]) =>
    processIntents({ venueId: m.venueId, staffId: m.staffId, deviceId, intents, authorizeIntent: () => true })

  const porLaCola: Cola = async (m, amountCents, vio = {}, { id = randomUUID(), aparato = 'caja' } = {}) => {
    const [ack] = await mandar(m, aparato, { id, type: 'PAY_CASH', payload: { orderId: m.orderId, amountCents, ...vio } })
    expect(ack).toMatchObject({ status: 'ACKED', result: { orderId: m.orderId } })
  }
  /** Por su controlador: ahí se leen los campos y el aparato. */
  const porPay: Cola = async (m, amount, vio = {}, { id = randomUUID(), aparato = 'caja', headers = {} } = {}) => {
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn(), locals: {} }
    const next = jest.fn()
    const req = {
      params: { venueId: m.venueId, orderId: m.orderId },
      body: { amount, idempotencyKey: id, isOfflineReplay: true, ...vio },
      headers: { 'x-device-id': aparato, ...headers },
      authContext: { userId: m.staffId },
    }
    await payCash(req as unknown as Request, res as unknown as Response, next)
    expect(next.mock.calls).toEqual([])
    expect(res.json.mock.calls[0][0]).toMatchObject({ success: true, payment: { orderId: m.orderId } })
  }
  const COLAS: Array<[string, Cola]> = [
    ['la cola de mesas', porLaCola],
    ['«/pay»', porPay],
  ]

  /** Cómo quedó una cuenta: `juntada`, o lo que vale, lo que se le cobró y lo que pide. */
  const quedo = async (id: string) => {
    const o = await prisma.order.findUniqueOrThrow({ where: { id } })
    if (o.mergedIntoOrderId) return 'juntada'
    return { vale: Number(o.total), cobrado: Number(o.paidAmount), pide: Number(o.remainingBalance) }
  }
  const pagada = (pesos: number) => ({ vale: pesos, cobrado: pesos, pide: 0 })
  const sinCobrar = (pesos: number) => ({ vale: pesos, cobrado: 0, pide: pesos })
  const motivos = (m: Mesa) =>
    jest
      .mocked(logAction)
      .mock.calls.map(([l]) => l)
      .filter(l => l.venueId === m.venueId && l.action === 'ORDERS_MERGED')
      .map(l => [l.entityId, (l.data as { motivo?: string }).motivo])
  const POR_ESTO = 'COBRARON_LA_CUENTA_COMPLETA'
  const version = async (m: Mesa) => (await dinero(m.orderId)).version
  /** Los casos que deja juntar sin saber: `[categoría, pesos, llave]`. */
  const dudas = async (m: Mesa) => (await casos(m)).map(c => [c.category, c.amount?.toFixed(2), c.stripeEventId])
  const duda = async (nueva: string, pesos: string) => {
    const { id } = await prisma.separacionDeCuenta.findUniqueOrThrow({ where: { newOrderId: nueva }, select: { id: true } })
    return ['SPLIT_MERGED_BY_AMOUNT', pesos, `union-por-importe:${id}`]
  }
  /** El caso de haber juntado sin saber y ninguno más: el vigilante no encuentra dinero de más ni de menos. */
  const soloLaDuda = async (m: Mesa, nueva: string) => {
    await yaPasoElVigilante()
    expect(await dudas(m)).toEqual([await duda(nueva, '128.70')])
  }

  it.each(COLAS)(
    'la separación sigue intacta: «Mesa 4» queda pagada exacta y nadie vuelve a pedir lo de «Mesa 4 - 2» (%s)',
    async (_c, paga) => {
      const m = await mesa()
      const nueva = await separarDirecto(m)
      const id = randomUUID()
      await paga(m, 24_750, {}, { id })
      // El reenvío contesta lo mismo y no cobra ni junta otra vez.
      await paga(m, 24_750, {}, { id })
      expect(await cobros(m)).toEqual([[m.orderId, 247.5]])
      expect([await quedo(m.orderId), await quedo(nueva)]).toEqual([pagada(247.5), 'juntada'])
      expect((await prisma.separacionDeCuenta.findUniqueOrThrow({ where: { newOrderId: nueva } })).deshechaAt).not.toBeNull()
      expect(motivos(m)).toEqual([[m.orderId, POR_ESTO]])
      await soloLaDuda(m, nueva)
    },
  )

  describe('juntar sólo porque el importe coincide siempre deja un caso de dinero (founder, 26-dic)', () => {
    it.each(COLAS)('uno por separación, y el reenvío no lo repite (%s)', async (_c, paga) => {
      const m = await mesa()
      const nuevas = [await llevarse(m, m.refresco), await llevarse(m, m.pozole)]
      const id = randomUUID()
      await paga(m, 24_750, {}, { id })
      await paga(m, 24_750, {}, { id })
      expect(await Promise.all(nuevas.map(quedo))).toEqual(['juntada', 'juntada'])
      expect((await dudas(m)).sort()).toEqual([await duda(nuevas[0], '39.60'), await duda(nuevas[1], '89.10')].sort())
    })

    it.each(COLAS)('quien manda la versión que vio no adivina: junta y no deja caso (%s)', async (_c, paga) => {
      const m = await mesa()
      const versionVista = await version(m)
      const nueva = await separarDirecto(m)
      await paga(m, 24_750, { versionVista })
      expect([await quedo(m.orderId), await quedo(nueva)]).toEqual([pagada(247.5), 'juntada'])
      expect(await dudas(m)).toEqual([])
    })

    it.each(COLAS)('si el caso no se puede abrir, no se junta y el cobro entra igual (%s)', async (_c, paga) => {
      const m = await mesa()
      const nueva = await separarDirecto(m)
      const falla = jest.spyOn(casosDeDinero, 'abrirCasos').mockRejectedValueOnce(new Error('la base no contestó'))
      await paga(m, 24_750)
      expect(falla).toHaveBeenCalledTimes(1)
      expect(await cobros(m)).toEqual([[m.orderId, 247.5]])
      expect([await quedo(m.orderId), await quedo(nueva)]).toEqual([{ vale: 118.8, cobrado: 247.5, pide: 0 }, sinCobrar(128.7)])
      expect(await dudas(m)).toEqual([])
      await vigilar(m)
      expect((await casos(m)).map(c => [c.category, c.amount?.toFixed(2)])).toEqual([['WATCHDOG_OVERPAYMENT', '128.70']])
    })

    /** Lo que lee quien revisa: `[la principal antes de juntar, lo que valía la que se juntó, sus productos]`. */
    const loQueDice = async (m: Mesa) =>
      (await prisma.moneyAnomaly.findMany({ where: { venueId: m.venueId }, orderBy: { detectedAt: 'asc' }, take: 10 })).map(c => {
        const [antes, visto] = [c.expectedState, c.observedState] as Array<Record<string, string>>
        expect(visto.totalSeparado).toBe(c.amount?.toFixed(2))
        return [antes.total, visto.totalSeparado, visto.productos]
      })

    it.each(COLAS)('con dos, cada caso dice cómo estaban las cuentas al juntar ÉSA (%s)', async (_c, paga) => {
      const m = await mesa()
      await llevarse(m, m.refresco)
      await llevarse(m, m.pozole)
      await paga(m, 24_750)
      // De la última a la primera: a $118.80 le suma $89.10, y a $207.90, $39.60.
      expect(await loQueDice(m)).toEqual([
        ['118.80', '89.10', '1 × Pozole'],
        ['207.90', '39.60', '1 × Refresco'],
      ])
    })

    it.each(COLAS)(
      'le agregan algo a la separada justo antes de juntarla: el caso lleva lo que de verdad se juntó (%s)',
      async (_c, paga) => {
        const m = await mesa()
        const nueva = await separarDirecto(m)
        const juntar = cuentas.mergeOrders
        jest.spyOn(cuentas, 'mergeOrders').mockImplementationOnce(async (...lo) => {
          await ronda(m.venueId, nueva, ['Café', 35])
          return juntar(...lo)
        })
        await paga(m, 24_750)
        expect(await quedo(nueva)).toBe('juntada')
        expect(await cobros(m)).toEqual([[m.orderId, 247.5]])
        expect(await loQueDice(m)).toEqual([['118.80', '163.35', '1 × Refresco, 1 × Pozole, 1 × Café']])
      },
    )

    it('una lista muy larga dice cuántos productos no caben', async () => {
      const m = await mesa()
      const nueva = await separarDirecto(m)
      await ronda(m.venueId, nueva, ...Array.from({ length: 31 }, (_, i): [string, number] => [`Taco ${i}`, 1]))
      await porLaCola(m, 24_750)
      const [[, , productos]] = await loQueDice(m)
      expect(productos.split(', ')).toHaveLength(30)
      expect(productos).toMatch(/ y 3 más$/)
    })

    it.each(COLAS)(
      'la ronda que no entró ya no se ve (se apartó mucho antes de separar): junta mal, pero deja su caso (%s)',
      async (_c, paga) => {
        const m = await mesa()
        const suya = intento('ADD_ITEMS', { orderId: m.orderId, items: [linea('Café', 35)] })
        const createdAt = new Date(Date.now() - 180_000)
        const fila = { venueId: m.venueId, deviceId: 'caja', staffId: m.staffId, type: 'ADD_ITEMS', idempotencyKey: suya.id, createdAt }
        await prisma.posSyncIntent.create({ data: { ...fila, status: 'PROCESSING', origenOrderId: m.orderId } })
        const nueva = await separarDirecto(m)
        await paga(m, 24_750)
        expect(await quedo(nueva)).toBe('juntada')
        expect(await dudas(m)).toEqual([await duda(nueva, '128.70')])
      },
    )
  })

  it('lo que a esa caja le rechazaron ANTES de la separación (más de un minuto) no estorba: se junta', async () => {
    const m = await mesa()
    const items = [{ productId: `c${'0'.repeat(24)}`, quantity: 1 }]
    expect((await mandar(m, 'caja', intento('ADD_ITEMS', { orderId: m.orderId, items })))[0].status).toBe('REJECTED')
    await prisma.posSyncIntent.updateMany({ where: { venueId: m.venueId }, data: { createdAt: new Date(Date.now() - 70_000) } })
    const nueva = await separarDirecto(m)
    await porLaCola(m, 24_750, {}, { aparato: 'caja' })
    expect([await quedo(m.orderId), await quedo(nueva)]).toEqual([pagada(247.5), 'juntada'])
  })

  it('lo que a esa caja le rechazaron de OTRA mesa tampoco: esa ronda no estaba en la cuenta que cobró', async () => {
    const m = await mesa()
    const nueva = await separarDirecto(m)
    const otra = await prisma.order.create({
      data: { venueId: m.venueId, orderNumber: randomUUID(), servedById: m.staffId, subtotal: 0, taxAmount: 0, total: 0 },
    })
    const items = [{ productId: `c${'0'.repeat(24)}`, quantity: 1 }]
    expect((await mandar(m, 'caja', intento('ADD_ITEMS', { orderId: otra.id, items })))[0].status).toBe('REJECTED')
    await porLaCola(m, 24_750, {}, { aparato: 'caja' })
    expect([await quedo(m.orderId), await quedo(nueva)]).toEqual([pagada(247.5), 'juntada'])
  })

  it.each(COLAS)('la separaron dos veces: se juntan las dos (%s)', async (_c, paga) => {
    const m = await mesa()
    const nuevas = [await llevarse(m, m.refresco), await llevarse(m, m.pozole)]
    await paga(m, 24_750)
    expect(await cobros(m)).toEqual([[m.orderId, 247.5]])
    expect([await quedo(m.orderId), ...(await Promise.all(nuevas.map(quedo)))]).toEqual([pagada(247.5), 'juntada', 'juntada'])
  })

  it.each(COLAS)('pagada en tres partes de $82.50 con el saldo de antes en pantalla (%s)', async (_c, paga) => {
    const m = await mesa()
    const nueva = await separarDirecto(m)
    for (const expectedBalanceBeforeCents of [24_750, 16_500, 8_250]) await paga(m, 8_250, { expectedBalanceBeforeCents })
    expect(await cobros(m)).toEqual([82.5, 82.5, 82.5].map(pesos => [m.orderId, pesos]))
    expect([await quedo(m.orderId), await quedo(nueva)]).toEqual([pagada(247.5), 'juntada'])
    await soloLaDuda(m, nueva)
  })

  it.each(COLAS)('la caja agregó un Café antes de cobrar todo: ya no se puede deshacer, pero sí juntar (%s)', async (_c, paga) => {
    const m = await mesa()
    const nueva = await separarDirecto(m)
    // La caja ve $247.50 + $34.65 del Café (con su 10 % de descuento y de servicio).
    const [ronda] = await mandar(m, 'caja', intento('ADD_ITEMS', { orderId: m.orderId, items: [linea('Café', 35)] }))
    expect(ronda.status).toBe('ACKED')
    await paga(m, 28_215)
    expect(await cobros(m)).toEqual([[m.orderId, 282.15]])
    expect([await quedo(m.orderId), await quedo(nueva)]).toEqual([pagada(282.15), 'juntada'])
    expect(motivos(m)).toEqual([[m.orderId, POR_ESTO]])
    await soloLaDuda(m, nueva)
  })

  it.each(COLAS)('quien la separó pidió además un Café en «Mesa 4»: se junta y sólo falta el Café (%s)', async (_c, paga) => {
    const m = await mesa()
    const nueva = await separarDirecto(m)
    await ronda(m.venueId, m.orderId, ['Café', 35])
    await paga(m, 24_750)
    expect([await quedo(m.orderId), await quedo(nueva)]).toEqual([{ vale: 282.15, cobrado: 247.5, pide: 34.65 }, 'juntada'])
    // El caso no puede decir que cuadra: aquí todavía falta el Café (Codex r5).
    const [{ observedState }] = await casos(m)
    expect(observedState).toMatchObject({ motivo: expect.stringMatching(/^(?!.*(cuadra|coincid)).*Puede faltar o sobrar dinero/) })
  })

  it.each(COLAS)(
    'la app nueva dice qué versión leyó: con la de antes de separar se junta aunque pague una parte (%s)',
    async (_c, paga) => {
      const m = await mesa()
      const versionVista = await version(m)
      const nueva = await separarDirecto(m)
      await paga(m, 12_375, { versionVista })
      expect([await quedo(m.orderId), await quedo(nueva)]).toEqual([{ vale: 247.5, cobrado: 123.75, pide: 123.75 }, 'juntada'])
    },
  )

  it('«Mesa 4 - 2» ya está cobrada: no se mueve; se cobró dos veces de verdad y el vigilante lo ve', async () => {
    const m = await mesa()
    const nueva = await separarDirecto(m)
    expect(await subirUno(m, cobrar(m.llave))).toMatchObject({ status: 'ACKED', result: { orderId: nueva } })
    await porLaCola(m, 24_750)
    expect([await quedo(m.orderId), await quedo(nueva)]).toEqual([{ vale: 118.8, cobrado: 247.5, pide: 0 }, pagada(128.7)])
    expect(motivos(m)).toEqual([])
    await vigilar(m)
    expect((await casos(m)).map(c => [c.category, c.amount?.toFixed(2)])).toEqual([['WATCHDOG_OVERPAYMENT', '128.70']])
  })

  it('la separaron dos veces y la primera ya está cobrada: se junta la segunda y sobra sólo lo que se cobró dos veces', async () => {
    const m = await mesa()
    const [primera, segunda] = [await llevarse(m, m.refresco), await llevarse(m, m.pozole)]
    expect(await subirUno(m, intento('PAY_CASH', { orderId: primera, amountCents: 3_960 }))).toMatchObject({ status: 'ACKED' })
    await porLaCola(m, 24_750)
    expect([await quedo(primera), await quedo(segunda)]).toEqual([pagada(39.6), 'juntada'])
    expect(await quedo(m.orderId)).toEqual({ vale: 207.9, cobrado: 247.5, pide: 0 })
  })

  it('la última ya la había juntado alguien a mano: no estorba para juntar la anterior', async () => {
    const m = await mesa()
    const [primera, ultima] = [await llevarse(m, m.refresco), await llevarse(m, m.pozole)]
    await mergeOrders(m.venueId, m.orderId, ultima, m.staffId, { porCuenta: true })
    await porLaCola(m, 24_750)
    expect([await quedo(m.orderId), await quedo(primera), await quedo(ultima)]).toEqual([pagada(247.5), 'juntada', 'juntada'])
  })

  describe('no se toca nada', () => {
    const sigueSeparada = async (m: Mesa, nueva: string, cobrado: number, vale = 118.8) => {
      expect(await cobros(m)).toEqual([[m.orderId, cobrado]])
      expect([await quedo(m.orderId), await quedo(nueva)]).toEqual([{ vale, cobrado, pide: 0 }, sinCobrar(128.7)])
      expect(motivos(m)).toEqual([])
    }

    /** Lo que esa tablet pidió después y se rechazó. */
    const pidioAlgoQueYaNoExiste = async (m: Mesa) => {
      const items = [{ productId: `c${'0'.repeat(24)}`, quantity: 2 }]
      expect((await mandar(m, 'tableta-1', intento('ADD_ITEMS', { orderId: m.orderId, items })))[0].status).toBe('REJECTED')
    }

    it.each(COLAS)('🔴 la MISMA tablet la separó, pidió algo que se rechazó y cobró «Mesa 4» con eso (%s)', async (_c, paga) => {
      const m = await mesa()
      const [separada] = await mandar(m, 'tableta-1', separar(m))
      await pidioAlgoQueYaNoExiste(m)
      // Con lo que valía la mesa completa: sólo que la separación sea suya dice que la conocía.
      await paga(m, 24_750, {}, { aparato: 'tableta-1' })
      await sigueSeparada(m, separada.result!.createdOrderId as string, 247.5)
      await vigilar(m)
      expect((await casos(m)).map(c => [c.category, c.amount?.toFixed(2)])).toEqual([['WATCHDOG_OVERPAYMENT', '128.70']])
    })

    it.each(COLAS)('🔴 lo mismo si la separó cuando tenía internet, sin pasar por su cola (%s)', async (_c, paga) => {
      const m = await mesa()
      const nueva = await separarDirecto(m)
      await pidioAlgoQueYaNoExiste(m)
      await paga(m, 33_880, {}, { aparato: 'tableta-1' })
      await sigueSeparada(m, nueva, 338.8)
    })

    it.each(COLAS)('🔴 y también si lo rechazado valía justo lo mismo que lo que separó (%s)', async (_c, paga) => {
      const m = await mesa()
      const nueva = await separarDirecto(m)
      await pidioAlgoQueYaNoExiste(m)
      // $118.80 + $128.70 de lo rechazado = al centavo, lo que valía la mesa antes de separarla. No por eso la cobró sin conocerla.
      await paga(m, 24_750, {}, { aparato: 'tableta-1' })
      await sigueSeparada(m, nueva, 247.5)
    })

    it.each(COLAS)('🔴 y aunque la hora de lo rechazado haya quedado un poco antes que la de separar (%s)', async (_c, paga) => {
      const m = await mesa()
      const nueva = await separarDirecto(m)
      await pidioAlgoQueYaNoExiste(m)
      // Se guardó después, pero su hora se tomó antes y esperó conexión.
      const { createdAt } = await prisma.separacionDeCuenta.findUniqueOrThrow({ where: { newOrderId: nueva } })
      await prisma.posSyncIntent.updateMany({
        where: { venueId: m.venueId, status: 'REJECTED' },
        data: { createdAt: new Date(createdAt.getTime() - 10_000) },
      })
      await paga(m, 24_750, {}, { aparato: 'tableta-1' })
      await sigueSeparada(m, nueva, 247.5)
    })

    it.each(COLAS)('🔴 y aunque a otra tablet le hayan rechazado 50 rondas después (%s)', async (_c, paga) => {
      const m = await mesa()
      const nueva = await separarDirecto(m)
      await pidioAlgoQueYaNoExiste(m)
      const createdAt = new Date(Date.now() + 1_000)
      const deOtra = { venueId: m.venueId, deviceId: 'tableta-2', type: 'ADD_ITEMS', status: 'REJECTED', createdAt }
      await prisma.posSyncIntent.createMany({ data: Array.from({ length: 50 }, () => ({ ...deOtra, idempotencyKey: randomUUID() })) })
      await paga(m, 24_750, {}, { aparato: 'tableta-1' })
      await sigueSeparada(m, nueva, 247.5)
    })

    it.each(COLAS)('🔴 y aunque el rechazo se haya contestado sin cerrar su fila (%s)', async (_c, paga) => {
      const m = await mesa()
      const nueva = await separarDirecto(m)
      const hace = (segundos: number) => new Date(Date.now() - segundos * 1000)
      await prisma.separacionDeCuenta.update({ where: { newOrderId: nueva }, data: { createdAt: hace(180) } })
      // El SERVIDOR se cayó a media ronda; al reenviarla ya no tiene permiso: se le rechaza y su fila se queda en curso.
      const suya = intento('ADD_ITEMS', { orderId: m.orderId, items: [linea('Café', 35)] })
      await prisma.posSyncIntent.create({
        data: {
          venueId: m.venueId,
          deviceId: 'tableta-1',
          staffId: m.staffId,
          type: 'ADD_ITEMS',
          idempotencyKey: suya.id,
          status: 'PROCESSING',
          origenOrderId: m.orderId,
          createdAt: hace(90),
          resultJson: { protocolo: 'huella-v1', retomable: true },
        },
      })
      expect((await subir(m, [suya], i => i.type !== 'ADD_ITEMS'))[0]).toMatchObject({ status: 'REJECTED', errorCode: 'PERMISSION_DENIED' })
      expect((await reserva(m, suya.id))?.status).toBe('PROCESSING')
      await paga(m, 24_750, {}, { aparato: 'tableta-1' })
      await sigueSeparada(m, nueva, 247.5)
    })

    it.each(COLAS)('🔴 pidieron tres bebidas después de separarla y, mientras pagaban, otra tablet canceló una (%s)', async (_c, paga) => {
      const m = await mesa()
      const nueva = await separarDirecto(m)
      const [bebida] = await ronda(m.venueId, m.orderId, ['Cerveza', 50], ['Michelada', 50], ['Clamato', 50])
      const vio = Math.round(Number((await dinero(m.orderId)).total) * 100)
      expect(vio).toBe(26_730)
      await prisma.orderItem.delete({ where: { id: bebida } })
      await recalcular(m.orderId)
      await paga(m, vio, { expectedBalanceBeforeCents: vio })
      await sigueSeparada(m, nueva, 267.3, 217.8)
      await vigilar(m)
      expect((await casos(m)).map(c => [c.category, c.amount?.toFixed(2)])).toEqual([['WATCHDOG_OVERPAYMENT', '49.50']])
    })

    it.each(COLAS)('otra tablet ya había leído la cuenta separada, y dice qué versión (%s)', async (_c, paga) => {
      const m = await mesa()
      const nueva = await separarDirecto(m)
      await paga(m, 33_880, { versionVista: await version(m) })
      await sigueSeparada(m, nueva, 338.8)
    })

    it.each(COLAS)('una app instalada cobró menos de lo que valía la mesa completa: ya la había leído separada (%s)', async (_c, paga) => {
      const m = await mesa()
      const nueva = await separarDirecto(m)
      await paga(m, 15_345)
      await sigueSeparada(m, nueva, 153.45)
    })

    it.each(COLAS)('su parte exacta, también con redondeo (%s)', async (_c, paga) => {
      for (const redondeo of [{}, { cashRoundingCents: 20, cashRoundingMode: 'NEAREST' }]) {
        const m = await mesa()
        const nueva = await separarDirecto(m)
        await paga(m, 11_880, { expectedBalanceBeforeCents: 11_880, ...redondeo })
        await sigueSeparada(m, nueva, 118.8)
      }
    })

    it('quien ya conocía la última separación conocía también la de antes, aunque la cuenta valiera menos', async () => {
      const m = await mesa()
      const primera = await llevarse(m, m.refresco)
      await ronda(m.venueId, m.orderId, ['Vino', 300])
      const ultima = await llevarse(m, m.pozole)
      // «Mesa 4» quedó en $415.80; cobró $434.80: no cabe, pero es menos de los $504.90 que valía antes de la última.
      await porLaCola(m, 43_480)
      expect([await quedo(m.orderId), await quedo(primera), await quedo(ultima)]).toEqual([
        { vale: 415.8, cobrado: 434.8, pide: 0 },
        sinCobrar(39.6),
        sinCobrar(89.1),
      ])
    })

    it('un centavo de diferencia no es una cuenta que no vio', async () => {
      const m = await mesa()
      const versionVista = await version(m)
      const nueva = await separarDirecto(m)
      await porLaCola(m, 11_881, { versionVista })
      await sigueSeparada(m, nueva, 118.81)
    })

    it('la cola vieja que siempre manda el total de la cuenta', async () => {
      const m = await mesa()
      const nueva = await separarDirecto(m)
      await porPay(m, 24_750, {}, { headers: { 'x-device-platform': 'ANDROID', 'x-app-version': '2.23.0' } })
      expect(await quedo(nueva)).toEqual(sinCobrar(128.7))
      expect(motivos(m)).toEqual([])
    })

    it('el efectivo en vivo: la persona todavía tiene el dinero en la mano', async () => {
      const m = await mesa()
      const nueva = await separarDirecto(m)
      await payCashOrder(m.venueId, m.orderId, { amount: 24_750, staffId: m.staffId, idempotencyKey: randomUUID() })
      expect(await quedo(nueva)).toEqual(sinCobrar(128.7))
      expect(motivos(m)).toEqual([])
    })

    it('el efectivo de una separación rechazada cabe en «Mesa 4», aunque otra tablet haya separado algo', async () => {
      const m = await mesa()
      const nueva = await llevarse(m, m.refresco)
      await rechazar(m, separar(m))
      expect(await subirUno(m, cobrar(m.llave))).toMatchObject({ status: 'ACKED', result: { orderId: m.orderId } })
      expect([await quedo(m.orderId), await quedo(nueva)]).toEqual([{ vale: 207.9, cobrado: 128.7, pide: 79.2 }, sinCobrar(39.6)])
    })
  })

  it.each([
    ['después de que otra ya había separado el Refresco', true],
    ['y después otra separó el Refresco', false],
  ])('la tablet separó el Pozole %s, y cobró «Mesa 4» con el Refresco: sólo se junta la ajena', async (_cuando, ajenaPrimero) => {
    const m = await mesa()
    const suya = intento('SPLIT_ORDER', { orderId: m.orderId, itemRefs: [{ id: m.pozole }], newLocalOrderId: m.llave })
    const separaLaSuya = async () => (await mandar(m, 'tableta-1', suya))[0].result!.createdOrderId as string
    let ajena = ajenaPrimero ? await llevarse(m, m.refresco) : ''
    const propia = await separaLaSuya()
    ajena ||= await llevarse(m, m.refresco)
    // En su pantalla: $247.50 − $89.10 del Pozole.
    await porLaCola(m, 15_840, {}, { aparato: 'tableta-1' })
    expect([await quedo(m.orderId), await quedo(ajena), await quedo(propia)]).toEqual([pagada(158.4), 'juntada', sinCobrar(89.1)])
  })

  it('lo mismo si además pidió un Café: en su pantalla sólo faltaba lo que separó ella', async () => {
    const m = await mesa()
    const ajena = await llevarse(m, m.refresco)
    const suya = intento('SPLIT_ORDER', { orderId: m.orderId, itemRefs: [{ id: m.pozole }], newLocalOrderId: m.llave })
    const cafe = intento('ADD_ITEMS', { orderId: m.orderId, items: [linea('Café', 35)] })
    const [separada] = await mandar(m, 'tableta-1', suya, cafe)
    await porLaCola(m, 19_305, {}, { aparato: 'tableta-1' })
    const propia = separada.result!.createdOrderId as string
    expect([await quedo(m.orderId), await quedo(ajena), await quedo(propia)]).toEqual([pagada(193.05), 'juntada', sinCobrar(89.1)])
  })

  it.each(COLAS)('ya conocía la primera separación, pero no la segunda: sólo se junta la segunda (%s)', async (_c, paga) => {
    const m = await mesa()
    const primera = await llevarse(m, m.refresco)
    const segunda = await llevarse(m, m.pozole)
    await paga(m, 20_790)
    expect([await quedo(m.orderId), await quedo(primera), await quedo(segunda)]).toEqual([pagada(207.9), sinCobrar(39.6), 'juntada'])
  })

  it.each(COLAS)('un dato mal formado se ignora y el cobro sigue (%s)', async (_c, paga) => {
    const m = await mesa()
    const nueva = await separarDirecto(m)
    await paga(m, 24_750, { expectedBalanceBeforeCents: -5, versionVista: 'dos' })
    expect([await quedo(m.orderId), await quedo(nueva)]).toEqual([pagada(247.5), 'juntada'])
  })

  it.each(COLAS)('la separan justo antes de que el cobro tome la cuenta (%s)', async (_c, paga) => {
    const m = await mesa()
    const { adentro, seguir, directa } = directaLenta(m, { newLocalOrderId: m.llave })
    await Promise.race([adentro, directa])
    const cobro = paga(m, 24_750)
    await hastaQueAlguienEspere()
    seguir()
    const { newOrder } = await directa
    await cobro
    expect(await cobros(m)).toEqual([[m.orderId, 247.5]])
    expect([await quedo(m.orderId), await quedo(newOrder.id)]).toEqual([pagada(247.5), 'juntada'])
  })
})
