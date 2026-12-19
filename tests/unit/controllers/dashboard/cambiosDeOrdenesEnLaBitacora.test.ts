/**
 * hz:cf054374:D3: cancelar o reintentar una orden a una terminal, cancelar un lote, y editar o borrar un programado o una
 * geovalla quedan en la bitácora del dueño (`ActivityLog`). Antes sólo quedaba el alta (hz:ca1aa9d3:D1).
 */
import { prismaMock } from '@tests/__helpers__/setup'

const logActionMock = jest.fn()

jest.mock('@/services/dashboard/activity-log.service', () => ({
  logAction: (...args: unknown[]) => logActionMock(...args),
}))
jest.mock('@/middlewares/permisoDelTipoDeComando.middleware', () => ({
  exigirPermisoDelTipoDeComando: jest.fn().mockResolvedValue(undefined),
}))

import {
  cancelBulkOperation,
  cancelCommand,
  deleteGeofenceRule,
  deleteScheduledCommand,
  retryCommand,
  updateGeofenceRule,
  updateScheduledCommand,
} from '@/controllers/dashboard/tpv-command.dashboard.controller'
import { tpvCommandExecutionService } from '@/services/tpv/command-execution.service'

const correr = async (fn: any, params: Record<string, string>, body: Record<string, unknown> = {}) => {
  const req: any = { params: { venueId: 'venue-1', ...params }, body, authContext: { userId: 'staff-1' } }
  const res: any = { status: jest.fn().mockReturnThis(), json: jest.fn() }
  const next = jest.fn()
  await fn(req, res, next)
  return { error: next.mock.calls[0]?.[0] }
}

const orden = { id: 'cmd-1', venueId: 'venue-1', terminalId: 'term-1', commandType: 'LOCK', status: 'FAILED' }

beforeEach(() => {
  logActionMock.mockReset().mockResolvedValue(undefined)
  ;(prismaMock as any).scheduledCommand = { findUnique: jest.fn(), update: jest.fn(), delete: jest.fn() }
  ;(prismaMock as any).geofenceRule = { findUnique: jest.fn(), update: jest.fn(), delete: jest.fn() }
  ;(prismaMock as any).bulkCommandOperation = { findUnique: jest.fn(), update: jest.fn() }
})

afterEach(() => jest.restoreAllMocks())

