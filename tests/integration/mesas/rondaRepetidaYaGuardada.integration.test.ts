/**
 * hz:ad478f92:D2 — la cola reenvía una ronda que el SERVIDOR YA guardó (la respuesta del envío con red se perdió) y mientras tanto la
 * cuenta cambió de manos: otra caja la juntó o la canceló, o el gerente le pasó la mesa a otro mesero. Postgres REAL, servicios de
 * verdad.
 *
 * Antes: el reenvío chocaba con el rechazo de la cuenta («Esta cuenta está cancelada, abre una nueva.») o del dueño de la mesa, y la
 * ronda salía en «Acciones rechazadas» aunque el producto ya estaba en la cuenta; si el mesero la capturaba otra vez, se cobraba doble.
 * Ahora: si la ronda está ENTERA en el negocio (cada llave en alguna cuenta o anulada después, cada combo con su instancia), se
 * confirma sin escribir, como ya hace la huella de la cola. Si falta una pieza, o la ronda nunca llegó, se rechaza como antes; menos
 * sobre una cuenta que se JUNTÓ, donde sigue a sus productos con las reglas de esa otra cuenta (S7, hz:14c40593:D4).
 */
import { randomUUID } from 'crypto'
import prisma from '@/utils/prismaClient'
import { processIntents } from '@/services/mobile/sync.mobile.service'
import { cancelOrder, mergeOrders, splitOrderItems } from '@/services/mobile/order.mobile.service'
import { assignTable } from '@/services/tpv/table.tpv.service'
import { addItemsToOrder, voidItems } from '@/services/tpv/order.tpv.service'

jest.mock('@/communication/sockets', () => ({ __esModule: true, default: { getBroadcastingService: () => null } }))
jest.setTimeout(60_000)

const fixture = `d2r-${randomUUID().slice(0, 8)}`
let venueId: string
let mesera: string
let otroMesero: string
let caja: string
let cafe: string
let pan: string
let promotionId: string
let selections: Array<{ groupId: string; optionId: string }>
const aparatoMesera = `pax-${fixture}`
let seq = 0

const replay = (intents: any[]) =>
  processIntents({ venueId, staffId: mesera, deviceId: aparatoMesera, intents, authorizeIntent: () => true })

/** El reenvío por la cola de la ronda `r` (mismo id que su envío con red, como hace la TPV con su write-ahead). */
const reenvio = (r: string, orderId: string, items: any[]) => ({
  id: r,
  seq: ++seq,
  staffId: mesera,
  type: 'ADD_ITEMS' as const,
  payload: { orderId, items },
  createdAtLocal: Date.now() - 60_000,
})

const versionDe = async (orderId: string) =>
  (await prisma.order.findUniqueOrThrow({ where: { id: orderId }, select: { version: true } })).version
const fotoDe = async (orderId: string) => {
  const o = await prisma.order.findUniqueOrThrow({ where: { id: orderId }, select: { total: true, status: true, version: true } })
  return { status: o.status, total: Number(o.total), version: o.version, renglones: await prisma.orderItem.count({ where: { orderId } }) }
}
/** Cuántas veces vive la llave en TODO el negocio. */
const copias = (llave: string) => prisma.orderItem.count({ where: { externalId: llave, order: { venueId } } })

const mesa = async () =>
  (await prisma.table.create({ data: { venueId, number: randomUUID().slice(0, 6), capacity: 4, qrCode: randomUUID() } })).id

/**
 * La mesera abre una mesa y manda con red la ronda `r` (un café); el SERVIDOR la guarda y la respuesta se pierde. Sin combos va como el
 * PATCH de la TPV (`asNewRound` = false, cada línea con su llave: Codex r1, «pruebas que faltan»); con combos, como ronda de mesa
 * (ANDROID), porque el PATCH no acepta combos.
 */
