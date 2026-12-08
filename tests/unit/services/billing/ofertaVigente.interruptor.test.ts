/**
 * Planes libres A7 (decisión 8): con una v2 vigente la vigente manda aunque el interruptor esté apagado, pero eso es un despliegue
 * que se regresó por error: el servidor lo grita UNA vez por proceso (no en cada lectura) y sigue contestando con la vigente.
 */
import logger from '@/config/logger'
import { prismaMock } from '@tests/__helpers__/setup'
import { definicionDePrueba, definicionV2DePrueba, punteroA } from '@tests/__helpers__/planOfferFixtures'
import { PLANES_LIBRES_LISTOS } from '@/services/billing/planesLibresListos'
import { ofertaVigente } from '@/services/billing/planOffer'

const pointer = prismaMock.planOfferPointer.findUnique as jest.Mock
const errores = () => (logger.error as jest.Mock).mock.calls.filter(c => String(c[0]).includes('PLANES_LIBRES_LISTOS'))

describe('ofertaVigente con el interruptor apagado', () => {
  it('el interruptor está apagado en este código (si se prende, esta prueba ya no aplica)', () => {
    expect(PLANES_LIBRES_LISTOS).toBe(false)
  })

  it('con la v1 vigente no grita nada', async () => {
    pointer.mockResolvedValue(punteroA('ver_v3', 3, definicionDePrueba()))
    await ofertaVigente()
    expect(errores()).toHaveLength(0)
  })

  it('con una v2 vigente contesta la v2 y grita una sola vez aunque se lea muchas veces', async () => {
    pointer.mockResolvedValue(punteroA('ver_v4', 4, definicionV2DePrueba()))
    const a = await ofertaVigente()
    await ofertaVigente()
    await ofertaVigente()
    expect(a.definition.schemaVersion).toBe(2)
    expect(errores()).toHaveLength(1)
    expect(errores()[0][1]).toMatchObject({ number: 4 })
  })
})
