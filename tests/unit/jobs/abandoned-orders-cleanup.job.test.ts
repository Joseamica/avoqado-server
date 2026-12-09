/**
 * S3 (hz:ca384958:D3): la vuelta propia de la limpieza para la venta con combo que nadie cobra (cada 5 min, aparte de la de cuentas
 * vacías). Aquí el recorrido: páginas con cursor guardado entre vueltas, el presupuesto de 60 s, una candidata que falla no frena a
 * las de después. La regla (quién es candidata) y la anulación real, contra Postgres: tests/integration/jobs/liberar-combos-no-cobrados.
 */
jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { getBroadcastingService: jest.fn(() => null) },
}))
jest.mock('@/communication/sockets/managers/socketManager', () => ({
  __esModule: true,
  default: { getServer: jest.fn() },
  socketManager: { getServer: jest.fn() },
}))
jest.mock('@/communication/sockets/terminal-registry', () => ({
  normalizeTerminalId: (id: string) => id,
  terminalRegistry: { getTerminal: jest.fn(), getAllTerminalIds: jest.fn(() => []) },
}))
const programados: Array<{ nombre: string; patron: string; tick: () => unknown; start: jest.Mock; stop: jest.Mock }> = []
jest.mock('@/observability/jobContext', () => ({
  scheduleJob: (nombre: string, patron: string, tick: () => unknown) => {
    const job = { nombre, patron, tick, start: jest.fn(), stop: jest.fn(), nextDate: jest.fn(() => null) }
    programados.push(job)
    return job
  },
}))

import { Prisma } from '@prisma/client'
import { prismaMock } from '@tests/__helpers__/setup'
import logger from '@/config/logger'
import { AbandonedOrdersCleanupJob, type CandidataCombo } from '@/jobs/abandoned-orders-cleanup.job'

const candidata = (n: number): CandidataCombo => ({
  id: `o-${String(n).padStart(3, '0')}`,
  venueId: 'v1',
  orderNumber: `N-${n}`,
  version: 1,
  createdAt: new Date(Date.UTC(2026, 11, 8, 10, 0, n)),
  rewardId: `rw-${n}`,
  causa: 'NOT_CHARGED',
})

/** Las candidatas «en la base»: cada consulta devuelve la página que sigue al cursor que trae. */
function enLaBase(todas: CandidataCombo[], consultas: string[] = []) {
  prismaMock.$queryRaw.mockImplementation((async (strings: TemplateStringsArray | Prisma.Sql, ...values: unknown[]) => {
    // La vuelta manda la consulta ya armada (`Prisma.Sql`); una plantilla también sirve.
    const sql = Array.isArray(strings) ? Prisma.sql(strings as TemplateStringsArray, ...values) : (strings as Prisma.Sql)
    consultas.push(sql.text)
    const desde = sql.values.find(v => typeof v === 'string' && v.startsWith('o-')) as string | undefined
    const lote = sql.values[sql.values.length - 1] as number
    return todas.filter(c => !desde || c.id > desde).slice(0, lote)
  }) as any)
  return consultas
}

beforeEach(() => {
  jest.clearAllMocks()
  prismaMock.$transaction.mockImplementation((async (cb: any) => cb(prismaMock)) as any)
})

