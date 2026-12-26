/**
 * «Permisos como Square», fases 3c y 6 (hz:e255fb63:D3, hz:a3cf9914:D29): la base no acepta un puesto sin su fecha
 * (`CHECK ("exactSince" IS NOT NULL)`) y, desde `20261226100000_vrp_columnas_viejas_se_llenan_solas`, la pone ella sola: el SERVIDOR ya
 * no nombra las columnas viejas. `escrituraAbierta` depende de la marca `PlatformSettings.listasExactasDesde`, que puso la fase 3c.
 */
import '../../__helpers__/integration-setup'
import cuid from 'cuid'
import prisma from '@/utils/prismaClient'
import { StaffRole } from '@prisma/client'

import { escrituraAbierta } from '@/lib/permisosDelRol'

const CHECK = 'VenueRolePermission_exactSince_not_null'
const sello = `${Date.now()}${Math.random().toString(36).slice(2, 6)}`
let orgId: string | undefined
let venueId: string | undefined
let staffId: string | undefined

beforeAll(async () => {
  orgId = (
    await prisma.organization.create({
      data: { name: `ITEST Solo exactas ${sello}`, email: `itest-solo-exactas-${sello}@test.com`, phone: '5550000000' },
    })
  ).id
  venueId = (
    await prisma.venue.create({
      data: {
        name: `itest-solo-exactas-${sello}`,
        slug: `itest-solo-exactas-${sello}`,
        organizationId: orgId,
        timezone: 'America/Mexico_City',
      },
    })
  ).id
  staffId = (
    await prisma.staff.create({ data: { email: `itest-solo-exactas-${sello}@example.test`, firstName: 'Solo', lastName: 'Exactas' } })
  ).id
})

afterAll(async () => {
  try {
    // 🔴 Sin fixture no se limpia NADA: un filtro con venueId undefined borraría tablas enteras.
    if (venueId) {
      await prisma.venueRolePermission.deleteMany({ where: { venueId } })
      await prisma.venue.deleteMany({ where: { id: venueId } })
    }
    if (orgId) await prisma.organization.deleteMany({ where: { id: orgId } })
    if (staffId) await prisma.staff.deleteMany({ where: { id: staffId } })
  } finally {
    await prisma.$disconnect()
  }
})

describe('la base sólo acepta listas exactas (fase 3c)', () => {
  type Viejas = { permissions: string[]; deniedPermissions: string[]; exactSince: Date | null }
  const viejas = async (role: StaffRole) =>
    (
      await prisma.$queryRaw<Viejas[]>`
        SELECT permissions, "deniedPermissions", "exactSince" FROM "VenueRolePermission"
        WHERE "venueId" = ${venueId} AND role = ${role}::"StaffRole"`
    )[0]

  it('🔴 una fila que Prisma crea sin nombrar las columnas viejas entra, y la base las llena', async () => {
    const [{ antes }] = await prisma.$queryRaw<Array<{ antes: Date }>>`SELECT CURRENT_TIMESTAMP::timestamp AS antes`
    await prisma.venueRolePermission.create({
      data: { venueId: venueId!, role: StaffRole.CASHIER, exactPermissions: ['menu:read'], modifiedBy: staffId! },
    })
    const fila = await viejas(StaffRole.CASHIER)
    expect(fila).toMatchObject({ permissions: [], deniedPermissions: [] })
    expect(fila.exactSince!.getTime()).toBeGreaterThanOrEqual(antes.getTime())
  })

  it('🔴 `createMany` y `upsert` (duplicar una sucursal, guardar un puesto) también', async () => {
    await prisma.venueRolePermission.createMany({
      data: [{ venueId: venueId!, role: StaffRole.HOST, exactPermissions: ['menu:read'], modifiedBy: staffId! }],
    })
    const datos = { exactPermissions: ['orders:read'], modifiedBy: staffId! }
    await prisma.venueRolePermission.upsert({
      where: { venueId_role: { venueId: venueId!, role: StaffRole.VIEWER } },
      create: { venueId: venueId!, role: StaffRole.VIEWER, ...datos },
      update: datos,
    })
    for (const role of [StaffRole.HOST, StaffRole.VIEWER]) expect((await viejas(role)).exactSince).toBeInstanceOf(Date)
  })

  it('🔴 cambiar la lista no toca las columnas viejas: el SERVIDOR anterior sigue leyendo una lista exacta', async () => {
    const antes = await viejas(StaffRole.CASHIER)
    await prisma.venueRolePermission.update({
      where: { venueId_role: { venueId: venueId!, role: StaffRole.CASHIER } },
      data: { exactPermissions: ['menu:read', 'orders:read'] },
    })
    expect(await viejas(StaffRole.CASHIER)).toEqual(antes)
  })

  it('🔴 lo que escribe el SERVIDOR anterior (las seis columnas) sigue entrando', async () => {
    const lista = ['menu:read']
    await prisma.$executeRaw`
      INSERT INTO "VenueRolePermission" (id, "venueId", role, permissions, "deniedPermissions", "exactPermissions", "exactSince", "modifiedBy", "createdAt", "updatedAt")
      VALUES (${cuid()}, ${venueId}, 'KITCHEN', ARRAY[]::text[], ARRAY[]::text[], ${lista}, CURRENT_TIMESTAMP, ${staffId}, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`
    const fila = await prisma.venueRolePermission.findUniqueOrThrow({
      where: { venueId_role: { venueId: venueId!, role: StaffRole.KITCHEN } },
    })
    expect(fila.exactPermissions).toEqual(lista)
    expect(Object.keys(fila)).not.toEqual(expect.arrayContaining(['exactSince']))
  })

  it('🔴 dejar un puesto sin fecha a propósito no entra', async () => {
    await expect(
      prisma.$executeRaw`UPDATE "VenueRolePermission" SET "exactSince" = NULL WHERE "venueId" = ${venueId} AND role = 'CASHIER'`,
    ).rejects.toThrow(CHECK)
  })

  it('la restricción quedó validada (no sólo NOT VALID)', async () => {
    const r = await prisma.$queryRaw<Array<{ convalidated: boolean }>>`
      SELECT convalidated FROM pg_constraint WHERE conname = ${CHECK} AND conrelid = '"VenueRolePermission"'::regclass`
    expect(r).toEqual([{ convalidated: true }])
  })

  it('🔴 con el CHECK puesto la escritura nueva está abierta (la marca existe)', async () => {
    expect(await escrituraAbierta(prisma)).toBe(true)
  })
})
