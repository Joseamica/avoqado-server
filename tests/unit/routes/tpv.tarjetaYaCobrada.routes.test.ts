/**
 * D8: sólo las dos rutas donde la TPV registra una tarjeta ya cobrada llevan la salida `tarjetaYaCobrada`. Introspección
 * estática del router real, sin base.
 */
import tpvRouter from '@/routes/tpv.routes'

function permisos(router: any): { ruta: string; metodo: string; permiso: string; tarjetaYaCobrada: boolean }[] {
  const filas: { ruta: string; metodo: string; permiso: string; tarjetaYaCobrada: boolean }[] = []
  for (const capa of router.stack ?? []) {
    if (!capa.route) continue
    for (const h of capa.route.stack) {
      const permiso = h.handle?.requiredPermission
      if (typeof permiso !== 'string') continue
      for (const metodo of Object.keys(capa.route.methods)) {
        filas.push({ ruta: capa.route.path, metodo, permiso, tarjetaYaCobrada: h.handle.tarjetaYaCobrada === true })
      }
    }
  }
  return filas
}

describe('rutas de la TPV con la salida de tarjeta ya cobrada (D8)', () => {
  const filas = permisos(tpvRouter)

  it('las llevan exactamente POST /fast y POST /orders/:orderId, con payments:create', () => {
    expect(filas.filter(f => f.tarjetaYaCobrada).map(f => `${f.metodo} ${f.ruta} ${f.permiso}`)).toEqual([
      'post /venues/:venueId/orders/:orderId payments:create',
      'post /venues/:venueId/fast payments:create',
    ])
  })
})
