import bcrypt from 'bcrypt'
import { v4 as uuidv4 } from 'uuid'
import { InvitationStatus, OrgRole, Prisma, StaffRole } from '@prisma/client'
import prisma from '../utils/prismaClient'
import { withDeadlockRetry } from '../utils/serializableRetry'
import AppError from '../errors/AppError'
import { generateAccessToken, generateRefreshToken } from '../jwt.service'
import logger from '../config/logger'
import { getRoleDisplayName } from './dashboard/venueRoleConfig.dashboard.service'
import { ROLE_HIERARCHY } from '../lib/permissions'
import { createStaffOrganizationMembership, getPrimaryOrganizationId, getOrganizationIdFromVenue } from './staffOrganization.service'
import { logAction } from './dashboard/activity-log.service'
import { assertCanAddSeatsBulk, lockSeatCap } from './access/seatCap.service'
import { motivoContrasenaInvalida } from '../utils/contrasenaNueva'
import { esCorreoDemo } from './demo/candadoDemo'
import { esCuentaProvisional } from './cuentaProvisional'
import { comprobarContrasena } from './auth/comprobarContrasena'

interface AcceptInvitationData {
  firstName?: string
  lastName?: string
  password?: string
  pin?: string | null
}

interface AcceptInvitationResult {
  user: {
    id: string
    email: string
    firstName: string
    lastName: string
    organizationId: string | null
  }
  /** No viene cuando la persona repite una invitación que ya aceptó: una liga usada no da sesión. */
  tokens?: {
    accessToken: string | null
    refreshToken: string
  }
}

export async function getInvitationByToken(token: string) {
  const invitation = await prisma.invitation.findFirst({
    where: {
      token,
      status: InvitationStatus.PENDING,
    },
    include: {
      organization: {
        select: {
          id: true,
          name: true,
        },
      },
      venue: {
        select: {
          id: true,
          name: true,
        },
      },
      invitedBy: {
        select: {
          id: true,
          firstName: true,
          lastName: true,
        },
      },
    },
  })

  if (!invitation) {
    throw new AppError('Invitación no encontrada o ya utilizada', 404)
  }

  // Check if invitation is expired
  if (new Date() > invitation.expiresAt) {
    throw new AppError('La invitación ha expirado', 410)
  }

  // Get the staff record if it exists (might have been invited to another venue before)
  // Use toLowerCase() for consistent case-insensitive email lookups
  const staff = await prisma.staff.findUnique({
    where: { email: invitation.email.toLowerCase() },
    select: {
      firstName: true,
      lastName: true,
      password: true, // Check if they already have a password
    },
  })

  // Multi-org: cross-org is now supported, no longer a blocking condition
  const existsInDifferentOrg = false

  // Check if user already has an account with password (skip password form on frontend)
  const userAlreadyHasPassword = staff && staff.password !== null

  // Get custom role display name from venue config (if venue exists)
  let roleDisplayName: string | null = null
  if (invitation.venue?.id) {
    try {
      roleDisplayName = await getRoleDisplayName(invitation.venue.id, invitation.role as StaffRole)
    } catch (error) {
      // If role config lookup fails, roleDisplayName stays null (frontend will use default)
      logger.warn('Failed to get role display name for invitation', {
        venueId: invitation.venue.id,
        role: invitation.role,
        error,
      })
    }
  }

  // Return invitation details for the frontend
  return {
    id: invitation.id,
    email: invitation.email,
    role: invitation.role,
    roleDisplayName, // Custom role name from venue settings (if configured)
    organizationName: invitation.organization.name,
    venueName: invitation.venue?.name || null,
    /** Dos sucursales del mismo negocio pueden llamarse igual: el panel abre ésta. */
    venueId: invitation.venue?.id ?? null,
    inviterName: `${invitation.invitedBy.firstName} ${invitation.invitedBy.lastName}`,
    expiresAt: invitation.expiresAt.toISOString(),
    status: invitation.status,
    // Include firstName/lastName if staff record exists
    firstName: staff?.firstName || null,
    lastName: staff?.lastName || null,
    // Multi-venue support: inform frontend about user's existing account status
    userAlreadyHasPassword: userAlreadyHasPassword || false, // If true, skip password form
    existsInDifferentOrg: existsInDifferentOrg || false, // If true, show "contact support" message
    // PIN requirement: when true, the accepting user MUST provide a PIN
    requirePin: invitation.requirePin || false,
  }
}

