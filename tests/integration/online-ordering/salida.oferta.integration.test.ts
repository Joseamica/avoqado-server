/**
 * Integración (base REAL desechable) — Shake al salir de clase (hz:a5bfc2b4:D1), Tarea 3: ¿se le ofrece a esta clienta pedir algo para
 * cuando salga?, y cuántas piezas caben todavía en la barra a esa hora.
 *
 * La ruta es la real (su sesión firmada, su plan, su validador). El reloj: las clases son de MAÑANA y se pregunta a las 6:00 de ese día,
 * salvo por HTTP, donde es la hora de verdad (siempre a menos de 48 h de esas clases).
 */
jest.mock('@/communication/rabbitmq/gcal-push-consumer', () => ({
  __esModule: true,
  publishPushNotification: jest.fn().mockResolvedValue(undefined),
}))
jest.mock('@/services/reservation/avisosDeClase', () => ({
  __esModule: true,
  avisarClaseMovida: jest.fn().mockResolvedValue(undefined),
  avisarClaseCancelada: jest.fn().mockResolvedValue(undefined),
}))
// El plan es el de verdad; una prueba lo hace fallar.
jest.mock('@/services/access/basePlan.service', () => {
  const real = jest.requireActual('@/services/access/basePlan.service')
  return { ...real, venueHasFeatureAccess: jest.fn(real.venueHasFeatureAccess) }
})

