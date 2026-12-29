// tests/unit/mcp-customer/online-ordering.test.ts
import { Prisma } from '@prisma/client'
import { z } from 'zod'
import { prismaMock } from '@tests/__helpers__/setup'
import { registerOnlineOrderingTools } from '../../../src/mcp/tools/onlineOrdering'
import type { McpScope } from '../../../src/mcp/scope'
import { settingsPatchBody } from '../../../src/schemas/online-ordering.schema'
import { BadRequestError, ConflictError, NotFoundError } from '../../../src/errors/AppError'
import { MENSAJE_NO_AL_LLEGAR_DEVICE } from '../../../src/services/online-ordering/alLlegar/cajaSignal.service'

const mockRequirePermission = jest.fn()
const mockPlanGate = jest.fn()
const mockListInbox = jest.fn()
const mockGetInboxOrder = jest.fn()
/** A14: con `true`, el guardia y el candado de escritura son los REALES (sólo en el bloque de seguridad de abajo). */
let mockRealGuards = false
const mockAccept = jest.fn()
const mockReject = jest.fn()
const mockReady = jest.fn()
const mockDelivered = jest.fn()
const mockCancel = jest.fn()
const mockPrepararYa = jest.fn()
const mockGetSettings = jest.fn()
const mockUpdateSettings = jest.fn()
const mockPause = jest.fn()
const mockSetAvailability = jest.fn()
const mockTouch = jest.fn()
const mockAccepting = jest.fn()
const mockRequirements = jest.fn()
const mockAudit = jest.fn()
const mockMenuSummary = jest.fn()
const mockMenuProducts = jest.fn()
const mockListFolios = jest.fn()
const mockCancelarGuardado = jest.fn()
const mockPagadosEnEspera = jest.fn()
const mockYaSeEntrego = jest.fn()
const mockEstadoDeCajas = jest.fn()
const mockMuestraSalidas = jest.fn()
const mockHayPagados = jest.fn()

jest.mock('@/mcp/guard', () => {
  const real = jest.requireActual('@/mcp/guard')
  return {
    ...real,
    createGuard: (s: unknown) =>
      mockRealGuards
        ? real.createGuard(s)
        : {
            venueFilter: (v: string) => {
              if (v === 'foreign') throw new Error('ScopeError: venue out of scope')
              return { venueId: { in: [v] } }
            },
            requirePermission: (...a: unknown[]) => mockRequirePermission(...(a as [])),
          },
  }
})
jest.mock('@/mcp/requireWriteScopeAlways', () => {
  const real = jest.requireActual('@/mcp/requireWriteScopeAlways')
  return { requireWriteScopeAlways: (...a: unknown[]) => (mockRealGuards ? real.requireWriteScopeAlways(...a) : undefined) }
})
jest.mock('@/mcp/planGate', () => ({ planGateMessage: (...a: unknown[]) => mockPlanGate(...(a as [])) }))
const mockListCardRefunds = jest.fn()
const mockRefundCard = jest.fn()
const mockResolveCardRefund = jest.fn()
const mockRevisarStripe = jest.fn(async () => true)
const mockPorDevolver = jest.fn()
const mockEfecto = jest.fn()
const mockCredito = jest.fn()
jest.mock('@/services/online-ordering/card/refund.service', () => ({
  exigirCajaParaDevolver: jest.fn(),
  listCardRefunds: (...a: unknown[]) => mockListCardRefunds(...(a as [])),
  porDevolverDeUnPedido: (...a: unknown[]) => mockPorDevolver(...(a as [])),
  efectoDeDevolverUnPedido: (...a: unknown[]) => mockEfecto(...(a as [])),
  creditoDeDevolverUnPedido: (...a: unknown[]) => mockCredito(...(a as [])),
  refundCardOnlineOrder: (...a: unknown[]) => mockRefundCard(...(a as [])),
  resolveReversedCardRefund: (...a: unknown[]) => mockResolveCardRefund(...(a as [])),
  revisarStripeAntesDeOtroMedio: (...a: unknown[]) => mockRevisarStripe(...(a as [])),
}))
jest.mock('@/mcp/audit', () => ({
  auditMcpWrite: (...a: unknown[]) => mockAudit(...(a as [])),
  mcpProvenance: async () => ({ source: 'customer-mcp' }),
}))
jest.mock('@/services/online-ordering/alLlegar/cancelar.service', () => ({
  cancelarGuardado: (...a: unknown[]) => mockCancelarGuardado(...(a as [])),
}))
jest.mock('@/services/online-ordering/alLlegar/cajaSignal.service', () => ({
  ...jest.requireActual('@/services/online-ordering/alLlegar/cajaSignal.service'),
  estadoDeCajas: (...a: unknown[]) => mockEstadoDeCajas(...(a as [])),
  hayCajaCapazDeSalidas: (...a: unknown[]) => mockMuestraSalidas(...(a as [])),
  hayCajaCapazDePagados: (...a: unknown[]) => mockHayPagados(...(a as [])),
}))
jest.mock('@/services/online-ordering/inbox.service', () => ({
  listInbox: (...a: unknown[]) => mockListInbox(...(a as [])),
  getInboxOrder: (...a: unknown[]) => mockGetInboxOrder(...(a as [])),
  listPagadosEnEspera: (...a: unknown[]) => mockPagadosEnEspera(...(a as [])),
}))
jest.mock('@/services/online-ordering/alLlegar/entregadoSinLlegada', () => ({
  ...jest.requireActual('@/services/online-ordering/alLlegar/entregadoSinLlegada'),
  entregadoSinLlegada: (...a: unknown[]) => mockYaSeEntrego(...(a as [])),
}))
jest.mock('@/services/online-ordering/folios.service', () => ({
  listFolios: (...a: unknown[]) => mockListFolios(...(a as [])),
}))
jest.mock('@/services/online-ordering/transitions.service', () => ({
  acceptOnlineOrder: (...a: unknown[]) => mockAccept(...(a as [])),
  rejectOnlineOrder: (...a: unknown[]) => mockReject(...(a as [])),
  markOnlineOrderReady: (...a: unknown[]) => mockReady(...(a as [])),
  markOnlineOrderDelivered: (...a: unknown[]) => mockDelivered(...(a as [])),
  cancelOnlineOrderByStaff: (...a: unknown[]) => mockCancel(...(a as [])),
  prepararYaMismo: (...a: unknown[]) => mockPrepararYa(...(a as [])),
}))
jest.mock('@/services/online-ordering/settings.service', () => ({
  getSettings: (...a: unknown[]) => mockGetSettings(...(a as [])),
  getSettingsWithSaved: async (...a: unknown[]) => ({ settings: await mockGetSettings(...(a as [])), saved: true }),
  juzgarAjustes: jest.fn(),
  exigirTiendaConfigurada: jest.fn(),
  updateSettings: (...a: unknown[]) => mockUpdateSettings(...(a as [])),
  pauseOnlineOrdering: (...a: unknown[]) => mockPause(...(a as [])),
  storeRequirements: (...a: unknown[]) => mockRequirements(...(a as [])),
  // La regla de «Tarjeta con la caja apagada» es la REAL, la misma que decide el guardado.
  faltaParaCardAlLlegar: jest.requireActual('@/services/online-ordering/settings.service').faltaParaCardAlLlegar,
}))
jest.mock('@/services/online-ordering/menuAvailability.service', () => ({
  setOnlineAvailability: (...a: unknown[]) => mockSetAvailability(...(a as [])),
}))
jest.mock('@/services/online-ordering/menuAdmin.service', () => ({
  getOnlineMenuSummary: (...a: unknown[]) => mockMenuSummary(...(a as [])),
  listOnlineMenuProducts: (...a: unknown[]) => mockMenuProducts(...(a as [])),
}))
jest.mock('@/services/online-ordering/presence.service', () => ({
  touchInboxPoll: (...a: unknown[]) => mockTouch(...(a as [])),
  getAcceptingStatus: (...a: unknown[]) => mockAccepting(...(a as [])),
  // Ronda 1: el armado del estado es el REAL (el mismo del panel y la bandeja).
  storeView: jest.requireActual('@/services/online-ordering/presence.service').storeView,
  proximaHoraLimite: jest.fn().mockResolvedValue(null),
}))

type Handler = (a: Record<string, unknown>, e: unknown) => Promise<{ content: Array<{ text: string }> }>
const handlers = new Map<string, Handler>()
const descriptions = new Map<string, string>()
const shapes = new Map<string, Record<string, any>>()
const scope = { staffId: 's1', activeOrg: 'o1', allowedVenueIds: ['v1'], perVenueAccess: new Map() } as unknown as McpScope
const call = (name: string, args: Record<string, unknown>) => handlers.get(name)!(args, {})
const parse = (r: { content: Array<{ text: string }> }) => JSON.parse(r.content[0].text)

const pending = {
  orderId: 'ord1',
  onlineOrderId: 'oo1',
  orderNumber: 'WABCD',
  status: 'PENDING_ACCEPTANCE',
  customerName: 'María G.',
  total: 186,
  items: [{ name: 'Flautas', quantity: 2 }],
}
const enPreparacion = { ...pending, status: 'ACCEPTED' }
const AJUSTES = {
  enabled: true,
  minOrderAmount: 50,
  defaultPrepMinutes: 15,
  acceptsPayAtPickup: true,
  manualPause: false,
  pausedUntil: null,
  hours: null,
  lastInboxPollAt: null,
}
const TODO_EL_DIA = { enabled: true, ranges: [{ open: '07:00', close: '21:00' }] }
const DE_7_A_21 = {
  monday: TODO_EL_DIA,
  tuesday: TODO_EL_DIA,
  wednesday: TODO_EL_DIA,
  thursday: TODO_EL_DIA,
  friday: TODO_EL_DIA,
  saturday: TODO_EL_DIA,
  sunday: TODO_EL_DIA,
}
const HORARIO = {
  monday: { enabled: true, ranges: [{ open: '13:00', close: '22:00' }] },
  tuesday: { enabled: true, ranges: [{ open: '13:00', close: '22:00' }] },
  wednesday: { enabled: true, ranges: [{ open: '13:00', close: '22:00' }] },
  thursday: { enabled: true, ranges: [{ open: '13:00', close: '22:00' }] },
  friday: { enabled: true, ranges: [{ open: '13:00', close: '02:00' }] },
  saturday: { enabled: true, ranges: [{ open: '13:00', close: '02:00' }] },
  sunday: { enabled: false, ranges: [] },
}

beforeAll(() => {
  registerOnlineOrderingTools(
    {
      tool: (...a: unknown[]) => {
        handlers.set(a[0] as string, a[a.length - 1] as Handler)
        descriptions.set(a[0] as string, a[1] as string)
        shapes.set(a[0] as string, a[2] as Record<string, any>)
      },
    } as never,
    scope,
  )
})
beforeEach(() => {
  jest.clearAllMocks()
  mockPlanGate.mockResolvedValue(null)
  mockListInbox.mockResolvedValue({ serverTime: 'x', counts: { pending: 1, active: 1, done: 0 }, orders: [pending], truncated: false })
  mockGetInboxOrder.mockResolvedValue(pending)
  mockGetSettings.mockResolvedValue(AJUSTES)
  mockAccepting.mockResolvedValue({ status: 'OFFLINE', reason: 'NO_DEVICE', config: { ...AJUSTES } })
  mockRequirements.mockResolvedValue({ address: true, phone: false, privacyNotice: true })
  prismaMock.ecommerceMerchant.findMany.mockResolvedValue([]) // fase 2: settingsView.card lee el comercio Stripe
  mockEstadoDeCajas.mockResolvedValue({ hayCapaz: true, viejas: [] })
  mockMuestraSalidas.mockResolvedValue(true)
  mockHayPagados.mockResolvedValue(true)
})

describe('online_orders_list', () => {
  it('lee con orders:read, sin candado de plan (R14) y sin contar como bandeja', async () => {
    const r = parse(await call('online_orders_list', { venueId: 'v1', status: 'pending' }))
    expect(mockRequirePermission).toHaveBeenCalledWith('orders:read', 'v1')
    expect(mockListInbox).toHaveBeenCalledWith({ venueId: 'v1', filter: 'pending' })
    expect(mockPlanGate).not.toHaveBeenCalled()
    expect(mockTouch).not.toHaveBeenCalled()
    expect(r.ok).toBe(true)
    expect(r.orders).toHaveLength(1)
  })

  it('A8: sigue los activos con el cursor de la respuesta anterior (sólo con status=active)', async () => {
    const CURSOR = '2026-10-14T18:30:00.000Z_oo-B099'
    await call('online_orders_list', { venueId: 'v1', status: 'active', cursor: CURSOR })
    expect(mockListInbox).toHaveBeenCalledWith({ venueId: 'v1', filter: 'active', activeCursor: CURSOR })
    const mal = parse(await call('online_orders_list', { venueId: 'v1', status: 'all', cursor: CURSOR }))
    expect(mal).toMatchObject({
      ok: false,
      error: 'El cursor sólo sirve con status=active, to_pay, to_deliver, al_llegar o sin_llegada.',
    })
    expect(mockListInbox).toHaveBeenCalledTimes(1)
  })

  it('T16/R17: to_pay y to_deliver traen la lista de folios y siguen con el cursor (nunca se trunca en silencio)', async () => {
    mockListFolios.mockResolvedValue({
      counts: { toPay: 1, toDeliver: 101 },
      toPay: [],
      toDeliver: [],
      tarjetasPorAbrir: [],
      comandasPorImprimir: [],
      nextCursors: { toPay: null, toDeliver: 'C1' },
    })
    const r = parse(await call('online_orders_list', { venueId: 'v1', status: 'to_pay' }))
    expect(mockListFolios).toHaveBeenCalledWith({ venueId: 'v1', section: 'toPay', salidas: true })
    expect(mockListInbox).not.toHaveBeenCalled()
    expect(r).toMatchObject({ ok: true, nextCursors: { toDeliver: 'C1' } })
    await call('online_orders_list', { venueId: 'v1', status: 'to_deliver', cursor: 'C1' })
    expect(mockListFolios).toHaveBeenLastCalledWith({ venueId: 'v1', section: 'toDeliver', salidas: true, cursor: 'C1' })
    expect(mockRequirePermission).toHaveBeenCalledWith('orders:read', 'v1')
  })

  it('D661 (3B): to_pay dice los pedidos con tarjeta de «No, entran solos» que esperan que una caja los abra, con su total en PESOS (nunca centavos)', async () => {
    // Ruling 13: el servicio ya da el total en pesos; el MCP lo pasa tal cual.
    mockListFolios.mockResolvedValue({
      counts: { toPay: 0, toDeliver: 0 },
      toPay: [],
      toDeliver: [],
      tarjetasPorAbrir: [
        {
          orderId: 'ord9',
          orderNumber: 'T-9',
          customerName: 'Ana N.',
          total: 250.5,
          createdAt: '2026-11-20T18:00:00.000Z',
          cobrando: false,
        },
      ],
      comandasPorImprimir: [{ orderId: 'ord7', orderNumber: 'T-7' }],
      nextCursors: { toPay: null, toDeliver: null },
    })
    const r = parse(await call('online_orders_list', { venueId: 'v1', status: 'to_pay' }))
    expect(r.tarjetasPorAbrir).toEqual([
      { orderId: 'ord9', orderNumber: 'T-9', customerName: 'Ana N.', total: 250.5, createdAt: '2026-11-20T18:00:00.000Z', cobrando: false },
    ])
    expect(JSON.stringify(r)).not.toMatch(/Cents/)
    expect(r.comandasPorImprimir).toEqual([{ orderId: 'ord7', orderNumber: 'T-7' }])
  })

  it('T16: un cursor mal formado de folios se dice en texto', async () => {
    mockListFolios.mockRejectedValue(new BadRequestError('Cursor inválido', 'INVALID_CURSOR'))
    const r = parse(await call('online_orders_list', { venueId: 'v1', status: 'to_deliver', cursor: 'x' }))
    expect(r).toMatchObject({ ok: false, code: 'INVALID_CURSOR' })
  })

  it('un venue fuera de scope se rechaza antes de leer', async () => {
    await expect(call('online_orders_list', { venueId: 'foreign' })).rejects.toThrow(/out of scope/)
    expect(mockListInbox).not.toHaveBeenCalled()
  })
})

describe('S15: online_orders_list dice de quién es cada pedido y qué beneficios trae (MCP libre, sólo lectura)', () => {
  const FOLIO = {
    ...pending,
    requiresAcceptance: false,
    cliente: { id: 'cus-ana', nombre: 'Ana' },
    beneficios: [{ nombre: 'Premio', monto: 45 }],
    beneficiosTotal: 1,
  }
  const folios = (toPay: unknown[], toDeliver: unknown[] = []) => ({
    counts: { toPay: toPay.length, toDeliver: toDeliver.length },
    toPay,
    toDeliver,
    tarjetasPorAbrir: [],
    comandasPorImprimir: [],
    nextCursors: { toPay: null, toDeliver: null },
  })

  it('online_orders_list con to_pay muestra «Con cuenta: Ana · Premio −$45.00»', async () => {
    mockListFolios.mockResolvedValue(folios([FOLIO]))
    const r = parse(await call('online_orders_list', { venueId: 'v1', status: 'to_pay' }))
    expect(r.toPay[0].cuenta).toBe('Con cuenta: Ana · Premio −$45.00')
    // Lo de siempre sigue igual (aditivo) y con el permiso de hoy.
    expect(r.toPay[0]).toMatchObject({
      orderId: 'ord1',
      cliente: { id: 'cus-ana', nombre: 'Ana' },
      beneficios: [{ nombre: 'Premio', monto: 45 }],
    })
    expect(mockRequirePermission).toHaveBeenCalledWith('orders:read', 'v1')
  })

  it('to_deliver y la Bandeja también; sin cuenta ⇒ «Sin cuenta»; con más beneficios de los publicados ⇒ «y N más»', async () => {
    const muchos = {
      ...FOLIO,
      orderId: 'ord2',
      cliente: { id: 'cus-luis', nombre: 'Luis M.' },
      beneficios: [
        { nombre: 'Cupón BIENVENIDA', monto: 1500.5 },
        { nombre: 'Puntos', monto: 10 },
      ],
      beneficiosTotal: 4,
    }
    const sinCuenta = { ...FOLIO, orderId: 'ord3', cliente: null, beneficios: [], beneficiosTotal: 0 }
    mockListFolios.mockResolvedValue(folios([], [muchos, sinCuenta]))
    const r = parse(await call('online_orders_list', { venueId: 'v1', status: 'to_deliver' }))
    expect(r.toDeliver.map((o: { cuenta: string }) => o.cuenta)).toEqual([
      'Con cuenta: Luis M. · Cupón BIENVENIDA −$1,500.50 · Puntos −$10.00 · y 2 más',
      'Sin cuenta',
    ])
    mockListInbox.mockResolvedValue({ serverTime: 'x', counts: {}, orders: [FOLIO, sinCuenta], truncated: false, nextCursor: null })
    const b = parse(await call('online_orders_list', { venueId: 'v1' }))
    expect(b.orders.map((o: { cuenta: string }) => o.cuenta)).toEqual(['Con cuenta: Ana · Premio −$45.00', 'Sin cuenta'])
  })

  it('hz:433063d4:D18: el renglón del paquete sale con esPaquete:true y su nombre; el de un producto, sin esa llave (Bandeja y folios)', async () => {
    const conPaquete = {
      ...FOLIO,
      items: [
        { name: 'Flautas', quantity: 2, productId: 'p1' },
        { name: 'Paquete 10 clases', quantity: 1, productId: null, creditPackId: 'cp1' },
      ],
    }
    mockListFolios.mockResolvedValue(folios([conPaquete], [conPaquete]))
    const r = parse(await call('online_orders_list', { venueId: 'v1', status: 'to_pay' }))
    for (const items of [r.toPay[0].items, r.toDeliver[0].items]) {
      expect(items[0]).not.toHaveProperty('esPaquete')
      expect(items[1]).toMatchObject({ name: 'Paquete 10 clases', esPaquete: true, creditPackId: 'cp1' })
    }
    mockListInbox.mockResolvedValue({ serverTime: 'x', counts: {}, orders: [conPaquete], truncated: false, nextCursor: null })
    const b = parse(await call('online_orders_list', { venueId: 'v1' }))
    expect(b.orders[0].items[0]).not.toHaveProperty('esPaquete')
    expect(b.orders[0].items[1]).toMatchObject({ name: 'Paquete 10 clases', esPaquete: true })
  })

  it('sólo lee: ninguna escritura ni auditoría, y la descripción lo cuenta sin nombrar internos', async () => {
    mockListFolios.mockResolvedValue(folios([FOLIO]))
    await call('online_orders_list', { venueId: 'v1', status: 'to_pay' })
    expect(mockAudit).not.toHaveBeenCalled()
    expect(mockAccept).not.toHaveBeenCalled()
    expect(descriptions.get('online_orders_list')).toContain('Con cuenta: Ana L. · Premio −$45.00')
  })
})

