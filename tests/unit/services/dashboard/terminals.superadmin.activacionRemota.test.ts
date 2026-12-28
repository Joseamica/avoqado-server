import { prismaMock } from '@tests/__helpers__/setup'

import { sendRemoteActivation } from '@/services/dashboard/terminals.superadmin.service'

// hz:7d798c6d:D2 — el dueño lee este motivo tal cual en Mi Organización: en español.
const nueva = {
  id: 't1',
  venueId: 'v1',
  type: 'TPV_ANDROID',
  serialNumber: 'AVQD-1',
  activatedAt: null,
  lastHeartbeat: null,
  lastActivationStatusCheckAt: null,
  status: 'PENDING_ACTIVATION',
}

beforeEach(() => {
  prismaMock.$transaction.mockImplementation((cb: any) => cb(prismaMock))
  prismaMock.terminal.updateMany.mockResolvedValue({ count: 1 })
  prismaMock.tpvCommandQueue.findMany.mockResolvedValue([]) // ninguna migración en curso
  prismaMock.tpvCommandQueue.create.mockResolvedValue({ id: 'c1', correlationId: 'x1', status: 'COMPLETED' } as never)
})

it.each([
  ['retirada que nunca se conectó', { status: 'RETIRED' }, /está retirada/],
  ['retirada que ya se había conectado', { status: 'RETIRED', lastHeartbeat: new Date() }, /está retirada/],
  ['retirada que ya estaba activada', { status: 'RETIRED', activatedAt: new Date() }, /está retirada/],
  ['ya activada', { activatedAt: new Date() }, /ya está activada/],
  ['sin número de serie', { serialNumber: null }, /número de serie/],
  ['tableta o impresora', { type: 'KDS', lastHeartbeat: new Date() }, /no admite/],
])('🔴 activar a distancia una %s: dice el motivo y no la toca', async (_, cambios, motivo) => {
  prismaMock.terminal.findUnique.mockResolvedValue({ ...nueva, ...cambios } as never)

  await expect(sendRemoteActivation('t1', 's1')).rejects.toThrow(motivo)
  expect(prismaMock.terminal.updateMany).not.toHaveBeenCalled()
})

// hz:4c6cc82a:D6 — sin activar, la app no late: haber preguntado `activation-status` es lo que dice que ya está encendida.
it.each([
  ['que nunca se ha encendido', {}, false, /^Terminal activada\. En cuanto se encienda con internet, pide el PIN\.$/],
  ['parada en «Activar Terminal»', { lastActivationStatusCheckAt: new Date() }, true, /pide el PIN sola en unos segundos/],
  ['que preguntó ayer y está apagada', { lastActivationStatusCheckAt: new Date(Date.now() - 864e5) }, false, /En cuanto se encienda/],
  ['que late, porque la habían desactivado', { lastHeartbeat: new Date() }, true, /pide el PIN sola en unos segundos/],
])('🔴 una %s se activa en el momento, y dice qué sigue', async (_, cambios, terminalOnline, message) => {
  prismaMock.terminal.findUnique.mockResolvedValue({ ...nueva, ...cambios } as never)

  await expect(sendRemoteActivation('t1', 's1')).resolves.toMatchObject({
    commandId: 'c1',
    correlationId: 'x1',
    status: 'COMPLETED',
    queued: false,
    terminalOnline,
    message: expect.stringMatching(message),
    terminal: { id: 't1', serialNumber: 'AVQD-1' },
  })
  expect(prismaMock.terminal.updateMany).toHaveBeenCalledWith({
    where: { id: 't1', venueId: 'v1', status: { not: 'RETIRED' }, activatedAt: null },
    data: expect.objectContaining({ status: 'ACTIVE', activatedAt: expect.any(Date), activatedBy: 's1', activationCode: null }),
  })
  // Sólo el renglón ya cerrado del historial: nada que la terminal pueda recoger después.
  expect(prismaMock.tpvCommandQueue.create.mock.calls).toEqual([[{ data: expect.objectContaining({ status: 'COMPLETED' }) }]])
})
