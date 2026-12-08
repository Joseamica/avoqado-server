/**
 * Venta rápida (carrito → cobrar) con promociones — camino ONLINE.
 *
 * El cliente que pidió las promociones hace autoservicio, o sea venta rápida:
 * la orden se crea por HTTP con `createOrderWithItems`, no por el reducer
 * offline. Sin esto, tocar un combo en el carrito y cobrar lo cobraba a precio
 * de lista (la línea caía como "Otro importe" de $0 y el combo salía gratis).
 *
 * El contrato de `promotionRef` es IDÉNTICO al del reducer (applyAddItems en
 * sync.mobile.service.ts): el cliente manda QUÉ promoción y QUÉ eligió la
 * persona — NUNCA precios. Toda la aritmética la hace el server.
 */

// El guard de ventas por sucursal (venueSalesGuard) NO es el objeto de esta suite:
// se prueba en tests/unit/services/venueSalesGuard.test.ts.
jest.mock('@/services/venueSalesGuard', () => ({
  __esModule: true,
  assertVenueSalesEnabled: jest.fn(),
}))

import { Decimal } from '@prisma/client/runtime/library'
import { createOrderWithItems } from '@/services/mobile/order.mobile.service'
import * as promotionService from '@/services/promotions/promotion.service'
import { prismaMock } from '../../../__helpers__/setup'

jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: {
    getBroadcastingService: jest.fn(() => null),
  },
}))

/** Fila de Order tal como la devuelve Prisma con `createdOrderInclude`. */
function orderRow(items: any[], total: number) {
  return {
    id: 'order-1',
    orderNumber: 'ORD-1',
    status: 'CONFIRMED',
    paymentStatus: 'PENDING',
    subtotal: new Decimal(total),
    discountAmount: new Decimal(0),
    taxAmount: new Decimal(0),
    total: new Decimal(total),
    createdAt: new Date('2026-08-15T10:00:00.000Z'),
    items,
  }
}

const lineaProducto = {
  id: 'oi-1',
  productId: 'p1',
  productName: 'Hamburguesa',
  quantity: 1,
  unitPrice: new Decimal(100),
  total: new Decimal(100),
  discountAmount: new Decimal(0),
  appliedDiscountId: null,
  product: { id: 'p1', name: 'Hamburguesa', price: new Decimal(100) },
  modifiers: [],
}

// Lo que el motor de promociones deja en la orden: sus propias líneas, ya con
// el precio del combo repartido al centavo.
const lineaDeCombo = {
  id: 'oi-promo-1',
  productId: 'p9',
  productName: 'Refresco',
  quantity: 1,
  unitPrice: new Decimal(65),
  total: new Decimal(65),
  discountAmount: new Decimal(0),
  appliedDiscountId: null,
  product: { id: 'p9', name: 'Refresco', price: new Decimal(80) },
  modifiers: [],
}

