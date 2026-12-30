/**
 * Planes libres A8: el aviso de «el envío a domicilio requiere el plan …» nombra el plan de la vigente. Con la v1 (aunque la editada ya
 * lo ponga en Pro) sigue diciendo «PREMIUM», byte a byte; con una v2 dice el nombre del plan EN_VENTA de menor rango que la trae.
 * `code`, `error` y `requiredPlan: 'PREMIUM'` no cambian: las apps viejas los leen.
 */
import express from 'express'
import request from 'supertest'
import { definicionDePrueba, definicionV2DePrueba, idsDeLaVersion } from '@tests/__helpers__/planOfferFixtures'

const mockVersion = jest.fn()
jest.mock('@/services/billing/planOffer', () => ({
  ...jest.requireActual('@/services/billing/planOffer'),
  versionQueCobra: () => mockVersion(),
}))
jest.mock('@/services/access/repartosDeLaOferta', () => ({
  repartoDeLaVigente: async () => ({ FREE: [], PRO: ['DELIVERY_CHANNELS'], PREMIUM: ['DELIVERY_CHANNELS'] }),
}))
// Ola r5 (E, coherencia r3 #4): con el interruptor prendido, el plan que la compra le vendería a ESTE negocio.
let mockListos = false
jest.mock('@/services/billing/planesLibresListos', () => ({
  ...jest.requireActual('@/services/billing/planesLibresListos'),
  get PLANES_LIBRES_LISTOS() {
    return mockListos
  },
}))
const mockPrimero = jest.fn()
jest.mock('@/services/planesLibres/planQueLeSirve', () => ({
  primerPlanQueLeSirve: (_v: unknown, venueId: string) => mockPrimero(venueId),
}))
jest.mock('@/middlewares/authenticateToken.middleware', () => ({
  authenticateTokenMiddleware: (req: any, _res: any, next: any) => {
    req.authContext = { userId: 'u', orgId: 'o', venueId: 'v', role: 'ADMIN' }
    next()
  },
}))
jest.mock('@/middlewares/checkPermission.middleware', () => ({ checkPermission: () => (_req: any, _res: any, next: any) => next() }))
// El candado de plan: contesta el 403 crudo que `checkFeatureAccess` da; el aviso lo reescribe `withDeliveryPremiumMessage`.
let cuerpoDelCandado: object = {}
jest.mock('@/middlewares/checkFeatureAccess.middleware', () => ({
  checkFeatureAccess: () => (_req: any, res: any) => res.status(403).json({ featureCode: 'DELIVERY_CHANNELS', ...cuerpoDelCandado }),
}))
const controllerProxy = () =>
  new Proxy({}, { get: (_t, prop) => (prop === '__esModule' ? true : (_req: any, res: any) => res.json({ handler: String(prop) })) })
jest.mock('@/controllers/delivery-channels/deliveryChannels.controller', () => controllerProxy())

import deliveryChannelsRouter from '@/routes/delivery-channels.routes'

const app = express()
app.use(express.json())
app.use('/delivery-channels', deliveryChannelsRouter)
const pedir = () => request(app).get('/delivery-channels/venues/v/channels')

const v2ConBasico = () => {
  const d = definicionV2DePrueba()
  const b = d.planes.find(p => p.id === 'BASICO_2')!
  b.features = [...b.features, 'DELIVERY_CHANNELS']
  return d
}
const vigente = (definition: unknown) => mockVersion.mockResolvedValue({ versionId: 'v', number: 4, definition, respaldo: false })

beforeEach(() => {
  mockListos = false
  mockPrimero.mockReset().mockResolvedValue(null)
  cuerpoDelCandado = {}
  mockVersion.mockResolvedValue(null)
})

const TEXTO_PLAN_REQUERIDO = (plan: string) =>
  `El envío a domicilio con Uber Eats, Rappi o DiDi Food requiere el plan ${plan}. Pídele al dueño del negocio que lo active desde el dashboard (Configuración → Plan).`
const TEXTO_SUSPENDIDO = (plan: string) =>
  `El envío a domicilio está suspendido por un pago fallido del plan ${plan}. Actualiza el método de pago en el dashboard (Configuración → Plan) para reactivarlo.`

it('sin versión del editor, o con una v1 editada que ya lo pone en Pro: «PREMIUM» como hoy', async () => {
  for (const v of [null, { versionId: 'v', number: 4, definition: definicionDePrueba({ ids: idsDeLaVersion('v4') }), respaldo: false }]) {
    mockVersion.mockResolvedValue(v)
    const res = await pedir()
    expect(res.status).toBe(403)
    expect(res.body).toEqual({
      error: 'PLAN_REQUIRED',
      code: 'PLAN_REQUIRED',
      message: TEXTO_PLAN_REQUERIDO('PREMIUM'),
      featureCode: 'DELIVERY_CHANNELS',
      requiredPlan: 'PREMIUM',
    })
  }
})

