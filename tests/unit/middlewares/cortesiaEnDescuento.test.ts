/**
 * D1 (hz:f34960c5:D1): aplicar un descuento suelto que regala — de catálogo tipo COMP (`discountId`) o manual `type: COMP` — pide
 * `orders:comp` por `checkPermission` (PIN de gerente incluido) y deja la acreditación en el request para el servicio.
 */
import type { NextFunction, Request, Response } from 'express'
import {
  aprobacionDeEseDescuento,
  checkAprobacionDelDescuento,
  checkCortesiaEnDescuento,
  checkDescuentoDeMesa,
  conCortesiaSiRegala,
  conPermisoDelDescuentoDeCuenta,
  descuentoDeCuentaDelRequest,
  mesaSinAplicarDescuentos,
  pinDeLaCortesia,
  recordarPinDeEditarOrden,
  tieneCortesiaAutorizada,
} from '@/middlewares/cortesiaPidePermiso.middleware'
import { DescuentoDeCuentaSinPermisoError, RegaloSinPermisoError } from '@/errors/AppError'
import { checkPermission } from '@/middlewares/checkPermission.middleware'
import prisma from '@/utils/prismaClient'
import { tienePermisoEnVenue } from '@/middlewares/permissionFlag.middleware'
import { gerenteDelPinPuede } from '@/services/mobile/permission-override.mobile.service'

let mockPermissionResult: 'granted' | 'denied' | 'sinAcceso' | 'falla' = 'granted'
/** Simula el PIN de gerente que consume ESTE check (checkPermission deja `authContext.overrideAuthorizedBy`). */
let mockPinConsumido: string | undefined

jest.mock('@/middlewares/checkPermission.middleware', () => ({
  checkPermission: jest.fn((permiso: string) => (req: Request, res: Response, next: NextFunction) => {
    // Las tres respuestas directas de `checkPermission`: el 403 canónico (con `required`), sin acceso al negocio y el 500.
    if (mockPermissionResult === 'denied') return res.status(403).json({ error: 'Forbidden', required: permiso })
    if (mockPermissionResult === 'sinAcceso') return res.status(403).json({ error: 'Forbidden', message: 'No access to this venue' })
    if (mockPermissionResult === 'falla')
      return res.status(500).json({ error: 'Internal Server Error', message: 'Failed to verify permissions' })
    if (mockPinConsumido) (req as any).authContext.overrideAuthorizedBy = mockPinConsumido
    return next()
  }),
}))
jest.mock('@/utils/prismaClient', () => ({ __esModule: true, default: { discount: { findFirst: jest.fn() } } }))
jest.mock('@/middlewares/permissionFlag.middleware', () => ({ tienePermisoEnVenue: jest.fn() }))
jest.mock('@/services/mobile/permission-override.mobile.service', () => ({
  ...jest.requireActual('@/services/mobile/permission-override.mobile.service'),
  gerenteDelPinPuede: jest.fn(),
}))

const findFirst = prisma.discount.findFirst as jest.Mock

function request(body: Record<string, unknown>): Request {
  return { params: { venueId: 'venue-1' }, authContext: { userId: 'cashier-1' }, body } as unknown as Request
}

async function run(req: Request) {
  const res: any = { statusCode: null }
  res.status = jest.fn((code: number) => {
    res.statusCode = code
    return res
  })
  res.json = jest.fn(() => res)
  const next = jest.fn()
  await checkCortesiaEnDescuento(req, res, next)
  return { res, next }
}

beforeEach(() => {
  jest.clearAllMocks()
  mockPermissionResult = 'granted'
  mockPinConsumido = undefined
  findFirst.mockResolvedValue(null)
})

