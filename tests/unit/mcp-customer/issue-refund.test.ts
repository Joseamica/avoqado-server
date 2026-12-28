import { registerPaymentTools } from '../../../src/mcp/tools/payments'
import type { McpScope } from '../../../src/mcp/scope'
import { GiftCardError } from '../../../src/services/giftCards/giftCardErrors'
import { BadRequestError, ConflictError } from '../../../src/errors/AppError'
import { errorDePaquete } from '../../../src/services/creditPacks/erroresDelPaquete'
import { ExchangeError } from '../../../src/services/exchanges/exchangeErrors'
import { MENSAJE_MISMO_MEDIO, celda } from '../../__helpers__/matrizDelReembolso'

const mockPaymentFindFirst = jest.fn()
const mockIssue = jest.fn()
const mockAudit = jest.fn()
const mockChain = jest.fn()
const mockOnlineOrderFindFirst = jest.fn()
const mockVenueSettingsFindUnique = jest.fn()
/** Codex r2 #2: el vínculo del crédito de un Cambio con su raíz (`origenDelDinero`). */
const mockLinkFindFirst = jest.fn()
/** hz:3a184f5b:D4: lo que le queda al cobro, con la misma cuenta que la confirmación (`centavosQueLeQuedanAlCobro`). */
const mockQuedan = jest.fn()
/** hz:4e5813dd:D4: el freno de un pedido que la app ya ajustó, el mismo de la confirmación (`exigirImporteSinAjusteDeLaApp`). */
const mockSinAjuste = jest.fn()
const mockPaymentFindUnique = jest.fn()
const mockTarjeta = jest.fn()
const mockCerrarRebote = jest.fn()
/** hz:f240839f:D1: si lo pagado con un paquete en ese pedido en línea vuelve solo. */
const mockCredito = jest.fn()
/** hz:9bf53679:D4: las devoluciones de la cuenta que se vieron, y su comparación bajo el candado. */
const mockYaDevueltas = jest.fn()
const mockExigirVistas = jest.fn()
/** hz:eb3cbbf7:D2: la regla de la venta de tarjetas de regalo (la misma que la terminal). */
const mockExigirCancelacion = jest.fn()

jest.mock('@/mcp/guard', () => ({
  createGuard: () => ({
    venueFilter: (v: string) => {
      if (v === 'foreign') throw new Error('ScopeError: venue out of scope')
      return { venueId: { in: [v] } }
    },
    tienePermiso: () => true,
    requirePermission: (perm: string, v: string) => {
      if (v === 'no-perm') throw new Error('Forbidden: missing payments:refund')
      // Reembolsa, pero NO devuelve en efectivo lo que no fue efectivo (rol de piso, 1-oct-2026).
      if (v === 'sin-efectivo' && perm === 'payments:refund-to-cash') throw new Error('Forbidden: missing payments:refund-to-cash')
    },
  }),
}))
jest.mock('@/services/giftCards/giftCardCancel.service', () => ({
  ...jest.requireActual('@/services/giftCards/giftCardCancel.service'),
  exigirCancelacionParaDevolverEnTerminal: (...a: unknown[]) => mockExigirCancelacion(...(a as [])),
  sobresDeLaCuenta: async () => ['g1', 'g2'],
}))
jest.mock('@/services/online-ordering/salida/enEspera', () => ({ creditoAlDevolverEnCaja: (...a: unknown[]) => mockCredito(...(a as [])) }))
jest.mock('@/mcp/audit', () => ({ auditMcpWrite: (...a: unknown[]) => mockAudit(...(a as [])) }))
jest.mock('@/services/online-ordering/card/refundDeLiga.service', () => ({
  cardRefundDelPago: (...a: unknown[]) => mockTarjeta(...(a as [])),
}))
jest.mock('@/services/online-ordering/card/refund.service', () => ({
  ...jest.requireActual('@/services/online-ordering/card/refund.service'),
  resolveReversedCardRefund: (...a: unknown[]) => mockCerrarRebote(...(a as [])),
}))
jest.mock('@/services/dashboard/refund.dashboard.service', () => ({
  reembolsoEnCaminoALaTarjeta: jest.requireActual('@/services/dashboard/refund.dashboard.service').reembolsoEnCaminoALaTarjeta,
  issueRefund: (...a: unknown[]) => mockIssue(...(a as [])),
  centavosQueLeQuedanAlCobro: (...a: unknown[]) => mockQuedan(...(a as [])),
  exigirImporteSinAjusteDeLaApp: (...a: unknown[]) => mockSinAjuste(...(a as [])),
  devolucionesDeLaCuentaEnTx: (...a: unknown[]) => mockYaDevueltas(...(a as [])),
  exigirDevolucionesVistasEnTx: (...a: unknown[]) => mockExigirVistas(...(a as [])),
}))
jest.mock('@/services/exchanges/exchangeTx', () => ({ chainRefundSemanticsInTx: (...a: unknown[]) => mockChain(...a) }))
jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    payment: {
      findFirst: (...a: unknown[]) => mockPaymentFindFirst(...(a as [])),
      findUnique: (...a: unknown[]) => mockPaymentFindUnique(...(a as [])),
      findMany: jest.fn(),
      groupBy: jest.fn(),
    },
    onlineOrder: { findFirst: (...a: unknown[]) => mockOnlineOrderFindFirst(...(a as [])) },
    // hz:433063d4:D18: estas ventas no traen paquete (`reembolsoTocaElPaquete` lo pregunta primero).
    orderItem: { findFirst: async () => null },
    giftCard: { aggregate: async () => ({ _count: 2, _sum: { balance: 450 } }) },
    venue: { findUnique: jest.fn() },
    venueSettings: { findUnique: (...a: unknown[]) => mockVenueSettingsFindUnique(...(a as [])) },
    exchangeCreditLink: { findFirst: (...a: unknown[]) => mockLinkFindFirst(...(a as [])) },
  },
}))
jest.mock('@/services/storeCredit/storeCreditTender', () => ({
  ...jest.requireActual('@/services/storeCredit/storeCreditTender'),
  storeCreditAvailable: () => true,
}))

const schemas = new Map<string, Record<string, { safeParse: (v: unknown) => { success: boolean } }>>()
const handlers = new Map<string, (a: Record<string, unknown>, e: unknown) => Promise<{ content: Array<{ text: string }> }>>()
const scope = { staffId: 's1', activeOrg: 'o1', allowedVenueIds: ['v1'], perVenueAccess: new Map() } as McpScope
const call = (args: Record<string, unknown>) => handlers.get('issue_refund')!({ idempotencyKey: 'mcp-test-payment-001', ...args }, {})
const parse = (r: { content: Array<{ text: string }> }) => JSON.parse(r.content[0].text)
const completedPayment = {
  amount: 400,
  tipAmount: 50,
  method: 'CASH', // CASH is refundable here; CARD is blocked (separate test below)
  status: 'COMPLETED',
  type: 'REGULAR',
  createdAt: new Date('2026-06-08T20:00:00Z'),
  order: {
    orderNumber: 'A-77',
    status: 'COMPLETED',
    paymentStatus: 'PAID',
    subtotal: 400,
    discountAmount: 0,
    serviceChargeAmount: 0,
    taxAmount: 0,
    contratoDePrecio: null,
    thirdPartyCashDue: 0,
    cashTipDue: 0,
    customer: null,
    orderCustomers: [],
    payments: [],
  },
}
const base = { venueId: 'v1', paymentId: 'pay-1', amount: 100, reason: 'accidental_charge' }

