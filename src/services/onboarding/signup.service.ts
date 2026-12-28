/**
 * Signup Service
 *
 * Handles new user registration and organization creation.
 * This service creates a new staff member with OWNER role and their organization.
 */

import bcrypt from 'bcryptjs'
import crypto from 'crypto'
import prisma from '@/utils/prismaClient'
import { claimLaunchCampaign } from '../launchCampaigns/launchCampaignClaim.service'
import { findClaimableByCodeOrSlug } from '../launchCampaigns/launchCampaign.service'
import { crearNegocioNuevo, resolverAtribucionDelAlta } from './nuevoNegocio'
import { AuthenticationError, BadRequestError, GoneError } from '@/errors/AppError'
import * as jwtService from '@/jwt.service'
import { StaffRole, OrgRole, type Prisma } from '@prisma/client'
import emailService from '@/services/email.service'
import { getPrimaryOrganizationId } from '@/services/staffOrganization.service'
import { altaLandingConCodigo } from '@/config/altaLandingConCodigo'
import { motivoContrasenaInvalida } from '@/utils/contrasenaNueva'
import { logAction } from '@/services/dashboard/activity-log.service'
import logger from '@/config/logger'
import { firmarBoletoDeAlta, huellaDeContrasena, leerBoletoDeAlta } from './boletoDeAlta'
import { avisarRegistroDirecto } from './avisoRegistroDirecto'
import { motivoDeConcesionInvalidada } from '@/utils/passwordChangeGuard'

export interface SignupInput {
  hybridOfferSlug?: string
  ligaDelPlan?: string
  email: string
  password: string
  firstName?: string
  lastName?: string
  organizationName?: string
  wizardVersion?: number
  /** Lanzamiento con campañas ligeras (spec 2026-09-17 § 3.5). Los cuatro son ADITIVOS. */
  legalVersion?: string
  launchCampaignCode?: string
  utm?: Record<string, string>
  /** D12: host de la página anterior al registro (lo manda el panel). Mal formado ⇒ se descarta. */
  referrer?: string
  ipAddress?: string
}

export interface SignupResult {
  staff: {
    id: string
    email: string
    firstName: string
    lastName: string
    organizationId: string | null
    photoUrl: string | null
  }
  organization: {
    id: string
    name: string
  }
}

export interface LandingSignupInput {
  email: string
  firstName?: string
  lastName?: string
  organizationName?: string
  phone?: string
  /** De que landing vino (`landing_restaurantes`, `landing_retail`…). Queda en
   *  el ActivityLog del alta para poder partir el embudo por campana. */
  source?: string
  /** Parametros de campana que traia la URL de aterrizaje (`utm_source`,
   *  `utm_campaign`, `fbclid`, `gclid`…). Antes solo se pegaban en el correo
   *  interno, asi que "de que campana vino este lead" no se podia CONSULTAR:
   *  habia que abrir correos a mano. Guardarlos junto a `source` los vuelve
   *  parte del alta y hace comparable una campana contra otra. */
  utm?: Record<string, string>
  /** Campaña ligera reclamada (spec 2026-09-17 § 3.5). Mal formado ⇒ el alta sigue sin campaña. */
  launchCampaignCode?: string
  /** Cuándo llegó el formulario. Queda en la marca del alta: el CRM no revive con un formulario de ANTES de que el
   *  superadmin eliminara ese negocio, aunque el alta termine después (D7, Codex r3). */
  formAt?: Date
}

export interface LandingSignupResult {
  staff: { id: string; email: string }
  organizationId: string | null
  /** Token EN CLARO para el magic link. En la DB solo vive su hash SHA-256.
   *  null cuando la cuenta YA es de un cliente con contrasena: a ese no se le
   *  toca el token ni se le manda un magic link. */
  magicLinkToken: string | null
  alreadyExisted: boolean
  /** true = ya es cliente (tiene contrasena). Cambia el correo que se le manda
   *  y el aviso interno: no es un prospecto nuevo. */
  yaEsCliente: boolean
  /** Código de 6 dígitos EN CLARO, sólo para el correo de bienvenida (en la DB vive tal cual,
   *  igual que el del alta del dashboard). null con el interruptor `ALTA_LANDING_CON_CODIGO`
   *  apagado, si ya es cliente, o si la cuenta existente no es un prospecto de landing (Google,
   *  empleado sin contraseña): a esos NO se les manda código. */
  codigoVerificacion: string | null
}

