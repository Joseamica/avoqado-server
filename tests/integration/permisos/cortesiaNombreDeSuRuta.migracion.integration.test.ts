/**
 * Permisos 4d-1, opción 3 (founder, 15-dic; hz:a3cf9914:D28): la migración `…_cortesia_da_el_nombre_de_su_ruta`, contra Postgres.
 *  - quien guardó SÓLO `tpv-orders:comp` recibe también `orders:comp` (regla 5), en conjuntos y en puestos con lista exacta;
 *  - no le quita nada a nadie: el servidor anterior sigue contestando a las terminales mientras se publica (Codex 4d código r4 #2);
 *  - sólo avanza la fecha de lo que cambió; una segunda corrida no toca nada.
 * Siembra DENTRO de una transacción que se deshace, corre la migración y comprueba. No deja nada cambiado.
 * Correr (base desechable, nunca av-db-25): por avq-verify, en la nube, con el comando de integración del CI.
 */
import '../../__helpers__/integration-setup'
import fs from 'fs'
import path from 'path'
import { Prisma, StaffRole } from '@prisma/client'
import prisma from '@/utils/prismaClient'

jest.setTimeout(60_000)

const MIGRACIONES = path.join(__dirname, '../../../prisma/migrations')
const carpeta = fs.readdirSync(MIGRACIONES).find(n => n.endsWith('_cortesia_da_el_nombre_de_su_ruta'))
if (!carpeta) throw new Error('Falta la migración …_cortesia_da_el_nombre_de_su_ruta')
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

const LISTAS: Record<string, string[]> = {
  soloViejo: ['orders:read', VIEJO],
  losDos: ['orders:comp', VIEJO, 'orders:read'],
  soloNuevo: ['orders:comp'],
  ninguno: ['orders:read'],
}
const DESPUES: Record<string, string[]> = {
  soloViejo: ['orders:read', VIEJO, 'orders:comp'],
  losDos: ['orders:comp', VIEJO, 'orders:read'],
  soloNuevo: ['orders:comp'],
  ninguno: ['orders:read'],
}
const PUESTOS: Record<string, StaffRole> = {
  soloViejo: StaffRole.MANAGER,
  losDos: StaffRole.ADMIN,
  soloNuevo: StaffRole.CASHIER,
  ninguno: StaffRole.WAITER,
}

it('da el nombre nuevo sólo a quien tenía el viejo sin él, sin quitarle nada a nadie, una sola vez', async () => {
  const r = await deshacer(async tx => {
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
    return { conjuntos, puestos, tocadasEnLaSegunda }
  })

  for (const clave of Object.keys(LISTAS)) {
    const conjunto = r.conjuntos.find(c => c.name === clave)!
    const puesto = r.puestos.find(p => p.role === PUESTOS[clave])!
    expect([clave, conjunto.permissions]).toEqual([clave, DESPUES[clave]])
    expect([clave, puesto.exactPermissions]).toEqual([clave, DESPUES[clave]])
    // Sólo avanza la fecha de lo que cambió: un editor abierto sobre lo demás sigue guardando sin «Recarga la página».
    const cambio = clave === 'soloViejo'
    expect([clave, conjunto.updatedAt.getTime() > ANTES.getTime()]).toEqual([clave, cambio])
    expect([clave, puesto.updatedAt.getTime() > ANTES.getTime()]).toEqual([clave, cambio])
  }
  expect(r.tocadasEnLaSegunda).toBe(0)
})
