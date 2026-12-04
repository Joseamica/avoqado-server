/**
 * hz:5fad4f26:D13 contra Postgres REAL: los límites de los grupos de extras al crear la venta. Caso de la tarjeta: «Flautas» con
 * «Salsas» (máximo 1) y «Tortilla» (obligatoria, mínimo 1); la CAJERA manda «Verde» y «Roja».
 * - Una TPV que ENTIENDA el rechazo (todavía no existe; aquí, `TPV_QUE_ENTIENDE_EL_RECHAZO_DE_EXTRAS`): 400 EXTRAS_FUERA_DE_REGLA y
 *   no se crea la orden.
 * - Las TPV de hoy (2.14.0 a 2.22.5: 123 a 138; founder, 2-dic, «A»), una TPV vieja (122) o el POS de ANDROID (`/mobile`, en línea o de la cola): la venta se crea como llegó y queda
 *   `VENTA_EXTRAS_FUERA_DE_REGLA` en la bitácora, en la misma transacción, sin `staffId`.
 * - Dentro de los límites: nada cambia. La consulta de ligas y reglas (SQL crudo) corre de verdad aquí.
 *
 * Correr (base desechable, nunca av-db-25):
 *   TEST_DATABASE_URL="$DESECHABLE" DATABASE_URL="$DESECHABLE" npx jest --selectProjects=integration --runInBand \
 *     --runTestsByPath tests/integration/menus/extrasFueraDeRegla.integration.test.ts --ci
 */
import { randomUUID } from 'crypto'
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { createOrderWithItems as ventaDelPos } from '@/services/mobile/order.mobile.service'
import { createOrderWithItems as ventaDeLaTpv } from '@/services/tpv/order.tpv.service'
import { TPV_QUE_ENTIENDE_EL_RECHAZO_DE_EXTRAS } from '@/services/menus/extrasDeLaVenta'

jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn() },
}))
jest.mock('@/services/wallet/notifyPassUpdated.service', () => ({
  notifyCustomerPassUpdated: jest.fn().mockResolvedValue({ notified: 0 }),
}))

const s = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
let organizationId: string
let venueId: string
let staffId: string
let flautas: string
let verde: string
let roja: string
let maiz: string

beforeAll(async () => {
  organizationId = (
    await prisma.organization.create({ data: { name: `Extras ${s}`, email: `extras-${s}@example.com`, phone: '5555555555' } })
  ).id
  venueId = (await prisma.venue.create({ data: { organizationId, name: `Extras ${s}`, slug: `extras-${s}`, seatCapExempt: true } })).id
  staffId = (await prisma.staff.create({ data: { email: `extras-${s}@staff.test`, firstName: 'Caja', lastName: 'Extras' } })).id
  await prisma.staffVenue.create({ data: { venueId, staffId, role: 'MANAGER' } })
  const categoryId = (await prisma.menuCategory.create({ data: { venueId, name: `Comida ${s}`, slug: `comida-${s}` } })).id
  flautas = (
    await prisma.product.create({ data: { venueId, categoryId, sku: `FL-${s}`, name: 'Flautas', price: new Prisma.Decimal(100) } })
  ).id
  const salsas = await prisma.modifierGroup.create({
    data: { venueId, name: 'Salsas', allowMultiple: true, minSelections: 0, maxSelections: 1 },
  })
  const tortilla = await prisma.modifierGroup.create({
    data: { venueId, name: 'Tortilla', required: true, minSelections: 1, maxSelections: 1 },
  })
  const extra = async (groupId: string, name: string) =>
    (await prisma.modifier.create({ data: { groupId, name, price: new Prisma.Decimal(5) } })).id
  verde = await extra(salsas.id, 'Verde')
  roja = await extra(salsas.id, 'Roja')
  maiz = await extra(tortilla.id, 'Maíz')
  await prisma.productModifierGroup.createMany({
    data: [
      { productId: flautas, groupId: salsas.id, displayOrder: 0 },
      { productId: flautas, groupId: tortilla.id, displayOrder: 1 },
    ],
  })
})

