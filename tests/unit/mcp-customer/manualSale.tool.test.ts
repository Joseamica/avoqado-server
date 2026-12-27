/**
 * record_serialized_sale MCP tool: exposes Task 4's `createOneManualSale`
 * (single-row, already-approved external SIM sale) through the customer MCP.
 *
 * Org-level write (mirrors saleVerifications.ts's requireReviewAccess pattern,
 * NOT the per-venue guard.venueFilter/requirePermission pair) — the caller
 * does not know the storeId upfront (createOneManualSale resolves storeName
 * against the org's venues internally), so the permission is checked against
 * ANY venue in the connected staff's active org, not one they pre-select.
 *
 * Tests: preview (no confirm) returns requiresConfirmation with a Spanish
 * preview and never calls the service; confirm:true calls
 * createOneManualSale(orgId, actorStaffId, row) and audits; missing
 * manual-sales:create anywhere in the org → ScopeError, no service call;
 * service {ok:false} surfaces the Spanish error without throwing.
 */
import { registerManualSaleTools } from '../../../src/mcp/tools/manualSale'
import type { McpScope } from '../../../src/mcp/scope'
import type { UserAccess } from '../../../src/services/access/access.service'

const mockCreateOneManualSale = jest.fn()
const mockAudit = jest.fn()
const mockHasPermission = jest.fn()
const mockLinkingFlag = jest.fn()

jest.mock('@/services/dashboard/manualSale.service', () => ({
  ...jest.requireActual('@/services/dashboard/manualSale.service'), // los números, con la regla de verdad
  createOneManualSale: (...a: unknown[]) => mockCreateOneManualSale(...(a as [])),
}))
const mockResolveStaff = jest.fn()
const mockResolveIccid = jest.fn()
jest.mock('@/services/dashboard/manualSale.resolvers', () => ({
  ...jest.requireActual('@/services/dashboard/manualSale.resolvers'), // el importe, con el cálculo de verdad
  resolveIccid: (...a: unknown[]) => mockResolveIccid(...(a as [])),
  resolveStaffByCode: (...a: unknown[]) => mockResolveStaff(...(a as [])),
  resolveVenue: async (_org: string, name: string) => ({ venue: { id: 'v1', name, slug: 'bae' } }),
}))
jest.mock('@/mcp/audit', () => ({ auditMcpWrite: (...a: unknown[]) => mockAudit(...(a as [])) }))
jest.mock('@/services/access/access.service', () => ({
  hasPermission: (...a: unknown[]) => mockHasPermission(...(a as [])),
}))
jest.mock('@/services/playtelecom/linkingNumber.flag', () => ({
  isLinkingNumberEnabledForOrg: (...a: unknown[]) => mockLinkingFlag(...(a as [])),
}))

const handlers = new Map<string, (a: Record<string, unknown>, e: unknown) => Promise<{ content: Array<{ text: string }> }>>()
const call = (args: Record<string, unknown>) => handlers.get('record_serialized_sale')!(args, {})
const parse = (r: { content: Array<{ text: string }> }) => JSON.parse(r.content[0].text)

const access = (organizationId: string): UserAccess =>
  ({
    userId: 's1',
    venueId: 'v1',
    organizationId,
    role: 'MANAGER',
    corePermissions: [],
    whiteLabelEnabled: false,
    enabledFeatures: [],
    featureAccess: {},
    featureMetadata: {},
  }) as unknown as UserAccess

const baseInput = {
  iccid: '8952140012345678901',
  promoterName: 'Juan Pérez',
  storeName: 'BAE Unidad Pavón (898)',
  saleDate: '2026-07-05',
  saleType: 'Línea nueva',
  paymentForm: 'Efectivo',
  amount: 250,
}

function buildScope(perVenue: Array<[string, UserAccess]>): McpScope {
  return {
    staffId: 's1',
    activeOrg: 'org-1',
    scopes: ['mcp:read', 'mcp:write'],
    allowedVenueIds: perVenue.map(([id]) => id),
    perVenueAccess: new Map(perVenue),
  } as McpScope
}

beforeEach(() => {
  jest.clearAllMocks()
  mockHasPermission.mockReturnValue(true) // default: staff has manual-sales:create somewhere in the org
  mockResolveIccid.mockResolvedValue({ item: { id: 'sim1', serialNumber: baseInput.iccid } })
  mockResolveStaff.mockResolvedValue({ staff: { id: 'juan', firstName: 'Juan', lastName: 'Pérez', employeeCode: 'PROMO-42' } })
  mockLinkingFlag.mockResolvedValue(false) // default: org sin el interruptor del número de vinculación
  handlers.clear()
  const scope = buildScope([['v1', access('org-1')]])
  registerManualSaleTools({ tool: (...a: unknown[]) => handlers.set(a[0] as string, a[a.length - 1] as never) } as never, scope)
})

