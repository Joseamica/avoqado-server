/**
 * Integración (base REAL desechable) — Shake al salir de clase (hz:a5bfc2b4:D1): el papel, la pantalla de cocina y lo que dicen cuando el
 * pedido se suelta solo. Nadie está cobrando en ese momento: su papel lo saca cualquier caja que lea la lista.
 *
 * El reloj: las clases son de MAÑANA (`a('08:00')`: sale a las 9:00 y se prepara a las 8:45) y cada lectura dice a qué hora ocurre. «Preparar
 * ya», las rutas de las cajas y el armado de la comanda leen el de verdad.
 */
// La sesión (el JWT) la dan las cabeceras de la prueba; el puesto, el permiso y la sucursal se resuelven de verdad en la base.
jest.mock('@/middlewares/authenticateToken.middleware', () => ({
  __esModule: true,
  authenticateTokenMiddleware: (req: any, _res: any, next: any) => {
    req.authContext = { userId: req.headers['x-test-staff'], venueId: req.headers['x-test-venue'], role: 'CASHIER' }
    next()
  },
}))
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
// La bitácora que se escribe sin esperarla no llega tarde a la limpieza; la que va dentro de una transacción es la real.
jest.mock('@/services/dashboard/activity-log.service', () => ({
  ...jest.requireActual('@/services/dashboard/activity-log.service'),
  logAction: jest.fn(async () => undefined),
}))
// Cada operación que el cliente de Prisma le manda a la base, también desde una transacción, y el SQL de las crudas.
const mockOperaciones: string[] = []
const mockCrudas: string[] = []
jest.mock('@/utils/baseReiniciada', () => ({
  ...jest.requireActual('@/utils/baseReiniciada'),
  extensionBaseReiniciada: {
    name: 'anota-las-operaciones',
    query: {
      $allOperations: ({ model, operation, args, query }: any) => {
        mockOperaciones.push(model ? `${model}.${operation}` : operation)
        if (operation === '$queryRaw') mockCrudas.push(args.sql)
        return query(args)
      },
    },
  },
}))

import { randomUUID } from 'node:crypto'
import express from 'express'
import request from 'supertest'
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import logger from '@/config/logger'
import socketManager from '@/communication/sockets/managers/socketManager'
import dashboardRouter from '@/routes/dashboard/onlineOrdering.dashboard.routes'
import mobileRouter from '@/routes/mobile/onlineOrders.mobile.routes'
import tpvRouter from '@/routes/tpv/onlineOrders.tpv.routes'
import { authenticateTokenMiddleware } from '@/middlewares/authenticateToken.middleware'
import { cancelClassSession } from '@/services/dashboard/classSession.dashboard.service'
import { issueRefund } from '@/services/dashboard/refund.dashboard.service'
import { armarComandasTrasCommit, authorKitchenTickets } from '@/services/kds/kitchenTicketAuthoring.service'
import { payCashOrder } from '@/services/mobile/order.mobile.service'
import { yaLlego } from '@/services/online-ordering/alLlegar/yaLlego.service'
import { listFolios, syncPaidFolios } from '@/services/online-ordering/folios.service'
import { getInboxOrder, listInbox, type InboxOrder } from '@/services/online-ordering/inbox.service'
import { claimOnlineOrderPrint, confirmOnlineOrderPrinted } from '@/services/online-ordering/printClaim.service'
import type { CartItemInput } from '@/services/online-ordering/quote.service'
import { soltarSalidas } from '@/services/online-ordering/salida/soltarSalidas'
import { generateTrackingToken } from '@/services/online-ordering/trackingToken'
import { prepararYaMismo } from '@/services/online-ordering/transitions.service'
import { formatInTimeZone } from 'date-fns-tz'
import { es } from 'date-fns/locale'
import { ADMITE_SALIDAS, H, TZ, a, mundoDeSalida } from './salida.mundo'

jest.setTimeout(120_000)

const CIEN = 10_000
const CANCELADA = 'Clase cancelada: confirma antes de preparar'
const CON_DEVOLUCION = 'Tiene devolución: revisa qué se prepara'

const cajas = express()
cajas.use(express.json())
cajas.use('/tpv/venues/:venueId/online-orders', tpvRouter)
cajas.use('/pos/venues/:venueId/online-orders', mobileRouter)
cajas.use('/panel/venues/:venueId/online-ordering', authenticateTokenMiddleware, dashboardRouter)
cajas.use((err: any, _req: any, res: any, _next: any) => res.status(err.statusCode ?? 500).json({ code: err.code, error: err.message }))

