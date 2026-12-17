/**
 * Integración (base REAL desechable) — hz:433063d4:D18, Task 23: la compra dice de dónde vino. La lista de compras del panel y la
 * ficha de la clienta (mismo servicio, por la app real y con sesión) traen `origen` (el folio) en una compra de la tienda y no en una de
 * Stripe, y `devolucion` con lo devuelto DE VERDAD (todas las devoluciones del renglón, también «Devolver más»). Nunca el
 * `refundDecision` crudo ni sus campos internos. (Va aquí y no en `tests/api-tests/`: ahí el controlador va simulado.)
 */
import '../../__helpers__/integration-setup'
import { randomUUID } from 'crypto'
import type { Server } from 'http'
import request from 'supertest'
import { Prisma } from '@prisma/client'

jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn(), broadcastToUser: jest.fn() },
  broadcastTpvStatusUpdate: jest.fn(),
}))
jest.mock('@/services/wallet/notifyPassUpdated.service', () => ({
  notifyCustomerPassUpdated: jest.fn().mockResolvedValue({ notified: 0 }),
  reintentarAvisosDeTarjeta: jest.fn().mockResolvedValue({ avisados: 0, fallidos: 0, ocupados: 0 }),
}))
jest.mock('@/services/wallet/firstStampEmail.service', () => ({ sendFirstStampEmailIfDue: jest.fn() }))
jest.mock('@/services/access/basePlan.service', () => ({
  ...jest.requireActual('@/services/access/basePlan.service'),
  venueHasFeatureAccess: jest.fn().mockResolvedValue(true),
}))

import app from '@/app'
import prisma from '@/utils/prismaClient'
import * as reglaDelPaquete from '@/services/creditPacks/paqueteEnElFolio'
import type { DecisionDelPaquete } from '@/services/creditPacks/puertaDelPaquete'
import { sembrarTienda, type Folio, type Tienda } from './sembrarFolioConPaquete'

jest.setTimeout(120_000)

const D = (n: number | string) => new Prisma.Decimal(n)

let t: Tienda
let server: Server

beforeAll(async () => {
  t = await sembrarTienda('d18-origen')
  server = app.listen(0, '127.0.0.1')
  await new Promise<void>(listo => server.once('listening', () => listo()))
})
afterAll(async () => {
  if (server) await new Promise<void>(listo => server.close(() => listo()))
  if (t) await t.limpiar()
  await prisma.$disconnect()
})

const BASE = () => `/api/v1/dashboard/venues/${t.venueId}/credit-packs/purchases`
const pedir = async (url: string, token = t.gerente.token) => {
  const res = await request(server).get(url).set('Authorization', `Bearer ${token}`)
  expect([res.status, res.body.message]).toEqual([200, undefined])
  return res.body as { purchases: any[] }
}

/** Un folio de la tienda: la cuenta es un pedido en línea. (`t.folio()` solo es una venta de mostrador con renglón de paquete.) */
const folioDeLaTienda = async (...args: Parameters<Tienda['folio']>) => {
  const f = await t.folio(...args)
  await prisma.onlineOrder.create({
    data: {
      venueId: t.venueId,
      orderId: f.orderId,
      trackingToken: randomUUID(),
      paymentMode: 'PAY_AT_PICKUP',
      requiresAcceptance: false,
      status: 'COMPLETED',
      acceptDeadlineAt: new Date(Date.now() + 30 * 60000),
    },
  })
  return f
}

/** Una devolución COMPLETED del renglón del paquete, como la deja `writeRefundInTx`. */
const devolver = (f: Folio, pesos: number) =>
  prisma.payment.create({
    data: {
      venueId: t.venueId,
      orderId: f.orderId,
      amount: D(-pesos),
      tipAmount: D(0),
      netAmount: D(-pesos),
      feeAmount: D(0),
      feePercentage: D(0),
      method: 'CASH',
      source: 'POS',
      fundsFlow: 'CASH_DRAWER',
      status: 'COMPLETED',
      type: 'REFUND',
      splitType: 'FULLPAYMENT',
      processor: 'dashboard',
      processedById: t.staffId,
      processorData: { originalPaymentId: f.pagos[0].id, refundedItems: [{ orderItemId: f.linea, quantity: 1, amountCents: pesos * 100 }] },
    },
  })

/** Lo que guarda «Devolver paquete»: la compra queda REFUNDED con su decisión interna. */
const retirar = (f: Folio, decision: Partial<DecisionDelPaquete> = {}) =>
  prisma.creditPackPurchase.update({
    where: { id: f.compraId! },
    data: {
      status: 'REFUNDED',
      refundDecision: {
        origen: 'PUERTA',
        staffId: t.staffId,
        at: '2026-12-14T18:30:00.000Z',
        importeCents: 60000,
        clasesRetiradas: [{ productId: t.yoga, cantidad: 10 }],
        faltanteVistoCents: 40000,
        devolucionesAlRetirar: [],
        ...decision,
      },
    },
  })