it('con una v2 donde BASICO_2 es el primer EN_VENTA que la trae, el texto dice su nombre y los códigos no cambian', async () => {
  vigente(v2ConBasico())
  const res = await pedir()
  expect(res.status).toBe(403)
  expect(res.body).toMatchObject({
    error: 'PLAN_REQUIRED',
    code: 'PLAN_REQUIRED',
    requiredPlan: 'PREMIUM',
    message: TEXTO_PLAN_REQUERIDO('Básico'),
  })
})

it('con BASICO_2 OCULTO nombra el siguiente EN_VENTA que la trae', async () => {
  const d = v2ConBasico()
  d.planes.find(p => p.id === 'BASICO_2')!.estado = 'OCULTO'
  d.planes.find(p => p.id === 'PREMIUM')!.features.push('DELIVERY_CHANNELS')
  vigente(d)
  expect((await pedir()).body.message).toBe(TEXTO_PLAN_REQUERIDO('Premium'))
})

it('suspendido por un pago fallido: «PREMIUM» con la v1, el plan de la v2 con ella; sus códigos no cambian', async () => {
  cuerpoDelCandado = { suspended: true }
  const hoy = await pedir()
  expect(hoy.body).toMatchObject({ code: 'SUBSCRIPTION_SUSPENDED', requiredPlan: 'PREMIUM', message: TEXTO_SUSPENDIDO('PREMIUM') })
  vigente(v2ConBasico())
  expect((await pedir()).body).toMatchObject({
    code: 'SUBSCRIPTION_SUSPENDED',
    requiredPlan: 'PREMIUM',
    message: TEXTO_SUSPENDIDO('Básico'),
  })
})

it('🔴 Codex código r1 #10: con una v2 donde ningún plan en venta la trae (Premium RETIRADO), no recomienda un plan; los códigos no cambian', async () => {
  const d = definicionV2DePrueba()
  d.planes.find(p => p.id === 'PREMIUM')!.estado = 'RETIRADO'
  vigente(d)
  expect((await pedir()).body).toEqual({
    error: 'PLAN_REQUIRED',
    code: 'PLAN_REQUIRED',
    message: 'El envío a domicilio con Uber Eats, Rappi o DiDi Food ya no se incluye en los planes.',
    featureCode: 'DELIVERY_CHANNELS',
    requiredPlan: 'PREMIUM',
  })
  cuerpoDelCandado = { suspended: true }
  expect((await pedir()).body).toEqual({
    error: 'SUBSCRIPTION_SUSPENDED',
    code: 'SUBSCRIPTION_SUSPENDED',
    message:
      'El envío a domicilio está suspendido por un pago fallido de tu plan. Actualiza el método de pago en el dashboard (Configuración → Plan) para reactivarlo.',
    featureCode: 'DELIVERY_CHANNELS',
    requiredPlan: 'PREMIUM',
  })
})

it('(ola r5, coherencia r3 #4) con el interruptor prendido: el plan que se le vende a ESE negocio, o «Escríbenos» si ninguno se la da', async () => {
  mockListos = true
  vigente(v2ConBasico())
  mockPrimero.mockResolvedValue({ id: 'PREMIUM', displayName: 'Premium' })
  expect((await pedir()).body.message).toBe(TEXTO_PLAN_REQUERIDO('Premium'))
  expect(mockPrimero).toHaveBeenCalledWith('v')
  mockPrimero.mockResolvedValue(null)
  expect((await pedir()).body).toMatchObject({
    code: 'PLAN_REQUIRED',
    requiredPlan: 'PREMIUM',
    message: 'El envío a domicilio con Uber Eats, Rappi o DiDi Food no está en tu plan. Escríbenos para agregarlo.',
  })
  cuerpoDelCandado = { suspended: true }
  expect((await pedir()).body.message).toBe(
    'El envío a domicilio está suspendido por un pago fallido de tu plan. Actualiza el método de pago en el dashboard (Configuración → Plan) para reactivarlo.',
  )
})

it('la prueba terminada no nombra ningún plan y queda igual', async () => {
  cuerpoDelCandado = { trialExpired: true }
  vigente(v2ConBasico())
  expect((await pedir()).body).toMatchObject({ code: 'TRIAL_EXPIRED', requiredPlan: 'PREMIUM' })
})

it('M1: si originalJson lanza (cabeceras ya enviadas) el error se registra con logger.error y no queda un rechazo sin manejar', async () => {
  const logger = jest.requireMock('@/config/logger').default
  logger.error.mockClear()
  const app2 = express()
  app2.use(express.json())
  // Antes del candado, un `res.json` que lanza como si ya se hubieran enviado las cabeceras.
  app2.use((_req, res, next) => {
    res.json = () => {
      throw new Error('ERR_HTTP_HEADERS_SENT')
    }
    next()
  })
  app2.use('/delivery-channels', deliveryChannelsRouter)
  await request(app2)
    .get('/delivery-channels/venues/v/channels')
    .timeout(500)
    .catch(() => undefined)
  await new Promise(resolve => setTimeout(resolve, 50))
  expect(logger.error).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ error: 'ERR_HTTP_HEADERS_SENT' }))
})
