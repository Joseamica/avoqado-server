/**
 * Separar cuenta como UNA operación (hz:cf2c4372:D4, Task 3, R6-6), contra PostgreSQL real.
 *
 * Una aplicación, importes por producto (founder, 21-dic-2026, «T-S»): docs/superpowers/specs/2026-12-20-separar-cuenta-un-solo-camino-design.md
 *
 * La mesa del ejemplo: 6 comensales, Tacos $120 + Refresco $40 + Pozole $90 = $250, cupón de 10 % de toda la cuenta (−12/−4/−9 = −$25) y
 * el cargo automático «Servicio 10 % desde 6 personas» sobre lo ya descontado (+10.80/+3.60/+8.10). Total $247.50. Se separan el Refresco
 * y el Pozole: la original queda en $118.80 y la nueva en $128.70.
 */
import { randomUUID } from 'crypto'
import cuid from 'cuid'
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { getOrder, splitOrderItems } from '@/services/mobile/order.mobile.service'
import { recalculateOrderTotals } from '@/services/mobile/comp-item.mobile.service'
import { syncAutomaticServiceCharges } from '@/services/mobile/service-charge.mobile.service'
import { reconstruirConceptos, totalDelDocumentoCents } from '@/services/fiscal/cfdi.service'
import { ORDER_SELECT, ticketParaGlobal } from '@/services/fiscal/cfdiGlobal.service'
import { CUENTA_CON_COBRO_SIN_SEPARAR } from '@/services/shared/cuentaConAbono'
import { nuevoRepartoDeCuenta } from '@/services/shared/repartoDescuento'
import { borrarLasMesas } from '@tests/__helpers__/mesaSeparada'
import { casosAlLeerLaCuenta } from './cuentaParaSepararContract'

jest.mock('@/communication/sockets', () => ({ __esModule: true, default: { getBroadcastingService: jest.fn(() => null) } }))
jest.mock('@/services/wallet/notifyPassUpdated.service', () => ({ notifyCustomerPassUpdated: jest.fn() }))

const QUITA_LOS_DESCUENTOS =
  'Quita los descuentos (o la recompensa) antes de separar la cuenta: su monto se calculó sobre la cuenta completa.'

const venues: string[] = []

type Mesa = {
  venueId: string
  staffId: string
  tableId: string
  orderId: string
  tacos: string
  refresco: string
  pozole: string
  descuentoId: string
  filaDescuentoId: string
  cuponId: string
  reglaId: string
}

async function negocio() {
  const venueId = `separar-${randomUUID()}`
  venues.push(venueId)
  await prisma.organization.create({ data: { id: venueId, name: 'Separar', email: `${venueId}@example.test`, phone: '5500000000' } })
  await prisma.venue.create({ data: { id: venueId, organizationId: venueId, name: 'Separar', slug: venueId, salesEnabled: true } })
  const staff = await prisma.staff.create({
    data: { email: `${venueId}@staff.test`, firstName: 'Mesero', lastName: 'Prueba', active: true },
  })
  await prisma.staffVenue.create({ data: { venueId, staffId: staff.id, role: 'MANAGER', active: true } })
  const table = await prisma.table.create({
    data: { venueId, number: randomUUID(), capacity: 8, qrCode: randomUUID(), status: 'OCCUPIED' },
  })
  return { venueId, staffId: staff.id, tableId: table.id }
}

/** Un renglón por vez, con su hora: el orden (createdAt, id) de la original es parte del contrato del reparto. */
async function renglon(orderId: string, nombre: string, total: number, iva: number, segundo: number) {
  const r = await prisma.orderItem.create({
    data: {
      orderId,
      productName: nombre,
      quantity: 1,
      unitPrice: total,
      total,
      taxAmount: iva,
      createdAt: new Date(Date.UTC(2026, 11, 21, 12, 0, segundo)),
    },
    select: { id: true },
  })
  return r.id
}

async function recalcular(orderId: string) {
  return prisma.$transaction(tx => recalculateOrderTotals(orderId, 0, 0, tx))
}

