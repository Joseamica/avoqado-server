/**
 * hz:ddfcd1d0:D5 · CEDIS fase 0, Codex r2 #1 a #3: los escritores de una venta que no pasaban por el candado de ventas.
 * - Vender un paquete desde la ficha del cliente («Ya cobré: vender»).
 * - Pagar un paquete en línea: el QR del kiosco y el widget usan la misma sesión de Stripe.
 * - Pedir en la tienda en línea: un almacén no recibe pedidos, así que tampoco hay «Ya llegó» ni captura de tarjeta.
 * Una sucursal que vende no cambia (pruebas de cada módulo).
 */
jest.mock('stripe', () => jest.fn().mockImplementation(() => ({ checkout: { sessions: { create: jest.fn() } } })))

import { prismaMock } from '@tests/__helpers__/setup'
import { sellPackInPerson } from '@/services/mobile/creditPack.mobile.service'
import { createCheckoutSession, getKioskPackCheckoutStatus, getKioskPurchaseForPhone } from '@/services/dashboard/creditPack.public.service'
import { assertOperationalVenue } from '@/middlewares/resolveOperationalVenueBySlug.middleware'
import { payCashOrder } from '@/services/mobile/order.mobile.service'
import { resolveChargeableStripeMerchant } from '@/services/payments/ecommerceCapability'
import { createChannel, getRappiConnectUrl, getUberConnectUrl } from '@/controllers/delivery-channels/deliveryChannels.controller'
import * as deliveryChannelLinkService from '@/services/delivery-channels/core/deliveryChannelLink.service'
import * as connectIntentService from '@/services/delivery-channels/core/deliveryConnectIntent.service'

const ALMACEN = { id: 'v-cedis', name: 'Almacén', salesEnabled: false }

