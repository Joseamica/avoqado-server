import { randomUUID } from 'crypto'
import { Prisma, type Order, type PaymentMethod } from '@prisma/client'
import { processWebhook } from '@/services/b4bit/b4bit.service'
import { settleCustomerBalance } from '@/services/dashboard/customer.dashboard.service'
import { createManualPayment } from '@/services/dashboard/manualPayment.service'
import {
  cancelarCuentaSinCobrar,
  deleteOrder,
  exigirCuentaCancelable,
  settleOrder,
  updateOrder,
} from '@/services/dashboard/order.dashboard.service'
import { encryptGiftCardCode, generateGiftCardCode, generateOpaqueToken, hashGiftCardCode } from '@/services/giftCards/giftCardCode'
import { compOrderItem, compWholeOrder } from '@/services/mobile/comp-item.mobile.service'
import { redeemPointsToOrder } from '@/services/mobile/loyalty.mobile.service'
import {
  applyOrderDiscount,
  cancelOrder,
  mergeOrders,
  payCashOrder,
  payGiftCardBalanceOnOrder,
  removeOrderDiscount,
  returnGiftBalanceAndCancelOrder,
  splitOrderBySeat,
  splitOrderItems,
  updateOrderDetails,
} from '@/services/mobile/order.mobile.service'
import { applyServiceCharge, removeServiceCharge } from '@/services/mobile/service-charge.mobile.service'
import { processIntents, type SyncIntentInput } from '@/services/mobile/sync.mobile.service'
import { moduleService } from '@/services/modules/module.service'
import { applyPromotionToOrder, removePromotionFromOrder } from '@/services/promotions/promotion.service'
import {
  applyAutomaticDiscounts,
  applyCouponCode,
  applyManualDiscount,
  applyPredefinedDiscount,
  removeDiscount,
} from '@/services/tpv/discount.tpv.service'
import {
  addItemsToOrder,
  addSerializedItemToOrder,
  applyDiscount,
  compItems,
  removeOrderItem,
  updateGuestInfo,
  voidItems,
} from '@/services/tpv/order.tpv.service'
import { recordOrderPayment } from '@/services/tpv/payment.tpv.service'
import { assignOrderWaiter, moveOrderToTable } from '@/services/tpv/table.tpv.service'
import { redeemStampReward } from '@/services/wallet/redeemStampReward.service'
import { crearEncargo } from '@/services/workOrders/borrador.service'
import prisma from '@/utils/prismaClient'
import { alta, cuentaDeEncargo, escenarioDeEncargos } from '../../__helpers__/encargos'
import { crearNegocioDePrueba, limpiarNegocioDePrueba } from '../giftCards/sembrarTarjetasDeRegalo'

jest.mock('@/communication/sockets/managers/socketManager', () => {
  const sm = { getServer: jest.fn(), getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn(), broadcastToUser: jest.fn() }
  return { __esModule: true, default: sm, socketManager: sm }
})
jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn(), broadcastToUser: jest.fn() },
}))
jest.mock('@/services/alerts/opsAlert.service', () => ({ sendOpsAlert: jest.fn() }))
jest.mock('@/services/dashboard/receipt.dashboard.service', () => ({ generateAndStoreReceipt: jest.fn().mockResolvedValue(undefined) }))
jest.mock('@/services/tpv/digitalReceipt.tpv.service', () => ({ generateDigitalReceipt: jest.fn().mockResolvedValue(null) }))
jest.mock('@/services/wallet/notifyPassUpdated.service', () => ({ notifyCustomerPassUpdated: jest.fn(async () => ({ notified: 0 })) }))
// La bitácora que se escribe sin esperarla no llega tarde a la limpieza.
jest.mock('@/services/dashboard/activity-log.service', () => ({
  ...jest.requireActual('@/services/dashboard/activity-log.service'),
  logAction: jest.fn(async () => undefined),
}))

/**
 * Encargos, bloque 1a-2: la cuenta de un encargo sólo se cambia, se cancela y se liquida en Encargos. Una fila por cada puerta de otra
 * pantalla, contra Postgres; y lo que NO se frena, el dinero que ya entró.
 */
