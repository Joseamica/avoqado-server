/** La pausa de Uber se acaba sola en una hora: el reloj de las pausas la renueva cada 10 minutos (hz:8e9e1f77:D2). */
import { DeliverySnoozeResumeJob } from '@/jobs/delivery-snooze-resume.job'
import { reanudarSnoozesVencidos, renovarPausas } from '@/services/delivery-channels/core/deliveryChannelLink.service'

jest.mock('@/services/delivery-channels/core/deliveryChannelLink.service', () => ({
  reanudarSnoozesVencidos: jest.fn().mockResolvedValue({ reanudados: 0, fallidos: 0, noReabiertos: 0 }),
  renovarPausas: jest.fn().mockResolvedValue({ renovadas: 0, fallidas: 0 }),
}))

it('🔴 en una hora renueva 6 veces y revisa los vencidos cada minuto; si renovar truena, sigue', async () => {
  jest.useFakeTimers({ now: new Date('2026-12-27T18:00:00Z') })
  ;(renovarPausas as jest.Mock).mockRejectedValueOnce(new Error('sin base'))
  const job = new DeliverySnoozeResumeJob()
  job.start()
  try {
    await jest.advanceTimersByTimeAsync(60 * 60_000)
    expect(reanudarSnoozesVencidos).toHaveBeenCalledTimes(60)
    expect(renovarPausas).toHaveBeenCalledTimes(6)
  } finally {
    job.stop()
    jest.useRealTimers()
  }
})
