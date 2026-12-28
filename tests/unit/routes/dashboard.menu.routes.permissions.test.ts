/**
 * «Menú», «Menú del aparato» e Inventario › «Modificadores»: para la sesión del panel, el permiso de la ruta es la ÚNICA barrera
 * entre organizaciones (el chequeo de sucursal deja pasar cualquiera que esté operativa, hz:76b83345:D3 y D4). Una ruta de estos
 * tres controladores sin `checkPermission` abriría el menú o el inventario de cualquier negocio.
 */
import router from '@/routes/dashboard.routes'
import * as menu from '@/controllers/dashboard/menu.dashboard.controller'
import * as deviceMenus from '@/controllers/dashboard/deviceMenus.dashboard.controller'
import * as modificadores from '@/controllers/dashboard/modifierInventoryAnalytics.controller'

const manejadores = new Set<unknown>(
  [menu, deviceMenus, modificadores].flatMap(controlador => Object.values(controlador)).filter(v => typeof v === 'function'),
)

const rutas = ((router as any).stack as any[])
  .filter(capa => capa.route?.stack.some((c: any) => manejadores.has(c.handle)))
  .map(capa => {
    const pila = capa.route.stack as any[]
    const antes = pila.slice(
      0,
      pila.findIndex(c => manejadores.has(c.handle)),
    )
    return {
      ruta: `${pila[0].method} ${capa.route.path}`,
      permiso: antes.map(c => c.handle.requiredPermission).find(Boolean) as string | undefined,
    }
  })

describe('rutas de «Menú» y de los modificadores del inventario: el permiso se revisa antes y sobre la sucursal de la liga', () => {
  it('encuentra las rutas de los tres controladores (si baja, la prueba dejó de mirar)', () => {
    expect(rutas.length).toBeGreaterThanOrEqual(46)
  })

  it('las 4 de Inventario › «Modificadores» piden inventory:read', () => {
    expect(rutas.filter(r => r.ruta.includes('/modifiers/inventory/'))).toEqual(
      ['usage', 'low-stock', 'summary', 'list'].map(r => ({
        ruta: `get /venues/:venueId/modifiers/inventory/${r}`,
        permiso: 'inventory:read',
      })),
    )
  })

  it.each(rutas)('$ruta', ({ ruta, permiso }) => {
    expect(ruta).toMatch(/^\w+ \/venues\/:venueId\//)
    expect(permiso).toMatch(/^[a-z-]+:[a-z-]+$/)
  })
})
