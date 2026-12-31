// hz:054be7fb:D3 — la paginación de la cola de SIMs contra Postgres real (orden por la relación + cursor, que un doble no comprueba).
import prisma from '@/utils/prismaClient'
import { simRegistrationService } from '@/services/serialized-inventory/simRegistration.service'

const id = `simpage-${Date.now()}`
let orgId = ''
let staffId = ''

beforeAll(async () => {
  orgId = (await prisma.organization.create({ data: { name: id, email: `${id}@test.mx`, phone: '5500000000' } })).id
  staffId = (await prisma.staff.create({ data: { email: `${id}@test.mx`, firstName: 'Ana', lastName: 'Prueba' } })).id
  for (let r = 0; r < 3; r++) {
    await prisma.simRegistrationRequest.create({
      data: {
        organizationId: orgId,
        requestedByStaffId: staffId,
        createdAt: new Date(2026, 0, r + 1),
        items: {
          create: [{ serialNumber: `${r}-A` }, { serialNumber: `${r}-B` }, { serialNumber: `${r}-YA`, status: 'APPROVED' }],
        },
      },
    })
  }
})

afterAll(async () => {
  if (!orgId) return
  await prisma.simRegistrationRequest.deleteMany({ where: { organizationId: orgId } })
  await prisma.serializedItem.deleteMany({ where: { organizationId: orgId } })
  await prisma.itemCategory.deleteMany({ where: { organizationId: orgId } })
  await prisma.staff.deleteMany({ where: { id: staffId } })
  await prisma.organization.deleteMany({ where: { id: orgId } })
})

it('recorre la cola de 2 en 2: cada SIM pendiente sale una sola vez, de la solicitud más vieja a la más nueva', async () => {
  const vistos: string[] = []
  let cursor: string | undefined
  do {
    const page = await simRegistrationService.listPendingPage(orgId, { cursor, limit: 2 })
    vistos.push(...page.requests.flatMap(r => r.items.map(i => i.serialNumber)))
    cursor = page.nextCursor ?? undefined
  } while (cursor && vistos.length < 20)

  expect(vistos.map(s => s[0])).toEqual(['0', '0', '1', '1', '2', '2'])
  expect([...vistos].sort()).toEqual(['0-A', '0-B', '1-A', '1-B', '2-A', '2-B'])
  expect(await simRegistrationService.countPendingSims(orgId)).toBe(6)
  expect(await simRegistrationService.countPending(orgId)).toBe(3)
})

it('search encuentra un SIM por un pedazo de su número', async () => {
  const page = await simRegistrationService.listPendingPage(orgId, { search: '1-b' })
  expect(page.requests.flatMap(r => r.items.map(i => i.serialNumber))).toEqual(['1-B'])
  expect(page.nextCursor).toBeNull()
})

it('si aprueban el SIM del cursor entre dos páginas, la siguiente no se brinca ninguno', async () => {
  const uno = await simRegistrationService.listPendingPage(orgId, { limit: 2 })
  await prisma.simRegistrationRequestItem.update({ where: { id: uno.nextCursor! }, data: { status: 'APPROVED' } })
  const dos = await simRegistrationService.listPendingPage(orgId, { cursor: uno.nextCursor!, limit: 10 })
  const salen = dos.requests.flatMap(r => r.items.map(i => i.serialNumber))
  expect(salen.map(s => s[0])).toEqual(['1', '1', '2', '2'])
  await prisma.simRegistrationRequestItem.update({ where: { id: uno.nextCursor! }, data: { status: 'PENDING' } })
})

// hz:f8cb3d68:D2 — la cola «stock» (visto bueno del dueño) tiene el mismo borde.
it('cola stock: si aprueban el SIM del cursor entre dos páginas, la siguiente no se brinca ninguno', async () => {
  const category = await prisma.itemCategory.create({ data: { organizationId: orgId, name: id } })
  await prisma.serializedItem.createMany({
    data: ['S1', 'S2', 'S3', 'S4'].map(n => ({
      id: `${id}-${n}`,
      organizationId: orgId,
      categoryId: category.id,
      serialNumber: n,
      createdBy: staffId,
      requiresOwnerApproval: true,
    })),
  })
  const uno = await simRegistrationService.listPendingStockApprovals(orgId, { limit: 2 })
  await prisma.serializedItem.update({ where: { id: uno.nextCursor! }, data: { requiresOwnerApproval: false } })
  const dos = await simRegistrationService.listPendingStockApprovals(orgId, { cursor: uno.nextCursor!, limit: 10 })
  expect(dos.items.map(i => i.serialNumber)).toEqual(['S3', 'S4'])
  expect(dos.nextCursor).toBeNull()
})
