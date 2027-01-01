/**
 * 🔴 DINERO, contra Postgres REAL y con los servicios reales · hz:2eb4740a:D15.
 *
 * El dueño marca un descuento para que la caja lo ponga sola; el servicio de una cita entraba a precio completo porque esa cuenta la arma el
 * SERVIDOR al marcar la llegada. Cuenta la hora de la CITA, no la de la llegada, y la rebaja nunca se come lo que la clienta ya pagó.
 *
 * Correr: npx jest --selectProjects integration --testPathPattern descuento-automatico-en-la-cita --ci
 */
import { randomUUID } from 'crypto'
import { Prisma } from '@prisma/client'
import { formatInTimeZone } from 'date-fns-tz'
import prisma from '@/utils/prismaClient'
import { addAttendee } from '@/services/dashboard/classSession.dashboard.service'
import { issueRefund } from '@/services/dashboard/refund.dashboard.service'
import { updateReservation } from '@/services/dashboard/reservation.dashboard.service'
import { loadOrderForCfdiFromDb } from '@/services/fiscal/cfdi.service'
import { payCashOrder, removeOrderDiscount } from '@/services/mobile/order.mobile.service'
import { applyServiceCharge } from '@/services/mobile/service-charge.mobile.service'
import { checkInReservationAndOpenOrder, deshacerLlegada } from '@/services/reservation/checkIn.service'
import { depositPayable, pedirEnTx } from '@/services/reservation/anticipoDelPersonal.service'
import { totalDeLaLlegada } from '@/services/reservation/cuentaDeLaLlegada'
import { addItemsToOrder } from '@/services/tpv/order.tpv.service'
import {
  asegurarBaseDePrueba,
  borrarMundoComisiones,
  categoria,
  crearMundoComisiones,
  type MundoComisiones,
} from '../commission/_mundoComisiones'
import { pagarConPaquete } from './_pagarConPaquete'

jest.mock('@/communication/sockets', () => ({ __esModule: true, default: { getBroadcastingService: jest.fn(() => null) } }))
jest.mock('@/communication/rabbitmq/gcal-push-consumer', () => ({
  __esModule: true,
  publishPushNotification: jest.fn(async () => undefined),
}))

const MINUTO = 60_000
let m: MundoComisiones
let cabello: string
let n = 0

beforeAll(asegurarBaseDePrueba)
beforeEach(async () => {
  m = await crearMundoComisiones('automatico-cita')
  cabello = await categoria(m)
})
afterEach(async () => {
  if (!m?.venueId) return
  await prisma.creditTransaction.deleteMany({ where: { venueId: m.venueId } })
  await prisma.creditPackPurchase.deleteMany({ where: { venueId: m.venueId } })
  await prisma.creditPack.deleteMany({ where: { venueId: m.venueId } })
  await prisma.reservation.deleteMany({ where: { venueId: m.venueId } })
  await prisma.classSession.deleteMany({ where: { venueId: m.venueId } })
  await prisma.orderDiscount.deleteMany({ where: { order: { venueId: m.venueId } } })
  await prisma.fiscalEmisor.deleteMany({ where: { venueId: m.venueId } })
  await borrarMundoComisiones(m)
  await prisma.discount.deleteMany({ where: { venueId: m.venueId } })
  await prisma.serviceCharge.deleteMany({ where: { venueId: m.venueId } })
})

/** La hora del negocio dentro de tantos minutos, como la guarda un descuento. Una ventana que cruza la medianoche también vale. */
const aLas = (enMinutos: number) => formatInTimeZone(new Date(Date.now() + enMinutos * MINUTO), 'America/Mexico_City', 'HH:mm')
/** La cita es dentro de una hora. Estas ventanas cubren sólo la hora de la cita, o sólo la de la llegada (ahora). */
const LA_CITA = () => ({ timeFrom: aLas(40), timeUntil: aLas(80) })
const LA_LLEGADA = () => ({ timeFrom: aLas(-20), timeUntil: aLas(20) })

const servicio = async (price: number, extra: Partial<Prisma.ProductUncheckedCreateInput> = {}) =>
  (
    await prisma.product.create({
      data: {
        venueId: m.venueId,
        categoryId: cabello,
        name: `Servicio ${++n}`,
        sku: `${m.key}-${n}`,
        price,
        type: 'APPOINTMENTS_SERVICE',
        ...extra,
      },
    })
  ).id
