/**
 * Integración (base REAL desechable) — hz:a5bfc2b4:D1: «¿Es otro?» cuando lo que ya descontó el paquete fue su pedido de la tienda en línea. El
 * gasto y el regreso del pedido, el canje, el ajuste y el pago de su reserva son los de verdad; la cuenta y el pedido guardado se siembran, para
 * poner su día. Lo hecho a mano y sus reservas, sin pedidos: `llaveDeCanjeYAjuste.http` y `paqueteEnTotal.esOtro`.
 */
import cuid from 'cuid'
import type { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { venueStartOfDay } from '@/utils/datetime'
import { type TxConReintento, withDeadlockRetry } from '@/utils/serializableRetry'
import { gastarPaqueteEnTx, type OrigenDelGasto, regresarPaqueteEnTx } from '@/services/credits/paqueteDelPedido'
import { adjustItemBalance, redeemItemManually } from '@/services/dashboard/creditPack.dashboard.service'
import { redeemCreditsForReservation } from '@/services/reservation/creditRedemption.service'
import { asentar, enFila } from './enFila'
import { sembrarEstudio } from './sembrarPaqueteEnTotal'

const H = 3_600_000
const ZONA = 'America/Mexico_City'
/** Esa hora de HOY en la zona del negocio; con negativas, la de ayer (−1 = ayer a las 23:00). */
const hoyA = (hora: number) => new Date(venueStartOfDay(ZONA).getTime() + hora * H)
const hora = (cuando: Date) => cuando.toLocaleTimeString('es-MX', { timeStyle: 'short', timeZone: ZONA })
/** Ayer a las 4:00: pase lo que pase con el reloj, hace más de 12 h. */
const AYER = hoyA(-20)

type Pedido = Partial<Pick<Prisma.OnlineOrderUncheckedCreateInput, 'status' | 'arrivedAt'>>
type Guardado = Partial<Pick<Prisma.OnlineOrderGuardadoUncheckedCreateInput, 'status' | 'valeHasta' | 'llegoAt' | 'orderId'>>

describe('hz:a5bfc2b4:D1 · «¿Es otro?» y sus pedidos en línea (integración, base real)', () => {
  let estudio: Awaited<ReturnType<typeof sembrarEstudio>>
  let venueId: string
  let customerId: string
  let shake: string
  let agua: string
  /** «5 shakes». */
  let cincoShakes: string

  const nuevo = async (cubre: string[], cantidad: number) => (await estudio.saldo({ cubre, cantidad })).balanceId

  beforeEach(async () => {
    estudio = await sembrarEstudio('es-otro-pedido')
    venueId = estudio.venue.id
    customerId = estudio.ana.id
    const { id: categoryId } = await prisma.menuCategory.findFirstOrThrow({ where: { venueId }, select: { id: true } })
    const producto = (name: string) =>
      prisma.product.create({
        data: { venueId, categoryId, sku: name, name, price: 95, allowCreditRedemption: true },
        select: { id: true },
      })
    shake = (await producto('Shake')).id
    agua = (await producto('Agua')).id
    cincoShakes = await nuevo([shake], 5)
  })
  afterEach(() => estudio.limpiar())

  /** «Redimir» 1 desde una pantalla que sabe preguntar. Con `visto` es el «Sí, es otro». */
  const canjear = (id = cincoShakes, visto: string | null = null) =>
    redeemItemManually(venueId, id, estudio.staffVenueId, undefined, undefined, 1, visto)
  const quedan = async (id = cincoShakes) => (await prisma.creditItemBalance.findUniqueOrThrow({ where: { id } })).remainingQuantity

  /** Lo que contesta en vez de mover, con sus datos como los recibe la pantalla. */
  async function pregunta(toque: Promise<unknown>) {
    const no = await toque.then(
      () => undefined,
      (error: { code?: string; message: string; details?: unknown }) => error,
    )
    expect(no?.code).toBe('CREDIT_LOOKS_REPEATED')
    return { texto: no!.message, details: JSON.parse(JSON.stringify(no!.details)) }
  }

  /** La cuenta de un pedido en línea, nacida a esa hora. */
  async function cuenta(createdAt = new Date(), pedido: Pedido = {}) {
    const onlineOrder = {
      create: { venueId, paymentMode: 'PAY_AT_PICKUP' as const, trackingToken: cuid(), acceptDeadlineAt: createdAt, ...pedido },
    }
    const importe = { subtotal: 95, taxAmount: 0, total: 95 }
    const orden = await prisma.order.create({
      data: { venueId, customerId, orderNumber: cuid(), ...importe, createdAt, onlineOrder },
      select: { id: true },
    })
    return orden.id
  }
  /** Un pedido que se prepara al llegar. */
  async function guardado(datos: Guardado = {}) {
    const llave = cuid()
    const g = await prisma.onlineOrderGuardado.create({
      data: {
        ...{ venueId, customerId, folio: 'AB123', trackingToken: llave, idempotencyKey: llave, requestHash: llave, request: {} },
        ...{ total: 95, verifiedPhone: '+525550000000', valeHasta: hoyA(47), ...datos },
      },
      select: { id: true },
    })
    return g.id
  }
  /** Lo que descuenta ese pedido al hacerse, con la hora en que se pidió. */
  async function gastar(origen: OrigenDelGasto, { productId = shake, unidades = 1, cuando = new Date() } = {}) {
    const renglones = [{ lineIndex: 0, productId, unidades }]
    await withDeadlockRetry(tx => gastarPaqueteEnTx(tx, { venueId, customerId, origen, folio: 'AB123', renglones, ahora: new Date() }), {
      etiqueta: 'itest.gastar',
    })
    await prisma.creditTransaction.updateMany({ where: { ...origen, type: 'REDEEM' }, data: { createdAt: cuando } })
    return prisma.creditTransaction.findMany({ where: { ...origen, type: 'REDEEM' }, orderBy: { id: 'asc' } })
  }
  const regresar = (origen: OrigenDelGasto) =>
    withDeadlockRetry(tx => regresarPaqueteEnTx(tx, { venueId, folio: 'AB123', ...origen }), { etiqueta: 'itest' })

  /** Su cita de masaje de HOY a las 9, pagada con ese saldo. */
  async function reservaDeHoy(balanceId: string) {
    const productId = estudio.servicios.masaje
    const { id: reservationId, confirmationCode } = await prisma.reservation.create({
      data: {
        ...{ venueId, customerId, guestName: 'Ana', confirmationCode: cuid(), status: 'CONFIRMED', productId, productIds: [productId] },
        ...{ startsAt: hoyA(9), endsAt: hoyA(10), blockedEndsAt: hoyA(10), duration: 60 },
      },
    })
    const pago = { venueId, reservationId, confirmationCode, balanceIds: [balanceId], creditsPerBalance: 1, customerId }
    await prisma.$transaction(tx => redeemCreditsForReservation(tx, { ...pago, expectedProductIds: [productId] }))
  }

  it('pidió hoy con su paquete: pregunta, y lo dicen los datos (el panel) y el texto (el POS)', async () => {
    const [gasto] = await gastar({ orderId: await cuenta() })
    const { texto, details } = await pregunta(canjear())
    expect(texto).toBe('Su pedido en línea ya descontó 1 de Shake. Quedan 4.')
    expect(details).toEqual({
      lastTransactionId: gasto.id,
      quantity: -1,
      createdAt: gasto.createdAt.toISOString(),
      createdByName: 'Su pedido en línea',
      remaining: 4,
      otherPack: false,
    })
    expect(await quedan()).toBe(4)
  })

  describe('manda el día del pedido, no la hora en que descontó', () => {
    const pagado = { status: 'AWAITING_ARRIVAL' } as const
    const llegoHoy = () => ({ status: 'READY', arrivedAt: new Date() }) as const

    it.each<[string, () => Promise<OrigenDelGasto>]>([
      ['anoche lo pidió para la salida de hoy y todavía no llega', async () => ({ guardadoId: await guardado() })],
      [
        'anoche lo pidió y hoy llegó: su cuenta nació hoy',
        async () => ({ guardadoId: await guardado({ status: 'LLEGO', llegoAt: new Date(), orderId: await cuenta() }) }),
      ],
      [
        'anoche lo pidió, hoy llegó y a su cuenta le quitaron la clienta',
        async () => {
          const orderId = await cuenta()
          await prisma.order.update({ where: { id: orderId }, data: { customerId: null } })
          return { guardadoId: await guardado({ status: 'LLEGO', llegoAt: new Date(), orderId }) }
        },
      ],
      ['ayer lo pagó en línea y hoy se le espera', async () => ({ orderId: await cuenta(AYER, pagado) })],
      ['ayer lo pagó en línea y hoy llegó', async () => ({ orderId: await cuenta(AYER, llegoHoy()) })],
      [
        'ayer lo pagó en la barra para la salida de hoy',
        async () => ({ guardadoId: await guardado({ status: 'LLEGO', llegoAt: AYER, orderId: await cuenta(AYER, pagado) }) }),
      ],
      [
        'ayer lo pagó en la barra y hoy se le preparó',
        async () => ({ guardadoId: await guardado({ status: 'LLEGO', llegoAt: AYER, orderId: await cuenta(AYER, llegoHoy()) }) }),
      ],
    ])('%s: pregunta', async (_n, pedido) => {
      const [gasto] = await gastar(await pedido(), { cuando: AYER })
      const { texto, details } = await pregunta(canjear())
      expect(texto).toBe('Su pedido en línea ya descontó 1 de Shake. Quedan 4.')
      expect(details).toMatchObject({ lastTransactionId: gasto.id, quantity: -1, createdAt: AYER.toISOString() })
    })

    it.each<[string, () => Promise<OrigenDelGasto>]>([
      ['ayer lo pidió y lo recogió', async () => ({ orderId: await cuenta(AYER, { status: 'COMPLETED', arrivedAt: AYER }) })],
      [
        'ayer lo apuntó, llegó y lo recogió',
        async () => ({
          guardadoId: await guardado({ status: 'LLEGO', llegoAt: AYER, orderId: await cuenta(AYER, { status: 'COMPLETED' }) }),
        }),
      ],
      [
        'el que apuntó ya venció y su crédito está por regresar',
        async () => ({ guardadoId: await guardado({ valeHasta: new Date(Date.now() - H) }) }),
      ],
    ])('%s: no pregunta, aunque el movimiento sea de hace un rato', async (_n, pedido) => {
      await gastar(await pedido())
      await canjear()
      expect(await quedan()).toBe(3)
    })
  })

  it.each<[string, () => Promise<OrigenDelGasto>]>([
    ['el de hoy', async () => ({ orderId: await cuenta() })],
    ['el que apuntó', async () => ({ guardadoId: await guardado() })],
  ])('cancelado y con su crédito de regreso (%s): no pregunta', async (_n, pedido) => {
    const origen = await pedido()
    await gastar(origen)
    expect(await regresar(origen)).toBe(1)
    await canjear()
    expect(await quedan()).toBe(4)
  })

  it('dos pedidos: el texto dice los 2 y los datos el último, con el otro en «antes»; uno cancelado aparte no estorba', async () => {
    const [primero] = await gastar({ orderId: await cuenta() }, { cuando: hoyA(-1) })
    const cancelado = { orderId: await cuenta() }
    await gastar(cancelado)
    await regresar(cancelado)
    const [segundo] = await gastar({ guardadoId: await guardado() }, { cuando: new Date(hoyA(0).getTime() + 1) })
    const { texto, details } = await pregunta(canjear())
    expect(texto).toBe('Sus 2 pedidos en línea ya descontaron 2. Quedan 3.')
    expect(details).toMatchObject({
      quantity: -1,
      createdByName: 'Su pedido en línea',
      createdAt: segundo.createdAt.toISOString(),
      earlierQuantity: -1,
    })
    expect(details.lastTransactionId).toBe([segundo.id, primero.id].join())
  })

  it('un pedido que pagaron dos paquetes es UNO, y se nombra lo que lo pagó', async () => {
    const { balanceId: unAguaOShake } = await estudio.saldo({ cubre: [agua, shake], cantidad: 1, expiresAt: new Date(Date.now() + H) })
    await gastar({ orderId: await cuenta() }, { unidades: 2 })
    expect([await quedan(unAguaOShake), await quedan()]).toEqual([0, 4])
    const { texto, details } = await pregunta(canjear())
    expect(texto).toBe('Su pedido en línea ya descontó 2 de Agua o Shake y Shake. Quedan 4 de Shake.')
    expect(details).toMatchObject({ quantity: -2, productName: 'Agua o Shake y Shake', otherPack: false })
    expect(details).not.toHaveProperty('earlierQuantity')
  })

  it('en otro de sus paquetes: dice de cuál salió y que fue en otro', async () => {
    await gastar({ orderId: await cuenta() })
    const { texto, details } = await pregunta(canjear(await nuevo([agua, shake], 6)))
    expect(texto).toBe('Su pedido en línea ya descontó 1 de Shake. Fue en otro de sus paquetes.')
    expect(details).toMatchObject({ quantity: -1, productName: 'Shake', otherPack: true, remaining: null })
  })

  it('con su reserva de hoy: las dos frases, y el panel no esconde la del pedido', async () => {
    const shakeOMasaje = await nuevo([estudio.servicios.masaje, shake], 8)
    await reservaDeHoy(shakeOMasaje)
    await prisma.creditItemBalance.update({ where: { id: cincoShakes }, data: { remainingQuantity: 0 } }) // que lo pague el mismo paquete
    await gastar({ orderId: await cuenta() })
    const { texto, details } = await pregunta(canjear(shakeOMasaje))
    expect(texto).toBe(
      `Su pedido en línea ya descontó 1 de Masaje o Shake. Su reserva de Masaje de hoy a las ${hora(hoyA(9))} ya descontó 1. Quedan 6 de Masaje o Shake.`,
    )
    expect(details).toMatchObject({ quantity: -1, createdByName: 'Su pedido en línea', remaining: 6 })
    expect(details.reservations).toMatchObject({ count: 1, quantity: -1, only: false, productName: 'Masaje' })
    expect(details.lastTransactionId.split(',')).toHaveLength(2)
  })

  describe('con uno a mano y un pedido: los datos empiezan por lo más reciente y el texto dice las dos cosas igual', () => {
    const hace = (minutos: number) => new Date(Date.now() - minutos * 60_000)
    /** Uno a mano y un pedido de 2, cada uno con su hora. */
    async function aManoYPedido(aMano: Date, pedido: Date) {
      const { id } = await canjear()
      await prisma.creditTransaction.update({ where: { id }, data: { createdAt: aMano } })
      await gastar({ orderId: await cuenta() }, { unidades: 2, cuando: pedido })
      const { texto, details } = await pregunta(canjear())
      expect(texto).toBe(`Lupita Caja ya descontó 1 de Shake a las ${hora(aMano)} Su pedido en línea ya descontó 2 de Shake. Quedan 2.`)
      return details
    }

    it('a mano a las 10:00 y pedido a las 10:30: encabeza el pedido', async () => {
      const [aMano, pedido] = [hace(60), hace(30)]
      expect(await aManoYPedido(aMano, pedido)).toMatchObject({
        quantity: -2,
        createdAt: pedido.toISOString(),
        createdByName: 'Su pedido en línea',
        earlierQuantity: -1,
      })
    })

    it('pedido a las 10:00 y a mano a las 10:30: encabeza lo de a mano; con otro más a mano, «antes» son los dos', async () => {
      const [pedido, aMano] = [hace(60), hace(30)]
      const details = await aManoYPedido(aMano, pedido)
      expect(details).toMatchObject({ quantity: -1, createdAt: aMano.toISOString(), createdByName: 'Lupita Caja', earlierQuantity: -2 })

      await canjear(cincoShakes, details.lastTransactionId)
      const conDos = await pregunta(canjear())
      expect(conDos.texto).toContain('Antes ya se había descontado 1 más. Su pedido en línea ya descontó 2 de Shake. Queda 1.')
      expect(conDos.details).toMatchObject({ quantity: -1, createdByName: 'Lupita Caja', earlierQuantity: -3 })
    })
  })

  it('a mano en éste y el pedido con otro: el texto dice de cuál quedan', async () => {
    await canjear()
    await gastar({ orderId: await cuenta() })
    const aguaOShake = await nuevo([agua, shake], 6)
    const antes = (await pregunta(canjear(aguaOShake))).details
    expect(antes).toMatchObject({ createdByName: 'Su pedido en línea', productName: 'Shake', earlierQuantity: -1 })
    await canjear(aguaOShake, antes.lastTransactionId)
    const { texto, details } = await pregunta(canjear(aguaOShake))
    expect(texto).toMatch(
      /^Lupita Caja ya descontó 1 de Agua o Shake .* Su pedido en línea ya descontó 1 de Shake\. Quedan 5 de Agua o Shake\.$/,
    )
    expect(details).not.toHaveProperty('productName')
  })

  it('un paquete comprado hoy en la tienda y devuelto no es un pedido que descontó', async () => {
    const { purchaseId, balanceId } = await estudio.saldo({ cubre: [shake], cantidad: 10, quedan: 0 })
    const orderId = await cuenta()
    // Lo que escribe `retirarPaqueteEnTx` al devolverlo: un `REFUND` negativo con la cuenta en que se compró.
    const retiro = { type: 'REFUND', quantity: -10, orderId, creditPackPurchaseId: purchaseId, creditItemBalanceId: balanceId } as const
    await prisma.creditTransaction.create({ data: { venueId, customerId, ...retiro } })
    await canjear()
    expect(await quedan()).toBe(4)
  })

  it('«Agregar» créditos no mira sus pedidos', async () => {
    await gastar({ orderId: await cuenta() })
    await adjustItemBalance(venueId, cincoShakes, 2, 'Corrección', estudio.staffVenueId, undefined, null)
    expect(await quedan()).toBe(6)
  })

  it('el «Sí» vale para lo que se enseñó: si después hizo otro pedido, vuelve a preguntar', async () => {
    await gastar({ orderId: await cuenta() })
    const { details } = await pregunta(canjear())
    await gastar({ guardadoId: await guardado() })
    const otra = await pregunta(canjear(cincoShakes, details.lastTransactionId))
    await canjear(cincoShakes, otra.details.lastTransactionId)
    expect(await quedan()).toBe(2)
  })

  it('el pedido que está descontando en ese instante: el canje lo espera y pregunta', async () => {
    const origen = { orderId: await cuenta() }
    const renglones = [{ lineIndex: 0, productId: shake, unidades: 1 }]
    const [canje] = await enFila(
      tx =>
        gastarPaqueteEnTx(tx as unknown as TxConReintento, { venueId, customerId, origen, folio: 'AB123', renglones, ahora: new Date() }),
      [() => asentar(canjear())],
    )
    expect(canje.error?.code).toBe('CREDIT_LOOKS_REPEATED')
    expect(await quedan()).toBe(4)
  })
})
