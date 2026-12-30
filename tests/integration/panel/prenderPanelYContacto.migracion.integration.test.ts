/**
 * hz:e255fb63:D1 · La migración que prende «Ver teléfono y correo del cliente» y «Entrar al panel», contra Postgres REAL y con el evaluador
 * real: a nadie de un negocio que ya existía se le quita nada y sólo se ganan esos dos permisos.
 */
import { readFileSync } from 'fs'
import { join } from 'path'
import { StaffRole } from '@prisma/client'
import { efectivosDeFila, filaConcede, LO_QUE_YA_TENIAN, permisosConocidos, SELECT_FILA_DE_ROL } from '@/lib/permisosDelRol'
import { permissionListGrants } from '@/lib/permissions'
import prisma from '@/utils/prismaClient'

const url = new URL(process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL ?? '')
// Escribe en TODOS los negocios de la base: nunca en la compartida.
if (!['localhost', '127.0.0.1'].includes(url.hostname) || /\/av-db-25$/.test(url.pathname)) throw new Error('Sólo en una base desechable')

const SQL = readFileSync(join(__dirname, '../../../prisma/migrations/20261230100000_prender_panel_y_contacto/migration.sql'), 'utf8')
const correr = async () => {
  const cuerpo = SQL.replace(/^--.*$/gm, '')
    .split(/;\s*\n/)
    .map(s => s.trim())
  const pasos = cuerpo.filter(s => s && !/^(BEGIN|COMMIT)$/.test(s))
  await prisma.$transaction(async tx => {
    for (const paso of pasos) await tx.$executeRawUnsafe(paso)
  })
}
const { WAITER, CASHIER, KITCHEN, HOST, MANAGER, OWNER } = StaffRole
const RUN = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
const VIEJA = new Date('2026-01-01T00:00:00Z')
let orgId: string
let venueId: string
let sinGente: string
let deLaOrg: string
let duena: string

beforeAll(async () => {
  const org = await prisma.organization.create({ data: { name: RUN, email: `m-${RUN}@x.test`, phone: '5500000000' } })
  orgId = org.id
  const otra = await prisma.organization.create({ data: { name: `${RUN}2`, email: `m2-${RUN}@x.test`, phone: '5500000000' } })
  const sucursal = async (n: string, organizationId = orgId) =>
    (await prisma.venue.create({ data: { organizationId, name: n, slug: `${n}-${RUN}`, seatCapExempt: true } })).id
  venueId = await sucursal('con-equipo')
  deLaOrg = await sucursal('solo-dueno-de-org')
  sinGente = await sucursal('sin-gente', otra.id)
  const persona = async (n: string, role: StaffRole, org: 'OWNER' | 'MEMBER') =>
    (
      await prisma.staff.create({
        data: {
          email: `${n}-${RUN}@x.test`,
          firstName: n,
          lastName: 'P',
          venues: { create: { venueId, role } },
          organizations: { create: { organizationId: orgId, role: org, isPrimary: true } },
        },
      })
    ).id
  await persona('mesero', WAITER, 'MEMBER')
  duena = await persona('duena', OWNER, 'OWNER')
})

afterAll(async () => {
  const venues = { id: { in: [venueId, sinGente, deLaOrg] } }
  const orgs = (await prisma.venue.findMany({ where: venues, select: { organizationId: true } })).map(v => v.organizationId)
  await prisma.permissionSet.deleteMany({ where: { venueId } })
  await prisma.staffVenue.deleteMany({ where: { venueId } })
  await prisma.staffOrganization.deleteMany({ where: { organizationId: orgId } })
  await prisma.venue.deleteMany({ where: venues })
  await prisma.staff.deleteMany({ where: { email: { endsWith: `-${RUN}@x.test` } } })
  await prisma.organization.deleteMany({ where: { id: { in: orgs } } })
})

const fila = (role: StaffRole, v = venueId) =>
  prisma.venueRolePermission.findUnique({
    where: { venueId_role: { venueId: v, role } },
    select: { ...SELECT_FILA_DE_ROL, modifiedBy: true, id: true, updatedAt: true },
  })

