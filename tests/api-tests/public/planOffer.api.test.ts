/*
  Planes editables B4, Task 1: GET /api/v1/public/plan-offer, por la app real (supertest sobre `src/app`, base `prismaMock`).
  - 200 con la forma pública y `Cache-Control: public, max-age=30`;
  - 503 PLAN_NOT_CONFIGURED con la vigente dañada;
  - su tope de lecturas es propio: 601 peticiones a /plan-offer no le dan 429 a /price-list.
*/
process.env.NODE_ENV = process.env.NODE_ENV || 'test'
process.env.ACCESS_TOKEN_SECRET = process.env.ACCESS_TOKEN_SECRET || 'test-access-secret'
process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'test-session-secret'
process.env.COOKIE_SECRET = process.env.COOKIE_SECRET || 'test-cookie-secret'
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgresql://user:pass@localhost:5432/testdb?schema=public'

jest.mock('stripe', () => jest.fn().mockImplementation(() => ({})))
jest.mock('../../../src/config/session', () => {
  const noop = (req: any, _res: any, next: any) => next()
  return { __esModule: true, default: noop }
})
jest.mock('../../../src/config/swagger', () => ({ __esModule: true, setupSwaggerUI: jest.fn() }))
const mockBoard = jest.fn()
jest.mock('../../../src/services/launchCampaigns/hybridListPrice.service', () => ({
  ...jest.requireActual('../../../src/services/launchCampaigns/hybridListPrice.service'),
  listPriceBoard: (...a: unknown[]) => mockBoard(...a),
}))

// Planes libres B2-L (L0): el interruptor, para probar la respuesta prendida y apagada.
let mockListos = false
jest.mock('../../../src/services/billing/planesLibresListos', () => ({
  ...jest.requireActual('../../../src/services/billing/planesLibresListos'),
  get PLANES_LIBRES_LISTOS() {
    return mockListos
  },
}))

import request from 'supertest'
import { prismaMock } from '@tests/__helpers__/setup'
import { createHash } from 'crypto'
import { definicionDePrueba, definicionV2DePrueba, idsDeLaVersion, punteroA } from '@tests/__helpers__/planOfferFixtures'

const app = require('../../../src/app').default
const pointer = prismaMock.planOfferPointer.findUnique as jest.Mock

beforeEach(() => {
  mockListos = false
  pointer.mockReset().mockResolvedValue(null)
  mockBoard.mockReset().mockResolvedValue([])
})

