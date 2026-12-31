/**
 * hz:15ec4b14:D17 — una promoción editada y publicada a la vez nunca queda en la caja con algo que nadie revisó. Contra Postgres REAL: el
 * candado de la fila y la hora de su última edición son lo que se prueba.
 */
import { updatePromotionBodySchema } from '@/schemas/dashboard/promotion.schema'
import {
  archivePromotion,
  createPromotion,
  publishPromotion,
  unarchivePromotion,
  updatePromotion,
} from '@/services/dashboard/promotion.dashboard.service'
import prisma from '@/utils/prismaClient'

import { limpiarNegocios, nuevoNegocio } from '../fiscal/exclusionContable.fixtures'

jest.setTimeout(120_000)

const preparar = async () => {
  const { venueId } = await nuevoNegocio({ contabilidad: false })
  const categoria = await prisma.menuCategory.create({ data: { venueId, name: 'Bebidas', slug: 'bebidas' } })
  const producto = await prisma.product.create({ data: { venueId, categoryId: categoria.id, name: 'Americano', sku: 'AME', price: 50 } })
  const cuerpo = (quantity: number) => ({
    name: '2x1',
    type: 'BUNDLE' as const,
    pricingMode: 'PER_UNIT' as const,
    price: 0,
    displayOrder: 0,
    daysOfWeek: [],
    groups: [{ name: 'Bebida', options: [{ productId: producto.id, quantity, chargedQuantity: 1, priceDelta: 0 }] }],
  })
  const promo = await createPromotion(venueId, cuerpo(2) as any)
  /** Como llega del panel: por la ruta, con la hora en texto. */
  const editar = (quantity: number, vista?: { updatedAt: Date }) =>
    updatePromotion(
      venueId,
      promo.id,
      updatePromotionBodySchema.parse({
        ...cuerpo(quantity),
        ...(vista ? { seenUpdatedAt: JSON.parse(JSON.stringify(vista.updatedAt)) } : {}),
      }),
    )
  const hoy = async () => {
    const p = await prisma.promotion.findUniqueOrThrow({ where: { id: promo.id }, include: { groups: { include: { options: true } } } })
    return [p.status, p.groups[0].options[0].quantity]
  }
  return { venueId, promo, editar, hoy }
}

afterAll(async () => {
  await prisma.promotion.deleteMany({ where: { name: '2x1', groups: { some: { options: { some: { product: { sku: 'AME' } } } } } } })
  await limpiarNegocios()
  await prisma.$disconnect()
})

it('🔴 publicar y editar a 1 y 1 al mismo tiempo: gana una, y nunca queda publicada una que no regala nada', async () => {
  for (let i = 0; i < 12; i++) {
    const { venueId, promo, editar, hoy } = await preparar()
    await Promise.allSettled([publishPromotion(venueId, promo.id), editar(1)])
    expect(await hoy()).not.toEqual(['PUBLISHED', 1])
  }
})

it('🔴 con una ventana abierta desde antes no se guarda encima, aunque la hayan archivado y vuelto a publicar', async () => {
  const { venueId, promo, editar, hoy } = await preparar()
  const vista: any = await publishPromotion(venueId, promo.id)
  await archivePromotion(venueId, promo.id)
  await unarchivePromotion(venueId, promo.id)
  await publishPromotion(venueId, promo.id)
  await expect(editar(3, vista)).rejects.toThrow(/cambió desde que la abriste/)
  expect(await hoy()).toEqual(['PUBLISHED', 2])
})

it('quien la abre y la guarda dos veces seguidas no se estorba solo', async () => {
  const { promo, editar, hoy } = await preparar()
  const primera: any = await editar(3, promo as any)
  await editar(4, primera)
  expect(await hoy()).toEqual(['DRAFT', 4])
})
