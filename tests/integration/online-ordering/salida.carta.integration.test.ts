/**
 * Integración (base REAL desechable) — Shake al salir de clase (hz:a5bfc2b4:D1), Tarea 4: la carta y la cotización son las de la hora en
 * que sale de su clase, no las de ahora, y sólo para la dueña de esa reserva. Se pregunta a las 22:00 de la noche anterior, salvo por HTTP,
 * donde es la hora de verdad.
 */
jest.mock('@/communication/sockets/managers/socketManager', () => ({
  __esModule: true,
  socketManager: { broadcastToVenue: jest.fn(), getBroadcastingService: jest.fn(() => null) },
}))

import express from 'express'
import request from 'supertest'
import prisma from '@/utils/prismaClient'
import onlineOrderingPublicRoutes from '@/routes/public/onlineOrdering.public.routes'
import { clearPublicMenuCache, getPublicMenu, type PublicMenu } from '@/services/online-ordering/menu.service'
import { createOnlineOrder } from '@/services/online-ordering/order.service'
import * as oferta from '@/services/online-ordering/salida/oferta'
import { ADMITE_SALIDAS, a, mundoDeSalida } from './salida.mundo'

const NOCHE = a('22:00', -1)

describe('Shake al salir: la carta y la cotización a la hora de la salida (integración, base real)', () => {
  const m = mundoDeSalida({ clave: 'carta' })
  type Clienta = Awaited<ReturnType<typeof m.conTelefono>>
  let ana: Clienta
  let desayuno: string
  let alas9: string
  let alas18: string

  const categorias = (menu: PublicMenu) => menu.categories.map(c => c.name).sort()
  const app = express()
  app.use(express.json())
  app.use('/venues/:venueSlug/ordering', onlineOrderingPublicRoutes)
  app.use((err: any, _req: any, res: any, _next: any) => res.status(err.statusCode ?? 500).json({ code: err.code, error: err.message }))
  const conSesion = (r: request.Test, sesion: string | null) => (sesion ? r.set('Authorization', `Bearer ${sesion}`) : r)
  const carta = (consulta: string, sesion: string | null = ana.sesion) =>
    conSesion(request(app).get(`/venues/${m.slug}/ordering/menu${consulta}`), sesion)
  const cotizar = (salidaCodigo: string | undefined, sesion: string | null = ana.sesion) =>
    conSesion(request(app).post(`/venues/${m.slug}/ordering/quote`), sesion).send({
      items: [{ productId: desayuno, quantity: 1 }],
      salidaCodigo,
    })

  beforeAll(async () => {
    await m.ponerTienda()
    await m.ajustar(ADMITE_SALIDAS)
    desayuno = await m.bebida('Desayunos', { availableFrom: '07:00', availableUntil: '11:00' })
    await m.bebida('Shakes')
    ana = await m.conTelefono()
    alas9 = (await m.reserva(await m.clase(a('08:00')), { customerId: ana.id })).confirmationCode
    alas18 = (await m.reserva(await m.clase(a('17:00')), { customerId: ana.id })).confirmationCode
  })
  beforeEach(() => clearPublicMenuCache(m.venueId))

  it('🔴 de noche, para las 9:00: la carta trae el desayuno, se cotiza y se guarda; para las 18:00, no', async () => {
    expect(categorias(await getPublicMenu(m.venueId, NOCHE))).toEqual(['Shakes'])
    expect(categorias(await getPublicMenu(m.venueId, NOCHE, { aLas: a('09:00') }))).toEqual(['Desayunos', 'Shakes'])
    expect(categorias(await getPublicMenu(m.venueId, NOCHE, { aLas: a('18:00') }))).toEqual(['Shakes'])

    expect((await cotizar(alas9)).body.data).toMatchObject({ ok: true, total: 100 })
    expect((await cotizar(alas18)).body.data).toMatchObject({ ok: false, issues: [{ code: 'PRODUCT_UNAVAILABLE' }] })

    const pedir = (salidaCodigo: string, salida: Date) =>
      createOnlineOrder(
        {
          venueId: m.venueId,
          idempotencyKey: `carta-${salidaCodigo}`.padEnd(40, 'x'),
          items: [{ productId: desayuno, quantity: 1 }],
          paymentMode: 'PAY_AT_PICKUP',
          expectedTotal: '100.00',
          customer: { name: 'Clienta ITEST' },
          customerId: ana.id,
          verifiedPhone: ana.telefono,
          modalidad: 'AL_LLEGAR',
          salidaCodigo,
          salidaVista: salida.toISOString(),
          now: NOCHE,
        },
        { assertCanCreate: async () => {} },
      )
    await expect(pedir(alas18, a('18:00'))).rejects.toMatchObject({ code: 'CART_INVALID', final: true })
    await expect(pedir(alas9, a('09:00'))).resolves.toMatchObject({ replay: false, total: '100.00' })
    expect(await prisma.onlineOrderGuardado.count({ where: { venueId: m.venueId } })).toBe(1)
  })

  it('🔴 la carta de una salida no cambia la que ve quien compra ahora, ni al revés, en los dos órdenes', async () => {
    const ahora = await getPublicMenu(m.venueId, NOCHE)
    expect(categorias(await getPublicMenu(m.venueId, NOCHE, { aLas: a('09:00') }))).toEqual(['Desayunos', 'Shakes'])
    expect(await getPublicMenu(m.venueId, NOCHE)).toBe(ahora) // la misma del caché

    clearPublicMenuCache(m.venueId)
    expect(categorias(await getPublicMenu(m.venueId, NOCHE, { aLas: a('09:00') }))).toEqual(['Desayunos', 'Shakes'])
    expect(categorias(await getPublicMenu(m.venueId, NOCHE))).toEqual(['Shakes'])
  })

  it('por HTTP: su reserva → la carta y la cotización de su salida', async () => {
    const res = await carta(`?salida=${alas9}`)
    expect([res.status, categorias(res.body.data)]).toEqual([200, ['Desayunos', 'Shakes']])
  })

  describe('🔴 por HTTP: la carta de una salida dice de qué hora es, para que la tienda la compare con su oferta', () => {
    const LAS_9 = a('09:00').toISOString()
    const LAS_18 = a('18:00').toISOString()
    /** Una clase de 8:00 a 9:00 con su reserva: la hora y lo que trae su carta, y la hora de su oferta. */
    const otraClase = async () => {
      const sesion = await m.clase(a('08:00'))
      const { confirmationCode } = await m.reserva(sesion, { customerId: ana.id })
      const suCarta = async () => {
        const { data } = (await carta(`?salida=${confirmationCode}`)).body
        return [data.salida, categorias(data)]
      }
      const suOferta = async () =>
        (await conSesion(request(app).get(`/venues/${m.slug}/ordering/salida/${confirmationCode}`), ana.sesion)).body.data.salida
      return { sesion, suCarta, suOferta }
    }

    it('la misma que su oferta; si el estudio mueve la clase, cambian las dos juntas; sin `?salida=`, la carta no trae el campo', async () => {
      const { sesion, suCarta, suOferta } = await otraClase()
      expect([await suCarta(), await suOferta()]).toEqual([[LAS_9, ['Desayunos', 'Shakes']], LAS_9])
      await m.mover(sesion, a('17:00'))
      expect([await suCarta(), await suOferta()]).toEqual([[LAS_18, ['Shakes']], LAS_18])
      expect((await carta('')).body.data).not.toHaveProperty('salida')
    })

    it('la mueven mientras se arma la carta → dice la hora de ESA carta, no la nueva', async () => {
      const { sesion, suCarta } = await otraClase()
      const leer = oferta.leerSuSalida
      const espia = jest.spyOn(oferta, 'leerSuSalida').mockImplementationOnce(async (...args) => {
        const antes = await leer(...args)
        await m.mover(sesion, a('17:00'))
        return antes
      })
      expect(await suCarta()).toEqual([LAS_9, ['Desayunos', 'Shakes']])
      espia.mockRestore()
      expect(await suCarta()).toEqual([LAS_18, ['Shakes']])
    })
  })

  it('🔴 sin sesión → 401; reserva ajena o inexistente → 404; nunca la carta ni el precio de ahora', async () => {
    const eva = await m.conTelefono()
    const casos: Array<[string, string | null, number, string]> = [
      [alas9, null, 401, 'CUSTOMER_AUTH_REQUIRED'],
      [alas9, eva.sesion, 404, 'SALIDA_NO_ENCONTRADA'],
      ['RES-NADA22', ana.sesion, 404, 'SALIDA_NO_ENCONTRADA'],
    ]
    for (const [codigo, sesion, status, code] of casos) {
      for (const res of [await carta(`?salida=${codigo}`, sesion), await cotizar(codigo, sesion)]) {
        expect([res.status, res.body.code]).toEqual([status, code])
        expect(res.body).not.toHaveProperty('data')
      }
    }
  })

  it('un código imposible → 400; sin `salida` la carta no mira la sesión, ni una rota', async () => {
    for (const consulta of ['?salida=', `?salida=${'X'.repeat(41)}`, `?salida=${alas9}&salida=${alas9}`]) {
      expect((await carta(consulta)).status).toBe(400)
    }
    expect((await cotizar('')).status).toBe(400)
    expect((await carta('', 'rota')).status).toBe(200)
    expect((await carta(`?salida=${alas9}`, 'rota')).status).toBe(401)
  })
})
