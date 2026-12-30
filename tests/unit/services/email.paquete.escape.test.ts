/**
 * Compra de paquete, invitación al equipo y comprobante SPEI rechazado escapan en el HTML lo que escribe una persona
 * (hz:6034db65:D1; misma familia que email.reservaciones.escape.test.ts). El texto plano no se escapa.
 */
import emailService from '@/services/email.service'

const LIGA = '<a href="https://x.example">FT</a>'
const ESCAPADA = '&lt;a href=&quot;https://x.example&quot;&gt;FT&lt;/a&gt;'

let envio: jest.SpyInstance
beforeEach(() => {
  envio = jest.spyOn(emailService, 'sendEmail').mockResolvedValue(true)
})
afterEach(() => envio.mockRestore())

function revisa(veces: number) {
  const { html, text } = envio.mock.calls[0][0]
  expect(html).not.toContain('<a href="https://x.example"')
  expect(html.split(ESCAPADA).length - 1).toBe(veces)
  expect(text).toContain(LIGA)
}

it('compra de paquete: comprador, negocio, paquete y renglones', async () => {
  await emailService.sendCreditPackPurchaseEmail('a@correo.mx', {
    customerName: LIGA,
    venueName: LIGA,
    venueSlug: 'estudio',
    packName: LIGA,
    itemLines: [`5 sesiones de ${LIGA}`],
    amountPaid: 100,
    validUntilIso: null,
    purchaseRef: 'ABC123',
  })
  // <title> (paquete y negocio), encabezado, saludo, gracias, paquete, renglón, saldo y pie.
  revisa(9)
})

it('invitación al equipo: quien invita, negocio, puesto y organización', async () => {
  await emailService.sendTeamInvitation('a@correo.mx', {
    inviterName: LIGA,
    venueName: LIGA,
    organizationName: LIGA,
    role: 'WAITER',
    roleDisplayName: LIGA,
    inviteLink: 'https://app.avoqado.io/invite/abc',
  })
  revisa(5)
  expect(envio.mock.calls[0][0].html).toContain('href="https://app.avoqado.io/invite/abc"')
})

it('comprobante SPEI rechazado: el motivo y la dirección del botón', async () => {
  await emailService.sendTerminalOrderSpeiRejected({
    order: { orderNumber: 'AVQ-1', contactEmail: 'a@correo.mx' } as any,
    items: [],
    reason: LIGA,
    orderDetailUrl: `https://app.avoqado.io/venues/${LIGA}/pedido`,
  })
  revisa(2)
})

it.each([
  [false, true],
  [true, false],
])('invitación con sinPanel=%s: ¿promete el panel? %s (hz:e255fb63:D1)', async (sinPanel, promete) => {
  await emailService.sendTeamInvitation('a@correo.mx', {
    inviterName: 'Nora',
    organizationName: 'Negocio',
    venueName: 'Centro',
    role: 'CASHIER',
    inviteLink: 'https://x.example/i',
    sinPanel,
  })
  const { html, text } = envio.mock.calls[0][0]
  expect(html.includes('acceso al panel')).toBe(promete)
  expect(html.includes('la caja o la terminal')).toBe(!promete)
  expect(text.includes('la caja o la terminal')).toBe(!promete)
})
