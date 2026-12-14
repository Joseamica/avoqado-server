// hz:77148fd2:D1 (Codex r4 #1): la cuenta vieja guardada con mayúsculas. El alta asistida pone en la invitación el correo
// tal como está guardado; abrir y aceptar la buscaban sólo en minúsculas y le creaban una segunda cuenta.
import prisma from '@/utils/prismaClient'
import { getInvitationByToken } from '@/services/invitation.service'

const p = prisma as any
const INVITACION = {
  id: 'inv-1',
  token: 'tok',
  status: 'PENDING',
  role: 'OWNER',
  expiresAt: new Date(Date.now() + 86400000),
  organization: { id: 'org-1', name: 'Org' },
  venue: { id: 'v-1', name: 'Sucursal' },
  invitedBy: { firstName: 'S', lastName: 'A' },
}
const CUENTAS: Record<string, any> = { 'Duena@Negocio.mx': { firstName: 'Ana', lastName: 'R', password: 'hash' } }

beforeEach(() => {
  jest.clearAllMocks()
  p.staff.findUnique.mockImplementation(async ({ where }: any) => CUENTAS[where.email] ?? null)
})

it('🔴 encuentra la cuenta guardada con mayúsculas (no la trata como nueva)', async () => {
  p.invitation.findUnique.mockResolvedValue({ ...INVITACION, email: 'Duena@Negocio.mx' })
  p.invitation.findFirst.mockResolvedValue({ ...INVITACION, email: 'Duena@Negocio.mx' })
  const r: any = await getInvitationByToken('tok')
  expect(r.userAlreadyHasPassword).toBe(true)
})

it('regresión: correo en minúsculas ⇒ una sola consulta, como siempre', async () => {
  p.invitation.findUnique.mockResolvedValue({ ...INVITACION, email: 'nueva@negocio.mx' })
  p.invitation.findFirst.mockResolvedValue({ ...INVITACION, email: 'nueva@negocio.mx' })
  const r: any = await getInvitationByToken('tok')
  expect(r.userAlreadyHasPassword).toBeFalsy()
  expect(p.staff.findUnique).toHaveBeenCalledTimes(1)
})
