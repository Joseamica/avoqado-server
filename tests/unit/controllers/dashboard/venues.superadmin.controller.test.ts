/**
 * IVA por producto, plan 4 · ola 2 (C): el traslado que pierde la carrera (409 IVA_NEGOCIO_CAMBIO_DE_ORGANIZACION de la
 * relectura) es un rechazo esperado: va a `next` tal cual y NO se registra como `error` (dispara alertas en Better Stack).
 * Lo inesperado sigue registrándose como `error`.
 */
import type { NextFunction, Request, Response } from 'express'

import logger from '@/config/logger'
import { transferVenue } from '@/controllers/dashboard/venues.superadmin.controller'
import { negocioCambioDeOrganizacionError } from '@/services/fiscal/exclusionContable'
import { logAction } from '@/services/dashboard/activity-log.service'
import { sedeConPagoAlPersonalError } from '@/services/dashboard/staffPay/participacion'
import { exigirConfirmacionDePosiciones } from '@/services/shared/candadoDePosiciones'
import { prismaMock } from '@tests/__helpers__/setup'

// El candado de posiciones tiene su propia integración (`candadoDePosiciones`); aquí sólo importa qué intento se publica.
jest.mock('@/services/shared/candadoDePosiciones', () => ({
  ...jest.requireActual('@/services/shared/candadoDePosiciones'),
  tomarCandado: jest.fn(),
  cuentasDeLaOrganizacion: jest.fn().mockResolvedValue({}),
  exigirConfirmacionDePosiciones: jest.fn(),
}))

const req = { params: { venueId: 'v1' }, body: { targetOrganizationId: 'org-b' }, authContext: { userId: 's1' } } as unknown as Request
const res = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() } as unknown as Response

beforeEach(() => {
  prismaMock.venue.findUnique.mockResolvedValue({ id: 'v1', name: 'Negocio', organizationId: 'org-a', organization: { name: 'A' } })
  prismaMock.organization.findUnique.mockResolvedValue({ id: 'org-b', name: 'B' })
})

describe('transferVenue — qué se registra cuando falla', () => {
  it('el 409 de la relectura (otro traslado ganó) va a next y no se registra como error', async () => {
    const perdio = negocioCambioDeOrganizacionError()
    prismaMock.$transaction.mockRejectedValueOnce(perdio)
    const next = jest.fn() as NextFunction

    await transferVenue(req, res, next)

    expect(next).toHaveBeenCalledWith(perdio)
    expect(logger.error).not.toHaveBeenCalled()
    expect(logger.warn).toHaveBeenCalledWith(
      '[VENUES_SUPERADMIN] Transfer rejected',
      expect.objectContaining({ venueId: 'v1', code: 'IVA_NEGOCIO_CAMBIO_DE_ORGANIZACION' }),
    )
  })

  it('B9: una sede con historial de pago al personal es un 409 esperado: va a next con su código y no se registra como error', async () => {
    const conHistoria = sedeConPagoAlPersonalError('trasladar')
    prismaMock.$transaction.mockRejectedValueOnce(conHistoria)
    const next = jest.fn() as NextFunction

    await transferVenue(req, res, next)

    expect(next).toHaveBeenCalledWith(conHistoria)
    expect(conHistoria).toMatchObject({ statusCode: 409, code: 'SEDE_CON_PAGO_AL_PERSONAL' })
    expect(logger.error).not.toHaveBeenCalled()
    expect(logger.warn).toHaveBeenCalledWith(
      '[VENUES_SUPERADMIN] Transfer rejected',
      expect.objectContaining({ venueId: 'v1', code: 'SEDE_CON_PAGO_AL_PERSONAL' }),
    )
  })

  it('un error inesperado sí se registra como error y va a next tal cual', async () => {
    const caida = new Error('base caída')
    prismaMock.$transaction.mockRejectedValueOnce(caida)
    const next = jest.fn() as NextFunction

    await transferVenue(req, res, next)

    expect(next).toHaveBeenCalledWith(caida)
    expect(logger.error).toHaveBeenCalledWith('[VENUES_SUPERADMIN] Error transferring venue', { error: caida })
  })
})

describe('transferVenue — un bloqueo mutuo (40P01) repite la transacción completa (hz:f5c19a81:D1)', () => {
  it('[repetirNoDuplica:transferVenue] la bitácora y la respuesta salen UNA vez, con lo del intento GANADOR', async () => {
    prismaMock.$queryRaw.mockImplementation(async (sql: { sql?: string } | readonly string[]) => {
      const texto = 'sql' in sql ? String(sql.sql) : (sql as readonly string[]).join('?')
      if (texto.includes('lock_timeout')) return [{ previo: '0' }]
      if (texto.includes('"Venue"')) return [{ organizationId: 'org-a' }]
      return []
    })
    const cambio = { slot: 'PRIMARY', from: 'c1', to: 'c2', rate: 'KEEP', pricingId: null, inheritingTerminals: 0 } as const
    jest.mocked(exigirConfirmacionDePosiciones).mockResolvedValueOnce([cambio]).mockResolvedValueOnce([])
    prismaMock.venuePaymentConfig.findUnique.mockResolvedValue(null)
    prismaMock.documentRequestVenueLink.findFirst.mockResolvedValue(null)
    prismaMock.staffVenue.findMany.mockResolvedValueOnce([{ staffId: 's2' }, { staffId: 's3' }]).mockResolvedValueOnce([{ staffId: 's2' }])
    prismaMock.staffOrganization.findFirst.mockResolvedValue({ id: 'duena-del-destino' })
    // Canceladas y movidas, en ese orden: el primer intento encontró más que el segundo.
    for (const count of [4, 5, 0, 1]) prismaMock.invitation.updateMany.mockResolvedValueOnce({ count })
    prismaMock.organization.findUniqueOrThrow.mockResolvedValue({ ivaMixtoAlgunaVez: false })
    prismaMock.$transaction.mockImplementationOnce(async (cuerpo: (tx: unknown) => Promise<unknown>) => {
      await cuerpo(prismaMock)
      throw Object.assign(new Error('deadlock detected'), { code: '40P01' })
    })
    const next = jest.fn() as NextFunction

    await transferVenue(req, res, next)

    expect(next).not.toHaveBeenCalled()
    expect(prismaMock.$transaction).toHaveBeenCalledTimes(2)
    expect(logAction).toHaveBeenCalledTimes(1)
    expect(logAction).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'VENUE_TRANSFERRED',
        data: expect.objectContaining({ positionChanges: [], staffMembersUpdated: 1, invitationsRevoked: 0, invitationsMoved: 1 }),
      }),
    )
    expect(res.json).toHaveBeenCalledTimes(1)
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true, staffMembersUpdated: 1 }))
  })
})
