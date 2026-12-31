/**
 * hz:52f90cc6:D12 · Una devolución con tarjeta de terminal resta de «En camino» y del próximo depósito, el mismo día que «Cuándo cae
 * (semana)» la descuenta, contra Postgres REAL. Antes nacía «ya depositada»: restaba de lo disponible y la venta seguía entera en camino.
 *
 * Correr (en la nube, con su propia base; el veredicto está en el CUERPO, no en el exit):
 *   AVQ_TREE=<worktree> ./scripts/avq-verify.sh avoqado-server npx jest --selectProjects integration --testPathPattern "devolucionRestaDeEnCamino" --ci
 */
import { randomUUID } from 'crypto'
import { Prisma } from '@prisma/client'
import { addDays } from 'date-fns'
import prisma from '@/utils/prismaClient'
import { recordFastPayment } from '@/services/tpv/payment.tpv.service'
import { recordRefund } from '@/services/tpv/refund.tpv.service'
import { issueRefund } from '@/services/dashboard/refund.dashboard.service'
import { asegurarCostoSincrono, costearYProyectarReembolso } from '@/services/payments/deferredTransactionCost.service'
import {
  getAvailableBalance,
  getBalanceByCardType,
  getSettlementCalendar,
  getSettlementTimeline,
} from '@/services/dashboard/availableBalance.dashboard.service'
import { getSettlementsLandingInWeek } from '@/services/dashboard/settlementCalendar.dashboard.service'
import { detectMissingSettlements } from '@/services/dashboard/settlementIncident.service'
import { crearFixture, exigirBaseDesechable, type Fixture } from './webhookCheckpoint.fixture'

jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { broadcastToUser: jest.fn(), getBroadcastingService: jest.fn(() => null) },
}))
jest.mock('@/services/dashboard/receipt.dashboard.service', () => ({ generateAndStoreReceipt: jest.fn(async () => undefined) }))
jest.setTimeout(120_000)

const TZ = 'America/Mexico_City'
const PLAZO = 3 // días naturales: lo de ayer y lo de hoy siguen en camino a cualquier hora en que corra la prueba
let f: Fixture

beforeAll(() => exigirBaseDesechable())
beforeEach(async () => {
  f = await crearFixture('d12')
  await f.conTarifas({ primary: { creditRate: 0.035, fixed: 2 } })
  await prisma.settlementConfiguration.updateMany({ where: { merchantAccountId: f.merchantId }, data: { settlementDays: PLAZO } })
})
afterEach(async () => {
  await prisma.settlementIncident.deleteMany({ where: { venueId: f.venueId } })
  await f.destruir()
})

/** Mueve un pago a hace N días, con la fecha guardada que habría tenido. */
const hace = async (paymentId: string, dias: number) => {
  if (!dias) return
  const p = await prisma.payment.findUniqueOrThrow({ where: { id: paymentId }, include: { transaction: true } })
  await prisma.payment.update({ where: { id: paymentId }, data: { createdAt: addDays(p.createdAt, -dias) } })
  const fecha = p.transaction?.estimatedSettlementDate
  if (fecha) await prisma.venueTransaction.update({ where: { paymentId }, data: { estimatedSettlementDate: addDays(fecha, -dias) } })
}
const cobrar = async (pesos: number, haceDias = 0) => {
  const p = await recordFastPayment(
    f.venueId,
    f.registroDeLaTerminal({
      attemptId: randomUUID(),
      amount: pesos * 100,
      tarjeta: { cardBrand: 'VISA', maskedPan: '****1234', entryMode: 'CHIP' },
    }),
    f.staffId,
  )
  await asegurarCostoSincrono(p.id)
  await hace(p.id, haceDias)
  return p as { id: string; orderId: string }
}
const enLaTerminal = async (cobro: { id: string; orderId: string }, pesos: number, haceDias = 0) => {
  const r = await recordRefund(
    f.venueId,
    {
      venueId: f.venueId,
      originalPaymentId: cobro.id,
      originalOrderId: cobro.orderId,
      amount: pesos * 100,
      reason: 'CUSTOMER_REQUEST',
      merchantAccountId: f.merchantId,
      authorizationNumber: `RF-${randomUUID().slice(0, 6)}`,
      referenceNumber: randomUUID(),
      isPartialRefund: false,
      currency: 'MXN',
      processor: 'angelpay',
      idempotencyKey: randomUUID(),
    } as Parameters<typeof recordRefund>[1],
    f.staffId,
  )
  await costearYProyectarReembolso(r.id, cobro.id)
  await hace(r.id, haceDias)
  return r.id as string
}
const movimiento = (paymentId: string) => prisma.venueTransaction.findUniqueOrThrow({ where: { paymentId } })
const saldo = async () => {
  const s = await getAvailableBalance(f.venueId)
  return {
    disponible: s.availableNow,
    enCamino: s.pendingSettlement,
    proximo: s.estimatedNextSettlement.amount,
    dia: s.estimatedNextSettlement.date,
    faltaDescontar: s.pendingDeduction,
  }
}
/** Lo que «Cuándo cae» dice de cada día, sin los días en $0. */
const semana = async () => {
  const w = await getSettlementsLandingInWeek(f.venueId, addDays(new Date(), -15), addDays(new Date(), 15), TZ)
  return w.days.filter(d => d.net !== 0).map(d => d.net)
}
const credito = async () => {
  const c = (await getBalanceByCardType(f.venueId)).find(x => x.cardType === 'CREDIT')!
  return { acreditado: c.settledAmount, enCamino: c.pendingAmount }
}
const guardado = async () =>
  (await getSettlementCalendar(f.venueId, { from: addDays(new Date(), -15), to: addDays(new Date(), 15) })).map(d => d.totalNetAmount)

