// Task 7 — uso del descuento (POS vs ligas) y compatibilidad con ligas en la lista.
import { getDiscountById, getDiscounts } from '../../../../src/services/dashboard/discount.dashboard.service'
import { prismaMock } from '../../../__helpers__/setup'
import { Decimal } from '@prisma/client/runtime/library'
import { Prisma } from '@prisma/client'

const fila = (over: Record<string, unknown> = {}) => ({
  id: 'cdisc00000000000000000001',
  venueId: 'v1',
  name: 'Verano',
  description: null,
  type: 'PERCENTAGE',
  value: new Decimal(10),
  scope: 'ORDER',
  active: true,
  isAutomatic: false,
  requiresApproval: false,
  type_: null,
  buyQuantity: null,
  getQuantity: null,
  getDiscountPercent: null,
  buyItemIds: [],
  getItemIds: [],
  maxTotalUses: null,
  maxUsesPerCustomer: null,
  customerGroupId: null,
  minPurchaseAmount: null,
  maxDiscountAmount: null,
  couponCodes: [],
  customerDiscounts: [],
  _count: { couponCodes: 0, customerDiscounts: 0, orderDiscounts: 4 },
  ...over,
})

describe('getDiscountById — usage', () => {
  it('total 4, ligasPagadas 1, pos 3 (un agregado acotado por aplicación, sin cargar filas)', async () => {
    ;(prismaMock.discount.findFirst as jest.Mock).mockResolvedValue(fila())
    ;(prismaMock.$queryRaw as jest.Mock).mockResolvedValueOnce([{ total: 4, ligasPagadas: 1 }])
    const r: any = await getDiscountById('v1', 'cdisc00000000000000000001')
    expect(r.usage).toEqual({ total: 4, pos: 3, ligasPagadas: 1 })
    // hz:b0c28cec:D17 v2: las cuentas anuladas o borradas no son usos (como el reporte «Descuentos» y el tope por clienta).
    // Una aplicación, importes por producto (founder, 21-dic-2026, «T-S»): se cuenta por aplicación, no por fila.
    const [sql, ...valores] = (prismaMock.$queryRaw as jest.Mock).mock.calls[0]
    const armada = Prisma.sql(sql, ...valores)
    expect(armada.sql).toMatch(/count\(\*\) FILTER \(WHERE od\."aplicacionId" IS NULL.*\) \+ count\(DISTINCT od\."aplicacionId"\)/)
    expect(armada.sql).toMatch(/NOT IN \('CANCELLED', 'DELETED'\)/)
    expect(armada.sql).toMatch(/source::text = 'PAYMENT_LINK'/)
    expect(armada.values).toEqual(['cdisc00000000000000000001', 'v1'])
    expect(prismaMock.orderDiscount.findMany).not.toHaveBeenCalled()
  })
})

describe('getDiscounts — paymentLinkCompatibility', () => {
  it('ok para uno simple y razón para uno con límite de usos', async () => {
    ;(prismaMock.discount.count as jest.Mock).mockResolvedValue(2)
    ;(prismaMock.discount.findMany as jest.Mock).mockResolvedValue([fila(), fila({ id: 'cdisc00000000000000000002', maxTotalUses: 50 })])
    const r = await getDiscounts('v1')
    expect((r.data[0] as any).paymentLinkCompatibility).toEqual({ ok: true, razon: null })
    expect((r.data[1] as any).paymentLinkCompatibility).toEqual({ ok: false, razon: 'Tiene límite de usos: escríbelo a mano' })
  })
})
