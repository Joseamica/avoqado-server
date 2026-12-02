/**
 * «Gráficas (Home)»: las tarjetas que salían siempre en 0 (tablero hz:117e7d39:D1), contra Postgres REAL.
 * Órdenes = cuentas cobradas con un cobro del periodo (reglas de las «Transacciones» de la misma pantalla); lo que no tiene dato
 * sale `null` («—»). Casos de Codex r1: #1 permiso de Asistencia, #4 abono y tipo vacío, #5 renglón retirado, #6 comensal de
 * mostrador, #7 descansos y checadas rechazadas.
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
const AHORA_DENTRO = new Date('2025-06-11T04:30:00.000Z')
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
  mesa?: boolean
  piezas?: number[]
  retiradas?: number[]
  covers?: number | null
  cliente?: string
  agregados?: string[]
  status?: 'COMPLETED' | 'CANCELLED'
  paymentStatus?: 'PAID' | 'PARTIAL'
  pagos: Pago[]
}) {
  seq += 1
  const v = c.venue ?? venueId
  const tableId = c.mesa
    ? (await prisma.table.create({ data: { venueId: v, number: `M${seq}`, capacity: 4, qrCode: `qr-${s}-${seq}` } })).id
    : null
  const order = await prisma.order.create({
    data: {
      venueId: v,
      orderNumber: `IND-${seq}-${s}`,
      createdAt: DENTRO,
      tableId,
      subtotal: 100,
      taxAmount: 0,
      total: 100,
      covers: c.covers ?? null,
      customerId: c.cliente,
      status: c.status ?? 'COMPLETED',
      paymentStatus: c.paymentStatus ?? 'PAID',
    },
    select: { id: true },
  })
  const renglon = (q: number, removedAt: Date | null) =>
    prisma.orderItem.create({
      data: { orderId: order.id, productName: `P-${seq}`, quantity: q, unitPrice: 10, taxAmount: 0, total: 10 * q, removedAt },
    })
  for (const q of c.piezas ?? []) await renglon(q, null)
  for (const q of c.retiradas ?? []) await renglon(q, DENTRO)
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

async function checada(t: {
  venue?: string
  entra: string
  sale?: string
  horas?: number
  descanso?: number
  descansos?: Array<[string, string | null]>
  rechazada?: boolean
}) {
  const entrada = await prisma.timeEntry.create({
    data: {
      staffId,
      venueId: t.venue ?? venueId,
      clockInTime: new Date(t.entra),
      clockOutTime: t.sale ? new Date(t.sale) : null,
      totalHours: t.horas,
      breakMinutes: t.descanso ?? 0,
      status: t.sale ? 'CLOCKED_OUT' : 'CLOCKED_IN',
      ...(t.rechazada ? { validationStatus: 'REJECTED' as const } : {}),
    },
  })
  for (const [inicio, fin] of t.descansos ?? []) {
    await prisma.timeEntryBreak.create({
      data: { timeEntryId: entrada.id, startTime: new Date(inicio), endTime: fin ? new Date(fin) : null },
    })
  }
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

  // Cuentas que SÍ cuentan: 3 órdenes, 6 piezas, clientes Ana y Beto, comensales de MESA 4 y 2.
  await cuenta({ mesa: true, piezas: [2, 1], retiradas: [5], covers: 4, cliente: ana, pagos: [{ amount: 300 }] }) // el retirado no cuenta
  await cuenta({ piezas: [1], covers: 1, cliente: ana, agregados: [ana, beto], pagos: [{ amount: 200 }] }) // mostrador: su «1» no es comensal
  await cuenta({ mesa: true, piezas: [2], covers: 2, pagos: [{ amount: 100 }, { amount: 100 }] }) // dos cobros: una sola orden

  // Cuentas que NO cuentan.
  await cuenta({ mesa: true, piezas: [9], covers: 9, cliente: carla, status: 'CANCELLED', pagos: [{ amount: 80 }] })
  await cuenta({
    mesa: true,
    piezas: [9],
    covers: 9,
    cliente: carla,
    pagos: [
      { amount: 90, at: AYER },
      { amount: 90, type: 'REFUND' },
    ],
  })
  await cuenta({ mesa: true, piezas: [9], covers: 9, cliente: carla, pagos: [{ amount: 100, type: null }] }) // «Transacciones» tampoco lo cuenta
  await cuenta({ mesa: true, piezas: [9], covers: 9, cliente: carla, paymentStatus: 'PARTIAL', pagos: [{ amount: 40 }] }) // abono: «Sin cobrar»
  await cuenta({ venue: otroVenueId, mesa: true, piezas: [9], covers: 9, pagos: [{ amount: 70 }] })

  // Checadas: 8 h + 4 h (sin total guardado: 4.5 h menos 30 min) + una abierta desde las 20:00 con un descanso cerrado de 30 min
  // y otro que sigue abierto desde las 22:15. Más una rechazada, una de ayer y una de otro negocio.
  await checada({ entra: '2025-06-10T14:00:00.000Z', sale: '2025-06-10T22:00:00.000Z', horas: 8 })
  await checada({ entra: '2025-06-10T15:00:00.000Z', sale: '2025-06-10T19:30:00.000Z', descanso: 30 })
  await checada({
    entra: '2025-06-11T02:00:00.000Z',
    descansos: [
      ['2025-06-11T03:00:00.000Z', '2025-06-11T03:30:00.000Z'],
      ['2025-06-11T04:15:00.000Z', null],
    ],
  })
  await checada({ entra: '2025-06-10T14:00:00.000Z', sale: '2025-06-10T22:00:00.000Z', horas: 8, rechazada: true })
  await checada({ entra: '2025-06-09T14:00:00.000Z', sale: '2025-06-09T22:00:00.000Z', horas: 8 })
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
    await prisma.timeEntryBreak.deleteMany({ where: { timeEntry: { venueId: v } } })
    await prisma.timeEntry.deleteMany({ where: { venueId: v } })
    await prisma.payment.deleteMany({ where: { venueId: v } })
    await prisma.orderCustomer.deleteMany({ where: { order: { venueId: v } } })
    await prisma.orderItem.deleteMany({ where: { order: { venueId: v } } })
    await prisma.order.deleteMany({ where: { venueId: v } })
    await prisma.table.deleteMany({ where: { venueId: v } })
    await prisma.customer.deleteMany({ where: { venueId: v } })
    await prisma.venue.deleteMany({ where: { id: v } })
  }
  if (staffId) await prisma.staff.deleteMany({ where: { id: staffId } })
  if (orgId) await prisma.organization.deleteMany({ where: { id: orgId } })
})

describe('Gráficas (Home) · indicadores del periodo (hz:117e7d39:D1)', () => {
  const leer = (venue: string, o: { conHoras?: boolean; ahora?: Date } = {}) =>
    getIndicadoresDelTablero(venue, FROM, TO, { conHoras: o.conHoras ?? true, ahora: o.ahora ?? AHORA_DENTRO })

  it('órdenes = cuentas cobradas con un cobro del periodo; piezas sin retirados; comensales sólo de mesa', async () => {
    const { orderStats } = await leer(venueId)
    expect(orderStats).toEqual({ totalOrders: 3, avgItemsPerOrder: 2, uniqueCustomers: 2, avgCovers: 3 })
  })

  it('horas: checadas no rechazadas; la abierta cuenta hasta ahora menos sus descansos, también el que sigue abierto', async () => {
    const { laborStats } = await leer(venueId)
    // 8 + 4 + (2.5 h − 30 min − 15 min del descanso abierto) = 13.75
    expect(laborStats).toEqual({ totalLaborHours: 13.75, timeEntries: 3 })
  })

  it('con el periodo ya pasado, la checada abierta y su descanso cuentan sólo hasta el fin del periodo', async () => {
    const { laborStats } = await leer(venueId, { ahora: new Date('2025-06-20T00:00:00.000Z') })
    expect(laborStats?.totalLaborHours).toBe(13.75)
  })

  it('🔴 Codex r1 #1: sin permiso de Asistencia no hay horas (ni siquiera se consultan)', async () => {
    const { laborStats, orderStats } = await leer(venueId, { conHoras: false })
    expect(laborStats).toBeNull()
    expect(orderStats.totalOrders).toBe(3)
  })

  it('reservas por la fecha de la cita, como la pantalla Reservaciones: 25 % no-show y 25 % canceladas', async () => {
    const { reservationStats } = await leer(venueId)
    expect(reservationStats).toEqual({ total: 4, noShowRate: 25, cancellationRate: 25 })
  })

  it('sin datos: los conteos son 0 y lo que no se puede calcular es null («—»), nunca 0', async () => {
    expect(await leer(vacioId)).toEqual({
      orderStats: { totalOrders: 0, avgItemsPerOrder: null, uniqueCustomers: 0, avgCovers: null },
      laborStats: { totalLaborHours: null, timeEntries: 0 },
      reservationStats: { total: 0, noShowRate: null, cancellationRate: null },
    })
  })

  it('la ruta de métricas lo entrega como «indicadores»; sin decir el permiso, sin horas (falla cerrado)', async () => {
    const rango = { fromDate: FROM.toISOString(), toDate: TO.toISOString() }
    const sinPermiso: any = await getExtendedMetrics(venueId, 'indicadores', rango)
    expect(sinPermiso.orderStats.totalOrders).toBe(3)
    expect(sinPermiso.laborStats).toBeNull()
    const conPermiso: any = await getExtendedMetrics(venueId, 'indicadores', rango, { conHoras: true })
    expect(conPermiso.laborStats.timeEntries).toBe(3)
  })

  it('un rango al revés es 400, no un periodo vacío', async () => {
    await expect(getExtendedMetrics(venueId, 'indicadores', { fromDate: TO.toISOString(), toDate: FROM.toISOString() })).rejects.toThrow(
      /fecha inicial/,
    )
  })

  it('regresión: las métricas de siempre siguen respondiendo y un tipo desconocido sigue siendo 404', async () => {
    const r: any = await getExtendedMetrics(venueId, 'staff-efficiency', { fromDate: FROM.toISOString(), toDate: TO.toISOString() })
    expect(r).toHaveProperty('staffPerformance')
    await expect(getExtendedMetrics(venueId, 'no-existe', {})).rejects.toThrow(/not found/)
  })
})
