// tests/unit/services/online-ordering/alLlegar/guardado.service.test.ts
/**
 * Pedir sin caja prendida, tarea 3: la rama «al llegar» de `createOnlineOrder` (el pedido guardado), la decisión común de la llave y el
 * folio. Los candados, la carrera de la llave y los rechazos por HTTP real viven en `alLlegar.public.integration.test.ts`.
 */
import { Prisma } from '@prisma/client'
import { prismaMock } from '@tests/__helpers__/setup'
import { ForbiddenError } from '@/errors/AppError'

jest.mock('@/services/online-ordering/presence.service', () => ({ __esModule: true, getAcceptingStatus: jest.fn() }))
jest.mock('@/services/online-ordering/quote.service', () => ({
  ...jest.requireActual('@/services/online-ordering/quote.service'),
  __esModule: true,
  quoteCart: jest.fn(),
  toPublicQuote: jest.fn((q: any) => ({ total: Number(q.total.toFixed(2)) })),
}))
jest.mock('@/communication/sockets/managers/socketManager', () => ({ __esModule: true, socketManager: { broadcastToVenue: jest.fn() } }))
jest.mock('@/services/online-ordering/beneficios.service', () => ({
  __esModule: true,
  BENEFIT_UNAVAILABLE: 'BENEFIT_UNAVAILABLE',
  aplicarBeneficiosEnTx: jest.fn(),
  cotizarConBeneficios: jest.fn(),
}))
jest.mock('@/services/online-ordering/folios.service', () => ({
  __esModule: true,
  prepararCierreEnCero: jest.fn(async () => ({ marcarCocina: false, minutes: 15 })),
  cerrarFolioEnCeroEnTx: jest.fn(),
  trasCerrarFolioEnCero: jest.fn(),
}))
jest.mock('@/services/online-ordering/alLlegar/cajaSignal.service', () => ({ __esModule: true, estadoDeCajas: jest.fn() }))
jest.mock('@/services/online-ordering/orderNumber', () => ({ __esModule: true, generateOrderNumber: jest.fn() }))
// El cupón de estos pedidos sirve; uno que no sirve se rechaza al pedir (hz:2eb4740a:D4, `alLlegar.public.integration.test.ts`).
jest.mock('@/services/dashboard/coupon.dashboard.service', () => ({ __esModule: true, validateCouponCode: async () => ({ valid: true }) }))

import { getAcceptingStatus } from '@/services/online-ordering/presence.service'
import { quoteCart } from '@/services/online-ordering/quote.service'
import { aplicarBeneficiosEnTx } from '@/services/online-ordering/beneficios.service'
import { socketManager } from '@/communication/sockets/managers/socketManager'
import { estadoDeCajas } from '@/services/online-ordering/alLlegar/cajaSignal.service'
import { generateOrderNumber } from '@/services/online-ordering/orderNumber'
import { createOnlineOrder, onlineOrderRequestHash, pickOrderNumber } from '@/services/online-ordering/order.service'
import { createCardOnlineDraft } from '@/services/online-ordering/card/draft.service'

const D = (v: string) => new Prisma.Decimal(v)
const PUEDE_CREAR = { assertCanCreate: async () => {} }
const TZ = 'America/Mexico_City'
const KEY = 'g'.repeat(32)
/** Miércoles 2-dic-2026 22:00 en CDMX: cerrado; la tienda abre el jueves 09:00 y cierra a las 21:00. */
const NOCHE = new Date('2026-12-03T04:00:00.000Z')
const ABRIMOS = '2026-12-03T15:00:00.000Z'
const VALE_HASTA = '2026-12-04T03:00:00.000Z'
/** Miércoles 12:00 en CDMX: en horario (cierra a las 21:00 = 03:00Z del jueves). */
const MEDIODIA = new Date('2026-12-02T18:00:00.000Z')
const VALE_HOY = '2026-12-03T03:00:00.000Z'
/** El teléfono probado tal como lo trae la sesión (formato viejo) y su forma canónica. */
const TEL_SESION = '+5215543453965'
const TEL = '+525543453965'

