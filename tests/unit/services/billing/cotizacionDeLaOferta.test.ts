import { prismaMock } from '@tests/__helpers__/setup'
import { cotizacionDelAlta, exigirLaMismaOpcion, revisarLaOpcion } from '@/services/billing/cotizacionDeLaOferta'
import type { OfertaVigente } from '@/services/billing/planOffer'
import { aV2, type PlanOfferDefinitionV2 } from '@/services/billing/planOfferV2'
import { verificarCotizacion } from '@/services/billing/comprobanteDeCotizacion'
import { definicionDePrueba, definicionV2DePrueba, idsDeLaVersion, punteroA, versionUno } from '@tests/__helpers__/planOfferFixtures'

const ahora = new Date('2026-12-01T12:00:00Z')
const DIA = 86_400_000

const v2 = (opciones: Parameters<typeof definicionDePrueba>[0] = {}) =>
  definicionDePrueba({
    ids: idsDeLaVersion('v2'),
    netos: { 'PRO:monthly': 79900 },
    nombres: { FREE: 'Gratis 2', PRO: 'Pro 2', PREMIUM: 'Premium 2' },
    planes: { PRO: { requiresCard: false, trialDays: 14 }, PREMIUM: { trialDays: 0 } },
    ...opciones,
  })

beforeEach(() => {
  prismaMock.planOfferPointer.findUnique.mockReset().mockResolvedValue(null)
})

describe('cotizacionDelAlta', () => {
  it('sin versiones o con sólo la v1 → null y no firma nada', async () => {
    expect(await cotizacionDelAlta('o1', ahora)).toBeNull()
    prismaMock.planOfferPointer.findUnique.mockResolvedValue(punteroA('cv1', 1, versionUno()) as never)
    expect(await cotizacionDelAlta('o1', ahora)).toBeNull()
  })

  it('con la v2: versionNumber 2, nombres de la vigente, y un comprobante por plan y periodicidad que verifica con org:o1 y trae su precio y su fin de prueba', async () => {
    prismaMock.planOfferPointer.findUnique.mockResolvedValue(punteroA('cv2', 2, v2()) as never)
    const oferta = await cotizacionDelAlta('o1', ahora)
    expect(oferta).not.toBeNull()
    expect(oferta!.versionNumber).toBe(2)
    expect(oferta!.free).toEqual({ displayName: 'Gratis 2' })
    expect(oferta!.planes.PRO).toMatchObject({ displayName: 'Pro 2', onSale: true, requiresCard: false, trialDays: 14 })
    expect(oferta!.planes.PREMIUM).toMatchObject({ displayName: 'Premium 2', requiresCard: true, trialDays: 0 })

    const pro = oferta!.planes.PRO.monthly!
    const c = verificarCotizacion(pro.quoteToken, 'org:o1', ahora)
    expect(c).toMatchObject({ versionNumber: 2, tier: 'PRO', interval: 'monthly', precioCents: 92684, firstChargeCents: 0 })
    expect(c.trialEndsAt!.getTime()).toBe(ahora.getTime() + 14 * DIA)
    expect(pro).toMatchObject({
      precioCents: 92684,
      netCents: 79900,
      firstChargeCents: 0,
      trialEndsAt: new Date(ahora.getTime() + 14 * DIA).toISOString(),
    })

    for (const tier of ['PRO', 'PREMIUM'] as const) {
      for (const interval of ['monthly', 'annual'] as const) {
        const o = oferta!.planes[tier][interval]!
        expect(verificarCotizacion(o.quoteToken, 'org:o1', ahora)).toMatchObject({ tier, interval, versionNumber: 2 })
      }
    }
    const prem = oferta!.planes.PREMIUM.monthly!
    expect(prem).toMatchObject({ firstChargeCents: 197084, trialEndsAt: null })
    expect(() => verificarCotizacion(prem.quoteToken, 'org:otra', ahora)).toThrow()
  })

  it('un plan fuera de venta sale con monthly y annual en null', async () => {
    prismaMock.planOfferPointer.findUnique.mockResolvedValue(punteroA('cv2', 2, v2({ planes: { PREMIUM: { onSale: false } } })) as never)
    const oferta = await cotizacionDelAlta('o1', ahora)
    expect(oferta!.planes.PREMIUM).toMatchObject({ onSale: false, monthly: null, annual: null })
    expect(oferta!.planes.PRO.monthly).not.toBeNull()
  })

  it('Planes libres: con una v2 publicada cotiza Gratis, Pro y Premium por aV2; un Pro OCULTO no se ofrece', async () => {
    const d = definicionV2DePrueba()
    d.planes[2].estado = 'OCULTO'
    prismaMock.planOfferPointer.findUnique.mockResolvedValue(punteroA('cv4', 4, d) as never)
    const oferta = await cotizacionDelAlta('o1', ahora)
    expect(oferta!.versionNumber).toBe(4)
    expect(oferta!.free).toEqual({ displayName: 'Gratis' })
    expect(oferta!.planes.PRO).toMatchObject({ displayName: 'Pro', onSale: false, monthly: null, annual: null })
    expect(oferta!.planes.PREMIUM).toMatchObject({ displayName: 'Premium', onSale: true, requiresCard: true, trialDays: 30 })
    expect(verificarCotizacion(oferta!.planes.PREMIUM.monthly!.quoteToken, 'org:o1', ahora)).toMatchObject({
      versionNumber: 4,
      tier: 'PREMIUM',
      precioCents: 197084,
      firstChargeCents: 0,
    })
  })
})

