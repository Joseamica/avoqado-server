/**
 * Integration (REAL DB) — hz:fefa11b6:D20, bloque 0a: registrar la llegada de una reserva YA pagada con créditos de paquete
 * (normal o Ilimitado) no abre una cuenta a precio de lista que se pueda cobrar otra vez.
 *
 * Antes: la cuenta nacía PENDIENTE al precio del catálogo, salía en «Sin cobrar» y la caja podía cobrar la clase dos veces.
 * Ahora: los lugares pagados con crédito van en $0 («Pagada con paquete»); la cuenta sigue abierta (se le pueden agregar extras).
 */
process.env.NODE_ENV = process.env.NODE_ENV || 'test'

import '../../__helpers__/integration-setup'
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { checkInReservationAndOpenOrder, type CheckInActor } from '@/services/reservation/checkIn.service'
import { sqlLateralDeLaCuenta } from '@/services/dashboard/salesSummaryPoblacion'
import { addItemsToOrder, voidItems } from '@/services/tpv/order.tpv.service'
import { getOrder, listOrders } from '@/services/mobile/order.mobile.service'
import { getEndOfDaySummary } from '@/services/mobile/end-of-day.mobile.service'
import { getReservationById } from '@/services/dashboard/reservation.dashboard.service'
import * as cuentasUnidas from '@/services/mobile/unirCuentas.mobile.service'
import * as cuentaDeLaCita from '@/services/reservation/createOrderFromReservation'
import { revisarEliminacion } from '@/services/customers/eliminarCliente'
import { ES_CITA_YA_PAGADA, SQL_NO_ES_CITA_YA_PAGADA } from '@/services/reservation/loYaPagadoDeLaReserva'

const RUN = Date.now()