const dia = { enabled: true, ranges: [{ open: '09:00', close: '21:00' }] }
const HORARIO = { monday: dia, tuesday: dia, wednesday: dia, thursday: dia, friday: dia, saturday: dia, sunday: dia }
const CONFIG = {
  enabled: true,
  acceptsPayAtPickup: true,
  defaultPrepMinutes: 15,
  requiresAcceptance: false,
  prepareOnArrival: true,
  manualPause: false,
  pausedUntil: null,
  hours: HORARIO,
}
/** La fila de `OnlineOrderingSettings` que se relee bajo los candados. */
const FILA = { ...CONFIG, minOrderAmount: 0, acceptsCardOnline: false, cardOnlineNadie: false, version: 1 }
const estado = (status: string, reason: string | null, config: Record<string, unknown> = {}) => ({
  status,
  reason,
  config: { ...CONFIG, ...config },
})
const CERRADA = estado('CLOSED', 'OUTSIDE_HOURS')
const QUOTE_OK = {
  ok: true,
  issues: [],
  subtotal: D('206.00'),
  total: D('206.00'),
  minOrderAmount: D('0'),
  lines: [
    {
      productId: 'p1',
      productName: 'Flautas',
      productSku: 'FLA-1',
      categoryName: 'Flautas',
      quantity: 2,
      unitPrice: D('103.00'),
      modifiers: [],
      note: null,
      lineTotal: D('206.00'),
    },
  ],
}

/** El cuerpo REAL del widget de «Nadie» (sólo el nombre) con la sesión que probó su teléfono, de noche. */
const noche = (o: Record<string, unknown> = {}) => ({
  venueId: 'v1',
  idempotencyKey: KEY,
  items: [{ productId: 'p1', quantity: 2 }],
  paymentMode: 'PAY_AT_PICKUP' as const,
  expectedTotal: '206.00',
  customer: { name: 'María G.' },
  customerId: 'cust1',
  verifiedPhone: TEL_SESION,
  channel: 'QR' as const,
  note: ' sin crema ',
  whatsappConsent: true,
  beneficios: { cupon: ' hola ' },
  modalidad: 'AL_LLEGAR' as const,
  abrimosVisto: ABRIMOS,
  valeHastaVisto: VALE_HASTA,
  now: NOCHE,
  ...o,
})
/** La huella de un guardado: medio `AL_LLEGAR`, la clienta y el teléfono canónico de la SESIÓN (Codex r11). */
const huellaGuardado = (o: Record<string, unknown> = {}) => {
  const i = noche(o) as any
  return onlineOrderRequestHash({
    venueId: 'v1',
    customerId: i.customerId ?? '',
    paymentMode: 'AL_LLEGAR',
    expectedTotal: i.expectedTotal,
    items: i.items,
    customerName: i.customer.name,
    customerPhone: (o.telefono as string | undefined) ?? TEL,
    beneficios: { cupon: 'HOLA' },
  })
}
/** La de hoy (sin modalidad): medio de pago de la solicitud y sin teléfono (el cuerpo no lo trae). */
const huellaDeHoy = (i: any) =>
  onlineOrderRequestHash({
    venueId: 'v1',
    customerId: 'cust1',
    paymentMode: 'PAY_AT_PICKUP',
    expectedTotal: i.expectedTotal,
    items: i.items,
    customerName: i.customer.name,
    customerPhone: '',
    beneficios: { cupon: 'HOLA' },
  })

/** La tabla `IdempotencyRequest` en memoria (las decisiones de la llave), compartida por todos los caminos. */
const tablaDeDecisiones = () => {
  const filas = new Map<string, any>()
  const k = (w: any) => JSON.stringify([w.organizationId, w.actorStaffId, w.endpoint, w.idempotencyKey])
  prismaMock.idempotencyRequest.findUnique.mockImplementation(
    async (a: any) => filas.get(k(a.where.organizationId_actorStaffId_endpoint_idempotencyKey)) ?? null,
  )
  prismaMock.idempotencyRequest.create.mockImplementation(async (a: any) => {
    filas.set(k(a.data), a.data)
    return a.data
  })
  return filas
}
/** La tabla de guardados en memoria (por negocio y llave). */
const tablaDeGuardados = () => {
  const filas = new Map<string, any>()
  prismaMock.onlineOrderGuardado.findUnique.mockImplementation(async (a: any) => {
    const w = a.where.venueId_idempotencyKey
    return filas.get(`${w.venueId}:${w.idempotencyKey}`) ?? null
  })
  prismaMock.onlineOrderGuardado.create.mockImplementation(async (a: any) => {
    const fila = { id: `g${filas.size + 1}`, status: 'GUARDADO', ...a.data }
    filas.set(`${a.data.venueId}:${a.data.idempotencyKey}`, fila)
    return fila
  })
  return filas
}

