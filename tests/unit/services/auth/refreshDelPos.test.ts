/** hz:1122f93f:D4: quién presenta el refresh del POS. El recorrido completo va por HTTP en `cambio-de-llaves.http.test.ts`. */
import jwt from 'jsonwebtoken'
import prisma from '@/utils/prismaClient'
import { generateRefreshToken } from '@/jwt.service'
import { leerRefreshDelPos } from '@/services/auth/refreshDelPos'

const buscar = prisma.refreshGrant.findUnique as jest.Mock
const vigente = () => generateRefreshToken('cajera', 'org', undefined, 'venue', { sid: 'sesion-1' })
const deAntes = () => jwt.sign(jwt.decode(vigente()) as object, 'llave-de-antes-del-cambio-0123456789', { algorithm: 'HS256' })

beforeEach(() => buscar.mockReset())

it('con la llave vigente no se pregunta nada más a la base', async () => {
  expect(await leerRefreshDelPos(vigente())).toMatchObject({ sub: 'cajera', sid: 'sesion-1' })
  expect(buscar).not.toHaveBeenCalled()
})

it('con otra llave vale sólo si su huella es de ESA sesión', async () => {
  buscar.mockResolvedValueOnce({ sessionId: 'sesion-1' })
  expect(await leerRefreshDelPos(deAntes())).toMatchObject({ sub: 'cajera', sid: 'sesion-1' })
  buscar.mockResolvedValueOnce({ sessionId: 'sesion-2' })
  expect(await leerRefreshDelPos(deAntes())).toBeNull()
  buscar.mockResolvedValueOnce(null)
  expect(await leerRefreshDelPos(deAntes())).toBeNull()
})

it('🔴 si la base no contesta, truena: decir «no vale» sacaría a la cajera por una falla pasajera', async () => {
  buscar.mockRejectedValueOnce(new Error('la base no contesta'))
  await expect(leerRefreshDelPos(deAntes())).rejects.toThrow('la base no contesta')
})

it('algo que no es un pase no llega a la base', async () => {
  expect(await leerRefreshDelPos('basura')).toBeNull()
  expect(buscar).not.toHaveBeenCalled()
})
