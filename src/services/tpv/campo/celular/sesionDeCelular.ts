/**
 * La sesión del celular de campo (App de campo, bloque 1). Cada celular tiene UNA `Session` viva: su id en
 * `CelularDeCampo.sesionId` es lo que prueba que un token es de ese celular (el `deviceId` lo pone el cliente). Se
 * reemplaza con CAS sobre el valor leído: de dos entradas a la vez gana una y la otra se revoca (Codex R2-3), y la
 * credencial nueva de un reintento de activación viaja en el MISMO CAS (R3-4).
 */
import { CelularDeCampo, StaffRole } from '@prisma/client'
import { createHash, pbkdf2, randomUUID } from 'crypto'
import { promisify } from 'util'
import socketManager from '@/communication/sockets/managers/socketManager'
import { ConflictError, UnauthorizedError } from '@/errors/AppError'
import { issueGrant } from '@/services/auth/refreshGrant.service'
import { createSession, revokeSession } from '@/services/auth/session.service'
import { invalidateSession } from '@/services/auth/sessionCache'
import { refreshGrantExpiry } from '@/services/mobile/auth.mobile.service'
import prisma from '@/utils/prismaClient'
import { deviceIdDelCelular } from './credencial'
import { sucursalesDeCampoDeLaPersona } from './personasDeCampo'
import { firmarAccesoDeCampo, nuevoRefreshDeCampo } from './tokenDeCampo'

export type SesionDeCelular = { accessToken: string; refreshToken: string; venueId: string; expiraEn: 86400 }
export type VerificadorDePin = { algoritmo: 'PBKDF2-SHA256'; iteraciones: 100000; sal: string; hash: string }

const pbkdf2Async = promisify(pbkdf2)
/** Sesiones vivas de UN celular: una por diseño (entrar revoca la anterior). El `updateMany` las revoca todas igual. */
const TOPE_DE_SESIONES_VIVAS = 50

/** Revoca y corta YA (caché de 60 s y socket), como `revokeSessionsForDevice`. La lápida, sólo si ESTA llamada la cerró. */
async function cerrarSesion(sessionId: string, motivo: string) {
  if ((await revokeSession(sessionId, motivo)) === 1) await invalidateSession(sessionId, motivo)
  socketManager.disconnectBySession(sessionId)
}

export async function crearSesionDeCelular(
  celular: CelularDeCampo,
  sucursal: { venueId: string; role: StaffRole },
  opciones: { nuevaCredencialHash?: string } = {},
): Promise<SesionDeCelular> {
  const anterior = celular.sesionId
  const sesion = await createSession({
    staffId: celular.staffId,
    venueId: sucursal.venueId,
    deviceId: deviceIdDelCelular(celular.id),
    authMethod: 'PIN',
  })
  // El grant nace antes de publicar la sesión: si el CAS gana, todo lo que el celular necesita ya existe.
  const refreshToken = nuevoRefreshDeCampo()
  await issueGrant(sesion.id, randomUUID(), refreshToken, refreshGrantExpiry())

  const { count } = await prisma.celularDeCampo.updateMany({
    where: { id: celular.id, staffIdVinculado: { not: null }, sesionId: anterior },
    data: { sesionId: sesion.id, ...(opciones.nuevaCredencialHash && { credencialHash: opciones.nuevaCredencialHash }) },
  })
  if (count === 0) {
    await cerrarSesion(sesion.id, 'campo_entrada_perdida')
    const actual = await prisma.celularDeCampo.findUnique({ where: { id: celular.id }, select: { staffIdVinculado: true } })
    if (!actual?.staffIdVinculado)
      throw new UnauthorizedError('Este celular ya no está vinculado. Pide un código nuevo a tu supervisor.', 'CELULAR_DESVINCULADO')
    throw new ConflictError('Otra entrada de este celular está en proceso. Intenta de nuevo.', 'ENTRADA_EN_PROCESO')
  }
  // Sólo la que estaba: revocar «todas menos la mía» mataría a una entrada que leyó la mía y todavía no hace su CAS.
  if (anterior) await cerrarSesion(anterior, 'campo_entrada_nueva')

  const accessToken = firmarAccesoDeCampo({
    staffId: celular.staffId,
    organizationId: celular.organizationId,
    venueId: sucursal.venueId,
    role: sucursal.role,
    sid: sesion.id,
  })
  return { accessToken, refreshToken, venueId: sucursal.venueId, expiraEn: 86400 }
}

