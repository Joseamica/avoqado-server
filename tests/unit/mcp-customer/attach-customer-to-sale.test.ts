/**
 * `attach_customer_to_sale` — el operador le pide a su IA «agrégale Dany a la venta ORD-…». Escribe (liga al cliente y puede
 * dar un sello), así que: permiso exacto, venue propio, resolver-no-adivinar, vista previa obligatoria y auditoría.
 */
import { registerLateStampTools } from '../../../src/mcp/tools/lateStamp'
import type { McpScope } from '../../../src/mcp/scope'
import { conectarPorElCatalogo, pasoUnoYDos } from '../../__helpers__/mcp-por-el-catalogo'

const mockAttach = jest.fn()
const mockPreview = jest.fn()
const mockAudit = jest.fn()
const mockOrderFindMany = jest.fn()
const mockOrderFindFirst = jest.fn()
const mockPaymentFindFirst = jest.fn()
const mockCustomerFindFirst = jest.fn()
const mockVenueFindUnique = jest.fn()
const mockQuedo = jest.fn()
const mockVisita = jest.fn()
const mockRequirePermission = jest.fn()
const mockActor = jest.fn()

jest.mock('@/services/mobile/order.mobile.service', () => ({ attachCustomerToOrder: (...a: unknown[]) => mockAttach(...a) }))
jest.mock('@/services/shared/loyaltyOnLateCustomer', () => ({ previewSaleStamp: (...a: unknown[]) => mockPreview(...a) }))
// hz:95925cb6:D13: la ficha que quedó se resuelve aparte (integración); aquí, una ficha que no se juntó.
jest.mock('@/services/customer/fichaVigente', () => ({ fichaVigente: async (_venueId: string, id: string) => id }))
// hz:39ee10e9:D9: cuánto gana y lo que de verdad se acreditó se prueban contra la base (`ensena/clienteEnVenta`); aquí, las palabras.
const mockTarjeta = jest.fn()
const mockLeLlega = jest.fn()
const mockGanaHoy = jest.fn()
const mockGano = jest.fn()
jest.mock('@/services/wallet/stampLedger.service', () => ({ getStampCardStatus: (...a: unknown[]) => mockTarjeta(...a) }))
jest.mock('@/services/wallet/firstStampEmail.service', () => ({ leLlegariaSuTarjeta: (...a: unknown[]) => mockLeLlega(...a) }))
jest.mock('@/services/exchanges/exchangeMarks', () => ({ esVentaNuevaDeCambio: async () => false }))
jest.mock('@/services/shared/ligaDeClienteEnVenta', () => ({
  esVentaYaCobrada: (v: { paymentStatus: string }) => ['PAID', 'REFUNDED'].includes(v.paymentStatus),
}))
jest.mock('@/mcp/tools/payments', () => ({
  loQueGanaHoy: (...a: unknown[]) => mockGanaHoy(...a),
  loQueGano: (...a: unknown[]) => mockGano(...a),
}))
jest.mock('@/mcp/audit', () => ({ auditMcpWrite: (...a: unknown[]) => mockAudit(...a) }))
jest.mock('@/mcp/guard', () => ({
  createGuard: () => ({
    venueFilter: (v: string) => {
      if (v === 'foreign') throw new Error('ScopeError: venue out of scope')
      return { venueId: { in: [v] } }
    },
    requirePermission: (...a: unknown[]) => mockRequirePermission(...a),
    customerAttributionActor: () => mockActor(),
  }),
}))
jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    order: {
      findMany: (...a: unknown[]) => mockOrderFindMany(...a),
      findFirst: (...a: unknown[]) => mockOrderFindFirst(...a),
      findFirstOrThrow: (...a: unknown[]) => mockQuedo(...a),
    },
    customerOrderMetric: { findUnique: (...a: unknown[]) => mockVisita(...a) },
    payment: { findFirst: (...a: unknown[]) => mockPaymentFindFirst(...a) },
    customer: { findFirst: (...a: unknown[]) => mockCustomerFindFirst(...a) },
    venue: { findUnique: (...a: unknown[]) => mockVenueFindUnique(...a) },
  },
}))