/** El DUEÑO marca «Caja» en un descuento de 20 %. */
const marca = async (extra: Partial<Prisma.DiscountUncheckedCreateInput> = {}) =>
  (
    await prisma.discount.create({
      data: { venueId: m.venueId, name: 'Martes de corte', type: 'PERCENTAGE', value: 20, scope: 'ITEM', autoApplyInPos: true, ...extra },
    })
  ).id
/** El DUEÑO marca «Caja» en un descuento de pesos por pieza. Directo en la base: por el panel todavía no se puede prender. */
const marcaMonto = (value: number, extra: Partial<Prisma.DiscountUncheckedCreateInput> = {}) =>
  marca({ type: 'FIXED_AMOUNT', value, ...extra })
async function cita(productId: string, extra: Partial<Prisma.ReservationUncheckedCreateInput> = {}): Promise<string> {
  const startsAt = new Date(Date.now() + 60 * MINUTO)
  const endsAt = new Date(startsAt.getTime() + 60 * MINUTO)
  return (
    await prisma.reservation.create({
      data: {
        venueId: m.venueId,
        confirmationCode: `${m.key}-${++n}`,
        startsAt,
        endsAt,
        blockedEndsAt: endsAt,
        duration: 60,
        status: 'CONFIRMED',
        productId,
        guestName: 'Ana',
        ...extra,
      },
    })
  ).id
}
const pagado = (monto: number) => ({
  depositAmount: monto,
  depositStatus: 'PAID' as const,
  depositPaidAt: new Date(),
  depositProcessorRef: `pi_itest_${m.key}_${++n}`,
})
const RECEPCION = () => ({
  venueId: m.venueId,
  actor: { type: 'HUMAN' as const, staffId: m.owner },
  source: 'DASHBOARD' as const,
  now: new Date(),
})
const guardada = (id: string) =>
  prisma.order.findUniqueOrThrow({
    where: { id },
    include: { items: { orderBy: { createdAt: 'asc' } }, orderDiscounts: { orderBy: { createdAt: 'asc' } }, payments: true },
  })
const enPesos = (d: Prisma.Decimal | null) => d?.toFixed(2)
/** Subtotal, rebaja, total y lo que falta por cobrar. */
const dinero = (o: Awaited<ReturnType<typeof guardada>>) => [o.subtotal, o.discountAmount, o.total, o.remainingBalance].map(enPesos)
/** Qué dice cada fila: su tipo, lo que rebaja por pieza, lo que rebajó y de cuál descuento es. */
const filas = (o: Awaited<ReturnType<typeof guardada>>) =>
  o.orderDiscounts.map(d => [d.type, enPesos(d.value), enPesos(d.amount), d.discountId])
/** RECEPCIÓN toca «Marcar llegada». Lo que dijo el total previsto es lo que cobra la cuenta. */
async function llega(reservationId: string) {
  const previsto = await prisma.$transaction(tx => totalDeLaLlegada(tx, { venueId: m.venueId, reservationId }))
  const r = await checkInReservationAndOpenOrder({ reservationId, ...RECEPCION() })
  expect(r.orderError).toBeUndefined()
  const cuenta = await guardada(r.orderId!)
  expect(enPesos(previsto)).toBe(enPesos(cuenta.total))
  return cuenta
}
/** De una clase dentro de una hora: la dan de alta con «ya está aquí» y su cuenta nace en ese momento. */
async function llegaALaClase(productId: string, partySize: number) {
  const startsAt = new Date(Date.now() + 60 * MINUTO)
  const endsAt = new Date(startsAt.getTime() + 60 * MINUTO)
  const clase = await prisma.classSession.create({
    data: { venueId: m.venueId, productId, startsAt, endsAt, duration: 60, capacity: 10, status: 'SCHEDULED' },
  })
  const { orderId } = await addAttendee(m.venueId, clase.id, { guestName: 'Ana', partySize, checkInImmediately: true } as never, m.owner)
  return guardada(orderId!)
}
const usos = async (id: string) => (await prisma.discount.findUnique({ where: { id } }))?.currentUses

