/**
 * hz:797e1cc9:D2: en «Cobrar», el premio de sellos también se aplica al elegir a la clienta por nombre. La caja lee su tarjeta al tocar
 * «🎁 1 premio por cobrar»: lo mismo que contesta el escaneo, sin su nombre.
 */
import express from 'express'
import request from 'supertest'

jest.mock('@/services/wallet/scanWalletPass.service', () => ({ tarjetaParaLaCaja: jest.fn() }))

import { getStampCardForCheckout } from '@/controllers/mobile/loyalty.mobile.controller'
import { tarjetaParaLaCaja } from '@/services/wallet/scanWalletPass.service'

const tarjeta = tarjetaParaLaCaja as jest.Mock
const PREMIO = { id: 'r1', rewardLabel: 'Café gratis', rewardType: 'FREE_PRODUCT', rewardValue: null }
const app = express()
app.get('/venues/:venueId/customers/:customerId/stamp-card/checkout', getStampCardForCheckout)
app.use((err: any, _req: any, res: any, _next: any) => res.status(500).json({ message: err.message }))
const pedir = (query = '') => request(app).get(`/venues/v1/customers/c1/stamp-card/checkout${query}`)

describe('GET …/stamp-card/checkout', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    tarjeta.mockResolvedValue({
      found: true,
      customer: { id: 'c1', firstName: 'Ana', lastName: 'Ruiz' },
      stampsEarned: 0,
      stampsRequired: 7,
      rewardsToClaim: [PREMIO],
      pendingRewardsTotal: 1,
    })
  })

  it('contesta la tarjeta del escaneo, con sus premios', async () => {
    const r = await pedir('?acceptsComboRewards=true')

    expect(r.status).toBe(200)
    expect(tarjeta).toHaveBeenCalledWith('v1', 'c1', { aceptaCombos: true })
    expect(r.body).toMatchObject({ found: true, stampsRequired: 7, rewardsToClaim: [PREMIO], pendingRewardsTotal: 1 })
  })

  it('🔴 no repite el nombre: con `loyalty:read` y un id no se averigua quién es', async () => {
    const r = await pedir()

    expect(r.body.customer).toEqual({ id: 'c1' })
    expect(JSON.stringify(r.body)).not.toMatch(/Ana|Ruiz/)
  })

  it('una caja que no declara combos no los pide', async () => {
    await pedir()

    expect(tarjeta).toHaveBeenCalledWith('v1', 'c1', { aceptaCombos: false })
  })

  it('una clienta de otra sucursal: `found: false`, sin más', async () => {
    tarjeta.mockResolvedValue({ found: false })

    expect((await pedir()).body).toEqual({ found: false })
  })

  it('si la base falla, es un error: la caja dice «No se pudo leer su premio», nunca «sin premios»', async () => {
    tarjeta.mockRejectedValue(new Error('base caída'))

    expect((await pedir()).status).toBe(500)
  })
})
