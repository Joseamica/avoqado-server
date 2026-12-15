// tests/integration/commission/repartoGuardado.integration.test.ts
/**
 * 🔴 hz:ab1ad31d:D1 (founder «a», 14-dic): la comisión por categoría en «Lo cobrado» lee el reparto que dejó el escritor de
 * siempre (`sincronizarRepartos`), contra Postgres REAL y por el camino de la terminal (efecto durable + worker). Antes juntaba
 * los descuentos de orden y los repartía por neto: un Pan regalado por el premio de sellos y un Café con 10 % daban $45 al café.
 *
 * Correr (en la nube, con su propia base): npx jest --selectProjects integration \
 *   --runTestsByPath tests/integration/commission/repartoGuardado.integration.test.ts --ci
 */
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { nuevoRepartoDeCuenta, nuevoRepartoDirigido, leerReparto } from '@/services/shared/repartoDescuento'
import { sincronizarRepartos } from '@/services/shared/repartoDescuentoTx'
import {
  asegurarBaseDePrueba,
  borrarMundoComisiones,
  categoria,
  cobro,
  crearMundoComisiones,
  MundoComisiones,
  orden,
  planear,
  procesarEfectos,
  ventaNetaDeLaPoliza,
} from './_mundoComisiones'

const D = (n: number) => new Prisma.Decimal(n)

let m: MundoComisiones
beforeAll(asegurarBaseDePrueba)
afterEach(async () => {
  const mundo = m
  m = undefined as unknown as MundoComisiones
  await borrarMundoComisiones(mundo)
})

/** Los renglones de la orden por categoría (cada prueba usa una categoría por renglón). */
async function renglonesPorCategoria(orderId: string): Promise<Record<string, string>> {
  const items = await prisma.orderItem.findMany({
    where: { orderId },
    select: { id: true, product: { select: { categoryId: true } } },
    take: 10,
  })
  return Object.fromEntries(items.map(i => [i.product!.categoryId, i.id]))
}

/** Escribe las filas y deja que el escritor de siempre fije sus centavos, como al aplicar un descuento en la caja. */
async function descuentos(
  orderId: string,
  filas: Array<{ name: string; type: 'FIXED_AMOUNT' | 'PERCENTAGE'; value: number; amount: number; reparto: unknown }>,
) {
  const ids: string[] = []
  for (const f of filas) {
    const fila = await prisma.orderDiscount.create({
      data: { orderId, type: f.type, name: f.name, value: D(f.value), amount: D(f.amount), reparto: f.reparto as Prisma.InputJsonValue },
    })
    ids.push(fila.id)
  }
  await prisma.$transaction(tx => sincronizarRepartos(tx, orderId))
  return ids
}

async function baseDelCobro(orderId: string, monto: number, configId: string) {
  const p = await cobro(m, orderId, monto)
  await planear(p)
  await procesarEfectos(m)
  return (
    await prisma.commissionCalculation.findFirstOrThrow({ where: { venueId: m.venueId, paymentId: p, configId } })
  ).baseAmount.toFixed(2)
}

