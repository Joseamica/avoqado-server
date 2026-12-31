/**
 * hz:2949dded:D5: `list_refunds` lista hasta 25 (tope 100), pero su resumen es de TODO el periodo y cuadra al centavo con el reporte
 * «Reembolsos» del panel. El motivo vive en un JSON y se agrupa en SQL, así que sólo la base real lo prueba. Más los dos filtros de
 * `list_payments` que decían otra cosa que su lista: comisiones pendientes y cobros viejos sin tipo.
 */
jest.mock('@/mcp/guard', () => ({
  createGuard: () => ({
    venueFilter: (v: string) => ({ venueId: { in: [v] } }),
    requirePermission: () => undefined,
    tienePermiso: () => true,
  }),
}))

import { Prisma, TenderSystemKind } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { registerPaymentTools } from '@/mcp/tools/payments'
import type { McpScope } from '@/mcp/scope'
import { getRefundsReport } from '@/services/dashboard/refunds.dashboard.service'

const suffix = `d5-${Date.now()}`
const DIA = { fromDate: '2025-03-11', toDate: '2025-03-11' }
const DENTRO = new Date('2025-03-11T18:00:00.000Z')
const handlers = new Map<string, (a: Record<string, unknown>, e: unknown) => Promise<{ content: Array<{ text: string }> }>>()
const pedir = async (tool: string, args: Record<string, unknown> = {}) =>
  JSON.parse((await handlers.get(tool)!({ venueId, ...DIA, ...args }, {})).content[0].text)

let orgId: string
let venueId: string
let otroVenueId: string

beforeAll(async () => {
  registerPaymentTools(
    { tool: (...a: unknown[]) => handlers.set(a[0] as string, a[a.length - 1] as never) } as never,
    { staffId: 's', activeOrg: 'o', allowedVenueIds: [], perVenueAccess: new Map() } as unknown as McpScope,
  )
  orgId = (await prisma.organization.create({ data: { name: suffix, email: `${suffix}@example.test`, phone: '0000000000' } })).id
  const negocio = async (n: string) => {
    const v = await prisma.venue.create({
      data: { organizationId: orgId, name: `${n}-${suffix}`, slug: `${n}-${suffix}`, timezone: 'America/Mexico_City' },
    })
    const o = await prisma.order.create({
      data: {
        venueId: v.id,
        orderNumber: `${n}-${suffix}`,
        createdAt: DENTRO,
        subtotal: 100,
        taxAmount: 0,
        total: 100,
        status: 'COMPLETED',
      },
    })
    return { venueId: v.id, orderId: o.id }
  }
  const uno = await negocio('uno')
  const otro = await negocio('otro')
  venueId = uno.venueId
  otroVenueId = otro.venueId
  const anticipo = await prisma.venueTenderType.create({
    data: {
      venueId,
      name: 'Pagado en línea',
      normalizedName: `pagado-en-linea-${suffix}`,
      baseMethod: 'OTHER',
      isSystem: true,
      systemKind: TenderSystemKind.RESERVATION_PREPAYMENT,
      satFormaPago: '99',
      revision: 1,
    },
  })

  const base = {
    ...uno,
    method: 'CASH' as const,
    status: 'COMPLETED' as const,
    createdAt: DENTRO,
    feePercentage: 0,
    feeAmount: 0,
    netAmount: 0,
  }
  const devolucion = { ...base, type: 'REFUND' as const, amount: -10.01, tipAmount: -1.1 }
  const filas: Prisma.PaymentUncheckedCreateInput[] = [
    ...Array.from({ length: 27 }, () => ({ ...devolucion, processorData: { refundReason: 'RETURNED_GOODS' } })),
    { ...devolucion, processorData: { refundReason: 'OTHER' } },
    // Sin motivo, sin JSON y con un motivo que no es texto: los tres son UNKNOWN, como en el panel.
    { ...devolucion, processorData: {} },
    { ...devolucion },
    { ...devolucion, processorData: { refundReason: 7 } },
    // Las orillas del día de negocio (4:00 a. m. en México) cuentan; un milisegundo afuera, no.
    { ...devolucion, createdAt: new Date('2025-03-11T10:00:00.000Z') },
    { ...devolucion, createdAt: new Date('2025-03-12T09:59:59.999Z') },
    { ...devolucion, amount: -5000, createdAt: new Date('2025-03-11T09:59:59.999Z') },
    { ...devolucion, amount: -5000, createdAt: new Date('2025-03-12T10:00:00.000Z') },
    // No devolvieron nada: el que falló, el pendiente, el reverso de «Pagado en línea» y el de otro negocio.
    { ...devolucion, amount: -5000, status: 'FAILED' },
    { ...devolucion, amount: -5000, status: 'PENDING' },
    { ...devolucion, amount: -5000, method: 'OTHER', tenderTypeId: anticipo.id },
    { ...devolucion, ...otro, amount: -5000 },
    // Cobros: uno viejo sin tipo, uno con la comisión pendiente y uno que falló.
    { ...base, amount: 50, tipAmount: 0, type: null },
    { ...base, amount: 100, tipAmount: 0, type: 'REGULAR', processorData: { costPending: true } },
    { ...base, amount: 70, tipAmount: 0, type: 'REGULAR', status: 'FAILED' },
  ]
  for (const data of filas) await prisma.payment.create({ data })
})

