import fs from 'fs'
import path from 'path'

/**
 * hz:11b514ad:D1: «Reintentar pago» de una factura vencida cobra la tarjeta guardada del negocio. Un permiso de «Ver…» no puede
 * cobrar: pide «Gestionar suscripciones», el mismo que «Pagar ahora» en «Tu plan». Antes pedía `billing:history:read`, y al abrir
 * «Plan y facturación» por permiso un GERENTE con «Ver historial» habría podido cobrar.
 * Guardia estática: lee la definición de la ruta (la evaluación del permiso ya la prueban los tests de `checkPermission`).
 */
const RUTAS = fs.readFileSync(path.join(__dirname, '../../../src/routes/dashboard.routes.ts'), 'utf8')

function middlewaresDe(ruta: string): string {
  const inicio = RUTAS.indexOf(`'${ruta}'`)
  expect(inicio).toBeGreaterThan(-1)
  return RUTAS.slice(inicio, RUTAS.indexOf(')\n', RUTAS.indexOf('Controller.', inicio)))
}

describe('POST /venues/:venueId/invoices/:invoiceId/retry', () => {
  it('pide «Gestionar suscripciones», no un permiso de ver', () => {
    const ruta = middlewaresDe('/venues/:venueId/invoices/:invoiceId/retry')
    expect(ruta).toMatch(/checkPermission\('billing:subscriptions:manage'\)/)
    expect(ruta).not.toMatch(/billing:history:read/)
  })
  it('la vista previa de bajar de plan (nombres y correos del personal) pide «Gestionar suscripciones»', () => {
    const ruta = middlewaresDe('/venues/:venueId/plan/downgrade-preview')
    expect(ruta).toMatch(/checkPermission\('billing:subscriptions:manage'\)/)
  })
})