beforeAll(() => {
  registerPaymentTools(
    {
      tool: (...a: unknown[]) => {
        schemas.set(a[0] as string, a[a.length - 2] as never)
        handlers.set(a[0] as string, a[a.length - 1] as never)
      },
    } as never,
    scope,
  )
})
beforeEach(() => {
  jest.clearAllMocks()
  // Por defecto el cobro está entero ($450) y la llave es nueva.
  mockQuedan.mockResolvedValue(45000)
  mockPaymentFindUnique.mockResolvedValue(null)
  mockExigirCancelacion.mockResolvedValue(undefined)
  mockCredito.mockResolvedValue(null)
  mockYaDevueltas.mockResolvedValue([])
  mockExigirVistas.mockResolvedValue(undefined)
})

describe('hz:9bf53679:D4: confirmar sobre las devoluciones que se vieron', () => {
  beforeEach(() => {
    mockVenueSettingsFindUnique.mockResolvedValue({ storeCreditOnly: false })
    mockPaymentFindFirst.mockResolvedValue({ ...completedPayment, orderId: 'o1' })
  })
  afterEach(() => mockPaymentFindFirst.mockReset())

  it('la vista previa las lee ANTES de medir lo que queda y las regresa arriba', async () => {
    mockYaDevueltas.mockResolvedValueOnce(['r0'])
    expect(parse(await call(base))).toMatchObject({ requiresConfirmation: true, devolucionesVistas: ['r0'] })
    expect(mockYaDevueltas).toHaveBeenCalledWith(expect.anything(), 'v1', 'o1', 'pay-1')
    expect(mockYaDevueltas.mock.invocationCallOrder[0]).toBeLessThan(mockQuedan.mock.invocationCallOrder[0])
  })

  it.each([
    ['las que se vieron', ['r0'], ['r0']],
    ['sin la lista, ninguna: ante la duda no devuelve', undefined, []],
  ])('🔴 al confirmar las compara bajo el candado: %s', async (_caso, devolucionesVistas, comparadas) => {
    mockIssue.mockResolvedValueOnce({ refundId: 'r1', amount: 100, remainingRefundable: 300, status: 'COMPLETED' })
    await call({ ...base, confirm: true, devolucionesVistas })
    const { reglasBajoCandado } = mockIssue.mock.calls[0][0]
    mockExigirVistas.mockRejectedValueOnce(errorDePaquete('PACK_NEW_REFUND'))
    const tx = {}
    await expect(reglasBajoCandado(tx, { original: { orderId: 'o1', tenderSystemKind: null } })).rejects.toMatchObject({
      code: 'PACK_NEW_REFUND',
    })
    expect(mockExigirVistas).toHaveBeenCalledWith(tx, {
      venueId: 'v1',
      orderId: 'o1',
      origen: 'pay-1',
      devolucionesDelFolioVistas: comparadas,
    })
  })
})

describe('hz:3a184f5b:D4: la vista previa mide lo que LE QUEDA al cobro, no su total original', () => {
  beforeEach(() => mockVenueSettingsFindUnique.mockResolvedValue({ storeCreditOnly: false }))

  it('cobro de $450 con $400 ya devueltos: pedir $100 se rechaza desde la vista previa con el texto de la confirmación', async () => {
    mockPaymentFindFirst.mockResolvedValueOnce({ ...completedPayment, orderId: 'o1' })
    mockQuedan.mockResolvedValueOnce(5000)
    const body = parse(await call(base))
    expect(body).toMatchObject({ ok: false, error: 'No se puede devolver $100.00: de este cobro sólo quedan $50.00 por devolver.' })
    expect(body.requiresConfirmation).toBeUndefined()
    expect(mockQuedan).toHaveBeenCalledWith(expect.anything(), { venueId: 'v1', paymentId: 'pay-1' })
    expect(mockIssue).not.toHaveBeenCalled()
  })

  it('lo que sí cabe da la vista previa y dice cuánto queda', async () => {
    mockPaymentFindFirst.mockResolvedValueOnce({ ...completedPayment, orderId: 'o1' })
    mockQuedan.mockResolvedValueOnce(10000)
    const body = parse(await call(base))
    expect(body).toMatchObject({ ok: false, requiresConfirmation: true, preview: { payment: { remainingRefundable: 100 } } })
    expect(body.message).toContain('De este cobro quedan $100.00 por devolver.')
  })

  it('un cobro entero no agrega la línea de lo que queda', async () => {
    mockPaymentFindFirst.mockResolvedValueOnce({ ...completedPayment, orderId: 'o1' })
    const body = parse(await call(base))
    expect(body.preview.payment.remainingRefundable).toBe(450)
    expect(body.message).not.toContain('quedan')
  })

  it('Codex r1 #2 y r2 #1: si la llave ya tiene su movimiento, no rechaza ni vuelve a anunciar la devolución: dice que ya quedó', async () => {
    mockPaymentFindFirst.mockResolvedValueOnce({ ...completedPayment, orderId: 'o1' })
    mockQuedan.mockResolvedValueOnce(0)
    mockPaymentFindUnique.mockResolvedValueOnce({ id: 'r-ya' })
    const body = parse(await call(base))
    expect(body).toMatchObject({ ok: false, alreadyRecorded: true })
    expect(body.error).toContain('no entregues el dinero otra vez')
    expect(body.requiresConfirmation).toBeUndefined()
    expect(body.message).toBeUndefined()
    expect(mockPaymentFindUnique).toHaveBeenCalledWith({
      where: { venueId_idempotencyKey: { venueId: 'v1', idempotencyKey: 'mcp-test-payment-001' } },
      select: { id: true },
    })
  })

  it('la llave se mira DESPUÉS de medir (si la confirmación se escribe mientras se mide, se encuentra)', async () => {
    mockPaymentFindFirst.mockResolvedValueOnce({ ...completedPayment, orderId: 'o1' })
    await call(base)
    expect(mockQuedan.mock.invocationCallOrder[0]).toBeLessThan(mockPaymentFindUnique.mock.invocationCallOrder[0])
  })

  it('al confirmar no se mide aquí: lo mide el servicio bajo su candado, después de reconocer la llave', async () => {
    mockPaymentFindFirst.mockResolvedValueOnce({ ...completedPayment, orderId: 'o1' })
    mockIssue.mockResolvedValueOnce({ refundId: 'r1', amount: 100, remainingRefundable: 0, status: 'COMPLETED' })
    await call({ ...base, confirm: true })
    expect(mockQuedan).not.toHaveBeenCalled()
    expect(mockIssue).toHaveBeenCalledTimes(1)
  })
})

