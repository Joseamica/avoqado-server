import { permitCommand, processHeartbeat } from '@/controllers/tpv/heartbeat.tpv.controller'
import { tpvCommandQueueService } from '@/services/tpv/command-queue.service'
import { tpvHealthService } from '@/services/tpv/tpv-health.service'
jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: { appUpdate: { findFirst: jest.fn(), findUnique: jest.fn() }, terminal: { findFirst: jest.fn() } },
}))
jest.mock('@/services/tpv/tpv-health.service', () => ({
  tpvHealthService: { processHeartbeat: jest.fn(), getPendingCommands: jest.fn(), getTerminalHealth: jest.fn() },
}))
jest.mock('@/services/tpv/command-credential.service', () => ({
  issueCommandCredential: jest.fn(),
  resolveCommandTerminal: jest.fn().mockResolvedValue({ id: 't1', commandSessionId: 'boot2' }),
}))
jest.mock('@/services/tpv/command-queue.service', () => ({
  tpvCommandQueueService: { updateCommandStatus: jest.fn().mockResolvedValue(true) },
}))
jest.mock('@/communication/sockets/terminal-registry', () => ({ terminalRegistry: { register: jest.fn() } }))
const response = () => {
  const res: any = { status: jest.fn(), json: jest.fn() }
  res.status.mockReturnValue(res)
  return res
}
beforeEach(() => jest.clearAllMocks())
it('P2 empty heartbeat returns 400 before querying Prisma', async () => {
  const res = response()
  const next = jest.fn()
  await processHeartbeat({ body: {}, headers: {}, socket: {} } as any, res, next)
  expect(res.status).toHaveBeenCalledWith(400)
  expect(tpvHealthService.processHeartbeat).not.toHaveBeenCalled()
})

// hz:f41aa8e2:D2: `resumeMigration` lo manda sólo la TPV cuyo borrado espera las ventas que faltan subir. Las anteriores no lo mandan.
it.each([
  ['la TPV nueva', { resumeMigration: 'true' }, { executionSessionId: 'boot2', resumeMigration: true }],
  ['una TPV anterior', {}, { executionSessionId: 'boot2' }],
])('el permiso de %s llega con lo que esa versión sabe hacer', async (_, extra, esperado) => {
  const res = response()
  await permitCommand({ body: { terminalId: 'AVQD-1', commandId: 'c1', sessionId: 'boot2', ...extra } } as any, res, jest.fn())
  expect(tpvCommandQueueService.updateCommandStatus).toHaveBeenCalledWith('c1', 'EXECUTING', undefined, undefined, 't1', esperado)
  expect(res.status).toHaveBeenCalledWith(200)
})