describe('online_order_respond', () => {
  it('sin confirm devuelve la vista previa y NO ejecuta', async () => {
    const r = parse(await call('online_order_respond', { venueId: 'v1', orderId: 'ord1', action: 'ACCEPT' }))
    expect(r).toMatchObject({ ok: false, requiresConfirmation: true })
    expect(r.preview).toMatchObject({ accion: 'ACEPTAR', pedido: 'WABCD', total: 186 })
    expect(mockAccept).not.toHaveBeenCalled()
  })

  it('M-13: la vista previa de ACEPTAR dice los minutos que se le avisarán al comensal (los pedidos o los del negocio)', async () => {
    const pedidos = parse(await call('online_order_respond', { venueId: 'v1', orderId: 'ord1', action: 'ACCEPT', estimatedMinutes: 25 }))
    expect(pedidos.preview).toMatchObject({ accion: 'ACEPTAR', minutos: 25 })
    expect(pedidos.preview.efecto).toContain('25 minutos')
    const delNegocio = parse(await call('online_order_respond', { venueId: 'v1', orderId: 'ord1', action: 'ACCEPT' }))
    expect(delNegocio.preview).toMatchObject({ minutos: 15 }) // `defaultPrepMinutes` del negocio
    expect(delNegocio.preview.efecto).toContain('15 minutos')
  })

  it('M-13: la vista previa de RECHAZAR dice el motivo y la nota', async () => {
    const r = parse(
      await call('online_order_respond', { venueId: 'v1', orderId: 'ord1', action: 'REJECT', reason: 'OUT_OF_ITEMS', note: 'sin pollo' }),
    )
    expect(r.preview).toMatchObject({ accion: 'RECHAZAR', motivo: 'OUT_OF_ITEMS', nota: 'sin pollo' })
    expect(mockReject).not.toHaveBeenCalled()
  })

  it('M-13: `note`, `reason` y los minutos usan el MISMO Zod de la API (trim y mensajes en español)', () => {
    const esquema = z.object(shapes.get('online_order_respond')!)
    const base = { venueId: 'v1', orderId: 'ord1', action: 'REJECT' }
    expect(esquema.parse({ ...base, reason: 'OTHER', note: '  sin pollo  ' }).note).toBe('sin pollo')
    const largo = esquema.safeParse({ ...base, reason: 'OTHER', note: 'x'.repeat(201) })
    expect(largo.success).toBe(false)
    expect(JSON.stringify(largo)).toContain('La nota admite hasta 200 caracteres')
    expect(JSON.stringify(esquema.safeParse({ ...base, reason: 'NO_SE' }))).toContain('Motivo inválido')
    expect(JSON.stringify(esquema.safeParse({ ...base, action: 'ACCEPT', estimatedMinutes: 500 }))).toContain('Máximo 240 minutos')
  })

  it('M-13: rechazar con una nota de puros espacios guarda `null`, como la API', async () => {
    mockReject.mockResolvedValue({ outcome: 'OK', status: 'REJECTED' })
    await call('online_order_respond', { venueId: 'v1', orderId: 'ord1', action: 'REJECT', reason: 'OTHER', note: '', confirm: true })
    expect(mockReject).toHaveBeenCalledWith(expect.objectContaining({ note: null }))
  })

  it('ACCEPT con confirm usa orders:update, acepta y audita', async () => {
    mockAccept.mockResolvedValue({ outcome: 'OK', status: 'ACCEPTED', estimatedReadyAt: 'x' })
    const r = parse(
      await call('online_order_respond', { venueId: 'v1', orderId: 'ord1', action: 'ACCEPT', estimatedMinutes: 20, confirm: true }),
    )
    expect(mockRequirePermission).toHaveBeenCalledWith('orders:update', 'v1')
    expect(mockAccept).toHaveBeenCalledWith({ venueId: 'v1', orderId: 'ord1', staffId: 's1', estimatedMinutes: 20, porPersona: true })
    expect(r).toMatchObject({ ok: true, status: 'ACCEPTED' })
    expect(mockAudit).toHaveBeenCalledWith(scope, expect.objectContaining({ action: 'ONLINE_ORDER_ACCEPTED_VIA_MCP', venueId: 'v1' }))
    // M-13: la entidad es el pedido en línea, así que su id es el del pedido en línea (no el de la cuenta).
    expect(mockAudit).toHaveBeenCalledWith(scope, expect.objectContaining({ entity: 'OnlineOrder', entityId: 'oo1' }))
  })

  it('fase 2: ACCEPT con el banco cobrando la tarjeta responde que se está confirmando el pago, sin error ni auditoría', async () => {
    mockAccept.mockResolvedValue({ outcome: 'CONFIRMING_PAYMENT' })
    const r = parse(await call('online_order_respond', { venueId: 'v1', orderId: 'ord1', action: 'ACCEPT', confirm: true }))
    expect(r).toEqual({ ok: false, error: 'Confirmando el pago con el banco; vuelve a consultar en unos segundos.' })
    expect(mockAudit).not.toHaveBeenCalled()
  })

  it('fase 2: ACCEPT que termina en cobro fallido (STALE + REJECTED en un pedido con tarjeta) lo dice honesto: se rechazó y se libera el dinero', async () => {
    mockGetInboxOrder.mockResolvedValue({ ...pending, paymentMode: 'CARD_ONLINE' })
    mockAccept.mockResolvedValue({ outcome: 'STALE', status: 'REJECTED' })
    prismaMock.onlineOrderCharge.findFirst.mockResolvedValue({ status: 'CAPTURE_FAILED' })
    const r = parse(await call('online_order_respond', { venueId: 'v1', orderId: 'ord1', action: 'ACCEPT', confirm: true }))
    expect(r).toEqual({
      ok: false,
      status: 'REJECTED',
      error:
        'No se pudo cobrar la tarjeta: el pedido se rechazó. Lo apartado en su tarjeta ya se liberó: a esa tarjeta no se le cobró nada.',
    })
    expect(mockAudit).not.toHaveBeenCalled()
  })

  it('fase 2: un STALE de un pedido al recoger conserva el mensaje de siempre', async () => {
    mockAccept.mockResolvedValue({ outcome: 'STALE', status: 'REJECTED' })
    const r = parse(await call('online_order_respond', { venueId: 'v1', orderId: 'ord1', action: 'ACCEPT', confirm: true }))
    expect(r.error).toMatch(/ya cambió de estado/)
  })

  it('fase 2: la vista previa de ACEPTAR un pedido con tarjeta dice que se cobra la tarjeta apartada, y la de RECHAZAR que se libera', async () => {
    mockGetInboxOrder.mockResolvedValue({ ...pending, paymentMode: 'CARD_ONLINE', card: { status: 'AUTHORIZED', amount: 186 } })
    const aceptar = parse(await call('online_order_respond', { venueId: 'v1', orderId: 'ord1', action: 'ACCEPT', estimatedMinutes: 20 }))
    expect(aceptar.preview.efecto).toContain('Se cobran $186.00 a la tarjeta que dejó apartada')
    const rechazar = parse(await call('online_order_respond', { venueId: 'v1', orderId: 'ord1', action: 'REJECT', reason: 'CLOSED' }))
    expect(rechazar.preview.efecto).toContain('Lo apartado en su tarjeta se libera: no se le cobra nada.')
    expect(mockAccept).not.toHaveBeenCalled()
  })

  it('D661: ACCEPT sobre un pedido pagado con tarjeta en «Nadie» responde OPEN_FROM_CAJA (se abre desde la caja): sin vista previa de cobro, sin ejecutar ni auditar', async () => {
    mockGetInboxOrder.mockResolvedValue({
      ...pending,
      requiresAcceptance: false,
      paymentMode: 'CARD_ONLINE',
      paymentStatus: 'PENDING',
      card: { status: 'AUTHORIZED', amount: 186 },
    })
    for (const confirm of [undefined, true]) {
      const r = parse(await call('online_order_respond', { venueId: 'v1', orderId: 'ord1', action: 'ACCEPT', confirm }))
      expect(r).toMatchObject({ ok: false, code: 'OPEN_FROM_CAJA' })
      expect(r.error).toMatch(/caja/)
      expect(r.error).not.toMatch(/se cobra antes de prepararlo/)
      expect(r).not.toHaveProperty('preview')
    }
    expect(mockAccept).not.toHaveBeenCalled()
    expect(mockAudit).not.toHaveBeenCalled()
  })

  it('CANCEL exige orders:cancel-unpaid, busca el pedido directo en el negocio y usa la cancelación del personal (R15)', async () => {
    mockGetInboxOrder.mockResolvedValue(enPreparacion)
    mockCancel.mockResolvedValue({ outcome: 'OK', status: 'CANCELLED_BY_STAFF' })
    const r = parse(await call('online_order_respond', { venueId: 'v1', orderId: 'ord1', action: 'CANCEL', confirm: true }))
    expect(mockRequirePermission).toHaveBeenCalledWith('orders:cancel-unpaid', 'v1')
    expect(mockRequirePermission).not.toHaveBeenCalledWith('orders:update', 'v1')
    expect(mockGetInboxOrder).toHaveBeenCalledWith({ venueId: 'v1', orderId: 'ord1' })
    expect(mockCancel).toHaveBeenCalledWith({ venueId: 'v1', orderId: 'ord1', staffId: 's1' })
    expect(r).toMatchObject({ ok: true, status: 'CANCELLED_BY_STAFF' })
  })

  it('D661 · C6: la vista previa de CANCELAR un apartado con tarjeta de «No, entran solos» dice que el dinero apartado se libera y no se le cobra; un folio de caja no lo dice', async () => {
    mockGetInboxOrder.mockResolvedValue({
      ...pending,
      requiresAcceptance: false,
      paymentMode: 'CARD_ONLINE',
      paymentStatus: 'PENDING',
      card: { status: 'AUTHORIZED', amount: 186 },
    })
    const r = parse(await call('online_order_respond', { venueId: 'v1', orderId: 'ord1', action: 'CANCEL' }))
    expect(r).toMatchObject({ ok: false, requiresConfirmation: true })
    expect(r.preview.efecto).toContain('Lo apartado en su tarjeta se libera: no se le cobra nada.')
    expect(mockCancel).not.toHaveBeenCalled()

    mockGetInboxOrder.mockResolvedValue({ ...pending, requiresAcceptance: false, paymentStatus: 'PENDING' })
    const folio = parse(await call('online_order_respond', { venueId: 'v1', orderId: 'ord1', action: 'CANCEL' }))
    expect(folio.preview.efecto).not.toMatch(/tarjeta/)
  })

  it('T16: ACCEPT sobre un folio sin pagar responde en texto que se cobra antes de prepararlo y no ejecuta', async () => {
    mockGetInboxOrder.mockResolvedValue({ ...pending, requiresAcceptance: false, paymentStatus: 'PENDING' })
    const r = parse(await call('online_order_respond', { venueId: 'v1', orderId: 'ord1', action: 'ACCEPT', confirm: true }))
    expect(r).toMatchObject({ ok: false, code: 'PAYMENT_REQUIRED', error: 'Este pedido se cobra antes de prepararlo' })
    expect(mockAccept).not.toHaveBeenCalled()
  })

  it('T16: si se pagó a medias entre la vista y el confirm, el servicio dice PAYMENT_REQUIRED y se responde igual', async () => {
    mockGetInboxOrder.mockResolvedValue({ ...pending, requiresAcceptance: false, paymentStatus: 'PAID' })
    mockAccept.mockResolvedValue({ outcome: 'PAYMENT_REQUIRED' })
    const r = parse(await call('online_order_respond', { venueId: 'v1', orderId: 'ord1', action: 'ACCEPT', confirm: true }))
    expect(r).toMatchObject({ ok: false, error: 'Este pedido se cobra antes de prepararlo' })
  })

  it('R46: REJECT sobre un folio responde STALE (se quita con CANCELAR), ni la vista previa ni la respuesta prometen «no se le cobró nada»', async () => {
    mockGetInboxOrder.mockResolvedValue({ ...pending, requiresAcceptance: false, paymentStatus: 'PENDING' })
    for (const confirm of [undefined, true]) {
      const r = parse(await call('online_order_respond', { venueId: 'v1', orderId: 'ord1', action: 'REJECT', reason: 'OTHER', confirm }))
      expect(r).toMatchObject({ ok: false, status: 'PENDING_ACCEPTANCE' })
      expect(r.requiresConfirmation).toBeUndefined()
      expect(r.error).toContain('CANCELAR')
      expect(JSON.stringify(r)).not.toMatch(/no se le cobr/i)
    }
    expect(mockReject).not.toHaveBeenCalled()
    expect(mockAudit).not.toHaveBeenCalled()
  })

  it('D661 (3B): REJECT sobre un apartado con tarjeta de «No, entran solos» no dice «se paga en caja»: se abre desde la caja y, si nadie lo abre a tiempo, se libera sin cobrar', async () => {
    mockGetInboxOrder.mockResolvedValue({
      ...pending,
      requiresAcceptance: false,
      paymentMode: 'CARD_ONLINE',
      paymentStatus: 'PENDING',
      card: { status: 'AUTHORIZED', amount: 186 },
    })
    for (const confirm of [undefined, true]) {
      const r = parse(await call('online_order_respond', { venueId: 'v1', orderId: 'ord1', action: 'REJECT', reason: 'OTHER', confirm }))
      expect(r).toMatchObject({ ok: false, status: 'PENDING_ACCEPTANCE' })
      expect(r.error).not.toMatch(/se paga en caja/)
      expect(r.error).toMatch(/se abre desde la caja/)
      expect(r.error).toMatch(/se libera sin cobrar/)
      expect(r.error).toMatch(/No se aplicó nada/)
      // Todavía no se cobra: nunca «ya está pagado» ni «devolución».
      expect(r.error).not.toMatch(/pagado|devoluci/i)
    }
    expect(mockReject).not.toHaveBeenCalled()
    expect(mockAudit).not.toHaveBeenCalled()
  })

  it('D661 (3B, ronda 1): REJECT sobre un pedido con tarjeta de «No, entran solos» ya COBRADO (en preparación o listo) dice que ya está pagado y que se devuelve con la devolución del pedido; nunca «se libera sin cobrar»', async () => {
    for (const status of ['ACCEPTED', 'READY']) {
      mockGetInboxOrder.mockResolvedValue({
        ...pending,
        status,
        requiresAcceptance: false,
        paymentMode: 'CARD_ONLINE',
        paymentStatus: 'PAID',
        card: { status: 'CAPTURED', amount: 186 },
      })
      for (const confirm of [undefined, true]) {
        const r = parse(await call('online_order_respond', { venueId: 'v1', orderId: 'ord1', action: 'REJECT', reason: 'OTHER', confirm }))
        expect(r).toMatchObject({ ok: false, status })
        expect(r.error).toMatch(/ya está pagado/)
        expect(r.error).toMatch(/devolución del pedido/)
        expect(r.error).toMatch(/No se aplicó nada\.$/)
        // La promesa falsa para un pedido ya cobrado.
        expect(r.error).not.toMatch(/se libera sin cobrar|si nadie lo abre|se paga en caja/)
      }
    }
    expect(mockReject).not.toHaveBeenCalled()
    expect(mockAudit).not.toHaveBeenCalled()
  })

  it('D661 (Task 5): REJECT sobre un pedido con tarjeta de «No, entran solos» que ya se está devolviendo dice que ya se está devolviendo (no «usa la devolución»)', async () => {
    for (const status of ['ACCEPTED', 'READY']) {
      mockGetInboxOrder.mockResolvedValue({
        ...pending,
        status,
        requiresAcceptance: false,
        paymentMode: 'CARD_ONLINE',
        paymentStatus: 'PAID',
        card: { status: 'CAPTURED', amount: 186 },
        refundRequestedAt: '2026-11-20T18:00:00.000Z',
        refundedAt: null,
      })
      for (const confirm of [undefined, true]) {
        const r = parse(await call('online_order_respond', { venueId: 'v1', orderId: 'ord1', action: 'REJECT', reason: 'OTHER', confirm }))
        expect(r).toMatchObject({ ok: false, status })
        expect(r.error).toMatch(/ya se está devolviendo/)
        expect(r.error).toMatch(/No se aplicó nada\.$/)
        expect(r.error).not.toMatch(/usa la devolución|se libera sin cobrar/)
      }
    }
    expect(mockReject).not.toHaveBeenCalled()
    expect(mockAudit).not.toHaveBeenCalled()
  })

  it('D661 (3B, ronda 1): REJECT sobre un pedido con tarjeta de «No, entran solos» ya CERRADO (vencido o entregado) contesta lo de siempre para un pedido que ya no está por aceptar; no promete nada', async () => {
    for (const [status, paymentStatus] of [
      ['EXPIRED', 'PENDING'], // nadie lo abrió: se liberó sin cobrar
      ['COMPLETED', 'PAID'], // cobrado y entregado (o cerrado por el día)
    ]) {
      mockGetInboxOrder.mockResolvedValue({
        ...pending,
        status,
        requiresAcceptance: false,
        paymentMode: 'CARD_ONLINE',
        paymentStatus,
        card: { status: status === 'EXPIRED' ? 'RELEASED' : 'CAPTURED', amount: 186 },
      })
      const r = parse(
        await call('online_order_respond', { venueId: 'v1', orderId: 'ord1', action: 'REJECT', reason: 'OTHER', confirm: true }),
      )
      expect({ status, r }).toEqual({ status, r: { ok: false, status, error: 'Ese pedido ya no está por aceptar; no se aplicó nada.' } })
    }
    expect(mockReject).not.toHaveBeenCalled()
    expect(mockAudit).not.toHaveBeenCalled()
  })

  it('T16: CANCEL sobre un folio por pagar se permite; sobre un pedido de «Mi equipo» por aceptar sigue rechazado', async () => {
    mockGetInboxOrder.mockResolvedValue({ ...pending, requiresAcceptance: false, paymentStatus: 'PENDING' })
    mockCancel.mockResolvedValue({ outcome: 'OK', status: 'CANCELLED_BY_STAFF' })
    const ok = parse(await call('online_order_respond', { venueId: 'v1', orderId: 'ord1', action: 'CANCEL', confirm: true }))
    expect(mockCancel).toHaveBeenCalledTimes(1)
    expect(ok).toMatchObject({ ok: true })
    mockGetInboxOrder.mockResolvedValue({ ...pending, requiresAcceptance: true })
    const no = parse(await call('online_order_respond', { venueId: 'v1', orderId: 'ord1', action: 'CANCEL', confirm: true }))
    expect(no.ok).toBe(false)
    expect(mockCancel).toHaveBeenCalledTimes(1)
  })

  it('READY usa su servicio; DELIVERED sin cobro responde PAYMENT_REQUIRED sin error', async () => {
    mockGetInboxOrder.mockResolvedValue(enPreparacion)
    mockReady.mockResolvedValue({ outcome: 'OK', status: 'READY' })
    expect(parse(await call('online_order_respond', { venueId: 'v1', orderId: 'ord1', action: 'READY', confirm: true }))).toMatchObject({
      ok: true,
      status: 'READY',
    })
    mockDelivered.mockResolvedValue({ outcome: 'PAYMENT_REQUIRED' })
    const r = parse(await call('online_order_respond', { venueId: 'v1', orderId: 'ord1', action: 'DELIVERED', confirm: true }))
    // Éste sí se paga en caja: el texto de «Ya se entregó» es otro.
    expect(r).toEqual({ ok: false, code: 'PAYMENT_REQUIRED', error: 'Cobra el pedido antes de marcarlo entregado.' })
    expect(mockAudit).toHaveBeenCalledTimes(1) // sólo la de READY
  })

  it('A8: atiende un pedido por su id aunque no quepa en la primera página de la bandeja: lo busca DIRECTO en el negocio', async () => {
    mockListInbox.mockResolvedValue({ serverTime: 'x', counts: { pending: 0, active: 150, done: 0 }, orders: [], truncated: true })
    mockGetInboxOrder.mockResolvedValue({ ...enPreparacion, status: 'READY' })
    mockReady.mockResolvedValue({ outcome: 'STALE', status: 'READY' })
    mockDelivered.mockResolvedValue({ outcome: 'OK', status: 'COMPLETED' })
    const r = parse(await call('online_order_respond', { venueId: 'v1', orderId: 'ord1', action: 'DELIVERED', confirm: true }))
    expect(mockListInbox).not.toHaveBeenCalled()
    expect(mockGetInboxOrder).toHaveBeenCalledWith({ venueId: 'v1', orderId: 'ord1' })
    expect(mockDelivered).toHaveBeenCalledWith({ venueId: 'v1', orderId: 'ord1', staffId: 's1' })
    expect(r).toMatchObject({ ok: true, status: 'COMPLETED' })
    expect(mockAudit).toHaveBeenCalledWith(scope, expect.objectContaining({ action: 'ONLINE_ORDER_COLLECTED_VIA_MCP', entityId: 'oo1' }))
  })

  it('A8: un pedido que no existe en el negocio, o que ya no está en el estado de la acción, no ejecuta nada', async () => {
    mockGetInboxOrder.mockResolvedValue(null)
    expect(parse(await call('online_order_respond', { venueId: 'v1', orderId: 'otro', action: 'ACCEPT', confirm: true }))).toMatchObject({
      ok: false,
      error: 'Ese pedido no existe en este negocio.',
    })
    mockGetInboxOrder.mockResolvedValue(enPreparacion)
    expect(parse(await call('online_order_respond', { venueId: 'v1', orderId: 'ord1', action: 'ACCEPT', confirm: true }))).toMatchObject({
      ok: false,
      status: 'ACCEPTED',
    })
    mockGetInboxOrder.mockResolvedValue(pending)
    expect(parse(await call('online_order_respond', { venueId: 'v1', orderId: 'ord1', action: 'READY', confirm: true }))).toMatchObject({
      ok: false,
      status: 'PENDING_ACCEPTANCE',
    })
    expect(mockAccept).not.toHaveBeenCalled()
    expect(mockReady).not.toHaveBeenCalled()
    expect(mockAudit).not.toHaveBeenCalled()
  })

  it('A12: ENTREGADO sobre un pedido que ya estaba entregado es éxito sin ejecutar ni auditar (también sin confirm)', async () => {
    mockGetInboxOrder.mockResolvedValue({ ...pending, status: 'COMPLETED' })
    for (const confirm of [undefined, true]) {
      const r = parse(await call('online_order_respond', { venueId: 'v1', orderId: 'ord1', action: 'DELIVERED', confirm }))
      expect(r).toMatchObject({ ok: true, status: 'COMPLETED', sinCambios: true })
    }
    expect(mockDelivered).not.toHaveBeenCalled()
    expect(mockAudit).not.toHaveBeenCalled()
  })

  it('MCP: «Entregado» sobre un «No lo recogió» devuelve su estado, no éxito', async () => {
    const CORTE = '2026-11-07T10:00:05.000Z'
    const nadie = { ...pending, paymentMode: 'CARD_ONLINE', requiresAcceptance: false, refundRequestedAt: null, refundedAt: null }
    // Ya cerrado por el corte: se dice antes de la vista previa y no se ejecuta ni se audita nada (con o sin confirm).
    mockGetInboxOrder.mockResolvedValue({ ...nadie, status: 'COMPLETED', notPickedUpAt: CORTE })
    for (const confirm of [undefined, true]) {
      const r = parse(await call('online_order_respond', { venueId: 'v1', orderId: 'ord1', action: 'DELIVERED', confirm }))
      expect(r).toEqual({ ok: false, status: 'COMPLETED', notPickedUpAt: CORTE, error: expect.stringContaining('«No lo recogió»') })
    }
    // hz:be9ff982:D1: el que llegó y nadie marcó «Entregado» lo dice, con la hora en que llegó.
    const LLEGO = '2026-11-06T18:00:00.000Z'
    mockGetInboxOrder.mockResolvedValue({ ...nadie, status: 'COMPLETED', notPickedUpAt: CORTE, arrivedAt: LLEGO })
    expect(parse(await call('online_order_respond', { venueId: 'v1', orderId: 'ord1', action: 'DELIVERED', confirm: true }))).toEqual({
      ok: false,
      status: 'COMPLETED',
      notPickedUpAt: CORTE,
      arrivedAt: LLEGO,
      error: expect.stringContaining('«Llegó · nadie marcó Entregado»'),
    })
    // «Devuelto» (COMPLETED + refundedAt) y «Devolviendo…» (la reserva viva sobre uno listo) tampoco son éxito.
    mockGetInboxOrder.mockResolvedValue({ ...nadie, status: 'COMPLETED', notPickedUpAt: null, refundedAt: CORTE })
    expect(parse(await call('online_order_respond', { venueId: 'v1', orderId: 'ord1', action: 'DELIVERED', confirm: true }))).toEqual({
      ok: false,
      status: 'COMPLETED',
      refundedAt: CORTE,
      error: expect.stringMatching(/devolvió/),
    })
    mockGetInboxOrder.mockResolvedValue({ ...nadie, status: 'READY', notPickedUpAt: null, refundRequestedAt: CORTE })
    expect(parse(await call('online_order_respond', { venueId: 'v1', orderId: 'ord1', action: 'DELIVERED', confirm: true }))).toEqual({
      ok: false,
      status: 'READY',
      refundRequestedAt: CORTE,
      error: expect.stringMatching(/devolviendo/),
    })
    expect(mockDelivered).not.toHaveBeenCalled()

    // El corte ganó entre la vista previa y la confirmación: el servicio contesta su estado real y tampoco es éxito.
    mockGetInboxOrder.mockResolvedValue({ ...nadie, status: 'READY', notPickedUpAt: null })
    mockDelivered.mockResolvedValue({ outcome: 'STALE', status: 'COMPLETED', notPickedUpAt: CORTE })
    expect(parse(await call('online_order_respond', { venueId: 'v1', orderId: 'ord1', action: 'DELIVERED', confirm: true }))).toEqual({
      ok: false,
      status: 'COMPLETED',
      notPickedUpAt: CORTE,
      error: expect.stringContaining('«No lo recogió»'),
    })
    expect(mockAudit).not.toHaveBeenCalled()
  })

  it('D661 (Task 5): «Listo» sobre un pedido que se está devolviendo o ya se devolvió devuelve su estado, no éxito', async () => {
    const HORA = '2026-11-20T18:00:00.000Z'
    const nadie = { ...pending, paymentMode: 'CARD_ONLINE', requiresAcceptance: false, notPickedUpAt: null, refundedAt: null }
    mockGetInboxOrder.mockResolvedValue({ ...nadie, status: 'ACCEPTED', refundRequestedAt: HORA })
    for (const confirm of [undefined, true]) {
      expect(parse(await call('online_order_respond', { venueId: 'v1', orderId: 'ord1', action: 'READY', confirm }))).toEqual({
        ok: false,
        status: 'ACCEPTED',
        refundRequestedAt: HORA,
        error: expect.stringMatching(/se está devolviendo: no se marca listo/),
      })
    }
    expect(mockReady).not.toHaveBeenCalled()
    // La reserva ganó entre la vista previa y la confirmación: el servicio contesta su estado real.
    mockGetInboxOrder.mockResolvedValue({ ...nadie, status: 'ACCEPTED', refundRequestedAt: null })
    mockReady.mockResolvedValue({ outcome: 'STALE', status: 'ACCEPTED', refundRequestedAt: HORA })
    expect(parse(await call('online_order_respond', { venueId: 'v1', orderId: 'ord1', action: 'READY', confirm: true }))).toEqual({
      ok: false,
      status: 'ACCEPTED',
      refundRequestedAt: HORA,
      error: expect.stringMatching(/se está devolviendo: no se marca listo/),
    })
    expect(mockAudit).not.toHaveBeenCalled()
  })

  it('A12: si se entregó solo entre la vista previa y la confirmación, el servicio dice `unchanged`: éxito sin auditar otra vez', async () => {
    mockGetInboxOrder.mockResolvedValue({ ...enPreparacion, status: 'READY' })
    mockDelivered.mockResolvedValue({ outcome: 'OK', status: 'COMPLETED', unchanged: true })
    const r = parse(await call('online_order_respond', { venueId: 'v1', orderId: 'ord1', action: 'DELIVERED', confirm: true }))
    expect(r).toMatchObject({ ok: true, status: 'COMPLETED', sinCambios: true })
    expect(mockAudit).not.toHaveBeenCalled()
  })

  it('rechazar exige motivo', async () => {
    const r = parse(await call('online_order_respond', { venueId: 'v1', orderId: 'ord1', action: 'REJECT', confirm: true }))
    expect(r).toMatchObject({ ok: false })
    expect(mockReject).not.toHaveBeenCalled()
  })

  it('un pedido que ya cambió devuelve el estado vigente, sin error', async () => {
    mockAccept.mockResolvedValue({ outcome: 'STALE', status: 'EXPIRED' })
    const r = parse(await call('online_order_respond', { venueId: 'v1', orderId: 'ord1', action: 'ACCEPT', confirm: true }))
    expect(r).toMatchObject({ ok: false, status: 'EXPIRED' })
  })
})

