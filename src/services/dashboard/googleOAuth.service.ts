import { OAuth2Client } from 'google-auth-library'
import { issueGrant } from '@/services/auth/refreshGrant.service'
import { refreshGrantExpiry } from '@/services/mobile/auth.mobile.service'
import crypto from 'crypto'
import { AuthenticationError, ConflictError, ForbiddenError } from '../../errors/AppError'
import prisma from '../../utils/prismaClient'
import { withDeadlockRetry } from '../../utils/serializableRetry'
import { StaffRole, OrgRole, InvitationStatus, AuthMethod, Prisma } from '@prisma/client'
import { esCuentaProvisional } from '../cuentaProvisional'
import { acceptInvitation, exigirQueQuienInvitaSigaSiendoSuperadmin, retenerSucursales } from '../invitation.service'
import * as jwtService from '../../jwt.service'
import logger from '@/config/logger'
import { getPrimaryOrganizationId } from '../staffOrganization.service'
import { assertCanAddSeatsBulk, lockSeatCap } from '../access/seatCap.service'
import { logAction } from './activity-log.service'
import { ligarCuentaConGoogle } from '@/services/auth/google/ligarCuentaConGoogle'
import { createSession } from '@/services/auth/session.service'
import { createSupportPersonalLogin } from '@/services/support/personalLogin.service'
import { crearNegocioNuevo, resolverAtribucionDelAlta, type AtribucionDelAlta } from '../onboarding/nuevoNegocio'
import { avisarRegistroDirecto } from '../onboarding/avisoRegistroDirecto'

/**
 * El sobre que SÓLO manda la pantalla de alta (`/signup` → «Continuar con Google»). Es lo que
 * distingue «quiero crear mi negocio» de «quiero entrar»: sin él, un correo desconocido sigue
 * recibiendo el 403 de siempre.
 */
export type GoogleSignupIntent = AtribucionDelAlta & { ipAddress?: string | null }

// Validate Google OAuth configuration
if (!process.env.GOOGLE_CLIENT_ID || !process.env.GOOGLE_CLIENT_SECRET || !process.env.FRONTEND_URL) {
  logger.warn('Google OAuth not configured. Missing environment variables: GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, or FRONTEND_URL')
}

const client = new OAuth2Client(
  process.env.GOOGLE_CLIENT_ID,
  process.env.GOOGLE_CLIENT_SECRET,
  `${process.env.FRONTEND_URL}/auth/google/callback`,
)

interface GoogleUserInfo {
  id: string
  email: string
  name: string
  given_name?: string
  family_name?: string
  picture?: string
  email_verified: boolean
}

/**
 * Generate Google OAuth URL for authentication.
 *
 * `state` es el que el controlador guardó en la cookie de ESTE navegador: Google lo devuelve tal cual y
 * el callback sólo canjea el `code` si coinciden (login CSRF — ver `googleOAuth.controller.ts`).
 */
export function getGoogleAuthUrl(state: string): string {
  if (!process.env.GOOGLE_CLIENT_ID || !process.env.GOOGLE_CLIENT_SECRET || !process.env.FRONTEND_URL) {
    throw new AuthenticationError('Google OAuth is not configured on this server')
  }

  const scopes = ['https://www.googleapis.com/auth/userinfo.email', 'https://www.googleapis.com/auth/userinfo.profile']

  const authUrl = client.generateAuthUrl({
    access_type: 'offline',
    scope: scopes,
    include_granted_scopes: true,
    state,
  })

  return authUrl
}

/**
 * Verify Google OAuth token and get user info
 */
async function verifyGoogleToken(token: string): Promise<GoogleUserInfo> {
  // Sin audiencia, la librería no la revisa: un token de cualquier cliente (el del POS incluido) pasaría (hz:6bfcd3a1:D1).
  if (!process.env.GOOGLE_CLIENT_ID) throw new AuthenticationError('Failed to verify Google token')
  try {
    const ticket = await client.verifyIdToken({
      idToken: token,
      audience: process.env.GOOGLE_CLIENT_ID,
    })

    const payload = ticket.getPayload()
    if (!payload) {
      throw new AuthenticationError('Invalid Google token payload')
    }

    return {
      id: payload.sub,
      email: payload.email!,
      name: payload.name!,
      given_name: payload.given_name,
      family_name: payload.family_name,
      picture: payload.picture,
      email_verified: payload.email_verified || false,
    }
  } catch (error) {
    logger.error('Error verifying Google token', { error: error instanceof Error ? error.message : 'Unknown error' })
    throw new AuthenticationError('Failed to verify Google token')
  }
}

