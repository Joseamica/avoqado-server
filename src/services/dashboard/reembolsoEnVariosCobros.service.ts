/**
 * hz:801a9cf9:D2: un producto que se pagó entre varios cobros de la misma cuenta se devuelve en UNA devolución, como Square y Shopify.
 *
 * El SERVIDOR reparte: `previewRefund` dice de qué cobro sale cada peso y la pantalla lo enseña; al confirmar, `refundPayment` vuelve a
 * repartir bajo los candados con las MISMAS funciones y, si ya no sale idéntico, 409 `REFUND_SPLIT_CHANGED` sin escribir nada. Cada parte
 * es una fila REFUND de su cobro, escrita por el escritor de siempre (`devolverUnCobroEnTx`): sus reglas, su medio y su caja. Todas en una
 * transacción: o quedan todas o ninguna.
 *
 * Fuera del grupo (se devuelven por donde hoy): la tarjeta de NUESTRA terminal (registrarla aquí no le regresa nada al cliente), lo pagado
 * en línea, lo de una app de reparto y lo pagado con crédito de un Cambio. Plan: docs/audit/2026-12-25-reembolso-de-un-producto-en-dos-cobros.
 */
import { PaymentSource, PaymentType, type Prisma } from '@prisma/client'
import AppError, { BadRequestError, ConflictError, NotFoundError } from '@/errors/AppError'
import prisma from '@/utils/prismaClient'
import { operationHash } from '@/utils/operationHash'
import { withDeadlockRetry, type TxConReintento } from '@/utils/serializableRetry'
import { ORDER_LOCK_WAIT_BUDGET, lockExistingOrderForPayment } from '../shared/paymentShiftClaim'
import { aCentavos } from '../shared/repartoDescuento'
import { cajaDelCobroDeLaPeticion } from '../shared/cajaDelCobro'
import { cajaParaDevolverEnTx } from '../shared/cashDrawerPosting'
import { repartirDevolucion, repartirRenglones, type ParteDeLaDevolucion } from '../shared/repartirDevolucion'
import { esVentaCerrada } from '../shared/orderBalance'
import { nombreDelPago } from '../shared/nombreDelPago'
import { TOPES_POR_ORDEN } from '../fiscal/librosDeOrdenes'
import { bloquearSobresDelReembolsoEnTx } from '../giftCards/giftCardCancel.service'
import { isGiftCardTenderKind } from '../giftCards/giftCardTender'
import { prepararSobreDeSaldoAFavorEnTx } from '../giftCards/giftCardLedger'
import { isExchangeCreditTenderKind } from '../exchanges/exchangePredicates'
import { isReservationPrepaymentTenderKind } from '../reservation/reservationPrepaymentPredicates'
import { assertCardRefundGoesThroughOnlineOrders } from '../online-ordering/card/guards'
import { pasaDelTopeDelPaqueteEnTx } from '../creditPacks/paqueteEnElFolio'
import { errorDePaquete } from '../creditPacks/erroresDelPaquete'
import { tomarCandadoPrimerSobreSiHaceFaltaEnTx } from '../storeCredit/primerSobreLock'
import { seCobroEnLinea, seDevuelveEnTerminal, sinSaldoAFavorPorque } from '../tpv/terminalRefundTarget'
import {
  articulosADevolverEnTx,
  bloquearCobroParaReembolso,
  devolverUnCobroEnTx,
  issueRefund,
  trasDevolverUnCobro,
  type CobroBloqueado,
  type IssueRefundInput,
  type IssueRefundResult,
  type RefundGroup,
  type RefundItemInput,
  type RefundTransactionResult,
  type RefundedItemSnapshot,
} from './refund.dashboard.service'

/** Por qué no hay reparto. `NEEDS_TERMINAL`: lo que falta se pagó con tarjeta en la terminal. */
export type SinReparto = 'NOT_PAID' | 'NEEDS_TERMINAL' | 'NOT_ENOUGH'

export interface VistaPreviaDelReembolso {
  totalCents: number
  /** `label`: el nombre propio de la forma de pago, si tiene; sin él, la pantalla traduce `method`. */
  parts: Array<ParteDeLaDevolucion & { method: string; label: string | null; refundToGiftCardBalance: boolean }> | null
  reason?: SinReparto
  missingCents?: number
  /** La propina que regresaría con «Incluir propina», y si arranca marcada (sólo al devolver toda la venta que le queda a la cuenta). */
  tipAvailableCents: number
  tipDefault: boolean
}

