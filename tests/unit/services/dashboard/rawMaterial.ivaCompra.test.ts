/**
 * hz:b269897f:D8 · T11: la ficha del insumo acepta su IVA de compra (IVA_16 · IVA_0 · EXENTO). Mock-first, sin base.
 * - alta y edición lo guardan; sin él, el alta no manda nada y manda la columna (default IVA_16);
 * - un valor fuera del vocabulario es 400 en el esquema (nada se vuelve IVA_16 en silencio);
 * - cambiar el IVA del insumo NO toca órdenes ya guardadas (ni sus renglones ni sus importes);
 * - la bitácora de la edición dice «antes → después».
 */
import { Unit, RawMaterialCategory } from '@prisma/client'
import { Decimal } from '@prisma/client/runtime/library'
import { createRawMaterial, updateRawMaterial } from '@/services/dashboard/rawMaterial.service'
import { CreateRawMaterialSchema, UpdateRawMaterialSchema } from '@/schemas/dashboard/inventory.schema'
import { logAction } from '@/services/dashboard/activity-log.service'
import prisma from '@/utils/prismaClient'

jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    recipe: { findMany: jest.fn(), update: jest.fn() },
    recipeLine: { update: jest.fn() },
    rawMaterial: { findFirst: jest.fn(), update: jest.fn(), create: jest.fn() },
    purchaseOrder: { findMany: jest.fn(), findFirst: jest.fn(), update: jest.fn(), updateMany: jest.fn() },
    purchaseOrderItem: { findMany: jest.fn(), update: jest.fn(), updateMany: jest.fn() },
    $transaction: jest.fn(),
    $queryRaw: jest.fn(),
  },
}))
jest.mock('@/services/dashboard/fifoBatch.service', () => ({ createStockBatch: jest.fn(), deductStockFIFO: jest.fn() }))
jest.mock('@/services/dashboard/notification.service', () => ({ sendLowStockAlertNotification: jest.fn() }))
jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))
jest.mock('@/services/dashboard/recipe-cost-graph-lock', () => ({
  acquireRecipeCostGraphVenueLockV1: jest.fn(),
  lockRecipeCostGraphsForRawMaterialUpdateV1: jest.fn(async (_tx, _venue, ids) => ids),
}))

const VENUE = 'venue-d8'
const db = prisma as any

const altaBase = {
  name: 'Harina',
  sku: 'HAR-1',
  category: RawMaterialCategory.GRAINS,
  currentStock: 0,
  unit: Unit.KILOGRAM,
  minimumStock: 0,
  reorderPoint: 1,
  costPerUnit: 20,
}

function guardado(cambios: Record<string, unknown> = {}) {
  return {
    id: 'rm-1',
    venueId: VENUE,
    name: 'Harina',
    unit: Unit.KILOGRAM,
    costPerUnit: new Decimal('20'),
    producedInHouse: false,
    ivaCompra: 'IVA_16',
    updatedAt: new Date('2026-12-08T10:00:00Z'),
    ...cambios,
  }
}

beforeEach(() => {
  jest.clearAllMocks()
  db.$transaction.mockImplementation(async (cb: any) => cb(db))
  db.recipe.findMany.mockResolvedValue([])
  db.rawMaterial.findFirst.mockResolvedValue(null)
  db.rawMaterial.create.mockImplementation(async ({ data }: any) => ({ id: 'rm-nuevo', ...data }))
  db.rawMaterial.update.mockImplementation(async ({ data }: any) => ({ ...guardado(), ...data }))
})

describe('esquema · ivaCompra del insumo', () => {
  const alta = (extra: Record<string, unknown>) => CreateRawMaterialSchema.safeParse({ body: { ...altaBase, ...extra } })
  const edicion = (extra: Record<string, unknown>) =>
    UpdateRawMaterialSchema.safeParse({
      params: { venueId: 'ckvenue00000000000000000a', rawMaterialId: 'ckrm0000000000000000000a1' },
      body: extra,
    })

  it.each(['IVA_16', 'IVA_0', 'EXENTO'])('el alta y la edición aceptan %s', valor => {
    expect(alta({ ivaCompra: valor }).success).toBe(true)
    expect(edicion({ ivaCompra: valor }).success).toBe(true)
  })

  it('sin ivaCompra el esquema no inventa uno (lo pone la columna)', () => {
    const r = alta({})
    expect(r.success).toBe(true)
    expect(r.success && r.data.body.ivaCompra).toBeUndefined()
  })

  it.each(['IVA_8', 'NO_OBJETO', 'BLOQUEADO_03', '', 'iva_16', null, 16])(
    'rechaza %p (400 en el esquema, nada se vuelve IVA_16)',
    valor => {
      expect(alta({ ivaCompra: valor }).success).toBe(false)
      expect(edicion({ ivaCompra: valor }).success).toBe(false)
    },
  )

  it('S5: «IVA_8» en el alta y en la edición dice el mensaje en español, en ivaCompra', () => {
    const MENSAJE = 'El IVA de compra debe ser 16 %, Tasa 0 % o Exento.'
    for (const r of [alta({ ivaCompra: 'IVA_8' }), edicion({ ivaCompra: 'IVA_8' })]) {
      expect(r.success).toBe(false)
      expect(!r.success && r.error.issues).toContainEqual(
        expect.objectContaining({ message: MENSAJE, path: expect.arrayContaining(['ivaCompra']) }),
      )
    }
  })
})

