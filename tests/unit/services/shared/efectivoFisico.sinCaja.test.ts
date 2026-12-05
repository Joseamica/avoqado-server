/**
 * 🔴 DINERO — Varias cajas (hz:de3ca3e4:D1, vc-r2 #9): un aparato en «Ninguna» (sin caja) cobra en efectivo. Ese cobro es VENTA
 * en efectivo del turno de la principal, pero el billete no entró a ningún cajón: no puede inflar el esperado de nadie.
 */

import { Decimal } from '@prisma/client/runtime/library'
import { efectivoFisicoDeCobros, type CobroConEfectivo } from '@/services/shared/efectivoFisico'
import { aggregateShiftPayments, type ShiftPaymentForTotals } from '@/services/tpv/shift.tpv.service'

const pago = (o: Partial<CobroConEfectivo> = {}): CobroConEfectivo => ({
  amount: new Decimal(0),
  tipAmount: new Decimal(0),
  method: 'CASH',
  fundsFlow: null,
  tenderTypeId: null,
  tenderCountsAsCash: null,
  ...o,
})

describe('efectivoFisicoDeCobros — un cobro de un aparato sin caja', () => {
  it('🔴 $100 en el cajón + $90 de «Ninguna»: ventas en efectivo 190, cajón 100', () => {
    const r = efectivoFisicoDeCobros([pago({ amount: new Decimal(100) }), pago({ amount: new Decimal(90), sinCaja: true })])
    expect(r.ventasEnEfectivo.toNumber()).toBe(190)
    expect(r.alCajon.toNumber()).toBe(100)
    expect(r.alCajonSinPropina.toNumber()).toBe(100)
  })

  it('su propina cuenta como propina en efectivo, pero tampoco entra al cajón', () => {
    const r = efectivoFisicoDeCobros([pago({ amount: new Decimal(90), tipAmount: new Decimal(10), sinCaja: true })])
    expect(r.ventasEnEfectivo.toNumber()).toBe(90)
    expect(r.propinasEnEfectivo.toNumber()).toBe(10)
    expect(r.alCajon.toNumber()).toBe(0)
  })

  it('regresión: sin el campo (cobros de antes) o con `sinCaja: false`, todo sigue en el cajón', () => {
    const r = efectivoFisicoDeCobros([pago({ amount: new Decimal(50) }), pago({ amount: new Decimal(40), sinCaja: false })])
    expect(r.alCajon.toNumber()).toBe(90)
  })
})

const vale = (o: Partial<ShiftPaymentForTotals> = {}): ShiftPaymentForTotals => ({
  amount: new Decimal(30),
  tipAmount: new Decimal(0),
  method: 'OTHER',
  fundsFlow: null,
  tenderTypeId: null,
  tenderCountsAsCash: true,
  ...o,
})

describe('aggregateShiftPayments — el vale que cuenta como efectivo, desde un aparato sin caja', () => {
  it('no suma a `totalDrawerExtra`; sí a las ventas del turno', () => {
    const t = aggregateShiftPayments([vale({ sinCaja: true })])
    expect(t.totalDrawerExtra.toNumber()).toBe(0)
    expect(t.totalSales.toNumber()).toBe(30)
  })

  it('regresión: el mismo vale desde un aparato CON caja sí entra al cajón', () => {
    const t = aggregateShiftPayments([vale()])
    expect(t.totalDrawerExtra.toNumber()).toBe(30)
  })
})
