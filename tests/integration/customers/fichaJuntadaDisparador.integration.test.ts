/**
 * Integration (REAL DB) — hz:95925cb6:D13, opción 1 del founder (18-dic-2026): lo que se guarda con el id de una ficha que se juntó
 * con otra se guarda en la que quedó. Lo hace la base (`ficha_juntada_a_la_que_quedo`), así que vale para todo camino: una venta sin
 * red que llega días después, un pago en línea que termina tarde, una devolución.
 */
process.env.NODE_ENV = process.env.NODE_ENV || 'test'

import '../../__helpers__/integration-setup'
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { withDeadlockRetry } from '@/utils/serializableRetry'
import { candadoDeFichaEnTx, fichaVigente } from '@/services/customer/fichaVigente'
import { grantStamp } from '@/services/wallet/stampLedger.service'
import { updateCustomerMetrics } from '@/services/dashboard/customer.dashboard.service'
import { updateOrderDetails } from '@/services/mobile/order.mobile.service'
import { prepararSobreDeSaldoAFavorEnTx } from '@/services/giftCards/giftCardLedger'

jest.mock('@/services/wallet/notifyPassUpdated.service', () => ({
  notifyCustomerPassUpdated: jest.fn().mockResolvedValue({ notified: 0 }),
}))
jest.mock('@/services/wallet/firstStampEmail.service', () => ({ sendFirstStampEmailIfDue: jest.fn() }))

const RUN = `${Date.now()}${Math.random().toString(36).slice(2, 6)}`
let orgId: string | undefined
let venueId: string | undefined
let k = 0

/** Campos con el id de una ficha que NO son de Avoqado (son de Stripe o de Facturapi). */
const NO_SON_FICHAS = new Set(['Venue.stripeCustomerId', 'HybridPurchase.stripeCustomerId', 'BillingTaxProfile.facturapiCustomerId'])

/** Toda (tabla, columna) que guarda el id de una ficha, sacada del esquema: con llave a Customer o con nombre `…customerId`. */
function columnasConFicha(): Array<{ tabla: string; columna: string }> {
  const out = new Map<string, { tabla: string; columna: string }>()
  for (const m of Prisma.dmmf.datamodel.models) {
    // En la propia ficha sólo cuenta quién la refirió: `juntadaConId` es el apuntador de la junta.
    if (m.name === 'Customer') {
      out.set('Customer.referredByCustomerId', { tabla: 'Customer', columna: 'referredByCustomerId' })
      continue
    }
    const tabla = m.dbName ?? m.name
    const columnaDe = (campo: string) => m.fields.find(f => f.name === campo)?.dbName ?? campo
    for (const f of m.fields) {
      const llave = f.kind === 'object' && f.type === 'Customer' && f.relationFromFields?.length
      if (llave) for (const c of f.relationFromFields!) out.set(`${tabla}.${columnaDe(c)}`, { tabla, columna: columnaDe(c) })
      if (f.kind === 'scalar' && /customerid$/i.test(f.name) && !NO_SON_FICHAS.has(`${m.name}.${f.name}`))
        out.set(`${tabla}.${f.dbName ?? f.name}`, { tabla, columna: f.dbName ?? f.name })
    }
  }
  return [...out.values()]
}

async function ficha(data: Partial<Prisma.CustomerUncheckedCreateInput> = {}) {
  return prisma.customer.create({ data: { venueId: venueId!, ...data } })
}

async function juntada() {
  const queda = await ficha({ firstName: 'Queda' })
  const vieja = await ficha({ firstName: 'Vieja' })
  await prisma.customer.update({ where: { id: vieja.id }, data: { active: false, juntadaConId: queda.id } })
  return { queda: queda.id, vieja: vieja.id }
}

const orden = (customerId: string | null) =>
  prisma.order.create({
    data: {
      venueId: venueId!,
      orderNumber: `ITEST-JFD-${RUN}-${++k}`,
      status: 'COMPLETED',
      paymentStatus: 'PAID',
      subtotal: new Prisma.Decimal(100),
      taxAmount: new Prisma.Decimal(0),
      total: new Prisma.Decimal(100),
      customerId,
    },
  })

beforeAll(async () => {
  orgId = (
    await prisma.organization.create({ data: { name: `ITEST JFD ${RUN}`, email: `itest-jfd-${RUN}@test.com`, phone: '5550000000' } })
  ).id
  venueId = (
    await prisma.venue.create({
      data: { name: `itest-jfd-${RUN}`, slug: `itest-jfd-${RUN}`, organizationId: orgId, timezone: 'America/Mexico_City' },
    })
  ).id
})