export interface VerifyEmailResult {
  emailVerified: boolean
  accessToken: string
  refreshToken: string
}

// El interruptor vive en `config/altaLandingConCodigo` (módulo mínimo que también lee el límite de
// `/contact`); se vuelve a exportar aquí para que el servicio siga siendo su casa natural.
export { altaLandingConCodigo }

/**
 * Código de verificación de 6 dígitos, criptográficamente seguro, con 10 minutos de vigencia.
 * Lo usan el alta del dashboard, el reenvío y el alta desde la landing: un solo generador.
 * `randomInt` EXCLUYE el tope, por eso 1000000 (con 999999 el código 999999 nunca salía).
 */
export function nuevoCodigoDeVerificacion(): { codigo: string; expira: Date } {
  return {
    codigo: crypto.randomInt(100000, 1000000).toString(),
    expira: new Date(Date.now() + 10 * 60 * 1000),
  }
}

/**
 * ¿Esta cuenta es un prospecto de landing que aún no termina su alta? (UNA consulta, sin N+1.)
 *
 * Verdadero sólo si TODO se cumple: la cuenta está activa, no es de Google, es OWNER de su
 * organización primaria (activa) y esa organización NO ha terminado el onboarding. Con
 * `exigirSinContrasena` (por defecto) además no debe tener contraseña: quien ya la fijó es un
 * cliente. Quien ya terminó su alta o es un empleado sin contraseña NO es un prospecto, y por
 * eso no se le regala un código que le abriría la cuenta.
 */
export async function esProspectoDeLanding(staffId: string, opts: { exigirSinContrasena?: boolean } = {}): Promise<boolean> {
  const { exigirSinContrasena = true } = opts
  const prospecto = await prisma.staff.findFirst({
    where: {
      id: staffId,
      active: true,
      googleId: null,
      emailCodeLogin: false,
      ...(exigirSinContrasena ? { password: null } : {}),
      organizations: {
        some: { role: OrgRole.OWNER, isActive: true, isPrimary: true, organization: { onboardingCompletedAt: null } },
      },
    },
    select: { id: true },
  })
  return prospecto !== null
}

/** Tokens de sesión de un OWNER que aún no eligió sucursal (`'pending'`): fin de la verificación y canje del boleto. */
export async function tokensDeDuenoSinSucursal(staffId: string): Promise<{ accessToken: string; refreshToken: string }> {
  const orgId = await getPrimaryOrganizationId(staffId)
  return {
    accessToken: jwtService.generateAccessToken(staffId, orgId, 'pending', StaffRole.OWNER),
    refreshToken: jwtService.generateRefreshToken(staffId, orgId),
  }
}

/**
 * Creates a new user account with organization
 *
 * @param input - Signup data
 * @returns JWT tokens and user data
 */
export async function signupUser(input: SignupInput): Promise<SignupResult> {
  const { email, password, firstName = '', lastName = '', organizationName = '', wizardVersion } = input
  const { legalVersion, launchCampaignCode, hybridOfferSlug, ligaDelPlan, utm, referrer, ipAddress } = input

  // 1. Check if email already exists
  const existingStaff = await prisma.staff.findUnique({
    where: { email: email.toLowerCase() },
  })

  if (existingStaff) {
    throw new BadRequestError('Email already registered. Please login instead.')
  }

  // 2. Validate password strength
  if (password.length < 8) {
    throw new BadRequestError('Password must be at least 8 characters long')
  }

  // 3. Hash password
  const hashedPassword = await bcrypt.hash(password, 12)

  // 🔴 La campaña se resuelve FUERA de la transacción, igual que en el alta por la landing: es
  // una lectura de red que no puede alargar la transacción del alta. Si falla, el alta sigue.
  // 🔴 Una versión legal DESCONOCIDA se ignora en silencio: el asistente vuelve a pedir la
  // casilla. Guardarla dejaría un consentimiento firmado contra un texto que nadie puede
  // identificar, que es peor que no tenerlo.
  const atribucion = await resolverAtribucionDelAlta({ legalVersion, launchCampaignCode, hybridOfferSlug, ligaDelPlan, utm, referrer })

  // 4. Create organization and staff in a transaction — la MISMA función que el alta con Google.
  const result = await prisma.$transaction(tx =>
    crearNegocioNuevo(tx, {
      email,
      hashedPassword,
      firstName,
      lastName,
      organizationName,
      emailVerified: false,
      wizardVersion,
      acquisitionSource: 'dashboard_signup',
      atribucion,
      ipAddress,
    }),
  )

  // 5. Generate 6-digit cryptographically secure verification code (10 min) and send email
  const { codigo: verificationCode, expira: expirationTime } = nuevoCodigoDeVerificacion()

  // Update staff record with verification code
  await prisma.staff.update({
    where: { id: result.staff.id },
    data: {
      emailVerificationCode: verificationCode,
      emailVerificationExpires: expirationTime,
    },
  })

  // Send verification email
  await emailService.sendEmailVerification(result.staff.email, {
    firstName: result.staff.firstName || 'Usuario',
    verificationCode,
  })

  // 6. Return sanitized data (no tokens - user must verify email first)
  // FAANG Pattern (Approach B): Tokens are generated only after email verification
  return {
    staff: {
      id: result.staff.id,
      email: result.staff.email,
      firstName: result.staff.firstName,
      lastName: result.staff.lastName,
      organizationId: result.organization.id,
      photoUrl: result.staff.photoUrl,
    },
    organization: {
      id: result.organization.id,
      name: result.organization.name,
    },
  }
}

