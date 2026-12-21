/**
 * hz:1d254750:D1 · Editar una geovalla tronaba con 500: el cuerpo se esparcía tal cual en `geofenceRule.update` y Prisma
 * no conoce latitude, action, active… Contra Postgres de verdad, porque un mock de Prisma no ve ese error.
 */
jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn().mockResolvedValue(undefined) }))

import prisma from '@/utils/prismaClient'
import { createGeofenceRule, updateGeofenceRule } from '@/controllers/dashboard/tpv-command.dashboard.controller'

const SUF = `geo_${Date.now()}`
let orgId: string
let venueId: string

const correr = async (fn: any, params: Record<string, string>, body: Record<string, unknown>) => {
  const req: any = { params: { venueId, ...params }, body, authContext: { userId: 'staff-prueba' } }
  const res: any = { status: jest.fn().mockReturnThis(), json: jest.fn() }
  const next = jest.fn()
  await fn(req, res, next)
  return { error: next.mock.calls[0]?.[0], data: res.json.mock.calls[0]?.[0]?.data }
}

const crear = () =>
  correr(
    createGeofenceRule,
    {},
    {
      name: 'Bodega',
      latitude: 19.4,
      longitude: -99.1,
      radiusMeters: 100,
      triggerType: 'EXIT',
      action: 'LOCK',
      payload: { message: 'Fuera' },
      active: true,
    },
  )

beforeAll(async () => {
  const org = await prisma.organization.create({ data: { name: `Geo Org ${SUF}`, email: `${SUF}@test.local`, phone: '0000000000' } })
  orgId = org.id
  venueId = (await prisma.venue.create({ data: { organizationId: orgId, name: `Geo ${SUF}`, slug: `geo-${SUF}` } })).id
})

afterAll(async () => {
  if (venueId) {
    await prisma.geofenceRule.deleteMany({ where: { venueId } })
    await prisma.venue.deleteMany({ where: { id: venueId } })
  }
  if (orgId) await prisma.organization.delete({ where: { id: orgId } })
})

describe('editar una geovalla (Postgres real)', () => {
  it('🔴 cambiar ubicación, estado y acción guarda cada cosa en su columna, sin 500', async () => {
    const { data: regla } = await crear()
    const { error } = await correr(
      updateGeofenceRule,
      { ruleId: regla.id },
      { latitude: 20.5, longitude: -100.2, active: false, action: 'MAINTENANCE_MODE', terminalIds: [] },
    )
    expect(error).toBeUndefined()
    const guardada = await prisma.geofenceRule.findUniqueOrThrow({ where: { id: regla.id } })
    expect(guardada).toMatchObject({
      centerLat: 20.5,
      centerLng: -100.2,
      enabled: false,
      onExit: 'MAINTENANCE_MODE',
      onEnter: null,
      terminalId: null,
    })
    expect(guardada.onExitPayload).toEqual({ message: 'Fuera' }) // sin payload nuevo, se conserva
  })

  it('🔴 cambiar el disparador mueve la orden y su payload al otro lado', async () => {
    const { data: regla } = await crear()
    const { error } = await correr(updateGeofenceRule, { ruleId: regla.id }, { triggerType: 'ENTER' })
    expect(error).toBeUndefined()
    const guardada = await prisma.geofenceRule.findUniqueOrThrow({ where: { id: regla.id } })
    expect(guardada).toMatchObject({ onEnter: 'LOCK', onExit: null, onExitPayload: null })
    expect(guardada.onEnterPayload).toEqual({ message: 'Fuera' })
  })

  it('una terminal de otra sucursal se rechaza con 400 y no cambia nada', async () => {
    const { data: regla } = await crear()
    const { error } = await correr(updateGeofenceRule, { ruleId: regla.id }, { terminalIds: ['cterminaldeotrasucursal00'], name: 'Otro' })
    expect(error?.statusCode).toBe(400)
    expect((await prisma.geofenceRule.findUniqueOrThrow({ where: { id: regla.id } })).name).toBe('Bodega')
  })

  it('control — nombre, descripción y radio se siguen editando', async () => {
    const { data: regla } = await crear()
    const { error } = await correr(updateGeofenceRule, { ruleId: regla.id }, { name: 'Patio', description: null, radiusMeters: 250 })
    expect(error).toBeUndefined()
    expect(await prisma.geofenceRule.findUniqueOrThrow({ where: { id: regla.id } })).toMatchObject({
      name: 'Patio',
      description: null,
      radiusMeters: 250,
      onExit: 'LOCK',
    })
  })
})
