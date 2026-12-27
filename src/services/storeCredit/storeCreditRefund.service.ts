// src/services/storeCredit/storeCreditRefund.service.ts
/**
 * El Reembolso del POS (`POST /mobile/venues/:v/payments/:id/refund`) con el saldo a favor (spec 2026-10-30-saldo-a-favor §4, §5.5):
 * - `refundMethod: 'STORE_CREDIT'` abona lo devuelto al sobre de la clienta elegida (mamá → hija), en la MISMA transacción que la
 *   devolución (`issueRefund` con `aSaldoAFavor`); llave obligatoria;
 * - «Sólo saldo a favor»: con devolución de mercancía u «Otro» y sin defecto, sólo sale como saldo o a su mismo sobre;
 * - una repetición por llave (la app murió tras el commit, reenvía otra cajera) se reconoce bajo el candado del cobro ANTES de toda regla
 *   que pueda cambiar entre el envío y el reenvío, y responde lo mismo (S10, I1: `reglasBajoCandado`).
 * 🔴 Todo rechazo `STORE_CREDIT_` es un 4xx SIN escritura: las apps borran lo pendiente con ese prefijo. Y con destino saldo a favor,
 * todo rechazo del servicio lo trae (S10, I2: `comoRechazoDeSaldo`).
 */
import { Prisma } from '@prisma/client'
import AppError, { BadRequestError, ConflictError } from '@/errors/AppError'
import prisma from '@/utils/prismaClient'
import type { CobroBloqueado, IssueRefundInput } from '../dashboard/refund.dashboard.service'
import { refundPayment, type RefundPaymentInput, type RefundPaymentResult } from '../dashboard/reembolsoEnVariosCobros.service'
import { logAction } from '../dashboard/activity-log.service'
import { aCentavos } from '../shared/repartoDescuento'
import { abonarSaldoAFavorEnTx } from '../giftCards/giftCardLedger'
import { GiftCardError } from '../giftCards/giftCardErrors'
import { sinSaldoAFavorPorque, type CobroParaDevolver, type DevolverCon } from '../tpv/terminalRefundTarget'
import { prepararMediosDeSaldoAFavor, storeCreditAvailable } from './storeCreditTender'
import { saldosAFavorDeReembolsos, type StoreCreditDelReembolso } from './saldoAbonado'
import { rechazarSiLaTerminalEstaDevolviendo, VIGENCIA_MS } from './terminalRefundMarker'
import { comoRechazoDeSaldo } from './rechazoDeSaldo'
import { soloSaldoEfectivo } from './soloSaldoEfectivo'

// La forma y su lector viven en `saldoAbonado.ts` (sin dependencias del núcleo del reembolso: el Cambio también la lee); se re-exportan
// para los lectores de siempre (la lista y el detalle de transacciones del POS).
export { saldosAFavorDeReembolsos, type StoreCreditDelReembolso }

const SIN_LLAVES = 'Pide a Avoqado que active el saldo a favor.'

export type PosRefundInput = Omit<IssueRefundInput, 'refundMethod' | 'aSaldoAFavor'> & {
  refundMethod?: DevolverCon
  /** Con `STORE_CREDIT`: a quién se le abona (no tiene que ser la clienta de la venta). */
  customerId?: string
  /** «Es por defecto»: con «Sólo saldo a favor» deja devolver como se pagó (LFPC art. 92). */
  defective?: boolean
  /** D1: la ruta del POS lo prende para una app publicada que no sabe de «Sólo saldo a favor» (`posSinSoloSaldo.ts`). */
  posSinSoloSaldo?: boolean
  /** hz:801a9cf9:D2: la devolución repartida entre los cobros de la cuenta, como la enseñó la vista previa. */
  parts?: RefundPaymentInput['parts']
  covers?: RefundPaymentInput['covers']
  /** hz:801a9cf9:D2: mandó las devoluciones de la cuenta que vio, y `reglasBajoCandado` (o la puerta del paquete) las compara. */
  vioLasDevoluciones?: boolean
}