/**
 * Verifies user email with 6-digit PIN code and generates auth tokens
 * FAANG Pattern (Approach B): Tokens generated only after email verification
 *
 * @param email - User's email address
 * @param verificationCode - 6-digit PIN code
 * @returns Verification result with auth tokens for auto-login
 */
export async function verifyEmailCode(email: string, verificationCode: string): Promise<VerifyEmailResult> {
  // 1. Find staff by email
  const staff = await prisma.staff.findUnique({
    where: { email: email.toLowerCase() },
  })

  if (!staff) {
    throw new BadRequestError('Invalid email or verification code')
  }

  // DEV BYPASS: Accept '000000' code in development mode
  const isDev = process.env.NODE_ENV === 'development'
  const isBypassCode = verificationCode === '000000'

  if (isDev && isBypassCode && !staff.emailVerified) {
    // Auto-verify in dev mode with bypass code
    await prisma.staff.update({
      where: { id: staff.id },
      data: {
        emailVerified: true,
        emailVerificationCode: null,
        emailVerificationExpires: null,
      },
    })

    // Generate JWT tokens for auto-login
    const { accessToken, refreshToken } = await tokensDeDuenoSinSucursal(staff.id)

    return {
      emailVerified: true,
      accessToken,
      refreshToken,
    }
  }

  // 2. Ya verificada: se RECHAZA. Nunca se emiten tokens por este camino.
  //
  // P1 (2026-09-19) — BYPASS DE AUTENTICACION. Este bloque devolvia accessToken + refreshToken
  // de OWNER ANTES de los pasos 3/4/5 (existe codigo, no expirado, coincide), asi que el codigo
  // recibido NO SE COMPARABA NUNCA. La ruta `POST /onboarding/verify-email` es publica y el
  // controlador fija los dos tokens como cookies httpOnly (24 h / 7 dias): bastaba CONOCER EL
  // CORREO de una cuenta ya verificada —el estado normal de toda cuenta real— para obtener
  // credenciales suyas. Y como los tokens nacen sin `sid`, `authenticateTokenMiddleware` los
  // acepta sin consultar sesion mientras `faseDelRolloutLegacy() < 4`.
  //
  // Estaba comentado «generate tokens for auto-login» y su prueba lo bendecia como «allow
  // re-auth». Re-autenticar es lo que hace el LOGIN, con contraseña; esta ruta solo existe para
  // ESTRENAR la verificacion. Su hermano `resendVerificationCode` (abajo) ya rechazaba el correo
  // ya verificado: la asimetria entre los dos era el defecto.
  //
  // El mensaje DICE que hay que iniciar sesion — quien refresca la pantalla de verificacion no
  // se queda parado sin saber que hacer.
  if (staff.emailVerified) {
    throw new BadRequestError('Email is already verified. Please log in.')
  }

  // 3. Check if verification code exists
  if (!staff.emailVerificationCode || !staff.emailVerificationExpires) {
    throw new BadRequestError('No verification code found. Please request a new one.')
  }

  // 4. Check if code has expired
  if (new Date() > staff.emailVerificationExpires) {
    throw new BadRequestError('Verification code has expired. Please request a new one.')
  }

  // 5. Check if code matches
  if (staff.emailVerificationCode !== verificationCode) {
    throw new BadRequestError('Invalid verification code')
  }

  // 6. Mark email as verified and clear verification fields
  // Condicionada a que siga SIN verificar: dos verificaciones simultáneas con el mismo código pasan las dos la lectura
  // de arriba, y sólo la que de verdad lo marcó avisa al equipo (Codex r1, 27-oct). La respuesta no cambia.
  const marcada = await prisma.staff.updateMany({
    where: { id: staff.id, emailVerified: false },
    data: {
      emailVerified: true,
      emailVerificationCode: null,
      emailVerificationExpires: null,
    },
  })

  // Registro directo verificado: aviso al equipo y a HubSpot. Si la cuenta nació en la landing, el helper no avisa.
  if (marcada.count === 1) void avisarRegistroDirecto(staff.id, 'correo')

  // 7. Generate JWT tokens for auto-login
  const orgId = await getPrimaryOrganizationId(staff.id)
  const accessToken = jwtService.generateAccessToken(
    staff.id,
    orgId,
    'pending', // Temporary placeholder until venue is created
    StaffRole.OWNER,
  )
  const refreshToken = jwtService.generateRefreshToken(staff.id, orgId)

  return {
    emailVerified: true,
    accessToken,
    refreshToken,
  }
}

