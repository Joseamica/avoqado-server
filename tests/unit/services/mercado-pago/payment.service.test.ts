import nock from 'nock'
import { Readable } from 'stream'
import {
  buscarPagoPorReferencia,
  createPayment,
  ENVIO_COMPLETO_MS,
  getPayment,
  mpDijoQueNo,
  refundPayment,
} from '@/services/mercado-pago/payment.service'

// Prevent real network calls leaking from these tests
beforeAll(() => {
  // A prior nock suite in this Jest worker may have called nock.restore(); re-arm.
  if (!nock.isActive()) nock.activate()
  nock.disableNetConnect()
})
afterAll(() => {
  nock.cleanAll()
  nock.enableNetConnect()
  // Fully unpatch nock's global http interceptor so it can't leak into later
  // suites in the same Jest worker (flaky 501 / socket hang up in route tests).
  nock.restore()
})

const SELLER_TOKEN = 'APP_USR-test-seller-token'

describe('createPayment', () => {
  beforeEach(() => nock.cleanAll())

  it('POSTs /v1/payments with all required fields and application_fee in MXN', async () => {
    nock('https://api.mercadopago.com', {
      reqheaders: {
        authorization: `Bearer ${SELLER_TOKEN}`,
        'x-idempotency-key': 'idem-abc-123',
      },
    })
      .post('/v1/payments', body => {
        expect(body.token).toBe('card-token-xyz')
        expect(body.payment_method_id).toBe('visa')
        expect(body.installments).toBe(1)
        expect(body.transaction_amount).toBe(1000)
        expect(body.application_fee).toBe(50)
        expect(body.external_reference).toBe('order_42')
        expect(body.description).toBe('Sesión yoga')
        expect(body.payer.email).toBe('buyer@example.com')
        expect(body.binary_mode).toBe(false)
        return true
      })
      .reply(201, {
        id: 9999,
        status: 'approved',
        status_detail: 'accredited',
      })

    const result = await createPayment({
      accessToken: SELLER_TOKEN,
      token: 'card-token-xyz',
      paymentMethodId: 'visa',
      installments: 1,
      orderId: 'order_42',
      amountMxn: 1000,
      applicationFeeMxn: 50,
      description: 'Sesión yoga',
      payerEmail: 'buyer@example.com',
      idempotencyKey: 'idem-abc-123',
    })

    expect(result.id).toBe(9999)
    expect(result.status).toBe('approved')
    expect(result.status_detail).toBe('accredited')
  })

  it.each(['oxxo', 'clabe'])('omits token for %s and preserves the marketplace request', async paymentMethodId => {
    const scope = nock('https://api.mercadopago.com', {
      reqheaders: { authorization: `Bearer ${SELLER_TOKEN}`, 'x-idempotency-key': 'offline-cs-1' },
    })
      .post('/v1/payments', body => {
        expect(body).not.toHaveProperty('token')
        expect(body).toMatchObject({
          payment_method_id: paymentMethodId,
          installments: 1,
          transaction_amount: 275,
          application_fee: 5,
          external_reference: 'offline-cs-1',
          binary_mode: false,
          payer: { email: 'buyer@example.com', first_name: 'Ana', last_name: 'Pérez', identification: { type: 'CURP', number: 'ABC' } },
        })
        return true
      })
      .reply(201, { id: 9999, status: 'pending', status_detail: 'pending_waiting_payment' })
    const result = await createPayment({
      accessToken: SELLER_TOKEN,
      paymentMethodId,
      installments: 1,
      orderId: 'offline-cs-1',
      amountMxn: 275,
      applicationFeeMxn: 5,
      description: 'Pago',
      payerEmail: 'buyer@example.com',
      payerFirstName: 'Ana',
      payerLastName: 'Pérez',
      payerIdentificationType: 'CURP',
      payerIdentificationNumber: 'ABC',
      idempotencyKey: 'offline-cs-1',
    })
    expect(result.status).toBe('pending')
    expect(scope.isDone()).toBe(true)
  })

  // Medido en su ambiente de prueba (29-dic-2026): `application_fee: 0` → 400 «application_fee attribute must be positive».
  it('con la comisión en 0 no manda application_fee (hz:3e3883b6:D1)', async () => {
    let cuerpo: any
    nock('https://api.mercadopago.com')
      .post('/v1/payments', body => {
        cuerpo = body
        return true
      })
      .reply(201, { id: 1, status: 'approved', status_detail: 'accredited' })

    await createPayment({
      accessToken: SELLER_TOKEN,
      token: 't',
      paymentMethodId: 'visa',
      installments: 1,
      orderId: 'o',
      amountMxn: 100,
      applicationFeeMxn: 0,
      description: 'x',
      payerEmail: 'b@x.com',
      idempotencyKey: 'idem-cero',
    })
    expect(cuerpo).not.toHaveProperty('application_fee')
    expect(cuerpo.transaction_amount).toBe(100)
  })

  it('includes issuer_id when provided', async () => {
    nock('https://api.mercadopago.com')
      .post('/v1/payments', body => {
        expect(body.issuer_id).toBe('310')
        return true
      })
      .reply(201, { id: 1, status: 'approved', status_detail: 'accredited' })

    await createPayment({
      accessToken: SELLER_TOKEN,
      token: 't',
      paymentMethodId: 'visa',
      installments: 1,
      issuerId: '310',
      orderId: 'o',
      amountMxn: 100,
      applicationFeeMxn: 5,
      description: 'x',
      payerEmail: 'b@x.com',
      idempotencyKey: 'idem-2',
    })
  })

  it('includes payer identification when provided', async () => {
    nock('https://api.mercadopago.com')
      .post('/v1/payments', body => {
        expect(body.payer.identification).toEqual({ type: 'CURP', number: 'CURP123' })
        expect(body.payer.first_name).toBe('Juan')
        expect(body.payer.last_name).toBe('Pérez')
        return true
      })
      .reply(201, { id: 2, status: 'approved', status_detail: 'accredited' })

    await createPayment({
      accessToken: SELLER_TOKEN,
      token: 't',
      paymentMethodId: 'visa',
      installments: 1,
      orderId: 'o',
      amountMxn: 100,
      applicationFeeMxn: 5,
      description: 'x',
      payerEmail: 'b@x.com',
      payerFirstName: 'Juan',
      payerLastName: 'Pérez',
      payerIdentificationType: 'CURP',
      payerIdentificationNumber: 'CURP123',
      idempotencyKey: 'idem-3',
    })
  })

  it('omits identification when payerIdentificationType is undefined', async () => {
    nock('https://api.mercadopago.com')
      .post('/v1/payments', body => {
        expect(body.payer.identification).toBeUndefined()
        return true
      })
      .reply(201, { id: 3, status: 'approved', status_detail: 'accredited' })

    await createPayment({
      accessToken: SELLER_TOKEN,
      token: 't',
      paymentMethodId: 'visa',
      installments: 1,
      orderId: 'o',
      amountMxn: 100,
      applicationFeeMxn: 5,
      description: 'x',
      payerEmail: 'b@x.com',
      idempotencyKey: 'idem-4',
    })
  })

  it('passes notification_url when provided', async () => {
    nock('https://api.mercadopago.com')
      .post('/v1/payments', body => {
        expect(body.notification_url).toBe('https://api.avoqado.io/api/v1/webhooks/mercadopago')
        return true
      })
      .reply(201, { id: 4, status: 'approved', status_detail: 'accredited' })

    await createPayment({
      accessToken: SELLER_TOKEN,
      token: 't',
      paymentMethodId: 'visa',
      installments: 1,
      orderId: 'o',
      amountMxn: 100,
      applicationFeeMxn: 5,
      description: 'x',
      payerEmail: 'b@x.com',
      idempotencyKey: 'idem-5',
      notificationUrl: 'https://api.avoqado.io/api/v1/webhooks/mercadopago',
    })
  })

  it('surfaces MP error response with status code and body', async () => {
    nock('https://api.mercadopago.com').post('/v1/payments').reply(400, { error: 'invalid_card_token', message: 'token expired' })

    await expect(
      createPayment({
        accessToken: SELLER_TOKEN,
        token: 'expired-token',
        paymentMethodId: 'visa',
        installments: 1,
        orderId: 'o',
        amountMxn: 100,
        applicationFeeMxn: 5,
        description: 'x',
        payerEmail: 'b@x.com',
        idempotencyKey: 'idem-err',
      }),
    ).rejects.toThrow(/createPayment failed: 400/i)
  })

  it('returns three_ds_redirect_url when 3DS challenge is required', async () => {
    nock('https://api.mercadopago.com').post('/v1/payments').reply(201, {
      id: 7,
      status: 'pending',
      status_detail: 'pending_challenge',
      three_ds_redirect_url: 'https://acs.bank.com/3ds-challenge?txn=abc',
    })

    const result = await createPayment({
      accessToken: SELLER_TOKEN,
      token: 't',
      paymentMethodId: 'visa',
      installments: 1,
      orderId: 'o',
      amountMxn: 100,
      applicationFeeMxn: 5,
      description: 'x',
      payerEmail: 'b@x.com',
      idempotencyKey: 'idem-3ds',
    })

    expect(result.status).toBe('pending')
    expect(result.three_ds_redirect_url).toBe('https://acs.bank.com/3ds-challenge?txn=abc')
  })
})