describe('record_serialized_sale — confirm gating', () => {
  it('without confirm → requiresConfirmation with a Spanish preview, service NOT called', async () => {
    const out = parse(await call(baseInput))
    expect(out.ok).toBe(false)
    expect(out.requiresConfirmation).toBe(true)
    expect(out.message).toEqual(expect.any(String))
    // Spanish, human-readable, mentions iccid/vendedor/tienda/amount. How to confirm is added once by the catalog.
    expect(out.message).toContain(baseInput.iccid)
    expect(out.message).toContain(baseInput.promoterName)
    expect(out.message).toContain(baseInput.storeName)
    expect(out.message).toContain('250')
    expect(mockCreateOneManualSale).not.toHaveBeenCalled()
    expect(mockAudit).not.toHaveBeenCalled()
  })

  it('con sólo el código, la vista previa dice de quién es', async () => {
    const out = parse(await call({ ...baseInput, promoterName: undefined, promoterCode: 'PROMO-42' }))
    expect(out.message).toContain('Juan Pérez')
  })

  it('🔴 nombre de una persona y código de otra: pregunta, no enseña una y registra a la otra (hz:39ee10e9:D4, Codex r8 #2)', async () => {
    mockResolveStaff.mockImplementation(async (_org: string, code?: string) => ({
      staff: code ? { id: 'bruno', firstName: 'Bruno', lastName: 'Gil' } : { id: 'juan', firstName: 'Juan', lastName: 'Pérez' },
    }))
    for (const confirm of [undefined, true])
      expect(parse(await call({ ...baseInput, promoterCode: '02', confirm }))).toMatchObject({
        ok: false,
        error: 'El código 02 no es de Juan Pérez. Pregunta cuál de los dos es el vendedor.',
      })
    expect(mockCreateOneManualSale).not.toHaveBeenCalled()
  })

  it('una SIM ya vendida se dice en la vista previa, sin pedir confirmación', async () => {
    mockResolveIccid.mockResolvedValue({ error: 'ICCID ya vendido' })
    expect(parse(await call(baseInput))).toEqual({ ok: false, error: 'ICCID ya vendido' })
  })
})

describe('record_serialized_sale — confirm:true executes + audits', () => {
  it('calls createOneManualSale(orgId, actorStaffId, row) and audits on success', async () => {
    mockCreateOneManualSale.mockResolvedValueOnce({ ok: true, orderId: 'ord-1', verificationId: 'ver-1', venueId: 'v1' })
    const out = parse(await call({ ...baseInput, confirm: true }))

    expect(mockCreateOneManualSale).toHaveBeenCalledTimes(1)
    const [orgId, actorStaffId, row, opts] = mockCreateOneManualSale.mock.calls[0]
    expect(orgId).toBe('org-1')
    expect(actorStaffId).toBe('s1')
    expect(opts).toEqual({ requireLinkingNumber: false, visto: { ficha: 'sim1', tienda: 'v1', vendedor: 'juan' } })
    expect(mockLinkingFlag).toHaveBeenCalledWith('org-1')
    expect(row).toMatchObject({
      iccid: baseInput.iccid,
      promoterName: baseInput.promoterName,
      storeName: baseInput.storeName,
      saleDate: baseInput.saleDate,
      saleType: baseInput.saleType,
      paymentForm: baseInput.paymentForm,
      amount: '250.00', // pesos 1:1, NOT cents
    })

    expect(out.ok).toBe(true)
    expect(out.orderId).toBe('ord-1')

    expect(mockAudit).toHaveBeenCalledTimes(1)
    const [auditedScope, auditPayload] = mockAudit.mock.calls[0]
    expect(auditedScope.staffId).toBe('s1')
    expect(auditPayload).toMatchObject({
      action: expect.any(String),
      entity: 'Order',
      entityId: 'ord-1',
      venueId: 'v1',
    })
  })

  // A8-2: con el interruptor prendido el servicio exige el número; sin él, la fila falla con el motivo del servicio en
  // vez de entrar sin número.
  it('passes requireLinkingNumber from the org flag (prendido)', async () => {
    mockLinkingFlag.mockResolvedValue(true)
    mockCreateOneManualSale.mockResolvedValueOnce({ ok: true, orderId: 'ord-1', verificationId: 'ver-1', venueId: 'v1' })
    await call({ ...baseInput, linkingNumber: '5512345678', confirm: true })
    expect(mockCreateOneManualSale.mock.calls[0][3]).toEqual({
      requireLinkingNumber: true,
      visto: { ficha: 'sim1', tienda: 'v1', vendedor: 'juan' },
    })
    // hz:39ee10e9:D9: sin el número se dice desde la vista previa, y confirmando tampoco llega al servicio.
    for (const confirm of [undefined, true])
      expect(parse(await call({ ...baseInput, confirm }))).toEqual({ ok: false, error: 'Falta el número de vinculación' })
    expect(mockCreateOneManualSale).toHaveBeenCalledTimes(1)
  })

  it('service {ok:false} surfaces the Spanish error via text(), no throw, no audit', async () => {
    mockCreateOneManualSale.mockResolvedValueOnce({ ok: false, error: 'No encontré el ICCID en tu organización.' })
    const out = parse(await call({ ...baseInput, confirm: true }))
    expect(out.ok).toBe(false)
    expect(out.error).toBe('No encontré el ICCID en tu organización.')
    expect(mockAudit).not.toHaveBeenCalled()
  })
})

