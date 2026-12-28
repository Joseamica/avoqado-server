/**
 * 🔴 DINERO — «se cobra el precio que vio el cliente» en las rondas de MESAS (hz:nube0000:na04be1d; fase 3 de la regla que Cobrar ya
 * cumple, `precioQueVioElCliente.ts`). Postgres REAL, por las dos puertas de verdad: la cola sin red (`processIntents`) y la ruta con
 * red (el controlador).
 *
 * El caso: el mesero toma la mesa sin internet con un producto y un extra a $15; el dueño los sube a $20 en el panel; el cliente paga
 * los $30 que vio. Al volver la red la ronda entraba a $40 y la cuenta se quedaba debiendo $10.
 *
 * Regla (founder, 17-oct): el MÁS BAJO entre lo que mostró la tableta, si fue real en las últimas 72 h, y lo de hoy. Una ronda NUNCA se
 * rechaza por precio.
 */
import { randomUUID } from 'crypto'
import type { Request, Response } from 'express'
import prisma from '@/utils/prismaClient'
import { addItemsToOrder as rutaConRed } from '@/controllers/mobile/order.mobile.controller'
import { addItemsToOrder as rutaDeLaTerminal } from '@/controllers/tpv/order.tpv.controller'
import { addOrderItemsSchema } from '@/schemas/tpv.schema'
import { processIntents } from '@/services/mobile/sync.mobile.service'
import { payCashOrder, splitOrderItems } from '@/services/mobile/order.mobile.service'
import { compOrderItem } from '@/services/mobile/comp-item.mobile.service'
import { assignTable, clearTable } from '@/services/tpv/table.tpv.service'
import { addItemsToOrder, getOrder } from '@/services/tpv/order.tpv.service'
import { applyPredefinedDiscount } from '@/services/tpv/discount.tpv.service'
import { getOrderById } from '@/services/dashboard/order.dashboard.service'

jest.mock('@/communication/sockets', () => ({ __esModule: true, default: { getBroadcastingService: () => null } }))
// La bitácora de verdad: aquí se comprueba lo que el dueño va a leer (el arranque de integración la reemplaza).
jest.unmock('@/services/dashboard/activity-log.service')
jest.setTimeout(60_000)

const fixture = `pvm-${randomUUID().slice(0, 8)}`
const aparato = `samsung-${fixture}`
let venueId: string
let mesero: string
let caja: string
let categoryId: string
let seq = 0

const replay = (intents: any[]) => processIntents({ venueId, staffId: mesero, deviceId: aparato, intents, authorizeIntent: () => true })
const intent = (type: string, payload: Record<string, unknown>, createdAtLocal = Date.now()) => ({
  id: randomUUID(),
  seq: ++seq,
  type,
  payload,
  createdAtLocal,
})

/** Lo que la tableta tenía en su catálogo: un café y una leche de avena, los dos al mismo precio. */
type Menu = { cafe: string; avena: string; catalogAt: string }
async function menu(pesos = 15, producto: { soldByWeight?: boolean } = {}): Promise<Menu> {
  const cafe = await prisma.product.create({ data: { venueId, categoryId, name: 'Café', sku: randomUUID(), price: pesos, ...producto } })
  const grupo = await prisma.modifierGroup.create({ data: { venueId, name: `Leches ${randomUUID().slice(0, 6)}` } })
  const avena = await prisma.modifier.create({ data: { groupId: grupo.id, name: 'Leche de avena', price: pesos } })
  return { cafe: cafe.id, avena: avena.id, catalogAt: new Date().toISOString() }
}
/** El dueño cambia los dos precios en el panel. */
async function cambiarPrecios(m: Menu, pesos: number) {
  await prisma.product.update({ where: { id: m.cafe }, data: { price: pesos } })
  await prisma.modifier.update({ where: { id: m.avena }, data: { price: pesos } })
}
/** El renglón como lo manda la app nueva: con el precio que mostró del producto y del extra (centavos) y la hora de su catálogo. */
const visto = (m: Menu, centavos = 1500, mas: Record<string, unknown> = {}) => ({
  productId: m.cafe,
  quantity: 1,
  modifierIds: [m.avena],
  displayedUnitPrice: centavos,
  displayedModifierPrices: { [m.avena]: centavos },
  catalogAt: m.catalogAt,
  ...mas,
})

