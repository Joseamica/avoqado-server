/**
 * «Gráficas (Home)»: las tarjetas que salían siempre en 0 (tablero hz:117e7d39:D1), contra Postgres REAL.
 * Órdenes = cuentas con un cobro del periodo (reglas de los cobros del Inicio); lo que no tiene dato sale `null` («—»).
 *
 *   npx jest --selectProjects integration --testPathPattern indicadores-del-tablero   (por avq-verify: corre en la nube)
 */
import prisma from '@/utils/prismaClient'
import { getExtendedMetrics } from '@/services/dashboard/generalStats.dashboard.service'
import { getIndicadoresDelTablero } from '@/services/dashboard/indicadoresDelTablero.service'

jest.setTimeout(60000)

const TZ = 'America/Mexico_City'
// El 10 de junio de 2025 en la Ciudad de México.
const FROM = new Date('2025-06-10T06:00:00.000Z')
const TO = new Date('2025-06-11T05:59:59.999Z')
const DENTRO = new Date('2025-06-10T18:00:00.000Z')
const AYER = new Date('2025-06-09T18:00:00.000Z')
const s = `indicadores-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`

let orgId: string
let venueId: string
let otroVenueId: string
let vacioId: string
let staffId: string
let ana: string
let beto: string
let carla: string
let seq = 0

type Pago = { amount: number; type?: 'REGULAR' | 'REFUND' | null; at?: Date }
async function cuenta(c: {
  venue?: string
  piezas?: number[]
  covers?: number | null
  cliente?: string
  agregados?: string[]
  status?: 'COMPLETED' | 'CANCELLED'
  pagos: Pago[]
}) {
  seq += 1
  const v = c.venue ?? venueId
  const order = await prisma.order.create({
    data: {
      venueId: v,
      orderNumber: `IND-${seq}-${s}`,
      createdAt: DENTRO,
      subtotal: 100,
      taxAmount: 0,
      total: 100,
      covers: c.covers ?? null,
      customerId: c.cliente,
      status: c.status ?? 'COMPLETED',
      paymentStatus: 'PAID',
    },
    select: { id: true },
  })
  for (const q of c.piezas ?? []) {
    await prisma.orderItem.create({
      data: { orderId: order.id, productName: `P-${seq}`, quantity: q, unitPrice: 10, taxAmount: 0, total: 10 * q },
    })
  }
  for (const id of c.agregados ?? []) await prisma.orderCustomer.create({ data: { orderId: order.id, customerId: id } })
  for (const p of c.pagos) {
    await prisma.payment.create({
      data: {
        venueId: v,
        orderId: order.id,
        amount: p.amount,
        tipAmount: 0,
        method: 'CASH',
        status: 'COMPLETED',
        type: p.type === undefined ? 'REGULAR' : p.type,
        feePercentage: 0,
        feeAmount: 0,
        netAmount: p.amount,
        createdAt: p.at ?? DENTRO,
      },
    })
  }
  return order.id
}

async function checada(t: { venue?: string; entra: string; sale?: string; horas?: number; descanso?: number }) {
  await prisma.timeEntry.create({
    data: {
      staffId,
      venueId: t.venue ?? venueId,
      clockInTime: new Date(t.entra),
      clockOutTime: t.sale ? new Date(t.sale) : null,
      totalHours: t.horas,
      breakMinutes: t.descanso ?? 0,
      status: t.sale ? 'CLOCKED_OUT' : 'CLOCKED_IN',
    },
  })
}

async function reserva(status: 'CONFIRMED' | 'NO_SHOW' | 'CANCELLED' | 'COMPLETED', at: Date = DENTRO, venue: string = venueId) {
  seq += 1
  await prisma.reservation.create({
    data: {
      venueId: venue,
      confirmationCode: `IND-${seq}-${s}`.slice(0, 40),
      status,
      startsAt: at,
      endsAt: new Date(at.getTime() + 60 * 60 * 1000),
      duration: 60,
      blockedEndsAt: new Date(at.getTime() + 60 * 60 * 1000),
      partySize: 2,
    },
  })
}