export type RefundPaymentInput = IssueRefundInput & { parts?: ParteDeLaDevolucion[] }
export type RefundPaymentResult = IssueRefundResult & {
  /** Sólo en una devolución repartida: la fila de cada cobro. */
  refunds?: Array<{ refundId: string; originalPaymentId: string; amount: number }>
}

const pesos = (cents: number) => cents / 100
const noNegativo = (cents: number) => Math.max(0, cents)
const cambioElReparto = () =>
  new ConflictError('Lo que queda por devolver cambió. Revisa las cantidades y confirma otra vez.', 'REFUND_SPLIT_CHANGED')

/** Lo que le queda por devolver a un cobro bloqueado, con los topes del escritor. */
function quedaDe(c: CobroBloqueado): { ventaCents: number; propinaCents: number } {
  const ventaCents = Math.min(c.remainingBeforeCents, noNegativo(aCentavos(c.original.amount) - c.refundedSalesCents))
  return {
    ventaCents,
    propinaCents: Math.min(c.remainingBeforeCents - ventaCents, noNegativo(aCentavos(c.original.tipAmount) - c.refundedTipsCents)),
  }
}

/** ¿Este cobro puede ser una parte? `TERMINAL` = sólo se devuelve en la terminal; `NO` = se devuelve por otro lado, o no se sabe cuánto. */
async function comoAporta(
  tx: Prisma.TransactionClient,
  venueId: string,
  c: CobroBloqueado,
  aSaldo: boolean,
): Promise<'SI' | 'TERMINAL' | 'NO'> {
  const { original } = c
  if (c.unclassifiedPriorRefundCents > 0) return 'NO'
  if (isExchangeCreditTenderKind(original.tenderSystemKind) || isReservationPrepaymentTenderKind(original.tenderSystemKind)) return 'NO'
  if (original.source === PaymentSource.DELIVERY_PLATFORM || seCobroEnLinea(original)) return 'NO'
  try {
    await assertCardRefundGoesThroughOnlineOrders(tx, {
      venueId,
      paymentId: original.id,
      payment: { orderId: original.orderId, processorId: original.processorId ?? null },
    })
  } catch (error) {
    if (error instanceof AppError) return 'NO'
    throw error
  }
  // A saldo a favor no se le regresa nada a la tarjeta: también entra. Lo pagado con tarjeta de regalo vuelve a su tarjeta.
  if (aSaldo) return isGiftCardTenderKind(original.tenderSystemKind) || sinSaldoAFavorPorque(original) === null ? 'SI' : 'NO'
  return seDevuelveEnTerminal(original) ? 'TERMINAL' : 'SI'
}

interface Reparto extends Omit<VistaPreviaDelReembolso, 'parts'> {
  parts: ParteDeLaDevolucion[] | null
  refundedItems: RefundedItemSnapshot[]
  cobros: Map<string, CobroBloqueado>
}