const handlers = new Map<string, (a: Record<string, unknown>, e: unknown) => Promise<{ content: Array<{ text: string }> }>>()
const scope = { staffId: 's1', activeOrg: 'o1', allowedVenueIds: ['v1'], perVenueAccess: new Map() } as McpScope
const call = (args: Record<string, unknown>) => handlers.get('attach_customer_to_sale')!(args, {})
const parse = (r: { content: Array<{ text: string }> }) => JSON.parse(r.content[0].text)

const VENTA = {
  id: 'order-1',
  orderNumber: 'ORD-1790121567183',
  total: 85,
  createdAt: new Date('2026-10-14T16:09:00Z'),
  paymentStatus: 'PAID',
  payments: [{ id: 'pay-1' }],
}
const DANY = { id: 'cust-1', firstName: 'Dany', lastName: null, phone: '+525543453965' }
const VISTA_SI = {
  orderNumber: VENTA.orderNumber,
  decision: 'ELIGIBLE',
  stampsEnabled: true,
  dailyLimitReached: false,
  minutosDesdeElCobro: 12,
  premio: { total: 85, base: 85, sinSello: false },
}
/** La venta como está antes de ponerle cliente. */
const SIN_CLIENTE = {
  ...{ customerId: null, customerName: null, customerPhone: null, customerEmail: null, total: 85, createdAt: VENTA.createdAt },
  ...{ venue: { timezone: 'America/Mexico_City' }, orderCustomers: [], _count: { orderCustomers: 0 } },
}
const SELLO = { stampsEnabled: true, stamped: true, reason: null, stampsEarned: 3, stampsRequired: 7, rewardReady: false }

beforeAll(() => {
  registerLateStampTools({ tool: (...a: unknown[]) => handlers.set(a[0] as string, a[a.length - 1] as never) } as never, scope)
})
beforeEach(() => {
  jest.clearAllMocks()
  mockOrderFindMany.mockResolvedValue([VENTA])
  mockOrderFindFirst.mockResolvedValue(SIN_CLIENTE)
  mockTarjeta.mockResolvedValue({ stampsEarned: 2, stampsRequired: 7, rewardLabel: 'Un café gratis' })
  mockLeLlega.mockResolvedValue(false)
  mockGanaHoy.mockResolvedValue({ puntos: 0, sello: true })
  mockGano.mockResolvedValue(['1 sello'])
  mockVisita.mockResolvedValue({ id: 'm1' })
  mockQuedo.mockResolvedValue({ paymentStatus: 'PAID', loyaltyEligibleAt: new Date(), loyaltyProcessedAt: new Date() })
  mockActor.mockReturnValue({ staffId: 's1', canAssignHistorical: true, canAttachAtReceipt: true })
  mockCustomerFindFirst.mockResolvedValue(DANY)
  mockPreview.mockResolvedValue(VISTA_SI)
  mockAttach.mockResolvedValue({ id: 'order-1', loyalty: SELLO })
  mockVenueFindUnique.mockResolvedValue({ timezone: 'America/Mexico_City' })
})

