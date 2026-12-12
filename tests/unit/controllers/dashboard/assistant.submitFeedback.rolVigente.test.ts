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

describe('corregir SQL del asistente — quién puede, según el puesto de HOY', () => {
  it.each(['ADMIN', 'MANAGER', 'SUPERADMIN'])('puesto vigente %s: conserva el SQL corregido', async role => {
    jest.mocked(rolVigente).mockResolvedValue(role as never)
    await submitFeedback(req(role), res(), jest.fn() as NextFunction)
    expect(mockProcessFeedback).toHaveBeenCalledWith(expect.objectContaining({ correctedSql: 'SELECT 1' }))
  })

  it('el token dice SUPERADMIN y hoy es ADMIN (lo pasaron de puesto): CONSERVA el SQL corregido', async () => {
    jest.mocked(rolVigente).mockResolvedValue('ADMIN' as never)
    await submitFeedback(req('SUPERADMIN'), res(), jest.fn() as NextFunction)
    expect(mockProcessFeedback).toHaveBeenCalledWith(expect.objectContaining({ correctedSql: 'SELECT 1' }))
  })

  it('🔴 el token dice SUPERADMIN y hoy es mesero: el SQL corregido se descarta', async () => {
    jest.mocked(rolVigente).mockResolvedValue('WAITER' as never)
    await submitFeedback(req('SUPERADMIN'), res(), jest.fn() as NextFunction)
    expect(mockProcessFeedback).toHaveBeenCalledWith(expect.objectContaining({ correctedSql: undefined }))
  })

  it('🔴 el token dice ADMIN y hoy es mesero (también se corta): el SQL corregido se descarta', async () => {
    jest.mocked(rolVigente).mockResolvedValue('WAITER' as never)
    await submitFeedback(req('ADMIN'), res(), jest.fn() as NextFunction)
    expect(mockProcessFeedback).toHaveBeenCalledWith(expect.objectContaining({ correctedSql: undefined }))
  })

  it('🔴 la persona ya no tiene acceso a la sucursal: 403 y no se guarda nada del feedback', async () => {
    jest.mocked(rolVigente).mockResolvedValue(null)
    const next = jest.fn() as NextFunction
    await submitFeedback(req('ADMIN'), res(), next)
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 403 }))
    expect(mockProcessFeedback).not.toHaveBeenCalled()
  })
})
