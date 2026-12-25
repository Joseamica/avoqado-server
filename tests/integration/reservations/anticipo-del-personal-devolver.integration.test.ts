/**
 * Integration (REAL DB) — hz:0e9fdf20:D1 · R7: «Devolver anticipo» sin cancelar la cita. El dinero sale una sola vez, por
 * `devolucionDelDeposito`, y nunca queda descontado en una cuenta viva una vez pedida su devolución.
 */
process.env.NODE_ENV = process.env.NODE_ENV || 'test'

const provider = {
  getPaymentStatus: jest.fn(),
  expireAuthorizationCheckout: jest.fn(),
  refund: jest.fn(),
  listRefunds: jest.fn(),
  getRefund: jest.fn(),
}
/** La llegada se guarda pero su cuenta no se pudo abrir. */
let noAbreLaCuenta = false
/** El servidor muere después de guardar la devolución pedida y antes de mandarla a Stripe. */
let mueraAntesDeMandar = false
/** Los plazos de verdad (10 s) aquí duran 300 ms. */
let apurado = false
jest.mock('@/utils/conPlazo', () => {
  const real = jest.requireActual('@/utils/conPlazo')
  return { ...real, conPlazo: (p: Promise<unknown>, ms: number) => real.conPlazo(p, apurado ? 300 : ms) }
})
jest.mock('@/services/payments/provider-registry', () => ({ __esModule: true, getProvider: () => provider }))
jest.mock('@/services/payments/devolucionDelDeposito', () => {
  const real = jest.requireActual('@/services/payments/devolucionDelDeposito')
  const devolverDepositoPedido = async (...a: unknown[]) => {
    if (mueraAntesDeMandar) throw new Error('se apagó el servidor')
    return real.devolverDepositoPedido(...a)
  }
  return { ...real, devolverDepositoPedido }
})
jest.mock('@/services/reservation/reservationPrepaymentTender', () => {
  const real = jest.requireActual('@/services/reservation/reservationPrepaymentTender')
  const ensureReservationPrepaymentTender = async (...a: unknown[]) => {
    if (noAbreLaCuenta) throw new Error('la base no contestó')
    return real.ensureReservationPrepaymentTender(...a)
  }
  return { ...real, ensureReservationPrepaymentTender }
})
jest.mock('@/services/reservation/noShowNotices.service', () => ({
  ...jest.requireActual('@/services/reservation/noShowNotices.service'),
  afterNoShowCorrection: jest.fn(async () => undefined),
  notifyNoShowNeedsReview: jest.fn(async () => undefined),
}))
jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn() },
}))
jest.mock('@/communication/sockets/managers/socketManager', () => {
  const sm = { getServer: jest.fn(), getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn() }
  return { __esModule: true, default: sm, socketManager: sm }
})
jest.mock('@/communication/rabbitmq/gcal-push-consumer', () => ({
  __esModule: true,
  publishPushNotification: jest.fn(async () => undefined),
}))
// El plan (Reservas) no es lo que se prueba.
jest.mock('@/middlewares/checkFeatureAccess.middleware', () => ({
  ...jest.requireActual('@/middlewares/checkFeatureAccess.middleware'),
  checkFeatureAccess: () => (_req: any, _res: any, next: any) => next(),
}))

import '../../__helpers__/integration-setup'
import { formadasEnLaCita } from '../../__helpers__/candadosDePostgres'
import { randomUUID } from 'crypto'
import type { Server } from 'http'
import { Prisma, type Reservation } from '@prisma/client'
import jwt from 'jsonwebtoken'
import request from 'supertest'
import app from '@/app'
import prisma from '@/utils/prismaClient'
import { sqlLateralDeLaCuenta } from '@/services/dashboard/salesSummaryPoblacion'
import { logAction } from '@/services/dashboard/activity-log.service'
import { issueRefund } from '@/services/dashboard/refund.dashboard.service'
import { handleNoShowDepositForfeit, rescheduleClassReservation } from '@/services/dashboard/reservation.dashboard.service'
import { createOrderWithItems, mergeOrders, payCashOrder } from '@/services/mobile/order.mobile.service'
import { abrirCasosDeDepositosRechazados } from '@/services/moneyCases/depositosRechazados'
import { reintentarDevolucionesPedidas } from '@/services/payments/devolucionDelDeposito'
import { devolverAnticipo } from '@/services/reservation/anticipoDelPersonal.service'
import { abrirCuentaDelAnticipo } from '@/services/reservation/checkIn.service'
import { ensureReservationPrepaymentTender } from '@/services/reservation/reservationPrepaymentTender'

jest.setTimeout(60_000)

const RUN = Date.now()
const HORA = 3_600_000
const pesos = (n: number) => new Prisma.Decimal(n)
const alAzar = () => Math.random().toString(36).slice(2, 9)

type Devolucion = { refundId: string; status: 'SUCCEEDED' | 'PENDING' | 'FAILED'; metadata: Record<string, string> }
/** Stripe: las devoluciones de cada cobro, con su llave de idempotencia. */
const enStripe = new Map<string, Map<string, Devolucion>>()