/**
 * Revoca las sesiones vivas del celular (sólo `celular:<id>`: la PAX de la persona sigue). Devuelve cuántas cerró.
 * Publica (caché y socket) SÓLO las que cerró ESTA llamada, leídas después del UPDATE por su motivo (hz:5e806e4b:D7),
 * como `revokeSessionsForDevice`: una que otro cerró a la mitad conserva su motivo.
 */
export async function revocarSesionesDelCelular(celularId: string, motivo: string, salvoSid?: string): Promise<number> {
  const inicio = new Date()
  const deviceId = deviceIdDelCelular(celularId)
  const salvo = salvoSid ? { id: { not: salvoSid } } : {}
  const { count } = await prisma.session.updateMany({
    where: { deviceId, revokedAt: null, ...salvo },
    data: { revokedAt: new Date(), revokedReason: motivo },
  })
  if (count === 0) return 0
  const cerradas = await prisma.session.findMany({
    where: { deviceId, revokedReason: motivo, revokedAt: { gte: inicio }, ...salvo },
    select: { id: true },
    take: TOPE_DE_SESIONES_VIVAS,
  })
  for (const s of cerradas) {
    await invalidateSession(s.id, motivo)
    socketManager.disconnectBySession(s.id)
  }
  return count
}

/**
 * Memo del verificador (S11): cada latido lo pide por sucursal y 100 000 vueltas cuestan. La llave es la sal y el sha256
 * del PIN, nunca el PIN en claro. Un PIN o una sal nuevos son otra llave, así que nada viejo se sirve.
 * ponytail: se vacía entero al llegar al tope; un LRU si alguna vez hay más de 5 000 PINes vivos por proceso.
 */
const TOPE_DEL_MEMO = 5000
const memoDelVerificador = new Map<string, VerificadorDePin>()

/** Lo que el celular guarda para revisar el PIN sin señal. Asíncrono a propósito: 100 000 vueltas no bloquean el hilo. */
export async function verificadorDelPin(pin: string, salBase64: string): Promise<VerificadorDePin> {
  const llave = `${salBase64}:${createHash('sha256').update(pin).digest('hex')}`
  const guardado = memoDelVerificador.get(llave)
  if (guardado) return guardado
  const hash = await pbkdf2Async(pin, Buffer.from(salBase64, 'base64'), 100000, 32, 'sha256')
  const verificador: VerificadorDePin = { algoritmo: 'PBKDF2-SHA256', iteraciones: 100000, sal: salBase64, hash: hash.toString('base64') }
  if (memoDelVerificador.size >= TOPE_DEL_MEMO) memoDelVerificador.clear()
  memoDelVerificador.set(llave, verificador)
  return verificador
}

/**
 * Sólo se entrega a quien ya demostró el PIN (activar, entrar) o tiene la credencial del celular vinculado (latido). Sólo
 * sus sucursales de promotora (S13): las mismas donde puede entrar. `seguimientoDeUbicacion` es el mismo ajuste que
 * compuerta los pings (`VenueSettings.trackPromoterLocation`, sin fila = apagado): el celular sólo sigue la ubicación si
 * es `true` (bloque 2, H-A1).
 */
export async function sucursalesParaElCelular(celular: Pick<CelularDeCampo, 'staffId' | 'organizationId' | 'pinSal'>) {
  const sucursales = await sucursalesDeCampoDeLaPersona(celular.staffId, celular.organizationId)
  const venueIds = sucursales.map(s => s.venueId)
  const conSeguimiento = new Set(
    (
      await prisma.venueSettings.findMany({
        where: { venueId: { in: venueIds }, trackPromoterLocation: true },
        select: { venueId: true },
        take: venueIds.length, // venueId es único: a lo más una fila por sucursal
      })
    ).map(a => a.venueId),
  )
  return Promise.all(
    sucursales.map(async s => ({
      venueId: s.venueId,
      nombre: s.nombre,
      verificadorPin: s.pin ? await verificadorDelPin(s.pin, celular.pinSal) : null,
      seguimientoDeUbicacion: conSeguimiento.has(s.venueId),
    })),
  )
}
