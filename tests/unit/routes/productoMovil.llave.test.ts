/**
 * hz:310453f8:D14: el alta de producto de las cajas pasa por la llave de un solo envío (`conClave`) ANTES de mirar el permiso,
 * como el alta de cliente: repetir un envío cuya respuesta se perdió no crea otro ni pide otro PIN.
 */
import mobileRoutes from '@/routes/mobile.routes'
import { conClave } from '@/middlewares/simCustodyIdempotency.middleware'

it('POST /venues/:venueId/products: autenticar, llave, permiso, costo (hz:e255fb63:D1), controlador', () => {
  const capa = (mobileRoutes as any).stack.find((l: any) => l.route?.path === '/venues/:venueId/products' && l.route.methods.post)
  const pasos = capa.route.stack.map((s: any) => s.handle)
  expect(pasos).toHaveLength(5)
  expect(pasos[1]).toBe(conClave)
})
