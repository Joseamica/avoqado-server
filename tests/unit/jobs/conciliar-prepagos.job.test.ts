/**
 * Planes libres C6b: el trabajo de cada hora que concilia los PREPAGO con lo que Stripe ya cobró. El servicio va mockeado (su lógica
 * está en `tests/unit/services/planesLibres/conciliarPrepagos.test.ts`); aquí, el turno, el tope de 4 minutos y que un contrato que
 * falla no frena a los demás (r19 #3).
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const mockPorConciliar = jest.fn()
const mockConciliar = jest.fn()
const mockAnotar = jest.fn()
jest.mock('@/services/planesLibres/conciliarPrepagos.service', () => ({
  contratosPorConciliar: (...a: unknown[]) => mockPorConciliar(...a),
  conciliarPrepago: (...a: unknown[]) => mockConciliar(...a),
  anotarIntento: (...a: unknown[]) => mockAnotar(...a),
}))

import { ConciliarPrepagosJob, TOPE_DE_LA_CORRIDA_MS } from '@/jobs/conciliar-prepagos.job'
import { DATABASE_JOB_SCHEDULES } from '@/jobs/jobSchedules'

const AHORA = new Date('2027-05-20T12:00:00.000Z')
const fila = (id: string) => ({ id, venueId: `v-${id}`, createdAt: AHORA, conciliadoEn: null })
const cron = () => ({ start: jest.fn(), stop: jest.fn() })

beforeEach(() => {
  mockPorConciliar.mockReset()
  mockConciliar.mockReset().mockResolvedValue({ casos: [], completo: true })
  mockAnotar.mockReset().mockResolvedValue(null)
})

describe('ConciliarPrepagosJob', () => {
  it('cada hora (minuto 27, segundo 39), arrancado y parado en server.ts junto a pagadaAparteJob', () => {
    expect(DATABASE_JOB_SCHEDULES.conciliarPrepagos).toBe('39 27 * * * *')
    const server = readFileSync(join(__dirname, '../../../src/server.ts'), 'utf8')
    expect(server).toMatch(/pagadaAparteJob\.stop\(\)\n\s*conciliarPrepagosJob\.stop\(\)/)
    expect(server).toMatch(/pagadaAparteJob\.start\(\)\n(\s*\/\/.*\n)?\s*conciliarPrepagosJob\.start\(\)/)
  })

  it('toma los contratos del servicio (el job no lee contratos), revisa cada uno y anota su intento con el resultado y el inicio de su vuelta (Codex C r2 #3)', async () => {
    const INICIO = new Date(AHORA.getTime() - 3_600_000)
    mockPorConciliar.mockResolvedValue([fila('a'), fila('b')])
    mockConciliar
      .mockResolvedValueOnce({ casos: ['prepago-encime:in_1:1'], completo: true, inicio: INICIO })
      .mockResolvedValueOnce({ casos: [], completo: false, inicio: AHORA })
    const job = new ConciliarPrepagosJob({ cron: cron(), reloj: () => AHORA.getTime() })

    expect(await job.runNow(AHORA)).toEqual({ revisados: 2, completos: 1, fallidos: 0, casos: 1 })
    expect(mockPorConciliar).toHaveBeenCalledWith(AHORA)
    expect(mockConciliar.mock.calls).toEqual([
      ['a', AHORA],
      ['b', AHORA],
    ])
    expect(mockAnotar.mock.calls).toEqual([
      [fila('a'), AHORA, { completo: true, inicio: INICIO }],
      [fila('b'), AHORA, { completo: false, inicio: AHORA }],
    ])
  })

  it('(r19 #3) un contrato que falla no frena a los demás: su intento queda anotado con el error y cuenta su sin-revisar si nació', async () => {
    mockPorConciliar.mockResolvedValue([fila('a'), fila('b')])
    const error = new Error('Stripe caído')
    mockConciliar.mockRejectedValueOnce(error)
    mockAnotar.mockResolvedValueOnce('prepago-encime:sin-revisar:a')
    const job = new ConciliarPrepagosJob({ cron: cron(), reloj: () => AHORA.getTime() })

    expect(await job.runNow(AHORA)).toEqual({ revisados: 2, completos: 1, fallidos: 1, casos: 1 })
    expect(mockAnotar).toHaveBeenNthCalledWith(1, fila('a'), AHORA, { error })
    expect(mockConciliar).toHaveBeenLastCalledWith('b', AHORA)
  })

  it('si ni el intento se puede anotar, sigue con el siguiente contrato', async () => {
    mockPorConciliar.mockResolvedValue([fila('a'), fila('b')])
    mockConciliar.mockRejectedValueOnce(new Error('x'))
    mockAnotar.mockRejectedValueOnce(new Error('base caída'))
    const job = new ConciliarPrepagosJob({ cron: cron(), reloj: () => AHORA.getTime() })
    expect(await job.runNow(AHORA)).toMatchObject({ revisados: 2, fallidos: 1 })
  })

  it('tope de 4 minutos por corrida: lo que falta entra en la siguiente, por su turno', async () => {
    mockPorConciliar.mockResolvedValue([fila('a'), fila('b'), fila('c')])
    let reloj = AHORA.getTime()
    mockConciliar.mockImplementation(async () => {
      reloj += TOPE_DE_LA_CORRIDA_MS / 2 + 1
      return { casos: [], completo: true }
    })
    const job = new ConciliarPrepagosJob({ cron: cron(), reloj: () => reloj })
    expect(await job.runNow(AHORA)).toMatchObject({ revisados: 2 })
    expect(mockConciliar).toHaveBeenCalledTimes(2)
    expect(TOPE_DE_LA_CORRIDA_MS).toBe(4 * 60_000)
  })

  it('sin prepagos no revisa nada (ni lee Stripe)', async () => {
    mockPorConciliar.mockResolvedValue([])
    const job = new ConciliarPrepagosJob({ cron: cron(), reloj: () => AHORA.getTime() })
    expect(await job.runNow(AHORA)).toEqual({ revisados: 0, completos: 0, fallidos: 0, casos: 0 })
    expect(mockConciliar).not.toHaveBeenCalled()
  })

  it('una corrida a la vez: la que llega mientras otra sigue no hace nada', async () => {
    let soltar!: () => void
    mockPorConciliar.mockReturnValue(new Promise(r => (soltar = () => r([fila('a')]))))
    const job = new ConciliarPrepagosJob({ cron: cron(), reloj: () => AHORA.getTime() })
    const primera = job.runNow(AHORA)
    expect(await job.runNow(AHORA)).toEqual({ revisados: 0, completos: 0, fallidos: 0, casos: 0 })
    soltar()
    expect(await primera).toMatchObject({ revisados: 1 })
    expect(mockPorConciliar).toHaveBeenCalledTimes(1)
  })

  it('no mira el interruptor de los contratos nuevos ni lee la base directo', () => {
    const fuente = readFileSync(join(__dirname, '../../../src/jobs/conciliar-prepagos.job.ts'), 'utf8')
    expect(fuente).not.toMatch(/conContratosNuevos|prisma\./)
  })

  it('start/stop arrancan y paran su cron', () => {
    const c = cron()
    const job = new ConciliarPrepagosJob({ cron: c })
    job.start()
    job.stop()
    expect(c.start).toHaveBeenCalledTimes(1)
    expect(c.stop).toHaveBeenCalledTimes(1)
  })
})
