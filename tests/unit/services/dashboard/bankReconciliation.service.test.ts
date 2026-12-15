jest.mock('../../../../src/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    payment: { findMany: jest.fn() },
    bankStatement: { findFirst: jest.fn() },
    bankStatementLine: { updateMany: jest.fn() },
    activityLog: { create: jest.fn() },
  },
}))

import { PaymentMethod } from '@prisma/client'

import prisma from '../../../../src/utils/prismaClient'
import {
  confirmMatches,
  loadDepositCandidates,
  matchLines,
  parseBankCsv,
  type DepositCandidate,
  type ParsedBankLine,
} from '../../../../src/services/dashboard/bankReconciliation.service'
import { WHERE_PAYMENT_IS_NOT_RESERVATION_PREPAYMENT } from '../../../../src/services/reservation/reservationPrepaymentMarks'

const p = prisma as unknown as {
  payment: { findMany: jest.Mock }
  bankStatement: { findFirst: jest.Mock }
  bankStatementLine: { updateMany: jest.Mock }
  activityLog: { create: jest.Mock }
}

const noon = (ymd: string): Date => new Date(`${ymd}T12:00:00`)
const line = (
  rowIndex: number,
  ymd: string,
  amountCents: number,
  opts: { reference?: string | null; direction?: 'CREDIT' | 'DEBIT' } = {},
): ParsedBankLine => ({
  rowIndex,
  postedDate: noon(ymd),
  description: 'deposito',
  reference: opts.reference ?? null,
  amountCents,
  direction: opts.direction ?? 'CREDIT',
})
const cand = (ymd: string, netCents: number): DepositCandidate => ({ key: ymd, date: noon(ymd), netCents, paymentCount: 1 })

describe('bankReconciliation — matchLines (the moat)', () => {
  // ---------- NEW FEATURE ----------
  it('exact match: same amount + same day → MATCHED, score 1', () => {
    const r = matchLines([line(0, '2026-06-10', 55_75)], [cand('2026-06-10', 55_75)])
    expect(r[0]).toMatchObject({ matchStatus: 'MATCHED', matchScore: 1, matchedKey: '2026-06-10' })
  })

  it('within date window: bank posts +2 days → MATCHED', () => {
    const r = matchLines([line(0, '2026-06-12', 11_084)], [cand('2026-06-10', 11_084)])
    expect(r[0].matchStatus).toBe('MATCHED')
  })

  it('outside date window: +3 days (default window 2) → UNMATCHED', () => {
    const r = matchLines([line(0, '2026-06-13', 11_084)], [cand('2026-06-10', 11_084)])
    expect(r[0].matchStatus).toBe('UNMATCHED')
  })

  it('amount tolerance: within amountTolCents → MATCHED, score 0.9', () => {
    const r = matchLines([line(0, '2026-06-10', 10_000)], [cand('2026-06-10', 10_002)], { amountTolCents: 5 })
    expect(r[0]).toMatchObject({ matchStatus: 'MATCHED', matchScore: 0.9 })
  })

  it('duplicate: identical (amount, day, ref) appearing twice → second is DUPLICATE', () => {
    const r = matchLines(
      [line(0, '2026-06-10', 5000, { reference: 'ABC' }), line(1, '2026-06-10', 5000, { reference: 'ABC' })],
      [cand('2026-06-10', 5000)],
    )
    expect(r[0].matchStatus).toBe('MATCHED')
    expect(r[1].matchStatus).toBe('DUPLICATE')
  })

  it('one candidate consumed once: two equal deposits, one expected day → 1 MATCHED, 1 UNMATCHED', () => {
    const r = matchLines(
      [line(0, '2026-06-10', 5000, { reference: 'A' }), line(1, '2026-06-10', 5000, { reference: 'B' })],
      [cand('2026-06-10', 5000)],
    )
    const statuses = r.map(x => x.matchStatus).sort()
    expect(statuses).toEqual(['MATCHED', 'UNMATCHED'])
  })

  it('unmatched: deposit with no candidate (cash deposit / external income) → UNMATCHED', () => {
    const r = matchLines([line(0, '2026-06-10', 9999)], [cand('2026-06-10', 5000)])
    expect(r[0].matchStatus).toBe('UNMATCHED')
  })

  // ---------- REGRESSION / INVARIANTS ----------
  it('DEBIT lines are out of scope → UNMATCHED (never consume a candidate)', () => {
    const r = matchLines([line(0, '2026-06-10', -5000, { direction: 'DEBIT' }), line(1, '2026-06-10', 5000)], [cand('2026-06-10', 5000)])
    expect(r[0].matchStatus).toBe('UNMATCHED') // the debit
    expect(r[1].matchStatus).toBe('MATCHED') // the credit still got the candidate
  })

  it('empty inputs → empty result (no throw)', () => {
    expect(matchLines([], [])).toEqual([])
  })
})

