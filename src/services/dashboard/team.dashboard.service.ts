import prisma from '../../utils/prismaClient'
import {
  Prisma,
  StaffRole,
  InvitationType,
  InvitationStatus,
  OrgRole,
  SerializedItemCustodyState,
  SaleVerificationStatus,
} from '@prisma/client'
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError, UnauthorizedError } from '../../errors/AppError'
import { motivoPinNuevoInvalido } from '../../schemas/common/pin.schema'
import logger from '../../config/logger'
import emailService from '../email.service'
import { getRoleDisplayName } from './venueRoleConfig.dashboard.service'
import { logAction } from './activity-log.service'
import { writeLegacyActivityAuditTx } from '../activityAudit.service'
import { ROLE_HIERARCHY, canAssignRole, ungrantablePermissions } from '../../lib/permissions'
import { sinLosQueYaTraia } from '../../lib/permisosSinPrender'
import {
  exigirRangoSobreMiembro,
  FILA_DE_SUPERADMIN,
  rangoParaMostrar,
  rangoSegunSusCargos,
  rolEfectivo,
} from '../access/rangoEnLaSucursal'
import { assertCanAddSeat, lockSeatCap } from '../access/seatCap.service'
import { esChoqueDePin, retenerSucursales } from '../invitation.service'
import { withSerializableRetry } from '@/utils/serializableRetry'
import { isLiveSlotHold } from './appointmentStaffAssignment.service'
import { AsignacionDto, asignacionesVigentes } from './rh/asignaciones.service'
import { hoyDeLaSede } from './rh/vigencias'
import { fechaComoDbDate } from './staffPay/periodos'
import { WHERE_ORDEN_SIN_TARJETAS } from '../giftCards/giftCardMarks'
import { esCorreoDemo } from '../demo/candadoDemo'
import { esDuenoDeLaOrgEnSuSesion, esSesionDelPanel, type SesionDelPanel } from '../access/duenoDeEstaOrganizacion'
import { esSuperadminDeLaSesion } from '../access/rolVigente'
// Las mismas reglas que la lista del equipo de la org usa para enseñar los botones (hz:720bed89:D4): no pueden divergir.
import { PUESTOS_DE_ADMINISTRADOR, dejariaSinAdministrador, esDuenoProtegido, puedeAsignarPuesto } from '../access/accionesSobreMiembro'
import { puestoSinPanel } from '@/services/access/accesoAlPanel'
import { regresaComoMiembro } from '../staffOrganization.service'

// El PIN autoriza descuentos, cortesías y retiros en la caja: sólo un SUPERADMIN lo recibe de «Equipo» (el ojo de la ficha).
// A los demás (un MESERO tiene `teams:read` de fábrica) les llega tapado: el panel sólo pregunta si hay PIN (hz:54570a1c:D1).
// Sin saber quién pide (llamadas internas) también se tapa: es lo seguro. Quién es superadmin lo decide el controlador.
export const PIN_TAPADO = '••••'
function pinParaQuienPide(pin: string | null, veElPin: boolean): string | null {
  if (!pin) return null
  return veElPin ? pin : PIN_TAPADO
}

interface TeamMember {
  id: string
  staffId: string // The Staff table ID (for order references like servedById, createdById)
  firstName: string
  lastName: string
  email: string
  role: StaffRole
  active: boolean
  startDate: Date
  endDate: Date | null
  pin: string | null
  totalSales: number
  totalTips: number
  totalOrders: number
  averageRating: number
  permissionSetId: string | null
  permissionSetName: string | null
  /** RH fase 1a: puestos vigentes HOY en la sede (vacío = sin puesto). Lo trae la lista; updateTeamMember no. */
  currentAssignments?: AsignacionDto[]
  /** El rango con que cuenta (OWNER si es la dueña activa de la organización aunque su ficha aquí sea menor). Opcional. hz:4f44541a:D3 */
  effectiveRole?: StaffRole
}

interface PaginatedTeamResponse {
  data: TeamMember[]
  meta: {
    totalCount: number
    pageSize: number
    currentPage: number
    totalPages: number
    hasNextPage: boolean
    hasPrevPage: boolean
  }
}

const HARD_DELETE_COMMITMENT_MESSAGE = 'El miembro del equipo tiene compromisos futuros activos y no puede eliminarse'

const negocioTrasladado = () =>
  new ConflictError('Este negocio cambió mientras agregabas a la persona. Recarga la página e intenta de nuevo.', 'VENUE_MOVED')

type InviteType = 'email' | 'tpv-only'

interface InviteTeamMemberRequest {
  email?: string // Optional for TPV-only invitations
  firstName: string
  lastName: string
  role: StaffRole
  message?: string
  type?: InviteType // 'email' (default) or 'tpv-only'
  pin?: string // For TPV-only invitations, set PIN directly
  inviteToAllVenues?: boolean // When true (OWNER role only), creates StaffVenue for all org venues
  requirePin?: boolean // When true, PIN is required when accepting the invitation
  /** Caller's role RESOLVED for this venue (from req.resolvedRole). Used to block
   *  inviting someone at or above the inviter's level. Undefined only for internal
   *  callers (system/tests) that bypass the hierarchy check. */
  callerRole?: StaffRole
  /** De dónde viene la sesión (`authContext`): invitar como Propietario sólo desde la sesión de la propia persona, nunca
   *  desde un aparato abierto con PIN ni desde «Ver como» (hz:f65dda20:D3). Sin ella (MCP) cuenta como sesión de persona. */
  sesion?: SesionDelPanel
}

interface UpdateTeamMemberRequest {
  expectedState?: { role: StaffRole; active: boolean }
  role?: StaffRole
  active?: boolean
  pin?: string
  /** Staff ID of who is performing this action (for audit log) */
  performedBy?: string
  /** Caller's role RESOLVED for this venue (from req.resolvedRole). Used to block
   *  promoting a member (or oneself) to a role at or above the caller's level. */
  callerRole?: StaffRole
}

/**
 * Get all team members for a venue with pagination
 */
