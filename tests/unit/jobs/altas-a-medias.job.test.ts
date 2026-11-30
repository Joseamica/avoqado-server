/**
 * Planes editables B3 (Task 3): el job del aviso de cada mañana. La vuelta vive en el servicio; aquí sólo se prueba que el job no se
 * encima consigo mismo, que un error no tumba el proceso y que se registra en el horario de `jobSchedules.ts`, en CDMX.
 */
jest.mock('@/services/superadmin/altasAMedias.service', () => ({ runAvisoAltasAMedias: jest.fn() }))

import logger from '@/config/logger'
import { AltasAMediasJob } from '@/jobs/altas-a-medias.job'
import { DATABASE_JOB_SCHEDULES } from '@/jobs/jobSchedules'
import { runAvisoAltasAMedias } from '@/services/superadmin/altasAMedias.service'

const run = runAvisoAltasAMedias as jest.Mock
const jobs: AltasAMediasJob[] = []
const nuevo = () => {
  const job = new AltasAMediasJob()
  jobs.push(job)
  return job
}

beforeEach(() => run.mockReset())
afterEach(() => {
  for (const job of jobs.splice(0)) job.stop()
})

describe('AltasAMediasJob', () => {
  it('se registra con su horario, en la zona de CDMX', () => {
    const cron = Reflect.get(nuevo(), 'job') as { cronTime: { source: string; timeZone?: string } }
    expect(cron.cronTime.source).toBe(DATABASE_JOB_SCHEDULES.altasAMedias)
    expect(cron.cronTime.timeZone).toBe('America/Mexico_City')
    expect(DATABASE_JOB_SCHEDULES.altasAMedias).toBe('9 4,19,34,49 * * * *')
  })

  it('una vuelta que se encima con la anterior no corre otra vez', async () => {
    let terminar!: () => void
    run.mockImplementationOnce(() => new Promise<void>(listo => (terminar = listo))).mockResolvedValue(undefined)
    const job = nuevo()
    const primera = job.run()
    await job.run()
    expect(run).toHaveBeenCalledTimes(1)
    terminar()
    await primera
    await job.run()
    expect(run).toHaveBeenCalledTimes(2)
  })

  it('un error no tumba el proceso: se registra y la vuelta siguiente corre', async () => {
    run.mockRejectedValueOnce(new Error('la base no contestó')).mockResolvedValueOnce(undefined)
    const job = nuevo()
    await expect(job.run()).resolves.toBeUndefined()
    expect((logger.error as jest.Mock).mock.calls.some(([m]) => String(m).includes('[altas-a-medias]'))).toBe(true)
    await job.run()
    expect(run).toHaveBeenCalledTimes(2)
  })
})