/**
 * Shake al salir (hz:a5bfc2b4:D1): el pedido ya pagado que espera la salida de su clase. El negocio está en Tijuana a propósito: su clase
 * termina a las 07:00 de allá, no de la Ciudad de México.
 */
describe('un pedido ya pagado que espera la salida de su clase', () => {
  const SALIDA = { hora: '2026-12-23T15:00:00.000Z', clase: 'Yoga', sale: '2026-12-23T14:45:00.000Z' }
  const espera = {
    ...pending,
    status: 'ACCEPTED',
    requiresAcceptance: false,
    paymentStatus: 'PAID',
    paymentMode: 'PAY_AT_PICKUP',
    esDeSalida: true,
    salida: SALIDA,
    note: null,
  }
  const responde = async (action: string, confirm?: boolean) =>
    parse(await call('online_order_respond', { venueId: 'v1', orderId: 'ord1', action, confirm }))
  const nadaPaso = () => {
    for (const m of [mockAccept, mockReady, mockDelivered, mockPrepararYa, mockAudit]) expect(m).not.toHaveBeenCalled()
  }
  const fijarReloj = (ahora: string) =>
    jest.useFakeTimers({ now: new Date(ahora), doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'setInterval', 'queueMicrotask'] })
  afterEach(() => jest.useRealTimers())
  beforeEach(() => {
    fijarReloj('2026-12-23T13:00:00Z') // las 05:00 de ese mismo día
    prismaMock.venue.findUnique.mockResolvedValue({ timezone: 'America/Tijuana' } as any)
    mockGetInboxOrder.mockResolvedValue(espera)
  })

  it('to_deliver los trae con su hora y cuántos son, y la descripción dice que todavía no se entregan', async () => {
    mockListFolios.mockResolvedValue({
      counts: { toPay: 0, toDeliver: 2, enEspera: 1 },
      toPay: [],
      toDeliver: [{ ...enPreparacion, orderId: 'ord2' }, espera],
      nextCursors: { toPay: null, toDeliver: null },
    })
    const r = parse(await call('online_orders_list', { venueId: 'v1', status: 'to_deliver' }))
    expect(r.counts).toEqual({ toPay: 0, toDeliver: 2, enEspera: 1 })
    expect(r.toDeliver[0]).not.toHaveProperty('salida')
    expect(r.toDeliver[1]).toMatchObject({ status: 'ACCEPTED', esDeSalida: true, salida: SALIDA })
    expect(JSON.stringify(r)).not.toContain('AWAITING_ARRIVAL')
    expect(descriptions.get('online_orders_list')).toMatch(/to_deliver.*«salida» todavía espera.*salida\.sale.*counts\.enEspera/)
  })

  it.each(['READY', 'DELIVERED'])(
    '🔴 %s: «Todavía no se prepara: sale sola a las 06:45», sin vista previa y sin cambiar nada',
    async action => {
      for (const confirm of [undefined, true]) {
        expect(await responde(action, confirm)).toEqual({
          ok: false,
          status: 'ACCEPTED',
          salida: SALIDA,
          error: 'Todavía no se prepara: sale sola a las 06:45. No se aplicó nada.',
        })
      }
      nadaPaso()
    },
  )

  // Se paga hasta 48 h antes: sin el día, «a las 06:45» se lee como hoy. El día es el del negocio, no el del servidor.
  it.each([
    ['2026-12-23T08:00:00Z', '00:00 de ese día', 'a las 06:45', 'a las 07:00'],
    ['2026-12-23T07:59:00Z', '23:59 del día anterior', 'mañana a las 06:45', 'mañana a las 07:00'],
    ['2026-12-22T07:59:00Z', '23:59 de dos días antes', 'el 23 dic a las 06:45', 'el 23 dic a las 07:00'],
  ])('🔴 dice de qué día es la hora cuando no es hoy (%s, %s allá): %s', async (ahora, _alla, sale, termina) => {
    fijarReloj(ahora)
    for (const action of ['READY', 'DELIVERED']) {
      expect((await responde(action)).error).toBe(`Todavía no se prepara: sale sola ${sale}. No se aplicó nada.`)
    }
    expect((await responde('PREPARE_NOW')).preview.efecto).toContain(
      `su clase termina ${termina}, pero se manda a preparar en este momento, no ${sale}, y se le avisa.`,
    )
    mockGetInboxOrder.mockResolvedValue({ ...espera, status: 'PENDING_ACCEPTANCE' })
    expect((await responde('ACCEPT')).preview.efecto).toContain(
      `ya está pagado y todavía no es su hora, así que espera y sale solo a prepararse ${sale}.`,
    )
    mockAccept.mockResolvedValue({ outcome: 'OK', status: 'ACCEPTED', sale: SALIDA.sale })
    expect((await responde('ACCEPT', true)).mensaje).toBe(`Queda esperando: sale solo ${sale}.`)
  })

  it('devuelta completa mientras espera: «Listo» y «Entregado» dicen que se devolvió, no a qué hora sale', async () => {
    const salida = { hora: SALIDA.hora, clase: SALIDA.clase }
    mockGetInboxOrder.mockResolvedValue({ ...espera, salida, refundedAt: '2026-12-23T13:00:00.000Z' })
    for (const action of ['READY', 'DELIVERED']) {
      expect(await responde(action, true)).toMatchObject({ ok: false, error: expect.stringMatching(/devolvió/) })
    }
    nadaPaso()
  })

  it('ya soltado se marca «Listo» y se entrega como cualquiera', async () => {
    mockGetInboxOrder.mockResolvedValue({ ...espera, salida: undefined })
    mockReady.mockResolvedValue({ outcome: 'OK', status: 'READY' })
    expect(await responde('READY', true)).toMatchObject({ ok: true, status: 'READY' })
  })

  describe('PREPARE_NOW («Preparar ya»)', () => {
    it('la vista previa dice a qué hora termina su clase y que se manda a preparar en este momento; pide el permiso de aceptar y no ejecuta', async () => {
      const r = await responde('PREPARE_NOW')
      expect(mockRequirePermission).toHaveBeenCalledWith('orders:update', 'v1')
      expect(r).toMatchObject({ ok: false, requiresConfirmation: true, preview: { accion: 'PREPARAR YA', pedido: 'WABCD', nota: null } })
      expect(r.preview.efecto).toContain(
        'su clase termina a las 07:00, pero se manda a preparar en este momento, no a las 06:45, y se le avisa.',
      )
      expect(r.preview).not.toHaveProperty('minutos')
      nadaPaso()
    })

    it('la vista previa enseña su nota: ahí viene lo que hay que revisar antes de prepararlo', async () => {
      const note = 'Clase cancelada: confirma antes de preparar · Sin nuez'
      mockGetInboxOrder.mockResolvedValue({ ...espera, note })
      expect((await responde('PREPARE_NOW')).preview.nota).toBe(note)
    })

    it('confirmada, lo manda a preparar y queda en la bitácora', async () => {
      mockPrepararYa.mockResolvedValue({ outcome: 'OK', status: 'ACCEPTED', estimatedReadyAt: '2026-12-23T13:30:00.000Z' })
      expect(await responde('PREPARE_NOW', true)).toEqual({
        ok: true,
        status: 'ACCEPTED',
        estimatedReadyAt: '2026-12-23T13:30:00.000Z',
        mensaje: 'Ya se prepara el pedido WABCD de María G. y se le avisa.',
      })
      expect(mockPrepararYa).toHaveBeenCalledWith({ venueId: 'v1', orderId: 'ord1', staffId: 's1' })
      expect(mockAudit).toHaveBeenCalledWith(
        scope,
        expect.objectContaining({
          // La misma acción de aceptar, como en la caja: `yaMismo` dice que alguien no esperó la hora.
          action: 'ONLINE_ORDER_ACCEPTED_VIA_MCP',
          entityId: 'oo1',
          venueId: 'v1',
          data: { pedido: 'WABCD', reason: null, estimatedMinutes: null, yaMismo: true },
        }),
      )
    })

    it.each([
      ['uno normal en preparación', enPreparacion],
      ['uno de salida que ya se soltó', { ...espera, salida: undefined }],
      ['uno por pagar', { ...pending, requiresAcceptance: false, paymentStatus: 'PENDING', salida: { hora: SALIDA.hora, clase: 'Yoga' } }],
      ['uno ya entregado', { ...pending, status: 'COMPLETED' }],
    ])('🔴 sobre %s contesta su estado sin cambiar nada', async (_caso, order) => {
      mockGetInboxOrder.mockResolvedValue(order)
      for (const confirm of [undefined, true]) {
        const r = await responde('PREPARE_NOW', confirm)
        expect(r).toEqual({ ok: false, status: order.status, error: 'Ese pedido no está esperando su hora. No se aplicó nada.' })
      }
      nadaPaso()
    })

    it('devuelto completo mientras espera: lo dice y no lo prepara', async () => {
      const refundedAt = '2026-12-23T13:00:00.000Z'
      mockGetInboxOrder.mockResolvedValue({ ...espera, salida: { hora: SALIDA.hora, clase: 'Yoga' }, refundedAt })
      expect(await responde('PREPARE_NOW', true)).toEqual({
        ok: false,
        status: 'ACCEPTED',
        refundedAt,
        error: 'Ese pedido no está esperando su hora. No se aplicó nada.',
      })
      nadaPaso()
    })

    it('se devolvió o cambió entre la vista previa y la confirmación: dice lo que quedó, nunca que se está preparando', async () => {
      const refundedAt = '2026-12-23T13:00:00.000Z'
      mockPrepararYa.mockResolvedValueOnce({ outcome: 'OK', status: 'COMPLETED', refundedAt })
      expect(await responde('PREPARE_NOW', true)).toEqual({
        ok: true,
        status: 'COMPLETED',
        estimatedReadyAt: null,
        refundedAt,
        mensaje: 'Ese pedido ya se había devuelto: quedó como «Devuelto» y no se prepara.',
      })
      expect(mockAudit.mock.calls[0][1].data).toEqual({ pedido: 'WABCD', reason: null, estimatedMinutes: null, yaMismo: true, refundedAt })
      mockPrepararYa.mockResolvedValueOnce({ outcome: 'STALE', status: 'ACCEPTED' })
      expect(await responde('PREPARE_NOW', true)).toMatchObject({
        ok: false,
        status: 'ACCEPTED',
        error: expect.stringMatching(/ya cambió/),
      })
      mockPrepararYa.mockResolvedValueOnce({ outcome: 'PAYMENT_REQUIRED' })
      expect(await responde('PREPARE_NOW', true)).toMatchObject({ ok: false, error: 'Este pedido se cobra antes de prepararlo' })
    })

    it('el esquema la admite, y la descripción la explica', () => {
      expect(z.object(shapes.get('online_order_respond')!).parse({ venueId: 'v1', orderId: 'o', action: 'PREPARE_NOW' }).action).toBe(
        'PREPARE_NOW',
      )
      expect(descriptions.get('online_order_respond')).toMatch(/PREPARE_NOW.*clase/)
    })
  })

  describe('aceptar uno ya pagado al que todavía no le toca', () => {
    const sinAceptar = { ...espera, status: 'PENDING_ACCEPTANCE' }

    it('🔴 la vista previa no promete minutos: dice a qué hora sale solo', async () => {
      mockGetInboxOrder.mockResolvedValue(sinAceptar)
      const { preview } = await responde('ACCEPT')
      expect(preview).not.toHaveProperty('minutos')
      expect(preview.efecto).toContain('ya está pagado y todavía no es su hora, así que espera y sale solo a prepararse a las 06:45.')
      nadaPaso()
    })

    it('🔴 y la respuesta tampoco', async () => {
      mockGetInboxOrder.mockResolvedValue(sinAceptar)
      mockAccept.mockResolvedValue({ outcome: 'OK', status: 'ACCEPTED', sale: SALIDA.sale })
      expect(await responde('ACCEPT', true)).toEqual({
        ok: true,
        status: 'ACCEPTED',
        estimatedReadyAt: null,
        sale: SALIDA.sale,
        mensaje: 'Queda esperando: sale solo a las 06:45.',
      })
      expect(mockAudit).toHaveBeenCalledWith(
        scope,
        expect.objectContaining({
          action: 'ONLINE_ORDER_ACCEPTED_VIA_MCP',
          data: { pedido: 'WABCD', reason: null, estimatedMinutes: null },
        }),
      )
    })

    it('🔴 uno que ya se devolvió completo: la vista previa no promete prepararlo, y la bitácora dice que se cerró devuelto', async () => {
      const refundedAt = '2026-12-23T12:50:00.000Z'
      mockGetInboxOrder.mockResolvedValue({ ...sinAceptar, salida: { hora: SALIDA.hora, clase: 'Yoga' }, refundedAt })
      const { preview } = await responde('ACCEPT')
      expect(preview.efecto).toContain('ya se devolvió completo, así que queda como «Devuelto» y no se prepara.')
      expect(preview).not.toHaveProperty('minutos')
      nadaPaso()

      mockAccept.mockResolvedValue({ outcome: 'OK', status: 'COMPLETED', refundedAt })
      expect(await responde('ACCEPT', true)).toMatchObject({ ok: true, status: 'COMPLETED', refundedAt })
      expect(mockAudit).toHaveBeenCalledWith(
        scope,
        expect.objectContaining({
          action: 'ONLINE_ORDER_ACCEPTED_VIA_MCP',
          data: { pedido: 'WABCD', reason: null, estimatedMinutes: null, refundedAt },
        }),
      )
    })

    it('uno al que ya le toca se acepta como siempre, con sus minutos y sin leer la zona del negocio', async () => {
      mockGetInboxOrder.mockResolvedValue({ ...sinAceptar, salida: { hora: SALIDA.hora, clase: 'Yoga' } })
      expect((await responde('ACCEPT')).preview).toMatchObject({ minutos: 15, efecto: expect.stringContaining('15 minutos') })
      expect(prismaMock.venue.findUnique).not.toHaveBeenCalled()
    })
  })

  describe('online_ordering_settings', () => {
    const AVISO = /todavía no.*actualiza la terminal o el POS y ábrelo una vez con alguien que pueda cobrar\.$/
    const suClase = (fila: { id: string } | null) => prismaMock.product.findFirst.mockResolvedValue(fila as never)
    beforeEach(() => suClase({ id: 'clase' }))
    const ajustes = async (config: Record<string, unknown> = {}) => {
      mockGetSettings.mockResolvedValue({ ...AJUSTES, requiresAcceptance: false, prepareOnArrival: true, bebidasPorSalida: 6, ...config })
      return parse(await call('online_ordering_settings', { venueId: 'v1' }))
    }

    it('sin una caja que los muestre, dice en palabras por qué las clientas todavía no lo ven; con una, sólo el dato', async () => {
      mockMuestraSalidas.mockResolvedValue(false)
      const sin = await ajustes()
      expect(sin.salidas).toEqual({ cajaCapaz: false, hayClases: true, aviso: expect.stringMatching(AVISO) })
      expect(sin.ajustes).not.toHaveProperty('salidas')
      mockMuestraSalidas.mockResolvedValue(true)
      expect((await ajustes()).salidas).toEqual({ cajaCapaz: true, hayClases: true })
      expect(descriptions.get('online_ordering_settings')).toMatch(/salidas\.cajaCapaz/)
    })

    it('un negocio sin clases lo dice y no lleva el aviso: no hay salida para la que pedir', async () => {
      suClase(null)
      mockMuestraSalidas.mockResolvedValue(false)
      expect((await ajustes()).salidas).toEqual({ cajaCapaz: false, hayClases: false })
      expect(descriptions.get('online_ordering_settings')).toMatch(/salidas\.hayClases/)
    })

    it.each([
      ['con «pedir con la caja apagada» sin prender', { prepareOnArrival: false }],
      ['si alguien acepta los pedidos', { requiresAcceptance: true }],
    ])('%s no culpa a la caja: la tienda no lo ofrece por otra razón', async (_caso, config) => {
      mockMuestraSalidas.mockResolvedValue(false)
      expect((await ajustes(config)).salidas).toEqual({ cajaCapaz: false, hayClases: true })
    })
  })
})