export async function getTeamMembers(
  venueId: string,
  page: number = 1,
  pageSize: number = 10,
  search?: string,
  positionId?: string,
  /** Rol de quien pide EN ESTA SEDE (req.resolvedRole de checkPermission). Sólo un SUPERADMIN ve a otros SUPERADMIN. */
  callerRole?: StaffRole,
  /** ¿Quien pide es un SUPERADMIN de verdad, también en su «Ver como»? Sólo así recibe el PIN (hz:54570a1c:D1). */
  veElPin: boolean = callerRole === StaffRole.SUPERADMIN,
): Promise<PaginatedTeamResponse> {
  const skip = (page - 1) * pageSize

  // Resolve the venue's org so we can hide members removed from the org
  // (removeFromOrganization / ex-collaborator cleanup set StaffOrganization.isActive=false).
  // Venue-deactivated members (status toggle sets StaffVenue.active=false, isActive
  // stays true) remain visible so they can be reactivated. Mirrors getOrganizationTeam
  // (Asana 1215884464715725).
  const venueOrg = await prisma.venue.findUnique({
    where: { id: venueId },
    select: { organizationId: true, timezone: true },
  })
  const hoy = hoyDeLaSede(venueOrg?.timezone ?? 'America/Mexico_City')
  const activeOrgMemberFilter = venueOrg?.organizationId
    ? { staff: { organizations: { some: { organizationId: venueOrg.organizationId, isActive: true } } } }
    : {}

  // Búsqueda por palabras, como la del panel («Ana López», «ana l»): cada palabra debe aparecer en el nombre, el apellido o
  // el correo; las palabras se combinan con AND. Una sola palabra conserva la forma de siempre (un OR en la raíz).
  const porPalabra = (search ?? '')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 5) // ponytail: tope de 5 palabras; más no afina y sólo encarece la consulta
    .map(t => ({
      OR: [
        { staff: { firstName: { contains: t, mode: 'insensitive' as const } } },
        { staff: { lastName: { contains: t, mode: 'insensitive' as const } } },
        { staff: { email: { contains: t, mode: 'insensitive' as const } } },
      ],
    }))

  // RH: filtro por puesto vigente hoy (fin inclusivo, igual que asignacionesVigentes). Va en AND con la pertenencia a la
  // organización: un segundo `staff` suelto la reemplazaría y volverían a salir personas retiradas.
  const hoyDb = fechaComoDbDate(hoy)
  const positionFilter = positionId
    ? {
        staff: {
          staffAssignments: {
            some: {
              venueId,
              positionId,
              effectiveFrom: { lte: hoyDb },
              OR: [{ effectiveTo: null }, { effectiveTo: { gte: hoyDb } }],
            },
          },
        },
      }
    : null
  const and = [...(positionFilter ? [activeOrgMemberFilter, positionFilter] : []), ...(porPalabra.length > 1 ? porPalabra : [])]

  const whereCondition = {
    venueId,
    ...(positionFilter ? {} : activeOrgMemberFilter),
    ...(porPalabra.length === 1 ? porPalabra[0] : {}),
    ...(and.length > 0 ? { AND: and } : {}),
    // El panel oculta a los SUPERADMIN salvo a otro SUPERADMIN (Teams.tsx → filterSuperadminFromTeam). Se filtra AQUÍ para
    // que el total y las páginas no los cuenten. Sin rol conocido (llamadas internas) se ocultan: es lo seguro.
    ...(callerRole === StaffRole.SUPERADMIN ? {} : { role: { not: StaffRole.SUPERADMIN } }),
  }

  const [staffVenues, totalCount] = await prisma.$transaction([
    prisma.staffVenue.findMany({
      where: whereCondition,
      omit: { pin: false },
      include: {
        staff: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            email: true,
            active: true,
            // ¿Es SUPERADMIN en alguna sucursal? Su rango cuenta como SUPERADMIN (hz:4f44541a:D3, Codex r3 #1).
            venues: { where: FILA_DE_SUPERADMIN, select: { id: true }, take: 1 },
            // ¿Es la dueña activa de la organización? Su rango cuenta como DUEÑO (hz:4f44541a:D3).
            ...(venueOrg?.organizationId && {
              organizations: {
                where: { organizationId: venueOrg.organizationId, role: OrgRole.OWNER, isActive: true },
                select: { id: true },
                take: 1,
              },
            }),
          },
        },
        venue: {
          select: {
            name: true,
          },
        },
        permissionSet: {
          select: {
            id: true,
            name: true,
          },
        },
      },
      orderBy: [{ role: 'asc' }, { staff: { firstName: 'asc' } }, { id: 'asc' }],
      skip,
      take: pageSize,
    }),
    prisma.staffVenue.count({
      where: whereCondition,
    }),
  ])

  // Get all staff IDs for calculating real-time stats
  const staffIds = staffVenues.map(sv => sv.staff.id)
  // RH: puestos vigentes de toda la página en una sola consulta (sin N+1).
  const vigentes = await asignacionesVigentes(venueId, staffIds, hoy)

  // Calculate real-time stats from orders grouped by staff (for sales and order count)
  const orderStats = await prisma.order.groupBy({
    by: ['createdById'],
    where: {
      venueId,
      createdById: { in: staffIds },
      status: 'COMPLETED',
      ...WHERE_ORDEN_SIN_TARJETAS, // S0.1c: la cuenta de tarjetas no es venta del empleado
    },
    _sum: {
      total: true,
    },
    _count: true,
  })

  // Calculate tips from payments grouped by processedById
  // Tips are attributed to the person who processed the payment, not who created the order
  const tipStats = await prisma.payment.groupBy({
    by: ['processedById'],
    where: {
      venueId,
      processedById: { in: staffIds },
      status: 'COMPLETED',
    },
    _sum: {
      tipAmount: true,
    },
  })

  // Create maps for quick lookup
  const orderStatsMap = new Map(
    orderStats.map(stat => [
      stat.createdById,
      {
        totalSales: Number(stat._sum?.total ?? 0),
        totalOrders: stat._count ?? 0,
      },
    ]),
  )

  const tipStatsMap = new Map(tipStats.map(stat => [stat.processedById, Number(stat._sum?.tipAmount ?? 0)]))

  const teamMembers: TeamMember[] = staffVenues.map(sv => {
    const orderData = orderStatsMap.get(sv.staff.id) || { totalSales: 0, totalOrders: 0 }
    const totalTips = tipStatsMap.get(sv.staff.id) || 0
    return {
      id: sv.id,
      staffId: sv.staff.id, // Staff table ID for order references (servedById, createdById)
      firstName: sv.staff.firstName,
      lastName: sv.staff.lastName,
      email: sv.staff.email,
      role: sv.role,
      active: sv.active && sv.staff.active,
      startDate: sv.startDate,
      endDate: sv.endDate,
      pin: pinParaQuienPide(sv.pin, veElPin),
      totalSales: orderData.totalSales,
      totalTips: totalTips,
      totalOrders: orderData.totalOrders,
      averageRating: 0, // Rating requires more complex query, keeping as 0 for list view
      permissionSetId: sv.permissionSet?.id ?? null,
      permissionSetName: sv.permissionSet?.name ?? null,
      currentAssignments: vigentes.get(sv.staff.id) ?? [],
      effectiveRole: rangoParaMostrar(
        rangoSegunSusCargos(sv.role, {
          esDuenaDeLaOrganizacion: Boolean((sv.staff as { organizations?: unknown[] }).organizations?.length),
          esSuperadmin: sv.staff.active && !!sv.staff.venues?.length,
        }),
        veElPin,
      ),
    }
  })

  const totalPages = Math.ceil(totalCount / pageSize)

  return {
    data: teamMembers,
    meta: {
      totalCount,
      pageSize,
      currentPage: page,
      totalPages,
      hasNextPage: page < totalPages,
      hasPrevPage: page > 1,
    },
  }
}

/**
 * Get a specific team member
 */
export async function getTeamMember(venueId: string, teamMemberId: string, veElPin: boolean = false) {
  const staffVenue = await prisma.staffVenue.findFirst({
    where: {
      id: teamMemberId,
      venueId,
    },
    omit: { pin: false },
    include: {
      staff: true,
      venue: {
        select: {
          name: true,
          organization: {
            select: {
              name: true,
            },
          },
          timezone: true,
          organizationId: true, // sólo para el rango efectivo (D3); no sale en la respuesta
        },
      },
      // Huella (hz:45c542ef:D1): `select` explícito. La plantilla cifrada NUNCA sale al DASHBOARD.
      plantillaDactilar: { select: { revision: true, registradaAt: true, registradaPorNombre: true, quitadaAt: true } },
      // Su conjunto de permisos, como en la lista: sin él la ficha no deja quitarlo (hz:30cef9bc:D5).
      permissionSet: { select: { id: true, name: true } },
    },
  })

  if (!staffVenue) {
    throw new NotFoundError('Miembro del equipo no encontrado')
  }

  // RH: sus puestos vigentes hoy, con la MISMA definición que la lista de Personas (una consulta indexada).
  // `timezone` sólo se lee para «hoy»: el objeto `venue` de la respuesta no cambia.
  const { timezone, organizationId, ...venue } = staffVenue.venue
  const vigentes = await asignacionesVigentes(venueId, [staffVenue.staffId], hoyDeLaSede(timezone ?? 'America/Mexico_City'))
  const currentAssignments = vigentes.get(staffVenue.staffId) ?? []

  // Calculate real-time stats from orders (for sales and order count)
  const orderStats = await prisma.order.aggregate({
    where: {
      venueId,
      createdById: staffVenue.staffId,
      status: 'COMPLETED',
      ...WHERE_ORDEN_SIN_TARJETAS, // S0.1c: igual que la lista
    },
    _sum: {
      total: true,
    },
    _count: true,
  })

  // Calculate tips from payments processed by this staff member
  // Tips are attributed to the person who processed the payment (processedById),
  // not the person who created the order (createdById)
  const tipStats = await prisma.payment.aggregate({
    where: {
      venueId,
      processedById: staffVenue.staffId,
      status: 'COMPLETED',
    },
    _sum: {
      tipAmount: true,
    },
  })

  // Calculate average rating from reviews linked through payments
  const ratingStats = await prisma.review.aggregate({
    where: {
      venueId,
      payment: {
        order: {
          createdById: staffVenue.staffId,
        },
      },
    },
    _avg: {
      overallRating: true,
    },
  })

  const totalSales = Number(orderStats._sum?.total ?? 0)
  const totalTips = Number(tipStats._sum?.tipAmount ?? 0)
  const totalOrders = orderStats._count ?? 0
  const averageRating = Number(ratingStats._avg?.overallRating ?? 0)
  const huellaVigente = staffVenue.plantillaDactilar && !staffVenue.plantillaDactilar.quitadaAt ? staffVenue.plantillaDactilar : null
  const effectiveRole = rangoParaMostrar(await rolEfectivo(staffVenue.staffId, organizationId, staffVenue.role), veElPin)

  return {
    id: staffVenue.id,
    staffId: staffVenue.staffId,
    firstName: staffVenue.staff.firstName,
    lastName: staffVenue.staff.lastName,
    email: staffVenue.staff.email,
    role: staffVenue.role,
    active: staffVenue.active,
    startDate: staffVenue.startDate,
    endDate: staffVenue.endDate,
    pin: pinParaQuienPide(staffVenue.pin, veElPin),
    totalSales,
    totalTips,
    totalOrders,
    averageRating,
    permissionSetId: staffVenue.permissionSet?.id ?? null,
    permissionSetName: staffVenue.permissionSet?.name ?? null,
    venue,
    currentAssignments,
    // Sólo si está vigente (una constancia de quitada no cuenta). Nunca la plantilla.
    huellaDactilar: huellaVigente
      ? {
          revision: huellaVigente.revision,
          registradaAt: huellaVigente.registradaAt,
          registradaPorNombre: huellaVigente.registradaPorNombre,
        }
      : null,
    // El rango con que cuenta (la dueña de la organización cuenta como DUEÑO): el panel lo compara con el de quien mira (D3).
    effectiveRole,
  }
}

/**
 * Generate a placeholder email for TPV-only staff members
 * Format: tpv-{venueSlug}-{timestamp}@internal.avoqado.io
 */