describe('record_serialized_sale — org-level permission gate', () => {
  it('missing manual-sales:create anywhere in the active org → ScopeError, never reaches the service', async () => {
    mockHasPermission.mockReturnValue(false)
    await expect(call({ ...baseInput, confirm: true })).rejects.toThrow(/manual-sales:create/)
    expect(mockCreateOneManualSale).not.toHaveBeenCalled()
  })

  it('staff has the permission in a DIFFERENT org (not the active one) → still denied', async () => {
    // perVenueAccess entry belongs to a different org than scope.activeOrg
    const scope = buildScope([['v-other-org', access('org-2')]])
    handlers.clear()
    mockHasPermission.mockReturnValue(true) // permission itself would pass IF this venue counted
    registerManualSaleTools({ tool: (...a: unknown[]) => handlers.set(a[0] as string, a[a.length - 1] as never) } as never, scope)
    await expect(call({ ...baseInput, confirm: true })).rejects.toThrow()
    expect(mockCreateOneManualSale).not.toHaveBeenCalled()
  })
})

describe('record_serialized_sale — venta rechazada', () => {
  it('el preview dice en voz alta que es RECHAZADA, con el motivo, y no escribe nada', async () => {
    const out = parse(await call({ ...baseInput, saleStatus: 'Rechazada', rejectionNote: 'no se pudo vincular' }))

    // El LLM interpreta pedidos difusos: si el preview no gritara "RECHAZADA",
    // el operador confirmaría una venta perdida creyendo que registra una buena.
    expect(out.requiresConfirmation).toBe(true)
    expect(out.message).toMatch(/RECHAZADA/)
    expect(out.message).toContain('no se pudo vincular')
    expect(out.change.saleStatus).toMatch(/RECHAZADA/)
    expect(mockCreateOneManualSale).not.toHaveBeenCalled()
  })

  it('con confirm:true pasa el estatus y el motivo al servicio, y lo audita', async () => {
    mockCreateOneManualSale.mockResolvedValueOnce({
      ok: true,
      orderId: 'ord-2',
      verificationId: 'ver-2',
      venueId: 'v1',
      saleStatus: 'REJECTED',
    })

    const out = parse(await call({ ...baseInput, saleStatus: 'Rechazada', rejectionNote: 'el cliente ya se lo llevó', confirm: true }))

    const [, , row] = mockCreateOneManualSale.mock.calls[0]
    expect(row).toMatchObject({ saleStatus: 'Rechazada', rejectionNote: 'el cliente ya se lo llevó' })
    expect(out.saleStatus).toBe('REJECTED')
    expect(mockAudit.mock.calls[0][1].data).toMatchObject({ saleStatus: 'REJECTED' })
  })

  // REGRESIÓN: sin la columna, el tool sigue registrando una venta normal.
  it('sin saleStatus el preview y el mensaje siguen siendo los de una venta normal', async () => {
    const preview = parse(await call(baseInput))
    expect(preview.message).not.toMatch(/RECHAZADA/)

    mockCreateOneManualSale.mockResolvedValueOnce({
      ok: true,
      orderId: 'ord-3',
      verificationId: 'ver-3',
      venueId: 'v1',
      saleStatus: 'COMPLETED',
    })
    const out = parse(await call({ ...baseInput, confirm: true }))
    expect(out.message).toMatch(/Venta registrada/)
  })
})

