/**
 * hz:801a9cf9:D2: un producto que se pagó entre varios cobros de la misma cuenta se devuelve en UNA devolución, como Square y Shopify.
 *
 * El SERVIDOR reparte: `previewRefund` dice de qué cobro sale cada peso y la pantalla lo enseña; al confirmar, `refundPayment` vuelve a
 * repartir bajo los candados con las MISMAS funciones y, si ya no sale idéntico, 409 `REFUND_SPLIT_CHANGED` sin escribir nada. Cada parte
 * es una fila REFUND de su cobro, escrita por el escritor de siempre (`devolverUnCobroEnTx`): sus reglas, su medio y su caja. Todas en una
 * transacción: o quedan todas o ninguna.
 *
 * Fuera del grupo (se devuelven por donde hoy): la tarjeta de NUESTRA terminal (registrarla aquí no le regresa nada al cliente), lo pagado
 * en línea, lo de una app de reparto y lo pagado con crédito de un Cambio.
 *
 * La tarjeta de la terminal se devuelve primero, en la terminal y por importe, como siempre. Aquí sólo se dice cuáles sirven
 * (`terminalCards`) y, cuando la persona contesta que esa devolución fue por estos productos (`covers`), se reparte lo que falta. Plan: docs/audit/2026-12-25-reembolso-de-un-producto-en-dos-cobros.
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
import { DE_QUE_ENCARGO, encargoDelCobro } from '../shared/cuentaDeEncargo'
import { decidirDestinoDelReembolso, errorDeNoAdmitido } from '../shared/destinoDelReembolso'
import { cubrirRenglones, piezasQueSirven, repartirDevolucion, type ParteDeLaDevolucion } from '../shared/repartirDevolucion'
import { esVentaCerrada } from '../shared/orderBalance'
import { nombreDelPago } from '../shared/nombreDelPago'
import { paymentCountsAsDrawerCash } from '../shared/tenderSemantics'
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

/**
 * Por qué no hay reparto. `NEEDS_TERMINAL`: lo que falta se pagó con tarjeta en la terminal. `ALL_RETURNED`: toda la venta ya se devolvió
 * (la terminal también regresó su inventario) y no queda nada que confirmar.
 */
export type SinReparto = 'NOT_PAID' | 'NEEDS_TERMINAL' | 'NOT_ENOUGH' | 'ALL_RETURNED'

/** Una tarjeta de la terminal de esta cuenta que todavía se puede devolver ahí (`OPEN`), o algo que la terminal ya devolvió (`RETURNED`). */
export interface TarjetaDeLaTerminal {
  paymentId: string
  state: 'OPEN' | 'RETURNED'
  saleCents: number
  tipCents: number
  /** Cabe con lo elegido: se puede abrir, o preguntar «¿Fue por este producto?». Sin caber, una ya devuelta sólo se avisa. */
  fits: boolean
  /** La persona ya dijo que fue por estos productos (venía en `covers` y sirve). */
  covered: boolean
  refundPaymentId?: string
  returnedAt?: string
}

export interface VistaPreviaDelReembolso {
  /** Lo que sale al confirmar: lo elegido menos lo que ya regresó la terminal, más la propina. */
  totalCents: number
  coveredCents: number
  terminalCards: Array<TarjetaDeLaTerminal & { last4: string | null }>
  /**
   * `label`: el nombre propio de la forma de pago, si tiene; sin él, la pantalla traduce `method`. `fromDrawer`: sale de la gaveta y el corte lo
   * descuenta (el efectivo, un vale que el negocio cuenta como efectivo y lo cobrado en la máquina de efectivo, que devuelve la caja). A saldo a
   * favor, nada sale.
   */
  parts: Array<ParteDeLaDevolucion & { method: string; label: string | null; refundToGiftCardBalance: boolean; fromDrawer: boolean }> | null
  reason?: SinReparto
  missingCents?: number
  /** La propina que regresaría con «Incluir propina», y si arranca marcada (sólo al devolver toda la venta que le queda a la cuenta). */
  tipAvailableCents: number
  tipDefault: boolean
}

export type RefundPaymentInput = IssueRefundInput & { parts?: ParteDeLaDevolucion[]; covers?: string[] }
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

/** Lo que la terminal ya devolvió por importe de esta tarjeta y ninguna devolución por productos ha usado. */
function devueltoEnLaTerminal(c: CobroBloqueado, usadas: Set<string>): TarjetaDeLaTerminal[] {
  if (!seDevuelveEnTerminal(c.original) || c.unclassifiedPriorRefundCents > 0) return []
  return c.existingRefunds.flatMap(fila => {
    const datos = (fila.processorData ?? {}) as { refundedItems?: unknown[]; dePaquete?: string }
    const saleCents = Math.abs(aCentavos(fila.amount))
    const deOtraCosa = !!datos.refundedItems?.length || !!datos.dePaquete || Number(fila.reopenedAmount ?? 0) > 0
    if (fila.status !== 'COMPLETED' || saleCents === 0 || usadas.has(fila.id) || deOtraCosa) return []
    return [
      {
        paymentId: c.original.id,
        state: 'RETURNED' as const,
        saleCents,
        tipCents: Math.abs(aCentavos(fila.tipAmount)),
        fits: false,
        covered: false,
        refundPaymentId: fila.id,
        returnedAt: fila.createdAt.toISOString(),
      },
    ]
  })
}

