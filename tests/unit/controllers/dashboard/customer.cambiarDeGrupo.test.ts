/**
 * hz:2eb4740a:D14: un grupo da rebaja, así que cambiar a un cliente de grupo (meterlo, pasarlo a otro o sacarlo) pide
 * `customer-groups:update` también al EDITAR, igual que el alta. El controlador y el servicio de verdad, con la base simulada.
 */
import type { NextFunction, Request, Response } from 'express'
import { StaffRole } from '@prisma/client'
import { prismaMock } from '../../../__helpers__/setup'

const revocar = jest.fn()
const bitacora = jest.fn()
jest.mock('@/services/customer/consent.service', () => ({
  __esModule: true,
  grantMarketingConsent: jest.fn(),
  revokeMarketingConsent: (...a: unknown[]) => revocar(...a),
}))
jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: (...a: unknown[]) => bitacora(...a) }))

import { updateCustomer } from '@/controllers/dashboard/customer.dashboard.controller'
import { updateCustomer as servicio } from '@/services/dashboard/customer.dashboard.service'

const A = { id: 'cmgrupo00000000000000000a', name: 'Mayoreo' }
const B = { id: 'cmgrupo00000000000000000b', name: 'Empleados' }
const PONER = 'No tienes permiso para poner a un cliente en un grupo. Pídeselo a un gerente.'
const SACAR = 'No tienes permiso para sacar a un cliente de su grupo. Pídeselo a un gerente.'
/** Edita fichas pero no grupos: un puesto a la medida, con todo lo de un gerente menos eso. */
const SIN_GRUPOS = ['customers:read', 'customers:update', 'customer-groups:read']

const ficha = (grupo: typeof A | null) => ({
  id: 'c1',
  venueId: 'v1',
  active: true,
  firstName: 'Ana',
  email: 'ana@ejemplo.mx',
  phone: '+525512345678',
  marketingConsent: true,
  customerGroupId: grupo?.id ?? null,
  customerGroup: grupo,
})

/** La ficha está en `tiene`; quien edita manda `body`. El permiso sale de la lista guardada del puesto, con el resolvedor de verdad. */
const editar = async (tiene: typeof A | null, body: Record<string, unknown>, lista: string[] | null = SIN_GRUPOS) => {
  prismaMock.customer.findFirst.mockResolvedValue(ficha(tiene) as any)
  prismaMock.venueRolePermission.findUnique.mockResolvedValue((lista && { exactPermissions: lista }) as any)
  const queda = [A, B].find(g => g.id === body.customerGroupId) ?? null
  const { firstName = 'Ana' } = body
  prismaMock.customer.update.mockResolvedValue({ ...ficha(body.customerGroupId === undefined ? tiene : queda), firstName } as any)
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn() } as unknown as Response
  const next = jest.fn()
  const authContext = { userId: 's1', venueId: 'v1', orgId: 'o1', role: StaffRole.MANAGER }
  await updateCustomer(
    { params: { venueId: 'v1', customerId: 'c1' }, body, headers: {}, authContext } as unknown as Request,
    res,
    next as NextFunction,
  )
  return { res, next }
}
const escrito = () => (prismaMock.customer.update.mock.calls[0][0] as any).data
const nadaEscrito = () => {
  expect(prismaMock.customer.update).not.toHaveBeenCalled()
  expect(revocar).not.toHaveBeenCalled()
  expect(bitacora).not.toHaveBeenCalled()
}

beforeEach(() => {
  jest.clearAllMocks()
  prismaMock.staffVenue.findFirst.mockResolvedValue(null) // no es superadmin
  prismaMock.staff.findUnique.mockResolvedValue({ active: true } as any)
  prismaMock.staffVenue.findUnique.mockResolvedValue({
    role: StaffRole.MANAGER,
    active: true,
    permissionSetId: null,
    permissionSet: null,
  } as any)
  prismaMock.staffOrganization.findFirst.mockResolvedValue(null)
  prismaMock.customerGroup.findFirst.mockImplementation((({ where }: any) =>
    Promise.resolve([A, B].find(g => g.id === where.id) ?? null)) as any)
  prismaMock.$queryRaw.mockImplementation((() =>
    Promise.resolve([{ active: true, phone: '+525512345678', email: 'ana@ejemplo.mx' }])) as any)
  prismaMock.$transaction.mockImplementation((async (f: any) => f(prismaMock)) as any)
})

describe('🔴 D14: sin el permiso de grupos', () => {
  it.each([
    ['meterlo a un grupo', null, B.id, PONER],
    ['pasarlo a otro', A, B.id, PONER],
    ['sacarlo', A, null, SACAR],
    ['sacarlo con un vacío', A, '', SACAR],
  ])('%s: 403 con texto, y no se guarda nada (tampoco el consentimiento que venía junto)', async (_, tiene, customerGroupId, message) => {
    const { res, next } = await editar(tiene, { firstName: 'Ana María', marketingConsent: false, customerGroupId })

    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 403, code: 'PERMISSION_DENIED', message }))
    expect(res.status).not.toHaveBeenCalled()
    nadaEscrito()
  })

  it.each([
    ['el mismo grupo', A, A.id],
    ['sin grupo, como estaba', null, null],
    ['sin grupo, con un vacío', null, ''],
    ['sin mandar el campo', A, undefined],
  ])('%s: se guarda lo demás y el grupo ni se escribe', async (_, tiene, customerGroupId) => {
    const { res, next } = await editar(tiene, { firstName: 'Ana María', customerGroupId })

    expect(next).not.toHaveBeenCalled()
    expect(res.status).toHaveBeenCalledWith(200)
    expect(escrito().firstName).toBe('Ana María')
    // Lo pudo cambiar un gerente después de la lectura: reenviar el de antes no lo deshace.
    expect(escrito().customerGroupId).toBeUndefined()
    expect(bitacora.mock.calls[0][0].data).not.toHaveProperty('customerGroup')
  })

  it('quien llama al servicio sin decir si puede (POS, asistente) tampoco cambia el grupo', async () => {
    prismaMock.customer.findFirst.mockResolvedValue(ficha(null) as any)

    await expect(servicio('v1', 'c1', { customerGroupId: B.id }, 's1')).rejects.toMatchObject({ statusCode: 403, message: PONER })
    nadaEscrito()
  })
})

describe('Con el permiso de grupos', () => {
  it.each([
    ['lo mete', null, B.id, { antes: null, despues: 'Empleados' }],
    ['lo pasa a otro', A, B.id, { antes: 'Mayoreo', despues: 'Empleados' }],
    ['lo saca', A, null, { antes: 'Mayoreo', despues: null }],
    ['lo saca con un vacío', A, '', { antes: 'Mayoreo', despues: null }],
  ])('%s, y la bitácora dice de cuál a cuál', async (_, tiene, customerGroupId, customerGroup) => {
    const { res, next } = await editar(tiene, { firstName: 'Ana', customerGroupId }, null)

    expect(next).not.toHaveBeenCalled()
    expect(res.status).toHaveBeenCalledWith(200)
    expect(escrito().customerGroupId).toBe(customerGroupId || null)
    expect(bitacora).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'CUSTOMER_UPDATED', staffId: 's1', data: expect.objectContaining({ customerGroup }) }),
    )
  })
})