it('🔴 las listas guardadas y los conjuntos ganan las dos y no pierden nada; lo que ya las cubría no se repite', async () => {
  const listas: [StaffRole, string[]][] = [
    [HOST, []],
    [CASHIER, ['orders:read']],
    [MANAGER, ['customers:*', 'panel:access']],
    [OWNER, ['*:*']],
  ]
  await prisma.venueRolePermission.createMany({
    data: listas.map(([role, exactPermissions]) => ({ venueId, role, exactPermissions, modifiedBy: duena, updatedAt: VIEJA })),
  })
  const conjuntos = [[], ['menu:read'], ['customers:*'], ['*:*']]
  await prisma.permissionSet.createMany({
    data: conjuntos.map((permissions, i) => ({ venueId, name: `c${i}`, permissions, createdBy: duena, updatedAt: VIEJA })),
  })
  await correr()

  for (const [role, antes] of listas) {
    const f = (await fila(role))!
    const ahora = efectivosDeFila(role, f)
    for (const p of LO_QUE_YA_TENIAN) expect([role, p, filaConcede(role, f, p)]).toEqual([role, p, true])
    const gana = permisosConocidos().filter(p => permissionListGrants(ahora, p) && !permissionListGrants(antes, p))
    const pierde = permisosConocidos().filter(p => !permissionListGrants(ahora, p) && permissionListGrants(antes, p))
    expect([role, pierde, gana.filter(p => !LO_QUE_YA_TENIAN.includes(p))]).toEqual([role, [], []])
    expect(f.fabricaConContacto).toBe(false)
  }
  expect((await fila(MANAGER))!.exactPermissions).toEqual(['customers:*', 'panel:access'])
  expect((await fila(OWNER))!.exactPermissions).toEqual(['*:*'])
  // Una pestaña abierta en ese momento debe recibir «cambió, recarga»: la versión del puesto es `updatedAt`.
  expect((await fila(CASHIER))!.updatedAt.getTime()).toBeGreaterThan(VIEJA.getTime())
  const sets = await prisma.permissionSet.findMany({ where: { venueId }, orderBy: { name: 'asc' } })
  expect(sets.map(s => s.permissions)).toEqual([
    [...LO_QUE_YA_TENIAN],
    ['menu:read', ...LO_QUE_YA_TENIAN],
    ['customers:*', 'panel:access'],
    ['*:*'],
  ])
})

it('🔴 mesero y cocina sin lista: su fila de fábrica con las dos, a nombre del dueño, y sin contar como personalizada', async () => {
  for (const role of [WAITER, KITCHEN]) {
    const f = (await fila(role))!
    expect(f).toMatchObject({ fabricaConContacto: true, modifiedBy: duena })
    expect(f.id).toMatch(/^c[a-z0-9]{24}$/)
    expect(efectivosDeFila(role, f)).toEqual([...efectivosDeFila(role, null), ...LO_QUE_YA_TENIAN])
    // Un SERVIDOR de antes de la marca lee esta lista: debe decir lo mismo.
    expect([...f.exactPermissions].sort()).toEqual([...new Set(efectivosDeFila(role, f))].sort())
  }
  // Un negocio cuyo dueño sólo está en la organización también las recibe; uno sin nadie no tiene a quién quitarle nada.
  expect((await fila(CASHIER, deLaOrg))!.modifiedBy).toBe(duena)
  expect(await fila(CASHIER, sinGente)).toBeNull()
})

it('correrla otra vez no cambia nada', async () => {
  const todo = async () => [
    await prisma.venueRolePermission.findMany({
      where: { venueId },
      select: { id: true, ...SELECT_FILA_DE_ROL, updatedAt: true },
      orderBy: { id: 'asc' },
    }),
    await prisma.permissionSet.findMany({ where: { venueId }, orderBy: { id: 'asc' } }),
  ]
  const antes = await todo()
  await correr()
  expect(await todo()).toEqual(antes)
})
