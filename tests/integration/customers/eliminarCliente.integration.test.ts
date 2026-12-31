/**
 * «Eliminar cliente» de verdad (hz:575c6f3a:D1, 18-dic-2026), contra Postgres real.
 *
 * Antes sólo ponía `active=false`: la ficha seguía en la lista, la búsqueda y los números, y su teléfono quedaba atorado (la
 * clienta no podía volver a entrar ni darse de alta). Ahora la baja suelta su identidad, frena si trae algo suyo pendiente (como
 * Toast, Lightspeed y Fudo) y deja la bitácora en la misma transacción.
 */
import '../../__helpers__/integration-setup'
import { randomUUID } from 'crypto'
import { Prisma, type WorkOrderStatus } from '@prisma/client'
import prisma from '@/utils/prismaClient'

import { eliminarCliente, revisarEliminacion } from '@/services/customers/eliminarCliente'
import { createCustomer, getCustomers, getCustomerStats } from '@/services/dashboard/customer.dashboard.service'
import { ConflictError, NotFoundError } from '@/errors/AppError'
import { grantMarketingConsent, revokeMarketingConsent } from '@/services/customer/consent.service'
import {
  abrirCasosDeClientesEliminadosConDineroEn,
  CATEGORIA_CLIENTE_ELIMINADO_CON_DINERO,
  llaveDeClienteEliminadoConDinero,
} from '@/services/moneyCases/clientesEliminadosConDinero'

const sello = `${Date.now()}${Math.random().toString(36).slice(2, 6)}`
let orgId: string | undefined
let venueId: string | undefined
let n = 0

async function ficha(extra: Prisma.CustomerUncheckedCreateInput | object = {}) {
  n++
  return prisma.customer.create({
    data: {
      venueId: venueId!,
      firstName: `Borrar ${n}`,
      phone: `55${sello.slice(-6)}${String(n).padStart(2, '0')}`,
      email: `borrar-${sello}-${n}@example.invalid`,
      consumerId: null,
      password: 'hash',
      provider: 'GOOGLE',
      providerId: `g-${sello}-${n}`,
      referralCode: `REF${sello}${n}`,
      marketingConsent: true,
      loyaltyPoints: 7,
      ...extra,
    },
  })
}

beforeAll(async () => {
  orgId = (
    await prisma.organization.create({
      data: { name: `ITEST Eliminar ${sello}`, email: `itest-eliminar-${sello}@test.com`, phone: '5550000000' },
    })
  ).id
  venueId = (
    await prisma.venue.create({
      data: { name: `itest-eliminar-${sello}`, slug: `itest-eliminar-${sello}`, organizationId: orgId, timezone: 'America/Mexico_City' },
    })
  ).id
})

afterAll(async () => {
  // 🔴 Sin fixture no se limpia NADA: un filtro con venueId undefined borraría tablas enteras.
  if (!venueId || !orgId) return
  await prisma.moneyAnomaly.deleteMany({ where: { venueId } })
  await prisma.reservation.deleteMany({ where: { venueId } })
  await prisma.creditPackPurchase.deleteMany({ where: { venueId } })
  await prisma.creditPack.deleteMany({ where: { venueId } })
  await prisma.product.deleteMany({ where: { venueId } })
  await prisma.menuCategory.deleteMany({ where: { venueId } })
  await prisma.orderCustomer.deleteMany({ where: { order: { venueId } } })
  await prisma.order.deleteMany({ where: { venueId } })
  await prisma.giftCard.deleteMany({ where: { venueId } })
  await prisma.consentEvent.deleteMany({ where: { venueId } })
  await prisma.workOrder.deleteMany({ where: { venueId } })
  await prisma.customer.deleteMany({ where: { venueId } })
  await prisma.activityLog.deleteMany({ where: { venueId } })
  await prisma.venue.deleteMany({ where: { id: venueId } })
  await prisma.organization.deleteMany({ where: { id: orgId } })
  await prisma.$disconnect()
})

