// tests/unit/services/email.avisosDelPlan.test.ts — Planes libres D4: la plantilla de los avisos del plan (email-templates.md).
import emailService from '../../../src/services/email.service'

const envio = jest.spyOn(emailService as unknown as { sendEmail: (o: unknown) => Promise<boolean> }, 'sendEmail').mockResolvedValue(true)
beforeEach(() => envio.mockClear())

const base = 'https://dashboard.test/venues/tienda/settings/billing/subscriptions'
const datos = {
  venueName: 'Tienda <Centro>',
  subject: 'Tu plan Básico <2> vence el 4-ene',
  lineas: ['Tu plan Básico <2> vence el 4-ene.', 'Para seguir con él, págalo antes de esa fecha.'],
  botones: [
    { label: 'Pagar con tarjeta', url: `${base}?accion=tarjeta` },
    { label: 'Pagar por transferencia', url: `${base}?accion=transferencia` },
    { label: 'Ya te pagué', url: `${base}?accion=ya-pague&x="y"` },
    { label: 'Sube a <Premium>', url: `${base}?accion=subir` },
  ],
  idempotencyKey: 'aviso-caviso0000000000000000001',
}
const enviado = () => envio.mock.calls[0][0] as { to: string; subject: string; html: string; text: string; idempotencyKey?: string }

describe('sendAvisoDelPlanEmail', () => {
  it('plantilla canónica: isotipo arriba y abajo, botón negro, sin emoji, html y text, pie legal y llave', async () => {
    expect(await emailService.sendAvisoDelPlanEmail('duena@example.com', datos)).toBe(true)
    const o = enviado()
    expect(o.to).toBe('duena@example.com')
    expect(o.subject).toBe(datos.subject)
    expect(o.subject).not.toMatch(/\p{Extended_Pictographic}/u)
    expect(o.html.split('https://avoqado.io/isotipo.svg').length - 1).toBeGreaterThanOrEqual(2)
    expect(o.html).toContain('background-color: #000000')
    expect(o.html).toContain('Servicios Tecnologicos Avo S.A. de C.V.')
    expect(o.html).toContain('https://avoqado.io/privacy')
    expect(o.idempotencyKey).toBe(datos.idempotencyKey)
  })

  it('el primer botón es el principal, el segundo el de borde y los demás debajo de ellos, todos tras las líneas y en orden', async () => {
    await emailService.sendAvisoDelPlanEmail('duena@example.com', datos)
    const { html } = enviado()
    const pos = (t: string) => html.indexOf(t)
    // Las líneas primero; luego el botón grande, el de borde y las demás ligas, en el orden en que llegan.
    expect(pos('Pagar con tarjeta')).toBeGreaterThan(pos('Para seguir con él'))
    expect(pos('Pagar por transferencia')).toBeGreaterThan(pos('Pagar con tarjeta'))
    expect(pos('Ya te pagué')).toBeGreaterThan(pos('Pagar por transferencia'))
    expect(pos('Sube a &lt;Premium&gt;')).toBeGreaterThan(pos('Ya te pagué'))
    expect(html).toContain(`href="${base}?accion=tarjeta"`)
    expect(html).toContain('border: 1px solid #000') // el segundo botón, con borde
  })

  it('escapa líneas, negocio, etiquetas y ligas en el html', async () => {
    await emailService.sendAvisoDelPlanEmail('duena@example.com', datos)
    const { html } = enviado()
    expect(html).toContain('Tu plan Básico &lt;2&gt; vence el 4-ene.')
    expect(html).toContain('Tienda &lt;Centro&gt;')
    expect(html).not.toContain('Básico <2>')
    expect(html).not.toContain('<Premium>')
    expect(html).toContain('accion=ya-pague&amp;x=&quot;y&quot;')
  })

  it('el texto plano trae las líneas y cada botón con su liga', async () => {
    await emailService.sendAvisoDelPlanEmail('duena@example.com', datos)
    const { text } = enviado()
    expect(text).toContain('Tu plan Básico <2> vence el 4-ene.\n\nPara seguir con él, págalo antes de esa fecha.')
    for (const b of datos.botones) expect(text).toContain(`${b.label}: ${b.url}`)
    expect(text).toContain('Servicios Tecnologicos Avo S.A. de C.V.')
  })

  it('con un solo botón no hay botón de borde', async () => {
    await emailService.sendAvisoDelPlanEmail('duena@example.com', { ...datos, botones: [datos.botones[0]] })
    expect(enviado().html).not.toContain('border: 1px solid #000')
  })
})
