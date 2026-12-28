/**
 * `set_supplier_price` (hz:b3f543f2:D2): lo mismo que el renglón de precio del editor de insumos del panel. Escritura en dos pasos:
 * enseña el precio actual → el nuevo, y sólo cambia la tarifa que se vio (el SERVIDOR lo garantiza con `replacesPricingId`).
 */
import { Prisma } from '@prisma/client'
import { prismaMock } from '../../__helpers__/setup'
import { registerProcurementTools } from '../../../src/mcp/tools/procurement'
import { TOOL_EFFECTS } from '../../../src/mcp/catalog'
import { DIRECTORY_TOOLS } from '../../../src/mcp/directory/catalog'
import type { McpScope } from '../../../src/mcp/scope'

const mockCreate = jest.fn()
const mockPermission = jest.fn()
jest.mock('@/services/dashboard/supplier.service', () => ({
  ...jest.requireActual('@/services/dashboard/supplier.service'),
  createSupplierPricing: (...a: unknown[]) => mockCreate(...a),
  tarifaVigente: () => ({ active: true }),
}))
jest.mock('@/mcp/planGate', () => ({ planGateMessage: async () => null }))
jest.mock('@/mcp/audit', () => ({ auditMcpWrite: jest.fn(), mcpProvenance: async () => ({ source: 'customer-mcp' }) }))
jest.mock('@/mcp/guard', () => ({
  createGuard: () => ({
    venueFilter: (v?: string) => {
      if (v !== 'v1') throw new Error('ScopeError: venue out of scope')
      return { venueId: { in: ['v1'] } }
    },
    requirePermission: (...a: unknown[]) => mockPermission(...a),
  }),
}))

const handlers = new Map<string, (a: Record<string, unknown>) => Promise<{ content: Array<{ text: string }> }>>()
registerProcurementTools(
  { tool: (...a: any[]) => handlers.set(a[0], a.at(-1)) } as never,
  { staffId: 's1', activeOrg: 'o1', allowedVenueIds: ['v1'], perVenueAccess: new Map() } as unknown as McpScope,
)
const call = async (args: Record<string, unknown>) =>
  JSON.parse(
    (await handlers.get('set_supplier_price')!({ venueId: 'v1', supplierId: 'sup1', rawMaterialId: 'rm1', pricePerUnit: 28, ...args }))
      .content[0].text,
  )

// El simulador compartido de la base no trae las tarifas de proveedor: se le agrega aquí.
const tarifas = { findFirst: jest.fn() }
;(prismaMock as unknown as { supplierPricing: typeof tarifas }).supplierPricing = tarifas

const tarifa = ({ pricePerUnit = 28, minimumQuantity = 1, bulkDiscount = null, ...o }: Record<string, any> = {}) => ({
  ...{ id: 'tB2', unit: 'KILOGRAM', effectiveTo: null, ...o },
  pricePerUnit: new Prisma.Decimal(pricePerUnit),
  minimumQuantity: new Prisma.Decimal(minimumQuantity),
  bulkDiscount: bulkDiscount === null ? null : new Prisma.Decimal(bulkDiscount),
})
const B = tarifa({ id: 'tB', pricePerUnit: 25.5 })
/** Cuántas veces quedó guardado: el servicio, ya con todo escrito, enseña qué cambia, y el ensayo se detiene ahí. */
const guardo = jest.fn()
const alGuardar = (hizo: { antes: unknown; queda: unknown; siguiente: unknown }) =>
  mockCreate.mockImplementation(async (...a: any[]) => {
    a[3].revisar(hizo)
    guardo(...a)
    return hizo.queda
  })

beforeEach(() => {
  jest.clearAllMocks()
  ;(prismaMock.supplier.findFirst as jest.Mock).mockResolvedValue({ name: 'Proveedor B' })
  ;(prismaMock.rawMaterial.findFirst as jest.Mock).mockResolvedValue({ name: 'Harina', unit: 'KILOGRAM' })
  tarifas.findFirst.mockResolvedValue(B)
  alGuardar({ antes: B, queda: tarifa(), siguiente: null })
})

