import { Prisma, type HybridPaymentPeriod } from '@prisma/client'
import { fromStripeAmount } from '@/services/payments/providers/money'
import type { CasoNuevo } from './abrirCasos'

/** Caso de dinero: se cobró un plan v2 y ese dinero hoy no respalda un plan, o una devolución suya no se completó. */
export const CATEGORIA_FACTURA_SIN_ENTREGAR = 'PLAN_FACTURA_PAGADA_SIN_ENTREGAR'

/** La llave de una factura que nunca se entregó: la entrega, el corte y el conciliador dejan un solo caso, en cualquier orden. */
export const llaveDeLaFactura = (invoiceId: string) => `factura-pagada-sin-entregar:${invoiceId}`

type DineroDelPeriodo = Pick<HybridPaymentPeriod, 'revertidoAt' | 'fundedAmount' | 'refundedAmount' | 'disputed'>

/** Lo que Avoqado tiene de la factura. En disputa, nada: lo tiene el banco. */
const conAvoqado = (p: DineroDelPeriodo) => (p.disputed ? new Prisma.Decimal(0) : p.fundedAmount.sub(p.refundedAmount))

/**
 * B4 P6: la ÚNICA regla de «esta factura pagada no respalda un plan v2». Compara lo que su periodo decía antes (`null`: nunca se había
 * entregado) con lo que la entrega acaba de escribir y da la llave de su caso, o `null` si no hay caso. Cada evidencia es su propio caso,
 * con la hora de esa escritura: cerrar uno nunca se lleva dinero que la persona no vio.
 */
export function llaveDelCaso(
  antes: DineroDelPeriodo | null,
  periodo: DineroDelPeriodo & Pick<HybridPaymentPeriod, 'stripeInvoiceId' | 'updatedAt'>,
): string | null {
  // Respalda su plan, o no queda dinero de la dueña (devuelto entero, o pagado sólo con un crédito que se perdió).
  if (!periodo.revertidoAt || periodo.refundedAmount.gte(periodo.fundedAmount)) return null
  const llave = llaveDeLaFactura(periodo.stripeInvoiceId)
  if (!antes) return llave
  // Ya había perdido su plan: sólo es otro caso si volvió dinero a Avoqado (disputa ganada, devolución que no se completó). El mismo aviso
  // repetido u otra vuelta del conciliador no traen nada nuevo.
  if (antes.revertidoAt && !conAvoqado(periodo).gt(conAvoqado(antes))) return null
  return `${llave}:${periodo.updatedAt.toISOString()}`
}

/** Los datos que la bandeja enseña por su nombre: el contrato o la compra (lo que se sepa), su suscripción y su factura. */
type FacturaDelPlan = {
  venueId: string
  contrato?: string
  compra?: string
  suscripcion: string | null
  factura: string
  problema?: string
}

/** El caso de una factura pagada que no respalda un plan, lo abra quien lo abra. `pagado`, en pesos. */
export function casoDeFacturaSinEntregar(
  { venueId, factura, problema, ...de }: FacturaDelPlan,
  pagado: Prisma.Decimal | null,
  key = llaveDeLaFactura(factura),
): CasoNuevo {
  return {
    category: CATEGORIA_FACTURA_SIN_ENTREGAR,
    key,
    venueId,
    amount: pagado && pagado.toFixed(2),
    expectedState: { texto: 'Una factura pagada respalda un plan o funciones', ...de },
    observedState: {
      texto:
        'Stripe cobró esta factura y hoy no respalda su plan ni las funciones que compró: no se pudo entregar, o lo perdió por una devolución, una disputa o un crédito. Si sigue sin lo que compró, primero cancela su suscripción en Stripe, de inmediato, si no lo está. Luego revisa cuánto sigue con Avoqado: devuélvelo o dale una cortesía. Lo que pagó con crédito de su plan o función anterior sólo se le debe si eso ya no le da acceso; si todavía se lo da, no lo devuelvas y quita de Stripe el saldo a favor que le haya sobrado. El saldo a favor que ya tenía y usó aquí, regrésaselo. Si después cambió de plan, revisa antes si su crédito paga el de hoy: devolverlo se lo apagaría.',
      factura,
      problema,
    },
  }
}

/** Una devolución que el banco no completó: el dinero volvió a Avoqado y la dueña lo sigue esperando. Un caso por devolución. */
export function casoDeDevolucionFallida(
  { venueId, compra, suscripcion, factura }: FacturaDelPlan,
  devolucion: { id: string; amount: number },
): CasoNuevo {
  return {
    category: CATEGORIA_FACTURA_SIN_ENTREGAR,
    key: `devolucion-fallida:${devolucion.id}`,
    venueId,
    amount: fromStripeAmount(devolucion.amount).toFixed(2),
    expectedState: { texto: 'Una devolución llega completa a la tarjeta', compra, suscripcion },
    observedState: {
      texto:
        'La devolución no se completó y el dinero volvió a Avoqado. Revisa en Stripe la disputa y las demás devoluciones antes de decidir cuánto falta devolver.',
      factura,
      devolucion: devolucion.id,
    },
  }
}

/** La disputa que Avoqado gana con la compra ya terminada: el dinero volvió y nadie más lo mira. Un caso por disputa. */
export function casoDeDisputaGanada(
  { venueId, compra, suscripcion, factura }: FacturaDelPlan,
  disputa: { id: string; amount: number },
): CasoNuevo {
  return {
    category: CATEGORIA_FACTURA_SIN_ENTREGAR,
    key: `disputa-ganada:${disputa.id}`,
    venueId,
    amount: fromStripeAmount(disputa.amount).toFixed(2),
    expectedState: { texto: 'Una factura pagada respalda un plan o funciones', compra, suscripcion },
    observedState: {
      texto:
        'Avoqado ganó la disputa y ese dinero volvió, pero su compra ya había terminado: hoy no respalda un plan. Revisa en Stripe cuánto sigue con Avoqado: devuélvelo o dale una cortesía.',
      factura,
      disputa: disputa.id,
    },
  }
}

/**
 * El saldo a favor que sobró de un cambio de plan o de funciones y cuyo pago ya no tiene Avoqado: su importe es justo lo que hay que
 * quitar. Un caso por cada estado del saldo (su `ultimo` id).
 */
export function casoDeSaldoSinRespaldo(
  venueId: string,
  cliente: string,
  { nominal, valid, ultimo }: { nominal: Prisma.Decimal; valid: Prisma.Decimal; ultimo?: string },
): CasoNuevo {
  return {
    category: CATEGORIA_FACTURA_SIN_ENTREGAR,
    key: `saldo-sin-respaldo:${ultimo}`,
    venueId,
    amount: nominal.sub(valid).toFixed(2),
    expectedState: { texto: 'Su saldo a favor en Stripe viene de un pago que sigue con Avoqado' },
    observedState: {
      texto:
        'Le sobró saldo a favor al cambiar de plan o de funciones, y el pago de donde salió ya se devolvió o está en disputa. Quítale de su saldo en Stripe, en la página de su cliente, el importe de este caso, antes de su siguiente cobro: si se queda, ese cobro no le da lo que contrató y no puede contratar nada más. No cierres el caso antes de quitárselo. Si ya se quedó sin lo que contrató, cancela además en Stripe la suscripción de lo que perdió y avísale, para que vuelva a contratar. Si su saldo en Stripe ya no es el que dice este caso, no le quites nada y ciérralo: lo que falte por quitarle saldrá en un caso más nuevo. Si era una disputa y Avoqado la gana, regrésaselo.',
      cliente,
      saldoAFavor: nominal.toFixed(2),
    },
  }
}
