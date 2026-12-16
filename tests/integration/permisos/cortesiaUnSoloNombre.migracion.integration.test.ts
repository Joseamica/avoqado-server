/**
 * Permisos 4d-1, opción 3 (founder, 15-dic; hz:a3cf9914:D28): la migración `…_cortesia_un_solo_nombre`, contra Postgres real.
 *  - lo guardado con `tpv-orders:comp` pasa a `orders:comp`, sin repetirlo, en conjuntos y en puestos con lista exacta;
 *  - sólo cambia (y sólo avanza la fecha de) lo que traía el viejo; una segunda corrida no toca nada;
 *  - después la base rechaza guardar el viejo.
 * La base de pruebas ya corrió la migración (sus candados existen): la prueba los quita DENTRO de una transacción que se deshace,
 * siembra lo de antes, corre la migración y comprueba. No deja nada cambiado.
 * Correr (base desechable, nunca av-db-25): por avq-verify, en la nube, con el comando de integración del CI.
 */
import '../../__helpers__/integration-setup'
import fs from 'fs'
import path from 'path'
import { Prisma, StaffRole } from '@prisma/client'
import prisma from '@/utils/prismaClient'

jest.setTimeout(60_000)

const MIGRACIONES = path.join(__dirname, '../../../prisma/migrations')
const carpeta = fs.readdirSync(MIGRACIONES).find(n => n.endsWith('_cortesia_un_solo_nombre'))
if (!carpeta) throw new Error('Falta la migración …_cortesia_un_solo_nombre')
const SENTENCIAS = fs
  .readFileSync(path.join(MIGRACIONES, carpeta, 'migration.sql'), 'utf8')
  .replace(/--.*$/gm, '')
  .split(';')
  .map(x => x.trim())
  .filter(x => x && !/^(BEGIN|COMMIT)$/i.test(x))
const UPDATES = SENTENCIAS.filter(x => /^UPDATE/i.test(x))
const VIEJO = 'tpv-orders:comp'
const ANTES = new Date('2026-01-01T12:00:00.000Z')

const sello = `${Date.now()}${Math.random().toString(36).slice(2, 6)}`
let orgId: string
let venueId: string
let staffId: string

beforeAll(async () => {
  orgId = (
    await prisma.organization.create({
      data: { name: `ITEST Cortesia ${sello}`, email: `itest-cortesia-${sello}@test.com`, phone: '5550000000' },
    })
  ).id
  venueId = (
    await prisma.venue.create({ data: { name: `itest-cortesia-${sello}`, slug: `itest-cortesia-${sello}`, organizationId: orgId } })
  ).id
  staffId = (await prisma.staff.create({ data: { email: `itest-cortesia-${sello}@staff.test`, firstName: 'Cortesia', lastName: 'Uno' } }))
    .id
})