describe('hz:4e5813dd:D4: un pedido que la app de reparto ya ajustó no se devuelve por importe', () => {
  const YA_AJUSTADO =
    'La app ya ajustó este pedido y ese descuento se registra solo. Si te descontó otro producto, elígelo en «Reembolsar productos».'
  const deApp = { ...completedPayment, method: 'OTHER', source: 'DELIVERY_PLATFORM', fundsFlow: 'EXTERNAL_RECORDED', orderId: 'o1' }
  beforeEach(() => mockVenueSettingsFindUnique.mockResolvedValue({ storeCreditOnly: false }))

  it('la vista previa contesta el mismo rechazo de la confirmación, antes de lo que queda, y no ofrece confirmar', async () => {
    mockPaymentFindFirst.mockResolvedValueOnce(deApp)
    mockQuedan.mockResolvedValueOnce(5000)
    mockSinAjuste.mockRejectedValueOnce(new BadRequestError(YA_AJUSTADO))
    const body = parse(await call(base))
    expect(body).toEqual({ ok: false, error: YA_AJUSTADO })
    expect(mockSinAjuste).toHaveBeenCalledWith(expect.anything(), { venueId: 'v1', orderId: 'o1', source: 'DELIVERY_PLATFORM' })
    expect(mockIssue).not.toHaveBeenCalled()
  })

  it('una llave que ya tiene su movimiento se contesta antes: ya quedó, no se rechaza', async () => {
    mockPaymentFindFirst.mockResolvedValueOnce(deApp)
    mockPaymentFindUnique.mockResolvedValueOnce({ id: 'refund-1' })
    mockSinAjuste.mockRejectedValue(new BadRequestError(YA_AJUSTADO))
    expect(parse(await call(base))).toMatchObject({ ok: false, alreadyRecorded: true })
    mockSinAjuste.mockReset()
  })

  it('al confirmar no se pregunta aquí: lo decide el servicio, después de reconocer la llave', async () => {
    mockPaymentFindFirst.mockResolvedValueOnce(deApp)
    mockIssue.mockResolvedValueOnce({ refundId: 'r1', amount: 100, remainingRefundable: 350, status: 'COMPLETED' })
    expect(parse(await call({ ...base, confirm: true }))).toMatchObject({ ok: true, refund: { refundId: 'r1' } })
    expect(mockSinAjuste).not.toHaveBeenCalled()
  })
})

describe('hz:eb3cbbf7:D2: la venta de una tarjeta de regalo se dice desde la vista previa', () => {
  beforeEach(() => mockVenueSettingsFindUnique.mockResolvedValue({ storeCreditOnly: false }))

  it('sin la cancelación iniciada: la vista previa contesta el rechazo de la confirmación y no anuncia efectivo', async () => {
    mockPaymentFindFirst.mockResolvedValueOnce({ ...completedPayment, orderId: 'o-tarjetas' })
    mockExigirCancelacion.mockRejectedValueOnce(
      new GiftCardError(
        'GIFT_CARD_CANCEL_NOT_STARTED',
        'Para devolver la venta de una tarjeta de regalo primero inicia su cancelación en Tarjetas de regalo › Cancelar venta.',
        409,
      ),
    )
    const body = parse(await call(base))
    expect(body).toMatchObject({ ok: false, code: 'GIFT_CARD_CANCEL_NOT_STARTED' })
    expect(body.requiresConfirmation).toBeUndefined()
    expect(mockExigirCancelacion).toHaveBeenCalledWith('v1', 'o-tarjetas')
  })

  it('con la cancelación en curso, una parte se rechaza y el cobro completo sí da la vista previa', async () => {
    mockPaymentFindFirst.mockResolvedValueOnce({ ...completedPayment, orderId: 'o-tarjetas' })
    mockExigirCancelacion.mockResolvedValueOnce('IN_PROGRESS')
    expect(parse(await call(base))).toMatchObject({ ok: false, code: 'GIFT_CARD_SALE_REFUND_MUST_BE_FULL' })

    mockPaymentFindFirst.mockResolvedValueOnce({ ...completedPayment, orderId: 'o-tarjetas' })
    mockExigirCancelacion.mockResolvedValueOnce('IN_PROGRESS')
    expect(parse(await call({ ...base, amount: 450 }))).toMatchObject({
      requiresConfirmation: true,
      message: expect.stringContaining('Las 2 tarjetas de regalo de esa venta quedan desactivadas y pierden su saldo de $450.00.'),
    })
  })

  it('al confirmar no se pregunta aquí: lo decide el servicio bajo su candado', async () => {
    mockPaymentFindFirst.mockResolvedValueOnce({ ...completedPayment, orderId: 'o-tarjetas' })
    mockIssue.mockResolvedValueOnce({ refundId: 'r1', amount: 100, remainingRefundable: 350, status: 'COMPLETED' })
    await call({ ...base, confirm: true })
    expect(mockExigirCancelacion).not.toHaveBeenCalled()
  })
})

describe('issue_refund con «Sólo saldo a favor» prendido', () => {
  const soloSaldo = () => mockVenueSettingsFindUnique.mockResolvedValue({ storeCreditOnly: true })

  it('la vista previa ya dice que por mercancía devuelta no se puede y no reembolsa', async () => {
    soloSaldo()
    mockPaymentFindFirst.mockResolvedValueOnce(completedPayment)
    const body = parse(await call({ ...base, reason: 'returned_goods' }))
    expect(body).toMatchObject({ ok: false, code: 'STORE_CREDIT_ONLY' })
    expect(body.requiresConfirmation).toBeUndefined()
    expect(mockIssue).not.toHaveBeenCalled()
  })

  it('al confirmar, la regla también corre con el cobro bloqueado (el ajuste pudo cambiar)', async () => {
    mockVenueSettingsFindUnique.mockResolvedValue({ storeCreditOnly: false })
    mockPaymentFindFirst.mockResolvedValueOnce(completedPayment)
    mockIssue.mockResolvedValueOnce({
      refundPaymentId: 'r1',
      orderId: 'o1',
      refundedAmount: 100,
      remainingRefundable: 300,
      reason: 'RETURNED_GOODS',
    })
    await call({ ...base, reason: 'returned_goods', confirm: true })
    const { reglasBajoCandado } = mockIssue.mock.calls[0][0]
    const tx = { venueSettings: { findUnique: jest.fn().mockResolvedValue({ storeCreditOnly: true }) } }
    await expect(reglasBajoCandado(tx, { original: { tenderSystemKind: null } })).rejects.toMatchObject({ code: 'STORE_CREDIT_ONLY' })
  })

  it('🔴 Codex r1 #1: al confirmar llega al servicio aunque esté prendido: una repetición debe contestar lo que ya se escribió', async () => {
    soloSaldo()
    mockPaymentFindFirst.mockResolvedValueOnce(completedPayment)
    mockIssue.mockResolvedValueOnce({
      refundPaymentId: 'r1',
      orderId: 'o1',
      refundedAmount: 100,
      remainingRefundable: 300,
      reason: 'RETURNED_GOODS',
    })
    const body = parse(await call({ ...base, reason: 'returned_goods', confirm: true }))
    expect(mockIssue).toHaveBeenCalledTimes(1)
    expect(body.code).toBeUndefined()
  })

  it('un cobro por error o lo pagado con saldo siguen pasando', async () => {
    soloSaldo()
    mockPaymentFindFirst.mockResolvedValueOnce(completedPayment)
    expect(parse(await call(base))).toMatchObject({ requiresConfirmation: true })
    mockPaymentFindFirst.mockResolvedValueOnce({ ...completedPayment, method: 'OTHER', tenderType: { systemKind: 'GIFT_CARD' } })
    expect(parse(await call({ ...base, reason: 'returned_goods' }))).toMatchObject({ requiresConfirmation: true })
  })
})

