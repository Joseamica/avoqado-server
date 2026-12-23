/**
 * D4 (hz:f34960c5:D4): un % o fijo de catálogo con «Requiere aprobación» lo aplica quien tiene `tpv-orders:discount` o un gerente
 * con su PIN (`checkPermission`, que consume `X-Permission-Override` o contesta el 403 `overridable`). El middleware sólo acredita
 * ESTE request; el servicio vuelve a mirar bajo su candado.
 */
import type { NextFunction, Request, Response } from 'express'
import { aprobacionDelDescuento, checkAprobacionDelDescuento, recordarPinDeEditarOrden } from '@/middlewares/cortesiaPidePermiso.middleware'
import { checkPermission } from '@/middlewares/checkPermission.middleware'
import { tienePermisoEnVenue } from '@/middlewares/permissionFlag.middleware'
import prisma from '@/utils/prismaClient'
import { gerenteDelPinPuede } from '@/services/mobile/permission-override.mobile.service'

let mockPermissionResult: 'granted' | 'denied' = 'granted'
let mockPinConsumido: string | undefined

jest.mock('@/middlewares/checkPermission.middleware', () => ({
  checkPermission: jest.fn(() => (req: Request, res: Response, next: NextFunction) => {
    if (mockPermissionResult === 'denied') return res.status(403).json({ error: 'Forbidden', overridable: true })
    if (mockPinConsumido) (req as any).authContext.overrideAuthorizedBy = mockPinConsumido
    return next()
  }),
}))
jest.mock('@/middlewares/permissionFlag.middleware', () => ({ tienePermisoEnVenue: jest.fn() }))
jest.mock('@/services/mobile/permission-override.mobile.service', () => ({
  ...jest.requireActual('@/services/mobile/permission-override.mobile.service'),
  gerenteDelPinPuede: jest.fn(),
}))
jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: { discount: { findFirst: jest.fn() }, order: { findUnique: jest.fn() }, product: { findMany: jest.fn() } },
}))

const findDiscount = prisma.discount.findFirst as jest.Mock
const findOrder = prisma.order.findUnique as jest.Mock
const findProducts = prisma.product.findMany as jest.Mock
const permisoPropio = tienePermisoEnVenue as jest.Mock

function request(body: Record<string, unknown>, params: Record<string, string> = {}): Request {
  return { params: { venueId: 'venue-1', ...params }, authContext: { userId: 'cajera-1' }, body } as unknown as Request
}

async function run(req: Request) {
  const res: any = { statusCode: null }
  res.status = jest.fn((code: number) => {
    res.statusCode = code
    return res
  })
  res.json = jest.fn(() => res)
  const next = jest.fn()
  await checkAprobacionDelDescuento(req, res, next)
  return { res, next }
}

beforeEach(() => {
  jest.clearAllMocks()
  mockPermissionResult = 'granted'
  mockPinConsumido = undefined
  findDiscount.mockResolvedValue(null)
  findOrder.mockResolvedValue(null)
  permisoPropio.mockResolvedValue(false)
  findProducts.mockResolvedValue([{ id: 'p1', price: 100 }])
})