function generateTpvOnlyEmail(venueSlug: string): string {
  const timestamp = Date.now()
  const random = Math.random().toString(36).substring(2, 8)
  return `tpv-${venueSlug}-${timestamp}-${random}@internal.avoqado.io`
}

/**
 * Check if an email is a TPV-only placeholder
 */
export function isTPVOnlyEmail(email: string): boolean {
  return email.endsWith('@internal.avoqado.io') && email.startsWith('tpv-')
}

/**
 * Invite a new team member
 * Supports two modes:
 * - 'email' (default): Traditional invitation with email verification
 * - 'tpv-only': Creates staff directly with PIN, no email required
 */
/** ¿Es el negocio interno del equipo de ventas del CRM? Por la fila `CrmTeam` (dato), nunca por nombre ni slug. */
async function esNegocioDelEquipoDeVentas(venueId: string): Promise<boolean> {
  return Boolean(await prisma.crmTeam.findUnique({ where: { venueId }, select: { id: true } }))
}

/** La entrada del SUPERADMIN, donde vive el CRM. */
export function urlDeEntradaAlCrm(): string {
  return `${(process.env.SUPERADMIN_URL || 'https://superadmin.avoqado.io').replace(/\/$/, '')}/login`
}

/** hz:f65dda20:D3 · el texto que ve quien no es dueña de la organización al invitar o reenviar como Propietario. */
export const SOLO_EL_DUENO_DE_LA_ORG =
  'Sólo el dueño del negocio puede invitar a otro Propietario o dar acceso a todas las sucursales. Pídeselo al dueño.'

/**
 * hz:f65dda20:D3 · Dar «Propietario» o «a todas las sucursales»: un superadmin de verdad, o la dueña de ESTA organización desde
 * su propia sesión (con un PIN en el POS se podía entrar como ella si alguien le cambió el PIN, Codex r1).
 */
async function puedeDarAccesoDeDuenaDeLaOrg(
  staffId: string,
  role: string | undefined,
  sesion: SesionDelPanel | undefined,
  organizationId: string,
): Promise<boolean> {
  // Primero de dónde viene la sesión, también para el superadmin: una sesión por PIN bajo su ficha no cuenta (Codex r2).
  if (sesion && !esSesionDelPanel(sesion)) return false
  if (await esSuperadminDeLaSesion({ userId: staffId, role })) return true
  return esDuenoDeLaOrgEnSuSesion({ ...sesion, userId: staffId }, organizationId)
}

/** La misma pregunta para la vista previa del MCP, que sólo sabe la sucursal. */
export async function puedeInvitarComoDuenaDeLaOrg(venueId: string, staffId: string, role: string | undefined): Promise<boolean> {
  const venue = await prisma.venue.findUnique({ where: { id: venueId }, select: { organizationId: true } })
  return !!venue && puedeDarAccesoDeDuenaDeLaOrg(staffId, role, undefined, venue.organizationId)
}

/** Sin PIN, la invitación necesita un correo. La corre también la vista previa del asistente (hz:3d4be3d8:D1). */
export function exigirCorreoParaInvitar(email: string | null | undefined): asserts email is string {
  if (!email) throw new BadRequestError('El correo es obligatorio para esta invitación')
}

