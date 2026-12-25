/**
 * Integración (base REAL desechable) — hz:a5bfc2b4:D1: el crédito del paquete que gastó un pedido en línea regresa solo si el pedido muere
 * sin pagarse, y si se devolvió completo sin que ella lo recibiera. Una sola vez, en la misma transacción que lo cierra, y nunca lo que ya
 * recibió ni lo de un paquete devuelto.
 *
 * Los pedidos nacen por la ruta de la tienda o por el flujo real de la tarjeta (Stripe es un doble) y mueren por la función de cada puerta.
 * Los cruces se FUERZAN: Postgres dice quién espera a quién.
 */
jest.mock('express-rate-limit', () => ({ __esModule: true, default: () => (_req: any, _res: any, next: any) => next() }))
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
jest.mock('@/services/wallet/notifyPassUpdated.service', () => ({ notifyCustomerPassUpdated: jest.fn(async () => ({ notified: 0 })) }))
jest.mock('@/services/dashboard/receipt.dashboard.service', () => ({
  ...jest.requireActual('@/services/dashboard/receipt.dashboard.service'),
  generateAndStoreReceipt: jest.fn(async () => undefined),
}))
jest.mock('@/services/tpv/digitalReceipt.tpv.service', () => ({ generateDigitalReceipt: jest.fn(async () => null) }))
jest.mock('@/services/dashboard/notification.dashboard.service', () => ({
  ...jest.requireActual('@/services/dashboard/notification.dashboard.service'),
  sendVenueNotification: jest.fn(async () => []),
}))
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
// La bitácora que se escribe sin esperarla no llega tarde a la limpieza.
jest.mock('@/services/dashboard/activity-log.service', () => ({
  ...jest.requireActual('@/services/dashboard/activity-log.service'),
  logAction: jest.fn(async () => undefined),
}))

import express from 'express'
import request from 'supertest'
import { randomUUID } from 'node:crypto'
import { Prisma } from '@prisma/client'
import { formatInTimeZone, fromZonedTime } from 'date-fns-tz'
import prisma from '@/utils/prismaClient'
import onlineOrderingPublicRoutes from '@/routes/public/onlineOrdering.public.routes'
import * as creditos from '@/services/credits/paqueteDelPedido'
import { cancelClassSession } from '@/services/dashboard/classSession.dashboard.service'
import { issueRefund } from '@/services/dashboard/refund.dashboard.service'
import { payCashOrder } from '@/services/mobile/order.mobile.service'
import { cancelarGuardado } from '@/services/online-ordering/alLlegar/cancelar.service'
import { regresarDeGuardadosMuertos } from '@/services/online-ordering/alLlegar/creditosDeGuardadosMuertos'
import { entregadoSinLlegada } from '@/services/online-ordering/alLlegar/entregadoSinLlegada'
import { cerrarCobrosFallidos, marcarSinLlegada } from '@/services/online-ordering/alLlegar/sinLlegada'
import { yaLlego } from '@/services/online-ordering/alLlegar/yaLlego.service'
import { yaLlegoPagado } from '@/services/online-ordering/alLlegar/yaLlegoPagado.service'
import { SIMULACION } from '@/services/online-ordering/beneficios.service'
import { failCapture } from '@/services/online-ordering/card/capture.service'
import { confirmCardAuthorization } from '@/services/online-ordering/card/confirm.service'
import { createCardOnlineDraft } from '@/services/online-ordering/card/draft.service'
import { reconcileCardCharges } from '@/services/online-ordering/card/reconcile.service'
import {
  creditoDeDevolverUnPedido,
  listCardRefunds,
  refundCardOnlineOrder,
  type CardRefundDestino,
} from '@/services/online-ordering/card/refund.service'
import { cerrarDevueltosPendientes } from '@/services/online-ordering/card/refund-reconciler.service'
import type { EfectoDeDevolucion } from '@/services/online-ordering/constants'
import { cerrarFoliosDelDiaTerminado, prepararFolioPagado } from '@/services/online-ordering/folios.service'
import { ventanaAlLlegar } from '@/services/online-ordering/hours'
import { getTrackingByToken } from '@/services/online-ordering/order.service'
import { ajustarSalidas } from '@/services/online-ordering/salida/ajustarSalidas'
import { creditoAlDevolverEnCaja } from '@/services/online-ordering/salida/enEspera'
import {
  acceptOnlineOrder,
  cancelOnlineOrderByCustomer,
  cancelOnlineOrderByStaff,
  expireOnlineOrder,
  markOnlineOrderDelivered,
  rejectOnlineOrder,
} from '@/services/online-ordering/transitions.service'
import type { ReadCandidates } from '@/services/online-ordering/types'
import { StripeConnectProvider } from '@/services/payments/providers/stripe-connect.provider'
import { processStripeConnectWebhookEvent } from '@/services/payments/reservation-deposit-webhook.service'
import { cruzar, esperarBloqueado } from '@tests/__helpers__/candadosDePostgres'
import { elSaldo, enFila, sinReintentoPorInterbloqueo } from '../credit-packs/enFila'
import { HORARIO, mundoYaLlego } from './alLlegar.mundo'
import { ADMITE_SALIDAS, H, TZ, a, mundoDeSalida } from './salida.mundo'

jest.setTimeout(120_000)

const MIN = 60_000
const llave = () => randomUUID().replace(/-/g, '')

// ── El paquete ──
type Compra = { purchaseId: string; balanceId: string }
/** Un paquete suyo al que le queda UN crédito: al gastarlo se agota, así que regresarlo también tiene que reactivarlo. */
async function paqueteDe(venueId: string, customerId: string, productId: string): Promise<Compra> {
  const c = await prisma.creditPackPurchase.create({
    data: {
      venue: { connect: { id: venueId } },
      customer: { connect: { id: customerId } },
      creditPack: { create: { venueId, name: '10 shakes', price: 950 } },
      amountPaid: 950,
      itemBalances: { create: { productId, originalQuantity: 10, remainingQuantity: 1 } },
    },
    select: { id: true, itemBalances: { select: { id: true } } },
  })
  return { purchaseId: c.id, balanceId: c.itemBalances[0].id }
}
const comoQuedo = async ({ purchaseId }: Compra) => {
  const c = await prisma.creditPackPurchase.findUniqueOrThrow({
    where: { id: purchaseId },
    select: {
      status: true,
      itemBalances: { select: { remainingQuantity: true } },
      transactions: {
        select: { type: true, quantity: true, orderId: true, guardadoId: true, reason: true },
        orderBy: { createdAt: 'asc' },
      },
    },
  })
  return { status: c.status, quedan: c.itemBalances[0].remainingQuantity, movimientos: c.transactions }
}
type Origen = { orderId?: string; guardadoId?: string }
/** Su crédito está otra vez en su paquete, una sola vez, con el MISMO origen de su gasto (neto 0) y dice por qué. */
const regresado = async (c: Compra, origen: Origen, porque = 'no se pagó') => {
  const de = { orderId: null, guardadoId: null, ...origen }
  expect(await comoQuedo(c)).toEqual({
    status: 'ACTIVE',
    quedan: 1,
    movimientos: [
      { type: 'REDEEM', quantity: -1, ...de, reason: expect.any(String) },
      { type: 'REFUND', quantity: 1, ...de, reason: expect.stringMatching(new RegExp(`: ${porque}$`)) },
    ],
  })
}
const sigueGastado = async (c: Compra) => {
  const { status, quedan, movimientos } = await comoQuedo(c)
  expect({ status, quedan, tipos: movimientos.map(x => x.type) }).toEqual({ status: 'EXHAUSTED', quedan: 0, tipos: ['REDEEM'] })
}
/** Regresa de verdad y ahí se cae: lo que cerraba el pedido se deshace, y el crédito con ello. */
const seCaeAlRegresar = () => {
  const real = creditos.regresarPaqueteEnTx
  return jest.spyOn(creditos, 'regresarPaqueteEnTx').mockImplementationOnce(async (tx, i) => {
    expect(await real(tx, i)).toBe(1)
    throw new Error('se cayó después de regresar')
  })
}
afterEach(() => {
  if (jest.isMockFunction(creditos.regresarPaqueteEnTx)) jest.mocked(creditos.regresarPaqueteEnTx).mockRestore()
})

