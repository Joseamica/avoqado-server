/**
 * hz:0e9fdf20:D25: al partir `reservations:update`, todo puesto o conjunto GUARDADO que hoy puede guardar los ajustes de reservas lo sigue
 * pudiendo, y nadie más lo recibe. Todo corre en una transacción que se deshace.
 */
import '../../__helpers__/integration-setup'
import fs from 'fs'
import path from 'path'
import { Prisma, StaffRole } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { evaluatePermissionList } from '@/lib/permissions'
import { SELECT_FILA_DE_ROL, SIN_PERMISOS, filaConcede } from '@/lib/permisosDelRol'

jest.setTimeout(60_000)

const SQL = fs.readFileSync(
  path.join(__dirname, '../../../prisma/migrations/20261228210000_permiso_configurar_reservaciones/migration.sql'),
  'utf8',
)
const SENTENCIAS = SQL.replace(/--.*$/gm, '')
  .split(';')
  .map(x => x.trim())
  .filter(x => x && !/^(BEGIN|COMMIT)$/i.test(x))
const ANTES = 'reservations:update'
const NUEVO = 'reservations:configure'
const sello = `${Date.now()}${Math.random().toString(36).slice(2, 6)}`

class Deshacer extends Error {}

it('🔴 quien guardaba los ajustes los sigue guardando, nadie más gana la casilla y es idempotente', async () => {
  let revisado = false
  const corrida = prisma.$transaction(
    async (tx: Prisma.TransactionClient) => {
      const org = await tx.organization.create({ data: { name: `ITEST ${sello}`, email: `itest-${sello}@test.com`, phone: '5550000000' } })
      const venue = await tx.venue.create({ data: { name: `itest-${sello}`, slug: `itest-${sello}`, organizationId: org.id } })
      const staff = await tx.staff.create({ data: { email: `itest-${sello}@staff.test`, firstName: 'A', lastName: 'B' } })
      const filas: Array<[StaffRole, string[]]> = [
        [StaffRole.MANAGER, ['reservations:read', ANTES]],
        [StaffRole.WAITER, ['*:update']],
        [StaffRole.ADMIN, ['reservations:*']],
        [StaffRole.OWNER, ['*:*']],
        [StaffRole.HOST, ['reservations:read', 'reservations:create', 'reservations:cancel']],
        [StaffRole.CASHIER, ['payments:create', '*:read']],
        [StaffRole.VIEWER, [SIN_PERMISOS]],
      ]
      for (const [role, exactPermissions] of filas) {
        await tx.venueRolePermission.create({ data: { venueId: venue.id, role, modifiedBy: staff.id, exactPermissions } })
      }
      const conjuntos: string[][] = [['reservations:read', ANTES], ['reservations:read'], ['reservations:*'], ['*:update']]
      const ids: string[] = []
      for (const [i, permissions] of conjuntos.entries()) {
        const c = await tx.permissionSet.create({
          data: { venueId: venue.id, name: `itest-${sello}-${i}`, permissions, createdBy: staff.id },
        })
        ids.push(c.id)
      }
      const fechaDelDueno = async () =>
        (await tx.venueRolePermission.findFirstOrThrow({ where: { venueId: venue.id, role: StaffRole.OWNER } })).updatedAt.getTime()
      const fechaAntes = await fechaDelDueno()

      for (const x of SENTENCIAS) await tx.$executeRawUnsafe(x)

      const leidas = await tx.venueRolePermission.findMany({
        where: { venueId: venue.id },
        select: { role: true, ...SELECT_FILA_DE_ROL },
        take: 10,
      })
      for (const [role, lista] of filas) {
        const queda = leidas.find(r => r.role === role)! as any
        const podia = filaConcede(role, { exactPermissions: lista } as any, ANTES)
        // Ni gana ni pierde, y lo demás de su lista no se mueve.
        expect([role, filaConcede(role, queda, NUEVO)]).toEqual([role, podia])
        expect([role, queda.exactPermissions.filter((p: string) => p !== NUEVO)]).toEqual([role, lista])
      }
      for (const [i, lista] of conjuntos.entries()) {
        const queda = await tx.permissionSet.findUniqueOrThrow({ where: { id: ids[i] } })
        expect([lista, evaluatePermissionList(queda.permissions, NUEVO)]).toEqual([lista, evaluatePermissionList(lista, ANTES)])
        expect(queda.permissions.filter(p => p !== NUEVO)).toEqual(lista)
      }
      // Un editor abierto desde antes sobre un puesto con comodín tiene que recargar.
      expect(await fechaDelDueno()).toBeGreaterThan(fechaAntes)

      for (const x of SENTENCIAS.filter(s => /array_append/i.test(s))) expect(await tx.$executeRawUnsafe(x)).toBe(0)
      revisado = true
      throw new Deshacer()
    },
    { timeout: 45_000 },
  )
  await expect(corrida).rejects.toBeInstanceOf(Deshacer)
  expect(revisado).toBe(true)
})
