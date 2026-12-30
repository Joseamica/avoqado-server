/**
 * hz:7dc9092c:D18 (D18b) · coeficiente de utilidad de una sociedad (LISR 14; Reglamento art. 10: «hasta el diezmilésimo»). El
 * contador lo captura «desde» un mes del ejercicio; el ISR usa, para cada mes, la última fila del mismo ejercicio hasta ese mes.
 */
import { BadRequestError, ConflictError } from '../../../src/errors/AppError'

jest.mock('../../../src/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    isrProfitCoefficient: { findMany: jest.fn(), upsert: jest.fn() },
    venue: { findFirst: jest.fn() },
    activityLog: { create: jest.fn() },
    $transaction: jest.fn(),
    $executeRaw: jest.fn(),
  },
}))
jest.mock('../../../src/services/fiscal/chartOfAccounts.service', () => ({ resolveScopeOrNull: jest.fn() }))

import prisma from '../../../src/utils/prismaClient'
import { resolveScopeOrNull } from '../../../src/services/fiscal/chartOfAccounts.service'
import {
  coeficientesDelEjercicio,
  getProfitCoefficient,
  huellaDelCoeficiente,
  setProfitCoefficient,
  validarCoeficiente,
} from '../../../src/services/fiscal/profitCoefficient.service'

const p = prisma as unknown as {
  isrProfitCoefficient: { findMany: jest.Mock; upsert: jest.Mock }
  venue: { findFirst: jest.Mock }
  activityLog: { create: jest.Mock }
  $transaction: jest.Mock
  $executeRaw: jest.Mock
}
const mScope = resolveScopeOrNull as jest.Mock
const SOCIEDAD = { organizationId: 'org1', rfc: 'EKU9003173C9' }
const fila = (period: string, coef: string, ptuPaidCents = 0) => ({ id: `id-${period}`, period, profitCoefficient: coef, ptuPaidCents })

beforeEach(() => {
  jest.clearAllMocks()
  mScope.mockResolvedValue(SOCIEDAD)
  p.isrProfitCoefficient.findMany.mockResolvedValue([])
  p.venue.findFirst.mockResolvedValue(null)
  p.activityLog.create.mockResolvedValue({})
  p.$transaction.mockImplementation(async (fn: (tx: unknown) => unknown) => fn(p)) // la transacción usa el mismo doble
  p.isrProfitCoefficient.upsert.mockImplementation(async ({ create }: { create: Record<string, unknown> }) => ({ id: 'nuevo', ...create }))
})

describe('coeficientesDelEjercicio', () => {
  it('lee sólo el ejercicio, de enero al mes, en orden, y devuelve el coeficiente como número', async () => {
    p.isrProfitCoefficient.findMany.mockResolvedValue([fila('2026-01', '0.3000'), fila('2026-03', '0.1234', 4_000_00)])
    expect(await coeficientesDelEjercicio('org1', 'EKU9003173C9', '2026-07')).toEqual([
      { period: '2026-01', coefficient: 0.3, ptuPaidCents: 0 },
      { period: '2026-03', coefficient: 0.1234, ptuPaidCents: 4_000_00 },
    ])
    expect(p.isrProfitCoefficient.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { organizationId: 'org1', rfc: 'EKU9003173C9', period: { gte: '2026-01', lte: '2026-07' } },
        orderBy: { period: 'asc' },
      }),
    )
  })
})

