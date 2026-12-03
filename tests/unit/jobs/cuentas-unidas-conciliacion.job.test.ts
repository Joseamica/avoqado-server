/**
 * hz:e9a77248:D5 (Codex r1 #1): una unión que el SERVIDOR viejo aplica durante el despliegue queda sin marca (el relleno de la
 * migración ya corrió). Una sola pasada ~15 min después de arrancar marca las uniones de las últimas 24 h con la bitácora; nunca
 * detiene el apagado (unref) y nunca tumba el proceso. El SQL se prueba contra Postgres en
 * `tests/integration/dashboard/cuentaUnida.backfill.integration.test.ts`.
 */
import { prismaMock } from '../../__helpers__/setup'
import logger from '@/config/logger'
import {
  conciliarCuentasUnidasRecientes,
  ESPERA_TRAS_ARRANCAR_MS,
  programarConciliacionDeCuentasUnidas,
} from '../../../src/jobs/cuentas-unidas-conciliacion.job'

const flush = () => new Promise(res => setImmediate(res))

describe('conciliación de cuentas unidas tras arrancar', () => {
  afterEach(() => jest.restoreAllMocks())

  it('se programa UNA vez a los 15 min, sin detener el apagado (unref)', () => {
    const unref = jest.fn()
    const programado = jest.spyOn(global, 'setTimeout').mockImplementation((() => ({ unref })) as any)
    programarConciliacionDeCuentasUnidas()
    expect(ESPERA_TRAS_ARRANCAR_MS).toBe(15 * 60_000)
    expect(programado).toHaveBeenCalledTimes(1)
    expect(programado.mock.calls[0][1]).toBe(ESPERA_TRAS_ARRANCAR_MS)
    expect(unref).toHaveBeenCalledTimes(1)
  })

  it('al dispararse marca con la bitácora de las últimas 24 h', async () => {
    let disparar: () => void = () => undefined
    jest.spyOn(global, 'setTimeout').mockImplementation(((fn: () => void) => {
      disparar = fn
      return { unref: jest.fn() }
    }) as any)
    prismaMock.$executeRaw.mockResolvedValue(2 as never)
    const antes = Date.now()
    programarConciliacionDeCuentasUnidas()
    disparar()
    await flush()

    expect(prismaMock.$executeRaw).toHaveBeenCalledTimes(1)
    const [plantilla, ...valores] = prismaMock.$executeRaw.mock.calls[0] as unknown as [TemplateStringsArray, ...any[]]
    expect(plantilla.join('?')).toContain(`'ORDERS_MERGED'`)
    const desde = valores.flatMap(v => (v?.values ?? [v]) as unknown[]).find(v => v instanceof Date) as Date
    expect(antes - desde.getTime()).toBeGreaterThanOrEqual(24 * 60 * 60_000 - 1000)
    expect(antes - desde.getTime()).toBeLessThanOrEqual(24 * 60 * 60_000 + 1000)
  })

  it('un error de la base se registra y no se propaga (nunca tumba el proceso)', async () => {
    jest.mocked(logger.error).mockClear()
    prismaMock.$executeRaw.mockRejectedValue(Object.assign(new Error('relación rota'), { code: 'P2010' }) as never)
    await expect(conciliarCuentasUnidasRecientes()).resolves.toBeUndefined()
    expect(logger.error).toHaveBeenCalled()
  })
})