interface Reparto extends Omit<VistaPreviaDelReembolso, 'parts' | 'terminalCards'> {
  parts: ParteDeLaDevolucion[] | null
  terminalCards: TarjetaDeLaTerminal[]
  refundedItems: RefundedItemSnapshot[]
  cobros: Map<string, CobroBloqueado>
}

/** Bloquea la cuenta y TODOS sus cobros (por id), calcula lo que se devuelve y lo reparte. No escribe. */
async function repartirEnTx(
  tx: TxConReintento,
  p: {
    venueId: string
    paymentId: string
    orderId: string
    items: RefundItemInput[]
    conPropina: boolean
    aSaldo: boolean
    covers?: string[]
  },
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
  const cuenta = await tx.order.findUniqueOrThrow({ where: { id: p.orderId }, select: { paymentStatus: true } })
  const cerrada = esVentaCerrada(cuenta.paymentStatus)

  // El cobro abierto primero; los demás, del más viejo al más nuevo.
  const enOrden = [...filas].sort(
    (a, b) =>
      Number(b.id === p.paymentId) - Number(a.id === p.paymentId) ||
      a.createdAt.getTime() - b.createdAt.getTime() ||
      (a.id < b.id ? -1 : 1),
  )
  const aportan: Array<{ paymentId: string; ventaCents: number; propinaCents: number }> = []
  const tarjetas: TarjetaDeLaTerminal[] = []
  const usadas = new Set(
    [...cobros.values()].flatMap(c =>
      c.existingRefunds.flatMap(fila => (fila.processorData as { refundGroup?: RefundGroup } | null)?.refundGroup?.covers ?? []),
    ),
  )
  let enTerminalCents = 0
  for (const { id } of enOrden) {
    const c = cobros.get(id)!
    const como = await comoAporta(tx, p.venueId, c, p.aSaldo)
    const queda = quedaDe(c)
    if (como === 'SI') aportan.push({ paymentId: id, ...queda })
    if (como === 'TERMINAL') enTerminalCents += queda.ventaCents
    if (!cerrada) continue
    tarjetas.push(...devueltoEnLaTerminal(c, usadas))
    // Sólo intacta: así la terminal la devuelve completa, que es lo único que sabe hacer una Nexgo.
    if (como === 'TERMINAL' && c.existingRefunds.length === 0 && c.alreadyRefundedCents === 0 && queda.ventaCents > 0) {
      const { ventaCents: saleCents, propinaCents: tipCents } = queda
      tarjetas.push({ paymentId: id, state: 'OPEN', saleCents, tipCents, fits: false, covered: false })
    }
  }

  // Lo que la persona dijo que ya regresó la terminal, una por una y sólo mientras quepa. Lo demás se calcula sobre lo que FALTA.
  const quedaVentaCents = [...cobros.values()].reduce((suma, c) => suma + quedaDe(c).ventaCents, 0)
  const otrosCents = aportan.reduce((suma, c) => suma + c.ventaCents, 0)
  let faltaCents = ventaCents
  const sirven = () => {
    const piezas = tarjetas.filter(t => !t.covered).map(t => ({ tarjeta: t, cents: t.saleCents, porAbrir: t.state === 'OPEN' }))
    return new Set([...piezasQueSirven({ faltaCents, otrosCents, quedaCents: quedaVentaCents, piezas })].map(x => x.tarjeta))
  }
  for (const id of p.covers ?? []) {
    const tarjeta = tarjetas.find(t => t.refundPaymentId === id && !t.covered)
    if (!tarjeta || !sirven().has(tarjeta)) continue
    tarjeta.covered = tarjeta.fits = true
    faltaCents -= tarjeta.saleCents
  }
  for (const tarjeta of sirven()) tarjeta.fits = true
  if (await pasaDelTopeDelPaqueteEnTx(tx, { venueId: p.venueId, orderId: p.orderId, ventaCents: faltaCents }))
    throw errorDePaquete('PACK_MONEY_RESERVED')

  const conPropina = repartirDevolucion(faltaCents, true, aportan)
  const { parts, faltanCents } = p.conPropina ? conPropina : repartirDevolucion(faltaCents, false, aportan)
  const tipAvailableCents = conPropina.parts.reduce((suma, parte) => suma + parte.tipCents, 0)
  const base = {
    totalCents: faltaCents + (p.conPropina ? tipAvailableCents : 0),
    coveredCents: ventaCents - faltaCents,
    tipAvailableCents,
    tipDefault: tipAvailableCents > 0 && faltaCents >= quedaVentaCents,
    // Por abrir, sólo si sin ella no alcanza. Lo ya devuelto se enseña siempre: si no, el mismo producto podría salir otra vez en efectivo.
    terminalCards: tarjetas.filter(t => t.state === 'RETURNED' || (t.fits && faltanCents > 0)),
    refundedItems,
    cobros,
  }
  // Con la cuenta todavía abierta, una parte que cabe en el cobro abierto es la devolución de siempre; repartirla entre abonos, no.
  const unaSola = parts.length === 1 && parts[0].paymentId === p.paymentId
  if (!cerrada && !unaSola) return { ...base, parts: null, reason: 'NOT_PAID' }
  if (quedaVentaCents === 0) return { ...base, parts: null, reason: 'ALL_RETURNED', terminalCards: [] }
  if (faltanCents > 0) {
    const enLaTerminal = enTerminalCents >= faltanCents || base.terminalCards.some(t => t.state === 'OPEN')
    return { ...base, parts: null, reason: enLaTerminal ? 'NEEDS_TERMINAL' : 'NOT_ENOUGH', missingCents: faltanCents }
  }
  return { ...base, parts }
}

