import { Request, Response, NextFunction } from 'express'

const mockNegocio = jest.fn()
jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: { venue: { findFirst: (...a: unknown[]) => mockNegocio(...a) } },
}))
jest.mock('@/services/dashboard/creditPack.public.service', () => ({
  createCheckoutSession: jest
    .fn()
    .mockResolvedValue({ checkoutUrl: 'https://checkout.stripe.com/cs_1', sessionId: 'cs_1', expiresAt: null }),
}))

import { createCheckout } from '@/controllers/public/creditPack.public.controller'
import { createCheckoutSession } from '@/services/dashboard/creditPack.public.service'

/**
 * D655: «Comprar» en «Mi cuenta» no hacía nada a quien entró con Google: no tiene teléfono, la tienda manda
 * `phone: ''` y el esquema lo rechazaba («El teléfono es requerido»). Con sesión, la compra va por su id.
 */
const negocio = (website: string | null) => mockNegocio.mockResolvedValue({ id: 'v1', name: 'Estudio', slug: 'estudio', website })
beforeEach(() => negocio('https://estudio.mx'))

async function comprar(body: Record<string, unknown>, customerId?: string) {
  const req = {
    params: { venueSlug: 'estudio', packId: 'p1' },
    body: { successUrl: 'https://estudio.mx/ok', cancelUrl: 'https://estudio.mx/no', ...body },
    ...(customerId ? { customerAuth: { customerId } } : {}),
  } as unknown as Request
  const res = { json: jest.fn() } as unknown as Response
  const next = jest.fn() as NextFunction
  await createCheckout(req, res, next)
  return { res, next }
}

describe('createCheckout — teléfono (D655)', () => {
  beforeEach(() => jest.clearAllMocks())

  it('con sesión y sin teléfono: crea el pago a nombre de la clienta de la sesión', async () => {
    const { res, next } = await comprar({ email: 'jose@x.com', phone: '' }, 'c_sesion')
    expect(next).not.toHaveBeenCalled()
    expect(createCheckoutSession).toHaveBeenCalledWith('v1', 'p1', 'jose@x.com', '', 'https://estudio.mx/ok', 'https://estudio.mx/no', {
      customerId: 'c_sesion',
    })
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ checkoutUrl: 'https://checkout.stripe.com/cs_1' }))
  })

  it('invitada sin teléfono: «El teléfono es requerido» y no se toca Stripe', async () => {
    for (const phone of [undefined, '']) {
      const { next } = await comprar({ email: 'maria@x.com', ...(phone === undefined ? {} : { phone }) })
      expect((next as jest.Mock).mock.calls[0][0]).toEqual(
        expect.objectContaining({ message: 'El teléfono es requerido', statusCode: 400 }),
      )
    }
    expect(createCheckoutSession).not.toHaveBeenCalled()
  })

  it('invitada con teléfono: sigue como siempre', async () => {
    const { next } = await comprar({ phone: '+525511111111' })
    expect(next).not.toHaveBeenCalled()
    expect(createCheckoutSession).toHaveBeenCalledWith(
      'v1',
      'p1',
      undefined,
      '+525511111111',
      'https://estudio.mx/ok',
      'https://estudio.mx/no',
      {
        customerId: null,
      },
    )
  })
})

describe('createCheckout — lo que la página enseñó (hz:79185340:D6)', () => {
  beforeEach(() => jest.clearAllMocks())

  it('pasa shown (con startsOnFirstClass) al mismo cotejo del kiosco', async () => {
    const shown = { priceCents: 100000, validityDays: 30, startsOnFirstClass: true }
    const { next } = await comprar({ phone: '+525511111111', shown })
    expect(next).not.toHaveBeenCalled()
    expect(createCheckoutSession).toHaveBeenCalledWith(
      'v1',
      'p1',
      undefined,
      '+525511111111',
      'https://estudio.mx/ok',
      'https://estudio.mx/no',
      {
        customerId: null,
        shown,
      },
    )
  })
})

describe('createCheckout — a dónde regresa después de pagar (hz:0f02ba7c:D10)', () => {
  beforeEach(() => jest.clearAllMocks())

  const regresos = async (website: string | null, successUrl: string, cancelUrl: string) => {
    negocio(website)
    const { next } = await comprar({ phone: '+525511111111', successUrl, cancelUrl })
    expect(next).not.toHaveBeenCalled()
    return (createCheckoutSession as jest.Mock).mock.calls[0].slice(4, 6)
  }
  // La de pruebas; en producción es book.avoqado.io (`bookingPublicUrl`).
  const GENERAL = ['http://localhost:5174/estudio?avq_credits=success', 'http://localhost:5174/estudio?avq_credits=cancel']

  it('lee el «Sitio web» del negocio', async () => {
    await comprar({ phone: '+525511111111' })
    expect(mockNegocio).toHaveBeenCalledWith(expect.objectContaining({ select: expect.objectContaining({ website: true }) }))
  })

  it.each([
    ['otro sitio', 'https://estudio.mx', 'https://estudio.mx.trampa.test/ok'],
    ['el negocio no tiene sitio', null, 'https://loquesea.test/ok'],
    ['una dirección que no es web', 'https://estudio.mx', 'javascript:alert(1)'],
  ])('%s: la compra sigue y regresa a la página general con su aviso', async (_caso, website, url) => {
    expect(await regresos(website, url, url)).toEqual(GENERAL)
  })

  it.each([
    ['su sitio, escrito sin https y sin www', 'estudio.mx', 'https://www.estudio.mx/clases?avq_credits=success#x'],
    ['la página general', null, 'https://book.avoqado.io/estudio/classes?avq_credits=success'],
  ])('%s: regresa a donde estaba, tal cual', async (_caso, website, url) => {
    expect(await regresos(website, url, url)).toEqual([url, url])
  })

  it('cada dirección se revisa por su cuenta', async () => {
    expect(await regresos('estudio.mx', 'https://estudio.mx/a', 'https://trampa.test/')).toEqual(['https://estudio.mx/a', GENERAL[1]])
  })
})
