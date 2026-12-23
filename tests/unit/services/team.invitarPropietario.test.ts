/**
 * hz:f65dda20:D3 · Invitar como «Propietario» (o «a todas las sucursales») lo hace sólo la dueña de la ORGANIZACIÓN.
 *
 * Antes: la dueña de UNA sucursal invitaba como OWNER (canAssignRole OWNER→OWNER) y esa invitación crea o promueve
 * `StaffOrganization.role = OWNER` de toda la organización (al dar de alta por PIN, y al aceptar por correo). Con eso
 * fabricaba una dueña de la organización que pasa todos los candados estrictos (Usuarios de la org, migrar terminal,
 * borrar de fábrica). «A todas las sucursales» le creaba fichas en tiendas donde ella no manda.
 */
import { InvitationStatus, OrgRole, StaffRole } from '@prisma/client'
import { prismaMock } from '../../__helpers__/setup'

jest.mock('../../../src/services/email.service', () => ({
  __esModule: true,
  default: { sendTeamInvitation: jest.fn().mockResolvedValue(true) },
}))
jest.mock('../../../src/services/dashboard/venueRoleConfig.dashboard.service', () => ({
  getRoleDisplayName: jest.fn().mockResolvedValue('Propietario'),
}))

import { inviteTeamMember, resendInvitation } from '../../../src/services/dashboard/team.dashboard.service'

const ORG = 'org-1'
const VENUE = 'venue-a'
const QUIEN_INVITA = 'staff-duena-de-a'

/** Quién es dueña activa de la org y quién superadmin de verdad, según la base simulada. */
function base({ duenaDeLaOrg = false, superadminReal = false } = {}) {
  prismaMock.staffOrganization.findFirst.mockImplementation((async (args: any) => {
    const w = args?.where ?? {}
    if (w.role === 'OWNER' && w.staffId === QUIEN_INVITA && w.organizationId === ORG) return duenaDeLaOrg ? { id: 'so-1' } : null
    return null
  }) as any)
  prismaMock.staffVenue.findFirst.mockImplementation((async (args: any) => {
    const w = args?.where ?? {}
    if (w.role === StaffRole.SUPERADMIN) return superadminReal && w.staffId === QUIEN_INVITA ? { id: 'sv-super' } : null
    return null // sin choque de PIN
  }) as any)
}

beforeEach(() => {
  jest.clearAllMocks()
  // El negocio sigue en su organización al guardar (hz:f5c19a81:D1).
  ;(prismaMock.$queryRaw as jest.Mock).mockResolvedValue([{ id: 'venue' }])
  prismaMock.venue.findUnique.mockResolvedValue({
    id: VENUE,
    slug: 'tienda-a',
    name: 'Tienda A',
    organizationId: ORG,
    seatCapExempt: true,
    organization: { id: ORG, name: 'Org' },
  } as any)
  prismaMock.staff.findUnique.mockImplementation((async (args: any) =>
    args?.where?.id === QUIEN_INVITA ? { firstName: 'Dueña', lastName: 'A' } : null) as any)
  prismaMock.invitation.findFirst.mockResolvedValue(null)
  prismaMock.venue.findMany.mockResolvedValue([
    { id: VENUE, name: 'Tienda A' },
    { id: 'venue-b', name: 'Tienda B' },
  ] as any)
  prismaMock.invitation.create.mockResolvedValue({
    id: 'inv-1',
    email: 'x@x.com',
    role: StaffRole.OWNER,
    status: InvitationStatus.PENDING,
    token: 't',
    expiresAt: new Date(),
    createdAt: new Date(),
  } as any)
  prismaMock.staff.create.mockResolvedValue({ id: 'staff-nueva', email: 'x@x.com' } as any)
  prismaMock.staffOrganization.create.mockResolvedValue({} as any)
  prismaMock.staffOrganization.upsert.mockResolvedValue({} as any)
  prismaMock.staffVenue.findUnique.mockResolvedValue(null)
  prismaMock.staffVenue.upsert.mockResolvedValue({ id: 'sv-nueva' } as any)
  prismaMock.invitation.update.mockResolvedValue({} as any)
})

const porCorreo = (extra: Record<string, unknown> = {}) => ({
  email: 'socia@x.com',
  firstName: 'Socia',
  lastName: 'Nueva',
  role: StaffRole.OWNER,
  callerRole: StaffRole.OWNER,
  ...extra,
})
const porPin = (extra: Record<string, unknown> = {}) => ({
  firstName: 'Socia',
  lastName: 'Nueva',
  role: StaffRole.OWNER,
  type: 'tpv-only' as const,
  pin: '4321',
  callerRole: StaffRole.OWNER,
  ...extra,
})

function nadaSeEscribio() {
  expect(prismaMock.invitation.create).not.toHaveBeenCalled()
  expect(prismaMock.staff.create).not.toHaveBeenCalled()
  expect(prismaMock.staffOrganization.create).not.toHaveBeenCalled()
  expect(prismaMock.staffOrganization.upsert).not.toHaveBeenCalled()
  expect(prismaMock.staffVenue.upsert).not.toHaveBeenCalled()
}

