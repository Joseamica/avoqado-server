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
import { esSuperadminDeLaSesion } from '@/services/access/rolVigente'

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
  jest.mocked(esSuperadminDeLaSesion).mockResolvedValue(false)
})

describe('corregir SQL del asistente — quién puede', () => {
  it('ADMIN (rol del token que no es SUPERADMIN): conserva el SQL corregido', async () => {
    await submitFeedback(req('ADMIN'), res(), jest.fn() as NextFunction)
    expect(mockProcessFeedback).toHaveBeenCalledWith(expect.objectContaining({ correctedSql: 'SELECT 1' }))
  })

  it('SUPERADMIN confirmado en la base: conserva el SQL corregido', async () => {
    jest.mocked(esSuperadminDeLaSesion).mockResolvedValue(true)
    await submitFeedback(req('SUPERADMIN'), res(), jest.fn() as NextFunction)
    expect(mockProcessFeedback).toHaveBeenCalledWith(expect.objectContaining({ correctedSql: 'SELECT 1' }))
  })

  it('🔴 el token dice SUPERADMIN y la base ya no: el SQL corregido se descarta', async () => {
    await submitFeedback(req('SUPERADMIN'), res(), jest.fn() as NextFunction)
    expect(mockProcessFeedback).toHaveBeenCalledWith(expect.objectContaining({ correctedSql: undefined }))
  })

  it('mesero: el SQL corregido se descarta', async () => {
    await submitFeedback(req('WAITER'), res(), jest.fn() as NextFunction)
    expect(mockProcessFeedback).toHaveBeenCalledWith(expect.objectContaining({ correctedSql: undefined }))
  })
})
