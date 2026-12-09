/**
 * Varias cajas (hz:de3ca3e4:D1, Task 11, D-M12): la migración de datos que da «Administrar cajas» (`cash-registers:manage`) a las
 * filas GUARDADAS de GERENTE, ADMINISTRADOR y DUEÑO, contra Postgres real.
 *  - un GERENTE con lista exacta lo recibe (y el lector único se lo concede); una segunda corrida no lo duplica;
 *  - un puesto que el dueño dejó SIN permisos no lo recibe, ni otro puesto (CAJERO); un comodín que ya lo cubre no se toca.
 * Desde «Permisos como Square» f3c (CHECK `VenueRolePermission_exactSince_not_null`) ya no existen filas heredadas: todas las filas
 * de estas pruebas son listas exactas. La rama heredada del UPDATE queda para las bases que corrieron esta migración antes del CHECK.
 * Todo corre en una transacción que se deshace: no deja filas cambiadas en la base.
 * Correr (base desechable, nunca av-db-25): por avq-verify, en la nube, con el comando de integración del CI.
 */
import '../../__helpers__/integration-setup'
import fs from 'fs'
import path from 'path'
import { Prisma, StaffRole } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { SELECT_FILA_DE_ROL, SIN_PERMISOS, candadoDelPuesto, filaConcede } from '@/lib/permisosDelRol'

jest.setTimeout(60_000)

const MIGRACIONES = path.join(__dirname, '../../../prisma/migrations')
const carpeta = fs.readdirSync(MIGRACIONES).find(n => n.endsWith('_permiso_administrar_cajas'))
if (!carpeta) throw new Error('Falta la migración …_permiso_administrar_cajas')
const SQL = fs.readFileSync(path.join(MIGRACIONES, carpeta, 'migration.sql'), 'utf8')
const PERMISO = 'cash-registers:manage'
/** Las sentencias de la migración sin `BEGIN`/`COMMIT` (las pruebas las corren dentro de su propia transacción). */
const SENTENCIAS = SQL.replace(/--.*$/gm, '')
  .split(';')
  .map(x => x.trim())
  .filter(x => x && !/^(BEGIN|COMMIT)$/i.test(x))
const UPDATE = SENTENCIAS.find(x => /^UPDATE/i.test(x))!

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
  await prisma.venueRolePermission.deleteMany({ where: { venue: { organizationId: orgId } } })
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

