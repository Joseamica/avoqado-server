jest.mock('@/config/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}))

import mobileRouter from '@/routes/mobile.routes'
import inventarioDelPanel from '@/routes/dashboard/inventory.routes' // montado en /venues/:venueId/inventory
import * as comprasDelPanel from '@/controllers/dashboard/inventory/purchaseOrder.controller'
import { YaPedidoQuerySchema } from '@/schemas/dashboard/inventory.schema'

// D54 (hz:77bc0e80:D54): la consulta «¿esto ya viene en otra orden abierta?» que usa el asistente de órdenes de compra.
// Codex r2 #7: se revisan las rutas REGISTRADAS (su lugar y sus candados), no el texto del archivo.
const VENUE = 'cmtwfpana001ic996lz8q2uuq'
const leer = (query: Record<string, unknown>) => YaPedidoQuerySchema.safeParse({ params: { venueId: VENUE }, query })

const lugarDe = (router: any, ruta: string) => router.stack.findIndex((l: any) => l.route?.path === ruta && l.route.methods.get)
/** Los candados de la ruta en su orden: el permiso que pide cada paso, o el propio paso. */
const pasosDe = (router: any, ruta: string) =>
  router.stack[lugarDe(router, ruta)].route.stack.map((rl: any) => rl.handle.requiredPermission ?? rl.handle)

describe('D54 · ruta «ya pedido en órdenes abiertas»', () => {
  it('🔴 en el panel va ANTES de /purchase-orders/:purchaseOrderId (si no, «on-order» se lee como un id y nace muerta)', () => {
    const ruta = lugarDe(inventarioDelPanel, '/purchase-orders/on-order')
    expect(ruta).toBeGreaterThan(-1)
    expect(ruta).toBeLessThan(lugarDe(inventarioDelPanel, '/purchase-orders/:purchaseOrderId'))
  })

  it('🔴 la tablet tiene la suya, también antes de la ruta con id', () => {
    const ruta = lugarDe(mobileRouter, '/venues/:venueId/purchase-orders/on-order')
    expect(ruta).toBeGreaterThan(-1)
    expect(ruta).toBeLessThan(lugarDe(mobileRouter, '/venues/:venueId/purchase-orders/:poId'))
  })

  it('🔴 sólo lee: pide «ver inventario» y valida la consulta ANTES de llegar al controlador, en el panel y en la tablet', () => {
    const panel = pasosDe(inventarioDelPanel, '/purchase-orders/on-order')
    expect(panel.filter((p: unknown) => typeof p === 'string')).toEqual(['inventory:read'])
    expect(panel[0]).toBe('inventory:read')
    expect(panel[panel.length - 1]).toBe(comprasDelPanel.getYaPedido)
    expect(panel).toHaveLength(3) // permiso → validación → controlador

    const pos = pasosDe(mobileRouter, '/venues/:venueId/purchase-orders/on-order')
    expect(pos.filter((p: unknown) => typeof p === 'string')).toEqual(['inventory:read'])
    expect(pos[pos.length - 1]).toBe(comprasDelPanel.getYaPedido) // el mismo controlador que el panel
    expect(pos.indexOf('inventory:read')).toBe(1) // sesión → permiso → validación → controlador
    expect(pos).toHaveLength(4)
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
