/** Planes editables B4, Task 3: GET /plan pasa su decisión de la versión (la que ya leyó) a `getPlanStateYSuscripcion`. */
const mockVersion = jest.fn()
jest.mock('@/services/billing/cotizacionDeLaOferta', () => ({
  versionDeTuPlanSinRomper: (...a: unknown[]) => mockVersion(...a),
  cotizacionDeTuPlanSinRomper: jest.fn().mockResolvedValue(null),
}))
const mockPlan = jest.fn()
jest.mock('@/services/dashboard/planState.service', () => ({
  ...jest.requireActual('@/services/dashboard/planState.service'),
  getPlanStateYSuscripcion: (...a: unknown[]) => mockPlan(...a),
}))
import { getVenuePlan } from '@/controllers/dashboard/venue.dashboard.controller'
import { definicionDePrueba, definicionV2DePrueba } from '@tests/__helpers__/planOfferFixtures'

const llamar = async () => {
  const res: Record<string, jest.Mock> = {}
  res.status = jest.fn(() => res)
  res.json = jest.fn(() => res)
  await getVenuePlan({ params: { venueId: 'v1' } } as never, res as never, jest.fn())
  return res
}

beforeEach(() => {
  mockPlan.mockReset().mockResolvedValue({ planState: { basicOffer: null }, suscripcion: null })
})

describe('getVenuePlan · conVersionDelEditor', () => {
  it('con la versión (o una ilegible del editor) → true', async () => {
    mockVersion.mockResolvedValue({ vigente: { number: 2 }, delEditor: true })
    await llamar()
    expect(mockPlan.mock.calls[0][1]).toMatchObject({ conVersionDelEditor: true })
    mockPlan.mockClear()
    mockVersion.mockResolvedValue({ vigente: null, delEditor: true })
    await llamar()
    expect(mockPlan.mock.calls[0][1]).toMatchObject({ conVersionDelEditor: true })
  })

  // Planes libres E9: «Tu plan» pide la tarjeta guardada, los avisos de pago y sus botones; los demás lectores del estado no.
  it('siempre pide los botones de «Tu plan» (conBotones)', async () => {
    mockVersion.mockResolvedValue({ vigente: null, delEditor: false })
    await llamar()
    expect(mockPlan.mock.calls[0][1]).toMatchObject({ conBotones: true, degradar: true })
  })

  it('sin versión del editor → false (lo de hoy, sin leer otra vez)', async () => {
    mockVersion.mockResolvedValue({ vigente: null, delEditor: false })
    await llamar()
    expect(mockPlan.mock.calls[0][1]).toMatchObject({ conVersionDelEditor: false })
  })
})

describe('getVenuePlan · A7: el plan de una v2, de la MISMA lectura de la oferta', () => {
  const estado = { planTier: 'PREMIUM', planName: 'Plan Avoqado Premium', basicOffer: null }
  beforeEach(() => mockPlan.mockResolvedValue({ planState: estado, suscripcion: null }))

  it('con una v2 vigente: planId y planName de la vigente', async () => {
    const d = definicionV2DePrueba()
    d.planes[3].displayName = 'Premium Total'
    mockVersion.mockResolvedValue({ vigente: { number: 4, definition: d }, delEditor: true })
    const data = (await llamar()).json.mock.calls[0][0].data
    expect(data).toMatchObject({ planTier: 'PREMIUM', planId: 'PREMIUM', planName: 'Premium Total' })
  })

  it('con la v1 (o sin vigente legible) la respuesta es la de hoy, sin planId', async () => {
    mockVersion.mockResolvedValue({ vigente: { number: 3, definition: definicionDePrueba() }, delEditor: true })
    expect((await llamar()).json.mock.calls[0][0].data).toEqual(estado)
    mockVersion.mockResolvedValue({ vigente: null, delEditor: true })
    expect((await llamar()).json.mock.calls[0][0].data).toEqual(estado)
  })
})
