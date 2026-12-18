jest.mock('@/services/dashboard/creditPack.public.service', () => ({
  __esModule: true,
  createKioskPackCheckout: jest.fn(async () => ({ url: 'https://checkout.stripe.com/cs_1', sessionId: 'cs_1', expiresAt: null })),
}))

import { kioskPackCheckout } from '@/controllers/kiosk/kioskCheckIn.controller'
import { createKioskPackCheckout } from '@/services/dashboard/creditPack.public.service'

/** hz:79185340:D6 — el kiosco manda lo que enseñó, ahora también «desde la primera clase». */
async function call(body: unknown) {
  const req: any = { params: { venueId: 'venue-1' }, body, headers: {}, authContext: { venueId: 'venue-1' } }
  const res: any = { setHeader: jest.fn(), json: jest.fn() }
  const next = jest.fn()
  await kioskPackCheckout(req, res, next)
  return { res, err: next.mock.calls[0]?.[0] }
}
const BASE = { packId: 'p1', phone: '+525511111111' }

beforeEach(() => (createKioskPackCheckout as jest.Mock).mockClear())

describe('POST …/kiosk/pack-checkout · shown (hz:79185340:D6)', () => {
  it('pasa startsOnFirstClass al servicio', async () => {
    const { err } = await call({ ...BASE, shown: { priceCents: 150000, validityDays: 30, startsOnFirstClass: true } })
    expect(err).toBeUndefined()
    expect(createKioskPackCheckout).toHaveBeenCalledWith({
      venueId: 'venue-1',
      packId: 'p1',
      phone: '+525511111111',
      shown: { priceCents: 150000, validityDays: 30, startsOnFirstClass: true },
    })
  })

  it('kiosco anterior (sin startsOnFirstClass, o sin shown) → como hoy', async () => {
    await call({ ...BASE, shown: { priceCents: 150000, validityDays: 30 } })
    await call(BASE)
    expect((createKioskPackCheckout as jest.Mock).mock.calls.map(c => c[0].shown)).toEqual([
      { priceCents: 150000, validityDays: 30 },
      undefined,
    ])
  })

  it.each([
    ['startsOnFirstClass que no es sí o no', { priceCents: 150000, validityDays: 30, startsOnFirstClass: 'si' }],
    ['sin precio', { validityDays: 30 }],
  ])('shown mal formado (%s) → 400 sin llegar al servicio', async (_que, shown) => {
    const { err } = await call({ ...BASE, shown })
    expect(err).toMatchObject({ statusCode: 400 })
    expect(createKioskPackCheckout).not.toHaveBeenCalled()
  })
})
