/**
 * `PATCH /api/v1/dashboard/venues/:venueId/ecommerce-merchants/:id/platform-fee` cambia la comisión de plataforma de Avoqado
 * en la tienda en línea de un negocio (dinero de Avoqado). Exige el ROL SUPERADMIN, no sólo el permiso `system:manage`, que se
 * puede prestar (una fila de `VenueRolePermission`, o copiada al duplicar un negocio). Misma familia que el montaje legado
 * `/dashboard/superadmin` (encargo fc9c53). Tarjeta hz:nube0000:na44c68a.
 * Postgres real; sin terminales ni series.
 *
 * Correr (va a la nube con su base propia; nunca contra av-db-25):
 *   npx jest --selectProjects=integration --testPathPattern comisionDePlataformaExigeRol --ci
 */
import { randomUUID } from 'crypto'
import jwt from 'jsonwebtoken'
import request from 'supertest'
import type { Express } from 'express'
import { listaExacta } from '../../__helpers__/listaExacta'

jest.mock('connect-pg-simple', () => (session: typeof import('express-session')) => session.MemoryStore)
jest.mock('@/communication/sockets', () => ({ __esModule: true, default: { getBroadcastingService: () => null } }))
jest.mock('@/communication/sockets/managers/socketManager', () => ({
  __esModule: true,
  default: { getServer: () => null, getBroadcastingService: () => null },
}))
jest.mock('@/services/email.service', () => ({ __esModule: true, default: { sendEmail: jest.fn().mockResolvedValue(true) } }))
jest.mock('@/services/alerts/opsAlert.service', () => ({ sendOpsAlert: jest.fn().mockResolvedValue(true) }))

let prisma: typeof import('@/utils/prismaClient').default
let appModule: typeof import('@/app')
let app: Express
const sufijo = randomUUID().slice(0, 8)
let orgId: string | undefined
let venueId: string | undefined
let superadminId: string | undefined
let duenoId: string | undefined
let tokenSuperadmin: string
let tokenDueno: string

// Un comercio que no existe: si el guardia deja pasar, el servicio contesta 404; si no, 403. Así se ve QUIÉN dijo que no.
const ruta = () => `/api/v1/dashboard/venues/${venueId}/ecommerce-merchants/cmercadonoexiste000000000/platform-fee`

beforeAll(async () => {
  prisma = require('@/utils/prismaClient').default
  appModule = require('@/app')
  app = appModule.default

  orgId = (
    await prisma.organization.create({
      data: { name: `Negocio de prueba ${sufijo}`, email: `comision-rol-${sufijo}@example.test`, phone: '5500000000' },
    })
  ).id
  venueId = (await prisma.venue.create({ data: { organizationId: orgId, name: 'Negocio de prueba', slug: `comision-rol-${sufijo}` } })).id
  const persona = async (etiqueta: string, firstName: string) =>
    (await prisma.staff.create({ data: { email: `comision-rol-${etiqueta}-${sufijo}@example.test`, firstName, lastName: 'Prueba' } })).id
  superadminId = await persona('sa', 'Soporte')
  duenoId = await persona('ow', 'Dueña')
  // La dueña tiene `system:manage` y `venues:manage` DE VERDAD: los guardias de permiso la dejan pasar; sólo el de rol la frena.
  await prisma.venueRolePermission.create({
    data: { venueId, role: 'OWNER', ...listaExacta('OWNER', ['system:manage', 'venues:manage']), modifiedBy: superadminId },
  })
  const firmar = async (staffId: string, role: 'SUPERADMIN' | 'OWNER') => {
    await prisma.staffVenue.create({ data: { venueId: venueId!, staffId, role } })
    const sesion = await prisma.session.create({ data: { venueId: venueId!, staffId, authMethod: 'PASSWORD' } })
    return jwt.sign({ sub: staffId, orgId, venueId, role, sid: sesion.id }, process.env.ACCESS_TOKEN_SECRET!, {
      expiresIn: '15m',
      algorithm: 'HS256',
    })
  }
  tokenSuperadmin = await firmar(superadminId, 'SUPERADMIN')
  tokenDueno = await firmar(duenoId, 'OWNER')
})

afterAll(async () => {
  appModule?.detenerMonitorDeEventLoop()
  appModule?.getAppEventLoopHistogram().disable()
  if (venueId) {
    await prisma.activityLog.deleteMany({ where: { venueId } })
    await prisma.session.deleteMany({ where: { venueId } })
    await prisma.staffVenue.deleteMany({ where: { venueId } })
    await prisma.venueRolePermission.deleteMany({ where: { venueId } })
  }
  await prisma.staff.deleteMany({ where: { id: { in: [superadminId, duenoId].filter((id): id is string => !!id) } } })
  if (venueId) await prisma.venue.deleteMany({ where: { id: venueId } })
  if (orgId) await prisma.organization.deleteMany({ where: { id: orgId } })
})

describe('comisión de plataforma de la tienda en línea', () => {
  it('una dueña con system:manage prestado recibe 403 del guardia de ROL', async () => {
    const respuesta = await request(app).patch(ruta()).set('Authorization', `Bearer ${tokenDueno}`).send({ platformFeeBps: 0 })

    expect(respuesta.status).toBe(403)
    expect(respuesta.body).toEqual({ error: 'Forbidden', message: 'Acceso denegado. Se requiere uno de los siguientes roles: SUPERADMIN.' })
  })

  it('un SUPERADMIN pasa los guardias (llega al servicio, que no encuentra el comercio)', async () => {
    const respuesta = await request(app).patch(ruta()).set('Authorization', `Bearer ${tokenSuperadmin}`).send({ platformFeeBps: 100 })

    expect(respuesta.status).toBe(404)
  })
})
