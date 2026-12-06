/**
 * hz:a3cf9914:D19 · DINERO: en «Cobrar» de ANDROID/WINDOWS el descuento de cuenta del catálogo viaja como importe libre (`discount`)
 * con la etiqueta `descuentoDeCatalogoId`, y el SERVIDOR nunca miraba su «Compra mínima» (sólo el camino `orderDiscountId` de la TPV,
 * por `calculateDiscountPesos`). Ahora, en línea, la venta que no llega al mínimo se rechaza ANTES de escribir nada, con la misma base
 * que la TPV y Mesas (D16): lo que queda de los productos tras sus rebajas de renglón y cortesías (con combos, la base con promociones).
 * Lo que reproduce la cola sin red ya se cobró frente al cliente: no se rechaza, como el tope de usos.
 * Rumbo A' (founder, 6-dic): la app nueva decide en su carrito y lo avisa en el cuerpo (`compraMinimaRevisada: true`); sin esa marca
 * (apps viejas, iOS, la TPV, cualquier otra) el SERVIDOR frena como en la v2. Ya no hay corte por versión.
 */
jest.mock('@/services/venueSalesGuard', () => ({ __esModule: true, assertVenueSalesEnabled: jest.fn() }))
jest.mock('@/communication/sockets', () => ({ __esModule: true, default: { getBroadcastingService: jest.fn(() => null) } }))

import { Decimal } from '@prisma/client/runtime/library'
import type { Request } from 'express'
import { autoridadDeLaVenta, leerVentaDeMostrador } from '@/controllers/mobile/order.mobile.controller'
import { createOrderWithItems } from '@/services/mobile/order.mobile.service'
import * as promotionService from '@/services/promotions/promotion.service'
import { prismaMock } from '../../../__helpers__/setup'

const ETIQUETA = 'desc-min-500'

const catalogo = (extra: Record<string, unknown> = {}) => ({
  id: ETIQUETA,
  venueId: 'venue-1',
  name: '10 % arriba de $500',
  type: 'PERCENTAGE',
  value: new Decimal(10),
  scope: 'ORDER',
  active: true,
  requiresApproval: false,
  maxDiscountAmount: null,
  minPurchaseAmount: new Decimal(500),
  ...extra,
})

const orden = (total: number) => ({
  id: 'order-1',
  orderNumber: 'ORD-1',
  status: 'CONFIRMED',
  paymentStatus: 'PENDING',
  subtotal: new Decimal(total),
  discountAmount: new Decimal(0),
  taxAmount: new Decimal(0),
  total: new Decimal(total),
  createdAt: new Date('2026-12-06T10:00:00.000Z'),
  items: [],
})

/** Una venta de «Cobrar»: importe libre en centavos y, si se pide, un renglón de cortesía de $40. */
const venta = (pesos: number, descuentoCents: number, extra: Record<string, unknown> = {}) =>
  ({
    staffId: 'staff-1',
    performedBy: 'staff-1',
    items: [{ name: 'Otro importe', quantity: 1, unitPrice: pesos * 100 }],
    discount: descuentoCents,
    descuentoDeCatalogoId: ETIQUETA,
    // D6 B v2: quien cobra tiene «Aplicar descuentos» (lo pone la SESIÓN); aquí sólo se prueba el mínimo.
    descuentoConPermisoPropio: true,
    ...extra,
  }) as any

const conCortesiaDe40 = (pesos: number, descuentoCents: number) =>
  venta(pesos, descuentoCents, {
    canCompItems: true,
    items: [
      { name: 'Otro importe', quantity: 1, unitPrice: pesos * 100 },
      { name: 'Galleta', quantity: 1, unitPrice: 4000, isCortesia: true, cortesiaReason: 'Cliente frecuente' },
    ],
  })

const NO_LLEGA = { statusCode: 400, code: 'DESCUENTO_COMPRA_MINIMA' }

beforeEach(() => {
  jest.clearAllMocks()
  prismaMock.$transaction.mockImplementation(async (callback: any) => callback(prismaMock))
  prismaMock.$queryRaw.mockResolvedValue([])
  prismaMock.venue.findUnique.mockResolvedValue({ id: 'venue-1', name: 'Tienda', salesEnabled: true } as any)
  prismaMock.staff.findUnique.mockResolvedValue({ id: 'staff-1', venueId: 'venue-1' } as any)
  prismaMock.staffVenue.findFirst.mockResolvedValue({ id: 'sv-1', staffId: 'staff-1', venueId: 'venue-1', active: true } as any)
  prismaMock.product.findMany.mockResolvedValue([])
  prismaMock.modifier.findMany.mockResolvedValue([])
  prismaMock.order.create.mockResolvedValue(orden(0) as any)
  prismaMock.order.update.mockResolvedValue(orden(0) as any)
  prismaMock.discount.findFirst.mockResolvedValue(catalogo() as any)
})