/**
 * Exchange Google authorization code for user info
 */
async function getGoogleUserFromCode(code: string): Promise<GoogleUserInfo> {
  try {
    const { tokens } = await client.getToken(code)

    if (!tokens.id_token) {
      throw new AuthenticationError('No ID token received from Google')
    }

    return await verifyGoogleToken(tokens.id_token)
  } catch (error) {
    logger.error('Error exchanging Google authorization code', { error: error instanceof Error ? error.message : 'Unknown error' })
    throw new AuthenticationError('Failed to exchange Google authorization code')
  }
}

/** Lo que el login necesita de la cuenta (organización primaria y sucursales activas). */
const STAFF_LOGIN_INCLUDE = {
  organizations: {
    where: { isPrimary: true, isActive: true },
    include: { organization: true },
    take: 1,
  },
  venues: {
    where: { active: true },
    include: {
      venue: {
        select: {
          id: true,
          name: true,
          slug: true,
          logo: true,
          status: true, // Single source of truth for venue state
          organizationId: true, // For deriving orgId in token generation
        },
      },
    },
  },
} satisfies Prisma.StaffInclude

/** La invitación que la persona abrió ya no está viva, o es de otro correo: no se acepta ninguna otra en su lugar. */
function invitacionElegidaYaNoValida() {
  return new ForbiddenError(
    'Esta invitación ya no es válida (la cancelaron, venció o es para otro correo). Pide a quien te invitó que te mande una nueva.',
    'INVITACION_NO_VALIDA',
  )
}

/**
 * Acepta con Google la ÚNICA invitación viva de una cuenta provisional y devuelve la cuenta releída (null si no hay
 * invitación viva: no toca nada y el login la rechaza como hoy).
 *
 * Se acepta AQUÍ, con el mismo `acceptInvitation` del formulario (cupo, sucursal, ACCEPTED y bitácora en UNA
 * transacción), y no después en la página: la invitación ya le dejó una membresía ACTIVA en la organización, así que
 * prender la cuenta sin aceptar le abriría la organización (incluso como dueño) antes de aceptar (Codex, 4-nov). Por la
 * misma razón, lo que Google no puede completar se rechaza sin prender nada, y la persona usa el formulario:
 * - la invitación pide PIN (un PIN no cabe en la vuelta de Google);
 * - hay más de una invitación viva (no sabemos cuál apretó; aceptar otra sería aceptar por ella).
 *
 * `acceptInvitation` vuelve a comprobar dentro de su transacción que la cuenta siga provisional (por eso no se le pasa
 * `sesionStaffId`): una baja que llegue a media entrada no se revive. Si otro clic ya aceptó, se entra con lo que dejó.
 *
 * `invitationToken`: la invitación que la persona ABRIÓ (/invite/:token). Con él sólo se acepta ESA; si ya no está viva
 * (la cancelaron o venció), se rechaza sin aceptar otra viva de su correo: aceptar la de otro negocio sería decidir por
 * ella (hz:77148fd2:D2). Sin él (login normal con Google), como siempre: su única invitación viva.
 */