/** La cuenta de un cobro. La de un encargo se devuelve en Encargos: se dice antes de repartir, que en una que debe contestaría otra cosa. */
const cuentaDelCobro = async (venueId: string, paymentId: string, aSaldo: boolean): Promise<string> => {
  const cobro = await prisma.payment.findFirst({
    where: { id: paymentId, venueId },
    select: { orderId: true, order: { select: DE_QUE_ENCARGO } },
  })
  if (!cobro) throw new NotFoundError('Payment not found')
  if (!cobro.orderId) throw new BadRequestError('Original payment is missing an associated order')
  const destino = decidirDestinoDelReembolso({
    entrada: 'PANEL', // ninguna de la terminal llega aquí
    origen: 'ORDINARIO',
    medio: aSaldo ? 'STORE_CREDIT' : undefined,
    esCreditoDeCambio: false,
    esDeEncargo: encargoDelCobro(cobro.order).workOrder?.folio,
  })
  if (!destino.admitido) throw errorDeNoAdmitido(destino)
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
  covers?: string[]
}): Promise<VistaPreviaDelReembolso> {
  const orderId = await cuentaDelCobro(p.venueId, p.paymentId, p.toStoreCredit === true)
  const {
    cobros,
    refundedItems: _renglones,
    parts,
    terminalCards,
    ...vista
  } = await withDeadlockRetry(
    async tx => await repartirEnTx(tx, { ...p, orderId, conPropina: p.includeTip === true, aSaldo: p.toStoreCredit === true }),
    { etiqueta: 'previewRefund', ...ORDER_LOCK_WAIT_BUDGET },
  )
  const numeros = terminalCards.length
    ? await prisma.payment.findMany({
        where: { venueId: p.venueId, id: { in: terminalCards.map(t => t.paymentId) } },
        select: { id: true, maskedPan: true },
        take: terminalCards.length,
      })
    : []
  const last4 = new Map(numeros.map(n => [n.id, n.maskedPan?.slice(-4) ?? null]))
  return {
    ...vista,
    terminalCards: terminalCards.map(t => ({ ...t, last4: last4.get(t.paymentId) ?? null })),
    parts:
      parts?.map(parte => {
        const { original } = cobros.get(parte.paymentId)!
        return {
          ...parte,
          method: original.method,
          label: nombreDelPago(original),
          refundToGiftCardBalance: isGiftCardTenderKind(original.tenderSystemKind),
          fromDrawer: !p.toStoreCredit && (original.cashMachineRef != null || paymentCountsAsDrawerCash(original)),
        }
      }) ?? null,
  }
}

/** La llave de cada fila: la primera lleva la del cliente y las demás una huella de ella (≤ 64 caracteres). */
const llaveDeLaFila = (llave: string, paymentId: string, i: number) => (i === 0 ? llave : operationHash({ llave, paymentId }))

/** Una devolución: la de siempre o, con `parts`, repartida entre los cobros que la vista previa enseñó. */
export async function refundPayment({ parts, covers = [], ...input }: RefundPaymentInput): Promise<RefundPaymentResult> {
  if (!parts && covers.length > 0) throw new BadRequestError('Lo que ya devolvió la terminal se confirma con las partes de lo que falta.')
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
    covers,
    idempotencyKey: undefined,
    permisoConcedido: undefined,
    staffId: undefined, // quien confirma lo que se quedó sin respuesta puede ser otra persona (issueRefund)
  })
  const orderId = await cuentaDelCobro(input.venueId, input.paymentId, input.aSaldoAFavor !== undefined)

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
          covers,
        })
        const cubiertas = reparto.terminalCards.filter(t => t.covered)
        if (!reparto.parts || cubiertas.length !== covers.length || operationHash(reparto.parts) !== operationHash(parts))
          throw cambioElReparto()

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
          ...(covers.length > 0 ? { covers } : {}),
        }
        const renglones = cubrirRenglones(
          reparto.refundedItems,
          parts.map(parte => parte.saleCents),
          reparto.coveredCents,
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
      covers: hecho.grupo.covers,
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
