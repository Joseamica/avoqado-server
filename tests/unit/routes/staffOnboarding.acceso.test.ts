/**
 * «No mostrar de nuevo» del Inicio regresaba: la puerta del estado del onboarding sólo miraba la fila de la
 * persona en ESA sucursal, así que al dueño de la organización le contestaba 403 al leer y al guardar.
 */
import { prismaMock } from '@tests/__helpers__/setup'
import { requireVenueAccess } from '@/routes/dashboard/staffOnboarding.routes'

async function pasa() {
  const res: any = { status: jest.fn(() => res), json: jest.fn(() => res) }
  const next = jest.fn()
  await requireVenueAccess({ authContext: { userId: 'u', role: 'OWNER' }, params: { venueId: 'v' } } as any, res, next)
  return next.mock.calls.length === 1 && next.mock.calls[0].length === 0
}

beforeEach(() => {
  jest.clearAllMocks()
  prismaMock.staff.findUnique.mockResolvedValue({ active: true } as any)
  prismaMock.staffVenue.findUnique.mockResolvedValue(null as any)
  prismaMock.staffOrganization.findUnique.mockResolvedValue(null as any)
  prismaMock.staffOrganization.findFirst.mockResolvedValue(null as any)
  prismaMock.venue.findUnique.mockResolvedValue({ organizationId: 'org' } as any)
})

it('🔴 el dueño de la organización sin ficha en la sucursal pasa', async () => {
  prismaMock.staffOrganization.findUnique.mockResolvedValue({ role: 'OWNER', isActive: true } as any)
  expect(await pasa()).toBe(true)
})

it('quien tiene ficha activa en la sucursal pasa', async () => {
  prismaMock.staffVenue.findUnique.mockResolvedValue({ role: 'CASHIER', active: true } as any)
  expect(await pasa()).toBe(true)
})

it('sin ficha y sin ser dueño NO pasa', async () => {
  prismaMock.staffOrganization.findUnique.mockResolvedValue({ role: 'MEMBER', isActive: true } as any)
  expect(await pasa()).toBe(false)
})

it('con la ficha apagada NO pasa', async () => {
  prismaMock.staffVenue.findUnique.mockResolvedValue({ role: 'ADMIN', active: false } as any)
  expect(await pasa()).toBe(false)
})

it('la persona dada de baja NO pasa, aunque sea dueña', async () => {
  prismaMock.staff.findUnique.mockResolvedValue({ active: false } as any)
  prismaMock.staffOrganization.findUnique.mockResolvedValue({ role: 'OWNER', isActive: true } as any)
  expect(await pasa()).toBe(false)
})
