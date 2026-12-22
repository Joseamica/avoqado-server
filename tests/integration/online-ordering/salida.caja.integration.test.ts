/**
 * Integración (base REAL desechable) — Shake al salir de clase (hz:a5bfc2b4:D1), Tarea 5: la caja. «Ya llegó» con la hora de la salida, el
 * plazo del folio y lo que la caja ve, siempre con la clase de HOY y sin que corra ningún trabajo.
 *
 * El reloj: las clases son de MAÑANA (`a('08:00')`) y cada llamada dice a qué hora ocurre.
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
// La bitácora que se escribe sin esperarla no llega tarde a la limpieza.
jest.mock('@/services/dashboard/activity-log.service', () => ({
  ...jest.requireActual('@/services/dashboard/activity-log.service'),
  logAction: jest.fn(async () => undefined),
}))

import { randomUUID } from 'node:crypto'
import type { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { cancelClassSession } from '@/services/dashboard/classSession.dashboard.service'
import { issueRefund } from '@/services/dashboard/refund.dashboard.service'
import { payCashOrder } from '@/services/mobile/order.mobile.service'
import { cancelarDesdeSeguimiento, seguimientoPorToken } from '@/services/online-ordering/alLlegar/cancelar.service'
import { yaLlego } from '@/services/online-ordering/alLlegar/yaLlego.service'
import {
  leerPedidosVencidos,
  listFolios,
  prepararFolioPagado,
  type CandidatoAVencer,
  type CursorDeVencer,
} from '@/services/online-ordering/folios.service'
import { getInboxOrder } from '@/services/online-ordering/inbox.service'
import * as orderService from '@/services/online-ordering/order.service'
import { ADMITE_SALIDAS, a, abierta, mundoDeSalida } from './salida.mundo'

jest.setTimeout(60_000)

const ABONO = 'Clase cancelada: tiene un abono. Reembólsalo o cóbralo si lo quiere.'
const DE_7_A_11 = { availableFrom: '07:00', availableUntil: '11:00' }

describe('Shake al salir: en la caja (integración, base real)', () => {
  const m = mundoDeSalida({ clave: 'caja' })
  const { clase, reserva, mover } = m
  let shake: string
  let ana: Awaited<ReturnType<typeof m.conTelefono>>
  type Sesion = Awaited<ReturnType<typeof clase>>

  /** Un pedido para la salida de esa clase (de 8:00 a 9:00 si no se da otra). */
  const pedido = async (sesion?: Sesion, g: { nota?: string; items?: Array<{ productId: string; quantity: number }> } = {}) => {
    const r = await reserva(sesion ?? (await clase(a('08:00'))), { customerId: ana.id })
    return m.apuntar(r.id, { items: [{ productId: shake, quantity: 1 }], customerId: ana.id, telefono: ana.telefono, ...g })
  }
  const normal = () => m.apuntar(null, { items: [{ productId: shake, quantity: 1 }], customerId: ana.id, telefono: ana.telefono })
  const llega = (id: string, now = a('07:55')) => yaLlego({ venueId: m.venueId, guardadoId: id, staffId: m.staffId!, now })
  const folioDe = (orderId?: string) => prisma.onlineOrder.findUniqueOrThrow({ where: { orderId }, include: { order: true } })
  const cobrar = (orderId: string, centavos = 10_000) =>
    payCashOrder(m.venueId, orderId, { amount: centavos, tip: 0, staffId: m.staffId!, idempotencyKey: randomUUID() })
  /** La lista de la caja a esa hora; `q` busca en los guardados. */
  const caja = (now: Date, q?: string) => listFolios({ venueId: m.venueId, alLlegar: { q }, now })
  const guardadoEn = async (now: Date, id: string) => (await caja(now)).alLlegar?.find(g => g.guardadoId === id)
  const porPagar = async (now: Date, orderId?: string) => (await caja(now)).toPay.find(o => o.orderId === orderId)
  /** Los folios de este negocio que el vencedor de hoy leería a esa hora, en todas sus páginas. */
  const vencidos = async (now: Date) => {
    const mios: string[] = []
    let despues: CursorDeVencer | null = null
    for (;;) {
      const pagina: CandidatoAVencer[] = await leerPedidosVencidos(now, despues)
      if (pagina.length === 0) return mios
      mios.push(...pagina.filter(v => v.venueId === m.venueId).map(v => v.orderId))
      const ultimo = pagina[pagina.length - 1]
      despues = { at: ultimo.acceptDeadlineAt, id: ultimo.id }
    }
  }
  /** Un producto de $100 que sólo se vende en esas fechas u horas, por el menú en que está. */
  const conMenu = async (
    nombre: string,
    vigencia: Pick<Prisma.MenuUncheckedCreateInput, 'startDate' | 'endDate' | 'availableFrom' | 'availableUntil'>,
  ) => {
    const id = await m.bebida(nombre)
    const { categoryId } = await prisma.product.findUniqueOrThrow({ where: { id } })
    const menu = await prisma.menu.create({ data: { venueId: m.venueId, name: nombre, active: true, appliesToOnline: true, ...vigencia } })
    await prisma.menuCategoryAssignment.create({ data: { menuId: menu.id, categoryId } })
    return id
  }

  beforeAll(async () => {
    await m.ponerTienda()
    await m.ajustar(ADMITE_SALIDAS)
    shake = await m.bebida('Shakes')
    ana = await m.conTelefono()
  })
  beforeEach(async () => {
    await prisma.onlineOrderGuardado.deleteMany({ where: { venueId: m.venueId } })
    await prisma.onlineOrder.deleteMany({ where: { venueId: m.venueId, status: 'PENDING_ACCEPTANCE' } })
  })

  describe('«Ya llegó»', () => {
    it('🔴 un folio con su reserva, el mismo código y plazo 9:30 (sale 9:00, llegó 7:55); un guardado normal, 30 min, como hoy', async () => {
      const g = await pedido()
      const r = await llega(g.id)
      expect(r).toMatchObject({ outcome: 'OK', folio: g.folio, estadoFolio: 'POR_PAGAR' })
      expect(await folioDe(r.orderId)).toMatchObject({
        salidaDeReservaId: g.salidaDeReservaId,
        acceptDeadlineAt: a('09:30'),
        trackingToken: g.trackingToken,
        order: { orderNumber: g.folio, externalId: `guardado:${g.id}` },
      })
      const deHoy = await llega((await normal()).id)
      expect(await folioDe(deHoy.orderId)).toMatchObject({ salidaDeReservaId: null, acceptDeadlineAt: a('08:25') })
    })

    it('llega cuando ya salió → 30 min desde que llegó', async () => {
      const r = await llega((await pedido()).id, a('09:20'))
      expect(await folioDe(r.orderId)).toMatchObject({ acceptDeadlineAt: a('09:50') })
    })

    it('🔴 un menú que empieza mañana: el pedido para mañana, pagado HOY, se convierte y se cobra', async () => {
      const desayuno = await conMenu('Desayuno', { startDate: a('00:00') })
      const items = [{ productId: desayuno, quantity: 1 }]
      const r = await llega((await pedido(undefined, { items })).id, new Date())
      expect(r).toMatchObject({ outcome: 'OK' })
      expect(await folioDe(r.orderId)).toMatchObject({ acceptDeadlineAt: a('09:30') })
      await cobrar(r.orderId!)
      expect((await folioDe(r.orderId)).order.paymentStatus).toBe('PAID')
      // Uno normal con lo mismo, hoy, no: la vigencia del menú se mira a la hora en que llega.
      const deHoy = await m.apuntar(null, { items })
      expect(await llega(deHoy.id, new Date())).toMatchObject({ outcome: 'PRODUCTO_NO_DISPONIBLE' })
    })

    it('un producto apagado de verdad → PRODUCTO_NO_DISPONIBLE, como hoy', async () => {
      const jugo = await m.bebida('Jugos')
      const g = await pedido(undefined, { items: [{ productId: jugo, quantity: 1 }] })
      await prisma.product.update({ where: { id: jugo }, data: { active: false } })
      expect(await llega(g.id)).toEqual({ outcome: 'PRODUCTO_NO_DISPONIBLE', productos: ['Jugos'], folio: g.folio })
      expect(await prisma.onlineOrderGuardado.findUniqueOrThrow({ where: { id: g.id } })).toMatchObject({ status: 'CANCELADO' })
    })

    it('🔴 su clase se canceló hace un segundo → un folio de 30 min que se cobra; ya pagado, espera la hora que tenía', async () => {
      const sesion = await clase(a('08:00'))
      const g = await pedido(sesion)
      await cancelClassSession(m.venueId, sesion.id)
      const r = await llega(g.id)
      expect(r).toMatchObject({ outcome: 'OK', folio: g.folio })
      expect(await folioDe(r.orderId)).toMatchObject({ salidaDeReservaId: g.salidaDeReservaId, acceptDeadlineAt: a('08:25') })
      await cobrar(r.orderId!)
      const porEntregar = async (hora: string) => (await caja(a(hora))).toDeliver.map(o => o.orderId)
      const suHora = (hora: string) => prepararFolioPagado({ venueId: m.venueId, orderId: r.orderId!, staffId: null, reloj: () => a(hora) })
      expect(await porEntregar('08:00')).not.toContain(r.orderId)
      await suHora('08:44')
      expect(await folioDe(r.orderId)).toMatchObject({ status: 'AWAITING_ARRIVAL', order: { paymentStatus: 'PAID' } })
      await suHora('08:45')
      expect(await porEntregar('08:45')).toContain(r.orderId)
    })

    it('🔴 la clase sigue pero la barra no alcanza a esa hora → un folio de 30 min, aunque lo suyo se venda hasta ese día', async () => {
      const deEseDia = await conMenu('Sin barra', { startDate: a('00:00') })
      const g = await pedido(await clase(a('20:15')), { items: [{ productId: deEseDia, quantity: 1 }] })
      const ahora = new Date()
      const r = await llega(g.id, ahora)
      expect(r).toMatchObject({ outcome: 'OK', folio: g.folio })
      expect(await folioDe(r.orderId)).toMatchObject({
        salidaDeReservaId: g.salidaDeReservaId,
        acceptDeadlineAt: new Date(ahora.getTime() + 30 * 60_000),
      })
    })

    describe.each([
      ['su categoría', (nombre: string) => m.bebida(nombre, DE_7_A_11)],
      ['su menú', (nombre: string) => conMenu(nombre, DE_7_A_11)],
    ])('lo que pidió sólo se vende de 7:00 a 11:00, por el horario de %s', (donde, crear) => {
      const nombre = `Desayuno por ${donde}`
      let items: Array<{ productId: string; quantity: number }>
      beforeAll(async () => {
        items = [{ productId: await crear(nombre), quantity: 1 }]
      })

      it('🔴 le movieron la clase y ahora sale a las 18:00 → PRODUCTO_NO_DISPONIBLE: a esa hora ya no se vende', async () => {
        const sesion = await clase(a('08:00'))
        const g = await pedido(sesion, { items })
        await mover(sesion, a('17:00'))
        expect(await llega(g.id)).toEqual({ outcome: 'PRODUCTO_NO_DISPONIBLE', productos: [nombre], folio: g.folio })
        expect(await prisma.order.count({ where: { venueId: m.venueId, externalId: `guardado:${g.id}` } })).toBe(0)
      })

      it('sale a las 9:00 y paga a las 6:50, cuando todavía no se vende → OK: manda la hora de la salida, no la de ahora', async () => {
        expect(await llega((await pedido(undefined, { items })).id, a('06:50'))).toMatchObject({ outcome: 'OK' })
      })

      it('sin clase en pie, sin barra a la hora de la salida, o un pedido normal → OK a las 12:00: manda la hora en que llega', async () => {
        const [cancelada, sinBarra] = [await clase(a('08:00')), await clase(a('08:00'))]
        const pedidos = [await pedido(cancelada, { items }), await pedido(sinBarra, { items }), await m.apuntar(null, { items })]
        await cancelClassSession(m.venueId, cancelada.id)
        await mover(sinBarra, a('20:15'))
        const desenlaces: string[] = []
        for (const g of pedidos) desenlaces.push((await llega(g.id, a('12:00'))).outcome)
        expect(desenlaces).toEqual(['OK', 'OK', 'OK'])
      })
    })

    describe('mueven la clase de un día a otro justo después de cotizar', () => {
      const original = orderService.prepararPedido
      let espia: jest.SpyInstance
      /** Cada cotización termina (bien o mal) y, antes de convertir o de cerrar, corre el siguiente cambio. */
      const trasCotizar = (...cambios: Array<() => Promise<unknown>>) => {
        espia = jest
          .spyOn(orderService, 'prepararPedido')
          .mockImplementation((...x: Parameters<typeof original>) => original(...x).finally(() => cambios.shift()?.()))
      }
      const cotizadas = () => espia.mock.calls.map(([i]) => i.now)
      afterEach(() => espia.mockRestore())

      it('🔴 se vuelve a cotizar para el día nuevo antes de crear el folio: allá ya no se vende → PRODUCTO_NO_DISPONIBLE', async () => {
        const items = [{ productId: await conMenu('Especial', { endDate: a('23:00') }), quantity: 1 }]
        const sesion = await clase(a('08:00'))
        const g = await pedido(sesion, { items })
        trasCotizar(() => mover(sesion, a('08:00', 1)))
        expect(await llega(g.id)).toEqual({ outcome: 'PRODUCTO_NO_DISPONIBLE', productos: ['Especial'], folio: g.folio })
        expect(cotizadas()).toEqual([a('09:00'), a('09:00', 1)])
        expect(await prisma.order.count({ where: { venueId: m.venueId, externalId: `guardado:${g.id}` } })).toBe(0)
      })

      it('🔴 y antes de cerrarlo: ese día no se vendía, el nuevo sí → folio con el plazo del día nuevo', async () => {
        const items = [{ productId: await conMenu('Pasado mañana', { startDate: a('00:00', 1) }), quantity: 1 }]
        const sesion = await clase(a('08:00'))
        const g = await pedido(sesion, { items })
        trasCotizar(() => mover(sesion, a('08:00', 1)))
        const r = await llega(g.id)
        expect(r).toMatchObject({ outcome: 'OK', folio: g.folio })
        expect(await folioDe(r.orderId)).toMatchObject({ acceptDeadlineAt: a('09:30', 1) })
      })

      it('🔴 o corrigen el horario de la barra: se cotizó sin barra a esa hora y ya la hay → se cotiza otra vez, con el horario de lo suyo', async () => {
        const items = [{ productId: await m.bebida('Sólo de mañana', DE_7_A_11), quantity: 1 }]
        const g = await pedido(await clase(a('17:00')), { items })
        await m.ajustar({ hours: abierta('07:00', '17:00') })
        trasCotizar(() => m.ajustar(ADMITE_SALIDAS))
        expect(await llega(g.id)).toEqual({ outcome: 'PRODUCTO_NO_DISPONIBLE', productos: ['Sólo de mañana'], folio: g.folio })
        expect(cotizadas()).toEqual([a('18:00'), a('18:00')])
      })

      it('la clase cambia en cada vuelta: a la tercera contesta un 409 y el pedido sigue ahí, sin cuenta', async () => {
        const sesion = await clase(a('08:00'))
        const g = await pedido(sesion)
        trasCotizar(...['10:00', '12:00', '14:00', '16:00'].map(hora => () => mover(sesion, a(hora))))
        await expect(llega(g.id)).rejects.toMatchObject({ statusCode: 409, code: 'SALIDA_MOVIDA' })
        expect(cotizadas()).toHaveLength(3)
        expect(await prisma.onlineOrderGuardado.findUniqueOrThrow({ where: { id: g.id } })).toMatchObject({ status: 'GUARDADO' })
        expect(await prisma.order.count({ where: { venueId: m.venueId, externalId: `guardado:${g.id}` } })).toBe(0)
      })
    })
  })

  describe('lo que ve la caja, con la clase de hoy y sin que corra el trabajo', () => {
    const A_LAS_7 = { hora: a('19:00').toISOString(), clase: 'Yoga' }

    it('🔴 la clase se movió de 9:00 a 19:00: a las 12:00 la caja, el seguimiento y cancelar lo ven vivo, hasta el cierre', async () => {
      const sesion = await clase(a('08:00'))
      const g = await pedido(sesion)
      await mover(sesion, a('18:00'))
      const cierre = a('21:00').toISOString()
      const lista = await caja(a('12:00'), g.folio)
      expect(lista.alLlegar).toEqual([expect.objectContaining({ guardadoId: g.id, desenlace: null, valeHasta: cierre, salida: A_LAS_7 })])
      expect(lista.counts).toMatchObject({ alLlegar: 1, alLlegarCoincidencias: 1 })
      expect(await seguimientoPorToken(m.venueId, g.trackingToken, a('12:00'))).toMatchObject({
        guardado: { status: 'GUARDADO', valeHasta: cierre },
      })
      expect(await cancelarDesdeSeguimiento(m.venueId, g.trackingToken, a('12:00'))).toMatchObject({ guardado: { status: 'CANCELADO' } })
    })

    it('🔴 lo mismo ya convertido: el vencedor de hoy no lo toca aunque su columna ya pasó, y la lista manda el plazo nuevo', async () => {
      const sesion = await clase(a('08:00'))
      const { orderId } = await llega((await pedido(sesion)).id)
      const deHoy = await llega((await normal()).id)
      await mover(sesion, a('18:00'))
      expect(await folioDe(orderId)).toMatchObject({ acceptDeadlineAt: a('09:30') })

      expect(await vencidos(a('12:00'))).toEqual([deHoy.orderId])
      const nuevo = { acceptDeadlineAt: a('19:30').toISOString(), salida: A_LAS_7 }
      expect(await porPagar(a('12:00'), orderId)).toMatchObject(nuevo)
      expect(await getInboxOrder({ venueId: m.venueId, orderId: orderId!, now: a('12:00') })).toMatchObject(nuevo)
    })

    it('uno para mañana se ve y se cobra hoy; los normales no traen `salida`', async () => {
      const [g, otro] = [await pedido(), await normal()]
      const hoy = new Date()
      expect(await guardadoEn(hoy, g.id)).toMatchObject({ salida: { hora: a('09:00').toISOString(), clase: 'Yoga' } })
      expect(await guardadoEn(hoy, otro.id)).not.toHaveProperty('salida')
      const { orderId } = await llega(otro.id, hoy)
      expect(await porPagar(hoy, orderId)).not.toHaveProperty('salida')
    })

    it('🔴 nadie ve el techo de 72 h: con la clase cancelada, o ya cerrado, no vale después de ahora', async () => {
      const [cancelada, otra] = [await clase(a('08:00')), await clase(a('08:00'))]
      const [sinClase, cerrado] = [await pedido(cancelada), await pedido(otra)]
      await cancelClassSession(m.venueId, cancelada.id)
      await prisma.onlineOrderGuardado.update({ where: { id: cerrado.id }, data: { status: 'CANCELADO', cerradoAt: a('07:00') } })
      const ahora = a('07:30')
      expect(await guardadoEn(ahora, sinClase.id)).toMatchObject({ desenlace: null, valeHasta: ahora.toISOString() })
      expect(await guardadoEn(ahora, sinClase.id)).not.toHaveProperty('salida')
      expect(await guardadoEn(ahora, cerrado.id)).toMatchObject({ desenlace: 'CANCELADO', valeHasta: ahora.toISOString() })
    })

    it('🔴 la clase sigue pero la barra no alcanza → se ve como los demás, con su salida, y vale hasta esa hora', async () => {
      const sesion = await clase(a('08:00'))
      const g = await pedido(sesion)
      await mover(sesion, a('20:15'))
      const salida = a('21:15').toISOString()
      expect(await guardadoEn(a('12:00'), g.id)).toMatchObject({
        desenlace: null,
        valeHasta: salida,
        salida: { hora: salida, clase: 'Yoga' },
      })
      expect(await seguimientoPorToken(m.venueId, g.trackingToken, a('12:00'))).toMatchObject({
        guardado: { status: 'GUARDADO', valeHasta: salida },
      })
    })

    describe('un folio con abono', () => {
      const conAbono = async (nota?: string) => {
        const sesion = await clase(a('08:00'))
        const { orderId } = await llega((await pedido(sesion, { nota })).id)
        const { paymentId } = await cobrar(orderId!, 5_000)
        return { sesion, orderId: orderId!, paymentId }
      }

      it('🔴 le cancelan la clase → sigue en «Por pagar» y lo dice, sin perder la nota de ella; devuelto el abono, ya no', async () => {
        const [callado, conNota] = [await conAbono(), await conAbono('Sin nuez')]
        expect((await porPagar(a('08:00'), callado.orderId))?.note).toBeNull()
        for (const f of [callado, conNota]) await cancelClassSession(m.venueId, f.sesion.id)
        const plazo = { acceptDeadlineAt: a('08:25').toISOString() }
        expect(await porPagar(a('08:40'), callado.orderId)).toMatchObject({ ...plazo, note: ABONO })
        expect(await porPagar(a('08:40'), conNota.orderId)).toMatchObject({ ...plazo, note: `${ABONO} · Sin nuez` })
        expect((await folioDe(conNota.orderId)).order.specialRequests).toBe('Sin nuez')

        await prisma.shift.create({
          data: { venueId: m.venueId, staffId: m.staffId!, startTime: new Date(), status: 'OPEN', startingCash: 0 },
        })
        await issueRefund({
          venueId: m.venueId,
          paymentId: conNota.paymentId,
          amount: 5_000,
          reason: 'RETURNED_GOODS',
          staffId: m.staffId!,
        })
        expect((await porPagar(a('08:20'), conNota.orderId))?.note).toBe('Sin nuez')
      })

      it('sin abono no dice nada; movida a una hora sin barra no dice «cancelada»', async () => {
        const [sinAbono, movida] = [await clase(a('08:00')), await conAbono()]
        const { orderId } = await llega((await pedido(sinAbono)).id)
        await cancelClassSession(m.venueId, sinAbono.id)
        await mover(movida.sesion, a('20:30'))
        expect((await porPagar(a('08:00'), orderId))?.note).toBeNull()
        expect(await porPagar(a('08:00'), movida.orderId)).toMatchObject({ note: null, acceptDeadlineAt: a('08:25').toISOString() })
      })
    })
  })
})