/**
 * Resends verification code to user's email
 *
 * @param email - User's email address
 * @returns Success result
 */
export async function resendVerificationCode(email: string): Promise<{ success: boolean; message: string }> {
  // 1. Find staff by email
  const staff = await prisma.staff.findUnique({
    where: { email: email.toLowerCase() },
  })

  if (!staff) {
    throw new BadRequestError('Email not found. Please sign up first.')
  }

  // 2. Check if already verified
  if (staff.emailVerified) {
    throw new BadRequestError('Email is already verified')
  }

  // 3. Generate new 6-digit cryptographically secure verification code (10 min)
  const { codigo: verificationCode, expira: expirationTime } = nuevoCodigoDeVerificacion()

  // 5. Update staff record with new verification code
  await prisma.staff.update({
    where: { id: staff.id },
    data: {
      emailVerificationCode: verificationCode,
      emailVerificationExpires: expirationTime,
    },
  })

  // 6. Send verification email
  await emailService.sendEmailVerification(staff.email, {
    firstName: staff.firstName,
    verificationCode,
  })

  return {
    success: true,
    message: 'Verification code sent successfully',
  }
}

/**
 * Checks if an email exists and is verified (public endpoint for UI)
 *
 * @param email - User's email address
 * @returns Email status
 */
export async function checkEmailVerificationStatus(email: string): Promise<{ emailExists: boolean; emailVerified: boolean }> {
  // Find staff by email
  const staff = await prisma.staff.findUnique({
    where: { email: email.toLowerCase() },
    select: {
      emailVerified: true,
    },
  })

  if (!staff) {
    return {
      emailExists: false,
      emailVerified: false,
    }
  }

  return {
    emailExists: true,
    emailVerified: staff.emailVerified,
  }
}

/**
 * Alta desde una landing publica (avoqado.io/restaurants y hermanas).
 *
 * Difiere de `signupUser` en UNA cosa: aqui NO se pide contrasena, porque el
 * formulario vive en una landing de trafico pagado y cada campo extra cuesta
 * conversion (decision de la junta del 17-ago-2026).
 *
 * El usuario la define despues, con el magic link del correo de bienvenida.
 * Ese link es el flujo de reset de contrasena que YA existe — mismo token
 * hasheado, misma caducidad, mismo un-solo-uso, misma pantalla del dashboard.
 * No se invento un mecanismo nuevo ni se toco `signupUser`: quien entra por
 * dashboard.avoqado.io/signup sigue exactamente el mismo camino de siempre.
 *
 * Por que la cuenta nace con `emailVerified: true` y `password: null`:
 *   - `password: null` la deja inaccesible por login normal — la unica puerta
 *     es el magic link, que solo llega al correo que el usuario escribio.
 *   - El login exige `emailVerified` (auth.service.ts:294); dejarla en false
 *     dejaria al usuario fuera aun despues de fijar su contrasena.
 *   - La cuenta nace vacia (sin venue ni datos), asi que no hay nada que
 *     proteger todavia mas alla del acceso mismo.
 *
 * Con `ALTA_LANDING_CON_CODIGO=true` (ver `altaLandingConCodigo`) la cuenta nace en cambio SIN
 * verificar y con un código de 6 dígitos (10 min) que viaja en el correo de bienvenida: quien lo
 * escribe demuestra que el correo es suyo y es lo que la verifica (los endpoints que lo canjean
 * son de otras tareas). Una cuenta EXISTENTE sólo recibe código si `esProspectoDeLanding`; su
 * `emailVerified` no se toca. Apagado, todo lo de arriba queda byte por byte como siempre.
 */
