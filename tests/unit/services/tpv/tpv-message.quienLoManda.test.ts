/**
 * hz:1ec664cb:D1 — la terminal enseña «De: …» en cada mensaje. El SERVIDOR leía a la persona de `req.user`, que no existe, y todos
 * salían «De: Admin», también guardados.
 */
import express, { type NextFunction, type Request, type Response } from 'express'
import request from 'supertest'

import { prismaMock } from '@tests/__helpers__/setup'

jest.mock('@/middlewares/authenticateToken.middleware', () => ({
  authenticateTokenMiddleware: (req: Request, _res: Response, next: NextFunction) => {
    ;(req as any).authContext = { userId: 'staff-lupita', orgId: 'org-a', venueId: 'v1', role: 'OWNER' }
    next()
  },
}))
jest.mock('@/communication/sockets', () => ({ __esModule: true, default: {}, broadcastTpvMessage: jest.fn() }))

import { broadcastTpvMessage } from '@/communication/sockets'
import { createMessage } from '@/controllers/dashboard/tpv-message.dashboard.controller'
import organizationDashboardRoutes from '@/routes/dashboard/organizationDashboard.routes'
import { nombreDeQuienManda } from '@/services/tpv/tpv-message.service'

// El simulador compartido no trae estas dos tablas.
const tpvMessage = { create: jest.fn(), findUnique: jest.fn() }
Object.assign(prismaMock, { tpvMessage, tpvMessageDelivery: { createMany: jest.fn() } })

const MENSAJE = { type: 'ANNOUNCEMENT', title: 'Junta', body: 'A las 5', targetType: 'ALL_TERMINALS' }

beforeEach(() => {
  prismaMock.staff.findUnique.mockResolvedValue({ firstName: 'Lupita', lastName: 'Ramos' } as any)
  prismaMock.terminal.findMany.mockResolvedValue([{ id: 't1' }] as any)
  prismaMock.$transaction.mockImplementation(async (fn: any) => fn(prismaMock))
  tpvMessage.create.mockImplementation(async ({ data }: any) => ({ id: 'm1', ...data }))
  tpvMessage.findUnique.mockResolvedValue({ id: 'm1', deliveries: [{}] })
})

const guardados = () => tpvMessage.create.mock.calls.map(([a]: any) => [a.data.venueId, a.data.createdBy, a.data.createdByName])

it('desde el panel de la sucursal, el mensaje se guarda con quien lo mandó', async () => {
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn() } as any
  const next = jest.fn()
  await createMessage(
    { params: { venueId: 'v1' }, body: MENSAJE, authContext: { userId: 'staff-lupita', venueId: 'v1' } } as any,
    res,
    next,
  )

  expect(next).not.toHaveBeenCalled()
  expect(guardados()).toEqual([['v1', 'staff-lupita', 'Lupita Ramos']])
  expect(broadcastTpvMessage).toHaveBeenCalledTimes(1)
})

it('desde la organización, todas las sucursales lo reciben con ese nombre y la persona se lee una sola vez', async () => {
  prismaMock.staffOrganization.findFirst.mockResolvedValue({ role: 'OWNER', isActive: true } as any)
  prismaMock.staffOrganization.findUnique.mockResolvedValue({ role: 'OWNER', isActive: true } as any)
  prismaMock.venue.findMany.mockResolvedValue([
    { id: 'v1', name: 'Centro' },
    { id: 'v2', name: 'Norte' },
  ] as any)
  const app = express().use(express.json()).use('/o', organizationDashboardRoutes)

  const r = await request(app).post('/o/org-a/messages/broadcast').send(MENSAJE)

  expect(r.status).toBe(201)
  expect(guardados()).toEqual([
    ['v1', 'staff-lupita', 'Lupita Ramos'],
    ['v2', 'staff-lupita', 'Lupita Ramos'],
  ])
  const lecturasDelNombre = prismaMock.staff.findUnique.mock.calls.filter(([a]: any) => a.select?.firstName)
  expect(lecturasDelNombre).toHaveLength(1)
})

it.each([
  ['sin apellido', { firstName: 'Lupita', lastName: '' }, 'Lupita'],
  ['ficha con espacios', { firstName: ' Lupita ', lastName: ' Ramos ' }, 'Lupita Ramos'],
  ['sin nombre escrito', { firstName: '', lastName: '' }, 'Admin'],
  ['ficha que no existe', null, 'Admin'],
])('nombre de quien manda · %s', async (_caso, ficha, esperado) => {
  prismaMock.staff.findUnique.mockResolvedValue(ficha as any)
  await expect(nombreDeQuienManda('staff-lupita')).resolves.toBe(esperado)
})

it('sin sesión de una persona, «Admin» sin buscar a nadie', async () => {
  await expect(nombreDeQuienManda(undefined)).resolves.toBe('Admin')
  expect(prismaMock.staff.findUnique).not.toHaveBeenCalled()
})
