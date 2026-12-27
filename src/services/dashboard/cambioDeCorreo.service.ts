/**
 * Cambiar el correo de una cuenta, demostrando que el correo NUEVO es de quien lo pide.
 *
 * 🔴 Por qué no se cambia al instante (Codex gpt-6-astra, 24-sep): el perfil reemplazaba el correo
 * conservando `emailVerified` y la contraseña. Un intruso ponía en SU cuenta el correo, aún libre,
 * de otra persona; cuando ésta entraba con Google, el login la encontraba por ese correo, la veía
 * verificada y conservaba la contraseña del intruso — los dos acababan en la misma cuenta.
 *
 * Flujo: pedir el cambio manda un enlace al correo NUEVO; el correo cambia sólo al abrirlo.
 *
 * 🔴 El enlace es un JWT firmado con una llave DERIVADA, nunca con la de las sesiones: con la misma
 * llave, `authenticateTokenMiddleware` lo aceptaría como sesión (trae `sub`). Sin tablas nuevas: el
 * enlace lleva quién, de qué correo a cuál y hasta cuándo, y confirmar revalida todo contra la base.
 */
import crypto from 'crypto'
import jwt from 'jsonwebtoken'
import { Prisma } from '@prisma/client'
import prisma from '../../utils/prismaClient'
import emailService from '../email.service'
import logger from '@/config/logger'
import { BadRequestError, ConflictError, NotFoundError, ServiceUnavailableError } from '../../errors/AppError'
import { emisionDelToken, motivoDeConcesionInvalidada } from '../../utils/passwordChangeGuard'
import { avisarEntradaRechazada, esPersonaSuperadmin } from '../access/sesionDeSuperadmin'
import { logAction } from './activity-log.service'
import { escapeHtml } from '../../controllers/public/publicHtml'

const VIGENCIA = '1h'
const PROPOSITO = 'avoqado:cambio-de-correo'

interface EnlaceDeCambio {
  sub: string
  iat?: number
  /** Emisión en milisegundos: el corte de sesión se compara contra esto (ver `emisionDelToken`). */
  emitidoMs?: number
  correoAnterior: string
  correoNuevo: string
  proposito: typeof PROPOSITO
}

function llaveDelEnlace(): string {
  const base = process.env.ACCESS_TOKEN_SECRET
  if (!base) throw new Error('ACCESS_TOKEN_SECRET no está configurada')
  return crypto.createHmac('sha256', base).update(PROPOSITO).digest('hex')
}

const normalizar = (correo: string) => correo.trim().toLowerCase()

/** La organización con la que se ata el asiento de bitácora (N4: sin ella el dueño no lo ve). */
async function organizacionPrincipal(staffId: string): Promise<string | null> {
  const primaria = await prisma.staffOrganization.findFirst({
    where: { staffId, isActive: true },
    orderBy: [{ isPrimary: 'desc' }, { joinedAt: 'asc' }],
    select: { organizationId: true },
  })
  return primaria?.organizationId ?? null
}

async function correoOcupadoPorOtra(correo: string, staffId: string): Promise<boolean> {
  const duena = await prisma.staff.findUnique({ where: { email: correo }, select: { id: true } })
  return !!duena && duena.id !== staffId
}

/**
 * D4 (6-nov): las llaves del CRM (`PlatformAccess`) se buscan por el correo de la persona (`getCrmAccess`). La fila que ella
 * ya reclamó (`staffId`) se muda con su correo; si el correo NUEVO ya tiene OTRA fila, serían dos juegos de llaves para una
 * persona y no se adivina cuál vale: se rechaza (la quita quien administra «Equipo de ventas»). Una fila sin reclamar con el
 * correo nuevo y nada propio sí pasa: el admin le dio llaves a esa dirección y las reclama en su primer acceso, como hoy.
 */
async function llavesDelCrmChocan(staffId: string, correoNuevo: string): Promise<boolean> {
  const [propia, delCorreoNuevo] = await Promise.all([
    prisma.platformAccess.findUnique({ where: { staffId }, select: { id: true } }),
    prisma.platformAccess.findUnique({ where: { email: correoNuevo }, select: { id: true } }),
  ])
  return !!propia && !!delCorreoNuevo && delCorreoNuevo.id !== propia.id
}

