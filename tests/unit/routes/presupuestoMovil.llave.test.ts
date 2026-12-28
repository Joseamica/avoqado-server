/**
 * hz:40b5938b:D4: crear un presupuesto desde el POS pasa por la llave de un solo envío (`conClave`) ANTES de mirar el permiso,
 * como el alta de cliente y de producto: repetir un envío cuya respuesta se perdió no crea otro igual ni pide otro PIN.
 */
import mobileRoutes from '@/routes/mobile.routes'
import { conClave } from '@/middlewares/simCustodyIdempotency.middleware'

it('POST /venues/:venueId/estimates: autenticar, llave, permiso, controlador', () => {
  const capa = (mobileRoutes as any).stack.find((l: any) => l.route?.path === '/venues/:venueId/estimates' && l.route.methods.post)
  const pasos = capa.route.stack.map((s: any) => s.handle)
  expect(pasos).toHaveLength(4)
  expect(pasos[1]).toBe(conClave)
})
