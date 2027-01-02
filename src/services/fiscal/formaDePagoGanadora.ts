/**
 * Anexo 20 (Guía de llenado, FormaPago): «la clave de la forma de pago con la que se liquida la mayor cantidad del pago».
 * Es el cuerpo de `formaGanadoraDelTicket` (`cfdiGlobal.service.ts`, C1/H4 + ronda 1 I3), movido TAL CUAL para que la factura
 * individual use la MISMA regla (tarjetas de regalo, auditoría r1 B-2) sin que `cfdi.service.ts` importe `cfdiGlobal.service.ts`
 * (que ya lo importa a él: sería un ciclo). Suma POR FORMA (`mapFormaPago`); a igual suma gana la forma con el cobro suelto mayor;
 * si también empata, la clave SAT menor (ni la hora ni el id deciden). '99' y `[]` si no hay cobros.
 * `enEmpate`: a igual suma el SAT deja elegir «a su consideración», y la factura individual elige ésta (nunca '99', que no dice nada).
 * Recibe cobros YA elegibles: el filtro `esCobroElegible` lo aplica quien llama (vive en `cfdi.service.ts`).
 */
import type { PaymentMethod } from '@prisma/client'
import { isFormaPagoAmbiguous, mapFormaPago } from './satCatalog'

/** Lo que se lee de un tipo de pago para saber su clave del SAT. Quien cargue cobros para facturar lo pide con este `select`. */
export const SELECT_CLAVE_SAT = { satFormaPago: true, normalizedName: true, countsAsPhysicalCash: true } as const
type TipoConClave = { satFormaPago?: string | null; normalizedName?: string; countsAsPhysicalCash?: boolean }

/** Apps conectadas que le cobran al cliente por el negocio, como se llaman sus tipos de pago. Con «_» es el `processor` que la ingesta le pone a su cobro. */
const APPS_QUE_COBRAN = new Set(['rappi', 'uber eats', 'didi food'])

/**
 * hz:e1c9f36f:D4 (founder, 16-dic-2026): la clave del SAT de un tipo de pago. Manda la que eligió el dueño; si no hay, lo pagado dentro de
 * Rappi, Uber Eats o DiDi Food es 31 «Intermediario pagos» (RMF 2.7.1.37). Se LEE así y nadie la escribe por él: escribirla chocaba con el
 * formulario abierto y con la revisión que usa la caja. La factura, la global, «Formas de pago» y el MCP leen esta función.
 * - Uber no dice cómo pagó el cliente. Rappi manda `payment_method`, pero su API no explica `cc` ni `dc`; sólo el simulador llama «Tarjeta de
 *   crédito» a `cc`, y no tiene débito. Traducirlo a 04 sería adivinar crédito.
 * - Lo que entra al cajón lo cobró el negocio en billetes: no es 31.
 * - Deliverect no está: todavía no revierte la venta de un pedido cancelado afuera, y se podría facturar un pedido cancelado.
 */
export const claveSatDelTipo = (t: TipoConClave): string | null =>
  t.satFormaPago ?? (!t.countsAsPhysicalCash && APPS_QUE_COBRAN.has(t.normalizedName ?? '') ? '31' : null)

export interface CobroConForma {
  method: PaymentMethod
  /** Quién lo procesó: `rappi`, `uber_eats`, `didi_food` sólo los escribe la ingesta de pedidos. */
  processor?: string | null
  tenderSatFormaPago?: string | null
  /** Si el dinero entró al cajón cuando se cobró. */
  tenderCountsAsCash?: boolean | null
  amount?: unknown
  /** El tipo de pago propio del cobro, como está HOY (ver `formaDeclarada`). */
  tenderType?: TipoConClave | null
  /** hz:9509ef76:D2: la forma que el dueño comprobó con el comprobante del cliente (04/28). Sólo cuenta en lo que cobró una app. */
  formaPagoComprobada?: string | null
}