const MENSAJE = /Sólo el dueño del negocio/

describe('hz:f65dda20:D3 · la dueña de UNA sucursal no crea dueños de la organización', () => {
  it('por correo, como Propietario: 403 y nada escrito', async () => {
    base()
    await expect(inviteTeamMember(VENUE, QUIEN_INVITA, porCorreo())).rejects.toThrow(MENSAJE)
    nadaSeEscribio()
  })

  it('por PIN (sólo TPV), como Propietario: 403 y nada escrito', async () => {
    base()
    await expect(inviteTeamMember(VENUE, QUIEN_INVITA, porPin())).rejects.toThrow(MENSAJE)
    nadaSeEscribio()
  })

  it('«a todas las sucursales» como Administrador: 403 y nada escrito', async () => {
    base()
    await expect(inviteTeamMember(VENUE, QUIEN_INVITA, porCorreo({ role: StaffRole.ADMIN, inviteToAllVenues: true }))).rejects.toThrow(
      MENSAJE,
    )
    nadaSeEscribio()
  })

  it('reinvitarse a sí misma «a todas las sucursales»: 403', async () => {
    base()
    await expect(inviteTeamMember(VENUE, QUIEN_INVITA, porPin({ inviteToAllVenues: true }))).rejects.toThrow(MENSAJE)
    nadaSeEscribio()
  })

  it('un token que dice SUPERADMIN sin serlo no pasa', async () => {
    base()
    await expect(inviteTeamMember(VENUE, QUIEN_INVITA, porCorreo({ callerRole: StaffRole.SUPERADMIN }))).rejects.toThrow(MENSAJE)
    nadaSeEscribio()
  })

  // Codex r1 (bloqueante 2): si alguien le cambió el PIN a la dueña de la org, entraba como ella en el POS y creaba otra dueña.
  it.each([
    ['una sesión del POS abierta con PIN', { origen: 'POS' }],
    ['una sesión de la terminal', { terminalSerialNumber: 'AVQD-1' }],
    ['«Ver como»', { isImpersonating: true }],
    ['la ayuda por WhatsApp', { venueId: 'support-personal' }],
  ])('la dueña de la organización desde %s: 403 y nada escrito', async (_caso, sesion) => {
    base({ duenaDeLaOrg: true })
    await expect(
      inviteTeamMember(VENUE, QUIEN_INVITA, porPin({ inviteToAllVenues: true, sesion: { userId: QUIEN_INVITA, ...sesion } })),
    ).rejects.toThrow(MENSAJE)
    nadaSeEscribio()
  })

  // Codex r2: un superadmin con ficha en la sucursal y su PIN cambiado por otro; la sesión del POS bajo su ficha no cuenta.
  it('un superadmin real desde una sesión del POS: 403 y nada escrito', async () => {
    base({ superadminReal: true })
    await expect(
      inviteTeamMember(VENUE, QUIEN_INVITA, porPin({ callerRole: StaffRole.SUPERADMIN, sesion: { userId: QUIEN_INVITA, origen: 'POS' } })),
    ).rejects.toThrow(MENSAJE)
    nadaSeEscribio()
  })

  describe('lo que sigue igual', () => {
    it('la dueña de la sucursal invita como Administrador SÓLO a su sucursal', async () => {
      base()
      await inviteTeamMember(VENUE, QUIEN_INVITA, porCorreo({ role: StaffRole.ADMIN }))
      expect(prismaMock.invitation.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ role: StaffRole.ADMIN, venueId: VENUE, permissions: undefined }),
      })
      expect(prismaMock.staffOrganization.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ role: OrgRole.MEMBER }),
      })
    })

    it('un mesero con «todas las sucursales» se ignora como antes (sólo su sucursal), sin 403', async () => {
      base()
      await inviteTeamMember(VENUE, QUIEN_INVITA, porPin({ role: StaffRole.WAITER, inviteToAllVenues: true }))
      expect(prismaMock.venue.findMany).not.toHaveBeenCalled()
      expect(prismaMock.staffVenue.upsert).toHaveBeenCalledTimes(1)
    })

    it('la dueña de la ORGANIZACIÓN invita como Propietario a todas las sucursales', async () => {
      base({ duenaDeLaOrg: true })
      await inviteTeamMember(VENUE, QUIEN_INVITA, porPin({ inviteToAllVenues: true }))
      expect(prismaMock.staffOrganization.upsert).toHaveBeenCalledWith(
        expect.objectContaining({ create: expect.objectContaining({ role: OrgRole.OWNER }) }),
      )
      expect(prismaMock.staffVenue.upsert).toHaveBeenCalledTimes(2)
    })

    it('la dueña de la organización desde su sesión del panel (con la sesión que manda el panel)', async () => {
      base({ duenaDeLaOrg: true })
      await inviteTeamMember(VENUE, QUIEN_INVITA, porCorreo({ sesion: { userId: QUIEN_INVITA, venueId: VENUE } }))
      expect(prismaMock.invitation.create).toHaveBeenCalledWith({ data: expect.objectContaining({ role: StaffRole.OWNER }) })
    })

    it('la dueña de la organización con ficha de ADMIN en esta tienda también puede (cuenta la org, no la ficha)', async () => {
      base({ duenaDeLaOrg: true })
      await inviteTeamMember(VENUE, QUIEN_INVITA, porCorreo({ callerRole: StaffRole.OWNER }))
      expect(prismaMock.invitation.create).toHaveBeenCalledWith({ data: expect.objectContaining({ role: StaffRole.OWNER }) })
    })

    it('un superadmin de verdad puede', async () => {
      base({ superadminReal: true })
      await inviteTeamMember(VENUE, QUIEN_INVITA, porCorreo({ callerRole: StaffRole.SUPERADMIN, inviteToAllVenues: true }))
      expect(prismaMock.invitation.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ role: StaffRole.OWNER, permissions: { inviteToAllVenues: true } }),
      })
    })

    it('el que llama sin rango por encima sigue rebotando con su mensaje de siempre (Gerente → Propietario)', async () => {
      base()
      await expect(inviteTeamMember(VENUE, QUIEN_INVITA, porCorreo({ callerRole: StaffRole.MANAGER }))).rejects.toThrow(
        'No puedes invitar con el rol OWNER',
      )
      nadaSeEscribio()
    })
  })
})

