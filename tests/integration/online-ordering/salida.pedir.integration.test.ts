/**
 * Integración (base REAL desechable) — Shake al salir de clase (hz:a5bfc2b4:D1), Tarea 4: pedir para la salida. El pedido es un guardado
 * ligado a su reserva: sin cuenta, sin cargo y sin inventario.
 *
 * El reloj: las clases son de MAÑANA y se pide a las 6:00 de ese día (la barra abre a las 7:00), salvo por HTTP, donde es la hora de
 * verdad. Los cruces se FUERZAN: una transacción se detiene con sus candados tomados y se comprueba en Postgres que la otra la espera.
 */
// Por HTTP se piden más de 5 por minuto con la misma sesión: el tope de la ruta tiene su prueba aparte.
jest.mock('express-rate-limit', () => ({ __esModule: true, default: () => (_req: any, _res: any, next: any) => next() }))
jest.mock('@/communication/sockets/managers/socketManager', () => {
  const sm = { getServer: jest.fn(), getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn(), broadcastToUser: jest.fn() }
  return { __esModule: true, default: sm, socketManager: sm }
})
jest.mock('@/communication/rabbitmq/gcal-push-consumer', () => ({
  __esModule: true,
  publishPushNotification: jest.fn().mockResolvedValue(undefined),
}))
jest.mock('@/services/reservation/avisosDeClase', () => ({
  __esModule: true,
  avisarClaseMovida: jest.fn().mockResolvedValue(undefined),
  avisarClaseCancelada: jest.fn().mockResolvedValue(undefined),
}))

import express from 'express'
import request from 'supertest'
import { Prisma } from '@prisma/client'
import { formatInTimeZone } from 'date-fns-tz'
import logger from '@/config/logger'
import prisma from '@/utils/prismaClient'
import { ForbiddenError, ServiceUnavailableError } from '@/errors/AppError'
import onlineOrderingPublicRoutes from '@/routes/public/onlineOrdering.public.routes'
import { cancelClassSession } from '@/services/dashboard/classSession.dashboard.service'
import { createCardOnlineDraft } from '@/services/online-ordering/card/draft.service'
import { ventanaAlLlegar } from '@/services/online-ordering/hours'
import { createOnlineOrder } from '@/services/online-ordering/order.service'
import { plazosDeSalida } from '@/services/online-ordering/salida/proyeccion'
import { updateSettings } from '@/services/online-ordering/settings.service'
import { cruzar, enEspera, esperarBloqueado } from '@tests/__helpers__/candadosDePostgres'
import { ADMITE_SALIDAS, H, TZ, a, abierta, mundoDeSalida } from './salida.mundo'

jest.setTimeout(60_000)

const AHORA = a('06:00')
const PUEDE_CREAR = { assertCanCreate: async () => {} }

