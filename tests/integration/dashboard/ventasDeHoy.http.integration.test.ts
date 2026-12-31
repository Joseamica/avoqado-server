/**
 * hz:e255fb63:D1, fase 6 · Quien sólo tiene «Ver las ventas de hoy» recibe los mismos renglones que la dueña en «Formas de pago» con
 * «Hoy», y ningún otro día por ninguna ruta de ventas.
 */
import request from 'supertest'
import { StaffRole, type Prisma } from '@prisma/client'
import app from '@/app'
import { generateAccessToken } from '@/jwt.service'
import { finDelDiaDeNegocio, hoyDeNegocio, inicioDelDiaDeNegocio } from '@/utils/diaDeNegocio'
import prisma from '@/utils/prismaClient'

jest.setTimeout(120_000)
const TZ = 'America/Mexico_City'
const DIA = 86_400_000
const desde = inicioDelDiaDeNegocio(hoyDeNegocio(TZ), TZ)
const rango = { startDate: desde.toISOString(), endDate: finDelDiaDeNegocio(hoyDeNegocio(TZ), TZ).toISOString() }
let venueId: string
const token: Record<string, string> = {}

async function cobro(
  amount: number,
  tipAmount: number,
  method: Prisma.PaymentUncheckedCreateInput['method'],
  extra: Partial<Prisma.PaymentUncheckedCreateInput> = {},
  cuenta: Partial<Prisma.OrderUncheckedCreateInput> = {},
) {
  const createdAt = (extra.createdAt as Date) ?? desde
  const order = await prisma.order.create({
    data: {
      ...{ venueId, orderNumber: `VH-${Math.random()}`, createdAt, subtotal: Math.abs(amount), taxAmount: 0, total: Math.abs(amount) },
      ...{ status: 'COMPLETED', paymentStatus: 'PAID', remainingBalance: 0 },
      ...cuenta,
    },
  })
  return prisma.payment.create({
    data: {
      ...{ venueId, orderId: order.id, amount, tipAmount, method, status: 'COMPLETED', type: 'REGULAR', createdAt },
      ...{ feePercentage: 0, feeAmount: 30, netAmount: amount },
      ...extra,
    },
  })
}

beforeAll(async () => {
  const RUN = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
  const org = await prisma.organization.create({ data: { name: RUN, email: `o-${RUN}@x.test`, phone: '5500000000', seatCapExempt: true } })
  venueId = (
    await prisma.venue.create({
      data: { organizationId: org.id, name: RUN, slug: `vh-${RUN}`, seatCapExempt: true, status: 'TRIAL', timezone: TZ },
    })
  ).id
  for (const [quien, role, exactPermissions] of [
    ['duena', StaffRole.OWNER, null],
    ['encargado', StaffRole.CASHIER, ['home:read', 'sales:view-today']],
    ['mesero', StaffRole.WAITER, ['home:read']],
  ] as const) {
    const persona = await prisma.staff.create({
      data: {
        ...{ email: `${quien}-${RUN}@x.test`, firstName: quien, lastName: 'Prueba', emailVerified: true },
        organizations: { create: { organizationId: org.id, role: role === 'OWNER' ? 'OWNER' : 'MEMBER', isPrimary: true, isActive: true } },
        venues: { create: { venueId, role, active: true } },
      },
    })
    if (exactPermissions)
      await prisma.venueRolePermission.create({ data: { venueId, role, modifiedBy: persona.id, exactPermissions: [...exactPermissions] } })
    token[quien] = generateAccessToken(persona.id, org.id, venueId, role)
  }
  await cobro(1000, 100, 'CREDIT_CARD')
  await cobro(-1000, -100, 'CREDIT_CARD', { type: 'REFUND' }) // devuelta completa, con su propina
  await cobro(500, 0, 'CASH')
  await cobro(400, 0, 'CASH', {}, { status: 'CONFIRMED', paymentStatus: 'PARTIAL', total: 900, subtotal: 900, remainingBalance: 500 }) // abono
  await cobro(0, 0, 'CASH') // cortesía
  await cobro(777, 0, 'CASH', { createdAt: new Date(desde.getTime() - 1) }) // un instante antes de las 4:00: es de ayer
})

const pide = (quien: string, ruta: string, query: object = {}) =>
  request(app)
    .get(`/api/v1${ruta.replace(':v', venueId)}`)
    .query(query)
    .set('Authorization', `Bearer ${token[quien]}`)
    .set('x-venue-id', venueId)

it.each(['/dashboard/venues/:v/ventas-de-hoy', '/mobile/venues/:v/ventas-de-hoy'])(
  '%s: lo de hoy, y sus renglones son los de la dueña',
  async ruta => {
    const r = await pide('encargado', ruta)
    expect(r.status).toBe(200)
    expect(r.body.data).toMatchObject({ cobrado: 900, cobros: 3, devoluciones: 1100 })
    const duena = await pide('duena', '/dashboard/reports/sales-summary', {
      ...rango,
      groupBy: 'paymentMethod',
      reportType: 'summary',
      diaDeNegocio: 1,
    })
    expect(duena.status).toBe(200)
    const renglones = duena.body.data.byPaymentMethodDetailed.map((b: { bucket: string; amount: number }) => ({
      clave: b.bucket,
      importe: b.amount,
    }))
    expect(r.body.data.formasDePago).toEqual(renglones)
  },
)

it('pedirle otra fecha no cambia nada', async () => {
  const ayer = new Date(desde.getTime() - DIA).toISOString()
  const r = await pide('encargado', '/mobile/venues/:v/ventas-de-hoy', { startDate: ayer, endDate: ayer, fromDate: ayer, toDate: ayer })
  expect(r.body.data).toMatchObject({ desde: rango.startDate, hasta: rango.endDate, cobrado: 900 })
})

it('quien no tiene ninguna casilla de ventas no las recibe; la dueña sí', async () => {
  expect((await pide('mesero', '/dashboard/venues/:v/ventas-de-hoy')).status).toBe(403)
  expect((await pide('mesero', '/mobile/venues/:v/ventas-de-hoy')).status).toBe(403)
  expect((await pide('duena', '/mobile/venues/:v/ventas-de-hoy')).status).toBe(200)
})

it.each([
  '/dashboard/venues/:v/general-stats',
  '/dashboard/venues/:v/basic-metrics',
  '/dashboard/venues/:v/basic-metrics/ventas',
  '/dashboard/venues/:v/basic-metrics/details',
  '/dashboard/venues/:v/charts/sales-by-payment-method',
  '/dashboard/venues/:v/metrics/sales-trends',
  '/dashboard/venues/:v/ventas-por-hora-laboral',
  '/dashboard/reports/sales-summary',
  '/dashboard/reports/sales-summary/export',
  '/mobile/venues/:v/reports/sales-summary',
  '/mobile/venues/:v/reports/sales-by-item',
])('🔴 con sólo la casilla de hoy, %s contesta que no', async ruta => {
  const r = await pide('encargado', ruta, { ...rango, fromDate: rango.startDate, toDate: rango.endDate })
  expect(r.status).toBe(403)
})
