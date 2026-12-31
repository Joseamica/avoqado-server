/**
 * hz:ddfcd1d0:D5 (rumbo A): «Ventas habilitadas» sólo se apaga (a mano o al volverla almacén) en una sucursal SIN ESTRENAR, contra
 * Postgres de verdad. Cada cosa que cuenta como «ya vendió», sola, da 409 `VENUE_ALREADY_SOLD` y no cambia nada (tampoco los otros
 * campos del guardado); una sucursal sin estrenar sí se apaga; prender no pide nada; y apagar mientras se guarda la primera venta espera
 * a que termine y luego se niega por esa venta.
 */
import { randomUUID } from 'crypto'
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import AppError from '@/errors/AppError'
import { updateVenue } from '@/services/dashboard/venue.dashboard.service'
import { crearFixture, exigirBaseDesechable, type Fixture } from './webhookCheckpoint.fixture'

jest.mock('@/communication/sockets/managers/socketManager', () => {
  const sm = { getServer: jest.fn(() => null), getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn() }
  return { __esModule: true, default: sm, socketManager: sm }
})

const MENSAJE = 'Esta sucursal ya ha vendido. Para convertirla en almacén, escribe a soporte de Avoqado.'
const MENSAJE_SOLO_ENCARGOS = 'Esta sucursal ya tiene encargos. Para convertirla en almacén, escribe a soporte de Avoqado.'

let f: Fixture
let orgId: string
/** Otra sucursal de la misma organización: dueña de la terminal que emitió un vale de ésta (la terminal se movió). */
let otraSucursal: string

beforeAll(async () => {
  exigirBaseDesechable()
  f = await crearFixture('sinestrenar')
  orgId = f.fixture
  otraSucursal = `${f.fixture}-otra`
  await prisma.venue.create({
    data: { id: otraSucursal, organizationId: orgId, name: otraSucursal, slug: otraSucursal, timezone: 'America/Mexico_City' },
  })
  // La sucursal nace sin estrenar: sin la terminal que trae el fixture.
  await prisma.terminal.deleteMany({ where: { venueId: f.venueId } })
})
afterEach(async () => {
  const venueId = f.venueId
  await prisma.areaTicket.deleteMany({ where: { venueId } })
  await prisma.fulfillmentArea.deleteMany({ where: { venueId } })
  await prisma.giftCard.deleteMany({ where: { venueId } })
  await prisma.creditPackPurchase.deleteMany({ where: { venueId } })
  await prisma.creditPack.deleteMany({ where: { venueId } })
  await prisma.workOrder.deleteMany({ where: { venueId } })
  await prisma.customer.deleteMany({ where: { venueId } })
  await prisma.checkoutSession.deleteMany({ where: { ecommerceMerchant: { venueId } } })
  await prisma.onlineOrderCharge.deleteMany({ where: { venueId } })
  await prisma.paymentLink.deleteMany({ where: { venueId } })
  await prisma.reservationCheckout.deleteMany({ where: { venueId } })
  await prisma.reservation.deleteMany({ where: { venueId } })
  await prisma.deliveryChannelLink.deleteMany({ where: { venueId } })
  await prisma.ecommerceMerchant.deleteMany({ where: { venueId } })
  await prisma.cashDrawerSession.deleteMany({ where: { venueId } })
  await f.limpiar()
  await prisma.payment.deleteMany({ where: { order: { venueId: otraSucursal } } })
  await prisma.order.deleteMany({ where: { venueId: otraSucursal } })
  await prisma.terminal.deleteMany({ where: { venueId: { in: [venueId, otraSucursal] } } })
  await prisma.venue.update({
    where: { id: venueId },
    data: { salesEnabled: true, operationalRole: 'STORE', name: f.fixture, type: 'RESTAURANT' },
  })
})
afterAll(async () => {
  await prisma.venue.deleteMany({ where: { id: otraSucursal } })
  await f.destruir()
})

const apagar = (extra: Record<string, unknown> = {}) => updateVenue(orgId, f.venueId, { salesEnabled: false, ...extra })
const sucursal = () =>
  prisma.venue.findUniqueOrThrow({
    where: { id: f.venueId },
    select: { salesEnabled: true, operationalRole: true, name: true, type: true },
  })
const unico = () => randomUUID().replace(/-/g, '').slice(0, 12)

