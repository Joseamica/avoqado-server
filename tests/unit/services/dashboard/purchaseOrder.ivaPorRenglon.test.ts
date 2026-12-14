/**
 * D8 (hz:b269897f:D8, spec §5.4): `createPurchaseOrder` guarda POR RENGLÓN cuando todos los renglones traen `ivaCompra`, y EXACTAMENTE
 * como D51 cuando ninguno lo trae. Mezclados se rechaza sin escribir (la ruta del chatbot no pasa por el esquema del panel).
 */
import { Prisma } from '@prisma/client'

import { prismaMock } from '../../../__helpers__/setup'
import * as purchaseOrderService from '@/services/dashboard/purchaseOrder.service'

jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))
jest.mock('@/services/email.service', () => ({ sendEmail: jest.fn() }))

const SUPPLIER = 'clsupplier000000000000001'
const TORTILLA = 'clrawmaterial00000000001'
const QUESO = 'clrawmaterial00000000002'

// Tortilla (IVA_0) $100 + queso (IVA_16) $100: subtotal 200, IVA 16, total 216, tasa efectiva 0.08.
const renglones = (conIva: boolean) => [
  {
    rawMaterialId: TORTILLA,
    quantityOrdered: 10,
    unit: 'PIECE' as const,
    unitPrice: 10,
    ...(conIva ? { ivaCompra: 'IVA_0' as const } : {}),
  },
  { rawMaterialId: QUESO, quantityOrdered: 10, unit: 'PIECE' as const, unitPrice: 10, ...(conIva ? { ivaCompra: 'IVA_16' as const } : {}) },
]
const orden = (items: unknown[], extra: Record<string, unknown> = {}) => ({
  supplierId: SUPPLIER,
  orderDate: new Date().toISOString(),
  commissionRate: 0,
  shippingAddressType: 'VENUE' as const,
  items,
  ...extra,
})
const crear = (data: unknown) => purchaseOrderService.createPurchaseOrder('venue-1', data as never)
const dato = () => prismaMock.purchaseOrder.create.mock.calls[0][0].data as any
const renglonesGuardados = () => (dato().items.create as any[]).map(i => i.ivaCompra)

beforeEach(() => {
  jest.clearAllMocks()
  prismaMock.supplier.findFirst.mockResolvedValue({ id: SUPPLIER, name: 'Proveedor', minimumOrder: null, active: true, deletedAt: null })
  prismaMock.rawMaterial.findMany.mockResolvedValue([
    { id: TORTILLA, unit: 'PIECE' },
    { id: QUESO, unit: 'PIECE' },
  ])
  prismaMock.$queryRaw.mockResolvedValue([])
  prismaMock.purchaseOrder.count.mockResolvedValue(0)
  prismaMock.purchaseOrder.create.mockResolvedValue({ id: 'po-1', orderNumber: 'OC-001', supplierId: SUPPLIER, items: [] })
})

