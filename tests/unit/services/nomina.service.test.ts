/**
 * Unit tests para el cálculo de nómina (computePayrollLine, función pura) y la orquestación
 * runPayroll (atomicidad corrida+líneas, recuperación de corridas DRAFT atascadas, idempotencia).
 *  - ISR a retener = tarifa art-96 mensual − subsidio para el empleo (2026: $535.65 ≤ $11,492.66);
 *  - IMSS obrero = 2.375% del SBC;
 *  - el subsidio que excede al ISR NO se entrega (DOF 1-may-2024, art. segundo);
 *  - escala por periodicidad (quincenal = mitad).
 */
jest.mock('../../../src/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    employee: { findMany: jest.fn(), create: jest.fn() },
    venue: { findUnique: jest.fn() },
    fiscalEmisor: { findFirst: jest.fn() },
    payrollRun: { findUnique: jest.fn(), create: jest.fn(), update: jest.fn() },
    payrollLine: { createMany: jest.fn() },
    $transaction: jest.fn(),
  },
}))
jest.mock('../../../src/services/fiscal/journalEntry.service', () => ({ postJournalEntry: jest.fn() }))
jest.mock('../../../src/services/fiscal/accountMapping.service', () => ({ getMappings: jest.fn() }))
jest.mock('../../../src/services/fiscal/chartOfAccounts.service', () => ({ resolveScopeOrNull: jest.fn() }))
jest.mock('../../../src/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))

import { computePayrollLine, computePayrollPreview, createEmployee, runPayroll } from '../../../src/services/fiscal/nomina.service'
import prisma from '../../../src/utils/prismaClient'
import { postJournalEntry } from '../../../src/services/fiscal/journalEntry.service'
import { getMappings } from '../../../src/services/fiscal/accountMapping.service'
import { resolveScopeOrNull } from '../../../src/services/fiscal/chartOfAccounts.service'

describe('computePayrollLine', () => {
  it('$20,000/mes (sin subsidio): ISR retenido = tarifa art-96, IMSS 2.375%, neto', () => {
    const r = computePayrollLine({ salarioMensualBrutoCents: 20_000_00, periodicidad: 'MENSUAL', anio: 2025 })
    expect(r.totalPercepcionesCents).toBe(20_000_00)
    expect(r.subsidioCents).toBe(0) // > $11,492.66 → sin subsidio
    expect(r.isrRetenidoCents).toBe(2_604_00) // applyTariff($20k) verificado
    expect(r.imssObreroCents).toBe(475_00) // 20,000 × 2.375%
    expect(r.subsidioEntregadoCents).toBe(0)
    expect(r.netoCents).toBe(16_921_00) // 20,000 − 2,604 − 475
  })

  // hz:9bf53679:D2 · DOF 1-may-2024, artículo segundo: si el ISR es menor que el subsidio, «ni se entregará cantidad alguna».
  it.each([
    ['MENSUAL', 5_000_00, 118_75, 4_881_25],
    ['QUINCENAL', 2_500_00, 59_38, 2_440_62],
  ] as const)('$5,000/mes (subsidio > ISR), %s: no retiene ISR y NO entrega el sobrante', (periodicidad, percepcion, imss, neto) => {
    const r = computePayrollLine({ salarioMensualBrutoCents: 5_000_00, periodicidad, anio: 2026 })
    expect(r.totalPercepcionesCents).toBe(percepcion)
    expect(r.isrRetenidoCents).toBe(0)
    expect(r.subsidioEntregadoCents).toBe(0)
    expect(r.imssObreroCents).toBe(imss)
    expect(r.netoCents).toBe(neto)
  })

  it('$10,000/mes (subsidio < ISR): el subsidio sólo baja la retención', () => {
    const r = computePayrollLine({ salarioMensualBrutoCents: 10_000_00, periodicidad: 'MENSUAL', anio: 2026 })
    expect(r.isrCausadoCents).toBe(729_02) // 420.95 + (10,000 − 7,168.52) × 10.88 %
    expect(r.isrRetenidoCents).toBe(193_37) // 729.02 − 535.65
    expect(r.netoCents).toBe(9_569_13) // 10,000 − 193.37 − 237.50
  })

  it('el asiento cuadra: percepciones == isrRet + imss + neto', () => {
    for (const salario of [3_000_00, 8_000_00, 12_000_00, 20_000_00, 50_000_00]) {
      const r = computePayrollLine({ salarioMensualBrutoCents: salario, periodicidad: 'MENSUAL', anio: 2025 })
      expect(r.isrRetenidoCents + r.imssObreroCents + r.netoCents).toBe(r.totalPercepcionesCents)
    }
  })

  it('usa el SBC para IMSS si se provee (distinto del bruto)', () => {
    const r = computePayrollLine({ salarioMensualBrutoCents: 20_000_00, sbcMensualCents: 21_000_00, periodicidad: 'MENSUAL', anio: 2025 })
    expect(r.imssObreroCents).toBe(498_75) // 21,000 × 2.375%
  })

  it('D31 · en 2026 la retención usa la tarifa del Anexo 8 de 2026: $20,000/mes retiene $2,383.65', () => {
    const r = computePayrollLine({ salarioMensualBrutoCents: 20_000_00, periodicidad: 'MENSUAL', anio: 2026 })
    // 2026: renglón $17,533.65 · $1,856.84 · 21.36 % ⇒ 185,684 + (2,000,000 − 1,753,365) × 0.2136 = 238,365 ¢
    expect(r.isrRetenidoCents).toBe(2_383_65)
    expect(r.netoCents).toBe(17_141_35) // 20,000 − 2,383.65 − 475
  })

  it('quincenal = mitad de la percepción mensual', () => {
    const mensual = computePayrollLine({ salarioMensualBrutoCents: 20_000_00, periodicidad: 'MENSUAL', anio: 2025 })
    const quincenal = computePayrollLine({ salarioMensualBrutoCents: 20_000_00, periodicidad: 'QUINCENAL', anio: 2025 })
    expect(quincenal.totalPercepcionesCents).toBe(mensual.totalPercepcionesCents / 2)
  })
})

const p = prisma as unknown as {
  employee: { findMany: jest.Mock; create: jest.Mock }
  venue: { findUnique: jest.Mock }
  fiscalEmisor: { findFirst: jest.Mock }
  payrollRun: { findUnique: jest.Mock; create: jest.Mock; update: jest.Mock }
  payrollLine: { createMany: jest.Mock }
  $transaction: jest.Mock
}
const mPost = postJournalEntry as jest.Mock
const mMappings = getMappings as jest.Mock
const mScope = resolveScopeOrNull as jest.Mock

const PAYROLL_MAP = {
  mappings: ['PAYROLL_SALARIES', 'ISR_PAYROLL_WITHHELD', 'IMSS_PAYABLE', 'SALARIES_PAYABLE'].map(m => ({
    movementType: m,
    account: { id: 'acc-' + m },
  })),
}

// Totales persistidos de una corrida de 1 empleado $20k MENSUAL (verificados arriba en computePayrollLine).
const existingRun = (over: Record<string, unknown> = {}) => ({
  id: 'run1',
  organizationId: 'org1',
  rfc: 'EKU9003173C9',
  venueId: 'v1',
  period: '2026-06',
  periodicidad: 'MENSUAL',
  fechaPago: new Date('2026-06-28T12:00:00.000Z'),
  empleados: 1,
  posted: false,
  journalEntryId: null,
  status: 'DRAFT',
  totalPercepcionesCents: 20_000_00,
  totalIsrCents: 2_604_00,
  totalSubsidioCents: 0,
  totalImssObreroCents: 475_00,
  totalNetoCents: 16_921_00,
  ...over,
})

describe('computePayrollPreview — filtra por periodicidad del empleado', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mScope.mockResolvedValue({ organizationId: 'org1', rfc: 'EKU9003173C9', venueType: 'AUTO_SERVICE' })
    p.employee.findMany.mockResolvedValue([])
  })

  it('una corrida SEMANAL sólo considera empleados con periodicidadPago SEMANAL (no barre a los mensuales)', async () => {
    await computePayrollPreview('v1', '2026-06', 'SEMANAL')
    expect(p.employee.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ periodicidadPago: 'SEMANAL', activo: true }) }),
    )
  })

  it('una corrida MENSUAL sólo considera empleados MENSUAL', async () => {
    await computePayrollPreview('v1', '2026-06', 'MENSUAL')
    expect(p.employee.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ periodicidadPago: 'MENSUAL' }) }),
    )
  })
})

