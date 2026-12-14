// tests/integration/online-ordering/alLlegar.yaLlego.tienda.integration.test.ts
/**
 * Integration (REAL DB) — pedir sin caja prendida, pieza 4d: «Ya llegó» con lo que deja la tienda de verdad y los candados de verdad.
 * Aquí NO se simulan el plan ni el negocio operativo (los lanzadores reales: el negocio está exento del plan). De punta a punta: la
 * tienda cotiza con cupón, premio y puntos, la clienta guarda por el POST público y la caja convierte sin confirmar nada (el total de la
 * cotización es el de la conversión). El tope de 60 folios con pedidos remotos reales. El plan perdido y el negocio suspendido.
 * El negocio de prueba y los ayudantes: `alLlegar.mundo.ts`.
 */
import express from 'express'
import request from 'supertest'
import { formatInTimeZone, fromZonedTime } from 'date-fns-tz'
import prisma from '@/utils/prismaClient'
import * as ctrl from '@/controllers/public/onlineOrdering.public.controller'
import { validateRequest } from '@/middlewares/validation'
import { createOrderSchema } from '@/schemas/public/onlineOrdering.schema'
import { cotizarConBeneficios, SIMULACION } from '@/services/online-ordering/beneficios.service'
import { unpaidFoliosWhere } from '@/services/online-ordering/constants'
import { createOnlineOrder } from '@/services/online-ordering/order.service'
import { HORARIO, PESOS, TZ, mundoYaLlego } from './alLlegar.mundo'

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
jest.mock('@/services/alerts/opsAlert.service', () => ({ sendOpsAlert: jest.fn() }))
jest.mock('@/services/dashboard/receipt.dashboard.service', () => ({ generateAndStoreReceipt: jest.fn().mockResolvedValue(undefined) }))
jest.mock('@/services/tpv/digitalReceipt.tpv.service', () => ({ generateDigitalReceipt: jest.fn().mockResolvedValue(null) }))
jest.mock('@/services/wallet/notifyPassUpdated.service', () => ({
  notifyCustomerPassUpdated: jest.fn(async () => ({ notified: 0 })),
  reintentarAvisosDeTarjeta: jest.fn().mockResolvedValue({ avisados: 0, fallidos: 0, ocupados: 0 }),
}))
jest.mock('@/services/wallet/firstStampEmail.service', () => ({ sendFirstStampEmailIfDue: jest.fn() }))
jest.mock('@/services/online-ordering/notifications.service', () => ({
  ...jest.requireActual('@/services/online-ordering/notifications.service'),
  notifyOrderEvent: jest.fn(async () => undefined),
}))
// La comanda se arma después del commit sin esperarla: aquí se cuenta la llamada y se arma a mano (`comandas`).
jest.mock('@/services/kds/kitchenTicketAuthoring.service', () => ({
  ...jest.requireActual('@/services/kds/kitchenTicketAuthoring.service'),
  armarComandasTrasCommit: jest.fn(async () => undefined),
}))
jest.mock('@/services/superadmin/platformSettings.service', () => ({
  ...jest.requireActual('@/services/superadmin/platformSettings.service'),
  getVatRateBps: jest.fn(async () => 1600),
}))

jest.setTimeout(180_000)

/** Hoy a las 12:00 en el negocio: en horario, lejos del cierre (para los pedidos «ahora» con la hora fija). */
const MEDIODIA = fromZonedTime(`${formatInTimeZone(new Date(), TZ, 'yyyy-MM-dd')}T12:00:00`, TZ)

