/**
 * hz:nube0000:na9ffc0c: el panel dice al conectar qué sucursal se está viendo (`handshake.auth.venueId`). La sesión puede ser de otra
 * (se abre por liga directa, o se vuelve a entrar desde donde se estaba): sin esto, los avisos en vivo llegaban de la equivocada.
 * Lo que manda el navegador nunca da acceso: el puesto en ESA sucursal lo dice la base (`rolVigente`, la regla del selector).
 */
import jwt from 'jsonwebtoken'
import {
  REVALIDATION_INTERVAL_MS,
  socketAuthenticationMiddleware,
  socketRateLimitMiddleware,
} from '@/communication/sockets/middleware/authentication.middleware'
import type { AuthenticatedSocket } from '@/communication/sockets/types'
import { esSuperadminReal, rolVigente } from '@/services/access/rolVigente'
import * as sessionCache from '@/services/auth/sessionCache'
import prisma from '@/utils/prismaClient'

jest.mock('@/services/auth/sessionCache')
jest.mock('@/services/access/rolVigente', () => ({
  ...jest.requireActual('@/services/access/rolVigente'),
  rolVigente: jest.fn(),
  esSuperadminReal: jest.fn(),
}))

const rol = rolVigente as jest.Mock
const sucursal = prisma.venue.findUnique as jest.Mock
const SESION = { sub: 'st1', orgId: 'org-a', venueId: 'v-a', role: 'OWNER', sid: 's1' }

function conexion(venueId: unknown, payload: Record<string, unknown> = SESION) {
  const token = jwt.sign(payload, process.env.ACCESS_TOKEN_SECRET as string, { algorithm: 'HS256', expiresIn: '30d' })
  return {
    handshake: { auth: { venueId }, address: '127.0.0.1', headers: { cookie: `accessToken=${token}` } },
    id: 'sock-1',
    connected: true,
    disconnect: jest.fn(),
    on: jest.fn(),
  } as unknown as AuthenticatedSocket & { disconnect: jest.Mock }
}

async function conectar(socket: AuthenticatedSocket) {
  const next = jest.fn()
  await socketAuthenticationMiddleware(socket, next)
  return next
}

beforeEach(() => {
  ;(sessionCache.isSessionAliveCached as jest.Mock).mockResolvedValue(true)
  ;(esSuperadminReal as jest.Mock).mockResolvedValue(true)
  rol.mockReset().mockResolvedValue('MANAGER')
  sucursal.mockReset().mockImplementation(async ({ where }) => ({ id: where.id, status: 'ACTIVE', organizationId: `org-de-${where.id}` }))
})

describe('la conexión en vivo entra a la sucursal que se ve en pantalla', () => {
  it('🔴 con acceso, entra a ESA sucursal con el puesto que tiene en ella, no el de la sesión', async () => {
    const socket = conexion('v-b')
    expect(await conectar(socket)).toHaveBeenCalledWith()
    expect(rol).toHaveBeenCalledWith(expect.objectContaining({ userId: 'st1', venueId: 'v-b' }))
    expect(socket.authContext).toMatchObject({ venueId: 'v-b', role: 'MANAGER', orgId: 'org-de-v-b', sessionId: 's1' })
  })

  it('🔴 sin acceso, se queda en la de su sesión: nunca en la que pidió', async () => {
    rol.mockResolvedValue(null)
    const socket = conexion('v-ajena')
    expect(await conectar(socket)).toHaveBeenCalledWith()
    expect(socket.authContext).toMatchObject({ venueId: 'v-a', role: 'OWNER', orgId: 'org-a' })
  })

  it('🔴 si la base no contesta quién es ahí, no conecta', async () => {
    rol.mockRejectedValue(new Error('la base no responde'))
    const socket = conexion('v-b')
    expect(await conectar(socket)).toHaveBeenCalledWith(expect.any(Error))
    expect(socket.authContext).toBeUndefined()
  })

  it('una sucursal que no opera se rechaza igual que si la sesión fuera de ella', async () => {
    sucursal.mockResolvedValue({ id: 'v-b', status: 'SUSPENDED', organizationId: 'org-b' })
    expect(await conectar(conexion('v-b'))).toHaveBeenCalledWith(expect.any(Error))
  })

  it.each([
    ['sin decir sucursal (TPV, ANDROID, iOS y el panel de antes)', undefined, SESION],
    ['la misma de la sesión', 'v-a', SESION],
    ['algo que no es un id', { id: 'v-b' }, SESION],
    ['una terminal: está atada a la suya', 'v-b', { ...SESION, terminalSerialNumber: 'AVQD-1' }],
    ['«Ver como»: sólo la que se eligió', 'v-b', { ...SESION, act: { sub: 'super-1' } }],
  ])('%s: queda en la de su sesión sin preguntar nada de más', async (_, pedida, payload) => {
    const socket = conexion(pedida, payload)
    expect(await conectar(socket)).toHaveBeenCalledWith()
    expect(socket.authContext).toMatchObject({ venueId: 'v-a', role: 'OWNER' })
    expect(rol).not.toHaveBeenCalled()
  })

  it('un superadmin entra a la que está viendo y sigue siendo superadmin', async () => {
    rol.mockResolvedValue('SUPERADMIN')
    const socket = conexion('v-b', { ...SESION, role: 'SUPERADMIN' })
    expect(await conectar(socket)).toHaveBeenCalledWith()
    expect(socket.authContext).toMatchObject({ venueId: 'v-b', role: 'SUPERADMIN' })
  })
})

