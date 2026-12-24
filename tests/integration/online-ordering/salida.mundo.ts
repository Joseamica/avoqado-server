/**
 * El mundo de «Shake al salir de clase» (hz:a5bfc2b4:D1), compartido por los archivos `salida.*.integration.test.ts`. NO es una suite:
 * jest sólo corre `*.test.ts`. `mundoDeSalida()` se llama dentro del `describe`: registra su `beforeAll` (un negocio con sus clases y
 * otro ajeno) y su `afterAll` (la limpieza acotada a los dos). Los cambios de clase y de hora los hacen los servicios reales. Los
 * `jest.mock` se quedan en cada archivo: jest los sube al principio de SU archivo.
 */
import { Prisma, type OnlineOrderStatus, type OrderStatus, type PaymentStatus } from '@prisma/client'
import { formatInTimeZone, fromZonedTime } from 'date-fns-tz'
import prisma from '@/utils/prismaClient'
import { generateCustomerSession } from '@/jwt.service'
import { updateClassSession } from '@/services/dashboard/classSession.dashboard.service'
import { rescheduleClassReservation } from '@/services/dashboard/reservation.dashboard.service'
import { escribirGuardadoEnTx } from '@/services/online-ordering/alLlegar/guardado.service'
import { generateOrderNumber } from '@/services/online-ordering/orderNumber'
import type { CartItemInput } from '@/services/online-ordering/quote.service'
import { generateTrackingToken } from '@/services/online-ordering/trackingToken'

export const TZ = 'America/Mexico_City'
export const H = 3_600_000
const MANANA = formatInTimeZone(new Date(Date.now() + 24 * H), TZ, 'yyyy-MM-dd')
/** `a('09:00')`: mañana a esa hora en el negocio; `a('09:00', 7)`, una semana después. */
export const a = (hora: string, dias = 0) => new Date(fromZonedTime(`${MANANA}T${hora}:00`, TZ).getTime() + dias * 24 * H)

/** El horario de la barra: todos los días a esas horas. */
export const abierta = (open: string, close: string) => {
  const dia = { enabled: true, ranges: [{ open, close }] }
  return { monday: dia, tuesday: dia, wednesday: dia, thursday: dia, friday: dia, saturday: dia, sunday: dia }
}
/** La tienda que admite pedir para la salida. */
export const ADMITE_SALIDAS = {
  enabled: true,
  requiresAcceptance: false,
  acceptsPayAtPickup: true,
  prepareOnArrival: true,
  manualPause: false,
  pausedUntil: null,
  hours: abierta('07:00', '21:00'),
  defaultPrepMinutes: 15,
  bebidasPorSalida: 6,
} satisfies Prisma.OnlineOrderingSettingsUncheckedUpdateInput

