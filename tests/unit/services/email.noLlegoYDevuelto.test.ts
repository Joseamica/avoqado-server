// tests/unit/services/email.noLlegoYDevuelto.test.ts — Planes libres C6-2: «No encontramos tu depósito» y «Te devolvimos tu
// transferencia» a la dueña (email-templates.md).
import { readFileSync } from 'fs'
import { join } from 'path'
import emailService from '../../../src/services/email.service'

const envio = jest.spyOn(emailService as unknown as { sendEmail: (o: unknown) => Promise<boolean> }, 'sendEmail').mockResolvedValue(true)
beforeEach(() => envio.mockClear())

const datos = (idempotencyKey: string) => ({
  venueName: 'Tienda <Centro>',
  billingUrl: 'https://dashboard.test/venues/tienda/settings/billing/subscriptions',
  idempotencyKey,
})
const enviado = () => envio.mock.calls[0][0] as { to: string; subject: string; html: string; text: string; idempotencyKey?: string }

describe.each([
  {
    nombre: 'sendPagoNoLlegoEmail',
    mandar: (d: ReturnType<typeof datos>) => emailService.sendPagoNoLlegoEmail('duena@example.com', d),
    llave: 'no-llego-cintento0000000000000000001',
    asunto: 'No encontramos tu depósito',
    linea: 'No encontramos tu depósito. Si ya transferiste, escríbenos',
  },
  {
    nombre: 'sendTransferenciaDevueltaEmail',
    mandar: (d: ReturnType<typeof datos>) => emailService.sendTransferenciaDevueltaEmail('duena@example.com', d),
    llave: 'devuelto-cintento0000000000000000001',
    asunto: 'Te devolvimos tu transferencia',
    linea: 'Te devolvimos tu transferencia. Si tienes dudas, escríbenos',
  },
])('$nombre', ({ mandar, llave, asunto, linea }) => {
  it('plantilla canónica: isotipo arriba y abajo, botón negro, sin emoji, html y text, pie legal, liga y llave', async () => {
    await mandar(datos(llave))
    const o = enviado()
    expect(o.to).toBe('duena@example.com')
    expect(o.subject).toBe(asunto)
    expect(o.subject).not.toMatch(/\p{Extended_Pictographic}/u)
    expect(o.html.split('https://avoqado.io/isotipo.svg').length - 1).toBeGreaterThanOrEqual(2)
    expect(o.html).toContain('background-color: #000000')
    expect(o.html).toContain('Servicios Tecnologicos Avo S.A. de C.V.')
    expect(o.html).toContain('https://avoqado.io/privacy')
    expect(o.html).toContain(datos(llave).billingUrl)
    expect(o.html).toContain(linea)
    expect(o.text).toContain(linea)
    expect(o.text).toContain(datos(llave).billingUrl)
    expect(o.text).toContain('Servicios Tecnologicos Avo S.A. de C.V.')
    expect(o.idempotencyKey).toBe(llave)
  })

  it('escapa el negocio en el html', async () => {
    await mandar(datos(llave))
    const { html } = enviado()
    expect(html).toContain('Tienda &lt;Centro&gt;')
    expect(html).not.toContain('Tienda <Centro>')
  })
})

// email-templates.md: lo que ve la dueña se prueba con `scripts/test-all-emails.ts` (el script manda correos reales: no se corre aquí).
it('los tres correos de la transferencia a la dueña están en scripts/test-all-emails.ts', () => {
  const guion = readFileSync(join(__dirname, '../../../scripts/test-all-emails.ts'), 'utf8')
  for (const m of ['sendPagoConfirmadoEmail', 'sendPagoNoLlegoEmail', 'sendTransferenciaDevueltaEmail'])
    expect(guion).toContain(`emailService.${m}(testEmail`)
})