export async function inviteTeamMember(
  venueId: string,
  inviterStaffId: string,
  request: InviteTeamMemberRequest,
): Promise<{
  invitation: any
  emailSent: boolean
  isTPVOnly: boolean
  inviteLink?: string
  pinConflicts?: Array<{ venueId: string; venueName: string; staffVenueId: string; conflictWith: string }>
  venuesAssigned?: number
}> {
  // Validate role - can't invite SUPERADMIN
  if (request.role === StaffRole.SUPERADMIN) {
    throw new BadRequestError('No se puede invitar con el rol de superadministrador')
  }

  // Prevent privilege escalation: the inviter may only invite roles at or below
  // their own level. `callerRole` is the inviter's role resolved for THIS venue
  // (set by the controller from req.resolvedRole). When absent (internal/system
  // callers), the check is skipped — the HTTP routes always provide it.
  if (request.callerRole && !canAssignRole(request.callerRole, request.role)) {
    throw new ForbiddenError(`No puedes invitar con el rol ${request.role}`)
  }

  const isTPVOnly = request.type === 'tpv-only'

  // Get venue and organization info
  const venue = await prisma.venue.findUnique({
    where: { id: venueId },
    include: {
      organization: true,
    },
  })

  if (!venue) {
    throw new NotFoundError('Negocio no encontrado')
  }

  // Allow inviteToAllVenues for ADMIN and above
  const shouldInviteToAllVenues = request.inviteToAllVenues && ROLE_HIERARCHY[request.role] >= ROLE_HIERARCHY[StaffRole.ADMIN]

  // hz:f65dda20:D3 · Invitar como Propietario crea (o promueve) a la dueña de TODA la organización (`OrgRole.OWNER`), y «a
  // todas las sucursales» le da fichas en tiendas donde quien invita no manda: las dos las hace sólo la dueña de ESTA
  // organización o un superadmin de verdad. La dueña de UNA sucursal invita hasta Administrador, en su sucursal.
  // Sin `callerRole` (llamadas internas) no se revisa, igual que `canAssignRole` arriba.
  if (
    request.callerRole &&
    (request.role === StaffRole.OWNER || shouldInviteToAllVenues) &&
    !(await puedeDarAccesoDeDuenaDeLaOrg(inviterStaffId, request.callerRole, request.sesion, venue.organizationId))
  ) {
    throw new ForbiddenError(SOLO_EL_DUENO_DE_LA_ORG, 'ORG_OWNER_REQUIRED')
  }

  // Get inviter info
  const inviter = await prisma.staff.findUnique({
    where: { id: inviterStaffId },
    select: {
      firstName: true,
      lastName: true,
    },
  })

  if (!inviter) {
    throw new NotFoundError('No se encontró a quien invita')
  }

  // Determine email to use
  let email: string
  if (isTPVOnly) {
    // Generate placeholder email for TPV-only staff
    email = generateTpvOnlyEmail(venue.slug)

    // Validate PIN if provided
    if (request.pin) {
      const motivoPin = motivoPinNuevoInvalido(request.pin)
      if (motivoPin) {
        throw new BadRequestError(motivoPin)
      }

      // Check if PIN is already used in this venue (active OR inactive — the
      // @@unique([venueId, pin]) constraint does not filter by `active`, so
      // an inactive staff member holding this PIN also causes upsert to fail).
      const existingPinMember = await prisma.staffVenue.findFirst({
        where: {
          venueId,
          pin: request.pin,
        },
        include: { staff: { select: { firstName: true, lastName: true, active: true } } },
      })

      if (existingPinMember) {
        const ownerName = `${existingPinMember.staff.firstName} ${existingPinMember.staff.lastName}`.trim()
        const suffix = !existingPinMember.active || !existingPinMember.staff.active ? ' (miembro inactivo)' : ''
        throw new BadRequestError(`PIN no disponible. Ya lo usa ${ownerName}${suffix}. Por favor, elige otro diferente.`)
      }
    } else {
      throw new BadRequestError('PIN is required for TPV-only staff members')
    }
  } else {
    // Traditional email invitation
    exigirCorreoParaInvitar(request.email)
    email = request.email.toLowerCase()
    // hz:f26b3afc:D4: un usuario demo tiene contraseña pública; invitarlo abriría este negocio a cualquiera con ella.
    if (esCorreoDemo(email)) {
      throw new BadRequestError('Ese correo es de un usuario de demostración de Avoqado: no se puede invitar a un negocio.')
    }
  }

  // Check if user already exists (for email invitations only)
  let staff = await prisma.staff.findUnique({
    where: { email },
  })

  // Whether this email invite, on accept, would ADD a brand-new active seat at THIS venue.
  // False when the staff is already an ACTIVE member here (re-invite to add OTHER venues via
  // inviteToAllVenues) — those don't consume a new seat, so the seat cap must not block them.
  let addsNewSeatAtThisVenue = !isTPVOnly

  if (staff && !isTPVOnly) {
    // Check if already assigned to this venue
    const existingStaffVenue = await prisma.staffVenue.findUnique({
      where: {
        staffId_venueId: {
          staffId: staff.id,
          venueId,
        },
      },
    })

    // Already an active member here → re-invite (only valid with inviteToAllVenues) adds no seat.
    if (existingStaffVenue && existingStaffVenue.active) {
      addsNewSeatAtThisVenue = false
    }

    // Allow if inviteToAllVenues is true - we'll update their role and add to other venues
    // Otherwise block if they're already an active member
    if (existingStaffVenue && existingStaffVenue.active && !shouldInviteToAllVenues) {
      throw new BadRequestError('Esta persona ya es parte del equipo de este negocio')
    }
  }

  // Check for existing pending invitations (for email invitations only)
  if (!isTPVOnly) {
    const existingInvitation = await prisma.invitation.findFirst({
      where: {
        email,
        venueId,
        status: InvitationStatus.PENDING,
        expiresAt: {
          gt: new Date(),
        },
      },
    })

    if (existingInvitation) {
      throw new BadRequestError('A pending invitation already exists for this email')
    }
  }

  // Create invitation
  const expiresAt = new Date()
  expiresAt.setUTCDate(expiresAt.getUTCDate() + 7) // 7 days expiry

  const invitation = await prisma.$transaction(async tx => {
    // Free-tier seat cap: block at SEND time. A full Free venue can't even create the email
    // Invitation row (otherwise the invitee is only 403'd on accept — confusing). Throws the same
    // SEAT_CAP_REACHED 403. No-op for exempt/paid (unlimited) venues and Free venues under the
    // cap. Skipped when this invite adds no new seat at THIS venue (re-invite of an already-active
    // member to add OTHER venues). The accept-time check (invitation.service / TPV path) stays as
    // defense in depth. Checked and inserted under the venue's seat-cap lock, shared with restoring
    // seats and accepting invitations (final review #8): neither can take the seat this one counted.
    // A TPV-only add is a brand-new person here too: its (PENDING) invitation row reserves the seat, so it is counted
    // and inserted under the same lock (r2 #8); a full venue is refused before any row is left behind.
    if (addsNewSeatAtThisVenue || isTPVOnly) {
      await lockSeatCap(tx, [venueId])
      await assertCanAddSeat(venueId, { db: tx })
    }
    // El negocio sigue en la organización leída arriba, y ahí se queda hasta el commit: si lo trasladaron en medio, nacería una
    // invitación con la organización de antes, que nadie podría aceptar (hz:f5c19a81:D1, Codex r1 #3).
    if (!(await retenerSucursales(tx, { organizationId: venue.organizationId, venueId, aTodas: false })).length) throw negocioTrasladado()
    return tx.invitation.create({
      data: {
        email,
        role: request.role,
        type: InvitationType.VENUE_STAFF,
        organizationId: venue.organizationId,
        venueId,
        expiresAt,
        invitedById: inviterStaffId,
        message: request.message,
        // Store inviteToAllVenues flag in permissions JSON for email invitations
        permissions: shouldInviteToAllVenues ? { inviteToAllVenues: true } : undefined,
        requirePin: request.requirePin === true,
      },
    })
  })

  // For TPV-only: Create staff and staffVenue directly (already active)
  if (isTPVOnly) {
    staff = await prisma.staff.create({
      data: {
        email,
        firstName: request.firstName,
        lastName: request.lastName,
        active: true, // TPV-only staff are immediately active
        emailVerified: false, // No email to verify
      },
    })

    // Determine OrgRole based on venue role (OWNER gets OrgRole.OWNER)
    const orgRole = request.role === StaffRole.OWNER ? OrgRole.OWNER : OrgRole.MEMBER

    // Create StaffOrganization membership
    await prisma.staffOrganization.upsert({
      where: {
        staffId_organizationId: {
          staffId: staff.id,
          organizationId: venue.organizationId,
        },
      },
      update: { isActive: true, role: orgRole },
      create: {
        staffId: staff.id,
        organizationId: venue.organizationId,
        role: orgRole,
        isPrimary: true,
        isActive: true,
        joinedById: inviterStaffId,
      },
    })

    // Get all venues for this organization if inviteToAllVenues is true
    let venuesToAssign: Array<{ id: string; name: string }> = [{ id: venueId, name: venue.name }]
    if (shouldInviteToAllVenues) {
      const orgVenues = await prisma.venue.findMany({
        where: { organizationId: venue.organizationId },
        select: { id: true, name: true },
      })
      venuesToAssign = orgVenues
    }

    // Try to assign PIN to all venues, track conflicts
    const pinConflicts: Array<{ venueId: string; venueName: string; staffVenueId: string; conflictWith: string }> = []

    for (const v of venuesToAssign) {
      let pinForVenue: string | null = request.pin!

      // Check PIN conflict in this venue (skip primary — already validated above).
      // Match the @@unique([venueId, pin]) constraint exactly: don't filter by active,
      // because inactive rows still hold the slot.
      if (v.id !== venueId && request.pin) {
        const existingPinMember = await prisma.staffVenue.findFirst({
          where: { venueId: v.id, pin: request.pin },
          include: { staff: { select: { firstName: true, lastName: true } } },
        })
        if (existingPinMember) {
          pinForVenue = null
          pinConflicts.push({
            venueId: v.id,
            venueName: v.name,
            staffVenueId: '', // Will be set after upsert
            conflictWith: `${existingPinMember.staff.firstName} ${existingPinMember.staff.lastName}`,
          })
        }
      }

      // Check existing role to prevent downgrade when inviting to all venues
      const existingStaffVenue = shouldInviteToAllVenues
        ? await prisma.staffVenue.findUnique({
            where: { staffId_venueId: { staffId: staff.id, venueId: v.id } },
          })
        : null

      // Free-tier seat cap: enforce per target venue before this upsert ADDS a brand-new
      // seat. We only block creation of a new StaffVenue row — re-activating / updating an
      // existing assignment is left alone. Exempt/paid venues are unlimited (no-op).
      // `existingStaffVenue` is only fetched above for the inviteToAllVenues branch, so do
      // an explicit per-venue existence check to know whether this upsert creates a row.
      const alreadyAssigned =
        existingStaffVenue ??
        (await prisma.staffVenue.findUnique({
          where: { staffId_venueId: { staffId: staff.id, venueId: v.id } },
          select: { id: true },
        }))

      // Only assign the requested role if it's >= the existing role (never downgrade)
      const effectiveRole =
        existingStaffVenue && ROLE_HIERARCHY[existingStaffVenue.role] > ROLE_HIERARCHY[request.role]
          ? existingStaffVenue.role
          : request.role

      // A brand-new seat is counted and written under the venue's seat-cap lock (final review #8).
      const tpvStaffId = staff.id
      const staffVenue = await prisma.$transaction(async tx => {
        if (!alreadyAssigned) {
          await lockSeatCap(tx, [v.id])
          // This add's own PENDING invitation already reserves the seat it is about to fill: never count it twice.
          // Si la llena no es la sucursal abierta, el mensaje dice cuál (Codex P5 r2 #4).
          const sucursal = v.id === venueId ? undefined : v.name
          await assertCanAddSeat(v.id, { excludeInvitationId: invitation.id, db: tx, sucursal })
        }
        // Si trasladaron este negocio desde que se leyó, la persona queda como si la hubieran agregado justo antes: el traslado le da
        // membresía en la organización nueva a todo su personal, y a ésta no la alcanzó a ver (hz:f5c19a81:D1, Codex r1 #1 y r2).
        const [hoy] = await tx.$queryRaw<{ organizationId: string }[]>`
          SELECT "organizationId" FROM "Venue" WHERE "id" = ${v.id} FOR KEY SHARE`
        if (hoy && hoy.organizationId !== venue.organizationId) {
          const { organizationId } = hoy
          await regresaComoMiembro(organizationId, [tpvStaffId], tx)
          await tx.staffOrganization.upsert({
            where: { staffId_organizationId: { staffId: tpvStaffId, organizationId } },
            create: { staffId: tpvStaffId, organizationId, role: OrgRole.MEMBER, isPrimary: false, isActive: true },
            update: { isActive: true },
          })
        }
        return tx.staffVenue.upsert({
          where: {
            staffId_venueId: {
              staffId: tpvStaffId,
              venueId: v.id,
            },
          },
          update: {
            role: effectiveRole,
            pin: pinForVenue,
            active: true,
          },
          create: {
            staffId: tpvStaffId,
            venueId: v.id,
            role: effectiveRole,
            pin: pinForVenue,
            active: true,
          },
        })
      })

      // Update staffVenueId for conflicts
      const conflict = pinConflicts.find(c => c.venueId === v.id)
      if (conflict) {
        conflict.staffVenueId = staffVenue.id
      }
    }

    // Mark invitation as accepted immediately
    await prisma.invitation.update({
      where: { id: invitation.id },
      data: {
        status: InvitationStatus.ACCEPTED,
        acceptedAt: new Date(),
      },
    })

    logger.info('TPV-only team member created', {
      invitationId: invitation.id,
      staffId: staff.id,
      venueId,
      role: request.role,
      firstName: request.firstName,
      lastName: request.lastName,
      inviteToAllVenues: shouldInviteToAllVenues,
      venuesAssigned: venuesToAssign.length,
      pinConflicts: pinConflicts.length,
    })

    return {
      invitation: {
        id: invitation.id,
        email: invitation.email,
        role: invitation.role,
        status: 'ACCEPTED',
        expiresAt: invitation.expiresAt,
        createdAt: invitation.createdAt,
      },
      emailSent: false,
      isTPVOnly: true,
      pinConflicts: pinConflicts.length > 0 ? pinConflicts : undefined,
      venuesAssigned: venuesToAssign.length,
    }
  }

  // Traditional email invitation flow
  // Determine OrgRole based on venue role (OWNER gets OrgRole.OWNER)
  const orgRoleForEmail = request.role === StaffRole.OWNER ? OrgRole.OWNER : OrgRole.MEMBER

  if (!staff) {
    staff = await prisma.staff.create({
      data: {
        email,
        firstName: request.firstName,
        lastName: request.lastName,
        active: false, // Will be activated when they accept invitation
        emailVerified: false,
      },
    })

    // Create StaffOrganization membership
    await prisma.staffOrganization.create({
      data: {
        staffId: staff.id,
        organizationId: venue.organizationId,
        role: orgRoleForEmail,
        isPrimary: true,
        isActive: true,
        joinedById: inviterStaffId,
      },
    })
  }
  // 🔴 Cuenta que YA existe: NO se le crea ni reactiva membresía al invitar — nace cuando ACEPTA
  // (`invitation.service`). Antes se hacía aquí, sin su consentimiento: el dueño quedaba habilitado
  // para el reset de contraseña de su organización (temporal y GLOBAL) y podía quedarse con la
  // cuenta de cualquiera por correo (Codex gpt-6-astra, 24-sep). De paso le pisaba el rol.

  // Send invitation email
  const inviteLink = `${process.env.FRONTEND_URL || 'http://localhost:3000'}/invite/${invitation.token}`

  // Get custom role display name (e.g., "Promotor" instead of "ADMIN")
  const roleDisplayName = await getRoleDisplayName(venueId, request.role)

  // D3: la invitación al negocio interno del equipo de ventas (fila `CrmTeam`, por DATO, nunca por nombre) lleva su
  // propio correo, con el botón al SUPERADMIN, donde «Continuar con Google» ya acepta la invitación.
  const emailSent = (await esNegocioDelEquipoDeVentas(venueId))
    ? await emailService.sendCrmTeamInvitation(email, {
        inviterName: `${inviter.firstName} ${inviter.lastName}`,
        crmUrl: urlDeEntradaAlCrm(),
        inviteLink,
      })
    : await emailService.sendTeamInvitation(email, {
        inviterName: `${inviter.firstName} ${inviter.lastName}`,
        organizationName: venue.organization.name,
        venueName: venue.name,
        role: request.role,
        roleDisplayName,
        inviteLink,
        sinPanel: await puestoSinPanel(venueId, request.role),
      })

  logger.info('Team invitation created', {
    invitationId: invitation.id,
    email,
    venueId,
    role: request.role,
    emailSent,
  })

  return {
    invitation: {
      id: invitation.id,
      email: invitation.email,
      role: invitation.role,
      status: invitation.status,
      expiresAt: invitation.expiresAt,
      createdAt: invitation.createdAt,
    },
    emailSent,
    isTPVOnly: false,
    inviteLink,
  }
}

