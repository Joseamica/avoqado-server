import { z } from 'zod'
import { registerInterVenueTransferTools } from '@/mcp/tools/interVenueTransfers'
import type { McpScope } from '@/mcp/scope'

const mockList = jest.fn()
const mockGet = jest.fn()
const mockSurtido = jest.fn()
const mockCreate = jest.fn()
const mockApprove = jest.fn()
const mockReject = jest.fn()
const mockCancel = jest.fn()
const mockDispatch = jest.fn()
const mockReceive = jest.fn()
const mockResolve = jest.fn()
const mockPlanGate = jest.fn()
const mockAudit = jest.fn()

jest.mock('@/services/dashboard/interVenueTransfer.service', () => ({
  listInterVenueTransfers: (...args: unknown[]) => mockList(...(args as [])),
  getInterVenueTransfer: (...args: unknown[]) => mockGet(...(args as [])),
  getSuppliedByArea: (...args: unknown[]) => mockSurtido(...(args as [])),
  createInterVenueTransfer: (...args: unknown[]) => mockCreate(...(args as [])),
  approveInterVenueTransfer: (...args: unknown[]) => mockApprove(...(args as [])),
  rejectInterVenueTransfer: (...args: unknown[]) => mockReject(...(args as [])),
  cancelInterVenueTransfer: (...args: unknown[]) => mockCancel(...(args as [])),
  dispatchInterVenueTransfer: (...args: unknown[]) => mockDispatch(...(args as [])),
  receiveInterVenueTransfer: (...args: unknown[]) => mockReceive(...(args as [])),
  resolveInterVenueTransferVariance: (...args: unknown[]) => mockResolve(...(args as [])),
}))
jest.mock('@/mcp/planGate', () => ({ planGateMessage: (...args: unknown[]) => mockPlanGate(...(args as [])) }))
jest.mock('@/mcp/audit', () => ({ auditMcpWrite: (...args: unknown[]) => mockAudit(...(args as [])) }))
jest.mock('@/mcp/guard', () => ({
  createGuard: () => ({
    venueFilter: (venueId?: string) => {
      if (venueId !== 'v1' && venueId !== 'v2') throw new Error('out of scope')
      return { venueId: { in: [venueId] } }
    },
    requirePermission: jest.fn(),
  }),
}))

const handlers = new Map<string, (args: any, extra: unknown) => Promise<{ content: Array<{ text: string }> }>>()
const entradas = new Map<string, z.ZodRawShape>()
const scope = { staffId: 's1', activeOrg: 'o1', allowedVenueIds: ['v1', 'v2'], perVenueAccess: new Map() } as McpScope
const call = (name: string, args: Record<string, unknown>) => handlers.get(name)!(args, {})
const parse = (result: { content: Array<{ text: string }> }) => JSON.parse(result.content[0].text)

beforeAll(() => {
  registerInterVenueTransferTools(
    {
      tool: (...args: unknown[]) => {
        handlers.set(args[0] as string, args[args.length - 1] as never)
        entradas.set(args[0] as string, args[2] as z.ZodRawShape)
      },
    } as never,
    scope,
  )
})

beforeEach(() => {
  jest.clearAllMocks()
  mockPlanGate.mockResolvedValue(null)
  mockGet.mockResolvedValue({ id: 't1', number: 'TR-1', sourceVenueId: 'v1', destinationVenueId: 'v2', items: [] })
  mockDispatch.mockResolvedValue({ id: 't1', status: 'IN_TRANSIT' })
  mockReceive.mockResolvedValue({ id: 't1', status: 'PARTIALLY_RECEIVED' })
  mockResolve.mockResolvedValue({ id: 't1', status: 'COMPLETED_WITH_VARIANCE' })
})

it('registra el conjunto completo de herramientas del spec', () => {
  expect([...handlers.keys()]).toEqual(
    expect.arrayContaining([
      'list_inter_venue_transfers',
      'inter_venue_transfer_detail',
      'create_inter_venue_transfer',
      'approve_inter_venue_transfer',
      'reject_inter_venue_transfer',
      'cancel_inter_venue_transfer',
      'dispatch_inter_venue_transfer',
      'receive_inter_venue_transfer',
      'resolve_inter_venue_transfer_variance',
    ]),
  )
})