import express from 'express'
import request from 'supertest'
import type { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { generateCustomerSession } from '@/jwt.service'
import onlineOrderingPublicRoutes from '@/routes/public/onlineOrdering.public.routes'
import { venueHasFeatureAccess } from '@/services/access/basePlan.service'
import { cancelClassSession } from '@/services/dashboard/classSession.dashboard.service'
import { getSettings } from '@/services/online-ordering/settings.service'
import { settingsView } from '@/services/online-ordering/settingsView.service'
import { pedidoVivoDeLaSalida, piezasEnLaVentana } from '@/services/online-ordering/salida/lugarEnLaBarra'
import { admitirSalida, ofertaDeSalida, ofertaPublicaDeSalida } from '@/services/online-ordering/salida/oferta'
import { leerSalida } from '@/services/online-ordering/salida/salidaDeLaReserva'
import { ADMITE_SALIDAS, H, TZ, a, abierta, mundoDeSalida } from './salida.mundo'

const AHORA = a('06:00')
const NO_SE_OFRECE = { permitido: false, motivo: 'NO_SE_OFRECE' }

describe('Shake al salir: la oferta y el lugar en la barra (integración, base real)', () => {
  const m = mundoDeSalida({ clave: 'oferta' })
  const { clase, reserva, ajustar, apuntar, llegar } = m
  let sesion: string

  const preguntar = (codigo: string, o: { now?: Date; customerId?: string } = {}) =>
    ofertaPublicaDeSalida({ venueId: m.venueId, codigo, customerId: o.customerId ?? m.clientaId, now: o.now ?? AHORA })
  const piezas = (salida: Date, now = AHORA) => piezasEnLaVentana(prisma, { venueId: m.venueId, salida, now })

  const app = express()
  app.use('/venues/:venueSlug/ordering', onlineOrderingPublicRoutes)
  app.use((err: any, _req: any, res: any, _next: any) => res.status(err.statusCode ?? 500).json({ code: err.code, error: err.message }))
  const porHttp = (codigo: string, token: string | null = sesion) => {
    const r = request(app).get(`/venues/${m.slug}/ordering/salida/${codigo}`)
    return token ? r.set('Authorization', `Bearer ${token}`) : r
  }

  beforeAll(async () => {
    await m.ponerTienda()
    const correo = `clienta-${m.RUN}@test.com`
    await prisma.customer.update({ where: { id: m.clientaId }, data: { email: correo } })
    sesion = generateCustomerSession({
      sub: m.clientaId,
      venueId: m.venueId,
      v: 0,
      contactos: [{ tipo: 'EMAIL', valor: correo, metodo: 'EMAIL_CODE', probadoEn: Date.now() }],
    })
  })

  beforeEach(async () => {
    await prisma.onlineOrderGuardado.deleteMany({ where: { venueId: m.venueId } })
    await ajustar(ADMITE_SALIDAS)
  })

  describe('la ruta', () => {
    it('todo en orden → permitido con la salida y 6 libres, y nada más', async () => {
      const r = await reserva(await clase(a('08:00')))
      const res = await porHttp(r.confirmationCode)
      expect(res.status).toBe(200)
      expect(res.body).toEqual({
        success: true,
        data: {
          permitido: true,
          clase: 'Yoga',
          salida: a('09:00').toISOString(),
          cierre: a('21:00').toISOString(),
          libres: 6,
        },
      })
    })

    it('🔴 reserva de otra clienta, pase (sin ficha), cita, de otro negocio e inexistente → la MISMA respuesta 404', async () => {
      const sesionDeClase = await clase(a('08:00'))
      const codigos = [
        (await reserva(sesionDeClase, { customerId: await m.clienta() })).confirmationCode,
        // Un pase, o una invitada con el mismo correo que probó esta sesión: no es de su ficha.
        (await reserva(sesionDeClase, { customerId: null, guestName: 'Clienta', guestEmail: `clienta-${m.RUN}@test.com` }))
          .confirmationCode,
        (await reserva({ id: null, startsAt: a('08:00'), endsAt: a('09:00') })).confirmationCode,
        (await reserva(sesionDeClase, { venueId: m.otroVenueId, classSessionId: null, productId: null, customerId: null }))
          .confirmationCode,
        'RES-NADA22',
      ]
      const respuestas = []
      for (const codigo of codigos) {
        const { status, body } = await porHttp(codigo)
        respuestas.push({ status, body })
      }
      const inexistente = respuestas[respuestas.length - 1]
      expect(inexistente).toMatchObject({ status: 404, body: { success: false, code: 'SALIDA_NO_ENCONTRADA' } })
      expect(respuestas).toEqual(codigos.map(() => inexistente))

      // Con la tienda apagada tampoco se distinguen: de quién es se mira antes que la tienda.
      await ajustar({ enabled: false })
      expect((await porHttp(codigos[0])).body).toEqual(inexistente.body)
    })

    it('sin sesión, o con una que no probó ningún contacto → 401', async () => {
      const r = await reserva(await clase(a('08:00')))
      const sinProbar = generateCustomerSession({ sub: m.clientaId, venueId: m.venueId, v: 0, contactos: [] })
      for (const token of [null, sinProbar]) {
        const res = await porHttp(r.confirmationCode, token)
        expect(res.status).toBe(401)
        expect(res.body).not.toHaveProperty('data')
      }
    })

    it('código imposible → 400 en español', async () => {
      const res = await porHttp('X'.repeat(41))
      expect(res.status).toBe(400)
      expect(JSON.stringify(res.body)).toContain('Reserva inválida')
    })

    it('ya pidió → sólo el motivo y su pedido', async () => {
      const r = await reserva(await clase(a('08:00')))
      const g = await apuntar(r.id)
      const res = await porHttp(r.confirmationCode)
      expect(res.status).toBe(200)
      expect(res.body.data).toEqual({ permitido: false, motivo: 'YA_PEDISTE', trackingToken: g.trackingToken, folio: g.folio })
    })

    it('el plan no se pudo consultar → 503, no «no se ofrece»', async () => {
      const r = await reserva(await clase(a('08:00')))
      jest.mocked(venueHasFeatureAccess).mockRejectedValueOnce(new Error('base caída'))
      const res = await porHttp(r.confirmationCode)
      expect(res.status).toBe(503)
      expect(res.body).toMatchObject({ success: false, code: 'FEATURE_CHECK_UNAVAILABLE' })
    })
  })

  describe('cuándo se ofrece', () => {
    it('sin plan → NO_SE_OFRECE (200)', async () => {
      const r = await reserva(await clase(a('08:00')))
      await prisma.venue.update({ where: { id: m.venueId }, data: { seatCapExempt: false } })
      try {
        const res = await porHttp(r.confirmationCode)
        expect([res.status, res.body.data]).toEqual([200, NO_SE_OFRECE])
      } finally {
        await prisma.venue.update({ where: { id: m.venueId }, data: { seatCapExempt: true } })
      }
    })

    it.each<[string, Prisma.OnlineOrderingSettingsUncheckedUpdateInput]>([
      ['tienda apagada', { enabled: false }],
      ['en pausa', { manualPause: true }],
      ['en pausa con hora', { pausedUntil: a('06:01') }],
      ['«Mi equipo»', { requiresAcceptance: true }],
      ['sin «Recibir pedidos aunque no haya nadie en caja»', { prepareOnArrival: false }],
      ['sin pago en caja', { acceptsPayAtPickup: false }],
    ])('%s → NO_SE_OFRECE', async (_caso, ajuste) => {
      const r = await reserva(await clase(a('08:00')))
      await ajustar(ajuste)
      expect(await preguntar(r.confirmationCode)).toEqual(NO_SE_OFRECE)
    })

    it('una pausa con hora que ya pasó no cuenta → permitido', async () => {
      const r = await reserva(await clase(a('08:00')))
      await ajustar({ pausedUntil: a('05:59') })
      expect(await preguntar(r.confirmationCode)).toMatchObject({ permitido: true })
    })

    it('sin caja capaz en 7 días → NO_SE_OFRECE', async () => {
      const r = await reserva(await clase(a('08:00')))
      await m.cajaVista(new Date(AHORA.getTime() - 7 * 24 * H - 1))
      try {
        expect(await preguntar(r.confirmationCode)).toEqual(NO_SE_OFRECE)
      } finally {
        await m.cajaVista(new Date())
      }
    })

    it.each([
      ['sólo sabe «Ya llegó»', {}],
      ['además muestra lo pagado en línea, pero no lo que espera su salida', { pagados: true }],
    ])('🔴 una caja que %s → no se ofrece, ni al preguntar ni al crear; en cuanto una lo muestra, sí', async (_caso, sabe) => {
      const r = await reserva(await clase(a('08:00')))
      const crear = async () =>
        admitirSalida(prisma, {
          venueId: m.venueId,
          salida: (await leerSalida(prisma, { venueId: m.venueId, reservaId: r.id }))!,
          customerId: m.clientaId,
          ajustes: await getSettings(m.venueId),
          timezone: TZ,
          now: AHORA,
          vista: a('09:00').toISOString(),
          piezas: 1,
        })
      await m.cajaVista(new Date(), sabe)
      try {
        expect(await preguntar(r.confirmationCode)).toEqual(NO_SE_OFRECE)
        await expect(crear()).rejects.toMatchObject({ code: 'SALIDA_NO_DISPONIBLE', details: NO_SE_OFRECE })
      } finally {
        await m.cajaVista(new Date())
      }
      expect(await preguntar(r.confirmationCode)).toMatchObject({ permitido: true })
      await expect(crear()).resolves.toMatchObject({ permitido: true })
    })

    it('tienda CERRADA ahora mismo pero abierta a la salida → permitido', async () => {
      const r = await reserva(await clase(a('08:00')))
      // A las 6:00 la barra (7:00–21:00) está cerrada.
      expect(await preguntar(r.confirmationCode)).toEqual({
        permitido: true,
        reservaDeHoyId: r.id,
        clase: 'Yoga',
        salida: a('09:00'),
        prepararDesde: a('08:45'),
        cierre: a('21:00'),
        libres: 6,
      })
    })

    it('la barra no alcanza a la salida → BARRA_CERRADA', async () => {
      const r = await reserva(await clase(a('08:00')))
      await ajustar({ hours: abierta('07:00', '09:15') })
      expect(await preguntar(r.confirmationCode)).toEqual({ permitido: false, motivo: 'BARRA_CERRADA' })
    })

    it.each(['PENDING', 'CHECKED_IN', 'NO_SHOW', 'CANCELLED'] as const)('reserva %s → NO_SE_OFRECE', async status => {
      const r = await reserva(await clase(a('08:00')), { status })
      expect(await preguntar(r.confirmationCode)).toEqual(NO_SE_OFRECE)
    })

    it('clase cancelada por el estudio → NO_SE_OFRECE', async () => {
      const sesionDeClase = await clase(a('08:00'))
      const r = await reserva(sesionDeClase)
      await prisma.classSession.update({ where: { id: sesionDeClase.id }, data: { status: 'CANCELLED' } })
      expect(await preguntar(r.confirmationCode)).toEqual(NO_SE_OFRECE)
    })

    it('clase empezada (en ese segundo) → TARDE; un segundo antes → permitido', async () => {
      const r = await reserva(await clase(a('08:00')))
      expect(await preguntar(r.confirmationCode, { now: a('08:00') })).toEqual({ permitido: false, motivo: 'TARDE' })
      expect(await preguntar(r.confirmationCode, { now: new Date(a('08:00').getTime() - 1000) })).toMatchObject({ permitido: true })
    })

    it('termina en 49 h → LEJOS; en 47 h → permitido', async () => {
      const r = await reserva(await clase(a('08:00', 2)))
      const faltando = (horas: number) => new Date(a('09:00', 2).getTime() - horas * H)
      expect(await preguntar(r.confirmationCode, { now: faltando(49) })).toEqual({ permitido: false, motivo: 'LEJOS' })
      expect(await preguntar(r.confirmationCode, { now: faltando(47) })).toMatchObject({ permitido: true })
    })

    it('los ajustes dicen si ESE negocio tiene clases: una activa y sin borrar; otra cosa que venda no cuenta', async () => {
      const hayClases = async (venueId = m.venueId) => (await settingsView(venueId)).salidas.hayClases
      const queda = (data: Prisma.ProductUpdateInput) => prisma.product.update({ where: { id: m.yogaId }, data })
      await m.bebida('Shake')
      expect([await hayClases(), await hayClases(m.otroVenueId)]).toEqual([true, false])
      try {
        await queda({ active: false })
        expect(await hayClases()).toBe(false)
        await queda({ active: true, deletedAt: new Date() })
        expect(await hayClases()).toBe(false)
      } finally {
        await queda({ active: true, deletedAt: null })
      }
    })
  })

  describe('ya pidió', () => {
    it('🔴 pidió, luego cambió de clase, y pregunta con la reserva nueva (o con la vieja) → YA_PEDISTE con su folio', async () => {
      const vieja = await reserva(await clase(a('08:00')))
      const g = await apuntar(vieja.id)
      const segunda = await m.cambiar(vieja.id, (await clase(a('10:00'))).id)
      const nueva = await m.cambiar(segunda.id, (await clase(a('12:00'))).id)
      const suyo = { permitido: false, motivo: 'YA_PEDISTE', pedido: { trackingToken: g.trackingToken, folio: g.folio } }
      expect(await preguntar(nueva.confirmationCode)).toEqual(suyo)
      expect(await preguntar(vieja.confirmationCode)).toEqual(suyo)
    })

    it('con la clase ya empezada también vuelve a su pedido, esté por pagar, pagado en espera de su hora o ya por entregar', async () => {
      const r = await reserva(await clase(a('08:00')))
      const g = await apuntar(r.id)
      const orderId = await llegar(g)
      const suyo = { permitido: false, motivo: 'YA_PEDISTE', pedido: { trackingToken: g.trackingToken, folio: g.folio } }
      expect(await preguntar(r.confirmationCode, { now: a('08:30') })).toEqual(suyo)
      for (const status of ['AWAITING_ARRIVAL', 'READY'] as const) {
        await prisma.onlineOrder.update({ where: { orderId }, data: { status } })
        expect(await preguntar(r.confirmationCode, { now: a('08:30') })).toEqual(suyo)
      }
    })

    describe('🔴 siempre vuelve a su pedido', () => {
      const conPedido = async (extra: Parameters<typeof reserva>[1] = {}) => {
        const sesionDeClase = await clase(a('08:00'))
        const r = await reserva(sesionDeClase, extra)
        const g = await apuntar(r.id)
        const suyo = { permitido: false, motivo: 'YA_PEDISTE', pedido: { trackingToken: g.trackingToken, folio: g.folio } }
        return { sesionDeClase, r, suyo }
      }

      it('reserva CHECKED_IN con su pedido vivo → YA_PEDISTE con su folio; CHECKED_IN sin pedido → NO_SE_OFRECE', async () => {
        const { r, suyo } = await conPedido({ status: 'CHECKED_IN' })
        expect(await preguntar(r.confirmationCode)).toEqual(suyo)
        const sinPedido = await reserva(await clase(a('08:00')), { status: 'CHECKED_IN' })
        expect(await preguntar(sinPedido.confirmationCode)).toEqual(NO_SE_OFRECE)
      })

      it('clase cancelada por el estudio, antes o después de que recepción registre su llegada', async () => {
        for (const status of ['CONFIRMED', 'CHECKED_IN'] as const) {
          const { sesionDeClase, r, suyo } = await conPedido({ status })
          await cancelClassSession(m.venueId, sesionDeClase.id)
          expect(await preguntar(r.confirmationCode)).toEqual(suyo)
        }
      })

      it.each<[string, Prisma.OnlineOrderingSettingsUncheckedUpdateInput]>([
        ['tienda apagada', { enabled: false }],
        ['en pausa', { manualPause: true }],
      ])('%s', async (_caso, ajuste) => {
        const { r, suyo } = await conPedido()
        await ajustar(ajuste)
        expect(await preguntar(r.confirmationCode)).toEqual(suyo)
      })

      it('sin plan, y si el plan no se pudo consultar', async () => {
        const { r, suyo } = await conPedido()
        await prisma.venue.update({ where: { id: m.venueId }, data: { seatCapExempt: false } })
        try {
          expect(await preguntar(r.confirmationCode)).toEqual(suyo)
        } finally {
          await prisma.venue.update({ where: { id: m.venueId }, data: { seatCapExempt: true } })
        }
        jest.mocked(venueHasFeatureAccess).mockClear()
        expect(await preguntar(r.confirmationCode)).toEqual(suyo)
        expect(venueHasFeatureAccess).not.toHaveBeenCalled()
      })

      it('sin caja capaz', async () => {
        const { r, suyo } = await conPedido()
        await m.cajaVista(null)
        try {
          expect(await preguntar(r.confirmationCode)).toEqual(suyo)
        } finally {
          await m.cajaVista(new Date())
        }
      })

      it('`admitirSalida` (al crear), con la tienda apagada → SALIDA_YA_PEDISTE; sin pedido → SALIDA_NO_DISPONIBLE', async () => {
        const { r, suyo } = await conPedido()
        const sinPedido = await reserva(await clase(a('08:00')))
        await ajustar({ enabled: false })
        const admitir = async (reservaId: string) =>
          admitirSalida(prisma, {
            venueId: m.venueId,
            salida: (await leerSalida(prisma, { venueId: m.venueId, reservaId }))!,
            customerId: m.clientaId,
            ajustes: await getSettings(m.venueId),
            timezone: TZ,
            now: AHORA,
            vista: a('09:00').toISOString(),
            piezas: 1,
          })
        await expect(admitir(r.id)).rejects.toMatchObject({ code: 'SALIDA_YA_PEDISTE', details: suyo.pedido })
        await expect(admitir(sinPedido.id)).rejects.toMatchObject({ code: 'SALIDA_NO_DISPONIBLE', details: NO_SE_OFRECE })
      })

      it('`ofertaDeSalida` sola, dentro de una transacción, también', async () => {
        const { r, suyo } = await conPedido({ status: 'CHECKED_IN' })
        const oferta = await prisma.$transaction(async tx =>
          ofertaDeSalida(tx, {
            venueId: m.venueId,
            salida: (await leerSalida(tx, { venueId: m.venueId, reservaId: r.id }))!,
            customerId: m.clientaId,
            ajustes: await getSettings(m.venueId, tx),
            timezone: TZ,
            now: AHORA,
          }),
        )
        expect(oferta).toEqual(suyo)
      })
    })

    it('🔴 el pedido de otra ficha sobre la misma cadena de reservas no sale', async () => {
      const vieja = await reserva(await clase(a('08:00')))
      const nueva = await m.cambiar(vieja.id, (await clase(a('10:00'))).id)
      await apuntar(vieja.id, { customerId: await m.clienta() })
      expect(await preguntar(nueva.confirmationCode)).toMatchObject({ permitido: true })
      const suyo = await apuntar(vieja.id)
      await apuntar(vieja.id, { customerId: await m.clienta() })
      expect(await preguntar(nueva.confirmationCode)).toMatchObject({ motivo: 'YA_PEDISTE', pedido: { folio: suyo.folio } })
    })

    it('lo cancelado, vencido, entregado, devuelto (aunque se quede la propina) o de otra ficha no es «ya pediste»', async () => {
      const r = await reserva(await clase(a('08:00')))
      for (const estado of ['ACCEPTED', 'AWAITING_ARRIVAL'] as const)
        await llegar(await apuntar(r.id), { estado, cobro: 'PAID', pagos: [[100, 15], -100] })
      const cancelado = await apuntar(r.id)
      await prisma.onlineOrderGuardado.update({ where: { id: cancelado.id }, data: { status: 'CANCELADO_POR_CLIENTA' } })
      await apuntar(r.id, { valeHasta: AHORA })
      await llegar(await apuntar(r.id), { estado: 'EXPIRED', cuenta: 'CANCELLED' })
      await llegar(await apuntar(r.id), { estado: 'COMPLETED', completedAt: a('05:00') })
      await apuntar(r.id, { customerId: await m.clienta() })
      expect(await preguntar(r.confirmationCode)).toMatchObject({ permitido: true })
    })

    it('un pedido de otra reserva suya, o de una reserva con ese id en otro negocio, no cuenta', async () => {
      const [una, otra] = [await reserva(await clase(a('08:00'))), await reserva(await clase(a('10:00')))]
      await apuntar(una.id)
      expect(await preguntar(otra.confirmationCode)).toMatchObject({ permitido: true })
      const p = { reservaDeHoyId: una.id, customerId: m.clientaId, now: AHORA }
      expect(await pedidoVivoDeLaSalida(prisma, { ...p, venueId: m.otroVenueId })).toBeNull()
      expect(await pedidoVivoDeLaSalida(prisma, { ...p, venueId: m.venueId })).not.toBeNull()
    })
  })

  describe('el lugar en la barra', () => {
    /** La oferta para otra clase que sale a las 9:00 (la de quien pregunta). */
    const otraDeLas9 = async () => preguntar((await reserva(await clase(a('08:00')))).confirmationCode)
    const deOtra = async (sesionDeClase: Parameters<typeof reserva>[0]) => reserva(sesionDeClase, { customerId: await m.clienta() })

    it('5 piezas apuntadas de 6 → libres 1; 6 → LLENO; 7 (se bajó el tope) → LLENO', async () => {
      const r = await deOtra(await clase(a('08:00')))
      await apuntar(r.id, { piezas: 5 })
      expect(await otraDeLas9()).toMatchObject({ permitido: true, libres: 1 })
      await apuntar(r.id)
      expect(await otraDeLas9()).toEqual({ permitido: false, motivo: 'LLENO' })
      await ajustar({ bebidasPorSalida: 5 })
      expect(await otraDeLas9()).toEqual({ permitido: false, motivo: 'LLENO' })
    })

    it('🔴 600 guardados viejos o de otras ventanas y 6 piezas vigentes → LLENO, en una sola consulta', async () => {
      const [a9, a11] = [await deOtra(await clase(a('08:00'))), await deOtra(await clase(a('10:00')))]
      const viva = await apuntar(a9.id, { piezas: 3 })
      const copia = (i: number, extra: Partial<Prisma.OnlineOrderGuardadoCreateManyInput>) => ({
        ...viva,
        id: undefined,
        request: viva.request as Prisma.InputJsonValue,
        desenlaceDeCierre: undefined,
        trackingToken: `${m.RUN}-${i}`,
        idempotencyKey: `${m.RUN}-${i}`,
        ...extra,
      })
      await prisma.onlineOrderGuardado.createMany({
        data: Array.from({ length: 600 }, (_, i) =>
          copia(i, [{ valeHasta: a('05:00') }, { salidaDeReservaId: a11.id }, { status: 'CANCELADO' as const }][i % 3]),
        ),
      })
      // Las otras 3 piezas, las más nuevas de la tabla.
      await apuntar(a9.id, { piezas: 3 })
      expect(await otraDeLas9()).toEqual({ permitido: false, motivo: 'LLENO' })

      const $queryRaw = jest.fn((sql: Prisma.Sql) => prisma.$queryRaw(sql))
      const soloConsulta = { $queryRaw } as unknown as Prisma.TransactionClient
      expect(await piezasEnLaVentana(soloConsulta, { venueId: m.venueId, salida: a('09:00'), now: AHORA })).toBe(6)
      expect($queryRaw).toHaveBeenCalledTimes(1)
      expect(await piezas(a('11:00'))).toBe(600) // 200 de 3 piezas: exacto, sin tope de filas
    })

    it('dos clases distintas que salen 9:00 y 9:10 comparten ventana; 9:00 y 9:20 no', async () => {
      await apuntar((await deOtra(await clase(a('08:00')))).id, { piezas: 2 })
      await apuntar((await deOtra(await clase(a('08:10')))).id, { piezas: 3 })
      await apuntar((await deOtra(await clase(a('08:20')))).id, { piezas: 4 })
      expect([await piezas(a('09:00')), await piezas(a('09:10')), await piezas(a('09:14'))]).toEqual([5, 5, 5])
      expect([await piezas(a('08:59')), await piezas(a('09:15')), await piezas(a('09:20'))]).toEqual([0, 4, 4])
    })

    it('🔴 la clase de quien ya pidió se mueve de 9:00 a 11:00 → su lugar deja las 9:00 y ocupa las 11:00 sin escribir nada', async () => {
      const sesionDeClase = await clase(a('08:00'))
      const g = await apuntar((await deOtra(sesionDeClase)).id, { piezas: 2 })
      expect([await piezas(a('09:00')), await piezas(a('11:00'))]).toEqual([2, 0])
      await m.mover(sesionDeClase, a('10:00'))
      expect([await piezas(a('09:00')), await piezas(a('11:00'))]).toEqual([0, 2])
      expect(await prisma.onlineOrderGuardado.findUnique({ where: { id: g.id } })).toEqual(g)
    })

    it('quien pidió cambia ella de clase (dos veces) → su lugar la sigue; la cancela → lo suelta', async () => {
      const r = await deOtra(await clase(a('08:00')))
      await apuntar(r.id)
      const segunda = await m.cambiar(r.id, (await clase(a('10:00'))).id)
      const nueva = await m.cambiar(segunda.id, (await clase(a('12:00'))).id)
      expect([await piezas(a('09:00')), await piezas(a('11:00')), await piezas(a('13:00'))]).toEqual([0, 0, 1])
      await prisma.reservation.update({ where: { id: nueva.id }, data: { status: 'NO_SHOW' } })
      expect(await piezas(a('13:00'))).toBe(1)
      await prisma.reservation.update({ where: { id: nueva.id }, data: { status: 'CANCELLED' } })
      expect(await piezas(a('13:00'))).toBe(0)
    })

    it('🔴 pedido para una clase que movieron una semana → ese día sigue ocupando su lugar, sin llegar o ya con folio', async () => {
      const sesionDeClase = await clase(a('08:00'))
      const haceDias = { createdAt: a('08:00', -3) }
      const sinLlegar = await apuntar((await deOtra(sesionDeClase)).id, { valeHasta: a('09:00', 9) })
      const conFolio = await apuntar((await deOtra(sesionDeClase)).id)
      const orderId = await llegar(conFolio)
      await prisma.onlineOrderGuardado.updateMany({ where: { id: { in: [sinLlegar.id, conFolio.id] } }, data: haceDias })
      await prisma.onlineOrder.update({ where: { orderId }, data: haceDias })
      await m.mover(sesionDeClase, a('08:00', 7))
      expect(await piezas(a('09:00', 7), a('06:00', 7))).toBe(2)
    })

    it('clase ya empezada con un pedido sin pagar → sigue contando', async () => {
      const r = await deOtra(await clase(a('08:00')))
      await apuntar(r.id)
      await llegar(await apuntar(r.id))
      expect(await piezas(a('09:00'), a('08:40'))).toBe(2)
    })

    it.each<[string, number, Parameters<typeof llegar>[1]]>([
      ['por pagar', 1, {}],
      ['por pagar, con un abono', 1, { cobro: 'PARTIAL', pagos: [40] }],
      ['por pagar, con su abono devuelto (todavía puede pagarlo)', 1, { cobro: 'PARTIAL', pagos: [40, -40] }],
      ['pagado, en espera de su hora', 1, { estado: 'AWAITING_ARRIVAL', cobro: 'PAID', pagos: [100] }],
      ['pagado, en espera de su hora, con una devolución parcial', 1, { estado: 'AWAITING_ARRIVAL', cobro: 'PAID', pagos: [100, -40] }],
      ['devuelto completo, en espera de su hora', 0, { estado: 'AWAITING_ARRIVAL', cobro: 'PAID', pagos: [100, -100] }],
      ['pagado, por entregar', 1, { estado: 'ACCEPTED', cobro: 'PAID', pagos: [100] }],
      ['pagado en $0 con su premio', 1, { estado: 'ACCEPTED', cobro: 'PAID' }],
      ['pagado en $0, con su cobro de $0', 1, { estado: 'ACCEPTED', cobro: 'PAID', pagos: [0] }],
      ['listo, con una devolución parcial', 1, { estado: 'READY', cobro: 'PAID', pagos: [100, -40] }],
      ['entregado hace 23 h', 1, { estado: 'COMPLETED', cobro: 'PAID', pagos: [100], completedAt: new Date(AHORA.getTime() - 23 * H) }],
      ['entregado hace 25 h', 0, { estado: 'COMPLETED', cobro: 'PAID', pagos: [100], completedAt: new Date(AHORA.getTime() - 25 * H) }],
      ['devuelto completo, por entregar', 0, { estado: 'ACCEPTED', cobro: 'PAID', pagos: [100, -60, -40] }],
      [
        'devuelto completo menos la propina, que se quedó, por entregar',
        0,
        { estado: 'ACCEPTED', cobro: 'PAID', pagos: [[100, 15], -100] },
      ],
      [
        'pagado en $0 con propina, y sólo la propina devuelta',
        1,
        {
          estado: 'ACCEPTED',
          cobro: 'PAID',
          pagos: [
            [0, 15],
            [0, -15],
          ],
        },
      ],
      ['devuelto completo, entregado', 0, { estado: 'COMPLETED', cobro: 'PAID', pagos: [100, -100], completedAt: AHORA }],
      ['cerrado como «Devuelto»', 0, { estado: 'COMPLETED', cobro: 'PAID', completedAt: AHORA, refundedAt: AHORA }],
      ['vencido', 0, { estado: 'EXPIRED', cuenta: 'CANCELLED' }],
      ['vencido con su abono devuelto (la caja todavía lo puede cobrar)', 1, { estado: 'EXPIRED', cobro: 'PARTIAL', pagos: [40, -40] }],
      ['vencido, cobrado tarde y devuelto completo', 0, { estado: 'EXPIRED', cobro: 'PAID', pagos: [100, -100] }],
      ['cancelado por ella', 0, { estado: 'CANCELLED_BY_CUSTOMER', cuenta: 'CANCELLED' }],
      ['cancelado por la caja', 0, { estado: 'CANCELLED_BY_STAFF', cuenta: 'CANCELLED' }],
      ['con la cuenta anulada y el pedido todavía sin enterarse', 0, { estado: 'ACCEPTED', cuenta: 'CANCELLED' }],
    ])('folio %s → cuenta %i', async (_caso, cuenta, f) => {
      await llegar(await apuntar((await deOtra(await clase(a('08:00')))).id), f)
      expect(await piezas(a('09:00'))).toBe(cuenta)
    })

    it.each(['CANCELADO', 'CANCELADO_POR_CLIENTA'] as const)('guardado %s, o vencido → no cuenta', async status => {
      const r = await deOtra(await clase(a('08:00')))
      const g = await apuntar(r.id)
      await prisma.onlineOrderGuardado.update({ where: { id: g.id }, data: { status } })
      await apuntar(r.id, { valeHasta: AHORA })
      expect(await piezas(a('09:00'))).toBe(0)
    })

    it('la clase se canceló → su lugar queda libre, también el de quien ya había llegado (su reserva no se cancela)', async () => {
      const sesionDeClase = await clase(a('08:00'))
      await apuntar((await deOtra(sesionDeClase)).id)
      await apuntar((await reserva(sesionDeClase, { status: 'CHECKED_IN' })).id)
      expect(await piezas(a('09:00'))).toBe(2)
      await cancelClassSession(m.venueId, sesionDeClase.id)
      expect(await piezas(a('09:00'))).toBe(0)
    })

    it('los guardados normales no ocupan lugar, ni los de otro negocio', async () => {
      const r = await deOtra(await clase(a('08:00')))
      const g = await apuntar(r.id)
      expect(await piezasEnLaVentana(prisma, { venueId: m.otroVenueId, salida: a('09:00'), now: AHORA })).toBe(0)
      // Un guardado de otro negocio que apunta a una reserva de éste: la cadena nunca sale de su negocio.
      await prisma.onlineOrderGuardado.update({ where: { id: g.id }, data: { venueId: m.otroVenueId } })
      expect(await piezasEnLaVentana(prisma, { venueId: m.otroVenueId, salida: a('09:00'), now: AHORA })).toBe(0)
      expect(await piezas(a('09:00'))).toBe(0)
      await prisma.onlineOrderGuardado.update({ where: { id: g.id }, data: { venueId: m.venueId, salidaDeReservaId: null } })
      expect(await piezas(a('09:00'))).toBe(0)
    })
  })

  it('🔴 `ofertaDeSalida` corre ENTERA con la transacción que recibe: ve lo que ésta escribió y nadie más ve', async () => {
    const [llena, mia] = [await reserva(await clase(a('08:00')), { customerId: await m.clienta() }), await reserva(await clase(a('08:00')))]
    const oferta = async (db: Prisma.TransactionClient) =>
      ofertaDeSalida(db, {
        venueId: m.venueId,
        salida: (await leerSalida(db, { venueId: m.venueId, reservaId: mia.id }))!,
        customerId: m.clientaId,
        ajustes: await getSettings(m.venueId, db),
        timezone: TZ,
        now: AHORA,
      })
    const vuelta = new Error('se deshace a propósito')
    await expect(
      prisma.$transaction(async tx => {
        await apuntar(llena.id, { piezas: 6, db: tx })
        expect(await oferta(tx)).toEqual({ permitido: false, motivo: 'LLENO' })
        expect(await oferta(prisma)).toMatchObject({ permitido: true, libres: 6 })
        const suyo = await apuntar(mia.id, { db: tx })
        expect(await oferta(tx)).toMatchObject({ motivo: 'YA_PEDISTE', pedido: { folio: suyo.folio } })
        throw vuelta
      }),
    ).rejects.toBe(vuelta)
  })

  it('`ofertaDeSalida` con la reserva de otra ficha → NO_ES_TUYA, aunque ya haya un pedido', async () => {
    const r = await reserva(await clase(a('08:00')))
    await apuntar(r.id)
    const p = { venueId: m.venueId, ajustes: await getSettings(m.venueId), timezone: TZ, now: AHORA }
    const salida = (await leerSalida(prisma, { venueId: m.venueId, reservaId: r.id }))!
    expect(await ofertaDeSalida(prisma, { ...p, salida, customerId: 'otra' })).toEqual({ permitido: false, motivo: 'NO_ES_TUYA' })
    expect(await ofertaDeSalida(prisma, { ...p, salida: { ...salida, customerId: null }, customerId: m.clientaId })).toEqual({
      permitido: false,
      motivo: 'NO_ES_TUYA',
    })
  })
})