describe('Shake al salir: pedir para la salida (integración, base real)', () => {
  const m = mundoDeSalida({ clave: 'pedir' })
  const { clase, reserva, cambiar, mover, ajustar, apuntar, conTelefono } = m
  type Clienta = Awaited<ReturnType<typeof conTelefono>>
  type Reserva = { id: string; confirmationCode: string }
  let ana: Clienta
  let shake: string
  let seq = 0
  const llave = () => `salida-pedir-${m.RUN}-${++seq}-`.padEnd(48, 'x')

  /** Reserva de `ana` (o de quien sea) para la clase de 8:00 a 9:00, o para la que se dé. */
  const deLas9 = async (quien = ana, sesion?: Parameters<typeof reserva>[0]) =>
    reserva(sesion ?? (await clase(a('08:00'))), { customerId: quien.id })
  interface Pide {
    llave?: string
    quien?: Clienta
    vista?: Date
    piezas?: number
    items?: Array<Record<string, unknown>>
    puede?: { assertCanCreate: () => Promise<void> }
    extra?: Record<string, unknown>
  }
  const pedir = (r: { confirmationCode: string }, p: Pide = {}) => {
    const quien = p.quien ?? ana
    const piezas = p.piezas ?? 1
    return createOnlineOrder(
      {
        venueId: m.venueId,
        idempotencyKey: p.llave ?? llave(),
        items: p.items ?? [{ productId: shake, quantity: piezas }],
        paymentMode: 'PAY_AT_PICKUP',
        expectedTotal: `${piezas * 100}.00`,
        customer: { name: 'Clienta ITEST' },
        customerId: quien.id,
        verifiedPhone: quien.telefono,
        modalidad: 'AL_LLEGAR',
        salidaCodigo: r.confirmationCode,
        salidaVista: (p.vista ?? a('09:00')).toISOString(),
        now: AHORA,
        ...p.extra,
      } as any,
      p.puede ?? PUEDE_CREAR,
    ) as Promise<any>
  }
  /** Un guardado normal de hoy, «al llegar», con la ventana que la tienda enseña a esa hora. */
  const pedirNormal = (quien: Clienta, key = llave()) => {
    const v = ventanaAlLlegar(ADMITE_SALIDAS.hours, AHORA, TZ)!
    const extra = {
      salidaCodigo: undefined,
      salidaVista: undefined,
      abrimosVisto: v.abrimos!.toISOString(),
      valeHastaVisto: v.valeHasta.toISOString(),
    }
    return pedir({ confirmationCode: '' }, { quien, llave: key, extra })
  }
  /** El rechazo tal como lo recibe la tienda. */
  const rechazo = (p: Promise<unknown>) =>
    p.then(
      r => {
        throw new Error(`se esperaba un rechazo y contestó ${JSON.stringify(r)}`)
      },
      (e: any) => ({ statusCode: e.statusCode, code: e.code, message: e.message, details: e.details, final: e.final }),
    )
  const guardados = (where: Prisma.OnlineOrderGuardadoWhereInput = {}) =>
    prisma.onlineOrderGuardado.findMany({ where: { venueId: m.venueId, ...where }, orderBy: { createdAt: 'asc' }, take: 200 })
  const decisiones = (idempotencyKey: string) =>
    prisma.idempotencyRequest.count({ where: { organizationId: `venue:${m.venueId}`, idempotencyKey } })
  /** `n` guardados vivos como `modelo` (con lo que se le cambie), escritos directo. */
  const muchos = async (n: number, modelo: { id: string }, extra: Partial<Prisma.OnlineOrderGuardadoCreateManyInput>) => {
    const g = await prisma.onlineOrderGuardado.findUniqueOrThrow({ where: { id: modelo.id } })
    await prisma.onlineOrderGuardado.createMany({
      data: Array.from({ length: n }, () => ({
        ...g,
        id: undefined,
        request: g.request as Prisma.InputJsonValue,
        desenlaceDeCierre: undefined,
        trackingToken: llave(),
        idempotencyKey: llave(),
        ...extra,
      })),
    })
  }
  const OFERTA = { permitido: true, clase: 'Yoga', salida: a('09:00').toISOString(), cierre: a('21:00').toISOString(), libres: 6 }

  beforeAll(async () => {
    await m.ponerTienda()
    shake = await m.bebida('Shakes')
    ana = await conTelefono()
  })

  beforeEach(async () => {
    await prisma.onlineOrderGuardado.deleteMany({ where: { venueId: m.venueId } })
    await ajustar(ADMITE_SALIDAS)
  })

  describe('pedir', () => {
    it('🔴 un guardado con su reserva y el techo de 72 h; ningún Order, OnlineOrder ni inventario; enseña el cierre de la barra', async () => {
      const r = await deLas9()
      const key = llave()
      const res = await pedir(r, { llave: key, piezas: 2 })
      expect(res).toEqual({
        trackingToken: expect.stringMatching(/^[A-Za-z0-9_-]{32}$/),
        orderNumber: expect.stringMatching(/^W[A-Z2-9]{4}$/),
        total: '200.00',
        replay: false,
        guardado: { valeHasta: a('21:00').toISOString(), abrimos: null },
      })
      const todos = await guardados()
      expect(todos).toHaveLength(1)
      expect(todos[0]).toMatchObject({
        status: 'GUARDADO',
        salidaDeReservaId: r.id,
        folio: res.orderNumber,
        trackingToken: res.trackingToken,
        idempotencyKey: key,
        customerId: ana.id,
        verifiedPhone: ana.telefono,
        valeHasta: new Date(a('09:00').getTime() + 72 * H),
        abrimos: null,
        orderId: null,
        request: { items: [{ productId: shake, quantity: 2 }], expectedTotal: '200.00' },
      })
      const v = { where: { venueId: m.venueId } }
      expect([await prisma.order.count(v), await prisma.onlineOrder.count(v), await prisma.onlineOrderCharge.count(v)]).toEqual([0, 0, 0])
      expect([await prisma.inventoryPosting.count(v), await prisma.payment.count(v)]).toEqual([0, 0])
    })

    it('con el código de la reserva vieja (ya cambió de clase) queda ligado a la de hoy', async () => {
      const vieja = await deLas9()
      const hoy = await cambiar(vieja.id, (await clase(a('10:00'))).id)
      await pedir(vieja, { vista: a('11:00') })
      expect(await guardados()).toMatchObject([{ salidaDeReservaId: hoy.id, valeHasta: new Date(a('11:00').getTime() + 72 * H) }])
    })

    describe('por HTTP', () => {
      const app = express()
      app.use(express.json())
      app.use('/venues/:venueSlug/ordering', onlineOrderingPublicRoutes)
      app.use((err: any, _req: any, res: any, _next: any) => res.status(err.statusCode ?? 500).json({ code: err.code, error: err.message }))
      const ruta = (camino: string) => `/venues/${m.slug}/ordering/${camino}`
      const post = (key: string, body: object, sesion: string | null = ana.sesion) => {
        const r = request(app).post(ruta('orders')).set('Idempotency-Key', key)
        return (sesion ? r.set('Authorization', `Bearer ${sesion}`) : r).send(body)
      }
      const ver = (r: Reserva) =>
        request(app)
          .get(ruta(`salida/${r.confirmationCode}`))
          .set('Authorization', `Bearer ${ana.sesion}`)
      const cuerpo = (r: Reserva, o: Record<string, unknown> = {}) => ({
        items: [{ productId: shake, quantity: 1 }],
        paymentMode: 'PAY_AT_PICKUP',
        expectedTotal: '100.00',
        customer: { name: 'Clienta ITEST' },
        modalidad: 'AL_LLEGAR',
        salidaCodigo: r.confirmationCode,
        salidaVista: a('09:00').toISOString(),
        ...o,
      })

      it('🔴 tienda CERRADA ahora y clase de mañana → guardado; repetir da el mismo; y la reserva ya dice «ya pediste»', async () => {
        const hoy = formatInTimeZone(new Date(), TZ, 'EEEE').toLowerCase()
        await ajustar({ hours: { ...ADMITE_SALIDAS.hours, [hoy]: { enabled: false, ranges: [] } } })
        expect((await request(app).get(ruta('info'))).body.data.status).toBe('CLOSED')
        const r = await deLas9()
        const vista = await ver(r)
        expect(vista.body.data).toEqual(OFERTA)

        const key = llave()
        const res = await post(key, cuerpo(r, { salidaVista: vista.body.data.salida }))
        expect(res.status).toBe(201)
        expect(res.body.data).toMatchObject({ replay: false, guardado: { valeHasta: a('21:00').toISOString(), abrimos: null } })
        const otra = await post(key, cuerpo(r, { salidaVista: vista.body.data.salida }))
        expect([otra.status, otra.body.data]).toEqual([200, { ...res.body.data, replay: true }])
        expect(await guardados()).toHaveLength(1)
        expect((await ver(r)).body.data).toEqual({
          permitido: false,
          motivo: 'YA_PEDISTE',
          trackingToken: res.body.data.trackingToken,
          folio: res.body.data.orderNumber,
        })
      })

      it('un rechazo llega con su código, `final` y la oferta de hoy, igual al repetir la llave', async () => {
        const r = await deLas9()
        const key = llave()
        const uno = await post(key, cuerpo(r, { salidaVista: a('08:30').toISOString() }))
        expect(uno.status).toBe(409)
        expect(uno.body).toMatchObject({ code: 'SALIDA_CAMBIO', final: true, details: OFERTA })
        const dos = await post(key, cuerpo(r, { salidaVista: a('08:30').toISOString() }))
        expect([dos.status, dos.body]).toEqual([409, uno.body])
      })

      it.each<[string, Record<string, unknown>]>([
        ['con tarjeta en línea', { paymentMode: 'CARD_ONLINE' }],
        ['para ahora', { modalidad: 'AHORA' }],
        ['sin modalidad', { modalidad: undefined }],
        ['sin la salida que vio', { salidaVista: undefined }],
        ['sólo con la salida que vio', { salidaCodigo: undefined }],
      ])('%s → 400 y nada guardado', async (_caso, o) => {
        const key = llave()
        expect((await post(key, cuerpo(await deLas9(), o))).status).toBe(400)
        expect([await guardados(), await decisiones(key)]).toEqual([[], 0])
      })

      it('sin sesión → 401 PHONE_VERIFICATION_REQUIRED', async () => {
        const res = await post(llave(), cuerpo(await deLas9()), null)
        expect([res.status, res.body.code]).toEqual([401, 'PHONE_VERIFICATION_REQUIRED'])
        expect(await guardados()).toEqual([])
      })
    })

    it('sin teléfono probado → 401 PHONE_VERIFICATION_REQUIRED, como hoy; ya verificada, la MISMA llave guarda', async () => {
      const r = await deLas9()
      const key = llave()
      expect(await rechazo(pedir(r, { llave: key, extra: { verifiedPhone: null } }))).toMatchObject({
        statusCode: 401,
        code: 'PHONE_VERIFICATION_REQUIRED',
      })
      expect(await pedir(r, { llave: key })).toMatchObject({ replay: false })
    })

    it('con paquete → PACK_NOT_FOR_LATER', async () => {
      const items = [{ creditPackId: 'cpack00000000000000000001', quantity: 1 }]
      expect(await rechazo(pedir(await deLas9(), { items }))).toMatchObject({ code: 'PACK_NOT_FOR_LATER', final: true })
      expect(await guardados()).toEqual([])
    })

    it('🔴 la reserva de otra clienta, o una que no existe → el mismo 404, y la llave queda libre', async () => {
      const ajena = await deLas9(await conTelefono())
      const key = llave()
      const uno = await rechazo(pedir(ajena, { llave: key }))
      expect(uno).toEqual({
        statusCode: 404,
        code: 'SALIDA_NO_ENCONTRADA',
        message: 'No encontramos esa reserva.',
        details: undefined,
        final: undefined,
      })
      expect(await rechazo(pedir({ confirmationCode: 'RES-NADA22' }))).toEqual(uno)
      expect([await guardados(), await decisiones(key)]).toEqual([[], 0])
      expect(await pedir(await deLas9(), { llave: key })).toMatchObject({ replay: false })
    })
  })

  describe('los cuatro rechazos definitivos', () => {
    it('🔴 la clase se movió entre ver y confirmar → SALIDA_CAMBIO con la salida nueva; confirmarla usa otra llave', async () => {
      const sesion = await clase(a('08:00'))
      const r = await deLas9(ana, sesion)
      await mover(sesion, a('10:00'))
      const key = llave()
      const cambio = await rechazo(pedir(r, { llave: key }))
      expect(cambio).toEqual({
        statusCode: 409,
        code: 'SALIDA_CAMBIO',
        message: expect.any(String),
        details: { ...OFERTA, salida: a('11:00').toISOString() },
        final: true,
      })
      expect(await guardados()).toEqual([])
      // La misma llave repite lo decidido, aunque ya mande la hora nueva; con otra, entra.
      expect(await rechazo(pedir(r, { llave: key, vista: a('11:00') }))).toEqual(cambio)
      expect(await pedir(r, { vista: a('11:00') })).toMatchObject({ replay: false })
    })

    it('la cancelaron → SALIDA_NO_DISPONIBLE; empezó, la barra cierra antes o falta más de 48 h, también, cada una con su motivo', async () => {
      const sesion = await clase(a('08:00'))
      const cancelada = await deLas9(ana, sesion)
      await cancelClassSession(m.venueId, sesion.id)
      const r = await deLas9()
      const lejana = await deLas9(ana, await clase(a('08:00', 3)))
      const motivos = [
        await rechazo(pedir(cancelada)),
        await rechazo(pedir(r, { extra: { now: a('08:10') } })),
        await rechazo(pedir(lejana, { vista: a('09:00', 3) })),
      ]
      await ajustar({ hours: abierta('07:00', '09:10') })
      motivos.push(await rechazo(pedir(r)))
      expect(motivos.map(e => [e.statusCode, e.code, e.final, e.details])).toEqual(
        ['NO_SE_OFRECE', 'TARDE', 'LEJOS', 'BARRA_CERRADA'].map(motivo => [
          409,
          'SALIDA_NO_DISPONIBLE',
          true,
          { permitido: false, motivo },
        ]),
      )
      expect(await guardados()).toEqual([])
    })

    it.each<[number, number, string]>([
      [3, 2, 'Ya sólo quedan 2 lugares para tu salida. Quita algo e inténtalo otra vez.'],
      [2, 1, 'Ya sólo queda 1 lugar para tu salida. Quita algo e inténtalo otra vez.'],
    ])(
      'pide %i con %i libres → SALIDA_LLENA y dice cuántos quedan; quita una y, con otra llave, entra',
      async (piezas, libres, message) => {
        await apuntar((await deLas9(await conTelefono())).id, { piezas: 6 - libres })
        const r = await deLas9()
        expect(await rechazo(pedir(r, { piezas }))).toEqual({
          statusCode: 409,
          code: 'SALIDA_LLENA',
          message,
          details: { ...OFERTA, libres },
          final: true,
        })
        expect(await pedir(r, { piezas: piezas - 1 })).toMatchObject({ replay: false })
      },
    )

    it('pide 1 sin lugares, o ya pasada del tope (el dueño lo bajó) → la barra ya está llena', async () => {
      await apuntar((await deLas9(await conTelefono())).id, { piezas: 6 })
      const r = await deLas9()
      for (const bebidasPorSalida of [6, 5]) {
        await ajustar({ bebidasPorSalida })
        expect(await rechazo(pedir(r))).toEqual({
          statusCode: 409,
          code: 'SALIDA_LLENA',
          message: 'La barra ya está llena para tu salida. Puedes pedir directo ahí.',
          details: { permitido: false, motivo: 'LLENO' },
          final: true,
        })
      }
    })

    it('las piezas de dos renglones cuentan juntas', async () => {
      await ajustar({ bebidasPorSalida: 3 })
      const items = [
        { productId: shake, quantity: 2 },
        { productId: shake, quantity: 2 },
      ]
      expect(await rechazo(pedir(await deLas9(), { items, extra: { expectedTotal: '400.00' } }))).toMatchObject({ code: 'SALIDA_LLENA' })
    })

    it.each<[string, (r: Reserva) => Promise<Pide | void>]>([
      ['con la tienda apagada', async () => void (await ajustar({ enabled: false }))],
      ['sin plan', async () => ({ puede: { assertCanCreate: () => Promise.reject(new ForbiddenError('Sin plan', 'PLAN_REQUIRED')) } })],
      [
        'con la clase cancelada',
        async r =>
          void (await prisma.classSession.updateMany({ where: { reservations: { some: { id: r.id } } }, data: { status: 'CANCELLED' } })),
      ],
      ['con la barra llena', async () => void (await ajustar({ bebidasPorSalida: 1 }))],
      ['con un paquete en el carrito', async () => ({ items: [{ creditPackId: 'cpack00000000000000000001', quantity: 1 }] })],
    ])('🔴 ya pidió, desde otro celular y %s → SALIDA_YA_PEDISTE con su folio', async (_caso, dejar) => {
      const r = await deLas9()
      const pedido = await pedir(r)
      const p = (await dejar(r)) ?? {}
      expect(await rechazo(pedir(r, p))).toEqual({
        statusCode: 409,
        code: 'SALIDA_YA_PEDISTE',
        message: 'Ya pediste para esta salida.',
        details: { permitido: false, motivo: 'YA_PEDISTE', trackingToken: pedido.trackingToken, folio: pedido.orderNumber },
        final: true,
      })
      expect(await guardados()).toHaveLength(1)
    })

    /** Cada rechazo con lo que lo causa y lo que lo quita. */
    const CAUSAS: Array<[string, (r: Reserva) => Promise<unknown>, () => Promise<unknown>]> = [
      ['SALIDA_CAMBIO', async r => mover(await sesionDe(r), a('10:00')), async () => {}],
      ['SALIDA_LLENA', () => ajustar({ bebidasPorSalida: 1 }), () => ajustar({ bebidasPorSalida: 6 })],
      ['SALIDA_NO_DISPONIBLE', () => ajustar({ manualPause: true }), () => ajustar({ manualPause: false })],
      [
        'SALIDA_YA_PEDISTE',
        r => pedir(r),
        () => prisma.onlineOrderGuardado.updateMany({ where: { venueId: m.venueId }, data: { status: 'CANCELADO_POR_CLIENTA' } }),
      ],
    ]
    const sesionDe = async (r: Reserva) =>
      (await prisma.reservation.findUniqueOrThrow({ where: { id: r.id }, select: { classSession: true } })).classSession!

    it.each(CAUSAS)(
      '%s queda bajo su llave: repetirla da lo mismo aunque la causa ya no esté; con ella chocan otro carrito, «ahora» y la tarjeta',
      async (code, causar, quitar) => {
        const r = await deLas9()
        const key = llave()
        await causar(r)
        const uno = await rechazo(pedir(r, { llave: key, piezas: 2 }))
        expect(uno).toMatchObject({ statusCode: 409, code, final: true })
        await quitar()
        expect(await rechazo(pedir(r, { llave: key, piezas: 2 }))).toEqual(uno)

        const choque = { statusCode: 409, code: 'IDEMPOTENCY_KEY_CONFLICT', final: true }
        expect(await rechazo(pedir(r, { llave: key }))).toMatchObject(choque)
        expect(
          await rechazo(pedir(r, { llave: key, extra: { modalidad: 'AHORA', salidaCodigo: undefined, salidaVista: undefined } })),
        ).toMatchObject(choque)
        const tarjeta = createCardOnlineDraft(
          {
            venueId: m.venueId,
            venueSlug: m.slug,
            idempotencyKey: key,
            items: [{ productId: shake, quantity: 2 }],
            expectedTotal: '200.00',
            customer: { name: 'Clienta ITEST' },
            customerId: ana.id,
            verifiedPhone: ana.telefono,
            now: AHORA,
          },
          PUEDE_CREAR,
        )
        expect(await rechazo(tarjeta)).toMatchObject(choque)
        expect(await prisma.onlineOrderCharge.count({ where: { venueId: m.venueId } })).toBe(0)
      },
    )
  })

  describe('la misma llave', () => {
    it('🔴 respuesta perdida → el mismo folio, aunque entre las dos haya cambiado de clase, con el cierre de su clase de hoy', async () => {
      const r = await deLas9()
      const key = llave()
      const uno = await pedir(r, { llave: key })
      await ajustar({ hours: abierta('07:00', '20:00') })
      await cambiar(r.id, (await clase(a('16:00'))).id)
      expect(await pedir(r, { llave: key })).toEqual({
        ...uno,
        replay: true,
        guardado: { valeHasta: a('20:00').toISOString(), abrimos: null },
      })
      expect(await guardados()).toHaveLength(1)
    })

    it('la clase se canceló entre las dos → el mismo folio, que ya no vale después de ahora', async () => {
      const sesion = await clase(a('08:00'))
      const r = await deLas9(ana, sesion)
      const key = llave()
      const uno = await pedir(r, { llave: key })
      await cancelClassSession(m.venueId, sesion.id)
      expect(await pedir(r, { llave: key })).toEqual({
        ...uno,
        replay: true,
        guardado: { valeHasta: AHORA.toISOString(), abrimos: null },
      })
    })

    it('el dueño guardó un horario sin esa hora → el mismo folio, que vale hasta su salida; uno NUEVO sigue sin poder hacerse', async () => {
      const [r, otra] = [await deLas9(), await deLas9()]
      const key = llave()
      const uno = await pedir(r, { llave: key })
      await ajustar({ hours: abierta('10:00', '21:00') })
      expect(await pedir(r, { llave: key })).toEqual({
        ...uno,
        replay: true,
        guardado: { valeHasta: a('09:00').toISOString(), abrimos: null },
      })
      expect(await rechazo(pedir(otra))).toMatchObject({ code: 'SALIDA_NO_DISPONIBLE', details: { motivo: 'BARRA_CERRADA' } })
    })

    it('el mismo carrito para OTRA reserva con esa llave → choca', async () => {
      const key = llave()
      await pedir(await deLas9(), { llave: key })
      expect(await rechazo(pedir(await deLas9(), { llave: key }))).toMatchObject({ code: 'IDEMPOTENCY_KEY_CONFLICT', final: true })
    })

    it('🔴 un fallo pasajero nunca queda como decisión: el plan que no se pudo consultar, o la base que tumba la transacción', async () => {
      const r = await deLas9()
      const key = llave()
      const sinPlan = {
        assertCanCreate: () => Promise.reject(new ServiceUnavailableError('No pudimos verificar', 'FEATURE_CHECK_UNAVAILABLE')),
      }
      expect(await rechazo(pedir(r, { llave: key, puede: sinPlan }))).toMatchObject({ statusCode: 503, final: undefined })

      const original = prisma.$transaction.bind(prisma) as (...x: unknown[]) => Promise<unknown>
      const espia = jest.spyOn(prisma, '$transaction').mockImplementationOnce(((cuerpo: (tx: unknown) => Promise<unknown>, o?: unknown) =>
        original(async (tx: unknown) => {
          await cuerpo(tx)
          throw new Prisma.PrismaClientKnownRequestError('could not serialize access', { code: 'P2034', clientVersion: 'x' })
        }, o)) as never)
      try {
        expect(await rechazo(pedir(r, { llave: key }))).toMatchObject({ code: 'P2034', final: undefined })
      } finally {
        espia.mockRestore()
      }
      expect([await guardados(), await decisiones(key)]).toEqual([[], 0])
      expect(await pedir(r, { llave: key })).toMatchObject({ replay: false })
    })
  })

  describe('los topes de los guardados normales', () => {
    it('60 normales vivos, 3 de su mismo teléfono, no frenan una salida; a otro normal sí', async () => {
      const normal = await apuntar((await deLas9()).id)
      const modelo = { salidaDeReservaId: null, verifiedPhone: ana.telefono }
      await prisma.onlineOrderGuardado.update({ where: { id: normal.id }, data: modelo })
      await muchos(2, normal, {})
      expect(await rechazo(pedirNormal(ana))).toMatchObject({ code: 'TOO_MANY_PENDING_ORDERS' })
      await muchos(57, normal, { verifiedPhone: '+525500000001' })
      expect(await rechazo(pedirNormal(await conTelefono()))).toMatchObject({ code: 'TOO_MANY_UNPAID_FOLIOS' })
      expect(await pedir(await deLas9())).toMatchObject({ replay: false })
    })

    it('60 de salida, 3 del mismo teléfono, no frenan a un normal', async () => {
      const deSalida = await apuntar((await deLas9()).id)
      await prisma.onlineOrderGuardado.update({ where: { id: deSalida.id }, data: { verifiedPhone: ana.telefono } })
      await muchos(59, deSalida, {})
      expect(await pedirNormal(ana)).toMatchObject({ replay: false })
      expect(await guardados({ salidaDeReservaId: null })).toHaveLength(1)
    })
  })

  describe('🔴 cruces', () => {
    const ADMISION = /pg_advisory_xact_lock/
    const RESERVA = /UPDATE "Reservation"/

    it('queda 1 lugar y piden dos a la vez → uno guardado, el otro SALIDA_LLENA', async () => {
      await ajustar({ bebidasPorSalida: 1 })
      const eva = await conTelefono()
      const [suya, deEva] = [await deLas9(), await deLas9(eva)]
      const [uno, otro] = await cruzar(
        prisma,
        () => pedir(suya),
        () => rechazo(pedir(deEva, { quien: eva })),
        ADMISION,
      )
      expect(uno).toMatchObject({ replay: false })
      expect(otro).toMatchObject({ code: 'SALIDA_LLENA', final: true })
      expect(await guardados()).toMatchObject([{ salidaDeReservaId: suya.id }])
    })

    it('la misma clienta desde dos celulares → uno guardado, el otro SALIDA_YA_PEDISTE con ese folio', async () => {
      const r = await deLas9()
      const [uno, otro] = await cruzar(
        prisma,
        () => pedir(r),
        () => rechazo(pedir(r)),
        ADMISION,
      )
      expect(otro).toMatchObject({
        code: 'SALIDA_YA_PEDISTE',
        details: { trackingToken: uno.trackingToken, folio: uno.orderNumber },
        final: true,
      })
      expect(await guardados()).toHaveLength(1)
    })

    it('dos envíos con la MISMA llave → uno crea y el otro recibe el mismo folio', async () => {
      const r = await deLas9()
      const key = llave()
      const [uno, otro] = await cruzar(
        prisma,
        () => pedir(r, { llave: key }),
        () => pedir(r, { llave: key }),
        ADMISION,
      )
      expect(otro).toEqual({ ...uno, replay: true })
      expect(await guardados()).toHaveLength(1)
    })

    it.each<[string, Parameters<typeof updateSettings>[1]]>([
      ['apaga la tienda', { enabled: false }],
      ['la pone en pausa', { manualPause: true }],
      ['quita «Recibir pedidos aunque no haya nadie en caja»', { prepareOnArrival: false }],
    ])('el dueño %s entre que se cotizó y se escribe → SALIDA_NO_DISPONIBLE y nada guardado', async (_caso, cambio) => {
      const r = await deLas9()
      const [, e] = await cruzar(
        prisma,
        () => updateSettings(m.venueId, cambio, null),
        () => rechazo(pedir(r)),
        /"OnlineOrderingSettings".*FOR SHARE/,
      )
      expect(e).toMatchObject({ code: 'SALIDA_NO_DISPONIBLE', details: { motivo: 'NO_SE_OFRECE' }, final: true })
      expect(await guardados()).toEqual([])
    })

    it('ella cambia de clase, o el estudio la mueve, entre que se cotizó y se escribe → SALIDA_CAMBIO con la nueva', async () => {
      const r = await deLas9()
      const otraClase = await clase(a('10:00'))
      const sesion = await clase(a('08:00'))
      const movida = await deLas9(ana, sesion)
      const nueva = { ...OFERTA, salida: a('11:00').toISOString() }
      const [, uno] = await cruzar(
        prisma,
        () => cambiar(r.id, otraClase.id),
        () => rechazo(pedir(r)),
        RESERVA,
      )
      expect(uno).toMatchObject({ code: 'SALIDA_CAMBIO', details: nueva, final: true })
      const [, dos] = await cruzar(
        prisma,
        () => mover(sesion, a('10:00')),
        () => rechazo(pedir(movida)),
        RESERVA,
      )
      expect(dos).toMatchObject({ code: 'SALIDA_CAMBIO', details: nueva, final: true })
      expect(await guardados()).toEqual([])
    })

    it('ella cambia de clase mientras su pedido se escribe → el cambio espera y se lleva el pedido', async () => {
      const r = await deLas9()
      const otraClase = await clase(a('10:00'))
      const [, nueva] = await cruzar(
        prisma,
        () => pedir(r),
        () => cambiar(r.id, otraClase.id),
        /"Reservation"/,
      )
      const [g] = await guardados()
      expect(g.salidaDeReservaId).toBe(r.id)
      expect((await plazosDeSalida(prisma, [g])).get(g.id)).toMatchObject({ salida: a('11:00') })
      expect(await rechazo(pedir(nueva, { vista: a('11:00') }))).toMatchObject({ code: 'SALIDA_YA_PEDISTE', details: { folio: g.folio } })
    })

    it('el estudio mueve la clase, o la cancela, mientras el pedido se escribe → espera; el pedido sigue a la clase o se queda sin plazo', async () => {
      const [movida, cancelada] = [await clase(a('08:00')), await clase(a('08:00'))]
      const casos: Array<[typeof movida, () => Promise<unknown>, object | undefined]> = [
        [movida, () => mover(movida, a('10:00')), { salida: a('11:00') }],
        [cancelada, () => cancelClassSession(m.venueId, cancelada.id), undefined],
      ]
      for (const [sesion, cambio, plazo] of casos) {
        const r = await deLas9(ana, sesion)
        await cruzar(prisma, () => pedir(r), cambio, /"Reservation"/)
        const [g] = await guardados({ salidaDeReservaId: r.id })
        const hoy = (await plazosDeSalida(prisma, [g])).get(g.id)
        if (plazo) expect(hoy).toMatchObject(plazo)
        else expect(hoy).toBeUndefined()
      }
    })

    it('la reserva deja de ser suya mientras se espera su candado → 404, sin pedido y con la llave libre', async () => {
      const r = await deLas9()
      const otra = await conTelefono()
      const key = llave()
      const [, e] = await cruzar(
        prisma,
        () => prisma.$transaction(tx => tx.reservation.update({ where: { id: r.id }, data: { customerId: otra.id } })),
        () => rechazo(pedir(r, { llave: key })),
        RESERVA,
      )
      expect(e).toMatchObject({ statusCode: 404, code: 'SALIDA_NO_ENCONTRADA', final: undefined })
      expect([await guardados(), await decisiones(key)]).toEqual([[], 0])
    })

    it('🔴 se cruza con «juntar fichas» y Postgres la tumba (40P01) → se repite y queda un solo pedido', async () => {
      const r = await deLas9()
      const avisos = jest.spyOn(logger, 'warn')
      let pedido!: Promise<any>
      // El orden de `juntarFichas`: su ficha y luego su reserva. Su detector no corre, así que la víctima es siempre el pedido.
      await prisma.$transaction(
        async tx => {
          await tx.$executeRaw`SET LOCAL deadlock_timeout = '30s'`
          await tx.$queryRaw`SELECT 1 FROM "Customer" WHERE id = ${ana.id} FOR UPDATE`
          const [{ pid }] = await tx.$queryRaw<[{ pid: number }]>`SELECT pg_backend_pid() AS pid`
          pedido = enEspera(pedir(r))
          expect(
            await esperarBloqueado(prisma, { bloqueadoPor: [Number(pid)], consulta: /INSERT INTO .*"OnlineOrderGuardado"/ }),
          ).not.toBeNull()
          await tx.$executeRaw`UPDATE "Reservation" SET "updatedAt" = "updatedAt" WHERE id = ${r.id}`
        },
        { timeout: 30_000 },
      )
      const { trackingToken } = await pedido
      expect(await guardados()).toMatchObject([{ trackingToken, salidaDeReservaId: r.id }])
      expect(avisos.mock.calls.filter(c => JSON.stringify(c).includes('createOnlineOrder'))).toHaveLength(1)
      avisos.mockRestore()
    })
  })
})
