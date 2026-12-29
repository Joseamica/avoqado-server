import type { Request } from 'express'
import { tienePermisoEnVenue } from '@/middlewares/permissionFlag.middleware'
import { veElContacto } from '@/middlewares/veElContacto'

jest.mock('@/middlewares/permissionFlag.middleware', () => ({ tienePermisoEnVenue: jest.fn() }))
const permiso = tienePermisoEnVenue as jest.Mock
const req = {} as Request

const antes = process.env.CONTACTO_SE_PUEDE_OCULTAR
afterAll(() => {
  if (antes === undefined) delete process.env.CONTACTO_SE_PUEDE_OCULTAR
  else process.env.CONTACTO_SE_PUEDE_OCULTAR = antes
})

it('apagado (así sale la etapa A): todos lo ven y ni se pregunta (hz:e255fb63:D1)', async () => {
  delete process.env.CONTACTO_SE_PUEDE_OCULTAR
  permiso.mockResolvedValue(false)
  expect(await veElContacto(req)).toBe(true)
  expect(permiso).not.toHaveBeenCalled()
})

it('prendido, lo dice el permiso; si no se puede leer, no lo ve', async () => {
  process.env.CONTACTO_SE_PUEDE_OCULTAR = '1'
  permiso.mockResolvedValueOnce(true).mockResolvedValueOnce(false).mockRejectedValueOnce(new Error('base caída'))
  expect([await veElContacto(req), await veElContacto({} as Request), await veElContacto({} as Request)]).toEqual([true, false, false])
  expect(permiso).toHaveBeenCalledWith(req, 'customers:view-contact')
  // La misma petición no lo vuelve a leer: ya contestó que sí.
  expect(await veElContacto(req)).toBe(true)
  expect(permiso).toHaveBeenCalledTimes(3)
})