describe('D1: descuento suelto que regala pide orders:comp', () => {
  it('cortesía manual (type COMP): pide orders:comp y acredita el request', async () => {
    const req = request({ type: 'COMP', value: 100, reason: 'Invitación' })
    const { next } = await run(req)
    expect(checkPermission).toHaveBeenCalledWith('orders:comp')
    expect(next).toHaveBeenCalledWith()
    expect(tieneCortesiaAutorizada(req)).toBe(true)
  })

  it('descuento de catálogo COMP de este negocio: pide orders:comp', async () => {
    findFirst.mockResolvedValue({ id: 'disc-comp' })
    const req = request({ discountId: 'disc-comp' })
    await run(req)
    expect(findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ venueId: 'venue-1', type: 'COMP', id: { in: ['disc-comp'] } }) }),
    )
    expect(checkPermission).toHaveBeenCalledWith('orders:comp')
    expect(tieneCortesiaAutorizada(req)).toBe(true)
  })

  it('sin el permiso: 403 y no sigue', async () => {
    mockPermissionResult = 'denied'
    const req = request({ type: 'COMP', value: 100, reason: 'x' })
    const { res, next } = await run(req)
    expect(res.statusCode).toBe(403)
    expect(next).not.toHaveBeenCalled()
    expect(tieneCortesiaAutorizada(req)).toBe(false)
  })

  it('un descuento que no regala no pide nada ni acredita', async () => {
    const req = request({ discountId: 'disc-10' })
    const { next } = await run(req)
    expect(checkPermission).not.toHaveBeenCalled()
    expect(next).toHaveBeenCalledWith()
    expect(tieneCortesiaAutorizada(req)).toBe(false)
  })

  it('un descuento manual de % no consulta la base ni pide nada', async () => {
    const { next } = await run(request({ type: 'PERCENTAGE', value: 10, reason: 'x' }))
    expect(findFirst).not.toHaveBeenCalled()
    expect(checkPermission).not.toHaveBeenCalled()
    expect(next).toHaveBeenCalledWith()
  })

  // Codex D1 r4 #3: un PIN usado antes para OTRO permiso del request no aprueba la cortesía.
  it('el PIN que consumió el check de cortesía queda como su autorizador', async () => {
    mockPinConsumido = 'sv-gerente'
    const req = request({ type: 'COMP', value: 100, reason: 'x' })
    await run(req)
    expect(pinDeLaCortesia(req)).toBe('sv-gerente')
  })

  it('D4 (Codex r2 #3): si el MISMO gerente ya autorizó otro permiso del request, su PIN de cortesía sí cuenta', async () => {
    mockPinConsumido = 'sv-gerente'
    const req = request({ type: 'COMP', value: 100, reason: 'x' })
    ;(req as any).authContext.overrideAuthorizedBy = 'sv-gerente'
    await run(req)
    expect(pinDeLaCortesia(req)).toBe('sv-gerente')
  })

  it('un PIN previo de otro permiso (discounts:apply) no se registra como aprobador de la cortesía', async () => {
    const req = request({ type: 'COMP', value: 100, reason: 'x' })
    ;(req as any).authContext.overrideAuthorizedBy = 'sv-gerente-de-descuentos'
    await run(req)
    expect(tieneCortesiaAutorizada(req)).toBe(true)
    expect(pinDeLaCortesia(req)).toBeUndefined()
  })
})

