/**
 * «Restaurar» la configuración de TPV de la organización también apaga la ubicación de los promotores en sus sucursales
 * (hz:c2377907:D1). Guardar la baja físicamente a cada `VenueSettings`, que es lo que lee la compuerta del ping: si restaurar
 * sólo borra la fila de la organización, el panel la enseña apagada y se sigue guardando dónde está cada promotor.
 *
 * Correr (va a la nube con su base propia; nunca contra av-db-25):
 *   npx jest --selectProjects=integration --testPathPattern restaurarApagaUbicacion --ci
 */
import { randomUUID } from 'crypto'
import prisma from '@/utils/prismaClient'
import { organizationDashboardService } from '@/services/organization-dashboard/organizationDashboard.service'
import { recordPromoterPing } from '@/services/promoters/promoterLocation.service'

const sufijo = randomUUID().slice(0, 8)
const FABRICA = { trackPromoterLocation: false, promoterLocationStartHour: 11, promoterLocationEndHour: 18 }
const PRENDIDA = { trackPromoterLocation: true, promoterLocationStartHour: 0, promoterLocationEndHour: 24 }
const orgIds: string[] = []
let orgId: string
let otraOrgId: string
let tiendas: string[]
let tiendaAjena: string

async function organizacion(clave: string, sucursales: number) {
  const org = await prisma.organization.create({
    data: { name: `Negocio de prueba ${clave}`, email: `${clave}-${sufijo}@example.test`, phone: '5500000000' },
  })
  orgIds.push(org.id)
  const ids: string[] = []
  for (let i = 0; i < sucursales; i++) {
    ids.push((await prisma.venue.create({ data: { organizationId: org.id, name: `Tienda ${i}`, slug: `${clave}-${i}-${sufijo}` } })).id)
  }
  return { id: org.id, ids }
}

const ubicacionDe = (venueId: string) =>
  prisma.venueSettings.findUnique({
    where: { venueId },
    select: { trackPromoterLocation: true, promoterLocationStartHour: true, promoterLocationEndHour: true },
  })
const ping = (venueId: string) =>
  recordPromoterPing({ venueId, staffId: 'sin-persona', latitude: 19.4, longitude: -99.1, capturedAt: new Date() })

beforeEach(async () => {
  const propia = await organizacion(`restaurar-${randomUUID().slice(0, 4)}`, 2)
  const ajena = await organizacion(`ajena-${randomUUID().slice(0, 4)}`, 1)
  orgId = propia.id
  tiendas = propia.ids
  otraOrgId = ajena.id
  tiendaAjena = ajena.ids[0]
  await organizationDashboardService.upsertOrgAttendanceConfig(orgId, PRENDIDA)
  await organizationDashboardService.upsertOrgAttendanceConfig(otraOrgId, PRENDIDA)
})

afterAll(async () => {
  if (orgIds.length === 0) return
  await prisma.venue.deleteMany({ where: { organizationId: { in: orgIds } } })
  await prisma.organization.deleteMany({ where: { id: { in: orgIds } } })
})

describe('deleteOrgAttendanceConfig — la ubicación de los promotores', () => {
  it('🔴 deja las sucursales de fábrica, también la personalizada, y la compuerta rechaza el ping', async () => {
    await organizationDashboardService.updateVenuePromoterLocationSettings(orgId, tiendas[1], {
      promoterLocationStartHour: 9,
      promoterLocationEndHour: 20,
    })
    await prisma.venueSettings.update({ where: { venueId: tiendas[0] }, data: { geofenceRadiusMeters: 750 } })

    await organizationDashboardService.deleteOrgAttendanceConfig(orgId, undefined)

    expect(await organizationDashboardService.getOrgAttendanceConfig(orgId)).toBeNull()
    for (const tienda of tiendas) {
      expect(await ubicacionDe(tienda)).toEqual(FABRICA)
      await expect(ping(tienda)).rejects.toThrow('El seguimiento de ubicación no está habilitado')
    }
    // Lo demás de la sucursal no se toca.
    expect((await prisma.venueSettings.findUnique({ where: { venueId: tiendas[0] } }))?.geofenceRadiusMeters).toBe(750)
  })

  it('no toca a las sucursales de otra organización', async () => {
    await organizationDashboardService.deleteOrgAttendanceConfig(orgId, undefined)

    expect(await ubicacionDe(tiendaAjena)).toEqual(PRENDIDA)
    expect(await organizationDashboardService.getOrgAttendanceConfig(otraOrgId)).not.toBeNull()
  })

  it('si la fila de la organización ya no existe, apaga las sucursales que quedaron prendidas', async () => {
    await prisma.organizationAttendanceConfig.deleteMany({ where: { organizationId: orgId } }) // como lo dejaba el error

    await organizationDashboardService.deleteOrgAttendanceConfig(orgId, undefined)

    for (const tienda of tiendas) expect(await ubicacionDe(tienda)).toEqual(FABRICA)
  })
})
