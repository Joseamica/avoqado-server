// hz:f8cb3d68:D1 — la pestaña «Solicitudes» del panel carga por páginas y cada solicitud dice cuántas SIM tiene en total.
import prisma from '@/utils/prismaClient'
import { simRegistrationService } from '@/services/serialized-inventory/simRegistration.service'

const id = `simpanel-${Date.now()}`
let orgId = ''
let staffId = ''

beforeAll(async () => {
  orgId = (await prisma.organization.create({ data: { name: id, email: `${id}@test.mx`, phone: '5500000000' } })).id
  staffId = (await prisma.staff.create({ data: { email: `${id}@test.mx`, firstName: 'Ana', lastName: 'Prueba' } })).id
  await prisma.simRegistrationRequest.create({
    data: {
      organizationId: orgId,
      requestedByStaffId: staffId,
      items: {
        create: [{ serialNumber: 'YA', status: 'APPROVED' }, { serialNumber: 'A' }, { serialNumber: 'B' }, { serialNumber: 'C' }],
      },
    },
  })
})

afterAll(async () => {
  if (!orgId) return
  await prisma.simRegistrationRequest.deleteMany({ where: { organizationId: orgId } })
  await prisma.staff.deleteMany({ where: { id: staffId } })
  await prisma.organization.deleteMany({ where: { id: orgId } })
})

it('entrega las SIM por páginas, incluidas las ya revisadas, con los totales de la solicitud completa', async () => {
  const vistos: string[] = []
  let cursor: string | undefined
  do {
    const page = await simRegistrationService.listPendingPage(orgId, { cursor, limit: 3, withReviewed: true })
    for (const r of page.requests) expect([r.totalSims, r.pendingSims]).toEqual([4, 3])
    vistos.push(...page.requests.flatMap(r => r.items.map(i => i.serialNumber)))
    cursor = page.nextCursor ?? undefined
  } while (cursor && vistos.length < 20)
  expect(vistos.sort()).toEqual(['A', 'B', 'C', 'YA'])
})

it('sin withReviewed (el asistente) sigue trayendo sólo las pendientes', async () => {
  const page = await simRegistrationService.listPendingPage(orgId)
  expect(page.requests.flatMap(r => r.items.map(i => i.serialNumber)).sort()).toEqual(['A', 'B', 'C'])
})