it.each([
  [
    'dispatch_inter_venue_transfer',
    mockDispatch,
    { venueId: 'v1', transferId: 't1', idempotencyKey: 'c5d2d49a-a693-4b10-97f3-c4ebcb40cd9d', items: [] },
  ],
  [
    'receive_inter_venue_transfer',
    mockReceive,
    { venueId: 'v2', transferId: 't1', idempotencyKey: '7e1ddf64-bb56-4e05-bcba-c78fa89c06db', items: [] },
  ],
  [
    'resolve_inter_venue_transfer_variance',
    mockResolve,
    {
      venueId: 'v2',
      transferId: 't1',
      idempotencyKey: 'd3427483-3526-4142-bb68-97fc03b3a8da',
      items: [{ itemId: 'i1', quantity: 1, reason: 'DAMAGED' }],
    },
  ],
] as const)('%s exige confirmación antes de escribir', async (tool, write, args) => {
  const preview = parse(await call(tool, args))
  expect(preview.requiresConfirmation).toBe(true)
  expect(write).not.toHaveBeenCalled()

  await call(tool, { ...args, confirm: true })
  expect(write).toHaveBeenCalled()
  expect(mockAudit).toHaveBeenCalled()
})

// CEDIS fase 2 (hz:5e629f81:D4): lo que no esté en la entrada se pierde antes de llegar al servicio.
describe('surtir en presentación', () => {
  const entra = (tool: string, args: unknown) => z.object(entradas.get(tool)!).safeParse(args)
  const llave = 'c5d2d49a-a693-4b10-97f3-c4ebcb40cd9d'

  it('crea «3 cajas para Pastelería» con todo lo que se pidió', async () => {
    mockCreate.mockResolvedValue({ id: 't1' })
    const item = {
      sourceRawMaterialId: 'a',
      destinationRawMaterialId: 'b',
      presentationName: 'caja',
      presentationQuantity: 3,
      presentationFactor: 21.96,
      destinationArea: 'Pastelería',
    }
    const entrada = entra('create_inter_venue_transfer', {
      venueId: 'v1',
      mode: 'PUSH',
      sourceVenueId: 'v1',
      destinationVenueId: 'v2',
      items: [item],
    })
    expect(entrada.success).toBe(true)
    await call('create_inter_venue_transfer', entrada.data!)
    expect(mockCreate.mock.calls[0][1].items).toEqual([item])
  })

  it.each([
    ['dispatch_inter_venue_transfer', 'v1', mockDispatch],
    ['receive_inter_venue_transfer', 'v2', mockReceive],
  ] as const)('%s enseña y manda las cajas, y sigue aceptando la unidad base', async (tool, venueId, write) => {
    const items = [
      { itemId: 'i1', presentationQuantity: 2 },
      { itemId: 'i2', quantity: 1.5 },
    ]
    const entrada = entra(tool, { venueId, transferId: 't1', idempotencyKey: llave, items })
    expect(entrada.data?.items).toEqual(items)
    expect(parse(await call(tool, entrada.data!)).change.items).toEqual(items)
    await call(tool, { ...entrada.data!, confirm: true })
    expect(write.mock.calls[0][2].items).toEqual(items)
  })

  it('media milésima de caja no pasa', () => {
    const args = { venueId: 'v1', transferId: 't1', idempotencyKey: llave, items: [{ itemId: 'i1', presentationQuantity: 0.0005 }] }
    expect(entra('dispatch_inter_venue_transfer', args).success).toBe(false)
  })

  it('lo surtido por área: pasa los días tal cual, rechaza una fecha mal escrita y respeta el plan', async () => {
    mockSurtido.mockResolvedValue({ totalAmount: '3687.50', missingPrice: false, areas: [] })
    const r = parse(await call('supplied_by_area', { venueId: 'v1', from: '2026-12-01', to: '2026-12-15' }))
    expect(mockSurtido).toHaveBeenCalledWith('v1', { from: '2026-12-01', to: '2026-12-15' })
    expect(r).toMatchObject({ ok: true, totalAmount: '3687.50' })
    expect(z.object(entradas.get('supplied_by_area')!).safeParse({ venueId: 'v1', from: '1/12/2026' }).success).toBe(false)

    mockPlanGate.mockResolvedValue('Pide el plan')
    expect(parse(await call('supplied_by_area', { venueId: 'v1' }))).toMatchObject({ ok: false, planRequired: true })
    expect(mockSurtido).toHaveBeenCalledTimes(1)
    await expect(call('supplied_by_area', { venueId: 'ajena' })).rejects.toThrow('out of scope')
  })
})
