/**
 * Planes editables (B4, Task 1): UNA lectura pública de los planes pagados. Sólo campos públicos (sin `stripePriceId` ni
 * nombre de producto de Stripe) y `offerVersion` sólo si la vigente la publicó el editor (número 2 o más).
 */
import { createHash } from 'crypto'
import { prismaMock } from '@tests/__helpers__/setup'
import { definicionDePrueba, definicionV2DePrueba, idsDeLaVersion, punteroA, versionUno } from '@tests/__helpers__/planOfferFixtures'
import { REPARTO_V1 } from '@/services/access/repartoDePlanes'
import { planesPublicos } from '@/services/billing/planesPublicos'

const pointer = prismaMock.planOfferPointer.findUnique as jest.Mock

beforeEach(() => {
  pointer.mockReset().mockResolvedValue(null)
})

describe('planesPublicos', () => {
  it('sin puntero: el respaldo de hoy y offerVersion null', async () => {
    const r = await planesPublicos()
    expect(r.offerVersion).toBeNull()
    expect(r.FREE).toEqual({ displayName: 'Gratis', features: [] })
    expect(r.PRO).toEqual({
      features: [...REPARTO_V1.PRO],
      displayName: 'Pro',
      onSale: true,
      requiresCard: true,
      trialDays: 30,
      monthly: { netCents: 99900, grossCents: 115884 },
      annual: { netCents: 999000, grossCents: 1158840 },
    })
    expect(r.PREMIUM.monthly.netCents).toBe(169900)
  })

  it('con la v1: igual que el respaldo y offerVersion null', async () => {
    pointer.mockResolvedValue(punteroA('ver_v1', 1, versionUno()))
    const r = await planesPublicos()
    expect(r.offerVersion).toBeNull()
    expect(r.PRO.monthly).toEqual({ netCents: 99900, grossCents: 115884 })
    expect(r.PRO.trialDays).toBe(30)
    expect(r.PRO.requiresCard).toBe(true)
  })

  it('con la v2 del editor: sus valores, offerVersion 2 y sin datos de Stripe', async () => {
    const def = definicionDePrueba({
      ids: idsDeLaVersion('v2'),
      nombres: { PRO: 'Plus' },
      productos: { PRO: 'Avoqado Plus' },
      netos: { 'PRO:monthly': 79900, 'PRO:annual': 850000 },
      planes: { PRO: { trialDays: 14, requiresCard: false }, PREMIUM: { onSale: false } },
    })
    pointer.mockResolvedValue(punteroA('ver_v2', 2, def))
    const r = await planesPublicos()
    expect(r.offerVersion).toBe(2)
    expect(r.PRO).toMatchObject({
      displayName: 'Plus',
      trialDays: 14,
      requiresCard: false,
      onSale: true,
      monthly: { netCents: 79900, grossCents: 92684 },
      annual: { netCents: 850000, grossCents: 986000 },
    })
    expect(r.PREMIUM.onSale).toBe(false)
    const json = JSON.stringify(r)
    expect(json).not.toContain('stripePriceId')
    expect(json).not.toContain('stripeProductName')
    expect(json).not.toContain('price_v2')
    expect(json).not.toContain('Avoqado Plus')
  })

  it('Planes libres: con una v2 publicada, FREE/PRO/PREMIUM salen con la misma forma y el plan nuevo no aparece', async () => {
    const d = definicionV2DePrueba()
    d.planes[3].estado = 'OCULTO'
    pointer.mockResolvedValue(punteroA('ver_v4', 4, d))
    const r = await planesPublicos()
    expect(r.offerVersion).toBe(4)
    expect(r.FREE).toEqual({ displayName: 'Gratis', features: [] })
    expect(r.PRO).toEqual({
      features: [...REPARTO_V1.PRO],
      displayName: 'Pro',
      onSale: true,
      requiresCard: true,
      trialDays: 30,
      monthly: { netCents: 99900, grossCents: 115884 },
      annual: { netCents: 999000, grossCents: 1158840 },
    })
    expect(r.PREMIUM.onSale).toBe(false)
    expect(Object.keys(r)).not.toContain('BASICO_2')
    expect(JSON.stringify(r)).not.toContain('price_v2')
  })

  it('con la vigente dañada: rechaza con PLAN_NOT_CONFIGURED', async () => {
    pointer.mockResolvedValue(punteroA('ver_v1', 1, { schemaVersion: 1 }))
    await expect(planesPublicos()).rejects.toMatchObject({ code: 'PLAN_NOT_CONFIGURED' })
  })

  describe('B4 (final, S4): una v2 dañada', () => {
    const v2 = (ids: Record<string, string>, planes: Record<string, object> = {}) =>
      pointer.mockResolvedValue(punteroA('ver_v2', 2, definicionDePrueba({ ids, planes })))

    it('v2 con un plan EN VENTA sin el precio de una periodicidad → 503 PLAN_NOT_CONFIGURED', async () => {
      const sinUno: Record<string, string> = { ...idsDeLaVersion('v2') }
      delete sinUno['PRO:annual']
      v2(sinUno)
      await expect(planesPublicos()).rejects.toMatchObject({ code: 'PLAN_NOT_CONFIGURED', statusCode: 503 })
    })

    it('v2 con el plan FUERA de venta y sin ids → 200 (es una versión válida)', async () => {
      const sinPremium: Record<string, string> = { ...idsDeLaVersion('v2') }
      delete sinPremium['PREMIUM:monthly']
      delete sinPremium['PREMIUM:annual']
      v2(sinPremium, { PREMIUM: { onSale: false } })
      const r = await planesPublicos()
      expect(r.offerVersion).toBe(2)
      expect(r.PREMIUM.onSale).toBe(false)
    })

    it('v1 con ids en null → 200, como hoy', async () => {
      pointer.mockResolvedValue(punteroA('ver_v1', 1, definicionDePrueba()))
      const r = await planesPublicos()
      expect(r.offerVersion).toBeNull()
    })
  })
})

