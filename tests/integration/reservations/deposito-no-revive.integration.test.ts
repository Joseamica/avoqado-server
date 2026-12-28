/**
 * Integration (REAL DB) — hz:fefa11b6:D20, bloque 0b: el cobro de un depósito nunca revive lo que ya se cerró.
 *  - Reconfirmar desde la app de clientes sólo pasa a pagado un depósito PENDIENTE o VENCIDO de la misma sesión (antes: cualquiera
 *    que no fuera PAID, también uno DEVUELTO) y no vuelve a confirmar una reserva que una PERSONA canceló (la que el sistema canceló
 *    sólo porque venció el plazo del depósito sí se recupera, como siempre).
 *  - El aviso de Stripe tampoco re-confirma una cancelada: registra el cobro (el dinero sí entró) y lo devuelve solo; si la
 *    devolución no se completa, queda una alerta de dinero (una por sesión).
 *  - Pedir un enlace nuevo no reescribe «pendiente» sobre un depósito que se cobró mientras se preparaba el enlace.
 * Stripe no se toca: el proveedor va simulado; la base es real.
 */
process.env.NODE_ENV = process.env.NODE_ENV || 'test'

const merchant: { id: string; platformFeeBps: number } = { id: '', platformFeeBps: 0 }
const provider = {
  getPaymentStatus: jest.fn(),
  createCheckoutSession: jest.fn(),
  expireAuthorizationCheckout: jest.fn(),
  refund: jest.fn(),
  getRefund: jest.fn(),
  listRefunds: jest.fn(),
}
jest.mock('@/services/payments/provider-registry', () => ({ __esModule: true, getProvider: () => provider }))
jest.mock('@/services/payments/ecommerceCapability', () => ({
  __esModule: true,
  resolveChargeableStripeMerchant: jest.fn(async () => merchant),
}))
jest.mock('@/services/superadmin/platformSettings.service', () => ({ __esModule: true, getVatRateBps: jest.fn(async () => 1600) }))

import '../../__helpers__/integration-setup'
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { createDepositCheckoutForConsumer, finalizeDepositCheckoutForConsumer } from '@/services/consumer/reservation.consumer.service'
import { processStripeConnectWebhookEvent } from '@/services/payments/reservation-deposit-webhook.service'
import { cancelClassSession } from '@/services/dashboard/classSession.dashboard.service'

const RUN = Date.now()

