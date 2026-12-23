/**
 * D54 (hz:77bc0e80:D54) · `items_on_order`: «¿ya pedí café? ¿qué viene en camino de X?» desde el MCP de clientes.
 * Sólo lee, con el mismo candado que las demás lecturas de compras (sucursal propia, inventory:read, plan).
 */
import { registerProcurementTools } from '../../../src/mcp/tools/procurement'
import type { McpScope } from '../../../src/mcp/scope'
import { z } from 'zod'

const mockInsumos = jest.fn()
const mockProductos = jest.fn()
const mockYaPedido = jest.fn()
const mockPlanGate = jest.fn()
const mockPermiso = jest.fn()

jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    rawMaterial: { findMany: (...a: unknown[]) => mockInsumos(...a) },
    product: { findMany: (...a: unknown[]) => mockProductos(...a) },
  },
}))
jest.mock('@/services/dashboard/purchaseOrderOnOrder.service', () => ({
  pedidoEnOrdenesAbiertas: (...a: unknown[]) => mockYaPedido(...a),
}))
jest.mock('@/services/dashboard/supplier.service', () => ({}))
jest.mock('@/services/dashboard/purchaseOrder.service', () => ({}))
jest.mock('@/services/dashboard/autoReorderDispatch.service', () => ({ resendBlockMessages: {} }))
jest.mock('@/mcp/planGate', () => ({ planGateMessage: (...a: unknown[]) => mockPlanGate(...a) }))
jest.mock('@/mcp/guard', () => ({
  createGuard: () => ({
    venueFilter: (v?: string) => {
      if (v !== 'v1') throw new Error('ScopeError: venue out of scope')
      return { venueId: { in: ['v1'] } }
    },
    requirePermission: (...a: unknown[]) => mockPermiso(...a),
  }),
}))

const handlers = new Map<string, (a: Record<string, unknown>, e: unknown) => Promise<{ content: Array<{ text: string }> }>>()
const descripciones = new Map<string, string>()
const entradas = new Map<string, z.ZodRawShape>()
const scope = { staffId: 's1', activeOrg: 'o1', allowedVenueIds: ['v1'], perVenueAccess: new Map() } as McpScope
const llamar = async (args: Record<string, unknown>) => JSON.parse((await handlers.get('items_on_order')!(args, {})).content[0].text)

beforeAll(() => {
  registerProcurementTools(
    {
      tool: (...a: unknown[]) => {
        handlers.set(a[0] as string, a[a.length - 1] as never)
        descripciones.set(a[0] as string, a[1] as string)
        entradas.set(a[0] as string, a[2] as z.ZodRawShape)
      },
    } as never,
    scope,
  )
})
beforeEach(() => {
  jest.clearAllMocks()
  mockPlanGate.mockResolvedValue(null)
  mockInsumos.mockResolvedValue([])
  mockProductos.mockResolvedValue([])
  mockYaPedido.mockResolvedValue([])
})

