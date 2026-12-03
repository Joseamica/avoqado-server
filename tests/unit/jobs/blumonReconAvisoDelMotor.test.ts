/**
 * S-motor-2: el job de conciliación de Blumon (cada 30 s) también avisa al dueño de los cobros del motor sin registrar.
 * Los dos pasos van aislados: una falla de la conciliación nunca calla un aviso de dinero, y al revés.
 */
jest.mock('../../../src/services/tpv/avisoDelMotor', () => ({ avisarAprobadosDelMotorSinPago: jest.fn() }))

import logger from '../../../src/config/logger'
import { BlumonWebhookReconciliationJob } from '../../../src/jobs/blumon-webhook-reconciliation.job'
import { avisarAprobadosDelMotorSinPago } from '../../../src/services/tpv/avisoDelMotor'

const NADA = { avisados: 0, corregidos: 0, sinSucursal: 0 }
const correr = (job: BlumonWebhookReconciliationJob) => (Reflect.get(job, 'run').bind(job) as () => Promise<void>)()

describe('job de conciliación de Blumon · avisos del motor', () => {
  it('cada vuelta avisa al dueño aunque la conciliación truene', async () => {
    const job = new BlumonWebhookReconciliationJob()
    jest.spyOn(job as unknown as { reconcilePending: () => Promise<number> }, 'reconcilePending').mockRejectedValue(new Error('caída'))
    jest.spyOn(job as unknown as { markOrphaned: () => Promise<number> }, 'markOrphaned').mockResolvedValue(0)
    ;(avisarAprobadosDelMotorSinPago as jest.Mock).mockResolvedValue({ ...NADA, avisados: 1 })

    await correr(job)

    expect(avisarAprobadosDelMotorSinPago).toHaveBeenCalledTimes(1)
    expect(logger.error).toHaveBeenCalledWith('❌ [Blumon recon] Job pass failed', expect.anything())
  })

  it('si el aviso truena, la conciliación ya corrió y la vuelta siguiente vuelve a correr las dos', async () => {
    const job = new BlumonWebhookReconciliationJob()
    const conciliar = jest.spyOn(job as unknown as { reconcilePending: () => Promise<number> }, 'reconcilePending').mockResolvedValue(0)
    jest.spyOn(job as unknown as { markOrphaned: () => Promise<number> }, 'markOrphaned').mockResolvedValue(0)
    ;(avisarAprobadosDelMotorSinPago as jest.Mock).mockRejectedValueOnce(new Error('caída')).mockResolvedValue(NADA)

    await correr(job)
    await correr(job)

    expect(conciliar).toHaveBeenCalledTimes(2)
    expect(avisarAprobadosDelMotorSinPago).toHaveBeenCalledTimes(2)
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('[Motor]'), expect.anything())
  })
})