let guardados: Map<string, any>
let decisiones: Map<string, any>
beforeEach(() => {
  ;(getAcceptingStatus as jest.Mock).mockReset().mockResolvedValue(CERRADA)
  ;(quoteCart as jest.Mock).mockResolvedValue(QUOTE_OK)
  ;(estadoDeCajas as jest.Mock).mockResolvedValue({ hayCapaz: true, viejas: [] })
  let n = 0
  ;(generateOrderNumber as jest.Mock).mockImplementation(() => `W${String(++n).padStart(4, 'A')}`)
  ;(prismaMock.$transaction as jest.Mock).mockImplementation(async (fn: any) => fn(prismaMock))
  prismaMock.venue.findUnique.mockResolvedValue({ timezone: TZ })
  prismaMock.order.findUnique.mockReset().mockResolvedValue(null)
  prismaMock.order.findFirst.mockReset().mockResolvedValue(null)
  prismaMock.onlineOrder.findFirst.mockReset().mockResolvedValue(null)
  prismaMock.onlineOrderGuardado.findFirst.mockReset().mockResolvedValue(null)
  prismaMock.onlineOrderGuardado.count.mockReset().mockResolvedValue(0)
  prismaMock.onlineOrder.count.mockReset().mockResolvedValue(0)
  prismaMock.onlineOrderCharge.count.mockReset().mockResolvedValue(0)
  prismaMock.onlineOrderCharge.findUnique.mockReset().mockResolvedValue(null)
  // La fila de ajustes: la lee el 401 temprano (sin sesión) y la rama nocturna bajo los candados.
  prismaMock.onlineOrderingSettings.findUnique.mockReset().mockResolvedValue(FILA)
  prismaMock.order.create.mockResolvedValue({ id: 'ord1', orderNumber: 'WABCD' })
  prismaMock.onlineOrder.create.mockImplementation(async (a: any) => ({ id: 'oo1', ...a.data }))
  prismaMock.idempotencyRequest = { findUnique: jest.fn(), create: jest.fn() }
  decisiones = tablaDeDecisiones()
  guardados = tablaDeGuardados()
})

const rechazo = (p: Promise<unknown>) =>
  p.then(
    () => {
      throw new Error('se esperaba un rechazo')
    },
    (e: any) => e,
  )

