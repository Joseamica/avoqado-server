/**
 * Al publicar conviven dos SERVIDORES ~90 s (hz:fefe1a4f:D5) — contra Postgres REAL. Sólo el que ENTREGÓ un cobro puede decir que esa
 * terminal se fue: para el otro, «no está conectada aquí» no prueba nada, porque puede estar cobrando con el vecino. Sin esto, el viejo
 * que acaba de soltar a una terminal daba por ido, a los 10 s, el cobro que el nuevo le acaba de mandar.
 */
import prisma from '@/utils/prismaClient'
import { terminalPaymentService } from '@/services/terminal-payment.service'
import socketManager from '@/communication/sockets/managers/socketManager'
import { terminalRegistry } from '@/communication/sockets/terminal-registry'
import { INSTANCIA } from '@/utils/instancia'
import { crearFixture, exigirBaseDesechable, exigir, type Fixture } from './webhookCheckpoint.fixture'

jest.mock('@/communication/sockets/managers/socketManager', () => {
  const sm = { getServer: jest.fn(), getBroadcastingService: jest.fn(() => null) }
  return { __esModule: true, default: sm, socketManager: sm }
})
jest.mock('@/communication/sockets/terminal-registry', () => ({
  normalizeTerminalId: (id: string) => jest.requireActual('@/utils/terminalSerial').terminalIdentityKey(id),
  terminalRegistry: { getTerminal: jest.fn(), getAllTerminalIds: jest.fn(() => []) },
}))
jest.mock('@/services/alerts/opsAlert.service', () => ({ sendOpsAlert: jest.fn() }))

const svc = terminalPaymentService as any
let f: Fixture
const hace = (ms: number) => new Date(Date.now() - ms)
const esperar = (ms: number) => new Promise(r => setTimeout(r, ms))
const estado = async (requestId: string) => (await exigir(prisma.terminalPaymentRequest.findUnique({ where: { requestId } }))).status
const entrega = (proceso?: string) => ({
  deliveryAttempts: 1,
  deliveryProvenance: {
    deliveries: [
      {
        protocol: 'DURABLE',
        ackVersion: 1,
        cancelDispositionVersion: 2,
        probeVersion: 1,
        socketId: 's',
        at: new Date().toISOString(),
        replay: false,
        ...(proceso && { proceso }),
      },
    ],
  },
})

beforeAll(async () => {
  exigirBaseDesechable()
  f = await crearFixture('relevo')
})
beforeEach(() => {
  process.env.TERMINAL_PAYMENT_SIN_RESPUESTA_MS = '150'
  ;(socketManager.getServer as jest.Mock).mockReturnValue({ sockets: { sockets: new Map() }, to: () => ({ emit: jest.fn() }) })
  ;(terminalRegistry.getTerminal as jest.Mock).mockReturnValue(undefined) // aquí no está conectada
})
afterEach(async () => {
  for (const mapa of [svc.cierresSinRespuesta, svc.desconexiones] as Map<string, NodeJS.Timeout>[]) {
    for (const t of mapa.values()) clearTimeout(t)
    mapa.clear()
  }
  svc.sinConexionVista.clear()
  delete process.env.TERMINAL_PAYMENT_SIN_RESPUESTA_MS
  await f.limpiar()
})
afterAll(() => f.destruir())

it('🔴 la terminal soltada ya cobra con el otro: a los 10 s su cobro sigue vivo', async () => {
  const s = await f.solicitud({ acknowledgedAt: new Date(), ...entrega('otro-servidor') })
  terminalPaymentService.alDesconectarseLaTerminal(f.serial, f.venueId)
  await esperar(600)
  expect(await estado(s.requestId)).toBe('SENT')
})

it('la que cobraba con ESTE y de verdad se fue: a los 10 s entra a «sin respuesta», como siempre', async () => {
  const s = await f.solicitud({ acknowledgedAt: new Date(), ...entrega(INSTANCIA.id) })
  terminalPaymentService.alDesconectarseLaTerminal(f.serial, f.venueId)
  for (let i = 0; i < 100 && (await estado(s.requestId)) === 'SENT'; i++) await esperar(20)
  expect(await estado(s.requestId)).not.toBe('SENT')
})