// hz:e0b12f00:D1: el servicio descubre que el descuento deja la cuenta en $0 y el controlador pide `orders:comp` (PIN incluido).
describe('D1·$0: conCortesiaSiRegala', () => {
  const respuesta = () => {
    const res: any = { statusCode: null }
    res.status = jest.fn((code: number) => {
      res.statusCode = code
      return res
    })
    res.json = jest.fn(() => res)
    return res
  }

  it('si no regala: una sola vuelta, sin pedir permiso', async () => {
    const operacion = jest.fn().mockResolvedValue('ok')
    expect(await conCortesiaSiRegala(request({}), respuesta(), operacion)).toBe('ok')
    expect(operacion).toHaveBeenCalledTimes(1)
    expect(operacion).toHaveBeenCalledWith(undefined)
    expect(checkPermission).not.toHaveBeenCalled()
  })

  it('regala y el PIN de un gerente lo autoriza: segunda vuelta con ese gerente', async () => {
    mockPinConsumido = 'sv-gerente'
    const operacion = jest.fn().mockRejectedValueOnce(new RegaloSinPermisoError()).mockResolvedValueOnce('ok')
    expect(await conCortesiaSiRegala(request({}), respuesta(), operacion)).toBe('ok')
    expect(checkPermission).toHaveBeenCalledWith('orders:comp')
    expect(operacion).toHaveBeenLastCalledWith({ porPin: 'sv-gerente' })
  })

  it('regala y quien llama tiene el permiso (sin PIN): segunda vuelta sin gerente', async () => {
    const operacion = jest.fn().mockRejectedValueOnce(new RegaloSinPermisoError()).mockResolvedValueOnce('ok')
    expect(await conCortesiaSiRegala(request({}), respuesta(), operacion)).toBe('ok')
    expect(operacion).toHaveBeenLastCalledWith({ porPin: undefined })
  })

  it('regala y no hay permiso ni PIN: 403 canónico, una sola vuelta y devuelve undefined', async () => {
    mockPermissionResult = 'denied'
    const res = respuesta()
    const operacion = jest.fn().mockRejectedValueOnce(new RegaloSinPermisoError())
    expect(await conCortesiaSiRegala(request({}), res, operacion)).toBeUndefined()
    expect(res.statusCode).toBe(403)
    expect(operacion).toHaveBeenCalledTimes(1)
  })

  it('otro error: se propaga sin pedir permiso', async () => {
    const operacion = jest.fn().mockRejectedValueOnce(new Error('otra cosa'))
    await expect(conCortesiaSiRegala(request({}), respuesta(), operacion)).rejects.toThrow('otra cosa')
    expect(checkPermission).not.toHaveBeenCalled()
  })
})