const venta = (over: Partial<Prisma.OrderUncheckedCreateInput> = {}) =>
  prisma.order.create({
    data: {
      venueId: f.venueId,
      orderNumber: `sinestrenar-${unico()}`,
      type: 'TAKEOUT',
      source: 'TPV',
      status: 'PENDING',
      paymentStatus: 'PENDING',
      subtotal: new Prisma.Decimal(100),
      taxAmount: new Prisma.Decimal(0),
      total: new Prisma.Decimal(100),
      createdById: f.staffId,
      ...over,
    },
    select: { id: true },
  })
const datosDeCobro = (orderId: string): Prisma.PaymentUncheckedCreateInput => ({
  venueId: f.venueId,
  orderId,
  amount: new Prisma.Decimal(100),
  tipAmount: new Prisma.Decimal(0),
  method: 'CASH',
  source: 'POS',
  status: 'COMPLETED',
  feePercentage: new Prisma.Decimal(0),
  feeAmount: new Prisma.Decimal(0),
  netAmount: new Prisma.Decimal(100),
})
const comercioEnLinea = async () => {
  const proveedor = await prisma.paymentProvider.findUniqueOrThrow({ where: { code: 'ANGELPAY' }, select: { id: true } })
  return prisma.ecommerceMerchant.create({
    data: {
      venueId: f.venueId,
      businessName: 'Tienda en línea',
      contactEmail: `${unico()}@example.test`,
      publicKey: `pk_test_${unico()}`,
      secretKeyHash: `hash-${randomUUID()}`,
      providerId: proveedor.id,
      providerCredentials: {},
    },
    select: { id: true },
  })
}

/** 409 con el mensaje de soporte, la sucursal sigue vendiendo y el detalle dice qué encontró. */
const yaVendio = async (intento: Promise<unknown>, encontro?: string, message = MENSAJE) => {
  const error = await intento.then(
    () => null,
    (e: unknown) => e,
  )
  expect(error).toBeInstanceOf(AppError)
  expect(error).toMatchObject({ statusCode: 409, code: 'VENUE_ALREADY_SOLD', message })
  if (encontro) expect((error as AppError).details).toMatchObject({ actividad: expect.arrayContaining([encontro]) })
  expect(await sucursal()).toMatchObject({ salesEnabled: true, operationalRole: 'STORE' })
  return error as AppError
}
const encargo = async () => {
  const cliente = await prisma.customer.create({ data: { venueId: f.venueId, firstName: 'Clienta' }, select: { id: true } })
  await prisma.workOrder.create({
    data: {
      venueId: f.venueId,
      number: 1,
      customerId: cliente.id,
      customerName: 'Clienta',
      publicToken: randomUUID(),
      altaKey: randomUUID(),
      ivaTratamiento: 'IVA_16',
    },
  })
}
const pausa = (ms: number) => new Promise(r => setTimeout(r, ms))
const senal = () => {
  let dar!: () => void
  const llega = new Promise<void>(r => (dar = r))
  return { dar, llega }
}

