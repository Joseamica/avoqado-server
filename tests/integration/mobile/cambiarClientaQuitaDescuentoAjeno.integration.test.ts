/**
 * hz:1b1ff063:D1 (9-dic-2026): cambiar la clienta de una cuenta abierta no le deja el descuento EXCLUSIVO de la anterior. Exclusivo =
 * lo que la caja sólo le da a su dueña: un premio de referidos (hz:3f9045b4:D1) o un descuento con cupón dado sin código por ser
 * suyo (hz:3f9045b4:D2). Antes, «Cambiar cliente» (POS, cola sin red, MCP) y el PUT del panel cambiaban `Order.customerId` y el %
 * se quedaba, re-derivado sobre cada ronda nueva; lo mismo con los puntos que Ana ya había canjeado. Con un abono la cuenta ya no cambia sus descuentos: el cambio se rechaza, como
 * Square (que pide cancelar el pago para editar la mesa). Contra PostgreSQL real.
 * Promesa: `docs/audit/2026-12-09-d1-cambiar-clienta-descuento/promesa.md` (workspace).
 */
import { randomUUID } from 'crypto'
import prisma from '@/utils/prismaClient'
import { withDeadlockRetry } from '@/utils/serializableRetry'
import { emitTierRewards } from '@/services/referrals/referralQualification.service'
import { applyOrderDiscount, attachCustomerToOrder, updateOrderDetails } from '@/services/mobile/order.mobile.service'
import { processIntents } from '@/services/mobile/sync.mobile.service'
import { redeemPointsToOrder } from '@/services/mobile/loyalty.mobile.service'
import { updateOrder } from '@/services/dashboard/order.dashboard.service'
import { CAMBIO_DE_CLIENTA_CON_ABONO, TEXTO_CAMBIO_DE_CLIENTA_CON_ABONO } from '@/services/shared/descuentoDelCliente.service'
import { logAction } from '@/services/dashboard/activity-log.service'

jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))
jest.mock('@/services/wallet/notifyPassUpdated.service', () => ({
  notifyCustomerPassUpdated: jest.fn().mockResolvedValue({ notified: 0 }),
}))

const database = new URL(process.env.TEST_DATABASE_URL ?? '')
if (!['localhost', '127.0.0.1'].includes(database.hostname) || !/^\/avoqado_[a-z0-9_]+_test/.test(database.pathname)) {
  throw new Error('Esta suite exige una base local aislada (avoqado_<x>_test…), nunca av-db-25.')
}

const venueId = `cambiar-clienta-${randomUUID()}`
let staffId: string, productId: string
let ana: { id: string; firstName: string; lastName: string | null }
let betoId: string
/** Premio permanente de referidos de Ana (5 %), su cupón asignado sin referidos (10 %) y una promoción de la casa (1 %). */
let permanenteId: string, asignadoConCuponId: string, promoId: string

const nuevaCuenta = (customerId: string | null) =>
  prisma.order.create({
    data: {
      venueId,
      customerId,
      orderNumber: randomUUID(),
      subtotal: 100,
      taxAmount: 0,
      total: 100,
      remainingBalance: 100,
      items: { create: { productId, productName: 'Café', quantity: 1, unitPrice: 100, total: 100, taxAmount: 0 } },
    },
  })

const descuentosDe = async (orderId: string) =>
  (await prisma.orderDiscount.findMany({ where: { orderId }, select: { discountId: true }, orderBy: { id: 'asc' }, take: 20 }))
    .map(d => d.discountId)
    .sort()
const totalDe = async (orderId: string) => Number((await prisma.order.findUniqueOrThrow({ where: { id: orderId } })).total)

