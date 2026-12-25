// tests/integration/online-ordering/card-refund-liga.integration.test.ts
/**
 * Integration (Postgres REAL) — hz:866db0a4:D5: el cobro de una liga de pago se devuelve a la tarjeta con la misma máquina de Pedidos en
 * línea. Stripe es de memoria (`ligaDeStripe.ts`); el libro, los candados y las filas son los de verdad.
 */
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { advanceCardRefund } from '@/services/online-ordering/card/refund.service'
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
// El recibo sale por correo: no es de esta prueba.
jest.mock('@/services/dashboard/receipt.dashboard.service', () => ({
  ...jest.requireActual('@/services/dashboard/receipt.dashboard.service'),
  generateAndStoreReceipt: jest.fn(async () => undefined),
}))

const RUN = `${Date.now()}${Math.floor(Math.random() * 1e4)}`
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
})
