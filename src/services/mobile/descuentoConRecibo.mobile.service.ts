import type { MotivoDeDescuento } from '../shared/motivoDelDescuento'
import { avisarQueCambioLaCuenta } from '../shared/avisoDeCuentaCambiada'
import { lockExistingOrderForPayment } from '../shared/paymentShiftClaim'
import { logAction } from '../dashboard/activity-log.service'
import { bitacoraDeLaCortesia, compWholeOrderInTransaction } from './comp-item.mobile.service'
import { executeHttpOperation, type HttpOperation, type OperationReply } from './http-operation.mobile.service'
import { applyOrderDiscountInTransaction, datosDeCortesiaDelCatalogo, type OpcionesDelDescuentoDeMesa } from './order.mobile.service'
import { rechazarSiLaMesaEsDeOtro } from './service-charge.mobile.service'

type BeneficioRegresado = {
  loyaltyRefund: { customerId: string; transactionId: string } | null
  stampRefund: { customerId: string; rewardId: string } | null
}

/** Las filas que una cortesía de cuenta retiró y los puntos o premios que regresó, para las referencias del recibo HTTP. */
export const referenciasDeLoRetirado = (retiradas: Array<{ id: string }>, benefits: BeneficioRegresado[]) => [
  ...retiradas.map(d => ({ kind: 'OrderDiscount' as const, id: d.id })),
  ...benefits.flatMap(b => [
    ...(b.loyaltyRefund
      ? [
          { kind: 'Customer' as const, id: b.loyaltyRefund.customerId },
          { kind: 'LoyaltyTransaction' as const, id: b.loyaltyRefund.transactionId },
        ]
      : []),
    ...(b.stampRefund
      ? [
          { kind: 'Customer' as const, id: b.stampRefund.customerId },
          { kind: 'StampReward' as const, id: b.stampRefund.rewardId },
        ]
      : []),
  ]),
]

/**
 * 🔴 hz:a3cf9914:D23 · un registro por toque, como el cargo por servicio (`aplicarCargoConRecibo`). El POST de un descuento del catálogo
 * con `httpOperation` y el reenvío de la cola de ESE toque usan la MISMA llave: el primero aplica y guarda su desenlace en la MISMA
 * transacción; el otro recibe ese desenlace. Lo que pasó después (el GERENTE lo quitó, llegó otra ronda) no se vuelve a decidir.
 *
 * `cola` (sólo el reenvío): `soloSusMesas` = la regla de propiedad de mesa aplica a quien encoló y se lee con la cuenta apartada.
 */
