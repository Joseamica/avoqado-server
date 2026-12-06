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
  /**
   * Varias cajas (vc-r2 #9): cobrado en un aparato SIN caja («Ninguna»). Es venta en efectivo del turno, pero el billete no entró a
   * ningún cajón: no suma a `alCajon`. Sin el campo, como siempre.
   */
  sinCaja?: boolean | null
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
   * Lo que queda en el cajón si se entregan las propinas: `alCajon` − las propinas netas de esos mismos cobros (reembolsos incluidos).
   * El respaldo y la discrepancia del cierre viejo nunca sumaron propina, pero sí los centavos del redondeo (un conteo de $40.00 por
   * $39.92 + 0.08 cuadra en 0). Sin redondeo es exactamente la fórmula vieja (`ventasAlCajon`, la suma de las ventas del cajón).
   *
   * 🔴 SIN topes ni casos por cobro (Codex código r1–r4: cada tope dejaba otro caso descuadrado). Si un ajuste hacia abajo cae sobre la
   * propina ($0.10 + $5.29 con −0.39 deja $5.00), el resultado es −0.29: es lo que físicamente queda tras entregar los $5.29.
   */
  alCajonSinPropina: Decimal
}

export function efectivoFisicoDeCobros(pagos: ReadonlyArray<CobroConEfectivo>): EfectivoFisico {
  let ventasEnEfectivo = new Decimal(0)
  let propinasEnEfectivo = new Decimal(0)
  let alCajon = new Decimal(0)
  let propinasAlCajon = new Decimal(0)

  for (const pago of pagos) {
    if (pago.method !== PaymentMethod.CASH) continue
    const venta = new Decimal(pago.amount || 0)
    const propina = new Decimal(pago.tipAmount || 0)
    ventasEnEfectivo = ventasEnEfectivo.add(venta)
    propinasEnEfectivo = propinasEnEfectivo.add(propina)
    if (!pago.sinCaja && paymentCountsAsDrawerCash(pago)) {
      alCajon = alCajon
        .add(venta)
        .add(propina)
        .add(new Decimal(pago.cashRoundingAmount || 0))
      propinasAlCajon = propinasAlCajon.add(propina)
    }
  }

  const alCajonSinPropina = alCajon.sub(propinasAlCajon)
  return { ventasEnEfectivo, propinasEnEfectivo, alCajon, alCajonSinPropina }
}

/**
 * El mismo dinero de un cobro en SQL, para las lecturas que suman en Postgres (saldo disponible, su calendario): venta + propina +
 * redondeo de efectivo, como el esperado del corte (`cashCloseout`). Sólo la fórmula del importe: QUÉ cobros entran lo decide cada
 * lector, como hoy. `alias` es siempre un literal del código (nunca texto del usuario).
 */
export const sqlEfectivoFisico = (alias: string): string =>
  `(${alias}."amount" + COALESCE(${alias}."tipAmount", 0) + COALESCE(${alias}."cashRoundingAmount", 0))`
