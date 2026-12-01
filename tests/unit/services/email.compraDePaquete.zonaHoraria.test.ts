import emailService from '../../../src/services/email.service'

// Kiosco (código r2 #23, 30-nov): el recibo de la compra de un paquete decía la vigencia con la zona del PROCESO. Para una
// compra en Tijuana con vencimiento 2026-12-02T06:30:00Z daba «2 de diciembre», mientras la página y la D3 dicen «1 de
// diciembre». Ahora usa la zona de la sucursal.
const sendSpy = jest.spyOn(emailService as any, 'sendEmail').mockResolvedValue(true)
beforeEach(() => sendSpy.mockClear())

async function cuerpos(timeZone?: string) {
  await emailService.sendCreditPackPurchaseEmail('mama@example.com', {
    customerName: 'Ana',
    venueName: 'Un negocio',
    venueSlug: 'un-negocio',
    packName: 'Paquete 20',
    itemLines: ['20 sesiones de Yoga'],
    amountPaid: 1250,
    currency: 'MXN',
    validUntilIso: '2026-12-02T06:30:00.000Z',
    purchaseRef: 'A1B2C3D4',
    timeZone,
  })
  return sendSpy.mock.calls[0][0] as { html: string; text: string }
}

describe('sendCreditPackPurchaseEmail · la vigencia en la zona de la sucursal', () => {
  it('🔴 en Tijuana dice «1 de diciembre» (como el celular y la D3), no el día siguiente', async () => {
    const { html, text } = await cuerpos('America/Tijuana')
    expect(text).toContain('Válido hasta 1 de diciembre de 2026')
    expect(html).toContain('Válido hasta 1 de diciembre de 2026')
  })

  it('en la Ciudad de México, ese mismo vencimiento es el 2 de diciembre', async () => {
    const { text } = await cuerpos('America/Mexico_City')
    expect(text).toContain('Válido hasta 2 de diciembre de 2026')
  })

  it('sin zona (llamadores viejos): Ciudad de México, nunca la zona del proceso', async () => {
    const { text } = await cuerpos(undefined)
    expect(text).toContain('Válido hasta 2 de diciembre de 2026')
  })
})