const PIN_OCUPADO = 'PIN no disponible. Por favor, elige otro diferente.'

/** Al dueño de la organización y al último administrador no se les quita el puesto desde la sucursal. */
export async function exigirCambioDePuestoOEstado(
  venueId: string,
  existingStaffVenue: { id: string; staffId: string; role: StaffRole },
  updates: { role?: StaffRole; active?: boolean },
): Promise<void> {
  // Prevent modifying an org-level OWNER's role or active status per-venue
  if (updates.role || updates.active !== undefined) {
    const venue = await prisma.venue.findUnique({
      where: { id: venueId },
      select: { organizationId: true },
    })
    if (venue) {
      const orgMembership = await prisma.staffOrganization.findUnique({
        where: {
          staffId_organizationId: {
            staffId: existingStaffVenue.staffId,
            organizationId: venue.organizationId,
          },
        },
        select: { role: true, isActive: true },
      })
      if (esDuenoProtegido(orgMembership)) {
        if (updates.role && updates.role !== StaffRole.OWNER) {
          throw new BadRequestError('No se puede cambiar el rol de un propietario del negocio. Debe modificarse a nivel negocio.')
        }
        if (updates.active === false) {
          throw new BadRequestError('No se puede desactivar a un propietario del negocio. Debe modificarse a nivel negocio.')
        }
      }
    }
  }

  // Prevent deactivating yourself if you're the only OWNER/ADMIN
  if (updates.active === false && PUESTOS_DE_ADMINISTRADOR.includes(existingStaffVenue.role)) {
    const adminCount = await prisma.staffVenue.count({
      where: {
        venueId,
        role: {
          in: PUESTOS_DE_ADMINISTRADOR,
        },
        active: true,
        id: {
          not: existingStaffVenue.id,
        },
      },
    })

    if (dejariaSinAdministrador(existingStaffVenue.role, adminCount)) {
      throw new BadRequestError('No se puede desactivar al último administrador del negocio')
    }
  }
}

/**
 * Update team member role or status
 */
export async function updateTeamMember(venueId: string, teamMemberId: string, updates: UpdateTeamMemberRequest): Promise<TeamMember> {
  // Validate role if updating - can't assign SUPERADMIN
  if (updates.role === StaffRole.SUPERADMIN) {
    throw new BadRequestError('No se puede asignar el rol de superadministrador')
  }

  // Get current team member
  const existingStaffVenue = await prisma.staffVenue.findFirst({
    where: {
      id: teamMemberId,
      venueId,
    },
    omit: { pin: false },
    include: {
      staff: true,
    },
  })

  if (!existingStaffVenue) {
    throw new NotFoundError('Miembro del equipo no encontrado')
  }

  // Nadie toca (PIN, «activo», rol) a alguien de rango mayor (hz:4f44541a:D3).
  await exigirRangoSobreMiembro(venueId, teamMemberId, updates.callerRole, updates.performedBy)

  // Prevent privilege escalation via role change. `callerRole` is the caller's
  // role resolved for THIS venue (controller sets it from req.resolvedRole). A
  // caller may only assign roles at or below their own level. This blocks a
  // MANAGER promoting themselves (or anyone) to OWNER/ADMIN. Absent only for
  // internal/system callers.
  if (updates.callerRole && updates.role && updates.role !== existingStaffVenue.role) {
    if (!puedeAsignarPuesto(updates.callerRole, updates.role)) {
      throw new ForbiddenError(`No puedes asignar el rol ${updates.role}`)
    }
  }

  await exigirCambioDePuestoOEstado(venueId, existingStaffVenue, updates)

  // Validate and set PIN if provided (stored as plain text for quick TPV access)
  let pinToStore: string | null | undefined = undefined
  if (updates.pin !== undefined) {
    if (updates.pin === null || updates.pin === '') {
      pinToStore = null
    } else {
      // PIN nuevo: 4-10 dígitos y nunca 8 (la TPV lo toma como acceso de soporte)
      const motivoPin = motivoPinNuevoInvalido(updates.pin)
      if (motivoPin) {
        throw new BadRequestError(motivoPin)
      }

      // También las fichas apagadas: conservan su PIN y @@unique([venueId, pin]) las cuenta.
      const existingPinMember = await prisma.staffVenue.findFirst({
        where: {
          venueId,
          pin: updates.pin,
          id: { not: teamMemberId },
        },
      })

      if (existingPinMember) {
        throw new BadRequestError(PIN_OCUPADO)
      }

      pinToStore = updates.pin
    }
  }

  // Update staff venue. `endDate` lo sella la base al apagar `active` y lo limpia al reactivar (trigger `StaffVenue_sella_baja`, D19).
  // Prender a mano a alguien apagado ocupa un lugar del plan: se cuenta y se escribe bajo el candado del tope, como invitar y
  // «Volver a activarlas» (hz:4f44541a:D15). La ficha se vuelve a leer ya con el candado: lo leído arriba pudo cambiar.
  const updatedStaffVenue = await prisma
    .$transaction(async tx => {
      if (updates.active === true) {
        await lockSeatCap(tx, [venueId])
        const ahora = await tx.staffVenue.findFirst({ where: { id: teamMemberId, venueId }, select: { active: true, role: true } })
        if (ahora && !ahora.active && (updates.role ?? ahora.role) !== StaffRole.SUPERADMIN) await assertCanAddSeat(venueId, { db: tx })
      }
      return tx.staffVenue.update({
        where: {
          id: teamMemberId,
          // Sólo si sigue con el rol que se revisó: si alguien lo ascendió mientras tanto, no se pisa (Codex r2 #3, hz:4f44541a:D3).
          ...(updates.callerRole ? { role: existingStaffVenue.role } : {}),
          // Ni si mientras tanto la hicieron superadmin o dueña de la organización (fuera de esta ficha, que no cambia; Codex r4 #3).
          ...(updates.callerRole && updates.callerRole !== StaffRole.SUPERADMIN
            ? {
                staff: {
                  venues: { none: FILA_DE_SUPERADMIN },
                  ...(!canAssignRole(updates.callerRole, StaffRole.OWNER)
                    ? {
                        organizations: {
                          none: { role: OrgRole.OWNER, isActive: true, organization: { venues: { some: { id: venueId } } } },
                        },
                      }
                    : {}),
                },
              }
            : {}),
          ...(updates.expectedState ? { venueId, ...updates.expectedState } : {}),
        },
        data: {
          ...(updates.role && { role: updates.role }),
          // Prender o apagar a mano quita la marca de «suspendida por cupo»: la decisión ya es del dueño.
          ...(updates.active !== undefined && { active: updates.active, deactivatedBySeatCap: false }),
          ...(pinToStore !== undefined && { pin: pinToStore }),
        },
        omit: { pin: false },
        include: {
          staff: true,
          permissionSet: { select: { id: true, name: true } },
        },
      })
    })
    .catch(error => {
      if (updates.expectedState && error?.code === 'P2025')
        throw new ConflictError('El miembro cambió desde la vista previa. Revisa y confirma de nuevo.')
      if (updates.callerRole && error?.code === 'P2025') throw new ConflictError(CAMBIO_MIENTRAS_GUARDABAS)
      // Otra persona ganó ese PIN entre la revisión y el guardado.
      if (esChoqueDePin(error)) throw new BadRequestError(PIN_OCUPADO)
      throw error
    })

  logger.info('Team member updated', {
    teamMemberId,
    venueId,
    // El PIN nunca va al log (hz:4f44541a:D6): sólo si se mandó.
    updates: { ...updates, ...(updates.pin !== undefined && { pin: updates.pin ? '••••' : updates.pin }) },
  })

  // Write audit log entries
  if (updates.role && updates.role !== existingStaffVenue.role) {
    logAction({
      staffId: updates.performedBy || null,
      venueId,
      action: 'ROLE_CHANGED',
      entity: 'Staff',
      entityId: existingStaffVenue.staffId,
      data: { oldRole: existingStaffVenue.role, newRole: updates.role },
    })
  }

  if (updates.active !== undefined && updates.active !== existingStaffVenue.active) {
    logAction({
      staffId: updates.performedBy || null,
      venueId,
      action: updates.active ? 'USER_ACTIVATED' : 'USER_DEACTIVATED',
      entity: 'Staff',
      entityId: existingStaffVenue.staffId,
    })
  }

  // El PIN es la llave para autorizar en la caja: quién se lo cambió a quién y cuándo (hz:4f44541a:D6). La misma acción que el PIN
  // de la organización; nunca el PIN ni su huella en `data`.
  if (pinToStore !== undefined && pinToStore !== existingStaffVenue.pin) {
    logAction({
      staffId: updates.performedBy || null,
      venueId,
      action: 'PIN_UPDATED',
      entity: 'Staff',
      entityId: existingStaffVenue.staffId,
      data: { nombre: `${existingStaffVenue.staff.firstName} ${existingStaffVenue.staff.lastName}`.trim() },
    })
  }

  return {
    id: updatedStaffVenue.id,
    staffId: updatedStaffVenue.staffId,
    firstName: updatedStaffVenue.staff.firstName,
    lastName: updatedStaffVenue.staff.lastName,
    email: updatedStaffVenue.staff.email,
    role: updatedStaffVenue.role,
    active: updatedStaffVenue.active,
    startDate: updatedStaffVenue.startDate,
    endDate: updatedStaffVenue.endDate,
    pin: pinParaQuienPide(updatedStaffVenue.pin, updates.callerRole === StaffRole.SUPERADMIN), // «Ver como» no escribe
    totalSales: Number(updatedStaffVenue.totalSales),
    totalTips: Number(updatedStaffVenue.totalTips),
    totalOrders: updatedStaffVenue.totalOrders,
    averageRating: Number(updatedStaffVenue.averageRating),
    permissionSetId: updatedStaffVenue.permissionSet?.id ?? null,
    permissionSetName: updatedStaffVenue.permissionSet?.name ?? null,
  }
}