describe('D4: % o fijo con «Requiere aprobación» pide tpv-orders:discount', () => {
  it('Mesas (discountId) que pide aprobación: pide el permiso y acredita el request', async () => {
    findDiscount.mockResolvedValue({ id: 'disc-gerente' })
    const req = request({ discountId: 'disc-gerente' })
    const { next } = await run(req)
    expect(findDiscount).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          venueId: 'venue-1',
          requiresApproval: true,
          type: { not: 'COMP' },
          OR: [{ id: { in: ['disc-gerente'] } }],
        }),
      }),
    )
    expect(checkPermission).toHaveBeenCalledWith('tpv-orders:discount')
    expect(next).toHaveBeenCalledWith()
    expect(aprobacionDelDescuento(req)).toEqual({})
  })

  it('el PIN que consumió ESTE check queda como aprobador', async () => {
    findDiscount.mockResolvedValue({ id: 'disc-gerente' })
    mockPinConsumido = 'sv-gerente'
    const req = request({ discountId: 'disc-gerente' })
    await run(req)
    expect(aprobacionDelDescuento(req)).toEqual({ porPin: 'sv-gerente' })
  })

  it('un PIN previo de otro permiso no se registra como aprobador', async () => {
    findDiscount.mockResolvedValue({ id: 'disc-gerente' })
    const req = request({ discountId: 'disc-gerente' })
    ;(req as any).authContext.overrideAuthorizedBy = 'sv-gerente-de-cortesias'
    await run(req)
    expect(aprobacionDelDescuento(req)).toEqual({})
  })

  it('Codex r2 #3: el MISMO gerente que ya autorizó otra cosa del request (cortesía) también queda como aprobador', async () => {
    findDiscount.mockResolvedValue({ id: 'disc-gerente' })
    mockPinConsumido = 'sv-gerente'
    const req = request({ discountId: 'disc-gerente' })
    ;(req as any).authContext.overrideAuthorizedBy = 'sv-gerente'
    await run(req)
    expect(aprobacionDelDescuento(req)).toEqual({ porPin: 'sv-gerente' })
  })

  it('sin PIN propio, el autorizador de antes se conserva para quien lo lea después', async () => {
    findDiscount.mockResolvedValue({ id: 'disc-gerente' })
    const req = request({ discountId: 'disc-gerente' })
    ;(req as any).authContext.overrideAuthorizedBy = 'sv-gerente-de-cortesias'
    await run(req)
    expect((req as any).authContext.overrideAuthorizedBy).toBe('sv-gerente-de-cortesias')
  })

  it('sin el permiso: 403 de checkPermission, no sigue ni acredita', async () => {
    findDiscount.mockResolvedValue({ id: 'disc-gerente' })
    mockPermissionResult = 'denied'
    const req = request({ discountId: 'disc-gerente' })
    const { res, next } = await run(req)
    expect(res.statusCode).toBe(403)
    expect(next).not.toHaveBeenCalled()
    expect(aprobacionDelDescuento(req)).toBeUndefined()
  })

  it('venta de Mostrador: mira el de cuenta, los de renglón y el cupón en línea en UNA consulta', async () => {
    findDiscount.mockResolvedValue({ id: 'disc-gerente' })
    const req = request({
      orderDiscountId: 'disc-cuenta',
      couponCode: ' gerente10 ',
      items: [
        { productId: 'p1', discountId: 'disc-renglon' },
        { productId: 'p2', discountId: 'disc-cuenta' },
      ],
    })
    await run(req)
    expect(findDiscount).toHaveBeenCalledTimes(1)
    expect(findDiscount.mock.calls[0][0].where.OR).toEqual([
      { id: { in: ['disc-cuenta', 'disc-renglon'] } },
      { couponCodes: { some: { code: 'GERENTE10' } } },
    ])
    expect(checkPermission).toHaveBeenCalledWith('tpv-orders:discount')
  })

  it('en una venta de la cola el cupón se ignora (como el servicio): sólo los ids', async () => {
    const req = request({ isOfflineReplay: true, couponCode: 'GERENTE10', items: [{ productId: 'p1', discountId: 'disc-renglon' }] })
    await run(req)
    expect(findDiscount.mock.calls[0][0].where.OR).toEqual([{ id: { in: ['disc-renglon'] } }])
  })

  it('la venta ya existe con esa llave (reintento tras respuesta perdida): no pide nada, el servicio devuelve la que ya está', async () => {
    findDiscount.mockResolvedValue({ id: 'disc-gerente' })
    findOrder.mockResolvedValue({ id: 'order-1' })
    mockPermissionResult = 'denied'
    const req = request({ externalId: ' venta-1 ', isOfflineReplay: true, items: [{ productId: 'p1', discountId: 'disc-gerente' }] })
    const { next } = await run(req)
    expect(findOrder).toHaveBeenCalledWith({
      where: { venueId_externalId: { venueId: 'venue-1', externalId: 'venta-1' } },
      select: { id: true },
    })
    expect(checkPermission).not.toHaveBeenCalled()
    expect(next).toHaveBeenCalledWith()
    expect(aprobacionDelDescuento(req)).toBeUndefined()
  })

  it('la base falla: error (500), nunca 403 ni «tiene permiso»', async () => {
    findDiscount.mockRejectedValue(new Error('P1001'))
    const req = request({ discountId: 'disc-gerente' })
    const { res, next } = await run(req)
    expect(next).toHaveBeenCalledWith(expect.any(Error))
    expect(res.statusCode).toBeNull()
    expect(checkPermission).not.toHaveBeenCalled()
  })

  // Regresión: lo que no pide aprobación sigue exactamente igual.
  it('un % sin «Requiere aprobación» (o una COMP): no pide nada ni acredita', async () => {
    const req = request({ discountId: 'disc-10' })
    const { next } = await run(req)
    expect(checkPermission).not.toHaveBeenCalled()
    expect(next).toHaveBeenCalledWith()
    expect(aprobacionDelDescuento(req)).toBeUndefined()
  })

  it('una venta sin descuentos de catálogo ni cupón no consulta la base', async () => {
    const { next } = await run(request({ items: [{ productId: 'p1' }], discount: 500 }))
    expect(findDiscount).not.toHaveBeenCalled()
    expect(next).toHaveBeenCalledWith()
  })

  it('la acreditación es del request, la sesión y el negocio: otra sesión no la hereda', async () => {
    findDiscount.mockResolvedValue({ id: 'disc-gerente' })
    const req = request({ discountId: 'disc-gerente' })
    await run(req)
    ;(req as any).authContext.userId = 'otra-sesion'
    expect(aprobacionDelDescuento(req)).toBeUndefined()
  })

  // D4 r5 (Codex, apps viejas antes de publicar): la venta de la cola YA se cobró. Rechazarla dejaba el efectivo sin venta.
  describe('venta de la cola (isOfflineReplay): nunca se rechaza por esto (como el cupón, D5)', () => {
    const deLaCola = () => request({ isOfflineReplay: true, items: [{ productId: 'p1', discountId: 'disc-gerente' }] })

    it('sin el permiso: no pide nada, no contesta 403 ni acredita (el servicio la registra sin aprobador)', async () => {
      findDiscount.mockResolvedValue({ id: 'disc-gerente' })
      mockPermissionResult = 'denied'
      const req = deLaCola()
      const { res, next } = await run(req)
      expect(checkPermission).not.toHaveBeenCalled()
      expect(res.status).not.toHaveBeenCalled()
      expect(next).toHaveBeenCalledWith()
      expect(aprobacionDelDescuento(req)).toBeUndefined()
    })

    it('con el permiso propio de la sesión: queda aprobada sin PIN', async () => {
      findDiscount.mockResolvedValue({ id: 'disc-gerente' })
      permisoPropio.mockResolvedValue(true)
      const req = deLaCola()
      const { next } = await run(req)
      expect(permisoPropio).toHaveBeenCalledWith(req, 'tpv-orders:discount')
      expect(checkPermission).not.toHaveBeenCalled()
      expect(next).toHaveBeenCalledWith()
      expect(aprobacionDelDescuento(req)).toEqual({})
    })

    it('regresión: en Mesas (`:orderId`, sin dinero cobrado) `isOfflineReplay` no cambia nada: sigue el 403 con PIN', async () => {
      findDiscount.mockResolvedValue({ id: 'disc-gerente' })
      mockPermissionResult = 'denied'
      const { res, next } = await run(request({ isOfflineReplay: true, discountId: 'disc-gerente' }, { orderId: 'order-1' }))
      expect(res.statusCode).toBe(403)
      expect(next).not.toHaveBeenCalled()
      expect(permisoPropio).not.toHaveBeenCalled()
    })
  })
})