async function mesa(): Promise<string> {
  return (await prisma.table.create({ data: { venueId, number: randomUUID(), capacity: 4, qrCode: randomUUID() } })).id
}
/** Mesa abierta con internet, sin productos. */
async function cuentaAbierta(): Promise<{ t: string; orderId: string; version: number }> {
  const t = await mesa()
  const { order } = await assignTable(venueId, t, mesero, 2)
  const { version } = await prisma.order.findUniqueOrThrow({ where: { id: order.id }, select: { version: true } })
  return { t, orderId: order.id, version }
}
/** «Enviar» con internet, por el controlador: lo que la app recibe de verdad. */
async function enviar(orderId: string, version: number, items: unknown[], ruta: typeof rutaConRed = rutaConRed) {
  const cuerpo: { status?: number; body?: any; error?: any } = {}
  const res = {
    status: (s: number) => ((cuerpo.status = s), res),
    json: (b: unknown) => ((cuerpo.body = b), res),
  } as unknown as Response
  await ruta(
    { params: { venueId, orderId }, body: { items, version }, authContext: { userId: mesero, venueId } } as unknown as Request,
    res,
    error => (cuerpo.error = error),
  )
  return cuerpo
}
/** «Enviar ronda» en Mesas de la TERMINAL, con internet: `PATCH /tpv/…/items`, pasando por su esquema (que quita lo que no conoce). */
async function enviarDeLaTerminal(orderId: string, version: number, items: unknown[]) {
  const { body } = addOrderItemsSchema.parse({ params: { venueId, orderId }, body: { items, version } })
  return enviar(orderId, body.version, body.items, rutaDeLaTerminal as unknown as typeof rutaConRed)
}

/** El SERVIDOR guardó la ronda con su huella y cayó antes de cerrar el acuse: así queda la reserva en la base. */
const caidaConHuella = (orderId: string, ronda: ReturnType<typeof intent>) =>
  prisma.posSyncIntent.create({
    data: {
      venueId,
      deviceId: aparato,
      staffId: mesero,
      seq: ronda.seq,
      type: 'ADD_ITEMS',
      idempotencyKey: ronda.id,
      status: 'PROCESSING',
      createdAt: new Date(Date.now() - 120_000),
      resultJson: { protocolo: 'huella-v1', retomable: true, huella: { orderId } },
    },
  })
/** Lo que el gerente lee en Actividad. Se escribe después del cobro y sin esperarlo: se le da hasta 2 s. */
async function avisoAlGerente(action: string, orderId: string) {
  for (let i = 0; i < 40; i++) {
    const fila = await prisma.activityLog.findFirst({ where: { venueId, action, entityId: orderId } })
    if (fila) return fila.data
    await new Promise(r => setTimeout(r, 50))
  }
  return null
}
const elPrimero = async (orderId: string) =>
  (await prisma.orderItem.findFirstOrThrow({ where: { orderId }, orderBy: { externalId: 'asc' }, select: { id: true } })).id
/** Otra caja: «Separar en otra cuenta» con el primer renglón de la ronda. Mover conserva su llave. */
async function separarElPrimero(orderId: string) {
  const id = await elPrimero(orderId)
  await splitOrderItems(venueId, orderId, [id], caja)
  return (await prisma.orderItem.findUniqueOrThrow({ where: { id }, select: { orderId: true } })).orderId
}
/** La lectura que SÓLO arma el aviso (lo guardado, por su llave) falla o nunca contesta; todas las demás van de verdad a la base. */
function sinLecturaDelAviso(como: 'falla' | 'se queda esperando') {
  const deVerdad = prisma.orderItem.findMany.bind(prisma.orderItem) as any
  const esElla = (q: any) => !!(q?.select?.externalId && q.select.modifiers && q.where?.order?.venueId)
  const espia = jest.spyOn(prisma.orderItem, 'findMany').mockImplementation(((q: any) => {
    if (!esElla(q)) return deVerdad(q)
    return como === 'falla' ? Promise.reject(new Error('la base no contesta')) : new Promise(() => {})
  }) as any)
  return { veces: () => espia.mock.calls.filter(([q]) => esElla(q)).length, quitar: () => espia.mockRestore() }
}
/** Un combo de un solo producto, como lo manda la tableta. */
async function combo() {
  const pan = await prisma.product.create({ data: { venueId, categoryId, name: 'Pan', sku: randomUUID(), price: 30 } })
  const promo = await prisma.promotion.create({
    data: {
      venueId,
      name: 'Combo pan',
      type: 'BUNDLE',
      pricingMode: 'FIXED_TOTAL',
      priceCents: 2500,
      status: 'PUBLISHED',
      daysOfWeek: [],
      groups: { create: [{ name: 'Pan', displayOrder: 0, options: { create: [{ productId: pan.id }] } }] },
    },
    include: { groups: { include: { options: true } } },
  })
  const [grupo] = promo.groups
  return {
    quantity: 1,
    promotionRef: {
      promotionId: promo.id,
      promotionInstanceId: randomUUID(),
      selections: [{ groupId: grupo.id, optionId: grupo.options[0].id }],
    },
  }
}

const cuentaDe = async (orderId: string) => {
  const o = await prisma.order.findUniqueOrThrow({
    where: { id: orderId },
    include: { items: { include: { modifiers: true }, orderBy: { externalId: 'asc' } } },
  })
  return {
    total: Number(o.total),
    debe: Number(o.remainingBalance),
    estado: o.paymentStatus,
    renglones: o.items.map(i => ({
      producto: Number(i.unitPrice),
      extras: i.modifiers.map(x => Number(x.price)),
      total: Number(i.total),
      descuento: Number(i.discountAmount),
    })),
  }
}
const rastroDe = (orderId: string) =>
  prisma.activityLog.findMany({ where: { venueId, action: 'ORDER_PREVIOUS_PRICE_HONORED', entityId: orderId } })