/** ¿Puede la cajera escoger «Saldo a favor» para este cobro? El POS lo pinta en gris con `reason` cuando no. */
export function opcionDeSaldoAFavor(cobro: CobroParaDevolver): { available: boolean; reason?: string } {
  if (!storeCreditAvailable()) return { available: false, reason: SIN_LLAVES }
  const motivo = sinSaldoAFavorPorque(cobro)
  return motivo ? { available: false, reason: motivo } : { available: true }
}

/** Motivos que «Sólo saldo a favor» restringe; cobro por error, fraudulento y cuenta cancelada salen libres. */
const MOTIVOS_DE_SOLO_SALDO = new Set<string>(['RETURNED_GOODS', 'OTHER'])

/**
 * «Sólo saldo a favor» (spec §4): con devolución de mercancía u «Otro» y sin defecto, lo único que sale es el saldo a favor, o regresar
 * al mismo sobre lo que se pagó con saldo (Codex r2 h5: si no, una compra pagada con saldo no tendría a dónde devolverse).
 */
export function soloSaldoLoImpide(p: {
  storeCreditOnly: boolean
  reason: string
  defective?: boolean
  refundMethod?: DevolverCon
  pagadoConSaldo: boolean
}): boolean {
  if (!p.storeCreditOnly || p.defective || !MOTIVOS_DE_SOLO_SALDO.has(p.reason)) return false
  if (p.refundMethod === 'STORE_CREDIT') return false
  return !(p.refundMethod === undefined && p.pagadoConSaldo)
}

/**
 * «Sólo saldo a favor» para quien devuelve fuera del POS (Reembolso del panel e `issue_refund` del MCP). Ahí no se puede dar saldo ni
 * marcar «es por defecto» (spec, no-metas), así que es la misma regla, pero el rechazo manda al POS. Sin llaves no restringe.
 */
export async function exigirSoloSaldoFueraDelPos(
  cliente: Pick<Prisma.TransactionClient, 'venueSettings'>,
  p: { venueId: string; reason: string; refundMethod?: DevolverCon; pagadoConSaldo: boolean },
): Promise<void> {
  if (!MOTIVOS_DE_SOLO_SALDO.has(p.reason)) return
  const ajustes = await cliente.venueSettings.findUnique({ where: { venueId: p.venueId }, select: { storeCreditOnly: true } })
  if (
    soloSaldoLoImpide({
      storeCreditOnly: soloSaldoEfectivo(ajustes?.storeCreditOnly),
      reason: p.reason,
      refundMethod: p.refundMethod,
      pagadoConSaldo: p.pagadoConSaldo,
    })
  ) {
    throw new BadRequestError(
      'Este negocio devuelve sólo como saldo a favor. Hazlo desde el POS, donde también puedes marcar que es por defecto.',
      'STORE_CREDIT_ONLY',
    )
  }
}

const cobroParaDevolver = (venueId: string, paymentId: string) =>
  prisma.payment.findFirst({
    where: { id: paymentId, venueId },
    select: {
      method: true,
      source: true,
      externalSource: true,
      tenderSatFormaPago: true,
      fundsFlow: true,
      tenderTypeId: true,
      tenderCountsAsCash: true,
      tenderType: { select: { systemKind: true } },
    },
  })

export async function issuePosRefund(
  input: PosRefundInput,
): Promise<Omit<RefundPaymentResult, 'abono'> & { storeCredit?: StoreCreditDelReembolso }> {
  try {
    return await reembolsoDelPos(input)
  } catch (error) {
    // S10 (I2): con destino saldo a favor, todo rechazo sale con el prefijo `STORE_CREDIT_`; lo demás, exactamente como hoy.
    throw input.refundMethod === 'STORE_CREDIT' ? comoRechazoDeSaldo(error) : error
  }
}

