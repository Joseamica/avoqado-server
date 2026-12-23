import { Prisma } from '@prisma/client'
import { formatInTimeZone } from 'date-fns-tz'
import { BadRequestError, ConflictError, NotFoundError } from '@/errors/AppError'
import { errorDePaquete, pesosSinSigno } from '@/services/creditPacks/erroresDelPaquete'
import { estadoDelPaqueteEnTx, recalcularCasoDelPaqueteEnTx } from '@/services/creditPacks/paqueteEnElFolio'
import { retirarPaqueteEnTx, type ClasesVistas } from '@/services/creditPacks/puertaDelPaquete'
import {
  bloquearCobroParaReembolso,
  exigirDevolucionesVistasEnTx,
  writeRefundInTx,
  type CobroBloqueado,
  type WriteRefundInput,
} from '@/services/dashboard/refund.dashboard.service'
import { bloquearSaldosYComprasPorId } from '@/services/reservation/creditRedemption.service'
import { VIGENCIA_DE_LA_LLAVE_MS } from '@/services/shared/llaveDelDescuentoDeMesa'
import { ORDER_LOCK_WAIT_BUDGET } from '@/services/shared/paymentShiftClaim'
import { pesosACentavos } from '@/services/shared/receiptLayout/prismaAdapter'
import { enqueueRefundPaymentEffectsInTx } from '@/services/tpv/paymentEffects.service'
import { esCobroConTarjeta } from '@/services/tpv/terminalRefundTarget'
import { operationHash } from '@/utils/operationHash'
import prisma from '@/utils/prismaClient'
import { withDeadlockRetry } from '@/utils/serializableRetry'

export interface DevolucionPorFuera {
  venueId: string
  orderId: string
  staffId: string
  idempotencyKey: string
  paymentId: string
  /** Las devoluciones de TODA la cuenta que enseñó la hoja. */
  devolucionesDelFolioVistas: string[]
  receiptNumber: string | null
  description: string | null
  paquetes: Array<{ orderItemId: string; amountCents: number; clasesVistas: ClasesVistas; movimientosVistos: number }>
  loDemasCents: number
  propinaCents: number
}
export type CapturaPorFuera = { captureId: string; refundPaymentIds: string[] }

const SIN_IDENTIFICAR = 'Escribe el número de la devolución o, si el comprobante no lo trae, quién la hizo y cuándo.'

/** Venta y propina por separado, como `issueRefund`: `writeRefundInTx` sólo compara la suma. Dice cuánto cabe. */
function exigirQueCabaEnElCobro(cobro: CobroBloqueado, ventaCents: number, propinaCents: number) {
  const { original, remainingBeforeCents: queda } = cobro
  const ventaQueQueda =
    // Con un histórico sin clasificar no se sabe cuánto de lo devuelto era venta: topa el total.
    cobro.unclassifiedPriorRefundCents > 0
      ? queda
      : Math.min(queda, Math.max(0, pesosACentavos(Number(original.amount)) - cobro.refundedSalesCents))
  const propinaQueQueda = Math.min(queda, Math.max(0, pesosACentavos(Number(original.tipAmount)) - cobro.refundedTipsCents))
  if (ventaCents > ventaQueQueda)
    throw new BadRequestError(`De este cobro sólo quedan $${pesosSinSigno(ventaQueQueda)} de venta por devolver.`)
  if (propinaCents > propinaQueQueda)
    throw new BadRequestError(`De este cobro sólo quedan $${pesosSinSigno(propinaQueQueda)} de propina por devolver.`)
  if (ventaCents + propinaCents > queda) throw new BadRequestError(`De este cobro sólo quedan $${pesosSinSigno(queda)} por devolver.`)
}

/**
 * «Ya se devolvió por fuera» (hz:433063d4:D18, diseño §4.1): anota dinero que YA salió por fuera de Avoqado (el portal del banco, Soporte
 * del procesador, otra terminal) sobre UN cobro con tarjeta. No mueve dinero, así que sirve con la regla rota o el paquete ya retirado, y
 * no aplica «Sólo saldo a favor» ni el gancho de tarjetas de regalo. Todo va en una transacción: un rechazo no deja nada, tampoco su llave.
 *
 * Candados: la cuenta → el cobro → TODOS los saldos de sus paquetes vivos por id → sus compras por id → el turno → el caso de la cuenta
 * (al final como en `writeRefundInTx`: sólo lo toma quien ya tiene la cuenta). Todo se mide antes de retirar y del primer asiento. Hasta
 * dos asientos, cada uno con una forma que ya leen la nota, la factura y el panel: los paquetes por su renglón, y lo demás con la propina
 * por importe. El caso se recalcula UNA vez: a medio camino se cerraría uno que sigue abierto y perdería su plazo y su escalado.
 */