afterAll(async () => {
  await prisma.permissionSet.deleteMany({ where: { venueId } })
  await prisma.venueRolePermission.deleteMany({ where: { venueId } })
  await prisma.venue.deleteMany({ where: { organizationId: orgId } })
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

/** Lo que pasa si se intenta guardar algo: `null` si entró, el código de Postgres si la base lo rechazó. */
async function intentar(tx: Prisma.TransactionClient, sql: string, ...valores: unknown[]): Promise<string | null> {
  await tx.$executeRawUnsafe('SAVEPOINT intento')
  try {
    await tx.$executeRawUnsafe(sql, ...valores)
    await tx.$executeRawUnsafe('RELEASE SAVEPOINT intento')
    return null
  } catch (e: any) {
    await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT intento')
    return e?.meta?.code ?? e?.code ?? String(e)
  }
}

const LISTAS: Record<string, string[]> = {
  soloViejo: ['orders:read', VIEJO],
  losDos: ['orders:comp', VIEJO, 'orders:read'],
  soloNuevo: ['orders:comp'],
  ninguno: ['orders:read'],
}
const DESPUES: Record<string, string[]> = {
  soloViejo: ['orders:read', 'orders:comp'],
  losDos: ['orders:comp', 'orders:read'],
  soloNuevo: ['orders:comp'],
  ninguno: ['orders:read'],
}
const PUESTOS: Record<string, StaffRole> = {
  soloViejo: StaffRole.MANAGER,
  losDos: StaffRole.ADMIN,
  soloNuevo: StaffRole.CASHIER,
  ninguno: StaffRole.WAITER,
}

it('pasa el nombre viejo al nuevo sin repetirlo, sólo donde estaba, una sola vez; después la base ya no lo deja guardar', async () => {
  const r = await deshacer(async tx => {
    await tx.$executeRawUnsafe('ALTER TABLE "PermissionSet" DROP CONSTRAINT IF EXISTS "PermissionSet_cortesia_un_solo_nombre"')
    await tx.$executeRawUnsafe('ALTER TABLE "VenueRolePermission" DROP CONSTRAINT IF EXISTS "VenueRolePermission_cortesia_un_solo_nombre"')
    for (const [clave, lista] of Object.entries(LISTAS)) {
      await tx.$executeRawUnsafe(
        `INSERT INTO "PermissionSet" (id, "venueId", name, permissions, "createdAt", "updatedAt") VALUES ($1, $2, $3, $4::text[], $5, $5)`,
        `cs${sello}${clave}`.slice(0, 25),
        venueId,
        clave,
        lista,
        ANTES,
      )
      await tx.$executeRawUnsafe(
        `INSERT INTO "VenueRolePermission" (id, "venueId", role, permissions, "deniedPermissions", "exactPermissions", "exactSince", "modifiedBy", "createdAt", "updatedAt")
         VALUES ($1, $2, $3::"StaffRole", '{}', '{}', $4::text[], $5, $6, $5, $5)`,
        `cp${sello}${clave}`.slice(0, 25),
        venueId,
        PUESTOS[clave],
        lista,
        ANTES,
        staffId,
      )
    }
    for (const x of SENTENCIAS) await tx.$executeRawUnsafe(x)
    const conjuntos = await tx.permissionSet.findMany({
      where: { venueId },
      select: { name: true, permissions: true, updatedAt: true },
      take: 10,
    })
    const puestos = await tx.venueRolePermission.findMany({
      where: { venueId },
      select: { role: true, exactPermissions: true, updatedAt: true },
      take: 10,
    })
    let tocadasEnLaSegunda = 0
    for (const u of UPDATES) tocadasEnLaSegunda += await tx.$executeRawUnsafe(u)
    const conjuntoConElViejo = await intentar(
      tx,
      `UPDATE "PermissionSet" SET permissions = array_append(permissions, $1) WHERE "venueId" = $2 AND name = 'ninguno'`,
      VIEJO,
      venueId,
    )
    const puestoConElViejo = await intentar(
      tx,
      `UPDATE "VenueRolePermission" SET "exactPermissions" = array_append("exactPermissions", $1) WHERE "venueId" = $2 AND role = 'WAITER'`,
      VIEJO,
      venueId,
    )
    return { conjuntos, puestos, tocadasEnLaSegunda, conjuntoConElViejo, puestoConElViejo }
  })

  for (const clave of Object.keys(LISTAS)) {
    const conjunto = r.conjuntos.find(c => c.name === clave)!
    const puesto = r.puestos.find(p => p.role === PUESTOS[clave])!
    expect([clave, conjunto.permissions]).toEqual([clave, DESPUES[clave]])
    expect([clave, puesto.exactPermissions]).toEqual([clave, DESPUES[clave]])
    // Sólo avanza la fecha de lo que cambió: un editor abierto sobre lo demás sigue guardando sin «Recarga la página».
    const cambio = LISTAS[clave].includes(VIEJO)
    expect([clave, conjunto.updatedAt.getTime() > ANTES.getTime()]).toEqual([clave, cambio])
    expect([clave, puesto.updatedAt.getTime() > ANTES.getTime()]).toEqual([clave, cambio])
  }
  expect(r.tocadasEnLaSegunda).toBe(0)
  // 23514 = check_violation: la base rechaza el nombre viejo en un conjunto y en un puesto.
  expect(r.conjuntoConElViejo).toBe('23514')
  expect(r.puestoConElViejo).toBe('23514')
})
