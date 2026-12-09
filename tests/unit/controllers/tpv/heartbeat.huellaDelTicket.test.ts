/**
 * hz:41d22374:D2 · B (founder, 9-dic): el DUEÑO cambia el texto del pie en el panel y la terminal lo imprime en unos 30 s. El
 * latido de 30 s (sin sesión, pantalla cualquiera) trae `receiptVersion`, la huella del ticket de SU negocio; la terminal la
 * compara con la suya y, si cambió, baja el ticket por la ruta de siempre. El latido nunca se cae por esto.
 */
import {
  olvidarHuellasDelTicket,
  processHeartbeat,
  TOPE_DE_LA_HUELLA_MS,
  VIGENCIA_DE_LA_HUELLA_MS,
} from '@/controllers/tpv/heartbeat.tpv.controller'
import { huellaDelTicket } from '@/services/dashboard/receiptLayout/devicePayload.service'
import prisma from '@/utils/prismaClient'

jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    appUpdate: { findFirst: jest.fn().mockResolvedValue(null), findUnique: jest.fn() },
    terminal: { findFirst: jest.fn() },
    venuePaymentConfig: { findUnique: jest.fn() },
    venue: { findUnique: jest.fn() },
    organizationPaymentConfig: { findUnique: jest.fn() },
    merchantAccount: { findMany: jest.fn().mockResolvedValue([]) },
  },
}))
jest.mock('@/services/tpv/tpv-health.service', () => ({
  tpvHealthService: {
    processHeartbeat: jest.fn(),
    getPendingCommands: jest.fn().mockResolvedValue([]),
    getTerminalHealth: jest.fn().mockResolvedValue({ status: 'ACTIVE' }),
  },
}))
jest.mock('@/communication/sockets/terminal-registry', () => ({ terminalRegistry: { register: jest.fn() } }))
jest.mock('@/services/dashboard/receiptLayout/devicePayload.service', () => ({ huellaDelTicket: jest.fn() }))

const terminal = prisma.terminal.findFirst as jest.Mock
const huella = huellaDelTicket as jest.Mock

const latido = () =>
  ({
    body: { terminalId: 'N860W000001', timestamp: new Date().toISOString(), status: 'ACTIVE', version: '2.24.0' },
    headers: {},
    socket: {},
  }) as any
const respuesta = () => {
  const res: any = { status: jest.fn(), json: jest.fn() }
  res.status.mockReturnValue(res)
  return res
}

beforeEach(() => {
  jest.clearAllMocks()
  jest.useRealTimers()
  olvidarHuellasDelTicket()
  terminal.mockResolvedValue({ id: 't1', venueId: 'v1', name: 'Caja', brand: 'NEXGO', assignedMerchantIds: [] })
})

it('trae la huella del ticket del negocio de la terminal', async () => {
  huella.mockResolvedValue('abcdef0123456789')
  const res = respuesta()
  await processHeartbeat(latido(), res, jest.fn())
  expect(huella).toHaveBeenCalledWith('v1')
  expect(res.status).toHaveBeenCalledWith(200)
  expect(res.json.mock.calls[0][0].receiptVersion).toBe('abcdef0123456789')
})

it('sin ticket completo, el latido sale sin huella (la terminal conserva lo suyo)', async () => {
  huella.mockResolvedValue(null)
  const res = respuesta()
  await processHeartbeat(latido(), res, jest.fn())
  expect(res.status).toHaveBeenCalledWith(200)
  expect(res.json.mock.calls[0][0]).not.toHaveProperty('receiptVersion', expect.anything())
})

it('P1 si armar la huella truena, el latido sigue: 200 y sin huella', async () => {
  huella.mockRejectedValue(new Error('base caída'))
  const res = respuesta()
  const next = jest.fn()
  await processHeartbeat(latido(), res, next)
  expect(next).not.toHaveBeenCalled()
  expect(res.status).toHaveBeenCalledWith(200)
  expect(res.json.mock.calls[0][0].receiptVersion).toBeUndefined()
})

it('terminal desconocida: no hay negocio, no hay huella', async () => {
  terminal.mockResolvedValue(null)
  const res = respuesta()
  await processHeartbeat(latido(), res, jest.fn())
  expect(huella).not.toHaveBeenCalled()
  expect(res.json.mock.calls[0][0].receiptVersion).toBeUndefined()
})

it('P1 Codex r5 #5: si la huella tarda más de 1 s, el latido contesta sin ella (la sonda de la terminal espera 8 s)', async () => {
  huella.mockReturnValue(new Promise(() => {})) // la base se quedó colgada armando el ticket
  const res = respuesta()
  const inicio = Date.now()
  await processHeartbeat(latido(), res, jest.fn())
  expect(Date.now() - inicio).toBeLessThan(TOPE_DE_LA_HUELLA_MS + 1500)
  expect(res.status).toHaveBeenCalledWith(200)
  expect(res.json.mock.calls[0][0].receiptVersion).toBeUndefined()
})

it('P1 Codex r6 #3: las terminales del mismo negocio comparten UNA lectura del ticket por 10 s', async () => {
  huella.mockResolvedValue('h1')
  for (let i = 0; i < 3; i++) await processHeartbeat(latido(), respuesta(), jest.fn())
  expect(huella).toHaveBeenCalledTimes(1)
})

it('P1 Codex r6 #3: con la base colgada no se apilan lecturas: los latidos esperan la misma', async () => {
  huella.mockReturnValue(new Promise(() => {}))
  await processHeartbeat(latido(), respuesta(), jest.fn())
  await processHeartbeat(latido(), respuesta(), jest.fn())
  expect(huella).toHaveBeenCalledTimes(1)
})

it('P1 Codex r7 #3: una lectura colgada se reemplaza a los 10 s y el texto nuevo llega sin esperar el minuto', async () => {
  const ahora = Date.now()
  const reloj = jest.spyOn(Date, 'now').mockReturnValue(ahora)
  huella.mockReturnValueOnce(new Promise(() => {})).mockResolvedValueOnce('h2')
  await processHeartbeat(latido(), respuesta(), jest.fn()) // se cuelga: sale sin huella
  reloj.mockReturnValue(ahora + VIGENCIA_DE_LA_HUELLA_MS + 1)
  const res = respuesta()
  await processHeartbeat(latido(), res, jest.fn())
  expect(res.json.mock.calls[0][0].receiptVersion).toBe('h2')
  expect(huella).toHaveBeenCalledTimes(2)
  reloj.mockRestore()
})

it('P1 a los 10 s la huella se vuelve a leer (el texto nuevo llega), y una lectura fallida se reintenta en el siguiente latido', async () => {
  const ahora = Date.now()
  const reloj = jest.spyOn(Date, 'now').mockReturnValue(ahora)
  huella.mockRejectedValueOnce(new Error('base caída')).mockResolvedValueOnce('h1').mockResolvedValueOnce('h2')
  await processHeartbeat(latido(), respuesta(), jest.fn()) // falla: sin huella
  const res1 = respuesta()
  await processHeartbeat(latido(), res1, jest.fn()) // reintenta
  expect(res1.json.mock.calls[0][0].receiptVersion).toBe('h1')
  reloj.mockReturnValue(ahora + VIGENCIA_DE_LA_HUELLA_MS + 1)
  const res2 = respuesta()
  await processHeartbeat(latido(), res2, jest.fn())
  expect(res2.json.mock.calls[0][0].receiptVersion).toBe('h2')
  expect(huella).toHaveBeenCalledTimes(3)
  reloj.mockRestore()
})