describe('mientras sigue abierta, se vuelve a preguntar si tiene acceso a esa sucursal', () => {
  beforeEach(() => jest.useFakeTimers())
  afterEach(() => jest.useRealTimers())
  const unaVuelta = () => jest.advanceTimersByTimeAsync(REVALIDATION_INTERVAL_MS)

  it.each([
    ['se lo quitaron', null],
    ['le cambiaron el puesto', 'WAITER'],
  ])('🔴 si %s, se corta (el panel vuelve a conectar con lo que tenga hoy)', async (_, ahora) => {
    const socket = conexion('v-b')
    await conectar(socket)
    await unaVuelta()
    expect(socket.disconnect).not.toHaveBeenCalled()
    rol.mockResolvedValue(ahora)
    await unaVuelta()
    expect(socket.disconnect).toHaveBeenCalledWith(true)
  })

  it('🔴 entró sin acceso y se lo devuelven: se corta para que el panel vuelva a conectar, ya en la que ve', async () => {
    rol.mockResolvedValue(null)
    const socket = conexion('v-b')
    await conectar(socket)
    await unaVuelta()
    expect(socket.disconnect).not.toHaveBeenCalled()
    rol.mockResolvedValue('MANAGER')
    await unaVuelta()
    expect(socket.disconnect).toHaveBeenCalledWith(true)
  })

  it('una falla de la base no corta una conexión sana: se vuelve a preguntar en la siguiente vuelta', async () => {
    const socket = conexion('v-b')
    await conectar(socket)
    rol.mockRejectedValueOnce(new Error('la base no responde'))
    await unaVuelta()
    await unaVuelta()
    expect(socket.disconnect).not.toHaveBeenCalled()
    expect(rol).toHaveBeenCalledTimes(3)
  })

  it('la de su propia sesión no agrega consultas', async () => {
    await conectar(conexion('v-a'))
    await unaVuelta()
    expect(rol).not.toHaveBeenCalled()
  })
})

describe('el tope de conexiones cuenta por visitante, no por el proxy que comparten todos', () => {
  const desde = (ip: string | undefined, proxy: string) =>
    ({ id: 's', handshake: { address: proxy, headers: ip ? { 'cf-connecting-ip': ip } : {} } }) as unknown as AuthenticatedSocket
  const tope = socketRateLimitMiddleware({ windowMs: 60_000, maxEvents: 2 })
  const pasa = (socket: AuthenticatedSocket) => {
    const next = jest.fn()
    tope(socket, next)
    return next.mock.calls[0][0] === undefined
  }

  it('🔴 un negocio que lo llena no deja fuera a otro del mismo proxy', () => {
    expect([1, 2, 3].map(() => pasa(desde('203.0.113.1', '10.0.0.1')))).toEqual([true, true, false])
    expect(pasa(desde('203.0.113.2', '10.0.0.1'))).toBe(true)
  })

  it('cambiar de proxy no le da más intentos, y sin Cloudflare cuenta la dirección directa', () => {
    expect(pasa(desde('203.0.113.1', '10.0.0.9'))).toBe(false)
    expect([1, 2, 3].map(() => pasa(desde(undefined, '10.0.0.5')))).toEqual([true, true, false])
  })
})
