import { organizationDashboardService } from '@/services/organization-dashboard/organizationDashboard.service'
import AppError from '@/errors/AppError'

jest.mock('@/utils/prismaClient', () => ({ __esModule: true, default: {} }))

// Regresión (2-dic): un rango de más de 90 días en el «Mapa de Ventas» contestaba 500 en inglés
// («Date range cannot exceed 90 days»). Es un error del que pide, no del servidor: 400 en español.
describe('mapas del tablero (ventas y asistencia): rango de más de 90 días', () => {
  const casos = [
    ['getSalesHeatmap', organizationDashboardService.getSalesHeatmap.bind(organizationDashboardService)],
    ['getAttendanceHeatmap', organizationDashboardService.getAttendanceHeatmap.bind(organizationDashboardService)],
  ] as const

  it.each(casos)('%s contesta 400 con el texto en español', async (_nombre, fn) => {
    const err = await fn('org-1', '2026-01-30', '2026-11-30', 'MANAGER', 'staff-1').catch(e => e)
    expect(err).toBeInstanceOf(AppError)
    expect(err.statusCode).toBe(400)
    expect(err.message).toBe('El rango no puede pasar de 90 días')
  })
})