describe('set_supplier_price', () => {
  it('es escritura del modo libre y no entra al conector certificado', () => {
    expect(TOOL_EFFECTS.set_supplier_price).toBe('write')
    expect(DIRECTORY_TOOLS.has('set_supplier_price')).toBe(false)
  })

  it('sin confirm enseña $25.50 → $28 y no escribe', async () => {
    const out = await call({})
    expect(mockPermission).toHaveBeenCalledWith('inventory:create', 'v1')
    expect(out).toMatchObject({
      requiresConfirmation: true,
      expectedPricingId: 'tB',
      change: { from: { pricePerUnit: 25.5, unit: 'KILOGRAM' }, to: { pricePerUnit: 28, unit: 'KILOGRAM' } },
      message:
        '«Proveedor B» pasa de cobrar $25.50 a $28.00 por kg de «Harina». Vale desde hoy, sin fecha de término. Es el precio que usa el reorden automático; no cambia el costo del insumo.',
    })
    expect(guardo).not.toHaveBeenCalled()
  })

  it('confirmado cambia sólo la tarifa que se vio, a nombre de quien la pidió', async () => {
    const out = await call({ confirm: true, expectedPricingId: 'tB' })
    expect(out).toMatchObject({
      ok: true,
      message: '«Proveedor B» pasó de cobrar $25.50 a $28.00 por kg de «Harina». Vale desde hoy, sin fecha de término.',
    })
    expect(guardo).toHaveBeenCalledTimes(1)
    expect(guardo).toHaveBeenCalledWith(
      'v1',
      'sup1',
      expect.objectContaining({ rawMaterialId: 'rm1', pricePerUnit: 28, unit: 'KILOGRAM', replacesPricingId: 'tB' }),
      { staffId: 's1', source: 'customer-mcp', revisar: expect.any(Function) },
    )
  })

  it('sin precio vigente, lo agrega sólo si nadie le puso uno mientras tanto', async () => {
    tarifas.findFirst.mockResolvedValue(null)
    alGuardar({ antes: null, queda: tarifa(), siguiente: null })
    const preview = await call({})
    expect(preview).toMatchObject({ expectedPricingId: 'sin-precio', change: { from: null } })
    expect(preview.message).toContain('«Proveedor B» cobrará $28.00 por kg de «Harina»: hoy no tiene precio.')
    await call({ confirm: true, expectedPricingId: 'sin-precio' })
    // Codex r1 #8: «no tenía» se comprueba dentro del candado del SERVIDOR (null), no con onlyIfMissing, que corrige una inservible.
    expect(mockCreate.mock.calls[0][2]).toMatchObject({ replacesPricingId: null })
    expect(mockCreate.mock.calls[0][2].onlyIfMissing).toBeUndefined()
  })

  it('dice el descuento que se conserva y hasta cuándo vale, si ya había otro precio programado', async () => {
    const desde = new Date('2027-01-15T18:00:00Z')
    const volumen = { minimumQuantity: 10, bulkDiscount: 0.05 }
    alGuardar({
      antes: tarifa({ id: 'tB', pricePerUnit: 25.5, ...volumen }),
      queda: tarifa({ ...volumen, effectiveTo: desde }),
      siguiente: tarifa({ id: 'tC', pricePerUnit: 30.125, effectiveFrom: desde }),
    })
    expect((await call({})).message).toContain(
      'Conserva su descuento de 5 % desde 10 kg: ahí sale en $26.60. Vale desde hoy hasta el 15 de enero de 2027, cuando empieza el precio de $30.125 por kg que ya estaba programado.',
    )
  })

  it('un mínimo sin descuento también se conserva, y uno en otra unidad se pierde: dice las dos cosas', async () => {
    alGuardar({ antes: B, queda: tarifa({ minimumQuantity: 12 }), siguiente: null })
    expect((await call({})).message).toContain('Conserva su mínimo de 12 kg.')
    alGuardar({
      antes: tarifa({ id: 'tB', pricePerUnit: 25.5, unit: 'PIECE', minimumQuantity: 4, bulkDiscount: 0.1 }),
      queda: tarifa(),
      siguiente: null,
    })
    expect((await call({})).message).toContain(
      '«Proveedor B» pasa de cobrar $25.50 por pieza a $28.00 por kg de «Harina». Ya no tendrá su descuento de 10 % desde 4 piezas, porque era por pieza.',
    )
  })

  it('🔴 si justo al guardar cambia algo de lo que se enseñó (programaron otro precio), no guarda', async () => {
    mockCreate.mockImplementationOnce(async (...a: any[]) => a[3].revisar({ antes: B, queda: tarifa(), siguiente: null }))
    mockCreate.mockImplementationOnce(async (...a: any[]) =>
      a[3].revisar({ antes: B, queda: tarifa({ effectiveTo: new Date('2027-01-15') }), siguiente: tarifa() }),
    )
    expect(await call({ confirm: true, expectedPricingId: 'tB' })).toMatchObject({ ok: false, stale: true })
  })

  it('si ya cobra eso, lo dice y no pide confirmar', async () => {
    const out = await call({ pricePerUnit: 25.5 })
    expect(out).toMatchObject({ ok: true, unchanged: true, message: '«Proveedor B» ya cobra $25.50 por kg de «Harina».' })
    expect(out.requiresConfirmation).toBeUndefined()
  })

  it('si el precio cambió después de la vista previa, pide otra y no escribe', async () => {
    tarifas.findFirst.mockResolvedValue({ id: 'otra', pricePerUnit: 26, unit: 'KILOGRAM' })
    const out = await call({ confirm: true, expectedPricingId: 'tB' })
    expect(out.needsInput).toBe(true)
    expect(mockCreate).not.toHaveBeenCalled()
  })

  it('si otro lo cambia justo al escribir (409 del SERVIDOR), pide otra vista previa en vez de un error', async () => {
    mockCreate.mockRejectedValueOnce(Object.assign(new Error('cambió'), { code: 'SUPPLIER_PRICE_CHANGED', statusCode: 409 }))
    const out = await call({ confirm: true, expectedPricingId: 'tB' })
    expect(out.needsInput).toBe(true)
  })

  it('🔴 Codex r1 #6: repetir la confirmación cuando la primera sí se guardó ($28 ya vigente) contesta éxito sin escribir otra vez', async () => {
    tarifas.findFirst.mockResolvedValue({ id: 'tB2', pricePerUnit: 28, unit: 'KILOGRAM' })
    const out = await call({ confirm: true, expectedPricingId: 'tB' })
    expect(out.ok).toBe(true)
    expect(mockCreate).not.toHaveBeenCalled()
  })

  it('🔴 Codex r2 #6: el reintento de $28.123456789 reconoce los $28.12345679 que guardó la base (8 decimales)', async () => {
    tarifas.findFirst.mockResolvedValue({ id: 'tB2', pricePerUnit: '28.12345679', unit: 'KILOGRAM' })
    const out = await call({ confirm: true, expectedPricingId: 'tB', pricePerUnit: 28.123456789 })
    expect(out.ok).toBe(true)
    expect(mockCreate).not.toHaveBeenCalled()
  })

  it('un insumo de otra sucursal no se encuentra', async () => {
    ;(prismaMock.rawMaterial.findFirst as jest.Mock).mockResolvedValue(null)
    const out = await call({})
    expect(out).toMatchObject({ ok: false, needsInput: true })
  })
})