describe('D20 0b — el cobro de un depósito no revive lo cerrado (integration, real DB)', () => {
  let orgId: string | undefined
  let venueId: string | undefined
  let venueSlug: string
  let consumerId: string | undefined
  let customerId: string
  let providerId: string

  const mkReservation = async (extra: Partial<Prisma.ReservationUncheckedCreateInput>) =>
    prisma.reservation.create({
      data: {
        venueId: venueId!,
        confirmationCode: `ITEST-DEP-${RUN}-${Math.random().toString(36).slice(2, 7).toUpperCase()}`,
        startsAt: new Date(Date.now() + 86_400_000),
        endsAt: new Date(Date.now() + 90_000_000),
        blockedEndsAt: new Date(Date.now() + 90_000_000),
        duration: 60,
        status: 'PENDING',
        customerId,
        ecommerceMerchantId: merchant.id,
        guestName: 'Ana',
        depositAmount: new Prisma.Decimal(100),
        depositStatus: 'PENDING',
        checkoutSessionId: `cs_${RUN}_${Math.random().toString(36).slice(2, 9)}`,
        ...extra,
      },
    })

  const pagado = () => ({ status: 'PAID', paidAt: new Date(), paymentIntentId: 'pi_simulado' })
  const avisoDeStripe = (sessionId: string) => ({
    id: `evt_${Math.random().toString(36).slice(2, 12)}`,
    type: 'checkout.session.completed',
    account: 'acct_simulado',
    livemode: false,
    data: { id: sessionId, payment_status: 'paid', payment_intent: 'pi_simulado', metadata: { type: 'reservation_deposit' } },
  })
  const anomalias = (reservationId: string) => prisma.moneyAnomaly.findMany({ where: { reservationId } })

  beforeAll(async () => {
    const org = await prisma.organization.create({
      data: { name: 'ITEST DEP Org', email: `itest-dep-${RUN}@test.com`, phone: '5550000000' },
    })
    orgId = org.id
    venueSlug = `itest-dep-${RUN}`
    const venue = await prisma.venue.create({
      data: {
        name: 'ITEST DEP Venue',
        slug: venueSlug,
        organizationId: org.id,
        address: 'X',
        city: 'X',
        state: 'X',
        country: 'MX',
        zipCode: '00000',
        timezone: 'America/Mexico_City',
      },
    })
    venueId = venue.id
    consumerId = (await prisma.consumer.create({ data: { email: `ana-dep-${RUN}@test.com` }, select: { id: true } })).id
    customerId = (await prisma.customer.create({ data: { venueId: venue.id, consumerId, firstName: 'Ana' }, select: { id: true } })).id
    // El enlace nuevo fija su comercio en la reserva (llave foránea) y la devolución lo busca como Stripe Connect: hace falta uno de
    // verdad, aunque Stripe vaya simulado. El proveedor se comparte con otras pruebas (código único): se reusa y no se borra.
    providerId = (
      await prisma.paymentProvider.upsert({
        where: { code: 'STRIPE_CONNECT' },
        create: { code: 'STRIPE_CONNECT', name: 'Stripe Connect', type: 'PAYMENT_PROCESSOR', countryCode: ['MX'] },
        update: {},
      })
    ).id
    merchant.id = (
      await prisma.ecommerceMerchant.create({
        data: {
          venueId: venue.id,
          businessName: 'Pagos en línea de prueba',
          contactEmail: `itest-dep-${RUN}@example.test`,
          publicKey: `pk_test_dep_${RUN}`,
          secretKeyHash: `hash-dep-${RUN}`,
          providerId,
          providerCredentials: {},
        },
      })
    ).id
  })

  beforeEach(() => {
    provider.getPaymentStatus.mockReset()
    provider.createCheckoutSession.mockReset()
    provider.expireAuthorizationCheckout.mockReset().mockResolvedValue(undefined)
    provider.refund.mockReset().mockResolvedValue({ status: 'SUCCEEDED', refundId: 're_simulado' })
    // Cada intento de devolver consulta primero las devoluciones del cobro (Codex r9 #1).
    provider.listRefunds.mockReset().mockResolvedValue([])
  })

  afterAll(async () => {
    const step = (fn: () => Promise<unknown>) => fn().catch(() => {})
    if (venueId) {
      const ids = (await prisma.reservation.findMany({ where: { venueId }, select: { id: true } })).map(r => r.id)
      await step(() => prisma.moneyAnomaly.deleteMany({ where: { reservationId: { in: ids } } }))
      await step(() => prisma.processedStripeEvent.deleteMany({ where: { account: 'acct_simulado' } }))
      await step(() => prisma.processedStripeEvent.deleteMany({ where: { stripeEventId: { startsWith: `reconciliation:cs_${RUN}` } } }))
      await step(() => prisma.reservation.deleteMany({ where: { venueId } }))
      await step(() => prisma.classSession.deleteMany({ where: { venueId } }))
      await step(() => prisma.product.deleteMany({ where: { venueId } }))
      await step(() => prisma.menuCategory.deleteMany({ where: { venueId } }))
      await step(() => prisma.reservationSettings.deleteMany({ where: { venueId } }))
      await step(() => prisma.customer.deleteMany({ where: { venueId } }))
      await step(() => prisma.ecommerceMerchant.deleteMany({ where: { venueId } }))
      await step(() => prisma.venue.deleteMany({ where: { id: venueId } }))
    }
    if (consumerId) await step(() => prisma.consumer.deleteMany({ where: { id: consumerId } }))
    if (orgId) await step(() => prisma.organization.deleteMany({ where: { id: orgId } }))
  })

  describe('reconfirmar desde la app', () => {
    it('🔴 un depósito DEVUELTO no vuelve a quedar pagado', async () => {
      const r = await mkReservation({ status: 'CANCELLED', depositStatus: 'REFUNDED', depositRefundedAt: new Date() })
      provider.getPaymentStatus.mockResolvedValue(pagado())

      await expect(finalizeDepositCheckoutForConsumer(consumerId!, r.checkoutSessionId!)).rejects.toThrow(/cancelada/)

      const fila = await prisma.reservation.findUniqueOrThrow({ where: { id: r.id } })
      expect(fila.depositStatus).toBe('REFUNDED')
      expect(fila.status).toBe('CANCELLED')
      expect(provider.refund).not.toHaveBeenCalled()
    })

    it('un depósito RETENIDO (no llegó) no vuelve a quedar pagado', async () => {
      const r = await mkReservation({ status: 'NO_SHOW', depositStatus: 'FORFEITED', depositPaidAt: new Date() })
      provider.getPaymentStatus.mockResolvedValue(pagado())
      await finalizeDepositCheckoutForConsumer(consumerId!, r.checkoutSessionId!)
      const fila = await prisma.reservation.findUniqueOrThrow({ where: { id: r.id } })
      expect(fila.depositStatus).toBe('FORFEITED')
      expect(fila.status).toBe('NO_SHOW')
    })

    it('🔴 reserva que una persona CANCELÓ con depósito pendiente que sí se pagó: no se confirma, se devuelve sola y la app lo dice', async () => {
      const r = await mkReservation({ status: 'CANCELLED', cancelledBy: 'CUSTOMER', cancelledAt: new Date() })
      provider.getPaymentStatus.mockResolvedValue(pagado())

      await expect(finalizeDepositCheckoutForConsumer(consumerId!, r.checkoutSessionId!)).rejects.toThrow(/cancelada/)
      // La app vuelve a preguntar: misma respuesta, sin otra devolución ni otra alerta.
      await expect(finalizeDepositCheckoutForConsumer(consumerId!, r.checkoutSessionId!)).rejects.toThrow(/cancelada/)

      const fila = await prisma.reservation.findUniqueOrThrow({ where: { id: r.id } })
      expect(fila.status).toBe('CANCELLED')
      expect(fila.depositStatus).toBe('REFUNDED')
      expect(fila.depositPaidAt).toBeTruthy()
      expect(provider.refund).toHaveBeenCalledTimes(1)
      // La alerta nace con el cobro (no se pierde si el proceso cae) y queda resuelta al devolverse.
      const a = await anomalias(r.id)
      expect(a.map(x => [x.category, x.resolvedAt !== null])).toEqual([['DEPOSIT_PAID_ON_CANCELLED_RESERVATION', true]])
    })

    it('si esa devolución automática falla: el cobro queda registrado y UNA alerta de dinero', async () => {
      const r = await mkReservation({ status: 'CANCELLED', cancelledBy: 'CUSTOMER', cancelledAt: new Date() })
      provider.getPaymentStatus.mockResolvedValue(pagado())
      provider.refund.mockRejectedValue(new Error('stripe caído'))

      await expect(finalizeDepositCheckoutForConsumer(consumerId!, r.checkoutSessionId!)).rejects.toThrow(/cancelada/)

      const fila = await prisma.reservation.findUniqueOrThrow({ where: { id: r.id } })
      expect(fila.status).toBe('CANCELLED')
      expect(fila.depositStatus).toBe('PAID')
      // hz:ea4f509b:D2 (dirección A): un error pasajero de Stripe deja la devolución «en proceso»; la termina el reintento.
      expect(fila.refundStatus).toBe('PENDING')
      expect((await anomalias(r.id)).map(a => [a.category, a.resolvedAt])).toEqual([['DEPOSIT_PAID_ON_CANCELLED_RESERVATION', null]])
    })

    it('regresión: pendiente y pagado ⇒ PAID y CONFIRMED', async () => {
      const r = await mkReservation({})
      provider.getPaymentStatus.mockResolvedValue(pagado())
      const res = await finalizeDepositCheckoutForConsumer(consumerId!, r.checkoutSessionId!)
      expect(res).toEqual(expect.objectContaining({ status: 'CONFIRMED', depositStatus: 'PAID' }))
      expect(await anomalias(r.id)).toHaveLength(0)
    })

    it('regresión: el SISTEMA la canceló porque venció el plazo y el pago fue a tiempo ⇒ se recupera (PAID y CONFIRMED)', async () => {
      const r = await mkReservation({
        status: 'CANCELLED',
        cancelledBy: 'SYSTEM',
        cancellationReason: 'Reservation deposit payment window expired',
        cancelledAt: new Date(),
        depositStatus: 'EXPIRED',
      })
      provider.getPaymentStatus.mockResolvedValue(pagado())
      const res = await finalizeDepositCheckoutForConsumer(consumerId!, r.checkoutSessionId!)
      expect(res).toEqual(expect.objectContaining({ status: 'CONFIRMED', depositStatus: 'PAID' }))
      expect(provider.refund).not.toHaveBeenCalled()
    })

    it('🔴 una CLASE que canceló el negocio (también «SYSTEM») con depósito vencido no se re-confirma: se devuelve', async () => {
      const r = await mkReservation({
        status: 'CANCELLED',
        cancelledBy: 'SYSTEM',
        cancellationReason: 'Sesión cancelada por el negocio',
        cancelledAt: new Date(),
        depositStatus: 'EXPIRED',
      })
      provider.getPaymentStatus.mockResolvedValue(pagado())
      await expect(finalizeDepositCheckoutForConsumer(consumerId!, r.checkoutSessionId!)).rejects.toThrow(/cancelada/)
      const fila = await prisma.reservation.findUniqueOrThrow({ where: { id: r.id } })
      expect(fila.status).toBe('CANCELLED')
      expect(fila.depositStatus).toBe('REFUNDED')
    })
  })

  describe('aviso de Stripe', () => {
    it('🔴 reserva que una persona CANCELÓ con depósito pendiente: registra el cobro, NO la confirma y lo devuelve', async () => {
      const r = await mkReservation({ status: 'CANCELLED', cancelledBy: 'staff-1', cancelledAt: new Date() })
      await processStripeConnectWebhookEvent(avisoDeStripe(r.checkoutSessionId!) as never)
      const fila = await prisma.reservation.findUniqueOrThrow({ where: { id: r.id } })
      expect(fila.status).toBe('CANCELLED')
      expect(fila.depositStatus).toBe('REFUNDED')
      expect(fila.depositProcessorRef).toBe('pi_simulado')
      expect(provider.refund).toHaveBeenCalledTimes(1)
    })

    it('el aviso que llega DESPUÉS de que la app registró y devolvió el mismo cobro no deja una alerta falsa', async () => {
      const r = await mkReservation({ status: 'CANCELLED', cancelledBy: 'CUSTOMER', cancelledAt: new Date() })
      provider.getPaymentStatus.mockResolvedValue(pagado())
      await expect(finalizeDepositCheckoutForConsumer(consumerId!, r.checkoutSessionId!)).rejects.toThrow(/cancelada/)
      await processStripeConnectWebhookEvent(avisoDeStripe(r.checkoutSessionId!) as never)
      const a = await anomalias(r.id)
      expect(a.map(x => x.category)).toEqual(['DEPOSIT_PAID_ON_CANCELLED_RESERVATION'])
      expect(a[0].resolvedAt).not.toBeNull()
    })

    it('🔴 vencida por el plazo y DESPUÉS el negocio canceló la clase: el pago no la revive, se devuelve (Codex 0-r4 #1)', async () => {
      const categoria = await prisma.menuCategory.create({ data: { venueId: venueId!, name: 'Clases', slug: `clases-dep-${RUN}` } })
      const yoga = await prisma.product.create({
        data: {
          venueId: venueId!,
          sku: `DEP-${RUN}`,
          name: 'Yoga',
          categoryId: categoria.id,
          price: new Prisma.Decimal(200),
          type: 'CLASS',
        },
      })
      const clase = await prisma.classSession.create({
        data: {
          venueId: venueId!,
          productId: yoga.id,
          startsAt: new Date(Date.now() + 86_400_000),
          endsAt: new Date(Date.now() + 90_000_000),
          duration: 60,
          capacity: 10,
          status: 'CANCELLED',
        },
      })
      // El orden real: la conciliación la venció (SYSTEM + motivo de plazo) y luego el negocio canceló la clase, que sólo toca
      // reservas PENDING/CONFIRMED: ésta conserva el motivo del vencimiento.
      const r = await mkReservation({
        classSessionId: clase.id,
        productId: yoga.id,
        status: 'CANCELLED',
        cancelledBy: 'SYSTEM',
        cancellationReason: 'Reservation deposit payment window expired',
        cancelledAt: new Date(),
        depositStatus: 'EXPIRED',
      })
      provider.getPaymentStatus.mockResolvedValue(pagado())

      await expect(finalizeDepositCheckoutForConsumer(consumerId!, r.checkoutSessionId!)).rejects.toThrow(/cancelada/)

      const fila = await prisma.reservation.findUniqueOrThrow({ where: { id: r.id } })
      expect(fila.status).toBe('CANCELLED')
      expect(fila.depositStatus).toBe('REFUNDED')
      expect(provider.refund).toHaveBeenCalledTimes(1)
    })

    it('🔴 el MISMO aviso reentregado (ya procesado) cierra la alerta si la devolución ya está guardada (Codex 0-r4 #2)', async () => {
      const r = await mkReservation({ status: 'CANCELLED', cancelledBy: 'staff-1', cancelledAt: new Date() })
      const aviso = avisoDeStripe(r.checkoutSessionId!)
      await processStripeConnectWebhookEvent(aviso as never)
      expect((await prisma.reservation.findUniqueOrThrow({ where: { id: r.id } })).depositStatus).toBe('REFUNDED')
      // Simula la caída: la devolución quedó guardada, pero la alerta no alcanzó a cerrarse.
      await prisma.moneyAnomaly.updateMany({
        where: { reservationId: r.id },
        data: { resolvedAt: null, resolvedBy: null, resolution: null },
      })

      await processStripeConnectWebhookEvent(aviso as never) // Stripe reentrega el mismo evento (mismo id)

      expect((await anomalias(r.id)).map(a => a.resolvedAt !== null)).toEqual([true])
    })

    // hz:ea4f509b:D2, Codex r9 #2 (antes caso declarado de 0-r5 #1): «Cancelar clase» aparta también las reservas vencidas de la clase
    // (en orden, después de la clase) y el cobro lee la clase DESPUÉS de apartar su reserva. Así, el aviso de Stripe nunca deja una
    // reserva confirmada en una clase cancelada: o lee la clase ya cancelada, o la revive antes y la cancelación la vuelve a cancelar
    // con su devolución.
    describe('🔴 «Cancelar clase» cruzada con el pago tardío de una reserva vencida de esa clase (Codex r9 #2)', () => {
      const preparar = async (sufijo: string) => {
        const categoria = await prisma.menuCategory.create({
          data: { venueId: venueId!, name: `Clases ${sufijo}`, slug: `clases-${sufijo}-${RUN}` },
        })
        const producto = await prisma.product.create({
          data: {
            venueId: venueId!,
            sku: `${sufijo}-${RUN}`,
            name: 'Pilates',
            categoryId: categoria.id,
            price: new Prisma.Decimal(200),
            type: 'CLASS',
          },
        })
        const clase = await prisma.classSession.create({
          data: {
            venueId: venueId!,
            productId: producto.id,
            startsAt: new Date(Date.now() + 86_400_000),
            endsAt: new Date(Date.now() + 90_000_000),
            duration: 60,
            capacity: 10,
          },
        })
        const vencidaDe = () =>
          mkReservation({
            classSessionId: clase.id,
            productId: producto.id,
            status: 'CANCELLED',
            cancelledBy: 'SYSTEM',
            cancellationReason: 'Reservation deposit payment window expired',
            cancelledAt: new Date(),
            depositStatus: 'EXPIRED',
          })
        const vivaDe = () => mkReservation({ classSessionId: clase.id, productId: producto.id, status: 'CONFIRMED', depositStatus: null })
        return { clase, vencidaDe, vivaDe }
      }

      /** Otra transacción retiene una reserva: la cancelación se queda esperando ahí, ya con la clase escrita y sin confirmar. */
      const retener = (reservationId: string) => {
        let soltar!: () => void
        const suelta = new Promise<void>(res => (soltar = res))
        let tomada!: () => void
        const yaTomada = new Promise<void>(res => (tomada = res))
        const hecho = prisma.$transaction(
          async tx => {
            await tx.$queryRaw`SELECT id FROM "Reservation" WHERE id = ${reservationId} FOR UPDATE`
            tomada()
            await suelta
          },
          { timeout: 30_000 },
        )
        return { yaTomada, soltar: () => (soltar(), hecho) }
      }

      const esperar = (ms: number) => new Promise(res => setTimeout(res, ms))

      it('el aviso llega mientras la cancelación espera ANTES de apartar la vencida: la revive y la cancelación la vuelve a cancelar y devolver', async () => {
        const { clase, vencidaDe, vivaDe } = await preparar('cruce-a')
        const viva = await vivaDe() // creada antes: la cancelación la aparta primero
        const vencida = await vencidaDe()
        const candado = retener(viva.id)
        await candado.yaTomada

        const cancelacion = cancelClassSession(venueId!, clase.id).then(
          () => 'ok',
          (e: Error) => e.message,
        )
        await esperar(400) // ya escribió la clase y espera la reserva retenida
        await processStripeConnectWebhookEvent(avisoDeStripe(vencida.checkoutSessionId!) as never)
        await candado.soltar()
        expect(await cancelacion).toBe('ok')

        const fila = await prisma.reservation.findUniqueOrThrow({ where: { id: vencida.id } })
        expect((await prisma.classSession.findUniqueOrThrow({ where: { id: clase.id } })).status).toBe('CANCELLED')
        expect(fila.status).toBe('CANCELLED')
        expect(fila.depositStatus).toBe('REFUNDED')
        expect(provider.refund).toHaveBeenCalledTimes(1)
      })

      it('el aviso llega cuando la cancelación YA apartó la vencida: espera, lee la clase cancelada y devuelve sin revivirla', async () => {
        const { clase, vencidaDe, vivaDe } = await preparar('cruce-b')
        const vencida = await vencidaDe() // creada antes: la cancelación la aparta primero
        const viva = await vivaDe()
        const candado = retener(viva.id)
        await candado.yaTomada

        const cancelacion = cancelClassSession(venueId!, clase.id).then(
          () => 'ok',
          (e: Error) => e.message,
        )
        await esperar(400) // ya apartó la vencida y espera la viva retenida
        const aviso = processStripeConnectWebhookEvent(avisoDeStripe(vencida.checkoutSessionId!) as never).then(
          () => 'ok',
          (e: Error) => e.message,
        )
        await esperar(300)
        await candado.soltar()
        expect(await cancelacion).toBe('ok')
        expect(await aviso).toBe('ok')

        const fila = await prisma.reservation.findUniqueOrThrow({ where: { id: vencida.id } })
        expect(fila.status).toBe('CANCELLED')
        expect(fila.cancellationReason).toBe('Reservation deposit payment window expired')
        expect(fila.depositStatus).toBe('REFUNDED')
        expect(provider.refund).toHaveBeenCalledTimes(1)
      })
    })

    it('cancelación de una clase con 2 reservas cruzada con la confirmación de una vencida: las dos terminan, sin interbloqueo (Codex 0-r6)', async () => {
      const categoria = await prisma.menuCategory.create({ data: { venueId: venueId!, name: 'Clases 3', slug: `clases-dep3-${RUN}` } })
      const spinning = await prisma.product.create({
        data: {
          venueId: venueId!,
          sku: `DEP3-${RUN}`,
          name: 'Spinning',
          categoryId: categoria.id,
          price: new Prisma.Decimal(200),
          type: 'CLASS',
        },
      })
      const clase = await prisma.classSession.create({
        data: {
          venueId: venueId!,
          productId: spinning.id,
          startsAt: new Date(Date.now() + 86_400_000),
          endsAt: new Date(Date.now() + 90_000_000),
          duration: 60,
          capacity: 10,
        },
      })
      const viva = await mkReservation({ classSessionId: clase.id, productId: spinning.id, status: 'CONFIRMED', depositStatus: null })
      const vencida = await mkReservation({
        classSessionId: clase.id,
        productId: spinning.id,
        status: 'CANCELLED',
        cancelledBy: 'SYSTEM',
        cancellationReason: 'Reservation deposit payment window expired',
        cancelledAt: new Date(),
        depositStatus: 'EXPIRED',
      })
      provider.getPaymentStatus.mockResolvedValue(pagado())

      // La cancelación de la clase, como en el servicio: primero la clase y luego las reservas de la clase (todas, como cuando
      // reevalúa una fila que otra transacción acaba de cambiar).
      let seguir!: () => void
      const pausa = new Promise<void>(res => (seguir = res))
      const cancelacion = prisma
        .$transaction(
          async tx => {
            await tx.$executeRaw`UPDATE "ClassSession" SET status = 'CANCELLED' WHERE id = ${clase.id}`
            await pausa
            await tx.$queryRaw`SELECT id FROM "Reservation" WHERE "classSessionId" = ${clase.id} FOR UPDATE`
            await tx.$executeRaw`UPDATE "Reservation" SET status = 'CANCELLED', "cancelledBy" = 'SYSTEM', "cancellationReason" = 'Sesión cancelada por el negocio' WHERE "classSessionId" = ${clase.id} AND status IN ('PENDING', 'CONFIRMED')`
          },
          { timeout: 20_000 },
        )
        .then(
          () => 'ok',
          (e: Error) => e.message,
        )
      await new Promise(res => setTimeout(res, 300))
      const reconfirmacion = finalizeDepositCheckoutForConsumer(consumerId!, vencida.checkoutSessionId!).then(
        () => 'resuelta',
        (e: Error) => e.message,
      )
      await new Promise(res => setTimeout(res, 500))
      seguir()

      const [c, f] = await Promise.all([cancelacion, reconfirmacion])
      // Lo que se garantiza: ninguna de las dos se aborta por interbloqueo y el cobro queda registrado. Si la reserva vencida queda
      // confirmada o devuelta depende del instante (el caso declarado de arriba), así que no se afirma.
      expect(c).toBe('ok')
      expect(f).not.toMatch(/deadlock/i)
      expect((await prisma.reservation.findUniqueOrThrow({ where: { id: vencida.id } })).depositStatus).not.toBe('EXPIRED')
      expect((await prisma.reservation.findUniqueOrThrow({ where: { id: viva.id } })).status).toBe('CANCELLED')
    })

    it('el aviso duplicado nunca termina en error aunque falle la limpieza de la alerta (Codex 0-r5 #2)', async () => {
      const r = await mkReservation({})
      const aviso = avisoDeStripe(r.checkoutSessionId!)
      await processStripeConnectWebhookEvent(aviso as never)
      const espia = jest.spyOn(prisma.reservation, 'findFirst').mockRejectedValueOnce(new Error('la base no contestó'))
      try {
        await expect(processStripeConnectWebhookEvent(aviso as never)).resolves.toBeUndefined()
      } finally {
        espia.mockRestore()
      }
    })

    it('si el proceso cayó entre devolver y resolver la alerta, el aviso tardío del mismo cobro la resuelve', async () => {
      const r = await mkReservation({ status: 'CANCELLED', cancelledBy: 'CUSTOMER', cancelledAt: new Date() })
      provider.getPaymentStatus.mockResolvedValue(pagado())
      await expect(finalizeDepositCheckoutForConsumer(consumerId!, r.checkoutSessionId!)).rejects.toThrow(/cancelada/)
      // Simula la caída: devuelto, pero la alerta quedó abierta.
      await prisma.moneyAnomaly.updateMany({
        where: { reservationId: r.id },
        data: { resolvedAt: null, resolvedBy: null, resolution: null },
      })
      await processStripeConnectWebhookEvent(avisoDeStripe(r.checkoutSessionId!) as never)
      expect((await anomalias(r.id)).map(a => a.resolvedAt !== null)).toEqual([true])
    })

    // hz:0f02ba7c:D5: con página de pago decide Stripe, no el reloj.
    it('regresión de la conciliación: vencer el depósito de una reserva que una persona ya canceló no cambia quién la canceló', async () => {
      const { reservationDepositReconciliationJob } = await import('@/jobs/reservation-deposit-reconciliation.job')
      const cancelada = {
        status: 'CANCELLED',
        cancelledBy: 'staff-1',
        cancelledAt: new Date(),
        depositExpiresAt: new Date(Date.now() - 60_000),
      } as const
      const r = await mkReservation(cancelada)
      const sinPagina = await mkReservation({ ...cancelada, checkoutSessionId: null })
      const leer = (id: string) => prisma.reservation.findUniqueOrThrow({ where: { id } })

      provider.getPaymentStatus.mockResolvedValue({ status: 'PENDING' })
      await reservationDepositReconciliationJob.reconcileNow()
      expect(await leer(sinPagina.id)).toMatchObject({ depositStatus: 'EXPIRED', cancelledBy: 'staff-1' })
      expect((await leer(r.id)).depositStatus).toBe('PENDING')

      provider.getPaymentStatus.mockImplementation(async (_: unknown, sesion: string) => ({
        status: sesion === r.checkoutSessionId ? 'EXPIRED' : 'PENDING',
      }))
      await reservationDepositReconciliationJob.reconcileNow()
      expect(await leer(r.id)).toMatchObject({ status: 'CANCELLED', depositStatus: 'EXPIRED', cancelledBy: 'staff-1' })

      // …y por eso, si después llega el pago, NO se re-confirma.
      provider.getPaymentStatus.mockResolvedValue(pagado())
      await expect(finalizeDepositCheckoutForConsumer(consumerId!, r.checkoutSessionId!)).rejects.toThrow(/cancelada/)
      expect((await leer(r.id)).status).toBe('CANCELLED')
    })

    it('y si la devolución no se completa, queda la alerta (y la app no duplica la alerta)', async () => {
      const r = await mkReservation({ status: 'CANCELLED', cancelledBy: 'staff-1', cancelledAt: new Date() })
      provider.refund.mockRejectedValue(new Error('stripe caído'))
      await processStripeConnectWebhookEvent(avisoDeStripe(r.checkoutSessionId!) as never)
      provider.getPaymentStatus.mockResolvedValue(pagado())
      await expect(finalizeDepositCheckoutForConsumer(consumerId!, r.checkoutSessionId!)).rejects.toThrow(/cancelada/)
      const fila = await prisma.reservation.findUniqueOrThrow({ where: { id: r.id } })
      expect(fila.depositStatus).toBe('PAID')
      expect((await anomalias(r.id)).map(a => a.category)).toEqual(['DEPOSIT_PAID_ON_CANCELLED_RESERVATION'])
    })

    // Codex r8 A#3: recepción canceló con el depósito por pagar, la conciliación lo venció y después llegó el aviso de un pago real.
    // Antes sólo dejaba una anomalía: el dinero quedaba cobrado y sin dueño.
    it('🔴 aviso tardío sobre un depósito VENCIDO de una reserva que una persona canceló: registra el cobro y lo devuelve', async () => {
      const r = await mkReservation({ status: 'CANCELLED', cancelledBy: 'staff-1', cancelledAt: new Date(), depositStatus: 'EXPIRED' })

      await processStripeConnectWebhookEvent(avisoDeStripe(r.checkoutSessionId!) as never)

      const fila = await prisma.reservation.findUniqueOrThrow({ where: { id: r.id } })
      expect(fila.status).toBe('CANCELLED')
      expect(fila.depositStatus).toBe('REFUNDED')
      expect(fila.depositProcessorRef).toBe('pi_simulado')
      expect(provider.refund).toHaveBeenCalledTimes(1)
      expect((await anomalias(r.id)).map(a => [a.category, a.resolvedAt !== null])).toEqual([
        ['DEPOSIT_PAID_ON_CANCELLED_RESERVATION', true],
      ])
    })

    it('🔴 aviso tardío sobre un depósito vencido por el plazo (sin otra cancelación): se acepta igual que en la app (PAID y CONFIRMED)', async () => {
      const r = await mkReservation({
        status: 'CANCELLED',
        cancelledBy: 'SYSTEM',
        cancellationReason: 'Reservation deposit payment window expired',
        cancelledAt: new Date(),
        depositStatus: 'EXPIRED',
      })

      await processStripeConnectWebhookEvent(avisoDeStripe(r.checkoutSessionId!) as never)

      const fila = await prisma.reservation.findUniqueOrThrow({ where: { id: r.id } })
      expect(fila.status).toBe('CONFIRMED')
      expect(fila.depositStatus).toBe('PAID')
      expect(provider.refund).not.toHaveBeenCalled()
      expect(await anomalias(r.id)).toHaveLength(0)
    })

    it('regresión: reserva viva ⇒ PAID y CONFIRMED, sin alerta ni devolución', async () => {
      const r = await mkReservation({})
      await processStripeConnectWebhookEvent(avisoDeStripe(r.checkoutSessionId!) as never)
      const fila = await prisma.reservation.findUniqueOrThrow({ where: { id: r.id } })
      expect(fila.status).toBe('CONFIRMED')
      expect(fila.depositStatus).toBe('PAID')
      expect(await anomalias(r.id)).toHaveLength(0)
      expect(provider.refund).not.toHaveBeenCalled()
    })

    it('el aviso de un enlace ANTERIOR (la reserva ya apunta a otro) no se registra sobre el enlace nuevo', async () => {
      const r = await mkReservation({})
      await processStripeConnectWebhookEvent(avisoDeStripe('cs_anterior_que_ya_no_es') as never)
      const fila = await prisma.reservation.findUniqueOrThrow({ where: { id: r.id } })
      expect(fila.depositStatus).toBe('PENDING')
      expect(fila.status).toBe('PENDING')
    })
  })

  // Codex r8 A#1: el barrido de devoluciones es UNA consulta para todos los negocios; una devolución que Stripe deja pendiente
  // semanas junta intentos, y con 35 el intervalo se salía del rango de Postgres y la consulta entera tronaba.
  describe('barrido de devoluciones', () => {
    it('🔴 una devolución con 40 intentos no tumba el barrido: se consulta y sigue «en proceso»', async () => {
      const { reintentarDevolucionesPedidas } = await import('@/services/payments/devolucionDelDeposito')
      const r = await mkReservation({
        status: 'CANCELLED',
        cancelledBy: 'staff-1',
        cancelledAt: new Date(),
        depositStatus: 'PAID',
        depositProcessorRef: 'pi_viejo',
        refundStatus: 'PENDING',
        refundProcessorRef: 're_pendiente',
        refundRetryCount: 40,
        refundRequestedAt: new Date(Date.now() - 7 * 3_600_000),
      })
      provider.getRefund
        .mockReset()
        .mockResolvedValue({ refundId: 're_pendiente', status: 'PENDING', amountCents: 10000, failureReason: null })
      // La consulta es de toda la base: sólo esta reserva se deja leer, para no tocar las de otras pruebas que corren a la vez.
      const real = prisma.reservation.findFirst.bind(prisma.reservation)
      const espia = jest
        .spyOn(prisma.reservation, 'findFirst')
        .mockImplementation(((a: { where?: { id?: string } }) =>
          a?.where?.id === r.id ? real(a as never) : Promise.resolve(null)) as never)
      try {
        await expect(reintentarDevolucionesPedidas()).resolves.toBeGreaterThanOrEqual(1)
      } finally {
        espia.mockRestore()
      }

      const fila = await prisma.reservation.findUniqueOrThrow({ where: { id: r.id } })
      expect(fila.refundRetryCount).toBe(41)
      expect(fila.refundStatus).toBe('PENDING')
      expect(provider.getRefund).toHaveBeenCalledWith(expect.anything(), 're_pendiente')
    })
  })

  describe('enlace nuevo', () => {
    it('🔴 si el depósito se cobró mientras se preparaba el enlace, no se reescribe «pendiente» y se vence el enlace nuevo', async () => {
      const r = await mkReservation({})
      provider.createCheckoutSession.mockImplementation(async () => {
        // En medio, el aviso del enlace ANTERIOR marca el depósito pagado.
        await prisma.reservation.update({ where: { id: r.id }, data: { depositStatus: 'PAID', depositPaidAt: new Date() } })
        return { id: 'cs_nuevo', url: 'https://pago.simulado/cs_nuevo', expiresAt: new Date(Date.now() + 1_800_000) }
      })

      await expect(createDepositCheckoutForConsumer(consumerId!, venueSlug, r.cancelSecret)).rejects.toThrow(/cambió/)

      const fila = await prisma.reservation.findUniqueOrThrow({ where: { id: r.id } })
      expect(fila.depositStatus).toBe('PAID')
      expect(fila.checkoutSessionId).toBe(r.checkoutSessionId)
      expect(provider.expireAuthorizationCheckout).toHaveBeenCalledWith(expect.anything(), 'cs_nuevo')
    })

    it('dos toques a la vez reciben de Stripe la MISMA sesión: el segundo no vence el enlace vigente', async () => {
      const r = await mkReservation({})
      const sesion = { id: `cs_gemela_${RUN}`, url: 'https://pago.simulado/gemela', expiresAt: new Date(Date.now() + 1_800_000) }
      provider.createCheckoutSession.mockImplementation(async () => {
        // El otro toque ya instaló esta misma sesión.
        await prisma.reservation.update({ where: { id: r.id }, data: { checkoutSessionId: sesion.id } })
        return sesion
      })
      const res = await createDepositCheckoutForConsumer(consumerId!, venueSlug, r.cancelSecret)
      expect(res.checkoutUrl).toBe(sesion.url)
      expect(provider.expireAuthorizationCheckout).not.toHaveBeenCalled()
    })

    it('regresión: depósito vencido ⇒ enlace nuevo y vuelve a pendiente', async () => {
      const r = await mkReservation({ depositStatus: 'EXPIRED' })
      provider.createCheckoutSession.mockResolvedValue({
        id: `cs_otro_${RUN}`,
        url: 'https://pago.simulado/cs_otro',
        expiresAt: new Date(Date.now() + 1_800_000),
      })
      const res = await createDepositCheckoutForConsumer(consumerId!, venueSlug, r.cancelSecret)
      expect(res.checkoutUrl).toBe('https://pago.simulado/cs_otro')
      const fila = await prisma.reservation.findUniqueOrThrow({ where: { id: r.id } })
      expect(fila.depositStatus).toBe('PENDING')
      expect(fila.checkoutSessionId).toBe(`cs_otro_${RUN}`)
    })

    it('regresión: reserva hecha cuando el negocio no tenía pagos en línea (sin estado de depósito) ⇒ ahora sí puede pagarlo', async () => {
      const r = await mkReservation({ status: 'CONFIRMED', depositStatus: null, checkoutSessionId: null })
      provider.createCheckoutSession.mockResolvedValue({
        id: `cs_primero_${RUN}`,
        url: 'https://pago.simulado/cs_primero',
        expiresAt: new Date(Date.now() + 1_800_000),
      })
      await createDepositCheckoutForConsumer(consumerId!, venueSlug, r.cancelSecret)
      const fila = await prisma.reservation.findUniqueOrThrow({ where: { id: r.id } })
      expect(fila.depositStatus).toBe('PENDING')
      expect(fila.checkoutSessionId).toBe(`cs_primero_${RUN}`)
    })
  })
})
