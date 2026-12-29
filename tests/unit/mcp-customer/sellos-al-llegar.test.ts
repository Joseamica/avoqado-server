/**
 * Tarjeta de sellos, fase 3 (hz:ca384958:D4), S8: el MCP dice que la llegada con paquete sella y que deshacerla quita el sello,
 * en el modo libre y en el certificado (sólo `undo_check_in`: su efecto cambió). La vista previa de `undo_no_show` no cambia
 * (la cubre `reservation-undo-no-show.test.ts`). El deshacer en sí está probado contra Postgres; aquí, su cableado en la tool.
 */
import { registerReservationTools } from '../../../src/mcp/tools/reservations'
import { registerLoyaltyTools } from '../../../src/mcp/tools/loyalty'
import { DIRECTORY_DESCRIPTIONS } from '../../../src/mcp/directory/descriptions'
import { ConflictError } from '../../../src/errors/AppError'
import type { McpScope } from '../../../src/mcp/scope'

const mockFindFirst = jest.fn()
const mockCuenta = jest.fn()
const mockDeshacer = jest.fn()
const mockEnsayar = jest.fn()
const mockCuentaAjena = jest.fn()
const mockTienePermiso = jest.fn()
const mockAudit = jest.fn()

jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    reservation: { findFirst: (...a: unknown[]) => mockFindFirst(...(a as [])), findMany: jest.fn() },
    order: { findFirst: (...a: unknown[]) => mockCuenta(...(a as [])) },
  },
}))
jest.mock('@/mcp/planGate', () => ({ planGateMessage: jest.fn().mockResolvedValue(null), textoDePlanRequerido: jest.fn() }))
jest.mock('@/mcp/audit', () => ({ auditMcpWrite: (...a: unknown[]) => mockAudit(...(a as [])) }))
jest.mock('@/mcp/guard', () => ({
  createGuard: () => ({
    venueFilter: () => ({ venueId: { in: ['v1'] } }),
    requirePermission: jest.fn(),
    tienePermiso: (...a: unknown[]) => mockTienePermiso(...(a as [])),
  }),
}))
jest.mock('@/services/reservation/checkIn.service', () => ({
  ...jest.requireActual('@/services/reservation/checkIn.service'),
  deshacerLlegada: (...a: unknown[]) => mockDeshacer(...(a as [])),
  ensayarDeshacerLlegada: (...a: unknown[]) => mockEnsayar(...(a as [])),
  deshacerCancelaCuentaAjena: (...a: unknown[]) => mockCuentaAjena(...(a as [])),
}))

const LLEGADA_SELLA =
  "An arrival (check-in) to a class or appointment whose place was paid with one of the venue's packages also earns one stamp when that class or service is on these lists, within the same daily stamp limit."
const DESHACER_QUITA =
  'If the check-in earned a stamp-card stamp, that stamp is removed with the same rule as a refund. Refused while a reward that would lose that stamp is applied to an unpaid order.'
const SI_LLEGO = 'The marked arrival follows the stamp-card rules of any check-in (see loyalty_status).'

const scope = {
  staffId: 's1',
  activeOrg: 'o1',
  allowedVenueIds: ['v1'],
  perVenueAccess: new Map(),
  scopes: ['mcp:read', 'mcp:write'],
} as unknown as McpScope
const LLEGO = {
  id: 'r1',
  venueId: 'v1',
  status: 'CHECKED_IN',
  checkedInAt: new Date('2026-12-22T16:05:00.000Z'),
  confirmationCode: 'RES-1',
  startsAt: new Date('2026-12-22T16:30:00.000Z'),
  partySize: 1,
  guestName: 'Ana Prueba',
  customer: null,
  product: { name: 'Corte' },
  productIds: [],
  venue: { timezone: 'America/Mexico_City' },
}
const handlers = new Map<string, (a: Record<string, unknown>, e: unknown) => Promise<{ content: Array<{ text: string }> }>>()
const descriptions = new Map<string, string>()
const shapes = new Map<string, Record<string, { description?: string }>>()

beforeAll(() => {
  const server = {
    tool: (...a: unknown[]) => {
      handlers.set(a[0] as string, a[a.length - 1] as never)
      if (typeof a[1] === 'string') descriptions.set(a[0] as string, a[1])
      if (a.length >= 4 && typeof a[2] === 'object') shapes.set(a[0] as string, a[2] as never)
    },
  } as never
  registerReservationTools(server, scope)
  registerLoyaltyTools(server, scope)
})