describe('bankReconciliation — matchLines · D24: un día con la comisión por calcular no se compara', () => {
  const pendiente = (ymd: string, netCents: number): DepositCandidate => ({ ...cand(ymd, netCents), pendientesDeCosto: 1 })

  it('ni con su neto provisional cuadra: la línea queda POR DECIDIR (no «sin conciliar») y el día no se consume', () => {
    const r = matchLines([line(0, '2026-06-10', 57_00), line(1, '2026-06-11', 58_00)], [pendiente('2026-06-10', 57_00)])
    expect(r).toEqual([
      { rowIndex: 0, matchStatus: 'UNMATCHED', matchScore: 0, matchedKey: null, porDecidir: true },
      { rowIndex: 1, matchStatus: 'UNMATCHED', matchScore: 0, matchedKey: null, porDecidir: true },
    ])
  })

  it('una línea que cuadra con un día completo MÁS CERCANO que cualquier día pendiente se decide como siempre', () => {
    const r = matchLines([line(0, '2026-06-11', 5000)], [pendiente('2026-06-09', 1000), cand('2026-06-11', 5000)])
    expect(r).toEqual([{ rowIndex: 0, matchStatus: 'MATCHED', matchScore: 1, matchedKey: '2026-06-11' }])
  })

  it('pasada exhaustiva #2: el abono NO se pega al día vecino ya firme si un día pendiente está igual de cerca o más', () => {
    // Abono de $97 del 21: el cobro del 20 sigue en $100 (espera su comisión de $3); el 19 ya tiene $97 firmes.
    const masCerca = matchLines([line(0, '2026-06-21', 97_00)], [cand('2026-06-19', 97_00), pendiente('2026-06-20', 100_00)])
    expect(masCerca).toEqual([{ rowIndex: 0, matchStatus: 'UNMATCHED', matchScore: 0, matchedKey: null, porDecidir: true }])
    // Igual de cerca (mismo día que el vecino firme): tampoco se decide.
    const igual = matchLines([line(0, '2026-06-10', 5000)], [pendiente('2026-06-10', 1000), cand('2026-06-10', 5000)])
    expect(igual[0]).toMatchObject({ matchStatus: 'UNMATCHED', porDecidir: true })
    // El día firme no se consume: otra línea que sí es suya lo sigue tomando.
    const despues = matchLines(
      [line(0, '2026-06-21', 97_00), line(1, '2026-06-19', 97_00)],
      [cand('2026-06-19', 97_00), pendiente('2026-06-20', 100_00)],
    )
    expect(despues.map(x => [x.matchStatus, x.matchedKey, x.porDecidir ?? false])).toEqual([
      ['UNMATCHED', null, true],
      ['MATCHED', '2026-06-19', false],
    ])
  })

  it('con tolerancia, un día firme que NO cuadra exacto no gana a un día pendiente de la ventana (su neto final podría ser exacto)', () => {
    const r = matchLines([line(0, '2026-06-10', 10_000)], [cand('2026-06-10', 10_002), pendiente('2026-06-12', 1)], {
      amountTolCents: 5,
    })
    expect(r[0]).toMatchObject({ matchStatus: 'UNMATCHED', porDecidir: true })
  })

  it('fuera de la ventana del día pendiente, «sin conciliar» como siempre; débitos y duplicados no cambian', () => {
    const r = matchLines(
      [
        line(0, '2026-06-20', 9999),
        line(1, '2026-06-10', -5000, { direction: 'DEBIT' }),
        line(2, '2026-06-10', 700, { reference: 'X' }),
        line(3, '2026-06-10', 700, { reference: 'X' }),
      ],
      [pendiente('2026-06-10', 700)],
    )
    expect(r.map(x => [x.matchStatus, x.porDecidir ?? false])).toEqual([
      ['UNMATCHED', false],
      ['UNMATCHED', false],
      ['UNMATCHED', true],
      ['DUPLICATE', false],
    ])
  })
})