export async function aplicarDescuentoConRecibo(p: {
  venueId: string
  orderId: string
  discountId: string
  staffId: string
  operation: HttpOperation
  puedeRegalar: boolean
  aprobacion?: { porPin?: string }
  motivo: MotivoDeDescuento
  opciones: OpcionesDelDescuentoDeMesa
  cola?: { soloSusMesas: boolean }
}): Promise<OperationReply> {
  const { venueId, orderId, discountId, staffId, cola } = p
  const manifest = { action: 'applyOrderDiscount' as const, refs: { orderId, discountId }, payload: {} }
  const input = { venueId, actorId: staffId, operation: p.operation, manifest, ...(cola ? { deLaCola: true as const } : {}) }
  const reply = await executeHttpOperation(input, async tx => {
    if (cola?.soloSusMesas) {
      await lockExistingOrderForPayment(tx, { venueId, orderId })
      await rechazarSiLaMesaEsDeOtro(tx, venueId, orderId, staffId)
    }
    const r = await applyOrderDiscountInTransaction(
      tx,
      venueId,
      orderId,
      discountId,
      staffId,
      p.puedeRegalar,
      p.aprobacion,
      p.motivo,
      p.opciones,
    )
    const response = {
      status: 200 as const,
      body: {
        success: true as const,
        data: { orderDiscountId: r.row.id, name: r.row.name, amount: Number(r.row.amount), ...r.totals },
      },
    }
    // D13: la cortesía del catálogo sin tope regala los platillos como «Cortesía en la cuenta»: su bitácora, efectos y referencias.
    if (r.cortesia) {
      const benefits = r.cortesia.recorte.benefits ?? []
      return {
        audit: { accion: 'ORDER_COMPED', datos: datosDeCortesiaDelCatalogo({ row: r.row, cortesia: r.cortesia }, discountId) },
        response,
        effects: { discountBenefits: benefits },
        affectedRefs: [
          { kind: 'Order' as const, id: orderId },
          ...r.cortesia.itemIds.map(id => ({ kind: 'OrderItem' as const, id })),
          ...referenciasDeLoRetirado(r.cortesia.recorte.retiradas, benefits),
        ],
      }
    }
    return {
      audit: { accion: 'ORDER_DISCOUNT_APPLIED', datos: { discountId, name: r.row.name, amount: Number(r.row.amount) } },
      response,
      affectedRefs: [
        { kind: 'Order' as const, id: orderId },
        { kind: 'OrderDiscount' as const, id: r.row.id },
      ],
    }
  })
  if (reply.kind === 'TERMINAL' && reply.envelope.outcome === 'APPLIED' && reply.appliedNow && reply.audit) {
    const audit = reply.audit as { accion: string; datos: Parameters<typeof logAction>[0]['data'] }
    avisarQueCambioLaCuenta(venueId, orderId)
    void logAction({ action: audit.accion, entity: 'Order', entityId: orderId, staffId, venueId, data: audit.datos })
  }
  return reply
}

/**
 * 🔴 hz:552def0b:D1 · lo mismo para «Cortesía en la cuenta» (`COMP_ORDER`): el POST de ese toque y su reenvío por la cola comparten recibo. Si
 * un GERENTE la quitó mientras tanto, la cola no la vuelve a dar. La terminal tiene su propia cortesía con el mismo recibo
 * (`cortesiaDeCuentaConRecibo` de `order.tpv.service.ts`). `soloRenglones` (sólo la cola) = lo que veía la caja.
 */
export async function cortesiaDeCuentaConRecibo(p: {
  venueId: string
  orderId: string
  reason: string
  staffId: string
  operation: HttpOperation
  soloRenglones?: string[]
  cola?: { soloSusMesas: boolean }
}): Promise<OperationReply> {
  const { venueId, orderId, staffId, soloRenglones, cola } = p
  const reason = p.reason.trim()
  const manifest = { action: 'compWholeOrder' as const, refs: { orderId }, payload: { reason } }
  const input = { venueId, actorId: staffId, operation: p.operation, manifest, ...(cola ? { deLaCola: true as const } : {}) }
  const reply = await executeHttpOperation(input, async tx => {
    if (cola?.soloSusMesas) {
      await lockExistingOrderForPayment(tx, { venueId, orderId })
      await rechazarSiLaMesaEsDeOtro(tx, venueId, orderId, staffId)
    }
    const r = await compWholeOrderInTransaction(tx, { venueId, orderId, reason, staffId, captureBenefits: true, soloRenglones })
    const benefits = r.recorte.benefits ?? []
    return {
      audit: bitacoraDeLaCortesia({ venueId, orderId, reason, staffId }, r),
      response: {
        status: 200 as const,
        body: { success: true as const, data: { itemsComped: r.items.length, compedAmount: r.compedAmount, reason, ...r.totals } },
      },
      effects: { discountBenefits: benefits },
      affectedRefs: [
        { kind: 'Order' as const, id: orderId },
        ...r.items.map(x => ({ kind: 'OrderItem' as const, id: x.id })),
        ...referenciasDeLoRetirado(r.recorte.retiradas, benefits),
      ],
    }
  })
  if (reply.kind === 'TERMINAL' && reply.envelope.outcome === 'APPLIED' && reply.appliedNow) {
    avisarQueCambioLaCuenta(venueId, orderId)
    void logAction(reply.audit as Parameters<typeof logAction>[0])
  }
  return reply
}