beforeEach(() => {
  jest.clearAllMocks()
  mockFindFirst.mockResolvedValue(LLEGO)
  mockCuenta.mockResolvedValue({ id: 'o1', orderNumber: 'RES-1', paymentStatus: 'PENDING', total: 200 })
  mockTienePermiso.mockReturnValue(true)
  mockCuentaAjena.mockResolvedValue(false)
  mockEnsayar.mockImplementation(async () => loDeshecho(await mockCuenta()))
})
/** Lo que contesta el ensayo: aquí sólo su cuenta (con todo lo demás, contra la base: `ensena/citas.integration.test.ts`). */
const loDeshecho = (cuenta: { orderNumber: string; total: number } | null) => ({
  queda: 'CONFIRMED',
  cuenta: cuenta && { orderNumber: cuenta.orderNumber, total: cuenta.total, seCancela: true, conPagoEnLinea: false, existencias: [] },
  ...{ sellos: 0, puntosQueRegresan: 0, premiosQueRegresan: [], premiosQueSeVan: [] },
})

describe('S8 · las descripciones dicen qué pasa con el sello de la llegada', () => {
  it('loyalty_status y la lista de qué da sello de configure_loyalty: la llegada con paquete también sella, con el mismo tope', () => {
    expect(descriptions.get('loyalty_status')).toContain(LLEGADA_SELLA)
    expect(shapes.get('configure_loyalty')!.stampEarnProductIds.description).toContain(LLEGADA_SELLA)
    expect(shapes.get('configure_loyalty')!.stampEarnCategoryIds.description).toContain(LLEGADA_SELLA)
  })

  it('undo_check_in (libre y certificado): deshacer quita el sello con la regla de la devolución y su freno', () => {
    expect(descriptions.get('undo_check_in')).toContain(DESHACER_QUITA)
    expect(DIRECTORY_DESCRIPTIONS.undo_check_in).toContain(DESHACER_QUITA)
  })

  it('undo_no_show: la llegada marcada sigue las reglas de cualquier check-in', () => {
    expect(descriptions.get('undo_no_show')).toContain(SI_LLEGO)
  })
})

