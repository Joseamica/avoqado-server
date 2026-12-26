// tests/integration/online-ordering/card-refund-liga.integration.test.ts
/**
 * Integration (Postgres REAL) — hz:866db0a4:D5: el cobro de una liga de pago se devuelve a la tarjeta con la misma máquina de Pedidos en
 * línea. Stripe es de memoria (`ligaDeStripe.ts`); el libro, los candados y las filas son los de verdad.
 */
import { Prisma } from '@prisma/client'
import jwt from 'jsonwebtoken'
import request from 'supertest'
import app from '@/app'
import prisma from '@/utils/prismaClient'
import * as cambios from '@/services/exchanges/exchange.service'
import { devolucionesVistasEnElCobro, issueRefund } from '@/services/dashboard/refund.dashboard.service'
import { deleteVenue } from '@/services/dashboard/venue.dashboard.service'
import { cleanDemoData } from '@/services/onboarding/demoCleanup.service'
import { advanceCardRefund, resolveReversedCardRefund } from '@/services/online-ordering/card/refund.service'
import { cardRefundDelPago, reembolsarLigaALaTarjeta, vistaPreviaDeLiga } from '@/services/online-ordering/card/refundDeLiga.service'
import { aplicarDevolucionesDeVentas, CATEGORIA_DEVOLUCION_DE_VENTA, llaveDeLaDevolucion } from '@/services/payments/devolucionDeVenta'
import { aplicarReclamosDeVentas } from '@/services/payments/reclamoDeVenta'
import { getEarningsSummary, getEarningsTimeSeries } from '@/services/superadmin/earnings.service'
import { seedCardSale } from '../exchanges/seedExchange'
import { borrarNegocioConLigas, ligaPagada, negocioConLigas, stripeEnMemoria, type Liga, type NegocioConLigas } from './ligaDeStripe'

jest.setTimeout(120_000)

jest.mock('@/communication/sockets/managers/socketManager', () => ({
  __esModule: true,
  socketManager: { broadcastToVenue: jest.fn(), getBroadcastingService: jest.fn(() => null) },
}))
jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn() },
}))
// `deleteVenue` borra también la carpeta del negocio en el almacenamiento: aquí nunca sale una llamada de red.
jest.mock('@/services/storage.service', () => ({
  ...jest.requireActual('@/services/storage.service'),
  deleteVenueFolder: jest.fn().mockResolvedValue(true),
}))
// El recibo sale por correo: no es de esta prueba.
jest.mock('@/services/dashboard/receipt.dashboard.service', () => ({
  ...jest.requireActual('@/services/dashboard/receipt.dashboard.service'),
  generateAndStoreReceipt: jest.fn(async () => undefined),
}))

const RUN = `${Date.now()}${Math.floor(Math.random() * 1e4)}`
const SIN_ACCESO = Object.assign(new Error('la cuenta ya no da acceso'), { type: 'StripePermissionError', statusCode: 403 })
const FOTO = { connectAccountId: 'acct_itest_A', sandboxMode: true, providerCode: 'STRIPE_CONNECT' }

