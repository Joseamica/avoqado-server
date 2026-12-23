/**
 * Migración `*_orders_read_all_en_conjuntos`: un conjunto de permisos REEMPLAZA al rol, así que no recibe el permiso nuevo
 * `orders:read-all` por los defaults. La migración se lo agrega a quien HOY lee cuentas o cobros.
 *
 * Se ejecuta el SQL REAL del archivo, acotado al negocio de la prueba (la base de CI la comparten las suites que corren a la
 * par; en `migrate deploy` corre sin acotar). Se corre dos veces para probar que es idempotente.
 */
import fs from 'fs'
import path from 'path'
import { randomUUID } from 'crypto'
import prisma from '@/utils/prismaClient'

jest.setTimeout(30000)
const MIGRATIONS_DIR = path.join(__dirname, '../../../prisma/migrations')
let organizationId: string | undefined, venueId: string | undefined

function updateAcotado(): string {
  const dir = fs.readdirSync(MIGRATIONS_DIR).find(name => name.endsWith('_orders_read_all_en_conjuntos'))
  if (!dir) throw new Error('falta la migración *_orders_read_all_en_conjuntos')
  const sentencias = fs
    .readFileSync(path.join(MIGRATIONS_DIR, dir, 'migration.sql'), 'utf-8')
    .split('\n')
    .filter(line => !line.trim().startsWith('--'))
    .join('\n')
    .split(';')
    .map(s => s.trim())
    .filter(s => s && s !== 'BEGIN' && s !== 'COMMIT')
  expect(sentencias).toHaveLength(1)
  if (!venueId) throw new Error('sin sucursal de prueba')
  return `${sentencias[0]} AND "venueId" = '${venueId}'`
}

beforeAll(() => {
  const url = new URL(process.env.TEST_DATABASE_URL ?? '')
  expect(['localhost', '127.0.0.1']).toContain(url.hostname)
  expect(url.pathname).toMatch(/^\/(codex_testarudo_test_|avoqado_(?:[a-z0-9]+|cambio_r5)_test_)/)
})
beforeEach(async () => {
  organizationId = undefined
  venueId = undefined
  const org = 'orders-read-all-' + randomUUID()
  await prisma.organization.create({ data: { id: org, name: org, email: org + '@example.test', phone: '5500000000' } })
  organizationId = org
  venueId = (await prisma.venue.create({ data: { organizationId: org, name: org, slug: org } })).id
})
afterEach(async () => {
  // 🔴 Sólo lo que esta prueba creó: con un id vacío, Prisma quita el filtro y `deleteMany` borraría conjuntos ajenos.
  if (venueId) {
    await prisma.permissionSet.deleteMany({ where: { venueId } })
    await prisma.venue.delete({ where: { id: venueId } })
  }
  if (organizationId) await prisma.organization.delete({ where: { id: organizationId } })
})

const conjunto = (name: string, permissions: string[]) => prisma.permissionSet.create({ data: { venueId: venueId!, name, permissions } })
const permisosDe = async (name: string) =>
  (await prisma.permissionSet.findUniqueOrThrow({ where: { venueId_name: { venueId: venueId!, name } } })).permissions

it('agrega el permiso a quien hoy lee cuentas o cobros, y sólo una vez', async () => {
  await conjunto('cobra', ['payments:create'])
  await conjunto('lee-todo', ['*:read'])
  await conjunto('cobros-comodin', ['payments:*'])
  await conjunto('cuentas-comodin', ['orders:*'])
  await conjunto('todo', ['*:*'])
  await conjunto('sin-cuentas', ['inventory:read', 'menu:read'])
  await conjunto('ya-lo-tiene', ['orders:read', 'orders:read-all'])

  const sql = updateAcotado()
  await prisma.$executeRawUnsafe(sql)
  await prisma.$executeRawUnsafe(sql) // idempotente

  expect(await permisosDe('cobra')).toEqual(['payments:create', 'orders:read-all'])
  expect(await permisosDe('lee-todo')).toEqual(['*:read', 'orders:read-all'])
  expect(await permisosDe('cobros-comodin')).toEqual(['payments:*', 'orders:read-all'])
  expect(await permisosDe('cuentas-comodin')).toEqual(['orders:*']) // ya lo concede
  expect(await permisosDe('todo')).toEqual(['*:*'])
  expect(await permisosDe('sin-cuentas')).toEqual(['inventory:read', 'menu:read'])
  expect(await permisosDe('ya-lo-tiene')).toEqual(['orders:read', 'orders:read-all'])
})
