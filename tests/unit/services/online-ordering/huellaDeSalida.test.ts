/**
 * Shake al salir (hz:a5bfc2b4:D1): el código de la reserva entra a la huella de la llave tal como lo mandó la tienda, al final y sólo si
 * viene. Los valores se fijaron con el código de ANTES de agregarlo: si cambian, el reintento de un pedido ya guardado chocaría con el
 * suyo (409 IDEMPOTENCY_KEY_CONFLICT).
 */
import { onlineOrderRequestHash } from '@/services/online-ordering/order.service'

const alLlegar = {
  venueId: 'cvenue0000000000000000001',
  customerId: 'ccust00000000000000000001',
  paymentMode: 'AL_LLEGAR',
  expectedTotal: '100.00',
  items: [{ productId: 'cprod00000000000000000001', quantity: 1, modifiers: [{ modifierId: 'm-a' }] }],
  customerName: 'Ana Pérez',
  customerPhone: '+525512345678',
}

describe('huella de un pedido para la salida', () => {
  it('sin salida, la huella es idéntica a la de hoy', () => {
    const deHoy = 'c9b220c86199bad0148ccb59740304662154c93acdfd3a8a9e211e24906ae6ae'
    expect(onlineOrderRequestHash(alLlegar)).toBe(deHoy)
    for (const salidaCodigo of [undefined, null]) expect(onlineOrderRequestHash({ ...alLlegar, salidaCodigo })).toBe(deHoy)
  })

  it('con beneficios y sin salida, tampoco cambia', () => {
    expect(onlineOrderRequestHash({ ...alLlegar, beneficios: { cupon: 'DIEZ' } })).toBe(
      'd7046e4216fba1d431d12a7d489b5a345d8a19238390d4b9df8e2746767edc7e',
    )
  })

  it('el mismo carrito para otra reserva, o para ninguna, es otra huella; para la misma, la misma', () => {
    const para = (salidaCodigo?: string) => onlineOrderRequestHash({ ...alLlegar, salidaCodigo })
    expect(new Set([para('RES-AAAA11'), para('RES-BBBB22'), para()]).size).toBe(3)
    expect(para('RES-AAAA11')).toBe(para('RES-AAAA11'))
  })
})
