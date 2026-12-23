/**
 * hz:fa9494ad:D14 (Codex c3 #6) · «Pagos · 24h» del SUPERADMIN.
 *
 * La tarjeta enseña en pesos lo cobrado en las últimas 24 h. «Pagado en línea» (el anticipo que la clienta pagó días antes, aplicado
 * a su cuenta al llegar) y su reverso al deshacer la llegada no son pagos de hoy: no suman ni cuentan.
 */
import { prismaMock } from '@tests/__helpers__/setup'
import { getSuperadminDashboardSummary } from '@/services/superadmin/dashboard.service'

const json = (w: unknown) => JSON.stringify(w)

beforeEach(() => {
  ;(prismaMock.venue.groupBy as jest.Mock).mockResolvedValue([])
  ;(prismaMock.terminal.groupBy as jest.Mock).mockResolvedValue([])
  ;(prismaMock.staff.count as jest.Mock).mockResolvedValue(0)
  ;(prismaMock.activityLog.count as jest.Mock).mockResolvedValue(0)
  ;(prismaMock.payment.count as jest.Mock).mockResolvedValue(0)
  // La base contesta como Postgres: hoy entraron $100 en efectivo y se aplicó un anticipo de $300 pagado hace dos días.
  ;(prismaMock.payment.aggregate as jest.Mock).mockImplementation(async ({ where }: { where: unknown }) =>
    json(where).includes('{"not":"RESERVATION_PREPAYMENT"}')
      ? { _count: { _all: 1 }, _sum: { amount: 100 } }
      : { _count: { _all: 2 }, _sum: { amount: 400 } },
  )
})

it('🔴 el anticipo aplicado hoy no suma ni cuenta en «Pagos · 24h»', async () => {
  const r = await getSuperadminDashboardSummary()
  expect(r.payments24h).toMatchObject({ count: 1, volumeCents: 10000 })
})

it('sigue mirando sólo las últimas 24 h (regresión)', async () => {
  await getSuperadminDashboardSummary()
  const { where } = (prismaMock.payment.aggregate as jest.Mock).mock.calls[0][0]
  const desde = where.AND?.[0]?.createdAt?.gte ?? where.createdAt?.gte
  expect(Date.now() - new Date(desde).getTime()).toBeGreaterThanOrEqual(24 * 60 * 60 * 1000 - 5_000)
  expect(Date.now() - new Date(desde).getTime()).toBeLessThan(24 * 60 * 60 * 1000 + 5_000)
})
