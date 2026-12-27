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
import { computePrepaidOutsideSales } from '@/services/dashboard/salesSummaryCobradoPorAdelantado'
import { CATEGORIA_ANTICIPO_SIN_APLICAR } from '@/services/moneyCases/anticiposSinAplicar'
import { CATEGORIA_ANTICIPO_SIN_RESPUESTA, CATEGORIA_SOBRANTE_DEL_ANTICIPO } from '@/services/moneyCases/anticiposSinRespuesta'
import { CATEGORIA_DEVOLUCION_RECHAZADA } from '@/services/moneyCases/depositosRechazados'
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
  async function negocio() {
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
    const gente = [await persona(venueId, StaffRole.OWNER), await persona(venueId, StaffRole.MANAGER)].sort()
    await persona(venueId, StaffRole.WAITER)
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
  const leer = (id: string) => prisma.reservation.findUniqueOrThrow({ where: { id } })
  const cambiar = (id: string, data: Prisma.ReservationUncheckedUpdateInput) => prisma.reservation.update({ where: { id }, data })
  /** La revisión de una hora: los reclamos de la cuenta, como los dice HOY el banco. */
  const pasa = (r: DisputeState, status = r.status, ahora = AHORA) => aplicarReclamosDeCitas(n, [{ ...r, status }], ahora)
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
    await prisma.moneyAnomaly.deleteMany({ where: { venueId: { in: ids } } })
    await prisma.reservation.deleteMany({ where: venues })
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
          avisada: null,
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
})