/** Una por cada tabla que cuenta como «ya vendió»: siembra UNA fila de esa tabla en la sucursal sin estrenar. */
const actividades: Array<[string, () => Promise<unknown>]> = [
  // Aunque sea de otro sistema y esté cancelada: ya hubo venta.
  ['Order', () => venta({ originSystem: 'DELIVERY_PLATFORM', status: 'CANCELLED' })],
  [
    'Payment',
    async () => {
      // Un cobro de esta sucursal cuya cuenta vive en otra (la tabla se prueba sola: un cobro siempre trae su cuenta).
      const { id } = await prisma.order.create({
        data: { venueId: otraSucursal, orderNumber: `sinestrenar-${unico()}`, subtotal: 100, taxAmount: 0, total: 100 },
        select: { id: true },
      })
      await prisma.payment.create({ data: datosDeCobro(id) })
    },
  ],
  [
    'Shift',
    () =>
      prisma.shift.create({
        data: { venueId: f.venueId, staffId: f.staffId, startTime: new Date(), endTime: new Date(), status: 'CLOSED' },
      }),
  ],
  [
    'CashDrawerSession',
    () =>
      prisma.cashDrawerSession.create({
        data: {
          venueId: f.venueId,
          openedByStaffId: f.staffId,
          openedByName: 'Cajera',
          startingAmount: new Prisma.Decimal(0),
          status: 'CLOSED',
        },
      }),
  ],
  [
    'CreditPackPurchase',
    async () => {
      const cliente = await prisma.customer.create({ data: { venueId: f.venueId, firstName: 'Clienta' }, select: { id: true } })
      const paquete = await prisma.creditPack.create({
        data: { venueId: f.venueId, name: 'Paquete', price: new Prisma.Decimal(500) },
        select: { id: true },
      })
      await prisma.creditPackPurchase.create({
        data: { venueId: f.venueId, customerId: cliente.id, creditPackId: paquete.id, amountPaid: new Prisma.Decimal(500) },
      })
    },
  ],
  [
    'Terminal',
    // Una terminal de COBRO cuenta aunque ya esté retirada.
    () =>
      prisma.terminal.create({
        data: { venueId: f.venueId, name: 'Terminal de cobro', serialNumber: `TPV-${unico()}`, type: 'TPV_ANDROID', status: 'RETIRED' },
      }),
  ],
  [
    'GiftCard',
    () =>
      prisma.giftCard.create({
        data: {
          venueId: f.venueId,
          organizationId: orgId,
          codeHash: `h-${randomUUID()}`,
          codeEnc: 'enc',
          codeLast4: '1234',
          pageToken: `t-${randomUUID()}`,
          initialAmount: new Prisma.Decimal(300),
          balance: new Prisma.Decimal(300),
          termsVersion: 'v1',
          deliveryChannel: 'PRINTED',
        },
      }),
  ],
  [
    'PaymentLink',
    async () => {
      const comercio = await comercioEnLinea()
      await prisma.paymentLink.create({
        data: {
          shortCode: unico().slice(0, 8),
          venueId: f.venueId,
          ecommerceMerchantId: comercio.id,
          createdById: f.staffId,
          title: 'Liga',
          amountType: 'FIXED',
          amount: new Prisma.Decimal(100),
        },
      })
    },
  ],
  [
    'CheckoutSession',
    async () => {
      const comercio = await comercioEnLinea()
      await prisma.checkoutSession.create({
        data: {
          sessionId: `cs_test_${unico()}`,
          ecommerceMerchantId: comercio.id,
          amount: new Prisma.Decimal(100),
          expiresAt: new Date(Date.now() + 86_400_000),
        },
      })
    },
  ],
  [
    'OnlineOrderCharge',
    async () => {
      const comercio = await comercioEnLinea()
      await prisma.onlineOrderCharge.create({
        data: {
          venueId: f.venueId,
          ecommerceMerchantId: comercio.id,
          idempotencyKey: unico(),
          trackingToken: `tk-${randomUUID()}`,
          customerPhone: '5550000002',
          request: {},
          requestHash: 'hash',
          checkoutExpiresAt: new Date(Date.now() + 900_000),
          amount: new Prisma.Decimal(100),
          platformFeeBps: 0,
          applicationFeeCents: 0,
          merchantSnapshot: {},
        },
      })
    },
  ],
  [
    'ReservationCheckout',
    async () => {
      const comercio = await comercioEnLinea()
      await prisma.reservationCheckout.create({
        data: {
          venueId: f.venueId,
          reservationId: `res-${unico()}`,
          confirmationCode: unico(),
          cancelSecret: randomUUID(),
          solicitud: {},
          bloqueAceptado: {},
          depositAmount: new Prisma.Decimal(100),
          ecommerceMerchantId: comercio.id,
          expiresAt: new Date(Date.now() + 900_000),
        },
      })
    },
  ],
  ['Reservation', () => reserva({ depositAmount: new Prisma.Decimal(100), depositStatus: 'PAID', depositPaidAt: new Date() })],
  [
    'AreaTicket',
    async () => {
      const area = await prisma.fulfillmentArea.create({ data: { venueId: f.venueId, name: 'Cremería' }, select: { id: true } })
      const terminal = await prisma.terminal.create({
        data: { venueId: otraSucursal, name: 'Movida', serialNumber: `MOV-${unico()}`, type: 'POS_ANDROID' },
        select: { id: true },
      })
      await prisma.areaTicket.create({
        data: {
          venueId: f.venueId,
          fulfillmentAreaId: area.id,
          fulfillmentModeSnapshot: 'HOLD_UNTIL_PAID',
          code: unico(),
          idempotencyKey: unico(),
          sourceTerminalId: terminal.id,
          subtotal: new Prisma.Decimal(100),
          taxAmount: new Prisma.Decimal(0),
          total: new Prisma.Decimal(100),
          pricingSnapshotHash: 'hash',
        },
      })
    },
  ],
  ['TerminalPaymentRequest', () => f.solicitud()],
  [
    'DeliveryChannelLink',
    () =>
      prisma.deliveryChannelLink.create({
        data: { venueId: f.venueId, provider: 'RAPPI', externalLocationId: `rappi-${unico()}`, webhookSecret: 'secreto' },
      }),
  ],
]

