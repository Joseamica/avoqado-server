import type { NextFunction, Request, Response } from 'express'
import { applyOrderDiscount } from '@/controllers/mobile/order.mobile.controller'
import { applyOrderDiscount as aplicarEnServicio } from '@/services/mobile/order.mobile.service'
import * as guardia from '@/middlewares/cortesiaPidePermiso.middleware'

jest.mock('@/services/mobile/order.mobile.service', () => ({ applyOrderDiscount: jest.fn() }))
jest.mock('@/middlewares/cortesiaPidePermiso.middleware', () => ({
  ...jest.requireActual('@/middlewares/cortesiaPidePermiso.middleware'),
  tieneCortesiaAutorizada: jest.fn(),
  pinDeLaCortesia: jest.fn(),
  descuentoDeCuentaDelRequest: jest.fn(),
  aprobacionDelDescuento: jest.fn(),
}))

const req = () =>
  ({
    params: { venueId: 'v1', orderId: 'o1' },
    authContext: { userId: 'mesero' },
    body: { discountId: 'd-cortesia' },
  }) as unknown as Request

function res() {
  const value: any = {}
  value.status = jest.fn(() => value)
  value.json = jest.fn(() => value)
  return value as Response
}

const ultimoArgumento = () => (aplicarEnServicio as jest.Mock).mock.calls[0][7]

describe('applyOrderDiscount (Mesas): quién autorizó queda en la fila', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    ;(aplicarEnServicio as jest.Mock).mockResolvedValue({ id: 'od1' })
    ;(guardia.aprobacionDelDescuento as jest.Mock).mockReturnValue(undefined)
  })

  it('Codex un-pin r2 #2: la cortesía autorizada con el PIN de un gerente lo deja como autorizador', async () => {
    ;(guardia.tieneCortesiaAutorizada as jest.Mock).mockReturnValue(true)
    ;(guardia.pinDeLaCortesia as jest.Mock).mockReturnValue('sv-gerente')
    ;(guardia.descuentoDeCuentaDelRequest as jest.Mock).mockReturnValue(undefined)
    await applyOrderDiscount(req(), res(), jest.fn() as NextFunction)
    expect(ultimoArgumento()).toEqual({ autorizadoPor: 'sv-gerente' })
  })

  it('el gerente del PIN de «Aplicar descuentos» sigue ganando', async () => {
    ;(guardia.tieneCortesiaAutorizada as jest.Mock).mockReturnValue(false)
    ;(guardia.pinDeLaCortesia as jest.Mock).mockReturnValue(undefined)
    ;(guardia.descuentoDeCuentaDelRequest as jest.Mock).mockReturnValue({ autorizadoPor: 'sv-otro' })
    await applyOrderDiscount(req(), res(), jest.fn() as NextFunction)
    expect(ultimoArgumento()).toEqual({ autorizadoPor: 'sv-otro' })
  })

  it('con permiso propio, sin PIN, no inventa autorizador', async () => {
    ;(guardia.tieneCortesiaAutorizada as jest.Mock).mockReturnValue(true)
    ;(guardia.pinDeLaCortesia as jest.Mock).mockReturnValue(undefined)
    ;(guardia.descuentoDeCuentaDelRequest as jest.Mock).mockReturnValue(undefined)
    await applyOrderDiscount(req(), res(), jest.fn() as NextFunction)
    expect(ultimoArgumento()).toEqual({})
  })
})
