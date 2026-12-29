/**
 * Integración (base REAL desechable) — Shake al salir de clase (hz:a5bfc2b4:D1), Tarea 6: lo que ve la clienta en su seguimiento y en «Mi
 * cuenta», siempre con la clase de HOY y sin que corra ningún trabajo. «Ya llegó», el cobro y la entrega son los reales de la caja.
 *
 * El reloj: las clases son de MAÑANA (`a('08:00')`, salen a las 9:00; la barra cierra a las 21:00). «Mi cuenta» usa la hora de verdad.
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
// Cada operación que el cliente de Prisma le manda a la base, en orden (`modelo.operación`, o la cruda).
const mockOperaciones: string[] = []
jest.mock('@/utils/baseReiniciada', () => ({
  ...jest.requireActual('@/utils/baseReiniciada'),
  extensionBaseReiniciada: {
    name: 'cuenta-operaciones',
    query: {
      $allOperations: ({ model, operation, args, query }: any) => {
        mockOperaciones.push(model ? `${model}.${operation}` : operation)
        return query(args)
      },
    },
  },
}))
// La bitácora que se escribe sin esperarla no llega tarde a la limpieza.
jest.mock('@/services/dashboard/activity-log.service', () => ({
  ...jest.requireActual('@/services/dashboard/activity-log.service'),
  logAction: jest.fn(async () => undefined),
}))

import { randomUUID } from 'node:crypto'
import type { OnlineOrderStatus } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import logger from '@/config/logger'
import { cancelClassSession } from '@/services/dashboard/classSession.dashboard.service'
import { issueRefund } from '@/services/dashboard/refund.dashboard.service'
import { attachCustomerToOrder, payCashOrder } from '@/services/mobile/order.mobile.service'
import { cancelarDesdeSeguimiento, seguimientoPorToken } from '@/services/online-ordering/alLlegar/cancelar.service'
import { yaLlego } from '@/services/online-ordering/alLlegar/yaLlego.service'
import { CLIENTA_ID_SELECT } from '@/services/online-ordering/beneficiosDeLaCuenta'
import { listFolios, prepararFolioPagado } from '@/services/online-ordering/folios.service'
import { ajustarSalidas } from '@/services/online-ordering/salida/ajustarSalidas'
import * as proyeccion from '@/services/online-ordering/salida/proyeccion'
import { markOnlineOrderDelivered, markOnlineOrderReady, prepararYaMismo } from '@/services/online-ordering/transitions.service'
import { getCustomerPortal, listarMisPedidos } from '@/services/public/customerPortal.public.service'
import { addCustomerToOrder } from '@/services/tpv/order.tpv.service'
import { ADMITE_SALIDAS, TZ, a, mundoDeSalida } from './salida.mundo'

jest.setTimeout(60_000)

describe('Shake al salir: lo que ve la clienta (integración, base real)', () => {
  const m = mundoDeSalida({ clave: 'seguimiento' })
  const { clase, reserva, mover } = m
  type Clienta = Awaited<ReturnType<typeof m.conTelefono>>
  let shake: string
  let ana: Clienta

  /** Un pedido para la salida de esa clase (de 8:00 a 9:00 si no se da otra). */
  const pedido = async (sesion?: Awaited<ReturnType<typeof clase>>, ella = ana) => {
    const r = await reserva(sesion ?? (await clase(a('08:00'))), { customerId: ella.id })
    return m.apuntar(r.id, { items: [{ productId: shake, quantity: 1 }], customerId: ella.id, telefono: ella.telefono })
  }
  const normal = () => m.apuntar(null, { items: [{ productId: shake, quantity: 1 }], customerId: ana.id, telefono: ana.telefono })
  const llega = (g: { id: string }, now = a('07:55')) => yaLlego({ venueId: m.venueId, guardadoId: g.id, staffId: m.staffId!, now })
  const cobrar = (orderId: string) =>
    payCashOrder(m.venueId, orderId, { amount: 10_000, tip: 0, staffId: m.staffId!, idempotencyKey: randomUUID() })
  const devolver = async (orderId: string, centavos = 10_000) => {
    const { id: paymentId } = await prisma.payment.findFirstOrThrow({ where: { orderId, amount: { gt: 0 } }, select: { id: true } })
    return issueRefund({ venueId: m.venueId, paymentId, amount: centavos, reason: 'RETURNED_GOODS', staffId: m.staffId! })
  }
  /** «Aceptar» lo ya pagado a esa hora: si todavía no toca, empieza a esperar. */
  const acepta = (orderId: string, hora: string) =>
    prepararFolioPagado({ venueId: m.venueId, orderId, staffId: null, reloj: () => a(hora) })
  /** A las 8:45 lo ya pagado para las 9:00 sale a la cocina. */
  const saleASuHora = (orderId: string) => acepta(orderId, '08:45')
  /** «Ya llegó» cuando el teléfono de su ficha ya es otro: la cuenta nace sin ficha (`FICHA_INACTIVA`). */
  const llegaSinFicha = async (g: { id: string }, ella = ana) => {
    await prisma.customer.update({ where: { id: ella.id }, data: { phone: `+5299${m.RUN.slice(3, 11)}` } })
    const r = await llega(g)
    await prisma.customer.update({ where: { id: ella.id }, data: { phone: ella.telefono } })
    expect(await prisma.order.findUniqueOrThrow({ where: { id: r.orderId } })).toMatchObject({ customerId: null })
    return r.orderId!
  }
  const seguir = async (g: { trackingToken: string }, now = a('06:00')) => {
    const s: any = await seguimientoPorToken(m.venueId, g.trackingToken, now)
    return s.guardado ?? s.hoy
  }
  const miCuenta = async (ella = ana): Promise<any> => getCustomerPortal(m.venueId, ella.id, { contactos: [] })
  /** En cuál de las dos listas sale cada pedido, por su token. */
  const donde = async (ella = ana) => {
    const c = await miCuenta(ella)
    const tokens = (l?: Array<{ trackingToken: string }>) => (l ?? []).map(x => x.trackingToken)
    return { apuntados: tokens(c.apuntados), pedidos: tokens(c.pedidos.items), total: c.pedidos.total }
  }
  const A_LAS_9 = { hora: a('09:00').toISOString(), clase: 'Yoga' }

  beforeAll(async () => {
    await m.ponerTienda()
    await m.ajustar(ADMITE_SALIDAS)
    shake = await m.bebida('Shakes')
    // La devolución de un cobro en efectivo pide turno.
    await prisma.shift.create({ data: { venueId: m.venueId, staffId: m.staffId!, startTime: new Date(), status: 'OPEN', startingCash: 0 } })
  })
  beforeEach(async () => {
    jest.clearAllMocks()
    ana = await m.conTelefono()
  })
  afterEach(() => jest.restoreAllMocks()) // sólo los espías; los dobles del archivo siguen

  describe('el seguimiento', () => {
    it('un guardado normal, y su folio: sin el campo `salida` y con el plazo de siempre', async () => {
      const g = await normal()
      const antes = await seguir(g)
      expect(Object.keys(antes)).toEqual(['folio', 'status', 'valeHasta', 'abrimos', 'total', 'lines', 'venueTimezone'])
      expect(antes.valeHasta).toBe(g.valeHasta.toISOString())
      await llega(g)
      const folio = await seguir(g)
      expect(folio).toMatchObject({ orderNumber: g.folio, acceptDeadlineAt: a('08:25').toISOString() })
      for (const nuevo of ['salida', 'enEspera']) expect(folio).not.toHaveProperty(nuevo)
    })

    it('🔴 dice la zona del negocio: el guardado normal y el de salida, lo que contesta cancelar y, como siempre, la cuenta', async () => {
      const [sueltos, deSalida] = [
        [await normal(), await normal()],
        [await pedido(), await pedido()],
      ]
      const venueTimezone = 'America/Tijuana'
      await prisma.venue.update({ where: { id: m.venueId }, data: { timezone: venueTimezone } })
      try {
        for (const [seCancela, llegaria] of [sueltos, deSalida]) {
          expect(await seguir(seCancela)).toMatchObject({ folio: seCancela.folio, venueTimezone })
          expect(await cancelarDesdeSeguimiento(m.venueId, seCancela.trackingToken, a('06:00'))).toMatchObject({
            guardado: { folio: seCancela.folio, status: 'CANCELADO', venueTimezone },
          })
          await llega(llegaria)
          expect(await seguir(llegaria)).toMatchObject({ orderNumber: llegaria.folio, venueTimezone })
        }
      } finally {
        await prisma.venue.update({ where: { id: m.venueId }, data: { timezone: TZ } })
      }
    })

    it('🔴 movieron la clase: dice la hora nueva sin que corra ningún trabajo, guardado y ya como folio', async () => {
      const [una, otra] = [await clase(a('08:00')), await clase(a('08:00'))]
      const [g, conFolio] = [await pedido(una), await pedido(otra)]
      await llega(conFolio)
      expect(await seguir(g)).toMatchObject({ status: 'GUARDADO', salida: A_LAS_9, valeHasta: a('21:00').toISOString() })
      expect(await seguir(conFolio)).toMatchObject({ salida: A_LAS_9, acceptDeadlineAt: a('09:30').toISOString() })

      for (const s of [una, otra]) await mover(s, a('18:00'))
      const salida = { hora: a('19:00').toISOString(), clase: 'Yoga' }
      expect(await seguir(g, a('12:00'))).toMatchObject({ status: 'GUARDADO', salida, valeHasta: a('21:00').toISOString() })
      expect(await seguir(conFolio)).toMatchObject({
        status: 'PENDING_ACCEPTANCE',
        salida,
        acceptDeadlineAt: a('19:30').toISOString(),
      })
    })

    it('un folio que ya no está por pagar: el plazo de su columna, sin leerlo otra vez, y la salida de hoy', async () => {
      const sesion = await clase(a('08:00'))
      const g = await pedido(sesion)
      const { orderId } = await llega(g)
      await payCashOrder(m.venueId, orderId!, { amount: 10_000, tip: 0, staffId: m.staffId!, idempotencyKey: randomUUID() })
      await saleASuHora(orderId!)
      await mover(sesion, a('18:00'))
      const plazos = jest.spyOn(proyeccion, 'plazosDeFolios')
      expect(await seguir(g)).toMatchObject({
        status: 'ACCEPTED',
        acceptDeadlineAt: a('09:30').toISOString(),
        salida: { hora: a('19:00').toISOString(), clase: 'Yoga' },
      })
      expect(plazos).not.toHaveBeenCalled()
    })

    it('la mueven a una hora sin barra → sigue apuntado, con su salida', async () => {
      const sesion = await clase(a('08:00'))
      const g = await pedido(sesion)
      await mover(sesion, a('20:15'))
      expect(await seguir(g)).toMatchObject({ status: 'GUARDADO', salida: { hora: a('21:15').toISOString(), clase: 'Yoga' } })
    })

    it('🔴 la clase se canceló: CANCELADO, sin esperar al trabajo y después de él; un folio abierto sigue por pagar, 30 min desde que llegó', async () => {
      const sesion = await clase(a('08:00'))
      const [g, conFolio] = [await pedido(sesion), await pedido(sesion)]
      await llega(conFolio)
      await cancelClassSession(m.venueId, sesion.id)
      const cancelado = await seguir(g)
      expect(cancelado).toMatchObject({ status: 'CANCELADO', valeHasta: a('06:00').toISOString() })
      expect(cancelado).not.toHaveProperty('salida')
      await ajustarSalidas(() => a('06:00'))
      expect(await prisma.onlineOrderGuardado.findUniqueOrThrow({ where: { id: g.id } })).toMatchObject({ status: 'CANCELADO' })
      expect(await seguir(g)).toEqual(cancelado)

      const folio = await seguir(conFolio)
      expect(folio).toMatchObject({ status: 'PENDING_ACCEPTANCE', acceptDeadlineAt: a('08:25').toISOString() })
      expect(folio).not.toHaveProperty('salida')
    })

    it('cerró la barra de ese día → VENCIDO, sin esperar al trabajo', async () => {
      const g = await pedido()
      expect(await seguir(g, a('20:59'))).toMatchObject({ status: 'GUARDADO' })
      expect(await seguir(g, a('21:00'))).toMatchObject({ status: 'VENCIDO', valeHasta: a('21:00').toISOString() })
    })

    describe('🔴 la clase es de quien tiene la reserva de hoy, no de quien recibió la cuenta', () => {
      const ligas: Array<[string, (orderId: string, ella: Clienta) => Promise<unknown>]> = [
        ['la TPV (sólo la primaria)', (orderId, ella) => addCustomerToOrder(m.venueId, orderId, ella.id, m.staffId)],
        [
          'el POS o el panel (`Order.customerId`)',
          (orderId, ella) => prisma.order.update({ where: { id: orderId }, data: { customerId: ella.id } }),
        ],
      ]

      /** La TPV pone la primaria y después el POS le escribe otra a `Order.customerId`, por el que lista «Mis pedidos». */
      const conDosFichas = async (orderId: string, primaria: Clienta, delPos: Clienta) => {
        await addCustomerToOrder(m.venueId, orderId, primaria.id, m.staffId)
        await attachCustomerToOrder(m.venueId, orderId, delPos.id, m.staffId)
        expect(await prisma.order.findUniqueOrThrow({ where: { id: orderId }, select: CLIENTA_ID_SELECT })).toEqual({
          customerId: delPos.id,
          orderCustomers: [{ customerId: primaria.id }],
        })
      }
      const unaDeLasDos: typeof ligas = [
        ['el POS, con ella de primaria', (orderId, otra) => conDosFichas(orderId, ana, otra)],
        ['la TPV, con ella en `Order.customerId`', (orderId, otra) => conDosFichas(orderId, otra, ana)],
      ]

      it.each([...ligas, ...unaDeLasDos])('ligada a otra desde %s → sin la clase, y con todo lo demás', async (_desde, ligar) => {
        const g = await pedido()
        await ligar(await llegaSinFicha(g), await m.conTelefono())
        const folio = await seguir(g)
        expect(folio).toMatchObject({
          orderNumber: g.folio,
          total: 100,
          status: 'PENDING_ACCEPTANCE',
          acceptDeadlineAt: a('09:30').toISOString(),
        })
        expect(folio).not.toHaveProperty('salida')
        // Ya pagado y esperando su hora, tampoco: ni la hora a la que sale ni por qué revisarlo. Sólo que todavía no se prepara.
        const { id: orderId } = await prisma.order.findFirstOrThrow({ where: { venueId: m.venueId, orderNumber: g.folio } })
        await cobrar(orderId)
        for (const antes of ['pagado', 'esperando']) {
          if (antes === 'esperando') await acepta(orderId, '07:55')
          const ya = await seguir(g)
          expect(ya).toMatchObject({ status: antes === 'pagado' ? 'PENDING_ACCEPTANCE' : 'ACCEPTED', paid: true, enEspera: true })
          expect(ya).not.toHaveProperty('salida')
        }
        await saleASuHora(orderId)
        expect(await seguir(g)).not.toHaveProperty('enEspera')
      })

      it.each(ligas)('sin ligar a nadie, o a ella misma desde %s → la dice, como hoy', async (_desde, ligar) => {
        const g = await pedido()
        const orderId = await llegaSinFicha(g)
        expect(await seguir(g)).toMatchObject({ salida: A_LAS_9 })
        await ligar(orderId, ana)
        expect(await seguir(g)).toMatchObject({ salida: A_LAS_9 })
      })

      it('ella cambió su reserva a otra clase → la dice, con la de hoy', async () => {
        const g = await pedido()
        await llega(g)
        await m.cambiar(g.salidaDeReservaId!, (await clase(a('12:00'))).id)
        expect(await seguir(g)).toMatchObject({ orderNumber: g.folio, salida: { hora: a('13:00').toISOString(), clase: 'Yoga' } })
      })
    })
  })

  describe('🔴 ya pagado y esperando su hora: el seguimiento y «Mi cuenta» le dicen lo mismo', () => {
    const ESPERA = { ...A_LAS_9, sale: a('08:45').toISOString() }
    /** Lo que ve de ese pedido en cada pantalla, reducido a lo que cambia mientras espera. */
    const ve = async (g: { trackingToken: string }, now = a('08:00')) => {
      const s = await seguir(g, now)
      const c = (await miCuenta()).pedidos.items.find((x: { trackingToken: string }) => x.trackingToken === g.trackingToken)
      return {
        seguimiento: { estado: s.status, pagado: s.paid, devuelto: !!s.refundedAt, salida: s.salida, enEspera: s.enEspera },
        miCuenta: { estado: c.estado, pagado: c.pagado, devuelto: !!c.refundedAt, salida: c.salida, enEspera: c.enEspera },
      }
    }
    const enLasDos = (estado: string, salida: unknown, mas: { pagado?: false; enEspera?: true } = {}) => {
      const igual = { estado, pagado: true, devuelto: false, salida, enEspera: undefined, ...mas }
      return { seguimiento: igual, miCuenta: igual }
    }
    const TODAVIA_NO = { enEspera: true } as const
    const pagado = async (sesion?: Awaited<ReturnType<typeof clase>>) => {
      const g = await pedido(sesion)
      const orderId = (await llega(g)).orderId!
      await cobrar(orderId)
      return { g, orderId }
    }
    const esperando = async (sesion?: Awaited<ReturnType<typeof clase>>) => {
      const p = await pagado(sesion)
      await acepta(p.orderId, '07:55')
      expect(await prisma.onlineOrder.findUniqueOrThrow({ where: { orderId: p.orderId } })).toMatchObject({ status: 'AWAITING_ARRIVAL' })
      return p
    }

    it('de «sin pagar» a «Entregado»: con la hora a la que sale sólo mientras espera, y desde que paga no lo puede cancelar', async () => {
      const g = await pedido()
      const orderId = (await llega(g)).orderId!
      expect(await ve(g)).toEqual(enLasDos('PENDING_ACCEPTANCE', A_LAS_9, { pagado: false }))
      expect(await seguir(g)).toMatchObject({ canCancel: true })

      await cobrar(orderId)
      expect(await ve(g)).toEqual(enLasDos('PENDING_ACCEPTANCE', ESPERA, TODAVIA_NO))
      expect(await seguir(g)).toMatchObject({ canCancel: false })
      await acepta(orderId, '07:55')
      expect(await ve(g)).toEqual(enLasDos('ACCEPTED', ESPERA, TODAVIA_NO))
      expect(await seguir(g)).toMatchObject({ canCancel: false, estimatedReadyAt: null })

      await saleASuHora(orderId)
      expect(await ve(g)).toEqual(enLasDos('ACCEPTED', A_LAS_9))
      expect(await markOnlineOrderDelivered({ venueId: m.venueId, orderId, staffId: m.staffId! })).toMatchObject({ outcome: 'OK' })
      const [entregado, terminado] = [enLasDos('COMPLETED', A_LAS_9), enLasDos('COMPLETED', undefined)]
      expect(await ve(g)).toEqual({ ...entregado, miCuenta: terminado.miCuenta }) // «Mi cuenta» sólo la dice mientras no termina
    })

    it('pagado cuando ya le toca: sin la hora a la que sale', async () => {
      const { g } = await pagado()
      expect(await seguir(g, a('08:44'))).toMatchObject({ salida: ESPERA, enEspera: true })
      const yaLeToca = await seguir(g, a('08:45'))
      expect(yaLeToca.salida).toEqual(A_LAS_9)
      expect(yaLeToca).not.toHaveProperty('enEspera')
    })

    it('le cancelan la clase ya pagada, aceptada o no: conserva su hora y le dice por qué hablar con la barra; si paga después, ya le toca', async () => {
      const [una, otra] = [await clase(a('08:00')), await clase(a('08:00'))]
      const [{ g }, sinAceptar, despues] = [await esperando(una), await pagado(otra), await pedido(otra)]
      const orderId = (await llega(despues)).orderId!
      for (const s of [una, otra]) await cancelClassSession(m.venueId, s.id)
      const suHora = { ...ESPERA, motivo: 'CLASE_CANCELADA' }
      expect(await ve(g)).toEqual(enLasDos('ACCEPTED', suHora, TODAVIA_NO))
      expect(await ve(sinAceptar.g)).toEqual(enLasDos('PENDING_ACCEPTANCE', suHora, TODAVIA_NO))
      await cobrar(orderId)
      expect(await ve(despues)).toEqual(enLasDos('PENDING_ACCEPTANCE', undefined))
    })

    it('🔴 le cancelaron la clase y salió a su hora: la barra lo confirma con ella, y sigue leyendo su aviso hasta que está listo', async () => {
      const sesion = await clase(a('08:00'))
      const [aSuHora, yaMismo] = [await esperando(sesion), await esperando(sesion)]
      await cancelClassSession(m.venueId, sesion.id)
      await saleASuHora(aSuHora.orderId)
      expect(await ve(aSuHora.g, a('08:50'))).toEqual(enLasDos('ACCEPTED', { ...ESPERA, motivo: 'CLASE_CANCELADA' }, TODAVIA_NO))
      const quien = { venueId: m.venueId, staffId: m.staffId! }
      expect(await markOnlineOrderReady({ ...quien, orderId: aSuHora.orderId })).toMatchObject({ outcome: 'OK' })
      expect(await ve(aSuHora.g, a('08:50'))).toEqual(enLasDos('READY', undefined))
      // Con «Preparar ya» ella está en la barra: como siempre.
      expect(await prepararYaMismo({ ...quien, orderId: yaMismo.orderId })).toMatchObject({ outcome: 'OK' })
      expect(await ve(yaMismo.g)).toEqual(enLasDos('ACCEPTED', undefined))
    })

    it('la mueven a una hora sin barra: sale cuando abra, y le dice por qué hablar con la barra', async () => {
      const sesion = await clase(a('08:00'))
      const { g } = await esperando(sesion)
      await mover(sesion, a('20:15'))
      const salida = { hora: a('21:15').toISOString(), clase: 'Yoga', sale: a('07:00', 1).toISOString(), motivo: 'BARRA_CERRADA' }
      expect(await ve(g)).toEqual(enLasDos('ACCEPTED', salida, TODAVIA_NO))
    })

    it('le devolvieron una parte: sigue esperando, sin ningún motivo (la devolución la lee en su propio campo); ya soltado, como siempre', async () => {
      const { g, orderId } = await esperando()
      await devolver(orderId, 4_000)
      expect(await ve(g)).toEqual(enLasDos('ACCEPTED', ESPERA, TODAVIA_NO))
      await saleASuHora(orderId)
      expect(await ve(g, a('08:50'))).toEqual(enLasDos('ACCEPTED', A_LAS_9))
    })

    const soltado = async (despues: (a: { venueId: string; orderId: string; staffId: string }) => Promise<unknown> = async () => {}) => {
      const p = await esperando()
      await saleASuHora(p.orderId)
      await despues({ venueId: m.venueId, orderId: p.orderId, staffId: m.staffId! })
      return p
    }
    it.each<[string, () => ReturnType<typeof pagado>, string]>([
      ['y todavía sin aceptar', pagado, 'COMPLETED'],
      ['y esperando', esperando, 'COMPLETED'],
      ['ya en la barra', soltado, 'ACCEPTED'],
      ['después de «Listo»', () => soltado(markOnlineOrderReady), 'READY'],
      ['después de «Entregado»', () => soltado(markOnlineOrderDelivered), 'COMPLETED'],
    ])(
      '🔴 devuelto completo %s: se ve como lo deja el cierre, con la hora de esa devolución, sin lo que sumó y sin la hora a la que sale',
      async (_caso, hasta, enLaCaja) => {
        const { g, orderId } = await hasta()
        await prisma.loyaltyConfig.create({ data: { venueId: m.venueId, active: true } })
        await prisma.loyaltyTransaction.create({ data: { customerId: ana.id, orderId, type: 'EARN', points: 42 } })
        try {
          expect(await seguir(g)).toMatchObject({ lealtad: { puntos: 42 }, refundedAt: null })
          await devolver(orderId)
          const { createdAt } = await prisma.payment.findFirstOrThrow({ where: { orderId, type: 'REFUND' } })
          const refundedAt = createdAt.toISOString()
          const completo = async () => ({ folio: await seguir(g), renglon: (await miCuenta()).pedidos.items[0] })
          const antes = await completo()
          expect(antes.folio).toMatchObject({ status: 'COMPLETED', refundedAt, lealtad: null, canCancel: false })
          expect(antes.folio.salida).toEqual(A_LAS_9)
          expect(antes.renglon).toMatchObject({ folio: g.folio, estado: 'COMPLETED', refundedAt })
          expect(antes.renglon).not.toHaveProperty('salida')
          for (const x of [antes.folio, antes.renglon]) expect(x).not.toHaveProperty('enEspera')
          // La pasada cierra al que esperaba; el que ya salió se queda como lo tiene la caja. Ella lee lo mismo.
          await acepta(orderId, '07:56')
          expect(await prisma.onlineOrder.findUniqueOrThrow({ where: { orderId } })).toMatchObject({ status: enLaCaja })
          expect(await completo()).toEqual(antes)
        } finally {
          await prisma.loyaltyConfig.delete({ where: { venueId: m.venueId } })
        }
      },
    )

    it.each<[string, () => ReturnType<typeof pagado>]>([
      ['ya en la barra', soltado],
      ['después de «Listo»', () => soltado(markOnlineOrderReady)],
      ['después de «Entregado»', () => soltado(markOnlineOrderDelivered)],
    ])('🔴 «Cambio» de todo el pedido %s: no le regresaron dinero, se lee como siempre y no «Devuelto»', async (_caso, hasta) => {
      const { g, orderId } = await hasta()
      const todo = async () => ({ folio: await seguir(g), renglon: (await miCuenta()).pedidos.items[0] })
      const antes = await todo()
      await devolver(orderId)
      // Como lo escribe el «Cambio» en la venta original.
      await prisma.payment.updateMany({
        where: { orderId, type: 'REFUND' },
        data: { processorData: { exchange: { exchangeId: 'itest', role: 'CREDIT' } } },
      })
      expect(await todo()).toEqual(antes)
    })

    it('🔴 la cuenta ligada a otra persona: en «Mi cuenta» y en el seguimiento dice que todavía no se prepara, sin la clase de ella', async () => {
      const beto = await m.conTelefono()
      const { g, orderId } = await esperando()
      await prisma.order.update({ where: { id: orderId }, data: { customerId: beto.id } })
      const enSuCuenta = async () => (await miCuenta(beto)).pedidos.items[0]
      expect(await enSuCuenta()).toMatchObject({ folio: g.folio, estado: 'ACCEPTED', pagado: true, enEspera: true })
      expect(await seguir(g)).toMatchObject({ status: 'ACCEPTED', paid: true, enEspera: true })
      for (const x of [await enSuCuenta(), await seguir(g)]) expect(x).not.toHaveProperty('salida')
      await saleASuHora(orderId)
      for (const x of [await enSuCuenta(), await seguir(g)]) expect(x).not.toHaveProperty('enEspera')
    })

    it('el que espera sin ser de salida (hz:be9ff982:D1) tampoco enseña ese estado: ya pagado, sólo que todavía no se prepara', async () => {
      const g = await normal()
      const orderId = (await llega(g)).orderId!
      const espera = () => prisma.onlineOrder.update({ where: { orderId }, data: { status: 'AWAITING_ARRIVAL' } })
      await espera()
      expect(await ve(g)).toEqual(enLasDos('ACCEPTED', undefined, { pagado: false }))
      await cobrar(orderId)
      await espera()
      expect(await ve(g)).toEqual(enLasDos('ACCEPTED', undefined, TODAVIA_NO))
    })

    it('uno normal no lee nada de más; con uno de salida o con varios, «Mi cuenta» hace las mismas dos lecturas', async () => {
      const lecturas = async (leer: () => Promise<unknown>) => {
        mockOperaciones.length = 0
        await leer()
        return [...mockOperaciones].sort()
      }
      const g = await normal()
      await cobrar((await llega(g)).orderId!)
      const [seguimiento, cuenta] = [await lecturas(() => seguir(g)), await lecturas(() => listarMisPedidos(m.venueId, ana.id, {}))]
      expect(seguimiento).toEqual(['OnlineOrder.findUnique', 'LoyaltyConfig.findUnique'].sort())
      expect(cuenta).toEqual(['$queryRaw', '$queryRaw', 'OnlineOrder.findMany'])
      expect(await ve(g)).toEqual(enLasDos('PENDING_ACCEPTANCE', undefined))
      const queda = (x: typeof g, status: OnlineOrderStatus) =>
        prisma.onlineOrder.updateMany({ where: { trackingToken: x.trackingToken }, data: { status } })
      for (const status of ['ACCEPTED', 'READY', 'COMPLETED'] as const) {
        await queda(g, status)
        expect(await lecturas(() => seguir(g))).toEqual(seguimiento)
        expect(await lecturas(() => listarMisPedidos(m.venueId, ana.id, {}))).toEqual(cuenta)
        expect(await ve(g)).toEqual(enLasDos(status, undefined))
      }

      const { g: deSalida } = await esperando()
      const conUno = await lecturas(() => listarMisPedidos(m.venueId, ana.id, {}))
      expect(conUno).toEqual([...cuenta, '$queryRaw', '$queryRaw'].sort())
      expect(await lecturas(() => seguir(deSalida))).toEqual([...seguimiento, '$queryRaw', '$queryRaw'].sort())
      // Ya soltado o entregado, las mismas; cerrado sin entregarse, su clase y nada más.
      for (const status of ['ACCEPTED', 'READY', 'COMPLETED'] as const) {
        await queda(deSalida, status)
        expect(await lecturas(() => seguir(deSalida))).toEqual([...seguimiento, '$queryRaw', '$queryRaw'].sort())
        expect(await lecturas(() => listarMisPedidos(m.venueId, ana.id, {}))).toEqual(conUno)
      }
      await queda(deSalida, 'CANCELLED_BY_STAFF')
      expect(await lecturas(() => seguir(deSalida))).toEqual([...seguimiento, '$queryRaw'].sort())
      expect(await lecturas(() => listarMisPedidos(m.venueId, ana.id, {}))).toEqual(cuenta)
      expect(await ve(deSalida)).toEqual({
        seguimiento: enLasDos('CANCELLED_BY_STAFF', A_LAS_9).seguimiento,
        miCuenta: enLasDos('CANCELLED_BY_STAFF', undefined).miCuenta,
      })
      await esperando()
      await pagado()
      expect(await lecturas(() => listarMisPedidos(m.venueId, ana.id, {}))).toEqual(conUno)
    })
  })

  describe('«Mi cuenta»', () => {
    it('🔴 apuntado una vez, con su hora de hoy; tras «Ya llegó», sólo en pedidos', async () => {
      const sesion = await clase(a('08:00'))
      const g = await pedido(sesion)
      const apuntado = { trackingToken: g.trackingToken, folio: g.folio, total: 100, salida: A_LAS_9 }
      expect(await miCuenta()).toMatchObject({ apuntados: [apuntado], pedidos: { items: [], total: 0, nextCursor: null } })
      await mover(sesion, a('10:00'))
      expect((await miCuenta()).apuntados).toEqual([{ ...apuntado, salida: { hora: a('11:00').toISOString(), clase: 'Yoga' } }])

      await llega(g)
      const despues = await miCuenta()
      expect(despues).not.toHaveProperty('apuntados')
      expect(despues.pedidos).toMatchObject({
        items: [{ folio: g.folio, trackingToken: g.trackingToken, total: 100, pagado: false }],
        total: 1,
      })
    })

    it('un guardado normal no sale en ninguna lista, como hoy, ni el que quedó sin ficha: la respuesta no trae `apuntados`', async () => {
      await normal()
      await llegaSinFicha(await normal())
      const c = await miCuenta()
      expect(c).not.toHaveProperty('apuntados')
      expect(c.pedidos).toEqual({ items: [], total: 0, nextCursor: null })
    })

    it('🔴 sólo los de su ficha: ni los de otra, ni en otro negocio', async () => {
      const beto = await m.conTelefono()
      const [deAna, sinFicha] = [await pedido(), await pedido()]
      await llegaSinFicha(sinFicha)
      expect(await donde(beto)).toEqual({ apuntados: [], pedidos: [], total: 0 })
      expect(await donde()).toEqual({ apuntados: [deAna.trackingToken], pedidos: [sinFicha.trackingToken], total: 1 })
      expect(await listarMisPedidos(m.otroVenueId, ana.id, {})).toEqual({ items: [], total: 0, nextCursor: null })
    })

    it('los que ya no están vivos no salen: clase cancelada, cancelado por ella, o ya cerró la barra de su día; en espera por falta de barra, sí', async () => {
      const cancelada = await clase(a('08:00'))
      await pedido(cancelada)
      await cancelClassSession(m.venueId, cancelada.id)
      const suyo = await pedido()
      await prisma.onlineOrderGuardado.update({ where: { id: suyo.id }, data: { status: 'CANCELADO_POR_CLIENTA', cerradoAt: new Date() } })
      await pedido(await clase(a('08:00', -2)))
      expect((await donde()).apuntados).toEqual([])

      const sinBarra = await clase(a('08:00'))
      const g = await pedido(sinBarra)
      await mover(sinBarra, a('20:15'))
      expect((await miCuenta()).apuntados).toMatchObject([{ folio: g.folio, salida: { hora: a('21:15').toISOString() } }])
    })

    it('a lo más 20, por la hora de salida de hoy, con dos lecturas en total sean cuantos sean', async () => {
      /** Todo lo que «Mi cuenta» le pregunta a la base. */
      const lecturas = async () => {
        mockOperaciones.length = 0
        await miCuenta()
        return [...mockOperaciones].sort()
      }
      const sinNada = await lecturas()
      expect(sinNada.filter(o => o === 'OnlineOrderGuardado.findMany')).toHaveLength(1)
      const movida = await clase(a('07:00'))
      const primero = await pedido(movida)
      const resto = []
      for (let i = 0; i < 20; i++) resto.push(await pedido(await clase(new Date(a('08:00').getTime() + (20 - i) * 60_000))))
      await mover(movida, a('16:00'))
      expect((await donde()).apuntados).toEqual(resto.reverse().map(g => g.trackingToken))
      // Con 21, sólo dos más que sin nada: la de sus clases y la de los nombres de sus servicios (hz:3b3000c9:D5), juntos.
      expect(await lecturas()).toEqual([...sinNada, '$queryRaw', 'Product.findMany'].sort())
      await prisma.onlineOrderGuardado.delete({ where: { id: resto[0].id } })
      expect((await donde()).apuntados[19]).toBe(primero.trackingToken)
    })

    describe('convertido sin ficha', () => {
      it('🔴 sigue en «Mis pedidos», una sola vez, también pagado y después de «Entregado»', async () => {
        const g = await pedido()
        const orderId = await llegaSinFicha(g)
        const una = { apuntados: [], pedidos: [g.trackingToken], total: 1 }
        expect(await donde()).toEqual(una)
        await payCashOrder(m.venueId, orderId, { amount: 10_000, tip: 0, staffId: m.staffId!, idempotencyKey: randomUUID() })
        await listFolios({ venueId: m.venueId }) // la caja lo ve pagado y espera su hora
        expect(await donde()).toEqual(una)
        await saleASuHora(orderId)
        expect(await donde()).toEqual(una)
        expect(await markOnlineOrderDelivered({ venueId: m.venueId, orderId, staffId: m.staffId! })).toMatchObject({ outcome: 'OK' })
        expect(await donde()).toEqual(una)
        expect((await miCuenta()).pedidos.items).toMatchObject([{ folio: g.folio, estado: 'COMPLETED', pagado: true, total: 100 }])
      })

      it('🔴 la TPV liga a ella misma → sale una sola vez, también con acompañante; liga a otra persona → la venta ya no es suya y deja de verla', async () => {
        const beto = await m.conTelefono()
        const [suya, ajena] = [await pedido(), await pedido()]
        const [deElla, deOtro] = [await llegaSinFicha(suya), await llegaSinFicha(ajena)]
        const ligar = (orderId: string, ella: Clienta) => addCustomerToOrder(m.venueId, orderId, ella.id, m.staffId)
        await ligar(deElla, ana)
        await ligar(deElla, beto)
        await ligar(deOtro, beto)
        // La TPV sólo escribe la liga primaria: `Order.customerId` sigue nulo en las dos.
        expect(await prisma.order.count({ where: { id: { in: [deElla, deOtro] }, customerId: null } })).toBe(2)
        expect(await donde()).toEqual({ apuntados: [], pedidos: [suya.trackingToken], total: 1 })
      })

      it('el POS liga a ella misma, que además escribe `Order.customerId` → una sola vez', async () => {
        const g = await pedido()
        const orderId = await llegaSinFicha(g)
        await attachCustomerToOrder(m.venueId, orderId, ana.id, m.staffId)
        expect(await prisma.order.findUniqueOrThrow({ where: { id: orderId } })).toMatchObject({ customerId: ana.id })
        expect(await donde()).toEqual({ apuntados: [], pedidos: [g.trackingToken], total: 1 })
      })

      it('le cambian la clienta por otra (el POS y el panel sólo escriben `Order.customerId`) → es de esa otra', async () => {
        const beto = await m.conTelefono()
        const g = await pedido()
        await prisma.order.update({ where: { id: await llegaSinFicha(g) }, data: { customerId: beto.id } })
        expect([(await donde()).pedidos, (await donde(beto)).pedidos]).toEqual([[], [g.trackingToken]])
      })

      it('se pagina junto con los demás: cada uno una vez, del más nuevo al más viejo, y el total los cuenta', async () => {
        const esperados: string[] = []
        for (let i = 0; i < 5; i++) {
          const g = await pedido()
          if (i % 2) await llega(g)
          else await llegaSinFicha(g)
          esperados.unshift(g.trackingToken)
        }
        const vistos: string[] = []
        let cursor: string | undefined
        do {
          const p = await listarMisPedidos(m.venueId, ana.id, { cursor, limit: 2 })
          expect(p.total).toBe(5)
          vistos.push(...p.items.map(x => x.trackingToken))
          cursor = p.nextCursor ?? undefined
        } while (cursor)
        expect(vistos).toEqual(esperados)
      })
    })

    describe('🔴 la caja toca «Ya llegó» mientras se lee → sale en una de las dos listas, nunca en ninguna ni en las dos', () => {
      const enUna = async (g: { trackingToken: string }) => {
        const d = await donde()
        expect([...d.apuntados, ...d.pedidos]).toEqual([g.trackingToken])
      }

      it.each([
        ['con su ficha', llega],
        ['sin su ficha', llegaSinFicha],
      ])('justo después de leer lo apuntado, %s', async (_caso, convertir) => {
        const g = await pedido()
        const real = proyeccion.plazosDeSalida
        jest.spyOn(proyeccion, 'plazosDeSalida').mockImplementationOnce(async (...x) => {
          const leido = await real(...x)
          await convertir(g)
          return leido
        })
        await enUna(g)
        expect(await prisma.onlineOrderGuardado.findUniqueOrThrow({ where: { id: g.id } })).toMatchObject({ status: 'LLEGO' })
      })

      it('justo después de leer los pedidos', async () => {
        const g = await pedido()
        const real = prisma.$queryRaw.bind(prisma) as (...x: unknown[]) => Promise<unknown>
        let falta = true
        jest.spyOn(prisma, '$queryRaw').mockImplementation((async (...x: [{ sql?: string }]) => {
          const leido = await real(...x)
          if (falta && x[0].sql?.includes('"OnlineOrder" oo') && !x[0].sql.includes('count(*)')) {
            falta = false
            await llega(g)
          }
          return leido
        }) as never)
        await enUna(g)
        expect(falta).toBe(false)
        expect(await prisma.onlineOrderGuardado.findUniqueOrThrow({ where: { id: g.id } })).toMatchObject({ status: 'LLEGO' })
      })
    })

    it('si lo apuntado no se puede leer, lo demás sale como hoy, con su aviso en el log', async () => {
      const [conFolio] = [await pedido(), await pedido()]
      await llega(conFolio)
      jest.spyOn(proyeccion, 'plazosDeSalida').mockRejectedValueOnce(new Error('boom'))
      const c = await miCuenta()
      expect(c).not.toHaveProperty('apuntados')
      expect(c.pedidos.items).toMatchObject([{ trackingToken: conFolio.trackingToken }])
      expect(c.reservations.upcoming.length).toBeGreaterThan(0)
      const avisos = (jest.mocked(logger.warn).mock.calls as unknown as Array<[string]>).map(([texto]) => texto)
      expect(avisos.filter(t => t.includes('[MiCuenta]'))).toEqual([expect.stringContaining('«apuntados»')])
    })
  })
})
