/**
 * ¿El QR del ticket puede ofrecer la autofactura? Lo que el POST público rechaza DE ENTRADA aunque los interruptores estén prendidos.
 *
 * hz:b0c28cec:D3 (Codex r1 #3 y r2 #2): un solo dueño. Lo leen el POST y el GET del QR (`cfdi.public.controller.ts`) y el «…y factura»
 * del ticket y los recibos (`resolveAutofacturaAvailable`): si cada uno lo decidiera por su lado, el ticket ofrecería lo que el portal
 * esconde.
 */
import { toZonedTime } from 'date-fns-tz'

const MEXICO_TZ = 'America/Mexico_City'

/** La cuenta no se abrió en el mes en curso (hora de México): el SAT pide la factura en el mismo mes. */
export function fueraDelMesEnCurso(createdAt: Date, ahora: Date = new Date()): boolean {
  const nowMx = toZonedTime(ahora, MEXICO_TZ)
  const orderMx = toZonedTime(createdAt, MEXICO_TZ)
  return orderMx.getMonth() !== nowMx.getMonth() || orderMx.getFullYear() !== nowMx.getFullYear()
}

/** Motivos de log (no viajan al cliente). */
export const MOTIVO_QR_FUERA_DEL_MES =
  'La cuenta no se abrió en el mes en curso: el POST la rechaza («Solo puedes facturar tickets del mes en curso»).'
export const MOTIVO_QR_CSD_NO_ACTIVO = 'El sello digital (CSD) del emisor no está activo: el motor no timbra.'
export const MOTIVO_QR_CSD_VENCIDO = 'El sello digital (CSD) del emisor ya venció (aunque figure activo): el PAC no timbra.'

export interface EmisorDelQr {
  csdStatus?: string | null
  csdExpiresAt?: Date | null
}

/**
 * Lo que cierra el QR aunque los interruptores estén prendidos: la cuenta no es del mes en curso, o el sello (CSD) del RFC no sirve
 * (no está `ACTIVE`, o su fecha de vencimiento ya pasó: nadie lo pasa a `EXPIRED` al vencer). Sin `orderCreatedAt` (bundles armados
 * a mano) no se aplica la regla del mes; el cargador real siempre lo pone.
 */
export function motivosQueCierranElQr(
  emisor: EmisorDelQr | null | undefined,
  orderCreatedAt: Date | null | undefined,
  ahora: Date = new Date(),
): string[] {
  const motivos: string[] = []
  if (orderCreatedAt && fueraDelMesEnCurso(orderCreatedAt, ahora)) motivos.push(MOTIVO_QR_FUERA_DEL_MES)
  if (emisor?.csdStatus !== 'ACTIVE') motivos.push(MOTIVO_QR_CSD_NO_ACTIVO)
  else if (emisor.csdExpiresAt && emisor.csdExpiresAt.getTime() <= ahora.getTime()) motivos.push(MOTIVO_QR_CSD_VENCIDO)
  return motivos
}