// Estados de SaleVerification que NO son finales (prisma/schema.prisma, enum
// SaleVerificationStatus): PENDING y PROCESSING todavía esperan trabajo, y FAILED
// ("Revisar") es corregible por el propio promotor en la TPV — sólo COMPLETED
// ("Venta correcta"), REJECTED ("Rechazada", terminal) y SKIPPED son finales.
const NON_FINAL_SALE_VERIFICATION_STATUSES: SaleVerificationStatus[] = [
  SaleVerificationStatus.PENDING,
  SaleVerificationStatus.PROCESSING,
  SaleVerificationStatus.FAILED,
]

export interface DeactivationImpact {
  staffName: string
  serializedItemsInCustody: number
  pendingSaleVerifications: number
}

/**
 * Aviso (NO candado) para la pantalla de baja de personal: cuánto inventario
 * serializado trae esta persona en custodia y cuántas verificaciones de venta le
 * quedan pendientes. No bloquea nada — removeTeamMember sigue funcionando igual;
 * esto sólo le da a la pantalla con qué avisar ANTES de que el usuario confirme.
 *
 * `teamMemberId` es el id de StaffVenue (igual que removeTeamMember), no el de
 * Staff — se resuelve el staffId real antes de consultar custodia/verificaciones,
 * porque filtrar por el id equivocado deja el conteo en cero siempre.
 */
export async function getDeactivationImpact(venueId: string, teamMemberId: string): Promise<DeactivationImpact> {
  const [staffVenue, venue] = await Promise.all([
    prisma.staffVenue.findFirst({
      where: { id: teamMemberId, venueId },
      include: { staff: { select: { firstName: true, lastName: true } } },
    }),
    prisma.venue.findUnique({
      where: { id: venueId },
      select: { organizationId: true },
    }),
  ])

  if (!staffVenue) {
    throw new NotFoundError('Miembro del equipo no encontrado en esta sucursal')
  }

  const staffId = staffVenue.staffId

  // Mismo alcance que el resto del stock dashboard (stockDashboard.service.ts
  // getItemScope): un artículo serializado puede vivir a nivel del venue O a nivel
  // de la organización (venueId=null, ej. el pool de PlayTelecom). Los dos casos son
  // el MISMO inquilino — no es fuga de tenant incluir el pool de la organización de
  // este venue — y excluirlo dejaría el conteo en cero para promotores cuyas SIMs
  // se registraron a nivel organización, que es justo el caso real que motivó esto.
  const serializedItemScope: Prisma.SerializedItemWhereInput = venue?.organizationId
    ? { OR: [{ venueId }, { organizationId: venue.organizationId, venueId: null }] }
    : { venueId }

  const [serializedItemsInCustody, pendingSaleVerifications] = await Promise.all([
    prisma.serializedItem.count({
      where: {
        ...serializedItemScope,
        assignedPromoterId: staffId,
        custodyState: { not: SerializedItemCustodyState.SOLD },
      },
    }),
    prisma.saleVerification.count({
      where: {
        venueId,
        staffId,
        status: { in: NON_FINAL_SALE_VERIFICATION_STATUSES },
      },
    }),
  ])

  return {
    staffName: `${staffVenue.staff.firstName} ${staffVenue.staff.lastName}`.trim(),
    serializedItemsInCustody,
    pendingSaleVerifications,
  }
}

/**
 * Remove team member from venue
 */
/** Cuando el rol de la persona cambió entre la revisión del rango y el guardado (otra persona la ascendió en ese momento). */
const CAMBIO_MIENTRAS_GUARDABAS = 'Esta persona cambió mientras guardabas. Abre su ficha otra vez.'

export async function removeTeamMember(venueId: string, teamMemberId: string, callerRole?: StaffRole): Promise<void> {
  // Get current team member
  const existingStaffVenue = await prisma.staffVenue.findFirst({
    where: {
      id: teamMemberId,
      venueId,
    },
  })

  if (!existingStaffVenue) {
    throw new NotFoundError('Miembro del equipo no encontrado')
  }

  // Nadie quita del equipo a alguien de rango mayor (hz:4f44541a:D3).
  await exigirRangoSobreMiembro(venueId, teamMemberId, callerRole)

  // Prevent removing yourself if you're the only OWNER/ADMIN
  if (['OWNER', 'ADMIN'].includes(existingStaffVenue.role)) {
    const adminCount = await prisma.staffVenue.count({
      where: {
        venueId,
        role: {
          in: [StaffRole.OWNER, StaffRole.ADMIN],
        },
        active: true,
        id: {
          not: teamMemberId,
        },
      },
    })

    if (adminCount === 0) {
      throw new BadRequestError('No se puede quitar al último administrador del negocio')
    }
  }
  // Quitar es desactivar: a una dueña del negocio tampoco, seguiría mandando en todas las sucursales (hz:0817eb11:D2).
  await exigirCambioDePuestoOEstado(venueId, existingStaffVenue, { active: false })

  // Soft delete by setting endDate and deactivating. pin: null — the PIN goes back
  // to the venue; a retained PIN blocks reuse via @@unique([venueId, pin]).
  await prisma.staffVenue
    .update({
      // Sólo si sigue con el rol que se revisó (Codex r2 #3, hz:4f44541a:D3).
      where: { id: teamMemberId, ...(callerRole ? { role: existingStaffVenue.role } : {}) },
      data: {
        active: false,
        endDate: new Date(),
        pin: null,
        // Una baja a mano: ya no sale en «Volver a activarlas» (hz:4f44541a:D13, Codex p2 #1).
        deactivatedBySeatCap: false,
      },
    })
    .catch(error => {
      if (callerRole && error?.code === 'P2025') throw new ConflictError(CAMBIO_MIENTRAS_GUARDABAS)
      throw error
    })

  logger.info('Team member removed', {
    teamMemberId,
    venueId,
  })
}

/**
 * Hard delete team member - OWNER and SUPERADMIN
 * Permanently removes the member's venue access and their commission overrides
 * (configuration).
 *
 * The Staff row, their orders/payments and their commission money history
 * (calculations, payouts, milestone achievements) are intentionally kept: a
 * voided commission already frozen into a pay receipt still needs its row to be
 * reversed at the next close, and a queued refund reversal needs its original
 * (Codex bloque B #2, pago por servicio fase 3). For the everyday
 * "this person no longer works here" case use removeTeamMember, which
 * deactivates and keeps everything — the same call Square makes, since it has
 * no permanent delete for team members at all.
 *
 * WARNING: irreversible. Guarded so it cannot remove an owner or the venue's
 * last administrator.
 */