describe('online_ordering_settings', () => {
  it('sólo lee, con orders:read', async () => {
    const r = parse(await call('online_ordering_settings', { venueId: 'v1' }))
    expect(mockRequirePermission).toHaveBeenCalledWith('orders:read', 'v1')
    expect(r).toMatchObject({ ok: true, ajustes: expect.objectContaining({ enabled: true, minOrderAmount: 50 }) })
    expect(mockUpdateSettings).not.toHaveBeenCalled()
  })

  it('fase 2: `card` sale explícito (enabled + merchantStatus) y NO se cuela dentro de `ajustes`', async () => {
    mockGetSettings.mockResolvedValue({ ...AJUSTES, acceptsCardOnline: true })
    const r = parse(await call('online_ordering_settings', { venueId: 'v1' }))
    expect(r.card).toEqual({ enabled: true, merchantStatus: 'NOT_CONNECTED' })
    expect(r.ajustes).not.toHaveProperty('card')
    expect(r.ajustes).toMatchObject({ acceptsCardOnline: true })
  })

  it('ronda 1 (MCP en sync con el panel): trae el estado de la tienda y qué falta para encenderla, leyendo los ajustes UNA vez', async () => {
    const r = parse(await call('online_ordering_settings', { venueId: 'v1' }))
    expect(r.store).toEqual({ status: 'OFFLINE', reason: 'NO_DEVICE', pausedUntil: null, manualPause: false, autoPausedAt: null })
    expect(r.requirements).toEqual({ address: true, phone: false, privacyNotice: true })
    expect(mockGetSettings).toHaveBeenCalledTimes(1)
    expect(mockAccepting).toHaveBeenCalledWith('v1', expect.any(Date), AJUSTES)
    expect(mockRequirements).toHaveBeenCalledWith('v1')
  })

  it('D661 · D2: cardNadie dice si la tarjeta de «No, entran solos» se ofrece ahora; prendida y sin caja que avise, lo dice en español y sin nombres internos', async () => {
    const nadie = { ...AJUSTES, requiresAcceptance: false, cardOnlineNadie: true, acceptsCardOnline: false }
    mockGetSettings.mockResolvedValue(nadie)
    prismaMock.ecommerceMerchant.findMany.mockResolvedValue([
      { id: 'em1', chargesEnabled: true, providerCredentials: { connectAccountId: 'acct_1' }, provider: { code: 'STRIPE_CONNECT' } },
    ] as any)
    // Ninguna caja recibió una respuesta rápida en los últimos 90 s.
    prismaMock.onlineOrderingSettings.findUnique.mockResolvedValue({
      lastCardAlertPollAt: new Date(Date.now() - 60 * 60_000),
      cardAlertFastPollAt: null,
    } as any)
    const sinCaja = parse(await call('online_ordering_settings', { venueId: 'v1' }))
    expect(sinCaja.cardNadie).toMatchObject({ enabled: true, fastAlertAt: null, offeredNow: false })
    expect(sinCaja.cardNadie.aviso).toMatch(/ninguna caja está avisando/)
    expect(sinCaja.ajustes).not.toHaveProperty('cardNadie')

    // Con una caja avisando a tiempo: se ofrece, sin aviso.
    prismaMock.onlineOrderingSettings.findUnique.mockResolvedValue({
      lastCardAlertPollAt: new Date(Date.now() - 10_000),
      cardAlertFastPollAt: new Date(Date.now() - 10_000),
    } as any)
    const conCaja = parse(await call('online_ordering_settings', { venueId: 'v1' }))
    expect(conCaja.cardNadie).toMatchObject({ enabled: true, offeredNow: true })
    expect(conCaja.cardNadie).not.toHaveProperty('aviso')
    expect(descriptions.get('online_ordering_settings')).toMatch(/cardNadie/)
  })

  it('D661 · M2: con una caja avisando a tiempo, el aviso dice la causa de verdad: el modo en que alguien acepta, o Stripe que todavía no cobra; nunca culpa a la caja', async () => {
    const stripeListo = [
      { id: 'em1', chargesEnabled: true, providerCredentials: { connectAccountId: 'acct_1' }, provider: { code: 'STRIPE_CONNECT' } },
    ]
    // Una caja recibió una respuesta rápida hace 10 s.
    prismaMock.onlineOrderingSettings.findUnique.mockResolvedValue({
      lastCardAlertPollAt: new Date(Date.now() - 10_000),
      cardAlertFastPollAt: new Date(Date.now() - 10_000),
    } as any)

    // Prendida, pero la tienda está en el modo en que alguien acepta los pedidos: ahí esta tarjeta no aplica.
    mockGetSettings.mockResolvedValue({ ...AJUSTES, requiresAcceptance: true, cardOnlineNadie: true, acceptsCardOnline: false })
    prismaMock.ecommerceMerchant.findMany.mockResolvedValue(stripeListo as any)
    const miEquipo = parse(await call('online_ordering_settings', { venueId: 'v1' }))
    expect(miEquipo.cardNadie).toMatchObject({ enabled: true, offeredNow: false })
    expect(miEquipo.cardNadie.aviso).toMatch(/alguien acepta los pedidos/)
    expect(miEquipo.cardNadie.aviso).not.toMatch(/caja/)

    // «No, entran solos» sin una cuenta de Stripe que pueda cobrar: la causa es Stripe.
    mockGetSettings.mockResolvedValue({ ...AJUSTES, requiresAcceptance: false, cardOnlineNadie: true, acceptsCardOnline: false })
    prismaMock.ecommerceMerchant.findMany.mockResolvedValue([])
    const sinStripe = parse(await call('online_ordering_settings', { venueId: 'v1' }))
    expect(sinStripe.cardNadie).toMatchObject({ enabled: true, offeredNow: false })
    expect(sinStripe.cardNadie.aviso).toMatch(/Stripe/)
    expect(sinStripe.cardNadie.aviso).not.toMatch(/caja/)

    // Con Stripe listo y sin caja avisando a tiempo: ahí sí, la caja (el aviso de siempre).
    prismaMock.ecommerceMerchant.findMany.mockResolvedValue(stripeListo as any)
    prismaMock.onlineOrderingSettings.findUnique.mockResolvedValue({
      lastCardAlertPollAt: new Date(Date.now() - 60 * 60_000),
      cardAlertFastPollAt: null,
    } as any)
    const sinCaja = parse(await call('online_ordering_settings', { venueId: 'v1' }))
    expect(sinCaja.cardNadie.aviso).toMatch(/ninguna caja está avisando/)
  })
})

describe('online_ordering_configure', () => {
  it('usa el MISMO esquema de la API (incluido el horario): «de → a», confirmación y online-orders:manage (R19)', async () => {
    expect(shapes.get('online_ordering_configure')!.changes.unwrap()).toBe(settingsPatchBody)

    const preview = parse(await call('online_ordering_configure', { venueId: 'v1', changes: { minOrderAmount: 80, hours: HORARIO } }))
    expect(preview).toMatchObject({ ok: false, requiresConfirmation: true })
    expect(preview.preview.cambios).toEqual([
      { campo: 'minOrderAmount', de: 50, a: 80 },
      { campo: 'hours', de: null, a: HORARIO },
    ])
    expect(mockUpdateSettings).not.toHaveBeenCalled()

    mockUpdateSettings.mockResolvedValue({ ...AJUSTES, minOrderAmount: 80, hours: HORARIO })
    const done = parse(
      await call('online_ordering_configure', { venueId: 'v1', changes: { minOrderAmount: 80, hours: HORARIO }, confirm: true }),
    )
    expect(mockRequirePermission).toHaveBeenCalledWith('online-orders:manage', 'v1')
    expect(mockUpdateSettings).toHaveBeenCalledWith('v1', { minOrderAmount: 80, hours: HORARIO }, 's1')
    expect(done).toMatchObject({ ok: true })
    expect(mockAudit).toHaveBeenCalledWith(scope, expect.objectContaining({ action: 'ONLINE_ORDERING_CONFIGURED_VIA_MCP' }))
  })

  it('S1 (ronda final): al aplicar, responde también el estado de la tienda y qué falta para encenderla (el armador del panel)', async () => {
    const despues = { ...AJUSTES, enabled: false, manualPause: true }
    mockUpdateSettings.mockResolvedValue(despues)
    mockAccepting.mockResolvedValue({ status: 'PAUSED', reason: 'MANUAL_PAUSE', config: { ...despues } })
    const done = parse(await call('online_ordering_configure', { venueId: 'v1', changes: { manualPause: true }, confirm: true }))
    expect(done).toMatchObject({
      ok: true,
      store: { status: 'PAUSED', reason: 'MANUAL_PAUSE', pausedUntil: null, manualPause: true },
      requirements: { address: true, phone: false, privacyNotice: true },
    })
    // El estado sale de lo que acaba de escribir (no de otra lectura): `getAcceptingStatus` recibe esos ajustes.
    expect(mockAccepting).toHaveBeenCalledWith('v1', expect.any(Date), despues)
  })

  it('S1b: un `false` explícito con la tarjeta ya apagada pide confirmar y queda anotado: el relleno no debe prenderle la tarjeta', async () => {
    mockGetSettings.mockResolvedValue({ ...AJUSTES, acceptsCardOnline: false })
    const preview = parse(await call('online_ordering_configure', { venueId: 'v1', changes: { acceptsCardOnline: false } }))
    expect(preview).toMatchObject({ ok: false, requiresConfirmation: true })
    expect(preview.preview.cambios).toEqual([
      { campo: 'acceptsCardOnline', de: false, a: false, resumen: 'Aceptar pago con tarjeta: no → no' },
    ])
    expect(mockUpdateSettings).not.toHaveBeenCalled()

    mockUpdateSettings.mockResolvedValue({ ...AJUSTES, acceptsCardOnline: false })
    const done = parse(await call('online_ordering_configure', { venueId: 'v1', changes: { acceptsCardOnline: false }, confirm: true }))
    expect(done).toMatchObject({ ok: true })
    expect(done.sinCambios).toBeUndefined()
    expect(mockUpdateSettings).toHaveBeenCalledWith('v1', { acceptsCardOnline: false }, 's1')
  })

  it('un `true` repetido sigue sin escribir nada: no hay decisión que conservar', async () => {
    mockGetSettings.mockResolvedValue({ ...AJUSTES, acceptsCardOnline: true })
    const r = parse(await call('online_ordering_configure', { venueId: 'v1', changes: { acceptsCardOnline: true }, confirm: true }))
    expect(r).toMatchObject({ ok: true, sinCambios: true })
    expect(mockUpdateSettings).not.toHaveBeenCalled()
  })

  it('fase 2: acepta `acceptsCardOnline`; la vista previa dice «Aceptar pago con tarjeta: no → sí» y no escribe nada', async () => {
    mockGetSettings.mockResolvedValue({ ...AJUSTES, acceptsCardOnline: false })
    const preview = parse(await call('online_ordering_configure', { venueId: 'v1', changes: { acceptsCardOnline: true } }))
    expect(preview).toMatchObject({ ok: false, requiresConfirmation: true })
    expect(preview.preview.cambios).toEqual([
      { campo: 'acceptsCardOnline', de: false, a: true, resumen: 'Aceptar pago con tarjeta: no → sí' },
    ])
    expect(mockUpdateSettings).not.toHaveBeenCalled()
    expect(mockAudit).not.toHaveBeenCalled()

    mockGetSettings.mockResolvedValue({ ...AJUSTES, acceptsCardOnline: true })
    const apagar = parse(await call('online_ordering_configure', { venueId: 'v1', changes: { acceptsCardOnline: false } }))
    expect(apagar.preview.cambios[0].resumen).toBe('Aceptar pago con tarjeta: sí → no')
  })

  it('fase 2: al confirmar, aplica el switch con online-orders:manage, audita y devuelve `card` en la vista', async () => {
    mockGetSettings.mockResolvedValue({ ...AJUSTES, acceptsCardOnline: false })
    mockUpdateSettings.mockResolvedValue({ ...AJUSTES, acceptsCardOnline: true })
    const done = parse(await call('online_ordering_configure', { venueId: 'v1', changes: { acceptsCardOnline: true }, confirm: true }))
    expect(mockRequirePermission).toHaveBeenCalledWith('online-orders:manage', 'v1')
    expect(mockUpdateSettings).toHaveBeenCalledWith('v1', { acceptsCardOnline: true }, 's1')
    expect(done).toMatchObject({ ok: true, card: { enabled: true, merchantStatus: 'NOT_CONNECTED' } })
    expect(done.ajustes).not.toHaveProperty('card')
    expect(mockAudit).toHaveBeenCalledWith(scope, expect.objectContaining({ action: 'ONLINE_ORDERING_CONFIGURED_VIA_MCP' }))
  })

  const SIN_COMO_COBRAR =
    'Sin «Pagar al recoger» la tienda sólo cobraría con tarjeta, y tu cuenta de Stripe todavía no puede cobrar: déjalo prendido o conecta tu Stripe en Ligas de pago.'
  it('A: quitar pagar al recoger sin Stripe cobrable, el servicio rechaza (NO_PAYMENT_MODE): responde ok:false con el texto claro, sin auditar ni tocar platillos', async () => {
    mockGetSettings.mockResolvedValue({ ...AJUSTES, acceptsCardOnline: true })
    mockUpdateSettings.mockRejectedValue(new BadRequestError(SIN_COMO_COBRAR, 'NO_PAYMENT_MODE'))
    const r = parse(
      await call('online_ordering_configure', {
        venueId: 'v1',
        changes: { acceptsPayAtPickup: false },
        availability: { availableOnline: true, categoryIds: ['c1'] },
        confirm: true,
      }),
    )
    expect(r).toEqual({ ok: false, code: 'NO_PAYMENT_MODE', error: SIN_COMO_COBRAR })
    expect(mockSetAvailability).not.toHaveBeenCalled()
    expect(mockAudit).not.toHaveBeenCalled()
  })

  it.each([
    [new BadRequestError('Con "Nadie" se paga en caja', 'PAY_AT_PICKUP_REQUIRED'), 'PAY_AT_PICKUP_REQUIRED'],
    [new BadRequestError('Pon tu horario', 'HOURS_REQUIRED'), 'HOURS_REQUIRED'],
    [new ConflictError('Ningún aparato puede cobrar folios todavía', 'NO_FOLIO_DEVICE'), 'NO_FOLIO_DEVICE'],
  ])('T16: elegir «Nadie» (requiresAcceptance:false) con la vista previa y el rechazo %#: texto claro, sin auditar', async (err, code) => {
    const vista = parse(await call('online_ordering_configure', { venueId: 'v1', changes: { requiresAcceptance: false } }))
    expect(vista.preview.cambios).toEqual([{ campo: 'requiresAcceptance', de: undefined, a: false }])
    mockUpdateSettings.mockRejectedValue(err)
    const r = parse(await call('online_ordering_configure', { venueId: 'v1', changes: { requiresAcceptance: false }, confirm: true }))
    expect(r).toEqual({ ok: false, code, error: err.message })
    expect(mockAudit).not.toHaveBeenCalled()
  })

  it('fase 2: otro error del servicio no se disfraza: se propaga', async () => {
    mockUpdateSettings.mockRejectedValue(new Error('boom'))
    await expect(call('online_ordering_configure', { venueId: 'v1', changes: { minOrderAmount: 80 }, confirm: true })).rejects.toThrow(
      'boom',
    )
  })

  it('marca platillos en línea con la disponibilidad del menú', async () => {
    const availability = { availableOnline: true, categoryIds: ['c1'] }
    const preview = parse(await call('online_ordering_configure', { venueId: 'v1', availability }))
    expect(preview).toMatchObject({ ok: false, requiresConfirmation: true, preview: { platillosEnLinea: availability } })
    mockSetAvailability.mockResolvedValue({ updated: 12 })
    const done = parse(await call('online_ordering_configure', { venueId: 'v1', availability, confirm: true }))
    expect(mockSetAvailability).toHaveBeenCalledWith({ venueId: 'v1', ...availability, actorStaffId: 's1' })
    expect(done).toMatchObject({ ok: true, platillosActualizados: 12 })
  })

  it('sin plan devuelve planRequired', async () => {
    mockPlanGate.mockResolvedValue('Los pedidos en línea no están incluidos en el plan.')
    const r = parse(await call('online_ordering_configure', { venueId: 'v1', changes: { enabled: true } }))
    expect(r).toMatchObject({ ok: false, planRequired: true, feature: 'ONLINE_ORDERING' })
  })
})

