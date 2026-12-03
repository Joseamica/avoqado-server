/**
 * hz:4e87da3e:D7 · «Cerrar sesión» del POS cierra la sesión también en el SERVIDOR.
 *
 * El caso: la CAJERA toca «Más › Cerrar sesión» en la tablet → antes sólo se borraba en la tablet y la sesión seguía viva en el
 * SERVIDOR, con una llave de renovación que servía días → ⚠️ quien se hubiera quedado con esa llave podía seguir entrando. Ahora la
 * tablet avisa (con su llave de renovación) y el SERVIDOR la cierra, la saca de la caché y corta su socket.
 */
jest.mock('@/services/auth/sessionCache', () => ({ invalidateSession: jest.fn() }))
jest.mock('@/communication/sockets/managers/socketManager', () => ({ __esModule: true, default: { disconnectBySession: jest.fn() } }))

import prisma from '@/utils/prismaClient'
import { generateRefreshToken } from '@/jwt.service'
import { invalidateSession } from '@/services/auth/sessionCache'
import socketManager from '@/communication/sockets/managers/socketManager'
import { cerrarSesionDelPos } from '@/services/mobile/auth.mobile.service'
import * as sessionService from '@/services/auth/session.service'

const db = prisma as any
const llaveDeLaCaja = () => generateRefreshToken('staff_a', 'org_1', undefined, 'venue_1', { sid: 'ses_a' })

beforeEach(() => {
  jest.clearAllMocks()
  db.session.updateMany.mockReset()
})

it('🔴 cierra la sesión de la llave con motivo «logout», la saca de la caché y corta su socket', async () => {
  db.session.updateMany.mockResolvedValue({ count: 1 })

  await expect(cerrarSesionDelPos(llaveDeLaCaja())).resolves.toBe(true)

  expect(db.session.updateMany).toHaveBeenCalledWith(
    expect.objectContaining({ where: { id: 'ses_a', revokedAt: null }, data: expect.objectContaining({ revokedReason: 'logout' }) }),
  )
  expect(invalidateSession).toHaveBeenCalledWith('ses_a', 'logout')
  expect(socketManager.disconnectBySession).toHaveBeenCalledWith('ses_a')
})

it('si ya estaba cerrada (un relevo, el panel), no le cambia el motivo en la caché', async () => {
  db.session.updateMany.mockResolvedValue({ count: 0 })

  await expect(cerrarSesionDelPos(llaveDeLaCaja())).resolves.toBe(false)

  expect(invalidateSession).not.toHaveBeenCalled()
})

it.each([undefined, '', 'basura', 42])('una llave ausente o que no verifica (%p) no toca nada: salir nunca falla', async llave => {
  await expect(cerrarSesionDelPos(llave)).resolves.toBe(false)

  expect(db.session.updateMany).not.toHaveBeenCalled()
  expect(invalidateSession).not.toHaveBeenCalled()
})

it('una llave sin sesión (legacy) no toca nada', async () => {
  const legacy = generateRefreshToken('staff_a', 'org_1', undefined, 'venue_1')

  await expect(cerrarSesionDelPos(legacy)).resolves.toBe(false)

  expect(db.session.updateMany).not.toHaveBeenCalled()
})

it('🔴 hz:4e87da3e:D2 N1 · si «Cerrar sesión» es el primer uso de una B pendiente, primero la activa (cierra a A) y luego la cierra', async () => {
  const activar = jest.spyOn(sessionService, 'activarSiPendiente').mockResolvedValue({ viva: true, motivo: null })
  db.session.updateMany.mockResolvedValue({ count: 1 })

  await expect(cerrarSesionDelPos(llaveDeLaCaja())).resolves.toBe(true)

  expect(activar).toHaveBeenCalledWith('ses_a')
  expect(activar.mock.invocationCallOrder[0]).toBeLessThan(db.session.updateMany.mock.invocationCallOrder[0])
  activar.mockRestore()
})
