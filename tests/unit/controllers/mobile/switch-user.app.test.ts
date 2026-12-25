/**
 * hz:4e87da3e:D2 (C1) · las dos puertas del relevo por PIN («Más › Cambiar usuario» y el candado) le pasan al servicio la app
 * que pide (`x-device-platform`, `x-app-version`), tal como llega: de eso depende si A se cierra en el PIN o al primer uso de B.
 */
jest.mock('@/services/mobile/switch-user.mobile.service', () => ({
  switchUserByPin: jest.fn().mockResolvedValue({ user: { id: 'staff_b' } }),
}))
jest.mock('@/services/mobile/screenUnlock.mobile.service', () => ({
  screenUnlock: jest.fn().mockResolvedValue({ result: 'SWITCHED' }),
  learnScreenLockPin: jest.fn(),
}))

import { screenUnlock, switchUser } from '@/controllers/mobile/switch-user.mobile.controller'
import { switchUserByPin } from '@/services/mobile/switch-user.mobile.service'
import { screenUnlock as screenUnlockService } from '@/services/mobile/screenUnlock.mobile.service'

const peticion = (headers: Record<string, unknown>) =>
  ({
    params: { venueId: 'venue_1' },
    body: { pin: '2468', puedeRelevo: true },
    headers: { 'x-device-id': 'tablet-1', ...headers },
    authContext: { sid: 'ses_a', userId: 'staff_a' },
  }) as any
const respuesta = () => ({ status: jest.fn().mockReturnThis(), json: jest.fn() }) as any

it.each<[string, Record<string, string>]>([
  ['2.25.24', { 'x-device-platform': 'ANDROID', 'x-app-version': '2.25.24' }],
  ['2.25.23', { 'x-device-platform': 'ANDROID', 'x-app-version': '2.25.23' }],
  ['sin cabeceras', {}],
])('«Cambiar usuario» (%s) pasa la app tal como llega', async (_nombre, headers) => {
  await switchUser(peticion(headers), respuesta(), jest.fn())
  expect(switchUserByPin).toHaveBeenLastCalledWith(
    expect.objectContaining({ app: { plataforma: headers['x-device-platform'], version: headers['x-app-version'] } }),
  )
})

it.each([
  ['2.25.24', { 'x-device-platform': 'ANDROID', 'x-app-version': '2.25.24' }],
  ['2.25.23', { 'x-device-platform': 'ANDROID', 'x-app-version': '2.25.23' }],
])('el candado (%s) pasa la app tal como llega', async (_nombre, headers) => {
  await screenUnlock(peticion(headers), respuesta(), jest.fn())
  expect(screenUnlockService).toHaveBeenLastCalledWith(
    expect.objectContaining({ app: { plataforma: headers['x-device-platform'], version: headers['x-app-version'] } }),
  )
})

it('hz:3171ad3c:D2 · el candado le pasa al servicio la dirección de la persona', async () => {
  await screenUnlock(peticion({ 'cf-connecting-ip': '203.0.113.20' }), respuesta(), jest.fn())
  expect(screenUnlockService).toHaveBeenLastCalledWith(expect.objectContaining({ ipAddress: '203.0.113.20' }))
})