beforeAll(async () => {
  await prisma.organization.create({ data: { id: venueId, name: venueId, email: `${venueId}@test.example`, phone: '5500000000' } })
  await prisma.venue.create({
    data: { id: venueId, organizationId: venueId, name: venueId, slug: venueId, timezone: 'America/Mexico_City', status: 'TRIAL' },
  })
  staffId = (await prisma.staff.create({ data: { email: `${venueId}@staff.test`, firstName: 'Caja', lastName: 'Mesas' } })).id
  await prisma.staffVenue.create({ data: { venueId, staffId, role: 'MANAGER' } })
  const categoria = await prisma.menuCategory.create({ data: { venueId, name: 'Café', slug: `cafe-${venueId}` } })
  productId = (await prisma.product.create({ data: { venueId, categoryId: categoria.id, name: 'Café', sku: 'D1-CAFE', price: 100 } })).id
  ana = (await prisma.customer.create({
    data: { venueId, firstName: 'Ana', lastName: 'Refiere', phone: `55${Math.floor(Math.random() * 1e8)}` },
    select: { id: true, firstName: true, lastName: true },
  })) as typeof ana
  betoId = (await prisma.customer.create({ data: { venueId, firstName: 'Beto', phone: `56${Math.floor(Math.random() * 1e8)}` } })).id

  // El premio permanente lo crea el emisor real de referidos (origen REFERRAL_TIER, asignado a Ana).
  const config = await prisma.referralProgramConfig.create({ data: { venueId, active: true, codePrefix: 'REF' } })
  await prisma.referralTierReward.create({
    data: { configId: config.id, tierLevel: 3, rewardType: 'PERMANENT_DISCOUNT', rewardPercent: 5 },
  })
  const emitidos = await withDeadlockRetry(tx => emitTierRewards(tx, { venueId, customer: ana, tierLevel: 3, config }), {
    etiqueta: 'prueba-cambiar-clienta',
  })
  permanenteId = emitidos.find(e => e.grant.rewardType === 'PERMANENT_DISCOUNT')!.discount!.id
  await prisma.discount.update({ where: { id: permanenteId }, data: { isStackable: true } })

  // Un descuento con cupón activo asignado a Ana (hz:3f9045b4:D2): la caja se lo da sin código porque es suyo.
  asignadoConCuponId = (
    await prisma.discount.create({
      data: { venueId, name: 'Cliente frecuente', type: 'PERCENTAGE', value: 10, scope: 'ORDER', active: true, isStackable: true },
    })
  ).id
  await prisma.couponCode.create({ data: { discountId: asignadoConCuponId, code: `FREC${Date.now()}`, active: true } })
  await prisma.customerDiscount.create({ data: { discountId: asignadoConCuponId, customerId: ana.id, active: true } })

  // Control: una promoción normal del negocio, la puede poner cualquier caja a cualquier cuenta.
  promoId = (
    await prisma.discount.create({
      data: { venueId, name: 'Promo de la casa', type: 'PERCENTAGE', value: 1, scope: 'ORDER', active: true, isStackable: true },
    })
  ).id
})

afterAll(async () => {
  const ordenes = (await prisma.order.findMany({ where: { venueId }, select: { id: true }, take: 200 })).map(o => o.id)
  await prisma.payment.deleteMany({ where: { venueId } })
  await prisma.posSyncIntent.deleteMany({ where: { venueId } })
  await prisma.orderCustomer.deleteMany({ where: { orderId: { in: ordenes } } })
  await prisma.orderDiscount.deleteMany({ where: { orderId: { in: ordenes } } })
  await prisma.orderItem.deleteMany({ where: { orderId: { in: ordenes } } })
  await prisma.order.deleteMany({ where: { id: { in: ordenes } } })
  await prisma.referralRewardGrant.deleteMany({ where: { venueId } })
  await prisma.couponCode.deleteMany({ where: { discount: { venueId } } })
  await prisma.customerDiscount.deleteMany({ where: { discount: { venueId } } })
  await prisma.referralProgramConfig.deleteMany({ where: { venueId } })
  await prisma.activityLog.deleteMany({ where: { venueId } })
  await prisma.loyaltyTransaction.deleteMany({ where: { customer: { venueId } } })
  await prisma.loyaltyConfig.deleteMany({ where: { venueId } })
  await prisma.customer.deleteMany({ where: { venueId } })
  await prisma.discount.deleteMany({ where: { venueId } })
  await prisma.product.deleteMany({ where: { venueId } })
  await prisma.menuCategory.deleteMany({ where: { venueId } })
  await prisma.staffVenue.deleteMany({ where: { venueId } })
  await prisma.staff.deleteMany({ where: { email: `${venueId}@staff.test` } })
  await prisma.venue.deleteMany({ where: { id: venueId } })
  await prisma.organization.deleteMany({ where: { id: venueId } })
})