describe('createRawMaterial · ivaCompra', () => {
  it('con IVA_0 lo guarda y la respuesta lo trae', async () => {
    const rm: any = await createRawMaterial(VENUE, { ...altaBase, perishable: false, ivaCompra: 'IVA_0' } as any)
    expect(db.rawMaterial.create.mock.calls[0][0].data.ivaCompra).toBe('IVA_0')
    expect(rm.ivaCompra).toBe('IVA_0')
  })

  it('sin él no manda ivaCompra: la columna pone IVA_16', async () => {
    await createRawMaterial(VENUE, { ...altaBase, perishable: false } as any)
    expect(db.rawMaterial.create.mock.calls[0][0].data).not.toHaveProperty('ivaCompra')
  })

  it('S2: la bitácora del alta lleva quién la hizo y el IVA de compra con que nació', async () => {
    db.rawMaterial.create.mockImplementation(async ({ data }: any) => ({ id: 'rm-nuevo', ...data, ivaCompra: data.ivaCompra ?? 'IVA_16' }))
    await createRawMaterial(VENUE, { ...altaBase, perishable: false, ivaCompra: 'EXENTO' } as any, { staffId: 'staff-1' })
    const ev = (logAction as jest.Mock).mock.calls.map(c => c[0]).find(e => e.action === 'RAW_MATERIAL_CREATED')
    expect(ev).toMatchObject({ staffId: 'staff-1', entityId: 'rm-nuevo', data: { name: 'Harina', ivaCompra: 'EXENTO' } })
  })

  it('S2: sin IVA en el alta, la bitácora dice el de la columna (IVA_16)', async () => {
    db.rawMaterial.create.mockImplementation(async ({ data }: any) => ({ id: 'rm-nuevo', ...data, ivaCompra: data.ivaCompra ?? 'IVA_16' }))
    await createRawMaterial(VENUE, { ...altaBase, perishable: false } as any)
    const ev = (logAction as jest.Mock).mock.calls.map(c => c[0]).find(e => e.action === 'RAW_MATERIAL_CREATED')
    expect(ev.data.ivaCompra).toBe('IVA_16')
  })
})

describe('updateRawMaterial · ivaCompra', () => {
  it('editar a EXENTO lo guarda, la respuesta lo trae y la bitácora dice IVA_16 → EXENTO', async () => {
    db.rawMaterial.findFirst.mockResolvedValue(guardado())
    const rm: any = await updateRawMaterial(VENUE, 'rm-1', { ivaCompra: 'EXENTO' } as any, 'staff-1')
    expect(db.rawMaterial.update.mock.calls[0][0].data.ivaCompra).toBe('EXENTO')
    expect(rm.ivaCompra).toBe('EXENTO')
    const ev = (logAction as jest.Mock).mock.calls.map(c => c[0]).find(e => e.action === 'RAW_MATERIAL_UPDATED')
    expect(ev.data).toMatchObject({ ivaCompraChanged: true, oldIvaCompra: 'IVA_16', newIvaCompra: 'EXENTO' })
  })

  it('S3: cambiar sólo el IVA toma el candado de la fila ANTES de leer el insumo', async () => {
    db.rawMaterial.findFirst.mockResolvedValue(guardado())
    await updateRawMaterial(VENUE, 'rm-1', { ivaCompra: 'IVA_0' } as any, 'staff-1')
    const candado = db.$queryRaw.mock
    expect(candado.calls).toHaveLength(1)
    expect((candado.calls[0][0] as string[]).join('?')).toMatch(/FOR UPDATE/)
    expect(candado.invocationCallOrder[0]).toBeLessThan(db.rawMaterial.findFirst.mock.invocationCallOrder[0])
  })

  it('S3: renombrar sin tocar costo, casilla ni IVA sigue sin tomar el candado', async () => {
    db.rawMaterial.findFirst.mockResolvedValue(guardado())
    await updateRawMaterial(VENUE, 'rm-1', { name: 'Harina fina' } as any, 'staff-1')
    expect(db.$queryRaw).not.toHaveBeenCalled()
  })

  it('mandar el mismo IVA no lo marca como cambio en la bitácora', async () => {
    db.rawMaterial.findFirst.mockResolvedValue(guardado({ ivaCompra: 'IVA_0' }))
    await updateRawMaterial(VENUE, 'rm-1', { ivaCompra: 'IVA_0' } as any, 'staff-1')
    const ev = (logAction as jest.Mock).mock.calls.map(c => c[0]).find(e => e.action === 'RAW_MATERIAL_UPDATED')
    expect(ev.data.ivaCompraChanged).toBe(false)
    expect(ev.data.oldIvaCompra).toBeUndefined()
  })

  it('cambiar el IVA del insumo no toca las órdenes ya guardadas (ni renglones ni importes)', async () => {
    db.rawMaterial.findFirst.mockResolvedValue(guardado())
    await updateRawMaterial(VENUE, 'rm-1', { ivaCompra: 'IVA_0' } as any, 'staff-1')
    for (const modelo of [db.purchaseOrder, db.purchaseOrderItem]) {
      for (const metodo of Object.values(modelo) as jest.Mock[]) expect(metodo).not.toHaveBeenCalled()
    }
    // y la única escritura es la fila del insumo, con sólo lo pedido
    expect(db.rawMaterial.update).toHaveBeenCalledTimes(1)
    expect(db.rawMaterial.update.mock.calls[0][0].data).toEqual({ ivaCompra: 'IVA_0' })
  })
})