describe('🔴 la cuenta de la cita nace con el descuento que toca a la hora de la cita', () => {
  it('Corte de $300 con 20 %: nace en $240, con su fila, su liga y un uso', async () => {
    const corte = await servicio(300)
    const id = await marca({ targetItemIds: [corte], ...LA_CITA() })

    const cuenta = await llega(await cita(corte))

    expect(dinero(cuenta)).toEqual(['300.00', '60.00', '240.00', '240.00'])
    // El renglón guarda su precio completo y la rebaja aparte, como en Cobrar y en Mesas.
    expect(cuenta.items.map(i => [enPesos(i.unitPrice), enPesos(i.total), enPesos(i.discountAmount), i.appliedDiscountId])).toEqual([
      ['300.00', '300.00', '60.00', id],
    ])
    expect(cuenta.orderDiscounts).toHaveLength(1)
    expect(cuenta.orderDiscounts[0]).toMatchObject({
      discountId: id,
      name: 'Martes de corte',
      type: 'PERCENTAGE',
      isAutomatic: true,
      isManual: false,
      usoContado: true,
      appliedById: null,
      appliedToItemIds: [cuenta.items[0].id],
    })
    expect([cuenta.orderDiscounts[0].value, cuenta.orderDiscounts[0].amount].map(enPesos)).toEqual(['20.00', '60.00'])
    expect(await usos(id)).toBe(1)
  })

  it('llega a la hora del descuento pero su cita es después: precio completo y sin rastro del descuento', async () => {
    const corte = await servicio(300)
    const id = await marca({ targetItemIds: [corte], ...LA_LLEGADA() })
    const cuenta = await llega(await cita(corte))
    expect(dinero(cuenta)).toEqual(['300.00', '0.00', '300.00', '300.00'])
    expect(cuenta.orderDiscounts).toEqual([])
    expect(cuenta.items[0].appliedDiscountId).toBeNull()
    expect(await usos(id)).toBe(0)
  })

  // hz:2eb4740a:D14 · 20 % para todos y 30 % sólo para su grupo.
  it.each([
    ['alguien del grupo: su cuenta nace con el de su grupo', true, true, ['210.00', 1]],
    ['alguien que no es del grupo: el de todos', false, true, ['240.00', 0]],
    ['alguien de un grupo que el dueño eliminó: el de todos', true, false, ['240.00', 0]],
  ])('llega %s', async (_caso, esDelGrupo, active, [total, usosDelGrupo]) => {
    const corte = await servicio(300)
    const grupo = await prisma.customerGroup.create({ data: { venueId: m.venueId, name: 'Mis clientas', active } })
    const customer = await prisma.customer.create({
      data: { venueId: m.venueId, firstName: 'Ana', customerGroupId: esDelGrupo ? grupo.id : null },
    })
    await marca()
    const delGrupo = await marca({ name: 'El de su grupo', value: 30, customerGroupId: grupo.id })
    const cuenta = await llega(await cita(corte, { customerId: customer.id }))
    expect([enPesos(cuenta.total), await usos(delGrupo)]).toEqual([total, usosDelGrupo])
    expect(cuenta.orderDiscounts.map(d => d.name)).toEqual([usosDelGrupo ? 'El de su grupo' : 'Martes de corte'])
  })

  it.each([
    ['otro servicio', () => ({ targetItemIds: ['otro'] })],
    ['«Caja» sin marcar', () => ({ autoApplyInPos: false })],
    ['apagado', () => ({ active: false })],
    ['con aprobación de un gerente', () => ({ requiresApproval: true })],
  ])('%s: la cuenta nace como hoy', async (_caso, cambio) => {
    await marca(cambio())
    expect(dinero(await llega(await cita(await servicio(300))))).toEqual(['300.00', '0.00', '300.00', '300.00'])
  })

  it('por categoría, y sólo el servicio que participa: dos servicios, una rebaja', async () => {
    const unas = await categoria(m)
    const [corte, manicure] = [await servicio(300), await servicio(200, { categoryId: unas })]
    await marca({ scope: 'CATEGORY', targetCategoryIds: [cabello] })
    const cuenta = await llega(await cita(corte, { productIds: [corte, manicure] }))
    expect(dinero(cuenta)).toEqual(['500.00', '60.00', '440.00', '440.00'])
    expect(cuenta.orderDiscounts.map(d => d.appliedToItemIds)).toEqual([[cuenta.items.find(i => i.productId === corte)!.id]])
  })

  it('tres personas con un extra de $50: el 20 % va sobre $1,050, como en Cobrar', async () => {
    const corte = await servicio(300)
    await marca()
    const id = await cita(corte, { partySize: 3 })
    await prisma.reservationModifier.create({ data: { reservationId: id, productId: corte, name: 'Tratamiento', quantity: 1, price: 50 } })
    expect(dinero(await llega(id))).toEqual(['1050.00', '210.00', '840.00', '840.00'])
  })

  it('el dueño subió el precio después de que reservó: el 20 % va sobre el precio de cuando reservó', async () => {
    const corte = await servicio(300)
    await marca()
    await new Promise(r => setTimeout(r, 15)) // el historial de precios se fecha en milisegundos
    const id = await cita(corte)
    await new Promise(r => setTimeout(r, 15))
    await prisma.product.update({ where: { id: corte }, data: { price: 350 } })
    expect(dinero(await llega(id))).toEqual(['300.00', '60.00', '240.00', '240.00'])
  })

  it('la promoción terminó entre la hora de su cita y su llegada: la clienta que llega tarde la conserva', async () => {
    await marca({ validUntil: new Date(Date.now() - 5 * MINUTO) })
    const tarde = { startsAt: new Date(Date.now() - 10 * MINUTO), endsAt: new Date(Date.now() + 50 * MINUTO) }
    expect(dinero(await llega(await cita(await servicio(300), tarde)))).toEqual(['300.00', '60.00', '240.00', '240.00'])
  })

  it('99.99 % de $10 redondea a los $10: la cuenta nace en un centavo, nunca desaparece la venta', async () => {
    const id = await marca({ value: 99.99 })
    const cuenta = await llega(await cita(await servicio(10)))
    expect(dinero(cuenta)).toEqual(['10.00', '9.99', '0.01', '0.01'])
    expect(await usos(id)).toBe(1)
  })

  // En punto flotante, 5250 × 10.2 / 100 = 535.4999…: la clienta pagaba un centavo de más.
  it.each([
    [52.5, 10.2, '5.36', '47.14'],
    [62.5, 10.04, '6.28', '56.22'],
  ])('$%d con %d %% queda en medio centavo: se redondea a favor de la clienta', async (precio, value, rebaja, total) => {
    await marca({ value })
    expect(dinero(await llega(await cita(await servicio(precio))))).toEqual([precio.toFixed(2), rebaja, total, total])
  })

  it('una clase con «ya está aquí» también, con la hora de la clase', async () => {
    const yoga = await servicio(250, { type: 'CLASS' })
    const id = await marca({ targetItemIds: [yoga], ...LA_CITA() })
    expect(dinero(await llegaALaClase(yoga, 1))).toEqual(['250.00', '50.00', '200.00', '200.00'])
    expect(await usos(id)).toBe(1)
  })
})

