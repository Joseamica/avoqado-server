/** hz:95925cb6:D13: el id de una ficha juntada se vuelve, al entrar, el de la que quedó (ruta, cuerpo y consulta). */
import express from 'express'
import request from 'supertest'

const findUnique = jest.fn()
jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: { customer: { findUnique: (...a: unknown[]) => findUnique(...a) } },
}))

import { fichaJuntadaEnCuerpo, fichaJuntadaEnRuta } from '@/middlewares/fichaJuntada.middleware'

function app() {
  const a = express()
  a.use(express.json())
  a.use(fichaJuntadaEnCuerpo)
  const r = express.Router({ mergeParams: true })
  r.param('customerId', fichaJuntadaEnRuta)
  r.post('/venues/:venueId/customers/:customerId', (req, res) => res.json({ ruta: req.params.customerId, cuerpo: req.body.customerId }))
  r.get('/orders', (req, res) => res.json({ consulta: req.query.customerId }))
  a.use(r)
  return a
}

beforeEach(() => {
  findUnique.mockReset()
  findUnique.mockImplementation(async ({ where: { id } }: { where: { id: string } }) =>
    id === 'vieja' ? { juntadaConId: 'queda' } : id === 'viva' ? { juntadaConId: null } : null,
  )
})

describe('ficha juntada al entrar', () => {
  it('la ruta, el cuerpo y la consulta con el id viejo llegan con el de la que quedó', async () => {
    const r = await request(app()).post('/venues/v1/customers/vieja').send({ customerId: 'vieja' })
    expect(r.body).toEqual({ ruta: 'queda', cuerpo: 'queda' })
    expect((await request(app()).get('/orders?customerId=vieja')).body).toEqual({ consulta: 'queda' })
  })

  it('una ficha vigente, una que no existe o un cuerpo sin cliente no cambian', async () => {
    expect((await request(app()).post('/venues/v1/customers/viva').send({ customerId: 'nada' })).body).toEqual({
      ruta: 'viva',
      cuerpo: 'nada',
    })
    expect((await request(app()).post('/venues/v1/customers/viva').send([1, 2])).status).toBe(200)
  })

  it('si la base falla, la petición sigue igual (nunca la tumba)', async () => {
    findUnique.mockRejectedValue(new Error('caída'))
    expect((await request(app()).post('/venues/v1/customers/vieja').send({ customerId: 'vieja' })).body).toEqual({
      ruta: 'vieja',
      cuerpo: 'vieja',
    })
  })
})
