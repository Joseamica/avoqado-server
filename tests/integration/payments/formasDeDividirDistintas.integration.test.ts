/**
 * hz:59bd10f3:D1 · Una cuenta se puede ir pagando con formas de dividir distintas: uno paga lo suyo y los demás dividen el resto, o alguien
 * deja un abono en efectivo y el resto va con tarjeta. La terminal ofrece todas las formas en cada cobro y registra DESPUÉS de que el
 * banco aprobó, así que rechazar por la forma (400 «Cannot use EQUALPARTS») no evitaba ningún cargo: sólo dejaba la tarjeta cobrada sin
 * registro y la cuenta con saldo de más.
 *
 * Contra Postgres real: el saldo, el cierre y lo que cuenta como producto pagado salen de la base.
 */
import { randomUUID } from 'crypto'
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { processIntents } from '@/services/mobile/sync.mobile.service'
import { getOrder } from '@/services/tpv/order.tpv.service'
import { recordOrderPayment } from '@/services/tpv/payment.tpv.service'
import { crearFixture, exigir, exigirBaseDesechable, type Fixture } from './webhookCheckpoint.fixture'

jest.mock('@/communication/sockets/managers/socketManager', () => {
  const sm = { getServer: jest.fn(), getBroadcastingService: jest.fn(() => null) }
  return { __esModule: true, default: sm, socketManager: sm }
})
jest.mock('@/services/alerts/opsAlert.service', () => ({ sendOpsAlert: jest.fn() }))
jest.mock('@/services/dashboard/receipt.dashboard.service', () => ({ generateAndStoreReceipt: jest.fn().mockResolvedValue(undefined) }))
jest.mock('@/services/dashboard/activity-log.service', () => jest.requireActual('@/services/dashboard/activity-log.service'))

const FORMAS = ['PERPRODUCT', 'EQUALPARTS', 'CUSTOMAMOUNT', 'FULLPAYMENT'] as const
type Forma = (typeof FORMAS)[number]

let f: Fixture
beforeAll(async () => {
  exigirBaseDesechable()
  f = await crearFixture('d1div')
})
afterEach(async () => {
  await prisma.paymentEffect.deleteMany({ where: { venueId: f.venueId } })
  await prisma.activityLog.deleteMany({ where: { venueId: f.venueId } })
  await prisma.moneyAnomaly.deleteMany({ where: { venueId: f.venueId } })
  await prisma.posSyncIntent.deleteMany({ where: { venueId: f.venueId } })
  await f.limpiar()
})
afterAll(() => f.destruir())

/** Una mesa con tres platillos de $100: A, B y C. */
const mesaDeTres = async () => {
  const venta = await f.nuevaVenta(300)
  const platillos: string[] = []
  for (const nombre of ['A', 'B', 'C']) {
    const renglon = await prisma.orderItem.create({
      data: {
        orderId: venta.id,
        productName: `Platillo ${nombre}`,
        quantity: 1,
        unitPrice: new Prisma.Decimal(100),
        taxAmount: new Prisma.Decimal(0),
        total: new Prisma.Decimal(100),
      },
    })
    platillos.push(renglon.id)
  }
  return { id: venta.id, platillos }
}

const cobrar = (orderId: string, splitType: Forma, pesos: number, over: Record<string, unknown> = {}) =>
  recordOrderPayment(
    f.venueId,
    orderId,
    { ...f.registroDeLaTerminal({ attemptId: randomUUID(), amount: pesos * 100 }), splitType, ...over } as any,
    f.staffId,
  )

/** El efectivo de «Cobrar mesa» de la terminal (y el del POS sin red): deja la cuenta como «pago completo» aunque sea un abono. */
const abonoEnEfectivo = (orderId: string, pesos: number) =>
  processIntents({
    venueId: f.venueId,
    staffId: f.staffId,
    deviceId: `aparato-${f.fixture}`,
    intents: [
      { id: randomUUID(), seq: 1, type: 'PAY_CASH' as const, payload: { orderId, amountCents: pesos * 100, tipCents: 0, method: 'CASH' } },
    ],
    authorizeIntent: () => true,
  })

const orden = (orderId: string) => exigir(prisma.order.findUnique({ where: { id: orderId } }))
const cobros = (orderId: string) =>
  prisma.payment.findMany({
    where: { venueId: f.venueId, orderId },
    include: { allocations: true },
    orderBy: { createdAt: 'asc' },
    take: 10,
  })
const sobrepagos = (orderId: string) =>
  prisma.activityLog.findMany({ where: { venueId: f.venueId, entityId: orderId, action: 'SOBREPAGO_DETECTADO' }, take: 10 })