describe('la compra dice de dónde vino', () => {
  it('la lista trae `origen` para una compra de folio y no para una de Stripe', async () => {
    const f = await folioDeLaTienda()
    const orden = await prisma.order.findUniqueOrThrow({ where: { id: f.orderId }, select: { orderNumber: true } })
    const stripe = await prisma.creditPackPurchase.create({
      data: { venueId: t.venueId, customerId: t.clienteDeLaCuenta, creditPackId: t.packId, amountPaid: D(1000) },
    })

    const { purchases } = await pedir(`${BASE()}?limit=100`)
    const deFolio = purchases.find(p => p.id === f.compraId)
    const deStripe = purchases.find(p => p.id === stripe.id)

    expect(deFolio.origen).toEqual({ folio: orden.orderNumber, orderId: f.orderId })
    expect(deFolio.devolucion).toBeUndefined()
    expect(deStripe).toBeDefined()
    expect(deStripe.origen).toBeUndefined()
    expect(deStripe.devolucion).toBeUndefined()
  })

  it('un paquete vendido en el mostrador trae renglón pero su cuenta no es un pedido en línea: no dice «Tienda»', async () => {
    const f = await t.folio()
    const { purchases } = await pedir(`${BASE()}?limit=100`)
    const deMostrador = purchases.find(p => p.id === f.compraId)
    expect((await prisma.creditPackPurchase.findUniqueOrThrow({ where: { id: f.compraId! } })).orderItemId).toBe(f.linea)
    expect(deMostrador).toBeDefined()
    expect(deMostrador.origen).toBeUndefined()
  })

  it('$600 y luego $400 con «Devolver más» → la lista y la ficha dicen «Devuelto por …: $1,000, 10 clases»', async () => {
    const f = await folioDeLaTienda()
    await devolver(f, 600)
    await retirar(f)
    await devolver(f, 400)
    const clienta = (await prisma.creditPackPurchase.findUniqueOrThrow({ where: { id: f.compraId! } })).customerId

    const lista = (await pedir(`${BASE()}?limit=100`)).purchases.find(p => p.id === f.compraId)
    const ficha = (await pedir(`${BASE()}/${clienta}`)).purchases.find(p => p.id === f.compraId)

    for (const compra of [lista, ficha])
      expect(compra.devolucion).toEqual({
        estado: 'DEVUELTO',
        devueltoCents: 100000,
        quien: 'Lupita Prueba',
        at: '2026-12-14T18:30:00.000Z',
        clasesRetiradas: 10,
        origen: 'PUERTA',
      })
  })

  it('quien no puede ver los pagos ve que se devolvió, quién y cuántas clases, pero no cuánto dinero (ni se consulta)', async () => {
    const f = await folioDeLaTienda()
    await devolver(f, 600)
    await retirar(f)
    const clienta = (await prisma.creditPackPurchase.findUniqueOrThrow({ where: { id: f.compraId! } })).customerId
    const { token } = await t.persona('CASHIER', ['creditPacks:read'])
    const suma = jest.spyOn(reglaDelPaquete, 'devueltoPorRenglon')
    try {
      for (const url of [`${BASE()}?limit=100`, `${BASE()}/${clienta}`]) {
        const compra = (await pedir(url, token)).purchases.find(p => p.id === f.compraId)
        expect(compra.devolucion).toEqual({
          estado: 'DEVUELTO',
          quien: 'Lupita Prueba',
          at: '2026-12-14T18:30:00.000Z',
          clasesRetiradas: 10,
          origen: 'PUERTA',
        })
      }
      expect(suma).not.toHaveBeenCalled()
      expect((await pedir(`${BASE()}/${clienta}`)).purchases[0].devolucion.devueltoCents).toBe(60000)
      expect(suma).toHaveBeenCalledTimes(1)
    } finally {
      suma.mockRestore()
    }
  })

  it('un paquete de mostrador retirado trae su devolución pero no «origen»', async () => {
    const f = await t.folio()
    await retirar(f)
    const compra = (await pedir(`${BASE()}?limit=100`)).purchases.find(p => p.id === f.compraId)
    expect(compra.origen).toBeUndefined()
    expect(compra.devolucion).toMatchObject({ estado: 'DEVUELTO', quien: 'Lupita Prueba' })
  })

  it('un paquete retirado sin devolver dinero dice $0, las clases retiradas y que fue «Retirar»', async () => {
    const f = await folioDeLaTienda()
    await retirar(f, { origen: 'RETIRAR', importeCents: 0, faltanteVistoCents: null })
    const compra = (await pedir(`${BASE()}?limit=100`)).purchases.find(p => p.id === f.compraId)
    expect(compra.devolucion).toMatchObject({ estado: 'DEVUELTO', devueltoCents: 0, clasesRetiradas: 10, origen: 'RETIRAR' })
  })

  it('la lista y la ficha no traen refundDecision ni sus campos internos (faltante visto, devoluciones al retirar)', async () => {
    const f = await folioDeLaTienda()
    await retirar(f)
    const clienta = (await prisma.creditPackPurchase.findUniqueOrThrow({ where: { id: f.compraId! } })).customerId

    for (const url of [`${BASE()}?limit=100`, `${BASE()}/${clienta}`]) {
      const compra = (await pedir(url)).purchases.find(p => p.id === f.compraId)
      expect(compra.devolucion).toBeDefined()
      const texto = JSON.stringify(compra)
      for (const interno of ['refundDecision', 'faltanteVisto', 'devolucionesAlRetirar', 'staffId']) expect(texto).not.toContain(interno)
    }
  })
})