describe('🔴 hz:2eb4740a:D14 · «$50 menos» en cada servicio de la cita', () => {
  const QUINCE_MENOS = { type: 'FIXED_AMOUNT', value: 15 } as const

  it('Corte de $300: nace en $250, con su fila en pesos, su liga y un uso', async () => {
    const corte = await servicio(300)
    const id = await marcaMonto(50, { targetItemIds: [corte], ...LA_CITA() })
    const cuenta = await llega(await cita(corte))

    expect(dinero(cuenta)).toEqual(['300.00', '50.00', '250.00', '250.00'])
    const [renglon] = cuenta.items
    expect([renglon.unitPrice, renglon.total, renglon.discountAmount].map(enPesos)).toEqual(['300.00', '300.00', '50.00'])
    expect(renglon).toMatchObject({ appliedDiscountId: id, isCortesia: false })
    expect(filas(cuenta)).toEqual([['FIXED_AMOUNT', '50.00', '50.00', id]])
    expect(cuenta.orderDiscounts[0]).toMatchObject({
      name: 'Martes de corte',
      isAutomatic: true,
      isManual: false,
      isComp: false,
      usoContado: true,
      appliedById: null,
      appliedToItemIds: [renglon.id],
      reparto: { alcance: 'DIRIGIDO', espejo: true, renglones: { [renglon.id]: 5000 } },
    })
    expect(await usos(id)).toBe(1)
  })

  it('un servicio de $8 con «$10 menos»: la cuenta nace en un centavo, nunca desaparece la venta', async () => {
    const id = await marcaMonto(10)
    const cuenta = await llega(await cita(await servicio(8)))
    expect(dinero(cuenta)).toEqual(['8.00', '7.99', '0.01', '0.01'])
    expect(filas(cuenta)).toEqual([['FIXED_AMOUNT', '10.00', '7.99', id]])
    expect(await usos(id)).toBe(1)
  })

  it('una clase de $250 para tres: $50 por lugar, en un renglón y un uso', async () => {
    const id = await marcaMonto(50)
    const cuenta = await llegaALaClase(await servicio(250, { type: 'CLASS' }), 3)
    expect(dinero(cuenta)).toEqual(['750.00', '150.00', '600.00', '600.00'])
    expect(cuenta.items.map(i => [i.quantity, enPesos(i.discountAmount)])).toEqual([[3, '150.00']])
    expect(filas(cuenta)).toEqual([['FIXED_AMOUNT', '50.00', '150.00', id]])
    expect(await usos(id)).toBe(1)
  })

  it('dos personas y una paga con su paquete, con un extra de $50 cada una: a la del paquete le rebaja el extra y a la otra su servicio', async () => {
    const corte = await servicio(200)
    const id = await marcaMonto(50, { targetItemIds: [corte] })
    const reservationId = await cita(corte, { partySize: 2 })
    await prisma.reservationModifier.create({ data: { reservationId, productId: corte, name: 'Tratamiento', quantity: 1, price: 50 } })
    const { venueId } = m
    const customer = await prisma.customer.create({ data: { venueId, firstName: 'Ana' } })
    const paquete = await prisma.creditPack.create({ data: { venueId, name: '5 cortes', price: 1000 } })
    await pagarConPaquete({ venueId, customerId: customer.id, creditPackId: paquete.id, productId: corte }, reservationId)

    const cuenta = await llega(reservationId)
    expect(dinero(cuenta)).toEqual(['300.00', '100.00', '200.00', '200.00'])
    // La del paquete sólo paga su extra; la otra, su servicio y su extra. Cada una con su fila.
    expect(cuenta.items.map(i => [i.total, i.discountAmount].map(enPesos)).sort((a, b) => Number(a[0]) - Number(b[0]))).toEqual([
      ['50.00', '50.00'],
      ['250.00', '50.00'],
    ])
    expect(filas(cuenta)).toEqual([
      ['FIXED_AMOUNT', '50.00', '50.00', id],
      ['FIXED_AMOUNT', '50.00', '50.00', id],
    ])
    expect(cuenta.orderDiscounts.map(d => d.appliedToItemIds.length)).toEqual([1, 1])
    expect(cuenta.orderDiscounts.flatMap(d => d.appliedToItemIds).sort()).toEqual(cuenta.items.map(i => i.id).sort())
    expect(await usos(id)).toBe(2)
  })

  // Se elige con el precio SIN extras (uno de $0 compite como si costara un centavo); la rebaja va sobre todo lo que se cobra, extra incluido.
  it.each([
    [0, '10 % y 20 %: gana el 20 %', [{ value: 10 }, { value: 20 }], ['PERCENTAGE', '20.00', '10.00'], '40.00'],
    [0, '20 % y «$15 menos»: gana el monto', [{ value: 20 }, QUINCE_MENOS], ['FIXED_AMOUNT', '15.00', '15.00'], '35.00'],
    [60, '20 % y «$15 menos»: gana el monto', [{ value: 20 }, QUINCE_MENOS], ['FIXED_AMOUNT', '15.00', '15.00'], '95.00'],
  ] as const)('un servicio de $%d con un extra de $50, con %s', async (precio, _caso, [pierde, gana], fila, total) => {
    const conExtra = await servicio(precio)
    const [perdedor, ganador] = [await marca(pierde), await marca(gana)]
    const id = await cita(conExtra)
    await prisma.reservationModifier.create({
      data: { reservationId: id, productId: conExtra, name: 'Tratamiento', quantity: 1, price: 50 },
    })
    const cuenta = await llega(id)
    expect(dinero(cuenta)).toEqual([(precio + 50).toFixed(2), fila[2], total, total])
    expect(filas(cuenta)).toEqual([[...fila, ganador]])
    expect([await usos(perdedor), await usos(ganador)]).toEqual([0, 1])
  })

  // Se elige con el precio al que se le cobra, el más bajo de los dos: a $100 ganaría el 20 % y a $60 gana el monto.
  it.each([
    [100, 60, 'gana el monto', ['60.00', '15.00', '45.00', '45.00'], ['FIXED_AMOUNT', '15.00', '15.00']],
    [60, 100, 'gana el monto', ['60.00', '15.00', '45.00', '45.00'], ['FIXED_AMOUNT', '15.00', '15.00']],
    [100, 100, 'gana el 20 %', ['100.00', '20.00', '80.00', '80.00'], ['PERCENTAGE', '20.00', '20.00']],
  ] as const)('reservó a $%d y hoy cuesta $%d, con 20 %% y «$15 menos»: %s', async (alReservar, hoy, _gana, cuentas, fila) => {
    const corte = await servicio(alReservar)
    const ids = { PERCENTAGE: await marca(), FIXED_AMOUNT: await marcaMonto(15) }
    await new Promise(r => setTimeout(r, 15)) // el historial de precios se fecha en milisegundos
    const id = await cita(corte)
    await new Promise(r => setTimeout(r, 15))
    await prisma.product.update({ where: { id: corte }, data: { price: hoy } })
    const cuenta = await llega(id)
    expect(dinero(cuenta)).toEqual(cuentas)
    expect(filas(cuenta)).toEqual([[...fila, ids[fila[0]]]])
  })
})

