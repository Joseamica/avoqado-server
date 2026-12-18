/**
 * Integration (REAL DB) — hz:95925cb6:D13: juntar dos (o tres) fichas del MISMO cliente que el negocio tenía repartidas.
 *
 * La forma de cada caso es la que se midió en producción (18-dic-2026): ficha del negocio con nombre + ficha que la clienta creó al
 * registrarse con su teléfono (con «+52», con cuenta y pase de Wallet); puntos y sellos en las dos (3 + 3 de meta 8); paquetes en las
 * dos; un trío; y la ficha que se va vacía con su pase. Cada freno deja TODO como estaba. Promesa y mapa de entradas en el
 * workspace: docs/audit/2026-12-17-juntar-fichas-de-clientes/promesa.md.
 */
process.env.NODE_ENV = process.env.NODE_ENV || 'test'

import '../../__helpers__/integration-setup'
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'

jest.mock('@/services/wallet/notifyPassUpdated.service', () => ({
  notifyCustomerPassUpdated: jest.fn().mockResolvedValue({ notified: 0 }),
}))
jest.mock('@/services/wallet/firstStampEmail.service', () => ({ sendFirstStampEmailIfDue: jest.fn() }))

import { juntarFichas, planearJunta } from '@/services/dashboard/juntarFichas.service'
import { fichaVigente } from '@/services/customer/fichaVigente'
import { notifyCustomerPassUpdated } from '@/services/wallet/notifyPassUpdated.service'
import { findCustomerIdByPhone } from '@/services/public/customerPhoneLookup'
import { fichaConContacto } from '@/services/public/sesionDeCliente.service'
import { getCustomers, getCustomerStats } from '@/services/dashboard/customer.dashboard.service'

const RUN = `${Date.now()}${Math.random().toString(36).slice(2, 6)}`
const D = (n: number) => new Prisma.Decimal(n)
let orgId: string | undefined
let venueId: string | undefined
let otroVenueId: string | undefined
let k = 0
const MOTIVO = 'Prueba D13'

/** Un teléfono distinto por caso, para que el único (negocio, teléfono) no choque entre casos. */
const tel = () => `55${String(10_000_000 + ++k).slice(-8)}`

async function ficha(data: Partial<Prisma.CustomerUncheckedCreateInput> = {}) {
  return prisma.customer.create({ data: { venueId: venueId!, ...data } })
}

/** Una venta de `total` con sus puntos y su sello, como la deja una venta cobrada. */
async function venta(customerId: string, total: number, o: { puntos?: number; tarjetaId?: string; cuando?: Date } = {}) {
  const cuando = o.cuando ?? new Date()
  const order = await prisma.order.create({
    data: {
      venueId: venueId!,
      orderNumber: `ITEST-JF-${RUN}-${++k}`,
      subtotal: D(total),
      taxAmount: D(0),
      total: D(total),
      status: 'COMPLETED',
      paymentStatus: 'PAID',
      customerId,
      createdAt: cuando,
    },
  })
  await prisma.orderCustomer.create({ data: { orderId: order.id, customerId, isPrimary: true } })
  await prisma.customerOrderMetric.create({ data: { customerId, orderId: order.id, venueId: venueId!, amount: D(total) } })
  if (o.puntos) {
    await prisma.loyaltyTransaction.create({ data: { customerId, type: 'EARN', points: o.puntos, orderId: order.id, createdAt: cuando } })
  }
  if (o.tarjetaId) {
    await prisma.stampEvent.create({
      data: { stampCardId: o.tarjetaId, venueId: venueId!, orderId: order.id, type: 'EARN', part: 0, quantity: 1, createdAt: cuando },
    })
    await prisma.stampCard.update({ where: { id: o.tarjetaId }, data: { stampsEarned: { increment: 1 } } })
  }
  const metricas = await prisma.customer.findUniqueOrThrow({ where: { id: customerId } })
  const visitas = metricas.totalVisits + 1
  const gastado = metricas.totalSpent.add(total)
  await prisma.customer.update({
    where: { id: customerId },
    data: {
      loyaltyPoints: { increment: o.puntos ?? 0 },
      totalVisits: visitas,
      totalSpent: gastado,
      averageOrderValue: gastado.div(visitas).toDecimalPlaces(2),
      firstVisitAt: metricas.firstVisitAt ?? cuando,
      lastVisitAt: cuando,
    },
  })
  return order.id
}