/** Bloquea la cuenta y TODOS sus cobros (por id), calcula lo que se devuelve y lo reparte. No escribe. */
async function repartirEnTx(
  tx: TxConReintento,
  p: { venueId: string; paymentId: string; orderId: string; items: RefundItemInput[]; conPropina: boolean; aSaldo: boolean },
): Promise<Reparto> {
  if (!(await lockExistingOrderForPayment(tx, { venueId: p.venueId, orderId: p.orderId }))) throw cambioElReparto()
  const filas = await tx.payment.findMany({
    // `type` es NULL en cobros viejos: un `not` a secas los dejaría fuera.
    where: {
      venueId: p.venueId,
      orderId: p.orderId,
      status: 'COMPLETED',
      OR: [{ type: null }, { type: { not: PaymentType.REFUND } }],
    },
    select: { id: true, createdAt: true },
    orderBy: { id: 'asc' },
    take: TOPES_POR_ORDEN.movimientos,
  })
  const cobros = new Map<string, CobroBloqueado>()
  for (const { id } of filas) {
    cobros.set(id, await bloquearCobroParaReembolso(tx, { venueId: p.venueId, paymentId: id, expectedOrderId: p.orderId }))
  }
  const abierto = cobros.get(p.paymentId)
  if (!abierto) throw cambioElReparto()
  const refundedItems = await articulosADevolverEnTx(tx, {
    venueId: p.venueId,
    original: abierto.original,
    items: p.items,
    ventaCents: [...cobros.values()].reduce((suma, c) => suma + aCentavos(c.original.amount), 0),
  })
  const ventaCents = refundedItems.reduce((suma, i) => suma + i.amountCents + (i.serviceChargeCents ?? 0), 0)
  if (ventaCents <= 0) throw new BadRequestError('El monto a devolver debe ser mayor que cero.')
  if (await pasaDelTopeDelPaqueteEnTx(tx, { venueId: p.venueId, orderId: p.orderId, ventaCents }))
    throw errorDePaquete('PACK_MONEY_RESERVED')

  // El cobro abierto primero; los demás, del más viejo al más nuevo.
  const enOrden = [...filas].sort(
    (a, b) =>
      Number(b.id === p.paymentId) - Number(a.id === p.paymentId) ||
      a.createdAt.getTime() - b.createdAt.getTime() ||
      (a.id < b.id ? -1 : 1),
  )
  const aportan: Array<{ paymentId: string; ventaCents: number; propinaCents: number }> = []
  let enTerminalCents = 0
  for (const { id } of enOrden) {
    const c = cobros.get(id)!
    const como = await comoAporta(tx, p.venueId, c, p.aSaldo)
    if (como === 'SI') aportan.push({ paymentId: id, ...quedaDe(c) })
    else if (como === 'TERMINAL') enTerminalCents += quedaDe(c).ventaCents
  }
  const conPropina = repartirDevolucion(ventaCents, true, aportan)
  const { parts, faltanCents } = p.conPropina ? conPropina : repartirDevolucion(ventaCents, false, aportan)
  const tipAvailableCents = conPropina.parts.reduce((suma, parte) => suma + parte.tipCents, 0)
  const quedaVentaCents = [...cobros.values()].reduce((suma, c) => suma + quedaDe(c).ventaCents, 0)
  const base = {
    totalCents: ventaCents + (p.conPropina ? tipAvailableCents : 0),
    tipAvailableCents,
    tipDefault: tipAvailableCents > 0 && ventaCents >= quedaVentaCents,
    refundedItems,
    cobros,
  }
  const cuenta = await tx.order.findUniqueOrThrow({ where: { id: p.orderId }, select: { paymentStatus: true } })
  // Con la cuenta todavía abierta, una parte que cabe en el cobro abierto es la devolución de siempre; repartirla entre abonos, no.
  const unaSola = parts.length === 1 && parts[0].paymentId === p.paymentId
  if (!esVentaCerrada(cuenta.paymentStatus) && !unaSola) return { ...base, parts: null, reason: 'NOT_PAID' }
  if (faltanCents > 0) {
    return { ...base, parts: null, reason: enTerminalCents >= faltanCents ? 'NEEDS_TERMINAL' : 'NOT_ENOUGH', missingCents: faltanCents }
  }
  return { ...base, parts }
}

const cuentaDelCobro = async (venueId: string, paymentId: string): Promise<string> => {
  const cobro = await prisma.payment.findFirst({ where: { id: paymentId, venueId }, select: { orderId: true } })
  if (!cobro) throw new NotFoundError('Payment not found')
  if (!cobro.orderId) throw new BadRequestError('Original payment is missing an associated order')
  return cobro.orderId
}

/**
 * De qué cobros saldría esta devolución. No escribe.
 * ponytail: lee bajo los mismos candados que el escritor (milisegundos, sin escribir) para que las dos no puedan diferir; si una cuenta
 * muy movida lo resintiera, una lectura sin candados basta: al confirmar se vuelve a calcular.
 */
export async function previewRefund(p: {
  venueId: string
  paymentId: string
  items: RefundItemInput[]
  includeTip?: boolean
  toStoreCredit?: boolean
}): Promise<VistaPreviaDelReembolso> {
  const orderId = await cuentaDelCobro(p.venueId, p.paymentId)
  const {
    cobros,
    refundedItems: _renglones,
    parts,
    ...vista
  } = await withDeadlockRetry(
    async tx => await repartirEnTx(tx, { ...p, orderId, conPropina: p.includeTip === true, aSaldo: p.toStoreCredit === true }),
    { etiqueta: 'previewRefund', ...ORDER_LOCK_WAIT_BUDGET },
  )
  return {
    ...vista,
    parts:
      parts?.map(parte => {
        const { original } = cobros.get(parte.paymentId)!
        return {
          ...parte,
          method: original.method,
          label: nombreDelPago(original),
          refundToGiftCardBalance: isGiftCardTenderKind(original.tenderSystemKind),
        }
      }) ?? null,
  }
}

