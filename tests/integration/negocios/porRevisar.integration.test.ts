/**
 * «Para revisar» en el panel (REAL PostgreSQL): los tres lectores juntos, con los planes de verdad y el «ayer» de cada zona (hz:fefe1a4f:D11).
 * Lo que avisa cada lector se prueba en `porRevisarVentas`, `porRevisarCaja` y `porRevisarExistencias`.
 *
 *   ./scripts/avq-verify.sh avoqado-server npx jest --selectProjects=integration --runInBand --testPathPattern "integration/negocios/" --ci
 */
import type { VenueStatus } from '@prisma/client'
import { DateTime } from 'luxon'

import { armarPanel } from '@/services/negocios/panelDeNegocios.service'
import { porRevisar, type PorRevisar } from '@/services/negocios/porRevisar'
import type { SucursalDelPanel } from '@/services/negocios/sucursalesDelDueno'
import prisma from '@/utils/prismaClient'

jest.setTimeout(120000)

const MX = 'America/Mexico_City'
const TIJUANA = 'America/Tijuana'
const reloj = (s: string, zona = MX) => DateTime.fromISO(s, { zone: zona }).toJSDate()
/** Ya es el viernes 13 en la CDMX; en Tijuana son las 3:30 y todavía es el jueves 12. */
const T = reloj('2025-06-13T04:30')

const suffix = `porrevisarjunto-${Date.now()}`
let seq = 0
const siguiente = () => `${(seq += 1)}-${suffix}`
let orgId: string
let staffId: string
let planPro: string
const venues: string[] = []

beforeAll(async () => {
  orgId = (
    await prisma.organization.create({
      data: { name: `Org ${suffix}`, email: `${suffix}@example.test`, phone: '0000000000' },
      select: { id: true },
    })
  ).id
  staffId = (
    await prisma.staff.create({ data: { email: `s-${suffix}@example.test`, firstName: 'Uno', lastName: 'Alfa' }, select: { id: true } })
  ).id
  planPro = (
    await prisma.feature.upsert({
      where: { code: 'PLAN_PRO' },
      create: { code: 'PLAN_PRO', name: 'PLAN_PRO', category: 'OPERATIONS', monthlyPrice: 999 },
      update: {},
      select: { id: true },
    })
  ).id
})

afterAll(async () => {
  if (!orgId || !staffId) return
  const deEstas = { venueId: { in: venues } }
  await prisma.activityLog.deleteMany({ where: deEstas })
  await prisma.order.deleteMany({ where: deEstas })
  await prisma.cashDrawerSession.deleteMany({ where: deEstas })
  await prisma.product.deleteMany({ where: deEstas })
  await prisma.menuCategory.deleteMany({ where: deEstas })
  await prisma.rawMaterial.deleteMany({ where: deEstas })
  await prisma.venueFeature.deleteMany({ where: deEstas })
  await prisma.venue.deleteMany({ where: { id: { in: venues } } })
  await prisma.staff.deleteMany({ where: { id: staffId } })
  await prisma.organization.deleteMany({ where: { id: orgId } })
})
afterAll(() => prisma.$disconnect())

/** Una sucursal con un aviso de cada lector: 5 ventas canceladas, un corte con $300 menos, un producto y un insumo agotados. */
async function conTodo({
  cuando = '2025-06-12T20:00',
  timezone = MX,
  status = 'ACTIVE',
  plan = 'exenta',
}: { cuando?: string; timezone?: string; status?: VenueStatus; plan?: 'gratis' | 'pro' | 'exenta' } = {}): Promise<SucursalDelPanel> {
  const nombre = `suc-${siguiente()}`
  const a = reloj(cuando, timezone)
  const antes = new Date(a.getTime() - 2 * 60 * 60 * 1000)
  const { id, menuCategories } = await prisma.venue.create({
    data: {
      organizationId: orgId,
      name: nombre,
      slug: nombre,
      timezone,
      status,
      seatCapExempt: plan === 'exenta',
      menuCategories: { create: { name: 'Todo', slug: 'todo' } },
      ...(plan === 'pro' && { features: { create: { featureId: planPro, active: true, monthlyPrice: 999 } } }),
    },
    select: { id: true, menuCategories: { select: { id: true } } },
  })
  venues.push(id)

  const orders = Array.from({ length: 5 }, () => `o-${siguiente()}`)
  await prisma.order.createMany({
    data: orders.map(o => ({
      id: o,
      venueId: id,
      orderNumber: o,
      subtotal: 120,
      taxAmount: 0,
      total: 120,
      status: 'CANCELLED',
      createdAt: antes,
    })),
  })
  await prisma.activityLog.createMany({
    data: orders.map(entityId => ({ venueId: id, staffId, action: 'ORDER_CANCELLED', entity: 'Order', entityId, createdAt: a })),
  })
  await prisma.cashDrawerSession.create({
    data: {
      venueId: id,
      openedByStaffId: staffId,
      openedByName: 'Uno Alfa',
      openedAt: antes,
      startingAmount: 1000,
      status: 'CLOSED',
      closedByStaffId: staffId,
      closedByName: 'Uno Alfa',
      closedAt: a,
      actualAmount: 1700,
      overShort: -300,
    },
  })
  await prisma.product.create({
    data: {
      venueId: id,
      categoryId: menuCategories[0].id,
      name: 'Producto',
      sku: `p-${siguiente()}`,
      price: 50,
      trackInventory: true,
      inventoryMethod: 'QUANTITY',
      inventory: { create: { venueId: id, currentStock: 0, minimumStock: 5 } },
    },
  })
  await prisma.rawMaterial.create({
    data: {
      venueId: id,
      name: 'Insumo',
      sku: `i-${siguiente()}`,
      unit: 'KILOGRAM',
      unitType: 'WEIGHT',
      currentStock: 0,
      minimumStock: 1,
      reorderPoint: 5,
      costPerUnit: 10,
      avgCostPerUnit: 10,
    },
  })
  return {
    id,
    name: nombre,
    slug: nombre,
    organizationId: orgId,
    organizationName: `Org ${suffix}`,
    timezone,
    currency: 'MXN',
    status,
  }
}

