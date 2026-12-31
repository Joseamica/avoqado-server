import { Prisma } from '@prisma/client'
import { getRawMaterials } from '@/services/dashboard/rawMaterial.service'
import prisma from '@/utils/prismaClient'

jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: { rawMaterial: { findMany: jest.fn() }, rawMaterialMovement: { groupBy: jest.fn() } },
}))

// hz:0b619e8b:D1: dos `Decimal` con `<=` se comparan como texto: 9 contra 10 no salía y 100 contra 20 sí.
const insumo = (id: string, existencia: number, punto: number) => ({
  id,
  currentStock: new Prisma.Decimal(existencia),
  reorderPoint: new Prisma.Decimal(punto),
})

it('«existencias bajas» compara números: igual o debajo del punto de reorden', async () => {
  ;(prisma.rawMaterialMovement.groupBy as jest.Mock).mockResolvedValue([])
  ;(prisma.rawMaterial.findMany as jest.Mock).mockResolvedValue([
    insumo('9 de 10', 9, 10),
    insumo('100 de 20', 100, 20),
    insumo('20 de 20', 20, 20),
    insumo('-3 de 10', -3, 10),
    insumo('2.5 de 10', 2.5, 10),
  ])

  const bajos = await getRawMaterials('v1', { lowStock: true })

  expect(bajos.map(r => r.id)).toEqual(['9 de 10', '20 de 20', '-3 de 10', '2.5 de 10'])
})
