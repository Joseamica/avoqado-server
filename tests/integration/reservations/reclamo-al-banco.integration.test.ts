/**
 * Integration (REAL DB) — hz:0e9fdf20:D5: el cliente le reclama a su banco el anticipo o el depósito de su cita. La cita queda como dice el
 * banco, y si le da la razón al negocio vuelve a como estaba. Un `describe` por tarea del plan. Los reclamos llegan ya leídos de Stripe, que
 * va simulado; la base es real.
 *
 * Antes: ese pago se seguía descontando en la caja o devolviendo, con el dinero ya retirado por el banco.
 */
process.env.NODE_ENV = process.env.NODE_ENV || 'test'

const provider = { refund: jest.fn(), listRefunds: jest.fn(), getRefund: jest.fn(), listAccountRefunds: jest.fn() }
jest.mock('@/services/payments/provider-registry', () => ({ __esModule: true, getProvider: () => provider }))
const emitir = jest.fn()
jest.mock('@/communication/sockets', () => {
  const manager = { getBroadcastingService: () => ({ broadcastNewNotification: emitir }) }
  return { __esModule: true, default: manager, socketManager: manager }
})

import '../../__helpers__/integration-setup'
import { Prisma, StaffRole, type Reservation } from '@prisma/client'
import { logAction } from '@/services/dashboard/activity-log.service'
import { cancelClassSession, getClassSession } from '@/services/dashboard/classSession.dashboard.service'
import { cancelReservation, markNoShow, rescheduleClassReservation } from '@/services/dashboard/reservation.dashboard.service'
import { computePrepaidOutsideSales } from '@/services/dashboard/salesSummaryCobradoPorAdelantado'
import emailService from '@/services/email.service'
import { abrirCasosDeAnticiposSinAplicar, CATEGORIA_ANTICIPO_SIN_APLICAR } from '@/services/moneyCases/anticiposSinAplicar'
import { CATEGORIA_ANTICIPO_SIN_RESPUESTA, CATEGORIA_SOBRANTE_DEL_ANTICIPO } from '@/services/moneyCases/anticiposSinRespuesta'
import { abrirCasosDeDepositosRechazados, CATEGORIA_DEVOLUCION_RECHAZADA } from '@/services/moneyCases/depositosRechazados'
import { CATEGORIA_COBRO_EN_CANCELADA, registrarCobroDelDeposito } from '@/services/payments/cobroDelDeposito'
import {
  CATEGORIA_DEVOLUCION_TARDA,
  devolucionPedida,
  devolverDepositoPedido,
  reintentarDevolucionesPedidas,
} from '@/services/payments/devolucionDelDeposito'
import { CATEGORIA_DEVUELTO_POR_FUERA, registrarDevolucionesPorFuera } from '@/services/payments/devolucionesPorFuera'
import type { DisputeState } from '@/services/payments/providers/provider.interface'
import { aplicarReclamosDeCitas, CATEGORIA_RECLAMO_DE_CITA } from '@/services/payments/reclamoDeCita'
import type { Lectura } from '@/services/payments/reclamoDeVenta'
import {
  anticipoEnLaFicha,
  cobradoSoloLoQueFaltaba,
  depositDecisionDe,
  devolverAnticipo,
  pedirAnticipo,
  quedarseConElDeposito,
} from '@/services/reservation/anticipoDelPersonal.service'
import * as avisosDeClase from '@/services/reservation/avisosDeClase'
import { checkInReservationAndOpenOrder, deshacerLlegada } from '@/services/reservation/checkIn.service'
import { checkInByIdentifier } from '@/services/reservation/kioskCheckIn.service'
import { consumeKioskQr, issueKioskQrKey, kioskQrSecret, signKioskQr } from '@/services/reservation/kioskQr.service'
import { descontadoEnSusCuentas } from '@/services/reservation/preguntaDelAnticipo'
import { ensureReservationPrepaymentTender } from '@/services/reservation/reservationPrepaymentTender'
import { enLaCitaAceptado } from '@/services/reservation/saldoEnLaCita'
import prisma from '@/utils/prismaClient'

jest.setTimeout(60_000)

const RUN = Date.now()
const HORA = 3_600_000
const DIA = 24 * HORA
const AHORA = new Date()
const en = (dias: number) => new Date(AHORA.getTime() + dias * DIA)
const hace = (ms: number) => new Date(Date.now() - ms)
const pesos = (n: number) => new Prisma.Decimal(n)
const alAzar = () => Math.random().toString(36).slice(2, 10)
const cobro = (hoy: string, enLaCita: string) => ({ v: 1, total: '800.00', hoy, enLaCita, precioVariable: false })

type Extra = Partial<Prisma.ReservationUncheckedCreateInput>
const RECLAMO = (cita: Pick<Reservation, 'id' | 'depositProcessorRef'>, extra: Partial<DisputeState> = {}): DisputeState => ({
  id: `du_${alAzar()}${alAzar()}`,
  status: 'needs_response',
  reason: 'fraudulent',
  amountCents: 30_000,
  currency: 'MXN',
  chargeAmountCents: 30_000,
  amountRefundedCents: 0,
  dueBy: new Date('2027-01-14T23:59:59Z'),
  paymentIntentId: cita.depositProcessorRef,
  metadata: { reservationId: cita.id },
  ...extra,
})

