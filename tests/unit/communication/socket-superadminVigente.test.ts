/**
 * hz:89b928ef:D1 · la conexión en vivo (Socket.IO) confirma en la base al superadmin del token y a quien actúa en «Ver como».
 *
 * El token dice SUPERADMIN por cómo era al emitirse (24 h; 30 días en la TPV) y, con ese puesto, el socket se saltaba
 * además la revisión de sucursal operativa. Al conectar se rechaza; ya conectado, se corta en la siguiente revalidación
 * (cada `REVALIDATION_INTERVAL_MS`). MASTER_ADMIN (sin fila en la base) queda exento.
 */
import jwt from 'jsonwebtoken'
import { socketAuthenticationMiddleware, REVALIDATION_INTERVAL_MS } from '@/communication/sockets/middleware/authentication.middleware'
import type { AuthenticatedSocket } from '@/communication/sockets/types'
import prisma from '@/utils/prismaClient'

jest.mock('@/services/auth/sessionCache')
// hz:4c6cc82a:D1: aquí el superadmin trae su sesión (sin ella: socket-session.test.ts).
jest.mock('@/services/access/sesionDeSuperadmin', () => ({ superadminSinSesion: async () => false }))

const ACCESS_TOKEN_SECRET = process.env.ACCESS_TOKEN_SECRET as string
const filaSuperadmin = prisma.staffVenue.findFirst as jest.Mock

const abiertos: Array<AuthenticatedSocket & { on: jest.Mock }> = []

function socketCon(payload: Record<string, unknown>) {
  const sock = {
    handshake: {
      auth: { token: jwt.sign(payload, ACCESS_TOKEN_SECRET, { algorithm: 'HS256', ...('exp' in payload ? {} : { expiresIn: '30d' }) }) },
      address: '127.0.0.1',
      headers: {},
    },
    id: 'sock-1',
    connected: true,
    disconnect: jest.fn(),
    on: jest.fn(),
  } as unknown as AuthenticatedSocket & { disconnect: jest.Mock; on: jest.Mock }
  abiertos.push(sock)
  return sock
}

// Cierra cada socket de prueba como lo haría Socket.IO («disconnect»), para no dejar su revalidación viva.
afterEach(() => {
  for (const sock of abiertos.splice(0)) {
    for (const [evento, handler] of sock.on.mock.calls) if (evento === 'disconnect') handler()
  }
})

beforeEach(() => {
  jest.clearAllMocks()
  ;(prisma.venue.findUnique as jest.Mock).mockResolvedValue({ id: 'v1', status: 'ACTIVE' })
})

describe('socket · SUPERADMIN vigente al conectar', () => {
  it('🔴 ya no es superadmin en la base ⇒ no conecta', async () => {
    filaSuperadmin.mockResolvedValue(null)
    const sock = socketCon({ sub: 'sa1', venueId: 'v1', role: 'SUPERADMIN' })
    const next = jest.fn()

    await socketAuthenticationMiddleware(sock, next)

    expect(filaSuperadmin).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ staffId: 'sa1' }) }))
    expect(next).toHaveBeenCalledWith(expect.any(Error))
    expect(sock.authContext).toBeUndefined()
  })

  it('🔴 «Ver como» cuya persona real ya no es superadmin ⇒ no conecta', async () => {
    filaSuperadmin.mockResolvedValue(null)
    const act = { sub: 'sa1', role: 'SUPERADMIN', mode: 'user', expiresAt: Math.floor(Date.now() / 1000) + 600, extensionsUsed: 0 }
    const sock = socketCon({ sub: 'cajera', venueId: 'v1', role: 'CASHIER', act })
    const next = jest.fn()

    await socketAuthenticationMiddleware(sock, next)

    expect(filaSuperadmin).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ staffId: 'sa1' }) }))
    expect(next).toHaveBeenCalledWith(expect.any(Error))
  })

  it('sigue siendo superadmin ⇒ conecta', async () => {
    filaSuperadmin.mockResolvedValue({ id: 'sv1' })
    const next = jest.fn()

    await socketAuthenticationMiddleware(socketCon({ sub: 'sa1', venueId: 'v1', role: 'SUPERADMIN' }), next)

    expect(next).toHaveBeenCalledWith()
  })

  it('regresión: MASTER_ADMIN y un dueño conectan sin consultar el superadmin', async () => {
    for (const payload of [
      { sub: 'MASTER_ADMIN', venueId: 'v1', role: 'SUPERADMIN' },
      { sub: 'st1', venueId: 'v1', role: 'OWNER' },
    ]) {
      const next = jest.fn()
      await socketAuthenticationMiddleware(socketCon(payload), next)
      expect(next).toHaveBeenCalledWith()
    }
    expect(filaSuperadmin).not.toHaveBeenCalled()
  })
})

