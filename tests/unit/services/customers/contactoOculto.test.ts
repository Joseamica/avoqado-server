import express from 'express'
import request from 'supertest'
import { sinPisarLoOculto } from '@/services/customers/contactoOculto'
import { descartarContactoVacio } from '@/middlewares/veElContacto'
import { tienePermisoEnVenue } from '@/middlewares/permissionFlag.middleware'
import { validateRequest } from '@/middlewares/validation'
import { MobileUpdateCustomerSchema, UpdateCustomerSchema } from '@/schemas/dashboard/customer.schema'
import mobileRouter from '@/routes/mobile.routes'
import dashboardRouter from '@/routes/dashboard.routes'

jest.mock('@/middlewares/permissionFlag.middleware', () => ({
  ...jest.requireActual('@/middlewares/permissionFlag.middleware'),
  tienePermisoEnVenue: jest.fn(),
}))

/** Quien edita a un cliente sin ver su contacto no puede reemplazarlo ni borrarlo (hz:e255fb63:D1). */
const ana = { phone: '+52 55 4345 3965', email: 'ana@correo.mx', firstName: 'Ana', lastName: null }

describe('sinPisarLoOculto', () => {
  it.each([
    [{ phone: '5511112222' }, 'Este cliente ya tiene un teléfono guardado. Pídele a un gerente que lo cambie.'],
    [{ email: 'otra@correo.mx' }, 'Este cliente ya tiene un correo guardado. Pídele a un gerente que lo cambie.'],
  ])('reemplazar uno ya guardado: 403 CONTACTO_OCULTO (%j)', (cambio, message) => {
    expect(() => sinPisarLoOculto(ana, cambio)).toThrow(expect.objectContaining({ statusCode: 403, code: 'CONTACTO_OCULTO', message }))
  })

  it('el mismo dato escrito de otra forma, vacío o null no es un cambio; lo demás sí se guarda', () => {
    for (const phone of ['5543453965', '+5215543453965', '', '  ', null])
      expect(sinPisarLoOculto(ana, { phone, email: ' ANA@correo.mx ', firstName: 'Anita' })).toEqual({ firstName: 'Anita' })
  })

  it('el que falta sí se puede llenar', () => {
    const datos = { phone: '5511112222', email: 'x@y.mx' }
    expect(sinPisarLoOculto({ phone: null, email: '' }, datos)).toEqual(datos)
  })

  it('«Cliente» no pisa un nombre que era un teléfono; en uno normal sí es un cambio', () => {
    expect(sinPisarLoOculto({ firstName: '55 4345 3965', lastName: 'a@b.mx' }, { firstName: 'Cliente', lastName: 'Cliente' })).toEqual({})
    expect(sinPisarLoOculto(ana, { firstName: 'Cliente' })).toEqual({ firstName: 'Cliente' })
    expect(sinPisarLoOculto({ firstName: '5543453965' }, { firstName: 'Ana' })).toEqual({ firstName: 'Ana' })
  })
})

describe('el vacío se descarta ANTES de validar', () => {
  const antes = process.env.CONTACTO_SE_PUEDE_OCULTAR
  beforeEach(() => {
    process.env.CONTACTO_SE_PUEDE_OCULTAR = '1'
    ;(tienePermisoEnVenue as jest.Mock).mockResolvedValue(false)
  })
  afterAll(() => {
    if (antes === undefined) delete process.env.CONTACTO_SE_PUEDE_OCULTAR
    else process.env.CONTACTO_SE_PUEDE_OCULTAR = antes
  })
  const app = express().use(express.json())
  const eco = (req: any, res: any) => res.json(req.body)
  app.put('/panel/:venueId/:customerId', descartarContactoVacio, validateRequest(UpdateCustomerSchema), eco)
  app.put('/caja/:venueId/:customerId', descartarContactoVacio, validateRequest(MobileUpdateCustomerSchema), eco)
  const guardar = (ruta: string, body: object) =>
    request(app).put(`/${ruta}/ckvenue00000000000000000001/ckcust000000000000000000001`).send(body)

  it.each(['panel', 'caja'])('%s: una app que manda null porque no lo vio puede guardar el nombre', async ruta => {
    const r = await guardar(ruta, { firstName: 'Ana', phone: null, email: ruta === 'caja' ? '' : null })
    expect(r.status).toBe(200)
    expect(r.body).toEqual({ firstName: 'Ana' })
  })

  it('quien sí lo ve, y con la constante apagada: como hoy', async () => {
    ;(tienePermisoEnVenue as jest.Mock).mockResolvedValue(true)
    expect((await guardar('panel', { firstName: 'Ana', phone: null })).status).toBe(400)
    ;(tienePermisoEnVenue as jest.Mock).mockResolvedValue(false)
    delete process.env.CONTACTO_SE_PUEDE_OCULTAR
    expect((await guardar('caja', { firstName: 'Ana', email: '' })).status).toBe(400)
  })

  it.each([
    ['caja', mobileRouter],
    ['panel', dashboardRouter],
  ])('la ruta de editar cliente (%s) lo pone después del permiso y justo antes de validar', (_, router) => {
    const capa = (router as any).stack.find((l: any) => l.route?.path === '/venues/:venueId/customers/:customerId' && l.route.methods.put)
    const hs = capa.route.stack.map((l: any) => l.handle)
    expect(hs.indexOf(descartarContactoVacio)).toBe(hs.length - 3)
    expect(hs.findIndex((h: any) => h.requiredPermission === 'customers:update')).toBeLessThan(hs.length - 3)
  })
})