describe('online_ordering_pause', () => {
  it('pausa 30 minutos con online-orders:pause en dos pasos y audita (R12, D7 del 16-oct)', async () => {
    const preview = parse(await call('online_ordering_pause', { venueId: 'v1', minutes: 30 }))
    expect(preview).toMatchObject({ ok: false, requiresConfirmation: true })
    expect(mockPause).not.toHaveBeenCalled()

    mockPause.mockResolvedValue({ pausedUntil: '2026-10-14T19:00:00.000Z' })
    const done = parse(await call('online_ordering_pause', { venueId: 'v1', minutes: 30, confirm: true }))
    expect(mockRequirePermission).toHaveBeenCalledWith('online-orders:pause', 'v1')
    expect(mockPause).toHaveBeenCalledWith('v1', 30, 's1')
    expect(done).toMatchObject({ ok: true, pausedUntil: '2026-10-14T19:00:00.000Z' })
    expect(mockAudit).toHaveBeenCalledWith(scope, expect.objectContaining({ action: 'ONLINE_ORDERING_PAUSED_VIA_MCP' }))
  })
})

describe('online_ordering_menu (1b: el menú en línea, sólo lectura)', () => {
  const RESUMEN = {
    categories: [{ id: 'c1', name: 'Tacos', active: true, total: 4, online: 3, onlineWithoutPhoto: 1 }],
    totals: { total: 4, online: 3, onlineWithoutPhoto: 1 },
    truncated: false,
  }
  const PAGINA = {
    items: [{ id: 'p1', name: 'Flautas', price: 45.5, imageUrl: null, active: true, availableOnline: true, categoryId: 'c1' }],
    nextCursor: 'p1',
    total: 7,
  }
  beforeEach(() => {
    mockMenuSummary.mockResolvedValue(RESUMEN)
    mockMenuProducts.mockResolvedValue(PAGINA)
  })

  it('sin categoryId: el resumen por categoría, con online-orders:manage y sin candado de plan', async () => {
    const r = parse(await call('online_ordering_menu', { venueId: 'v1' }))
    // Es lectura aunque el permiso termine en `:manage`: sin 'read' el guardia exigiría mcp:write.
    expect(mockRequirePermission).toHaveBeenCalledWith('online-orders:manage', 'v1', 'read')
    expect(mockMenuSummary).toHaveBeenCalledWith('v1')
    expect(mockMenuProducts).not.toHaveBeenCalled()
    expect(mockPlanGate).not.toHaveBeenCalled()
    expect(r).toEqual({ ok: true, ...RESUMEN })
  })

  it('con categoryId: una página de esa categoría (cursor y limit), con el nextCursor para la siguiente', async () => {
    const r = parse(await call('online_ordering_menu', { venueId: 'v1', categoryId: 'c1', cursor: 'p0', limit: 20 }))
    expect(mockMenuProducts).toHaveBeenCalledWith({ venueId: 'v1', categoryId: 'c1', cursor: 'p0', limit: 20 })
    expect(mockMenuSummary).not.toHaveBeenCalled()
    expect(r).toEqual({ ok: true, ...PAGINA })
  })

  it('limit es de 1 a 50 y los ids son seguros (mismo Zod que la API)', () => {
    const esquema = z.object(shapes.get('online_ordering_menu')!)
    expect(esquema.safeParse({ venueId: 'v1', categoryId: 'c1', limit: 50 }).success).toBe(true)
    for (const limit of [0, 51, 2.5]) expect(esquema.safeParse({ venueId: 'v1', categoryId: 'c1', limit }).success).toBe(false)
    expect(JSON.stringify(esquema.safeParse({ venueId: 'v1', categoryId: 'c 1' }))).toContain('Categoría inválida')
    expect(JSON.stringify(esquema.safeParse({ venueId: 'v1', categoryId: 'c1', cursor: 'p'.repeat(41) }))).toContain('Cursor inválido')
  })

  it('un cursor sin categoría no lee nada', async () => {
    const r = parse(await call('online_ordering_menu', { venueId: 'v1', cursor: 'p0' }))
    expect(r).toMatchObject({ ok: false })
    expect(mockMenuSummary).not.toHaveBeenCalled()
    expect(mockMenuProducts).not.toHaveBeenCalled()
  })

  it('un venue fuera de scope se rechaza antes de leer', async () => {
    await expect(call('online_ordering_menu', { venueId: 'foreign' })).rejects.toThrow(/out of scope/)
    expect(mockMenuSummary).not.toHaveBeenCalled()
  })
})

describe('descripciones', () => {
  it('no mencionan internos (tablas, modelos ni campos) y todas las herramientas son online_*', () => {
    expect([...descriptions.keys()].sort()).toEqual([
      'online_order_card_refund',
      'online_order_card_refund_resolve',
      'online_order_card_refunds',
      'online_order_respond',
      'online_ordering_configure',
      'online_ordering_menu',
      'online_ordering_pause',
      'online_ordering_settings',
      'online_orders_list',
      'online_saved_order_cancel',
    ])
    for (const [, d] of descriptions) {
      expect(d).not.toMatch(/prisma|OnlineOrder|schema|tabla|\.status\b|\bfindMany\b/i)
      expect(d.length).toBeGreaterThan(20)
    }
  })

  it('fase 2: configure, la lista y los ajustes mencionan el pago con tarjeta', () => {
    expect(descriptions.get('online_ordering_configure')).toMatch(/tarjeta/i)
    expect(descriptions.get('online_orders_list')).toMatch(/tarjeta/i)
    expect(descriptions.get('online_ordering_settings')).toMatch(/tarjeta/i)
  })
})

describe('A14: seguridad con los guardias REALES (scope de la conexión y permisos por negocio)', () => {
  const real = new Map<string, Handler>()
  const acceso = (corePermissions: string[]) => ({
    userId: 's1',
    venueId: 'v1',
    organizationId: 'o1',
    role: 'MANAGER',
    corePermissions,
    whiteLabelEnabled: false,
    enabledFeatures: [],
    featureAccess: {},
    featureMetadata: {},
  })
  const TODO = ['orders:read', 'orders:update', 'orders:cancel-unpaid', 'online-orders:manage', 'online-orders:pause']
  const conexion = (scopes: string[], permisos = TODO) =>
    ({
      staffId: 's1',
      activeOrg: 'o1',
      allowedVenueIds: ['v1'],
      scopes,
      perVenueAccess: new Map([['v1', acceso(permisos)]]),
    }) as unknown as McpScope
  const registrar = (s: McpScope) => {
    real.clear()
    registerOnlineOrderingTools({ tool: (...a: unknown[]) => real.set(a[0] as string, a[a.length - 1] as Handler) } as never, s)
  }
  const escrituras: Array<[string, Record<string, unknown>]> = [
    ['online_order_respond', { venueId: 'v1', orderId: 'ord1', action: 'ACCEPT', confirm: true }],
    ['online_order_respond', { venueId: 'v1', orderId: 'ord1', action: 'CANCEL', confirm: true }],
    ['online_order_respond', { venueId: 'v1', orderId: 'ord1', action: 'PREPARE_NOW', confirm: true }],
    ['online_order_respond', { venueId: 'v1', orderId: 'ord1', action: 'DELIVERED_NO_ARRIVAL', confirm: true }],
    ['online_ordering_configure', { venueId: 'v1', changes: { enabled: true }, confirm: true }],
    ['online_ordering_configure', { venueId: 'v1', availability: { availableOnline: true, allProducts: true }, confirm: true }],
    ['online_ordering_pause', { venueId: 'v1', minutes: 30, confirm: true }],
    ['online_saved_order_cancel', { venueId: 'v1', guardadoId: 'g1', confirm: true }],
  ]
  const nadaSeEscribio = () => {
    for (const m of [
      mockGetInboxOrder,
      mockAccept,
      mockCancel,
      mockPrepararYa,
      mockYaSeEntrego,
      mockUpdateSettings,
      mockSetAvailability,
      mockPause,
      mockAudit,
      mockPlanGate,
      mockCancelarGuardado,
      prismaMock.onlineOrderGuardado.findFirst,
    ]) {
      expect(m).not.toHaveBeenCalled()
    }
  }

  beforeAll(() => {
    mockRealGuards = true
  })
  afterAll(() => {
    mockRealGuards = false
  })

  it.each(escrituras)(
    'una conexión de SÓLO LECTURA (mcp:read) no puede usar %s: se rechaza antes de cualquier servicio o bitácora',
    async (tool, args) => {
      registrar(conexion(['mcp:read']))
      await expect(real.get(tool)!(args, {})).rejects.toThrow(/solo lectura|mcp:write/)
      nadaSeEscribio()
    },
  )

  it.each(escrituras)('con mcp:write pero SIN el permiso en ese negocio, %s también se rechaza antes de escribir', async (tool, args) => {
    registrar(conexion(['mcp:read', 'mcp:write'], ['orders:read']))
    await expect(real.get(tool)!(args, {})).rejects.toThrow(/Missing permission/)
    nadaSeEscribio()
  })

  it('T7#2: la VISTA PREVIA de cancelar un guardado también exige mcp:write (no da token ni lee con sólo lectura)', async () => {
    registrar(conexion(['mcp:read']))
    await expect(real.get('online_saved_order_cancel')!({ venueId: 'v1', guardadoId: 'g1' }, {})).rejects.toThrow(/solo lectura|mcp:write/)
    nadaSeEscribio()
  })

  it('la lectura sí pasa con mcp:read', async () => {
    registrar(conexion(['mcp:read']))
    expect(parse(await real.get('online_orders_list')!({ venueId: 'v1' }, {}))).toMatchObject({ ok: true })
  })

  it('hz:be9ff982:D1: los pagados sin llegada piden orders:read en ESE negocio', async () => {
    mockPagadosEnEspera.mockResolvedValue({ orders: [], total: 0, sinLlegada: 0, nextCursor: null })
    registrar(conexion(['mcp:read'], ['orders:update']))
    const lee = (venueId: string) => real.get('online_orders_list')!({ venueId, status: 'sin_llegada' }, {})
    await expect(lee('v1')).rejects.toThrow(/Missing permission/)
    registrar(conexion(['mcp:read']))
    await expect(lee('v2')).rejects.toThrow(/not in your scope/)
    expect(mockPagadosEnEspera).not.toHaveBeenCalled()
    expect(parse(await lee('v1'))).toMatchObject({ ok: true })
  })

  it('1b: el menú en línea se lee con mcp:read y online-orders:manage; sin ese permiso se rechaza antes de leer', async () => {
    mockMenuSummary.mockResolvedValue({ categories: [], totals: { total: 0, online: 0, onlineWithoutPhoto: 0 }, truncated: false })
    registrar(conexion(['mcp:read'], ['online-orders:manage']))
    expect(parse(await real.get('online_ordering_menu')!({ venueId: 'v1' }, {}))).toMatchObject({ ok: true })
    expect(mockMenuSummary).toHaveBeenCalledTimes(1)

    mockMenuSummary.mockClear()
    registrar(conexion(['mcp:read'], ['orders:read', 'orders:update', 'online-orders:pause']))
    await expect(real.get('online_ordering_menu')!({ venueId: 'v1' }, {})).rejects.toThrow(/Missing permission/)
    await expect(real.get('online_ordering_menu')!({ venueId: 'v1', categoryId: 'c1' }, {})).rejects.toThrow(/Missing permission/)
    expect(mockMenuSummary).not.toHaveBeenCalled()
    expect(mockMenuProducts).not.toHaveBeenCalled()
  })

  it('control: con mcp:write y el permiso, aceptar sí ejecuta y audita', async () => {
    registrar(conexion(['mcp:read', 'mcp:write']))
    mockAccept.mockResolvedValue({ outcome: 'OK', status: 'ACCEPTED', estimatedReadyAt: 'x' })
    const r = parse(await real.get('online_order_respond')!({ venueId: 'v1', orderId: 'ord1', action: 'ACCEPT', confirm: true }, {}))
    expect(r).toMatchObject({ ok: true, status: 'ACCEPTED' })
    expect(mockAccept).toHaveBeenCalledTimes(1)
    expect(mockAudit).toHaveBeenCalledTimes(1)
  })
})

