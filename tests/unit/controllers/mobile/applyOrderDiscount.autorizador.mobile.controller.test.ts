import type { NextFunction, Request, Response } from 'express'
import { applyOrderDiscount } from '@/controllers/mobile/order.mobile.controller'
import { applyOrderDiscount as aplicarEnServicio } from '@/services/mobile/order.mobile.service'
import * as guardia from '@/middlewares/cortesiaPidePermiso.middleware'
import { DescuentoDeCuentaSinPermisoError } from '@/errors/AppError'
import { checkPermission } from '@/middlewares/checkPermission.middleware'

jest.mock('@/services/mobile/order.mobile.service', () => ({ applyOrderDiscount: jest.fn() }))
jest.mock('@/middlewares/cortesiaPidePermiso.middleware', () => ({
  ...jest.requireActual('@/middlewares/cortesiaPidePermiso.middleware'),
  tieneCortesiaAutorizada: jest.fn(),
  pinDeLaCortesia: jest.fn(),
  descuentoDeCuentaDelRequest: jest.fn(),
  aprobacionDelDescuento: jest.fn(),
  aprobacionDeEseDescuento: jest.fn(),
  mesaSinAplicarDescuentos: jest.fn(),
}))
// El 403 canónico de `checkPermission` (el que abre el teclado del gerente en la caja).
jest.mock('@/middlewares/checkPermission.middleware', () => ({
  ...jest.requireActual('@/middlewares/checkPermission.middleware'),
  checkPermission: jest.fn(
    (permiso: string) => (_req: Request, res: Response) =>
      res.status(403).json({ error: 'Forbidden', required: permiso, overridable: true }),
  ),
}))
jest.mock('@/middlewares/permissionFlag.middleware', () => ({ tienePermisoEnVenue: jest.fn().mockResolvedValue(false) }))
import { tienePermisoEnVenue } from '@/middlewares/permissionFlag.middleware'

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

describe('applyOrderDiscount (Mesas), Codex D21 r3 #3: la guardia no pidió «Aplicar descuentos» por ESE descuento', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    ;(guardia.tieneCortesiaAutorizada as jest.Mock).mockReturnValue(false)
    ;(guardia.pinDeLaCortesia as jest.Mock).mockReturnValue(undefined)
    ;(guardia.descuentoDeCuentaDelRequest as jest.Mock).mockReturnValue(undefined)
    ;(guardia.aprobacionDelDescuento as jest.Mock).mockReturnValue({ porPin: 'sv-gerente-d4' })
    ;(guardia.mesaSinAplicarDescuentos as jest.Mock).mockReturnValue('aprobacion')
  })

  it('le pasa al servicio POR QUÉ no se pidió', async () => {
    ;(aplicarEnServicio as jest.Mock).mockResolvedValue({ id: 'od1' })
    await applyOrderDiscount(req(), res(), jest.fn() as NextFunction)
    expect(ultimoArgumento()).toEqual({ sinAplicarDescuentos: 'aprobacion' })
  })

  it('🔴 si el servicio ya no lo ve pidiendo aprobación: el 403 canónico de «Aplicar descuentos» (teclado del gerente), sin error suelto', async () => {
    ;(aplicarEnServicio as jest.Mock).mockRejectedValue(new DescuentoDeCuentaSinPermisoError())
    const r = res()
    const json = r.json // el helper lo envuelve mientras pide el permiso y deja una copia atada al terminar
    const next = jest.fn() as NextFunction
    await applyOrderDiscount(req(), r, next)
    expect(checkPermission).toHaveBeenCalledWith('discounts:apply')
    expect(r.status).toHaveBeenCalledWith(403)
    expect(json).toHaveBeenCalledWith(expect.objectContaining({ required: 'discounts:apply', overridable: true }))
    expect(next).not.toHaveBeenCalled()
    expect(aplicarEnServicio).toHaveBeenCalledTimes(1)
  })
})

describe('applyOrderDiscount (Mesas), Codex D21 r5 #1 y r6: firma el gerente cuyo PIN dejó pasar ESE descuento', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    ;(aplicarEnServicio as jest.Mock).mockResolvedValue({ id: 'od1' })
    ;(guardia.tieneCortesiaAutorizada as jest.Mock).mockReturnValue(false)
    ;(guardia.pinDeLaCortesia as jest.Mock).mockReturnValue(undefined)
    ;(guardia.descuentoDeCuentaDelRequest as jest.Mock).mockReturnValue(undefined)
    ;(guardia.aprobacionDelDescuento as jest.Mock).mockReturnValue({ porPin: 'sv-gerente-d4' })
    ;(guardia.aprobacionDeEseDescuento as jest.Mock).mockReturnValue({ porPin: 'sv-gerente-d4' })
    ;(guardia.mesaSinAplicarDescuentos as jest.Mock).mockReturnValue('aprobacion')
    ;(tienePermisoEnVenue as jest.Mock).mockResolvedValue(false)
  })

  it('r5 #1: al servicio sólo le llega la aprobación de ESE descuento', async () => {
    ;(guardia.aprobacionDeEseDescuento as jest.Mock).mockReturnValue(undefined)
    await applyOrderDiscount(req(), res(), jest.fn() as NextFunction)
    expect(guardia.aprobacionDeEseDescuento).toHaveBeenCalledWith(expect.anything(), 'd-cortesia')
    expect((aplicarEnServicio as jest.Mock).mock.calls[0][5]).toBeUndefined()
  })

  it('🔴 r6: el MESERO con «Aplicar descuentos» propio y el PIN de D4 de ESE descuento: la fila lleva a ese gerente (si el DUEÑO apaga la aprobación a media petición)', async () => {
    ;(tienePermisoEnVenue as jest.Mock).mockResolvedValue(true)
    // `conPermisoDelDescuentoDeCuenta` acredita el permiso propio (sin PIN) antes de correr la operación.
    ;(guardia.descuentoDeCuentaDelRequest as jest.Mock).mockReturnValue({})
    ;(guardia.pinDeLaCortesia as jest.Mock).mockReturnValue('sv-gerente-comp')
    await applyOrderDiscount(req(), res(), jest.fn() as NextFunction)
    expect(ultimoArgumento()).toEqual({ autorizadoPor: 'sv-gerente-d4' })
  })

  it('el PIN de «Aplicar descuentos» de esta petición sigue ganando', async () => {
    ;(guardia.descuentoDeCuentaDelRequest as jest.Mock).mockReturnValue({ autorizadoPor: 'sv-otro' })
    await applyOrderDiscount(req(), res(), jest.fn() as NextFunction)
    expect(ultimoArgumento()).toEqual({ autorizadoPor: 'sv-otro' })
  })
})