describe('issue_refund (critical money write, confirm-gated)', () => {
  it('previews exchange credit with the root method and drawer semantics from the single resolver', async () => {
    mockPaymentFindFirst.mockResolvedValueOnce({
      ...completedPayment,
      method: 'OTHER',
      fundsFlow: 'EXTERNAL_RECORDED',
      tenderType: { systemKind: 'EXCHANGE_CREDIT' },
    })
    mockChain.mockResolvedValueOnce({
      kind: 'INHERIT',
      rootPaymentId: 'root',
      exchangeId: 'exchange',
      money: { method: 'CASH', fundsFlow: 'CASH_DRAWER' },
    })
    const out = parse(await call(base))
    expect(mockChain).toHaveBeenCalledWith(expect.anything(), 'v1', 'pay-1')
    expect(out.preview).toMatchObject({ payment: { method: 'OTHER' }, refundMethod: 'CASH', saleDeCajonDeEfectivo: true })
    expect(out.message).toMatch(/cajón/)
    expect(mockIssue).not.toHaveBeenCalled()
  })

  it('returns chain rejection codes and details during preview without confirming', async () => {
    for (const code of ['EXCHANGE_CHAIN_NEEDS_TERMINAL', 'EXCHANGE_CHAIN_GIFT_CARD_PENDING'] as const) {
      mockPaymentFindFirst.mockResolvedValueOnce({ ...completedPayment, method: 'OTHER', tenderType: { systemKind: 'EXCHANGE_CREDIT' } })
      mockChain.mockResolvedValueOnce({
        kind: 'BLOCKED',
        error: new ExchangeError(code, 'No disponible', 422, { reason: 'PROCESSOR_ROOT' }),
      })
      const out = parse(await call(base))
      expect(out).toMatchObject({ ok: false, code, error: 'No disponible', details: { reason: 'PROCESSOR_ROOT' } })
      expect(out.requiresConfirmation).toBeUndefined()
    }
    expect(mockIssue).not.toHaveBeenCalled()
  })

  it('🔴 tarjeta de regalo: con refundMethod se rechaza con NO_ADMITIDO (F10, antes de pedir permiso); sin él, la vista previa dice que regresa al saldo', async () => {
    const conSaldo = {
      ...completedPayment,
      method: 'OTHER',
      fundsFlow: 'EXTERNAL_RECORDED',
      tenderTypeId: 'tender-gc',
      tenderCountsAsCash: false,
      tenderSatFormaPago: '01',
      externalSource: null,
      source: 'POS',
      tenderType: { systemKind: 'GIFT_CARD' },
    }
    // La vista previa y el origen del dinero leen el mismo cobro.
    mockPaymentFindFirst.mockResolvedValueOnce(conSaldo).mockResolvedValueOnce(conSaldo)
    // F10: 'sin-efectivo' sólo tiene payments:refund; antes el MCP le pedía refund-to-cash para acabar en el mismo rechazo.
    const rechazo = parse(await call({ ...base, venueId: 'sin-efectivo', refundMethod: 'CASH', confirm: true }))
    expect(rechazo).toMatchObject({ ok: false, code: 'NO_ADMITIDO_EN_ESTA_ENTRADA', dondeIr: ['MISMO_MEDIO'] })
    // S8b: el medio de tarjetas también lo usa el gasto de un saldo a favor; el texto nombra los dos (regresa a ESE saldo).
    expect(rechazo.error).toMatch(/saldo a favor/)
    expect(mockIssue).not.toHaveBeenCalled()

    mockPaymentFindFirst.mockResolvedValueOnce(conSaldo).mockResolvedValueOnce(conSaldo)
    const vista = parse(await call(base))
    expect(vista.requiresConfirmation).toBe(true)
    expect(vista.preview.regresaAlSaldoDeRegalo).toBe(true)
    expect(vista.message).toMatch(/saldo a favor/)
    expect(mockPaymentFindFirst.mock.calls[1][0].select.tenderType).toEqual({ select: { systemKind: true } })
  })

  it('rejects out-of-scope / no-perm — no reads, no refund', async () => {
    await expect(call({ ...base, venueId: 'foreign' })).rejects.toThrow('out of scope')
    await expect(call({ ...base, venueId: 'no-perm' })).rejects.toThrow('Forbidden')
    expect(mockPaymentFindFirst).not.toHaveBeenCalled()
    expect(mockIssue).not.toHaveBeenCalled()
  })

  it('🔴 H7 (Codex servidor r5): «Efectivo» sobre un efectivo que SÍ entró a la gaveta es el mismo medio: basta payments:refund', async () => {
    mockPaymentFindFirst.mockResolvedValue({ ...completedPayment, fundsFlow: 'CASH_DRAWER', cashMachineRef: null })
    mockIssue.mockResolvedValueOnce({ refundId: 'r-1', refundedAmount: 100 })
    await call({ ...base, venueId: 'sin-efectivo', refundMethod: 'CASH', confirm: true })
    expect(mockIssue).toHaveBeenCalledWith(expect.objectContaining({ permisoConcedido: 'payments:refund', refundMethod: 'CASH' }))
    mockPaymentFindFirst.mockReset()
  })

  it('🔴 H7: «Efectivo» sobre una TRANSFERENCIA (dinero que nunca entró a la gaveta) sí pide payments:refund-to-cash', async () => {
    mockPaymentFindFirst.mockResolvedValue({
      ...completedPayment,
      method: 'BANK_TRANSFER',
      fundsFlow: 'EXTERNAL_RECORDED',
      cashMachineRef: null,
    })
    await expect(call({ ...base, venueId: 'sin-efectivo', refundMethod: 'CASH', confirm: true })).rejects.toThrow('payments:refund-to-cash')
    expect(mockIssue).not.toHaveBeenCalled()
    mockPaymentFindFirst.mockReset()
  })

  it('🔴 H7: la cajera pide devolver en efectivo un DÉBITO de la terminal: «a la TPV» desde la primera respuesta, nunca el 403 de refund-to-cash', async () => {
    mockPaymentFindFirst.mockResolvedValue({ ...completedPayment, method: 'DEBIT_CARD', source: 'TPV', fundsFlow: 'AVOQADO_PROCESSED' })
    const out = parse(await call({ ...base, venueId: 'sin-efectivo', refundMethod: 'CASH', confirm: true }))
    expect(out).toMatchObject({
      ok: false,
      code: 'NO_ADMITIDO_EN_ESTA_ENTRADA',
      cardRefundNotSupported: true,
      dondeIr: ['TPV'],
      useInstead: 'refund_card_on_terminal',
    })
    expect(mockIssue).not.toHaveBeenCalled()
    mockPaymentFindFirst.mockReset()
  })

  it('sin payments:refund-to-cash, transferencia o el mismo medio siguen funcionando', async () => {
    mockPaymentFindFirst.mockResolvedValue(completedPayment)
    expect(parse(await call({ ...base, venueId: 'sin-efectivo', refundMethod: 'BANK_TRANSFER' })).requiresConfirmation).toBe(true)
    expect(parse(await call({ ...base, venueId: 'sin-efectivo' })).requiresConfirmation).toBe(true)
    mockPaymentFindFirst.mockReset()
  })

  it.each([
    ['sin refundMethod', {}],
    ['con refundMethod CASH', { refundMethod: 'CASH' }],
  ])('🔴 Codex r1 #14 (decisión c): una venta de la máquina devuelta en efectivo %s pide payments:refund-to-cash', async (_n, extra) => {
    const deLaMaquina = { ...completedPayment, fundsFlow: 'EXTERNAL_RECORDED', tenderCountsAsCash: false, cashMachineRef: 'AQ0000000000AB' }
    mockPaymentFindFirst.mockResolvedValue(deLaMaquina)
    await expect(call({ ...base, venueId: 'sin-efectivo', ...extra, confirm: true })).rejects.toThrow('payments:refund-to-cash')
    expect(mockIssue).not.toHaveBeenCalled()
    // Por transferencia no sale de la gaveta: basta payments:refund.
    expect(parse(await call({ ...base, venueId: 'sin-efectivo', refundMethod: 'BANK_TRANSFER' })).requiresConfirmation).toBe(true)
    mockPaymentFindFirst.mockReset()
  })

  it('refuses a payment outside scope or not found', async () => {
    mockPaymentFindFirst.mockResolvedValueOnce(null)
    const out = parse(await call(base))
    expect(out.ok).toBe(false)
    expect(mockIssue).not.toHaveBeenCalled()
  })

  it('refuses non-COMPLETED payments and over-amount refunds (no service call)', async () => {
    mockPaymentFindFirst.mockResolvedValueOnce({ ...completedPayment, status: 'REFUNDED' })
    const notCompleted = parse(await call(base))
    expect(notCompleted.ok).toBe(false)

    mockPaymentFindFirst.mockResolvedValueOnce(completedPayment)
    const tooMuch = parse(await call({ ...base, amount: 451 })) // original total = 450
    expect(tooMuch.ok).toBe(false)
    expect(tooMuch.error).toMatch(/excede/)
    expect(mockIssue).not.toHaveBeenCalled()
  })

  it('without confirm: PREVIEWS the refund and does NOT move money', async () => {
    mockPaymentFindFirst.mockResolvedValueOnce(completedPayment)
    const out = parse(await call(base))
    expect(out.requiresConfirmation).toBe(true)
    expect(out.preview).toMatchObject({
      payment: { id: 'pay-1', orderNumber: 'A-77', method: 'CASH', originalTotal: 450 },
      refundAmount: 100,
      reason: 'ACCIDENTAL_CHARGE',
    })
    expect(mockIssue).not.toHaveBeenCalled()
  })

  /**
   * 🔴 Desde 2026-08-16 un reembolso en efectivo RESTA del cajón del local
   * (`postCashRefundToDrawer`). Quien opera por MCP no está frente a esa caja: la
   * vista previa tiene que decirle que va a mover dinero FÍSICO de un local, o
   * confirma a ciegas algo que alguien tendrá que sacar del cajón.
   */
  it('la vista previa AVISA que el efectivo sale del cajón del local', async () => {
    mockPaymentFindFirst.mockResolvedValueOnce(completedPayment)
    const out = parse(await call(base))
    expect(out.preview.saleDeCajonDeEfectivo).toBe(true)
    expect(out.message).toMatch(/cajón/i)
  })

  it('hz:f240839f:D1: dice si lo pagado con su paquete regresa, con su condición; sin paquete, ni lo menciona', async () => {
    mockPaymentFindFirst.mockResolvedValue({ ...completedPayment, orderId: 'o1' })
    const dice = async () => parse(await call(base)).message
    expect(await dice()).not.toContain('paquete')
    mockCredito.mockResolvedValue('REGRESA')
    expect(await dice()).toContain('Cuando toda la venta quede reembolsada antes de que se prepare')
    // Aquí no se elige la propina: por importe siempre se reparte, así que devolver sólo lo de la venta no la completa.
    expect(await dice()).toContain('para que la venta quede completa, reembolsa completos todos sus cobros.')
    expect(await dice()).not.toContain('sin contar la propina')
    mockCredito.mockResolvedValue('NO_REGRESA')
    expect(await dice()).toContain('NO regresa solo')
    expect(mockCredito).toHaveBeenCalledWith(expect.anything(), { venueId: 'v1', paymentId: 'pay-1' })
    mockPaymentFindFirst.mockReset()
  })

  it('un cobro que NO estaba en el cajón (transferencia) no promete mover efectivo', async () => {
    mockPaymentFindFirst.mockResolvedValueOnce({ ...completedPayment, method: 'BANK_TRANSFER', fundsFlow: 'EXTERNAL_RECORDED' })
    const out = parse(await call(base))
    expect(out.preview.saleDeCajonDeEfectivo).toBe(false)
    expect(out.message).not.toMatch(/cajón/i)
  })

  it('un vale que cuenta como efectivo físico también avisa (tenderSemantics, no method===CASH)', async () => {
    mockPaymentFindFirst.mockResolvedValueOnce({
      ...completedPayment,
      method: 'OTHER',
      tenderTypeId: 'tender-vale',
      tenderCountsAsCash: true,
    })
    const out = parse(await call(base))
    expect(out.preview.saleDeCajonDeEfectivo).toBe(true)
  })

  it('máquina de efectivo (A6): su venta no entró al cajón, pero la devolución en efectivo SÍ sale de él', async () => {
    const deLaMaquina = { ...completedPayment, fundsFlow: 'EXTERNAL_RECORDED', tenderCountsAsCash: false, cashMachineRef: 'AQ0000000000AB' }
    // La herramienta lee el cobro y, para decidir destino y permiso, su origen (`origenDelDinero`): la MISMA fila.
    mockPaymentFindFirst.mockResolvedValue(deLaMaquina)
    const sinEscoger = parse(await call(base))
    expect(sinEscoger.preview.saleDeCajonDeEfectivo).toBe(true)
    expect(sinEscoger.message).toMatch(/cajón/i)
    expect(mockPaymentFindFirst.mock.calls[0][0].select.cashMachineRef).toBe(true)
    expect(parse(await call({ ...base, refundMethod: 'BANK_TRANSFER' })).preview.saleDeCajonDeEfectivo).toBe(false)
    mockPaymentFindFirst.mockReset()
  })

  it('BLOCKS card payments — Blumon card refunds are done on the terminal, not via API', async () => {
    for (const method of ['CREDIT_CARD', 'DEBIT_CARD']) {
      mockPaymentFindFirst.mockResolvedValueOnce({ ...completedPayment, method, source: 'TPV' })
      const out = parse(await call({ ...base, confirm: true })) // even with confirm, must not proceed
      expect(out.ok).toBe(false)
      expect(out.cardRefundNotSupported).toBe(true)
      expect(out.error).toMatch(/terminal/i)
      expect(out.useInstead).toBe('refund_card_on_terminal')
      expect(mockIssue).not.toHaveBeenCalled() // never records a bookkeeping refund for a card
    }
  })

  it('una tarjeta registrada a mano (source APP) NO se manda a la terminal: vista previa por el mismo medio', async () => {
    mockPaymentFindFirst.mockResolvedValueOnce({ ...completedPayment, method: 'CREDIT_CARD', source: 'APP' })
    const out = parse(await call(base))
    expect(out.cardRefundNotSupported).toBeUndefined()
    expect(out.requiresConfirmation).toBe(true)
    expect(out.preview.saleDeCajonDeEfectivo).toBe(false)
  })

  it('una tarjeta registrada a mano no admite escoger otro medio', async () => {
    mockPaymentFindFirst.mockResolvedValueOnce({ ...completedPayment, method: 'CREDIT_CARD', source: 'APP' })
    const out = parse(await call({ ...base, refundMethod: 'CASH' }))
    expect(out.ok).toBe(false)
    expect(out.error).toBe('Este cobro sólo se devuelve por el mismo medio con que se pagó.')
  })

  it('refundMethod null: el esquema lo acepta y se comporta como ausente (mismo medio)', async () => {
    expect(schemas.get('issue_refund')!.refundMethod.safeParse(null).success).toBe(true)
    mockPaymentFindFirst.mockResolvedValueOnce(completedPayment)
    const out = parse(await call({ ...base, refundMethod: null }))
    expect(out.requiresConfirmation).toBe(true)
    expect(out.preview.saleDeCajonDeEfectivo).toBe(true) // efectivo original, mismo medio
  })

  it('with confirm:true: converts pesos->cents, issues, and audits', async () => {
    mockPaymentFindFirst.mockResolvedValueOnce(completedPayment)
    mockIssue.mockResolvedValueOnce({
      refundId: 'ref-1',
      originalPaymentId: 'pay-1',
      amount: 100,
      remainingRefundable: 350,
      status: 'COMPLETED',
    })

    const out = parse(await call({ ...base, note: 'cliente insatisfecho', confirm: true }))

    expect(mockIssue).toHaveBeenCalledWith(
      expect.objectContaining({
        venueId: 'v1',
        paymentId: 'pay-1',
        amount: 10000,
        reason: 'ACCIDENTAL_CHARGE',
        staffId: 's1',
        idempotencyKey: 'mcp-test-payment-001',
        note: 'cliente insatisfecho',
      }),
    )
    expect(out).toMatchObject({ ok: true, refund: { refundId: 'ref-1', amount: 100, remainingRefundable: 350 } })
    expect(mockAudit.mock.calls[0][1]).toMatchObject({ action: 'REFUND_ISSUED', entity: 'Payment', entityId: 'ref-1', venueId: 'v1' })
  })

  it('vista previa de una transferencia con refundMethod CASH: sale del cajón', async () => {
    mockPaymentFindFirst.mockResolvedValueOnce({ ...completedPayment, method: 'BANK_TRANSFER', fundsFlow: 'EXTERNAL_RECORDED' })
    const out = parse(await call({ ...base, refundMethod: 'CASH' }))
    expect(out.preview.saleDeCajonDeEfectivo).toBe(true)
    expect(out.preview.refundMethod).toBe('CASH')
  })

  it('vista previa de un efectivo con refundMethod BANK_TRANSFER: no promete cajón', async () => {
    mockPaymentFindFirst.mockResolvedValueOnce(completedPayment)
    const out = parse(await call({ ...base, refundMethod: 'BANK_TRANSFER' }))
    expect(out.preview.saleDeCajonDeEfectivo).toBe(false)
  })

  it('una tarjeta de terminal externa NO se puede devolver en efectivo: rechaza sin ofrecer confirm', async () => {
    mockPaymentFindFirst.mockResolvedValueOnce({ ...completedPayment, method: 'OTHER', externalSource: 'Tarjeta (terminal externa)' })
    const out = parse(await call({ ...base, refundMethod: 'CASH' }))
    expect(out.ok).toBe(false)
    expect(out.requiresConfirmation).toBeUndefined()
    expect(out.error).toBe('Este cobro sólo se devuelve por el mismo medio con que se pagó.')
    expect(mockIssue).not.toHaveBeenCalled()
  })

  it('confirm:true con refundMethod CASH lo pasa al servicio y a la auditoría', async () => {
    mockPaymentFindFirst.mockResolvedValueOnce({ ...completedPayment, method: 'BANK_TRANSFER', fundsFlow: 'EXTERNAL_RECORDED' })
    mockIssue.mockResolvedValueOnce({
      refundId: 'ref-2',
      originalPaymentId: 'pay-1',
      amount: 100,
      remainingRefundable: 350,
      status: 'COMPLETED',
    })
    await call({ ...base, refundMethod: 'CASH', confirm: true })
    expect(mockIssue).toHaveBeenCalledWith(expect.objectContaining({ refundMethod: 'CASH' }))
    expect(mockAudit.mock.calls[0][1].data).toMatchObject({ refundMethod: 'CASH' })
  })

  it('surfaces a service rejection (e.g. exceeds remaining) as ok:false', async () => {
    mockPaymentFindFirst.mockResolvedValueOnce(completedPayment)
    mockIssue.mockRejectedValueOnce(new Error('Refund amount exceeds remaining refundable'))
    const out = parse(await call({ ...base, confirm: true }))
    expect(out.ok).toBe(false)
    expect(out.error).toMatch(/remaining/)
    expect(out).not.toHaveProperty('code')
  })

  it('🔴 B1 r1 (fix 3): un rechazo de negocio del servicio conserva su `code` y sus `details` (el agente distingue cada caso)', async () => {
    mockPaymentFindFirst.mockResolvedValueOnce(completedPayment)
    mockIssue.mockRejectedValueOnce(
      new GiftCardError('GIFT_CARD_TENDER_NOT_ALLOWED', 'La tarjeta de regalo terminación 4321 ya fue cancelada.', 409, {
        motivo: 'SOBRE_DESACTIVADO',
        giftCardIds: ['gc-1'],
      }),
    )
    expect(parse(await call({ ...base, confirm: true }))).toEqual({
      ok: false,
      code: 'GIFT_CARD_TENDER_NOT_ALLOWED',
      details: { motivo: 'SOBRE_DESACTIVADO', giftCardIds: ['gc-1'] },
      error: 'La tarjeta de regalo terminación 4321 ya fue cancelada.',
    })

    mockPaymentFindFirst.mockResolvedValueOnce(completedPayment)
    mockIssue.mockRejectedValueOnce(new GiftCardError('GIFT_CARD_CANCEL_NOT_STARTED', 'Primero inicia «Cancelar venta».', 409))
    expect(parse(await call({ ...base, confirm: true }))).toEqual({
      ok: false,
      code: 'GIFT_CARD_CANCEL_NOT_STARTED',
      error: 'Primero inicia «Cancelar venta».',
    })

    // Cualquier AppError lleva su `code` (no sólo los de tarjetas).
    mockPaymentFindFirst.mockResolvedValueOnce(completedPayment)
    mockIssue.mockRejectedValueOnce(new ConflictError('La llave ya pertenece a otra operación', 'IDEMPOTENCY_KEY_REUSED'))
    expect(parse(await call({ ...base, confirm: true }))).toMatchObject({ ok: false, code: 'IDEMPOTENCY_KEY_REUSED' })
  })
})