// ── F3 (revisión final): «MCP en sync» — devolver a la tarjeta y «Devolver por otro medio» también por el MCP ──
describe('devoluciones a la tarjeta de un pedido en línea', () => {
  const cobrado = {
    ...enPreparacion,
    paymentMode: 'CARD_ONLINE',
    status: 'COMPLETED',
    card: { status: 'CAPTURED', amount: 250, capturedAmount: 250, authorizedAt: 'x', capturedAt: 'y' },
  }
  const fila = (o: Record<string, unknown> = {}) => ({
    id: 'cr1',
    status: 'RECORDED',
    amount: '100.00',
    reason: 'CANCELLED_ORDER',
    note: null,
    stripeRefundId: 're_1',
    refundPaymentId: 'p1',
    feeRefunded: '1.16',
    createdAt: 'x',
    reversal: null,
    ...o,
  })
  const revertida = fila({
    status: 'REVERSED',
    reversal: { failureReason: 'lost_card', detectedAt: 'x', resolvedMethod: null, resolvedAt: null, resolvedNote: null },
  })
  beforeAll(() => {
    process.env.ACCESS_TOKEN_SECRET = process.env.ACCESS_TOKEN_SECRET || 'test-secret'
  })
  beforeEach(() => {
    mockGetInboxOrder.mockResolvedValue(cobrado)
    mockListCardRefunds.mockResolvedValue([fila()])
    mockRefundCard.mockResolvedValue({
      status: 'RECORDED',
      cardRefundStatus: 'RECORDED',
      cardRefundId: 'cr2',
      refundId: 'p2',
      replay: false,
    })
    mockResolveCardRefund.mockResolvedValue({ status: 'RESOLVED', replay: false })
    mockPorDevolver.mockResolvedValue(new Prisma.Decimal('250.00'))
    mockEfecto.mockResolvedValue(null)
    mockCredito.mockResolvedValue(null)
  })

  it('D661 · C1: la vista previa pide lo que el servicio va a exigir (lo que QUEDA por devolver, no lo cobrado) y avisa la comisión de Stripe', async () => {
    // «Mi equipo»: ya se devolvieron $100 de $250; quedan $150.
    mockPorDevolver.mockResolvedValue(new Prisma.Decimal('150.00'))
    const args = { venueId: 'v1', orderId: 'ord1', reason: 'CANCELLED_ORDER' }
    const demas = parse(await call('online_order_card_refund', { ...args, amount: 200 }))
    expect(demas).toMatchObject({ ok: false, code: 'CARD_REFUND_EXCEEDS_REMAINING', remaining: 150 })
    expect(demas.error).toContain('sólo quedan $150.00')
    expect(demas.requiresConfirmation).toBeUndefined()
    const cabe = parse(await call('online_order_card_refund', { ...args, amount: 150 }))
    expect(cabe).toMatchObject({ ok: false, requiresConfirmation: true })
    expect(cabe.preview.efecto).toContain('Con tarjeta, el negocio no recupera la comisión de Stripe de este cobro.')
    expect(mockPorDevolver).toHaveBeenCalledWith('v1', 'ord1')

    // «Nadie»: el total que se exige es lo que queda (no lo cobrado); con todo devuelto, no hay vista previa.
    mockGetInboxOrder.mockResolvedValue({ ...cobrado, requiresAcceptance: false, status: 'COMPLETED' })
    mockPorDevolver.mockResolvedValue(new Prisma.Decimal('0.00'))
    const nada = parse(await call('online_order_card_refund', { ...args, amount: 250 }))
    expect(nada).toMatchObject({ ok: false, code: 'CARD_REFUND_EXCEEDS_REMAINING', remaining: 0 })
    mockPorDevolver.mockResolvedValue(new Prisma.Decimal('180.00'))
    const parcial = parse(await call('online_order_card_refund', { ...args, amount: 100 }))
    expect(parcial).toMatchObject({ ok: false, code: 'FULL_REFUND_ONLY', total: 180 })
    const total = parse(await call('online_order_card_refund', { ...args, amount: 180 }))
    expect(total).toMatchObject({ ok: false, requiresConfirmation: true, preview: { total: 180 } })
    expect(total.preview.efecto).toContain('Con tarjeta, el negocio no recupera la comisión de Stripe de este cobro.')
  })

  it('hz:866db0a4:D9: con un reembolso que el banco regresó sin cerrar, la vista previa lo dice y no ofrece confirmar', async () => {
    mockListCardRefunds.mockResolvedValue([fila({ id: 'cr3' }), revertida])
    const r = parse(await call('online_order_card_refund', { venueId: 'v1', orderId: 'ord1', reason: 'CANCELLED_ORDER', amount: 50 }))
    expect(r).toMatchObject({ ok: false, code: 'CARD_REFUND_REVERSAL_OPEN', refundId: 'cr1', error: expect.stringContaining('$100.00') })
    expect(r.error).toContain('online_order_card_refund_resolve')
    expect(r.requiresConfirmation).toBeUndefined()
  })

  it('D661 · C4: la descripción de online_order_card_refund dice que puede contestar 409 EXTERNAL_REFUND_DETECTED y 503 (sin nombres internos)', () => {
    const d = descriptions.get('online_order_card_refund')!
    expect(d).toMatch(/409 EXTERNAL_REFUND_DETECTED/)
    expect(d).toMatch(/503/)
    expect(d).not.toMatch(/prisma|OnlineOrderCardRefund|onlineOrderCharge/i)
  })

  it('online_order_card_refunds: lista con payments:read, montos en pesos (número)', async () => {
    const r = parse(await call('online_order_card_refunds', { venueId: 'v1', orderId: 'ord1' }))
    expect(mockRequirePermission).toHaveBeenCalledWith('payments:read', 'v1')
    expect(mockListCardRefunds).toHaveBeenCalledWith('v1', 'ord1')
    expect(r).toMatchObject({ ok: true, devoluciones: [{ id: 'cr1', status: 'RECORDED', amount: 100, feeRefunded: 1.16 }] })
  })

  it('D661 (Task 6): online_order_card_refunds dice la verdad de una devolución a saldo a favor (toStoreCredit) y la descripción lo explica', async () => {
    mockListCardRefunds.mockResolvedValue([fila({ status: 'RESOLVED', stripeRefundId: null, feeRefunded: '0.00', toStoreCredit: true })])
    const r = parse(await call('online_order_card_refunds', { venueId: 'v1', orderId: 'ord1' }))
    expect(r.devoluciones).toEqual([expect.objectContaining({ status: 'RESOLVED', toStoreCredit: true, amount: 100, reversal: null })])
    expect(descriptions.get('online_order_card_refunds')).toMatch(/toStoreCredit: true[\s\S]*saldo a favor/)
    // La herramienta de devolver sigue siendo sólo a la tarjeta (r4 MCP).
    expect(descriptions.get('online_order_card_refund')).not.toMatch(/saldo a favor/)
  })

  it('online_order_card_refund sin confirm: vista previa «Se devuelven $X a la tarjeta del cliente» y su confirmationToken; no devuelve', async () => {
    const r = parse(await call('online_order_card_refund', { venueId: 'v1', orderId: 'ord1', amount: 120.5, reason: 'CANCELLED_ORDER' }))
    expect(mockRequirePermission).toHaveBeenCalledWith('payments:refund', 'v1')
    expect(r).toMatchObject({ ok: false, requiresConfirmation: true })
    expect(r.preview.efecto).toContain('Se devuelven $120.50 a la tarjeta del cliente')
    expect(typeof r.confirmationToken).toBe('string')
    expect(mockRefundCard).not.toHaveBeenCalled()
  })

  it('online_order_card_refund con confirm y el token: devuelve en pesos con una llave sacada de la confirmación; repetir = misma llave', async () => {
    const args = { venueId: 'v1', orderId: 'ord1', amount: 120.5, reason: 'CANCELLED_ORDER' }
    const { confirmationToken, expectedLatestRefundId } = parse(await call('online_order_card_refund', args))
    expect(expectedLatestRefundId).toBe('cr1') // la última de la lista al hacer la vista previa
    const r = parse(await call('online_order_card_refund', { ...args, expectedLatestRefundId, confirm: true, confirmationToken }))
    expect(r).toMatchObject({ ok: true, status: 'RECORDED', cardRefundId: 'cr2' })
    const i = mockRefundCard.mock.calls[0][0]
    expect(i).toMatchObject({ venueId: 'v1', orderId: 'ord1', reason: 'CANCELLED_ORDER', staffId: 's1', expectedLatestRefundId: 'cr1' })
    expect(i.amount.toFixed(2)).toBe('120.50')
    expect(i.idempotencyKey).toMatch(/^[A-Za-z0-9_-]{8,64}$/)
    await call('online_order_card_refund', { ...args, expectedLatestRefundId, confirm: true, confirmationToken })
    expect(mockRefundCard.mock.calls[1][0].idempotencyKey).toBe(i.idempotencyKey)
    expect(mockAudit).toHaveBeenCalledWith(scope, expect.objectContaining({ action: 'ONLINE_ORDER_CARD_REFUND_VIA_MCP', entityId: 'cr2' }))
  })

  it('online_order_card_refund: confirm sin token, o con el token de OTRO monto → no devuelve', async () => {
    const args = { venueId: 'v1', orderId: 'ord1', amount: 120.5, reason: 'CANCELLED_ORDER' }
    const sin = parse(await call('online_order_card_refund', { ...args, confirm: true }))
    expect(sin).toMatchObject({ ok: false })
    const { confirmationToken } = parse(await call('online_order_card_refund', args))
    const otro = parse(await call('online_order_card_refund', { ...args, amount: 250, confirm: true, confirmationToken }))
    expect(otro).toMatchObject({ ok: false })
    expect(mockRefundCard).not.toHaveBeenCalled()
  })

  it('online_order_card_refund: la confirmación queda atada a lo que se vio; cambiarlo u omitirlo no devuelve', async () => {
    const args = { venueId: 'v1', orderId: 'ord1', amount: 120.5, reason: 'CANCELLED_ORDER' }
    const { confirmationToken } = parse(await call('online_order_card_refund', args))
    for (const vista of [{}, { expectedLatestRefundId: null }, { expectedLatestRefundId: 'cr-otra' }]) {
      expect(parse(await call('online_order_card_refund', { ...args, ...vista, confirm: true, confirmationToken }))).toMatchObject({
        ok: false,
      })
    }
    expect(mockRefundCard).not.toHaveBeenCalled()
  })

  it('online_order_card_refund: sin devoluciones, la primera se confirma sin mandar nada más; una vista previa no se deja dictar lo visto', async () => {
    mockListCardRefunds.mockResolvedValue([])
    const args = { venueId: 'v1', orderId: 'ord1', amount: 120.5, reason: 'CANCELLED_ORDER' }
    const previa = parse(await call('online_order_card_refund', { ...args, expectedLatestRefundId: 'cr-inventada' }))
    expect(previa.expectedLatestRefundId).toBeNull()
    const r = parse(await call('online_order_card_refund', { ...args, confirm: true, confirmationToken: previa.confirmationToken }))
    expect(r).toMatchObject({ ok: true })
    expect(mockRefundCard.mock.calls[0][0].expectedLatestRefundId).toBeNull()
  })

  it('r2 R1: un pedido rechazado cuya tarjeta quedó cobrada (a mano en Stripe) sí ofrece devolver a la tarjeta', async () => {
    mockGetInboxOrder.mockResolvedValue({ ...cobrado, status: 'REJECTED' })
    const r = parse(await call('online_order_card_refund', { venueId: 'v1', orderId: 'ord1', amount: 250, reason: 'CANCELLED_ORDER' }))
    expect(r).toMatchObject({ ok: false, requiresConfirmation: true })
    expect(r.preview.efecto).toContain('Se devuelven $250.00 a la tarjeta del cliente')
  })

  it('online_order_card_refund sobre un pedido que no se cobró con tarjeta → no ofrece la devolución', async () => {
    mockGetInboxOrder.mockResolvedValue({ ...cobrado, paymentMode: 'PAY_AT_PICKUP', card: null })
    const r = parse(await call('online_order_card_refund', { venueId: 'v1', orderId: 'ord1', amount: 50, reason: 'OTHER' }))
    expect(r).toMatchObject({ ok: false })
    expect(r.requiresConfirmation).toBeUndefined()
  })

  it('MCP: la vista previa de un pedido «Nadie» trae el total y dice «también lo cierra como Devuelto» sólo si está entregable; el efecto esperado viaja en la confirmación y se revalida bajo el candado: si cambió, 409 y pide una vista previa nueva; destino sólo CARD', async () => {
    const nadie = { ...cobrado, requiresAcceptance: false, status: 'ACCEPTED' }
    mockGetInboxOrder.mockResolvedValue(nadie)
    mockEfecto.mockResolvedValue('POR_ENTREGAR')
    const args = { venueId: 'v1', orderId: 'ord1', amount: 250, reason: 'CANCELLED_ORDER' }

    // En «Nadie» sólo el total: un monto parcial no da vista previa, dice cuánto es.
    const parcial = parse(await call('online_order_card_refund', { ...args, amount: 100 }))
    expect(parcial).toMatchObject({ ok: false, code: 'FULL_REFUND_ONLY', total: 250 })
    expect(parcial.error).toContain('$250.00')
    expect(parcial.requiresConfirmation).toBeUndefined()

    // Entregable: el total y «también lo cierra como Devuelto»; el efecto viaja en la respuesta y queda atado a la firma.
    const previa = parse(await call('online_order_card_refund', args))
    expect(previa).toMatchObject({ ok: false, requiresConfirmation: true, expectedClosesAsRefunded: true, preview: { total: 250 } })
    expect(previa.preview.efecto).toContain('Se devuelven $250.00 a la tarjeta del cliente.')
    expect(previa.preview.efecto).toContain('También lo cierra como «Devuelto»')
    const confirmar = {
      ...args,
      expectedLatestRefundId: previa.expectedLatestRefundId,
      confirm: true,
      confirmationToken: previa.confirmationToken,
    }
    // Sin el efecto (o con otro) la confirmación no vale.
    for (const efecto of [{}, { expectedClosesAsRefunded: false }]) {
      expect(parse(await call('online_order_card_refund', { ...confirmar, ...efecto }))).toMatchObject({ ok: false })
    }
    expect(mockRefundCard).not.toHaveBeenCalled()
    const ok = parse(await call('online_order_card_refund', { ...confirmar, expectedClosesAsRefunded: true }))
    expect(ok).toMatchObject({ ok: true, cardRefundId: 'cr2' })
    expect(mockRefundCard.mock.calls[0][0]).toMatchObject({
      destino: 'CARD',
      efectoEsperado: { cierraComoDevuelto: true, efecto: 'POR_ENTREGAR' },
    })

    // Bajo el candado cambió (se entregó entre la vista previa y la confirmación): 409 del servicio, que pide otra vista previa.
    mockRefundCard.mockRejectedValueOnce(
      new ConflictError('El pedido cambió. Revísalo otra vez.', 'REFUND_EFFECT_CHANGED', {
        efecto: 'ENTREGADO',
        cierraComoDevuelto: false,
      }),
    )
    const cambio = parse(await call('online_order_card_refund', { ...confirmar, expectedClosesAsRefunded: true }))
    expect(cambio).toMatchObject({ ok: false, code: 'REFUND_EFFECT_CHANGED', details: { efecto: 'ENTREGADO' } })
    expect(cambio.error).toContain('Revísalo otra vez')
    // Los detalles de cualquier otro error son internos: no salen al agente.
    mockRefundCard.mockRejectedValueOnce(new ConflictError('Otro error.', 'OTRO', { interno: 'x' }))
    const otro = parse(await call('online_order_card_refund', { ...confirmar, expectedClosesAsRefunded: true }))
    expect(otro).toEqual({ ok: false, error: 'Otro error.', code: 'OTRO' })

    // Ya entregado: el total, sin «también lo cierra»; se confirma sin efecto y viaja como «no lo cierra».
    mockGetInboxOrder.mockResolvedValue({ ...nadie, status: 'COMPLETED' })
    mockEfecto.mockResolvedValue('ENTREGADO')
    const entregado = parse(await call('online_order_card_refund', args))
    expect(entregado.preview).toMatchObject({ total: 250 })
    expect(entregado.preview.efecto).not.toContain('Devuelto')
    expect(entregado.expectedClosesAsRefunded).toBeUndefined()
    mockRefundCard.mockClear()
    await call('online_order_card_refund', {
      ...args,
      expectedLatestRefundId: entregado.expectedLatestRefundId,
      confirm: true,
      confirmationToken: entregado.confirmationToken,
    })
    expect(mockRefundCard.mock.calls[0][0]).toMatchObject({
      destino: 'CARD',
      efectoEsperado: { cierraComoDevuelto: false, efecto: 'ENTREGADO' },
    })

    // Destino sólo tarjeta: la herramienta no tiene con qué pedir otro.
    expect(Object.keys(shapes.get('online_order_card_refund')!)).not.toContain('destino')
  })

  it('hz:24d26862:D8: la vista previa dice si lo pagado con su paquete regresa; sin paquete, ni lo menciona', async () => {
    mockGetInboxOrder.mockResolvedValue({ ...cobrado, requiresAcceptance: false, status: 'ACCEPTED' })
    mockEfecto.mockResolvedValue('POR_ENTREGAR')
    const args = { venueId: 'v1', orderId: 'ord1', amount: 250, reason: 'CANCELLED_ORDER' }
    const dice = async () => parse(await call('online_order_card_refund', args)).preview.efecto
    expect(await dice()).not.toContain('paquete')
    mockCredito.mockResolvedValue('REGRESA')
    expect(await dice()).toContain('regresa solo a su paquete')
    mockCredito.mockResolvedValue('NO_REGRESA')
    expect(await dice()).toContain('NO regresa solo')
  })

  it('hz:be9ff982:D1: devolver uno pagado que espera a que lleguen por él: la vista previa dice en qué va, y se confirma el efecto FIRMADO, no el de ahora', async () => {
    // La bandeja enseña ACCEPTED (las apps no conocen el estado de espera): el efecto sale de su propia lectura.
    mockGetInboxOrder.mockResolvedValue({ ...cobrado, requiresAcceptance: false, status: 'ACCEPTED' })
    const args = { venueId: 'v1', orderId: 'ord1', amount: 250, reason: 'CANCELLED_ORDER' }
    for (const [efecto, dice] of [
      ['EN_ESPERA', 'todavía no llegan por él'],
      ['SIN_LLEGADA', 'nadie registró que llegaran por él'],
    ]) {
      mockRefundCard.mockClear()
      mockEfecto.mockResolvedValue(efecto)
      const previa = parse(await call('online_order_card_refund', args))
      expect(mockEfecto).toHaveBeenLastCalledWith('v1', 'ord1')
      expect(previa).toMatchObject({ requiresConfirmation: true, expectedClosesAsRefunded: true })
      expect(previa.preview.efecto).toContain('También lo cierra como «Devuelto»')
      expect(previa.preview.efecto).toContain(dice)
      mockEfecto.mockResolvedValue('POR_ENTREGAR') // llegó en medio: el servicio lo revisa contra lo que se vio
      await call('online_order_card_refund', {
        ...args,
        expectedLatestRefundId: previa.expectedLatestRefundId,
        expectedClosesAsRefunded: true,
        confirm: true,
        confirmationToken: previa.confirmationToken,
      })
      expect(mockRefundCard.mock.calls[0][0].efectoEsperado).toEqual({ cierraComoDevuelto: true, efecto })
    }
  })

  it('online_order_card_refund_resolve: en efectivo exige payments:refund-to-cash; por transferencia, payments:refund; dos pasos', async () => {
    mockListCardRefunds.mockResolvedValue([revertida])
    const prev = parse(await call('online_order_card_refund_resolve', { venueId: 'v1', orderId: 'ord1', refundId: 'cr1', method: 'CASH' }))
    expect(mockRequirePermission).toHaveBeenCalledWith('payments:refund-to-cash', 'v1')
    expect(prev).toMatchObject({ ok: false, requiresConfirmation: true })
    expect(prev.preview.efecto).toContain('$100.00')
    expect(mockResolveCardRefund).not.toHaveBeenCalled()

    const r = parse(
      await call('online_order_card_refund_resolve', { venueId: 'v1', orderId: 'ord1', refundId: 'cr1', method: 'CASH', confirm: true }),
    )
    expect(r).toMatchObject({ ok: true, status: 'RESOLVED' })
    expect(mockResolveCardRefund).toHaveBeenCalledWith({
      venueId: 'v1',
      orderId: 'ord1',
      cardRefundId: 'cr1',
      method: 'CASH',
      staffId: 's1',
      note: null,
    })
    expect(mockAudit).toHaveBeenCalledWith(scope, expect.objectContaining({ action: 'ONLINE_ORDER_CARD_REFUND_RESOLVED_VIA_MCP' }))

    expect(r.message).toBeUndefined()

    // hz:866db0a4:D9: otra persona ya lo registró: que nadie entregue el dinero otra vez.
    mockResolveCardRefund.mockResolvedValueOnce({ status: 'RESOLVED', replay: true })
    const otraVez = parse(
      await call('online_order_card_refund_resolve', { venueId: 'v1', orderId: 'ord1', refundId: 'cr1', method: 'CASH', confirm: true }),
    )
    expect(otraVez).toMatchObject({ ok: true, replay: true, message: expect.stringContaining('no se lo den otra vez') })

    mockRequirePermission.mockClear()
    await call('online_order_card_refund_resolve', { venueId: 'v1', orderId: 'ord1', refundId: 'cr1', method: 'BANK_TRANSFER' })
    expect(mockRequirePermission).toHaveBeenCalledWith('payments:refund', 'v1')
    expect(mockRequirePermission).not.toHaveBeenCalledWith('payments:refund-to-cash', 'v1')
  })

  it('D668: online_order_card_refund_resolve revisa Stripe en la vista previa: con una devolución por fuera no ofrece confirmar', async () => {
    mockListCardRefunds.mockResolvedValue([revertida])
    mockRevisarStripe.mockRejectedValueOnce(
      new ConflictError('Este cobro ya tiene $100.00 devueltos directo en Stripe…', 'EXTERNAL_REFUND_DETECTED'),
    )
    const prev = parse(await call('online_order_card_refund_resolve', { venueId: 'v1', orderId: 'ord1', refundId: 'cr1', method: 'CASH' }))
    expect(mockRevisarStripe).toHaveBeenCalledWith({ venueId: 'v1', orderId: 'ord1', cardRefundId: 'cr1' })
    expect(prev).toMatchObject({ ok: false, code: 'EXTERNAL_REFUND_DETECTED', error: expect.stringContaining('directo en Stripe') })
    expect(prev.requiresConfirmation).toBeUndefined()
    expect(mockResolveCardRefund).not.toHaveBeenCalled()

    // Sin devolución por fuera, la transferencia se anota ANTES de hacerla (texto en futuro).
    const transf = parse(
      await call('online_order_card_refund_resolve', { venueId: 'v1', orderId: 'ord1', refundId: 'cr1', method: 'BANK_TRANSFER' }),
    )
    expect(transf).toMatchObject({ ok: false, requiresConfirmation: true })
    expect(transf.preview.efecto).toBe('Queda registrado que le transfieres $100.00 al cliente.')
  })

  it('online_order_card_refund_resolve sobre una devolución que no falló → no ofrece resolver', async () => {
    const r = parse(await call('online_order_card_refund_resolve', { venueId: 'v1', orderId: 'ord1', refundId: 'cr1', method: 'CASH' }))
    expect(r).toMatchObject({ ok: false })
    expect(r.requiresConfirmation).toBeUndefined()
  })
})

