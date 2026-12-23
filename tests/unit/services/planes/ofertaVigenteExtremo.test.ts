/**
 * Planes editables F2 (Task 11, ronda de arreglo 1): las salidas de la vigente de punta a punta, con una v3 simulada
 * (RESERVATIONS en Gratis, PROMOTIONS fuera de Pro, DEVICE_MENUS en ningún plan), sin llamar a los ayudantes puros.
 */
let repartoActual: any
jest.mock('@/services/access/repartosDeLaOferta', () => ({
  ...jest.requireActual('@/services/access/repartosDeLaOferta'),
  repartoDeLaVigente: async () => repartoActual,
  repartosPublicados: async () => ({ vigente: 3, versiones: [{ numero: 3, publicadaEn: null, reparto: repartoActual }] }),
}))
import express from 'express'
import request from 'supertest'
import { prismaMock } from '@tests/__helpers__/setup'
import { definicionDePrueba, definicionV2DePrueba, idsDeLaVersion, punteroA } from '@tests/__helpers__/planOfferFixtures'
import { REPARTO_V1 } from '@/services/access/repartoDePlanes'
import { getVenuePlanInfo } from '@/services/access/basePlan.service'
import { listFeatureCatalogVigente } from '@/services/launchCampaigns/featureCatalog.service'
import { getFeatureCatalog } from '@/controllers/public/featureCatalog.public.controller'
import { planFingerprintPart, readVenuePlanSnapshot, resetVenuePlanSnapshotsForTests } from '@/services/customer-display/venuePlanSnapshot'

const sin = (l: readonly string[], ...c: string[]) => l.filter(x => !c.includes(x))
const V3 = {
  FREE: ['RESERVATIONS'],
  PRO: sin(REPARTO_V1.PRO, 'PROMOTIONS', 'DEVICE_MENUS'),
  PREMIUM: sin(REPARTO_V1.PREMIUM, 'DEVICE_MENUS'),
}
const pointer = prismaMock.planOfferPointer.findUnique as jest.Mock

function publicar(nombrePro: string) {
  const base = definicionDePrueba({ ids: idsDeLaVersion('v3'), nombres: { PRO: nombrePro } })
  pointer.mockResolvedValue(
    punteroA('ver_v3', 3, {
      ...base,
      FREE: { ...base.FREE, features: V3.FREE },
      PRO: { ...base.PRO, features: V3.PRO },
      PREMIUM: { ...base.PREMIUM, features: V3.PREMIUM },
    }),
  )
}

beforeEach(() => {
  repartoActual = V3
  resetVenuePlanSnapshotsForTests()
  publicar('Pro')
  ;(prismaMock.venue.findUnique as jest.Mock).mockResolvedValue({ seatCapExempt: false, status: 'ACTIVE' })
})

describe('Task 11 · de punta a punta con la v3', () => {
  it('getVenuePlanInfo: planFeatureTiers y planNames salen de la vigente', async () => {
    const info = await getVenuePlanInfo('venue-x')
    expect(info.planFeatureTiers!.DEVICE_MENUS).toBe('NONE')
    expect(info.planFeatureTiers!.RESERVATIONS).toBe('FREE')
    expect(info.planFeatureTiers!.PROMOTIONS).toBe('PREMIUM')
    expect(info.planNames).toEqual({ FREE: 'Gratis', PRO: 'Pro', PREMIUM: 'Premium' })
  })

  it('la huella del poll, por el snapshot real, cambia con planNames.PRO y no cambia si nada cambia', async () => {
    const huella = async () => {
      resetVenuePlanSnapshotsForTests()
      return JSON.stringify(planFingerprintPart(await readVenuePlanSnapshot('venue-x')))
    }
    const a = await huella()
    expect(await huella()).toBe(a)
    publicar('Plus')
    const b = await huella()
    expect(b).not.toBe(a)
    expect(b).toContain('Plus')
  })

  it('listFeatureCatalogVigente y el controlador dan los planes mínimos de la v3', async () => {
    const tier = (items: any[], c: string) => items.find(e => e.featureCode === c).minimumTier
    const directo = await listFeatureCatalogVigente({ pageSize: 100 })
    expect(tier(directo.items, 'RESERVATIONS')).toBe('FREE')
    expect(tier(directo.items, 'PROMOTIONS')).toBe('PREMIUM')
    expect(tier(directo.items, 'DEVICE_MENUS')).toBeNull()
    const app = express()
    app.get('/c', getFeatureCatalog)
    const res = await request(app).get('/c?pageSize=100').expect(200)
    expect(tier(res.body.data.items, 'PROMOTIONS')).toBe('PREMIUM')
    expect(tier(res.body.data.items, 'DEVICE_MENUS')).toBeNull()
  })
})

describe('A7 · data.plan con una v2 vigente (campos opcionales, nunca se quita uno)', () => {
  it('con la v1 del editor (esta v3 en forma v1) no aparece ningún campo nuevo', async () => {
    const info = await getVenuePlanInfo('venue-x')
    for (const campo of ['planId', 'planName', 'planLadder', 'planFeaturePlans']) expect(info).not.toHaveProperty(campo)
  })

  it('con una v2: los campos de siempre siguen y se agregan planId, planName, planLadder y planFeaturePlans', async () => {
    const d = definicionV2DePrueba()
    d.planes[0].displayName = 'Inicial'
    pointer.mockResolvedValue(punteroA('ver_v4', 4, d))
    const info = await getVenuePlanInfo('venue-x')
    expect(info).toMatchObject({ tier: 'FREE', accessSchemaVersion: 1, planNames: { FREE: 'Inicial', PRO: 'Pro', PREMIUM: 'Premium' } })
    expect(info.planFeatureTiers).toBeDefined()
    expect(info.planId).toBe('FREE')
    expect(info.planName).toBe('Inicial')
    expect(info.planLadder!.map(p => p.id)).toEqual(['FREE', 'BASICO_2', 'PRO', 'PREMIUM'])
    expect(info.planFeaturePlans!.RESERVATIONS).toBe('BASICO_2')
  })

  it('r4 #1: con la v1 del editor lee el puntero de la oferta UNA vez, como en la base (el poll del POS no espera otra lectura)', async () => {
    for (const o of [{}, { esperarTodasLasRamas: true }]) {
      pointer.mockClear()
      await getVenuePlanInfo('venue-x', o)
      expect(pointer).toHaveBeenCalledTimes(1)
    }
  })

  it('r4 #1: con una v2 también UNA lectura, y los nombres y la escalera salen de esa misma lectura', async () => {
    const d = definicionV2DePrueba()
    d.planes[0].displayName = 'Inicial'
    pointer.mockClear().mockResolvedValueOnce(punteroA('ver_v4', 4, d))
    const info = await getVenuePlanInfo('venue-x')
    expect(pointer).toHaveBeenCalledTimes(1)
    expect(info.planNames!.FREE).toBe('Inicial')
    expect(info.planName).toBe('Inicial')
  })

  it('si la oferta no se puede leer, data.plan sale como hoy (sin los campos nuevos) y no truena', async () => {
    pointer.mockRejectedValue(new Error('base caída'))
    const info = await getVenuePlanInfo('venue-x')
    expect(info).not.toHaveProperty('planLadder')
    expect(info.tier).toBe('FREE')
  })
})
