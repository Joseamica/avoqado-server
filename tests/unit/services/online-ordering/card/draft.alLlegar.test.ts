// tests/unit/services/online-ordering/card/draft.alLlegar.test.ts
/**
 * hz:be9ff982:D1 (Task 5): el borrador de tarjeta «al llegar» (la clienta paga al pedir con la caja apagada) y los DOS topes que ocupa.
 * La regla de la oferta (`tarjetaAlLlegar`) es la de verdad; los topes cuentan FILAS en memoria con el filtro de verdad.
 */
import { Prisma } from '@prisma/client'
import { prismaMock } from '@tests/__helpers__/setup'
import { contar } from '@tests/__helpers__/baseEnMemoria'

jest.mock('@/services/online-ordering/presence.service', () => ({ __esModule: true, getAcceptingStatus: jest.fn() }))
jest.mock('@/services/online-ordering/quote.service', () => ({
  __esModule: true,
  loQueVio: jest.requireActual('@/services/online-ordering/quote.service').loQueVio,
  quoteCart: jest.fn(),
  toPublicQuote: jest.fn((q: any) => ({ total: Number(q.total.toFixed(2)) })),
}))
jest.mock('@/services/superadmin/platformSettings.service', () => ({ __esModule: true, getVatRateBps: jest.fn(async () => 1600) }))
jest.mock('@/services/online-ordering/beneficios.service', () => ({
  __esModule: true,
  simularBeneficios: jest.fn(),
  cedeLaSimulacion: jest.fn(() => false),
}))
const createAuthorizationCheckout = jest.fn()
jest.mock('@/services/payments/provider-registry', () => ({
  __esModule: true,
  getProvider: jest.fn(() => ({ createAuthorizationCheckout })),
}))

import { simularBeneficios } from '@/services/online-ordering/beneficios.service'
import { cuentaDelTopeAlLlegar } from '@/services/online-ordering/alLlegar/tope'
import { createCardOnlineDraft } from '@/services/online-ordering/card/draft.service'
import { getAcceptingStatus } from '@/services/online-ordering/presence.service'
import { quoteCart } from '@/services/online-ordering/quote.service'

const D = (v: string) => new Prisma.Decimal(v)
const PUEDE_CREAR = { assertCanCreate: async () => {} }
const dia = { enabled: true, ranges: [{ open: '09:00', close: '21:00' }] }
const HORARIO = { monday: dia, tuesday: dia, wednesday: dia, thursday: dia, friday: dia, saturday: dia, sunday: dia }
/** Miércoles 2-dic-2026 22:00 en CDMX: cerrado; abre mañana a las 9 y vale hasta las 21. */
const NOCHE = new Date('2026-12-03T04:00:00.000Z')
const ABRIMOS = '2026-12-03T15:00:00.000Z'
const VALE_HASTA = '2026-12-04T03:00:00.000Z'
const ANTES = new Date(NOCHE.getTime() - 60_000)
const DESPUES = new Date(NOCHE.getTime() + 60_000)
const TEL = '+525512345678'

const ajustes = (o: Record<string, unknown> = {}) => ({
  enabled: true,
  minOrderAmount: 0,
  defaultPrepMinutes: 15,
  acceptsPayAtPickup: true,
  acceptsCardOnline: false,
  requiresAcceptance: false,
  cardOnlineNadie: true,
  prepareOnArrival: true,
  cardAlLlegar: true,
  manualPause: false,
  pausedUntil: null,
  hours: HORARIO,
  cardAlertFastPollAt: null,
  ...o,
})
const QUOTE_OK = {
  ok: true,
  issues: [],
  subtotal: D('250.00'),
  total: D('250.00'),
  minOrderAmount: D('0'),
  lines: [
    {
      productId: 'p1',
      productName: 'Flautas',
      productSku: 'FLA-1',
      categoryName: 'Flautas',
      quantity: 1,
      unitPrice: D('250.00'),
      modifiers: [],
      note: null,
      lineTotal: D('250.00'),
    },
  ],
}

