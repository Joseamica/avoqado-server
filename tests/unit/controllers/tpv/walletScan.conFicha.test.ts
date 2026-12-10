/**
 * hz:9520ac8a:D4 · B (Codex B r3 #3): el escaneo de la tarjeta trae la ficha (su descuento) sólo para quien puede ver clientes
 * (`customers:read` en esa sucursal), como «Clientes». Sin él, el escaneo de siempre.
 */
import { Request, Response } from 'express'

jest.mock('../../../../src/middlewares/permissionFlag.middleware', () => ({ tienePermisoEnElVenue: jest.fn() }))
jest.mock('../../../../src/services/wallet/scanWalletPass.service', () => ({ scanWalletPass: jest.fn() }))

import { tienePermisoEnElVenue } from '../../../../src/middlewares/permissionFlag.middleware'
import { scanWalletPass } from '../../../../src/services/wallet/scanWalletPass.service'
import { scanWalletPassHandler } from '../../../../src/controllers/tpv/walletScan.tpv.controller'

const permiso = tienePermisoEnElVenue as jest.Mock
const escanear = scanWalletPass as jest.Mock

function respuesta() {
  const res: any = {}
  res.status = jest.fn(() => res)
  res.json = jest.fn(() => res)
  return res as Response
}
const pedir = () => ({ params: { venueId: 'v1' }, body: { qrToken: 'tok' } }) as unknown as Request

describe('scanWalletPassHandler: la ficha según «ver clientes»', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    escanear.mockResolvedValue({ found: true })
  })

  it.each([
    [true, true],
    [false, false],
  ])('con customers:read=%s pide la ficha=%s', async (tiene, conFicha) => {
    permiso.mockResolvedValue(tiene)

    await scanWalletPassHandler(pedir(), respuesta())

    expect(permiso).toHaveBeenCalledWith(expect.anything(), 'v1', 'customers:read')
    expect(escanear).toHaveBeenCalledWith('v1', 'tok', { conFicha, aceptaCombos: false })
  })

  it('🔴 Codex B r4 #2: si revisar el permiso falla, el escaneo sale igual, sin ficha', async () => {
    permiso.mockRejectedValue(new Error('base caída'))
    const res = respuesta()

    await scanWalletPassHandler(pedir(), res)

    expect(escanear).toHaveBeenCalledWith('v1', 'tok', { conFicha: false, aceptaCombos: false })
    expect((res as any).status).toHaveBeenCalledWith(200)
  })
})
