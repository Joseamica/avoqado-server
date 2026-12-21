/**
 * Integration (REAL DB) — hz:e1c9f36f:D3: una cita no se cobra dos veces cuando su cuenta se juntó con otra («Fusionar cuentas»).
 *
 * Antes: RECEPCIÓN marca la llegada (cuenta de $200) → CAJERA la junta con la cuenta de una bebida ($50, queda en $250) → alguien
 * deshace la llegada (MCP o la ruta del panel) → RECEPCIÓN vuelve a marcarla → nacía otra cuenta de $200 por la misma cita. La fusión
 * deja la cuenta de la cita CANCELLED con `mergedIntoOrderId`, y ni «Deshacer llegada» ni la apertura de la cuenta la veían.
 *
 * Ahora: «Deshacer llegada» se niega mientras la cuenta de la cita esté unida a otra, y la apertura de la cuenta (cualquier camino:
 * una llegada que se cuela, dos llegadas a la vez) contesta con la cuenta destino en vez de abrir otra.
 */
process.env.NODE_ENV = process.env.NODE_ENV || 'test'

import '../../__helpers__/integration-setup'
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { checkInReservationAndOpenOrder, undoCheckInConSello, type CheckInActor } from '@/services/reservation/checkIn.service'
import { abrirCuentaDeLaLlegadaEnTx } from '@/services/reservation/createOrderFromReservation'
import { randomUUID } from 'node:crypto'
import { createOrderWithItems, mergeOrders, mergeOrdersInTransaction, payCashOrder } from '@/services/mobile/order.mobile.service'
import { CATEGORIA_DINERO_DE_CITA_CON_CUENTA } from '@/services/shared/cuentaCancelada'
import { abrirCasosDeAnticiposSinAplicar, CATEGORIA_ANTICIPO_SIN_APLICAR } from '@/services/moneyCases/anticiposSinAplicar'
import { registrarCobroDelDeposito } from '@/services/payments/cobroDelDeposito'
import { processIntents } from '@/services/mobile/sync.mobile.service'
import * as casos from '@/services/moneyCases/abrirCasos'
import { withDeadlockRetry, withSerializableRetry } from '@/utils/serializableRetry'
import { PRESUPUESTO_DEL_SELLO } from '@/services/wallet/stampLedger.service'

jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn() },
}))
jest.mock('@/communication/sockets/managers/socketManager', () => {
  const sm = { getServer: jest.fn(), getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn() }
  return { __esModule: true, default: sm, socketManager: sm }
})
jest.mock('@/services/wallet/notifyPassUpdated.service', () => ({
  notifyCustomerPassUpdated: jest.fn().mockResolvedValue({ notified: 0 }),
}))

const RUN = `${Date.now()}${Math.random().toString(36).slice(2, 6)}`

