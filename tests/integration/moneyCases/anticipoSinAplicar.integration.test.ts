/**
 * Bandeja de casos de dinero (hz:fa9494ad:D14, línea 2), contra Postgres de verdad: una cuenta VIVA de una reserva con anticipo
 * pagado en línea que no lo trae aplicado abre UN caso por cuenta, sólo en las dos causas que dejan fuera la historia anterior a D14:
 *  (a) el anticipo se pagó después de nacer la cuenta, o (b) la cuenta ya trae el reverso de «Deshacer llegada» y está viva otra vez.
 * Las filas se siembran como las dejan sus escritores (la llegada, el deshacer, un cobro tardío).
 */
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import {
  abrirCasosDeAnticiposSinAplicar,
  CATEGORIA_ANTICIPO_SIN_APLICAR,
  llaveDeAnticipoSinAplicar,
} from '@/services/moneyCases/anticiposSinAplicar'
import { ensureReservationPrepaymentTender } from '@/services/reservation/reservationPrepaymentTender'
import { PREFIJO_DEL_DESHACER_DEL_ANTICIPO } from '@/services/reservation/reservationPrepaymentPredicates'
import { crearFixture, type Fixture } from '../payments/webhookCheckpoint.fixture'

let f: Fixture
let medio: { id: string; revision: number }
const HORA = 3_600_000
const DIA = 24 * HORA

beforeAll(async () => {
  f = await crearFixture('cas')
  medio = await ensureReservationPrepaymentTender(prisma, f.venueId)
})
afterEach(async () => {
  await prisma.moneyAnomaly.deleteMany({ where: { venueId: f.venueId } })
  await f.limpiar()
  await prisma.reservation.deleteMany({ where: { venueId: f.venueId } })
})
afterAll(async () => {
  await prisma.venueTenderTypeRevision.deleteMany({ where: { tenderType: { venueId: f.venueId } } })
  await prisma.venueTenderType.deleteMany({ where: { venueId: f.venueId } })
  await f.destruir()
})

let n = 0
/** Una reserva que ya llegó, con su anticipo de $150 pagado en línea en `pagado`. */
const reserva = (pagado: Date, extra: Partial<Prisma.ReservationUncheckedCreateInput> = {}) =>
  prisma.reservation.create({
    data: {
      venueId: f.venueId,
      confirmationCode: `CAS-${Date.now()}-${++n}`,
      startsAt: new Date(Date.now() - HORA),
      endsAt: new Date(),
      blockedEndsAt: new Date(),
      duration: 60,
      status: 'CHECKED_IN',
      guestName: 'Ana',
      depositAmount: new Prisma.Decimal('150.00'),
      depositStatus: 'PAID',
      depositPaidAt: pagado,
      depositProcessorRef: 'pi_cas',
      ...extra,
    },
  })
/** La cuenta de $400 de esa reserva, nacida en `abierta`. */
const cuenta = async (reservationId: string, abierta: Date, extra: Prisma.OrderUncheckedUpdateInput = {}) => {
  const venta = await f.nuevaVenta(400)
  return prisma.order.update({ where: { id: venta.id }, data: { reservationId, createdAt: abierta, ...extra } })
}
const cobro = (orderId: string, amount: string, extra: Partial<Prisma.PaymentUncheckedCreateInput> = {}) =>
  prisma.payment.create({
    data: {
      venueId: f.venueId,
      orderId,
      amount: new Prisma.Decimal(amount),
      tipAmount: new Prisma.Decimal(0),
      method: 'CASH',
      source: 'TPV',
      status: 'COMPLETED',
      type: 'REGULAR',
      feePercentage: new Prisma.Decimal(0),
      feeAmount: new Prisma.Decimal(0),
      netAmount: new Prisma.Decimal(amount),
      ...extra,
    },
  })
/** El anticipo «Pagado en línea» que la llegada aplica a la cuenta (o su reverso, en negativo). */
const enLinea = (orderId: string, amount: string, idempotencyKey: string, type: 'REGULAR' | 'REFUND' = 'REGULAR') =>
  cobro(orderId, amount, {
    type,
    method: 'OTHER',
    source: 'OTHER',
    fundsFlow: 'EXTERNAL_RECORDED',
    tenderTypeId: medio.id,
    tenderRevision: medio.revision,
    tenderLabel: 'Pagado en línea',
    idempotencyKey,
  })
const casosDe = (orderId: string) =>
  prisma.moneyAnomaly.findMany({ where: { stripeEventId: llaveDeAnticipoSinAplicar(orderId), category: CATEGORIA_ANTICIPO_SIN_APLICAR } })