async function tarjeta(customerId: string, meta = 8) {
  return (await prisma.stampCard.create({ data: { venueId: venueId!, customerId, cycle: 1, stampsRequired: meta, stampsEarned: 0 } })).id
}

async function pase(customerId: string, platform: 'APPLE' | 'GOOGLE' = 'GOOGLE') {
  const s = `${RUN}-${++k}`
  return (
    await prisma.walletPass.create({
      data: { customerId, venueId: venueId!, platform, serialNumber: `sn-${s}`, authToken: `at-${s}`, qrToken: `qr-${s}` },
    })
  ).id
}

/** Suma del libro de sellos de cada tarjeta del cliente = su contador. */
async function sellosCuadran(customerId: string) {
  const tarjetas = await prisma.stampCard.findMany({ where: { customerId }, select: { id: true, stampsEarned: true }, take: 10 })
  for (const t of tarjetas) {
    const suma = await prisma.stampEvent.aggregate({ where: { stampCardId: t.id }, _sum: { quantity: true } })
    expect(suma._sum.quantity ?? 0).toBe(t.stampsEarned)
  }
  return tarjetas
}

async function puntosCuadran(customerId: string) {
  const c = await prisma.customer.findUniqueOrThrow({ where: { id: customerId }, select: { loyaltyPoints: true } })
  const suma = await prisma.loyaltyTransaction.aggregate({ where: { customerId }, _sum: { points: true } })
  expect(suma._sum.points ?? 0).toBe(c.loyaltyPoints)
  return c.loyaltyPoints
}

/** Foto de lo que cuelga de una ficha, para comprobar que un freno no tocó NADA. */
async function foto(customerId: string) {
  const [c, ordenes, puntos, tarjetas, pases] = await Promise.all([
    prisma.customer.findUniqueOrThrow({ where: { id: customerId } }),
    prisma.order.count({ where: { customerId } }),
    prisma.loyaltyTransaction.count({ where: { customerId } }),
    prisma.stampCard.findMany({ where: { customerId }, select: { id: true, stampsEarned: true }, take: 10 }),
    prisma.walletPass.count({ where: { customerId } }),
  ])
  return { c, ordenes, puntos, tarjetas, pases }
}

beforeAll(async () => {
  orgId = (await prisma.organization.create({ data: { name: `ITEST JF ${RUN}`, email: `itest-jf-${RUN}@test.com`, phone: '5550000000' } }))
    .id
  venueId = (
    await prisma.venue.create({
      data: { name: `itest-jf-${RUN}`, slug: `itest-jf-${RUN}`, organizationId: orgId, timezone: 'America/Mexico_City' },
    })
  ).id
  otroVenueId = (
    await prisma.venue.create({
      data: { name: `itest-jf2-${RUN}`, slug: `itest-jf2-${RUN}`, organizationId: orgId, timezone: 'America/Mexico_City' },
    })
  ).id
})

afterAll(async () => {
  // 🔴 Sin fixture no se limpia NADA: un filtro con venueId undefined borraría tablas enteras.
  if (!venueId || !orgId || !otroVenueId) return
  const venues = { in: [venueId, otroVenueId] }
  await prisma.activityLog.deleteMany({ where: { venueId: venues } })
  await prisma.walletPassOutbox.deleteMany({ where: { venueId: venues } })
  await prisma.walletPass.deleteMany({ where: { venueId: venues } })
  await prisma.stampReward.deleteMany({ where: { venueId: venues } })
  await prisma.stampEvent.deleteMany({ where: { venueId: venues } })
  await prisma.stampCard.deleteMany({ where: { venueId: venues } })
  await prisma.terminalPaymentRequest.deleteMany({ where: { venueId: venues } })
  await prisma.creditTransaction.deleteMany({ where: { venueId: venues } })
  await prisma.creditItemBalance.deleteMany({ where: { creditPackPurchase: { venueId: venues } } })
  await prisma.creditPackPurchase.deleteMany({ where: { venueId: venues } })
  await prisma.creditPack.deleteMany({ where: { venueId: venues } })
  await prisma.product.deleteMany({ where: { venueId: venues } })
  await prisma.menuCategory.deleteMany({ where: { venueId: venues } })
  await prisma.loyaltyTransaction.deleteMany({ where: { customer: { venueId: venues } } })
  await prisma.customerOrderMetric.deleteMany({ where: { venueId: venues } })
  await prisma.orderCustomer.deleteMany({ where: { order: { venueId: venues } } })
  await prisma.order.deleteMany({ where: { venueId: venues } })
  await prisma.customerTaxProfile.deleteMany({ where: { venueId: venues } })
  await prisma.customer.updateMany({ where: { venueId: venues }, data: { juntadaConId: null, consumerId: null } })
  await prisma.customer.deleteMany({ where: { venueId: venues } })
  await prisma.consumer.deleteMany({ where: { email: { startsWith: `itest-jf-${RUN}` } } })
  await prisma.venue.deleteMany({ where: { id: venues } })
  await prisma.organization.deleteMany({ where: { id: orgId } })
  await prisma.$disconnect()
})