afterAll(async () => {
  if (!orgId) return
  const venues = { in: [venueId, otroVenueId].filter(Boolean) }
  await prisma.payment.deleteMany({ where: { venueId: venues } })
  await prisma.order.deleteMany({ where: { venueId: venues } })
  await prisma.venueTenderType.deleteMany({ where: { venueId: venues } })
  await prisma.venue.deleteMany({ where: { id: venues } })
  await prisma.organization.deleteMany({ where: { id: orgId } })
})

describe('list_refunds', () => {
  it('🔴 lista 25 y suma los 33, igual que el reporte del panel, en total y por motivo', async () => {
    const ia = await pedir('list_refunds')
    const panel = await getRefundsReport(venueId, { startDate: ia.window.start, endDate: ia.window.end })

    expect(ia.refunds).toHaveLength(25)
    expect(ia.count).toBe(25)
    expect(ia.summary.count).toBe(33)
    expect(ia.summary.totalRefunded).toBe(366.63) // 33 × (10.01 + 1.10)
    expect(ia.summary.byReason).toEqual({
      RETURNED_GOODS: { count: 27, amount: 299.97 },
      UNKNOWN: { count: 5, amount: 55.55 },
      OTHER: { count: 1, amount: 11.11 },
    })
    expect(ia.summary.note).toContain('25 más recientes de 33')

    expect(ia.summary.count).toBe(panel.totals.count)
    expect(ia.summary.totalRefunded).toBeCloseTo(panel.totals.totalRefunded, 2)
    expect(Object.keys(ia.summary.byReason).sort()).toEqual(panel.byReason.map(r => r.reason as string).sort())
    for (const r of panel.byReason) {
      expect(ia.summary.byReason[r.reason].count).toBe(r.count)
      expect(ia.summary.byReason[r.reason].amount).toBeCloseTo(r.amount, 2)
    }
  })

  it('el resumen no depende del tope de la lista, y con todos listados no hay aviso', async () => {
    const { summary: con1 } = await pedir('list_refunds', { limit: 1 })
    const { summary: con100 } = await pedir('list_refunds', { limit: 100 })
    expect(con1.note).toContain('1 más recientes de 33')
    expect(con100).not.toHaveProperty('note')
    expect({ ...con1, note: undefined }).toEqual({ ...con100, note: undefined })
  })
})

describe('list_payments', () => {
  it('🔴 `completed` trae también el cobro viejo sin tipo, y su resumen es el mismo que sin filtro', async () => {
    const completados = await pedir('list_payments', { status: 'completed' })
    const todos = await pedir('list_payments')
    expect(completados.payments.map((p: { amount: number }) => p.amount).sort()).toEqual([100, 50])
    expect(completados.summary.completed).toEqual(todos.summary.completed)
    expect(todos.summary.completed).toMatchObject({ count: 2, gross: 150, costPendingCount: 1 })
  })

  it('🔴 con `failed` no anuncia comisiones pendientes de cobros que no están en la respuesta', async () => {
    const fallidos = await pedir('list_payments', { status: 'failed' })
    expect(fallidos.summary.completed).toMatchObject({ count: 0, costPendingCount: 0, netProvisional: false })
  })
})