// Encargo 1afe04 (founder «A», 15-nov): el «Ajuste de precio» (`items[].adjustedUnitPrice`, D12) pide lo mismo que un descuento con
// aprobación. Bajar un precio a mano ya no lo hace cualquiera con el POS.
describe('Ajuste de precio pide tpv-orders:discount', () => {
  const conAjuste = (extra: Record<string, unknown> = {}) =>
    request({ items: [{ productId: 'p1', quantity: 1, adjustedUnitPrice: 8000 }], ...extra })

  it('un renglón con ajuste que baja el precio: pide el permiso SIN consultar descuentos y acredita el request', async () => {
    const req = conAjuste()
    const { next } = await run(req)
    expect(findProducts).toHaveBeenCalledWith(expect.objectContaining({ where: { venueId: 'venue-1', id: { in: ['p1'] } }, take: 1 }))
    expect(findDiscount).not.toHaveBeenCalled()
    expect(checkPermission).toHaveBeenCalledWith('tpv-orders:discount')
    expect(next).toHaveBeenCalledWith()
    expect(aprobacionDelDescuento(req)).toEqual({})
  })

  it('con el PIN del encargado: queda como aprobador', async () => {
    mockPinConsumido = 'sv-encargado'
    const req = conAjuste()
    await run(req)
    expect(aprobacionDelDescuento(req)).toEqual({ porPin: 'sv-encargado' })
  })

  it('sin el permiso: 403 overridable, no sigue', async () => {
    mockPermissionResult = 'denied'
    const req = conAjuste()
    const { res, next } = await run(req)
    expect(res.statusCode).toBe(403)
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ overridable: true }))
    expect(next).not.toHaveBeenCalled()
  })

  it('el ajuste de un renglón de cortesía no cuenta (el servicio lo ignora): no pide nada', async () => {
    const req = request({ items: [{ productId: 'p1', isCortesia: true, cortesiaReason: 'x', adjustedUnitPrice: 8000 }] })
    const { next } = await run(req)
    expect(checkPermission).not.toHaveBeenCalled()
    expect(next).toHaveBeenCalledWith()
  })

  it.each([[0], [-5], [null], ['8000'], [Number.NaN]])('un ajuste inválido (%p) no cuenta: no pide nada', async valor => {
    const { next } = await run(request({ items: [{ productId: 'p1', adjustedUnitPrice: valor }] }))
    expect(checkPermission).not.toHaveBeenCalled()
    expect(next).toHaveBeenCalledWith()
  })

  it('la venta ya existe con esa llave: no pide nada', async () => {
    findOrder.mockResolvedValue({ id: 'order-1' })
    mockPermissionResult = 'denied'
    const { next } = await run(conAjuste({ externalId: 'venta-1' }))
    expect(checkPermission).not.toHaveBeenCalled()
    expect(next).toHaveBeenCalledWith()
  })

  it('venta de la cola sin el permiso: entra (no 403), sin acreditar', async () => {
    mockPermissionResult = 'denied'
    const req = conAjuste({ isOfflineReplay: true })
    const { res, next } = await run(req)
    expect(res.status).not.toHaveBeenCalled()
    expect(next).toHaveBeenCalledWith()
    expect(aprobacionDelDescuento(req)).toBeUndefined()
  })

  it('venta de la cola con el permiso propio: queda aprobada', async () => {
    permisoPropio.mockResolvedValue(true)
    const req = conAjuste({ isOfflineReplay: true })
    await run(req)
    expect(aprobacionDelDescuento(req)).toEqual({})
  })

  it('Codex r1 #4: un ajuste que NO baja el precio de catálogo (el producto ya bajó) no pide nada: el servicio lo ignora', async () => {
    findProducts.mockResolvedValue([{ id: 'p1', price: 75 }])
    const { next } = await run(conAjuste())
    expect(checkPermission).not.toHaveBeenCalled()
    expect(next).toHaveBeenCalledWith()
  })

  it('un ajuste igual al precio no pide nada', async () => {
    const { next } = await run(request({ items: [{ productId: 'p1', quantity: 1, adjustedUnitPrice: 10000 }] }))
    expect(checkPermission).not.toHaveBeenCalled()
    expect(next).toHaveBeenCalledWith()
  })

  it('un producto que no aparece cuenta como «lo baja» (nunca de menos)', async () => {
    findProducts.mockResolvedValue([])
    await run(conAjuste())
    expect(checkPermission).toHaveBeenCalledWith('tpv-orders:discount')
  })

  it('un ajuste que no baja junto a un descuento que pide aprobación: decide el descuento', async () => {
    findProducts.mockResolvedValue([{ id: 'p1', price: 50 }])
    findDiscount.mockResolvedValue({ id: 'disc-gerente' })
    await run(request({ items: [{ productId: 'p1', quantity: 1, adjustedUnitPrice: 8000, discountId: 'disc-gerente' }] }))
    expect(checkPermission).toHaveBeenCalledWith('tpv-orders:discount')
  })
})