describe('D13 · juntar las fichas dobles del mismo cliente (integration, real DB)', () => {
  it('🔴 la forma medida: ficha del negocio + la que creó la clienta (cuenta, pase, «+52»), puntos y sellos en las dos', async () => {
    const numero = tel()
    const consumer = await prisma.consumer.create({ data: { email: `itest-jf-${RUN}-${++k}@test.com` } })
    const queda = await ficha({
      firstName: 'Ana',
      lastName: 'Ruiz',
      phone: numero,
      notes: 'Prefiere la clase de las 7',
      tags: ['frecuente'],
    })
    const seVa = await ficha({
      phone: `+52${numero}`,
      email: `ana-${RUN}@correo.mx`,
      consumerId: consumer.id,
      accountActivatedAt: new Date('2026-11-01T12:00:00Z'),
      tags: ['app'],
      notes: 'Alergia a la nuez',
    })
    const tQ = await tarjeta(queda.id)
    const tS = await tarjeta(seVa.id)
    await venta(queda.id, 100, { puntos: 100, tarjetaId: tQ, cuando: new Date('2026-10-01T18:00:00Z') })
    await venta(queda.id, 100, { puntos: 100, tarjetaId: tQ })
    await venta(queda.id, 0, { tarjetaId: tQ })
    const vS = await venta(seVa.id, 50, { puntos: 50, tarjetaId: tS, cuando: new Date('2026-09-01T18:00:00Z') })
    await venta(seVa.id, 50, { tarjetaId: tS })
    await venta(seVa.id, 50, { tarjetaId: tS, cuando: new Date('2026-12-17T18:00:00Z') })
    const paseS = await pase(seVa.id)
    // Las métricas como las dejó cada venta: visitas 3 y 3; gastado 200 y 150; promedio 66.67 y 50.
    const antesQ = await prisma.customer.findUniqueOrThrow({ where: { id: queda.id } })
    const antesS = await prisma.customer.findUniqueOrThrow({ where: { id: seVa.id } })

    const plan = await planearJunta({ venueId: venueId!, quedaId: queda.id, seVanIds: [seVa.id] })
    expect(plan.frenos).toEqual([])
    // «Sólo ver» no escribe nada.
    expect((await prisma.customer.findUniqueOrThrow({ where: { id: seVa.id } })).active).toBe(true)

    const r = await juntarFichas({ venueId: venueId!, quedaId: queda.id, seVanIds: [seVa.id] }, { motivo: MOTIVO })
    expect(r.juntadas).toBe(true)

    const q = await prisma.customer.findUniqueOrThrow({ where: { id: queda.id } })
    const s = await prisma.customer.findUniqueOrThrow({ where: { id: seVa.id } })
    // La que queda: suma, llena lo vacío, junta notas y etiquetas; conserva su nombre y su teléfono.
    expect(q).toMatchObject({
      active: true,
      firstName: 'Ana',
      phone: numero,
      email: `ana-${RUN}@correo.mx`,
      consumerId: consumer.id,
      loyaltyPoints: 250,
      totalVisits: antesQ.totalVisits + antesS.totalVisits,
      juntadaConId: null,
    })
    expect(q.totalSpent.toNumber()).toBe(350)
    // Promedio de cada una pesado por sus visitas: (66.67·3 + 50·3) / 6 = 58.34.
    expect(q.averageOrderValue.toNumber()).toBeCloseTo(
      (antesQ.averageOrderValue.toNumber() * antesQ.totalVisits + antesS.averageOrderValue.toNumber() * antesS.totalVisits) / 6,
      1,
    )
    expect(q.firstVisitAt).toEqual(new Date('2026-09-01T18:00:00Z'))
    expect(q.lastVisitAt!.getTime()).toBe(Math.max(antesQ.lastVisitAt!.getTime(), antesS.lastVisitAt!.getTime()))
    expect(q.accountActivatedAt).toEqual(new Date('2026-11-01T12:00:00Z'))
    expect(q.notes).toContain('Prefiere la clase de las 7')
    expect(q.notes).toContain('Alergia a la nuez')
    expect([...q.tags].sort()).toEqual(['app', 'frecuente'])

    // La que se va: dada de baja, sin contacto ni cuenta, apuntando a la que queda, en ceros y con la sesión cortada.
    expect(s).toMatchObject({
      active: false,
      juntadaConId: queda.id,
      phone: null,
      email: null,
      consumerId: null,
      accountActivatedAt: null,
      loyaltyPoints: 0,
      totalVisits: 0,
      versionDeSesion: seVa.versionDeSesion + 1,
    })
    expect(s.totalSpent.toNumber()).toBe(0)
    expect(s.notes).toContain(`Se juntó con ${queda.id}`)

    // Todo lo de la que se va cuelga ahora de la que queda.
    expect(await prisma.order.count({ where: { customerId: seVa.id } })).toBe(0)
    expect(await prisma.order.count({ where: { customerId: queda.id } })).toBe(6)
    expect(await prisma.orderCustomer.count({ where: { customerId: seVa.id } })).toBe(0)
    expect(await prisma.customerOrderMetric.count({ where: { customerId: queda.id } })).toBe(6)
    expect((await prisma.walletPass.findUniqueOrThrow({ where: { id: paseS } })).customerId).toBe(queda.id)
    expect(await puntosCuadran(queda.id)).toBe(250)
    expect(await puntosCuadran(seVa.id)).toBe(0)

    // Sellos: los movimientos ORIGINALES pasan a la tarjeta de la que queda (6/8); la vacía se borra.
    const tarjetas = await sellosCuadran(queda.id)
    expect(tarjetas).toEqual([{ id: tQ, stampsEarned: 6 }])
    expect(await prisma.stampCard.count({ where: { id: tS } })).toBe(0)
    const delSello = await prisma.stampEvent.findFirstOrThrow({ where: { venueId, orderId: vS, type: 'EARN' } })
    expect(delSello.stampCardId).toBe(tQ)

    // El pase se refresca: aviso durable en la transacción + aviso al terminar.
    expect(await prisma.walletPassOutbox.count({ where: { venueId, customerId: queda.id } })).toBeGreaterThanOrEqual(1)
    expect(notifyCustomerPassUpdated).toHaveBeenCalledWith(venueId, queda.id)

    // La bitácora guarda la foto completa de la que se fue.
    const log = await prisma.activityLog.findFirstOrThrow({ where: { venueId, entityId: queda.id, action: 'CUSTOMERS_MERGED' } })
    expect(JSON.stringify(log.data)).toContain(`ana-${RUN}@correo.mx`)

    // La clienta entra con su teléfono (en cualquier formato) o su correo a la que queda; la caja la encuentra a ella.
    expect(await findCustomerIdByPhone(prisma, venueId!, `+52${numero}`)).toBe(queda.id)
    expect((await fichaConContacto(prisma, venueId!, { tipo: 'PHONE', valor: `+52${numero}` } as any))?.id).toBe(queda.id)
    expect((await fichaConContacto(prisma, venueId!, { tipo: 'EMAIL', valor: `ana-${RUN}@correo.mx` } as any))?.id).toBe(queda.id)

    // La liga vieja del pase (con el id de la que se fue) da la ficha que queda.
    expect(await fichaVigente(venueId!, seVa.id)).toBe(queda.id)
    expect(await fichaVigente(venueId!, queda.id)).toBe(queda.id)

    // El panel ya no la enseña ni la cuenta.
    const lista = await getCustomers(venueId!, 1, 100)
    expect(lista.data.map(c => c.id)).toContain(queda.id)
    expect(lista.data.map(c => c.id)).not.toContain(seVa.id)
    const conNumero = await getCustomers(venueId!, 1, 100, numero.slice(-6))
    expect(conNumero.data.map(c => c.id)).toEqual([queda.id])
    const stats = await getCustomerStats(venueId!)
    expect(stats.totalCustomers).toBe(await prisma.customer.count({ where: { venueId, juntadaConId: null } }))
  })

  it('si la que queda no tiene tarjeta, la tarjeta de la que se va cambia de dueña tal cual', async () => {
    const numero = tel()
    const queda = await ficha({ firstName: 'Beto', phone: numero })
    const seVa = await ficha({ phone: `+52${numero}` })
    await venta(queda.id, 80, { puntos: 80 })
    const tS = await tarjeta(seVa.id, 7)
    await venta(seVa.id, 30, { puntos: 30, tarjetaId: tS })

    const r = await juntarFichas({ venueId: venueId!, quedaId: queda.id, seVanIds: [seVa.id] }, { motivo: MOTIVO })
    expect(r.juntadas).toBe(true)
    expect(await sellosCuadran(queda.id)).toEqual([{ id: tS, stampsEarned: 1 }])
    expect(await puntosCuadran(queda.id)).toBe(110)
  })

  it('un trío (la misma persona en tres fichas) queda en una sola, en una transacción', async () => {
    const numero = tel()
    const queda = await ficha({ firstName: 'Gaby', phone: numero })
    const s1 = await ficha({ phone: `+52${numero}` })
    const s2 = await ficha({ phone: `52 ${numero}` })
    await venta(queda.id, 10, { puntos: 10 })
    await venta(s1.id, 20, { puntos: 20 })
    await venta(s2.id, 30, { puntos: 30 })

    const r = await juntarFichas({ venueId: venueId!, quedaId: queda.id, seVanIds: [s1.id, s2.id] }, { motivo: MOTIVO })
    expect(r.juntadas).toBe(true)
    expect(await puntosCuadran(queda.id)).toBe(60)
    for (const id of [s1.id, s2.id]) {
      expect(await prisma.customer.findUniqueOrThrow({ where: { id } })).toMatchObject({
        active: false,
        juntadaConId: queda.id,
        phone: null,
      })
    }
  })

  it('los paquetes (con sus saldos y movimientos) pasan a la que queda sin cambiar', async () => {
    const numero = tel()
    const queda = await ficha({ firstName: 'Caro', phone: numero })
    const seVa = await ficha({ phone: `+52${numero}` })
    const categoria = await prisma.menuCategory.create({ data: { venueId: venueId!, name: `c-${RUN}`, slug: `c-${RUN}` } })
    const producto = await prisma.product.create({
      data: { venueId: venueId!, sku: `p-${RUN}`, name: `p-${RUN}`, categoryId: categoria.id, price: D(100) },
    })
    const paquete = await prisma.creditPack.create({ data: { venueId: venueId!, name: `pk-${RUN}`, price: D(500) } })
    const compra = await prisma.creditPackPurchase.create({
      data: {
        venueId: venueId!,
        customerId: seVa.id,
        creditPackId: paquete.id,
        amountPaid: D(500),
        itemBalances: { create: [{ productId: producto.id, originalQuantity: 5, remainingQuantity: 4 }] },
      },
      select: { id: true, itemBalances: { select: { id: true } } },
    })
    await prisma.creditTransaction.create({
      data: {
        venueId: venueId!,
        customerId: seVa.id,
        creditPackPurchaseId: compra.id,
        creditItemBalanceId: compra.itemBalances[0].id,
        type: 'REDEEM',
        quantity: -1,
      },
    })

    const r = await juntarFichas({ venueId: venueId!, quedaId: queda.id, seVanIds: [seVa.id] }, { motivo: MOTIVO })
    expect(r.juntadas).toBe(true)
    expect((await prisma.creditPackPurchase.findUniqueOrThrow({ where: { id: compra.id } })).customerId).toBe(queda.id)
    expect(await prisma.creditTransaction.count({ where: { customerId: queda.id } })).toBe(1)
    expect((await prisma.creditItemBalance.findUniqueOrThrow({ where: { id: compra.itemBalances[0].id } })).remainingQuantity).toBe(4)
  })

  it('repetirlo no junta dos veces; lo que llega TARDE con el id de la que se fue cae en la que quedó, y la revisión pasa lo que un escritor viejo dejó', async () => {
    const numero = tel()
    const queda = await ficha({ firstName: 'Dani', phone: numero })
    const seVa = await ficha({ phone: `+52${numero}` })
    await venta(queda.id, 100, { puntos: 100 })
    await venta(seVa.id, 40, { puntos: 40 })
    const grupo = { venueId: venueId!, quedaId: queda.id, seVanIds: [seVa.id] }
    expect((await juntarFichas(grupo, { motivo: MOTIVO })).juntadas).toBe(true)

    // Repetir: nada cambia.
    const despues = await foto(queda.id)
    const otra = await juntarFichas(grupo, { motivo: MOTIVO })
    expect(otra.juntadas).toBe(true)
    expect(await foto(queda.id)).toEqual(despues)
    expect(await prisma.activityLog.count({ where: { venueId, entityId: queda.id, action: 'CUSTOMERS_MERGED' } })).toBe(1)

    // Una venta sin red con el id de la que se fue llega al día siguiente (la caja la reproduce tal cual): la base la guarda en la
    // que quedó. El helper además suma el contador de la que se fue, como lo haría un escritor que no pasa por el candado.
    await venta(seVa.id, 60, { puntos: 60 })
    expect(await prisma.order.count({ where: { customerId: seVa.id } })).toBe(0)
    expect(await prisma.loyaltyTransaction.count({ where: { customerId: seVa.id } })).toBe(0)
    expect((await prisma.customer.findUniqueOrThrow({ where: { id: seVa.id } })).loyaltyPoints).toBe(60)

    // La revisión lo encuentra y lo pasa: las dos cuadran con su libro.
    const plan = await planearJunta(grupo)
    expect(plan.frenos).toEqual([])
    expect(plan.resumen?.barrido).toBe(true)
    expect((await juntarFichas(grupo, { motivo: MOTIVO })).juntadas).toBe(true)
    expect(await puntosCuadran(queda.id)).toBe(200)
    expect(await puntosCuadran(seVa.id)).toBe(0)
    expect(await prisma.activityLog.count({ where: { venueId, entityId: queda.id, action: 'CUSTOMERS_MERGE_SWEPT' } })).toBe(1)
  })

  describe('frenos: la pareja no se toca y lo dice', () => {
    type Caso = { nombre: string; motivo: RegExp; armar: (q: string, s: string) => Promise<unknown> }
    const casos: Caso[] = [
      {
        nombre: 'ya no comparten teléfono',
        motivo: /teléfono/i,
        armar: (_q, s) => prisma.customer.update({ where: { id: s }, data: { phone: tel() } }),
      },
      {
        nombre: 'marketing distinto',
        motivo: /marketing/i,
        armar: (_q, s) => prisma.customer.update({ where: { id: s }, data: { marketingConsent: true } }),
      },
      {
        nombre: 'aprobación pendiente',
        motivo: /aprob/i,
        armar: (_q, s) => prisma.customer.update({ where: { id: s }, data: { approvalStatus: 'PENDING' } }),
      },
      {
        nombre: 'la misma venta en las dos',
        motivo: /venta/i,
        armar: async (q, s) => {
          const o = await venta(q, 10)
          await prisma.orderCustomer.create({ data: { orderId: o, customerId: s, isPrimary: false } })
        },
      },
      {
        nombre: 'puntos que no cuadran con su libro',
        motivo: /puntos/i,
        armar: (_q, s) => prisma.customer.update({ where: { id: s }, data: { loyaltyPoints: 15 } }),
      },
      {
        nombre: 'un movimiento de puntos que no es de ganar',
        motivo: /puntos/i,
        armar: async (_q, s) => {
          await prisma.loyaltyTransaction.create({ data: { customerId: s, type: 'ADJUST', points: 5 } })
          await prisma.customer.update({ where: { id: s }, data: { loyaltyPoints: { increment: 5 } } })
        },
      },
      {
        nombre: 'sellos que llegan a la meta',
        motivo: /sellos/i,
        armar: async (q, s) => {
          const tq = await tarjeta(q, 2)
          const ts = await tarjeta(s, 2)
          await venta(q, 10, { tarjetaId: tq })
          await venta(s, 10, { tarjetaId: ts })
        },
      },
      {
        nombre: 'premio de sellos en la que se va',
        motivo: /premio|sellos/i,
        armar: async (_q, s) => {
          const ts = await tarjeta(s, 8)
          await prisma.stampReward.create({
            data: { stampCardId: ts, customerId: s, venueId: venueId!, rewardType: 'FREE_PRODUCT', rewardLabel: 'Café' },
          })
        },
      },
      {
        nombre: 'cuentas de la app distintas',
        motivo: /cuenta/i,
        armar: async (q, s) => {
          const a = await prisma.consumer.create({ data: { email: `itest-jf-${RUN}-${++k}@test.com` } })
          const b = await prisma.consumer.create({ data: { email: `itest-jf-${RUN}-${++k}@test.com` } })
          await prisma.customer.update({ where: { id: q }, data: { consumerId: a.id } })
          await prisma.customer.update({ where: { id: s }, data: { consumerId: b.id } })
        },
      },
      {
        nombre: 'la cuenta de la que se va depende de un correo que no pasa',
        motivo: /correo/i,
        armar: async (q, s) => {
          await prisma.customer.update({ where: { id: q }, data: { email: `q-${RUN}-${++k}@x.mx` } })
          await prisma.customer.update({ where: { id: s }, data: { email: `s-${RUN}-${++k}@x.mx`, password: 'hash' } })
        },
      },
      {
        nombre: 'un cobro a terminal en curso',
        motivo: /cobro/i,
        armar: (_q, s) =>
          prisma.terminalPaymentRequest.create({
            data: {
              requestId: `rq-${RUN}-${++k}`,
              venueId: venueId!,
              terminalId: 't1',
              amountCents: 1000,
              expiresAt: new Date(Date.now() + 60_000),
              status: 'PENDING',
              customerId: s,
            },
          }),
      },
      {
        nombre: 'una cuenta abierta de la que se va (se junta cuando se cobre o se cancele)',
        motivo: /cuenta abierta/i,
        armar: async (_q, s) => {
          const o = await venta(s, 15)
          await prisma.order.update({ where: { id: o }, data: { status: 'PENDING', paymentStatus: 'PENDING' } })
        },
      },
      {
        nombre: 'una devolución con sus puntos todavía por quitar',
        motivo: /devoluci/i,
        armar: async (_q, s) => {
          const o = await venta(s, 15)
          const p = await prisma.payment.create({
            data: {
              venueId: venueId!,
              orderId: o,
              amount: D(-15),
              feePercentage: 0,
              feeAmount: 0,
              netAmount: D(-15),
              method: 'CASH',
              status: 'COMPLETED',
              type: 'REFUND',
            },
          })
          await prisma.paymentEffect.create({
            data: {
              venueId: venueId!,
              paymentId: p.id,
              orderId: o,
              kind: 'LOYALTY_POINTS_REVERSAL',
              dedupeKey: `rev-${RUN}-${++k}`,
              payload: {},
            },
          })
        },
      },
      {
        nombre: 'algo que el programa no sabe mover (datos fiscales)',
        motivo: /fiscal|CustomerTaxProfile/i,
        armar: (_q, s) =>
          prisma.customerTaxProfile.create({
            data: { venueId: venueId!, customerId: s, rfc: 'XAXX010101000', razonSocial: 'X', regimenFiscal: '616', codigoPostal: '01000' },
          }),
      },
    ]

    it.each(casos)('$nombre', async ({ motivo, armar }) => {
      const numero = tel()
      const queda = await ficha({ firstName: 'Eva', phone: numero })
      const seVa = await ficha({ phone: `+52${numero}` })
      await venta(queda.id, 30, { puntos: 30 })
      await venta(seVa.id, 20, { puntos: 20 })
      await armar(queda.id, seVa.id)
      const [fq, fs] = [await foto(queda.id), await foto(seVa.id)]

      const r = await juntarFichas({ venueId: venueId!, quedaId: queda.id, seVanIds: [seVa.id] }, { motivo: MOTIVO })
      expect(r.juntadas).toBe(false)
      if (r.juntadas) return
      expect(r.frenos.map(f => f.motivo).join(' · ')).toMatch(motivo)
      expect(await foto(queda.id)).toEqual(fq)
      expect(await foto(seVa.id)).toEqual(fs)
    })

    // hz:95925cb6:D13 (Codex r9, freno 2): medido el 18-dic, ningún negocio de las parejas tiene referidos prendidos ni paquetes con
    // tope por clienta. Si aparece uno, la pareja no se junta: su descuento de referido o su compra en línea podrían decidir con la
    // ficha de antes de juntar en el segundo de la junta. Se junta cuando el negocio lo apague (o cuando esos dos lo resuelvan solos).
    describe('el negocio tiene algo que todavía decide con una sola ficha (Codex r9)', () => {
      const pareja = async () => {
        const numero = tel()
        const queda = await ficha({ firstName: 'Eva', phone: numero })
        const seVa = await ficha({ phone: `+52${numero}` })
        return { venueId: venueId!, quedaId: queda.id, seVanIds: [seVa.id] }
      }
      afterEach(async () => {
        await prisma.referralProgramConfig.deleteMany({ where: { venueId: venueId! } })
        await prisma.creditPack.deleteMany({ where: { venueId: venueId!, name: { startsWith: `D13-r9-${RUN}` } } })
      })

      it('referidos prendidos → no se junta y lo dice', async () => {
        await prisma.referralProgramConfig.create({ data: { venueId: venueId!, active: true } })
        const r = await juntarFichas(await pareja(), { motivo: MOTIVO })
        expect(r.juntadas).toBe(false)
        if (!r.juntadas) expect(r.frenos.map(f => f.motivo).join(' · ')).toMatch(/referidos/i)
      })

      it('un paquete activo con tope por clienta → no se junta y lo dice', async () => {
        await prisma.creditPack.create({ data: { venueId: venueId!, name: `D13-r9-${RUN}-tope`, price: D(100), maxPerCustomer: 1 } })
        const r = await juntarFichas(await pareja(), { motivo: MOTIVO })
        expect(r.juntadas).toBe(false)
        if (!r.juntadas) expect(r.frenos.map(f => f.motivo).join(' · ')).toMatch(/paquete/i)
      })

      it('regresión: referidos apagados, paquete sin tope o con tope pero inactivo → sí se junta', async () => {
        await prisma.referralProgramConfig.create({ data: { venueId: venueId!, active: false } })
        await prisma.creditPack.create({ data: { venueId: venueId!, name: `D13-r9-${RUN}-libre`, price: D(100) } })
        await prisma.creditPack.create({
          data: { venueId: venueId!, name: `D13-r9-${RUN}-inactivo`, price: D(100), maxPerCustomer: 1, active: false },
        })
        expect((await juntarFichas(await pareja(), { motivo: MOTIVO })).juntadas).toBe(true)
      })
    })

    it('fichas de otro negocio no se juntan', async () => {
      const numero = tel()
      const queda = await ficha({ phone: numero })
      const seVa = await prisma.customer.create({ data: { venueId: otroVenueId!, phone: numero } })
      const r = await juntarFichas({ venueId: venueId!, quedaId: queda.id, seVanIds: [seVa.id] }, { motivo: MOTIVO })
      expect(r.juntadas).toBe(false)
      expect((await prisma.customer.findUniqueOrThrow({ where: { id: seVa.id } })).active).toBe(true)
    })

    it('una ficha dada de baja (borrada en el panel) no se toma como juntada', async () => {
      const numero = tel()
      const queda = await ficha({ phone: numero })
      const seVa = await ficha({ phone: `+52${numero}`, active: false })
      const r = await juntarFichas({ venueId: venueId!, quedaId: queda.id, seVanIds: [seVa.id] }, { motivo: MOTIVO })
      expect(r.juntadas).toBe(false)
    })
  })
})