describe('getPayment', () => {
  beforeEach(() => nock.cleanAll())

  it('GETs /v1/payments/:id with Bearer token', async () => {
    nock('https://api.mercadopago.com', {
      reqheaders: { authorization: `Bearer ${SELLER_TOKEN}` },
    })
      .get('/v1/payments/9999')
      .reply(200, {
        id: 9999,
        status: 'approved',
        status_detail: 'accredited',
        external_reference: 'order_42',
        transaction_amount: 1000,
        currency_id: 'MXN',
        date_approved: '2026-05-20T18:00:00.000Z',
        date_created: '2026-05-20T17:55:00.000Z',
        fee_details: [{ type: 'mercadopago_fee', amount: 29, fee_payer: 'collector' }],
        application_fee: 50,
        order: { id: 7777 },
      })

    const result = await getPayment(SELLER_TOKEN, '9999')
    expect(result.id).toBe(9999)
    expect(result.status).toBe('approved')
    expect(result.external_reference).toBe('order_42')
    expect(result.transaction_amount).toBe(1000)
    expect(result.application_fee).toBe(50)
    expect(result.order?.id).toBe(7777)
  })

  it('surfaces 404 when payment does not exist', async () => {
    nock('https://api.mercadopago.com').get('/v1/payments/nope').reply(404, { error: 'not_found', message: 'Payment not found' })

    await expect(getPayment(SELLER_TOKEN, 'nope')).rejects.toMatchObject({
      message: expect.stringMatching(/getPayment failed: 404/i),
      mpStatus: 404,
    })
  })
})

