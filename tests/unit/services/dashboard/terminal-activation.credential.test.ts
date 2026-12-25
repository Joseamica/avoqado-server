import prisma from '@/utils/prismaClient'
import { activateTerminal, generateActivationCode } from '@/services/dashboard/terminal-activation.service'
import { createHash } from 'crypto'

jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    terminal: { findFirst: jest.fn(), update: jest.fn(), updateMany: jest.fn() },
  },
}))
jest.mock('@/communication/sockets', () => ({ broadcastSuperadminTerminalUpdate: jest.fn() }))
const db = prisma as any
const terminal = {
  id: 't1',
  serialNumber: 'AVQD-123',
  status: 'INACTIVE',
  activatedAt: null,
  activationAttempts: 0,
  activationCode: 'ABC123',
  activationCodeExpiry: new Date(Date.now() + 60_000),
  venueId: 'v1',
  venue: { id: 'v1', name: 'FULLTEST-venue', slug: 'fulltest-venue' },
}
beforeEach(() => {
  jest.clearAllMocks()
  db.terminal.findFirst.mockResolvedValue(terminal)
})
it('consumes the code once even when two requests read it concurrently', async () => {
  db.terminal.updateMany.mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 })
  const results = await Promise.allSettled([activateTerminal('AVQD-123', 'ABC123'), activateTerminal('AVQD-123', 'ABC123')])
  expect(results.filter(r => r.status === 'fulfilled').length).toBe(1)
  expect(results.filter(r => r.status === 'rejected').length).toBe(1)
  expect(db.terminal.update).not.toHaveBeenCalled()
  expect(db.terminal.updateMany).toHaveBeenCalledWith(
    expect.objectContaining({
      where: expect.objectContaining({
        id: 't1',
        venueId: 'v1',
        activationCode: 'ABC123',
        activatedAt: null,
        status: 'INACTIVE',
      }),
    }),
  )
  const success = results.find(r => r.status === 'fulfilled') as PromiseFulfilledResult<any>
  expect(success.value.commandToken).toMatch(/^[a-f0-9]{64}$/)
  expect(db.terminal.updateMany.mock.calls[0][0].data.commandTokenHash).toBe(
    createHash('sha256').update(success.value.commandToken).digest('hex'),
  )
})
it('does not issue a secret from the public already-activated path', async () => {
  db.terminal.findFirst.mockResolvedValue({ ...terminal, status: 'ACTIVE', activatedAt: new Date() })
  expect(await activateTerminal('AVQD-123', 'anything')).not.toHaveProperty('commandToken')
  expect(db.terminal.updateMany).not.toHaveBeenCalled()
})
it('🔴 the public already-activated path (app reinstall, no code) never takes a terminal out of MAINTENANCE', async () => {
  // Sólo el dueño la saca de mantenimiento (EXIT_MAINTENANCE). Antes, cualquiera con el serial impreso la dejaba ACTIVA.
  db.terminal.findFirst.mockResolvedValue({ ...terminal, status: 'MAINTENANCE', activatedAt: new Date() })
  expect(await activateTerminal('AVQD-123', 'ZZZ999')).toMatchObject({ terminalId: 't1', venueId: 'v1' })
  expect(db.terminal.update).not.toHaveBeenCalled()
  expect(db.terminal.updateMany).not.toHaveBeenCalled()
})
it('🔴 the INACTIVE → ACTIVE re-sync only writes if the row is still INACTIVE (an owner MAINTENANCE saved meanwhile wins)', async () => {
  // Codex r1 P2: leer INACTIVE, el dueño guarda MAINTENANCE, y un update sólo por id lo pisaba con ACTIVE.
  db.terminal.findFirst.mockResolvedValue({ ...terminal, status: 'INACTIVE', activatedAt: new Date() })
  db.terminal.updateMany.mockResolvedValue({ count: 0 })
  expect(await activateTerminal('AVQD-123', 'ZZZ999')).toMatchObject({ terminalId: 't1' })
  expect(db.terminal.update).not.toHaveBeenCalled()
  expect(db.terminal.updateMany).toHaveBeenCalledWith({ where: { id: 't1', status: 'INACTIVE' }, data: { status: 'ACTIVE' } })
})
it('D32: el código de activación vence a los 7 días exactos, también cruzando el cambio de horario', async () => {
  // Con setDate en America/Los_Angeles, cruzar el fin del horario de verano agregaba una hora.
  jest.useFakeTimers({ now: new Date('2026-10-30T18:00:00.000Z'), doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] })
  try {
    db.terminal.findFirst.mockResolvedValue({ ...terminal, activationCode: null, activationCodeExpiry: null })
    db.terminal.update.mockResolvedValue({})
    const r = await generateActivationCode('t1', 'staff-1')
    expect(db.terminal.update.mock.calls[0][0].data.activationCodeExpiry.toISOString()).toBe('2026-11-06T18:00:00.000Z')
    expect(r.expiresAt).toBe('2026-11-06T18:00:00.000Z')
  } finally {
    jest.useRealTimers()
  }
})

