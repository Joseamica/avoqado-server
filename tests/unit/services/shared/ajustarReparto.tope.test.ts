/**
 * hz:433063d4:D18 (Task 14): el tope del paquete entra como «venta restante» del reacomodo proporcional (diseño §3.3). Sin tope,
 * el reacomodo es el de hoy.
 */
import { ajustarRepartoAComponentesRestantes } from '@/services/shared/devueltoDeUnCobro'

const cobro = { originalSalesCents: 10000, originalTipsCents: 2000, refundedSalesCents: 0, refundedTipsCents: 0 }

describe('ajustarRepartoAComponentesRestantes · topeVentaCents', () => {
  it('con tope 0, devolver $20 de un cobro $100 + $20 de propina sale como $20 de propina', () => {
    expect(ajustarRepartoAComponentesRestantes({ ...cobro, refundCents: 2000, requestedTipCents: 333, topeVentaCents: 0 })).toMatchObject({
      salesRefundCents: 0,
      tipRefundCents: 2000,
      remainingSalesCents: 0,
    })
  })

  it('un tope negativo (regla rota) cuenta como 0', () => {
    expect(
      ajustarRepartoAComponentesRestantes({ ...cobro, refundCents: 2000, requestedTipCents: 0, topeVentaCents: -90000 }),
    ).toMatchObject({ salesRefundCents: 0, tipRefundCents: 2000, remainingSalesCents: 0 })
  })

  it('el tope por debajo de la venta restante la recorta: $120 con tope $100 → $100 + $20', () => {
    expect(ajustarRepartoAComponentesRestantes({ ...cobro, refundCents: 12000, requestedTipCents: 214, topeVentaCents: 10000 })).toEqual({
      salesRefundCents: 10000,
      tipRefundCents: 2000,
      remainingSalesCents: 10000,
      remainingTipsCents: 2000,
    })
  })

  it('un tope mayor que la venta restante no la agranda', () => {
    expect(ajustarRepartoAComponentesRestantes({ ...cobro, refundCents: 12000, requestedTipCents: 214, topeVentaCents: 50000 })).toEqual(
      ajustarRepartoAComponentesRestantes({ ...cobro, refundCents: 12000, requestedTipCents: 214 }),
    )
  })

  it('sin topeVentaCents, el resultado es el de hoy', () => {
    expect(ajustarRepartoAComponentesRestantes({ ...cobro, refundCents: 6000, requestedTipCents: 1000 })).toEqual({
      salesRefundCents: 5000,
      tipRefundCents: 1000,
      remainingSalesCents: 10000,
      remainingTipsCents: 2000,
    })
    expect(ajustarRepartoAComponentesRestantes({ ...cobro, refundedSalesCents: 9000, refundCents: 2000, requestedTipCents: 333 })).toEqual({
      salesRefundCents: 1000,
      tipRefundCents: 1000,
      remainingSalesCents: 1000,
      remainingTipsCents: 2000,
    })
  })
})
