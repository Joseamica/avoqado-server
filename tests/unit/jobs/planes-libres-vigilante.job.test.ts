/**
 * Planes libres D3: el trabajo de cada 5 minutos barre los contratos vencidos (D2) y corre el vigilante de siempre, y al final lanza el
 * reintento de correos pendientes (D4) SIN esperarlo (Codex b1d r1 #2: un Resend lento no frena el corte ni el vigilante); un segundo
 * horario, cada hora de 9 a 20, manda los avisos del día (D4). Los tres servicios van mockeados (su lógica está en sus propias pruebas);
 * aquí, el orden, el aislamiento de cada paso y que dos vueltas (o dos reintentos) no se encimen.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { CronTime } from 'cron'
import logger from '@/config/logger'

const mockBarrer = jest.fn()
const mockReintentar = jest.fn()
const mockAvisosDelDia = jest.fn()
const mockVigilante = jest.fn()
jest.mock('@/services/planesLibres/barrido.service', () => ({ barrerVencidos: (...a: unknown[]) => mockBarrer(...a) }))
jest.mock('@/services/planesLibres/avisosDelPlan.service', () => ({
  reintentarAvisosPendientes: (...a: unknown[]) => mockReintentar(...a),
  mandarAvisosDelDia: (...a: unknown[]) => mockAvisosDelDia(...a),
}))
jest.mock('@/services/planesLibres/vigilante.service', () => ({ pasadaDelVigilante: (...a: unknown[]) => mockVigilante(...a) }))
const mockConciliar = jest.fn()
jest.mock('@/services/planesLibres/conciliadorDelTier.service', () => ({ conciliarTiers: (...a: unknown[]) => mockConciliar(...a) }))

import { PlanesLibresVigilanteJob } from '@/jobs/planes-libres-vigilante.job'
import { DATABASE_JOB_SCHEDULES } from '@/jobs/jobSchedules'

const RESULTADO_VIGILANTE = { revisados: 3, recortados: 1, fallidos: 0 }
const BARRIDO_VACIO = { revisados: 0, aGratis: [], pospuestos: [] }
const CONCILIADO = { revisados: 0, reparados: [], pendientes: [] }
const cron = () => ({ start: jest.fn(), stop: jest.fn() })
/** Deja correr lo que la vuelta lanzó sin esperar (el reintento). */
const despues = () => new Promise(r => setImmediate(r))
const nuevo = () => {
  const principal = cron()
  const avisos = cron()
  return { job: new PlanesLibresVigilanteJob({ cron: principal, cronAvisos: avisos }), principal, avisos }
}

beforeEach(() => {
  jest.clearAllMocks()
  mockBarrer.mockReset().mockResolvedValue(BARRIDO_VACIO)
  mockReintentar.mockReset().mockResolvedValue(0)
  mockAvisosDelDia.mockReset().mockResolvedValue({ enviados: 0 })
  mockVigilante.mockReset().mockResolvedValue(RESULTADO_VIGILANTE)
  mockConciliar.mockReset().mockResolvedValue(CONCILIADO)
})

