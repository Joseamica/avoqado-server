/**
 * hz:95925cb6:D13, dirección 1 del founder (18-dic-2026): leer una ficha juntada lleva a la que quedó; cambiarla a mano pide
 * «Ábrela de nuevo» (409); la cuenta de la TPV sigue a la que quedó; un reintento con llave conserva su petición original.
 */
import express from 'express'
import request from 'supertest'

const findUnique = jest.fn()
jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: { customer: { findUnique: (...a: unknown[]) => findUnique(...a) } },
}))

import { fichaJuntadaEnCuenta, fichaJuntadaEnCuerpo, fichaJuntadaEnRuta } from '@/middlewares/fichaJuntada.middleware'

function app() {
  const a = express()
  a.use(express.json())
  a.use(fichaJuntadaEnCuerpo)
  const panel = express.Router({ mergeParams: true })
  panel.param('customerId', fichaJuntadaEnRuta)
  const eco = (req: express.Request, res: express.Response) => res.json({ ruta: req.params.customerId, cuerpo: req.body?.customerId })
  panel.get('/venues/:venueId/customers/:customerId', eco)
  panel.put('/venues/:venueId/customers/:customerId', eco)
  panel.delete('/venues/:venueId/customers/:customerId', eco)
  panel.post('/venues/:venueId/customers/:customerId/loyalty/adjust', eco)
  const tpv = express.Router({ mergeParams: true })
  tpv.param('customerId', fichaJuntadaEnCuenta)
  tpv.delete('/tpv/orders/:orderId/customers/:customerId', eco)
  a.use(tpv)
  a.use(panel)
  a.post('/con-llave', (req, res) => res.json({ cuerpo: req.body.customerId }))
  a.get('/orders', (req, res) => res.json({ consulta: req.query.customerId }))
  a.use(
    (
      err: { statusCode?: number; code?: string; message: string },
      _req: express.Request,
      res: express.Response,
      _n: express.NextFunction,
    ) => res.status(err.statusCode ?? 500).json({ code: err.code, message: err.message }),
  )
  return a
}

beforeEach(() => {
  findUnique.mockReset()
  findUnique.mockImplementation(async ({ where: { id } }: { where: { id: string } }) =>
    id === 'vieja' ? { juntadaConId: 'queda' } : id === 'viva' ? { juntadaConId: null } : null,
  )
})

describe('ficha juntada al entrar', () => {
  it('leer la ficha vieja lleva a la que quedó (como Square)', async () => {
    expect((await request(app()).get('/venues/v1/customers/vieja')).body).toEqual({ ruta: 'queda' })
  })

  it.each([
    ['put', '/venues/v1/customers/vieja'],
    ['delete', '/venues/v1/customers/vieja'],
    ['post', '/venues/v1/customers/vieja/loyalty/adjust'],
  ] as const)('cambiar a mano la ficha vieja (%s) pide abrirla de nuevo y no toca la que quedó', async (metodo, ruta) => {
    const r = await request(app())[metodo](ruta).send({ name: 'x' })
    expect(r.status).toBe(409)
    expect(r.body).toEqual({ code: 'CUSTOMER_MERGED', message: 'Esta ficha se juntó con otra. Ábrela de nuevo.' })
  })

  it('cambiar una ficha vigente o una que no existe pasa sin cambios', async () => {
    expect((await request(app()).put('/venues/v1/customers/viva').send({})).body).toEqual({ ruta: 'viva' })
    expect((await request(app()).delete('/venues/v1/customers/nada')).body).toEqual({ ruta: 'nada' })
  })

  it('la TPV que quita a la clienta de una cuenta con el id viejo quita a la que quedó (la cuenta ya la tiene)', async () => {
    expect((await request(app()).delete('/tpv/orders/o1/customers/vieja')).body).toEqual({ ruta: 'queda' })
  })

  it('el cuerpo y la consulta sin llave llegan con el de la que quedó', async () => {
    expect((await request(app()).post('/con-llave').send({ customerId: 'vieja' })).body).toEqual({ cuerpo: 'queda' })
    expect((await request(app()).get('/orders?customerId=vieja')).body).toEqual({ consulta: 'queda' })
  })

  it('con llave de operación el cuerpo llega tal cual: el reintento reconoce su recibo y el servicio resuelve dentro', async () => {
    const r = await request(app())
      .post('/con-llave')
      .send({ customerId: 'vieja', httpOperation: { version: 1, id: 'x', deviceId: 'y' } })
    expect(r.body).toEqual({ cuerpo: 'vieja' })
  })

  it('un cuerpo que no es objeto o sin cliente no cambia', async () => {
    expect((await request(app()).post('/con-llave').send([1, 2])).status).toBe(200)
    expect((await request(app()).post('/con-llave').send({ customerId: 'nada' })).body).toEqual({ cuerpo: 'nada' })
  })

  it('si la base falla, la petición sigue igual (nunca la tumba)', async () => {
    findUnique.mockRejectedValue(new Error('caída'))
    expect((await request(app()).put('/venues/v1/customers/vieja').send({ customerId: 'vieja' })).body).toEqual({
      ruta: 'vieja',
      cuerpo: 'vieja',
    })
  })
})