describe('items_on_order (lectura)', () => {
  it('🔴 no sale de las sucursales de quien pregunta', async () => {
    await expect(llamar({ venueId: 'ajena', search: 'café' })).rejects.toThrow('out of scope')
    expect(mockInsumos).not.toHaveBeenCalled()
  })

  it('pide inventory:read y respeta el candado del plan antes de leer', async () => {
    mockPlanGate.mockResolvedValueOnce('El control de inventario requiere PREMIUM')
    const out = await llamar({ venueId: 'v1', search: 'café' })
    expect(mockPermiso).toHaveBeenCalledWith('inventory:read', 'v1')
    expect(out.planRequired).toBe(true)
    expect(mockInsumos).not.toHaveBeenCalled()
  })

  it('busca por nombre con tope, sólo en esa sucursal, y junta cada artículo con sus órdenes', async () => {
    mockInsumos.mockResolvedValueOnce([
      { id: 'rm1', name: 'Café en grano', sku: 'CAF-1' },
      { id: 'rm2', name: 'Café molido', sku: 'CAF-2' },
    ])
    mockProductos.mockResolvedValueOnce([{ id: 'p1', name: 'Café embotellado', sku: 'BOT-1' }])
    mockYaPedido.mockResolvedValueOnce([
      {
        rawMaterialId: 'rm1',
        productId: null,
        totalDeOrdenes: 4,
        ordenes: [{ id: 'po1', orderNumber: 'OC-12', status: 'SENT', pendiente: 30, unit: 'KILOGRAM', presentationName: null }],
      },
      {
        rawMaterialId: null,
        productId: 'p1',
        totalDeOrdenes: 1,
        ordenes: [{ id: 'po2', orderNumber: 'OC-13', status: 'DRAFT', pendiente: 2, unit: 'PIECE', presentationName: 'Caja' }],
      },
    ])

    const out = await llamar({ venueId: 'v1', search: 'café' })

    for (const mock of [mockInsumos, mockProductos]) {
      const consulta = mock.mock.calls[0][0]
      expect(consulta.where).toMatchObject({ venueId: 'v1', deletedAt: null })
      // Por nombre o por SKU (Codex r2 #6), y en un orden que no cambia entre llamadas.
      const texto = { contains: 'café', mode: 'insensitive' }
      expect(consulta.where.OR).toEqual([{ name: texto }, { sku: texto }])
      expect(consulta.orderBy).toEqual([{ name: 'asc' }, { id: 'asc' }])
      expect(consulta.take).toBeLessThanOrEqual(25)
    }
    expect(mockYaPedido).toHaveBeenCalledWith('v1', { rawMaterialIds: ['rm1', 'rm2'], productIds: ['p1'] })
    expect(out.yaPedidos).toEqual([
      {
        articulo: 'Café en grano',
        sku: 'CAF-1',
        tipo: 'INSUMO',
        totalDeOrdenes: 4,
        ordenes: [
          {
            purchaseOrderId: 'po1',
            orderNumber: 'OC-12',
            status: 'sent',
            pendiente: 30,
            unidad: 'KILOGRAM',
          },
        ],
      },
      {
        articulo: 'Café embotellado',
        sku: 'BOT-1',
        tipo: 'MERCANCIA_DE_REVENTA',
        totalDeOrdenes: 1,
        ordenes: [
          {
            purchaseOrderId: 'po2',
            orderNumber: 'OC-13',
            status: 'draft',
            pendiente: 2,
            // 🔴 Codex r2 #5: son 2 CAJAS; decir «2» junto a la unidad base se leería como 2 piezas o 2 kg.
            unidad: 'Caja',
          },
        ],
      },
    ])
    expect(out.sinOrdenAbierta).toEqual(['Café molido'])
  })

  it('🔴 la descripción no le dice a la IA que la orden «ya se envió»: el estado es sólo lo que se registró (Codex r2 #4)', () => {
    const descripcion = descripciones.get('items_on_order') ?? ''
    expect(descripcion).not.toMatch(/were already sent|are not sent yet|viene en camino de/i)
    expect(descripcion).toMatch(/NOT proof/)
    expect(descripcion).toMatch(/SKU/)
  })

  it('si ningún artículo se llama así, lo dice y no consulta órdenes', async () => {
    const out = await llamar({ venueId: 'v1', search: 'zzz' })
    expect(out).toMatchObject({ ok: true, yaPedidos: [], sinOrdenAbierta: [] })
    expect(out.nota).toMatch(/No encontré/)
    expect(mockYaPedido).not.toHaveBeenCalled()
  })

  it('avisa cuando la búsqueda trae más artículos de los que revisa', async () => {
    mockInsumos.mockResolvedValueOnce(Array.from({ length: 25 }, (_, k) => ({ id: `rm${k}`, name: `Café ${k}`, sku: `S${k}` })))
    const out = await llamar({ venueId: 'v1', search: 'café' })
    expect(out.nota).toMatch(/más específico/)
  })

  it('🔴 el artículo cuyo SKU es EXACTAMENTE lo buscado siempre se revisa, aunque 25 parecidos vayan antes por nombre (Codex r3 #13)', async () => {
    mockInsumos.mockImplementation(async (consulta: { where: { sku?: unknown } }) =>
      consulta.where.sku
        ? [{ id: 'exacto', name: 'Zumo de café', sku: 'CAF' }]
        : Array.from({ length: 25 }, (_, k) => ({ id: `rm${k}`, name: `Café ${k}`, sku: `CAF-${k}` })),
    )

    const out = await llamar({ venueId: 'v1', search: 'caf' })

    const exacta = mockInsumos.mock.calls.map(c => c[0]).find(c => c.where.sku)
    expect(exacta.where).toMatchObject({ venueId: 'v1', deletedAt: null, sku: { equals: 'caf', mode: 'insensitive' } })
    expect(exacta.take).toBeLessThanOrEqual(25)
    const pedidos = mockYaPedido.mock.calls[0][1].rawMaterialIds
    expect(pedidos[0]).toBe('exacto')
    expect(pedidos).toHaveLength(25)
    expect(new Set(pedidos).size).toBe(25)
    expect(out.sinOrdenAbierta).toContain('Zumo de café')
    expect(out.nota).toMatch(/más específico/)
  })

  it('acepta un SKU de un solo carácter', () => {
    const entrada = z.object(entradas.get('items_on_order')!)
    expect(entrada.safeParse({ venueId: 'v1', search: 'C' }).success).toBe(true)
    expect(entrada.safeParse({ venueId: 'v1', search: ' ' }).success).toBe(false)
  })
})
