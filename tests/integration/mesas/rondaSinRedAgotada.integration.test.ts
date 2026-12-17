/**
 * hz:e9a77248:D6 y hz:bddf63f4:D2 — una ronda de mesa no se rechaza por «agotado», ni la que llega de la cola ni la que se manda con
 * red. Vender con existencia 0 se puede y queda en negativo, como Square (founder, 12-ago). Postgres REAL.
 *
 * El caso: el mesero agrega un producto de receta sin red; mientras tanto el insumo se acabó (otra caja vendió lo último). Al volver
 * la red la cola reproduce la ronda: antes salía REJECTED («está agotado») y caía en cuarentena, aunque lo servido ya estaba en la
 * mesa. Con red era peor: la caja dejaba agregar el producto en 0 y al «Enviar» se rechazaba la ronda ENTERA, también lo que sí había.
 */
import { randomUUID } from 'crypto'
import prisma from '@/utils/prismaClient'
import { processIntents } from '@/services/mobile/sync.mobile.service'
import { assignTable } from '@/services/tpv/table.tpv.service'
import { addItemsToOrder } from '@/services/tpv/order.tpv.service'
import { payCashOrder } from '@/services/mobile/order.mobile.service'
import { setupLimitedStock } from '@tests/helpers/inventory-test-helpers'
import { applySalePosting, createSalePostingInTx } from '@/services/inventory/inventoryPosting.service'

jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { getBroadcastingService: () => null, broadcastToVenue: () => undefined },
}))
jest.setTimeout(60_000)

const fixture = `d6a-${randomUUID().slice(0, 8)}`
let venueId: string
let mesero: string
let agotado: string
let enCero: string
let conExistencia: string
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
  const porPiezas = async (nombre: string, existencia: number) => {
    const p = await prisma.product.create({
      data: {
        venueId,
        categoryId: cat.id,
        name: `${nombre} ${fixture}`,
        sku: `${nombre}-${fixture}`,
        price: 40,
        trackInventory: true,
        inventoryMethod: 'QUANTITY',
      },
    })
    await prisma.inventory.create({ data: { venueId, productId: p.id, currentStock: existencia, minimumStock: 0 } })
    return p.id
  }
  enCero = await porPiezas('Agua', 0)
  conExistencia = await porPiezas('Jugo', 10)
})
afterAll(async () => {
  await prisma.$disconnect()
}) // Se conservan las filas únicas de esta corrida como evidencia.

describe('una ronda de mesa con un producto agotado', () => {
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

  // hz:bddf63f4:D2: con red el SERVIDOR rechazaba la ronda ENTERA por un producto en 0, aunque la caja ya lo había dejado agregar.
  it('la ronda con red entra completa: el que marca 0 y lo demás', async () => {
    const orderId = await cuentaAbierta()
    const { version } = await prisma.order.findUniqueOrThrow({ where: { id: orderId }, select: { version: true } })
    const ronda = randomUUID()

    await addItemsToOrder(
      venueId,
      orderId,
      [
        { productId: conExistencia, quantity: 2, externalId: `sync:${ronda}:0` },
        { productId: enCero, quantity: 1, externalId: `sync:${ronda}:1` },
        { productId: agotado, quantity: 1, externalId: `sync:${ronda}:2` },
      ] as any,
      version,
      true,
    )
    const renglones = await prisma.orderItem.findMany({ where: { orderId }, select: { productId: true, quantity: true } })
    expect(new Map(renglones.map(r => [r.productId, r.quantity]))).toEqual(
      new Map([
        [conExistencia, 2],
        [enCero, 1],
        [agotado, 1],
      ]),
    )

    // Y la CAJERA la cobra de verdad: un pago, la cuenta cerrada, y lo que no había queda en negativo (0 − 1), la pieza y la receta.
    const insumoAntes = Number((await prisma.rawMaterial.findUniqueOrThrow({ where: { id: insumo } })).currentStock)
    const { total } = await prisma.order.findUniqueOrThrow({ where: { id: orderId }, select: { total: true } })
    const pago = await payCashOrder(venueId, orderId, {
      amount: Math.round(Number(total) * 100),
      tip: 0,
      staffId: mesero,
      idempotencyKey: `ronda-${orderId}`,
    })
    expect(await prisma.payment.findMany({ where: { orderId }, select: { id: true, status: true } })).toEqual([
      { id: pago.paymentId, status: 'COMPLETED' },
    ])
    expect((await prisma.order.findUniqueOrThrow({ where: { id: orderId } })).paymentStatus).toBe('PAID')

    const existencias = async () => ({
      enCero: Number((await prisma.inventory.findUniqueOrThrow({ where: { productId: enCero } })).currentStock),
      conExistencia: Number((await prisma.inventory.findUniqueOrThrow({ where: { productId: conExistencia } })).currentStock),
      insumo: Number((await prisma.rawMaterial.findUniqueOrThrow({ where: { id: insumo } })).currentStock),
    })
    const esperado = { enCero: -1, conExistencia: 8, insumo: insumoAntes - 5 }
    // El inventario baja después de contestar el cobro.
    for (let i = 0; i < 50 && JSON.stringify(await existencias()) !== JSON.stringify(esperado); i++)
      await new Promise(r => setTimeout(r, 200))
    expect(await existencias()).toEqual(esperado)
  })
})