describe('limpieza · la vuelta propia del combo no cobrado', () => {
  it('se programa aparte, cada 5 min, y start/stop prenden y apagan las dos vueltas', () => {
    programados.length = 0
    const job = new AbandonedOrdersCleanupJob()
    expect(programados.map(p => [p.nombre, p.patron])).toEqual([
      ['abandoned-orders-cleanup', '*/15 * * * *'],
      ['stamp-combo-release', '*/5 * * * *'],
    ])
    job.start()
    job.stop()
    for (const p of programados) {
      expect(p.start).toHaveBeenCalledTimes(1)
      expect(p.stop).toHaveBeenCalledTimes(1)
    }
  })

  it('corre su vuelta aunque no haya cuentas vacías (no depende de runOnce)', async () => {
    enLaBase([candidata(1)])
    const liberar = jest.fn().mockResolvedValue('cancelada')
    const job = new AbandonedOrdersCleanupJob({ liberarCombo: liberar })
    const r = await job.liberarCombosNoCobrados()
    expect(r).toMatchObject({ canceladas: 1 })
    expect(liberar).toHaveBeenCalledWith(candidata(1), expect.any(Date))
  })

  it('con más candidatas que una página: sigue con el cursor hasta vaciarlas y la siguiente vuelta empieza de nuevo', async () => {
    const consultas = enLaBase([1, 2, 3, 4, 5].map(candidata))
    const liberar = jest.fn().mockResolvedValue('seQueda')
    const job = new AbandonedOrdersCleanupJob({ lote: 2, liberarCombo: liberar })
    await job.liberarCombosNoCobrados()
    expect(liberar.mock.calls.map(c => c[0].id)).toEqual(['o-001', 'o-002', 'o-003', 'o-004', 'o-005'])
    // 2 + 2 + 1: la última página, incompleta, es el final y el cursor vuelve al principio.
    expect(consultas).toHaveLength(3)
    liberar.mockClear()
    await job.liberarCombosNoCobrados()
    expect(liberar.mock.calls[0][0].id).toBe('o-001')
  })

  it('dos vueltas en las que las primeras gastan el presupuesto: la segunda sigue desde el cursor y llega a la de después', async () => {
    enLaBase([1, 2, 3, 4].map(candidata))
    let reloj = 0
    // Cada candidata gasta 25 s: con 60 s de presupuesto caben 3 por vuelta.
    const liberar = jest.fn(async () => {
      reloj += 25_000
      return 'seQueda' as const
    })
    const job = new AbandonedOrdersCleanupJob({ lote: 10, liberarCombo: liberar, ahora: () => reloj })
    await job.liberarCombosNoCobrados()
    expect(liberar.mock.calls.map(c => (c as any)[0].id)).toEqual(['o-001', 'o-002', 'o-003'])
    liberar.mockClear()
    await job.liberarCombosNoCobrados()
    expect((liberar.mock.calls[0] as any)[0].id).toBe('o-004')
  })

  it('Codex r2 #1: si la consulta de candidatas gasta el minuto, la vuelta igual procesa la primera y el cursor avanza', async () => {
    const consultas = enLaBase([1, 2, 3].map(candidata))
    let reloj = 0
    const base = prismaMock.$queryRaw.getMockImplementation()!
    prismaMock.$queryRaw.mockImplementation((async (...a: unknown[]) => {
      reloj += 61_000
      return (base as any)(...a)
    }) as any)
    const liberar = jest.fn().mockResolvedValue('seQueda')
    const job = new AbandonedOrdersCleanupJob({ lote: 10, liberarCombo: liberar, ahora: () => reloj })
    await job.liberarCombosNoCobrados()
    expect(liberar.mock.calls.map(c => c[0].id)).toEqual(['o-001'])
    liberar.mockClear()
    await job.liberarCombosNoCobrados()
    expect(liberar.mock.calls.map(c => c[0].id)).toEqual(['o-002'])
    expect(consultas).toHaveLength(2)
  })

  it('Codex r3 #1 y r4 #1: la consulta de candidatas va en su propia transacción con statement_timeout de 30 s', async () => {
    enLaBase([candidata(1)])
    const job = new AbandonedOrdersCleanupJob({ liberarCombo: jest.fn().mockResolvedValue('seQueda') })
    await job.liberarCombosNoCobrados()
    expect(prismaMock.$transaction).toHaveBeenCalled()
    const orden = [
      ...prismaMock.$executeRawUnsafe.mock.invocationCallOrder.map((n: number) => ['timeout', n] as const),
      ...prismaMock.$queryRaw.mock.invocationCallOrder.map((n: number) => ['consulta', n] as const),
    ].sort((a, b) => a[1] - b[1])
    expect(prismaMock.$executeRawUnsafe).toHaveBeenCalledWith(`SET LOCAL statement_timeout = '30s'`)
    expect(orden[0][0]).toBe('timeout')
  })

  it('Codex r4 #1: una candidata que nunca termina no cuelga la vuelta ni frena a las de después', async () => {
    enLaBase([1, 2, 3].map(candidata))
    let despertar: (v: 'cancelada') => void = () => {}
    const liberar = jest.fn((c: CandidataCombo) =>
      c.id === 'o-001' ? new Promise<'cancelada'>(resolve => (despertar = resolve)) : Promise.resolve('cancelada' as const),
    )
    const job = new AbandonedOrdersCleanupJob({ liberarCombo: liberar, plazoDeLaVueltaMs: 20 })
    // La primera vuelta se queda en la o-001 (su espera nunca termina): al vencer el plazo regresa en vez de colgarse.
    const r1 = await job.liberarCombosNoCobrados()
    expect(r1).toMatchObject({ revisadas: 1, canceladas: 0 })
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('Stamp combo release round hit its deadline'), expect.anything())
    // La siguiente vuelta NO se salta (la bandera se soltó) y sigue con las de después de la atorada: el cursor avanzó antes de esperar.
    liberar.mockClear()
    const r2 = await job.liberarCombosNoCobrados()
    expect(liberar.mock.calls.map(c => c[0].id)).toEqual(['o-002', 'o-003'])
    expect(r2).toMatchObject({ revisadas: 2, canceladas: 2 })
    // Si la espera de la vuelta vieja termina tarde, esa vuelta ya no manda: no sigue con otras candidatas ni mueve el cursor.
    liberar.mockClear()
    despertar('cancelada')
    await new Promise(resolve => setImmediate(resolve))
    expect(liberar).not.toHaveBeenCalled()
  })

  it('Codex r3 #1: con el minuto gastado no empieza otra página (ya procesó al menos una candidata)', async () => {
    const consultas = enLaBase([1, 2, 3].map(candidata))
    let reloj = 0
    const base = prismaMock.$queryRaw.getMockImplementation()!
    prismaMock.$queryRaw.mockImplementation((async (...a: unknown[]) => {
      reloj += 61_000
      return (base as any)(...a)
    }) as any)
    const liberar = jest.fn().mockResolvedValue('seQueda')
    const job = new AbandonedOrdersCleanupJob({ lote: 1, liberarCombo: liberar, ahora: () => reloj })
    await job.liberarCombosNoCobrados()
    expect(liberar.mock.calls.map(c => c[0].id)).toEqual(['o-001'])
    expect(consultas).toHaveLength(1)
    // La siguiente vuelta sigue desde el cursor.
    liberar.mockClear()
    await job.liberarCombosNoCobrados()
    expect(liberar.mock.calls.map(c => c[0].id)).toEqual(['o-002'])
  })

  it('una candidata que falla (su transacción se agotó): logger.warn, el cursor avanza y la de atrás se cancela', async () => {
    enLaBase([1, 2].map(candidata))
    const liberar = jest
      .fn()
      .mockRejectedValueOnce(new Error('canceling statement due to statement timeout'))
      .mockResolvedValueOnce('cancelada')
    const job = new AbandonedOrdersCleanupJob({ liberarCombo: liberar })
    const r = await job.liberarCombosNoCobrados()
    expect(r).toMatchObject({ canceladas: 1, fallaron: 1 })
    expect(logger.warn).toHaveBeenCalled()
    expect(liberar.mock.calls.map(c => c[0].id)).toEqual(['o-001', 'o-002'])
  })

  it('la lectura de candidatas va de la más vieja a la más nueva, con desempate por id', async () => {
    const consultas = enLaBase([])
    const job = new AbandonedOrdersCleanupJob({ liberarCombo: jest.fn() })
    await job.liberarCombosNoCobrados()
    expect(consultas[0]).toMatch(/ORDER BY o\."createdAt" ASC, o\.id ASC/)
  })
})
