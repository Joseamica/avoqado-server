import express from 'express'
import request from 'supertest'
import { ocultarContacto } from '@/middlewares/ocultarContacto.middleware'
import { tienePermisoEnVenue } from '@/middlewares/permissionFlag.middleware'

jest.mock('@/middlewares/permissionFlag.middleware', () => ({ tienePermisoEnVenue: jest.fn() }))
const loVe = tienePermisoEnVenue as jest.Mock

/** La salida única que tapa el contacto del cliente (hz:e255fb63:D1). */
const ana = { id: 'c1', firstName: 'Ana', phone: '5512345678', email: 'ana@x.mx' }
const app = express()
app.use(ocultarContacto)
app.use(
  (req, res) =>
    void res.status(req.path.endsWith('/nuevo') ? 201 : 200).json(req.path.includes('/customers') ? { data: [ana] } : { customer: ana }),
)

const antes = process.env.CONTACTO_SE_PUEDE_OCULTAR
beforeEach(() => {
  process.env.CONTACTO_SE_PUEDE_OCULTAR = '1'
  loVe.mockReset().mockResolvedValue(false)
})
afterAll(() => {
  if (antes === undefined) delete process.env.CONTACTO_SE_PUEDE_OCULTAR
  else process.env.CONTACTO_SE_PUEDE_OCULTAR = antes
})
const pedir = async (ruta: string) => JSON.stringify((await request(app).get(ruta)).body)

it('sin la casilla, ni la venta ni la lista de clientes traen el contacto; con ella, sí', async () => {
  for (const ruta of ['/venues/v/orders/o1', '/venues/v/customers?search=ana']) {
    expect(await pedir(ruta)).not.toMatch(/5512345678|ana@x\.mx/)
    loVe.mockResolvedValueOnce(true)
    expect(await pedir(ruta)).toMatch(/5512345678.*ana@x\.mx/)
  }
})

it('si el permiso no se puede leer, se tapa', async () => {
  loVe.mockRejectedValue(new Error('base caída'))
  expect(await pedir('/venues/v/orders/o1')).not.toMatch(/5512345678/)
})

it.each(['/venues/v/reservations/r1', '/venues/v/class-sessions/s1', '/venues/v/online-ordering/orders', '/venues/v/online-orders'])(
  'en %s hay que poder llamar: se ve y no se pregunta',
  async ruta => {
    expect(await pedir(ruta)).toMatch(/5512345678/)
    expect(loVe).not.toHaveBeenCalled()
  },
)

it('un nombre parecido en la dirección no la exenta, tampoco si va en la búsqueda', async () => {
  for (const ruta of ['/venues/v/orders?x=/reservations/', '/venues/v/reservations-report'])
    expect(await pedir(ruta)).not.toMatch(/5512345678/)
})

it('conserva el código de la respuesta', async () => {
  expect((await request(app).get('/venues/v/orders/nuevo')).status).toBe(201)
})

it('apagado (etapa A), y siempre en producción, no cambia nada', async () => {
  delete process.env.CONTACTO_SE_PUEDE_OCULTAR
  expect(await pedir('/venues/v/orders/o1')).toMatch(/5512345678/)
  process.env.CONTACTO_SE_PUEDE_OCULTAR = '1'
  const entorno = process.env.NODE_ENV
  process.env.NODE_ENV = 'production'
  try {
    expect(await pedir('/venues/v/orders/o1')).toMatch(/5512345678/)
  } finally {
    process.env.NODE_ENV = entorno
  }
  expect(loVe).not.toHaveBeenCalled()
})