describe('S8 · undo_check_in del MCP pasa por el mismo «Deshacer llegada» que el panel y el POS (con su sello y su cuenta)', () => {
  const ARGS = { venueId: 'v1', confirmationCode: 'RES-1' }
  const llamar = async (extra: Record<string, unknown> = {}) =>
    JSON.parse((await handlers.get('undo_check_in')!({ ...ARGS, ...extra }, {})).content[0].text)
  /** Los dos pasos: la vista previa y, con su token, la de verdad. */
  const confirmar = async (extra: Record<string, unknown> = {}) =>
    llamar({ ...extra, confirmationToken: (await llamar(extra)).confirmationToken })

  it('🔴 la primera llamada no escribe nada: dice cuál llegada, a la hora del negocio, y qué cuenta se cancelaría', async () => {
    const out = await llamar()
    expect(out).toMatchObject({
      ok: false,
      requiresConfirmation: true,
      preview: { confirmationCode: 'RES-1', checkedInAtLocal: '2026-12-22 10:05', order: { orderNumber: 'RES-1', total: 200 } },
      confirmationToken: expect.any(String),
    })
    expect(out.message).toContain('Su cuenta RES-1 de $200 se cancela.')
    expect(mockDeshacer).not.toHaveBeenCalled()
    expect(mockAudit).not.toHaveBeenCalled()
  })

  it('🔴 mientras el operador confirmaba se deshizo y la clienta volvió a llegar: el token viejo no borra la llegada nueva', async () => {
    const { confirmationToken } = await llamar()
    mockFindFirst.mockResolvedValue({ ...LLEGO, checkedInAt: new Date('2026-12-22T16:20:00.000Z') })
    expect(await llamar({ confirmationToken })).toMatchObject({ ok: false, code: 'CHECK_IN_UNDO_CONFIRMATION_INVALID' })
    expect(mockDeshacer).not.toHaveBeenCalled()
  })

  it('🔴 la vista previa dijo «sin cuenta» y su cuenta se abrió después: el token no cancela una cuenta que el operador no vio', async () => {
    mockCuenta.mockResolvedValue(null)
    const previa = await llamar()
    expect(previa).toMatchObject({ requiresConfirmation: true, preview: { order: null } })
    mockCuenta.mockResolvedValue({ id: 'o1', orderNumber: 'RES-1', paymentStatus: 'PENDING', total: 200 })
    expect(await llamar({ confirmationToken: previa.confirmationToken })).toMatchObject({
      ok: false,
      code: 'CHECK_IN_UNDO_CONFIRMATION_INVALID',
    })
    expect(mockDeshacer).not.toHaveBeenCalled()
  })

  it('🔴 confirmada sin cuenta: así se le dice al servicio, por si nace mientras espera', async () => {
    mockCuenta.mockResolvedValue(null)
    mockDeshacer.mockResolvedValue({ outcome: 'UNDONE', reservation: { id: 'r1' }, cancelledOrder: null, deshecho: loDeshecho(null) })
    await confirmar()
    expect(mockDeshacer).toHaveBeenCalledWith(expect.objectContaining({ cuentaVista: null }))
  })

  it('un token de otro motivo, o inventado, tampoco sirve', async () => {
    const { confirmationToken } = await llamar({ reason: 'Me equivoqué' })
    for (const args of [{ confirmationToken }, { reason: 'Me equivoqué', confirmationToken: 'inventado' }])
      expect(await llamar(args)).toMatchObject({ ok: false, code: 'CHECK_IN_UNDO_CONFIRMATION_INVALID' })
    expect(mockDeshacer).not.toHaveBeenCalled()
  })

  it('se perdió la respuesta y se repite: ya no está «Llegó», contesta «ya estaba deshecha» sin pedir otra confirmación', async () => {
    const { confirmationToken } = await llamar()
    mockFindFirst.mockResolvedValue({ ...LLEGO, status: 'CONFIRMED', checkedInAt: null })
    mockDeshacer.mockResolvedValue({ outcome: 'ALREADY_UNDONE', reservation: { id: 'r1' }, cancelledOrder: null })
    expect(await llamar({ confirmationToken })).toMatchObject({ ok: true, outcome: 'ALREADY_UNDONE' })
    // Leyó «sin llegada»: si alguien la marca en ese instante, el servicio se niega en vez de deshacer la nueva.
    expect(mockDeshacer).toHaveBeenCalledWith(expect.objectContaining({ llegadaVista: new Date(0) }))
  })

  it('🔴 lo que se va a rechazar se dice desde la vista previa, sin pedir un «sí»', async () => {
    mockEnsayar.mockRejectedValue(
      new ConflictError('Quita el premio de la cuenta antes de deshacer la llegada.', 'CHECK_IN_UNDO_NOT_APPLICABLE'),
    )
    expect(await llamar()).toEqual({ ok: false, error: 'Quita el premio de la cuenta antes de deshacer la llegada.' })
    expect(mockDeshacer).not.toHaveBeenCalled()
  })

  it('con el premio en una cuenta abierta devuelve ok:false con el texto del freno y no audita nada', async () => {
    mockDeshacer.mockRejectedValue(
      new ConflictError('Quita el premio de la cuenta antes de deshacer la llegada.', 'CHECK_IN_UNDO_NOT_APPLICABLE', { orderId: 'o9' }),
    )
    expect(await confirmar()).toEqual({ ok: false, error: 'Quita el premio de la cuenta antes de deshacer la llegada.' })
    expect(mockDeshacer).toHaveBeenCalledWith(
      // La cuenta que se enseñó viaja con el sí: si al deshacer ya es otra, el servicio se niega (Codex código r3 #2).
      expect.objectContaining({ reservationId: 'r1', venueId: 'v1', source: 'MCP', llegadaVista: LLEGO.checkedInAt, cuentaVista: 'o1' }),
    )
    expect(mockAudit).not.toHaveBeenCalled()
  })

  it('🔴 la marcó otra persona, su cuenta sigue por cobrar y no puede cancelar cuentas: lo dice y no deshace nada', async () => {
    mockTienePermiso.mockReturnValue(false)
    mockCuentaAjena.mockResolvedValue(true)
    expect(await llamar()).toEqual({ ok: false, error: expect.stringContaining('orders:cancel-unpaid') })
    expect(mockTienePermiso).toHaveBeenCalledWith('orders:cancel-unpaid', 'v1')
    expect(mockCuentaAjena).toHaveBeenCalledWith({ venueId: 'v1', reservationId: 'r1', staffId: 's1' })
    expect(mockDeshacer).not.toHaveBeenCalled()
  })

  it('🔴 sin ese permiso y sin cuenta ajena por ahora, el servicio lo sabe: la cuenta pudo abrirse después de preguntar', async () => {
    mockTienePermiso.mockReturnValue(false)
    mockDeshacer.mockResolvedValue({ outcome: 'UNDONE', reservation: { id: 'r1' }, cancelledOrder: null, deshecho: loDeshecho(null) })
    await confirmar()
    expect(mockDeshacer).toHaveBeenCalledWith(expect.objectContaining({ sinPermisoDeCancelar: true }))
  })

  it('sin premio de por medio deshace, dice qué cuenta se canceló y audita como hoy', async () => {
    mockDeshacer.mockResolvedValue({
      outcome: 'UNDONE',
      reservation: { id: 'r1' },
      cancelledOrder: { id: 'o1', orderNumber: 'RES-1' },
      deshecho: loDeshecho(await mockCuenta()),
    })
    expect(await confirmar()).toMatchObject({ ok: true, outcome: 'UNDONE', cancelledOrder: { id: 'o1', orderNumber: 'RES-1' } })
    expect(mockAudit).toHaveBeenCalledWith(scope, expect.objectContaining({ action: 'RESERVATION_CHECK_IN_UNDONE', entityId: 'r1' }))
  })
})