describe('D6 (hz:1d10e3f9:D6): el descuento del catálogo de una MESA pide discounts:apply', () => {
  const correr = async (req: Request) => {
    const res: any = { status: jest.fn(() => res), json: jest.fn(() => res) }
    const next = jest.fn()
    await checkDescuentoDeMesa(req, res, next)
    return { res, next }
  }

  it('declara su permiso para las pruebas de cableado', () => {
    expect((checkDescuentoDeMesa as any).requiredPermission).toBe('discounts:apply')
  })

  it('sin cortesía ni aprobación: pide discounts:apply al llegar la petición', async () => {
    const req = request({ discountId: 'disc-10' })
    const { next } = await correr(req)
    expect(checkPermission).toHaveBeenCalledWith('discounts:apply')
    expect(next).toHaveBeenCalledWith()
    // Con el permiso propio no hay gerente que anotar.
    expect(descuentoDeCuentaDelRequest(req)).toBeUndefined()
    expect(mesaSinAplicarDescuentos(req)).toBeUndefined()
  })

  it('sin el permiso: 403 y no sigue', async () => {
    mockPermissionResult = 'denied'
    const { res, next } = await correr(request({ discountId: 'disc-10' }))
    expect(res.status).toHaveBeenCalledWith(403)
    expect(next).not.toHaveBeenCalled()
  })

  it('con el PIN de un gerente: queda como autorizador de la fila', async () => {
    mockPinConsumido = 'staffvenue-gerente'
    const req = request({ discountId: 'disc-10' })
    await correr(req)
    expect(descuentoDeCuentaDelRequest(req)).toEqual({ autorizadoPor: 'staffvenue-gerente' })
  })

  it('si el mismo descuento ya pasó por la cortesía (COMP), no pide un segundo PIN', async () => {
    findFirst.mockResolvedValue({ id: 'disc-comp' })
    const req = request({ discountId: 'disc-comp' })
    await run(req)
    ;(checkPermission as jest.Mock).mockClear()
    const { next } = await correr(req)
    expect(checkPermission).not.toHaveBeenCalled()
    expect(next).toHaveBeenCalledWith()
    // D13 (Codex código-b r4 #1): el servicio sabe que pasó SÓLO por la cortesía (si bajo su candado ya no lo es, 403).
    expect(mesaSinAplicarDescuentos(req)).toBe('cortesia')
  })

  it('🔴 Codex r4 #4: «type: COMP» con un descuento ORDINARIO del catálogo: la cortesía no lo cubre, pide discounts:apply', async () => {
    findFirst.mockResolvedValue(null) // disc-10 no es COMP
    const req = request({ discountId: 'disc-10', type: 'COMP' })
    await run(req) // la cortesía pasa por el `type`
    ;(checkPermission as jest.Mock).mockClear()
    await correr(req)
    expect(checkPermission).toHaveBeenCalledWith('discounts:apply')
  })

  describe('D21 (Codex D13 r6 #1): la aprobación de D4 sólo cubre ESE descuento', () => {
    // `disc-aprob` pide aprobación; `disc-10` no. Las consultas de D4 (OR de ids) y de esta guardia (id) se contestan igual.
    const conAprobacion = async (body: Record<string, unknown>) => {
      findFirst.mockImplementation(async ({ where }: any) => {
        if (where.requiresApproval !== true) return null
        const ids: string[] = where.id ? [where.id] : (where.OR ?? []).flatMap((o: any) => o.id?.in ?? [])
        return ids.includes('disc-aprob') ? { id: 'disc-aprob' } : null
      })
      mockPinConsumido = 'sv-gerente-d4'
      const req = request(body)
      const res: any = { status: jest.fn(() => res), json: jest.fn(() => res) }
      await checkAprobacionDelDescuento(req, res, jest.fn())
      mockPinConsumido = undefined
      ;(checkPermission as jest.Mock).mockClear()
      return req
    }

    it('🔴 la aprobación de OTRO descuento del cuerpo no cubre éste: pide discounts:apply', async () => {
      const req = await conAprobacion({ discountId: 'disc-10', descuentoDelCliente: { discountId: 'disc-aprob' } })
      const { next } = await correr(req)
      expect(checkPermission).toHaveBeenCalledWith('discounts:apply')
      expect(next).toHaveBeenCalledWith()
    })

    it('la de ESE mismo descuento sí: no pide un segundo PIN', async () => {
      const req = await conAprobacion({ discountId: 'disc-aprob' })
      const { next } = await correr(req)
      expect(checkPermission).not.toHaveBeenCalled()
      expect(next).toHaveBeenCalledWith()
      // Codex D21 r3 #3: deja dicho POR QUÉ no lo pidió, para que la transacción lo vuelva a juzgar con lo que lea.
      expect(mesaSinAplicarDescuentos(req)).toBe('aprobacion')
    })

    it('🔴 Codex r5 #3: el DUEÑO le quita la aprobación entre las dos guardias: la segunda no vuelve a leer, no pide otro PIN', async () => {
      const req = await conAprobacion({ discountId: 'disc-aprob' })
      findFirst.mockResolvedValue(null) // ya no pide aprobación
      const { res, next } = await correr(req)
      expect(checkPermission).not.toHaveBeenCalled()
      expect(res.status).not.toHaveBeenCalled()
      expect(next).toHaveBeenCalledWith()
      expect(mesaSinAplicarDescuentos(req)).toBe('aprobacion')
    })

    it('🔴 Codex r5 #1: si el cuerpo trae OTRO descuento además de ése, la aprobación no dice cuál autorizó: pide discounts:apply', async () => {
      const req = await conAprobacion({ discountId: 'disc-aprob', descuentoDelCliente: { discountId: 'disc-otro' } })
      expect(aprobacionDeEseDescuento(req, 'disc-aprob')).toBeUndefined()
      await correr(req)
      expect(checkPermission).toHaveBeenCalledWith('discounts:apply')
      expect(mesaSinAplicarDescuentos(req)).toBeUndefined()
    })

    it('r5 #1: con sólo ESE descuento en el cuerpo, la aprobación es la suya (con el gerente del PIN)', async () => {
      const req = await conAprobacion({ discountId: 'disc-aprob' })
      expect(aprobacionDeEseDescuento(req, 'disc-aprob')).toEqual({ porPin: 'sv-gerente-d4' })
      expect(aprobacionDeEseDescuento(req, 'disc-10')).toBeUndefined()
    })

    it('🔴 Codex r5 #3: la cortesía que vio ESE descuento como cortesía lo cubre aunque el DUEÑO lo cambie antes de la segunda guardia', async () => {
      findFirst.mockResolvedValue({ id: 'disc-comp' })
      const req = request({ discountId: 'disc-comp' })
      await run(req)
      findFirst.mockResolvedValue(null) // el DUEÑO lo pasó a %
      ;(checkPermission as jest.Mock).mockClear()
      const { next } = await correr(req)
      expect(checkPermission).not.toHaveBeenCalled()
      expect(next).toHaveBeenCalledWith()
      expect(mesaSinAplicarDescuentos(req)).toBe('cortesia')
    })

    it('r3 #3: por la cortesía, lo dice igual; si pidió «Aplicar descuentos», nada', async () => {
      findFirst.mockResolvedValue({ id: 'disc-comp' })
      const req = request({ discountId: 'disc-comp' })
      await run(req)
      await correr(req)
      expect(mesaSinAplicarDescuentos(req)).toBe('cortesia')

      findFirst.mockResolvedValue(null)
      const otra = request({ discountId: 'disc-10' })
      await correr(otra)
      expect(checkPermission).toHaveBeenCalledWith('discounts:apply')
      expect(mesaSinAplicarDescuentos(otra)).toBeUndefined()
    })
  })

  describe('apps viejas en Mesas: el PIN que ya pagó «Editar órdenes» en esta petición', () => {
    // El MESERO sin «Editar órdenes» ni «Aplicar descuentos» toca un descuento: la app vieja pide UN PIN (el de orders:update) y
    // reintenta UNA vez. checkPermission('orders:update') gasta ese PIN y deja a su gerente en `overrideAuthorizedBy`.
    const conPinPrevio = (body: Record<string, unknown>) => {
      const req = request(body)
      ;(req as any).authContext.overrideAuthorizedBy = 'sv-gerente'
      recordarPinDeEditarOrden(req, {} as Response, jest.fn())
      return req
    }

    it('🔴 si ESE gerente tiene discounts:apply, lo cubre: pasa sin segundo PIN y queda como autorizador', async () => {
      mockPermissionResult = 'denied' // el mesero no lo tiene y no trae otro PIN
      ;(tienePermisoEnVenue as jest.Mock).mockResolvedValue(false)
      ;(gerenteDelPinPuede as jest.Mock).mockResolvedValue(true)
      const req = conPinPrevio({ discountId: 'disc-10' })
      const { res, next } = await correr(req)
      expect(gerenteDelPinPuede).toHaveBeenCalledWith('venue-1', 'sv-gerente', 'discounts:apply')
      expect(res.status).not.toHaveBeenCalled()
      expect(next).toHaveBeenCalledWith()
      expect(descuentoDeCuentaDelRequest(req)).toEqual({ autorizadoPor: 'sv-gerente' })
    })

    it('si ese gerente NO tiene discounts:apply: se pide como siempre (403)', async () => {
      mockPermissionResult = 'denied'
      ;(tienePermisoEnVenue as jest.Mock).mockResolvedValue(false)
      ;(gerenteDelPinPuede as jest.Mock).mockResolvedValue(false)
      const { res, next } = await correr(conPinPrevio({ discountId: 'disc-10' }))
      expect(res.status).toHaveBeenCalledWith(403)
      expect(next).not.toHaveBeenCalled()
    })

    it('con el permiso propio no se usa el PIN de otro permiso: pasa sin autorizador', async () => {
      ;(tienePermisoEnVenue as jest.Mock).mockResolvedValue(true)
      const req = conPinPrevio({ discountId: 'disc-10' })
      const { next } = await correr(req)
      expect(gerenteDelPinPuede).not.toHaveBeenCalled()
      expect(next).toHaveBeenCalledWith()
      expect(descuentoDeCuentaDelRequest(req)).toBeUndefined()
    })

    it('sin PIN previo no consulta nada de más', async () => {
      await correr(request({ discountId: 'disc-10' }))
      expect(tienePermisoEnVenue).not.toHaveBeenCalled()
      expect(gerenteDelPinPuede).not.toHaveBeenCalled()
    })

    it('Codex un-pin r1 #3: una cortesía del catálogo con ese PIN: si el gerente tiene orders:comp, la cortesía pasa con él', async () => {
      findFirst.mockResolvedValue({ id: 'disc-comp' })
      mockPermissionResult = 'denied'
      ;(tienePermisoEnVenue as jest.Mock).mockResolvedValue(false)
      ;(gerenteDelPinPuede as jest.Mock).mockResolvedValue(true)
      const req = conPinPrevio({ discountId: 'disc-comp' })
      const { res, next } = await run(req)
      expect(gerenteDelPinPuede).toHaveBeenCalledWith('venue-1', 'sv-gerente', 'orders:comp')
      expect(res.status).not.toHaveBeenCalled()
      expect(next).toHaveBeenCalledWith()
      expect(pinDeLaCortesia(req)).toBe('sv-gerente')
      // y la guardia del descuento ya no pide nada más
      ;(gerenteDelPinPuede as jest.Mock).mockClear()
      const fin = await correr(req)
      expect(fin.next).toHaveBeenCalledWith()
      expect(gerenteDelPinPuede).not.toHaveBeenCalled()
    })

    it('🔴 Codex un-pin r1 #1: el PIN que gastó la CORTESÍA no firma un descuento ordinario', async () => {
      // «type: COMP» con un descuento ORDINARIO del catálogo: la cortesía gasta el PIN del gerente (orders:comp) y la guardia final
      // ve ese PIN en `overrideAuthorizedBy`. No viene de «Editar órdenes»: no cubre `discounts:apply`.
      const req = request({ discountId: 'disc-10', type: 'COMP' })
      recordarPinDeEditarOrden(req, {} as Response, jest.fn()) // sin PIN en «Editar órdenes»
      mockPinConsumido = 'sv-cortesia'
      await run(req)
      mockPinConsumido = undefined
      mockPermissionResult = 'denied'
      ;(tienePermisoEnVenue as jest.Mock).mockResolvedValue(false)
      ;(gerenteDelPinPuede as jest.Mock).mockResolvedValue(true)
      const { res, next } = await correr(req)
      expect(gerenteDelPinPuede).not.toHaveBeenCalled()
      expect(res.status).toHaveBeenCalledWith(403)
      expect(next).not.toHaveBeenCalled()
    })

    it('si la base falla: error, nunca «pasa»', async () => {
      ;(tienePermisoEnVenue as jest.Mock).mockResolvedValue(false)
      ;(gerenteDelPinPuede as jest.Mock).mockRejectedValue(new Error('db down'))
      const { res, next } = await correr(conPinPrevio({ discountId: 'disc-10' }))
      expect(next).toHaveBeenCalledWith(expect.any(Error))
      expect(res.status).not.toHaveBeenCalled()
    })
  })

  it('el manual «type: COMP» sin id del catálogo: la cortesía lo cubre', async () => {
    const req = request({ type: 'COMP', amount: 50 })
    await run(req)
    ;(checkPermission as jest.Mock).mockClear()
    const { next } = await correr(req)
    expect(checkPermission).not.toHaveBeenCalled()
    expect(next).toHaveBeenCalledWith()
  })
})

