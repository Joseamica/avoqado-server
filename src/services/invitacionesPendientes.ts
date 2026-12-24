import { InvitationStatus, StaffRole, VenueStatus } from '@prisma/client'
import { OPERATIONAL_VENUE_STATUSES, ROLES_THAT_OPEN_A_SUSPENDED_VENUE, SUSPENDED_VENUE_STATUSES } from '@/lib/venueStatus.constants'
import prisma from '../utils/prismaClient'

interface QuienEntra {
  email: string
  organizations: { organization: { onboardingCompletedAt: Date | null } }[]
  venues: { role: StaffRole; venue: { status: VenueStatus } }[]
}

/**
 * ¿Tiene un negocio al que entrar? La única definición, para las dos entradas: la de Google trae también las sucursales cerradas. No
 * cuentan la cerrada, la suspendida que su puesto no puede abrir, ni la provisional de su propia alta sin terminar (lo mismo que llama
 * «a medias» el DASHBOARD en `AuthContext`).
 */
function tieneNegocio({ organizations, venues }: QuienEntra): boolean {
  const altaAMedias = organizations[0]?.organization.onboardingCompletedAt === null
  return venues.some(({ role, venue: { status } }) => {
    if (role === StaffRole.SUPERADMIN) return true
    if (SUSPENDED_VENUE_STATUSES.includes(status)) return ROLES_THAT_OPEN_A_SUSPENDED_VENUE.includes(role)
    if (role === StaffRole.OWNER && status === VenueStatus.ONBOARDING && altaAMedias) return false
    return OPERATIONAL_VENUE_STATUSES.includes(status)
  })
}

/**
 * Las invitaciones vivas de quien entra al panel y no tiene un negocio abierto: el DASHBOARD la lleva a la primera; sin esto cae en
 * «abrir un negocio» y nunca se entera (hz:99e19f75:D15). Quien sí tiene dónde trabajar entra a lo suyo.
 */
export async function invitacionesDeQuienNoTieneNegocio(staff: QuienEntra) {
  if (tieneNegocio(staff)) return []

  const invitaciones = await prisma.invitation.findMany({
    where: {
      email: staff.email.toLowerCase(),
      status: InvitationStatus.PENDING,
      expiresAt: { gt: new Date() },
    },
    select: {
      id: true,
      token: true,
      role: true,
      venue: { select: { id: true, name: true } },
      organization: { select: { id: true, name: true } },
      expiresAt: true,
    },
    orderBy: { createdAt: 'desc' },
    take: 10,
  })

  return invitaciones.map(inv => ({
    id: inv.id,
    token: inv.token,
    role: inv.role,
    venueName: inv.venue?.name ?? null,
    venueId: inv.venue?.id ?? null,
    organizationName: inv.organization.name,
    organizationId: inv.organization.id,
    expiresAt: inv.expiresAt.toISOString(),
  }))
}