async function rondaGuardadaConRed(items?: (r: string) => any[]): Promise<{ a: string; r: string; lineas: any[] }> {
  const a = (await assignTable(venueId, await mesa(), mesera, 2)).order.id
  const r = randomUUID()
  const lineas = items ? items(r) : [{ productId: cafe, quantity: 1, externalId: `sync:${r}:0` }]
  await addItemsToOrder(
    venueId,
    a,
    lineas as any,
    await versionDe(a),
    lineas.some(it => it.promotionRef),
  )
  return { a, r, lineas }
}

beforeAll(async () => {
  const org = await prisma.organization.create({ data: { name: fixture, email: `${fixture}@example.test`, phone: '' } })
  // TRIAL = negocio de prueba: sin candados de plan (mesas y combos).
  venueId = (
    await prisma.venue.create({ data: { organizationId: org.id, name: fixture, slug: fixture, type: 'RESTAURANT', status: 'TRIAL' } })
  ).id
  await prisma.venueSettings.create({ data: { venueId, enableShifts: false, requirePinLogin: false, enforceTableOwnership: true } })
  const persona = async (n: string) =>
    (await prisma.staff.create({ data: { email: `${n}-${fixture}@staff.test`, firstName: n, lastName: 'Prueba', active: true } })).id
  mesera = await persona('mesera')
  otroMesero = await persona('otro')
  caja = await persona('caja')
  await prisma.staffVenue.createMany({
    data: [
      { venueId, staffId: mesera, role: 'WAITER' },
      { venueId, staffId: otroMesero, role: 'WAITER' },
      { venueId, staffId: caja, role: 'OWNER' },
    ],
  })
  const cat = await prisma.menuCategory.create({ data: { venueId, name: 'Barra', slug: `barra-${fixture}` } })
  cafe = (await prisma.product.create({ data: { venueId, categoryId: cat.id, name: 'Café', sku: `C-${fixture}`, price: 40 } })).id
  pan = (await prisma.product.create({ data: { venueId, categoryId: cat.id, name: 'Pan', sku: `P-${fixture}`, price: 30 } })).id
  const plato = await prisma.product.create({ data: { venueId, categoryId: cat.id, name: 'Plato', sku: `PL-${fixture}`, price: 100 } })
  const bebida = await prisma.product.create({ data: { venueId, categoryId: cat.id, name: 'Bebida', sku: `B-${fixture}`, price: 50 } })
  const combo = await prisma.promotion.create({
    data: {
      venueId,
      name: 'Combo comida',
      type: 'BUNDLE',
      pricingMode: 'FIXED_TOTAL',
      priceCents: 9000,
      status: 'PUBLISHED',
      daysOfWeek: [],
      groups: {
        create: [
          { name: 'Plato', displayOrder: 0, options: { create: [{ productId: plato.id }] } },
          { name: 'Bebida', displayOrder: 1, options: { create: [{ productId: bebida.id }] } },
        ],
      },
    },
    include: { groups: { include: { options: true }, orderBy: { displayOrder: 'asc' } } },
  })
  promotionId = combo.id
  selections = combo.groups.map(g => ({ groupId: g.id, optionId: g.options[0].id }))
})
afterAll(async () => {
  await prisma.$disconnect()
}) // Se conservan las filas únicas de esta corrida como evidencia.

