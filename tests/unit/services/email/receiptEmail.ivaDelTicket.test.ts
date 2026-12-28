jest.mock('@/config/logger', () => ({
  __esModule: true,
  default: { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() },
}))

import emailService from '@/services/email.service'

/** El correo del recibo: mismos renglones que el ticket (plan 7, D3). */
type Sent = { html?: string; text?: string }
const BASE = {
  venueName: 'Testarudo',
  receiptUrl: 'https://dashboard.avoqado.io/receipts/public/k1',
  receiptNumber: 'K1',
  paymentMethod: 'CASH',
}

async function enviar(data: Record<string, unknown>): Promise<Sent> {
  const sent: Sent[] = []
  const spy = jest.spyOn(emailService, 'sendEmail').mockImplementation(async (opts: any) => (sent.push(opts), true))
  await emailService.sendReceiptEmail('cliente@x.mx', { ...BASE, ...data } as any)
  spy.mockRestore()
  return sent[0]
}

describe('correo del recibo · forma de pago (hz:86fd7984:D1)', () => {
  it('🔴 el nombre de la forma de pago sale en el HTML y en el texto, escapado en el HTML', async () => {
    const s = await enviar({ paymentMethod: 'OTHER', paymentMethodName: 'Vales <b>Sí</b>', totalAmount: 50 })
    expect(s.html!).toContain('Vales &lt;b&gt;Sí&lt;/b&gt;')
    expect(s.html!).not.toContain('Vales <b>')
    expect(s.text!).toContain('Forma de pago: Vales <b>Sí</b>')
  })
})

describe('correo del recibo · palabras del glosario (hz:828283a6:D4)', () => {
  it('🔴 dice «Folio» y «Ticket», no «Orden» ni «Recibo»: sirve igual en una estética o una tienda', async () => {
    const s = await enviar({ orderNumber: 'A-123', totalAmount: 50 })
    expect(s.html!).toContain('>Folio</td>')
    expect(s.text!).toContain('Folio: #A-123')
    expect(s.text!).toContain('TICKET DIGITAL #K1')
    for (const cuerpo of [s.html!, s.text!]) expect(cuerpo).not.toMatch(/\bOrden\b|RECIBO/)
  })
})

describe('correo del recibo · meses sin intereses (hz:4583764e:D3)', () => {
  it('🔴 junto a la forma de pago, en el HTML y en el texto; de contado no dice nada', async () => {
    const aMeses = await enviar({ paymentMethod: 'CREDIT_CARD', installments: 3, totalAmount: 50 })
    expect(aMeses.html!).toContain('Tarjeta de crédito · 3 meses sin intereses')
    expect(aMeses.text!).toContain('Forma de pago: Tarjeta de crédito · 3 meses sin intereses')
    const deContado = await enviar({ paymentMethod: 'CREDIT_CARD', totalAmount: 50 })
    expect(deContado.html!).not.toContain('meses')
    expect(deContado.text!).toContain('Forma de pago: Tarjeta de crédito\n')
  })
})

