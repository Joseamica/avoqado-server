/**
 * Qué sucursal le toca a una sesión del panel que nació sin sucursal (H0, hz:99e19f75:D9 y D22). A quién sí y a quién no se prueba contra
 * Postgres real en tests/integration/invitation/altaSuperadminOrgExistente.integration.test.ts. La renovación en sí
 * (`renovarSesionConLaSucursal`) se prueba con «Entrar» en tests/unit/controllers/onboarding/sesionTrasElAlta.test.ts.
 */
import { sucursalParaSesionSinSucursal } from '@/services/onboarding/sesionTrasElAlta'
import { prismaMock } from '@tests/__helpers__/setup'

beforeEach(() => jest.clearAllMocks())

describe('sucursalParaSesionSinSucursal', () => {
  it('con una que opera, no busca entre las suspendidas', async () => {
    prismaMock.staffVenue.findFirst.mockResolvedValueOnce({ venueId: 'a' })
    await expect(sucursalParaSesionSinSucursal('staff-1')).resolves.toBe('a')
    expect(prismaMock.staffVenue.findFirst).toHaveBeenCalledTimes(1)
  })

  it('sin ninguna que opere, la suspendida; y si tampoco hay, ninguna', async () => {
    prismaMock.staffVenue.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({ venueId: 's' })
    await expect(sucursalParaSesionSinSucursal('staff-1')).resolves.toBe('s')
    prismaMock.staffVenue.findFirst.mockResolvedValue(null)
    await expect(sucursalParaSesionSinSucursal('staff-1')).resolves.toBeNull()
  })

  it('las dos búsquedas miran sólo lo de ESA persona, activa, y ordenan por la última que aceptó (con desempate fijo)', async () => {
    prismaMock.staffVenue.findFirst.mockResolvedValue(null)
    await sucursalParaSesionSinSucursal('staff-1')
    expect(prismaMock.staffVenue.findFirst).toHaveBeenCalledTimes(2)
    for (const [consulta] of prismaMock.staffVenue.findFirst.mock.calls) {
      expect(consulta).toMatchObject({
        where: { staffId: 'staff-1', active: true, staff: { active: true } },
        orderBy: [{ startDate: 'desc' }, { venueId: 'asc' }],
      })
    }
  })
})