afterAll(async () => {
  if (!venueId) return // sin fixture, un deleteMany sin filtro borraría la tabla entera
  await prisma.activityLog.deleteMany({ where: { venueId } })
  await prisma.orderItemModifier.deleteMany({ where: { orderItem: { order: { venueId } } } })
  await prisma.orderItem.deleteMany({ where: { order: { venueId } } })
  await prisma.order.deleteMany({ where: { venueId } })
  await prisma.productModifierGroup.deleteMany({ where: { product: { venueId } } })
  await prisma.modifierGroup.deleteMany({ where: { venueId } })
  await prisma.product.deleteMany({ where: { venueId } })
  await prisma.menuCategory.deleteMany({ where: { venueId } })
  await prisma.staffVenue.deleteMany({ where: { venueId } })
  await prisma.venue.deleteMany({ where: { id: venueId } })
  if (staffId) await prisma.staff.deleteMany({ where: { id: staffId } })
  if (organizationId) await prisma.organization.deleteMany({ where: { id: organizationId } })
})

const marcasDe = (orderId: string) =>
  prisma.activityLog.findMany({ where: { venueId, action: 'VENTA_EXTRAS_FUERA_DE_REGLA', entityId: orderId }, take: 10 })

const desdeLaTpv = (modifierIds: string[], appVersionCode: number | null) =>
  ventaDeLaTpv(venueId, {
    staffId,
    externalId: `tpv-${randomUUID()}`,
    items: [{ productId: flautas, quantity: 1, modifierIds }],
    subtotal: 100 + modifierIds.length * 5,
    taxAmount: 0,
    discount: 0,
    total: 100 + modifierIds.length * 5,
    appVersionCode,
  } as any)

describe('D13 · límites de los grupos de extras al crear la venta (Postgres real)', () => {
  it('TPV que entiende el rechazo: dos salsas con máximo 1 ⇒ 400 EXTRAS_FUERA_DE_REGLA y no se crea la orden', async () => {
    const antes = await prisma.order.count({ where: { venueId } })
    const error = await desdeLaTpv([verde, roja, maiz], TPV_QUE_ENTIENDE_EL_RECHAZO_DE_EXTRAS).catch(e => e)
    expect(error).toMatchObject({ statusCode: 400, code: 'EXTRAS_FUERA_DE_REGLA' })
    expect(error.message).toContain('«Flautas»: «Salsas» permite elegir máximo 1 y la venta trae 2')
    expect(await prisma.order.count({ where: { venueId } })).toBe(antes)
  })

  it('TPV que entiende el rechazo: sin la tortilla obligatoria ⇒ 400', async () => {
    const error = await desdeLaTpv([verde], TPV_QUE_ENTIENDE_EL_RECHAZO_DE_EXTRAS).catch(e => e)
    expect(error).toMatchObject({ statusCode: 400, code: 'EXTRAS_FUERA_DE_REGLA' })
    expect(error.message).toContain('«Tortilla» es obligatorio')
  })

  it('TPV de hoy (2.22.5): dos salsas con máximo 1 se crean y quedan marcadas (founder, 2-dic, «A»)', async () => {
    const orden = await desdeLaTpv([verde, roja, maiz], 138)
    expect(await prisma.orderItemModifier.count({ where: { orderItem: { orderId: orden.id } } })).toBe(3)
    expect(await marcasDe(orden.id)).toHaveLength(1)
  })

  it('TPV anterior a la 2.14.0: se crea y queda marcada en la bitácora, sin staffId', async () => {
    const orden = await desdeLaTpv([verde], 122)
    const marcas = await marcasDe(orden.id)
    expect(marcas).toHaveLength(1)
    expect(marcas[0].staffId).toBeNull()
    expect((marcas[0].data as any).faltas).toEqual([expect.stringContaining('«Tortilla» es obligatorio')])
  })

  it('POS de ANDROID en línea: dos salsas se guardan tal cual y quedan marcadas', async () => {
    const venta = await ventaDelPos(venueId, {
      staffId,
      externalId: `pos-${randomUUID()}`,
      source: 'AVOQADO_ANDROID',
      items: [{ productId: flautas, quantity: 1, modifierIds: [verde, roja, maiz] }],
    } as any)
    expect(await prisma.orderItemModifier.count({ where: { orderItem: { orderId: venta.id } } })).toBe(3)
    const marcas = await marcasDe(venta.id)
    expect(marcas).toHaveLength(1)
    expect(marcas[0].data).toMatchObject({
      faltas: ['«Flautas»: «Salsas» permite elegir máximo 1 y la venta trae 2'],
      isOfflineReplay: false,
    })
  })

  it('regresión: dentro de los límites, la TPV que entiende el rechazo crea la orden y nadie marca nada', async () => {
    const orden = await desdeLaTpv([verde, maiz], TPV_QUE_ENTIENDE_EL_RECHAZO_DE_EXTRAS)
    expect(orden.id).toBeTruthy()
    expect(await marcasDe(orden.id)).toEqual([])
  })
})
