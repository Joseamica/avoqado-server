import { prismaMock } from '@tests/__helpers__/setup'

const queueCommandMock = jest.fn()
jest.mock('@/services/tpv/command-queue.service', () => ({ tpvCommandQueueService: { queueCommand: queueCommandMock } }))

import { sendRemoteActivation } from '@/services/dashboard/terminals.superadmin.service'

// hz:7d798c6d:D2 — el dueño lee este motivo tal cual en Mi Organización: en español, y a una retirada nunca se le pide encenderla.
const nueva = { id: 't1', serialNumber: 'AVQD-1', activatedAt: null, lastHeartbeat: null, status: 'PENDING_ACTIVATION' }

it.each([
  ['retirada que nunca se conectó', { status: 'RETIRED' }, /está retirada/],
  ['retirada que ya se había conectado', { status: 'RETIRED', lastHeartbeat: new Date() }, /está retirada/],
  ['retirada que ya estaba activada', { status: 'RETIRED', activatedAt: new Date() }, /está retirada/],
  ['ya activada', { activatedAt: new Date() }, /ya está activada/],
  ['sin número de serie', { serialNumber: null }, /número de serie/],
  ['nueva, sin encender', {}, /Enciéndela y conéctala a internet/],
])('🔴 activar a distancia una %s: dice el motivo y no manda la orden', async (_, cambios, motivo) => {
  prismaMock.terminal.findUnique.mockResolvedValue({ ...nueva, ...cambios } as never)

  await expect(sendRemoteActivation('t1', 's1')).rejects.toThrow(motivo)
  expect(queueCommandMock).not.toHaveBeenCalled()
})