describe('Planes libres (A1): la opción del checkout con una v2', () => {
  const oferta = (d: PlanOfferDefinitionV2): OfertaVigente => ({ number: 4, versionId: 'cv4', definition: d, v2: aV2(d), respaldo: false })
  /** Pro se llama «Pro Max» en la v2: el nombre del rechazo sólo puede salir de ella. */
  const v2ConPro = (estado: 'EN_VENTA' | 'OCULTO') => {
    const d = definicionV2DePrueba()
    Object.assign(d.planes[2], { displayName: 'Pro Max', estado })
    return oferta(d)
  }
  const fueraDeVenta = {
    statusCode: 409,
    code: 'PLAN_NOT_ON_SALE',
    message: 'El plan Pro Max ya no está a la venta. Elige otro plan. No se te cobró nada.',
    details: { tier: 'PRO' },
  }
  const hoy = { precioCents: 115884, firstChargeCents: 115884, trialEndsAt: null }

  it('revisarLaOpcion: Pro en venta → la opción de la v2 (price_v2_pro_m, 115884, se paga hoy); Pro OCULTO → PLAN_NOT_ON_SALE con el nombre de la v2', () => {
    const args = { comprobante: hoy, fila: null, tier: 'PRO' as const, interval: 'monthly' as const, ahora }
    expect(revisarLaOpcion({ version: v2ConPro('EN_VENTA'), ...args })).toEqual({
      opcion: expect.objectContaining({ priceId: 'price_v2_pro_m', precioCents: 115884, precioDe: 4 }),
      trialEnd: undefined,
    })
    expect(() => revisarLaOpcion({ version: v2ConPro('OCULTO'), ...args })).toThrow(expect.objectContaining(fueraDeVenta))
  })

  it('exigirLaMismaOpcion: Pro en venta pasa; Pro OCULTO → PLAN_NOT_ON_SALE con el nombre de la v2', async () => {
    prismaMock.venueFeature.findMany.mockResolvedValue([])
    const args = { venueId: 'v1', tier: 'PRO' as const, interval: 'monthly' as const, trialEnd: undefined }
    await expect(exigirLaMismaOpcion(prismaMock as never, { version: v2ConPro('EN_VENTA'), ...args })).resolves.toBeUndefined()
    await expect(exigirLaMismaOpcion(prismaMock as never, { version: v2ConPro('OCULTO'), ...args })).rejects.toMatchObject(fueraDeVenta)
  })
})
