/**
 * Meter y sacar clientes de un grupo en lote, contra Postgres real (hz:2eb4740a:D14): quién cambió de verdad lo dice la base. Con mocks
 * no se ve que `customerGroupId <> grupo` deja fuera a quien no tiene grupo (NULL), que es a quien más se mete.
 */
import '../../__helpers__/integration-setup'
import { runWithContext } from '@/observability/executionContext'
import { logAction } from '@/services/dashboard/activity-log.service'
import { assignCustomersToGroup, removeCustomersFromGroup } from '@/services/dashboard/customerGroup.dashboard.service'
import prisma from '@/utils/prismaClient'

jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))

const sello = `${Date.now()}${Math.random().toString(36).slice(2, 6)}`
let orgId: string | undefined
let venueId: string | undefined
let vip: string
let otro: string

const cliente = async (customerGroupId: string | null) =>
  (await prisma.customer.create({ data: { venueId: venueId!, firstName: 'Prueba', customerGroupId } })).id
const grupos = async (ids: string[]) =>
  Promise.all(ids.map(async id => (await prisma.customer.findUniqueOrThrow({ where: { id } })).customerGroupId))
const como = <T>(fn: () => Promise<T>) =>
  runWithContext({ correlationId: 'c', source: 'http', entrypoint: 'prueba', userId: 'staff-1' }, fn)
const registrado = () => (logAction as jest.Mock).mock.calls.map(([a]) => [a.action, a.staffId, a.entityId, a.data])

beforeAll(async () => {
  orgId = (await prisma.organization.create({ data: { name: `ITEST Lote ${sello}`, email: `lote-${sello}@x.test`, phone: '5550000000' } }))
    .id
  venueId = (
    await prisma.venue.create({
      data: { name: `itest-lote-${sello}`, slug: `itest-lote-${sello}`, organizationId: orgId, timezone: 'America/Mexico_City' },
    })
  ).id
  vip = (await prisma.customerGroup.create({ data: { venueId, name: 'VIP' } })).id
  otro = (await prisma.customerGroup.create({ data: { venueId, name: 'Otro' } })).id
})

beforeEach(() => (logAction as jest.Mock).mockClear())

afterAll(async () => {
  // Sin fixture no se limpia nada: un filtro con venueId undefined borraría tablas enteras.
  if (!venueId || !orgId) return
  await prisma.customer.deleteMany({ where: { venueId } })
  await prisma.customerGroup.deleteMany({ where: { venueId } })
  await prisma.venue.deleteMany({ where: { id: venueId } })
  await prisma.organization.deleteMany({ where: { id: orgId } })
  await prisma.$disconnect()
})

it('meter: entran quien no tenía grupo y quien venía de otro; la bitácora no cuenta a quien ya estaba', async () => {
  const ids = [await cliente(null), await cliente(otro), await cliente(vip)]

  await como(() => assignCustomersToGroup(venueId!, vip, ids))

  expect(await grupos(ids)).toEqual([vip, vip, vip])
  const [[accion, quien, grupo, data]] = registrado()
  expect([accion, quien, grupo, data.name, data.total]).toEqual(['CUSTOMERS_ASSIGNED_TO_GROUP', 'staff-1', vip, 'VIP', 2])
  expect([...data.customerIds].sort()).toEqual([ids[0], ids[1]].sort())

  // Repetirlo no cambia a nadie: no deja otra entrada.
  await como(() => assignCustomersToGroup(venueId!, vip, ids))
  expect(logAction).toHaveBeenCalledTimes(1)
})

it('sacar: sólo sale quien estaba en ese grupo, y sólo esos quedan en la bitácora', async () => {
  const ids = [await cliente(vip), await cliente(otro), await cliente(null)]

  await como(() => removeCustomersFromGroup(venueId!, vip, ids))

  expect(await grupos(ids)).toEqual([null, otro, null])
  expect(registrado()).toEqual([['CUSTOMERS_REMOVED_FROM_GROUP', 'staff-1', vip, { name: 'VIP', total: 1, customerIds: [ids[0]] }]])
})