const TODOS = ['VOIDS', 'CASH_DIFFERENCE', 'PRODUCTS_OUT', 'SUPPLIES_OUT']
const de = ({ items }: PorRevisar, { id }: SucursalDelPanel) => items.filter(x => x.venueId === id).map(x => x.type)

it('cada sucursal, lo que trae su plan; suspendida o cerrada, nada', async () => {
  const gratis = await conTodo({ plan: 'gratis' })
  const pro = await conTodo({ plan: 'pro' })
  const exenta = await conTodo()
  const suspendida = await conTodo({ status: 'SUSPENDED' })
  const cerrada = await conTodo({ status: 'CLOSED', plan: 'gratis' })

  const p = await porRevisar([gratis, pro, exenta, suspendida, cerrada], T)
  expect(de(p, gratis)).toEqual([])
  expect(de(p, pro)).toEqual(['VOIDS', 'CASH_DIFFERENCE', 'PRODUCTS_OUT'])
  expect(de(p, exenta)).toEqual(TODOS)
  expect(p).toMatchObject({ total: 7, unread: [], withoutPlan: { sales: [gratis.id], cash: [gratis.id] } })
})

it('el «ayer» de cada una es el de su zona', async () => {
  const mexico = await conTodo({ cuando: '2025-06-12T20:00' })
  const tijuana = await conTodo({ cuando: '2025-06-11T20:00', timezone: TIJUANA })
  // En Tijuana el 12 todavía es hoy: sus cancelaciones salen mañana; el corte de hoy, en cuanto se firma.
  const tijuanaHoy = await conTodo({ cuando: '2025-06-12T20:00', timezone: TIJUANA })

  const p = await porRevisar([mexico, tijuana, tijuanaHoy], T)
  expect(p.items.filter(x => x.type === 'VOIDS').map(x => [x.venueId, 'day' in x && x.day])).toEqual(
    expect.arrayContaining([
      [mexico.id, '2025-06-12'],
      [tijuana.id, '2025-06-11'],
    ]),
  )
  expect(de(p, mexico)).toEqual(TODOS)
  expect(de(p, tijuana)).toEqual(TODOS)
  expect(de(p, tijuanaHoy)).toEqual(TODOS.slice(1))
})

describe('en el panel', () => {
  it('con «hoy» trae lo mismo, con los permisos de la persona; ni en «ayer» ni con fechas viaja', async () => {
    const s = await conTodo()
    const sinCaja = (permiso: string) => permiso !== 'cash-drawer:view-expected'
    const panel = await armarPanel([s], { period: 'today' }, T)
    expect(panel.review).toEqual(await porRevisar([s], T))
    expect(de(panel.review!, s)).toEqual(TODOS)
    expect(de((await armarPanel([s], { period: 'today' }, T, { puede: sinCaja })).review!, s)).toEqual(
      TODOS.filter(t => t !== 'CASH_DIFFERENCE'),
    )
    // Un «custom» de sólo hoy es hoy.
    expect((await armarPanel([s], { period: 'custom', from: '2025-06-13', to: '2025-06-13' }, T)).review).toEqual(panel.review)

    for (const p of [
      { period: 'yesterday' },
      { period: 'custom', from: '2025-06-12', to: '2025-06-12' },
      { period: 'custom', from: '2025-06-09', to: '2025-06-13' },
    ] as const) {
      expect(await armarPanel([s], p, T)).not.toHaveProperty('review')
    }
  })

  it('si no se pudo leer nada de esto, el panel sale igual y `review` dice que faltan los tres', async () => {
    const s = await conTodo()
    const completo = await armarPanel([s], { period: 'today' }, T)
    const espia = jest.spyOn(prisma.venueFeature, 'findMany').mockRejectedValue(new Error('conexión perdida') as never)
    try {
      expect(await armarPanel([s], { period: 'today' }, T)).toEqual({
        ...completo,
        review: { items: [], total: 0, unread: ['sales', 'cash', 'stock'], withoutPlan: { sales: [], cash: [] } },
      })
    } finally {
      espia.mockRestore()
    }
  })
})
