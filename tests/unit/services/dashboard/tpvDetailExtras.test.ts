/**
 * Aparatos claros, Paso 1: lo que la ficha del aparato agrega para decir su papel, su comanda y su menú (campos opcionales).
 */
const mockPrisma: any = {
  venueAreaTicketSettings: { findUnique: jest.fn() },
  terminalMenu: { findMany: jest.fn() },
  activityLog: { findFirst: jest.fn() },
}
const mockFeature = jest.fn()
jest.mock('../../../../src/utils/prismaClient', () => ({ __esModule: true, default: mockPrisma }))
jest.mock('../../../../src/services/access/basePlan.service', () => ({ venueHasFeatureAccess: (...a: unknown[]) => mockFeature(...a) }))

import { extrasDeLaFicha } from '../../../../src/services/dashboard/tpvDetailExtras'

const VENUE = 'v1'
const PC = { id: 't1', type: 'POS_ANDROID' as const, version: '2.25.33-escritorio' }
const MENU = { id: 'm1', name: 'Cremería y Panadería' }

beforeEach(() => {
  jest.clearAllMocks()
  mockFeature.mockResolvedValue(true)
  mockPrisma.venueAreaTicketSettings.findUnique.mockResolvedValue({ enabled: true })
  mockPrisma.terminalMenu.findMany.mockResolvedValue([{ menu: MENU }])
  mockPrisma.activityLog.findFirst.mockResolvedValue(null)
})

describe('extrasDeLaFicha', () => {
  it('vales prendidos y plan: areaTicketsEnabled; los menús elegidos con su nombre', async () => {
    expect(await extrasDeLaFicha(VENUE, PC)).toEqual({
      areaTicketsEnabled: true,
      deviceMenus: { menus: [MENU], needsAppUpdate: false },
      screenLock: { lastChange: null },
    })
    expect(mockPrisma.terminalMenu.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { terminalId: 't1', menu: { venueId: VENUE, active: true, appliesToDevices: true } } }),
    )
  })

  it('vales apagados en el negocio o sin plan: false', async () => {
    mockPrisma.venueAreaTicketSettings.findUnique.mockResolvedValue({ enabled: false })
    expect((await extrasDeLaFicha(VENUE, PC)).areaTicketsEnabled).toBe(false)
    mockPrisma.venueAreaTicketSettings.findUnique.mockResolvedValue({ enabled: true })
    mockFeature.mockImplementation((_v: string, code: string) => Promise.resolve(code !== 'AREA_TICKETS'))
    expect((await extrasDeLaFicha(VENUE, PC)).areaTicketsEnabled).toBe(false)
  })

  it('sin menús elegidos = «Todos» (lista vacía)', async () => {
    mockPrisma.terminalMenu.findMany.mockResolvedValue([])
    expect((await extrasDeLaFicha(VENUE, PC)).deviceMenus).toEqual({ menus: [], needsAppUpdate: false })
  })

  it('sin el plan del menú del aparato la elección no aplica: «Todos», como en la PC', async () => {
    mockFeature.mockImplementation((_v: string, code: string) => Promise.resolve(code !== 'DEVICE_MENUS'))
    expect((await extrasDeLaFicha(VENUE, PC)).deviceMenus).toEqual({ menus: [], needsAppUpdate: false })
  })

  it('con una app que todavía no aplica el menú: needsAppUpdate', async () => {
    expect((await extrasDeLaFicha(VENUE, { ...PC, version: '2.22.2-escritorio' })).deviceMenus).toEqual({
      menus: [MENU],
      needsAppUpdate: true,
    })
  })

  it('una terminal de cobro (TPV) no tiene menú del aparato: no lee menús', async () => {
    const r = await extrasDeLaFicha(VENUE, { ...PC, type: 'TPV_ANDROID' as any })
    expect(r).toEqual({ areaTicketsEnabled: true })
    expect(mockPrisma.terminalMenu.findMany).not.toHaveBeenCalled()
  })

  it('si algo falla, la ficha sigue: sin campos extra', async () => {
    mockPrisma.venueAreaTicketSettings.findUnique.mockRejectedValue(new Error('se cayó'))
    expect(await extrasDeLaFicha(VENUE, PC)).toEqual({})
  })

  // Bloqueo de pantalla (30-nov): el último cambio de la bitácora, para la pestaña «Seguridad» del DASHBOARD.
  it('POS de ANDROID o WINDOWS: el último cambio del bloqueo de pantalla (quién, cuándo y desde dónde)', async () => {
    const at = new Date('2026-11-30T18:00:00Z')
    mockPrisma.activityLog.findFirst.mockResolvedValue({ createdAt: at, data: { source: 'POS' }, staff: { firstName: 'Persona', lastName: 'Prueba' } })
    expect((await extrasDeLaFicha(VENUE, { ...PC, type: 'POS_DESKTOP' as any })).screenLock).toEqual({
      lastChange: { at, by: 'Persona Prueba', source: 'POS' },
    })
    expect(mockPrisma.activityLog.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { entity: 'Terminal', entityId: 't1', venueId: VENUE, action: 'TERMINAL_SCREEN_LOCK_UPDATED' } }),
    )
  })

  it('un iPad no tiene bloqueo de pantalla: no lee la bitácora', async () => {
    const r = await extrasDeLaFicha(VENUE, { ...PC, type: 'POS_IOS' as any })
    expect(r).not.toHaveProperty('screenLock')
    expect(mockPrisma.activityLog.findFirst).not.toHaveBeenCalled()
  })

  it('si la bitácora falla, la ficha sale con lo demás', async () => {
    mockPrisma.activityLog.findFirst.mockRejectedValue(new Error('se cayó'))
    const r = await extrasDeLaFicha(VENUE, PC)
    expect(r).toMatchObject({ areaTicketsEnabled: true, deviceMenus: { menus: [MENU], needsAppUpdate: false } })
    expect(r).not.toHaveProperty('screenLock')
  })
})