describe('D5 · el cliente reclama a su banco el pago de su cita (integration, real DB)', () => {
  let orgId: string | undefined
  let providerId: string
  let n: Negocio
  /** $800. */
  let servicioId: string
  /** $250. */
  let claseId: string
  const staffIds: string[] = []

  async function persona(venueId: string, role: StaffRole) {
    const { id } = await prisma.staff.create({
      data: { email: `itest-d5-${RUN}-${alAzar()}@example.test`, firstName: 'IT', lastName: role },
    })
    staffIds.push(id)
    await prisma.staffVenue.create({ data: { staffId: id, venueId, role } })
    return id
  }
  /** Un negocio con dueño, gerente y mesero, y su cuenta en línea. */
  async function negocio(o: { sinGente?: boolean } = {}) {
    const marca = `${RUN}-${alAzar()}`
    const { id: venueId } = await prisma.venue.create({
      data: { name: 'ITEST D5', slug: `itest-d5-${marca}`, organizationId: orgId!, timezone: 'America/Mexico_City' },
    })
    const { id } = await prisma.ecommerceMerchant.create({
      data: {
        venueId,
        businessName: 'Pagos en línea de prueba',
        contactEmail: `itest-${marca}@example.test`,
        publicKey: `pk_test_${marca}`,
        secretKeyHash: `hash-${marca}`,
        providerId,
        providerMerchantId: `acct_${marca}`,
        providerCredentials: {},
      },
    })
    const gente = o.sinGente ? [] : [await persona(venueId, StaffRole.OWNER), await persona(venueId, StaffRole.MANAGER)].sort()
    if (!o.sinGente) await persona(venueId, StaffRole.WAITER)
    return { id, venueId, gente }
  }
  type Negocio = Awaited<ReturnType<typeof negocio>>

  /** Dejó $300 de $800 al reservar en línea; el resto se paga en la cita. */
  const EN_LINEA = (): Extra => ({
    channel: 'WEB',
    status: 'CONFIRMED',
    depositRequestedAt: null,
    depositAmount: pesos(300),
    depositStatus: 'PAID',
    depositPaidAt: hace(DIA),
    depositProcessorRef: `pi_d5_${RUN}_${alAzar()}`,
    refundStatus: null,
    cobroAceptado: cobro('300.00', '500.00'),
  })
  const PAGO_TODO = (): Extra => ({ ...EN_LINEA(), depositAmount: pesos(800), cobroAceptado: cobro('800.00', '0.00') })
  /** $300 de anticipo que pidió RECEPCIÓN. */
  const DEL_PERSONAL = (): Extra => ({
    ...EN_LINEA(),
    channel: 'DASHBOARD',
    depositRequestedAt: hace(2 * DIA),
    cobroAceptado: Prisma.DbNull,
  })
  const EMPEZADA = (): Extra => ({ startsAt: hace(HORA), endsAt: hace(HORA / 2), blockedEndsAt: hace(HORA / 2) })
  const NO_ASISTIO = (): Extra => ({ ...EN_LINEA(), ...EMPEZADA(), status: 'NO_SHOW', noShowAt: hace(HORA / 4) })
  const CANCELADA = (): Extra => ({ ...EN_LINEA(), status: 'CANCELLED', cancelledAt: new Date() })
  /** Cancelada, con su devolución ya intentada una vez hace 7 horas: le toca otro intento. */
  const DEVOLVIENDOSE = (): Extra => ({
    ...CANCELADA(),
    ...devolucionPedida(hace(7 * HORA)),
    refundRetryCount: 1,
    refundProcessorRef: `re_${alAzar()}`,
  })

  /** Una cita de $800 dentro de una hora. */
  const mk = (extra: Extra = EN_LINEA(), de: Negocio = n) =>
    prisma.reservation.create({
      data: {
        venueId: de.venueId,
        productId: de === n ? servicioId : null,
        confirmationCode: `ITEST-D5-${RUN}-${alAzar().toUpperCase()}`,
        startsAt: new Date(Date.now() + HORA),
        endsAt: new Date(Date.now() + 2 * HORA),
        blockedEndsAt: new Date(Date.now() + 2 * HORA),
        duration: 60,
        guestName: 'Ana',
        statusLog: [{ status: 'CONFIRMED', at: new Date().toISOString(), by: null }],
        ecommerceMerchantId: de.id,
        ...extra,
      },
    })
  /** Una clase de $250 para 20. */
  const claseA = (startsAt: Date, status: 'SCHEDULED' | 'CANCELLED' = 'SCHEDULED') =>
    prisma.classSession.create({
      data: {
        venueId: n.venueId,
        productId: claseId,
        startsAt,
        endsAt: new Date(startsAt.getTime() + HORA),
        duration: 60,
        capacity: 20,
        status,
      },
    })
  const leer = (id: string) => prisma.reservation.findUniqueOrThrow({ where: { id } })
  const cambiar = (id: string, data: Prisma.ReservationUncheckedUpdateInput) => prisma.reservation.update({ where: { id }, data })
  /** La revisión de una hora: los reclamos de la cuenta, como los dice HOY el banco. */
  const pasa = (r: DisputeState, status = r.status, ahora = AHORA, de: Negocio = n, lectura?: Lectura) =>
    aplicarReclamosDeCitas(de, [{ ...r, status }], ahora, lectura)
  /** Dos revisiones encimadas: `s` = a qué segundo empezó a leer a Stripe; tardó 2. */
  const leyo = (s: number) => ({ empezo: new Date(AHORA.getTime() + s * 1_000), termino: new Date(AHORA.getTime() + (s + 2) * 1_000) })
  const casoDe = (r: DisputeState) =>
    prisma.moneyAnomaly.findUnique({
      where: { stripeEventId_category: { stripeEventId: `reclamo:${r.id}`, category: CATEGORIA_RECLAMO_DE_CITA } },
    })
  /** La bitácora va simulada en toda integración: las acciones de esta cita. */
  const rastros = (id: string) => (logAction as jest.Mock).mock.calls.flatMap(([a]) => (a.entityId === id ? [a.action] : []))

  /** El banco lo está decidiendo, o terminó bien: nada que hacer para una persona. */
  const CERRADO = { resolvedBy: 'SYSTEM', resolutionKind: 'EXPLICADO', dueAt: null }
  const ABIERTO = { resolvedAt: null, resolvedBy: null, resolutionKind: null }
  const PAGADA = { depositStatus: 'PAID', refundStatus: null, depositRefundedAt: null }
  const EN_DISPUTA = { depositStatus: 'DISPUTED', refundStatus: null, depositRefundedAt: null }
  const PERDIDA = { depositStatus: 'REFUNDED', refundStatus: null, depositRefundedAt: AHORA }

  beforeAll(async () => {
    orgId = (await prisma.organization.create({ data: { name: 'ITEST D5 Org', email: `itest-d5-${RUN}@test.com`, phone: '5550000000' } }))
      .id
    providerId = (
      await prisma.paymentProvider.upsert({
        where: { code: 'STRIPE_CONNECT' },
        create: { code: 'STRIPE_CONNECT', name: 'Stripe Connect', type: 'PAYMENT_PROCESSOR', countryCode: ['MX'] },
        update: {},
      })
    ).id
    n = await negocio()
    const { id: categoryId } = await prisma.menuCategory.create({ data: { venueId: n.venueId, name: 'Servicios', slug: `d5-${RUN}` } })
    const producto = async (name: string, price: number, type: 'APPOINTMENTS_SERVICE' | 'CLASS') =>
      (
        await prisma.product.create({
          data: { venueId: n.venueId, sku: `D5-${name}-${RUN}`, name, type, duration: 60, categoryId, price: pesos(price) },
        })
      ).id
    servicioId = await producto('Tinte', 800, 'APPOINTMENTS_SERVICE')
    claseId = await producto('Yoga', 250, 'CLASS')
  })
  beforeEach(() => {
    emitir.mockReset()
    ;(logAction as jest.Mock).mockClear()
    // Stripe: nada devuelto todavía, y lo que se pida sale bien.
    provider.getRefund.mockReset().mockRejectedValue(new Error('no contestó'))
    provider.listRefunds.mockReset().mockResolvedValue([])
    provider.listAccountRefunds.mockReset().mockResolvedValue([])
    provider.refund.mockReset().mockImplementation(async () => ({ refundId: `re_${alAzar()}`, status: 'SUCCEEDED' }))
  })
  afterAll(async () => {
    if (!orgId) return
    const venues = { venue: { organizationId: orgId } }
    const ids = (await prisma.venue.findMany({ where: { organizationId: orgId }, select: { id: true }, take: 100 })).map(v => v.id)
    await prisma.notification.deleteMany({ where: { venueId: { in: ids } } })
    await prisma.activityLog.deleteMany({ where: { venueId: { in: ids } } })
    await prisma.moneyAnomaly.deleteMany({ where: { venueId: { in: ids } } })
    await prisma.payment.deleteMany({ where: venues })
    await prisma.order.deleteMany({ where: venues })
    await prisma.venueTenderTypeRevision.deleteMany({ where: { tenderType: venues } })
    await prisma.venueTenderType.deleteMany({ where: venues })
    await prisma.reservation.deleteMany({ where: venues })
    await prisma.customer.deleteMany({ where: venues })
    await prisma.classSession.deleteMany({ where: venues })
    await prisma.ecommerceMerchant.deleteMany({ where: venues })
    await prisma.product.deleteMany({ where: venues })
    await prisma.menuCategory.deleteMany({ where: venues })
    await prisma.staffVenue.deleteMany({ where: venues })
    await prisma.staff.deleteMany({ where: { id: { in: staffIds } } })
    await prisma.venue.deleteMany({ where: { organizationId: orgId } })
    await prisma.organization.delete({ where: { id: orgId } })
  })

  describe('T2 · la cita queda como dice el banco', () => {
    it('consulta del banco: la cita no cambia y nace su caso', async () => {
      const c = await mk(DEL_PERSONAL())
      const r = RECLAMO(c, { status: 'warning_needs_response' })
      await pasa(r)
      expect(await leer(c.id)).toEqual(c)
      expect(await casoDe(r)).toMatchObject({
        ...CERRADO,
        venueId: n.venueId,
        reservationId: c.id,
        amount: pesos(300),
        expectedState: { disputeId: r.id, paymentIntentId: c.depositProcessorRef, merchantId: n.id },
        observedState: {
          estado: 'warning_needs_response',
          etapa: 'CONSULTA',
          avisada: 'CONSULTA',
          limite: '2027-01-14T23:59:59.000Z',
          razon: 'fraudulent',
        },
      })
      expect(rastros(c.id)).toEqual([])
    })

    it('el banco retiró el dinero: DISPUTED, y el caso guarda cómo estaba', async () => {
      const c = await mk()
      const r = RECLAMO(c)
      await pasa(r)
      expect(await leer(c.id)).toMatchObject({ status: 'CONFIRMED', ...EN_DISPUTA })
      expect(await casoDe(r)).toMatchObject({
        ...CERRADO,
        reservationId: c.id,
        expectedState: { comoEstaba: { depositStatus: 'PAID', refundStatus: null } },
        observedState: { estado: 'needs_response', etapa: 'RETIRADO' },
      })
    })

    it('la misma lectura otra vez no cambia nada: ni la cita, ni el caso, ni otra bitácora', async () => {
      const c = await mk()
      const r = RECLAMO(c)
      await pasa(r)
      const antes = [await leer(c.id), await casoDe(r)]
      await pasa(r, r.status, en(1))
      expect([await leer(c.id), await casoDe(r)]).toEqual(antes)
      expect(rastros(c.id)).toEqual(['RESERVATION_DEPOSIT_DISPUTED'])
    })

    it('cerrada la consulta: el caso se cierra y la cita sigue PAID', async () => {
      const c = await mk()
      const r = RECLAMO(c, { status: 'warning_needs_response' })
      await pasa(r)
      await pasa(r, 'warning_closed')
      expect(await leer(c.id)).toEqual(c)
      expect(await casoDe(r)).toMatchObject({ ...CERRADO, resolution: 'El banco cerró la consulta sin quitar el dinero' })
      // Uno que se ve por primera vez ya cerrado no deja nada.
      const visto = RECLAMO(c, { status: 'warning_closed' })
      await pasa(visto)
      expect(await casoDe(visto)).toBeNull()
    })

    it('ganado: PAID otra vez y el caso cerrado', async () => {
      const c = await mk(PAGO_TODO())
      const r = RECLAMO(c, { amountCents: 80_000, chargeAmountCents: 80_000 })
      await pasa(r)
      expect(await leer(c.id)).toMatchObject(EN_DISPUTA)
      await pasa(r, 'won')
      expect(await leer(c.id)).toMatchObject(PAGADA)
      expect(await casoDe(r)).toMatchObject({ ...CERRADO, resolution: 'El banco le dio la razón al negocio' })
    })

    it('perdido: REFUNDED, depositRefundedAt, y el Resumen de ventas resta los $300 ese día', async () => {
      const c = await mk()
      const r = RECLAMO(c)
      await pasa(r)
      // Un día que no usa ninguna otra prueba.
      const ese = new Date('2027-03-05T18:00:00.000Z')
      const resumen = () => computePrepaidOutsideSales(n.venueId, new Date('2027-03-05T06:00:00Z'), new Date('2027-03-06T05:59:59.999Z'))
      expect(await resumen()).toMatchObject({ reservationDeposits: 0, reservationDepositsRefunded: 0 })
      await pasa(r, 'lost', ese)
      expect(await leer(c.id)).toMatchObject({ depositStatus: 'REFUNDED', refundStatus: null, depositRefundedAt: ese })
      expect(await resumen()).toMatchObject({ reservationDeposits: -300, reservationDepositsRefunded: 300 })
    })

    it('perdido: el caso queda abierto para una persona, con plazo nuevo', async () => {
      const r = RECLAMO(await mk())
      await pasa(r)
      await pasa(r, 'lost', en(20))
      expect(await casoDe(r)).toMatchObject({ ...ABIERTO, resolution: null, escalatedAt: null, dueAt: en(23) })
    })

    it('nació y se perdió entre dos revisiones: REFUNDED directo, y el caso guarda cómo estaba', async () => {
      const c = await mk()
      const r = RECLAMO(c, { status: 'lost' })
      await pasa(r)
      expect(await leer(c.id)).toMatchObject(PERDIDA)
      expect(await casoDe(r)).toMatchObject({
        ...ABIERTO,
        expectedState: { comoEstaba: { depositStatus: 'PAID', refundStatus: null } },
        observedState: { etapa: 'PERDIDO' },
      })
    })

    it('perdido y luego ganado: vuelve a PAID sin depositRefundedAt', async () => {
      const c = await mk()
      const r = RECLAMO(c)
      for (const estado of ['needs_response', 'lost']) await pasa(r, estado)
      expect(await leer(c.id)).toMatchObject(PERDIDA)
      await pasa(r, 'won')
      expect(await leer(c.id)).toMatchObject(PAGADA)
      expect(await casoDe(r)).toMatchObject(CERRADO)
    })

    it('perdido y luego en apelación: la cita sigue REFUNDED', async () => {
      const c = await mk()
      const r = RECLAMO(c)
      for (const estado of ['needs_response', 'lost', 'appeal_under_review']) await pasa(r, estado)
      expect(await leer(c.id)).toMatchObject(PERDIDA)
      expect(await casoDe(r)).toMatchObject({ ...ABIERTO, observedState: { estado: 'appeal_under_review', etapa: 'REVISAR' } })
      await pasa(r, 'won')
      expect(await leer(c.id)).toMatchObject(PAGADA)
    })

    it('retenido en «No asistió»: DISPUTED, y al ganar vuelve a FORFEITED', async () => {
      const retenida = () => mk({ ...NO_ASISTIO(), depositStatus: 'FORFEITED' })
      const [sigue, corregida] = [await retenida(), await retenida()]
      const reclamos = [RECLAMO(sigue), RECLAMO(corregida)]
      for (const r of reclamos) await pasa(r)
      expect(await leer(sigue.id)).toMatchObject({ status: 'NO_SHOW', ...EN_DISPUTA })
      // Sí vino: ya no hay por qué quedárselo.
      await cambiar(corregida.id, { status: 'CHECKED_IN' })
      for (const r of reclamos) await pasa(r, 'won')
      expect(await leer(sigue.id)).toMatchObject({ depositStatus: 'FORFEITED', refundStatus: null })
      expect(await leer(corregida.id)).toMatchObject(PAGADA)
    })

    it('con la devolución PENDING: queda en blanco; al ganar vuelve a PENDING, y al perder se queda en blanco', async () => {
      const [gana, pierde] = [await mk(DEVOLVIENDOSE()), await mk(DEVOLVIENDOSE())]
      const suDevolucion = ({ refundProcessorRef, refundRetryCount, refundRequestedAt }: Reservation) => ({
        refundProcessorRef,
        refundRetryCount,
        refundRequestedAt,
      })
      for (const [c, fin, queda] of [
        [gana, 'won', { ...PAGADA, refundStatus: 'PENDING' }],
        [pierde, 'lost', PERDIDA],
      ] as const) {
        const r = RECLAMO(c)
        await pasa(r)
        expect(await leer(c.id)).toMatchObject({ ...EN_DISPUTA, ...suDevolucion(c) })
        expect(await casoDe(r)).toMatchObject({ expectedState: { comoEstaba: { depositStatus: 'PAID', refundStatus: 'PENDING' } } })
        await pasa(r, fin)
        expect(await leer(c.id)).toMatchObject({ ...queda, ...suDevolucion(c) })
      }
    })

    it('…y el intento que estaba en vuelo no escribe su resultado encima', async () => {
      const c = await mk({ ...CANCELADA(), ...devolucionPedida() })
      const r = RECLAMO(c)
      provider.refund.mockImplementation(async () => {
        await pasa(r)
        return { refundId: 're_en_vuelo', status: 'SUCCEEDED' }
      })
      await devolverDepositoPedido(c.id, n.venueId)
      expect(await leer(c.id)).toMatchObject({ ...EN_DISPUTA, refundProcessorRef: null })
      expect(rastros(c.id)).toEqual(['RESERVATION_DEPOSIT_DISPUTED'])
    })

    it('…y mientras está reclamado, reintentarDevolucionesPedidas no le pide nada a Stripe', async () => {
      const c = await mk({ ...DEVOLVIENDOSE(), refundProcessorRef: null })
      const r = RECLAMO(c)
      await pasa(r)
      const pedidas = () => provider.refund.mock.calls.filter(([, a]) => a.paymentIntentId === c.depositProcessorRef)
      const leidas = () => provider.listRefunds.mock.calls.filter(([, pi]) => pi === c.depositProcessorRef)
      await reintentarDevolucionesPedidas()
      expect([pedidas(), leidas()]).toEqual([[], []])
      // Al ganar sigue sola, y la que ya estaba hecha en Stripe no se pide otra vez.
      await pasa(r, 'won')
      provider.listRefunds.mockResolvedValue([{ refundId: 're_hecha', status: 'SUCCEEDED', metadata: { reservationId: c.id } }])
      await reintentarDevolucionesPedidas()
      expect(pedidas()).toEqual([])
      expect(await leer(c.id)).toMatchObject({ depositStatus: 'REFUNDED', refundStatus: 'SUCCEEDED', refundProcessorRef: 're_hecha' })
    })

    it('con la devolución FAILED: igual, y vuelve a FAILED al ganar', async () => {
      const c = await mk({ ...DEVOLVIENDOSE(), refundStatus: 'FAILED', refundFailedReason: 'Sin saldo' })
      const r = RECLAMO(c)
      await pasa(r)
      expect(await leer(c.id)).toMatchObject(EN_DISPUTA)
      await pasa(r, 'won')
      expect(await leer(c.id)).toMatchObject({ ...PAGADA, refundStatus: 'FAILED', refundFailedReason: 'Sin saldo' })
    })

    it('con la devolución ya hecha: la cita no cambia; sólo nace el caso', async () => {
      const c = await mk({ ...CANCELADA(), depositStatus: 'REFUNDED', depositRefundedAt: hace(DIA), refundStatus: 'SUCCEEDED' })
      const r = RECLAMO(c, { amountRefundedCents: 30_000 })
      for (const estado of ['needs_response', 'lost', 'won']) {
        await pasa(r, estado)
        expect(await leer(c.id)).toEqual(c)
      }
      const caso = await casoDe(r)
      expect(caso).toMatchObject({ ...CERRADO, reservationId: c.id })
      expect(caso!.expectedState).not.toHaveProperty('comoEstaba')
    })

    it('devuelto por fuera y retirado en la misma hora: DISPUTED; al ganar, la revisión de devoluciones la deja «Reembolsado» en esa misma corrida', async () => {
      const c = await mk()
      const r = RECLAMO(c, { amountRefundedCents: 30_000 })
      provider.listAccountRefunds.mockImplementation(async (cuenta: { id: string }) =>
        cuenta.id !== n.id
          ? []
          : [
              {
                refundId: 're_por_fuera',
                status: 'SUCCEEDED',
                amountCents: 30_000,
                failureReason: null,
                createdAt: hace(HORA),
                metadata: {},
                paymentIntentId: c.depositProcessorRef,
                chargeAmountCents: 30_000,
                chargeRefundedCents: 30_000,
              },
            ],
      )
      await pasa(r)
      await registrarDevolucionesPorFuera()
      expect(await leer(c.id)).toMatchObject(EN_DISPUTA)
      await pasa(r, 'won')
      await registrarDevolucionesPorFuera()
      expect(await leer(c.id)).toMatchObject({
        depositStatus: 'REFUNDED',
        refundStatus: 'SUCCEEDED',
        refundProcessorRef: 're_por_fuera',
      })
    })

    it('una clase pagada en la página también entra', async () => {
      const { id: classSessionId } = await prisma.classSession.create({
        data: { venueId: n.venueId, productId: claseId, startsAt: en(2), endsAt: en(2), duration: 60, capacity: 20 },
      })
      const c = await mk({ ...PAGO_TODO(), depositAmount: pesos(250), productId: claseId, classSessionId })
      await pasa(RECLAMO(c, { amountCents: 25_000, chargeAmountCents: 25_000 }))
      expect(await leer(c.id)).toMatchObject(EN_DISPUTA)
    })

    it('se encuentra por el pago: el depósito que se mudó al cambiar de clase, con el número de cita viejo', async () => {
      const vieja = await mk({ ...CANCELADA(), depositStatus: null, depositProcessorRef: null })
      const nueva = await mk()
      const r = RECLAMO(nueva, { metadata: { reservationId: vieja.id } })
      await pasa(r)
      expect(await leer(nueva.id)).toMatchObject(EN_DISPUTA)
      expect(await leer(vieja.id)).toEqual(vieja)
      expect(await casoDe(r)).toMatchObject({ reservationId: nueva.id })
    })

    it('el pago todavía no está en ninguna cita: caso sin cita, abierto; al registrarse, la siguiente revisión lo aplica', async () => {
      const c = await mk({ ...EN_LINEA(), depositStatus: 'PENDING', depositPaidAt: null, depositProcessorRef: null })
      const r = RECLAMO(c, { paymentIntentId: `pi_d5_tarde_${alAzar()}` })
      // Un cobro sin número de pago tampoco es de ninguna cita, aunque haya citas sin pagar.
      const sinPago = RECLAMO(c, { paymentIntentId: null })
      for (const x of [r, sinPago]) {
        await pasa(x)
        expect(await casoDe(x)).toMatchObject({ ...ABIERTO, reservationId: null, observedState: { estado: 'needs_response', etapa: null } })
      }
      expect(await leer(c.id)).toEqual(c)
      await cambiar(c.id, { depositStatus: 'PAID', depositPaidAt: new Date(), depositProcessorRef: r.paymentIntentId })
      await pasa(r)
      expect(await leer(c.id)).toMatchObject(EN_DISPUTA)
      expect(await casoDe(r)).toMatchObject({ ...CERRADO, reservationId: c.id, observedState: { etapa: 'RETIRADO' } })
    })

    it('el mismo pago en otro negocio: no toca esa cita', async () => {
      const c = await mk(EN_LINEA(), await negocio())
      const r = RECLAMO(c)
      await pasa(r)
      expect(await leer(c.id)).toEqual(c)
      expect(await casoDe(r)).toMatchObject({ ...ABIERTO, venueId: n.venueId, reservationId: null })
    })

    it('reclamo por menos del 90 % del cargo: sólo el caso, con su importe; la cita sigue PAID', async () => {
      const c = await mk()
      const r = RECLAMO(c, { amountCents: 26_999 })
      for (const estado of ['needs_response', 'lost']) {
        await pasa(r, estado)
        expect(await leer(c.id)).toEqual(c)
      }
      const caso = await casoDe(r)
      expect(caso).toMatchObject({ ...ABIERTO, reservationId: c.id, amount: pesos(269.99) })
      expect(caso!.expectedState).not.toHaveProperty('comoEstaba')
      // 90 % exacto (la comisión del cambio de moneda, por ejemplo) ya es todo.
      await pasa(RECLAMO(c, { amountCents: 27_000 }))
      expect(await leer(c.id)).toMatchObject(EN_DISPUTA)
    })

    it('un reclamo que llega en otra moneda cuenta como por todo: la cita sí cambia, y su caso no trae importe', async () => {
      const c = await mk()
      const r = RECLAMO(c, { amountCents: 1_700, currency: 'USD' })
      await pasa(r)
      expect(await leer(c.id)).toMatchObject(EN_DISPUTA)
      expect(await casoDe(r)).toMatchObject({ ...CERRADO, amount: null })
    })

    it('devolvió $700 de $1,200 por fuera y le reclaman los otros $500: entre los dos cubren todo, y la cita sí cambia', async () => {
      const deTodo = { amountCents: 50_000, chargeAmountCents: 120_000, amountRefundedCents: 70_000 }
      const c = await mk({ ...EN_LINEA(), depositAmount: pesos(1200) })
      await pasa(RECLAMO(c, deTodo))
      expect(await leer(c.id)).toMatchObject(EN_DISPUTA)
    })

    // El reclamo detiene las devoluciones en camino: lo devuelto por fuera puede bajar a $0 cuando la cita ya está en «En disputa».
    it.each(['won', 'lost'])('…si esos $700 al final no llegaron (%s): ya es por una parte, y la cita vuelve a como estaba', async fin => {
      const c = await mk({ ...EN_LINEA(), depositAmount: pesos(1200) })
      const r = RECLAMO(c, { amountCents: 50_000, chargeAmountCents: 120_000, amountRefundedCents: 70_000 })
      await pasa(r)
      expect(await leer(c.id)).toMatchObject(EN_DISPUTA)
      await pasa({ ...r, amountRefundedCents: 0 }, fin)
      expect(await leer(c.id)).toMatchObject(PAGADA)
      expect(await casoDe(r)).toMatchObject(fin === 'won' ? CERRADO : ABIERTO)
    })

    it('dos reclamos del mismo pago: el segundo no toca la cita; ganado, no la regresa; perdido, su caso se queda abierto', async () => {
      const c = await mk()
      const [primero, ganado, perdido] = [RECLAMO(c), RECLAMO(c), RECLAMO(c)]
      for (const r of [primero, ganado, perdido]) await pasa(r)
      const enDisputa = await leer(c.id)
      expect(enDisputa).toMatchObject(EN_DISPUTA)
      await pasa(ganado, 'won')
      await pasa(perdido, 'lost')
      expect(await leer(c.id)).toEqual(enDisputa)
      expect(await casoDe(ganado)).toMatchObject(CERRADO)
      expect(await casoDe(perdido)).toMatchObject(ABIERTO)
      expect((await casoDe(perdido))!.expectedState).not.toHaveProperty('comoEstaba')
      await pasa(primero, 'won')
      expect(await leer(c.id)).toMatchObject(PAGADA)
    })

    it('gana el primero con el segundo todavía retirado: su caso está abierto, y la siguiente revisión deja la cita en DISPUTED; al ganar el segundo, vuelve a PAID', async () => {
      const c = await mk()
      const [primero, segundo] = [RECLAMO(c), RECLAMO(c)]
      for (const r of [primero, segundo]) await pasa(r)
      expect(await casoDe(segundo)).toMatchObject({
        ...ABIERTO,
        reservationId: c.id,
        observedState: { estado: 'needs_response', etapa: null },
      })
      await pasa(primero, 'won')
      expect(await leer(c.id)).toMatchObject(PAGADA)
      await pasa(segundo)
      expect(await leer(c.id)).toMatchObject(EN_DISPUTA)
      expect(await casoDe(segundo)).toMatchObject({
        ...CERRADO,
        expectedState: { comoEstaba: { depositStatus: 'PAID', refundStatus: null } },
        observedState: { etapa: 'RETIRADO' },
      })
      await pasa(segundo, 'won')
      expect(await leer(c.id)).toMatchObject(PAGADA)
    })

    it('un pago repetido con la cita en DISPUTED no la regresa a PAID', async () => {
      const checkoutSessionId = `cs_d5_${alAzar()}`
      const c = await mk({ ...EN_LINEA(), checkoutSessionId })
      await pasa(RECLAMO(c))
      const desenlace = await prisma.$transaction(tx =>
        registrarCobroDelDeposito(tx, {
          reservationId: c.id,
          checkoutSessionId,
          paymentIntentId: c.depositProcessorRef,
          paidAt: new Date(),
          desde: ['PENDING', 'EXPIRED'],
        }),
      )
      expect(desenlace).toBe('SIN_CAMBIO')
      expect(await leer(c.id)).toMatchObject(EN_DISPUTA)
    })

    it('cierra como «Explicado» los seis casos abiertos de esa cita y no toca el de otra', async () => {
      const LOS_SEIS = [
        CATEGORIA_COBRO_EN_CANCELADA,
        CATEGORIA_DEVOLUCION_TARDA,
        CATEGORIA_DEVOLUCION_RECHAZADA,
        CATEGORIA_ANTICIPO_SIN_APLICAR,
        CATEGORIA_ANTICIPO_SIN_RESPUESTA,
        CATEGORIA_SOBRANTE_DEL_ANTICIPO,
      ]
      const [consulta, retirado, perdido, otra] = [await mk(), await mk(), await mk(), await mk()]
      const casoAjeno = (reservationId: string, category: string) =>
        prisma.moneyAnomaly.create({
          data: {
            category,
            reservationId,
            venueId: n.venueId,
            stripeEventId: `d5-${category}-${reservationId}`,
            expectedState: {},
            observedState: {},
          },
        })
      for (const c of [consulta, retirado, perdido, otra])
        for (const category of [...LOS_SEIS, CATEGORIA_DEVUELTO_POR_FUERA]) await casoAjeno(c.id, category)
      const abiertos = async (c: Reservation) =>
        (
          await prisma.moneyAnomaly.findMany({
            where: { reservationId: c.id, resolvedAt: null, category: { not: CATEGORIA_RECLAMO_DE_CITA } },
            select: { category: true },
          })
        )
          .map(x => x.category)
          .sort()

      await pasa(RECLAMO(consulta, { status: 'warning_needs_response' }))
      await pasa(RECLAMO(retirado))
      await pasa(RECLAMO(perdido, { status: 'lost' }))

      const todos = [...LOS_SEIS, CATEGORIA_DEVUELTO_POR_FUERA].sort()
      expect([await abiertos(consulta), await abiertos(otra)]).toEqual([todos, todos])
      // El de lo devuelto por fuera lo coteja una persona.
      expect([await abiertos(retirado), await abiertos(perdido)]).toEqual([[CATEGORIA_DEVUELTO_POR_FUERA], [CATEGORIA_DEVUELTO_POR_FUERA]])
      const cerrados = await prisma.moneyAnomaly.findMany({ where: { reservationId: retirado.id, category: { in: LOS_SEIS } } })
      expect(cerrados).toHaveLength(6)
      for (const x of cerrados)
        expect(x).toMatchObject({
          ...CERRADO,
          resolvedAt: AHORA,
          resolution:
            'El cliente reclamó este pago a su banco: ya no se devuelve ni se descuenta desde aquí. Si el banco le da la razón al negocio, se abre otro caso.',
        })
    })

    it('un caso cerrado a mano no se reabre a la hora siguiente, pero su estado se pone al día; si luego se pierde, sí', async () => {
      const r = RECLAMO(await mk())
      await pasa(r)
      const aMano = { resolvedAt: hace(HORA), resolvedBy: 'persona', resolution: 'ya vi', resolutionKind: 'EXPLICADO' }
      await prisma.moneyAnomaly.update({ where: { id: (await casoDe(r))!.id }, data: aMano })
      await pasa(r, 'under_review')
      expect(await casoDe(r)).toMatchObject({ ...aMano, observedState: { estado: 'under_review', etapa: 'RETIRADO' } })
      await pasa(r, 'lost')
      expect(await casoDe(r)).toMatchObject({ ...ABIERTO, resolution: null })
    })

    it('deja una bitácora por cambio: DISPUTED, DISPUTE_LOST, DISPUTE_WON', async () => {
      const c = await mk()
      const r = RECLAMO(c)
      for (const estado of ['needs_response', 'under_review', 'lost', 'won']) await pasa(r, estado)
      const asiento = (action: string) => ({
        staffId: null,
        venueId: n.venueId,
        action,
        entity: 'Reservation',
        entityId: c.id,
        data: expect.objectContaining({ confirmationCode: c.confirmationCode, disputeId: r.id, source: 'SYSTEM' }),
      })
      expect((logAction as jest.Mock).mock.calls.flatMap(([a]) => (a.entityId === c.id ? [a] : []))).toEqual([
        asiento('RESERVATION_DEPOSIT_DISPUTED'),
        asiento('RESERVATION_DEPOSIT_DISPUTE_LOST'),
        asiento('RESERVATION_DEPOSIT_DISPUTE_WON'),
      ])
    })
  })

  describe('T3 · el DUEÑO y los gerentes se enteran', () => {
    const TITULO = {
      CONSULTA: 'Ana reclamó a su banco los $300 de su depósito',
      RETIRADO: 'El banco te retiró los $300 del depósito de Ana',
      PERDIDO: 'El banco le regresó los $300 a Ana',
      GANADO: 'Recuperaste los $300 del depósito de Ana',
      CONSULTA_CERRADA: 'El banco cerró el reclamo de Ana',
    }
    const POR_VENIR = 'Mientras tanto, cóbrale su cita completa: ese pago ya no se descuenta.'
    const EN_SU_CUENTA = 'Su cuenta no cambia. Si todavía no le cobras, cóbrale esos $300 aparte.'
    /** Los de una cita, en el orden en que salieron: cada uno va dos veces, al dueño y al gerente. */
    const avisos = (c: Pick<Reservation, 'id'>) =>
      prisma.notification.findMany({ where: { entityType: 'ReservationDepositDispute', entityId: c.id }, orderBy: { createdAt: 'asc' } })
    const titulos = async (c: Pick<Reservation, 'id'>) => (await avisos(c)).map(a => a.title)
    const aLosDos = (...etapas: Array<keyof typeof TITULO>) => etapas.flatMap(e => [TITULO[e], TITULO[e]])
    const avisada = async (r: DisputeState) => ((await casoDe(r))!.observedState as { avisada: string | null }).avisada
    /** Lo que sigue de «Si te da la razón, el dinero regresa.» en el último aviso. */
    const renglon = async (c: Pick<Reservation, 'id'>) => (await avisos(c)).at(-1)!.message.split('el dinero regresa.')[1].trim()

    it('un aviso por DUEÑO y por gerente, con «Ver reserva»', async () => {
      const c = await mk(DEL_PERSONAL())
      const r = RECLAMO(c)
      // Otra conexión sólo ve la fila si ya se guardó: nada sale en vivo antes del commit.
      const guardados: Array<Promise<number>> = []
      emitir.mockImplementation(({ notificationId: id }) => guardados.push(prisma.notification.count({ where: { id } })))
      await pasa(r)
      const filas = await avisos(c)
      expect(filas.map(f => f.recipientId).sort()).toEqual(n.gente)
      const dice = {
        title: 'El banco te retiró los $300 del anticipo de Ana',
        message: expect.stringMatching(
          /^Ana reclamó ese pago\. .* Mientras tanto, cóbrale su cita completa: ese pago ya no se descuenta\.$/,
        ),
        type: 'ALERT', // no «Pago Recibido»
        priority: 'HIGH',
        venueId: n.venueId,
        actionUrl: `reservations/${c.id}`,
        actionLabel: 'Ver reserva',
      }
      for (const f of filas) expect(f).toMatchObject(dice)
      expect(emitir.mock.calls.map(([a]) => a.notificationId).sort()).toEqual(filas.map(f => f.id).sort())
      for (const [a] of emitir.mock.calls) expect(a).toMatchObject(dice)
      expect(await Promise.all(guardados)).toEqual([1, 1])
      expect(await avisada(r)).toBe('RETIRADO')
    })

    it('se nombra por su ficha; si no tiene, por lo que dejó al reservar, y si no, «Un cliente»', async () => {
      const { id: customerId } = await prisma.customer.create({ data: { venueId: n.venueId, firstName: 'Luz', lastName: 'Paz' } })
      const citas = [await mk({ ...EN_LINEA(), customerId }), await mk(), await mk({ ...EN_LINEA(), guestName: null })]
      const primeros = []
      for (const c of citas) {
        await pasa(RECLAMO(c, { status: 'warning_needs_response' }))
        primeros.push((await titulos(c))[0].split(' reclamó')[0])
      }
      expect(primeros).toEqual(['Luz Paz', 'Ana', 'Un cliente'])
    })

    it('de needs_response a under_review no se avisa otra vez; de consulta a retirado, sí', async () => {
      const c = await mk()
      const r = RECLAMO(c)
      for (const estado of ['warning_needs_response', 'warning_under_review', 'needs_response', 'needs_response', 'under_review'])
        await pasa(r, estado)
      expect(await titulos(c)).toEqual(aLosDos('CONSULTA', 'RETIRADO'))
      expect(await casoDe(r)).toMatchObject({ observedState: { estado: 'under_review', etapa: 'RETIRADO', avisada: 'RETIRADO' } })
    })

    it('ya había contestado y el banco le vuelve a pedir: se avisa otra vez, con su fecha', async () => {
      for (const [pide, revisa] of [
        ['needs_response', 'under_review'],
        ['warning_needs_response', 'warning_under_review'],
      ]) {
        const c = await mk()
        const r = RECLAMO(c)
        for (const estado of [pide, revisa]) await pasa(r, estado)
        expect(await avisos(c)).toHaveLength(2)
        for (let vez = 0; vez < 2; vez++) await pasa({ ...r, dueBy: new Date('2027-02-01T18:00:00Z') }, pide)
        expect(await avisos(c)).toHaveLength(4)
        expect((await avisos(c)).at(-1)!.message).toContain('Contéstale al banco antes del 1 de febrero')
      }
    })

    it('le vuelve a pedir y en ese momento no hay a quién avisar, o le cambia la fecha sin pasar por «en revisión»: se avisa después, una vez', async () => {
      const c = await mk()
      const r = RECLAMO(c)
      for (const estado of ['needs_response', 'under_review']) await pasa(r, estado)
      const otraVez = { ...r, dueBy: new Date('2027-02-01T18:00:00Z') }
      const activos = (active: boolean) => prisma.staffVenue.updateMany({ where: { venueId: n.venueId }, data: { active } })
      await activos(false)
      await pasa(otraVez)
      expect(await avisos(c)).toHaveLength(2)
      await activos(true)
      for (let vez = 0; vez < 2; vez++) await pasa(otraVez)
      expect(await avisos(c)).toHaveLength(4)
      for (let vez = 0; vez < 2; vez++) await pasa({ ...r, dueBy: new Date('2027-02-09T18:00:00Z') })
      expect(await avisos(c)).toHaveLength(6)
      expect((await avisos(c)).at(-1)!.message).toContain('antes del 9 de febrero')
    })

    it('una consulta por el mismo pago que otro reclamo ya retiró: no dice «Todavía no te quitan el dinero» ni que lo devuelva', async () => {
      const c = await mk()
      await pasa(RECLAMO(c))
      await pasa(RECLAMO(c), 'warning_needs_response')
      const { message } = (await avisos(c)).at(-1)!
      expect(message).toContain('Contéstale al banco')
      expect(message).not.toMatch(/Todavía no te quitan|regresárselos/)
    })

    it('visto por primera vez ya contestado: no se le pide contestar otra vez', async () => {
      const c = await mk()
      await pasa(RECLAMO(c), 'under_review')
      const [{ message }] = await avisos(c)
      expect(message).toContain('Ya contestaste: el banco lo está revisando.')
      expect(message).not.toContain('Contéstale')
    })

    it('a una cita que ya empezó no le dice «cóbrale su cita completa»', async () => {
      // Sigue «Confirmada»: nadie marcó la llegada y con depósito sin decidir no pasa sola a «No asistió».
      const c = await mk({ ...EN_LINEA(), startsAt: new Date(AHORA.getTime() - 86_400_000) })
      await pasa(RECLAMO(c))
      expect((await avisos(c))[0].message).toMatch(/el dinero regresa\.$/)
    })

    it('consulta cerrada con otro reclamo del mismo pago que ya retiró una parte: no dice «Te quedas con los $300»', async () => {
      const c = await mk()
      await pasa(RECLAMO(c, { amountCents: 10_000 }))
      const consulta = RECLAMO(c)
      for (const estado of ['warning_needs_response', 'warning_closed']) await pasa(consulta, estado)
      expect((await avisos(c)).at(-1)!.message).toBe('Por esta consulta no te quitan dinero.')
    })

    it('visto por primera vez ya ganado, o con la consulta ya cerrada: sin aviso', async () => {
      for (const [antes, fin, etapas] of [
        ['needs_response', 'won', ['RETIRADO', 'GANADO']],
        ['warning_needs_response', 'warning_closed', ['CONSULTA', 'CONSULTA_CERRADA']],
      ] as const) {
        const c = await mk()
        await pasa(RECLAMO(c), fin)
        // Con su caso ya guardado, pero sin cita ni aviso, tampoco: nadie supo de ese reclamo.
        const tarde = RECLAMO(c, { paymentIntentId: `pi_d5_tarde_${alAzar()}` })
        await pasa(tarde, antes)
        await pasa({ ...tarde, paymentIntentId: c.depositProcessorRef }, fin)
        expect(await casoDe(tarde)).toMatchObject({ ...CERRADO, observedState: { avisada: null } })
        expect(await titulos(c)).toEqual([])
        // El que sí se avisó, sí dice cómo terminó.
        const r = RECLAMO(c)
        for (const estado of [antes, fin]) await pasa(r, estado)
        expect(await titulos(c)).toEqual(aLosDos(...etapas))
      }
    })

    it('visto por primera vez ya perdido: un aviso, el de perdido', async () => {
      const c = await mk()
      const r = RECLAMO(c, { status: 'lost' })
      for (let i = 0; i < 2; i++) await pasa(r)
      expect(await titulos(c)).toEqual(aLosDos('PERDIDO'))
    })

    it('un estado desconocido no avisa, y el siguiente que sí se conoce avisa como si nada', async () => {
      const c = await mk()
      const r = RECLAMO(c)
      await pasa(r, 'prevented')
      expect(await titulos(c)).toEqual([])
      await pasa(r)
      // En apelación no avisa ni olvida: si se vuelve a perder, ya se había dicho.
      for (const estado of ['lost', 'appeal_under_review', 'lost']) await pasa(r, estado)
      expect(await titulos(c)).toEqual(aLosDos('RETIRADO', 'PERDIDO'))
    })

    it('sin cita: sin aviso; cuando aparece, avisa', async () => {
      const c = await mk({ ...EN_LINEA(), depositStatus: 'PENDING', depositPaidAt: null, depositProcessorRef: null })
      const r = RECLAMO(c, { paymentIntentId: `pi_d5_tarde_${alAzar()}` })
      for (let i = 0; i < 2; i++) await pasa(r)
      expect(await avisada(r)).toBeNull()
      expect(emitir).not.toHaveBeenCalled()
      await cambiar(c.id, { depositStatus: 'PAID', depositPaidAt: new Date(), depositProcessorRef: r.paymentIntentId })
      for (let i = 0; i < 2; i++) await pasa(r)
      expect(await titulos(c)).toEqual(aLosDos('RETIRADO'))
    })

    it('sin nadie a quién avisar no queda «avisada»: la siguiente revisión lo intenta otra vez', async () => {
      const otro = await negocio({ sinGente: true })
      const c = await mk(EN_LINEA(), otro)
      const r = RECLAMO(c)
      const revisa = () => pasa(r, r.status, AHORA, otro)
      await revisa()
      expect(await casoDe(r)).toMatchObject({ observedState: { etapa: 'RETIRADO', avisada: null } })
      const dueno = await persona(otro.venueId, StaffRole.OWNER)
      for (let i = 0; i < 2; i++) await revisa()
      expect((await avisos(c)).map(a => a.recipientId)).toEqual([dueno])
      // En esa vuelta la cita ya no cambia, pero la movió este reclamo: el aviso dice qué cobrarle.
      expect(await renglon(c)).toBe(POR_VENIR)
      expect(rastros(c.id)).toEqual(['RESERVATION_DEPOSIT_DISPUTED'])
    })

    it('dos revisiones a la vez, con y sin cita: un caso y un aviso por persona', async () => {
      const aLaVez = (r: DisputeState, estado = r.status) => Promise.all([pasa(r, estado), pasa(r, estado), pasa(r, estado)])
      const c = await mk()
      const r = RECLAMO(c)
      await aLaVez(r)
      await aLaVez(r, 'lost')
      expect(await titulos(c)).toEqual(aLosDos('RETIRADO', 'PERDIDO'))
      expect(rastros(c.id)).toEqual(['RESERVATION_DEPOSIT_DISPUTED', 'RESERVATION_DEPOSIT_DISPUTE_LOST'])

      const tarde = await mk({ ...EN_LINEA(), depositStatus: 'PENDING', depositPaidAt: null, depositProcessorRef: null })
      const sinCita = RECLAMO(tarde, { paymentIntentId: `pi_d5_tarde_${alAzar()}` })
      await aLaVez(sinCita)
      expect(await prisma.moneyAnomaly.count({ where: { stripeEventId: `reclamo:${sinCita.id}` } })).toBe(1)
      await cambiar(tarde.id, { depositStatus: 'PAID', depositPaidAt: new Date(), depositProcessorRef: sinCita.paymentIntentId })
      await aLaVez(sinCita)
      expect(await titulos(tarde)).toEqual(aLosDos('RETIRADO'))
    })

    it('un caso que una persona cerró sigue recordando qué se avisó', async () => {
      const c = await mk()
      const r = RECLAMO(c)
      await pasa(r)
      const aMano = { resolvedAt: hace(HORA), resolvedBy: 'persona', resolution: 'ya vi', resolutionKind: 'EXPLICADO' }
      await prisma.moneyAnomaly.update({ where: { id: (await casoDe(r))!.id }, data: aMano })
      await pasa(r, 'under_review')
      expect(await casoDe(r)).toMatchObject({ ...aMano, observedState: { avisada: 'RETIRADO' } })
      expect(await titulos(c)).toEqual(aLosDos('RETIRADO'))
      await pasa(r, 'lost')
      expect(await titulos(c)).toEqual(aLosDos('RETIRADO', 'PERDIDO'))
    })

    it('dos reclamos del mismo pago, los dos retirados: un aviso por cada uno, y ninguno se repite cuando el segundo toma la cita', async () => {
      const c = await mk()
      const [primero, segundo] = [RECLAMO(c), RECLAMO(c)]
      for (let i = 0; i < 2; i++) await pasa(primero)
      expect(await renglon(c)).toBe(POR_VENIR)
      for (let i = 0; i < 2; i++) await pasa(segundo)
      expect(await titulos(c)).toEqual(aLosDos('RETIRADO', 'RETIRADO'))
      // Al segundo no le toca decir qué cobrar: la cita la movió el primero.
      expect(await renglon(c)).toBe('')
      expect(await casoDe(segundo)).toMatchObject({ ...ABIERTO, observedState: { etapa: null, avisada: 'RETIRADO' } })
      await pasa(primero, 'won')
      await pasa(segundo)
      expect(await leer(c.id)).toMatchObject(EN_DISPUTA)
      expect(await titulos(c)).toEqual(aLosDos('RETIRADO', 'RETIRADO', 'GANADO'))
      await pasa(segundo, 'won')
      expect(await titulos(c)).toEqual(aLosDos('RETIRADO', 'RETIRADO', 'GANADO', 'GANADO'))
    })

    it('el renglón de Retirado sale de la cita como estaba, y al ganar dice si su devolución sigue', async () => {
      const YA_PEDIDA = 'Ya se había pedido su devolución: no se lo regreses por otro lado.'
      const GANO = 'El banco te dio la razón y el dinero regresa a tu cuenta.'
      const DECIDE = 'Abre su cita y decide qué se hace con él.'
      const NO_SALIO = 'La devolución que se había pedido no salió: revisa si ya se la regresaste por otra vía.'
      const REEMBOLSADA: Extra = { ...CANCELADA(), depositStatus: 'REFUNDED', depositRefundedAt: hace(DIA), refundStatus: 'SUCCEEDED' }
      for (const [caso, extra, dice, alGanar] of [
        ['por venir', EN_LINEA(), POR_VENIR, GANO],
        ['ya llegó, sin cuenta', { ...EN_LINEA(), status: 'CHECKED_IN' }, '', `${GANO} ${DECIDE}`],
        ['retenido', { ...NO_ASISTIO(), depositStatus: 'FORFEITED' }, '', GANO],
        ['en camino', DEVOLVIENDOSE(), YA_PEDIDA, `${GANO} Seguimos con la devolución que ya se había pedido.`],
        ['fallida', { ...DEVOLVIENDOSE(), refundStatus: 'FAILED' }, YA_PEDIDA, `${GANO} ${NO_SALIO}`],
        ['ya devuelto', REEMBOLSADA, 'Tú ya se lo habías devuelto: mándale al banco ese comprobante.', GANO],
      ] as Array<[string, Extra, string, string]>) {
        const c = await mk(extra)
        const r = RECLAMO(c)
        await pasa(r)
        expect([caso, await renglon(c)]).toEqual([caso, dice])
        await pasa(r, 'won')
        expect([caso, (await avisos(c)).at(-1)!.message]).toEqual([caso, alGanar])
      }
    })

    it('ya en su cuenta: sólo si una cuenta viva o juntada con otra todavía trae lo pagado en línea', async () => {
      const { id: tenderTypeId } = await ensureReservationPrepaymentTender(prisma, n.venueId)
      const cuenta = (extra: Partial<Prisma.OrderUncheckedCreateInput>) =>
        prisma.order.create({
          data: { venueId: n.venueId, orderNumber: `IT-${alAzar()}`, subtotal: 800, taxAmount: 0, total: 800, ...extra },
        })
      const { id: otra } = await cuenta({})
      for (const [caso, extra, cobros, descontado, dice] of [
        ['viva', {}, [300], 300, EN_SU_CUENTA],
        ['deshecha', {}, [300, -300], 0, ''],
        ['anulada', { status: 'CANCELLED' }, [300], 0, ''],
        ['juntada con otra', { status: 'CANCELLED', mergedIntoOrderId: otra }, [300], 300, EN_SU_CUENTA],
        ['cobrada en la caja, sin lo pagado en línea', {}, [], 0, ''],
      ] as Array<[string, Partial<Prisma.OrderUncheckedCreateInput>, number[], number, string]>) {
        const c = await mk({ ...EN_LINEA(), status: 'CHECKED_IN' })
        const { id: orderId } = await cuenta({ ...extra, reservationId: c.id })
        const importe = (amount: number) => ({ amount, tipAmount: 0, feePercentage: 0, feeAmount: 0, netAmount: amount })
        const cobro = { venueId: n.venueId, orderId, method: 'OTHER', status: 'COMPLETED', splitType: 'FULLPAYMENT' } as const
        for (const amount of cobros)
          await prisma.payment.create({ data: { ...cobro, tenderTypeId, type: amount < 0 ? 'REFUND' : 'REGULAR', ...importe(amount) } })
        // Lo que se cobró en la caja no cuenta.
        await prisma.payment.create({ data: { ...cobro, ...importe(500) } })
        const total = await descontadoEnSusCuentas(prisma, { venueId: n.venueId, reservationId: c.id })
        expect([caso, total]).toEqual([caso, pesos(descontado)])
        await pasa(RECLAMO(c))
        expect([caso, await renglon(c)]).toEqual([caso, dice])
      }
    })

    it('por una parte: dice cuánto, no le pide cobrarle completo, y la cita sigue en «Pagado»', async () => {
      const c = await mk()
      const r = RECLAMO(c, { amountCents: 10_000 })
      await pasa(r)
      expect(await renglon(c)).toBe('')
      await pasa(r, 'lost')
      expect((await avisos(c)).at(-1)).toMatchObject({
        title: 'El banco le regresó los $100 a Ana',
        message:
          'Ese dinero ya no regresa. En total le han regresado $100 de los $300 que pagó. Si ya recibió su servicio y no se lo cobraste completo, acuerda con el cliente cómo te lo paga.',
      })
      expect(await leer(c.id)).toEqual(c)
    })
  })

  describe('T4 · ganó, y falta decidir', () => {
    const GANO = 'El banco te dio la razón y el dinero regresa a tu cuenta.'
    const DECIDE = 'Abre su cita y decide qué se hace con él.'
    const SIGUE = `${GANO} Seguimos con la devolución que ya se había pedido.`
    const ganadoDe = (r: DisputeState) =>
      prisma.moneyAnomaly.findUnique({
        where: { stripeEventId_category: { stripeEventId: `reclamo-ganado:${r.id}`, category: CATEGORIA_RECLAMO_DE_CITA } },
      })
    const ultimoAviso = async (c: Reservation) =>
      (await prisma.notification.findFirst({ where: { entityId: c.id }, orderBy: { createdAt: 'desc' } }))?.message

    const LLEGO = (): Extra => ({ ...EN_LINEA(), ...EMPEZADA(), status: 'CHECKED_IN' })
    const TERMINO = (): Extra => ({ ...LLEGO(), status: 'COMPLETED' })
    const cancelarla: Paso = c => cambiar(c.id, { status: 'CANCELLED', cancelledAt: new Date() })
    /** En una clase de esa hora, que el negocio pudo cancelar. */
    const enClase =
      (startsAt: Date, status: 'SCHEDULED' | 'CANCELLED' = 'SCHEDULED'): Paso =>
      async c => {
        const { id: classSessionId } = await claseA(startsAt, status)
        await cambiar(c.id, { classSessionId })
      }
    /** Su cuenta, cobrada completa: `enLinea` es lo que descontó de lo pagado al reservar; el resto se cobró en la caja. */
    const conCuenta =
      (total: number, enLinea: number): Paso =>
      async c => {
        const { id: tenderTypeId } = await ensureReservationPrepaymentTender(prisma, n.venueId)
        const de = {
          venueId: n.venueId,
          reservationId: c.id,
          orderNumber: `IT-${alAzar()}`,
          paymentStatus: 'PAID',
          status: 'COMPLETED',
        } as const
        const { id: orderId } = await prisma.order.create({ data: { ...de, subtotal: total, taxAmount: 0, total } })
        const cobrar = (amount: number, extra: { method: 'OTHER'; tenderTypeId: string } | { method: 'CASH' }) =>
          prisma.payment.create({
            data: {
              venueId: n.venueId,
              orderId,
              status: 'COMPLETED',
              splitType: 'FULLPAYMENT',
              type: 'REGULAR',
              amount,
              tipAmount: 0,
              feePercentage: 0,
              feeAmount: 0,
              netAmount: amount,
              ...extra,
            },
          })
        if (enLinea) await cobrar(enLinea, { method: 'OTHER', tenderTypeId })
        if (total > enLinea) await cobrar(total - enLinea, { method: 'CASH' })
      }
    /** El servicio bajó a $200 antes de que llegara, y no hay historial de cuando reservó: su cuenta sale por $200 (hz:0e9fdf20:D8). */
    const llegoCuandoYaCostaba200: Paso = async c => {
      const { categoryId } = await prisma.product.findUniqueOrThrow({ where: { id: servicioId }, select: { categoryId: true } })
      const marca = `Baja-${alAzar()}`
      const { id: productId } = await prisma.product.create({
        data: { venueId: n.venueId, sku: marca, name: marca, type: 'APPOINTMENTS_SERVICE', duration: 60, categoryId, price: pesos(800) },
      })
      await cambiar(c.id, { productId, createdAt: hace(DIA) })
      await prisma.product.update({ where: { id: productId }, data: { price: pesos(200) } })
      await checkInReservationAndOpenOrder({
        reservationId: c.id,
        venueId: n.venueId,
        actor: { type: 'HUMAN', staffId: n.gente[0] },
        source: 'DASHBOARD',
        now: new Date(),
      })
      const cita = await leer(c.id)
      expect([cita.status, await descontadoEnSusCuentas(prisma, { venueId: n.venueId, reservationId: c.id })]).toEqual([
        'CHECKED_IN',
        pesos(200),
      ])
      // Por esto el aviso no manda a la ficha: ahí «Devolver» regresa los $300 completos y cancela la cuenta de $200.
      expect((await anticipoEnLaFicha(cita)).depositRefundable).toBe(true)
    }
    type Paso = (c: Reservation) => Promise<unknown>
    /** El banco lo retira, pasa algo mientras decide, y le da la razón al negocio. */
    async function ganar(
      extra: Extra,
      { antes, durante, reclamo }: { antes?: Paso; durante?: Paso; reclamo?: Partial<DisputeState> } = {},
    ) {
      const c = await mk(extra)
      await antes?.(c)
      const r = RECLAMO(c, { ...(c.depositAmount!.eq(800) && { amountCents: 80_000, chargeAmountCents: 80_000 }), ...reclamo })
      await pasa(r)
      expect((await leer(c.id)).depositStatus).toBe('DISPUTED')
      await durante?.(c)
      await pasa(r, 'won')
      return { c, r }
    }

    const PAGO_TODO_Y_VINO = (): Extra => ({ ...PAGO_TODO(), ...EMPEZADA(), status: 'COMPLETED' })
    it.each([
      ['cancelada durante el reclamo', EN_LINEA, { durante: cancelarla }, 300, 'se canceló'],
      ['«No asistió» sin decidir', NO_ASISTIO, {}, 300, 'no asistió'],
      ['terminada y sin contestar', () => ({ ...EN_LINEA(), ...EMPEZADA() }), {}, 300, 'ya empezó y nadie ha dicho qué pasó en la caja'],
      [
        '«No asistió» de una clase que se canceló',
        () => ({ ...PAGO_TODO(), ...EMPEZADA(), status: 'NO_SHOW', noShowAt: hace(HORA / 4) }),
        { durante: enClase(hace(HORA), 'CANCELLED') },
        800,
        'no asistió, y su clase se canceló',
      ],
      ['cobrada completa en $800, con $300 pagados', TERMINO, { antes: conCuenta(800, 0) }, 300, 'ya vino y su cuenta no se los descontó'],
      [
        'cobrada completa, con los $800 pagados',
        PAGO_TODO_Y_VINO,
        { antes: conCuenta(800, 0) },
        800,
        'ya vino y su cuenta no se los descontó',
      ],
      [
        'su cuenta, abierta por «Llegó», sólo descontó $200 de los $300',
        EN_LINEA,
        { antes: llegoCuandoYaCostaba200 },
        100,
        'Pagó $300 de depósito y su cuenta fue de $200: devuélvele $100 o explica por qué no',
        'Su cuenta sólo le descontó $200 de los $300: revisa si le debes la diferencia. Si mientras tanto se lo cobraste aparte, regrésale justo eso.',
      ],
      [
        'su cuenta ya descontó los $300, y el aviso le dijo que los cobrara aparte',
        TERMINO,
        { antes: conCuenta(800, 300) },
        300,
        'pregunta si mientras tanto se lo cobraron aparte al cliente',
        'Si mientras tanto se lo cobraste aparte, regrésale justo eso.',
      ],
      // Su cuenta sale por lo que pagó y no por el precio nuevo (hz:0e9fdf20:D8): descuenta completo.
      [
        'pagó todo, le bajaron el precio y su cuenta lo descontó',
        PAGO_TODO_Y_VINO,
        { antes: conCuenta(800, 800) },
        800,
        'pregunta si mientras tanto se lo cobraron aparte al cliente',
        'Si mientras tanto se lo cobraste aparte, regrésale justo eso.',
      ],
      [
        'la devolución guardada era FAILED',
        () => ({ ...DEVOLVIENDOSE(), refundStatus: 'FAILED' }),
        {},
        300,
        'La devolución de $300 que se había pedido no salió',
        'La devolución que se había pedido no salió: revisa si ya se la regresaste por otra vía.',
      ],
    ] as Array<[string, () => Extra, Parameters<typeof ganar>[1], number, string, string?]>)(
      '%s: abre un caso, aunque el del reclamo ya esté cerrado',
      async (_, extra, como, importe, porque, dice = DECIDE) => {
        const { c, r } = await ganar(extra(), como)
        expect((await leer(c.id)).depositStatus).toBe('PAID')
        expect(await casoDe(r)).toMatchObject(CERRADO)
        const caso = await ganadoDe(r)
        expect(caso).toMatchObject({
          ...ABIERTO,
          venueId: n.venueId,
          reservationId: c.id,
          amount: pesos(importe),
          expectedState: { reservationId: c.id, disputeId: r.id, motivo: expect.stringContaining(porque) },
        })
        expect(caso!.dueAt!.getTime()).toBeGreaterThan(Date.now() + 2 * DIA)
        expect(await ultimoAviso(c)).toBe(`${GANO} ${dice}`)
      },
    )

    it.each([
      ['por venir', EN_LINEA, {}, GANO],
      ['su clase se movió y todavía no empieza', () => ({ ...EN_LINEA(), ...EMPEZADA() }), { durante: enClase(en(2)) }, GANO],
      ['«sólo lo que faltaba» ya contestado', () => ({ ...LLEGO(), depositSettledAt: hace(HORA / 4) }), {}, GANO],
      ['pagó todo y no asistió', () => ({ ...PAGO_TODO(), ...EMPEZADA(), status: 'NO_SHOW', noShowAt: hace(HORA / 4) }), {}, GANO],
      ['se lo había quedado', () => ({ ...NO_ASISTIO(), depositStatus: 'FORFEITED' }), {}, GANO],
      [
        'se lo había quedado, y su clase se canceló',
        () => ({ ...NO_ASISTIO(), depositStatus: 'FORFEITED' }),
        { durante: enClase(hace(HORA), 'CANCELLED') },
        GANO,
      ],
      ['su devolución PENDING siguió sola', DEVOLVIENDOSE, {}, SIGUE],
      [
        'su devolución PENDING siguió sola, y su clase se canceló',
        () => ({ ...DEVOLVIENDOSE(), ...EMPEZADA(), status: 'NO_SHOW', cancelledAt: null }),
        { durante: enClase(hace(HORA), 'CANCELLED') },
        SIGUE,
      ],
      // La cita la marca la revisión de devoluciones en esa misma corrida (`devolucionesPorFuera.ts`).
      ['Stripe dice que ya se le devolvió todo', CANCELADA, { reclamo: { amountRefundedCents: 30_000 } }, GANO],
    ] as Array<[string, () => Extra, Parameters<typeof ganar>[1], string]>)('%s: sin caso', async (_, extra, como, aviso) => {
      const { c, r } = await ganar(extra(), como)
      expect(await casoDe(r)).toMatchObject(CERRADO)
      expect(await ganadoDe(r)).toBeNull()
      expect(await ultimoAviso(c)).toBe(aviso)
    })

    it('visto por primera vez ya ganado: sin caso', async () => {
      const c = await mk(CANCELADA())
      await pasa(RECLAMO(c), 'won')
      expect(await prisma.moneyAnomaly.count({ where: { reservationId: c.id } })).toBe(0)
    })

    it('perdido por una parte, que también la regresa a PAID: sin caso nuevo; el del reclamo ya está abierto', async () => {
      const c = await mk({ ...CANCELADA(), depositAmount: pesos(1200) })
      const r = RECLAMO(c, { amountCents: 50_000, chargeAmountCents: 120_000, amountRefundedCents: 70_000 })
      await pasa(r)
      await pasa({ ...r, amountRefundedCents: 0 }, 'lost')
      expect(await leer(c.id)).toMatchObject(PAGADA)
      expect(await casoDe(r)).toMatchObject(ABIERTO)
      expect(await ganadoDe(r)).toBeNull()
    })

    it('ganado por una parte, sin que la cita cambiara nunca: sin caso', async () => {
      const c = await mk(CANCELADA())
      const r = RECLAMO(c, { amountCents: 10_000 })
      await pasa(r)
      await pasa(r, 'won')
      expect(await leer(c.id)).toEqual(c)
      expect(await ganadoDe(r)).toBeNull()
    })

    it('uno ganado y el otro perdido: sin caso nuevo; el del perdido ya está abierto', async () => {
      const c = await mk(CANCELADA())
      const [ganado, perdido] = [RECLAMO(c), RECLAMO(c)]
      for (const r of [ganado, perdido]) await pasa(r)
      await pasa(perdido, 'lost')
      await pasa(ganado, 'won')
      expect(await ganadoDe(ganado)).toBeNull()
      expect(await casoDe(perdido)).toMatchObject(ABIERTO)
    })

    it('se decide al ganar, no en las vueltas que siguen porque no hay a quién avisar: lo que pase después es de la ficha', async () => {
      const solo = await negocio({ sinGente: true })
      const c = await mk({ ...EN_LINEA(), ecommerceMerchantId: solo.id }, solo)
      const r = RECLAMO(c)
      await pasa(r, 'needs_response', AHORA, solo)
      // Se avisó del reclamo a alguien que ya no trabaja ahí: el de «ganado» queda pendiente.
      await prisma.moneyAnomaly.update({
        where: { id: (await casoDe(r))!.id },
        data: { observedState: { ...((await casoDe(r))!.observedState as Prisma.JsonObject), avisada: 'RETIRADO' } },
      })
      await pasa(r, 'won', AHORA, solo)
      await cancelarla(c)
      await pasa(r, 'won', AHORA, solo)
      expect(await ganadoDe(r)).toBeNull()
    })

    it('la misma victoria leída otra vez no abre otro, ni reabre el que una persona ya cerró', async () => {
      const { c, r } = await ganar(CANCELADA())
      const aMano = { resolvedAt: hace(HORA), resolvedBy: 'persona', resolution: 'ya lo decidieron', resolutionKind: 'EXPLICADO' }
      await prisma.moneyAnomaly.update({ where: { id: (await ganadoDe(r))!.id }, data: aMano })
      await pasa(r, 'won')
      expect(await ganadoDe(r)).toMatchObject(aMano)
      expect(await prisma.moneyAnomaly.count({ where: { reservationId: c.id } })).toBe(2)
    })

    it('retenido, «Sí llegó» durante el reclamo y luego ganar: vuelve a PAID, nunca a FORFEITED', async () => {
      const { c, r } = await ganar(
        { ...NO_ASISTIO(), depositStatus: 'FORFEITED' },
        { durante: c => cambiar(c.id, { status: 'CHECKED_IN', noShowAt: null }) },
      )
      expect(await leer(c.id)).toMatchObject(PAGADA)
      expect(await ganadoDe(r)).toMatchObject(ABIERTO)
    })

    it('al ganar una cancelada, la ficha ofrece «Se le devuelven» y «El negocio se los queda»', async () => {
      const { c } = await ganar(EN_LINEA(), { durante: cancelarla })
      expect((await depositDecisionDe(await leer(c.id)))!.options).toEqual(['REFUND', 'KEEP'])
    })

    it('sin nadie a quién avisar: el caso nace igual, y el aviso que sale después también lo dice', async () => {
      const solo = await negocio({ sinGente: true })
      const c = await mk({ ...CANCELADA(), ecommerceMerchantId: solo.id }, solo)
      const r = RECLAMO(c)
      await pasa(r, 'needs_response', AHORA, solo)
      const dueño = await persona(solo.venueId, StaffRole.OWNER)
      await pasa(r, 'needs_response', AHORA, solo)
      await prisma.staffVenue.updateMany({ where: { staffId: dueño, venueId: solo.venueId }, data: { active: false } })
      await pasa(r, 'won', AHORA, solo)
      expect(await ganadoDe(r)).toMatchObject(ABIERTO)
      await prisma.staffVenue.updateMany({ where: { staffId: dueño, venueId: solo.venueId }, data: { active: true } })
      await pasa(r, 'won', AHORA, solo)
      expect(await ultimoAviso(c)).toBe(`${GANO} ${DECIDE}`)
    })

    it('con otro reclamo del mismo pago todavía abierto no hay nada que decidir: el caso nace cuando se gana el último', async () => {
      const c = await mk(CANCELADA())
      const [primero, segundo] = [RECLAMO(c), RECLAMO(c)]
      for (const r of [primero, segundo]) await pasa(r)
      await pasa(primero, 'won')
      expect(await ganadoDe(primero)).toBeNull()
      expect(await ultimoAviso(c)).toBe(GANO)
      await pasa(segundo)
      expect(await leer(c.id)).toMatchObject(EN_DISPUTA)
      await pasa(segundo, 'won')
      expect(await ganadoDe(primero)).toBeNull()
      expect(await ganadoDe(segundo)).toMatchObject(ABIERTO)
    })

    // La cita la regresa el primero, que no abre caso porque el segundo sigue abierto. Le toca al segundo, que no la movió.
    it.each([
      ['los dos en la misma revisión, primero el que tenía la cita', 30_000, (a, b, gana) => [[gana(a), gana(b)]]],
      ['los dos en la misma revisión, primero el que esperaba', 30_000, (a, b, gana) => [[gana(b), gana(a)]]],
      ['el segundo una hora después', 30_000, (a, b, gana) => [[b, gana(a)], [gana(b)]]],
      ['el segundo, por una parte, dos horas después', 3_000, (a, b, gana) => [[b, gana(a)], [b], [gana(b)]]],
    ] as Array<[string, number, (a: DisputeState, b: DisputeState, gana: (r: DisputeState) => DisputeState) => DisputeState[][]]>)(
      'dos reclamos del mismo pago, ganados: un solo caso (%s)',
      async (_, importe, revisiones) => {
        const c = await mk(CANCELADA())
        const primero = RECLAMO(c)
        const segundo = RECLAMO(c, { amountCents: importe })
        for (const reclamos of [[primero, segundo], ...revisiones(primero, segundo, r => ({ ...r, status: 'won' }))])
          await aplicarReclamosDeCitas(n, reclamos, AHORA)
        expect(await leer(c.id)).toMatchObject(PAGADA)
        const casos = [await ganadoDe(primero), await ganadoDe(segundo)].filter(Boolean)
        expect(casos).toEqual([expect.objectContaining({ ...ABIERTO, amount: pesos(300) })])
        expect(await ultimoAviso(c)).toBe(`${GANO} ${DECIDE}`)
      },
    )

    it('Codex r1 #10: el vigilante no pide «devuélvele el anticipo» de una cita que la revisión está cambiando', async () => {
      const sinSuAnticipo = async () => {
        const c = await mk(TERMINO())
        await conCuenta(800, 0)(c)
        return cambiar(c.id, { depositPaidAt: new Date() })
      }
      const abrio = (c: Reservation) =>
        prisma.moneyAnomaly.count({ where: { reservationId: c.id, category: CATEGORIA_ANTICIPO_SIN_APLICAR } })
      const [reclamada, otra] = [await sinSuAnticipo(), await sinSuAnticipo()]
      await prisma.$transaction(async tx => {
        await tx.$queryRaw`SELECT id FROM "Reservation" WHERE id = ${reclamada.id} FOR UPDATE`
        await abrirCasosDeAnticiposSinAplicar()
        await tx.reservation.update({ where: { id: reclamada.id }, data: { depositStatus: 'DISPUTED' } })
      })
      expect([await abrio(reclamada), await abrio(otra)]).toEqual([0, 1])
    })

    it('si después llega otro reclamo del mismo pago, el caso que pedía decidir se cierra como «Explicado»', async () => {
      const { c, r } = await ganar(CANCELADA())
      expect(await ganadoDe(r)).toMatchObject(ABIERTO)
      const otro = RECLAMO(c)
      await pasa(otro)
      expect(await leer(c.id)).toMatchObject(EN_DISPUTA)
      expect(await ganadoDe(r)).toMatchObject(CERRADO)
      await pasa(otro, 'won')
      expect(await ganadoDe(otro)).toMatchObject(ABIERTO)
    })
  })

  describe('Codex r1 del código', () => {
    const casoDeLlave = (stripeEventId: string) =>
      prisma.moneyAnomaly.findUnique({ where: { stripeEventId_category: { stripeEventId, category: CATEGORIA_RECLAMO_DE_CITA } } })
    const porDecidir = (r: DisputeState) => casoDeLlave(`reclamo-ganado:${r.id}`)
    const paraCotejar = (c: Reservation) => casoDeLlave(`reclamos-del-mismo-pago:${c.depositProcessorRef}`)
    const pausa = (ms: number) => new Promise(s => setTimeout(s, ms))
    const FALLIDA = (): Extra => ({ ...DEVOLVIENDOSE(), refundStatus: 'FAILED' })
    const rechazada = (c: Reservation) =>
      prisma.moneyAnomaly.findFirst({ where: { reservationId: c.id, category: CATEGORIA_DEVOLUCION_RECHAZADA } })

    it('#2: una lectura vieja que llega después de ganar no cierra el caso que pide decidir', async () => {
      const c = await mk(CANCELADA())
      const r = RECLAMO(c)
      for (const estado of ['needs_response', 'won']) await pasa(r, estado)
      expect(await porDecidir(r)).toMatchObject(ABIERTO)
      // La otra revisión leyó a Stripe antes de que el banco decidiera, y escribe después.
      await pasa(r, 'under_review')
      expect(await porDecidir(r)).toMatchObject(ABIERTO)
      await pasa(r, 'won')
      expect(await leer(c.id)).toMatchObject(PAGADA)
      expect(await porDecidir(r)).toMatchObject(ABIERTO)
    })

    it('#4: dos reclamos por partes que juntos cubren todo: la cita no cambia, y queda un caso para cotejar a mano', async () => {
      const c = await mk()
      const uno = RECLAMO(c, { amountCents: 10_000 })
      await pasa(uno)
      expect(await paraCotejar(c)).toBeNull()
      const dos = RECLAMO(c, { amountCents: 20_000 })
      await pasa(dos)
      expect(await leer(c.id)).toMatchObject(PAGADA)
      expect(await paraCotejar(c)).toMatchObject({
        ...ABIERTO,
        reservationId: c.id,
        amount: pesos(300),
        expectedState: { motivo: expect.stringContaining('más de un reclamo al banco') },
      })
      for (const r of [uno, dos]) await pasa(r, 'under_review')
      expect(
        await prisma.moneyAnomaly.count({
          where: { venueId: n.venueId, stripeEventId: { startsWith: 'reclamos-del-mismo-pago:' }, reservationId: c.id },
        }),
      ).toBe(1)
    })

    it('#3: perdido el primero, llega otro y el primero se gana: el caso para cotejar sigue abierto aunque la cita diga «Pagado»', async () => {
      const c = await mk()
      const uno = RECLAMO(c)
      for (const estado of ['needs_response', 'lost']) await pasa(uno, estado)
      await pasa(RECLAMO(c), 'under_review')
      await pasa(uno, 'won')
      expect(await paraCotejar(c)).toMatchObject(ABIERTO)
    })

    it.each(['DISPUTED', 'REFUNDED'] as const)(
      '#5: cancelan la clase mientras la revisión le regresa su pago (%s) a quien no asistió: se le devuelve',
      async depositStatus => {
        const { id: classSessionId, startsAt, endsAt } = await claseA(en(2))
        const c = await mk({
          ...{ ...EN_LINEA(), depositAmount: pesos(250), cobroAceptado: Prisma.DbNull, depositStatus },
          ...{ productId: claseId, classSessionId, startsAt, endsAt, blockedEndsAt: endsAt, status: 'NO_SHOW', noShowAt: new Date() },
        })
        let cancelar: Promise<unknown> | undefined
        await prisma.$transaction(async tx => {
          await tx.$queryRaw`SELECT id FROM "Reservation" WHERE id = ${c.id} FOR UPDATE`
          cancelar = cancelClassSession(n.venueId, classSessionId, n.gente[0])
          await pausa(800)
          await tx.reservation.update({ where: { id: c.id }, data: { depositStatus: 'PAID' } })
        })
        await cancelar
        expect(await leer(c.id)).toMatchObject({ status: 'NO_SHOW', refundStatus: 'SUCCEEDED' })
      },
    )

    it('#10: el vigilante no pide «devuélvelo por otra vía» de una cita que la revisión está cambiando', async () => {
      const c = await mk(FALLIDA())
      const r = RECLAMO(c)
      await prisma.$transaction(async tx => {
        await tx.$queryRaw`SELECT id FROM "Reservation" WHERE id = ${c.id} FOR UPDATE`
        await abrirCasosDeDepositosRechazados()
        await tx.reservation.update({ where: { id: c.id }, data: { depositStatus: 'DISPUTED', refundStatus: null } })
      })
      expect(await rechazada(c)).toBeNull()
      await cambiar(c.id, { depositStatus: 'PAID', refundStatus: 'FAILED' })
      await pasa(r)
      await pasa(r, 'won')
      // El de «ganado» ya habla de esa misma devolución: no nace otro.
      expect(await porDecidir(r)).toMatchObject(ABIERTO)
      await abrirCasosDeDepositosRechazados()
      expect(await rechazada(c)).toBeNull()
    })

    it('r2 #1: la consulta que ya era retiro llega tarde: no se avisa ni borra lo avisado, y al ganar se pide decidir', async () => {
      const c = await mk(CANCELADA())
      const r = RECLAMO(c)
      for (const estado of ['warning_needs_response', 'needs_response']) await pasa(r, estado)
      const antes = await prisma.notification.count({ where: { entityId: c.id } })
      for (const vieja of ['warning_needs_response', 'warning_under_review', 'warning_closed']) await pasa(r, vieja, AHORA, n, leyo(-1))
      expect(await prisma.notification.count({ where: { entityId: c.id } })).toBe(antes)
      expect((await casoDe(r))!.observedState).toMatchObject({ estado: 'needs_response', avisada: 'RETIRADO' })
      expect(await leer(c.id)).toMatchObject(EN_DISPUTA)
      await pasa(r, 'won')
      expect(await porDecidir(r)).toMatchObject(ABIERTO)
    })

    it('r3 #1: el banco adelanta la fecha y una revisión encimada escribe después la de antes: el último aviso sigue diciendo la buena', async () => {
      const c = await mk()
      const r = RECLAMO(c, { dueBy: new Date('2027-01-18T18:00:00Z') })
      const adelantada = { ...r, dueBy: new Date('2027-01-14T18:00:00Z') }
      const ultimo = async () =>
        (await prisma.notification.findFirstOrThrow({ where: { entityId: c.id }, orderBy: { createdAt: 'desc' } })).message
      await pasa(r, r.status, AHORA, n, leyo(0))
      await pasa(adelantada, r.status, AHORA, n, leyo(3_601))
      expect(await ultimo()).toContain('antes del 14 de enero')
      await pasa(r, r.status, AHORA, n, leyo(3_600)) // empezó antes de que la otra acabara de leer
      expect(await ultimo()).toContain('antes del 14 de enero')
      expect((await casoDe(r))!.observedState).toMatchObject({ limite: adelantada.dueBy.toISOString() })
      // La de la siguiente hora sí cuenta, diga lo que diga.
      await pasa(r, r.status, AHORA, n, leyo(7_200))
      expect(await ultimo()).toContain('antes del 18 de enero')
    })

    it('#10: una devolución que falla por primera vez sí abre su caso', async () => {
      const c = await mk(FALLIDA())
      await abrirCasosDeDepositosRechazados()
      expect(await rechazada(c)).toMatchObject(ABIERTO)
    })
  })

  describe('T5 · lo que se rechaza, dicho con su razón', () => {
    const de = (c: Reservation) => ({ venueId: n.venueId, reservationId: c.id, staffId: n.gente[0] })
    /** El banco ya le retiró el dinero al negocio. */
    const reclamada = async (extra: Extra = EN_LINEA()) => {
      const { id } = await mk(extra)
      const r = RECLAMO(await leer(id))
      await pasa(r)
      const c = await leer(id)
      expect(c).toMatchObject(EN_DISPUTA)
      return { c, r }
    }
    const llega = (c: Reservation, answersDepositQuestion?: true) =>
      checkInReservationAndOpenOrder({
        reservationId: c.id,
        venueId: n.venueId,
        actor: { type: 'HUMAN', staffId: n.gente[0] },
        source: 'DASHBOARD',
        now: new Date(),
        answersDepositQuestion,
      })
    const suCuenta = async (c: Reservation) => {
      const ordenes = await prisma.order.findMany({ where: { reservationId: c.id }, take: 5 })
      const descontado = await descontadoEnSusCuentas(prisma, { venueId: n.venueId, reservationId: c.id })
      return ordenes.map(o => [o.status, Number(o.total), Number(o.remainingBalance), Number(descontado)])
    }

    it.each<[string, string, (c: Reservation) => Promise<unknown>]>([
      ['«Devolver»', 'DEPOSIT_NOT_REFUNDABLE', c => devolverAnticipo(de(c))],
      ['«El negocio se los queda»', 'DEPOSIT_QUESTION_NOT_OPEN', c => quedarseConElDeposito(de(c))],
      ['«Le cobramos todo»', 'DEPOSIT_NOT_REFUNDABLE', c => devolverAnticipo({ ...de(c), answersDepositQuestion: true })],
      ['«sólo lo que faltaba»', 'DEPOSIT_QUESTION_NOT_OPEN', c => cobradoSoloLoQueFaltaba({ ...de(c), source: 'DASHBOARD' })],
    ])('%s con DISPUTED: 409 con el texto del reclamo y su código de siempre', async (_boton, code, toca) => {
      const yaContestada: Extra = { ...EN_LINEA(), ...EMPEZADA(), status: 'CHECKED_IN', depositSettledAt: hace(HORA / 4) }
      for (const extra of [{ ...EN_LINEA(), ...EMPEZADA() }, { ...DEL_PERSONAL(), ...EMPEZADA() }, NO_ASISTIO(), yaContestada]) {
        const { c } = await reclamada(extra)
        await expect(toca(c)).rejects.toMatchObject({
          statusCode: 409,
          code,
          message: 'El cliente reclamó este pago a su banco: ya no se decide desde aquí.',
        })
        expect(await leer(c.id)).toEqual(c)
      }
      expect(provider.refund).not.toHaveBeenCalled()
    })

    it('contestaron «Le cobramos todo» y luego el banco se lo regresó: una ventana vieja lee eso, no «sólo lo que faltaba»', async () => {
      const { c, r } = await reclamada({
        ...DEVOLVIENDOSE(),
        ...EMPEZADA(),
        status: 'CHECKED_IN',
        cancelledAt: null,
        depositSettledAt: hace(HORA / 4),
      })
      await pasa(r, 'lost')
      const perdida = await leer(c.id)
      expect(perdida).toMatchObject(PERDIDA)
      for (const toca of [
        () => devolverAnticipo(de(c)),
        () => quedarseConElDeposito(de(c)),
        () => devolverAnticipo({ ...de(c), answersDepositQuestion: true }),
        () => cobradoSoloLoQueFaltaba({ ...de(c), source: 'DASHBOARD' }),
      ])
        await expect(toca()).rejects.toMatchObject({
          statusCode: 409,
          message: 'El banco le regresó este pago al cliente: ya no se decide desde aquí.',
        })
      expect(await leer(c.id)).toEqual(perdida)
    })

    it.each<[string, true | undefined]>([
      ['«Todavía no le cobramos»', true],
      ['«Llegó»', undefined],
    ])('%s con DISPUTED: marca la llegada y su cuenta nace por $800', async (_boton, contesta) => {
      const { c } = await reclamada()
      expect((await llega(c, contesta)).orderId).toBeTruthy()
      expect(await leer(c.id)).toMatchObject({ status: 'CHECKED_IN', ...EN_DISPUTA })
      expect(await suCuenta(c)).toEqual([['PENDING', 800, 800, 0]])
    })

    it.each<[string, (c: Reservation, telefono: string) => Promise<unknown>]>([
      [
        'QR',
        async (c, telefono) => {
          const { keyId } = await issueKioskQrKey({ venueId: n.venueId, deviceKey: alAzar(), staffId: null, now: new Date() })
          const ts = Math.floor(Date.now() / 1000)
          const contacto = { tipo: 'PHONE' as const, valor: telefono, metodo: 'WHATSAPP' as const, probadoEn: Date.now() }
          return consumeKioskQr({
            ...{ venueId: n.venueId, keyId, ts, sig: signKioskQr(kioskQrSecret(keyId), n.venueId, keyId, ts) },
            ...{ customerId: c.customerId!, sesion: { tipo: 'SESION', contactos: [contacto] }, now: new Date() },
          })
        },
      ],
      [
        'teléfono',
        (_c, identifier) =>
          checkInByIdentifier({ venueId: n.venueId, terminalId: null, stationKey: alAzar(), now: new Date(), identifier }),
      ],
    ])('%s con DISPUTED: marca la llegada, sin cuenta', async (_puerta, por) => {
      const phone = `+5255${String(Date.now()).slice(-8)}`
      const { id: customerId } = await prisma.customer.create({ data: { venueId: n.venueId, firstName: 'Ana', phone } })
      const { c } = await reclamada({ ...EN_LINEA(), customerId, startsAt: new Date(Date.now() + HORA / 12) })
      await por(c, phone)
      expect(await leer(c.id)).toMatchObject({ status: 'CHECKED_IN', ...EN_DISPUTA })
      expect(await suCuenta(c)).toEqual([])
    })

    it('la cuenta que ya descontaba los $300 se queda igual, y «Deshacer llegada» sigue sirviendo', async () => {
      const c = await mk()
      await llega(c)
      const antes = await suCuenta(c)
      expect(antes).toEqual([[expect.any(String), 800, 500, 300]])
      await pasa(RECLAMO(c))
      expect(await leer(c.id)).toMatchObject({ status: 'CHECKED_IN', ...EN_DISPUTA })
      expect(await suCuenta(c)).toEqual(antes)

      const deshecha = await deshacerLlegada({
        ...de(c),
        actor: { type: 'HUMAN', staffId: n.gente[0] },
        source: 'DASHBOARD',
        now: new Date(),
      })
      expect(deshecha.outcome).toBe('UNDONE')
      expect(await leer(c.id)).toMatchObject({ status: 'CONFIRMED', ...EN_DISPUTA })
      expect((await suCuenta(c)).map(([estado, , , descontado]) => [estado, descontado])).toEqual([['CANCELLED', 0]])
    })

    describe('cancelar y «No asistió»', () => {
      let espias: jest.SpyInstance[]
      beforeEach(() => {
        espias = [
          jest.spyOn(avisosDeClase, 'avisarClaseCancelada'),
          jest.spyOn(avisosDeClase, 'avisarDecisionDelDeposito'),
          jest.spyOn(emailService, 'sendReservationCancelledEmail').mockResolvedValue(true),
          jest.spyOn(emailService, 'sendDepositDecisionEmail').mockResolvedValue(true),
        ]
      })
      afterEach(() => espias.forEach(e => e.mockRestore()))
      /** Los correos que salieron, ya terminados los avisos que nadie espera: lo que dice el de cancelar de su dinero, y el de lo decidido. */
      const correos = async () => {
        const [cancelada, decidida, deCancelar, deLoDecidido] = espias.map(e => e.mock)
        await Promise.all([...cancelada.results, ...decidida.results].map(r => r.value))
        return [deCancelar.calls.map(([, d]) => d.intro), deLoDecidido.calls.length]
      }

      it.each(['REFUND', 'KEEP', undefined] as const)(
        'con DISPUTED se hacen, sin tocar el dinero ni decir «Te regresamos» (una ventana vieja mandó %s)',
        async deposit => {
          const conCorreo = (): Extra => ({ ...EN_LINEA(), guestEmail: 'ana@example.test' })
          const { c: cancelada } = await reclamada(conCorreo())
          await cancelReservation(n.venueId, cancelada.id, n.gente[0], undefined, { deposit })
          expect(await leer(cancelada.id)).toMatchObject({ status: 'CANCELLED', depositSettledAt: null, ...EN_DISPUTA })

          const { c: noVino } = await reclamada({ ...conCorreo(), ...EMPEZADA() })
          await markNoShow(n.venueId, noVino.id, n.gente[0], { deposit })
          expect(await leer(noVino.id)).toMatchObject({ status: 'NO_SHOW', depositSettledAt: null, ...EN_DISPUTA })

          expect(provider.refund).not.toHaveBeenCalled()
          expect(await correos()).toEqual([[undefined], 0])
        },
      )

      it('cancelar la clase entera: su lugar no pide devolución ni se cuenta, tampoco en «No asistió»', async () => {
        const { id: classSessionId, startsAt, endsAt } = await claseA(en(2))
        const enEsaClase = (): Extra => ({
          ...{ ...EN_LINEA(), depositAmount: pesos(250), cobroAceptado: Prisma.DbNull },
          ...{ productId: claseId, classSessionId, startsAt, endsAt, blockedEndsAt: endsAt },
        })
        const pagada = await mk(enEsaClase())
        const { c: suya } = await reclamada(enEsaClase())
        const { c: noVino } = await reclamada({ ...enEsaClase(), status: 'NO_SHOW', noShowAt: new Date() })
        const alCancelar = { count: 1, total: pesos(250) }
        expect((await getClassSession(n.venueId, classSessionId)).cancelRefunds).toEqual({ ...alCancelar, noShowCount: 0 })

        expect((await cancelClassSession(n.venueId, classSessionId, n.gente[0])).depositRefunds).toEqual(alCancelar)
        expect(provider.refund).toHaveBeenCalledTimes(1)
        expect(await leer(pagada.id)).toMatchObject({ status: 'CANCELLED', refundStatus: 'SUCCEEDED' })
        expect(await leer(suya.id)).toMatchObject({ status: 'CANCELLED', ...EN_DISPUTA })
        expect(await leer(noVino.id)).toMatchObject({ status: 'NO_SHOW', ...EN_DISPUTA })
        await correos()
      })
    })

    it('mientras decide el banco, y si se lo regresa, en su cita le faltan $800 y no $500', async () => {
      const falta = async (id: string) => {
        const c = await leer(id)
        return enLaCitaAceptado(c.cobroAceptado, c.status, c)
      }
      const c = await mk()
      const r = RECLAMO(c)
      expect(await falta(c.id)).toBe(500)
      await pasa(r)
      expect(await falta(c.id)).toBe(800)
      await pasa(r, 'lost')
      expect(await falta(c.id)).toBe(800)
      await pasa(r, 'won')
      expect(await falta(c.id)).toBe(500)
    })

    it('pedir otro anticipo después de perder: se lo regresó el banco, y se le cobra completo', async () => {
      for (const extra of [DEL_PERSONAL(), EN_LINEA()]) {
        const { c, r } = await reclamada(extra)
        await pasa(r, 'lost')
        await expect(pedirAnticipo({ ...de(c), amount: pesos(100) })).rejects.toMatchObject({
          statusCode: 409,
          code: 'DEPOSIT_ALREADY_REFUNDED',
          message: 'El banco le regresó al cliente el anticipo de esta cita: cóbrale completo cuando llegue.',
        })
      }
    })

    describe('cambiar de clase', () => {
      /** Su lugar pagado en una clase, y otra a la que se quiere cambiar. */
      const enClase = async () => {
        const [{ id: classSessionId, startsAt, endsAt }, otra] = [await claseA(en(2)), await claseA(en(3))]
        const suya: Extra = { productId: claseId, classSessionId, startsAt, endsAt, blockedEndsAt: endsAt }
        return { ...(await reclamada({ ...EN_LINEA(), ...suya })), otra: otra.id }
      }
      const cambia = (c: Reservation, newClassSessionId: string, rescheduledBy = n.gente[0]) =>
        rescheduleClassReservation({ venueId: n.venueId, reservationId: c.id, newClassSessionId, rescheduledBy })

      it('con DISPUTED no se puede: un texto para el personal y otro para el CLIENTE', async () => {
        const { c, otra } = await enClase()
        for (const [quien, message] of [
          [n.gente[0], 'El cliente reclamó este pago a su banco: mientras se resuelve no se puede cambiar de clase.'],
          ['CUSTOMER', 'Reclamaste este pago a tu banco: mientras se resuelve no puedes cambiar de clase.'],
        ])
          await expect(cambia(c, otra, quien)).rejects.toMatchObject({ statusCode: 409, code: 'DEPOSIT_NOT_SETTLED', message })
        expect(await leer(c.id)).toEqual(c)
      })

      it('después de perder sí: la fecha en que se lo regresó el banco viaja, y el Resumen de ventas sigue restando los $300', async () => {
        const { c, r, otra } = await enClase()
        // Un día que no usa ninguna otra prueba.
        const ese = new Date('2027-03-08T18:00:00.000Z')
        const resumen = () => computePrepaidOutsideSales(n.venueId, new Date('2027-03-08T06:00:00Z'), new Date('2027-03-09T05:59:59.999Z'))
        await pasa(r, 'lost', ese)
        const { id } = await cambia(c, otra)
        expect(await leer(id)).toMatchObject({ classSessionId: otra, ...PERDIDA, depositRefundedAt: ese })
        expect(await leer(c.id)).toMatchObject({ status: 'CANCELLED', depositStatus: null, depositRefundedAt: null })
        expect(await resumen()).toMatchObject({ reservationDeposits: -300, reservationDepositsRefunded: 300 })
      })
    })
  })
})
