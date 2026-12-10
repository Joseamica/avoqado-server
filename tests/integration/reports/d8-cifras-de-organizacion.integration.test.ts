/**
 * hz:0fa69c17:D8 · Postgres real. Los conteos del panel de organización: una cuenta cancelada no es una orden, una devolución no es
 * una transacción y «Personal» es la gente que sigue ahí, una vez cada quien.
 */
import prisma from '@/utils/prismaClient'
import {
  getEnhancedOrganizationOverview,
  getOrganizationOverview,
  getOrganizationStats,
  getOrganizationVenues,
  getRevenueTrends,
  getVenueBenchmarks,
} from '@/services/organization/organization.service'
import { crearNegocio, type NegocioDePrueba } from '../product-variants/fixtures'

let n: NegocioDePrueba
let venueB: string
const personas: string[] = []
let sequence = 0

async function persona(nombre: string) {
  const { id } = await prisma.staff.create({
    data: { firstName: nombre, lastName: 'D8', email: `d8-${nombre}-${n.venueId}@example.test` },
    select: { id: true },
  })
  personas.push(id)
  return id
}

type Cobro = { amount: number; type: 'REGULAR' | 'REFUND' | null }

async function cuenta(status: 'COMPLETED' | 'PENDING' | 'CANCELLED' | 'DELETED', cobros: Cobro[] = []) {
  await prisma.order.create({
    data: {
      venueId: n.venueId,
      orderNumber: `D8-${++sequence}-${n.venueId}`,
      createdById: n.staffId,
      contratoDePrecio: 'IVA_INCLUIDO',
      status,
      subtotal: 100,
      taxAmount: 0,
      total: 100,
      payments: {
        create: cobros.map(c => ({
          venueId: n.venueId,
          processedById: n.staffId,
          amount: c.amount,
          method: 'CASH' as const,
          status: 'COMPLETED' as const,
          type: c.type,
          feePercentage: 0,
          feeAmount: 0,
          netAmount: c.amount,
        })),
      },
    },
  })
}

beforeAll(async () => {
  n = await crearNegocio('d8-cifras')
  venueB = (
    await prisma.venue.create({
      data: { organizationId: n.organizationId, name: 'Sucursal B', slug: `d8-b-${n.venueId}` },
      select: { id: true },
    })
  ).id

  const [enDos, enUna, baja, soporte, cuentaApagada] = [
    await persona('dos'),
    await persona('una'),
    await persona('baja'),
    await persona('soporte'),
    await persona('apagada'),
  ]
  await prisma.staff.update({ where: { id: cuentaApagada }, data: { active: false } })
  for (const staffId of personas) await prisma.staffOrganization.create({ data: { staffId, organizationId: n.organizationId } })
  await prisma.staffVenue.createMany({
    data: [
      { staffId: enDos, venueId: n.venueId, role: 'MANAGER' },
      { staffId: enDos, venueId: venueB, role: 'MANAGER' },
      { staffId: enUna, venueId: n.venueId, role: 'CASHIER' },
      { staffId: baja, venueId: n.venueId, role: 'CASHIER', active: false },
      { staffId: soporte, venueId: n.venueId, role: 'SUPERADMIN' },
      { staffId: cuentaApagada, venueId: n.venueId, role: 'CASHIER' },
    ],
  })

  await cuenta('COMPLETED', [
    { amount: 100, type: 'REGULAR' },
    { amount: -30, type: 'REFUND' },
  ])
  await cuenta('PENDING', [{ amount: 20, type: null }]) // cobro viejo sin tipo: sí es una transacción
  await cuenta('CANCELLED')
  await cuenta('DELETED')
})

afterAll(async () => {
  if (!n?.venueId) return
  try {
    await prisma.order.deleteMany({ where: { venue: { organizationId: n.organizationId } } })
    if (venueB) await prisma.venue.delete({ where: { id: venueB } })
    await prisma.staff.deleteMany({ where: { id: { in: personas } } })
    await n.limpiar()
  } finally {
    await prisma.$disconnect()
  }
})

// Lo cobrado sigue neto de devoluciones (100 − 30 + 20); lo que cambia son los CONTEOS.
const SUCURSAL_A = { revenue: 90, orderCount: 2, paymentCount: 2, staffCount: 2 }
const SUCURSAL_B = { revenue: 0, orderCount: 0, paymentCount: 0, staffCount: 1 }

describe('hz:0fa69c17:D8 · conteos del panel de organización', () => {
  it('la lista de sucursales (Visión Global) no cuenta canceladas, devoluciones, bajas ni soporte', async () => {
    const lista = await getOrganizationVenues(n.organizationId)
    expect(lista.find(v => v.id === n.venueId)?.metrics).toMatchObject(SUCURSAL_A)
    expect(lista.find(v => v.id === venueB)?.metrics).toMatchObject(SUCURSAL_B)
  })

  it('el total de personal cuenta a cada persona una sola vez', async () => {
    expect((await getOrganizationStats(n.organizationId)).staffCount).toBe(2)
  })

  it.each([
    ['resumen', getOrganizationOverview],
    ['resumen comparado', getEnhancedOrganizationOverview],
  ])('el %s usa la misma regla en la cabecera y por sucursal', async (_nombre, leer) => {
    const r = await leer(n.organizationId)
    expect(r).toMatchObject({ totalRevenue: 90, totalOrders: 2, totalPayments: 2, totalStaff: 2 })
    expect(r.venues.find(v => v.id === n.venueId)).toMatchObject(SUCURSAL_A)
    expect(r.venues.find(v => v.id === venueB)).toMatchObject(SUCURSAL_B)
  })

  it('el comparativo entre sucursales cuenta igual', async () => {
    const r = await getVenueBenchmarks(n.organizationId)
    expect(r.venues.find(v => v.id === n.venueId)?.metrics).toMatchObject({ revenue: 90, orders: 2, payments: 2 })
    expect(r.averages).toMatchObject({ orders: 1, payments: 1 })
  })

  it('la gráfica de tendencia tampoco cuenta canceladas', async () => {
    const r = await getRevenueTrends(n.organizationId)
    expect(r.currentPeriod.totals).toMatchObject({ revenue: 90, orders: 2 })
  })
})
