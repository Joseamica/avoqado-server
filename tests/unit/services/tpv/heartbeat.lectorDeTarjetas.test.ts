/**
 * Motor propio de cobro (hito 3, entrega 4): la terminal dice en cada latido quién usa su lector (`systemInfo.lectorDeTarjetas`). La
 * ficha del SUPERADMIN lo enseña y se refresca sola cuando CAMBIA, nunca en cada latido.
 */
import { tpvHealthService } from '@/services/tpv/tpv-health.service'
import { broadcastSuperadminTerminalUpdate } from '@/communication/sockets'
import prisma from '@/utils/prismaClient'

jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: { terminal: { findUnique: jest.fn(), findFirst: jest.fn(), update: jest.fn() } },
}))
jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  broadcastSuperadminTerminalUpdate: jest.fn(),
  broadcastTpvStatusUpdate: jest.fn(),
  broadcastTpvCommandStatusChanged: jest.fn(),
}))
jest.mock('@/services/tpv/command-queue.service', () => ({ __esModule: true, tpvCommandQueueService: {} }))

const latido = async (guardado: object | null, systemInfo?: object) => {
  const terminal = { id: 't1', venueId: 'v1', status: 'ACTIVE', activatedAt: new Date(), systemInfo: guardado }
  ;(prisma.terminal.findUnique as jest.Mock).mockResolvedValue(terminal)
  ;(prisma.terminal.findFirst as jest.Mock).mockResolvedValue(terminal)
  ;(prisma.terminal.update as jest.Mock).mockImplementation(({ data }) => Promise.resolve({ ...terminal, ...data }))
  await tpvHealthService.processHeartbeat({ terminalId: 't1', timestamp: new Date().toISOString(), status: 'ACTIVE', systemInfo })
}

beforeEach(() => jest.clearAllMocks())

it.each([
  ['cambió de SDK a MOTOR', { lectorDeTarjetas: 'SDK' }, { lectorDeTarjetas: 'MOTOR' }, 1],
  ['la app nueva lo dice por primera vez', { platform: 'Android' }, { lectorDeTarjetas: 'SDK' }, 1],
  ['sigue igual', { lectorDeTarjetas: 'MOTOR' }, { lectorDeTarjetas: 'MOTOR', uptime: 9 }, 0],
  ['una app que no lo reporta', { platform: 'Android' }, { platform: 'Android', uptime: 9 }, 0],
  ['un latido sin systemInfo', { lectorDeTarjetas: 'MOTOR' }, undefined, 0],
  ['una terminal nueva que no lo reporta', null, undefined, 0],
])('%s', async (_caso, guardado, manda, veces) => {
  await latido(guardado, manda)
  expect(broadcastSuperadminTerminalUpdate).toHaveBeenCalledTimes(veces)
  if (veces) expect(broadcastSuperadminTerminalUpdate).toHaveBeenCalledWith('t1')
})