describe('🔴 con lo que ya pagó en línea', () => {
  const aplicado = async (orderId: string) =>
    (await prisma.activityLog.findMany({ where: { entityId: orderId, action: 'RESERVATION_DEPOSIT_APPLIED' } })).map(a => a.data)

  it.each([
    // [anticipo, subtotal, rebaja, total, falta, lo que no cupo]
    [100, '300.00', '60.00', '240.00', '140.00', undefined],
    [240, '300.00', '60.00', '240.00', '0.00', undefined],
    [280, '300.00', '20.00', '280.00', '0.00', '40.00'],
    [300, '300.00', '0.00', '300.00', '0.00', '60.00'],
  ])(
    'dejó $%i de un Corte de $300 con 20 %%: la cuenta nunca baja de lo que pagó',
    async (anticipo, subtotal, rebaja, total, falta, noCupo) => {
      const corte = await servicio(300)
      const id = await marca()
      const cuenta = await llega(await cita(corte, pagado(anticipo)))
      expect(dinero(cuenta)).toEqual([subtotal, rebaja, total, falta])
      expect(cuenta.payments.map(p => enPesos(p.amount))).toEqual([anticipo.toFixed(2)])
      expect(cuenta.paymentStatus).toBe(falta === '0.00' ? 'PAID' : 'PARTIAL')
      // Todo lo que pagó quedó en su cuenta: nada sin aplicar.
      const [dicho] = (await aplicado(cuenta.id)) as Array<Record<string, unknown>>
      expect(dicho).not.toHaveProperty('notApplied')
      expect(dicho.discountNotApplied).toBe(noCupo)
      expect(cuenta.orderDiscounts).toHaveLength(rebaja === '0.00' ? 0 : 1)
      expect(await usos(id)).toBe(rebaja === '0.00' ? 0 : 1)
    },
  )

  it('hz:2eb4740a:D14 · dejó $280 de un Corte de $300 con «$50 menos»: queda en $280 y dice que $30 no cupieron', async () => {
    const id = await marcaMonto(50)
    const cuenta = await llega(await cita(await servicio(300), pagado(280)))
    expect(dinero(cuenta)).toEqual(['300.00', '20.00', '280.00', '0.00'])
    expect(cuenta.paymentStatus).toBe('PAID')
    expect(filas(cuenta)).toEqual([['FIXED_AMOUNT', '50.00', '20.00', id]])
    expect(await usos(id)).toBe(1)
    const [dicho] = await aplicado(cuenta.id)
    expect(dicho).toMatchObject({ applied: '280.00', discountNotApplied: '30.00' })
    expect(dicho).not.toHaveProperty('notApplied')
  })

  it.each([
    // [anticipo, rebaja de cada servicio]
    [190, ['5.00', '5.00']],
    [199.99, ['0.00', '0.01']],
  ])('dos servicios de $100 con 20 %% y $%d ya pagados: lo que cabe se reparte entre los dos', async (anticipo, rebajas) => {
    const servicios = [await servicio(100), await servicio(100)]
    const id = await marca()
    const cuenta = await llega(await cita(servicios[0], { productIds: servicios, ...pagado(anticipo) }))
    expect(dinero(cuenta)).toEqual(['200.00', (200 - anticipo).toFixed(2), anticipo.toFixed(2), '0.00'])
    expect(cuenta.items.map(i => enPesos(i.discountAmount)).sort()).toEqual(rebajas)
    // Sin rebaja no hay fila ni uso.
    const filas = rebajas.filter(x => x !== '0.00').length
    expect(cuenta.orderDiscounts).toHaveLength(filas)
    expect(await usos(id)).toBe(filas)
  })

  it('dejó $90 de $100 y el dueño bajó el precio a $80: el descuento no aumenta lo que quedó sin aplicar', async () => {
    const corte = await servicio(100)
    await new Promise(r => setTimeout(r, 15)) // el historial de precios se fecha en milisegundos
    const id = await cita(corte, pagado(90))
    await new Promise(r => setTimeout(r, 15))
    await prisma.product.update({ where: { id: corte }, data: { price: 80 } })
    await marca()
    const cuenta = await llega(id)
    expect(dinero(cuenta)).toEqual(['80.00', '0.00', '80.00', '0.00'])
    expect(await aplicado(cuenta.id)).toEqual([expect.objectContaining({ notApplied: '10.00', discountNotApplied: '16.00' })])
  })

  // Antes de llegar, el anticipo se mide contra el precio de la cita, como hoy: si no, mover la cita a un día con descuento dejaría muerta
  // la liga que la clienta ya tiene, y la ficha diría un precio que no se deja pedir. Lo que sobre se recorta al abrir la cuenta.
  it('la liga de $280 que ya le mandaron sigue sirviendo si mueven la cita a un día con descuento', async () => {
    await marca(LA_CITA())
    const reservationId = await cita(await servicio(300), {
      startsAt: new Date(Date.now() + 26 * 60 * MINUTO),
      endsAt: new Date(Date.now() + 27 * 60 * MINUTO),
    })
    await prisma.$transaction(tx => pedirEnTx(tx, { venueId: m.venueId, reservationId, amount: new Prisma.Decimal(280) }, true))
    const hora = { startsAt: new Date(Date.now() + 60 * MINUTO), endsAt: new Date(Date.now() + 120 * MINUTO) }
    await updateReservation(m.venueId, reservationId, hora, { writeOrigin: 'DASHBOARD' }, m.owner)
    const movida = await prisma.reservation.findUniqueOrThrow({ where: { id: reservationId } })
    expect(await depositPayable(movida, prisma, () => true)).toEqual({ ok: true, motivo: null })
  })

  it('un anticipo que ya se devolvió no recorta la rebaja', async () => {
    await marca()
    const id = await cita(await servicio(300), { ...pagado(300), refundStatus: 'SUCCEEDED', depositStatus: 'REFUNDED' })
    expect(dinero(await llega(id))).toEqual(['300.00', '60.00', '240.00', '240.00'])
  })
})

