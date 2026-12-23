/**
 * Coherencia B1 r1 #5: «Pagar con tarjeta» (`POST /venues/:venueId/plan/compra/cotizar`) acepta la confirmación de lo que la dueña deja
 * al bajar a un plan menor (`dropFeatureCodes`), revisada en la orilla con mensajes en español; sin el campo, el cuerpo de siempre.
 */
const mockCotizar = jest.fn()
jest.mock('@/services/planesLibres/compraDePlan.service', () => ({ cotizarPlan: (...a: unknown[]) => mockCotizar(...a) }))
jest.mock('@/services/planesLibres/pagoManual/intentos.service', () => ({}))
jest.mock('@/services/planesLibres/toques.service', () => ({}))
jest.mock('@/services/planesLibres/cobroAlVencer/tarjeta.service', () => ({}))
jest.mock('@/services/planesLibres/cobroAlVencer/pagarAhora.service', () => ({}))

import { cotizarCompra } from '@/controllers/dashboard/planesLibres.controller'

const llamar = async (body: unknown) => {
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn() }
  const next = jest.fn()
  await cotizarCompra({ params: { venueId: 'v1' }, body, authContext: { userId: 's1' } } as never, res as never, next)
  return { res, error: next.mock.calls[0]?.[0] }
}

beforeEach(() => mockCotizar.mockReset().mockResolvedValue({ ok: true }))

it('pasa las funciones que deja al servicio', async () => {
  const { res } = await llamar({ planId: 'BASICO_2', intervalo: 'MONTHLY', dropFeatureCodes: ['INVENTORY_TRACKING'] })
  expect(mockCotizar).toHaveBeenCalledWith('v1', 's1', {
    planId: 'BASICO_2',
    intervalo: 'MONTHLY',
    dropFeatureCodes: ['INVENTORY_TRACKING'],
  })
  expect(res.status).toHaveBeenCalledWith(201)
})

it('un código que no es de función: 400 COMPRA_INVALIDA en español, sin llamar al servicio', async () => {
  const { error } = await llamar({ planId: 'BASICO_2', intervalo: 'MONTHLY', dropFeatureCodes: ['nada; drop'] })
  expect(error).toMatchObject({ statusCode: 400, code: 'COMPRA_INVALIDA' })
  expect(error.message).toContain('dropFeatureCodes.0: Esa función no existe.')
  expect(mockCotizar).not.toHaveBeenCalled()
})

it('REGRESIÓN: sin el campo, el cuerpo de siempre llega tal cual', async () => {
  await llamar({ planId: 'PRO', intervalo: 'YEARLY' })
  expect(mockCotizar).toHaveBeenCalledWith('v1', 's1', { planId: 'PRO', intervalo: 'YEARLY' })
})
