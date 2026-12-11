/**
 * hz:35560d5d:D1: la llave (`Idempotency-Key`) de «Despachar», «Recibir» y «Cerrar diferencia» la resuelve SÓLO el servicio
 * (candado del traslado + único `transferId + llave`). El control HTTP genérico encima era un segundo dueño:
 * - tras una caída a media petición dejaba la llave «en curso» 24 h, y el reintento correcto (misma llave) no pasaba;
 * - guardaba por la PLANTILLA de la ruta, así que la misma llave en otro traslado contestaba lo del primero;
 * - contestaba el 409 con otro formato (`error`), que el panel y el POS no reconocían.
 */
import inventoryRouter from '@/routes/dashboard/inventory.routes'

const RUTAS = ['/inter-venue-transfers/:transferId/dispatch', '/inter-venue-transfers/:transferId/receive', '/inter-venue-transfers/:transferId/resolve-variance']

describe('traslados entre sucursales: un solo dueño de la llave', () => {
  it.each(RUTAS)('POST %s no pasa por el control HTTP de idempotencia', path => {
    const ruta = (inventoryRouter as any).stack.find((layer: any) => layer.route?.path === path && layer.route.methods.post)?.route
    expect(ruta).toBeDefined()
    const nombres = ruta.stack.map((layer: any) => layer.handle?.name)
    expect(nombres).not.toContain('simCustodyIdempotencyMiddleware')
  })
})