export async function signupFromLanding(input: LandingSignupInput): Promise<LandingSignupResult> {
  const { email, firstName = '', lastName = '', organizationName = '', phone, source, utm, launchCampaignCode, formAt } = input
  const normalizedEmail = email.toLowerCase().trim()
  const conCodigo = altaLandingConCodigo()

  // 1. Cuenta existente: hay DOS casos y tratarlos igual hace dano.
  const existing = await prisma.staff.findUnique({ where: { email: normalizedEmail } })

  if (existing && (existing.password !== null || existing.emailCodeLogin)) {
    // YA ES CLIENTE (tiene contrasena, su negocio opera). Aqui NO se le toca el
    // resetToken: sobrescribirlo invalidaria una recuperacion de contrasena
    // legitima en curso, y dejaria que cualquiera dispare correos a cualquier
    // cuenta con solo escribir ese correo en la landing. Tampoco se le manda el
    // correo de bienvenida: lleva meses siendo cliente, decirle "ya quedo tu
    // registro" es absurdo. El controller usa `yaEsCliente` para mandarle otro
    // mensaje y para avisar a ventas que NO es un prospecto nuevo.
    return {
      staff: { id: existing.id, email: existing.email },
      organizationId: await getPrimaryOrganizationId(existing.id),
      magicLinkToken: null,
      alreadyExisted: true,
      yaEsCliente: true,
      codigoVerificacion: null,
    }
  }

  const { resetToken, hashedToken, expiryTime } = buildMagicLinkToken()

  if (existing) {
    // Alta previa por landing que nunca se completo (sin contrasena). Aqui SI se
    // renueva el link: es un recordatorio util, no una intromision.
    //
    // 🔴 El código es otra cosa: abre la cuenta. Sólo se le da a un PROSPECTO de landing; una
    // cuenta de Google o un empleado sin contraseña (que también tienen `password: null`) siguen
    // como hoy, sin código. Con el interruptor apagado ni se pregunta.
    const codigo = conCodigo && (await esProspectoDeLanding(existing.id)) ? nuevoCodigoDeVerificacion() : null
    const data = {
      resetToken: hashedToken,
      resetTokenExpiry: expiryTime,
      resetTokenUsedAt: null,
      // `emailVerified` no se toca: ya verificada sigue verificada.
      ...(codigo ? { emailVerificationCode: codigo.codigo, emailVerificationExpires: codigo.expira } : {}),
    }
    // El correo va SIEMPRE en el `where` (como en `reenviarCodigoDeLanding`): si la cuenta cambió de correo a media
    // escritura, 0 filas y no sale ningún enlace ni código al buzón anterior (Codex r4/r5).
    const { count } = await prisma.staff.updateMany({ where: { id: existing.id, email: existing.email }, data })
    if (count === 0) throw new BadRequestError('No pudimos registrar tus datos. Intenta de nuevo.', 'CUENTA_CAMBIO')
    const orgPrevia = await getPrimaryOrganizationId(existing.id)
    // Alta previa sin terminar: vuelve por un anuncio, así que su campaña se ACTUALIZA (último
    // toque). La rama «ya es cliente» de arriba, en cambio, ignora el código a propósito.
    if (orgPrevia) await claimLaunchCampaign(orgPrevia, launchCampaignCode, source || 'landing_contacto', utm, existing.id)
    return {
      staff: { id: existing.id, email: existing.email },
      organizationId: orgPrevia,
      magicLinkToken: resetToken,
      alreadyExisted: true,
      yaEsCliente: false,
      codigoVerificacion: codigo?.codigo ?? null,
    }
  }

  // 2. Crear organizacion + staff OWNER + progreso, igual que el signup normal.
  //
  // 🔴 La campaña se resuelve ANTES de abrir la transacción: es una lectura que puede tardar y
  // meterla dentro alargaría la transacción del alta por un dato de marketing. Si no se puede
  // resolver, el alta sigue sin campaña — nunca al revés.
  const campanaReclamada = launchCampaignCode ? await findClaimableByCodeOrSlug(launchCampaignCode).catch(() => null) : null
  const utmParaProgreso = utm && Object.keys(utm).length > 0 ? utm : undefined
  // Interruptor prendido: la cuenta nace SIN verificar y con código (10 min). Apagado: como siempre.
  const codigoNuevo = conCodigo ? nuevoCodigoDeVerificacion() : null

  const result = await prisma.$transaction(async tx => {
    const organization = await tx.organization.create({
      data: {
        name: organizationName || 'Nuevo Negocio',
        email: normalizedEmail,
        phone: phone || '',
      },
    })

    const staff = await tx.staff.create({
      data: {
        email: normalizedEmail,
        password: null, // sin contrasena: se fija al canjear el magic link
        firstName,
        lastName,
        phone: phone || null,
        active: true,
        emailVerified: codigoNuevo === null, // true como siempre; false si nace con código (ver nota del encabezado)
        ...(codigoNuevo ? { emailVerificationCode: codigoNuevo.codigo, emailVerificationExpires: codigoNuevo.expira } : {}),
        resetToken: hashedToken,
        resetTokenExpiry: expiryTime,
        resetTokenUsedAt: null,
      },
    })

    await tx.staffOrganization.create({
      data: {
        staffId: staff.id,
        organizationId: organization.id,
        role: OrgRole.OWNER,
        isPrimary: true,
        isActive: true,
      },
    })

    // wizardVersion 2 = el wizard vigente (/setup). Sin esto cae al legacy.
    // La campaña y los UTMs se escriben en la MISMA transacción que el alta: si el progreso
    // existe, su atribución existe. Dos escrituras dejarían altas sin atribuir cuando la segunda
    // falla, que es justo la mitad del embudo que se quiere medir.
    await tx.onboardingProgress.create({
      data: {
        organizationId: organization.id,
        currentStep: 0,
        completedSteps: [],
        wizardVersion: 2,
        acquisitionSource: source || 'landing_contacto',
        ...(utmParaProgreso ? { acquisitionUtm: utmParaProgreso } : {}),
        ...(campanaReclamada ? { launchCampaignId: campanaReclamada.id, launchCampaignClaimedAt: new Date() } : {}),
      },
    })

    // 🔴 Marca PERMANENTE de que esta cuenta nacio en una landing.
    //
    // No se puede usar `password IS NULL` para eso, que fue el primer intento:
    // esa condicion se deja de cumplir justo cuando la persona fija su
    // contrasena — o sea, en la conversion que queremos medir. El embudo
    // terminaba contando solo a los que NO convirtieron.
    //
    // `source` ademas separa el embudo por landing (restaurantes vs retail vs
    // servicios), que es lo que hace comparable una campana contra otra.
    // `utm` solo se escribe cuando la URL de aterrizaje traia algo: un `{}` en
    // cada alta organica no dice nada y ensucia la consulta del embudo.
    const utmLimpio = utm && Object.keys(utm).length > 0 ? utm : undefined
    await tx.activityLog.create({
      data: {
        staffId: staff.id,
        action: 'LANDING_SIGNUP_CREATED',
        entity: 'Staff',
        entityId: staff.id,
        data: {
          source: source || 'landing',
          organizationId: organization.id,
          ...(utmLimpio ? { utm: utmLimpio } : {}),
          ...(campanaReclamada ? { launchCampaignCode: campanaReclamada.code } : {}),
          ...(formAt ? { formAt: formAt.toISOString() } : {}),
        },
      },
    })

    return { organization, staff }
  })

  return {
    staff: { id: result.staff.id, email: result.staff.email },
    organizationId: result.organization.id,
    magicLinkToken: resetToken,
    alreadyExisted: false,
    yaEsCliente: false,
    codigoVerificacion: codigoNuevo?.codigo ?? null,
  }
}

