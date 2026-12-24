/**
 * Integración (base REAL desechable) — Shake al salir de clase (hz:a5bfc2b4:D1): un folio de salida ya pagado espera su hora y «aceptar»,
 * el único que entra y sale de la espera, lo suelta. Ninguna otra puerta arma su comanda antes.
 *
 * El reloj: las clases son de MAÑANA (`a('08:00')`) y cada «aceptar» dice a qué hora ocurre; el cobro y el armado de comandas leen el
 * reloj de verdad. `armarComandasTrasCommit` corre de verdad, también tras el commit del cobro: `asentar()` espera a que termine.
 */
jest.mock('@/communication/sockets/managers/socketManager', () => {
  const sm = { getServer: jest.fn(), getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn(), broadcastToUser: jest.fn() }
  return { __esModule: true, default: sm, socketManager: sm }
})
jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn(), broadcastToUser: jest.fn() },
}))
jest.mock('@/communication/sockets/terminal-registry', () => ({
  normalizeTerminalId: (id: string) => jest.requireActual('@/utils/terminalSerial').terminalIdentityKey(id),
  terminalRegistry: { getTerminal: jest.fn(), getAllTerminalIds: jest.fn(() => []) },
}))
jest.mock('@/communication/rabbitmq/gcal-push-consumer', () => ({
  __esModule: true,
  publishPushNotification: jest.fn().mockResolvedValue(undefined),
}))
jest.mock('@/services/reservation/avisosDeClase', () => ({
  __esModule: true,
  avisarClaseMovida: jest.fn().mockResolvedValue(undefined),
  avisarClaseCancelada: jest.fn().mockResolvedValue(undefined),
}))
jest.mock('@/services/alerts/opsAlert.service', () => ({ sendOpsAlert: jest.fn() }))
jest.mock('@/services/dashboard/receipt.dashboard.service', () => ({ generateAndStoreReceipt: jest.fn().mockResolvedValue(undefined) }))
jest.mock('@/services/tpv/digitalReceipt.tpv.service', () => ({ generateDigitalReceipt: jest.fn().mockResolvedValue(null) }))
jest.mock('@/services/wallet/notifyPassUpdated.service', () => ({ notifyCustomerPassUpdated: jest.fn(async () => ({ notified: 0 })) }))
jest.mock('@/services/online-ordering/notifications.service', () => ({
  ...jest.requireActual('@/services/online-ordering/notifications.service'),
  notifyOrderEvent: jest.fn(async () => undefined),
}))
const mockArmados: Promise<unknown>[] = []
jest.mock('@/services/kds/kitchenTicketAuthoring.service', () => {
  const real = jest.requireActual('@/services/kds/kitchenTicketAuthoring.service')
  const armarComandasTrasCommit = jest.fn((...de: unknown[]) => {
    const armado = real.armarComandasTrasCommit(...de)
    mockArmados.push(armado)
    return armado
  })
  return { ...real, armarComandasTrasCommit }
})
jest.mock('@/services/superadmin/platformSettings.service', () => ({
  ...jest.requireActual('@/services/superadmin/platformSettings.service'),
  getVatRateBps: jest.fn(async () => 1600),
}))
// La bitácora que se escribe sin esperarla no llega tarde a la limpieza.
jest.mock('@/services/dashboard/activity-log.service', () => ({
  ...jest.requireActual('@/services/dashboard/activity-log.service'),
  logAction: jest.fn(async () => undefined),
}))

import { randomUUID } from 'node:crypto'
import { Prisma } from '@prisma/client'
import { formatInTimeZone } from 'date-fns-tz'
import prisma from '@/utils/prismaClient'
import socketManager from '@/communication/sockets/managers/socketManager'
import { logAction } from '@/services/dashboard/activity-log.service'
import { settleCustomerBalance } from '@/services/dashboard/customer.dashboard.service'
import { cancelClassSession } from '@/services/dashboard/classSession.dashboard.service'
import { updateOrder } from '@/services/dashboard/order.dashboard.service'
import { issueRefund } from '@/services/dashboard/refund.dashboard.service'
import { cancelReservation } from '@/services/dashboard/reservation.dashboard.service'
import { createExchange } from '@/services/exchanges/exchange.service'
import { exchangeDetailFields } from '@/services/exchanges/exchangeDetail'
import { armarComandasTrasCommit, authorKitchenTickets } from '@/services/kds/kitchenTicketAuthoring.service'
import { createKdsOrder } from '@/services/mobile/kds.mobile.service'
import { payCashOrder } from '@/services/mobile/order.mobile.service'
import { processIntents } from '@/services/mobile/sync.mobile.service'
import { yaLlego } from '@/services/online-ordering/alLlegar/yaLlego.service'
import { cerrarCanceladasReleyendo } from '@/services/online-ordering/cancelledOrderSync'
import {
  listFolios,
  prepararFolioPagado,
  reclamarComanda,
  syncPaidClosedFolios,
  syncPaidFolios,
} from '@/services/online-ordering/folios.service'
import { llaveDeFolio } from '@/services/online-ordering/llavesDeAutorizacion'
import { notifyOrderEvent } from '@/services/online-ordering/notifications.service'
import { claimOnlineOrderPrint } from '@/services/online-ordering/printClaim.service'
import { piezasEnLaVentana } from '@/services/online-ordering/salida/lugarEnLaBarra'
import {
  acceptOnlineOrder,
  cancelOnlineOrderByCustomer,
  cancelOnlineOrderByStaff,
  expireOnlineOrder,
  markOnlineOrderDelivered,
  markOnlineOrderReady,
  rejectOnlineOrder,
} from '@/services/online-ordering/transitions.service'
import { recordOrderPayment } from '@/services/tpv/payment.tpv.service'
import { terminalIdentityKey } from '@/utils/terminalSerial'
import { cruzar } from '@tests/__helpers__/candadosDePostgres'
import { ADMITE_SALIDAS, TZ, a, mundoDeSalida } from './salida.mundo'

jest.setTimeout(120_000)

const CIEN = 10_000
const CANCELADA = 'Clase cancelada: confirma antes de preparar'
const hace = (minutos: number) => new Date(Date.now() - minutos * 60_000)
/** El candado de la orden (`lockExistingOrderForPayment`): Postgres sólo guarda el principio de la consulta. */
const ORDEN = /WITH RECURSIVE input/

