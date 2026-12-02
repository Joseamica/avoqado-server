import type { NextFunction, Request, Response } from 'express'

import { createOrderWithItems } from '@/controllers/tpv/order.tpv.controller'
import * as orderTpvService from '@/services/tpv/order.tpv.service'

/** hz:5fad4f26:D13: la versión de la TPV (`X-App-Version-Code`) llega al servicio, que decide si rechaza los extras fuera de regla. */
describe('TPV «Cobrar»: la versión de la terminal llega al servicio', () => {
  afterEach(() => jest.restoreAllMocks())

  const llamar = async (headers: Record<string, unknown> | undefined) => {
    const crear = jest.spyOn(orderTpvService, 'createOrderWithItems').mockResolvedValue({ id: 'o1' } as any)
    const req = {
      params: { venueId: 'v1' },
      headers,
      body: { staffId: 'vendedor', items: [{ productId: 'p1', quantity: 1 }], appVersionCode: 999 },
      authContext: { userId: 'quien-cobra' },
    } as unknown as Request<{ venueId: string }>
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() } as unknown as Response
    const next = jest.fn() as unknown as NextFunction
    await createOrderWithItems(req, res, next)
    expect(next).not.toHaveBeenCalled()
    return crear
  }

  it('con el encabezado: el número (y nunca lo que diga el cuerpo)', async () => {
    const crear = await llamar({ 'x-app-version-code': '123' })
    expect(crear).toHaveBeenCalledWith('v1', expect.objectContaining({ appVersionCode: 123 }))
  })

  it('sin encabezado, o con basura: null (la venta no se rechaza por sus extras)', async () => {
    expect(await llamar({})).toHaveBeenCalledWith('v1', expect.objectContaining({ appVersionCode: null }))
    jest.restoreAllMocks()
    expect(await llamar({ 'x-app-version-code': '12a' })).toHaveBeenCalledWith('v1', expect.objectContaining({ appVersionCode: null }))
    jest.restoreAllMocks()
    expect(await llamar(undefined)).toHaveBeenCalledWith('v1', expect.objectContaining({ appVersionCode: null }))
  })
})