const HARD_DELETE_PROTECTED_ROLE_MESSAGE =
  'No se puede eliminar permanentemente a un propietario. Cambia primero su rol si necesitas darlo de baja.'
const HARD_DELETE_LAST_ADMIN_MESSAGE = 'No se puede eliminar permanentemente al último administrador del negocio.'

export async function hardDeleteTeamMember(
  venueId: string,
  teamMemberId: string,
  confirmDeletion: boolean,
  actorId?: string,
): Promise<{ deletedRecords: Record<string, number> }> {
  if (!confirmDeletion) {
    throw new BadRequestError('Confirma que quieres eliminarlo')
  }

  const { staffId, deletedRecords } = await withSerializableRetry(
    async tx => {
      const memberships = await tx.$queryRaw<Array<{ id: string; staffId: string; role: StaffRole }>>(Prisma.sql`
      SELECT id, "staffId", role
      FROM "StaffVenue"
      WHERE id = ${teamMemberId}
        AND "venueId" = ${venueId}
      FOR UPDATE
    `)
      const checkedAt = new Date()
      if (memberships.length === 0) {
        throw new NotFoundError('Miembro del equipo no encontrado')
      }

      const staffId = memberships[0].staffId
      const memberRole = memberships[0].role

      // El borrado permanente lo puede ejecutar el OWNER, no solo un SUPERADMIN. Estas dos
      // guardas son las mismas que ya protegian la baja suave: sin ellas, abrir la accion al
      // dueno permitiria borrar a un par o dejar el negocio sin nadie que lo administre.
      if (memberRole === StaffRole.OWNER || memberRole === StaffRole.SUPERADMIN) {
        throw new ConflictError(HARD_DELETE_PROTECTED_ROLE_MESSAGE)
      }
      // Ni la ficha normal de quien es superadmin en otra sucursal: el panel la pinta como propietario y esconde el botón
      // (hz:4f44541a:D3, Codex r6 #2).
      if (await tx.staffVenue.findFirst({ where: { staffId, ...FILA_DE_SUPERADMIN }, select: { id: true } })) {
        throw new ConflictError(HARD_DELETE_PROTECTED_ROLE_MESSAGE)
      }
      // Ni la ficha menor de una dueña del negocio: seguiría mandando en todas las sucursales (hz:0817eb11:D2).
      const esDuenaDelNegocio = { role: OrgRole.OWNER, isActive: true, organization: { venues: { some: { id: venueId } } } }
      if (await tx.staffOrganization.findFirst({ where: { staffId, ...esDuenaDelNegocio }, select: { id: true } })) {
        throw new ConflictError(HARD_DELETE_PROTECTED_ROLE_MESSAGE)
      }

      if (memberRole === StaffRole.ADMIN) {
        const remainingAdmins = await tx.staffVenue.count({
          where: {
            venueId,
            role: { in: [StaffRole.OWNER, StaffRole.ADMIN] },
            active: true,
            id: { not: teamMemberId },
          },
        })
        if (remainingAdmins === 0) {
          throw new ConflictError(HARD_DELETE_LAST_ADMIN_MESSAGE)
        }
      }

      const futureReservation = await tx.reservation.findFirst({
        where: {
          venueId,
          assignedStaffId: staffId,
          status: { in: ['PENDING', 'CONFIRMED', 'CHECKED_IN'] },
          endsAt: { gt: checkedAt },
        },
        select: { id: true },
      })
      if (futureReservation) {
        throw new ConflictError(HARD_DELETE_COMMITMENT_MESSAGE)
      }

      const futureClassSession = await tx.classSession.findFirst({
        where: {
          venueId,
          assignedStaffId: staffId,
          status: 'SCHEDULED',
          endsAt: { gt: checkedAt },
        },
        select: { id: true },
      })
      if (futureClassSession) {
        throw new ConflictError(HARD_DELETE_COMMITMENT_MESSAGE)
      }

      const candidateHolds = await tx.slotHold.findMany({
        where: {
          venueId,
          staffId,
          endsAt: { gt: checkedAt },
          expiresAt: { gt: checkedAt },
        },
        select: {
          expiresAt: true,
          heldForReservationId: true,
          heldForReservation: { select: { status: true } },
        },
      })
      if (candidateHolds.some(hold => isLiveSlotHold(hold, checkedAt))) {
        throw new ConflictError(HARD_DELETE_COMMITMENT_MESSAGE)
      }

      // Track deleted records per attempt so rolled-back counts cannot leak.
      const deletedRecords: Record<string, number> = {}

      // 🔴 Commission money history (calculations, payouts, milestone achievements) is NOT deleted: the pay receipt reverses
      // a voided commission against its row, and a queued refund reversal waits for its original (Codex bloque B #2).

      // 1. Delete Commission Overrides (configuration, not money) for this staff in this venue
      const deletedOverrides = await tx.commissionOverride.deleteMany({
        where: {
          staffId,
          config: {
            venueId,
          },
        },
      })
      deletedRecords['commissionOverrides'] = deletedOverrides.count

      // 2. Finally, delete the StaffVenue record itself
      await tx.staffVenue.delete({
        where: { id: teamMemberId },
      })
      deletedRecords['staffVenue'] = 1

      // Rastro DURABLE, en la MISMA transacción que el borrado: un borrado irreversible tiene que poder responderse con «quién y
      // cuándo» meses después (auditoría Codex 2026-08-26, P2), y desde D7 (hz:3642d917:D7) es además lo que le deja al servidor
      // reconocer a esta persona cuando una venta suya llega después por la cola (`vendedorDadoDeBaja.ts`). Antes se escribía
      // después del commit y sin esperarlo: en ese hueco —o si sólo fallaba la bitácora— el borrado quedaba sin rastro.
      await writeLegacyActivityAuditTx(tx, {
        staffId: actorId,
        venueId,
        action: 'TEAM_MEMBER_HARD_DELETED',
        entity: 'StaffVenue',
        entityId: teamMemberId,
        data: { staffId, deletedRecords },
      })

      // Note: We intentionally do NOT delete the Staff record even if this is the last venue.
      // The Staff record has many foreign key references (Invitations, Orders, Shifts, etc.)
      // that would cause cascade failures. The user is effectively removed from this venue
      // by deleting StaffVenue; their commission money history stays (see above).
      return { staffId, deletedRecords }
    },
    { reintentarInterbloqueo: true, etiqueta: 'hardDeleteTeamMember' },
  )

  logger.info('Team member hard deleted', {
    teamMemberId,
    venueId,
    staffId,
    actorId,
    deletedRecords,
  })

  return { deletedRecords }
}

/**
 * Get pending invitations for a venue (including expired ones)
 */
export async function getPendingInvitations(venueId: string) {
  const invitations = await prisma.invitation.findMany({
    where: {
      venueId,
      status: InvitationStatus.PENDING, // Include expired but still pending invitations
    },
    include: {
      invitedBy: {
        select: {
          firstName: true,
          lastName: true,
        },
      },
    },
    orderBy: {
      createdAt: 'desc',
    },
  })

  return invitations.map(inv => {
    const isExpired = new Date() > inv.expiresAt
    return {
      id: inv.id,
      email: inv.email,
      role: inv.role,
      status: isExpired ? 'EXPIRED' : inv.status,
      expiresAt: inv.expiresAt,
      createdAt: inv.createdAt,
      message: inv.message,
      isExpired,
      invitedBy: {
        name: `${inv.invitedBy.firstName} ${inv.invitedBy.lastName}`,
      },
    }
  })
}

/** Más que lo que puede durar una transacción (5 s): una invitación que vence antes podría vencer mientras espera el candado. */
const MARGEN_DE_VENCIMIENTO_MS = 60_000

/**
 * Resend an invitation (extends expiration and sends new email)
 */
