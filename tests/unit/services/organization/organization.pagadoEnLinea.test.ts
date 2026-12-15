/**
 * hz:fa9494ad:D14 · el panel de Organización y «Pagado en línea».
 *
 * Lo que la clienta pagó en línea al reservar se registra como cobro el día de la llegada, y «Deshacer llegada» lo revierte con una
 * devolución interna. Ninguno es ingreso nuevo de ese día: «Ingresos Totales», los cobros, la tendencia por día y el comparativo de
 * sucursales los dejan fuera, igual que el Inicio de la sucursal.
 */
import { prismaMock } from '@tests/__helpers__/setup'
import { Prisma } from '@prisma/client'
import {
  getEnhancedOrganizationOverview,
  getOrganizationOverview,
  getOrganizationVenues,
  getRevenueTrends,
  getVenueBenchmarks,
} from '@/services/organization/organization.service'
import { sqlPaymentIsNotReservationPrepayment } from '@/services/reservation/reservationPrepaymentMarks'

const VENUE = { id: 'v-a', name: 'Sucursal A', slug: 'sucursal-a', logo: null, city: 'CDMX', status: 'ACTIVE', createdAt: new Date() }
const FILTRO = { from: new Date('2026-12-01T06:00:00Z'), to: new Date('2026-12-11T05:59:59Z') }
const excluyeAlAnticipo = (w: unknown) => JSON.stringify(w).includes('{"not":"RESERVATION_PREPAYMENT"}')

beforeEach(() => {
  prismaMock.organization.findUnique.mockResolvedValue({ id: 'org-1', name: 'Org' } as never)
  prismaMock.venue.findMany.mockResolvedValue([VENUE] as never)
  prismaMock.payment.aggregate.mockResolvedValue({ _sum: { amount: null }, _count: 0 } as never)
  prismaMock.payment.groupBy.mockResolvedValue([] as never)
  prismaMock.order.aggregate.mockResolvedValue({ _count: 0 } as never)
  prismaMock.order.groupBy.mockResolvedValue([] as never)
  prismaMock.staffVenue.groupBy.mockResolvedValue([] as never)
  prismaMock.staff.count.mockResolvedValue(0)
  ;(prismaMock.$queryRaw as jest.Mock).mockResolvedValue([])
})

describe('hz:fa9494ad:D14 · el panel de Organización no cuenta «Pagado en línea» como ingreso', () => {
  it.each([
    ['getOrganizationOverview', () => getOrganizationOverview('org-1', FILTRO)],
    ['getEnhancedOrganizationOverview', () => getEnhancedOrganizationOverview('org-1', FILTRO)],
    ['getVenueBenchmarks', () => getVenueBenchmarks('org-1', FILTRO)],
    ['getOrganizationVenues', () => getOrganizationVenues('org-1', FILTRO)],
  ])('🔴 %s: toda suma o conteo de cobros deja fuera el anticipo y su reverso', async (_nombre, llamar) => {
    await llamar()
    const wheres = [...(prismaMock.payment.aggregate as jest.Mock).mock.calls, ...(prismaMock.payment.groupBy as jest.Mock).mock.calls].map(
      ([a]) => a.where,
    )
    expect(wheres.length).toBeGreaterThan(0)
    for (const where of wheres) expect(excluyeAlAnticipo(where)).toBe(true)
  })

  it('🔴 getRevenueTrends: los ingresos por día (periodo y anterior) dejan fuera el anticipo y su reverso', async () => {
    await getRevenueTrends('org-1', FILTRO)
    const sqls = (prismaMock.$queryRaw as jest.Mock).mock.calls
      .map(([partes, ...valores]) => Prisma.sql(partes as TemplateStringsArray, ...valores).sql)
      .filter(sql => sql.includes('FROM "Payment" p'))
    expect(sqls).toHaveLength(2)
    for (const sql of sqls) expect(sql).toContain(sqlPaymentIsNotReservationPrepayment('p').sql)
  })
})