describe('hz:ad478f92:D2 · la ronda repetida que ya está guardada no se rechaza por lo que pasó después con la cuenta', () => {
  it('el caso de la ficha: otra caja juntó la cuenta en otra; el reenvío se confirma y el café sigue una sola vez, en el destino', async () => {
    const { a, r, lineas } = await rondaGuardadaConRed()
    const b = (await assignTable(venueId, await mesa(), caja, 2)).order.id
    await mergeOrders(venueId, b, a, caja)
    const destinoAntes = await fotoDe(b)
    expect(destinoAntes).toMatchObject({ total: 40, renglones: 1 })
    expect(await fotoDe(a)).toMatchObject({ status: 'CANCELLED', total: 0, renglones: 0 })

    const [ack] = await replay([reenvio(r, a, lineas)])

    expect(ack).toMatchObject({ id: r, status: 'ACKED' })
    // La forma de siempre (la cuenta que el aparato conoce, con su versión y su total de hoy) y, como la ronda tardía (D7), dónde quedó
    // la ronda: ANDROID la saca de «por sincronizar» con eso (Codex r1 #3).
    expect(Object.keys(ack.result as object).sort()).toEqual(['cuentaAparte', 'orderId', 'total', 'version'])
    expect(ack.result).toMatchObject({ orderId: a, total: 0, version: await versionDe(a) })
    expect((ack.result as any).cuentaAparte).toEqual({
      orderId: b,
      orderNumber: expect.any(String),
      version: destinoAntes.version,
      total: 40,
    })
    expect(await copias(`sync:${r}:0`)).toBe(1)
    expect(await fotoDe(b)).toEqual(destinoAntes)
    expect(await fotoDe(a)).toMatchObject({ status: 'CANCELLED', total: 0, renglones: 0 })
  })

  it('una ronda con combo y producto juntada en otra cuenta: se confirma sin crear otro combo', async () => {
    const instancia = randomUUID()
    const { a, r, lineas } = await rondaGuardadaConRed(r => [
      { promotionRef: { promotionId, promotionInstanceId: instancia, selections }, externalId: `sync:${r}:0` },
      { productId: pan, quantity: 1, externalId: `sync:${r}:1` },
    ])
    const b = (await assignTable(venueId, await mesa(), caja, 2)).order.id
    await mergeOrders(venueId, b, a, caja)
    const destinoAntes = await fotoDe(b)

    const [ack] = await replay([reenvio(r, a, lineas)])

    expect(ack).toMatchObject({ status: 'ACKED', result: { orderId: a, cuentaAparte: { orderId: b } } })
    expect(await prisma.orderPromotion.count({ where: { instanceId: instancia, order: { venueId } } })).toBe(1)
    expect(await copias(`sync:${r}:1`)).toBe(1)
    expect(await fotoDe(b)).toEqual(destinoAntes)
  })

  it('la cuenta se canceló (sin juntar) después de guardar la ronda: el reenvío se confirma y no la revive', async () => {
    const { a, r, lineas } = await rondaGuardadaConRed()
    await cancelOrder(venueId, a, 'prueba', caja)
    const antes = await fotoDe(a)
    expect(antes.status).toBe('CANCELLED')

    const [ack] = await replay([reenvio(r, a, lineas)])

    expect(ack).toMatchObject({ status: 'ACKED', result: { orderId: a, version: antes.version } })
    expect(await fotoDe(a)).toEqual(antes)
    expect(await copias(`sync:${r}:0`)).toBeLessThanOrEqual(1)
  })

  it('segundo caso (Codex r5 de hz:403fe421:D6): el gerente pasó la mesa a otro mesero; el reenvío se confirma sin escribir', async () => {
    const { a, r, lineas } = await rondaGuardadaConRed()
    await prisma.order.update({ where: { id: a }, data: { servedById: otroMesero } })
    const antes = await fotoDe(a)

    const [ack] = await replay([reenvio(r, a, lineas)])

    expect(ack).toMatchObject({ status: 'ACKED', result: { orderId: a, total: 40, version: antes.version } })
    expect((ack.result as any).cuentaAparte).toBeUndefined() // la ronda sigue en su cuenta: ANDROID la ve al releer
    expect(await fotoDe(a)).toEqual(antes)
    expect(await copias(`sync:${r}:0`)).toBe(1)
  })

  it('una pieza de la ronda se anuló antes de juntar: cuenta como guardada (su lápida) y no vuelve a la cuenta', async () => {
    const { a, r, lineas } = await rondaGuardadaConRed(r => [
      { productId: cafe, quantity: 1, externalId: `sync:${r}:0` },
      { productId: pan, quantity: 1, externalId: `sync:${r}:1` },
    ])
    const panId = (await prisma.orderItem.findFirstOrThrow({ where: { orderId: a, externalId: `sync:${r}:1` }, select: { id: true } })).id
    await voidItems(venueId, a, { itemIds: [panId], reason: 'prueba', staffId: caja, expectedVersion: await versionDe(a) })
    const b = (await assignTable(venueId, await mesa(), caja, 2)).order.id
    await mergeOrders(venueId, b, a, caja)
    const destinoAntes = await fotoDe(b)

    const [ack] = await replay([reenvio(r, a, lineas)])

    expect(ack.status).toBe('ACKED')
    expect(await copias(`sync:${r}:1`)).toBe(0)
    expect(await fotoDe(b)).toEqual(destinoAntes)
  })

  it('una ronda de puros combos juntada en otra cuenta: el ACK dice dónde quedaron sus productos (Codex r2 #1)', async () => {
    const instancia = randomUUID()
    const { a, r, lineas } = await rondaGuardadaConRed(r => [
      { promotionRef: { promotionId, promotionInstanceId: instancia, selections }, externalId: `sync:${r}:0` },
    ])
    const b = (await assignTable(venueId, await mesa(), caja, 2)).order.id
    await mergeOrders(venueId, b, a, caja)
    const destinoAntes = await fotoDe(b)

    const [ack] = await replay([reenvio(r, a, lineas)])

    // La instancia del combo se queda en la cuenta juntada (D34); sus productos pasan a B: el aviso nombra B.
    expect(ack).toMatchObject({ status: 'ACKED', result: { orderId: a, cuentaAparte: { orderId: b } } })
    expect(await prisma.orderPromotion.count({ where: { instanceId: instancia, order: { venueId } } })).toBe(1)
    expect(await fotoDe(b)).toEqual(destinoAntes)
  })

  it('el combo quedó en una cuenta que ya se cobró: se confirma sin mandar al mesero a una cuenta que ya no está en el plano (Codex r3 #3)', async () => {
    const instancia = randomUUID()
    const { a, r, lineas } = await rondaGuardadaConRed(r => [
      { promotionRef: { promotionId, promotionInstanceId: instancia, selections }, externalId: `sync:${r}:0` },
    ])
    const b = (await assignTable(venueId, await mesa(), caja, 2)).order.id
    await mergeOrders(venueId, b, a, caja)
    // La caja cobra B antes de que vuelva la red (aquí sólo su estado: lo que mira el plano).
    await prisma.order.update({ where: { id: b }, data: { status: 'COMPLETED', paymentStatus: 'PAID' } })

    const [ack] = await replay([reenvio(r, a, lineas)])

    expect(ack).toMatchObject({ status: 'ACKED', result: { orderId: a } })
    expect((ack.result as any).cuentaAparte).toBeUndefined()
    expect(await prisma.orderPromotion.count({ where: { instanceId: instancia, order: { venueId } } })).toBe(1)
  })

  it('la ronda quedó repartida en dos cuentas: se confirma sin nombrar un folio que sólo tiene una parte (Codex r2 #2)', async () => {
    const { a, r, lineas } = await rondaGuardadaConRed(r => [
      { productId: cafe, quantity: 1, externalId: `sync:${r}:0` },
      { productId: pan, quantity: 1, externalId: `sync:${r}:1` },
    ])
    const cafeId = (await prisma.orderItem.findFirstOrThrow({ where: { orderId: a, externalId: `sync:${r}:0` }, select: { id: true } })).id
    const separada = (await splitOrderItems(venueId, a, [cafeId], caja)).created.id
    const c = (await assignTable(venueId, await mesa(), caja, 2)).order.id
    await mergeOrders(venueId, c, a, caja)

    const [ack] = await replay([reenvio(r, a, lineas)])

    expect(ack).toMatchObject({ status: 'ACKED', result: { orderId: a } })
    expect((ack.result as any).cuentaAparte).toBeUndefined()
    expect(await copias(`sync:${r}:0`)).toBe(1)
    expect(await copias(`sync:${r}:1`)).toBe(1)
    expect(await prisma.orderItem.count({ where: { orderId: separada, externalId: `sync:${r}:0` } })).toBe(1)
  })

  /** Juntar pide productos en el origen: la cuenta trae una ronda anterior, y la que se reenvía es OTRA, que nunca llegó. */
  async function rondaQueNuncaLlego(duenoDeB: string) {
    const { a } = await rondaGuardadaConRed()
    const b = (await assignTable(venueId, await mesa(), duenoDeB, 2)).order.id
    await mergeOrders(venueId, b, a, caja)
    const r = randomUUID()
    return { a, b, r, reenviar: () => replay([reenvio(r, a, [{ productId: cafe, quantity: 1, externalId: `sync:${r}:0` }])]) }
  }

  it('la ronda NUNCA llegó y la cuenta ya está juntada: entra donde están sus productos, una sola vez (S7, hz:14c40593:D4)', async () => {
    const { a, b, r, reenviar } = await rondaQueNuncaLlego(mesera)

    const [ack] = await reenviar()

    expect(ack).toMatchObject({ status: 'ACKED', result: { orderId: a, cuentaAparte: { orderId: b, total: 80 } } })
    expect(await copias(`sync:${r}:0`)).toBe(1)
    expect(await fotoDe(b)).toMatchObject({ total: 80, renglones: 2 })
    expect(await fotoDe(a)).toMatchObject({ status: 'CANCELLED', renglones: 0 })
  })

  describe('lo que se sigue rechazando como antes', () => {
    it('la ronda NUNCA llegó y la cuenta se juntó con la de otro mesero: manda el candado del dueño de ésa', async () => {
      const { b, r, reenviar } = await rondaQueNuncaLlego(otroMesero)
      const antes = await fotoDe(b)

      const [ack] = await reenviar()

      expect(ack).toMatchObject({ status: 'REJECTED', errorCode: 'TABLE_OWNED_BY_OTHER' })
      expect(await copias(`sync:${r}:0`)).toBe(0)
      expect(await fotoDe(b)).toEqual(antes)
    })

    it('mesa de otro mesero y la ronda llegó a medias (falta una pieza): el candado del dueño sigue', async () => {
      const a = (await assignTable(venueId, await mesa(), mesera, 2)).order.id
      const r = randomUUID()
      // Sólo la primera pieza quedó guardada (una ronda vieja de varias transacciones, por ejemplo).
      await addItemsToOrder(venueId, a, [{ productId: cafe, quantity: 1, externalId: `sync:${r}:0` }] as any, await versionDe(a), true)
      await prisma.order.update({ where: { id: a }, data: { servedById: otroMesero } })
      const antes = await fotoDe(a)

      const [ack] = await replay([
        reenvio(r, a, [
          { productId: cafe, quantity: 1, externalId: `sync:${r}:0` },
          { productId: pan, quantity: 1, externalId: `sync:${r}:1` },
        ]),
      ])

      expect(ack).toMatchObject({ status: 'REJECTED', errorCode: 'TABLE_OWNED_BY_OTHER' })
      expect(await fotoDe(a)).toEqual(antes)
      expect(await copias(`sync:${r}:1`)).toBe(0)
    })

    it('mesa de otro mesero y una ronda nueva: el candado del dueño sigue', async () => {
      const a = (await assignTable(venueId, await mesa(), mesera, 2)).order.id
      await prisma.order.update({ where: { id: a }, data: { servedById: otroMesero } })
      const r = randomUUID()

      const [ack] = await replay([reenvio(r, a, [{ productId: cafe, quantity: 1, externalId: `sync:${r}:0` }])])

      expect(ack).toMatchObject({ status: 'REJECTED', errorCode: 'TABLE_OWNED_BY_OTHER' })
      expect(await copias(`sync:${r}:0`)).toBe(0)
    })
  })
})
