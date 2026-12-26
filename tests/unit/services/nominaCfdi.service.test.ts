/**
 * Unit tests para el builder del CFDI de nómina (buildPayrollReceiptParams, función pura).
 *  - mapea el cálculo a claves SAT: percepción 001, deducciones ISR(002)+IMSS(001), subsidio→otrosPagos(002);
 *  - periodicidad → c_PeriodicidadPago + días pagados; fechas del periodo; SDI fallback del SBC.
 */
import { Prisma } from '@prisma/client'
import { buildPayrollReceiptParams, stampPayrollReceipts } from '../../../src/services/fiscal/nominaCfdi.service'

const mockTimbrar = jest.fn()
const mockGuardar = jest.fn()
const mockLog = jest.fn()
jest.mock('../../../src/config/logger', () => ({
  __esModule: true,
  default: { error: (...a: unknown[]) => mockLog(...a), info: jest.fn() },
}))
jest.mock('../../../src/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))
jest.mock('../../../src/services/fiscal/chartOfAccounts.service', () => ({
  resolveScopeOrNull: async () => ({ organizationId: 'o1', rfc: 'AAA010101AAA' }),
}))
jest.mock('../../../src/services/fiscal/fiscalKey.service', () => ({ decryptProviderKey: () => 'sk_test' }))
jest.mock('../../../src/services/fiscal/providers/facturapi.provider', () => ({
  FacturapiProvider: jest.fn(() => ({ createPayrollReceipt: (...a: unknown[]) => mockTimbrar(...a) })),
}))
jest.mock('../../../src/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    payrollRun: { findFirst: async () => run({ id: 'run-1' }) },
    fiscalEmisor: { findFirst: async () => ({ provider: 'FACTURAPI', providerKeyEnc: 'x', csdStatus: 'ACTIVE' }) },
    venue: { findUnique: async () => ({ zipCode: '06700' }) },
    payrollLine: {
      findMany: async () => [line({ cfdiStatus: 'PENDING', employeeId: 'emp-1' })],
      update: (...a: unknown[]) => mockGuardar(...a),
    },
    employee: { findUnique: async () => emp({ id: 'emp-1' }) },
  },
}))

const emp = (over: Record<string, unknown> = {}) =>
  ({
    id: 'emp-12345678abcdef',
    rfcEmpleado: 'JUAP900101AB1',
    nombre: 'Juan Pérez',
    curp: 'JUAP900101HDFXXX01',
    nss: '12345678901',
    puesto: 'Cajero',
    tipoContrato: '01',
    tipoRegimen: '02',
    claveEntFed: 'CMX',
    numEmpleado: null,
    registroPatronal: 'B5510768108',
    sbcMensualCents: 21_000_00,
    salarioDiarioIntegradoCents: null,
    fechaIngreso: new Date('2024-01-15T12:00:00Z'),
    ...over,
  }) as any

const line = (over: Record<string, unknown> = {}) =>
  ({
    id: 'line-1',
    percepcionGravadaCents: 20_000_00,
    percepcionExentaCents: 0,
    isrCents: 2_604_00,
    imssObreroCents: 475_00,
    subsidioCents: 0,
    otrasDeduccionesCents: 0,
    ...over,
  }) as any

const run = (over: Record<string, unknown> = {}) =>
  ({ period: '2026-06', periodicidad: 'MENSUAL', fechaPago: new Date('2026-06-30T12:00:00Z'), ...over }) as any