describe('D8 · alta por renglón', () => {
  it('mixta: guarda subtotal 200, IVA 16, total 216, tasa 0.0800 y el IVA de cada renglón', async () => {
    await crear(orden(renglones(true)))
    expect(dato().subtotal.toString()).toBe('200')
    expect(dato().taxAmount.toString()).toBe('16')
    expect(dato().total.toString()).toBe('216')
    expect(dato().taxRate.toString()).toBe('0.08')
    expect(renglonesGuardados()).toEqual(['IVA_0', 'IVA_16'])
  })

  it('la tasa de la petición se ignora cuando los renglones traen su IVA', async () => {
    await crear(orden(renglones(true), { taxRate: 0.16 }))
    expect(dato().taxAmount.toString()).toBe('16')
    expect(dato().total.toString()).toBe('216')
    expect(dato().taxRate.toString()).toBe('0.08')
  })

  it('el mínimo del proveedor se compara contra el total por renglón', async () => {
    prismaMock.supplier.findFirst.mockResolvedValue({
      id: SUPPLIER,
      name: 'Proveedor',
      minimumOrder: new Prisma.Decimal(216.01),
      active: true,
      deletedAt: null,
    })
    await expect(crear(orden(renglones(true), { taxRate: 0.16 }))).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringContaining('($216.00)'),
    })
    expect(prismaMock.purchaseOrder.create).not.toHaveBeenCalled()
  })

  it('un IVA fuera de IVA_16, IVA_0 y EXENTO (llamada interna) es 400, no un error 500', async () => {
    const items = renglones(true)
    ;(items[1] as { ivaCompra?: string }).ivaCompra = 'IVA_8'
    await expect(crear(orden(items))).rejects.toMatchObject({ statusCode: 400, message: expect.stringContaining('IVA_8') })
    expect(prismaMock.purchaseOrder.create).not.toHaveBeenCalled()
  })

  it('mezclados (unos con IVA y otros sin) se rechaza sin escribir nada', async () => {
    const items = renglones(true)
    delete (items[1] as { ivaCompra?: string }).ivaCompra
    await expect(crear(orden(items))).rejects.toMatchObject({
      statusCode: 400,
      message: 'Todos los renglones deben traer su IVA de compra, o ninguno.',
    })
    expect(prismaMock.purchaseOrder.create).not.toHaveBeenCalled()
  })
})

describe('D8 · sin ivaCompra queda exactamente como D51', () => {
  it('sin taxRate: 16 % a todo, y los renglones sin ivaCompra', async () => {
    await crear(orden(renglones(false)))
    expect(dato().subtotal.toString()).toBe('200')
    expect(dato().taxAmount.toString()).toBe('32')
    expect(dato().total.toString()).toBe('232')
    expect(dato().taxRate.toString()).toBe('0.16')
    expect(renglonesGuardados()).toEqual([undefined, undefined])
    expect(JSON.stringify(dato().items.create)).not.toContain('ivaCompra')
  })

  it('con taxRate 0 (IVA apagado) guarda esa tasa de cabecera', async () => {
    await crear(orden(renglones(false), { taxRate: 0 }))
    expect(dato().taxAmount.toString()).toBe('0')
    expect(dato().taxRate.toString()).toBe('0')
  })
})

describe('D8 · el aviso de «orden igual» no mira ivaCompra', () => {
  it('manda a la base los mismos renglones con o sin ivaCompra', async () => {
    // El alta del panel sólo revisa duplicados con `origin: 'dashboard'`; `$queryRaw` recibe los renglones como JSON.
    ;(prismaMock as any).purchaseOrderOperation = { findUnique: jest.fn().mockResolvedValue(null), create: jest.fn() }
    ;(prismaMock as any).activityLog = { create: jest.fn() }
    const renglonesQueSeCompararon = async (conIva: boolean, operationId: string) => {
      prismaMock.$queryRaw.mockClear()
      await purchaseOrderService.createPurchaseOrder(
        'venue-1',
        orden(renglones(conIva), { status: 'CONFIRMED', operationId }) as never,
        undefined,
        'dashboard',
      )
      return (prismaMock.$queryRaw.mock.calls as unknown[][])
        .flatMap(c => c.slice(1))
        .filter(p => typeof p === 'string' && p.includes('"material"'))
    }
    const conIva = await renglonesQueSeCompararon(true, '0b6a1a3e-6f0e-4a55-9a52-0c3c6a1f9b11')
    const sinIva = await renglonesQueSeCompararon(false, '0b6a1a3e-6f0e-4a55-9a52-0c3c6a1f9b12')
    expect(conIva.length).toBeGreaterThan(0)
    expect(conIva).toEqual(sinIva)
    expect(conIva[0]).not.toContain('ivaCompra')
  })
})