describe('pedido guardado: la rama «al llegar» de createOnlineOrder', () => {
  it('guarda sin caja: sin Order, sin OnlineOrder, sin cargo y sin canje; token y folio en la raíz con su ventana', async () => {
    const res = await createOnlineOrder(noche(), PUEDE_CREAR)
    expect(res).toEqual({
      trackingToken: expect.stringMatching(/^[A-Za-z0-9_-]{32}$/),
      orderNumber: 'WAAA1',
      total: '206.00',
      replay: false,
      guardado: { valeHasta: VALE_HASTA, abrimos: ABRIMOS },
    })
    const data = (prismaMock.onlineOrderGuardado.create.mock.calls[0][0] as any).data
    expect(data).toMatchObject({
      venueId: 'v1',
      folio: 'WAAA1',
      idempotencyKey: KEY,
      requestHash: huellaGuardado(),
      verifiedPhone: TEL,
      customerId: 'cust1',
      valeHasta: new Date(VALE_HASTA),
      abrimos: new Date(ABRIMOS),
      request: {
        items: [{ productId: 'p1', quantity: 2 }],
        expectedTotal: '206.00',
        customer: { name: 'María G.', phone: TEL, email: null },
        note: 'sin crema',
        channel: 'QR',
        whatsappConsent: true,
        beneficios: { cupon: 'HOLA' },
      },
    })
    expect(data.total.toFixed(2)).toBe('206.00')
    expect(prismaMock.order.create).not.toHaveBeenCalled()
    expect(prismaMock.onlineOrder.create).not.toHaveBeenCalled()
    expect(prismaMock.onlineOrderCharge.create).not.toHaveBeenCalled()
    expect(aplicarBeneficiosEnTx).not.toHaveBeenCalled()
    expect(socketManager.broadcastToVenue).not.toHaveBeenCalled()
    // Candados: la llave, el negocio y luego la fila de ajustes leída otra vez (FOR SHARE).
    expect((prismaMock.$executeRaw as jest.Mock).mock.calls.map(([, k]) => k)).toEqual([
      `online-order-key:v1:web:${KEY}`,
      'online-order-admission:v1',
    ])
    expect((prismaMock.$queryRaw as jest.Mock).mock.calls.some(([s]) => (s as string[]).join('?').includes('FOR SHARE'))).toBe(true)
  })

  it('la repetición con la misma huella devuelve EL MISMO guardado (replay) sin escribir otro', async () => {
    const primero = await createOnlineOrder(noche(), PUEDE_CREAR)
    const otra = await createOnlineOrder(noche(), PUEDE_CREAR)
    expect(otra).toEqual({ ...primero, replay: true })
    expect(prismaMock.onlineOrderGuardado.create).toHaveBeenCalledTimes(1)
  })

  it('guarda aunque haya vuelto una caja (vio AL_LLEGAR en horario y la ventana es la misma)', async () => {
    ;(getAcceptingStatus as jest.Mock).mockResolvedValue(estado('OPEN', null))
    const res = await createOnlineOrder(noche({ now: MEDIODIA, abrimosVisto: null, valeHastaVisto: VALE_HOY }), PUEDE_CREAR)
    expect(res).toMatchObject({ guardado: { valeHasta: VALE_HOY, abrimos: null }, replay: false })
  })

  /** Los folios, los de «Mi equipo» y los borradores de ahora llenan SUS cupos; de «al llegar» no hay ninguno. */
  const otrosCupos = (pedidos: number, borradores: number) => {
    const ajenos = (n: number) => ((a: any) => Promise.resolve(/AWAITING_ARRIVAL|alLlegar/.test(JSON.stringify(a.where)) ? 0 : n)) as any
    prismaMock.onlineOrder.count.mockImplementation(ajenos(pedidos))
    prismaMock.onlineOrderCharge.count.mockImplementation(ajenos(borradores))
  }

  it('vio AL_LLEGAR y la caja volvió con 30 de «Mi equipo» por aceptar (TOO_BUSY), misma ventana: entra', async () => {
    ;(getAcceptingStatus as jest.Mock).mockResolvedValue(estado('PAUSED', 'TOO_BUSY'))
    otrosCupos(30, 0)
    const res = await createOnlineOrder(noche({ now: MEDIODIA, abrimosVisto: null, valeHastaVisto: VALE_HOY }), PUEDE_CREAR)
    expect(res).toMatchObject({ orderNumber: 'WAAA1', replay: false })
  })

  it('a las 22:00 con 60 folios sin pagar y pedidos de «Mi equipo» por aceptar: entra (no pasa por OPEN, horario ni admitFolio)', async () => {
    otrosCupos(60, 30)
    await expect(createOnlineOrder(noche(), PUEDE_CREAR)).resolves.toMatchObject({ replay: false })
    // Sólo pregunta por los pagados «al llegar» de su propio tope (hz:be9ff982:D1), nunca por folios ni por lo de «Mi equipo».
    const preguntas = prismaMock.onlineOrder.count.mock.calls.map(([a]: any[]) => a.where)
    expect(preguntas).toHaveLength(2)
    for (const where of preguntas) expect(where).toMatchObject({ status: 'AWAITING_ARRIVAL', salidaDeReservaId: null })
    expect(prismaMock.activityLog.create).not.toHaveBeenCalled()
  })

  it('ventana distinta a la vista: 409 MODALIDAD_CAMBIO final y guardado como decisión de la llave', async () => {
    const e = await rechazo(createOnlineOrder(noche({ valeHastaVisto: VALE_HOY }), PUEDE_CREAR))
    expect(e).toMatchObject({
      statusCode: 409,
      code: 'MODALIDAD_CAMBIO',
      final: true,
      details: { status: 'CLOSED', reason: 'OUTSIDE_HOURS', alLlegar: { permitido: true, abrimos: ABRIMOS, valeHasta: VALE_HASTA } },
    })
    expect([...decisiones.values()]).toEqual([
      expect.objectContaining({
        actorStaffId: 'customer:cust1',
        requestHash: huellaGuardado({ valeHastaVisto: VALE_HOY }),
        responseStatus: 409,
      }),
    ])
    expect(prismaMock.onlineOrderGuardado.create).not.toHaveBeenCalled()
  })

  it('AHORA sin caja (al llegar admitido): 409 MODALIDAD_CAMBIO con lo que se ofrece ahora', async () => {
    ;(getAcceptingStatus as jest.Mock).mockResolvedValue(estado('OFFLINE', 'NO_DEVICE'))
    const e = await rechazo(createOnlineOrder(noche({ modalidad: 'AHORA', now: MEDIODIA }), PUEDE_CREAR))
    expect(e).toMatchObject({
      code: 'MODALIDAD_CAMBIO',
      final: true,
      details: { status: 'OFFLINE', reason: 'NO_DEVICE', alLlegar: { permitido: true, abrimos: null, valeHasta: VALE_HOY } },
    })
  })

  it('sin modalidad (tienda vieja): ORDERING_OFFLINE como hoy, guardado con la huella de hoy', async () => {
    ;(getAcceptingStatus as jest.Mock).mockResolvedValue(estado('OFFLINE', 'NO_DEVICE'))
    const vieja = noche({ modalidad: undefined, abrimosVisto: undefined, valeHastaVisto: undefined, now: MEDIODIA })
    const e = await rechazo(createOnlineOrder(vieja, PUEDE_CREAR))
    expect(e).toMatchObject({ code: 'ORDERING_OFFLINE', final: true, details: { status: 'OFFLINE', reason: 'NO_DEVICE' } })
    expect([...decisiones.values()][0].requestHash).toBe(huellaDeHoy(vieja))
  })

  it('POST viejo sin modalidad con la función apagada: crea la cuenta como hoy', async () => {
    ;(getAcceptingStatus as jest.Mock).mockResolvedValue(estado('OPEN', null, { prepareOnArrival: false }))
    const vieja = noche({ modalidad: undefined, abrimosVisto: undefined, valeHastaVisto: undefined, now: MEDIODIA })
    const res = await createOnlineOrder(vieja, PUEDE_CREAR)
    expect(res).toMatchObject({ orderId: 'ord1', replay: false })
    expect(res).not.toHaveProperty('guardado')
    expect((prismaMock.onlineOrder.create.mock.calls[0][0] as any).data.requestHash).toBe(huellaDeHoy(vieja))
    expect(prismaMock.onlineOrderGuardado.create).not.toHaveBeenCalled()
    // M7: el folio de la cuenta evita los guardados vivos con la hora de la petición, no con la del servidor al escribir.
    expect(prismaMock.onlineOrderGuardado.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ valeHasta: { gt: MEDIODIA } }) }),
    )
  })

  it.each([
    ['Sólo tarjeta', { acceptsPayAtPickup: false }],
    ['pausa con hora vigente', { pausedUntil: new Date(NOCHE.getTime() + 30 * 60_000).toISOString() }],
    ['función apagada', { prepareOnArrival: false }],
  ])('%s: no hay al llegar (MODALIDAD_CAMBIO con permitido false)', async (_n, c) => {
    ;(getAcceptingStatus as jest.Mock).mockResolvedValue(estado('CLOSED', 'OUTSIDE_HOURS', c))
    const e = await rechazo(createOnlineOrder(noche(), PUEDE_CREAR))
    expect(e).toMatchObject({
      code: 'MODALIDAD_CAMBIO',
      final: true,
      details: { alLlegar: { permitido: false, abrimos: null, valeHasta: null } },
    })
    expect(prismaMock.onlineOrderGuardado.create).not.toHaveBeenCalled()
  })

  it('sesión sólo con correo: 401 PHONE_VERIFICATION_REQUIRED bajo anon:<llave>; el reenvío verificado con la MISMA llave guarda', async () => {
    const e = await rechazo(createOnlineOrder(noche({ verifiedPhone: null }), PUEDE_CREAR))
    expect(e).toMatchObject({ statusCode: 401, code: 'PHONE_VERIFICATION_REQUIRED' })
    expect([...decisiones.values()]).toEqual([expect.objectContaining({ actorStaffId: `anon:${KEY}`, responseStatus: 401 })])
    // la repetición idéntica (aún sin teléfono) recibe la misma decisión
    await expect(createOnlineOrder(noche({ verifiedPhone: null }), PUEDE_CREAR)).rejects.toMatchObject({
      statusCode: 401,
      code: 'PHONE_VERIFICATION_REQUIRED',
      final: true,
    })
    await expect(createOnlineOrder(noche(), PUEDE_CREAR)).resolves.toMatchObject({ replay: false, orderNumber: 'WAAA1' })
  })

  it('pedido mínimo y producto fuera de horario: el MISMO rechazo que AHORA (CART_INVALID con sus motivos)', async () => {
    const issues = [{ code: 'BELOW_MINIMUM', message: 'El pedido mínimo es de $300.00.' }]
    ;(quoteCart as jest.Mock).mockResolvedValue({ ...QUOTE_OK, ok: false, issues })
    const deNoche = await rechazo(createOnlineOrder(noche(), PUEDE_CREAR))
    ;(getAcceptingStatus as jest.Mock).mockResolvedValue(estado('OPEN', null))
    const ahora = await rechazo(
      createOnlineOrder(noche({ modalidad: 'AHORA', idempotencyKey: 'h'.repeat(32), now: MEDIODIA }), PUEDE_CREAR),
    )
    for (const e of [deNoche, ahora]) {
      expect(e).toMatchObject({ statusCode: 400, code: 'CART_INVALID', details: { issues }, final: true })
    }
    expect(deNoche.message).toBe(ahora.message)
  })

  it('decisión de precio: misma huella válida → el mismo PRICE_CHANGED (código, cuerpo y final); otra huella → conflicto', async () => {
    decisiones.set(JSON.stringify(['venue:v1', 'llave', 'POST /public/ordering/orders#precio', KEY]), {
      requestHash: huellaGuardado(),
      responseStatus: 409,
      responseBody: { code: 'PRICE_CHANGED', message: 'El precio cambió', details: { quote: { total: 210 } } },
    })
    const mismo = await rechazo(createOnlineOrder(noche(), PUEDE_CREAR))
    expect(mismo).toMatchObject({
      statusCode: 409,
      code: 'PRICE_CHANGED',
      message: 'El precio cambió',
      details: { quote: { total: 210 } },
      final: true,
    })
    const otra = await rechazo(createOnlineOrder(noche({ expectedTotal: '210.00' }), PUEDE_CREAR))
    expect(otra).toMatchObject({ statusCode: 409, code: 'IDEMPOTENCY_KEY_CONFLICT', final: true })
    expect(prismaMock.onlineOrderGuardado.create).not.toHaveBeenCalled()
  })

  it('R2-1 (regresión): con sesión y un descuento automático que la tienda le enseñó, sin elegir beneficios, se guarda el total visto', async () => {
    // La cotización interna es de lista ($206); la tienda le mostró $185.40 con el descuento automático vigente.
    const res = await createOnlineOrder(noche({ beneficios: undefined, expectedTotal: '185.40' }), PUEDE_CREAR)
    expect(res).toMatchObject({ guardado: { valeHasta: VALE_HASTA }, total: '185.40' })
    const data = (prismaMock.onlineOrderGuardado.create.mock.calls[0][0] as any).data
    expect(data.total.toFixed(2)).toBe('185.40')
  })

  it('ajustes cambian entre cotizar y guardar (pausa a mano): rechazo durable que la misma llave repite', async () => {
    // al cotizar la tienda estaba cerrada y sin pausa; la fila releída bajo los candados ya trae la pausa a mano
    prismaMock.onlineOrderingSettings.findUnique.mockResolvedValueOnce({ ...FILA, manualPause: true })
    const e = await rechazo(createOnlineOrder(noche(), PUEDE_CREAR))
    expect(e).toMatchObject({
      code: 'MODALIDAD_CAMBIO',
      final: true,
      details: { status: 'PAUSED', reason: 'MANUAL_PAUSE', alLlegar: { permitido: false } },
    })
    expect(getAcceptingStatus).toHaveBeenCalledTimes(1) // sólo al cotizar: bajo los candados manda la fila
    const otra = await rechazo(createOnlineOrder(noche(), PUEDE_CREAR))
    expect(otra).toMatchObject({ code: 'MODALIDAD_CAMBIO', message: e.message, details: e.details, final: true })
    expect(prismaMock.onlineOrderGuardado.create).not.toHaveBeenCalled()
  })

  it('topes con guardados VIVOS: 60 por sucursal y 3 por teléfono canónico (los vencidos no cuentan: `valeHasta > ahora`)', async () => {
    prismaMock.onlineOrderGuardado.count.mockImplementation(async (a: any) => (a.where.OR ? 3 : 0))
    const porTelefono = await rechazo(createOnlineOrder(noche(), PUEDE_CREAR))
    expect(porTelefono).toMatchObject({ statusCode: 409, code: 'TOO_MANY_PENDING_ORDERS', final: true })
    const where = (prismaMock.onlineOrderGuardado.count.mock.calls as any[][]).map(c => c[0].where).find(w => w.OR)
    // Los pedidos para la salida de una clase (hz:a5bfc2b4:D1) no cuentan aquí: su tope es el de la barra.
    expect(where).toEqual({
      venueId: 'v1',
      status: 'GUARDADO',
      valeHasta: { gt: NOCHE },
      salidaDeReservaId: null,
      // hz:be9ff982:D1: la clienta es su ficha o su teléfono probado, igual para el guardado y para la tarjeta.
      OR: [{ customerId: 'cust1' }, { verifiedPhone: TEL }],
    })

    prismaMock.onlineOrderGuardado.count.mockImplementation(async (a: any) => (a.where.OR ? 2 : 60))
    const porSucursal = await rechazo(createOnlineOrder(noche({ idempotencyKey: 'i'.repeat(32) }), PUEDE_CREAR))
    expect(porSucursal).toMatchObject({ statusCode: 409, code: 'TOO_MANY_UNPAID_FOLIOS', final: true })

    prismaMock.onlineOrderGuardado.count.mockImplementation(async (a: any) => (a.where.OR ? 2 : 59))
    await expect(createOnlineOrder(noche({ idempotencyKey: 'j'.repeat(32) }), PUEDE_CREAR)).resolves.toMatchObject({ replay: false })
  })

  it('cuerpo real del widget (sólo nombre): teléfono canónico, tope por teléfono y huella salen de la sesión', async () => {
    await createOnlineOrder(noche(), PUEDE_CREAR)
    const data = (prismaMock.onlineOrderGuardado.create.mock.calls[0][0] as any).data
    expect(data.verifiedPhone).toBe(TEL)
    expect(data.requestHash).toBe(huellaGuardado())
    // con el teléfono escrito en el cuerpo (otro formato), la misma huella: el número sale de la sesión
    expect(await createOnlineOrder(noche({ customer: { name: 'María G.', phone: '55 4345 3965' } }), PUEDE_CREAR)).toMatchObject({
      replay: true,
    })
  })

  it('réplica de un guardado perdido con el negocio ya sin plan devuelve el guardado; uno nuevo sin plan se rechaza', async () => {
    const primero = await createOnlineOrder(noche(), PUEDE_CREAR)
    const sinPlan = { assertCanCreate: async () => Promise.reject(new ForbiddenError('Sin plan', 'FEATURE_NOT_AVAILABLE')) }
    await expect(createOnlineOrder(noche(), sinPlan)).resolves.toEqual({ ...primero, replay: true })
    await expect(createOnlineOrder(noche({ idempotencyKey: 'n'.repeat(32) }), sinPlan)).rejects.toMatchObject({
      statusCode: 403,
      final: true,
    })
    expect(prismaMock.onlineOrderGuardado.create).toHaveBeenCalledTimes(1)
  })

  it('la llave de una cuenta (AHORA) o de un borrador de tarjeta: el guardado responde IDEMPOTENCY_KEY_CONFLICT', async () => {
    prismaMock.order.findUnique.mockResolvedValue({ id: 'ord1' })
    await expect(createOnlineOrder(noche(), PUEDE_CREAR)).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_CONFLICT', final: true })
    prismaMock.order.findUnique.mockResolvedValue(null)
    prismaMock.onlineOrderCharge.findUnique.mockResolvedValue({ id: 'ch1' })
    await expect(createOnlineOrder(noche(), PUEDE_CREAR)).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_CONFLICT', final: true })
    expect(prismaMock.onlineOrderGuardado.create).not.toHaveBeenCalled()
  })

  const borrador = (o: Record<string, unknown> = {}) =>
    createCardOnlineDraft(
      {
        venueId: 'v1',
        venueSlug: 'tienda',
        idempotencyKey: KEY,
        items: [{ productId: 'p1', quantity: 2 }],
        expectedTotal: '206.00',
        customer: { name: 'María G.' },
        customerId: 'cust1',
        now: MEDIODIA,
        ...o,
      },
      PUEDE_CREAR,
    )

  it('C4: un MODALIDAD_CAMBIO final de «al llegar» deja la llave tomada también para el borrador de tarjeta (conflicto, no crea)', async () => {
    await rechazo(createOnlineOrder(noche({ valeHastaVisto: VALE_HOY }), PUEDE_CREAR))
    ;(getAcceptingStatus as jest.Mock).mockResolvedValue(estado('OPEN', null))
    const tarjeta = await rechazo(borrador())
    expect(tarjeta).toMatchObject({ statusCode: 409, code: 'IDEMPOTENCY_KEY_CONFLICT', final: true })
    expect(prismaMock.onlineOrderCharge.create).not.toHaveBeenCalled()
  })

  it('C4 (regresión CUENTA ↔ BORRADOR): otro rechazo guardado de la cuenta de hoy no toca al borrador', async () => {
    ;(getAcceptingStatus as jest.Mock).mockResolvedValue(estado('OFFLINE', 'NO_DEVICE'))
    const vieja = noche({ modalidad: undefined, abrimosVisto: undefined, valeHastaVisto: undefined, now: MEDIODIA })
    await rechazo(createOnlineOrder(vieja, PUEDE_CREAR))
    // El borrador sigue a su propia validación: la tienda sigue sin caja, ORDERING_OFFLINE como hoy (no el conflicto de la llave).
    expect(await rechazo(borrador())).toMatchObject({ code: 'ORDERING_OFFLINE' })
  })

  it('C5: tarjeta AHORA sin caja y «al llegar» admitido: el MISMO MODALIDAD_CAMBIO que el camino de caja', async () => {
    ;(getAcceptingStatus as jest.Mock).mockResolvedValue(estado('OFFLINE', 'NO_DEVICE'))
    const e = await rechazo(borrador({ modalidad: 'AHORA' }))
    expect(e).toMatchObject({
      statusCode: 409,
      code: 'MODALIDAD_CAMBIO',
      details: { status: 'OFFLINE', reason: 'NO_DEVICE', alLlegar: { permitido: true, abrimos: null, valeHasta: VALE_HOY } },
    })
    expect(prismaMock.onlineOrderCharge.create).not.toHaveBeenCalled()
  })

  it('C5 (regresión): tarjeta sin modalidad (tienda vieja), o AHORA sin «al llegar» admitido: ORDERING_<estado> como hoy', async () => {
    ;(getAcceptingStatus as jest.Mock).mockResolvedValue(estado('OFFLINE', 'NO_DEVICE'))
    expect(await rechazo(borrador())).toMatchObject({ code: 'ORDERING_OFFLINE', details: { status: 'OFFLINE', reason: 'NO_DEVICE' } })
    ;(getAcceptingStatus as jest.Mock).mockResolvedValue(estado('OFFLINE', 'NO_DEVICE', { prepareOnArrival: false }))
    expect(await rechazo(borrador({ modalidad: 'AHORA' }))).toMatchObject({ code: 'ORDERING_OFFLINE' })
  })

  it('un guardado con la llave: AHORA y el borrador de tarjeta responden IDEMPOTENCY_KEY_CONFLICT (final) y no crean', async () => {
    await createOnlineOrder(noche(), PUEDE_CREAR)
    ;(getAcceptingStatus as jest.Mock).mockResolvedValue(estado('OPEN', null))
    const ahora = await rechazo(createOnlineOrder(noche({ modalidad: 'AHORA', now: MEDIODIA }), PUEDE_CREAR))
    expect(ahora).toMatchObject({ statusCode: 409, code: 'IDEMPOTENCY_KEY_CONFLICT', final: true })
    const tarjeta = await rechazo(
      createCardOnlineDraft(
        {
          venueId: 'v1',
          venueSlug: 'tienda',
          idempotencyKey: KEY,
          items: [{ productId: 'p1', quantity: 2 }],
          expectedTotal: '206.00',
          customer: { name: 'María G.' },
          customerId: 'cust1',
        },
        PUEDE_CREAR,
      ),
    )
    expect(tarjeta).toMatchObject({ statusCode: 409, code: 'IDEMPOTENCY_KEY_CONFLICT', final: true })
    expect(prismaMock.order.create).not.toHaveBeenCalled()
    expect(prismaMock.onlineOrderCharge.create).not.toHaveBeenCalled()
  })

  it('401 temprano de «Mi equipo» con la llave ya decidida por un guardado: responde el conflicto y no escribe anon', async () => {
    guardados.set(`v1:${KEY}`, { id: 'g9', requestHash: 'otra', status: 'GUARDADO' })
    prismaMock.onlineOrderingSettings.findUnique.mockResolvedValue({ requiresAcceptance: true })
    const e = await rechazo(createOnlineOrder(noche({ modalidad: undefined, verifiedPhone: null }), PUEDE_CREAR))
    expect(e).toMatchObject({ statusCode: 409, code: 'IDEMPOTENCY_KEY_CONFLICT', final: true })
    expect(decisiones.size).toBe(0)
  })

  it('folio forzado a chocar con una cuenta abierta, un folio «Por entregar» y un guardado vivo: se elige otro', async () => {
    prismaMock.order.findFirst.mockImplementation(async (a: any) => (a.where.orderNumber === 'WAAA1' ? { id: 'o' } : null))
    prismaMock.onlineOrder.findFirst.mockImplementation(async (a: any) => (a.where.order.orderNumber === 'WAAA2' ? { id: 'oo' } : null))
    prismaMock.onlineOrderGuardado.findFirst.mockImplementation(async (a: any) => (a.where.folio === 'WAAA3' ? { id: 'g' } : null))
    await expect(createOnlineOrder(noche(), PUEDE_CREAR)).resolves.toMatchObject({ orderNumber: 'WAAA4' })
  })
})