// P2002 del único (venueId, pin): `meta.target` trae las columnas o el nombre del índice (ver turnoDeCaja.ts).
export function esChoqueDePin(error: unknown): boolean {
  const e = error as { code?: string; meta?: { target?: unknown } } | null
  const target = e?.code === 'P2002' ? e.meta?.target : undefined
  return Array.isArray(target) ? target.includes('pin') : typeof target === 'string' && target.includes('_pin_')
}

/**
 * hz:4f44541a:D1 (Codex r3 #2): una invitación SUPERADMIN pendiente de antes del arreglo del alta no da acceso de plataforma,
 * salvo que quien la mandó siga siendo superadmin de verdad (fila SUPERADMIN activa y persona activa). La usan TODOS los caminos
 * que aceptan una invitación: el formulario (`acceptInvitation`) y la primera entrada con Google (`loginWithGoogle`).
 */
export async function exigirQueQuienInvitaSigaSiendoSuperadmin(
  tx: Prisma.TransactionClient,
  invitation: { role: StaffRole; invitedById: string },
): Promise<void> {
  if (invitation.role !== StaffRole.SUPERADMIN) return
  const invitaEsSuperadmin = await tx.staffVenue.findFirst({
    where: { staffId: invitation.invitedById, role: StaffRole.SUPERADMIN, active: true, staff: { active: true } },
    select: { id: true },
  })
  if (!invitaEsSuperadmin) {
    throw new AppError('Esta invitación ya no es válida. Pide una nueva a quien te invitó.', 403)
  }
}

/**
 * Las sucursales a las que da acceso una invitación: la suya o, con «a todas», las de su organización; sólo las que HOY son de ella.
 * Quedan retenidas hasta el commit (hz:f5c19a81:D1): sin eso, a media aceptación trasladaban una a otra organización y la persona
 * entraba ahí sin ser miembro, o la borraban y la aceptación tronaba. KEY SHARE es el candado que de todos modos toma la llave foránea
 * de la ficha: hace esperar al traslado y al borrado, y a nadie más. La usan las dos puertas, el formulario y la primera entrada con Google.
 */
export function retenerSucursales(
  tx: Prisma.TransactionClient,
  { organizationId, venueId, aTodas }: { organizationId: string; venueId: string; aTodas: boolean },
): Promise<{ id: string }[]> {
  return tx.$queryRaw<{ id: string }[]>`
    SELECT "id" FROM "Venue" WHERE "organizationId" = ${organizationId} AND (${aTodas} OR "id" = ${venueId})
    ORDER BY "id" FOR KEY SHARE`
}

/**
 * Quien ya tiene cuenta demuestra que es suya con su contraseña. Cuenta los fallos y bloquea igual que el inicio de sesión
 * (hz:99e19f75:D13), y va antes de la transacción para que un rechazo no borre el fallo. Regresa el hash que comprobó; `null` si no
 * había nada que comprobar (liga que ya no sirve, usuario demo o cuenta sin contraseña): eso lo contesta la aceptación.
 */
async function comprobarContrasenaDeQuienAcepta(token: string, contrasena: string): Promise<string | null> {
  const invitacion = await prisma.invitation.findFirst({
    where: { token, status: InvitationStatus.PENDING, expiresAt: { gt: new Date() } },
    select: { email: true },
  })
  if (!invitacion || esCorreoDemo(invitacion.email)) return null
  const staff = await prisma.staff.findUnique({
    where: { email: invitacion.email.toLowerCase() },
    select: { id: true, password: true, lockedUntil: true, venues: { where: { active: true }, select: { venueId: true }, take: 1 } },
  })
  if (!staff?.password) return null
  const cuenta = { id: staff.id, password: staff.password, lockedUntil: staff.lockedUntil }
  if (!(await comprobarContrasena(cuenta, contrasena, staff.venues[0]?.venueId ?? null))) {
    throw new AppError('Contraseña incorrecta', 401)
  }
  return staff.password
}