describe('bankReconciliation — loadDepositCandidates (pool + ventana)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    p.payment.findMany.mockResolvedValue([])
  })

  it('excluye pagos TEST y ADJUSTMENT del pool (no son depósitos reales); conserva los legacy null', async () => {
    p.payment.findMany.mockResolvedValue([
      { netAmount: 100, createdAt: new Date('2026-06-10T18:00:00Z'), type: 'REGULAR' },
      { netAmount: 999, createdAt: new Date('2026-06-10T18:00:00Z'), type: 'TEST' }, // prueba → fuera
      { netAmount: 555, createdAt: new Date('2026-06-10T18:00:00Z'), type: 'ADJUSTMENT' }, // ajuste → fuera
      { netAmount: 50, createdAt: new Date('2026-06-10T18:00:00Z'), type: null }, // legacy = venta real
    ])
    const cands = await loadDepositCandidates('v1', '2026-06-10', '2026-06-10', 'America/Mexico_City')
    const totalCents = cands.reduce((n, c) => n + c.netCents, 0)
    expect(totalCents).toBe(15000) // (100 + 50) pesos → 15000 centavos; TEST/ADJUSTMENT NO cuentan
  })

  it('excluye CASH y CRYPTOCURRENCY del query (no se depositan electrónicamente al banco)', async () => {
    await loadDepositCandidates('v1', '2026-06-10', '2026-06-10', 'America/Mexico_City')
    const where = p.payment.findMany.mock.calls[0][0].where
    expect(where.method).toEqual({ notIn: [PaymentMethod.CASH, PaymentMethod.CRYPTOCURRENCY] })
  })

  it('🔴 hz:fa9494ad:D14 · «Pagado en línea» (y su reverso) no es un depósito que llegue al banco el día de la llegada', async () => {
    await loadDepositCandidates('v1', '2026-06-10', '2026-06-10', 'America/Mexico_City')
    const where = p.payment.findMany.mock.calls[0][0].where
    expect(where).not.toHaveProperty('OR')
    expect(where.AND).toEqual([WHERE_PAYMENT_IS_NOT_RESERVATION_PREPAYMENT])
  })

  it('amplía SÓLO el borde inferior (el depósito llega T+1/T+2 DESPUÉS de la venta; no mete ventas post-periodo)', async () => {
    await loadDepositCandidates('v1', '2026-06-10', '2026-06-10', 'America/Mexico_City')
    const where = p.payment.findMany.mock.calls[0][0].where
    const gte = (where.createdAt.gte as Date).getTime()
    const lte = (where.createdAt.lte as Date).getTime()
    const dayStart = new Date('2026-06-10T06:00:00.000Z').getTime() // 10-jun 00:00 America/Mexico_City
    const dayEnd = new Date('2026-06-11T05:59:59.999Z').getTime() // 10-jun 23:59:59.999 MX
    expect(gte).toBeLessThanOrEqual(dayStart - 86_400_000) // borde inferior corrido ≥1 día hacia atrás
    expect(lte).toBeLessThan(dayEnd + 86_400_000) // borde superior NO corrido al futuro (sigue ~fin del estado)
  })
  it('🔴 un reembolso por TRANSFERENCIA (EXTERNAL_RECORDED o legacy null) NO se netea: es un débito del banco', async () => {
    const at = new Date('2026-06-10T18:00:00Z')
    p.payment.findMany.mockResolvedValue([
      { netAmount: 250, createdAt: at, type: 'REGULAR', method: 'BANK_TRANSFER', fundsFlow: 'EXTERNAL_RECORDED' },
      { netAmount: -100, createdAt: at, type: 'REFUND', method: 'BANK_TRANSFER', fundsFlow: 'EXTERNAL_RECORDED' }, // fuera
      { netAmount: -40, createdAt: at, type: 'REFUND', method: 'BANK_TRANSFER', fundsFlow: null }, // legacy → fuera
    ])
    const cands = await loadDepositCandidates('v1', '2026-06-10', '2026-06-10', 'America/Mexico_City')
    expect(cands.reduce((n, c) => n + c.netCents, 0)).toBe(25000)
  })

  it('los reembolsos de tarjeta (también registrada a mano), reparto y procesador SÍ se netean', async () => {
    const at = new Date('2026-06-10T18:00:00Z')
    p.payment.findMany.mockResolvedValue([
      { netAmount: 250, createdAt: at, type: 'REGULAR', method: 'CREDIT_CARD', fundsFlow: 'AVOQADO_PROCESSED' },
      { netAmount: -100, createdAt: at, type: 'REFUND', method: 'CREDIT_CARD', fundsFlow: 'EXTERNAL_RECORDED' }, // tarjeta a mano
      { netAmount: -20, createdAt: at, type: 'REFUND', method: 'CREDIT_CARD', fundsFlow: 'AVOQADO_PROCESSED' },
      { netAmount: -10, createdAt: at, type: 'REFUND', method: 'OTHER', fundsFlow: 'EXTERNAL_RECORDED' }, // reparto
    ])
    const cands = await loadDepositCandidates('v1', '2026-06-10', '2026-06-10', 'America/Mexico_City')
    expect(cands.reduce((n, c) => n + c.netCents, 0)).toBe(12000)
  })
})

