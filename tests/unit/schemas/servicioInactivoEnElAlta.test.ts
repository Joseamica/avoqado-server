/**
 * hz:0adff0ce:D9 — la DUEÑA crea un servicio o una clase en el DASHBOARD, apaga «Disponible» y toca «Crear»: nacía activo y se
 * podía reservar y vender. Ni el esquema del alta declaraba `active` (Zod lo tiraba) ni el servicio lo leía (`active: true` fijo).
 */
import { Decimal } from '@prisma/client/runtime/library'
import { prismaMock } from '../../__helpers__/setup'
import { CreateProductWithInventorySchema } from '@/schemas/dashboard/inventory.schema'
import { createProductWithInventory } from '@/services/dashboard/productWizard.service'
import { assertLegacyCatalogGovernanceForVenue } from '@/services/master-catalog/catalogGovernance.service'

jest.mock('@/services/master-catalog/catalogGovernance.service', () => ({
  assertLegacyCatalogGovernanceForVenue: jest.fn().mockResolvedValue(undefined),
  assertLegacyProductReferencesForVenue: jest.fn().mockResolvedValue(undefined),
  writeLegacyServiceProductCreationAuditForVenue: jest.fn().mockResolvedValue(undefined),
}))
jest.mock('@/services/fiscal/encendidoIva.service', () => ({
  ...jest.requireActual('@/services/fiscal/encendidoIva.service'),
  registrarCambioDeIva: jest.fn().mockResolvedValue(undefined),
}))

const CUID = 'cjld2cjxh0000qzrmn831i7rn'
const HUMAN = { type: 'HUMAN' as const, staffId: 'staff-1', impersonating: false }
const esquema = (extra: Record<string, unknown>) =>
  CreateProductWithInventorySchema.safeParse({
    params: { venueId: CUID },
    body: { product: { name: 'Corte', price: 250, categoryId: CUID, ...extra }, inventory: { useInventory: false } },
  })

/** El alta como llega del panel: primero el esquema (ahí se tiraba el campo) y luego el servicio. */
async function alta(extra: Record<string, unknown>) {
  const validado = esquema(extra)
  if (!validado.success) throw validado.error
  await createProductWithInventory(CUID, validado.data.body as never, HUMAN)
  return {
    active: prismaMock.product.create.mock.calls[0][0].data.active,
    willBeVendable: (assertLegacyCatalogGovernanceForVenue as jest.Mock).mock.calls[0][1].willBeVendable,
  }
}

describe('Alta del panel: respeta «Disponible»', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    prismaMock.$transaction.mockImplementation(async (cb: any) => cb(prismaMock))
    prismaMock.menuCategory.findFirst.mockResolvedValue({ id: CUID, name: 'Servicios', venueId: CUID } as never)
    const creado = { id: 'p1', name: 'Corte', price: new Decimal(250), ivaTratamiento: 'IVA_16', externalData: {} }
    prismaMock.product.create.mockResolvedValue(creado as never)
    prismaMock.product.findUnique.mockResolvedValue(creado as never)
  })

  it.each(['APPOINTMENTS_SERVICE', 'CLASS'])('%s apagado nace inactivo y no cuenta como vendible', async type => {
    expect(await alta({ type, active: false })).toEqual({ active: false, willBeVendable: false })
  })

  // Regresión: las pestañas viejas del panel y «Nuevo producto» no mandan el campo.
  it.each([{}, { active: true }])('con %p nace activo, como siempre', async extra => {
    expect(await alta({ type: 'CLASS', ...extra })).toEqual({ active: true, willBeVendable: true })
  })

  it('rechaza un valor que no es sí o no', () => {
    expect(esquema({ active: 'no' }).success).toBe(false)
  })
})
