import { registerInventoryTools } from '../../../src/mcp/tools/inventory'
import type { McpScope } from '../../../src/mcp/scope'
import { conectarPorElCatalogo } from '../../__helpers__/mcp-por-el-catalogo'

const mockCancel = jest.fn(async () => ({ id: 'c1', status: 'CANCELLED', cancelledAt: '2026-09-08T01:00:00.000Z', revision: 5 }))
const mockLogAction = jest.fn()
const mockStockCountFindFirst = jest.fn()
const mockStockCountFindMany = jest.fn()
const mockPlanGate = jest.fn(async () => null)
const mockRequirePermission = jest.fn()

jest.mock('@/services/mobile/inventory.mobile.service', () => ({ cancelStockCount: (...a: unknown[]) => mockCancel(...(a as [])) }))
jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: (...a: unknown[]) => mockLogAction(...(a as [])) }))
jest.mock('@/mcp/planGate', () => ({ planGateMessage: (...a: unknown[]) => mockPlanGate(...(a as [])) }))
jest.mock('@/mcp/guard', () => ({
  createGuard: () => ({
    tienePermiso: () => true,
    venueFilter: (v: string) => ({ venueId: { in: [v] } }),
    requirePermission: mockRequirePermission,
  }),
}))
jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    stockCount: {
      findFirst: (...a: unknown[]) => mockStockCountFindFirst(...(a as [])),
      findMany: (...a: unknown[]) => mockStockCountFindMany(...(a as [])),
    },
    product: { findMany: jest.fn() },
    inventory: { findMany: jest.fn() },
    rawMaterial: { findMany: jest.fn(), findFirst: jest.fn() },
  },
}))

const handlers = new Map<string, (a: Record<string, unknown>, e: unknown) => Promise<{ content: Array<{ text: string }> }>>()
const scope = { staffId: 'staff-1', activeOrg: 'o1', allowedVenueIds: ['v1'], perVenueAccess: new Map() } as McpScope
const call = (args: Record<string, unknown>) => handlers.get('cancel_stock_count')!(args, {})
const callList = (args: Record<string, unknown>) => handlers.get('stock_counts')!(args, {})
const parse = (r: { content: Array<{ text: string }> }) => JSON.parse(r.content[0].text)

beforeAll(() => {
  registerInventoryTools({ tool: (...a: unknown[]) => handlers.set(a[0] as string, a[a.length - 1] as never) } as never, scope)
})
beforeEach(() => jest.clearAllMocks())

describe('cancel_stock_count', () => {
  it('está registrada', () => {
    expect(handlers.has('cancel_stock_count')).toBe(true)
  })

  it('sin confirm → vista previa con el conteo y NO cancela', async () => {
    mockStockCountFindFirst.mockResolvedValueOnce({
      id: 'c1',
      revision: 4,
      status: 'IN_PROGRESS',
      type: 'FULL',
      createdAt: new Date('2026-09-07T22:51:23.142Z'),
      _count: { items: 137 },
    })
    const out = parse(await call({ venueId: 'v1', countId: 'c1' }))
    // El filtro del alcance llega a la consulta: sin el spread, un conteo ajeno se leería igual.
    expect(mockStockCountFindFirst.mock.calls[0][0].where).toMatchObject({ venueId: { in: ['v1'] }, id: 'c1' })
    expect(out.requiresConfirmation).toBe(true)
    expect(out.expectedRevision).toBe(4)
    expect(out.change).toMatchObject({ label: 'Estado', from: 'IN_PROGRESS', to: 'CANCELLED' })
    expect(mockCancel).not.toHaveBeenCalled()
  })

  it('confirm:true → cancela con el staff conectado y audita', async () => {
    mockStockCountFindFirst.mockResolvedValueOnce({
      id: 'c1',
      revision: 4,
      status: 'IN_PROGRESS',
      type: 'FULL',
      createdAt: new Date(),
      _count: { items: 137 },
    })
    const out = parse(await call({ venueId: 'v1', countId: 'c1', expectedRevision: 4, confirm: true }))
    // Los dos candados de esta escritura, comprobados y no supuestos: permiso de ESCRITURA...
    expect(mockRequirePermission).toHaveBeenCalledWith('inventory:update', 'v1')
    // ...y el alcance del venue dentro del where.
    expect(mockStockCountFindFirst.mock.calls[0][0].where).toMatchObject({ venueId: { in: ['v1'] }, id: 'c1' })
    expect(mockCancel).toHaveBeenCalledWith('c1', 'v1', 'staff-1', 4)
    expect(out.ok).toBe(true)
    expect(mockLogAction.mock.calls[0][0]).toMatchObject({
      action: 'STOCK_COUNT_CANCELLED_MCP',
      entity: 'StockCount',
      entityId: 'c1',
      venueId: 'v1',
      staffId: 'staff-1',
      data: { source: 'customer-mcp' },
    })
  })

  it('confirm:true sin repetir expectedRevision no ejecuta la cancelación', async () => {
    mockStockCountFindFirst.mockResolvedValueOnce({
      id: 'c1',
      revision: 4,
      status: 'IN_PROGRESS',
      type: 'FULL',
      createdAt: new Date(),
      _count: { items: 137 },
    })

    const out = parse(await call({ venueId: 'v1', countId: 'c1', confirm: true }))
    expect(out.ok).toBe(false)
    expect(out.requiresConfirmation).toBe(true)
    expect(out.expectedRevision).toBe(4)
    expect(mockCancel).not.toHaveBeenCalled()
  })

  it('un conteo fuera del alcance no se toca', async () => {
    mockStockCountFindFirst.mockResolvedValueOnce(null)
    const out = parse(await call({ venueId: 'v1', countId: 'ajeno', confirm: true }))
    expect(out.ok).toBe(false)
    expect(mockCancel).not.toHaveBeenCalled()
  })

  it('un conteo que no está en progreso lo dice sin llamar al servicio', async () => {
    mockStockCountFindFirst.mockResolvedValueOnce({
      id: 'c1',
      status: 'COMPLETED',
      type: 'FULL',
      createdAt: new Date(),
      _count: { items: 3 },
    })
    const out = parse(await call({ venueId: 'v1', countId: 'c1', confirm: true }))
    expect(out.ok).toBe(false)
    expect(out.error).toMatch(/completado/i)
    expect(mockCancel).not.toHaveBeenCalled()
  })
})

