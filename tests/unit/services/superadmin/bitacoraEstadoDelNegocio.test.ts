/**
 * Encargo 1569b9 (24-nov-2026): el SUPERADMIN cambiaba el estado de un negocio desde el montaje legado
 * (`PATCH /dashboard/superadmin/venues/:venueId/status`) y la bitácora (ActivityLog) no guardaba nada: sólo un
 * `logger.info`. Y el `POST …/suspend` legado sí escribía VENUE_SUSPENDED, pero a nombre de «system», sin quién ni motivo.
 *
 * Nuevo: todos (cambiar estado, suspender, aprobar y reactivar) guardan quién, el estado de antes y el de después, y el
 * motivo o la nota, con la forma que el DASHBOARD ya dice en palabras (`previousStatus`, `newStatus`, `reason`: la misma de
 * cuando el dueño suspende su sucursal, hz:54570a1c:D5). Sin `organizationId`: la bitácora de la organización encuentra el
 * renglón por su sucursal, y con él ya no se podía borrar una organización vacía.
 *
 * Y en el banco (24-nov) un doble clic en «Cambiar Estado» mandó dos PATCH: los dos leyeron «Activo», los dos escribieron y
 * la bitácora quedó con DOS asientos de un solo cambio. Ahora el estado se escribe sólo si el negocio sigue en el que se
 * leyó: la segunda petición encuentra que ya quedó como pedía (no escribe ni registra nada) o choca con otro (409).
 */
import { VenueStatus } from '@prisma/client'
import { logAction } from '@/services/dashboard/activity-log.service' // mockeado globalmente en setup
import { prismaMock } from '../../../__helpers__/setup'

// La pausa del cobro (hz:627e2d60:D8) tiene su propia prueba; aquí leería la sucursal otra vez y se llevaría un valor simulado.
jest.mock('@/services/billing/cobroDeSucursalSuspendida', () => ({ conciliarSinFrenar: jest.fn().mockResolvedValue(undefined) }))

import { approveVenue, changeVenueStatus, reactivateVenueByAdmin, suspendVenueByAdmin } from '@/services/dashboard/superadmin.service'
import { ConflictError } from '@/errors/AppError'
import * as superadminController from '@/controllers/dashboard/superadmin.controller'

/** Los asientos de la bitácora con esa acción. */
const asientos = (action: string) => (logAction as jest.Mock).mock.calls.map((c: any[]) => c[0]).filter((p: any) => p.action === action)

/** El único asiento con esa acción (falla si no hay exactamente uno). */
const asiento = (action: string) => {
  const llamadas = asientos(action)
  expect(llamadas).toHaveLength(1)
  return llamadas[0]
}

const negocio = (status: VenueStatus) => ({ status, name: 'Un negocio' })

beforeEach(() => {
  ;(logAction as jest.Mock).mockClear()
  prismaMock.venue.update.mockReset()
  prismaMock.venue.updateMany.mockReset().mockResolvedValue({ count: 1 } as never)
  prismaMock.venue.findUnique.mockReset()
})

