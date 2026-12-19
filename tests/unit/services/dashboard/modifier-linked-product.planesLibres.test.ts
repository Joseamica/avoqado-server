/**
 * Planes libres A8: los avisos de «Extra ligado a un platillo» dicen el plan de la vigente. Con la v1 (aunque la editada ya ponga la
 * función en Pro) quedan literales («Pro», «Premium»); con una v2 nombran el plan EN_VENTA de menor rango que trae la función. Los
 * CÓDIGOS (`MODIFIER_LINK_REQUIRES_PREMIUM`, `MODIFIER_LINK_DEDUCT_REQUIRES_PREMIUM`) no cambian.
 */
import { Prisma } from '@prisma/client'
import { definicionDePrueba, definicionV2DePrueba, idsDeLaVersion } from '@tests/__helpers__/planOfferFixtures'
import { prismaMock } from '../../../__helpers__/setup'

const mockVersion = jest.fn()
jest.mock('@/services/billing/planOffer', () => ({
  ...jest.requireActual('@/services/billing/planOffer'),
  versionQueCobra: () => mockVersion(),
}))
jest.mock('@/services/access/repartosDeLaOferta', () => ({
  repartoDeLaVigente: async () => ({
    FREE: [],
    PRO: ['ADVANCED_REPORTS', 'INVENTORY_TRACKING'],
    PREMIUM: ['ADVANCED_REPORTS', 'INVENTORY_TRACKING'],
  }),
}))
jest.mock('@/services/access/basePlan.service', () => ({
  ...jest.requireActual('@/services/access/basePlan.service'),
  venueHasFeatureAccess: jest.fn(),
}))
jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))
// Ola r5 (E, coherencia r3 #4): con el interruptor prendido, el plan que la compra le vendería a ESTE negocio.
let mockListos = false
jest.mock('@/services/billing/planesLibresListos', () => ({
  ...jest.requireActual('@/services/billing/planesLibresListos'),
  get PLANES_LIBRES_LISTOS() {
    return mockListos
  },
}))
const mockPrimero = jest.fn()
jest.mock('@/services/planesLibres/planQueLeSirve', () => ({
  primerPlanQueLeSirve: (_v: unknown, venueId: string) => mockPrimero(venueId),
}))

import { CreateModifierSchema, UpdateModifierSchema } from '@/schemas/dashboard/menu.schema'
import { createModifier, updateModifier } from '@/services/dashboard/menu.dashboard.service'
import { venueHasFeatureAccess } from '@/services/access/basePlan.service'

const params = {
  venueId: 'cjld2cjxh0000qzrmn831i7rn',
  modifierGroupId: 'cjld2cjxh0001qzrmn831i7ro',
  modifierId: 'cjld2cjxh0002qzrmn831i7rp',
}
const PAPAS_ID = 'cjld2cjxh0004qzrmn831i7rs'
const papas = {
  id: PAPAS_ID,
  name: 'Papas a la francesa',
  trackInventory: true,
  inventoryMethod: 'QUANTITY',
  soldByWeight: false,
  cost: new Prisma.Decimal('12.50'),
  recipe: null,
}

/** Una v2 donde BASICO_2 trae `codigo` además de lo de hoy. */
function v2ConBasico(codigo: string, estado: 'EN_VENTA' | 'OCULTO' = 'EN_VENTA') {
  const d = definicionV2DePrueba()
  const b = d.planes.find(p => p.id === 'BASICO_2')!
  b.features = [...b.features, codigo]
  b.estado = estado
  return d
}
const vigente = (definition: unknown) => mockVersion.mockResolvedValue({ versionId: 'v', number: 4, definition, respaldo: false })

const sinAcceso = (codigos: string[]) =>
  (venueHasFeatureAccess as jest.Mock).mockImplementation(async (_v: string, code: string) => !codigos.includes(code))

const ponerLiga = () =>
  updateModifier(
    params.venueId,
    params.modifierGroupId,
    params.modifierId,
    UpdateModifierSchema.parse({ params, body: { linkedProductId: PAPAS_ID } }).body,
  ).catch(e => e)
const altaConInventario = () =>
  createModifier(
    params.venueId,
    params.modifierGroupId,
    CreateModifierSchema.parse({ params, body: { name: 'Papas', price: 0, linkedProductId: PAPAS_ID } }).body,
  ).catch(e => e)

beforeEach(() => {
  jest.clearAllMocks()
  mockListos = false
  mockPrimero.mockReset().mockResolvedValue(null)
  mockVersion.mockResolvedValue(null)
  prismaMock.modifierGroup.findFirst.mockResolvedValue({ id: params.modifierGroupId } as any)
  prismaMock.modifier.findFirst.mockResolvedValue({
    id: params.modifierId,
    name: 'Papas',
    rawMaterialId: null,
    linkedProductId: null,
  } as any)
  prismaMock.product.findFirst.mockResolvedValue(papas as any)
})