describe('pickOrderNumber evita también los folios «Por entregar» (incluso cerrados en $0) y los de guardados vivos', () => {
  it('consulta las tres cosas con el folio candidato', async () => {
    prismaMock.onlineOrderGuardado.findFirst.mockResolvedValueOnce({ id: 'g' })
    expect(await pickOrderNumber(prismaMock, 'v1', NOCHE)).toBe('WAAA2')
    expect(prismaMock.order.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { venueId: 'v1', orderNumber: 'WAAA1', status: { in: ['PENDING', 'CONFIRMED', 'PREPARING', 'READY'] } },
      }),
    )
    // «Por entregar» por el estado del pedido en línea, no por el de la cuenta (la de $0 ya está cerrada); Codex C1: también el folio de
    // «Nadie» ya cobrado que la pasada aún no mueve a «Por entregar» (el criterio de `syncPaidFolios`); hz:a5bfc2b4:D1: y el que ya se
    // pagó y espera la salida de su clase.
    expect(prismaMock.onlineOrder.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          venueId: 'v1',
          order: { orderNumber: 'WAAA1' },
          OR: [
            { status: { in: ['ACCEPTED', 'READY', 'AWAITING_ARRIVAL'] } },
            {
              requiresAcceptance: false,
              status: 'PENDING_ACCEPTANCE',
              order: { paymentStatus: { in: expect.any(Array) }, status: { notIn: ['CANCELLED', 'DELETED'] } },
            },
          ],
        },
      }),
    )
    expect(prismaMock.onlineOrderGuardado.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { venueId: 'v1', status: 'GUARDADO', valeHasta: { gt: NOCHE }, folio: 'WAAA1' } }),
    )
  })
})
