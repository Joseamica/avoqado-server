import logger from '@/config/logger'
import { barrerCobrosDeSuspendidas } from '@/services/billing/cobroDeSucursalSuspendida'
import { scheduleJob } from '../observability/jobContext'

/** hz:627e2d60:D8: cada hora (minuto 41, lejos de la estampida de `:00`), lo que el cambio de estado no alcanzó a pausar o a reanudar. */
export const cobroDeSuspendidasJob = scheduleJob('cobro-de-suspendidas', '41 * * * *', async () => {
  try {
    const { revisadas } = await barrerCobrosDeSuspendidas()
    logger.info('✅ Cobro de sucursales suspendidas revisado', { revisadas })
  } catch (error) {
    logger.error('🚨 Falló la revisión del cobro de sucursales suspendidas; se repite en una hora', { error })
  }
})
