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

async function sucursal(status: 'TRIAL' | 'LIVE_DEMO', { conCajaExtra = true } = {}) {
  const key = cuid()
  const org = await prisma.organization.create({ data: { name: `VCB ${key}`, email: `${key}@example.com`, phone: '5555555555' } })
  const venue = await prisma.venue.create({ data: { name: `VCB ${key}`, slug: `vcb-${key}`, organizationId: org.id, status } })
  const staff = await prisma.staff.create({ data: { firstName: 'Caja', lastName: 'Borrado', email: `${key}@staff.test`, active: true } })
  let barraId: string | null = null
  if (conCajaExtra) {
    barraId = (await prisma.cashRegister.create({ data: { venueId: venue.id, name: 'Barra' } })).id
    await prisma.terminal.create({ data: { venueId: venue.id, name: 'Tablet Barra', type: 'TPV_ANDROID', cashRegisterId: barraId } })
  }
  return { orgId: org.id, venueId: venue.id, staffId: staff.id, barraId }
}

/**
 * Un turno cerrado con su sesión de caja y un evento, en la caja dada (`null` = la principal). Lo opera alguien del negocio, no
 * el visitante de una demo: a él la limpieza lo borra antes que los turnos.
 */
async function sembrarCaja(venueId: string, cashRegisterId: string | null) {
  const cajera = await prisma.staff.create({
    data: { firstName: 'Cajera', lastName: 'Demo', email: `${cuid()}@cajera.test`, active: true },
  })
  const turno = await prisma.shift.create({
    data: { venueId, staffId: cajera.id, startTime: new Date(), status: 'CLOSED', endTime: new Date(), cashRegisterId },
  })
  const sesion = await prisma.cashDrawerSession.create({
    data: {
      venueId,
      openedByStaffId: cajera.id,
      openedByName: 'Cajera Demo',
      startingAmount: new Prisma.Decimal(500),
      status: 'CLOSED',
      closedAt: new Date(),
      shiftId: turno.id,
      cashRegisterId,
    },
  })
  await prisma.cashDrawerEvent.create({
    data: { sessionId: sesion.id, venueId, type: 'OPEN', amount: new Prisma.Decimal(500), staffId: cajera.id, staffName: 'Cajera Demo' },
  })
}

async function quedaAlgo(venueId: string) {
  return {
    venue: await prisma.venue.count({ where: { id: venueId } }),
    cajas: await prisma.cashRegister.count({ where: { venueId } }),
    turnos: await prisma.shift.count({ where: { venueId } }),
    sesiones: await prisma.cashDrawerSession.count({ where: { venueId } }),
    eventos: await prisma.cashDrawerEvent.count({ where: { venueId } }),
  }
}
const NADA = { venue: 0, cajas: 0, turnos: 0, sesiones: 0, eventos: 0 }

it('deleteVenue borra una sucursal TRIAL con una caja extra, su aparato, su turno, su sesión y un evento', async () => {
  const s = await sucursal('TRIAL')
  await sembrarCaja(s.venueId, s.barraId)

  await expect(deleteVenue(s.orgId, s.venueId)).resolves.toBeUndefined()

  expect(await quedaAlgo(s.venueId)).toEqual(NADA)
})

it('deleteVenue borra una sucursal TRIAL sin caja extra que ya tuvo un turno en la principal', async () => {
  const s = await sucursal('TRIAL', { conCajaExtra: false })
  await sembrarCaja(s.venueId, null)

  await expect(deleteVenue(s.orgId, s.venueId)).resolves.toBeUndefined()

  expect(await quedaAlgo(s.venueId)).toEqual(NADA)
})

it('la limpieza de una demo vencida borra su caja extra con su aparato, su sesión y su turno', async () => {
  const s = await sucursal('LIVE_DEMO')
  await sembrarCaja(s.venueId, s.barraId)
  const sesion = await prisma.liveDemoSession.create({
    data: { sessionId: `${s.venueId}-cookie`, venueId: s.venueId, staffId: s.staffId, expiresAt: new Date(Date.now() - 3_600_000) },
  })

  await expect(deleteDisposableDemoSession({ id: sesion.id, venueId: s.venueId, staffId: s.staffId })).resolves.toBeGreaterThan(0)

  expect(await quedaAlgo(s.venueId)).toEqual(NADA)
})