beforeAll(async () => {
  const org = await prisma.organization.create({ data: { name: fixture, email: `${fixture}@example.test`, phone: '' } })
  venueId = (
    await prisma.venue.create({ data: { organizationId: org.id, name: fixture, slug: fixture, type: 'RESTAURANT', status: 'TRIAL' } })
  ).id
  await prisma.venueSettings.create({ data: { venueId, enableShifts: false, requirePinLogin: false } })
  mesero = (await prisma.staff.create({ data: { email: `m-${fixture}@staff.test`, firstName: 'Mesero', lastName: 'Uno', active: true } }))
    .id
  caja = (await prisma.staff.create({ data: { email: `c-${fixture}@staff.test`, firstName: 'Caja', lastName: 'Dos', active: true } })).id
  await prisma.staffVenue.createMany({
    data: [
      { venueId, staffId: mesero, role: 'WAITER' },
      { venueId, staffId: caja, role: 'OWNER' },
    ],
  })
  categoryId = (await prisma.menuCategory.create({ data: { venueId, name: 'Bebidas', slug: `bebidas-${fixture}` } })).id
})
afterAll(async () => {
  await prisma.$disconnect()
}) // Se conservan las filas únicas de esta corrida como evidencia.

describe('MESAS · la ronda de la cola sin red', () => {
  it('la mesa se toma y se cobra sin red a $30 y el dueño sube los precios: queda PAGADA exacta, con rastro', async () => {
    const m = await menu(15)
    const t = await mesa()
    const local = randomUUID()
    const pedido = [
      intent('OPEN_TABLE', { tableId: t, covers: 2, localOrderId: local }),
      intent('ADD_ITEMS', { localOrderId: local, items: [visto(m)] }),
      intent('PAY_CASH', { localOrderId: local, amountCents: 3000, tipCents: 0, method: 'CASH' }),
    ]
    await cambiarPrecios(m, 20)

    const acks = await replay(pedido)

    expect(acks.map(a => a.status)).toEqual(['ACKED', 'ACKED', 'ACKED'])
    const orderId = String((acks[0].result as any).orderId)
    expect(await cuentaDe(orderId)).toEqual({
      total: 30,
      debe: 0,
      estado: 'PAID',
      renglones: [{ producto: 15, extras: [15], total: 30, descuento: 0 }],
    })
    const [rastro, ...otros] = await rastroDe(orderId)
    expect(otros).toEqual([])
    expect(rastro).toMatchObject({ staffId: mesero, entity: 'Order' })
    expect(rastro.data).toMatchObject({ enLaCola: true, horaDeLaVenta: new Date(pedido[1].createdAtLocal).toISOString() })
    expect((rastro.data as any).lineas).toEqual([
      expect.objectContaining({ productId: m.cafe, producto: 'Café', cantidad: 1, precioRespetado: 15, precioActual: 20 }),
      expect.objectContaining({ modifierId: m.avena, extra: 'Leche de avena', cantidad: 1, precioRespetado: 15, precioActual: 20 }),
    ])
  })

  it('la ronda reenviada (respuesta perdida) después de otro cambio de precio no mueve la cuenta ni repite el rastro', async () => {
    const m = await menu(15)
    const { orderId } = await cuentaAbierta()
    const ronda = intent('ADD_ITEMS', { orderId, items: [visto(m)] })
    await cambiarPrecios(m, 20)
    await replay([ronda])
    const antes = await cuentaDe(orderId)
    expect(antes.total).toBe(30)

    await cambiarPrecios(m, 25)
    // Otro aparato la reenvía: sin la huella del primero, llega hasta la cuenta y se reconoce por la llave de cada renglón.
    const [ack] = await processIntents({
      venueId,
      staffId: mesero,
      deviceId: `otro-${aparato}`,
      intents: [{ ...ronda, seq: ++seq }],
      authorizeIntent: () => true,
    } as any)

    expect(ack.status).toBe('ACKED')
    expect(await cuentaDe(orderId)).toEqual(antes)
    expect(await rastroDe(orderId)).toHaveLength(1)
  })

  it('la ronda que llega con la mesa ya cobrada cae en su cuenta aparte al precio que vio el cliente', async () => {
    const m = await menu(15)
    const { t, orderId, version } = await cuentaAbierta()
    await addItemsToOrder(venueId, orderId, [{ productId: m.cafe, quantity: 1 }] as any, version, true)
    await payCashOrder(venueId, orderId, { amount: 1500, tip: 0, staffId: caja, idempotencyKey: `caja-${orderId}` })
    await clearTable(venueId, t)
    const ronda = intent('ADD_ITEMS', { orderId, items: [visto(m)] })
    await cambiarPrecios(m, 20)

    const [ack] = await replay([ronda])

    const aparte = (ack.result as any).cuentaAparte
    expect(aparte).toMatchObject({ total: 30 })
    expect(await cuentaDe(aparte.orderId)).toMatchObject({ total: 30, debe: 30, renglones: [{ producto: 15, extras: [15], total: 30 }] })
    expect(await rastroDe(aparte.orderId)).toHaveLength(1)
    expect(await rastroDe(orderId)).toHaveLength(0)
  })

  // Con lo que la tableta manda de verdad: la mesa abierta sin internet no dice qué saldo esperaba (Codex código r3 #2); la que ya existía
  // y se cobra sin internet, sí. En las dos el gerente ve cuánto sobró.
  it.each([
    { cual: 'abierta sin internet', nueva: true },
    { cual: 'que ya existía', nueva: false },
  ])('el efectivo ya recibido supera la cuenta de la mesa $cual: se guarda completo y queda dicho cuánto sobró', async ({ nueva }) => {
    const m = await menu(15)
    const cuenta = nueva ? { localOrderId: randomUUID() } : { orderId: (await cuentaAbierta()).orderId }
    const pedido = [
      ...(nueva ? [intent('OPEN_TABLE', { tableId: await mesa(), covers: 2, ...cuenta })] : []),
      intent('ADD_ITEMS', { ...cuenta, items: [visto(m)] }),
      intent('PAY_CASH', { ...cuenta, amountCents: 3000, method: 'CASH', ...(nueva ? {} : { expectedBalanceBeforeCents: 3000 }) }),
    ]
    await prisma.product.update({ where: { id: m.cafe }, data: { price: 20 } })
    await prisma.modifier.update({ where: { id: m.avena }, data: { price: 10 } })

    const ronda = (await replay(pedido)).at(-2)!

    // El café, a lo que vio ($15); el extra, a lo de hoy ($10). El cliente entregó $30: ningún peso se esconde.
    const orderId = String((ronda.result as any).orderId)
    expect(await cuentaDe(orderId)).toMatchObject({ total: 25, debe: 0, estado: 'PAID', renglones: [{ producto: 15, extras: [10] }] })
    expect((ronda.result as any).priceChanges).toEqual([
      expect.objectContaining({ modifierId: m.avena, displayedUnitPriceCents: 1500, unitPriceCents: 1000 }),
    ])
    const pagos = await prisma.payment.findMany({ where: { orderId }, select: { amount: true } })
    expect(pagos.map(p => Number(p.amount))).toEqual([30])
    expect(await avisoAlGerente('SOBREPAGO_DETECTADO', orderId)).toMatchObject({ totalPaid: 30, orderTotal: 25, overpaidBy: 5 })
    if (!nueva)
      expect(await avisoAlGerente('COBRO_SIN_RED_CON_DIFERENCIA', orderId)).toMatchObject({ saldoEsperado: 30, saldoDelServidor: 25 })
  })

  it('un precio que nunca fue real entra al de hoy: la ronda no se rechaza ni se frena la cola', async () => {
    const m = await menu(20)
    const { orderId } = await cuentaAbierta()

    const [ack] = await replay([intent('ADD_ITEMS', { orderId, items: [visto(m, 100)] })])

    expect(ack.status).toBe('ACKED')
    // El acuse también lo dice: la cuenta va a salir con otro total que el que vio el mesero.
    expect((ack.result as any).priceChanges).toHaveLength(2)
    expect(await cuentaDe(orderId)).toMatchObject({ total: 40, renglones: [{ producto: 20, extras: [20] }] })
    expect(await rastroDe(orderId)).toHaveLength(0)
  })
})

