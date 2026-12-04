/**
 * Varias cajas (hz:de3ca3e4:D1) × borrar una sucursal: `CashRegister.venueId` es RESTRICT (una caja se archiva, nunca se borra),
 * así que los dos caminos que sí borran una sucursal de prueba deben quitar sus cajas extra antes de `venue.delete`, y después de
 * lo que las referencia (terminales, sesiones, turnos, pagos). Postgres de verdad: la base desechable de la nube.
 */
import cuid from 'cuid'
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { deleteDisposableDemoSession } from '@/services/cleanup/liveDemoCleanup.service'
import { deleteVenue } from '@/services/dashboard/venue.dashboard.service'

// deleteVenue borra también la carpeta de la sede en el almacenamiento: aquí nunca sale una llamada de red.
jest.mock('@/services/storage.service', () => ({
  ...jest.requireActual('@/services/storage.service'),
  deleteVenueFolder: jest.fn().mockResolvedValue(true),
  deleteFileFromStorage: jest.fn().mockResolvedValue(true),
}))

const database = new URL(process.env.TEST_DATABASE_URL ?? '')
if (!['localhost', '127.0.0.1'].includes(database.hostname) || !/^\/avoqado_[a-z0-9]+_test_/.test(database.pathname)) {
  throw new Error('Esta suite exige una base desechable propia de avq-verify, nunca av-db-25.')
}

async function sucursal(status: 'TRIAL' | 'LIVE_DEMO') {
  const key = cuid()
  const org = await prisma.organization.create({ data: { name: `VCB ${key}`, email: `${key}@example.com`, phone: '5555555555' } })
  const venue = await prisma.venue.create({ data: { name: `VCB ${key}`, slug: `vcb-${key}`, organizationId: org.id, status } })
  const staff = await prisma.staff.create({ data: { firstName: 'Caja', lastName: 'Borrado', email: `${key}@staff.test`, active: true } })
  const barra = await prisma.cashRegister.create({ data: { venueId: venue.id, name: 'Barra' } })
  await prisma.terminal.create({ data: { venueId: venue.id, name: 'Tablet Barra', type: 'TPV_ANDROID', cashRegisterId: barra.id } })
  return { orgId: org.id, venueId: venue.id, staffId: staff.id, barraId: barra.id }
}

it('deleteVenue borra una sucursal TRIAL con una caja extra y un aparato en ella', async () => {
  const s = await sucursal('TRIAL')

  await expect(deleteVenue(s.orgId, s.venueId)).resolves.toBeUndefined()

  expect(await prisma.venue.count({ where: { id: s.venueId } })).toBe(0)
  expect(await prisma.cashRegister.count({ where: { venueId: s.venueId } })).toBe(0)
})

it('la limpieza de una demo vencida borra su caja extra con su aparato, su sesión y su turno', async () => {
  const s = await sucursal('LIVE_DEMO')
  // La caja la operó alguien del negocio, no el visitante de la demo (a él la limpieza lo borra antes que los turnos).
  const cajera = await prisma.staff.create({
    data: { firstName: 'Cajera', lastName: 'Demo', email: `${s.venueId}@cajera.test`, active: true },
  })
  const turno = await prisma.shift.create({
    data: {
      venueId: s.venueId,
      staffId: cajera.id,
      startTime: new Date(),
      status: 'CLOSED',
      endTime: new Date(),
      cashRegisterId: s.barraId,
    },
  })
  await prisma.cashDrawerSession.create({
    data: {
      venueId: s.venueId,
      openedByStaffId: cajera.id,
      openedByName: 'Caja Borrado',
      startingAmount: new Prisma.Decimal(500),
      status: 'CLOSED',
      closedAt: new Date(),
      shiftId: turno.id,
      cashRegisterId: s.barraId,
    },
  })
  const sesion = await prisma.liveDemoSession.create({
    data: { sessionId: `${s.venueId}-cookie`, venueId: s.venueId, staffId: s.staffId, expiresAt: new Date(Date.now() - 3_600_000) },
  })

  await expect(deleteDisposableDemoSession({ id: sesion.id, venueId: s.venueId, staffId: s.staffId })).resolves.toBeGreaterThan(0)

  expect(await prisma.venue.count({ where: { id: s.venueId } })).toBe(0)
  expect(await prisma.cashRegister.count({ where: { venueId: s.venueId } })).toBe(0)
})
