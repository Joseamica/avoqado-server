/**
 * hz:5bda0b30:D3 — la ronda con combos que llega SIN RED se guarda ENTERA o nada (PostgreSQL real, servicios reales).
 *
 * Antes cada combo se guardaba en su propia transacción y los productos en otra: si el SERVIDOR moría a la mitad, quedaba un
 * combo guardado sin aviso a cocina, la ronda terminaba en `OUTCOME_UNKNOWN` (no se retomaba) y lo que faltaba nunca llegaba
 * a la cuenta (Codex r4 F1); y cualquiera de fuera (el barrido de cocina, otra caja) veía media ronda que la compensación
 * podía borrar después (F3/F4). Ahora la ronda entera es UNA transacción, como la ronda con red, y se retoma por su huella.
 */
import { randomUUID } from 'crypto'
import prisma from '@/utils/prismaClient'
import { updatePromotion } from '@/services/dashboard/promotion.dashboard.service'
import { processIntents } from '@/services/mobile/sync.mobile.service'
import { listPromotionsForPos } from '@/services/promotions/promotionCatalog.service'
import { BadRequestError } from '@/errors/AppError'
import { addItemsToOrder } from '@/services/tpv/order.tpv.service'

jest.mock('@/communication/sockets', () => ({ __esModule: true, default: { getBroadcastingService: () => null } }))
jest.setTimeout(60_000)

const fixture = `combos-${randomUUID().slice(0, 8)}`
let venueId: string
let staffId: string
let productId: string
let promotionId: string
let selections: Array<{ groupId: string; optionId: string }>
const device = 'device-combos'
let seq = 0

const params = (intents: any[]) => ({ venueId, staffId, deviceId: device, intents, authorizeIntent: () => true })