it('hz:433063d4:D18: un reembolso que toca el dinero de un paquete contesta PACK_MONEY_RESERVED con el texto de la tabla, tal cual', async () => {
  mockPaymentFindFirst.mockResolvedValueOnce(completedPayment)
  mockIssue.mockRejectedValueOnce(errorDePaquete('PACK_MONEY_RESERVED'))
  expect(parse(await call({ ...base, confirm: true }))).toEqual({
    ok: false,
    code: 'PACK_MONEY_RESERVED',
    error:
      'Lo del paquete se devuelve desde el panel, con «Devolver paquete». Si ya le devolviste el dinero, regístralo ahí con «Ya se devolvió por fuera».',
  })
})

it('no ejecuta dinero sin una llave estable de reintento', async () => {
  const out = parse(
    await call({
      venueId: 'v1',
      paymentId: 'pay-1',
      amount: 10,
      method: 'cash',
      reason: 'other',
      confirm: true,
      idempotencyKey: undefined,
    }),
  )
  expect(out).toMatchObject({ needsInput: true, field: 'idempotencyKey' })
  expect(mockIssue).not.toHaveBeenCalled()
})

// F3 (revisión final, pedidos en línea fase 2): el cobro de Stripe de un pedido en línea con tarjeta se devuelve con su propia
// herramienta; issue_refund lo dice desde la vista previa y en el 409, en vez de dejar al agente en un callejón.
describe('issue_refund sobre el cobro de tarjeta de un pedido en línea', () => {
  const cobroDeStripe = {
    ...completedPayment,
    method: 'CREDIT_CARD',
    source: 'WEB',
    fundsFlow: 'AVOQADO_PROCESSED',
    orderId: 'ord1',
    processorId: 'pi_1',
  }
  beforeEach(() => {
    mockOnlineOrderFindFirst.mockResolvedValue({
      paymentMode: 'CARD_ONLINE',
      charge: { id: 'ch1', status: 'CAPTURED', paymentIntentId: 'pi_1' },
    })
  })

  it('la vista previa ya dice qué herramienta usar (online_order_card_refund) y no ofrece confirmar', async () => {
    mockPaymentFindFirst.mockResolvedValueOnce(cobroDeStripe)
    const out = parse(await call(base))
    expect(out).toMatchObject({ ok: false, code: 'ONLINE_ORDER_REFUND_VIA_ONLINE_ORDERS', useInstead: 'online_order_card_refund' })
    expect(out.error).toContain('online_order_card_refund')
    expect(out.requiresConfirmation).toBeUndefined()
    expect(mockIssue).not.toHaveBeenCalled()
  })

  it('si el 409 llega del servicio al confirmar, también dice qué herramienta usar', async () => {
    mockOnlineOrderFindFirst.mockResolvedValue(null)
    mockPaymentFindFirst.mockResolvedValueOnce(cobroDeStripe)
    mockIssue.mockRejectedValueOnce(
      new ConflictError(
        'Devuelve este pago desde Pedidos en línea para que regrese a la tarjeta del cliente.',
        'ONLINE_ORDER_REFUND_VIA_ONLINE_ORDERS',
      ),
    )
    const out = parse(await call({ ...base, confirm: true }))
    expect(out).toMatchObject({ ok: false, code: 'ONLINE_ORDER_REFUND_VIA_ONLINE_ORDERS', useInstead: 'online_order_card_refund' })
  })
})