/** Mismo esquema que el reset de contrasena: 32 bytes, hash SHA-256, 1 hora. */
function buildMagicLinkToken() {
  const resetToken = crypto.randomBytes(32).toString('hex')
  const hashedToken = crypto.createHash('sha256').update(resetToken).digest('hex')
  const expiryTime = new Date()
  expiryTime.setHours(expiryTime.getHours() + 24) // 24h: el correo de una landing se abre mas tarde que un reset pedido a proposito
  return { resetToken, hashedToken, expiryTime }
}

const CODIGO_INVALIDO = 'Ese código no es correcto. Revisa el correo más reciente.'

/** Compara dos códigos en tiempo constante (sin revelar cuántos dígitos coinciden). */
function codigosIguales(a: string, b: string): boolean {
  const x = Buffer.from(a)
  const y = Buffer.from(b)
  return x.length === y.length && crypto.timingSafeEqual(x, y)
}

/**
 * Alta con código: verifica el código de 6 dígitos Y fija la contraseña en UNA escritura condicionada.
 *
 * El `where` del `updateMany` repite todo lo que se comprobó (incluido el CORREO y el código): si algo
 * cambió mientras corría bcrypt —un cambio de correo, un doble clic, otro código— afecta 0 filas y
 * responde `CODIGO_INVALIDO`. Devuelve la URL del DASHBOARD con un boleto de 5 min que se canjea por sesión.
 */