describe('GET /api/v1/public/plan-offer', () => {
  it('200 con la forma pública y Cache-Control de 30 s', async () => {
    pointer.mockResolvedValue(
      punteroA('ver_v2', 2, definicionDePrueba({ ids: idsDeLaVersion('v2'), nombres: { PRO: 'Plus' }, netos: { 'PRO:monthly': 79900 } })),
    )
    const res = await request(app).get('/api/v1/public/plan-offer').set('CF-Connecting-IP', '10.8.0.1')
    expect(res.status).toBe(200)
    expect(res.headers['cache-control']).toBe('public, max-age=30')
    expect(res.body.success).toBe(true)
    expect(res.body.data.offerVersion).toBe(2)
    expect(res.body.data.PRO).toMatchObject({ displayName: 'Plus', monthly: { netCents: 79900, grossCents: 92684 } })
    expect(JSON.stringify(res.body)).not.toContain('stripePriceId')
    // Task 11: listas por plan, nombres es/en/fr y destacadas por giro.
    expect(res.body.data.FREE.features).toEqual([])
    expect(res.body.data.PRO.features).toContain('RESERVATIONS')
    expect(res.body.data.PREMIUM.features).toContain('CFDI')
    expect(res.body.data.featureNames.RESERVATIONS).toEqual({ es: expect.any(String), en: expect.any(String), fr: expect.any(String) })
    expect(Object.keys(res.body.data.destacadasPorGiro).sort()).toEqual(['beauty', 'restaurants', 'retail', 'services'])
  })

  it('sin versiones: el respaldo con offerVersion null', async () => {
    const res = await request(app).get('/api/v1/public/plan-offer').set('CF-Connecting-IP', '10.8.0.2')
    expect(res.status).toBe(200)
    expect(res.body.data.offerVersion).toBeNull()
    expect(res.body.data.PRO.monthly.netCents).toBe(99900)
  })

  it('503 PLAN_NOT_CONFIGURED con la vigente dañada', async () => {
    pointer.mockResolvedValue(punteroA('ver_v1', 1, { schemaVersion: 1 }))
    const res = await request(app).get('/api/v1/public/plan-offer').set('CF-Connecting-IP', '10.8.0.3')
    expect(res.status).toBe(503)
    expect(JSON.stringify(res.body)).toContain('PLAN_NOT_CONFIGURED')
  })

  it('601 peticiones a /plan-offer en un minuto no le dan 429 a /price-list', async () => {
    // Sin `CF-Connecting-IP`, los dos limitadores leen la MISMA llave (`req.ip`): si compartieran instancia, /price-list daría 429.
    let ultimo = 0
    for (let i = 0; i < 601; i++) {
      ultimo = (await request(app).get('/api/v1/public/plan-offer')).status
    }
    expect(ultimo).toBe(429)
    const lista = await request(app).get('/api/v1/public/price-list')
    expect(lista.status).not.toBe(429)
  })
  describe('A7: planes libres y la liga', () => {
    const conOculto = () => {
      const d = definicionV2DePrueba()
      d.planes[1].estado = 'OCULTO'
      d.planes[1].ligaToken = 'liga_del_basico_aaaaaa'
      pointer.mockResolvedValue(punteroA('ver_v4', 4, d))
    }

    it('🔴 sin versiones, el cuerpo es el de hoy byte a byte y con el mismo Cache-Control', async () => {
      const res = await request(app).get('/api/v1/public/plan-offer').set('CF-Connecting-IP', '10.8.1.1')
      expect(res.status).toBe(200)
      expect(res.headers['cache-control']).toBe('public, max-age=30')
      // La huella del JSON de `data` de hoy (la misma de planesPublicos.test.ts).
      expect(createHash('sha256').update(JSON.stringify(res.body.data)).digest('hex')).toBe(
        'd34bd8fda7907c8822ac6e686b25be6b54fb11c2b33e4ef93658f4fa135a50d7',
      )
    })

    it('con una v2 y sin liga: `planes` sin el oculto, y la caché pública de siempre', async () => {
      conOculto()
      const res = await request(app).get('/api/v1/public/plan-offer').set('CF-Connecting-IP', '10.8.1.2')
      expect(res.status).toBe(200)
      expect(res.headers['cache-control']).toBe('public, max-age=30')
      expect(res.body.data.planes.map((p: { id: string }) => p.id)).toEqual(['FREE', 'PRO', 'PREMIUM'])
      expect(res.body.data.PRO.displayName).toBe('Pro')
    })

    it('con ?liga=: el oculto de esa liga y Cache-Control no-store; con una liga rotada no sale (y tampoco se guarda)', async () => {
      conOculto()
      const res = await request(app).get('/api/v1/public/plan-offer?liga=liga_del_basico_aaaaaa').set('CF-Connecting-IP', '10.8.1.3')
      expect(res.status).toBe(200)
      expect(res.headers['cache-control']).toBe('no-store')
      expect(res.body.data.planes.map((p: { id: string }) => p.id)).toEqual(['FREE', 'BASICO_2', 'PRO', 'PREMIUM'])
      expect(JSON.stringify(res.body)).not.toContain('liga_del_basico_aaaaaa')

      const rotada = await request(app).get('/api/v1/public/plan-offer?liga=liga_rotada_0000000000').set('CF-Connecting-IP', '10.8.1.4')
      expect(rotada.headers['cache-control']).toBe('no-store')
      expect(rotada.body.data.planes.map((p: { id: string }) => p.id)).toEqual(['FREE', 'PRO', 'PREMIUM'])
    })

    it('L0: con la escalera dice si los planes libres venden (la LANDING no anuncia lo que el alta no vende), con y sin liga', async () => {
      conOculto()
      const apagado = await request(app).get('/api/v1/public/plan-offer').set('CF-Connecting-IP', '10.8.1.5')
      expect(apagado.body.data.planesLibresListos).toBe(false)
      mockListos = true
      const prendido = await request(app).get('/api/v1/public/plan-offer').set('CF-Connecting-IP', '10.8.1.6')
      expect(prendido.body.data.planesLibresListos).toBe(true)
      expect(prendido.headers['cache-control']).toBe('public, max-age=30')
      const conLiga = await request(app).get('/api/v1/public/plan-offer?liga=liga_del_basico_aaaaaa').set('CF-Connecting-IP', '10.8.1.7')
      expect(conLiga.body.data.planesLibresListos).toBe(true)
      expect(conLiga.body.data.planes.map((p: { id: string }) => p.id)).toEqual(['FREE', 'BASICO_2', 'PRO', 'PREMIUM'])
    })

    it('L0: sin escalera (v1 o sin versiones) no lleva el campo: el cuerpo de hoy no cambia', async () => {
      mockListos = true
      const res = await request(app).get('/api/v1/public/plan-offer').set('CF-Connecting-IP', '10.8.1.8')
      expect(res.body.data).not.toHaveProperty('planesLibresListos')
    })
  })
})
