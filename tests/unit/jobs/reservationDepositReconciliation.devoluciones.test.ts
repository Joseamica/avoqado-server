const reintentar = jest.fn()
jest.mock('@/services/payments/devolucionDelDeposito', () => ({
  __esModule: true,
  reintentarDevolucionesPedidas: (...a: unknown[]) => reintentar(...a),
}))
const porFuera = jest.fn()
jest.mock('@/services/payments/devolucionesPorFuera', () => ({
  __esModule: true,
  registrarDevolucionesPorFuera: (...a: unknown[]) => porFuera(...a),
}))

import { ReservationDepositReconciliationJob } from '@/jobs/reservation-deposit-reconciliation.job'

// hz:ea4f509b:D2 (dirección A): la conciliación de cada hora es el reintento de las devoluciones de depósito pedidas.
describe('conciliación de depósitos · reintento de devoluciones', () => {
  const job = () => new ReservationDepositReconciliationJob() as any

  beforeEach(() => {
    reintentar.mockReset().mockResolvedValue(0)
    porFuera.mockReset().mockResolvedValue(0)
  })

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

  it('🔴 hz:0e9fdf20:D6: cada vuelta busca lo que el negocio devolvió desde su propio Stripe, aunque lo demás falle', async () => {
    const j = job()
    jest.spyOn(j, 'expirePastDueReservations').mockRejectedValue(new Error('base caída'))
    reintentar.mockRejectedValue(new Error('base caída'))

    await j.reconcileNow()

    expect(porFuera).toHaveBeenCalledTimes(1)
  })

  it('si buscarlas falla, la vuelta termina sin tronar', async () => {
    const j = job()
    jest.spyOn(j, 'expirePastDueReservations').mockResolvedValue(undefined)
    jest.spyOn(j, 'reconcileCheckoutSessions').mockResolvedValue(undefined)
    jest.spyOn(j, 'recoverOrphanCheckoutSessions').mockResolvedValue(undefined)
    porFuera.mockRejectedValue(new Error('Stripe no contestó'))

    await expect(j.reconcileNow()).resolves.toBeUndefined()
  })
})