beforeAll(async () => {
  const org = await prisma.organization.create({ data: { name: fixture, email: `${fixture}@example.test`, phone: '' } })
  // TRIAL = negocio de prueba: sin candados de plan (mesas, combos y pantalla de cocina).
  const venue = await prisma.venue.create({
    data: { organizationId: org.id, name: fixture, slug: fixture, type: 'RESTAURANT', status: 'TRIAL' },
  })
  venueId = venue.id
  await prisma.venueSettings.create({ data: { venueId, enableShifts: false, requirePinLogin: false } })
  const staff = await prisma.staff.create({ data: { email: `${fixture}@staff.test`, firstName: 'Combos', lastName: 'QA', active: true } })
  staffId = staff.id
  await prisma.staffVenue.create({ data: { venueId, staffId, role: 'OWNER' } })
  // Una estación con pantalla de cocina: la ronda de mesa deja su marca y arma su comanda.
  await prisma.printStation.create({
    data: { venueId, name: 'Cocina', isDefault: true, hasKitchenDisplay: true, kitchenDisplaySince: new Date(Date.now() - 3_600_000) },
  })
  const cat = await prisma.menuCategory.create({ data: { venueId, name: 'Cocina', slug: 'cocina' } })
  const plato = await prisma.product.create({ data: { venueId, categoryId: cat.id, name: 'Plato', sku: `${fixture}-A`, price: 100 } })
  const bebida = await prisma.product.create({ data: { venueId, categoryId: cat.id, name: 'Bebida', sku: `${fixture}-B`, price: 50 } })
  productId = plato.id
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

/** Una cuenta de mesa abierta por la cola sin red (servicio real de mesas). */
async function cuentaDeMesa(): Promise<{ orderId: string; localOrderId: string }> {
  const table = await prisma.table.create({ data: { venueId, number: randomUUID(), capacity: 4, qrCode: randomUUID() } })
  const localOrderId = randomUUID()
  const [ack] = await processIntents(
    params([{ id: randomUUID(), seq: ++seq, type: 'OPEN_TABLE', payload: { tableId: table.id, covers: 2, localOrderId } }]),
  )
  expect(ack.status).toBe('ACKED')
  return { orderId: String(ack.result!.orderId), localOrderId }
}

/** Espera a que alguien esté formado por el candado de esa tabla: así la carrera se prueba con el instante exacto, sin relojes. */
async function esperandoCandado(tabla: string): Promise<void> {
  for (let i = 0; i < 100; i++) {
    const [{ n }] = await prisma.$queryRaw<Array<{ n: bigint }>>`
      SELECT count(*) AS n FROM pg_locks l JOIN pg_class c ON c.oid = l.relation
      WHERE c.relname = ${tabla} AND NOT l.granted AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())`
    if (n > 0n) return
    await new Promise(r => setTimeout(r, 50))
  }
  throw new Error(`nadie esperó el candado de ${tabla}`)
}

const combo = (instanceId = randomUUID()) => ({ promotionRef: { promotionId, promotionInstanceId: instanceId, selections } })
const ronda = (localOrderId: string, items: any[]) => ({
  id: randomUUID(),
  seq: ++seq,
  type: 'ADD_ITEMS' as const,
  payload: { localOrderId, items },
})

/**
 * Intercepta el N-ésimo `orderPromotion.create` de cualquier transacción y corre `alLlegar` en ese instante (con la transacción
 * todavía abierta). Lo que `alLlegar` lance sale de la transacción como saldría un error real.
 */
function alGuardarElCombo(n: number, alLlegar: () => Promise<void>) {
  let vistos = 0
  const original = prisma.$transaction.bind(prisma)
  return jest.spyOn(prisma, '$transaction').mockImplementation(((cb: any, opts: any) =>
    typeof cb !== 'function'
      ? original(cb, opts)
      : original(
          async (tx: any) =>
            cb(
              new Proxy(tx, {
                get(target, key) {
                  if (key !== 'orderPromotion') return Reflect.get(target, key)
                  return new Proxy(target.orderPromotion, {
                    get(model, method) {
                      if (method !== 'create') return Reflect.get(model, method)
                      return async (args: any) => {
                        if (++vistos === n) await alLlegar()
                        return model.create(args)
                      }
                    },
                  })
                },
              }),
            ),
          opts,
        )) as any)
}

const combosDeLaRonda = (orderId: string, instanceIds: string[]) =>
  prisma.orderPromotion.count({ where: { orderId, instanceId: { in: instanceIds } } })
const comandaDeCombos = (orderId: string) =>
  prisma.kdsOrderItem.count({ where: { kdsOrder: { orderId }, orderPromotionId: { not: null } } })
const reservaDe = (id: string) => prisma.posSyncIntent.findUnique({ where: { venueId_idempotencyKey: { venueId, idempotencyKey: id } } })

describe('ronda de combos sin red: entera o nada', () => {
  it('(1) el SERVIDOR muere a la mitad de una ronda de dos combos: la retoma la guarda ENTERA, una vez, con su comanda', async () => {
    const { orderId, localOrderId } = await cuentaDeMesa()
    const [a, b] = [randomUUID(), randomUUID()]
    const r = ronda(localOrderId, [combo(a), combo(b)])

    // El proceso «muere» justo al guardar el segundo combo: se fotografía la reserva en ese instante (es lo que queda en la base
    // tras una caída) y la transacción en curso se pierde.
    let reservaAlMorir: any
    const espia = alGuardarElCombo(2, async () => {
      reservaAlMorir = await reservaDe(r.id)
      throw Object.assign(new Error('el proceso murió'), { code: 'P2028' })
    })
    try {
      await processIntents(params([r]))
    } finally {
      espia.mockRestore()
    }
    expect(reservaAlMorir).toMatchObject({ status: 'PROCESSING' })
    // La base queda como la dejó la caída: la reserva (sin ACK), envejecida 6 min.
    await prisma.posSyncIntent.deleteMany({ where: { venueId, idempotencyKey: r.id } })
    await prisma.posSyncIntent.create({ data: { ...reservaAlMorir, id: undefined, createdAt: new Date(Date.now() - 6 * 60_000) } })

    const [retomado] = await processIntents(params([r]))

    expect(retomado).toMatchObject({ id: r.id, status: 'ACKED' })
    expect(await combosDeLaRonda(orderId, [a, b])).toBe(2)
    const cuenta = await prisma.order.findUniqueOrThrow({ where: { id: orderId } })
    expect(Number(cuenta.total)).toBe(180)
    // Los dos combos (dos componentes cada uno) llegaron a la pantalla de cocina.
    expect(await comandaDeCombos(orderId)).toBe(4)
    expect(await reservaDe(r.id)).toMatchObject({ status: 'ACKED' })
  })

  it('(2) mientras la ronda guarda su segundo combo, nadie de fuera ve el primero; un rechazo definitivo no deja nada', async () => {
    const { orderId, localOrderId } = await cuentaDeMesa()
    const [a, b] = [randomUUID(), randomUUID()]
    const r = ronda(localOrderId, [combo(a), combo(b)])

    let vistosDesdeFuera = -1
    const espia = alGuardarElCombo(2, async () => {
      // El barrido de cocina y las otras cajas leen con su propia conexión, fuera de esta transacción.
      vistosDesdeFuera = await combosDeLaRonda(orderId, [a])
      throw new BadRequestError('Esa promoción no está publicada.')
    })
    let ack: any
    try {
      ;[ack] = await processIntents(params([r]))
    } finally {
      espia.mockRestore()
    }

    expect(vistosDesdeFuera).toBe(0)
    expect(ack).toMatchObject({ id: r.id, status: 'REJECTED', message: 'Esa promoción no está publicada.' })
    expect(await combosDeLaRonda(orderId, [a, b])).toBe(0)
    expect(await comandaDeCombos(orderId)).toBe(0)
    const cuenta = await prisma.order.findUniqueOrThrow({ where: { id: orderId } })
    expect(Number(cuenta.total)).toBe(0)
  })

  it('(3) ronda MIXTA (combo + producto) en mesa con pantalla: todo en la cuenta, una sola comanda de la ronda, total exacto', async () => {
    const { orderId, localOrderId } = await cuentaDeMesa()
    const a = randomUUID()
    const r = ronda(localOrderId, [combo(a), { productId, quantity: 2 }])

    const [ack] = await processIntents(params([r]))

    expect(ack).toMatchObject({ id: r.id, status: 'ACKED' })
    expect(await combosDeLaRonda(orderId, [a])).toBe(1)
    const cuenta = await prisma.order.findUniqueOrThrow({ where: { id: orderId }, include: { items: true } })
    expect(Number(cuenta.total)).toBe(290) // combo $90 + 2 × $100
    expect(cuenta.items.map(i => i.externalId).sort()).toEqual(
      [`sync:${r.id}:0:g:${selections[0].groupId}`, `sync:${r.id}:0:g:${selections[1].groupId}`, `sync:${r.id}:0`].sort(),
    )
    expect(await comandaDeCombos(orderId)).toBe(2)
    expect(await prisma.kdsOrderItem.count({ where: { kdsOrder: { orderId }, orderPromotionId: null } })).toBe(1)
  })

  // Codex r1 #1: una retoma deja a dos ejecutores con la misma ronda. El lento NUNCA borra lo que guardó el que ganó.
  it('(4) ejecutor lento: otro retomó y guardó la ronda mientras el lento estaba parado; el lento no toca nada del ganador', async () => {
    const { orderId, localOrderId } = await cuentaDeMesa()
    const [a, b] = [randomUUID(), randomUUID()]
    const r = ronda(localOrderId, [combo(a), combo(b), { productId, quantity: 1 }])
    const versionAntes = (await prisma.order.findUniqueOrThrow({ where: { id: orderId } })).version

    // El lento ya reservó y se queda parado 2 min justo antes de leer la cuenta: otro request retoma la reserva y guarda la ronda.
    let ganador: any
    const leerCuenta = prisma.order.findFirst.bind(prisma.order)
    const espia = jest.spyOn(prisma.order, 'findFirst').mockImplementation((async (args: any) => {
      if (ganador === undefined && args?.where?.id === orderId && args?.select?.version) {
        ganador = null
        await prisma.posSyncIntent.update({
          where: { venueId_idempotencyKey: { venueId, idempotencyKey: r.id } },
          data: { createdAt: new Date(Date.now() - 120_000) },
        })
        ;[ganador] = await processIntents(params([r]))
      }
      return leerCuenta(args)
    }) as any)
    let lento: any
    try {
      ;[lento] = await processIntents(params([r]))
    } finally {
      espia.mockRestore()
    }

    expect(ganador).toMatchObject({ id: r.id, status: 'ACKED' })
    expect(lento).toMatchObject({ id: r.id, status: 'ACKED' })
    expect(await combosDeLaRonda(orderId, [a, b])).toBe(2)
    expect(await prisma.orderItem.count({ where: { orderId, orderPromotionId: null } })).toBe(1)
    const cuenta = await prisma.order.findUniqueOrThrow({ where: { id: orderId } })
    expect(Number(cuenta.total)).toBe(280) // 2 combos de $90 + $100
    expect(cuenta.version).toBe(versionAntes + 1)
    expect(await comandaDeCombos(orderId)).toBe(4)
    expect(await reservaDe(r.id)).toMatchObject({ status: 'ACKED' })
  })

  // Codex r1 #2: la ruta con red guardó la ronda y perdió la respuesta; la caja la tenía también en su cola. Mientras, la cuenta se
  // cobró (o se reembolsó). El reenvío se contesta sin tocarla, como cuando cada combo contestaba «ya estaba».
  it.each(['PAID', 'REFUNDED'] as const)(
    '(5) el reenvío de una ronda YA guardada entera sobre una cuenta %s: ACKED sin tocarla',
    async paymentStatus => {
      const { orderId, localOrderId } = await cuentaDeMesa()
      const a = randomUUID()
      const { version } = await prisma.order.findUniqueOrThrow({ where: { id: orderId } })
      await addItemsToOrder(venueId, orderId, [combo(a)] as any, version, true)
      await prisma.order.update({
        where: { id: orderId },
        data: { paymentStatus, status: 'COMPLETED', paidAmount: 90, remainingBalance: 0 },
      })
      const antes = await prisma.order.findUniqueOrThrow({ where: { id: orderId } })

      const [ack] = await processIntents(params([ronda(localOrderId, [combo(a)])]))

      expect(ack).toMatchObject({ status: 'ACKED', result: { orderId, version: antes.version } })
      expect(await prisma.order.findUniqueOrThrow({ where: { id: orderId } })).toMatchObject({
        version: antes.version,
        status: 'COMPLETED',
        paymentStatus,
      })
      expect(await combosDeLaRonda(orderId, [a])).toBe(1)
    },
  )

  // Codex r2 #1: dos importes libres iguales de la misma ronda se guardan FUSIONADOS en un renglón con la primera llave. El
  // reconocimiento no puede exigir las dos llaves: la reembolsada se reabría y la cobrada rechazaba su propia ronda.
  it('(6) ronda YA guardada con dos importes libres iguales (se fusionan) sobre una cuenta REFUNDED: ACKED sin reabrirla', async () => {
    const { orderId, localOrderId } = await cuentaDeMesa()
    const a = randomUUID()
    const libre = { customName: 'Servicio de mesa', customUnitPriceCents: 500, quantity: 1 }
    const r = ronda(localOrderId, [combo(a), libre, libre])
    const { version } = await prisma.order.findUniqueOrThrow({ where: { id: orderId } })
    // La ruta con red la guardó con las mismas llaves de la cola y perdió la respuesta.
    await addItemsToOrder(
      venueId,
      orderId,
      [combo(a), { ...libre, externalId: `sync:${r.id}:0` }, { ...libre, externalId: `sync:${r.id}:1` }] as any,
      version,
      true,
    )
    expect(await prisma.orderItem.count({ where: { orderId, orderPromotionId: null } })).toBe(1)
    await prisma.order.update({
      where: { id: orderId },
      data: { paymentStatus: 'REFUNDED', status: 'COMPLETED', paidAmount: 100, remainingBalance: 0 },
    })
    const antes = await prisma.order.findUniqueOrThrow({ where: { id: orderId } })

    const [ack] = await processIntents(params([r]))

    expect(ack).toMatchObject({ status: 'ACKED', result: { orderId, version: antes.version } })
    expect(await prisma.order.findUniqueOrThrow({ where: { id: orderId } })).toMatchObject({
      version: antes.version,
      status: 'COMPLETED',
      paymentStatus: 'REFUNDED',
    })
  })

  // Codex r2 #2: la cola lee la cuenta vacía; antes de reconocer la ronda, la ruta con red la guarda. El ACK no puede contestar el
  // total y la versión de ANTES de la ronda (la caja reemplazaría una versión nueva por una vieja).
  it('(7) la ruta con red guarda la ronda entre la lectura de la cola y su reconocimiento: el ACK trae el total y la versión de después', async () => {
    const { orderId, localOrderId } = await cuentaDeMesa()
    const a = randomUUID()
    const r = ronda(localOrderId, [combo(a)])
    let guardada = false
    const leerCuenta = prisma.order.findFirst.bind(prisma.order)
    const espia = jest.spyOn(prisma.order, 'findFirst').mockImplementation((async (args: any) => {
      const leida = await leerCuenta(args)
      if (!guardada && args?.where?.id === orderId && args?.select?.version) {
        guardada = true
        await addItemsToOrder(venueId, orderId, [combo(a)] as any, (leida as any).version, true)
      }
      return leida
    }) as any)
    let ack: any
    try {
      ;[ack] = await processIntents(params([r]))
    } finally {
      espia.mockRestore()
    }

    const cuenta = await prisma.order.findUniqueOrThrow({ where: { id: orderId } })
    expect(guardada).toBe(true)
    expect(Number(cuenta.total)).toBe(90)
    expect(ack).toMatchObject({ status: 'ACKED', result: { orderId, version: cuenta.version, total: 90 } })
    expect(await combosDeLaRonda(orderId, [a])).toBe(1)
  })

  // Codex r3 #1 (founder, opción A): la ronda sólo se da por guardada si están TODAS sus llaves (tal como quedan tras normalizar) y
  // todos sus combos. Una ronda vieja de varias transacciones dejó su combo y el producto K, y su alta de productos falló antes de L:
  // el reenvío tiene que completar L, sin duplicar K ni el combo.
  // Decisión 1 de D7 (20-nov): una etiqueta propia del cliente (no `sync:<ronda>:<n>`) ya no se respeta en una ronda: se reemplaza por
  // la de la ronda, así que el caso «llave del cliente repetida de otra ronda» dejó de existir (ver la prueba de abajo).
  it.each([['ronda vieja a medias (llaves de la cola)', (r: { id: string }) => [`sync:${r.id}:0`, `sync:${r.id}:1`]]] as const)(
    '(8) %s: el combo y K ya estaban, falta L ⇒ el reenvío completa L sin duplicar nada',
    async (_caso, llaves) => {
      const { orderId, localOrderId } = await cuentaDeMesa()
      const a = randomUUID()
      const r0 = ronda(localOrderId, [])
      const [k, l] = llaves(r0)
      const r = {
        ...r0,
        payload: { ...r0.payload, items: [combo(a), { productId, quantity: 1, externalId: k }, { productId, quantity: 1, externalId: l }] },
      }
      // Lo que dejó guardado el intento anterior: el combo (su transacción) y K (de otra ronda o de esta misma); L nunca llegó.
      const { version } = await prisma.order.findUniqueOrThrow({ where: { id: orderId } })
      await addItemsToOrder(venueId, orderId, [combo(a), { productId, quantity: 1, externalId: k }] as any, version, true)

      const [ack] = await processIntents(params([r]))

      expect(ack).toMatchObject({ id: r.id, status: 'ACKED' })
      expect(await combosDeLaRonda(orderId, [a])).toBe(1)
      expect(await prisma.orderItem.count({ where: { orderId, externalId: k } })).toBe(1)
      expect(await prisma.orderItem.count({ where: { orderId, externalId: l } })).toBe(1)
      expect(Number((await prisma.order.findUniqueOrThrow({ where: { id: orderId } })).total)).toBe(290) // combo $90 + 2 × $100
    },
  )

  it('(8b) decisión 1 de D7: una etiqueta propia del cliente se reemplaza por la de su ronda (y su reenvío ya no la reconoce: consecuencia aceptada)', async () => {
    const { orderId, localOrderId } = await cuentaDeMesa()
    const r0 = ronda(localOrderId, [])
    const k = 'k-cliente-' + randomUUID().slice(0, 6)
    const r = { ...r0, payload: { ...r0.payload, items: [{ productId, quantity: 1, externalId: k }] } }

    const [ack] = await processIntents(params([r]))

    expect(ack).toMatchObject({ id: r.id, status: 'ACKED' })
    expect(await prisma.orderItem.count({ where: { orderId, externalId: k } })).toBe(0)
    expect(await prisma.orderItem.count({ where: { orderId, externalId: `sync:${r.id}:0` } })).toBe(1)
  })

  // Modificadores en combo: la ronda de mesa cobra el extra de una pieza encima del combo y el mismo intent no lo duplica.
  it('(9) combo con extra (queso $15) por ADD_ITEMS: renglón con su modificador, total = combo + extra, y reproducir el intent no duplica', async () => {
    const { orderId, localOrderId } = await cuentaDeMesa()
    const grupo = await prisma.modifierGroup.create({ data: { venueId, name: `Extras-${fixture}`, active: true } })
    const queso = await prisma.modifier.create({ data: { groupId: grupo.id, name: 'Queso extra', price: 15 } })
    await prisma.productModifierGroup.create({ data: { productId, groupId: grupo.id } })
    const comboConExtra = (instanceId: string) => ({
      promotionRef: {
        promotionId,
        promotionInstanceId: instanceId,
        selections: selections.map((sel, i) => (i === 0 ? { ...sel, modifierIds: [queso.id] } : sel)),
      },
    })
    const a = randomUUID()
    const r = ronda(localOrderId, [comboConExtra(a)])

    const [ack] = await processIntents(params([r]))
    expect(ack).toMatchObject({ id: r.id, status: 'ACKED' })
    const [replay] = await processIntents(params([r])) // el mismo intent otra vez (huella igual)
    expect(replay).toMatchObject({ id: r.id, status: 'ACKED' })

    expect(await combosDeLaRonda(orderId, [a])).toBe(1)
    const cuenta = await prisma.order.findUniqueOrThrow({ where: { id: orderId } })
    expect(Number(cuenta.total)).toBe(105) // combo $90 + queso $15
    const filas = await prisma.orderItemModifier.findMany({ where: { orderItem: { orderId } } })
    expect(filas).toHaveLength(1)
    expect(filas[0]).toMatchObject({ modifierId: queso.id, name: 'Queso extra', quantity: 1 })
    expect(Number(filas[0].price)).toBe(15)
    expect(await prisma.orderItem.count({ where: { orderId, orderPromotion: { instanceId: a } } })).toBe(2)
  })

  // La hora para la cocina lleva un piso de 24 h (`clampSoldAt`); la de la promoción no, o la marca saldría de una hora inventada (Codex r2 #6).
  it.each([
    ['terminó DESPUÉS de venderlo: sin marca', 50, false],
    ['ya había terminado al venderlo: por revisar', 60, true],
  ])('(11) hz:2790c379:D1 · dos días sin internet y el combo %s; la mesa no queda debiendo', async (_caso, terminoHace, porRevisar) => {
    const { orderId, localOrderId } = await cuentaDeMesa()
    const instancia = randomUUID()
    const HORA = 3_600_000
    await prisma.promotion.update({ where: { id: promotionId }, data: { validUntil: new Date(Date.now() - terminoHace * HORA) } })
    try {
      const [ack] = await processIntents(params([{ ...ronda(localOrderId, [combo(instancia)]), createdAtLocal: Date.now() - 55 * HORA }]))
      expect(ack).toMatchObject({ status: 'ACKED' })
      expect(Number((await prisma.order.findUniqueOrThrow({ where: { id: orderId } })).total)).toBe(90)
      expect(await prisma.orderPromotion.findFirstOrThrow({ where: { orderId, instanceId: instancia } })).toMatchObject({
        needsReview: porRevisar,
      })
    } finally {
      await prisma.promotion.update({ where: { id: promotionId }, data: { validUntil: null } })
    }
  })

  // La fecha también puede venir como texto ISO dentro del payload (contrato de `clampSoldAt`; Codex r3 #3).
  it('(12) hz:2790c379:D1 · la hora de la ronda en texto ISO decide igual que en milisegundos: vendida antes de terminar, sin marca', async () => {
    const { orderId, localOrderId } = await cuentaDeMesa()
    const instancia = randomUUID()
    const MIN = 60_000
    await prisma.promotion.update({ where: { id: promotionId }, data: { validUntil: new Date(Date.now() - 20 * MIN) } })
    try {
      const r = ronda(localOrderId, [combo(instancia)])
      const payload = { ...r.payload, createdAtLocal: new Date(Date.now() - 25 * MIN).toISOString() }
      const [ack] = await processIntents(params([{ ...r, payload }]))
      expect(ack).toMatchObject({ status: 'ACKED' })
      expect(await prisma.orderPromotion.findFirstOrThrow({ where: { orderId, instanceId: instancia } })).toMatchObject({
        netCents: 9000,
        needsReview: false,
      })
    } finally {
      await prisma.promotion.update({ where: { id: promotionId }, data: { validUntil: null } })
    }
  })

  // Precio viejo con opciones nuevas: la caja vendería a $90 algo que el servidor reconoce como la promoción de $120 (Codex r2 #2, r3 #1).
  it('(13) hz:2790c379:D1 · el dueño guarda mientras la caja baja la lista: precio y opciones salen de la misma versión', async () => {
    const antes = await prisma.promotion.findUniqueOrThrow({
      where: { id: promotionId },
      include: { groups: { include: { options: true } } },
    })
    const opcion = antes.groups[0].options[0]
    let lista!: ReturnType<typeof listPromotionsForPos>
    try {
      await prisma.$transaction(
        async tx => {
          await tx.$executeRaw`LOCK TABLE "PromotionOption" IN ACCESS EXCLUSIVE MODE`
          lista = listPromotionsForPos(venueId) // ya leyó el precio; se queda esperando las opciones
          await esperandoCandado('PromotionOption')
          await tx.promotion.update({ where: { id: promotionId }, data: { priceCents: 12_000 } })
          await tx.promotionOption.update({ where: { id: opcion.id }, data: { quantity: 3 } })
        },
        { timeout: 20_000 },
      )
      const tarjeta = (await lista).active.find(p => p.id === promotionId)!
      const leida = tarjeta.groups.flatMap(g => g.options).find(o => o.id === opcion.id)!
      expect([tarjeta.priceCents, leida.quantity]).toEqual([9000, 1])
    } finally {
      await prisma.promotion.update({ where: { id: promotionId }, data: { priceCents: 9000 } })
      await prisma.promotionOption.update({ where: { id: opcion.id }, data: { quantity: 1 } })
    }
  })

  // Una consulta suelta esperaba conexión 10 s; una transacción de Prisma, 2 s si no se le dice (Codex r4 #1).
  it('(14) hz:2790c379:D1 · con todas las conexiones ocupadas 3 s, la caja recibe su lista igual', async () => {
    const cupo = Number(
      new URL(process.env.DATABASE_URL!).searchParams.get('connection_limit') ?? process.env.DATABASE_CONNECTION_LIMIT ?? 18,
    )
    // `.then()`: Prisma no manda la consulta hasta que alguien la espera.
    const ocupar = (segundos: number) =>
      Array.from({ length: cupo }, () => prisma.$queryRaw`SELECT 1 AS uno FROM pg_sleep(${segundos})`.then(() => null))
    const pausa = () => new Promise(r => setTimeout(r, 200))
    // La fila es por turno: 1) todo ocupado 1 s; 2) la lista pide la zona del negocio; 3) todo ocupado 3 s más, justo antes de su transacción.
    const antes = ocupar(1)
    await pausa()
    const inicio = Date.now()
    let tardo = 0
    const pedida = listPromotionsForPos(venueId).finally(() => (tardo = Date.now() - inicio))
    await pausa()
    const despues = ocupar(3)
    const lista = await pedida.finally(() => Promise.all([...antes, ...despues]))
    expect(lista.active.map(p => p.id)).toContain(promotionId)
    expect(tardo).toBeGreaterThan(3_000) // de verdad esperó: sin esto la prueba no probaría nada
  })

  // Las últimas dos: la (10) le cambia los grupos al combo de la suite.
  it('(10) hz:2790c379:D1 · el dueño editó el combo antes de que la ronda subiera: entra con lo que vio el cliente', async () => {
    const { orderId, localOrderId } = await cuentaDeMesa()
    const instancia = randomUUID()
    const pedidaAntes = { ...ronda(localOrderId, [combo(instancia)]), createdAtLocal: Date.now() - 60_000 }
    const productos = await prisma.promotionOption.findMany({ where: { group: { promotionId } }, select: { productId: true } })
    await updatePromotion(venueId, promotionId, {
      price: 120,
      groups: productos.map((o, i) => ({
        name: `Grupo ${i}`,
        options: [{ productId: o.productId, quantity: 1, chargedQuantity: 1, priceDelta: 0 }],
      })),
    })

    const [ack] = await processIntents(params([pedidaAntes]))

    expect(ack).toMatchObject({ status: 'ACKED' })
    expect(Number((await prisma.order.findUniqueOrThrow({ where: { id: orderId } })).total)).toBe(90)
    expect(await prisma.orderPromotion.findFirstOrThrow({ where: { orderId, instanceId: instancia } })).toMatchObject({
      netCents: 9000,
      needsReview: false,
    })
  })

  it('(15) hz:afea9bc6:D8 · CON red, el combo ya estaba en la ronda cuando el dueño lo editó: entra con lo que vio el cliente', async () => {
    const { orderId } = await cuentaDeMesa()
    const version = async () => (await prisma.order.findUniqueOrThrow({ where: { id: orderId } })).version
    const { promotionRef } = combo() // las opciones de antes de la edición de (10)
    const mandar = async (ref: object) => addItemsToOrder(venueId, orderId, [{ promotionRef: ref }] as any, await version(), true)

    await expect(mandar(promotionRef)).rejects.toThrow('Falta elegir') // sin su hora, como antes
    await mandar({ ...promotionRef, addedAt: new Date(Date.now() - 60_000).toISOString() })

    expect(Number((await prisma.order.findUniqueOrThrow({ where: { id: orderId } })).total)).toBe(90)
  })
})
