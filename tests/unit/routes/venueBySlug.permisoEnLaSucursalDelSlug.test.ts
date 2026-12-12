/**
 * 🔴 La sucursal pedida por su nombre corto se revisa con el permiso de ESA sucursal (hz:54570a1c:D2).
 *
 * `GET /dashboard/venues/slug/:slug` no lleva `:venueId`: `checkPermission('venues:read')` revisaba la sucursal del TOKEN y no la
 * del slug. Un ADMIN de la sucursal A sin puesto en B pedía el slug de B (misma organización) y recibía su estado fiscal y el
 * motivo de rechazo del KYC. Ahora el slug se convierte en `params.venueId` ANTES del permiso.
 */
import type { NextFunction, Request, Response } from 'express'
import { prismaMock } from '@tests/__helpers__/setup'
import router from '@/routes/dashboard.routes'
import { venueIdDesdeElSlug } from '@/middlewares/resolveVenueBySlug.middleware'

function makeRes() {
  const res: any = {}
  res.status = jest.fn(() => res)
  res.json = jest.fn(() => res)
  return res as Response & { status: jest.Mock; json: jest.Mock }
}

describe('venueIdDesdeElSlug', () => {
  beforeEach(() => jest.clearAllMocks())

  it('🔴 deja en la liga la sucursal del slug, aunque el token traiga otra', async () => {
    prismaMock.venue.findUnique.mockResolvedValue({ id: 'venue-b' })
    const req = { params: { slug: 'sucursal-b' }, authContext: { venueId: 'venue-a' } } as unknown as Request
    const next = jest.fn() as NextFunction

    await venueIdDesdeElSlug(req, makeRes(), next)

    expect(prismaMock.venue.findUnique).toHaveBeenCalledWith({ where: { slug: 'sucursal-b' }, select: { id: true } })
    expect((req.params as any).venueId).toBe('venue-b')
    expect(next).toHaveBeenCalledWith()
  })

  it('un slug que no existe es 404 y no llega al permiso', async () => {
    prismaMock.venue.findUnique.mockResolvedValue(null)
    const res = makeRes()
    const next = jest.fn() as NextFunction

    await venueIdDesdeElSlug({ params: { slug: 'no-existe' } } as unknown as Request, res, next)

    expect(res.status).toHaveBeenCalledWith(404)
    expect(next).not.toHaveBeenCalled()
  })
})

describe('ruta GET /venues/slug/:slug', () => {
  it('🔴 resuelve el slug ANTES de revisar el permiso', () => {
    const capa = (router as any).stack.find((l: any) => l.route?.path === '/venues/slug/:slug' && l.route.methods.get)
    const pila = capa.route.stack.map((l: any) => l.handle)
    const delSlug = pila.indexOf(venueIdDesdeElSlug)
    const permiso = pila.findIndex((h: any) => h.requiredPermission === 'venues:read')

    expect(delSlug).toBeGreaterThanOrEqual(0)
    expect(permiso).toBeGreaterThan(delSlug)
  })
})