it('venta de $100 devuelta completa el mismo día: no hay próximo depósito ni nada en camino', async () => {
  const cobro = await cobrar(100)
  expect(await saldo()).toMatchObject({ disponible: 0, enCamino: 94.5, proximo: 94.5 })

  await enLaTerminal(cobro, 100)

  expect(await saldo()).toEqual({ disponible: 0, enCamino: 0, proximo: 0, dia: null, faltaDescontar: 0 })
  expect(await semana()).toEqual([])
  expect(await credito()).toEqual({ acreditado: 0, enCamino: 0 })
  expect(await guardado()).toEqual([0])
  const hoy = { from: addDays(new Date(), -1), to: addDays(new Date(), 1) }
  expect((await getSettlementTimeline(f.venueId, hoy)).map(e => e.status)).toEqual(['PENDING'])
})

it('devuelta en parte con otra venta ese día: el próximo depósito es el mismo número que «Cuándo cae»', async () => {
  const cobro = await cobrar(100)
  await cobrar(300)
  await enLaTerminal(cobro, 40)

  const s = await saldo()
  expect(s.proximo).toBe((await semana())[0])
  expect(s).toMatchObject({ disponible: 0, enCamino: s.proximo, faltaDescontar: 0 })
  expect(await credito()).toEqual({ acreditado: 0, enCamino: s.enCamino })
  expect(await guardado()).toEqual([s.proximo])
})

it('la venta ya cayó y se devuelve después: resta del siguiente depósito, no de lo que ya está en el banco', async () => {
  const vieja = await cobrar(100, 10)
  await enLaTerminal(vieja, 100)
  expect(await saldo()).toEqual({ disponible: 94.5, enCamino: -94.5, proximo: 0, dia: null, faltaDescontar: 94.5 })

  await cobrar(300)
  expect(await saldo()).toMatchObject({ disponible: 94.5, enCamino: 193, proximo: 193, faltaDescontar: 0 }) // cae el mismo día que la venta: la semana ya dice 193
})

it('un día que sale negativo no se enseña como depósito: se descuenta del siguiente que sí trae dinero', async () => {
  const vieja = await cobrar(100, 10)
  await enLaTerminal(vieja, 100, 1)
  await cobrar(300)

  const s = await saldo()
  expect(await semana()).toEqual([94.5, -94.5, 287.5])
  expect(s).toMatchObject({ enCamino: 193, proximo: 193, faltaDescontar: 94.5 }) // 287.50 − 94.50: lo que separa a los dos números
  expect(s.dia!.toLocaleDateString('en-CA', { timeZone: TZ })).toBe(
    addDays(new Date(), PLAZO).toLocaleDateString('en-CA', { timeZone: TZ }),
  )
})

it('pasado el día negativo, lo que faltó por descontar sigue restando del siguiente depósito y de «En camino»', async () => {
  const vieja = await cobrar(100, 10)
  await enLaTerminal(vieja, 100, 5) // ese día no hubo ventas: el banco no pudo descontarla de ningún depósito
  expect(await saldo()).toEqual({ disponible: 94.5, enCamino: -94.5, proximo: 0, dia: null, faltaDescontar: 94.5 })

  await cobrar(300)
  expect(await saldo()).toMatchObject({ disponible: 94.5, enCamino: 193, proximo: 193, faltaDescontar: 94.5 })
})

it('si después del día negativo ya cayó un depósito que lo cubre, el siguiente llega completo', async () => {
  const vieja = await cobrar(100, 10)
  await enLaTerminal(vieja, 100, 6)
  await cobrar(200, 5)
  await cobrar(300)
  expect(await saldo()).toMatchObject({ disponible: 191, enCamino: 287.5, proximo: 287.5, faltaDescontar: 0 })
})

it('un depósito confirmado a mano también cubre lo que se devolvió ese día', async () => {
  const cobro = await cobrar(300, 5)
  await enLaTerminal(cobro, 100, 5)
  await prisma.venueTransaction.update({ where: { paymentId: cobro.id }, data: { status: 'SETTLED' } })
  await cobrar(200)
  expect(await saldo()).toMatchObject({ enCamino: 191, proximo: 191 })
})

