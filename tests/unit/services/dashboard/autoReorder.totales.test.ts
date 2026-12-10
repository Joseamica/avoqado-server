/**
 * El reorden arma sus órdenes con la misma cuenta que el alta manual (D51 r4 #8): con un precio de $10.013 el alta manual guarda
 * $10.01 + $1.60 = $11.61 y el reorden guardaba $11.62 (subtotal sin redondear × 1.16).
 */
import { totalesDelReorden } from '@/services/dashboard/autoReorder.service'

describe('totalesDelReorden', () => {
  it('🔴 $10.013 × 1 da $10.01 + $1.60 = $11.61, igual que el alta manual (D51 r4 #8)', () => {
    const { subtotal, taxRate, taxAmount, total } = totalesDelReorden([{ quantity: 1, pricePerUnit: 10.013, ivaCompra: 'IVA_16' as const }])
    expect([subtotal, taxAmount, total].map(v => v.toFixed(2))).toEqual(['10.01', '1.60', '11.61'])
    expect(taxRate.toString()).toBe('0.16')
  })

  it('cada renglón al centavo y el subtotal es su suma: dos de 0.5 × $2.01 dan $2.02', () => {
    const { subtotal, total } = totalesDelReorden([
      { quantity: 0.5, pricePerUnit: 2.01, ivaCompra: 'IVA_16' as const },
      { quantity: 0.5, pricePerUnit: 2.01, ivaCompra: 'IVA_16' as const },
    ])
    expect(subtotal.toFixed(2)).toBe('2.02')
    expect(total.toFixed(2)).toBe('2.34')
  })
})