describe('D1 · la base por categoría sigue el reparto guardado (Postgres real)', () => {
  it('🔴 premio de sellos (Pan gratis) + 10 % de cuenta: el café comisiona $90 (antes $45)', async () => {
    m = await crearMundoComisiones('d1-premio')
    const [pan, cafe] = [await categoria(m), await categoria(m)]
    await prisma.commissionConfig.update({ where: { id: m.configId }, data: { filterByCategories: true, categoryIds: [cafe] } })
    const orderId = await orden(m, {
      subtotal: 200,
      discountAmount: 110,
      renglones: [
        { categoryId: pan, precio: 100 },
        { categoryId: cafe, precio: 100 },
      ],
    })
    const r = await renglonesPorCategoria(orderId)
    const [premio, diez] = await descuentos(orderId, [
      {
        name: 'Premio de sellos',
        type: 'FIXED_AMOUNT',
        value: 100,
        amount: 100,
        reparto: nuevoRepartoDirigido(100, { [r[pan]]: 100 }, { espejo: false, regalo: true }),
      },
      { name: '10 %', type: 'PERCENTAGE', value: 10, amount: 10, reparto: nuevoRepartoDeCuenta({ conPromociones: true }) },
    ])
    // Lo que dejó el escritor: el premio en el Pan y el 10 % entero en el Café.
    const guardado = await prisma.orderDiscount.findMany({ where: { orderId }, select: { id: true, reparto: true }, take: 10 })
    const de = (id: string) => leerReparto(guardado.find(g => g.id === id)!.reparto)!.renglones
    expect(de(premio)).toEqual({ [r[pan]]: 10000 })
    expect(de(diez)).toEqual({ [r[cafe]]: 1000 })

    expect(await baseDelCobro(orderId, 90, m.configId)).toBe('90.00')
  })

  it('🔴 $10 dirigidos sólo al café + postre $100: el café comisiona $90 y el postre $100 (antes $95 y $95)', async () => {
    m = await crearMundoComisiones('d1-dirigido')
    const [cafe, postre] = [await categoria(m), await categoria(m)]
    await prisma.commissionConfig.update({
      where: { id: m.configId },
      data: { filterByCategories: true, categoryIds: [cafe], priority: 10 },
    })
    const delPostre = await prisma.commissionConfig.create({
      data: {
        venueId: m.venueId,
        name: 'Postres 10 %',
        createdById: m.owner,
        recipient: 'PROCESSOR',
        defaultRate: D(0.1),
        includeTax: true,
        filterByCategories: true,
        categoryIds: [postre],
        effectiveFrom: new Date('2020-01-01T00:00:00Z'),
      },
    })
    const orderId = await orden(m, {
      subtotal: 200,
      discountAmount: 10,
      renglones: [
        { categoryId: cafe, precio: 100 },
        { categoryId: postre, precio: 100 },
      ],
    })
    const r = await renglonesPorCategoria(orderId)
    await descuentos(orderId, [
      {
        name: '$10 al café',
        type: 'FIXED_AMOUNT',
        value: 10,
        amount: 10,
        reparto: nuevoRepartoDirigido(10, { [r[cafe]]: 100 }, { espejo: false }),
      },
    ])
    const p = await cobro(m, orderId, 190)
    await planear(p)
    await procesarEfectos(m)
    const base = async (configId: string) =>
      (await prisma.commissionCalculation.findFirstOrThrow({ where: { venueId: m.venueId, paymentId: p, configId } })).baseAmount.toFixed(2)
    expect([await base(m.configId), await base(delPostre.id)]).toEqual(['90.00', '100.00'])
  })

  it('🔴 Codex r1 #3: con IVA mixto, «sin IVA» por categoría suma lo mismo que la póliza ($50 + $116 = $166; antes $75 + $87)', async () => {
    // $116 al 16 % con $58 dirigidos + $116 al 0 %: el cliente paga $174. Sin IVA: $58 / 1.16 = $50 y $116.
    m = await crearMundoComisiones('d1-iva', { includeTax: false })
    const [c16, c0] = [await categoria(m), await categoria(m)]
    await prisma.commissionConfig.update({
      where: { id: m.configId },
      data: { filterByCategories: true, categoryIds: [c16], priority: 10 },
    })
    const delCero = await prisma.commissionConfig.create({
      data: {
        venueId: m.venueId,
        name: 'Tasa 0 %',
        createdById: m.owner,
        recipient: 'PROCESSOR',
        defaultRate: D(0.1),
        includeTax: false,
        filterByCategories: true,
        categoryIds: [c0],
        effectiveFrom: new Date('2020-01-01T00:00:00Z'),
      },
    })
    const orderId = await orden(m, {
      subtotal: 232,
      discountAmount: 58,
      renglones: [
        { categoryId: c16, precio: 116 },
        { categoryId: c0, precio: 116, tratamiento: 'IVA_0' },
      ],
      dirigidos: [{ monto: 58, renglon: 0 }],
    })
    const p = await cobro(m, orderId, 174)
    await planear(p)
    await procesarEfectos(m)
    const base = async (configId: string) =>
      (await prisma.commissionCalculation.findFirstOrThrow({ where: { venueId: m.venueId, paymentId: p, configId } })).baseAmount.toFixed(2)
    expect([await base(m.configId), await base(delCero.id)]).toEqual(['50.00', '116.00'])
    expect(await ventaNetaDeLaPoliza(p)).toBe('166.00')
  })
})