it('da el permiso a GERENTE/ADMIN/DUEÑO guardados, respeta «sin permisos» y un comodín, y es idempotente', async () => {
  const ahora = new Date()
  const filas = [
    { role: StaffRole.MANAGER, exactPermissions: ['shifts:read', 'tpv:read'], exactSince: ahora, permissions: [] as string[] },
    { role: StaffRole.ADMIN, exactPermissions: ['reports:read', '*:*'], exactSince: ahora, permissions: [] as string[] },
    { role: StaffRole.OWNER, exactPermissions: [SIN_PERMISOS], exactSince: ahora, permissions: [] as string[] },
    { role: StaffRole.CASHIER, exactPermissions: ['shifts:read', 'shifts:update'], exactSince: ahora, permissions: [] as string[] },
  ]
  for (const f of filas) {
    await prisma.venueRolePermission.create({ data: { venueId, modifiedBy: staffId, deniedPermissions: [], ...f } })
  }

  const { primera, segunda, tocadasEnLaSegunda } = await deshacer(async tx => {
    const leer = () => tx.venueRolePermission.findMany({ where: { venueId }, select: { role: true, ...SELECT_FILA_DE_ROL }, take: 10 })
    for (const x of SENTENCIAS) await tx.$executeRawUnsafe(x)
    const primera = await leer()
    const tocadasEnLaSegunda = await tx.$executeRawUnsafe(UPDATE)
    return { primera, segunda: await leer(), tocadasEnLaSegunda }
  })

  const de = (rs: typeof primera, role: StaffRole) => rs.find(r => r.role === role)!
  // GERENTE con lista exacta: lo recibe y el lector único se lo concede.
  expect(de(primera, StaffRole.MANAGER).exactPermissions).toEqual(['shifts:read', 'tpv:read', PERMISO])
  expect(filaConcede(StaffRole.MANAGER, de(primera, StaffRole.MANAGER), PERMISO)).toBe(true)
  // ADMIN con el comodín de todo: ya lo cubre; su lista no se toca.
  expect(de(primera, StaffRole.ADMIN).exactPermissions).toEqual(['reports:read', '*:*'])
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

// Codex vc-codigo-r1 #9: el DUEÑO guarda otra casilla del GERENTE mientras corre la migración. La migración espera el candado del
// editor (aparta la tabla como el script de listas exactas) y suma el permiso sobre lo que el editor guardó: no se pierde.
it('no se cruza con «Guardar» del editor de roles: espera a que termine y el permiso no se pierde', async () => {
  const otro = (
    await prisma.venue.create({ data: { name: `itest-cajas-b-${sello}`, slug: `itest-cajas-b-${sello}`, organizationId: orgId } })
  ).id
  const donde = { venueId_role: { venueId: otro, role: StaffRole.MANAGER } }
  await prisma.venueRolePermission.create({
    data: {
      venueId: otro,
      role: StaffRole.MANAGER,
      modifiedBy: staffId,
      deniedPermissions: [],
      permissions: [],
      exactPermissions: ['tpv:read'],
      exactSince: new Date(),
    },
  })
  let leyo!: () => void
  const yaLeyo = new Promise<void>(r => (leyo = r))
  let soltar!: () => void
  const guardar = new Promise<void>(r => (soltar = r))
  const editor = prisma.$transaction(
    async tx => {
      await candadoDelPuesto(tx, otro, StaffRole.MANAGER)
      const leida = await tx.venueRolePermission.findUniqueOrThrow({ where: donde, select: { exactPermissions: true } })
      leyo()
      await guardar
      await tx.venueRolePermission.update({ where: donde, data: { exactPermissions: [...leida.exactPermissions, 'reports:read'] } })
    },
    { timeout: 30_000 },
  )
  await yaLeyo
  // La migración, acotada a este negocio para no tocar filas de otras pruebas.
  const migracion = prisma.$transaction(
    async tx => {
      for (const x of SENTENCIAS) await tx.$executeRawUnsafe(x === UPDATE ? `${x} AND "venueId" = '${otro}'` : x)
    },
    { timeout: 30_000 },
  )
  const antesDeGuardar = await Promise.race([migracion.then(() => 'terminó'), new Promise(r => setTimeout(() => r('esperando'), 1_000))])
  soltar()
  await editor
  await migracion

  const final = await prisma.venueRolePermission.findUniqueOrThrow({ where: donde, select: { exactPermissions: true } })
  expect(final.exactPermissions).toEqual(['tpv:read', 'reports:read', PERMISO])
  expect(antesDeGuardar).toBe('esperando')
})

// Codex vc-codigo-r2 #3: «Administrar cajas» sólo se usa en la ficha del aparato, que pide «Ver aparatos» (`tpv:read`). La migración no
// crea un puesto con «Administrar cajas» que no puede abrir esa ficha: en una lista EXACTA sólo lo da donde el puesto ya ve los aparatos
// (lo que el editor prende junto, `DEPENDENCIAS_DEL_EDITOR`), también por un comodín de lectura, y no lo repite si un comodín de cajas
// ya lo cubre.
it('sólo da «Administrar cajas» a puestos que ya pueden abrir la ficha del aparato («Ver aparatos»)', async () => {
  const ahora = new Date()
  const venues: Record<string, string> = {}
  for (const k of ['sinVer', 'comodin', 'lecturaComodin', 'cajasComodin']) {
    venues[k] = (
      await prisma.venue.create({ data: { name: `itest-cajas-${k}-${sello}`, slug: `itest-cajas-${k}-${sello}`, organizationId: orgId } })
    ).id
  }
  const filas = [
    // GERENTE exacto que el dueño dejó SIN «Ver aparatos».
    { venueId: venues.sinVer, role: StaffRole.MANAGER, exactPermissions: ['shifts:read'], exactSince: ahora, permissions: [] as string[] },
    // GERENTE exacto con el comodín de aparatos: sí ve la ficha.
    { venueId: venues.comodin, role: StaffRole.MANAGER, exactPermissions: ['tpv:*'], exactSince: ahora, permissions: [] as string[] },
    // GERENTE exacto que ve todo lo de lectura (`*:read` cubre «Ver aparatos»).
    {
      venueId: venues.lecturaComodin,
      role: StaffRole.MANAGER,
      exactPermissions: ['*:read'],
      exactSince: ahora,
      permissions: [] as string[],
    },
    // GERENTE exacto con el comodín de cajas: ya lo tiene; no se repite.
    {
      venueId: venues.cajasComodin,
      role: StaffRole.MANAGER,
      exactPermissions: ['tpv:read', 'cash-registers:*'],
      exactSince: ahora,
      permissions: [] as string[],
    },
  ]
  for (const f of filas) {
    await prisma.venueRolePermission.create({ data: { modifiedBy: staffId, deniedPermissions: [], ...f } })
  }

  const { primera, tocadasEnLaSegunda } = await deshacer(async tx => {
    for (const x of SENTENCIAS) await tx.$executeRawUnsafe(x)
    const primera = await tx.venueRolePermission.findMany({
      where: { venueId: { in: Object.values(venues) } },
      select: { venueId: true, role: true, ...SELECT_FILA_DE_ROL },
      take: 10,
    })
    return { primera, tocadasEnLaSegunda: await tx.$executeRawUnsafe(UPDATE) }
  })
  const de = (k: string) => primera.find(r => r.venueId === venues[k])!

  expect(de('sinVer').exactPermissions).toEqual(['shifts:read'])
  expect(filaConcede(StaffRole.MANAGER, de('sinVer'), PERMISO)).toBe(false)
  expect(de('comodin').exactPermissions).toEqual(['tpv:*', PERMISO])
  expect(filaConcede(StaffRole.MANAGER, de('comodin'), PERMISO)).toBe(true)
  expect(de('lecturaComodin').exactPermissions).toEqual(['*:read', PERMISO])
  expect(filaConcede(StaffRole.MANAGER, de('lecturaComodin'), PERMISO)).toBe(true)
  expect(de('cajasComodin').exactPermissions).toEqual(['tpv:read', 'cash-registers:*'])
  expect(filaConcede(StaffRole.MANAGER, de('cajasComodin'), PERMISO)).toBe(true)
  expect(tocadasEnLaSegunda).toBe(0)
})