describe('MESAS · «Enviar» con internet', () => {
  it('el dueño subió los precios con la mesa en pantalla: se cobra lo que vio el cliente y la app no avisa nada', async () => {
    const m = await menu(15)
    const { orderId, version } = await cuentaAbierta()
    await cambiarPrecios(m, 20)

    const r = await enviar(orderId, version, [visto(m, 1500, { quantity: 2 })])

    expect(r).toMatchObject({ status: 200, body: { success: true } })
    expect(Number(r.body.data.total)).toBe(60)
    expect(r.body.data).not.toHaveProperty('priceChanges')
    expect(await cuentaDe(orderId)).toMatchObject({ total: 60, renglones: [{ producto: 15, extras: [15], total: 60 }] })
    const [rastro] = await rastroDe(orderId)
    expect(rastro).toMatchObject({ staffId: mesero })
    expect(rastro.data).toMatchObject({ enLaCola: false })
    expect((rastro.data as any).lineas.map((l: any) => l.cantidad)).toEqual([2, 2])
  })

  it('el dueño los bajó: se cobra el de hoy, sin rastro, y la respuesta dice qué cambió (producto y extra)', async () => {
    const m = await menu(20)
    const { orderId, version } = await cuentaAbierta()
    await cambiarPrecios(m, 15)

    const r = await enviar(orderId, version, [visto(m, 2000)])

    expect(await cuentaDe(orderId)).toMatchObject({ total: 30, renglones: [{ producto: 15, extras: [15], total: 30 }] })
    expect(r.body.data.priceChanges).toEqual([
      expect.objectContaining({ productId: m.cafe, productName: 'Café', displayedUnitPriceCents: 2000, unitPriceCents: 1500 }),
      expect.objectContaining({ productId: m.cafe, modifierId: m.avena, displayedUnitPriceCents: 2000, unitPriceCents: 1500 }),
    ])
    expect(await rastroDe(orderId)).toHaveLength(0)
  })

  it('se perdió la respuesta: el reenvío con red y el de la cola dicen lo MISMO que habría dicho la primera', async () => {
    const m = await menu(20)
    const { orderId, version } = await cuentaAbierta()
    await cambiarPrecios(m, 15)
    const id = randomUUID()
    const items = [visto(m, 2000, { externalId: `sync:${id}:0` })]
    const primera = await enviar(orderId, version, items)
    expect(primera.body.data.priceChanges).toHaveLength(2)

    const otraVez = await enviar(orderId, primera.body.data.version, items)
    const [ack] = await replay([{ ...intent('ADD_ITEMS', { orderId, items }), id }])

    expect(otraVez.body.data.priceChanges).toEqual(primera.body.data.priceChanges)
    expect((ack.result as any).priceChanges).toEqual(primera.body.data.priceChanges)
    expect(await cuentaDe(orderId)).toMatchObject({ total: 30, renglones: [{ total: 30 }] })
  })

  // La ronda se guardó y su respuesta se perdió: cuando la cola la reenvía, el SERVIDOR la reconoce por puertas distintas (Codex código r1 #3).
  it.each([
    {
      cuando: 'la cuenta ya se cobró en otra caja',
      pasa: (orderId: string) => payCashOrder(venueId, orderId, { amount: 3000, tip: 0, staffId: caja, idempotencyKey: `caja-${orderId}` }),
    },
    {
      cuando: 'la cuenta se canceló',
      pasa: (orderId: string) => prisma.order.update({ where: { id: orderId }, data: { status: 'CANCELLED' } }),
    },
    { cuando: 'el SERVIDOR cayó antes de guardar su acuse', pasa: caidaConHuella },
    { cuando: 'llevaba un combo', pasa: async () => {}, conCombo: true },
    { cuando: 'otra caja separó uno de sus dos cafés a otra cuenta', pasa: separarElPrimero, cafes: 2 },
  ])('reenviada cuando $cuando: el acuse también dice lo que se cobró distinto', async ({ pasa, conCombo, cafes = 1 }) => {
    const m = await menu(20)
    const { orderId, version } = await cuentaAbierta()
    await cambiarPrecios(m, 15)
    const id = randomUUID()
    const losCafes = Array.from({ length: cafes }, (_, n) => visto(m, 2000, { externalId: `sync:${id}:${n}` }))
    const items = [...losCafes, ...(conCombo ? [await combo()] : [])]
    const primera = await enviar(orderId, version, items)
    expect(primera.body.data.priceChanges).toHaveLength(2 * cafes)
    const ronda = { ...intent('ADD_ITEMS', { orderId, items }), id }
    await pasa(orderId, ronda)
    const antes = await cuentaDe(orderId)

    const [ack] = await replay([ronda])

    expect(ack.status).toBe('ACKED')
    expect((ack.result as any).priceChanges).toEqual(primera.body.data.priceChanges)
    expect(await cuentaDe(orderId)).toEqual(antes)
  })

  // Lo que se regaló DESPUÉS tampoco se cobra: no se anuncia, siga en su cuenta o en la que otra caja separó (Codex código r4 #2).
  it.each([
    { donde: 'su cuenta', cuentaDelRegalo: async (orderId: string) => orderId },
    { donde: 'la cuenta que otra caja separó', cuentaDelRegalo: separarElPrimero },
  ])(
    'reenviada cuando el gerente ya regaló uno de sus dos cafés en $donde: sólo se avisa del que sí se cobra',
    async ({ cuentaDelRegalo }) => {
      const m = await menu(20)
      const { orderId, version } = await cuentaAbierta()
      await cambiarPrecios(m, 15)
      const id = randomUUID()
      const items = [0, 1].map(n => visto(m, 2000, { externalId: `sync:${id}:${n}` }))
      const primera = await enviar(orderId, version, items)
      const regalo = await cuentaDelRegalo(orderId)
      await compOrderItem({ venueId, orderId: regalo, itemId: await elPrimero(regalo), reason: 'Amigos y familia', staffId: caja })

      const [ack] = await replay([{ ...intent('ADD_ITEMS', { orderId, items }), id }])

      expect(ack.status).toBe('ACKED')
      expect((ack.result as any).priceChanges).toEqual(primera.body.data.priceChanges.filter((c: any) => c.externalId === `sync:${id}:1`))
    },
  )

  // Leer lo que otra caja separó sólo sirve para avisar: ni la ronda ni el cobro que viene detrás la esperan (Codex código r4 #1 y r5 #1).
  const COMO_FALLA = ['falla', 'se queda esperando'] as const
  it.each(COMO_FALLA)(
    'leer el café que otra caja separó %s: la ronda se confirma con el aviso del otro y el cobro de atrás entra',
    async como => {
      const m = await menu(20)
      const { orderId, version } = await cuentaAbierta()
      await cambiarPrecios(m, 15)
      const id = randomUUID()
      const items = [0, 1].map(n => visto(m, 2000, { externalId: `sync:${id}:${n}` }))
      const primera = await enviar(orderId, version, items)
      await separarElPrimero(orderId)
      const lectura = sinLecturaDelAviso(como)

      const acks = await replay([
        { ...intent('ADD_ITEMS', { orderId, items }), id },
        intent('PAY_CASH', { orderId, amountCents: 3000, method: 'CASH', expectedBalanceBeforeCents: 3000 }),
      ])
      const lecturas = lectura.veces()
      lectura.quitar()

      expect(lecturas).toBe(1)
      expect(acks.map(a => a.status)).toEqual(['ACKED', 'ACKED'])
      expect((acks[0].result as any).priceChanges).toEqual(
        primera.body.data.priceChanges.filter((c: any) => c.externalId === `sync:${id}:1`),
      )
      expect(await cuentaDe(orderId)).toMatchObject({ total: 30, debe: 0, estado: 'PAID' })
    },
  )

  // La escritura ya calculó qué cobró distinto: perder una lectura de después no puede borrar el aviso para siempre (Codex código r2 #2).
  it.each([
    { donde: 'su cuenta', yaCobrada: false, como: COMO_FALLA[0] },
    { donde: 'su cuenta aparte', yaCobrada: true, como: COMO_FALLA[0] },
    { donde: 'su cuenta', yaCobrada: false, como: COMO_FALLA[1] },
  ])(
    'la lectura del aviso $como en cuanto se guardó la ronda en $donde: el acuse dice igual lo que se cobró distinto',
    async ({ yaCobrada, como }) => {
      const m = await menu(20)
      const { orderId, version } = await cuentaAbierta()
      if (yaCobrada) {
        await addItemsToOrder(venueId, orderId, [{ productId: m.cafe, quantity: 1 }] as any, version, true)
        await payCashOrder(venueId, orderId, { amount: 2000, tip: 0, staffId: caja, idempotencyKey: `caja-${orderId}` })
      }
      const ronda = intent('ADD_ITEMS', { orderId, items: [visto(m, 2000)] })
      await cambiarPrecios(m, 15)
      const lectura = sinLecturaDelAviso(como)

      const [ack] = await replay([ronda])
      // La misma ronda, reconocida por su huella: ahí sí hace falta leer. Sin lectura se confirma igual, sin el aviso.
      await caidaConHuella(orderId, { ...ronda, id: `${ronda.id}-b`, seq: ++seq })
      const [recuperada] = await replay([{ ...ronda, id: `${ronda.id}-b`, seq }])
      const lecturas = lectura.veces()
      lectura.quitar()

      expect(lecturas).toBe(1) // sólo la recuperada volvió a leer
      expect(ack.status).toBe('ACKED')
      expect((ack.result as any).priceChanges).toEqual([
        expect.objectContaining({ displayedUnitPriceCents: 2000, unitPriceCents: 1500 }),
        expect.objectContaining({ modifierId: m.avena, displayedUnitPriceCents: 2000, unitPriceCents: 1500 }),
      ])
      expect(recuperada).toMatchObject({ status: 'ACKED' })
      expect(recuperada.result).not.toHaveProperty('priceChanges')
    },
  )

  it('un catálogo de hace 4 días no se reconoce: entra al de hoy (nunca un 409) y la respuesta lo dice', async () => {
    const m = await menu(15)
    const { orderId, version } = await cuentaAbierta()
    await cambiarPrecios(m, 20)
    const viejo = new Date(Date.now() - 96 * 3_600_000).toISOString()

    const r = await enviar(orderId, version, [visto(m, 1500, { catalogAt: viejo })])

    expect(r.error).toBeUndefined()
    expect(await cuentaDe(orderId)).toMatchObject({ total: 40 })
    expect(r.body.data.priceChanges).toHaveLength(2)
  })

  it('sin la hora del catálogo («Repetir» algo que la tableta ya no tiene): se cobra el de hoy y la respuesta lo dice', async () => {
    const m = await menu(15)
    const { orderId, version } = await cuentaAbierta()
    await cambiarPrecios(m, 20)

    const r = await enviar(orderId, version, [visto(m, 1500, { catalogAt: undefined, displayedModifierPrices: undefined })])

    expect(await cuentaDe(orderId)).toMatchObject({ total: 40 })
    expect(r.body.data.priceChanges).toEqual([
      expect.objectContaining({ productId: m.cafe, displayedUnitPriceCents: 1500, unitPriceCents: 2000 }),
    ])
  })

  it('el mismo café dos veces, antes y después del cambio: cada renglón a lo que mostró', async () => {
    const m = await menu(15)
    const { orderId, version } = await cuentaAbierta()
    await cambiarPrecios(m, 20)
    const despues = { ...m, catalogAt: new Date().toISOString() }

    await enviar(orderId, version, [visto(m, 1500, { externalId: 'sync:r1:0' }), visto(despues, 2000, { externalId: 'sync:r1:1' })])

    expect((await cuentaDe(orderId)).renglones.map(r => r.total)).toEqual([30, 40])
  })

  it('por peso: $15/kg que vio × 0.5 kg, y el extra aparte', async () => {
    const m = await menu(15, { soldByWeight: true })
    const { orderId, version } = await cuentaAbierta()
    await cambiarPrecios(m, 20)

    await enviar(orderId, version, [visto(m, 1500, { weightQuantity: 0.5 })])

    expect(await cuentaDe(orderId)).toMatchObject({ total: 22.5, renglones: [{ producto: 15, extras: [15], total: 22.5 }] })
  })

  it('de cortesía: no se cobra, y lo regalado vale lo que vio el cliente', async () => {
    const m = await menu(15)
    const { orderId, version } = await cuentaAbierta()
    await cambiarPrecios(m, 20)

    await enviar(orderId, version, [visto(m, 1500, { isCortesia: true, cortesiaReason: 'Cumpleaños' })])

    expect(await cuentaDe(orderId)).toMatchObject({ total: 0, renglones: [{ producto: 15, extras: [15], total: 0, descuento: 30 }] })
  })

  it('de cortesía y el dueño lo bajó: no se anuncia (no se cobra), con red ni por la cola', async () => {
    const m = await menu(20)
    const { orderId, version } = await cuentaAbierta()
    await cambiarPrecios(m, 15)
    const regalado = visto(m, 2000, { isCortesia: true, cortesiaReason: 'Cumpleaños' })

    const r = await enviar(orderId, version, [regalado])
    const [ack] = await replay([intent('ADD_ITEMS', { orderId, items: [regalado] })])

    expect(r.body.data).not.toHaveProperty('priceChanges')
    expect(ack).toMatchObject({ status: 'ACKED', result: expect.not.objectContaining({ priceChanges: expect.anything() }) })
    expect(await cuentaDe(orderId)).toMatchObject({ total: 0 })
  })
})