describe('correo del recibo · IVA y cargo', () => {
  it('🔴 hz:fe3173c2:D2: pedido de Uber, «Cargos del pedido a domicilio» entre el Subtotal y el Total (HTML y texto)', async () => {
    const s = await enviar({ subtotal: 194, deliveryFeeAmount: 5, totalAmount: 199, leyendaIva: true })
    for (const cuerpo of [s.html!, s.text!]) {
      const orden = ['Subtotal', 'Cargos del pedido a domicilio', '$5.00', '$199.00'].map(r => cuerpo.indexOf(r))
      expect(orden.every(i => i >= 0)).toBe(true)
      expect([...orden].sort((a, b) => a - b)).toEqual(orden)
    }
  })
  it('control — sin cargos de app no sale el renglón', async () => {
    const s = await enviar({ subtotal: 100, totalAmount: 100, leyendaIva: true })
    expect(s.html!).not.toContain('Cargos del pedido a domicilio')
  })
  it('IVA agregado y cargo por servicio en su renglón; ya no dice «Impuestos»', async () => {
    const s = await enviar({ subtotal: 100, serviceChargeAmount: 15, taxAmount: 16, tipAmount: 10, totalAmount: 141, leyendaIva: false })
    for (const cuerpo of [s.html!, s.text!]) {
      expect(cuerpo).toContain('IVA agregado')
      expect(cuerpo).toContain('Cargo por servicio')
      expect(cuerpo).not.toContain('Impuestos')
      expect(cuerpo).not.toContain('Descuento')
    }
  })
  it('🔴 A7-R6: con descuento, «Descuento» −$10.00 entre Subtotal y Cargo, en el orden del papel (HTML y texto)', async () => {
    const s = await enviar({
      subtotal: 100,
      discountAmount: 10,
      serviceChargeAmount: 15,
      taxAmount: 16,
      tipAmount: 5,
      totalAmount: 126,
      leyendaIva: false,
    })
    for (const cuerpo of [s.html!, s.text!]) {
      expect(cuerpo).toContain('-$10.00')
      const orden = ['Subtotal', 'Descuento', 'Cargo por servicio', 'IVA agregado', 'Propina'].map(r => cuerpo.indexOf(r))
      expect(orden.every(i => i >= 0)).toBe(true)
      expect([...orden].sort((a, b) => a - b)).toEqual(orden)
      expect(cuerpo.indexOf('$126.00')).toBeGreaterThan(orden[4])
    }
  })
  it('hz:a029cb6b:D28: cada descuento con su nombre, saneado en el HTML', async () => {
    const discounts = [
      { name: 'Buen Fin', amount: 4 },
      { name: 'Premio: <b>Flan</b>', amount: 6 },
    ]
    const s = await enviar({ subtotal: 100, discountAmount: 10, discounts, totalAmount: 90 })
    for (const cuerpo of [s.html!, s.text!]) {
      expect(cuerpo).toContain('Buen Fin')
      expect(cuerpo).toContain('-$4.00')
      expect(cuerpo).toContain('-$6.00')
      expect(cuerpo).not.toContain('Descuento')
    }
    expect(s.html).not.toContain('<b>Flan</b>')
  })
  it('con IVA incluido dice la leyenda en el HTML y en el texto', async () => {
    const s = await enviar({ subtotal: 116, taxAmount: 0, tipAmount: 0, totalAmount: 116, leyendaIva: true })
    expect(s.html).toContain('IVA incluido cuando aplica')
    expect(s.text).toContain('IVA incluido cuando aplica')
  })
  it('una devolución dice «Total reembolsado»', async () => {
    const s = await enviar({ subtotal: 116, taxAmount: 0, tipAmount: 10, totalAmount: 126, leyendaIva: true, esDevolucion: true })
    expect(s.html).toContain('Total reembolsado')
    expect(s.text).toContain('Total reembolsado')
    expect(s.html).not.toContain('-$')
    expect(s.text).not.toContain('-$')
  })
  it('control — sin los campos nuevos (correo de ligas de pago) sale como hoy, sin leyenda', async () => {
    const s = await enviar({ subtotal: 116, tipAmount: 0, totalAmount: 116 })
    expect(s.html).not.toContain('IVA incluido cuando aplica')
    expect(s.html).toContain('Total')
  })
})

describe('correo del recibo · D1 fotocopia del ticket', () => {
  it('escapa los textos de cada renglón (nombre, modificador, peso, área y nota) y pinta peso, área y nota', async () => {
    const s = await enviar({
      subtotal: 30,
      discountAmount: 3,
      totalAmount: 27,
      items: [
        {
          name: 'Café <b>Am</b>',
          quantity: 1,
          price: 30,
          totalPrice: 30,
          modifiers: [{ name: '<i>Sin</i>', price: 0 }],
          peso: '<u>0.5 kg</u>',
          area: '<b>Barra</b>',
          nota: '"<script>x</script>"',
        },
      ],
    })
    for (const crudo of ['<b>Am</b>', '<i>Sin</i>', '<u>0.5 kg</u>', '<b>Barra</b>', '<script>x</script>'])
      expect(s.html).not.toContain(crudo)
    expect(s.html).toContain('Café &lt;b&gt;Am&lt;/b&gt;')
    expect(s.html).toContain('&lt;u&gt;0.5 kg&lt;/u&gt;')
    expect(s.html).toContain('&lt;b&gt;Barra&lt;/b&gt;')
    expect(s.html).toContain('&quot;&lt;script&gt;x&lt;/script&gt;&quot;')
  })

  it('el texto plano dice lo mismo que el HTML: modificadores, peso, área, nota, «Cortesía» y la pieza del combo (Codex código r1 #2)', async () => {
    const s = await enviar({
      subtotal: 60,
      discountAmount: 15,
      totalAmount: 45,
      items: [
        {
          name: 'Combo',
          quantity: 1,
          price: 45,
          totalPrice: 45,
          modifiers: [{ name: 'Sin azúcar' }],
          peso: '0.5 kg',
          area: 'Barra',
          nota: 'para llevar',
        },
        { name: 'Papas', quantity: 1, price: 0, totalPrice: 0, modifiers: [], pieza: true },
        { name: 'Galleta', quantity: 1, price: 15, totalPrice: 15, modifiers: [], cortesia: true },
      ],
    })
    for (const parte of ['+ Sin azúcar', '0.5 kg', 'Barra', 'Nota: para llevar', '1x Papas', 'Galleta x1 - Cortesía'])
      expect(s.text).toContain(parte)
    expect(s.html).toContain('Cortesía')
  })
})