beforeAll(async () => {
  orgId = (await prisma.organization.create({ data: { name: `Ind ${s}`, email: `ind-${s}@example.com`, phone: '5555555555' } })).id
  const nuevo = async (n: string) =>
    (
      await prisma.venue.create({
        data: { organizationId: orgId, name: `${n} ${s}`, slug: `${n}-${s}`, timezone: TZ, seatCapExempt: true },
      })
    ).id
  venueId = await nuevo('ind')
  otroVenueId = await nuevo('ind-otro')
  vacioId = await nuevo('ind-vacio')
  staffId = (await prisma.staff.create({ data: { email: `ind-${s}@example.test`, firstName: 'Ind', lastName: 'Prueba' } })).id
  const cliente = async (nombre: string) => (await prisma.customer.create({ data: { venueId, firstName: nombre } })).id
  ana = await cliente('Ana')
  beto = await cliente('Beto')
  carla = await cliente('Carla')

  // Cuentas que SÍ cuentan: 4 órdenes, 8 piezas, clientes Ana y Beto, comensales 4 y 2.
  await cuenta({ piezas: [2, 1], covers: 4, cliente: ana, pagos: [{ amount: 300 }] })
  await cuenta({ piezas: [1], cliente: ana, agregados: [ana, beto], pagos: [{ amount: 200 }] })
  await cuenta({ piezas: [2], covers: 2, pagos: [{ amount: 100 }, { amount: 100 }] }) // dos cobros: una sola orden
  await cuenta({ piezas: [2], covers: 0, pagos: [{ amount: 50, type: null }] }) // tipo vacío = venta, como en el Resumen

  // Cuentas que NO cuentan.
  await cuenta({ piezas: [5], covers: 9, cliente: carla, status: 'CANCELLED', pagos: [{ amount: 80 }] })
  await cuenta({
    piezas: [5],
    covers: 9,
    cliente: carla,
    pagos: [
      { amount: 90, at: AYER },
      { amount: 90, type: 'REFUND' },
    ],
  }) // cobrada ayer, devuelta hoy
  await cuenta({ venue: otroVenueId, piezas: [5], covers: 9, pagos: [{ amount: 70 }] })

  // Checadas: 8 h + 4 h (sin total guardado: 4.5 h menos 30 min de descanso) + una abierta desde las 20:00.
  await checada({ entra: '2025-06-10T14:00:00.000Z', sale: '2025-06-10T22:00:00.000Z', horas: 8 })
  await checada({ entra: '2025-06-10T15:00:00.000Z', sale: '2025-06-10T19:30:00.000Z', descanso: 30 })
  await checada({ entra: '2025-06-11T02:00:00.000Z' })
  await checada({ entra: '2025-06-09T14:00:00.000Z', sale: '2025-06-09T22:00:00.000Z', horas: 8 }) // ayer
  await checada({ venue: otroVenueId, entra: '2025-06-10T14:00:00.000Z', sale: '2025-06-10T22:00:00.000Z', horas: 8 })

  // Reservas del día por la fecha de la cita: 4, una de cada estado; más una de ayer y una de otro negocio.
  for (const estado of ['CONFIRMED', 'NO_SHOW', 'CANCELLED', 'COMPLETED'] as const) await reserva(estado)
  await reserva('NO_SHOW', AYER)
  await reserva('NO_SHOW', DENTRO, otroVenueId)
})

afterAll(async () => {
  for (const v of [venueId, otroVenueId, vacioId]) {
    if (!v) continue
    await prisma.reservation.deleteMany({ where: { venueId: v } })
    await prisma.timeEntry.deleteMany({ where: { venueId: v } })
    await prisma.payment.deleteMany({ where: { venueId: v } })
    await prisma.orderCustomer.deleteMany({ where: { order: { venueId: v } } })
    await prisma.orderItem.deleteMany({ where: { order: { venueId: v } } })
    await prisma.order.deleteMany({ where: { venueId: v } })
    await prisma.customer.deleteMany({ where: { venueId: v } })
    await prisma.venue.deleteMany({ where: { id: v } })
  }
  if (staffId) await prisma.staff.deleteMany({ where: { id: staffId } })
  if (orgId) await prisma.organization.deleteMany({ where: { id: orgId } })
})

describe('Gráficas (Home) · indicadores del periodo (hz:117e7d39:D1)', () => {
  const AHORA_DENTRO = new Date('2025-06-11T04:30:00.000Z') // la checada abierta lleva 2.5 h

  it('órdenes = cuentas cobradas del periodo: sin canceladas, sin devoluciones, sin otros días ni otros negocios', async () => {
    const { orderStats } = await getIndicadoresDelTablero(venueId, FROM, TO, AHORA_DENTRO)
    expect(orderStats).toEqual({ totalOrders: 4, avgItemsPerOrder: 2, uniqueCustomers: 2, avgCovers: 3 })
  })

  it('horas = checadas que entran en el periodo; la abierta cuenta hasta ahora, y el descanso se resta', async () => {
    const { laborStats } = await getIndicadoresDelTablero(venueId, FROM, TO, AHORA_DENTRO)
    expect(laborStats).toEqual({ totalLaborHours: 14.5, timeEntries: 3 })
  })

  it('con el periodo ya pasado, la checada abierta cuenta sólo hasta su fin', async () => {
    const { laborStats } = await getIndicadoresDelTablero(venueId, FROM, TO, new Date('2025-06-20T00:00:00.000Z'))
    expect(laborStats.totalLaborHours).toBe(16)
  })

  it('reservas por la fecha de la cita, como la pantalla Reservaciones: 25 % no-show y 25 % canceladas', async () => {
    const { reservationStats } = await getIndicadoresDelTablero(venueId, FROM, TO, AHORA_DENTRO)
    expect(reservationStats).toEqual({ total: 4, noShowRate: 25, cancellationRate: 25 })
  })

  it('sin datos: los conteos son 0 y lo que no se puede calcular es null («—»), nunca 0', async () => {
    expect(await getIndicadoresDelTablero(vacioId, FROM, TO, AHORA_DENTRO)).toEqual({
      orderStats: { totalOrders: 0, avgItemsPerOrder: null, uniqueCustomers: 0, avgCovers: null },
      laborStats: { totalLaborHours: null, timeEntries: 0 },
      reservationStats: { total: 0, noShowRate: null, cancellationRate: null },
    })
  })

  it('la ruta de métricas que ya usa el panel lo entrega como «indicadores»', async () => {
    const r: any = await getExtendedMetrics(venueId, 'indicadores', { fromDate: FROM.toISOString(), toDate: TO.toISOString() })
    expect(r.orderStats.totalOrders).toBe(4)
    expect(r.reservationStats.total).toBe(4)
  })

  it('regresión: las métricas de siempre siguen respondiendo y un tipo desconocido sigue siendo 404', async () => {
    const r: any = await getExtendedMetrics(venueId, 'staff-efficiency', { fromDate: FROM.toISOString(), toDate: TO.toISOString() })
    expect(r).toHaveProperty('staffPerformance')
    await expect(getExtendedMetrics(venueId, 'no-existe', {})).rejects.toThrow(/not found/)
  })
})
