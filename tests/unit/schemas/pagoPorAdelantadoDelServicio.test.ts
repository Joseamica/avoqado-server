/**
 * hz:cf6cbc51:D1 — «Pago por adelantado» de un servicio no se guardaba.
 *
 * La DUEÑA abre un servicio en el DASHBOARD → «Política de pago anticipado» → «Pago obligatorio al reservar» → ve «Cambios
 * guardados» → al reabrir sigue en «Heredar»: ni `ProductBodyBase` (alta y edición) ni `CreateProductWithInventorySchema`
 * (alta del asistente) declaraban `upfrontPolicy`, Zod lo tiraba y `validateRequest` reemplaza el body con lo validado.
 * El SERVIDOR sí lo lee al reservar (`resolveUpfrontPolicy`), así que la clienta reservaba sin pagar.
 */
import { Decimal } from '@prisma/client/runtime/library'
import { prismaMock } from '../../__helpers__/setup'
import { CreateProductSchema, UpdateProductSchema } from '@/schemas/dashboard/menu.schema'
import { CreateProductWithInventorySchema } from '@/schemas/dashboard/inventory.schema'
import { createProductStep1 } from '@/services/dashboard/productWizard.service'
import { createProduct, updateProduct } from '@/services/dashboard/product.dashboard.service'

jest.mock('@/services/master-catalog/catalogGovernance.service', () => ({
  assertLegacyCatalogGovernanceForVenue: jest.fn().mockResolvedValue(undefined),
  assertLegacyCatalogProductUpdateGovernance: jest.fn().mockResolvedValue({ id: 'p1', active: true }),
  assertLegacyProductReferencesForVenue: jest.fn().mockResolvedValue(undefined),
  writeLegacyServiceProductCreationAuditForVenue: jest.fn().mockResolvedValue(undefined),
}))
jest.mock('@/services/fiscal/encendidoIva.service', () => ({
  ...jest.requireActual('@/services/fiscal/encendidoIva.service'),
  registrarCambioDeIva: jest.fn().mockResolvedValue(undefined),
}))
jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { getBroadcastingService: jest.fn().mockReturnValue(null) },
}))

const CUID = 'cjld2cjxh0000qzrmn831i7rn'
const HUMAN = { type: 'HUMAN' as const, staffId: 'staff-1', impersonating: false }
const servicio = { name: 'Corte de cabello', price: 250, categoryId: CUID, type: 'APPOINTMENTS_SERVICE' }

const alta = (extra: Record<string, unknown>) => ({ params: { venueId: CUID }, body: { ...servicio, sku: 'S1', ...extra } })
const edicion = (extra: Record<string, unknown>) => ({ params: { venueId: CUID, productId: CUID }, body: extra })
const altaAsistente = (extra: Record<string, unknown>) => ({
  params: { venueId: CUID },
  body: { product: { ...servicio, ...extra }, inventory: { useInventory: false } },
})