describe('stock_counts revision contract', () => {
  it('exposes the revision used by a later guarded mutation', async () => {
    mockStockCountFindMany.mockResolvedValueOnce([
      {
        id: 'c1',
        revision: 4,
        type: 'FULL',
        status: 'IN_PROGRESS',
        note: null,
        createdAt: new Date('2026-09-07T22:51:23.142Z'),
        completedAt: null,
        cancelledAt: null,
        createdByUser: null,
        items: [],
      },
    ])

    const out = parse(await callList({ venueId: 'v1' }))
    expect(out.counts[0]).toMatchObject({ id: 'c1', revision: 4 })
  })

  it('L5: una línea que el conteo NO aplicó por Shopify sale con su retención (UTC) y el conteo dice cuántas', async () => {
    const linea = (o: Record<string, unknown>) => ({
      rawMaterialId: null,
      expected: '20.000',
      counted: '18.000',
      countedAt: new Date('2026-10-08T14:00:00.000Z'),
      shopifyHeldAt: null,
      shopifyHeldReason: null,
      product: { name: 'Gorra', sku: '10025' },
      rawMaterial: null,
      ...o,
    })
    mockStockCountFindMany.mockResolvedValueOnce([
      {
        id: 'c1',
        revision: 6,
        type: 'FULL',
        status: 'COMPLETED',
        note: null,
        createdAt: new Date('2026-10-08T13:00:00.000Z'),
        completedAt: new Date('2026-10-08T15:00:00.000Z'),
        cancelledAt: null,
        createdByUser: null,
        items: [linea({}), linea({ shopifyHeldAt: new Date('2026-10-08T15:00:00.000Z'), shopifyHeldReason: 'DUDA_POR_REVISAR' })],
      },
    ])

    const [c] = parse(await callList({ venueId: 'v1' })).counts
    expect(c.noAplicadas).toBe(1)
    expect(c.items[0].shopifyHeld).toBeNull()
    expect(c.items[1].shopifyHeld).toEqual({ at: '2026-10-08T15:00:00.000Z', motivo: 'DUDA_POR_REVISAR' })
    // Regresión: los campos de siempre siguen ahí, iguales.
    expect(c.items[1]).toMatchObject({ kind: 'PRODUCT', name: 'Gorra', sku: '10025', expected: 20, counted: 18, variance: -2 })
    expect(c.summary.countedCount).toBe(2)
  })
})

/**
 * C2 · ola final OF-1 (decisión del founder «A», 9-oct): por el CATÁLOGO real, como corre en producción. Antes el catálogo firmaba
 * `{venueId, countId}` sin la revisión que la vista previa sí devolvía: el paso 2 con lo firmado volvía a pedir confirmación (bucle) y el
 * paso 2 como lo dice la herramienta perdía el token. La sonda de `review-final.md` lo midió: 0 cancelaciones.
 */