describe('eliminar un cliente (Postgres real)', () => {
  it('suelta su identidad, cierra sus sesiones, desliga lo del portador y deja la bitácora con quién lo hizo', async () => {
    const c = await ficha()
    await prisma.customerExternalIdentity.create({
      data: { venueId: venueId!, customerId: c.id, provider: 'WELLHUB', externalUserId: `wh-${sello}` },
    })
    const tarjeta = await prisma.giftCard.create({
      data: {
        venueId: venueId!,
        organizationId: orgId!,
        customerId: c.id,
        codeHash: `h-${randomUUID()}`,
        codeEnc: 'enc',
        codeLast4: '1234',
        pageToken: `t-${randomUUID()}`,
        initialAmount: new Prisma.Decimal(300),
        balance: new Prisma.Decimal(300),
        status: 'ACTIVE',
        termsVersion: 'v1',
        deliveryChannel: 'PRINTED',
      },
    })

    const r = await eliminarCliente(venueId!, c.id, null)
    expect(r).toMatchObject({ success: true, yaEstaba: false })

    const despues = await prisma.customer.findUniqueOrThrow({ where: { id: c.id }, omit: { password: false } })
    expect(despues).toMatchObject({
      active: false,
      phone: null,
      email: null,
      consumerId: null,
      password: null,
      provider: 'EMAIL',
      providerId: null,
      referralCode: null,
      marketingConsent: false,
      accountActivatedAt: null,
      versionDeSesion: c.versionDeSesion + 1,
    })
    expect(await prisma.customerExternalIdentity.count({ where: { customerId: c.id } })).toBe(0)
    // La tarjeta de regalo es del portador: se desliga y conserva su saldo.
    expect(await prisma.giftCard.findUniqueOrThrow({ where: { id: tarjeta.id } })).toMatchObject({ customerId: null, status: 'ACTIVE' })
    const bitacora = await prisma.activityLog.findMany({ where: { venueId, entityId: c.id, action: 'CUSTOMER_DELETED' } })
    expect(bitacora).toHaveLength(1)
    expect(bitacora[0].data).toMatchObject({ puntos: 7, telefono: c.phone })
  })

  it('repetir no hace nada más: contesta «ya estaba» y no duplica la bitácora', async () => {
    const c = await ficha()
    await eliminarCliente(venueId!, c.id, null)
    expect(await eliminarCliente(venueId!, c.id, null)).toMatchObject({ success: true, yaEstaba: true })
    expect(await prisma.activityLog.count({ where: { venueId, entityId: c.id, action: 'CUSTOMER_DELETED' } })).toBe(1)
  })

  it('dos toques a la vez: una sola baja', async () => {
    const c = await ficha()
    const r = await Promise.all([eliminarCliente(venueId!, c.id, null), eliminarCliente(venueId!, c.id, null)])
    expect(r.map(x => x.yaEstaba).sort()).toEqual([false, true])
    expect(await prisma.activityLog.count({ where: { venueId, entityId: c.id, action: 'CUSTOMER_DELETED' } })).toBe(1)
  })

  it('otro negocio no la encuentra', async () => {
    const c = await ficha()
    await expect(eliminarCliente('c' + 'x'.repeat(24), c.id, null)).rejects.toThrow(NotFoundError)
  })

  describe('frena si trae algo suyo pendiente (y la ficha sigue igual)', () => {
    async function frena(customerId: string, tipo: string) {
      const e = await eliminarCliente(venueId!, customerId, null).catch(x => x)
      expect(e).toBeInstanceOf(ConflictError)
      expect(e.code).toBe('CUSTOMER_HAS_PENDING')
      expect((e.details as { frenos: Array<{ tipo: string }> }).frenos.map(f => f.tipo)).toContain(tipo)
      expect(await prisma.customer.findUniqueOrThrow({ where: { id: customerId }, select: { active: true } })).toEqual({ active: true })
    }

    it('una reserva o cita por venir', async () => {
      const c = await ficha()
      const inicio = new Date(Date.now() + 86_400_000)
      const fin = new Date(inicio.getTime() + 3_600_000)
      await prisma.reservation.create({
        data: {
          venueId: venueId!,
          customerId: c.id,
          confirmationCode: `R${randomUUID().slice(0, 8)}`,
          startsAt: inicio,
          endsAt: fin,
          duration: 60,
          blockedEndsAt: fin,
          status: 'CONFIRMED',
        },
      })
      await frena(c.id, 'RESERVA')
    })

    it('una cita ya llegada que se alargó más de su hora (Codex código r2 #5)', async () => {
      const c = await ficha()
      const fin = new Date(Date.now() - 20 * 60_000)
      await prisma.reservation.create({
        data: {
          venueId: venueId!,
          customerId: c.id,
          confirmationCode: `R${randomUUID().slice(0, 8)}`,
          startsAt: new Date(fin.getTime() - 3_600_000),
          endsAt: fin,
          duration: 60,
          blockedEndsAt: fin,
          status: 'CHECKED_IN',
        },
      })
      await frena(c.id, 'RESERVA')
    })

    it('una reserva ya pasada o cancelada no frena', async () => {
      const c = await ficha()
      const fin = new Date(Date.now() - 86_400_000)
      await prisma.reservation.create({
        data: {
          venueId: venueId!,
          customerId: c.id,
          confirmationCode: `R${randomUUID().slice(0, 8)}`,
          startsAt: new Date(fin.getTime() - 3_600_000),
          endsAt: fin,
          duration: 60,
          blockedEndsAt: fin,
          status: 'COMPLETED',
        },
      })
      expect((await revisarEliminacion(prisma, venueId!, c.id)).frenos).toEqual([])
    })

    // hz:0e9fdf20:D5: su cita ya pasó, así que «Cancélala o termínala antes» no le decía a nadie qué hacer.
    it('un pago reclamado a su banco frena con su propio texto; cuando el banco se lo regresa, ya no', async () => {
      const c = await ficha()
      const fin = new Date(Date.now() - 86_400_000)
      const cita = await prisma.reservation.create({
        data: {
          venueId: venueId!,
          customerId: c.id,
          confirmationCode: `R${randomUUID().slice(0, 8)}`,
          startsAt: new Date(fin.getTime() - 3_600_000),
          endsAt: fin,
          duration: 60,
          blockedEndsAt: fin,
          status: 'COMPLETED',
          depositAmount: new Prisma.Decimal(300),
          depositStatus: 'DISPUTED',
        },
      })
      const frenos = async () => (await revisarEliminacion(prisma, venueId!, c.id)).frenos
      const reclamo = { tipo: 'RESERVA', texto: 'Reclamó un pago a su banco y todavía no se resuelve. Espera a que el banco conteste.' }
      await frena(c.id, 'RESERVA')
      expect(await frenos()).toEqual([reclamo])

      const cambiar = (data: Prisma.ReservationUpdateInput) => prisma.reservation.update({ where: { id: cita.id }, data })
      const manana = new Date(Date.now() + 86_400_000)
      await cambiar({ status: 'CONFIRMED', startsAt: manana, endsAt: new Date(manana.getTime() + 3_600_000) })
      expect(await frenos()).toEqual([
        { tipo: 'RESERVA', texto: 'Tiene 1 reserva o cita por venir. Cancélala o termínala antes.' },
        reclamo,
      ])

      await cambiar({ status: 'CANCELLED', depositStatus: 'REFUNDED', depositRefundedAt: new Date() })
      expect(await frenos()).toEqual([])
    })

    it('una cuenta por cobrar ligada por la cuenta misma (sin OrderCustomer)', async () => {
      const c = await ficha()
      await prisma.order.create({
        data: {
          venueId: venueId!,
          customerId: c.id,
          orderNumber: `ITEST-ELIM-${sello}-${n}`,
          subtotal: 500,
          taxAmount: 0,
          total: 500,
          remainingBalance: 500,
          paymentStatus: 'PENDING',
          status: 'COMPLETED',
          payLater: true,
        },
      })
      await frena(c.id, 'CUENTA')
    })

    it('un paquete con clases vigentes', async () => {
      const c = await ficha()
      const cat = await prisma.menuCategory.create({ data: { venueId: venueId!, name: 'Clases', slug: `clases-${sello}-${n}` } })
      const prod = await prisma.product.create({
        data: { venueId: venueId!, sku: `ELIM-${sello}-${n}`, name: 'Yoga', categoryId: cat.id, price: new Prisma.Decimal(200) },
      })
      const pack = await prisma.creditPack.create({ data: { venueId: venueId!, name: 'Paquete 5', price: new Prisma.Decimal(500) } })
      const compra = await prisma.creditPackPurchase.create({
        data: { venueId: venueId!, customerId: c.id, creditPackId: pack.id, amountPaid: new Prisma.Decimal(500) },
      })
      await prisma.creditItemBalance.create({
        data: { creditPackPurchaseId: compra.id, productId: prod.id, originalQuantity: 5, remainingQuantity: 3 },
      })
      await frena(c.id, 'PAQUETE')
    })

    it('un encargo sin terminar frena y dice cuántos; entregado o cancelado ya no', async () => {
      const c = await ficha()
      const encargo = (number: number, status: WorkOrderStatus) =>
        prisma.workOrder.create({
          data: {
            venueId: venueId!,
            number,
            customerId: c.id,
            customerName: c.firstName!,
            status,
            publicToken: randomUUID(),
            altaKey: randomUUID(),
            ivaTratamiento: 'IVA_16',
          },
        })
      const frenos = async () => (await revisarEliminacion(prisma, venueId!, c.id)).frenos

      await encargo(1, 'DELIVERED')
      await encargo(2, 'CANCELLED')
      expect(await frenos()).toEqual([])

      await encargo(3, 'QUOTED')
      await frena(c.id, 'ENCARGO')
      expect(await frenos()).toEqual([{ tipo: 'ENCARGO', texto: 'Tiene 1 encargo sin terminar.' }])

      await encargo(4, 'ACCEPTED')
      expect(await frenos()).toEqual([{ tipo: 'ENCARGO', texto: 'Tiene 2 encargos sin terminar.' }])

      await prisma.workOrder.updateMany({ where: { venueId, customerId: c.id }, data: { status: 'CANCELLED' } })
      expect(await eliminarCliente(venueId!, c.id, null)).toMatchObject({ success: true, yaEstaba: false })
    })
  })

  it('lo que pierde (puntos) se dice antes de confirmar', async () => {
    const c = await ficha({ loyaltyPoints: 12 })
    expect(await revisarEliminacion(prisma, venueId!, c.id)).toMatchObject({ puntos: 12, sellos: 0, premios: 0, frenos: [] })
  })

  it('ya no sale en la lista, la búsqueda ni los números, y su teléfono sirve para un alta nueva', async () => {
    const c = await ficha()
    const antes = await getCustomerStats(venueId!)
    await eliminarCliente(venueId!, c.id, null)

    const lista = await getCustomers(venueId!, 1, 100)
    expect(lista.data.map((x: { id: string }) => x.id)).not.toContain(c.id)
    const busqueda = await getCustomers(venueId!, 1, 100, c.firstName!)
    expect(busqueda.data.map((x: { id: string }) => x.id)).not.toContain(c.id)
    expect((await getCustomerStats(venueId!)).totalCustomers).toBe(antes.totalCustomers - 1)

    const nueva = await createCustomer(venueId!, { firstName: 'Vuelve', phone: c.phone!, email: c.email! })
    expect(nueva.id).not.toBe(c.id)
    expect(nueva).toMatchObject({ loyaltyPoints: 0 })
  })

  it('🔴 una cuenta fiada que llega DESPUÉS de eliminarla (venta sin red) abre UN caso de dinero, y no se repite', async () => {
    const c = await ficha()
    await eliminarCliente(venueId!, c.id, null)
    await prisma.order.create({
      data: {
        venueId: venueId!,
        customerId: c.id,
        orderNumber: `ITEST-ELIM-TARDE-${sello}`,
        subtotal: 300,
        taxAmount: 0,
        total: 300,
        remainingBalance: 300,
        paymentStatus: 'PENDING',
        status: 'COMPLETED',
        payLater: true,
      },
    })
    const llave = llaveDeClienteEliminadoConDinero(c.id)
    const casos = () =>
      prisma.moneyAnomaly.findMany({
        where: { stripeEventId: { startsWith: `${llave}:` }, category: CATEGORIA_CLIENTE_ELIMINADO_CON_DINERO },
        orderBy: { detectedAt: 'asc' },
      })

    await prisma.$transaction(tx => abrirCasosDeClientesEliminadosConDineroEn(tx))
    const [caso] = await casos()
    expect(caso).toMatchObject({ venueId })
    expect(caso.observedState).toMatchObject({ customerId: c.id, cuentasPorCobrar: 1, deuda: '300' })

    await prisma.$transaction(tx => abrirCasosDeClientesEliminadosConDineroEn(tx))
    expect(await casos()).toHaveLength(1)

    // Codex código r2 #2: se cierra el caso y DESPUÉS llega otra cuenta fiada → caso nuevo con los números de hoy.
    await prisma.moneyAnomaly.update({ where: { id: caso.id }, data: { resolvedAt: new Date(), resolutionKind: 'EXPLICADO' } })
    await prisma.order.create({
      data: {
        venueId: venueId!,
        customerId: c.id,
        orderNumber: `ITEST-ELIM-TARDE2-${sello}`,
        subtotal: 50,
        taxAmount: 0,
        total: 50,
        remainingBalance: 50,
        paymentStatus: 'PENDING',
        status: 'COMPLETED',
        payLater: true,
      },
    })
    await prisma.$transaction(tx => abrirCasosDeClientesEliminadosConDineroEn(tx))
    const [, nuevo] = await casos()
    expect(nuevo?.observedState).toMatchObject({ cuentasPorCobrar: 2, deuda: '350' })
    await prisma.$transaction(tx => abrirCasosDeClientesEliminadosConDineroEn(tx))
    expect(await casos()).toHaveLength(2)

    // Codex código r3 #3: se cobra la de $50 y llega OTRA de $50 → mismos totales, otra deuda → otro caso.
    await prisma.moneyAnomaly.update({ where: { id: nuevo!.id }, data: { resolvedAt: new Date(), resolutionKind: 'EXPLICADO' } })
    await prisma.order.updateMany({
      where: { orderNumber: `ITEST-ELIM-TARDE2-${sello}` },
      data: { paymentStatus: 'PAID', remainingBalance: 0 },
    })
    await prisma.order.create({
      data: {
        venueId: venueId!,
        customerId: c.id,
        orderNumber: `ITEST-ELIM-TARDE3-${sello}`,
        subtotal: 50,
        taxAmount: 0,
        total: 50,
        remainingBalance: 50,
        paymentStatus: 'PENDING',
        status: 'COMPLETED',
        payLater: true,
      },
    })
    await prisma.$transaction(tx => abrirCasosDeClientesEliminadosConDineroEn(tx))
    const todos = await casos()
    expect(todos).toHaveLength(3)
    expect(todos[2].observedState).toMatchObject({ cuentasPorCobrar: 2, deuda: '350' })
  })

  it('🔴 también encuentra la cuenta ligada sólo por OrderCustomer (Codex código r1 #2)', async () => {
    const c = await ficha()
    await eliminarCliente(venueId!, c.id, null)
    const orden = await prisma.order.create({
      data: {
        venueId: venueId!,
        orderNumber: `ITEST-ELIM-OC-${sello}`,
        subtotal: 120,
        taxAmount: 0,
        total: 120,
        remainingBalance: 120,
        paymentStatus: 'PENDING',
        status: 'COMPLETED',
        payLater: true,
      },
    })
    await prisma.orderCustomer.create({ data: { orderId: orden.id, customerId: c.id, isPrimary: true } })

    await prisma.$transaction(tx => abrirCasosDeClientesEliminadosConDineroEn(tx))
    const [caso] = await prisma.moneyAnomaly.findMany({
      where: {
        stripeEventId: { startsWith: `${llaveDeClienteEliminadoConDinero(c.id)}:` },
        category: CATEGORIA_CLIENTE_ELIMINADO_CON_DINERO,
      },
    })
    expect(caso?.observedState).toMatchObject({ customerId: c.id, cuentasPorCobrar: 1, deuda: '120' })
  })

  it('si aceptó correos, la baja los revoca con su evento; revocar otra vez sigue funcionando y dárselo ya no', async () => {
    const c = await ficha({ marketingConsent: true })
    await eliminarCliente(venueId!, c.id, null)

    const eventos = await prisma.consentEvent.findMany({ where: { customerId: c.id }, orderBy: { seq: 'asc' } })
    expect(eventos.map(e => e.action)).toEqual(['REVOKED'])
    expect((await prisma.customer.findUnique({ where: { id: c.id } }))?.marketingConsent).toBe(false)

    // La liga «Dejar de recibir estos correos» de un correo viejo: contesta bien, no un error.
    await expect(revokeMarketingConsent({ venueId: venueId!, customerId: c.id, channel: 'ONE_CLICK_UNSUBSCRIBE' })).resolves.toBeUndefined()
    await expect(grantMarketingConsent({ venueId: venueId!, customerId: c.id, channel: 'FORM_STAFF' })).rejects.toBeInstanceOf(
      NotFoundError,
    )
  })

  it('🔴 clases devueltas a un paquete de una ficha eliminada: caso, y otro si llegan más después de cerrarlo (Codex código r4 #1)', async () => {
    const c = await ficha()
    const cat = await prisma.menuCategory.create({ data: { venueId: venueId!, name: 'Clases', slug: `clases-tarde-${sello}` } })
    const prod = await prisma.product.create({
      data: { venueId: venueId!, sku: `ELIM-TARDE-${sello}`, name: 'Yoga', categoryId: cat.id, price: new Prisma.Decimal(200) },
    })
    const pack = await prisma.creditPack.create({ data: { venueId: venueId!, name: 'Paquete 5', price: new Prisma.Decimal(500) } })
    const compra = await prisma.creditPackPurchase.create({
      data: { venueId: venueId!, customerId: c.id, creditPackId: pack.id, amountPaid: new Prisma.Decimal(500) },
    })
    const saldo = await prisma.creditItemBalance.create({
      data: { creditPackPurchaseId: compra.id, productId: prod.id, originalQuantity: 5, remainingQuantity: 0 },
    })
    await eliminarCliente(venueId!, c.id, null)
    const casos = () =>
      prisma.moneyAnomaly.findMany({
        where: { stripeEventId: { startsWith: `${llaveDeClienteEliminadoConDinero(c.id)}:` } },
        orderBy: { detectedAt: 'asc' },
      })

    await prisma.creditItemBalance.update({ where: { id: saldo.id }, data: { remainingQuantity: 1 } })
    await prisma.$transaction(tx => abrirCasosDeClientesEliminadosConDineroEn(tx))
    const [primero] = await casos()
    expect(primero.observedState).toMatchObject({ paquetesConClases: 1 })

    await prisma.moneyAnomaly.update({ where: { id: primero.id }, data: { resolvedAt: new Date(), resolutionKind: 'EXPLICADO' } })
    await prisma.creditItemBalance.update({ where: { id: saldo.id }, data: { remainingQuantity: 2 } })
    await prisma.$transaction(tx => abrirCasosDeClientesEliminadosConDineroEn(tx))
    expect(await casos()).toHaveLength(2)
  })

  it('una ficha eliminada SIN dinero no abre caso', async () => {
    const c = await ficha()
    await eliminarCliente(venueId!, c.id, null)
    await prisma.$transaction(tx => abrirCasosDeClientesEliminadosConDineroEn(tx))
    expect(await prisma.moneyAnomaly.count({ where: { stripeEventId: { startsWith: llaveDeClienteEliminadoConDinero(c.id) } } })).toBe(0)
  })
})
