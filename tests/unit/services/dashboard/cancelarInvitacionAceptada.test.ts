// hz:77148fd2:D1 (Codex r3 #3): cancelar mientras la persona acepta. La lectura veía PENDING, la aceptación guardaba primero
// y la cancelación pisaba ACCEPTED con REVOKED: el panel decía «Invitación cancelada» y la persona conservaba el acceso.
jest.mock('@/services/email.service', () => ({ __esModule: true, default: {} }))
import prisma from '@/utils/prismaClient'
import { cancelInvitation } from '@/services/dashboard/team.dashboard.service'
import { ConflictError } from '@/errors/AppError'

const p = prisma as any

beforeEach(() => {
  jest.clearAllMocks()
  p.invitation.findFirst.mockResolvedValue({ id: 'inv-1', venueId: 'v-1', status: 'PENDING' })
})

it('🔴 si ya se aceptó al guardar, no la marca cancelada y lo dice', async () => {
  p.invitation.updateMany.mockResolvedValue({ count: 0 })

  await expect(cancelInvitation('v-1', 'inv-1')).rejects.toBeInstanceOf(ConflictError)
  expect(p.invitation.updateMany).toHaveBeenCalledWith({
    where: { id: 'inv-1', venueId: 'v-1', status: 'PENDING' },
    data: { status: 'REVOKED' },
  })
  expect(p.invitation.update).not.toHaveBeenCalled()
})

it('regresión: pendiente al guardar ⇒ se cancela', async () => {
  p.invitation.updateMany.mockResolvedValue({ count: 1 })
  await expect(cancelInvitation('v-1', 'inv-1')).resolves.toBeUndefined()
})

it('regresión: ya no estaba pendiente al leer ⇒ «no existe o ya se procesó»', async () => {
  p.invitation.findFirst.mockResolvedValue(null)
  await expect(cancelInvitation('v-1', 'inv-1')).rejects.toThrow('La invitación no existe o ya se procesó')
  expect(p.invitation.updateMany).not.toHaveBeenCalled()
})
