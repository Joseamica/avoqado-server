/**
 * 🔴 DINERO (hz:3d4be3d8:D3) · contra PostgreSQL: dos personas editan el mismo descuento. Quien prende «Caja» o «Activo» manda la huella de la
 * regla que abrió; si otra persona la cambió en medio, 409 y no se escribe nada. Las ventas suben los usos y no cuentan como un cambio.
 */
import { randomUUID } from 'crypto'
import { OrderStatus } from '@prisma/client'
import { updateDiscountBodySchema } from '@/schemas/dashboard/discount.schema'
import prisma from '@/utils/prismaClient'
import { withDeadlockRetry } from '@/utils/serializableRetry'
import { createDiscount, getDiscountById, updateDiscount } from '@/services/dashboard/discount.dashboard.service'
import { logAction } from '@/services/dashboard/activity-log.service'
import { CAMBIO_CRUZADO } from '@/services/dashboard/reglasDeDescuento'
import { sumarUsosDeVentaEnTx } from '@/services/shared/usoDelDescuento'

// La Bitácora de verdad: sólo se espía para poder esperarla (el servicio no la espera).
jest.mock('@/services/dashboard/activity-log.service', () => {
  const real = jest.requireActual('@/services/dashboard/activity-log.service')
  return { ...real, logAction: jest.fn(real.logAction) }
})

const venueId = `d3h-${randomUUID()}`
const VIP = `${venueId}-vip`

beforeAll(async () => {
  await prisma.organization.create({ data: { id: venueId, name: venueId, email: `${venueId}@test.example`, phone: '5500000000' } })
  await prisma.venue.create({ data: { id: venueId, organizationId: venueId, name: venueId, slug: venueId } })
  await prisma.customerGroup.create({ data: { id: VIP, venueId, name: 'VIP' } })
})

afterEach(() => prisma.discount.deleteMany({ where: { venueId } }))

afterAll(async () => {
  await prisma.activityLog.deleteMany({ where: { venueId } })
  await prisma.order.deleteMany({ where: { venueId } })
  await prisma.customerGroup.deleteMany({ where: { venueId } })
  await prisma.venue.deleteMany({ where: { id: venueId } })
  await prisma.organization.deleteMany({ where: { id: venueId } })
})

type Cambio = Parameters<typeof updateDiscount>[2]
const nuevo = async (extra: object = {}) =>
  (await createDiscount(venueId, { name: 'Martes', type: 'PERCENTAGE', value: 20, scope: 'ITEM', ...extra })).id
/** Lo que el panel enseña al abrirlo. */
const abrir = async (id: string) => (await getDiscountById(venueId, id)).fingerprint
/** Como llega por HTTP: el panel manda JSON y la ruta lo lee con su esquema. */
const guardar = (id: string, cambio: Cambio, expectedFingerprint?: string) =>
  updateDiscount(venueId, id, updateDiscountBodySchema.parse(JSON.parse(JSON.stringify({ ...cambio, expectedFingerprint }))))
const fila = (id: string) => prisma.discount.findUniqueOrThrow({ where: { id } })
const enBitacora = async (entityId: string) => {
  await Promise.all((logAction as jest.Mock).mock.results.map(r => r.value))
  return prisma.activityLog.count({ where: { venueId, entityId } })
}
const CONFLICTO = { statusCode: 409, message: CAMBIO_CRUZADO }

const CAJA = { autoApplyInPos: true }
const ACTIVO = { active: true }
const APAGADO = { active: false }
const XY = { type: 'PERCENTAGE', scope: 'QUANTITY', buyQuantity: 2, getQuantity: 1, getDiscountPercent: 100, active: false }

it.each<[string, object, Cambio, Cambio]>([
  ['CA4-1: eligió un producto, dio prioridad y prendió «Caja»', APAGADO, { targetItemIds: ['m'], priority: 10, ...CAJA }, ACTIVO],
  ['CA4-2: cambió A/B por C/D', { ...XY, buyItemIds: ['a'], getItemIds: ['b'] }, { buyItemIds: ['c'], getItemIds: ['d'] }, ACTIVO],
  ['CA4-2: lo limitó a VIP', { scope: 'ORDER', ...APAGADO }, { scope: 'CUSTOMER_GROUP', customerGroupId: VIP }, ACTIVO],
  ['CS-4: vació los productos (= todos)', { targetItemIds: ['m'] }, { targetItemIds: [] }, CAJA],
  ['CS2-3: vació los productos de uno con «Caja»', { targetItemIds: ['m'], ...CAJA, ...APAGADO }, { targetItemIds: [] }, ACTIVO],
  ['CA3-3: vació los productos y prendió «Activo»', { targetItemIds: ['m'], ...APAGADO }, { targetItemIds: [], ...ACTIVO }, CAJA],
  ['pidió aprobación: aquí tampoco «no puede ir solo», que en su pantalla no se ve', {}, { requiresApproval: true }, CAJA],
])('🔴 con mi pantalla abierta, otra persona %s ⇒ 409 y no se escribe nada; al volver a abrirlo, sí', async (_c, guardado, suyo, mio) => {
  const id = await nuevo(guardado)
  const vista = await abrir(id)
  await guardar(id, suyo)
  const antes = [await fila(id), await enBitacora(id)]

  // Tampoco al segundo intento con la misma pantalla.
  for (let intento = 0; intento < 2; intento++) await expect(guardar(id, mio, vista)).rejects.toMatchObject(CONFLICTO)
  expect([await fila(id), await enBitacora(id)]).toEqual(antes)

  const deHoy = await abrir(id)
  expect(deHoy).not.toBe(vista)
  if ('requiresApproval' in suyo) return // éste ya no puede ir solo, y ahora su pantalla lo dice
  await guardar(id, mio, deHoy)
  expect(await fila(id)).toMatchObject({ ...suyo, ...mio })
})

