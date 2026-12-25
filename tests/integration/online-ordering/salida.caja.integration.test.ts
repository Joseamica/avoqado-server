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
import { getEndOfDaySummary } from '@/services/mobile/end-of-day.mobile.service'
import { getOrder, listOrders, payCashOrder } from '@/services/mobile/order.mobile.service'
import { cancelarDesdeSeguimiento, seguimientoPorToken } from '@/services/online-ordering/alLlegar/cancelar.service'
import { yaLlego } from '@/services/online-ordering/alLlegar/yaLlego.service'
import {
  cerrarFoliosDelDiaTerminado,
  leerPedidosVencidos,
  listFolios,
  syncPaidFolios,
  type CandidatoAVencer,
  type CursorDeVencer,
} from '@/services/online-ordering/folios.service'
import { getInboxOrder } from '@/services/online-ordering/inbox.service'
import * as orderNumber from '@/services/online-ordering/orderNumber'
import * as orderService from '@/services/online-ordering/order.service'
import { soltarSalidas } from '@/services/online-ordering/salida/soltarSalidas'
import { generateTrackingToken } from '@/services/online-ordering/trackingToken'
import { getTransactionDetail, getTransactions } from '@/services/mobile/transaction.mobile.service'
import { getOrder as abrirEnLaTerminal } from '@/services/tpv/order.tpv.service'
import { getPayments } from '@/services/tpv/payment.tpv.service'
import { ADMITE_SALIDAS, H, a, abierta, mundoDeSalida } from './salida.mundo'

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
  const pedido = async (
    sesion?: Sesion,
    g: { nota?: string; items?: Array<{ productId: string; quantity: number; note?: string }> } = {},
  ) => {
    const r = await reserva(sesion ?? (await clase(a('08:00'))), { customerId: ana.id })
    return m.apuntar(r.id, { items: [{ productId: shake, quantity: 1 }], customerId: ana.id, telefono: ana.telefono, ...g })
  }
  const normal = () => m.apuntar(null, { items: [{ productId: shake, quantity: 1 }], customerId: ana.id, telefono: ana.telefono })
  const llega = (id: string, now = a('07:55')) => yaLlego({ venueId: m.venueId, guardadoId: id, staffId: m.staffId!, now })
  const folioDe = (orderId?: string) => prisma.onlineOrder.findUniqueOrThrow({ where: { orderId }, include: { order: true } })
  const cobrar = (orderId: string, centavos = 10_000) =>
    payCashOrder(m.venueId, orderId, { amount: centavos, tip: 0, staffId: m.staffId!, idempotencyKey: randomUUID() })
  /** La pasada de pagados a esa hora, sólo de esa cuenta: si todavía no toca, empieza a esperar. */
  const acepta = (orderId: string, hora: string) => syncPaidFolios({ venueId: m.venueId, orderId }, () => a(hora))
  const devolver = async (orderId: string, centavos = 10_000) => {
    const { id: paymentId } = await prisma.payment.findFirstOrThrow({ where: { orderId, amount: { gt: 0 } }, select: { id: true } })
    return issueRefund({ venueId: m.venueId, paymentId, amount: centavos, reason: 'RETURNED_GOODS', staffId: m.staffId! })
  }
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
    // La devolución en efectivo sale del cajón: pide un turno abierto.
    await prisma.shift.create({ data: { venueId: m.venueId, staffId: m.staffId!, startTime: new Date(), status: 'OPEN', startingCash: 0 } })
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

    it('🔴 su clase se canceló hace un segundo → un folio de 30 min que se cobra y se prepara: ella está ahí', async () => {
      const sesion = await clase(a('08:00'))
      const g = await pedido(sesion)
      await cancelClassSession(m.venueId, sesion.id)
      const r = await llega(g.id)
      expect(r).toMatchObject({ outcome: 'OK', folio: g.folio })
      expect(await folioDe(r.orderId)).toMatchObject({ salidaDeReservaId: g.salidaDeReservaId, acceptDeadlineAt: a('08:25') })
      await cobrar(r.orderId!)
      expect((await caja(a('08:00'))).toDeliver.map(o => o.orderId)).toContain(r.orderId)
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

    describe('otra caja lo toca otra vez, o ella misma si perdió la respuesta', () => {
      type Folio = { orderId: string; sesion: Sesion }
      const cobra = (f: Folio) => cobrar(f.orderId)
      const aLas = (hora: string) => (f: Folio) => acepta(f.orderId, hora)
      const cancela = (f: Folio) => cancelClassSession(m.venueId, f.sesion.id)
      const devuelve = (f: Folio) => devolver(f.orderId)
      const EN_ESPERA = {
        estadoFolio: 'EN_ESPERA',
        pagado: true,
        salida: { hora: a('09:00').toISOString(), clase: 'Yoga', sale: a('08:45').toISOString() },
      }
      const [POR_PAGAR, POR_ENTREGAR, ENTREGADO] = ['POR_PAGAR', 'POR_ENTREGAR', 'ENTREGADO'].map(estadoFolio => ({ estadoFolio }))

      it.each<[string, Array<(f: Folio) => Promise<unknown>>, string, object]>([
        ['pagado y todavía sin aceptar → sale a su hora', [cobra], '07:56', EN_ESPERA],
        ['ya espera su hora', [cobra, aLas('07:56')], '07:57', EN_ESPERA],
        ['le cancelaron la clase cuando ya esperaba → conserva la hora que tenía', [cobra, aLas('07:56'), cancela], '07:57', EN_ESPERA],
        ['devuelta completa sin aceptar → no hay nada que entregar', [cobra, devuelve], '07:57', ENTREGADO],
        ['devuelta completa mientras espera', [cobra, aLas('07:56'), devuelve], '07:57', ENTREGADO],
        ['devuelta completa cuando ya había salido', [cobra, aLas('08:45'), devuelve], '08:46', ENTREGADO],
        ['pagado, sin aceptar y ya le toca → como hoy', [cobra], '08:45', POR_ENTREGAR],
        ['pagado, sin aceptar, y le cancelaron la clase después → conserva la hora que tenía', [cobra, cancela], '07:57', EN_ESPERA],
        ['pagó con la clase ya cancelada, sin aceptar → como hoy: ella está ahí', [cancela, cobra], '07:57', POR_ENTREGAR],
        ['ya salió a la barra → como hoy', [cobra, aLas('08:45')], '08:46', POR_ENTREGAR],
        ['sin pagar → como hoy', [], '07:56', POR_PAGAR],
      ])('🔴 %s', async (_caso, pasos, hora, estado) => {
        const sesion = await clase(a('08:00'))
        const g = await pedido(sesion)
        const orderId = (await llega(g.id)).orderId!
        for (const paso of pasos) await paso({ orderId, sesion })
        for (const toque of [1, 2]) {
          expect([toque, await llega(g.id, a(hora))]).toEqual([toque, { outcome: 'YA_LLEGO', orderId, folio: g.folio, ...estado }])
        }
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

    it('🔴 por pagar dice a qué hora se prepararía: la caja que lo cobra sin internet es la única que lo sabe', async () => {
      const sesion = await clase(a('08:00'))
      const [g, otro] = [await pedido(sesion), await normal()]
      const [orderId, deHoy] = [(await llega(g.id)).orderId!, (await llega(otro.id)).orderId!]
      const suya = { hora: a('09:00').toISOString(), clase: 'Yoga', prepararA: a('08:45').toISOString() }
      expect((await porPagar(a('08:00'), orderId))?.salida).toEqual(suya)
      expect((await getInboxOrder({ venueId: m.venueId, orderId, now: a('08:00') }))?.salida).toEqual(suya)
      // Ya pasó esa hora y sigue sin pagar: se dice igual, para que esa caja sepa que ya toca.
      expect((await porPagar(a('08:50'), orderId))?.salida).toEqual(suya)
      expect(await porPagar(a('08:00'), deHoy)).not.toHaveProperty('salida')
      // Pagado ya no: su hora la dice `sale`.
      await cobrar(orderId)
      expect((await getInboxOrder({ venueId: m.venueId, orderId, now: a('08:00') }))?.salida).toEqual({
        hora: suya.hora,
        clase: 'Yoga',
        sale: a('08:45').toISOString(),
      })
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
        await cobrar(orderId!, 5_000)
        return { sesion, orderId: orderId! }
      }

      it('🔴 le cancelan la clase → sigue en «Por pagar» y lo dice, sin perder la nota de ella; devuelto el abono, ya no', async () => {
        const [callado, conNota] = [await conAbono(), await conAbono('Sin nuez')]
        expect((await porPagar(a('08:00'), callado.orderId))?.note).toBeNull()
        for (const f of [callado, conNota]) await cancelClassSession(m.venueId, f.sesion.id)
        const plazo = { acceptDeadlineAt: a('08:25').toISOString() }
        expect(await porPagar(a('08:40'), callado.orderId)).toMatchObject({ ...plazo, note: ABONO })
        expect(await porPagar(a('08:40'), conNota.orderId)).toMatchObject({ ...plazo, note: `${ABONO} · Sin nuez` })
        expect((await folioDe(conNota.orderId)).order.specialRequests).toBe('Sin nuez')

        await devolver(conNota.orderId, 5_000)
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

  describe('ya pagado y esperando su hora: «Por entregar»', () => {
    const SU_CLASE = { hora: a('09:00').toISOString(), clase: 'Yoga' }
    const ESPERA = { ...SU_CLASE, sale: a('08:45').toISOString() }
    /** La caja que sabe mostrar lo que espera; `caja` es la que sólo sabe «Ya llegó». */
    const nueva = (now: Date, cursor?: string) =>
      listFolios({ venueId: m.venueId, salidas: true, now, ...(cursor ? { section: 'toDeliver' as const, cursor } : {}) })
    const porId = (orderId: string, now: Date) => getInboxOrder({ venueId: m.venueId, orderId, now })
    const pagado = async (sesion?: Sesion, nota?: string) => {
      const { orderId } = await llega((await pedido(sesion, { nota })).id)
      await cobrar(orderId!)
      return orderId!
    }
    const esperando = async (sesion?: Sesion, nota?: string) => {
      const orderId = await pagado(sesion, nota)
      expect(await acepta(orderId, '07:56')).toBe(1)
      return orderId
    }
    const normalPagado = async () => {
      const { orderId } = await llega((await normal()).id)
      await cobrar(orderId!)
      await acepta(orderId!, '07:56')
      return orderId!
    }
    /** La pasada de cada 30 s, a la hora de preparar. */
    const suelta = () => soltarSalidas(() => a('08:45'))
    beforeEach(async () => {
      await prisma.onlineOrder.deleteMany({ where: { venueId: m.venueId } })
    })

    it('🔴 la caja nueva la ve ACCEPTED, pagada, sin pedir papel y con la hora a la que sale; soltada, el mismo renglón ya sin `salida`', async () => {
      const orderId = await esperando(undefined, 'Sin nuez')
      const antes = await nueva(a('08:00'))
      expect(antes.counts).toEqual({ toPay: 0, toDeliver: 1, enEspera: 1 })
      expect(antes.toDeliver).toEqual([
        expect.objectContaining({
          orderId,
          status: 'ACCEPTED',
          paymentStatus: 'PAID',
          needsPrint: false,
          esDeSalida: true,
          salida: ESPERA,
          note: 'Sin nuez',
          refundedAt: null,
        }),
      ])
      expect(await porId(orderId, a('08:00'))).toEqual(antes.toDeliver[0])
      expect(JSON.stringify(antes)).not.toContain('AWAITING_ARRIVAL')

      await suelta()
      const despues = await nueva(a('08:45'))
      expect(despues.counts).toEqual({ toPay: 0, toDeliver: 1, enEspera: 0 })
      const { salida, ...renglon } = antes.toDeliver[0]
      expect(salida).toEqual(ESPERA)
      expect(despues.toDeliver).toEqual([
        { ...renglon, needsPrint: true, estimatedReadyAt: SU_CLASE.hora, note: 'Para la salida de las 09:00 · Sin nuez' },
      ])
      expect(await porId(orderId, a('08:45'))).toEqual(despues.toDeliver[0])
    })

    it('🔴 le cancelaron la clase cuando ya esperaba: sigue con la hora que tenía, y el aviso va en su nota, delante de la de ella', async () => {
      const sesion = await clase(a('08:00'))
      const orderId = await esperando(sesion, 'Sin nuez')
      await cancelClassSession(m.venueId, sesion.id)
      expect((await nueva(a('08:00'))).toDeliver).toEqual([
        expect.objectContaining({ orderId, salida: ESPERA, note: 'Clase cancelada: confirma antes de preparar · Sin nuez' }),
      ])
    })

    it.each(['con su clase en pie', 'con la clase cancelada'])(
      '🔴 devuelta completa mientras espera, %s: sigue entre los que esperan, como «Devuelto» y sin hora de salir, hasta que la pasada la cierra',
      async como => {
        const sesion = await clase(a('08:00'))
        const orderId = await esperando(sesion)
        if (como === 'con la clase cancelada') await cancelClassSession(m.venueId, sesion.id)
        await devolver(orderId)
        const now = a('08:00')
        const { counts, toDeliver } = await nueva(now)
        expect(counts).toEqual({ toPay: 0, toDeliver: 1, enEspera: 1 })
        expect(toDeliver).toEqual([
          expect.objectContaining({
            orderId,
            status: 'ACCEPTED',
            esDeSalida: true,
            salida: SU_CLASE,
            refundedAt: now.toISOString(),
            needsPrint: false,
            note: null,
          }),
        ])
        expect(await porId(orderId, now)).toEqual(toDeliver[0])
        await suelta()
        expect((await nueva(a('08:46'))).counts).toEqual({ toPay: 0, toDeliver: 0, enEspera: 0 })
        expect(await folioDe(orderId)).toMatchObject({ status: 'COMPLETED' })
      },
    )

    it('🔴 pagado y todavía sin aceptar, por su id: su estado de hoy, con la hora a la que sale; si ya le toca o se devolvió, sin ella', async () => {
      const sesion = await clase(a('08:00'))
      const [orderId, yaHabiaPagado] = [await pagado(sesion), await pagado(sesion)]
      const enLaBarra = (await llega((await pedido(sesion)).id)).orderId!
      const ve = async (id: string, hora: string) => {
        const o = (await porId(id, a(hora)))!
        return [o.status, o.esDeSalida, o.salida, o.refundedAt]
      }
      expect(await ve(orderId, '07:57')).toEqual(['PENDING_ACCEPTANCE', true, ESPERA, null])
      expect(await ve(orderId, '08:45')).toEqual(['PENDING_ACCEPTANCE', true, SU_CLASE, null])
      await devolver(orderId)
      expect(await ve(orderId, '07:57')).toEqual(['PENDING_ACCEPTANCE', true, SU_CLASE, a('07:57').toISOString()])
      // Se cancela: quien ya había pagado conserva su hora; quien paga después está en la barra y sale ya.
      await cancelClassSession(m.venueId, sesion.id)
      await cobrar(enLaBarra)
      expect(await ve(yaHabiaPagado, '07:57')).toEqual(['PENDING_ACCEPTANCE', true, ESPERA, null])
      expect(await ve(enLaBarra, '07:57')).toEqual(['PENDING_ACCEPTANCE', true, undefined, null])
    })

    it('canceló su clase sin pagar: sigue diciendo que es de salida, ya sin la hora; uno normal no dice ninguna de las dos', async () => {
      const sesion = await clase(a('08:00'))
      const { orderId } = await llega((await pedido(sesion)).id)
      const deHoy = await llega((await normal()).id)
      await cancelClassSession(m.venueId, sesion.id)
      const { toPay } = await nueva(a('08:00'))
      expect(toPay.map(o => [o.orderId, o.esDeSalida, 'salida' in o])).toEqual([
        [orderId, true, false],
        [deHoy.orderId, undefined, false],
      ])
      expect(toPay[1]).not.toHaveProperty('esDeSalida')
    })

    it('🔴 150 en «Por entregar», unas esperando y otras no: dos páginas en orden, ninguna repetida ni perdida, y los números cuadran', async () => {
      const { venueId } = m
      const { id: salidaDeReservaId } = await reserva(await clase(a('08:00')))
      const cuentas = await prisma.order.createManyAndReturn({
        data: Array.from({ length: 152 }, (_, i) => ({
          venueId,
          orderNumber: `MEZCLA-${i}`,
          subtotal: 100,
          taxAmount: 0,
          total: 100,
          status: 'COMPLETED' as const,
          paymentStatus: 'PAID' as const,
        })),
        select: { id: true },
      })
      const de = (i: number) => {
        if (i === 150) return { status: 'AWAITING_ARRIVAL' as const } // con tarjeta en línea (hz:be9ff982:D1): no es de salida
        if (i === 151) return { status: 'COMPLETED' as const, salidaDeReservaId }
        return i % 3 === 0
          ? { status: 'AWAITING_ARRIVAL' as const, salidaDeReservaId }
          : { status: i % 3 === 1 ? ('ACCEPTED' as const) : ('READY' as const) }
      }
      const base = Date.now() - H
      await prisma.onlineOrder.createMany({
        data: cuentas.map((c, i) => ({
          venueId,
          orderId: c.id,
          paymentMode: 'PAY_AT_PICKUP' as const,
          trackingToken: generateTrackingToken(),
          acceptDeadlineAt: a('09:30'),
          requiresAcceptance: false,
          createdAt: new Date(base + Math.floor(i / 7) * 1000), // siete por segundo: la página se corta entre dos de la misma hora
          ...de(i),
        })),
      })
      const suyos = (
        await prisma.onlineOrder.findMany({
          where: { venueId, orderId: { in: cuentas.slice(0, 150).map(c => c.id) } },
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          select: { orderId: true },
        })
      ).map(o => o.orderId)

      const primera = await nueva(a('08:00'))
      const segunda = await nueva(a('08:00'), primera.nextCursors.toDeliver!)
      expect([primera.toDeliver.length, segunda.toDeliver.length, segunda.nextCursors.toDeliver]).toEqual([100, 50, null])
      const vistos = [...primera.toDeliver, ...segunda.toDeliver]
      expect(vistos.map(o => o.orderId)).toEqual(suyos)
      for (const { counts } of [primera, segunda]) expect(counts).toEqual({ toPay: 0, toDeliver: 150, enEspera: 50 })
      expect(vistos.filter(o => o.salida)).toHaveLength(50)
    })

    it('🔴 quien no lo pide recibe lo de hoy: ni el renglón, ni un número ni un campo más, y el mosaico se apaga con la tienda', async () => {
      await esperando()
      await m.ajustar({ enabled: false })
      const [deHoy, conSalidas] = [await caja(a('08:00')), await nueva(a('08:00'))]
      await m.ajustar(ADMITE_SALIDAS)
      expect(deHoy).toMatchObject({ toDeliver: [], showTile: false })
      expect(deHoy.counts).toEqual({ toPay: 0, toDeliver: 0, alLlegar: 0, alLlegarCoincidencias: null })
      expect(conSalidas).toMatchObject({ counts: { toDeliver: 1, enEspera: 1 }, showTile: true })

      await suelta()
      const { orderId } = await llega((await pedido()).id)
      const soltada = await caja(a('08:45'))
      expect([soltada.toDeliver.length, soltada.toPay.map(o => o.orderId)]).toEqual([1, [orderId]])
      for (const o of [...soltada.toDeliver, ...soltada.toPay]) expect(o).not.toHaveProperty('esDeSalida')
      expect((await nueva(a('08:45'))).toDeliver[0].esDeSalida).toBe(true)
    })

    describe('como cualquier venta', () => {
      it('🔴 una caja vieja la cobra con éxito y no la ve en ninguna lista hasta que se suelta; en «Pedidos» la ve, la abre y la reembolsa', async () => {
        const g = await pedido()
        const orderId = (await llega(g.id)).orderId!
        expect(await cobrar(orderId)).toMatchObject({ orderId, orderNumber: g.folio, status: 'COMPLETED', changeCents: 0 })
        await acepta(orderId, '07:56')
        const { toPay, alLlegar, toDeliver } = await caja(a('08:00'))
        expect({ toPay, alLlegar, toDeliver }).toEqual({ toPay: [], alLlegar: [], toDeliver: [] })

        /** Lo que de esa cuenta enseñan el POS (lista y detalle) y la TPV (detalle e historial de cobros). */
        const enPedidos = async (id: string) => {
          const { data } = await listOrders(m.venueId, { page: 1, pageSize: 100 })
          const pos = data.find(o => o.id === id)
          const detalle = await getOrder(m.venueId, id)
          const terminal = await abrirEnLaTerminal(m.venueId, id)
          const cobros = (await getPayments(m.venueId, 100, 1)).data.filter(p => p.orderId === id)
          return {
            lista: [pos?.status, pos?.paymentStatus, pos?.refundState],
            detalle: [detalle.status, detalle.paymentStatus, detalle.refundState, detalle.payments.map(p => p.amount).sort()],
            terminal: [terminal.status, terminal.paymentStatus, terminal.amount_left],
            cobros: cobros.map(p => [Number(p.amount), p.isFullyRefunded]),
          }
        }
        const deHoy = await normalPagado()
        const PAGADA = { lista: ['COMPLETED', 'PAID', 'NONE'], terminal: ['COMPLETED', 'PAID', 0], cobros: [[100, false]] }
        expect(await enPedidos(orderId)).toMatchObject(PAGADA)
        expect(await enPedidos(orderId)).toEqual(await enPedidos(deHoy))
        for (const id of [orderId, deHoy]) await devolver(id)
        expect((await enPedidos(orderId)).lista[2]).toBe('FULL')
        expect(await enPedidos(orderId)).toEqual(await enPedidos(deHoy))

        // La de hoy, aunque se devolvió, sigue ahí hasta que una persona la entregue.
        const otra = await esperando()
        const porEntregar = async (hora: string) => (await caja(a(hora))).toDeliver.map(o => o.orderId)
        expect(await porEntregar('08:44')).toEqual([deHoy])
        await suelta()
        expect(await porEntregar('08:45')).toEqual([deHoy, otra])
      })

      it('🔴 su detalle en «Pedidos» dice que está retenida mientras espera, para que nadie le reimprima la comanda antes; en lo demás, el campo no viene', async () => {
        const retenida = async (id: string) => (await getOrder(m.venueId, id)).retenidaHastaLlegada
        /** La misma marca en la lista de «Pedidos» y en la terminal, donde también se reimprime. En Ventas y «Pagos» su cobro sale sin marca. */
        const enLasDemas = async (id: string) => {
          const fila = (await listOrders(m.venueId, { page: 1, pageSize: 500 })).data.find(o => o.id === id)
          // «Pedidos» no lista un folio sin aceptar, tampoco el recién pagado: como hoy.
          const { status } = await prisma.onlineOrder.findUniqueOrThrow({ where: { orderId: id } })
          expect([id, !!fila]).toEqual([id, status !== 'PENDING_ACCEPTANCE'])
          const pagos = (await getPayments(m.venueId, 500, 1)).data.filter(p => p.orderId === id)
          const ventas = (await getTransactions(m.venueId, 1, 500)).data.filter(v => pagos.some(p => p.id === v.id))
          expect(ventas).toHaveLength(pagos.length)
          expect(pagos.length > 0).toBe(id !== porCobrar)
          const detalles = await Promise.all(pagos.map(p => getTransactionDetail(m.venueId, p.id)))
          for (const cobro of [...pagos, ...ventas, ...detalles]) expect(cobro).not.toHaveProperty('retenidaHastaLlegada')
          return [...(fila ? [fila] : []), await abrirEnLaTerminal(m.venueId, id)].map(
            fila => (fila as { retenidaHastaLlegada?: true }).retenidaHastaLlegada,
          )
        }
        const sesion = await clase(a('08:00'))
        const [orderId, devuelta] = [await esperando(), await esperando()]
        const [reciente, yaHabiaPagado] = [await pagado(), await pagado(sesion)]
        const cancelada = (await llega((await pedido(sesion)).id)).orderId!
        await cancelClassSession(m.venueId, sesion.id)
        await cobrar(cancelada) // pagó cuando ya no iba a entrar a nada: sale en cuanto se acepte
        const porCobrar = (await llega((await pedido()).id)).orderId!
        const deHoy = await normalPagado()
        const conTarjeta = await normalPagado()
        await prisma.onlineOrder.update({ where: { orderId: conTarjeta }, data: { status: 'AWAITING_ARRIVAL' } }) // hz:be9ff982:D1
        await devolver(devuelta)
        for (const id of [orderId, devuelta, reciente, yaHabiaPagado]) {
          expect([id, await retenida(id)]).toEqual([id, true])
          const marcas = await enLasDemas(id)
          expect(marcas).toEqual(marcas.map(() => true))
        }
        await suelta()
        for (const id of [orderId, devuelta, cancelada, porCobrar, deHoy, conTarjeta]) {
          expect(await getOrder(m.venueId, id)).not.toHaveProperty('retenidaHastaLlegada')
          const marcas = await enLasDemas(id)
          expect(marcas).toEqual(marcas.map(() => undefined))
        }
      })

      it('🔴 una caja sin actualizar sí ofrece «Reimprimir comanda»: mientras espera, su papel dice en cada producto que todavía no se prepara', async () => {
        const AVISO = 'Para la salida de su clase: todavía no se prepara'
        const notas = async (id: string) => (await getOrder(m.venueId, id)).items.map(i => i.notes)
        const { orderId: conNota } = await llega(
          (await pedido(undefined, { items: [{ productId: shake, quantity: 1, note: 'Sin nuez' }] })).id,
        )
        await cobrar(conNota!)
        expect(await acepta(conNota!, '07:56')).toBe(1)
        const [sinNota, deHoy] = [await esperando(), await normalPagado()]
        expect(await Promise.all([conNota!, sinNota, deHoy].map(notas))).toEqual([[`${AVISO} · Sin nuez`], [AVISO], [null]])
        // Sólo lo dice la respuesta: el producto se queda con su nota, que es la que sale en su comanda a la hora.
        expect(await prisma.orderItem.findMany({ where: { orderId: conNota }, select: { notes: true } })).toEqual([{ notes: 'Sin nuez' }])
        await suelta()
        expect(await Promise.all([conNota!, sinNota, deHoy].map(notas))).toEqual([['Sin nuez'], [null], [null]])
      })

      it('🔴 su folio no se repite en un pedido nuevo mientras espera', async () => {
        const { order } = await folioDe(await esperando())
        const codigos = jest.spyOn(orderNumber, 'generateOrderNumber').mockReturnValueOnce(order.orderNumber).mockReturnValue('WLIBR')
        expect(await orderService.pickOrderNumber(prisma, m.venueId, a('08:00'))).toBe('WLIBR')
        codigos.mockRestore()
      })

      it('🔴 el cierre del día no la entrega ni la cuenta como abierta', async () => {
        const abiertas = async () => (await getEndOfDaySummary(m.venueId)).openChecks
        const antes = await abiertas()
        const orderId = await esperando(await clase(a('08:00', 1)))
        const deHoy = await normalPagado()
        expect(await abiertas()).toEqual(antes)
        expect(await cerrarFoliosDelDiaTerminado({ venueId: m.venueId }, () => a('05:00', 1))).toBe(1)
        expect([(await folioDe(deHoy)).status, (await folioDe(orderId)).status]).toEqual(['COMPLETED', 'AWAITING_ARRIVAL'])
      })

      it('🔴 las ventas, el corte y el inventario del día en que se cobra: lo mismo que un folio normal, y al soltarse ya no se mueven', async () => {
        const { venueId } = m
        const productId = await m.bebida('Con existencia')
        await prisma.product.update({ where: { id: productId }, data: { trackInventory: true, inventoryMethod: 'QUANTITY' } })
        await prisma.inventory.create({ data: { venueId, productId, currentStock: 10 } })
        await prisma.cashDrawerSession.create({
          data: { venueId, openedByStaffId: m.staffId!, openedByName: 'Recepción', startingAmount: 0 },
        })
        /** Las ventas del día, el turno, los movimientos de la gaveta y la existencia, en ese orden. */
        const numeros = async () => {
          const { sales } = await getEndOfDaySummary(venueId)
          const turno = await prisma.shift.findFirstOrThrow({ where: { venueId } })
          const gaveta = await prisma.cashDrawerEvent.aggregate({ where: { venueId }, _sum: { amount: true }, _count: true })
          const { currentStock } = await prisma.inventory.findFirstOrThrow({ where: { venueId, productId } })
          return [
            sales.totalCents,
            sales.transactionCount,
            Number(turno.totalSales),
            turno.totalOrders,
            Number(gaveta._sum.amount ?? 0),
            gaveta._count,
            Number(currentStock),
          ]
        }
        const cobraUno = async (reservaId: string | null) => {
          const g = await m.apuntar(reservaId, { items: [{ productId, quantity: 1 }], customerId: ana.id, telefono: ana.telefono })
          const orderId = (await llega(g.id)).orderId!
          await cobrar(orderId)
          await acepta(orderId, '07:56')
          return orderId
        }
        const alEmpezar = await numeros()
        await cobraUno(null)
        const conUnoNormal = await numeros()
        const suma = conUnoNormal.map((n, i) => n - alEmpezar[i])
        expect(suma).toEqual([10_000, 1, 100, 1, 100, 1, -1])

        const orderId = await cobraUno((await reserva(await clase(a('08:00')), { customerId: ana.id })).id)
        const conElDeSalida = await numeros()
        expect(conElDeSalida.map((n, i) => n - conUnoNormal[i])).toEqual(suma)
        await suelta()
        expect((await folioDe(orderId)).status).toBe('ACCEPTED')
        expect(await numeros()).toEqual(conElDeSalida)
      })
    })
  })
})
