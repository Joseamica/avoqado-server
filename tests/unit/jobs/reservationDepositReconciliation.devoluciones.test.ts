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

const revisar = jest.fn()
jest.mock('@/services/payments/reclamosAlBanco', () => ({ __esModule: true, revisarReclamos: () => revisar() }))

const reembolsosPorFuera = jest.fn()
jest.mock('@/services/payments/devolucionDeVenta', () => ({ __esModule: true, revisarDevolucionesDeVentas: () => reembolsosPorFuera() }))

import { ReservationDepositReconciliationJob } from '@/jobs/reservation-deposit-reconciliation.job'

// hz:ea4f509b:D2 (dirección A): la conciliación de cada hora es el reintento de las devoluciones de depósito pedidas.
describe('conciliación de depósitos · reintento de devoluciones', () => {
  const job = () => new ReservationDepositReconciliationJob() as any

  beforeEach(() => {
    reintentar.mockReset().mockResolvedValue(0)
    porFuera.mockReset().mockResolvedValue(0)
    revisar.mockReset().mockResolvedValue(undefined)
    reembolsosPorFuera.mockReset().mockResolvedValue(undefined)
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

  // hz:0e9fdf20:D7: lo que el banco le regresa al negocio en una vuelta sigue su devolución en esa misma vuelta (hz:0e9fdf20:D5).
  it('cada vuelta revisa los reclamos al banco, antes de las devoluciones y aunque falle lo de arriba', async () => {
    const j = job()
    jest.spyOn(j, 'expirePastDueReservations').mockRejectedValue(new Error('base caída'))

    await j.reconcileNow()

    expect(revisar).toHaveBeenCalledTimes(1)
    expect(revisar.mock.invocationCallOrder[0]).toBeLessThan(reintentar.mock.invocationCallOrder[0])
  })

  it('🔴 si la revisión de reclamos truena, las devoluciones corren igual', async () => {
    const j = job()
    jest.spyOn(j, 'expirePastDueReservations').mockRejectedValue(new Error('base caída'))
    revisar.mockRejectedValue(new Error('Stripe caído'))

    await j.reconcileNow()

    expect(reintentar).toHaveBeenCalledTimes(1)
  })

  // hz:866db0a4:D1: después de los reclamos: si su aviso ya contó el reembolso, éste no lo repite.
  it('🔴 los reembolsos hechos por fuera se revisan después de los reclamos, aunque ésos fallen, y no frenan las devoluciones', async () => {
    const j = job()
    jest.spyOn(j, 'expirePastDueReservations').mockRejectedValue(new Error('base caída'))
    revisar.mockRejectedValue(new Error('Stripe caído'))
    reembolsosPorFuera.mockRejectedValue(new Error('Stripe caído'))

    await j.reconcileNow()

    expect(reembolsosPorFuera).toHaveBeenCalledTimes(1)
    expect(revisar.mock.invocationCallOrder[0]).toBeLessThan(reembolsosPorFuera.mock.invocationCallOrder[0])
    expect(reintentar).toHaveBeenCalledTimes(1)
  })
})
