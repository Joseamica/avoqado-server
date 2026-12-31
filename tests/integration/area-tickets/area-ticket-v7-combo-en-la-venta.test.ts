import { PromotionPricingMode, PromotionStatus, PromotionType, StaffRole, TerminalStatus, TerminalType, Prisma } from '@prisma/client'
import { randomUUID } from 'crypto'

import {
  addTicketToCheckout,
  cancelAreaTicketCheckout,
  createAreaTicketCheckout,
  issueAreaTicket,
  materializeAreaTicketCheckout,
  type MaterializeCheckoutInput,
} from '@/services/mobile/areaTicketV7.mobile.service'
import { payCashOrder } from '@/services/mobile/order.mobile.service'
import prisma from '@/utils/prismaClient'

jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn() },
}))

/**
 * 🔴 DINERO (hz:afea9bc6:D2) · un vale de un área MÁS lo que la caja agrega en la misma venta. La caja le cobra al cliente el precio del
 * combo, el precio rebajado a mano, la cortesía y el precio que vio; antes el SERVIDOR armaba la venta con los precios de lista (o la
 * rechazaba) y la cuenta quedaba debiendo la diferencia. Cada caso termina cobrando lo que vio el cliente: la cuenta queda en $0.
 */
describe('Vales V7 — combos, precio rebajado y cortesías en la misma venta', () => {
  const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  let organizationId: string
  let venueId: string
  let staffId: string
  let staffVenueId: string
  let jamonId: string
  let panId: string
  let refrescoId: string
  let combo: { id: string; groups: Array<{ id: string; options: Array<{ id: string }> }> }
  const AREA = `combo-area-${suffix}`
  const CAJA = `combo-caja-${suffix}`

  beforeAll(async () => {
    organizationId = (
      await prisma.organization.create({ data: { name: `Combo ${suffix}`, email: `combo-${suffix}@example.com`, phone: '5555555555' } })
    ).id
    venueId = (
      await prisma.venue.create({ data: { organizationId, name: `Combo ${suffix}`, slug: `combo-${suffix}`, seatCapExempt: true } })
    ).id
    staffId = (await prisma.staff.create({ data: { email: `combo-${suffix}@staff.test`, firstName: 'Caja', lastName: 'Combo' } })).id
    staffVenueId = (await prisma.staffVenue.create({ data: { staffId, venueId, role: StaffRole.MANAGER } })).id
    const area = await prisma.fulfillmentArea.create({ data: { venueId, name: `Cremería ${suffix}`, fulfillmentMode: 'HOLD_UNTIL_PAID' } })
    const terminal = { venueId, type: TerminalType.POS_ANDROID, status: TerminalStatus.ACTIVE }
    await prisma.terminal.createMany({
      data: [
        { ...terminal, name: 'Cremería', deviceUid: AREA, fulfillmentAreaId: area.id, canIssueAreaTickets: true },
        { ...terminal, name: 'Caja', deviceUid: CAJA, canCheckoutAreaTickets: true },
      ],
    })
    await prisma.venueAreaTicketSettings.create({ data: { venueId, enabled: true } })
    const categoryId = (
      await prisma.menuCategory.create({ data: { venueId, name: 'Tienda', slug: `tienda-${suffix}`, availableDays: [] } })
    ).id
    const producto = async (name: string, price: string) =>
      (await prisma.product.create({ data: { venueId, categoryId, sku: `${name}-${suffix}`, name, price: new Prisma.Decimal(price) } })).id
    jamonId = await producto('Jamon', '50.00')
    panId = await producto('Pan', '40.00')
    refrescoId = await producto('Refresco', '30.00')
    // «3 por $100»: tres panes de $40.
    combo = await prisma.promotion.create({
      data: {
        venueId,
        name: '3 por $100',
        type: PromotionType.BUNDLE,
        pricingMode: PromotionPricingMode.FIXED_TOTAL,
        priceCents: 10000,
        status: PromotionStatus.PUBLISHED,
        daysOfWeek: [],
        groups: {
          create: [{ name: 'Panes', displayOrder: 0, options: { create: [{ productId: panId, quantity: 3, chargedQuantity: 3 }] } }],
        },
      },
      include: { groups: { include: { options: true } } },
    })
  })

  afterAll(async () => {
    if (!venueId) return
    await prisma.areaTicketPaymentAttempt.deleteMany({ where: { checkoutSession: { venueId } } })
    await prisma.areaTicket.deleteMany({ where: { venueId } })
    await prisma.areaTicketCheckoutSession.deleteMany({ where: { venueId } })
    await prisma.venue.delete({ where: { id: venueId } }).catch(() => undefined)
    await prisma.$disconnect()
  })

  /** Un vale de $50 ya leído en la caja: devuelve la sesión lista para cobrarse. */
  async function valeEnLaCaja(): Promise<string> {
    const n = randomUUID()
    const vale = await issueAreaTicket(venueId, {
      idempotencyKey: `vale-${n}`,
      deviceUid: AREA,
      staffId,
      lines: [{ clientLineId: `linea-${n}`, productId: jamonId, quantity: '1' }],
    })
    const sesion = await createAreaTicketCheckout(venueId, { idempotencyKey: `caja-${n}`, deviceUid: CAJA, staffId })
    await addTicketToCheckout(venueId, sesion.id, vale.code, { idempotencyKey: `leer-${n}`, deviceUid: CAJA, staffId })
    return sesion.id
  }
  const unCombo = (instancia = randomUUID()) =>
    ({
      quantity: 1,
      promotionRef: {
        promotionId: combo.id,
        promotionInstanceId: instancia,
        selections: combo.groups.map(g => ({ groupId: g.id, optionId: g.options[0].id })),
      },
    }) as NonNullable<MaterializeCheckoutInput['normalItems']>[number]
  const armar = (sesionId: string, normalItems: MaterializeCheckoutInput['normalItems'], mas: Partial<MaterializeCheckoutInput> = {}) =>
    materializeAreaTicketCheckout(venueId, sesionId, {
      idempotencyKey: `armar-${sesionId}`,
      deviceUid: CAJA,
      staffId,
      performedBy: staffId,
      canCompItems: true,
      aprobacionDelDescuento: {},
      source: 'AVOQADO_ANDROID',
      normalItems,
      ...mas,
    })
  const cuenta = (id: string) =>
    prisma.order.findUniqueOrThrow({
      where: { id },
      include: { items: { orderBy: { id: 'asc' } }, orderDiscounts: { orderBy: { amount: 'asc' } }, promotions: true },
    })
  /** Lo que importa: el cliente paga lo que vio y la cuenta no debe nada. */
  async function cobrarYQuedarEnCero(orderId: string, centavos: number) {
    await payCashOrder(venueId, orderId, { amount: centavos, tip: 0, staffId, idempotencyKey: `cobro-${orderId}` })
    const orden = await cuenta(orderId)
    expect(orden.remainingBalance.toFixed(2)).toBe('0.00')
    expect(orden.paymentStatus).toBe('PAID')
  }

  it('vale de $50 + dos «3 por $100» de panes de $40 ⇒ la venta vale $250 (no $290) y queda pagada', async () => {
    const venta = await armar(await valeEnLaCaja(), [unCombo(), unCombo()])
    expect(venta.order!.total).toBe('250.00')
    expect(venta.order!.remainingBalance).toBe('250.00')

    const orden = await cuenta(venta.order!.id)
    expect(orden.promotions).toHaveLength(2)
    expect(orden.items.filter(i => i.productId === panId).reduce((s, i) => s + i.quantity, 0)).toBe(6)
    // El renglón del vale no lo toca nadie, y los del combo no son de ningún área.
    expect(orden.items.filter(i => i.areaTicketLineId)).toHaveLength(1)
    expect(orden.items.filter(i => i.productId === panId).every(i => i.areaTicketLineId === null)).toBe(true)
    await cobrarYQuedarEnCero(orden.id, 25000)
  })

  it('vale + combo + producto suelto: cada quien a su precio, y repetir la llave no arma otra venta ni otro combo', async () => {
    const sesion = await valeEnLaCaja()
    const renglones = [unCombo(), { productId: refrescoId, quantity: 2 }]
    const venta = await armar(sesion, renglones)
    expect(venta.order!.total).toBe('210.00') // 50 + 100 + 60
    const otraVez = await armar(sesion, renglones)
    expect(otraVez.order!.id).toBe(venta.order!.id)
    const orden = await cuenta(venta.order!.id)
    expect(orden.promotions).toHaveLength(1)
    expect(orden.items).toHaveLength(3)
    expect(orden.total.toFixed(2)).toBe('210.00')
  })

  it('el mismo combo dos veces por un doble toque (misma instancia) es UN combo', async () => {
    const instancia = randomUUID()
    const venta = await armar(await valeEnLaCaja(), [unCombo(instancia), unCombo(instancia)])
    expect(venta.order!.total).toBe('150.00')
  })

  it('el dueño retira el combo con la venta abierta: entra a precio de lista, como en Cobrar, y la cuenta dice cuánto cobrar', async () => {
    const sesion = await valeEnLaCaja()
    await prisma.promotion.update({ where: { id: combo.id }, data: { status: PromotionStatus.ARCHIVED } })
    const venta = await armar(sesion, [unCombo()]).finally(() =>
      prisma.promotion.update({ where: { id: combo.id }, data: { status: PromotionStatus.PUBLISHED } }),
    )
    expect(venta.order!.total).toBe('170.00') // 50 + 3 × 40
    expect(venta.order!.remainingBalance).toBe('170.00')
  })

  it('hz:afea9bc6:D8 · el combo terminó con la venta abierta y la caja dice cuándo lo agregó: conserva su precio', async () => {
    const sesion = await valeEnLaCaja()
    const renglon = unCombo()
    renglon.promotionRef!.addedAt = new Date(Date.now() - 60_000).toISOString()
    await prisma.promotion.update({ where: { id: combo.id }, data: { validUntil: new Date(Date.now() - 1_000) } })
    const venta = await armar(sesion, [renglon]).finally(() =>
      prisma.promotion.update({ where: { id: combo.id }, data: { validUntil: null } }),
    )
    expect(venta.order!.total).toBe('150.00') // 50 + 100
    await cobrarYQuedarEnCero(venta.order!.id, 15000)
  })

  it('un combo que no se puede vender (borrador) no arma la venta: no nace ninguna cuenta y el vale sigue en la caja', async () => {
    const sesion = await valeEnLaCaja()
    await prisma.promotion.update({ where: { id: combo.id }, data: { status: PromotionStatus.DRAFT } })
    const antes = await prisma.order.count({ where: { venueId } })
    try {
      await expect(armar(sesion, [unCombo()])).rejects.toMatchObject({ statusCode: expect.any(Number) })
    } finally {
      await prisma.promotion.update({ where: { id: combo.id }, data: { status: PromotionStatus.PUBLISHED } })
    }
    expect(await prisma.order.count({ where: { venueId } })).toBe(antes)
    expect(await prisma.areaTicketCheckoutSession.findUniqueOrThrow({ where: { id: sesion } })).toMatchObject({
      status: 'OPEN',
      orderId: null,
    })
    // Y con el combo otra vez publicado, la misma sesión se cobra.
    expect((await armar(sesion, [unCombo()])).order!.total).toBe('150.00')
  })

  it('cancelar la venta armada y volver a cobrar el mismo carrito: otra venta, con el combo una vez', async () => {
    const n = randomUUID()
    const instancia = randomUUID()
    const primera = await valeEnLaCaja()
    const vieja = await armar(primera, [unCombo(instancia)])
    await cancelAreaTicketCheckout(venueId, primera, { idempotencyKey: `cancelar-${n}`, deviceUid: CAJA, staffId })
    const nueva = await armar(await valeEnLaCaja(), [unCombo(instancia)])
    expect(nueva.order!.id).not.toBe(vieja.order!.id)
    expect(nueva.order!.total).toBe('150.00')
  })

  it.each([
    ['sin qué se eligió', { selections: undefined }],
    ['sin la promoción', { promotionId: '' }],
  ])('un combo mal armado (%s) es un 400, no una venta a medias', async (_, cambio) => {
    const renglon = unCombo()
    await expect(
      armar(await valeEnLaCaja(), [{ ...renglon, promotionRef: { ...renglon.promotionRef!, ...cambio } as any }]),
    ).rejects.toMatchObject({ statusCode: 400 })
  })

  it('precio rebajado a mano de $30 a $20: la venta vale $70 y su fila «Ajuste de precio» queda fija, con quien la aprobó', async () => {
    const venta = await armar(await valeEnLaCaja(), [
      { productId: refrescoId, quantity: 1, adjustedUnitPrice: 2000, discountReason: 'Golpeado' },
    ])
    expect(venta.order!.total).toBe('70.00')
    const orden = await cuenta(venta.order!.id)
    expect(orden.orderDiscounts).toHaveLength(1)
    expect(orden.orderDiscounts[0]).toMatchObject({
      name: 'Ajuste de precio',
      reason: 'Golpeado',
      appliedById: staffVenueId,
      authorizedById: staffVenueId,
    })
    expect(orden.orderDiscounts[0].amount.toFixed(2)).toBe('10.00')
    expect(orden.orderDiscounts[0].reparto).toMatchObject({ espejo: true, deValeV7: true })
    await cobrarYQuedarEnCero(orden.id, 7000)
  })

  it('precio rebajado Y descuento de catálogo en el mismo renglón: cada fila explica sólo lo suyo', async () => {
    const d10 = await prisma.discount.create({ data: { venueId, name: '10 %', type: 'PERCENTAGE', value: 10, scope: 'ITEM' } })
    const venta = await armar(await valeEnLaCaja(), [{ productId: refrescoId, quantity: 1, adjustedUnitPrice: 2000, discountId: d10.id }])
    expect(venta.order!.total).toBe('68.00') // 50 + (20 − 2)
    const orden = await cuenta(venta.order!.id)
    expect(orden.orderDiscounts.map(d => [d.name, d.amount.toFixed(2)])).toEqual([
      ['10 %', '2.00'],
      ['Ajuste de precio', '10.00'],
    ])
  })

  it('sin permiso para rebajar, el precio a mano se rechaza y no nace ninguna cuenta', async () => {
    const sesion = await valeEnLaCaja()
    const antes = await prisma.order.count({ where: { venueId } })
    await expect(
      armar(sesion, [{ productId: refrescoId, quantity: 1, adjustedUnitPrice: 2000 }], { aprobacionDelDescuento: undefined }),
    ).rejects.toMatchObject({ statusCode: 403 })
    expect(await prisma.order.count({ where: { venueId } })).toBe(antes)
  })

  it('cortesía de un producto suelto: no se cobra y deja su fila «Cortesía» fija y su bitácora', async () => {
    const venta = await armar(await valeEnLaCaja(), [
      { productId: refrescoId, quantity: 1, isCortesia: true, cortesiaReason: 'Cliente frecuente' },
      { productId: refrescoId, quantity: 1 },
      { name: 'Bolsa', unitPrice: 500, quantity: 1, isCortesia: true, cortesiaReason: 'Regalo' } as any,
    ])
    expect(venta.order!.total).toBe('80.00') // 50 + 0 + 30 + 0
    const orden = await cuenta(venta.order!.id)
    expect(orden.items.filter(i => i.isCortesia).map(i => i.cortesiaReason)).toEqual(
      expect.arrayContaining(['Cliente frecuente', 'Regalo']),
    )
    expect(orden.orderDiscounts).toHaveLength(1)
    expect(orden.orderDiscounts[0].amount.toFixed(2)).toBe('35.00')
    expect(orden.orderDiscounts[0]).toMatchObject({ appliedById: staffVenueId })
    expect(orden.orderDiscounts[0].reparto).toMatchObject({ espejo: true, deValeV7: true })
    expect(await prisma.orderAction.count({ where: { orderId: orden.id } })).toBe(2)
    expect(
      await prisma.activityLog.count({ where: { venueId, action: 'ITEM_COMPED', entityId: { in: orden.items.map(i => i.id) } } }),
    ).toBe(2)
    await cobrarYQuedarEnCero(orden.id, 8000)
  })

  it.each([
    ['sin permiso', { isCortesia: true, cortesiaReason: 'Regalo' }, { canCompItems: false }, 403],
    ['sin razón', { isCortesia: true }, {}, 400],
  ])('cortesía %s: se rechaza y no nace ninguna cuenta', async (_, renglon, permisos, statusCode) => {
    const sesion = await valeEnLaCaja()
    const antes = await prisma.order.count({ where: { venueId } })
    await expect(armar(sesion, [{ productId: refrescoId, quantity: 1, ...renglon }], permisos)).rejects.toMatchObject({ statusCode })
    expect(await prisma.order.count({ where: { venueId } })).toBe(antes)
  })

  it('el dueño sube el precio con la venta abierta: se cobra el que vio el cliente y queda en la bitácora', async () => {
    const quesoId = (
      await prisma.product.create({
        data: {
          venueId,
          categoryId: (await prisma.menuCategory.findFirstOrThrow({ where: { venueId } })).id,
          sku: `queso-${suffix}`,
          name: 'Queso',
          price: new Prisma.Decimal('20.00'),
        },
      })
    ).id
    const catalogAt = new Date().toISOString()
    await prisma.product.update({ where: { id: quesoId }, data: { price: new Prisma.Decimal('25.00') } })
    const venta = await armar(await valeEnLaCaja(), [{ productId: quesoId, quantity: 1, displayedUnitPrice: 2000, catalogAt }])
    expect(venta.order!.total).toBe('70.00')
    expect(await prisma.activityLog.count({ where: { venueId, action: 'ORDER_PREVIOUS_PRICE_HONORED', entityId: venta.order!.id } })).toBe(
      1,
    )
  })
})
