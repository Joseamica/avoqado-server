/**
 * Integración (base REAL) — de qué pedido viene cada crédito, y la vigencia desde la primera clase (hz:a5bfc2b4:D1).
 *
 * La tienda gasta créditos al pedir. El gasto y el regreso del MISMO pedido (`orderId`, o `guardadoId` si se prepara al llegar) son un solo
 * uso: uno cancelado no deja empezado el paquete, y uno vivo lo empieza a la hora en que se pidió. La regla de las reservas, en
 * `vigenciaPrimeraClase.integration.test.ts`.
 */
import '../../__helpers__/integration-setup'

import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { recalcularVigencia, usosVivos, vencimientoDesde } from '@/services/credits/vigenciaDesdePrimeraClase'

const RUN = Date.now()
const ZONA = 'America/Mexico_City'
const HORA = new Date('2027-01-15T15:00:00Z')
const DESPUES = new Date('2027-01-20T15:00:00Z')

describe('hz:a5bfc2b4:D1 · vigencia de un paquete gastado en pedidos (base real)', () => {
  let orgId: string | undefined
  let venueId: string | undefined
  let ana: string
  let pack: string
  let shake: string
  let orderId: string
  let otroOrderId: string
  let guardadoId: string
  let compraId: string
  let saldoId: string

  beforeAll(async () => {
    orgId = (
      await prisma.organization.create({
        data: { name: 'ITEST Vigencia Pedidos Org', email: `itest-vigencia-pedidos-${RUN}@test.com`, phone: '5550000000' },
      })
    ).id
    venueId = (
      await prisma.venue.create({
        data: {
          name: 'ITEST Vigencia Pedidos',
          slug: `itest-vigencia-pedidos-${RUN}`,
          organizationId: orgId,
          address: 'X',
          city: 'X',
          state: 'X',
          country: 'MX',
          zipCode: '00000',
          timezone: ZONA,
          status: 'TRIAL',
        },
        select: { id: true },
      })
    ).id
    const categoria = await prisma.menuCategory.create({ data: { venueId, name: 'Bebidas', slug: `bebidas-vigencia-${RUN}` } })
    shake = (
      await prisma.product.create({
        data: { venueId, sku: `VPED-${RUN}`, name: 'Shake', categoryId: categoria.id, price: new Prisma.Decimal(100) },
        select: { id: true },
      })
    ).id
    ana = (await prisma.customer.create({ data: { venueId, email: `ana-vigencia-pedidos-${RUN}@test.com`, firstName: 'Ana' } })).id
    pack = (await prisma.creditPack.create({ data: { venueId, name: '10 shakes', price: new Prisma.Decimal(1000) } })).id
    const pedido = async (n: number) =>
      (
        await prisma.order.create({
          data: {
            venueId: venueId!,
            orderNumber: `ITEST-VPED-${RUN}-${n}`,
            subtotal: new Prisma.Decimal(100),
            taxAmount: new Prisma.Decimal(0),
            total: new Prisma.Decimal(100),
            customerId: ana,
          },
          select: { id: true },
        })
      ).id
    orderId = await pedido(1)
    otroOrderId = await pedido(2)
    guardadoId = (
      await prisma.onlineOrderGuardado.create({
        data: {
          venueId,
          folio: `G${String(RUN).slice(-4)}`,
          trackingToken: `itest-vigencia-pedidos-${RUN}`,
          idempotencyKey: `itest-${RUN}`,
          requestHash: `itest-${RUN}`,
          request: {},
          total: new Prisma.Decimal(100),
          verifiedPhone: '+525550000000',
          customerId: ana,
          valeHasta: DESPUES,
        },
        select: { id: true },
      })
    ).id
  })

  beforeEach(async () => {
    const compra = await prisma.creditPackPurchase.create({
      data: {
        venueId: venueId!,
        customerId: ana,
        creditPackId: pack,
        amountPaid: new Prisma.Decimal(1000),
        daysFromFirstClass: 30,
        itemBalances: { create: { productId: shake, originalQuantity: 10, remainingQuantity: 10 } },
      },
      select: { id: true, itemBalances: { select: { id: true } } },
    })
    compraId = compra.id
    saldoId = compra.itemBalances[0].id
  })

  afterAll(async () => {
    const paso = (fn: () => Promise<unknown>) => fn().catch(() => {})
    if (venueId) {
      const where = { venueId }
      await paso(() => prisma.creditTransaction.deleteMany({ where }))
      await paso(() => prisma.creditItemBalance.deleteMany({ where: { creditPackPurchase: where } }))
      await paso(() => prisma.creditPackPurchase.deleteMany({ where }))
      await paso(() => prisma.creditPack.deleteMany({ where }))
      await paso(() => prisma.onlineOrderGuardado.deleteMany({ where }))
      await paso(() => prisma.order.deleteMany({ where }))
      await paso(() => prisma.product.deleteMany({ where }))
      await paso(() => prisma.menuCategory.deleteMany({ where }))
      await paso(() => prisma.customer.deleteMany({ where }))
      await paso(() => prisma.venue.deleteMany({ where: { id: venueId } }))
    }
    if (orgId) await paso(() => prisma.organization.deleteMany({ where: { id: orgId } }))
  })

  type Mov = Pick<Prisma.CreditTransactionUncheckedCreateInput, 'type' | 'quantity' | 'orderId' | 'guardadoId' | 'createdAt'>
  const mov = (m: Mov) =>
    prisma.creditTransaction.create({
      data: { venueId: venueId!, customerId: ana, creditPackPurchaseId: compraId, creditItemBalanceId: saldoId, ...m },
    })
  const vence = async () => (await prisma.$transaction(tx => recalcularVigencia(tx, [compraId]))).get(compraId)

  it('un pedido cancelado no deja empezado el paquete: gasto y regreso del mismo pedido se cancelan entre sí', async () => {
    await mov({ type: 'REDEEM', quantity: -1, orderId })
    await mov({ type: 'REFUND', quantity: 1, orderId })
    expect(await vence()).toBeNull()
  })

  it('lo mismo con un pedido guardado (guardadoId)', async () => {
    await mov({ type: 'REDEEM', quantity: -1, guardadoId })
    await mov({ type: 'REFUND', quantity: 1, guardadoId })
    expect(await vence()).toBeNull()
  })

  it('un guardado que ya se volvió cuenta: el regreso trae también la cuenta y sigue siendo el mismo pedido', async () => {
    await mov({ type: 'REDEEM', quantity: -1, guardadoId })
    await mov({ type: 'REFUND', quantity: 1, guardadoId, orderId })
    expect(await vence()).toBeNull()
  })

  it('un pedido vivo sí lo empieza, desde la hora en que se pidió', async () => {
    await mov({ type: 'REDEEM', quantity: -1, orderId, createdAt: HORA })
    expect(await vence()).toEqual(vencimientoDesde(HORA, 30, ZONA))
  })

  it('un pedido guardado vivo, también', async () => {
    await mov({ type: 'REDEEM', quantity: -1, guardadoId, createdAt: HORA })
    expect(await vence()).toEqual(vencimientoDesde(HORA, 30, ZONA))
  })

  it('cancelado el primer pedido, el paquete empieza con el segundo', async () => {
    await mov({ type: 'REDEEM', quantity: -1, orderId, createdAt: HORA })
    await mov({ type: 'REFUND', quantity: 1, orderId, createdAt: HORA })
    await mov({ type: 'REDEEM', quantity: -1, orderId: otroOrderId, createdAt: DESPUES })
    expect(await vence()).toEqual(vencimientoDesde(DESPUES, 30, ZONA))
  })

  it('dos canjes a mano siguen siendo dos usos (como hoy)', async () => {
    await mov({ type: 'REDEEM', quantity: -1, createdAt: HORA })
    await mov({ type: 'REDEEM', quantity: -1, createdAt: DESPUES })
    expect((await usosVivos(prisma, [compraId])).get(compraId)).toEqual([
      { reservationId: null, hora: HORA },
      { reservationId: null, hora: DESPUES },
    ])
    expect(await vence()).toEqual(vencimientoDesde(HORA, 30, ZONA))
  })
})
