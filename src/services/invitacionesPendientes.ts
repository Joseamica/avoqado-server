import { InvitationStatus, StaffRole, VenueStatus } from '@prisma/client'
import prisma from '../utils/prismaClient'

/**
 * Las invitaciones vivas de quien, al entrar al panel, no tiene un negocio abierto: ninguna sucursal, o sólo la provisional de su propia
 * alta sin terminar. El DASHBOARD la lleva a la primera; sin esto cae en «abrir un negocio» y nunca se entera (hz:99e19f75:D15).
 * Quien sí tiene dónde trabajar entra a lo suyo. La usan las dos entradas: con contraseña y con Google.
 */
export async function invitacionesDeQuienNoTieneNegocio(staff: {
  email: string
  venues: { role: StaffRole; venue: { status: VenueStatus } }[]
}) {
  const tieneNegocio = staff.venues.some(sv => sv.role !== StaffRole.OWNER || sv.venue.status !== VenueStatus.ONBOARDING)
  if (tieneNegocio) return []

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