const llavesEnUso = () =>
  new ConflictError(
    'Ese correo ya tiene otras llaves del CRM. Pide a quien administra «Equipo de ventas» que quite una de las dos y vuelve a intentarlo.',
    'CRM_KEYS_EMAIL_IN_USE',
  )

/** Manda el enlace al correo nuevo. NO cambia nada todavía. */
export async function solicitarCambioDeCorreo(staffId: string, correoPedido: string): Promise<{ correoNuevo: string }> {
  const correoNuevo = normalizar(correoPedido)
  const staff = await prisma.staff.findUnique({ where: { id: staffId }, select: { id: true, email: true, firstName: true } })
  if (!staff) throw new NotFoundError('Usuario no encontrado.')
  if (correoNuevo === staff.email) return { correoNuevo }
  if (await correoOcupadoPorOtra(correoNuevo, staffId)) {
    throw new ConflictError('El correo electrónico ya está en uso por otro usuario.', 'EMAIL_IN_USE')
  }
  if (await llavesDelCrmChocan(staffId, correoNuevo)) throw llavesEnUso()

  const emitidoMs = Date.now()
  const payload: EnlaceDeCambio = { sub: staff.id, correoAnterior: staff.email, correoNuevo, proposito: PROPOSITO, emitidoMs }
  const token = jwt.sign(payload, llaveDelEnlace(), { algorithm: 'HS256', expiresIn: VIGENCIA })
  const frontend = process.env.FRONTEND_URL || 'http://localhost:3000'
  const enlace = `${frontend}/auth/confirm-email-change?token=${encodeURIComponent(token)}`

  // Hallazgo del /full-testing (25-sep): pedir el cambio no dejaba rastro. Si el enlace nunca se abre,
  // la bitácora era la única forma de saber que alguien intentó mover la cuenta a otro buzón.
  // hz:4c6cc82a:D1: y se espera ANTES de mandar el enlace: al confirmar, a un SUPERADMIN se le exige este renglón.
  await logAction({
    staffId: staff.id,
    organizationId: await organizacionPrincipal(staff.id),
    action: 'STAFF_EMAIL_CHANGE_REQUESTED',
    entity: 'Staff',
    entityId: staff.id,
    data: { correoAnterior: staff.email, correoNuevo, emitidoMs, via: 'enlace-al-correo-nuevo' },
  })

  // `logAction` nunca lanza: si no se pudo guardar, el enlace nacería muerto. Mejor no mandarlo.
  if ((await esPersonaSuperadmin(staff.id)) && !(await quedoPedido(payload))) {
    throw new ServiceUnavailableError('No pudimos enviar el correo de confirmación. Intenta de nuevo en unos minutos.')
  }

  const enviado = await emailService.sendEmail({
    to: correoNuevo,
    subject: 'Confirma tu nuevo correo en Avoqado',
    html: `<p>Hola${staff.firstName ? ` ${escapeHtml(staff.firstName)}` : ''}:</p>
<p>Pediste usar este correo en tu cuenta de Avoqado. Para confirmarlo, abre este enlace (vale 1 hora):</p>
<p><a href="${enlace}">Confirmar mi nuevo correo</a></p>
<p>Si no fuiste tú, ignora este mensaje: tu cuenta no cambia.</p>`,
  })
  // N3 (Codex): si el correo no salió, NO se promete un enlace que no existe.
  if (!enviado) {
    throw new ServiceUnavailableError('No pudimos enviar el correo de confirmación. Intenta de nuevo en unos minutos.')
  }
  logger.info('Cambio de correo pedido: enlace enviado al correo nuevo', { staffId })
  return { correoNuevo }
}

/** ¿Quedó en la bitácora ESTE pedido (la misma persona, el mismo correo y el mismo instante que lleva el enlace)? */
async function quedoPedido({ sub, correoNuevo, emitidoMs }: EnlaceDeCambio): Promise<boolean> {
  if (!emitidoMs) return false
  const renglon = await prisma.activityLog.findFirst({
    where: {
      staffId: sub,
      action: 'STAFF_EMAIL_CHANGE_REQUESTED',
      AND: [{ data: { path: ['correoNuevo'], equals: correoNuevo } }, { data: { path: ['emitidoMs'], equals: emitidoMs } }],
    },
    select: { id: true },
  })
  return !!renglon
}

