import { FacturapiProvider, ProviderHttpError, esRechazoConfirmado } from '@/services/fiscal/providers/facturapi.provider'

const params = {
  receptor: { rfc: 'EKU9003173C9', razonSocial: 'ESCUELA KEMPER', regimenFiscal: '601', codigoPostal: '64000', usoCfdi: 'G03' },
  items: [],
  formaPago: '01',
  metodoPago: 'PUE' as const,
  idempotencyKey: 'key#1',
  externalId: 'key#1',
}

describe('contrato HTTP de timbrado', () => {
  let fetchMock: jest.SpyInstance
  beforeEach(() => {
    fetchMock = jest.spyOn(global, 'fetch')
  })
  afterEach(() => fetchMock.mockRestore())
  it('conserva identidad en el cuerpo y pending sin inventar UUID ni valid', async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ id: 'pending-id', status: 'pending' }), { status: 202 }))
    expect(await new FacturapiProvider('sk_test_fake').createInvoice(params)).toMatchObject({
      providerInvoiceId: 'pending-id',
      status: 'pending',
      uuid: null,
    })
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toMatchObject({ external_id: 'key#1', idempotency_key: 'key#1' })
  })
  it.each([400, 422, 500])('conserva HTTP %s y code del PAC', async status => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ code: 'invalid_request', message: 'Dato inválido' }), { status }))
    await expect(new FacturapiProvider('sk_test_fake').createInvoice(params)).rejects.toMatchObject({
      status,
      code: 'invalid_request',
      message: 'Dato inválido',
    })
  })
  it('sólo el primer envío con 4xx confirmado es definitivo', () => {
    expect(esRechazoConfirmado(new ProviderHttpError(400, 'invalid_request', 'bad'), true)).toBe(true)
    expect(esRechazoConfirmado(new ProviderHttpError(400, 'product_key_not_found', 'bad'), true)).toBe(true)
    expect(esRechazoConfirmado(new ProviderHttpError(400, 'invoice_stamping_validation_error', 'bad'), true)).toBe(true)
    expect(esRechazoConfirmado(new ProviderHttpError(500, 'invalid_request', 'bad'), true)).toBe(false)
    expect(esRechazoConfirmado(new ProviderHttpError(422, 'unknown', 'bad'), true)).toBe(false)
    expect(esRechazoConfirmado(new ProviderHttpError(400, 'invalid_request', 'bad'), false)).toBe(false)
    expect(esRechazoConfirmado(new Error('network'), true)).toBe(false)
  })
  const globalParams = {
    receptor: {
      legal_name: 'PÚBLICO EN GENERAL' as const,
      tax_id: 'XAXX010101000' as const,
      tax_system: '616' as const,
      address: { zip: '64000' },
    },
    items: [],
    payment_form: '04',
    use: 'S01' as const,
    global: { periodicity: 'month' as const, months: '05', year: 2026 },
    externalId: 'global#1',
    idempotencyKey: 'global#1',
  }
  it.each([400, 422, 500])('global conserva HTTP%s y code', async status => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ code: 'invalid_request', message: 'bad' }), { status }))
    await expect(new FacturapiProvider('sk_test_fake').createGlobalInvoice(globalParams)).rejects.toMatchObject({
      status,
      code: 'invalid_request',
    })
  })
  it('global pending conserva ambas identidades protocolo1', async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ id: 'pending', status: 'pending' }), { status: 202 }))
    expect(await new FacturapiProvider('sk_test_fake').createGlobalInvoice(globalParams)).toMatchObject({ status: 'pending', uuid: null })
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toMatchObject({ type: 'I', external_id: 'global#1', idempotency_key: 'global#1' })
  })
  it('🔴 nómina: el recibo viaja con la llave que impide timbrarlo dos veces, y conserva el code del 409 (hz:9bf53679:D1)', async () => {
    const recibo = {
      receptor: { rfc: 'XAXX010101000', nombre: 'QA', codigoPostal: '64000' },
      fechaFinalPago: '2026-06-30',
      percepciones: [],
      deducciones: [],
      otrosPagos: [],
      idempotencyKey: 'payroll#1',
    } as never
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ id: 'n1', status: 'valid', uuid: 'u1' }), { status: 200 }))
    expect(await new FacturapiProvider('sk_test_fake').createPayrollReceipt(recibo)).toMatchObject({ status: 'valid', uuid: 'u1' })
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toMatchObject({
      type: 'N',
      external_id: 'payroll#1',
      idempotency_key: 'payroll#1',
    })
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ code: 'idempotency_key_in_use', message: 'x' }), { status: 409 }))
    await expect(new FacturapiProvider('sk_test_fake').createPayrollReceipt(recibo)).rejects.toMatchObject({
      status: 409,
      code: 'idempotency_key_in_use',
    })
  })
  it('global legacy no inventa idempotency_key', async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ id: 'pending', status: 'pending' }), { status: 202 }))
    await new FacturapiProvider('sk_test_fake').createGlobalInvoice({
      ...globalParams,
      idempotencyKey: undefined,
      externalId: 'legacy-global',
    })
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).idempotency_key).toBeUndefined()
  })

  // C1 (Tarea 4): lo que viaja por el cable. Se lee el TEXTO del cuerpo, no el objeto: ahí se ve que `base` y `price` van como
  // NÚMEROS (137.931034, 50) y no como cadenas («137.931034», «50.000000»), y que sin sku ni base no aparece ni la llave.
  const itemSimple = {
    satProductKey: '01010101',
    satUnitKey: 'ACT',
    description: 'Venta',
    quantity: 1,
    unitPriceCents: 11600,
    discountCents: 0,
    objetoImp: '02',
    taxIncluded: true,
    taxes: [{ type: 'IVA' as const, factor: 'Tasa' as const, rate: 0.16, withholding: false }],
  }
  it('control — una global de hoy (sin sku ni base) no lleva ni la llave `sku` ni la llave `base` en el cuerpo HTTP', async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ id: 'pending', status: 'pending' }), { status: 202 }))
    await new FacturapiProvider('sk_test_fake').createGlobalInvoice({ ...globalParams, items: [itemSimple] })
    const cuerpo: string = fetchMock.mock.calls[0][1].body
    expect(cuerpo).not.toContain('"sku"')
    expect(cuerpo).not.toContain('"base"')
    expect(cuerpo).toContain('"price":116,')
  })
  it('🔴 C1: la global con varias bases manda `sku`, `base` y `price` como números en el cuerpo HTTP', async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ id: 'pending', status: 'pending' }), { status: 202 }))
    await new FacturapiProvider('sk_test_fake').createGlobalInvoice({
      ...globalParams,
      items: [
        {
          ...itemSimple,
          unitPriceCents: 28793,
          unitPriceDecimal: '287.931034',
          taxIncluded: false,
          sku: 'F-9',
          taxes: [
            { type: 'IVA' as const, factor: 'Tasa' as const, rate: 0.16, withholding: false, base: '137.931034' },
            { type: 'IVA' as const, factor: 'Exento' as const, rate: 0, withholding: false, base: '50.000000' },
          ],
        },
      ],
    })
    const cuerpo: string = fetchMock.mock.calls[0][1].body
    expect(cuerpo).toContain('"sku":"F-9"')
    expect(cuerpo).toContain('"price":287.931034,')
    expect(cuerpo).toContain('"factor":"Tasa","withholding":false,"base":137.931034}')
    expect(cuerpo).toContain('"factor":"Exento","withholding":false,"base":50}')
  })
})

