import { prismaMock } from '@tests/__helpers__/setup'
import { SharedQueryService } from '@/services/dashboard/shared-query.service'
import { Prisma } from '@prisma/client'

// hz:7dc9092c:D22 — un producto sin receta que se vende por pieza (Product.cost) salía con costo $0.
describe('getProfitAnalysis — costo por receta o por pieza', () => {
  const dec = (n: number) => new Prisma.Decimal(n)

  beforeEach(() => {
    prismaMock.venue.findUnique.mockResolvedValue({ timezone: 'America/Mexico_City', currency: 'MXN' } as never)
    prismaMock.payment.aggregate.mockResolvedValue({ _sum: { amount: dec(1000) } } as never)
  })

  it('el SQL usa la receta y, si no hay, el costo por pieza del producto', async () => {
    prismaMock.$queryRaw.mockResolvedValue([] as never)
    await SharedQueryService.getProfitAnalysis('v1', 'last7days' as never)
    const sql = (prismaMock.$queryRaw.mock.calls[0][0] as unknown as string[]).join('?')
    expect(sql).toContain('quantity" * COALESCE(r."totalCost", p."cost")')
    expect(sql).not.toMatch(/quantity" \* r\."totalCost"/)
  })

  it('producto por pieza: el costo que devuelve la consulta (cantidad × costo) llega al margen', async () => {
    prismaMock.$queryRaw.mockResolvedValue([
      { productId: 'p1', productName: 'Pieza', revenue: dec(1000), cost: dec(400), quantitySold: BigInt(10) },
    ] as never)
    const r = await SharedQueryService.getProfitAnalysis('v1', 'last7days' as never)
    expect(r.totalCost).toBe(400)
    expect(r.topProfitableProducts[0].marginPercent).toBe(60)
  })
})
