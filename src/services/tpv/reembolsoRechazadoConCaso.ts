/**
 * hz:ac5a6c53:D1 · Ningún rechazo DEFINITIVO del registro de un reembolso de la terminal deja el dinero sin caso.
 *
 * La TPV ya devolvió a la tarjeta y avisa (`POST /tpv/venues/:venueId/refunds`). Si Avoqado contesta 400, 404 o 422, la TPV lo marca
 * FAILED para siempre y la cajera libera el cierre con «Ya lo vi» (hz:876d904b:D2). Sólo el rechazo por saldo abría caso (#1097); los
 * demás (cobro no encontrado, no completado, «reembolsar un reembolso», un monto ilegible, lo que la entrada no admite) se quedaban sin
 * nada. Aquí se abre UNO en la bandeja de casos de dinero ANTES de contestar, con la misma llave que el del saldo (un envío, un caso), y
 * el texto lo dice. Si el caso no se puede guardar se contesta 500, que la terminal reintenta: nunca sale ese 4xx sin su caso.
 * Promesa y mapa de quién contesta qué: docs/audit/2026-12-14-d1-caso-reembolso-rechazado/promesa.md (workspace).
 */
import logger from '@/config/logger'
import prisma from '@/utils/prismaClient'
import { abrirCasos } from '@/services/moneyCases/abrirCasos'
import {
  casoDeReembolsoRechazado,
  laTerminalYaDevolvio,
  llaveParaLaHuella,
  traeEvidenciaDelBanco,
} from '@/services/exchanges/exchangeTerminalRefund'
import { esCantidadPositivaEnCentavos } from '@/services/shared/devueltoDeUnCobro'
import { TENDER_SEMANTICS_SELECT } from '@/services/shared/tenderSemantics'

/** Los que la TPV toma como definitivos (`PERMANENT_HTTP_CODES` en avoqado-tpv); los demás los reintenta. */
const RECHAZOS_DEFINITIVOS = new Set([400, 404, 422])

/** Lo que la TPV reconoce para no pedirle al gerente que lo concilie a mano (`CloseBlockedByRefundsContent.kt`): no lo cambies sin ella. */
export const AVISO_DEL_CASO = 'Avoqado ya abrió un caso para revisarlo con tu gerente'

export const conAvisoDelCaso = (message: string) =>
  message.includes(AVISO_DEL_CASO) ? message : `${message.trim().replace(/[.\s]+$/, '')}. ${AVISO_DEL_CASO}.`

/** La llave del envío, igual que la toma el controlador: la del cuerpo y si no, la de la cabecera (el primer valor no vacío). */
export function llaveDelEnvio(body: unknown, cabecera: unknown): string | undefined {
  const delCuerpo = body && typeof body === 'object' ? (body as Record<string, unknown>).idempotencyKey : undefined
  return [delCuerpo, cabecera].find((v): v is string => typeof v === 'string' && v.trim() !== '')
}

const texto = (v: unknown, tope = 64) => (typeof v === 'string' && v.trim() !== '' ? v.trim().slice(0, tope) : null)

/**
 * Codex r2 #1: tal cual llegó, como lo guarda el caso del saldo (`refundData.authorizationNumber ?? null`), para que los dos caminos den
 * la MISMA llave aunque el valor traiga espacios.
 */
const talCual = (v: unknown): string | null =>
  typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : null // Codex r3 #1: un objeto no se convierte

/** Lo que pone la Nexgo en la autorización: no es un dato del banco con el que se pueda buscar la operación (Codex r2 #3). */
const esMarcaDeLaNexgo = (v: unknown) => typeof v === 'string' && v.trim().toUpperCase() === 'ANGELPAY_SDK'

export interface EnvioRechazado {
  /** La sucursal de la URL: la que autorizó el permiso y la que usa el servicio (Codex r1 #1), nunca la del token. */
  venueId: string
  body: unknown
  llave: string | undefined
  staffId: string | null
  rechazo: { status: number; message: string; code: string | null }
}

