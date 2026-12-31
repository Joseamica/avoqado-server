/**
 * hz:575c6f3a:D3 — La búsqueda de clientes de la TPV pone su propio tope: un `limit` enorme o que no es número no llega a la base.
 */
import express from 'express'
import request from 'supertest'

jest.mock('@/services/tpv/customer.tpv.service')
jest.mock('@/middlewares/permissionFlag.middleware', () => ({
  ...jest.requireActual('@/middlewares/permissionFlag.middleware'),
  tienePermisoEnVenue: jest.fn().mockResolvedValue(true), // quien pide ve el contacto (hz:e255fb63:D1)
}))

import * as controller from '@/controllers/tpv/customer.tpv.controller'
import * as customerTpvService from '@/services/tpv/customer.tpv.service'

const buscarMock = customerTpvService.searchCustomers as jest.Mock

function app() {
  const a = express()
  a.get('/venues/:venueId/customers/search', controller.searchCustomers)
  return a
}

describe('GET /tpv/venues/:venueId/customers/search · tope del limit (hz:575c6f3a:D3)', () => {
  beforeEach(() => buscarMock.mockReset().mockResolvedValue([]))

  it.each([
    ['100000', 50],
    ['abc', 10],
    ['0', 10],
    ['-5', 10],
    [undefined, 10],
    ['5', 5],
  ])('limit=%s → %s', async (limit, esperado) => {
    const res = await request(app())
      .get('/venues/v1/customers/search')
      .query({ q: 'maria', ...(limit === undefined ? {} : { limit }) })
    expect(res.status).toBe(200)
    expect(buscarMock).toHaveBeenCalledWith('v1', 'maria', esperado, false)
  })
})
