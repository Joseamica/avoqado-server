const db = { staff: { findUnique: jest.fn() }, $queryRaw: jest.fn() }
jest.mock('@/utils/prismaClient', () => ({ __esModule: true, default: db }))
const bcrypt = { compare: jest.fn() }
jest.mock('bcryptjs', () => ({ __esModule: true, default: bcrypt }))
jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))

import { authenticateForMcp, McpLoginError } from '../../../src/mcp/oauth/credentials'

beforeEach(() => {
  jest.clearAllMocks()
  db.$queryRaw.mockResolvedValue([{ fallos: 0 }])
})

const baseStaff = { id: 's1', password: 'hash', active: true, emailVerified: true, lockedUntil: null, venues: [{ venueId: 'v1' }] }

it('returns staffId on a correct password', async () => {
  db.staff.findUnique.mockResolvedValue(baseStaff)
  bcrypt.compare.mockResolvedValue(true)
  expect(await authenticateForMcp('A@x.com', 'pw')).toBe('s1')
  expect(db.staff.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { email: 'a@x.com' } }))
})

it('rejects a wrong password and counts the attempt', async () => {
  db.staff.findUnique.mockResolvedValue(baseStaff)
  bcrypt.compare.mockResolvedValue(false)
  db.$queryRaw.mockResolvedValue([{ fallos: 1 }])
  await expect(authenticateForMcp('a@x.com', 'pw')).rejects.toBeInstanceOf(McpLoginError)
  expect(db.$queryRaw).toHaveBeenCalledTimes(1) // una sola escritura, la compartida; contra Postgres la cubre `security/invitacion-intentos-de-contrasena`
})

it('rejects an unknown email without leaking which part was wrong', async () => {
  db.staff.findUnique.mockResolvedValue(null)
  await expect(authenticateForMcp('a@x.com', 'pw')).rejects.toThrow(/incorrectos/i)
})

// hz:456f47b2:D1: quien abrió su cuenta con Google no tiene contraseña; el texto es el MISMO que con un correo desconocido.
it('una cuenta sin contraseña recibe el mismo texto que un correo desconocido, con la salida de Google', async () => {
  const texto = async () => authenticateForMcp('a@x.com', 'pw').catch((e: Error) => e.message)
  db.staff.findUnique.mockResolvedValue(null)
  const desconocido = await texto()
  db.staff.findUnique.mockResolvedValue({ ...baseStaff, password: null })
  expect(await texto()).toBe(desconocido)
  expect(desconocido).toContain('Continuar con Google')
})

it('rejects a locked account', async () => {
  db.staff.findUnique.mockResolvedValue({ ...baseStaff, lockedUntil: new Date(Date.now() + 60000) })
  await expect(authenticateForMcp('a@x.com', 'pw')).rejects.toThrow(/bloqueada/i)
})

it('el quinto fallo bloquea y lo dice con el texto de esta página', async () => {
  db.staff.findUnique.mockResolvedValue(baseStaff)
  bcrypt.compare.mockResolvedValue(false)
  db.$queryRaw.mockResolvedValue([{ fallos: 5 }])
  await expect(authenticateForMcp('a@x.com', 'pw')).rejects.toThrow(
    'Tu cuenta está bloqueada por demasiados intentos. Vuelve a intentarlo en máximo una hora.',
  )
})

it('rejects an unverified account', async () => {
  db.staff.findUnique.mockResolvedValue({ ...baseStaff, emailVerified: false })
  bcrypt.compare.mockResolvedValue(true)
  await expect(authenticateForMcp('a@x.com', 'pw')).rejects.toThrow(/Verifica tu correo/i)
})
