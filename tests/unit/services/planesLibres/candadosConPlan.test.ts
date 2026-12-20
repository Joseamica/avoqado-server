/**
 * Ola E r6, seguimiento: los candados que decían «plan Pro» escrito a mano (tarjetas de regalo, pases, ligas por prenda, pantalla de
 * cocina, reportes avanzados, pago al personal). Con planes libres (el interruptor y una v2 vigente) nombran el plan que la compra le
 * vendería a ESE negocio; apagado o con la v1, el texto de develop byte por byte (las cadenas de abajo son las de develop, copiadas).
 */
let mockListos = false
jest.mock('@/services/billing/planesLibresListos', () => ({
  get PLANES_LIBRES_LISTOS() {
    return mockListos
  },
}))
const mockV2 = jest.fn()
jest.mock('@/services/billing/nombresDeLosPlanes', () => ({
  ...jest.requireActual('@/services/billing/nombresDeLosPlanes'),
  vigenteV2ParaMostrar: () => mockV2(),
}))
const mockSirve = jest.fn()
jest.mock('@/services/planesLibres/planQueLeSirve', () => ({
  primerPlanQueLeSirve: (...a: unknown[]) => mockSirve(...a),
}))

import { mensajePlanDeTarjetas } from '@/middlewares/giftCardsPlan.middleware'
import { mensajeSinPlanDeTarjetas } from '@/services/giftCards/giftCardSettings.service'
import { mensajePlanDePases } from '@/routes/dashboard/passIntegrations.routes'
import { mensajeLigasPorPrenda } from '@/services/dashboard/paymentLink.service'
import { mensajePantallaSinPlan } from '@/services/dashboard/printStation.dashboard.service'
import { respuestaRangoFueraDelPlan } from '@/services/dashboard/salesSummaryPlanRange'
import { mensajeCompararSinPlan } from '@/services/dashboard/salesSummaryComparar'
import { comoSeConsigueElPlan } from '@/services/dashboard/staffPay/textos'

const CODIGOS = ['GIFT_CARDS', 'AGGREGATOR_PASSES', 'PRODUCT_VARIANTS', 'KITCHEN_DISPLAY', 'ADVANCED_REPORTS', 'SERVICE_PAY']
const v2 = (features: string[]) => ({
  number: 3,
  versionId: 'cv2',
  respaldo: false,
  definition: {
    schemaVersion: 2,
    planes: [
      { id: 'FREE', displayName: 'Inicial', rango: 0, estado: 'EN_VENTA', features: [], usuarios: 2 },
      { id: 'PLUS', displayName: 'Plus', rango: 1, estado: 'EN_VENTA', features, usuarios: 3 },
    ],
  },
})
const V = 'cvenue00000000000000000001'

