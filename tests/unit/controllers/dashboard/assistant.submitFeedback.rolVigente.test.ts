/**
 * hz:0817eb11:D6 — corregir el SQL del asistente (que se guarda para entrenarlo) sólo lo hace quien hoy es superadmin,
 * administrador o gerente; el SUPERADMIN del token se confirma en la base.
 */
import type { NextFunction, Response } from 'express'
import { prismaMock } from '@tests/__helpers__/setup'

const mockProcessFeedback = jest.fn()

jest.mock('@/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }))
jest.mock('@/services/dashboard/assistant.dashboard.service', () => ({ __esModule: true, default: {} }))
jest.mock('@/services/dashboard/chat-conversation.service', () => ({ __esModule: true, default: {} }))
jest.mock('@/services/dashboard/ai-learning.service', () => ({
  AILearningService: jest.fn().mockImplementation(() => ({ processFeedback: mockProcessFeedback })),
}))
jest.mock('@/services/dashboard/sql-validation.service', () => ({
  SqlValidationService: { validateSchema: jest.fn().mockReturnValue({ isValid: true }) },
}))
jest.mock('@/services/access/rolVigente', () => ({ esSuperadminDeLaSesion: jest.fn(), esSuperadminReal: jest.fn(), rolVigente: jest.fn() }))

import { submitFeedback } from '@/controllers/dashboard/assistant.dashboard.controller'
import { rolVigente } from '@/services/access/rolVigente'

const req = (role: string) =>
  ({
    body: { trainingDataId: 'td-1', feedbackType: 'INCORRECT', correctedSql: 'SELECT 1' },
    authContext: { userId: 'staff-1', venueId: 'venue-1', orgId: 'org-1', role },
  }) as never

const res = () => {
  const r = { status: jest.fn(), json: jest.fn() } as unknown as Response
  ;(r.status as jest.Mock).mockReturnValue(r)
  return r
}

beforeEach(() => {
  jest.clearAllMocks()
  prismaMock.chatTrainingData.findUnique.mockResolvedValue({ id: 'td-1', venueId: 'venue-1' } as never)
  jest.mocked(rolVigente).mockResolvedValue('WAITER' as never)
})

describe('corregir SQL del asistente — sólo el SUPERADMIN del token se confirma en la base', () => {
  it.each(['ADMIN', 'MANAGER'])('token %s: conserva el SQL corregido SIN consultar la base (igual que antes)', async role => {
    await submitFeedback(req(role), res(), jest.fn() as NextFunction)
    expect(rolVigente).not.toHaveBeenCalled()
    expect(mockProcessFeedback).toHaveBeenCalledWith(expect.objectContaining({ correctedSql: 'SELECT 1' }))
  })

  it.each(['SUPERADMIN', 'ADMIN', 'MANAGER'])('token SUPERADMIN y hoy es %s: CONSERVA el SQL corregido', async hoy => {
    jest.mocked(rolVigente).mockResolvedValue(hoy as never)
    await submitFeedback(req('SUPERADMIN'), res(), jest.fn() as NextFunction)
    expect(mockProcessFeedback).toHaveBeenCalledWith(expect.objectContaining({ correctedSql: 'SELECT 1' }))
  })

  it.each([['WAITER'], ['OWNER'], [null]])(
    '🔴 token SUPERADMIN y hoy es %s: el SQL corregido se descarta (y el voto sí se guarda)',
    async hoy => {
      jest.mocked(rolVigente).mockResolvedValue(hoy as never)
      await submitFeedback(req('SUPERADMIN'), res(), jest.fn() as NextFunction)
      expect(mockProcessFeedback).toHaveBeenCalledWith(expect.objectContaining({ correctedSql: undefined }))
    },
  )

  it.each(['WAITER', 'CASHIER', 'OWNER'])('token %s: se descarta como antes, sin consultar la base', async role => {
    await submitFeedback(req(role), res(), jest.fn() as NextFunction)
    expect(rolVigente).not.toHaveBeenCalled()
    expect(mockProcessFeedback).toHaveBeenCalledWith(expect.objectContaining({ correctedSql: undefined }))
  })
})
