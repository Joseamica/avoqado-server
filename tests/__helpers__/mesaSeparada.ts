/**
 * La Mesa 4 de «Separar cuenta» (hz:cf2c4372:D4), contra PostgreSQL real: 6 comensales, Tacos $120 + Refresco $40 + Pozole $90 = $250, un
 * descuento de cuenta (el cupón de 10 %, −12/−4/−9) y el servicio automático de 10 % (+10.80/+3.60/+8.10). Al separar Refresco y Pozole,
 * «Mesa 4» queda en $118.80 y «Mesa 4 - 2» en $128.70. Lo comparten `separarCuentaDespues`, `agregarDespuesDeSeparar`
 * y `deshacerSeparacion`.
 *
 * Una aplicación, importes por producto (founder, 21-dic-2026, «T-S»): docs/superpowers/specs/2026-12-20-separar-cuenta-un-solo-camino-design.md
 */
import { randomUUID } from 'crypto'
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import type { TxConReintento } from '@/utils/serializableRetry'
import { splitOrderItems, splitOrderItemsInTransaction } from '@/services/mobile/order.mobile.service'
import { recalculateOrderTotals } from '@/services/mobile/comp-item.mobile.service'
import { addItemsToOrder } from '@/services/tpv/order.tpv.service'
import { nuevoRepartoDeCuenta } from '@/services/shared/repartoDescuento'

const venues: string[] = []