// ── Pedir sin caja prendida (Task 7, «MCP en sync»): la lista de guardados, el interruptor con sus rechazos y avisos, y cancelar un
// guardado (con su permiso, su ámbito de escritura y su confirmación). El MCP nunca anota una señal de caja.
describe('Pedir sin caja prendida («al llegar») por el MCP', () => {
  const VIVO = {
    guardadoId: 'g1',
    folio: '042',
    customerName: 'Ana L.',
    total: 230,
    lines: [{ name: 'Flautas', quantity: 2, note: null, modifiers: [] }],
    valeHasta: '2026-12-04T03:00:00.000Z',
    abrimos: '2026-12-03T15:00:00.000Z',
    createdAt: '2026-12-03T04:00:00.000Z',
    desenlace: null,
  }
  const lista = {
    counts: { toPay: 0, toDeliver: 0, alLlegar: 1, alLlegarCoincidencias: null },
    toPay: [],
    toDeliver: [],
    tarjetasPorAbrir: [],
    comandasPorImprimir: [],
    alLlegar: [VIVO],
    nextCursors: { toPay: null, toDeliver: null, alLlegar: 'C2' },
  }

  describe('online_orders_list con status=al_llegar', () => {
    it('lee la sección de guardados de la lista de la caja (la misma del panel), con orders:read y sin anotar ni auditar', async () => {
      mockListFolios.mockResolvedValue(lista)
      const r = parse(await call('online_orders_list', { venueId: 'v1', status: 'al_llegar' }))
      expect(mockRequirePermission).toHaveBeenCalledWith('orders:read', 'v1')
      expect(mockListFolios).toHaveBeenCalledWith({ venueId: 'v1', section: 'alLlegar', salidas: true, alLlegar: { pagados: true } })
      expect(r).toMatchObject({ ok: true, alLlegar: [VIVO], counts: { alLlegar: 1 }, nextCursors: { alLlegar: 'C2' } })
      expect(mockAudit).not.toHaveBeenCalled()
      expect(mockTouch).not.toHaveBeenCalled()
      expect(mockPlanGate).not.toHaveBeenCalled()
    })

    it('sigue con el cursor de la sección y busca por folio o nombre en el servidor (q)', async () => {
      mockListFolios.mockResolvedValue(lista)
      await call('online_orders_list', { venueId: 'v1', status: 'al_llegar', cursor: 'C2', q: 'ana' })
      expect(mockListFolios).toHaveBeenCalledWith({
        venueId: 'v1',
        section: 'alLlegar',
        salidas: true,
        cursor: 'C2',
        alLlegar: { pagados: true, q: 'ana' },
      })
    })

    it('hz:be9ff982:D1: enseña también los que ya se pagaron con tarjeta, tal como los da la lista, y dice que no se cobran otra vez', async () => {
      const PAGADO = { ...VIVO, clave: 'p:ord7', guardadoId: null, orderId: 'ord7', pagado: true, vencido: false }
      mockListFolios.mockResolvedValue({ ...lista, alLlegar: [PAGADO, VIVO] })
      const r = parse(await call('online_orders_list', { venueId: 'v1', status: 'al_llegar' }))
      expect(r.alLlegar).toEqual([PAGADO, VIVO])
      const d = descriptions.get('online_orders_list')!
      expect(d).toMatch(/pagado: true.*no se cobran otra vez.*«Ya llegó».*online_order_card_refund.*vencido: true.*sin_llegada/)
      expect(d).toMatch(/orderId y pagado: false.*confirmando/)
      expect(descriptions.get('online_saved_order_cancel')).toMatch(/guardadoId.*ya pagados.*online_order_card_refund/)
      // La lista encuentra además por el final del teléfono (4 dígitos o más).
      const BUSCA = /folio, nombre o los últimos 4 dígitos \(o más\) del teléfono/
      expect(d).toMatch(BUSCA)
      expect(shapes.get('online_orders_list')!.q.description).toMatch(BUSCA)
    })

    it('hz:a5bfc2b4:D1: dice para la salida de qué clase es cada apuntado, y también el folio por pagar; los normales, sin ese dato', async () => {
      const salida = { hora: '2026-12-03T15:00:00.000Z', clase: 'Yoga' }
      mockListFolios.mockResolvedValue({
        ...lista,
        toPay: [{ ...pending, salida }],
        alLlegar: [VIVO, { ...VIVO, guardadoId: 'g2', salida }],
      })
      const r = parse(await call('online_orders_list', { venueId: 'v1', status: 'al_llegar' }))
      expect(r.alLlegar).toEqual([VIVO, { ...VIVO, guardadoId: 'g2', salida }])
      expect(r.toPay[0].salida).toEqual(salida)
      expect(descriptions.get('online_orders_list')).toMatch(
        /«salida».*clase.*cierre de la barra.*si a esa hora no hay barra, la hora de la salida/,
      )
    })

    it('q usa el MISMO Zod de la API (recorta, vacío = no buscar, tope de 60) y sólo sirve con status=al_llegar', async () => {
      const q = shapes.get('online_orders_list')!.q
      expect(q.parse('  ana  ')).toBe('ana')
      expect(q.parse('   ')).toBeUndefined()
      expect(q.safeParse('x'.repeat(61)).error.issues[0].message).toBe('La búsqueda admite hasta 60 caracteres')
      const mal = parse(await call('online_orders_list', { venueId: 'v1', status: 'to_pay', q: 'ana' }))
      expect(mal).toMatchObject({ ok: false, error: expect.stringMatching(/al_llegar/) })
      expect(mockListFolios).not.toHaveBeenCalled()
    })

    it('un cursor mal formado se dice en texto', async () => {
      mockListFolios.mockRejectedValue(new BadRequestError('Cursor inválido', 'INVALID_CURSOR'))
      const r = parse(await call('online_orders_list', { venueId: 'v1', status: 'al_llegar', cursor: 'x' }))
      expect(r).toMatchObject({ ok: false, code: 'INVALID_CURSOR' })
    })

    it('regresión: to_pay sigue sin pedir la sección de guardados', async () => {
      mockListFolios.mockResolvedValue(lista)
      await call('online_orders_list', { venueId: 'v1', status: 'to_pay' })
      expect(mockListFolios).toHaveBeenCalledWith({ venueId: 'v1', section: 'toPay', salidas: true })
    })
  })

  describe('hz:be9ff982:D1 · online_orders_list con status=sin_llegada', () => {
    const VENCIDO = { ...enPreparacion, pickupDeadlineAt: '2026-12-23T03:00:00.000Z', noArrivalAt: '2026-12-23T03:01:00.000Z' }

    it('los pagados que vencieron sin llegada, de la misma lista del panel, con orders:read y sin contar como caja', async () => {
      mockPagadosEnEspera.mockResolvedValue({ orders: [VENCIDO], total: 1, sinLlegada: 1, nextCursor: null })
      const r = parse(await call('online_orders_list', { venueId: 'v1', status: 'sin_llegada' }))
      expect(mockRequirePermission).toHaveBeenCalledWith('orders:read', 'v1')
      expect(mockPagadosEnEspera.mock.calls).toEqual([[{ venueId: 'v1', sinLlegada: true }]])
      expect(r).toEqual({ ok: true, orders: [{ ...VENCIDO, cuenta: 'Sin cuenta' }], total: 1, sinLlegada: 1, nextCursor: null })
      for (const m of [mockListFolios, mockListInbox, mockTouch, mockAudit]) expect(m).not.toHaveBeenCalled()
    })

    it('sigue con su cursor; uno mal formado se dice en texto, y no busca con q', async () => {
      mockPagadosEnEspera.mockResolvedValue({ orders: [], total: 101, sinLlegada: 101, nextCursor: null })
      await call('online_orders_list', { venueId: 'v1', status: 'sin_llegada', cursor: 'C9' })
      expect(mockPagadosEnEspera).toHaveBeenLastCalledWith({ venueId: 'v1', sinLlegada: true, cursor: 'C9' })
      mockPagadosEnEspera.mockRejectedValue(new BadRequestError('Cursor inválido', 'INVALID_CURSOR'))
      const mal = parse(await call('online_orders_list', { venueId: 'v1', status: 'sin_llegada', cursor: 'x' }))
      expect(mal).toEqual({ ok: false, code: 'INVALID_CURSOR', error: 'Cursor inválido' })
      mockPagadosEnEspera.mockClear()
      const q = parse(await call('online_orders_list', { venueId: 'v1', status: 'sin_llegada', q: 'ana' }))
      expect(q).toMatchObject({ ok: false, error: expect.stringMatching(/esperan a que llegue.*guardados o ya pagados.*al_llegar/) })
      expect(mockPagadosEnEspera).not.toHaveBeenCalled()
    })

    it('de otro negocio o sin orders:read no lee nada', async () => {
      await expect(call('online_orders_list', { venueId: 'foreign', status: 'sin_llegada' })).rejects.toThrow(/out of scope/)
      mockRequirePermission.mockImplementationOnce(() => {
        throw new Error('Missing permission orders:read')
      })
      await expect(call('online_orders_list', { venueId: 'v1', status: 'sin_llegada' })).rejects.toThrow(/Missing permission/)
      expect(mockPagadosEnEspera).not.toHaveBeenCalled()
    })

    it('la descripción dice qué son y las dos salidas: devolver o «Ya se entregó»', () => {
      expect(descriptions.get('online_orders_list')).toMatch(
        /status=sin_llegada.*vencieron.*online_order_card_refund.*DELIVERED_NO_ARRIVAL.*«Ya se entregó»/,
      )
      const { status, cursor } = shapes.get('online_orders_list')!
      expect(status.parse('sin_llegada')).toBe('sin_llegada')
      expect(status.description).toMatch(/sin_llegada = /)
      expect(cursor.description).toMatch(/al_llegar o sin_llegada/)
    })
  })

  describe('hz:be9ff982:D1 · online_order_respond sobre uno ya pagado que espera a que llegue la clienta', () => {
    const FILA = {
      status: 'AWAITING_ARRIVAL',
      salidaDeReservaId: null,
      pickupDeadlineAt: new Date('2026-12-22T20:00:00.000Z'),
      noArrivalAt: new Date('2026-12-22T20:01:00.000Z'),
    }
    /** Ya se cobró con tarjeta: nunca se manda a cobrar otra vez. El mismo texto que la ruta del panel. */
    const YA_NO_ESTA_PAGADA =
      'La cuenta de este pedido ya no está pagada completa. Revisa sus cobros y devoluciones antes de marcarlo entregado.'
    // La Bandeja lo enseña ACCEPTED: el estado de espera nunca sale.
    const pagado = {
      ...enPreparacion,
      paymentMode: 'CARD_ONLINE',
      requiresAcceptance: false,
      paymentStatus: 'PAID',
      cardStatus: null,
      card: { status: 'CAPTURED', amount: 186, capturedAmount: 186, authorizedAt: 'x', capturedAt: 'y' },
    }
    const responde = async (action: string, confirm?: boolean) =>
      parse(await call('online_order_respond', { venueId: 'v1', orderId: 'ord1', action, confirm }))
    /** Contesta lo mismo en la vista previa y al confirmar, sin ejecutar ni auditar. */
    const seNiega = async (action: string, esperado: Record<string, unknown>) => {
      for (const confirm of [undefined, true]) expect(await responde(action, confirm)).toEqual({ ok: false, ...esperado })
      for (const m of [mockYaSeEntrego, mockReady, mockDelivered, mockCancel, mockReject, mockAudit]) expect(m).not.toHaveBeenCalled()
    }
    const fila = (o: Record<string, unknown> = {}) => prismaMock.onlineOrder.findFirst.mockResolvedValue({ ...FILA, ...o } as any)
    beforeEach(() => {
      jest.useFakeTimers({
        now: new Date('2026-12-23T18:00:00Z'),
        doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'setInterval', 'queueMicrotask'],
      })
      prismaMock.venue.findUnique.mockResolvedValue({ timezone: 'America/Mexico_City' } as any)
      mockGetInboxOrder.mockResolvedValue(pagado)
      fila()
    })
    afterEach(() => {
      jest.useRealTimers()
      prismaMock.onlineOrder.findFirst.mockReset()
    })

    it('DELIVERED_NO_ARRIVAL: la vista previa dice en llano qué confirma y qué mueve; con confirm lo entrega y lo audita', async () => {
      const previa = await responde('DELIVERED_NO_ARRIVAL')
      expect(mockRequirePermission).toHaveBeenCalledWith('orders:update', 'v1')
      expect(prismaMock.onlineOrder.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { orderId: 'ord1', venueId: 'v1' } }))
      expect(previa).toEqual({
        ok: false,
        requiresConfirmation: true,
        preview: {
          accion: 'YA SE ENTREGÓ',
          pedido: 'WABCD',
          cliente: 'María G.',
          total: 186,
          platillos: ['2 × Flautas'],
          efecto:
            'Marcar entregado el pedido WABCD de María G.: ya se cobraron $186.00 a su tarjeta y venció el 22 dic a las 14:00 sin que nadie registrara su llegada. Con tu sí queda dicho que se lo llevó, y cuenta para las existencias. No mueve dinero, no manda comanda y no se le avisa.',
        },
        mensaje:
          'Marcar entregado el pedido WABCD de María G.: ya se cobraron $186.00 a su tarjeta y venció el 22 dic a las 14:00 sin que nadie registrara su llegada. Con tu sí queda dicho que se lo llevó, y cuenta para las existencias. No mueve dinero, no manda comanda y no se le avisa.',
      })
      expect(mockYaSeEntrego).not.toHaveBeenCalled()

      mockYaSeEntrego.mockResolvedValue({ outcome: 'OK', status: 'COMPLETED' })
      expect(await responde('DELIVERED_NO_ARRIVAL', true)).toEqual({
        ok: true,
        status: 'COMPLETED',
        estimatedReadyAt: null,
        mensaje:
          'El pedido WABCD de María G. quedó entregado. Falta que se pongan al día las existencias: es aparte, y aquí todavía no se confirma.',
      })
      expect(mockYaSeEntrego.mock.calls).toEqual([[{ venueId: 'v1', orderId: 'ord1', staffId: 's1' }]])
      expect(mockDelivered).not.toHaveBeenCalled()
      expect(mockAudit).toHaveBeenCalledTimes(1)
      expect(mockAudit).toHaveBeenCalledWith(
        scope,
        expect.objectContaining({ action: 'ONLINE_ORDER_DELIVERED_LATE_VIA_MCP', entityId: 'oo1', venueId: 'v1' }),
      )
    })

    it('repetirlo cuando ya quedó entregado es éxito, sin ejecutar ni auditar otra vez', async () => {
      mockGetInboxOrder.mockResolvedValue({ ...pagado, status: 'COMPLETED' })
      for (const confirm of [undefined, true]) {
        expect(await responde('DELIVERED_NO_ARRIVAL', confirm)).toMatchObject({ ok: true, status: 'COMPLETED', sinCambios: true })
      }
      for (const m of [mockYaSeEntrego, mockAudit]) expect(m).not.toHaveBeenCalled()
    })

    it('antes de vencer no se ofrece: todavía puede llegar; recién vencido y sin marcar, que espere', async () => {
      fila({ pickupDeadlineAt: new Date('2026-12-24T02:00:00.000Z'), noArrivalAt: null })
      await seNiega('DELIVERED_NO_ARRIVAL', {
        status: 'ACCEPTED',
        error:
          'Este pedido ya pagado todavía puede recogerse (vence a las 20:00): cuando llegue el cliente, la cajera toca «Ya llegó». No se aplicó nada.',
      })
      fila({ noArrivalAt: null })
      await seNiega('DELIVERED_NO_ARRIVAL', {
        status: 'ACCEPTED',
        error: 'Este pedido acaba de vencer y todavía se está marcando: vuelve a intentarlo en un minuto. No se aplicó nada.',
      })
    })

    it('uno que no espera su llegada, o el de la salida de una clase, no es de aquí', async () => {
      const error =
        'Sólo sirve con un pedido pagado con tarjeta que venció sin que se registrara la llegada (online_orders_list con status=sin_llegada). No se aplicó nada.'
      fila({ status: 'ACCEPTED' })
      await seNiega('DELIVERED_NO_ARRIVAL', { status: 'ACCEPTED', error })
      fila({ salidaDeReservaId: 'res1' })
      await seNiega('DELIVERED_NO_ARRIVAL', { status: 'ACCEPTED', error })
      mockGetInboxOrder.mockResolvedValue({ ...pagado, status: 'READY' })
      await seNiega('DELIVERED_NO_ARRIVAL', { status: 'READY', error })
    })

    it('READY y DELIVERED: no prometen lo que al confirmar se rechaza; dicen quién lo suelta o, vencido, sus dos salidas', async () => {
      // Vencido, marcado o todavía no: «Ya llegó» ya no lo suelta.
      for (const noArrivalAt of [FILA.noArrivalAt, null]) {
        fila({ noArrivalAt })
        for (const action of ['READY', 'DELIVERED']) {
          await seNiega(action, {
            status: 'ACCEPTED',
            error:
              'Este pedido ya se pagó y venció sin que se registrara la llegada. Si el cliente sí se lo llevó, usa DELIVERED_NO_ARRIVAL; si no, devuélvelo con online_order_card_refund. No se aplicó nada.',
          })
        }
      }
      fila({ pickupDeadlineAt: new Date('2026-12-24T02:00:00.000Z'), noArrivalAt: null })
      for (const action of ['READY', 'DELIVERED']) {
        await seNiega(action, {
          status: 'ACCEPTED',
          error:
            'Este pedido ya se pagó y espera a que llegue el cliente: todavía no se prepara. Cuando llegue, la cajera toca «Ya llegó». No se aplicó nada.',
        })
      }
    })

    it('CANCEL: no se cancela, se devuelve; si ya se está devolviendo, lo dice', async () => {
      await seNiega('CANCEL', {
        status: 'ACCEPTED',
        error:
          'Este pedido con tarjeta no se cancela: para regresarle el dinero al cliente usa online_order_card_refund, que también lo cierra. No se aplicó nada.',
      })
      mockGetInboxOrder.mockResolvedValue({ ...pagado, refundRequestedAt: '2026-12-23T17:00:00.000Z' })
      await seNiega('CANCEL', {
        status: 'ACCEPTED',
        error: 'Este pedido ya se está devolviendo al cliente. No se aplicó nada.',
      })
      await seNiega('DELIVERED_NO_ARRIVAL', {
        status: 'ACCEPTED',
        refundRequestedAt: '2026-12-23T17:00:00.000Z',
        error: expect.stringMatching(/se está devolviendo: no se marca entregado/),
      })
    })

    it('mientras el banco confirma, ninguna afirma nada; con la cuenta debiendo algo, no se entrega', async () => {
      mockGetInboxOrder.mockResolvedValue({ ...pagado, cardStatus: 'CONFIRMING', paymentStatus: 'PENDING' })
      for (const action of ['READY', 'DELIVERED', 'CANCEL', 'DELIVERED_NO_ARRIVAL']) {
        await seNiega(action, { error: 'Confirmando el pago con el banco; vuelve a consultar en unos segundos.' })
      }
      expect((await responde('REJECT')).error).toMatch(/motivo/)
      const rechazo = await call('online_order_respond', { venueId: 'v1', orderId: 'ord1', action: 'REJECT', reason: 'OTHER' })
      expect(parse(rechazo).error).toMatch(/Confirmando el pago/)
      mockGetInboxOrder.mockResolvedValue({ ...pagado, paymentStatus: 'PARTIAL' })
      // El que debe algo tampoco se marca al vencer: no se le promete «en un minuto».
      for (const noArrivalAt of [FILA.noArrivalAt, null]) {
        fila({ noArrivalAt })
        await seNiega('DELIVERED_NO_ARRIVAL', { code: 'PAYMENT_REQUIRED', error: YA_NO_ESTA_PAGADA })
      }
    })

    it('si cambió entre la vista previa y la confirmación, contesta su mensaje sin tronar ni auditar', async () => {
      const HORA = '2026-12-23T17:00:00.000Z'
      for (const [resultado, esperado] of [
        [
          { outcome: 'STALE', status: 'ACCEPTED' },
          { status: 'ACCEPTED', error: expect.stringMatching(/ya cambió de estado/) },
        ],
        [
          { outcome: 'STALE', status: 'COMPLETED', refundedAt: HORA },
          { status: 'COMPLETED', refundedAt: HORA, error: expect.stringMatching(/ya se devolvió/) },
        ],
        [{ outcome: 'PAYMENT_REQUIRED' }, { code: 'PAYMENT_REQUIRED', error: YA_NO_ESTA_PAGADA }],
        [{ outcome: 'CONFIRMING_PAYMENT' }, { error: expect.stringMatching(/Confirmando el pago/) }],
        [{ outcome: 'NOT_FOUND' }, { error: 'Ese pedido no existe en este negocio.' }],
      ] as const) {
        mockYaSeEntrego.mockResolvedValue(resultado)
        expect(await responde('DELIVERED_NO_ARRIVAL', true)).toEqual({ ok: false, ...esperado })
      }
      expect(mockAudit).not.toHaveBeenCalled()
    })

    it('de otro negocio, o uno que no existe en éste, no se toca', async () => {
      const args = { orderId: 'ord1', action: 'DELIVERED_NO_ARRIVAL', confirm: true }
      await expect(call('online_order_respond', { ...args, venueId: 'foreign' })).rejects.toThrow(/out of scope/)
      mockGetInboxOrder.mockResolvedValue(null)
      expect(parse(await call('online_order_respond', { ...args, venueId: 'v1' }))).toEqual({
        ok: false,
        error: 'Ese pedido no existe en este negocio.',
      })
      expect(mockYaSeEntrego).not.toHaveBeenCalled()
    })

    it('la descripción no promete un aviso a la clienta, y «Ya llegó» no se puede marcar desde aquí', () => {
      const d = descriptions.get('online_order_respond')!
      expect(d).toMatch(/DELIVERED_NO_ARRIVAL \(«Ya se entregó»\).*no se le avisa al cliente/)
      expect(d).toMatch(/«Ya llegó».*la caja/)
      const { action } = shapes.get('online_order_respond')!
      expect(action.options).toEqual(['ACCEPT', 'REJECT', 'READY', 'DELIVERED', 'CANCEL', 'PREPARE_NOW', 'DELIVERED_NO_ARRIVAL'])
    })
  })

  describe('hz:be9ff982:D1 · la casilla «Tarjeta con la caja apagada» (cardAlLlegar)', () => {
    const CAMBIO = { venueId: 'v1', changes: { cardAlLlegar: true } }
    const RESUMEN = 'Tarjeta con la caja apagada: no → sí'
    /** Todo lo que pide la casilla, cumplido, con la casilla apagada. */
    const LISTA = { ...AJUSTES, requiresAcceptance: false, prepareOnArrival: true, cardOnlineNadie: true, cardAlLlegar: false }
    const SIN_CAJA =
      'Ninguna caja puede recibir pedidos pagados todavía: actualiza la terminal o el POS y ábrelo una vez con alguien que pueda cobrar.'

    it('settings: se lee con los demás ajustes, y la descripción dice qué es y qué exige', async () => {
      mockGetSettings.mockResolvedValue({ ...AJUSTES, cardAlLlegar: true })
      const r = parse(await call('online_ordering_settings', { venueId: 'v1' }))
      expect(r.ajustes).toMatchObject({ cardAlLlegar: true, cardLlegada: { enabled: true, offeredNow: false } })
      expect(descriptions.get('online_ordering_settings')).toMatch(/cardAlLlegar.*al pedir.*cuando llegue.*cardLlegada.*offeredNow/)
    })

    it('configure: la vista previa enseña «no → sí» y qué cambia para la clienta; apagarla, sólo su renglón', async () => {
      mockGetSettings.mockResolvedValue(LISTA)
      const prender = parse(await call('online_ordering_configure', CAMBIO))
      expect(prender).toMatchObject({ ok: false, requiresConfirmation: true })
      expect(prender.preview.cambios).toEqual([{ campo: 'cardAlLlegar', de: false, a: true, resumen: RESUMEN }])
      expect(prender.preview.efecto).toBe(
        'Con la caja apagada, al cliente se le cobra su tarjeta AL PEDIR y su pedido se prepara cuando llegue.',
      )
      expect(mockUpdateSettings).not.toHaveBeenCalled()

      mockGetSettings.mockResolvedValue({ ...AJUSTES, cardAlLlegar: true })
      const { preview } = parse(await call('online_ordering_configure', { venueId: 'v1', changes: { cardAlLlegar: false } }))
      expect(preview.cambios).toEqual([{ campo: 'cardAlLlegar', de: true, a: false, resumen: 'Tarjeta con la caja apagada: sí → no' }])
      expect(preview).not.toHaveProperty('efecto')
    })

    it('configure: al confirmar la guarda y la audita; lo que falta para prenderla se dice con su mensaje, sin escribir', async () => {
      mockUpdateSettings.mockResolvedValue({ ...AJUSTES, cardAlLlegar: true })
      expect(parse(await call('online_ordering_configure', { ...CAMBIO, confirm: true }))).toMatchObject({
        ok: true,
        ajustes: { cardAlLlegar: true },
      })
      expect(mockUpdateSettings).toHaveBeenCalledWith('v1', { cardAlLlegar: true }, 's1')
      expect(mockAudit).toHaveBeenCalledTimes(1)
      mockAudit.mockClear()

      const falta = 'Para cobrar con tarjeta al pedir con la caja apagada, prende antes «Pedir con la caja apagada».'
      mockUpdateSettings.mockRejectedValue(new ConflictError(falta, 'CARD_AL_LLEGAR_REQUIRES', { falta: 'AL_LLEGAR' }))
      expect(parse(await call('online_ordering_configure', { ...CAMBIO, confirm: true }))).toEqual({
        ok: false,
        code: 'CARD_AL_LLEGAR_REQUIRES',
        sinCambios: true,
        error: `${falta} No se aplicó ningún cambio.`,
      })
      expect(mockAudit).not.toHaveBeenCalled()
      expect(descriptions.get('online_ordering_configure')).toMatch(/cardAlLlegar.*CARD_AL_LLEGAR_REQUIRES/)
    })

    it.each<[string, Record<string, unknown>, boolean, string]>([
      [
        'NADIE',
        { requiresAcceptance: true },
        true,
        'Para cobrar con tarjeta al pedir con la caja apagada, la tienda debe estar en «No, entran solos».',
      ],
      [
        'AL_LLEGAR',
        { prepareOnArrival: false },
        true,
        'Para cobrar con tarjeta al pedir con la caja apagada, prende antes «Pedir con la caja apagada».',
      ],
      [
        'TARJETA_NADIE',
        { cardOnlineNadie: false },
        true,
        'Para cobrar con tarjeta al pedir con la caja apagada, prende antes el pago con tarjeta de «No, entran solos».',
      ],
      ['CAJA', {}, false, SIN_CAJA],
    ])('configure: la vista previa ya dice que falta %s, sin escribir', async (_falta, actual, hayCaja, mensaje) => {
      mockGetSettings.mockResolvedValue({ ...LISTA, ...actual })
      mockHayPagados.mockResolvedValue(hayCaja)
      expect(parse(await call('online_ordering_configure', CAMBIO))).toEqual({
        ok: false,
        code: 'CARD_AL_LLEGAR_REQUIRES',
        sinCambios: true,
        error: `${mensaje.replace(/\.$/, '')}. No se aplicó ningún cambio.`,
      })
      expect(mockUpdateSettings).not.toHaveBeenCalled()
    })

    it('configure: prender las cuatro cosas en el mismo cambio pasa a la vista previa normal', async () => {
      mockGetSettings.mockResolvedValue({ ...AJUSTES, requiresAcceptance: true, prepareOnArrival: false, cardOnlineNadie: false })
      const changes = { requiresAcceptance: false, prepareOnArrival: true, cardOnlineNadie: true, cardAlLlegar: true }
      const r = parse(await call('online_ordering_configure', { venueId: 'v1', changes }))
      expect(r).toMatchObject({ requiresConfirmation: true })
      expect(r.preview.efecto).toBeDefined()
    })

    it('configure: apagarla o repetirla ya prendida no pregunta por lo que falta', async () => {
      mockHayPagados.mockResolvedValue(false)
      mockGetSettings.mockResolvedValue({ ...LISTA, cardAlLlegar: true })
      await call('online_ordering_configure', { venueId: 'v1', changes: { cardAlLlegar: false } })
      const repetir = parse(await call('online_ordering_configure', { venueId: 'v1', changes: { cardAlLlegar: true, minOrderAmount: 5 } }))
      expect(repetir).toMatchObject({ requiresConfirmation: true })
      expect(mockHayPagados).not.toHaveBeenCalled()
    })

    it('de otro negocio o sin online-orders:manage no se cambia', async () => {
      await expect(call('online_ordering_configure', { ...CAMBIO, venueId: 'foreign', confirm: true })).rejects.toThrow(/out of scope/)
      mockRequirePermission.mockImplementationOnce(() => {
        throw new Error('Missing permission online-orders:manage')
      })
      await expect(call('online_ordering_configure', { ...CAMBIO, confirm: true })).rejects.toThrow(/Missing permission/)
      expect(mockUpdateSettings).not.toHaveBeenCalled()
    })
  })

  describe('online_ordering_settings y online_ordering_configure: el interruptor, su rechazo y el aviso de cajas viejas', () => {
    const VIEJA = {
      deviceKey: 'SERIAL1',
      terminalId: 't1',
      nombre: 'Caja 1',
      app: 'TPV_PAX',
      version: '2.30.0',
      camino: 'AVISO_TPV',
    }

    it('settings trae prepareOnArrival, alLlegarBloqueo NO_AL_LLEGAR_DEVICE y las cajas viejas (sin duplicarlos)', async () => {
      mockGetSettings.mockResolvedValue({ ...AJUSTES, prepareOnArrival: false })
      mockEstadoDeCajas.mockResolvedValue({ hayCapaz: false, viejas: [VIEJA] })
      const r = parse(await call('online_ordering_settings', { venueId: 'v1' }))
      expect(r.ajustes).toMatchObject({ prepareOnArrival: false, alLlegarBloqueo: 'NO_AL_LLEGAR_DEVICE', alLlegarCajasViejas: [VIEJA] })
      expect(r).not.toHaveProperty('alLlegarCajasViejas')
      // La vista de ajustes pide las viejas; el MCP nunca anota una señal.
      expect(mockEstadoDeCajas).toHaveBeenCalledWith('v1', expect.any(Date), expect.anything(), { conViejas: true })
      expect(descriptions.get('online_ordering_settings')).toMatch(/al llegar/i)
    })

    it('settings con una caja capaz: alLlegarBloqueo null', async () => {
      const r = parse(await call('online_ordering_settings', { venueId: 'v1' }))
      expect(r.ajustes).toMatchObject({ alLlegarBloqueo: null, alLlegarCajasViejas: [] })
    })

    it('configure: prender sin caja capaz se dice ANTES de la vista previa (NO_AL_LLEGAR_DEVICE), sin escribir ni auditar', async () => {
      mockEstadoDeCajas.mockResolvedValue({ hayCapaz: false, viejas: [] })
      const r = parse(await call('online_ordering_configure', { venueId: 'v1', changes: { prepareOnArrival: true } }))
      // T7#5: dice que no se aplicó NINGÚN cambio (tampoco los otros del mismo pedido ni la disponibilidad).
      expect(r).toEqual({
        ok: false,
        code: 'NO_AL_LLEGAR_DEVICE',
        sinCambios: true,
        error: `${MENSAJE_NO_AL_LLEGAR_DEVICE}. No se aplicó ningún cambio.`,
      })
      expect(mockSetAvailability).not.toHaveBeenCalled()
      expect(mockUpdateSettings).not.toHaveBeenCalled()
      expect(mockAudit).not.toHaveBeenCalled()
    })

    it('configure: la vista previa dice «no → sí» y avisa las cajas viejas (no bloquean)', async () => {
      mockEstadoDeCajas.mockResolvedValue({ hayCapaz: true, viejas: [VIEJA] })
      const r = parse(await call('online_ordering_configure', { venueId: 'v1', changes: { prepareOnArrival: true } }))
      expect(r).toMatchObject({ ok: false, requiresConfirmation: true })
      expect(r.preview.cambios).toEqual([
        { campo: 'prepareOnArrival', de: undefined, a: true, resumen: expect.stringMatching(/: no → sí$/) },
      ])
      expect(r.preview.alLlegarCajasViejas).toEqual([VIEJA])
      expect(r.preview.avisoCajasViejas).toMatch(/1 caja/)
      expect(mockUpdateSettings).not.toHaveBeenCalled()
    })

    it('configure: si al confirmar el servicio rechaza NO_AL_LLEGAR_DEVICE (la caja dejó de contar), texto claro y sin auditar', async () => {
      mockUpdateSettings.mockRejectedValue(new ConflictError(MENSAJE_NO_AL_LLEGAR_DEVICE, 'NO_AL_LLEGAR_DEVICE'))
      const r = parse(await call('online_ordering_configure', { venueId: 'v1', changes: { prepareOnArrival: true }, confirm: true }))
      expect(r).toEqual({
        ok: false,
        code: 'NO_AL_LLEGAR_DEVICE',
        sinCambios: true,
        error: `${MENSAJE_NO_AL_LLEGAR_DEVICE}. No se aplicó ningún cambio.`,
      })
      expect(mockSetAvailability).not.toHaveBeenCalled()
      expect(mockAudit).not.toHaveBeenCalled()
    })

    it('configure: al aplicar responde también el aviso de cajas viejas y el bloqueo (de la vista de ajustes)', async () => {
      mockUpdateSettings.mockResolvedValue({ ...AJUSTES, prepareOnArrival: true })
      mockEstadoDeCajas.mockResolvedValue({ hayCapaz: true, viejas: [VIEJA] })
      const r = parse(await call('online_ordering_configure', { venueId: 'v1', changes: { prepareOnArrival: true }, confirm: true }))
      expect(r).toMatchObject({ ok: true, ajustes: { prepareOnArrival: true }, alLlegarBloqueo: null, alLlegarCajasViejas: [VIEJA] })
      expect(mockAudit).toHaveBeenCalledWith(scope, expect.objectContaining({ action: 'ONLINE_ORDERING_CONFIGURED_VIA_MCP' }))
    })

    describe('hz:a5bfc2b4:D1: cuántas bebidas acepta la barra por salida de clase (bebidasPorSalida)', () => {
      beforeEach(() => mockGetSettings.mockResolvedValue({ ...AJUSTES, bebidasPorSalida: 6 }))

      it('settings lo devuelve y lo explica', async () => {
        const r = parse(await call('online_ordering_settings', { venueId: 'v1' }))
        expect(r.ajustes.bebidasPorSalida).toBe(6)
        expect(descriptions.get('online_ordering_settings')).toMatch(/bebidasPorSalida.*salida/)
      })

      it('configure: la vista previa dice «6 → 10» sin escribir; al confirmar, se guarda y la bitácora trae el «de → a»', async () => {
        const cambio = { campo: 'bebidasPorSalida', de: 6, a: 10, resumen: expect.stringMatching(/salida.*: 6 → 10$/i) }
        const args = { venueId: 'v1', changes: { bebidasPorSalida: 10 } }
        expect(parse(await call('online_ordering_configure', args)).preview.cambios).toEqual([cambio])
        expect(mockUpdateSettings).not.toHaveBeenCalled()

        mockUpdateSettings.mockResolvedValue({ ...AJUSTES, bebidasPorSalida: 10 })
        const r = parse(await call('online_ordering_configure', { ...args, confirm: true }))
        expect(r).toMatchObject({ ok: true, ajustes: { bebidasPorSalida: 10 } })
        expect(mockUpdateSettings).toHaveBeenCalledWith('v1', { bebidasPorSalida: 10 }, 's1')
        expect(mockAudit).toHaveBeenCalledWith(scope, expect.objectContaining({ data: expect.objectContaining({ cambios: [cambio] }) }))
        expect(descriptions.get('online_ordering_configure')).toMatch(/bebidasPorSalida.*1 a 100/)
      })

      it('configure: de 1 a 100, con el esquema del panel', () => {
        const { changes } = shapes.get('online_ordering_configure')!
        const acepta = (n: number) => changes.safeParse({ bebidasPorSalida: n }).success
        expect([0, 1, 100, 101].map(acepta)).toEqual([false, true, true, false])
      })
    })

    it('regresión: apagar o cambiar otra cosa no consulta las cajas antes de la vista previa', async () => {
      mockGetSettings.mockResolvedValue({ ...AJUSTES, prepareOnArrival: true })
      await call('online_ordering_configure', { venueId: 'v1', changes: { prepareOnArrival: false } })
      await call('online_ordering_configure', { venueId: 'v1', changes: { minOrderAmount: 80 } })
      expect(mockEstadoDeCajas).not.toHaveBeenCalled()
    })
  })

  describe('online_saved_order_cancel', () => {
    const fila = (extra: Record<string, unknown> = {}) => ({
      id: 'g1',
      folio: '042',
      status: 'GUARDADO',
      total: new Prisma.Decimal('230.00'),
      valeHasta: new Date(Date.now() + 3_600_000),
      abrimos: null,
      createdAt: new Date(),
      request: { items: [{ productId: 'p1', quantity: 2 }], customer: { name: 'Ana L.' } },
      ...extra,
    })
    beforeAll(() => {
      process.env.ACCESS_TOKEN_SECRET = process.env.ACCESS_TOKEN_SECRET || 'test-secret'
    })
    /** Codex C3: la confirmación lleva el token de la vista previa de ESTE guardado. */
    const confirmar = async (args: Record<string, unknown> = { venueId: 'v1', guardadoId: 'g1' }) => {
      const { confirmationToken } = parse(await call('online_saved_order_cancel', args))
      return call('online_saved_order_cancel', { ...args, confirm: true, confirmationToken })
    }
    beforeEach(() => {
      prismaMock.onlineOrderGuardado.findFirst.mockResolvedValue(fila() as never)
      prismaMock.product.findMany.mockResolvedValue([{ id: 'p1', name: 'Flautas' }] as never)
      prismaMock.modifier.findMany.mockResolvedValue([] as never)
    })

    it('sin confirm: vista previa «Guardado → Cancelado» con folio, cliente, total en pesos y platillos; no cancela', async () => {
      const r = parse(await call('online_saved_order_cancel', { venueId: 'v1', guardadoId: 'g1' }))
      expect(mockRequirePermission).toHaveBeenCalledWith('orders:cancel-unpaid', 'v1')
      expect(prismaMock.onlineOrderGuardado.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'g1', venueId: 'v1' } }))
      expect(r).toMatchObject({
        ok: false,
        requiresConfirmation: true,
        preview: { folio: '042', cliente: 'Ana L.', total: 230, platillos: ['2 × Flautas'], estado: 'Guardado → Cancelado' },
      })
      expect(r.preview.efecto).toMatch(/no se le cobró nada/i)
      expect(mockCancelarGuardado).not.toHaveBeenCalled()
      expect(mockAudit).not.toHaveBeenCalled()
    })

    it('hz:a5bfc2b4:D1: uno para la salida de una clase dice de cuál y hasta cuándo vale HOY (el cierre), nunca su techo; uno normal, nada de eso', async () => {
      const normal = parse(await call('online_saved_order_cancel', { venueId: 'v1', guardadoId: 'g1' }))
      expect(Object.keys(normal.preview)).toEqual(['accion', 'folio', 'cliente', 'total', 'platillos', 'estado', 'efecto'])

      const [empieza, sale] = [14, 15].map(h => new Date(Date.UTC(2026, 11, 3, h)))
      prismaMock.onlineOrderGuardado.findFirst.mockResolvedValue(fila({ salidaDeReservaId: 'r1' }) as never)
      prismaMock.$queryRaw.mockResolvedValueOnce([
        { id: 'g1', clase: 'Yoga', empieza, salida: sale, enPie: true, timezone: 'America/Mexico_City', hours: DE_7_A_21, prepMinutes: 15 },
      ] as never)
      const r = parse(await call('online_saved_order_cancel', { venueId: 'v1', guardadoId: 'g1' }))
      expect(r.preview).toMatchObject({
        folio: '042',
        salida: { hora: '2026-12-03T15:00:00.000Z', clase: 'Yoga' },
        valeHasta: '2026-12-04T03:00:00.000Z',
      })
    })

    it('con confirm: cancela por la puerta MCP con la persona conectada y la procedencia (la bitácora la escribe sólo quien gana)', async () => {
      mockCancelarGuardado.mockResolvedValue({ outcome: 'CANCELADO' })
      const r = parse(await confirmar())
      expect(mockCancelarGuardado).toHaveBeenCalledWith({
        venueId: 'v1',
        guardadoId: 'g1',
        por: 'MCP',
        staffId: 's1',
        procedencia: { source: 'customer-mcp' },
      })
      expect(r).toMatchObject({ ok: true, outcome: 'CANCELADO' })
      // Sin una segunda bitácora: la del servicio ya lleva la procedencia del MCP y sólo la escribe el que gana.
      expect(mockAudit).not.toHaveBeenCalled()
    })

    it.each([
      ['LLEGO', { status: 'LLEGO' }, { ok: false, outcome: 'YA_LLEGO' }],
      ['vencido', { valeHasta: new Date(Date.now() - 1000) }, { ok: false, outcome: 'VENCIDO' }],
      ['cancelado', { status: 'CANCELADO', cerradoAt: new Date() }, { ok: true, sinCambios: true, outcome: 'CANCELADO' }],
      [
        'cancelado por la clienta',
        { status: 'CANCELADO_POR_CLIENTA', cerradoAt: new Date() },
        { ok: true, sinCambios: true, outcome: 'CANCELADO_POR_CLIENTA' },
      ],
    ])('vista previa sobre uno %s: su estado real, sin vista previa ni escritura', async (_n, extra, esperado) => {
      prismaMock.onlineOrderGuardado.findFirst.mockResolvedValue(fila(extra) as never)
      const r = parse(await call('online_saved_order_cancel', { venueId: 'v1', guardadoId: 'g1' }))
      expect(r).toMatchObject(esperado)
      expect(r.requiresConfirmation).toBeUndefined()
      expect(mockCancelarGuardado).not.toHaveBeenCalled()
    })

    it('ya llegó: dice cómo quitar la cuenta de hoy (CANCELAR en online_order_respond)', async () => {
      mockCancelarGuardado.mockResolvedValue({ outcome: 'YA_LLEGO' })
      const r = parse(await confirmar())
      expect(r).toMatchObject({ ok: false, outcome: 'YA_LLEGO', error: expect.stringMatching(/online_order_respond/) })
    })

    it.each([
      ['VENCIDO', { ok: false, outcome: 'VENCIDO' }],
      ['CANCELADO_POR_CLIENTA', { ok: true, sinCambios: true, outcome: 'CANCELADO_POR_CLIENTA' }],
    ])(
      'con confirm, el desenlace %s del servicio (cambió entre la vista previa y la confirmación) se dice tal cual',
      async (outcome, esperado) => {
        mockCancelarGuardado.mockResolvedValue({ outcome })
        expect(parse(await confirmar())).toMatchObject(esperado)
      },
    )

    it('uno que no existe en este negocio: texto, sin vista previa; con confirm, el 404 del servicio también es texto', async () => {
      prismaMock.onlineOrderGuardado.findFirst.mockResolvedValue(null as never)
      expect(parse(await call('online_saved_order_cancel', { venueId: 'v1', guardadoId: 'g9' }))).toMatchObject({
        ok: false,
        error: 'Ese pedido guardado no existe en este negocio.',
      })
      mockCancelarGuardado.mockRejectedValue(new NotFoundError('Pedido guardado no encontrado', 'GUARDADO_NOT_FOUND'))
      // La vista previa de un guardado que no existe no da token: la confirmación con el token de uno que sí existía (borrado después).
      prismaMock.onlineOrderGuardado.findFirst.mockResolvedValueOnce(fila({ id: 'g9' }) as never)
      expect(parse(await confirmar({ venueId: 'v1', guardadoId: 'g9' }))).toMatchObject({
        ok: false,
        error: 'Ese pedido guardado no existe en este negocio.',
      })
    })

    it('C3: confirm sin token, con un token falso o con el de OTRO guardado no cancela: devuelve la vista previa con su token', async () => {
      const { confirmationToken: deOtro } = parse(await call('online_saved_order_cancel', { venueId: 'v1', guardadoId: 'g2' }))
      for (const confirmationToken of [undefined, 'falso', deOtro]) {
        const r = parse(await call('online_saved_order_cancel', { venueId: 'v1', guardadoId: 'g1', confirm: true, confirmationToken }))
        expect(r).toMatchObject({ ok: false, requiresConfirmation: true, preview: { estado: 'Guardado → Cancelado' } })
        expect(typeof r.confirmationToken).toBe('string')
      }
      expect(mockCancelarGuardado).not.toHaveBeenCalled()
    })

    it('C3: el token de la vista previa de otro negocio tampoco sirve aquí', async () => {
      const otro = parse(await call('online_saved_order_cancel', { venueId: 'v1', guardadoId: 'g1' }))
      const { issueConfirmation } = jest.requireActual('@/mcp/confirmation')
      const deOtroNegocio = issueConfirmation(scope, 'online_saved_order_cancel', { venueId: 'v2', guardadoId: 'g1' })
      expect(deOtroNegocio).not.toBe(otro.confirmationToken)
      const r = parse(
        await call('online_saved_order_cancel', { venueId: 'v1', guardadoId: 'g1', confirm: true, confirmationToken: deOtroNegocio }),
      )
      expect(r).toMatchObject({ requiresConfirmation: true })
      expect(mockCancelarGuardado).not.toHaveBeenCalled()
    })

    it('C3: repetir la confirmación con el mismo token es seguro (el servicio dice que ya estaba cancelado)', async () => {
      const args = { venueId: 'v1', guardadoId: 'g1' }
      const { confirmationToken } = parse(await call('online_saved_order_cancel', args))
      // El servicio es la única escritura y es idempotente: la segunda vez encuentra el guardado ya cancelado y no escribe bitácora.
      mockCancelarGuardado.mockResolvedValue({ outcome: 'CANCELADO' })
      for (let i = 0; i < 2; i++) {
        expect(parse(await call('online_saved_order_cancel', { ...args, confirm: true, confirmationToken }))).toMatchObject({
          ok: true,
          outcome: 'CANCELADO',
        })
      }
      expect(mockCancelarGuardado).toHaveBeenCalledTimes(2)
      expect(mockCancelarGuardado).toHaveBeenNthCalledWith(2, expect.objectContaining({ venueId: 'v1', guardadoId: 'g1' }))
      expect(mockAudit).not.toHaveBeenCalled()
    })

    it('un venue fuera de scope se rechaza antes de leer', async () => {
      await expect(call('online_saved_order_cancel', { venueId: 'foreign', guardadoId: 'g1' })).rejects.toThrow(/out of scope/)
      expect(prismaMock.onlineOrderGuardado.findFirst).not.toHaveBeenCalled()
    })

    it('el id del guardado usa el MISMO Zod de la API (id seguro)', () => {
      const id = shapes.get('online_saved_order_cancel')!.guardadoId
      expect(id.safeParse('g 1').error.issues[0].message).toBe('Pedido guardado inválido')
      expect(id.safeParse('x'.repeat(41)).success).toBe(false)
      expect(id.safeParse('g1').success).toBe(true)
    })
  })
})