describe('createOrderWithItems — líneas de promoción', () => {
  let apply: jest.SpyInstance

  beforeEach(() => {
    jest.clearAllMocks()
    prismaMock.$transaction.mockImplementation(async (callback: any) => callback(prismaMock))
    prismaMock.staff.findUnique.mockResolvedValue({ id: 'staff-1', venueId: 'venue-1' })
    prismaMock.staffVenue.findFirst.mockResolvedValue({ id: 'sv-1', staffId: 'staff-1', venueId: 'venue-1', active: true })
    prismaMock.product.findMany.mockResolvedValue([
      { id: 'p1', name: 'Hamburguesa', price: new Decimal(100), sku: 'BURG-1', category: { name: 'Comida' } },
    ])
    prismaMock.modifier.findMany.mockResolvedValue([])
    prismaMock.order.create.mockResolvedValue(orderRow([lineaProducto], 100))
    // Lo que `recalculateOrderTotals` deja en la DB tras aplicar la promoción:
    // el subtotal SÍ crece con las líneas del combo, pero `total` y
    // `discountAmount` quedan pisados SIN la propina ni el descuento de orden.
    // Este endpoint relee sólo lo que sigue siendo autoridad del motor.
    prismaMock.order.findFirst.mockResolvedValue({
      subtotal: new Decimal(165),
      serviceChargeAmount: new Decimal(0),
      paidAmount: new Decimal(0),
    })
    // La reafirmación de los términos propios del endpoint devuelve la orden final.
    prismaMock.order.update.mockResolvedValue(orderRow([lineaProducto, lineaDeCombo], 165))

    apply = jest.spyOn(promotionService, 'applyPromotionToOrder').mockResolvedValue({
      orderPromotionId: 'op-1',
      netCents: 6500,
      created: true,
    })
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  it('delega la promoción en applyPromotionToOrder y NO la da de alta como línea normal', async () => {
    await createOrderWithItems('venue-1', {
      descuentoConPermisoPropio: true,
      staffId: 'staff-1',
      items: [
        { productId: 'p1', quantity: 1 },
        { promotionRef: { promotionId: 'promo-1', promotionInstanceId: 'uuid-1', selections: [{ groupId: 'g1', optionId: 'o1' }] } },
      ],
    } as any)

    // 🔴 Con el cliente de la transacción que CREA la orden (Plan3b T4): la venta, su combo y su dinero nacen juntos.
    expect(apply).toHaveBeenCalledWith(
      expect.objectContaining({
        venueId: 'venue-1',
        orderId: 'order-1',
        promotionId: 'promo-1',
        instanceId: 'uuid-1',
        selections: [{ groupId: 'g1', optionId: 'o1' }],
      }),
      prismaMock,
    )
    // La línea de promo NO pasa por el alta normal: su precio lo pone el motor.
    const createArgs = (prismaMock.order.create as jest.Mock).mock.calls[0][0]
    expect(createArgs.data.items.create).toHaveLength(1)
    expect(createArgs.data.items.create[0]).toEqual(expect.objectContaining({ productId: 'p1' }))
  })

  it('devuelve los totales YA recalculados por el motor, no los de la orden recién creada', async () => {
    // El POS pinta este total al cobrar: devolver el viejo (sin el combo) cobra
    // de menos, que es justo el bug que esta task cierra.
    const result = await createOrderWithItems('venue-1', {
      descuentoConPermisoPropio: true,
      staffId: 'staff-1',
      items: [
        { productId: 'p1', quantity: 1 },
        { promotionRef: { promotionId: 'promo-1', promotionInstanceId: 'uuid-1', selections: [] } },
      ],
    } as any)

    // La relectura filtra por venue: es la invariante de tenant del repo, y ésta
    // es justo la línea que alguien va a copiar.
    expect(prismaMock.order.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'order-1', venueId: 'venue-1' } }))
    expect(result.total).toBe(165)
    expect(result.items).toHaveLength(2)
  })

  it('sólo un combo con preparación por producto agrega su identidad estable de componentes', async () => {
    jest.spyOn(require('@/services/access/basePlan.service'), 'venueHasFeatureAccess').mockResolvedValue(true)
    const serviceCourse = { id: 'desserts', label: 'Con el postre', kind: 'STANDARD', preparationVersion: 1 }
    await createOrderWithItems('venue-1', {
      descuentoConPermisoPropio: true,
      staffId: 'staff-1',
      items: [
        { productId: 'p1', quantity: 1 },
        {
          promotionRef: {
            promotionId: 'promo-1',
            promotionInstanceId: 'uuid-1',
            selections: [{ groupId: 'g1', optionId: 'o1', serviceCourse }],
          },
        },
      ],
    } as any)
    expect(apply).toHaveBeenCalledWith(
      expect.objectContaining({ selections: [{ groupId: 'g1', optionId: 'o1', serviceCourse }] }),
      prismaMock,
      { componentExternalIdPrefix: 'combo:uuid-1' },
    )
  })

  // ── 🔴 DINERO: los términos que recalculateOrderTotals no conoce ──

  it('🔴 la PROPINA sobrevive a la promoción: el total la incluye y remainingBalance cuadra', async () => {
    // recalculateOrderTotals reconstruye total = subtotal − descuento + cargos,
    // SIN término de propina, y pisa total y remainingBalance. Sin la
    // reafirmación, la venta se cerraba PAGADA con una propina que nadie cobró
    // (Order.tipAmount vivo, total corto por esos $5) y el corte no cuadraba.
    await createOrderWithItems('venue-1', {
      descuentoConPermisoPropio: true,
      staffId: 'staff-1',
      items: [
        { productId: 'p1', quantity: 1 },
        { promotionRef: { promotionId: 'promo-1', promotionInstanceId: 'uuid-1', selections: [] } },
      ],
      tip: 500, // $5
    } as any)

    // subtotal 165 (con el combo) − descuento 0 + propina 5 = 170
    expect(prismaMock.order.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'order-1' },
        data: expect.objectContaining({
          total: new Decimal(170),
          remainingBalance: new Decimal(170),
          discountAmount: new Decimal(0),
        }),
      }),
    )
  })

  it('🔴 el descuento de ORDEN sobrevive junto a un descuento de artículo: no se le cobra de más al cliente', async () => {
    // recalculateOrderTotals sólo respeta el descuento de orden por su fallback,
    // y ese fallback SOLO aplica cuando no hay filas OrderDiscount. Este
    // endpoint escribe una fila por descuento de ARTÍCULO, así que en cuanto hay
    // uno el fallback muere y los $20 de orden se perdían: el cliente pagaba
    // $155 en vez de $135.
    prismaMock.discount.findMany.mockResolvedValue([
      {
        id: 'd1',
        venueId: 'venue-1',
        name: 'Descuento empleado',
        type: 'FIXED_AMOUNT',
        value: new Decimal(10),
        scope: 'ITEM',
        targetItemIds: [],
        targetCategoryIds: [],
        active: true,
        currentUses: 0,
        maxTotalUses: null,
        validFrom: null,
        validUntil: null,
        minPurchaseAmount: null,
        maxDiscountAmount: null,
        compReason: null,
      },
    ])
    // La orden creada trae la línea con su descuento aplicado (dispara la fila
    // OrderDiscount, que es lo que mata al fallback del recálculo).
    prismaMock.order.create.mockResolvedValue(
      orderRow([{ ...lineaProducto, appliedDiscountId: 'd1', discountAmount: new Decimal(10) }], 100),
    )

    await createOrderWithItems('venue-1', {
      descuentoConPermisoPropio: true,
      staffId: 'staff-1',
      items: [
        { productId: 'p1', quantity: 1, discountId: 'd1' },
        { promotionRef: { promotionId: 'promo-1', promotionInstanceId: 'uuid-1', selections: [] } },
      ],
      discount: 2000, // $20 de descuento a toda la venta
    } as any)

    // descuento = $10 del artículo + $20 de la orden; total = 165 − 30 = 135
    expect(prismaMock.order.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          discountAmount: new Decimal(30),
          total: new Decimal(135),
          remainingBalance: new Decimal(135),
        }),
      }),
    )
  })

  it('🔴 puras promociones + descuento de orden: el descuento se topa contra el subtotal CON el combo', async () => {
    // El tope se calculaba contra el subtotal SIN promociones (0 en una venta de
    // puras promos), así que el descuento del cajero desaparecía completo y el
    // cliente pagaba precio lleno. Sin error y sin rastro.
    prismaMock.order.create.mockResolvedValue(orderRow([], 0))
    prismaMock.order.findFirst.mockResolvedValue({
      subtotal: new Decimal(65),
      serviceChargeAmount: new Decimal(0),
      paidAmount: new Decimal(0),
    })

    await createOrderWithItems('venue-1', {
      descuentoConPermisoPropio: true,
      staffId: 'staff-1',
      items: [{ promotionRef: { promotionId: 'promo-1', promotionInstanceId: 'uuid-1', selections: [] } }],
      discount: 2000, // $20 sobre un combo de $65
    } as any)

    expect(prismaMock.order.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          discountAmount: new Decimal(20),
          total: new Decimal(45),
          remainingBalance: new Decimal(45),
        }),
      }),
    )
  })

  it('🔴 D6 B v2 (Codex B r2 #6): de la cola, combo sin permiso + PIN válido de la cuenta: la cuenta lleva al gerente y el combo queda marcado', async () => {
    prismaMock.order.create.mockResolvedValue(orderRow([], 0))
    prismaMock.order.findFirst.mockResolvedValue({
      subtotal: new Decimal(65),
      serviceChargeAmount: new Decimal(0),
      paidAmount: new Decimal(0),
    })
    // El PIN del cuerpo del descuento manual de la cuenta: vigente y libre; su gerente sigue activo.
    prismaMock.permissionOverride.updateMany.mockResolvedValue({ count: 1 })
    prismaMock.permissionOverride.findFirst.mockResolvedValue({
      // D21: el reclamo lee primero la llave del PIN (la de una caja de antes: sin carrito ni valor).
      operationKey: 'descuento-cuenta:manual',
      authorizedById: 'sv-gerente',
      requestedById: null,
      expiresAt: new Date(Date.now() + 60_000),
    } as any)
    prismaMock.staffVenue.findMany.mockResolvedValue([{ id: 'sv-gerente' }] as any)

    await createOrderWithItems('venue-1', {
      staffId: 'staff-1',
      performedBy: 'staff-1',
      isOfflineReplay: true,
      externalId: 'cola-combo-pin',
      items: [{ promotionRef: { promotionId: 'promo-1', promotionInstanceId: 'uuid-1', selections: [] } }],
      discount: 2000,
      autorizacionDelDescuento: 'pin-cuenta',
    } as any)

    const acciones = (prismaMock.activityLog.create as jest.Mock).mock.calls.map(c => c[0].data)
    expect(acciones).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ action: 'DISCOUNT_APPLIED', data: expect.objectContaining({ autorizadoPor: 'sv-gerente' }) }),
        expect.objectContaining({
          action: 'DESCUENTO_SIN_PERMISO_SIN_RED',
          data: expect.objectContaining({ externalId: 'cola-combo-pin' }),
        }),
      ]),
    )
  })

  it('🔴 D6 B v2 (Codex código r1 #3): de la cola, combo sin permiso + cuenta aprobada por D4: la cuenta lleva su DISCOUNT_APPLIED y el combo su marca aparte', async () => {
    prismaMock.order.create.mockResolvedValue(orderRow([], 0))
    prismaMock.order.findFirst.mockResolvedValue({
      subtotal: new Decimal(65),
      serviceChargeAmount: new Decimal(0),
      paidAmount: new Decimal(0),
    })
    // La etiqueta del importe libre: un descuento de CUENTA que pide aprobación, aprobado por el PIN de D4 (gerente activo).
    prismaMock.discount.findFirst.mockResolvedValue({
      id: 'desc-gerencial',
      name: '10% gerencial',
      type: 'PERCENTAGE',
      scope: 'ORDER',
      requiresApproval: true,
    } as any)
    prismaMock.staffVenue.findMany.mockResolvedValue([{ id: 'sv-gerente' }] as any)

    await createOrderWithItems('venue-1', {
      staffId: 'staff-1',
      performedBy: 'staff-1',
      isOfflineReplay: true,
      externalId: 'cola-combo-d4',
      items: [{ promotionRef: { promotionId: 'promo-1', promotionInstanceId: 'uuid-1', selections: [] } }],
      discount: 2000,
      descuentoDeCatalogoId: 'desc-gerencial',
      aprobacionDelDescuento: { porPin: 'sv-gerente' },
    } as any)

    const acciones = (prismaMock.activityLog.create as jest.Mock).mock.calls.map(c => c[0].data)
    const marcas = acciones.filter((a: any) => a.action === 'DESCUENTO_SIN_PERMISO_SIN_RED')
    expect(marcas).toEqual([
      expect.objectContaining({ data: expect.objectContaining({ discountId: null, amount: 0, externalId: 'cola-combo-d4' }) }),
    ])
    expect(acciones).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          action: 'DISCOUNT_APPLIED',
          data: expect.objectContaining({ amount: 20, autorizadoPor: 'sv-gerente' }),
        }),
      ]),
    )
  })

  // ── 🔴 Extras por pieza del combo (modificadores en combo) ──
  // `applyPromotionToOrder` va simulado: su aritmética (extras encima del combo, marca de revisión, sin 400) se prueba en
  // promotion.service. Aquí se prueba la mitad de ESTE endpoint: que `modifierIds` llegue intacto al motor y que, sobre el
  // subtotal que el motor deja (combo $180 + queso $15 = $195), el descuento de cuenta y la propina den lo correcto.
  describe('combo $180 (lista $200) + queso $15 en una pieza', () => {
    const refConExtra = {
      promotionRef: {
        promotionId: 'promo-1',
        promotionInstanceId: 'uuid-1',
        selections: [{ groupId: 'g1', optionId: 'o1', modifierIds: ['mod-queso'] }],
      },
    }

    beforeEach(() => {
      prismaMock.order.findFirst.mockResolvedValue({
        subtotal: new Decimal(195),
        serviceChargeAmount: new Decimal(0),
        paidAmount: new Decimal(0),
      })
      prismaMock.order.create.mockResolvedValue(orderRow([], 0))
    })

    it('los modifierIds de la pieza llegan intactos al motor de promociones', async () => {
      await createOrderWithItems('venue-1', { descuentoConPermisoPropio: true, staffId: 'staff-1', items: [refConExtra] } as any)

      expect(apply).toHaveBeenCalledWith(
        expect.objectContaining({ selections: [{ groupId: 'g1', optionId: 'o1', modifierIds: ['mod-queso'] }] }),
        prismaMock,
      )
    })

    it('sin descuento ni propina: subtotal y total = 195', async () => {
      await createOrderWithItems('venue-1', { descuentoConPermisoPropio: true, staffId: 'staff-1', items: [refConExtra] } as any)

      expect(prismaMock.order.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ discountAmount: new Decimal(0), total: new Decimal(195), remainingBalance: new Decimal(195) }),
        }),
      )
    })

    it('descuento de cuenta del cajero 1950 centavos (10 % de $195): el extra recibe el descuento igual que el combo → 175.50', async () => {
      await createOrderWithItems('venue-1', {
        descuentoConPermisoPropio: true,
        staffId: 'staff-1',
        items: [refConExtra],
        discount: 1950,
      } as any)

      expect(prismaMock.order.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            discountAmount: new Decimal(19.5),
            total: new Decimal(175.5),
            remainingBalance: new Decimal(175.5),
          }),
        }),
      )
    })

    it('descuento 1950 + propina 2000 → 195.50', async () => {
      await createOrderWithItems('venue-1', {
        descuentoConPermisoPropio: true,
        staffId: 'staff-1',
        items: [refConExtra],
        discount: 1950,
        tip: 2000,
      } as any)

      expect(prismaMock.order.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ total: new Decimal(195.5), remainingBalance: new Decimal(195.5) }),
        }),
      )
    })
  })

  // ── 🔴 La llave de idempotencia no puede quedar envenenada ──

  it('🔴 si la promoción falla, la venta ENTERA se revierte con su transacción: nada que anular ni llave que soltar', async () => {
    // Desde Plan3b T4 la promoción y la reafirmación del dinero corren DENTRO de la transacción que crea la orden.
    // Si la promoción truena, la orden nunca existió: no queda una cuenta ANULADA ni una llave tomada que soltar a mano,
    // y ningún reintento con el mismo externalId puede encontrarla sin su combo.
    prismaMock.order.findUnique.mockResolvedValue(null) // no hay orden previa con esa llave
    apply.mockRejectedValue(new Error('Esa promoción no está publicada.'))
    await expect(
      createOrderWithItems('venue-1', {
        descuentoConPermisoPropio: true,
        staffId: 'staff-1',
        externalId: 'ticket-1',
        items: [{ promotionRef: { promotionId: 'promo-1', promotionInstanceId: 'uuid-1', selections: [] } }],
      } as any),
    ).rejects.toThrow('Esa promoción no está publicada.')

    expect(apply).toHaveBeenCalledWith(expect.objectContaining({ orderId: 'order-1' }), prismaMock)
    expect(prismaMock.order.update).not.toHaveBeenCalled()
  })

  it('🔴 tras ese fallo, el reintento con el MISMO externalId crea una venta nueva — no devuelve la orden sin combo', async () => {
    // La secuencia COMPLETA, con la llave simulada como en la DB: crear la orden TOMA la llave y un ROLLBACK de la
    // transacción la devuelve a como estaba. El segundo intento no encuentra nada por el corto de idempotencia y crea la
    // venta con su combo.
    const dbLlave = { tomada: false }
    const ordenHuerfana = orderRow([], 0)
    prismaMock.order.findUnique.mockImplementation(async () => (dbLlave.tomada ? ordenHuerfana : null))
    prismaMock.order.create.mockImplementation(async () => {
      dbLlave.tomada = true
      return ordenHuerfana
    })
    prismaMock.$transaction.mockImplementation(async (callback: any) => {
      const antes = dbLlave.tomada
      try {
        return await callback(prismaMock)
      } catch (error) {
        dbLlave.tomada = antes // ROLLBACK: la orden y su llave nunca se escribieron
        throw error
      }
    })
    prismaMock.order.update.mockImplementation(async () => orderRow([lineaProducto, lineaDeCombo], 165))
    apply.mockRejectedValueOnce(new Error('Esa promoción no está publicada.'))

    await expect(
      createOrderWithItems('venue-1', {
        descuentoConPermisoPropio: true,
        staffId: 'staff-1',
        externalId: 'ticket-1',
        items: [{ promotionRef: { promotionId: 'promo-1', promotionInstanceId: 'uuid-1', selections: [] } }],
      } as any),
    ).rejects.toThrow()

    const creacionesTrasElFallo = (prismaMock.order.create as jest.Mock).mock.calls.length
    apply.mockResolvedValue({ orderPromotionId: 'op-1', netCents: 6500, created: true })

    const result = await createOrderWithItems('venue-1', {
      descuentoConPermisoPropio: true,
      staffId: 'staff-1',
      externalId: 'ticket-1',
      items: [{ promotionRef: { promotionId: 'promo-1', promotionInstanceId: 'uuid-1', selections: [] } }],
    } as any)

    // Se creó una orden NUEVA (no se devolvió la huérfana) y trae el combo.
    expect((prismaMock.order.create as jest.Mock).mock.calls.length).toBe(creacionesTrasElFallo + 1)
    expect(apply).toHaveBeenCalledTimes(2)
    expect(result.total).toBe(165)
  })

  it('el error de negocio de la promoción llega INTACTO: no hay compensación que pueda taparlo', async () => {
    // Antes, una compensación que arrancaba con una query podía tronar también y sustituir el único texto accionable
    // del cajero por un error crudo de Prisma. Con la venta dentro de UNA transacción no hay compensación: el error
    // original es lo único que sale.
    apply.mockRejectedValue(new Error('Esa promoción no está publicada.'))

    await expect(
      createOrderWithItems('venue-1', {
        descuentoConPermisoPropio: true,
        staffId: 'staff-1',
        items: [{ promotionRef: { promotionId: 'promo-1', promotionInstanceId: 'uuid-1', selections: [] } }],
      } as any),
    ).rejects.toThrow('Esa promoción no está publicada.')
  })

  it('una orden de PURAS promociones se crea igual (sin items normales)', async () => {
    // buildOrderItemsData exige al menos un item; una venta que es sólo un combo
    // es legítima y no puede tronar con "At least one item is required".
    prismaMock.order.create.mockResolvedValue(orderRow([], 0))
    prismaMock.order.findUnique.mockResolvedValue(orderRow([lineaDeCombo], 65))

    const result = await createOrderWithItems('venue-1', {
      descuentoConPermisoPropio: true,
      staffId: 'staff-1',
      items: [{ promotionRef: { promotionId: 'promo-1', promotionInstanceId: 'uuid-1', selections: [] } }],
    } as any)

    expect(result.id).toBeDefined()
    expect(apply).toHaveBeenCalledTimes(1)
    const createArgs = (prismaMock.order.create as jest.Mock).mock.calls[0][0]
    expect(createArgs.data.items.create).toHaveLength(0)
  })

  it('es idempotente: el mismo promotionInstanceId no cobra el combo dos veces', async () => {
    // applyPromotionToOrder ya deduplica por (orderId, instanceId) devolviendo
    // created:false. Aquí se verifica que createOrderWithItems no lo llame dos
    // veces por el mismo instanceId dentro de la misma orden (doble tap del cajero).
    apply.mockResolvedValue({ orderPromotionId: 'op-1', netCents: 6500, created: false })

    await createOrderWithItems('venue-1', {
      descuentoConPermisoPropio: true,
      staffId: 'staff-1',
      items: [
        { promotionRef: { promotionId: 'promo-1', promotionInstanceId: 'uuid-1', selections: [] } },
        { promotionRef: { promotionId: 'promo-1', promotionInstanceId: 'uuid-1', selections: [] } },
      ],
    } as any)

    expect(apply).toHaveBeenCalledTimes(1)
  })

  it('si la segunda promoción truena, la primera se revierte con la MISMA transacción — nada de combos a medias', async () => {
    // Las dos promociones van con el cliente de la transacción que crea la orden: si la #2 falla, la #1 se deshace con
    // el ROLLBACK de esa transacción. No hay combo a medias que retirar a mano (igual que la ronda de la cola sin red desde
    // hz:5bda0b30:D3).
    apply
      .mockResolvedValueOnce({ orderPromotionId: 'op-1', netCents: 6500, created: true })
      .mockRejectedValueOnce(new Error('Esa promoción no está publicada.'))

    await expect(
      createOrderWithItems('venue-1', {
        descuentoConPermisoPropio: true,
        staffId: 'staff-1',
        items: [
          { promotionRef: { promotionId: 'promo-1', promotionInstanceId: 'uuid-1', selections: [] } },
          { promotionRef: { promotionId: 'promo-2', promotionInstanceId: 'uuid-2', selections: [] } },
        ],
      } as any),
    ).rejects.toThrow('Esa promoción no está publicada.')

    expect(apply.mock.calls.map(call => call[1])).toEqual([prismaMock, prismaMock])
  })

  // ── REGRESIÓN: la venta rápida de siempre no cambia en nada ──

  it('una orden SIN promotionRef no toca el motor, ni relee, ni reescribe el dinero de la orden', async () => {
    const result = await createOrderWithItems('venue-1', {
      descuentoConPermisoPropio: true,
      staffId: 'staff-1',
      items: [{ productId: 'p1', quantity: 1 }],
    } as any)

    expect(apply).not.toHaveBeenCalled()
    expect(prismaMock.order.findUnique).not.toHaveBeenCalled()
    expect(prismaMock.order.findFirst).not.toHaveBeenCalled()
    // 🔴 La venta de siempre NO pasa por la reafirmación de dinero: su total lo
    // sigue escribiendo el `order.create` original, byte por byte como antes.
    expect(prismaMock.order.update).not.toHaveBeenCalled()
    expect(result.total).toBe(100)
  })

  it('una orden sin artículos NI promociones se rechaza en español', async () => {
    await expect(
      createOrderWithItems('venue-1', { descuentoConPermisoPropio: true, staffId: 'staff-1', items: [] } as any),
    ).rejects.toThrow('Se requiere al menos un artículo o una promoción')
    expect(prismaMock.order.create).not.toHaveBeenCalled()
  })
})