describe('bankReconciliation — confirmMatches', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    p.bankStatement.findFirst.mockResolvedValue({ id: 'st1' })
    p.bankStatementLine.updateMany.mockResolvedValue({ count: 1 })
    p.activityLog.create.mockResolvedValue({})
  })

  it('SÓLO confirma líneas MATCHED — una línea UNMATCHED/DUPLICATE no es conciliable', async () => {
    const r = await confirmMatches('v1', 's1', 'st1', ['lineMatched', 'lineUnmatched'])
    // el filtro DEBE exigir matchStatus MATCHED: confirmar una línea sin match afirmaría una
    // conciliación que no existe (mentira en la bitácora).
    expect(p.bankStatementLine.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ matchStatus: 'MATCHED', bankStatementId: 'st1', venueId: 'v1' }),
        data: expect.objectContaining({ matchStatus: 'CONFIRMED' }),
      }),
    )
    expect(r.confirmed).toBe(1)
  })
})

describe('bankReconciliation — parseBankCsv', () => {
  it('parses separate cargo/abono columns (Banorte/BBVA style)', () => {
    const csv = [
      'Fecha,Concepto,Referencia,Cargo,Abono',
      '10/06/2026,DEPOSITO TPV,REF123,,"1,234.56"',
      '11/06/2026,COMISION,REF124,50.00,',
    ].join('\n')
    const lines = parseBankCsv(csv)
    expect(lines).toHaveLength(2)
    expect(lines[0]).toMatchObject({ amountCents: 123_456, direction: 'CREDIT', reference: 'REF123' })
    expect(lines[1]).toMatchObject({ amountCents: -5000, direction: 'DEBIT' })
  })

  it('parses a single signed monto column', () => {
    const csv = ['fecha,descripcion,monto', '2026-06-10,Deposito,1500.00', '2026-06-11,Retiro,(200.00)'].join('\n')
    const lines = parseBankCsv(csv)
    expect(lines[0]).toMatchObject({ amountCents: 150_000, direction: 'CREDIT' })
    expect(lines[1]).toMatchObject({ amountCents: -20_000, direction: 'DEBIT' })
  })

  it('skips rows without a valid date (headers/saldos)', () => {
    const csv = ['Fecha,Concepto,Abono', 'Saldo inicial,,', '10/06/2026,Deposito,"500.00"'].join('\n')
    expect(parseBankCsv(csv)).toHaveLength(1)
  })
})