describe('el descuento del cliente que ahora pide aprobación (encargo 1afe04, Codex r2 #1)', () => {
  it('su discountId entra en la misma consulta: si pide aprobación, pide tpv-orders:discount', async () => {
    findDiscount.mockResolvedValue({ id: 'disc-cliente' })
    await run(
      request({ discount: 1000, descuentoDelCliente: { discountId: 'disc-cliente', montoCents: 1000 }, items: [{ productId: 'p1' }] }),
    )
    expect(findDiscount.mock.calls[0][0].where.OR).toEqual([{ id: { in: ['disc-cliente'] } }])
    expect(checkPermission).toHaveBeenCalledWith('tpv-orders:discount')
  })

  it('regresión: el del cliente sin aprobación no pide nada', async () => {
    const { next } = await run(request({ discount: 1000, descuentoDelCliente: { discountId: 'disc-cliente', montoCents: 1000 } }))
    expect(checkPermission).not.toHaveBeenCalled()
    expect(next).toHaveBeenCalledWith()
  })
})

describe('apps viejas en Mesas (Codex un-pin r1 #3): el PIN que ya pagó «Editar órdenes» en esta petición', () => {
  // MESERO sin «Editar órdenes» ni «Aprobar descuentos» toca un descuento con «Requiere aprobación»: la app vieja pide UN PIN (el de
  // orders:update) y reintenta UNA vez. Si ese gerente también puede aprobar, su PIN cubre la aprobación.
  const enMesasConPinPrevio = () => {
    const req = request({ discountId: 'disc-gerente' }, { orderId: 'o-1' })
    ;(req as any).authContext.overrideAuthorizedBy = 'sv-gerente'
    recordarPinDeEditarOrden(req, {} as Response, jest.fn())
    return req
  }

  it('si ESE gerente tiene tpv-orders:discount: pasa sin otro PIN y queda como aprobador', async () => {
    findDiscount.mockResolvedValue({ id: 'disc-gerente' })
    mockPermissionResult = 'denied'
    ;(gerenteDelPinPuede as jest.Mock).mockResolvedValue(true)
    const req = enMesasConPinPrevio()
    const { res, next } = await run(req)
    expect(gerenteDelPinPuede).toHaveBeenCalledWith('venue-1', 'sv-gerente', 'tpv-orders:discount')
    expect(res.status).not.toHaveBeenCalled()
    expect(next).toHaveBeenCalledWith()
    expect(aprobacionDelDescuento(req)).toEqual({ porPin: 'sv-gerente' })
  })

  it('si ese gerente no puede aprobar: 403 como siempre', async () => {
    findDiscount.mockResolvedValue({ id: 'disc-gerente' })
    mockPermissionResult = 'denied'
    ;(gerenteDelPinPuede as jest.Mock).mockResolvedValue(false)
    const { res, next } = await run(enMesasConPinPrevio())
    expect(res.status).toHaveBeenCalledWith(403)
    expect(next).not.toHaveBeenCalled()
  })
})
