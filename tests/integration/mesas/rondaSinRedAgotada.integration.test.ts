/**
 * hz:e9a77248:D6 — la ronda que el POS mandó SIN RED no se rechaza por «agotado» al volver la red. Postgres REAL.
 *
 * El caso: el mesero agrega un producto de receta sin red; mientras tanto el insumo se acabó (otra caja vendió lo último). Al volver
 * la red la cola reproduce la ronda: antes salía REJECTED («está agotado») y caía en cuarentena, aunque lo servido ya estaba en la
 * mesa. Ahora la ronda de la cola entra a la cuenta. La ronda CON red del mismo producto sigue rechazándose como siempre.
 */
import { randomUUID } from 'crypto'
import prisma from '@/utils/prismaClient'
import { processIntents } from '@/services/mobile/sync.mobile.service'
import { assignTable } from '@/services/tpv/table.tpv.service'
import { addItemsToOrder } from '@/services/tpv/order.tpv.service'
import { setupLimitedStock } from '@tests/helpers/inventory-test-helpers'
import { applySalePosting, createSalePostingInTx } from '@/services/inventory/inventoryPosting.service'

jest.mock('@/communication/sockets', () => ({ __esModule: true, default: { getBroadcastingService: () => null } }))
jest.setTimeout(60_000)

const fixture = `d6a-${randomUUID().slice(0, 8)}`
let venueId: string
let mesero: string
let agotado: string
let insumo: string
let seq = 0

async function cuentaAbierta(): Promise<string> {
  const t = await prisma.table.create({ data: { venueId, number: randomUUID().slice(0, 6), capacity: 4, qrCode: randomUUID() } })
  return (await assignTable(venueId, t.id, mesero, 2)).order.id
}

beforeAll(async () => {
  const org = await prisma.organization.create({ data: { name: fixture, email: `${fixture}@example.test`, phone: '' } })
  venueId = (
    await prisma.venue.create({ data: { organizationId: org.id, name: fixture, slug: fixture, type: 'RESTAURANT', status: 'TRIAL' } })
  ).id
  await prisma.venueSettings.create({ data: { venueId, enableShifts: false, requirePinLogin: false } })
  mesero = (await prisma.staff.create({ data: { email: `m-${fixture}@staff.test`, firstName: 'Mesero', lastName: 'Uno', active: true } }))
    .id
  await prisma.staffVenue.create({ data: { venueId, staffId: mesero, role: 'WAITER' } })
  const cat = await prisma.menuCategory.create({ data: { venueId, name: 'Pan', slug: `pan-${fixture}` } })
  // 1 kg en el almacén y la pieza pide 5 kg: no alcanza ni para una.
  const limitado = await setupLimitedStock(venueId, cat.id, mesero, {
    productName: `Concha ${fixture}`,
    stockQuantity: 1,
    recipeQuantity: 5,
    costPerUnit: 5,
  })
  agotado = limitado.product.id
  insumo = limitado.rawMaterial.id
})
afterAll(async () => {
  await prisma.$disconnect()
}) // Se conservan las filas únicas de esta corrida como evidencia.

describe('D6 · ronda sin red de un producto que se agotó', () => {
  it('la cola la reproduce: ACKED y el renglón queda en la cuenta', async () => {
    const orderId = await cuentaAbierta()
    const [ack] = await processIntents({
      venueId,
      staffId: mesero,
      deviceId: `tablet-${fixture}`,
      intents: [
        {
          id: randomUUID(),
          seq: ++seq,
          type: 'ADD_ITEMS',
          payload: { orderId, items: [{ productId: agotado, quantity: 1 }] },
          createdAtLocal: Date.now() - 60_000,
        } as any,
      ],
      authorizeIntent: () => true,
    })

    expect(ack.status).toBe('ACKED')
    expect(await prisma.orderItem.count({ where: { orderId, productId: agotado } })).toBe(1)

    // Lo encontró /full-testingv2 (H1): al cobrar esa cuenta el insumo también baja, aunque no alcance (D14): 1 kg − 5 kg = −4.
    const item = await prisma.orderItem.findFirstOrThrow({ where: { orderId, productId: agotado } })
    const posting = await prisma.$transaction(tx =>
      createSalePostingInTx(tx, { venueId, orderId, items: [{ id: item.id, productId: agotado, quantity: 1, modifiers: [] as any }] }),
    )
    await applySalePosting(posting.id)
    const linea = await prisma.inventoryPostingLine.findFirstOrThrow({ where: { postingId: posting.id } })
    expect(linea.status).toBe('APPLIED')
    const { currentStock } = await prisma.rawMaterial.findUniqueOrThrow({ where: { id: insumo }, select: { currentStock: true } })
    expect(Number(currentStock)).toBe(-4)
  })

  it('la ronda con red del mismo producto sigue rechazándose por «agotado»', async () => {
    const orderId = await cuentaAbierta()
    const { version } = await prisma.order.findUniqueOrThrow({ where: { id: orderId }, select: { version: true } })

    await expect(
      addItemsToOrder(venueId, orderId, [{ productId: agotado, quantity: 1, externalId: `sync:${randomUUID()}:0` }] as any, version, true),
    ).rejects.toThrow('agotado')
    expect(await prisma.orderItem.count({ where: { orderId } })).toBe(0)
  })
})
