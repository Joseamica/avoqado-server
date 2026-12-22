/**
 * Integración (base REAL desechable) — hz:cf6cbc51:D5: la ALUMNA compra en línea un paquete con un solo total para varias clases. Abre el
 * pago, y con esa MISMA metadata el aviso de Stripe le entrega UN saldo que sirve para todas, su recibo y su correo. Sólo Stripe y los envíos
 * se simulan.
 *
 * Lo que un mock no ve: las filas que quedan de verdad, y que un paquete normal deja las mismas que antes de que existiera esto.
 */
const mockSesiones = new Map<string, any>()
const mockCrear = jest.fn(async (pedido: any) => {
  const id = `cs_itest_enlinea_${Math.random().toString(36).slice(2, 12)}`
  mockSesiones.set(id, { id, url: `https://checkout.stripe.com/c/${id}`, ...pedido })
  return mockSesiones.get(id)
})
const mockLeer = jest.fn(async (id: string) => {
  const sesion = mockSesiones.get(id)
  return { ...sesion, payment_status: 'paid', amount_total: sesion.line_items[0].price_data.unit_amount, payment_intent: `pi_${id}` }
})
jest.mock('stripe', () => jest.fn(() => ({ checkout: { sessions: { create: mockCrear, retrieve: mockLeer } } })))
jest.mock('@/services/payments/ecommerceCapability', () => ({
  ...jest.requireActual('@/services/payments/ecommerceCapability'),
  resolveChargeableStripeMerchant: jest.fn(async () => ({
    id: 'ecm_itest_enlinea',
    platformFeeBps: 100,
    providerCredentials: { connectAccountId: 'acct_test' },
  })),
}))
jest.mock('@/services/superadmin/platformSettings.service', () => ({
  ...jest.requireActual('@/services/superadmin/platformSettings.service'),
  getVatRateBps: jest.fn(async () => 1600),
}))
const mockCorreo = jest.fn(async (..._datos: any[]) => true)
jest.mock('@/services/email.service', () => ({ __esModule: true, default: new Proxy({}, { get: () => mockCorreo }) }))
// 🔴 El servidor local manda WhatsApp DE VERDAD: siempre simulado.
jest.mock('@/services/whatsapp.service', () => ({ sendPurchaseConfirmationWhatsApp: jest.fn(async () => true) }))

import prisma from '@/utils/prismaClient'
import { clasesDe, OTRAS_IDS } from '@/services/credits/coberturaDelSaldo'
import {
  createCheckoutSession,
  CREDIT_PACK_ONLINE_LINE_MISSING,
  getKioskPackCheckoutStatus,
} from '@/services/dashboard/creditPack.public.service'
import { processStripeConnectWebhookEvent } from '@/services/payments/reservation-deposit-webhook.service'
import { sembrarEstudio } from './sembrarPaqueteEnTotal'

