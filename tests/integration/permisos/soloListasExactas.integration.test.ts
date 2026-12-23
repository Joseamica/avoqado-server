/**
 * «Permisos como Square», fase 3c (hz:e255fb63:D3): la base ya no acepta filas heredadas de `VenueRolePermission`.
 *
 * `CHECK ("exactSince" IS NOT NULL)` en dos migraciones (`…_vrp_solo_listas_exactas_agregar` lo pone NOT VALID, `…_validar` lo
 * valida). La de agregar pone además la marca `PlatformSettings.listasExactasDesde` si faltaba: una base con el CHECK y sin la
 * marca dejaría «Roles y permisos» sin camino para guardar (el editor nuevo espera la marca y el panel viejo escribiría una
 * heredada que la base rechaza). Cómo se comportan las dos migraciones (heredadas, candado, repetirlas):
 * `migracionSoloListasExactas.integration.test.ts`.
 */
import '../../__helpers__/integration-setup'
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
  it('🔴 una fila heredada (sin exactSince) no entra', async () => {
    await expect(
      prisma.venueRolePermission.create({
        data: { venueId: venueId!, role: StaffRole.WAITER, permissions: ['menu:read'], deniedPermissions: [], modifiedBy: staffId! },
      }),
    ).rejects.toThrow(CHECK)
    expect(await prisma.venueRolePermission.count({ where: { venueId: venueId! } })).toBe(0)
  })

  it('🔴 una lista exacta entra, y no se puede volver heredada', async () => {
    await prisma.venueRolePermission.create({
      data: {
        venueId: venueId!,
        role: StaffRole.CASHIER,
        permissions: [],
        exactPermissions: ['menu:read'],
        exactSince: new Date(),
        modifiedBy: staffId!,
      },
    })
    await expect(
      prisma.venueRolePermission.update({
        where: { venueId_role: { venueId: venueId!, role: StaffRole.CASHIER } },
        data: { exactSince: null },
      }),
    ).rejects.toThrow(CHECK)
    const fila = await prisma.venueRolePermission.findUniqueOrThrow({
      where: { venueId_role: { venueId: venueId!, role: StaffRole.CASHIER } },
    })
    expect(fila.exactSince).toBeInstanceOf(Date)
    expect(fila.exactPermissions).toEqual(['menu:read'])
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