async function reembolsoDelPos(
  input: PosRefundInput,
): Promise<Omit<RefundPaymentResult, 'abono'> & { storeCredit?: StoreCreditDelReembolso }> {
  const { refundMethod, customerId, defective, posSinSoloSaldo, vioLasDevoluciones, ...base } = input
  const aSaldo = refundMethod === 'STORE_CREDIT'
  if (aSaldo && !input.idempotencyKey) {
    throw new BadRequestError(
      'Falta la llave del reembolso a saldo a favor. Actualiza la app e inténtalo de nuevo.',
      'STORE_CREDIT_IDEMPOTENCY_KEY_REQUIRED',
    )
  }
  if (aSaldo && !customerId) {
    throw new GiftCardError('STORE_CREDIT_CUSTOMER_REQUIRED', 'Elige a quién se le abona el saldo a favor.', 400)
  }

  // 🔴 S10 (I1): afuera, sin candado, sólo lo que NO cambia entre el envío y el reenvío: la petición y el medio del cobro (un cobro no
  // cambia de medio). Lo que sí cambia —las llaves, la marca de la terminal, «Sólo saldo a favor»— lo mira el núcleo con el cobro
  // bloqueado y DESPUÉS de reconocer la llave (`reglasBajoCandado`): una repetición siempre contesta lo escrito, nunca un rechazo
  // `STORE_CREDIT_` mientras la primera petición todavía espera el candado y luego abona.
  if (aSaldo) {
    // Repartida, cada cobro se mira bajo el candado: lo pagado con tarjeta de regalo regresa a su tarjeta y lo demás va al sobre.
    const cobro = input.parts ? null : await cobroParaDevolver(input.venueId, input.paymentId)
    const motivo = cobro ? sinSaldoAFavorPorque({ ...cobro, tenderSystemKind: cobro.tenderType?.systemKind ?? null }) : null
    if (motivo) throw new AppError(motivo, 422, true, 'STORE_CREDIT_NOT_ALLOWED')
    // Con el cliente global y FUERA de la transacción de dinero (S1): un P2002 adentro la abortaría entera. Sin llaves no hace falta
    // (el núcleo rechaza con STORE_CREDIT_UNAVAILABLE); un medio oculto que queda sin usar no hace daño (spec §5.1).
    if (storeCreditAvailable()) await prepararMediosDeSaldoAFavor(input.venueId)
  }

  const reglasBajoCandado = async (tx: Prisma.TransactionClient, cobro: CobroBloqueado): Promise<void> => {
    // Las de quien llama van primero (hz:433063d4:D18, la puerta del paquete); antes se perdían en silencio.
    await input.reglasBajoCandado?.(tx, cobro)
    if (aSaldo) {
      if (!storeCreditAvailable()) throw new AppError(SIN_LLAVES, 422, true, 'STORE_CREDIT_UNAVAILABLE')
      // S7: la terminal está devolviendo este cobro (o la raíz de su crédito) al banco → 409 sin escribir.
      await rechazarSiLaTerminalEstaDevolviendo(
        input.venueId,
        input.parts ? { orderId: cobro.original.orderId } : { paymentId: input.paymentId },
        tx,
        vioLasDevoluciones,
      )
      // hz:801a9cf9:D2: otra persona acaba de devolver algo de la cuenta (el asistente a la tarjeta, el panel u otra caja) y esta app no dice
      // si lo vio: la hoja pudo abrirse antes y daría el mismo dinero encima. Lo suyo propio sí lo vio.
      const { orderId } = cobro.original
      if (vioLasDevoluciones || !orderId) return
      const recientes = await tx.payment.count({
        where: {
          venueId: input.venueId,
          orderId,
          type: 'REFUND',
          createdAt: { gt: new Date(Date.now() - VIGENCIA_MS) },
          OR: [{ processedById: null }, { processedById: { not: input.staffId } }],
        },
      })
      if (recientes > 0)
        throw new ConflictError(
          'Otra persona acaba de devolver algo de esta venta. Revisa cuánto queda por devolver; si aún falta, inténtalo en 3 minutos.',
          'STORE_CREDIT_RECENT_REFUND',
        )
      return
    }
    // D1: un POS publicado que no sabe del interruptor (ANDROID/WINDOWS ≤ 95, iOS ≤ 41, o sin cabeceras) no ofrece saldo a favor ni
    // «es por defecto»: devuelve como antes. Las reglas del saldo a favor de arriba siguen igual.
    if (defective || posSinSoloSaldo || !MOTIVOS_DE_SOLO_SALDO.has(input.reason)) return
    const ajustes = await tx.venueSettings.findUnique({ where: { venueId: input.venueId }, select: { storeCreditOnly: true } })
    if (
      soloSaldoLoImpide({
        storeCreditOnly: soloSaldoEfectivo(ajustes?.storeCreditOnly), // D-1: sin llaves no restringe
        reason: input.reason,
        defective,
        refundMethod,
        pagadoConSaldo: cobro.original.tenderSystemKind === 'GIFT_CARD',
      })
    ) {
      throw new BadRequestError(
        'Este negocio devuelve sólo como saldo a favor. Elige Saldo a favor, o marca que es por defecto o cobro por error.',
        'STORE_CREDIT_ONLY',
      )
    }
  }

  const { abono, ...result } = await refundPayment({
    ...base,
    reglasBajoCandado,
    ...(refundMethod === 'STORE_CREDIT'
      ? {
          aSaldoAFavor: {
            customerId: customerId!,
            abonar: async (tx, refundPaymentId, preparado, fila) => {
              // Con sesión siempre hay quien abona; sin ella se cae la transacción en vez de escribir un id vacío en la libreta.
              if (!input.staffId) throw new Error('Reembolso a saldo a favor sin la persona de la sesión')
              const venta = await tx.order.findFirst({ where: { id: fila.orderId, venueId: input.venueId }, select: { orderNumber: true } })
              return abonarSaldoAFavorEnTx(tx, {
                preparado,
                monto: new Prisma.Decimal(fila.montoCents).div(100),
                staffId: input.staffId,
                origen: { orderId: fila.orderId, refundPaymentId },
                folio: venta?.orderNumber ?? refundPaymentId.slice(-6),
                tipo: 'REEMBOLSO',
              })
            },
          },
        }
      : { refundMethod }),
  })
  if (!aSaldo) return result

  // Lo abonado se lee de la libreta: la misma respuesta para el envío y para una repetición (que no trae `abono`).
  const filas = result.refunds?.map(fila => fila.refundId) ?? [result.refundId]
  const abonos = [...(await saldosAFavorDeReembolsos(input.venueId, filas)).values()]
  // Repartida, todos los abonos van al mismo sobre y lo que se dio es la suma. El saldo es el mayor que dejó CUALQUIER fila de esta
  // devolución en ese sobre: si la clienta había pagado con él, esa parte también regresa ahí, sin ser un abono (auditoría r1 #1).
  const saldoFinal =
    abonos.length && result.refunds
      ? await prisma.giftCardActivity.aggregate({
          where: {
            venueId: input.venueId,
            refundPaymentId: { in: filas },
            giftCard: { activities: { some: { operationKey: { in: filas.map(id => `saldo-a-favor:${id}`) } } } },
          },
          _max: { balanceAfter: true },
        })
      : null
  const storeCredit = abonos.length
    ? {
        ...abonos[0],
        amountCents: abonos.reduce((suma, a) => suma + a.amountCents, 0),
        newBalanceCents: saldoFinal?._max.balanceAfter ? aCentavos(saldoFinal._max.balanceAfter) : abonos[0].newBalanceCents,
      }
    : undefined
  if (abono && storeCredit) {
    void logAction({
      staffId: input.staffId ?? null,
      venueId: input.venueId,
      action: 'REFUND_TO_STORE_CREDIT',
      entity: 'Payment',
      entityId: result.refundId,
      data: {
        originalPaymentId: result.originalPaymentId,
        giftCardId: abono.giftCardId,
        customerId: storeCredit.customerId,
        customerName: storeCredit.customerName,
        amount: storeCredit.amountCents / 100, // pesos
        newBalance: storeCredit.newBalanceCents / 100,
        phoneMismatch: storeCredit.phoneMismatch,
        reason: input.reason,
      },
    })
  }
  return { ...result, ...(storeCredit ? { storeCredit } : {}) }
}
