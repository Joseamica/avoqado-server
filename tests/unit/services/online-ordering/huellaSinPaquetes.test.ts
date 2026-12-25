/**
 * Paquete en el folio (hz:433063d4:D18): la huella de idempotencia de un carrito SIN paquetes no cambia. El valor se fijó con el
 * código de `develop` ANTES de tocar `onlineOrderRequestHash`: si esta prueba falla, un reintento de un pedido de antes dejaría de
 * empatar con SU pedido (409 IDEMPOTENCY_KEY_CONFLICT).
 */
import { onlineOrderRequestHash } from '@/services/online-ordering/order.service'

const entradaFija = {
  venueId: 'cvenue0000000000000000001',
  customerId: 'ccust00000000000000000001',
  paymentMode: 'PAY_AT_PICKUP',
  expectedTotal: '206.50',
  items: [
    {
      productId: 'cprod00000000000000000002',
      quantity: 2,
      note: '  sin cebolla ',
      modifiers: [{ modifierId: 'm-b', quantity: 2 }, { modifierId: 'm-a' }],
    },
    { productId: 'cprod00000000000000000001', quantity: 1, note: null },
    { productId: 'cprod00000000000000000003', quantity: 1, modifiers: [] },
  ],
  customerName: 'Ana Pérez',
  customerPhone: '+525512345678',
  beneficios: { cupon: ' diez ', puntos: 50 },
}

describe('huella de un carrito sin paquetes', () => {
  it('la huella de un carrito sin paquetes no cambia', () => {
    expect(onlineOrderRequestHash(entradaFija)).toBe('d4515b0cb74ebe4e7da6f85dbd2842d873e090d3aec6e49e0ac9009596493c03')
  })

  it('sin beneficios tampoco cambia', () => {
    expect(onlineOrderRequestHash({ ...entradaFija, beneficios: undefined })).toBe(
      'f9ec8c727a0218d4c09b0fa69307359d4e747686ff700565bfeeaef2e15c217c',
    )
  })

  it('con paquete, la huella dice CUÁL paquete (otro paquete con la misma llave choca)', () => {
    const conPaquete = (creditPackId: string) =>
      onlineOrderRequestHash({ ...entradaFija, items: [...entradaFija.items, { creditPackId, quantity: 1 }] })
    expect(conPaquete('cpack00000000000000000001')).not.toBe(conPaquete('cpack00000000000000000002'))
    expect(conPaquete('cpack00000000000000000001')).not.toBe(onlineOrderRequestHash(entradaFija))
  })

  it('hz:a5bfc2b4:D1: cuántas pagó con su paquete sí es parte del pedido; «págalo aparte» y un cero, no', () => {
    const con = (extra: object) =>
      onlineOrderRequestHash({ ...entradaFija, items: entradaFija.items.map((item, i) => (i === 0 ? { ...item, ...extra } : item)) })
    expect(con({ conPaquete: 1 })).not.toBe(con({}))
    expect(con({ conPaquete: 1 })).not.toBe(con({ conPaquete: 2 }))
    for (const extra of [{ aparte: true }, { aparte: false }, { conPaquete: 0 }])
      expect(con(extra)).toBe(onlineOrderRequestHash(entradaFija))
    expect(con({ conPaquete: 1, aparte: true })).toBe(con({ conPaquete: 1 }))
  })
})