describe('A7: planes libres en la respuesta pública', () => {
  // La huella (sha256) del JSON de hoy, tomada con el código de antes de A7: con la v1 la respuesta no cambia ni un byte.
  // Se volvió a tomar en hz:abdd85a0:D2 (fase 2): CASH_RECONCILIATION se llama «Conteo de efectivo en cada corte», como en el panel. Y en hz:957077e6:D1: «Delivery (Rappi)».
  const huella = (x: unknown) => createHash('sha256').update(JSON.stringify(x)).digest('hex')
  const HUELLA_DEL_RESPALDO = '6c2c654423a6136ec4a3c421495a78b6bb0416f7e879addcdd7055207d2abeaa'
  const HUELLA_DE_LA_V1_DEL_EDITOR = 'a3db7717fdbc027aac94ecb004fbf4dd2de944a047036b321552dfe03fed11cc'

  it('🔴 con la v1 (o sin versiones) la respuesta es idéntica byte a byte a la de hoy, y no trae `planes`', async () => {
    const respaldo = await planesPublicos()
    expect(huella(respaldo)).toBe(HUELLA_DEL_RESPALDO)
    expect(respaldo).not.toHaveProperty('planes')
    pointer.mockResolvedValue(punteroA('ver_v1', 1, versionUno()))
    expect(huella(await planesPublicos())).toBe(HUELLA_DEL_RESPALDO)
    // Con liga y la v1: nada cambia (no hay planes ocultos).
    expect(huella(await planesPublicos(undefined, { liga: 'cualquier_liga_000000' }))).toBe(HUELLA_DEL_RESPALDO)
    // Una versión del editor en forma v1 (número 2, Pro a otro precio): su respuesta de hoy, sin `planes`.
    pointer.mockResolvedValue(punteroA('ver_v2', 2, definicionDePrueba({ ids: idsDeLaVersion('v2'), netos: { 'PRO:monthly': 79900 } })))
    const v1DelEditor = await planesPublicos()
    expect(huella(v1DelEditor)).toBe(HUELLA_DE_LA_V1_DEL_EDITOR)
    expect(v1DelEditor).not.toHaveProperty('planes')
  })

  it('con una v2: FREE/PRO/PREMIUM idénticos a los de hoy y `planes` en orden de rango, con BASICO_2 entre FREE y PRO', async () => {
    const hoy = await planesPublicos()
    pointer.mockResolvedValue(punteroA('ver_v4', 4, definicionV2DePrueba()))
    const r = await planesPublicos()
    expect({ FREE: r.FREE, PRO: r.PRO, PREMIUM: r.PREMIUM }).toEqual({ FREE: hoy.FREE, PRO: hoy.PRO, PREMIUM: hoy.PREMIUM })
    expect(r.planes?.map(p => p.id)).toEqual(['FREE', 'BASICO_2', 'PRO', 'PREMIUM'])
    expect(r.planes?.[0]).toEqual({
      id: 'FREE',
      displayName: 'Gratis',
      rango: 0,
      features: [],
      usuarios: 2,
      monthly: null,
      annual: null,
      requiresCard: false,
      trialDays: null,
    })
    expect(r.planes?.[1]).toEqual({
      id: 'BASICO_2',
      displayName: 'Básico',
      rango: 1,
      features: ['LOYALTY_PROGRAM', 'RESERVATIONS'],
      usuarios: 3,
      monthly: { netCents: 49900, grossCents: 57884 },
      annual: { netCents: 499000, grossCents: 578840 },
      requiresCard: false,
      trialDays: 30,
    })
    const json = JSON.stringify(r)
    expect(json).not.toContain('stripePriceId')
    expect(json).not.toContain('price_v2')
    expect(json).not.toContain('stripeProductName')
    expect(json).not.toContain('ligaToken')
  })

  it('un plan OCULTO sale sólo con SU liga (una rotada no); uno RETIRADO nunca', async () => {
    const d = definicionV2DePrueba()
    d.planes[1].estado = 'OCULTO'
    d.planes[1].ligaToken = 'liga_del_basico_aaaaaa'
    d.planes[3].estado = 'RETIRADO'
    pointer.mockResolvedValue(punteroA('ver_v5', 5, d))
    expect((await planesPublicos()).planes?.map(p => p.id)).toEqual(['FREE', 'PRO'])
    expect((await planesPublicos(undefined, { liga: 'liga_rotada_0000000000' })).planes?.map(p => p.id)).toEqual(['FREE', 'PRO'])
    const conLiga = await planesPublicos(undefined, { liga: 'liga_del_basico_aaaaaa' })
    expect(conLiga.planes?.map(p => p.id)).toEqual(['FREE', 'BASICO_2', 'PRO'])
    expect(JSON.stringify(conLiga)).not.toContain('liga_del_basico_aaaaaa')
    // PREMIUM retirado sigue en su llave de siempre (onSale false): las apps de hoy la exigen.
    expect(conLiga.PREMIUM.onSale).toBe(false)
  })
})
