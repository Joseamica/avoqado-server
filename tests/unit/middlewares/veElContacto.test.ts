import type { Request } from 'express'
import { tienePermisoEnVenue } from '@/middlewares/permissionFlag.middleware'
import { veElContacto } from '@/middlewares/veElContacto'

jest.mock('@/middlewares/permissionFlag.middleware', () => ({ tienePermisoEnVenue: jest.fn() }))
const permiso = tienePermisoEnVenue as jest.Mock
beforeEach(() => permiso.mockReset())
const pide = (headers = {}, esDelPanel = false) => ({ headers, authContext: { esDelPanel } }) as unknown as Request

it('lo dice el permiso; si no se puede leer, no lo ve', async () => {
  const req = pide()
  permiso.mockResolvedValueOnce(true).mockResolvedValueOnce(false).mockRejectedValueOnce(new Error('base caída'))
  expect([await veElContacto(req), await veElContacto(pide()), await veElContacto(pide())]).toEqual([true, false, false])
  expect(permiso).toHaveBeenCalledWith(req, 'customers:view-contact')
  // La misma petición no lo vuelve a leer: ya contestó que sí.
  expect(await veElContacto(req)).toBe(true)
  expect(permiso).toHaveBeenCalledTimes(3)
})

it('una caja sin actualizar recibe lo de siempre; la nueva y el panel, aunque diga que es una caja, no', async () => {
  permiso.mockResolvedValue(false)
  const vieja = { 'x-device-platform': 'ANDROID', 'x-app-version': '2.25.87' }
  expect(await veElContacto(pide(vieja))).toBe(true)
  expect(permiso).not.toHaveBeenCalled()
  expect(await veElContacto(pide({ ...vieja, 'x-app-version': '2.25.88' }))).toBe(false)
  expect(await veElContacto(pide(vieja, true))).toBe(false)
})
