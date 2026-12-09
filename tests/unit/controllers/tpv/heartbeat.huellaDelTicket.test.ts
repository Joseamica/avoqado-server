/**
 * hz:41d22374:D2 · B (founder, 9-dic): el DUEÑO cambia el texto del pie en el panel y la terminal lo imprime en unos 30 s. El
 * latido de 30 s (sin sesión, pantalla cualquiera) trae `receiptVersion`, la huella del ticket de SU negocio; la terminal la
 * compara con la suya y, si cambió, baja el ticket por la ruta de siempre. El latido nunca se cae por esto.
 */
import { processHeartbeat } from '@/controllers/tpv/heartbeat.tpv.controller'
import { huellaDelTicket } from '@/services/customer-display/venueSignatures'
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
jest.mock('@/services/customer-display/venueSignatures', () => ({ huellaDelTicket: jest.fn() }))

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

it('P1 Codex r8 #3: una base lenta (1.2 s) no deja el texto viejo: el latido espera esa lectura y trae la huella', async () => {
  huella.mockReturnValue(new Promise(resolve => setTimeout(() => resolve('h-lenta'), 1200)))
  const res = respuesta()
  await processHeartbeat(latido(), res, jest.fn())
  expect(res.json.mock.calls[0][0].receiptVersion).toBe('h-lenta')
})

it('P1 Codex r8 #1: cada latido hace UNA lectura de la huella, sin memoria compartida que se apile', async () => {
  huella.mockResolvedValueOnce('h1').mockResolvedValueOnce('h2')
  const r1 = respuesta()
  const r2 = respuesta()
  await processHeartbeat(latido(), r1, jest.fn())
  await processHeartbeat(latido(), r2, jest.fn())
  expect(huella).toHaveBeenCalledTimes(2)
  expect(r1.json.mock.calls[0][0].receiptVersion).toBe('h1')
  expect(r2.json.mock.calls[0][0].receiptVersion).toBe('h2') // el cambio del DUEÑO llega en el siguiente latido
})