describe('Liga de pago — devolver a la tarjeta (integration, real DB)', () => {
  let n: NegocioConLigas
  const stripe = stripeEnMemoria(RUN)
  let seq = 0
  const llave = () => `liga-${RUN}-${++seq}`

  const liga = (o?: Parameters<typeof ligaPagada>[2], pago?: Parameters<typeof ligaPagada>[3]) => ligaPagada(n, stripe, o, pago)
  /** Una fila como la que deja la decisión. */
  const fila = (l: Liga, amountCents: number, o: Partial<Prisma.OnlineOrderCardRefundUncheckedCreateInput> = {}) =>
    prisma.onlineOrderCardRefund.create({
      data: {
        venueId: n.venueId,
        paymentId: l.paymentId,
        merchantSnapshot: FOTO,
        key: llave(),
        amountCents,
        reason: 'OTHER',
        staffId: n.duena,
        requestHash: 'x',
        ...o,
      },
    })
  const reembolsosDe = (l: Liga) =>
    prisma.payment.findMany({ where: { orderId: l.orderId, type: 'REFUND' }, orderBy: { createdAt: 'asc' }, take: 20 })
  const laFila = (id: string) => prisma.onlineOrderCardRefund.findUniqueOrThrow({ where: { id }, include: { reversal: true } })

  type Solicitud = Parameters<typeof reembolsarLigaALaTarjeta>[0]
  /** Como lo manda el panel: con la lista de reembolsos que se ve al abrir la ventana. */
  const pedir = (l: Liga, o: Partial<Solicitud> = {}) =>
    reembolsarLigaALaTarjeta({
      venueId: n.venueId,
      paymentId: l.paymentId,
      reason: 'OTHER',
      staffId: n.duena,
      idempotencyKey: llave(),
      devolucionesVistas: [],
      ...(o.items ? {} : { amount: 50_000 }),
      ...o,
    })
  /** «Sólo anotarlo», como el controlador del panel. */
  const anotar = (l: Liga, amount: number, vistas?: string[]) =>
    issueRefund({
      venueId: n.venueId,
      paymentId: l.paymentId,
      amount,
      reason: 'OTHER',
      staffId: n.duena,
      idempotencyKey: llave(),
      ...(vistas ? { reglasBajoCandado: async (_tx, cobro) => devolucionesVistasEnElCobro(cobro, vistas) } : {}),
    })
  const ids = async (l: Liga) => (await reembolsosDe(l)).map(r => r.id)
  /** El banco regresa un reembolso ya anotado. */
  const rebotar = async (id: string) => {
    stripe.rebota((await laFila(id)).stripeRefundId!)
    await advanceCardRefund(id)
    expect((await laFila(id)).status).toBe('REVERSED')
    return id
  }
  /** Un reembolso a la tarjeta que se anotó y después el banco regresó. */
  const rebote = async (l: Liga, amount = 50_000) => rebotar((await pedir(l, { amount, devolucionesVistas: await ids(l) })).cardRefundId)
  type Medio = Parameters<typeof resolveReversedCardRefund>[0]['method']
  const cerrar = (l: Liga, cardRefundId: string, method: Medio, o: { venueId?: string; note?: string } = {}) =>
    resolveReversedCardRefund({ venueId: n.venueId, paymentId: l.paymentId, cardRefundId, method, staffId: n.duena, ...o })
  /** Todo lo que un reembolso puede dejar: si algo de esto cambia, el ensayo no se deshizo. */
  const huella = async (l: Liga) => {
    const v = { venueId: n.venueId }
    return {
      cuentas: await Promise.all([
        prisma.payment.count({ where: v }),
        prisma.onlineOrderCardRefund.count({ where: v }),
        prisma.paymentEffect.count({ where: v }),
        prisma.inventoryPosting.count({ where: v }),
        prisma.venueTransaction.count({ where: v }),
        prisma.cashDrawerEvent.count({ where: v }),
        prisma.notification.count({ where: v }),
        prisma.digitalReceipt.count({ where: { payment: v } }),
        prisma.transactionCost.count({ where: { payment: v } }),
        prisma.stampEvent.count({ where: v }),
      ]),
      cobro: await prisma.payment.findUniqueOrThrow({ where: { id: l.paymentId }, select: { processorData: true, updatedAt: true } }),
      orden: await prisma.order.findUniqueOrThrow({ where: { id: l.orderId } }),
      turnos: await prisma.shift.findMany({ where: v, take: 10 }),
    }
  }

  beforeAll(async () => {
    n = await negocioConLigas(RUN, 'a')
  })
  beforeEach(() => stripe.normal())
  afterAll(async () => {
    stripe.quitar()
    await borrarNegocioConLigas(n)
  })

  describe('la misma máquina, sin mezclar ligas', () => {
    it('dos ligas a la vez: cada una con su dinero, su comisión y su renglón', async () => {
      const [a, b] = [await liga({ ventaCents: 120_000 }), await liga({ ventaCents: 50_000 })]
      const [fa, fb] = [await fila(a, 120_000), await fila(b, 50_000)]
      await Promise.all([advanceCardRefund(fa.id), advanceCardRefund(fb.id)])

      for (const [l, f, monto, comision] of [
        [a, fa, '-1200.00', 1_200],
        [b, fb, '-500.00', 500],
      ] as const) {
        const [renglon, ...demas] = await reembolsosDe(l)
        expect(demas).toEqual([])
        expect(renglon.amount.toFixed(2)).toBe(monto)
        expect(await laFila(f.id)).toMatchObject({ status: 'RECORDED', feeRefundedCents: comision, refundPaymentId: renglon.id })
        expect(stripe.de(l.pi)).toHaveLength(1)
      }
    })

    it('la comisión de una parte se cuenta contra la MISMA liga, nunca contra las demás', async () => {
      const otra = await liga({ ventaCents: 90_000 })
      await advanceCardRefund((await fila(otra, 90_000)).id)
      const l = await liga({ ventaCents: 100_000 })
      const primera = await fila(l, 40_000)
      await advanceCardRefund(primera.id)
      const segunda = await fila(l, 60_000)
      await advanceCardRefund(segunda.id)
      expect((await laFila(primera.id)).feeRefundedCents).toBe(400)
      expect((await laFila(segunda.id)).feeRefundedCents).toBe(600)
      expect((await reembolsosDe(l)).map(r => r.feeAmount.toFixed(2))).toEqual(['-4.00', '-6.00'])
    })

    it('se busca el cobro por su id: una liga de monto es FAST, y una de productos REGULAR', async () => {
      for (const o of [{ ventaCents: 30_000 }, { items: [{ nombre: 'Blusa', cantidad: 1, totalCents: 30_000 }] }]) {
        const l = await liga(o)
        const f = await fila(l, 10_000)
        await advanceCardRefund(f.id)
        const [renglon] = await reembolsosDe(l)
        expect(renglon.processorData).toMatchObject({ originalPaymentId: l.paymentId })
        expect((await laFila(f.id)).status).toBe('RECORDED')
      }
    })

    it('un rebote tardío se anota en SU cobro y en ningún otro', async () => {
      const [l, otra] = [await liga(), await liga()]
      const f = await fila(l, 120_000)
      await advanceCardRefund(f.id)
      stripe.rebota((await laFila(f.id)).stripeRefundId!)
      await advanceCardRefund(f.id)
      expect(await laFila(f.id)).toMatchObject({ status: 'REVERSED', reversal: { amountCents: 120_000, resolvedAt: null } })
      const [cobro, ajeno] = await Promise.all(
        [l, otra].map(x => prisma.payment.findUniqueOrThrow({ where: { id: x.paymentId }, select: { processorData: true } })),
      )
      expect((cobro.processorData as any).refundReversals).toHaveLength(1)
      expect((ajeno.processorData as any)?.refundReversals).toBeUndefined()
    })

    it('la base no deja una fila de nadie, ni de los dos, ni dos en camino del mismo cobro', async () => {
      const l = await liga()
      await expect(fila(l, 100, { paymentId: null, merchantSnapshot: Prisma.JsonNull })).rejects.toThrow()
      await expect(fila(l, 100, { merchantSnapshot: Prisma.DbNull })).rejects.toThrow()
      await fila(l, 100)
      await expect(fila(l, 100)).rejects.toThrow()
    })
  })

  describe('decidir y enviar', () => {
    it('una liga de monto regresa a la tarjeta por partes: importe, comisión en proporción, renglón y saldo', async () => {
      const l = await liga({ ventaCents: 120_000 })
      const r = await pedir(l, { amount: 50_000 })
      expect(r).toMatchObject({ status: 'RECORDED', cardRefundStatus: 'RECORDED', replay: false })
      expect(stripe.espias.refund).toHaveBeenCalledTimes(1)
      expect(stripe.espias.refund.mock.calls[0][1]).toMatchObject({
        paymentIntentId: l.pi,
        amount: 50_000,
        refundApplicationFee: true,
        metadata: { type: 'online_order_refund', cardRefundId: r.cardRefundId, orderId: l.orderId, venueId: n.venueId },
      })
      const [renglon] = await reembolsosDe(l)
      expect(renglon.id).toBe(r.refundId)
      expect(renglon).toMatchObject({ idempotencyKey: `oocr_${r.cardRefundId}`, shiftId: null, method: 'CREDIT_CARD' })
      expect([renglon.amount.toFixed(2), renglon.feeAmount.toFixed(2)]).toEqual(['-500.00', '-5.00'])

      const resto = await pedir(l, { amount: 70_000, devolucionesVistas: [renglon.id] })
      expect(resto.status).toBe('RECORDED')
      expect((await reembolsosDe(l)).map(x => x.feeAmount.toFixed(2))).toEqual(['-5.00', '-7.00'])
      await expect(pedir(l, { amount: 1, devolucionesVistas: await ids(l) })).rejects.toMatchObject({ statusCode: 400 })
      expect(stripe.de(l.pi)).toHaveLength(2)
    })

    it('«Reembolsar productos»: el importe sale del ensayo, y el renglón conserva sus artículos y la propina', async () => {
      const l = await liga({
        propinaCents: 5_000,
        items: [
          { nombre: 'Blusa', cantidad: 2, totalCents: 80_000 },
          { nombre: 'Falda', cantidad: 1, totalCents: 40_000 },
        ],
      })
      const r = await pedir(l, { items: [{ orderItemId: l.items[0].id, quantity: 1 }], tipRefundCents: 2_000 })
      expect(r.status).toBe('RECORDED')
      expect(stripe.de(l.pi).map(d => d.amountCents)).toEqual([42_000])
      const [renglon] = await reembolsosDe(l)
      expect([renglon.amount.toFixed(2), renglon.tipAmount.toFixed(2)]).toEqual(['-400.00', '-20.00'])
      expect(renglon.processorData).toMatchObject({ refundedItems: [expect.objectContaining({ orderItemId: l.items[0].id, quantity: 1 })] })
      // La pieza que ya regresó no se devuelve otra vez.
      await expect(
        pedir(l, { items: [{ orderItemId: l.items[0].id, quantity: 2 }], devolucionesVistas: [renglon.id] }),
      ).rejects.toMatchObject({ statusCode: 400 })
      expect(stripe.de(l.pi)).toHaveLength(1)
    })

    it('doble toque con la misma llave: un solo reembolso y la misma respuesta; con otros datos, 409', async () => {
      const l = await liga()
      const idempotencyKey = llave()
      const [a, b] = await Promise.all([pedir(l, { idempotencyKey }), pedir(l, { idempotencyKey })])
      expect(a.cardRefundId).toBe(b.cardRefundId)
      expect([a.replay, b.replay].sort()).toEqual([false, true])
      expect(await pedir(l, { idempotencyKey })).toMatchObject({ status: 'RECORDED', replay: true, cardRefundId: a.cardRefundId })
      expect(stripe.de(l.pi)).toHaveLength(1)
      expect(await reembolsosDe(l)).toHaveLength(1)
      await expect(pedir(l, { idempotencyKey, amount: 1_000 })).rejects.toMatchObject({ statusCode: 409, code: 'IDEMPOTENCY_KEY_REUSED' })
    })

    it('dos personas con la misma lista: una devuelve, la otra 409; con la lista de ahora sí sigue', async () => {
      const l = await liga({ ventaCents: 120_000 })
      const salidas = await Promise.allSettled([pedir(l), pedir(l)])
      expect(salidas.filter(s => s.status === 'fulfilled')).toHaveLength(1)
      const perdio = salidas.find(s => s.status === 'rejected') as PromiseRejectedResult
      expect(perdio.reason).toMatchObject({ statusCode: 409, code: expect.stringMatching(/^(CARD_REFUND_IN_PROGRESS|PACK_NEW_REFUND)$/) })
      expect(stripe.de(l.pi)).toHaveLength(1)
      await expect(pedir(l)).rejects.toMatchObject({ statusCode: 409, code: 'PACK_NEW_REFUND' })
      expect((await pedir(l, { devolucionesVistas: await ids(l) })).status).toBe('RECORDED')
      expect(stripe.de(l.pi)).toHaveLength(2)
    })

    it('se pierde la respuesta: queda en camino, nadie lo anota otra vez, y al volver hay UN renglón', async () => {
      const l = await liga({ ventaCents: 120_000 })
      stripe.respuesta = 'perdida'
      const r = await pedir(l)
      expect(r).toMatchObject({ status: 'UNKNOWN', refundId: null })
      expect(await reembolsosDe(l)).toEqual([])
      // Cambia a «Sólo anotarlo», con la lista que vio y también desde una pantalla vieja que no la manda.
      for (const vistas of [[], undefined])
        await expect(anotar(l, 50_000, vistas)).rejects.toMatchObject({
          statusCode: 409,
          code: 'CARD_REFUND_IN_PROGRESS',
          message: expect.stringContaining('$500.00 en camino a su tarjeta. No se lo des por otro lado: le llegaría dos veces'),
        })
      await expect(pedir(l)).rejects.toMatchObject({ statusCode: 409, code: 'CARD_REFUND_IN_PROGRESS' })
      stripe.respuesta = 'llega'
      await advanceCardRefund(r.cardRefundId)
      expect(await laFila(r.cardRefundId)).toMatchObject({ status: 'RECORDED' })
      expect(stripe.de(l.pi)).toHaveLength(1)
      // Ya anotado: la lista que tenía enfrente ya no es la de ahora.
      await expect(anotar(l, 50_000, [])).rejects.toMatchObject({ statusCode: 409, code: 'PACK_NEW_REFUND' })
      expect(await reembolsosDe(l)).toHaveLength(1)
      await anotar(l, 70_000, await ids(l))
      expect(await reembolsosDe(l)).toHaveLength(2)
    })

    it('la repetición de un reembolso ya anotado contesta lo mismo aunque haya otro en camino', async () => {
      const l = await liga({ ventaCents: 120_000 })
      const llaveDelPos = llave()
      const uno = { venueId: n.venueId, paymentId: l.paymentId, amount: 10_000, reason: 'OTHER' as const, staffId: n.duena }
      const hecho = await issueRefund({ ...uno, idempotencyKey: llaveDelPos })
      stripe.siguiente = 'PENDING'
      expect((await pedir(l, { devolucionesVistas: [hecho.refundId] })).status).toBe('PENDING')
      expect(await issueRefund({ ...uno, idempotencyKey: llaveDelPos })).toMatchObject({ refundId: hecho.refundId })
      await expect(issueRefund({ ...uno, idempotencyKey: llave() })).rejects.toMatchObject({ code: 'CARD_REFUND_IN_PROGRESS' })
    })

    it('el ensayo que falla no mueve dinero ni deja nada; el que pasa tampoco si Stripe no contesta', async () => {
      const l = await liga({ items: [{ nombre: 'Blusa', cantidad: 1, totalCents: 40_000 }] })
      const antes = await huella(l)
      await expect(pedir(l, { amount: 40_001 })).rejects.toMatchObject({ statusCode: 400 })
      await expect(pedir(l, { items: [{ orderItemId: 'cno_es_de_esta_venta_00000' }] })).rejects.toMatchObject({ statusCode: 400 })
      await expect(pedir(l, { amount: 40_000, tipRefundCents: 1 })).rejects.toMatchObject({ statusCode: 400 })
      expect(stripe.espias.getChargeRefunds).not.toHaveBeenCalled()
      stripe.alLeer = new Error('socket hang up')
      await expect(pedir(l, { items: [{ orderItemId: l.items[0].id }], restockItemIds: [l.items[0].id] })).rejects.toMatchObject({
        statusCode: 503,
        code: 'STRIPE_UNAVAILABLE',
      })
      expect(await huella(l)).toEqual(antes)
      expect(stripe.espias.refund).not.toHaveBeenCalled()
    })

    it('la vista previa del asistente corre las mismas reglas, dice qué queda y qué reembolsos vio, y no escribe nada', async () => {
      const l = await liga({ ventaCents: 100_000 })
      const previo = (await pedir(l, { amount: 25_000 })).refundId
      stripe.espias.refund.mockClear()
      const antes = await huella(l)
      const ver = (o: { amount?: number; venueId?: string } = {}) =>
        vistaPreviaDeLiga({ venueId: n.venueId, paymentId: l.paymentId, amount: 50_000, reason: 'OTHER', staffId: n.duena, ...o })
      expect(await ver()).toMatchObject({ amountCents: 50_000, quedanCents: 75_000, last4: '4242', devolucionesVistas: [previo] })
      await expect(ver({ amount: 75_001 })).rejects.toMatchObject({ statusCode: 400 })
      await expect(ver({ venueId: 'otra-sucursal' })).rejects.toMatchObject({ statusCode: 404 })
      stripe.porFuera(l.pi, 10_000)
      await expect(ver()).rejects.toMatchObject({ statusCode: 409, code: 'EXTERNAL_REFUND_DETECTED' })
      expect(await huella(l)).toEqual(antes)
      expect(stripe.espias.refund).not.toHaveBeenCalled()
    })

    it('ya reembolsado desde su Stripe: 409 con cuánto; anotado, lo que queda sí va a la tarjeta', async () => {
      const l = await liga({ ventaCents: 120_000 })
      stripe.porFuera(l.pi, 30_000)
      await expect(pedir(l)).rejects.toMatchObject({
        statusCode: 409,
        code: 'EXTERNAL_REFUND_DETECTED',
        message: 'Ya reembolsaste $300.00 desde tu Stripe. Sólo falta anotarlo.',
      })
      expect(stripe.espias.refund).not.toHaveBeenCalled()
      await anotar(l, 30_000, [])
      expect((await pedir(l, { amount: 90_000, devolucionesVistas: await ids(l) })).status).toBe('RECORDED')
    })

    it('🔴 por la ruta real, ese 409 trae `details.sinAnotarCents`: el panel deja puesto lo que falta anotar y no lo que se iba a mandar', async () => {
      const l = await liga({ ventaCents: 120_000 })
      stripe.porFuera(l.pi, 40_000)
      const sesion = jwt.sign({ sub: n.duena, orgId: n.orgId, venueId: n.venueId, role: 'OWNER' }, process.env.ACCESS_TOKEN_SECRET!, {
        expiresIn: '15m',
      })
      const r = await request(app)
        .post(`/api/v1/dashboard/venues/${n.venueId}/payments/${l.paymentId}/card-refund`)
        .set('Authorization', `Bearer ${sesion}`)
        .send({ amount: 100_000, reason: 'OTHER', idempotencyKey: llave(), devolucionesVistas: [] })
      expect({ status: r.status, body: r.body }).toMatchObject({
        status: 409,
        body: {
          code: 'EXTERNAL_REFUND_DETECTED',
          message: 'Ya reembolsaste $400.00 desde tu Stripe. Sólo falta anotarlo.',
          details: { sinAnotarCents: 40_000 },
        },
      })
      expect(stripe.espias.refund).not.toHaveBeenCalled()
      expect(await prisma.onlineOrderCardRefund.count({ where: { paymentId: l.paymentId } })).toBe(0)
    })

    it.each([
      ['no existe en la cuenta de hoy', { type: 'StripeInvalidRequestError', code: 'resource_missing', statusCode: 404 }],
      ['la cuenta ya no da acceso', { type: 'StripePermissionError', statusCode: 403 }],
      ['la cuenta ya no es válida', { code: 'account_invalid', statusCode: 403 }],
    ])('otra cuenta de Stripe (%s): 409 y nada se mueve', async (_caso, error) => {
      const l = await liga()
      stripe.alLeer = Object.assign(new Error('Stripe dijo que no'), error)
      await expect(pedir(l)).rejects.toMatchObject({ statusCode: 409, code: 'CHARGED_WITH_OTHER_STRIPE_ACCOUNT' })
      expect(await prisma.onlineOrderCardRefund.count({ where: { paymentId: l.paymentId } })).toBe(0)
    })

    it('un problema de NUESTRA llave (401) no se confunde con otra cuenta', async () => {
      const l = await liga()
      stripe.alLeer = Object.assign(new Error('Invalid API Key'), { type: 'StripeAuthenticationError', statusCode: 401 })
      await expect(pedir(l)).rejects.toMatchObject({ statusCode: 503, code: 'STRIPE_UNAVAILABLE' })
    })

    it('la cuenta del canal cambió con uno en camino: se consulta y se anota con la que cobró', async () => {
      const l = await liga()
      stripe.siguiente = 'PENDING'
      const r = await pedir(l)
      expect(r.status).toBe('PENDING')
      const conCuenta = (connectAccountId: string) =>
        prisma.ecommerceMerchant.update({ where: { id: n.canalId }, data: { providerCredentials: { connectAccountId } } })
      await conCuenta('acct_itest_B')
      try {
        stripe.de(l.pi)[0].status = 'SUCCEEDED'
        await advanceCardRefund(r.cardRefundId)
        const cuentas = stripe.espias.getRefund.mock.calls.map(c => (c[0] as any).providerCredentials.connectAccountId)
        expect(new Set(cuentas)).toEqual(new Set(['acct_itest_A']))
        expect((await laFila(r.cardRefundId)).status).toBe('RECORDED')
      } finally {
        await conCuenta('acct_itest_A')
      }
    })

    it.each([
      ['OXXO', { method: 'OTHER' }],
      ['SPEI', { method: 'BANK_TRANSFER' }],
      ['Mercado Pago', { processor: 'mercadopago' }],
      ['sin canal', { ecommerceMerchantId: null }],
      ['sin PaymentIntent', { processorId: 'cs_test_1' }],
      ['no terminado', { status: 'PENDING' }],
    ])('%s no va a la tarjeta: 409 y el detalle lo dice', async (_caso, pago) => {
      const l = await liga({}, pago as never)
      await expect(pedir(l)).rejects.toMatchObject({ statusCode: 409, code: 'NOT_REFUNDABLE_TO_CARD' })
      expect((await cardRefundDelPago(n.venueId, l.paymentId))?.available ?? false).toBe(false)
      expect(stripe.espias.getChargeRefunds).not.toHaveBeenCalled()
    })

    it('el banco no lo hizo en la misma petición: FAILED, sin renglón, y a esa tarjeta ya no se puede', async () => {
      const l = await liga()
      stripe.siguiente = 'FAILED'
      expect(await pedir(l)).toMatchObject({ status: 'FAILED', refundId: null })
      expect(await reembolsosDe(l)).toEqual([])
      stripe.siguiente = 'SUCCEEDED'
      await expect(pedir(l)).rejects.toMatchObject({ statusCode: 409, code: 'NOT_REFUNDABLE_TO_CARD' })
    })

    it('Stripe ni lo aceptó (no llegó a existir allá): se puede otra vez', async () => {
      const l = await liga()
      stripe.rechaza = Object.assign(new Error('Insufficient funds'), { type: 'StripeInvalidRequestError', statusCode: 400 })
      expect((await pedir(l)).status).toBe('FAILED')
      expect((await cardRefundDelPago(n.venueId, l.paymentId))!.available).toBe(true)
      stripe.normal()
      expect((await pedir(l)).status).toBe('RECORDED')
    })

    it('otra sucursal no lo ve ni lo devuelve', async () => {
      const l = await liga()
      const otra = await negocioConLigas(RUN, `b${++seq}`)
      try {
        await expect(pedir(l, { venueId: otra.venueId })).rejects.toMatchObject({ statusCode: 404 })
        expect(await cardRefundDelPago(otra.venueId, l.paymentId)).toBeUndefined()
      } finally {
        await borrarNegocioConLigas(otra)
      }
    })

    it('«Sólo saldo a favor» frena al decidir, y nunca al anotar lo que Stripe ya devolvió', async () => {
      const l = await liga()
      const soloSaldo = (storeCreditOnly: boolean) =>
        prisma.venueSettings.upsert({
          where: { venueId: n.venueId },
          update: { storeCreditOnly },
          create: { venueId: n.venueId, storeCreditOnly },
        })
      await soloSaldo(true)
      try {
        await expect(pedir(l)).rejects.toMatchObject({ statusCode: 400, code: 'STORE_CREDIT_ONLY' })
        stripe.respuesta = 'perdida'
        await soloSaldo(false)
        const r = await pedir(l)
        await soloSaldo(true)
        stripe.respuesta = 'llega'
        await advanceCardRefund(r.cardRefundId)
        expect((await laFila(r.cardRefundId)).status).toBe('RECORDED')
      } finally {
        await soloSaldo(false)
      }
    })

    it('el detalle del pago: si puede, sus últimos 4 y sus reembolsos, el más reciente primero', async () => {
      const l = await liga()
      expect(await cardRefundDelPago(n.venueId, l.paymentId)).toEqual({ available: true, last4: '4242', refunds: [] })
      const a = await pedir(l, { amount: 10_000, note: '  Talla  ' })
      const b = await pedir(l, { amount: 20_000, devolucionesVistas: await ids(l) })
      const { refunds } = (await cardRefundDelPago(n.venueId, l.paymentId))!
      expect(refunds.map(r => r.id)).toEqual([b.cardRefundId, a.cardRefundId])
      expect(refunds[1]).toMatchObject({
        status: 'RECORDED',
        amount: '100.00',
        reason: 'OTHER',
        note: 'Talla',
        refundPaymentId: a.refundId,
        feeRefunded: '1.00',
        reversal: null,
      })
    })
  })

  describe('una sola cuenta de lo que se reembolsó por fuera', () => {
    const cuenta = () => ({ id: n.canalId, venueId: n.venueId })
    /** La revisión de cada hora de los reembolsos de la cuenta (hz:866db0a4:D1). */
    const revisar = (l: Liga, sinListar: string[] = []) =>
      aplicarDevolucionesDeVentas(cuenta(), stripe.enLaLista(l.pi, 120_000, sinListar), new Date())
    const avisos = async (l: Liga) =>
      (
        await prisma.notification.findMany({
          where: { venueId: n.venueId, recipientId: n.duena, entityId: l.orderId },
          orderBy: { createdAt: 'asc' },
          take: 20,
        })
      ).map(a => `${a.title} · ${a.message}`)
    const caso = (l: Liga) =>
      prisma.moneyAnomaly.findFirst({ where: { category: CATEGORIA_DEVOLUCION_DE_VENTA, stripeEventId: llaveDeLaDevolucion(l.pi) } })

    it('🔴 el que manda Avoqado no se avisa como hecho en Stripe: ni ya anotado, ni con la respuesta perdida, ni cuando el banco lo rebota', async () => {
      const l = await liga()
      const r = await pedir(l)
      await revisar(l)
      stripe.rebota((await laFila(r.cardRefundId)).stripeRefundId!)
      await revisar(l)

      const perdida = await liga()
      stripe.respuesta = 'perdida'
      const p = await pedir(perdida)
      expect(await laFila(p.cardRefundId)).toMatchObject({ status: 'SENDING', stripeRefundId: null })
      await revisar(perdida)

      for (const x of [l, perdida]) {
        expect(await avisos(x)).toEqual([])
        expect(await caso(x)).toBeNull()
      }
    })

    it('uno nuestro y otro por fuera: sólo avisa y pide anotar el de fuera, y dice cuánto va en total', async () => {
      const l = await liga()
      await pedir(l)
      stripe.porFuera(l.pi, 30_000)
      await revisar(l)
      const [aviso, ...otros] = await avisos(l)
      expect(otros).toEqual([])
      expect(aviso).toContain('Se reembolsaron en Stripe $300')
      expect(aviso).toContain('Van $800 reembolsados de los $1,200 que pagó')
      expect(aviso).toContain('anota ahí 300; no le regreses el dinero otra vez')
      expect(await caso(l)).toMatchObject({ resolvedAt: null, observedState: { devuelto: '300.00' } })

      await anotar(l, 30_000)
      await revisar(l)
      expect(await avisos(l)).toHaveLength(1)
      expect((await caso(l))!.resolvedAt).not.toBeNull()
    })

    it('🔴 el nuestro ya es más viejo que lo que enseña la lista: sigue siendo nuestro', async () => {
      const l = await liga()
      const r = await pedir(l)
      const { stripeRefundId } = await laFila(r.cardRefundId)
      await prisma.onlineOrderCardRefund.update({
        where: { id: r.cardRefundId },
        data: { createdAt: new Date(Date.now() - 80 * 24 * 60 * 60 * 1000) },
      })
      stripe.porFuera(l.pi, 30_000)
      await revisar(l, [stripeRefundId!])
      expect((await avisos(l))[0]).toContain('Se reembolsaron en Stripe $300')
    })

    it('🔴 rebotó y el negocio lo repitió directo en Stripe: el renglón que ya existe es ése, y no se pide anotarlo otra vez', async () => {
      const l = await liga()
      const r = await pedir(l, { amount: 120_000 })
      stripe.rebota((await laFila(r.cardRefundId)).stripeRefundId!)
      await advanceCardRefund(r.cardRefundId)
      expect((await laFila(r.cardRefundId)).status).toBe('REVERSED')
      stripe.porFuera(l.pi, 120_000)
      await revisar(l)
      expect((await avisos(l)).filter(a => a.includes('Se reembolsaron en Stripe'))).toEqual([])
      expect((await caso(l))!.resolvedAt).not.toBeNull()
    })

    it('🔴 el reclamo al banco (D7) tampoco pide anotar lo que mandó Avoqado, aunque siga en camino; lo de fuera sí', async () => {
      const cerrada = async (l: Liga, status: string) =>
        aplicarReclamosDeVentas(
          cuenta(),
          [
            {
              id: `dp_${l.pi}`,
              status,
              reason: 'general',
              amountCents: 120_000,
              currency: 'MXN',
              chargeAmountCents: 120_000,
              amountRefundedCents: stripe.enLaLista(l.pi)[0]?.chargeRefundedCents ?? 0,
              dueBy: null,
              paymentIntentId: l.pi,
              metadata: {},
            },
          ],
          new Date(),
        )
      const ultimo = async (l: Liga) => (await avisos(l)).at(-1)!

      const [nuestra, enCamino, mixta] = [await liga(), await liga(), await liga()]
      for (const l of [nuestra, enCamino, mixta]) await cerrada(l, 'warning_needs_response')
      await pedir(nuestra, { amount: 120_000 })
      await pedir(mixta, { amount: 90_000 })
      stripe.porFuera(mixta.pi, 30_000)
      stripe.siguiente = 'PENDING'
      await pedir(enCamino, { amount: 120_000 })
      for (const l of [nuestra, enCamino, mixta]) await cerrada(l, 'warning_closed')

      expect(await ultimo(nuestra)).toContain('No tienes que hacer nada')
      expect(await ultimo(enCamino)).toContain('No tienes que hacer nada')
      expect(await ultimo(mixta)).toContain('anota ahí 300; no le regreses el dinero otra vez')
    })

    describe('nunca llegó a Stripe y pasaron los 5 minutos', () => {
      const EN_SEIS = () => new Date(Date.now() + 6 * 60_000)
      const sinLlegar = async (l: Liga) => {
        stripe.respuesta = 'nunca'
        const r = await pedir(l)
        stripe.normal()
        return r.cardRefundId
      }

      it('🔴 mientras tanto el negocio lo hizo en su Stripe: no se manda otra vez', async () => {
        const l = await liga()
        const id = await sinLlegar(l)
        stripe.porFuera(l.pi, 50_000)
        await advanceCardRefund(id, EN_SEIS())
        expect((await laFila(id)).status).toBe('FAILED')
        expect(stripe.espias.refund).not.toHaveBeenCalled()
        expect(await reembolsosDe(l)).toEqual([])
      })

      it('no hay nada por fuera, o lo que hay ya estaba anotado: se manda otra vez con la misma clave', async () => {
        const l = await liga()
        stripe.porFuera(l.pi, 30_000)
        await anotar(l, 30_000)
        const id = await (async () => {
          stripe.respuesta = 'nunca'
          const r = await pedir(l, { devolucionesVistas: await ids(l) })
          stripe.normal()
          return r.cardRefundId
        })()
        await advanceCardRefund(id, EN_SEIS())
        expect((await laFila(id)).status).toBe('RECORDED')
        expect(stripe.espias.refund).toHaveBeenCalledTimes(1)
      })

      it('🔴 el proceso murió antes del PRIMER envío: el barrido hace la misma revisión antes de mandarla', async () => {
        const [hecho, nada, sinLeer] = [await liga(), await liga(), await liga()]
        const filas = [await fila(hecho, 50_000), await fila(nada, 50_000), await fila(sinLeer, 50_000)].map(f => f.id)
        stripe.porFuera(hecho.pi, 50_000)
        await advanceCardRefund(filas[0], EN_SEIS())
        expect(await laFila(filas[0])).toMatchObject({ status: 'FAILED', lastError: 'reembolsado directo en Stripe mientras no llegaba' })
        expect(stripe.espias.refund).not.toHaveBeenCalled()
        expect(await reembolsosDe(hecho)).toEqual([])

        await advanceCardRefund(filas[1], EN_SEIS())
        expect((await laFila(filas[1])).status).toBe('RECORDED')
        expect(stripe.espias.refund).toHaveBeenCalledTimes(1)

        // Si Stripe no contesta la revisión, no se manda a ciegas; en la siguiente pasada, sí.
        stripe.espias.listRefunds.mockRejectedValueOnce(new Error('socket hang up'))
        await expect(advanceCardRefund(filas[2], EN_SEIS())).rejects.toThrow('socket hang up')
        expect(stripe.espias.refund).toHaveBeenCalledTimes(1)
        await advanceCardRefund(filas[2], new Date(Date.now() + 8 * 60_000))
        expect((await laFila(filas[2])).status).toBe('RECORDED')
      })

      it('recién decidida, el envío no cuesta otra lectura', async () => {
        await pedir(await liga())
        expect(stripe.espias.listRefunds).not.toHaveBeenCalled()
      })
    })
  })

  describe('quien lo pidió ya no existe', () => {
    const alguien = async () =>
      (await prisma.staff.create({ data: { email: `itest-liga-baja-${llave()}@t.mx`, firstName: 'Baja', lastName: 'Liga' } })).id

    it('🔴 Stripe lo hizo y a esa persona ya la borraron: se anota igual, sin persona', async () => {
      const l = await liga()
      const staffId = await alguien()
      stripe.respuesta = 'perdida'
      const r = await pedir(l, { staffId })
      stripe.normal()
      await prisma.staff.delete({ where: { id: staffId } })
      await advanceCardRefund(r.cardRefundId)
      expect(await laFila(r.cardRefundId)).toMatchObject({ status: 'RECORDED', staffId })
      expect((await reembolsosDe(l)).map(p => [p.amount.toFixed(2), p.processedById])).toEqual([['-500.00', null]])
    })

    it('🔴 la borraron entre el renglón y su acuse: la siguiente pasada reconoce el MISMO renglón', async () => {
      const l = await liga()
      const staffId = await alguien()
      const { cardRefundId } = await pedir(l, { staffId })
      // Como si el proceso hubiera muerto justo después de escribir el renglón.
      await prisma.onlineOrderCardRefund.update({
        where: { id: cardRefundId },
        data: { status: 'SUCCEEDED', refundPaymentId: null, recordedAt: null },
      })
      await prisma.staff.delete({ where: { id: staffId } })
      await advanceCardRefund(cardRefundId)
      const [renglon, ...demas] = await reembolsosDe(l)
      expect(demas).toEqual([])
      expect(await laFila(cardRefundId)).toMatchObject({ status: 'RECORDED', refundPaymentId: renglon.id })
    })
  })

  describe('tras un rebote no sale otro reembolso a la tarjeta (Stripe tampoco lo deja)', () => {
    const ABIERTO = {
      statusCode: 409,
      code: 'CARD_REFUND_REVERSAL_OPEN',
      message: 'El banco regresó un reembolso de $500.00 de este cobro. Registra primero, en el pago, cómo se lo vas a devolver.',
    }
    const disponible = async (l: Liga) => (await cardRefundDelPago(n.venueId, l.paymentId))!.available

    it('🔴 ni se ofrece, ni en la vista previa, ni al confirmar; «Sólo anotarlo» sí, y al cerrarlo sigue sin ofrecerse', async () => {
      const l = await liga()
      const id = await rebote(l)
      expect(await disponible(l)).toBe(false)
      const solicitud = { venueId: n.venueId, paymentId: l.paymentId, amount: 10_000, reason: 'OTHER', staffId: n.duena }
      await expect(vistaPreviaDeLiga(solicitud)).rejects.toMatchObject(ABIERTO)
      await expect(pedir(l, { amount: 10_000, devolucionesVistas: await ids(l) })).rejects.toMatchObject(ABIERTO)
      expect(await ids(l)).toHaveLength(1)
      expect(await prisma.onlineOrderCardRefund.count({ where: { paymentId: l.paymentId } })).toBe(1)
      expect(stripe.espias.refund).toHaveBeenCalledTimes(1)

      await anotar(l, 10_000)
      await cerrar(l, id, 'BANK_TRANSFER')
      expect(await disponible(l)).toBe(false)
      const CERRADO = {
        statusCode: 409,
        code: 'NOT_REFUNDABLE_TO_CARD',
        message:
          'Stripe ya no pudo completar un reembolso de este cobro y no deja mandar otro a esa tarjeta. Devuélveselo de otra forma y anótalo.',
      }
      await expect(vistaPreviaDeLiga(solicitud)).rejects.toMatchObject(CERRADO)
      await expect(pedir(l, { amount: 10_000, devolucionesVistas: await ids(l) })).rejects.toMatchObject(CERRADO)
      expect(stripe.espias.refund).toHaveBeenCalledTimes(1)
      await anotar(l, 10_000)
    })

    it('🔴 el banco lo regresa mientras se revisa el siguiente: bajo el candado tampoco sale', async () => {
      const l = await liga()
      const { cardRefundId } = await pedir(l)
      const devolucionesVistas = await ids(l)
      const leer = stripe.espias.getChargeRefunds.getMockImplementation()!
      stripe.espias.getChargeRefunds.mockImplementationOnce(async (...a) => {
        const estado = await leer(...a)
        await rebotar(cardRefundId)
        return estado
      })
      await expect(pedir(l, { amount: 10_000, devolucionesVistas })).rejects.toMatchObject(ABIERTO)
      expect(stripe.espias.refund).toHaveBeenCalledTimes(1)
    })
  })

  describe('cerrar un rebote: «Ya se lo devolví en…»', () => {
    const salidas = (id: string) =>
      prisma.cashDrawerEvent.findMany({ where: { venueId: n.venueId, localId: `oocr-payout:${id}` }, take: 5 })
    const enElDetalle = async (l: Liga, id: string) => (await cardRefundDelPago(n.venueId, l.paymentId))!.refunds.find(r => r.id === id)!

    it('🔴 en efectivo sin caja abierta: se registra, sin salida de caja y sin otro renglón; repetirlo contesta lo mismo', async () => {
      const l = await liga()
      const id = await rebote(l)
      expect(await cerrar(l, id, 'CASH', { note: ' se lo di en mostrador ' })).toEqual({ status: 'RESOLVED', replay: false })
      expect(await cerrar(l, id, 'CASH')).toEqual({ status: 'RESOLVED', replay: true })
      expect(await salidas(id)).toEqual([])
      expect(await reembolsosDe(l)).toHaveLength(1)
      expect(await laFila(id)).toMatchObject({ status: 'RESOLVED', reversal: { resolvedMethod: 'CASH', resolvedByStaffId: n.duena } })
      expect((await enElDetalle(l, id)).reversal).toMatchObject({ resolvedMethod: 'CASH', resolvedNote: 'se lo di en mostrador' })
    })

    it('en efectivo con la caja abierta: sale de ahí una sola vez, y dice que es de una liga', async () => {
      const l = await liga()
      const id = await rebote(l)
      const caja = await prisma.cashDrawerSession.create({
        data: { venueId: n.venueId, openedByStaffId: n.duena, openedByName: 'Dueña', startingAmount: 1_000, status: 'OPEN' },
      })
      try {
        await Promise.all([cerrar(l, id, 'CASH'), cerrar(l, id, 'CASH')])
        const [salida, ...otras] = await salidas(id)
        expect(otras).toEqual([])
        expect(salida).toMatchObject({ sessionId: caja.id, type: 'PAY_OUT', note: expect.stringContaining('liga de pago') })
        expect(salida.amount.toFixed(2)).toBe('500.00')
        expect((await laFila(id)).reversal).toMatchObject({ cashDrawerEventId: salida.id })
      } finally {
        await prisma.onlineOrderCardRefundReversal.updateMany({ where: { cardRefundId: id }, data: { cashDrawerEventId: null } })
        await prisma.cashDrawerEvent.deleteMany({ where: { sessionId: caja.id } })
        await prisma.cashDrawerSession.delete({ where: { id: caja.id } })
      }
    })

    it('🔴 directo en su Stripe: sólo si Stripe lo muestra y lo cubre; cierra el rebote sin tocar el libro ni pedir anotarlo', async () => {
      const l = await liga()
      const id = await rebote(l)
      await expect(cerrar(l, id, 'STRIPE')).rejects.toMatchObject({ statusCode: 409, code: 'NOT_FOUND_IN_STRIPE' })
      stripe.porFuera(l.pi, 30_000)
      await expect(cerrar(l, id, 'STRIPE')).rejects.toMatchObject({ statusCode: 409, code: 'NOT_FOUND_IN_STRIPE' })
      expect((await laFila(id)).status).toBe('REVERSED')

      stripe.porFuera(l.pi, 20_000)
      expect(await cerrar(l, id, 'STRIPE')).toEqual({ status: 'RESOLVED', replay: false })
      expect(await reembolsosDe(l)).toHaveLength(1)
      // Regresó a la tarjeta: así se guarda, y la API lo dice «STRIPE».
      expect((await laFila(id)).reversal).toMatchObject({ resolvedMethod: 'CREDIT_CARD', cashDrawerEventId: null })
      expect((await enElDetalle(l, id)).reversal).toMatchObject({ resolvedMethod: 'STRIPE' })
      // Lo que queda del cobro se puede seguir anotando: aquél ya no cuenta como «sin anotar».
      await anotar(l, 10_000)
      expect(await reembolsosDe(l)).toHaveLength(2)
    })

    it('🔴 un solo reembolso en Stripe no cierra dos rebotes, ni a la vez', async () => {
      const l = await liga()
      // Con un rebote abierto ya no sale otro: los dos salieron antes de que el banco regresara el primero.
      const a = (await pedir(l)).cardRefundId
      const b = (await pedir(l, { devolucionesVistas: await ids(l) })).cardRefundId
      await rebotar(a)
      await rebotar(b)
      stripe.porFuera(l.pi, 50_000)
      const salieron = await Promise.allSettled([cerrar(l, a, 'STRIPE'), cerrar(l, b, 'STRIPE')])
      expect(salieron.filter(s => s.status === 'fulfilled')).toHaveLength(1)
      expect(salieron.find(s => s.status === 'rejected')).toMatchObject({ reason: { code: 'NOT_FOUND_IN_STRIPE' } })
      expect([(await laFila(a)).status, (await laFila(b)).status].sort()).toEqual(['RESOLVED', 'REVERSED'])
    })

    it.each(['CASH', 'BANK_TRANSFER'] as const)(
      '🔴 ya lo había repetido en su Stripe y dice %s: 409, para no dárselo dos veces; si aquél ya está anotado, sí deja',
      async method => {
        const l = await liga()
        const id = await rebote(l)
        stripe.porFuera(l.pi, 30_000)
        await expect(cerrar(l, id, method)).rejects.toMatchObject({
          statusCode: 409,
          code: 'REVERSAL_ALREADY_IN_STRIPE',
          message:
            'Este cobro ya tiene $300.00 reembolsados directo en tu Stripe: no le des los $500.00 otra vez. Anota primero ésos en el pago.',
        })
        expect(await laFila(id)).toMatchObject({ status: 'REVERSED', reversal: { resolvedAt: null } })
        await anotar(l, 30_000)
        expect(await cerrar(l, id, method)).toEqual({ status: 'RESOLVED', replay: false })
      },
    )

    it('🔴 lo que hizo en su Stripe no cubre el rebote y ya no cabe anotarlo: dice que lo complete ahí, no que lo anote', async () => {
      const l = await liga({ ventaCents: 120_000 })
      const id = await rebote(l, 100_000)
      await anotar(l, 20_000)
      stripe.porFuera(l.pi, 60_000)
      await expect(cerrar(l, id, 'CASH')).rejects.toMatchObject({
        statusCode: 409,
        code: 'REVERSAL_ALREADY_IN_STRIPE',
        message:
          'Este cobro ya tiene $400.00 reembolsados directo en tu Stripe: no le des los $1000.00 otra vez. Completa ahí los $600.00 que faltan y elige «Ya lo hice en mi Stripe».',
      })
      stripe.porFuera(l.pi, 60_000)
      await expect(cerrar(l, id, 'CASH')).rejects.toMatchObject({
        message: expect.stringContaining('Si es éste, elige «Ya lo hice en mi Stripe»; si es otro, anótalo primero en el pago.'),
      })
      expect(await cerrar(l, id, 'STRIPE')).toEqual({ status: 'RESOLVED', replay: false })
    })

    it('🔴 el Stripe con que se cobró ya no está conectado: en efectivo o transferencia sí se cierra; «directo en mi Stripe», no', async () => {
      for (const method of ['CASH', 'BANK_TRANSFER'] as const) {
        const l = await liga()
        const id = await rebote(l)
        stripe.alLeer = SIN_ACCESO
        await expect(cerrar(l, id, 'STRIPE')).rejects.toMatchObject({ statusCode: 409, code: 'CHARGED_WITH_OTHER_STRIPE_ACCOUNT' })
        expect((await laFila(id)).status).toBe('REVERSED')
        expect(await cerrar(l, id, method)).toEqual({ status: 'RESOLVED', replay: false })
        expect(await laFila(id)).toMatchObject({ status: 'RESOLVED', reversal: { resolvedMethod: method } })
        stripe.normal()
      }
    })

    it('🔴 sin respuesta de Stripe no se cierra nada; ni el de otra liga, otra sucursal o uno que no rebotó', async () => {
      const [l, otra] = [await liga(), await liga()]
      const id = await rebote(l)
      stripe.alLeer = new Error('socket hang up')
      await expect(cerrar(l, id, 'CASH')).rejects.toMatchObject({ statusCode: 503, code: 'STRIPE_UNAVAILABLE' })
      stripe.normal()
      await expect(cerrar(otra, id, 'CASH')).rejects.toMatchObject({ statusCode: 404 })
      await expect(cerrar(l, id, 'CASH', { venueId: 'cotrasucursal00000000000' })).rejects.toMatchObject({ statusCode: 404 })
      const sano = await pedir(otra)
      await expect(cerrar(otra, sano.cardRefundId, 'CASH')).rejects.toMatchObject({ statusCode: 409, code: 'CARD_REFUND_NOT_REVERSED' })
      expect((await laFila(id)).status).toBe('REVERSED')
    })
  })

  it('🔴 «Ganancias» del SUPERADMIN resta la comisión que Stripe regresó de una liga; la liga se sigue contando una vez', async () => {
    const rango = { startDate: new Date(Date.now() - 86_400_000), endDate: new Date(Date.now() + 86_400_000) }
    const ganancias = async () => {
      const r = await getEarningsSummary(rango, { venueId: n.venueId })
      const serie = await getEarningsTimeSeries(rango, 'daily', { venueId: n.venueId })
      const redondo = (x: number) => Number(x.toFixed(2))
      return {
        total: redondo(r.totals.onlineFees),
        negocio: redondo(r.byVenue.find(v => v.venueId === n.venueId)?.onlineFees ?? 0),
        canal: redondo(r.byChannel.filter(c => c.ecommerceMerchantId === n.canalId).reduce((t, c) => t + c.fees, 0)),
        serie: redondo(serie.reduce((t, p) => t + p.onlineFees, 0)),
        volumen: r.totals.volume,
        cobros: r.totals.transactions,
      }
    }
    const mas = (g: Awaited<ReturnType<typeof ganancias>>, d: number, venta = 0) => ({
      ...Object.fromEntries((['total', 'negocio', 'canal', 'serie'] as const).map(k => [k, Number((g[k] + d).toFixed(2))])),
      volumen: g.volumen + venta,
      cobros: g.cobros + (venta ? 1 : 0),
    })
    const antes = await ganancias()
    const l = await liga({ ventaCents: 100_000 })
    await prisma.checkoutSession.create({
      data: {
        sessionId: `cs_test_liga_${llave()}`,
        ecommerceMerchantId: n.canalId,
        amount: 1_000,
        applicationFeeCents: l.feeCents,
        status: 'COMPLETED',
        expiresAt: new Date(Date.now() + 86_400_000),
      },
    })
    expect(await ganancias()).toEqual(mas(antes, 10, 1_000))
    expect((await pedir(l, { amount: 25_000 })).status).toBe('RECORDED')
    expect(await ganancias()).toEqual(mas(antes, 7.5, 1_000))
    // Sólo anotado: Stripe no regresó comisión, así que Avoqado la sigue ganando.
    await anotar(l, 10_000)
    expect(await ganancias()).toEqual(mas(antes, 7.5, 1_000))
  })

  describe('avisos al dueño y a los gerentes', () => {
    /** Los de ese reembolso a la tarjeta, por persona. */
    const avisosDe = async (cardRefundId: string) =>
      prisma.notification.findMany({
        where: { venueId: n.venueId, entityType: 'OnlineOrderCardRefund', entityId: cardRefundId },
        select: { recipientId: true, title: true, message: true, actionUrl: true, actionLabel: true },
        orderBy: { createdAt: 'asc' },
        take: 20,
      })
    /** El aviso sale después de contestar: se espera a que se guarde. */
    const esperar = async (cardRefundId: string) => {
      for (let i = 0; i < 40 && (await avisosDe(cardRefundId)).length < 2; i++) await new Promise(r => setTimeout(r, 50))
      return avisosDe(cardRefundId)
    }
    const unoPorCabeza = (l: Liga, avisos: Awaited<ReturnType<typeof avisosDe>>) => {
      expect(avisos.map(a => a.recipientId).sort()).toEqual([n.duena, n.gerente].sort())
      for (const a of avisos) expect(a).toMatchObject({ actionUrl: `payments/${l.paymentId}`, actionLabel: 'Ver pago' })
      return avisos[0]
    }

    it('🔴 quedó en camino y días después el banco no lo aceptó: avisa una vez, con enlace al pago, y no anota nada', async () => {
      const l = await liga()
      stripe.siguiente = 'PENDING'
      const r = await pedir(l)
      expect(r.status).toBe('PENDING')
      stripe.rebota((await laFila(r.cardRefundId)).stripeRefundId!)
      await advanceCardRefund(r.cardRefundId)
      await advanceCardRefund(r.cardRefundId)
      expect((await laFila(r.cardRefundId)).status).toBe('FAILED')
      expect(await reembolsosDe(l)).toEqual([])
      expect(unoPorCabeza(l, await esperar(r.cardRefundId))).toMatchObject({
        title: 'No salió un reembolso a la tarjeta',
        message:
          'Stripe no pudo regresar $500.00 a la tarjeta del cliente y ya no deja mandar otro a esa tarjeta: no se movió dinero ni se anotó nada. Devuélveselo de otra forma y anótalo en el pago.',
      })
      expect((await cardRefundDelPago(n.venueId, l.paymentId))!.available).toBe(false)
    })

    it.each([
      [
        '🔴 el cliente ya reclamó a su banco: dice que NO se lo dé por otro lado',
        { status: 'FAILED' as const, failureReason: 'charge_for_pending_refund_disputed' },
        'El cliente reclamó este cobro a su banco y Stripe detuvo el reembolso de $500.00: no se movió dinero ni se anotó nada. No se lo des por otro lado, le podría llegar dos veces: contesta el reclamo en tu Stripe.',
        false,
      ],
      [
        'lo cancelaron en su Stripe: se puede intentar otra vez, y el pago lo sigue ofreciendo',
        { status: 'CANCELED' as const, failureReason: null },
        'Stripe no pudo regresar $500.00 a la tarjeta del cliente: no se movió dinero ni se anotó nada. Abre el pago para intentarlo otra vez o devolverlo de otra forma.',
        true,
      ],
    ])('en camino y después no salió · %s', async (_caso, comoQuedo, message, seOfrece) => {
      const l = await liga()
      stripe.siguiente = 'PENDING'
      const r = await pedir(l)
      const { stripeRefundId } = await laFila(r.cardRefundId)
      Object.assign(stripe.devueltos.find(d => d.refundId === stripeRefundId)!, comoQuedo)
      await advanceCardRefund(r.cardRefundId)
      expect(unoPorCabeza(l, await esperar(r.cardRefundId))).toMatchObject({ title: 'No salió un reembolso a la tarjeta', message })
      expect((await cardRefundDelPago(n.venueId, l.paymentId))!.available).toBe(seOfrece)
    })

    it('si el rechazo sale al momento lo ve quien lo pidió: no se avisa', async () => {
      const l = await liga()
      stripe.rechaza = Object.assign(new Error('charge_already_refunded'), { type: 'StripeInvalidRequestError', statusCode: 400 })
      const r = await pedir(l)
      expect(r.status).toBe('FAILED')
      await new Promise(f => setTimeout(f, 300))
      expect(await avisosDe(r.cardRefundId)).toEqual([])
    })

    it('🔴 no se mandó porque ya lo había hecho en su Stripe: dice que falta anotar aquél y que no lo regrese otra vez', async () => {
      const l = await liga()
      stripe.respuesta = 'nunca'
      const r = await pedir(l)
      stripe.normal()
      stripe.porFuera(l.pi, 50_000)
      await advanceCardRefund(r.cardRefundId, new Date(Date.now() + 6 * 60_000))
      expect(unoPorCabeza(l, await esperar(r.cardRefundId))).toMatchObject({
        title: 'No salió un reembolso a la tarjeta',
        message:
          'Ese cobro ya tiene un reembolso hecho directo en tu Stripe: para no devolverlo dos veces, estos $500.00 no se mandaron. Abre el pago y anota ahí el que hiciste; no le regreses el dinero otra vez.',
      })
    })

    it('🔴 rebotó después de anotado: un solo aviso por persona aunque Stripe lo repita, con enlace al pago', async () => {
      const l = await liga()
      const r = await pedir(l)
      stripe.rebota((await laFila(r.cardRefundId)).stripeRefundId!)
      await Promise.all([advanceCardRefund(r.cardRefundId), advanceCardRefund(r.cardRefundId)])
      await advanceCardRefund(r.cardRefundId)
      expect(unoPorCabeza(l, await esperar(r.cardRefundId))).toMatchObject({
        title: 'Falló un reembolso a tarjeta',
        message:
          'El reembolso de $500.00 a la tarjeta del cliente falló en el banco. El dinero regresó a tu cuenta de Stripe. Antes de devolvérselo de otra forma, abre el pago y registra cómo.',
      })
    })
  })

  describe('un reembolso que se atoró avisa a una persona', () => {
    const EN_16 = () => new Date(Date.now() + 16 * 60_000)
    const casosDe = (cardRefundId: string) =>
      prisma.moneyAnomaly.findMany({ where: { stripeEventId: `oocr:STUCK:${cardRefundId}` }, take: 5 })
    const avisosDe = (cardRefundId: string) =>
      prisma.notification.findMany({ where: { venueId: n.venueId, entityId: cardRefundId }, orderBy: { createdAt: 'asc' }, take: 20 })
    const respiro = () => new Promise(r => setTimeout(r, 400))
    /** Un solo caso y un aviso por cabeza, aunque el barrido pase muchas veces. */
    const unaSolaVez = async (l: Liga, id: string, message: string) => {
      await respiro()
      const [caso, ...otros] = await casosDe(id)
      expect(otros).toEqual([])
      expect(caso).toMatchObject({
        category: 'PAYMENT_LINK_CARD_REFUND_STUCK',
        venueId: n.venueId,
        resolvedAt: null,
        expectedState: { paymentId: l.paymentId, cardRefundId: id },
      })
      expect(caso.amount!.toFixed(2)).toBe('500.00')
      const avisos = await avisosDe(id)
      expect(avisos.map(a => a.recipientId).sort()).toEqual([n.duena, n.gerente].sort())
      for (const a of avisos)
        expect(a).toMatchObject({
          title: 'Un reembolso a la tarjeta necesita revisión',
          message,
          actionUrl: `payments/${l.paymentId}`,
          actionLabel: 'Ver pago',
        })
    }
    const SIN_RESPUESTA =
      'Todavía no sabemos si salió el reembolso de $500.00 a la tarjeta del cliente. No se lo des por otro lado: Avoqado lo sigue intentando y le podría llegar dos veces. En el pago verás en qué queda.'
    const SIN_CONFIRMAR =
      'No pudimos confirmar con Stripe el reembolso de $500.00 a la tarjeta del cliente. Búscalo en tu Stripe antes de dárselo por otro lado: le podría llegar dos veces.'

    it('🔴 Stripe ya lo hizo y no se puede anotar', async () => {
      const l = await liga()
      stripe.espias.comision.mockRejectedValueOnce(new Error('sin comisión'))
      const { cardRefundId } = await pedir(l)
      expect((await laFila(cardRefundId)).status).toBe('SUCCEEDED')
      for (let i = 0; i < 3; i++) {
        stripe.espias.comision.mockRejectedValueOnce(new Error('sin comisión'))
        await expect(advanceCardRefund(cardRefundId, EN_16())).rejects.toThrow('sin comisión')
      }
      await unaSolaVez(
        l,
        cardRefundId,
        'Stripe ya regresó $500.00 a la tarjeta del cliente, pero no pudimos anotarlo en la venta. No se lo des por otro lado: Avoqado ya lo está revisando.',
      )
    })

    it('🔴 pasó días en camino, Stripe lo completa y el primer intento de anotarlo tropieza: no avisa; al siguiente se anota', async () => {
      const l = await liga()
      stripe.siguiente = 'PENDING'
      const { cardRefundId } = await pedir(l)
      stripe.de(l.pi)[0].status = 'SUCCEEDED'
      stripe.espias.comision.mockRejectedValueOnce(new Error('sin comisión'))
      await expect(advanceCardRefund(cardRefundId, EN_16())).rejects.toThrow('sin comisión')
      await respiro()
      expect(await casosDe(cardRefundId)).toEqual([])
      expect(await avisosDe(cardRefundId)).toEqual([])
      expect(await advanceCardRefund(cardRefundId, EN_16())).toBe('RECORDED')
      expect(await casosDe(cardRefundId)).toEqual([])
    })

    const atorado = async (l: Liga) => {
      stripe.espias.comision.mockRejectedValueOnce(new Error('sin comisión'))
      const { cardRefundId } = await pedir(l)
      stripe.espias.comision.mockRejectedValueOnce(new Error('sin comisión'))
      await expect(advanceCardRefund(cardRefundId, EN_16())).rejects.toThrow('sin comisión')
      expect((await casosDe(cardRefundId))[0].resolvedAt).toBeNull()
      return cardRefundId
    }

    it('🔴 se destrabó solo: su caso se cierra solo; si ya lo había cerrado una persona, se queda como ella lo dejó', async () => {
      const id = await atorado(await liga())
      expect(await advanceCardRefund(id, EN_16())).toBe('RECORDED')
      expect((await casosDe(id))[0]).toMatchObject({
        resolvedAt: expect.any(Date),
        resolvedBy: 'SYSTEM',
        resolutionKind: 'EXPLICADO',
        dueAt: null,
      })

      const otro = await atorado(await liga())
      const deLaPersona = { resolvedAt: new Date('2026-12-25T12:00:00Z'), resolvedBy: 'persona', resolution: 'lo vi en Stripe' }
      await prisma.moneyAnomaly.updateMany({ where: { stripeEventId: `oocr:STUCK:${otro}` }, data: deLaPersona })
      expect(await advanceCardRefund(otro, EN_16())).toBe('RECORDED')
      expect((await casosDe(otro))[0]).toMatchObject(deLaPersona)
    })

    it('🔴 estaba atorado y Stripe confirma que no salió: también se cierra', async () => {
      const l = await liga()
      stripe.rechaza = SIN_ACCESO
      const { cardRefundId } = await pedir(l)
      stripe.espias.listRefunds.mockRejectedValueOnce(SIN_ACCESO)
      await expect(advanceCardRefund(cardRefundId, EN_16())).rejects.toThrow('ya no da acceso')
      expect((await casosDe(cardRefundId))[0].resolvedAt).toBeNull()
      stripe.normal()
      stripe.porFuera(l.pi, 50_000)
      expect(await advanceCardRefund(cardRefundId, EN_16())).toBe('FAILED')
      expect((await casosDe(cardRefundId))[0]).toMatchObject({ resolvedAt: expect.any(Date), resolvedBy: 'SYSTEM' })
    })

    it('🔴 se mandó, y nunca se supo qué pasó porque la cuenta ya no da acceso', async () => {
      const l = await liga()
      stripe.rechaza = SIN_ACCESO
      const { cardRefundId } = await pedir(l)
      expect((await laFila(cardRefundId)).status).toBe('SENDING')
      for (let i = 0; i < 2; i++) {
        stripe.espias.listRefunds.mockRejectedValueOnce(SIN_ACCESO)
        await expect(advanceCardRefund(cardRefundId, EN_16())).rejects.toThrow('ya no da acceso')
      }
      await unaSolaVez(l, cardRefundId, SIN_RESPUESTA)
    })

    it('🔴 estaba en camino y la cuenta se desconectó: avisa; mientras sólo le falta saldo o Stripe falla un rato, no', async () => {
      const l = await liga()
      stripe.siguiente = 'PENDING'
      const { cardRefundId } = await pedir(l)
      await advanceCardRefund(cardRefundId, EN_16())
      stripe.espias.getRefund.mockRejectedValueOnce(new Error('socket hang up'))
      await expect(advanceCardRefund(cardRefundId, EN_16())).rejects.toThrow('socket hang up')
      await respiro()
      expect(await casosDe(cardRefundId)).toEqual([])
      expect(await avisosDe(cardRefundId)).toEqual([])

      for (let i = 0; i < 2; i++) {
        stripe.espias.getRefund.mockRejectedValueOnce(SIN_ACCESO)
        await expect(advanceCardRefund(cardRefundId, EN_16())).rejects.toThrow('ya no da acceso')
      }
      expect((await laFila(cardRefundId)).status).toBe('PENDING')
      await unaSolaVez(l, cardRefundId, SIN_CONFIRMAR)
    })
  })

  describe('un negocio de prueba que reembolsó una liga', () => {
    /** Con un reembolso anotado y otro que el banco regresó. */
    const demo = async (marca: string) => {
      const d = await negocioConLigas(RUN, marca)
      await prisma.venue.update({ where: { id: d.venueId }, data: { status: 'TRIAL' } })
      for (const rebota of [false, true]) {
        const l = await ligaPagada(d, stripe)
        const r = await pedir(l, { venueId: d.venueId, staffId: d.duena })
        if (rebota) await rebotar(r.cardRefundId)
      }
      return d
    }
    const quedan = async (venueId: string) => [
      await prisma.payment.count({ where: { venueId } }),
      await prisma.onlineOrderCardRefund.count({ where: { venueId } }),
      await prisma.onlineOrderCardRefundReversal.count({ where: { venueId } }),
    ]

    it('🔴 se puede convertir a real: la limpieza se lleva también sus reembolsos', async () => {
      const d = await demo('convertir')
      try {
        expect(await quedan(d.venueId)).toEqual([4, 2, 1])
        expect(await cleanDemoData(d.venueId, d.duena)).toMatchObject({ deletedPayments: 4 })
        expect(await quedan(d.venueId)).toEqual([0, 0, 0])
      } finally {
        await borrarNegocioConLigas(d)
      }
    })

    it('🔴 se puede borrar', async () => {
      const d = await demo('borrar')
      try {
        await deleteVenue(d.orgId, d.venueId)
        expect(await prisma.venue.count({ where: { id: d.venueId } })).toBe(0)
        expect(await quedan(d.venueId)).toEqual([0, 0, 0])
      } finally {
        await borrarNegocioConLigas(d)
      }
    })
  })

  describe('un «Cambio» con un reembolso de la liga en camino', () => {
    /** Una venta cobrada en una liga, lista para cambiar una prenda de $350 por otra de $450. */
    const venta = async () => {
      const s = await seedCardSale({ provider: 'BLUMON', amounts: [350] })
      await prisma.venue.update({ where: { id: s.venueId }, data: { seatCapExempt: true } })
      await prisma.product.update({ where: { id: s.products[3].id }, data: { price: 450 } })
      const { id: paymentId } = await prisma.payment.update({
        where: { id: s.payments[0].id },
        data: { processor: 'stripe', processorId: `pi_cambio_${RUN}_${++seq}` },
      })
      const enCamino = () =>
        prisma.onlineOrderCardRefund.create({
          data: {
            venueId: s.venueId,
            paymentId,
            merchantSnapshot: FOTO,
            key: llave(),
            amountCents: 10_000,
            reason: 'OTHER',
            staffId: s.staffId,
            requestHash: 'x',
            status: 'PENDING',
          },
        })
      const cambio = () =>
        cambios.createExchange(
          s.input(
            s.body({
              taken: [{ productId: s.products[3].id, quantity: 1 }],
              settlement: { kind: 'COLLECT', method: 'CARD_TERMINAL', expectedDifferenceCents: 10_000 },
            }),
          ),
        )
      const limpiar = async () => {
        await prisma.onlineOrderCardRefund.deleteMany({ where: { venueId: s.venueId } })
        await s.cleanup()
      }
      return { s, enCamino, cambio, limpiar }
    }

    it('🔴 crearlo: 409 que dice que Stripe lo está procesando, y no deja nada', async () => {
      const v = await venta()
      try {
        await v.enCamino()
        await expect(v.cambio()).rejects.toMatchObject({ statusCode: 409, code: 'CARD_REFUND_IN_PROGRESS' })
        expect(await prisma.exchange.count({ where: { venueId: v.s.venueId } })).toBe(0)
      } finally {
        await v.limpiar()
      }
    })

    it('🔴 cerrarlo cuando la terminal ya cobró la diferencia: nunca truena, queda en «Requiere revisión»', async () => {
      const v = await venta()
      try {
        const { exchange } = await v.cambio()
        await v.enCamino()
        await v.s.terminalCharge(exchange.newOrderId, 10_000)
        expect(await cambios.completeExchange({ venueId: v.s.venueId, exchangeId: exchange.id, actorStaffId: v.s.staffId })).toMatchObject({
          status: 'NEEDS_REVIEW',
          reviewReason: 'ORIGINAL_CHANGED_WHILE_PENDING',
        })
        expect(await prisma.exchangeCreditLink.count({ where: { exchangeId: exchange.id } })).toBe(0)
      } finally {
        await v.limpiar()
      }
    })
  })
})
