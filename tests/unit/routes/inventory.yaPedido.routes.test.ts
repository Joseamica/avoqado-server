import * as fs from 'fs'
import * as path from 'path'
import { YaPedidoQuerySchema } from '@/schemas/dashboard/inventory.schema'

// D54 (hz:77bc0e80:D54): la consulta «¿esto ya viene en otra orden abierta?» que usa el asistente de órdenes de compra.
const source = fs.readFileSync(path.join(__dirname, '../../../src/routes/dashboard/inventory.routes.ts'), 'utf8')
const VENUE = 'cmtwfpana001ic996lz8q2uuq'
const leer = (query: Record<string, unknown>) => YaPedidoQuerySchema.safeParse({ params: { venueId: VENUE }, query })

describe('D54 · ruta «ya pedido en órdenes abiertas»', () => {
  it('🔴 la tablet tiene la suya, con el mismo candado, y también antes de la ruta con id', () => {
    const movil = fs.readFileSync(path.join(__dirname, '../../../src/routes/mobile.routes.ts'), 'utf8')
    const ruta = movil.indexOf("'/venues/:venueId/purchase-orders/on-order'")
    expect(ruta).toBeGreaterThan(-1)
    expect(ruta).toBeLessThan(movil.indexOf("'/venues/:venueId/purchase-orders/:poId'"))
    const bloque = movil.slice(ruta, ruta + 250)
    expect(bloque).toContain('authenticateTokenMiddleware')
    expect(bloque).toContain("checkPermission('inventory:read')")
    expect(bloque).toContain('YaPedidoQuerySchema')
  })

  it('🔴 va ANTES de /purchase-orders/:purchaseOrderId (si no, «on-order» se lee como un id y nace muerta)', () => {
    const ruta = source.indexOf("'/purchase-orders/on-order'")
    expect(ruta).toBeGreaterThan(-1)
    expect(ruta).toBeLessThan(source.indexOf("'/purchase-orders/:purchaseOrderId'"))
  })

  it('sólo lee: pide inventory:read y valida la consulta', () => {
    const bloque = source.slice(source.indexOf("'/purchase-orders/on-order'"), source.indexOf("'/purchase-orders/on-order'") + 300)
    expect(bloque).toContain("checkPermission('inventory:read')")
    expect(bloque).toContain('YaPedidoQuerySchema')
  })

  it('acepta ids separados por coma, también los que no son cuid (hay productos con ids viejos)', () => {
    const r = leer({ rawMaterialIds: 'cmtwfpana001ic996lz8q2uuq,mf_inv_001', productIds: 'prod-1', excludeOrderId: VENUE })
    expect(r.success).toBe(true)
  })

  it('sin artículos también es válida (contesta vacío)', () => {
    expect(leer({}).success).toBe(true)
  })

  it.each([
    ['un espacio o comilla', { rawMaterialIds: "a b'" }],
    ['una coma al final', { productIds: 'a,' }],
    ['una lista en vez de texto', { rawMaterialIds: ['a', 'b'] }],
    ['más de 100 ids', { productIds: Array.from({ length: 101 }, (_, k) => `p${k}`).join(',') }],
  ])('rechaza %s, en español', (_caso, query) => {
    const r = leer(query)
    expect(r.success).toBe(false)
    if (!r.success) expect(r.error.issues[0].message).toMatch(/artículos|válid/)
  })
})