/** Cuenta de Ana con su premio, su cupón asignado y la promo de la casa: $100 − 5 − 10 − 1 = $84. */
async function cuentaDeAnaConSusDescuentos() {
  const orden = await nuevaCuenta(ana.id)
  for (const id of [permanenteId, asignadoConCuponId, promoId]) await applyOrderDiscount(venueId, orden.id, id, staffId)
  expect(await descuentosDe(orden.id)).toEqual([permanenteId, asignadoConCuponId, promoId].sort())
  expect(await totalDe(orden.id)).toBe(84)
  return orden
}

describe('🔴 hz:1b1ff063:D1: cambiar la clienta quita sólo los descuentos exclusivos de la anterior (PostgreSQL real)', () => {
  it('POS «Cambiar cliente» (y la cola UPDATE_DETAILS y el MCP, que llaman lo mismo): de Ana a Beto se van su premio y su cupón', async () => {
    const orden = await cuentaDeAnaConSusDescuentos()
    ;(logAction as jest.Mock).mockClear()

    const respuesta = await updateOrderDetails(venueId, orden.id, { customerId: betoId }, { customerAttribution: { staffId } })

    expect(await descuentosDe(orden.id)).toEqual([promoId])
    expect(await totalDe(orden.id)).toBe(99)
    // hz:d8f737a3:D3: la respuesta dice qué se quitó, para que la caja lo avise (campo nuevo y opcional).
    expect((respuesta as { removedDiscounts?: Array<{ name: string }> }).removedDiscounts?.map(d => d.name).sort()).toEqual(
      ['Cliente frecuente', (await prisma.discount.findUniqueOrThrow({ where: { id: permanenteId } })).name].sort(),
    )
    expect((await prisma.order.findUniqueOrThrow({ where: { id: orden.id } })).customerId).toBe(betoId)
    // La ronda nueva ya no se descuenta con el % de Ana: sólo el 1 % de la casa sobre $200.
    await prisma.orderItem.create({
      data: { orderId: orden.id, productId, productName: 'Café', quantity: 1, unitPrice: 100, total: 100, taxAmount: 0 },
    })
    await prisma.order.update({ where: { id: orden.id }, data: { subtotal: 200 } })
    const { recalculateOrderTotals } = await import('@/services/mobile/comp-item.mobile.service')
    await prisma.$transaction(tx => recalculateOrderTotals(orden.id, 0, 0, tx))
    expect(await totalDe(orden.id)).toBe(198)
    // Bitácora: un ORDER_DISCOUNT_REMOVED por descuento quitado, con el motivo (después del commit).
    await new Promise(r => setImmediate(r))
    const quitados = (logAction as jest.Mock).mock.calls
      .map(([a]) => a)
      .filter(a => a.action === 'ORDER_DISCOUNT_REMOVED' && a.entityId === orden.id)
    expect(quitados.map(a => a.data.discountId).sort()).toEqual([permanenteId, asignadoConCuponId].sort())
    expect(quitados.every(a => a.data.motivo === 'CAMBIO_DE_CLIENTA' && a.staffId === staffId)).toBe(true)
  })

  it('quitar la clienta («») también quita lo exclusivo de Ana', async () => {
    const orden = await cuentaDeAnaConSusDescuentos()
    await updateOrderDetails(venueId, orden.id, { customerId: '' })
    expect(await descuentosDe(orden.id)).toEqual([promoId])
    expect(await totalDe(orden.id)).toBe(99)
  })

  it('control: de Ana a Ana (o editar sólo el nombre) no quita nada', async () => {
    const orden = await cuentaDeAnaConSusDescuentos()
    const respuesta = await updateOrderDetails(venueId, orden.id, { customerId: ana.id, name: 'Mesa de Ana' })
    expect(respuesta).not.toHaveProperty('removedDiscounts')
    await updateOrderDetails(venueId, orden.id, { notes: 'sin azúcar' })
    expect(await descuentosDe(orden.id)).toEqual([permanenteId, asignadoConCuponId, promoId].sort())
    expect(await totalDe(orden.id)).toBe(84)
  })

  it('control: si Beto TAMBIÉN tiene asignado ese cupón, se le queda', async () => {
    const asignacion = await prisma.customerDiscount.create({ data: { discountId: asignadoConCuponId, customerId: betoId, active: true } })
    try {
      const orden = await cuentaDeAnaConSusDescuentos()
      await updateOrderDetails(venueId, orden.id, { customerId: betoId })
      expect(await descuentosDe(orden.id)).toEqual([asignadoConCuponId, promoId].sort())
    } finally {
      await prisma.customerDiscount.delete({ where: { id: asignacion.id } })
    }
  })

  it('con un abono y el descuento de Ana, el cambio de clienta se rechaza con qué hacer y no se guarda nada', async () => {
    const orden = await cuentaDeAnaConSusDescuentos()
    // La cabecera sigue en PENDING: el abono se mide por los cobros registrados, no por ella.
    await prisma.payment.create({
      data: { venueId, orderId: orden.id, amount: 20, feePercentage: 0, feeAmount: 0, netAmount: 20, method: 'CASH', status: 'COMPLETED' },
    })
    await expect(updateOrderDetails(venueId, orden.id, { customerId: betoId })).rejects.toMatchObject({
      code: CAMBIO_DE_CLIENTA_CON_ABONO,
    })
    await expect(updateOrder(venueId, orden.id, { customerId: betoId } as any, { staffId })).rejects.toMatchObject({
      code: CAMBIO_DE_CLIENTA_CON_ABONO,
    })
    expect((await prisma.order.findUniqueOrThrow({ where: { id: orden.id } })).customerId).toBe(ana.id)
    expect(await descuentosDe(orden.id)).toEqual([permanenteId, asignadoConCuponId, promoId].sort())
  })

  it('control: con un abono y SIN descuentos de Ana, la clienta se cambia como siempre', async () => {
    const orden = await nuevaCuenta(ana.id)
    await applyOrderDiscount(venueId, orden.id, promoId, staffId)
    await prisma.payment.create({
      data: { venueId, orderId: orden.id, amount: 20, feePercentage: 0, feeAmount: 0, netAmount: 20, method: 'CASH', status: 'COMPLETED' },
    })
    await updateOrderDetails(venueId, orden.id, { customerId: betoId })
    expect((await prisma.order.findUniqueOrThrow({ where: { id: orden.id } })).customerId).toBe(betoId)
    expect(await descuentosDe(orden.id)).toEqual([promoId])
  })

  it('el PUT del panel: de Ana a Beto también se van su premio y su cupón; quitarla (null) igual', async () => {
    const orden = await cuentaDeAnaConSusDescuentos()
    const respuesta = await updateOrder(venueId, orden.id, { customerId: betoId } as any, { staffId })
    expect(await descuentosDe(orden.id)).toEqual([promoId])
    expect(await totalDe(orden.id)).toBe(99)
    // Codex D1 r2 #4: la respuesta del PUT trae el total ya recalculado, no el de antes del retiro ($84).
    expect(Number(respuesta.total)).toBe(99)

    const otra = await cuentaDeAnaConSusDescuentos()
    await updateOrder(venueId, otra.id, { customerId: null } as any, { staffId })
    expect(await descuentosDe(otra.id)).toEqual([promoId])
  })

  it('los puntos que Ana canjeó en su cuenta le vuelven a ella al cambiar a Beto, y la cuenta vuelve a su total', async () => {
    await prisma.loyaltyConfig.deleteMany({ where: { venueId } })
    await prisma.loyaltyConfig.create({ data: { venueId, active: true, redemptionRate: 0.01, minPointsRedeem: 100 } })
    await prisma.customer.update({ where: { id: ana.id }, data: { loyaltyPoints: 5000 } })
    const puntosDeAna = async () => (await prisma.customer.findUniqueOrThrow({ where: { id: ana.id } })).loyaltyPoints
    const orden = await nuevaCuenta(ana.id)
    await redeemPointsToOrder(venueId, orden.id, ana.id, 1000, staffId)
    expect(await puntosDeAna()).toBe(4000)
    expect(await totalDe(orden.id)).toBeLessThan(100)

    await updateOrderDetails(venueId, orden.id, { customerId: betoId })

    expect(await prisma.orderDiscount.count({ where: { orderId: orden.id } })).toBe(0)
    expect(await totalDe(orden.id)).toBe(100)
    expect(await puntosDeAna()).toBe(5000)
  })

  const abonoDe20 = (orderId: string) =>
    prisma.payment.create({
      data: { venueId, orderId, amount: 20, feePercentage: 0, feeAmount: 0, netAmount: 20, method: 'CASH', status: 'COMPLETED' },
    })

  it('cola sin red (UPDATE_DETAILS) con abono: rechazada con su texto, el mismo al repetirse si se perdió el acuse (Codex r2 #1)', async () => {
    const orden = await cuentaDeAnaConSusDescuentos()
    await abonoDe20(orden.id)
    const intent = { id: randomUUID(), seq: 1, type: 'UPDATE_DETAILS' as const, payload: { orderId: orden.id, customerId: betoId } }
    const subir = () => processIntents({ venueId, staffId, deviceId: 'aparato-d1', intents: [intent], authorizeIntent: () => true })
    const rechazo = { status: 'REJECTED', errorCode: CAMBIO_DE_CLIENTA_CON_ABONO, message: TEXTO_CAMBIO_DE_CLIENTA_CON_ABONO }
    expect((await subir())[0]).toMatchObject(rechazo)
    expect((await subir())[0]).toMatchObject(rechazo)
    expect((await prisma.order.findUniqueOrThrow({ where: { id: orden.id } })).customerId).toBe(ana.id)
    expect(await descuentosDe(orden.id)).toEqual([permanenteId, asignadoConCuponId, promoId].sort())
  })

  it('cola sin red (UPDATE_DETAILS) sin abono: se aplica y se van su premio y su cupón', async () => {
    const orden = await cuentaDeAnaConSusDescuentos()
    const intent = { id: randomUUID(), seq: 1, type: 'UPDATE_DETAILS' as const, payload: { orderId: orden.id, customerId: betoId } }
    // Otro aparato: el caso de arriba ya usó la secuencia 1 de `aparato-d1` (Codex r3 #5: si no, STALE_DEVICE_SEQUENCE).
    const [ack] = await processIntents({ venueId, staffId, deviceId: 'aparato-d1-b', intents: [intent], authorizeIntent: () => true })
    expect(ack.status).toBe('ACKED')
    expect(await descuentosDe(orden.id)).toEqual([promoId])
    expect(await totalDe(orden.id)).toBe(99)
  })

  it('«Agregar cliente» del recibo de un abono: con el descuento de Ana, el mismo 400 y no cambia nada (Codex r2 #2)', async () => {
    const orden = await cuentaDeAnaConSusDescuentos()
    const pago = await abonoDe20(orden.id)
    await expect(
      attachCustomerToOrder(venueId, orden.id, betoId, staffId, { actor: { staffId }, paymentId: pago.id }),
    ).rejects.toMatchObject({
      code: CAMBIO_DE_CLIENTA_CON_ABONO,
    })
    expect((await prisma.order.findUniqueOrThrow({ where: { id: orden.id } })).customerId).toBe(ana.id)
    expect(await descuentosDe(orden.id)).toEqual([permanenteId, asignadoConCuponId, promoId].sort())
  })

  it('control (Codex r3 #2): la misma titular desde el recibo de un abono no cambia nada ni se rechaza', async () => {
    const orden = await cuentaDeAnaConSusDescuentos()
    const pago = await abonoDe20(orden.id)
    await attachCustomerToOrder(venueId, orden.id, ana.id, staffId, { actor: { staffId }, paymentId: pago.id })
    expect(await descuentosDe(orden.id)).toEqual([permanenteId, asignadoConCuponId, promoId].sort())
  })

  it('el canje de una acompañante se queda: sólo se va lo de la titular que sale (Codex r3 #2 y #3)', async () => {
    await prisma.loyaltyConfig.deleteMany({ where: { venueId } })
    await prisma.loyaltyConfig.create({ data: { venueId, active: true, redemptionRate: 0.01, minPointsRedeem: 100 } })
    await prisma.customer.update({ where: { id: betoId }, data: { loyaltyPoints: 5000 } })
    const orden = await cuentaDeAnaConSusDescuentos()
    await prisma.orderCustomer.create({ data: { orderId: orden.id, customerId: betoId, isPrimary: false } })
    await redeemPointsToOrder(venueId, orden.id, betoId, 1000, staffId)
    const canjeDeBeto = await prisma.orderDiscount.findFirstOrThrow({ where: { orderId: orden.id, loyaltyTransactionId: { not: null } } })

    await updateOrderDetails(venueId, orden.id, { customerId: '' })

    const quedan = await prisma.orderDiscount.findMany({ where: { orderId: orden.id }, select: { id: true, discountId: true } })
    expect(quedan.map(f => f.id)).toContain(canjeDeBeto.id)
    expect(quedan.map(f => f.discountId)).not.toContain(permanenteId)
    expect((await prisma.customer.findUniqueOrThrow({ where: { id: betoId } })).loyaltyPoints).toBe(4000)
  })

  it('Codex r5 #2: la titular de antes que quedó como liga primaria NO cuenta como acompañante', async () => {
    // Beto tiene la cuenta; Ana fue la titular al abrirla y su liga primaria quedó (cambiar la titular no la toca).
    const deBeto = await prisma.customerDiscount.create({ data: { discountId: asignadoConCuponId, customerId: betoId, active: true } })
    try {
      const orden = await nuevaCuenta(betoId)
      await prisma.orderCustomer.create({ data: { orderId: orden.id, customerId: ana.id, isPrimary: true } })
      await applyOrderDiscount(venueId, orden.id, asignadoConCuponId, staffId)
      await updateOrderDetails(venueId, orden.id, { customerId: '' })
      expect(await descuentosDe(orden.id)).toEqual([])
    } finally {
      await prisma.customerDiscount.delete({ where: { id: deBeto.id } })
    }
  })

  it('control (Codex r5 #1): una promoción con código que no está asignada a nadie (la de grupo de la tienda) se queda', async () => {
    const grupo = await prisma.discount.create({
      data: { venueId, name: 'Promo del grupo', type: 'PERCENTAGE', value: 2, scope: 'ORDER', active: true, isStackable: true },
    })
    await prisma.couponCode.create({ data: { discountId: grupo.id, code: `GRUPO${Date.now()}`, active: true } })
    const orden = await cuentaDeAnaConSusDescuentos()
    // La tienda la pone sola por el grupo, sin teclear el código.
    await prisma.orderDiscount.create({
      data: { orderId: orden.id, discountId: grupo.id, type: 'PERCENTAGE', name: 'Promo del grupo', value: 2, amount: 2, isManual: false },
    })
    await updateOrderDetails(venueId, orden.id, { customerId: betoId })
    expect(await descuentosDe(orden.id)).toEqual([grupo.id, promoId].sort())
  })

  it('Codex r6 #1: como al ponerlo, sólo cuenta la titular: el cupón que también es de una acompañante se va con la que sale', async () => {
    // La caja sólo lo da sin código a la TITULAR que lo tiene asignado; sin Ana, ya no tiene a quién darse (Beto es acompañante).
    const asignacion = await prisma.customerDiscount.create({ data: { discountId: asignadoConCuponId, customerId: betoId, active: true } })
    try {
      const orden = await cuentaDeAnaConSusDescuentos()
      await prisma.orderCustomer.create({ data: { orderId: orden.id, customerId: betoId, isPrimary: true } })
      await updateOrderDetails(venueId, orden.id, { customerId: '' })
      expect(await descuentosDe(orden.id)).toEqual([promoId])
    } finally {
      await prisma.customerDiscount.delete({ where: { id: asignacion.id } })
    }
  })

  it('hz:d8f737a3:D3: el nombre de la cuenta que se llenó solo con Ana pasa a Beto (y se borra al quitarla); uno escrito se queda', async () => {
    const llena = await nuevaCuenta(ana.id)
    await prisma.order.update({ where: { id: llena.id }, data: { customerName: `${ana.firstName} ${ana.lastName}` } })
    await updateOrderDetails(venueId, llena.id, { customerId: betoId })
    expect((await prisma.order.findUniqueOrThrow({ where: { id: llena.id } })).customerName).toBe('Beto')
    await updateOrderDetails(venueId, llena.id, { customerId: '' })
    expect((await prisma.order.findUniqueOrThrow({ where: { id: llena.id } })).customerName).toBeNull()

    const escrita = await nuevaCuenta(ana.id)
    await prisma.order.update({ where: { id: escrita.id }, data: { customerName: 'Cumpleaños de la abuela' } })
    await updateOrderDetails(venueId, escrita.id, { customerId: betoId })
    await updateOrderDetails(venueId, escrita.id, { customerId: '' })
    expect((await prisma.order.findUniqueOrThrow({ where: { id: escrita.id } })).customerName).toBe('Cumpleaños de la abuela')
  })

  it('control: el panel guarda la misma clienta (el formulario la reenvía) y no quita nada', async () => {
    const orden = await cuentaDeAnaConSusDescuentos()
    await updateOrder(venueId, orden.id, { customerId: ana.id, customerName: 'Ana R.' } as any, { staffId })
    expect(await descuentosDe(orden.id)).toEqual([permanenteId, asignadoConCuponId, promoId].sort())
  })
})
