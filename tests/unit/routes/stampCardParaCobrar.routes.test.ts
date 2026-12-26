/** hz:797e1cc9:D2: la lectura para cobrar vive sólo en MÓVIL y con los mismos candados que la cartilla (sesión, plan y `loyalty:read`). */
import { readFileSync } from 'fs'
import { join } from 'path'

const leer = (archivo: string) => readFileSync(join(__dirname, '../../../src/routes', archivo), 'utf8')
const RUTA = '/venues/:venueId/customers/:customerId/stamp-card/checkout'

describe('rutas de la tarjeta para cobrar', () => {
  it('móvil: sesión, plan y permiso, en ese orden', () => {
    const codigo = leer('mobile.routes.ts')
    const bloque = codigo.slice(codigo.indexOf(`'${RUTA}'`)).split('\n)')[0]

    expect(bloque.split('\n').map(l => l.trim().replace(/,$/, ''))).toEqual([
      `'${RUTA}'`,
      'authenticateTokenMiddleware',
      // hz:39ee10e9:D2 (founder, 25-dic): el plan, o que la clienta ya haya ganado algo aquí.
      'lealtadOLoGanado(req => req.params.customerId)',
      "checkPermission('loyalty:read')",
      'loyaltyMobileController.getStampCardForCheckout',
    ])
  })

  it('el DASHBOARD no la tiene', () => {
    expect(leer('dashboard.routes.ts')).not.toContain('stamp-card/checkout')
  })
})
