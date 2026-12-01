/**
 * El comparador de la regla única (`tests/__helpers__/compararReglaDeAcceso.ts`) no puede dar un falso verde. Las dos reglas se
 * simulan: aquí se prueba el comparador, no la regla.
 *   - Codex b1 #5: el lote recorría sólo los ids PEDIDOS; una sucursal de más pasaba sin verse. Ahora compara conjuntos.
 *   - Codex b1 #4a: dos porteros que fallan igual (500, excepción) no son «iguales»: salen «inconcluso».
 *   - Codex b1 #4b: la foto del plan compara `grantedFeatureCodes` como lista (orden y repetidos) y revisa `accessObservedAt`.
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
import { diferenciasDelLote, diferenciasDelPlanInfo, diferenciasDelPortero } from '@tests/__helpers__/compararReglaDeAcceso'
import type { VenuePlanInfo } from '@/services/access/basePlan.service'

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

describe('el portero: dos errores no son una respuesta igual (Codex b1 #4a)', () => {
  // Porteros de mentira con la forma de checkFeatureAccess: deciden siempre lo mismo.
  const responde = (status: number) => (() => async (_req: unknown, res: any) => void res.status(status).json({})) as any
  const deja = (() => async (req: any, _res: unknown, next: () => void) => {
    req.venueFeature = { grantedBy: 'EFFECTIVE_ACCESS' }
    next()
  }) as any
  const lanza = (() => async () => {
    throw new Error('la base no contestó')
  }) as any

  it.each([
    ['500 en los dos', responde(500), responde(500)],
    ['500 sólo en la de hoy', deja, responde(500)],
    ['excepción en los dos', lanza, lanza],
    ['excepción sólo en la de antes', lanza, deja],
    ['otro código (401) en los dos', responde(401), responde(401)],
  ])('%s → inconcluso, nunca vacío', async (_caso, antes, ahora) => {
    expect(await diferenciasDelPortero('v1', antes, ahora, ['CHATBOT'])).toEqual([
      { salida: 'portero', negocio: 'v1', codigo: 'CHATBOT', tipo: 'inconcluso' },
    ])
  })

  it('dos 403 iguales o dos pases iguales → sin diferencias', async () => {
    expect(await diferenciasDelPortero('v1', responde(403), responde(403), ['CFDI'])).toEqual([])
    expect(await diferenciasDelPortero('v1', deja, deja, ['CHATBOT'])).toEqual([])
  })

  it('la de antes deja pasar y la de hoy niega → «pierde»', async () => {
    expect(await diferenciasDelPortero('v1', deja, responde(403), ['RESERVATIONS'])).toEqual([
      { salida: 'portero', negocio: 'v1', codigo: 'RESERVATIONS', tipo: 'pierde' },
    ])
  })
})

describe('la foto del plan (Codex b1 #4b)', () => {
  const foto = (o: Partial<VenuePlanInfo> = {}): VenuePlanInfo => ({
    tier: 'PRO',
    grandfathered: false,
    exempt: false,
    commercialPlanTier: null,
    accessSchemaVersion: 1,
    grantedFeatureCodes: ['CHATBOT', 'RESERVATIONS'],
    accessObservedAt: new Date().toISOString(),
    ...o,
  })

  it('dos fotos iguales, tomadas después de empezar → sin diferencias', () => {
    const desde = Date.now()
    expect(diferenciasDelPlanInfo('v1', foto(), foto(), desde)).toEqual([])
  })

  it('un código repetido en un lado es diferencia (la lista no se compara como conjunto)', () => {
    const desde = Date.now()
    const repetido = foto({ grantedFeatureCodes: ['CHATBOT', 'CHATBOT', 'RESERVATIONS'] })
    expect(diferenciasDelPlanInfo('v1', foto(), repetido, desde)).toEqual([
      { salida: 'grantedFeatureCodes.lista', negocio: 'v1', codigo: '—', tipo: 'distinto' },
    ])
  })

  it('el mismo conjunto en otro orden también es diferencia', () => {
    const desde = Date.now()
    const otroOrden = foto({ grantedFeatureCodes: ['RESERVATIONS', 'CHATBOT'] })
    expect(diferenciasDelPlanInfo('v1', foto(), otroOrden, desde)).toEqual([
      { salida: 'grantedFeatureCodes.lista', negocio: 'v1', codigo: '—', tipo: 'distinto' },
    ])
  })

  it('un `accessObservedAt` anterior al inicio de la comparación se reporta, del lado que lo trae', () => {
    const desde = Date.now()
    const vieja = foto({ accessObservedAt: new Date(desde - 60_000).toISOString() })
    expect(diferenciasDelPlanInfo('v1', vieja, foto(), desde)).toEqual([
      { salida: 'planInfo.accessObservedAt', negocio: 'v1', codigo: 'antes', tipo: 'distinto' },
    ])
  })

  it.each([
    ['ausente', undefined],
    ['no es fecha', 'ayer'],
    ['fecha no ISO', 'Mon, 30 Nov 2026 22:00:00 GMT'],
  ])('un `accessObservedAt` %s se reporta', (_caso, accessObservedAt) => {
    const desde = Date.now()
    expect(diferenciasDelPlanInfo('v1', foto(), foto({ accessObservedAt }), desde)).toEqual([
      { salida: 'planInfo.accessObservedAt', negocio: 'v1', codigo: 'ahora', tipo: 'distinto' },
    ])
  })
})