describe('refundPayment', () => {
  beforeEach(() => nock.cleanAll())

  it('POSTs partial refund with amount in MXN', async () => {
    nock('https://api.mercadopago.com', {
      reqheaders: {
        authorization: `Bearer ${SELLER_TOKEN}`,
        'x-idempotency-key': 'idem-refund-1',
      },
    })
      .post('/v1/payments/9999/refunds', body => {
        expect(body.amount).toBe(250)
        return true
      })
      .reply(201, {
        id: 11111,
        payment_id: 9999,
        amount: 250,
        status: 'approved',
      })

    const result = await refundPayment({
      accessToken: SELLER_TOKEN,
      paymentId: '9999',
      amount: 250,
      idempotencyKey: 'idem-refund-1',
    })

    expect(result.id).toBe(11111)
    expect(result.amount).toBe(250)
    expect(result.status).toBe('approved')
  })

  it('POSTs full refund (no amount in body) when amount is omitted', async () => {
    nock('https://api.mercadopago.com', {
      reqheaders: { 'x-idempotency-key': 'idem-refund-2' },
    })
      .post('/v1/payments/9999/refunds', body => {
        // Either empty object {} or no amount key
        expect(body.amount).toBeUndefined()
        return true
      })
      .reply(201, {
        id: 22222,
        payment_id: 9999,
        amount: 1000,
        status: 'approved',
      })

    const result = await refundPayment({
      accessToken: SELLER_TOKEN,
      paymentId: '9999',
      idempotencyKey: 'idem-refund-2',
    })

    expect(result.amount).toBe(1000)
    expect(result.status).toBe('approved')
  })

  it('surfaces MP error on refund failure', async () => {
    nock('https://api.mercadopago.com')
      .post('/v1/payments/9999/refunds')
      .reply(400, { error: 'amount_exceeds', message: 'Refund amount exceeds payment' })

    await expect(
      refundPayment({
        accessToken: SELLER_TOKEN,
        paymentId: '9999',
        amount: 999999,
        idempotencyKey: 'idem-refund-err',
      }),
    ).rejects.toThrow(/refundPayment failed: 400/i)
  })
})