function reserva(over: Partial<Prisma.ReservationUncheckedCreateInput> = {}) {
  const inicio = new Date(Date.now() + 86_400_000)
  const fin = new Date(inicio.getTime() + 3_600_000)
  return prisma.reservation.create({
    data: { venueId: f.venueId, confirmationCode: unico(), startsAt: inicio, endsAt: fin, duration: 60, blockedEndsAt: fin, ...over },
  })
}

describe('Apagar las ventas sólo en una sucursal sin estrenar', () => {
  it('una sucursal sin estrenar se apaga', async () => {
    await apagar()
    expect((await sucursal()).salesEnabled).toBe(false)
  })

  it('una sucursal sin estrenar se vuelve almacén (con las ventas apagadas)', async () => {
    await updateVenue(orgId, f.venueId, { operationalRole: 'CEDIS' })
    expect(await sucursal()).toMatchObject({ operationalRole: 'CEDIS', salesEnabled: false, type: 'OTHER' })
  })

  it.each(actividades)('con una fila de %s no se apaga (409 y nada cambia)', async (tabla, sembrar) => {
    await sembrar()
    await yaVendio(apagar(), tabla)
  })

  // El almacén entra al POS para contar su inventario: su tablet se da de alta sola, muchas veces antes de marcarlo almacén.
  it.each(['POS_ANDROID', 'POS_IOS', 'POS_DESKTOP', 'PRINTER_RECEIPT', 'PRINTER_KITCHEN', 'KDS'] as const)(
    'un aparato que no cobra con tarjeta (%s) no cuenta como venta',
    async type => {
      await prisma.terminal.create({ data: { venueId: f.venueId, name: 'Aparato', serialNumber: `AP-${unico()}`, type } })
      await apagar()
      expect((await sucursal()).salesEnabled).toBe(false)
    },
  )

  it('Codex r15: una terminal de cobro reclasificada a impresora conserva su comercio y sigue contando', async () => {
    await prisma.terminal.create({
      data: {
        venueId: f.venueId,
        name: 'Era de cobro',
        serialNumber: `REC-${unico()}`,
        type: 'PRINTER_RECEIPT',
        assignedMerchantIds: ['comercio'],
      },
    })
    await yaVendio(apagar(), 'Terminal')
  })

  it('con sólo un encargo no se apaga, y el mensaje habla de encargos', async () => {
    await encargo()
    const error = await yaVendio(apagar(), 'WorkOrder', MENSAJE_SOLO_ENCARGOS)
    expect(error.details).toEqual({ actividad: ['WorkOrder'] })
  })

  it('con un encargo y además una venta, el mensaje es el de siempre', async () => {
    await encargo()
    await venta()
    await yaVendio(apagar(), 'WorkOrder')
  })

  it('una reserva sin depósito no cuenta como venta', async () => {
    await reserva()
    await apagar()
    expect((await sucursal()).salesEnabled).toBe(false)
  })

  it('volverla almacén con una venta da el 409 y no cambia su papel ni su tipo', async () => {
    await venta()
    await yaVendio(updateVenue(orgId, f.venueId, { operationalRole: 'CEDIS' }), 'Order')
    expect((await sucursal()).type).toBe('RESTAURANT')
  })

  it('el 409 deshace también los otros campos del mismo guardado', async () => {
    await venta()
    await yaVendio(apagar({ name: 'Otro nombre' }))
    expect((await sucursal()).name).toBe(f.fixture)
  })

  it('prender no pide nada (aunque ya haya vendido)', async () => {
    await venta()
    await prisma.venue.update({ where: { id: f.venueId }, data: { salesEnabled: false } })
    await updateVenue(orgId, f.venueId, { salesEnabled: true })
    expect((await sucursal()).salesEnabled).toBe(true)
  })

  it('guardar otro campo de una sucursal ya apagada no pide nada (un almacén con ventas viejas se puede editar)', async () => {
    const { id } = await venta({ status: 'COMPLETED', paymentStatus: 'PAID' })
    await prisma.payment.create({ data: datosDeCobro(id) })
    await prisma.venue.update({ where: { id: f.venueId }, data: { salesEnabled: false, operationalRole: 'CEDIS' } })
    await updateVenue(orgId, f.venueId, { name: 'Almacén norte' })
    expect(await sucursal()).toMatchObject({ name: 'Almacén norte', salesEnabled: false })
  })

  it('apagar mientras se guarda la primera venta espera a que termine y luego se niega por esa venta', async () => {
    const soltar = senal()
    const insertado = senal()
    const primeraVenta = prisma.$transaction(
      async tx => {
        const orden = await tx.order.create({
          data: {
            venueId: f.venueId,
            orderNumber: `sinestrenar-${unico()}`,
            type: 'TAKEOUT',
            source: 'TPV',
            status: 'COMPLETED',
            paymentStatus: 'PAID',
            subtotal: new Prisma.Decimal(100),
            taxAmount: new Prisma.Decimal(0),
            total: new Prisma.Decimal(100),
            createdById: f.staffId,
          },
          select: { id: true },
        })
        await tx.payment.create({ data: datosDeCobro(orden.id) })
        insertado.dar()
        await soltar.llega
      },
      { timeout: 20_000 },
    )
    await insertado.llega
    let termino = false
    const apagado = apagar({ name: 'Otro nombre' }).then(
      () => {
        termino = true
        return null
      },
      (e: unknown) => {
        termino = true
        return e
      },
    )
    await pausa(600)
    expect(termino).toBe(false)

    soltar.dar()
    await primeraVenta
    const error = await apagado
    expect(error).toMatchObject({ statusCode: 409, code: 'VENUE_ALREADY_SOLD' })
    expect(await sucursal()).toMatchObject({ salesEnabled: true, name: f.fixture })
  })

  /**
   * Codex r13 #4: dos guardados cruzados. `otroGuardado` toma la fila de la sucursal, deja que `updateVenue` arranque con lo de antes
   * (ya leyó la sucursal fuera del candado) y escribe lo suyo como si fuera el otro DUEÑO; al confirmar, `updateVenue` sigue.
   */
  const cruzado = async (enVuelo: () => Promise<unknown>, otroGuardado: Prisma.VenueUncheckedUpdateInput) => {
    const tomada = senal()
    const soltar = senal()
    const otro = prisma.$transaction(
      async tx => {
        await tx.$queryRaw`SELECT id FROM "Venue" WHERE id = ${f.venueId} FOR UPDATE`
        tomada.dar()
        await soltar.llega
        await tx.venue.update({ where: { id: f.venueId }, data: otroGuardado })
      },
      { timeout: 20_000 },
    )
    await tomada.llega
    const resultado = enVuelo().then(
      () => null,
      (e: unknown) => e,
    )
    await pausa(600)
    soltar.dar()
    await otro
    return resultado
  }

  it('r13 #4: prender las ventas mientras otro DUEÑO la vuelve almacén deja un almacén apagado (no un CEDIS vendiendo)', async () => {
    await prisma.venue.update({ where: { id: f.venueId }, data: { salesEnabled: false } })
    const error = await cruzado(() => updateVenue(orgId, f.venueId, { salesEnabled: true }), {
      operationalRole: 'CEDIS',
      type: 'OTHER',
      salesEnabled: false,
    })
    expect(error).toBeNull()
    expect(await sucursal()).toMatchObject({ operationalRole: 'CEDIS', salesEnabled: false, type: 'OTHER' })
  })

  it('r13 #4: volverla almacén mientras otro DUEÑO prende las ventas revisa con lo vigente (ya vendió → 409, nada cambia)', async () => {
    await venta()
    await prisma.venue.update({ where: { id: f.venueId }, data: { salesEnabled: false } })
    const error = await cruzado(() => updateVenue(orgId, f.venueId, { operationalRole: 'CEDIS' }), { salesEnabled: true })
    expect(error).toMatchObject({ statusCode: 409, code: 'VENUE_ALREADY_SOLD' })
    expect(await sucursal()).toMatchObject({ operationalRole: 'STORE', salesEnabled: true })
  })
})