describe('D6 · B (hz:1d10e3f9:D6): conPermisoDelDescuentoDeCuenta — el escritor juzga, aquí sólo se pide el PIN y se repite', () => {
  beforeEach(() => {
    ;(tienePermisoEnVenue as jest.Mock).mockResolvedValue(false)
  })

  const respuesta = () => {
    const res: any = { statusCode: null }
    res.status = jest.fn((code: number) => {
      res.statusCode = code
      return res
    })
    res.json = jest.fn(() => res)
    return res
  }

  it('con el permiso propio: una sola vuelta con él, sin pedir nada (quien lo tiene no nota nada)', async () => {
    ;(tienePermisoEnVenue as jest.Mock).mockResolvedValue(true)
    const operacion = jest.fn().mockResolvedValue('ok')
    expect(await conPermisoDelDescuentoDeCuenta(request({}), respuesta(), true, operacion)).toBe('ok')
    expect(operacion).toHaveBeenCalledTimes(1)
    expect(operacion).toHaveBeenCalledWith({ conPermisoPropio: true })
    expect(tienePermisoEnVenue).toHaveBeenCalledWith(expect.anything(), 'discounts:apply')
    expect(checkPermission).not.toHaveBeenCalled()
  })

  it('una operación que no puede pedirlo ni consulta el permiso', async () => {
    const operacion = jest.fn().mockResolvedValue('ok')
    expect(await conPermisoDelDescuentoDeCuenta(request({}), respuesta(), false, operacion)).toBe('ok')
    expect(operacion).toHaveBeenCalledWith({})
    expect(tienePermisoEnVenue).not.toHaveBeenCalled()
  })

  it('el escritor dice que falta y un gerente pone su PIN (encabezado): segunda vuelta con él, que queda acreditado', async () => {
    mockPinConsumido = 'sv-gerente'
    const req = request({})
    const operacion = jest.fn().mockRejectedValueOnce(new DescuentoDeCuentaSinPermisoError()).mockResolvedValueOnce('ok')
    expect(await conPermisoDelDescuentoDeCuenta(req, respuesta(), true, operacion)).toBe('ok')
    expect(checkPermission).toHaveBeenCalledWith('discounts:apply')
    expect(operacion).toHaveBeenNthCalledWith(1, {})
    expect(operacion).toHaveBeenLastCalledWith({ autorizadoPor: 'sv-gerente' })
    // Una vuelta más por la cortesía conserva la acreditación sin volver a pedirla.
    expect(descuentoDeCuentaDelRequest(req)).toEqual({ autorizadoPor: 'sv-gerente' })
  })

  it('sin permiso ni PIN: el 403 canónico (con teclado), una sola vuelta y devuelve undefined', async () => {
    mockPermissionResult = 'denied'
    const res = respuesta()
    const operacion = jest.fn().mockRejectedValueOnce(new DescuentoDeCuentaSinPermisoError())
    expect(await conPermisoDelDescuentoDeCuenta(request({}), res, true, operacion)).toBeUndefined()
    expect(res.statusCode).toBe(403)
    expect(operacion).toHaveBeenCalledTimes(1)
  })

  it('ya acreditado (la promoción de la ruta) y el escritor aún dice que falta: no se pide otro PIN, el error sube', async () => {
    mockPinConsumido = 'sv-gerente'
    const req = request({})
    await conPermisoDelDescuentoDeCuenta(
      req,
      respuesta(),
      true,
      jest.fn().mockRejectedValueOnce(new DescuentoDeCuentaSinPermisoError()).mockResolvedValueOnce('ok'),
    )
    ;(checkPermission as jest.Mock).mockClear()
    await expect(
      conPermisoDelDescuentoDeCuenta(req, respuesta(), true, jest.fn().mockRejectedValue(new DescuentoDeCuentaSinPermisoError())),
    ).rejects.toBeInstanceOf(DescuentoDeCuentaSinPermisoError)
    expect(checkPermission).not.toHaveBeenCalled()
  })

  it('🔴 B v2 (Codex código r1 #5): el 403 del PIN de la cuenta («ya se usó», gerente no activo) no gasta el tope del cobro con saldo', async () => {
    const yaSeUso = Object.assign(new Error('El código del gerente para este descuento ya se usó'), {
      statusCode: 403,
      code: 'DESCUENTO_DE_CUENTA_SIN_AUTORIZACION',
    })
    const res = respuesta()
    await expect(conPermisoDelDescuentoDeCuenta(request({}), res, true, jest.fn().mockRejectedValueOnce(yaSeUso))).rejects.toBe(yaSeUso)
    expect(res.locals).toEqual({ noCuentaComoIntentoFallido: true })
    // En la segunda vuelta (con el PIN del encabezado) también.
    mockPinConsumido = 'sv-gerente'
    const res2 = respuesta()
    const operacion = jest.fn().mockRejectedValueOnce(new DescuentoDeCuentaSinPermisoError()).mockRejectedValueOnce(yaSeUso)
    await expect(conPermisoDelDescuentoDeCuenta(request({}), res2, true, operacion)).rejects.toBe(yaSeUso)
    expect(res2.locals).toEqual({ noCuentaComoIntentoFallido: true })
    // Cualquier otro error sí cuenta.
    const res3 = respuesta()
    await expect(
      conPermisoDelDescuentoDeCuenta(request({}), res3, true, jest.fn().mockRejectedValueOnce(new Error('otra cosa'))),
    ).rejects.toThrow('otra cosa')
    expect(res3.locals?.noCuentaComoIntentoFallido).toBeUndefined()
  })

  it('🔴 Codex código r2 #6: sólo el 403 que pide el PIN no cuenta en el tope del cobro con saldo; «sin acceso» y el 500 sí', async () => {
    const vuelta = async (modo: typeof mockPermissionResult) => {
      mockPermissionResult = modo
      const res = respuesta()
      await conPermisoDelDescuentoDeCuenta(request({}), res, true, jest.fn().mockRejectedValueOnce(new DescuentoDeCuentaSinPermisoError()))
      return res
    }
    expect((await vuelta('denied')).locals?.noCuentaComoIntentoFallido).toBe(true)
    const sinAcceso = await vuelta('sinAcceso')
    expect(sinAcceso.statusCode).toBe(403)
    expect(sinAcceso.locals?.noCuentaComoIntentoFallido).toBeUndefined()
    const falla = await vuelta('falla')
    expect(falla.statusCode).toBe(500)
    expect(falla.locals?.noCuentaComoIntentoFallido).toBeUndefined()
  })

  it('otro error (el PIN del cuerpo ya usado, la base): se propaga sin pedir permiso', async () => {
    const operacion = jest.fn().mockRejectedValueOnce(new Error('otra cosa'))
    await expect(conPermisoDelDescuentoDeCuenta(request({}), respuesta(), true, operacion)).rejects.toThrow('otra cosa')
    expect(checkPermission).not.toHaveBeenCalled()
  })

  it('si la base no contesta al revisar el permiso propio: error (nunca «tiene permiso»)', async () => {
    ;(tienePermisoEnVenue as jest.Mock).mockRejectedValue(new Error('base caída'))
    const operacion = jest.fn()
    await expect(conPermisoDelDescuentoDeCuenta(request({}), respuesta(), true, operacion)).rejects.toThrow('base caída')
    expect(operacion).not.toHaveBeenCalled()
  })
})