// hz:nube0000:na9926fa (fase 3b): su ruta no es una «ronda» (`asNewRound=false`) y la comparten la libreta de «Órdenes» y el kiosco, que no
// mandan el precio visto: para ellos no cambia nada.
describe('MESAS en la TERMINAL · «Enviar ronda» con internet', () => {
  const llave = (n = 0, ronda = randomUUID()) => ({ externalId: `sync:${ronda}:${n}` })

  it('el dueño subió los precios: el café y el extra pedido DOS veces se cobran a lo que vio el cliente, con rastro y sin aviso', async () => {
    const m = await menu(10)
    const { orderId, version } = await cuentaAbierta()
    await cambiarPrecios(m, 12)

    const r = await enviarDeLaTerminal(orderId, version, [visto(m, 1000, { ...llave(), modifierIds: [m.avena, m.avena] })])

    expect(r).toMatchObject({ status: 200, body: { success: true } })
    expect(r.body.data).not.toHaveProperty('priceChanges')
    expect(await cuentaDe(orderId)).toMatchObject({ total: 30, debe: 30, renglones: [{ producto: 10, extras: [10, 10], total: 30 }] })
    const [rastro, ...otros] = await rastroDe(orderId)
    expect(otros).toEqual([])
    expect(rastro).toMatchObject({ staffId: mesero })
    expect((rastro.data as any).lineas.map((l: any) => [l.cantidad, l.precioRespetado, l.precioActual])).toEqual([
      [1, 10, 12],
      [2, 10, 12],
    ])
  })

  it('el dueño los bajó: se cobra el de hoy y la respuesta lo dice', async () => {
    const m = await menu(20)
    const { orderId, version } = await cuentaAbierta()
    await cambiarPrecios(m, 15)

    const r = await enviarDeLaTerminal(orderId, version, [visto(m, 2000, llave())])

    expect(await cuentaDe(orderId)).toMatchObject({ total: 30, renglones: [{ producto: 15, extras: [15] }] })
    expect(r.body.data.priceChanges).toEqual([
      expect.objectContaining({ productId: m.cafe, displayedUnitPriceCents: 2000, unitPriceCents: 1500 }),
      expect.objectContaining({ productId: m.cafe, modifierId: m.avena, displayedUnitPriceCents: 2000, unitPriceCents: 1500 }),
    ])
  })

  it('se perdió la respuesta y la cola la repite después de OTRO cambio: la cuenta no se mueve ni se repite el rastro', async () => {
    const m = await menu(15)
    const { orderId, version } = await cuentaAbierta()
    const id = randomUUID()
    const items = [visto(m, 1500, llave(0, id))]
    await cambiarPrecios(m, 20)
    await enviarDeLaTerminal(orderId, version, items)
    const antes = await cuentaDe(orderId)
    expect(antes.total).toBe(30)
    await cambiarPrecios(m, 25)

    const [ack] = await replay([{ ...intent('ADD_ITEMS', { orderId, items }), id }])

    expect(ack.status).toBe('ACKED')
    expect(await cuentaDe(orderId)).toEqual(antes)
    expect(await rastroDe(orderId)).toHaveLength(1)
  })

  it.each([
    { que: 'sin los campos (terminal vieja, «Órdenes», kiosco)', campos: {} },
    { que: 'con basura en los campos', campos: { displayedUnitPrice: '10', displayedModifierPrices: ['x'], catalogAt: 7 } },
  ])('$que: el precio de hoy, sin rastro, aviso ni rechazo', async ({ campos }) => {
    const m = await menu(15)
    const { orderId, version } = await cuentaAbierta()
    await cambiarPrecios(m, 20)

    const r = await enviarDeLaTerminal(orderId, version, [
      { productId: m.cafe, quantity: 1, modifierIds: [m.avena], ...llave(), ...campos },
    ])

    expect(r.status).toBe(200)
    expect(r.body.data).not.toHaveProperty('priceChanges')
    expect(await cuentaDe(orderId)).toMatchObject({ total: 40, renglones: [{ producto: 20, extras: [20] }] })
    expect(await rastroDe(orderId)).toHaveLength(0)
  })

  it('un renglón que YA estaba en la cuenta se actualiza como siempre: sin rastro de un precio que no se respetó', async () => {
    const m = await menu(15)
    const { orderId, version } = await cuentaAbierta()
    const suya = llave()
    const primera = await enviarDeLaTerminal(orderId, version, [{ productId: m.cafe, quantity: 1, ...suya }])
    await cambiarPrecios(m, 20)

    await enviarDeLaTerminal(orderId, primera.body.data.version, [{ ...visto(m, 1500, suya), modifierIds: [], quantity: 2 }])

    expect(await cuentaDe(orderId)).toMatchObject({ total: 40, renglones: [{ total: 40 }] })
    expect(await rastroDe(orderId)).toHaveLength(0)
  })

  it('no se vuelve «ronda»: el renglón entra sin sello de cocina, como hoy', async () => {
    const m = await menu(15)
    const { orderId, version } = await cuentaAbierta()
    await enviarDeLaTerminal(orderId, version, [visto(m, 1500, llave())])
    const renglon = await prisma.orderItem.findFirstOrThrow({ where: { orderId }, select: { sentToKitchenAt: true } })
    expect(renglon.sentToKitchenAt).toBeNull()
  })
})

