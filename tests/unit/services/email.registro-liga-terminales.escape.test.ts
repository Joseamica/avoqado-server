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
    'pedido: terminal preparada',
    () =>
      emailService.sendTerminalOrderTerminalsShipped({
        order,
        terminals: [{ name: LIGA, brand: LIGA, model: LIGA, serialNumber: LIGA, activationCode: LIGA }],
      } as any),
  ],
  [
    'pedido: va en camino (la paquetería y la guía las teclea una persona)',
    () =>
      emailService.sendTerminalOrderOnItsWay({
        order: { ...order, carrier: LIGA, trackingNumber: LIGA },
        orderDetailUrl: LIGA,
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

// hz:7ec64f51:D8 — «En camino» sólo lo dice el correo del envío, que lleva la guía.
describe('pedido de terminal: preparada no es enviada', () => {
  const pedido = { ...order, orderNumber: 'TPV-1', contactEmail: 'dueno@correo.mx' }

  it('el de la serie dice que ya se preparó y que la guía llega después, con serie y código', async () => {
    await emailService.sendTerminalOrderTerminalsShipped({
      order: pedido,
      terminals: [{ name: 'Caja 1', brand: 'PAX', model: 'A910S', serialNumber: 'SERIE-1', activationCode: 'ABC123' }],
    } as any)
    const { subject, html, text } = envio.mock.calls[0][0]
    for (const parte of [subject, html, text]) {
      expect(parte).toContain('Ya preparamos tu terminal')
      expect(parte).not.toMatch(/en camino|enviado/i)
    }
    for (const parte of [html, text]) {
      expect(parte).toContain('número de guía')
      expect(parte).toContain('SERIE-1')
      expect(parte).toContain('ABC123')
    }
  })

  it('con varias, habla en plural', async () => {
    const terminal = { name: 'Caja', brand: 'PAX', model: 'A910S', serialNumber: 'S', activationCode: 'A' }
    await emailService.sendTerminalOrderTerminalsShipped({ order: pedido, terminals: [terminal, terminal] } as any)
    expect(envio.mock.calls[0][0].subject).toContain('Ya preparamos tus terminales')
  })

  it('el del envío lleva paquetería, guía y el botón a su pedido', async () => {
    await expect(
      emailService.sendTerminalOrderOnItsWay({
        order: { ...pedido, carrier: 'DHL', trackingNumber: 'GUIA-77' },
        orderDetailUrl: 'https://app.avoqado.io/pedido',
      } as any),
    ).resolves.toBe(true)
    const { to, subject, html, text } = envio.mock.calls[0][0]
    expect(to).toBe('dueno@correo.mx')
    expect(subject).toContain('Tu pedido va en camino')
    for (const parte of [html, text]) {
      expect(parte).toContain('DHL')
      expect(parte).toContain('GUIA-77')
      expect(parte).toContain('Ver mi pedido')
      expect(parte).toContain('https://app.avoqado.io/pedido')
    }
  })

  it('al corregir la guía dice que ésta es la correcta, no «va en camino» otra vez (hz:7ec64f51:D15)', async () => {
    await emailService.sendTerminalOrderOnItsWay({
      order: { ...pedido, carrier: 'DHL', trackingNumber: 'BUENA' },
      orderDetailUrl: 'https://app.avoqado.io/pedido',
      corrige: true,
    } as any)
    const { subject, html, text } = envio.mock.calls[0][0]
    expect(subject).toContain('Corregimos el número de guía de tu pedido')
    for (const parte of [html, text]) {
      expect(parte).toContain('BUENA')
      expect(parte).toMatch(/La que te mandamos antes estaba mal/)
      expect(parte).not.toContain('va en camino')
    }
  })

  it('si Resend no lo aceptó, devuelve `false`', async () => {
    envio.mockResolvedValue(false)
    await expect(emailService.sendTerminalOrderOnItsWay({ order: pedido, orderDetailUrl: 'x' } as any)).resolves.toBe(false)
  })
})

// hz:7ec64f51:D11 — Resend descarta la segunda sólo si la llave llega hasta él y el correo es idéntico.
it('el recordatorio SPEI lleva su llave hasta `sendEmail` y sale idéntico otro día', async () => {
  const datos = {
    order,
    speiRecipient,
    orderDetailUrl: 'https://app.avoqado.io/p',
    daysSinceCreation: 3,
    daysRemaining: 11,
    idempotencyKey: 'recordatorio-spei:o1:3',
  } as any
  await emailService.sendTerminalOrderSpeiReminder(datos)
  jest.useFakeTimers({ now: Date.now() + 6 * 60 * 60 * 1000 })
  await emailService.sendTerminalOrderSpeiReminder(datos)
  jest.useRealTimers()
  expect(envio.mock.calls[0][0].idempotencyKey).toBe('recordatorio-spei:o1:3')
  expect(envio.mock.calls[1][0]).toEqual(envio.mock.calls[0][0])
})