describe('getProfitCoefficient', () => {
  it('el que aplica en el mes es la última fila hasta ese mes, con desde cuándo', async () => {
    p.isrProfitCoefficient.findMany.mockResolvedValue([fila('2026-01', '0.3000'), fila('2026-03', '0.1234', 4_000_00)])
    expect(await getProfitCoefficient('v1', '2026-05')).toEqual({
      needsFiscalSetup: false,
      personaMoral: true,
      rfc: 'EKU9003173C9',
      period: '2026-05',
      coeficiente: 0.1234,
      desde: '2026-03',
      ptuPagadaCents: 4_000_00,
      capturadoEnEsteMes: false,
      rfcEnVariasOrganizaciones: false,
      organizationId: 'org1',
    })
  })

  it('sin filas: null (nunca un coeficiente inventado)', async () => {
    expect(await getProfitCoefficient('v1', '2026-05')).toMatchObject({ coeficiente: null, desde: null, ptuPagadaCents: 0 })
  })

  it('persona física: personaMoral false y no lee filas', async () => {
    mScope.mockResolvedValue({ organizationId: 'org1', rfc: 'CACX7605101P8' })
    expect(await getProfitCoefficient('v1', '2026-05')).toMatchObject({ personaMoral: false, coeficiente: null })
    expect(p.isrProfitCoefficient.findMany).not.toHaveBeenCalled()
  })
})