let n = 0
/** Lo que manda la tienda: tarjeta «al llegar» con la ventana que le enseñó `/info`. */
const alLlegar = (o: Record<string, unknown> = {}) =>
  ({
    venueId: 'v1',
    venueSlug: 'flautas',
    idempotencyKey: `k${++n}`.padEnd(32, 'x'),
    items: [{ productId: 'p1', quantity: 1 }],
    expectedTotal: '250.00',
    customer: { name: 'María G.', email: 'maria@test.com' },
    customerId: 'cust1',
    verifiedPhone: TEL,
    modalidad: 'AL_LLEGAR',
    abrimosVisto: ABRIMOS,
    valeHastaVisto: VALE_HASTA,
    now: NOCHE,
    ...o,
  }) as Parameters<typeof createCardOnlineDraft>[0]
/** La tarjeta de AHORA en «Nadie» (sin modalidad): sólo ocupa el tope de cobros. */
const deAhora = (o: Record<string, unknown> = {}) =>
  alLlegar({ modalidad: undefined, abrimosVisto: undefined, valeHastaVisto: undefined, ...o })
const abrir = () => {
  ;(getAcceptingStatus as jest.Mock).mockResolvedValue({ status: 'OPEN', reason: null, config: ajustes() })
  prismaMock.onlineOrderingSettings.findUnique.mockResolvedValue(ajustes({ cardAlertFastPollAt: new Date(Date.now() - 30_000) }) as any)
}

let cargos: any[]
let pedidos: any[]
let guardados: any[]
const nacidos = () => prismaMock.onlineOrderCharge.create.mock.calls.map((c: any) => c[0].data)

const borrador = (o: Record<string, unknown> = {}, request: Record<string, unknown> = {}) => ({
  venueId: 'v1',
  status: 'PENDING_AUTH',
  customerPhone: '',
  checkoutExpiresAt: DESPUES,
  request: { nadie: true, customerId: 'cust1', telefonoVerificado: TEL, alLlegar: { valeHasta: VALE_HASTA, abrimos: null }, ...request },
  ...o,
})
const pagado = (charge: string, o: Record<string, unknown> = {}) => ({
  venueId: 'v1',
  status: 'AWAITING_ARRIVAL',
  requiresAcceptance: false,
  paymentMode: 'CARD_ONLINE',
  salidaDeReservaId: null,
  pickupDeadlineAt: DESPUES,
  charge: { status: charge },
  order: { customerId: 'cust1', customerPhone: TEL },
  ...o,
})
const guardado = (o: Record<string, unknown> = {}) => ({
  venueId: 'v1',
  status: 'GUARDADO',
  salidaDeReservaId: null,
  valeHasta: DESPUES,
  customerId: 'cust1',
  verifiedPhone: TEL,
  ...o,
})

beforeEach(() => {
  process.env.ORDERING_STOREFRONT_BASE_URL = 'https://pedidos.test'
  cargos = []
  pedidos = []
  guardados = []
  ;(getAcceptingStatus as jest.Mock).mockReset().mockResolvedValue({ status: 'CLOSED', reason: 'OUTSIDE_HOURS', config: ajustes() })
  ;(quoteCart as jest.Mock).mockReset().mockResolvedValue(QUOTE_OK)
  ;(simularBeneficios as jest.Mock).mockResolvedValue({ total: D('250.00'), aplicados: [], descartados: [] })
  ;(prismaMock.$transaction as jest.Mock).mockImplementation(async (fn: any) => fn(prismaMock))
  // `hayCajaCapazDePagados` es un EXISTS en SQL: aquí sólo su respuesta.
  ;(prismaMock.$queryRaw as jest.Mock).mockReset().mockResolvedValue([{ hay: true }])
  prismaMock.venue.findUnique.mockResolvedValue({ timezone: 'America/Mexico_City', phone: '5512345678' } as any)
  prismaMock.onlineOrderingSettings.findUnique.mockReset().mockResolvedValue(ajustes() as any)
  prismaMock.ecommerceMerchant.findMany.mockResolvedValue([
    {
      id: 'em1',
      active: true,
      chargesEnabled: true,
      platformFeeBps: 100,
      sandboxMode: true,
      providerCredentials: { connectAccountId: 'acct_123' },
      provider: { code: 'STRIPE_CONNECT' },
    },
  ] as any)
  prismaMock.order.findUnique.mockResolvedValue(null)
  prismaMock.onlineOrderGuardado.findUnique.mockReset().mockResolvedValue(null)
  prismaMock.idempotencyRequest = { findUnique: jest.fn().mockResolvedValue(null), create: jest.fn().mockResolvedValue({}) }
  prismaMock.onlineOrderCharge.count.mockImplementation((async (a: any) => contar(cargos)(a)) as any)
  prismaMock.onlineOrder.count.mockImplementation((async (a: any) => contar(pedidos)(a)) as any)
  prismaMock.onlineOrderGuardado.count.mockImplementation((async (a: any) => contar(guardados)(a)) as any)
  prismaMock.onlineOrderCharge.findUnique.mockReset().mockResolvedValue(null)
  prismaMock.onlineOrderCharge.create.mockReset().mockImplementation((async ({ data }: any) => ({
    id: 'ch1',
    status: 'PENDING_AUTH',
    checkoutAttempt: 1,
    checkoutSessionId: null,
    checkoutUrl: null,
    ...data,
  })) as any)
  prismaMock.onlineOrderCharge.updateMany.mockResolvedValue({ count: 1 })
  createAuthorizationCheckout.mockReset().mockResolvedValue({ id: 'cs_1', url: 'https://checkout.stripe.test/cs_1' })
})

