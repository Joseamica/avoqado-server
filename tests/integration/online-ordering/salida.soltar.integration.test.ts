/**
 * Integración (base REAL desechable) — Shake al salir de clase (hz:a5bfc2b4:D1): quién suelta a la cocina el pedido de salida ya pagado que
 * espera. La pasada del trabajo de cada 30 s, siempre con la clase de HOY, y «Preparar ya» de la caja, por HTTP en la TPV y en el POS.
 *
 * El reloj: las clases son de MAÑANA (`a('08:00')`: sale a las 9:00 y se prepara a las 8:45) y cada pasada dice a qué hora corre; «Preparar
 * ya» lee el de verdad. `armarComandasTrasCommit` corre de verdad: `asentar()` espera a que termine.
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

import { randomUUID } from 'node:crypto'
import express from 'express'
import request from 'supertest'
import type { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import logger from '@/config/logger'
import socketManager from '@/communication/sockets/managers/socketManager'
import { OnlineOrderAcceptanceExpiryJob } from '@/jobs/online-order-acceptance-expiry.job'
import mobileRouter from '@/routes/mobile/onlineOrders.mobile.routes'
import tpvRouter from '@/routes/tpv/onlineOrders.tpv.routes'
import { logAction } from '@/services/dashboard/activity-log.service'
import { cancelClassSession } from '@/services/dashboard/classSession.dashboard.service'
import { issueRefund } from '@/services/dashboard/refund.dashboard.service'
import { armarComandasTrasCommit } from '@/services/kds/kitchenTicketAuthoring.service'
import { payCashOrder } from '@/services/mobile/order.mobile.service'
import { yaLlego } from '@/services/online-ordering/alLlegar/yaLlego.service'
import { syncPaidFolios } from '@/services/online-ordering/folios.service'
import { llaveDeFolio, type AccionDeFolio } from '@/services/online-ordering/llavesDeAutorizacion'
import { notifyOrderEvent } from '@/services/online-ordering/notifications.service'
import { soltarSalidas } from '@/services/online-ordering/salida/soltarSalidas'
import { generateTrackingToken } from '@/services/online-ordering/trackingToken'
import { acceptOnlineOrder, markOnlineOrderReady, prepararYaMismo } from '@/services/online-ordering/transitions.service'
import type { ReadCandidates } from '@/services/online-ordering/types'
import { cruzar } from '@tests/__helpers__/candadosDePostgres'
import { ADMITE_SALIDAS, H, a, mundoDeSalida } from './salida.mundo'

jest.setTimeout(120_000)

const CIEN = 10_000
/** El candado de la orden (`lockExistingOrderForPayment`): Postgres sólo guarda el principio de la consulta. */
const ORDEN = /WITH RECURSIVE input/

const cajas = express()
cajas.use(express.json())
cajas.use('/tpv/venues/:venueId/online-orders', tpvRouter)
cajas.use('/pos/venues/:venueId/online-orders', mobileRouter)
cajas.use((err: any, _req: any, res: any, _next: any) => res.status(err.statusCode ?? 500).json({ code: err.code, error: err.message }))

