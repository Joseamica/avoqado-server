/**
 * hz:57ef22f9:D7 (REAL PostgreSQL): «Cierre del día» pedía cobrar o anular cada noche las cuentas de «Pagar después», que se deben a
 * propósito. Sólo ésas salen del aviso: una mesa abierta, una venta de «Cobrar» que nadie terminó y una cuenta de la que no se sabe
 * (`payLater` vacío: la TPV y las filas viejas) siguen saliendo.
 *
 *   ./scripts/avq-verify.sh avoqado-server npx jest --selectProjects=integration --runInBand --testPathPattern cierreDelDiaCuentasAbiertas --ci
 */
import prisma from '@/utils/prismaClient'
import { getEndOfDaySummary } from '@/services/mobile/end-of-day.mobile.service'

const suffix = `cierre-fiado-${Date.now()}`
let orgId: string
let venueId: string
let n = 0

const cuenta = (total: number, payLater: boolean | null) =>
  prisma.order.create({
    data: {
      venueId,
      orderNumber: `CF-${++n}-${suffix}`,
      subtotal: total,
      taxAmount: 0,
      total,
      remainingBalance: total,
      status: 'CONFIRMED',
      paymentStatus: 'PENDING',
      payLater,
    },
  })

beforeAll(async () => {
  const org = await prisma.organization.create({
    data: { name: suffix, email: `${suffix}@example.test`, phone: '0000000000' },
    select: { id: true },
  })
  orgId = org.id
  const venue = await prisma.venue.create({
    data: { organizationId: orgId, name: suffix, slug: suffix, timezone: 'America/Mexico_City' },
    select: { id: true },
  })
  venueId = venue.id
})

afterAll(async () => {
  if (venueId) {
    await prisma.order.deleteMany({ where: { venueId } })
    await prisma.venue.delete({ where: { id: venueId } })
  }
  if (orgId) await prisma.organization.delete({ where: { id: orgId } })
  await prisma.$disconnect()
})

it('🔴 con sólo un «Pagar después» no hay cuentas abiertas y el día está listo para cerrar', async () => {
  await cuenta(8000, true)
  const r = await getEndOfDaySummary(venueId)
  expect(r.openChecks).toEqual({ count: 0, totalCents: 0 })
  expect([r.readyToClose, r.listoParaCerrar]).toEqual([true, true])
})

it('una mesa abierta, una venta sin terminar y una de la que no se sabe siguen avisando', async () => {
  await cuenta(100, null)
  await cuenta(20.5, false)
  const r = await getEndOfDaySummary(venueId)
  expect(r.openChecks).toEqual({ count: 2, totalCents: 12050 })
  expect([r.readyToClose, r.listoParaCerrar]).toEqual([false, false])
})