describe('el vigía, con una terminal que no está conectada aquí', () => {
  const dosPasadas = async () => {
    const ahora = Date.now()
    await terminalPaymentService.preguntarPorSolicitudesSinFinal(new Date(ahora))
    return terminalPaymentService.preguntarPorSolicitudesSinFinal(new Date(ahora + 1_000))
  }

  it('🔴 un cobro que entregó el otro sigue vivo aunque lleve 100 s', async () => {
    const s = await f.solicitud({ acknowledgedAt: hace(100_000), ...entrega('otro-servidor') })
    expect(await dosPasadas()).toMatchObject({ entradas: 0 })
    expect(await estado(s.requestId)).toBe('SENT')
  })

  it('…y a los 150 s (tope de una llamada al SDK) sí se cierra: nadie espera para siempre si el otro ya murió', async () => {
    await f.solicitud({ acknowledgedAt: hace(151_000), ...entrega('otro-servidor') })
    expect(await dosPasadas()).toMatchObject({ entradas: 1 })
  })

  it('la ausencia cuenta desde que se ve: pasado el tope se cierra en esa misma pasada', async () => {
    await f.solicitud({ acknowledgedAt: hace(140_000), ...entrega('otro-servidor') })
    const ahora = Date.now()
    expect(await terminalPaymentService.preguntarPorSolicitudesSinFinal(new Date(ahora))).toMatchObject({ entradas: 0 })
    expect(await terminalPaymentService.preguntarPorSolicitudesSinFinal(new Date(ahora + 30_000))).toMatchObject({ entradas: 1 })
  })

  it.each([
    ['que entregó éste', INSTANCIA.id],
    ['de antes de que se anotara el servidor', undefined],
  ])('un cobro %s se cierra a los 60 s, como siempre', async (_, proceso) => {
    await f.solicitud({ acknowledgedAt: hace(61_000), ...entrega(proceso) })
    expect(await dosPasadas()).toMatchObject({ entradas: 1 })
  })
})

it('cada entrega anota qué servidor la hizo', async () => {
  const s = await f.solicitud({ status: 'PENDING', deliveryProvenance: { deliveries: [] } })
  await svc.recordDelivery(s.requestId, f.venueId, { terminalPaymentAckVersion: 1 }, 's1', false)
  const { deliveryProvenance } = await exigir(prisma.terminalPaymentRequest.findUnique({ where: { requestId: s.requestId } }))
  expect(deliveryProvenance).toMatchObject({ deliveries: [{ socketId: 's1', proceso: INSTANCIA.id }] })
})

describe('qué terminales se usaron hace poco (para no soltarlas al publicar)', () => {
  const tocadaHace = (requestId: string, ms: number) =>
    prisma.terminalPaymentRequest.update({ where: { requestId }, data: { updatedAt: hace(ms) } })

  it.each<[string, Record<string, unknown>, number, boolean]>([
    ['cobrada hace 4 min', { status: 'COMPLETED', deliveryAttempts: 1 }, 4 * 60_000, true],
    ['cobrada hace 6 min', { status: 'COMPLETED', deliveryAttempts: 1 }, 6 * 60_000, false],
    ['en vuelo, aunque lleve 6 min sin moverse', { status: 'SENT', deliveryAttempts: 1 }, 6 * 60_000, true],
    ['en vuelo y todavía sin entregar', { status: 'PENDING', deliveryAttempts: 0 }, 0, true],
    // Le sale a la cajera si cobra justo en el relevo: no puede dejar a la terminal otros 90 s con el viejo.
    ['«no está conectada» hace un momento', { status: 'FAILED', deliveryAttempts: 0 }, 0, false],
    ['«no cobrado» hace 6 min', { status: 'FAILED', failureCode: 'NO_EVIDENCE_AFTER_WINDOW', deliveryAttempts: 1 }, 6 * 60_000, false],
  ])('%s', async (_, cambios, ms, usada) => {
    const s = await f.solicitud(cambios as never)
    await tocadaHace(s.requestId, ms)
    expect((await terminalPaymentService.terminalesUsadasHacePoco()).has(s.terminalId)).toBe(usada)
  })
})