describe('🔴 una cuenta, un descuento, un uso', () => {
  it('deshacer la llegada regresa el uso; volver a marcarla abre otra cuenta con el suyo', async () => {
    const id = await marca()
    const reserva = await cita(await servicio(300))
    await llega(reserva)
    await deshacerLlegada({ reservationId: reserva, ...RECEPCION() })
    expect(await usos(id)).toBe(0)
    expect(dinero(await llega(reserva))).toEqual(['300.00', '60.00', '240.00', '240.00'])
    expect(await usos(id)).toBe(1)
  })

  it('dos tablets marcan la misma llegada: una cuenta, una fila, un uso', async () => {
    const id = await marca()
    const reservationId = await cita(await servicio(300))
    const [a, b] = await Promise.all([1, 2].map(() => checkInReservationAndOpenOrder({ reservationId, ...RECEPCION() })))
    expect(a.orderId).toBe(b.orderId)
    expect((await guardada(a.orderId!)).orderDiscounts).toHaveLength(1)
    expect(await usos(id)).toBe(1)
  })

  it('cuatro clientas llegan a la vez con el mismo descuento: cuatro cuentas rebajadas y cuatro usos', async () => {
    const corte = await servicio(300)
    const id = await marca()
    const citas = await Promise.all([1, 2, 3, 4].map(() => cita(corte)))
    const cuentas = await Promise.all(citas.map(reservationId => checkInReservationAndOpenOrder({ reservationId, ...RECEPCION() })))
    expect(cuentas.map(c => c.orderError)).toEqual([undefined, undefined, undefined, undefined])
    for (const { orderId } of cuentas) expect(dinero(await guardada(orderId!))).toEqual(['300.00', '60.00', '240.00', '240.00'])
    expect(await usos(id)).toBe(4)
  })

  it('el dueño lo borra en ese instante: la cuenta nace, a precio completo', async () => {
    const id = await marca()
    const reservationId = await cita(await servicio(300))
    let soltar!: () => void
    const borrado = prisma.$transaction(
      async tx => {
        await tx.discount.delete({ where: { id } })
        await new Promise<void>(ok => (soltar = ok))
      },
      { timeout: 20_000 },
    )
    while (!soltar) await new Promise(r => setTimeout(r, 10))
    const llegada = checkInReservationAndOpenOrder({ reservationId, ...RECEPCION() })
    await new Promise(r => setTimeout(r, 400))
    soltar()
    await borrado
    const r = await llegada
    expect(r.orderError).toBeUndefined()
    expect(dinero(await guardada(r.orderId!))).toEqual(['300.00', '0.00', '300.00', '300.00'])
  })
})

