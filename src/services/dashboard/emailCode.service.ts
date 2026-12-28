import { timingSafeEqual } from 'node:crypto'
import prisma from '@/utils/prismaClient'
import { generateOtpCode, hashOtpCode, normalizeEmail } from '@/lib/otp'
import { BadRequestError, ServiceUnavailableError, TooManyRequestsError } from '@/errors/AppError'
import type { RequestEmailCode, VerifyEmailCode } from '@/schemas/dashboard/auth.schema'
import { avisarRegistroDirecto } from '../onboarding/avisoRegistroDirecto'
import { crearNegocioNuevo, resolverAtribucionDelAlta } from '../onboarding/nuevoNegocio'
import emailService from '../email.service'
import { logAction } from './activity-log.service'

const prefix = 'DASHBOARD_EMAIL:'
const invalid = () => new BadRequestError('El código es incorrecto o venció. Usa el más reciente.', 'INVALID_CODE')
const useSignIn = () => new BadRequestError('Esta cuenta ya existe. Usa tu método habitual para entrar.', 'USE_SIGN_IN')

export async function requestEmailCode(input: RequestEmailCode) {
  const destination = normalizeEmail(input.email)
  const code = generateOtpCode()
  const intent = prefix + input.intent + ':'
  const pending = prefix + 'pending:' + input.intent
  const scope = { destination, channel: 'email', venueId: null, purpose: { startsWith: prefix } }
  const reservation = await prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${prefix + destination}, 0))::text`
    const now = Date.now()
    const recent = await tx.otpChallenge.findMany({
      where: { ...scope, createdAt: { gt: new Date(now - 3_600_000) } },
      select: { id: true, createdAt: true, expiresAt: true, purpose: true, consumedAt: true, attempts: true, maxAttempts: true },
      orderBy: { createdAt: 'desc' },
      take: 3,
    })
    // Ligado también a la cuenta que tenía ese correo al pedirlo. El envío no revela si existe.
    const staff = await tx.staff.findUnique({ where: { email: destination }, select: { id: true } })
    const purpose = intent + (staff?.id ?? 'new')
    // Si se perdió la respuesta, el mismo formulario puede usar el correo que ya llegó.
    const last = recent.find(row => row.purpose === purpose && !row.consumedAt)
    if (
      last &&
      (input.resendOf !== last.id || now - last.createdAt.getTime() < 30_000 || recent.length === 3) &&
      last.expiresAt.getTime() > now &&
      last.attempts < last.maxAttempts
    )
      return { id: last.id, reused: true as const }
    if (recent.length === 3 || (recent[0] && now - recent[0].createdAt.getTime() < 30_000)) {
      throw new TooManyRequestsError('Espera antes de pedir otro código. Puedes pedir hasta tres por hora.')
    }
    const challenge = await tx.otpChallenge.create({
      data: {
        destination,
        channel: 'email',
        purpose: pending,
        codeHash: hashOtpCode(purpose + ':' + destination + ':' + code),
        expiresAt: new Date(now + 600_000),
      },
      select: { id: true, createdAt: true },
    })
    return { ...challenge, purpose, reused: false as const }
  })
  const { id } = reservation
  if (reservation.reused) return { challengeId: id, reused: true }

  const sent = await emailService.sendOtpCodeEmail(destination, code, true).catch(() => false)
  if (!sent) {
    await prisma.otpChallenge.deleteMany({ where: { id } })
    throw new ServiceUnavailableError('No pudimos enviar el código. Intenta de nuevo.', 'OTP_SEND_FAILED')
  }
  // Sustituir el anterior sólo si el proveedor aceptó el nuevo, nunca por un reenvío fallido.
  await prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${prefix + destination}, 0))::text`
    // Si el código anterior creó la cuenta durante la entrega, vincular el nuevo antes de hacerlo utilizable.
    let purpose = reservation.purpose
    if (purpose === intent + 'new' && input.intent === 'signup') {
      const account = await tx.staff.findUnique({ where: { email: destination }, select: { id: true, emailCodeLogin: true } })
      if (account?.emailCodeLogin) purpose = intent + account.id
    }
    const active = await tx.otpChallenge.updateMany({
      where: { id, consumedAt: null, purpose: pending },
      data: { purpose, codeHash: hashOtpCode(purpose + ':' + destination + ':' + code) },
    })
    if (!active.count) throw invalid()
    await tx.otpChallenge.updateMany({
      where: {
        ...scope,
        createdAt: { lt: reservation.createdAt },
        consumedAt: null,
        OR: [{ purpose: pending }, { purpose: { startsWith: intent } }],
      },
      data: { consumedAt: new Date() },
    })
  })
  return { challengeId: id }
}

