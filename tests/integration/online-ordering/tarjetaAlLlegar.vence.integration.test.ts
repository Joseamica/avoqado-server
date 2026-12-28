/**
 * Integración (base REAL desechable) — hz:be9ff982:D1: la clienta pagó con tarjeta y pasó su hora sin «Ya llegó». El trabajo de folios sólo
 * lo MARCA (`noArrivalAt`): el dinero, la cuenta, el inventario y la cocina no se tocan. Si a los 3 días nadie lo resolvió, abre UN caso de
 * dinero. También lo que la marca no toma: el cobro que falló con dinero de otro camino, o con uno de terminal en duda. El pedido se
 * siembra como lo deja el cobro (`pagadoEnEspera`).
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
jest.mock('@/services/online-ordering/notifications.service', () => ({
  ...jest.requireActual('@/services/online-ordering/notifications.service'),
  notifyOrderEvent: jest.fn(async () => undefined),
}))
jest.mock('@/services/kds/kitchenTicketAuthoring.service', () => ({
  ...jest.requireActual('@/services/kds/kitchenTicketAuthoring.service'),
  armarComandasTrasCommit: jest.fn(async () => undefined),
}))
// La bitácora que se escribe sin esperarla no llega tarde a la limpieza; la que va dentro de una transacción es la real.
jest.mock('@/services/dashboard/activity-log.service', () => ({
  ...jest.requireActual('@/services/dashboard/activity-log.service'),
  logAction: jest.fn(async () => undefined),
}))

import { randomUUID } from 'node:crypto'
import { formatInTimeZone, fromZonedTime } from 'date-fns-tz'
import type { Prisma } from '@prisma/client'
import { socketManager } from '@/communication/sockets/managers/socketManager'
import {
  CATEGORIA_PAGADO_SIN_LLEGADA,
  PAGADOS_SIN_LLEGADA_POR_CORRIDA,
  abrirCasosDePagadosSinLlegada,
  llaveDePagadoSinLlegada,
} from '@/services/moneyCases/pagadosSinLlegada'
import { cerrarCobrosFallidos, marcarSinLlegada } from '@/services/online-ordering/alLlegar/sinLlegada'
import { yaLlegoPagado } from '@/services/online-ordering/alLlegar/yaLlegoPagado.service'
import { failCapture, finishCapture } from '@/services/online-ordering/card/capture.service'
import { mensajeNoSeEntrega } from '@/services/online-ordering/card/guards'
import { SYNC_BATCH_SIZE } from '@/services/online-ordering/constants'
import {
  cerrarFoliosDelDiaTerminado,
  leerPedidosVencidos,
  syncPaidClosedFolios,
  syncPaidFolios,
} from '@/services/online-ordering/folios.service'
import { getInboxOrder } from '@/services/online-ordering/inbox.service'
import { notifyOrderEvent } from '@/services/online-ordering/notifications.service'
import { NO_LO_RECOGIO_PAPEL_MS, claimOnlineOrderPrint, comandasPorImprimirWhere } from '@/services/online-ordering/printClaim.service'
import { markOnlineOrderDelivered } from '@/services/online-ordering/transitions.service'
import prisma from '@/utils/prismaClient'
import { TZ, comercioDePrueba, mundoYaLlego, pagadoEnEspera } from './alLlegar.mundo'

jest.setTimeout(120_000)

const HORA = 3_600_000
const DIA = 24 * HORA
const hace = (ms: number) => new Date(Date.now() - ms)
/** El candado de la orden (`lockExistingOrderForPayment`): Postgres sólo guarda el principio de la consulta. */
const ORDEN = /WITH RECURSIVE input/