describe('D5 · comprar en línea un paquete para varias clases (integración, base real)', () => {
  let estudio: Awaited<ReturnType<typeof sembrarEstudio>>
  let seis: string[]
  let pack: string

  beforeEach(async () => {
    mockCorreo.mockClear()
    estudio = await sembrarEstudio('en-linea')
    seis = Object.values(estudio.clases).sort()
    pack = await estudio.paquete([{ cubre: Object.values(estudio.clases), quantity: 8 }])
  })
  afterEach(() => estudio.limpiar())
  afterAll(() => prisma.processedStripeEvent.deleteMany({ where: { stripeEventId: { startsWith: 'evt_cs_itest_enlinea_' } } }))

  /** Ana abre el pago; `mientras` paga, la DUEÑA mueve algo; y Stripe avisa DOS veces, con eventos distintos, como cuando reintenta. */
  async function comprar(packId = pack, mientras: () => Promise<unknown> = async () => {}) {
    const { venue, ana } = estudio
    const { sessionId } = await createCheckoutSession(venue.id, packId, ana.email, undefined, 'https://x.test/si', 'https://x.test/no', {
      customerId: ana.id,
    })
    await mientras()
    for (const vez of [1, 2]) {
      const data = { id: sessionId, payment_status: 'paid', metadata: { type: 'credit_pack_purchase' } }
      const evento = { id: `evt_${sessionId}_${vez}`, type: 'checkout.session.completed', account: 'acct_test', livemode: false, data }
      await processStripeConnectWebhookEvent(evento as any)
    }
    const compras = await prisma.creditPackPurchase.findMany({
      where: { venueId: venue.id },
      include: { itemBalances: { include: { ...OTRAS_IDS, transactions: true }, orderBy: { productId: 'asc' } } },
    })
    expect(compras).toHaveLength(1)
    return { sessionId, ...compras[0] }
  }

  /** Por saldo: con cuánto nació, cuánto le queda y para qué clases sirve. */
  const cubre = ({ itemBalances }: Awaited<ReturnType<typeof comprar>>) =>
    itemBalances.map(b => [b.originalQuantity, b.remainingQuantity, clasesDe(b).sort()])
  const casos = () => prisma.moneyAnomaly.findMany({ where: { venueId: estudio.venue.id } })

  it('un saldo de 8 que sirve para las 6, y el recibo y el correo las nombran', async () => {
    const compra = await comprar()

    expect(compra.customerId).toBe(estudio.ana.id)
    expect(cubre(compra)).toEqual([[8, 8, seis]])
    const name = 'Ashtanga, Hatha, Prenatal, Restaurativo, Vinyasa y Yin'
    const recibo = await getKioskPackCheckoutStatus({ venueId: estudio.venue.id, sessionId: compra.sessionId })
    expect(recibo.purchase).toMatchObject({ totalClasses: 8, items: [{ name, qty: 8, unlimited: false, unidad: 'clases' }] })
    expect(mockCorreo).toHaveBeenCalledTimes(1)
    expect(mockCorreo.mock.calls[0]).toEqual([estudio.ana.email, expect.objectContaining({ itemLines: [`8 clases para usar en ${name}`] })])
  })

  it('la DUEÑA quita Yin mientras paga: recibe las 6 que vio', async () => {
    const compra = await comprar(pack, () => prisma.creditPackItemProduct.deleteMany({ where: { productId: estudio.clases.yin } }))
    expect(cubre(compra)).toEqual([[8, 8, seis]])
  })

  it('Hatha se archivó y salió del paquete mientras pagaba: el saldo nace en otra clase, sin caso de dinero', async () => {
    const { hatha, yin } = estudio.clases
    const compra = await comprar(pack, async () => {
      await prisma.creditPackItemProduct.deleteMany({ where: { productId: yin } })
      await prisma.creditPackItem.updateMany({ where: { creditPackId: pack }, data: { productId: yin } })
      await prisma.product.update({ where: { id: hatha }, data: { active: false } })
    })
    expect(cubre(compra)).toEqual([[8, 8, seis]])
    expect(compra.itemBalances[0].productId).not.toBe(hatha)
    expect(await casos()).toEqual([])
  })

  it('no queda ninguna clase: recibe lo demás y se abre el caso de dinero, como hoy', async () => {
    const { clases, servicios } = estudio
    const conMasaje = await estudio.paquete([
      { cubre: Object.values(clases), quantity: 8 },
      { cubre: [servicios.masaje], quantity: 2 },
    ])
    const compra = await comprar(conMasaje, async () => {
      await prisma.creditPackItem.deleteMany({ where: { creditPack: { venueId: estudio.venue.id }, productId: clases.hatha } })
      await prisma.product.deleteMany({ where: { id: { in: seis } } })
    })
    expect(cubre(compra)).toEqual([[2, 2, [servicios.masaje]]])
    expect(await casos()).toEqual([
      expect.objectContaining({
        category: CREDIT_PACK_ONLINE_LINE_MISSING,
        stripeEventId: `checkout:${compra.sessionId}`,
        observedState: expect.objectContaining({ faltan: [{ productId: clases.hatha, quantity: 8 }] }),
      }),
    ])
  })

  it('un paquete normal deja lo mismo que hoy: las filas, el recibo y el correo de siempre', async () => {
    const { clases, servicios, ana } = estudio
    const normal = await estudio.paquete([
      { cubre: [clases.hatha], quantity: 8 },
      { cubre: [servicios.masaje], quantity: 99_999, unlimited: true },
    ])
    const compra = await comprar(normal)

    const renglones = await prisma.creditPackItem.findMany({ where: { creditPackId: normal }, orderBy: { productId: 'asc' } })
    expect(compra.itemBalances).toEqual(
      renglones.map(({ id, productId, quantity, unlimited }) =>
        expect.objectContaining({
          productId,
          creditPackItemId: id,
          originalQuantity: quantity,
          remainingQuantity: quantity,
          unlimited,
          alsoCovers: [],
          transactions: [expect.objectContaining({ customerId: ana.id, type: 'PURCHASE', quantity, reason: null, createdById: null })],
        }),
      ),
    )
    expect(compra.receiptSnapshot).toEqual({
      packName: 'Paquete',
      items: [
        { name: 'Hatha', qty: 8, unlimited: false },
        { name: 'Masaje', qty: 99_999, unlimited: true },
      ],
    })
    expect(mockCorreo.mock.calls[0][1].itemLines).toEqual(['8 sesiones de Hatha', 'Ilimitado de Masaje'])
  })
})
