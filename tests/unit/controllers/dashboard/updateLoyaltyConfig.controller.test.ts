/**
 * Guardar la configuración de lealtad desde el panel: quién guarda queda en el registro de actividad («¿quién quitó el pan de los
 * sellos?»). El controlador pasa `authContext.userId` como `staffId` al servicio; sin él, el registro se quedaba sin autor.
 */
jest.mock('@/utils/prismaClient', () => ({ __esModule: true, default: {} }))
jest.mock('@/services/dashboard/loyalty.dashboard.service', () => ({ updateLoyaltyConfig: jest.fn(), getLoyaltyConfig: jest.fn() }))

import { updateLoyaltyConfig as updateLoyaltyConfigService } from '@/services/dashboard/loyalty.dashboard.service'
import { updateLoyaltyConfig } from '@/controllers/dashboard/loyalty.dashboard.controller'

const servicio = updateLoyaltyConfigService as jest.Mock

const res = () => {
  const r: any = {}
  r.status = jest.fn().mockReturnValue(r)
  r.json = jest.fn().mockReturnValue(r)
  return r
}

beforeEach(() => jest.clearAllMocks())

describe('updateLoyaltyConfig (controlador del panel)', () => {
  it('pasa authContext.userId como staffId y responde con lo que guardó el servicio', async () => {
    servicio.mockResolvedValue({ id: 'c1', stampsEnabled: true })
    const r = res()

    await updateLoyaltyConfig(
      { params: { venueId: 'v1' }, body: { stampsEnabled: true }, authContext: { userId: 'st1', venueId: 'v1' } } as any,
      r,
    )

    expect(servicio).toHaveBeenCalledWith('v1', { stampsEnabled: true }, 'st1')
    expect(r.status).toHaveBeenCalledWith(200)
    expect(r.json).toHaveBeenCalledWith({ id: 'c1', stampsEnabled: true })
  })

  it('sin authContext no inventa un autor: staffId llega undefined', async () => {
    servicio.mockResolvedValue({ id: 'c1' })

    await updateLoyaltyConfig({ params: { venueId: 'v1' }, body: { active: false } } as any, res())

    expect(servicio).toHaveBeenCalledWith('v1', { active: false }, undefined)
  })
})
