/**
 * Redondeo de efectivo (Task 6), contra Postgres REAL: la vista previa corre la agregación de verdad (la prueba unitaria sólo ve los
 * grupos que devuelve). Cobros en efectivo de los últimos 30 días; la tarjeta, los reembolsos y lo de otro negocio no cuentan.
 *
 *   ./scripts/avq-verify.sh avoqado-server npx jest --selectProjects=integration --testPathPattern dashboard/cashRoundingPreview --ci
 */
import type { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { getCashRoundingPreview } from '@/services/dashboard/cashRoundingPreview.dashboard.service'

const suffix = `redondeo-vista-${Date.now()}`
const AHORA = new Date('2026-11-27T18:00:00.000Z')
let orgId: string | undefined
const venues: string[] = []

async function negocio(nombre: string) {
  const id = (
    await prisma.venue.create({
      data: { organizationId: orgId!, name: `${nombre}-${suffix}`, slug: `${nombre}-${suffix}` },
      select: { id: true },
    })
  ).id
  venues.push(id)
  return id
}

let seq = 0
/** Un cobro con su cuenta (el pago exige `orderId`). */
async function cobro(venueId: string, amount: number, extra: Partial<Prisma.PaymentUncheckedCreateInput> = {}) {
  seq += 1
  const order = await prisma.order.create({
    data: {
      venueId,
      orderNumber: `RV-${seq}-${suffix}`,
      subtotal: amount,
      taxAmount: 0,
      total: amount,
      status: 'COMPLETED',
      paymentStatus: 'PAID',
    },
    select: { id: true },
  })
  return prisma.payment.create({
    data: {
      venueId,
      orderId: order.id,
      amount,
      tipAmount: 0,
      method: 'CASH',
      status: 'COMPLETED',
      type: 'REGULAR',
      feePercentage: 0,
      feeAmount: 0,
      netAmount: amount,
      createdAt: new Date('2026-11-20T18:00:00.000Z'),
      ...extra,
    },
  })
}

let venueId: string

beforeAll(async () => {
  orgId = (
    await prisma.organization.create({
      data: { name: `Vista previa ${suffix}`, email: `${suffix}@example.test`, phone: '0000000000' },
      select: { id: true },
    })
  ).id
  venueId = await negocio('vista')
  const otro = await negocio('otro')
  await cobro(venueId, 39.92)
  await cobro(venueId, 10, { tipAmount: 0.1 }) // venta + propina = $10.10
  await cobro(venueId, 30)
  await cobro(venueId, 20.2, { method: 'CREDIT_CARD' }) // tarjeta: nunca se redondea
  await cobro(venueId, -39.92, { type: 'REFUND' }) // un reembolso no es un cobro
  await cobro(venueId, 15.15, { status: 'FAILED' }) // no se cobró
  await cobro(venueId, 11.11, { createdAt: new Date('2026-10-01T18:00:00.000Z') }) // fuera de los 30 días
  await cobro(otro, 22.22) // de otro negocio
})

afterAll(async () => {
  await prisma.payment.deleteMany({ where: { venueId: { in: venues } } })
  await prisma.order.deleteMany({ where: { venueId: { in: venues } } })
  await prisma.venue.deleteMany({ where: { id: { in: venues } } })
  if (orgId) await prisma.organization.deleteMany({ where: { id: orgId } })
  await prisma.$disconnect()
})

describe('vista previa del redondeo · con los cobros del negocio', () => {
  it('🔴 3 cobros en efectivo (39.92, 10.10, 30.00): 2 con centavos; las sumas por modo en pesos con signo', async () => {
    const r = await getCashRoundingPreview(venueId, AHORA)
    expect([r.days, r.cashPayments, r.withOddCents]).toEqual([30, 3, 2])
    expect(r.byMode).toEqual({ DOWN: { sum: -0.52 }, NEAREST: { sum: -0.02 }, UP: { sum: 0.48 } })
    expect([...r.examples].sort((a, b) => a.dueCents - b.dueCents)).toEqual([
      { dueCents: 1010, DOWN: -10, NEAREST: -10, UP: 40 },
      { dueCents: 3992, DOWN: -42, NEAREST: 8, UP: 8 },
    ])
  })

  it('sin cobros en la ventana: todo en cero', async () => {
    const r = await getCashRoundingPreview(venueId, new Date('2027-02-01T18:00:00.000Z'))
    expect([r.cashPayments, r.withOddCents, r.examples]).toEqual([0, 0, []])
  })
})
