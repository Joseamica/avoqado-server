import type { NextFunction, Request, Response } from 'express'
import { activate, adjustEndDate, deactivate, grantTrial, venue } from '@/controllers/superadmin/subscription.controller'
import * as subscriptionService from '@/services/superadmin/subscription.service'
import { MASTER_ADMIN_PRINCIPAL_ID } from '@/lib/authPrincipals'

jest.mock('@/services/superadmin/subscription.service', () => ({
  activateVenuePlan: jest.fn(),
  deactivateVenuePlan: jest.fn(),
  grantVenuePlanTrial: jest.fn(),
  adjustVenuePlanEndDate: jest.fn(),
  getSubscriptionOverview: jest.fn(),
  getSubscriptionsForSuperadmin: jest.fn(),
  getVenueSubscription: jest.fn(),
}))

function request(body: Record<string, unknown> = {}): Request {
  return {
    params: { venueId: 'venue-1' },
    body,
    authContext: { userId: MASTER_ADMIN_PRINCIPAL_ID },
  } as unknown as Request
}

function response(): Response {
  const res = { json: jest.fn() } as unknown as Response
  ;(res.json as jest.Mock).mockReturnValue(res)
  return res
}

describe('superadmin subscription mutation controller', () => {
  const next = jest.fn() as unknown as NextFunction
  const result = { venueId: 'venue-1', state: 'active' }

  beforeEach(() => {
    jest.clearAllMocks()
  })

  it.each([
    {
      handler: activate,
      body: {},
      service: subscriptionService.activateVenuePlan as jest.Mock,
      expected: ['venue-1', MASTER_ADMIN_PRINCIPAL_ID],
    },
    {
      handler: deactivate,
      body: {},
      service: subscriptionService.deactivateVenuePlan as jest.Mock,
      expected: ['venue-1', MASTER_ADMIN_PRINCIPAL_ID],
    },
    {
      handler: grantTrial,
      body: { days: 14 },
      service: subscriptionService.grantVenuePlanTrial as jest.Mock,
      expected: ['venue-1', 14, MASTER_ADMIN_PRINCIPAL_ID],
    },
    {
      handler: adjustEndDate,
      body: { deltaDays: -7 },
      service: subscriptionService.adjustVenuePlanEndDate as jest.Mock,
      expected: ['venue-1', -7, MASTER_ADMIN_PRINCIPAL_ID],
    },
  ])('delegates $handler.name to the audited service with authContext.userId', async ({ handler, body, service, expected }) => {
    service.mockResolvedValue(result)
    const res = response()

    await handler(request(body), res, next)

    expect(service).toHaveBeenCalledWith(...expected)
    expect(res.json).toHaveBeenCalledWith({ success: true, data: result })
    expect(next).not.toHaveBeenCalled()
  })

  it('does not send a success response when the atomic service rejects', async () => {
    const error = new Error('audit unavailable')
    ;(subscriptionService.activateVenuePlan as jest.Mock).mockRejectedValue(error)
    const res = response()

    await activate(request(), res, next)

    expect(next).toHaveBeenCalledWith(error)
    expect(res.json).not.toHaveBeenCalled()
  })
})

// «Corregir fin» del SUPERADMIN vuelve a leer SU negocio por id exacto: buscarlo por nombre lo deja fuera si hay más de 200 parecidos.
describe('superadmin: un negocio de «Suscripciones» por su id (Codex código r4 H5)', () => {
  const next = jest.fn() as unknown as NextFunction
  const leer = subscriptionService.getVenueSubscription as jest.Mock

  beforeEach(() => jest.clearAllMocks())

  it('contesta su fila, la misma que la lista', async () => {
    leer.mockResolvedValue({ venueId: 'venue-1', state: 'trial' })
    const res = response()
    await venue(request(), res, next)
    expect(leer).toHaveBeenCalledWith('venue-1')
    expect(res.json).toHaveBeenCalledWith({ success: true, data: { venueId: 'venue-1', state: 'trial' } })
  })

  it('una sucursal que no existe es 404, no una fila vacía', async () => {
    leer.mockResolvedValue(null)
    const res = response()
    await venue(request(), res, next)
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 404 }))
    expect(res.json).not.toHaveBeenCalled()
  })
})