const CASOS: Array<[string, () => Promise<string>, string, RegExp, RegExp, RegExp]> = [
  [
    'tarjetas de regalo (vender)',
    () => mensajePlanDeTarjetas(V),
    'Las tarjetas de regalo vienen en el plan Pro, o se pueden contratar como función suelta. Pídele al dueño del negocio que las active desde el dashboard (Configuración → Plan).',
    /vienen en el plan Plus, o se pueden contratar/,
    /no vienen en tu plan\. Escríbenos/,
    /ya no se incluyen en los planes/,
  ],
  [
    'tarjetas de regalo (prender)',
    () => mensajeSinPlanDeTarjetas(V),
    'Las tarjetas de regalo vienen en el plan Pro o como función suelta. Revísalo en tu panel: Ajustes › Plan.',
    /vienen en el plan Plus o como función suelta/,
    /no vienen en tu plan\. Escríbenos/,
    /ya no se incluyen en los planes/,
  ],
  [
    'pases',
    () => mensajePlanDePases(V),
    'Los pases de TotalPass y Wellhub vienen en el plan Pro, o como función suelta a $199 MXN al mes. Pídele al dueño del negocio que los active desde el dashboard (Configuración → Plan).',
    /vienen en el plan Plus, o como función suelta/,
    /no vienen en tu plan\. Escríbenos/,
    /ya no se incluyen en los planes/,
  ],
  [
    'ligas por prenda',
    () => mensajeLigasPorPrenda(V),
    'Las ligas por prenda son del plan Pro',
    /^Las ligas por prenda son del plan Plus$/,
    /no vienen en tu plan\. Escríbenos/,
    /ya no se incluyen en los planes/,
  ],
  [
    'pantalla de cocina',
    () => mensajePantallaSinPlan(V),
    'La pantalla de cocina es del plan Pro. Mejora tu plan para prenderla.',
    /es del plan Plus\. Mejora tu plan/,
    /no viene en tu plan\. Escríbenos/,
    /ya no se incluye en los planes/,
  ],
  [
    'histórico de ventas',
    async () => (await respuestaRangoFueraDelPlan(V)).message,
    'El histórico de ventas requiere el plan Pro. El plan Gratis incluye el resumen de ventas de hoy.',
    /requiere el plan Plus\. El plan Inicial incluye/,
    /no viene en tu plan\. Escríbenos.*El plan Inicial incluye/,
    /ya no se incluye en los planes\. El plan Inicial incluye/,
  ],
  [
    'comparar periodos',
    () => mensajeCompararSinPlan(V),
    'Comparar con otro periodo requiere el plan Pro.',
    /requiere el plan Plus\.$/,
    /no viene en tu plan\. Escríbenos/,
    /ya no se incluye en los planes/,
  ],
  [
    'pago al personal',
    () => comoSeConsigueElPlan(V),
    'viene en el plan Pro o se contrata suelto por sucursal',
    /^viene en el plan Plus o se contrata suelto/,
    /escríbenos/,
    /ya no se incluye en los planes/,
  ],
]

beforeEach(() => {
  mockListos = false
  mockV2.mockReset().mockResolvedValue(v2(CODIGOS))
  mockSirve.mockReset().mockResolvedValue({ id: 'PLUS', displayName: 'Plus' })
})

describe('candados con «plan Pro»: el plan que la compra le vendería a ese negocio (ola r6, seguimiento)', () => {
  it.each(CASOS)('%s · apagado (aun con una v2): el texto de develop, byte por byte, sin leer la oferta', async (_n, f, develop) => {
    await expect(f()).resolves.toBe(develop)
    expect(mockSirve).not.toHaveBeenCalled()
  })

  it.each(CASOS)('%s · prendido con la v1: el texto de develop', async (_n, f, develop) => {
    mockListos = true
    mockV2.mockResolvedValue(null)
    await expect(f()).resolves.toBe(develop)
  })

  it.each(CASOS)('%s · prendido con una v2: el plan que la compra le vendería a ese negocio', async (_n, f, _d, conPlan) => {
    mockListos = true
    await expect(f()).resolves.toMatch(conPlan)
    expect(mockSirve).toHaveBeenCalledWith(expect.anything(), V, expect.any(Function))
  })

  it.each(CASOS)('%s · prendido con una v2 que no le vende ninguno: «Escríbenos»', async (_n, f, _d, _c, escribenos) => {
    mockListos = true
    mockSirve.mockResolvedValue(null)
    await expect(f()).resolves.toMatch(escribenos)
  })

  it.each(CASOS)('%s · prendido con una v2 donde ningún plan en venta la trae: ya no se incluye', async (_n, f, _d, _c, _e, retirada) => {
    mockListos = true
    mockV2.mockResolvedValue(v2([]))
    await expect(f()).resolves.toMatch(retirada)
  })

  it('pago al personal sin una sede (la organización): con planes libres no nombra un plan; apagado, el de develop', async () => {
    await expect(comoSeConsigueElPlan()).resolves.toBe('viene en el plan Pro o se contrata suelto por sucursal')
    mockListos = true
    await expect(comoSeConsigueElPlan()).resolves.toBe('viene en los planes de pago o se contrata suelto por sucursal')
    mockV2.mockResolvedValue(null)
    await expect(comoSeConsigueElPlan()).resolves.toBe('viene en el plan Pro o se contrata suelto por sucursal')
  })
})
