/**
 * El cobro de una solicitud POS → terminal cuando lo registra el AVISO del procesador y no la terminal (S2). Una sola definición de qué se
 * guarda, para AngelPay (`confirmarPorVinculo`) y para Blumon con el motor propio (`avisoDelMotor.ts`): la venta, la propina, el cajero y el
 * cliente salen de la SOLICITUD; el aviso sólo aporta con qué cuenta se cobró y sus números.
 */
import { Prisma, TerminalType } from '@prisma/client'
import { normalizeTerminalSerialNumber } from '../../utils/terminalSerial'

export const SOLICITUD_PARA_REGISTRAR = {
  requestId: true,
  orderId: true,
  amountCents: true,
  tipCents: true,
  processedByStaffId: true,
  requestedById: true,
  customerId: true,
  referralCode: true,
  rating: true,
} satisfies Prisma.TerminalPaymentRequestSelect

type SolicitudParaRegistrar = Prisma.TerminalPaymentRequestGetPayload<{ select: typeof SOLICITUD_PARA_REGISTRAR }>

export async function datosDelCobroDeLaSolicitud(
  link: { venueId: string; terminalId: string },
  request: SolicitudParaRegistrar,
  cobro: { attemptId: string; merchantAccountId: string; referenceNumber?: string; authorizationNumber?: string; method?: 'DEBIT_CARD' },
) {
  // El serial del vínculo es la llave normalizada; la base guarda `AVQD-…` en mayúsculas (normalizeTerminalSerialNumber).
  const serial = normalizeTerminalSerialNumber(link.terminalId, TerminalType.TPV_ANDROID)
  const { validateStaffVenue } = await import('@/utils/staff-venue.util')
  let staffId: string | undefined
  for (const candidato of [request.processedByStaffId, request.requestedById]) {
    if (!candidato) continue
    try {
      staffId = await validateStaffVenue(candidato, link.venueId)
      if (staffId) break
    } catch {
      // El siguiente candidato; sin ninguno, el Payment nace sin cajero (como un cobro sin identidad de personal).
    }
  }
  return {
    venueId: link.venueId,
    amount: request.amountCents,
    tip: request.tipCents ?? 0,
    status: 'COMPLETED',
    method: cobro.method ?? 'CREDIT_CARD',
    source: 'TPV',
    splitType: 'FULLPAYMENT',
    staffId,
    referenceNumber: cobro.referenceNumber,
    ...(cobro.authorizationNumber ? { authorizationNumber: cobro.authorizationNumber } : {}),
    idempotencyKey: cobro.attemptId,
    merchantAccountId: cobro.merchantAccountId,
    paidProductsId: [],
    currency: 'MXN',
    // Codex R1 (P1-4): el webhook NO sabe si la tarjeta es internacional; se deja DESCONOCIDO (sin llave) para que el REST
    // lo acredite después (el JSON existente gana sobre el entrante, así que un `false` inventado habría tapado el `true`).
    customerId: request.customerId ?? undefined,
    referralCode: request.referralCode ?? undefined,
    reviewRating: request.rating != null ? String(request.rating) : undefined,
    deviceSerialNumber: serial,
    authenticatedTerminalSerial: serial,
    terminalPaymentRequestId: request.requestId,
    registradoVia: 'webhook',
    // Codex R12-1 / R14-1: la tarifa NO viaja aquí — el registrador la resuelve, bajo el candado del intento, desde la PRIMERA
    // evidencia durable del intento (que puede ser un evento anterior a éste); un cobro nacido del webhook nunca captura «ahora», salvo
    // el del motor propio, cuyo aviso no la guarda al llegar (`tarifaDeLaAfiliacion`).
  }
}

/** La liga del recibo tal como la lee el POS (`receipt.receiptUrl` / `receiptAccessKey`), desde el `digitalReceipt` del registrador. */
export function ligaDelRecibo(digitalReceipt: unknown): { receiptUrl: string; receiptAccessKey: string } | null {
  const r = digitalReceipt as { receiptUrl?: unknown; accessKey?: unknown } | null | undefined
  return r && typeof r.receiptUrl === 'string' && r.receiptUrl && typeof r.accessKey === 'string' && r.accessKey
    ? { receiptUrl: r.receiptUrl, receiptAccessKey: r.accessKey }
    : null
}