export async function registrarDevolucionPorFuera(p: DevolucionPorFuera): Promise<CapturaPorFuera> {
  const { venueId, orderId, paymentId, staffId, paquetes, loDemasCents, propinaCents } = p
  const cuenta = { venueId, orderId }
  const receiptNumber = p.receiptNumber?.toUpperCase().replace(/[^A-Z0-9]/g, '') || null
  const description = p.description?.trim() || null
  const orderItemIds = paquetes.map(x => x.orderItemId)
  const paquetesCents = paquetes.reduce((s, x) => s + x.amountCents, 0)
  if (new Set(orderItemIds).size !== orderItemIds.length) throw new BadRequestError('El comprobante repite un paquete.')
  if (!receiptNumber && !description) throw new BadRequestError(SIN_IDENTIFICAR)
  if (paquetesCents + loDemasCents + propinaCents <= 0) throw new BadRequestError('Escribe cuánto se devolvió.')

  const [venue, delFolio] = await Promise.all([
    prisma.venue.findUniqueOrThrow({ where: { id: venueId }, select: { organizationId: true, timezone: true } }),
    prisma.payment.findFirst({ where: { ...cuenta, id: paymentId }, select: { id: true } }),
  ])
  if (!delFolio) throw new NotFoundError('Este cobro no es de la cuenta del paquete')
  const llave = {
    organizationId: venue.organizationId,
    actorStaffId: staffId,
    endpoint: `POST /venues/${venueId}/orders/${orderId}/credit-packs/external-refund`,
    idempotencyKey: p.idempotencyKey,
  }
  const requestHash = operationHash(p)

  return withDeadlockRetry(
    async tx => {
      const cobro = await bloquearCobroParaReembolso(tx, { venueId, paymentId, expectedOrderId: orderId })
      // Un reenvío recibe la captura guardada. Con la cuenta bloqueada, dos envíos a la vez de la misma llave también.
      const previa = await tx.idempotencyRequest.findUnique({ where: { organizationId_actorStaffId_endpoint_idempotencyKey: llave } })
      if (previa) {
        if (previa.requestHash !== requestHash)
          throw new ConflictError('La llave de idempotencia ya pertenece a otra operación', 'IDEMPOTENCY_KEY_REUSED')
        return previa.responseBody as CapturaPorFuera
      }

      // ── Todo se revisa antes de escribir ──
      if (!esCobroConTarjeta(cobro.original)) throw errorDePaquete('PACK_EXTERNAL_CARD_ONLY')
      // El mismo comprobante dice más que «se registró otra devolución»: va antes, también con una hoja vieja. Se busca en TODO el folio, no
      // sólo en este cobro (la llave de la base): dos cobros con la misma tarjeta se confunden. El candado de la cuenta forma a los dos envíos.
      const repetida =
        receiptNumber && (await tx.externalRefundCapture.findFirst({ where: { ...cuenta, receiptNumber }, orderBy: { createdAt: 'asc' } }))
      if (repetida) {
        const quien = await tx.staff.findUnique({ where: { id: repetida.staffId }, select: { firstName: true, lastName: true } })
        throw errorDePaquete('PACK_EXTERNAL_DUPLICATE', {
          quién: [quien?.firstName, quien?.lastName].filter(Boolean).join(' ') || 'otra persona',
          'hh:mm': formatInTimeZone(repetida.createdAt, venue.timezone, 'HH:mm'),
        })
      }
      await exigirDevolucionesVistasEnTx(tx, { ...cuenta, devolucionesDelFolioVistas: p.devolucionesDelFolioVistas })

      const estado = await estadoDelPaqueteEnTx(tx, cuenta)
      const capturados = paquetes.flatMap(x => {
        const renglon = estado?.renglones.find(r => r.orderItemId === x.orderItemId)
        return renglon ? [{ ...x, renglon }] : []
      })
      if (!estado || capturados.length !== paquetes.length) throw new NotFoundError('Este folio no tiene ese paquete')
      // Un folio sin pagar no pasa por aquí, tampoco sólo con «Lo demás»: devolver un abono sigue su vía de hoy y vuelve a deberse.
      const porEntregar = capturados.length > 0 ? capturados.map(x => x.renglon) : estado.renglones
      if (porEntregar.some(r => !r.compra && !r.retenido)) throw errorDePaquete('PACK_NOT_PAID')
      for (const { amountCents, renglon } of capturados) {
        const queda = Math.max(0, renglon.totalCents - renglon.devueltoPorLaPuertaCents)
        if (amountCents > queda) throw errorDePaquete('PACK_OVER_LINE', { n: pesosSinSigno(queda) })
      }
      exigirQueCabaEnElCobro(cobro, paquetesCents + loDemasCents, propinaCents)

      // ── Retirar ── los candados de todos los paquetes en un solo lote; uno ya devuelto sólo asienta.
      const vivos = capturados.filter(x => x.renglon.compra?.status !== 'REFUNDED')
      const compras = vivos.flatMap(x => x.renglon.compra?.id ?? [])
      const saldos = await tx.creditPackPurchase.findMany({
        where: { id: { in: compras } },
        select: { itemBalances: { select: { id: true } } },
        take: compras.length,
      })
      await bloquearSaldosYComprasPorId(
        tx,
        saldos.flatMap(c => c.itemBalances.map(b => b.id)),
      )
      for (const { orderItemId, amountCents, clasesVistas, movimientosVistos } of vivos)
        await retirarPaqueteEnTx(tx, {
          ...cuenta,
          orderItemId,
          origen: 'POR_FUERA',
          staffId,
          importeCents: amountCents,
          clasesVistas,
          movimientosVistos,
          faltanteVistoCents: null,
          yaBloqueados: true,
        })

      // ── Asentar ──
      const note = `Ya se devolvió por fuera · ${receiptNumber ? `comprobante ${receiptNumber}` : description}`
      /** Sin `bloqueado` a propósito: el escritor vuelve a bloquear y leer el cobro, así el segundo asiento ya cuenta el primero. */
      const asentar = async (a: Pick<WriteRefundInput, 'salesRefundCents' | 'tipRefundCents' | 'refundedItems'>) => {
        const { refundPaymentId, saldoReabierto } = await writeRefundInTx(tx, {
          ...a,
          originalPaymentId: paymentId,
          venueId,
          reason: 'RETURNED_GOODS',
          note,
          staffId,
          tenderCommission: 'NONE',
          shift: 'CLAIM_LIVE',
          provenance: 'MANUAL',
          dePuerta: true,
          sinRecalcularPaquete: true,
        })
        await enqueueRefundPaymentEffectsInTx(tx, refundPaymentId, paymentId)
        await tx.activityLog.create({
          data: {
            venueId,
            staffId,
            action: 'REFUND_CREATED',
            entity: 'Payment',
            entityId: refundPaymentId,
            data: {
              amount: (a.salesRefundCents + a.tipRefundCents) / 100, // pesos
              reason: 'RETURNED_GOODS',
              originalPaymentId: paymentId,
              note,
              source: 'EXTERNAL_REFUND',
            },
          },
        })
        // D19, como `issueRefund`: la cuenta todavía debía y lo devuelto por importe vuelve a deberse. Sin la sesión de vales: un folio de la
        // tienda nunca nace de una.
        if (saldoReabierto)
          await tx.activityLog.create({
            data: {
              venueId,
              staffId,
              action: 'ORDER_BALANCE_REOPENED_BY_REFUND',
              entity: 'Order',
              entityId: orderId,
              data: {
                refundPaymentId,
                reopenedAmount: saldoReabierto.reopenedAmount.toNumber(), // pesos
                reopenedTipAmount: saldoReabierto.reopenedTipAmount.toNumber(),
                source: 'EXTERNAL_REFUND',
              },
            },
          })
        return refundPaymentId
      }
      const refundPaymentIds: string[] = []
      if (paquetesCents > 0) {
        const refundedItems = capturados.map(({ orderItemId, amountCents, renglon }) => ({
          orderItemId,
          quantity: 1, // la regla de la unidad la aplica `writeRefundInTx`
          amountCents,
          amount: amountCents / 100,
          productName: renglon.name,
          productId: null,
        }))
        refundPaymentIds.push(await asentar({ salesRefundCents: paquetesCents, tipRefundCents: 0, refundedItems }))
      }
      if (loDemasCents + propinaCents > 0)
        refundPaymentIds.push(await asentar({ salesRefundCents: loDemasCents, tipRefundCents: propinaCents, refundedItems: [] }))
      const { id: captureId } = await tx.externalRefundCapture.create({
        data: { ...cuenta, originalPaymentId: paymentId, receiptNumber, description, staffId, refundPaymentIds },
        select: { id: true },
      })

      await recalcularCasoDelPaqueteEnTx(tx, { ...cuenta, motivo: note, staffId })
      const captura: CapturaPorFuera = { captureId, refundPaymentIds }
      await tx.idempotencyRequest.create({
        data: {
          ...llave,
          requestHash,
          responseStatus: 201,
          responseBody: captura satisfies Prisma.InputJsonValue,
          expiresAt: new Date(Date.now() + VIGENCIA_DE_LA_LLAVE_MS),
        },
      })
      return captura
    },
    { etiqueta: 'registrarDevolucionPorFuera', ...ORDER_LOCK_WAIT_BUDGET },
  )
}
