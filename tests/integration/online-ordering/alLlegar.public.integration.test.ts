// tests/integration/online-ordering/alLlegar.public.integration.test.ts
/**
 * Integration (REAL DB) — pedir sin caja prendida, tarea 3: el `POST /orders` público con `modalidad` y el `GET /info` con `alLlegar`,
 * por el controlador y el esquema reales. Lo que los simulacros no prueban: los candados reales (la llave, la admisión y la fila de
 * ajustes con FOR SHARE), la llave compartida entre la cuenta, el borrador de tarjeta y el guardado en los dos órdenes, los rechazos
 * producidos por el HTTP de verdad (sin sembrar la fila) y el folio contra lo que ya está en la base.
 */
import { randomUUID } from 'node:crypto'
import cuid from 'cuid'
import express from 'express'
import request from 'supertest'
import { formatInTimeZone, fromZonedTime } from 'date-fns-tz'
import prisma from '@/utils/prismaClient'
import { ForbiddenError } from '@/errors/AppError'
import * as ctrl from '@/controllers/public/onlineOrdering.public.controller'
import { validateRequest } from '@/middlewares/validation'
import { createOrderSchema } from '@/schemas/public/onlineOrdering.schema'
import { assertOrderingPlan } from '@/middlewares/requirePublicVenueFeatureStrict.middleware'
import { createOnlineOrder, lockAdmission, pickOrderNumber } from '@/services/online-ordering/order.service'
import { createCardOnlineDraft } from '@/services/online-ordering/card/draft.service'
import { cuentaDelTopeAlLlegar } from '@/services/online-ordering/alLlegar/tope'
import { SIMULACION } from '@/services/online-ordering/beneficios.service'
import { pauseOnlineOrdering, updateSettings } from '@/services/online-ordering/settings.service'
import { clearPublicMenuCache } from '@/services/online-ordering/menu.service'
import { generateOrderNumber } from '@/services/online-ordering/orderNumber'
import { StripeConnectProvider } from '@/services/payments/providers/stripe-connect.provider'

// El guardia global rechaza `av-db-25` y hosts remotos; esta suite exige además una base desechable en localhost.
const database = new URL(process.env.TEST_DATABASE_URL ?? '')
if (
  !['localhost', '127.0.0.1'].includes(database.hostname) ||
  !/^\/(avoqado_[a-z0-9_]+_test_[a-z0-9_]+|av-db-25-[a-z0-9-]+)$/.test(database.pathname)
) {
  throw new Error('Esta suite sólo corre contra una base desechable (avoqado_<tarea>_test_<fecha> o av-db-25-<fase>) en localhost.')
}

jest.mock('@/communication/sockets/managers/socketManager', () => ({
  __esModule: true,
  socketManager: { broadcastToVenue: jest.fn(), getBroadcastingService: jest.fn(() => null) },
}))
jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn() },
}))
// El plan y el negocio operativo los pide el servicio a un pedido NUEVO; aquí pasan salvo en la prueba que los quita.
jest.mock('@/middlewares/requirePublicVenueFeatureStrict.middleware', () => ({
  ...jest.requireActual('@/middlewares/requirePublicVenueFeatureStrict.middleware'),
  assertOrderingPlan: jest.fn(async () => undefined),
}))
jest.mock('@/middlewares/resolveOperationalVenueBySlug.middleware', () => ({
  ...jest.requireActual('@/middlewares/resolveOperationalVenueBySlug.middleware'),
  assertOperationalVenue: jest.fn(async () => undefined),
}))
// El folio es al azar: la prueba del choque lo fuerza; las demás usan el de verdad.
jest.mock('@/services/online-ordering/orderNumber', () => {
  const real = jest.requireActual('@/services/online-ordering/orderNumber')
  return { __esModule: true, generateOrderNumber: jest.fn(() => real.generateOrderNumber()) }
})

const RUN = Date.now()
const TZ = 'America/Mexico_City'
const PUEDE_CREAR = { assertCanCreate: async () => {} }
const dia = { enabled: true, ranges: [{ open: '09:00', close: '21:00' }] }
const HORARIO = { monday: dia, tuesday: dia, wednesday: dia, thursday: dia, friday: dia, saturday: dia, sunday: dia }
/** Hoy a las 12:00 en CDMX: en horario, lejos del cierre (para los pedidos «ahora» con la hora fija). */
const MEDIODIA = fromZonedTime(`${formatInTimeZone(new Date(), TZ, 'yyyy-MM-dd')}T12:00:00`, TZ)
const dormir = (ms: number) => new Promise(r => setTimeout(r, ms))
const hastaQue = async (listo: () => Promise<boolean>, ms = 5_000) => {
  const fin = Date.now() + ms
  while (!(await listo()) && Date.now() < fin) await dormir(25)
}

