/**
 * hz:2eb4740a:D3 (ronda 1), contra PostgreSQL real: el «antes → después» de la Bitácora es lo que de verdad cambió en la base (importes,
 * fechas, horas, listas NULL de los descuentos viejos) y así queda guardado.
 */
import { randomUUID } from 'crypto'
import { Prisma } from '@prisma/client'
import { updateDiscountBodySchema } from '@/schemas/dashboard/discount.schema'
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
  await prisma.customerGroup.deleteMany({ where: { venueId } })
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
  const grupo = await prisma.customerGroup.create({ data: { venueId, name: 'Frecuentes' }, select: { id: true } })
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
    timeUntil: '22:00',
    requiresApproval: true,
    customerGroupId: grupo.id,
    getDiscountPercent: 50,
    isStackable: true,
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
        { maxTotalUses: '— → 5' },
        { endsAt: { antes: null, despues: '2027-01-01T05:59:59.999Z' } },
        { daysOfWeek: 'todos → lun, mar' },
        { timeFrom: '— → 18:00' },
        { timeUntil: '— → 22:00' },
        { requiresApproval: true },
        { customerGroup: 'Frecuentes' },
        { getDiscountPercent: '— → 50 %' },
        { isStackable: true },
      ],
    },
    { name: 'Martes' },
  ])
})

it('🔴 al prender «Caja» el panel manda completo lo que el dueño vio: eso se guarda, y en la Bitácora sólo sale lo que cambió', async () => {
  const visto = {
    type: 'PERCENTAGE' as const,
    value: 10,
    scope: 'ITEM' as const,
    targetItemIds: ['p1'],
    targetCategoryIds: [],
    daysOfWeek: [2, 4],
    timeFrom: '17:00',
    timeUntil: '19:00',
    validFrom: new Date('2026-01-01T06:00:00.000Z'),
    validUntil: new Date('2099-01-01T05:59:59.999Z'),
  }
  // Como llega por HTTP: el panel manda JSON y la ruta lo lee con su esquema.
  const delPanel = () => updateDiscountBodySchema.parse(JSON.parse(JSON.stringify({ ...visto, autoApplyInPos: true })))
  const igual = await nuevo(visto)
  await updateDiscount(venueId, igual.id, delPanel())
  expect((await bitacora(igual.id))[1]).toEqual({ name: 'Martes', changes: [{ autoApplyInPos: true }] })

  // Con la pantalla abierta, otra persona lo dejó sin productos (= todos) y sin horario.
  const cambiado = await nuevo(visto)
  await updateDiscount(venueId, cambiado.id, { targetItemIds: [], timeFrom: null, timeUntil: null })
  await updateDiscount(venueId, cambiado.id, delPanel())
  expect(await prisma.discount.findUniqueOrThrow({ where: { id: cambiado.id } })).toMatchObject({
    ...visto,
    value: new Prisma.Decimal(10),
    autoApplyInPos: true,
  })
  expect((await bitacora(cambiado.id))[2].changes).toEqual([
    { productIds: '0 → 1 (+1)' },
    { timeFrom: '— → 17:00' },
    { timeUntil: '— → 19:00' },
    { autoApplyInPos: true },
  ])
})

it('🔴 una lista en NULL (descuentos viejos) cuenta como vacía', async () => {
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

it('🔴 un cupón: crear, cambiar y dos personas que lo apagan y lo renombran a la vez', async () => {
  const d = await nuevo()
  const codigo = `D3-${randomUUID().slice(0, 8)}`.toUpperCase()
  const c = await createCouponCode(venueId, { discountId: d.id, code: codigo, minPurchaseAmount: 100 })
  await updateCouponCode(venueId, c.id, { code: codigo, minPurchaseAmount: 250.5, maxUses: 3 })
  expect(await bitacora(c.id)).toEqual([
    { code: codigo, value: '10 %' },
    { code: codigo, changes: [{ minSpend: '$100.00 → $250.50' }, { maxUses: '— → 3' }] },
  ])
  // Tocan campos distintos: ninguna estorba a la otra.
  await Promise.all([updateCouponCode(venueId, c.id, { active: false }), updateCouponCode(venueId, c.id, { code: `${codigo}-B` })])
  const cambios = (await bitacora(c.id)).slice(2).map(a => a.changes)
  expect(cambios).toHaveLength(2)
  expect(cambios).toEqual(expect.arrayContaining([[{ active: false }], [{ code: `${codigo} → ${codigo}-B` }]]))
})
