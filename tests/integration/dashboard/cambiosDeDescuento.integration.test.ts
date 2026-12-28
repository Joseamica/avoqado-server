/**
 * hz:2eb4740a:D3 (ronda 1), contra PostgreSQL real: el «antes → después» de la Bitácora es el que de verdad se escribió, también con dos
 * personas a la vez, y proteger cada campo no rechaza un guardado normal (listas NULL, importes, horas).
 */
import { randomUUID } from 'crypto'
import prisma from '@/utils/prismaClient'
import { createDiscount, updateDiscount } from '@/services/dashboard/discount.dashboard.service'
import { createCouponCode, updateCouponCode } from '@/services/dashboard/coupon.dashboard.service'
import { logAction } from '@/services/dashboard/activity-log.service'

// La Bitácora de verdad: sólo se espía para poder esperarla (los servicios no la esperan).
jest.mock('@/services/dashboard/activity-log.service', () => {
  const real = jest.requireActual('@/services/dashboard/activity-log.service')
  return { ...real, logAction: jest.fn(real.logAction) }
})

const venueId = `d3-${randomUUID()}`

beforeAll(async () => {
  await prisma.organization.create({ data: { id: venueId, name: venueId, email: `${venueId}@test.example`, phone: '5500000000' } })
  await prisma.venue.create({ data: { id: venueId, organizationId: venueId, name: venueId, slug: venueId } })
})

afterAll(async () => {
  await prisma.activityLog.deleteMany({ where: { venueId } })
  await prisma.couponCode.deleteMany({ where: { discount: { venueId } } })
  await prisma.discount.deleteMany({ where: { venueId } })
  await prisma.venue.deleteMany({ where: { id: venueId } })
  await prisma.organization.deleteMany({ where: { id: venueId } })
})

const nuevo = (extra: object = {}) => createDiscount(venueId, { name: 'Martes', type: 'PERCENTAGE', value: 10, ...extra })
/** Lo que quedó guardado en la Bitácora de ese descuento o cupón, en orden. */
const bitacora = async (entityId: string) => {
  await Promise.all((logAction as jest.Mock).mock.results.map(r => r.value))
  const filas = await prisma.activityLog.findMany({ where: { venueId, entityId }, orderBy: { createdAt: 'asc' }, take: 50 })
  return filas.map(f => f.data as { value?: string; changes?: Record<string, unknown>[] })
}

it('🔴 crear, cambiar todo y volver a guardar igual: el valor, los cambios y nada', async () => {
  const d = await nuevo({ maxDiscountAmount: 200 })
  const cambio = {
    type: 'FIXED_AMOUNT' as const,
    value: 50,
    active: false,
    scope: 'ITEM' as const,
    targetItemIds: ['p1', 'p2'],
    minPurchaseAmount: 99.5,
    maxDiscountAmount: null,
    maxTotalUses: 5,
    validUntil: new Date('2027-01-01T05:59:59.999Z'),
    daysOfWeek: [1, 2],
    timeFrom: '18:00',
    requiresApproval: true,
  }
  await updateDiscount(venueId, d.id, cambio)
  await updateDiscount(venueId, d.id, cambio)
  const anotado = await bitacora(d.id)
  // Postgres reordena las llaves de un JSON y el panel las pinta como vienen: «Antes» tiene que salir primero.
  expect(Object.keys(anotado[1].changes?.[8].endsAt as object)).toEqual(['antes', 'despues'])
  expect(anotado).toEqual([
    { name: 'Martes', value: '10 %' },
    {
      name: 'Martes',
      changes: [
        { active: false },
        { tipo: 'FIXED_AMOUNT' },
        { value: '10 % → $50.00' },
        { scope: 'ITEM' },
        { productIds: '0 → 2 (+2)' },
        { minSpend: '— → $99.50' },
        { maxAmount: '$200.00 → —' },
        { tope: '— → 5' },
        { endsAt: { antes: null, despues: '2027-01-01T05:59:59.999Z' } },
        { daysOfWeek: 'todos → lun, mar' },
        { timeFrom: '— → 18:00' },
        { requiresApproval: true },
      ],
    },
    { name: 'Martes' },
  ])
})

it('🔴 con las listas en NULL (descuentos viejos) se sigue pudiendo guardar', async () => {
  const d = await nuevo()
  await prisma.$executeRaw`UPDATE "Discount" SET "targetItemIds" = NULL, "targetCategoryIds" = NULL, "targetModifierIds" = NULL,
    "targetModifierGroupIds" = NULL, "daysOfWeek" = NULL WHERE id = ${d.id}`
  await updateDiscount(venueId, d.id, {
    scope: 'ITEM',
    targetItemIds: ['p1'],
    targetCategoryIds: [],
    targetModifierIds: [],
    targetModifierGroupIds: [],
    daysOfWeek: [],
  })
  expect((await bitacora(d.id))[1].changes).toEqual([{ scope: 'ITEM' }, { productIds: '0 → 1 (+1)' }])
})

it('🔴 dos personas cambian lo mismo a la vez: lo anotado encadena de lo que había a lo que quedó, sin un «antes» falso', async () => {
  const d = await nuevo({ minPurchaseAmount: 0 })
  const importes = [100, 200, 300, 400, 500, 600]
  const salidas = await Promise.allSettled(importes.map(minPurchaseAmount => updateDiscount(venueId, d.id, { minPurchaseAmount })))
  const rechazos = salidas.flatMap(s => (s.status === 'rejected' ? [s.reason.statusCode] : []))
  expect(rechazos).toEqual(rechazos.map(() => 409))

  const pasos = (await bitacora(d.id)).slice(1).map(a => String(a.changes?.[0].minSpend).split(' → '))
  expect(pasos).toHaveLength(importes.length - rechazos.length)
  // Cada «antes» sale una sola vez y, siguiendo la cadena desde $0.00, se llega a lo que quedó guardado.
  const siguiente = new Map(pasos.map(([antes, despues]) => [antes, despues]))
  expect(siguiente.size).toBe(pasos.length)
  let queda = '$0.00'
  for (let i = 0; i < pasos.length; i++) queda = siguiente.get(queda) as string
  const guardado = await prisma.discount.findUniqueOrThrow({ where: { id: d.id }, select: { minPurchaseAmount: true } })
  expect(queda).toBe(`$${Number(guardado.minPurchaseAmount)}.00`)
})

it('🔴 un cupón: crear, cambiar y dos personas que lo apagan y lo renombran a la vez', async () => {
  const d = await nuevo()
  const codigo = `D3-${randomUUID().slice(0, 8)}`.toUpperCase()
  const c = await createCouponCode(venueId, { discountId: d.id, code: codigo, minPurchaseAmount: 100 })
  await updateCouponCode(venueId, c.id, { code: codigo, minPurchaseAmount: 250.5, maxUses: 3 })
  expect(await bitacora(c.id)).toEqual([
    { code: codigo, value: '10 %' },
    { code: codigo, changes: [{ minSpend: '$100.00 → $250.50' }, { tope: '— → 3' }] },
  ])
  // Tocan campos distintos: ninguna estorba a la otra.
  await Promise.all([updateCouponCode(venueId, c.id, { active: false }), updateCouponCode(venueId, c.id, { code: `${codigo}-B` })])
  const cambios = (await bitacora(c.id)).slice(2).map(a => a.changes)
  expect(cambios).toHaveLength(2)
  expect(cambios).toEqual(expect.arrayContaining([[{ active: false }], [{ code: `${codigo} → ${codigo}-B` }]]))
})