describe('Pago por adelantado del servicio (upfrontPolicy)', () => {
  describe('los esquemas lo conservan', () => {
    it.each(['inherit', 'required', 'at_venue', 'optional'])('alta, edición y asistente conservan «%s»', politica => {
      const a = CreateProductSchema.safeParse(alta({ upfrontPolicy: politica }))
      const e = UpdateProductSchema.safeParse(edicion({ upfrontPolicy: politica }))
      const w = CreateProductWithInventorySchema.safeParse(altaAsistente({ upfrontPolicy: politica }))
      expect(a.success && a.data.body.upfrontPolicy).toBe(politica)
      expect(e.success && e.data.body.upfrontPolicy).toBe(politica)
      expect(w.success && w.data.body.product.upfrontPolicy).toBe(politica)
    })

    it('rechaza un valor que el SERVIDOR no sabe resolver, con mensaje en español', () => {
      for (const r of [
        CreateProductSchema.safeParse(alta({ upfrontPolicy: 'siempre' })),
        UpdateProductSchema.safeParse(edicion({ upfrontPolicy: 'siempre' })),
        CreateProductWithInventorySchema.safeParse(altaAsistente({ upfrontPolicy: 'siempre' })),
      ]) {
        expect(r.success).toBe(false)
        if (!r.success) expect(r.error.issues[0].message).toMatch(/pago (por adelantado|anticipado)/i)
      }
    })

    // Regresión: sin el campo, todo sigue igual (el producto hereda la regla del negocio).
    it('sin upfrontPolicy sigue siendo válido y no inventa uno', () => {
      const a = CreateProductSchema.safeParse(alta({}))
      const e = UpdateProductSchema.safeParse(edicion({ name: 'Otro' }))
      expect(a.success && a.data.body.upfrontPolicy).toBeUndefined()
      expect(e.success && e.data.body.upfrontPolicy).toBeUndefined()
    })
  })

  describe('las altas lo guardan en la base', () => {
    beforeEach(() => {
      jest.clearAllMocks()
      prismaMock.$transaction.mockImplementation(async (cb: any) => cb(prismaMock))
    })

    it('el asistente (lo que usa «Nuevo servicio» del DASHBOARD) guarda la política', async () => {
      prismaMock.menuCategory.findFirst.mockResolvedValue({ id: CUID, name: 'Servicios', venueId: 'venue-1' } as never)
      prismaMock.product.create.mockResolvedValue({ id: 'p1', name: 'Corte', price: new Decimal(250), ivaTratamiento: 'IVA_16' } as never)

      await createProductStep1('venue-1', { ...servicio, upfrontPolicy: 'required' } as never, HUMAN)

      expect(prismaMock.product.create.mock.calls[0][0].data.upfrontPolicy).toBe('required')
    })

    it('el asistente sin política no escribe el campo (queda el default «inherit» de la base)', async () => {
      prismaMock.menuCategory.findFirst.mockResolvedValue({ id: CUID, name: 'Servicios', venueId: 'venue-1' } as never)
      prismaMock.product.create.mockResolvedValue({ id: 'p1', name: 'Corte', price: new Decimal(250), ivaTratamiento: 'IVA_16' } as never)

      await createProductStep1('venue-1', servicio as never, HUMAN)

      expect(prismaMock.product.create.mock.calls[0][0].data.upfrontPolicy).toBeUndefined() // Prisma no escribe undefined
    })

    it('el alta normal también guarda la política', async () => {
      prismaMock.product.findFirst.mockResolvedValue({ displayOrder: 0 } as never)
      prismaMock.product.create.mockResolvedValue({ id: 'p1', name: 'Corte', price: new Decimal(250), modifierGroups: [] } as never)

      await createProduct('venue-1', { ...servicio, sku: 'S1', upfrontPolicy: 'at_venue' } as never, HUMAN)

      expect(prismaMock.product.create.mock.calls[0][0].data.upfrontPolicy).toBe('at_venue')
    })

    // La edición es la que reportó la DUEÑA («Cambios guardados» y al reabrir seguía en «Heredar»).
    it('la edición guarda el cambio, también el regreso a «inherit»', async () => {
      const existente = {
        id: 'p1',
        venueId: 'venue-1',
        name: 'Corte',
        sku: 'S1',
        price: new Decimal(250),
        type: 'APPOINTMENTS_SERVICE',
        trackInventory: false,
        inventoryMethod: null,
        soldByWeight: false,
        unit: null,
        upfrontPolicy: 'inherit',
        modifierGroups: [],
      }
      prismaMock.product.findFirst.mockResolvedValue(existente as never)
      prismaMock.product.update.mockResolvedValue({ ...existente, upfrontPolicy: 'required' } as never)

      await updateProduct('venue-1', 'p1', { upfrontPolicy: 'required' } as never, HUMAN)
      await updateProduct('venue-1', 'p1', { upfrontPolicy: 'inherit' } as never, HUMAN)

      expect(prismaMock.product.update.mock.calls.map((c: any[]) => c[0].data.upfrontPolicy)).toEqual(['required', 'inherit'])
    })
  })
})
