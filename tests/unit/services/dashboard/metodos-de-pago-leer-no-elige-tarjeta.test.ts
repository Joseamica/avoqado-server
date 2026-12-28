/**
 * 🔴 Ver «Métodos de pago» no elige la tarjeta predeterminada si quien la abre no puede administrar tarjetas (hz:82a72277:D2, Codex r2).
 *
 * Al listar, si Stripe tiene tarjetas y la sucursal no tiene predeterminada, el servidor pone la primera en Stripe y en la base. Con un
 * puesto que puede VER tarjetas pero no administrarlas (lista exacta), esa lectura cambiaba qué tarjeta se cobra. Ahora sólo la elige si
 * `puedeElegirPredeterminada()` dice que sí (el controlador lo pregunta con `billing:payment-methods:manage` en ESA sucursal).
 */
const mockListPaymentMethods = jest.fn()
const mockSetDefaultPaymentMethod = jest.fn()
jest.mock('@/services/stripe.service', () => ({
  ...jest.requireActual('@/services/stripe.service'),
  listPaymentMethods: (...a: unknown[]) => mockListPaymentMethods(...a),
  setDefaultPaymentMethod: (...a: unknown[]) => mockSetDefaultPaymentMethod(...a),
}))
const mockTarjetasDelPlan = jest.fn()
jest.mock('@/services/billing/tarjetaDelPlan', () => ({ tarjetasDelPlan: (...a: unknown[]) => mockTarjetasDelPlan(...a) }))

import { prismaMock } from '@tests/__helpers__/setup'
import { listVenuePaymentMethods } from '@/services/dashboard/venue.dashboard.service'

beforeEach(() => {
  mockListPaymentMethods.mockReset().mockResolvedValue([{ id: 'pm_1' }, { id: 'pm_2' }])
  mockSetDefaultPaymentMethod.mockReset().mockResolvedValue(undefined)
  mockTarjetasDelPlan.mockReset().mockResolvedValue(undefined)
  prismaMock.venue.update.mockReset()
  prismaMock.venue.findFirst.mockResolvedValue({ id: 'venue-b', stripeCustomerId: 'cus_b', stripePaymentMethodId: null } as never)
})

describe('listar los métodos de pago de una sucursal sin predeterminada', () => {
  it('🔴 quien sólo puede verlas recibe la lista y NO se elige tarjeta', async () => {
    const puede = jest.fn().mockResolvedValue(false)
    const r = await listVenuePaymentMethods('org-a', 'venue-b', { skipOrgCheck: true, puedeElegirPredeterminada: puede })
    expect(r).toEqual([{ id: 'pm_1' }, { id: 'pm_2' }])
    expect(puede).toHaveBeenCalledTimes(1)
    expect(mockSetDefaultPaymentMethod).not.toHaveBeenCalled()
    expect(prismaMock.venue.update).not.toHaveBeenCalled()
  })

  it('🔴 sin la pregunta, tampoco se elige (por defecto no escribe)', async () => {
    await listVenuePaymentMethods('org-a', 'venue-b', { skipOrgCheck: false })
    expect(mockSetDefaultPaymentMethod).not.toHaveBeenCalled()
  })

  it('regresión: quien puede administrarlas sigue eligiendo la primera como hoy', async () => {
    await listVenuePaymentMethods('org-a', 'venue-b', { puedeElegirPredeterminada: async () => true })
    expect(mockSetDefaultPaymentMethod).toHaveBeenCalledWith('cus_b', 'pm_1')
    expect(prismaMock.venue.update).toHaveBeenCalledWith({ where: { id: 'venue-b' }, data: { stripePaymentMethodId: 'pm_1' } })
  })

  it('regresión: con predeterminada ya puesta no pregunta ni escribe', async () => {
    prismaMock.venue.findFirst.mockResolvedValue({ id: 'venue-b', stripeCustomerId: 'cus_b', stripePaymentMethodId: 'pm_2' } as never)
    const puede = jest.fn()
    await listVenuePaymentMethods('org-a', 'venue-b', { puedeElegirPredeterminada: puede })
    expect(puede).not.toHaveBeenCalled()
    expect(mockSetDefaultPaymentMethod).not.toHaveBeenCalled()
  })
})

describe('la tarjeta con la que se cobra el plan (hz:126035cb:D13)', () => {
  const conPredeterminada = { id: 'venue-b', stripeCustomerId: 'cus_b', stripePaymentMethodId: 'pm_1', conContratosNuevos: true }
  const fecha = '2027-01-23T06:00:00.000Z'

  it('la marca por su id, y de las demás dice que no', async () => {
    prismaMock.venue.findFirst.mockResolvedValue(conPredeterminada as never)
    mockTarjetasDelPlan.mockResolvedValue(new Map([['pm_2', { fecha }]]))
    expect(await listVenuePaymentMethods('org-a', 'venue-b')).toStrictEqual([
      { id: 'pm_1', cobroDelPlan: null },
      { id: 'pm_2', cobroDelPlan: { fecha } },
    ])
    expect(mockTarjetasDelPlan).toHaveBeenCalledWith('venue-b', true)
  })

  it('si no se sabe, la lista sale igual y sin el campo', async () => {
    prismaMock.venue.findFirst.mockResolvedValue(conPredeterminada as never)
    expect(await listVenuePaymentMethods('org-a', 'venue-b')).toStrictEqual([{ id: 'pm_1' }, { id: 'pm_2' }])
  })

  it('si acaba de elegirse la predeterminada, dice lo leído DESPUÉS de elegirla', async () => {
    mockTarjetasDelPlan.mockImplementation(async () =>
      mockSetDefaultPaymentMethod.mock.calls.length ? new Map([['pm_1', { fecha }]]) : new Map(),
    )
    const r = await listVenuePaymentMethods('org-a', 'venue-b', { puedeElegirPredeterminada: async () => true })
    expect(r).toStrictEqual([
      { id: 'pm_1', cobroDelPlan: { fecha } },
      { id: 'pm_2', cobroDelPlan: null },
    ])
  })
})
