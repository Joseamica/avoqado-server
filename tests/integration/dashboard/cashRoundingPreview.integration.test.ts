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
/** Sólo la suma de cada modo (`changed` y `examples` por modo se prueban aparte). */
const sumas = (r: Awaited<ReturnType<typeof getCashRoundingPreview>>) => ({
  DOWN: { sum: r.byMode.DOWN.sum },
  NEAREST: { sum: r.byMode.NEAREST.sum },
  UP: { sum: r.byMode.UP.sum },
})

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
    expect(sumas(r)).toEqual({ DOWN: { sum: -0.52 }, NEAREST: { sum: -0.02 }, UP: { sum: 0.48 } })
    expect([...r.examples].sort((a, b) => a.dueCents - b.dueCents)).toEqual([
      { dueCents: 1010, DOWN: -10, NEAREST: -10, UP: 40 },
      { dueCents: 3992, DOWN: -42, NEAREST: 8, UP: 8 },
    ])
  })

  // Codex código r1 #8: los ejemplos salen de los 3 grupos con más cobros (los más nuevos de cada uno); un 4.º grupo sólo suma.
  it('🔴 cuatro grupos con centavos: los ejemplos son de los 3 más comunes y las sumas cuentan los cuatro', async () => {
    const v = await negocio('grupos')
    const dia = (d: number) => ({ createdAt: new Date(`2026-11-${10 + d}T18:00:00.000Z`) })
    for (const d of [1, 2, 3]) await cobro(v, 39.92, dia(d)) // resto 42 ×3
    for (const d of [1, 2]) await cobro(v, 10.1, dia(d)) // resto 10 ×2
    await cobro(v, 20.2, dia(1)) // resto 20 ×2 (con el de abajo)
    await cobro(v, 30.2, dia(4)) // el más nuevo de su grupo
    await cobro(v, 5.05, dia(5)) // resto 5 ×1: fuera de los ejemplos
    await cobro(v, 40, dia(5)) // exacto: cuenta, sin centavos
    const r = await getCashRoundingPreview(v, AHORA)
    expect([r.cashPayments, r.withOddCents]).toEqual([9, 8])
    // 42 ×3: −126/+24/+24 · 10 ×2: −20/−20/+80 · 20 ×2: −40/−40/+60 · 5 ×1: −5/−5/+45
    expect(sumas(r)).toEqual({ DOWN: { sum: -1.91 }, NEAREST: { sum: -0.41 }, UP: { sum: 2.09 } })
    expect(r.examples.map(e => e.dueCents)).toEqual([3992, 1010, 3020])
  })

  // Codex código r3 #4: $21,474,836.48 = 2,147,483,648 centavos (no cabe en int4). Antes ese solo cobro tumbaba toda la vista previa.
  it('🔴 con un cobro de $21,474,836.48 en la ventana, la vista previa responde y sus totales son correctos', async () => {
    const v = await negocio('enorme')
    await cobro(v, 21474836.48)
    await cobro(v, 39.92)
    const r = await getCashRoundingPreview(v, AHORA)
    expect([r.cashPayments, r.withOddCents]).toEqual([2, 2])
    // 48¢: −48/+2/+2 · 42¢: −42/+8/+8
    expect(sumas(r)).toEqual({ DOWN: { sum: -0.9 }, NEAREST: { sum: 0.1 }, UP: { sum: 0.1 } })
    expect([...r.examples].sort((a, b) => a.dueCents - b.dueCents)).toEqual([
      { dueCents: 3992, DOWN: -42, NEAREST: 8, UP: 8 },
      { dueCents: 2147483648, DOWN: -48, NEAREST: 2, UP: 2 },
    ])
  })

  // Codex final #3: los 3 grupos más comunes ($0.10, $0.15, $0.20) no cambian «Hacia abajo» (nunca a $0); cada modo trae SUS ejemplos.
  it('🔴 «Hacia abajo» enseña el cobro de $39.92 aunque los más comunes sean de centavos, y cuenta 1 cobro', async () => {
    const v = await negocio('chicos')
    for (const [pesos, veces] of [
      [0.1, 4],
      [0.15, 3],
      [0.2, 2],
    ] as const)
      for (let i = 0; i < veces; i++) await cobro(v, pesos)
    await cobro(v, 39.92)
    const r = await getCashRoundingPreview(v, AHORA)
    expect(r.byMode.DOWN).toEqual({ sum: -0.42, changed: 1, examples: [{ dueCents: 3992, r: -42 }] })
    expect(r.byMode.UP.changed).toBe(10)
    expect(r.byMode.UP.examples.map(e => e.dueCents)).toEqual([10, 15, 20])
    expect(r.examples.map(e => e.dueCents)).toEqual([10, 15, 20])
  })

  it('sin cobros en la ventana: todo en cero', async () => {
    const r = await getCashRoundingPreview(venueId, new Date('2027-02-01T18:00:00.000Z'))
    expect([r.cashPayments, r.withOddCents, r.examples]).toEqual([0, 0, []])
  })
})
