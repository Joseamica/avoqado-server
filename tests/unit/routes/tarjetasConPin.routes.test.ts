/**
 * Permisos 4e-3 (hz:1c2e2347:D7): las tarjetas de regalo del POS con el PIN del gerente atado a la operación. Las rutas del POS piden el
 * MISMO permiso de hoy y aceptan ese PIN (`conAutorizacionAtada`); las del panel siguen con `checkPermission` a secas y su esquema quita
 * los campos del PIN antes del controlador, que es compartido.
 */
import { randomUUID } from 'node:crypto'
import mobileRouter from '@/routes/mobile.routes'
import panelRouter from '@/routes/dashboard/giftCards.routes'
import { liberarCancelacionSchema, operationKeyOnOrderSchema } from '@/schemas/common/giftCard.common.schema'

/** Los permisos que declara cada capa de `POST <path>`: el de `checkPermission` y los de `conAutorizacionAtada`. */
function permisosDe(router: any, path: string) {
  const ruta = router.stack.find((l: any) => l.route?.path === path && l.route.methods.post)
  const capas: any[] = ruta.route.stack.map((l: any) => l.handle)
  return {
    aSecas: capas.map(c => c.requiredPermission).filter(Boolean),
    conPin: capas.map(c => c.requiredPermissions).filter(Boolean),
  }
}

const OP = randomUUID()
const UUID = randomUUID()
const params = { venueId: 'v1', orderId: 'cmn3a6xr8000kn227eg8zeh50' }

describe('Permisos 4e-3 · rutas de tarjetas de regalo con el PIN del gerente', () => {
  it('las tres rutas del POS piden su permiso de hoy y aceptan el PIN atado', () => {
    const base = '/venues/:venueId/gift-cards/orders'
    expect(permisosDe(mobileRouter, base)).toEqual({ aSecas: [], conPin: [['giftCards:sell']] })
    expect(permisosDe(mobileRouter, `${base}/:orderId/cancel-sale`)).toEqual({ aSecas: [], conPin: [['giftCards:manage']] })
    expect(permisosDe(mobileRouter, `${base}/:orderId/release-cancel`)).toEqual({ aSecas: [], conPin: [['giftCards:manage']] })
  })

  it('reveal pide giftCards:sell y acepta el PIN atado', () => {
    expect(permisosDe(mobileRouter, '/venues/:venueId/gift-cards/orders/:orderId/reveal')).toEqual({
      aSecas: [],
      conPin: [['giftCards:sell']],
    })
  })

  it("las del panel siguen con checkPermission('giftCards:manage') y su esquema quita autorizacion", () => {
    for (const path of ['/orders/:orderId/cancel-sale', '/orders/:orderId/release-cancel']) {
      expect(permisosDe(panelRouter, path)).toEqual({ aSecas: ['giftCards:manage'], conPin: [] })
    }
    expect(operationKeyOnOrderSchema.parse({ params, body: { operationKey: OP, autorizacion: UUID } }).body).toEqual({ operationKey: OP })
    expect(
      liberarCancelacionSchema.parse({
        params,
        body: { operationKey: OP, confirmacionNoDevuelto: true, autorizacion: UUID, cancelacionDesde: new Date().toISOString() },
      }).body,
    ).toEqual({ operationKey: OP, confirmacionNoDevuelto: true })
  })
})
