/**
 * «Menú» y «Menú del aparato»: para la sesión del panel, el permiso de la ruta es la ÚNICA barrera entre
 * organizaciones (el chequeo de sucursal deja pasar cualquiera que esté operativa, hz:76b83345:D3). Una ruta
 * de estos dos controladores sin `checkPermission` abriría el menú de cualquier negocio.
 */
import router from '@/routes/dashboard.routes'
import * as menu from '@/controllers/dashboard/menu.dashboard.controller'
import * as deviceMenus from '@/controllers/dashboard/deviceMenus.dashboard.controller'

const manejadores = new Set<unknown>([...Object.values(menu), ...Object.values(deviceMenus)].filter(v => typeof v === 'function'))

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

describe('rutas de «Menú»: el permiso se revisa antes y sobre la sucursal de la liga', () => {
  it('encuentra las rutas de los dos controladores (si baja, la prueba dejó de mirar)', () => {
    expect(rutas.length).toBeGreaterThanOrEqual(42)
  })

  it.each(rutas)('$ruta', ({ ruta, permiso }) => {
    expect(ruta).toMatch(/^\w+ \/venues\/:venueId\//)
    expect(permiso).toMatch(/^[a-z-]+:[a-z-]+$/)
  })
})
