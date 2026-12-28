/**
 * hz:0adff0ce:D12 — la DUEÑA crea un servicio con 15 min de «tiempo de limpieza» y toca «Crear»: salía «Servicio creado» y la limpieza
 * se perdía, así que la agenda ofrecía citas pegadas. Ni el esquema del alta declaraba `bufferAfterMin` (Zod lo tiraba) ni el servicio
 * lo escribía. Es la tercera vez en este mismo lugar (`upfrontPolicy`, `active`): por eso abajo va el envío COMPLETO del formulario.
 */
import { Decimal } from '@prisma/client/runtime/library'
import { prismaMock } from '../../__helpers__/setup'
import { CreateProductWithInventorySchema } from '@/schemas/dashboard/inventory.schema'
import { createProductWithInventory } from '@/services/dashboard/productWizard.service'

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
const esquema = (product: Record<string, unknown>) =>
  CreateProductWithInventorySchema.safeParse({
    params: { venueId: CUID },
    body: { product: { name: 'Corte', price: 250, categoryId: CUID, ...product }, inventory: { useInventory: false } },
  })

/** El alta como llega del panel: primero el esquema (ahí se tiraba el campo) y luego lo que se escribe en la base. */
async function alta(product: Record<string, unknown>) {
  const validado = esquema(product)
  if (!validado.success) throw validado.error
  await createProductWithInventory(CUID, validado.data.body as never, HUMAN)
  return prismaMock.product.create.mock.calls[0][0].data as Record<string, unknown>
}

describe('Alta de servicios del panel: no se pierde lo que se escribió', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    prismaMock.$transaction.mockImplementation(async (cb: any) => cb(prismaMock))
    prismaMock.menuCategory.findFirst.mockResolvedValue({ id: CUID, name: 'Servicios', venueId: CUID } as never)
    const creado = { id: 'p1', name: 'Corte', price: new Decimal(250), ivaTratamiento: 'IVA_16', externalData: {} }
    prismaMock.product.create.mockResolvedValue(creado as never)
    prismaMock.product.findUnique.mockResolvedValue(creado as never)
  })

  it.each([15, 0, 240])('guarda %p min de limpieza', async bufferAfterMin => {
    expect(await alta({ type: 'APPOINTMENTS_SERVICE', duration: 60, bufferAfterMin })).toMatchObject({ duration: 60, bufferAfterMin })
  })

  // Regresión: «Nuevo producto» y las pestañas viejas del panel no mandan el campo.
  it('sin limpieza queda vacía, como siempre', async () => {
    expect((await alta({ type: 'APPOINTMENTS_SERVICE' })).bufferAfterMin).toBeUndefined()
  })

  it.each([-1, 241, 7.5, '15'])('rechaza %p, con la misma regla que el alta normal', bufferAfterMin => {
    expect(esquema({ bufferAfterMin }).success).toBe(false)
  })

  // 🔴 Lo que manda `ServiceFormDialog.tsx` del DASHBOARD al crear, campo por campo. Si ahí se agrega uno, se agrega aquí: Zod tira en
  // silencio lo que el esquema no declara y el panel contesta «Servicio creado» igual.
  const comun = {
    name: 'Corte',
    description: 'Con lavado',
    price: 250,
    categoryId: CUID,
    active: false,
    imageUrl: 'https://example.com/corte.webp',
    allowCreditRedemption: false,
    requireCreditForBooking: true,
    upfrontPolicy: 'required',
  }
  const layoutConfig = { iconType: 'mat', rows: 1, cols: 1, spots: [{ id: '1', row: 0, col: 0, label: '1', enabled: true }] }
  it.each([
    { ...comun, type: 'APPOINTMENTS_SERVICE', duration: 60, bufferAfterMin: 15 },
    { ...comun, type: 'CLASS', maxParticipants: 12, layoutConfig },
  ])('$type: cada campo del formulario llega a la base', async enviado => {
    expect(await alta(enviado)).toMatchObject({ ...enviado, price: new Decimal(250) })
  })
})