// ── Editar tarifas (Task 7) ────────────────────────────────────────────────────────────────────────────────────────────
describe('D8 · editar tarifas de una orden por renglón', () => {
  const ORDEN = 'clpurchaseorder00000000001'
  const guardada = (extra: Record<string, unknown> = {}) => ({
    id: ORDEN,
    venueId: 'venue-1',
    orderNumber: 'OC-001',
    status: 'DRAFT',
    updatedAt: new Date(),
    subtotal: new Prisma.Decimal(200),
    taxRate: new Prisma.Decimal('0.08'),
    taxAmount: new Prisma.Decimal(16),
    commissionRate: new Prisma.Decimal(0),
    commission: new Prisma.Decimal(0),
    total: new Prisma.Decimal(216),
    items: [
      { id: 'i1', ivaCompra: 'IVA_0' },
      { id: 'i2', ivaCompra: 'IVA_16' },
    ],
    supplier: { id: SUPPLIER },
    ...extra,
  })
  const tarifas = (data: Record<string, unknown>) => purchaseOrderService.updatePurchaseOrderFees('venue-1', ORDEN, data as never)
  const escrito = () => prismaMock.purchaseOrder.update.mock.calls[0][0].data as any

  beforeEach(() => {
    prismaMock.purchaseOrder.findFirst.mockResolvedValue(guardada() as never)
    prismaMock.purchaseOrder.update.mockImplementation((async (args: any) => ({ ...guardada(), ...args.data })) as never)
    ;(prismaMock.purchaseOrderItem as any).updateMany = jest.fn()
  })

  it('sólo la comisión (5 %): 10.00 de comisión, total 226.00, IVA 16.00 intacto y los renglones sin tocar', async () => {
    await tarifas({ commissionRate: 0.05 })
    expect(escrito().commission.toString()).toBe('10')
    expect(escrito().total.toString()).toBe('226')
    expect(escrito().taxAmount.toString()).toBe('16')
    expect(escrito().taxRate.toString()).toBe('0.08')
    expect(prismaMock.purchaseOrderItem.updateMany).not.toHaveBeenCalled()
  })

  it('taxRate igual a la derivada (0.08) y nada más: no escribe nada', async () => {
    await tarifas({ taxRate: 0.08 })
    expect(prismaMock.purchaseOrder.update).not.toHaveBeenCalled()
    expect(prismaMock.purchaseOrderItem.updateMany).not.toHaveBeenCalled()
  })

  it('otra taxRate (0.16): cabecera con IVA 32.00 y total 232.00, y TODOS los renglones vuelven a ivaCompra null', async () => {
    await tarifas({ taxRate: 0.16 })
    expect(escrito().taxRate.toString()).toBe('0.16')
    expect(escrito().taxAmount.toString()).toBe('32')
    expect(escrito().total.toString()).toBe('232')
    expect(prismaMock.purchaseOrderItem.updateMany).toHaveBeenCalledWith({ where: { purchaseOrderId: ORDEN }, data: { ivaCompra: null } })
  })

  it('en cabecera (D51) cambiar la tasa también limpia ivaCompra, que ya era null: mismo resultado', async () => {
    prismaMock.purchaseOrder.findFirst.mockResolvedValue(
      guardada({ taxRate: new Prisma.Decimal('0.16'), taxAmount: new Prisma.Decimal(32), total: new Prisma.Decimal(232) }) as never,
    )
    await tarifas({ taxRate: 0 })
    expect(escrito().taxAmount.toString()).toBe('0')
    expect(escrito().total.toString()).toBe('200')
    expect(prismaMock.purchaseOrderItem.updateMany).toHaveBeenCalledTimes(1)
  })
})

describe('D8 · editar renglones con un IVA inválido', () => {
  it('un IVA fuera de IVA_16, IVA_0 y EXENTO en la EDICIÓN es 400 y no escribe nada', async () => {
    const items = renglones(true)
    ;(items[1] as { ivaCompra?: string }).ivaCompra = 'IVA_8'
    await expect(purchaseOrderService.updatePurchaseOrder('venue-1', 'po-1', { items } as never)).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringContaining('IVA_8'),
    })
    expect(prismaMock.purchaseOrder.update).not.toHaveBeenCalled()
    expect(prismaMock.purchaseOrderItem.deleteMany).not.toHaveBeenCalled()
  })
})