describe('issue_refund sobre una liga de pago de Stripe (hz:866db0a4:D5): sólo la anota, y lo dice', () => {
  const cobroDeLiga = {
    ...completedPayment,
    method: 'CREDIT_CARD',
    source: 'WEB',
    fundsFlow: 'AVOQADO_PROCESSED',
    orderId: 'ord1',
    processorId: 'pi_1',
  }
  beforeEach(() => {
    mockOnlineOrderFindFirst.mockResolvedValue(null)
    mockPaymentFindFirst.mockResolvedValueOnce(cobroDeLiga)
  })

  it('la vista previa avisa que el dinero no regresa a la tarjeta y con qué sí', async () => {
    mockTarjeta.mockResolvedValue({ available: true, last4: '4242', refunds: [] })
    const out = parse(await call(base))
    expect(out).toMatchObject({ requiresConfirmation: true, soloSeAnota: true, toReturnMoneyUse: 'refund_payment_link_to_card' })
    expect(out.message).toContain('ANOTARÁ $100')
    expect(out.message).toContain('NO le regresa el dinero')
    expect(out.message).not.toContain('DEVOLVERÁ')
    expect(mockTarjeta).toHaveBeenCalledWith('v1', 'pay-1')
  })

  it('con uno en camino a su tarjeta, la vista previa ya da el 409 de la confirmación', async () => {
    mockTarjeta.mockResolvedValue({ available: true, last4: '4242', refunds: [{ status: 'PENDING', amount: '50.00' }] })
    const out = parse(await call(base))
    expect(out).toMatchObject({ ok: false, code: 'CARD_REFUND_IN_PROGRESS', error: expect.stringContaining('$50.00') })
    expect(out.requiresConfirmation).toBeUndefined()
  })

  it('un cobro que no puede ir a la tarjeta (OXXO, SPEI) también sólo se anota, sin mandar a la otra herramienta', async () => {
    mockTarjeta.mockResolvedValue({ available: false, last4: null, refunds: [] })
    const out = parse(await call(base))
    expect(out).toMatchObject({ requiresConfirmation: true, soloSeAnota: true })
    expect(out.toReturnMoneyUse).toBeUndefined()
  })

  it('🔴 con uno que el banco regresó sin cerrar, dice cuál es y con qué se cierra: anotar otro no lo cierra', async () => {
    mockTarjeta.mockResolvedValue({ available: false, last4: '4242', refunds: [{ id: 'cr1', status: 'REVERSED', amount: '50.00' }] })
    const out = parse(await call(base))
    expect(out).toMatchObject({ requiresConfirmation: true, toCloseReturnedRefundUse: 'resolve_payment_link_card_refund' })
    expect(out.message).toContain('El banco regresó otro reembolso de $50.00 de este pago')
  })

  it('lo que no es de una liga sigue igual', async () => {
    mockTarjeta.mockResolvedValue(undefined)
    const out = parse(await call(base))
    expect(out.message).toContain('Esto DEVOLVERÁ $100')
    expect(out.soloSeAnota).toBeUndefined()
  })
})

