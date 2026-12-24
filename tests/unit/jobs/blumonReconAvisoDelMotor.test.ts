/**
 * hz:4583764e:D3: el job de conciliación de Blumon (cada 30 s) también corre la vuelta de los avisos del motor.
 * Los dos pasos van aislados: una falla de la conciliación nunca detiene la vuelta del motor, y al revés.
 */
jest.mock('../../../src/services/tpv/avisoDelMotor', () => ({ conciliarAvisosDelMotor: jest.fn() }))

import logger from '../../../src/config/logger'
import { BlumonWebhookReconciliationJob } from '../../../src/jobs/blumon-webhook-reconciliation.job'
import { conciliarAvisosDelMotor } from '../../../src/services/tpv/avisoDelMotor'

const NADA = { registrados: 0, deshechos: 0, ligados: 0, abiertos: 0, cerrados: 0 }
const correr = (job: BlumonWebhookReconciliationJob) => (Reflect.get(job, 'run').bind(job) as () => Promise<void>)()

describe('job de conciliación de Blumon · avisos del motor', () => {
  it('cada vuelta corre la del motor aunque la conciliación truene', async () => {
    const job = new BlumonWebhookReconciliationJob()
    jest.spyOn(job as unknown as { reconcilePending: () => Promise<number> }, 'reconcilePending').mockRejectedValue(new Error('caída'))
    jest.spyOn(job as unknown as { markOrphaned: () => Promise<number> }, 'markOrphaned').mockResolvedValue(0)
    ;(conciliarAvisosDelMotor as jest.Mock).mockResolvedValue({ ...NADA, ligados: 1 })

    await correr(job)

    expect(conciliarAvisosDelMotor).toHaveBeenCalledTimes(1)
    expect(logger.error).toHaveBeenCalledWith('❌ [Blumon recon] Job pass failed', expect.anything())
    expect(logger.info).toHaveBeenCalledWith('🧾 [Motor] avisos de la vuelta', expect.objectContaining({ ...NADA, ligados: 1 }))
  })

  it('si la del motor truena, la conciliación ya corrió y la vuelta siguiente vuelve a correr las dos', async () => {
    const job = new BlumonWebhookReconciliationJob()
    const conciliar = jest.spyOn(job as unknown as { reconcilePending: () => Promise<number> }, 'reconcilePending').mockResolvedValue(0)
    jest.spyOn(job as unknown as { markOrphaned: () => Promise<number> }, 'markOrphaned').mockResolvedValue(0)
    ;(conciliarAvisosDelMotor as jest.Mock).mockRejectedValueOnce(new Error('caída')).mockResolvedValue(NADA)

    await correr(job)
    await correr(job)

    expect(conciliar).toHaveBeenCalledTimes(2)
    expect(conciliarAvisosDelMotor).toHaveBeenCalledTimes(2)
    expect(logger.error).toHaveBeenCalledWith('❌ [Motor] la vuelta de avisos falló', expect.anything())
  })
})
