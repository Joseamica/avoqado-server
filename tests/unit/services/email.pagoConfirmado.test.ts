// tests/unit/services/email.pagoConfirmado.test.ts — Planes libres C6: «Confirmamos tu pago» a la dueña (email-templates.md).
import emailService from '../../../src/services/email.service'

const envio = jest.spyOn(emailService as unknown as { sendEmail: (o: unknown) => Promise<boolean> }, 'sendEmail').mockResolvedValue(true)
beforeEach(() => envio.mockClear())

const datos = {
  venueName: 'Tienda <Centro>',
  planName: 'Básico <2>',
  pagadoHasta: '4-feb',
  billingUrl: 'https://dashboard.test/venues/tienda/settings/billing/subscriptions',
  idempotencyKey: 'confirmado-cintento0000000000000000001',
}
const enviado = () => envio.mock.calls[0][0] as { to: string; subject: string; html: string; text: string; idempotencyKey?: string }

describe('sendPagoConfirmadoEmail', () => {
  it('plantilla canónica: isotipo arriba y abajo, botón negro, sin emoji, html y text, pie legal, liga y llave', async () => {
    await emailService.sendPagoConfirmadoEmail('duena@example.com', datos)
    const o = enviado()
    expect(o.to).toBe('duena@example.com')
    expect(o.subject).toBe('Confirmamos tu pago')
    expect(o.subject).not.toMatch(/\p{Extended_Pictographic}/u)
    expect(o.html.split('https://avoqado.io/isotipo.svg').length - 1).toBeGreaterThanOrEqual(2)
    expect(o.html).toContain('background-color: #000000')
    expect(o.html).toContain('Servicios Tecnologicos Avo S.A. de C.V.')
    expect(o.html).toContain('https://avoqado.io/privacy')
    expect(o.html).toContain(datos.billingUrl)
    expect(o.text).toContain('Confirmamos tu pago. Tu plan Básico <2> está pagado hasta el 4-feb')
    expect(o.text).toContain(datos.billingUrl)
    expect(o.idempotencyKey).toBe(datos.idempotencyKey)
  })

  it('escapa el plan y el negocio en el html', async () => {
    await emailService.sendPagoConfirmadoEmail('duena@example.com', datos)
    const { html } = enviado()
    expect(html).toContain('Básico &lt;2&gt;')
    expect(html).toContain('Tienda &lt;Centro&gt;')
    expect(html).not.toContain('Básico <2>')
  })
})