describe('socket · SUPERADMIN vigente en la revalidación', () => {
  it('🔴 le quitan el superadmin con el socket abierto ⇒ se corta en la siguiente vuelta', async () => {
    jest.useFakeTimers()
    try {
      filaSuperadmin.mockResolvedValue({ id: 'sv1' })
      const sock = socketCon({ sub: 'sa1', venueId: 'v1', role: 'SUPERADMIN' })
      await socketAuthenticationMiddleware(sock, jest.fn())

      await jest.advanceTimersByTimeAsync(REVALIDATION_INTERVAL_MS)
      expect(sock.disconnect).not.toHaveBeenCalled()

      filaSuperadmin.mockResolvedValue(null)
      await jest.advanceTimersByTimeAsync(REVALIDATION_INTERVAL_MS)

      expect(sock.disconnect).toHaveBeenCalledWith(true)
    } finally {
      jest.useRealTimers()
    }
  })

  it('🔴 Codex r1 #4: una FALLA de la base en la revalidación no corta el socket; el «no» de la siguiente vuelta sí', async () => {
    jest.useFakeTimers()
    try {
      filaSuperadmin.mockResolvedValue({ id: 'sv1' })
      const sock = socketCon({ sub: 'sa1', venueId: 'v1', role: 'SUPERADMIN' })
      await socketAuthenticationMiddleware(sock, jest.fn())

      filaSuperadmin.mockRejectedValue(new Error('db down'))
      await jest.advanceTimersByTimeAsync(REVALIDATION_INTERVAL_MS)
      expect(sock.disconnect).not.toHaveBeenCalled()

      filaSuperadmin.mockResolvedValue(null)
      await jest.advanceTimersByTimeAsync(REVALIDATION_INTERVAL_MS)
      expect(sock.disconnect).toHaveBeenCalledWith(true)
    } finally {
      jest.useRealTimers()
    }
  })

  it('🔴 Codex r2 #2: token vencido ⇒ se corta por el reloj, sin esperar a la base', async () => {
    jest.useFakeTimers()
    try {
      filaSuperadmin.mockResolvedValue({ id: 'sv1' })
      const exp = Math.floor(Date.now() / 1000) + 60 // vence antes de la primera vuelta
      const sock = socketCon({ sub: 'sa1', venueId: 'v1', role: 'SUPERADMIN', exp })
      await socketAuthenticationMiddleware(sock, jest.fn())
      filaSuperadmin.mockClear()

      await jest.advanceTimersByTimeAsync(REVALIDATION_INTERVAL_MS)

      expect(sock.disconnect).toHaveBeenCalledWith(true)
      expect(filaSuperadmin).not.toHaveBeenCalled()
    } finally {
      jest.useRealTimers()
    }
  })

  it('🔴 Codex r3: el token vence MIENTRAS la base confirma al superadmin ⇒ se corta en esa misma vuelta', async () => {
    jest.useFakeTimers()
    try {
      filaSuperadmin.mockResolvedValue({ id: 'sv1' })
      const ahora = Date.now()
      const exp = Math.floor((ahora + REVALIDATION_INTERVAL_MS) / 1000) + 5 // vigente al empezar la primera vuelta
      const sock = socketCon({ sub: 'sa1', venueId: 'v1', role: 'SUPERADMIN', exp })
      await socketAuthenticationMiddleware(sock, jest.fn())

      filaSuperadmin.mockImplementation(async () => {
        jest.setSystemTime(exp * 1000 + 1) // la consulta termina con el token ya vencido
        return { id: 'sv1' }
      })
      await jest.advanceTimersByTimeAsync(REVALIDATION_INTERVAL_MS)

      expect(filaSuperadmin).toHaveBeenCalled()
      expect(sock.disconnect).toHaveBeenCalledWith(true)
    } finally {
      jest.useRealTimers()
    }
  })

  it('🔴 Codex r3: al conectar, si el token vence mientras se confirma al superadmin, no se abre', async () => {
    jest.useFakeTimers()
    try {
      const exp = Math.floor(Date.now() / 1000) + 60
      filaSuperadmin.mockImplementation(async () => {
        jest.setSystemTime(exp * 1000 + 1)
        return { id: 'sv1' }
      })
      const sock = socketCon({ sub: 'sa1', venueId: 'v1', role: 'SUPERADMIN', exp })
      const next = jest.fn()
      await socketAuthenticationMiddleware(sock, next)

      expect(next).toHaveBeenCalledWith(expect.objectContaining({ message: 'Invalid or expired token' }))
      expect(sock.authContext).toBeUndefined()
    } finally {
      jest.useRealTimers()
    }
  })

  it('🔴 Codex r2 #3: una conexión que nunca llegó a abrirse deja de revisarse (sin consultas cada 10 min)', async () => {
    jest.useFakeTimers()
    try {
      filaSuperadmin.mockResolvedValue({ id: 'sv1' })
      const sock = socketCon({ sub: 'sa1', venueId: 'v1', role: 'SUPERADMIN' })
      await socketAuthenticationMiddleware(sock, jest.fn())
      ;(sock as any).connected = false // Socket.IO la descartó al cerrarse el cliente, sin emitir «disconnect»
      filaSuperadmin.mockClear()

      await jest.advanceTimersByTimeAsync(REVALIDATION_INTERVAL_MS * 3)

      expect(filaSuperadmin).not.toHaveBeenCalled()
      expect(sock.disconnect).not.toHaveBeenCalled()
    } finally {
      jest.useRealTimers()
    }
  })

  it('regresión: un dueño nunca consulta el superadmin en la revalidación', async () => {
    jest.useFakeTimers()
    try {
      const sock = socketCon({ sub: 'st1', venueId: 'v1', role: 'OWNER' })
      await socketAuthenticationMiddleware(sock, jest.fn())

      await jest.advanceTimersByTimeAsync(REVALIDATION_INTERVAL_MS * 3)

      expect(filaSuperadmin).not.toHaveBeenCalled()
      expect(sock.disconnect).not.toHaveBeenCalled()
    } finally {
      jest.useRealTimers()
    }
  })
})