describe('pedir sin caja prendida · tarea 3: POST /orders con modalidad y GET /info (integration, real DB)', () => {
  let orgId: string | undefined
  let venueId: string | undefined
  let productId: string
  let seq = 0
  const llave = () => `alllegar-${RUN}-${++seq}-`.padEnd(40, 'x')
  /** Cada prueba su clienta con su teléfono probado (`+521…`: el formato viejo; el canónico es `+52…`). */
  const clientas: Array<{ id: string; telSesion: string; tel: string; diez: string }> = []
  let turno = 0
  const siguienteClienta = () => clientas[turno++ % clientas.length]

  const app = express()
  app.use(express.json())
  // La sesión de la clienta (lo que deja `authenticateOrderingCustomerOptional`) la dan las cabeceras de la prueba.
  app.use('/v/:venueSlug', (req: any, _res, next) => {
    req.publicVenue = { id: venueId, slug: req.params.venueSlug }
    const c = req.header('x-test-customer')
    const tel = req.header('x-test-phone')
    req.customerAuth = c ? { customerId: c, contactos: [{ tipo: tel ? 'PHONE' : 'EMAIL' }], ...(tel ? { verifiedPhone: tel } : {}) } : null
    next()
  })
  app.get('/v/:venueSlug/info', ctrl.getInfo)
  app.post('/v/:venueSlug/orders', validateRequest(createOrderSchema), ctrl.postOrder)
  app.use((err: any, _req: any, res: any, _next: any) => res.status(err.statusCode ?? 500).json({ code: err.code, error: err.message }))

  const info = async () => {
    const r = await request(app).get(`/v/itest-alllegar-${RUN}/info`)
    expect(r.status).toBe(200)
    return r.body.data
  }
  type Vista = { abrimos: string | null; valeHasta: string | null }
  const cuerpo = (v: Vista, o: Record<string, unknown> = {}) => ({
    items: [{ productId, quantity: 2 }],
    paymentMode: 'PAY_AT_PICKUP',
    expectedTotal: '200.00',
    customer: { name: 'Clienta ITEST' }, // el cuerpo REAL del widget de «Nadie»: sólo el nombre
    modalidad: 'AL_LLEGAR',
    abrimosVisto: v.abrimos,
    valeHastaVisto: v.valeHasta,
    ...o,
  })
  /** El POST público; `sesion` = la clienta (con su teléfono probado salvo `soloCorreo`). */
  const pedir = (key: string, body: unknown, sesion?: { id: string; telSesion: string }, soloCorreo = false) => {
    let r = request(app).post(`/v/itest-alllegar-${RUN}/orders`).set('Idempotency-Key', key)
    if (sesion) r = r.set('x-test-customer', sesion.id)
    if (sesion && !soloCorreo) r = r.set('x-test-phone', sesion.telSesion)
    return r.send(body as object)
  }
  const guardadoDe = (key: string) =>
    prisma.onlineOrderGuardado.findUnique({ where: { venueId_idempotencyKey: { venueId: venueId!, idempotencyKey: key } } })
  /** Un pedido «ahora» por el servicio con la hora fija (la tienda abierta con su caja viva a esa hora). */
  const ahora = (key: string, o: Record<string, unknown> = {}) =>
    createOnlineOrder(
      {
        venueId: venueId!,
        idempotencyKey: key,
        items: [{ productId, quantity: 2 }],
        paymentMode: 'PAY_AT_PICKUP',
        expectedTotal: '200.00',
        customer: { name: 'Clienta ITEST' },
        customerId: null,
        verifiedPhone: null,
        now: MEDIODIA,
        ...o,
      } as any,
      PUEDE_CREAR,
    )
  const conCajaViva = () => prisma.onlineOrderingSettings.update({ where: { venueId: venueId! }, data: { lastToPayPollAt: MEDIODIA } })
  const atrapar = (p: Promise<unknown>) =>
    p.then(
      () => {
        throw new Error('se esperaba un rechazo')
      },
      (e: any) => e,
    )

  beforeAll(async () => {
    const org = await prisma.organization.create({
      data: {
        name: 'ITEST Al llegar Org',
        slug: `itest-alllegar-org-${RUN}`,
        email: `itest-alllegar-${RUN}@test.com`,
        phone: '5550000000',
      },
    })
    orgId = org.id
    const venue = await prisma.venue.create({
      data: { name: 'ITEST Al llegar', slug: `itest-alllegar-${RUN}`, organizationId: org.id, timezone: TZ },
    })
    venueId = venue.id
    const category = await prisma.menuCategory.create({ data: { venueId, name: 'Flautas', slug: `flautas-alllegar-${RUN}` } })
    productId = (
      await prisma.product.create({
        data: { venueId, name: 'Flautas', sku: `ALLLEGAR-${RUN}`, price: 100, categoryId: category.id, availableOnline: true },
      })
    ).id
    for (let i = 0; i < 12; i++) {
      const diez = `55${String(RUN).slice(-6)}${String(i).padStart(2, '0')}`
      const c = await prisma.customer.create({ data: { venueId, phone: `+52${diez}`, firstName: `Clienta ${i}` } })
      clientas.push({ id: c.id, telSesion: `+521${diez}`, tel: `+52${diez}`, diez })
    }
    await prisma.onlineOrderingSettings.create({
      data: {
        venueId,
        enabled: true,
        requiresAcceptance: false,
        acceptsPayAtPickup: true,
        acceptsCardOnline: false,
        prepareOnArrival: true,
      },
    })
    // Una caja capaz (aparato + persona con permiso) vista hace un momento: sin ella no se ofrece ni se admite (§3.9).
    await prisma.onlineOrderingCajaSignal.create({
      data: { venueId, deviceKey: `tpv-itest-${RUN}`, staffId: `staff-itest-${RUN}`, ultimaCapazAt: new Date(), lastSeenAt: new Date() },
    })
    clearPublicMenuCache()
  })

  beforeEach(async () => {
    jest
      .mocked(assertOrderingPlan)
      .mockReset()
      .mockResolvedValue(undefined as never)
    // «Nadie», encendida, con la función prendida, sin pausa y SIN caja viva (fuera de horario, CLOSED; en horario, OFFLINE: las dos
    // ofrecen «al llegar» a cualquier hora del día en que corra la prueba).
    await prisma.onlineOrderingSettings.update({
      where: { venueId: venueId! },
      data: {
        enabled: true,
        requiresAcceptance: false,
        acceptsPayAtPickup: true,
        acceptsCardOnline: false,
        prepareOnArrival: true,
        manualPause: false,
        pausedUntil: null,
        hours: HORARIO,
        lastToPayPollAt: null,
        lastInboxPollAt: null,
      },
    })
    // Los guardados de la prueba anterior ya no cuentan en los topes.
    await prisma.onlineOrderGuardado.updateMany({ where: { venueId: venueId!, status: 'GUARDADO' }, data: { status: 'CANCELADO' } })
  })

  afterAll(async () => {
    // Limpieza acotada: sin venueId NO se borra nada.
    if (!venueId) return
    const v = { venueId }
    await prisma.idempotencyRequest.deleteMany({ where: { organizationId: `venue:${venueId}` } })
    await prisma.onlineOrderGuardado.deleteMany({ where: v })
    await prisma.onlineOrderingCajaSignal.deleteMany({ where: v })
    await prisma.activityLog.deleteMany({ where: v })
    await prisma.onlineOrderCharge.deleteMany({ where: v })
    await prisma.onlineOrder.deleteMany({ where: v })
    await prisma.order.deleteMany({ where: v })
    await prisma.discount.deleteMany({ where: v })
    await prisma.product.deleteMany({ where: v })
    await prisma.menuCategory.deleteMany({ where: v })
    await prisma.customer.deleteMany({ where: v })
    await prisma.onlineOrderingSettings.deleteMany({ where: v })
    await prisma.venue.deleteMany({ where: { id: venueId } })
    if (orgId) await prisma.organization.deleteMany({ where: { id: orgId } })
  })

  it('GET /info trae alLlegar; el POST público con modalidad guarda: token y folio en la raíz, sin Order, OnlineOrder ni cargo', async () => {
    const vista: Vista = (await info()).alLlegar
    expect(vista).toMatchObject({ permitido: true })
    expect(new Date(vista.valeHasta!).toISOString()).toBe(vista.valeHasta)
    const clienta = siguienteClienta()
    const key = llave()
    const cuentasAntes = await prisma.onlineOrder.count({ where: { venueId: venueId! } })

    const r = await pedir(key, cuerpo(vista), clienta)
    expect(r.status).toBe(201)
    expect(r.body.data).toEqual({
      trackingToken: expect.stringMatching(/^[A-Za-z0-9_-]{32}$/),
      orderNumber: expect.stringMatching(/^W[A-Z2-9]{4}$/),
      total: '200.00',
      replay: false,
      guardado: { valeHasta: vista.valeHasta, abrimos: vista.abrimos },
    })
    const g = await guardadoDe(key)
    expect(g).toMatchObject({
      status: 'GUARDADO',
      folio: r.body.data.orderNumber,
      trackingToken: r.body.data.trackingToken,
      verifiedPhone: clienta.tel, // el canónico de la SESIÓN, aunque el cuerpo sólo traiga el nombre
      customerId: clienta.id,
      orderId: null,
    })
    expect(g!.total.toFixed(2)).toBe('200.00')
    expect(g!.request).toMatchObject({ items: [{ productId, quantity: 2 }], customer: { name: 'Clienta ITEST', phone: clienta.tel } })
    expect(await prisma.order.count({ where: { venueId: venueId!, externalId: `web:${key}` } })).toBe(0)
    expect(await prisma.onlineOrder.count({ where: { venueId: venueId! } })).toBe(cuentasAntes)
    expect(await prisma.onlineOrderCharge.count({ where: { venueId: venueId!, idempotencyKey: key } })).toBe(0)

    // la respuesta se perdió: la misma llave devuelve EL MISMO guardado
    const otra = await pedir(key, cuerpo(vista), clienta)
    expect(otra.status).toBe(200)
    expect(otra.body.data).toEqual({ ...r.body.data, replay: true })
    expect(await prisma.onlineOrderGuardado.count({ where: { venueId: venueId!, idempotencyKey: key } })).toBe(1)
  })

  it('hz:2eb4740a:D4 · AL_LLEGAR con un cupón que hoy no vale: 409 con el total sin él y no guarda; en su día, sí guarda', async () => {
    const vista: Vista = (await info()).alLlegar
    const clienta = siguienteClienta()
    const diaDe = (dias: number) => Number(formatInTimeZone(new Date(Date.now() + dias * 86_400_000), TZ, 'i')) % 7
    const discount = await prisma.discount.create({
      data: { venueId: venueId!, name: 'Miércoles', type: 'PERCENTAGE', value: 10, scope: 'ORDER', active: true, daysOfWeek: [diaDe(2)] },
    })
    await prisma.couponCode.create({ data: { discountId: discount.id, code: `MIER${RUN}` } })
    const conCupon = cuerpo(vista, { beneficios: { cupon: `MIER${RUN}` } })

    const key = llave()
    const fuera = await pedir(key, conCupon, clienta)
    expect([fuera.status, fuera.body.code]).toEqual([409, 'PRICE_CHANGED'])
    expect(await guardadoDe(key)).toBeNull()
    expect((await pedir(key, conCupon, clienta)).status).toBe(409) // la misma llave repite la decisión

    await prisma.discount.update({ where: { id: discount.id }, data: { daysOfWeek: [diaDe(0)] } })
    // Codex r4 #1: uno que todavía no empieza salía de la revisión antes de mirar su horario, y al llegar entraba. Tampoco se guarda.
    await prisma.discount.update({ where: { id: discount.id }, data: { validFrom: new Date(Date.now() + 86_400_000) } })
    expect((await pedir(llave(), conCupon, clienta)).status).toBe(409)
    await prisma.discount.update({ where: { id: discount.id }, data: { validFrom: null } })

    const aTiempo = llave()
    expect((await pedir(aTiempo, conCupon, clienta)).status).toBe(201)
    expect((await guardadoDe(aTiempo))!.request).toMatchObject({ beneficios: { cupon: `MIER${RUN}` } })
  })

  it('hz:2d85d6fc:D22 · AL_LLEGAR con el cupón de un grupo: a quien no está en él, 409 y no se guarda; a su gente, sí', async () => {
    const vista: Vista = (await info()).alLlegar
    const clienta = siguienteClienta()
    const grupo = await prisma.customerGroup.create({ data: { venueId: venueId!, name: `Empleados ${RUN}` } })
    const discount = await prisma.discount.create({
      data: { venueId: venueId!, name: 'Empleados', type: 'PERCENTAGE', value: 10, scope: 'CUSTOMER_GROUP', customerGroupId: grupo.id },
    })
    await prisma.couponCode.create({ data: { discountId: discount.id, code: `GRUPO${RUN}` } })
    const conCupon = cuerpo(vista, { beneficios: { cupon: `GRUPO${RUN}` } })

    const key = llave()
    const fuera = await pedir(key, conCupon, clienta)
    expect([fuera.status, fuera.body.code]).toEqual([409, 'PRICE_CHANGED'])
    expect(await guardadoDe(key)).toBeNull()

    await prisma.customer.update({ where: { id: clienta.id }, data: { customerGroupId: grupo.id } })
    const suya = llave()
    expect((await pedir(suya, conCupon, clienta)).status).toBe(201)
    expect((await guardadoDe(suya))!.request).toMatchObject({ beneficios: { cupon: `GRUPO${RUN}` } })
  })

  it('AL_LLEGAR con CARD_ONLINE sin la ventana que vio: error de validación por HTTP y no se guarda nada', async () => {
    const vista = (await info()).alLlegar
    const key = llave()
    const r = await pedir(key, cuerpo(vista, { paymentMode: 'CARD_ONLINE', valeHastaVisto: undefined }), siguienteClienta())
    expect(r.status).toBe(400)
    expect(r.body.error).toContain('Para que se prepare al llegar, se paga en caja')
    expect(await guardadoDe(key)).toBeNull()
  })

  it('rechazos del HTTP real (sin sembrar la fila): MODALIDAD_CAMBIO se repite igual y la cuenta «ahora» con esa llave choca; el 401 del teléfono no frena el reenvío verificado', async () => {
    const clienta = siguienteClienta()
    const vista = (await info()).alLlegar
    const key = llave()
    const otraVentana = { ...vista, valeHasta: '2000-01-01T00:00:00.000Z' }
    const r1 = await pedir(key, cuerpo(otraVentana), clienta)
    expect(r1.status).toBe(409)
    expect(r1.body).toMatchObject({
      code: 'MODALIDAD_CAMBIO',
      final: true,
      details: { alLlegar: { permitido: true, abrimos: vista.abrimos, valeHasta: vista.valeHasta } },
    })
    const r2 = await pedir(key, cuerpo(otraVentana), clienta)
    expect(r2.status).toBe(409)
    expect(r2.body).toEqual(r1.body) // código, cuerpo y marca `final`, iguales
    const r3 = await pedir(key, cuerpo(vista, { modalidad: 'AHORA' }), clienta)
    expect(r3.status).toBe(409)
    expect(r3.body).toMatchObject({ code: 'IDEMPOTENCY_KEY_CONFLICT', final: true })
    // Codex C4: la misma llave por tarjeta tampoco abre un borrador.
    const r4 = await pedir(key, cuerpo(vista, { modalidad: 'AHORA', paymentMode: 'CARD_ONLINE' }), clienta)
    expect(r4.status).toBe(409)
    expect(r4.body).toMatchObject({ code: 'IDEMPOTENCY_KEY_CONFLICT', final: true })
    expect(await prisma.onlineOrderCharge.count({ where: { venueId: venueId!, idempotencyKey: key } })).toBe(0)
    expect(await guardadoDe(key)).toBeNull()

    // Codex C5: tarjeta AHORA con la tienda sin caja y «al llegar» admitido: el MISMO MODALIDAD_CAMBIO (forma y ventana) que en caja.
    const kTarjeta = llave()
    const t1 = await pedir(kTarjeta, cuerpo(vista, { modalidad: 'AHORA', paymentMode: 'CARD_ONLINE' }), clienta)
    expect(t1.status).toBe(409)
    expect(t1.body).toMatchObject({
      code: 'MODALIDAD_CAMBIO',
      details: { alLlegar: { permitido: true, abrimos: vista.abrimos, valeHasta: vista.valeHasta } },
    })
    expect(await prisma.onlineOrderCharge.count({ where: { venueId: venueId!, idempotencyKey: kTarjeta } })).toBe(0)

    // sesión sólo con correo: 401 (bajo anon:<llave>), la repetición idéntica lo repite, y verificada la MISMA llave guarda
    const k2 = llave()
    const s1 = await pedir(k2, cuerpo(vista), clienta, true)
    expect(s1.status).toBe(401)
    expect(s1.body).toMatchObject({ code: 'PHONE_VERIFICATION_REQUIRED' })
    const s2 = await pedir(k2, cuerpo(vista), clienta, true)
    expect(s2.status).toBe(401)
    expect(s2.body).toMatchObject({ code: 'PHONE_VERIFICATION_REQUIRED', final: true })
    const s3 = await pedir(k2, cuerpo(vista), clienta)
    expect(s3.status).toBe(201)
    expect(s3.body.data).toMatchObject({ replay: false })
  })

  it('llave en los dos órdenes: guardado → «ahora» y → borrador de tarjeta chocan; «ahora» → guardado choca; PRICE_CHANGED de «ahora» → guardado choca y «ahora» lo repite', async () => {
    const clienta = siguienteClienta()
    const vista = (await info()).alLlegar

    // guardado primero
    const k1 = llave()
    expect((await pedir(k1, cuerpo(vista), clienta)).status).toBe(201)
    const sinModalidad = await pedir(
      k1,
      cuerpo(vista, { modalidad: undefined, abrimosVisto: undefined, valeHastaVisto: undefined }),
      clienta,
    )
    expect(sinModalidad.status).toBe(409)
    expect(sinModalidad.body).toMatchObject({ code: 'IDEMPOTENCY_KEY_CONFLICT', final: true })
    const tarjeta = await atrapar(
      createCardOnlineDraft(
        {
          venueId: venueId!,
          venueSlug: `itest-alllegar-${RUN}`,
          idempotencyKey: k1,
          items: [{ productId, quantity: 2 }],
          expectedTotal: '200.00',
          customer: { name: 'Clienta ITEST' },
          customerId: clienta.id,
          verifiedPhone: clienta.telSesion,
        },
        PUEDE_CREAR,
      ),
    )
    expect(tarjeta).toMatchObject({ statusCode: 409, code: 'IDEMPOTENCY_KEY_CONFLICT', final: true })
    expect(await prisma.order.count({ where: { venueId: venueId!, externalId: `web:${k1}` } })).toBe(0)
    expect(await prisma.onlineOrderCharge.count({ where: { venueId: venueId!, idempotencyKey: k1 } })).toBe(0)

    // «ahora» primero (la tienda abierta con su caja viva a mediodía): después el guardado con la misma llave choca
    await conCajaViva()
    const k2 = llave()
    const folio = await ahora(k2, {
      customer: { name: 'Clienta ITEST', phone: clienta.diez },
      customerId: clienta.id,
      verifiedPhone: clienta.telSesion,
    })
    expect(folio).toMatchObject({ replay: false, orderId: expect.any(String) })
    const despues = await pedir(k2, cuerpo(vista), clienta)
    expect(despues.status).toBe(409)
    expect(despues.body).toMatchObject({ code: 'IDEMPOTENCY_KEY_CONFLICT', final: true })
    expect(await guardadoDe(k2)).toBeNull()

    // PRICE_CHANGED decidido por «ahora» (anónimo, a precio de lista): el guardado con la misma llave (otra huella) choca; «ahora» lo repite
    const k3 = llave()
    const precio = await atrapar(ahora(k3, { expectedTotal: '150.00' }))
    expect(precio).toMatchObject({ statusCode: 409, code: 'PRICE_CHANGED', final: true })
    const choca = await pedir(k3, cuerpo(vista, { expectedTotal: '150.00' }), clienta)
    expect(choca.status).toBe(409)
    expect(choca.body).toMatchObject({ code: 'IDEMPOTENCY_KEY_CONFLICT', final: true })
    const repite = await atrapar(ahora(k3, { expectedTotal: '150.00' }))
    expect(repite).toMatchObject({ statusCode: 409, code: 'PRICE_CHANGED', message: precio.message, details: precio.details, final: true })
  })

  it('Codex r13 R13-03 · interruptor apagado: un pagar en caja rechazado (PAYMENT_MODE_NOT_ACCEPTED) no cambia lo que hace el borrador de tarjeta con la misma llave', async () => {
    // «Mi equipo» con su bandeja viva a mediodía, sin pagar al recoger y con la tarjeta prendida pero sin comercio que cobre.
    await prisma.onlineOrderingSettings.update({
      where: { venueId: venueId! },
      data: {
        prepareOnArrival: false,
        requiresAcceptance: true,
        acceptsPayAtPickup: false,
        acceptsCardOnline: true,
        lastInboxPollAt: MEDIODIA,
      },
    })
    const clienta = siguienteClienta()
    const key = llave()
    const sesion = { customer: { name: 'Clienta ITEST', phone: clienta.diez }, customerId: clienta.id, verifiedPhone: clienta.telSesion }
    const recoger = await atrapar(ahora(key, sesion))
    expect(recoger).toMatchObject({ statusCode: 400, code: 'PAYMENT_MODE_NOT_ACCEPTED', final: true })
    // Como en develop: el borrador sólo lee la cuenta, su borrador y la decisión de precio; llega a su propia validación (sin comercio).
    const tarjeta = await atrapar(
      createCardOnlineDraft(
        {
          venueId: venueId!,
          venueSlug: `itest-alllegar-${RUN}`,
          idempotencyKey: key,
          items: [{ productId, quantity: 2 }],
          expectedTotal: '200.00',
          now: MEDIODIA,
          ...sesion,
        },
        PUEDE_CREAR,
      ),
    )
    expect(tarjeta).toMatchObject({ statusCode: 400, code: 'CARD_PAYMENT_NOT_ACCEPTED' })
    expect(tarjeta.final).toBeUndefined()
  })

  it.each([
    ['/pause de 15 min', () => pauseOnlineOrdering(venueId!, 15, null)],
    ['PUT /settings que pausa', () => updateSettings(venueId!, { manualPause: true }, null)],
  ])('%s confirmado mientras el POST espera el candado de admisión: gana la pausa (rechazo durable)', async (_n, pausar) => {
    const clienta = siguienteClienta()
    const vista = (await info()).alLlegar
    const key = llave()
    let soltar!: () => void
    const suelto = new Promise<void>(r => (soltar = r))
    let avisar!: () => void
    const tomado = new Promise<void>(r => (avisar = r))
    const admision = prisma.$transaction(
      async tx => {
        await lockAdmission(tx, venueId!)
        avisar()
        await suelto
      },
      { timeout: 30_000, maxWait: 10_000 },
    )
    await tomado
    const envio = pedir(key, cuerpo(vista), clienta).then(r => r) // ya pasó la cotización y espera el candado
    const espera = async () =>
      (await prisma.$queryRaw<Array<{ n: number }>>`SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted`)[0]
        .n > 0
    await hastaQue(espera)
    expect(await espera()).toBe(true)
    await pausar()
    soltar()
    await admision
    const r = await envio
    expect(r.status).toBe(409)
    expect(r.body).toMatchObject({ code: 'MODALIDAD_CAMBIO', final: true, details: { status: 'PAUSED', alLlegar: { permitido: false } } })
    expect(await guardadoDe(key)).toBeNull()
    // durable: ya sin pausa, la misma llave repite el rechazo
    await prisma.onlineOrderingSettings.update({ where: { venueId: venueId! }, data: { manualPause: false, pausedUntil: null } })
    const otra = await pedir(key, cuerpo(vista), clienta)
    expect(otra.status).toBe(409)
    expect(otra.body).toEqual(r.body)
  })

  it('folio que choca con una cuenta abierta, un folio «Por entregar» cerrado en $0, uno cobrado que aún no pasa a «Por entregar» y un guardado vivo: se elige otro (pickOrderNumber también)', async () => {
    const folio = (n: string) => `W${n}`
    const sufijo = () =>
      randomUUID()
        .replace(/[^A-HJ-NP-Z2-9]/gi, '')
        .toUpperCase()
        .slice(0, 4)
        .padEnd(4, 'Z')
    const [abierta, porEntregar, vivo, libre, otroLibre, cobrado] = [1, 2, 3, 4, 5, 6].map(() => folio(sufijo()))
    const cuenta = (orderNumber: string, cerrada: boolean) =>
      prisma.order.create({
        data: {
          venueId: venueId!,
          orderNumber,
          type: 'PICKUP',
          source: 'WEB',
          originSystem: 'AVOQADO',
          status: cerrada ? 'COMPLETED' : 'PENDING',
          paymentStatus: cerrada ? 'PAID' : 'PENDING',
          contratoDePrecio: 'IVA_INCLUIDO',
          subtotal: cerrada ? 0 : 100,
          discountAmount: 0,
          taxAmount: 0,
          tipAmount: 0,
          total: cerrada ? 0 : 100,
          paidAmount: 0,
          remainingBalance: 0,
        },
      })
    await cuenta(abierta, false)
    const cero = await cuenta(porEntregar, true)
    await prisma.onlineOrder.create({
      data: {
        orderId: cero.id,
        venueId: venueId!,
        status: 'ACCEPTED',
        paymentMode: 'PAY_AT_PICKUP',
        trackingToken: `${randomUUID()}${randomUUID()}`.replace(/-/g, '').slice(0, 40),
        acceptDeadlineAt: new Date(Date.now() + 30 * 60_000),
        requiresAcceptance: false,
      },
    })
    // Codex C1: la caja lo cobró (la cuenta quedó pagada) y la pasada todavía no lo mueve a «Por entregar»: su folio sigue vivo.
    const pagada = await cuenta(cobrado, true)
    await prisma.onlineOrder.create({
      data: {
        orderId: pagada.id,
        venueId: venueId!,
        status: 'PENDING_ACCEPTANCE',
        paymentMode: 'PAY_AT_PICKUP',
        trackingToken: `${randomUUID()}${randomUUID()}`.replace(/-/g, '').slice(0, 40),
        acceptDeadlineAt: new Date(Date.now() + 30 * 60_000),
        requiresAcceptance: false,
      },
    })
    const clienta = siguienteClienta()
    const vista = (await info()).alLlegar
    jest.mocked(generateOrderNumber).mockReturnValueOnce(vivo)
    const primero = await pedir(llave(), cuerpo(vista), clienta)
    expect(primero.body.data.orderNumber).toBe(vivo)

    jest
      .mocked(generateOrderNumber)
      .mockReturnValueOnce(abierta)
      .mockReturnValueOnce(porEntregar)
      .mockReturnValueOnce(vivo)
      .mockReturnValueOnce(libre)
    const segundo = await pedir(llave(), cuerpo(vista), clienta)
    expect(segundo.status).toBe(201)
    expect(segundo.body.data.orderNumber).toBe(libre)

    jest
      .mocked(generateOrderNumber)
      .mockReturnValueOnce(vivo)
      .mockReturnValueOnce(porEntregar)
      .mockReturnValueOnce(cobrado)
      .mockReturnValueOnce(otroLibre)
    expect(await prisma.$transaction(tx => pickOrderNumber(tx, venueId!))).toBe(otroLibre)
  })

  it('tope de 3 guardados vivos por teléfono probado; uno vencido ya no cuenta', async () => {
    const clienta = siguienteClienta()
    const vista = (await info()).alLlegar
    for (let i = 0; i < 3; i++) expect((await pedir(llave(), cuerpo(vista), clienta)).status).toBe(201)
    const cuarto = await pedir(llave(), cuerpo(vista), clienta)
    expect(cuarto.status).toBe(409)
    expect(cuarto.body).toMatchObject({ code: 'TOO_MANY_PENDING_ORDERS', final: true })
    const uno = await prisma.onlineOrderGuardado.findFirst({ where: { venueId: venueId!, verifiedPhone: clienta.tel, status: 'GUARDADO' } })
    await prisma.onlineOrderGuardado.update({ where: { id: uno!.id }, data: { valeHasta: new Date(Date.now() - 60_000) } })
    expect((await pedir(llave(), cuerpo(vista), clienta)).status).toBe(201)
  })

  it('réplica de un guardado con la respuesta perdida y el negocio ya sin plan: devuelve el guardado; uno nuevo sin plan se rechaza', async () => {
    const clienta = siguienteClienta()
    const vista = (await info()).alLlegar
    const key = llave()
    const r = await pedir(key, cuerpo(vista), clienta)
    expect(r.status).toBe(201)
    jest
      .mocked(assertOrderingPlan)
      .mockRejectedValue(new ForbiddenError('Este negocio no recibe pedidos en línea.', 'FEATURE_NOT_AVAILABLE'))
    const otra = await pedir(key, cuerpo(vista), clienta)
    expect(otra.status).toBe(200)
    expect(otra.body.data).toEqual({ ...r.body.data, replay: true })
    const nueva = await pedir(llave(), cuerpo(vista), clienta)
    expect(nueva.status).toBe(403)
    expect(nueva.body).toMatchObject({ code: 'FEATURE_NOT_AVAILABLE', final: true })
  })

  /**
   * Plan 2, tarea 0: el rechazo «la tienda ya no recibe así» del borrador de tarjeta (`MODALIDAD_CAMBIO` y `ORDERING_*`) queda como LA
   * decisión de la llave, como el `PRICE_CHANGED`: el mismo envío lo repite aunque la tienda ya esté abierta, y un gemelo con la misma
   * llave que validó con la tienda abierta no crea borrador. Con un comercio de tarjeta de verdad (y Stripe simulado), para que la
   * repetición sí llegara a abrir un borrador si el rechazo no se guardara.
   */
  describe('tarjeta: el rechazo por tienda cerrada o cambio de modalidad queda bajo la llave', () => {
    let spy: jest.SpyInstance
    const DOS_DE_LA_TARDE = new Date(MEDIODIA.getTime() + 2 * 3600_000) // en horario; la caja viva de mediodía ya venció
    const tarjeta = (key: string, clienta: { id: string; telSesion: string }, o: Record<string, unknown> = {}, opts = PUEDE_CREAR) =>
      createCardOnlineDraft(
        {
          venueId: venueId!,
          venueSlug: `itest-alllegar-${RUN}`,
          idempotencyKey: key,
          items: [{ productId, quantity: 2 }],
          expectedTotal: '200.00',
          customer: { name: 'Clienta ITEST' },
          customerId: clienta.id,
          verifiedPhone: clienta.telSesion,
          now: MEDIODIA,
          ...o,
        } as any,
        opts,
      )
    const borradores = (key: string) => prisma.onlineOrderCharge.count({ where: { venueId: venueId!, idempotencyKey: key } })
    /** Lo que la tienda recibe: código, texto, detalles y la marca durable. */
    const forma = (e: any) => ({ statusCode: e.statusCode, code: e.code, message: e.message, details: e.details, final: e.final })

    beforeAll(async () => {
      const provider = await prisma.paymentProvider.upsert({
        where: { code: 'STRIPE_CONNECT' },
        update: {},
        create: { code: 'STRIPE_CONNECT', name: 'Stripe Connect', type: 'PAYMENT_PROCESSOR', countryCode: ['MX'] },
      })
      await prisma.ecommerceMerchant.create({
        data: {
          venueId: venueId!,
          businessName: 'ITEST Al llegar',
          contactEmail: `itest-alllegar-merchant-${RUN}@test.com`,
          publicKey: `pk_test_itest_alllegar_${RUN}`,
          secretKeyHash: `itest-alllegar-hash-${RUN}`,
          providerId: provider.id,
          providerCredentials: { connectAccountId: 'acct_itest_alllegar' },
          chargesEnabled: true,
          platformFeeBps: 100,
          sandboxMode: true,
        },
      })
      spy = jest.spyOn(StripeConnectProvider.prototype, 'createAuthorizationCheckout')
    })

    beforeEach(async () => {
      spy.mockReset()
      spy.mockImplementation(async (_m: any, p: any) => ({
        id: `cs_itest_${p.idempotencyKey}`,
        url: `https://checkout.stripe.test/${RUN}`,
      }))
      // Lo de la prueba anterior ya no ocupa cupo; «Nadie» con su tarjeta prendida y la caja que avisa tarjetas, ahora.
      await prisma.onlineOrderCharge.updateMany({ where: { venueId: venueId!, status: 'PENDING_AUTH' }, data: { status: 'ABANDONED' } })
      await prisma.onlineOrderingSettings.update({
        where: { venueId: venueId! },
        data: { cardOnlineNadie: true, cardAlertFastPollAt: new Date(), lastCardAlertPollAt: new Date() },
      })
    })

    afterAll(async () => {
      spy?.mockRestore()
      if (!venueId) return
      await prisma.onlineOrderCharge.deleteMany({ where: { venueId } }) // antes del comercio (Restrict)
      await prisma.ecommerceMerchant.deleteMany({ where: { venueId } })
      await prisma.onlineOrderingSettings.update({ where: { venueId }, data: { cardOnlineNadie: false, cardAlertFastPollAt: null } })
    })

    it('a · AHORA sin caja y con «al llegar» admitido: 409 MODALIDAD_CAMBIO; prendida la caja, la MISMA llave repite el 409 y no abre borrador ni sesión de Stripe', async () => {
      const clienta = siguienteClienta()
      const key = llave()
      const r1 = await atrapar(tarjeta(key, clienta, { modalidad: 'AHORA' }))
      expect(r1).toMatchObject({ statusCode: 409, code: 'MODALIDAD_CAMBIO', final: true, details: { alLlegar: { permitido: true } } })

      await conCajaViva() // la tienda queda OPEN a mediodía
      const r2 = await atrapar(tarjeta(key, clienta, { modalidad: 'AHORA' }))
      expect(forma(r2)).toEqual(forma(r1))
      expect(await borradores(key)).toBe(0)
      expect(spy).not.toHaveBeenCalled()
    })

    it.each([
      ['MODALIDAD_CAMBIO', { modalidad: 'AHORA' }],
      ['ORDERING_OFFLINE', {}],
    ])(
      'b · %s: un gemelo con la misma llave que validó con la tienda abierta, al llegar después al candado, recibe el mismo 409 y no crea borrador',
      async (codigo, extra) => {
        const clienta = siguienteClienta()
        const key = llave()
        await conCajaViva() // a mediodía la tienda está OPEN; a las dos de la tarde ya no (la caja dejó de avisar)
        // A pasa la lectura de la llave (libre) y se detiene en su validación; B decide y guarda mientras tanto.
        let soltar!: () => void
        const suelto = new Promise<void>(r => (soltar = r))
        let avisar!: () => void
        const detenido = new Promise<void>(r => (avisar = r))
        const a = atrapar(
          tarjeta(key, clienta, extra, {
            assertCanCreate: async () => {
              avisar()
              await suelto
            },
          }),
        )
        await detenido
        const b = await atrapar(tarjeta(key, clienta, { ...extra, now: DOS_DE_LA_TARDE }))
        expect(b).toMatchObject({ statusCode: 409, code: codigo, final: true })
        soltar()
        const rA = await a
        expect(forma(rA)).toEqual(forma(b))
        expect(await borradores(key)).toBe(0)
        expect(spy).not.toHaveBeenCalled()
      },
    )

    it('c · sin modalidad y sin caja: 409 ORDERING_OFFLINE; reabierta la tienda, la MISMA llave repite el 409 y no abre borrador', async () => {
      const clienta = siguienteClienta()
      const key = llave()
      const r1 = await atrapar(tarjeta(key, clienta))
      expect(r1).toMatchObject({ statusCode: 409, code: 'ORDERING_OFFLINE', final: true, details: { status: 'OFFLINE' } })

      await conCajaViva()
      const r2 = await atrapar(tarjeta(key, clienta))
      expect(forma(r2)).toEqual(forma(r1))
      expect(await borradores(key)).toBe(0)
      expect(spy).not.toHaveBeenCalled()
    })

    it('d · regresión: PRICE_CHANGED del borrador se repite igual; tras un ORDERING_* la llave NUEVA con la tienda abierta crea su borrador', async () => {
      const clienta = siguienteClienta()
      await conCajaViva()
      const kPrecio = llave()
      const p1 = await atrapar(tarjeta(kPrecio, clienta, { expectedTotal: '150.00' }))
      expect(p1).toMatchObject({ statusCode: 409, code: 'PRICE_CHANGED', final: true })
      const p2 = await atrapar(tarjeta(kPrecio, clienta, { expectedTotal: '150.00' }))
      expect(forma(p2)).toEqual(forma(p1))
      expect(await borradores(kPrecio)).toBe(0)

      const kCerrada = llave()
      const cerrada = await atrapar(tarjeta(kCerrada, clienta, { now: DOS_DE_LA_TARDE }))
      expect(cerrada).toMatchObject({ statusCode: 409, code: 'ORDERING_OFFLINE', final: true })
      const nueva = llave()
      const r = await tarjeta(nueva, clienta)
      expect(r).toMatchObject({ replay: false, status: 'AWAITING_PAYMENT', total: '200.00' })
      expect(await borradores(nueva)).toBe(1)
      expect(spy).toHaveBeenCalledTimes(1)
      // y su repetición es SU borrador
      await expect(tarjeta(nueva, clienta)).resolves.toMatchObject({ replay: true, trackingToken: r.trackingToken })
    })

    /** hz:be9ff982:D1 (Task 5): la clienta paga con tarjeta AL PEDIR con la caja apagada. */
    describe('hz:be9ff982:D1 · pagar con tarjeta «al llegar»: el borrador y el tope que comparte con los guardados', () => {
      let comercioId = ''
      const conTarjeta = (v: Vista, o: Record<string, unknown> = {}) => cuerpo(v, { paymentMode: 'CARD_ONLINE', ...o })
      const cargoDe = (key: string) =>
        prisma.onlineOrderCharge.findUnique({ where: { venueId_idempotencyKey: { venueId: venueId!, idempotencyKey: key } } })
      const cuenta = (c: { id: string; tel: string } | null) =>
        prisma.$transaction(tx => cuentaDelTopeAlLlegar(tx, venueId!, { customerId: c?.id ?? null, telefono: c?.tel ?? null }, new Date()))
      const enUnaHora = () => new Date(Date.now() + 3600_000)
      const haceUnaHora = () => new Date(Date.now() - 3600_000)
      /** Un pedido ya confirmado, como lo dejará la Task 6: la cuenta, su pedido en línea y su cargo. */
      const enEspera = async (
        clienta: { id: string; tel: string } | null,
        cargo: 'CAPTURING' | 'CAPTURED' | 'RELEASED' | 'CAPTURE_FAILED',
        pedido: { pickupDeadlineAt?: Date; salidaDeReservaId?: string } = {},
      ) => {
        const o = await prisma.order.create({
          data: {
            venueId: venueId!,
            orderNumber: `E${cuid().slice(-8)}`,
            source: 'WEB',
            subtotal: 200,
            taxAmount: 0,
            total: 200,
            customerId: clienta?.id,
            customerPhone: clienta?.tel,
            onlineOrder: {
              create: {
                venueId: venueId!,
                trackingToken: cuid(),
                acceptDeadlineAt: new Date(),
                paymentMode: 'CARD_ONLINE',
                requiresAcceptance: false,
                status: 'AWAITING_ARRIVAL',
                pickupDeadlineAt: enUnaHora(),
                ...pedido,
              },
            },
          },
          select: { onlineOrder: { select: { id: true } } },
        })
        await prisma.onlineOrderCharge.create({
          data: {
            venueId: venueId!,
            onlineOrderId: o.onlineOrder!.id,
            ecommerceMerchantId: comercioId,
            idempotencyKey: cuid(),
            trackingToken: cuid(),
            customerPhone: '',
            request: {},
            requestHash: cuid(),
            checkoutExpiresAt: new Date(),
            platformFeeBps: 0,
            applicationFeeCents: 0,
            amount: 200,
            status: cargo,
            merchantSnapshot: {},
          },
        })
      }

      // En una máquina cargada la simulación de beneficios pasa de sus 800 ms y contesta 503: no es lo que se prueba aquí.
      const limites = { ...SIMULACION.transaccion }
      beforeAll(async () => {
        Object.assign(SIMULACION.transaccion, { maxWait: 10_000, timeout: 20_000 })
        await prisma.venue.update({ where: { id: venueId! }, data: { phone: '5512345678' } })
        comercioId = (await prisma.ecommerceMerchant.findFirstOrThrow({ where: { venueId: venueId! }, select: { id: true } })).id
      })
      beforeEach(async () => {
        const vista = new Date()
        await prisma.onlineOrderingCajaSignal.updateMany({
          where: { venueId: venueId! },
          data: { ultimaCapazAt: vista, ultimaCapazPagadosAt: vista },
        })
        await prisma.onlineOrderingSettings.update({
          where: { venueId: venueId! },
          data: { cardAlLlegar: true, cardAlertFastPollAt: null }, // ninguna caja despierta: la tarjeta de AHORA no se ofrece
        })
        await prisma.onlineOrder.updateMany({ where: { venueId: venueId!, status: 'AWAITING_ARRIVAL' }, data: { status: 'COMPLETED' } })
      })
      afterAll(async () => {
        Object.assign(SIMULACION.transaccion, limites)
        await prisma.onlineOrderingSettings.update({ where: { venueId: venueId! }, data: { cardAlLlegar: false } })
      })

      it('la ruta pública completa: POST con CARD_ONLINE + AL_LLEGAR abre SU borrador con la ventana de /info, nunca un guardado; repetir da el mismo', async () => {
        const vista: Vista = (await info()).tarjetaAlLlegar
        expect(vista).toMatchObject({ valeHasta: expect.any(String) })
        const clienta = siguienteClienta()
        const key = llave()
        const r = await pedir(key, conTarjeta(vista), clienta)
        expect(r.status).toBe(201)
        expect(r.body.data).toMatchObject({ status: 'AWAITING_PAYMENT', total: '200.00', replay: false, checkoutUrl: expect.any(String) })
        expect(await cargoDe(key)).toMatchObject({
          status: 'PENDING_AUTH',
          customerPhone: '',
          request: { nadie: true, telefonoVerificado: clienta.tel, alLlegar: { valeHasta: vista.valeHasta, abrimos: vista.abrimos } },
        })
        expect(await guardadoDe(key)).toBeNull()
        expect(await prisma.order.count({ where: { venueId: venueId!, externalId: `web:${key}` } })).toBe(0)

        const otra = await pedir(key, conTarjeta(vista), clienta)
        expect(otra.status).toBe(200)
        expect(otra.body.data).toEqual({ ...r.body.data, replay: true })
        expect(spy).toHaveBeenCalledTimes(1)
        // La misma llave ya no sirve para guardarlo y pagar en caja.
        expect((await pedir(key, cuerpo(vista), clienta)).body).toMatchObject({ code: 'IDEMPOTENCY_KEY_CONFLICT', final: true })
      })

      it('otra ventana: 409 MODALIDAD_CAMBIO con la oferta de hoy, que la misma llave repite; apagada la casilla, el 400 de tarjeta', async () => {
        const vista: Vista = (await info()).tarjetaAlLlegar
        const clienta = siguienteClienta()
        const key = llave()
        const vieja = { ...vista, valeHasta: new Date(Date.parse(vista.valeHasta!) - 60_000).toISOString() }
        const r = await pedir(key, conTarjeta(vieja), clienta)
        expect(r.status).toBe(409)
        expect(r.body).toMatchObject({
          code: 'MODALIDAD_CAMBIO',
          final: true,
          details: { alLlegar: { permitido: true, valeHasta: vista.valeHasta, abrimos: vista.abrimos } },
        })
        expect((await pedir(key, conTarjeta(vieja), clienta)).body).toEqual(r.body)
        await prisma.onlineOrderingSettings.update({ where: { venueId: venueId! }, data: { cardAlLlegar: false } })
        const apagada = await pedir(llave(), conTarjeta(vista), clienta)
        expect(apagada.status).toBe(400)
        expect(apagada.body).toMatchObject({ code: 'CARD_PAYMENT_NOT_ACCEPTED' })
        expect(await prisma.onlineOrderCharge.count({ where: { venueId: venueId!, status: 'PENDING_AUTH' } })).toBe(0)
      })

      it('el tope compartido contra Postgres: guardado + borrador + pagado llenan los 3 de la clienta en los DOS escritores; lo vencido, lo liberado y lo de salida no', async () => {
        const { alLlegar, tarjetaAlLlegar }: { alLlegar: Vista; tarjetaAlLlegar: Vista } = await info()
        const clienta = siguienteClienta()
        const base = await cuenta(clienta)
        expect(base.clienta).toBe(0)
        // No ocupan: vencido (aunque su cargo siga sin resolver), liberado, fallido y el de la salida de una clase.
        await enEspera(clienta, 'CAPTURING', { pickupDeadlineAt: haceUnaHora() })
        await enEspera(clienta, 'RELEASED')
        await enEspera(clienta, 'CAPTURE_FAILED')
        await enEspera(clienta, 'CAPTURED', { salidaDeReservaId: 'r-itest' })
        // Ni su tarjeta de AHORA sin resolver (un borrador de «Nadie» sin `alLlegar`): ésa sólo ocupa el tope de cobros.
        await prisma.onlineOrderCharge.create({
          data: {
            venueId: venueId!,
            ecommerceMerchantId: comercioId,
            idempotencyKey: cuid(),
            trackingToken: cuid(),
            customerPhone: '',
            request: { nadie: true, customerId: clienta.id, telefonoVerificado: clienta.tel, cierreDeFranja: null },
            requestHash: cuid(),
            checkoutExpiresAt: enUnaHora(),
            platformFeeBps: 0,
            applicationFeeCents: 0,
            amount: 200,
            merchantSnapshot: {},
          },
        })
        expect(await cuenta(clienta)).toEqual(base)

        expect((await pedir(llave(), cuerpo(alLlegar), clienta)).status).toBe(201)
        const key = llave()
        expect((await pedir(key, conTarjeta(tarjetaAlLlegar), clienta)).status).toBe(201)
        // Su página de Stripe ya venció, pero nadie la ha resuelto: sigue ocupando.
        await prisma.onlineOrderCharge.update({ where: { id: (await cargoDe(key))!.id }, data: { checkoutExpiresAt: haceUnaHora() } })
        expect(await cuenta(clienta)).toEqual({ sucursal: base.sucursal + 2, clienta: 2 })
        await enEspera(clienta, 'CAPTURED')
        expect(await cuenta(clienta)).toEqual({ sucursal: base.sucursal + 3, clienta: 3 })

        for (const cuarto of [cuerpo(alLlegar), conTarjeta(tarjetaAlLlegar)]) {
          const r = await pedir(llave(), cuarto, clienta)
          expect(r.status).toBe(409)
          expect(r.body).toMatchObject({ code: 'TOO_MANY_PENDING_ORDERS' })
        }
        // A otra clienta no le estorba.
        expect((await pedir(llave(), conTarjeta(tarjetaAlLlegar), siguienteClienta())).status).toBe(201)
      })

      it('el tope de cobros (D661) cuenta el pedido en espera con su cargo sin resolver, aunque ya venciera; el de salida, no', async () => {
        const vista: Vista = (await info()).tarjetaAlLlegar
        const clienta = siguienteClienta()
        for (let i = 0; i < 3; i++) await enEspera(clienta, 'CAPTURING', { salidaDeReservaId: 'r-itest' })
        for (let i = 0; i < 2; i++) await enEspera(clienta, 'CAPTURING', { pickupDeadlineAt: haceUnaHora() })
        const key = llave()
        expect((await pedir(key, conTarjeta(vista), clienta)).status).toBe(201)
        expect((await pedir(llave(), conTarjeta(vista), clienta)).body).toMatchObject({ code: 'TOO_MANY_PENDING_ORDERS' })
      })

      it.each([
        ['clienta', 'el guardado llega primero', true, 2],
        ['clienta', 'el borrador llega primero', false, 2],
        ['sucursal', 'el guardado llega primero', true, 59],
        ['sucursal', 'el borrador llega primero', false, 59],
      ])('🔴 dos a la vez, uno por escritor, con UN lugar en la %s (%s): entra uno solo', async (_de, _n, guardadoPrimero, ocupados) => {
        const { alLlegar, tarjetaAlLlegar }: { alLlegar: Vista; tarjetaAlLlegar: Vista } = await info()
        const clienta = siguienteClienta()
        const porClienta = ocupados === 2
        await prisma.onlineOrderGuardado.createMany({
          data: Array.from({ length: ocupados }, () => ({
            venueId: venueId!,
            folio: `T${cuid().slice(-8)}`,
            trackingToken: cuid(),
            idempotencyKey: cuid(),
            requestHash: cuid(),
            request: {},
            total: 200,
            verifiedPhone: porClienta ? clienta.tel : `+5299${cuid().slice(-8)}`,
            customerId: porClienta ? clienta.id : null,
            valeHasta: enUnaHora(),
          })),
        })
        // El candado de admisión, tomado por fuera: los dos pasan su cotización y esperan en fila; al soltarlo entran uno tras otro.
        let soltar!: () => void
        const suelto = new Promise<void>(r => (soltar = r))
        let avisar!: () => void
        const tomado = new Promise<void>(r => (avisar = r))
        const admision = prisma.$transaction(
          async tx => {
            await lockAdmission(tx, venueId!)
            avisar()
            await suelto
          },
          { timeout: 30_000, maxWait: 10_000 },
        )
        await tomado
        const enFila = async () =>
          (
            await prisma.$queryRaw<Array<{ n: number }>>`
              SELECT count(*)::int AS n FROM pg_locks l JOIN pg_database d ON d.oid = l.database
              WHERE d.datname = current_database() AND l.locktype = 'advisory' AND NOT l.granted`
          )[0].n
        const guardar = () => pedir(llave(), cuerpo(alLlegar), clienta).then(r => r)
        const pagar = () => pedir(llave(), conTarjeta(tarjetaAlLlegar), clienta).then(r => r)
        const primero = (guardadoPrimero ? guardar : pagar)()
        await hastaQue(async () => (await enFila()) === 1, 20_000)
        const segundo = (guardadoPrimero ? pagar : guardar)()
        await hastaQue(async () => (await enFila()) === 2, 20_000)
        const esperaban = await enFila()
        soltar()
        await admision
        const [a, b] = await Promise.all([primero, segundo])
        expect(esperaban).toBe(2)
        expect(a.status).toBe(201)
        expect(b.status).toBe(409)
        expect(b.body.code).toBe(porClienta ? 'TOO_MANY_PENDING_ORDERS' : 'TOO_MANY_UNPAID_FOLIOS')
        expect((await cuenta(porClienta ? clienta : null))[porClienta ? 'clienta' : 'sucursal']).toBe(ocupados + 1)
      })
    })
  })
})