describe('Shake al salir: quién suelta lo que espera (integración, base real)', () => {
  const m = mundoDeSalida({ clave: 'soltar' })
  const { clase, reserva, mover, cambiar } = m
  let shake: string
  let ana: Awaited<ReturnType<typeof m.conTelefono>>
  let serie = 0
  type Sesion = Awaited<ReturnType<typeof clase>>

  const pedidoDe = (orderId: string) => prisma.onlineOrder.findUniqueOrThrow({ where: { orderId } })
  /** Las comandas y los vales de inventario que corren tras el commit terminaron. */
  const asentar = async () => {
    while (mockArmados.length > 0) await Promise.all(mockArmados.splice(0))
    const pendientes = () => prisma.inventoryPosting.count({ where: { venueId: m.venueId, status: { in: ['PENDING', 'APPLYING'] } } })
    for (let i = 0; i < 200 && (await pendientes()) > 0; i++) await new Promise(r => setTimeout(r, 25))
  }

  /** «Ya llegó» a las 7:55 lo que apuntó para la salida de esa reserva (`null`: un folio de hoy, sin clase). */
  const llega = async (reservaId: string | null) => {
    const g = await m.apuntar(reservaId, { items: [{ productId: shake, quantity: 1 }], customerId: ana.id, telefono: ana.telefono })
    const r = await yaLlego({ venueId: m.venueId, guardadoId: g.id, staffId: m.staffId!, now: a('07:55') })
    expect(r.outcome).toBe('OK')
    return r.orderId!
  }
  const cobrar = async (orderId: string) => {
    await payCashOrder(m.venueId, orderId, { amount: CIEN, tip: 0, staffId: m.staffId!, idempotencyKey: randomUUID() })
    await asentar()
  }
  /** Su folio para la salida de esa clase (de 8:00 a 9:00 si no se da otra), ya pagado y todavía sin que ninguna pasada lo vea. */
  const pagado = async (sesion?: Sesion) => {
    const { id: reservaId } = await reserva(sesion ?? (await clase(a('08:00'))), { customerId: ana.id })
    const orderId = await llega(reservaId)
    await cobrar(orderId)
    return { orderId, reservaId }
  }
  /** Lo mismo, ya esperando su hora desde las 7:55. */
  const esperando = async (sesion?: Sesion) => {
    const f = await pagado(sesion)
    expect(await syncPaidFolios({ venueId: m.venueId, orderId: f.orderId }, () => a('07:55'))).toBe(1)
    expect(await enLaBarra(f.orderId)).toEqual(ESPERA)
    return f
  }
  /** `n` más, los más viejos de todos, que esperan la salida de las 19:00. Desde el 76 nacieron a la vez: ahí se corta la página. */
  const deLaTarde = async (n: number) => {
    const { venueId } = m
    const { id: salidaDeReservaId } = await reserva(await clase(a('18:00')))
    const cuentas = await prisma.order.createManyAndReturn({
      data: Array.from({ length: n }, () => ({
        venueId,
        orderNumber: `TARDE-${++serie}`,
        subtotal: 100,
        taxAmount: 0,
        total: 100,
        status: 'COMPLETED' as const,
        paymentStatus: 'PAID' as const,
      })),
      select: { id: true },
    })
    await prisma.onlineOrder.createMany({
      data: cuentas.map(({ id: orderId }, i) => ({
        venueId,
        orderId,
        status: 'AWAITING_ARRIVAL' as const,
        paymentMode: 'PAY_AT_PICKUP' as const,
        trackingToken: generateTrackingToken(),
        acceptDeadlineAt: a('09:30'),
        requiresAcceptance: false,
        salidaDeReservaId,
        createdAt: new Date(Date.now() - 24 * H + Math.min(i, 75) * 1000),
      })),
    })
  }

  const avisos = (orderId: string) =>
    jest
      .mocked(notifyOrderEvent)
      .mock.calls.filter(([id]) => id === orderId)
      .map(([, que]) => que)
  /** Cómo va, cuántas comandas tiene y qué se le avisó a la clienta. */
  const enLaBarra = async (orderId: string) => [
    (await pedidoDe(orderId)).status,
    await prisma.kdsOrder.count({ where: { orderId } }),
    avisos(orderId),
  ]
  const ESPERA = ['AWAITING_ARRIVAL', 0, []]
  const SALIO = ['ACCEPTED', 1, ['ACCEPTED']]

  /** Los pedidos de salida que esperan, en el orden en que los lee la pasada; sin negocio, los de toda la base. */
  const esperan = async (venueId?: Prisma.StringFilter) =>
    (
      await prisma.onlineOrder.findMany({
        where: { venueId, status: 'AWAITING_ARRIVAL', salidaDeReservaId: { not: null } },
        select: { orderId: true },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        take: 1_000,
      })
    ).map(f => f.orderId)
  const deEstosNegocios = () => esperan({ in: [m.venueId, m.otroVenueId] })
  /** Una pasada a esa hora; devuelve las cuentas de estos dos negocios que dejaron de esperar. */
  const pasada = async (hora: string | Date, leer?: ReadCandidates) => {
    const [antes, enTodaLaBase] = [await deEstosNegocios(), await esperan()]
    const movidos = await soltarSalidas(() => (typeof hora === 'string' ? a(hora) : hora), leer)
    await asentar()
    expect(movidos).toBe(enTodaLaBase.length - (await esperan()).length)
    const siguen = await deEstosNegocios()
    return antes.filter(id => !siguen.includes(id))
  }
  /** Lo que leyó una pasada, por su cuenta. */
  const cuentasDe = (leido: unknown) => (leido as { filas: Array<{ orderId: string }> }).filas.map(f => f.orderId)

  beforeAll(async () => {
    await m.ponerTienda()
    shake = await m.bebida('Shakes')
    ana = await m.conTelefono()
    // La devolución en efectivo sale del cajón: pide un turno abierto.
    await prisma.shift.create({ data: { venueId: m.venueId, staffId: m.staffId!, startTime: new Date(), status: 'OPEN', startingCash: 0 } })
    // Un negocio con pantalla de cocina: la comanda se marca, se arma y se puede contar.
    await prisma.printStation.create({
      data: {
        venueId: m.venueId,
        name: 'Barra',
        isDefault: true,
        hasKitchenDisplay: true,
        kitchenDisplaySince: new Date(Date.now() - 24 * H),
      },
    })
  })
  beforeEach(async () => {
    jest.clearAllMocks()
    ;(socketManager.getServer as jest.Mock).mockReturnValue({ sockets: { sockets: new Map() }, to: () => ({ emit: jest.fn() }) })
    await m.ajustar(ADMITE_SALIDAS)
    await prisma.venue.update({ where: { id: m.venueId }, data: { seatCapExempt: true } })
    await prisma.onlineOrder.deleteMany({ where: { venueId: { in: [m.venueId, m.otroVenueId] }, status: 'AWAITING_ARRIVAL' } })
  })
  afterEach(async () => {
    jest.restoreAllMocks() // sólo los espías; los dobles del archivo siguen
    await asentar()
    // Lo que oyen las pantallas del negocio nunca nombra la espera.
    expect(JSON.stringify(jest.mocked(socketManager.broadcastToVenue).mock.calls)).not.toContain('AWAITING_ARRIVAL')
  })

  describe('la pasada', () => {
    it('a las 8:44 no; a las 8:45 sí, con su comanda y su aviso; una segunda pasada, nada', async () => {
      const { orderId } = await esperando()
      expect(await pasada('08:44')).toEqual([])
      expect(await enLaBarra(orderId)).toEqual(ESPERA)
      expect(await pasada('08:45')).toEqual([orderId])
      const salio = await pedidoDe(orderId)
      expect(salio).toMatchObject({ arrivedAt: a('08:45'), acceptedAt: a('08:45'), estimatedReadyAt: a('09:00') })
      expect(await pasada('08:46')).toEqual([])
      expect(await pedidoDe(orderId)).toEqual(salio)
      expect(await enLaBarra(orderId)).toEqual(SALIO)
    })

    it('🔴 el estudio mueve su salida a las 10:00: a las 8:45 espera, a las 9:45 sale; la adelanta a las 8:30: sale en la siguiente pasada', async () => {
      const [seAtrasa, seAdelanta] = [await clase(a('08:00')), await clase(a('08:00'))]
      const [atrasada, adelantada] = [await esperando(seAtrasa), await esperando(seAdelanta)]
      await mover(seAtrasa, a('09:00'))
      await mover(seAdelanta, a('07:30'))
      expect(await pasada('08:16')).toEqual([adelantada.orderId])
      expect([await pasada('08:45'), await pasada('09:44')]).toEqual([[], []])
      expect(await pasada('09:45')).toEqual([atrasada.orderId])
    })

    it('ella cambió de clase: manda la nueva', async () => {
      const { orderId, reservaId } = await esperando()
      await cambiar(reservaId, (await clase(a('12:00'))).id)
      expect([await pasada('08:45'), await pasada('12:44')]).toEqual([[], []])
      expect(await pasada('12:45')).toEqual([orderId])
    })

    it('le cancelan la clase ya pagada: espera a la hora que tenía', async () => {
      const sesion = await clase(a('08:00'))
      const { orderId } = await esperando(sesion)
      await cancelClassSession(m.venueId, sesion.id)
      expect(await pasada('08:44')).toEqual([])
      expect(await pasada('08:45')).toEqual([orderId])
    })

    it('🔴 el SERVIDOR vuelve a las 9:20: sale una vez', async () => {
      const { orderId } = await esperando()
      expect(await pasada('09:20')).toEqual([orderId])
      expect(await pasada('09:21')).toEqual([])
      expect(await enLaBarra(orderId)).toEqual(SALIO)
    })

    it('la movieron a una hora con la barra cerrada: no sale a las 23:00; sale cuando abre', async () => {
      const sesion = await clase(a('08:00'))
      const { orderId } = await esperando(sesion)
      await mover(sesion, a('22:00'))
      for (const hora of [a('08:45'), a('22:45'), a('23:00'), a('06:59', 1)]) expect(await pasada(hora)).toEqual([])
      expect(await pasada(a('07:00', 1))).toEqual([orderId])
      expect(await enLaBarra(orderId)).toEqual(SALIO)
    })

    it.each([
      ['apagada', () => m.ajustar({ enabled: false })],
      ['en pausa', () => m.ajustar({ manualPause: true })],
      ['sin plan', () => prisma.venue.update({ where: { id: m.venueId }, data: { seatCapExempt: false } })],
    ])('la tienda quedó %s: sale igual, ya está pagado', async (_como, queda) => {
      const { orderId } = await esperando()
      await queda()
      expect(await pasada('08:44')).toEqual([])
      expect(await pasada('08:45')).toEqual([orderId])
      expect(await enLaBarra(orderId)).toEqual(SALIO)
    })

    it('se la devolvieron completa mientras esperaba: la siguiente pasada la cierra, sin comanda ni aviso', async () => {
      const { orderId } = await esperando()
      const { id: paymentId } = await prisma.payment.findFirstOrThrow({ where: { orderId }, select: { id: true } })
      await issueRefund({ venueId: m.venueId, paymentId, amount: CIEN, reason: 'RETURNED_GOODS', staffId: m.staffId! })
      expect(await pasada('08:00')).toEqual([orderId])
      expect(await pedidoDe(orderId)).toMatchObject({ completedAt: a('08:00'), refundedAt: a('08:00'), acceptedAt: null })
      expect(await enLaBarra(orderId)).toEqual(['COMPLETED', 0, []])
    })

    it('uno que ya toca y «aceptar» no puede soltar (su cuenta dejó de decir pagada): sigue esperando, con su aviso, y el otro sale', async () => {
      const [atorado, sano] = [await esperando(), await esperando()]
      await prisma.order.update({ where: { id: atorado.orderId }, data: { paymentStatus: 'PARTIAL' } })
      const avisosDelRegistro = jest.spyOn(logger, 'warn')
      expect(await pasada('08:44')).toEqual([])
      expect(avisosDelRegistro).not.toHaveBeenCalled()
      expect(await pasada('08:45')).toEqual([sano.orderId])
      const { id: onlineOrderId } = await pedidoDe(atorado.orderId)
      expect(avisosDelRegistro.mock.calls).toEqual([
        [expect.stringContaining('no se pudo soltar'), { onlineOrderId, venueId: m.venueId, outcome: 'PAYMENT_REQUIRED' }],
      ])
    })

    it('150 esperando y sólo la última toca: sale en esa pasada y las demás no abren transacción; se leen todas, una vez', async () => {
      await deLaTarde(149)
      const { orderId } = await esperando()
      const [todas, leidas] = [await deEstosNegocios(), [] as string[]]
      expect(todas).toHaveLength(150)
      expect(todas[149]).toBe(orderId)
      const lee: ReadCandidates = async read => {
        const leido = await read()
        leidas.push(...cuentasDe(leido))
        return leido
      }
      jest.mocked(armarComandasTrasCommit).mockImplementationOnce(async () => undefined) // armar la comanda abre las suyas
      const transacciones = jest.spyOn(prisma, '$transaction')
      expect(await pasada('08:45', lee)).toEqual([orderId])
      expect(transacciones).toHaveBeenCalledTimes(1)
      expect(leidas.filter(id => todas.includes(id))).toEqual(todas)
    })

    it('la base falla al leer la segunda página: lo de la primera ya salió, nada se pierde y la siguiente pasada suelta lo demás', async () => {
      await deLaTarde(149)
      const [primera, ultima] = [await esperando(), await esperando()]
      await prisma.onlineOrder.update({ where: { orderId: primera.orderId }, data: { createdAt: new Date(Date.now() - 48 * H) } })
      let lecturas = 0
      const seCae: ReadCandidates = read => (++lecturas === 2 ? Promise.reject(new Error('se cayó la base')) : read())
      await expect(pasada('08:45', seCae)).rejects.toThrow('se cayó la base')
      await asentar()
      expect(await enLaBarra(primera.orderId)).toEqual(SALIO)
      expect(await enLaBarra(ultima.orderId)).toEqual(ESPERA)
      expect(await pasada('08:46')).toEqual([ultima.orderId])
    })

    it('un negocio con la zona rota: el suyo sale a salida − preparación, y los demás también', async () => {
      const venueId = m.otroVenueId
      const productId = await m.producto(venueId)
      const { requiresAcceptance, hours, defaultPrepMinutes } = ADMITE_SALIDAS
      await prisma.onlineOrderingSettings.create({ data: { venueId, requiresAcceptance, hours, defaultPrepMinutes } })
      const { id: salidaDeReservaId } = await reserva(await clase(a('08:00'), { venueId, productId }), {
        venueId,
        productId,
        customerId: null,
      })
      const { id: roto } = await prisma.order.create({
        data: {
          venueId,
          orderNumber: 'ZONA-ROTA',
          subtotal: 100,
          taxAmount: 0,
          total: 100,
          status: 'COMPLETED',
          paymentStatus: 'PAID',
          onlineOrder: {
            create: {
              venueId,
              salidaDeReservaId,
              status: 'AWAITING_ARRIVAL',
              paymentMode: 'PAY_AT_PICKUP',
              trackingToken: generateTrackingToken(),
              acceptDeadlineAt: a('09:30'),
              requiresAcceptance: false,
            },
          },
        },
        select: { id: true },
      })
      await prisma.venue.update({ where: { id: venueId }, data: { timezone: 'Marte/Olimpo' } })
      const errores = jest.spyOn(logger, 'error')
      const { orderId } = await esperando()

      expect(await pasada('08:44')).toEqual([])
      expect(errores).toHaveBeenCalledTimes(1) // una vez por negocio y lectura
      expect(errores).toHaveBeenCalledWith(expect.stringContaining('zona ilegibles'), expect.objectContaining({ venueId }))
      expect(await pasada('08:45')).toEqual([roto, orderId])
      expect((await pedidoDe(roto)).status).toBe('ACCEPTED')
    })

    it('uno con tarjeta en línea que espera a que ella llegue (sin clase) no es de esta pasada: ni lo lee', async () => {
      const g = await m.apuntar(null, { customerId: ana.id, telefono: ana.telefono })
      const orderId = await m.llegar(g, { estado: 'AWAITING_ARRIVAL', cuenta: 'COMPLETED', cobro: 'PAID', pagos: [100] })
      await prisma.onlineOrder.update({ where: { orderId }, data: { paymentMode: 'CARD_ONLINE' } })
      const antes = await pedidoDe(orderId)
      const leidas: string[] = []
      await soltarSalidas(
        () => a('23:00'),
        async read => {
          const leido = await read()
          leidas.push(...cuentasDe(leido))
          return leido
        },
      )
      expect(leidas).not.toContain(orderId)
      expect(await pedidoDe(orderId)).toEqual(antes)
    })

    it('el trabajo entero, a las 8:45: suelta el que ya toca y deja esperando al de la tarde', async () => {
      const [yaToca, deTarde] = [await esperando(), await esperando(await clase(a('18:00')))]
      const cron = { start: jest.fn(), stop: jest.fn() } as never
      await new OnlineOrderAcceptanceExpiryJob({ cron, now: () => a('08:45') }).checkNow()
      await asentar()
      expect(await enLaBarra(yaToca.orderId)).toEqual(SALIO)
      expect(await enLaBarra(deTarde.orderId)).toEqual(ESPERA)
    })

    it.each(['la caja', 'la pasada'])('«Preparar ya» en el mismo segundo que la pasada, y gana %s: sale una sola vez', async gana => {
      const { orderId } = await esperando()
      const caja = () => prepararYaMismo({ venueId: m.venueId, orderId, staffId: m.staffId! })
      const trabajo = () => soltarSalidas(() => a('08:45'))
      if (gana === 'la caja') {
        expect(await cruzar(prisma, caja, trabajo, ORDEN)).toEqual([expect.objectContaining({ outcome: 'OK', status: 'ACCEPTED' }), 0])
      } else {
        expect(await cruzar(prisma, trabajo, caja, ORDEN)).toEqual([1, { outcome: 'STALE', status: 'ACCEPTED' }])
      }
      await asentar()
      expect(await enLaBarra(orderId)).toEqual(SALIO)
    })
  })

  describe('«Preparar ya»', () => {
    const correos = { gerente: `gerente-soltar-${m.RUN}@test.com`, soloCobra: `cobra-soltar-${m.RUN}@test.com` }
    let gerenteSV = ''
    let soloCobra = { id: '', sv: '' }
    beforeAll(async () => {
      const { venueId } = m
      const { id: permissionSetId } = await prisma.permissionSet.create({
        data: { venueId, name: 'Sólo cobra', permissions: ['payments:create', 'orders:read'] },
      })
      const persona = (email: string, puesto: Prisma.StaffVenueUncheckedCreateWithoutStaffInput) =>
        prisma.staff.create({
          data: { email, firstName: 'Caja', lastName: 'ITEST', venues: { create: puesto } },
          select: { id: true, venues: { select: { id: true } } },
        })
      gerenteSV = (await persona(correos.gerente, { venueId, role: 'MANAGER' })).venues[0].id
      const cobra = await persona(correos.soloCobra, { venueId, role: 'CASHIER', permissionSetId })
      soloCobra = { id: cobra.id, sv: cobra.venues[0].id }
      // La misma cajera, también en la otra sucursal.
      await prisma.staffVenue.create({ data: { venueId: m.otroVenueId, staffId: m.staffId!, role: 'CASHIER' } })
      await prisma.venueSettings.upsert({
        where: { venueId },
        create: { venueId, managerPinOverrideEnabled: true },
        update: { managerPinOverrideEnabled: true },
      })
    })
    afterAll(() => prisma.staff.deleteMany({ where: { email: { in: Object.values(correos) } } }))

    /** El PIN que el gerente ya tecleó para esa acción sobre ese pedido, a nombre de quien sólo cobra. */
    const pinPara = async (accion: AccionDeFolio, orderId: string) => {
      const token = randomUUID()
      await prisma.permissionOverride.create({
        data: {
          venueId: m.venueId,
          token,
          permission: 'orders:update',
          authorizedById: gerenteSV,
          requestedById: soloCobra.sv,
          operationKey: llaveDeFolio(accion, orderId),
          expiresAt: new Date(Date.now() + H),
        },
      })
      return token
    }
    const gastadoEn = async (token: string) => (await prisma.permissionOverride.findUniqueOrThrow({ where: { token } })).consumedRoute
    /** Lo que la caja anotó de ese pedido con el PIN de un gerente. */
    const conPin = async (orderId: string) =>
      prisma.activityLog.findMany({
        where: { venueId: m.venueId, entityId: (await pedidoDe(orderId)).id },
        select: { action: true, staffId: true, data: true },
        take: 5,
      })

    describe.each([
      ['la TPV', '/tpv'],
      ['el POS', '/pos'],
    ])('en %s', (_caja, base) => {
      const toca = async (
        accion: 'preparar-ya' | 'accept',
        orderId: string,
        o: { staffId?: string; venueId?: string; autorizacion?: string } = {},
      ) => {
        const venueId = o.venueId ?? m.venueId
        const r = await request(cajas)
          .post(`${base}/venues/${venueId}/online-orders/${orderId}/${accion}`)
          .set('x-test-staff', o.staffId ?? m.staffId!)
          .set('x-test-venue', venueId)
          .send(o.autorizacion ? { autorizacion: o.autorizacion } : {})
        await asentar()
        expect(r.text).not.toContain('AWAITING_ARRIVAL')
        return [r.status, r.body]
      }
      const preparaYa = (orderId: string, o: { staffId?: string; venueId?: string; autorizacion?: string } = {}) =>
        toca('preparar-ya', orderId, o)
      const SALE_YA = [200, { success: true, data: { status: 'ACCEPTED', estimatedReadyAt: expect.any(String) } }]
      const NO_EXISTE = [404, expect.objectContaining({ code: 'ORDER_NOT_FOUND' })]

      it('la cajera: sale ya, con su comanda y su aviso, y la bitácora dice quién', async () => {
        const { orderId } = await esperando()
        expect(await preparaYa(orderId)).toEqual(SALE_YA)
        expect(await pedidoDe(orderId)).toMatchObject({ arrivedAt: expect.any(Date), acceptedAt: expect.any(Date) })
        expect(await enLaBarra(orderId)).toEqual(SALIO)
        expect(logAction).toHaveBeenLastCalledWith(
          expect.objectContaining({
            action: 'ONLINE_ORDER_ACCEPTED',
            entityId: (await pedidoDe(orderId)).id,
            staffId: m.staffId,
            data: expect.objectContaining({ yaMismo: true }),
          }),
        )
      })

      it('«Aceptar» y la pasada también la sueltan, y su bitácora no dice que fue «Preparar ya»', async () => {
        const [deLaCaja, deLaPasada] = [await pagado(), await esperando()]
        expect(await toca('accept', deLaCaja.orderId)).toEqual([
          200,
          { success: true, data: { status: 'ACCEPTED', sale: a('08:45').toISOString() } },
        ])
        expect(await pasada('08:45')).toEqual(expect.arrayContaining([deLaCaja.orderId, deLaPasada.orderId]))
        const aceptadas = jest.mocked(logAction).mock.calls.filter(([x]) => x.action === 'ONLINE_ORDER_ACCEPTED')
        expect(aceptadas.length).toBeGreaterThanOrEqual(3)
        expect(JSON.stringify(aceptadas)).not.toContain('yaMismo')
      })

      it.each(['preparar-ya', 'accept'] as const)(
        'se la devolvieron completa y tocan «%s»: contesta que está devuelta, no «Entregado» a secas; sin comanda ni aviso',
        async accion => {
          for (const { orderId } of [await esperando(), await pagado()]) {
            const { id: paymentId } = await prisma.payment.findFirstOrThrow({ where: { orderId }, select: { id: true } })
            await issueRefund({ venueId: m.venueId, paymentId, amount: CIEN, reason: 'RETURNED_GOODS', staffId: m.staffId! })
            const respuesta = await toca(accion, orderId)
            const { refundedAt } = await pedidoDe(orderId)
            expect(respuesta).toEqual([200, { success: true, data: { status: 'COMPLETED', refundedAt: refundedAt!.toISOString() } }])
            expect(await enLaBarra(orderId)).toEqual(['COMPLETED', 0, []])
          }
        },
      )

      it('recién pagado, antes de que ninguna pasada lo viera: sale ya, sin esperar', async () => {
        const { orderId } = await pagado()
        expect((await pedidoDe(orderId)).status).toBe('PENDING_ACCEPTANCE')
        expect(await preparaYa(orderId)).toEqual(SALE_YA)
        expect(await enLaBarra(orderId)).toEqual(SALIO)
      })

      it('repetido: su estado de hoy, y nada se escribe otra vez', async () => {
        const { orderId } = await esperando()
        await preparaYa(orderId)
        const CAMBIO = { success: false, code: 'ORDER_STATE_CHANGED', error: expect.any(String) }
        const antes = await pedidoDe(orderId)
        expect(await preparaYa(orderId)).toEqual([409, { ...CAMBIO, status: 'ACCEPTED' }])
        expect(await pedidoDe(orderId)).toEqual(antes)
        expect(await enLaBarra(orderId)).toEqual(SALIO)
        await markOnlineOrderReady({ venueId: m.venueId, orderId, staffId: m.staffId! })
        expect(await preparaYa(orderId)).toEqual([409, { ...CAMBIO, status: 'READY' }])
      })

      it('sin pagar: se cobra antes, como en «Aceptar»', async () => {
        const { id } = await reserva(await clase(a('08:00')), { customerId: ana.id })
        const orderId = await llega(id)
        const antes = await pedidoDe(orderId)
        expect(await preparaYa(orderId)).toEqual([
          409,
          { success: false, code: 'PAYMENT_REQUIRED', error: 'Este pedido se cobra antes de prepararlo' },
        ])
        expect(await pedidoDe(orderId)).toEqual(antes)
      })

      it('uno que no es de salida: 404, y nada escrito', async () => {
        const deHoy = await llega(null)
        await cobrar(deHoy)
        const g = await m.apuntar(null, { customerId: ana.id, telefono: ana.telefono })
        const conTarjeta = await m.llegar(g, { estado: 'AWAITING_ARRIVAL', cuenta: 'COMPLETED', cobro: 'PAID', pagos: [100] })
        for (const orderId of [deHoy, conTarjeta]) {
          const antes = await pedidoDe(orderId)
          expect(await preparaYa(orderId)).toEqual(NO_EXISTE)
          expect(await pedidoDe(orderId)).toEqual(antes)
        }
      })

      it('de otro negocio: 404, y sigue esperando', async () => {
        const { orderId } = await esperando()
        expect(await preparaYa(orderId, { venueId: m.otroVenueId })).toEqual(NO_EXISTE)
        expect(await enLaBarra(orderId)).toEqual(ESPERA)
      })

      it('quien no puede mover pedidos: sin PIN, 403; con el de un gerente sale y queda quién lo pidió y quién autorizó', async () => {
        const { orderId } = await esperando()
        const [estado, cuerpo] = await preparaYa(orderId, { staffId: soloCobra.id })
        expect([estado, cuerpo.code]).toEqual([403, expect.not.stringMatching('AUTORIZACION_NO_SIRVE')])
        expect(await enLaBarra(orderId)).toEqual(ESPERA)

        const autorizacion = await pinPara('preparar', orderId)
        expect(await preparaYa(orderId, { staffId: soloCobra.id, autorizacion })).toEqual(SALE_YA)
        expect(await gastadoEn(autorizacion)).toBe(`pedido-en-linea:preparar:${orderId}`)
        const quien = [
          {
            action: 'ONLINE_ORDER_ACCEPTED',
            staffId: soloCobra.id,
            data: expect.objectContaining({ autorizadoPor: gerenteSV, yaMismo: true }),
          },
        ]
        expect(await conPin(orderId)).toEqual(quien)

        // Se perdió la respuesta y la caja manda el mismo PIN otra vez: el éxito de la primera, sin repetir nada.
        expect(await preparaYa(orderId, { staffId: soloCobra.id, autorizacion })).toEqual([
          200,
          { success: true, data: { status: 'ACCEPTED', aplicadoAqui: true } },
        ])
        expect(await conPin(orderId)).toEqual(quien)
        expect(await enLaBarra(orderId)).toEqual(SALIO)
      })

      it('🔴 un PIN de «aceptar» no la adelanta, ni el ya gastado ni uno sin gastar: 403 y sigue esperando', async () => {
        const { orderId } = await pagado()
        const token = await pinPara('aceptar', orderId)
        const autorizacion = {
          token,
          llave: llaveDeFolio('aceptar', orderId),
          permisos: ['orders:update'],
          pidio: soloCobra.sv,
          requerido: true,
        }
        const acepta = await acceptOnlineOrder({ venueId: m.venueId, orderId, staffId: soloCobra.id, now: a('07:56'), autorizacion })
        expect(acepta).toEqual({ outcome: 'OK', status: 'ACCEPTED', sale: a('08:45').toISOString() })
        expect(await gastadoEn(token)).toBe(autorizacion.llave)

        for (const pin of [token, await pinPara('aceptar', orderId)]) {
          const [estado, cuerpo] = await preparaYa(orderId, { staffId: soloCobra.id, autorizacion: pin })
          expect([estado, cuerpo.code]).toEqual([403, 'AUTORIZACION_NO_SIRVE'])
          expect(await enLaBarra(orderId)).toEqual(ESPERA)
        }
      })

      it('🔴 el mismo PIN de «Preparar ya», ya gastado, sobre una que otra vez espera: no contesta éxito ni la suelta', async () => {
        const { orderId } = await esperando()
        const autorizacion = await pinPara('preparar', orderId)
        await preparaYa(orderId, { staffId: soloCobra.id, autorizacion })
        // Hoy nada la regresa a esperar: se fuerza en la base, para que un reenvío nunca dé por suelto lo que no lo está.
        await prisma.onlineOrder.update({ where: { orderId }, data: { status: 'AWAITING_ARRIVAL', arrivedAt: null, acceptedAt: null } })
        const antes = await pedidoDe(orderId)
        const [estado, cuerpo] = await preparaYa(orderId, { staffId: soloCobra.id, autorizacion })
        expect([estado, cuerpo.code]).toEqual([403, 'AUTORIZACION_NO_SIRVE'])
        expect(await pedidoDe(orderId)).toEqual(antes)
      })
    })
  })
})
