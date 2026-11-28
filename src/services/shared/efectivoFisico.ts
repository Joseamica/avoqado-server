// src/services/shared/efectivoFisico.ts

/**
 * 🔴 VENTAS EN EFECTIVO no es lo mismo que EFECTIVO EN EL CAJÓN (máquina de efectivo, fase 1a, A5; Codex R1 #10).
 *
 * La máquina QuickPay Mini registra sus ventas como `method CASH` + `fundsFlow EXTERNAL_RECORDED`: son ventas en efectivo
 * (reportes, MCP, `Shift.totalCashPayments`), pero el billete se quedó en la máquina. Las fórmulas del turno que sumaban «todo lo
 * CASH» como cajón le firmaban al cajero un faltante del tamaño de lo que cobró la máquina.
 *
 * Este ayudante es el ÚNICO lugar donde las fórmulas del turno (cierre nuevo, cierre viejo y edición del corte) separan las dos
 * cifras. Qué está en el cajón lo contesta `paymentCountsAsDrawerCash` (`tenderSemantics`), nunca un `method === 'CASH'` local:
 * aquí `method` sólo decide qué es VENTA en efectivo, como siempre.
 *
 * Sólo mira cobros con método CASH. El tender que no es CASH pero cuenta como efectivo (vale de despensa) lo sigue llevando
 * `totalDrawerExtra` de `aggregateShiftPayments`. Con cobros sin `fundsFlow` (todo lo anterior a él), `alCajon` = ventas + propinas
 * en efectivo: la fórmula de siempre, centavo a centavo.
 */

import { PaymentMethod } from '@prisma/client'
import { Decimal } from '@prisma/client/runtime/library'
import { paymentCountsAsDrawerCash, type TenderSemanticsPayment } from './tenderSemantics'

type Dinero = Decimal | number | string | null | undefined

/** Lo mínimo de un cobro (o de un grupo de cobros ya sumado) para separar ventas de cajón. */
export interface CobroConEfectivo extends TenderSemanticsPayment {
  amount: Dinero
  tipAmount: Dinero
  /**
   * Redondeo de efectivo (`Payment.cashRoundingAmount`, pesos con signo): lo que la cajera cobró de más o de menos para no dar centavos.
   * Está en el cajón, pero NO es venta ni propina. Sin el campo, 0 (cobros de antes).
   */
  cashRoundingAmount?: Dinero
}

export interface EfectivoFisico {
  /** VENTAS en efectivo (método CASH), también las de la máquina. Es `Shift.totalCashPayments`. */
  ventasEnEfectivo: Decimal
  /** Propina cobrada con método CASH, esté o no en el cajón. Es `Shift.totalCashTips`. */
  propinasEnEfectivo: Decimal
  /**
   * Lo que está físicamente en el cajón: venta + propina + redondeo de efectivo de los cobros CASH que pasan
   * `paymentCountsAsDrawerCash`. El redondeo se suma AQUÍ y en ningún otro lado de las fórmulas del turno.
   */
  alCajon: Decimal
  /**
   * Lo que está en el cajón SIN la propina (venta + redondeo de efectivo, nunca bajo cero por cobro): el respaldo y la discrepancia del
   * cierre viejo nunca sumaron propina, pero sí los centavos que la cajera cobró de más o de menos (un conteo de $40.00 por $39.92 + 0.08
   * cuadra en 0). Exacto sólo con cobros sueltos: con grupos ya sumados el tope por cobro no se puede aplicar.
   */
  alCajonSinPropina: Decimal
}

export function efectivoFisicoDeCobros(pagos: ReadonlyArray<CobroConEfectivo>): EfectivoFisico {
  let ventasEnEfectivo = new Decimal(0)
  let propinasEnEfectivo = new Decimal(0)
  let alCajon = new Decimal(0)
  let alCajonSinPropina = new Decimal(0)

  for (const pago of pagos) {
    if (pago.method !== PaymentMethod.CASH) continue
    const venta = new Decimal(pago.amount || 0)
    const propina = new Decimal(pago.tipAmount || 0)
    ventasEnEfectivo = ventasEnEfectivo.add(venta)
    propinasEnEfectivo = propinasEnEfectivo.add(propina)
    if (paymentCountsAsDrawerCash(pago)) {
      const ventaMasRedondeo = venta.add(new Decimal(pago.cashRoundingAmount || 0))
      alCajon = alCajon.add(ventaMasRedondeo).add(propina)
      // El ajuste se calculó sobre venta + propina (Codex código r2 #1): $0.10 + $5.29 con −0.39 deja $5.00 en el cajón, y sin la
      // propina la venta no puede quedar bajo cero; lo que sobra del ajuste lo absorbe la propina. Por cobro, nunca por grupo: el
      // cierre viejo de la TPV la llama con cada cobro. Un reembolso (venta negativa) sigue restando como siempre.
      alCajonSinPropina = alCajonSinPropina.add(venta.isNegative() ? ventaMasRedondeo : Decimal.max(ventaMasRedondeo, 0))
    }
  }

  return { ventasEnEfectivo, propinasEnEfectivo, alCajon, alCajonSinPropina }
}

/**
 * El mismo dinero de un cobro en SQL, para las lecturas que suman en Postgres (saldo disponible, su calendario): venta + propina +
 * redondeo de efectivo, como el esperado del corte (`cashCloseout`). Sólo la fórmula del importe: QUÉ cobros entran lo decide cada
 * lector, como hoy. `alias` es siempre un literal del código (nunca texto del usuario).
 */
export const sqlEfectivoFisico = (alias: string): string =>
  `(${alias}."amount" + COALESCE(${alias}."tipAmount", 0) + COALESCE(${alias}."cashRoundingAmount", 0))`