afterEach(() => jest.restoreAllMocks())

describe('D19 · en línea, la etiqueta del catálogo respeta su compra mínima', () => {
  it('🔴 $200 con «10 % arriba de $500»: se rechaza antes de crear la venta y dice en cuánto va', async () => {
    await expect(createOrderWithItems('venue-1', venta(200, 2000))).rejects.toMatchObject({
      ...NO_LLEGA,
      message: 'El descuento "10 % arriba de $500" requiere una compra mínima de $500.00; la venta va en $200.00',
    })
    expect(prismaMock.order.create).not.toHaveBeenCalled()
  })

  it('🔴 la base es lo que queda tras las cortesías: subtotal de $520 con una cortesía de $40 va en $480 y no llega', async () => {
    await expect(createOrderWithItems('venue-1', conCortesiaDe40(480, 4800))).rejects.toMatchObject({
      ...NO_LLEGA,
      message:
        'El descuento "10 % arriba de $500" requiere una compra mínima de $500.00; con los descuentos ya puestos, la venta va en $480.00',
    })
    expect(prismaMock.order.create).not.toHaveBeenCalled()
  })

  it('justo en el mínimo ($500) se crea con su rebaja', async () => {
    await createOrderWithItems('venue-1', venta(500, 5000))
    expect(prismaMock.order.create).toHaveBeenCalledTimes(1)
  })

  it('un fijo o una cortesía de la cuenta también respetan el mínimo', async () => {
    prismaMock.discount.findFirst.mockResolvedValue(catalogo({ type: 'FIXED_AMOUNT', value: new Decimal(50) }) as any)
    await expect(createOrderWithItems('venue-1', venta(200, 5000))).rejects.toMatchObject(NO_LLEGA)
    prismaMock.discount.findFirst.mockResolvedValue(catalogo({ type: 'COMP', value: new Decimal(100) }) as any)
    await expect(createOrderWithItems('venue-1', venta(200, 20000, { canCompItems: true }))).rejects.toMatchObject(NO_LLEGA)
  })

  it('🔴 con combos la base es la de las promociones: un combo de $400 no llega; uno de $600 sí', async () => {
    const combo = (pesos: number) =>
      ({
        staffId: 'staff-1',
        performedBy: 'staff-1',
        items: [{ promotionRef: { promotionId: 'promo-1', promotionInstanceId: 'uuid-1', selections: [] } }],
        discount: pesos * 10,
        descuentoDeCatalogoId: ETIQUETA,
        descuentoConPermisoPropio: true,
      }) as any
    jest.spyOn(promotionService, 'applyPromotionToOrder').mockResolvedValue({ orderPromotionId: 'op-1', netCents: 40000, created: true })
    prismaMock.order.findFirst.mockResolvedValue({
      subtotal: new Decimal(400),
      serviceChargeAmount: new Decimal(0),
      paidAmount: new Decimal(0),
    })
    await expect(createOrderWithItems('venue-1', combo(400))).rejects.toMatchObject({
      ...NO_LLEGA,
      message: 'El descuento "10 % arriba de $500" requiere una compra mínima de $500.00; la venta va en $400.00',
    })

    prismaMock.order.findFirst.mockResolvedValue({
      subtotal: new Decimal(600),
      serviceChargeAmount: new Decimal(0),
      paidAmount: new Decimal(0),
    })
    await createOrderWithItems('venue-1', combo(600))
    expect(prismaMock.order.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ discountAmount: new Decimal(60), total: new Decimal(540) }) }),
    )
  })

  it('🔴 Codex r1 #2: con combos se toleran 11 centavos (la caja reparte el combo en piezas redondeadas); 20 ya no', async () => {
    const combo = {
      staffId: 'staff-1',
      performedBy: 'staff-1',
      items: [{ promotionRef: { promotionId: 'promo-1', promotionInstanceId: 'uuid-1', selections: [] } }],
      discount: 5000,
      descuentoDeCatalogoId: ETIQUETA,
      descuentoConPermisoPropio: true,
    } as any
    jest.spyOn(promotionService, 'applyPromotionToOrder').mockResolvedValue({ orderPromotionId: 'op-1', netCents: 49989, created: true })
    prismaMock.order.findFirst.mockResolvedValue({
      subtotal: new Decimal('499.89'),
      serviceChargeAmount: new Decimal(0),
      paidAmount: new Decimal(0),
    })
    await createOrderWithItems('venue-1', combo)
    expect(prismaMock.order.update).toHaveBeenCalled()

    prismaMock.order.findFirst.mockResolvedValue({
      subtotal: new Decimal('499.80'),
      serviceChargeAmount: new Decimal(0),
      paidAmount: new Decimal(0),
    })
    await expect(createOrderWithItems('venue-1', combo)).rejects.toMatchObject({
      ...NO_LLEGA,
      message: 'El descuento "10 % arriba de $500" requiere una compra mínima de $500.00; la venta va en $499.80',
    })
  })

  it('🔴 Codex r1 #3: si el dueño bajó el precio y por eso no llega, va el 409 de precio cambiado con los precios nuevos', async () => {
    prismaMock.product.findMany.mockResolvedValue([
      { id: 'prod-1', name: 'Bolsa', price: new Decimal('499.99'), sku: 'B-1', categoryId: 'cat-1', category: { name: 'Bolsas' } },
    ] as any)
    const catalogAt = new Date(Date.now() - 3_600_000).toISOString()
    const conPrecioViejo = venta(0, 5000, {
      items: [{ productId: 'prod-1', quantity: 1, externalId: 'e1', displayedUnitPrice: 50000, catalogAt }],
    })
    await expect(createOrderWithItems('venue-1', conPrecioViejo)).rejects.toMatchObject({
      statusCode: 409,
      code: 'ORDER_PRICE_CHANGED',
      details: { priceChanges: [expect.objectContaining({ productId: 'prod-1', displayedUnitPriceCents: 50000, unitPriceCents: 49999 })] },
    })
    expect(prismaMock.order.create).not.toHaveBeenCalled()
  })
})