describe('hz:be9ff982:D1 · el borrador de tarjeta «al llegar»', () => {
  it('con la tienda cerrada nace en «Nadie» y guarda en `request.alLlegar` la ventana de la REGLA; sin tope de franja', async () => {
    // La clienta manda la misma hora con otra escritura (el esquema admite desfase): se guarda la de la regla.
    await expect(createCardOnlineDraft(alLlegar({ valeHastaVisto: '2026-12-03T21:00:00-06:00' }), PUEDE_CREAR)).resolves.toMatchObject({
      status: 'AWAITING_PAYMENT',
      replay: false,
    })
    expect(nacidos()).toHaveLength(1)
    expect(nacidos()[0]).toMatchObject({ customerPhone: '', request: { nadie: true, customerId: 'cust1', telefonoVerificado: TEL } })
    expect(nacidos()[0].request.alLlegar).toEqual({ valeHasta: VALE_HASTA, abrimos: ABRIMOS })
    expect(nacidos()[0].request.cierreDeFranja).toBeNull()
  })

  it('su huella no es la de la tarjeta de ahora: la misma llave en la otra modalidad choca', async () => {
    const key = 'm'.repeat(32)
    await createCardOnlineDraft(alLlegar({ idempotencyKey: key }), PUEDE_CREAR)
    const fila = { id: 'ch1', status: 'PENDING_AUTH', checkoutUrl: 'https://checkout.stripe.test/cs_1', ...nacidos()[0] }
    prismaMock.onlineOrderCharge.findUnique.mockResolvedValue(fila as any)
    await expect(createCardOnlineDraft(alLlegar({ idempotencyKey: key }), PUEDE_CREAR)).resolves.toMatchObject({ replay: true })
    await expect(createCardOnlineDraft(deAhora({ idempotencyKey: key }), PUEDE_CREAR)).rejects.toMatchObject({
      statusCode: 409,
      code: 'IDEMPOTENCY_KEY_CONFLICT',
    })
  })

  it.each([
    ['otro cierre', { valeHastaVisto: '2026-12-04T02:00:00.000Z' }],
    ['otra apertura', { abrimosVisto: null }],
  ])(
    'la ventana que vio no es la de la regla (%s): 409 MODALIDAD_CAMBIO con la oferta nueva, guardado bajo la llave',
    async (_n, visto) => {
      await expect(createCardOnlineDraft(alLlegar(visto), PUEDE_CREAR)).rejects.toMatchObject({
        statusCode: 409,
        code: 'MODALIDAD_CAMBIO',
        final: true,
        details: { status: 'CLOSED', reason: 'OUTSIDE_HOURS', alLlegar: { permitido: true, abrimos: ABRIMOS, valeHasta: VALE_HASTA } },
      })
      expect(nacidos()).toHaveLength(0)
      expect(prismaMock.idempotencyRequest.create).toHaveBeenCalledTimes(1)
    },
  )

  it.each([
    ['la casilla apagada', () => ajustes({ cardAlLlegar: false })],
    ['la tienda en pausa', () => ajustes({ manualPause: true })],
    ['la tienda pasó a «Mi equipo»', () => ajustes({ requiresAcceptance: true, acceptsCardOnline: true })],
  ])('la regla no lo permite (%s): el 400 de tarjeta de hoy y nada se crea', async (_n, config) => {
    ;(getAcceptingStatus as jest.Mock).mockResolvedValue({ status: 'CLOSED', reason: 'OUTSIDE_HOURS', config: config() })
    prismaMock.onlineOrderingSettings.findUnique.mockResolvedValue(config() as any)
    await expect(createCardOnlineDraft(alLlegar(), PUEDE_CREAR)).rejects.toMatchObject({
      statusCode: 400,
      code: 'CARD_PAYMENT_NOT_ACCEPTED',
    })
    expect(nacidos()).toHaveLength(0)
    expect(createAuthorizationCheckout).not.toHaveBeenCalled()
  })

  it.each([
    ['la pausaron', { manualPause: true }, { statusCode: 400, code: 'CARD_PAYMENT_NOT_ACCEPTED' }],
    [
      'cambiaron el horario',
      { hours: { ...HORARIO, thursday: { enabled: true, ranges: [{ open: '09:00', close: '20:00' }] } } },
      { statusCode: 409, code: 'MODALIDAD_CAMBIO', final: true, details: { alLlegar: { valeHasta: '2026-12-04T02:00:00.000Z' } } },
    ],
  ])(
    '%s mientras se cotizaba: la revisión en la transacción lo ve, con la fila de ajustes tomada, y nada se crea',
    async (_n, cambio, error) => {
      ;(quoteCart as jest.Mock).mockImplementationOnce(async () => {
        prismaMock.onlineOrderingSettings.findUnique.mockResolvedValue(ajustes(cambio) as any)
        return QUOTE_OK
      })
      await expect(createCardOnlineDraft(alLlegar(), PUEDE_CREAR)).rejects.toMatchObject(error)
      expect(nacidos()).toHaveLength(0)
      const sql = (prismaMock.$queryRaw as jest.Mock).mock.calls.map((l: any[]) => (Array.isArray(l[0]) ? l[0].join('?') : ''))
      expect(sql.some(s => s.includes('FROM "OnlineOrderingSettings"') && s.includes('FOR UPDATE'))).toBe(true)
    },
  )

  it('la caja despertó mientras ella veía la oferta (tienda OPEN y la tarjeta de ahora ya se ofrece): sigue siendo «al llegar»', async () => {
    abrir()
    await createCardOnlineDraft(alLlegar(), PUEDE_CREAR)
    expect(nacidos()[0].request.alLlegar).toEqual({ valeHasta: VALE_HASTA, abrimos: ABRIMOS })
  })

  it('en horario y sin caja viva: vale hasta el cierre de hoy, sin apertura; y sin tope de franja (su plazo es `alLlegar.valeHasta`)', async () => {
    ;(getAcceptingStatus as jest.Mock).mockResolvedValue({ status: 'OFFLINE', reason: 'NO_DEVICE', config: ajustes() })
    const MEDIODIA = new Date('2026-12-02T18:00:00.000Z')
    const hoy = { valeHastaVisto: '2026-12-03T03:00:00.000Z', abrimosVisto: null, now: MEDIODIA }
    await createCardOnlineDraft(alLlegar(hoy), PUEDE_CREAR)
    expect(nacidos()[0].request).toMatchObject({
      alLlegar: { valeHasta: '2026-12-03T03:00:00.000Z', abrimos: null },
      cierreDeFranja: null,
    })
  })

  it('la tienda se leyó en «Mi equipo» y un instante después en «Nadie»: no nace un borrador a medias', async () => {
    prismaMock.onlineOrderingSettings.findUnique.mockResolvedValueOnce(ajustes({ requiresAcceptance: true }) as any)
    await expect(createCardOnlineDraft(alLlegar(), PUEDE_CREAR)).rejects.toMatchObject({ code: 'CARD_PAYMENT_NOT_ACCEPTED' })
    expect(nacidos()).toHaveLength(0)
  })

  it('sin sesión: el 401 de la tarjeta en «Nadie»', async () => {
    await expect(createCardOnlineDraft(alLlegar({ customerId: null, verifiedPhone: null }), PUEDE_CREAR)).rejects.toMatchObject({
      statusCode: 401,
      code: 'PHONE_VERIFICATION_REQUIRED',
    })
    expect(nacidos()).toHaveLength(0)
  })

  it('la tarjeta de AHORA en «Nadie» sigue igual: sin `alLlegar`, y los guardados no la frenan', async () => {
    abrir()
    guardados.push(guardado(), guardado(), guardado())
    await createCardOnlineDraft(deAhora(), PUEDE_CREAR)
    expect(nacidos()[0].request).not.toHaveProperty('alLlegar')
    expect(prismaMock.onlineOrderGuardado.count).not.toHaveBeenCalled()
  })
})

