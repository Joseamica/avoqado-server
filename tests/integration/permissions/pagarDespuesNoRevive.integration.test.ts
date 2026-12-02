/**
 * Migración `*_pagar_despues_no_revive` (hz:e255fb63:D8): ADMIN y OWNER traen ahora `tpv-payments:*` de fábrica. A la fila
 * que ya tenía quitada una pieza de `tpv-payments` se le deja quitado también «pagar después», para que al abrirse el
 * comodín no reviva lo que ese permiso implica (`payments:create`, `orders:create`…).
 *
 * Se ejecuta el SQL REAL del archivo, acotado a los negocios de la prueba (la base de CI la comparten las suites que corren
 * a la par; en `migrate deploy` corre sin acotar). Se corre dos veces para probar que es idempotente.
 */
import fs from 'fs'
import path from 'path'
import { randomUUID } from 'crypto'
import { StaffRole } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { hasPermission } from '@/lib/permissions'

jest.setTimeout(30000)
const MIGRATIONS_DIR = path.join(__dirname, '../../../prisma/migrations')
const PAGAR_DESPUES = 'tpv-payments:pay-later'
const RECIBO = 'tpv-payments:send-receipt'
let organizationId: string | undefined, staffId: string | undefined
let venues: string[] = []

function updateAcotado(): string {
  const dir = fs.readdirSync(MIGRATIONS_DIR).find(name => name.endsWith('_pagar_despues_no_revive'))
  if (!dir) throw new Error('falta la migración *_pagar_despues_no_revive')
  const sentencias = fs
    .readFileSync(path.join(MIGRATIONS_DIR, dir, 'migration.sql'), 'utf-8')
    .split('\n')
    .filter(line => !line.trim().startsWith('--'))
    .join('\n')
    .split(';')
    .map(s => s.trim())
    .filter(s => s && s !== 'BEGIN' && s !== 'COMMIT')
  expect(sentencias).toHaveLength(1)
  if (venues.length !== 2) throw new Error('sin sucursales de prueba')
  return `${sentencias[0]} AND "venueId" IN ('${venues.join("', '")}')`
}

beforeAll(() => {
  const url = new URL(process.env.TEST_DATABASE_URL ?? '')
  expect(['localhost', '127.0.0.1']).toContain(url.hostname)
  expect(url.pathname).toMatch(/^\/(codex_testarudo_test_|avoqado_(?:[a-z0-9]+|cambio_r5)_test_)/)
})
beforeEach(async () => {
  organizationId = undefined
  staffId = undefined
  venues = []
  const org = 'pagar-despues-' + randomUUID()
  await prisma.organization.create({ data: { id: org, name: org, email: org + '@example.test', phone: '5500000000' } })
  organizationId = org
  for (const sufijo of ['a', 'b']) {
    venues.push((await prisma.venue.create({ data: { organizationId: org, name: `${org}-${sufijo}`, slug: `${org}-${sufijo}` } })).id)
  }
  staffId = (await prisma.staff.create({ data: { firstName: 'Quien', lastName: 'Edita', email: org + '-staff@example.test' } })).id
})
afterEach(async () => {
  // 🔴 Sólo lo que esta prueba creó: con una lista vacía no se borra nada (un filtro vacío de Prisma borraría filas ajenas).
  if (venues.length) {
    await prisma.venueRolePermission.deleteMany({ where: { venueId: { in: venues } } })
    await prisma.venue.deleteMany({ where: { id: { in: venues } } })
  }
  if (staffId) await prisma.staff.delete({ where: { id: staffId } })
  if (organizationId) await prisma.organization.delete({ where: { id: organizationId } })
})

const fila = (venue: number, role: StaffRole, deniedPermissions: string[], permissions: string[] = []) =>
  prisma.venueRolePermission.create({ data: { venueId: venues[venue], role, permissions, deniedPermissions, modifiedBy: staffId! } })
const leer = (venue: number, role: StaffRole) =>
  prisma.venueRolePermission.findUniqueOrThrow({ where: { venueId_role: { venueId: venues[venue], role } } })

it('deja quitado «pagar después» sólo a ADMIN/OWNER con una pieza de tpv-payments quitada, y sólo una vez', async () => {
  await fila(0, StaffRole.ADMIN, [RECIBO, 'payments:create'])
  await fila(0, StaffRole.OWNER, ['payments:create']) // no quita nada de tpv-payments: el comodín no se abre
  await fila(0, StaffRole.MANAGER, [RECIBO]) // el gerente trae «pagar después» con su nombre: no cambió
  await fila(1, StaffRole.ADMIN, [RECIBO, PAGAR_DESPUES]) // ya lo tiene quitado
  await fila(1, StaffRole.OWNER, [RECIBO, 'orders:create'], [PAGAR_DESPUES]) // el negocio se lo dio a mano: se respeta

  const sql = updateAcotado()
  await prisma.$executeRawUnsafe(sql)
  await prisma.$executeRawUnsafe(sql) // idempotente

  expect((await leer(0, StaffRole.ADMIN)).deniedPermissions).toEqual([RECIBO, 'payments:create', PAGAR_DESPUES])
  expect((await leer(0, StaffRole.OWNER)).deniedPermissions).toEqual(['payments:create'])
  expect((await leer(0, StaffRole.MANAGER)).deniedPermissions).toEqual([RECIBO])
  expect((await leer(1, StaffRole.ADMIN)).deniedPermissions).toEqual([RECIBO, PAGAR_DESPUES])
  expect((await leer(1, StaffRole.OWNER)).deniedPermissions).toEqual([RECIBO, 'orders:create'])
})

it('🔴 la fila de ADMIN que quitaba el recibo y cobrar sigue sin poder cobrar con la fábrica nueva', async () => {
  await fila(0, StaffRole.ADMIN, [RECIBO, 'payments:create'])
  const antes = await leer(0, StaffRole.ADMIN)
  // Sin migrar, el comodín abierto mete «pagar después» y con él revive cobrar: lo que la migración evita.
  expect(hasPermission(StaffRole.ADMIN, antes.permissions, 'payments:create', antes.deniedPermissions)).toBe(true)

  await prisma.$executeRawUnsafe(updateAcotado())

  const migrada = await leer(0, StaffRole.ADMIN)
  expect(hasPermission(StaffRole.ADMIN, migrada.permissions, 'payments:create', migrada.deniedPermissions)).toBe(false)
  expect(hasPermission(StaffRole.ADMIN, migrada.permissions, PAGAR_DESPUES, migrada.deniedPermissions)).toBe(false)
  expect(hasPermission(StaffRole.ADMIN, migrada.permissions, RECIBO, migrada.deniedPermissions)).toBe(false)
  // Lo demás que tenía lo conserva.
  expect(hasPermission(StaffRole.ADMIN, migrada.permissions, 'orders:create', migrada.deniedPermissions)).toBe(true)
  expect(hasPermission(StaffRole.ADMIN, migrada.permissions, 'payments:refund', migrada.deniedPermissions)).toBe(true)
})
