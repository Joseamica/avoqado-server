/**
 * hz:58b9ff48:D1 (Codex r1 #2): al abrir «Programar comandos» y «Gestionar geovallas» a los puestos del negocio, una regla sólo
 * puede apuntar a terminales de SU sucursal, como el envío en lote (`executeBulkCommand`). Antes guardaba cualquier id.
 */
import { prismaMock } from '@tests/__helpers__/setup'
import { createGeofenceRule, createScheduledCommand } from '@/controllers/dashboard/tpv-command.dashboard.controller'

const correr = async (fn: any, body: Record<string, unknown>) => {
  const req: any = { params: { venueId: 'venue-1' }, body, authContext: { userId: 'staff-1' } }
  const res: any = { status: jest.fn().mockReturnThis(), json: jest.fn() }
  const next = jest.fn()
  await fn(req, res, next)
  return { res, error: next.mock.calls[0]?.[0] }
}

const programado = { terminalIds: ['t-ajena'], commandType: 'RESTART', scheduledFor: new Date(Date.now() + 3600_000), name: 'Noche' }
const geovalla = {
  terminalIds: ['t-ajena'],
  name: 'Zona',
  latitude: 19.4,
  longitude: -99.1,
  radiusMeters: 100,
  triggerType: 'EXIT',
  action: 'LOCK',
}

describe('reglas de comandos: sólo terminales de la sucursal', () => {
  // El mock global no trae estos dos modelos.
  beforeEach(() => {
    ;(prismaMock as any).scheduledCommand = { create: jest.fn() }
    ;(prismaMock as any).geofenceRule = { create: jest.fn() }
  })

  it.each([
    ['programado', createScheduledCommand, programado, 'scheduledCommand'],
    ['geovalla', createGeofenceRule, geovalla, 'geofenceRule'],
  ] as const)('🔴 %s con una terminal de otra sucursal: 400 y no se guarda', async (_n, fn, body, modelo) => {
    prismaMock.terminal.count.mockResolvedValue(0)
    const { error } = await correr(fn, body)
    expect(error).toMatchObject({ statusCode: 400 })
    expect((prismaMock as any)[modelo].create).not.toHaveBeenCalled()
    expect(prismaMock.terminal.count).toHaveBeenCalledWith({ where: { id: { in: ['t-ajena'] }, venueId: 'venue-1' } })
  })

  it.each([
    ['programado', createScheduledCommand, programado, 'scheduledCommand'],
    ['geovalla', createGeofenceRule, geovalla, 'geofenceRule'],
  ] as const)('%s con una terminal propia: se guarda (201)', async (_n, fn, body, modelo) => {
    prismaMock.terminal.count.mockResolvedValue(1)
    ;(prismaMock as any)[modelo].create.mockResolvedValue({ id: 'r-1' })
    const { res, error } = await correr(fn, body)
    expect(error).toBeUndefined()
    expect(res.status).toHaveBeenCalledWith(201)
  })

  it('una geovalla sin terminales (todas las de la sucursal) no consulta terminales y se guarda', async () => {
    ;(prismaMock as any).geofenceRule.create.mockResolvedValue({ id: 'r-1' })
    const { res } = await correr(createGeofenceRule, { ...geovalla, terminalIds: undefined })
    expect(prismaMock.terminal.count).not.toHaveBeenCalled()
    expect(res.status).toHaveBeenCalledWith(201)
  })
})