describe('buildPayrollReceiptParams', () => {
  it('mapea percepción 001, deducciones ISR(002)+IMSS(001), periodicidad y fechas', () => {
    const p = buildPayrollReceiptParams(emp(), line(), run(), '06700')
    expect(p.percepciones).toEqual([
      { clave: '001', concepto: 'Sueldos, Salarios Rayas y Jornales', gravadoCents: 20_000_00, exentoCents: 0 },
    ])
    expect(p.deducciones).toEqual([
      { clave: '002', concepto: 'ISR', importeCents: 2_604_00 },
      { clave: '001', concepto: 'Seguridad social (IMSS)', importeCents: 475_00 },
    ])
    expect(p.receptor.periodicidadPago).toBe('04') // MENSUAL
    expect(p.numDiasPagados).toBe(30)
    expect(p.fechaInicialPago).toBe('2026-06-01')
    expect(p.fechaFinalPago).toBe('2026-06-30')
    expect(p.fechaPago).toBe('2026-06-30')
    expect(p.tipoNomina).toBe('O')
    expect(p.idempotencyKey).toBe('payroll-cfdi:line-1:v1')
  })

  it('omite deducciones en cero (no emite ISR=0)', () => {
    const p = buildPayrollReceiptParams(emp(), line({ isrCents: 0, imssObreroCents: 118_75 }), run(), '06700')
    expect(p.deducciones).toEqual([{ clave: '001', concepto: 'Seguridad social (IMSS)', importeCents: 118_75 }])
  })

  it('subsidio > 0 → otrosPagos clave 002 con subsidio causado', () => {
    const p = buildPayrollReceiptParams(emp(), line({ isrCents: 0, subsidioCents: 535_65 }), run(), '06700')
    expect(p.otrosPagos).toEqual([
      { clave: '002', concepto: 'Subsidio para el empleo', importeCents: 535_65, subsidioCausadoCents: 535_65 },
    ])
  })

  it('sin subsidio → otrosPagos vacío', () => {
    expect(buildPayrollReceiptParams(emp(), line(), run(), '06700').otrosPagos).toEqual([])
  })

  it('numEmpleado fallback = últimos 8 chars del id; receptor + registro patronal', () => {
    const p = buildPayrollReceiptParams(emp({ numEmpleado: null }), line(), run(), '06700')
    expect(p.receptor.numEmpleado).toBe('5678abcdef'.slice(-8))
    expect(p.receptor.claveEntFed).toBe('CMX')
    expect(p.receptor.codigoPostal).toBe('06700')
    expect(p.registroPatronal).toBe('B5510768108')
    expect(p.receptor.fechaInicioRelLaboral).toBe('2024-01-15')
  })

  it('SDI fallback = SBC/30 cuando no se captura', () => {
    const p = buildPayrollReceiptParams(emp({ salarioDiarioIntegradoCents: null, sbcMensualCents: 21_000_00 }), line(), run(), '06700')
    expect(p.receptor.salarioDiarioIntegradoCents).toBe(Math.round(21_000_00 / 30))
  })

  it('quincenal → c_PeriodicidadPago 03, 15 días', () => {
    const p = buildPayrollReceiptParams(emp(), line(), run({ periodicidad: 'QUINCENAL' }), '06700')
    expect(p.receptor.periodicidadPago).toBe('03')
    expect(p.numDiasPagados).toBe(15)
  })
})

/** hz:39ee10e9:D8 · Lo que lee la persona cuando un recibo no se timbra. */
describe('stampPayrollReceipts: el error de cada recibo', () => {
  const elError = async () => (await stampPayrollReceipts('v1', 'run-1', { staffId: 's1' })).errors[0].error
  beforeEach(() => {
    jest.clearAllMocks()
    mockTimbrar.mockResolvedValue({ uuid: 'u1', providerInvoiceId: 'inv1' })
    mockGuardar.mockResolvedValue({})
  })

  it('lo que contesta quien timbra llega tal cual: dice qué dato corregir', async () => {
    const motivo = 'El RFC del receptor no existe en la lista de RFC inscritos no cancelados del SAT.'
    mockTimbrar.mockRejectedValue(new Error(motivo))
    expect(await elError()).toBe(motivo)
    expect(mockGuardar).toHaveBeenCalledWith(expect.objectContaining({ data: { cfdiStatus: 'ERROR', cfdiError: motivo } }))
  })

  // Así truenan de verdad: `fetch` avisa con TypeError; el SDK pasa la página de un 502 como mensaje; Prisma, con su propia clase.
  it.each([
    ['se cortó la conexión', new TypeError('fetch failed')],
    ['un puerto que no contesta', new Error('connect ECONNREFUSED 10.0.0.5:5432')],
    ['la página de error de un proxy', new Error('<html><head><title>502 Bad Gateway</title></head></html>')],
    ['la base falló', new Prisma.PrismaClientKnownRequestError('Transaction API error', { code: 'P2028', clientVersion: '6' })],
  ])('🔴 %s: no enseña el mensaje técnico ni invita a repetir a ciegas; el técnico queda en el log', async (_n, tecnico) => {
    mockTimbrar.mockRejectedValue(tecnico)
    const leido = await elError()
    expect(leido).not.toContain(tecnico.message)
    expect(leido).toContain('No pudimos confirmar si este recibo quedó timbrado')
    expect(leido.length).toBeLessThanOrEqual(200)
    expect(mockGuardar).toHaveBeenCalledWith(expect.objectContaining({ data: { cfdiStatus: 'ERROR', cfdiError: leido } }))
    expect(mockLog).toHaveBeenCalledWith(expect.stringContaining(tecnico.message))
  })

  it('🔴 se timbró pero no se pudo guardar: tampoco dice que no se timbró', async () => {
    mockGuardar.mockRejectedValueOnce(new Error('Invalid `prisma.payrollLine.update()` invocation'))
    expect(await elError()).toContain('No pudimos confirmar si este recibo quedó timbrado')
  })
})