describe('PlanesLibresVigilanteJob · cada 5 minutos', () => {
  it('barre, corre el vigilante y al final lanza el reintento de correos; devuelve lo del vigilante como siempre', async () => {
    const orden: string[] = []
    mockBarrer.mockImplementation(async () => (orden.push('barrido'), BARRIDO_VACIO))
    mockReintentar.mockImplementation(async () => (orden.push('reintento'), 0))
    mockVigilante.mockImplementation(async () => (orden.push('vigilante'), RESULTADO_VIGILANTE))
    const { job } = nuevo()

    expect(await job.runNow()).toEqual(RESULTADO_VIGILANTE)
    await despues()
    expect(orden).toEqual(['barrido', 'vigilante', 'reintento'])
    expect(mockBarrer).toHaveBeenCalledWith(expect.any(Date))
    expect(mockReintentar).toHaveBeenCalledWith(expect.any(Date))
  })

  it('el reintento no se espera: con Resend colgado la vuelta termina, la siguiente corre y no lanza otro reintento encima (Codex b1d r1 #2)', async () => {
    let soltar!: (n: number) => void
    mockReintentar.mockReturnValue(new Promise<number>(r => (soltar = r)))
    const { job } = nuevo()

    const colgada = new Promise(r => setTimeout(() => r('colgada'), 200))
    expect(await Promise.race([job.runNow(), colgada])).toEqual(RESULTADO_VIGILANTE)
    expect(mockReintentar).toHaveBeenCalledTimes(1)

    // La siguiente vuelta barre y corre el vigilante; el reintento anterior sigue en pie, así que no lanza otro.
    expect(await job.runNow()).toEqual(RESULTADO_VIGILANTE)
    expect(mockBarrer).toHaveBeenCalledTimes(2)
    expect(mockVigilante).toHaveBeenCalledTimes(2)
    expect(mockReintentar).toHaveBeenCalledTimes(1)

    // Cuando termina, la siguiente vuelta lo vuelve a lanzar.
    soltar(0)
    await despues()
    await job.runNow()
    expect(mockReintentar).toHaveBeenCalledTimes(2)
  })

  it('un paso que lanza se registra y no impide los demás', async () => {
    const falla = new Error('Stripe y la base de datos de pronto, no')
    mockBarrer.mockRejectedValue(falla)
    mockReintentar.mockRejectedValue(new Error('correo caído'))
    const { job } = nuevo()

    expect(await job.runNow()).toEqual(RESULTADO_VIGILANTE)
    await despues()
    expect(mockVigilante).toHaveBeenCalledTimes(1)
    expect(logger.error).toHaveBeenCalledTimes(2)
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('barrido'), expect.objectContaining({ error: falla }))
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('reintento'), expect.objectContaining({ error: expect.any(Error) }))
  })

  it('el vigilante y el reintento corren aunque el barrido falle; un reintento que lanza no toca la siguiente vuelta', async () => {
    mockBarrer.mockRejectedValue(new Error('x'))
    const { job } = nuevo()
    await job.runNow()
    await despues()
    expect(mockVigilante).toHaveBeenCalledTimes(1)
    expect(mockReintentar).toHaveBeenCalledTimes(1)

    mockBarrer.mockResolvedValue(BARRIDO_VACIO)
    mockReintentar.mockRejectedValue(new Error('y'))
    await job.runNow()
    await despues()
    expect(await job.runNow()).toEqual(RESULTADO_VIGILANTE)
    expect(mockVigilante).toHaveBeenCalledTimes(3)
  })

  it('si el vigilante lanza, la vuelta lanza como hoy (el horario lo registra), suelta la guarda y el reintento sale igual', async () => {
    mockVigilante.mockRejectedValueOnce(new Error('vigilante caído'))
    const { job } = nuevo()

    await expect(job.runNow()).rejects.toThrow('vigilante caído')
    await despues()
    expect(mockReintentar).toHaveBeenCalledTimes(1)
    expect(await job.runNow()).toEqual(RESULTADO_VIGILANTE)
  })

  it('dos vueltas a la vez: la segunda devuelve null y no llama a nada', async () => {
    let soltar!: () => void
    mockBarrer.mockReturnValue(new Promise(r => (soltar = () => r(BARRIDO_VACIO))))
    const { job } = nuevo()

    const primera = job.runNow()
    expect(await job.runNow()).toBeNull()
    expect(mockBarrer).toHaveBeenCalledTimes(1)
    expect(mockReintentar).not.toHaveBeenCalled()
    expect(mockVigilante).not.toHaveBeenCalled()

    soltar()
    expect(await primera).toEqual(RESULTADO_VIGILANTE)
    expect(mockBarrer).toHaveBeenCalledTimes(1)
    expect(await job.runNow()).toEqual(RESULTADO_VIGILANTE)
  })

  it('el barrido y el reintento sólo dejan rastro en el log si hicieron algo', async () => {
    const { job } = nuevo()
    await job.runNow()
    await despues()
    expect(logger.info).not.toHaveBeenCalled()

    mockBarrer.mockResolvedValue({ revisados: 2, aGratis: ['v1'], pospuestos: [{ venueId: 'v2', motivo: 'CANDADO' }] })
    mockReintentar.mockResolvedValue(3)
    await job.runNow()
    await despues()
    expect(logger.info).toHaveBeenCalledTimes(2)
  })
})