describe('bitácora: el superadmin cambia el estado de un negocio (montaje legado)', () => {
  it('suspender guarda quién, de qué estado a cuál y el motivo', async () => {
    prismaMock.venue.findUnique.mockResolvedValue(negocio(VenueStatus.ACTIVE) as never)

    await changeVenueStatus('cven1', VenueStatus.SUSPENDED, 'Falta de pago', 'sa-1')

    expect(asiento('SUPERADMIN_VENUE_STATUS_UPDATED')).toEqual({
      staffId: 'sa-1',
      venueId: 'cven1',
      action: 'SUPERADMIN_VENUE_STATUS_UPDATED',
      entity: 'Venue',
      entityId: 'cven1',
      data: { previousStatus: 'ACTIVE', newStatus: 'SUSPENDED', reason: 'Falta de pago' },
    })
  })

  it('reactivar sin motivo guarda el cambio sin inventar un motivo', async () => {
    prismaMock.venue.findUnique.mockResolvedValue(negocio(VenueStatus.SUSPENDED) as never)

    await changeVenueStatus('cven1', VenueStatus.ACTIVE, undefined, 'sa-1')

    expect(asiento('SUPERADMIN_VENUE_STATUS_UPDATED').data).toEqual({ previousStatus: 'SUSPENDED', newStatus: 'ACTIVE' })
  })

  it('cerrar guarda el motivo que se escribió', async () => {
    prismaMock.venue.findUnique.mockResolvedValue(negocio(VenueStatus.ACTIVE) as never)

    await changeVenueStatus('cven1', VenueStatus.CLOSED, 'Cerró el local', 'sa-1')

    expect(asiento('SUPERADMIN_VENUE_STATUS_UPDATED').data).toEqual({
      previousStatus: 'ACTIVE',
      newStatus: 'CLOSED',
      reason: 'Cerró el local',
    })
  })

  it('una transición no permitida no cambia nada ni deja asiento', async () => {
    prismaMock.venue.findUnique.mockResolvedValue(negocio(VenueStatus.PENDING_ACTIVATION) as never)

    await expect(changeVenueStatus('cven1', VenueStatus.CLOSED, 'x', 'sa-1')).rejects.toThrow(/Cannot transition/)

    expect(prismaMock.venue.updateMany).not.toHaveBeenCalled()
    expect(asientos('SUPERADMIN_VENUE_STATUS_UPDATED')).toHaveLength(0)
  })

  it('si la escritura falla, no deja un asiento de algo que no pasó', async () => {
    prismaMock.venue.findUnique.mockResolvedValue(negocio(VenueStatus.ACTIVE) as never)
    prismaMock.venue.updateMany.mockRejectedValue(new Error('base caída') as never)

    await expect(changeVenueStatus('cven1', VenueStatus.SUSPENDED, 'x', 'sa-1')).rejects.toThrow('base caída')

    expect(asientos('SUPERADMIN_VENUE_STATUS_UPDATED')).toHaveLength(0)
  })

  it('el cambio de estado sigue escribiendo lo mismo en el negocio', async () => {
    prismaMock.venue.findUnique.mockResolvedValue(negocio(VenueStatus.ACTIVE) as never)

    await changeVenueStatus('cven1', VenueStatus.SUSPENDED, 'Falta de pago', 'sa-1')

    expect(prismaMock.venue.updateMany).toHaveBeenCalledWith({
      where: { id: 'cven1', status: 'ACTIVE' },
      data: expect.objectContaining({
        status: 'SUSPENDED',
        statusChangedBy: 'sa-1',
        suspensionReason: 'Falta de pago',
        active: false,
      }),
    })
  })
})

describe('doble clic o dos superadmins a la vez: un cambio, un asiento', () => {
  it('cambiar estado: si otra petición ya lo dejó como se pedía, no escribe ni registra otra vez', async () => {
    prismaMock.venue.findUnique
      .mockResolvedValueOnce(negocio(VenueStatus.ACTIVE) as never) // lo que leyó antes de que la otra escribiera
      .mockResolvedValueOnce({ status: VenueStatus.SUSPENDED, suspensionReason: 'Falta de pago' } as never) // cómo quedó
    prismaMock.venue.updateMany.mockResolvedValue({ count: 0 } as never)

    await expect(changeVenueStatus('cven1', VenueStatus.SUSPENDED, 'Falta de pago', 'sa-1')).resolves.toBeUndefined()

    expect(asientos('SUPERADMIN_VENUE_STATUS_UPDATED')).toHaveLength(0)
  })

  it('cambiar estado: si otra petición lo dejó en OTRO estado, contesta 409 y no registra nada', async () => {
    prismaMock.venue.findUnique
      .mockResolvedValueOnce(negocio(VenueStatus.ACTIVE) as never)
      .mockResolvedValueOnce({ status: VenueStatus.CLOSED } as never)
    prismaMock.venue.updateMany.mockResolvedValue({ count: 0 } as never)

    const error = await changeVenueStatus('cven1', VenueStatus.SUSPENDED, 'x', 'sa-1').catch(e => e)

    expect(error).toBeInstanceOf(ConflictError)
    expect(error.message).toMatch(/cambió/)
    expect(asientos('SUPERADMIN_VENUE_STATUS_UPDATED')).toHaveLength(0)
  })

  it('🔴 dos personas suspenden a la vez con motivos DISTINTOS: la segunda recibe 409, no un «listo» que perdió su motivo', async () => {
    prismaMock.venue.findUnique
      .mockResolvedValueOnce(negocio(VenueStatus.ACTIVE) as never)
      .mockResolvedValueOnce({ status: VenueStatus.SUSPENDED, suspensionReason: 'Falta de pago' } as never)
    prismaMock.venue.updateMany.mockResolvedValue({ count: 0 } as never)

    const error = await changeVenueStatus('cven1', VenueStatus.SUSPENDED, 'Lo pidió el dueño', 'sa-2').catch(e => e)

    expect(error).toBeInstanceOf(ConflictError)
    expect(asientos('SUPERADMIN_VENUE_STATUS_UPDATED')).toHaveLength(0)
  })

  it('suspender dos veces seguidas deja un solo asiento', async () => {
    prismaMock.venue.findUnique
      .mockResolvedValueOnce(negocio(VenueStatus.ACTIVE) as never)
      .mockResolvedValueOnce(negocio(VenueStatus.ACTIVE) as never)
      .mockResolvedValueOnce({ status: VenueStatus.ADMIN_SUSPENDED, suspensionReason: 'Falta de pago' } as never)
    prismaMock.venue.updateMany.mockResolvedValueOnce({ count: 1 } as never).mockResolvedValueOnce({ count: 0 } as never)

    await suspendVenueByAdmin('cven1', 'Falta de pago', 'sa-1')
    await suspendVenueByAdmin('cven1', 'Falta de pago', 'sa-1')

    expect(asientos('VENUE_SUSPENDED')).toHaveLength(1)
  })

  it('aprobar y reactivar tampoco registran dos veces', async () => {
    prismaMock.venue.findUnique
      .mockResolvedValueOnce(negocio(VenueStatus.PENDING_ACTIVATION) as never)
      .mockResolvedValueOnce({ status: VenueStatus.ACTIVE } as never)
      .mockResolvedValueOnce(negocio(VenueStatus.SUSPENDED) as never)
      .mockResolvedValueOnce({ status: VenueStatus.ACTIVE, suspensionReason: null } as never)
    prismaMock.venue.updateMany.mockResolvedValue({ count: 0 } as never)

    await approveVenue('cven1', 'sa-1')
    await reactivateVenueByAdmin('cven1', 'sa-1')

    expect(asientos('VENUE_APPROVED')).toHaveLength(0)
    expect(asientos('VENUE_REACTIVATED')).toHaveLength(0)
  })
})