// hz:9bf53679:D2 (Codex r2 #2): a un empleado no se le puede corregir el sueldo; si entra con un neto negativo, frena la nómina de todos.
describe('createEmployee — un sueldo que deja el neto en negativo', () => {
  it('no se da de alta y dice qué revisar', async () => {
    jest.clearAllMocks()
    mScope.mockResolvedValue({ organizationId: 'org1', rfc: 'EKU9003173C9', venueType: 'AUTO_SERVICE' })
    await expect(
      createEmployee(
        'v1',
        { nombre: 'Beto', rfcEmpleado: 'XAXX010101001', salarioMensualBrutoCents: 200_00, sbcMensualCents: 10_000_00 },
        { staffId: 's' },
      ),
    ).rejects.toThrow(/Beto.*salario/)
    expect(p.employee.create).not.toHaveBeenCalled()
  })
})

describe('runPayroll — atomicidad y recuperación', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mScope.mockResolvedValue({ organizationId: 'org1', rfc: 'EKU9003173C9', venueType: 'AUTO_SERVICE' })
    mMappings.mockResolvedValue(PAYROLL_MAP)
    p.venue.findUnique.mockResolvedValue({ timezone: 'America/Mexico_City' })
    p.fiscalEmisor.findFirst.mockResolvedValue({ isnRate: 0 }) // sin ISN por default
    p.employee.findMany.mockResolvedValue([
      { id: 'e1', nombre: 'Ana', rfcEmpleado: 'XAXX010101000', salarioMensualBrutoCents: 20_000_00, sbcMensualCents: null, activo: true },
    ])
    p.payrollRun.create.mockResolvedValue(existingRun({ posted: false }))
    p.payrollRun.update.mockResolvedValue({})
    p.payrollLine.createMany.mockResolvedValue({})
    p.$transaction.mockImplementation(async (cb: any) => cb(p)) // tx interactiva → ejecuta con el mismo mock
    mPost.mockResolvedValue({ id: 'je-pay' })
  })

  // hz:fadcb147:D31 (Codex r1, hallazgo 2): la retención usa la tarifa vigente al PAGAR el sueldo (art. 96), no la del mes trabajado.
  it.each([
    ['2025-12', '2026-01-05', 2_383_65], // diciembre de 2025 pagado en enero de 2026 ⇒ tarifa de 2026
    ['2026-01', '2025-12-31', 2_604_00], // enero de 2026 pagado el 31 de diciembre de 2025 ⇒ tarifa de 2025
  ])('D31 · periodo %s pagado el %s retiene con la tarifa del año del pago', async (period, fechaPago, isr) => {
    p.payrollRun.findUnique.mockResolvedValue(null)
    await runPayroll('v1', period, 'MENSUAL', fechaPago, { staffId: 's' })
    expect(p.payrollRun.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ totalIsrCents: isr }) }))
  })

  it('corrida previa SIN postear (DRAFT) → re-postea la póliza y la marca POSTED (no la deja atascada)', async () => {
    p.payrollRun.findUnique.mockResolvedValue(existingRun({ posted: false }))
    const r = await runPayroll('v1', '2026-06', 'MENSUAL', '2026-06-28', { staffId: 's' })
    expect(mPost).toHaveBeenCalledTimes(1)
    expect(mPost.mock.calls[0][1].idempotencyKey).toBe('payroll:run1:v1')
    // la póliza reconstruida SÓLO desde los totales persistidos cuadra (Σdebe == Σhaber)
    const lines = mPost.mock.calls[0][1].lines
    const debe = lines.reduce((n: number, l: any) => n + l.debitCents, 0)
    const haber = lines.reduce((n: number, l: any) => n + l.creditCents, 0)
    expect(debe).toBe(haber)
    expect(p.payrollRun.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'run1' },
        data: expect.objectContaining({ posted: true, status: 'POSTED', journalEntryId: 'je-pay' }),
      }),
    )
    expect(p.payrollRun.create).not.toHaveBeenCalled() // NO crea una segunda corrida
    expect(r.posted).toBe(true)
    expect(r.alreadyExists).toBe(true)
  })

  it('recuperación: postea bajo el venueId ORIGINAL de la corrida (no el del llamador) y reporta el subsidio entregado derivado', async () => {
    // Corrida creada por otro local del mismo (org,rfc), empleado de salario bajo → subsidio entregado > 0.
    p.payrollRun.findUnique.mockResolvedValue(
      existingRun({
        venueId: 'vOriginal',
        posted: false,
        totalPercepcionesCents: 5_000_00,
        totalIsrCents: 0,
        totalImssObreroCents: 118_75,
        totalSubsidioCents: 535_65,
        totalNetoCents: 5_130_33,
      }),
    )
    const r = await runPayroll('vCaller', '2026-06', 'MENSUAL', '2026-06-28', { staffId: 's' })
    // la póliza se postea bajo el local que CREÓ la corrida, no el que disparó la recuperación
    expect(mPost.mock.calls[0][0]).toBe('vOriginal')
    // el retorno reporta el subsidio entregado REAL (derivado de la identidad del neto), no 0
    expect(r.totals.subsidioEntregadoCents).toBe(249_08) // 5130.33 − 5000 + 0 + 118.75
    const lines = mPost.mock.calls[0][1].lines
    expect(lines.reduce((n: number, l: any) => n + l.debitCents, 0)).toBe(lines.reduce((n: number, l: any) => n + l.creditCents, 0))
  })

  // hz:9bf53679:D2 (Codex r1 #1): sin el subsidio de más, un sueldo capturado por día (en vez de por mes) deja el neto en negativo.
  it('un neto negativo NO se guarda ni se postea: dice de quién es y qué revisar', async () => {
    p.payrollRun.findUnique.mockResolvedValue(null)
    p.employee.findMany.mockResolvedValue([
      { id: 'e1', nombre: 'Ana', rfcEmpleado: 'XAXX010101000', salarioMensualBrutoCents: 5_000_00, sbcMensualCents: null },
      { id: 'e2', nombre: 'Beto', rfcEmpleado: 'XAXX010101001', salarioMensualBrutoCents: 200_00, sbcMensualCents: 10_000_00 },
    ])
    await expect(runPayroll('v1', '2026-06', 'MENSUAL', '2026-06-28', { staffId: 's' })).rejects.toThrow(/Beto.*salario/)
    expect(p.payrollRun.create).not.toHaveBeenCalled()
    expect(mPost).not.toHaveBeenCalled()
  })

  it('corrida previa YA posteada → no re-postea (idempotente)', async () => {
    p.payrollRun.findUnique.mockResolvedValue(existingRun({ posted: true, journalEntryId: 'je-old', status: 'POSTED' }))
    const r = await runPayroll('v1', '2026-06', 'MENSUAL', '2026-06-28', { staffId: 's' })
    expect(mPost).not.toHaveBeenCalled()
    expect(p.payrollRun.update).not.toHaveBeenCalled()
    expect(p.payrollRun.create).not.toHaveBeenCalled()
    expect(r.alreadyExists).toBe(true)
    expect(r.posted).toBe(true)
  })

  it('corrida nueva → crea corrida + líneas en UNA transacción, postea y marca POSTED', async () => {
    p.payrollRun.findUnique.mockResolvedValue(null)
    const r = await runPayroll('v1', '2026-06', 'MENSUAL', '2026-06-28', { staffId: 's' })
    expect(p.$transaction).toHaveBeenCalledTimes(1) // create + createMany atómicos (nunca corrida sin líneas)
    expect(p.payrollRun.create).toHaveBeenCalled()
    expect(p.payrollLine.createMany).toHaveBeenCalled()
    expect(mPost).toHaveBeenCalledTimes(1)
    const lines = mPost.mock.calls[0][1].lines
    expect(lines.reduce((n: number, l: any) => n + l.debitCents, 0)).toBe(lines.reduce((n: number, l: any) => n + l.creditCents, 0))
    expect(p.payrollRun.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ posted: true, status: 'POSTED' }) }),
    )
    expect(r.posted).toBe(true)
  })

  it('corrida nueva: si la póliza FALLA, la corrida NO se marca POSTED (queda DRAFT, recuperable)', async () => {
    p.payrollRun.findUnique.mockResolvedValue(null)
    mPost.mockRejectedValueOnce(new Error('serialization failure'))
    await expect(runPayroll('v1', '2026-06', 'MENSUAL', '2026-06-28', { staffId: 's' })).rejects.toThrow()
    expect(p.payrollRun.update).not.toHaveBeenCalled() // nunca POSTED sin póliza
  })

  describe('ISN (impuesto sobre nómina, a cargo del patrón)', () => {
    it('sin tasa (isnRate=0) → isnCents 0 y la póliza no lleva líneas de ISN', async () => {
      p.payrollRun.findUnique.mockResolvedValue(null)
      const r = await runPayroll('v1', '2026-06', 'MENSUAL', '2026-06-28', { staffId: 's' })
      expect(r.isnCents).toBe(0)
    })

    it('con tasa 3% → isnCents = percepciones × 0.03 (reportado aunque falte el mapeo)', async () => {
      p.payrollRun.findUnique.mockResolvedValue(null)
      p.fiscalEmisor.findFirst.mockResolvedValue({ isnRate: 0.03 })
      const r = await runPayroll('v1', '2026-06', 'MENSUAL', '2026-06-28', { staffId: 's' })
      // Ana $20,000/mes MENSUAL → percepciones 20,000 → ISN 3% = $600
      expect(r.isnCents).toBe(600_00)
    })

    it('con tasa + mapeos → la póliza incluye 2 líneas balanceadas de ISN (DEBE gasto / HABER por pagar)', async () => {
      p.payrollRun.findUnique.mockResolvedValue(null)
      p.fiscalEmisor.findFirst.mockResolvedValue({ isnRate: 0.03 })
      mMappings.mockResolvedValue({
        mappings: [
          ...PAYROLL_MAP.mappings,
          { movementType: 'ISN_EXPENSE', account: { id: 'acc:ISN_EXPENSE', code: '601.85' } },
          { movementType: 'ISN_PAYABLE', account: { id: 'acc:ISN_PAYABLE', code: '213.04' } },
        ],
      })
      await runPayroll('v1', '2026-06', 'MENSUAL', '2026-06-28', { staffId: 's' })
      const lines = mPost.mock.calls[0][1].lines
      const isnDebe = lines.find((l: any) => l.ledgerAccountId === 'acc:ISN_EXPENSE')
      const isnHaber = lines.find((l: any) => l.ledgerAccountId === 'acc:ISN_PAYABLE')
      expect(isnDebe.debitCents).toBe(600_00)
      expect(isnHaber.creditCents).toBe(600_00)
      // la póliza sigue cuadrando con las líneas de ISN incluidas
      expect(lines.reduce((n: number, l: any) => n + l.debitCents, 0)).toBe(lines.reduce((n: number, l: any) => n + l.creditCents, 0))
    })
  })
})