export function mundoDeSalida(o: { clave: string }) {
  const RUN = `${Date.now()}${Math.random().toString(36).slice(2, 6)}`
  const m = {
    RUN,
    slug: `itest-salida-${o.clave}-${RUN}`,
    orgId: undefined as string | undefined,
    venueId: '',
    otroVenueId: '',
    yogaId: '',
    clientaId: '',
    staffId: undefined as string | undefined,
  }
  let n = 0
  let telefonos = 0

  const negocio = async (slug: string) =>
    (
      await prisma.venue.create({
        data: {
          name: `ITEST Salida ${o.clave}`,
          slug,
          organizationId: m.orgId!,
          address: 'X',
          city: 'X',
          state: 'X',
          country: 'MX',
          zipCode: '00000',
          timezone: TZ,
        },
        select: { id: true },
      })
    ).id
  const producto = async (venueId: string) => {
    const { id: categoryId } = await prisma.menuCategory.create({ data: { venueId, name: 'Clases', slug: `clases-${RUN}` } })
    const { id } = await prisma.product.create({
      data: { venueId, sku: `SALIDA-${RUN}`, name: 'Yoga', type: 'CLASS', categoryId, price: 200 },
      select: { id: true },
    })
    return id
  }
  const clienta = async (venueId = m.venueId) =>
    (await prisma.customer.create({ data: { venueId, firstName: 'Clienta' }, select: { id: true } })).id
  /** Una clase de `minutos` (60) que empieza a esa hora. */
  const clase = (startsAt: Date, c: { minutos?: number; venueId?: string; productId?: string } = {}) => {
    const minutos = c.minutos ?? 60
    return prisma.classSession.create({
      data: {
        venueId: c.venueId ?? m.venueId,
        productId: c.productId ?? m.yogaId,
        startsAt,
        endsAt: new Date(startsAt.getTime() + minutos * 60_000),
        duration: minutos,
        capacity: 50,
      },
      select: { id: true, startsAt: true, endsAt: true },
    })
  }
  const reserva = (
    sesion: { id: string | null; startsAt: Date; endsAt: Date },
    extra: Partial<Prisma.ReservationUncheckedCreateInput> = {},
  ) =>
    prisma.reservation.create({
      data: {
        venueId: m.venueId,
        classSessionId: sesion.id,
        confirmationCode: `SALIDA-${RUN}-${++n}`,
        startsAt: sesion.startsAt,
        endsAt: sesion.endsAt,
        blockedEndsAt: sesion.endsAt,
        duration: 60,
        status: 'CONFIRMED',
        customerId: m.clientaId,
        productId: m.yogaId,
        statusLog: [],
        ...extra,
      },
      select: { id: true, confirmationCode: true },
    })
  /** La clienta cambia de clase; devuelve la reserva nueva. */
  const cambiar = (reservationId: string, newClassSessionId: string) =>
    rescheduleClassReservation({
      venueId: m.venueId,
      reservationId,
      newClassSessionId,
      rescheduledBy: m.staffId!,
      audiencia: 'PERSONAL',
    })
  /** El estudio mueve la clase para que empiece a esa hora. */
  const mover = (sesion: { id: string; startsAt: Date; endsAt: Date }, startsAt: Date) =>
    updateClassSession(m.venueId, sesion.id, {
      startsAt: startsAt.toISOString(),
      endsAt: new Date(startsAt.getTime() + sesion.endsAt.getTime() - sesion.startsAt.getTime()).toISOString(),
    } as any)

  const ajustar = (data: Prisma.OnlineOrderingSettingsUncheckedUpdateInput) =>
    prisma.onlineOrderingSettings.update({ where: { venueId: m.venueId }, data })
  /** Con el plan (exento) y una caja que muestra lo que espera su salida, vista hace un momento; cada prueba la deja en `ADMITE_SALIDAS`. */
  const ponerTienda = async () => {
    const vista = new Date()
    await prisma.venue.update({ where: { id: m.venueId }, data: { seatCapExempt: true } })
    await prisma.onlineOrderingSettings.create({ data: { venueId: m.venueId } })
    await prisma.onlineOrderingCajaSignal.create({
      data: {
        venueId: m.venueId,
        deviceKey: 'tpv-itest',
        staffId: 'staff-itest',
        ultimaCapazAt: vista,
        ultimaCapazSalidaAt: vista,
        lastSeenAt: vista,
      },
    })
  }
  /** Lo último que se supo de esa caja. Sin `salida` ni `pagados`, sólo sabe «Ya llegó». */
  const cajaVista = (capaz: Date | null, sabe: { salida?: boolean; pagados?: boolean } = { salida: true }) =>
    prisma.onlineOrderingCajaSignal.updateMany({
      where: { venueId: m.venueId },
      data: {
        ultimaCapazAt: capaz,
        ultimaCapazSalidaAt: sabe.salida ? capaz : null,
        ultimaCapazPagadosAt: sabe.pagados ? capaz : null,
      },
    })
  /** Algo de $100 que la barra vende en línea, en su propia categoría (con su horario, si lo tiene). */
  const bebida = async (name: string, horario: { availableFrom?: string; availableUntil?: string } = {}) => {
    const clave = `${name}-${RUN}`.toLowerCase()
    const { id: categoryId } = await prisma.menuCategory.create({ data: { venueId: m.venueId, name, slug: clave, ...horario } })
    const { id } = await prisma.product.create({
      data: { venueId: m.venueId, sku: clave, name, categoryId, price: 100, availableOnline: true },
      select: { id: true },
    })
    return id
  }
  /** Una clienta con su teléfono probado, y su sesión firmada. */
  const conTelefono = async () => {
    const telefono = `+5255${RUN.slice(5, 11)}${String(++telefonos).padStart(2, '0')}`
    const id = (await prisma.customer.create({ data: { venueId: m.venueId, firstName: 'Clienta', phone: telefono }, select: { id: true } }))
      .id
    const sesion = generateCustomerSession({
      sub: id,
      venueId: m.venueId,
      v: 0,
      contactos: [{ tipo: 'PHONE', valor: telefono, metodo: 'WHATSAPP', probadoEn: Date.now() }],
    })
    return { id, telefono, sesion }
  }

  /**
   * Lo que la clienta apuntó para la salida de esa reserva (`null`: un pedido guardado normal): `piezas` repartidas en dos renglones si
   * son más de una, o los `items` que se den.
   */
  const apuntar = async (
    reservaId: string | null,
    g: {
      piezas?: number
      items?: CartItemInput[]
      nota?: string
      customerId?: string
      /** El teléfono probado: con el de su ficha, «Ya llegó» la reconoce. */
      telefono?: string
      /** Un premio suyo que la deja en $0. */
      premioId?: string
      valeHasta?: Date
      db?: Prisma.TransactionClient
    } = {},
  ) => {
    const db = g.db ?? prisma
    const llave = `salida-${o.clave}-${RUN}-${++n}`.padEnd(40, 'x')
    const piezas = g.piezas ?? 1
    const telefono = g.telefono ?? '+525500000000'
    return escribirGuardadoEnTx(db, {
      venueId: m.venueId,
      folio: generateOrderNumber(),
      trackingToken: generateTrackingToken(),
      idempotencyKey: llave,
      requestHash: llave,
      request: {
        items: g.items ?? [
          { productId: m.yogaId, quantity: Math.max(piezas - 1, 1) },
          ...(piezas > 1 ? [{ productId: m.yogaId, quantity: 1, modifiers: [{ modifierId: 'x', quantity: 9 }] }] : []),
        ],
        expectedTotal: g.premioId ? '0.00' : '100.00',
        customer: { name: 'Clienta ITEST', phone: telefono, email: null },
        note: g.nota ?? null,
        channel: null,
        whatsappConsent: false,
        beneficios: g.premioId ? { premioId: g.premioId } : null,
      },
      total: new Prisma.Decimal(g.premioId ? 0 : 100),
      verifiedPhone: telefono,
      customerId: g.customerId ?? m.clientaId,
      valeHasta: g.valeHasta ?? a('09:00', 60),
      abrimos: null,
      salidaDeReservaId: reservaId,
    })
  }
  /**
   * «Ya llegó»: ese guardado se vuelve folio, en el estado pedido. `pagos`: cobros y, en negativo, devoluciones; con propina, el par
   * `[venta, propina]`.
   */
  const llegar = async (
    guardado: { id: string; folio: string; trackingToken: string },
    f: {
      estado?: OnlineOrderStatus
      cuenta?: OrderStatus
      cobro?: PaymentStatus
      completedAt?: Date
      refundedAt?: Date
      pagos?: Array<number | [number, number]>
    } = {},
  ) => {
    const { id: orderId } = await prisma.order.create({
      data: {
        venueId: m.venueId,
        orderNumber: guardado.folio,
        subtotal: 100,
        taxAmount: 0,
        total: 100,
        status: f.cuenta ?? 'PENDING',
        paymentStatus: f.cobro ?? 'PENDING',
        onlineOrder: {
          create: {
            venueId: m.venueId,
            status: f.estado ?? 'PENDING_ACCEPTANCE',
            paymentMode: 'PAY_AT_PICKUP',
            trackingToken: guardado.trackingToken,
            acceptDeadlineAt: a('09:30'),
            requiresAcceptance: false,
            completedAt: f.completedAt ?? null,
            refundedAt: f.refundedAt ?? null,
          },
        },
        payments: {
          create: (f.pagos ?? [])
            .map(p => (typeof p === 'number' ? [p, 0] : p))
            .map(([amount, tipAmount]) => ({
              venueId: m.venueId,
              amount,
              tipAmount,
              method: 'CASH' as const,
              status: 'COMPLETED' as const,
              type: amount < 0 || tipAmount < 0 ? ('REFUND' as const) : ('REGULAR' as const),
              feePercentage: 0,
              feeAmount: 0,
              netAmount: amount + tipAmount,
            })),
        },
      },
      select: { id: true },
    })
    await prisma.onlineOrderGuardado.update({ where: { id: guardado.id }, data: { status: 'LLEGO', llegoAt: a('07:55'), orderId } })
    return orderId
  }

  beforeAll(async () => {
    m.orgId = (
      await prisma.organization.create({
        data: { name: 'ITEST Salida', email: `itest-salida-${o.clave}-${RUN}@test.com`, phone: '5550000000' },
      })
    ).id
    m.venueId = await negocio(m.slug)
    m.otroVenueId = await negocio(`${m.slug}-otro`)
    m.yogaId = await producto(m.venueId)
    m.clientaId = await clienta()
    m.staffId = (
      await prisma.staff.create({
        data: {
          email: `recep-salida-${o.clave}-${RUN}@test.com`,
          firstName: 'Recepción',
          lastName: 'ITEST',
          venues: { create: { venueId: m.venueId, role: 'CASHIER', active: true } },
        },
        select: { id: true },
      })
    ).id
  })

  afterAll(async () => {
    const paso = (fn: () => Promise<unknown>) => fn().catch(() => {})
    // 🔴 Sin fixture no se limpia NADA.
    for (const id of [m.venueId, m.otroVenueId]) {
      if (!id) continue
      const v = { where: { venueId: id } }
      await paso(() => prisma.idempotencyRequest.deleteMany({ where: { organizationId: `venue:${id}` } }))
      await paso(() => prisma.permissionOverride.deleteMany(v))
      await paso(() => prisma.exchangeCreditLink.deleteMany(v))
      await paso(() => prisma.exchange.deleteMany(v))
      await paso(() => prisma.activityLog.deleteMany(v))
      await paso(() => prisma.onlineOrderGuardado.deleteMany(v))
      await paso(() => prisma.kdsOrder.deleteMany(v))
      await paso(() => prisma.paymentEffect.deleteMany(v))
      await paso(() => prisma.inventoryPosting.deleteMany(v))
      await paso(() => prisma.venueTransaction.deleteMany(v))
      await paso(() => prisma.payment.deleteMany(v))
      await paso(() => prisma.terminalPaymentRequest.deleteMany(v))
      await paso(() => prisma.terminal.deleteMany(v))
      await paso(() => prisma.posSyncIntent.deleteMany(v))
      await paso(() => prisma.cashDrawerSession.deleteMany(v))
      await paso(() => prisma.shift.deleteMany(v))
      await paso(() => prisma.onlineOrder.deleteMany(v))
      await paso(() => prisma.order.deleteMany(v))
      await paso(() => prisma.onlineOrderingCajaSignal.deleteMany(v))
      await paso(() => prisma.onlineOrderingSettings.deleteMany(v))
      await paso(() => prisma.reservation.deleteMany(v))
      await paso(() => prisma.classSession.deleteMany(v))
      await paso(() => prisma.menuCategoryAssignment.deleteMany({ where: { menu: { venueId: id } } }))
      await paso(() => prisma.menu.deleteMany(v))
      await paso(() => prisma.product.deleteMany(v))
      await paso(() => prisma.menuCategory.deleteMany(v))
      await paso(() => prisma.customer.deleteMany(v))
      await paso(() => prisma.staffVenue.deleteMany(v))
      await paso(() => prisma.venue.deleteMany({ where: { id } }))
    }
    if (m.staffId) await paso(() => prisma.staff.deleteMany({ where: { id: m.staffId } }))
    if (m.orgId) await paso(() => prisma.organization.deleteMany({ where: { id: m.orgId } }))
    await prisma.$disconnect()
  })

  return Object.assign(m, {
    producto,
    clienta,
    conTelefono,
    clase,
    reserva,
    cambiar,
    mover,
    ajustar,
    ponerTienda,
    cajaVista,
    bebida,
    apuntar,
    llegar,
  })
}