describe("D19 · rumbo A': la app nueva avisa en el cuerpo que su carrito ya revisó el mínimo", () => {
  const comboDe = (pesos: number, extra: Record<string, unknown> = {}) =>
    ({
      staffId: 'staff-1',
      performedBy: 'staff-1',
      items: [{ promotionRef: { promotionId: 'promo-1', promotionInstanceId: 'uuid-1', selections: [] } }],
      discount: pesos * 10,
      descuentoDeCatalogoId: ETIQUETA,
      descuentoConPermisoPropio: true,
      ...extra,
    }) as any

  // marca sí/no × bajo/justo/sobre, en línea.
  it.each([
    ['bajo ($200)', 200],
    ['justo ($500)', 500],
    ['sobre ($800)', 800],
  ])('🔴 con la marca, %s se crea con lo que vio la CAJERA: no hay segunda autoridad', async (_caso, pesos) => {
    await createOrderWithItems('venue-1', venta(pesos, pesos * 10, { compraMinimaRevisada: true }))
    expect(prismaMock.order.create).toHaveBeenCalledTimes(1)
  })

  it('🔴 sin la marca (app vieja, iOS, la TPV o cualquiera que no la mande), bajo el mínimo se frena como en la v2', async () => {
    await expect(createOrderWithItems('venue-1', venta(200, 2000))).rejects.toMatchObject(NO_LLEGA)
    await expect(createOrderWithItems('venue-1', venta(200, 2000, { compraMinimaRevisada: false }))).rejects.toMatchObject(NO_LLEGA)
    expect(prismaMock.order.create).not.toHaveBeenCalled()
  })

  it.each([
    ['justo ($500)', 500],
    ['sobre ($800)', 800],
  ])('regresión: sin la marca, %s se crea con su rebaja', async (_caso, pesos) => {
    await createOrderWithItems('venue-1', venta(pesos, pesos * 10))
    expect(prismaMock.order.create).toHaveBeenCalledTimes(1)
  })

  it('🔴 con la marca, tampoco con combos ni con un precio que el dueño bajó (Codex r2 #3 y #4)', async () => {
    jest.spyOn(promotionService, 'applyPromotionToOrder').mockResolvedValue({ orderPromotionId: 'op-1', netCents: 48000, created: true })
    prismaMock.order.findFirst.mockResolvedValue({
      subtotal: new Decimal(480),
      serviceChargeAmount: new Decimal(0),
      paidAmount: new Decimal(0),
    })
    await createOrderWithItems('venue-1', comboDe(500, { compraMinimaRevisada: true }))
    expect(prismaMock.order.update).toHaveBeenCalled()
  })

  it('regresión: sin la marca, el combo que no llega se sigue frenando', async () => {
    jest.spyOn(promotionService, 'applyPromotionToOrder').mockResolvedValue({ orderPromotionId: 'op-1', netCents: 40000, created: true })
    prismaMock.order.findFirst.mockResolvedValue({
      subtotal: new Decimal(400),
      serviceChargeAmount: new Decimal(0),
      paidAmount: new Decimal(0),
    })
    await expect(createOrderWithItems('venue-1', comboDe(400))).rejects.toMatchObject(NO_LLEGA)
  })

  it.each([
    ['con la marca', { compraMinimaRevisada: true }],
    ['sin la marca', {}],
  ])('🔴 la cola sin red, %s, nunca se rechaza de forma nueva: ya se cobró', async (_caso, marca) => {
    await createOrderWithItems('venue-1', venta(200, 2000, { ...marca, isOfflineReplay: true, createdAtLocal: Date.now() }))
    expect(prismaMock.order.create).toHaveBeenCalledTimes(1)
  })

  it('🔴 la marca se lee del cuerpo, sólo el `true` literal, en POST /orders y en «Pagar con saldo» (pay-new-order)', () => {
    const cuerpo = (extra: Record<string, unknown>) => ({
      items: [{ name: 'Otro importe', quantity: 1, unitPrice: 20000 }],
      staffId: 'staff-1',
      discount: 2000,
      descuentoDeCatalogoId: ETIQUETA,
      ...extra,
    })
    const leer = (extra: Record<string, unknown>, conPropinaDeOrden = true) => {
      const r = leerVentaDeMostrador(cuerpo(extra), { conPropinaDeOrden, venueId: 'venue-1', usuario: 'staff-1' })
      if ('error' in r) throw new Error(r.error)
      return r.input.compraMinimaRevisada
    }
    expect(leer({ compraMinimaRevisada: true })).toBe(true)
    expect(leer({ compraMinimaRevisada: true }, false)).toBe(true)
    expect(leer({})).toBe(false)
    expect(leer({ compraMinimaRevisada: 'true' })).toBe(false)
    expect(leer({ compraMinimaRevisada: 1 })).toBe(false)
  })

  it('🔴 ya no hay corte por versión: las cabeceras de la sesión no deciden nada', async () => {
    const req = (headers: Record<string, string>) =>
      ({ params: { venueId: 'venue-1' }, authContext: { userId: 'staff-1' }, body: {}, headers }) as unknown as Request
    const nueva = await autoridadDeLaVenta(req({ 'x-device-platform': 'ANDROID', 'x-app-version-code': '999' }), venta(200, 2000))
    expect(nueva).not.toHaveProperty('compraMinimaRevisada')
    expect(nueva).not.toHaveProperty('cajaConCompraMinima')
  })
})

describe('D19 · lo que no cambia', () => {
  it('regresión: sin mínimo, o con mínimo $0, se crea como siempre', async () => {
    prismaMock.discount.findFirst.mockResolvedValue(catalogo({ minPurchaseAmount: null }) as any)
    await createOrderWithItems('venue-1', venta(200, 2000))
    prismaMock.discount.findFirst.mockResolvedValue(catalogo({ minPurchaseAmount: new Decimal(0) }) as any)
    await createOrderWithItems('venue-1', venta(200, 2000))
    expect(prismaMock.order.create).toHaveBeenCalledTimes(2)
  })

  it('regresión: un importe libre sin etiqueta (descuento manual) no tiene mínimo', async () => {
    await createOrderWithItems('venue-1', venta(200, 2000, { descuentoDeCatalogoId: undefined }))
    expect(prismaMock.order.create).toHaveBeenCalledTimes(1)
  })

  it('regresión: con `orderDiscountId` (la TPV) manda el mínimo de siempre, con su mensaje de siempre', async () => {
    await expect(
      createOrderWithItems('venue-1', venta(200, 0, { descuentoDeCatalogoId: undefined, orderDiscountId: ETIQUETA })),
    ).rejects.toThrow(/minimum purchase amount/)
  })
})
