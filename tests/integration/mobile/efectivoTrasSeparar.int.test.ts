/**
 * El efectivo cobrado sin red sobre una cuenta separada encuentra su cuenta (hz:cf2c4372:D4, Task 9; R6-8, R6-9), contra PostgreSQL real.
 *
 * Una aplicación, importes por producto (founder, 21-dic-2026, «T-S»): docs/superpowers/specs/2026-12-20-separar-cuenta-un-solo-camino-design.md
 *
 * Sin red, la tableta separó Refresco y Pozole de la Mesa 4 ($247.50) y cobró «Mesa 4 - 2» en efectivo: $128.70. Ese cobro sólo sabe la
 * llave de la cuenta nueva. Al volver la red: ya separada ⇒ su cuenta; separándose ⇒ espera; rechazada ⇒ la original, porque el dinero
 * que ya está en el cajón nunca se descarta, aunque sus productos ya no estén ahí. El dinero de más lo abre sólo el vigilante.
 */
import { randomUUID } from 'crypto'
import prisma from '@/utils/prismaClient'
import { moneyIntegrityWatchdogJob } from '@/jobs/money-integrity-watchdog.job'
import { mergeOrders, splitOrderItems } from '@/services/mobile/order.mobile.service'
import { processIntents, type SyncIntentAck, type SyncIntentInput } from '@/services/mobile/sync.mobile.service'
import { borrarLasMesas, dinero, directaLenta, hastaQueAlguienEspere, linea, mesa4 } from '@tests/__helpers__/mesaSeparada'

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
async function mesa() {
  const m = await mesa4()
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
const separarDirecto = async (m: Mesa) =>
  (await splitOrderItems(m.venueId, m.orderId, [m.refresco, m.pozole], m.staffId, { newLocalOrderId: m.llave })).created.id

/** Los cobros del negocio: `[cuenta, pesos]`. */
const cobros = async (m: Mesa) =>
  (await prisma.payment.findMany({ where: { venueId: m.venueId, status: 'COMPLETED' }, orderBy: { createdAt: 'asc' }, take: 10 })).map(
    p => [p.orderId, Number(p.amount)],
  )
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

describe('La cuenta del efectivo de una separación', () => {
  it('efectivo de una separación todavía en curso contesta RETRY SEPARACION_EN_CURSO y no escribe nada', async () => {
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
    const cobro = cobrar(m.llave)
    // Lo que sigue en su carril tampoco corre: la cola conserva su orden.
    expect(await subir(m, [cobro, cobrar(m.llave, 100)])).toEqual([
      {
        id: cobro.id,
        status: 'RETRY',
        errorCode: 'SEPARACION_EN_CURSO',
        message: 'La cuenta todavía se está separando. Se registra en unos segundos.',
      },
    ])
    expect(await cobros(m)).toEqual([])
    expect(await reserva(m, cobro.id)).toBeNull()
    expect(await reserva(m, separacion.id)).toEqual(abierta)

    // La tableta retoma la separación que se interrumpió y vuelve a mandar el cobro: cae en la nueva.
    await prisma.posSyncIntent.update({ where: { id: abierta.id }, data: { createdAt: new Date(Date.now() - 120_000) } })
    const [separada, cobrada] = await subir(m, [separacion, cobro])
    expect(separada.status).toBe('ACKED')
    expect(cobrada).toMatchObject({ status: 'ACKED', result: { orderId: separada.result!.createdOrderId } })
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

  it('otra tableta se llevó esos productos con otra llave: la separación se rechaza y el efectivo cae en «Mesa 4», $9.90 de más', async () => {
    const m = await mesa()
    const deB = (await splitOrderItems(m.venueId, m.orderId, [m.refresco, m.pozole], m.staffId, { newLocalOrderId: randomUUID() })).created
      .id
    const [separada, cobrada] = await subir(m, [separar(m), cobrar(m.llave)])
    expect(separada).toMatchObject({ status: 'REJECTED', errorCode: 'ITEMS_NOT_RESOLVED' })
    expect(cobrada).toMatchObject({ status: 'ACKED', result: { orderId: m.orderId } })
    expect(await cobros(m)).toEqual([[m.orderId, 128.7]])
    const original = await cuenta(m.orderId)
    expect(original.paymentStatus).toBe('PAID')
    expect([Number(original.paidAmount), Number(original.remainingBalance)]).toEqual([128.7, 0])
    expect(Number((await dinero(m.orderId)).total)).toBe(118.8)
    expect(await cuenta(deB)).toMatchObject({ paymentStatus: 'PENDING' })
    expect(Number((await cuenta(deB)).remainingBalance)).toBe(128.7)
    expect(await prisma.order.count({ where: { venueId: m.venueId } })).toBe(2)
    await vigilar(m)
    expect((await casos(m)).map(c => [c.category, (c.expectedState as { orderId: string }).orderId, c.amount?.toFixed(2)])).toEqual([
      ['WATCHDOG_OVERPAYMENT', m.orderId, '9.90'],
    ])
  })

  // Hoy ninguna app lo manda (sin red no enseñan la cuenta nueva); reusar `cuentaDeLaLlave` en ADD_ITEMS volvería la llave un alias de la original (fase 2).
  it('una ronda de la cuenta cuya separación se rechazó sigue rechazada, y cancelarla no cancela «Mesa 4»', async () => {
    const m = await mesa()
    await rechazar(m, separar(m))
    expect(await subirUno(m, agregarCafe(m.llave))).toMatchObject({ status: 'REJECTED', errorCode: 'INVALID_PAYLOAD' })
    expect(await prisma.orderItem.count({ where: { order: { venueId: m.venueId }, productName: 'Café' } })).toBe(0)
    expect(await subirUno(m, intento('CANCEL_ORDER', { localOrderId: m.llave }))).toMatchObject({
      status: 'REJECTED',
      errorCode: 'INVALID_PAYLOAD',
    })
    expect((await cuenta(m.orderId)).status).not.toBe('CANCELLED')
    expect(await subirUno(m, cobrar(m.llave))).toMatchObject({ status: 'ACKED', result: { orderId: m.orderId } })
    expect(await cobros(m)).toEqual([[m.orderId, 128.7]])
    expect(await prisma.orderItem.count({ where: { orderId: m.orderId } })).toBe(3)
  })

  it('después de eso, un ADD_ITEMS de esa llave cae en la original, donde están esos productos', async () => {
    const m = await mesa()
    await rechazar(m, separar(m))
    const [cobro, ronda] = await subir(m, [cobrar(m.llave), agregarCafe(m.llave)])
    expect(cobro.status).toBe('ACKED')
    expect(ronda).toMatchObject({ status: 'ACKED', result: { orderId: m.orderId } })
    // Y en otro envío, igual.
    expect(await subirUno(m, agregarCafe(m.llave))).toMatchObject({ status: 'ACKED', result: { orderId: m.orderId } })
    expect(await prisma.orderItem.count({ where: { orderId: m.orderId, productName: 'Café' } })).toBe(2)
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
    'efectivo de «Mesa 4 - 2» que llega después de deshacer reabre «Mesa 4 - 2» con su aviso, como cualquier unión (separó %s)',
    async (_quien, separarla) => {
      const m = await mesa()
      const nueva = await separarla(m)
      await mergeOrders(m.venueId, m.orderId, nueva, m.staffId, { porCuenta: true, deshacerSeparacion: true })
      expect((await cuenta(nueva)).status).toBe('CANCELLED')

      expect(await subirUno(m, cobrar(m.llave))).toMatchObject({ status: 'ACKED', result: { orderId: nueva } })
      expect(await cobros(m)).toEqual([[nueva, 128.7]])
      expect((await cuenta(nueva)).status).not.toBe('CANCELLED')
      expect(
        await prisma.activityLog.count({ where: { venueId: m.venueId, entityId: nueva, action: 'ORDER_REOPENED_BY_CAPTURED_PAYMENT' } }),
      ).toBe(1)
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

  it('ninguna task crea MoneyAnomaly de otra categoría por esto', async () => {
    // Cada camino del efectivo tardío: a la original, a la nueva y a una deshecha que se reabre.
    const rechazada = await mesa()
    await rechazar(rechazada, separar(rechazada))
    const aplicada = await mesa()
    await separarDirecto(aplicada)
    const deshecha = await mesa()
    await mergeOrders(deshecha.venueId, deshecha.orderId, await separarDirecto(deshecha), deshecha.staffId, {
      porCuenta: true,
      deshacerSeparacion: true,
    })
    const mesas = [rechazada, aplicada, deshecha]
    for (const m of mesas) expect(await subirUno(m, cobrar(m.llave))).toMatchObject({ status: 'ACKED' })

    const porCategoria = () =>
      prisma.moneyAnomaly.groupBy({ by: ['category'], where: { venueId: { in: mesas.map(m => m.venueId) } }, _count: { _all: true } })
    expect(await porCategoria()).toEqual([])
    await vigilar(...mesas)
    // Sólo la deshecha tiene de más: su cuenta quedó en $0 y sus productos volvieron a la original.
    expect(await porCategoria()).toEqual([{ category: 'WATCHDOG_OVERPAYMENT', _count: { _all: 1 } }])
  })
})
