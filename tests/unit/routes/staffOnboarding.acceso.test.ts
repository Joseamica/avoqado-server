/**
 * «No mostrar de nuevo» del Inicio regresaba: la puerta del estado del onboarding sólo miraba la fila de la
 * persona en ESA sucursal, así que al dueño de la organización le contestaba 403 al leer y al guardar.
 */
import { prismaMock } from '@tests/__helpers__/setup'
import { requireVenueAccess } from '@/routes/dashboard/staffOnboarding.routes'

type Ficha = { venueId: string; role: string; active: boolean }
let fichas: Ficha[]
let personaActiva: boolean
let estadoDeLaSucursal: string

async function pasa(sesion: Record<string, unknown> = {}) {
  const res: any = { status: jest.fn(() => res), json: jest.fn(() => res) }
  const next = jest.fn()
  await requireVenueAccess({ authContext: { userId: 'u', role: 'OWNER', ...sesion }, params: { venueId: 'v' } } as any, res, next)
  return next.mock.calls.length === 1 && next.mock.calls[0].length === 0
}

const membresia = (role: string) =>
  prismaMock.staffOrganization.findFirst.mockImplementation((async ({ where }: any) =>
    where.role === role && (!where.staff?.active || personaActiva) ? { id: 'so' } : null) as any)

beforeEach(() => {
  jest.clearAllMocks()
  fichas = []
  personaActiva = true
  estadoDeLaSucursal = 'ACTIVE'
  const buscar = (where: any) => {
    const ficha = fichas.find(
      f =>
        (!where.venueId || f.venueId === where.venueId) &&
        (!where.role || f.role === where.role) &&
        (where.active === undefined || f.active === where.active),
    )
    return ficha ? { id: 'sv', ...ficha, staff: { active: personaActiva } } : null
  }
  prismaMock.staffVenue.findFirst.mockImplementation((async ({ where }: any) => buscar(where)) as any)
  prismaMock.staffVenue.findUnique.mockImplementation((async ({ where }: any) => buscar(where.staffId_venueId)) as any)
  prismaMock.staff.findUnique.mockImplementation((async () => ({ active: personaActiva })) as any)
  prismaMock.staffOrganization.findFirst.mockResolvedValue(null as any)
  prismaMock.venue.findFirst.mockImplementation((async ({ where }: any) =>
    where.status && !where.status.in.includes(estadoDeLaSucursal) ? null : { organizationId: 'org' }) as any)
})

it('🔴 el dueño de la organización sin ficha en la sucursal pasa', async () => {
  membresia('OWNER')
  expect(await pasa()).toBe(true)
})

it('🔴 dueño de OTRA sucursal del mismo negocio, sin ser su dueño: NO pasa (hz:0817eb11:D2)', async () => {
  membresia('MEMBER')
  fichas = [{ venueId: 'otra', role: 'OWNER', active: true }]
  expect(await pasa()).toBe(false)
})

it('quien tiene ficha activa en la sucursal pasa', async () => {
  fichas = [{ venueId: 'v', role: 'CASHIER', active: true }]
  expect(await pasa()).toBe(true)
})

it('sin ficha y sin ser dueño NO pasa', async () => {
  membresia('MEMBER')
  expect(await pasa()).toBe(false)
})

it('con la ficha apagada NO pasa', async () => {
  fichas = [{ venueId: 'v', role: 'ADMIN', active: false }]
  expect(await pasa()).toBe(false)
})

it('la persona dada de baja NO pasa, aunque sea dueña', async () => {
  personaActiva = false
  membresia('OWNER')
  expect(await pasa()).toBe(false)
})

it('el dueño sin ficha NO entra a una sucursal suspendida (como al cambiar de sucursal)', async () => {
  estadoDeLaSucursal = 'SUSPENDED'
  membresia('OWNER')
  expect(await pasa()).toBe(false)
})

it('un superadmin cuya sesión es de otro rol sigue sin entrar donde no tiene ficha', async () => {
  fichas = [{ venueId: 'otra', role: 'SUPERADMIN', active: true }]
  expect(await pasa({ role: 'VIEWER' })).toBe(false)
})

it('«Ver como»: sigue exigiendo la ficha de esa persona en ESTA sucursal, aunque sea dueña', async () => {
  membresia('OWNER')
  expect(await pasa({ isImpersonating: true, realUserId: 'soporte' })).toBe(false)
  fichas = [{ venueId: 'v', role: 'OWNER', active: true }]
  expect(await pasa({ isImpersonating: true, realUserId: 'soporte' })).toBe(true)
})

it('la sesión de «Ayuda por WhatsApp» (sin negocio) no gana la entrada del dueño', async () => {
  membresia('OWNER')
  expect(await pasa({ role: 'VIEWER', venueId: 'support-personal', orgId: 'support-personal' })).toBe(false)
})
