// tests/unit/services/email.avisoDePago.test.ts — Planes libres C4: aviso interno de «Ya te pagué» (email-templates.md).
import emailService from '../../../src/services/email.service'

const envio = jest.spyOn(emailService as unknown as { sendEmail: (o: unknown) => Promise<boolean> }, 'sendEmail').mockResolvedValue(true)
beforeEach(() => envio.mockClear())

const datos = {
  venueName: 'Tienda <Centro>',
  folio: 'AVQ-7K2M9Q',
  montoCents: 115884,
  importeEsperadoCents: 115884 as number | null,
  sinInstruccion: false,
  avisoDeTarjeta: null as string | null,
  url: 'https://superadmin.test/planes-libres/avisos-de-pago/cintento1',
  idempotencyKey: 'aviso-de-pago-ccomprobante1:equipo@example.com',
}
const enviado = () => envio.mock.calls[0][0] as { to: string; subject: string; html: string; text: string; idempotencyKey?: string }

describe('sendAvisoDePagoEmail', () => {
  it('plantilla canónica: isotipo arriba y abajo, botón negro, sin emoji, html y text, pie legal, liga y llave', async () => {
    await emailService.sendAvisoDePagoEmail('equipo@example.com', datos)
    const o = enviado()
    expect(o.to).toBe('equipo@example.com')
    expect(o.subject).toBe('Aviso de pago por transferencia de Tienda <Centro>')
    expect(o.subject).not.toMatch(/\p{Extended_Pictographic}/u)
    expect(o.html.split('https://avoqado.io/isotipo.svg').length - 1).toBeGreaterThanOrEqual(2)
    expect(o.html).toContain('background-color: #000000')
    expect(o.html).toContain('Servicios Tecnologicos Avo S.A. de C.V.')
    expect(o.html).toContain('https://avoqado.io/privacy')
    expect(o.html).toContain(datos.url)
    expect(o.text).toContain(datos.url)
    expect(o.text).toContain('Folio: AVQ-7K2M9Q')
    expect(o.text).toContain('Dice que transfirió: $1,158.84')
    expect(o.idempotencyKey).toBe(datos.idempotencyKey)
  })

  it('escapa el nombre del negocio en el html', async () => {
    await emailService.sendAvisoDePagoEmail('equipo@example.com', datos)
    expect(enviado().html).toContain('Tienda &lt;Centro&gt;')
    expect(enviado().html).not.toContain('Tienda <Centro>')
  })

  it('sin instrucción y con la tarjeta viva: lo dice, con el texto de C6 para el founder', async () => {
    const tarjeta = 'Este negocio paga su plan con tarjeta. Espera a que termine su plan para confirmar esta transferencia, o devuélvela.'
    await emailService.sendAvisoDePagoEmail('equipo@example.com', {
      ...datos,
      importeEsperadoCents: null,
      sinInstruccion: true,
      avisoDeTarjeta: tarjeta,
    })
    const o = enviado()
    expect(o.text).toContain('Pagó sin instrucción')
    expect(o.text).toContain(tarjeta)
    expect(o.html).toContain('devuélvela')
  })
})
