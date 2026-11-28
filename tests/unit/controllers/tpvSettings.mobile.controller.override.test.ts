import { Request, Response, NextFunction } from 'express'
import prisma from '@/utils/prismaClient'
import { getVenueTpvSettings } from '@/controllers/mobile/tpvSettings.mobile.controller'
import { UpdateVenueSettingsSchema } from '@/schemas/dashboard/venueSettings.schema'
import { updateVenueSettings } from '@/services/dashboard/venueSettings.dashboard.service'

jest.mock('@/utils/prismaClient', () => {
  const db: Record<string, unknown> = {
    terminal: { findMany: jest.fn() },
    venueSettings: { findUnique: jest.fn(), upsert: jest.fn() },
    venue: { findUnique: jest.fn() },
    // Guardar el modo de redondeo va en una transacción con candado (Codex código r3 #3): el `tx` es este mismo cliente falso.
    $queryRaw: jest.fn(),
    activityLog: { create: jest.fn() },
  }
  db.$transaction = jest.fn(async (fn: (tx: unknown) => unknown) => fn(db))
  return { __esModule: true, default: db }
})
jest.mock('@/services/access/basePlan.service', () => ({ getVenuePlanInfo: jest.fn().mockResolvedValue(undefined) }))
jest.mock('@/services/dashboard/tpv.dashboard.service', () => ({ getTpvSettings: jest.fn().mockResolvedValue(null) }))
jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))
jest.mock('@/config/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}))

describe('GET /mobile/venues/:venueId/settings — managerPinOverrideEnabled', () => {
  let req: Partial<Request>
  let res: Partial<Response>
  let next: NextFunction
  let json: jest.Mock

  beforeEach(() => {
    jest.clearAllMocks()
    json = jest.fn()
    res = { json } as any
    next = jest.fn()
    req = { params: { venueId: 'venue_1' }, headers: {} } as any
    ;(prisma.terminal.findMany as jest.Mock).mockResolvedValue([])
    // receiptInfo fuera de foco aquí: null ⇒ el bloque se omite y el contrato
    // viejo queda byte a byte (lo cubre tpvSettings.mobile.controller.test.ts).
    ;(prisma.venue.findUnique as jest.Mock).mockResolvedValue(null)
  })

  // 1. NUEVO
  it('devuelve true cuando el venue lo activó', async () => {
    ;(prisma.venueSettings.findUnique as jest.Mock).mockResolvedValue({
      promotionsPanelCashier: 'TAB',
      promotionsPanelCustomer: 'SIDE_PANEL',
      managerPinOverrideEnabled: true,
    })
    await getVenueTpvSettings(req as Request, res as Response, next)
    expect(json.mock.calls[0][0].data.managerPinOverrideEnabled).toBe(true)
  })

  it('devuelve false cuando el venue no tiene fila de settings (nace OFF)', async () => {
    ;(prisma.venueSettings.findUnique as jest.Mock).mockResolvedValue(null)
    await getVenueTpvSettings(req as Request, res as Response, next)
    expect(json.mock.calls[0][0].data.managerPinOverrideEnabled).toBe(false)
  })

  it('lo pide explícitamente en el select — si no, llegaría undefined y el POS lo leería como apagado', async () => {
    ;(prisma.venueSettings.findUnique as jest.Mock).mockResolvedValue(null)
    await getVenueTpvSettings(req as Request, res as Response, next)
    expect(prisma.venueSettings.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ select: expect.objectContaining({ managerPinOverrideEnabled: true }) }),
    )
  })

  it('el PUT del dashboard acepta el campo', () => {
    const parsed = UpdateVenueSettingsSchema.safeParse({
      params: { venueId: 'venue_1' },
      body: { managerPinOverrideEnabled: true },
      query: {},
    })
    expect(parsed.success).toBe(true)
    expect((parsed as any).data.body.managerPinOverrideEnabled).toBe(true)
  })

  // 2. REGRESIÓN: el contrato viejo no se movió
  it('sigue devolviendo terminals, settings, activeTerminalId, deviceTerminal y promotions', async () => {
    ;(prisma.venueSettings.findUnique as jest.Mock).mockResolvedValue(null)
    await getVenueTpvSettings(req as Request, res as Response, next)
    const data = json.mock.calls[0][0].data
    expect(data).toHaveProperty('terminals')
    expect(data).toHaveProperty('settings')
    expect(data).toHaveProperty('activeTerminalId')
    expect(data).toHaveProperty('deviceTerminal')
    expect(data.promotions).toEqual({ panelCashier: 'TAB', panelCustomer: 'SIDE_PANEL' })
  })
})

describe('GET /mobile/venues/:venueId/settings — cashRoundingMode (redondeo de efectivo)', () => {
  let json: jest.Mock
  const req = { params: { venueId: 'venue_1' }, headers: {} } as unknown as Request
  const leer = async () => {
    json = jest.fn()
    await getVenueTpvSettings(req, { json } as unknown as Response, jest.fn())
    return json.mock.calls[0][0].data
  }

  beforeEach(() => {
    jest.clearAllMocks()
    ;(prisma.terminal.findMany as jest.Mock).mockResolvedValue([])
    ;(prisma.venue.findUnique as jest.Mock).mockResolvedValue({ id: 'venue_1' })
  })

  it("devuelve 'OFF' cuando el venue no tiene fila de settings (nace apagado)", async () => {
    ;(prisma.venueSettings.findUnique as jest.Mock).mockResolvedValue(null)
    expect((await leer()).cashRoundingMode).toBe('OFF')
  })

  it("devuelve 'UP' después de guardarlo desde el PUT del dashboard", async () => {
    let fila: Record<string, unknown> | null = null
    ;(prisma.venueSettings.findUnique as jest.Mock).mockImplementation(async () => fila)
    ;(prisma.venueSettings.upsert as jest.Mock).mockImplementation(async ({ create, update }: any) => {
      fila = fila ? { ...fila, ...update } : { id: 's1', cashRoundingMode: 'OFF', ...create }
      return fila
    })
    await updateVenueSettings('venue_1', { cashRoundingMode: 'UP' }, 'staff_1')
    expect((await leer()).cashRoundingMode).toBe('UP')
  })

  it('lo pide explícitamente en el select', async () => {
    ;(prisma.venueSettings.findUnique as jest.Mock).mockResolvedValue(null)
    await leer()
    expect(prisma.venueSettings.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ select: expect.objectContaining({ cashRoundingMode: true }) }),
    )
  })

  it('si la lectura de la fila falla, lo omite (el POS conserva lo que tenía) y los settings salen igual', async () => {
    ;(prisma.venueSettings.findUnique as jest.Mock).mockRejectedValue(new Error('db caída'))
    const data = await leer()
    expect(data).not.toHaveProperty('cashRoundingMode')
    expect(data.componentsStatus.promotionsPanel).toBe('failed')
    expect(data.managerPinOverrideEnabled).toBe(false)
  })
})
