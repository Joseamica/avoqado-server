import { NotificationChannel, NotificationType } from '@prisma/client'

/**
 * Plan Básico (revisión de Task 6, rondas 1 y 2): la preferencia que apaga los avisos SIN cobro del plan («Tu prueba
 * termina», «Tu prueba terminó», «Tu Pro terminó»). Una fila de este tipo sin EMAIL significa «el dueño los apagó», así que
 * NADIE puede crearla sin querer:
 * - No se manda ningún aviso de este tipo: `createNotification` y los tres envíos del dashboard lo rechazan (si no,
 *   `getUserNotificationPreferences` crearía sola una fila `[IN_APP]`).
 * - Toda fila nueva de este tipo nace con `[IN_APP, EMAIL]` salvo que quien la crea diga sus canales (`canalesAlCrear`): el
 *   default del esquema es `[IN_APP]` y un interruptor que sólo manda `enabled` apagaría el correo.
 * Sólo la baja en un clic (que manda sus canales) o un cambio explícito de canales lo apagan. Sin migración.
 */
export const TIPO_AVISOS_SIN_COBRO = NotificationType.SUBSCRIPTION_CANCELLED

/** Nadie manda avisos de estos tipos: su fila sólo guarda lo que la persona eligió. El resumen diario sale de su propio trabajo. */
export const TIPOS_RESERVADOS: readonly NotificationType[] = [TIPO_AVISOS_SIN_COBRO, NotificationType.DAILY_SALES_SUMMARY]

export const MENSAJE_TIPO_RESERVADO = 'Ese tipo de aviso lo reserva Avoqado; elige otro tipo.'

/** También nacen con correo: el panel enseña su «Correo» prendido y su interruptor sólo manda `enabled` (hz:dfe25992:D34). */
const NACEN_CON_CORREO: NotificationType[] = [TIPO_AVISOS_SIN_COBRO, NotificationType.RESERVATION_ONLINE_TABLE]

/**
 * Los canales con que nace una fila de preferencia: los que se dieron, o `[IN_APP, EMAIL]` si es de esos tipos y no se dieron. El resumen
 * diario sólo tiene correo.
 */
export function canalesAlCrear(type: NotificationType, channels?: NotificationChannel[]): NotificationChannel[] | undefined {
  if (channels) return channels
  if (type === NotificationType.DAILY_SALES_SUMMARY) return [NotificationChannel.EMAIL]
  return NACEN_CON_CORREO.includes(type) ? [NotificationChannel.IN_APP, NotificationChannel.EMAIL] : undefined
}

/**
 * Lo que se guarda de un cambio. Sólo el resumen diario es distinto, porque su único canal es el correo: prenderlo sin decir canales se lo
 * repone (una fila vieja trae `[IN_APP]` o ninguno), y una lista sin correo se guarda vacía, porque ahí `[IN_APP]` cuenta como prendido.
 */
export function cambiosPorGuardar<T extends { enabled?: boolean; channels?: NotificationChannel[] }>(
  type: NotificationType,
  cambios: T,
): T {
  if (type !== NotificationType.DAILY_SALES_SUMMARY) return cambios
  if (cambios.channels) return { ...cambios, channels: cambios.channels.filter(c => c === NotificationChannel.EMAIL) }
  return cambios.enabled ? { ...cambios, channels: [NotificationChannel.EMAIL] } : cambios
}