describe('CEDIS fase 0 · los escritores de venta que faltaban', () => {
  beforeEach(() => {
    prismaMock.venue.findUnique.mockResolvedValue(ALMACEN as any)
  })

  it('🔴 vender un paquete desde la ficha del cliente: 403 VENUE_SALES_DISABLED y no se crea la compra', async () => {
    await expect(sellPackInPerson('v-cedis', 'pack-1', 'cli-1', 'sv-1')).rejects.toMatchObject({
      statusCode: 403,
      code: 'VENUE_SALES_DISABLED',
    })
    expect(prismaMock.creditPackPurchase.create).not.toHaveBeenCalled()
  })

  it('hz:ddfcd1d0:D5 (Codex r11 #3): la ENTREGA de un paquete ya cobrado en una orden (con llave) no se frena por el apagado', async () => {
    // La orden y su cobro ya pasaron el candado de la base; lo que falta es acreditar las clases que la clienta pagó.
    prismaMock.creditPack.findUnique.mockResolvedValue(null)
    await expect(
      sellPackInPerson('v-cedis', 'pack-1', 'cli-1', 'sv-1', { deliveryKey: 'k-1', cobradoEnOrden: true }),
    ).rejects.toMatchObject({ statusCode: 404 }) // pasó el candado y siguió (aquí el paquete simulado no existe)
    await expect(sellPackInPerson('v-cedis', 'pack-1', 'cli-1', 'sv-1', { cobradoEnOrden: true })).rejects.toMatchObject({
      statusCode: 403,
      code: 'VENUE_SALES_DISABLED',
    }) // sin llave no es una entrega pendiente: cada llamada crea una compra
  })

  it('🔴 pagar un paquete en línea (kiosco y widget): 403 antes de ir a Stripe', async () => {
    await expect(
      createCheckoutSession('v-cedis', 'pack-1', undefined, '5550000000', 'https://ok', 'https://cancel', { source: 'kiosk' }),
    ).rejects.toMatchObject({ statusCode: 403, code: 'VENUE_SALES_DISABLED' })
    expect(prismaMock.creditPack.findFirst).not.toHaveBeenCalled()
  })

  it('🔴 la tienda en línea sólo abre en una sucursal que vende', async () => {
    prismaMock.venue.findFirst.mockResolvedValue(null)

    await expect(assertOperationalVenue('v-cedis')).rejects.toMatchObject({ statusCode: 404 })

    expect(prismaMock.venue.findFirst.mock.calls[0][0]!.where).toMatchObject({ id: 'v-cedis', salesEnabled: true })
  })

  // Codex r3 #1: el efectivo sobre una cuenta que ya existe (en vivo y el PAY_CASH de la cola).
  it('🔴 cobrar en efectivo una cuenta del almacén: 403 y no se escribe el pago', async () => {
    prismaMock.order.findUnique.mockResolvedValue({
      id: 'o1',
      venueId: 'v-cedis',
      total: 100,
      remainingBalance: 100,
      paymentStatus: 'PENDING',
      areaTicketCheckoutSession: null,
      venue: { salesEnabled: false },
      // Codex r5 #5: la cuenta es propia (un pedido de otro sistema ya se vendió y su efectivo se registra).
      originSystem: 'AVOQADO',
    } as any)

    await expect(
      payCashOrder('v-cedis', 'o1', { amount: 10000, tip: 0, staffId: 's1', idempotencyKey: 'k1' } as any),
    ).rejects.toMatchObject({
      statusCode: 403,
      code: 'VENUE_SALES_DISABLED',
    })
    expect(prismaMock.payment.create).not.toHaveBeenCalled()
  })

  // Codex r3 #3: anticipos de reservas, paquetes, kiosco y tienda en línea usan el mismo rail de Stripe.
  it('🔴 el rail de cobro en línea sólo existe en una sucursal que vende', async () => {
    prismaMock.ecommerceMerchant.findFirst.mockResolvedValue(null)

    await resolveChargeableStripeMerchant('v-cedis')

    expect(prismaMock.ecommerceMerchant.findFirst.mock.calls[0][0]!.where).toMatchObject({
      venueId: 'v-cedis',
      venue: { salesEnabled: true },
    })
  })

  // Codex r7 #1: leer un cobro que ya se hizo no es cobrar. Una compra pagada antes de apagar las ventas sigue confirmándose.
  it.each([
    ['el recibo del celular', () => getKioskPurchaseForPhone({ venueSlug: 'almacen', sessionId: 'cs_1' })],
    ['el estado que pregunta el kiosco', () => getKioskPackCheckoutStatus({ venueId: 'v-cedis', sessionId: 'cs_1' })],
  ])('✅ %s busca la cuenta de Stripe aunque la sucursal ya no venda', async (_n, leer) => {
    prismaMock.venue.findFirst.mockResolvedValue({ id: 'v-cedis' } as any)
    prismaMock.creditPackPurchase.findFirst.mockResolvedValue(null)
    prismaMock.ecommerceMerchant.findFirst.mockResolvedValue(null)

    await leer()

    const where = prismaMock.ecommerceMerchant.findFirst.mock.calls[0][0]!.where as any
    expect(where).toMatchObject({ venueId: 'v-cedis', active: true })
    expect(where).not.toHaveProperty('venue')
  })

  // Codex r3 #2: un almacén no conecta Rappi, Uber ni otro canal de delivery.
  it.each([
    ['createChannel', createChannel],
    ['getUberConnectUrl', getUberConnectUrl],
    ['getRappiConnectUrl', getRappiConnectUrl],
  ])('🔴 %s: 403 y no se crea ni el canal ni el enlace', async (_n, ctrl) => {
    const crearCanal = jest.spyOn(deliveryChannelLinkService, 'createChannelLink')
    const crearIntent = jest.spyOn(connectIntentService, 'crearIntent')
    const res = { json: jest.fn(), status: jest.fn().mockReturnThis() }
    const next = jest.fn()

    await (ctrl as any)({ params: { venueId: 'v-cedis' }, body: {}, authContext: { userId: 's1' } }, res, next)

    expect(next.mock.calls[0][0]).toMatchObject({ statusCode: 403, code: 'VENUE_SALES_DISABLED' })
    expect(crearCanal).not.toHaveBeenCalled()
    expect(crearIntent).not.toHaveBeenCalled()
    expect(res.json).not.toHaveBeenCalled()
  })
})
