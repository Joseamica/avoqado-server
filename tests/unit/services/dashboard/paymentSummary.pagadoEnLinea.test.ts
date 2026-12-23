/**
 * hz:fa9494ad:D14 — «Pagado en línea» en el resumen de /payments.
 *
 * El anticipo de una reserva aplicado a su cuenta (y su reverso al deshacer la llegada) es un renglón de la lista: la cajera lo ve en
 * la cuenta. Pero ese dinero no se movió ese día: no entra a las tarjetas de dinero («Transacciones», «Total cobrado», «Ventas
 * netas»), que salen de `filteredGroups`. Las pestañas (`groups`) siguen contando renglones, para cuadrar con la lista.
 */
import { Prisma } from '@prisma/client'

const mockQueryRaw = jest.fn()
jest.mock('@/utils/prismaClient', () => ({ __esModule: true, default: { $queryRaw: (...a: unknown[]) => mockQueryRaw(...a) } }))

const mockForEachLegacy = jest.fn()
jest.mock('@/services/legacy/qrPayments.legacy.service', () => ({
  ...jest.requireActual('@/services/legacy/qrPayments.legacy.service'),
  shouldIncludeLegacyPayments: () => true,
  forEachLegacyPaymentPage: (...a: unknown[]) => mockForEachLegacy(...a),
  filterLegacyRowsByMethodSource: (rows: unknown[]) => rows,
}))

import { getPaymentsSummary } from '@/services/dashboard/paymentSummary.dashboard.service'
import { MINDFORM_NEW_VENUE_ID } from '@/services/legacy/qrPayments.legacy.service'
import { sqlPaymentIsNotReservationPrepayment } from '@/services/reservation/reservationPrepaymentMarks'

const MARCA = sqlPaymentIsNotReservationPrepayment('p').sql
/** El SQL completo de la consulta de grupos, con los fragmentos anidados ya aplanados. */
const sqlDeGrupos = () => {
  const [cadenas, ...valores] = mockQueryRaw.mock.calls[0] as [TemplateStringsArray, ...unknown[]]
  return Prisma.sql(cadenas, ...(valores as Prisma.Sql[])).sql
}
const fila = (o: Record<string, unknown>) => ({
  status: 'COMPLETED',
  type: 'REGULAR',
  count: 0,
  amount: new Prisma.Decimal(0),
  tipAmount: new Prisma.Decimal(0),
  fcount: 0,
  famount: new Prisma.Decimal(0),
  ftipAmount: new Prisma.Decimal(0),
  ...o,
})

beforeEach(() => {
  jest.clearAllMocks()
  mockForEachLegacy.mockResolvedValue({ unavailable: false })
})

describe('hz:fa9494ad:D14 — «Pagado en línea» fuera de las tarjetas de dinero de /payments', () => {
  it('🔴 sólo los agregados de las tarjetas (fcount, famount, ftipAmount) dejan fuera el anticipo; el WHERE de las pestañas no', async () => {
    mockQueryRaw.mockResolvedValueOnce([])
    await getPaymentsSummary('venue-1', { startDate: '2026-06-01T06:00:00.000Z', endDate: '2026-06-02T05:59:59.999Z' })
    const sql = sqlDeGrupos()
    const [select, resto] = sql.split('FROM "Payment" p')
    expect(select.split(MARCA)).toHaveLength(4) // una vez en cada uno de los tres agregados de las tarjetas
    expect(resto).not.toContain(MARCA) // la lista y las pestañas siguen viendo el renglón
  })

  it('las pestañas cuentan el renglón (cuadran con la lista) y las tarjetas no lo suman', async () => {
    // $300 de anticipo + $116 con tarjeta en la misma cuenta: 2 renglones, $116 de dinero.
    mockQueryRaw.mockResolvedValueOnce([fila({ count: 2, amount: new Prisma.Decimal(416), fcount: 1, famount: new Prisma.Decimal(116) })])
    const r = await getPaymentsSummary('venue-1')
    expect(r.groups).toEqual([{ status: 'COMPLETED', type: 'REGULAR', count: 2, amount: 416, tipAmount: 0 }])
    expect(r.total).toBe(2)
    expect(r.filteredGroups).toEqual([{ status: 'COMPLETED', type: 'REGULAR', count: 1, amount: 116, tipAmount: 0 }])
    expect(r.filteredTotal).toBe(1)
  })

  it('un grupo que sólo trae el reverso del anticipo no aparece en las tarjetas («Reembolsadas» no suma dinero)', async () => {
    mockQueryRaw.mockResolvedValueOnce([fila({ type: 'REFUND', count: 1, amount: new Prisma.Decimal(-300), fcount: 0 })])
    const r = await getPaymentsSummary('venue-1')
    expect(r.groups).toEqual([{ status: 'COMPLETED', type: 'REFUND', count: 1, amount: -300, tipAmount: 0 }])
    expect(r.filteredGroups).toEqual([])
  })

  it('🔴 con las filas del QR legacy y sin filtros del navegador, las tarjetas NO se vuelven las pestañas (el anticipo seguiría fuera)', async () => {
    mockQueryRaw.mockResolvedValueOnce([fila({ count: 2, amount: new Prisma.Decimal(416), fcount: 1, famount: new Prisma.Decimal(116) })])
    mockForEachLegacy.mockImplementationOnce(async (_q: unknown, alPaginar: (rows: unknown[]) => void) => {
      alPaginar([{ status: 'COMPLETED', type: 'REGULAR', amount: 50, tipAmount: 0 }])
      return { unavailable: false }
    })
    const r = await getPaymentsSummary(MINDFORM_NEW_VENUE_ID)
    expect(r.groups).toEqual([{ status: 'COMPLETED', type: 'REGULAR', count: 3, amount: 466, tipAmount: 0 }])
    expect(r.filteredGroups).toEqual([{ status: 'COMPLETED', type: 'REGULAR', count: 2, amount: 166, tipAmount: 0 }])
  })

  it('regresión — sin anticipos, las tarjetas siguen siendo iguales a las pestañas', async () => {
    mockQueryRaw.mockResolvedValueOnce([
      fila({
        count: 3,
        amount: new Prisma.Decimal(300),
        tipAmount: new Prisma.Decimal(30),
        fcount: 3,
        famount: new Prisma.Decimal(300),
        ftipAmount: new Prisma.Decimal(30),
      }),
    ])
    const r = await getPaymentsSummary('venue-1')
    expect(r.filteredGroups).toEqual(r.groups)
    expect(r.filteredTotal).toBe(r.total)
  })
})
