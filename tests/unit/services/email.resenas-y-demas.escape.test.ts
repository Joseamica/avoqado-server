/**
 * Segunda pasada (hz:882a0b95:D1): reseña mala, recibo, cobranza, planes, tarjeta de sellos, resumen de ventas, KYC y avisos
 * escapan en el HTML lo que escribe una persona. Los correos que no pasan por `sendEmail` se capturan en el cliente de Resend.
 */
import { readFileSync } from 'fs'

const enviados: any[] = []
jest.mock('resend', () => ({
  Resend: jest.fn(() => ({
    emails: {
      send: jest.fn(async (o: any) => {
        enviados.push(o)
        return { data: { id: 'x' }, error: null }
      }),
    },
  })),
}))

const LIGA = '<a href="https://x.example">FT</a>'
const ESCAPADA = '&lt;a href=&quot;https://x.example&quot;&gt;FT&lt;/a&gt;'

let emailService: any
let resendService: any
let envio: jest.SpyInstance
beforeAll(async () => {
  process.env.RESEND_API_KEY = 're_prueba'
  process.env.BLUMON_KYC_EMAILS = 'banco@correo.mx'
  emailService = (await import('@/services/email.service')).default
  resendService = await import('@/services/resend.service')
})
beforeEach(() => {
  enviados.length = 0
  envio = jest.spyOn(emailService, 'sendEmail').mockResolvedValue(true)
})
afterEach(() => envio.mockRestore())

function limpio(html: string) {
  expect(html).not.toContain('<a href="https://x.example"')
  expect(html).toContain(ESCAPADA)
  expect(html).not.toContain('&amp;lt;') // nada escapado dos veces
}

const fecha = new Date('2026-12-10T12:00:00Z')
const cobranza = { venueName: LIGA, featureName: 'Inventario', billingPortalUrl: 'https://app.avoqado.io/b', locale: 'es' }

const porSendEmail: [string, () => Promise<unknown>][] = [
  [
    'recibo: nombre, dirección y quién atendió',
    () =>
      emailService.sendReceiptEmail('a@correo.mx', {
        venueName: LIGA,
        venueAddress: LIGA,
        venueCity: LIGA,
        venueState: LIGA,
        venueLogoUrl: LIGA,
        receiptNumber: '1',
        orderNumber: LIGA,
        processedBy: LIGA,
        paymentDate: '10 dic',
        paymentMethod: 'Efectivo',
        items: [{ name: LIGA, quantity: 1, totalPrice: 10 }],
        subtotal: 10,
        taxAmount: 0,
        tipAmount: 0,
        totalAmount: 10,
        receiptUrl: 'https://app.avoqado.io/r/1',
      }),
  ],
  ['fin de prueba', () => emailService.sendTrialEndingEmail('a@correo.mx', { ...cobranza, trialEndDate: fecha })],
  [
    'pago fallido',
    () => emailService.sendPaymentFailedEmail('a@correo.mx', { ...cobranza, attemptCount: 1, amountDue: 100, currency: 'mxn' }),
  ],
  [
    'suscripción suspendida',
    () => emailService.sendSubscriptionSuspendedEmail('a@correo.mx', { ...cobranza, suspendedAt: fecha, gracePeriodEndsAt: fecha }),
  ],
  [
    'suscripción cancelada',
    () => emailService.sendSubscriptionCanceledEmail('a@correo.mx', { ...cobranza, canceledAt: fecha, suspendedAt: fecha }),
  ],
  ['prueba vencida', () => emailService.sendTrialExpiredEmail('a@correo.mx', { ...cobranza, expiredAt: fecha })],
  [
    'tarjeta de sellos',
    () =>
      emailService.sendWalletPassEmail('a@correo.mx', {
        customerName: LIGA,
        venueName: LIGA,
        rewardLabel: LIGA,
        stampsEarned: 1,
        stampsRequired: 10,
        applePassUrl: 'https://app.avoqado.io/a',
        googlePassUrl: 'https://app.avoqado.io/g',
      }),
  ],
]

it.each(porSendEmail)('%s', async (_n, mandar) => {
  await mandar()
  limpio(envio.mock.calls[0][0].html)
})

const porResend: [string, () => Promise<unknown>][] = [
  [
    'KYC: documento subido',
    () =>
      resendService.sendKycDocumentUploadedNotification({
        venueName: LIGA,
        documentLabel: LIGA,
        fileName: LIGA,
        kycStatus: LIGA,
        downloadUrl: 'https://app.avoqado.io/d',
        venueId: 'v1',
        venueSlug: 'negocio',
        documentKey: 'ineUrl',
        fileBuffer: Buffer.from('x'),
        contentType: 'application/pdf',
        uploadedAt: fecha,
      }),
  ],
  [
    'KYC: solicitud',
    () => resendService.sendKycSubmissionNotification({ venueName: LIGA, venueId: 'v1', actionUrl: '/kyc', recipients: ['a@correo.mx'] }),
  ],
  ['aviso genérico', () => resendService.sendNotificationEmail('a@correo.mx', 'Aviso', LIGA, LIGA)],
  [
    'KYC: alta enviada al procesador',
    () =>
      resendService.sendKycDocumentsToBlumon({
        venueName: LIGA,
        venueId: 'v1',
        entityType: 'PERSONA_FISICA',
        businessActivity: LIGA,
        rfc: LIGA,
        clabe: LIGA,
        bankName: LIGA,
        accountHolder: LIGA,
        ownerName: LIGA,
        ownerEmail: LIGA,
        ownerPhone: LIGA,
        approvedBy: LIGA,
        approvalDate: fecha,
        documents: {},
      }),
  ],
]

it.each(porResend)('%s', async (_n, mandar) => {
  await mandar()
  limpio(enviados[0].html)
})

it('plantilla de planes: escapa ella sola, y quien la llama ya no (nombre con apóstrofe una sola vez)', () => {
  const html = emailService.buildPlanEmailHtml({
    locale: 'es',
    title: LIGA,
    venueName: "O'Brien",
    bodyHtml: '',
    ctaLabel: 'Ver',
    ctaUrl: 'https://app.avoqado.io',
  })
  limpio(html)
  expect(html).toContain('O&#39;Brien')
  const fuente = readFileSync('src/services/email.service.ts', 'utf8')
  expect(fuente).not.toMatch(/(title|venueName): (escapeHtml|esc)\(/)
})

// Estos correos arman su HTML dentro de funciones que leen la base: se comprueba que ningún dato de persona entre crudo.
it.each([
  ['src/services/dashboard/badReviewNotification.service.ts', /\$\{data\.(comment|customerName|waiterName|venueName|tableNumber)\}/],
  ['src/services/dashboard/cambioDeCorreo.service.ts', /Hola\$\{staff\.firstName \? ` \$\{staff\.firstName\}/],
  ['src/services/dashboard/notification.dashboard.service.ts', /<p>\$\{notification\.message\}/],
  ['src/services/reservation/kioskOutreach.service.ts', /Hola \$\{row\.customer\.firstName/],
  ['src/jobs/venue-commission-settlement.job.ts', />\$\{(r|v)\.venueName\}</],
])('%s no mete datos de personas crudos en el HTML', (archivo, crudo) => {
  const fuente = readFileSync(archivo, 'utf8')
  const html = fuente.split('\n').filter(l => /<(p|td|h\d|strong|title|div)\b/.test(l))
  expect(html.join('\n')).not.toMatch(crudo)
  expect(fuente).toContain('escapeHtml(')
})
