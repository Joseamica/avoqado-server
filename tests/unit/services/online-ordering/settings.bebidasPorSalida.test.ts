jest.mock('@/services/dashboard/activity-log.service', () => ({
  ...jest.requireActual('@/services/dashboard/activity-log.service'),
  logAction: jest.fn(async () => undefined),
}))

import { Prisma } from '@prisma/client'
import { prismaMock } from '@tests/__helpers__/setup'
import { settingsPatchBody } from '@/schemas/online-ordering.schema'
import { logAction } from '@/services/dashboard/activity-log.service'
import { DEFAULT_CONFIG, getSettings, updateSettings } from '@/services/online-ordering/settings.service'

// Shake al salir de clase (hz:a5bfc2b4:D1): piezas que acepta TODA la barra, entre todas las clientas, por ventana de salida; 6 de fábrica.
const row = (o: Record<string, unknown> = {}) => ({
  id: 'set1',
  venueId: 'v1',
  enabled: true,
  minOrderAmount: new Prisma.Decimal('50.00'),
  defaultPrepMinutes: 20,
  acceptsPayAtPickup: true,
  acceptsCardOnline: true,
  manualPause: false,
  pausedUntil: null,
  hours: null,
  lastInboxPollAt: null,
  requiresAcceptance: true,
  lastToPayPollAt: null,
  bebidasPorSalida: 6,
  ...o,
})

describe('bebidasPorSalida', () => {
  beforeEach(() => jest.mocked(logAction).mockClear())

  it('sin fila, bebidasPorSalida es 6', async () => {
    prismaMock.onlineOrderingSettings.findUnique.mockResolvedValue(null)
    expect(DEFAULT_CONFIG.bebidasPorSalida).toBe(6)
    await expect(getSettings('v1')).resolves.toMatchObject({ bebidasPorSalida: 6 })
  })

  it('con fila, lee el valor guardado', async () => {
    prismaMock.onlineOrderingSettings.findUnique.mockResolvedValue(row({ bebidasPorSalida: 12 }) as any)
    await expect(getSettings('v1')).resolves.toMatchObject({ bebidasPorSalida: 12 })
  })

  it.each([0, 101, 2.5])('%s no pasa el esquema del PATCH: sólo enteros de 1 a 100', valor => {
    const r = settingsPatchBody.safeParse({ bebidasPorSalida: valor })
    expect(r.success).toBe(false)
  })

  it('PATCH 10 pasa el esquema, se guarda y no toca lo demás', async () => {
    expect(settingsPatchBody.safeParse({ bebidasPorSalida: 10 }).success).toBe(true)
    prismaMock.onlineOrderingSettings.findUnique.mockResolvedValue(row() as any)
    prismaMock.onlineOrderingSettings.upsert.mockResolvedValue(row({ bebidasPorSalida: 10 }) as any)

    const out = await updateSettings('v1', { bebidasPorSalida: 10 }, 'staff1')

    const call = prismaMock.onlineOrderingSettings.upsert.mock.calls[0][0] as any
    expect(call.update).toEqual({ bebidasPorSalida: 10 })
    expect(out.bebidasPorSalida).toBe(10)
    expect(out.minOrderAmount).toBe(50)
  })

  it('la bitácora trae el «de → a»; guardar el mismo número no', async () => {
    prismaMock.onlineOrderingSettings.findUnique.mockResolvedValue(row() as any)
    prismaMock.onlineOrderingSettings.upsert.mockResolvedValue(row() as any)
    for (const bebidasPorSalida of [10, 6]) await updateSettings('v1', { bebidasPorSalida }, 'staff1')
    const [cambia, igual] = jest.mocked(logAction).mock.calls.map(([x]) => x.data)
    expect(cambia).toMatchObject({ changed: ['bebidasPorSalida'], bebidasPorSalida: { de: 6, a: 10 } })
    expect(igual).not.toHaveProperty('bebidasPorSalida')
  })
})