describe('Shake al salir: el papel, la cocina y sus avisos (integración, base real)', () => {
  const m = mundoDeSalida({ clave: 'papel' })
  const { clase, reserva, mover } = m
  let ana: Awaited<ReturnType<typeof m.conTelefono>>
  let barra = ''
  let shake = ''
  type Sesion = Awaited<ReturnType<typeof clase>>

  /** Las comandas y los vales de inventario que corren tras el commit terminaron. */
  const asentar = async () => {
    while (mockArmados.length > 0) await Promise.all(mockArmados.splice(0))
    const pendientes = () => prisma.inventoryPosting.count({ where: { venueId: m.venueId, status: { in: ['PENDING', 'APPLYING'] } } })
    for (let i = 0; i < 200 && (await pendientes()) > 0; i++) await new Promise(r => setTimeout(r, 25))
  }
  const cobrar = async (orderId: string, centavos: number) => {
    await payCashOrder(m.venueId, orderId, { amount: centavos, tip: 0, staffId: m.staffId!, idempotencyKey: randomUUID() })
    await asentar()
  }
  const devolver = async (orderId: string, centavos: number) => {
    const { id: paymentId } = await prisma.payment.findFirstOrThrow({ where: { orderId }, select: { id: true } })
    await issueRefund({ venueId: m.venueId, paymentId, amount: centavos, reason: 'RETURNED_GOODS', staffId: m.staffId! })
  }
  const aceptar = (orderId: string, hora: Date) => syncPaidFolios({ venueId: m.venueId, orderId }, () => hora)

  /** «Ya llegó» a las 7:55 lo que pidió esa reserva (`null`: un folio de hoy, sin clase): un shake «Sin hielo», y el pedido, «Sin nuez». */
  const llega = async (reservaId: string | null, items: CartItemInput[] = [{ productId: shake, quantity: 1, note: 'Sin hielo' }]) => {
    const g = await m.apuntar(reservaId, { items, nota: 'Sin nuez', customerId: ana.id, telefono: ana.telefono })
    const totalAceptado = `${items.length * 100}.00`
    const r = await yaLlego({ venueId: m.venueId, guardadoId: g.id, staffId: m.staffId!, now: a('07:55'), totalAceptado })
    expect(r.outcome).toBe('OK')
    return r.orderId!
  }
  /** Su folio para la salida de esa clase (de 8:00 a 9:00 si no se da otra), pagado desde las 7:55 y esperando su hora. */
  const esperando = async (sesion?: Sesion, items?: CartItemInput[]) => {
    const { id } = await reserva(sesion ?? (await clase(a('08:00'))), { customerId: ana.id })
    const orderId = await llega(id, items)
    await cobrar(orderId, CIEN * (items?.length ?? 1))
    expect(await aceptar(orderId, a('07:55'))).toBe(1)
    expect((await pedidoDe(orderId)).status).toBe('AWAITING_ARRIVAL')
    return orderId
  }
  /** Uno de hoy, sin clase, ya pagado y en «Por entregar». */
  const folioNormal = async () => {
    const orderId = await llega(null)
    await cobrar(orderId, CIEN)
    await aceptar(orderId, a('07:55'))
    return orderId
  }
  /** La pasada de cada 30 s, a esa hora. */
  const pasada = async (hora: Date) => {
    await soltarSalidas(() => hora)
    await asentar()
  }
  /** Lo que ya salió solo a las 8:45. */
  const soltada = async (sesion?: Sesion, items?: CartItemInput[]) => {
    const orderId = await esperando(sesion, items)
    await pasada(a('08:45'))
    return orderId
  }
  const preparaYa = async (orderId: string) => {
    expect(await prepararYaMismo({ venueId: m.venueId, orderId, staffId: m.staffId! })).toMatchObject({ outcome: 'OK' })
    await asentar()
  }

  const pedidoDe = (orderId: string) => prisma.onlineOrder.findUniqueOrThrow({ where: { orderId } })
  const lista = (now: Date) => listFolios({ venueId: m.venueId, now })
  /** Los pedidos cuyo papel falta, como los leen a esa hora la TPV y el POS. */
  const papel = async (now: Date) => (await lista(now)).comandasPorImprimir.map(c => c.orderId)
  const reclama = (orderId: string, caja: string, now: Date) => claimOnlineOrderPrint(m.venueId, orderId, caja, now)
  /** Su nota y si le falta papel. «Por entregar», el detalle y la bandeja imprimen de ahí, así que siempre dicen lo mismo. */
  const enLasCajas = async (orderId: string, now: Date) => {
    const suyo = (o?: InboxOrder | null) => o && [o.note, o.needsPrint]
    const visto = [
      (await lista(now)).toDeliver.find(o => o.orderId === orderId),
      await getInboxOrder({ venueId: m.venueId, orderId, now }),
      (await listInbox({ venueId: m.venueId, now })).orders.find(o => o.orderId === orderId),
    ].map(suyo)
    expect(visto).toEqual([visto[0], visto[0], visto[0]])
    return visto[0]
  }
  /** Sus comandas en la pantalla de cocina: la nota de cada producto. */
  const enLaPantalla = async (orderId: string) =>
    (
      await prisma.kdsOrder.findMany({
        where: { orderId },
        select: { items: { select: { productName: true, notes: true }, take: 10 } },
        orderBy: { id: 'asc' },
        take: 10,
      })
    ).map(c => Object.fromEntries(c.items.map(i => [i.productName, i.notes])))

  beforeAll(async () => {
    await m.ponerTienda()
    shake = await m.bebida('Shake')
    ana = await m.conTelefono()
    // La devolución en efectivo sale del cajón: pide un turno abierto.
    await prisma.shift.create({ data: { venueId: m.venueId, staffId: m.staffId!, startTime: new Date(), status: 'OPEN', startingCash: 0 } })
    barra = (await prisma.printStation.create({ data: { venueId: m.venueId, name: 'Barra', isDefault: true } })).id
  })
  beforeEach(async () => {
    jest.clearAllMocks()
    ;(socketManager.getServer as jest.Mock).mockReturnValue({ sockets: { sockets: new Map() }, to: () => ({ emit: jest.fn() }) })
    await m.ajustar(ADMITE_SALIDAS)
    await prisma.venue.update({ where: { id: m.venueId }, data: { timezone: TZ } })
    await prisma.printStation.update({
      where: { id: barra },
      data: { hasKitchenDisplay: true, kitchenDisplaySince: new Date(Date.now() - 24 * H) },
    })
    await prisma.onlineOrder.deleteMany({ where: { venueId: m.venueId } })
  })
  afterEach(async () => {
    jest.restoreAllMocks() // sólo los espías; los dobles del archivo siguen
    await asentar()
  })

  describe('el papel', () => {
    it('🔴 en espera, ni en la lista ni la concede el reclamo; soltada sin nadie cobrando, sale en la lista; impresa, ya no', async () => {
      const orderId = await esperando()
      const { orderNumber } = await prisma.order.findUniqueOrThrow({ where: { id: orderId } })
      expect(await papel(a('08:44'))).toEqual([])
      expect(await reclama(orderId, 'caja-1', a('08:44'))).toEqual({ claimed: false })

      await pasada(a('08:45'))
      expect((await lista(a('08:45'))).comandasPorImprimir).toEqual([{ orderId, orderNumber }])
      expect(await enLasCajas(orderId, a('08:45'))).toEqual(['Para la salida de las 09:00 · Sin nuez', true])

      expect(await reclama(orderId, 'caja-1', a('08:45'))).toEqual({ claimed: true })
      expect(await papel(a('08:46'))).toEqual([])
      expect(await papel(a('08:47'))).toEqual([orderId]) // esa caja se apagó sin imprimir: vuelve a los 90 s
      expect(await reclama(orderId, 'caja-2', a('08:47'))).toEqual({ claimed: true, posibleRepetida: true })
      expect(await confirmOnlineOrderPrinted(m.venueId, orderId, 'caja-2', a('08:48'))).toEqual({ ok: true })
      expect(await papel(a('08:50'))).toEqual([])
    })

    it('🔴 la caja que cobró cuando ya tocaba y otra que lee la lista: un solo reclamo ganado', async () => {
      const { id } = await reserva(await clase(a('08:00')), { customerId: ana.id })
      const orderId = await llega(id)
      await cobrar(orderId, CIEN)
      expect(await aceptar(orderId, a('08:50'))).toBe(1)
      expect(await papel(a('08:50'))).toEqual([orderId])
      const reclamos = await Promise.all(['la que cobró', 'la otra'].map(caja => reclama(orderId, caja, a('08:50'))))
      expect(reclamos.filter(r => r.claimed)).toEqual([{ claimed: true }])
    })

    it('soltada hace 2 h: se lista; un minuto después ya no, y sigue en «Por entregar»', async () => {
      const orderId = await soltada()
      expect(await papel(a('10:45'))).toEqual([orderId])
      const tarde = await lista(a('10:46'))
      expect(tarde.comandasPorImprimir).toEqual([])
      expect(tarde.toDeliver.map(o => o.orderId)).toEqual([orderId])
    })

    it('🔴 soltada, devuelta completa en la caja y sin papel todavía: ni lista, ni reclamo, ni «falta imprimir», y su nota lo dice', async () => {
      const orderId = await soltada()
      await devolver(orderId, CIEN)
      expect(await papel(a('08:46'))).toEqual([])
      expect(await enLasCajas(orderId, a('08:46'))).toEqual([`${CON_DEVOLUCION} · Para la salida de las 09:00 · Sin nuez`, false])
      const antes = await pedidoDe(orderId)
      expect(await reclama(orderId, 'caja-1', a('08:46'))).toEqual({ claimed: false })
      expect(await pedidoDe(orderId)).toEqual(antes)
    })

    it('con 200 esperando para la tarde, no dejan fuera a la que ya se soltó ni a la que sigue, y el registro dice que la lectura llegó a su tope', async () => {
      const recortes = () => jest.mocked(logger.warn).mock.calls.filter(([texto]) => String(texto).includes('su tope'))
      const { id: salidaDeReservaId } = await reserva(await clase(a('18:00')))
      const { venueId } = m
      const cuentas = await prisma.order.createManyAndReturn({
        data: Array.from({ length: 200 }, (_, i) => ({ venueId, orderNumber: `TARDE-${i}`, subtotal: 100, taxAmount: 0, total: 100 })),
        select: { id: true },
      })
      await prisma.onlineOrder.createMany({
        data: cuentas.map(c => ({
          venueId,
          orderId: c.id,
          status: 'AWAITING_ARRIVAL' as const,
          paymentMode: 'PAY_AT_PICKUP' as const,
          trackingToken: generateTrackingToken(),
          acceptDeadlineAt: a('19:30'),
          requiresAcceptance: false,
          salidaDeReservaId,
        })),
      })
      const orderId = await esperando()
      await preparaYa(orderId)
      await esperando()
      jest.mocked(logger.warn).mockClear()
      expect(await lista(new Date())).toMatchObject({ comandasPorImprimir: [{ orderId }], proximaSalida: a('08:45').toISOString() })
      expect(recortes()).toEqual([[expect.any(String), { venueId, tope: 200 }]])
      // Con las que caben, nada que decir.
      await prisma.onlineOrder.deleteMany({ where: { venueId, orderId: { in: cuentas.slice(0, 3).map(c => c.id) } } })
      jest.mocked(logger.warn).mockClear()
      await lista(new Date())
      expect(recortes()).toEqual([])
    })

    it('🔴 lo de un negocio no sale en la caja de otro', async () => {
      const orderId = await esperando()
      await preparaYa(orderId)
      await esperando()
      const now = new Date()
      expect(await lista(now)).toMatchObject({ comandasPorImprimir: [{ orderId }], proximaSalida: a('08:45').toISOString() })
      const ajena = await listFolios({ venueId: m.otroVenueId, now })
      expect(ajena).toMatchObject({ comandasPorImprimir: [], pollSeconds: 600 })
      expect(ajena).not.toHaveProperty('proximaSalida')
    })
  })

  describe('cada cuánto pregunta la caja y a qué hora despierta', () => {
    it.each([
      ['apagada', { enabled: false }],
      ['en «Mi equipo»', { requiresAcceptance: true }],
    ])('la tienda %s y nada más en la lista: con una esperando pregunta cada 30 s; sin ella, cada 600', async (_como, queda) => {
      const orderId = await esperando()
      await m.ajustar(queda)
      const TRANQUILA = { showTile: false, counts: { toPay: 0, toDeliver: 0 } }
      expect(await lista(a('08:00'))).toMatchObject({ ...TRANQUILA, pollSeconds: 30, proximaSalida: a('08:45').toISOString() })
      // Devuelta o sin su reserva no da hora, pero la siguiente pasada la mueve: también a 30 s.
      await prisma.onlineOrder.update({ where: { orderId }, data: { salidaDeReservaId: 'ya-no-existe' } })
      const sinHora = await lista(a('08:00'))
      expect(sinHora).toMatchObject({ ...TRANQUILA, pollSeconds: 30 })
      expect(sinHora).not.toHaveProperty('proximaSalida')
      // El mismo estado sin clase es de uno con tarjeta en línea: no es de aquí.
      await prisma.onlineOrder.update({ where: { orderId }, data: { salidaDeReservaId: null } })
      const sinSalidas = await lista(a('08:00'))
      expect(sinSalidas).toMatchObject({ ...TRANQUILA, pollSeconds: 600 })
      expect(sinSalidas).not.toHaveProperty('proximaSalida')
    })

    it('dos esperando: la más próxima; movida la clase, cambia; devuelta completa, no cuenta; ninguna, el campo no viene', async () => {
      const [una, otra] = [await clase(a('08:00')), await clase(a('10:00'))]
      const [, segunda] = [await esperando(una), await esperando(otra)]
      const proxima = async (now: Date) => (await lista(now)).proximaSalida
      expect(await proxima(a('08:00'))).toBe(a('08:45').toISOString())
      await mover(una, a('12:00'))
      expect(await proxima(a('08:00'))).toBe(a('10:45').toISOString())
      await devolver(segunda, CIEN)
      expect(await proxima(a('08:00'))).toBe(a('12:45').toISOString())
      await pasada(a('12:45'))
      expect(await lista(a('12:45'))).not.toHaveProperty('proximaSalida')
    })

    it('🔴 la que no se logra soltar se anuncia 45 s más y luego no le tapa la alarma a la siguiente; sola, la caja sigue a 30 s', async () => {
      await esperando()
      const siguiente = await esperando(await clase(a('10:00')))
      await m.ajustar({ enabled: false })
      const tras = (segundos: number) => new Date(a('08:45').getTime() + segundos * 1000)
      expect((await lista(tras(44))).proximaSalida).toBe(a('08:45').toISOString())
      expect((await lista(tras(46))).proximaSalida).toBe(a('10:45').toISOString())
      await prisma.onlineOrder.delete({ where: { orderId: siguiente } })
      const sola = await lista(tras(46))
      expect(sola).not.toHaveProperty('proximaSalida')
      expect(sola.pollSeconds).toBe(30)
    })

    it.each([
      ['la TPV', '/tpv'],
      ['el POS', '/pos'],
    ])('%s recibe la hora y la comanda por la lista de siempre', async (_caja, base) => {
      const orderId = await esperando()
      await preparaYa(orderId)
      await esperando()
      const r = await request(cajas)
        .get(`${base}/venues/${m.venueId}/online-orders/to-pay`)
        .set('x-test-staff', m.staffId!)
        .set('x-test-venue', m.venueId)
      expect([r.status, r.body.data]).toEqual([
        200,
        expect.objectContaining({
          proximaSalida: a('08:45').toISOString(),
          comandasPorImprimir: [{ orderId, orderNumber: expect.any(String) }],
          toDeliver: [expect.objectContaining({ orderId, status: 'ACCEPTED' })],
        }),
      ])
      expect(r.text).not.toContain('AWAITING_ARRIVAL')
    })
  })

  describe('cada caja y el panel reciben lo suyo, por su ruta de verdad', () => {
    const pide = async (ruta: string, cabeceras: Record<string, string> = {}) => {
      const r = await request(cajas)
        .get(ruta)
        .set({ 'x-test-staff': m.staffId!, 'x-test-venue': m.venueId, ...cabeceras })
      expect(r.status).toBe(200)
      expect(r.text).not.toContain('AWAITING_ARRIVAL')
      return r.body.data
    }
    const NUEVA = { 'x-online-orders-al-llegar': '1', 'x-online-orders-pagados-al-llegar': '1', 'x-online-orders-salida': '1' }
    const INTERMEDIA = { 'x-online-orders-al-llegar': '1', 'x-online-orders-pagados-al-llegar': '1' }
    const VIEJA = {}

    it.each([
      ['la TPV', '/tpv'],
      ['el POS', '/pos'],
    ])(
      '🔴 %s nueva, una intermedia y una vieja en el mismo negocio: la que espera la ve sólo la nueva, y al soltarse su papel sale en las tres',
      async (_caja, base) => {
        const orderId = await esperando()
        const ruta = `${base}/venues/${m.venueId}/online-orders/to-pay`
        const nueva = await pide(ruta, NUEVA)
        expect(nueva.counts).toMatchObject({ toDeliver: 1, enEspera: 1 })
        expect(nueva.toDeliver).toEqual([
          expect.objectContaining({
            orderId,
            status: 'ACCEPTED',
            needsPrint: false,
            esDeSalida: true,
            salida: { hora: a('09:00').toISOString(), clase: 'Yoga', sale: a('08:45').toISOString() },
          }),
        ])
        for (const cabeceras of [INTERMEDIA, VIEJA]) {
          const { counts, toDeliver, comandasPorImprimir } = await pide(ruta, cabeceras)
          expect([counts.toDeliver, toDeliver, comandasPorImprimir]).toEqual([0, [], []])
          expect(counts).not.toHaveProperty('enEspera')
        }

        await preparaYa(orderId)
        for (const cabeceras of [NUEVA, INTERMEDIA, VIEJA]) {
          const { counts, toDeliver, comandasPorImprimir } = await pide(ruta, cabeceras)
          expect([counts.toDeliver, toDeliver.length, comandasPorImprimir.map((c: any) => c.orderId)]).toEqual([1, 1, [orderId]])
          expect(toDeliver[0]).toMatchObject({ orderId, needsPrint: true })
          expect(toDeliver[0]).not.toHaveProperty('salida')
        }
      },
    )

    it('🔴 el panel la recibe con `?salidas=1`, también en la página de «Por entregar»; una pestaña vieja, nunca', async () => {
      const orderId = await esperando()
      const ruta = `/panel/venues/${m.venueId}/online-ordering/orders/to-pay`
      for (const pagina of ['?salidas=1', '?section=toDeliver&salidas=1']) {
        const { counts, toDeliver } = await pide(ruta + pagina)
        expect(counts).toMatchObject({ toDeliver: 1, enEspera: 1 })
        expect(toDeliver).toEqual([
          expect.objectContaining({ orderId, esDeSalida: true, salida: expect.objectContaining({ sale: a('08:45').toISOString() }) }),
        ])
      }
      for (const pagina of ['', '?section=toDeliver']) {
        const { counts, toDeliver } = await pide(ruta + pagina)
        expect([counts, toDeliver]).toEqual([{ toPay: 0, toDeliver: 0, alLlegar: 0, alLlegarCoincidencias: null }, []])
      }
    })
  })

  describe('lo que dicen el papel y la pantalla', () => {
    it.each<[string, (sesion: Sesion, orderId: string) => Promise<unknown>, Date, string, string]>([
      ['le cancelaron la clase', s => cancelClassSession(m.venueId, s.id), a('08:45'), CANCELADA, 'de las 09:00'],
      [
        'su clase quedó con la barra cerrada',
        s => mover(s, a('22:00')),
        a('07:00', 1),
        'Su clase termina con la barra cerrada: confirma antes de preparar',
        `del ${formatInTimeZone(a('22:00'), TZ, 'EEEE d', { locale: es })} a las 23:00`, // sale al abrir, al otro día
      ],
      ['le devolvieron una parte', (_s, orderId) => devolver(orderId, CIEN / 2), a('08:45'), CON_DEVOLUCION, 'de las 09:00'],
    ])('🔴 %s: el aviso va delante de la nota de ella, y en su cuenta no se guarda', async (_caso, pasa, hora, aviso, salida) => {
      const sesion = await clase(a('08:00'))
      const orderId = await esperando(sesion)
      await pasa(sesion, orderId)
      // Quien la abre antes de su hora («Preparar ya») también lo lee; todavía no pide papel.
      expect(await getInboxOrder({ venueId: m.venueId, orderId, now: a('08:00') })).toMatchObject({
        note: `${aviso} · Sin nuez`,
        needsPrint: false,
      })
      await pasada(hora)
      const delante = `${aviso} · Para la salida ${salida}`
      expect(await papel(hora)).toEqual([orderId])
      expect(await enLasCajas(orderId, hora)).toEqual([`${delante} · Sin nuez`, true])
      expect(await enLaPantalla(orderId)).toEqual([{ Shake: `${delante} · Sin hielo` }])
      const cuenta = await prisma.order.findUniqueOrThrow({ where: { id: orderId }, include: { items: true } })
      expect([cuenta.specialRequests, cuenta.items[0].notes]).toEqual(['Sin nuez', 'Sin hielo'])
    })

    it('🔴 devuelta completa cuando ya se había soltado y su comanda se arma después: la barra lee que tiene devolución', async () => {
      const orderId = await esperando()
      jest.mocked(armarComandasTrasCommit).mockImplementationOnce(async () => undefined) // el proceso muere antes de armarla
      await pasada(a('08:45'))
      expect(await enLaPantalla(orderId)).toEqual([])
      await devolver(orderId, CIEN)
      await authorKitchenTickets({ venueId: m.venueId, orderId, trigger: 'SWEEP' })
      expect(await enLaPantalla(orderId)).toEqual([{ Shake: `${CON_DEVOLUCION} · Para la salida de las 09:00 · Sin hielo` }])
    })

    it('la hora, en la zona del negocio; con «Preparar ya» no va: ella ya está ahí', async () => {
      await prisma.venue.update({ where: { id: m.venueId }, data: { timezone: 'America/Cancun' } })
      const [yaMismo, aSuHora] = [await esperando(), await esperando()]
      await preparaYa(yaMismo)
      await pasada(a('08:45'))
      expect(await enLasCajas(yaMismo, a('08:45'))).toEqual(['Sin nuez', true])
      expect(await enLaPantalla(yaMismo)).toEqual([{ Shake: 'Sin hielo' }])
      expect(await enLasCajas(aSuHora, a('08:45'))).toEqual(['Para la salida de las 10:00 · Sin nuez', true])
      expect(await enLaPantalla(aSuHora)).toEqual([{ Shake: 'Para la salida de las 10:00 · Sin hielo' }])
      // El historial de cocina mide desde que se soltó, no desde que se cobró (hz:nube0000:na45839e).
      const { sentAt } = await prisma.kdsOrder.findFirstOrThrow({ where: { orderId: aSuHora } })
      expect(sentAt).toEqual((await pedidoDe(aSuHora)).arrivedAt)
    })

    it('dos estaciones: el primer renglón de cada comanda; los demás, como los pidió', async () => {
      const { id: printStationId } = await prisma.printStation.create({
        data: { venueId: m.venueId, name: 'Cocina', hasKitchenDisplay: true, kitchenDisplaySince: new Date(Date.now() - H) },
      })
      const [agua, pan] = [await m.bebida('Agua'), await m.bebida('Pan')]
      await prisma.product.update({ where: { id: pan }, data: { printStationId } })
      const orderId = await soltada(undefined, [
        { productId: shake, quantity: 1, note: 'Sin hielo' },
        { productId: pan, quantity: 1 },
        { productId: agua, quantity: 1, note: 'Al tiempo' },
      ])
      const comandas = await enLaPantalla(orderId)
      expect(comandas).toHaveLength(2)
      expect(comandas).toEqual(
        expect.arrayContaining([
          { Shake: 'Para la salida de las 09:00 · Sin hielo', Agua: 'Al tiempo' },
          { Pan: 'Para la salida de las 09:00' },
        ]),
      )
    })

    it('el abono de «Por pagar» nunca llega al papel ni a la pantalla: saldado el resto, sólo «Clase cancelada»', async () => {
      const sesion = await clase(a('08:00'))
      const orderId = await llega((await reserva(sesion, { customerId: ana.id })).id)
      await cobrar(orderId, 4_000)
      await cancelClassSession(m.venueId, sesion.id)
      expect((await lista(a('07:56'))).toPay.map(o => o.note)).toEqual([
        'Clase cancelada: tiene un abono. Reembólsalo o cóbralo si lo quiere. · Sin nuez',
      ])
      await cobrar(orderId, 6_000)
      await aceptar(orderId, a('07:57')) // está en la barra pagando y ya no entra a nada: sale ya
      await asentar()
      expect(await papel(a('07:57'))).toEqual([orderId])
      expect(await enLasCajas(orderId, a('07:57'))).toEqual([`${CANCELADA} · Sin nuez`, true])
      expect(await enLaPantalla(orderId)).toEqual([{ Shake: `${CANCELADA} · Sin hielo` }])
    })
  })

  describe('la pantalla de cocina', () => {
    it.each(['la pasada', '«Preparar ya»'])(
      '🔴 pagada hace tres días y la pantalla, de ayer: la suelta %s y su renglón sí sale',
      async quien => {
        const hace = (horas: number) => new Date(Date.now() - horas * H)
        const sesion = await clase(a('08:00'))
        const orderId = await esperando(sesion)
        await prisma.orderItem.updateMany({ where: { orderId }, data: { createdAt: hace(72) } })
        await prisma.onlineOrder.update({ where: { orderId }, data: { createdAt: hace(72) } })
        // Con el reloj de verdad, a la hora que sea que corra la prueba: su clase termina en 10 min.
        await m.ajustar({ hours: Prisma.DbNull })
        await prisma.classSession.update({ where: { id: sesion.id }, data: { startsAt: hace(5 / 6), endsAt: hace(-1 / 6) } })
        if (quien === 'la pasada') await pasada(new Date())
        else await preparaYa(orderId)
        expect(await prisma.kdsOrderItem.count({ where: { kdsOrder: { orderId } } })).toBe(1)
        expect(await papel(new Date())).toEqual([orderId])
      },
    )

    it('un negocio sin pantalla: sólo el papel', async () => {
      await prisma.printStation.update({ where: { id: barra }, data: { hasKitchenDisplay: false } })
      const orderId = await soltada()
      expect(await papel(a('08:45'))).toEqual([orderId])
      expect(await enLaPantalla(orderId)).toEqual([])
    })
  })

  describe('lo de hoy', () => {
    it('un folio normal: su nota, la lista y la comanda, idénticas a hoy', async () => {
      const orderId = await folioNormal()
      await asentar()
      expect(await enLasCajas(orderId, a('08:45'))).toEqual(['Sin nuez', true])
      expect(await enLaPantalla(orderId)).toEqual([{ Shake: 'Sin hielo' }])
      const { comandasPorImprimir, ...resto } = await lista(a('08:45'))
      expect(comandasPorImprimir).toEqual([])
      expect(resto).not.toHaveProperty('proximaSalida')
      expect(await reclama(orderId, 'caja-1', a('08:45'))).toEqual({ claimed: true })
    })

    it('ya entregada, no hay nada que revisar: su nota es la de ella y no se lee su clase', async () => {
      const { venueId } = m
      const orderId = await soltada()
      await prisma.onlineOrder.update({ where: { orderId }, data: { status: 'COMPLETED', completedAt: new Date() } })
      mockCrudas.length = 0
      const visto = [await getInboxOrder({ venueId, orderId }), (await listInbox({ venueId })).orders.find(o => o.orderId === orderId)]
      expect(visto.map(o => o?.note)).toEqual(['Sin nuez', 'Sin nuez'])
      expect(mockCrudas.filter(s => /WITH RECURSIVE cadena/.test(s))).toEqual([])
    })

    it('las clases y las devoluciones se leen una vez por página, y sólo si hay alguno de salida; un folio normal, ni una consulta más', async () => {
      const now = a('08:46')
      const { venueId } = m
      const leidas = async (orderId: string) => {
        const cuantas: Record<string, number[]> = {}
        const enTotal: Record<string, number> = {}
        for (const [quien, lee] of Object.entries({
          lista: () => lista(now),
          conSalidas: () => listFolios({ venueId, now, salidas: true }),
          detalle: () => getInboxOrder({ venueId, orderId, now }),
          bandeja: () => listInbox({ venueId, now }),
          cocina: () => authorKitchenTickets({ venueId, orderId, trigger: 'SWEEP' }),
          reclamo: () => reclama(orderId, 'caja-1', now),
        })) {
          mockCrudas.length = mockOperaciones.length = 0
          await lee()
          cuantas[quien] = [/WITH RECURSIVE cadena/, /"ultimaDevolucion"/].map(q => mockCrudas.filter(s => q.test(s)).length)
          enTotal[quien] = mockOperaciones.length
        }
        return { cuantas, enTotal }
      }
      const todas = (n: number[]) => ({ lista: n, conSalidas: n, detalle: n, bandeja: n, cocina: n, reclamo: n })
      const deHoy = await folioNormal()
      await asentar() // lo que corre tras aceptarlo no cuenta aquí
      expect(await leidas(deHoy)).toEqual({
        cuantas: todas([0, 0]),
        enTotal: { lista: 11, conSalidas: 12, detalle: 1, bandeja: 9, cocina: 14, reclamo: 2 },
      })
      const [orderId] = [await esperando(), await esperando()]
      await pasada(a('08:45'))
      const enEspera = await esperando()
      expect((await leidas(orderId)).cuantas).toEqual(todas([1, 1]))
      // Todavía no hay qué armar ni reclamar.
      expect((await leidas(enEspera)).cuantas).toEqual({ ...todas([1, 1]), cocina: [0, 0], reclamo: [0, 0] })
    })
  })
})
