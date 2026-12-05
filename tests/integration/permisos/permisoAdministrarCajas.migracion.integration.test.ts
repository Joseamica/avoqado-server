/**
 * Varias cajas (hz:de3ca3e4:D1, Task 11, D-M12): la migración de datos que da «Administrar cajas» (`cash-registers:manage`) a las
 * filas GUARDADAS de GERENTE, ADMINISTRADOR y DUEÑO, heredadas y exactas, contra Postgres real.
 *  - un GERENTE con lista exacta lo recibe (y el lector único se lo concede); una segunda corrida no lo duplica;
 *  - un puesto que el dueño dejó SIN permisos no lo recibe, ni otro puesto (CAJERO);
 *  - una fila heredada lo tiene explícito.
 * Todo corre en una transacción que se deshace: no deja filas cambiadas en la base.
 * Correr (base desechable, nunca av-db-25): por avq-verify, en la nube, con el comando de integración del CI.
 */
import '../../__helpers__/integration-setup'
import fs from 'fs'
import path from 'path'
import { Prisma, StaffRole } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { SELECT_FILA_DE_ROL, SIN_PERMISOS, filaConcede } from '@/lib/permisosDelRol'

jest.setTimeout(60_000)

const MIGRACIONES = path.join(__dirname, '../../../prisma/migrations')
const carpeta = fs.readdirSync(MIGRACIONES).find(n => n.endsWith('_permiso_administrar_cajas'))
if (!carpeta) throw new Error('Falta la migración …_permiso_administrar_cajas')
const SQL = fs.readFileSync(path.join(MIGRACIONES, carpeta, 'migration.sql'), 'utf8')
const PERMISO = 'cash-registers:manage'

const sello = `${Date.now()}${Math.random().toString(36).slice(2, 6)}`
let orgId: string
let venueId: string
let staffId: string

beforeAll(async () => {
  orgId = (
    await prisma.organization.create({
      data: { name: `ITEST Cajas ${sello}`, email: `itest-cajas-${sello}@test.com`, phone: '5550000000' },
    })
  ).id
  venueId = (await prisma.venue.create({ data: { name: `itest-cajas-${sello}`, slug: `itest-cajas-${sello}`, organizationId: orgId } })).id
  staffId = (await prisma.staff.create({ data: { email: `itest-cajas-${sello}@staff.test`, firstName: 'Caja', lastName: 'Permiso' } })).id
})

afterAll(async () => {
  await prisma.venueRolePermission.deleteMany({ where: { venueId } })
  await prisma.venue.deleteMany({ where: { id: venueId } })
  await prisma.staff.deleteMany({ where: { id: staffId } })
  await prisma.organization.deleteMany({ where: { id: orgId } })
})

async function deshacer<T>(fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
  class Deshacer extends Error {
    constructor(readonly valor: T) {
      super('deshacer')
    }
  }
  try {
    await prisma.$transaction(
      async tx => {
        throw new Deshacer(await fn(tx))
      },
      { timeout: 45_000 },
    )
  } catch (e) {
    if (e instanceof Deshacer) return e.valor
    throw e
  }
  throw new Error('inalcanzable')
}

it('da el permiso a GERENTE/ADMIN/DUEÑO guardados (heredados y exactos), respeta «sin permisos» y es idempotente', async () => {
  const ahora = new Date()
  const filas = [
    { role: StaffRole.MANAGER, exactPermissions: ['shifts:read', 'tpv:read'], exactSince: ahora, permissions: [] as string[] },
    { role: StaffRole.ADMIN, exactPermissions: [], exactSince: null, permissions: ['reports:read'] },
    { role: StaffRole.OWNER, exactPermissions: [SIN_PERMISOS], exactSince: ahora, permissions: [] as string[] },
    { role: StaffRole.CASHIER, exactPermissions: ['shifts:read', 'shifts:update'], exactSince: ahora, permissions: [] as string[] },
  ]
  for (const f of filas) {
    await prisma.venueRolePermission.create({ data: { venueId, modifiedBy: staffId, deniedPermissions: [], ...f } })
  }

  const { primera, segunda, tocadasEnLaSegunda } = await deshacer(async tx => {
    const leer = () => tx.venueRolePermission.findMany({ where: { venueId }, select: { role: true, ...SELECT_FILA_DE_ROL }, take: 10 })
    await tx.$executeRawUnsafe(SQL)
    const primera = await leer()
    const tocadasEnLaSegunda = await tx.$executeRawUnsafe(SQL)
    return { primera, segunda: await leer(), tocadasEnLaSegunda }
  })

  const de = (rs: typeof primera, role: StaffRole) => rs.find(r => r.role === role)!
  // GERENTE con lista exacta: lo recibe y el lector único se lo concede.
  expect(de(primera, StaffRole.MANAGER).exactPermissions).toEqual(['shifts:read', 'tpv:read', PERMISO])
  expect(filaConcede(StaffRole.MANAGER, de(primera, StaffRole.MANAGER), PERMISO)).toBe(true)
  // ADMIN heredado: explícito en `permissions` (y de fábrica ya lo tenía).
  expect(de(primera, StaffRole.ADMIN).permissions).toEqual(['reports:read', PERMISO])
  expect(filaConcede(StaffRole.ADMIN, de(primera, StaffRole.ADMIN), PERMISO)).toBe(true)
  // DUEÑO que se dejó sin permisos: esa decisión no se pisa.
  expect(de(primera, StaffRole.OWNER).exactPermissions).toEqual([SIN_PERMISOS])
  // CAJERO (sólo con «Editar turnos»): empieza apagado.
  expect(de(primera, StaffRole.CASHIER).exactPermissions).toEqual(['shifts:read', 'shifts:update'])
  expect(filaConcede(StaffRole.CASHIER, de(primera, StaffRole.CASHIER), PERMISO)).toBe(false)
  // Idempotente: la segunda corrida no toca nada (en toda la base) y no duplica.
  expect(tocadasEnLaSegunda).toBe(0)
  expect(segunda.map(r => [r.role, r.permissions, r.exactPermissions]).sort()).toEqual(
    primera.map(r => [r.role, r.permissions, r.exactPermissions]).sort(),
  )
})