describe('record_serialized_sale — número de vinculación', () => {
  const numbered = { ...baseInput, saleType: 'Portabilidad', linkingNumber: '55 1234-5678', portedNumber: '5599998888' }

  it('la vista previa muestra los dos números como quedan y no escribe nada', async () => {
    mockLinkingFlag.mockResolvedValueOnce(true)
    const out = parse(await call(numbered))
    expect(out.requiresConfirmation).toBe(true)
    expect(out.change).toMatchObject({ linkingNumber: '5512345678', portedNumber: '5599998888' })
    expect(out.message).toContain('Número de vinculación: 5512345678. Número portado: 5599998888.')
    expect(mockCreateOneManualSale).not.toHaveBeenCalled()
    expect(mockAudit).not.toHaveBeenCalled()
  })

  it('🔴 con el interruptor apagado no se guardan, y lo dice (hz:39ee10e9:D9)', async () => {
    const out = parse(await call(numbered))
    // Las llaves de siempre siguen trayendo lo que se pidió; que no se guarda va aparte (Codex del código r1 #9).
    expect(out.change).toMatchObject({ linkingNumber: '55 1234-5678', portedNumber: '5599998888', numbersSaved: false })
    expect(out.message).toContain('El número de vinculación 55 1234-5678 y el número portado 5599998888 no se guardan en la venta')
    expect(mockCreateOneManualSale).not.toHaveBeenCalled()
    expect(mockAudit).not.toHaveBeenCalled()
  })

  it('con confirm:true pasa los dos números en la fila (con el interruptor prendido) y los audita', async () => {
    mockLinkingFlag.mockResolvedValueOnce(true)
    mockCreateOneManualSale.mockResolvedValueOnce({ ok: true, orderId: 'ord-4', verificationId: 'ver-4', venueId: 'v1' })
    const out = parse(await call({ ...numbered, confirm: true }))
    const [, , row, opts] = mockCreateOneManualSale.mock.calls[0]
    expect(row).toMatchObject({ linkingNumber: '55 1234-5678', portedNumber: '5599998888', saleType: 'Portabilidad' })
    expect(opts).toEqual({ requireLinkingNumber: true, visto: { ficha: 'sim1', tienda: 'v1', vendedor: 'juan' } })
    expect(out.ok).toBe(true)
    expect(mockAudit.mock.calls[0][1].data).toMatchObject({ linkingNumber: '55 1234-5678', portedNumber: '5599998888' })
  })

  it('la descripción dice cuándo los números son obligatorios', () => {
    const descs: string[] = []
    registerManualSaleTools({ tool: (...a: unknown[]) => descs.push(a[1] as string) } as never, buildScope([['v1', access('org-1')]]))
    expect(descs[0]).toMatch(/número de vinculación/i)
    expect(descs[0]).toMatch(/portedNumber/)
  })
})

describe('record_serialized_sale — el importe que se enseña es el que se guarda (hz:39ee10e9:D4, Codex r12 #1)', () => {
  it.each([
    ['No aplica', 250, '0.00'],
    ['Efectivo', 1.2 - 0.9, '0.30'],
    ['Tarjeta', '250', '250.00'],
    ['Efectivo', '199.89999999999998', '199.90'], // 250.10 − 50.20, mandado como texto (r13 B2)
    ['Efectivo', 10.075, '10.08'], // la fracción de centavo se enseña ya redondeada, y ésa se guarda (r15)
  ])('%s con %s: enseña y entrega $%s', async (paymentForm, amount, queda) => {
    mockCreateOneManualSale.mockResolvedValue({ ok: true, orderId: 'o1', verificationId: 'ver1', venueId: 'v1', saleStatus: 'Aprobada' })
    const vista = parse(await call({ ...baseInput, paymentForm, amount }))
    expect(vista.change).toMatchObject({ amount: queda, paymentForm })
    expect(vista.message).toContain(`$${queda}`)
    expect(vista.message).toContain(paymentForm)
    await call({ ...baseInput, paymentForm, amount, confirm: true })
    expect(mockCreateOneManualSale.mock.calls.at(-1)![2]).toMatchObject({ amount: queda })
  })

  it.each([-1, 0.075, 'mucho'])('no ofrece confirmar %s', async amount => {
    expect(parse(await call({ ...baseInput, amount }))).toMatchObject({ ok: false, error: expect.stringContaining('no es válido') })
  })
})