// hz:b0c28cec:D1 — el SDK de Facturapi tira un `Error(message)` sin status ni code, y el panel terminaba en «Error interno». La
// subida del CSD va por `fetch` (igual que el timbrado) para conservar el `code` estable con el que se explica el rechazo.
describe('contrato HTTP de la subida del CSD', () => {
  let fetchMock: jest.SpyInstance
  beforeEach(() => {
    fetchMock = jest.spyOn(global, 'fetch')
  })
  afterEach(() => fetchMock.mockRestore())
  const subir = () =>
    new FacturapiProvider('sk_user_fake').uploadCsd({
      providerOrgId: 'org 1',
      cerBase64: Buffer.from('CER').toString('base64'),
      keyBase64: Buffer.from('KEY').toString('base64'),
      csdPassword: 'secreta',
    })

  it('PUT multipart a /organizations/{id}/certificate con cer, key y password, y devuelve el vencimiento', async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ id: 'org1', certificate: { expires_at: '2030-01-01T00:00:00.000Z' } })))
    expect(await subir()).toEqual({ csdExpiresAt: new Date('2030-01-01T00:00:00.000Z') })
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('https://www.facturapi.io/v2/organizations/org%201/certificate')
    expect(init.method).toBe('PUT')
    expect(init.headers).toEqual({ Authorization: 'Bearer sk_user_fake' })
    expect(init.signal).toBeDefined()
    const form = init.body as FormData
    expect(Buffer.from(await (form.get('cer') as Blob).arrayBuffer()).toString()).toBe('CER')
    expect(Buffer.from(await (form.get('key') as Blob).arrayBuffer()).toString()).toBe('KEY')
    expect(form.get('password')).toBe('secreta')
  })

  it('sin vencimiento en la respuesta ⇒ csdExpiresAt null', async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ id: 'org1', certificate: {} })))
    expect(await subir()).toEqual({ csdExpiresAt: null })
  })

  it.each([
    [400, 'private_key_password_incorrect', 'The private key password is incorrect.'],
    [400, 'csd_required', 'The certificate is not a CSD. Make sure you are not sending a FIEL.'],
    [500, null, 'Facturapi HTTP 500'],
  ])('HTTP %s ⇒ ProviderHttpError con status, code y mensaje del PAC', async (status, code, message) => {
    fetchMock.mockResolvedValue(
      new Response(code ? JSON.stringify({ ok: false, status, code, message }) : '<html>Bad gateway</html>', { status }),
    )
    const err = await subir().catch(e => e)
    expect(err).toBeInstanceOf(ProviderHttpError)
    expect(err).toMatchObject({ status, code, message })
  })
})
