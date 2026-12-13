/**
 * hz:4f44541a:D11 — SUPERADMIN «Asignar a sucursal» (`assignToVenue`).
 *
 * Antes corría con el cliente global, sin transacción: «liberar» el PIN de una ficha inactiva (UPDATE pin = null) quedaba guardado
 * aunque el upsert siguiente chocara (P2002, p. ej. otra asignación tomó ese PIN en medio) y salía un 500. Ahora libera y asigna
 * dentro de UNA transacción, con la misma red que «Dar acceso» (D8): un reintento ante choque/bloqueo mutuo, 409 si vuelve a
 * chocar y 503 si vence el plazo.
 */
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { assignToVenue } from '@/services/superadmin/staff.superadmin.service'
import AppError from '@/errors/AppError'

jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: { $transaction: jest.fn(), staff: { findUnique: jest.fn() }, staffVenue: { update: jest.fn(), upsert: jest.fn() } },
}))
jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn().mockResolvedValue(undefined) }))

const m = prisma as unknown as {
  $transaction: jest.Mock
  staff: { findUnique: jest.Mock }
  staffVenue: { update: jest.Mock; upsert: jest.Mock }
}

const tx = {
  staff: { findUnique: jest.fn() },
  venue: { findUnique: jest.fn() },
  staffOrganization: { findUnique: jest.fn() },
  staffVenue: { findFirst: jest.fn(), update: jest.fn(), upsert: jest.fn() },
}

const choqueDeLlave = () =>
  new Prisma.PrismaClientKnownRequestError('Unique constraint failed on the fields: (`venueId`,`pin`)', {
    code: 'P2002',
    clientVersion: 'test',
  })

beforeEach(() => {
  jest.clearAllMocks()
  m.$transaction.mockImplementation(async (cb: any) => cb(tx))
  m.staff.findUnique.mockResolvedValue({ id: 's1' })
  tx.staff.findUnique.mockResolvedValue({ id: 's1' })
  tx.venue.findUnique.mockResolvedValue({ id: 'v1', organizationId: 'o1', name: 'Sucursal' })
  tx.staffOrganization.findUnique.mockResolvedValue({ isActive: true })
  // el PIN lo guarda una ficha INACTIVA: se libera para reusarlo
  tx.staffVenue.findFirst.mockResolvedValue({ id: 'sv-vieja', staffId: 'otra', active: false })
  tx.staffVenue.update.mockResolvedValue({})
  tx.staffVenue.upsert.mockResolvedValue({})
})

describe('assignToVenue (SUPERADMIN) — D11', () => {
  it('libera el PIN de la ficha inactiva y asigna DENTRO de la transacción, nunca con el cliente global', async () => {
    await assignToVenue('s1', 'v1', 'WAITER' as any, '1234', 'admin-1')
    expect(m.$transaction).toHaveBeenCalledTimes(1)
    expect(tx.staffVenue.update).toHaveBeenCalledWith({ where: { id: 'sv-vieja' }, data: { pin: null } })
    expect(tx.staffVenue.upsert).toHaveBeenCalledTimes(1)
    expect(m.staffVenue.update).not.toHaveBeenCalled()
    expect(m.staffVenue.upsert).not.toHaveBeenCalled()
  })

  it('si el upsert choca (P2002), se repite todo UNA vez y termina bien', async () => {
    tx.staffVenue.upsert.mockRejectedValueOnce(choqueDeLlave())
    await expect(assignToVenue('s1', 'v1', 'WAITER' as any, '1234', 'admin-1')).resolves.toBeDefined()
    expect(m.$transaction).toHaveBeenCalledTimes(2)
  })

  it('si vuelve a chocar: 409 en español, nunca 500', async () => {
    tx.staffVenue.upsert.mockRejectedValue(choqueDeLlave())
    const err = await assignToVenue('s1', 'v1', 'WAITER' as any, '1234', 'admin-1').catch(e => e)
    expect(err).toBeInstanceOf(AppError)
    expect(err.statusCode).toBe(409)
    expect(m.$transaction).toHaveBeenCalledTimes(2)
  })

  it('un plazo vencido (P2028) no se repite: 503', async () => {
    m.$transaction.mockRejectedValueOnce(new Prisma.PrismaClientKnownRequestError('expired', { code: 'P2028', clientVersion: 'test' }))
    const err = await assignToVenue('s1', 'v1', 'WAITER' as any, '1234', 'admin-1').catch(e => e)
    expect(err.statusCode).toBe(503)
    expect(m.$transaction).toHaveBeenCalledTimes(1)
  })

  it('un error de negocio (PIN en uso por alguien activo) sale tal cual y sin repetir', async () => {
    tx.staffVenue.findFirst.mockResolvedValue({ id: 'sv-activa', staffId: 'otra', active: true })
    const err = await assignToVenue('s1', 'v1', 'WAITER' as any, '1234', 'admin-1').catch(e => e)
    expect(err.statusCode).toBe(409)
    expect(err.message).toMatch(/PIN ya está en uso/)
    expect(m.$transaction).toHaveBeenCalledTimes(1)
  })
})
