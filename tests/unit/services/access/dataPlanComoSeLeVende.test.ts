/**
 * Ola r5 (E, coherencia r3 #4): en `data.plan` (las apps y sus candados «Sube a…»), con un contrato nuevo y el interruptor prendido,
 * «qué plan trae cada función» es el que la compra le vendería a ESTE negocio (`planesComoSeLeVenden`). Apagado, o sin contrato nuevo,
 * los EN_VENTA de la vigente, como antes, y sin preguntar.
 */
import { prismaMock } from '@tests/__helpers__/setup'
import { definicionV2DePrueba } from '@tests/__helpers__/planOfferFixtures'
import type { PlanQueManda } from '@/services/planesLibres/planQueManda'

const mockNuevos = jest.fn()
jest.mock('@/services/planesLibres/planQueManda', () => ({
  ...jest.requireActual('@/services/planesLibres/planQueManda'),
  contratosNuevosQueMandan: (...a: unknown[]) => mockNuevos(...a),
}))
const mockComoSeLeVenden = jest.fn()
jest.mock('@/services/planesLibres/planQueLeSirve', () => ({
  planesComoSeLeVenden: (...a: unknown[]) => mockComoSeLeVenden(...a),
}))
const CODIGO = 'INVENTORY_TRACKING'
const mockVigente = { number: 9, versionId: 'v9', respaldo: false, definition: definicionV2DePrueba() }
jest.mock('@/services/billing/nombresDeLosPlanes', () => ({
  ...jest.requireActual('@/services/billing/nombresDeLosPlanes'),
  nombresYVigenteV2: async () => ({ nombres: { FREE: 'Gratis', PRO: 'Pro', PREMIUM: 'Premium' }, v2: mockVigente }),
}))
let mockListos = true
jest.mock('@/services/billing/planesLibresListos', () => ({
  ...jest.requireActual('@/services/billing/planesLibresListos'),
  get PLANES_LIBRES_LISTOS() {
    return mockListos
  },
}))
jest.mock('@/services/stripe.service')

import { getVenuePlanInfo } from '@/services/access/basePlan.service'

const V = 'cvenue000000000000000000a'
const ganador = { fuente: 'HIBRIDO', planId: 'BASICO_2', planName: 'Básico', featureCodes: ['LOYALTY_PROGRAM'] } as unknown as PlanQueManda
const noExento = { id: V, seatCapExempt: false, organization: { seatCapExempt: false }, status: 'ACTIVE' }

beforeEach(() => {
  mockListos = true
  // La vigente: el Básico ya trae la función (su versión, la del contrato, no).
  mockVigente.definition = definicionV2DePrueba()
  mockVigente.definition.planes.find(p => p.id === 'BASICO_2')!.features.push(CODIGO)
  const suBasico = definicionV2DePrueba().planes.find(p => p.id === 'BASICO_2')!
  mockComoSeLeVenden
    .mockReset()
    .mockResolvedValue(mockVigente.definition.planes.filter(p => p.rango > 0).map(p => (p.id === 'BASICO_2' ? suBasico : p)))
  mockNuevos.mockReset().mockImplementation(async () => new Map([[V, ganador]]))
  prismaMock.venue.findUnique.mockResolvedValue({ ...noExento, conContratosNuevos: true } as never)
  prismaMock.venueFeature.findMany.mockResolvedValue([])
  prismaMock.hybridContract.findMany.mockResolvedValue([])
  prismaMock.capabilityGrant.findFirst.mockResolvedValue(null as never)
})

it('con un contrato nuevo: la función la trae el siguiente plan que se le vende que sí la trae (nunca su mismo Básico de una versión sin ella)', async () => {
  const info = await getVenuePlanInfo(V)
  expect(mockComoSeLeVenden).toHaveBeenCalledWith(mockVigente, V)
  // En la escalera de prueba, la función sólo la trae Premium fuera del Básico de la vigente.
  expect(info.planFeaturePlans?.[CODIGO]).toBe('PREMIUM')
})

it('con el interruptor apagado: la vigente, como antes (Básico), sin preguntar', async () => {
  mockListos = false
  const info = await getVenuePlanInfo(V)
  expect(mockComoSeLeVenden).not.toHaveBeenCalled()
  expect(info.planFeaturePlans?.[CODIGO]).toBe('BASICO_2')
})

it('sin contrato nuevo: la vigente, sin preguntar', async () => {
  mockNuevos.mockImplementation(async () => new Map())
  const info = await getVenuePlanInfo(V)
  expect(mockComoSeLeVenden).not.toHaveBeenCalled()
  expect(info.planFeaturePlans?.[CODIGO]).toBe('BASICO_2')
})