it.each<[string, Cambio, Cambio]>([
  ['uno «Activo» y otra «Caja»', ACTIVO, CAJA],
  ['los dos sin interruptor', { priority: 10 }, { value: 30 }],
])('🔴 dos guardados a la vez con la misma huella (%s): entra uno y el otro recibe el 409', async (_c, a, b) => {
  const id = await nuevo({ targetItemIds: ['m'], ...APAGADO })
  const vista = await abrir(id)
  const fin = await Promise.allSettled([guardar(id, a, vista), guardar(id, b, vista)])
  expect(fin.map(f => f.status).sort()).toEqual(['fulfilled', 'rejected'])
  expect(fin.find(f => f.status === 'rejected')).toMatchObject({ reason: CONFLICTO })
  expect(await enBitacora(id)).toBe(2) // el alta y el que entró
})

it('🔴 una venta sube los usos entre abrir y guardar: no es un cambio', async () => {
  const id = await nuevo({ maxTotalUses: 5, ...APAGADO })
  const vista = await abrir(id)
  const { id: orderId } = await prisma.order.create({
    data: { venueId, status: OrderStatus.COMPLETED, subtotal: 100, taxAmount: 0, total: 80 },
  })
  await withDeadlockRetry(tx => sumarUsosDeVentaEnTx(tx, { venueId, orderId, discountIds: [id], enLaCola: false, quien: null }), {
    etiqueta: 'prueba',
  })
  await guardar(id, ACTIVO, vista)
  expect(await fila(id)).toMatchObject({ currentUses: 1, active: true })
})

describe('se perdió la respuesta de mi guardado y repito lo mismo (Codex r5, CA5-1)', () => {
  const sinSello = async (id: string) => ({ ...(await fila(id)), updatedAt: null })
  // Con cada forma de dato: lista en otro orden, número, fecha, hora y nada.
  const TODO = {
    ...{ ...ACTIVO, type: 'FIXED_AMOUNT', value: 12.5, targetItemIds: ['b', 'a'], minPurchaseAmount: 100.1, maxDiscountAmount: null },
    ...{ validFrom: '2026-12-01T06:00:00Z', daysOfWeek: [4, 2], timeFrom: '17:00', timeUntil: '19:00', applyBeforeTax: false },
  } as unknown as Cambio

  it.each<[string, Cambio]>([
    ['sólo «Caja»', CAJA],
    ['«Activo» con todo lo demás', TODO],
    ['«Activo» y lo vuelvo cortesía', { ...ACTIVO, type: 'COMP' }],
  ])('🔴 %s: entra otra vez y no cambia nada', async (_c, mio) => {
    const id = await nuevo('autoApplyInPos' in mio ? {} : APAGADO)
    const vista = await abrir(id)
    await guardar(id, mio, vista)
    const ya = await sinSello(id)
    await guardar(id, mio, vista)
    expect(await sinSello(id)).toEqual(ya)
  })

  it('🔴 y entre los dos otra persona cambió otra cosa: entra y no le pisa nada; si mi cambio también trae lo que ella tocó, 409', async () => {
    const id = await nuevo({ targetItemIds: ['m'], ...APAGADO })
    const vista = await abrir(id)
    await guardar(id, { ...ACTIVO, priority: 5 }, vista)
    await guardar(id, { targetItemIds: ['n'], priority: 10 })
    const suya = await sinSello(id)

    await guardar(id, ACTIVO, vista)
    expect(await sinSello(id)).toEqual(suya)
    await expect(guardar(id, { ...ACTIVO, priority: 5 }, vista)).rejects.toMatchObject(CONFLICTO)
    expect(await sinSello(id)).toEqual(suya)
  })
})

it('🔴 el impuesto también decide cuánto: activarlo desde una pantalla que lo muestra distinto, 409 (Codex r5, CA5-3)', async () => {
  const id = await nuevo(APAGADO)
  const vista = await abrir(id)
  await guardar(id, { applyBeforeTax: false })
  await expect(guardar(id, ACTIVO, vista)).rejects.toMatchObject(CONFLICTO)
})

it('sin huella (un panel de antes, la tableta, el MCP) entra como hoy, y sólo cambia lo que manda', async () => {
  const id = await nuevo(APAGADO)
  await guardar(id, { targetItemIds: ['m'], priority: 10 })
  await guardar(id, ACTIVO)
  expect(await fila(id)).toMatchObject({ targetItemIds: ['m'], priority: 10, active: true })
})

it('la huella no es un dato del descuento: ni se guarda ni sale en la Bitácora', async () => {
  const id = await nuevo(APAGADO)
  await guardar(id, ACTIVO, await abrir(id))
  await enBitacora(id)
  expect((logAction as jest.Mock).mock.lastCall[0].data).toEqual({ name: 'Martes', changes: [{ active: true }] })
})