async function aceptarInvitacionDeCuentaProvisional(staffId: string, email: string, invitationToken?: string) {
  const vivas = await prisma.invitation.findMany({
    where: {
      email: email.toLowerCase(),
      status: InvitationStatus.PENDING,
      expiresAt: { gt: new Date() },
      ...(invitationToken ? { token: invitationToken } : {}),
    },
    select: { token: true, requirePin: true },
    take: 2,
  })
  // Con su código, «otro clic ya aceptó» sólo vale si aceptó ESA misma invitación; una cuenta activada por otra (B) no
  // cuenta como «entró a la que abrió» (hz:77148fd2:D2, Codex r2 #3 y r3 #2).
  const exigirQueAceptoLaQueAbrio = async () => {
    if (!invitationToken) return
    const yaAceptada = await prisma.invitation.findFirst({
      where: { token: invitationToken, email: email.toLowerCase(), status: InvitationStatus.ACCEPTED, acceptedById: staffId },
      select: { id: true },
    })
    if (!yaAceptada) throw invitacionElegidaYaNoValida()
  }
  if (vivas.length === 0) {
    await exigirQueAceptoLaQueAbrio()
    // Sin invitación viva: o nunca la hubo, o otro clic simultáneo ya la aceptó (Codex r2). Se relee.
    const releida = await prisma.staff.findUnique({ where: { id: staffId }, include: STAFF_LOGIN_INCLUDE })
    if (releida?.active) return releida
    if (invitationToken) throw invitacionElegidaYaNoValida()
    return null
  }
  if (vivas.length > 1) {
    throw new ForbiddenError(
      'Tienes más de una invitación pendiente. Abre la que quieras desde su correo y acéptala llenando el formulario.',
      'INVITACION_ELIGE_EN_FORMULARIO',
    )
  }
  const [invitacion] = vivas
  if (invitacion.requirePin) {
    throw new ForbiddenError(
      'Esta invitación pide un PIN. Ábrela desde su correo y acéptala llenando el formulario.',
      'INVITACION_PIDE_PIN',
    )
  }
  try {
    await acceptInvitation(invitacion.token, {})
  } catch (error) {
    const releida = await prisma.staff.findUnique({ where: { id: staffId }, include: STAFF_LOGIN_INCLUDE })
    if (releida?.active) {
      await exigirQueAceptoLaQueAbrio()
      return releida // otro clic la aceptó primero
    }
    throw error
  }
  return prisma.staff.findUnique({ where: { id: staffId }, include: STAFF_LOGIN_INCLUDE })
}

/**
 * Login or register staff using Google OAuth
 */
