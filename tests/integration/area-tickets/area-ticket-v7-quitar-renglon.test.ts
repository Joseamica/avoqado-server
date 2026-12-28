/**
 * hz:310453f8:D2: en la caja se quita UN producto de un vale por área, o se le bajan piezas, sin quitar el vale completo.
 *
 * La regla que se protege: lo vivo del vale (cantidad e importe de cada renglón, total, huella y apartado de inventario) dice siempre lo
 * mismo, y eso es lo que se arma, se cobra y sale del inventario, una sola vez.
 */
import {
  AreaTicketInventoryReservationMode,
  AreaTicketStatus,
  DiscountScope,
  DiscountType,
  InventoryMethod,
  PaymentMethod,
  PaymentSource,
  Prisma,
  StaffRole,
  TerminalStatus,
  TerminalType,
  Unit,
} from '@prisma/client'

import {
  addTicketToCheckout,
  cancelAreaTicket,
  cancelAreaTicketCheckout,
  createAreaTicketCheckout,
  heartbeatAreaTicketCheckout,
  issueAreaTicket,
  materializeAreaTicketCheckout,
  removeTicketFromCheckout,
  setAreaTicketLineQuantity,
} from '@/services/mobile/areaTicketV7.mobile.service'
import { getOperations } from '@/services/dashboard/areaTicket.dashboard.service'
import { createManualPayment } from '@/services/dashboard/manualPayment.service'
import { payCashOrder } from '@/services/mobile/order.mobile.service'
import prisma from '@/utils/prismaClient'
import { encenderIvaPorProducto } from '@tests/__helpers__/iva-por-producto'

type Pedido = { productId: string; quantity?: string; weightKg?: string; modifierIds?: string[]; discountId?: string }