describe('bitácora: el POST …/suspend legado', () => {
  it('guarda la suspensión a nombre de quien la hizo y con su motivo', async () => {
    prismaMock.venue.findUnique.mockResolvedValue(negocio(VenueStatus.ACTIVE) as never)
    const req = { params: { venueId: 'cven1' }, body: { reason: 'Falta de pago' }, authContext: { userId: 'sa-1' } } as any
    const res = { json: jest.fn() } as any
    const next = jest.fn()

    await superadminController.suspendVenue(req, res, next)

    expect(next).not.toHaveBeenCalled()
    expect(asiento('VENUE_SUSPENDED')).toEqual({
      staffId: 'sa-1',
      venueId: 'cven1',
      action: 'VENUE_SUSPENDED',
      entity: 'Venue',
      entityId: 'cven1',
      data: { previousStatus: 'ACTIVE', newStatus: 'ADMIN_SUSPENDED', reason: 'Falta de pago' },
    })
    expect(prismaMock.venue.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ statusChangedBy: 'sa-1', suspensionReason: 'Falta de pago' }) }),
    )
  })
})

describe('bitácora: aprobar y reactivar', () => {
  /** «Aprobar» desde la pantalla: el POST …/approve, con lo que se escribió en la nota. */
  const aprobar = async (body: unknown) => {
    prismaMock.venue.findUnique.mockResolvedValue(negocio(VenueStatus.PENDING_ACTIVATION) as never)
    const next = jest.fn()
    await superadminController.approveVenue(
      { params: { venueId: 'cven1' }, body, authContext: { userId: 'sa-1' } } as any,
      { json: jest.fn() } as any,
      next,
    )
    expect(next).not.toHaveBeenCalled()
    return asiento('VENUE_APPROVED')
  }

  it('🔴 aprobar guarda quién, de qué estado a cuál y la NOTA que se escribió (antes se perdía)', async () => {
    expect(await aprobar({ reason: 'Documentos completos' })).toEqual({
      staffId: 'sa-1',
      venueId: 'cven1',
      action: 'VENUE_APPROVED',
      entity: 'Venue',
      entityId: 'cven1',
      data: { previousStatus: 'PENDING_ACTIVATION', newStatus: 'ACTIVE', reason: 'Documentos completos' },
    })
  })

  it.each([
    ['sin cuerpo', undefined],
    ['cuerpo vacío', {}],
    ['nota en blanco', { reason: '   ' }],
  ])('aprobar %s funciona igual y no inventa una nota', async (_caso, body) => {
    expect((await aprobar(body)).data).toEqual({ previousStatus: 'PENDING_ACTIVATION', newStatus: 'ACTIVE' })
  })

  it('reactivar guarda VENUE_REACTIVATED a nombre de quien reactivó y de qué estado venía', async () => {
    prismaMock.venue.findUnique.mockResolvedValue(negocio(VenueStatus.ADMIN_SUSPENDED) as never)

    await reactivateVenueByAdmin('cven1', 'sa-1')

    expect(asiento('VENUE_REACTIVATED')).toEqual({
      staffId: 'sa-1',
      venueId: 'cven1',
      action: 'VENUE_REACTIVATED',
      entity: 'Venue',
      entityId: 'cven1',
      data: { previousStatus: 'ADMIN_SUSPENDED', newStatus: 'ACTIVE' },
    })
  })
})