describe('después de nacer, nadie lo recalcula', () => {
  const agrega = async (orderId: string, productId: string) => {
    const { version } = await guardada(orderId)
    await addItemsToOrder(m.venueId, orderId, [{ productId, quantity: 1 }], version)
  }

  it('el dueño apaga el descuento y la caja agrega un shampoo: el Corte conserva su rebaja', async () => {
    const id = await marca()
    const { id: orderId } = await llega(await cita(await servicio(300)))
    await prisma.discount.update({ where: { id }, data: { active: false } })
    await agrega(orderId, await servicio(100, { type: 'REGULAR' }))
    expect(dinero(await guardada(orderId))).toEqual(['400.00', '60.00', '340.00', '340.00'])
  })

  it('«Quitar» el descuento la deja a precio completo y regresa el uso', async () => {
    const id = await marca()
    const cuenta = await llega(await cita(await servicio(300)))
    await removeOrderDiscount(m.venueId, cuenta.id, cuenta.orderDiscounts[0].id, m.owner)
    const despues = await guardada(cuenta.id)
    expect(dinero(despues)).toEqual(['300.00', '0.00', '300.00', '300.00'])
    expect(despues.items[0].appliedDiscountId).toBeNull()
    expect(await usos(id)).toBe(0)
  })

  it('con un cobro por servicio del 10 %, quitarlo también sube el cobro: de $264 a $330', async () => {
    await marca()
    const cuenta = await llega(await cita(await servicio(300)))
    const cargo = await prisma.serviceCharge.create({ data: { venueId: m.venueId, name: 'Servicio', type: 'PERCENTAGE', value: 10 } })
    await applyServiceCharge(m.venueId, cuenta.id, cargo.id, m.owner)
    expect((await guardada(cuenta.id)).total.toFixed(2)).toBe('264.00')
    await removeOrderDiscount(m.venueId, cuenta.id, cuenta.orderDiscounts[0].id, m.owner)
    expect((await guardada(cuenta.id)).total.toFixed(2)).toBe('330.00')
  })

  it('se cobra en efectivo lo que dice: $240, y queda pagada', async () => {
    await marca()
    const { id } = await llega(await cita(await servicio(300)))
    await payCashOrder(m.venueId, id, { amount: 24000, tip: 0, staffId: m.owner, idempotencyKey: randomUUID() } as never)
    expect(await guardada(id)).toMatchObject({ paymentStatus: 'PAID' })
  })

  it('ya cobrada: devolver el Corte regresa los $240 que pagó, y la factura sale por $240 con su descuento', async () => {
    await marca()
    await prisma.fiscalEmisor.create({
      data: { venueId: m.venueId, rfc: 'AAA010101AAA', legalName: m.key, regimenFiscal: '601', lugarExpedicion: '01000' },
    })
    const cuenta = await llega(await cita(await servicio(300)))
    await payCashOrder(m.venueId, cuenta.id, { amount: 24000, tip: 0, staffId: m.owner, idempotencyKey: randomUUID() } as never)

    const factura = await loadOrderForCfdiFromDb(cuenta.id, { permitirEfectivo: true })
    expect(factura).toMatchObject({ paidCents: 24000, totalCents: 24000 })
    expect(factura!.unsupportedReasons ?? []).toEqual([])
    expect(factura!.order.items.map(i => [Number(i.unitPrice), Number(i.discountAmount)])).toEqual([[300, 60]])

    const { payments } = await guardada(cuenta.id)
    const { refundId } = await issueRefund({
      venueId: m.venueId,
      paymentId: payments[0].id,
      items: [{ orderItemId: cuenta.items[0].id }],
      reason: 'OTHER',
      staffId: m.owner,
    })
    expect(enPesos((await prisma.payment.findUniqueOrThrow({ where: { id: refundId } })).amount)).toBe('-240.00')
  })
})