/**
 * La persona repite una invitación que ELLA ya aceptó porque se perdió la respuesta (hz:dffff673:D3): se le contesta que sí, sin tocar
 * nada. Tiene que demostrar que es ella, con su contraseña (cuenta los fallos, como arriba) o con su sesión si no mandó ninguna, y
 * seguir HOY con esa sucursal. `null` = a quien pregunta no se le dice que se aceptó.
 */
async function repetirLaQueYaAcepto(token: string, contrasena?: string, sesionStaffId?: string): Promise<AcceptInvitationResult | null> {
  const invitacion = await prisma.invitation.findFirst({
    where: { token, status: InvitationStatus.ACCEPTED },
    select: { organizationId: true, venueId: true, acceptedById: true },
  })
  if (!invitacion?.acceptedById || !invitacion.venueId) return null
  const staff = await prisma.staff.findFirst({
    where: { id: invitacion.acceptedById, active: true, venues: { some: { venueId: invitacion.venueId, active: true } } },
    select: { id: true, email: true, firstName: true, lastName: true, password: true, lockedUntil: true },
  })
  if (!staff) return null
  const { password, lockedUntil, ...persona } = staff
  if (contrasena && password) {
    if (!(await comprobarContrasena({ id: staff.id, password, lockedUntil }, contrasena, invitacion.venueId))) {
      throw new AppError('Contraseña incorrecta', 401)
    }
  } else if (sesionStaffId !== staff.id) {
    return null
  }
  return { user: { ...persona, organizationId: invitacion.organizationId } }
}