export async function resendInvitation(
  venueId: string,
  invitationId: string,
  invitedById: string,
  callerRole?: StaffRole,
  sesion?: SesionDelPanel,
): Promise<void> {
  const invitation = await prisma.invitation.findFirst({
    where: {
      id: invitationId,
      venueId,
      status: InvitationStatus.PENDING,
    },
    include: {
      venue: true,
      organization: true,
      invitedBy: true,
    },
  })

  if (!invitation) {
    throw new NotFoundError('Invitación no encontrada')
  }

  // Check if the invitation belongs to the same venue
  if (invitation.venueId !== venueId) {
    throw new UnauthorizedError('No se puede reenviar una invitación de otro negocio')
  }

  // hz:f65dda20:D3 · reenviar le da 7 días más: una invitación de Propietario (o «a todas las sucursales») sólo la
  // mantiene viva quien podría emitirla hoy, para que una emitida antes del candado no se renueve sin fin.
  const permisosDeLaInvitacion = invitation.permissions as { inviteToAllVenues?: boolean } | null
  if (
    (invitation.role === StaffRole.OWNER || permisosDeLaInvitacion?.inviteToAllVenues === true) &&
    !(await puedeDarAccesoDeDuenaDeLaOrg(invitedById, callerRole, sesion, invitation.organizationId))
  ) {
    throw new ForbiddenError(SOLO_EL_DUENO_DE_LA_ORG, 'ORG_OWNER_REQUIRED')
  }

  // Extend expiration date by 7 days
  const newExpirationDate = new Date()
  newExpirationDate.setUTCDate(newExpirationDate.getUTCDate() + 7)

  // Update invitation with new expiration date and attempt count. Una invitación VENCIDA no ocupa lugar del plan y reenviarla
  // se lo vuelve a ocupar: se cuenta bajo el candado del tope, como invitar (hz:6aeee04e:D1). Una vigente ya tenía su lugar.
  // Orden de candados igual que aceptar: primero la fila de la invitación, luego el del tope (Codex r1 #6: al revés se trababa
  // con una aceptación al mismo tiempo). Con la fila tomada se vuelve a leer: si la aceptaron o cancelaron mientras tanto, no
  // se reenvía; y si otro «Reenviar» ya la revivió, cuenta como vigente.
  await prisma.$transaction(async tx => {
    const [ahora] = await tx.$queryRaw<Array<{ expiresAt: Date; role: StaffRole }>>`
      SELECT "expiresAt", "role" FROM "Invitation" WHERE "id" = ${invitationId} AND "venueId" = ${venueId} AND "status" = 'PENDING'
      FOR UPDATE`
    if (!ahora) throw new NotFoundError('La invitación ya no está pendiente')
    // Vencida, o a punto de vencer mientras se espera el candado: «¿venció?» se decide YA con él, porque una que vence en la
    // espera también soltó su lugar y otra alta pudo tomarlo (Codex r2 #1). Una que vence más tarde que el plazo de la
    // transacción no lo espera: ya tiene su lugar (Codex r3 #1).
    if (ahora.role !== StaffRole.SUPERADMIN && ahora.expiresAt.getTime() <= Date.now() + MARGEN_DE_VENCIMIENTO_MS) {
      await lockSeatCap(tx, [venueId])
      if (ahora.expiresAt <= new Date()) await assertCanAddSeat(venueId, { excludeInvitationId: invitationId, db: tx })
    }
    await tx.invitation.update({
      where: { id: invitationId },
      data: {
        expiresAt: newExpirationDate,
        attemptCount: invitation.attemptCount + 1,
        lastAttemptAt: new Date(),
      },
    })
  })

  // Send email again
  const inviteLink = `${process.env.FRONTEND_URL || 'http://localhost:3000'}/invite/${invitation.token}`

  // Get custom role display name (e.g., "Promotor" instead of "ADMIN")
  const roleDisplayName = await getRoleDisplayName(venueId, invitation.role as StaffRole)

  try {
    if (await esNegocioDelEquipoDeVentas(venueId)) {
      await emailService.sendCrmTeamInvitation(invitation.email, {
        inviterName: `${invitation.invitedBy.firstName} ${invitation.invitedBy.lastName}`,
        crmUrl: urlDeEntradaAlCrm(),
        inviteLink,
      })
    } else {
      await emailService.sendTeamInvitation(invitation.email, {
        inviterName: `${invitation.invitedBy.firstName} ${invitation.invitedBy.lastName}`,
        organizationName: invitation.organization.name,
        venueName: invitation.venue?.name || '',
        role: invitation.role,
        roleDisplayName,
        inviteLink,
        sinPanel: await puestoSinPanel(venueId, invitation.role),
      })
    }

    logger.info('Team invitation resent', {
      invitationId: invitation.id,
      email: invitation.email,
      venueId,
      role: invitation.role,
      attemptCount: invitation.attemptCount + 1,
    })
  } catch {
    logger.warn('Email service not available. Invitation updated but email not sent.', {
      invitationId: invitation.id,
      email: invitation.email,
    })
  }
}

/**
 * Cancel/revoke an invitation
 */
export async function cancelInvitation(venueId: string, invitationId: string): Promise<void> {
  const invitation = await prisma.invitation.findFirst({
    where: {
      id: invitationId,
      venueId,
      status: InvitationStatus.PENDING,
    },
  })

  if (!invitation) {
    throw new NotFoundError('La invitación no existe o ya se procesó')
  }

  // 🔴 Sólo cancela si SIGUE pendiente al guardar: si la persona aceptó entre la lectura y aquí, el panel decía
  // «Invitación cancelada» y ella conservaba el acceso (hz:77148fd2:D1, Codex r3 #3). La aceptación toma la fila con
  // FOR UPDATE: esta escritura la espera y, ya aceptada, no toca nada.
  const { count } = await prisma.invitation.updateMany({
    where: { id: invitationId, venueId, status: InvitationStatus.PENDING },
    data: { status: InvitationStatus.REVOKED },
  })
  if (count === 0) {
    throw new ConflictError('La invitación ya se aceptó o se procesó: revisa la lista del equipo antes de quitar el acceso')
  }

  logger.info('Invitation cancelled', {
    invitationId,
    venueId,
  })
}

/**
 * Assign or remove a permission set from a staff member
 * @param permissionSetId - null to remove (falls back to role-based permissions)
 */
export async function assignPermissionSet(
  venueId: string,
  staffVenueId: string,
  permissionSetId: string | null,
  callerRole?: StaffRole,
  performedBy?: string,
) {
  const staffVenue = await prisma.staffVenue.findFirst({
    where: { id: staffVenueId, venueId },
    include: { staff: { select: { firstName: true, lastName: true } } }, // para la bitácora (hz:30cef9bc:D3)
  })

  if (!staffVenue) {
    throw new NotFoundError('Miembro del equipo no encontrado en esta sucursal')
  }

  // Nadie le pone ni le quita el conjunto de permisos a alguien de rango mayor (hz:4f44541a:D3).
  await exigirRangoSobreMiembro(venueId, staffVenueId, callerRole, performedBy)

  // If assigning, verify the permission set exists and belongs to the venue
  if (permissionSetId) {
    const permissionSet = await prisma.permissionSet.findFirst({
      where: { id: permissionSetId, venueId },
    })

    if (!permissionSet) {
      throw new NotFoundError('Conjunto de permisos no encontrado en esta sucursal')
    }

    // Privilege-escalation guard: a caller may only assign a set whose permissions are
    // within their own role's grant. Blocks an ADMIN assigning an OWNER-made `*:*` set
    // (to themselves or anyone) to exceed their level — mirrors the role ceiling above.
    if (callerRole) {
      const ungrantable = ungrantablePermissions(callerRole, sinLosQueYaTraia(permissionSet.permissions, permissionSet.permissions))
      if (ungrantable.length > 0) {
        throw new ForbiddenError(
          `No puedes asignar un conjunto con permisos que tu rol no tiene: ${ungrantable.join(', ')}`,
          'TECHO_DE_PERMISOS',
        )
      }
    }
  }

  // Lo que tenía antes se lee con su fila tomada: si dos cambian a la misma persona a la vez, quedan en orden y cada fila de la
  // bitácora dice el conjunto que de verdad tenía (Codex D3 r1).
  const { antes, updated } = await prisma.$transaction(async tx => {
    // NO KEY: el mismo candado que toma el UPDATE; no frena al POS que usa la fila como llave (descuento, canje; Codex D3 r2).
    await tx.$queryRaw`SELECT 1 FROM "StaffVenue" WHERE id = ${staffVenueId} AND "venueId" = ${venueId} FOR NO KEY UPDATE`
    const antes = await tx.staffVenue.findFirst({
      where: { id: staffVenueId, venueId },
      select: { permissionSetId: true, permissionSet: { select: { name: true } } },
    })
    const updated = await tx.staffVenue.update({
      where: { id: staffVenueId },
      data: { permissionSetId },
      include: { permissionSet: { select: { id: true, name: true } } },
    })
    return { antes, updated }
  })

  logger.info('Permission set assignment updated', {
    venueId,
    staffVenueId,
    permissionSetId,
    action: permissionSetId ? 'assigned' : 'removed',
  })

  // Darle o quitarle un conjunto cambia su acceso: queda en la bitácora quién, a quién, cuál y cuál tenía (hz:30cef9bc:D3).
  // El mismo conjunto otra vez no cambia nada y no escribe.
  if ((antes?.permissionSetId ?? null) !== (permissionSetId ?? null)) {
    const conjunto = updated.permissionSet?.name
    const anterior = antes?.permissionSet?.name
    logAction({
      staffId: performedBy || null,
      venueId,
      action: permissionSetId ? 'PERMISSION_SET_ASSIGNED' : 'PERMISSION_SET_REMOVED',
      entity: 'Staff',
      entityId: staffVenue.staffId,
      data: {
        nombre: `${staffVenue.staff?.firstName ?? ''} ${staffVenue.staff?.lastName ?? ''}`.trim(),
        ...(conjunto && { conjunto }),
        ...(anterior && { anterior }),
      },
    })
  }

  return {
    permissionSetId: updated.permissionSet?.id ?? null,
    permissionSetName: updated.permissionSet?.name ?? null,
  }
}
