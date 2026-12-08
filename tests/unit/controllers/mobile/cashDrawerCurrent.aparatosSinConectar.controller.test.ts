/**
 * hz:de3ca3e4:D1 (plan v12 §9): `GET /cash-drawer/current` lleva `aparatosSinConectar` al lado de `data` (aditivo); si su lectura no
 * contestó (`undefined`), la respuesta sale sin el campo y todo lo demás igual.
 */
import type { NextFunction, Request, Response } from 'express'

import { getCurrent } from '@/controllers/mobile/cash-drawer.mobile.controller'
import * as cashDrawerService from '@/services/mobile/cash-drawer.mobile.service'

jest.mock('@/services/mobile/cash-drawer.mobile.service', () => ({ getCajaActual: jest.fn(), aparatosSinConectar: jest.fn() }))
jest.mock('@/services/shared/cajasAbiertasEnMemoria', () => ({ fotoDeHoy: jest.fn() }))

const caja = { sesion: null, caja: { id: null, nombre: 'Caja principal', ninguna: false }, efectivoAntesDeAbrir: null, ultimaCerradaId: null, fotoDeLaCaja: null }

function llamar() {
  const res = { json: jest.fn() } as unknown as Response
  return getCurrent({ params: { venueId: 'v-1' }, query: {} } as unknown as Request, res, jest.fn() as NextFunction).then(
    () => (res.json as jest.Mock).mock.calls[0][0],
  )
}

describe('getCurrent (controller) — aparatosSinConectar', () => {
  beforeEach(() => (cashDrawerService.getCajaActual as jest.Mock).mockResolvedValue(caja))

  it('lleva la lista al lado de `data`', async () => {
    const lista = [{ nombre: 'Barra', ultimaVez: '2026-12-08T20:45:00.000Z' }]
    ;(cashDrawerService.aparatosSinConectar as jest.Mock).mockResolvedValue(lista)
    expect(await llamar()).toMatchObject({ success: true, data: null, aparatosSinConectar: lista })
  })

  it('si la lectura no contestó, sale sin el campo', async () => {
    ;(cashDrawerService.aparatosSinConectar as jest.Mock).mockResolvedValue(undefined)
    const body = await llamar()
    expect(body).toMatchObject({ success: true, data: null })
    expect(body).not.toHaveProperty('aparatosSinConectar')
  })
})