/** La llave de cada fila: la primera lleva la del cliente y las demás una huella de ella (≤ 64 caracteres). */
const llaveDeLaFila = (llave: string, paymentId: string, i: number) => (i === 0 ? llave : operationHash({ llave, paymentId }))

/** Una devolución: la de siempre o, con `parts`, repartida entre los cobros que la vista previa enseñó. */
export async function refundPayment({ parts, ...input }: RefundPaymentInput): Promise<RefundPaymentResult> {
  if (!parts) return issueRefund(input)
  const items = input.items
  if (!items?.length || parts.length === 0) throw new BadRequestError('Una devolución repartida lleva productos y sus partes.')
  if (!input.idempotencyKey || !/^[A-Za-z0-9_-]{8,64}$/.test(input.idempotencyKey)) {
    throw new BadRequestError('Falta la llave de la devolución. Actualiza la app e inténtalo de nuevo.')
  }
  if (input.refundMethod !== undefined) throw new BadRequestError('Una devolución repartida sale por el medio de cada cobro.')
  if (!input.reason) throw new BadRequestError('Refund reason is required')
  const llave = input.idempotencyKey
  const requestHash = operationHash({
    ...input,
    parts,
    idempotencyKey: undefined,
    permisoConcedido: undefined,
    ...(input.aSaldoAFavor ? { staffId: undefined } : {}),
  })
  const orderId = await cuentaDelCobro(input.venueId, input.paymentId)

  /** El reenvío contesta lo que ya se escribió, venga de donde venga la primera fila. */
  const yaHecho = async (db: Pick<Prisma.TransactionClient, 'payment'>): Promise<RefundPaymentResult | null> => {
    const llaves = parts.map((parte, i) => llaveDeLaFila(llave, parte.paymentId, i))
    const filas = await db.payment.findMany({
      where: { venueId: input.venueId, idempotencyKey: { in: llaves } },
      select: { id: true, idempotencyKey: true, amount: true, tipAmount: true, processorData: true },
      take: llaves.length,
    })
    const primera = filas.find(f => f.idempotencyKey === llave)
    if (!primera) return null
    const datos = primera.processorData as { refundGroup?: RefundGroup; idempotencyRequestHash?: string } | null
    if (datos?.refundGroup?.routePaymentId !== input.paymentId || datos.idempotencyRequestHash !== requestHash) {
      throw new ConflictError('La llave de idempotencia ya pertenece a otra operación', 'IDEMPOTENCY_KEY_REUSED')
    }
    const porLlave = new Map(filas.map(f => [f.idempotencyKey, f]))
    return respuesta(
      datos.refundGroup,
      parts.map((parte, i) => ({
        refundId: porLlave.get(llaves[i])!.id,
        originalPaymentId: parte.paymentId,
        amount: pesos(parte.saleCents + parte.tipCents),
      })),
    )
  }
  const respuesta = (grupo: RefundGroup, refunds: NonNullable<RefundPaymentResult['refunds']>): RefundPaymentResult => ({
    refundId: refunds[0].refundId,
    originalPaymentId: grupo.routePaymentId,
    amount: pesos(grupo.totalCents),
    remainingRefundable: pesos(grupo.routeRemainingAfterCents),
    status: 'COMPLETED',
    refunds,
  })
  const previo = await yaHecho(prisma)
  if (previo) return previo

  let hecho:
    | { repetido: RefundPaymentResult }
    | { grupo: RefundGroup; filas: Array<{ input: IssueRefundInput; result: RefundTransactionResult }> }
  try {
    hecho = await withDeadlockRetry(
      async tx => {
        // El orden de siempre, con todo lo de todas las partes por delante: primer-sobre → Order → cobros → sobres → gavetas → turno.
        if (input.aSaldoAFavor) await tomarCandadoPrimerSobreSiHaceFaltaEnTx(tx, input.venueId)
        const conPropina = parts.some(parte => parte.tipCents > 0)
        if (!(await lockExistingOrderForPayment(tx, { venueId: input.venueId, orderId }))) throw cambioElReparto()
        const repetido = await yaHecho(tx)
        if (repetido) return { repetido }
        const reparto = await repartirEnTx(tx, {
          venueId: input.venueId,
          paymentId: input.paymentId,
          orderId,
          items,
          conPropina,
          aSaldo: input.aSaldoAFavor !== undefined,
        })
        if (!reparto.parts || operationHash(reparto.parts) !== operationHash(parts)) throw cambioElReparto()

        const deRegalo = parts.filter(parte => isGiftCardTenderKind(reparto.cobros.get(parte.paymentId)!.original.tenderSystemKind))
        if (deRegalo.length > 0) {
          await bloquearSobresDelReembolsoEnTx(tx, { venueId: input.venueId, originalPaymentId: deRegalo.map(parte => parte.paymentId) })
        }
        if (input.aSaldoAFavor)
          await prepararSobreDeSaldoAFavorEnTx(tx, { venueId: input.venueId, customerId: input.aSaldoAFavor.customerId })
        else
          await apartarGavetas(
            tx,
            input.venueId,
            parts.map(parte => reparto.cobros.get(parte.paymentId)!),
          )

        const abierto = reparto.cobros.get(input.paymentId)!
        const delAbierto = parts.find(parte => parte.paymentId === input.paymentId)
        const grupo: RefundGroup = {
          routePaymentId: input.paymentId,
          totalCents: reparto.totalCents,
          routeRemainingAfterCents: noNegativo(
            abierto.remainingBeforeCents - (delAbierto ? delAbierto.saleCents + delAbierto.tipCents : 0),
          ),
          parts,
        }
        const renglones = repartirRenglones(
          reparto.refundedItems,
          parts.map(parte => parte.saleCents),
        )
        const filas: Array<{ input: IssueRefundInput; result: RefundTransactionResult }> = []
        for (const [i, parte] of parts.entries()) {
          const { original } = reparto.cobros.get(parte.paymentId)!
          const suya: IssueRefundInput = {
            ...input,
            paymentId: parte.paymentId,
            tipRefundCents: parte.tipCents,
            idempotencyKey: llaveDeLaFila(llave, parte.paymentId, i),
            // Lo pagado con tarjeta de regalo regresa a su tarjeta, nunca a un saldo nuevo.
            ...(isGiftCardTenderKind(original.tenderSystemKind) ? { aSaldoAFavor: undefined } : {}),
          }
          const result = await devolverUnCobroEnTx(tx, suya, {
            hasItems: true,
            requestHash,
            originalOrder: { orderId, processorId: original.processorId ?? null },
            raizPrevista: null,
            existingAttempt: async () => null,
            parte: { refundedItems: renglones[i], refundGroup: grupo },
          })
          if ('replayResult' in result) throw cambioElReparto()
          filas.push({ input: suya, result })
        }
        return { grupo, filas }
      },
      { etiqueta: 'refundPayment', ...ORDER_LOCK_WAIT_BUDGET },
    )
  } catch (error) {
    if ((error as { code?: string })?.code === 'P2002') {
      const ganador = await yaHecho(prisma)
      if (ganador) return ganador
    }
    throw error
  }
  if ('repetido' in hecho) return hecho.repetido

  const refunds: NonNullable<RefundPaymentResult['refunds']> = []
  let abono: IssueRefundResult['abono']
  for (const [i, fila] of hecho.filas.entries()) {
    const {
      abono: suyo,
      refundId,
      originalPaymentId,
      amount,
    } = await trasDevolverUnCobro(fila.input, fila.result, {
      totalCents: hecho.grupo.totalCents,
      parts,
      renglones: new Set(hecho.filas.flatMap(f => f.result.refundedItems.map(item => item.orderItemId))).size,
      anota: i === 0,
    })
    refunds.push({ refundId, originalPaymentId, amount })
    abono = suyo ?? abono
  }
  return { ...respuesta(hecho.grupo, refunds), ...(abono ? { abono } : {}) }
}

/** Las gavetas de las partes que sacan billetes por una venta de la máquina de efectivo, todas antes del primer turno y en un solo orden. */
async function apartarGavetas(tx: Prisma.TransactionClient, venueId: string, cobros: CobroBloqueado[]): Promise<void> {
  const cajas = new Map<string, Awaited<ReturnType<typeof cajaDelCobroDeLaPeticion>>>()
  for (const { original } of cobros) {
    if (!original.cashMachineRef) continue
    const caja = await cajaDelCobroDeLaPeticion(tx, venueId, { pagoOriginalId: original.id })
    cajas.set(JSON.stringify(caja), caja)
  }
  for (const llave of [...cajas.keys()].sort()) await cajaParaDevolverEnTx(tx, venueId, cajas.get(llave)!)
}