describe('MESAS · quien lee la cuenta ve el extra a lo que se COBRÓ', () => {
  it('la terminal, el panel y la propia respuesta: $15 y $15 que suman $30, no el precio de hoy', async () => {
    const m = await menu(15)
    const { orderId, version } = await cuentaAbierta()
    await cambiarPrecios(m, 20)

    const r = await enviar(orderId, version, [visto(m)])

    const extras = (cuenta: any) => cuenta.items.map((i: any) => i.modifiers.map((x: any) => Number(x.price)))
    expect(extras(r.body.data)).toEqual([[15]])
    expect(extras(await getOrder(venueId, orderId))).toEqual([[15]])
    expect(extras(await getOrderById(venueId, orderId))).toEqual([[15]])
  })
})

describe('MESAS · lo que no cambia', () => {
  it('una app vieja (sin los campos) sigue cobrando el precio de hoy, sin rastro ni aviso', async () => {
    const m = await menu(15)
    const { orderId, version } = await cuentaAbierta()
    await cambiarPrecios(m, 20)

    const r = await enviar(orderId, version, [{ productId: m.cafe, quantity: 1, modifierIds: [m.avena] }])

    expect(await cuentaDe(orderId)).toMatchObject({ total: 40, renglones: [{ producto: 20, extras: [20], total: 40 }] })
    expect(r.body.data).not.toHaveProperty('priceChanges')
    expect(await rastroDe(orderId)).toHaveLength(0)
  })

  it('el carrito completo de la TPV (no es una ronda) sigue al precio de hoy aunque traiga los campos', async () => {
    const m = await menu(15)
    const { orderId, version } = await cuentaAbierta()
    await cambiarPrecios(m, 20)

    await addItemsToOrder(venueId, orderId, [visto(m)] as any, version)

    expect(await cuentaDe(orderId)).toMatchObject({ total: 40 })
    expect(await rastroDe(orderId)).toHaveLength(0)
  })

  it('lo que ya se había enviado conserva su precio cuando entra una ronda nueva', async () => {
    const m = await menu(15)
    const { orderId, version } = await cuentaAbierta()
    const primera = await enviar(orderId, version, [visto(m, 1500, { externalId: 'sync:a:0' })])
    await cambiarPrecios(m, 20)
    const hoy = { ...m, catalogAt: new Date().toISOString() }

    await enviar(orderId, primera.body.data.version, [visto(hoy, 2000, { externalId: 'sync:b:0' })])

    expect(await cuentaDe(orderId)).toMatchObject({ total: 70, renglones: [{ total: 30 }, { total: 40 }] })
  })
})

describe('MESAS · un descuento dirigido a un extra', () => {
  it('50 % en la leche: sobre los $15 que se cobraron por ella, no sobre los $20 de hoy', async () => {
    const m = await menu(15)
    const { orderId, version } = await cuentaAbierta()
    await cambiarPrecios(m, 20)
    await enviar(orderId, version, [visto(m)])
    const { id } = await prisma.discount.create({
      data: { venueId, name: '50 % en leches', type: 'PERCENTAGE', value: 50, scope: 'MODIFIER', targetModifierIds: [m.avena] },
    })
    const quien = await prisma.staffVenue.findFirstOrThrow({ where: { venueId, staffId: caja } })

    const r = await applyPredefinedDiscount(venueId, orderId, id, quien.id)

    expect(r).toMatchObject({ success: true, amount: 7.5, newOrderTotal: 22.5 })
  })
})