/**
 * Abre el caso si el rechazo es definitivo, la terminal trae algo del banco y el cobro no existe o es una tarjeta que procesó Avoqado.
 * Devuelve si hay caso (abierto ahora o ya existía con esa llave). Un error de la base SE PROPAGA: quien llama contesta 500.
 */
export async function abrirCasoSiLaTerminalYaDevolvio(e: EnvioRechazado): Promise<boolean> {
  if (!RECHAZOS_DEFINITIVOS.has(e.rechazo.status)) return false
  const b = (e.body && typeof e.body === 'object' ? e.body : {}) as Record<string, unknown>
  if (!traeEvidenciaDelBanco(b.authorizationNumber, b.referenceNumber)) return false

  // El id como lo busca el servicio (sin recortar espacios): el del caso del saldo es el `id` del cobro encontrado (Codex r2 #1).
  const originalPaymentId = typeof b.originalPaymentId === 'string' && b.originalPaymentId !== '' ? b.originalPaymentId.slice(0, 64) : null
  const cobro = originalPaymentId
    ? await prisma.payment.findFirst({
        where: { id: originalPaymentId, venueId: e.venueId },
        select: {
          ...TENDER_SEMANTICS_SELECT,
          id: true,
          status: true,
          type: true,
          orderId: true,
          merchantAccountId: true,
          authorizationNumber: true,
          referenceNumber: true,
          order: { select: { orderNumber: true } },
        },
      })
    : null
  if (cobro) {
    if (!laTerminalYaDevolvio(cobro)) return false
    // Codex r2 #2: una tarjeta histórica sin `fundsFlow` cuenta como de Avoqado para los reportes aunque se haya anotado a mano; si
    // tampoco tiene comerciante, no pasó por una terminal.
    if (cobro.fundsFlow == null && cobro.merchantAccountId == null) return false
  }
  // Hace falta algo con qué buscarla en el procesador (Codex r2 #3 y r3 #2): la referencia o una autorización del envío que no sea la
  // marca de la Nexgo, o la autorización o la referencia del cobro encontrado.
  const conQueBuscar =
    texto(b.referenceNumber) != null ||
    (texto(b.authorizationNumber) != null && !esMarcaDeLaNexgo(b.authorizationNumber)) ||
    texto(cobro?.authorizationNumber) != null ||
    texto(cobro?.referenceNumber) != null
  if (!conQueBuscar) return false

  const cents = esCantidadPositivaEnCentavos(b.amount) ? (b.amount as number) : null
  const caso = casoDeReembolsoRechazado({
    venueId: e.venueId,
    originalPaymentId,
    terminalRefundCents: cents,
    montoTalCualLlego: b.amount,
    cobro: {
      encontrado: !!cobro,
      status: cobro?.status ?? null,
      type: cobro?.type ?? null,
      orderId: cobro?.orderId ?? null,
      orderNumber: cobro?.order?.orderNumber ?? null,
    },
    rechazo: { ...e.rechazo, message: e.rechazo.message.slice(0, 300) },
    llaveDelCliente: llaveParaLaHuella(e.llave),
    authorizationNumber: talCual(b.authorizationNumber),
    referenceNumber: talCual(b.referenceNumber),
    processor: texto(b.processor, 40),
    serial: texto(b.blumonSerialNumber, 40),
    staffId: e.staffId,
  })
  const nacieron = await abrirCasos(prisma, [caso])
  // Better Stack vigila «🚨 [Devolución sin registrar]».
  logger.error('🚨 [Devolución sin registrar] La terminal dice que ya devolvió y Avoqado rechazó su registro: caso abierto', {
    venueId: e.venueId,
    originalPaymentId,
    terminalRefundCents: cents,
    rechazo: e.rechazo.status,
    cobroEncontrado: !!cobro,
    yaExistia: nacieron === 0,
  })
  return true
}