describe('attach_customer_to_sale', () => {
  it('fuera de alcance / sin permiso: no escribe', async () => {
    await expect(call({ venueId: 'foreign', orderNumber: 'ORD-1', customerId: 'cust-1' })).rejects.toThrow('out of scope')
    mockRequirePermission.mockImplementationOnce(() => {
      throw new Error('Missing permission payments:create for venue v1')
    })
    await expect(call({ venueId: 'v1', orderNumber: 'ORD-1', customerId: 'cust-1', confirm: true })).rejects.toThrow('payments:create')
    expect(mockAttach).not.toHaveBeenCalled()
  })

  it('pide la permission EXACTA del endpoint del POS', async () => {
    await call({ venueId: 'v1', orderNumber: VENTA.orderNumber, customerId: 'cust-1' })
    expect(mockRequirePermission).toHaveBeenCalledWith('payments:create', 'v1')
  })

  it('exige exactamente uno de orderNumber / paymentId', async () => {
    const out = parse(await call({ venueId: 'v1', customerId: 'cust-1' }))
    expect(out).toMatchObject({ ok: false, needsInput: true })
    const dos = parse(await call({ venueId: 'v1', orderNumber: 'ORD-1', paymentId: 'p1', customerId: 'cust-1' }))
    expect(dos.needsInput).toBe(true)
  })

  it('🔴 número de orden repetido: lista candidatas y NO elige', async () => {
    mockOrderFindMany.mockResolvedValue([VENTA, { ...VENTA, id: 'order-2' }])
    const out = parse(await call({ venueId: 'v1', orderNumber: VENTA.orderNumber, customerId: 'cust-1', confirm: true }))
    expect(out).toMatchObject({ ok: false, ambiguous: true })
    expect(out.matches).toHaveLength(2)
    expect(mockAttach).not.toHaveBeenCalled()
  })

  it('🔴 cada candidata trae el paymentId de su cobro (algo que la tool SÍ acepta) y con él se resuelve la venta', async () => {
    const otra = { ...VENTA, id: 'order-2', createdAt: new Date('2026-10-14T18:30:00Z'), payments: [{ id: 'pay-2' }] }
    mockOrderFindMany.mockResolvedValue([VENTA, otra])
    const out = parse(await call({ venueId: 'v1', orderNumber: VENTA.orderNumber, customerId: 'cust-1' }))
    expect(out.ambiguous).toBe(true)
    expect(out.error).toMatch(/pásame el paymentId de la que sea/)
    expect(out.matches.map((m: { paymentId: string }) => m.paymentId)).toEqual(['pay-1', 'pay-2'])
    // El cobro que se lee es el último COMPLETADO que no es reembolso, y `type` puede venir NULL (mismo filtro que el sello tardío).
    expect(mockOrderFindMany.mock.calls[0][0].select.payments).toEqual({
      where: { status: 'COMPLETED', OR: [{ type: null }, { type: { not: 'REFUND' } }] },
      select: { id: true },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: 1,
    })

    mockPaymentFindFirst.mockResolvedValue({ order: { id: 'order-2', orderNumber: VENTA.orderNumber } })
    const elegida = parse(await call({ venueId: 'v1', paymentId: out.matches[1].paymentId, customerId: 'cust-1' }))
    expect(mockPaymentFindFirst.mock.calls[0][0].where).toEqual({ id: 'pay-2', venueId: 'v1' })
    expect(elegida.requiresConfirmation).toBe(true)
    expect(mockPreview).toHaveBeenCalledWith({ venueId: 'v1', orderId: 'order-2', customerId: 'cust-1' })
  })

  it('candidata sin cobro completado (cuenta abierta): paymentId null, no inventa uno', async () => {
    mockOrderFindMany.mockResolvedValue([VENTA, { ...VENTA, id: 'order-2', payments: [] }])
    const out = parse(await call({ venueId: 'v1', orderNumber: VENTA.orderNumber, customerId: 'cust-1' }))
    expect(out.matches[1].paymentId).toBeNull()
  })

  it('cada candidata trae también la hora LOCAL del negocio (16:09Z = 10:09 en CDMX)', async () => {
    mockOrderFindMany.mockResolvedValue([VENTA, { ...VENTA, id: 'order-2' }])
    const out = parse(await call({ venueId: 'v1', orderNumber: VENTA.orderNumber, customerId: 'cust-1' }))
    expect(mockVenueFindUnique.mock.calls[0][0]).toEqual({ where: { id: 'v1' }, select: { timezone: true } })
    expect(out.timezone).toBe('America/Mexico_City')
    expect(out.matches[0]).toMatchObject({ createdAt: '2026-10-14T16:09:00.000Z', createdAtLocal: '2026-10-14 10:09' })
  })

  it('número con más coincidencias de las que se muestran: lo DICE (no recorta en silencio) y no elige', async () => {
    mockOrderFindMany.mockResolvedValue(Array.from({ length: 6 }, (_, i) => ({ ...VENTA, id: `order-${i}` })))
    const out = parse(await call({ venueId: 'v1', orderNumber: VENTA.orderNumber, customerId: 'cust-1', confirm: true }))
    expect(out).toMatchObject({ ok: false, ambiguous: true, hayMasCoincidencias: true })
    expect(out.matches).toHaveLength(5)
    expect(mockAttach).not.toHaveBeenCalled()
  })

  it('busca la venta y el cliente SÓLO en el venue pedido', async () => {
    await call({ venueId: 'v1', orderNumber: VENTA.orderNumber, customerId: 'cust-1' })
    expect(mockOrderFindMany.mock.calls[0][0].where).toMatchObject({ venueId: 'v1' })
    expect(mockCustomerFindFirst.mock.calls[0][0].where).toEqual({ id: 'cust-1', venueId: 'v1', active: true })
  })

  it('por paymentId también resuelve la venta del venue', async () => {
    mockPaymentFindFirst.mockResolvedValue({ order: { id: 'order-1', orderNumber: VENTA.orderNumber } })
    const out = parse(await call({ venueId: 'v1', paymentId: 'p1', customerId: 'cust-1' }))
    expect(mockPaymentFindFirst.mock.calls[0][0].where).toEqual({ id: 'p1', venueId: 'v1' })
    expect(out.requiresConfirmation).toBe(true)
  })

  it('venta que no está en este negocio: no escribe', async () => {
    mockPaymentFindFirst.mockResolvedValue(null)
    const out = parse(await call({ venueId: 'v1', paymentId: 'p-ajeno', customerId: 'cust-1', confirm: true }))
    expect(out.ok).toBe(false)
    expect(mockAttach).not.toHaveBeenCalled()
  })

  it('🔴 sin confirm: dice de quién queda y qué gana, y NO escribe', async () => {
    const out = parse(await call({ venueId: 'v1', orderNumber: VENTA.orderNumber, customerId: 'cust-1' }))
    expect(out.requiresConfirmation).toBe(true)
    expect(out.preview.cambioCliente).toBe('Sin cliente → Dany')
    expect(out.preview.sumaSello).toBe('sí')
    expect(out.message).toBe(
      'La venta ORD-1790121567183 de $85.00, del 14 de octubre de 2026 a las 10:09, queda a nombre de Dany. ' +
        'Le cuenta como visita y como compra de $85.00. Hoy gana, como mínimo, 1 sello; con una promoción activa puede ganar más. Con ese sello su tarjeta llega al menos a 3 de 7.',
    )
    expect(out.confirmationArgs).toEqual({ venueId: 'v1', orderNumber: VENTA.orderNumber, customerId: 'cust-1', confirm: true })
    expect(mockAttach).not.toHaveBeenCalled()
    expect(mockAudit).not.toHaveBeenCalled()
  })

  /** Sin `premio`, el servicio dice que a esa venta no le toca acreditar nada. */
  it.each([
    [{ decision: 'WINDOW_EXPIRED' }, 'pasaron más de 24 h desde el cobro'],
    [{ decision: 'OTHER_CUSTOMER' }, 'esta venta ya tiene otro cliente principal o su sello es de otro'],
    [{ decision: 'NOT_PAID' }, 'la venta no está pagada completa, o se reembolsó o canceló'],
    // Cierre de tarjetas 1a (punto 15): comprar tarjetas de regalo no suma sellos; la vista previa no promete uno.
    [{ decision: 'NOT_APPLICABLE' }, 'es una venta de tarjetas de regalo: comprarlas no suma sellos (usarlas para pagar sí)'],
    // Y la razón es la de la venta, también si el negocio no tiene sellos.
    [{ decision: 'WINDOW_EXPIRED', stampsEnabled: false }, 'pasaron más de 24 h desde el cobro'],
  ])('no gana nada con ella, y dice por qué: %j', async (over, porque) => {
    mockPreview.mockResolvedValue({ ...VISTA_SI, premio: undefined, ...over })
    const out = parse(await call({ venueId: 'v1', orderNumber: VENTA.orderNumber, customerId: 'cust-1' }))
    expect(out.message).toMatch(new RegExp('queda a nombre de Dany\\. No le cuenta como visita ni gana puntos ni sellos: '))
    expect(out.message.endsWith(`: ${porque}.`)).toBe(true)
  })

  it('sin cobrar completa: lo que gane se acredita al cobrarse', async () => {
    mockPreview.mockResolvedValue({ ...VISTA_SI, decision: 'OPEN', premio: undefined })
    const out = parse(await call({ venueId: 'v1', orderNumber: VENTA.orderNumber, customerId: 'cust-1' }))
    expect(out.message).toContain('Dany. Su visita y lo que gane se acreditan cuando se cobre completa.')
    expect(out.preview.sumaSello).toBe('todavía no')
  })

  it.each([
    [{ dailyLimitReached: true }, 'No gana sello: ya recibió su sello de hoy.'],
    // Tarjeta de sellos fase 1: la venta no trae nada de la lista de «qué da sello»; gana al tope del día.
    [{ qualifies: false, dailyLimitReached: true }, 'No gana sello: esa venta no trae nada que dé sello.'],
    // La lealtad quedó a medias: el sello ya estaba y faltaban los puntos.
    [{ decision: 'STAMPED' }, 'No gana sello: esta venta ya le sumó su sello a este cliente.'],
  ])('gana sus puntos pero no el sello, y dice por qué: %j', async (over, dice) => {
    mockPreview.mockResolvedValue({ ...VISTA_SI, ...over })
    mockGanaHoy.mockResolvedValue({ puntos: 85, sello: true })
    const out = parse(await call({ venueId: 'v1', orderNumber: VENTA.orderNumber, customerId: 'cust-1' }))
    expect(out.message).toContain(`Hoy gana, como mínimo, 85 puntos; con una promoción activa puede ganar más. ${dice}`)
    expect(out.message).not.toContain('Con ese sello')
  })

  it('sin tarjeta de sellos no se habla de ella, y el dato suelto dice «no» (nunca «todavía no»)', async () => {
    mockPreview.mockResolvedValue({ ...VISTA_SI, decision: 'OPEN', stampsEnabled: false, premio: undefined })
    const abierta = parse(await call({ venueId: 'v1', orderNumber: VENTA.orderNumber, customerId: 'cust-1' }))
    expect(abierta.preview).toMatchObject({ sumaSello: 'no', motivo: 'el negocio no tiene activa la tarjeta de sellos' })
    mockPreview.mockResolvedValue({ ...VISTA_SI, stampsEnabled: false })
    const cobrada = parse(await call({ venueId: 'v1', orderNumber: VENTA.orderNumber, customerId: 'cust-1' }))
    expect(cobrada.message).toMatch(/como compra de \$85\.00\.$/)
  })

  it('🔴 la venta nueva de un cambio no es otra visita ni da sello: sólo suma lo cobrado de más', async () => {
    const premio = { total: 85, base: 20, sinSello: true }
    mockPreview.mockResolvedValue({ ...VISTA_SI, decision: 'NOT_APPLICABLE', esVentaNuevaDeCambio: true, premio })
    mockGanaHoy.mockResolvedValue({ puntos: 20, sello: false })
    const out = parse(await call({ venueId: 'v1', orderNumber: VENTA.orderNumber, customerId: 'cust-1' }))
    expect(mockGanaHoy).toHaveBeenCalledWith('v1', premio)
    expect(out.message).toContain(
      'Se le suman $20.00 a sus compras, sin contarle otra visita. Hoy gana, como mínimo, 20 puntos; con una promoción activa puede ganar más. No gana sello:',
    )
  })

  it('🔴 lo que se cobró por cancelar un encargo no le da nada, y dice por qué', async () => {
    mockPreview.mockResolvedValue({ ...VISTA_SI, decision: 'NOT_APPLICABLE', esCargoPorCancelar: true, premio: undefined })
    const out = parse(await call({ venueId: 'v1', orderNumber: VENTA.orderNumber, customerId: 'cust-1' }))
    expect(out.message).toContain(
      'No le cuenta como visita ni gana puntos ni sellos: es lo que se cobró por cancelar un encargo, no una compra.',
    )
    expect(out.preview).toMatchObject({ sumaSello: 'no' })
  })

  it.each([
    [{ customerName: 'Juan' }, 'Hoy dice «Juan»: se cambia por su nombre, su teléfono y su correo.'],
    [{ customerName: 'Dany', customerPhone: '+525500000000' }, 'El teléfono y el correo que hoy trae se cambian por los suyos.'],
    [{ customerEmail: 'otra@ejemplo.test' }, 'El teléfono y el correo que hoy trae se cambian por los suyos.'],
  ])('🔴 si la venta ya traía datos de contacto, dice que se cambian: %j', async (trae, dice) => {
    mockOrderFindFirst.mockResolvedValue({ ...SIN_CLIENTE, ...trae })
    expect(parse(await call({ venueId: 'v1', orderNumber: VENTA.orderNumber, customerId: 'cust-1' })).message).toContain(
      `Dany. ${dice} Le cuenta`,
    )
  })

  it('sus mismos datos no son un cambio', async () => {
    mockOrderFindFirst.mockResolvedValue({ ...SIN_CLIENTE, customerName: 'Dany', customerPhone: DANY.phone })
    expect(parse(await call({ venueId: 'v1', orderNumber: VENTA.orderNumber, customerId: 'cust-1' })).message).not.toMatch(/se cambia/)
  })

  it('confirm:true: liga por el MISMO servicio con el staff conectado y audita', async () => {
    const out = parse(await call({ venueId: 'v1', orderNumber: VENTA.orderNumber, customerId: 'cust-1', confirm: true }))
    expect(mockAttach).toHaveBeenCalledWith(
      'v1',
      'order-1',
      'cust-1',
      's1',
      expect.objectContaining({ actor: expect.objectContaining({ staffId: 's1' }), historicalOnly: false, sinReemplazar: true }),
    )
    expect(out).toMatchObject({ ok: true, venta: VENTA.orderNumber, cliente: 'Dany', loyalty: SELLO })
    expect(out.message).toBe('Listo: la venta ORD-1790121567183 quedó a nombre de Dany. Le contó como visita. Ganó 1 sello.')
    expect(mockAudit.mock.calls[0][1]).toMatchObject({
      action: 'CUSTOMER_ATTACHED_TO_SALE',
      entity: 'Order',
      entityId: 'order-1',
      venueId: 'v1',
      data: { customerId: 'cust-1', orderNumber: VENTA.orderNumber, stamped: true, reason: null },
    })
  })

  it.each([
    ['nada todavía', null, [], 'Su visita y lo que gane se acreditan solos en unos minutos.'],
    ['sólo la visita', { id: 'm1' }, [], 'Le contó como visita. Lo demás que gane se acredita solo en unos minutos.'],
  ])('🔴 si la lealtad quedó a medias (%s), dice que falta y no un número inventado', async (_caso, visita, gano, dice) => {
    mockVisita.mockResolvedValue(visita)
    mockGano.mockResolvedValue(gano)
    mockQuedo.mockResolvedValue({ paymentStatus: 'PAID', loyaltyEligibleAt: new Date(), loyaltyProcessedAt: null })
    const out = parse(await call({ venueId: 'v1', orderNumber: VENTA.orderNumber, customerId: 'cust-1', confirm: true }))
    expect(out.message).toBe(`Listo: la venta ORD-1790121567183 quedó a nombre de Dany. ${dice}`)
  })

  it('🔴 ya quedó y no se pudo leer cuánto ganó: sigue siendo un sí', async () => {
    mockQuedo.mockRejectedValue(new Error('se cayó la base'))
    const out = parse(await call({ venueId: 'v1', orderNumber: VENTA.orderNumber, customerId: 'cust-1', confirm: true }))
    expect(out).toMatchObject({
      ok: true,
      message: 'Listo: la venta ORD-1790121567183 quedó a nombre de Dany. No se pudo comprobar qué ganó con ella: revísalo en su ficha.',
    })
  })

  it.each([
    ['Order not found', 'No encontré esa venta en este negocio.'],
    ['Customer not found', 'Ese cliente no existe en este negocio. Búscalo primero con find_customer.'],
  ])('carrera: el servicio dice «%s» y el operador lo lee en español', async (delServicio, enEspanol) => {
    mockAttach.mockRejectedValue(new Error(delServicio))
    const out = parse(await call({ venueId: 'v1', orderNumber: VENTA.orderNumber, customerId: 'cust-1', confirm: true }))
    expect(out).toEqual({ ok: false, error: enEspanol })
    expect(mockAudit).not.toHaveBeenCalled()
  })

  it('cliente de otro negocio: no escribe', async () => {
    mockCustomerFindFirst.mockResolvedValue(null)
    const out = parse(await call({ venueId: 'v1', orderNumber: VENTA.orderNumber, customerId: 'ajeno', confirm: true }))
    expect(out.ok).toBe(false)
    expect(mockAttach).not.toHaveBeenCalled()
  })

  it('🔴 por el CATÁLOGO real: la vista previa firma el token y el paso 2 liga UNA vez', async () => {
    const c = await conectarPorElCatalogo(server => registerLateStampTools(server, scope), scope)
    try {
      const { vista, resultado } = await pasoUnoYDos(c, 'attach_customer_to_sale', {
        venueId: 'v1',
        orderNumber: VENTA.orderNumber,
        customerId: 'cust-1',
      })
      expect(vista.requiresConfirmation).toBe(true)
      expect(vista.confirmationToken).toEqual(expect.any(String))
      expect(resultado).toMatchObject({ ok: true })
      expect(mockAttach).toHaveBeenCalledTimes(1)
    } finally {
      await c.close()
    }
  })
})