describe('Vales V7 — quitar un renglón del vale, o bajarle piezas, en la caja', () => {
  const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  let organizationId: string
  let venueId: string
  let staffId: string
  let areaDeviceUid: string
  let cajaUid: string
  let jamonId: string
  let bolilloId: string
  let dedalId: string
  let quesadillaId: string
  let quesoId: string
  let extraQuesoId: string
  let descuentoId: string
  let paso = 0
  const llave = (nombre: string) => `${nombre}-${suffix}-${++paso}`.slice(0, 64)
  const base = () => ({ idempotencyKey: llave('op'), deviceUid: cajaUid, staffId })

  const emitir = (pedidos: Pedido[], idempotencyKey = llave('emitir'), renglones = pedidos.map(() => llave('renglon'))) =>
    issueAreaTicket(venueId, {
      idempotencyKey,
      deviceUid: areaDeviceUid,
      staffId,
      lines: pedidos.map((p, i) => ({ clientLineId: renglones[i], ...p, quantity: p.quantity ?? '1' })),
    })

  /** Una caja con estos vales escaneados. */
  async function caja(...vales: Array<{ code: string }>) {
    let sesion: any = await createAreaTicketCheckout(venueId, base())
    for (const vale of vales) sesion = await addTicketToCheckout(venueId, sesion.id, vale.code, base())
    return sesion
  }

  const fijar = (sesionId: string, vale: { id: string }, renglon: { id: string }, piezas: number) =>
    setAreaTicketLineQuantity(venueId, sesionId, vale.id, renglon.id, { deviceUid: cajaUid, staffId, quantity: piezas })

  const armar = (sesionId: string, extra: Record<string, unknown> = {}) =>
    materializeAreaTicketCheckout(venueId, sesionId, { ...base(), source: 'AVOQADO_ANDROID', ...extra })

  const pagar = (orderId: string, centavos: number) =>
    payCashOrder(venueId, orderId, { amount: centavos, tip: 0, staffId, idempotencyKey: llave('efectivo') })

  const bitacora = (action: string, entityId: string) =>
    prisma.activityLog.findMany({ where: { venueId, action, entityId }, orderBy: { createdAt: 'asc' }, take: 20 })

  const existencia = async (productId: string) =>
    (await prisma.inventory.findUniqueOrThrow({ where: { productId } })).currentStock.toFixed(3)
  const queso = async () => (await prisma.rawMaterial.findUniqueOrThrow({ where: { id: quesoId } })).currentStock.toFixed(3)

  /** Lo vivo del vale en la base: renglones, totales y apartado. */
  const enLaBase = async (ticketId: string) => {
    const vale = await prisma.areaTicket.findUniqueOrThrow({
      where: { id: ticketId },
      include: { lines: { orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] }, reservations: { orderBy: { id: 'asc' } } },
    })
    return {
      status: vale.status,
      total: vale.total.toFixed(2),
      subtotal: vale.subtotal.toFixed(2),
      renglones: vale.lines.map(l => [l.productNameSnapshot, Number(l.quantity), l.total.toFixed(2)]),
      apartado: vale.reservations.map(r => [r.status, r.quantityBaseUnits.toFixed(3)]),
    }
  }

  beforeAll(async () => {
    organizationId = (
      await prisma.organization.create({ data: { name: `Renglon ${suffix}`, email: `renglon-${suffix}@example.com`, phone: '5555555555' } })
    ).id
    venueId = (
      await prisma.venue.create({ data: { organizationId, name: `Renglon ${suffix}`, slug: `renglon-${suffix}`, seatCapExempt: true } })
    ).id
    await encenderIvaPorProducto(venueId)
    staffId = (
      await prisma.staff.create({ data: { email: `renglon-staff-${suffix}@example.com`, firstName: 'Persona', lastName: 'De Caja' } })
    ).id
    await prisma.staffVenue.create({ data: { staffId, venueId, role: StaffRole.CASHIER } })
    const area = await prisma.fulfillmentArea.create({ data: { venueId, name: `Barra ${suffix}`, fulfillmentMode: 'HOLD_UNTIL_PAID' } })
    areaDeviceUid = `area-${suffix}`
    cajaUid = `caja-${suffix}`
    await prisma.terminal.createMany({
      data: [
        {
          venueId,
          name: 'Barra',
          type: TerminalType.POS_ANDROID,
          status: TerminalStatus.ACTIVE,
          deviceUid: areaDeviceUid,
          fulfillmentAreaId: area.id,
          canIssueAreaTickets: true,
        },
        {
          venueId,
          name: 'Caja',
          type: TerminalType.POS_ANDROID,
          status: TerminalStatus.ACTIVE,
          deviceUid: cajaUid,
          canCheckoutAreaTickets: true,
        },
      ],
    })
    await prisma.venueAreaTicketSettings.create({
      data: { venueId, enabled: true, inventoryReservationMode: AreaTicketInventoryReservationMode.HOLD_AVAILABLE_STOCK },
    })
    const categoria = await prisma.menuCategory.create({ data: { venueId, name: 'Todo', slug: `todo-${suffix}`, availableDays: [] } })
    const producto = (name: string, price: string, inventoryMethod: InventoryMethod, soldByWeight = false) =>
      prisma.product.create({
        data: {
          venueId,
          categoryId: categoria.id,
          sku: `${name.toUpperCase()}-${suffix}`,
          name,
          price: new Prisma.Decimal(price),
          taxRate: new Prisma.Decimal(0),
          tags: [],
          allergens: [],
          soldByWeight,
          trackInventory: true,
          inventoryMethod,
          unit: soldByWeight ? Unit.KILOGRAM : Unit.PIECE,
        },
      })
    jamonId = (await producto('Jamon', '164.00', InventoryMethod.QUANTITY, true)).id
    bolilloId = (await producto('Bolillo', '3.50', InventoryMethod.QUANTITY)).id
    dedalId = (await producto('Dedal', '20.00', InventoryMethod.RECIPE)).id
    quesadillaId = (await producto('Quesadilla', '40.00', InventoryMethod.RECIPE)).id
    for (const productId of [jamonId, bolilloId]) {
      await prisma.inventory.create({ data: { venueId, productId, currentStock: new Prisma.Decimal('1000.000') } })
    }
    quesoId = (
      await prisma.rawMaterial.create({
        data: {
          venueId,
          name: `Queso ${suffix}`,
          sku: `QUESO-${suffix}`,
          category: 'OTHER',
          currentStock: new Prisma.Decimal('100000.000'),
          unit: Unit.GRAM,
          unitType: 'WEIGHT',
          minimumStock: new Prisma.Decimal('0'),
          reorderPoint: new Prisma.Decimal('0'),
          costPerUnit: new Prisma.Decimal('0.05'),
          avgCostPerUnit: new Prisma.Decimal('0.05'),
        },
      })
    ).id
    const receta = (productId: string, gramos: string) =>
      prisma.recipe.create({
        data: {
          productId,
          portionYield: 1,
          totalCost: new Prisma.Decimal('5.00'),
          lines: { create: [{ rawMaterialId: quesoId, quantity: new Prisma.Decimal(gramos), unit: Unit.GRAM, isOptional: false }] },
        },
      })
    await receta(quesadillaId, '100.000')
    await receta(dedalId, '0.333')
    const grupo = await prisma.modifierGroup.create({ data: { venueId, name: 'Extras' } })
    extraQuesoId = (
      await prisma.modifier.create({
        data: { groupId: grupo.id, name: 'Queso extra', price: 5, rawMaterialId: quesoId, quantityPerUnit: 10, unit: Unit.GRAM },
      })
    ).id
    for (const productId of [quesadillaId, bolilloId]) await prisma.productModifierGroup.create({ data: { productId, groupId: grupo.id } })
    descuentoId = (
      await prisma.discount.create({
        data: { venueId, name: '10 % producto', type: DiscountType.PERCENTAGE, value: new Prisma.Decimal(10), scope: DiscountScope.ITEM },
      })
    ).id
  })

  afterAll(async () => {
    if (!venueId) return
    await prisma.areaTicketPaymentAttempt.deleteMany({ where: { checkoutSession: { venueId } } })
    await prisma.paymentAllocation.deleteMany({ where: { payment: { venueId } } })
    await prisma.payment.deleteMany({ where: { venueId } })
    await prisma.activityLog.deleteMany({ where: { venueId } })
    await prisma.inventoryPosting.deleteMany({ where: { venueId } })
    await prisma.inventoryMovement.deleteMany({ where: { inventory: { venueId } } })
    await prisma.rawMaterialMovement.deleteMany({ where: { venueId } })
    await prisma.areaTicketInventoryReservation.deleteMany({ where: { venueId } })
    await prisma.stockBatch.deleteMany({ where: { venueId } })
    await prisma.orderDiscount.deleteMany({ where: { order: { venueId } } })
    await prisma.orderItemModifier.deleteMany({ where: { orderItem: { order: { venueId } } } })
    await prisma.orderItem.deleteMany({ where: { order: { venueId } } })
    await prisma.areaTicket.deleteMany({ where: { venueId } })
    await prisma.areaTicketCheckoutSession.deleteMany({ where: { venueId } })
    await prisma.order.deleteMany({ where: { venueId } })
    await prisma.discount.deleteMany({ where: { venueId } })
    await prisma.inventory.deleteMany({ where: { venueId } })
    await prisma.product.deleteMany({ where: { venueId } })
    await prisma.modifierGroup.deleteMany({ where: { venueId } })
    await prisma.rawMaterial.deleteMany({ where: { venueId } })
    await prisma.menuCategory.deleteMany({ where: { venueId } })
    await prisma.terminal.deleteMany({ where: { venueId } })
    await prisma.fulfillmentArea.deleteMany({ where: { venueId } })
    await prisma.venueAreaTicketSettings.deleteMany({ where: { venueId } })
    await prisma.staffVenue.deleteMany({ where: { venueId } })
    await prisma.venue.delete({ where: { id: venueId } })
    if (staffId) await prisma.staff.delete({ where: { id: staffId } })
    if (organizationId) await prisma.organization.delete({ where: { id: organizationId } })
    await prisma.$disconnect()
  })

  it('🔴 quitar una pesada de tres: sólo se cobra y sale del inventario lo que quedó, y la bitácora dice quién y cuánto', async () => {
    const antes = Number(await existencia(jamonId))
    const vale = await emitir([
      { productId: jamonId, weightKg: '0.224' },
      { productId: jamonId, weightKg: '0.500' },
      { productId: bolilloId, quantity: '10' },
    ])
    const sesion = await caja(vale)

    const despues = await fijar(sesion.id, vale, vale.lines[1], 0)

    expect(despues.tickets[0].lines.map((l: any) => l.id)).toEqual([vale.lines[0].id, vale.lines[2].id])
    expect(despues.tickets[0].total).toBe('71.74') // 36.74 + 35.00
    expect(despues.totals.total).toBe('71.74')
    expect(despues.version).toBeGreaterThan(sesion.version)
    expect(await enLaBase(vale.id)).toMatchObject({
      status: AreaTicketStatus.CLAIMED,
      total: '71.74',
      renglones: [
        ['Jamon', 1, '36.74'],
        ['Jamon', 0, '0.00'],
        ['Bolillo', 10, '35.00'],
      ],
    })

    const venta = await armar(sesion.id)
    expect(venta.order!.total).toBe('71.74')
    expect(await prisma.orderItem.count({ where: { orderId: venta.order!.id } })).toBe(2)
    await pagar(venta.order!.id, 7174)
    expect(Number(await existencia(jamonId))).toBeCloseTo(antes - 0.224, 3)

    const [fila, ...demas] = await bitacora('AREA_TICKET_LINE_ADJUSTED', vale.id)
    expect(demas).toEqual([])
    expect(fila.staffId).toBe(staffId)
    expect(fila.entity).toBe('AreaTicket')
    expect(fila.data).toMatchObject({
      code: vale.code,
      product: 'Jamon',
      fromQuantity: 1,
      toQuantity: 0,
      weightKg: '0.500',
      amountBefore: '82.00',
      amountAfter: '0.00',
      ticketTotal: '71.74',
    })
  })

  it('🔴 bajar «x10» a 8 cobra 8 y descuenta 8; el importe sale del precio por pieza', async () => {
    const antes = Number(await existencia(bolilloId))
    const vale = await emitir([
      { productId: bolilloId, quantity: '10' },
      { productId: jamonId, weightKg: '0.224' },
    ])
    expect(vale.lines[0]).toMatchObject({ issuedQuantity: '10.000', pieceTotal: '3.50' })
    expect(vale.lines[1]).toMatchObject({ issuedQuantity: '1.000', pieceTotal: null })
    const sesion = await caja(vale)

    const despues = await fijar(sesion.id, vale, vale.lines[0], 8)

    expect(despues.tickets[0].lines[0]).toMatchObject({ quantity: '8.000', issuedQuantity: '10.000', total: '28.00', pieceTotal: '3.50' })
    expect(await enLaBase(vale.id)).toMatchObject({ total: '64.74' })
    expect((await enLaBase(vale.id)).apartado).toEqual(
      expect.arrayContaining([
        ['ACTIVE', '8.000'],
        ['ACTIVE', '0.224'],
      ]),
    )
    const venta = await armar(sesion.id)
    await pagar(venta.order!.id, 6474)
    expect(Number(await existencia(bolilloId))).toBeCloseTo(antes - 8, 3)
    expect(
      await prisma.inventoryMovement.count({ where: { inventory: { productId: bolilloId }, createdAt: { gte: new Date(vale.issuedAt) } } }),
    ).toBe(1)
    expect((await bitacora('AREA_TICKET_LINE_ADJUSTED', vale.id))[0].data).toMatchObject({ fromQuantity: 10, toQuantity: 8 })
  })

  it('repetir la misma cantidad (respuesta perdida) contesta lo mismo sin otra versión ni otra bitácora', async () => {
    const vale = await emitir([
      { productId: bolilloId, quantity: '10' },
      { productId: bolilloId, quantity: '2' },
    ])
    const sesion = await caja(vale)
    const uno = await fijar(sesion.id, vale, vale.lines[0], 8)
    const dos = await fijar(sesion.id, vale, vale.lines[0], 8)
    expect(dos.version).toBe(uno.version)
    expect(dos.tickets).toEqual(uno.tickets)
    expect(await bitacora('AREA_TICKET_LINE_ADJUSTED', vale.id)).toHaveLength(1)
  })

  it('doble toque en paralelo: un solo cambio', async () => {
    const vale = await emitir([
      { productId: bolilloId, quantity: '10' },
      { productId: bolilloId, quantity: '2' },
    ])
    const sesion = await caja(vale)
    await Promise.all([fijar(sesion.id, vale, vale.lines[0], 0), fijar(sesion.id, vale, vale.lines[0], 0)])
    expect(await enLaBase(vale.id)).toMatchObject({ total: '7.00', status: AreaTicketStatus.CLAIMED })
    expect(await bitacora('AREA_TICKET_LINE_ADJUSTED', vale.id)).toHaveLength(1)
  })

  it('🔴 deshacer regresa el renglón, su importe y su apartado exactos (receta con decimales y descuento)', async () => {
    const antes = Number(await queso())
    const vale = await emitir([
      { productId: dedalId, quantity: '10' }, // 10 × 0.333 g = 3.330 g
      { productId: bolilloId, quantity: '3', discountId: descuentoId },
      { productId: bolilloId },
    ])
    const original = await enLaBase(vale.id)
    const huella = (await prisma.areaTicket.findUniqueOrThrow({ where: { id: vale.id } })).pricingSnapshotHash
    const sesion = await caja(vale)

    await fijar(sesion.id, vale, vale.lines[0], 0)
    expect((await enLaBase(vale.id)).apartado).toContainEqual(['RELEASED', '0.000'])
    await fijar(sesion.id, vale, vale.lines[1], 0)
    await fijar(sesion.id, vale, vale.lines[0], 7)
    expect((await enLaBase(vale.id)).apartado).toContainEqual(['ACTIVE', '2.331'])
    await fijar(sesion.id, vale, vale.lines[1], 3)
    const alFinal = await fijar(sesion.id, vale, vale.lines[0], 10)

    expect({ ...(await enLaBase(vale.id)), status: original.status }).toEqual(original)
    expect((await prisma.areaTicket.findUniqueOrThrow({ where: { id: vale.id } })).pricingSnapshotHash).toBe(huella)
    expect(alFinal.tickets[0].discountAmount).toBe(vale.discountAmount)
    const venta = await armar(sesion.id)
    expect(venta.order!.total).toBe(vale.total)
    await pagar(venta.order!.id, Math.round(Number(vale.total) * 100))
    expect(Number(await queso())).toBeCloseTo(antes - 3.33, 3)
  })

  it('extras: cada pieza lleva sus extras en el importe y en el insumo', async () => {
    const antes = Number(await queso())
    const vale = await emitir([
      { productId: quesadillaId, quantity: '3', modifierIds: [extraQuesoId] }, // 3 × (40 + 5); 3 × (100 g + 10 g)
      { productId: bolilloId },
    ])
    expect(vale.lines[0]).toMatchObject({ total: '135.00', pieceTotal: '45.00' })
    const sesion = await caja(vale)
    const despues = await fijar(sesion.id, vale, vale.lines[0], 2)
    expect(despues.tickets[0].total).toBe('93.50')
    const venta = await armar(sesion.id)
    await pagar(venta.order!.id, 9350)
    expect(Number(await queso())).toBeCloseTo(antes - 220, 3)
  })

  it('por peso o con descuento sólo se quita entero; cantidades que no existen se rechazan y no cambian nada', async () => {
    const vale = await emitir([
      { productId: jamonId, weightKg: '0.500' },
      { productId: bolilloId, quantity: '4', discountId: descuentoId },
      { productId: bolilloId, quantity: '5' },
    ])
    expect(vale.lines[1].pieceTotal).toBeNull()
    const sesion = await caja(vale)
    const antes = await enLaBase(vale.id)
    await expect(fijar(sesion.id, vale, vale.lines[1], 2)).rejects.toMatchObject({
      statusCode: 409,
      code: 'AREA_TICKET_LINE_NOT_REDUCIBLE',
    })
    await expect(fijar(sesion.id, vale, vale.lines[0], 2)).rejects.toMatchObject({ statusCode: 400 })
    for (const mala of [6, -1, 1.5, Number.NaN, '3' as any, null as any]) {
      await expect(fijar(sesion.id, vale, vale.lines[2], mala)).rejects.toMatchObject({ statusCode: 400 })
    }
    await expect(fijar(sesion.id, vale, { id: 'no-existe' }, 0)).rejects.toMatchObject({ statusCode: 404 })
    expect(await enLaBase(vale.id)).toEqual(antes)
    expect(await bitacora('AREA_TICKET_LINE_ADJUSTED', vale.id)).toEqual([])
  })

  it('🔴 quitar el último producto vivo quita el vale: vuelve a emitido con lo que traía, y repetirlo no hace nada más', async () => {
    const vale = await emitir([
      { productId: bolilloId, quantity: '10' },
      { productId: bolilloId, quantity: '2' },
    ])
    const sesion = await caja(vale)
    await fijar(sesion.id, vale, vale.lines[1], 0)
    const vacia = await fijar(sesion.id, vale, vale.lines[0], 0)
    const otraVez = await fijar(sesion.id, vale, vale.lines[0], 0)

    expect(vacia.tickets).toEqual([])
    expect(otraVez.version).toBe(vacia.version)
    expect(await enLaBase(vale.id)).toMatchObject({ status: AreaTicketStatus.ISSUED, total: '35.00' })
    expect(await bitacora('AREA_TICKET_REMOVED_FROM_SALE', vale.id)).toHaveLength(1)
    expect((await bitacora('AREA_TICKET_REMOVED_FROM_SALE', vale.id))[0]).toMatchObject({
      staffId,
      data: expect.objectContaining({ code: vale.code, total: '35.00' }),
    })
  })

  it('🔴 r1 H1: «dejar 8» sobre un vale que ya no está en la venta nunca contesta «listo»', async () => {
    const vale = await emitir([{ productId: bolilloId, quantity: '10' }, { productId: bolilloId }])
    const sesion = await caja(vale)
    await removeTicketFromCheckout(venueId, sesion.id, vale.id, base())
    await expect(fijar(sesion.id, vale, vale.lines[0], 8)).rejects.toMatchObject({ statusCode: 409, code: 'AREA_TICKET_NOT_IN_CHECKOUT' })
    // r2 B1: quitar UNO tampoco: contestar «listo» sacaría de la cuenta el otro sin que la cajera lo pidiera.
    await expect(fijar(sesion.id, vale, vale.lines[0], 0)).rejects.toMatchObject({ statusCode: 409, code: 'AREA_TICKET_NOT_IN_CHECKOUT' })
    const otra = await caja(vale)
    await expect(fijar(sesion.id, vale, vale.lines[0], 0)).rejects.toMatchObject({ statusCode: 409, code: 'AREA_TICKET_NOT_IN_CHECKOUT' })
    expect(otra.tickets[0].total).toBe('38.50')
  })

  it('quitar los dos de un vale de dos a la vez: uno queda en cero y el otro suelta el vale, nunca un vale vacío en la venta', async () => {
    const vale = await emitir([
      { productId: bolilloId, quantity: '10' },
      { productId: bolilloId, quantity: '2' },
    ])
    const sesion = await caja(vale)
    await Promise.all([fijar(sesion.id, vale, vale.lines[0], 0), fijar(sesion.id, vale, vale.lines[1], 0)])
    const { status, renglones } = await enLaBase(vale.id)
    expect(status).toBe(AreaTicketStatus.ISSUED)
    expect(renglones.filter(r => r[1] === 0)).toHaveLength(1)
  })

  it('quitar el vale completo queda en la bitácora una sola vez', async () => {
    const vale = await emitir([{ productId: bolilloId, quantity: '4' }])
    const sesion = await caja(vale)
    await removeTicketFromCheckout(venueId, sesion.id, vale.id, base())
    await removeTicketFromCheckout(venueId, sesion.id, vale.id, base())
    const filas = await bitacora('AREA_TICKET_REMOVED_FROM_SALE', vale.id)
    expect(filas).toHaveLength(1)
    expect(filas[0]).toMatchObject({ staffId, data: expect.objectContaining({ code: vale.code, total: '14.00' }) })
  })

  it('🔴 salir del cobro y volver a escanear trae el vale sin lo quitado; la cuenta cancelada no cambia', async () => {
    const vale = await emitir([
      { productId: bolilloId, quantity: '10' },
      { productId: jamonId, weightKg: '0.224' },
    ])
    const primera = await caja(vale)
    await fijar(primera.id, vale, vale.lines[1], 0)
    const vieja = await armar(primera.id)
    await cancelAreaTicketCheckout(venueId, primera.id, base())

    const segunda = await caja(vale)
    expect(segunda.tickets[0].lines.map((l: any) => [l.id, l.quantity])).toEqual([[vale.lines[0].id, '10.000']])
    await fijar(segunda.id, vale, vale.lines[0], 6)
    const nueva = await armar(segunda.id)

    expect(nueva.order!.total).toBe('21.00')
    const canceladas = await prisma.orderItem.findMany({ where: { orderId: vieja.order!.id }, take: 5 })
    expect(canceladas.map(i => [i.quantity, i.total.toFixed(2), i.areaTicketLineId])).toEqual([[10, '35.00', null]])
  })

  it('🔴 un vale ya armado y soltado, y luego sin uno de sus productos, se vuelve a cobrar', async () => {
    const vale = await emitir([
      { productId: bolilloId, quantity: '10' },
      { productId: bolilloId, quantity: '2' },
    ])
    const primera = await caja(vale)
    const vieja = await armar(primera.id)
    await cancelAreaTicketCheckout(venueId, primera.id, base())
    const segunda = await caja(vale)
    await fijar(segunda.id, vale, vale.lines[0], 0)
    const nueva = await armar(segunda.id)
    expect(nueva.order!.total).toBe('7.00')
    // La cuenta cancelada suelta también el renglón que se quitó: si no, seguiría ligado a un vale que ya cobró otra venta.
    expect(await prisma.orderItem.count({ where: { orderId: vieja.order!.id, areaTicketLineId: { not: null } } })).toBe(0)
    expect((await pagar(nueva.order!.id, 700)).status).toBe('COMPLETED')
  })

  it('con el cobro ya armado no se cambia; con la sesión vencida tampoco', async () => {
    const vale = await emitir([{ productId: bolilloId, quantity: '10' }, { productId: bolilloId }])
    const sesion = await caja(vale)
    await armar(sesion.id)
    await expect(fijar(sesion.id, vale, vale.lines[0], 8)).rejects.toMatchObject({ statusCode: 409, code: 'CHECKOUT_SESSION_FROZEN' })

    const otro = await emitir([{ productId: bolilloId, quantity: '10' }, { productId: bolilloId }])
    const vencida = await caja(otro)
    await prisma.areaTicketCheckoutSession.update({ where: { id: vencida.id }, data: { expiresAt: new Date(Date.now() - 1000) } })
    const antes = await enLaBase(otro.id)
    await expect(fijar(vencida.id, otro, otro.lines[0], 8)).rejects.toMatchObject({ statusCode: 409, code: 'CHECKOUT_SESSION_STALE' })
    expect(await enLaBase(otro.id)).toEqual(antes)

    // r2 N1: al pasar la edad máxima el latido la deja en EXPIRED; no es «un cobro que ya empezó».
    await prisma.areaTicketCheckoutSession.update({ where: { id: vencida.id }, data: { createdAt: new Date(Date.now() - 60 * 60_000) } })
    await heartbeatAreaTicketCheckout(venueId, vencida.id, base()).catch(() => undefined)
    expect((await prisma.areaTicketCheckoutSession.findUniqueOrThrow({ where: { id: vencida.id } })).status).toBe('EXPIRED')
    await expect(fijar(vencida.id, otro, otro.lines[0], 8)).rejects.toMatchObject({ statusCode: 409, code: 'CHECKOUT_SESSION_STALE' })
    // Quitar el vale completo dice lo mismo: vencida o cancelada se vuelve a escanear; con el cobro armado, no.
    await expect(removeTicketFromCheckout(venueId, vencida.id, otro.id, base())).rejects.toMatchObject({ code: 'CHECKOUT_SESSION_STALE' })
    await expect(removeTicketFromCheckout(venueId, sesion.id, vale.id, base())).rejects.toMatchObject({ code: 'CHECKOUT_SESSION_FROZEN' })
  })

  it('un latido a la vez no pierde el cambio', async () => {
    const vale = await emitir([{ productId: bolilloId, quantity: '10' }, { productId: bolilloId }])
    const sesion = await caja(vale)
    const [cambio] = await Promise.allSettled([
      fijar(sesion.id, vale, vale.lines[0], 8),
      heartbeatAreaTicketCheckout(venueId, sesion.id, base()),
    ])
    expect(cambio.status).toBe('fulfilled')
    const alDia = await heartbeatAreaTicketCheckout(venueId, sesion.id, base())
    expect(alDia.tickets[0].total).toBe('31.50')
  })

  it('una huella que no cuadra no se da por buena al cambiar el renglón', async () => {
    const vale = await emitir([{ productId: bolilloId, quantity: '10' }, { productId: bolilloId }])
    const sesion = await caja(vale)
    await prisma.areaTicketLine.update({ where: { id: vale.lines[0].id }, data: { unitPrice: new Prisma.Decimal('1.00') } })
    await expect(fijar(sesion.id, vale, vale.lines[1], 0)).rejects.toMatchObject({ code: 'AREA_TICKET_SNAPSHOT_MISMATCH' })
  })

  it('el área repite la emisión con la misma llave después del cambio: el mismo vale, con lo que quedó', async () => {
    const llaveDeEmision = llave('emitir')
    const pedidos = [{ productId: bolilloId, quantity: '10' }, { productId: bolilloId }]
    const renglones = [llave('r'), llave('r')]
    const vale = await emitir(pedidos, llaveDeEmision, renglones)
    const sesion = await caja(vale)
    await fijar(sesion.id, vale, vale.lines[0], 8)
    await fijar(sesion.id, vale, vale.lines[1], 0)
    const otraVez = await emitir(pedidos, llaveDeEmision, renglones)
    expect([otraVez.id, otraVez.total]).toEqual([vale.id, '28.00'])
    await expect(emitir([{ productId: bolilloId, quantity: '8' }, pedidos[1]], llaveDeEmision, renglones)).rejects.toMatchObject({
      code: 'AREA_TICKET_IDEMPOTENCY_CONFLICT',
    })
  })

  it('carrito mixto con dos vales: sólo cambia el vale tocado', async () => {
    const uno = await emitir([{ productId: bolilloId, quantity: '10' }, { productId: bolilloId }])
    const dos = await emitir([{ productId: jamonId, weightKg: '0.224' }])
    const sesion = await caja(uno, dos)
    const despues = await fijar(sesion.id, uno, uno.lines[1], 0)
    expect(despues.tickets.map((t: any) => t.total)).toEqual(['35.00', '36.74'])
    const venta = await armar(sesion.id, { normalItems: [{ productId: bolilloId, quantity: 2, discountId: descuentoId }] })
    expect(venta.order!.total).toBe('78.04') // 35.00 + 36.74 + 7.00 − 0.70
  })

  it('sin apartado (NONE) también descuenta sólo lo que quedó', async () => {
    await prisma.venueAreaTicketSettings.update({ where: { venueId }, data: { inventoryReservationMode: 'NONE' } })
    try {
      const antes = Number(await existencia(bolilloId))
      const vale = await emitir([
        { productId: bolilloId, quantity: '10' },
        { productId: bolilloId, quantity: '3' },
      ])
      const sesion = await caja(vale)
      await fijar(sesion.id, vale, vale.lines[0], 8)
      await fijar(sesion.id, vale, vale.lines[1], 0)
      const venta = await armar(sesion.id)
      await pagar(venta.order!.id, 2800)
      expect(Number(await existencia(bolilloId))).toBeCloseTo(antes - 8, 3)
    } finally {
      await prisma.venueAreaTicketSettings.update({ where: { venueId }, data: { inventoryReservationMode: 'HOLD_AVAILABLE_STOCK' } })
    }
  })

  it('la venta que se cierra con un pago manual descuenta 8 una vez y no deja apartado vivo', async () => {
    const antes = Number(await existencia(bolilloId))
    const vale = await emitir([
      { productId: bolilloId, quantity: '10' },
      { productId: bolilloId, quantity: '3' },
    ])
    const sesion = await caja(vale)
    await fijar(sesion.id, vale, vale.lines[0], 8)
    await fijar(sesion.id, vale, vale.lines[1], 0)
    const venta = await armar(sesion.id)
    await createManualPayment(venueId, staffId, {
      orderId: venta.order!.id,
      amount: '28.00',
      tipAmount: '0',
      method: PaymentMethod.CASH,
      source: PaymentSource.POS,
    })
    expect(Number(await existencia(bolilloId))).toBeCloseTo(antes - 8, 3)
    expect((await enLaBase(vale.id)).apartado.every(([estado]) => estado === 'RELEASED')).toBe(true)
  })

  it('cancelar desde el área un vale con un renglón quitado suelta lo que seguía apartado, una vez', async () => {
    const vale = await emitir([
      { productId: bolilloId, quantity: '10' },
      { productId: bolilloId, quantity: '3' },
    ])
    const sesion = await caja(vale)
    await fijar(sesion.id, vale, vale.lines[0], 8)
    await fijar(sesion.id, vale, vale.lines[1], 0)
    await removeTicketFromCheckout(venueId, sesion.id, vale.id, base())
    const cancelado = await cancelAreaTicket(venueId, vale.id, { ...base(), reason: 'Prueba' })
    expect(cancelado.status).toBe(AreaTicketStatus.CANCELLED)
    expect((await enLaBase(vale.id)).apartado.every(([estado]) => estado === 'RELEASED')).toBe(true)
  })

  describe('armar la venta revisa lo que trae la pantalla (r1 H2)', () => {
    const pantalla = (sesion: any) =>
      sesion.tickets.flatMap((t: any) =>
        t.lines.map((l: any) => ({
          lineId: l.id,
          totalCents: Math.round(Number(l.total) * 100),
          discountCents: Math.round(Number(l.discountAmount) * 100),
        })),
      )

    it('🔴 si la pantalla trae otra cosa, no arma nada; con lo puesto al día arma sin volver a escanear', async () => {
      const vale = await emitir([
        { productId: bolilloId, quantity: '10' },
        { productId: bolilloId, quantity: '2', discountId: descuentoId },
      ])
      const enPantalla = await caja(vale)
      const alDia = await fijar(enPantalla.id, vale, vale.lines[0], 8) // la respuesta se perdió: la caja sigue en 10
      const armado = { ...base(), source: 'AVOQADO_ANDROID' as const }
      await expect(
        materializeAreaTicketCheckout(venueId, enPantalla.id, { ...armado, expectedAreaTicketLines: pantalla(enPantalla) }),
      ).rejects.toMatchObject({ statusCode: 409, code: 'CHECKOUT_TICKETS_CHANGED' })
      expect((await prisma.areaTicketCheckoutSession.findUniqueOrThrow({ where: { id: enPantalla.id } })).status).toBe('OPEN')

      const venta = await armar(enPantalla.id, { expectedAreaTicketLines: pantalla(alDia).reverse() })
      expect(venta.order!.total).toBe('34.30') // 28.00 + 7.00 − 0.70
    })

    it('un renglón de más, de menos o mal formado no arma; sin el campo (app vieja) arma como hoy', async () => {
      const vale = await emitir([{ productId: bolilloId, quantity: '10' }, { productId: bolilloId }])
      const sesion = await caja(vale)
      const buena = pantalla(sesion)
      for (const mala of [[], buena.slice(1), [...buena, buena[0]], [{ ...buena[0], totalCents: '3500' }, buena[1]], 'x', [null, null]]) {
        await expect(armar(sesion.id, { expectedAreaTicketLines: mala })).rejects.toMatchObject({ code: 'CHECKOUT_TICKETS_CHANGED' })
      }
      expect((await armar(sesion.id)).order!.total).toBe('38.50')
    })

    it('si a la venta ya no le quedan vales y la pantalla los tiene, dice que cambiaron', async () => {
      const vale = await emitir([{ productId: bolilloId, quantity: '10' }])
      const enPantalla = await caja(vale)
      await removeTicketFromCheckout(venueId, enPantalla.id, vale.id, base())
      await expect(armar(enPantalla.id, { expectedAreaTicketLines: pantalla(enPantalla) })).rejects.toMatchObject({
        code: 'CHECKOUT_TICKETS_CHANGED',
      })
    })

    it('la respuesta perdida del armado se repite con la misma llave y devuelve la misma venta', async () => {
      const vale = await emitir([{ productId: bolilloId, quantity: '10' }, { productId: bolilloId }])
      const sesion = await caja(vale)
      const peticion = { ...base(), source: 'AVOQADO_ANDROID' as const, expectedAreaTicketLines: pantalla(sesion) }
      const una = await materializeAreaTicketCheckout(venueId, sesion.id, peticion)
      const dos = await materializeAreaTicketCheckout(venueId, sesion.id, peticion)
      expect(dos.order!.id).toBe(una.order!.id)
    })
  })

  it('el panel de entregas pendientes sólo enseña lo que se cobró', async () => {
    const vale = await emitir([
      { productId: bolilloId, quantity: '10' },
      { productId: jamonId, weightKg: '0.224' },
    ])
    const sesion = await caja(vale)
    await fijar(sesion.id, vale, vale.lines[1], 0)
    const venta = await armar(sesion.id)
    await pagar(venta.order!.id, 3500)
    const { pendingDelivery } = await getOperations(venueId)
    const pendiente = pendingDelivery.find(t => t.id === vale.id)!
    expect(pendiente.lines.map(l => l.productNameSnapshot)).toEqual(['Bolillo'])
  })
})