export async function verificarCodigoDeLanding(input: { email: string; codigo: string; password: string }): Promise<{ entrarUrl: string }> {
  const correo = input.email.trim().toLowerCase()
  const staff = await prisma.staff.findUnique({
    where: { email: correo },
    select: { id: true, active: true, password: true, googleId: true, emailVerificationCode: true, emailVerificationExpires: true },
  })
  // Sin cuenta no se dice nada de más: es lo mismo que un código equivocado.
  if (!staff) throw new BadRequestError(CODIGO_INVALIDO, 'CODIGO_INVALIDO')
  if (staff.password !== null || staff.googleId !== null || !staff.active || !(await esProspectoDeLanding(staff.id))) {
    throw new BadRequestError('Ya tienes cuenta con ese correo: entra en dashboard.avoqado.io', 'CUENTA_YA_ACTIVA')
  }
  const motivo = motivoContrasenaInvalida(input.password)
  if (motivo) throw new BadRequestError(motivo, 'CONTRASENA_INVALIDA')

  if (!staff.emailVerificationCode || !staff.emailVerificationExpires || !codigosIguales(staff.emailVerificationCode, input.codigo)) {
    throw new BadRequestError(CODIGO_INVALIDO, 'CODIGO_INVALIDO')
  }
  const ahora = new Date()
  if (staff.emailVerificationExpires <= ahora) {
    throw new BadRequestError('El código venció. Pide uno nuevo con "Reenviar código".', 'CODIGO_VENCIDO')
  }

  const hash = await bcrypt.hash(input.password, 10)
  const { count } = await prisma.staff.updateMany({
    where: {
      id: staff.id,
      email: correo,
      password: null,
      googleId: null,
      active: true,
      emailVerificationCode: input.codigo,
      emailVerificationExpires: { gt: ahora },
    },
    data: {
      password: hash,
      emailVerified: true,
      emailVerificationCode: null,
      emailVerificationExpires: null,
      // El link del correo de bienvenida ya no sirve: la contraseña quedó fijada por aquí.
      resetToken: null,
      resetTokenExpiry: null,
    },
  })
  if (count === 0) throw new BadRequestError(CODIGO_INVALIDO, 'CODIGO_INVALIDO')

  await logAction({
    staffId: staff.id,
    organizationId: await getPrimaryOrganizationId(staff.id),
    action: 'LANDING_EMAIL_VERIFIED_BY_CODE',
    entity: 'Staff',
    entityId: staff.id,
  })
  const frontend = process.env.FRONTEND_URL || 'https://dashboard.avoqado.io'
  return { entrarUrl: `${frontend}/auth/entrar#boleto=${firmarBoletoDeAlta(staff.id, correo)}` }
}

const BOLETO_USADO = 'Este enlace ya se usó o venció. Inicia sesión con tu correo y tu contraseña.'

/**
 * Canjea el boleto de 5 min (T4) por una sesión de OWNER. UN solo uso: la escritura condicionada sobre
 * `lastLoginAt` (anterior a la emisión del boleto) deja pasar sólo al primero. Cualquier falla —boleto alterado o
 * vencido, cuenta desactivada, contraseña restablecida o sesiones cerradas después de la emisión, segundo
 * canje— sale igual (410 `BOLETO_USADO`): no se le dan pistas a quien lo altere.
 */
