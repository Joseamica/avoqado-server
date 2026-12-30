import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { z } from 'zod'
import { configureToolCatalog } from '@/mcp/catalog'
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
const mockSale = jest.fn()
const mockCierra = jest.fn()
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
  // Como el servicio: ya con todo escrito, enseña lo que hizo; si ahí se detiene (el ensayo de la vista previa), no se guardó nada.
  dispatchInterVenueTransfer: async (...args: unknown[]) => {
    ;(args[4] as undefined | ((salio: unknown) => void))?.(mockSale())
    return mockDispatch(...(args.slice(0, 4) as []))
  },
  receiveInterVenueTransfer: (...args: unknown[]) => mockReceive(...(args as [])),
  resolveInterVenueTransferVariance: async (...args: unknown[]) => {
    ;(args[4] as undefined | ((cierra: unknown) => void))?.(mockCierra())
    return mockResolve(...(args.slice(0, 4) as []))
  },
}))
const mockRecibos = jest.fn()
jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: { interVenueTransferReceipt: { count: (...args: unknown[]) => mockRecibos(...(args as [])) } },
}))
jest.mock('@/mcp/planGate', () => ({ planGateMessage: (...args: unknown[]) => mockPlanGate(...(args as [])) }))
// Recibir entra al certificado con la tanda de escrituras, que todavía no se publica: aquí ya está puesta.
jest.mock('@/mcp/directory/catalog', () => {
  const real = jest.requireActual('@/mcp/directory/catalog')
  return { ...real, DIRECTORY_TOOLS: real.directoryToolsForTier(real.DIRECTORY_TIERS.length - 1) }
})
jest.mock('@/mcp/audit', () => ({ auditMcpWrite: (...args: unknown[]) => mockAudit(...(args as [])) }))
jest.mock('@/mcp/guard', () => ({
  createGuard: () => ({
    tienePermiso: () => true,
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

const RENGLON = {
  ...{ itemId: 'i1', rawMaterialId: 'r1', nombre: 'Huevo', unit: 'KILOGRAM', motivo: null, area: null, enPresentacion: null },
  ...{ sale: 5, pidieron: 5, habia: 8, quedan: 3, costo: 0 },
}

beforeEach(() => {
  jest.clearAllMocks()
  mockPlanGate.mockResolvedValue(null)
  mockRecibos.mockResolvedValue(0)
  mockGet.mockResolvedValue({
    ...{ id: 't1', number: 'TR-1', version: 7, status: 'IN_TRANSIT', sourceVenueId: 'v1', destinationVenueId: 'v2' },
    ...{ sourceVenue: { name: 'Almacén' }, destinationVenue: { name: 'Tienda' } },
    items: [{ id: 'i1', unit: 'KILOGRAM', destinationRawMaterial: { name: 'Huevo' } }],
  })
  mockSale.mockReturnValue([RENGLON])
  mockCierra.mockReturnValue({
    diferencias: [{ itemId: 'i1', cantidad: 1, reason: 'DAMAGED', costo: 0, pendiente: 0 }],
    status: 'COMPLETED_WITH_VARIANCE',
  })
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

// hz:39ee10e9:D9: antes del «sí» se dice qué sale o qué se cierra, en llano; el costo que falta se dice, no se esconde.
it('dice qué sale, de dónde a dónde y cuánto queda; un costo de $0.00 se dice tal cual', async () => {
  const args = { venueId: 'v1', transferId: 't1', idempotencyKey: 'c5d2d49a-a693-4b10-97f3-c4ebcb40cd9d', items: [] }
  expect(parse(await call('dispatch_inter_venue_transfer', args)).message).toBe(
    'Se despacha el traslado TR-1 de «Almacén» a «Tienda». Salen 5 kg de «Huevo»: hoy hay 8 y quedarían 3. Lo que sale cuesta $0.00. Queda en camino hasta que lo reciban, y ya no se puede cancelar.',
  )
})

it.each([
  ['DAMAGED', 'porque llegó con daños y cuesta $0.00'],
  ['LOST_IN_TRANSIT', 'porque se perdió en el camino y cuesta $0.00'],
  ['QUANTITY_ERROR', 'por un error de cantidad y cuesta $0.00'],
  ['OTHER', 'por otro motivo y cuesta $0.00'],
  ['NOT_DISPATCHED', 'porque no se despachó'],
])('una diferencia %s se dice en llano', async (reason, porque) => {
  mockCierra.mockReturnValue({ diferencias: [{ itemId: 'i1', cantidad: 1, reason, costo: 0, pendiente: 1 }], status: 'PARTIALLY_RECEIVED' })
  const args = { venueId: 'v2', transferId: 't1', idempotencyKey: 'd3427483-3526-4142-bb68-97fc03b3a8da' }
  expect(
    parse(await call('resolve_inter_venue_transfer_variance', { ...args, items: [{ itemId: 'i1', quantity: 1, reason }] })).message,
  ).toBe(
    `Traslado TR-1 de «Almacén» a «Tienda». Se cierra la diferencia de 1 kg de «Huevo» ${porque}; quedaría 1 kg por recibir o cerrar. No cambian las existencias de ninguna sucursal. El traslado sigue abierto.`,
  )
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
      presentationPrice: null,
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
    expect(parse(await call(tool, entrada.data!)).change.items).toMatchObject(items)
    await call(tool, { ...entrada.data!, confirm: true })
    expect(write.mock.calls[0][2].items).toEqual(items)
  })

  // Codex r2 #11: entre la vista previa y el «sí» otra persona pudo registrar la misma caja en el panel.
  it('recibir: la vista previa dice qué insumo y cuánto falta, y se confirma sobre la versión que se vio', async () => {
    const insumo = { name: 'Huevo · caja · Pastelería' }
    mockGet.mockResolvedValue({
      id: 't1',
      version: 7,
      status: 'IN_TRANSIT',
      items: [
        {
          id: 'i1',
          unit: 'KILOGRAM',
          presentationName: 'caja',
          presentationFactor: '21.9605',
          presentationQuantityPending: '3',
          destinationRawMaterial: insumo,
        },
      ],
    })
    const args = { venueId: 'v2', transferId: 't1', idempotencyKey: llave, items: [{ itemId: 'i1', presentationQuantity: 1 }] }
    const previo = parse(await call('receive_inter_venue_transfer', args))
    expect(previo).toMatchObject({
      expectedVersion: 7,
      // Lo que no va a quedar a la venta se dice antes del «sí» (hz:nube0000:na8087e3).
      message: expect.stringMatching(/caducó antes de hoy.*cubre primero lo vendido sin existencia.*lote retenido o ya dado de baja/),
      change: {
        items: [
          { itemId: 'i1', presentationQuantity: 1, insumo: insumo.name, faltaPorRecibir: '3 caja', equivale: '1 caja = 21.9605 KILOGRAM' },
        ],
      },
    })
    const confirmar = { ...args, expectedVersion: 7, confirmarRepetida: true, confirm: true }
    expect(entra('receive_inter_venue_transfer', confirmar).data).toEqual(confirmar)
    await call('receive_inter_venue_transfer', confirmar)
    expect(mockReceive.mock.calls[0][2]).toMatchObject({ expectedVersion: 7, confirmarRepetida: true })
  })

  // Codex r3 C: con 10 kg que salieron, 5 que llegaron y 2 cerrados como perdidos, faltan 3 y no 5.
  it('recibir: lo que falta es el saldo del SERVIDOR, ya sin la diferencia cerrada', async () => {
    const item = { id: 'i1', unit: 'KILOGRAM', quantityDispatched: '10', quantityReceived: '5', quantityPending: '3' }
    mockGet.mockResolvedValue({
      id: 't1',
      version: 7,
      status: 'IN_TRANSIT',
      items: [{ ...item, destinationRawMaterial: { name: 'Huevo' } }],
    })
    const args = { venueId: 'v2', transferId: 't1', idempotencyKey: llave, items: [{ itemId: 'i1', quantity: 3 }] }
    expect(parse(await call('receive_inter_venue_transfer', args)).change.items[0].faltaPorRecibir).toBe('3 KILOGRAM')
  })

  // Codex r3 A: el certificado descarta `expectedVersion` al confirmar; si la firma lo llevaba, pedía la vista previa para siempre.
  it.each(['manual', 'directory'] as const)('recibir en el MCP %s: la confirmación de la vista previa sí recibe', async perfil => {
    const item = { id: 'i1', unit: 'KILOGRAM', quantityPending: '3', destinationRawMaterial: { name: 'Huevo' } }
    mockGet.mockResolvedValue({ id: 't1', version: 7, status: 'IN_TRANSIT', items: [item] })
    const server = new McpServer({ name: 'traslados-test', version: '1' })
    const client = new Client({ name: 'test', version: '1' })
    const [a, b] = InMemoryTransport.createLinkedPair()
    const conPermiso = { ...scope, scopes: ['mcp:read', 'mcp:write'] } as McpScope
    configureToolCatalog(server, conPermiso, perfil)
    registerInterVenueTransferTools(server, conPermiso)
    await Promise.all([server.connect(a), client.connect(b)])
    const recibir = async (args: Record<string, unknown>) =>
      ((await client.callTool({ name: 'receive_inter_venue_transfer', arguments: args })).structuredContent as any).data
    try {
      const items = [{ itemId: 'i1', quantity: 3 }]
      const previo = await recibir({ venueId: 'v2', transferId: 't1', idempotencyKey: llave, items })
      expect(previo.requiresConfirmation).toBe(true)
      if (perfil === 'directory') expect(previo.change.items).toEqual(items)
      const hecho = await recibir({ ...previo.confirmationArguments, confirm: true, confirmationToken: previo.confirmationToken })
      expect(hecho).toMatchObject({ ok: true, transfer: { id: 't1' } })
      expect(mockReceive.mock.calls[0][2].expectedVersion).toBe(perfil === 'manual' ? 7 : undefined)
    } finally {
      await client.close()
      await server.close()
    }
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
