/**
 * hz:ca1aa9d3:D1: mandar una orden a una terminal (bloquear, reiniciar, en lote) o dar de alta un programado o una geovalla
 * queda en la bitácora del dueño (`ActivityLog`), además de en su tabla propia. Antes sólo quedaba en la tabla.
 * La orden usa el mismo asiento que el panel de la organización (`COMMAND_SENT`, orgTerminals.service.ts).
 */
import { prismaMock } from '@tests/__helpers__/setup'

const logActionMock = jest.fn()
const queueCommandMock = jest.fn()
const healthSendCommandMock = jest.fn()

jest.mock('@/services/dashboard/activity-log.service', () => ({
  logAction: (...args: unknown[]) => logActionMock(...args),
}))
jest.mock('@/services/tpv/command-queue.service', () => ({
  ...jest.requireActual('@/services/tpv/command-queue.service'),
  tpvCommandQueueService: { queueCommand: (...a: unknown[]) => queueCommandMock(...a) },
}))
jest.mock('@/services/tpv/tpv-health.service', () => ({
  tpvHealthService: { sendCommand: (...a: unknown[]) => healthSendCommandMock(...a) },
}))

import { createGeofenceRule, createScheduledCommand } from '@/controllers/dashboard/tpv-command.dashboard.controller'
import { sendTpvCommand } from '@/controllers/dashboard/tpv.dashboard.controller'
import { tpvCommandExecutionService } from '@/services/tpv/command-execution.service'
import { sendRemoteActivation } from '@/services/dashboard/terminals.superadmin.service'

const correr = async (fn: any, body: Record<string, unknown>, extra: Record<string, unknown> = {}) => {
  const req: any = { params: { venueId: 'venue-1' }, body, authContext: { userId: 'staff-1' }, ...extra }
  const res: any = { status: jest.fn().mockReturnThis(), json: jest.fn() }
  const next = jest.fn()
  await fn(req, res, next)
  return { res, error: next.mock.calls[0]?.[0] }
}

const fichaDeLaTerminal = { params: { venueId: 'venue-1', terminalId: 'term-1' }, tpvCommandTarget: { id: 'term-1', venueId: 'venue-1' } }
// Encolado sin terminal en línea: `executeCommand` no intenta mandarla por socket.
const encolada = (replayed = false) => ({ commandId: 'cmd-1', status: 'QUEUED', queued: true, terminalOnline: false, replayed })

beforeEach(() => {
  logActionMock.mockReset().mockResolvedValue(undefined)
  queueCommandMock.mockReset()
  healthSendCommandMock.mockReset()
  prismaMock.staff.findUnique.mockResolvedValue({ firstName: 'Ana', lastName: 'Ruiz' } as any)
  ;(prismaMock as any).scheduledCommand = { create: jest.fn() }
  ;(prismaMock as any).geofenceRule = { create: jest.fn() }
})

