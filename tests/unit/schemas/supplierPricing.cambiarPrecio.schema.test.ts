/** Codex r1 #9 (hz:b3f543f2:D2): cambiar el precio vale desde ahora y sin fecha final; `null` = «no tenía precio». */
import { CreateSupplierPricingSchema } from '../../../src/schemas/dashboard/inventory.schema'

const params = { venueId: 'cmtwfpana001ic996lz8q2uuq', supplierId: 'cmxjo3r260000u2gt83p4409v' }
const body = (extra: Record<string, unknown>) => ({
  rawMaterialId: 'cmtwfpbr900tic996wmtdzb5t',
  pricePerUnit: 30,
  unit: 'KILOGRAM',
  effectiveFrom: '2026-12-11T18:00:00.000Z',
  ...extra,
})
const valida = (extra: Record<string, unknown>) => CreateSupplierPricingSchema.safeParse({ params, body: body(extra) }).success

describe('CreateSupplierPricingSchema · cambiar el precio', () => {
  it('acepta la tarifa vista o null («no tenía»)', () => {
    expect(valida({ replacesPricingId: 'cmxjo3r270001u2gtdp6pevej' })).toBe(true)
    expect(valida({ replacesPricingId: null })).toBe(true)
  })
  it('🔴 #9: con replacesPricingId no admite fecha final', () => {
    expect(valida({ replacesPricingId: 'cmxjo3r270001u2gtdp6pevej', effectiveTo: '2026-12-11T19:00:00.000Z' })).toBe(false)
    expect(valida({ replacesPricingId: null, effectiveTo: '2026-12-11T19:00:00.000Z' })).toBe(false)
  })
  it('no junta onlyIfMissing con replacesPricingId, tampoco con null', () => {
    expect(valida({ onlyIfMissing: true, replacesPricingId: null })).toBe(false)
  })
})