/** Abre el enlace: revalida todo contra la base y recién entonces cambia el correo. */
export async function confirmarCambioDeCorreo(token: string): Promise<{ correoNuevo: string }> {
  let enlace: EnlaceDeCambio
  try {
    enlace = jwt.verify(token, llaveDelEnlace(), { algorithms: ['HS256'] }) as EnlaceDeCambio
  } catch {
    throw new BadRequestError('El enlace no es válido o ya venció. Pide el cambio de correo otra vez.', 'EMAIL_CHANGE_LINK_INVALID')
  }
  if (enlace.proposito !== PROPOSITO) {
    throw new BadRequestError('El enlace no es válido o ya venció. Pide el cambio de correo otra vez.', 'EMAIL_CHANGE_LINK_INVALID')
  }

  const staff = await prisma.staff.findUnique({ where: { id: enlace.sub }, select: { id: true, email: true, active: true } })
  // Un enlace de ANTES de otro cambio ya no describe la cuenta: no se reusa.
  if (!staff || !staff.active || staff.email !== enlace.correoAnterior) {
    throw new BadRequestError('Este enlace ya no es válido. Pide el cambio de correo otra vez.', 'EMAIL_CHANGE_LINK_STALE')
  }
  // N1 (Codex): si la dueña cambió su contraseña o cerró todas sus sesiones DESPUÉS de pedirse el
  // cambio, el enlace muere — quien robó una sesión no se queda con el correo tras recuperarla.
  if (await motivoDeConcesionInvalidada(staff.id, emisionDelToken(enlace))) {
    throw new BadRequestError('Este enlace ya no es válido. Pide el cambio de correo otra vez.', 'EMAIL_CHANGE_LINK_STALE')
  }
  // hz:4c6cc82a:D1: si la cuenta es de un SUPERADMIN, tiene que estar guardado que lo pidió.
  if ((await esPersonaSuperadmin(staff.id)) && !(await quedoPedido(enlace))) {
    avisarEntradaRechazada(staff.id, undefined, 'cambiar el correo de la cuenta')
    throw new BadRequestError('Este enlace ya no es válido. Pide el cambio de correo otra vez.', 'EMAIL_CHANGE_LINK_STALE')
  }
  if (await correoOcupadoPorOtra(enlace.correoNuevo, staff.id)) {
    throw new ConflictError('El correo electrónico ya está en uso por otro usuario.', 'EMAIL_IN_USE')
  }

  if (await llavesDelCrmChocan(staff.id, enlace.correoNuevo)) throw llavesEnUso()

  const enlaceViejo = () =>
    new BadRequestError('Este enlace ya no es válido. Pide el cambio de correo otra vez.', 'EMAIL_CHANGE_LINK_STALE')
  try {
    await prisma.$transaction(async tx => {
      // CAS sobre el correo anterior: dos pestañas con el mismo enlace cambian una sola vez.
      const { count } = await tx.staff.updateMany({
        where: { id: staff.id, email: enlace.correoAnterior },
        // Un código o un link de recuperación emitidos para el buzón ANTERIOR no deben abrir la cuenta nueva.
        data: {
          email: enlace.correoNuevo,
          emailVerified: true,
          emailVerificationCode: null,
          emailVerificationExpires: null,
          resetToken: null,
          resetTokenExpiry: null,
        },
      })
      if (count === 0) throw enlaceViejo()
      // D4: su fila de llaves del CRM se muda con el correo (o el CRM le contesta 403 desde ya). Sube `llavesVersion`
      // (L11): el disparador de la base apaga las 8 llaves finas en toda escritura que no la sube.
      await tx.platformAccess.updateMany({
        where: { staffId: staff.id },
        data: { email: enlace.correoNuevo, llavesVersion: { increment: 1 } },
      })
    })
  } catch (error) {
    // Alguien ocupó el correo nuevo (cuenta o llaves) entre la revisión y la escritura: no cambia nada.
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      throw new ConflictError('El correo electrónico ya está en uso.', 'EMAIL_IN_USE')
    }
    throw error
  }

  // N4 (Codex): con su organización en la COLUMNA; sin ella la bitácora del cliente no la muestra.
  void logAction({
    staffId: staff.id,
    organizationId: await organizacionPrincipal(staff.id),
    action: 'STAFF_EMAIL_CHANGED',
    entity: 'Staff',
    entityId: staff.id,
    data: { correoAnterior: enlace.correoAnterior, correoNuevo: enlace.correoNuevo, via: 'enlace-al-correo-nuevo' },
  })
  return { correoNuevo: enlace.correoNuevo }
}
