/**
 * hz:2eb4740a:D14: el grupo da rebaja, así que dar de alta a alguien dentro de uno pide lo mismo que meterlo después
 * (`customer-groups:update`). La usan las dos rutas del alta: la del panel y la del POS (`/mobile`).
 */
import type { NextFunction, Request, Response } from 'express'
import { StaffRole } from '@prisma/client'
import { prismaMock } from '../../../__helpers__/setup'

const mockCreate = jest.fn()
jest.mock('@/services/dashboard/customer.dashboard.service', () => ({ createCustomer: (...a: unknown[]) => mockCreate(...a) }))

import { createCustomer } from '@/controllers/dashboard/customer.dashboard.controller'

const GRUPO = 'cmgrupo000000000000000001'
const ANA = { firstName: 'Ana', phone: '5512345678' }

/** El permiso se decide con el resolvedor de verdad: el puesto de la persona en la sucursal y la lista guardada del puesto. */
const alta = async (role: StaffRole, body: Record<string, unknown>, listaDelPuesto?: string[]) => {
  prismaMock.staffVenue.findFirst.mockResolvedValue(null) // no es superadmin
  prismaMock.staff.findUnique.mockResolvedValue({ active: true } as any)
  prismaMock.staffVenue.findUnique.mockResolvedValue({ role, active: true, permissionSetId: null, permissionSet: null } as any)
  prismaMock.staffOrganization.findFirst.mockResolvedValue(null)
  prismaMock.venueRolePermission.findUnique.mockResolvedValue((listaDelPuesto ? { exactPermissions: listaDelPuesto } : null) as any)
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn() } as unknown as Response
  const next = jest.fn()
  const req = { params: { venueId: 'v1' }, body, headers: {}, authContext: { userId: 's1', venueId: 'v1', orgId: 'o1', role } }
  await createCustomer(req as unknown as Request, res, next as NextFunction)
  return { res, next }
}

beforeEach(() => {
  jest.clearAllMocks()
  mockCreate.mockResolvedValue({ id: 'c1', firstName: 'Ana' })
})

describe('🔴 D14: alta de un cliente dentro de un grupo', () => {
  it.each([StaffRole.HOST, StaffRole.WAITER, StaffRole.CASHIER])('%s: 403 con texto y no se crea a nadie', async role => {
    const { res, next } = await alta(role, { ...ANA, customerGroupId: GRUPO })

    expect(next).toHaveBeenCalledWith(
      expect.objectContaining({
        statusCode: 403,
        message: 'No tienes permiso para poner a un cliente en un grupo. Pídeselo a un gerente.',
      }),
    )
    expect(mockCreate).not.toHaveBeenCalled()
    expect(res.status).not.toHaveBeenCalled()
  })

  it('un gerente: se crea en su grupo, como siempre', async () => {
    const { res, next } = await alta(StaffRole.MANAGER, { ...ANA, customerGroupId: GRUPO })

    expect(next).not.toHaveBeenCalled()
    expect(mockCreate).toHaveBeenCalledWith('v1', { ...ANA, customerGroupId: GRUPO }, 's1')
    expect(res.status).toHaveBeenCalledWith(201)
  })

  it('manda lo que el dueño guardó para el puesto, no el puesto', async () => {
    await alta(StaffRole.CASHIER, { ...ANA, customerGroupId: GRUPO }, ['customers:create', 'customer-groups:update'])
    expect(mockCreate).toHaveBeenCalledTimes(1)

    const { next } = await alta(StaffRole.MANAGER, { ...ANA, customerGroupId: GRUPO }, ['customers:create', 'customers:update'])
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 403 }))
    expect(mockCreate).toHaveBeenCalledTimes(1)
  })
})

describe('Sin grupo, el alta sigue igual', () => {
  it.each([StaffRole.HOST, StaffRole.WAITER, StaffRole.CASHIER])('%s da de alta, y no se lee ningún permiso de más', async role => {
    for (const body of [ANA, { ...ANA, customerGroupId: null }]) {
      const { res, next } = await alta(role, body)
      expect(next).not.toHaveBeenCalled()
      expect(mockCreate).toHaveBeenLastCalledWith('v1', body, 's1')
      expect(res.status).toHaveBeenCalledWith(201)
    }
    expect(prismaMock.staffVenue.findUnique).not.toHaveBeenCalled()
  })
})