it('ya cayó también la devolución: sale sola de «En camino»', async () => {
  const vieja = await cobrar(100, 10)
  await enLaTerminal(vieja, 100, 10)
  expect(await saldo()).toEqual({ disponible: 0, enCamino: 0, proximo: 0, dia: null, faltaDescontar: 0 })
})

it('desde el panel a la misma tarjeta es igual; la de una venta en efectivo no baja ningún depósito', async () => {
  const tarjeta = await cobrar(100)
  await cobrar(300)
  const efectivo = await recordFastPayment(
    f.venueId,
    { ...f.registroDeLaTerminal({ attemptId: randomUUID(), sinMerchant: true }), method: 'CASH' },
    f.staffId,
  )
  const devolver = async (paymentId: string) =>
    (
      await issueRefund({
        venueId: f.venueId,
        paymentId,
        amount: 10000,
        reason: 'OTHER',
        staffId: f.staffId,
        idempotencyKey: `panel-${randomUUID().slice(0, 12)}`,
      })
    ).refundId
  const aLaTarjeta = await devolver(tarjeta.id)
  // El panel la costea y la fecha solo, después de guardar.
  await f.esperar(async () => !!(await movimiento(aLaTarjeta)).estimatedSettlementDate)

  expect(await movimiento(aLaTarjeta)).toMatchObject({ status: 'PENDING', netSettlementAmount: new Prisma.Decimal(-94.5) })
  expect(await movimiento(await devolver(efectivo.id))).toMatchObject({ status: 'SETTLED', estimatedSettlementDate: null })
  expect(await saldo()).toMatchObject({ enCamino: 287.5, proximo: 287.5 })
})

it('mientras su costo no llega, la devolución ya está del lado de su venta', async () => {
  const cobro = await cobrar(100)
  const refundId = await enLaTerminal(cobro, 100)
  await prisma.transactionCost.delete({ where: { paymentId: refundId } })
  await prisma.venueTransaction.update({
    where: { paymentId: refundId },
    data: { estimatedSettlementDate: null, netSettlementAmount: null, settlementConfigId: null },
  })
  expect((await saldo()).disponible).toBe(0)

  await costearYProyectarReembolso(refundId, cobro.id)
  expect(await movimiento(refundId)).toMatchObject({ estimatedSettlementDate: expect.any(Date), settlementConfigId: expect.any(String) })
  expect((await saldo()).enCamino).toBe(0)
})

it('si la regla de depósito se da de alta después, el trabajo que repara la venta también le pone fecha a su devolución', async () => {
  await f.sinLiquidacion()
  const cobro = await cobrar(100)
  const refundId = await enLaTerminal(cobro, 100)
  expect((await movimiento(refundId)).estimatedSettlementDate).toBeNull()

  await f.conLiquidacion()
  await asegurarCostoSincrono(cobro.id)

  expect(await movimiento(cobro.id)).toMatchObject({ estimatedSettlementDate: expect.any(Date) })
  expect(await movimiento(refundId)).toMatchObject({ estimatedSettlementDate: expect.any(Date), settlementConfigId: expect.any(String) })
  expect(await guardado()).toEqual([0])
})

it('un cobro viejo que Avoqado no deposita (guardado depositado y sin fecha): su devolución queda del mismo lado', async () => {
  const cobro = await cobrar(100, 10)
  await prisma.transactionCost.delete({ where: { paymentId: cobro.id } })
  await prisma.venueTransaction.update({
    where: { paymentId: cobro.id },
    data: { status: 'SETTLED', estimatedSettlementDate: null, netSettlementAmount: null, settlementConfigId: null },
  })
  await prisma.payment.update({ where: { id: cobro.id }, data: { fundsFlow: null, feeAmount: 0, netAmount: 100 } })
  const { refundId } = await issueRefund({
    venueId: f.venueId,
    paymentId: cobro.id,
    amount: 10000,
    reason: 'OTHER',
    staffId: f.staffId,
    idempotencyKey: `panel-${randomUUID().slice(0, 12)}`,
  })
  expect(await movimiento(refundId)).toMatchObject({ status: 'SETTLED' })
  expect(await saldo()).toEqual({ disponible: 0, enCamino: 0, proximo: 0, dia: null, faltaDescontar: 0 }) // nadie le debe nada al procesador
})

it('una devolución que ya debió descontarse no abre la incidencia «no llegó tu depósito»; la venta sí', async () => {
  const cobro = await cobrar(100)
  const refundId = await enLaTerminal(cobro, 100)
  const ayer = addDays(new Date(), -1)
  await prisma.venueTransaction.updateMany({ where: { venueId: f.venueId }, data: { estimatedSettlementDate: ayer } })

  await detectMissingSettlements()

  const incidencias = await prisma.settlementIncident.findMany({ where: { venueId: f.venueId }, select: { transactionId: true } })
  expect(incidencias).toEqual([{ transactionId: (await movimiento(cobro.id)).id }])
  expect((await movimiento(refundId)).status).toBe('PENDING')
})