describe('Créditos en el carrito: el pedido muere (integración, base real)', () => {
  const original = { ...SIMULACION, transaccion: { ...SIMULACION.transaccion } }
  // Antes de `mundoDeSalida`: los saldos apuntan a los productos y su limpieza corre después de ésta.
  afterAll(async () => {
    Object.assign(SIMULACION, original)
    if (!m.venueId) return
    const v = { where: { venueId: m.venueId } }
    await prisma.creditTransaction.deleteMany(v)
    await prisma.creditPackPurchase.deleteMany(v)
    await prisma.creditPack.deleteMany(v)
  })
  const m = mundoDeSalida({ clave: 'regreso' })
  let ana: Awaited<ReturnType<typeof m.conTelefono>>
  let suPaquete: Compra
  let shake: string
  let jugo: string
  let proteina: string

  // ── La tienda ──
  const app = express()
  app.use(express.json())
  app.use('/venues/:venueSlug/ordering', onlineOrderingPublicRoutes)
  app.use((err: any, _req: any, res: any, _next: any) => res.status(err.statusCode ?? 500).json({ code: err.code, error: err.message }))
  /** Un shake cubierto, con su proteína de $20 por pagar. */
  const conExtra = () => ({ productId: shake, quantity: 1, conPaquete: 1, modifiers: [{ modifierId: proteina }] })
  const todoCubierto = () => ({ productId: shake, quantity: 1, conPaquete: 1 })
  const pedir = async (items: object[] = [conExtra()], expectedTotal = '20.00', extra: object = {}) => {
    const res = await request(app)
      .post(`/venues/${m.slug}/ordering/orders`)
      .set('Idempotency-Key', llave())
      .set('Authorization', `Bearer ${ana.sesion}`)
      .send({ items, expectedTotal, paymentMode: 'PAY_AT_PICKUP', customer: { name: 'Clienta ITEST' }, ...extra })
    expect({ status: res.status, error: res.body.error }).toEqual({ status: 201, error: undefined })
    return res.body.data as { trackingToken: string }
  }
  /** Un folio de «pedir ahora», por pagar $20. */
  const folio = async (...pide: Parameters<typeof pedir>) => {
    const { trackingToken } = await pedir(...pide)
    const { orderId } = await prisma.onlineOrder.findUniqueOrThrow({ where: { trackingToken }, select: { orderId: true } })
    await sigueGastado(suPaquete)
    return { orderId, trackingToken }
  }

  // Su clase es mañana, a una hora que nunca cae cerca de la hora en que corre la prueba: son dos relojes distintos.
  const hora = Number(formatInTimeZone(new Date(), TZ, 'H'))
  const [EMPIEZA, SALE] = hora >= 7 && hora < 11 ? ['15:00', '16:00'] : ['08:00', '09:00']
  const antesDeClase = new Date(a(EMPIEZA).getTime() - 5 * MIN)
  const guardadoDe = (trackingToken: string) => prisma.onlineOrderGuardado.findUniqueOrThrow({ where: { trackingToken } })
  /** Un pedido guardado para la salida de su clase. */
  const paraSuSalida = async (items?: object[], total?: string) => {
    await m.ajustar({ hours: ADMITE_SALIDAS.hours })
    const sesion = await m.clase(a(EMPIEZA))
    const { confirmationCode } = await m.reserva(sesion, { customerId: ana.id })
    const { trackingToken } = await pedir(items, total, {
      modalidad: 'AL_LLEGAR',
      salidaCodigo: confirmationCode,
      salidaVista: a(SALE).toISOString(),
    })
    await sigueGastado(suPaquete)
    return { ...(await guardadoDe(trackingToken)), sesion }
  }
  /** Un pedido guardado normal: la tienda no tiene caja a la vista. */
  const alLlegar = async () => {
    await m.ajustar({ hours: ADMITE_SALIDAS.hours, lastToPayPollAt: null, lastInboxPollAt: null })
    const v = ventanaAlLlegar(ADMITE_SALIDAS.hours, new Date(), TZ)!
    const { trackingToken } = await pedir(undefined, undefined, {
      modalidad: 'AL_LLEGAR',
      valeHastaVisto: v.valeHasta.toISOString(),
      abrimosVisto: v.abrimos?.toISOString() ?? null,
    })
    await sigueGastado(suPaquete)
    return guardadoDe(trackingToken)
  }
  const llega = (guardadoId: string, now = antesDeClase) => yaLlego({ venueId: m.venueId, guardadoId, staffId: m.staffId!, now })

  // ── Quien lo mata ──
  const porLaCaja = (orderId: string) => cancelOnlineOrderByStaff({ venueId: m.venueId, orderId, staffId: m.staffId! })
  const porElla = (trackingToken: string) => cancelOnlineOrderByCustomer({ venueId: m.venueId, trackingToken })
  const cancelarSuGuardado = (guardadoId: string, por: 'CLIENTA' | 'CAJA') =>
    cancelarGuardado({ venueId: m.venueId, guardadoId, por, staffId: por === 'CAJA' ? m.staffId! : null })
  const pasada = (ahora: Date, leer?: ReadCandidates) => regresarDeGuardadosMuertos(() => ahora, leer ?? (leido => leido()))
  /** La pasada, sólo con ese guardado: otra prueba pudo dejar alguno en la base. */
  const sólo =
    (id: string): ReadCandidates =>
    async leer => {
      const filas = (await leer()) as Array<{ id: string }>
      return filas.filter(f => f.id === id) as never
    }

  beforeAll(async () => {
    await m.ponerTienda()
    const { id: categoryId } = await prisma.menuCategory.create({ data: { venueId: m.venueId, name: 'Barra', slug: `barra-${m.RUN}` } })
    const extras = await prisma.modifierGroup.create({
      data: { venueId: m.venueId, name: 'Extras', required: false, modifiers: { create: { name: 'Proteína', price: 20 } } },
      select: { id: true, modifiers: { select: { id: true } } },
    })
    proteina = extras.modifiers[0].id
    const bebida = async (name: string, price: number, extra: Partial<Prisma.ProductUncheckedCreateInput> = {}) =>
      (
        await prisma.product.create({
          data: { venueId: m.venueId, categoryId, sku: `${name}-${m.RUN}`, name, price, availableOnline: true, ...extra },
          select: { id: true },
        })
      ).id
    shake = await bebida('Shake', 95, { allowCreditRedemption: true, modifierGroups: { create: { groupId: extras.id } } })
    jugo = await bebida('Jugo', 80)
    // La devolución en efectivo sale del cajón: pide un turno abierto.
    await prisma.shift.create({ data: { venueId: m.venueId, staffId: m.staffId!, startTime: new Date(), status: 'OPEN', startingCash: 0 } })
  })
  // Cada caso con su propia clienta y su paquete, en una tienda de «Nadie» abierta a toda hora y con su caja a la vista.
  beforeEach(async () => {
    Object.assign(SIMULACION, { ...original, global: 3, transaccion: { maxWait: 10_000, timeout: 30_000 } })
    const vista = new Date()
    await m.ajustar({ ...ADMITE_SALIDAS, bebidasPorSalida: 100, hours: Prisma.DbNull, lastToPayPollAt: vista, lastInboxPollAt: vista })
    ana = await m.conTelefono()
    suPaquete = await paqueteDe(m.venueId, ana.id, shake)
  })

  describe('una cuenta por pagar', () => {
    type Folio = Awaited<ReturnType<typeof folio>>
    it.each<[string, (f: Folio) => Promise<{ outcome: string }>]>([
      ['ella lo cancela', f => porElla(f.trackingToken)],
      ['la caja lo cancela', f => porLaCaja(f.orderId)],
      ['vence sin pagar', f => expireOnlineOrder({ venueId: m.venueId, orderId: f.orderId, now: new Date(Date.now() + 2 * H) })],
    ])('🔴 %s → regresa, y repetirlo no regresa otro', async (_caso, muere) => {
      const f = await folio()
      expect(await muere(f)).toMatchObject({ outcome: 'OK' })
      await regresado(suPaquete, { orderId: f.orderId })
      expect((await muere(f)).outcome).not.toBe('OK')
      await regresado(suPaquete, { orderId: f.orderId })
    })

    it('🔴 «Mi equipo» lo rechaza → regresa', async () => {
      await m.ajustar({ requiresAcceptance: true })
      const { orderId } = await folio([conExtra()], '20.00', { customer: { name: 'Clienta ITEST', phone: ana.telefono } })
      const r = await rejectOnlineOrder({ venueId: m.venueId, orderId, staffId: m.staffId!, reason: 'TOO_BUSY' })
      expect(r).toMatchObject({ outcome: 'OK' })
      await regresado(suPaquete, { orderId })
    })

    it('🔴 el que nació de «Ya llegó» y se cancela después → regresa lo que gastó el pedido guardado', async () => {
      const g = await paraSuSalida()
      const { orderId } = await llega(g.id)
      await sigueGastado(suPaquete)
      expect(await porLaCaja(orderId!)).toMatchObject({ outcome: 'OK' })
      await regresado(suPaquete, { guardadoId: g.id })
      // La pasada ya no es de aquí: ese guardado tiene cuenta.
      await pasada(new Date(g.valeHasta.getTime() + H))
      await regresado(suPaquete, { guardadoId: g.id })
    })

    it('🔴 si cancelar se cae, ni crédito regresado ni pedido cancelado; al repetirlo, las dos cosas', async () => {
      const { orderId } = await folio()
      seCaeAlRegresar()
      await expect(porLaCaja(orderId)).rejects.toThrow('se cayó después de regresar')
      await sigueGastado(suPaquete)
      expect(await prisma.onlineOrder.findUniqueOrThrow({ where: { orderId } })).toMatchObject({ status: 'PENDING_ACCEPTANCE' })
      expect(await porLaCaja(orderId)).toMatchObject({ outcome: 'OK' })
      await regresado(suPaquete, { orderId })
    })

    describe('a la vez', () => {
      sinReintentoPorInterbloqueo()

      it.each<[string, boolean]>([
        ['ella primero', true],
        ['la caja primero', false],
      ])('🔴 ella y la caja lo cancelan, %s → un solo regreso', async (_caso, ellaPrimero) => {
        const f = await folio()
        const ella = () => porElla(f.trackingToken)
        // La que llega segunda no cancela nada: a la caja se le dice con un error que la cuenta ya cambió.
        const caja = () => porLaCaja(f.orderId).catch(() => ({ outcome: 'YA_CAMBIO' }))
        const [gana, pierde] = await enFila(elSaldo(suPaquete.balanceId), ellaPrimero ? [ella, caja] : [caja, ella])
        expect([gana.outcome === 'OK', pierde.outcome === 'OK']).toEqual([true, false])
        await regresado(suPaquete, { orderId: f.orderId })
      })
    })

    it('🔴 cerrado en $0: ya es suyo. Nadie lo cancela y su crédito no regresa', async () => {
      const f = await folio([todoCubierto()], '0.00')
      expect((await porElla(f.trackingToken)).outcome).not.toBe('OK')
      expect((await porLaCaja(f.orderId).catch(() => ({ outcome: 'RECHAZADO' }))).outcome).not.toBe('OK')
      await sigueGastado(suPaquete)
    })

    it('🔴 el paquete ya se devolvió: se cancela igual y su crédito no regresa', async () => {
      const f = await folio()
      await prisma.creditPackPurchase.update({ where: { id: suPaquete.purchaseId }, data: { status: 'REFUNDED' } })
      expect(await porLaCaja(f.orderId)).toMatchObject({ outcome: 'OK' })
      expect(await comoQuedo(suPaquete)).toMatchObject({ status: 'REFUNDED', quedan: 0, movimientos: [{ type: 'REDEEM' }] })
    })

    it('sin nada cubierto: se cancela como siempre y su paquete no se toca', async () => {
      const { trackingToken } = await pedir([{ productId: jugo, quantity: 1 }], '80.00')
      const { orderId } = await prisma.onlineOrder.findUniqueOrThrow({ where: { trackingToken } })
      expect(await porLaCaja(orderId)).toMatchObject({ outcome: 'OK' })
      expect(await comoQuedo(suPaquete)).toEqual({ status: 'ACTIVE', quedan: 1, movimientos: [] })
    })
  })

  describe('un pedido guardado', () => {
    it.each(['CLIENTA', 'CAJA'] as const)('🔴 lo cancela %s → regresa, y repetirlo no regresa otro', async por => {
      const g = await alLlegar()
      expect(['CANCELADO', 'CANCELADO_POR_CLIENTA']).toContain((await cancelarSuGuardado(g.id, por)).outcome)
      await regresado(suPaquete, { guardadoId: g.id })
      await cancelarSuGuardado(g.id, por)
      await pasada(new Date())
      await regresado(suPaquete, { guardadoId: g.id })
    })

    it('🔴 cancelan la clase de su salida → regresa', async () => {
      const g = await paraSuSalida()
      await cancelClassSession(m.venueId, g.sesion.id)
      await ajustarSalidas(() => new Date())
      expect(await guardadoDe(g.trackingToken)).toMatchObject({ status: 'CANCELADO' })
      await regresado(suPaquete, { guardadoId: g.id })
    })

    it.each<[string, Prisma.VenueUpdateInput, string]>([
      ['perdió el plan', { seatCapExempt: false }, 'PLAN'],
      ['el negocio está inactivo', { active: false }, 'NEGOCIO_INACTIVO'],
    ])('🔴 «Ya llegó» lo cierra sin convertir (%s) → regresa', async (_caso, cambia, motivo) => {
      const g = await paraSuSalida()
      await prisma.venue.update({ where: { id: m.venueId }, data: cambia })
      try {
        expect(await llega(g.id)).toMatchObject({ outcome: 'NO_SE_PUEDE_CONVERTIR', motivo })
      } finally {
        await prisma.venue.update({ where: { id: m.venueId }, data: { seatCapExempt: true, active: true } })
      }
      await regresado(suPaquete, { guardadoId: g.id })
    })

    it.each<[string, (g: { id: string }) => Promise<unknown>]>([
      ['cancelarlo', g => cancelarSuGuardado(g.id, 'CAJA')],
      [
        'cerrarlo sin convertir',
        async g => {
          await prisma.venue.update({ where: { id: m.venueId }, data: { seatCapExempt: false } })
          return llega(g.id).finally(() => prisma.venue.update({ where: { id: m.venueId }, data: { seatCapExempt: true } }))
        },
      ],
    ])('🔴 si %s se cae, sigue vivo y con su crédito gastado', async (_caso, cierra) => {
      const g = await paraSuSalida()
      seCaeAlRegresar()
      await expect(cierra(g)).rejects.toThrow('se cayó después de regresar')
      expect(await guardadoDe(g.trackingToken)).toMatchObject({ status: 'GUARDADO' })
      await sigueGastado(suPaquete)
    })
  })

  describe('la pasada: los guardados que se quedaron sin cuenta', () => {
    it('🔴 vence → lo regresa; vivo, no lo toca; otra pasada no hace nada', async () => {
      const g = await alLlegar()
      await pasada(new Date(g.valeHasta.getTime() - 1), sólo(g.id))
      await sigueGastado(suPaquete)
      expect(await pasada(g.valeHasta, sólo(g.id))).toBe(1)
      await regresado(suPaquete, { guardadoId: g.id })
      expect(await pasada(new Date(g.valeHasta.getTime() + MIN), sólo(g.id))).toBe(0)
      await regresado(suPaquete, { guardadoId: g.id })
    })

    it('🔴 no vuelve a leer lo que ya resolvió, lo que tiene cuenta ni lo de un paquete devuelto', async () => {
      const leidos = new Set<string>()
      const anota: ReadCandidates = async leer => {
        const filas = await leer()
        for (const f of filas as Array<{ id: string }>) leidos.add(f.id)
        return [] as never // sólo se mira qué pediría
      }
      const cancelado = await alLlegar()
      await cancelarSuGuardado(cancelado.id, 'CAJA')
      ana = await m.conTelefono()
      suPaquete = await paqueteDe(m.venueId, ana.id, shake)
      const vencido = await alLlegar()
      ana = await m.conTelefono()
      suPaquete = await paqueteDe(m.venueId, ana.id, shake)
      const devuelto = await alLlegar()
      await prisma.creditPackPurchase.update({ where: { id: suPaquete.purchaseId }, data: { status: 'REFUNDED' } })
      ana = await m.conTelefono()
      suPaquete = await paqueteDe(m.venueId, ana.id, shake)
      const conCuenta = await paraSuSalida()
      await llega(conCuenta.id)

      await pasada(new Date(conCuenta.valeHasta.getTime() + H), anota)
      expect([cancelado, vencido, devuelto, conCuenta].map(g => leidos.has(g.id))).toEqual([false, true, false, false])
    })

    it('🔴 uno que truena no detiene a los demás, y la siguiente lo toma', async () => {
      const [uno, suyo] = [await alLlegar(), suPaquete]
      ana = await m.conTelefono()
      suPaquete = await paqueteDe(m.venueId, ana.id, shake)
      const otro = await alLlegar()
      const [primero, segundo] = [uno.id, otro.id]
      const losDos: ReadCandidates = async leer =>
        ((await leer()) as Array<{ id: string }>)
          .filter(f => [primero, segundo].includes(f.id))
          .sort(f => (f.id === primero ? -1 : 1)) as never
      seCaeAlRegresar()
      expect(await pasada(otro.valeHasta, losDos)).toBe(1)
      await sigueGastado(suyo)
      await regresado(suPaquete, { guardadoId: otro.id })
      expect(await pasada(otro.valeHasta, losDos)).toBe(1)
      await regresado(suyo, { guardadoId: uno.id })
    })

    describe('en el segundo en que vence, contra «Ya llegó»', () => {
      sinReintentoPorInterbloqueo()
      const LLAVE = /pg_advisory_xact_lock/

      it('🔴 gana «Ya llegó»: nace la cuenta con su crédito gastado, y la pasada no lo regresa', async () => {
        const g = await alLlegar()
        const [llegada, regresados] = await cruzar(
          prisma,
          () => llega(g.id, new Date(g.valeHasta.getTime() - 1)),
          () => pasada(g.valeHasta, sólo(g.id)),
          LLAVE,
        )
        expect([llegada.outcome, regresados]).toEqual(['OK', 0])
        await sigueGastado(suPaquete)
      })

      it('🔴 gana la pasada: regresa, y «Ya llegó» ya no lo convierte', async () => {
        const g = await alLlegar()
        const [regresados, llegada] = await cruzar(
          prisma,
          () => pasada(g.valeHasta, sólo(g.id)),
          () => llega(g.id, g.valeHasta),
          LLAVE,
        )
        expect([regresados, llegada.outcome]).toEqual([1, 'VENCIDO'])
        expect(await prisma.order.count({ where: { venueId: m.venueId, customerId: ana.id } })).toBe(0)
        await regresado(suPaquete, { guardadoId: g.id })
      })
    })
  })

  describe('lo que ella ve en su seguimiento', () => {
    /** Lo que contesta la ruta que lee la tienda. */
    const ve = async (trackingToken: string) => {
      const res = await request(app).get(`/venues/${m.slug}/ordering/orders/${trackingToken}`)
      expect(res.status).toBe(200)
      return res.body.data
    }
    const vale = async (trackingToken: string) => (await ve(trackingToken)).guardado
    const CUBIERTO = { name: 'Shake', quantity: 1, note: 'Pagado con paquete' }

    it.each<[string, (f: { orderId: string; trackingToken: string }) => Promise<unknown>]>([
      ['ella lo cancela', f => porElla(f.trackingToken)],
      ['la caja lo cancela', f => porLaCaja(f.orderId)],
      ['vence', f => expireOnlineOrder({ venueId: m.venueId, orderId: f.orderId, now: new Date(Date.now() + 2 * H) })],
    ])('🔴 su folio: %s → le dice que su crédito regresó; vivo, no', async (_caso, muere) => {
      const f = await folio()
      expect(await ve(f.trackingToken)).toMatchObject({ beneficioRegresado: false, items: [CUBIERTO] })
      await muere(f)
      expect(await ve(f.trackingToken)).toMatchObject({ beneficioRegresado: true, items: [CUBIERTO] })
    })

    it('🔴 el que nació de «Ya llegó» y se cancela → también: su gasto era del pedido guardado', async () => {
      const g = await paraSuSalida()
      const { orderId } = await llega(g.id)
      expect(await ve(g.trackingToken)).toMatchObject({ beneficioRegresado: false })
      await porLaCaja(orderId!)
      expect(await ve(g.trackingToken)).toMatchObject({ beneficioRegresado: true })
    })

    it('🔴 cerrado en $0, o cancelado con el paquete ya devuelto → no: no regresó nada', async () => {
      const pagado = await folio([todoCubierto()], '0.00')
      expect(await ve(pagado.trackingToken)).toMatchObject({ paid: true, beneficioRegresado: false })
      ana = await m.conTelefono()
      suPaquete = await paqueteDe(m.venueId, ana.id, shake)
      const f = await folio()
      await prisma.creditPackPurchase.update({ where: { id: suPaquete.purchaseId }, data: { status: 'REFUNDED' } })
      await porLaCaja(f.orderId)
      expect(await ve(f.trackingToken)).toMatchObject({ beneficioRegresado: false })
    })

    it('🔴 su pedido guardado: cancelado → se lo dice; vivo, el campo no viene', async () => {
      const g = await alLlegar()
      const vivo = await vale(g.trackingToken)
      expect(vivo).toMatchObject({ status: 'GUARDADO', total: '20.00', lines: [CUBIERTO] })
      expect(vivo).not.toHaveProperty('beneficioRegresado')
      // Lo mismo al contestar el cancelar que al volver a mirar.
      const res = await request(app).post(`/venues/${m.slug}/ordering/orders/${g.trackingToken}/cancel`)
      expect(res.body.data.guardado).toMatchObject({ status: 'CANCELADO', beneficioRegresado: true })
      expect(await vale(g.trackingToken)).toMatchObject({ status: 'CANCELADO', beneficioRegresado: true, lines: [CUBIERTO] })
    })

    it('🔴 «Ya llegó» lo cierra sin convertir → se lo dice', async () => {
      const g = await paraSuSalida()
      expect(await vale(g.trackingToken)).not.toHaveProperty('beneficioRegresado')
      await prisma.venue.update({ where: { id: m.venueId }, data: { seatCapExempt: false } })
      await llega(g.id).finally(() => prisma.venue.update({ where: { id: m.venueId }, data: { seatCapExempt: true } }))
      expect(await vale(g.trackingToken)).toMatchObject({ status: 'CANCELADO', beneficioRegresado: true })
    })

    it('🔴 recién vencido todavía no; en cuanto la pasada lo regresa, sí', async () => {
      const g = await alLlegar()
      const valeHasta = new Date(Date.now() - 1)
      await prisma.onlineOrderGuardado.update({ where: { id: g.id }, data: { valeHasta } })
      const vencido = await vale(g.trackingToken)
      expect(vencido).toMatchObject({ status: 'VENCIDO' })
      expect(vencido).not.toHaveProperty('beneficioRegresado')
      expect(await pasada(new Date(), sólo(g.id))).toBe(1)
      expect(await vale(g.trackingToken)).toMatchObject({ status: 'VENCIDO', beneficioRegresado: true })
    })
  })

  describe('su salida, pagada en la barra y devuelta antes de prepararse', () => {
    const cobrar = (orderId: string, centavos: number, tip = 0) =>
      payCashOrder(m.venueId, orderId, { amount: centavos, tip, staffId: m.staffId!, idempotencyKey: randomUUID() })
    /** Su cobro, o el segundo (`cual` = 1) si pagó en dos partes. */
    const cobroDe = async (orderId: string, cual = 0) =>
      (await prisma.payment.findMany({ where: { orderId, amount: { gt: 0 } }, orderBy: { createdAt: 'asc' }, select: { id: true } }))[cual]
        .id
    /** Sin tocar la propina; con `propina` en `undefined`, el importe se reparte entre la venta y la propina (la casilla marcada, y el MCP). */
    const devolver = async (orderId: string, centavos: number, cual = 0, propina: { tipRefundCents?: number } = { tipRefundCents: 0 }) =>
      issueRefund({
        venueId: m.venueId,
        paymentId: await cobroDe(orderId, cual),
        amount: centavos,
        ...propina,
        reason: 'RETURNED_GOODS',
        staffId: m.staffId!,
      })
    /** hz:f240839f:D1: lo que «Emitir reembolso» le dice al gerente en Transacciones, ANTES de confirmar. */
    const seLeDice = async (orderId: string, venueId = m.venueId) =>
      creditoAlDevolverEnCaja(prisma, { venueId, paymentId: await cobroDe(orderId) })
    const estado = async (orderId: string) => (await prisma.onlineOrder.findUniqueOrThrow({ where: { orderId } })).status
    const preparar = (orderId: string, now = antesDeClase) => prepararFolioPagado({ venueId: m.venueId, orderId, staffId: null, now })

    it.each<[string, () => [object[], string], number, boolean]>([
      ['recién pagada', () => [[conExtra()], '20.00'], 2_000, false],
      ['mientras espera su hora', () => [[conExtra()], '20.00'], 2_000, true],
      // Por el dinero no se distingue: se cierra entera como «Devuelto», así que su shake tampoco sale (aceptado).
      [
        'sólo se devolvió la galleta y el shake cubierto iba en $0',
        () => [[todoCubierto(), { productId: jugo, quantity: 1 }], '80.00'],
        8_000,
        true,
      ],
    ])('🔴 %s → regresa', async (_caso, pide, centavos, espera) => {
      const g = await paraSuSalida(...pide())
      const orderId = (await llega(g.id)).orderId!
      await cobrar(orderId, centavos)
      if (espera) {
        await preparar(orderId)
        expect(await prisma.onlineOrder.findUniqueOrThrow({ where: { orderId } })).toMatchObject({ status: 'AWAITING_ARRIVAL' })
      }
      expect(await seLeDice(orderId)).toBe('REGRESA')
      await devolver(orderId, centavos)
      await sigueGastado(suPaquete)

      expect(await preparar(orderId)).toMatchObject({ outcome: 'OK', status: 'COMPLETED', refundedAt: expect.any(String) })
      await regresado(suPaquete, { guardadoId: g.id }, 'se devolvió')
      expect(await seLeDice(orderId)).toBeNull() // ya regresó: no queda nada que decir
      await preparar(orderId, a(SALE))
      await regresado(suPaquete, { guardadoId: g.id }, 'se devolvió')
    })

    it('🔴 devuelta cuando ya se había preparado → no regresa', async () => {
      const g = await paraSuSalida()
      const orderId = (await llega(g.id)).orderId!
      await cobrar(orderId, 2_000)
      expect(await preparar(orderId, a(SALE))).toMatchObject({ outcome: 'OK', status: 'ACCEPTED' })
      expect(await seLeDice(orderId)).toBe('NO_REGRESA')
      await devolver(orderId, 2_000)
      await preparar(orderId, a(SALE))
      await sigueGastado(suPaquete)
    })

    it('🔴 en dos cobros y con propina: con uno devuelto no regresa; con los dos sí, aunque la propina se quede', async () => {
      const g = await paraSuSalida()
      const orderId = (await llega(g.id)).orderId!
      await cobrar(orderId, 1_000)
      await cobrar(orderId, 1_000, 300)
      await preparar(orderId)
      await devolver(orderId, 1_000)
      expect((await preparar(orderId)).outcome).toBe('STALE')
      expect(await estado(orderId)).toBe('AWAITING_ARRIVAL')
      await sigueGastado(suPaquete)
      expect(await seLeDice(orderId)).toBe('REGRESA') // si además se devuelve lo que falta
      await devolver(orderId, 1_000, 1)
      expect(await preparar(orderId)).toMatchObject({ outcome: 'OK', status: 'COMPLETED' })
      await regresado(suPaquete, { guardadoId: g.id }, 'se devolvió')
    })

    it('🔴 devuelta en parte: se prepara a su hora y no regresa', async () => {
      const g = await paraSuSalida()
      const orderId = (await llega(g.id)).orderId!
      await cobrar(orderId, 2_000)
      await preparar(orderId)
      await devolver(orderId, 1_999)
      expect(await preparar(orderId, a(SALE))).toMatchObject({ outcome: 'OK', status: 'ACCEPTED' })
      expect(await seLeDice(orderId)).toBe('NO_REGRESA')
      await sigueGastado(suPaquete)
    })

    it.each<[string, number, boolean]>([
      ['sólo lo que vale la venta: parte se va a la propina y falta venta → no regresa', 2_000, false],
      ['el cobro completo → regresa', 2_250, true],
    ])('🔴 con propina y repartido entre las dos, %s', async (_caso, centavos, regresa) => {
      const g = await paraSuSalida()
      const orderId = (await llega(g.id)).orderId!
      await cobrar(orderId, 2_000, 250)
      await preparar(orderId)
      expect(await seLeDice(orderId)).toBe('REGRESA')
      await devolver(orderId, centavos, 0, {})
      expect((await preparar(orderId)).outcome).toBe(regresa ? 'OK' : 'STALE')
      expect(await estado(orderId)).toBe(regresa ? 'COMPLETED' : 'AWAITING_ARRIVAL')
      await (regresa ? regresado(suPaquete, { guardadoId: g.id }, 'se devolvió') : sigueGastado(suPaquete))
    })

    it.each<[string, (orderId: string) => Promise<unknown>]>([
      ['en la barra', async () => undefined],
      ['ya entregado', orderId => markOnlineOrderDelivered({ venueId: m.venueId, orderId, staffId: m.staffId! })],
    ])('🔴 un pedido de «ahora» pagado en la caja, %s → no regresa', async (_caso, avanza) => {
      const { orderId } = await folio()
      await cobrar(orderId, 2_000)
      expect(await seLeDice(orderId)).toBe('NO_REGRESA')
      await preparar(orderId)
      await avanza(orderId)
      expect(await seLeDice(orderId)).toBe('NO_REGRESA')
      await devolver(orderId, 2_000)
      await preparar(orderId)
      await sigueGastado(suPaquete)
    })

    it('🔴 un abono no salda la cuenta: no dice nada, porque devuelto y vencido el crédito sí regresa', async () => {
      const { orderId } = await folio()
      await cobrar(orderId, 1_000)
      expect(await seLeDice(orderId)).toBeNull()
      await devolver(orderId, 1_000)
      const now = new Date(Date.now() + 2 * H)
      expect(await expireOnlineOrder({ venueId: m.venueId, orderId, now })).toMatchObject({ outcome: 'OK' })
      await regresado(suPaquete, { orderId })
    })

    it('no dice nada sin créditos gastados, ni a otra sucursal', async () => {
      const cubierto = await folio()
      await cobrar(cubierto.orderId, 2_000)
      expect(await seLeDice(cubierto.orderId, 'otra-sucursal')).toBeNull()
      const { trackingToken } = await pedir([{ productId: jugo, quantity: 1 }], '80.00')
      const { orderId } = await prisma.onlineOrder.findUniqueOrThrow({ where: { trackingToken } })
      await cobrar(orderId, 8_000)
      expect(await seLeDice(orderId)).toBeNull()
    })

    it('🔴 si cerrarla se cae, sigue esperando y con su crédito gastado', async () => {
      const g = await paraSuSalida()
      const orderId = (await llega(g.id)).orderId!
      await cobrar(orderId, 2_000)
      await devolver(orderId, 2_000)
      seCaeAlRegresar()
      await expect(preparar(orderId)).rejects.toThrow('se cayó después de regresar')
      expect(await prisma.onlineOrder.findUniqueOrThrow({ where: { orderId } })).toMatchObject({ refundedAt: null, completedAt: null })
      await sigueGastado(suPaquete)
    })
  })
})

