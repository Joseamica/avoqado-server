/**
 * Planes editables F2 (Task 14, ruling de 12c): «Revisar oferta» de una promoción nueva de un plan enseña la composición de la
 * vigente (con la que se va a publicar), no la de la v1. Sin `reparto`, todo queda como hoy.
 */
import { REPARTO_V1, type RepartoDePlanes } from '@/services/access/repartoDePlanes'
import { previewHybridOffer } from '@/services/launchCampaigns/hybridOffer.service'
import { reviewHybridCampaignOffer } from '@/services/launchCampaigns/hybridCampaign.service'
import { repartoDeLaVigente } from '@/services/access/repartosDeLaOferta'

jest.mock('@/services/access/repartosDeLaOferta', () => ({ repartoDeLaVigente: jest.fn(), repartosPublicados: jest.fn() }))

const terms = { currency: 'MXN', interval: 'MONTHLY', price: 799, taxIncluded: true, promotionCycles: 3, renewal: { kind: 'SAME_PRICE' } }
const cuerpo = { offer: { schemaVersion: 1, kind: 'PLAN', planTier: 'PRO', terms }, catalog: { pageSize: 100 } }
const v3: RepartoDePlanes = {
  FREE: REPARTO_V1.FREE,
  PRO: REPARTO_V1.PRO.filter(c => c !== 'PROMOTIONS'),
  PREMIUM: REPARTO_V1.PREMIUM,
}
const codigos = (r: { catalog: { items: Array<{ featureCode: string | null }> } }) => r.catalog.items.map(i => i.featureCode)

describe('«Revisar oferta» de una promoción de plan', () => {
  it('previewHybridOffer sin reparto enseña la v1 (PROMOTIONS en Pro)', () => {
    expect(codigos(previewHybridOffer(cuerpo))).toContain('PROMOTIONS')
  })

  it('previewHybridOffer con la vigente v3 no lista PROMOTIONS en Pro', () => {
    expect(codigos(previewHybridOffer(cuerpo, v3))).not.toContain('PROMOTIONS')
  })

  it('reviewHybridCampaignOffer pasa el reparto de la vigente', async () => {
    ;(repartoDeLaVigente as jest.Mock).mockResolvedValue(v3)
    const r = await reviewHybridCampaignOffer(cuerpo, {})
    expect(codigos(r as never)).not.toContain('PROMOTIONS')
    expect(repartoDeLaVigente).toHaveBeenCalled()
  })
})
