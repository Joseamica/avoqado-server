/**
 * Planes libres A8: el NOMBRE visible de Pro y Premium en «Precios» sale de la vigente con una v2; con la v1 (o sin versión), «Pro» y
 * «Premium» de la constante. No se agregan filas de planes v2 (eso es de E2): el tablero sigue con las mismas llaves.
 */
import { definicionDePrueba, definicionV2DePrueba, idsDeLaVersion } from '@tests/__helpers__/planOfferFixtures'
import { prismaMock } from '../../../__helpers__/setup'

const mockVersion = jest.fn()
jest.mock('@/services/billing/planOffer', () => ({
  ...jest.requireActual('@/services/billing/planOffer'),
  versionQueCobra: () => mockVersion(),
}))

import { listPriceBoard } from '@/services/launchCampaigns/hybridListPrice.service'

const planes = async () => (await listPriceBoard()).filter(r => r.productKey.startsWith('PLAN:')).map(r => [r.productKey, r.name])
const vigente = (definition: unknown) => mockVersion.mockResolvedValue({ versionId: 'v', number: 4, definition, respaldo: false })

beforeEach(() => {
  mockVersion.mockResolvedValue(null)
  prismaMock.hybridCampaign.findMany.mockResolvedValue([] as any)
  prismaMock.hybridOfferPublication.findMany.mockResolvedValue([] as any)
  ;(prismaMock.$queryRaw as jest.Mock).mockResolvedValue([])
})

it('sin versión del editor, o con una v1: «Pro» y «Premium» como hoy', async () => {
  expect(await planes()).toEqual([
    ['PLAN:PRO', 'Pro'],
    ['PLAN:PREMIUM', 'Premium'],
  ])
  vigente(definicionDePrueba({ ids: idsDeLaVersion('v4') }))
  expect(await planes()).toEqual([
    ['PLAN:PRO', 'Pro'],
    ['PLAN:PREMIUM', 'Premium'],
  ])
})

it('con una v2 que los renombra, el tablero dice los nombres de la versión y no agrega filas', async () => {
  const d = definicionV2DePrueba()
  d.planes.find(p => p.id === 'PRO')!.displayName = 'Pro Plus'
  d.planes.find(p => p.id === 'PREMIUM')!.displayName = 'Total'
  vigente(d)
  expect(await planes()).toEqual([
    ['PLAN:PRO', 'Pro Plus'],
    ['PLAN:PREMIUM', 'Total'],
  ])
  expect((await listPriceBoard()).some(r => r.productKey.includes('BASICO'))).toBe(false)
})