export async function canjearBoletoDeAlta(boleto: string, ipAddress?: string): Promise<{ accessToken: string; refreshToken: string }> {
  const usado = () => new GoneError(BOLETO_USADO, 'BOLETO_USADO')
  let leido: ReturnType<typeof leerBoletoDeAlta>
  try {
    leido = leerBoletoDeAlta(boleto)
  } catch (e) {
    if (e instanceof AuthenticationError) throw usado()
    throw e
  }
  const { staffId, email, emitidoMs, autorizacion } = leido
  const emitido = new Date(emitidoMs)
  // 🔴 D10 (Codex r3/r4): el boleto de «Crear contraseña y entrar» sólo vale con la cuenta EXACTAMENTE como la dejó el cambio
  // que lo autorizó: esa hora, ESA contraseña (por su huella) y ninguna revocación en ese momento o después. Cualquier cambio
  // de contraseña (aunque caiga en el mismo milisegundo), «cerrar todas las sesiones» o una baja lo invalidan.
  let atadoAlCambio: Prisma.StaffWhereInput[] = []
  if (autorizacion) {
    const cambio = new Date(autorizacion.cambioMs)
    const actual = await prisma.staff.findUnique({ where: { id: staffId }, select: { password: true } })
    if (!actual?.password || huellaDeContrasena(actual.password) !== autorizacion.huella) throw usado()
    atadoAlCambio = [
      { lastPasswordReset: cambio },
      { password: actual.password },
      { OR: [{ sessionsRevokedAt: null }, { sessionsRevokedAt: { lt: cambio } }] },
    ]
  }

  if (!(await esProspectoDeLanding(staffId, { exigirSinContrasena: false }))) throw usado()
  if ((await motivoDeConcesionInvalidada(staffId, emitido)) !== null) throw usado()

  const { count } = await prisma.staff.updateMany({
    where: {
      id: staffId,
      email,
      active: true,
      emailVerified: true,
      password: { not: null },
      // Un solo uso, y el mismo corte que revisó `motivoDeConcesionInvalidada` pero dentro de la escritura (sin hueco).
      AND: [
        { OR: [{ lastLoginAt: null }, { lastLoginAt: { lt: emitido } }] },
        { OR: [{ lastPasswordReset: null }, { lastPasswordReset: { lt: emitido } }] },
        { OR: [{ sessionsRevokedAt: null }, { sessionsRevokedAt: { lt: emitido } }] },
        ...atadoAlCambio,
      ],
    },
    data: { lastLoginAt: new Date() },
  })
  if (count === 0) throw usado()

  await logAction({
    staffId,
    organizationId: await getPrimaryOrganizationId(staffId),
    action: 'LANDING_DIRECT_ENTRY',
    entity: 'Staff',
    entityId: staffId,
    ipAddress,
  })
  const tokens = await tokensDeDuenoSinSucursal(staffId)
  // Los awaits de arriba dejan una ventana: un restablecimiento o «cerrar todas mis sesiones» que caiga ahí no debe
  // ser sobrevivido por tokens firmados después (Codex r5). Se revisa DE NUEVO con los tokens ya firmados.
  if ((await motivoDeConcesionInvalidada(staffId, emitido)) !== null) throw usado()
  // …y, si viene de un cambio de contraseña, que la cuenta SIGA en ese estado (uno guardado a media petición, con hora
  // anterior a la firma, no lo detecta la revisión por fecha de arriba).
  if (autorizacion) {
    const sigue = await prisma.staff.findFirst({ where: { id: staffId, active: true, AND: atadoAlCambio }, select: { id: true } })
    if (!sigue) throw usado()
  }
  return tokens
}

/**
 * «Reenviar código»: sólo a un prospecto activo, sin contraseña ni Google. Genera un código NUEVO
 * (el primero pudo no salir) y lo manda. Nunca revela si el correo existe: no lanza en ningún caso.
 */
export async function reenviarCodigoDeLanding(email: string): Promise<void> {
  const correo = email.trim().toLowerCase()
  try {
    const staff = await prisma.staff.findUnique({
      where: { email: correo },
      select: { id: true, email: true, firstName: true, active: true, password: true, googleId: true },
    })
    if (!staff || !staff.active || staff.password !== null || staff.googleId !== null || !(await esProspectoDeLanding(staff.id))) return
    const { codigo, expira } = nuevoCodigoDeVerificacion()
    // El correo va en el `where`: si la cuenta cambió de correo después de leerla, no se guarda un código que llegaría
    // al buzón anterior y abriría la cuenta con el correo nuevo (Codex r4).
    const { count } = await prisma.staff.updateMany({
      where: { id: staff.id, email: staff.email },
      data: { emailVerificationCode: codigo, emailVerificationExpires: expira },
    })
    if (count === 0) return
    await emailService.sendEmailVerification(staff.email, { firstName: staff.firstName, verificationCode: codigo })
  } catch (err) {
    // Sin código ni correo en el log. La respuesta es la misma pase lo que pase.
    logger.error('Reenviar código de landing falló', { error: err instanceof Error ? err.message : String(err) })
  }
}
