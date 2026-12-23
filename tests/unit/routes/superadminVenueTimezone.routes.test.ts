/**
 * Alta suelta y alta masiva de sucursales por /dashboard/superadmin: la zona horaria tiene que ser IANA (hz:e9a05344:D2).
 * Con «GMT-7» el SERVIDOR cuenta el día en otra zona que el POS y «Informes» y «Cierre del día» no coinciden.
 * Monta el router real (esquemas Zod reales) y sólo sustituye la sesión y los dos controladores.
 */
import express from 'express'
import type { Server } from 'http'
import request from 'supertest'

jest.mock('@/middlewares/authenticateToken.middleware', () => ({
  authenticateTokenMiddleware: (req: any, _res: any, next: any) => {
    req.authContext = { userId: 'superadmin-1', role: 'SUPERADMIN' }
    next()
  },
}))
jest.mock('@/middlewares/checkPermission.middleware', () => ({ checkPermission: () => (_req: any, _res: any, next: any) => next() }))
jest.mock('@/services/access/rolVigente', () => ({
  ...jest.requireActual('@/services/access/rolVigente'),
  rolVigente: async (sesion: any) => sesion?.role ?? null,
}))
const mockCreateVenue = jest.fn((_req: any, res: any) => res.status(201).json({ success: true }))
const mockBulkCreateVenues = jest.fn((_req: any, res: any) => res.status(201).json({ success: true }))
jest.mock('@/controllers/dashboard/venues.superadmin.controller', () => ({
  ...jest.requireActual('@/controllers/dashboard/venues.superadmin.controller'),
  createVenue: (req: any, res: any) => mockCreateVenue(req, res),
  bulkCreateVenues: (req: any, res: any) => mockBulkCreateVenues(req, res),
}))

import superadminRouter from '@/routes/dashboard/superadmin.routes'

const ORG = 'cmhx0000000000000000000a1'
let server: Server
beforeAll(() => {
  const app = express()
  app.use(express.json())
  app.use('/api/v1/dashboard/superadmin', superadminRouter)
  app.use((err: any, _req: any, res: any, _next: any) => res.status(err.statusCode || 500).json({ success: false, message: err.message }))
  server = app.listen(0)
})
afterAll(done => {
  server.close(done)
})
beforeEach(() => jest.clearAllMocks())

const alta = (timezone?: string) =>
  request(server).post('/api/v1/dashboard/superadmin/venues').send({ organizationId: ORG, name: 'Sucursal', timezone })
const masiva = (body: Record<string, any>) =>
  request(server)
    .post('/api/v1/dashboard/superadmin/venues/bulk')
    .send({ organizationId: ORG, venues: [{ name: 'Sucursal' }], ...body })

describe('POST /dashboard/superadmin/venues — zona horaria', () => {
  it.each(['GMT-7', 'GMT+0', 'Foo/Bar', ''])('«%s» se rechaza con 400 y no llega al controlador', async zona => {
    const res = await alta(zona)
    expect(res.status).toBe(400)
    expect(JSON.stringify(res.body)).toContain('Zona horaria inválida')
    expect(mockCreateVenue).not.toHaveBeenCalled()
  })

  it.each(['America/Hermosillo', 'UTC', undefined])('«%s» pasa', async zona => {
    const res = await alta(zona)
    expect(res.status).toBe(201)
    expect(mockCreateVenue).toHaveBeenCalledTimes(1)
  })
})

describe('POST /dashboard/superadmin/venues/bulk — zona horaria', () => {
  it('una sucursal del archivo con «GMT-6» rechaza el lote con 400', async () => {
    const res = await masiva({
      venues: [
        { name: 'A', timezone: 'America/Cancun' },
        { name: 'B', timezone: 'GMT-6' },
      ],
    })
    expect(res.status).toBe(400)
    expect(JSON.stringify(res.body)).toContain('Zona horaria inválida')
    expect(mockBulkCreateVenues).not.toHaveBeenCalled()
  })

  it('la zona por defecto del lote también se valida', async () => {
    const res = await masiva({ defaults: { timezone: 'GMT+0' } })
    expect(res.status).toBe(400)
    expect(JSON.stringify(res.body)).toContain('Zona horaria inválida')
    expect(mockBulkCreateVenues).not.toHaveBeenCalled()
  })

  it('zonas IANA (o ninguna) pasan', async () => {
    const res = await masiva({
      defaults: { timezone: 'America/Mexico_City' },
      venues: [{ name: 'A', timezone: 'America/Tijuana' }, { name: 'B' }],
    })
    expect(res.status).toBe(201)
    expect(mockBulkCreateVenues).toHaveBeenCalledTimes(1)
  })
})
