/**
 * hz:57ef22f9:D12 — «Diseño del ticket» y la ficha de una terminal leen sólo su último latido, contra Postgres de verdad: qué aparatos
 * entran, cuál latido manda, y que la ficha conserva su forma sin tocar el historial (`TerminalHealth`, que nadie borra).
 *
 * Run with (base desechable, nunca av-db-25):
 *   TEST_DATABASE_URL=<base desechable> npx jest --selectProjects=integration --testPathPattern 'dashboard/receiptDevices' --runInBand --ci
 */
import type { Prisma } from '@prisma/client'

import { getReceiptDevices } from '@/services/dashboard/receiptLayout/readiness.service'
import { getTerminalForOrg } from '@/services/organization-dashboard/orgTerminals.service'
import prisma from '@/utils/prismaClient'

import { crearFixtureDeDepositos, type FixtureDeDepositos } from '../depositos/depositos.fixture'

const ENV = { RECEIPT_LAYOUT_MIN_TPV_ANDROID_PAX: '110' } as unknown as NodeJS.ProcessEnv
let f: FixtureDeDepositos

const terminal = (datos: Partial<Prisma.TerminalUncheckedCreateInput> & { name: string }) =>
  prisma.terminal.create({ data: { venueId: f.venueA, type: 'TPV_ANDROID', brand: 'PAX', status: 'ACTIVE', ...datos } })
const latido = (terminalId: string, appVersionCode: number, haceMin: number) => {
  const cuando = new Date(Date.now() - haceMin * 60_000)
  return prisma.terminalHealth.create({
    data: {
      venueId: f.venueA,
      terminalId,
      healthScore: 100,
      memoryTotalMB: 1,
      memoryAvailableMB: 1,
      memoryUsagePercent: 1,
      storageTotalMB: 1,
      storageAvailableMB: 1,
      storageUsagePercent: 1,
      socketConnected: true,
      online: true,
      manufacturer: 'x',
      model: 'x',
      osVersion: '14',
      appVersion: `v${appVersionCode}`,
      appVersionCode,
      blumonEnv: 'sandbox',
      uptimeMinutes: 1,
      timestamp: cuando,
      createdAt: cuando,
    },
  })
}

beforeAll(async () => {
  f = await crearFixtureDeDepositos('SAL')
})
afterAll(async () => {
  if (f?.venueA) {
    await prisma.terminalHealth.deleteMany({ where: { venueId: f.venueA } })
    await prisma.terminal.deleteMany({ where: { venueId: f.venueA } })
  }
  await f?.destruir()
})

it('🔴 cuenta con la versión del ÚLTIMO latido de cada terminal, y sólo los aparatos que interpretan el diseño', async () => {
  const subio = await terminal({ name: 'Subió' })
  const bajo = await terminal({ name: 'Bajó', status: 'INACTIVE' })
  await terminal({ name: 'Sin latidos' })
  await terminal({ name: 'Tablet', type: 'POS_ANDROID', brand: 'Sunmi', version: '2.10.0' })
  await terminal({ name: 'Impresora', type: 'PRINTER_RECEIPT' })
  await terminal({ name: 'Retirada', status: 'RETIRED' })
  // El último se escribe primero: manda la fecha, no el orden en que entraron.
  await latido(subio.id, 120, 1)
  await latido(subio.id, 100, 60)
  await latido(bajo.id, 100, 1)
  await latido(bajo.id, 120, 60)

  const r = await getReceiptDevices(f.venueA, ENV)
  expect(r.supporting).toBe(1) // «Subió»
  const porNombre = [...r.notSupporting].sort((a, b) => a.name.localeCompare(b.name))
  expect(porNombre).toEqual([
    { name: 'Bajó', platform: 'TPV_ANDROID', brand: 'PAX', appVersion: 'v100' },
    { name: 'Sin latidos', platform: 'TPV_ANDROID', brand: 'PAX', appVersion: null },
    { name: 'Tablet', platform: 'POS_ANDROID', brand: 'SUNMI', appVersion: '2.10.0' },
  ])
})

it('la ficha de la organización trae la calificación que ya vive en la terminal, con la forma de siempre', async () => {
  const { organizationId } = await prisma.venue.findUniqueOrThrow({ where: { id: f.venueA }, select: { organizationId: true } })
  const conSalud = await terminal({ name: 'Con salud', latestHealthScore: 87 })
  const sinSalud = await terminal({ name: 'Nueva' })
  await expect(getTerminalForOrg(organizationId, conSalud.id)).resolves.toMatchObject({ healthMetrics: [{ healthScore: 87 }] })
  await expect(getTerminalForOrg(organizationId, sinSalud.id)).resolves.toMatchObject({ healthMetrics: [] })
})
