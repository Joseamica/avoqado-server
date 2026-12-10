/**
 * `sendPurchaseOrderEmail`: la etiqueta del impuesto (D8, hz:b269897f:D8). `taxRate: null` = orden POR RENGLÓN: no hay una tasa
 * única que imprimir, así que dice «IVA estimado» sin porcentaje. Con una tasa, sale como siempre («Impuesto estimado (16%)»).
 */
const mockSend = jest.fn()

jest.mock('resend', () => ({
  __esModule: true,
  Resend: jest.fn().mockImplementation(() => ({ emails: { send: mockSend } })),
}))

const base = {
  orderNumber: 'PO-0001',
  orderDate: '2026-12-08T04:33:00.000Z',
  venueName: 'Un negocio',
  venueAddress: 'Calle 1',
  venueCity: 'CDMX',
  venueState: 'CDMX',
  venueZipCode: '01000',
  supplierName: 'Proveedor',
  supplierEmail: 'compras@proveedor-harinero.mx',
  staffName: 'Compras',
  staffEmail: '',
  items: [{ name: 'Harina', quantity: 10, unit: 'kg', unitPrice: '10.00', total: '100.00' }],
  subtotal: '200.00',
  taxAmount: '16.00',
  total: '216.00',
}

describe('sendPurchaseOrderEmail · etiqueta del impuesto', () => {
  beforeEach(() => {
    jest.resetModules()
    mockSend.mockReset()
    mockSend.mockResolvedValue({ data: { id: 'e-1' }, error: null })
    process.env.RESEND_API_KEY = 're_test_key'
  })
  afterAll(() => {
    delete process.env.RESEND_API_KEY
  })

  const enviar = async (datos: Record<string, unknown>) => {
    const mod = await import('../../../src/services/resend.service')
    await expect(mod.sendPurchaseOrderEmail({ ...base, ...datos } as never)).resolves.toBe(true)
    return mockSend.mock.calls[0][0] as { html: string; text: string }
  }

  it('🔴 taxRate null (por renglón): «IVA estimado» sin porcentaje, HTML y texto', async () => {
    const { html, text } = await enviar({ taxRate: null })
    expect(html).toContain('>IVA estimado</td>')
    expect(text).toContain('IVA estimado: $16.00')
    expect(`${html}${text}`).not.toContain('Impuesto estimado')
    expect(`${html}${text}`).not.toMatch(/IVA estimado \(/)
  })

  it('por renglón con comisión: la comisión conserva su porcentaje', async () => {
    const { text } = await enviar({ taxRate: null, commission: { rate: 0.05, amount: '10.00' }, total: '226.00' })
    expect(text).toContain('IVA estimado: $16.00')
    expect(text).toContain('Comision (5%): $10.00')
  })

  it('con tasa (cabecera): igual que antes, «Impuesto estimado (16%)»', async () => {
    const { html, text } = await enviar({ taxRate: 0.16, subtotal: '100.00', total: '116.00' })
    expect(html).toContain('Impuesto estimado (16%)')
    expect(text).toContain('Impuesto estimado (16%): $16.00')
    expect(`${html}${text}`).not.toContain('IVA estimado')
  })

  it('con tasa 0 e importe (un impuesto fijo chico): «Impuesto estimado» sin porcentaje, como antes', async () => {
    const { text } = await enviar({ taxRate: 0, taxAmount: '0.01' })
    expect(text).toContain('Impuesto estimado: $0.01')
  })
})