afterAll(async () => {
  // 🔴 Sin fixture no se limpia NADA: un filtro con venueId undefined borraría tablas enteras.
  if (!venueId || !orgId) return
  await prisma.walletPassOutbox.deleteMany({ where: { venueId } })
  await prisma.stampEvent.deleteMany({ where: { venueId } })
  await prisma.stampCard.deleteMany({ where: { venueId } })
  await prisma.customerOrderMetric.deleteMany({ where: { venueId } })
  await prisma.loyaltyConfig.deleteMany({ where: { venueId } })
  await prisma.loyaltyTransaction.deleteMany({ where: { customer: { venueId } } })
  await prisma.order.deleteMany({ where: { venueId } })
  await prisma.customer.updateMany({ where: { venueId }, data: { juntadaConId: null } })
  await prisma.customer.deleteMany({ where: { venueId } })
  await prisma.venue.deleteMany({ where: { id: venueId } })
  await prisma.organization.deleteMany({ where: { id: orgId } })
  await prisma.$disconnect()
})

describe('D13 · lo que llega con el id de una ficha juntada se guarda en la que quedó (integration, real DB)', () => {
  it('🔴 toda tabla con id de ficha tiene el disparador (una tabla nueva sin él falla aquí)', async () => {
    const filas = await prisma.$queryRaw<Array<{ tabla: string; args: string }>>`
      SELECT c.relname AS tabla, encode(t.tgargs, 'escape') AS args
      FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_proc p ON p.oid = t.tgfoid
      WHERE p.proname = 'ficha_juntada_a_la_que_quedo' AND NOT t.tgisinternal`
    const cubiertas = new Set(
      filas.flatMap(f =>
        f.args
          .split('\\000')
          .filter(Boolean)
          .map(c => `${f.tabla}.${c}`),
      ),
    )
    const faltan = columnasConFicha()
      .map(x => `${x.tabla}.${x.columna}`)
      .filter(x => !cubiertas.has(x))
    expect(faltan).toEqual([])
    expect(columnasConFicha().length).toBeGreaterThanOrEqual(36)
  })

  it('una venta nueva con el id de la ficha que se fue queda en la que quedó', async () => {
    const { queda, vieja } = await juntada()
    expect((await orden(vieja)).customerId).toBe(queda)
  })

  it('también al CAMBIAR la clienta de una venta, y en una tabla sin llave (el aviso del pase)', async () => {
    const { queda, vieja } = await juntada()
    const o = await orden(null)
    expect((await prisma.order.update({ where: { id: o.id }, data: { customerId: vieja } })).customerId).toBe(queda)
    const aviso = await prisma.walletPassOutbox.create({ data: { venueId: venueId!, customerId: vieja, motivo: 'PRUEBA' } })
    expect(aviso.customerId).toBe(queda)
  })

  it('una ficha nueva referida por la que se fue queda referida por la que quedó', async () => {
    const { queda, vieja } = await juntada()
    expect((await ficha({ referredByCustomerId: vieja })).referredByCustomerId).toBe(queda)
  })

  it('los puntos que llegan con el id viejo caen en el libro de la que quedó', async () => {
    const { queda, vieja } = await juntada()
    const t = await prisma.loyaltyTransaction.create({ data: { customerId: vieja, type: 'EARN', points: 10 } })
    expect(t.customerId).toBe(queda)
  })

  it('una ficha vigente o eliminada (dada de baja SIN apuntador) se queda con su id', async () => {
    const viva = await ficha()
    const eliminada = await ficha({ active: false })
    expect((await orden(viva.id)).customerId).toBe(viva.id)
    expect((await orden(eliminada.id)).customerId).toBe(eliminada.id)
  })

  it('🔴 lo que se guarda EN el segundo de la junta espera y cae en la que quedó', async () => {
    const queda = await ficha({ firstName: 'Queda' })
    const vieja = await ficha({ firstName: 'Vieja' })
    let tomada!: () => void
    const yaTomada = new Promise<void>(r => (tomada = r))
    // La junta: toma la ficha FOR UPDATE, tarda, la marca como juntada y hace commit.
    const junta = prisma.$transaction(
      async tx => {
        await tx.$queryRaw`SELECT id FROM "Customer" WHERE id = ${vieja.id} FOR UPDATE`
        tomada()
        await new Promise(r => setTimeout(r, 500))
        await tx.customer.update({ where: { id: vieja.id }, data: { active: false, juntadaConId: queda.id } })
      },
      { timeout: 10_000 },
    )
    await yaTomada
    // Una venta que llega en ese momento con el id viejo (READ COMMITTED, como las ventas).
    const [, venta] = await Promise.all([junta, orden(vieja.id)])
    expect(venta.customerId).toBe(queda.id)
  })

  describe('candadoDeFichaEnTx: los que mueven puntos y sellos escriben en la ficha que quedó', () => {
    const candado = (id: string) =>
      withDeadlockRetry(tx => candadoDeFichaEnTx(tx, venueId!, id), { etiqueta: 'prueba-candado-de-ficha', timeout: 10_000 })

    it('vigente: su propio id · juntada: la que quedó · eliminada: su id, marcada', async () => {
      const { queda, vieja } = await juntada()
      const eliminada = await ficha({ active: false })
      expect(await candado(queda)).toEqual({ id: queda, estado: 'VIGENTE' })
      expect(await candado(vieja)).toEqual({ id: queda, estado: 'JUNTADA' })
      expect(await candado(eliminada.id)).toEqual({ id: eliminada.id, estado: 'ELIMINADA' })
      expect(await fichaVigente(venueId!, vieja)).toBe(queda)
      expect(await fichaVigente(venueId!, eliminada.id)).toBeNull()
    })

    it('🔴 un sello o un ajuste que espera el candado mientras se junta termina en la que quedó', async () => {
      const queda = await ficha({ firstName: 'Queda' })
      const vieja = await ficha({ firstName: 'Vieja' })
      let tomada!: () => void
      const yaTomada = new Promise<void>(r => (tomada = r))
      // La junta toma el candado (negocio, cliente) de la ficha, tarda y la marca como juntada.
      const junta = prisma.$transaction(
        async tx => {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${venueId!}), hashtext(${vieja.id}))`
          tomada()
          await new Promise(r => setTimeout(r, 500))
          await tx.customer.update({ where: { id: vieja.id }, data: { active: false, juntadaConId: queda.id } })
        },
        { timeout: 10_000 },
      )
      await yaTomada
      const [, r] = await Promise.all([junta, candado(vieja.id)])
      expect(r).toEqual({ id: queda.id, estado: 'JUNTADA' })
    })
  })

  it('«Cambiar cliente» de una cuenta abierta con el id viejo (la cola o el reintento con llave) pone a la que quedó y su nombre', async () => {
    const { queda, vieja } = await juntada()
    const abierta = await prisma.order.create({
      data: {
        venueId: venueId!,
        orderNumber: `ITEST-JFD-${RUN}-${++k}`,
        status: 'PENDING',
        paymentStatus: 'PENDING',
        subtotal: new Prisma.Decimal(100),
        taxAmount: new Prisma.Decimal(0),
        total: new Prisma.Decimal(100),
      },
    })
    await updateOrderDetails(venueId!, abierta.id, { customerId: vieja })
    expect(await prisma.order.findUniqueOrThrow({ where: { id: abierta.id }, select: { customerId: true, customerName: true } })).toEqual({
      customerId: queda,
      customerName: 'Queda',
    })
  })

  it('el saldo a favor de una devolución con el id viejo se prepara para la que quedó (su nombre, su teléfono y su sobre)', async () => {
    const { queda, vieja } = await juntada()
    const p = await withDeadlockRetry(tx => prepararSobreDeSaldoAFavorEnTx(tx, { venueId: venueId!, customerId: vieja }), {
      etiqueta: 'prueba-saldo-a-favor',
    })
    expect(p).toMatchObject({ customerId: queda, nombreCliente: 'Queda', sobre: null })
  })

  describe('una venta que llega DESPUÉS con el id de la ficha que se fue (sin red, días después)', () => {
    it('su sello cae en la tarjeta de la que quedó', async () => {
      await prisma.loyaltyConfig.upsert({
        where: { venueId: venueId! },
        create: { venueId: venueId!, active: true, pointsPerDollar: 1, stampsEnabled: true, stampsRequired: 7, maxStampsPerDay: 0 },
        update: {},
      })
      const { queda, vieja } = await juntada()
      // La que quedó ya tiene su tarjeta abierta: el sello tardío va a ESA, no a una tarjeta nueva (que chocaría con su ciclo).
      await prisma.stampCard.create({ data: { venueId: venueId!, customerId: queda, cycle: 1, stampsRequired: 7, stampsEarned: 0 } })
      const venta = await orden(vieja)
      const r = await grantStamp(venueId!, vieja, venta.id)
      expect(r.granted).toBe(true)
      const tarjetas = await prisma.stampCard.findMany({
        where: { venueId: venueId!, customerId: { in: [queda, vieja] } },
        select: { customerId: true, stampsEarned: true },
      })
      expect(tarjetas).toEqual([{ customerId: queda, stampsEarned: 1 }])
    })

    it('su visita y su gasto suman en la que quedó, una sola vez aunque se repita', async () => {
      const { queda, vieja } = await juntada()
      const venta = await orden(vieja)
      await updateCustomerMetrics(vieja, 100, venta.id, venueId!)
      await updateCustomerMetrics(vieja, 100, venta.id, venueId!)
      const [q, v] = await Promise.all([
        prisma.customer.findUniqueOrThrow({ where: { id: queda } }),
        prisma.customer.findUniqueOrThrow({ where: { id: vieja } }),
      ])
      expect([q.totalVisits, q.totalSpent.toNumber()]).toEqual([1, 100])
      expect([v.totalVisits, v.totalSpent.toNumber()]).toEqual([0, 0])
      expect(await prisma.customerOrderMetric.count({ where: { orderId: venta.id, customerId: queda } })).toBe(1)
    })
  })
})