/** Para los cargadores que alimentan `formaDeclarada`: cada cobro trae también su forma comprobada. */
export const SELECT_FORMA_COMPROBADA = { processor: true, formaPagoComprobada: true } as const

/** Lo que cobró Rappi, Uber Eats o DiDi Food (el `processor` que la ingesta le pone a su cobro). */
export const esCobroDeApp = (processor: string | null | undefined): boolean => APPS_QUE_COBRAN.has((processor ?? '').replace('_', ' '))

/**
 * hz:e1c9f36f:D4: la forma del SAT que el negocio declaró para un cobro. Manda la congelada en el cobro; sólo si nació sin ninguna («por
 * definir») cuenta la que su tipo de pago tiene hoy, para que elegirla arregle también lo ya vendido. Un cobro en efectivo ligado al tipo de
 * pago de un canal (Rappi en efectivo) tiene forma por su método (01) y nunca toma la del canal; y lo que entró al cajón cuando se cobró lo
 * recibió el negocio: nunca hereda la 31. Lo que cobró la app lo dice el COBRO, no cómo se llame o esté puesta la forma de pago: es la clave que
 * eligió el dueño, menos la de efectivo, o 31.
 */
export const formaDeclarada = (p: CobroConForma): string | null => {
  // hz:9509ef76:D2: la app no dice si fue crédito o débito; si el dueño lo comprobó con el comprobante del cliente, manda esa (sólo aquí:
  // reembolsos, corte y «Formas de pago» siguen leyendo `tenderSatFormaPago`, que no se toca).
  if (p.formaPagoComprobada && esCobroDeApp(p.processor)) return p.formaPagoComprobada
  if (!isFormaPagoAmbiguous(p.method, p.tenderSatFormaPago)) return p.tenderSatFormaPago ?? null
  if (esCobroDeApp(p.processor)) {
    const delDueno = p.tenderType?.satFormaPago
    return delDueno && delDueno !== '01' ? delDueno : '31'
  }
  const deHoy = p.tenderType ? claveSatDelTipo(p.tenderType) : null
  return deHoy === '31' && p.tenderCountsAsCash ? null : deHoy
}

const aCentavos = (d: unknown): number => Math.round(Number(d ?? 0) * 100)
const porClave = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

/** Lo cobrado por cada forma del SAT, en centavos, de mayor a menor. Mismos cobros y misma forma que `formaGanadoraDeCobros`. */
export function cobradoPorForma(cobros: readonly CobroConForma[]): Array<{ forma: string; cents: number }> {
  const suma = new Map<string, number>()
  for (const p of cobros) {
    const forma = mapFormaPago(p.method, formaDeclarada(p))
    suma.set(forma, (suma.get(forma) ?? 0) + aCentavos(p.amount))
  }
  return [...suma].map(([forma, cents]) => ({ forma, cents })).sort((a, b) => b.cents - a.cents || porClave(a.forma, b.forma))
}

export function formaGanadoraDeCobros<T extends CobroConForma>(cobros: readonly T[], enEmpate?: string): { forma: string; pagos: T[] } {
  const grupos = new Map<string, { sumaCents: number; mayorCents: number; pagos: T[] }>()
  for (const p of cobros) {
    const forma = mapFormaPago(p.method, formaDeclarada(p))
    const g = grupos.get(forma) ?? { sumaCents: 0, mayorCents: 0, pagos: [] }
    const cents = aCentavos(p.amount)
    grupos.set(forma, { sumaCents: g.sumaCents + cents, mayorCents: Math.max(g.mayorCents, cents), pagos: [...g.pagos, p] })
  }
  const elegida = (forma: string) => Number(forma === enEmpate && forma !== '99')
  const [ganadora] = [...grupos].sort(
    ([fa, a], [fb, b]) => b.sumaCents - a.sumaCents || elegida(fb) - elegida(fa) || b.mayorCents - a.mayorCents || porClave(fa, fb),
  )
  return ganadora ? { forma: ganadora[0], pagos: ganadora[1].pagos } : { forma: '99', pagos: [] }
}
