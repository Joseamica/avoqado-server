/**
 * hz:de3ca3e4:D1 (plan v12 §6 + v12.1 B8): «Métodos de pago» = foto al firmar.
 *   - gaveta: sólo pagos con movimiento NORMAL (no «llegó después») en esta sesión, sin la máquina;
 *   - máquina: los del turno de la gaveta;
 *   - otros métodos: la ventana de la sesión, ya COMPLETED, sin efectivo ni máquina;
 *   - se escribe sólo si falta (la reparación de la pareja no la reescribe).
 */
import { Prisma } from '@prisma/client'
import {
  calcularFotoDelDesglose,
  desgloseDeLaFoto,
  guardarFotoDelDesglose,
  leerFotoDelDesglose,
  type FotoDelDesglose,
} from '@/services/shared/desgloseAlFirmar'

const comoSql = (call: any[]) => Prisma.sql(call[0] as TemplateStringsArray, ...call.slice(1))
const d = (v: string) => new Prisma.Decimal(v)
const CIERRE = new Date('2026-12-08T22:00:00Z')

function db(sesion: Record<string, unknown> | null) {
  const queryRaw = jest.fn(async (...call: any[]) => {
    const sql = comoSql(call).sql
    if (sql.includes('FROM "CashDrawerEvent" e')) return [{ method: 'CASH', monto: d('300'), tips: d('20') }]
    if (sql.includes('"cashMachineRef" IS NOT NULL')) return [{ method: 'CASH', monto: d('150'), tips: d('0') }]
    return [{ method: 'CARD', monto: d('500.50'), tips: d('50') }]
  })
  return {
    $queryRaw: queryRaw,
    $executeRaw: jest.fn().mockResolvedValue(1),
    cashDrawerSession: { findFirst: jest.fn().mockResolvedValue(sesion) },
  } as any
}

const SESION = { id: 's1', cashRegisterId: null, openedAt: new Date('2026-12-08T14:00:00Z'), shiftId: 't1' }

describe('desgloseAlFirmar', () => {
  it('🔴 B8: separa gaveta, máquina y otros; el efectivo «llegó después» y la máquina no entran a la gaveta', async () => {
    const x = db(SESION)
    const foto = await calcularFotoDelDesglose(x, 'v1', 's1', CIERRE)
    expect(foto).toEqual({
      version: 1,
      firmadoEn: CIERRE.toISOString(),
      metodos: [
        { method: 'CASH', destino: 'GAVETA', total: 320, tips: 20 },
        { method: 'CASH', destino: 'MAQUINA', total: 150, tips: 0 },
        { method: 'CARD', destino: 'OTRO', total: 550.5, tips: 50 },
      ],
    })
    const sqls = x.$queryRaw.mock.calls.map((c: any[]) => comoSql(c))
    const gaveta = sqls.find((q: any) => q.sql.includes('FROM "CashDrawerEvent" e'))!
    expect(gaveta.sql).toContain('"posteriorAlCierre" = false')
    expect(gaveta.sql).toContain('"cashMachineRef" IS NULL')
    const maquina = sqls.find((q: any) => q.sql.includes('"cashMachineRef" IS NOT NULL'))!
    expect(maquina.values).toContain('t1')
    const otros = sqls.find((q: any) => !q.sql.includes('CashDrawerEvent') && !q.sql.includes('IS NOT NULL'))!
    // tenderCountsAsCash es nullable: `NOT (…)` daría NULL y dejaría fuera las tarjetas.
    expect(otros.sql).toContain(') IS NOT TRUE')
    expect(otros.sql).not.toMatch(/AND NOT \(/)
    expect(otros.sql).toContain(`p.status = 'COMPLETED'`)
  })

  it('sin turno ligado, la máquina se toma de la ventana y la caja de la sesión', async () => {
    const x = db({ ...SESION, shiftId: null })
    await calcularFotoDelDesglose(x, 'v1', 's1', CIERRE)
    const maquina = x.$queryRaw.mock.calls.map((c: any[]) => comoSql(c)).find((q: any) => q.sql.includes('IS NOT NULL'))!
    expect(maquina.sql).toContain('"cashRegisterId" IS NULL')
    expect(maquina.sql).toContain('"createdAt" >=')
  })

  it('🔴 sólo se escribe si falta: la reparación de la pareja no reescribe la foto de quien firmó', async () => {
    const x = db(SESION)
    await guardarFotoDelDesglose(x, 'v1', 's1', CIERRE)
    const update = comoSql(x.$executeRaw.mock.calls[0])
    expect(update.sql).toContain('"desgloseAlFirmar" IS NULL')
    expect(update.values).toEqual(expect.arrayContaining(['s1', 'v1']))
  })

  it('sesión que no existe en ese negocio: no escribe nada', async () => {
    const x = db(null)
    await guardarFotoDelDesglose(x, 'v1', 'otra', CIERRE)
    expect(x.$executeRaw).not.toHaveBeenCalled()
  })

  it('se lee en la forma de siempre (método, total, propina) sumando destinos; sin foto o con otra forma → null (consulta de hoy)', () => {
    const foto: FotoDelDesglose = {
      version: 1,
      firmadoEn: CIERRE.toISOString(),
      metodos: [
        { method: 'CASH', destino: 'GAVETA', total: 320, tips: 20 },
        { method: 'CASH', destino: 'MAQUINA', total: 150, tips: 0 },
        { method: 'CARD', destino: 'OTRO', total: 550.5, tips: 50 },
      ],
    }
    expect(desgloseDeLaFoto(foto)).toEqual([
      { method: 'CARD', total: 550.5, tips: 50 },
      { method: 'CASH', total: 470, tips: 20 },
    ])
    expect(leerFotoDelDesglose(foto as any)).toBe(foto)
    expect(leerFotoDelDesglose(null)).toBeNull()
    expect(leerFotoDelDesglose({ algo: 1 } as any)).toBeNull()
  })
})
