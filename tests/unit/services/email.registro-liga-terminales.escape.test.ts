/**
 * Registro, contraseña, liga de pago pagada, pedido de terminales y comentario de la TPV escapan en el HTML lo que escribe
 * una persona (hz:9274cfdc:D1; misma familia que email.reservaciones.escape.test.ts). El texto plano no se escapa.
 * Cada campo de texto lleva una liga: si UNO se queda sin escapar, la prueba falla.
 */
import emailService from '@/services/email.service'

const LIGA = '<a href="https://x.example">FT</a>'

let envio: jest.SpyInstance
const fetchOriginal = global.fetch
beforeAll(() => {
  process.env.ORDER_NOTIFICATIONS_EMAIL = 'equipo@avoqado.io'
  global.fetch = jest.fn().mockResolvedValue({ ok: false }) as any
})
afterAll(() => {
  global.fetch = fetchOriginal
})
beforeEach(() => {
  envio = jest.spyOn(emailService, 'sendEmail').mockResolvedValue(true)
})
afterEach(() => envio.mockRestore())

const order = {
  id: 'o1',
  orderNumber: LIGA,
  currency: 'MXN',
  contactName: LIGA,
  contactEmail: LIGA,
  contactPhone: LIGA,
  shippingAddress: LIGA,
  shippingAddress2: LIGA,
  shippingCity: LIGA,
  shippingState: LIGA,
  shippingZip: LIGA,
  shippingCountry: LIGA,
  stripeReceiptUrl: LIGA,
  subtotalCents: 100,
  taxCents: 16,
  totalCents: 116,
}
const items = [{ productName: LIGA, quantity: 1, unitPriceCents: 100 }]
const speiRecipient = { beneficiary: LIGA, clabe: LIGA, bank: LIGA, rfc: LIGA }
const compra = {
  venueName: LIGA,
  contactName: LIGA,
  contactEmail: LIGA,
  quantity: 1,
  productName: LIGA,
  productPrice: 100,
  shippingAddress: LIGA,
  shippingCity: LIGA,
  shippingState: LIGA,
  shippingPostalCode: LIGA,
  shippingCountry: LIGA,
  shippingSpeed: 'standard',
  subtotal: 100,
  shippingCost: 0,
  tax: 16,
  totalAmount: 116,
  currency: LIGA,
  orderDate: '2026-12-10T12:00:00.000Z',
}

const casos: [string, () => Promise<unknown>][] = [
  [
    'verificación de correo del registro',
    () => emailService.sendEmailVerification('a@correo.mx', { firstName: LIGA, verificationCode: '123456' }),
  ],
  [
    'restablecer contraseña',
    () =>
      emailService.sendPasswordResetEmail('a@correo.mx', {
        firstName: LIGA,
        resetLink: 'https://app.avoqado.io/r/abc',
        expiresInMinutes: 60,
      }),
  ],
  [
    'liga de pago pagada (nombre y correo de quien paga)',
    () =>
      emailService.sendPaymentLinkPaidEmail('dueno@correo.mx', {
        recipientName: LIGA,
        venueName: LIGA,
        linkTitle: LIGA,
        linkShortCode: LIGA,
        customerName: LIGA,
        customerEmail: LIGA,
        amountPaid: 100,
        paidAtLong: LIGA,
        dashboardUrl: 'https://app.avoqado.io/ligas',
      }),
  ],
  ['compra de terminales (comprador)', () => emailService.sendTerminalPurchaseEmail('a@correo.mx', compra)],
  ['compra de terminales (equipo)', () => emailService.sendTerminalPurchaseAdminNotification(compra)],
  ['pedido: pago confirmado', () => emailService.sendTerminalOrderPaymentConfirmed({ order, items } as any)],
  [
    'pedido: asignar series (equipo)',
    () =>
      emailService.sendTerminalOrderSerialAssignmentRequest({
        order,
        items,
        serialAssignmentUrl: 'https://app.avoqado.io/s',
        adminUiUrl: 'https://app.avoqado.io/a',
      } as any),
  ],
  [
    'pedido: enviado',
    () =>
      emailService.sendTerminalOrderTerminalsShipped({
        order,
        terminals: [{ name: LIGA, brand: LIGA, model: LIGA, serialNumber: LIGA, activationCode: LIGA }],
      } as any),
  ],
  [
    'pedido: datos SPEI',
    () => emailService.sendTerminalOrderSpeiInstructions({ order, items, speiRecipient, orderDetailUrl: LIGA } as any),
  ],
  [
    'pedido: comprobante SPEI (equipo, con Aprobar y Rechazar)',
    () =>
      emailService.sendTerminalOrderSpeiProofForSales({
        order,
        items,
        proofUrl: LIGA,
        proofMimeType: 'image/png',
        approveUrl: 'https://app.avoqado.io/ok',
        rejectUrl: 'https://app.avoqado.io/no',
        adminUiUrl: 'https://app.avoqado.io/a',
        isResubmit: false,
      } as any),
  ],
  ['pedido: SPEI rechazado', () => emailService.sendTerminalOrderSpeiRejected({ order, reason: LIGA, orderDetailUrl: LIGA } as any)],
  [
    'pedido: recordatorio SPEI',
    () =>
      emailService.sendTerminalOrderSpeiReminder({
        order,
        speiRecipient,
        orderDetailUrl: LIGA,
        daysSinceCreation: 2,
        daysRemaining: 3,
      } as any),
  ],
  [
    'comentario desde la TPV (equipo)',
    () =>
      emailService.sendTpvFeedbackEmail({
        feedbackType: 'bug',
        message: LIGA,
        venueSlug: LIGA,
        appVersion: LIGA,
        buildVersion: LIGA,
        androidVersion: LIGA,
        deviceModel: LIGA,
        deviceManufacturer: LIGA,
      }),
  ],
]

it.each(casos)('%s', async (_nombre, mandar) => {
  await mandar()
  const { html, text } = envio.mock.calls[0][0]
  expect(html).not.toContain('<a href="https://x.example"')
  expect(html).toContain('&lt;a href=&quot;https://x.example&quot;&gt;FT&lt;/a&gt;')
  expect(text ?? '').not.toContain('&lt;') // el comentario de la TPV no manda texto plano
})
