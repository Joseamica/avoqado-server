/**
 * hz:797e1cc9:D2: en «Cobrar», el premio de sellos también sale al elegir a la clienta por nombre. La caja pide la cartilla con
 * `?forCheckout=true` y recibe, además de lo de siempre, `checkoutCard`: lo mismo que contesta el escaneo de su tarjeta.
 */
import { Request, Response } from 'express'
import { prismaMock } from '../../../__helpers__/setup'

jest.mock('../../../../src/services/wallet/scanWalletPass.service', () => ({ tarjetaParaLaCaja: jest.fn() }))
jest.mock('../../../../src/services/wallet/stampLedger.service', () => ({
  ...jest.requireActual('../../../../src/services/wallet/stampLedger.service'),
  getStampCardStatus: jest.fn(),
}))

import { tarjetaParaLaCaja } from '../../../../src/services/wallet/scanWalletPass.service'
import { getStampCardStatus } from '../../../../src/services/wallet/stampLedger.service'
import { getStampCardHandler } from '../../../../src/controllers/dashboard/loyalty.dashboard.controller'

const tarjeta = tarjetaParaLaCaja as jest.Mock
const CARTILLA = { stampsEarned: 0, stampsRequired: 7, rewardLabel: 'Café gratis', pendingRewards: 1, stampCardId: null }
const TARJETA = { found: true, customer: { id: 'c1', firstName: 'Ana', lastName: null }, rewardsToClaim: [{ id: 'r1' }] }

function respuesta() {
  const res: any = {}
  res.status = jest.fn(() => res)
  res.json = jest.fn(() => res)
  return res as Response & { json: jest.Mock; status: jest.Mock }
}
const pedir = (query: Record<string, unknown> = {}) => ({ params: { venueId: 'v1', customerId: 'c1' }, query }) as unknown as Request

describe('getStampCardHandler: la tarjeta para cobrar', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    ;(getStampCardStatus as jest.Mock).mockResolvedValue(CARTILLA)
    prismaMock.stampReward.findMany.mockResolvedValue([] as any)
    prismaMock.loyaltyConfig.findUnique.mockResolvedValue({ stampsEnabled: true } as any)
    tarjeta.mockResolvedValue(TARJETA)
  })

  it('con forCheckout=true agrega checkoutCard y conserva la respuesta de siempre', async () => {
    const res = respuesta()

    await getStampCardHandler(pedir({ forCheckout: 'true', acceptsComboRewards: 'true' }), res)

    expect(tarjeta).toHaveBeenCalledWith('v1', 'c1', { aceptaCombos: true })
    expect(res.status).toHaveBeenCalledWith(200)
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ ...CARTILLA, stampsEnabled: true, checkoutCard: TARJETA }))
  })

  it('una caja que no declara combos no los recibe', async () => {
    await getStampCardHandler(pedir({ forCheckout: 'true' }), respuesta())

    expect(tarjeta).toHaveBeenCalledWith('v1', 'c1', { aceptaCombos: false })
  })

  it('🔴 sin la marca (panel, ficha del cliente, apps viejas) la respuesta no cambia ni se lee de más', async () => {
    const res = respuesta()

    await getStampCardHandler(pedir(), res)

    expect(tarjeta).not.toHaveBeenCalled()
    expect(res.json.mock.calls[0][0]).not.toHaveProperty('checkoutCard')
  })

  it('si la tarjeta para cobrar no se pudo armar, la cartilla sale igual, sin el campo', async () => {
    tarjeta.mockRejectedValue(new Error('se cayó la lectura'))
    const res = respuesta()

    await getStampCardHandler(pedir({ forCheckout: 'true' }), res)

    expect(res.status).toHaveBeenCalledWith(200)
    expect(res.json.mock.calls[0][0]).not.toHaveProperty('checkoutCard')
    expect(res.json.mock.calls[0][0].pendingRewards).toBe(1)
  })
})
