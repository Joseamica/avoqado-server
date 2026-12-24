/**
 * hz:126035cb:D16: al borrar una tarjeta en «Métodos de pago», la guardada para cuando termine su prueba o su cortesía se quita si ya no hay
 * con qué cobrarla. La regla vive en `quitarSiYaNoHayConQueCobrar` (`tarjeta.service.test.ts`); aquí, cuándo se pregunta y qué pasa si falla.
 */
const mockDetach = jest.fn()
jest.mock('@/services/stripe.service', () => ({
  ...jest.requireActual('@/services/stripe.service'),
  detachPaymentMethod: (...a: unknown[]) => mockDetach(...a),
}))
const mockQuitar = jest.fn()
jest.mock('@/services/planesLibres/cobroAlVencer/tarjeta.service', () => ({
  ...jest.requireActual('@/services/planesLibres/cobroAlVencer/tarjeta.service'),
  quitarSiYaNoHayConQueCobrar: (...a: unknown[]) => mockQuitar(...a),
}))

import { prismaMock } from '@tests/__helpers__/setup'
import { detachVenuePaymentMethod } from '@/services/dashboard/venue.dashboard.service'

const borrar = () => detachVenuePaymentMethod('org-a', 'venue-b', 'pm_1', { staffId: 'duena' })
const sucursal = (conContratosNuevos: boolean) =>
  prismaMock.venue.findFirst.mockResolvedValue({ id: 'venue-b', stripeCustomerId: 'cus_b', conContratosNuevos } as never)

beforeEach(() => {
  mockDetach.mockReset().mockResolvedValue(undefined)
  mockQuitar.mockReset().mockResolvedValue(undefined)
  sucursal(true)
})

it('pregunta por la guardada DESPUÉS de borrarla en Stripe, con quién la borró', async () => {
  mockQuitar.mockImplementation(async () => expect(mockDetach).toHaveBeenCalledWith('cus_b', 'pm_1'))
  await borrar()
  expect(mockQuitar).toHaveBeenCalledWith('venue-b', 'duena', 'cus_b')
})

it('sin contratos nuevos (los planes de hoy) no pregunta nada', async () => {
  sucursal(false)
  await borrar()
  expect(mockDetach).toHaveBeenCalledTimes(1)
  expect(mockQuitar).not.toHaveBeenCalled()
})

it('ya borrada en Stripe, un error al quitar la guardada no dice que no se borró: lo resuelve el día del cobro', async () => {
  mockQuitar.mockRejectedValue(new Error('Stripe no contestó'))
  await expect(borrar()).resolves.toBeUndefined()
})

it('si Stripe no la borró, el error sube y la guardada se queda', async () => {
  mockDetach.mockRejectedValue(new Error('no se pudo'))
  await expect(borrar()).rejects.toThrow('no se pudo')
  expect(mockQuitar).not.toHaveBeenCalled()
})