describe('Créditos en el carrito: con tarjeta en línea (integración, base real)', () => {
  // La libreta del saldo a favor no se puede borrar (trigger): el negocio se queda en la base desechable.
  const m = mundoYaLlego({ clave: 'regreso', planSimulado: false, exento: true, conLibreta: true })
  const DESTINOS = ['CARD', 'STORE_CREDIT'] as const
  const limites = { ...SIMULACION.transaccion }
  const espias: jest.SpyInstance[] = []
  /** Lo que Stripe tiene: el PaymentIntent de cada página de pago, cómo va cada uno y sus devoluciones. */
  const pagos = new Map<string, string>()
  const pis = new Map<string, { estado: 'requires_capture' | 'succeeded' | 'canceled'; centavos: number }>()
  const devoluciones = new Map<string, { refundId: string; amountCents: number; metadata: Record<string, string>; pi: string }>()

  /** Qué pasa cuando se le pide el dinero a la tarjeta apartada. */
  let alCobrar: 'PASA' | 'NO_PASA' | 'EN_DUDA' = 'PASA'
  beforeEach(() => {
    alCobrar = 'PASA'
  })

  type Modo = 'AHORA' | 'AL_LLEGAR' | 'MI_EQUIPO'
  type Pedido = { orderId: string; onlineOrderId: string; chargeId: string; pi: string; suPaquete: Compra }
  /**
   * Dos platillos de $100, uno con el crédito de su paquete: la tarjeta aparta $100, y al apartarse nace la cuenta con su crédito gastado. El
   * de «al llegar» se cobra ahí mismo; los otros, cuando la caja lo abre o lo acepta.
   */
  const nace = async (modo: Modo): Promise<Pedido> => {
    const alLlegar = modo === 'AL_LLEGAR'
    const vista = new Date()
    const caja = alLlegar ? null : vista
    await prisma.onlineOrderingSettings.update({
      where: { venueId: m.venueId },
      data: {
        requiresAcceptance: modo === 'MI_EQUIPO',
        acceptsCardOnline: modo === 'MI_EQUIPO',
        cardOnlineNadie: true,
        cardAlLlegar: true,
        hours: alLlegar ? HORARIO : Prisma.DbNull,
        lastToPayPollAt: caja,
        lastInboxPollAt: caja,
        lastCardAlertPollAt: caja,
        cardAlertFastPollAt: caja,
      },
    })
    const c = await m.clienta()
    const suPaquete = await paqueteDe(m.venueId, c.id, m.productoP)
    const v = ventanaAlLlegar(HORARIO, vista, TZ)!
    const { trackingToken } = await createCardOnlineDraft(
      {
        venueId: m.venueId,
        venueSlug: `itest-yallego-regreso-${m.RUN}`,
        idempotencyKey: llave(),
        items: [{ productId: m.productoP, quantity: 2, conPaquete: 1 }],
        expectedTotal: '100.00',
        customer: { name: 'Clienta ITEST', ...(modo === 'MI_EQUIPO' && { phone: c.phone }) },
        customerId: c.id,
        verifiedPhone: c.phone,
        ...(alLlegar && {
          modalidad: 'AL_LLEGAR',
          valeHastaVisto: v.valeHasta.toISOString(),
          abrimosVisto: v.abrimos?.toISOString() ?? null,
        }),
      },
      { assertCanCreate: async () => {} },
    )
    const borrador = await prisma.onlineOrderCharge.findUniqueOrThrow({ where: { trackingToken } })
    const pi = `pi_itest_regreso_${llave()}`
    pagos.set(borrador.checkoutSessionId!, pi)
    pis.set(pi, { estado: 'requires_capture', centavos: borrador.amount.times(100).toNumber() })
    await confirmCardAuthorization(borrador.id)
    const { id: onlineOrderId, orderId } = await prisma.onlineOrder.findUniqueOrThrow({ where: { trackingToken } })
    return { orderId, onlineOrderId, chargeId: borrador.id, pi, suPaquete }
  }
  const pagado = async (alLlegar: boolean) => {
    const p = await nace(alLlegar ? 'AL_LLEGAR' : 'AHORA')
    await sigueGastado(p.suPaquete)
    return p
  }
  /** La caja lo abre (o «Mi equipo» lo acepta): ahí se cobra la tarjeta. */
  const abrir = (p: Pedido) => acceptOnlineOrder({ venueId: m.venueId, orderId: p.orderId, staffId: null, abrirPagadoEnLinea: true })
  const pedidoDe = (p: Pedido) => prisma.onlineOrder.findUniqueOrThrow({ where: { id: p.onlineOrderId } })
  /** Lo que la ventana de reembolso le dice al dueño ANTES de confirmar. */
  const seLeDiceAlDueno = (p: Pedido) => creditoDeDevolverUnPedido(m.venueId, p.orderId)
  /** Lo que le dice su seguimiento. */
  const seLoDice = async (p: Pedido) => (await getTrackingByToken((await pedidoDe(p)).trackingToken))!.beneficioRegresado
  const porEntregar = async () => {
    const p = await pagado(false)
    expect(await abrir(p)).toMatchObject({ outcome: 'OK', status: 'ACCEPTED' })
    return p
  }
  const entregado = async (p: Pedido, entregar: typeof markOnlineOrderDelivered | typeof entregadoSinLlegada) => {
    expect(await entregar({ venueId: m.venueId, orderId: p.orderId, staffId: m.cajeraA })).toMatchObject({ outcome: 'OK' })
    expect(await pedidoDe(p)).toMatchObject({ status: 'COMPLETED', arrivedAt: null, notPickedUpAt: null })
    return p
  }
  const sinLlegada = async () => {
    const p = await pagado(true)
    await prisma.onlineOrder.update({ where: { id: p.onlineOrderId }, data: { pickupDeadlineAt: new Date(Date.now() - MIN) } })
    expect(await marcarSinLlegada({ venueId: m.venueId }, () => new Date())).toBe(1)
    return p
  }
  /** Pasó el día y nadie vino por él: lo cierra el corte. */
  const noLoRecogio = async () => {
    const p = await porEntregar()
    const dia = formatInTimeZone(new Date(Date.now() - 4 * H), TZ, 'yyyy-MM-dd')
    const corte = fromZonedTime(`${dia}T04:00:00.000`, TZ)
    await prisma.onlineOrder.update({ where: { id: p.onlineOrderId }, data: { acceptedAt: new Date(corte.getTime() - MIN) } })
    expect(await cerrarFoliosDelDiaTerminado({ venueId: m.venueId }, () => new Date())).toBe(1)
    expect((await pedidoDe(p)).notPickedUpAt).not.toBeNull()
    return p
  }
  const devolver = async (p: Pedido, destino: CardRefundDestino, efecto: EfectoDeDevolucion) =>
    refundCardOnlineOrder({
      venueId: m.venueId,
      orderId: p.orderId,
      amount: new Prisma.Decimal('100.00'),
      reason: 'CANCELLED_ORDER',
      staffId: m.cajeraA,
      idempotencyKey: llave(),
      note: null,
      expectedLatestRefundId: (await listCardRefunds(m.venueId, p.orderId))[0]?.id ?? null,
      destino,
      efectoEsperado: { efecto },
    })

  beforeAll(async () => {
    Object.assign(SIMULACION.transaccion, { maxWait: 10_000, timeout: 20_000 })
    await prisma.product.update({ where: { id: m.productoP }, data: { allowCreditRedemption: true } })
    await prisma.venue.update({ where: { id: m.venueId }, data: { phone: '5512345678' } })
    const provider = await prisma.paymentProvider.upsert({
      where: { code: 'STRIPE_CONNECT' },
      update: {},
      create: { code: 'STRIPE_CONNECT', name: 'Stripe Connect', type: 'PAYMENT_PROCESSOR', countryCode: ['MX'] },
    })
    await prisma.ecommerceMerchant.create({
      data: {
        venueId: m.venueId,
        businessName: 'ITEST Regreso',
        contactEmail: `itest-regreso-${m.RUN}@test.com`,
        publicKey: `pk_test_itest_regreso_${m.RUN}`,
        secretKeyHash: `itest-regreso-${m.RUN}`,
        providerId: provider.id,
        providerCredentials: { connectAccountId: 'acct_itest_regreso' },
        chargesEnabled: true,
        platformFeeBps: 100,
        sandboxMode: true,
      },
    })
    const ahora = new Date()
    await prisma.onlineOrderingCajaSignal.create({
      data: {
        venueId: m.venueId,
        deviceKey: `tpv-itest-${m.RUN}`,
        staffId: m.cajeraA,
        lastSeenAt: ahora,
        ultimaCapazAt: ahora,
        ultimaCapazPagadosAt: ahora,
      },
    })
    const doble = (metodo: keyof StripeConnectProvider, contesta: (...x: any[]) => unknown) =>
      espias.push(jest.spyOn(StripeConnectProvider.prototype, metodo as any).mockImplementation(contesta as any) as jest.SpyInstance)
    const cobro = (paymentIntentId: string) => {
      const { estado, centavos } = pis.get(paymentIntentId)!
      return {
        sessionStatus: 'complete',
        paymentIntentId,
        piStatus: estado,
        amountCapturableCents: estado === 'requires_capture' ? centavos : 0,
        amountReceivedCents: estado === 'succeeded' ? centavos : 0,
        captureBefore: new Date(Date.now() + 7 * 24 * H),
        card: { brand: 'visa', last4: '4242', funding: 'credit' },
        paymentMethodType: 'card',
        authorizedAt: new Date(Date.now() - MIN / 2),
      }
    }
    const deEse = (pi: string) =>
      [...devoluciones.values()].filter(d => d.pi === pi).map(d => ({ ...d, status: 'SUCCEEDED', failureReason: null }))
    doble('createAuthorizationCheckout', async (_m, x) => ({
      id: `cs_itest_${x.idempotencyKey}`,
      url: 'https://checkout.stripe.test/regreso',
      expiresAt: x.expiresAt,
    }))
    doble('getAuthorization', async (_m, ref) => cobro(ref.paymentIntentId ?? pagos.get(ref.checkoutSessionId)!))
    doble('capture', async (_m, x) => {
      const suPi = pis.get(x.paymentIntentId)!
      if (alCobrar === 'NO_PASA') suPi.estado = 'canceled'
      if (alCobrar !== 'PASA') throw new Error('Stripe no la cobró')
      suPi.estado = 'succeeded'
      return cobro(x.paymentIntentId)
    })
    doble('voidAuthorization', async (_m, x) => {
      pis.get(x.paymentIntentId)!.estado = 'canceled'
      return cobro(x.paymentIntentId)
    })
    doble('refund', async (_m, x) => {
      const d = devoluciones.get(x.idempotencyKey) ?? {
        refundId: `re_itest_${llave()}`,
        amountCents: x.amount,
        metadata: x.metadata,
        pi: x.paymentIntentId,
      }
      devoluciones.set(x.idempotencyKey, d)
      return { refundId: d.refundId, amount: d.amountCents, status: 'SUCCEEDED' }
    })
    doble('getRefund', async (_m, id) => {
      const d = [...devoluciones.values()].find(x => x.refundId === id)!
      return { refundId: id, status: 'SUCCEEDED', amountCents: d.amountCents, failureReason: null }
    })
    doble('listRefunds', async (_m, pi) => deEse(pi))
    doble('getApplicationFeeRefundedCents', async () => 0)
    doble('getChargeRefunds', async (_m, pi) => ({
      amountRefundedCents: deEse(pi).reduce((t, d) => t + d.amountCents, 0),
      refunds: deEse(pi),
    }))
  })
  afterAll(async () => {
    Object.assign(SIMULACION.transaccion, limites)
    for (const e of espias) e.mockRestore()
    if (!m.venueId) return
    await prisma.onlineOrderCharge.updateMany({ where: { venueId: m.venueId }, data: { status: 'ABANDONED' } })
    await prisma.onlineOrderingSettings.updateMany({ where: { venueId: m.venueId }, data: { enabled: false } })
  })

  describe('la tarjeta falla cuando el pedido ya nació con su crédito gastado', () => {
    /** Se le acabó el plazo al banco: Stripe suelta lo apartado y avisa. */
    const avisoDeCancelada = async (p: Pedido) => {
      pis.get(p.pi)!.estado = 'canceled'
      await processStripeConnectWebhookEvent({
        id: `evt_itest_regreso_${llave()}`,
        type: 'payment_intent.canceled',
        account: 'acct_itest_regreso',
        livemode: false,
        data: { id: p.pi, metadata: { type: 'online_order', chargeId: p.chargeId, venueId: m.venueId } },
      })
    }
    /** La pasada del conciliador, un rato después. */
    const conciliar = async (p: Pedido) => {
      await prisma.onlineOrderCharge.update({ where: { id: p.chargeId }, data: { updatedAt: new Date(Date.now() - 2 * MIN) } })
      await reconcileCardCharges(new Date(), read => read())
    }
    const pasoSuPlazo = (p: Pedido, hace: number) =>
      prisma.onlineOrder.update({ where: { id: p.onlineOrderId }, data: { acceptDeadlineAt: new Date(Date.now() - hace) } })
    const vence = async (p: Pedido) => {
      await pasoSuPlazo(p, MIN)
      return expireOnlineOrder({ venueId: m.venueId, orderId: p.orderId, now: new Date() })
    }
    const como = async (p: Pedido) => {
      const { status, order, charge } = await prisma.onlineOrder.findUniqueOrThrow({
        where: { id: p.onlineOrderId },
        select: { status: true, order: { select: { status: true, paymentStatus: true } }, charge: { select: { status: true } } },
      })
      return { pedido: status, cuenta: order.status, pago: order.paymentStatus, cargo: charge!.status, stripe: pis.get(p.pi)!.estado }
    }
    /** Murió entero: ni cargo a su tarjeta ni crédito gastado. */
    const murio = async (p: Pedido, pedido: 'REJECTED' | 'EXPIRED', cargo: 'CAPTURE_FAILED' | 'RELEASED') => {
      expect(await como(p)).toEqual({ pedido, cuenta: 'CANCELLED', pago: 'PENDING', cargo, stripe: 'canceled' })
      await regresado(p.suPaquete, { orderId: p.orderId })
    }

    it.each<[string, Modo, typeof alCobrar, (p: Pedido) => Promise<unknown>, Parameters<typeof murio>[1], Parameters<typeof murio>[2]]>([
      ['pedir ahora: la caja lo abre y la tarjeta no pasa', 'AHORA', 'NO_PASA', abrir, 'REJECTED', 'CAPTURE_FAILED'],
      ['pedir ahora: se venció lo apartado y Stripe avisa', 'AHORA', 'PASA', avisoDeCancelada, 'REJECTED', 'RELEASED'],
      [
        'pedir ahora: el cobro quedó en duda, pasó la gracia y se suelta',
        'AHORA',
        'EN_DUDA',
        async p => {
          await abrir(p)
          expect((await como(p)).cargo).toBe('CAPTURING')
          await sigueGastado(p.suPaquete) // puede que sí se cobre
          await pasoSuPlazo(p, 6 * MIN)
          await conciliar(p)
        },
        'REJECTED',
        'CAPTURE_FAILED',
      ],
      ['pedir ahora: nadie lo abrió', 'AHORA', 'PASA', vence, 'EXPIRED', 'RELEASED'],
      ['al llegar: no pasa al confirmarse', 'AL_LLEGAR', 'NO_PASA', async () => {}, 'REJECTED', 'CAPTURE_FAILED'],
      [
        'al llegar: quedó en duda y Stripe la canceló',
        'AL_LLEGAR',
        'EN_DUDA',
        async p => {
          expect(await como(p)).toMatchObject({ pedido: 'AWAITING_ARRIVAL', cargo: 'CAPTURING' })
          await sigueGastado(p.suPaquete)
          pis.get(p.pi)!.estado = 'canceled'
          await conciliar(p)
        },
        'REJECTED',
        'CAPTURE_FAILED',
      ],
      ['«Mi equipo»: lo aceptan y la tarjeta no pasa', 'MI_EQUIPO', 'NO_PASA', abrir, 'REJECTED', 'CAPTURE_FAILED'],
      ['«Mi equipo»: se venció lo apartado y Stripe avisa', 'MI_EQUIPO', 'PASA', avisoDeCancelada, 'REJECTED', 'RELEASED'],
      ['«Mi equipo»: nadie contestó', 'MI_EQUIPO', 'PASA', vence, 'EXPIRED', 'RELEASED'],
    ])('🔴 %s → regresa, una sola vez', async (_caso, modo, cobrar, muere, pedido, cargo) => {
      alCobrar = cobrar
      const p = await nace(modo)
      await muere(p)
      await murio(p, pedido, cargo)
      // Todo lo que puede volver a llegar: otra vez el fallo, el aviso, las pasadas y el vencimiento.
      await failCapture(p.chargeId, { staffId: null })
      await avisoDeCancelada(p)
      await conciliar(p)
      await cerrarCobrosFallidos({ venueId: m.venueId })
      await vence(p)
      await murio(p, pedido, cargo)
    })

    it.each<[string, Modo, typeof alCobrar, (p: Pedido) => Promise<unknown>, (p: Pedido) => Promise<unknown>, string]>([
      ['la tarjeta no pasa', 'AHORA', 'NO_PASA', abrir, conciliar, 'CAPTURING'],
      ['Stripe avisa que la soltó', 'AHORA', 'PASA', avisoDeCancelada, avisoDeCancelada, 'AUTHORIZED'],
    ])(
      '🔴 %s y el cierre se cae: nada a medias; el siguiente intento hace las dos cosas',
      async (_caso, modo, cobrar, muere, otra, cargo) => {
        alCobrar = cobrar
        const p = await nace(modo)
        seCaeAlRegresar()
        await expect(muere(p)).rejects.toThrow('se cayó después de regresar')
        expect(await como(p)).toMatchObject({ pedido: 'PENDING_ACCEPTANCE', cuenta: 'PENDING', cargo })
        await sigueGastado(p.suPaquete)
        await otra(p)
        await murio(p, 'REJECTED', cargo === 'CAPTURING' ? 'CAPTURE_FAILED' : 'RELEASED')
      },
    )

    it.each<[string, Modo, (p: Pedido) => Promise<unknown>, 'REJECTED' | 'EXPIRED']>([
      ['pedir ahora: lo cierra su vencimiento', 'AHORA', vence, 'EXPIRED'],
      ['al llegar: lo cierra la pasada', 'AL_LLEGAR', () => cerrarCobrosFallidos({ venueId: m.venueId }), 'REJECTED'],
    ])(
      '🔴 falla con una terminal cobrando la misma cuenta: sigue vivo con su crédito; si tampoco cobra, %s',
      async (_caso, modo, cierra, fin) => {
        alCobrar = 'EN_DUDA'
        const p = await nace(modo)
        if (modo === 'AHORA') await abrir(p)
        const terminal = await prisma.terminalPaymentRequest.create({
          data: {
            requestId: randomUUID(),
            venueId: m.venueId,
            terminalId: `itest-regreso-${m.RUN}`,
            orderId: p.orderId,
            amountCents: 10_000,
            tipCents: 0,
            status: 'SENT',
            expiresAt: new Date(Date.now() + 5 * MIN),
          },
        })
        pis.get(p.pi)!.estado = 'canceled'
        await expect(failCapture(p.chargeId, { staffId: null })).resolves.toMatchObject({ outcome: 'HAS_PAYMENTS' })
        await cierra(p)
        expect(await como(p)).toMatchObject({ cuenta: modo === 'AHORA' ? 'PENDING' : expect.any(String), cargo: 'CAPTURE_FAILED' })
        await sigueGastado(p.suPaquete) // la terminal todavía puede cobrarla
        await prisma.terminalPaymentRequest.update({
          where: { id: terminal.id },
          data: { status: 'FAILED', failureCode: 'TPV_NEVER_RECEIVED' },
        })
        await cierra(p)
        await murio(p, fin, 'CAPTURE_FAILED')
      },
    )

    describe('a la vez', () => {
      sinReintentoPorInterbloqueo()

      it('🔴 dos avisan que no pasó → un solo regreso', async () => {
        alCobrar = 'EN_DUDA'
        const p = await nace('AL_LLEGAR')
        pis.get(p.pi)!.estado = 'canceled'
        const falla = () => failCapture(p.chargeId, { staffId: null })
        await enFila(elSaldo(p.suPaquete.balanceId), [falla, falla])
        await murio(p, 'REJECTED', 'CAPTURE_FAILED')
      })

      it('🔴 Stripe avisa que la soltó justo cuando vence → un solo regreso', async () => {
        const p = await nace('AHORA')
        await pasoSuPlazo(p, MIN)
        await enFila(elSaldo(p.suPaquete.balanceId), [
          () => avisoDeCancelada(p),
          () => expireOnlineOrder({ venueId: m.venueId, orderId: p.orderId, now: new Date() }),
        ])
        await murio(p, 'REJECTED', 'RELEASED')
      })
    })
  })

  describe.each(DESTINOS)('se cobró y se devuelve completo, a %s', destino => {
    it.each<[string, () => Promise<Pedido>, EfectoDeDevolucion]>([
      ['pagado «al llegar» y ella no ha llegado', () => pagado(true), 'EN_ESPERA'],
      ['venció sin llegada', sinLlegada, 'SIN_LLEGADA'],
      ['«Por entregar»', porEntregar, 'POR_ENTREGAR'],
      ['«No lo recogió»', noLoRecogio, 'ENTREGADO'],
    ])('🔴 %s → regresa', async (_caso, nace, efecto) => {
      const p = await nace()
      await sigueGastado(p.suPaquete)
      expect(await seLeDiceAlDueno(p)).toBe('REGRESA')
      await expect(devolver(p, destino, efecto)).resolves.toMatchObject({ status: 'RECORDED' })
      expect((await pedidoDe(p)).refundedAt).not.toBeNull()
      await regresado(p.suPaquete, { orderId: p.orderId }, 'se devolvió')
      await cerrarDevueltosPendientes({ venueId: m.venueId }, new Date())
      await regresado(p.suPaquete, { orderId: p.orderId }, 'se devolvió')
      expect(await seLoDice(p)).toBe(true)
      expect(await seLeDiceAlDueno(p)).toBeNull() // ya regresó: no queda nada que decir
    })

    it.each<[string, () => Promise<Pedido>, EfectoDeDevolucion]>([
      ['pedido normal, «Entregado»', () => porEntregar().then(p => entregado(p, markOnlineOrderDelivered)), 'ENTREGADO'],
      ['«Ya se entregó» sin haber tocado «Ya llegó»', () => sinLlegada().then(p => entregado(p, entregadoSinLlegada)), 'ENTREGADO'],
      [
        'ya llegó por él y está «Por entregar»',
        async () => {
          const p = await pagado(true)
          await expect(yaLlegoPagado({ venueId: m.venueId, orderId: p.orderId, staffId: m.cajeraB })).resolves.toMatchObject({
            outcome: 'OK',
          })
          return p
        },
        'POR_ENTREGAR',
      ],
    ])('🔴 %s → no regresa: ya lo recibió', async (_caso, nace, efecto) => {
      const p = await nace()
      expect(await seLeDiceAlDueno(p)).toBe('NO_REGRESA')
      await expect(devolver(p, destino, efecto)).resolves.toMatchObject({ status: 'RECORDED' })
      expect((await pedidoDe(p)).refundedAt).not.toBeNull()
      await sigueGastado(p.suPaquete)
      expect(await seLoDice(p)).toBe(false)
    })
  })

  it('🔴 «Mi equipo»: reembolsar su tarjeta no mueve el crédito, y la ventana dice que no regresa', async () => {
    const p = await nace('MI_EQUIPO')
    expect(await abrir(p)).toMatchObject({ outcome: 'OK' })
    expect(await seLeDiceAlDueno(p)).toBe('NO_REGRESA')
    await expect(
      refundCardOnlineOrder({
        venueId: m.venueId,
        orderId: p.orderId,
        amount: new Prisma.Decimal('100.00'),
        reason: 'CANCELLED_ORDER',
        staffId: m.cajeraA,
        idempotencyKey: llave(),
        note: null,
        expectedLatestRefundId: null,
      }),
    ).resolves.toMatchObject({ status: 'RECORDED' })
    await sigueGastado(p.suPaquete)
  })

  it('no dice nada de un paquete ya devuelto (nunca regresa) ni a otra sucursal', async () => {
    const p = await pagado(true)
    expect(await creditoDeDevolverUnPedido('otra-sucursal', p.orderId)).toBeNull()
    // Su cobro con tarjeta en línea no se devuelve desde Transacciones: ahí no se dice nada.
    const { id: paymentId } = await prisma.payment.findFirstOrThrow({ where: { orderId: p.orderId, amount: { gt: 0 } } })
    expect(await creditoAlDevolverEnCaja(prisma, { venueId: m.venueId, paymentId })).toBeNull()
    await prisma.creditPackPurchase.update({ where: { id: p.suPaquete.purchaseId }, data: { status: 'REFUNDED' } })
    expect(await seLeDiceAlDueno(p)).toBeNull()
  })

  it('🔴 si el cierre se cae, ni cerrado ni regresado; el barrido hace las dos cosas', async () => {
    const p = await pagado(true)
    seCaeAlRegresar()
    await expect(devolver(p, 'CARD', 'EN_ESPERA')).resolves.toMatchObject({ status: 'RECORDED' })
    expect(await pedidoDe(p)).toMatchObject({ status: 'AWAITING_ARRIVAL', refundedAt: null })
    await sigueGastado(p.suPaquete)
    await expect(cerrarDevueltosPendientes({ venueId: m.venueId }, new Date())).resolves.toBe(1)
    await regresado(p.suPaquete, { orderId: p.orderId }, 'se devolvió')
  })

  it('🔴 a saldo a favor: los créditos van antes que su ficha (quien los tome en ese orden no se traba)', async () => {
    const p = await pagado(true)
    const { customerId } = await prisma.creditPackPurchase.findUniqueOrThrow({ where: { id: p.suPaquete.purchaseId } })
    const [devolviendo] = await prisma.$transaction(
      async tx => {
        const [{ pid }] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`
        await elSaldo(p.suPaquete.balanceId)(tx)
        const devolviendo = devolver(p, 'STORE_CREDIT', 'EN_ESPERA')
        expect(await esperarBloqueado(prisma, { bloqueadoPor: [pid], consulta: /CreditItemBalance/ })).not.toBeNull()
        await tx.$queryRaw`SELECT id FROM "Customer" WHERE id = ${customerId} FOR UPDATE NOWAIT`
        return [devolviendo]
      },
      { timeout: 30_000 },
    )
    await expect(devolviendo).resolves.toMatchObject({ status: 'RECORDED' })
    await regresado(p.suPaquete, { orderId: p.orderId }, 'se devolvió')
  })
})