describe('hz:be9ff982:D1 · pagado con tarjeta y sin llegada (integration, real DB)', () => {
  const m = mundoYaLlego({ clave: 'vence', planSimulado: false, exento: true })
  let comercioId = ''
  let proveedorId = ''

  beforeAll(async () => {
    ;({ comercioId, proveedorId } = await comercioDePrueba(m.venueId, `ITEST_VENCE_${m.RUN}`))
  })
  // Cada prueba empieza sin pendientes de la anterior: el trabajo recorre toda la sucursal. Nunca `EXPIRED`: uno pagado revive.
  afterEach(async () => {
    if (!m.venueId) return
    await prisma.moneyAnomaly.deleteMany({ where: { expectedState: { path: ['venueId'], equals: m.venueId } } })
    await prisma.onlineOrder.updateMany({ where: { venueId: m.venueId }, data: { status: 'COMPLETED', completedAt: new Date() } })
  })
  afterAll(async () => {
    if (!comercioId) return
    await prisma.onlineOrderCharge.deleteMany({ where: { venueId: m.venueId } })
    await prisma.ecommerceMerchant.deleteMany({ where: { id: comercioId } })
    await prisma.paymentProvider.deleteMany({ where: { id: proveedorId } })
  })

  const pagado = (o: Parameters<typeof pagadoEnEspera>[2] = {}) => pagadoEnEspera(m, comercioId, o)
  /** Pasó su hora hace un minuto. */
  const vencido = (o: Parameters<typeof pagadoEnEspera>[2] = {}) =>
    pagado({ hace: 2, ...o, pedido: { pickupDeadlineAt: hace(60_000), ...o.pedido } })
  const marcar = (reloj = () => new Date()) => marcarSinLlegada({ venueId: m.venueId }, reloj)
  const cerrarFallidos = () => cerrarCobrosFallidos({ venueId: m.venueId })
  const pedidoDe = (orderId: string) => prisma.onlineOrder.findUniqueOrThrow({ where: { orderId }, include: { charge: true } })
  const cuentaDe = (orderId: string) => prisma.order.findUniqueOrThrow({ where: { id: orderId } })
  const marcaDe = async (orderId: string) => (await pedidoDe(orderId)).noArrivalAt
  const bitacoras = async (orderId: string) =>
    prisma.activityLog.findMany({
      where: { venueId: m.venueId, action: 'ONLINE_ORDER_NO_ARRIVAL', entityId: (await pedidoDe(orderId)).id },
      select: { entity: true, staffId: true, data: true },
      take: 5,
    })
  const llega = (orderId: string, now?: Date) => yaLlegoPagado({ venueId: m.venueId, orderId, staffId: m.cajeraA, ...(now ? { now } : {}) })
  /** Dinero que entró a la cuenta. */
  const cobro = (orderId: string, amount: number, extra: Partial<Prisma.PaymentUncheckedCreateInput> = {}) =>
    prisma.payment.create({
      data: {
        venueId: m.venueId,
        orderId,
        amount,
        tipAmount: 0,
        method: 'CASH',
        source: 'TPV',
        status: 'COMPLETED',
        type: 'REGULAR',
        feePercentage: 0,
        feeAmount: 0,
        netAmount: amount,
        ...extra,
      },
    })

  describe('la marca', () => {
    it('marca una vez y no otra, y sólo eso: ni estado, ni dinero, ni inventario, ni cocina, ni aviso', async () => {
      const { orderId, folio } = await vencido()
      const antes = { pedido: await pedidoDe(orderId), cuenta: await cuentaDe(orderId) }
      const ahora = new Date()
      expect(await marcar(() => ahora)).toBe(1)
      expect(await marcar()).toBe(0)

      const { updatedAt } = await pedidoDe(orderId)
      expect(await pedidoDe(orderId)).toEqual({ ...antes.pedido, noArrivalAt: ahora, updatedAt })
      expect(antes.pedido.status).toBe('AWAITING_ARRIVAL')
      expect(await cuentaDe(orderId)).toEqual(antes.cuenta)
      expect(await prisma.inventoryPosting.count({ where: { venueId: m.venueId, sourceId: orderId } })).toBe(0)
      expect(await m.comandas(orderId)).toBe(0)
      expect(await bitacoras(orderId)).toEqual([{ entity: 'OnlineOrder', staffId: null, data: { orderNumber: folio, orderId } }])
      expect(notifyOrderEvent).not.toHaveBeenCalled()
      expect(socketManager.broadcastToVenue).not.toHaveBeenCalled()
    })

    it('no toca uno sin vencer; en el instante exacto de su plazo ya venció, como en «Ya llegó»', async () => {
      const plazo = new Date(Date.now() + HORA)
      const { orderId } = await pagado({ pedido: { pickupDeadlineAt: plazo } })
      expect(await marcar(() => new Date(plazo.getTime() - 1))).toBe(0)
      expect(await marcaDe(orderId)).toBeNull()
      expect(await marcar(() => plazo)).toBe(1)
      expect((await llega(orderId, plazo)).outcome).toBe('VENCIDO_PAGADO')
    })

    it('el cargo sigue CAPTURING al vencer: no se marca hasta que queda CAPTURED con su cuenta pagada', async () => {
      const { orderId } = await vencido({ cargo: 'CAPTURING' })
      expect(await marcar()).toBe(0)
      // A medias (no pasa en una transacción, pero cada condición cuenta por su lado).
      await prisma.onlineOrderCharge.updateMany({ where: { onlineOrder: { orderId } }, data: { status: 'CAPTURED' } })
      expect(await marcar()).toBe(0)
      await prisma.order.update({ where: { id: orderId }, data: { status: 'COMPLETED', paymentStatus: 'PAID', paidAmount: 200 } })
      await prisma.onlineOrderCharge.updateMany({ where: { onlineOrder: { orderId } }, data: { status: 'CAPTURE_FAILED' } })
      expect(await marcar()).toBe(0)
      await prisma.onlineOrderCharge.updateMany({ where: { onlineOrder: { orderId } }, data: { status: 'CAPTURED' } })
      expect(await marcar()).toBe(1)
    })

    it('uno de salida con el mismo estado, el que ya llegó y el ya cerrado no se marcan', async () => {
      const salida = await vencido({ pedido: { salidaDeReservaId: 'reserva-itest', paymentMode: 'PAY_AT_PICKUP' } })
      const llego = await vencido({ pedido: { status: 'ACCEPTED', arrivedAt: hace(HORA) } })
      const cerrado = await vencido({ pedido: { status: 'COMPLETED', completedAt: hace(HORA) } })
      expect(await marcar()).toBe(0)
      for (const { orderId } of [salida, llego, cerrado]) expect(await marcaDe(orderId)).toBeNull()
    })

    it('sólo su sucursal: un alcance vacío no se vuelve «todas»', async () => {
      const { orderId } = await vencido()
      expect(await marcarSinLlegada({ venueId: '' }, () => new Date())).toBe(0)
      expect(await marcaDe(orderId)).toBeNull()
    })

    it('con más de una página, la pasada marca los más viejos y la siguiente sigue', async () => {
      const viejos: string[] = []
      for (let i = 0; i <= SYNC_BATCH_SIZE; i++) {
        viejos.push((await vencido({ pedido: { pickupDeadlineAt: hace(HORA - i * 1_000) } })).orderId)
      }
      expect(await marcar()).toBe(SYNC_BATCH_SIZE)
      expect(await marcaDe(viejos[0])).not.toBeNull()
      expect(await marcaDe(viejos[SYNC_BATCH_SIZE])).toBeNull()
      expect(await marcar()).toBe(1)
    })

    it('si una fila falla, las demás se marcan y la siguiente pasada la retoma', async () => {
      const [a, b] = [await vencido({ pedido: { pickupDeadlineAt: hace(2 * HORA) } }), await vencido()]
      const falla = jest.spyOn(prisma, '$transaction').mockRejectedValueOnce(new Error('la base se cayó'))
      try {
        expect(await marcar()).toBe(1)
      } finally {
        falla.mockRestore()
      }
      expect([await marcaDe(a.orderId), (await marcaDe(b.orderId)) != null]).toEqual([null, true])
      expect(await marcar()).toBe(1)
    })

    it('«Ya llegó» entra justo antes de su hora y la marca se forma detrás: llegó, y no queda marcado', async () => {
      const { orderId } = await vencido()
      const [r, marcados] = await m.cruce(
        () => llega(orderId, hace(2 * 60_000)), // la cajera tocó cuando todavía valía
        () => marcar(),
        ORDEN,
      )
      expect([r.outcome, marcados]).toEqual(['OK', 0])
      expect(await pedidoDe(orderId)).toMatchObject({ status: 'ACCEPTED', noArrivalAt: null })
      expect(await bitacoras(orderId)).toEqual([])
    })
  })

  describe('ya marcado', () => {
    it('ni los folios pagados, ni los cerrados que se saldaron, ni el corte, ni los vencidos lo reviven o lo cierran', async () => {
      const { orderId } = await vencido()
      await marcar()
      const antes = await pedidoDe(orderId)
      const luego = () => new Date(Date.now() + 4 * DIA)
      const scope = { venueId: m.venueId }
      expect([
        await syncPaidFolios(scope, luego),
        await syncPaidClosedFolios(scope, luego),
        await cerrarFoliosDelDiaTerminado(scope, luego),
        await cerrarFallidos(),
        (await leerPedidosVencidos(luego(), null)).filter(v => v.orderId === orderId).length,
      ]).toEqual([0, 0, 0, 0, 0])
      expect(await pedidoDe(orderId)).toEqual(antes)

      // Por qué no se vence: el mismo pedido en `EXPIRED` vuelve a «Por entregar» solo, sin que ella llegara.
      await prisma.onlineOrder.update({ where: { orderId }, data: { status: 'EXPIRED', expiredAt: new Date() } })
      expect(await syncPaidClosedFolios(scope, luego)).toBe(1)
      expect((await pedidoDe(orderId)).status).toBe('ACCEPTED')
    })

    it('el dato que leerá el seguimiento: sigue en espera, pagado, con la hora en que venció sin llegada; y «Ya llegó» dice vencido', async () => {
      const { orderId, folio } = await vencido()
      await marcar()
      const { status, noArrivalAt, arrivedAt, pickupDeadlineAt } = await pedidoDe(orderId)
      expect({ status, arrivedAt }).toEqual({ status: 'AWAITING_ARRIVAL', arrivedAt: null })
      expect(noArrivalAt!.getTime()).toBeGreaterThan(pickupDeadlineAt!.getTime())
      expect(await llega(orderId)).toEqual({ outcome: 'VENCIDO_PAGADO', orderId, folio, pagado: true })
      expect(await marcaDe(orderId)).toEqual(noArrivalAt)
    })
  })

  describe('el caso de dinero', () => {
    const casosDe = (orderId: string) =>
      prisma.moneyAnomaly.findMany({ where: { stripeEventId: llaveDePagadoSinLlegada(orderId), category: CATEGORIA_PAGADO_SIN_LLEGADA } })
    /** Marcado hace `ms`, con su cobro. */
    const marcadoHace = async (ms: number, pedido: Partial<Prisma.OnlineOrderUncheckedCreateWithoutOrderInput> = {}) => {
      const p = await vencido({ pedido: { pickupDeadlineAt: hace(ms + HORA), noArrivalAt: hace(ms), ...pedido } })
      await cobro(p.orderId, 200, { method: 'CREDIT_CARD', source: 'WEB' })
      return p
    }

    it('a los 3 días sin resolver abre UN caso; otra corrida no abre otro, y cerrado a mano no vuelve', async () => {
      const { orderId, folio } = await marcadoHace(3 * DIA + 60_000)
      expect(await abrirCasosDePagadosSinLlegada()).toBeGreaterThanOrEqual(1)
      await abrirCasosDePagadosSinLlegada()
      const [caso, ...otros] = await casosDe(orderId)
      expect(otros).toEqual([])
      expect(caso).toMatchObject({ venueId: m.venueId, owner: 'Avoqado', resolvedAt: null })
      expect(caso.amount?.toFixed(2)).toBe('200.00')
      expect(caso.dueAt).not.toBeNull()
      expect(caso.expectedState).toMatchObject({ venueId: m.venueId, orderId, orderNumber: folio, motivo: expect.any(String) })
      expect(caso.observedState).toMatchObject({
        folio,
        cargo: 'CAPTURED',
        pagado: '200.00',
        causa: expect.stringContaining('sin que nadie registrara su llegada'),
      })

      await prisma.moneyAnomaly.update({ where: { id: caso.id }, data: { resolvedAt: new Date(), resolutionKind: 'EXPLICADO' } })
      await abrirCasosDePagadosSinLlegada()
      expect(await casosDe(orderId)).toHaveLength(1)
    })

    it('antes de los 3 días, o ya resuelto (devuelto, entregado o llegó), ninguno; tampoco uno de salida', async () => {
      const sin = [
        await marcadoHace(3 * DIA - 60_000),
        await marcadoHace(4 * DIA, { refundRequestedAt: hace(DIA), refundedAt: hace(DIA) }),
        await marcadoHace(4 * DIA, { status: 'COMPLETED', completedAt: hace(DIA) }),
        await marcadoHace(4 * DIA, { status: 'ACCEPTED', arrivedAt: hace(DIA) }),
        await marcadoHace(4 * DIA, { salidaDeReservaId: 'reserva-itest' }),
      ]
      await abrirCasosDePagadosSinLlegada()
      for (const { orderId } of sin) expect(await casosDe(orderId)).toEqual([])
    })

    it('una devolución pedida que no terminó no lo esconde: a los 3 días abre su caso', async () => {
      const { orderId } = await marcadoHace(4 * DIA, { refundRequestedAt: hace(3 * DIA) })
      await abrirCasosDePagadosSinLlegada()
      expect(await casosDe(orderId)).toHaveLength(1)
    })

    it('un pagado vencido que la marca todavía no toma (o que apenas va a tomar) no abre caso', async () => {
      const { orderId } = await vencido()
      await abrirCasosDePagadosSinLlegada()
      expect(await casosDe(orderId)).toEqual([])
    })

    describe('venció y nunca se pudo marcar', () => {
      /** Venció hace `ms` y sigue sin marca. */
      const atorado = (ms: number, o: Parameters<typeof pagadoEnEspera>[2] = {}) =>
        vencido({ ...o, pedido: { pickupDeadlineAt: hace(ms), ...o.pedido } })
      const VENCIDO = 3 * DIA + 60_000
      const TODAVIA_NO = 3 * DIA - 60_000
      const PARCIAL = { status: 'PENDING', paymentStatus: 'PARTIAL', paidAmount: 150, remainingBalance: 50 } as const
      /** El cobro sigue sin confirmarse; quizá la cuenta ya tenga algo de otro camino. */
      const enDuda = async (ms: number, otro = 0) => {
        const p = await atorado(ms, { cargo: 'CAPTURING', ...(otro ? { cuenta: { paymentStatus: 'PARTIAL', paidAmount: otro } } : {}) })
        if (otro) await cobro(p.orderId, otro)
        return p
      }
      const incompleto = async (ms: number) => {
        const p = await atorado(ms, { cuenta: PARCIAL })
        await cobro(p.orderId, 150)
        return p
      }
      const sinMarca = async (ms: number, pedido: Partial<Prisma.OnlineOrderUncheckedCreateWithoutOrderInput> = {}) => {
        const p = await atorado(ms, { pedido })
        await cobro(p.orderId, 200, { method: 'CREDIT_CARD', source: 'WEB' })
        return p
      }

      it('el cobro sigue sin confirmarse: un caso por el importe del cargo, y manda revisar Stripe antes de devolver', async () => {
        for (const [otro, pagado] of [
          [0, '0.00'],
          [50, '50.00'],
        ] as const) {
          const { orderId, folio } = await enDuda(VENCIDO, otro)
          await abrirCasosDePagadosSinLlegada()
          await abrirCasosDePagadosSinLlegada()
          const [caso, ...otros] = await casosDe(orderId)
          expect(otros).toEqual([])
          expect(caso.amount?.toFixed(2)).toBe('200.00')
          expect(caso.observedState).toMatchObject({
            folio,
            cargo: 'CAPTURING',
            pagado,
            sinLlegadaDesde: null,
            causa: expect.stringContaining('sigue sin confirmarse'),
          })
          const { motivo } = caso.expectedState as { motivo: string }
          expect(motivo).toContain('Todavía no se sabe si su tarjeta se cobró: revísalo primero en Stripe')
          expect(motivo).not.toContain('El cliente pagó')
          // Cerrado no vuelve a abrirse, aunque la tarjeta termine fallando: el otro dinero se resuelve en este mismo caso.
          if (otro) expect(motivo).toContain(`La cuenta también tiene $${pagado} de otro pago: revísalo y devuélvelo antes de cerrar`)
          else expect(motivo).not.toContain('otro pago')
        }
      })

      it('ya con su caso, se confirma y se marca: no se abre otro', async () => {
        const { orderId } = await enDuda(VENCIDO)
        await abrirCasosDePagadosSinLlegada()
        const antes = await casosDe(orderId)
        expect(antes).toHaveLength(1)
        await expect(
          finishCapture(
            (await pedidoDe(orderId)).charge!.id,
            { piStatus: 'succeeded', amountReceivedCents: 20_000 } as Parameters<typeof finishCapture>[1],
            { staffId: null, estimatedMinutes: 15 },
          ),
        ).resolves.toEqual({ outcome: 'AWAITING_ARRIVAL' })
        expect(await marcar()).toBe(1)
        await prisma.onlineOrder.update({ where: { orderId }, data: { noArrivalAt: hace(VENCIDO) } })
        await abrirCasosDePagadosSinLlegada()
        expect(await casosDe(orderId)).toEqual(antes)
      })

      it('la tarjeta se cobró pero la cuenta no está pagada completa: su caso lo dice, por lo que hay en la cuenta', async () => {
        const { orderId } = await incompleto(VENCIDO)
        expect(await marcar()).toBe(0)
        await abrirCasosDePagadosSinLlegada()
        const [caso] = await casosDe(orderId)
        expect(caso.amount?.toFixed(2)).toBe('150.00')
        expect(caso.observedState).toMatchObject({ cargo: 'CAPTURED', causa: expect.stringContaining('la cuenta no está pagada completa') })
      })

      it('pagado completo cuya marca no se ha podido guardar: también abre su caso y lo dice', async () => {
        const { orderId } = await sinMarca(VENCIDO)
        await abrirCasosDePagadosSinLlegada()
        const [caso] = await casosDe(orderId)
        expect(caso.amount?.toFixed(2)).toBe('200.00')
        expect(caso.observedState).toMatchObject({
          cargo: 'CAPTURED',
          sinLlegadaDesde: null,
          causa: expect.stringContaining('el sistema no ha podido marcarlo'),
        })
        expect((caso.expectedState as { motivo: string }).motivo).toContain('El cliente pagó')
      })

      it('antes de los 3 días, o de salida, ninguno', async () => {
        const deSalida = { pedido: { salidaDeReservaId: 'reserva-itest' } }
        const sin = [
          await enDuda(TODAVIA_NO),
          await incompleto(TODAVIA_NO),
          await sinMarca(TODAVIA_NO),
          await atorado(VENCIDO, { cargo: 'CAPTURING', ...deSalida }),
          await sinMarca(VENCIDO, deSalida.pedido),
        ]
        await abrirCasosDePagadosSinLlegada()
        for (const { orderId } of sin) expect(await casosDe(orderId)).toEqual([])
      })
    })

    it('la cuenta ya se devolvió completa, con propina, y nadie puso `refundedAt`: no pide devolver otra vez; si falta un peso, sí', async () => {
      // Como la guarda hoy `writeRefundInTx`: otra fila COMPLETED, con importe y propina en negativo.
      const devolver = (orderId: string, venta: number, propina: number) =>
        cobro(orderId, -venta, { tipAmount: -propina, type: 'REFUND', method: 'CREDIT_CARD', source: 'WEB' })
      const REEMBOLSADA = { cuenta: { paymentStatus: 'REFUNDED' } } as const
      const conPropina = async (o: Parameters<typeof pagadoEnEspera>[2]) => {
        const p = await vencido({ ...REEMBOLSADA, ...o })
        await cobro(p.orderId, 200, { tipAmount: 20 })
        return p
      }
      const marcado = { pedido: { pickupDeadlineAt: hace(4 * DIA), noArrivalAt: hace(4 * DIA) } }
      const devueltos = [
        await conPropina(marcado),
        await conPropina({ pedido: { pickupDeadlineAt: hace(4 * DIA) } }),
        await conPropina({ cargo: 'CAPTURE_FAILED', cuenta: { paymentStatus: 'PARTIAL', paidAmount: 200 } }),
      ]
      for (const { orderId } of devueltos) await devolver(orderId, 200, 20)
      const falta = await conPropina(marcado)
      await devolver(falta.orderId, 200, 19)
      await abrirCasosDePagadosSinLlegada()
      for (const { orderId } of devueltos) expect(await casosDe(orderId)).toEqual([])
      const [caso] = await casosDe(falta.orderId)
      expect(caso.amount?.toFixed(2)).toBe('1.00')
    })

    it('con tope por corrida: los más viejos primero y lo demás en la siguiente', async () => {
      const ids: string[] = []
      for (let i = 0; i <= PAGADOS_SIN_LLEGADA_POR_CORRIDA; i++) ids.push((await marcadoHace(900 * DIA - i * HORA)).orderId)
      expect(await abrirCasosDePagadosSinLlegada()).toBe(PAGADOS_SIN_LLEGADA_POR_CORRIDA)
      expect(await casosDe(ids[0])).toHaveLength(1)
      expect(await casosDe(ids[PAGADOS_SIN_LLEGADA_POR_CORRIDA])).toEqual([])
      await abrirCasosDePagadosSinLlegada()
      expect(await casosDe(ids[PAGADOS_SIN_LLEGADA_POR_CORRIDA])).toHaveLength(1)
    })

    describe('el cobro con tarjeta falló y su pedido no se pudo cerrar', () => {
      const fallar = async (orderId: string) => failCapture((await pedidoDe(orderId)).charge!.id, { staffId: null })
      const terminal = (orderId: string) =>
        prisma.terminalPaymentRequest.create({
          data: {
            requestId: randomUUID(),
            venueId: m.venueId,
            terminalId: `itest-vence-${m.RUN}`,
            orderId,
            amountCents: 20_000,
            tipCents: 0,
            status: 'SENT',
            expiresAt: new Date(Date.now() + 5 * 60_000),
          },
        })

      it('con un cobro de terminal en duda se espera; cuando ése falla (sin dinero de nadie), la siguiente pasada cierra el pedido', async () => {
        const { orderId } = await vencido({ cargo: 'CAPTURING' })
        const { id } = await terminal(orderId)
        await expect(fallar(orderId)).resolves.toMatchObject({ outcome: 'HAS_PAYMENTS' })
        expect(await pedidoDe(orderId)).toMatchObject({ status: 'AWAITING_ARRIVAL', charge: { status: 'CAPTURE_FAILED' } })
        expect(await cerrarFallidos()).toBe(0) // la terminal todavía puede cobrarlo
        expect((await pedidoDe(orderId)).status).toBe('AWAITING_ARRIVAL')
        await abrirCasosDePagadosSinLlegada()
        expect(await casosDe(orderId)).toEqual([]) // vencido, pero sin un peso todavía

        await prisma.terminalPaymentRequest.update({ where: { id }, data: { status: 'FAILED', failureCode: 'TPV_NEVER_RECEIVED' } })
        expect(await cerrarFallidos()).toBe(1)
        expect(await pedidoDe(orderId)).toMatchObject({ status: 'REJECTED', rejectReason: 'PAYMENT_FAILED', noArrivalAt: null })
        expect(await cuentaDe(orderId)).toMatchObject({ status: 'CANCELLED', paymentStatus: 'PENDING' })
        expect(await cerrarFallidos()).toBe(0)
        await abrirCasosDePagadosSinLlegada()
        expect(await casosDe(orderId)).toEqual([])
      })

      it('con dinero de otro camino no se cierra ni se marca: al vencer abre su caso, sin esperar los 3 días', async () => {
        const { orderId, folio } = await pagado({ cargo: 'CAPTURING' })
        await cobro(orderId, 150, { tipAmount: 10 }) // en la terminal, con propina: también es dinero de ella
        await prisma.order.update({ where: { id: orderId }, data: { paymentStatus: 'PARTIAL', paidAmount: 150, remainingBalance: 50 } })
        await expect(fallar(orderId)).resolves.toMatchObject({ outcome: 'HAS_PAYMENTS' })
        expect(await cerrarFallidos()).toBe(0)
        await abrirCasosDePagadosSinLlegada()
        expect(await casosDe(orderId)).toEqual([]) // todavía vale: ella puede llegar

        await prisma.onlineOrder.update({ where: { orderId }, data: { pickupDeadlineAt: hace(60_000) } })
        expect(await marcar()).toBe(0)
        await abrirCasosDePagadosSinLlegada()
        await abrirCasosDePagadosSinLlegada()
        const [caso, ...otros] = await casosDe(orderId)
        expect(otros).toEqual([])
        expect(caso.amount?.toFixed(2)).toBe('160.00')
        expect(caso.observedState).toMatchObject({
          folio,
          cargo: 'CAPTURE_FAILED',
          pagado: '160.00',
          causa: expect.stringContaining('dinero de otro camino'),
        })
        expect((await pedidoDe(orderId)).status).toBe('AWAITING_ARRIVAL')
      })

      it('la cuenta quedó pagada completa por otro camino con la tarjeta fallida: también abre su caso', async () => {
        const { orderId } = await vencido({
          cargo: 'CAPTURE_FAILED',
          cuenta: { status: 'COMPLETED', paymentStatus: 'PAID', paidAmount: 200, remainingBalance: 0 },
        })
        await cobro(orderId, 200)
        expect([await cerrarFallidos(), await marcar()]).toEqual([0, 0])
        await abrirCasosDePagadosSinLlegada()
        expect(await casosDe(orderId)).toHaveLength(1)
      })

      it('una página llena de los que tienen dinero no tapa al que sí se puede cerrar', async () => {
        const conDinero = { cargo: 'CAPTURE_FAILED', cuenta: { paymentStatus: 'PARTIAL', paidAmount: 50 } } as const
        for (let i = 0; i < SYNC_BATCH_SIZE; i++) await vencido({ ...conDinero, pedido: { pickupDeadlineAt: hace(HORA + i) } })
        const { orderId } = await pagado({ cargo: 'CAPTURE_FAILED' })
        expect(await cerrarFallidos()).toBe(1)
        expect((await pedidoDe(orderId)).status).toBe('REJECTED')
      })

      it('mientras el banco confirma no hay caso, y el fallido de salida, el vigente y el cobrado no se cierran', async () => {
        const confirmando = await vencido({ cargo: 'CAPTURING', cuenta: { paymentStatus: 'PARTIAL', paidAmount: 50 } })
        const salida = await vencido({ cargo: 'CAPTURE_FAILED', pedido: { salidaDeReservaId: 'reserva-itest' } })
        const cobrado = await pagado()
        // El banco ya cobró, aunque la cuenta no lo dijera: jamás se rechaza (no pasa: van en la misma transacción).
        const aMedias = await pagado({ cuenta: { status: 'PENDING', paymentStatus: 'PENDING', paidAmount: 0 } })
        expect(await cerrarFallidos()).toBe(0)
        await abrirCasosDePagadosSinLlegada()
        for (const { orderId } of [confirmando, salida, cobrado, aMedias]) {
          expect(await casosDe(orderId)).toEqual([])
          expect((await pedidoDe(orderId)).status).toBe('AWAITING_ARRIVAL')
        }
      })
    })
  })

  describe('llegó, y nadie tocó «Entregado»', () => {
    const LEIDO = '«Llegó · nadie marcó Entregado»'
    /** El último corte del día del negocio (04:00 en su zona). */
    const ultimoCorte = () => fromZonedTime(`${formatInTimeZone(hace(4 * HORA), TZ, 'yyyy-MM-dd')}T04:00:00.000`, TZ)
    /** Llegó ayer, un minuto antes del corte, y el corte lo cerró. */
    const cerradoPorElCorte = async (arrivedAt: Date | null = new Date(ultimoCorte().getTime() - 60_000)) => {
      const acceptedAt = new Date(ultimoCorte().getTime() - 60_000)
      const p = await pagado({ hace: 30, pedido: { status: 'ACCEPTED', acceptedAt, arrivedAt } })
      expect(await cerrarFoliosDelDiaTerminado({ venueId: m.venueId }, () => new Date())).toBe(1)
      return p
    }

    it('el corte lo cierra como hoy, y se lee «Llegó · nadie marcó Entregado», no «No lo recogió»', async () => {
      const { orderId } = await cerradoPorElCorte()
      const pedido = await pedidoDe(orderId)
      expect(pedido).toMatchObject({ status: 'COMPLETED', notPickedUpAt: expect.any(Date), noArrivalAt: null })

      const r = await markOnlineOrderDelivered({ venueId: m.venueId, orderId, staffId: m.cajeraA })
      const marcas = { notPickedUpAt: pedido.notPickedUpAt!.toISOString(), arrivedAt: pedido.arrivedAt!.toISOString() }
      expect(r).toEqual({ outcome: 'STALE', status: 'COMPLETED', ...marcas })
      expect(mensajeNoSeEntrega(marcas)).toContain(LEIDO)
      expect(mensajeNoSeEntrega(marcas)).not.toContain('No lo recogió')
      const vista = (await getInboxOrder({ venueId: m.venueId, orderId }))!
      expect(vista).toMatchObject(marcas)
      expect(mensajeNoSeEntrega(vista)).toContain(LEIDO)
    })

    it('uno que se abrió desde la caja (nunca esperó llegada) sigue diciendo «No lo recogió»', async () => {
      const { orderId } = await cerradoPorElCorte(null)
      const vista = (await getInboxOrder({ venueId: m.venueId, orderId }))!
      expect(vista).toMatchObject({ notPickedUpAt: expect.any(String), arrivedAt: null })
      expect(mensajeNoSeEntrega(vista)).toContain('«No lo recogió»')
    })

    it('llegó con la impresora apagada y cerró el corte: su papel sale al volver la impresora dentro de 2 h', async () => {
      const { orderId } = await cerradoPorElCorte()
      const cierre = (await pedidoDe(orderId)).notPickedUpAt!.getTime()
      const enLaLista = (ms: number) =>
        prisma.onlineOrder.count({ where: { ...comandasPorImprimirWhere(m.venueId, new Date(cierre + ms)), orderId } })
      expect([await enLaLista(NO_LO_RECOGIO_PAPEL_MS - 60_000), await enLaLista(NO_LO_RECOGIO_PAPEL_MS + 60_000)]).toEqual([1, 0])
      expect(await claimOnlineOrderPrint(m.venueId, orderId, 'caja-itest')).toEqual({ claimed: true })
    })
  })
})
