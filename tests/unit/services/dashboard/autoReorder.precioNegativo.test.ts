/**
 * D41 · T0b (hz:77bc0e80:D41), Codex t0b-r3 #2 y r4 #1: el reorden copiaba a una orden APROBADA (y la mandaba al proveedor) la
 * tarifa activa del proveedor aunque fuera negativa: −$10 × 10 kg daba un renglón de −$100 y una orden de −$116. Hoy el panel y
 * el chatbot exigen tarifa positiva; esto cubre una guardada antes. Se corta en el ORIGEN: esa tarifa no se recomienda, así que
 * el insumo queda «sin proveedor» y el tope diario, el conteo y la bitácora de la corrida lo tratan como siempre.
 */
import { prismaMock } from '../../../__helpers__/setup'
import { getSupplierRecommendations } from '@/services/dashboard/supplier.service'

const VENUE = 'clvenue000000000000000001'
const RM = 'clrm00000000000000000001'

describe('recomendación de proveedor (la usa el reorden)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    prismaMock.rawMaterial.findFirst.mockResolvedValue({ id: RM, venueId: VENUE })
    prismaMock.supplier.findMany.mockResolvedValue([])
  })

  it('pide a la base sólo tarifas activas de $0 o más, en el filtro y en lo que trae', async () => {
    await getSupplierRecommendations(VENUE, RM, 10)
    const args = prismaMock.supplier.findMany.mock.calls[0][0]
    expect(args.where.pricing.some).toMatchObject({ rawMaterialId: RM, active: true, pricePerUnit: { gte: 0 } })
    expect(args.include.pricing.where).toMatchObject({ rawMaterialId: RM, active: true, pricePerUnit: { gte: 0 } })
  })

  it('sin tarifas válidas no recomienda a nadie (el insumo queda «sin proveedor»)', async () => {
    await expect(getSupplierRecommendations(VENUE, RM, 10)).resolves.toEqual([])
  })
})