describe('cancel_stock_count — por el catálogo (token de confirmación)', () => {
  let c: Awaited<ReturnType<typeof conectarPorElCatalogo>>
  const enProgreso = {
    id: 'c1',
    revision: 4,
    status: 'IN_PROGRESS',
    type: 'FULL',
    createdAt: new Date('2026-09-07T22:51:23.142Z'),
    _count: { items: 137 },
  }
  beforeEach(async () => {
    mockStockCountFindFirst.mockResolvedValue(enProgreso)
    c = await conectarPorElCatalogo(server => registerInventoryTools(server as never, scope), scope)
  })
  afterEach(async () => {
    await c.close()
    mockStockCountFindFirst.mockReset()
  })

  it('🔴 paso 1 y paso 2 con los confirmationArguments del catálogo ⇒ cancela UNA vez, con la revisión que se VIO', async () => {
    const vista = await c.call('cancel_stock_count', { venueId: 'v1', countId: 'c1' })
    expect(vista.requiresConfirmation).toBe(true)
    expect(vista.confirmationArguments).toEqual({ venueId: 'v1', countId: 'c1', expectedRevision: 4 })
    const out = await c.call('cancel_stock_count', {
      ...vista.confirmationArguments,
      confirm: true,
      confirmationToken: vista.confirmationToken,
    })
    expect(out).toMatchObject({ ok: true })
    expect(mockCancel).toHaveBeenCalledTimes(1)
    expect(mockCancel).toHaveBeenCalledWith('c1', 'v1', 'staff-1', 4)
  })

  it('🔴 paso 2 como lo dice el mensaje de la herramienta (expectedRevision de la vista) ⇒ también cancela una vez', async () => {
    const vista = await c.call('cancel_stock_count', { venueId: 'v1', countId: 'c1' })
    const out = await c.call('cancel_stock_count', {
      venueId: 'v1',
      countId: 'c1',
      expectedRevision: vista.expectedRevision,
      confirm: true,
      confirmationToken: vista.confirmationToken,
    })
    expect(out).toMatchObject({ ok: true })
    expect(mockCancel).toHaveBeenCalledTimes(1)
  })

  it('control — con una expectedRevision distinta a la que se vio, el token no vale y no cancela', async () => {
    const vista = await c.call('cancel_stock_count', { venueId: 'v1', countId: 'c1' })
    const out = await c.call('cancel_stock_count', {
      ...vista.confirmationArguments,
      expectedRevision: 5,
      confirm: true,
      confirmationToken: vista.confirmationToken,
    })
    expect(out).toMatchObject({ needsInput: true, field: 'confirmationToken' })
    expect(mockCancel).not.toHaveBeenCalled()
  })

  it('control — sin token no cancela', async () => {
    const vista = await c.call('cancel_stock_count', { venueId: 'v1', countId: 'c1' })
    const out = await c.call('cancel_stock_count', { ...vista.confirmationArguments, confirm: true })
    expect(out).toMatchObject({ needsInput: true, field: 'confirmationToken' })
    expect(mockCancel).not.toHaveBeenCalled()
  })

  it('control — el catálogo sólo ata `expectedRevision` donde la vista previa la devuelve arriba: hoy, estas tres', () => {
    // Las demás herramientas con `expectedRevision` en su esquema (save/publish/set_hybrid_campaign_status, set_feature_list_price,
    // set_promotion_group_status, configure_receipt_layout) la RECIBEN del agente y su vista previa no la devuelve en el primer nivel
    // (`receiptLayout` usa `revisionActual`), así que la línea del catálogo no les cambia nada. Si una nueva la devuelve, decide aquí.
    // `correct_break` y `remove_added_time_entry` la devuelven a propósito: su paso 2 la exige (confirmar-checada-por-el-catalogo.test.ts).
    const fs = require('fs') as typeof import('fs')
    const path = require('path') as typeof import('path')
    const ts = require('typescript') as typeof import('typescript')
    const directory = path.resolve(__dirname, '../../../src/mcp/tools')
    const conRevisionEnLaVista = new Set<string>()
    for (const file of fs.readdirSync(directory).filter(f => f.endsWith('.ts'))) {
      const ast = ts.createSourceFile(file, fs.readFileSync(path.join(directory, file), 'utf8'), ts.ScriptTarget.Latest, true)
      const visit = (node: import('typescript').Node, tool: string | null) => {
        if (
          ts.isCallExpression(node) &&
          ts.isPropertyAccessExpression(node.expression) &&
          ['tool', 'registerTool'].includes(node.expression.name.text) &&
          node.arguments[0] &&
          ts.isStringLiteral(node.arguments[0])
        )
          tool = node.arguments[0].text
        if (tool && ts.isObjectLiteralExpression(node)) {
          const nombres = node.properties.map(p => (p.name && ts.isIdentifier(p.name) ? p.name.text : null))
          if (nombres.includes('requiresConfirmation') && nombres.includes('expectedRevision')) conRevisionEnLaVista.add(tool)
        }
        ts.forEachChild(node, n => visit(n, tool))
      }
      visit(ast, null)
    }
    expect([...conRevisionEnLaVista]).toEqual(['cancel_stock_count', 'correct_break', 'remove_added_time_entry'])
  })
})
