import { StaffRole, VenueStatus } from '@prisma/client'

const findMany = jest.fn()
jest.mock('../../../src/utils/prismaClient', () => ({ __esModule: true, default: { invitation: { findMany } } }))

import { invitacionesDeQuienNoTieneNegocio } from '../../../src/services/invitacionesPendientes'

const invitacion = {
  id: 'inv-1',
  token: 'tok-1',
  role: StaffRole.WAITER,
  venue: { id: 'v-9', name: 'Otro negocio' },
  organization: { id: 'o-9', name: 'Otra organización' },
  expiresAt: new Date('2999-01-01T00:00:00.000Z'),
}

const persona = (altaTerminada: boolean, ...venues: [StaffRole, VenueStatus, string?, boolean?][]) => ({
  email: 'Ana@Test.com',
  organizations: [{ organizationId: 'suya', organization: { onboardingCompletedAt: altaTerminada ? new Date() : null } }],
  venues: venues.map(([role, status, organizationId = 'suya', delEquipo]) => ({
    role,
    // La sucursal que crea el alta propia trae la fecha; la que le creó el equipo de Avoqado, no (hz:99e19f75:D9).
    venue: { status, organizationId, onboardingCompletedAt: delEquipo ? null : new Date() },
  })),
})

const { OWNER, ADMIN, WAITER, SUPERADMIN } = StaffRole
const { ACTIVE, ONBOARDING, SUSPENDED, ADMIN_SUSPENDED, CLOSED, LIVE_DEMO } = VenueStatus

// hz:99e19f75:D15: la entrada con contraseña llega sin las sucursales cerradas y la de Google con todas; la regla vive aquí para las dos.
describe('invitacionesDeQuienNoTieneNegocio', () => {
  beforeEach(() => findMany.mockReset().mockResolvedValue([invitacion]))

  it.each([
    ['sin sucursales', persona(true)],
    ['dueña con la provisional de su alta a medias', persona(false, [OWNER, ONBOARDING])],
    ['mesera de una sucursal cerrada', persona(true, [WAITER, CLOSED])],
    ['dueña de una sucursal cerrada', persona(true, [OWNER, CLOSED])],
    ['mesera de una suspendida, que no la puede abrir', persona(true, [WAITER, SUSPENDED])],
    ['provisional y además una cerrada', persona(false, [OWNER, ONBOARDING], [WAITER, CLOSED])],
  ])('se entera: %s', async (_caso, staff) => {
    expect(await invitacionesDeQuienNoTieneNegocio(staff)).toEqual([
      {
        id: 'inv-1',
        token: 'tok-1',
        role: WAITER,
        venueName: 'Otro negocio',
        venueId: 'v-9',
        organizationName: 'Otra organización',
        organizationId: 'o-9',
        expiresAt: '2999-01-01T00:00:00.000Z',
      },
    ])
    expect(findMany.mock.calls[0][0].where).toMatchObject({ email: 'ana@test.com', status: 'PENDING' })
  })

  it.each([
    ['mesera de una abierta', persona(true, [WAITER, ACTIVE])],
    ['mesera de una que apenas se está dando de alta', persona(false, [WAITER, ONBOARDING])],
    ['dueña con su alta terminada y la sucursal todavía en ONBOARDING', persona(true, [OWNER, ONBOARDING])],
    ['alta a medias y dueña de otra organización, sin activar todavía', persona(false, [OWNER, ONBOARDING], [OWNER, ONBOARDING, 'otra'])],
    ['alta a medias, con la sucursal que le creó el equipo', persona(false, [OWNER, ONBOARDING, 'suya', true])],
    ['dueña de una suspendida, que sí la puede abrir', persona(true, [OWNER, SUSPENDED])],
    ['administradora de una suspendida por Avoqado', persona(true, [ADMIN, ADMIN_SUSPENDED])],
    ['provisional y además una abierta', persona(false, [OWNER, ONBOARDING], [WAITER, ACTIVE])],
    ['demo', persona(true, [OWNER, LIVE_DEMO])],
    ['superadmin, aunque su única sucursal esté cerrada', persona(true, [SUPERADMIN, CLOSED])],
  ])('entra a lo suyo, sin buscar nada: %s', async (_caso, staff) => {
    expect(await invitacionesDeQuienNoTieneNegocio(staff)).toEqual([])
    expect(findMany).not.toHaveBeenCalled()
  })
})