export async function verifyEmailCode(input: VerifyEmailCode, ipAddress?: string) {
  const { challengeId, code, signup } = input
  const email = normalizeEmail(input.email)
  const intent = signup ? 'signup' : 'login'
  const scope = prefix + intent + ':'
  // El último correo entregado manda aunque se haya perdido la respuesta HTTP del reenvío.
  const issued = await prisma.otpChallenge.findUnique({
    where: { id: challengeId },
    select: { destination: true, purpose: true, channel: true, venueId: true },
  })
  if (!issued || issued.destination !== email || issued.channel !== 'email' || issued.venueId !== null || !issued.purpose.startsWith(scope))
    throw invalid()
  const challenge = await prisma.otpChallenge.findFirst({
    where: { destination: email, channel: 'email', venueId: null, purpose: { startsWith: scope }, consumedAt: null },
    orderBy: { createdAt: 'desc' },
  })
  if (!challenge) throw invalid()
  const { id, purpose, maxAttempts } = challenge
  // Gastar el intento antes de comparar, incluso si la transacción del alta se revierte.
  const attempt = await prisma.otpChallenge.updateMany({
    where: { id, consumedAt: null, expiresAt: { gt: new Date() }, attempts: { lt: maxAttempts } },
    data: { attempts: { increment: 1 } },
  })
  if (!attempt.count || !timingSafeEqual(Buffer.from(challenge.codeHash), Buffer.from(hashOtpCode(purpose + ':' + email + ':' + code))))
    throw invalid()
  const atribucion = signup && purpose === scope + 'new' ? await resolverAtribucionDelAlta(signup) : undefined
  const result = await prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${prefix + email}, 0))::text`
    const consumed = await tx.otpChallenge.updateMany({
      where: { id, consumedAt: null, expiresAt: { gt: new Date() } },
      data: { consumedAt: new Date() },
    })
    if (!consumed.count) throw invalid()
    const account = await tx.staff.findUnique({ where: { email }, select: { id: true, emailCodeLogin: true } })
    if (purpose !== scope + (account?.id ?? 'new')) throw invalid()
    if (account) {
      if (!account.emailCodeLogin) return { error: useSignIn() }
      // Sólo para medición. El código nuevo ya acreditó el acceso. El anterior nunca da sesión.
      const recoveredSignup =
        !!signup &&
        !!input.signupReceipt &&
        !!(await tx.otpChallenge.findFirst({
          where: {
            purpose: scope + 'created:' + account.id + ':' + input.signupReceipt,
            destination: email,
            consumedAt: { not: null },
          },
          select: { id: true },
        }))
      return { staffId: account.id, businessCreated: false, recoveredSignup }
    }
    if (!signup) return { error: new BadRequestError('Primero crea tu cuenta.', 'SIGN_UP_FIRST') }
    if (!atribucion?.legalVersion) throw new BadRequestError('Actualiza la página y acepta los términos vigentes.', 'TERMS_REQUIRED')
    const { staff, organization } = await crearNegocioNuevo(tx, {
      email,
      firstName: '',
      lastName: '',
      organizationName: '',
      emailCodeLogin: true,
      hashedPassword: null,
      emailVerified: true,
      wizardVersion: 2,
      acquisitionSource: 'dashboard_signup',
      atribucion,
      ipAddress,
    })
    if (input.signupReceipt) {
      await tx.otpChallenge.update({ where: { id }, data: { purpose: scope + 'created:' + staff.id + ':' + input.signupReceipt } })
    }
    return { staffId: staff.id, organizationId: organization.id, businessCreated: true, recoveredSignup: false }
  })
  if (result.error) throw result.error
  if (result.businessCreated) {
    void avisarRegistroDirecto(result.staffId, 'correo')
    void logAction({
      staffId: result.staffId,
      organizationId: result.organizationId,
      entity: 'Staff',
      entityId: result.staffId,
      action: 'ACCOUNT_SIGNUP',
      data: { method: 'email_code', launchCampaignId: atribucion?.campanaId ?? null },
      ipAddress,
    })
  }
  return { staffId: result.staffId, businessCreated: result.businessCreated, recoveredSignup: result.recoveredSignup, email }
}