describe('assign_customer_to_paid_sale — historial, sólo catálogo libre', () => {
  const historical = (args: Record<string, unknown>) => handlers.get('assign_customer_to_paid_sale')!(args, {})
  const input = { venueId: 'v1', orderNumber: VENTA.orderNumber, customerId: 'cust-1' }

  it('exige permiso histórico y confirmación vigente antes de escribir', async () => {
    const preview = parse(await historical(input))
    expect(mockRequirePermission).toHaveBeenCalledWith('orders:attach-customer', 'v1')
    expect(preview).toMatchObject({ requiresConfirmation: true, preview: { cambioCliente: 'Sin cliente → Dany' } })
    expect(mockAttach).not.toHaveBeenCalled()
    await historical({ ...input, confirm: true })
    expect(mockAttach).toHaveBeenCalledWith('v1', VENTA.id, 'cust-1', 's1', expect.objectContaining({ historicalOnly: true }))
  })

  it('la excepción del recibo del cajero no da acceso a la herramienta histórica', async () => {
    mockActor.mockReturnValue({ staffId: 's1', canAssignHistorical: false, canAttachAtReceipt: true })
    await expect(historical({ ...input, confirm: true })).rejects.toMatchObject({ statusCode: 403 })
    expect(mockAttach).not.toHaveBeenCalled()
  })

  it('si ya hay otro cliente, no inventa una vista previa de venta anónima', async () => {
    mockOrderFindFirst.mockResolvedValue({ ...SIN_CLIENTE, orderCustomers: [{ customerId: 'other' }] })
    expect(parse(await historical(input))).toMatchObject({ ok: false, error: expect.stringContaining('no se puede reemplazar') })
    expect(mockAttach).not.toHaveBeenCalled()
  })

  it('el catálogo firma el nuevo nombre y confirma exactamente el mismo cambio', async () => {
    const client = await conectarPorElCatalogo(server => registerLateStampTools(server, scope), scope)
    try {
      await pasoUnoYDos(client, 'assign_customer_to_paid_sale', input)
      expect(mockAttach).toHaveBeenCalledTimes(1)
    } finally {
      await client.close()
    }
  })
})