describe('D14 · anticipo pagado en línea que la cuenta viva no trae', () => {
  it('🔴 (a) el anticipo se pagó después de abrir la cuenta ⇒ UN caso con negocio, reserva, monto por aplicar y causa; otra corrida no abre otro', async () => {
    const r = await reserva(new Date())
    const o = await cuenta(r.id, new Date(Date.now() - HORA))

    expect(await abrirCasosDeAnticiposSinAplicar()).toBeGreaterThanOrEqual(1)
    await abrirCasosDeAnticiposSinAplicar()

    const casos = await casosDe(o.id)
    expect(casos).toHaveLength(1)
    expect(casos[0]).toMatchObject({
      venueId: f.venueId,
      reservationId: r.id,
      amount: new Prisma.Decimal('150.00'),
      owner: 'Avoqado',
      resolvedAt: null,
    })
    expect(casos[0].dueAt!.getTime()).toBeGreaterThan(Date.now() + 2 * DIA)
    expect(casos[0].expectedState).toMatchObject({
      orderId: o.id,
      orderNumber: o.orderNumber,
      confirmationCode: r.confirmationCode,
      anticipoAplicado: '150.00',
    })
    expect(casos[0].observedState).toMatchObject({
      total: '400.00',
      deposito: '150.00',
      pagadoEnCaja: '0.00',
      anticipoAplicado: '0.00',
      causa: expect.stringContaining('después de abrir la cuenta'),
    })
  })

  it('🔴 (b) se deshizo la llegada y un cobro tardío reabrió la cuenta ⇒ UN caso con lo pagado en caja', async () => {
    const r = await reserva(new Date(Date.now() - 2 * DIA))
    const o = await cuenta(r.id, new Date(Date.now() - DIA))
    await enLinea(o.id, '150.00', `resdep:${o.id}`)
    await enLinea(o.id, '-150.00', `${PREFIJO_DEL_DESHACER_DEL_ANTICIPO}${o.id}`, 'REFUND')
    await cobro(o.id, '100.00')

    await abrirCasosDeAnticiposSinAplicar()

    const casos = await casosDe(o.id)
    expect(casos).toHaveLength(1)
    expect(casos[0].observedState).toMatchObject({ pagadoEnCaja: '100.00', causa: expect.stringContaining('Se deshizo la llegada') })
  })

  it('no abre si la cuenta trae su anticipo, si está cancelada o si el depósito se devuelve', async () => {
    const conAnticipo = await cuenta((await reserva(new Date())).id, new Date(Date.now() - HORA))
    await enLinea(conAnticipo.id, '150.00', `resdep:${conAnticipo.id}`)
    const cancelada = await cuenta((await reserva(new Date())).id, new Date(Date.now() - HORA), { status: 'CANCELLED' })
    const devuelto = await cuenta(
      (await reserva(new Date(), { depositStatus: 'REFUNDED', refundStatus: 'SUCCEEDED' })).id,
      new Date(Date.now() - HORA),
    )
    const devolviendose = await cuenta((await reserva(new Date(), { refundStatus: 'PENDING' })).id, new Date(Date.now() - HORA))

    await abrirCasosDeAnticiposSinAplicar()

    for (const o of [conAnticipo, cancelada, devuelto, devolviendose]) expect(await casosDe(o.id)).toHaveLength(0)
  })

  it('🔴 (a) con holgura: el pago quedó sellado unos minutos ANTES de la cuenta que no lo vio ⇒ abre el caso', async () => {
    const o = await cuenta((await reserva(new Date(Date.now() - HORA - 2 * 60_000))).id, new Date(Date.now() - HORA))

    await abrirCasosDeAnticiposSinAplicar()

    const [caso] = await casosDe(o.id)
    expect(caso).toBeDefined()
    // La causa dice lo que se ve sin afirmar el orden: la fecha del pago es ANTERIOR a la cuenta (c3 #2).
    expect((caso.observedState as { causa: string }).causa).toContain('minutos antes de nacer la cuenta')
    expect((caso.observedState as { causa: string }).causa).not.toContain('después de abrir la cuenta')
  })

  it('no abre la cuenta histórica: el anticipo se pagó antes de nacer la cuenta y nunca se deshizo', async () => {
    const o = await cuenta((await reserva(new Date(Date.now() - 2 * DIA))).id, new Date(Date.now() - DIA))

    await abrirCasosDeAnticiposSinAplicar()

    expect(await casosDe(o.id)).toHaveLength(0)
  })
})