describe('setProfitCoefficient', () => {
  it('🔴 guarda «desde este mes» y deja en la bitácora, en la MISMA transacción, el antes y el después', async () => {
    p.isrProfitCoefficient.findMany.mockResolvedValue([fila('2026-01', '0.3000')])
    const r = await setProfitCoefficient('v1', '2026-03', { coeficiente: 0.1234, ptuPagadaCents: 0 }, 'staff-1', 'DASHBOARD')
    expect(p.isrProfitCoefficient.upsert).toHaveBeenCalledWith({
      where: { organizationId_rfc_period: { organizationId: 'org1', rfc: 'EKU9003173C9', period: '2026-03' } },
      create: { organizationId: 'org1', rfc: 'EKU9003173C9', period: '2026-03', profitCoefficient: '0.1234', ptuPaidCents: 0 },
      update: { profitCoefficient: '0.1234', ptuPaidCents: 0 },
    })
    expect(p.activityLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        staffId: 'staff-1',
        actorType: 'HUMAN', // la referencia duradera a la persona (Codex código r2 #5)
        actorStaffId: 'staff-1',
        venueId: 'v1',
        organizationId: 'org1',
        action: 'ISR_PROFIT_COEFFICIENT_SET',
        entity: 'IsrProfitCoefficient',
        entityId: 'nuevo',
        data: {
          rfc: 'EKU9003173C9',
          periodo: '2026-03',
          origen: 'DASHBOARD',
          antes: { coeficiente: 0.3, desde: '2026-01', ptuPagadaCents: 0 },
          despues: { coeficiente: 0.1234, desde: '2026-03', ptuPagadaCents: 0 },
        },
      }),
    })
    // Dentro de la transacción: el upsert y la bitácora salen de la misma llamada a $transaction.
    expect(p.$transaction).toHaveBeenCalledTimes(1)
    expect(r).toMatchObject({ coeficiente: 0.1234, desde: '2026-03', capturadoEnEsteMes: true })
  })

  it('sin PTU en la captura conserva la PTU pagada que ya aplicaba', async () => {
    p.isrProfitCoefficient.findMany.mockResolvedValue([fila('2026-05', '0.1234', 40_000_00)])
    await setProfitCoefficient('v1', '2026-07', { coeficiente: 0.1 }, 'staff-1', 'MCP')
    expect(p.isrProfitCoefficient.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ update: { profitCoefficient: '0.1000', ptuPaidCents: 40_000_00 } }),
    )
  })

  it('🔴 sin coeficiente en la captura conserva el vigente: cambiar sólo la PTU no regresa el que otra persona acaba de guardar (hz:f2a864fc:D7)', async () => {
    p.isrProfitCoefficient.findMany.mockResolvedValue([fila('2026-05', '0.1000'), fila('2026-07', '0.2000', 100_00)])
    const r = await setProfitCoefficient('v1', '2026-07', { ptuPagadaCents: 150_00 }, 'staff-1', 'DASHBOARD')
    expect(p.isrProfitCoefficient.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ update: { profitCoefficient: '0.2000', ptuPaidCents: 150_00 } }),
    )
    expect(r).toMatchObject({ coeficiente: 0.2, desde: '2026-07', ptuPagadaCents: 150_00, capturadoEnEsteMes: true })
    expect(p.activityLog.create.mock.calls[0][0].data.data).toMatchObject({ antes: { coeficiente: 0.2 }, despues: { coeficiente: 0.2 } })
  })

  it('🔴 sin coeficiente en la captura ni uno vigente: lo pide y no escribe', async () => {
    await expect(setProfitCoefficient('v1', '2026-07', { ptuPagadaCents: 150_00 }, 'staff-1', 'DASHBOARD')).rejects.toThrow(
      /Falta el coeficiente/,
    )
    expect(p.isrProfitCoefficient.upsert).not.toHaveBeenCalled()
  })

  it('🔴 rechaza persona física, más de 4 decimales, negativos, 10,000 o más, PTU negativa y periodo inválido; no escribe', async () => {
    const intentos: Array<[string, { coeficiente: number; ptuPagadaCents?: number }]> = [
      ['2026-03', { coeficiente: 0.12345 }],
      ['2026-03', { coeficiente: -0.1 }],
      ['2026-03', { coeficiente: 10_000 }],
      ['2026-03', { coeficiente: Number.NaN }],
      ['2026-03', { coeficiente: 0.1, ptuPagadaCents: -1 }],
      ['2026-13', { coeficiente: 0.1 }],
    ]
    for (const [periodo, input] of intentos)
      await expect(setProfitCoefficient('v1', periodo, input, 'staff-1', 'MCP')).rejects.toBeInstanceOf(BadRequestError)
    mScope.mockResolvedValue({ organizationId: 'org1', rfc: 'CACX7605101P8' })
    await expect(setProfitCoefficient('v1', '2026-03', { coeficiente: 0.1 }, 'staff-1', 'MCP')).rejects.toThrow('sociedad')
    expect(p.isrProfitCoefficient.upsert).not.toHaveBeenCalled()
  })

  it('🔴 si la bitácora no se escribe, el guardado falla (no hay «guardado» sin quién lo cambió; Codex código r1 #5)', async () => {
    p.activityLog.create.mockRejectedValue(new Error('se cayó la base'))
    await expect(setProfitCoefficient('v1', '2026-03', { coeficiente: 0.2 }, 'staff-1', 'DASHBOARD')).rejects.toThrow('se cayó la base')
  })

  it('🔴 más de 4 decimales de verdad no pasan ni se redondean en silencio; la PTU no pasa del tope de la columna (Codex código r1 #6)', () => {
    for (const c of [0.10000000001, 0.12345, 1e-7]) expect(() => validarCoeficiente(c)).toThrow(BadRequestError)
    for (const c of [0, 0.1, 0.0001, 0.018, 9999.9999]) expect(() => validarCoeficiente(c)).not.toThrow()
    expect(() => validarCoeficiente(0.1, 2_147_483_648)).toThrow(BadRequestError)
    expect(() => validarCoeficiente(0.1, 2_147_483_647)).not.toThrow()
    expect(() => validarCoeficiente(0.1, 1.5)).toThrow(BadRequestError)
  })

  it('🔴 RFC en locales de otra organización: la lectura lo dice y la captura se niega con el código del ISR (Codex código r1 #2)', async () => {
    p.venue.findFirst.mockResolvedValue({ id: 'otro-local' })
    expect(await getProfitCoefficient('v1', '2026-03')).toMatchObject({ rfcEnVariasOrganizaciones: true })
    const e = await setProfitCoefficient('v1', '2026-03', { coeficiente: 0.2 }, 'staff-1', 'MCP').catch((x: unknown) => x)
    expect(e).toBeInstanceOf(ConflictError)
    expect(e).toMatchObject({ code: 'RFC_EN_VARIAS_ORGANIZACIONES' })
    expect(p.isrProfitCoefficient.upsert).not.toHaveBeenCalled()
    expect(p.venue.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ organizationId: { not: 'org1' } }) }),
    )
  })

  it('🔴 el RFC aparece en otra organización mientras se guarda: se revisa otra vez dentro de la transacción (Codex código r2 #6)', async () => {
    p.venue.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: 'recien-llegado' })
    const e = await setProfitCoefficient('v1', '2026-03', { coeficiente: 0.2 }, 'staff-1', 'DASHBOARD').catch((x: unknown) => x)
    expect(e).toMatchObject({ code: 'RFC_EN_VARIAS_ORGANIZACIONES' })
    expect(p.isrProfitCoefficient.upsert).not.toHaveBeenCalled()
  })

  it('🔴 la huella lleva la organización: el mismo RFC en otra organización da otra huella (Codex código r2 #4)', async () => {
    const enA = await getProfitCoefficient('v1', '2026-03')
    mScope.mockResolvedValue({ organizationId: 'org2', rfc: 'EKU9003173C9' })
    const enB = await getProfitCoefficient('v1', '2026-03')
    expect(huellaDelCoeficiente(enA)).not.toBe(huellaDelCoeficiente(enB))
  })

  it('sin persona (actor null): la bitácora queda sin clasificar, como las demás', async () => {
    await setProfitCoefficient('v1', '2026-01', { coeficiente: 0.1 }, null, 'MCP')
    const { data } = p.activityLog.create.mock.calls[0][0]
    expect(data.staffId).toBeNull()
    expect(data).not.toHaveProperty('actorType')
    expect(data).not.toHaveProperty('actorStaffId')
  })

  it('acepta un coeficiente mayor que 1 (hasta 9999.9999, Codex plan r2 #2) y el 0', async () => {
    await setProfitCoefficient('v1', '2026-01', { coeficiente: 10.5 }, null, 'MCP')
    await setProfitCoefficient('v1', '2026-01', { coeficiente: 0 }, null, 'MCP')
    expect(p.isrProfitCoefficient.upsert.mock.calls.map(([a]) => a.update.profitCoefficient)).toEqual(['10.5000', '0.0000'])
    await expect(setProfitCoefficient('v1', '2026-01', { coeficiente: 10_000 }, null, 'MCP')).rejects.toBeInstanceOf(BadRequestError)
  })

  it('🔴 con la huella de la vista previa: compara el estado VIGENTE dentro de la transacción, con candado; si cambió, no guarda', async () => {
    p.isrProfitCoefficient.findMany.mockResolvedValue([fila('2026-01', '0.1000')])
    const vista = await getProfitCoefficient('v1', '2026-07')
    const huella = huellaDelCoeficiente(vista)
    // Entre la vista previa y el confirm, otra persona captura 0.2000 desde junio: julio ya no hereda 0.1000.
    p.isrProfitCoefficient.findMany.mockResolvedValue([fila('2026-01', '0.1000'), fila('2026-06', '0.2000')])
    const e = await setProfitCoefficient('v1', '2026-07', { coeficiente: 0.15 }, 'staff-1', 'MCP', huella).catch((x: unknown) => x)
    expect(e).toBeInstanceOf(ConflictError)
    expect(e).toMatchObject({ code: 'EL_COEFICIENTE_CAMBIO' })
    expect(p.isrProfitCoefficient.upsert).not.toHaveBeenCalled()
    expect(p.$executeRaw).toHaveBeenCalled() // el candado por contribuyente
    // Con la misma huella del estado vigente, sí guarda.
    p.isrProfitCoefficient.findMany.mockResolvedValue([fila('2026-01', '0.1000')])
    await setProfitCoefficient('v1', '2026-07', { coeficiente: 0.15 }, 'staff-1', 'MCP', huella)
    expect(p.isrProfitCoefficient.upsert).toHaveBeenCalledTimes(1)
  })
})