/** Mesa 4 con cupón y servicio: $247.50. */
async function mesa4(): Promise<Mesa> {
  const { venueId, staffId, tableId } = await negocio()
  const descuento = await prisma.discount.create({
    data: { venueId, name: 'Cupón 10 %', type: 'PERCENTAGE', value: 10, scope: 'ORDER', maxTotalUses: 100, currentUses: 10 },
    select: { id: true },
  })
  const cupon = await prisma.couponCode.create({
    data: { discountId: descuento.id, code: `MESA10-${randomUUID()}`, maxUses: 50, currentUses: 49 },
    select: { id: true },
  })
  const regla = await prisma.serviceCharge.create({
    data: {
      venueId,
      name: 'Servicio 10 % desde 6 personas',
      type: 'PERCENTAGE',
      value: 10,
      taxable: true,
      autoApplyMinCovers: 6,
      updatedAt: new Date(0),
    },
    select: { id: true },
  })
  const orden = await prisma.order.create({
    data: {
      venueId,
      tableId,
      orderNumber: randomUUID(),
      servedById: staffId,
      covers: 6,
      subtotal: 250,
      taxAmount: 0,
      total: 250,
      remainingBalance: 250,
      contratoDePrecio: 'IVA_INCLUIDO',
    },
    select: { id: true },
  })
  const tacos = await renglon(orden.id, 'Tacos', 120, 0, 1)
  const refresco = await renglon(orden.id, 'Refresco', 40, 0, 2)
  const pozole = await renglon(orden.id, 'Pozole', 90, 0, 3)
  await prisma.table.update({ where: { id: tableId }, data: { currentOrderId: orden.id } })
  const fila = await prisma.orderDiscount.create({
    data: {
      orderId: orden.id,
      discountId: descuento.id,
      couponCodeId: cupon.id,
      type: 'PERCENTAGE',
      name: 'Cupón 10 %',
      value: 10,
      amount: 25,
      usoContado: true,
    },
    select: { id: true },
  })
  await prisma.orderServiceCharge.create({
    data: {
      orderId: orden.id,
      serviceChargeId: regla.id,
      name: 'Servicio 10 % desde 6 personas',
      type: 'PERCENTAGE',
      value: 10,
      amount: 22.5,
      taxable: true,
      isAutomatic: true,
    },
  })
  const antes = await recalcular(orden.id)
  expect(antes.total).toBe(247.5) // la mesa del ejemplo sí se armó
  return {
    venueId,
    staffId,
    tableId,
    orderId: orden.id,
    tacos,
    refresco,
    pozole,
    descuentoId: descuento.id,
    filaDescuentoId: fila.id,
    cuponId: cupon.id,
    reglaId: regla.id,
  }
}

/** Mesa con IVA aparte: Tacos $120.30 + Pozole $120.30, IVA 19.25 cada uno, 10 % de cuenta que resta IVA (3.85): IVA 34.65. */
async function mesaConIvaAparte() {
  const { venueId, staffId, tableId } = await negocio()
  const orden = await prisma.order.create({
    data: {
      venueId,
      tableId,
      orderNumber: randomUUID(),
      servedById: staffId,
      covers: 2,
      subtotal: 240.6,
      taxAmount: 38.5,
      total: 279.1,
      remainingBalance: 279.1,
      contratoDePrecio: 'IVA_APARTE',
    },
    select: { id: true },
  })
  const tacos = await renglon(orden.id, 'Tacos', 120.3, 19.25, 1)
  const pozole = await renglon(orden.id, 'Pozole', 120.3, 19.25, 2)
  await prisma.table.update({ where: { id: tableId }, data: { currentOrderId: orden.id } })
  const reparto = { ...nuevoRepartoDeCuenta({ conPromociones: false }), reduceImpuesto: true }
  const fila = await prisma.orderDiscount.create({
    data: { orderId: orden.id, type: 'PERCENTAGE', name: '10 %', value: 10, amount: 24.06, reparto: reparto as Prisma.InputJsonValue },
    select: { id: true },
  })
  await recalcular(orden.id)
  const armada = await prisma.order.findUniqueOrThrow({ where: { id: orden.id }, select: { taxAmount: true } })
  const filaArmada = await prisma.orderDiscount.findUniqueOrThrow({ where: { id: fila.id }, select: { taxReduction: true } })
  expect(Number(filaArmada.taxReduction)).toBe(3.85) // la reducción de la regla vigente sí se calculó
  expect(Number(armada.taxAmount)).toBe(34.65)
  return { venueId, staffId, tableId, orderId: orden.id, tacos, pozole, filaDescuentoId: fila.id }
}