// hz:57ef22f9:D4 — «no se cobró» sólo cuando MP lo dijo.
describe('¿se cobró? cuando se perdió la respuesta', () => {
  beforeEach(() => nock.cleanAll())
  const buscar = () =>
    nock('https://api.mercadopago.com')
      .get('/v1/payments/search')
      .query(q => q.external_reference === 'cs_mp_1')

  it.each([
    [400, true],
    [401, true],
    [429, true],
    [408, false],
    [409, false],
    [423, false], // «Already posted the same request in the last minute»: hay otro envío igual en camino
    [500, false],
    [undefined, false],
  ])('mpDijoQueNo(%s) = %s', (mpStatus, esperado) => expect(mpDijoQueNo(Object.assign(new Error('x'), { mpStatus }))).toBe(esperado))

  it.each(['2004', '2007', '3005'])('🔴 mpDijoQueNo: un 400 con la causa %s (falla de MP o un pago en otro estado) no es un no', causa =>
    expect(mpDijoQueNo(Object.assign(new Error('x'), { mpStatus: 400, mpCausas: [causa] }))).toBe(false),
  )

  // Medido el 29-dic en el ambiente de prueba de MP: con la respuesta cortada, el mismo envío contesta 423 mientras el primero sigue en
  // camino y, un segundo después, 200 con el MISMO cobro.
  describe('repite el mismo envío con la misma llave', () => {
    const envio = {
      accessToken: SELLER_TOKEN,
      token: 'tok',
      paymentMethodId: 'visa',
      installments: 1,
      orderId: 'cs_mp_1',
      amountMxn: 500,
      applicationFeeMxn: 5,
      description: 'Cena para dos',
      payerEmail: 'buyer@example.com',
      idempotencyKey: 'cs_mp_1',
    }
    const cuerpos: unknown[] = []
    const crear = () =>
      nock('https://api.mercadopago.com', { reqheaders: { 'x-idempotency-key': 'cs_mp_1' } }).post('/v1/payments', cuerpo => {
        cuerpos.push(cuerpo)
        return true
      })
    beforeEach(() => cuerpos.splice(0))

    it('🔴 se perdió la respuesta: la segunda vez MP devuelve el cobro que ya hizo', async () => {
      crear().replyWithError('socket hang up')
      crear().reply(423, { message: 'Already posted the same request in the last minute' })
      crear().reply(200, { id: 77, status: 'approved', status_detail: 'accredited' })
      await expect(createPayment(envio)).resolves.toMatchObject({ id: 77, status: 'approved' })
      expect(nock.isDone()).toBe(true)
      expect(cuerpos[2]).toEqual(cuerpos[0])
    }, 10_000)

    it('🔴 MP no pudo hablar con el banco (400, causa 2004): repite el mismo envío, como pide, y sale el cobro', async () => {
      crear().reply(400, { message: 'x', cause: [{ code: 2004, description: 'POST to Gateway Transactions API fail' }] })
      crear().reply(200, { id: 79, status: 'approved' })
      await expect(createPayment(envio)).resolves.toMatchObject({ id: 79 })
    }, 10_000)

    it.each([
      ['una lista, como en el ambiente de prueba', [{ code: 4050, description: 'payer.email must be a valid email' }], ['4050']],
      ['un solo objeto', { code: 3003 }, ['3003']],
      ['un texto', 'x', []],
      ['nada', undefined, []],
    ])('dice las causas de su «no» cuando vienen en %s', async (_como, cause, mpCausas) => {
      crear().reply(400, { message: 'x', cause })
      await expect(createPayment(envio)).rejects.toMatchObject({ mpStatus: 400, mpCausas })
    })

    it('un «no» firme al primer envío no se repite', async () => {
      crear().reply(400, { message: 'Card Token not found' })
      crear().reply(200, { id: 78, status: 'approved' })
      const error = await createPayment(envio).catch(e => e)
      expect(mpDijoQueNo(error)).toBe(true)
      expect(nock.pendingMocks()).toHaveLength(1)
    })

    it('🔴 sin respuesta y luego un «no»: el primero pudo cobrar, así que sigue sin saberse', async () => {
      crear().replyWithError('socket hang up')
      crear().reply(400, { message: 'Card Token not found' })
      const error = await createPayment(envio).catch(e => e)
      expect(String(error)).toContain('socket hang up')
      expect(mpDijoQueNo(error)).toBe(false)
    }, 10_000)

    it('MP caído: tres envíos y se rinde sin saber', async () => {
      crear().times(3).reply(500, {})
      crear().reply(200, { id: 79, status: 'approved' })
      const error = await createPayment(envio).catch(e => e)
      expect(mpDijoQueNo(error)).toBe(false)
      expect(cuerpos).toHaveLength(3)
    }, 10_000)

    /** Contesta por partes: la segunda mitad llega a los 150 ms, y el tope se cumple a los 50. */
    const aGotas = (status: number, cuerpo: string, corte: AbortController) =>
      crear().reply(status, () => {
        const respuesta = new Readable({ read() {} })
        respuesta.push(cuerpo.slice(0, 1))
        setTimeout(() => corte.abort(), 50)
        setTimeout(() => (respuesta.push(cuerpo.slice(1)), respuesta.push(null)), 150)
        return respuesta
      })

    it('🔴 MP contesta a gotas y se acaba el tope: no sale ningún otro cobro ni se espera de más (Codex r10 y r11)', async () => {
      const corte = new AbortController()
      aGotas(502, '{}', corte)
      crear().times(2).reply(200, { id: 80, status: 'approved' })
      const desde = Date.now()
      const error = await createPayment(envio, corte.signal).catch(e => e)
      expect(mpDijoQueNo(error)).toBe(false)
      expect(cuerpos).toHaveLength(1)
      expect(Date.now() - desde).toBeLessThan(900)
    })

    it('🔴 el tope lo pone solo, y corta: quien lo llama no lo puede olvidar', async () => {
      const real = AbortSignal.timeout.bind(AbortSignal)
      const pedidos: number[] = []
      const tope = jest.spyOn(AbortSignal, 'timeout').mockImplementation(ms => (pedidos.push(ms), real(50))) // los 53 s, en 50 ms
      crear().delay(400).reply(201, { id: 81, status: 'approved' })
      crear().times(2).reply(201, { id: 82, status: 'approved' })
      const error = await createPayment(envio).catch(e => e)
      tope.mockRestore()
      expect(pedidos).toEqual([ENVIO_COMPLETO_MS])
      expect(error).toBeInstanceOf(Error) // cortó: el 201 tardío no llega a quien lo pidió
      expect(mpDijoQueNo(error)).toBe(false)
      expect(cuerpos).toHaveLength(1)
    })
  })

  it('prefiere el pago aprobado, aunque haya un rechazo más nuevo, e ignora otra referencia', async () => {
    buscar().reply(200, {
      results: [
        { id: 3, status: 'approved', external_reference: 'cs_mp_OTRA' },
        { id: 2, status: 'rejected', external_reference: 'cs_mp_1' },
        { id: 1, status: 'approved', external_reference: 'cs_mp_1' },
      ],
    })
    expect(await buscarPagoPorReferencia(SELLER_TOKEN, 'cs_mp_1')).toMatchObject({ id: 1, status: 'approved' })
  })

  it('sin pago con esa referencia, null; un error de MP se propaga', async () => {
    buscar().reply(200, { results: [] })
    expect(await buscarPagoPorReferencia(SELLER_TOKEN, 'cs_mp_1')).toBeNull()
    buscar().reply(500)
    await expect(buscarPagoPorReferencia(SELLER_TOKEN, 'cs_mp_1')).rejects.toThrow()
  })
})