describe('D20 0a — check-in de una reserva ya pagada (integration, real DB)', () => {
  let orgId: string | undefined
  let venueId: string | undefined
  let staffId: string | undefined
  let actor: CheckInActor
  let yogaId: string
  let customerId: string
  let packId: string

  const mkReservation = async (extra: Partial<Prisma.ReservationUncheckedCreateInput> = {}) =>
    prisma.reservation.create({
      data: {
        venueId: venueId!,
        confirmationCode: `ITEST-PAG-${RUN}-${Math.random().toString(36).slice(2, 7).toUpperCase()}`,
        startsAt: new Date(Date.now() + 3600_000),
        endsAt: new Date(Date.now() + 7200_000),
        blockedEndsAt: new Date(Date.now() + 7200_000),
        duration: 60,
        status: 'CONFIRMED',
        productId: yogaId,
        customerId,
        guestName: 'Ana',
        statusLog: [{ status: 'CONFIRMED', at: new Date().toISOString(), by: null }],
        ...extra,
      },
    })

  /** Una compra de paquete con un saldo de yoga (normal o Ilimitado) y su canje para la reserva. */
  const pagarConPaquete = async (
    reservationId: string,
    opts: { unlimited?: boolean; creditos?: number; compraReembolsada?: boolean } = {},
  ) => {
    const purchase = await prisma.creditPackPurchase.create({
      data: {
        venueId: venueId!,
        customerId,
        creditPackId: packId,
        amountPaid: new Prisma.Decimal(1000),
        status: opts.compraReembolsada ? 'REFUNDED' : 'ACTIVE',
      },
    })
    const balance = await prisma.creditItemBalance.create({
      data: {
        creditPackPurchaseId: purchase.id,
        productId: yogaId,
        originalQuantity: opts.unlimited ? 99999 : 5,
        remainingQuantity: opts.unlimited ? 99998 : 4,
        unlimited: opts.unlimited === true,
      },
    })
    await prisma.creditTransaction.create({
      data: {
        venueId: venueId!,
        customerId,
        creditPackPurchaseId: purchase.id,
        creditItemBalanceId: balance.id,
        type: 'REDEEM',
        quantity: -(opts.creditos ?? 1),
        reservationId,
      },
    })
    return { purchase, balance }
  }

  const llegada = (reservationId: string) =>
    checkInReservationAndOpenOrder({ reservationId, venueId: venueId!, actor, source: 'DASHBOARD', now: new Date() })

  const cuentaDe = async (orderId: string) => {
    const order = await prisma.order.findUniqueOrThrow({
      where: { id: orderId },
      include: { items: { orderBy: { sequence: 'asc' }, include: { modifiers: true } } },
    })
    // «Sin cobrar» cuenta las cuentas abiertas que todavía deben algo (`sales-summary.dashboard.service.ts`, conteo `cuentas`).
    const [fila] = await prisma.$queryRawUnsafe<Array<{ sin_cobrar: boolean; falta: Prisma.Decimal }>>(
      `SELECT (cuenta.abierta AND NOT cuenta.es_venta AND cuenta.falta > 0.005) AS sin_cobrar, cuenta.falta FROM "Order" o ${sqlLateralDeLaCuenta('o')} WHERE o.id = $1`,
      orderId,
    )
    return { order, sinCobrar: fila.sin_cobrar, falta: Number(fila.falta) }
  }

  beforeAll(async () => {
    const org = await prisma.organization.create({
      data: { name: 'ITEST PAG Org', email: `itest-pag-${RUN}@test.com`, phone: '5550000000' },
    })
    orgId = org.id
    const venue = await prisma.venue.create({
      data: {
        name: 'ITEST PAG Venue',
        slug: `itest-pag-${RUN}`,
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
    const staff = await prisma.staff.create({ data: { email: `recep-pag-${RUN}@test.com`, firstName: 'Recepción', lastName: 'ITEST' } })
    staffId = staff.id
    actor = { type: 'HUMAN', staffId: staff.id }
    const category = await prisma.menuCategory.create({ data: { venueId: venue.id, name: 'Clases', slug: `clases-pag-${RUN}` } })
    const yoga = await prisma.product.create({
      data: { venueId: venue.id, sku: `PAG-${RUN}`, name: 'Yoga', categoryId: category.id, price: new Prisma.Decimal(200) },
    })
    yogaId = yoga.id
    customerId = (await prisma.customer.create({ data: { venueId: venue.id, firstName: 'Ana' }, select: { id: true } })).id
    packId = (
      await prisma.creditPack.create({
        data: {
          venueId: venue.id,
          name: '5 clases',
          price: new Prisma.Decimal(1000),
          validityDays: 30,
          items: { create: [{ productId: yoga.id, quantity: 5 }] },
        },
        select: { id: true },
      })
    ).id
  })

  afterAll(async () => {
    const step = (fn: () => Promise<unknown>) => fn().catch(() => {})
    if (venueId) {
      await step(() => prisma.creditTransaction.deleteMany({ where: { venueId } }))
      await step(() => prisma.creditItemBalance.deleteMany({ where: { creditPackPurchase: { venueId } } }))
      await step(() => prisma.creditPackPurchase.deleteMany({ where: { venueId } }))
      await step(() => prisma.paymentEffect.deleteMany({ where: { venueId } }))
      await step(() => prisma.paymentAllocation.deleteMany({ where: { order: { venueId } } }))
      await step(() => prisma.payment.deleteMany({ where: { venueId } }))
      await step(() => prisma.orderItemModifier.deleteMany({ where: { orderItem: { order: { venueId } } } }))
      await step(() => prisma.orderItem.deleteMany({ where: { order: { venueId } } }))
      await step(() => prisma.order.deleteMany({ where: { venueId } }))
      await step(() => prisma.activityLog.deleteMany({ where: { venueId } }))
      await step(() => prisma.reservationModifier.deleteMany({ where: { reservation: { venueId } } }))
      await step(() => prisma.reservation.deleteMany({ where: { venueId } }))
      await step(() => prisma.creditPackItem.deleteMany({ where: { creditPack: { venueId } } }))
      await step(() => prisma.creditPack.deleteMany({ where: { venueId } }))
      await step(() => prisma.customer.deleteMany({ where: { venueId } }))
      await step(() => prisma.product.deleteMany({ where: { venueId } }))
      await step(() => prisma.menuCategory.deleteMany({ where: { venueId } }))
      await step(() => prisma.venue.deleteMany({ where: { id: venueId } }))
    }
    if (staffId) await step(() => prisma.staff.deleteMany({ where: { id: staffId } }))
    if (orgId) await step(() => prisma.organization.deleteMany({ where: { id: orgId } }))
  })

  it('🔴 clase pagada con 1 crédito: la cuenta nace con saldo $0, con su nota, y NO sale en «Sin cobrar»', async () => {
    const r = await mkReservation()
    await pagarConPaquete(r.id)

    const res = await llegada(r.id)
    expect(res.orderId).toBeTruthy()
    const { order, sinCobrar, falta } = await cuentaDe(res.orderId!)

    expect(Number(order.total)).toBe(0)
    expect(Number(order.remainingBalance)).toBe(0)
    // Sigue abierta (Codex 0-r1 #4-#6, #9): se le puede agregar un extra; deshacer la llegada no deja una venta.
    expect(order.paymentStatus).toBe('PENDING')
    expect(order.status).toBe('PENDING')
    expect(order.items).toHaveLength(1)
    expect(order.items[0]).toEqual(expect.objectContaining({ quantity: 1, notes: 'Pagada con paquete' }))
    expect(Number(order.items[0].unitPrice)).toBe(0)
    expect(Number(order.items[0].total)).toBe(0)
    expect(sinCobrar).toBe(false)
    expect(falta).toBe(0)
    const rastro = await prisma.activityLog.findFirst({
      where: { venueId, entityId: order.id, action: 'RESERVATION_ORDER_PREPAID_APPLIED' },
    })
    expect(rastro?.data).toEqual(expect.objectContaining({ reservationId: r.id, seatsPaidWithCredits: 1, seats: 1, total: '0.00' }))

    // Idempotente: otra llegada devuelve la MISMA cuenta.
    const otra = await llegada(r.id)
    expect(otra.orderId).toBe(res.orderId)
  })

  it('🔴 Ilimitado: el mismo REDEEM −1 cubre la clase (sin leer sus 99,999)', async () => {
    const r = await mkReservation()
    await pagarConPaquete(r.id, { unlimited: true })

    const { order, sinCobrar } = await cuentaDe((await llegada(r.id)).orderId!)
    expect(Number(order.total)).toBe(0)
    expect(order.items[0].notes).toBe('Pagada con paquete')
    expect(sinCobrar).toBe(false)
  })

  it('canje y su devolución (el crédito regresó): NO está pagada, la cuenta es a precio de lista', async () => {
    const r = await mkReservation()
    const { purchase, balance } = await pagarConPaquete(r.id)
    await prisma.creditTransaction.create({
      data: {
        venueId: venueId!,
        customerId,
        creditPackPurchaseId: purchase.id,
        creditItemBalanceId: balance.id,
        type: 'REFUND',
        quantity: 1,
        reservationId: r.id,
        reason: 'Cancellation refund — policy: ALWAYS',
      },
    })

    const { order, sinCobrar, falta } = await cuentaDe((await llegada(r.id)).orderId!)
    expect(Number(order.total)).toBe(200)
    expect(order.paymentStatus).toBe('PENDING')
    expect(order.items[0].notes).toBeNull()
    expect(sinCobrar).toBe(true)
    expect(falta).toBe(200)
  })

  it('Ilimitado con su marca de cancelación tardía (REFUND 0): sigue cubierta', async () => {
    const r = await mkReservation()
    const { purchase, balance } = await pagarConPaquete(r.id, { unlimited: true })
    await prisma.creditTransaction.create({
      data: {
        venueId: venueId!,
        customerId,
        creditPackPurchaseId: purchase.id,
        creditItemBalanceId: balance.id,
        type: 'REFUND',
        quantity: 0,
        reservationId: r.id,
        reason: 'Cancellation refund — policy: TIME_BASED:late (0%) · ilimitado: cancelación tardía',
      },
    })
    const { order } = await cuentaDe((await llegada(r.id)).orderId!)
    expect(Number(order.total)).toBe(0)
  })

  it('2 lugares y 2 créditos: el renglón de siempre (cantidad 2) en $0', async () => {
    const r = await mkReservation({ partySize: 2 })
    await pagarConPaquete(r.id, { creditos: 2 })

    const { order, sinCobrar } = await cuentaDe((await llegada(r.id)).orderId!)
    expect(Number(order.total)).toBe(0)
    expect(order.items.map(i => [i.quantity, Number(i.unitPrice), i.notes])).toEqual([[2, 0, 'Pagada con paquete']])
    expect(sinCobrar).toBe(false)
  })

  it('2 lugares y 1 crédito (la reserva pasó de 1 a 2 personas después del canje): 1 lugar en $0 y 1 a $200', async () => {
    const r = await mkReservation({ partySize: 2 })
    await pagarConPaquete(r.id)
    const { order, falta } = await cuentaDe((await llegada(r.id)).orderId!)
    expect(Number(order.total)).toBe(200)
    expect(order.items.map(i => [i.quantity, Number(i.unitPrice), i.notes])).toEqual([
      [1, 0, 'Pagada con paquete'],
      [1, 200, null],
    ])
    expect(falta).toBe(200)
  })

  it('2 lugares, 1 crédito y un extra de $50 por lugar: CADA renglón lleva el extra de sus lugares (inventario lee 2)', async () => {
    const r = await mkReservation({ partySize: 2 })
    await prisma.reservationModifier.create({ data: { reservationId: r.id, productId: yogaId, name: 'Tapete', quantity: 1, price: 50 } })
    await pagarConPaquete(r.id)
    const { order } = await cuentaDe((await llegada(r.id)).orderId!)
    expect(Number(order.total)).toBe(300) // $0 + $50 del lugar pagado, $200 + $50 del otro
    expect(
      order.items.map(i => [i.quantity, Number(i.unitPrice), Number(i.total), i.modifiers.map(m => [m.quantity, Number(m.price)])]),
    ).toEqual([
      [1, 0, 50, [[1, 50]]],
      [1, 200, 250, [[1, 50]]],
    ])
    // Piezas del extra que lee inventario: cantidad del renglón × cantidad del extra, sumadas.
    expect(order.items.reduce((n, i) => n + i.quantity * i.modifiers.reduce((k, m) => k + m.quantity, 0), 0)).toBe(2)
  })

  it('un servicio GRATIS del catálogo con un extra de $50: el extra va en el total del renglón (la factura no lo omite)', async () => {
    const gratis = await prisma.product.create({
      data: {
        venueId: venueId!,
        sku: `GRATIS-${RUN}`,
        name: 'Valoración',
        categoryId: (await prisma.product.findUniqueOrThrow({ where: { id: yogaId } })).categoryId,
        price: new Prisma.Decimal(0),
      },
    })
    const r = await mkReservation({ productId: gratis.id })
    await prisma.reservationModifier.create({
      data: { reservationId: r.id, productId: gratis.id, name: 'Mascarilla', quantity: 1, price: 50 },
    })
    const { order } = await cuentaDe((await llegada(r.id)).orderId!)
    expect(Number(order.total)).toBe(50)
    expect(Number(order.items[0].total)).toBe(50)
    expect(order.items[0].notes).toBeNull()
  })

  it('con un extra de $50: sólo queda el extra por cobrar', async () => {
    const r = await mkReservation()
    await prisma.reservationModifier.create({ data: { reservationId: r.id, productId: yogaId, name: 'Tapete', quantity: 1, price: 50 } })
    await pagarConPaquete(r.id)

    const { order, falta } = await cuentaDe((await llegada(r.id)).orderId!)
    expect(Number(order.total)).toBe(50)
    expect(order.paymentStatus).toBe('PENDING')
    expect(order.items).toHaveLength(1)
    expect(order.items[0].modifiers.map(m => Number(m.price))).toEqual([50])
    // El renglón de $0 lleva sus extras en el total: la factura no lo omite aunque la caja cobre $50 (Codex 0-r1 #8).
    expect(Number(order.items[0].total)).toBe(50)
    expect(falta).toBe(50)
  })

  it('2 lugares pagados con créditos y un extra de $50 por lugar: mismo renglón (cantidad 2) con su extra; quedan $100', async () => {
    const r = await mkReservation({ partySize: 2 })
    await prisma.reservationModifier.create({ data: { reservationId: r.id, productId: yogaId, name: 'Tapete', quantity: 1, price: 50 } })
    await pagarConPaquete(r.id, { creditos: 2 })

    const { order, falta } = await cuentaDe((await llegada(r.id)).orderId!)
    expect(Number(order.total)).toBe(100)
    // Misma forma que una cuenta sin paquete: un renglón, cantidad 2, el extra con su precio por los 2 lugares (inventario y
    // reportes leen igual que antes, Codex 0-r2 #8).
    expect(order.items.map(i => [i.quantity, Number(i.unitPrice), i.modifiers.map(m => [m.quantity, Number(m.price)])])).toEqual([
      [2, 0, [[1, 100]]],
    ])
    expect(falta).toBe(100)
  })

  it('3 lugares, 3 canjes y 1 devolución: 2 lugares en $0 y 1 a $200', async () => {
    const r = await mkReservation({ partySize: 3 })
    const { purchase, balance } = await pagarConPaquete(r.id, { creditos: 3 })
    await prisma.creditTransaction.create({
      data: {
        venueId: venueId!,
        customerId,
        creditPackPurchaseId: purchase.id,
        creditItemBalanceId: balance.id,
        type: 'REFUND',
        quantity: 1,
        reservationId: r.id,
      },
    })
    const { order } = await cuentaDe((await llegada(r.id)).orderId!)
    expect(order.items.map(i => [i.quantity, Number(i.unitPrice)])).toEqual([
      [2, 0],
      [1, 200],
    ])
    expect(Number(order.total)).toBe(200)
  })

  it('un canje ya hecho cubre aunque después marquen la compra «reembolsada» (la marca sólo anula lo que quedaba)', async () => {
    const r = await mkReservation()
    await pagarConPaquete(r.id, { compraReembolsada: true })
    const { order } = await cuentaDe((await llegada(r.id)).orderId!)
    expect(Number(order.total)).toBe(0)
  })

  // hz:fa9494ad:D14: el depósito en línea ya SÍ se aplica (como pago, no como renglón). Detalle en `check-in-anticipo-en-linea`.
  it('el depósito en línea entra como PAGO: el renglón sigue a precio de lista y sólo falta la diferencia', async () => {
    const r = await mkReservation({ depositAmount: new Prisma.Decimal(80), depositStatus: 'PAID', depositPaidAt: new Date() })
    const { order, falta } = await cuentaDe((await llegada(r.id)).orderId!)
    expect(Number(order.total)).toBe(200)
    expect(order.items[0].notes).toBeNull()
    expect(falta).toBe(120)
  })

  it('regresión: reserva sin nada pagado sigue igual (PENDIENTE a precio de lista, sin rastro de prepago)', async () => {
    const r = await mkReservation()
    const res = await llegada(r.id)
    const { order, sinCobrar } = await cuentaDe(res.orderId!)
    expect(Number(order.total)).toBe(200)
    expect(order.paymentStatus).toBe('PENDING')
    expect(order.status).toBe('PENDING')
    expect(sinCobrar).toBe(true)
    expect(await prisma.activityLog.count({ where: { venueId, entityId: order.id, action: 'RESERVATION_ORDER_PREPAID_APPLIED' } })).toBe(0)
  })

  // hz:15ec4b14:D22: nadie tiene que cerrar a mano la cuenta de $0 de una cita que su paquete ya pagó.
  describe('la caja no espera a la cita ya pagada con paquete', () => {
    const ABIERTAS = 'PENDING,CONFIRMED,PREPARING,READY'
    const enLaLista = async (orderId: string, filtro: { status?: string; search?: string } = {}) =>
      (await listOrders(venueId!, { page: 1, pageSize: 100, ...filtro })).data.find(o => o.id === orderId)
    const abiertasDelCierre = async () => (await getEndOfDaySummary(venueId!)).openChecks.count

    it('🔴 no frena el «Cierre del día», no sale en «Abiertas» ni «Pendientes», y en «Todos» o por su folio dice que ya está pagada', async () => {
      const antes = await abiertasDelCierre()
      const r = await mkReservation()
      await pagarConPaquete(r.id)
      const id = (await llegada(r.id)).orderId!

      expect(await abiertasDelCierre()).toBe(antes)
      expect(await enLaLista(id, { status: ABIERTAS })).toBeUndefined()
      expect(await enLaLista(id, { status: 'PENDING' })).toBeUndefined()
      expect(await enLaLista(id)).toEqual(expect.objectContaining({ pagadaConPaquete: true, saldoPendienteCents: 0 }))
      const folio = (await prisma.order.findUniqueOrThrow({ where: { id } })).orderNumber
      expect(await enLaLista(id, { status: ABIERTAS, search: folio })).toBeDefined()
      expect((await getOrder(venueId!, id)).pagadaConPaquete).toBe(true)
      expect((await getReservationById(venueId!, r.id)) as any).toEqual(expect.objectContaining({ paidWithPack: true, unpaidOrder: null }))
    })

    // Codex r1 #4: lo que pagó el paquete se reconoce por su marca, no por una nota que también escribe quien atiende.
    it.each([
      ['', {}],
      [' con la nota «Pagada con paquete» escrita a mano', { notes: 'Pagada con paquete' }],
    ])('🔴 al agregarle un producto, aunque sea de $0%s, vuelve a ser una cuenta abierta', async (_c, nota) => {
      const r = await mkReservation()
      await pagarConPaquete(r.id)
      const id = (await llegada(r.id)).orderId!
      const antes = await abiertasDelCierre()
      const { version } = await prisma.order.findUniqueOrThrow({ where: { id } })
      await addItemsToOrder(venueId!, id, [{ customName: 'Muestra', customUnitPriceCents: 0, quantity: 1, ...nota }] as any, version, true)

      expect(await abiertasDelCierre()).toBe(antes + 1)
      const fila = await enLaLista(id, { status: ABIERTAS })
      expect(fila).toBeDefined()
      expect(fila!.pagadaConPaquete).toBeUndefined()
      expect((await getOrder(venueId!, id)).pagadaConPaquete).toBeUndefined()
    })

    it('al cancelar lo que se le agregó, vuelve a quedar pagada (Codex r2)', async () => {
      const r = await mkReservation()
      await pagarConPaquete(r.id)
      const id = (await llegada(r.id)).orderId!
      const antes = await abiertasDelCierre()
      const { version } = await prisma.order.findUniqueOrThrow({ where: { id } })
      await addItemsToOrder(venueId!, id, [{ customName: 'Agua', customUnitPriceCents: 2500, quantity: 1 }] as any, version, true)
      expect(await abiertasDelCierre()).toBe(antes + 1)

      const conAgua = await prisma.order.findUniqueOrThrow({ where: { id }, include: { items: true } })
      const agua = conAgua.items.find(i => i.productName === 'Agua')!
      await voidItems(venueId!, id, { itemIds: [agua.id], reason: 'por error', staffId, expectedVersion: conAgua.version } as any)
      expect(await abiertasDelCierre()).toBe(antes)
      expect(await enLaLista(id)).toEqual(expect.objectContaining({ pagadaConPaquete: true, saldoPendienteCents: 0 }))
    })

    // Codex r4 #2: otra caja cambia la cuenta entre las dos lecturas de la misma respuesta.
    it('🔴 si le agregan algo a media lectura del detalle, no contesta «$0 por cerrar»: dice lo que debe', async () => {
      const r = await mkReservation()
      await pagarConPaquete(r.id)
      const id = (await llegada(r.id)).orderId!
      const { version } = await prisma.order.findUniqueOrThrow({ where: { id } })
      const enMedio = jest.spyOn(cuentasUnidas, 'cuentasUnidasEn').mockImplementationOnce(async () => {
        await addItemsToOrder(venueId!, id, [{ customName: 'Crema', customUnitPriceCents: 28000, quantity: 1 }] as any, version, true)
        return []
      })
      const cuenta = await getOrder(venueId!, id)
      enMedio.mockRestore()
      expect(cuenta.total).toBe(280)
      expect(cuenta.pagadaConPaquete).toBeUndefined()
    })

    it('🔴 si quitan lo agregado a media lectura de la cita, la ficha no dice «falta cobrar» y «pagada» a la vez', async () => {
      const r = await mkReservation()
      await pagarConPaquete(r.id)
      const id = (await llegada(r.id)).orderId!
      const { version } = await prisma.order.findUniqueOrThrow({ where: { id } })
      await addItemsToOrder(venueId!, id, [{ customName: 'Crema', customUnitPriceCents: 28000, quantity: 1 }] as any, version, true)
      const conCrema = await prisma.order.findUniqueOrThrow({ where: { id }, include: { items: true } })
      const leerDeuda = cuentaDeLaCita.cuentaSinCobrarDeLaReserva
      const enMedio = jest.spyOn(cuentaDeLaCita, 'cuentaSinCobrarDeLaReserva').mockImplementationOnce(async (...args) => {
        const deuda = await leerDeuda(...args)
        const crema = conCrema.items.find(i => i.productName === 'Crema')!
        await voidItems(venueId!, id, { itemIds: [crema.id], reason: 'por error', staffId, expectedVersion: conCrema.version } as any)
        return deuda
      })
      const ficha = (await getReservationById(venueId!, r.id)) as any
      enMedio.mockRestore()
      expect(ficha.unpaidOrder?.amountDueCents).toBe(28000)
      expect(ficha.paidWithPack).toBe(false)
      expect((await getReservationById(venueId!, r.id)) as any).toEqual(expect.objectContaining({ paidWithPack: true, unpaidOrder: null }))
    })

    it.each<[string, Partial<Prisma.ReservationUncheckedCreateInput>, number]>([
      ['sin paquete', {}, 0],
      ['2 personas y un solo crédito', { partySize: 2 }, 1],
    ])('sigue abierta la que todavía debe: %s', async (_c, extra, creditos) => {
      const r = await mkReservation(extra)
      if (creditos) await pagarConPaquete(r.id, { creditos })
      const antes = await abiertasDelCierre()
      const id = (await llegada(r.id)).orderId!
      expect(await abiertasDelCierre()).toBe(antes + 1)
      expect((await enLaLista(id, { status: ABIERTAS }))?.pagadaConPaquete).toBeUndefined()
      expect(((await getReservationById(venueId!, r.id)) as any).paidWithPack).toBe(false)
    })

    it('un extra gratis (puede descontar inventario) la deja abierta', async () => {
      const r = await mkReservation()
      await prisma.reservationModifier.create({ data: { reservationId: r.id, productId: yogaId, name: 'Toalla', quantity: 1, price: 0 } })
      await pagarConPaquete(r.id)
      const id = (await llegada(r.id)).orderId!
      expect(await enLaLista(id, { status: ABIERTAS })).toBeDefined()
    })

    it('🔴 si el servicio descuenta inventario (su receta), sigue abierta: lo que gastó sale de las existencias al cerrarla (Codex r1 #2)', async () => {
      await prisma.product.update({ where: { id: yogaId }, data: { trackInventory: true } })
      try {
        const r = await mkReservation()
        await pagarConPaquete(r.id)
        const id = (await llegada(r.id)).orderId!
        expect(await enLaLista(id, { status: ABIERTAS })).toBeDefined()
      } finally {
        await prisma.product.update({ where: { id: yogaId }, data: { trackInventory: false } })
      }
    })

    it('la de una mesa sigue contando: hay que liberar la mesa', async () => {
      const r = await mkReservation()
      await pagarConPaquete(r.id)
      const id = (await llegada(r.id)).orderId!
      const antes = await abiertasDelCierre()
      const area = await prisma.area.create({ data: { venueId: venueId!, name: `Sala ${RUN}` } })
      const mesa = await prisma.table.create({
        data: { venueId: venueId!, areaId: area.id, number: `P-${RUN}`, capacity: 2, qrCode: `qr-${RUN}` },
      })
      await prisma.order.update({ where: { id }, data: { tableId: mesa.id } })
      expect(await abiertasDelCierre()).toBe(antes + 1)
      await prisma.order.update({ where: { id }, data: { tableId: null } })
      await prisma.table.delete({ where: { id: mesa.id } })
      await prisma.area.delete({ where: { id: area.id } })
    })

    it('🔴 no frena la baja de la clienta; la que debe, sí', async () => {
      const otra = await prisma.customer.create({ data: { venueId: venueId!, firstName: 'Bea' }, select: { id: true } })
      const conPaquete = await mkReservation({ customerId: otra.id })
      await pagarConPaquete(conPaquete.id)
      const pagada = (await llegada(conPaquete.id)).orderId!
      const cuentas = async () => (await revisarEliminacion(prisma, venueId!, otra.id)).frenos.filter(f => f.tipo === 'CUENTA')
      expect(await cuentas()).toEqual([])
      // Con una muestra gratis ya no es sólo la cita: puede faltar algo por hacer (Codex r1 #3).
      const { version } = await prisma.order.findUniqueOrThrow({ where: { id: pagada } })
      await addItemsToOrder(venueId!, pagada, [{ customName: 'Muestra', customUnitPriceCents: 0, quantity: 1 }] as any, version, true)
      expect(await cuentas()).toHaveLength(1)
      await llegada((await mkReservation({ customerId: otra.id })).id)
      expect(await cuentas()).toEqual([expect.objectContaining({ monto: 200 })])
    })

    it('🔴 la regla en SQL (la baja y los casos de dinero) dice lo mismo que la de Prisma, en todas las cuentas de este archivo', async () => {
      const citas = { venueId: venueId!, reservationId: { not: null } }
      const porPrisma = await prisma.order.findMany({ where: { ...citas, ...ES_CITA_YA_PAGADA }, select: { id: true } })
      const porSql = await prisma.$queryRaw<{ id: string }[]>`
        SELECT o.id FROM "Order" o WHERE o."venueId" = ${venueId} AND o."reservationId" IS NOT NULL AND NOT (${SQL_NO_ES_CITA_YA_PAGADA})`
      expect(porPrisma.length).toBeGreaterThan(2)
      expect(await prisma.order.count({ where: citas })).toBeGreaterThan(porPrisma.length + 5)
      expect(porSql.map(o => o.id).sort()).toEqual(porPrisma.map(o => o.id).sort())
    })
  })

  // hz:15ec4b14:D20: el renglón de «Cuentas» dice de quién es.
  describe('de quién es la cuenta', () => {
    const fila = async (orderId: string) => (await listOrders(venueId!, { page: 1, pageSize: 100 })).data.find(o => o.id === orderId)!

    it('🔴 el nombre de quien reservó y la hora de su cita', async () => {
      const r = await mkReservation({ guestName: 'Carla Ruiz' })
      const f = await fila((await llegada(r.id)).orderId!)
      expect(f.customerName).toBe('Carla Ruiz')
      expect(f.citaAt).toEqual(r.startsAt)
      expect(f.citaDeClase).toBeUndefined()
    })

    it('la de una clase lo dice: la caja le llama «Reserva», no «Cita»', async () => {
      const cuando = { startsAt: new Date(Date.now() + 3600_000), endsAt: new Date(Date.now() + 7200_000) }
      const clase = await prisma.classSession.create({
        data: { venueId: venueId!, productId: yogaId, ...cuando, duration: 60, capacity: 5 },
        select: { id: true },
      })
      const r = await mkReservation({ classSessionId: clase.id, ...cuando })
      expect(await fila((await llegada(r.id)).orderId!)).toMatchObject({ customerName: 'Ana', citaDeClase: true })
    })

    it('🔴 sin nombre escrito en la cuenta, el de su ficha', async () => {
      const ficha = await prisma.customer.create({ data: { venueId: venueId!, firstName: 'Dora', lastName: 'Paz' }, select: { id: true } })
      const r = await mkReservation({ guestName: null, customerId: ficha.id })
      expect((await fila((await llegada(r.id)).orderId!)).customerName).toBe('Dora Paz')
    })
  })
})