export async function negocio() {
  const venueId = `separar-despues-${randomUUID()}`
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

export async function renglon(
  orderId: string,
  nombre: string,
  total: number,
  iva: number,
  segundo: number,
  extra: Partial<Prisma.OrderItemUncheckedCreateInput> = {},
) {
  const r = await prisma.orderItem.create({
    data: {
      orderId,
      productName: nombre,
      quantity: 1,
      unitPrice: total,
      total,
      taxAmount: iva,
      createdAt: new Date(Date.UTC(2026, 11, 21, 12, 0, segundo)),
      ...extra,
    },
    select: { id: true },
  })
  return r.id
}

export const recalcular = (orderId: string) => prisma.$transaction(tx => recalculateOrderTotals(orderId, 0, 0, tx))

/** Mesa 4 con servicio y, si se pide, el cupón de 10 %: $247.50 (sin cupón, $275). `descuentos`: otras filas de cuenta en lugar del cupón. */
export async function mesa4({
  conCupon = true,
  descuentos = [],
  total = conCupon ? 247.5 : 275,
}: {
  conCupon?: boolean
  descuentos?: Array<Omit<Prisma.OrderDiscountUncheckedCreateInput, 'orderId'>>
  total?: number
} = {}) {
  const { venueId, staffId, tableId } = await negocio()
  const regla = await prisma.serviceCharge.create({
    data: { venueId, name: 'Servicio 10 % desde 6 personas', type: 'PERCENTAGE', value: 10, taxable: true, autoApplyMinCovers: 6 },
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
  if (conCupon) {
    const descuento = await prisma.discount.create({
      data: { venueId, name: 'Cupón 10 %', type: 'PERCENTAGE', value: 10, scope: 'ORDER', maxTotalUses: 100, currentUses: 10 },
      select: { id: true },
    })
    const cupon = await prisma.couponCode.create({
      data: { discountId: descuento.id, code: `MESA10-${randomUUID()}`, maxUses: 50, currentUses: 49 },
      select: { id: true },
    })
    await prisma.orderDiscount.create({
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
    })
  }
  for (const d of descuentos) await prisma.orderDiscount.create({ data: { ...d, orderId: orden.id } })
  await prisma.orderServiceCharge.create({
    data: {
      orderId: orden.id,
      serviceChargeId: regla.id,
      name: 'Servicio 10 % desde 6 personas',
      type: 'PERCENTAGE',
      value: 10,
      amount: 25,
      taxable: true,
      isAutomatic: true,
    },
  })
  const antes = await recalcular(orden.id)
  expect(antes.total).toBe(total) // la mesa del ejemplo sí se armó
  return { venueId, staffId, tableId, orderId: orden.id, tacos, refresco, pozole }
}

/** Mesa con IVA aparte: Tacos $120.30 + Pozole $120.30, IVA 19.25 cada uno, 10 % de cuenta que resta IVA (3.85): IVA 34.65. */
export async function mesaConIvaAparte() {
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
  await prisma.orderDiscount.create({
    data: { orderId: orden.id, type: 'PERCENTAGE', name: '10 %', value: 10, amount: 24.06, reparto: reparto as Prisma.InputJsonValue },
  })
  await recalcular(orden.id)
  const armada = await prisma.order.findUniqueOrThrow({ where: { id: orden.id }, select: { taxAmount: true } })
  expect(Number(armada.taxAmount)).toBe(34.65)
  return { venueId, staffId, tableId, orderId: orden.id, tacos, pozole }
}

/** Separa Refresco y Pozole de la Mesa 4: devuelve el id de «Mesa 4 - 2». */
export async function separarRefrescoYPozole(m: Awaited<ReturnType<typeof mesa4>>) {
  const r = await splitOrderItems(m.venueId, m.orderId, [m.refresco, m.pozole], m.staffId, { newLocalOrderId: `llave-${randomUUID()}` })
  return r.created.id
}

export const dinero = (id: string) =>
  prisma.order.findUniqueOrThrow({
    where: { id },
    select: { total: true, discountAmount: true, serviceChargeAmount: true, taxAmount: true, subtotal: true, version: true },
  })
export const parteDeDescuento = (orderId: string) =>
  prisma.orderDiscount.findFirstOrThrow({
    where: { orderId, aplicacionId: { not: null } },
    select: { amount: true, reparto: true, taxReduction: true },
  })
export const parteDeCargo = (orderId: string) =>
  prisma.orderServiceCharge.findFirstOrThrow({ where: { orderId }, select: { amount: true, renglones: true, aplicacionId: true } })

export const linea = (customName: string, pesos: number) => ({ customName, customUnitPriceCents: Math.round(pesos * 100), quantity: 1 })

/** Una ronda del POS (la tablet manda sólo lo nuevo). Devuelve los ids de sus renglones, en su orden. */
export async function ronda(venueId: string, orderId: string, ...productos: Array<[nombre: string, pesos: number]>) {
  const antes = await prisma.orderItem.findMany({ where: { orderId }, select: { id: true }, take: 50 })
  const lineas = productos.map(([nombre, pesos]) => linea(nombre, pesos))
  const { version } = await dinero(orderId)
  await addItemsToOrder(venueId, orderId, lineas, version, true, undefined, undefined, { sincronizarCargosAutomaticos: true })
  const nuevos = await prisma.orderItem.findMany({
    where: { orderId, id: { notIn: antes.map(r => r.id) } },
    select: { id: true },
    orderBy: { id: 'asc' },
    take: 50,
  })
  return nuevos.map(r => r.id)
}
export const cerveza = async (venueId: string, orderId: string) => (await ronda(venueId, orderId, ['Cerveza', 100]))[0]

/** Un combo de `pesos` ya resuelto en la cuenta (su instancia y su renglón). */
export async function combo(venueId: string, orderId: string, pesos: number) {
  const promocion = await prisma.promotion.create({
    data: { venueId, name: 'Combo', type: 'BUNDLE', pricingMode: 'FIXED_TOTAL' },
    select: { id: true },
  })
  const cents = Math.round(pesos * 100)
  const instancia = await prisma.orderPromotion.create({
    data: {
      orderId,
      promotionId: promocion.id,
      instanceId: randomUUID(),
      snapshotJson: { name: 'Combo' },
      grossCents: cents,
      discountCents: 0,
      netCents: cents,
    },
    select: { id: true },
  })
  const id = await renglon(orderId, 'Combo', pesos, 0, 30, { orderPromotionId: instancia.id })
  await recalcular(orderId)
  return id
}

/** Una promesa que se cumple a mano, para detener una transacción de verdad en medio. */
export function pausa() {
  let seguir!: () => void
  const espera = new Promise<void>(r => (seguir = r))
  return { espera, seguir }
}
/** Espera a que otra conexión esté detenida por un candado en esta base. */
export async function hastaQueAlguienEspere() {
  for (let i = 0; i < 100; i += 1) {
    const [{ n }] = await prisma.$queryRaw<Array<{ n: number }>>`
      SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`
    if (n > 0) return
    await new Promise(r => setTimeout(r, 50))
  }
  throw new Error('nadie se detuvo en un candado')
}
/** La llamada directa que ya separó dentro de su transacción y se detiene antes de confirmarla. */
export function directaLenta(m: Awaited<ReturnType<typeof mesa4>>, opciones: Parameters<typeof splitOrderItemsInTransaction>[6] = {}) {
  const { espera: adentro, seguir: avisar } = pausa()
  const { espera, seguir } = pausa()
  const directa = prisma.$transaction(
    async tx => {
      const r = await splitOrderItemsInTransaction(
        tx as TxConReintento,
        m.venueId,
        m.orderId,
        [m.refresco, m.pozole],
        m.staffId,
        false,
        opciones,
      )
      avisar()
      await espera
      return r
    },
    { timeout: 30_000 },
  )
  return { adentro, seguir, directa }
}

/** El `afterAll` de quien usa estas mesas. */
export async function borrarLasMesas() {
  if (venues.length === 0) return
  const ordenes = (await prisma.order.findMany({ where: { venueId: { in: venues } }, select: { id: true }, take: 500 })).map(o => o.id)
  await prisma.separacionDeCuenta.deleteMany({ where: { venueId: { in: venues } } })
  await prisma.orderAction.deleteMany({ where: { orderId: { in: ordenes } } })
  await prisma.orderDiscount.deleteMany({ where: { orderId: { in: ordenes } } })
  await prisma.orderServiceCharge.deleteMany({ where: { orderId: { in: ordenes } } })
  await prisma.orderItem.deleteMany({ where: { orderId: { in: ordenes } } })
  await prisma.table.updateMany({ where: { venueId: { in: venues } }, data: { currentOrderId: null } })
  await prisma.order.deleteMany({ where: { id: { in: ordenes }, payments: { none: {} } } }) // la cobrada se queda como evidencia
  await prisma.$disconnect()
}