describe('hz:be9ff982:D1 · los dos topes: cada intento ocupa exactamente los lugares que le tocan', () => {
  const COBROS = ['AUTHORIZED', 'CAPTURING', 'CAPTURED', 'CAPTURE_FAILED', 'RELEASING', 'RELEASED'] as const
  const SIN_RESOLVER = ['AUTHORIZED', 'CAPTURING', 'RELEASING']
  /** [caso, dónde vive, fila, ocupa el compartido, ocupa el de cobros] */
  const CASOS: Array<[string, () => any[], () => any, boolean, boolean]> = [
    ['guardado vivo', () => guardados, () => guardado(), true, false],
    ['guardado vencido', () => guardados, () => guardado({ valeHasta: ANTES }), false, false],
    ['guardado para la salida de una clase', () => guardados, () => guardado({ salidaDeReservaId: 'r1' }), false, false],
    ['borrador «al llegar»', () => cargos, () => borrador(), true, true],
    ['borrador «al llegar» con su página de Stripe vencida', () => cargos, () => borrador({ checkoutExpiresAt: ANTES }), true, true],
    ['borrador «al llegar» abandonado', () => cargos, () => borrador({ status: 'ABANDONED' }), false, false],
    ['borrador «al llegar» cobrado fuera de Avoqado', () => cargos, () => borrador({ lastError: 'CAPTURED_OUTSIDE' }), false, false],
    ['borrador de ahora', () => cargos, () => borrador({}, { alLlegar: undefined }), false, true],
    ...COBROS.flatMap(c => {
      const caso = (cuando: string, pickupDeadlineAt: Date, compartido: boolean): (typeof CASOS)[number] => [
        `pedido en espera ${cuando}, cargo ${c}`,
        () => pedidos,
        () => pagado(c, { pickupDeadlineAt }),
        compartido,
        SIN_RESOLVER.includes(c),
      ]
      return [caso('vigente', DESPUES, c !== 'RELEASED' && c !== 'CAPTURE_FAILED'), caso('vencido', ANTES, false)]
    }),
    ['ya llegó', () => pedidos, () => pagado('CAPTURED', { status: 'ACCEPTED' }), false, false],
    // El vecino (hz:a5bfc2b4:D1): pagado y esperando la salida de su clase. Aunque trajera plazo y cargo, no es de aquí.
    ['de salida, en espera', () => pedidos, () => pagado('CAPTURING', { salidaDeReservaId: 'r1' }), false, false],
  ]

  it.each(CASOS)('%s', async (_n, tabla, fila, compartido, deCobros) => {
    const cuenta = () => cuentaDelTopeAlLlegar(prismaMock as any, 'v1', { customerId: 'cust1', telefono: TEL }, NOCHE)
    tabla().push(fila(), fila())
    // El compartido, por su cuenta: uno por intento, nunca dos.
    expect(await cuenta()).toEqual(compartido ? { sucursal: 2, clienta: 2 } : { sucursal: 0, clienta: 0 })
    // El de cobros, por lo que hace: con dos cabe el tercero y con tres ya no (contado doble, dos ya lo llenarían).
    abrir()
    await expect(createCardOnlineDraft(deAhora(), PUEDE_CREAR)).resolves.toMatchObject({ replay: false })
    tabla().push(fila())
    const cuarto = createCardOnlineDraft(deAhora(), PUEDE_CREAR)
    if (deCobros) await expect(cuarto).rejects.toMatchObject({ statusCode: 409, code: 'TOO_MANY_PENDING_ORDERS' })
    else await expect(cuarto).resolves.toMatchObject({ replay: false })
  })

  it('la clienta es su ficha O su teléfono probado: lo suyo cuenta por cualquiera de los dos, y sin ninguno sólo cuenta la sucursal', async () => {
    const OTRA = '+525599999999'
    // Suyos por ficha, suyos por teléfono, y ajenos.
    guardados.push(guardado({ verifiedPhone: OTRA }), guardado({ customerId: null }), guardado({ customerId: 'x', verifiedPhone: OTRA }))
    cargos.push(
      borrador({}, { telefonoVerificado: undefined }),
      borrador({}, { customerId: 'x' }),
      borrador({}, { customerId: 'x', telefonoVerificado: OTRA }),
    )
    pedidos.push(
      pagado('CAPTURED', { order: { customerId: 'cust1', customerPhone: null } }),
      pagado('CAPTURED', { order: { customerId: null, customerPhone: TEL } }),
      pagado('CAPTURED', { order: { customerId: 'x', customerPhone: OTRA } }),
    )
    const cuenta = (customerId: string | null, telefono: string | null) =>
      cuentaDelTopeAlLlegar(prismaMock as any, 'v1', { customerId, telefono }, NOCHE)
    expect(await cuenta('cust1', TEL)).toEqual({ sucursal: 9, clienta: 6 })
    expect(await cuenta('cust1', null)).toEqual({ sucursal: 9, clienta: 3 })
    expect(await cuenta(null, TEL)).toEqual({ sucursal: 9, clienta: 3 })
    expect(await cuenta(null, null)).toEqual({ sucursal: 9, clienta: 0 })
  })

  it('el borrador respeta el compartido: 3 por clienta y 60 por sucursal, contando guardados, pagados y borradores', async () => {
    guardados.push(guardado({ customerId: null }))
    pedidos.push(pagado('CAPTURED'))
    await expect(createCardOnlineDraft(alLlegar(), PUEDE_CREAR)).resolves.toMatchObject({ replay: false })
    cargos.push(borrador())
    await expect(createCardOnlineDraft(alLlegar(), PUEDE_CREAR)).rejects.toMatchObject({ statusCode: 409, code: 'TOO_MANY_PENDING_ORDERS' })

    cargos.length = 0
    const ajeno = { customerId: 'x', verifiedPhone: '+525599999999' }
    for (let i = 0; i < 57; i++) guardados.push(guardado(ajeno)) // con el suyo y el pagado, 59
    await expect(createCardOnlineDraft(alLlegar(), PUEDE_CREAR)).resolves.toMatchObject({ replay: false })
    guardados.push(guardado(ajeno))
    await expect(createCardOnlineDraft(alLlegar(), PUEDE_CREAR)).rejects.toMatchObject({ statusCode: 409, code: 'TOO_MANY_UNPAID_FOLIOS' })
  })

  it('el de cobros también le aplica al «al llegar»: 30 sin resolver en la sucursal lo frenan aunque el compartido tenga lugar', async () => {
    for (let i = 0; i < 30; i++)
      pedidos.push(pagado('CAPTURING', { pickupDeadlineAt: ANTES, order: { customerId: `x${i}`, customerPhone: null } }))
    await expect(createCardOnlineDraft(alLlegar(), PUEDE_CREAR)).rejects.toMatchObject({ statusCode: 409, code: 'CARD_ONLINE_QUEUE_FULL' })
    pedidos[0].charge.status = 'CAPTURED'
    await expect(createCardOnlineDraft(alLlegar(), PUEDE_CREAR)).resolves.toMatchObject({ replay: false })
  })
})