describe('Shake al salir: «aceptar» espera o suelta (integración, base real)', () => {
  const m = mundoDeSalida({ clave: 'espera' })
  const { clase, reserva, mover } = m
  let shake: string
  let ana: Awaited<ReturnType<typeof m.conTelefono>>
  let serial = ''
  let seq = 0
  type Sesion = Awaited<ReturnType<typeof clase>>

  const llega = async (guardadoId: string, now: Date) => {
    const r = await yaLlego({ venueId: m.venueId, guardadoId, staffId: m.staffId!, now })
    expect(r.outcome).toBe('OK')
    return r.orderId!
  }
  const deElla = (quien = ana) => ({ items: [{ productId: shake, quantity: 1 }], customerId: quien.id, telefono: quien.telefono })
  /** El folio de su shake para la salida de esa clase (de 8:00 a 9:00 si no se da otra: se prepara a las 8:45). Llegó a las 7:55. */
  const folio = async (o: { sesion?: Sesion; quien?: typeof ana; premioId?: string } = {}) => {
    const quien = o.quien ?? ana
    const r = await reserva(o.sesion ?? (await clase(a('08:00'))), { customerId: quien.id })
    return llega((await m.apuntar(r.id, { ...deElla(quien), premioId: o.premioId })).id, a('07:55'))
  }
  /** Un folio de hoy: sin clase. */
  const normal = async () => llega((await m.apuntar(null, deElla())).id, a('07:55'))

  /** La hora de la cancelación que quedó guardada, de su clase o de su lugar (`null`: ninguna). */
  const canceladaEn = async (sesion: Sesion, cancelledAt: Date | null) => {
    await prisma.classSession.updateMany({ where: { id: sesion.id, status: 'CANCELLED' }, data: { cancelledAt } })
    await prisma.reservation.updateMany({ where: { classSessionId: sesion.id, status: 'CANCELLED' }, data: { cancelledAt } })
  }

  const pedidoDe = (orderId: string) => prisma.onlineOrder.findUniqueOrThrow({ where: { orderId } })
  const cuentaDe = (orderId: string) => prisma.order.findUniqueOrThrow({ where: { id: orderId } })
  const comandas = (orderId: string) => prisma.kdsOrder.count({ where: { venueId: m.venueId, orderId } })
  /** Lo que la pantalla de cocina lee en cada renglón de sus comandas. */
  const enLaCocina = async (orderId: string) =>
    (await prisma.kdsOrderItem.findMany({ where: { kdsOrder: { venueId: m.venueId, orderId } }, select: { notes: true }, take: 10 })).map(
      r => r.notes,
    )
  const avisos = (orderId: string) =>
    jest
      .mocked(notifyOrderEvent)
      .mock.calls.filter(([id]) => id === orderId)
      .map(([, que]) => que)
  /** Lo que las pantallas del negocio oyeron de ese pedido. */
  const eventos = (orderId: string) =>
    jest
      .mocked(socketManager.broadcastToVenue)
      .mock.calls.map(([, , dato]) => dato as { orderId?: string; onlineStatus?: string })
      .filter(dato => dato.orderId === orderId && dato.onlineStatus)
      .map(dato => dato.onlineStatus)
  const bitacora = async (orderId: string) => {
    const { id } = await pedidoDe(orderId)
    return jest
      .mocked(logAction)
      .mock.calls.map(([fila]) => fila)
      .filter(fila => fila.entityId === id && fila.action !== 'ONLINE_ORDER_CREATED')
      .map(({ action, staffId, data }) => ({ action, staffId, data }))
  }
  /** Las comandas y los vales de inventario que corren tras el commit terminaron. */
  const asentar = async () => {
    while (mockArmados.length > 0) await Promise.all(mockArmados.splice(0))
    const pendientes = () => prisma.inventoryPosting.count({ where: { venueId: m.venueId, status: { in: ['PENDING', 'APPLYING'] } } })
    for (let i = 0; i < 200 && (await pendientes()) > 0; i++) await new Promise(r => setTimeout(r, 25))
  }

  const cobrar = (orderId: string, centavos = CIEN) =>
    payCashOrder(m.venueId, orderId, { amount: centavos, tip: 0, staffId: m.staffId!, idempotencyKey: randomUUID() })
  const enLaTerminal = (orderId: string, extra: Record<string, unknown>) =>
    recordOrderPayment(
      m.venueId,
      orderId,
      {
        venueId: m.venueId,
        amount: CIEN,
        tip: 0,
        status: 'COMPLETED',
        source: 'TPV',
        splitType: 'FULLPAYMENT',
        staffId: m.staffId!,
        idempotencyKey: randomUUID(),
        paidProductsId: [],
        currency: 'MXN',
        isInternational: false,
        deviceSerialNumber: serial,
        authenticatedTerminalSerial: serial,
        ...extra,
      } as any,
      m.staffId!,
    )
  /** Efectivo ya cobrado que sube tarde; `cobradoEn`, la hora del aparato al cobrarlo. */
  const colaSinRed = async (orderId: string, centavos = CIEN, cobradoEn = new Date()) => {
    const [ack] = await processIntents({
      venueId: m.venueId,
      staffId: m.staffId!,
      deviceId: `caja-sin-red-${m.RUN}`,
      intents: [
        {
          id: randomUUID(),
          seq: ++seq,
          type: 'PAY_CASH',
          payload: { orderId, amountCents: centavos, tipCents: 0, method: 'CASH' },
          createdAtLocal: cobradoEn.getTime(),
        },
      ],
      authorizeIntent: () => true,
    })
    expect(ack).toMatchObject({ status: 'ACKED' })
  }
  const devolver = async (orderId: string, centavos = CIEN) => {
    const { id: paymentId } = await prisma.payment.findFirstOrThrow({ where: { orderId, amount: { gt: 0 } }, select: { id: true } })
    return issueRefund({ venueId: m.venueId, paymentId, amount: centavos, reason: 'RETURNED_GOODS', staffId: m.staffId! })
  }

  /** La pasada de pagados a esa hora, sólo de esa cuenta. */
  const pasada = async (orderId: string, hora: string | Date) => {
    const movidos = await syncPaidFolios({ venueId: m.venueId, orderId }, () => (typeof hora === 'string' ? a(hora) : hora))
    await asentar()
    return movidos
  }
  /** «Aceptar» a esa hora, como lo repite el trabajo que lo suelta. */
  const aceptar = async (orderId: string, hora: string | Date, yaMismo?: true) => {
    const now = typeof hora === 'string' ? a(hora) : hora
    const r = await prepararFolioPagado({ venueId: m.venueId, orderId, staffId: null, now, ...(yaMismo ? { yaMismo } : {}) })
    await asentar()
    return r
  }
  const pagado = async (o: Parameters<typeof folio>[0] = {}) => {
    const orderId = await folio(o)
    await cobrar(orderId)
    await asentar()
    return orderId
  }
  /** Pagado a las 7:55 y ya esperando las 8:45. */
  const enEspera = async (o: Parameters<typeof folio>[0] = {}) => {
    const orderId = await pagado(o)
    expect(await pasada(orderId, '07:55')).toBe(1)
    expect((await pedidoDe(orderId)).status).toBe('AWAITING_ARRIVAL')
    return orderId
  }
  /** Ni el cobro, ni una ronda, ni el barrido (con su marca puesta), ni la comanda de un POS viejo la arman. */
  const nadieLaPrepara = async (orderId: string) => {
    for (const trigger of ['PAID', 'ROUND', 'SWEEP'] as const) {
      await prisma.order.update({ where: { id: orderId }, data: { kitchenPendingAt: new Date() } })
      await authorKitchenTickets({ venueId: m.venueId, orderId, trigger })
      expect((await cuentaDe(orderId)).kitchenPendingAt).toBeNull()
    }
    const delPosViejo = { orderNumber: 'POS-VIEJO', orderId, items: [{ productName: 'Shakes', quantity: 1 }] }
    expect(await createKdsOrder(m.venueId, delPosViejo as any)).toBeNull()
    expect(await comandas(orderId)).toBe(0)
  }

  /** Ya pagado, se vuelve sólo de paquetes: no hay nada que preparar. */
  const soloDePaquetes = async (orderId: string) => {
    const { id: creditPackId } = await prisma.creditPack.create({ data: { venueId: m.venueId, name: 'Paquete ITEST', price: 100 } })
    await prisma.orderItem.updateMany({ where: { orderId }, data: { creditPackId } })
  }

  /** Todo lo que deja un pagado, para compararlo con un folio de hoy. */
  const comoQuedo = async (orderId: string) => {
    const { orderNumber, kitchenPendingAt, status, paymentStatus } = await cuentaDe(orderId)
    const { status: enLinea, acceptedAt, estimatedReadyAt, completedAt } = await pedidoDe(orderId)
    return {
      pedido: { enLinea, acceptedAt, estimatedReadyAt, completedAt },
      cuenta: { status, paymentStatus, kitchenPendingAt },
      bitacora: (await bitacora(orderId)).map(b => ({ ...b, data: { ...(b.data as object), orderNumber: orderNumber && 'EL SUYO' } })),
      comandas: await comandas(orderId),
      avisos: avisos(orderId),
      eventos: eventos(orderId),
    }
  }

  beforeAll(async () => {
    await m.ponerTienda()
    await m.ajustar(ADMITE_SALIDAS)
    shake = await m.bebida('Shakes')
    ana = await m.conTelefono()
    serial = `AVQD-N86${m.RUN.slice(-10).toUpperCase()}`
    await prisma.terminal.create({ data: { venueId: m.venueId, name: 'N86 ITEST', serialNumber: serial, type: 'TPV_ANDROID' } })
    await prisma.shift.create({
      data: { venueId: m.venueId, staffId: m.staffId!, startTime: new Date(), status: 'OPEN', startingCash: 0 },
    })
    // Un negocio con pantalla de cocina: la comanda se marca, se arma y se puede contar.
    await prisma.printStation.create({
      data: {
        venueId: m.venueId,
        name: 'Barra',
        isDefault: true,
        hasKitchenDisplay: true,
        kitchenDisplaySince: new Date(Date.now() - 24 * 3_600_000),
      },
    })
  })
  beforeEach(() => {
    jest.clearAllMocks()
    ;(socketManager.getServer as jest.Mock).mockReturnValue({ sockets: { sockets: new Map() }, to: () => ({ emit: jest.fn() }) })
  })
  afterEach(async () => {
    await asentar()
    // Lo que oyen las pantallas del negocio nunca nombra la espera, entre por donde entre.
    expect(JSON.stringify(jest.mocked(socketManager.broadcastToVenue).mock.calls)).not.toContain('AWAITING_ARRIVAL')
  })

  describe('esperar', () => {
    const PUERTAS: Array<[string, (orderId: string, quien: typeof ana) => Promise<unknown>]> = [
      ['efectivo en la TPV', orderId => enLaTerminal(orderId, { method: 'CASH' })],
      ['efectivo en el POS', orderId => cobrar(orderId)],
      [
        'el POS, con la tarjeta en la terminal',
        async orderId => {
          const requestId = randomUUID()
          await prisma.terminalPaymentRequest.create({
            data: {
              requestId,
              venueId: m.venueId,
              terminalId: terminalIdentityKey(serial),
              orderId,
              amountCents: CIEN,
              tipCents: 0,
              status: 'SENT',
              expiresAt: new Date(Date.now() + 5 * 60_000),
            },
          })
          await enLaTerminal(orderId, {
            method: 'CREDIT_CARD',
            authorizationNumber: 'AUTH-ITEST',
            referenceNumber: `REF-${requestId.slice(0, 12)}`,
            terminalPaymentRequestId: requestId,
          })
        },
      ],
      [
        '«Liquidar saldo» del panel',
        async (orderId, quien) => {
          await prisma.orderCustomer.createMany({ data: [{ orderId, customerId: quien.id, isPrimary: true }], skipDuplicates: true })
          expect(await settleCustomerBalance(m.venueId, quien.id, undefined, m.staffId)).toMatchObject({ settledOrderCount: 1 })
        },
      ],
      ['la cola de una caja sin red', orderId => colaSinRed(orderId)],
    ]

    it.each(PUERTAS)(
      '%s: pagado a las 7:55 → espera, sin comanda ni aviso y con la cuenta como la dejó el cobro',
      async (_puerta, cobra) => {
        const quien = await m.conTelefono()
        const orderId = await folio({ quien })
        await cobra(orderId, quien)
        await asentar()
        const cuenta = await cuentaDe(orderId)
        expect(cuenta).toMatchObject({ paymentStatus: 'PAID', kitchenPendingAt: null })

        expect(await pasada(orderId, '07:55')).toBe(1)
        expect(await pedidoDe(orderId)).toMatchObject({
          status: 'AWAITING_ARRIVAL',
          acceptedAt: null,
          arrivedAt: null,
          estimatedReadyAt: null,
          completedAt: null,
        })
        expect(await cuentaDe(orderId)).toEqual(cuenta)
        expect(armarComandasTrasCommit).not.toHaveBeenCalledWith(m.venueId, orderId, 'ROUND')
        expect(eventos(orderId)).toEqual(['ACCEPTED'])
        expect(await bitacora(orderId)).toEqual([
          {
            action: 'ONLINE_ORDER_ACCEPTED',
            staffId: null,
            data: { orderNumber: cuenta.orderNumber, estimatedMinutes: 15, sale: a('08:45').toISOString() },
          },
        ])
        await nadieLaPrepara(orderId)
        expect(avisos(orderId)).toEqual([])

        expect(await aceptar(orderId, '08:44')).toEqual({ outcome: 'STALE', status: 'ACCEPTED' })
        expect(await comandas(orderId)).toBe(0)
        expect(await aceptar(orderId, '08:45')).toEqual({ outcome: 'OK', status: 'ACCEPTED', estimatedReadyAt: a('09:00').toISOString() })
        expect(await comandas(orderId)).toBe(1)
        expect(avisos(orderId)).toEqual(['ACCEPTED'])
      },
    )

    it.each(PUERTAS)('🔴 %s: pagada segundos antes de que cancelaran su clase → espera su hora igual', async (_puerta, cobra) => {
      const [sesion, quien] = [await clase(a('08:00')), await m.conTelefono()]
      const orderId = await folio({ sesion, quien })
      await cobra(orderId, quien)
      await cancelClassSession(m.venueId, sesion.id)
      await asentar()
      expect(await pasada(orderId, '08:06')).toBe(1)
      expect(await pedidoDe(orderId)).toMatchObject({ status: 'AWAITING_ARRIVAL', acceptedAt: null, arrivedAt: null })
      expect([await comandas(orderId), avisos(orderId)]).toEqual([0, []])
    })

    it('🔴 un premio que la deja en $0 al llegar: espera igual, y «Ya llegó» dice a qué hora sale, también repetido', async () => {
      await prisma.loyaltyConfig.create({
        data: { venueId: m.venueId, active: true, stampsEnabled: true, pointsPerDollar: 1, redemptionRate: 0.01, minPointsRedeem: 1 },
      })
      const quien = await m.conTelefono()
      const cartilla = await prisma.stampCard.create({
        data: { customerId: quien.id, venueId: m.venueId, cycle: 1, stampsRequired: 7, stampsEarned: 7, completedAt: new Date() },
      })
      const { id: premioId } = await prisma.stampReward.create({
        data: {
          stampCardId: cartilla.id,
          customerId: quien.id,
          venueId: m.venueId,
          rewardType: 'FIXED_AMOUNT',
          rewardValue: 100,
          rewardLabel: 'Shake gratis',
          status: 'PENDING',
        },
      })
      const r = await reserva(await clase(a('08:00')), { customerId: quien.id })
      const g = await m.apuntar(r.id, { ...deElla(quien), premioId })
      const llegar = () => yaLlego({ venueId: m.venueId, guardadoId: g.id, staffId: m.staffId!, now: a('07:55') })
      const llegada = await llegar()
      const orderId = llegada.orderId!
      const enEspera = {
        outcome: 'YA_LLEGO',
        orderId,
        folio: g.folio,
        pagado: true,
        estadoFolio: 'EN_ESPERA',
        salida: { hora: a('09:00').toISOString(), clase: 'Yoga', sale: a('08:45').toISOString() },
      }
      expect(llegada).toEqual(enEspera)
      await asentar()
      expect(await pedidoDe(orderId)).toMatchObject({ status: 'AWAITING_ARRIVAL', acceptedAt: null, arrivedAt: null })
      expect(await cuentaDe(orderId)).toMatchObject({ paymentStatus: 'PAID', status: 'COMPLETED', kitchenPendingAt: null })
      expect([await comandas(orderId), avisos(orderId), eventos(orderId)]).toEqual([0, [], ['ACCEPTED']])
      expect(armarComandasTrasCommit).not.toHaveBeenCalled()
      expect(await llegar()).toEqual(enEspera)
      await nadieLaPrepara(orderId)

      expect(await aceptar(orderId, '08:45')).toMatchObject({ outcome: 'OK', status: 'ACCEPTED' })
      expect([await comandas(orderId), avisos(orderId)]).toEqual([1, ['ACCEPTED']])
    })

    it('el cobro arma «PAID» antes de aceptar: no sale comanda y la marca queda limpia, tampoco con la del POS viejo; un folio de hoy, como hoy', async () => {
      const [deSalida, deHoy] = [await folio(), await normal()]
      for (const orderId of [deSalida, deHoy]) await enLaTerminal(orderId, { method: 'CASH' })
      await asentar()
      for (const orderId of [deSalida, deHoy]) expect(armarComandasTrasCommit).toHaveBeenCalledWith(m.venueId, orderId, 'PAID')
      expect((await pedidoDe(deSalida)).status).toBe('PENDING_ACCEPTANCE')
      expect((await cuentaDe(deSalida)).kitchenPendingAt).toBeNull()
      expect([await comandas(deSalida), await comandas(deHoy)]).toEqual([0, 1])
      await nadieLaPrepara(deSalida)
    })

    it('el proceso muere entre el cobro y «aceptar»: ninguna caja la imprime ni la prepara, y la siguiente pasada la pone en espera', async () => {
      const orderId = await folio()
      jest.mocked(armarComandasTrasCommit).mockImplementationOnce(async () => undefined)
      await cobrar(orderId)
      expect((await pedidoDe(orderId)).status).toBe('PENDING_ACCEPTANCE')
      expect((await cuentaDe(orderId)).kitchenPendingAt).not.toBeNull()
      const imprime = async () => (await claimOnlineOrderPrint(m.venueId, orderId, 'caja-itest', new Date())).claimed

      expect(await imprime()).toBe(false)
      expect(await pasada(orderId, '07:56')).toBe(1)
      expect((await pedidoDe(orderId)).status).toBe('AWAITING_ARRIVAL')
      expect((await cuentaDe(orderId)).kitchenPendingAt).toBeNull()
      expect([await imprime(), await comandas(orderId)]).toEqual([false, 0])
      await nadieLaPrepara(orderId)
    })

    it('cuenta anulada mientras espera: se cierra por la vía de siempre; hasta entonces ocupa su lugar en la barra', async () => {
      const [antes, despues] = [await enEspera({ sesion: await clase(a('10:00')) }), await enEspera({ sesion: await clase(a('12:00')) })]
      const piezas = (salida: string) => piezasEnLaVentana(prisma, { venueId: m.venueId, salida: a(salida), now: a('08:00') })
      expect([await piezas('11:00'), await piezas('13:00')]).toEqual([1, 1])
      await prisma.order.updateMany({ where: { id: { in: [antes, despues] } }, data: { status: 'CANCELLED' } })

      // Si «aceptar» llega antes que la sincronización, la cierra él.
      expect(await aceptar(antes, '10:45')).toEqual({ outcome: 'STALE', status: 'CANCELLED_BY_STAFF' })
      expect(await cerrarCanceladasReleyendo({ venueId: m.venueId }, () => a('08:01'))).toMatchObject([{ orderId: despues }])
      for (const orderId of [antes, despues]) {
        expect(await pedidoDe(orderId)).toMatchObject({ status: 'CANCELLED_BY_STAFF', cancelledBy: 'ORDER_CANCELLED_ELSEWHERE' })
        expect(await comandas(orderId)).toBe(0)
      }
      expect([await piezas('11:00'), await piezas('13:00')]).toEqual([0, 0])
    })

    it('sólo de paquetes no hay nada que preparar: no espera y queda «Entregado», como hoy', async () => {
      const orderId = await pagado()
      await soloDePaquetes(orderId)
      expect(await pasada(orderId, '07:55')).toBe(1)
      expect(await pedidoDe(orderId)).toMatchObject({ status: 'COMPLETED', completedAt: a('07:55'), refundedAt: null, arrivedAt: null })
    })

    it('uno con tarjeta en línea que espera a que llegue (sin clase): «aceptar» no lo mueve ni lo suelta', async () => {
      const g = await m.apuntar(null, deElla())
      const orderId = await m.llegar(g, { estado: 'AWAITING_ARRIVAL', cuenta: 'COMPLETED', cobro: 'PAID', pagos: [100] })
      const antes = [await pedidoDe(orderId), await cuentaDe(orderId)]
      expect(await aceptar(orderId, '10:00')).toEqual({ outcome: 'STALE', status: 'ACCEPTED' })
      expect(await aceptar(orderId, '10:00', true)).toEqual({ outcome: 'STALE', status: 'ACCEPTED' })
      expect([await pedidoDe(orderId), await cuentaDe(orderId)]).toEqual(antes)
    })
  })

  describe('soltar', () => {
    it('pagado a las 8:50 (ya toca): «Por entregar» en ese momento, con su comanda y su aviso, igual que un folio de hoy', async () => {
      const [deSalida, deHoy] = [await pagado(), await normal()]
      await cobrar(deHoy)
      for (const orderId of [deSalida, deHoy]) expect(await pasada(orderId, '08:50')).toBe(1)

      expect(await pedidoDe(deSalida)).toMatchObject({ status: 'ACCEPTED', acceptedAt: a('08:50'), arrivedAt: a('08:50') })
      expect(await pedidoDe(deHoy)).toMatchObject({ status: 'ACCEPTED', acceptedAt: a('08:50'), arrivedAt: null })
      expect(await comoQuedo(deSalida)).toEqual(await comoQuedo(deHoy))
      expect(await comoQuedo(deSalida)).toMatchObject({ comandas: 1, avisos: ['ACCEPTED'], pedido: { estimatedReadyAt: a('09:05') } })
    })

    it('la clase pasó a 22:00–23:00 y la barra cierra a las 21:00: paga a las 23:05 → sale en ese momento; pagada un día antes → sale a las 7:00', async () => {
      const [suya, otra] = [await clase(a('08:00')), await clase(a('08:00'))]
      const [enLaBarra, deAyer] = [await folio({ sesion: suya }), await folio({ sesion: otra })]
      for (const sesion of [suya, otra]) await mover(sesion, a('22:00'))
      await cobrar(deAyer)
      expect(await pasada(deAyer, a('20:00', -1))).toBe(1)
      await cobrar(enLaBarra)

      expect(await pasada(enLaBarra, '23:05')).toBe(1)
      expect(await pedidoDe(enLaBarra)).toMatchObject({ status: 'ACCEPTED', arrivedAt: a('23:05') })
      expect(await comandas(enLaBarra)).toBe(1)

      expect(await aceptar(deAyer, '23:05')).toEqual({ outcome: 'STALE', status: 'ACCEPTED' })
      expect(await pedidoDe(deAyer)).toMatchObject({ status: 'AWAITING_ARRIVAL' })
      expect(await aceptar(deAyer, a('07:00', 1))).toMatchObject({ outcome: 'OK', status: 'ACCEPTED' })
      expect(await comandas(deAyer)).toBe(1)
    })

    it('cancelan su clase: quien ya había pagado conserva su hora; quien paga después está ahí y se prepara en ese momento', async () => {
      const sesion = await clase(a('08:00'))
      const [yaPago, faltaPagar] = [await enEspera({ sesion }), await folio({ sesion, quien: await m.conTelefono() })]
      await cancelClassSession(m.venueId, sesion.id)
      await cobrar(faltaPagar)
      await asentar()

      expect(await pasada(faltaPagar, '08:00')).toBe(1)
      expect(await pedidoDe(faltaPagar)).toMatchObject({ status: 'ACCEPTED', acceptedAt: a('08:00'), arrivedAt: a('08:00') })
      expect([await comandas(faltaPagar), avisos(faltaPagar)]).toEqual([1, ['ACCEPTED']])

      expect(await aceptar(yaPago, '08:44')).toEqual({ outcome: 'STALE', status: 'ACCEPTED' })
      expect([await comandas(yaPago), avisos(yaPago)]).toEqual([0, []])
      expect(await aceptar(yaPago, '08:45')).toMatchObject({ outcome: 'OK', status: 'ACCEPTED' })
      expect([await comandas(yaPago), avisos(yaPago)]).toEqual([1, ['ACCEPTED']])
    })

    describe('se canceló y el cobro sube después: decide cuándo pagó ella, no cuándo subió', () => {
      const CANCELAN: Array<[string, (sesion: Sesion, reservaId: string) => Promise<unknown>]> = [
        ['su clase', sesion => cancelClassSession(m.venueId, sesion.id)],
        [
          'su clase, con ella ya registrada',
          async (sesion, reservaId) => {
            await prisma.reservation.update({ where: { id: reservaId }, data: { status: 'CHECKED_IN' } })
            await cancelClassSession(m.venueId, sesion.id)
          },
        ],
        ['su lugar', (_sesion, reservaId) => cancelReservation(m.venueId, reservaId, 'CUSTOMER')],
      ]
      const seCancela = async (cancela: (typeof CANCELAN)[number][1]) => {
        const sesion = await clase(a('08:00'))
        const orderId = await folio({ sesion })
        // Una hora de cobro creíble: después de que existió la venta y antes de que se cancelara.
        const antesDeCancelar = new Date()
        await cancela(sesion, (await pedidoDe(orderId)).salidaDeReservaId!)
        return { sesion, orderId, antesDeCancelar }
      }

      it.each(CANCELAN)(
        '🔴 la caja sin internet le cobró antes de que se cancelara %s: sale a su hora, con el aviso',
        async (_que, cancela) => {
          const { orderId, antesDeCancelar } = await seCancela(cancela)
          await colaSinRed(orderId, CIEN, antesDeCancelar)
          await asentar()
          expect(await pasada(orderId, '08:20')).toBe(1)
          expect(await pedidoDe(orderId)).toMatchObject({ status: 'AWAITING_ARRIVAL', acceptedAt: null, arrivedAt: null })
          expect([await comandas(orderId), avisos(orderId)]).toEqual([0, []])

          expect(await aceptar(orderId, '08:45')).toMatchObject({ outcome: 'OK', status: 'ACCEPTED' })
          expect([await enLaCocina(orderId), avisos(orderId)]).toEqual([[`${CANCELADA} · Para la salida de las 09:00`], ['ACCEPTED']])
        },
      )

      it.each(CANCELAN)(
        'cancelado %s, y la hora del aparato es anterior al pedido: no es creíble, sale en cuanto sube',
        async (_que, cancela) => {
          const { orderId } = await seCancela(cancela)
          await colaSinRed(orderId, CIEN, hace(10))
          await asentar()
          expect((await cuentaDe(orderId)).loyaltySaleAt!.getTime()).toBeLessThan((await cuentaDe(orderId)).createdAt.getTime())
          expect(await pasada(orderId, '08:20')).toBe(1)
          expect(await pedidoDe(orderId)).toMatchObject({ status: 'ACCEPTED', arrivedAt: a('08:20') })
        },
      )

      it.each(CANCELAN)('le cobró cuando ya se había cancelado %s, o no quedó a qué hora: sale en cuanto sube', async (_que, cancela) => {
        for (const cancelledAt of [hace(20), null]) {
          const { sesion, orderId } = await seCancela(cancela)
          await canceladaEn(sesion, cancelledAt)
          await colaSinRed(orderId, CIEN, hace(10))
          await asentar()
          expect(await pasada(orderId, '08:20')).toBe(1)
          expect(await pedidoDe(orderId)).toMatchObject({ status: 'ACCEPTED', acceptedAt: a('08:20'), arrivedAt: a('08:20') })
          expect([await enLaCocina(orderId), avisos(orderId)]).toEqual([[CANCELADA], ['ACCEPTED']])
        }
      })
    })

    it('«ya mismo», recién pagada o desde la espera: se prepara antes de su hora; repetido no arma otra comanda', async () => {
      for (const orderId of [await pagado(), await enEspera()]) {
        expect(await aceptar(orderId, '08:00', true)).toEqual({
          outcome: 'OK',
          status: 'ACCEPTED',
          estimatedReadyAt: a('08:15').toISOString(),
        })
        expect(await pedidoDe(orderId)).toMatchObject({ status: 'ACCEPTED', acceptedAt: a('08:00'), arrivedAt: a('08:00') })
        expect(await aceptar(orderId, '08:01', true)).toEqual({ outcome: 'STALE', status: 'ACCEPTED' })
        expect(await pedidoDe(orderId)).toMatchObject({ arrivedAt: a('08:00') })
        expect([await comandas(orderId), avisos(orderId)]).toEqual([1, ['ACCEPTED']])
      }
    })

    it('la bitácora queda dos veces: al esperar, con la hora en que sale, y al soltarla', async () => {
      const orderId = await enEspera()
      await aceptar(orderId, '08:45')
      expect((await bitacora(orderId)).map(b => [b.action, (b.data as { sale?: string }).sale])).toEqual([
        ['ONLINE_ORDER_ACCEPTED', a('08:45').toISOString()],
        ['ONLINE_ORDER_ACCEPTED', undefined],
      ])
    })
  })

  describe('devuelto', () => {
    const casos: Array<[string, 'PENDING_ACCEPTANCE' | 'AWAITING_ARRIVAL', true | undefined]> = [
      ['recién pagado', 'PENDING_ACCEPTANCE', undefined],
      ['mientras espera', 'AWAITING_ARRIVAL', undefined],
      ['recién pagado, con «ya mismo»', 'PENDING_ACCEPTANCE', true],
      ['mientras espera, con «ya mismo»', 'AWAITING_ARRIVAL', true],
    ]
    it.each(casos)('completo %s: queda «Devuelto» sin comanda ni aviso, y ninguna pasada lo revive', async (_caso, desde, yaMismo) => {
      const orderId = desde === 'PENDING_ACCEPTANCE' ? await pagado() : await enEspera()
      await devolver(orderId)
      const cuenta = await cuentaDe(orderId)
      jest.mocked(logAction).mockClear()

      expect(await aceptar(orderId, '08:00', yaMismo)).toEqual({
        outcome: 'OK',
        status: 'COMPLETED',
        refundedAt: a('08:00').toISOString(),
      })
      const cerrado = await pedidoDe(orderId)
      expect(cerrado).toMatchObject({
        status: 'COMPLETED',
        refundedAt: a('08:00'),
        completedAt: a('08:00'),
        acceptedAt: null,
        arrivedAt: null,
      })
      expect(await cuentaDe(orderId)).toEqual(cuenta)
      expect(await bitacora(orderId)).toEqual([
        { action: 'ONLINE_ORDER_CLOSED_AS_REFUNDED', staffId: null, data: { orderNumber: cuenta.orderNumber, desde } },
      ])
      expect(eventos(orderId).at(-1)).toBe('COMPLETED')

      expect(await pasada(orderId, '08:45')).toBe(0)
      expect(await syncPaidClosedFolios({ venueId: m.venueId, orderId }, () => a('08:45'))).toBe(0)
      expect(await aceptar(orderId, '08:45')).toEqual({ outcome: 'STALE', status: 'COMPLETED' })
      expect(await pedidoDe(orderId)).toEqual(cerrado)
      await nadieLaPrepara(orderId)
      expect(avisos(orderId)).toEqual([])
    })

    it('en parte: sigue esperando y se prepara a su hora', async () => {
      const orderId = await enEspera()
      await devolver(orderId, 4_000)
      expect(await aceptar(orderId, '08:00')).toEqual({ outcome: 'STALE', status: 'ACCEPTED' })
      expect(await aceptar(orderId, '08:45')).toMatchObject({ outcome: 'OK', status: 'ACCEPTED' })
      expect([await comandas(orderId), (await pedidoDe(orderId)).refundedAt]).toEqual([1, null])
    })
  })

  describe('dinero que sube tarde: una caja le cobró sin internet y su folio venció o alguien lo canceló', () => {
    const vence = async (orderId: string, now = a('09:30')) =>
      expect(await expireOnlineOrder({ venueId: m.venueId, orderId, now })).toEqual({ outcome: 'OK', status: 'EXPIRED' })
    const cancelaOtraCaja = async (orderId: string) =>
      expect(await cancelOnlineOrderByStaff({ venueId: m.venueId, orderId, staffId: m.staffId! })).toMatchObject({ outcome: 'OK' })
    const anulaElPanel = (orderId: string) => updateOrder(m.venueId, orderId, { status: 'CANCELLED' } as any, { staffId: m.staffId! })
    const cerrados = async (orderId: string, hora = new Date()) => {
      const revividos = await syncPaidClosedFolios({ venueId: m.venueId, orderId }, () => hora)
      await asentar()
      return revividos
    }
    /** Una pasada: las dos que corren juntas el trabajo de cada 30 s, la lista de la caja y la bandeja. Devuelve cuántos movió. */
    const unaPasada = async (orderId: string, hora: Date) => (await pasada(orderId, hora)) + (await cerrados(orderId, hora))
    /** Llegó hace 40 min y nadie tocó sus renglones; la caja sin internet le cobró hace 15 (o cuando se diga) y ese cobro sube ahora, ya cancelada. */
    const cobradaYCancelada = async (orderId: string, cancela: (orderId: string) => Promise<unknown>, cobradaEn = hace(15)) => {
      await prisma.onlineOrder.update({ where: { orderId }, data: { createdAt: hace(40) } })
      await prisma.orderItem.updateMany({ where: { orderId }, data: { createdAt: hace(40), updatedAt: hace(40) } })
      await cancela(orderId)
      expect((await cuentaDe(orderId)).status).toBe('CANCELLED')
      await colaSinRed(orderId, CIEN, cobradaEn)
      await asentar()
      expect(await cuentaDe(orderId)).toMatchObject({ status: 'COMPLETED', paymentStatus: 'PAID' })
    }
    /** `cerrado`: ¿el pedido quedó cerrado? Entonces lo regresa a la fila la pasada de cerrados; si no, sigue por aceptar. */
    const CANCELACIONES = [
      { quien: 'el DUEÑO la anula en el panel', cancela: anulaElPanel, cerrado: 0 },
      {
        quien: 'el DUEÑO la anula en el panel y la bandeja cierra el pedido',
        cancela: async (orderId: string) => {
          await anulaElPanel(orderId)
          expect(await cerrarCanceladasReleyendo({ venueId: m.venueId }, () => new Date())).toMatchObject([{ orderId }])
        },
        cerrado: 1,
      },
      { quien: 'otra caja lo cancela', cancela: cancelaOtraCaja, cerrado: 1 },
    ]
    /** Lo que deja la pasada que la suelta, y nada más: sus dos horas, una comanda con su nota, su papel y un aviso. La siguiente no mueve nada. */
    const saleEnUnaPasada = async (orderId: string, hora: Date, o: { nota: string; cerrado: number }) => {
      const { status: from } = await pedidoDe(orderId)
      jest.clearAllMocks()
      expect(await unaPasada(orderId, hora)).toBe(1)
      expect(await pedidoDe(orderId)).toMatchObject({ status: 'ACCEPTED', acceptedAt: hora, arrivedAt: hora })
      const { orderNumber } = await cuentaDe(orderId)
      expect(await bitacora(orderId)).toEqual([
        ...(o.cerrado ? [{ action: 'ONLINE_ORDER_REOPENED', staffId: null, data: { orderNumber, automatic: true, from } }] : []),
        { action: 'ONLINE_ORDER_ACCEPTED', staffId: null, data: { orderNumber, estimatedMinutes: 15 } },
      ])
      expect([eventos(orderId), avisos(orderId), await enLaCocina(orderId)]).toEqual([['ACCEPTED'], ['ACCEPTED'], [o.nota]])

      const foto = [await pedidoDe(orderId), await cuentaDe(orderId)]
      expect(await unaPasada(orderId, hora)).toBe(0)
      expect([await pedidoDe(orderId), await cuentaDe(orderId)]).toEqual(foto)
      expect([eventos(orderId), avisos(orderId), await enLaCocina(orderId)]).toEqual([['ACCEPTED'], ['ACCEPTED'], [o.nota]])

      const { comandasPorImprimir } = await listFolios({ venueId: m.venueId, now: hora })
      expect(comandasPorImprimir.filter(c => c.orderId === orderId)).toEqual([{ orderId, orderNumber }])
      expect(await claimOnlineOrderPrint(m.venueId, orderId, 'caja-itest', hora)).toEqual({ claimed: true })
    }

    it.each([{ quien: 'su folio vence a las 9:30', cancela: (orderId: string) => vence(orderId), cerrado: 1 }, ...CANCELACIONES])(
      '🔴 $quien y el cobro sube a las 9:35, cuando ya tocaba: sale en esa misma pasada, una sola vez',
      async ({ cancela, cerrado }) => {
        const orderId = await folio()
        await cobradaYCancelada(orderId, cancela)
        await nadieLaPrepara(orderId)
        await saleEnUnaPasada(orderId, a('09:35'), { nota: 'Para la salida de las 09:00', cerrado })
      },
    )

    it('🔴 devuelta completa antes de esa pasada: queda «Devuelto», sin comanda, sin papel y sin aviso', async () => {
      const orderId = await folio()
      await cobradaYCancelada(orderId, orderId => vence(orderId))
      await devolver(orderId)
      jest.clearAllMocks()
      expect(await unaPasada(orderId, a('09:35'))).toBe(1)
      expect(await pedidoDe(orderId)).toMatchObject({
        status: 'COMPLETED',
        completedAt: a('09:35'),
        refundedAt: a('09:35'),
        acceptedAt: null,
        arrivedAt: null,
      })
      expect([await comandas(orderId), avisos(orderId)]).toEqual([0, []])
      expect(await claimOnlineOrderPrint(m.venueId, orderId, 'caja-itest', a('09:35'))).toEqual({ claimed: false })
    })

    it.each([
      { cual: 'sin clase', status: 'ACCEPTED', completedAt: null, avisa: ['ACCEPTED'], armadas: 1 },
      { cual: 'sólo de paquetes', status: 'COMPLETED', completedAt: a('09:35'), avisa: [], armadas: 0 },
    ])('un folio $cual que otra caja cancela y su cobro sube tarde: revive como siempre, sin volver a la fila ni leer de más', async o => {
      const orderId = await normal()
      await cobradaYCancelada(orderId, cancelaOtraCaja)
      if (o.armadas === 0) await soloDePaquetes(orderId)
      const { orderNumber } = await cuentaDe(orderId)
      jest.clearAllMocks()
      const lecturas = jest.spyOn(prisma.onlineOrder, 'findMany')
      expect(await cerrados(orderId, a('09:35'))).toBe(1)
      expect(lecturas).toHaveBeenCalledTimes(1)
      lecturas.mockRestore()
      const { status, completedAt } = o
      expect(await pedidoDe(orderId)).toMatchObject({ status, completedAt, acceptedAt: a('09:35'), arrivedAt: null, refundedAt: null })
      expect(await bitacora(orderId)).toEqual([
        { action: 'ONLINE_ORDER_ACCEPTED', staffId: null, data: { orderNumber, automatic: true, from: 'CANCELLED_BY_STAFF' } },
      ])
      expect([eventos(orderId), avisos(orderId), await comandas(orderId)]).toEqual([[status], o.avisa, o.armadas])
    })

    it('venció, el estudio pasó la clase a las 12:00 y el cobro sube antes: espera desde esa pasada y sale a las 12:45', async () => {
      const sesion = await clase(a('08:00'))
      const orderId = await folio({ sesion })
      await cobradaYCancelada(orderId, orderId => vence(orderId))
      await mover(sesion, a('12:00'))
      expect(await unaPasada(orderId, a('09:35'))).toBe(1)
      expect(await pedidoDe(orderId)).toMatchObject({ status: 'AWAITING_ARRIVAL', acceptedAt: null, arrivedAt: null })
      await nadieLaPrepara(orderId)
      expect(await aceptar(orderId, '12:45')).toMatchObject({ outcome: 'OK', status: 'ACCEPTED' })
      expect([await enLaCocina(orderId), avisos(orderId)]).toEqual([['Para la salida de las 13:00'], ['EXPIRED', 'ACCEPTED']])
    })

    it.each(CANCELACIONES)(
      '$quien y el cobro sube antes de su hora: ni comanda ni aviso; espera, y a las 8:45 sale una vez',
      async ({ cancela, cerrado }) => {
        const orderId = await folio()
        await cobradaYCancelada(orderId, cancela)
        await nadieLaPrepara(orderId)
        expect(avisos(orderId)).not.toContain('ACCEPTED')
        jest.clearAllMocks() // de aquí en adelante, sólo lo que hacen las pasadas
        const [{ status: from }, { orderNumber }] = [await pedidoDe(orderId), await cuentaDe(orderId)]

        expect(await unaPasada(orderId, a('08:05'))).toBe(1)
        expect(await pedidoDe(orderId)).toMatchObject({ status: 'AWAITING_ARRIVAL', acceptedAt: null, arrivedAt: null })
        expect(armarComandasTrasCommit).not.toHaveBeenCalled()
        expect((await cuentaDe(orderId)).kitchenPendingAt).toBeNull()
        expect([eventos(orderId), avisos(orderId)]).toEqual([['ACCEPTED'], []])
        expect(await bitacora(orderId)).toEqual([
          ...(cerrado ? [{ action: 'ONLINE_ORDER_REOPENED', staffId: null, data: { orderNumber, automatic: true, from } }] : []),
          {
            action: 'ONLINE_ORDER_ACCEPTED',
            staffId: null,
            data: { orderNumber, estimatedMinutes: 15, sale: a('08:45').toISOString() },
          },
        ])
        await nadieLaPrepara(orderId)

        expect(await aceptar(orderId, '08:45')).toMatchObject({ outcome: 'OK', status: 'ACCEPTED' })
        expect((await pedidoDe(orderId)).arrivedAt).toEqual(a('08:45'))
        expect(await cerrados(orderId)).toBe(0)
        expect(await aceptar(orderId, '08:46')).toEqual({ outcome: 'STALE', status: 'ACCEPTED' })
        expect([await comandas(orderId), avisos(orderId)]).toEqual([1, ['ACCEPTED']])
      },
    )

    it('un abono la reabre y otro cobro la salda antes de su hora: arma «PAID» y no se prepara; espera y sale una vez', async () => {
      const creados: string[] = []
      for (const crea of [folio, normal]) {
        // Recién creado y se cancela: con más de 5 s entre una cosa y otra (`HOLGURA_DE_RELOJ_MS`), el de hoy ya no arma su comanda.
        const orderId = await crea()
        creados.push(orderId)
        await cancelaOtraCaja(orderId)
        await colaSinRed(orderId, CIEN / 2)
        expect((await cuentaDe(orderId)).paymentStatus).toBe('PARTIAL')
        await cobrar(orderId, CIEN / 2)
        await asentar()
        expect(armarComandasTrasCommit).toHaveBeenCalledWith(m.venueId, orderId, 'PAID')
      }
      const [deSalida, deHoy] = creados
      expect([await comandas(deSalida), await comandas(deHoy)]).toEqual([0, 1])

      expect(await cerrados(deSalida)).toBe(1)
      expect((await pedidoDe(deSalida)).status).toBe('AWAITING_ARRIVAL')
      expect(await comandas(deSalida)).toBe(0)
      expect(await aceptar(deSalida, '08:45')).toMatchObject({ outcome: 'OK', status: 'ACCEPTED' })
      expect(await comandas(deSalida)).toBe(1)
    })

    it.each([
      ['antes de su hora', false],
      ['aunque su clase ya terminó', true],
    ])('uno que ya esperaba recibe dinero en su cuenta anulada, %s: el dinero no lo suelta', async (_caso, yaTermino) => {
      const sesion = await clase(a('08:00'))
      const orderId = await enEspera({ sesion })
      if (yaTermino) await prisma.classSession.update({ where: { id: sesion.id }, data: { startsAt: hace(120), endsAt: hace(60) } })
      await prisma.order.update({ where: { id: orderId }, data: { status: 'CANCELLED', paymentStatus: 'PENDING' } })
      await colaSinRed(orderId)
      await asentar()
      expect(await cuentaDe(orderId)).toMatchObject({ status: 'COMPLETED', paymentStatus: 'PAID' })
      expect(await pedidoDe(orderId)).toMatchObject({ status: 'AWAITING_ARRIVAL', acceptedAt: null, arrivedAt: null })
      expect([await comandas(orderId), avisos(orderId)]).toEqual([0, []])

      expect(await aceptar(orderId, a('08:45', 1))).toMatchObject({ outcome: 'OK', status: 'ACCEPTED' })
      expect([await comandas(orderId), avisos(orderId)]).toEqual([1, ['ACCEPTED']])
    })

    describe('y el cobro sube cuando su clase ya terminó o ya se canceló', () => {
      beforeAll(() => m.ajustar({ hours: Prisma.DbNull })) // a cualquier hora que corra la prueba, la barra está abierta
      afterAll(() => m.ajustar({ hours: ADMITE_SALIDAS.hours }))
      const sinHoras = (x: unknown) =>
        JSON.parse(JSON.stringify(x, (_llave, v) => (typeof v === 'string' && /^\d{4}-\d\d-\d\dT/.test(v) ? 'UNA HORA' : v)))

      const yaTermino = async () => {
        const sesion = await clase(hace(120))
        const r = await reserva(sesion, { customerId: ana.id })
        const orderId = await llega((await m.apuntar(r.id, deElla())).id, hace(125))
        // Pasada la medianoche esa clase fue ayer, y la nota dice de qué día.
        const nota = expect.stringMatching(`^Para la salida de(l \\S+ \\d+ a)? las ${formatInTimeZone(sesion.endsAt, TZ, 'HH:mm')}$`)
        return { sesion, orderId, nota }
      }
      /** La cancelaron hace 20 min: cuando la caja le cobró, hace 15, ya lo estaba. */
      const yaSeCancelo = async () => {
        const sesion = await clase(a('08:00'))
        const orderId = await folio({ sesion })
        await cancelClassSession(m.venueId, sesion.id)
        await canceladaEn(sesion, hace(20))
        return { sesion, orderId, nota: CANCELADA }
      }

      it.each([
        ...CANCELACIONES.map(c => ({ ...c, suClase: 'terminó', pide: yaTermino })),
        ...CANCELACIONES.map(c => ({ ...c, suClase: 'se canceló antes de cobrarle', pide: yaSeCancelo })),
      ])('🔴 su clase $suClase y $quien: sale en cuanto sube el cobro, y sólo la suelta «aceptar»', async ({ cancela, cerrado, pide }) => {
        const { orderId, nota } = await pide()
        await cobradaYCancelada(orderId, cancela)
        await nadieLaPrepara(orderId)
        await saleEnUnaPasada(orderId, new Date(), { nota, cerrado })
      })

      it('🔴 la caja le cobra cuando su folio ya había vencido: ella pagó y la barra la espera, sale igual', async () => {
        const { orderId, nota } = await yaTermino()
        await cobradaYCancelada(orderId, orderId => vence(orderId, hace(20)))
        const [{ expiredAt }, { loyaltySaleAt }] = [await pedidoDe(orderId), await cuentaDe(orderId)]
        expect(loyaltySaleAt!.getTime()).toBeGreaterThan(expiredAt!.getTime())
        await nadieLaPrepara(orderId)
        await saleEnUnaPasada(orderId, new Date(), { nota, cerrado: 1 })
      })

      it('🔴 la caja que la acaba de cobrar pide su comanda: se le concede en esa misma llamada', async () => {
        const { orderId, nota } = await yaTermino()
        await cobradaYCancelada(orderId, orderId => vence(orderId, hace(20)))
        expect(await reclamarComanda(m.venueId, orderId, 'caja-itest')).toEqual({ claimed: true })
        await asentar()
        expect(await enLaCocina(orderId)).toEqual([nota])
        expect(await reclamarComanda(m.venueId, orderId, 'otra-caja')).toEqual({ claimed: false })
      })

      it('«aceptar» ya la había soltado, su cuenta se anula después y llega otro cobro: idéntico a un folio de hoy', async () => {
        const { orderId: deSalida } = await yaTermino()
        const quedaron: unknown[] = []
        for (const orderId of [deSalida, await normal()]) {
          await cobrar(orderId)
          await asentar()
          await pasada(orderId, new Date())
          expect((await pedidoDe(orderId)).status).toBe('ACCEPTED')
          // Su comanda no llegó a armarse y nadie tocó sus renglones; la cuenta se anula y la bandeja cierra el pedido.
          await prisma.kdsOrder.deleteMany({ where: { orderId } })
          await prisma.orderItem.updateMany({
            where: { orderId },
            data: { createdAt: hace(40), updatedAt: hace(40), sentToKitchenAt: null },
          })
          await prisma.order.update({
            where: { id: orderId },
            data: { status: 'CANCELLED', paymentStatus: 'PENDING', kitchenPendingAt: null },
          })
          expect(await cerrarCanceladasReleyendo({ venueId: m.venueId }, () => new Date())).toMatchObject([{ orderId }])
          await colaSinRed(orderId)
          await asentar()
          for (const trigger of ['PAID', 'ROUND', 'SWEEP'] as const) await authorKitchenTickets({ venueId: m.venueId, orderId, trigger })
          expect(await cerrados(orderId)).toBe(1)
          quedaron.push(sinHoras(await comoQuedo(orderId)))
        }
        const { arrivedAt, cancelledAt } = await pedidoDe(deSalida)
        expect(cancelledAt!.getTime()).toBeGreaterThan(arrivedAt!.getTime())
        expect(quedaron[0]).toEqual(quedaron[1])
        expect(await comandas(deSalida)).toBe(0)
      })

      it('ya «Por entregar» por ese cobro, le faltaba su comanda y el estudio mueve la clase a mañana: el barrido la arma igual', async () => {
        const { sesion, orderId } = await yaTermino()
        await cobradaYCancelada(orderId, cancelaOtraCaja)
        jest.mocked(armarComandasTrasCommit).mockImplementationOnce(async () => undefined) // el proceso muere antes de armarla
        expect(await cerrados(orderId)).toBe(1)
        expect(await pedidoDe(orderId)).toMatchObject({ status: 'ACCEPTED', arrivedAt: expect.any(Date) })
        expect([await comandas(orderId), (await cuentaDe(orderId)).kitchenPendingAt]).toEqual([0, expect.any(Date)])

        await prisma.classSession.update({ where: { id: sesion.id }, data: { startsAt: a('08:00'), endsAt: a('09:00') } })
        await authorKitchenTickets({ venueId: m.venueId, orderId, trigger: 'SWEEP' })
        expect(await comandas(orderId)).toBe(1)
      })
    })
  })

  describe('lo que se contesta hacia afuera', () => {
    /** El pedido y todo lo que una acción pudo escribirle. */
    const foto = async (orderId: string) => [await pedidoDe(orderId), await cuentaDe(orderId), await comoQuedo(orderId)]
    const deLaCaja = (orderId: string) => ({ venueId: m.venueId, orderId, staffId: m.staffId! })
    const SIGUE_POR_ENTREGAR = { outcome: 'STALE', status: 'ACCEPTED' }
    /** El PIN que un gerente ya tecleó para esa acción sobre ese pedido, a nombre de quien está en la caja. */
    const pinPara = async (accion: 'aceptar' | 'cancelar', orderId: string) => {
      const autorizacion = {
        token: randomUUID(),
        llave: llaveDeFolio(accion, orderId),
        permisos: ['orders:update'],
        pidio: enLaCajaSV,
        requerido: true,
      }
      await prisma.permissionOverride.create({
        data: {
          venueId: m.venueId,
          token: autorizacion.token,
          permission: 'orders:update',
          authorizedById: gerenteSV,
          requestedById: enLaCajaSV,
          operationKey: autorizacion.llave,
          expiresAt: new Date(Date.now() + 3_600_000),
        },
      })
      return autorizacion
    }
    const elPin = (token: string) => prisma.permissionOverride.findUniqueOrThrow({ where: { token } })
    const correoDelGerente = `gerente-espera-${m.RUN}@test.com`
    let gerenteSV = ''
    let enLaCajaSV = ''
    beforeAll(async () => {
      const gerente = await prisma.staff.create({
        data: {
          email: correoDelGerente,
          firstName: 'Gerente',
          lastName: 'ITEST',
          venues: { create: { venueId: m.venueId, role: 'MANAGER', active: true } },
        },
        select: { venues: { select: { id: true } } },
      })
      gerenteSV = gerente.venues[0].id
      enLaCajaSV = (await prisma.staffVenue.findFirstOrThrow({ where: { venueId: m.venueId, staffId: m.staffId! } })).id
      await prisma.venueSettings.upsert({
        where: { venueId: m.venueId },
        create: { venueId: m.venueId, managerPinOverrideEnabled: true },
        update: { managerPinOverrideEnabled: true },
      })
    })
    afterAll(() => prisma.staff.delete({ where: { email: correoDelGerente } }))

    it('mientras espera, listo, entregado, rechazar, vencer y cancelar (la clienta o la caja) no la mueven, y nada escrito', async () => {
      const orderId = await enEspera()
      const { trackingToken } = await pedidoDe(orderId)
      const autorizacion = await pinPara('cancelar', orderId)
      const antes = await foto(orderId)
      const intentos: Array<[string, () => Promise<unknown>, unknown]> = [
        ['listo', () => markOnlineOrderReady(deLaCaja(orderId)), SIGUE_POR_ENTREGAR],
        ['entregado', () => markOnlineOrderDelivered(deLaCaja(orderId)), SIGUE_POR_ENTREGAR],
        ['rechazar', () => rejectOnlineOrder({ ...deLaCaja(orderId), reason: 'TOO_BUSY' }), SIGUE_POR_ENTREGAR],
        ['vencer', () => expireOnlineOrder({ venueId: m.venueId, orderId, now: a('10:00') }), SIGUE_POR_ENTREGAR],
        ['la clienta cancela', () => cancelOnlineOrderByCustomer({ venueId: m.venueId, trackingToken }), SIGUE_POR_ENTREGAR],
        ['la caja cancela', () => cancelOnlineOrderByStaff(deLaCaja(orderId)), { outcome: 'HAS_PAYMENTS' }],
        ['la caja cancela con PIN', () => cancelOnlineOrderByStaff({ ...deLaCaja(orderId), autorizacion }), { outcome: 'HAS_PAYMENTS' }],
      ]
      for (const [accion, intenta, contesta] of intentos) {
        expect([accion, await intenta()]).toEqual([accion, contesta])
        await asentar()
        expect([accion, ...(await foto(orderId))]).toEqual([accion, ...antes])
      }
      expect((await elPin(autorizacion.token)).consumedAt).toBeNull()
    })

    it('uno con tarjeta en línea que espera a que llegue (sin clase): aceptar, listo, entregado y cancelar también lo dicen «Por entregar», y nada escrito', async () => {
      const g = await m.apuntar(null, deElla())
      const orderId = await m.llegar(g, { estado: 'AWAITING_ARRIVAL', cuenta: 'COMPLETED', cobro: 'PAID', pagos: [100] })
      await prisma.onlineOrder.update({ where: { orderId }, data: { paymentMode: 'CARD_ONLINE' } })
      const antes = await foto(orderId)
      expect(await acceptOnlineOrder({ ...deLaCaja(orderId), abrirPagadoEnLinea: true })).toEqual(SIGUE_POR_ENTREGAR)
      for (const accion of [markOnlineOrderReady, markOnlineOrderDelivered, cancelOnlineOrderByStaff]) {
        expect(await accion(deLaCaja(orderId))).toEqual(SIGUE_POR_ENTREGAR)
      }
      expect(await foto(orderId)).toEqual(antes)
    })

    it('la caja la acepta con el PIN de un gerente y pierde la respuesta: el mismo PIN otra vez es éxito, espere o ya se haya soltado, y se gasta una vez', async () => {
      const orderId = await pagado()
      const autorizacion = await pinPara('aceptar', orderId)
      const acepta = (hora: string, conPin = autorizacion) =>
        acceptOnlineOrder({ ...deLaCaja(orderId), now: a(hora), autorizacion: conPin })
      expect(await acepta('07:56')).toEqual({ outcome: 'OK', status: 'ACCEPTED', sale: a('08:45').toISOString() })
      const gastado = await elPin(autorizacion.token)
      expect(gastado).toMatchObject({ consumedAt: expect.any(Date), consumedRoute: autorizacion.llave })

      const YA_LO_HIZO = { outcome: 'OK', status: 'ACCEPTED', aplicadoAqui: true }
      expect(await acepta('07:57')).toEqual(YA_LO_HIZO)
      const otroPin = await pinPara('aceptar', orderId)
      expect(await acepta('07:58', otroPin)).toEqual(SIGUE_POR_ENTREGAR)
      expect(await pedidoDe(orderId)).toMatchObject({ status: 'AWAITING_ARRIVAL', arrivedAt: null })
      expect(await aceptar(orderId, '08:45')).toMatchObject({ outcome: 'OK' })
      expect(await acepta('08:46')).toEqual(YA_LO_HIZO)

      expect(await elPin(autorizacion.token)).toEqual(gastado)
      expect((await elPin(otroPin.token)).consumedAt).toBeNull()
      const { id: entityId } = await pedidoDe(orderId)
      const conPin = await prisma.activityLog.findMany({ where: { venueId: m.venueId, entityId, action: 'ONLINE_ORDER_ACCEPTED' } })
      expect(conPin.map(b => b.data)).toEqual([expect.objectContaining({ sale: a('08:45').toISOString(), autorizadoPor: gerenteSV })])
    })
  })

  describe('«Cambio»', () => {
    let mango = ''
    beforeAll(async () => {
      mango = await m.bebida('Shake de mango')
      await prisma.venueSettings.upsert({
        where: { venueId: m.venueId },
        create: { venueId: m.venueId, exchangesEnabled: true },
        update: { exchangesEnabled: true },
      })
    })
    const suCobro = async (orderId: string) => (await prisma.payment.findFirstOrThrow({ where: { orderId }, select: { id: true } })).id
    /** La caja le cambia su shake por uno de mango, parejo. */
    const cambiaPorMango = async (orderId: string) =>
      createExchange({
        venueId: m.venueId,
        actorStaffId: m.staffId!,
        body: {
          idempotencyKey: randomUUID(),
          originalPaymentId: await suCobro(orderId),
          returned: [
            {
              orderItemId: (await prisma.orderItem.findFirstOrThrow({ where: { orderId }, select: { id: true } })).id,
              quantity: 1,
              restock: false,
              reason: 'TASTE',
            },
          ],
          taken: [{ productId: mango, quantity: 1 }],
          settlement: { kind: 'EVEN', method: null, expectedDifferenceCents: 0 },
          staffId: m.staffId!,
          deviceId: 'caja-itest',
          createdAtLocal: new Date().toISOString(),
        },
      })
    const seCambia = async (orderId: string) => {
      const { fields } = await exchangeDetailFields(prisma, m.venueId, await suCobro(orderId))
      return [fields.exchangeable, fields.notExchangeableReason]
    }

    it.each([
      ['recién pagada', pagado],
      ['mientras espera', enEspera],
    ])('%s: todavía no se puede, con su motivo y su texto, y nada escrito', async (_caso, listo) => {
      const orderId = await listo()
      const todo = async () => [
        await pedidoDe(orderId),
        await cuentaDe(orderId),
        await prisma.orderItem.findMany({ where: { orderId } }),
        await prisma.payment.findMany({ where: { orderId } }),
        await prisma.exchange.count({ where: { venueId: m.venueId, originalOrderId: orderId } }),
      ]
      const antes = await todo()
      expect(await seCambia(orderId)).toEqual([false, 'EN_ESPERA'])
      await expect(cambiaPorMango(orderId)).rejects.toMatchObject({
        statusCode: 422,
        code: 'EXCHANGE_ITEM_NOT_RETURNABLE',
        message: 'Este pedido todavía no se prepara. Reembólsalo y cóbralo de nuevo con lo que quiere.',
        details: { orderItemId: null, reason: 'EN_ESPERA' },
      })
      expect(await todo()).toEqual(antes)
    })

    it('ya soltada se cambia como hoy; un folio de hoy, también recién pagado', async () => {
      const soltada = await enEspera()
      await aceptar(soltada, '08:45')
      const deHoy = await normal()
      await cobrar(deHoy)
      expect((await pedidoDe(deHoy)).status).toBe('PENDING_ACCEPTANCE')
      for (const orderId of [soltada, deHoy]) {
        expect(await seCambia(orderId)).toEqual([true, null])
        expect((await cambiaPorMango(orderId)).exchange.status).toBe('COMPLETED')
      }
    })
  })

  describe('🔴 a la vez', () => {
    const suelta = (orderId: string) => prepararFolioPagado({ venueId: m.venueId, orderId, staffId: null, reloj: () => a('08:45') })
    const unaComanda = async (orderId: string) => {
      await asentar()
      expect((await pedidoDe(orderId)).status).toBe('ACCEPTED')
      expect([await comandas(orderId), avisos(orderId)]).toEqual([1, ['ACCEPTED']])
    }

    it.each([
      ['recién pagado', pagado],
      ['mientras espera', enEspera],
    ])('%s, una caja lo acepta y la pasada lo suelta → gana una: una comanda y un aviso', async (_caso, listo) => {
      const orderId = await listo()
      const acepta = () => acceptOnlineOrder({ venueId: m.venueId, orderId, staffId: m.staffId!, now: a('08:45') })
      const [una, otra] = await cruzar(prisma, acepta, () => suelta(orderId), ORDEN)
      expect(una).toMatchObject({ outcome: 'OK', status: 'ACCEPTED' })
      expect(otra).toEqual({ outcome: 'STALE', status: 'ACCEPTED' })
      await unaComanda(orderId)
    })

    it.each([
      ['primero el armado', true],
      ['primero la que lo suelta', false],
    ])('la comanda que arma el cobro y la hora en que toca, %s → una comanda', async (_caso, primeroElArmado) => {
      const orderId = await pagado()
      const arma = () => authorKitchenTickets({ venueId: m.venueId, orderId, trigger: 'PAID' })
      await (primeroElArmado ? cruzar(prisma, arma, () => suelta(orderId), ORDEN) : cruzar(prisma, () => suelta(orderId), arma, ORDEN))
      await unaComanda(orderId)
    })

    it('la devolución completa gana a la hora: «Devuelto», sin comanda', async () => {
      const orderId = await enEspera()
      const [, r] = await cruzar(
        prisma,
        () => devolver(orderId),
        () => suelta(orderId),
        ORDEN,
      )
      expect(r).toEqual({ outcome: 'OK', status: 'COMPLETED', refundedAt: a('08:45').toISOString() })
      await asentar()
      expect(await pedidoDe(orderId)).toMatchObject({ status: 'COMPLETED', refundedAt: a('08:45'), arrivedAt: null })
      expect([await comandas(orderId), avisos(orderId)]).toEqual([0, []])
    })

    it('la hora gana a la devolución completa: se prepara, y la devolución sale igual', async () => {
      const orderId = await enEspera()
      const [r] = await cruzar(
        prisma,
        () => suelta(orderId),
        () => devolver(orderId),
        ORDEN,
      )
      expect(r).toMatchObject({ outcome: 'OK', status: 'ACCEPTED' })
      await unaComanda(orderId)
      expect(await pedidoDe(orderId)).toMatchObject({ refundedAt: null, arrivedAt: a('08:45') })
      expect(await prisma.payment.count({ where: { orderId, type: 'REFUND' } })).toBe(1)
    })
  })
})