describe('PlanesLibresVigilanteJob · conciliador del tier (ola 9)', () => {
  it('va después del barrido y del vigilante, aparte de los dos; lo lanza cada vuelta con la hora de ahora', async () => {
    const orden: string[] = []
    mockBarrer.mockImplementation(async () => (orden.push('barrido'), BARRIDO_VACIO))
    mockVigilante.mockImplementation(async () => (orden.push('vigilante'), RESULTADO_VIGILANTE))
    mockConciliar.mockImplementation(async () => (orden.push('conciliador'), CONCILIADO))
    const { job } = nuevo()

    expect(await job.runNow()).toEqual(RESULTADO_VIGILANTE)
    await despues()
    expect(orden).toEqual(['barrido', 'vigilante', 'conciliador'])
    expect(mockConciliar).toHaveBeenCalledWith(expect.any(Date))
  })

  it('no se espera y tiene su propia guarda: colgado, la vuelta termina, el reintento sale y no se lanza otro conciliador encima', async () => {
    let soltar!: (r: typeof CONCILIADO) => void
    mockConciliar.mockReturnValue(new Promise(r => (soltar = r)))
    const { job } = nuevo()

    const colgada = new Promise(r => setTimeout(() => r('colgada'), 200))
    expect(await Promise.race([job.runNow(), colgada])).toEqual(RESULTADO_VIGILANTE)
    await despues()
    expect(await job.runNow()).toEqual(RESULTADO_VIGILANTE)
    await despues()
    expect(mockConciliar).toHaveBeenCalledTimes(1)
    expect(mockReintentar).toHaveBeenCalledTimes(2) // su guarda no es la del reintento
    expect(await job.conciliar()).toBeNull()

    soltar(CONCILIADO)
    await despues()
    await job.runNow()
    await despues()
    expect(mockConciliar).toHaveBeenCalledTimes(2)
  })

  it('si lanza, se registra, no toca la vuelta y la siguiente lo vuelve a lanzar', async () => {
    const falla = new Error('base lenta')
    mockConciliar.mockRejectedValueOnce(falla)
    const { job } = nuevo()

    expect(await job.runNow()).toEqual(RESULTADO_VIGILANTE)
    await despues()
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('conciliador'), expect.objectContaining({ error: falla }))

    await job.runNow()
    await despues()
    expect(mockConciliar).toHaveBeenCalledTimes(2)
  })

  it('conciliar() devuelve lo que reparó', async () => {
    const r = { revisados: 3, reparados: ['v1'], pendientes: [{ venueId: 'v2', motivo: 'CANDADO' }] }
    mockConciliar.mockResolvedValue(r)
    const { job } = nuevo()
    expect(await job.conciliar()).toEqual(r)
  })
})