describe('D1 · devolver el anticipo que pidió el personal (integration, real DB)', () => {
  let orgId: string | undefined
  let venueId: string | undefined
  let staffId: string | undefined
  let productId: string
  let merchantId: string
  let server: Server

  type Extra = Partial<Prisma.ReservationUncheckedCreateInput>
  /** Una cita de $350 con $300 de anticipo pedido por RECEPCIÓN y pagado en línea. */
  const pagada = async (extra: Extra = {}): Promise<Reservation> => {
    const { id: customerId } = await prisma.customer.create({ data: { venueId: venueId!, firstName: 'Ana' } })
    const startsAt = new Date(Date.now() + HORA)
    const endsAt = new Date(Date.now() + 2 * HORA)
    return prisma.reservation.create({
      data: {
        venueId: venueId!,
        customerId,
        productId,
        confirmationCode: `ITEST-D1D-${RUN}-${alAzar().toUpperCase()}`,
        startsAt,
        endsAt,
        blockedEndsAt: endsAt,
        duration: 60,
        status: 'CONFIRMED',
        channel: 'DASHBOARD',
        guestName: 'Ana',
        statusLog: [{ status: 'CONFIRMED', at: new Date().toISOString(), by: null }],
        depositAmount: pesos(300),
        depositStatus: 'PAID',
        depositRequestedAt: new Date(),
        depositPaidAt: new Date(Date.now() - 60_000), // antes de cualquier «No asistió» de estas pruebas
        depositProcessorRef: `pi_d1d_${RUN}_${alAzar()}`,
        ecommerceMerchantId: merchantId,
        ...extra,
      },
    })
  }

  const llamar = (metodo: 'post' | 'delete', id: string, ruta = '', o: { cuerpo?: object; llave?: string } = {}) => {
    const token = jwt.sign({ sub: staffId, orgId, venueId, role: 'OWNER' }, process.env.ACCESS_TOKEN_SECRET as string, { expiresIn: '15m' })
    const url = `/api/v1/dashboard/venues/${venueId}/reservations/${id}${ruta}`
    const req = request(server)[metodo](url).set('Authorization', `Bearer ${token}`)
    if (o.llave) req.set('Idempotency-Key', o.llave)
    return req.send(o.cuerpo ?? {}).then(r => r)
  }
  const devolver = (id: string, llave?: string) => llamar('post', id, '/deposit-request/refund', { llave })
  const llego = (id: string) => llamar('post', id, '/check-in')
  const noAsistio = (id: string) => llamar('post', id, '/no-show')
  const cancelar = (id: string) => llamar('delete', id)

  /** La caja cobra en efectivo, en pesos. */
  const cobrar = (orderId: string, monto: number) =>
    payCashOrder(venueId!, orderId, { amount: monto * 100, tip: 0, staffId, idempotencyKey: randomUUID() } as any)

  /** Juntan la cuenta con otra de $50; devuelve la otra, que es donde ahora se cobra. */
  const juntarConOtra = async (id: string) => {
    const otra = await prisma.order.create({
      data: { venueId: venueId!, orderNumber: `D1D-${alAzar()}`, subtotal: 50, taxAmount: 0, total: 50, remainingBalance: 50 },
    })
    await prisma.orderItem.create({
      data: { orderId: otra.id, productName: 'Bebida', quantity: 1, unitPrice: 50, taxAmount: 0, total: 50 },
    })
    await mergeOrders(venueId!, otra.id, id)
    return otra.id
  }

  let emisorId: string | undefined
  /** Una factura ya timbrada (o como diga `extra`). */
  const facturar = async (extra: Partial<Prisma.CfdiUncheckedCreateInput>) => {
    emisorId ??= (
      await prisma.fiscalEmisor.create({
        data: { venueId: venueId!, rfc: 'EKU9003173C9', legalName: 'ITEST', regimenFiscal: '601', lugarExpedicion: '26015' },
      })
    ).id
    return prisma.cfdi.create({
      data: {
        venueId: venueId!,
        fiscalEmisorId: emisorId,
        flow: 'STAFF_B',
        type: 'INGRESO',
        status: 'STAMPED',
        receptorRfc: 'XAXX010101000',
        receptorNombre: 'CLIENTE',
        receptorRegimen: '616',
        receptorCp: '26015',
        usoCfdi: 'S01',
        formaPago: '01',
        metodoPago: 'PUE',
        subtotalCents: 30172,
        taxCents: 4828,
        totalCents: 35000,
        idempotencyKey: `cfdi-${RUN}-${alAzar()}`,
        ...extra,
      },
    })
  }

  const leer = (id: string) => prisma.reservation.findUniqueOrThrow({ where: { id } })
  /** Las cuentas de la cita, también las canceladas: lo que valen, lo «Pagado en línea» que traen (neto) y lo que falta cobrar. */
  const cuentas = async (reservationId: string) => {
    const filas = await prisma.order.findMany({
      where: { venueId, reservationId },
      include: { payments: { where: { status: 'COMPLETED' }, include: { tenderType: { select: { systemKind: true } } } } },
      orderBy: { createdAt: 'asc' },
    })
    return Promise.all(
      filas.map(async o => {
        const [{ falta }] = await prisma.$queryRawUnsafe<Array<{ falta: Prisma.Decimal }>>(
          `SELECT cuenta.falta FROM "Order" o ${sqlLateralDeLaCuenta('o')} WHERE o.id = $1`,
          o.id,
        )
        const enLinea = o.payments.filter(p => p.tenderType?.systemKind === 'RESERVATION_PREPAYMENT')
        return {
          estado: o.status,
          total: Number(o.total),
          enLinea: enLinea.reduce((n, p) => n + Number(p.amount), 0),
          ...(o.status === 'CANCELLED' ? {} : { falta: Number(falta) }),
        }
      }),
    )
  }
  /** Una cuenta entera, renglones y cobros incluidos: para comprobar que nadie la tocó. */
  const cuentaEntera = (id: string) =>
    prisma.order.findUniqueOrThrow({ where: { id }, include: { items: true, payments: { orderBy: { id: 'asc' } } } })
  const devueltoEnStripe = (r: Pick<Reservation, 'depositProcessorRef'>) => [...(enStripe.get(r.depositProcessorRef!)?.values() ?? [])]
  /** La bitácora va simulada en toda integración: se cuentan sus llamadas para esta cita. */
  const rastros = (id: string) =>
    (logAction as jest.Mock).mock.calls.map(c => c[0]).filter(r => r.entityId === id && r.action === 'RESERVATION_DEPOSIT_REFUND_REQUESTED')
  const DEVUELTO = { depositStatus: 'REFUNDED', refundStatus: 'SUCCEEDED' }
  const ANULADA = { estado: 'CANCELLED', total: 350, enLinea: 0 }
  const POR_EL_TOTAL = { estado: 'PENDING', total: 350, enLinea: 0, falta: 350 }

  beforeAll(async () => {
    const org = await prisma.organization.create({
      data: { name: 'ITEST D1D Org', email: `itest-d1d-${RUN}@test.com`, phone: '5550000000' },
    })
    orgId = org.id
    venueId = (
      await prisma.venue.create({
        data: {
          name: 'ITEST D1D Venue',
          slug: `itest-d1d-${RUN}`,
          organizationId: org.id,
          address: 'X',
          city: 'X',
          state: 'X',
          country: 'MX',
          zipCode: '00000',
          timezone: 'America/Mexico_City',
        },
      })
    ).id
    await prisma.reservationSettings.create({ data: { venueId } })
    staffId = (
      await prisma.staff.create({
        data: {
          email: `itest-d1d-${RUN}@example.test`,
          firstName: 'Recepción',
          lastName: 'D1',
          organizations: { create: { organizationId: org.id, role: 'OWNER', isPrimary: true, isActive: true } },
          venues: { create: { venueId, role: 'OWNER', active: true } },
        },
      })
    ).id
    const categoria = await prisma.menuCategory.create({ data: { venueId, name: 'Servicios', slug: `d1d-${RUN}` } })
    productId = (
      await prisma.product.create({
        data: {
          venueId,
          sku: `D1D-${RUN}`,
          name: 'Corte',
          type: 'APPOINTMENTS_SERVICE',
          duration: 60,
          categoryId: categoria.id,
          price: pesos(350),
        },
      })
    ).id
    const providerId = (
      await prisma.paymentProvider.upsert({
        where: { code: 'STRIPE_CONNECT' },
        create: { code: 'STRIPE_CONNECT', name: 'Stripe Connect', type: 'PAYMENT_PROCESSOR', countryCode: ['MX'] },
        update: {},
      })
    ).id
    merchantId = (
      await prisma.ecommerceMerchant.create({
        data: {
          venueId,
          businessName: 'Pagos en línea de prueba',
          contactEmail: `itest-d1d-${RUN}@example.test`,
          publicKey: `pk_test_d1d_${RUN}`,
          secretKeyHash: `hash-d1d-${RUN}`,
          providerId,
          providerCredentials: {},
          chargesEnabled: true,
        },
      })
    ).id
    server = app.listen(0, '127.0.0.1')
    await new Promise<void>(listo => server.once('listening', () => listo()))
  })

  beforeEach(async () => {
    noAbreLaCuenta = false
    mueraAntesDeMandar = false
    apurado = false
    enStripe.clear()
    await prisma.reservationSettings.update({ where: { venueId }, data: { forfeitDeposit: false } })
    provider.listRefunds.mockReset().mockImplementation(async (_comercio, pi: string) => [...(enStripe.get(pi)?.values() ?? [])])
    provider.getRefund.mockReset().mockImplementation(async (_comercio, refundId: string) => {
      for (const suyas of enStripe.values()) for (const d of suyas.values()) if (d.refundId === refundId) return d
      throw new Error('esa devolución no existe')
    })
    provider.refund
      .mockReset()
      .mockImplementation(async (_comercio, a: { paymentIntentId: string; idempotencyKey: string; metadata: any }) => {
        const suyas = enStripe.get(a.paymentIntentId) ?? new Map<string, Devolucion>()
        enStripe.set(a.paymentIntentId, suyas)
        const hecha = suyas.get(a.idempotencyKey) ?? { refundId: `re_${alAzar()}`, status: 'SUCCEEDED' as const, metadata: a.metadata }
        suyas.set(a.idempotencyKey, hecha)
        return hecha
      })
  })

  afterAll(async () => {
    if (server) await new Promise<void>(listo => server.close(() => listo()))
    const step = (fn: () => Promise<unknown>) => fn().catch(e => console.warn('no se pudo limpiar', e))
    if (orgId) await step(() => prisma.idempotencyRequest.deleteMany({ where: { organizationId: orgId } }))
    if (venueId) {
      await step(() => prisma.cfdiGlobalOrden.deleteMany({ where: { cfdi: { venueId } } }))
      await step(() => prisma.cfdi.deleteMany({ where: { venueId } }))
      await step(() => prisma.fiscalEmisor.deleteMany({ where: { venueId } }))
      await step(() => prisma.terminalPaymentRequest.deleteMany({ where: { venueId } }))
      await step(() => prisma.moneyAnomaly.deleteMany({ where: { venueId } }))
      await step(() => prisma.paymentEffect.deleteMany({ where: { venueId } }))
      await step(() => prisma.paymentAllocation.deleteMany({ where: { order: { venueId } } }))
      await step(() => prisma.payment.deleteMany({ where: { venueId } }))
      await step(() => prisma.orderItem.deleteMany({ where: { order: { venueId } } }))
      await step(() => prisma.order.deleteMany({ where: { venueId } }))
      await step(() => prisma.activityLog.deleteMany({ where: { venueId } }))
      await step(() => prisma.reservationNoShowCorrection.deleteMany({ where: { venueId } }))
      await step(() => prisma.reservation.deleteMany({ where: { venueId } }))
      await step(() => prisma.classSession.deleteMany({ where: { venueId } }))
      await step(() => prisma.ecommerceMerchant.deleteMany({ where: { venueId } }))
      await step(() => prisma.venueTenderTypeRevision.deleteMany({ where: { tenderType: { venueId } } }))
      await step(() => prisma.venueTenderType.deleteMany({ where: { venueId } }))
      await step(() => prisma.customer.deleteMany({ where: { venueId } }))
      await step(() => prisma.product.deleteMany({ where: { venueId } }))
      await step(() => prisma.menuCategory.deleteMany({ where: { venueId } }))
      await step(() => prisma.reservationSettings.deleteMany({ where: { venueId } }))
      await step(() => prisma.staffVenue.deleteMany({ where: { venueId } }))
      await step(() => prisma.venue.deleteMany({ where: { id: venueId } }))
    }
    if (staffId) await step(() => prisma.staffOrganization.deleteMany({ where: { staffId } }))
    if (staffId) await step(() => prisma.staff.deleteMany({ where: { id: staffId } }))
    if (orgId) await step(() => prisma.organization.deleteMany({ where: { id: orgId } }))
  })

  describe('ninguna cuenta viva trae el anticipo: se devuelve y no se toca ninguna cuenta', () => {
    it.each([
      ['pendiente', { status: 'PENDING' }],
      ['confirmada', {}],
      ['«No asistió», sin retener', { status: 'NO_SHOW', noShowAt: new Date() }],
    ] as Array<[string, Extra]>)('cita %s', async (_caso, extra) => {
      const c = await pagada(extra)

      const r = await devolver(c.id)

      expect(r.status).toBe(200)
      expect(r.body).toEqual({ reservation: expect.objectContaining({ id: c.id, status: c.status, ...DEVUELTO }) })
      expect(await leer(c.id)).toMatchObject({ status: c.status, ...DEVUELTO })
      expect(devueltoEnStripe(c)).toMatchObject([{ status: 'SUCCEEDED', metadata: { reservationId: c.id } }])
      expect(await cuentas(c.id)).toEqual([])
      expect(rastros(c.id)).toEqual([
        {
          staffId,
          venueId,
          action: 'RESERVATION_DEPOSIT_REFUND_REQUESTED',
          entity: 'Reservation',
          entityId: c.id,
          data: { confirmationCode: c.confirmationCode, amount: '300.00' },
        },
      ])
    })

    it('ya llegó y su cuenta no se pudo abrir', async () => {
      const c = await pagada()
      noAbreLaCuenta = true
      await llego(c.id)

      expect((await devolver(c.id)).status).toBe(200)

      expect(await leer(c.id)).toMatchObject({ status: 'CHECKED_IN', ...DEVUELTO })
      expect(devueltoEnStripe(c)).toHaveLength(1)
      expect(await cuentas(c.id)).toEqual([])
    })

    it.each([
      ['abierta', async () => undefined],
      ['ya cobrada («Le cobramos todo»)', (id: string) => cobrar(id, 350)],
      ['juntada con otra', (id: string) => juntarConOtra(id)],
    ] as Array<[string, (id: string) => Promise<unknown>]>)(
      'ya llegó y su cuenta es por el total, %s: queda igual',
      async (_caso, sigue) => {
        // Llegó sin que constara su pago; Stripe lo dijo después.
        const c = await pagada({ depositStatus: 'PENDING', depositPaidAt: null })
        const { orderId } = (await llego(c.id)).body
        expect(await cuentas(c.id)).toEqual([POR_EL_TOTAL])
        const otra = await sigue(orderId)
        await prisma.reservation.update({ where: { id: c.id }, data: { depositStatus: 'PAID', depositPaidAt: new Date() } })
        const suyas = [orderId, ...(typeof otra === 'string' ? [otra] : [])]
        const antes = await Promise.all(suyas.map(cuentaEntera))

        expect((await devolver(c.id)).status).toBe(200)

        expect(await Promise.all(suyas.map(cuentaEntera))).toEqual(antes)
        expect(await leer(c.id)).toMatchObject({ status: 'CHECKED_IN', ...DEVUELTO })
        expect(devueltoEnStripe(c)).toHaveLength(1)
      },
    )
  })

  describe('su cuenta trae el anticipo', () => {
    it.each([
      ['recién llegada', async () => undefined, {}, 'CHECKED_IN'],
      ['que corrigió un «No asistió»', async () => undefined, { status: 'NO_SHOW', noShowAt: new Date() }, 'CHECKED_IN'],
      ['cubierta entera por el anticipo', async () => undefined, { depositAmount: pesos(350) }, 'CHECKED_IN'],
      ['de una cita ya completada', (id: string) => llamar('post', id, '/complete'), {}, 'COMPLETED'],
    ] as Array<[string, (id: string) => Promise<unknown>, Extra, string]>)(
      '%s: su cuenta se anula, se devuelve, la llegada sigue y otro toque no abre otra',
      async (_caso, sigue, extra, status) => {
        const c = await pagada(extra)
        const toque = () => (extra.status === 'NO_SHOW' ? llamar('post', c.id, '/no-show/undo') : llego(c.id))
        expect((await toque()).status).toBe(200)
        expect(await cuentas(c.id)).toMatchObject([{ total: 350, enLinea: Number(c.depositAmount) }])
        await sigue(c.id)
        const antes = await leer(c.id)

        const r = await devolver(c.id)

        expect(r.status).toBe(200)
        expect(r.body.reservation).toMatchObject({ status, ...DEVUELTO })
        expect(await leer(c.id)).toMatchObject({ status, checkedInAt: antes.checkedInAt, statusLog: antes.statusLog, ...DEVUELTO })
        expect(antes.checkedInAt).not.toBeNull()
        expect(await cuentas(c.id)).toEqual([ANULADA])
        expect(devueltoEnStripe(c)).toHaveLength(1)
        expect(rastros(c.id)).toHaveLength(1)

        if (status === 'CHECKED_IN') expect((await toque()).body.orderId ?? null).toBeNull()
        expect(await cuentas(c.id)).toEqual([ANULADA])
      },
    )

    it('lo que dice la cuenta anulada es que se devolvió el anticipo, no que se deshizo la llegada', async () => {
      const c = await pagada()
      await llego(c.id)
      await devolver(c.id)

      const [cuenta] = await prisma.order.findMany({ where: { reservationId: c.id }, include: { payments: true } })
      expect(cuenta.specialRequests).toBe('Cancelada: Se devolvió el anticipo')
      expect(JSON.stringify(cuenta.payments)).not.toContain('deshacer la llegada')
      expect(logAction).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'ORDER_CANCELLED',
          entityId: cuenta.id,
          staffId,
          data: { reservationId: c.id, reason: 'Se devolvió el anticipo' },
        }),
      )
    })

    it('la caja la cobra después, desde el carrito, por el total', async () => {
      const c = await pagada()
      await llego(c.id)
      await devolver(c.id)

      const items = [{ productId, quantity: 1 }]
      const venta = { staffId, source: 'AVOQADO_ANDROID', orderType: 'TAKEOUT', items, externalId: randomUUID(), reservationId: c.id }
      await createOrderWithItems(venueId!, venta as any)

      expect(await cuentas(c.id)).toEqual([ANULADA, expect.objectContaining({ total: 350, enLinea: 0, falta: 350 })])
    })

    it('con otro cobro ya reembolsado desde la cuenta, como pide el aviso: se devuelve', async () => {
      const c = await pagada()
      const { orderId } = (await llego(c.id)).body
      await cobrar(orderId, 50)
      expect((await devolver(c.id)).status).toBe(409)
      const { id: paymentId } = await prisma.payment.findFirstOrThrow({ where: { orderId, method: 'CASH' } })
      await issueRefund({ venueId: venueId!, paymentId, amount: 5_000, reason: 'RETURNED_GOODS', staffId: staffId! } as any)

      expect((await devolver(c.id)).status).toBe(200)

      expect(await leer(c.id)).toMatchObject({ status: 'CHECKED_IN', ...DEVUELTO })
      expect((await cuentas(c.id)).map(({ estado, enLinea }) => ({ estado, enLinea }))).toEqual([{ estado: 'CANCELLED', enLinea: 0 }])
      expect(devueltoEnStripe(c)).toHaveLength(1)
    })

    it('después se deshace la llegada y vuelve a llegar: su cuenta nueva es por el total', async () => {
      const c = await pagada()
      await llego(c.id)
      await devolver(c.id)
      expect((await llamar('post', c.id, '/check-in/undo')).status).toBe(200)

      expect((await llego(c.id)).status).toBe(200)

      expect(await cuentas(c.id)).toEqual([ANULADA, POR_EL_TOTAL])
      expect(devueltoEnStripe(c)).toHaveLength(1)
    })

    it('su cuenta se juntó y el anticipo está en la otra (hoy juntarlas se rechaza): 409 y nada cambia', async () => {
      const c = await pagada({ depositStatus: 'PENDING', depositPaidAt: null })
      const otra = await juntarConOtra((await llego(c.id)).body.orderId)
      const { id: tenderTypeId } = await ensureReservationPrepaymentTender(prisma, venueId!)
      const importe = { amount: 300, tipAmount: 0, feePercentage: 0, feeAmount: 0, netAmount: 300 }
      await prisma.payment.create({
        data: {
          venueId: venueId!,
          orderId: otra,
          method: 'OTHER',
          status: 'COMPLETED',
          splitType: 'FULLPAYMENT',
          tenderTypeId,
          ...importe,
        },
      })
      await prisma.reservation.update({ where: { id: c.id }, data: { depositStatus: 'PAID' } })
      const antes = [await leer(c.id), await cuentaEntera(otra)]

      expect((await devolver(c.id)).body).toMatchObject({ code: 'DEPOSIT_ORDER_HAS_PAYMENT' })

      expect([await leer(c.id), await cuentaEntera(otra)]).toEqual(antes)
      expect(provider.refund).not.toHaveBeenCalled()
    })

    it.each([
      [
        'otro cobro',
        (id: string) => cobrar(id, 50),
        'DEPOSIT_ORDER_HAS_PAYMENT',
        'Esta cuenta ya tiene un cobro. Haz el reembolso desde la cuenta',
      ],
      [
        'un cobro sin confirmar',
        (id: string) =>
          prisma.payment.create({
            data: {
              venueId: venueId!,
              orderId: id,
              amount: 50,
              tipAmount: 0,
              method: 'CREDIT_CARD',
              status: 'PENDING',
              feePercentage: 0,
              feeAmount: 0,
              netAmount: 50,
              splitType: 'FULLPAYMENT',
            },
          }),
        'DEPOSIT_ORDER_HAS_PAYMENT',
        'Esta cuenta tiene un cobro en curso. Espera a que termine',
      ],
      [
        'la terminal cobrándola',
        (id: string) =>
          prisma.terminalPaymentRequest.create({
            data: {
              requestId: randomUUID(),
              venueId: venueId!,
              terminalId: `t-${alAzar()}`,
              orderId: id,
              amountCents: 5000,
              status: 'PENDING',
              expiresAt: new Date(Date.now() + 60_000),
              deliveryProvenance: { deliveries: [] },
            },
          }),
        'ORDER_CANCEL_BLOCKED_BY_TERMINAL_CHARGE',
        expect.any(String),
      ],
      [
        'su factura viva',
        (id: string) => facturar({ orderId: id }),
        'DEPOSIT_ORDER_HAS_PAYMENT',
        'Esta cuenta ya se facturó. Cancela la factura y vuelve a intentarlo',
      ],
      [
        'la factura global que la ampara, aunque ya esté cancelada',
        async (id: string) =>
          prisma.cfdiGlobalOrden.create({
            data: { cfdiId: (await facturar({ isGlobal: true, status: 'CANCELLED' })).id, orderId: id, huella: `h-${alAzar()}` },
          }),
        'DEPOSIT_ORDER_HAS_PAYMENT',
        'Esta cuenta ya va en una factura global. Escríbenos para devolver el anticipo',
      ],
      [
        'otro producto',
        (id: string) =>
          prisma.orderItem.create({ data: { orderId: id, productName: 'Shampoo', quantity: 1, unitPrice: 80, taxAmount: 0, total: 80 } }),
        'DEPOSIT_ORDER_HAS_ITEMS',
        expect.stringMatching(/ya no trae sólo lo de la reserva: mientras siga así, el anticipo no se puede devolver\.$/),
      ],
    ] as Array<[string, (id: string) => Promise<unknown>, string, unknown]>)(
      'con %s: 409 y nada cambia',
      async (_caso, agregar, code, message) => {
        const c = await pagada()
        const { orderId } = (await llego(c.id)).body
        await agregar(orderId)
        const antes = [await leer(c.id), await cuentaEntera(orderId)]

        const r = await devolver(c.id)

        expect(r.status).toBe(409)
        expect(r.body).toMatchObject({ code, message })
        expect([await leer(c.id), await cuentaEntera(orderId)]).toEqual(antes)
        expect(provider.refund).not.toHaveBeenCalled()
        expect(rastros(c.id)).toEqual([])
      },
    )
  })

  it.each([
    [
      'sin anticipo del personal (depósito de su reserva en línea)',
      { depositRequestedAt: null },
      'DEPOSIT_NOT_REFUNDABLE',
      /no tiene un anticipo pagado/,
    ],
    ['por pagar', { depositStatus: 'PENDING' }, 'DEPOSIT_NOT_REFUNDABLE', /no tiene un anticipo pagado/],
    ['pagado sin su cobro de Stripe', { depositProcessorRef: null }, 'DEPOSIT_NOT_REFUNDABLE', /no tiene un anticipo pagado/],
    ['en disputa', { depositStatus: 'DISPUTED' }, 'DEPOSIT_NOT_REFUNDABLE', /no tiene un anticipo pagado/],
    [
      'retenido',
      { status: 'NO_SHOW', depositStatus: 'FORFEITED' },
      'DEPOSIT_FORFEITED',
      /^El negocio se queda con el anticipo cuando no asisten\. Si sí vino, toca «Sí llegó»\.$/,
    ],
    [
      'con la devolución pedida',
      { refundStatus: 'PENDING', refundRetryCount: 1, refundRequestedAt: new Date() },
      'DEPOSIT_ALREADY_REFUNDED',
      /Ya se pidió devolver/,
    ],
    ['ya devuelto', { depositStatus: 'REFUNDED', refundStatus: 'SUCCEEDED' }, 'DEPOSIT_ALREADY_REFUNDED', /Ya se pidió devolver/],
    ['con la devolución rechazada', { refundStatus: 'FAILED' }, 'DEPOSIT_ALREADY_REFUNDED', /Ya se pidió devolver/],
    ['de una cita cancelada', { status: 'CANCELLED' }, 'DEPOSIT_NOT_REFUNDABLE', /cancelada/],
    ['retenido de una cita cancelada tarde', { status: 'CANCELLED', depositStatus: 'FORFEITED' }, 'DEPOSIT_NOT_REFUNDABLE', /cancelada/],
    [
      'que ya se descontó en la caja',
      { status: 'CHECKED_IN', checkedInAt: new Date(), depositSettledAt: new Date() },
      'DEPOSIT_ALREADY_ANSWERED',
      /sólo lo que faltaba/,
    ],
  ] as Array<[string, Extra, string, RegExp]>)('un anticipo %s: 409 y nada cambia', async (_caso, extra, code, message) => {
    const c = await pagada(extra)
    const antes = await leer(c.id)

    const r = await devolver(c.id)

    expect(r.status).toBe(409)
    expect(r.body).toMatchObject({ code, message: expect.stringMatching(message) })
    expect(await leer(c.id)).toEqual(antes)
    expect(provider.refund).not.toHaveBeenCalled()
    expect(rastros(c.id)).toEqual([])
  })

  it('la que se cambió de clase manda a la de hoy, y la de otro negocio no se encuentra', async () => {
    const deHoy = await pagada()
    const deAntes = await pagada({ status: 'CANCELLED', changedToReservationId: deHoy.id })

    expect((await devolver(deAntes.id)).body).toMatchObject({ code: 'RESERVATION_CHANGED' })
    await expect(devolverAnticipo({ venueId: 'otro', reservationId: deHoy.id, staffId: staffId! })).rejects.toMatchObject({
      statusCode: 404,
    })

    for (const { id } of [deHoy, deAntes]) expect((await leer(id)).refundStatus).toBeNull()
  })

  it('devuelto, ya no se pide otro ni se quita, y repetir la misma petición contesta lo mismo sin devolver otra vez', async () => {
    const c = await pagada()
    const primera = await devolver(c.id, `k-${c.id}`)
    const repetida = await devolver(c.id, `k-${c.id}`)
    expect([repetida.status, repetida.body]).toEqual([200, primera.body])

    expect(await llamar('post', c.id, '/deposit-request', { cuerpo: { amount: 100 } })).toMatchObject({
      status: 409,
      body: { code: 'DEPOSIT_ALREADY_REFUNDED', message: expect.stringContaining('agenda una nueva') },
    })
    expect((await llamar('delete', c.id, '/deposit-request')).status).toBe(409)
    expect((await devolver(c.id)).body.code).toBe('DEPOSIT_ALREADY_REFUNDED')

    expect(await leer(c.id)).toMatchObject({ depositAmount: pesos(300), ...DEVUELTO })
    expect(devueltoEnStripe(c)).toHaveLength(1)
  })

  describe('Stripe', () => {
    it('la rechaza: queda «No se pudo» con el dinero en el negocio, y nace su caso', async () => {
      const c = await pagada()
      provider.refund.mockRejectedValue(
        Object.assign(new Error('saldo insuficiente'), { type: 'StripeInvalidRequestError', statusCode: 400 }),
      )

      const r = await devolver(c.id)

      expect(r.status).toBe(200)
      expect(r.body.reservation).toMatchObject({ depositStatus: 'PAID', refundStatus: 'FAILED', refundFailedReason: 'saldo insuficiente' })
      await abrirCasosDeDepositosRechazados()
      expect(await prisma.moneyAnomaly.findMany({ where: { reservationId: c.id }, select: { category: true, resolvedAt: true } })).toEqual([
        { category: 'DEPOSIT_REFUND_FAILED', resolvedAt: null },
      ])
    })

    it('no contesta: queda en proceso, y el reintento la termina sin hacer otra', async () => {
      const c = await pagada()
      const deVerdad = provider.refund.getMockImplementation()!
      // La hizo, pero su respuesta se perdió.
      provider.refund.mockImplementationOnce(async (...a: unknown[]) => {
        await deVerdad(...a)
        throw new Error('se cortó la conexión')
      })

      const r = await devolver(c.id)

      expect(r.status).toBe(200)
      expect(r.body.reservation).toMatchObject({ depositStatus: 'PAID', refundStatus: 'PENDING' })
      await reintentarDevolucionesPedidas(new Date(Date.now() + HORA))
      expect(await leer(c.id)).toMatchObject(DEVUELTO)
      expect(devueltoEnStripe(c)).toHaveLength(1)
    })

    describe('no contesta nunca (hz:0e9fdf20:D1): RECEPCIÓN no se queda esperando, y su respuesta tardía se guarda sola', () => {
      it.each([
        ['devolver', (id: string) => devolver(id), 'CONFIRMED'],
        ['cancelar la cita', (id: string) => cancelar(id), 'CANCELLED'],
      ])('%s', async (_que, hacer, status) => {
        const c = await pagada()
        let soltar!: () => void
        provider.listRefunds.mockImplementationOnce(() => new Promise(r => (soltar = () => r([]))))
        apurado = true

        const r = await Promise.race([hacer(c.id), new Promise<'COLGADA'>(x => setTimeout(() => x('COLGADA'), 5_000))])

        expect(r).toMatchObject({ status: 200 })
        expect(await leer(c.id)).toMatchObject({ status, depositStatus: 'PAID', refundStatus: 'PENDING' })
        soltar()
        for (let i = 0; i < 50 && (await leer(c.id)).refundStatus !== 'SUCCEEDED'; i++) await new Promise(x => setTimeout(x, 50))
        expect(await leer(c.id)).toMatchObject({ status, depositStatus: 'REFUNDED', refundStatus: 'SUCCEEDED' })
        expect(devueltoEnStripe(c)).toHaveLength(1)
      })
    })

    it('el servidor muere entre guardar y mandarla: ya quedó pedida, sin cuenta que la descuente, y el reintento la manda una vez', async () => {
      const c = await pagada()
      await llego(c.id)
      mueraAntesDeMandar = true

      expect((await devolver(c.id)).status).toBe(200)

      expect(await leer(c.id)).toMatchObject({ depositStatus: 'PAID', refundStatus: 'PENDING', refundRetryCount: 0 })
      expect(await cuentas(c.id)).toMatchObject([{ estado: 'CANCELLED', enLinea: 0 }])
      expect(provider.refund).not.toHaveBeenCalled()

      await jest.requireActual('@/services/payments/devolucionDelDeposito').reintentarDevolucionesPedidas()
      expect(await leer(c.id)).toMatchObject(DEVUELTO)
      expect(devueltoEnStripe(c)).toHaveLength(1)
    })
  })

  describe('a la vez, en los dos órdenes: el dinero queda en un solo lugar', () => {
    const formadas = (id: string, primera: () => Promise<any>, segunda: () => Promise<any>) =>
      formadasEnLaCita(prisma, id, primera, segunda).then(rs => rs.map(r => (r.status === 'fulfilled' ? r.value : r.reason)))
    const ORDENES = [['devolver primero'], ['devolver después']] as const
    const enOrden = (orden: string, id: string, otra: () => Promise<any>) => {
      const devolverla = () => devolver(id)
      return orden === 'devolver primero' ? formadas(id, devolverla, otra) : formadas(id, otra, devolverla).then(([o, d]) => [d, o])
    }

    it.each(ORDENES)('con «Llegó», %s: se devuelve, y la cuenta de su llegada es por el total', async orden => {
      const c = await pagada()

      const [d, l] = await enOrden(orden, c.id, () => llego(c.id))

      expect([d.status, l.status]).toEqual([200, 200])
      expect(await leer(c.id)).toMatchObject({ status: 'CHECKED_IN', ...DEVUELTO })
      expect(await cuentas(c.id)).toEqual([POR_EL_TOTAL])
      expect(devueltoEnStripe(c)).toHaveLength(1)
    })

    it.each(ORDENES)('con la cuenta de una llegada ya guardada que se está abriendo, %s', async orden => {
      const c = await pagada()
      noAbreLaCuenta = true
      await llego(c.id)
      noAbreLaCuenta = false

      const [d] = await enOrden(orden, c.id, () =>
        abrirCuentaDelAnticipo({
          venueId: venueId!,
          reservationId: c.id,
          actor: { type: 'HUMAN', staffId: staffId! },
          source: 'DASHBOARD',
        }),
      )

      expect(d.status).toBe(200)
      expect(await leer(c.id)).toMatchObject({ status: 'CHECKED_IN', ...DEVUELTO })
      // La que nació con el descuento se anuló; la que se abre después nace por el total.
      expect(await cuentas(c.id)).toEqual([orden === 'devolver primero' ? POR_EL_TOTAL : ANULADA])
      expect(devueltoEnStripe(c)).toHaveLength(1)
    })

    const DEVUELTA = { status: 'NO_SHOW', ...DEVUELTO, devueltas: 1 }
    const RETENIDA = { status: 'NO_SHOW', depositStatus: 'FORFEITED', refundStatus: null, devueltas: 0 }
    const dondeQuedo = async (c: Reservation) => {
      const { status, depositStatus, refundStatus } = await leer(c.id)
      return { status, depositStatus, refundStatus, devueltas: devueltoEnStripe(c).length }
    }

    it.each(ORDENES)('con «No asistió» y el depósito retenible, %s: o se devuelve o se retiene', async orden => {
      await prisma.reservationSettings.update({ where: { venueId }, data: { forfeitDeposit: true } })
      const c = await pagada({ startsAt: new Date(Date.now() - HORA), endsAt: new Date(Date.now() - HORA / 2) })

      const [d, n] = await enOrden(orden, c.id, () => noAsistio(c.id))

      expect(n.status).toBe(200)
      if (orden === 'devolver primero') expect(d.status).toBe(200)
      // «No asistió» se guarda antes de retener: la que llega después puede entrar en medio, y entonces ya no hay nada que retener.
      expect(await dondeQuedo(c)).toEqual(d.status === 200 ? DEVUELTA : RETENIDA)
    })

    it.each(ORDENES)('con la retención de un «No asistió» ya guardado, %s', async orden => {
      await prisma.reservationSettings.update({ where: { venueId }, data: { forfeitDeposit: true } })
      const c = await pagada({ status: 'NO_SHOW', noShowAt: new Date() })

      const [d] = await enOrden(orden, c.id, () => handleNoShowDepositForfeit(c.id, venueId!))

      expect(d.body.code ?? d.status).toBe(orden === 'devolver primero' ? 200 : 'DEPOSIT_FORFEITED')
      expect(await dondeQuedo(c)).toEqual(orden === 'devolver primero' ? DEVUELTA : RETENIDA)
    })

    it.each(ORDENES)('con cancelar la cita, %s: una sola devolución', async orden => {
      const c = await pagada()

      const [d, x] = await enOrden(orden, c.id, () => cancelar(c.id))

      expect(x.status).toBe(200)
      expect(d.status).toBe(orden === 'devolver primero' ? 200 : 409)
      expect(await leer(c.id)).toMatchObject({ status: 'CANCELLED', ...DEVUELTO })
      expect(devueltoEnStripe(c)).toHaveLength(1)
    })

    it.each(ORDENES)('con cambiarla de clase, %s: o se devuelve o se va con ella a la clase nueva', async orden => {
      const [deAntes, nueva] = await Promise.all(
        [1, 2].map(n =>
          prisma.classSession.create({
            data: {
              venueId: venueId!,
              productId,
              startsAt: new Date(Date.now() + n * HORA),
              endsAt: new Date(Date.now() + (n + 1) * HORA),
              duration: 60,
              capacity: 10,
            },
          }),
        ),
      )
      const c = await pagada({ classSessionId: deAntes.id })

      const [d, cambio] = await enOrden(orden, c.id, () =>
        rescheduleClassReservation({ venueId: venueId!, reservationId: c.id, newClassSessionId: nueva.id, rescheduledBy: staffId! }),
      )

      if (orden === 'devolver primero') {
        expect([d.status, cambio.code]).toEqual([200, 'DEPOSIT_NOT_SETTLED'])
        expect(await leer(c.id)).toMatchObject({ status: 'CONFIRMED', changedToReservationId: null, ...DEVUELTO })
        expect(devueltoEnStripe(c)).toHaveLength(1)
      } else {
        expect([d.status, d.body.code]).toEqual([409, 'RESERVATION_CHANGED'])
        expect(await leer(cambio.id)).toMatchObject({ classSessionId: nueva.id, depositStatus: 'PAID', refundStatus: null })
        expect(devueltoEnStripe(c)).toEqual([])
      }
    })

    it.each([
      ['sin llegar', false],
      ['con su cuenta', true],
    ])('dos «Devolver», %s: una devuelve y la otra dice que ya', async (_caso, conCuenta) => {
      const c = await pagada()
      if (conCuenta) await llego(c.id)

      const [una, otra] = await formadas(
        c.id,
        () => devolver(c.id),
        () => devolver(c.id),
      )

      expect([una.status, otra.status, otra.body.code]).toEqual([200, 409, 'DEPOSIT_ALREADY_REFUNDED'])
      expect(await leer(c.id)).toMatchObject(DEVUELTO)
      expect(devueltoEnStripe(c)).toHaveLength(1)
      expect(rastros(c.id)).toHaveLength(1)
    })
  })

  it('«No asistió» con una devolución pedida no la retiene; sin ella, un depósito pagado en línea se retiene como siempre', async () => {
    await prisma.reservationSettings.update({ where: { venueId }, data: { forfeitDeposit: true } })
    const paso = { startsAt: new Date(Date.now() - HORA), endsAt: new Date(Date.now() - HORA / 2) }
    const [enProceso, enLinea] = [await pagada(paso), await pagada({ ...paso, depositRequestedAt: null })]
    mueraAntesDeMandar = true
    await devolver(enProceso.id)

    for (const { id } of [enProceso, enLinea]) expect((await noAsistio(id)).status).toBe(200)

    expect(await leer(enProceso.id)).toMatchObject({ status: 'NO_SHOW', depositStatus: 'PAID', refundStatus: 'PENDING' })
    expect(await leer(enLinea.id)).toMatchObject({ status: 'NO_SHOW', depositStatus: 'FORFEITED', refundStatus: null })
  })
})
