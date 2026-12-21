/**
 * Integración (base REAL desechable) — Shake al salir de clase (hz:a5bfc2b4:D1), Tarea 5: `ajustarSalidas`, el único que da por terminado
 * un pedido de salida sin pagar, siempre con la clase de HOY. Los cobros y las devoluciones son los reales de la caja; los cruces se
 * FUERZAN y se comprueban en Postgres (`cruzar`).
 *
 * El reloj: las clases son de MAÑANA (`a('08:00')`, salen a las 9:00) y la barra cierra a las 21:00.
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
jest.mock('@/services/kds/kitchenTicketAuthoring.service', () => ({
  ...jest.requireActual('@/services/kds/kitchenTicketAuthoring.service'),
  armarComandasTrasCommit: jest.fn(async () => undefined),
}))
jest.mock('@/services/superadmin/platformSettings.service', () => ({
  ...jest.requireActual('@/services/superadmin/platformSettings.service'),
  getVatRateBps: jest.fn(async () => 1600),
}))
// La bitácora que se escribe sin esperarla no llega tarde a la limpieza; la que va dentro de una transacción es la real.
jest.mock('@/services/dashboard/activity-log.service', () => ({
  ...jest.requireActual('@/services/dashboard/activity-log.service'),
  logAction: jest.fn(async () => undefined),
}))

import { randomUUID } from 'node:crypto'
import type { Prisma, StaffRole } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import logger from '@/config/logger'
import { OnlineOrderAcceptanceExpiryJob } from '@/jobs/online-order-acceptance-expiry.job'
import { logAction } from '@/services/dashboard/activity-log.service'
import { cancelClassSession } from '@/services/dashboard/classSession.dashboard.service'
import { issueRefund } from '@/services/dashboard/refund.dashboard.service'
import { payCashOrder } from '@/services/mobile/order.mobile.service'
import { processIntents } from '@/services/mobile/sync.mobile.service'
import * as candados from '@/services/online-ordering/alLlegar/tomarGuardado'
import { yaLlego } from '@/services/online-ordering/alLlegar/yaLlego.service'
import { listFolios, syncPaidClosedFolios } from '@/services/online-ordering/folios.service'
import { notifyOrderEvent } from '@/services/online-ordering/notifications.service'
import * as orderNumber from '@/services/online-ordering/orderNumber'
import { createOnlineOrder, pickOrderNumber } from '@/services/online-ordering/order.service'
import { ajustarSalidas } from '@/services/online-ordering/salida/ajustarSalidas'
import { pedidoVivoDeLaSalida, piezasEnLaVentana } from '@/services/online-ordering/salida/lugarEnLaBarra'
import { ofertaPublicaDeSalida } from '@/services/online-ordering/salida/oferta'
import { cancelOnlineOrderByStaff } from '@/services/online-ordering/transitions.service'
import type { ReadCandidates } from '@/services/online-ordering/types'
import { aTiempo, aparcarLaSiguienteTransaccion, cruzar, enEspera } from '@tests/__helpers__/candadosDePostgres'
import { ADMITE_SALIDAS, H, a, abierta, mundoDeSalida } from './salida.mundo'

jest.setTimeout(120_000)

describe('Shake al salir: ajustarSalidas (integración, base real)', () => {
  const m = mundoDeSalida({ clave: 'ajustar' })
  const { clase, reserva, mover } = m
  let shake: string
  let ana: Awaited<ReturnType<typeof m.conTelefono>>
  type Sesion = Awaited<ReturnType<typeof clase>>

  /** El techo con que nace un pedido para la salida de las 9:00. */
  const TECHO = new Date(a('09:00').getTime() + 72 * H)
  /** Un pedido para la salida de esa clase (de 8:00 a 9:00 si no se da otra). */
  const pedido = async (sesion?: Sesion, valeHasta = TECHO) => {
    const r = await reserva(sesion ?? (await clase(a('08:00'))), { customerId: ana.id })
    return m.apuntar(r.id, { items: [{ productId: shake, quantity: 1 }], customerId: ana.id, telefono: ana.telefono, valeHasta })
  }
  /** Lo mismo, ya folio: llegó a las 7:55 y su plazo son las 9:30. */
  const folio = async (sesion?: Sesion) => {
    const g = await pedido(sesion)
    const r = await yaLlego({ venueId: m.venueId, guardadoId: g.id, staffId: m.staffId!, now: a('07:55') })
    return { orderId: r.orderId!, g }
  }
  const cobrar = (orderId: string, centavos = 10_000) =>
    payCashOrder(m.venueId, orderId, { amount: centavos, tip: 0, staffId: m.staffId!, idempotencyKey: randomUUID() })
  const cancelar = (s: Sesion) => cancelClassSession(m.venueId, s.id)
  /** Lo que una pasada puede cambiar de los pedidos de ESTE negocio: cerrarlos o mover su plazo. */
  const huellas = async () => {
    const { venueId } = m
    const guardados = await prisma.onlineOrderGuardado.findMany({ where: { venueId }, take: 500 })
    const folios = await prisma.onlineOrder.findMany({ where: { venueId }, take: 500 })
    return new Map([
      ...guardados.map(g => [g.id, `${g.status === 'CANCELADO'} ${g.valeHasta.toISOString()}`] as const),
      ...folios.map(f => [f.id, `${f.status === 'EXPIRED'} ${f.acceptDeadlineAt.toISOString()}`] as const),
    ])
  }
  /** Una pasada; devuelve cuántos cambió de los de este negocio (recorre todos: los restos de otra suite no cuentan aquí). */
  const pasada = async (hora: string | Date, leer?: ReadCandidates) => {
    const antes = await huellas()
    await ajustarSalidas(() => (typeof hora === 'string' ? a(hora) : hora), leer)
    const despues = await huellas()
    return [...antes].filter(([id, huella]) => despues.get(id) !== huella).length
  }
  const guardadoDe = (id: string) => prisma.onlineOrderGuardado.findUniqueOrThrow({ where: { id } })
  const folioDe = (orderId: string) =>
    prisma.onlineOrder.findUniqueOrThrow({ where: { orderId }, include: { order: { include: { payments: true } } } })
  const enLaCaja = async (hora: string) => {
    const l = await listFolios({ venueId: m.venueId, alLlegar: {}, now: a(hora) })
    return { vivos: l.alLlegar!.filter(g => !g.desenlace).map(g => g.guardadoId), porPagar: l.toPay.map(o => o.orderId) }
  }
  /** Lo que pasa justo después de leer la página que trae a ese guardado, o al folio de esa cuenta, y antes de tocarla. */
  const trasLeer = (id: string, cambio: () => Promise<unknown>): ReadCandidates => {
    return async read => {
      const leido = await read()
      if (filasDe(leido).some(f => f.id === id || f.orderId === id)) await cambio()
      return leido
    }
  }
  const filasDe = (leido: unknown) => (leido as { filas: Array<{ id: string; orderId?: string; venueId: string }> }).filas
  const bitacora = (g: { id: string }) =>
    prisma.activityLog.findMany({
      where: { venueId: m.venueId, entityId: g.id },
      select: { action: true, entity: true, staffId: true, data: true },
      take: 5,
    })
  const cierre = (g: { folio: string }, motivo: string) => ({
    action: 'ONLINE_ORDER_CANCELLED_CLASS',
    entity: 'OnlineOrderGuardado',
    staffId: null,
    data: { folio: g.folio, motivo },
  })

  beforeAll(async () => {
    await m.ponerTienda()
    shake = await m.bebida('Shakes')
    ana = await m.conTelefono()
    // La devolución en efectivo sale del cajón: pide un turno abierto.
    await prisma.shift.create({ data: { venueId: m.venueId, staffId: m.staffId!, startTime: new Date(), status: 'OPEN', startingCash: 0 } })
  })
  beforeEach(async () => {
    jest.clearAllMocks()
    await m.ajustar(ADMITE_SALIDAS)
    await prisma.onlineOrderGuardado.deleteMany({ where: { venueId: m.venueId } })
    await prisma.onlineOrder.deleteMany({ where: { venueId: m.venueId, status: 'PENDING_ACCEPTANCE' } })
  })

  afterEach(() => jest.restoreAllMocks()) // sólo los espías; los dobles del archivo siguen

  describe('lo que nadie ha pagado ni abierto', () => {
    it('🔴 cancelan la clase → CANCELADO de inmediato, aunque falte un día, con su bitácora, y sale de la lista', async () => {
      const [cancelada, deOtroDia] = [await clase(a('08:00')), await clase(a('08:00', 1))]
      const cerrados = [await pedido(cancelada), await pedido(deOtroDia)]
      const sigue = await pedido()
      for (const s of [cancelada, deOtroDia]) await cancelar(s)
      expect((await enLaCaja('06:00')).vivos.sort()).toEqual([...cerrados, sigue].map(g => g.id).sort())

      expect(await pasada('06:00')).toBe(2)
      for (const g of cerrados) {
        expect(await guardadoDe(g.id)).toMatchObject({ status: 'CANCELADO', cerradoAt: a('06:00'), desenlaceDeCierre: null, orderId: null })
        expect(await bitacora(g)).toEqual([cierre(g, 'SIN_CLASE')])
      }
      expect((await enLaCaja('06:01')).vivos).toEqual([sigue.id])
      expect(await yaLlego({ venueId: m.venueId, guardadoId: cerrados[0].id, staffId: m.staffId!, now: a('07:35') })).toEqual({
        outcome: 'CANCELADO',
        folio: cerrados[0].folio,
      })
    })

    describe('la clase sigue, pero la barra no alcanza a esa hora', () => {
      /** Un horario mal guardado: a la hora de la clase de las 8:00 la barra está cerrada. */
      const SIN_ESA_HORA = { hours: abierta('10:00', '21:00') }

      it('🔴 el dueño guarda un horario sin esa hora y lo corrige 5 minutos después → sigue vivo y nada se escribió', async () => {
        const g = await pedido()
        await m.ajustar(SIN_ESA_HORA)
        for (const hora of ['06:00', '06:01', '06:05']) expect(await pasada(hora)).toBe(0)
        await m.ajustar(ADMITE_SALIDAS)
        for (const hora of ['06:06', '07:30', '20:59']) expect(await pasada(hora)).toBe(0)
        expect(await guardadoDe(g.id)).toEqual(g)
      })

      it('🔴 no lo corrige → CANCELADO desde 60 min antes de empezar, no antes; si faltan menos o ya empezó, de inmediato', async () => {
        const [temprano, yaEmpezo] = [await pedido(), await pedido(await clase(a('06:30')))]
        await m.ajustar(SIN_ESA_HORA)
        expect(await pasada('06:59')).toBe(1)
        expect(await guardadoDe(yaEmpezo.id)).toMatchObject({ status: 'CANCELADO', cerradoAt: a('06:59') })
        expect(await guardadoDe(temprano.id)).toEqual(temprano)
        expect(await pasada('07:00')).toBe(1)
        expect(await guardadoDe(temprano.id)).toMatchObject({ status: 'CANCELADO', cerradoAt: a('07:00') })
        expect(await bitacora(temprano)).toEqual([cierre(temprano, 'SIN_BARRA')])
      })

      it('🔴 el estudio la mueve a una hora sin barra y la regresa → sigue vivo', async () => {
        const sesion = await clase(a('08:00'))
        const g = await pedido(sesion)
        await mover(sesion, a('20:15'))
        expect(await pasada('07:30')).toBe(0)
        await mover({ ...sesion, startsAt: a('20:15'), endsAt: a('21:15') }, a('08:00'))
        expect(await pasada('07:31')).toBe(0)
        expect(await guardadoDe(g.id)).toEqual(g)
      })

      it('mientras espera, su techo no lo vence: con menos de 48 h también se alarga', async () => {
        const g = await pedido(await clase(a('08:00', 1)), new Date(a('06:00').getTime() + 48 * H - 1))
        await m.ajustar(SIN_ESA_HORA)
        expect(await pasada('06:00')).toBe(1)
        expect(await guardadoDe(g.id)).toMatchObject({ status: 'GUARDADO', valeHasta: new Date(a('09:00', 1).getTime() + 72 * H) })
      })

      it('lo corrige entre leer y tocar → no se cancela', async () => {
        const g = await pedido()
        await m.ajustar(SIN_ESA_HORA)
        const corrige = trasLeer(g.id, () => m.ajustar(ADMITE_SALIDAS))
        expect(await pasada('07:30', corrige)).toBe(0)
        expect(await guardadoDe(g.id)).toEqual(g)
      })
    })

    it('🔴 cerró la barra ese día → VENCIDO en la siguiente pasada; su código queda libre y nunca hay dos vivos con él; no revive', async () => {
      const sesion = await clase(a('08:00'))
      const g = await pedido(sesion)
      const codigos = jest.spyOn(orderNumber, 'generateOrderNumber')
      const elegir = (hora: string) => {
        codigos.mockReturnValueOnce(g.folio).mockReturnValue('WLIBR')
        return pickOrderNumber(prisma, m.venueId, a(hora))
      }
      expect(await pasada('20:59')).toBe(0)
      expect(await elegir('20:59')).toBe('WLIBR')
      codigos.mockReset()

      expect(await pasada('21:00')).toBe(1)
      expect(await guardadoDe(g.id)).toMatchObject({ status: 'GUARDADO', valeHasta: a('21:00'), cerradoAt: null })
      expect(await elegir('21:01')).toBe(g.folio)
      codigos.mockRestore()

      await mover(sesion, a('08:00', 1))
      expect(await pasada('21:02')).toBe(0)
      expect((await enLaCaja('21:02')).vivos).toEqual([])
      expect(await yaLlego({ venueId: m.venueId, guardadoId: g.id, staffId: m.staffId!, now: a('21:03') })).toMatchObject({
        outcome: 'VENCIDO',
      })
    })

    it('al techo le quedan menos de 48 h y la clase sigue → se alarga a 72 h de la salida de hoy, una vez; con 48 h o más, no', async () => {
      const lejos = await pedido(await clase(a('08:00', 1)), new Date(a('07:00').getTime() + 48 * H - 1))
      const alcanza = await pedido(await clase(a('08:00', 1)), new Date(a('07:00').getTime() + 48 * H))
      expect(await pasada('07:00')).toBe(1)
      expect((await guardadoDe(lejos.id)).valeHasta).toEqual(new Date(a('09:00', 1).getTime() + 72 * H))
      expect((await guardadoDe(alcanza.id)).valeHasta).toEqual(alcanza.valeHasta)
      expect(await pasada('07:00')).toBe(0)
    })

    it('un guardado normal nunca lo toca, ni vencido', async () => {
      const normal = await m.apuntar(null, { valeHasta: a('10:00') })
      expect([await pasada('09:00'), await pasada('11:00')]).toEqual([0, 0])
      expect(await guardadoDe(normal.id)).toEqual(normal)
    })
  })

  describe('el folio que ya abrió la caja', () => {
    it('🔴 el plazo sale de la misma llegada: diez pasadas no lo alargan; a las 9:20 se cobra', async () => {
      const { orderId } = await folio()
      const antes = await folioDe(orderId)
      expect(antes.acceptDeadlineAt).toEqual(a('09:30'))
      for (let i = 0; i < 10; i++) expect(await pasada(new Date(a('08:00').getTime() + i * 8 * 60_000))).toBe(0)
      expect((await folioDe(orderId)).updatedAt).toEqual(antes.updatedAt)
      await cobrar(orderId)
      expect((await enLaCaja('09:20')).porPagar).toEqual([])
      expect(await folioDe(orderId)).toMatchObject({ status: 'ACCEPTED', order: { paymentStatus: 'PAID' } })
    })

    it('nadie lo pagó: a las 9:29 vive; a las 9:30, VENCIDO sin cuenta abierta, con los avisos de siempre', async () => {
      const { orderId } = await folio()
      expect(await pasada('09:29')).toBe(0)
      expect(await pasada('09:30')).toBe(1)
      expect(await folioDe(orderId)).toMatchObject({ status: 'EXPIRED', expiredAt: a('09:30'), order: { status: 'CANCELLED' } })
      expect(notifyOrderEvent).toHaveBeenCalledWith(orderId, 'EXPIRED')
      expect(logAction).toHaveBeenCalledWith(expect.objectContaining({ action: 'ONLINE_ORDER_EXPIRED', venueId: m.venueId }))
    })

    it('la clase cambia de hora → el plazo la sigue, y al regresarla vuelve al de antes', async () => {
      const sesion = await clase(a('08:00'))
      const { orderId } = await folio(sesion)
      await mover(sesion, a('18:00'))
      expect([await pasada('12:00'), await pasada('12:01')]).toEqual([1, 0])
      expect(await folioDe(orderId)).toMatchObject({ status: 'PENDING_ACCEPTANCE', acceptDeadlineAt: a('19:30') })
      await mover({ ...sesion, startsAt: a('18:00'), endsAt: a('19:00') }, a('08:00'))
      expect(await pasada('08:10')).toBe(1)
      expect(await folioDe(orderId)).toMatchObject({ status: 'PENDING_ACCEPTANCE', acceptDeadlineAt: a('09:30') })
    })

    it('el trabajo entero: a las 12:00 vence el folio normal y deja vivo el de la clase que se movió a las 18:00', async () => {
      const sesion = await clase(a('08:00'))
      const { orderId } = await folio(sesion)
      const g = await m.apuntar(null, { items: [{ productId: shake, quantity: 1 }], customerId: ana.id, telefono: ana.telefono })
      const normal = await yaLlego({ venueId: m.venueId, guardadoId: g.id, staffId: m.staffId!, now: a('07:55') })
      await mover(sesion, a('18:00'))
      const cron = { start: jest.fn(), stop: jest.fn() } as never
      await new OnlineOrderAcceptanceExpiryJob({ cron, now: () => a('12:00') }).checkNow()
      expect(await folioDe(orderId)).toMatchObject({ status: 'PENDING_ACCEPTANCE', acceptDeadlineAt: a('19:30') })
      expect((await folioDe(normal.orderId!)).status).toBe('EXPIRED')
    })

    it('🔴 cancelan la clase: llegó hace 5 min → vivo y se cobra; llegó hace 31 → VENCIDO, sin cuenta abierta', async () => {
      const [una, otra] = [await clase(a('08:00')), await clase(a('08:00'))]
      const [vivo, tarde] = [await folio(una), await folio(otra)]
      await cancelar(una)
      expect(await pasada('08:00')).toBe(1)
      expect(await folioDe(vivo.orderId)).toMatchObject({ status: 'PENDING_ACCEPTANCE', acceptDeadlineAt: a('08:25') })
      await cobrar(vivo.orderId)

      await cancelar(otra)
      expect(await pasada('08:26')).toBe(1)
      expect(await folioDe(tarde.orderId)).toMatchObject({
        status: 'EXPIRED',
        acceptDeadlineAt: a('08:25'),
        order: { status: 'CANCELLED', payments: [] },
      })
      expect(await folioDe(vivo.orderId)).toMatchObject({
        order: { paymentStatus: 'PAID', status: expect.not.stringMatching('CANCELLED') },
      })
    })

    it('🔴 con un abono, o con una tarjeta cobrándose → intacto; devuelto el abono completo → vence en ese mismo plazo', async () => {
      const sesiones = [await clase(a('08:00')), await clase(a('08:00')), await clase(a('08:00'))]
      const [abono, devuelto, enCurso] = [await folio(sesiones[0]), await folio(sesiones[1]), await folio(sesiones[2])]
      await cobrar(abono.orderId, 5_000)
      const { paymentId } = await cobrar(devuelto.orderId, 5_000)
      await issueRefund({ venueId: m.venueId, paymentId, amount: 5_000, reason: 'RETURNED_GOODS', staffId: m.staffId! })
      await prisma.terminalPaymentRequest.create({
        data: {
          requestId: randomUUID(),
          venueId: m.venueId,
          terminalId: `salida-${m.RUN}`,
          status: 'SENT',
          amountCents: 10_000,
          orderId: enCurso.orderId,
          expiresAt: a('10:00'),
        },
      })
      for (const s of sesiones) await cancelar(s)
      const antes = [await folioDe(abono.orderId), await folioDe(enCurso.orderId)]
      expect(await pasada('08:24')).toBe(1) // el devuelto recorre su plazo
      expect(await pasada('08:25')).toBe(1)
      // Como hoy en un folio normal (R44): vence sin cancelar su cuenta, que queda como la dejó la devolución.
      expect(await folioDe(devuelto.orderId)).toMatchObject({
        status: 'EXPIRED',
        order: { status: 'PENDING', paymentStatus: 'PARTIAL' },
      })
      expect([await folioDe(abono.orderId), await folioDe(enCurso.orderId)]).toEqual(antes)
      expect((await enLaCaja('08:26')).porPagar.sort()).toEqual([abono.orderId, enCurso.orderId].sort())
    })

    describe('ya cerrado, y ella quiere pedir otro para la misma salida (las 19:00)', () => {
      /** Como la tienda: lo que se le ofrece a ella a esa hora, y pedir una pieza. */
      const oferta = (codigo: string, hora: string) =>
        ofertaPublicaDeSalida({ venueId: m.venueId, codigo, customerId: ana.id, now: a(hora) })
      const pedir = (salidaCodigo: string, hora: string, dias = 0) =>
        createOnlineOrder(
          {
            venueId: m.venueId,
            idempotencyKey: randomUUID(),
            items: [{ productId: shake, quantity: 1 }],
            paymentMode: 'PAY_AT_PICKUP',
            expectedTotal: '100.00',
            customer: { name: 'Clienta ITEST' },
            customerId: ana.id,
            verifiedPhone: ana.telefono,
            modalidad: 'AL_LLEGAR',
            salidaCodigo,
            salidaVista: a('19:00', dias).toISOString(),
            now: a(hora, dias),
          } as any,
          { assertCanCreate: async () => {} },
        ) as Promise<{ trackingToken: string; orderNumber: string }>
      const piezas = (now: Date) => piezasEnLaVentana(prisma, { venueId: m.venueId, salida: a('19:00'), now })
      /** Pidió a las 6:00 y llegó a las 7:55: su plazo son las 19:30, o las 8:25 si la barra no alcanza a las 19:00. */
      const deLaTarde = async () => {
        const sesion = await clase(a('18:00'))
        const r = await reserva(sesion, { customerId: ana.id })
        const { trackingToken, orderNumber: folio } = await pedir(r.confirmationCode, '06:00')
        const g = await prisma.onlineOrderGuardado.findUniqueOrThrow({ where: { trackingToken } })
        const { orderId } = await yaLlego({ venueId: m.venueId, guardadoId: g.id, staffId: m.staffId!, now: a('07:55') })
        return { r, sesion, orderId: orderId!, pedido: { trackingToken, folio } }
      }
      const abonoDevuelto = async (orderId: string) => {
        const { paymentId } = await cobrar(orderId, 5_000)
        await issueRefund({ venueId: m.venueId, paymentId, amount: 5_000, reason: 'RETURNED_GOODS', staffId: m.staffId! })
      }
      /** El dueño guarda un horario que no llega a las 19:00, el trabajo vence el folio y luego lo corrige. */
      const venceYLoCorrigen = async () => {
        await m.ajustar({ hours: abierta('07:00', '12:00') })
        expect(await pasada('08:25')).toBe(1)
        await m.ajustar(ADMITE_SALIDAS)
      }

      it('🔴 con su abono devuelto, la cuenta sigue abierta → es SU pedido y ocupa su lugar; la caja lo cobra, revive y sigue siendo uno', async () => {
        const { r, orderId, pedido } = await deLaTarde()
        await abonoDevuelto(orderId)
        await venceYLoCorrigen()
        expect(await folioDe(orderId)).toMatchObject({ status: 'EXPIRED', order: { status: 'PENDING', paymentStatus: 'PARTIAL' } })

        const sigueSiendoUno = async (hora: string) => {
          expect(await oferta(r.confirmationCode, hora)).toEqual({ permitido: false, motivo: 'YA_PEDISTE', pedido })
          await expect(pedir(r.confirmationCode, hora)).rejects.toMatchObject({ code: 'SALIDA_YA_PEDISTE', details: pedido })
          expect(await piezas(a(hora))).toBe(1)
          expect(await prisma.onlineOrderGuardado.count({ where: { venueId: m.venueId } })).toBe(1)
        }
        await sigueSiendoUno('08:30')
        await cobrar(orderId)
        await sigueSiendoUno('08:31')
        await enLaCaja('08:32')
        expect(await folioDe(orderId)).toMatchObject({ status: 'ACCEPTED', order: { paymentStatus: 'PAID' } })
        await sigueSiendoUno('08:33')
      })

      it.each<[string, (orderId: string) => Promise<unknown>]>([
        ['venció sin un peso', venceYLoCorrigen],
        [
          'la caja lo canceló con «Cancelar folio»',
          orderId => cancelOnlineOrderByStaff({ venueId: m.venueId, orderId, staffId: m.staffId!, now: a('08:25') }),
        ],
      ])('%s: su cuenta quedó anulada → lugar libre, y pide otro', async (_caso, cerrar) => {
        const { r, orderId } = await deLaTarde()
        await cerrar(orderId)
        expect(await folioDe(orderId)).toMatchObject({ status: expect.stringMatching(/EXPIRED|CANCELLED/), order: { status: 'CANCELLED' } })
        expect(await piezas(a('08:30'))).toBe(0)
        expect(await oferta(r.confirmationCode, '08:30')).toMatchObject({ permitido: true, libres: 6 })
        const otro = await pedir(r.confirmationCode, '08:30')
        expect(await oferta(r.confirmationCode, '08:31')).toMatchObject({ pedido: { folio: otro.orderNumber } })
        expect(await piezas(a('08:31'))).toBe(1)
      })

      it('cuenta mientras el barrido lo puede revivir: a los 7 días sin moverse todavía; un instante después, ni revive ni ocupa', async () => {
        const { r, orderId, pedido } = await deLaTarde()
        await abonoDevuelto(orderId)
        await venceYLoCorrigen()
        await cobrar(orderId)
        const limite = new Date((await folioDe(orderId)).updatedAt.getTime() + 7 * 24 * H)
        const alas = async (now: Date) => ({
          piezas: await piezas(now),
          suyo: await pedidoVivoDeLaSalida(prisma, { venueId: m.venueId, reservaDeHoyId: r.id, customerId: ana.id, now }),
          revividos: await syncPaidClosedFolios({ venueId: m.venueId }, () => now),
        })
        expect(await alas(new Date(limite.getTime() + 1))).toEqual({ piezas: 0, suyo: null, revividos: 0 })
        expect(await alas(limite)).toEqual({ piezas: 1, suyo: pedido, revividos: 1 })
      })

      describe('🔴 su cobro llega tarde, cuando ella ya pidió otro (Codex r2): los dos siguen y los gerentes saben cuáles son', () => {
        type DeLaTarde = Awaited<ReturnType<typeof deLaTarde>>
        const NUEVO = 'Dos pedidos para la misma salida'
        const DE_SIEMPRE = 'Se cobró un pedido en línea cancelado'
        let gerentes: string[] = []
        let deBaja = ''
        let seq = 0

        beforeAll(async () => {
          const persona = async (role: StaffRole, active = true) =>
            (
              await prisma.staff.create({
                data: {
                  email: `${role.toLowerCase()}-salida-${m.RUN}@test.com`,
                  firstName: 'Gerencia',
                  lastName: 'ITEST',
                  venues: { create: { venueId: m.venueId, role, active } },
                },
                select: { id: true },
              })
            ).id
          gerentes = [await persona('MANAGER'), await persona('OWNER')].sort()
          deBaja = await persona('ADMIN', false)
        })
        // Con ellos se van sus avisos (en cascada).
        afterAll(() => prisma.staff.deleteMany({ where: { id: { in: [...gerentes, deBaja].filter(Boolean) } } }))

        /** El barrido de folios cerrados, sólo de esa cuenta: cuántos revivió. */
        const barrer = (orderId: string, dias = 0) => syncPaidClosedFolios({ venueId: m.venueId, orderId }, () => a('08:35', dias))
        const cancelaLaOtraCaja = async (orderId: string) =>
          expect(await cancelOnlineOrderByStaff({ venueId: m.venueId, orderId, staffId: m.staffId!, now: a('08:25') })).toMatchObject({
            outcome: 'OK',
          })
        /** La cola de la caja que lo cobró sin red, antes de que la otra lo cancelara: el efectivo sube ahora. */
        const subeElEfectivo = async (orderId: string) => {
          const [ack] = await processIntents({
            venueId: m.venueId,
            staffId: m.staffId!,
            deviceId: `caja-sin-red-${m.RUN}`,
            intents: [
              {
                id: randomUUID(),
                seq: ++seq,
                type: 'PAY_CASH',
                payload: { orderId, amountCents: 10_000, tipCents: 0, method: 'CASH' },
                createdAtLocal: Date.now(),
              },
            ],
            authorizeIntent: () => true,
          })
          expect(ack).toMatchObject({ status: 'ACKED' })
        }
        const avisos = (orderId: string, title: string) =>
          prisma.notification.findMany({
            where: { venueId: m.venueId, entityType: 'Order', entityId: orderId, title },
            select: { recipientId: true, message: true, metadata: true, type: true, priority: true, channels: true },
            orderBy: { recipientId: 'asc' },
            take: 10,
          })
        /** Uno por gerente activo: ni la cajera ni quien ya está de baja. */
        const unoPorGerente = async ({ orderId, pedido }: DeLaTarde, otro: { orderNumber: string }) => {
          const { id: onlineOrderId } = await folioDe(orderId)
          return gerentes.map(recipientId => ({
            recipientId,
            message:
              `El pedido #${pedido.folio} se cobró tarde y volvió a estar activo, pero la clienta ya tenía otro para la misma clase ` +
              `(folio ${otro.orderNumber}). Pregúntale cuál quiere y deja sólo uno.`,
            metadata: { onlineOrderId, orderNumber: pedido.folio, otroFolio: otro.orderNumber },
            type: 'ALERT',
            priority: 'HIGH',
            channels: ['IN_APP'],
          }))
        }
        const losDosSiguen = async ({ orderId }: DeLaTarde, otro: { trackingToken: string }) => {
          expect(await folioDe(orderId)).toMatchObject({ status: 'ACCEPTED', order: { paymentStatus: 'PAID' } })
          const { trackingToken } = otro
          expect(await prisma.onlineOrderGuardado.findUnique({ where: { trackingToken } })).toMatchObject({ status: 'GUARDADO' })
        }

        it('R2-02: una caja lo cobró sin red, la otra lo canceló y ella pidió otro → al subir el efectivo se avisa, una sola vez', async () => {
          const uno = await deLaTarde()
          await cancelaLaOtraCaja(uno.orderId)
          const otro = await pedir(uno.r.confirmationCode, '08:30')
          await subeElEfectivo(uno.orderId)

          expect(await barrer(uno.orderId)).toBe(1)
          await losDosSiguen(uno, otro)
          const esperados = await unoPorGerente(uno, otro)
          expect(await avisos(uno.orderId, NUEVO)).toEqual(esperados)
          expect(await avisos(uno.orderId, DE_SIEMPRE)).toHaveLength(2)

          expect(await barrer(uno.orderId)).toBe(0)
          // Y si lo vuelven a cerrar y revive otra vez, de estos dos ya se les avisó.
          await prisma.onlineOrder.update({ where: { orderId: uno.orderId }, data: { status: 'CANCELLED_BY_STAFF' } })
          expect(await barrer(uno.orderId)).toBe(1)
          expect(await avisos(uno.orderId, NUEVO)).toEqual(esperados)
        })

        it.each<[string, (de: DeLaTarde) => Promise<string>]>([
          [
            'el estudio movió la clase',
            async ({ r, sesion }) => {
              await mover(sesion, a('18:00', 1))
              return r.confirmationCode
            },
          ],
          ['ella se cambió de clase', async ({ r }) => (await m.cambiar(r.id, (await clase(a('18:00', 1))).id)).confirmationCode],
        ])(
          'R2-01: venció hace 8 días con la cuenta abierta, %s y pidió otro → la caja cobra el primero y se avisa',
          async (_caso, cambia) => {
            const uno = await deLaTarde()
            await abonoDevuelto(uno.orderId)
            await venceYLoCorrigen()
            // Como si lo hubieran cerrado hace 8 días: ya no ocupa su salida. El cobro de abajo renueva la fecha de verdad.
            await prisma.onlineOrder.update({ where: { orderId: uno.orderId }, data: { updatedAt: new Date(Date.now() - 8 * 24 * H) } })
            const otro = await pedir(await cambia(uno), '08:30', 1)
            await cobrar(uno.orderId)

            expect(await barrer(uno.orderId, 1)).toBe(1)
            await losDosSiguen(uno, otro)
            expect(await avisos(uno.orderId, NUEVO)).toEqual(await unoPorGerente(uno, otro))
          },
        )

        it.each<[string, (de: DeLaTarde) => Promise<unknown>]>([
          ['no pidió otro', async () => undefined],
          ['el otro es un pedido normal suyo', () => m.apuntar(null, { customerId: ana.id, telefono: ana.telefono })],
          ['el otro es para otra clase suya', () => pedido()],
          [
            'los otros son de otra clienta',
            async ({ r, sesion }) => {
              const { id: customerId, telefono } = await m.conTelefono()
              const suya = await reserva(sesion, { customerId })
              for (const { id } of [suya, r]) await m.apuntar(id, { customerId, telefono })
            },
          ],
        ])('%s → revive sin aviso nuevo', async (_caso, mientras) => {
          const uno = await deLaTarde()
          await cancelaLaOtraCaja(uno.orderId)
          await mientras(uno)
          await subeElEfectivo(uno.orderId)
          expect(await barrer(uno.orderId)).toBe(1)
          expect(await avisos(uno.orderId, NUEVO)).toEqual([])
          expect(await avisos(uno.orderId, DE_SIEMPRE)).toHaveLength(2)
        })

        it('dos pedidos normales de la misma clienta → revive sin aviso nuevo', async () => {
          const normal = () => m.apuntar(null, { items: [{ productId: shake, quantity: 1 }], customerId: ana.id, telefono: ana.telefono })
          const llego = await yaLlego({ venueId: m.venueId, guardadoId: (await normal()).id, staffId: m.staffId!, now: a('07:55') })
          const orderId = llego.orderId!
          await cancelaLaOtraCaja(orderId)
          await normal()
          await subeElEfectivo(orderId)
          expect(await barrer(orderId)).toBe(1)
          expect(await avisos(orderId, NUEVO)).toEqual([])
          expect(await avisos(orderId, DE_SIEMPRE)).toHaveLength(2)
        })

        it('si el aviso truena, el folio revive igual y queda el error', async () => {
          const uno = await deLaTarde()
          await cancelaLaOtraCaja(uno.orderId)
          const otro = await pedir(uno.r.confirmationCode, '08:30')
          await subeElEfectivo(uno.orderId)
          jest.spyOn(prisma.notification, 'createMany').mockRejectedValueOnce(new Error('sin avisos'))

          expect(await barrer(uno.orderId)).toBe(1)
          await losDosSiguen(uno, otro)
          expect(await avisos(uno.orderId, NUEVO)).toEqual([])
          expect(logger.error).toHaveBeenCalledWith(
            expect.stringContaining('ya tenía otro'),
            expect.objectContaining({ orderId: uno.orderId, error: 'sin avisos' }),
          )
        })
      })
    })
  })

  describe('🔴 cruces', () => {
    /** El candado de la orden (`lockExistingOrderForPayment`): Postgres sólo guarda el principio de la consulta. */
    const ORDEN = /WITH RECURSIVE input/

    describe('cancelan la clase mientras la caja cobra → queda pagado', () => {
      const queda = async (orderId: string, hora: string) => {
        await enLaCaja(hora)
        expect(await folioDe(orderId)).toMatchObject({
          status: 'ACCEPTED',
          order: { paymentStatus: 'PAID', payments: [{ status: 'COMPLETED' }] },
        })
      }

      it('con plazo todavía (8:10): con el cobro a medias, el trabajo recorre el plazo sin esperarlo y sin cerrar nada', async () => {
        const sesion = await clase(a('08:00'))
        const { orderId } = await folio(sesion)
        const aMedias = aparcarLaSiguienteTransaccion(prisma)
        const cobro = enEspera(cobrar(orderId))
        try {
          await aTiempo(aMedias.pid, 15_000, 'el cobro no llegó a su commit')
          await cancelar(sesion)
          expect(await aTiempo(pasada('08:10'), 15_000, 'la pasada se quedó esperando al cobro')).toBe(1)
          expect(await folioDe(orderId)).toMatchObject({
            status: 'PENDING_ACCEPTANCE',
            acceptDeadlineAt: a('08:25'),
            order: { payments: [] },
          })
        } finally {
          aMedias.soltar()
          aMedias.restaurar()
          await Promise.allSettled([cobro])
        }
        await cobro
        await queda(orderId, '08:10')
      })

      it('con el plazo ya vencido (9:31): el trabajo iba a vencerlo, espera al cobro y lo deja', async () => {
        const sesion = await clase(a('08:00'))
        const { orderId } = await folio(sesion)
        const trabajo = async () => {
          await cancelar(sesion)
          return pasada('09:31')
        }
        expect((await cruzar(prisma, () => cobrar(orderId), trabajo, ORDEN))[1]).toBe(0)
        await queda(orderId, '09:31')
      })
    })

    it('vence primero y el cobro espera: el cobro se rechaza y no queda dinero en un folio vencido', async () => {
      const { orderId } = await folio()
      const [vencidos, cobro] = await cruzar(
        prisma,
        () => pasada('09:31'),
        () =>
          cobrar(orderId).then(
            () => 'cobró',
            () => 'rechazado',
          ),
        ORDEN,
      )
      expect([vencidos, cobro]).toEqual([1, 'rechazado'])
      expect(await folioDe(orderId)).toMatchObject({ status: 'EXPIRED', order: { status: 'CANCELLED', payments: [] } })
    })

    it('la clase se mueve entre leer y tocar → se decide otra vez con la de hoy: ni se cancela ni se vence lo que ya no toca', async () => {
      const [cancelada, cerrada, conFolio] = [await clase(a('08:00')), await clase(a('08:00')), await clase(a('08:00'))]
      const deLaCancelada = await pedido(cancelada)
      await cancelar(cancelada)
      const enPie = () => prisma.classSession.update({ where: { id: cancelada.id }, data: { status: 'SCHEDULED' } })
      const reservaEnPie = () => prisma.reservation.updateMany({ where: { classSessionId: cancelada.id }, data: { status: 'CONFIRMED' } })
      expect(
        await pasada(
          '07:30',
          trasLeer(deLaCancelada.id, () => Promise.all([enPie(), reservaEnPie()])),
        ),
      ).toBe(0)
      expect(await guardadoDe(deLaCancelada.id)).toMatchObject({ status: 'GUARDADO', valeHasta: TECHO })
      await prisma.onlineOrderGuardado.delete({ where: { id: deLaCancelada.id } })

      const deLaCerrada = await pedido(cerrada)
      expect(
        await pasada(
          '21:01',
          trasLeer(deLaCerrada.id, () => mover(cerrada, a('08:00', 1))),
        ),
      ).toBe(0)
      expect(await guardadoDe(deLaCerrada.id)).toMatchObject({ status: 'GUARDADO', valeHasta: TECHO })

      const { orderId } = await folio(conFolio)
      expect(
        await pasada(
          '09:31',
          trasLeer(orderId, () => mover(conFolio, a('18:00'))),
        ),
      ).toBe(0)
      expect(await folioDe(orderId)).toMatchObject({ status: 'PENDING_ACCEPTANCE', order: { status: 'PENDING' } })
    })

    it('«Ya llegó» y el trabajo a la vez, con la clase cancelada: gana el primero y el otro lo ve', async () => {
      const [una, dos] = [await clase(a('08:00')), await clase(a('08:00'))]
      const [primeroElla, primeroElTrabajo] = [await pedido(una), await pedido(dos)]
      const llega = (id: string) => yaLlego({ venueId: m.venueId, guardadoId: id, staffId: m.staffId!, now: a('07:55') })
      await cancelar(una)
      const [ella, nada] = await cruzar(
        prisma,
        () => llega(primeroElla.id),
        () => pasada('07:55'),
        /pg_advisory_xact_lock/,
      )
      expect([ella.outcome, nada]).toEqual(['OK', 0])
      expect((await guardadoDe(primeroElla.id)).status).toBe('LLEGO')

      await cancelar(dos)
      const [uno, tarde] = await cruzar(
        prisma,
        () => pasada('07:55'),
        () => llega(primeroElTrabajo.id),
        /pg_advisory_xact_lock/,
      )
      expect([uno, tarde]).toEqual([1, { outcome: 'CANCELADO', folio: primeroElTrabajo.folio }])
    })
  })

  describe('el recorrido', () => {
    it('🔴 250 guardados: a lo más 100 por página, cada uno revisado una vez; otra pasada sin cambios no escribe nada ni toma un candado', async () => {
      const g = await pedido(undefined, a('10:00'))
      await prisma.onlineOrderGuardado.deleteMany({ where: { venueId: m.venueId } })
      await prisma.onlineOrderGuardado.createMany({
        data: Array.from({ length: 250 }, (_x, i) => ({
          ...g,
          id: undefined,
          request: g.request as Prisma.InputJsonValue,
          desenlaceDeCierre: undefined,
          trackingToken: `${g.trackingToken}-${i}`,
          idempotencyKey: `${g.idempotencyKey}-${i}`,
        })),
      })
      const tomar = jest.spyOn(candados, 'tomarGuardado')
      const tomados = () => tomar.mock.calls.filter(([, venueId]) => venueId === m.venueId).length
      expect(await pasada('07:00')).toBe(250)
      expect(tomados()).toBe(250)
      tomar.mockClear()
      const alargados = () =>
        prisma.onlineOrderGuardado.findMany({ where: { venueId: m.venueId, valeHasta: TECHO }, orderBy: { id: 'asc' }, take: 251 })
      const antes = await alargados()
      expect(antes).toHaveLength(250)

      const paginas: Array<{ total: number; mias: string[] }> = []
      const leer: ReadCandidates = async read => {
        const leido = await read()
        const filas = filasDe(leido)
        paginas.push({ total: filas.length, mias: filas.filter(f => f.venueId === m.venueId).map(f => f.id) })
        return leido
      }
      expect(await pasada('07:00', leer)).toBe(0)
      expect(tomados()).toBe(0)
      expect(paginas.flatMap(p => p.mias).sort()).toEqual(antes.map(x => x.id).sort())
      expect(paginas.filter(p => p.mias.length > 0).length).toBeGreaterThanOrEqual(3)
      expect(Math.max(...paginas.map(p => p.total))).toBeLessThanOrEqual(100)
      expect(await alargados()).toEqual(antes) // con su `updatedAt`
    })

    it('uno que truena no detiene a los demás: el de un negocio con la zona rota se registra y los otros se ajustan', async () => {
      const productId = await m.producto(m.otroVenueId)
      await prisma.onlineOrderingSettings.create({ data: { venueId: m.otroVenueId, hours: abierta('07:00', '21:00') } })
      const alla = await clase(a('08:00'), { venueId: m.otroVenueId, productId })
      const r = await reserva(alla, { venueId: m.otroVenueId, productId, customerId: null })
      const roto = await pedido()
      await prisma.onlineOrderGuardado.update({
        where: { id: roto.id },
        data: { venueId: m.otroVenueId, salidaDeReservaId: r.id, valeHasta: a('09:00') },
      })
      await prisma.venue.update({ where: { id: m.otroVenueId }, data: { timezone: 'Marte/Olimpo' } })
      const cancelada = await clase(a('08:00'))
      const [g, f] = [await pedido(cancelada), await folio()]
      await cancelar(cancelada)
      try {
        expect(await pasada('07:30')).toBe(1)
        expect((await guardadoDe(g.id)).status).toBe('CANCELADO')
        expect(await guardadoDe(roto.id)).toMatchObject({ status: 'GUARDADO', valeHasta: a('09:00') })
        const llamadas = jest.mocked(logger.error).mock.calls as unknown as Array<[string, { id: string; venueId: string }]>
        const errores = llamadas.map(([, datos]) => datos)
        expect(errores.filter(e => [m.venueId, m.otroVenueId].includes(e.venueId)).map(e => e.id)).toEqual([roto.id])
        expect(await pasada('09:31')).toBe(1)
        expect((await folioDe(f.orderId)).status).toBe('EXPIRED')
      } finally {
        await prisma.onlineOrderGuardado.deleteMany({ where: { venueId: m.otroVenueId } })
      }
    })
  })
})
