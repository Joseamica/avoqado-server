/** hz:nube0000:na45839e · Historial de cocina: ¿había una pantalla de cocina que atendiera esta comanda? (`KdsOrder.hadDisplay`). */
const mockPlan = jest.fn()
jest.mock('@/services/access/basePlan.service', () => ({ venueHasFeatureAccess: (...a: unknown[]) => mockPlan(...a) }))

import prisma from '@/utils/prismaClient'
import logger from '@/config/logger'
import { cocinaEnPantalla } from '@/services/kds/kitchenDisplayStations'

const pantalla = prisma.printStation.findFirst as jest.Mock

beforeEach(() => {
  jest.clearAllMocks()
  pantalla.mockResolvedValue({ id: 'st_cocina' })
  mockPlan.mockResolvedValue(true)
})

it.each([true, false])('con una pantalla activa, lo que diga el plan (%s)', async conPlan => {
  mockPlan.mockResolvedValue(conPlan)
  expect(await cocinaEnPantalla('venue-1')).toBe(conPlan)
  expect(mockPlan).toHaveBeenCalledWith('venue-1', 'KITCHEN_DISPLAY')
})

it('sin pantalla: no, y ni se pregunta el plan', async () => {
  pantalla.mockResolvedValue(null)
  expect(await cocinaEnPantalla('venue-1')).toBe(false)
  expect(mockPlan).not.toHaveBeenCalled()
})

it('🔴 si no se pudo saber, contesta que sí y lo deja en el log: nunca tumba el armado', async () => {
  pantalla.mockRejectedValue(new Error('sin base'))
  expect(await cocinaEnPantalla('venue-1')).toBe(true)
  expect(logger.warn).toHaveBeenCalled()
})