const dinero = (id: string) =>
  prisma.order.findUniqueOrThrow({
    where: { id },
    select: { total: true, discountAmount: true, serviceChargeAmount: true, taxAmount: true, subtotal: true },
  })
const cuentasDeLaMesa = (venueId: string, tableId: string) =>
  prisma.order.findMany({ where: { venueId, tableId }, select: { id: true }, orderBy: { createdAt: 'asc' }, take: 10 })

afterAll(async () => {
  if (venues.length === 0) return
  const ordenes = (await prisma.order.findMany({ where: { venueId: { in: venues } }, select: { id: true }, take: 500 })).map(o => o.id)
  await prisma.stampReward.updateMany({ where: { venueId: { in: venues } }, data: { orderDiscountId: null } })
  await prisma.separacionDeCuenta.deleteMany({ where: { venueId: { in: venues } } })
  await prisma.posSyncIntent.deleteMany({ where: { venueId: { in: venues } } })
  await prisma.orderDiscount.deleteMany({ where: { orderId: { in: ordenes } } })
  await prisma.orderServiceCharge.deleteMany({ where: { orderId: { in: ordenes } } })
  await prisma.orderItem.deleteMany({ where: { orderId: { in: ordenes } } })
  await prisma.table.updateMany({ where: { venueId: { in: venues } }, data: { currentOrderId: null } })
  await prisma.order.deleteMany({ where: { id: { in: ordenes } } })
  await prisma.$disconnect()
})