describe('Encargos: su cuenta no se cambia por fuera', () => {
  const { sucursal, persona, cliente, limpiar } = escenarioDeEncargos()
  const CAMBIAR = '400 WORK_ORDER_ACCOUNT: Esta cuenta es de un encargo: se cambia en Encargos.'
  const LIQUIDAR = '400 WORK_ORDER_ACCOUNT: Se cobra en Encargos, con su forma de pago.'
  let v = ''
  let staffId = ''
  let otroMesero = ''
  let membresia = ''
  let producto = ''
  let servicio = ''
  const catalogo = { diez: '', regala: '', cupon: `DIEZ-${randomUUID()}`.toUpperCase() }

  const encargo = async (customerId?: string) => {
    const { id } = await crearEncargo(v, alta(customerId ?? (await cliente(v))), { staffId, verCostos: false, verLiga: false })
    return prisma.workOrder.findUniqueOrThrow({ where: { id } })
  }
  const hoy = () => new Date()
  /** De $100, con $40 abonados. */
  const enCurso = async () => cuentaDeEncargo(await encargo(), { total: 100, abonos: [{ importe: 40, cuando: hoy() }] })
  const pagada = async () => cuentaDeEncargo(await encargo(), { total: 100, abonos: [{ importe: 100, cuando: hoy() }], pagadaEn: hoy() })
  /** La misma cuenta de $100, sin encargo ni abonos. */
  const normal = (cambios: Partial<Prisma.OrderUncheckedCreateInput> = {}) =>
    prisma.order.create({
      data: {
        venueId: v,
        orderNumber: `ITEST-${randomUUID()}`,
        source: 'DASHBOARD_MANUAL',
        type: 'MANUAL_ENTRY',
        status: 'CONFIRMED',
        contratoDePrecio: 'IVA_INCLUIDO',
        subtotal: 100,
        taxAmount: 0,
        total: 100,
        remainingBalance: 100,
        items: { create: [50, 50].map(p => ({ productName: 'Pieza', quantity: 1, unitPrice: p, total: p, taxAmount: 0 })) },
        ...cambios,
      },
    })

  type Caso = { orderId: string; renglones: string[]; version: number; /** Otra cuenta, normal. */ otra: string }
  const caso = async ({ id: orderId, version }: Order): Promise<Caso> => ({
    orderId,
    version,
    renglones: (await prisma.orderItem.findMany({ where: { orderId }, orderBy: { id: 'asc' } })).map(i => i.id),
    otra: (await normal()).id,
  })
  /** Todo lo que cualquiera de esas puertas podría mover en la cuenta. */
  const foto = (...ids: string[]) =>
    prisma.order.findMany({
      where: { id: { in: ids } },
      orderBy: { id: 'asc' },
      include: {
        items: { orderBy: { id: 'asc' } },
        payments: { orderBy: { id: 'asc' } },
        orderDiscounts: true,
        serviceCharges: true,
        promotions: true,
        orderCustomers: true,
      },
    })
  /** `OK`, o por qué no se hizo: en la excepción, en la cola o en la respuesta de la terminal (`success: false`). */
  const desenlace = (p: Promise<unknown>) =>
    p.then(
      r => {
        if (typeof r === 'string') return r
        const { success, error } = (r ?? {}) as { success?: boolean; error?: string }
        return success === false ? `NO: ${error}` : 'OK'
      },
      (e: { statusCode?: number; code?: string; message: string }) => `${e.statusCode} ${e.code}: ${e.message}`,
    )
  const porLaCola = async (type: SyncIntentInput['type'], payload: Record<string, unknown>) => {
    const [ack] = await processIntents({
      venueId: v,
      staffId,
      deviceId: randomUUID(),
      intents: [{ id: randomUUID(), type, payload }],
      authorizeIntent: () => true,
    })
    return ack.status === 'REJECTED' ? `400 ${ack.errorCode}: ${ack.message}` : 'OK'
  }
  const conSerie = async (c: Caso) => {
    const prendido = jest.spyOn(moduleService, 'isModuleEnabled').mockResolvedValue(true)
    try {
      const { id: categoryId } = await prisma.itemCategory.upsert({
        where: { venueId_name: { venueId: v, name: 'Con serie' } },
        create: { venueId: v, name: 'Con serie' },
        update: {},
      })
      return await addSerializedItemToOrder(v, c.orderId, { serialNumber: randomUUID(), categoryId, price: 50 }, c.version, staffId)
    } finally {
      prendido.mockRestore()
    }
  }
  const enUnaMesa = async (orderId: string) => {
    const number = randomUUID().slice(0, 8)
    const { id } = await prisma.table.create({ data: { venueId: v, number, capacity: 4, qrCode: randomUUID() } })
    return moveOrderToTable(v, orderId, id)
  }
  const manual = (value: number) => ({ type: 'FIXED_AMOUNT' as const, value, name: 'Descuento manual', llave: randomUUID() })

  beforeAll(async () => {
    v = await sucursal()
    staffId = await persona(v)
    otroMesero = await persona(v)
    membresia = (await prisma.staffVenue.findFirstOrThrow({ where: { venueId: v, staffId } })).id
    // Las cuentas de la cola piden un plan de pago.
    await prisma.venue.update({ where: { id: v }, data: { seatCapExempt: true } })
    const { id: categoryId } = await prisma.menuCategory.create({ data: { venueId: v, name: 'Barra', slug: randomUUID() } })
    producto = (await prisma.product.create({ data: { venueId: v, categoryId, sku: randomUUID(), name: 'Café', price: 50 } })).id
    servicio = (await prisma.serviceCharge.create({ data: { venueId: v, name: 'Servicio', type: 'PERCENTAGE', value: 10 } })).id
    const descuento = async (data: Pick<Prisma.DiscountUncheckedCreateInput, 'type' | 'value' | 'couponCodes'>) =>
      (await prisma.discount.create({ data: { venueId: v, name: randomUUID(), scope: 'ORDER', ...data } })).id
    catalogo.diez = await descuento({ type: 'PERCENTAGE', value: 10 })
    await descuento({ type: 'PERCENTAGE', value: 10, couponCodes: { create: { code: catalogo.cupon } } })
    catalogo.regala = await descuento({ type: 'COMP', value: 100 })
  })
  afterAll(async () => {
    await limpiarNegocioDePrueba(v)
    await limpiar()
  })

  /** La puerta, qué hace, con qué contesta hoy a una cuenta normal, y a la de un encargo si no es `CAMBIAR`. */
  const PUERTAS: Array<
    [nombre: string, corre: (c: Caso) => Promise<unknown>, normal: string, encargo?: { enCurso: string; pagada: string }]
  > = [
    // El panel.
    ['editar: cambiar quién atendió', c => updateOrder(v, c.orderId, { servedById: otroMesero }), 'OK'],
    ['editar: el formulario, que reenvía la fecha', c => updateOrder(v, c.orderId, { createdAt: '2026-12-01T18:30' } as never), 'OK'],
    ['editar: ponerla cancelada', c => updateOrder(v, c.orderId, { status: 'CANCELLED' }, { staffId }), 'OK'],
    ['borrar', c => deleteOrder(v, c.orderId, staffId), 'OK'],
    ['«Cancelar orden»', c => cancelarCuentaSinCobrar(v, c.orderId, 'x', staffId), 'OK'],
    ['«Cancelar orden»: lo que revisa el asistente antes de preguntar', c => exigirCuentaCancelable(v, c.orderId), 'OK'],
    ['«Liquidar»', c => settleOrder(v, c.orderId, undefined, staffId), 'OK', { enCurso: LIQUIDAR, pagada: LIQUIDAR }],
    // El POS.
    ['cancelar en la caja', c => cancelOrder(v, c.orderId, 'x', staffId), 'OK'],
    [
      '«Regresar el saldo y cancelar»',
      c => returnGiftBalanceAndCancelOrder(v, c.orderId, { staffId, operationKey: randomUUID() }),
      '409 GIFT_CARD_TENDER_NOT_ALLOWED: Sólo se regresa el saldo y se cancela una cuenta cuyos únicos pagos son con tarjeta de regalo.',
    ],
    ['detalles: el nombre', c => updateOrderDetails(v, c.orderId, { name: 'Otro' }), 'OK'],
    ['detalles: los comensales', c => updateOrderDetails(v, c.orderId, { covers: 6 }), 'OK'],
    ['asignarla a otro mesero', c => assignOrderWaiter(v, c.orderId, otroMesero), 'OK'],
    // Pagada ya no se mueve ninguna: ese rechazo es de antes y va primero.
    [
      'ponerla en una mesa',
      c => enUnaMesa(c.orderId),
      'OK',
      { enCurso: CAMBIAR, pagada: '400 undefined: La cuenta ya está cerrada — no se puede mover' },
    ],
    ['un descuento del catálogo', c => applyOrderDiscount(v, c.orderId, catalogo.diez, staffId), 'OK'],
    ['un descuento a mano', c => applyOrderDiscount(v, c.orderId, manual(15), staffId), 'OK'],
    ['la cortesía del catálogo', c => applyOrderDiscount(v, c.orderId, catalogo.regala, staffId, true), 'OK'],
    ['quitar un descuento', c => removeOrderDiscount(v, c.orderId, 'x', staffId), '404 undefined: Descuento no aplicado a esta orden'],
    ['regalar un renglón', c => compOrderItem({ venueId: v, orderId: c.orderId, itemId: c.renglones[0], reason: 'x', staffId }), 'OK'],
    ['regalar la cuenta', c => compWholeOrder({ venueId: v, orderId: c.orderId, reason: 'x', staffId }), 'OK'],
    ['el cobro por servicio', c => applyServiceCharge(v, c.orderId, servicio, staffId), 'OK'],
    ['quitar el cobro por servicio', c => removeServiceCharge(v, c.orderId, 'x', staffId), '404 undefined: Cobro no aplicado a esta orden'],
    [
      'canjear puntos',
      c => redeemPointsToOrder(v, c.orderId, 'x', 10, staffId),
      '400 undefined: Este cliente no está en esta cuenta: agrégalo a la cuenta antes de canjear sus puntos.',
    ],
    [
      'canjear un premio',
      c => redeemStampReward(v, c.orderId, 'x', { origen: { tipo: 'PANEL' }, staffId }),
      '400 undefined: La cuenta debe estar vinculada al cliente dueño del premio.',
    ],
    [
      'agregar una promoción',
      c =>
        applyPromotionToOrder({
          venueId: v,
          orderId: c.orderId,
          promotionId: 'x',
          instanceId: randomUUID(),
          selections: [],
          soldAt: hoy(),
        }),
      '404 undefined: No encontramos esa promoción en esta sucursal.',
    ],
    [
      'quitar una promoción',
      c => removePromotionFromOrder({ venueId: v, orderId: c.orderId, orderPromotionId: 'x' }),
      '404 undefined: No encontramos esa promoción en la cuenta.',
    ],
    ['separar un renglón', c => splitOrderItems(v, c.orderId, [c.renglones[0]], staffId), 'OK'],
    [
      'separar por asiento',
      c => splitOrderBySeat(v, c.orderId, staffId),
      '400 undefined: Se necesitan al menos dos asientos con productos para dividir por puesto',
    ],
    ['juntarle otra cuenta', c => mergeOrders(v, c.orderId, c.otra, staffId), 'OK'],
    ['juntarla en otra cuenta', c => mergeOrders(v, c.otra, c.orderId, staffId), 'OK'],
    // La terminal.
    ['agregar una ronda', c => addItemsToOrder(v, c.orderId, [{ productId: producto, quantity: 1 }], c.version, true), 'OK'],
    ['mandar el carrito completo', c => addItemsToOrder(v, c.orderId, [{ productId: producto, quantity: 3 }], c.version), 'OK'],
    ['agregar un artículo con número de serie', conSerie, 'OK'],
    ['quitar un renglón', c => removeOrderItem(v, c.orderId, c.renglones[0], c.version), 'OK'],
    [
      'anular un renglón',
      c => voidItems(v, c.orderId, { itemIds: [c.renglones[0]], reason: 'x', staffId, expectedVersion: c.version }),
      'OK',
    ],
    ['anular todos', c => voidItems(v, c.orderId, { itemIds: c.renglones, reason: 'x', staffId, expectedVersion: c.version }), 'OK'],
    ['regalar la cuenta en la terminal', c => compItems(v, c.orderId, { itemIds: [], reason: 'x', staffId, performedBy: staffId }), 'OK'],
    [
      'un descuento libre en la terminal',
      c => applyDiscount(v, c.orderId, { type: 'PERCENTAGE', value: 10, expectedVersion: c.version, staffId, performedBy: staffId }),
      'OK',
    ],
    ['el del catálogo en la terminal', c => applyPredefinedDiscount(v, c.orderId, catalogo.diez, membresia), 'OK'],
    ['uno a mano en la terminal', c => applyManualDiscount(v, c.orderId, 'PERCENTAGE', 25, 'x', membresia), 'OK'],
    ['un cupón', c => applyCouponCode(v, c.orderId, catalogo.cupon, membresia), 'OK'],
    ['los descuentos automáticos', c => applyAutomaticDiscounts(v, c.orderId, membresia), 'OK'],
    ['quitar un descuento en la terminal', c => removeDiscount(v, c.orderId, 'x', staffId), 'NO: Ese descuento ya no está en la cuenta'],
    ['los datos del invitado', c => updateGuestInfo(v, c.orderId, { covers: 3, customerName: 'Otro' }), 'OK'],
    // La cola sin red: el rechazo es definitivo, con su texto.
    ['la cola: una ronda', c => porLaCola('ADD_ITEMS', { orderId: c.orderId, items: [{ productId: producto, quantity: 1 }] }), 'OK'],
    ['la cola: cancelar', c => porLaCola('CANCEL_ORDER', { orderId: c.orderId, reason: 'x' }), 'OK'],
    ['la cola: el nombre', c => porLaCola('UPDATE_DETAILS', { orderId: c.orderId, name: 'Otro' }), 'OK'],
  ]

  describe.each(PUERTAS)('%s', (_nombre, corre, contesta, encargada = { enCurso: CAMBIAR, pagada: CAMBIAR }) => {
    it.each([
      ['en curso', enCurso, encargada.enCurso],
      ['ya pagada', pagada, encargada.pagada],
    ])('🔴 la de un encargo, %s: 400 con su texto y nada cambia', async (_estado, cuenta, rechazo) => {
      const c = await caso(await cuenta())
      const antes = await foto(c.orderId, c.otra)
      expect(await desenlace(corre(c))).toBe(rechazo)
      expect(await foto(c.orderId, c.otra)).toEqual(antes)
    })

    it('una cuenta normal: como siempre', async () => {
      expect(await desenlace(corre(await caso(await normal())))).toBe(contesta)
    })
  })

  describe('«Liquidar todo»', () => {
    /** Un cliente que debe una cuenta normal de $100 y $60 de un encargo entregado. */
    const debeDos = async () => {
      const customerId = await cliente(v)
      const deEncargo = await cuentaDeEncargo(await encargo(customerId), {
        total: 100,
        abonos: [{ importe: 40, cuando: hoy() }],
        fiada: true,
      })
      const fiada = await normal({ customerId, payLater: true, orderCustomers: { create: { customerId, isPrimary: true } } })
      return { customerId, fiada: fiada.id, deEncargo: deEncargo.id }
    }
    const soloLaNormal = { settledOrderCount: 1, settledAmount: 100, message: expect.stringContaining('100') }

    it('🔴 cobra la normal, se salta la del encargo y no la suma', async () => {
      const { customerId, fiada, deEncargo } = await debeDos()
      const antes = await foto(deEncargo)
      expect(await settleCustomerBalance(v, customerId, undefined, staffId)).toEqual(soloLaNormal)
      expect(await foto(deEncargo)).toEqual(antes)
      expect(await foto(fiada)).toMatchObject([{ paymentStatus: 'PAID', payments: [{ method: 'CASH' }] }])
    })

    it('🔴 tampoco si la lista trae la del encargo: con el candado puesto se vuelve a mirar', async () => {
      const { customerId, deEncargo } = await debeDos()
      const antes = await foto(deEncargo)
      const lista = await prisma.customer.findFirstOrThrow({
        where: { id: customerId },
        include: { orderAssociations: { include: { order: true } } },
      })
      expect(lista.orderAssociations).toHaveLength(2)
      const lectura = jest.spyOn(prisma.customer, 'findFirst').mockResolvedValueOnce(lista)
      try {
        expect(await settleCustomerBalance(v, customerId, undefined, staffId)).toEqual(soloLaNormal)
      } finally {
        lectura.mockRestore()
      }
      expect(await foto(deEncargo)).toEqual(antes)
    })
  })

  it('🔴 abonado con tarjeta de regalo: el saldo se cobra, y «Regresar el saldo y cancelar» no lo cancela', async () => {
    // Negocio aparte: la libreta de las tarjetas es de sólo inserción y el suyo ya no se puede borrar.
    const suyo = await crearNegocioDePrueba('encargo-con-saldo')
    const { venueId } = suyo
    try {
      const customerId = await cliente(venueId)
      const deRegalo = await prisma.workOrder.create({
        data: {
          venueId,
          customerId,
          number: 1,
          customerName: 'Cliente',
          altaKey: randomUUID(),
          publicToken: randomUUID(),
          ivaTratamiento: 'IVA_16',
        },
      })
      const { id } = await cuentaDeEncargo(deRegalo, { total: 100 })
      await payGiftCardBalanceOnOrder(venueId, id, {
        amount: new Prisma.Decimal(60),
        tip: new Prisma.Decimal(0),
        staffId: suyo.staffId,
        deviceId: null,
        idempotencyKey: randomUUID(),
        proof: { kind: 'CODE', code: await tarjetaDeRegalo(suyo) },
      })
      const antes = await foto(id)
      expect(antes).toMatchObject([{ paymentStatus: 'PARTIAL', payments: [{ status: 'COMPLETED' }] }])
      const regresar = returnGiftBalanceAndCancelOrder(venueId, id, { staffId: suyo.staffId, operationKey: randomUUID() })
      expect(await desenlace(regresar)).toBe(CAMBIAR)
      expect(await foto(id)).toEqual(antes)
    } finally {
      await limpiarNegocioDePrueba(venueId)
    }
  })

  /** Dinero que ya entró: rechazarlo lo dejaría sin registrar. Cada uno cobra los $60 que faltan de una cuenta de $100. */
  describe.each<[nombre: string, metodo: PaymentMethod, cobra: (orderId: string) => Promise<unknown>]>([
    ['el pago manual del panel', 'BANK_TRANSFER', orderId => createManualPayment(v, staffId, pagoDelPanel(orderId))],
    ['la tarjeta que cobró la terminal', 'CREDIT_CARD', orderId => recordOrderPayment(v, orderId, deLaTerminal(), staffId)],
    ['el efectivo del POS', 'CASH', orderId => payCashOrder(v, orderId, { amount: 6000, staffId, idempotencyKey: randomUUID() })],
    ['el aviso de un pago en cripto', 'CRYPTOCURRENCY', orderId => cripto(orderId)],
  ])('NO se frena: %s', (_nombre, method, cobra) => {
    it('la cuenta del encargo queda pagada', async () => {
      const { id, workOrderId } = await enCurso()
      await cobra(id)
      const cuenta = await prisma.order.findUniqueOrThrow({ where: { id }, include: { payments: { orderBy: { createdAt: 'asc' } } } })
      expect(cuenta).toMatchObject({ workOrderId, paymentStatus: 'PAID', status: 'COMPLETED' })
      expect(cuenta.payments.map(p => [p.method, p.status, Number(p.amount)])).toEqual([
        ['CASH', 'COMPLETED', 40],
        [method, 'COMPLETED', 60],
      ])
    })
  })

  const pagoDelPanel = (orderId: string) => ({
    orderId,
    amount: '60',
    tipAmount: '0',
    taxAmount: '0',
    discountAmount: '0',
    method: 'BANK_TRANSFER' as const,
    source: 'OTHER' as const,
  })
  const deLaTerminal = () =>
    ({
      venueId: v,
      amount: 6000,
      tip: 0,
      status: 'COMPLETED',
      method: 'CREDIT_CARD',
      source: 'TPV',
      splitType: 'FULLPAYMENT',
      staffId,
      authorizationNumber: '123456',
      referenceNumber: randomUUID(),
      idempotencyKey: randomUUID(),
      paidProductsId: [],
      currency: 'MXN',
      isInternational: false,
    }) as unknown as Parameters<typeof recordOrderPayment>[2]
  /** Con $60, y su código. */
  const tarjetaDeRegalo = async ({ venueId, organizationId }: { venueId: string; organizationId: string }) => {
    const codigo = generateGiftCardCode()
    await prisma.giftCard.create({
      data: {
        venueId,
        organizationId,
        codeHash: hashGiftCardCode(codigo.normalized),
        codeEnc: encryptGiftCardCode(codigo.normalized),
        codeLast4: codigo.last4,
        pageToken: generateOpaqueToken(),
        initialAmount: 60,
        balance: 60,
        status: 'ACTIVE',
        activatedAt: hoy(),
        termsVersion: '2026-10-14',
        deliveryChannel: 'PRINTED',
        activities: { create: { venueId, type: 'ACTIVATE', amount: 60, balanceAfter: 60 } },
      },
    })
    return codigo.display
  }
  const cripto = async (orderId: string) => {
    const { id } = await prisma.payment.create({
      data: {
        venueId: v,
        orderId,
        amount: 60,
        netAmount: 60,
        feePercentage: 0,
        feeAmount: 0,
        method: 'CRYPTOCURRENCY',
        status: 'PENDING',
        source: 'TPV',
        processor: 'B4BIT',
        processedById: staffId,
      },
    })
    return processWebhook({
      identifier: randomUUID(),
      reference: id,
      fiat_amount: 60,
      fiat_currency: 'MXN',
      crypto_amount: '0.0010',
      currency: 'BTC',
      status: 'CO',
      tx_hash: randomUUID(),
      confirmations: 3,
    })
  }
})