export async function acceptInvitation(
  token: string,
  userData: AcceptInvitationData,
  opciones: { sesionStaffId?: string } = {},
): Promise<AcceptInvitationResult> {
  const hashComprobado = userData.password ? await comprobarContrasenaDeQuienAcepta(token, userData.password) : null

  // Hash the password OUTSIDE the transaction (bcrypt is ~250ms of CPU and needs no DB state) —
  // never hold a pooled connection open while hashing. Only existing users without a password and
  // brand-new users consume it. null when no password was provided (existing user verifying via PIN).
  const hashedPassword = userData.password ? await bcrypt.hash(userData.password, 12) : null

  // Start a transaction to ensure data consistency.
  //
  // ⚠️ Explicit timeout below (NOT Prisma's 5000ms default): an OWNER invitation with
  // `permissions.inviteToAllVenues` fans out StaffVenue creation across EVERY venue in the org.
  // The transaction is kept O(1) in round-trips (batched existence lookup + one bulk seat-cap check
  // instead of ~4 queries per venue) so a large org (e.g. PlayTelecom, 40 venues) finishes well
  // under a second; the generous timeout is now only a safety net. The original per-venue fan-out
  // (existence lookup + per-venue seat-cap reads + create + in-transaction bcrypt) crossed Prisma's
  // 5s default, so Prisma aborted the transaction and the next staffVenue read threw P2028
  // ("Transaction not found ... old closed transaction"), leaving the invite stuck PENDING
  // (prod incident 2026-06-30).
  //
  // Un bloqueo mutuo (40P01) la repite completa en vez de darle un error a quien acepta (hz:be88a847:D1): el cuerpo sólo toca
  // la base, y lo que se usa después del commit sale de su RETORNO.
  const { aceptada, ...result } = await withDeadlockRetry(
    async tx => {
      // Lock this invitation FIRST — the same order the Free seat-cap enforcement uses (pending invitations before
      // StaffVenue). Writing StaffVenue first and the invitation last could deadlock against it (Codex, 28-sep).
      await tx.$queryRaw`SELECT "id" FROM "Invitation" WHERE "token" = ${token} AND "status" = 'PENDING' FOR UPDATE`

      // Get and validate invitation
      const invitation = await tx.invitation.findFirst({
        where: {
          token,
          status: InvitationStatus.PENDING,
        },
        include: {
          organization: true,
          venue: true,
        },
      })

      if (!invitation) {
        throw new AppError('Invitación no encontrada o ya utilizada', 404)
      }

      // Check if invitation is expired
      if (new Date() > invitation.expiresAt) {
        throw new AppError('La invitación ha expirado', 410)
      }

      // Toda invitación nace con sucursal: sin ella, borraron el negocio (la llave foránea la deja en null). Antes se aceptaba
      // igual y la persona veía «listo» sin acceso a nada (hz:be88a847:D1, Codex r1 #1).
      if (!invitation.venueId) {
        throw new AppError('El negocio de esta invitación ya no existe. Pide una nueva a quien te invitó.', 410)
      }

      // Y en la organización que invitó. El traslado se lleva sus invitaciones; ésta es la defensa para las que ya estaban con la
      // organización equivocada: daban acceso al negocio con membresía en la otra (hz:f5c19a81:D1).
      const aTodas = (invitation.permissions as { inviteToAllVenues?: boolean } | null)?.inviteToAllVenues === true
      const venuesToAssign = await retenerSucursales(tx, {
        organizationId: invitation.organizationId,
        venueId: invitation.venueId,
        aTodas,
      })
      if (!venuesToAssign.some(v => v.id === invitation.venueId)) {
        throw new AppError('Esta invitación ya no es válida. Pide una nueva a quien te invitó.', 410)
      }

      // hz:f26b3afc:D4: la contraseña de los usuarios demo es pública (PDF para prospectos). Una invitación a uno de esos
      // correos dejaría a cualquiera entrar a este negocio con ella. Aceptar es el único camino de toda invitación.
      if (esCorreoDemo(invitation.email)) {
        throw new AppError('Los usuarios de demostración no pueden unirse a un negocio.', 403)
      }

      await exigirQueQuienInvitaSigaSiendoSuperadmin(tx, invitation)

      // Enforce PIN requirement if set by inviter
      if (invitation.requirePin && !userData.pin) {
        throw new AppError('El PIN es requerido para esta invitación', 400)
      }

      // Check if user with this email already exists GLOBALLY
      // Staff.email is globally unique - one person = one Staff account
      // Use toLowerCase() for consistent case-insensitive email lookups
      const existingStaff = await tx.staff.findUnique({
        where: {
          email: invitation.email.toLowerCase(),
        },
        include: {
          venues: {
            where: {
              active: true,
            },
          },
          organizations: {
            where: { isActive: true },
            select: { organizationId: true },
          },
        },
      })

      // Multi-org support: Staff can belong to multiple organizations
      // If user exists in a DIFFERENT organization, we create a new StaffOrganization membership
      // If user exists in the SAME organization, we just add them to the new venue
      const existingStaffOrgId = existingStaff?.organizations?.[0]?.organizationId
      const isCrossOrgInvitation = existingStaff && existingStaffOrgId !== invitation.organizationId

      // Validate PIN if provided (stored as PLAIN TEXT for fast TPV login)
      // ⚠️ PIN is NOT hashed - auth.tpv.service.ts does plain text comparison
      let validatedPin: string | null = null
      if (userData.pin) {
        // Check if PIN is already used in this venue (plain text comparison).
        // Cuenta filas activas E inactivas de OTRAS personas (el único @@unique([venueId, pin]) las bloquea
        // a todas) y excluye la fila de la propia persona, para que pueda reescribir su mismo PIN.
        if (invitation.venueId) {
          const existingPinUser = await tx.staffVenue.findFirst({
            where: {
              venueId: invitation.venueId,
              pin: userData.pin, // Plain text comparison
              ...(existingStaff ? { staffId: { not: existingStaff.id } } : {}),
            },
          })

          if (existingPinUser) {
            throw new AppError('PIN no disponible. Por favor, elige otro diferente.', 409)
          }
        }

        validatedPin = userData.pin // Store as plain text
      }

      // Create or reuse the staff record
      let staff
      if (existingStaff) {
        // User already exists - verify password if they have one and one was provided
        // This allows existing users to accept invitations by verifying their password
        // instead of going through the full login flow (which fails if they have no active venues)
        if (existingStaff.password && userData.password) {
          // Ya se comprobó arriba. Si no es la misma, la cuenta cambió en ese instante: se vuelve a intentar.
          if (existingStaff.password !== hashComprobado) {
            throw new AppError('Contraseña incorrecta', 401)
          }
        } else if (existingStaff.password && !userData.password) {
          // User has a password but didn't provide one - they need to verify
          throw new AppError('Se requiere contraseña para verificar tu identidad', 400)
        } else if (!existingStaff.password && !esCuentaProvisional(existingStaff) && opciones.sesionStaffId !== existingStaff.id) {
          // 🔴 Cuenta existente SIN contraseña (toda cuenta de Google): el enlace no demuestra nada
          // —quien invita lo recibe en la respuesta y esta ruta es pública—. Antes se aceptaba la
          // contraseña que escribiera quien abriera el enlace: cualquier dueño podía invitar el
          // correo de otra persona y quedarse con su cuenta. Ahora sólo acepta la sesión de ESA
          // cuenta (quien entra con Google ya trae la suya).
          throw new AppError(
            'Ya tienes una cuenta en Avoqado. Inicia sesión con ella (con Google o creando tu contraseña en «¿Olvidaste tu contraseña?») para aceptar la invitación.',
            401,
          )
        }

        // User already exists in this organization
        // DON'T overwrite their password or name - they already have valid credentials
        // Just ensure they're active and verified
        const updateData: Prisma.StaffUpdateInput = {
          active: true,
          emailVerified: true, // Since they responded to email invitation
        }

        // Only update password if they don't have one (PIN-only users being upgraded)
        if (!existingStaff.password && hashedPassword) {
          updateData.password = hashedPassword
        }

        // Only update name if they don't have one set
        if (!existingStaff.firstName && userData.firstName) {
          updateData.firstName = userData.firstName
        }
        if (!existingStaff.lastName && userData.lastName) {
          updateData.lastName = userData.lastName
        }

        staff = await tx.staff.update({
          where: { id: existingStaff.id },
          data: updateData,
        })

        // La membresía en ESTA organización nace (o se reactiva) al ACEPTAR — invitar ya no la crea.
        // Sólo si no es ya miembro activo: a un miembro activo no se le toca el rol.
        const yaEsMiembroActivo = existingStaff.organizations.some(o => o.organizationId === invitation.organizationId)
        // 🔴 La cuenta PROVISIONAL trae la membresía que le dejó la PRIMERA invitación al crearla (`inviteTeamMember`),
        // aunque esa invitación se haya cancelado. Su rol nunca se ganó: al aceptar se toma el de ESTA invitación.
        // Sin esto, invitado como dueño, cancelado y reinvitado como mesero quedaba dueño de la organización (Codex, 4-nov).
        const esProvisional = esCuentaProvisional(existingStaff)
        if (esProvisional) {
          // Y lo único que gana al aceptar es ESTA organización: la membresía que le dejó otra invitación al crear la
          // cuenta (cancelada o sin aceptar) se apaga, y renace si algún día acepta la suya. Sin esto, dueño en A con la
          // invitación cancelada + aceptar mesero en B ⇒ seguía siendo dueño de A (Codex r3, 4-nov).
          await tx.staffOrganization.updateMany({
            where: { staffId: existingStaff.id, organizationId: { not: invitation.organizationId }, isActive: true },
            data: { isActive: false, isPrimary: false },
          })
        }
        if (yaEsMiembroActivo && (invitation.role === StaffRole.OWNER || esProvisional)) {
          // N2 (Codex): una invitación de DUEÑO (que sólo emite quien puede otorgarlo) promueve también
          // la membresía; sin esto quedaba OWNER en la sucursal y MEMBER en la organización.
          await tx.staffOrganization.update({
            where: { staffId_organizationId: { staffId: existingStaff.id, organizationId: invitation.organizationId } },
            data: {
              role: invitation.role === StaffRole.OWNER ? OrgRole.OWNER : OrgRole.MEMBER,
              ...(esProvisional ? { isPrimary: true } : {}),
            },
          })
        }
        if (!yaEsMiembroActivo) {
          // 🔴 El rol en ESTA organización sale de la INVITACIÓN, como en las otras altas
          // (`orgRoleForNewStaff`, `team.dashboard.service`, Google). Antes se derivaba de sus
          // sucursales en OTRAS organizaciones: dueña allá + invitada como mesera aquí ⇒ ADMIN aquí,
          // y `requireOrgAdmin` la dejaba administrar esta organización (Codex, 24-sep).
          const orgRoleForCrossOrg: OrgRole = invitation.role === StaffRole.OWNER ? OrgRole.OWNER : OrgRole.MEMBER
          await createStaffOrganizationMembership(
            {
              staffId: staff.id,
              organizationId: invitation.organizationId,
              role: orgRoleForCrossOrg,
              // La provisional no tiene otra organización viva (se apagaron arriba): ésta es su primaria.
              isPrimary: esProvisional,
              joinedById: invitation.invitedById ?? undefined,
            },
            tx, // inside the accept transaction: a 409 below rolls it back too
          )
        }

        logger.info('Existing staff member invited to new venue', {
          staffId: staff.id,
          email: staff.email,
          newVenueId: invitation.venueId,
          existingVenuesCount: existingStaff.venues.length,
          isCrossOrgInvitation,
        })
      } else {
        // Brand new user - require firstName, lastName, password
        if (!userData.firstName || !userData.lastName || !hashedPassword) {
          throw new AppError('Se requiere nombre, apellido y contraseña para crear una cuenta nueva', 400)
        }

        // Validate password rule for NEW accounts only (8-128 chars, not a common one; no composition rules).
        // Existing users verify via bcrypt compare, so format rules don't apply to them
        // (their legacy password may not comply with current format requirements).
        const motivoContrasena = motivoContrasenaInvalida(userData.password!)
        if (motivoContrasena) {
          throw new AppError(motivoContrasena, 400)
        }

        // Create staff record with all provided data
        // IMPORTANT: Normalize email to lowercase for consistent login lookups
        staff = await tx.staff.create({
          data: {
            id: uuidv4(),
            email: invitation.email.toLowerCase(),
            password: hashedPassword,
            firstName: userData.firstName,
            lastName: userData.lastName,
            active: true,
            emailVerified: true, // Since they responded to email invitation
          },
        })

        // Create StaffOrganization membership for new staff
        // Use OWNER OrgRole if invitation role is OWNER
        const orgRoleForNewStaff = invitation.role === StaffRole.OWNER ? OrgRole.OWNER : OrgRole.MEMBER
        await tx.staffOrganization.create({
          data: {
            staffId: staff.id,
            organizationId: invitation.organizationId,
            role: orgRoleForNewStaff,
            isPrimary: true,
            isActive: true,
            joinedById: invitation.invitedById,
          },
        })
      }

      // Create the staff-venue relationship if venue is specified
      if (invitation.venueId) {
        if (aTodas) {
          logger.info('Assigning staff to all organization venues', {
            staffId: staff.id,
            organizationId: invitation.organizationId,
            venueCount: venuesToAssign.length,
          })
        }

        const venueIds = venuesToAssign.map(v => v.id)

        // Existence lookup for the whole set in ONE query (was one findUnique per venue — the
        // fan-out's per-venue round-trips are what blew the transaction budget). Map by venueId so
        // the loop below decides create-vs-update in memory.
        const existingAssignments = await tx.staffVenue.findMany({
          where: { staffId: staff.id, venueId: { in: venueIds } },
          omit: { pin: false }, // va en el `where` de abajo
        })
        const existingByVenue = new Map(existingAssignments.map(a => [a.venueId, a]))

        // Free-tier seat cap: enforce for every venue where this accept takes a seat — a BRAND-NEW row, or an inactive row
        // that comes back ON in ANOTHER venue (an «a todas las sucursales» invitation turned on an old row there without
        // counting it, hz:6aeee04e:D1). On the invitation's own venue an existing row coming back takes the seat the
        // invitation already reserved, so it is not counted again. Exempt/paid venues are unlimited
        // (no-op). One BULK check (≤4 queries for the whole set) replaces ~4 queries per venue.
        //
        // Defense in depth on top of the send-time check. Cap usage = active seats + pending
        // invitations; this invite is STILL PENDING right now (it's marked ACCEPTED below), so for
        // the PRIMARY venue we EXCLUDE it from the pending count — otherwise it would be counted
        // twice (a pending seat AND the active seat it's about to become) and wrongly block the
        // legitimate accept (off-by-one). For an inviteToAllVenues fan-out only the invitation's
        // own venue carries that pending row, so the exclusion applies there only.
        const newVenueIds = venueIds.filter(id => {
          const fila = existingByVenue.get(id)
          return !fila || (!fila.active && id !== invitation.venueId)
        })
        // The seat-cap lock shared with restoring seats, creating invitations and turning someone on by hand (final review
        // #8), before counting. On EVERY venue it touches, also where an existing row comes back on: that turns this
        // invitation's reserved seat into an active one, and a count at that same moment could see neither (hz:4f44541a:D15,
        // hz:6aeee04e:D1 Codex r1 #2). Under the lock the invitation must still be in force: one that expired meanwhile
        // stopped reserving its seat, and someone else may have taken it (Codex r1 #3).
        await lockSeatCap(tx, venueIds)
        // `>=`: en el milisegundo exacto del vencimiento el conteo ya no la cuenta (`expiresAt > now`; Codex r2 #4).
        if (new Date() >= invitation.expiresAt) {
          throw new AppError('La invitación ha expirado', 410)
        }
        // Planes libres (B4, r5 #2): en la sucursal de la invitación (las demás ya van arriba), volver activa una asignación inactiva
        // también ocupa un lugar donde el tope sale de un contrato nuevo; en lo clásico no se cuenta (la invitación ya apartó su
        // lugar), como develop. Sólo si el negocio tiene contratos nuevos (la marca viene con la invitación): sin ellos, ni una
        // lectura más antes de contar (Codex b1b r29 #1). `assertCanAddSeatsBulk` decide si ahí manda uno.
        const reactivaciones =
          invitation.venue?.conContratosNuevos === true && existingByVenue.get(invitation.venueId)?.active === false
            ? [invitation.venueId]
            : []
        if (newVenueIds.length > 0 || reactivaciones.length > 0) {
          await assertCanAddSeatsBulk(newVenueIds, {
            primaryVenueId: invitation.venueId,
            excludeInvitationId: invitation.id,
            ...(reactivaciones.length > 0 ? { reactivaciones } : {}),
            db: tx,
          })
        }

        // Create / update StaffVenue for each venue (writes only — all reads/cap checks done above).
        for (const v of venuesToAssign) {
          const existingAssignment = existingByVenue.get(v.id)

          if (existingAssignment) {
            // Only upgrade role, never downgrade (protects existing higher-role assignments)
            const effectiveRole =
              // 🔴 H3 (Codex): sólo una asignación ACTIVA se protege de bajar de rol. Una dada de baja
              // no es un rol vigente: reinvitar como mesero a un ex-dueño no le revive la propiedad.
              existingAssignment.active && ROLE_HIERARCHY[existingAssignment.role] > ROLE_HIERARCHY[invitation.role]
                ? existingAssignment.role
                : invitation.role

            // PIN: uno nuevo y validado gana en la principal. Si no, sólo la fila ACTIVA se queda con el suyo, SIN
            // reescribirlo (reescribir el que se leyó deshacía un cambio de PIN del dueño hecho mientras tanto). Una fila
            // inactiva, por baja o suspendida por tope de plazas, vuelve sin PIN: lo elige al aceptar o se lo pone el dueño
            // (decisión A del founder, 30-nov). La restauración automática de cupos sí conserva el PIN; aceptar, no.
            const conservaPin = existingAssignment.active
            const pinNuevo = v.id === invitation.venueId && validatedPin ? validatedPin : conservaPin ? undefined : null

            // Sólo si la fila sigue como se leyó: lo de arriba se decidió con ese estado. Si el dueño la apagó, la prendió o
            // le cambió el PIN, el rol o el conjunto de permisos (al reactivar se borra) mientras tanto, no se pisa su cambio:
            // 409 y se vuelve a intentar con el estado nuevo.
            const escrita = await tx.staffVenue.updateMany({
              where: {
                id: existingAssignment.id,
                active: existingAssignment.active,
                deactivatedBySeatCap: existingAssignment.deactivatedBySeatCap,
                pin: existingAssignment.pin,
                role: existingAssignment.role,
                permissionSetId: existingAssignment.permissionSetId,
              },
              data: {
                role: effectiveRole,
                ...(pinNuevo !== undefined ? { pin: pinNuevo } : {}),
                active: true,
                // Ya no está suspendida por cupo: con la marca vieja, una baja manual posterior pasaba por
                // suspensión y la siguiente aceptación le revivía el PIN.
                deactivatedBySeatCap: false,
                startDate: new Date(),
                // 🔴 S6 (Codex ronda 3): el juego de permisos SUSTITUYE los del rol. Una asignación dada de
                // baja no conserva el suyo: reinvitar como mesero a un ex-admin no le devuelve `venues:manage`.
                ...(existingAssignment.active ? {} : { permissionSetId: null }),
              },
            })
            if (escrita.count === 0) {
              throw new AppError('Tu acceso a esta sucursal cambió mientras aceptabas la invitación. Vuelve a intentarlo.', 409)
            }
          } else {
            // Create new assignment
            await tx.staffVenue.create({
              data: {
                staffId: staff.id,
                venueId: v.id,
                role: invitation.role,
                pin: v.id === invitation.venueId ? validatedPin : null, // PIN only for primary venue
                active: true,
                startDate: new Date(),
                totalSales: 0,
                totalTips: 0,
                averageRating: 0,
                totalOrders: 0,
              },
            })
          }
        }
      }

      // Mark invitation as accepted — only while it is STILL pending. A revocation that landed after the read above
      // (the Free seat cap revokes invitations that no longer fit; admins revoke by hand) must win: abort the whole
      // accept instead of overwriting REVOKED with ACCEPTED (Codex, 28-sep, reproduced).
      const marked = await tx.invitation.updateMany({
        where: { id: invitation.id, status: InvitationStatus.PENDING },
        data: {
          status: InvitationStatus.ACCEPTED,
          acceptedAt: new Date(),
          acceptedById: staff.id,
        },
      })
      if (marked.count === 0) {
        throw new AppError('La invitación ya no está disponible. Pide que te la envíen de nuevo.', 409)
      }

      // Generate tokens for immediate login
      // We need a venue ID to generate access token, so we'll use the invitation venue or find user's first venue
      let venueId = invitation.venueId
      let role = invitation.role

      if (!venueId) {
        // If no specific venue, find user's first venue assignment
        const firstVenueAssignment = await tx.staffVenue.findFirst({
          where: { staffId: staff.id },
          include: { venue: true },
        })

        if (firstVenueAssignment) {
          venueId = firstVenueAssignment.venueId
          role = firstVenueAssignment.role
        }
      }

      // Derive orgId from venue (preferred) or primary organization (fallback)
      const orgId = venueId ? await getOrganizationIdFromVenue(venueId, tx) : await getPrimaryOrganizationId(staff.id, tx)

      const tokens = {
        accessToken: venueId ? generateAccessToken(staff.id, orgId, venueId, role) : null,
        refreshToken: generateRefreshToken(staff.id, orgId),
      }

      logger.info('Invitation accepted and user created', {
        staffId: staff.id,
        email: staff.email,
        organizationId: invitation.organizationId,
        venueId: invitation.venueId,
        role: invitation.role,
      })

      return {
        user: {
          id: staff.id,
          email: staff.email,
          firstName: staff.firstName,
          lastName: staff.lastName,
          organizationId: invitation.organizationId,
        },
        tokens,
        aceptada: { staffId: staff.id, venueId: invitation.venueId, role: invitation.role },
      }
    },
    {
      etiqueta: 'acceptInvitation',
      maxWait: 10000, // wait up to 10s to acquire a pooled connection before giving up
      timeout: 30000, // allow the multi-venue (inviteToAllVenues) fan-out to finish; default was 5s
    },
  ).catch(async (error: unknown) => {
    // Ya no está pendiente: ¿la aceptó esta misma persona? Va después de la transacción para que cuente también el envío que
    // esperó a que el primero terminara.
    const yaAceptada =
      error instanceof AppError && error.statusCode === 404
        ? await repetirLaQueYaAcepto(token, userData.password, opciones.sesionStaffId)
        : null
    if (yaAceptada) return { ...yaAceptada, aceptada: null }
    // Dos personas eligen el mismo PIN casi al mismo tiempo: las dos pasan la consulta de arriba y la base frena a
    // la segunda (@@unique([venueId, pin])). Se le contesta lo mismo que a la consulta, no un 500.
    if (esChoqueDePin(error)) throw new AppError('PIN no disponible. Por favor, elige otro diferente.', 409)
    throw error
  })

  if (aceptada?.venueId) {
    logAction({
      staffId: aceptada.staffId,
      venueId: aceptada.venueId,
      action: 'INVITATION_ACCEPTED',
      entity: 'Invitation',
      data: { role: aceptada.role },
    })
  }

  return result
}