const loQueVeLaTerminal = async (orderId: string) => {
  const o = (await getOrder(f.venueId, orderId)) as Awaited<ReturnType<typeof getOrder>> & { paidItemIds: string[] }
  return { falta: Number(o.amount_left), pagados: [...o.paidItemIds].sort() }
}

describe('una cuenta abierta se termina de pagar con otra forma de dividir', () => {
  it('uno paga lo suyo «por producto» y los demás se dividen el resto en «partes iguales»', async () => {
    const mesa = await mesaDeTres()
    await cobrar(mesa.id, 'PERPRODUCT', 100, { paidProductsId: [mesa.platillos[0]] })
    expect(await loQueVeLaTerminal(mesa.id)).toEqual({ falta: 200, pagados: [mesa.platillos[0]] })

    const primera = await cobrar(mesa.id, 'EQUALPARTS', 100, { equalPartsPartySize: 2, equalPartsPayedFor: 1 })
    expect(primera.status).toBe('COMPLETED')
    expect(await orden(mesa.id)).toMatchObject({ paymentStatus: 'PARTIAL' })
    // «Partes iguales» paga un pedazo de la cuenta, no un platillo: B y C siguen sin pagar.
    expect(await loQueVeLaTerminal(mesa.id)).toEqual({ falta: 100, pagados: [mesa.platillos[0]] })

    // La terminal divide lo que FALTA y no baja de 2 partes: el último paga las dos.
    await cobrar(mesa.id, 'EQUALPARTS', 100, { equalPartsPartySize: 2, equalPartsPayedFor: 2 })
    expect(await orden(mesa.id)).toMatchObject({ paymentStatus: 'PAID', status: 'COMPLETED' })
    expect((await cobros(mesa.id)).map(p => [p.splitType, Number(p.amount)])).toEqual([
      ['PERPRODUCT', 100],
      ['EQUALPARTS', 100],
      ['EQUALPARTS', 100],
    ])
    expect(await sobrepagos(mesa.id)).toEqual([])
  })

  it.each(['PERPRODUCT', 'EQUALPARTS', 'CUSTOMAMOUNT'] as const)(
    'abono en efectivo y después la tarjeta con «%s»: se registra con su forma y baja el saldo',
    async forma => {
      const mesa = await mesaDeTres()
      await abonoEnEfectivo(mesa.id, 60)
      expect(await orden(mesa.id)).toMatchObject({ splitType: 'FULLPAYMENT', paymentStatus: 'PARTIAL' })

      const tarjeta = await cobrar(mesa.id, forma, 100, forma === 'PERPRODUCT' ? { paidProductsId: [mesa.platillos[1]] } : {})

      expect(tarjeta).toMatchObject({ status: 'COMPLETED', splitType: forma })
      expect(await cobros(mesa.id)).toHaveLength(2)
      expect(await loQueVeLaTerminal(mesa.id)).toEqual({ falta: 140, pagados: forma === 'PERPRODUCT' ? [mesa.platillos[1]] : [] })
      // Y el resto, completo, cierra la mesa.
      await cobrar(mesa.id, 'FULLPAYMENT', 140)
      expect(await orden(mesa.id)).toMatchObject({ paymentStatus: 'PAID', status: 'COMPLETED' })
      expect(await sobrepagos(mesa.id)).toEqual([])
    },
  )

  it.each(FORMAS.flatMap(antes => FORMAS.map(despues => [antes, despues] as const)))(
    'de «%s» a «%s»: los dos cobros quedan registrados',
    async (antes, despues) => {
      const mesa = await mesaDeTres()
      const productos = (forma: Forma, i: number) => (forma === 'PERPRODUCT' ? { paidProductsId: [mesa.platillos[i]] } : {})
      await cobrar(mesa.id, antes, 100, productos(antes, 0))
      await cobrar(mesa.id, despues, 100, productos(despues, 1))
      expect((await cobros(mesa.id)).map(p => p.splitType)).toEqual([antes, despues])
      expect((await loQueVeLaTerminal(mesa.id)).falta).toBe(100)
    },
  )

  it('el efectivo que la terminal guardó sin red con otra forma de dividir también entra', async () => {
    const mesa = await mesaDeTres()
    await cobrar(mesa.id, 'EQUALPARTS', 100)
    const efectivo = await cobrar(mesa.id, 'PERPRODUCT', 100, {
      method: 'CASH',
      merchantAccountId: undefined,
      authorizationNumber: undefined,
      paidProductsId: [mesa.platillos[2]],
      isOfflineReplay: true,
    })
    expect(efectivo).toMatchObject({ status: 'COMPLETED', method: 'CASH', splitType: 'PERPRODUCT' })
    expect(await loQueVeLaTerminal(mesa.id)).toEqual({ falta: 100, pagados: [mesa.platillos[2]] })
  })

  it('el efectivo cierra la cuenta mientras la tarjeta «por producto» espera su turno: se registra con su platillo y la cuenta sigue como «pago completo»', async () => {
    const mesa = await mesaDeTres()
    await abonoEnEfectivo(mesa.id, 300)
    const pagada = await orden(mesa.id)
    expect(pagada).toMatchObject({ splitType: 'FULLPAYMENT', paymentStatus: 'PAID' })
    // Como la leyó la tarjeta, antes de que el efectivo la cerrara.
    await prisma.order.update({ where: { id: mesa.id }, data: { splitType: null, paymentStatus: 'PENDING', status: 'CONFIRMED' } })

    let soltar = () => {}
    const efectivoTermina = new Promise<void>(r => (soltar = r))
    let tomado = (_sesion: number) => {}
    const candadoTomado = new Promise<number>(r => (tomado = r))
    const cierre = prisma.$transaction(
      async tx => {
        await tx.$queryRaw`SELECT id FROM "Order" WHERE id = ${mesa.id} FOR UPDATE`
        const [{ sesion }] = await tx.$queryRaw<{ sesion: number }[]>`SELECT pg_backend_pid() AS sesion`
        tomado(sesion)
        await efectivoTermina
        await tx.order.update({
          where: { id: mesa.id },
          data: { splitType: pagada.splitType, paymentStatus: pagada.paymentStatus, status: pagada.status },
        })
      },
      { timeout: 20_000 },
    )
    const sesionDelCierre = await candadoTomado
    const tarjeta = cobrar(mesa.id, 'PERPRODUCT', 100, { paidProductsId: [mesa.platillos[0]] })
    const espera = async () => {
      const [fila] = await prisma.$queryRaw<{ n: bigint }[]>`
        SELECT COUNT(*) AS n FROM pg_stat_activity WHERE ${sesionDelCierre}::int = ANY(pg_blocking_pids(pid))`
      return Number(fila.n) > 0
    }
    const espero = await f.esperar(espera, 10_000)
    soltar()
    await cierre
    expect(espero).toBe(true)

    expect(await tarjeta).toMatchObject({ status: 'COMPLETED', splitType: 'PERPRODUCT' })
    // La cuenta se leyó sin forma, pero el efectivo ya escribió la suya: no se pisa.
    expect(await orden(mesa.id)).toMatchObject({ splitType: 'FULLPAYMENT', paymentStatus: 'PAID' })
    expect((await loQueVeLaTerminal(mesa.id)).pagados).toEqual([mesa.platillos[0]])
    expect(await f.esperar(async () => (await sobrepagos(mesa.id)).length > 0)).toBe(true)
  })

  it.each(FORMAS.filter(forma => forma !== 'PERPRODUCT'))(
    'la tarjeta «por producto» que llega cuando la cuenta de «%s» ya se pagó conserva su forma y su platillo',
    async forma => {
      const mesa = await mesaDeTres()
      await cobrar(mesa.id, forma, 100)
      await cobrar(mesa.id, 'FULLPAYMENT', 200)
      expect(await orden(mesa.id)).toMatchObject({ splitType: forma, paymentStatus: 'PAID' })

      const tardia = await cobrar(mesa.id, 'PERPRODUCT', 100, { paidProductsId: [mesa.platillos[0]] })

      expect(tardia).toMatchObject({ status: 'COMPLETED', splitType: 'PERPRODUCT' })
      // Igual que si hubiera llegado antes del cierre: sólo ese platillo es de quien lo cobró (sin reparto, la meta por piezas le acreditaba la
      // mesa entera).
      expect((await loQueVeLaTerminal(mesa.id)).pagados).toEqual([mesa.platillos[0]])
      expect(await f.esperar(async () => (await sobrepagos(mesa.id)).length > 0)).toBe(true)
    },
  )

  it('reintentar la tarjeta con su misma llave, cuando la cuenta ya cambió de forma, devuelve el mismo cobro', async () => {
    const mesa = await mesaDeTres()
    const registro = { ...f.registroDeLaTerminal({ attemptId: randomUUID(), amount: 10000 }), splitType: 'EQUALPARTS' } as any
    const primera = await recordOrderPayment(f.venueId, mesa.id, registro, f.staffId)
    await abonoEnEfectivo(mesa.id, 60)
    const otra = await recordOrderPayment(f.venueId, mesa.id, { ...registro }, f.staffId)
    expect(otra.id).toBe(primera.id)
    expect(await cobros(mesa.id)).toHaveLength(2)
  })
})