export async function loginWithGoogle(
  codeOrToken: string,
  isCode: boolean = true,
  signup?: GoogleSignupIntent,
  purpose?: 'support-whatsapp',
  /** La invitación que la persona abrió en /invite/:token: si esta entrada acepta una, sólo puede ser ésa (hz:77148fd2:D2). */
  invitationToken?: string,
): Promise<{
  accessToken: string
  refreshToken: string
  staff: any
  isNewUser: boolean
  /**
   * true SÓLO si esta llamada creó un negocio (el alta desde /signup). `isNewUser` también es true
   * cuando la cuenta nace de una INVITACIÓN, y la pantalla no puede usarlo para contar una alta.
   */
  businessCreated?: boolean
  pendingInvitations?: {
    id: string
    token: string
    role: string
    venueName: string | null
    venueId: string | null
    organizationName: string
    organizationId: string
    expiresAt: string
  }[]
}> {
  const strongAuthAt = new Date()
  // Get user info from Google
  const googleUser = isCode ? await getGoogleUserFromCode(codeOrToken) : await verifyGoogleToken(codeOrToken)

  if (!googleUser.email_verified) {
    throw new AuthenticationError('Email not verified with Google')
  }

  // Check if staff exists
  let staff = await prisma.staff.findUnique({
    where: { email: googleUser.email.toLowerCase() },
    include: STAFF_LOGIN_INCLUDE,
  })

  let isNewUser = false
  let businessCreated = false

  // Audit context for an invitation this login auto-accepted. Written AFTER the transaction:
  // logAction is fire-and-forget and must never be able to roll back a signup.
  let acceptedInvitation: { invitationId: string; staffId: string; venueId: string; role: StaffRole; venueCount: number } | null = null

  // If staff doesn't exist, check if they were invited
  if (!staff) {
    // Look for an invitation for this email
    const invitation = await prisma.invitation.findFirst({
      where: {
        email: googleUser.email.toLowerCase(),
        status: 'PENDING',
        expiresAt: {
          gt: new Date(),
        },
        ...(invitationToken ? { token: invitationToken } : {}),
      },
      include: {
        venue: {
          select: {
            id: true,
            name: true,
            slug: true,
            logo: true,
            status: true,
            organizationId: true,
            organization: true,
          },
        },
      },
    })

    // Abrió UNA invitación y ya no está viva: ni otra invitación de su correo ni un negocio nuevo en su lugar.
    if (!invitation && invitationToken) throw invitacionElegidaYaNoValida()

    if (!invitation && signup) {
      // 🔴 ALTA DE NEGOCIO NUEVO con Google. La MISMA función que el alta por correo: organización +
      // dueño + progreso con la campaña del anuncio, los UTM y el consentimiento. Sin esto, quien
      // llegaba de un anuncio y elegía Google se quedaba sin la oferta y pagaba precio de lista.
      const { ipAddress, ...atribucionPedida } = signup
      const atribucion = await resolverAtribucionDelAlta(atribucionPedida)
      const creado = await prisma.$transaction(tx =>
        crearNegocioNuevo(tx, {
          email: googleUser.email.toLowerCase(),
          hashedPassword: null,
          firstName: googleUser.given_name || googleUser.name.split(' ')[0] || '',
          lastName: googleUser.family_name || googleUser.name.split(' ').slice(1).join(' ') || '',
          organizationName: '',
          emailVerified: true, // Google ya lo verificó: no hace falta el código por correo
          photoUrl: googleUser.picture,
          googleId: googleUser.id,
          wizardVersion: 2,
          acquisitionSource: 'dashboard_signup_google',
          atribucion,
          ipAddress,
        }),
      )
      staff = await prisma.staff.findUniqueOrThrow({
        where: { id: creado.staff.id },
        include: {
          organizations: { where: { isPrimary: true, isActive: true }, include: { organization: true }, take: 1 },
          venues: {
            where: { active: true },
            include: { venue: { select: { id: true, name: true, slug: true, logo: true, status: true, organizationId: true } } },
          },
        },
      })
      void logAction({
        staffId: creado.staff.id,
        // En su COLUMNA: es la que usa la bitácora para filtrar por organización (el alta no tiene venue).
        organizationId: creado.organization.id,
        action: 'ACCOUNT_SIGNUP',
        entity: 'Staff',
        entityId: creado.staff.id,
        data: { method: 'google', organizationId: creado.organization.id, launchCampaignId: atribucion.campanaId },
      })
      logger.info('Google OAuth: negocio nuevo creado desde el alta', {
        staffId: creado.staff.id,
        organizationId: creado.organization.id,
        conCampana: !!atribucion.campanaId,
      })
      // Registro directo con Google (ya viene verificado): aviso al equipo y a HubSpot.
      void avisarRegistroDirecto(creado.staff.id, 'google')
      isNewUser = true
      businessCreated = true
    } else if (!invitation) {
      throw new ForbiddenError('No invitation found for this email. Please contact your administrator to get invited.')
    } else {
      if (!invitation.venue) {
        throw new ForbiddenError('Invitation is missing venue information. Please contact your administrator.')
      }

      // Validate invitation data consistency
      if (invitation.venue.organizationId !== invitation.organizationId) {
        throw new ForbiddenError('Invitation data inconsistency: venue organization mismatch. Please contact your administrator.')
      }

      const primaryVenueId = invitation.venueId || invitation.venue.id

      // 🔴 A PIN cannot be captured during an OAuth redirect. When the inviter required one we still
      // create the account (so the person can get in at all) but leave the invitation PENDING — the
      // `venues.length === 0` branch below returns it as a pending invitation and the frontend routes
      // them to /invite/:token, which collects the PIN. Auto-accepting here would silently drop the
      // PIN requirement and leave them unable to log into the TPV.
      const canAutoAccept = !invitation.requirePin

      // Parity with invitation.service.ts: an OWNER invitation carrying `inviteToAllVenues` grants
      // EVERY venue in the org, not just the invitation's own venue.
      const permissions = invitation.permissions as { inviteToAllVenues?: boolean } | null
      const aTodasLasSucursales = canAutoAccept && permissions?.inviteToAllVenues === true

      // Parity with invitation.service.ts: an OWNER invitation must become an OWNER at the
      // ORGANIZATION level too. Hardcoding MEMBER here left every Google-signup owner unable to
      // administer their own org.
      const orgRole = invitation.role === StaffRole.OWNER ? OrgRole.OWNER : OrgRole.MEMBER

      // One transaction: a half-applied signup leaves an orphan Staff row that owns the (globally
      // unique) email but has no org and no venue — the person can then never be invited again.
      // Un bloqueo mutuo (40P01) la repite completa, como `acceptInvitation` (hz:be88a847:D1): el cuerpo sólo toca la base.
      const { createdStaffId, venueCount } = await withDeadlockRetry(
        async tx => {
          // Free-tier seat cap: every venue here gets a BRAND-NEW seat. Cap usage counts pending invitations and this
          // very invite is still PENDING, so exclude it for its own venue (off-by-one). Counted under the venue's
          // seat-cap lock shared with restoring seats and creating invitations (final review #8), taken after this
          // invitation's row — the same order as invitation.service and the restore, so they never deadlock.
          // Este camino no pasa por acceptInvitation: la misma revisión de la invitación SUPERADMIN vieja (hz:4f44541a:D1).
          if (canAutoAccept) await exigirQueQuienInvitaSigaSiendoSuperadmin(tx, invitation)
          // Se leyó viva antes de la transacción: bajo su candado tiene que SEGUIR viva y vigente, también con PIN (que crea
          // la cuenta y su membresía sin aceptarla). Si la cancelaron o venció en medio, no se entra (hz:77148fd2:D2, Codex r2 #4).
          // Y con la MISMA sucursal, todavía en la organización que invitó: pudieron borrar el negocio o pasarlo a otra
          // (hz:be88a847:D1, Codex r1 #2 y r3 #1). KEY SHARE es el candado que de todos modos toma la llave foránea de la ficha:
          // tomado aquí, el traslado espera a que termine la aceptación y ve a la persona nueva.
          const [viva] = await tx.$queryRaw<{ organizationId: string }[]>`
          SELECT i."organizationId" FROM "Invitation" i
          JOIN "Venue" v ON v."id" = i."venueId" AND v."organizationId" = i."organizationId"
          WHERE i."id" = ${invitation.id} AND i."status" = 'PENDING' AND i."expiresAt" > NOW() AND i."venueId" = ${primaryVenueId}
          FOR UPDATE OF i FOR KEY SHARE OF v`
          if (!viva) {
            throw new ConflictError('La invitación ya no está disponible. Pide que te la envíen de nuevo.', 'INVITATION_NOT_PENDING')
          }
          // La organización de la fila YA bloqueada, no la leída antes: el traslado se lleva la invitación con el negocio (hz:f5c19a81:D1).
          const { organizationId } = viva
          // Las sucursales se leen en cada intento: una lista de antes del cruce puede traer una que ya borraron.
          const venueIdsToAssign = aTodasLasSucursales
            ? (await retenerSucursales(tx, { organizationId, venueId: primaryVenueId, aTodas: true })).map(v => v.id)
            : [primaryVenueId]
          if (canAutoAccept) {
            await lockSeatCap(tx, venueIdsToAssign)
            await assertCanAddSeatsBulk(venueIdsToAssign, { primaryVenueId, excludeInvitationId: invitation.id, db: tx })
          }
          const created = await tx.staff.create({
            data: {
              email: googleUser.email.toLowerCase(),
              firstName: googleUser.given_name || googleUser.name.split(' ')[0] || 'Unknown',
              lastName: googleUser.family_name || googleUser.name.split(' ').slice(1).join(' ') || '',
              photoUrl: googleUser.picture,
              emailVerified: true,
              googleId: googleUser.id,
              active: true,
              lastLoginAt: new Date(),
            },
            select: { id: true },
          })

          await tx.staffOrganization.create({
            data: {
              staffId: created.id,
              organizationId,
              role: orgRole,
              isPrimary: true,
              isActive: true,
              joinedById: invitation.invitedById,
            },
          })

          if (canAutoAccept) {
            await tx.staffVenue.createMany({
              data: venueIdsToAssign.map(venueId => ({
                staffId: created.id,
                venueId,
                role: invitation.role,
                active: true,
              })),
            })

            // Only while it is STILL pending: this path read the invitation before the transaction, so a revocation in
            // between (Free seat cap, or an admin) must win instead of being overwritten (Codex, 28-sep).
            const marked = await tx.invitation.updateMany({
              where: { id: invitation.id, status: InvitationStatus.PENDING },
              data: {
                status: InvitationStatus.ACCEPTED,
                acceptedAt: new Date(),
                acceptedById: created.id,
              },
            })
            if (marked.count === 0) {
              throw new ConflictError('La invitación ya no está disponible. Pide que te la envíen de nuevo.', 'INVITATION_NOT_PENDING')
            }
          }

          return { createdStaffId: created.id, venueCount: venueIdsToAssign.length }
        },
        { etiqueta: 'loginWithGoogle' },
      )

      if (canAutoAccept) {
        acceptedInvitation = {
          invitationId: invitation.id,
          staffId: createdStaffId,
          venueId: primaryVenueId,
          role: invitation.role,
          venueCount,
        }
      }

      // Refetch in the exact shape the rest of this function expects. The previous code hand-built
      // `organizations`/`venues` (cast through `as any`) to save a query; that stopped being safe
      // once one accept can grant N venues (inviteToAllVenues) or zero (requirePin).
      staff = await prisma.staff.findUniqueOrThrow({
        where: { id: createdStaffId },
        include: {
          organizations: {
            where: { isPrimary: true, isActive: true },
            include: { organization: true },
            take: 1,
          },
          venues: {
            where: { active: true },
            include: {
              venue: {
                select: {
                  id: true,
                  name: true,
                  slug: true,
                  logo: true,
                  status: true,
                  organizationId: true,
                },
              },
            },
          },
        },
      })

      logger.info('Google OAuth: staff created from invitation', {
        staffId: createdStaffId,
        email: googleUser.email.toLowerCase(),
        invitationId: invitation.id,
        autoAccepted: canAutoAccept,
        venueCount: canAutoAccept ? venueCount : 0,
      })

      isNewUser = true
    }
  } else {
    // 🔴 La cuenta PROVISIONAL que dejó la propia invitación (apagada, sin contraseña, sin Google y nunca
    // usada) no es una baja: es la persona invitada terminando su alta. Sin esto, todo invitado que elegía
    // Google chocaba con «Account is inactive» (Rafa, 4-nov-2026). Se acepta su invitación aquí, como la
    // cuenta nueva de Google (`isNewUser`: la página no debe volver a /invite/:token). Una baja no es
    // provisional (ya se usó) y sigue rechazada abajo.
    if (esCuentaProvisional(staff)) {
      const aceptada = await aceptarInvitacionDeCuentaProvisional(staff.id, staff.email, invitationToken)
      if (aceptada) {
        staff = aceptada
        isNewUser = true
      }
    }

    // 🔴 Una cuenta desactivada se rechaza ANTES de tocar nada: antes se le ligaba Google y se
    // verificaba, y hasta después se revisaba `active`.
    if (!staff.active) {
      throw new AuthenticationError('Account is inactive')
    }

    // Una sola regla para ligar Google (la comparte el POS). Si otra entrada cambió la cuenta primero, no hay sesión.
    const { aplicada } = await ligarCuentaConGoogle(
      staff,
      { sub: googleUser.id, picture: googleUser.picture },
      staff.organizations[0]?.organizationId ?? null,
    )
    if (!aplicada) throw new ConflictError('Vuelve a intentarlo.', 'GOOGLE_ACCOUNT_CHANGED')
  }

  if (!staff || !staff.active) {
    throw new AuthenticationError('Account is inactive')
  }

  // Audit the accept — the owner audit screen reads ONLY ActivityLog, so an invitation accepted
  // through Google used to be invisible there while the password path was logged. Fire-and-forget,
  // outside the transaction, so an audit failure can never undo the signup.
  if (acceptedInvitation) {
    void logAction({
      staffId: acceptedInvitation.staffId,
      venueId: acceptedInvitation.venueId,
      action: 'INVITATION_ACCEPTED',
      entity: 'Invitation',
      entityId: acceptedInvitation.invitationId,
      data: { role: acceptedInvitation.role, via: 'GOOGLE_OAUTH', venueCount: acceptedInvitation.venueCount },
    })
  }

  // World-Class Pattern (Stripe/Shopify): Allow OWNER login without venues if onboarding incomplete
  // This prevents chicken-and-egg problem: User needs to login to complete onboarding, but onboarding creates first venue
  if (staff.venues.length === 0) {
    if (purpose === 'support-whatsapp' && !signup)
      return { ...(await createSupportPersonalLogin(staff, strongAuthAt)), isNewUser, businessCreated }
    // Check if user has OWNER role (primary owner created during signup)
    const organization = staff.organizations[0]?.organization
    const hasOwnerRole = organization ? staff.email === organization.email : false

    // If OWNER and onboarding not completed, allow login with placeholder venueId
    if (hasOwnerRole && organization && !organization.onboardingCompletedAt) {
      // Generate token with placeholder venueId for onboarding flow
      const orgId = await getPrimaryOrganizationId(staff.id)
      const accessToken = jwtService.generateAccessToken(staff.id, orgId, 'pending', StaffRole.OWNER)
      const refreshToken = jwtService.generateRefreshToken(staff.id, orgId)

      // Return with onboarding flag - same structure as normal login
      return {
        accessToken,
        refreshToken,
        staff: {
          id: staff.id,
          email: staff.email,
          firstName: staff.firstName,
          lastName: staff.lastName,
          organizationId: staff.organizations[0]?.organizationId ?? null,
          photoUrl: staff.photoUrl,
          role: StaffRole.OWNER, // CRITICAL: Include role so frontend can detect OWNER status for onboarding redirect
          venues: [], // Empty venues array (user needs to complete onboarding)
        },
        isNewUser,
        businessCreated,
      }
    }

    // Enterprise Pattern: Check for pending invitations before blocking
    // This allows users with no active venues but pending invitations to login
    // and be redirected to accept their invitations (same as email/password login)
    const pendingInvitations = await prisma.invitation.findMany({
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

    if (pendingInvitations.length > 0) {
      // User has pending invitations - allow login with limited access
      // Frontend will redirect to invitation acceptance flow
      const orgId = staff.organizations[0]?.organizationId ?? pendingInvitations[0].organization.id
      const accessToken = jwtService.generateAccessToken(staff.id, orgId, 'pending-invitation', StaffRole.VIEWER)
      const refreshToken = jwtService.generateRefreshToken(staff.id, orgId)

      logger.info('Google OAuth: User logged in with pending invitations (no active venues)', {
        staffId: staff.id,
        email: staff.email,
        pendingInvitationsCount: pendingInvitations.length,
      })

      return {
        accessToken,
        refreshToken,
        staff: {
          id: staff.id,
          email: staff.email,
          firstName: staff.firstName,
          lastName: staff.lastName,
          organizationId: orgId,
          photoUrl: staff.photoUrl,
          role: StaffRole.VIEWER,
          venues: [],
        },
        isNewUser,
        businessCreated,
        // Include pending invitations for frontend to handle
        pendingInvitations: pendingInvitations.map(inv => ({
          id: inv.id,
          token: inv.token,
          role: inv.role,
          venueName: inv.venue?.name ?? null,
          venueId: inv.venue?.id ?? null,
          organizationName: inv.organization.name,
          organizationId: inv.organization.id,
          expiresAt: inv.expiresAt.toISOString(),
        })),
      }
    }

    // Not OWNER, no pending invitations, no venue access → error
    throw new ForbiddenError('No venue access assigned', 'NO_VENUE_ACCESS')
  }

  // Use the first venue as default
  const selectedVenue = staff.venues[0]

  // Generate tokens (derive orgId from venue)
  const googleOrgId = selectedVenue.venue.organizationId

  // Parte A (sesiones revocables): igual que el login por contraseña — la Session nace
  // antes que los tokens y su id viaja como `sid`. Entrar con Google no puede ser la
  // puerta que se queda sin poder cancelarse.
  //
  // 🔴 `undefined` explícito en el 5º (rememberMe) para alcanzar el 6º (opts); y sin
  // `pos: true`, que es del POS y no del panel web.
  const session = await createSession({
    staffId: staff.id,
    venueId: selectedVenue.venueId,
    strongAuthAt,
    // ⚠️ [Auditoría 2026-08-30, P2 — DECLARADO, no arreglado] Entrar con Google NO es entrar con
    // contraseña, y `Session.authMethod` es justo el campo que alguien lee en una revisión de
    // seguridad. El enum `AuthMethod` sólo tiene PASSWORD/PIN/BIOMETRIC: corregirlo pide agregar
    // un valor al enum con su migración, y eso no entra en el mismo cambio que cierra huecos de
    // autenticación. Queda anotado aquí para que el siguiente no lo lea como intencional.
    authMethod: AuthMethod.PASSWORD,
  })

  const accessToken = jwtService.generateAccessToken(staff.id, googleOrgId, selectedVenue.venueId, selectedVenue.role, undefined, {
    sid: session.id,
  })

  const refreshToken = jwtService.generateRefreshToken(staff.id, googleOrgId, undefined, selectedVenue.venueId, { sid: session.id })

  // 🔴 [Auditoría 2026-08-30, P2] Sin este grant el refresh token queda HUÉRFANO: lleva `sid`,
  // así que `rotateGrant` lo trata como parte de una familia, no encuentra su fila y devuelve
  // REUTILIZADO — que no sólo rechaza el refresco, además REVOCA la sesión. Un token que se
  // suicida en su primer uso. Misma línea, mismo motivo, que en los dos logins móviles.
  await issueGrant(session.id, crypto.randomUUID(), refreshToken, refreshGrantExpiry())

  // Access log. `loginWithGoogleOneTap` delegates here, so this single row covers both SSO
  // paths. The method is recorded separately because in a security review signing in with a
  // password is not the same as signing in with a Google account.
  void logAction({
    staffId: staff.id,
    venueId: selectedVenue.venueId,
    action: 'STAFF_LOGIN',
    entity: 'Staff',
    entityId: staff.id,
    data: { source: 'dashboard', method: 'google', role: selectedVenue.role },
  })

  // Format response
  const sanitizedStaff = {
    id: staff.id,
    email: staff.email,
    firstName: staff.firstName,
    lastName: staff.lastName,
    organizationId: staff.organizations[0]?.organizationId ?? null,
    photoUrl: staff.photoUrl,
    venues: staff.venues.map(sv => ({
      id: sv.venue.id,
      name: sv.venue.name,
      slug: sv.venue.slug,
      logo: sv.venue.logo,
      role: sv.role,
      status: sv.venue.status, // Single source of truth
    })),
  }

  return {
    accessToken,
    refreshToken,
    staff: sanitizedStaff,
    isNewUser,
    businessCreated,
  }
}

/**
 * Check if an email has a pending invitation
 */
export async function checkInvitationStatus(email: string): Promise<{
  hasInvitation: boolean
  venue?: {
    id: string
    name: string
    slug: string
  }
  role?: StaffRole
}> {
  const invitation = await prisma.invitation.findFirst({
    where: {
      email: email.toLowerCase(),
      status: 'PENDING',
      expiresAt: {
        gt: new Date(),
      },
    },
    include: {
      venue: {
        select: {
          id: true,
          name: true,
          slug: true,
        },
      },
    },
  })

  if (invitation) {
    return {
      hasInvitation: true,
      venue: invitation.venue || undefined,
      role: invitation.role,
    }
  }

  return { hasInvitation: false }
}

/**
 * Login or register staff using Google One Tap JWT credential
 * This is specifically for Google One Tap Sign-In which provides a JWT token directly
 */
export async function loginWithGoogleOneTap(credential: string): Promise<{
  accessToken: string
  refreshToken: string
  staff: any
  isNewUser: boolean
  pendingInvitations?: {
    id: string
    token: string
    role: string
    venueName: string | null
    venueId: string | null
    organizationName: string
    organizationId: string
    expiresAt: string
  }[]
}> {
  // Verify the Google One Tap JWT credential
  const _googleUser = await verifyGoogleToken(credential)

  // Reuse the same logic as loginWithGoogle
  // The rest of the logic is the same - checking for existing staff, invitations, etc.
  return loginWithGoogle(credential, false)
}