describe('órdenes a terminales en la bitácora del dueño', () => {
  it('bloquear desde la ficha de la terminal queda como «Comando enviado», con quién, a qué terminal y qué orden', async () => {
    healthSendCommandMock.mockResolvedValue(encolada())
    prismaMock.terminal.updateMany.mockResolvedValue({ count: 1 })
    const { error } = await correr(sendTpvCommand, { command: 'LOCK', payload: { reason: 'robo' } }, fichaDeLaTerminal)
    expect(error).toBeUndefined()
    expect(logActionMock).toHaveBeenCalledWith({
      staffId: 'staff-1',
      venueId: 'venue-1',
      action: 'COMMAND_SENT',
      entity: 'Terminal',
      entityId: 'term-1',
      data: { command: 'LOCK' },
    })
  })

  it('un reintento del mismo envío (replayed) no escribe otra fila', async () => {
    healthSendCommandMock.mockResolvedValue(encolada(true))
    await correr(sendTpvCommand, { command: 'RESTART' }, fichaDeLaTerminal)
    expect(logActionMock).not.toHaveBeenCalled()
  })

  it('si la orden no se pudo mandar, no queda en la bitácora', async () => {
    healthSendCommandMock.mockRejectedValue(new Error('no'))
    const { error } = await correr(sendTpvCommand, { command: 'RESTART' }, fichaDeLaTerminal)
    expect(error).toBeDefined()
    expect(logActionMock).not.toHaveBeenCalled()
  })

  it('orden suelta por la cola (tpv-commands) queda igual', async () => {
    queueCommandMock.mockResolvedValue(encolada())
    await tpvCommandExecutionService.executeCommand({
      terminalId: 'term-2',
      venueId: 'venue-1',
      commandType: 'RESTART',
      requestedBy: 'staff-1',
    } as any)
    expect(logActionMock).toHaveBeenCalledWith({
      staffId: 'staff-1',
      venueId: 'venue-1',
      action: 'COMMAND_SENT',
      entity: 'Terminal',
      entityId: 'term-2',
      data: { command: 'RESTART' },
    })
  })

  it('orden en lote: una fila por terminal que la recibió, marcada «en lote», como en el panel de la organización', async () => {
    queueCommandMock.mockResolvedValue(encolada())
    await tpvCommandExecutionService.executeCommand({
      terminalId: 'term-3',
      venueId: 'venue-1',
      commandType: 'LOCK',
      requestedBy: 'staff-1',
      bulkOperationId: 'op-1',
    } as any)
    expect(logActionMock).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'COMMAND_SENT', entityId: 'term-3', data: { command: 'LOCK', bulk: true } }),
    )
  })

  it('una orden del sistema (programado o geovalla al dispararse) queda sin persona, nunca con «system» como empleado', async () => {
    queueCommandMock.mockResolvedValue(encolada())
    await tpvCommandExecutionService.executeCommand({
      terminalId: 't',
      venueId: 'venue-1',
      commandType: 'LOCK',
      requestedBy: 'system',
    } as any)
    expect(logActionMock).toHaveBeenCalledWith(expect.objectContaining({ staffId: null }))
  })

  it('reintento por la cola (replayed): no escribe otra fila', async () => {
    queueCommandMock.mockResolvedValue(encolada(true))
    await tpvCommandExecutionService.executeCommand({
      terminalId: 't',
      venueId: 'venue-1',
      commandType: 'LOCK',
      requestedBy: 'staff-1',
    } as any)
    expect(logActionMock).not.toHaveBeenCalled()
  })

  it('alta de una orden programada', async () => {
    prismaMock.terminal.count.mockResolvedValue(1)
    ;(prismaMock as any).scheduledCommand.create.mockResolvedValue({ id: 'sch-1' })
    await correr(createScheduledCommand, {
      terminalIds: ['term-1'],
      commandType: 'RESTART',
      scheduledFor: new Date('2027-01-05T03:00:00Z'),
      name: 'Noche',
    })
    expect(logActionMock).toHaveBeenCalledWith({
      staffId: 'staff-1',
      venueId: 'venue-1',
      action: 'TPV_SCHEDULED_COMMAND_CREATED',
      entity: 'ScheduledCommand',
      entityId: 'sch-1',
      data: { command: 'RESTART', name: 'Noche' },
    })
  })

  it('alta de una geovalla', async () => {
    ;(prismaMock as any).geofenceRule.create.mockResolvedValue({ id: 'geo-1' })
    await correr(createGeofenceRule, {
      name: 'Zona',
      latitude: 19.4,
      longitude: -99.1,
      radiusMeters: 100,
      triggerType: 'EXIT',
      action: 'LOCK',
    })
    expect(logActionMock).toHaveBeenCalledWith({
      staffId: 'staff-1',
      venueId: 'venue-1',
      action: 'TPV_GEOFENCE_RULE_CREATED',
      entity: 'GeofenceRule',
      entityId: 'geo-1',
      data: { name: 'Zona', radiusMeters: 100, triggerType: 'EXIT', command: 'LOCK' },
    })
  })

  it('activación a distancia (SUPERADMIN y panel de la organización): queda una fila; el segundo toque no escribe otra', async () => {
    const sinActivar = {
      id: 'term-9',
      venueId: 'venue-1',
      name: 'Caja',
      type: 'TPV_ANDROID',
      serialNumber: 'AVQD-1',
      activatedAt: null,
      lastHeartbeat: new Date(),
      status: 'INACTIVE',
      venue: { id: 'venue-1', name: 'S', slug: 's' },
    } as any
    // Los dos toques la leen sin activar; el segundo pierde al escribir y al releerla ya lo está.
    prismaMock.terminal.findUnique
      .mockResolvedValueOnce(sinActivar)
      .mockResolvedValueOnce(sinActivar)
      .mockResolvedValueOnce({ ...sinActivar, status: 'ACTIVE', activatedAt: new Date() })
    prismaMock.$transaction.mockImplementation((cb: any) => cb(prismaMock))
    prismaMock.tpvCommandQueue.create.mockResolvedValue({ id: 'c1', correlationId: 'x1', status: 'COMPLETED' } as any)
    prismaMock.terminal.updateMany.mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 })
    await sendRemoteActivation('term-9', 'staff-1')
    await expect(sendRemoteActivation('term-9', 'staff-1')).rejects.toThrow('Esta terminal ya está activada.')
    expect(logActionMock).toHaveBeenCalledTimes(1)
    expect(logActionMock).toHaveBeenCalledWith({
      staffId: 'staff-1',
      venueId: 'venue-1',
      action: 'COMMAND_SENT',
      entity: 'Terminal',
      entityId: 'term-9',
      data: { command: 'REMOTE_ACTIVATE' },
    })
  })
})