describe('resolve_payment_link_card_refund (hz:866db0a4:D5)', () => {
  beforeEach(() => void (scope.scopes = ['mcp:write']))
  afterEach(() => void delete scope.scopes)

  it('🔴 si otra persona ya lo había registrado, pide revisar si ya se le entregó el dinero y no deja otra bitácora', async () => {
    const cerrar = () =>
      handlers.get('resolve_payment_link_card_refund')!(
        { venueId: 'v1', paymentId: 'pay-1', refundId: 'cr1', method: 'CASH', confirm: true },
        {},
      )
    mockCerrarRebote.mockResolvedValueOnce({ status: 'RESOLVED', replay: true })
    const repetido = parse(await cerrar())
    expect(repetido).toMatchObject({ ok: true, replay: true, message: expect.stringContaining('Revisen si ya se le entregó el dinero') })
    expect(mockAudit).not.toHaveBeenCalled()

    mockCerrarRebote.mockResolvedValueOnce({ status: 'RESOLVED', replay: false })
    expect(parse(await cerrar()).message).toBeUndefined()
    expect(mockAudit).toHaveBeenCalledTimes(1)
  })
})

describe('Codex servidor r2 (familia B) en issue_refund', () => {
  const MAQUINA = 'AQ0000000000AB'
  const credito = { ...completedPayment, method: 'OTHER', fundsFlow: 'EXTERNAL_RECORDED', tenderType: { systemKind: 'EXCHANGE_CREDIT' } }
  afterEach(() => {
    mockPaymentFindFirst.mockReset()
    mockLinkFindFirst.mockReset()
  })

  it('🔴 r2 #2: lo pagado con el crédito de un Cambio de una venta de la máquina sale de la gaveta ⇒ pide payments:refund-to-cash', async () => {
    mockPaymentFindFirst.mockImplementation(async (a: any) => (a.where.id === 'raiz' ? { cashMachineRef: MAQUINA } : credito))
    mockLinkFindFirst.mockResolvedValue({ originPaymentId: 'raiz' })
    mockChain.mockResolvedValue({
      kind: 'INHERIT',
      rootPaymentId: 'raiz',
      exchangeId: 'cambio-1',
      money: { method: 'CASH', fundsFlow: 'CASH_DRAWER', salidaDeGaveta: true },
    })
    await expect(call({ ...base, venueId: 'sin-efectivo', confirm: true })).rejects.toThrow('payments:refund-to-cash')
    expect(mockIssue).not.toHaveBeenCalled()
    mockChain.mockReset()
  })

  it('🔴 el escritor recibe el permiso que se concedió para ESE destino (y lo confirma bajo sus candados)', async () => {
    mockPaymentFindFirst.mockResolvedValue({
      ...completedPayment,
      fundsFlow: 'EXTERNAL_RECORDED',
      tenderCountsAsCash: false,
      cashMachineRef: MAQUINA,
    })
    mockIssue.mockResolvedValue({ refundId: 'r1', amount: 100, originalPaymentId: 'pay-1' })
    await call({ ...base, confirm: true }).catch(() => undefined)
    expect(mockIssue).toHaveBeenCalledWith(expect.objectContaining({ permisoConcedido: 'payments:refund-to-cash' }))
  })
})

