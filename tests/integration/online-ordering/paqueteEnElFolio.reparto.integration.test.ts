/**
 * Integración (base REAL desechable) — hz:433063d4:D18, regla (1): el descuento de cuenta no toca el renglón del paquete.
 *
 * Por el camino real: el recálculo (`recalculateOrderTotals`) lee los renglones de la base con la proyección del reparto
 * (`RENGLON_PARA_REPARTO_SELECT`), re-deriva el % sobre lo que no es paquete y sincroniza los repartos en la misma transacción.
 */
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { recalculateOrderTotals } from '@/services/mobile/comp-item.mobile.service'
import { comoJson, leerReparto, nuevoRepartoDeCuenta } from '@/services/shared/repartoDescuento'

const RUN = Date.now()

describe('Paquete en el folio: el descuento de cuenta no toca el paquete (integración, base real)', () => {
  let orgId: string | undefined
  let venueId: string | undefined
  let shakeProductId: string
  let packId: string
  let n = 0

  beforeAll(async () => {
    const org = await prisma.organization.create({
      data: { name: 'ITEST Paquete reparto', email: `itest-paquete-reparto-${RUN}@test.com`, phone: '5550000000' },
    })
    orgId = org.id
    const venue = await prisma.venue.create({
      data: {
        name: 'ITEST Paquete reparto',
        slug: `itest-paquete-reparto-${RUN}`,
        organizationId: org.id,
        address: 'X',
        city: 'X',
        state: 'X',
        country: 'MX',
        zipCode: '00000',
        timezone: 'America/Mexico_City',
        status: 'TRIAL' as any,
      },
      select: { id: true },
    })
    venueId = venue.id
    const category = await prisma.menuCategory.create({ data: { venueId, name: 'Bebidas', slug: `bebidas-${RUN}` } })
    const clase = await prisma.product.create({
      data: { venueId, sku: `CL-${RUN}`, name: 'Yoga', type: 'CLASS', categoryId: category.id, price: new Prisma.Decimal(200) },
      select: { id: true },
    })
    const shake = await prisma.product.create({
      data: { venueId, sku: `SH-${RUN}`, name: 'Shake', categoryId: category.id, price: new Prisma.Decimal(100) },
      select: { id: true },
    })
    shakeProductId = shake.id
    const pack = await prisma.creditPack.create({
      data: {
        venueId,
        name: '10 clases',
        price: new Prisma.Decimal(1000),
        validityDays: 30,
        items: { create: [{ productId: clase.id, quantity: 10 }] },
      },
      select: { id: true },
    })
    packId = pack.id
  })

  afterAll(async () => {
    if (!venueId) return
    const step = (fn: () => Promise<unknown>) => fn().catch(() => {})
    await step(() => prisma.orderDiscount.deleteMany({ where: { order: { venueId } } }))
    // Antes que el paquete: el renglón lo referencia con RESTRICT.
    await step(() => prisma.orderItem.deleteMany({ where: { order: { venueId } } }))
    await step(() => prisma.order.deleteMany({ where: { venueId } }))
    await step(() => prisma.creditPackItem.deleteMany({ where: { creditPack: { venueId } } }))
    await step(() => prisma.creditPack.deleteMany({ where: { venueId } }))
    await step(() => prisma.product.deleteMany({ where: { venueId } }))
    await step(() => prisma.menuCategory.deleteMany({ where: { venueId } }))
    await step(() => prisma.venue.deleteMany({ where: { id: venueId } }))
    if (orgId) await step(() => prisma.organization.deleteMany({ where: { id: orgId } }))
    await prisma.$disconnect()
  })

  /** Un folio con su shake de $100 y, si se pide, su paquete de $1,000; y un 10 % de cuenta guardado con el importe dado. */
  const folio = async (conPaquete: boolean, guardado: number) => {
    n += 1
    const total = conPaquete ? 1100 : 100
    const order = await prisma.order.create({
      data: {
        venueId: venueId!,
        orderNumber: `ITEST-PRP-${RUN}-${n}`,
        subtotal: new Prisma.Decimal(total),
        taxAmount: new Prisma.Decimal(0),
        discountAmount: new Prisma.Decimal(guardado),
        total: new Prisma.Decimal(total - guardado),
      },
      select: { id: true },
    })
    const shake = await prisma.orderItem.create({
      data: {
        orderId: order.id,
        productId: shakeProductId,
        quantity: 1,
        productName: 'Shake',
        unitPrice: new Prisma.Decimal(100),
        total: new Prisma.Decimal(100),
        taxAmount: new Prisma.Decimal(0),
      },
      select: { id: true },
    })
    const paquete = conPaquete
      ? await prisma.orderItem.create({
          data: {
            orderId: order.id,
            productId: null,
            creditPackId: packId,
            quantity: 1,
            productName: '10 clases',
            unitPrice: new Prisma.Decimal(1000),
            total: new Prisma.Decimal(1000),
            taxAmount: new Prisma.Decimal(0),
          },
          select: { id: true },
        })
      : null
    const descuento = await prisma.orderDiscount.create({
      data: {
        orderId: order.id,
        type: 'PERCENTAGE',
        name: '10 % de la cuenta',
        value: new Prisma.Decimal(10),
        amount: new Prisma.Decimal(guardado),
        taxReduction: 0,
        isManual: true,
        appliedToItemIds: [],
        reparto: comoJson(nuevoRepartoDeCuenta({ conPromociones: false })),
      },
      select: { id: true },
    })
    return { orderId: order.id, shakeId: shake.id, paqueteId: paquete?.id ?? null, descuentoId: descuento.id }
  }

  const recalcular = (orderId: string) => prisma.$transaction(tx => recalculateOrderTotals(orderId, 0, 0, tx))

  it('10 % de la cuenta sobre shake $100 + paquete $1,000 guardados: la rederivación da $10 y el paquete queda en $0', async () => {
    // Guardado con el importe sobre todo el folio ($110): el recálculo lo corrige sobre lo que no es paquete.
    const f = await folio(true, 110)
    const totales = await recalcular(f.orderId)
    expect(totales.discountAmount).toBe(10)
    expect(totales.total).toBe(1090)
    const fila = await prisma.orderDiscount.findUniqueOrThrow({ where: { id: f.descuentoId }, select: { amount: true, reparto: true } })
    expect(Number(fila.amount)).toBe(10)
    expect(leerReparto(fila.reparto)?.renglones).toEqual({ [f.shakeId]: 1000 })
    expect(leerReparto(fila.reparto)?.renglones[f.paqueteId!]).toBeUndefined()
  })

  it('una cuenta sin paquete: el 10 % del shake $100 da $10 como hoy', async () => {
    const f = await folio(false, 10)
    const totales = await recalcular(f.orderId)
    expect(totales.discountAmount).toBe(10)
    expect(totales.total).toBe(90)
    const fila = await prisma.orderDiscount.findUniqueOrThrow({ where: { id: f.descuentoId }, select: { amount: true, reparto: true } })
    expect(Number(fila.amount)).toBe(10)
    expect(leerReparto(fila.reparto)?.renglones).toEqual({ [f.shakeId]: 1000 })
  })
})
