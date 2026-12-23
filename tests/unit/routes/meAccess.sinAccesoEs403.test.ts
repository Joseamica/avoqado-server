/**
 * GET /api/v1/me/access de una sucursal ajena (p. ej. la de la cuenta anterior que el panel recordaba) contesta 403, y la de una
 * sucursal que no existe 404, en español y sin ids; antes, 500 (hz:e2ddd08c:D2).
 *
 * Se traduce SÓLO en esta ruta: `getUserAccess` sigue lanzando su Error simple porque ~30 llamadores (cola sin red, turno de la TPV,
 * merma, MCP…) deciden reintentos por ese tipo (Codex r1 y r2).
 */
import { NextFunction, Request, Response } from 'express'

jest.mock('@/services/access/access.service', () => ({
  __esModule: true,
  getUserAccess: jest.fn(),
  createAccessCache: jest.fn(() => new Map()),
}))

import { getUserAccess } from '@/services/access/access.service'
import meRouter from '@/routes/me.routes'

const meAccess = (meRouter as any).stack.find((l: any) => l.route?.path === '/access').route.stack.at(-1).handle

async function errorDe(lanzado: unknown) {
  ;(getUserAccess as jest.Mock).mockRejectedValue(lanzado)
  const next = jest.fn()
  const req = { authContext: { userId: 'user_1', venueId: 'venue_token' }, query: { venueId: 'venue_ajena' } } as unknown as Request
  const res = { json: jest.fn() } as unknown as Response
  await meAccess(req, res, next as NextFunction)
  return next.mock.calls[0]?.[0]
}

describe('GET /me/access sin acceso a la sucursal', () => {
  it('sucursal ajena → 403 en español, sin ids', async () => {
    const e = await errorDe(new Error('User user_1 has no access to venue venue_ajena'))
    expect(e).toMatchObject({ statusCode: 403, code: 'VENUE_ACCESS_DENIED', message: 'No tienes acceso a esta sucursal.' })
  })

  it('sucursal que no existe → 404 en español, sin ids', async () => {
    const e = await errorDe(new Error('Venue venue_ajena not found'))
    expect(e).toMatchObject({ statusCode: 404, code: 'VENUE_NOT_FOUND', message: 'Esta sucursal no existe.' })
  })

  it('un id con espacios (copiado a mano) también → 404, no 500 (Codex r3)', async () => {
    const e = await errorDe(new Error('Venue venue ajena  not found'))
    expect(e).toMatchObject({ statusCode: 404, code: 'VENUE_NOT_FOUND' })
  })

  it('cualquier otro error pasa igual que antes', async () => {
    const otro = new Error('connection reset')
    expect(await errorDe(otro)).toBe(otro)
  })
})
