const reintentar = jest.fn()
jest.mock('@/services/payments/devolucionDelDeposito', () => ({
  __esModule: true,
  reintentarDevolucionesPedidas: (...a: unknown[]) => reintentar(...a),
}))

import { ReservationDepositReconciliationJob } from '@/jobs/reservation-deposit-reconciliation.job'

// hz:ea4f509b:D2 (dirección A): la conciliación de cada hora es el reintento de las devoluciones de depósito pedidas.
describe('conciliación de depósitos · reintento de devoluciones', () => {
  const job = () => new ReservationDepositReconciliationJob() as any

  beforeEach(() => reintentar.mockReset().mockResolvedValue(0))

  it('cada vuelta reintenta las devoluciones pedidas', async () => {
    const j = job()
    jest.spyOn(j, 'expirePastDueReservations').mockResolvedValue(undefined)
    jest.spyOn(j, 'reconcileCheckoutSessions').mockResolvedValue(undefined)
    jest.spyOn(j, 'recoverOrphanCheckoutSessions').mockResolvedValue(undefined)

    await j.reconcileNow()

    expect(reintentar).toHaveBeenCalledTimes(1)
  })

  it('🔴 un fallo de los otros pasos no frena las devoluciones', async () => {
    const j = job()
    jest.spyOn(j, 'expirePastDueReservations').mockRejectedValue(new Error('base caída'))

    await j.reconcileNow()

    expect(reintentar).toHaveBeenCalledTimes(1)
  })
})
