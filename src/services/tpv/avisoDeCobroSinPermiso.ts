/**
 * D8 (hz:1d10e3f9:D8, founder «A», 4-dic): «se cobró con tarjeta sin el permiso «Cobrar»». La terminal registra la tarjeta DESPUÉS
 * de que el banco la aprobó; sin el permiso, el SERVIDOR la deja entrar (`esTarjetaYaCobradaEnLaTerminal`) y aquí deja constancia:
 * UNA fila de bitácora por cobro y UN aviso al dueño y a los gerentes. Mismo principio que «ningún cierre negativo gana a un
 * aprobado ya conocido» (`.claude/rules/cobro-remoto-pos-a-tpv.md`): el cobro manda, el aviso acompaña.
 *
 * Durable (Codex r1 #4 y #5): la obligación nace como efecto `AVISO_COBRO_SIN_PERMISO` en la MISMA transacción que crea el Payment
 * (`encolarAvisoDeCobroSinPermiso`) y la cumple el barrido de efectos (`escribirAvisoDeCobroSinPermiso`), que reintenta si falla.
 * Un reintento con la misma llave devuelve el Payment que ya existía: no crea otro efecto, así que tampoco acusa a quien cobró CON
 * permiso y luego se lo quitaron. La bitácora y las campanitas van en una sola transacción, marcada por la bitácora: si el barrido
 * repite, no duplica. En vivo y correo, después y de mejor esfuerzo (la campanita es la que consta).
 * Tipo `PAYMENT_RECEIVED`: iOS tira el arreglo entero con un tipo nuevo (`avisoDeCobroTardio.ts`).
 */
import { NotificationPriority, NotificationType } from '@prisma/client'
import logger from '../../config/logger'
import socketManager from '../../communication/sockets'
import prisma from '../../utils/prismaClient'
import { duenosYGerentes } from './avisoDeCobroTardio'

export const ACCION_COBRO_SIN_PERMISO = 'CARD_RECORDED_WITHOUT_PERMISSION'
export const EFECTO_COBRO_SIN_PERMISO = 'AVISO_COBRO_SIN_PERMISO'

/** Lo que `checkPermission` sabe de la sesión que registró sin el permiso (no necesariamente quien cobró: Codex r1 #6). */
export type MarcaDeCobroSinPermiso = {
  staffId: string | null
  rol: string | null
  permiso: string
  terminalSerial: string | null
}

const nombreDe = (p: { firstName: string | null; lastName: string | null } | null | undefined) =>
  [p?.firstName, p?.lastName].filter(Boolean).join(' ') || 'Alguien'

/** Cumple el efecto. LANZA si no pudo escribir: el barrido lo reintenta. Idempotente por la fila de bitácora del cobro. */
export async function escribirAvisoDeCobroSinPermiso(venueId: string, paymentId: string, marca: MarcaDeCobroSinPermiso): Promise<void> {
  const pago = await prisma.payment.findFirst({
    where: { id: paymentId, venueId },
    select: { amount: true, tipAmount: true, method: true, terminalId: true, orderId: true, processedById: true },
  })
  if (!pago) return
  const [sesion, cobro] = await Promise.all([
    marca.staffId ? prisma.staff.findUnique({ where: { id: marca.staffId }, select: { firstName: true, lastName: true } }) : null,
    pago.processedById && pago.processedById !== marca.staffId
      ? prisma.staff.findUnique({ where: { id: pago.processedById }, select: { firstName: true, lastName: true } })
      : null,
  ])
  const monto = '$' + (Number(pago.amount) + Number(pago.tipAmount ?? 0)).toFixed(2)
  const terminal = marca.terminalSerial ? ` en la terminal ${marca.terminalSerial}` : ''
  const title = 'Se cobró con tarjeta sin el permiso «Cobrar»'
  // Codex r1 #6: lo que se sabe es que la SESIÓN que registró no tiene el permiso. Si el cobro dice que lo hizo otra persona (la cola
  // de la terminal sube con la sesión de quien está ahora), se dicen las dos.
  const quien = cobro
    ? `Se registró un cobro de ${monto} con tarjeta${terminal} con la sesión de ${nombreDe(sesion)}, que no tiene el permiso «Cobrar» (el cobro lo hizo ${nombreDe(cobro)}).`
    : `${nombreDe(sesion)} cobró ${monto} con tarjeta${terminal} sin tener el permiso «Cobrar».`
  const message = `${quien} El banco ya lo aprobó y ya quedó registrado. Si no debía cobrar, revisa su puesto en Roles y permisos.`
  const destinatarios = await duenosYGerentes(venueId)

  const avisos = await prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${`card-without-permission:${paymentId}`}))::text`
    const yaEsta = await tx.activityLog.findFirst({ where: { venueId, action: ACCION_COBRO_SIN_PERMISO, entityId: paymentId }, select: { id: true } })
    if (yaEsta) return null
    await tx.activityLog.create({
      data: {
        action: ACCION_COBRO_SIN_PERMISO,
        entity: 'Payment',
        entityId: paymentId,
        venueId,
        staffId: marca.staffId,
        data: {
          paymentId,
          orderId: pago.orderId,
          permission: marca.permiso,
          role: marca.rol,
          processedById: pago.processedById,
          method: pago.method,
          amount: Number(pago.amount),
          tipAmount: Number(pago.tipAmount ?? 0),
          terminalId: pago.terminalId,
          terminalSerial: marca.terminalSerial,
        },
      },
    })
    const creadas = []
    for (const d of destinatarios) {
      const n = await tx.notification.create({
        data: {
          recipientId: d.staffId,
          venueId,
          type: NotificationType.PAYMENT_RECEIVED,
          priority: NotificationPriority.HIGH,
          title,
          message,
          entityType: 'Payment',
          entityId: paymentId,
          metadata: { paymentId, orderId: pago.orderId, cobroSinPermiso: true },
        },
      })
      creadas.push({ n, email: d.email })
    }
    return creadas
  })
  if (!avisos) return

  // Better Stack vigila «🚨 [Cobro sin permiso]».
  logger.error('🚨 [Cobro sin permiso] Se registró una tarjeta ya aprobada desde una sesión sin «Cobrar»', {
    venueId,
    paymentId,
    staffId: marca.staffId,
    processedById: pago.processedById,
    terminalSerial: marca.terminalSerial,
  })
  for (const { n, email } of avisos) {
    try {
      socketManager.getBroadcastingService()?.broadcastNewNotification({
        notificationId: n.id,
        recipientId: n.recipientId,
        venueId,
        userId: n.recipientId,
        type: n.type,
        title,
        message,
        priority: 'HIGH',
        isRead: false,
        metadata: (n.metadata as Record<string, unknown>) || undefined,
      })
    } catch {
      // La campanita ya quedó guardada; en vivo es extra.
    }
    if (email) {
      try {
        const { sendNotificationEmail } = await import('../resend.service')
        await sendNotificationEmail(email, `${title}: ${monto}`, title, message)
      } catch (error) {
        logger.warn('⚠️ [Cobro sin permiso] el correo no salió; la campanita sí quedó', { venueId, paymentId, error: String(error) })
      }
    }
  }
}