describe('cambios a órdenes de terminales en la bitácora del dueño', () => {
  it('cancelar una orden: con quién, a qué terminal, qué orden y el motivo', async () => {
    prismaMock.tpvCommandQueue.findUnique.mockResolvedValue({ ...orden, status: 'PENDING' } as any)
    jest.spyOn(tpvCommandExecutionService, 'cancelCommand').mockResolvedValue(undefined as any)
    const { error } = await correr(cancelCommand, { commandId: 'cmd-1' }, { reason: 'error' })
    expect(error).toBeUndefined()
    expect(logActionMock).toHaveBeenCalledWith({
      staffId: 'staff-1',
      venueId: 'venue-1',
      action: 'TPV_COMMAND_CANCELLED',
      entity: 'Terminal',
      entityId: 'term-1',
      data: { command: 'LOCK', reason: 'error' },
    })
    expect(logActionMock).toHaveBeenCalledTimes(1)
  })

  it('si cancelar falla, no queda en la bitácora', async () => {
    prismaMock.tpvCommandQueue.findUnique.mockResolvedValue({ ...orden, status: 'COMPLETED' } as any)
    jest.spyOn(tpvCommandExecutionService, 'cancelCommand').mockRejectedValue(new Error('ya terminó'))
    const { error } = await correr(cancelCommand, { commandId: 'cmd-1' })
    expect(error).toBeDefined()
    expect(logActionMock).not.toHaveBeenCalled()
  })

  it('reintentar una orden fallida', async () => {
    prismaMock.tpvCommandQueue.findUnique.mockResolvedValueOnce(orden as any).mockResolvedValueOnce({ ...orden, status: 'SENT' } as any)
    prismaMock.terminal.findUnique.mockResolvedValue({ venueId: 'venue-1' } as any)
    prismaMock.tpvCommandQueue.updateMany.mockResolvedValue({ count: 1 })
    jest.spyOn(tpvCommandExecutionService, 'sendCommandToTerminal').mockResolvedValue(undefined as any)
    const { error } = await correr(retryCommand, { commandId: 'cmd-1' })
    expect(error).toBeUndefined()
    expect(logActionMock).toHaveBeenCalledWith({
      staffId: 'staff-1',
      venueId: 'venue-1',
      action: 'TPV_COMMAND_RETRIED',
      entity: 'Terminal',
      entityId: 'term-1',
      data: { command: 'LOCK' },
    })
    expect(logActionMock).toHaveBeenCalledTimes(1)
  })

  it('un reintento que no se re-arma (la terminal se fue) no queda en la bitácora', async () => {
    prismaMock.tpvCommandQueue.findUnique.mockResolvedValue(orden as any)
    prismaMock.terminal.findUnique.mockResolvedValue({ venueId: 'otra' } as any)
    const { error } = await correr(retryCommand, { commandId: 'cmd-1' })
    expect(error).toBeDefined()
    expect(logActionMock).not.toHaveBeenCalled()
  })

  it('cancelar un lote', async () => {
    ;(prismaMock as any).bulkCommandOperation.findUnique.mockResolvedValue({
      id: 'op-1',
      venueId: 'venue-1',
      status: 'IN_PROGRESS',
      commandType: 'RESTART',
    })
    prismaMock.tpvCommandQueue.updateMany.mockResolvedValue({ count: 2 })
    await correr(cancelBulkOperation, { operationId: 'op-1' }, { reason: 'mal' })
    expect(logActionMock).toHaveBeenCalledWith({
      staffId: 'staff-1',
      venueId: 'venue-1',
      action: 'TPV_BULK_OPERATION_CANCELLED',
      entity: 'BulkCommandOperation',
      entityId: 'op-1',
      data: { command: 'RESTART', bulk: true, reason: 'mal' },
    })
    expect(logActionMock).toHaveBeenCalledTimes(1)
  })

  it('editar y borrar un programado', async () => {
    const prog = { id: 'sch-1', venueId: 'venue-1', commandType: 'RESTART', name: 'Noche' }
    ;(prismaMock as any).scheduledCommand.findUnique.mockResolvedValue(prog)
    ;(prismaMock as any).scheduledCommand.update.mockResolvedValue({ ...prog, name: 'Madrugada' })
    await correr(updateScheduledCommand, { scheduleId: 'sch-1' }, { name: 'Madrugada' })
    expect(logActionMock).toHaveBeenLastCalledWith({
      staffId: 'staff-1',
      venueId: 'venue-1',
      action: 'TPV_SCHEDULED_COMMAND_UPDATED',
      entity: 'ScheduledCommand',
      entityId: 'sch-1',
      data: { command: 'RESTART', name: 'Madrugada' },
    })
    // Lo que se borró manda (Codex r1 #3): si otro lo renombró entre la lectura y el borrado, sale el nombre final.
    ;(prismaMock as any).scheduledCommand.delete.mockResolvedValue({ ...prog, name: 'Madrugada' })
    await correr(deleteScheduledCommand, { scheduleId: 'sch-1' })
    expect(logActionMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        action: 'TPV_SCHEDULED_COMMAND_DELETED',
        entityId: 'sch-1',
        data: { command: 'RESTART', name: 'Madrugada' },
      }),
    )
    expect(logActionMock).toHaveBeenCalledTimes(2)
  })

  it('editar y borrar una geovalla', async () => {
    const regla = { id: 'geo-1', venueId: 'venue-1', name: 'Zona' }
    ;(prismaMock as any).geofenceRule.findUnique.mockResolvedValue(regla)
    ;(prismaMock as any).geofenceRule.update.mockResolvedValue(regla)
    await correr(updateGeofenceRule, { ruleId: 'geo-1' }, { radiusMeters: 200 })
    expect(logActionMock).toHaveBeenLastCalledWith({
      staffId: 'staff-1',
      venueId: 'venue-1',
      action: 'TPV_GEOFENCE_RULE_UPDATED',
      entity: 'GeofenceRule',
      entityId: 'geo-1',
      data: { name: 'Zona' },
    })
    ;(prismaMock as any).geofenceRule.delete.mockResolvedValue({ ...regla, name: 'Zona 2' })
    await correr(deleteGeofenceRule, { ruleId: 'geo-1' })
    expect(logActionMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ action: 'TPV_GEOFENCE_RULE_DELETED', entityId: 'geo-1', data: { name: 'Zona 2' } }),
    )
    expect(logActionMock).toHaveBeenCalledTimes(2)
  })

  it('un programado o una geovalla de otra sucursal no se toca ni queda en la bitácora', async () => {
    ;(prismaMock as any).scheduledCommand.findUnique.mockResolvedValue({ id: 'sch-1', venueId: 'otra' })
    ;(prismaMock as any).geofenceRule.findUnique.mockResolvedValue({ id: 'geo-1', venueId: 'otra' })
    await correr(deleteScheduledCommand, { scheduleId: 'sch-1' })
    await correr(deleteGeofenceRule, { ruleId: 'geo-1' })
    expect(logActionMock).not.toHaveBeenCalled()
  })
})
