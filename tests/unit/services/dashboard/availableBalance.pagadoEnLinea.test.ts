/**
 * hz:fa9494ad:D14 (Codex c2 #7) · el saldo disponible y «Pagado en línea».
 *
 * Lo que la clienta pagó en línea al reservar se registra como cobro el día de la llegada, y «Deshacer llegada» lo revierte con una
 * devolución interna. Ninguno es dinero que Avoqado vaya a depositar ese día: ni la proyección de depósitos ni la línea de tiempo
 * de liquidación los cuentan. (El saldo, la tabla por tipo de tarjeta y el calendario ya los dejaban fuera: piden tarjeta, costo de
 * cobro o dinero que Avoqado procesó.)
 */
import { Prisma } from '@prisma/client'
import { getSettlementTimeline, projectHistoricalBalance } from '@/services/dashboard/availableBalance.dashboard.service'
import { sqlPaymentIsNotReservationPrepayment } from '@/services/reservation/reservationPrepaymentMarks'
import { prismaMock } from '@tests/__helpers__/setup'

jest.mock('@/services/dashboard/cashCloseout.dashboard.service', () => ({
  getLastCloseoutDate: jest.fn().mockResolvedValue(new Date('2000-01-01T00:00:00.000Z')),
}))

const json = (w: unknown) => JSON.stringify(w)

describe('hz:fa9494ad:D14 · «Pagado en línea» no es dinero por depositar', () => {
  it('🔴 c2 #7 · la proyección de depósitos no suma el anticipo ni su reverso', async () => {
    ;(prismaMock.$queryRaw as jest.Mock).mockResolvedValueOnce([])
    await projectHistoricalBalance('v1', 7)
    const [partes, ...valores] = (prismaMock.$queryRaw as jest.Mock).mock.calls[0] as [TemplateStringsArray, ...unknown[]]
    expect(Prisma.sql(partes, ...valores).sql).toContain(sqlPaymentIsNotReservationPrepayment('p').sql)
  })

  it('🔴 la línea de tiempo de liquidación no enseña el anticipo como «Otro» por depositar', async () => {
    ;(prismaMock.venue.findUnique as jest.Mock).mockResolvedValue({ timezone: 'America/Mexico_City' })
    const anticipo = {
      id: 'p-anticipo',
      amount: 50,
      tipAmount: 0,
      cashRoundingAmount: 0,
      method: 'OTHER',
      fundsFlow: 'EXTERNAL_RECORDED',
      createdAt: new Date('2026-12-10T18:00:00Z'),
      merchantAccountId: null,
      transactionCost: null,
      transaction: null,
    }
    // La base contesta como Postgres: sin la marca que lo excluye, la página trae el anticipo.
    ;(prismaMock.payment.findMany as jest.Mock).mockImplementation(async ({ where }: { where: unknown }) =>
      json(where).includes('{"not":"RESERVATION_PREPAYMENT"}') ? [] : [anticipo],
    )
    const timeline = await getSettlementTimeline('v1', { from: new Date('2026-12-10T06:00:00Z'), to: new Date('2026-12-11T05:59:59Z') })
    expect(timeline).toEqual([])
  })
})