describe('pedir el código otra vez no mata el que ya se mandó (hz:710814b0:D7)', () => {
  const DIA = 24 * 60 * 60 * 1000
  const pedir = async (cambios: object) => {
    db.terminal.findFirst.mockResolvedValue({ ...terminal, ...cambios })
    db.terminal.update.mockResolvedValue({})
    const r = await generateActivationCode('t1', 'staff-1', { venueId: 'v1' })
    // Lo que se enseña es lo que quedó guardado.
    expect(db.terminal.update.mock.calls[0][0].data).toMatchObject({
      activationCode: r.activationCode,
      activationCodeExpiry: new Date(r.expiresAt),
      activationAttempts: 0,
    })
    return r
  }

  it('vigente (el del correo dura 30 días): enseña el mismo, con su misma fecha', async () => {
    const vence = new Date(Date.now() + 25 * DIA)
    const r = await pedir({ activationCodeExpiry: vence })
    expect(r).toMatchObject({ activationCode: 'ABC123', expiresAt: vence.toISOString() })
    expect(Math.round(r.expiresIn / 86_400)).toBe(25)
  })

  it('vigente pero por vencer: el mismo, y vuelve a durar 7 días', async () => {
    const r = await pedir({ activationCodeExpiry: new Date(Date.now() + 60_000), activationAttempts: 4 })
    expect(r).toMatchObject({ activationCode: 'ABC123', expiresIn: 7 * 86_400 })
  })

  it.each([
    ['vencido', { activationCodeExpiry: new Date(Date.now() - 1000) }],
    ['terminal trabada por 5 intentos', { activationAttempts: 5 }],
    ['sin código', { activationCode: null, activationCodeExpiry: null }],
  ])('%s: uno nuevo, de 7 días', async (_, cambios) => {
    const r = await pedir(cambios)
    expect(r.activationCode).toMatch(/^[A-Z0-9]{6}$/)
    expect(r.activationCode).not.toBe('ABC123')
    expect(r.expiresIn).toBe(7 * 86_400)
  })

  it('«Regenerar código» del SUPERADMIN (sin negocio en la ruta) siempre da uno nuevo, aunque haya uno vigente', async () => {
    db.terminal.findFirst.mockResolvedValue({ ...terminal, activationCodeExpiry: new Date(Date.now() + 25 * DIA) })
    db.terminal.update.mockResolvedValue({})
    const r = await generateActivationCode('t1', 'staff-1')
    expect(r.activationCode).not.toBe('ABC123')
    expect(r.expiresIn).toBe(7 * 86_400)
  })
})

it.each([
  ['el DASHBOARD', { venueId: 'v1' }],
  ['el SUPERADMIN', undefined],
])('una terminal retirada no recibe código desde %s: la terminal lo rechazaría (hz:7d798c6d:D2)', async (_, ambito) => {
  db.terminal.findFirst.mockResolvedValue({ ...terminal, status: 'RETIRED' })
  await expect(generateActivationCode('t1', 'staff-1', ambito)).rejects.toMatchObject({
    statusCode: 400,
    message: 'Esta terminal está retirada y ya no se puede activar. Si la vas a volver a usar, escríbenos a soporte.',
  })
  expect(db.terminal.update).not.toHaveBeenCalled()
})
