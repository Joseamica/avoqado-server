/**
 * hz:bbceb700:D9: la migración que da «Cobros por servicio» a los puestos y conjuntos guardados que hoy ven o cambian las «Formas de pago».
 * Todo corre en una transacción que se deshace.
 */
import '../../__helpers__/integration-setup'
import fs from 'fs'
import path from 'path'
import { Prisma, StaffRole } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { SELECT_FILA_DE_ROL, SIN_PERMISOS, filaConcede } from '@/lib/permisosDelRol'

jest.setTimeout(60_000)

const SQL = fs.readFileSync(
  path.join(__dirname, '../../../prisma/migrations/20261223190000_permiso_cobros_por_servicio/migration.sql'),
  'utf8',
)
const SENTENCIAS = SQL.replace(/--.*$/gm, '')
  .split(';')
  .map(x => x.trim())
  .filter(x => x && !/^(BEGIN|COMMIT)$/i.test(x))
const VER = 'service-charges:read'
const CAMBIAR = 'service-charges:manage'
const sello = `${Date.now()}${Math.random().toString(36).slice(2, 6)}`

class Deshacer extends Error {}

it('ve quien veía Formas de pago, cambia quien las cambiaba, no toca a los demás y es idempotente', async () => {
  let revisado = false
  const corrida = prisma.$transaction(
    async (tx: Prisma.TransactionClient) => {
      const org = await tx.organization.create({ data: { name: `ITEST ${sello}`, email: `itest-${sello}@test.com`, phone: '5550000000' } })
      const venue = await tx.venue.create({ data: { name: `itest-${sello}`, slug: `itest-${sello}`, organizationId: org.id } })
      const staff = await tx.staff.create({ data: { email: `itest-${sello}@staff.test`, firstName: 'A', lastName: 'B' } })
      const filas: Array<[StaffRole, string[], string[]]> = [
        [StaffRole.MANAGER, ['tender-types:read'], ['tender-types:read', VER]],
        [StaffRole.ADMIN, ['tender-types:read', 'tender-types:manage'], ['tender-types:read', 'tender-types:manage', VER, CAMBIAR]],
        [StaffRole.OWNER, ['*:*'], ['*:*']],
        [StaffRole.HOST, ['tender-types:*'], ['tender-types:*', VER, CAMBIAR]],
        [StaffRole.CASHIER, ['orders:read'], ['orders:read']],
        [StaffRole.WAITER, [SIN_PERMISOS], [SIN_PERMISOS]],
      ]
      for (const [role, exactPermissions] of filas) {
        await tx.venueRolePermission.create({
          data: {
            venueId: venue.id,
            role,
            modifiedBy: staff.id,
            permissions: [],
            deniedPermissions: [],
            exactPermissions,
            exactSince: new Date(),
          },
        })
      }
      const conjunto = await tx.permissionSet.create({
        data: { venueId: venue.id, name: `itest-${sello}`, permissions: ['tender-types:manage'], createdBy: staff.id },
      })
      for (const x of SENTENCIAS) await tx.$executeRawUnsafe(x)
      const leer = async () =>
        (
          await tx.venueRolePermission.findMany({ where: { venueId: venue.id }, select: { role: true, ...SELECT_FILA_DE_ROL }, take: 10 })
        ).reduce((m, r) => m.set(r.role, r), new Map<StaffRole, any>())
      const queda = await leer()
      for (const [role, , esperado] of filas) expect([role, queda.get(role).exactPermissions]).toEqual([role, esperado])
      expect(filaConcede(StaffRole.MANAGER, queda.get(StaffRole.MANAGER), CAMBIAR)).toBe(false)
      expect(filaConcede(StaffRole.OWNER, queda.get(StaffRole.OWNER), CAMBIAR)).toBe(true)
      expect((await tx.permissionSet.findUniqueOrThrow({ where: { id: conjunto.id } })).permissions).toEqual([
        'tender-types:manage',
        VER,
        CAMBIAR,
      ])
      for (const x of SENTENCIAS.filter(s => /^UPDATE/i.test(s))) expect(await tx.$executeRawUnsafe(x)).toBe(0)
      revisado = true
      throw new Deshacer()
    },
    { timeout: 45_000 },
  )
  await expect(corrida).rejects.toBeInstanceOf(Deshacer)
  expect(revisado).toBe(true)
})
