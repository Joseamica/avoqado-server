/**
 * Qué sucursal le toca a una sesión del panel que nació sin sucursal (H0, hz:99e19f75:D9 y D22). A quién sí y a quién no se prueba contra
 * Postgres real en tests/integration/invitation/altaSuperadminOrgExistente.integration.test.ts. La renovación en sí
 * (`renovarSesionConLaSucursal`) se prueba con «Entrar» en tests/unit/controllers/onboarding/sesionTrasElAlta.test.ts.
 */
import { sucursalParaSesionSinSucursal } from '@/services/onboarding/sesionTrasElAlta'
import { prismaMock } from '@tests/__helpers__/setup'

beforeEach(() => jest.clearAllMocks())

const fila = (venueId: string, status: string) => ({ venueId, venue: { status } })

describe('sucursalParaSesionSinSucursal', () => {
  it.each([
    ['la primera que opera, en el orden de la consulta', [fila('b', 'ONBOARDING'), fila('a', 'ACTIVE')], 'b'],
    ['una que opera antes que una suspendida más reciente', [fila('s', 'SUSPENDED'), fila('a', 'ACTIVE')], 'a'],
    ['la suspendida si no hay otra', [fila('s', 'ADMIN_SUSPENDED')], 's'],
    ['ninguna', [], null],
  ])('%s', async (_caso, filas, esperada) => {
    prismaMock.staffVenue.findMany.mockResolvedValue(filas)
    await expect(sucursalParaSesionSinSucursal('staff-1')).resolves.toBe(esperada)
  })

  it('sólo mira lo de ESA persona, activa, y ordena por la última que aceptó (con desempate fijo)', async () => {
    prismaMock.staffVenue.findMany.mockResolvedValue([])
    await sucursalParaSesionSinSucursal('staff-1')
    expect(prismaMock.staffVenue.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ staffId: 'staff-1', active: true, staff: { active: true } }),
        orderBy: [{ startDate: 'desc' }, { venueId: 'asc' }],
      }),
    )
  })
})