describe('hz:f65dda20:D3 · reenviar una invitación de Propietario la renueva 7 días: sólo quien podría emitirla', () => {
  // La fila que «Reenviar» aparta antes de escribir (hz:6aeee04e:D1): sigue pendiente y vigente, así que no cuenta el tope.
  const sigueVigente = () =>
    (prismaMock.$queryRaw as jest.Mock).mockResolvedValueOnce([{ expiresAt: new Date('2099-01-01'), role: StaffRole.WAITER }])
  const pendiente = (extra: Record<string, unknown> = {}) => ({
    id: 'inv-9',
    venueId: VENUE,
    organizationId: ORG,
    email: 'socia@x.com',
    role: StaffRole.OWNER,
    permissions: null,
    token: 'tok',
    attemptCount: 0,
    status: InvitationStatus.PENDING,
    venue: { name: 'Tienda A' },
    organization: { name: 'Org' },
    invitedBy: { firstName: 'Dueña', lastName: 'A' },
    ...extra,
  })

  it('la dueña de la sucursal no renueva una de Propietario', async () => {
    base()
    prismaMock.invitation.findFirst.mockResolvedValue(pendiente() as any)
    await expect(resendInvitation(VENUE, 'inv-9', QUIEN_INVITA, StaffRole.OWNER)).rejects.toThrow(MENSAJE)
    expect(prismaMock.invitation.update).not.toHaveBeenCalled()
  })

  it('ni una de Administrador «a todas las sucursales»', async () => {
    base()
    prismaMock.invitation.findFirst.mockResolvedValue(pendiente({ role: StaffRole.ADMIN, permissions: { inviteToAllVenues: true } }) as any)
    await expect(resendInvitation(VENUE, 'inv-9', QUIEN_INVITA, StaffRole.OWNER)).rejects.toThrow(MENSAJE)
    expect(prismaMock.invitation.update).not.toHaveBeenCalled()
  })

  it('la dueña de la organización desde una sesión del POS no la renueva', async () => {
    base({ duenaDeLaOrg: true })
    prismaMock.invitation.findFirst.mockResolvedValue(pendiente() as any)
    await expect(resendInvitation(VENUE, 'inv-9', QUIEN_INVITA, StaffRole.OWNER, { userId: QUIEN_INVITA, origen: 'POS' })).rejects.toThrow(
      MENSAJE,
    )
    expect(prismaMock.invitation.update).not.toHaveBeenCalled()
  })

  it('la dueña de la organización sí la renueva', async () => {
    base({ duenaDeLaOrg: true })
    prismaMock.invitation.findFirst.mockResolvedValue(pendiente() as any)
    sigueVigente()
    await resendInvitation(VENUE, 'inv-9', QUIEN_INVITA, StaffRole.OWNER)
    expect(prismaMock.invitation.update).toHaveBeenCalled()
  })

  it('una de Mesero la sigue renovando cualquiera con permiso de invitar (regresión)', async () => {
    base()
    prismaMock.invitation.findFirst.mockResolvedValue(pendiente({ role: StaffRole.WAITER }) as any)
    sigueVigente()
    await resendInvitation(VENUE, 'inv-9', QUIEN_INVITA, StaffRole.MANAGER)
    expect(prismaMock.invitation.update).toHaveBeenCalled()
  })
})
