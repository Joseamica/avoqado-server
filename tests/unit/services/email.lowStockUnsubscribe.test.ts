import emailService from '../../../src/services/email.service'
import { NotificationType } from '@prisma/client'

// We only care about what sendLowStockDigestEmail passes to the transport.
const sendSpy = jest.spyOn(emailService as any, 'sendEmail').mockResolvedValue(true)

const baseData = {
  venueName: 'Mindform',
  items: [{ name: 'Leche de Avena', category: 'DAIRY', currentStock: 1, reorderPoint: 4, unit: 'LITER', isOutOfStock: false }],
  dashboardUrl: 'https://dash/x',
  preferencesUrl: 'https://dash/x/notifications/preferences',
}
const UNSUB = 'https://api.avoqado.io/api/v1/public/unsubscribe?token=TOK123'

beforeEach(() => sendSpy.mockClear())

// Silence the unused import lint (kept to document the type this email covers).
void NotificationType

describe('sendLowStockDigestEmail — one-click unsubscribe wiring', () => {
  it('sets RFC 8058 List-Unsubscribe headers when an unsubscribeUrl is given', async () => {
    await emailService.sendLowStockDigestEmail('jose@example.com', { ...baseData, unsubscribeUrl: UNSUB })

    const opts = sendSpy.mock.calls[0][0] as any
    expect(opts.headers).toEqual({
      'List-Unsubscribe': `<${UNSUB}>`,
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
    })
  })

  it('embeds the unsubscribe link in BOTH the html and the plain-text body', async () => {
    await emailService.sendLowStockDigestEmail('jose@example.com', { ...baseData, unsubscribeUrl: UNSUB })

    const opts = sendSpy.mock.calls[0][0] as any
    expect(opts.html).toContain(UNSUB)
    expect(opts.html).toContain('Dejar de recibir estas alertas por correo')
    expect(opts.text).toContain(UNSUB)
  })

  it('regression: no unsubscribe headers when no unsubscribeUrl (backwards compatible)', async () => {
    await emailService.sendLowStockDigestEmail('jose@example.com', baseData)

    const opts = sendSpy.mock.calls[0][0] as any
    expect(opts.headers).toBeUndefined()
    // Still renders the preferences link + a subject with no emoji.
    expect(opts.html).toContain(baseData.preferencesUrl)
    expect(opts.subject).toBe('Alertas de bajas existencias en Mindform')
    expect(opts.text.length).toBeGreaterThan(0)
  })

  it('puts each purchase reminder link on a line that ends with a real newline', async () => {
    const overdueUrl = 'https://dash/x/orders/overdue'
    const newUrl = 'https://dash/x/orders/new'
    const pendingUrl = 'https://dash/x/orders?pendientes=1'
    const order = { orderNumber: 'PO-001', total: '116.00', items: ['1 kg de harina'], moreItems: 0 }
    await emailService.sendLowStockDigestEmail('qa@example.test', {
      ...baseData,
      pending: {
        count: 2,
        url: pendingUrl,
        orders: [
          { ...order, url: overdueUrl, overdue: true },
          { ...order, orderNumber: 'PO-002', total: null, url: newUrl, overdue: false }, // no ve costos
        ],
      },
    })

    const { text } = sendSpy.mock.calls[0][0] as { text: string }
    expect(text).not.toContain('\\n')
    expect(text).toContain('PO-001 · 1 kg de harina · $116.00 MXN con IVA — ')
    expect(text).toContain('PO-002 · 1 kg de harina — ')
    expect(text).toContain(`Revisar y enviar: ${overdueUrl}\n\nÓrdenes nuevas\n`)
    expect(text).toContain(`Revisar y enviar: ${newUrl}\n\nVer órdenes de compra por enviar: ${pendingUrl}\n`)
  })
})
