/**
 * Unit tests para el builder del CFDI de nómina (buildPayrollReceiptParams, función pura).
 *  - mapea el cálculo a claves SAT: percepción 001, deducciones ISR(002)+IMSS(001), subsidio→otrosPagos(002);
 *  - periodicidad → c_PeriodicidadPago + días pagados; fechas del periodo; SDI fallback del SBC.
 */
import { Prisma } from '@prisma/client'
import { buildPayrollReceiptParams, stampPayrollReceipts } from '../../../src/services/fiscal/nominaCfdi.service'
import { ProviderHttpError } from '../../../src/services/fiscal/providers/facturapi.provider'

const mockTimbrar = jest.fn()
const mockBuscar = jest.fn()
const mockGuardar = jest.fn()
const mockGuardarError = jest.fn()
let mockEstado = 'PENDING'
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
  ...jest.requireActual('../../../src/services/fiscal/providers/facturapi.provider'),
  FacturapiProvider: jest.fn(() => ({
    createPayrollReceipt: (...a: unknown[]) => mockTimbrar(...a),
    findByExternalId: (...a: unknown[]) => mockBuscar(...a),
  })),
}))
jest.mock('../../../src/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    payrollRun: { findFirst: async () => run({ id: 'run-1' }) },
    fiscalEmisor: { findFirst: async () => ({ provider: 'FACTURAPI', providerKeyEnc: 'x', csdStatus: 'ACTIVE' }) },
    venue: { findUnique: async () => ({ zipCode: '06700' }) },
    payrollLine: {
      findMany: async () => [line({ cfdiStatus: mockEstado, employeeId: 'emp-1' })],
      update: (...a: unknown[]) => mockGuardar(...a),
      updateMany: (...a: unknown[]) => mockGuardarError(...a),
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

const RECIBO = { uuid: 'u1', providerInvoiceId: 'inv1', status: 'valid' }
const OCUPADA = new ProviderHttpError(409, 'idempotency_key_in_use', 'La clave de idempotencia (idempotency_key) ya está siendo usada.')
const timbrar = () => stampPayrollReceipts('v1', 'run-1', { staffId: 's1' })
const elError = async () => (await timbrar()).errors[0].error
beforeEach(() => {
  jest.clearAllMocks()
  mockEstado = 'PENDING'
  mockTimbrar.mockReset().mockResolvedValue(RECIBO)
  mockBuscar.mockReset().mockResolvedValue(null)
  mockGuardar.mockReset().mockResolvedValue({})
})

/** hz:39ee10e9:D8 · Lo que lee la persona cuando un recibo no se timbra. */
describe('stampPayrollReceipts: el error de cada recibo', () => {
  it('el rechazo de quien timbra llega tal cual: dice qué dato corregir', async () => {
    const motivo = `${'El recibo trae varios datos por corregir. '.repeat(6)}El código postal del empleado P1001 no coincide con su RFC.`
    mockTimbrar.mockRejectedValue(new ProviderHttpError(400, 'invoice_stamping_validation_error', motivo))
    expect(await elError()).toBe(motivo)
    expect(mockGuardarError).toHaveBeenCalledWith(expect.objectContaining({ data: { cfdiStatus: 'ERROR', cfdiError: motivo } }))
  })

  // Así truenan de verdad: `fetch` avisa con TypeError, un 502 en HTML no es JSON, y Prisma lanza su propia clase.
  it.each([
    ['se cortó la conexión', new TypeError('fetch failed')],
    ['un puerto que no contesta', new Error('connect ECONNREFUSED 10.0.0.5:5432')],
    ['la página de error de un proxy', new SyntaxError(`Unexpected token '<', "<html>" is not valid JSON`)],
    ['Facturapi caído', new ProviderHttpError(503, null, 'Service Unavailable')],
    ['un rechazo sin motivo', new ProviderHttpError(400, null, 'Facturapi HTTP 400')],
    ['nuestra llave no sirve', new ProviderHttpError(401, null, 'Invalid API key')],
    ['la base falló', new Prisma.PrismaClientKnownRequestError('Transaction API error', { code: 'P2028', clientVersion: '6' })],
  ])('🔴 %s: no enseña el mensaje técnico; queda en el log', async (_n, tecnico) => {
    mockTimbrar.mockRejectedValue(tecnico)
    const leido = await elError()
    expect(leido).not.toContain(tecnico.message)
    expect(leido).toContain('No pudimos confirmar si este recibo quedó timbrado')
    expect(leido.length).toBeLessThanOrEqual(200)
    expect(mockGuardarError).toHaveBeenCalledWith(expect.objectContaining({ data: { cfdiStatus: 'ERROR', cfdiError: leido } }))
    expect(mockLog).toHaveBeenCalledWith(expect.stringContaining(tecnico.message))
  })
})

/** hz:9bf53679:D1 · Repetir el timbrado no hace un segundo recibo ante el SAT. */
describe('stampPayrollReceipts: un recibo se timbra una vez', () => {
  const guardado = { cfdiStatus: 'STAMPED', cfdiUuid: 'u1', cfdiProviderId: 'inv1', cfdiError: null }

  it('🔴 se timbró, falló el guardado y se repite: lo encuentra y no manda otro', async () => {
    mockGuardar.mockRejectedValueOnce(new Error('Invalid `prisma.payrollLine.update()` invocation'))
    expect(await elError()).toContain('No pudimos confirmar si este recibo quedó timbrado')

    mockEstado = 'ERROR'
    mockBuscar.mockResolvedValue(RECIBO)
    expect(await timbrar()).toMatchObject({ stamped: 1, errors: [] })
    expect(mockTimbrar).toHaveBeenCalledTimes(1)
    expect(mockBuscar).toHaveBeenCalledWith(mockTimbrar.mock.calls[0][0].idempotencyKey)
    expect(mockGuardar).toHaveBeenLastCalledWith(expect.objectContaining({ data: guardado }))
  })

  it('🔴 Facturapi dice que la llave ya se usó: adopta ese recibo', async () => {
    mockTimbrar.mockRejectedValue(OCUPADA)
    mockBuscar.mockResolvedValue(RECIBO)
    expect(await timbrar()).toMatchObject({ stamped: 1, errors: [] })
    expect(mockGuardar).toHaveBeenLastCalledWith(expect.objectContaining({ data: guardado }))
  })

  it('un rechazo anterior no dejó recibo: ya corregido el dato, se timbra', async () => {
    mockEstado = 'ERROR'
    expect(await timbrar()).toMatchObject({ stamped: 1, errors: [] })
    expect(mockTimbrar).toHaveBeenCalledTimes(1)
  })

  it('🔴 si no se le puede preguntar a Facturapi, no se timbra a ciegas', async () => {
    mockEstado = 'ERROR'
    mockBuscar.mockRejectedValue(new TypeError('fetch failed'))
    expect(await elError()).toContain('No pudimos confirmar')
    expect(mockTimbrar).not.toHaveBeenCalled()
  })

  it.each([
    ['la llave está ocupada y todavía no hay recibo', null, 'se está timbrando'],
    ['el recibo sigue en proceso', { ...RECIBO, status: 'pending', uuid: null }, 'se está timbrando'],
    ['el recibo está cancelado', { ...RECIBO, status: 'canceled' }, 'está cancelado ante el SAT'],
  ])('%s: lo dice y no lo da por timbrado', async (_n, previo, texto) => {
    mockTimbrar.mockRejectedValue(OCUPADA)
    mockBuscar.mockResolvedValue(previo)
    expect(await elError()).toContain(texto)
    expect(mockGuardar).not.toHaveBeenCalled()
  })

  it('🔴 dos personas a la vez: el error de una no pisa el recibo que la otra ya guardó', async () => {
    mockTimbrar.mockRejectedValue(OCUPADA)
    await timbrar()
    expect(mockGuardarError.mock.calls[0][0].where).toMatchObject({ cfdiStatus: { not: 'STAMPED' } })
  })
})