describe('🔴 D5 (r6 caso 7): el MCP decide con la matriz ANTES de pedir refund-to-cash', () => {
  const MAQUINA = 'AQ0000000000AB'
  const credito = { ...completedPayment, method: 'OTHER', fundsFlow: 'EXTERNAL_RECORDED', tenderType: { systemKind: 'EXCHANGE_CREDIT' } }
  /** El cobro con crédito de Cambio y su raíz (de la máquina o una venta ordinaria), como los lee el MCP y su autorización. */
  const comoCredito = (raizDeLaMaquina: boolean) => {
    mockPaymentFindFirst.mockImplementation(async (a: any) =>
      a.where.id === 'raiz' ? { cashMachineRef: raizDeLaMaquina ? MAQUINA : null } : credito,
    )
    mockLinkFindFirst.mockResolvedValue({ originPaymentId: 'raiz' })
  }
  afterEach(() => {
    mockPaymentFindFirst.mockReset()
    mockLinkFindFirst.mockReset()
  })

  it.each([
    ['CADENA_DE_MAQUINA', 'CASH'],
    ['CADENA_DE_MAQUINA', 'BANK_TRANSFER'],
    ['ORDINARIO', 'CASH'],
    ['ORDINARIO', 'BANK_TRANSFER'],
  ] as const)(
    '🔴 crédito de Cambio (raíz %s) con refundMethod %s y SÓLO payments:refund ⇒ «no admitido» con a dónde ir, nunca un error de permiso',
    async (origen, refundMethod) => {
      comoCredito(origen === 'CADENA_DE_MAQUINA')
      const esperado = celda(origen, true, 'MCP', refundMethod)
      if (esperado.admitido) throw new Error('la matriz debía rechazarla')
      const out = parse(await call({ ...base, venueId: 'sin-efectivo', refundMethod, confirm: true }))
      expect(out).toMatchObject({
        ok: false,
        code: 'NO_ADMITIDO_EN_ESTA_ENTRADA',
        error: MENSAJE_MISMO_MEDIO,
        dondeIr: ['MISMO_MEDIO', 'SALDO_A_FAVOR'],
      })
      expect(out).toMatchObject({ code: esperado.codigo, error: esperado.mensaje, dondeIr: esperado.dondeIr })
      expect(mockIssue).not.toHaveBeenCalled()
    },
  )

  it('el mismo crédito sin medio (por el de su origen) sigue con la matriz: raíz ordinaria ⇒ basta payments:refund', async () => {
    comoCredito(false)
    mockChain.mockResolvedValue({
      kind: 'INHERIT',
      rootPaymentId: 'raiz',
      exchangeId: 'cambio-1',
      money: { method: 'CASH', fundsFlow: 'CASH_DRAWER' },
    })
    expect(parse(await call({ ...base, venueId: 'sin-efectivo' })).requiresConfirmation).toBe(true)
    mockChain.mockReset()
  })

  it('la autorización básica sigue antes de leer nada: sin payments:refund, error de permiso', async () => {
    comoCredito(true)
    await expect(call({ ...base, venueId: 'no-perm', refundMethod: 'CASH' })).rejects.toThrow('Forbidden')
    expect(mockPaymentFindFirst).not.toHaveBeenCalled()
  })
})