describe('pedir sin caja prendida · «Ya llegó» con la tienda y los candados reales (integration, real DB)', () => {
  const m = mundoYaLlego({ clave: 'tienda', planSimulado: false, exento: true })
  const { guardado, convertir, cerradoSinConvertir, clienta, cupon, automatico } = m
  let seq = 0
  const llave = () => `yallego-tienda-${m.RUN}-${++seq}-`.padEnd(40, 'x')

  const app = express()
  app.use(express.json())
  // La sesión de la clienta (lo que deja `authenticateOrderingCustomerOptional`) la dan las cabeceras de la prueba.
  app.use('/v/:venueSlug', (req: any, _res, next) => {
    req.publicVenue = { id: m.venueId, slug: req.params.venueSlug }
    const c = req.header('x-test-customer')
    const tel = req.header('x-test-phone')
    req.customerAuth = c ? { customerId: c, contactos: [{ tipo: 'PHONE' }], verifiedPhone: tel } : null
    next()
  })
  app.get('/v/:venueSlug/info', ctrl.getInfo)
  app.post('/v/:venueSlug/orders', validateRequest(createOrderSchema), ctrl.postOrder)
  app.use((err: any, _req: any, res: any, _next: any) => res.status(err.statusCode ?? 500).json({ code: err.code, error: err.message }))
  const slug = () => `itest-yallego-tienda-${m.RUN}`

  /** Un pedido remoto «ahora» por el servicio real, anónimo, con la tienda abierta y su caja viva a mediodía. */
  const remoto = (key: string) =>
    createOnlineOrder(
      {
        venueId: m.venueId,
        idempotencyKey: key,
        items: [{ productId: m.productoP, quantity: 1 }],
        paymentMode: 'PAY_AT_PICKUP',
        expectedTotal: '100.00',
        customer: { name: 'Clienta ITEST' },
        customerId: null,
        verifiedPhone: null,
        now: MEDIODIA,
      } as any,
      { assertCanCreate: async () => {} },
    )
  const atrapar = (p: Promise<unknown>) =>
    p.then(
      () => {
        throw new Error('se esperaba un rechazo')
      },
      (e: any) => e,
    )
  const sinPagar = () => prisma.onlineOrder.count({ where: unpaidFoliosWhere(m.venueId) })

  // Mide QUÉ se cotiza, no la velocidad: con el plazo de producción (800 ms) una máquina lenta contesta «sin calcular» y la
  // prueba falla sola (hz:19aedcbb:D3). El plazo de producción lo fija beneficios.service.test.ts.
  const plazoDeProduccion = SIMULACION.transaccion
  beforeAll(() => {
    SIMULACION.transaccion = { maxWait: 10_000, timeout: 30_000 }
  })
  afterAll(() => {
    SIMULACION.transaccion = plazoDeProduccion
  })

  beforeAll(async () => {
    // Una caja capaz (aparato + persona con permiso) vista hace un momento: sin ella la tienda no ofrece ni admite «al llegar» (§3.9).
    await prisma.onlineOrderingCajaSignal.create({
      data: { venueId: m.venueId, deviceKey: `tpv-itest-${m.RUN}`, staffId: m.cajeraA, ultimaCapazAt: new Date(), lastSeenAt: new Date() },
    })
  })

  it('punta a punta: la tienda cotiza con cupón, premio y puntos, la clienta guarda y «Ya llegó» da OK con el total exacto de la cotización', async () => {
    const c = await clienta({ premio: 10, puntos: 500, grupo: true })
    await automatico(c.grupoId!, 10)
    const cc = await cupon()
    const items = [{ productId: m.productoP, quantity: 2 }]
    const eleccion = { cupon: cc.codigo, premioId: c.premioId, puntos: 500 }

    // La tienda cotiza (la simulación tolerante) con lo que la clienta eligió.
    const cotizacion = await cotizarConBeneficios(m.venueId, items, { customerId: c.id, eleccion })
    expect(cotizacion.beneficios).toEqual({ calculados: true })
    expect(cotizacion.descartados ?? []).toEqual([])
    const total = PESOS(cotizacion.totalConBeneficios!)
    // $200 − $10 (automático) − $20 (cupón del 10 %) − $10 (premio) − $5 (500 puntos): el total con que nace la cuenta en la caja.
    expect(total).toBe('155.00')

    // D8: el horario rodea la hora real (de una hora antes a tres después, todos los días). Con el 09:00–21:00 del mundo la ventana
    // «al llegar» cambia a las 09:00 y a las 20:00 (a menos de 60 min del cierre pasa a mañana); si ese instante caía entre el GET
    // /info y el POST, la clienta mandaba una ventana que ya no era la de ahora y el POST contestaba 409 MODALIDAD_CAMBIO.
    const hhmm = (horas: number) => formatInTimeZone(new Date(Date.now() + horas * 3_600_000), TZ, 'HH:mm')
    const franja = { enabled: true, ranges: [{ open: hhmm(-1), close: hhmm(3) }] }
    const hours = Object.fromEntries(Object.keys(HORARIO).map(dia => [dia, franja]))
    await prisma.onlineOrderingSettings.update({ where: { venueId: m.venueId }, data: { hours } })

    // La clienta guarda por el POST público, con la ventana que le enseñó la tienda.
    const info = await request(app).get(`/v/${slug()}/info`)
    expect(info.status).toBe(200)
    const vista = info.body.data.alLlegar
    expect(vista).toMatchObject({ permitido: true })
    const key = llave()
    const guardo = await request(app)
      .post(`/v/${slug()}/orders`)
      .set('Idempotency-Key', key)
      .set('x-test-customer', c.id)
      .set('x-test-phone', `+521${c.phone.slice(3)}`)
      .send({
        items,
        paymentMode: 'PAY_AT_PICKUP',
        expectedTotal: total,
        customer: { name: 'Clienta ITEST' },
        modalidad: 'AL_LLEGAR',
        abrimosVisto: vista.abrimos,
        valeHastaVisto: vista.valeHasta,
        beneficios: eleccion,
      })
    // Con el código del rechazo, para que un 409 diga cuál fue (D8 no lo traía).
    expect([guardo.status, guardo.body.code]).toEqual([201, undefined])
    expect(guardo.body.data).toMatchObject({ total, replay: false })
    const g = await prisma.onlineOrderGuardado.findUniqueOrThrow({
      where: { venueId_idempotencyKey: { venueId: m.venueId, idempotencyKey: key } },
    })
    expect(g).toMatchObject({ status: 'GUARDADO', customerId: c.id })

    // La caja convierte sin `totalAceptado`: si la conversión diera otro total, contestaría CAMBIO_DE_TOTAL.
    const r = await convertir(g.id)
    expect(r).toMatchObject({ outcome: 'OK', folio: g.folio, estadoFolio: 'POR_PAGAR' })
    const cuenta = await prisma.order.findUniqueOrThrow({ where: { id: r.orderId! } })
    expect(PESOS(cuenta.total)).toBe(total)
    expect(cuenta.customerId).toBe(c.id)
    expect(await prisma.stampReward.findUniqueOrThrow({ where: { id: c.premioId } })).toMatchObject({ status: 'REDEEMED' })
    expect(await prisma.customer.findUniqueOrThrow({ where: { id: c.id } })).toMatchObject({ loyaltyPoints: 0 })
    expect(await prisma.orderDiscount.count({ where: { orderId: r.orderId!, couponCodeId: cc.couponCodeId } })).toBe(1)
  })

  it('60 folios: 59 remotos → la conversión entra y no cuenta → entra el remoto 60 → el 61 se bloquea → con 60 la conversión entra igual', async () => {
    await prisma.onlineOrderingSettings.update({ where: { venueId: m.venueId }, data: { lastToPayPollAt: MEDIODIA } })
    for (let n = await sinPagar(); n < 59; n++) await remoto(llave())
    expect(await sinPagar()).toBe(59)

    const r1 = await convertir((await guardado()).id)
    expect(r1).toMatchObject({ outcome: 'OK' })
    expect(await sinPagar()).toBe(59)

    expect(await remoto(llave())).toMatchObject({ replay: false, orderId: expect.any(String) })
    expect(await sinPagar()).toBe(60)
    const lleno = await atrapar(remoto(llave()))
    expect(lleno).toMatchObject({ statusCode: 409, code: 'TOO_MANY_UNPAID_FOLIOS' })
    expect(await sinPagar()).toBe(60)

    const r2 = await convertir((await guardado()).id)
    expect(r2).toMatchObject({ outcome: 'OK', estadoFolio: 'POR_PAGAR' })
    expect(await sinPagar()).toBe(60)
  })

  it('los lanzadores reales: sin plan ⇒ NO_SE_PUEDE_CONVERTIR (PLAN); negocio suspendido ⇒ NO_SE_PUEDE_CONVERTIR (NEGOCIO_INACTIVO); cada uno cierra su guardado', async () => {
    const sinPlan = await guardado()
    const suspendido = await guardado()
    const dePlan = { outcome: 'NO_SE_PUEDE_CONVERTIR', motivo: 'PLAN' }
    try {
      await prisma.venue.update({ where: { id: m.venueId }, data: { seatCapExempt: false } })
      expect(await convertir(sinPlan.id)).toEqual({ ...dePlan, folio: sinPlan.folio })
      await cerradoSinConvertir(sinPlan, dePlan)
      await prisma.venue.update({ where: { id: m.venueId }, data: { seatCapExempt: true, status: 'SUSPENDED' } })
      expect(await convertir(suspendido.id)).toEqual({
        outcome: 'NO_SE_PUEDE_CONVERTIR',
        motivo: 'NEGOCIO_INACTIVO',
        folio: suspendido.folio,
      })
      await cerradoSinConvertir(suspendido, { outcome: 'NO_SE_PUEDE_CONVERTIR', motivo: 'NEGOCIO_INACTIVO' })
      // Lo escrito manda: el de plan, repetido con el negocio suspendido, sigue diciendo PLAN.
      expect(await convertir(sinPlan.id)).toEqual({ ...dePlan, folio: sinPlan.folio })
    } finally {
      await prisma.venue.update({ where: { id: m.venueId }, data: { seatCapExempt: true, status: 'ONBOARDING' } })
    }
    // De vuelta con plan y operativo: el cerrado sigue cerrado con lo que contestó (nadie lo convierte) y uno nuevo sí convierte.
    expect(await convertir(sinPlan.id)).toEqual({ ...dePlan, folio: sinPlan.folio })
    await cerradoSinConvertir(sinPlan, dePlan)
    expect(await convertir((await guardado()).id)).toMatchObject({ outcome: 'OK' })
  })
})