describe('PlanesLibresVigilanteJob · avisos del día', () => {
  it('corre mandarAvisosDelDia con la hora de ahora y devuelve lo que mandó', async () => {
    mockAvisosDelDia.mockResolvedValue({ enviados: 4 })
    const { job } = nuevo()

    expect(await job.runAvisos()).toEqual({ enviados: 4 })
    expect(mockAvisosDelDia).toHaveBeenCalledWith(expect.any(Date))
    expect(mockBarrer).not.toHaveBeenCalled()
    expect(mockVigilante).not.toHaveBeenCalled()
  })

  it('dos corridas a la vez: la segunda se salta; su guarda no es la de la vuelta de 5 minutos', async () => {
    let soltar!: () => void
    mockAvisosDelDia.mockReturnValue(new Promise(r => (soltar = () => r({ enviados: 1 }))))
    const { job } = nuevo()

    const primera = job.runAvisos()
    expect(await job.runAvisos()).toBeNull()
    expect(mockAvisosDelDia).toHaveBeenCalledTimes(1)
    // la vuelta de 5 minutos sigue su camino mientras los avisos corren
    expect(await job.runNow()).toEqual(RESULTADO_VIGILANTE)

    soltar()
    expect(await primera).toEqual({ enviados: 1 })
    expect(await job.runAvisos()).toEqual({ enviados: 1 })
  })

  it('si lanza, la corrida lanza (el horario lo registra) y suelta la guarda', async () => {
    mockAvisosDelDia.mockRejectedValueOnce(new Error('sin correo'))
    const { job } = nuevo()

    await expect(job.runAvisos()).rejects.toThrow('sin correo')
    expect(await job.runAvisos()).toEqual({ enviados: 0 })
  })

  it('sólo deja rastro en el log si mandó algo', async () => {
    const { job } = nuevo()
    await job.runAvisos()
    expect(logger.info).not.toHaveBeenCalled()

    mockAvisosDelDia.mockResolvedValue({ enviados: 2 })
    await job.runAvisos()
    expect(logger.info).toHaveBeenCalledTimes(1)
  })
})

describe('PlanesLibresVigilanteJob · horarios y arranque', () => {
  it('start y stop prenden y apagan los dos horarios', () => {
    const { job, principal, avisos } = nuevo()

    job.start()
    expect(principal.start).toHaveBeenCalledTimes(1)
    expect(avisos.start).toHaveBeenCalledTimes(1)

    job.stop()
    expect(principal.stop).toHaveBeenCalledTimes(1)
    expect(avisos.stop).toHaveBeenCalledTimes(1)
  })

  it('el horario de los avisos: cada hora en el minuto 20, de 9 a 20 (CDMX), y el de la vuelta no cambia', () => {
    expect(DATABASE_JOB_SCHEDULES.planesLibresAvisos).toBe('34 20 9-20 * * *')
    expect(DATABASE_JOB_SCHEDULES.planesLibresVigilante).toBe('39 4-59/5 * * * *')

    const horas: string[] = []
    const reloj = new CronTime(DATABASE_JOB_SCHEDULES.planesLibresAvisos, 'America/Mexico_City')
    let desde = new Date('2027-05-20T00:00:00-06:00')
    for (let i = 0; i < 13; i++) {
      const siguiente = reloj.getNextDateFrom(desde, 'America/Mexico_City').toJSDate()
      horas.push(siguiente.toLocaleTimeString('es-MX', { timeZone: 'America/Mexico_City', hour12: false }))
      desde = siguiente
    }
    expect(horas.slice(0, 12)).toEqual(Array.from({ length: 12 }, (_, i) => `${String(9 + i).padStart(2, '0')}:20:34`))
    expect(horas[12]).toBe('09:20:34') // al día siguiente vuelve a empezar a las 9
  })

  it('sin horarios inyectados registra los dos con scheduleJob (nunca el scheduler directo) y sigue arrancando desde server.ts', () => {
    const fuente = readFileSync(join(__dirname, '../../../src/jobs/planes-libres-vigilante.job.ts'), 'utf8')
    expect(fuente).toMatch(/scheduleJob\(\s*'planes-libres-vigilante'/)
    expect(fuente).toMatch(/scheduleJob\(\s*'planes-libres-avisos'/)
    expect(fuente).not.toMatch(/new CronJob\(|cron\.schedule\(/)

    const server = readFileSync(join(__dirname, '../../../src/server.ts'), 'utf8')
    expect(server).toMatch(/planesLibresVigilanteJob\.start\(\)/)
    expect(server).toMatch(/planesLibresVigilanteJob\.stop\(\)/)
    expect(server.match(/PlanesLibresVigilanteJob|planesLibresAvisos/g)).toBeNull()
  })
})