describe('ligar un extra a un platillo (ADVANCED_REPORTS): «Pro» fijo', () => {
  it('sin versión del editor y con una v1 editada que ya lo pone en Pro: el texto de hoy, byte a byte', async () => {
    sinAcceso(['ADVANCED_REPORTS'])
    for (const v of [null, { versionId: 'v', number: 4, definition: definicionDePrueba({ ids: idsDeLaVersion('v4') }), respaldo: false }]) {
      mockVersion.mockResolvedValue(v)
      const err = await ponerLiga()
      expect(err.code).toBe('MODIFIER_LINK_REQUIRES_PREMIUM')
      expect(err.message).toBe('Ligar un extra a un producto del menú es parte del plan Pro. Sube a Pro para usarlo.')
    }
  })

  it('con una v2 donde BASICO_2 es el primer plan EN_VENTA que la trae, dice su nombre y el código no cambia', async () => {
    sinAcceso(['ADVANCED_REPORTS'])
    vigente(v2ConBasico('ADVANCED_REPORTS'))
    const err = await ponerLiga()
    expect(err.statusCode).toBe(403)
    expect(err.code).toBe('MODIFIER_LINK_REQUIRES_PREMIUM')
    expect(err.message).toBe('Ligar un extra a un producto del menú es parte del plan Básico. Sube a Básico para usarlo.')
  })

  it('con BASICO_2 OCULTO, nombra el siguiente EN_VENTA que la trae', async () => {
    sinAcceso(['ADVANCED_REPORTS'])
    vigente(v2ConBasico('ADVANCED_REPORTS', 'OCULTO'))
    expect((await ponerLiga()).message).toContain('del plan Pro. Sube a Pro')
  })
})

/** Una v2 donde ningún plan EN_VENTA trae `codigo`: Premium RETIRADO y los demás sin la función. */
function v2SinPlanQueLaTraiga(codigo: string) {
  const d = definicionV2DePrueba()
  for (const p of d.planes) if (p.id !== 'PREMIUM') p.features = p.features.filter(c => c !== codigo)
  d.planes.find(p => p.id === 'PREMIUM')!.estado = 'RETIRADO'
  return d
}

describe('Codex código r1 #10: con una v2 donde ningún plan en venta trae la función, el aviso no recomienda un plan', () => {
  it('🔴 ligar un extra (ADVANCED_REPORTS): «ya no se incluye en los planes»; el código no cambia', async () => {
    sinAcceso(['ADVANCED_REPORTS'])
    vigente(v2SinPlanQueLaTraiga('ADVANCED_REPORTS'))
    const err = await ponerLiga()
    expect(err.statusCode).toBe(403)
    expect(err.code).toBe('MODIFIER_LINK_REQUIRES_PREMIUM')
    expect(err.message).toBe('Ligar un extra a un producto del menú ya no se incluye en los planes.')
  })

  it('🔴 que la liga descuente (INVENTORY_TRACKING): «ya no se incluye en los planes», sin «sube a»; el código no cambia', async () => {
    sinAcceso(['INVENTORY_TRACKING'])
    vigente(v2SinPlanQueLaTraiga('INVENTORY_TRACKING'))
    const err = await altaConInventario()
    expect(err.statusCode).toBe(403)
    expect(err.code).toBe('MODIFIER_LINK_DEDUCT_REQUIRES_PREMIUM')
    expect(err.message).toBe(
      '«Papas a la francesa» lleva inventario: que un extra lo descuente ya no se incluye en los planes. Liga un producto sin inventario (sólo cuenta en el reporte).',
    )
  })
})

describe('que la liga DESCUENTE inventario (INVENTORY_TRACKING): «Premium» fijo', () => {
  it('con la v1 editada que ya lo pone en Pro, sigue diciendo «Premium», byte a byte', async () => {
    sinAcceso(['INVENTORY_TRACKING'])
    vigente(definicionDePrueba({ ids: idsDeLaVersion('v4') }))
    const err = await altaConInventario()
    expect(err.code).toBe('MODIFIER_LINK_DEDUCT_REQUIRES_PREMIUM')
    expect(err.message).toBe(
      '«Papas a la francesa» lleva inventario: que un extra lo descuente es del plan Premium. Liga un producto sin inventario (sólo cuenta en el reporte) o sube a Premium.',
    )
  })

  it('con una v2 donde BASICO_2 la trae, dice su nombre; el código no cambia', async () => {
    sinAcceso(['INVENTORY_TRACKING'])
    vigente(v2ConBasico('INVENTORY_TRACKING'))
    const err = await altaConInventario()
    expect(err.code).toBe('MODIFIER_LINK_DEDUCT_REQUIRES_PREMIUM')
    expect(err.message).toContain('es del plan Básico.')
    expect(err.message).toContain('o sube a Básico.')
  })

  it('con BASICO_2 OCULTO, nombra el siguiente EN_VENTA que la trae', async () => {
    sinAcceso(['INVENTORY_TRACKING'])
    vigente(v2ConBasico('INVENTORY_TRACKING', 'OCULTO'))
    expect((await altaConInventario()).message).toContain('es del plan Premium.')
  })
})

describe('(ola r5, coherencia r3 #4) con el interruptor prendido: el plan que se le vende a ESTE negocio', () => {
  it('su Básico de una versión sin la función: «Sube a» el siguiente que sí la trae, o «Escríbenos»', async () => {
    mockListos = true
    sinAcceso(['ADVANCED_REPORTS'])
    vigente(v2ConBasico('ADVANCED_REPORTS'))
    mockPrimero.mockResolvedValue({ id: 'PRO', displayName: 'Pro' })
    expect((await ponerLiga()).message).toBe('Ligar un extra a un producto del menú es parte del plan Pro. Sube a Pro para usarlo.')
    expect(mockPrimero).toHaveBeenCalledWith(params.venueId)
    mockPrimero.mockResolvedValue(null)
    const err = await ponerLiga()
    expect(err.code).toBe('MODIFIER_LINK_REQUIRES_PREMIUM')
    expect(err.message).toBe('Ligar un extra a un producto del menú no está en tu plan. Escríbenos para agregarlo.')
    sinAcceso(['INVENTORY_TRACKING'])
    vigente(v2ConBasico('INVENTORY_TRACKING'))
    expect((await altaConInventario()).message).toBe(
      '«Papas a la francesa» lleva inventario: que un extra lo descuente no está en tu plan. Liga un producto sin inventario (sólo cuenta en el reporte) o escríbenos para agregarlo.',
    )
  })
})
