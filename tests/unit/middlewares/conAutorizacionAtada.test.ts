/**
 * Permisos 4d-2 (hz:a3cf9914:D28): las 5 rutas de pedidos en línea de la TPV. Sin `autorizacion` en el cuerpo corren la MISMA cadena de
 * `checkPermission` de hoy, permiso por permiso (Codex plan r1 #2). Con `autorizacion`: UNA lectura de los permisos de la sesión, la
 * autorización se revisa sin gastarla si a la sesión le falta alguno (Codex plan r2 #5) y la petición queda marcada para que el servicio
 * la gaste en su transacción.
 */
import type { NextFunction, Request, Response } from 'express'
import { prismaMock } from '../../__helpers__/setup'

const cadena: string[] = []
jest.mock('@/middlewares/checkPermission.middleware', () => ({
  ...jest.requireActual('@/middlewares/checkPermission.middleware'),
  checkPermission: (p: string) => (_req: Request, res: Response, next: NextFunction) => {
    cadena.push(p)
    return p === 'orders:update' && (globalThis as any).__niega ? res.status(403).json({ required: p }) : next()
  },
}))
jest.mock('@/middlewares/permissionFlag.middleware', () => ({ permisosEnElVenue: jest.fn() }))
jest.mock('@/services/mobile/permission-override.mobile.service', () => ({
  ...jest.requireActual('@/services/mobile/permission-override.mobile.service'),
  autorizacionValeParaLeer: jest.fn(),
}))

import { conAutorizacionAtada, autorizacionDelRequest } from '@/middlewares/conAutorizacionAtada.middleware'
import { permisosEnElVenue } from '@/middlewares/permissionFlag.middleware'
import { autorizacionValeParaLeer, AutorizacionNoSirveError } from '@/services/mobile/permission-override.mobile.service'

const TOKEN = '6f1c2a8e-1234-4abc-9def-0123456789ab'
const req = (body: any = {}): any => ({
  params: { venueId: 'v1', orderId: 'cmn3a6xr8000kn227eg8zeh50' },
  body,
  authContext: { userId: 'staff-1' },
})
const res = (): any => {
  const r: any = {}
  r.status = jest.fn().mockReturnValue(r)
  r.json = jest.fn().mockReturnValue(r)
  return r
}
const llave = (r: any) => `pedido-en-linea:listo:${r.params.orderId}`
const correr = async (mw: any, rq: any, rs: any) => {
  const next = jest.fn()
  await mw(rq, rs, next)
  await new Promise(s => setImmediate(s))
  return next
}

beforeEach(() => {
  cadena.length = 0
  ;(globalThis as any).__niega = false
  jest.clearAllMocks()
  prismaMock.staffVenue.findUnique.mockResolvedValue({ id: 'sv-cajera', active: true, staff: { active: true } } as any)
})