describe('hz:e1c9f36f:D3 — la cita cuya cuenta se juntó con otra no se cobra dos veces (integration, real DB)', () => {
  let orgId: string | undefined
  let venueId: string | undefined
  let staffId: string | undefined
  let actor: CheckInActor
  let corteId: string
  let k = 0

  const cita = () =>
    prisma.reservation.create({
      data: {
        venueId: venueId!,
        confirmationCode: `ITEST-FUS-${RUN}-${++k}`,
        startsAt: new Date(Date.now() + 3600_000),
        endsAt: new Date(Date.now() + 7200_000),
        blockedEndsAt: new Date(Date.now() + 7200_000),
        duration: 60,
        status: 'CONFIRMED',
        productId: corteId,
        guestName: 'Ana',
        statusLog: [{ status: 'CONFIRMED', at: new Date().toISOString(), by: null }],
      },
    })

  /** La cuenta de una bebida de $50, abierta en la caja. */
  const cuentaDeBebida = async () => {
    const o = await prisma.order.create({
      data: {
        venueId: venueId!,
        orderNumber: `ITEST-FUS-${RUN}-B${++k}`,
        subtotal: 50,
        taxAmount: 0,
        total: 50,
        remainingBalance: 50,
        paymentStatus: 'PENDING',
        status: 'CONFIRMED',
      },
    })
    await prisma.orderItem.create({ data: { orderId: o.id, productName: 'Bebida', quantity: 1, unitPrice: 50, taxAmount: 0, total: 50 } })
    return o
  }

  const llegada = (reservationId: string) =>
    checkInReservationAndOpenOrder({ reservationId, venueId: venueId!, actor, source: 'DASHBOARD', now: new Date() })

  /** «Deshacer llegada» del panel y del MCP: la misma transacción que abre el controlador. */
  const deshacer = (reservationId: string) =>
    withDeadlockRetry(tx => undoCheckInConSello(tx, { reservationId, venueId: venueId!, actor, source: 'DASHBOARD', now: new Date() }), {
      etiqueta: 'undoCheckIn',
      ...PRESUPUESTO_DEL_SELLO,
    })

  /** Lo que la caja puede cobrar por ESTA cita: las cuentas vivas que traen su servicio (las de la cita y las que la recibieron). */
  const cuentasVivasConLaCita = (reservationId: string, recibieron: string[] = []) =>
    prisma.order.findMany({
      where: {
        venueId,
        status: { notIn: ['CANCELLED', 'DELETED'] },
        items: { some: { productId: corteId } },
        OR: [{ reservationId }, { id: { in: recibieron } }],
      },
      select: { id: true, total: true },
    })

  beforeAll(async () => {
    orgId = (await prisma.organization.create({ data: { name: 'ITEST FUS Org', email: `itest-fus-${RUN}@test.com`, phone: '5550000000' } }))
      .id
    venueId = (
      await prisma.venue.create({
        data: {
          name: 'ITEST FUS Venue',
          slug: `itest-fus-${RUN}`,
          organizationId: orgId,
          address: 'X',
          city: 'X',
          state: 'X',
          country: 'MX',
          zipCode: '00000',
          timezone: 'America/Mexico_City',
        },
      })
    ).id
    staffId = (
      await prisma.staff.create({
        data: {
          email: `recep-fus-${RUN}@test.com`,
          firstName: 'Recepción',
          lastName: 'ITEST',
          venues: { create: { venueId: venueId!, role: 'CASHIER', active: true } },
        },
      })
    ).id
    actor = { type: 'HUMAN', staffId: staffId! }
    const category = await prisma.menuCategory.create({ data: { venueId: venueId!, name: 'Servicios', slug: `serv-fus-${RUN}` } })
    corteId = (
      await prisma.product.create({
        data: { venueId: venueId!, sku: `FUS-${RUN}`, name: 'Corte', categoryId: category.id, price: new Prisma.Decimal(200) },
        select: { id: true },
      })
    ).id
  })

  afterAll(async () => {
    const step = (fn: () => Promise<unknown>) => fn().catch(() => {})
    // 🔴 Sin fixture no se limpia NADA.
    if (!venueId) return
    await step(() => prisma.payment.deleteMany({ where: { venueId } }))
    await step(() => prisma.orderItemModifier.deleteMany({ where: { orderItem: { order: { venueId } } } }))
    await step(() => prisma.orderItem.deleteMany({ where: { order: { venueId } } }))
    await step(() => prisma.order.deleteMany({ where: { venueId } }))
    await step(() => prisma.activityLog.deleteMany({ where: { venueId } }))
    await step(() => prisma.moneyAnomaly.deleteMany({ where: { venueId } }))
    await step(() => prisma.reservation.deleteMany({ where: { venueId } }))
    await step(() => prisma.product.deleteMany({ where: { venueId } }))
    await step(() => prisma.menuCategory.deleteMany({ where: { venueId } }))
    await step(() => prisma.staffVenue.deleteMany({ where: { venueId } }))
    await step(() => prisma.venue.deleteMany({ where: { id: venueId } }))
    if (staffId) await step(() => prisma.staff.deleteMany({ where: { id: staffId } }))
    if (orgId) await step(() => prisma.organization.deleteMany({ where: { id: orgId } }))
    await prisma.$disconnect()
  })

  it('🔴 camino 1: «Deshacer llegada» se niega si la cuenta de la cita ya se juntó con otra, y no nace una segunda cuenta', async () => {
    const r = await cita()
    const primera = await llegada(r.id)
    expect(primera.orderId).toBeTruthy()
    const bebida = await cuentaDeBebida()
    await mergeOrders(venueId!, bebida.id, primera.orderId!)

    await expect(deshacer(r.id)).rejects.toMatchObject({ code: 'CHECK_IN_UNDO_NOT_APPLICABLE' })
    await expect(deshacer(r.id)).rejects.toThrow(/se junt/)
    // La cita sigue «Llegó»: otra llegada no abre nada.
    expect((await prisma.reservation.findUniqueOrThrow({ where: { id: r.id } })).status).toBe('CHECKED_IN')
    // Codex r1 #2: la llegada repetida contesta con la cuenta que la recibió, no con «sin cuenta».
    const repetida = await llegada(r.id)
    expect(repetida.orderId).toBe(bebida.id)

    const vivas = await cuentasVivasConLaCita(r.id, [bebida.id])
    expect(vivas.map(o => o.id)).toEqual([bebida.id])
    expect(Number(vivas[0].total)).toBe(250)
  })

  it('🔴 la llegada que se cuela (el deshacer ya pasó, o dos llegadas a la vez) contesta con la cuenta destino y no abre otra', async () => {
    const r = await cita()
    const primera = await llegada(r.id)
    const bebida = await cuentaDeBebida()
    await mergeOrders(venueId!, bebida.id, primera.orderId!)
    // Lo que dejaba un deshacer de antes de este arreglo (o uno que corrió a la vez que la fusión): la cita otra vez «Confirmada».
    await prisma.reservation.update({ where: { id: r.id }, data: { status: 'CONFIRMED', checkedInAt: null } })

    const segunda = await llegada(r.id)

    expect(segunda.orderId).toBe(bebida.id)
    expect(segunda.orderCreated).toBe(false)
    expect((await cuentasVivasConLaCita(r.id, [bebida.id])).map(o => o.id)).toEqual([bebida.id])
  })

  it('🔴 dos uniones seguidas: la apertura sigue la cadena hasta la cuenta que de verdad la cobra', async () => {
    const r = await cita()
    const primera = await llegada(r.id)
    const bebida = await cuentaDeBebida()
    const otra = await cuentaDeBebida()
    await mergeOrders(venueId!, bebida.id, primera.orderId!)
    await mergeOrders(venueId!, otra.id, bebida.id)

    // La llegada que registró la asistencia y abre su cuenta DESPUÉS de las uniones (camino 2 de la tarjeta).
    const abierta = await withSerializableRetry(tx => abrirCuentaDeLaLlegadaEnTx(tx, { reservationId: r.id, venueId: venueId! }), {
      etiqueta: 'itest',
      reintentarInterbloqueo: true, // como la llegada real (`abrirOrden`): esa forma da la transacción con reintento
    })

    expect(abierta).toEqual({ orderId: otra.id, created: false })
    const vivas = await cuentasVivasConLaCita(r.id, [bebida.id, otra.id])
    expect(vivas.map(o => o.id)).toEqual([otra.id])
    expect(Number(vivas[0].total)).toBe(300)
  })

  it('🔴 Codex r1 #3: si la cuenta que la recibió ya se canceló, el rechazo lo dice y ninguna llegada abre otra', async () => {
    const r = await cita()
    const primera = await llegada(r.id)
    const bebida = await cuentaDeBebida()
    await mergeOrders(venueId!, bebida.id, primera.orderId!)
    await prisma.order.update({ where: { id: bebida.id }, data: { status: 'CANCELLED' } })

    await expect(deshacer(r.id)).rejects.toThrow(/que ya se canceló: no se puede deshacer la llegada/)
    // Codex r2 #4: la venta del POS tampoco dice «cóbrala ahí» con la cuenta destino cancelada.
    await expect(
      createOrderWithItems(venueId!, {
        staffId: staffId!,
        source: 'AVOQADO_ANDROID',
        orderType: 'TAKEOUT',
        items: [{ productId: corteId!, quantity: 1 }],
        externalId: randomUUID(),
        reservationId: r.id,
      } as any),
    ).rejects.toThrow(/que ya se canceló: no se puede cobrar aquí\./)
    const repetida = await llegada(r.id)
    expect(repetida.orderId).toBeNull()
    expect(await cuentasVivasConLaCita(r.id, [bebida.id])).toEqual([])
  })

  it('🔴 Codex r1 #1: la venta del POS ligada a la cita («Inscribir y cobrar», cobrar la cita) se niega si su cuenta ya se juntó', async () => {
    const r = await cita()
    const primera = await llegada(r.id)
    const bebida = await cuentaDeBebida()
    await mergeOrders(venueId!, bebida.id, primera.orderId!)

    const venta = createOrderWithItems(venueId!, {
      staffId: staffId!,
      source: 'AVOQADO_ANDROID',
      orderType: 'TAKEOUT',
      items: [{ productId: corteId!, quantity: 1 }],
      externalId: randomUUID(),
      reservationId: r.id,
    } as any)
    await expect(venta).rejects.toMatchObject({ statusCode: 409, code: 'RESERVATION_ORDER_MERGED' })
    await expect(venta).rejects.toThrow(/cóbrala ahí/)
    expect((await cuentasVivasConLaCita(r.id, [bebida.id])).map(o => o.id)).toEqual([bebida.id])
  })

  /** La venta del carrito del POS ligada a la cita (lo que manda «Inscribir y cobrar» o cobrar la cita). */
  const ventaDeLaCita = (reservationId: string, extra: Record<string, unknown> = {}) =>
    createOrderWithItems(venueId!, {
      staffId: staffId!,
      source: 'AVOQADO_ANDROID',
      orderType: 'TAKEOUT',
      items: [{ productId: corteId!, quantity: 1 }],
      externalId: randomUUID(),
      reservationId,
      ...extra,
    } as any)

  /** Espera a que alguien de ESTA base quede esperando a otra transacción. */
  const esperarCandado = async (siNo: string) => {
    const limite = Date.now() + 10_000
    for (;;) {
      const [{ n }] = await prisma.$queryRaw<Array<{ n: number }>>`
        SELECT count(*)::int AS n FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
        WHERE NOT l.granted AND l.locktype = 'transactionid' AND a.datname = current_database()`
      if (n > 0) return
      if (Date.now() > limite) throw new Error(siNo)
      await new Promise(res => setTimeout(res, 50))
    }
  }

  /** Los casos de «dinero de una cita que ya tenía otra cuenta» de ESTA cita. */
  const casosDeLaCita = (reservationId: string) =>
    prisma.moneyAnomaly.findMany({ where: { venueId, reservationId, category: CATEGORIA_DINERO_DE_CITA_CON_CUENTA }, take: 5 })

  it('🔴 Codex r2 #1: la venta que cruza con la fusión en el mismo segundo no abre otra cuenta (lo impide la base)', async () => {
    const r = await cita()
    const primera = await llegada(r.id)
    const bebida = await cuentaDeBebida()
    let soltar!: () => void
    const puerta = new Promise<void>(res => (soltar = res))
    let avisarUnida!: () => void
    const unida = new Promise<void>(res => (avisarUnida = res))
    // CAJERA B junta las cuentas y su transacción sigue sin confirmar mientras CAJERA A cobra la cita.
    const fusion = withDeadlockRetry(
      async tx => {
        await mergeOrdersInTransaction(tx, venueId!, bebida.id, primera.orderId!)
        avisarUnida()
        await puerta
      },
      { etiqueta: 'itest-fusion', timeout: 30_000, maxWait: 5_000 },
    )
    await unida
    const venta = ventaDeLaCita(r.id).then(
      () => null,
      (e: unknown) => e,
    )
    // La venta ya leyó «sin unir» y su alta espera en la base a la fusión (choca con la cuenta de la cita).
    await esperarCandado('la venta nunca llegó a esperar a la fusión')
    soltar()
    await fusion

    expect(await venta).toMatchObject({ statusCode: 409, code: 'RESERVATION_ORDER_MERGED' })
    expect((await cuentasVivasConLaCita(r.id, [bebida.id])).map(o => o.id)).toEqual([bebida.id])
  })

  it('🔴 la base no deja otra cuenta para la cita unida aunque un escritor no lea la marca de la unión', async () => {
    const r = await cita()
    const primera = await llegada(r.id)
    const bebida = await cuentaDeBebida()
    await mergeOrders(venueId!, bebida.id, primera.orderId!)

    await expect(
      prisma.order.create({
        data: {
          venueId: venueId!,
          orderNumber: `ITEST-FUS-${RUN}-X${++k}`,
          subtotal: 200,
          taxAmount: 0,
          total: 200,
          remainingBalance: 200,
          paymentStatus: 'PENDING',
          status: 'CONFIRMED',
          reservationId: r.id,
        },
      }),
    ).rejects.toMatchObject({ code: 'P2002' })
  })

  it('🔴 Astra: si la cuenta unida cambia de estado después (dinero tardío), manda la marca de la unión', async () => {
    const r = await cita()
    const primera = await llegada(r.id)
    const bebida = await cuentaDeBebida()
    await mergeOrders(venueId!, bebida.id, primera.orderId!)
    await prisma.order.update({ where: { id: primera.orderId! }, data: { status: 'COMPLETED' } })

    expect((await llegada(r.id)).orderId).toBe(bebida.id)
    await expect(deshacer(r.id)).rejects.toMatchObject({ code: 'CHECK_IN_UNDO_NOT_APPLICABLE' })
    await expect(ventaDeLaCita(r.id)).rejects.toMatchObject({ code: 'RESERVATION_ORDER_MERGED' })
  })

  it('🔴 Codex r2 #3: la venta sin red ya cobrada que llega tras la unión se rechaza y abre UN caso de dinero', async () => {
    const r = await cita()
    const primera = await llegada(r.id)
    const bebida = await cuentaDeBebida()
    await mergeOrders(venueId!, bebida.id, primera.orderId!)
    const externalId = randomUUID()
    const deLaCola = () => ventaDeLaCita(r.id, { externalId, isOfflineReplay: true, payLater: false, metodoDePago: 'CASH' })

    // 400 y no 409: la app ya instalada sólo enseña el motivo del servidor en «Operaciones por revisar» con un 400 (Codex r4 #2).
    await expect(deLaCola()).rejects.toMatchObject({ statusCode: 400, code: 'RESERVATION_ORDER_MERGED' })
    // «Reintentar» desde «Operaciones por revisar»: el mismo rechazo y ningún caso de más.
    await expect(deLaCola()).rejects.toMatchObject({ code: 'RESERVATION_ORDER_MERGED' })
    // En línea la CAJERA ve el aviso antes de cobrar, y «Pagar después» no recibió dinero: ninguno abre caso.
    await expect(ventaDeLaCita(r.id)).rejects.toMatchObject({ code: 'RESERVATION_ORDER_MERGED' })
    await expect(ventaDeLaCita(r.id, { isOfflineReplay: true, payLater: true })).rejects.toMatchObject({ code: 'RESERVATION_ORDER_MERGED' })

    const abiertos = await casosDeLaCita(r.id)
    expect(abiertos).toHaveLength(1)
    expect(abiertos[0]).toMatchObject({ amount: null, stripeEventId: `cita-con-cuenta:${venueId}:${externalId}` })
    expect((await cuentasVivasConLaCita(r.id, [bebida.id])).map(o => o.id)).toEqual([bebida.id])
  })

  it.each([
    ['sigue abierta', null, /ya tiene su cuenta .+: cóbrala ahí\./],
    ['ya se pagó', 'PAID', /ya se pagó en la cuenta .+: no se cobra otra vez/],
    ['ya se reembolsó', 'REFUNDED', /ya se reembolsó: si la vuelves a cobrar/],
  ])(
    '🔴 revisión r3: sin fusión, la venta ligada a una cita cuya cuenta %s dice cuál es (409), y la de la cola abre UN caso',
    async (_, pago, texto) => {
      const r = await cita()
      const suya = (await llegada(r.id)).orderId!
      if (pago) await payCashOrder(venueId!, suya, { amount: 20000, tip: 0, staffId: staffId!, idempotencyKey: randomUUID() })
      if (pago === 'REFUNDED') await prisma.order.update({ where: { id: suya }, data: { paymentStatus: 'REFUNDED' } })

      const enLinea = ventaDeLaCita(r.id)
      await expect(enLinea).rejects.toMatchObject({ statusCode: 409, code: 'RESERVATION_ORDER_EXISTS' })
      await expect(enLinea).rejects.toThrow(texto)
      expect(await casosDeLaCita(r.id)).toHaveLength(0)

      const externalId = randomUUID()
      const deLaCola = () => ventaDeLaCita(r.id, { externalId, isOfflineReplay: true, payLater: false, metodoDePago: 'CASH' })
      await expect(deLaCola()).rejects.toMatchObject({ statusCode: 400, code: 'RESERVATION_ORDER_EXISTS' })
      await expect(deLaCola()).rejects.toThrow(texto)
      expect(await casosDeLaCita(r.id)).toHaveLength(1)
      expect((await cuentasVivasConLaCita(r.id)).map(o => o.id)).toEqual([suya])
    },
  )

  it('🔴 Codex r3 #5: si el caso no se puede escribir, la venta de la cola no recibe un rechazo definitivo (se reintenta)', async () => {
    const r = await cita()
    await llegada(r.id)
    const deLaCola = { externalId: randomUUID(), isOfflineReplay: true, payLater: false, metodoDePago: 'CASH' }
    const caida = jest.spyOn(casos, 'abrirCasos').mockRejectedValueOnce(new Error('la base no contestó'))
    const error: any = await ventaDeLaCita(r.id, deLaCola).catch(e => e)
    caida.mockRestore()
    expect(error.statusCode).toBeUndefined() // sale como 500: la cola lo vuelve a mandar
    await expect(ventaDeLaCita(r.id, deLaCola)).rejects.toMatchObject({ statusCode: 400 })
    expect(await casosDeLaCita(r.id)).toHaveLength(1)
  })

  it('🔴 Codex r4 #1: si la fusión se confirma entre las dos lecturas del rechazo, sale su aviso y no un 500', async () => {
    const r = await cita()
    const primera = await llegada(r.id)
    const bebida = await cuentaDeBebida()
    // La fusión cae justo después de la PRIMERA lectura de cuentas que hace el rechazo, dentro de su foto (hz:ca62cbc2:D1).
    const abrir = prisma.$transaction.bind(prisma) as any
    let junto = false
    const espia = jest.spyOn(prisma, '$transaction').mockImplementation(((cuerpo: any, opciones: any) => {
      if (opciones?.isolationLevel !== 'RepeatableRead') return abrir(cuerpo, opciones)
      const conFusion = (tx: any) => {
        const findFirst = async (args: any) => {
          const fila = await tx.order.findFirst(args)
          if (!junto && args?.where?.reservationId === r.id) {
            junto = true
            await mergeOrders(venueId!, bebida.id, primera.orderId!)
          }
          return fila
        }
        return cuerpo(new Proxy(tx, { get: (t, k) => (k === 'order' ? { findFirst } : t[k]) }))
      }
      return abrir(conFusion, opciones)
    }) as any)
    const error: any = await ventaDeLaCita(r.id).catch(e => e)
    espia.mockRestore()
    expect(junto).toBe(true)
    expect(error).toMatchObject({ statusCode: 409 })
    expect(['RESERVATION_ORDER_EXISTS', 'RESERVATION_ORDER_MERGED']).toContain(error.code)
  })

  it('🔴 Codex r4 #7: el efectivo sin red de una cita cuyo anticipo se pagó mientras tanto se rechaza y abre UN caso', async () => {
    const r = await cita()
    await prisma.reservation.update({ where: { id: r.id }, data: { depositStatus: 'PAID', depositAmount: 100, depositPaidAt: new Date() } })
    const externalId = randomUUID()
    const deLaCola = () => ventaDeLaCita(r.id, { externalId, isOfflineReplay: true, payLater: false, metodoDePago: 'CASH' })
    await expect(deLaCola()).rejects.toMatchObject({ statusCode: 400, code: 'RESERVATION_PREPAYMENT_NEEDS_CHECK_IN' })
    await expect(deLaCola()).rejects.toThrow('trae un anticipo pagado en línea')
    expect(await casosDeLaCita(r.id)).toHaveLength(1)
    // En línea, igual que antes: 409 y sin caso.
    const otra = await cita()
    await prisma.reservation.update({
      where: { id: otra.id },
      data: { depositStatus: 'PAID', depositAmount: 100, depositPaidAt: new Date() },
    })
    await expect(ventaDeLaCita(otra.id)).rejects.toMatchObject({ statusCode: 409, code: 'RESERVATION_PREPAYMENT_NEEDS_CHECK_IN' })
    expect(await casosDeLaCita(otra.id)).toHaveLength(0)
  })

  it('regresión: el reenvío de una venta de la cita que SÍ nació devuelve esa venta, sin rechazo ni caso', async () => {
    const r = await cita()
    const deLaCola = { externalId: randomUUID(), isOfflineReplay: true, payLater: false, metodoDePago: 'CASH' }
    const { id } = await ventaDeLaCita(r.id, deLaCola)
    expect((await ventaDeLaCita(r.id, deLaCola)).id).toBe(id)
    expect(await casosDeLaCita(r.id)).toHaveLength(0)
  })

  it('🔴 Codex r5: dos envíos de la misma venta a la vez y el anticipo se paga en medio: el segundo devuelve la venta que nació', async () => {
    const r = await cita()
    const deLaCola = { externalId: randomUUID(), isOfflineReplay: true, payLater: false, metodoDePago: 'CASH' }
    const { id } = await ventaDeLaCita(r.id, deLaCola)
    await prisma.reservation.update({ where: { id: r.id }, data: { depositStatus: 'PAID', depositAmount: 100, depositPaidAt: new Date() } })
    // El segundo buscó por su llave cuando el primero todavía no confirmaba: esa primera búsqueda no encontró nada.
    const busqueda = jest.spyOn(prisma.order, 'findUnique').mockResolvedValueOnce(null)
    const segunda = await ventaDeLaCita(r.id, deLaCola).finally(() => busqueda.mockRestore())
    expect(segunda.id).toBe(id)
    expect(await casosDeLaCita(r.id)).toHaveLength(0)
  })

  it('🔴 Codex r4 #3: si el caso falla al registrar el dinero tardío, no se guarda nada a medias y el reenvío entra completo', async () => {
    const r = await cita()
    const vieja = (await llegada(r.id)).orderId!
    await prisma.order.update({ where: { id: vieja }, data: { status: 'CANCELLED' } })
    await ventaDeLaCita(r.id)
    const cobro = { amount: 20000, tip: 0, staffId: staffId!, idempotencyKey: randomUUID(), isOfflineReplay: true }
    const caida = jest.spyOn(casos, 'abrirCasos').mockRejectedValueOnce(new Error('la base no contestó'))
    const error: any = await payCashOrder(venueId!, vieja, cobro).catch(e => e)
    caida.mockRestore()
    expect(error.statusCode).toBeUndefined() // 500: la cola lo reintenta
    expect(await prisma.payment.count({ where: { orderId: vieja } })).toBe(0)
    expect(await prisma.order.findUniqueOrThrow({ where: { id: vieja } })).toMatchObject({ status: 'CANCELLED', reservationId: r.id })

    await payCashOrder(venueId!, vieja, cobro)
    expect(await prisma.payment.count({ where: { orderId: vieja, status: 'COMPLETED' } })).toBe(1)
    expect(await casosDeLaCita(r.id)).toHaveLength(1)
  })

  it.each([
    ['una vez', 1],
    ['dos veces seguidas', 2],
    ['doce veces seguidas (Codex r5 #1)', 12],
  ])('🔴 Codex r3 #7 y r4 #4: el anticipo que se paga en línea después de juntar la cuenta %s abre su caso', async (_, uniones) => {
    const r = await cita()
    const primera = await llegada(r.id)
    const bebida = await cuentaDeBebida()
    const sesion = `cs_test_${RUN}_${++k}`
    await prisma.reservation.update({
      where: { id: r.id },
      data: { depositStatus: 'PENDING', depositAmount: 100, checkoutSessionId: sesion },
    })
    await mergeOrders(venueId!, bebida.id, primera.orderId!)
    let final = bebida
    for (let i = 1; i < uniones; i++) {
      const siguiente = await cuentaDeBebida()
      await mergeOrders(venueId!, siguiente.id, final.id)
      final = siguiente
    }

    await prisma.$transaction(tx =>
      registrarCobroDelDeposito(tx, {
        reservationId: r.id,
        checkoutSessionId: sesion,
        paymentIntentId: 'pi_test',
        paidAt: new Date(),
        desde: ['PENDING'],
      }),
    )

    await abrirCasosDeAnticiposSinAplicar()
    const abiertos = await prisma.moneyAnomaly.findMany({
      where: { reservationId: r.id, category: CATEGORIA_ANTICIPO_SIN_APLICAR },
      take: 5,
    })
    expect(abiertos).toHaveLength(1)
    expect(abiertos[0]).toMatchObject({ reservationId: r.id, stripeEventId: `anticipo-sin-aplicar:${primera.orderId}` })
    expect(Number(abiertos[0].amount)).toBe(100)
    // La persona ve la cuenta donde se cobra el servicio, no la cancelada de $0.
    expect(abiertos[0].expectedState).toMatchObject({ orderId: final.id })
    expect(abiertos[0].observedState).toMatchObject({ causa: expect.stringContaining('se juntó con ésta') })
  })

  it.each([
    ['sigue abierta', false],
    ['ya se juntó con otra', true],
  ])(
    '🔴 el efectivo sin red de una cuenta cancelada de la cita se registra aunque la cita ya tenga otra cuenta que %s',
    async (_, unir) => {
      const r = await cita()
      const vieja = (await llegada(r.id)).orderId!
      await prisma.order.update({ where: { id: vieja }, data: { status: 'CANCELLED' } })
      const nueva = (await ventaDeLaCita(r.id)).id
      const bebida = await cuentaDeBebida()
      if (unir) await mergeOrders(venueId!, bebida.id, nueva)

      // La caja que estaba sin red ya había recibido $200 en la cuenta vieja: el dinero nunca se rechaza.
      await payCashOrder(venueId!, vieja, {
        amount: 20000,
        tip: 0,
        staffId: staffId!,
        idempotencyKey: randomUUID(),
        isOfflineReplay: true,
      })

      expect(await prisma.payment.count({ where: { orderId: vieja, status: 'COMPLETED' } })).toBe(1)
      // Se reabre y se cierra pagada, pero suelta la cita, que es de la otra cuenta; la bitácora dice de cuál se soltó.
      expect(await prisma.order.findUniqueOrThrow({ where: { id: vieja } })).toMatchObject({ paymentStatus: 'PAID', reservationId: null })
      expect((await prisma.order.findUniqueOrThrow({ where: { id: nueva } })).reservationId).toBe(r.id)
      const rastro = await prisma.activityLog.findFirstOrThrow({ where: { entityId: vieja, action: 'ORDER_REOPENED_BY_CAPTURED_PAYMENT' } })
      expect(rastro.data).toMatchObject({ reservaSoltada: r.id, cuentaDeLaReserva: nueva })
      // Codex r3 #1: el servicio quedó en dos cuentas; una persona lo revisa.
      const abiertos = await casosDeLaCita(r.id)
      expect(abiertos).toHaveLength(1)
      expect(abiertos[0]).toMatchObject({ stripeEventId: `cita-soltada:${vieja}` })
      expect(Number(abiertos[0].amount)).toBe(200)
      expect(abiertos[0].observedState).toMatchObject({ orderId: vieja, cuentaDeLaReserva: nueva })
    },
  )

  it('🔴 Codex r3 #2: si la otra cuenta de la cita nace en ese mismo instante, el efectivo sin red se reintenta y entra', async () => {
    const r = await cita()
    const vieja = (await llegada(r.id)).orderId!
    await prisma.order.update({ where: { id: vieja }, data: { status: 'CANCELLED' } })
    let soltar!: () => void
    const puerta = new Promise<void>(res => (soltar = res))
    let avisarNacio!: () => void
    const nacio = new Promise<void>(res => (avisarNacio = res))
    // CAJERA B abre la otra cuenta y su transacción sigue sin confirmar.
    const otra = prisma.$transaction(
      async tx => {
        const { id } = await tx.order.create({
          data: {
            venueId: venueId!,
            orderNumber: `ITEST-FUS-${RUN}-C${++k}`,
            subtotal: 200,
            taxAmount: 0,
            total: 200,
            remainingBalance: 200,
            paymentStatus: 'PENDING',
            status: 'CONFIRMED',
            reservationId: r.id,
          },
          select: { id: true },
        })
        avisarNacio()
        await puerta
        return id
      },
      { timeout: 30_000, maxWait: 5_000 },
    )
    await nacio
    // Por la cola de verdad: un rechazo la mandaría a «Operaciones por revisar»; RETRY la deja pendiente.
    const intent = { id: randomUUID(), seq: 1, type: 'PAY_CASH' as const, payload: { orderId: vieja, amountCents: 20000, tipCents: 0 } }
    const cola = () =>
      processIntents({ venueId: venueId!, staffId: staffId!, deviceId: `aparato-${RUN}`, intents: [intent], authorizeIntent: () => true })
    const primero = cola()
    await esperarCandado('el cobro nunca llegó a esperar a la otra cuenta')
    soltar()
    const nueva = await otra

    expect((await primero)[0]).toMatchObject({ status: 'RETRY' })
    expect(await prisma.payment.count({ where: { orderId: vieja } })).toBe(0)
    expect((await cola())[0]).toMatchObject({ status: 'ACKED' })
    expect(await prisma.payment.count({ where: { orderId: vieja, status: 'COMPLETED' } })).toBe(1)
    expect((await prisma.order.findUniqueOrThrow({ where: { id: nueva } })).reservationId).toBe(r.id)
    expect(await casosDeLaCita(r.id)).toHaveLength(1)
  })

  it('control: sin otra cuenta, la cancelada que recibe dinero conserva su cita', async () => {
    const r = await cita()
    const vieja = (await llegada(r.id)).orderId!
    await prisma.order.update({ where: { id: vieja }, data: { status: 'CANCELLED' } })
    await payCashOrder(venueId!, vieja, { amount: 20000, tip: 0, staffId: staffId!, idempotencyKey: randomUUID(), isOfflineReplay: true })
    expect(await prisma.order.findUniqueOrThrow({ where: { id: vieja } })).toMatchObject({ paymentStatus: 'PAID', reservationId: r.id })
  })

  it('regresión: sin fusión, «Deshacer llegada» y la nueva llegada siguen como siempre (una sola cuenta viva)', async () => {
    const r = await cita()
    const primera = await llegada(r.id)
    const deshecho = await deshacer(r.id)
    expect(deshecho.outcome).toBe('UNDONE')
    // La cuenta de la llegada deshecha se queda abierta (no tenía cobro) y la nueva llegada la reusa.
    const segunda = await llegada(r.id)
    expect(segunda.orderId).toBe(primera.orderId)
    expect((await cuentasVivasConLaCita(r.id)).map(o => o.id)).toEqual([primera.orderId])
  })
})