describe('Separar cuenta con descuento de cuenta y servicio, una sola operación (T-S)', () => {
  it('Mesa 4 con cupón y servicio: $118.80 y $128.70, Σ $247.50', async () => {
    const m = await mesa4()
    const r = await splitOrderItems(m.venueId, m.orderId, [m.refresco, m.pozole], m.staffId, { newLocalOrderId: `llave-${randomUUID()}` })

    const original = await dinero(m.orderId)
    const nueva = await dinero(r.created.id)
    expect(Number(original.total)).toBe(118.8)
    expect(Number(nueva.total)).toBe(128.7)
    expect(Number(original.total) + Number(nueva.total)).toBeCloseTo(247.5, 2)
    expect(Number(original.discountAmount)).toBe(12)
    expect(Number(nueva.discountAmount)).toBe(13)
    expect(Number(original.serviceChargeAmount)).toBe(10.8)
    expect(Number(nueva.serviceChargeAmount)).toBe(11.7)

    const cargos = await prisma.orderServiceCharge.findMany({
      where: { orderId: { in: [m.orderId, r.created.id] } },
      select: { orderId: true, type: true, serviceChargeId: true, amount: true, aplicacionId: true, renglones: true },
      take: 10,
    })
    expect(cargos).toHaveLength(2)
    for (const c of cargos) {
      expect(c.type).toBe('PERCENTAGE') // sigue siendo un %: lo que se agregue después lo lleva (Task 6c)
      expect(c.serviceChargeId).toBe(m.reglaId)
    }
    expect(new Set(cargos.map(c => c.aplicacionId)).size).toBe(1) // una aplicación en las dos cuentas

    const filas = await prisma.orderDiscount.findMany({
      where: { orderId: { in: [m.orderId, r.created.id] } },
      select: { orderId: true, amount: true, aplicacionId: true, nacioEnOrderId: true, couponCodeId: true },
      take: 10,
    })
    expect(filas).toHaveLength(2)
    expect(filas.every(f => f.aplicacionId === m.filaDescuentoId && f.nacioEnOrderId === m.orderId)).toBe(true)
    expect(filas.every(f => f.couponCodeId === m.cuponId)).toBe(true)

    const cupon = await prisma.couponCode.findUniqueOrThrow({ where: { id: m.cuponId }, select: { currentUses: true } })
    expect(cupon.currentUses).toBe(49)

    const separacion = await prisma.separacionDeCuenta.findUniqueOrThrow({ where: { newOrderId: r.created.id } })
    expect(separacion.sourceOrderId).toBe(m.orderId)
    expect(separacion.movidos).toEqual([m.refresco, m.pozole].sort())
    expect(separacion.huellaOrigen).toEqual(expect.any(String))
    expect(separacion.huellaNueva).toEqual(expect.any(String))
  })

  it('hz:28d26371:D1 · cada cuenta declara su parte del servicio en su propio concepto: $118.80 y $128.70', async () => {
    const m = await mesa4()
    const r = await splitOrderItems(m.venueId, m.orderId, [m.refresco, m.pozole], m.staffId)
    for (const [id, cents, servicio] of [
      [m.orderId, 11880, 10.8],
      [r.created.id, 12870, 11.7],
    ] as const) {
      const cuenta = await prisma.order.findUniqueOrThrow({ where: { id }, select: ORDER_SELECT })
      const { items, motivos } = reconstruirConceptos(cuenta, id)
      expect(motivos).toEqual([])
      expect(items.at(-1)!.productName).toBe('Servicio 10 % desde 6 personas')
      expect(Number(items.at(-1)!.unitPrice)).toBe(servicio)
      expect(totalDelDocumentoCents({ items, pricesIncludeIva: true })).toBe(cents)
      // Cobrada con tarjeta por su total (el cobro no está a prueba aquí): su línea de la global es lo cobrado.
      const pago = { method: 'CREDIT_CARD', tenderSatFormaPago: null, amount: cuenta.total, type: 'REGULAR' }
      expect(ticketParaGlobal({ ...cuenta, payments: [pago] })).toMatchObject({
        ok: true,
        orden: { paidCents: cents, lineas: [{ totalCents: cents, taxRate: 0.16 }] },
      })
    }
  })

  it('🔴 hz:28d26371:D1 · con productos de varias tasas, cada cuenta declara su parte del servicio al 16 %', async () => {
    const m = await mesa4()
    await prisma.orderItem.update({ where: { id: m.refresco }, data: { ivaTratamiento: 'IVA_0' } })
    const r = await splitOrderItems(m.venueId, m.orderId, [m.refresco, m.pozole], m.staffId)
    const tasas = async (id: string) => {
      const cuenta = await prisma.order.findUniqueOrThrow({ where: { id }, select: ORDER_SELECT })
      const pago = { method: 'CREDIT_CARD', tenderSatFormaPago: null, amount: cuenta.total, type: 'REGULAR' }
      const t = ticketParaGlobal({ ...cuenta, payments: [pago] })
      return t.ok ? [t.orden.paidCents, t.orden.porTratamiento] : t.detalle
    }
    // Tacos $120 − 10 % + $10.80 de servicio; y refresco $40 (0 %) + pozole $90, − 10 %, + $11.70 de servicio.
    expect(await tasas(m.orderId)).toEqual([11880, { IVA_16: 11880 }])
    expect(await tasas(r.created.id)).toEqual([12870, { IVA_0: 3600, IVA_16: 9270 }])
  })

  it('IVA aparte: 17.32 y 17.33', async () => {
    const m = await mesaConIvaAparte()
    const r = await splitOrderItems(m.venueId, m.orderId, [m.pozole], m.staffId)

    const original = await dinero(m.orderId)
    const nueva = await dinero(r.created.id)
    expect(Number(original.taxAmount)).toBe(17.32)
    expect(Number(nueva.taxAmount)).toBe(17.33)
    expect(Number(original.taxAmount) + Number(nueva.taxAmount)).toBeCloseTo(34.65, 2)
    const filas = await prisma.orderDiscount.findMany({
      where: { orderId: { in: [m.orderId, r.created.id] } },
      select: { orderId: true, taxReduction: true },
      take: 10,
    })
    expect(Number(filas.find(f => f.orderId === m.orderId)!.taxReduction)).toBe(1.93)
    expect(Number(filas.find(f => f.orderId === r.created.id)!.taxReduction)).toBe(1.92)
  })

  it('la misma llave dos veces devuelve la respuesta guardada, idéntica (toEqual), y no separa otra vez', async () => {
    const m = await mesa4()
    const llave = `llave-${randomUUID()}`
    const primera = await splitOrderItems(m.venueId, m.orderId, [m.refresco, m.pozole], m.staffId, { newLocalOrderId: llave })
    const segunda = await splitOrderItems(m.venueId, m.orderId, [m.pozole, m.refresco], m.staffId, { newLocalOrderId: llave })
    expect(segunda).toEqual(primera)
    expect(await cuentasDeLaMesa(m.venueId, m.tableId)).toHaveLength(2)
    expect(await prisma.separacionDeCuenta.count({ where: { venueId: m.venueId } })).toBe(1)
  })

  it('la misma llave con otros productos contesta 409 SEPARAR_LLAVE_CON_OTROS_PRODUCTOS', async () => {
    const m = await mesa4()
    const llave = `llave-${randomUUID()}`
    await splitOrderItems(m.venueId, m.orderId, [m.refresco, m.pozole], m.staffId, { newLocalOrderId: llave })
    await expect(splitOrderItems(m.venueId, m.orderId, [m.refresco], m.staffId, { newLocalOrderId: llave })).rejects.toMatchObject({
      statusCode: 409,
      code: 'SEPARAR_LLAVE_CON_OTROS_PRODUCTOS',
    })
    expect(await cuentasDeLaMesa(m.venueId, m.tableId)).toHaveLength(2)
  })

  it('una llave cerrada sin efecto en la cola no se aplica después por la llamada directa', async () => {
    const m = await mesa4()
    const llave = `llave-${randomUUID()}`
    await prisma.posSyncIntent.create({
      data: {
        venueId: m.venueId,
        deviceId: 'tableta-1',
        type: 'SPLIT_ORDER',
        idempotencyKey: randomUUID(),
        status: 'REJECTED',
        errorCode: 'ITEMS_NOT_RESOLVED',
        localRefCreado: llave,
        origenOrderId: m.orderId,
      },
    })
    await expect(
      splitOrderItems(m.venueId, m.orderId, [m.refresco, m.pozole], m.staffId, { newLocalOrderId: llave }),
    ).rejects.toMatchObject({ statusCode: 409, code: 'ITEMS_NOT_RESOLVED' })
    expect(await cuentasDeLaMesa(m.venueId, m.tableId)).toHaveLength(1)
    expect(await prisma.orderItem.count({ where: { orderId: m.orderId } })).toBe(3)
  })

  it('la repetición no choca con la mesa que cambió después', async () => {
    const m = await mesa4()
    const llave = `llave-${randomUUID()}`
    const primera = await splitOrderItems(m.venueId, m.orderId, [m.refresco, m.pozole], m.staffId, { newLocalOrderId: llave })
    // Otro aparato abre otra cuenta en la misma mesa.
    await prisma.order.create({
      data: {
        venueId: m.venueId,
        tableId: m.tableId,
        orderNumber: randomUUID(),
        servedById: m.staffId,
        subtotal: 0,
        taxAmount: 0,
        total: 0,
        contratoDePrecio: 'IVA_INCLUIDO',
      },
    })
    await expect(splitOrderItems(m.venueId, m.orderId, [m.refresco, m.pozole], m.staffId, { newLocalOrderId: llave })).resolves.toEqual(
      primera,
    )
  })

  it('bajar a 5 comensales no borra ni duplica las partes del servicio', async () => {
    const m = await mesa4()
    const r = await splitOrderItems(m.venueId, m.orderId, [m.refresco, m.pozole], m.staffId)
    for (const covers of [5, 6]) {
      for (const id of [m.orderId, r.created.id]) {
        await prisma.order.update({ where: { id }, data: { covers } })
        await syncAutomaticServiceCharges(m.venueId, id)
      }
      const cargos = await prisma.orderServiceCharge.findMany({
        where: { orderId: { in: [m.orderId, r.created.id] } },
        select: { orderId: true, amount: true },
        take: 10,
      })
      expect(cargos).toHaveLength(2)
      expect(Number(cargos.find(c => c.orderId === m.orderId)!.amount)).toBe(10.8)
      expect(Number(cargos.find(c => c.orderId === r.created.id)!.amount)).toBe(11.7)
    }
  })

  it('con abono rechaza con «Esta cuenta ya tiene un cobro registrado: ya no se puede separar.»', async () => {
    const m = await mesa4()
    await prisma.order.update({ where: { id: m.orderId }, data: { paymentStatus: 'PARTIAL' } })
    expect(CUENTA_CON_COBRO_SIN_SEPARAR).toBe('Esta cuenta ya tiene un cobro registrado: ya no se puede separar.')
    await expect(splitOrderItems(m.venueId, m.orderId, [m.refresco], m.staffId)).rejects.toMatchObject({
      message: CUENTA_CON_COBRO_SIN_SEPARAR,
    })
    expect(await cuentasDeLaMesa(m.venueId, m.tableId)).toHaveLength(1)
  })

  it('sigue rechazando premio, vales, cortesía de cuenta, cargo manual y descuento con IVA anterior', async () => {
    // Premio de sellos ligado al descuento.
    const conPremio = await mesa4()
    const customer = await prisma.customer.create({ data: { venueId: conPremio.venueId, firstName: 'Ana' }, select: { id: true } })
    const cartilla = await prisma.stampCard.create({
      data: { customerId: customer.id, venueId: conPremio.venueId, cycle: 1, stampsRequired: 5, stampsEarned: 5, completedAt: new Date() },
      select: { id: true },
    })
    await prisma.stampReward.create({
      data: {
        stampCardId: cartilla.id,
        customerId: customer.id,
        venueId: conPremio.venueId,
        rewardType: 'FIXED_AMOUNT',
        rewardValue: 30,
        rewardLabel: '$30 de premio',
        orderDiscountId: conPremio.filaDescuentoId,
      },
    })
    await expect(splitOrderItems(conPremio.venueId, conPremio.orderId, [conPremio.pozole], conPremio.staffId)).rejects.toMatchObject({
      message: QUITA_LOS_DESCUENTOS,
    })

    // Vales de mostrador.
    const conVales = await mesa4()
    await prisma.orderItem.update({ where: { id: conVales.tacos }, data: { releasedAreaTicketLineId: cuid() } })
    await expect(splitOrderItems(conVales.venueId, conVales.orderId, [conVales.pozole], conVales.staffId)).rejects.toMatchObject({
      code: 'AREA_TICKET_ORDER_NOT_SPLITTABLE',
    })

    // Cortesía de toda la cuenta.
    const conCortesia = await mesa4()
    await prisma.orderDiscount.create({
      data: { orderId: conCortesia.orderId, type: 'COMP', name: 'Cortesía', value: 100, amount: 5, isComp: true },
    })
    await expect(
      splitOrderItems(conCortesia.venueId, conCortesia.orderId, [conCortesia.pozole], conCortesia.staffId),
    ).rejects.toMatchObject({ message: QUITA_LOS_DESCUENTOS })

    // Cargo por servicio puesto a mano.
    const conCargoManual = await mesa4()
    await prisma.orderServiceCharge.updateMany({ where: { orderId: conCargoManual.orderId }, data: { isAutomatic: false } })
    await expect(
      splitOrderItems(conCargoManual.venueId, conCargoManual.orderId, [conCargoManual.pozole], conCargoManual.staffId),
    ).rejects.toMatchObject({ message: 'Quita los cobros por servicio antes de separar la cuenta.' })

    // Descuento que restó IVA con la regla anterior (sin la marca de la regla vigente).
    const conIvaAnterior = await mesaConIvaAparte()
    await prisma.orderDiscount.update({
      where: { id: conIvaAnterior.filaDescuentoId },
      data: { reparto: Prisma.DbNull },
    })
    await expect(
      splitOrderItems(conIvaAnterior.venueId, conIvaAnterior.orderId, [conIvaAnterior.pozole], conIvaAnterior.staffId),
    ).rejects.toMatchObject({ code: 'DESCUENTO_CON_IVA_ANTERIOR' })

    for (const m of [conPremio, conVales, conCortesia, conCargoManual, conIvaAnterior]) {
      expect(await cuentasDeLaMesa(m.venueId, m.tableId)).toHaveLength(1)
    }
  })

  it('dos aparatos separan lo mismo a la vez: uno gana, el otro rechaza sin dejar productos en tres cuentas', async () => {
    const m = await mesa4()
    const resultados = await Promise.allSettled([
      splitOrderItems(m.venueId, m.orderId, [m.refresco, m.pozole], m.staffId, { newLocalOrderId: `a-${randomUUID()}` }),
      splitOrderItems(m.venueId, m.orderId, [m.refresco, m.pozole], m.staffId, { newLocalOrderId: `b-${randomUUID()}` }),
    ])
    expect(resultados.filter(r => r.status === 'fulfilled')).toHaveLength(1)
    expect(resultados.filter(r => r.status === 'rejected')).toHaveLength(1)
    const cuentas = await cuentasDeLaMesa(m.venueId, m.tableId)
    expect(cuentas).toHaveLength(2)
    const renglones = await prisma.orderItem.findMany({
      where: { orderId: { in: cuentas.map(c => c.id) } },
      select: { id: true },
      take: 10,
    })
    expect(renglones).toHaveLength(3)
    const totales = await Promise.all(cuentas.map(c => dinero(c.id)))
    expect(totales.reduce((s, t) => s + Number(t.total), 0)).toBeCloseTo(247.5, 2)
  })

  it('dos aparatos a la vez con un producto en común: uno separa todo lo suyo y el otro, nada', async () => {
    const m = await mesa4()
    const cafe = await renglon(m.orderId, 'Café', 50, 0, 4)
    expect((await recalcular(m.orderId)).total).toBe(297)
    const pedidos = [
      { itemIds: [m.refresco, m.pozole], opciones: { newLocalOrderId: `a-${randomUUID()}` } }, // el POS
      { itemIds: [m.refresco, cafe], opciones: {} }, // la terminal, sin llave
    ]
    const separar = (p: (typeof pedidos)[number]) => splitOrderItems(m.venueId, m.orderId, p.itemIds, m.staffId, p.opciones)
    const resultados = await Promise.allSettled(pedidos.map(separar))
    const gana = resultados.findIndex(r => r.status === 'fulfilled')
    expect(resultados[1 - gana].status).toBe('rejected') // casi siempre 503: la mesa cambió mientras esperaba el candado
    // Vuelve a intentarlo: tampoco se lleva lo que quedó de lo suyo.
    await expect(separar(pedidos[1 - gana])).rejects.toMatchObject({ statusCode: 400, code: 'SPLIT_ITEM_NOT_IN_SOURCE' })

    const cuentas = await cuentasDeLaMesa(m.venueId, m.tableId)
    expect(cuentas).toHaveLength(2)
    const nueva = cuentas.find(c => c.id !== m.orderId)!.id
    const separados = await prisma.orderItem.findMany({ where: { orderId: nueva }, select: { id: true }, take: 10 })
    expect(separados.map(r => r.id).sort()).toEqual([...pedidos[gana].itemIds].sort())
    expect(await prisma.orderItem.count({ where: { orderId: m.orderId } })).toBe(2)
    const totales = await Promise.all(cuentas.map(c => dinero(c.id)))
    expect(totales.reduce((s, t) => s + Number(t.total), 0)).toBeCloseTo(297, 2)
  })
})

casosAlLeerLaCuenta('el POS', getOrder)
afterAll(borrarLasMesas)
