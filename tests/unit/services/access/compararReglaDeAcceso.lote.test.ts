/**
 * Codex b1 #5: el comparador del lote (`tests/__helpers__/compararReglaDeAcceso.ts`) recorría sólo los ids PEDIDOS, así que
 * una sucursal de más que devolviera una de las dos reglas pasaba sin verse. Ahora compara los conjuntos completos.
 * Las dos reglas se simulan: aquí se prueba el comparador, no la regla.
 */
jest.mock('@/utils/prismaClient', () => ({ __esModule: true, default: {} }))
jest.mock('@/services/access/basePlan.service', () => ({ venuesWithFeatureAccess: jest.fn(), LEGACY_PLAN_CODES: new Set() }))
jest.mock('@tests/__helpers__/reglaDeAccesoAnterior', () => ({
  venuesWithFeatureAccess: jest.fn(),
  LEGACY_PLAN_CODES: new Set(),
  PAID_PLAN_TIER_CODES: [],
  CODIGOS_DE_PILOTO: [],
  FREE_TIER_CODES: [],
}))
jest.mock('@/services/access/feature-metadata.service', () => ({}))
jest.mock('@/services/dashboard/venueFeature.dashboard.service', () => ({}))
jest.mock('@/services/launchCampaigns/hybridFeatureGrid.service', () => ({}))
jest.mock('@/middlewares/checkFeatureAccess.middleware', () => ({}))

import { venuesWithFeatureAccess } from '@/services/access/basePlan.service'
import * as anterior from '@tests/__helpers__/reglaDeAccesoAnterior'
import { diferenciasDelLote } from '@tests/__helpers__/compararReglaDeAcceso'

const nueva = venuesWithFeatureAccess as jest.Mock
const vieja = anterior.venuesWithFeatureAccess as jest.Mock

describe('el lote se compara como conjunto', () => {
  it('una sucursal que nadie pidió y que sólo la regla nueva devuelve es diferencia', async () => {
    vieja.mockResolvedValue(new Set(['v1']))
    nueva.mockResolvedValue(new Set(['v1', 'v-de-mas']))
    expect(await diferenciasDelLote(['v1'], ['RESERVATIONS'])).toEqual([
      { salida: 'lote', negocio: 'v-de-mas', codigo: 'RESERVATIONS', tipo: 'gana' },
    ])
  })

  it('y al revés: la que sólo devolvía la de antes sale como «pierde»', async () => {
    vieja.mockResolvedValue(new Set(['v1', 'v-de-mas']))
    nueva.mockResolvedValue(new Set(['v1']))
    expect(await diferenciasDelLote(['v1'], ['RESERVATIONS'])).toEqual([
      { salida: 'lote', negocio: 'v-de-mas', codigo: 'RESERVATIONS', tipo: 'pierde' },
    ])
  })

  it('conjuntos iguales → sin diferencias', async () => {
    vieja.mockResolvedValue(new Set(['v2']))
    nueva.mockResolvedValue(new Set(['v2']))
    expect(await diferenciasDelLote(['v1', 'v2'], ['RESERVATIONS'])).toEqual([])
  })
})