describe('conAutorizacionAtada', () => {
  it('sin autorizacion: la cadena de hoy, permiso por permiso y en orden; no lee permisos ni PIN', async () => {
    const mw = conAutorizacionAtada(['payments:create', 'orders:update'], llave)
    const next = await correr(mw, req(), res())
    expect(cadena).toEqual(['payments:create', 'orders:update'])
    expect(next).toHaveBeenCalledWith()
    expect(permisosEnElVenue).not.toHaveBeenCalled()
  })

  it('sin autorizacion y sin el segundo permiso: el 403 de hoy (no pasa con uno solo)', async () => {
    ;(globalThis as any).__niega = true
    const rs = res()
    const next = await correr(conAutorizacionAtada(['payments:create', 'orders:update'], llave), req(), rs)
    expect(rs.status).toHaveBeenCalledWith(403)
    expect(next).not.toHaveBeenCalled()
  })

  it('con autorizacion y sin un permiso: una sola lectura, la revisa sin gastarla y marca la petición como requerida', async () => {
    ;(permisosEnElVenue as jest.Mock).mockResolvedValue({ 'payments:create': true, 'orders:update': false })
    ;(autorizacionValeParaLeer as jest.Mock).mockResolvedValue({ vale: true, aplicada: false })
    const rq = req({ autorizacion: TOKEN })
    const next = await correr(conAutorizacionAtada(['payments:create', 'orders:update'], llave), rq, res())
    expect(permisosEnElVenue).toHaveBeenCalledTimes(1)
    expect(cadena).toEqual([])
    expect(next).toHaveBeenCalledWith()
    expect(autorizacionDelRequest(rq)).toEqual({
      token: TOKEN,
      llave: 'pedido-en-linea:listo:cmn3a6xr8000kn227eg8zeh50',
      permisos: ['payments:create', 'orders:update'],
      pidio: 'sv-cajera',
      requerido: true,
      // Codex código r1 #1: lo que le falta a ESTA sesión, de la misma lectura (el controlador dice si puede cobrar).
      faltan: ['orders:update'],
    })
  })

  it('con autorizacion que no sirve: 403 AUTORIZACION_NO_SIRVE antes de llegar al servicio', async () => {
    ;(permisosEnElVenue as jest.Mock).mockResolvedValue({ 'orders:update': false })
    ;(autorizacionValeParaLeer as jest.Mock).mockResolvedValue({ vale: false, motivo: 'GERENTE' })
    const rq = req({ autorizacion: TOKEN })
    const next = await correr(conAutorizacionAtada(['orders:update'], llave), rq, res())
    const e = next.mock.calls[0][0]
    expect(e).toBeInstanceOf(AutorizacionNoSirveError)
    expect(e.message).toBe('El gerente que autorizó ya no puede autorizar esto. Pide el PIN a otro.')
    expect(autorizacionDelRequest(rq)).toBeUndefined()
  })

  it('con autorizacion y con todos los permisos: no la revisa; queda marcada sólo para reconocer un reenvío (requerido: false)', async () => {
    ;(permisosEnElVenue as jest.Mock).mockResolvedValue({ 'orders:update': true })
    const rq = req({ autorizacion: TOKEN })
    const next = await correr(conAutorizacionAtada(['orders:update'], llave), rq, res())
    expect(autorizacionValeParaLeer).not.toHaveBeenCalled()
    expect(next).toHaveBeenCalledWith()
    expect(autorizacionDelRequest(rq)).toMatchObject({ requerido: false, faltan: [] })
  })

  it('Permisos 4e-1 (hz:1c2e2347:D7) · soloAplicada (la comanda): sólo sirve un PIN ya gastado en su llave; sin gastar, 403 NO_SIRVE', async () => {
    ;(permisosEnElVenue as jest.Mock).mockResolvedValue({ 'orders:update': false })
    const mw = conAutorizacionAtada(['orders:update'], llave, { soloAplicada: true })
    ;(autorizacionValeParaLeer as jest.Mock).mockResolvedValue({ vale: true, aplicada: false })
    const sinGastar = req({ autorizacion: TOKEN })
    const e = (await correr(mw, sinGastar, res())).mock.calls[0][0]
    expect(e).toBeInstanceOf(AutorizacionNoSirveError)
    expect(autorizacionDelRequest(sinGastar)).toBeUndefined()
    ;(autorizacionValeParaLeer as jest.Mock).mockResolvedValue({ vale: true, aplicada: true })
    const gastado = req({ autorizacion: TOKEN })
    expect(await correr(mw, gastado, res())).toHaveBeenCalledWith()
    expect(autorizacionDelRequest(gastado)).toMatchObject({ requerido: true })
    // Sin la opción, el mismo PIN sin gastar pasa (lo gasta el servicio): el default no cambia.
    ;(autorizacionValeParaLeer as jest.Mock).mockResolvedValue({ vale: true, aplicada: false })
    expect(await correr(conAutorizacionAtada(['orders:update'], llave), req({ autorizacion: TOKEN }), res())).toHaveBeenCalledWith()
  })

  it('Permisos 4e-3 (hz:1c2e2347:D7) · llave asíncrona: se revisa y se marca con la llave ya leída; sin autorizacion ni se calcula', async () => {
    ;(permisosEnElVenue as jest.Mock).mockResolvedValue({ 'orders:update': false })
    ;(autorizacionValeParaLeer as jest.Mock).mockResolvedValue({ vale: true, aplicada: true })
    const deLaBase = jest.fn(async (r: any) => llave(r))
    const mw = conAutorizacionAtada(['orders:update'], deLaBase, { soloAplicada: true })
    expect(await correr(mw, req(), res())).toHaveBeenCalledWith()
    expect(cadena).toEqual(['orders:update'])
    expect(deLaBase).not.toHaveBeenCalled()

    const rq = req({ autorizacion: TOKEN })
    expect(await correr(mw, rq, res())).toHaveBeenCalledWith()
    const marcada = autorizacionDelRequest(rq)
    expect(marcada).toMatchObject({ llave: 'pedido-en-linea:listo:cmn3a6xr8000kn227eg8zeh50', requerido: true })
    expect((autorizacionValeParaLeer as jest.Mock).mock.calls[0][2]).toBe(marcada)
  })

  it('Permisos 4e-3 · llave asíncrona que falla (la orden no existe): ese error va al manejador, sin revisar el PIN', async () => {
    ;(permisosEnElVenue as jest.Mock).mockResolvedValue({ 'orders:update': false })
    const noExiste = new Error('No encontramos esa venta')
    const rq = req({ autorizacion: TOKEN })
    const next = await correr(
      conAutorizacionAtada(['orders:update'], () => Promise.reject(noExiste)),
      rq,
      res(),
    )
    expect(next.mock.calls).toEqual([[noExiste]])
    expect(autorizacionValeParaLeer).not.toHaveBeenCalled()
    expect(autorizacionDelRequest(rq)).toBeUndefined()
  })

  describe('Permisos 4e-4 (hz:1c2e2347:D7) · cada ruta lee SÓLO su fuente: el encabezado (una lectura) o el cuerpo', () => {
    const enEncabezado = (token: string) => ({ get: (n: string) => (n.toLowerCase() === 'x-autorizacion-atada' ? token : undefined) })

    beforeEach(() => {
      ;(permisosEnElVenue as jest.Mock).mockResolvedValue({ 'orders:update': false })
      ;(autorizacionValeParaLeer as jest.Mock).mockResolvedValue({ vale: true, aplicada: false })
    })

    it('con enEncabezado lee sólo el encabezado', async () => {
      const mw = conAutorizacionAtada(['orders:update'], llave, { enEncabezado: true })
      const enElCuerpo = { ...req({ autorizacion: TOKEN }), get: () => undefined }
      await correr(mw, enElCuerpo, res())
      expect(cadena).toEqual(['orders:update'])
      expect(autorizacionValeParaLeer).not.toHaveBeenCalled()
      expect(autorizacionDelRequest(enElCuerpo)).toBeUndefined()

      const rq = { ...req(), ...enEncabezado(TOKEN) }
      expect(await correr(mw, rq, res())).toHaveBeenCalledWith()
      expect(cadena).toEqual(['orders:update'])
      expect(autorizacionDelRequest(rq)).toMatchObject({ token: TOKEN, requerido: true })
      // Lo que se lee es de hoy: el PIN tiene que seguir vigente aunque ya se haya gastado.
      expect((autorizacionValeParaLeer as jest.Mock).mock.calls[0][4]).toEqual({ vigente: true })
    })

    it('sin enEncabezado, el encabezado no autoriza nada', async () => {
      const mw = conAutorizacionAtada(['orders:update'], llave)
      const rq = { ...req(), ...enEncabezado(TOKEN) }
      await correr(mw, rq, res())
      expect(cadena).toEqual(['orders:update'])
      expect(autorizacionValeParaLeer).not.toHaveBeenCalled()
      expect(autorizacionDelRequest(rq)).toBeUndefined()

      // Y la del cuerpo se revisa como hoy: ya gastada, sirve aunque después venza.
      await correr(mw, req({ autorizacion: TOKEN }), res())
      expect((autorizacionValeParaLeer as jest.Mock).mock.calls[0][4]?.vigente).toBeFalsy()
    })
  })

  it('sesión sin membresía en el negocio: cae a la cadena de hoy (su 403 de membresía)', async () => {
    prismaMock.staffVenue.findUnique.mockResolvedValue(null)
    ;(globalThis as any).__niega = true
    const rs = res()
    await correr(conAutorizacionAtada(['orders:update'], llave), req({ autorizacion: TOKEN }), rs)
    expect(cadena).toEqual(['orders:update'])
    expect(rs.status).toHaveBeenCalledWith(403)
  })

  it.each([
    ['quitada de la sucursal', { id: 'sv-cajera', active: false, staff: { active: true } }],
    ['dada de baja', { id: 'sv-cajera', active: true, staff: { active: false } }],
  ])(
    'cajera %s con una autorización pendiente: cae a la cadena de hoy (su 403), no se revisa el PIN (Codex plan r3 nuevo #1)',
    async (_c, fila) => {
      prismaMock.staffVenue.findUnique.mockResolvedValue(fila as any)
      ;(globalThis as any).__niega = true
      const rs = res()
      await correr(conAutorizacionAtada(['orders:update'], llave), req({ autorizacion: TOKEN }), rs)
      expect(cadena).toEqual(['orders:update'])
      expect(rs.status).toHaveBeenCalledWith(403)
      expect(autorizacionValeParaLeer).not.toHaveBeenCalled()
    },
  )
})
