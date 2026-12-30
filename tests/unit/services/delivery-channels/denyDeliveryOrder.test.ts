/**
 * «No puedo prepararlo» sobre un pedido YA ACEPTADO (Tarea 14 del plan «Rappi fase 2», decisión F2 del founder).
 *
 * 🔴 POR QUÉ EXISTE: con el adaptador de Rappi registrado, rechazar en cocina un pedido CONFIRMED de Rappi fabricaba
 * `{ ok: true, status: 0 }` —Rappi no tiene `cancelOrder`— y lo cancelaba SÓLO de nuestro lado: la venta desaparecía y la
 * cocina dejaba de prepararlo mientras Rappi seguía mandando al repartidor (hallazgo #4 de Codex b0). Medido en el sandbox
 * (M11, 21-oct): Rappi no deja cancelar por API un pedido ya tomado (400 «Invalid transition from {TAKEN} to {REJECTED}»).
 *
 * Ahora el núcleo NO cancela nada en Avoqado cuando el proveedor no cancela por API: devuelve `PROVEEDOR_NO_CANCELA` con
 * el texto de qué hacer, que pone el ADAPTADOR (el núcleo no nombra proveedores). La venta se cancela sola cuando el
 * proveedor manda su aviso de cancelación. Uber, que sí cancela por API, sigue igual.
 */
import fs from 'fs'
import path from 'path'

import prisma from '@/utils/prismaClient'
import { adapterFor, hasAdapter } from '@/services/delivery-channels/core/adapterRegistry'
import { cancelDeliveryOrder } from '@/services/delivery-channels/core/cancelDeliveryOrder.service'
import { soltarReserva, tomarReserva } from '@/services/delivery-channels/core/deliveryOrderLock'
import { denyDeliveryOrder } from '@/services/delivery-channels/core/respondToDeliveryOrder.service'
import { rappiAdapter } from '@/services/delivery-channels/providers/rappi/rappi.adapter'
import { uberAdapter } from '@/services/delivery-channels/providers/uber-eats/uber.adapter'
import { uberApi } from '@/services/delivery-channels/providers/uber-eats/uber.client'

jest.mock('@/services/delivery-channels/core/adapterRegistry', () => ({
  hasAdapter: jest.fn(() => true),
  adapterFor: jest.fn(),
}))

// La reserva real (spec §3.2) se prueba contra Postgres en tests/integration/delivery-channels/aceptacionAcreditada.test.ts.
jest.mock('@/services/delivery-channels/core/deliveryOrderLock', () => ({
  tomarReserva: jest.fn(async () => ({ ok: true, token: 'tok' })),
  soltarReserva: jest.fn(async () => true),
  withDeliveryOrderLock: jest.fn(async (_id: string, fn: (tx: unknown) => unknown) => fn({})),
}))

// Cancelar en Avoqado (sacar de la cocina, regresar inventario) se prueba en cancelDeliveryOrder.test.ts: aquí sólo importa SI se llama.
jest.mock('@/services/delivery-channels/core/cancelDeliveryOrder.service', () => ({
  cancelDeliveryOrder: jest.fn(async () => ({ cancelled: true })),
}))

// La red de Rappi y la de Uber, simuladas: con los adaptadores REALES, lo único falso es el HTTP.
const mockRechazarPedidoRappi = jest.fn()
jest.mock('@/services/delivery-channels/providers/rappi/rappi.client', () => ({
  rechazarPedidoRappi: (...a: unknown[]) => mockRechazarPedidoRappi(...a),
}))
jest.mock('@/services/delivery-channels/providers/uber-eats/uber.client', () => ({
  uberApi: jest.fn(),
  fetchUberOrder: jest.fn(),
}))

/** Los avisos NEW_ORDER reales del sandbox (M10), tal cual quedan en `Order.posRawData`. */
const SANDBOX = path.join(__dirname, 'fixtures/rappi/sandbox')
const sandbox = (archivo: string): Record<string, unknown> => JSON.parse(fs.readFileSync(path.join(SANDBOX, archivo), 'utf8'))
const AVISO_DELIVERY = 'new-order-full-delivery-menu-muestra.json'
const AVISO_MARKETPLACE = 'new-order-marketplace-propina.json'
const AVISO_PICKUP = 'new-order-pickup-propina.json'

// 🔴 Los textos son los del brief, al pie de la letra: son lo que lee la cocina.
const TEXTO_RAPPI_SOPORTE =
  'Rappi no deja cancelar por sistema un pedido ya aceptado. Pídele la cancelación al soporte de Rappi; aquí se cancela solo cuando Rappi la confirme.'
const TEXTO_RAPPI_ALIADOS = 'Cancélalo en la app de Rappi para aliados; aquí se cancela solo cuando Rappi lo confirme.'
const TEXTO_GENERICO = 'Esta app de delivery no deja cancelar por sistema un pedido ya aceptado: pídeselo a su soporte.'

const api = uberApi as jest.MockedFunction<typeof uberApi>

/**
 * La venta tal como la ve `contexto` y, en el camino PROVEEDOR_NO_CANCELA, la lectura mínima de `posRawData`. 🔴 El simulacro
 * de `findFirst` respeta el `select`: si esa lectura no pidiera `posRawData`, el adaptador no recibiría el aviso y las pruebas
 * de la variante de entrega fallarían (como en la base real).
 */
function venta(campos: Record<string, unknown>) {
  const fila: Record<string, unknown> = {
    id: 'order1',
    externalId: 'RAPPI:722609056',
    status: 'CONFIRMED',
    orderNumber: 'R-1',
    deliveryChannelLinkId: 'link1',
    providerAcceptedAt: new Date('2026-10-21T21:15:00Z'),
    readyReportedAt: null,
    posRawData: sandbox(AVISO_DELIVERY),
    ...campos,
  }
  ;(prisma.order.findFirst as jest.Mock).mockImplementation(async (args: { select?: Record<string, boolean> }) =>
    args?.select ? Object.fromEntries(Object.keys(args.select).map(k => [k, fila[k]])) : fila,
  )
}

function canal(provider: string, externalLocationId: string) {
  ;(prisma.deliveryChannelLink.findFirst as jest.Mock).mockResolvedValue({ provider, externalLocationId })
}

beforeEach(() => {
  jest.clearAllMocks()
  ;(prisma as any).deliveryLineAction = { count: jest.fn().mockResolvedValue(0) }
  ;(hasAdapter as jest.Mock).mockReturnValue(true)
  ;(adapterFor as jest.Mock).mockReturnValue(rappiAdapter)
  venta({})
  canal('RAPPI', '900175625')
  mockRechazarPedidoRappi.mockResolvedValue({ traduccion: { rechazable: true }, http: { ok: true, status: 200, raw: '{}' } })
  api.mockResolvedValue({ status: 200, json: {}, text: '{}' })
})

describe('denyDeliveryOrder — un pedido YA ACEPTADO (F2)', () => {
  it('🔴 aceptado y el proveedor no cancela por API: NO se cancela en Avoqado y devuelve qué hacer', async () => {
    const r = await denyDeliveryOrder('venue1', 'order1', 'OUT_OF_ITEMS', 'staff1')

    expect(r).toEqual({ outcome: 'PROVEEDOR_NO_CANCELA', mensaje: TEXTO_RAPPI_SOPORTE })
    // 🔴 Lo que antes pasaba a escondidas: la venta se cancelaba sólo de nuestro lado.
    expect(cancelDeliveryOrder).not.toHaveBeenCalled()
    // Sin reserva y sin red: no hay nada que mandarle al proveedor.
    expect(tomarReserva).not.toHaveBeenCalled()
    expect(mockRechazarPedidoRappi).not.toHaveBeenCalled()
    expect((prisma as any).deliveryLineAction.count).not.toHaveBeenCalled()
  })

  it('🔴 el crudo (posRawData) se lee con un findFirst MÍNIMO, filtrado por negocio, y sólo en este camino', async () => {
    await denyDeliveryOrder('venue1', 'order1', 'OUT_OF_ITEMS')

    const lecturas = (prisma.order.findFirst as jest.Mock).mock.calls.map(c => c[0])
    expect(lecturas).toContainEqual({ where: { id: 'order1', venueId: 'venue1' }, select: { posRawData: true } })
    // El contexto (que lo usan el «listo» del KDS y el resto del reparto) ya no lo trae.
    expect(lecturas.filter(a => 'posRawData' in a.select)).toHaveLength(1)
  })

  describe('con repartidor de Rappi el texto manda al soporte; con repartidor propio, a la app de aliados', () => {
    it.each([
      ['delivery (repartidor de Rappi)', AVISO_DELIVERY, TEXTO_RAPPI_SOPORTE],
      ['marketplace (repartidor del negocio)', AVISO_MARKETPLACE, TEXTO_RAPPI_ALIADOS],
      ['pickup (el cliente recoge)', AVISO_PICKUP, TEXTO_RAPPI_ALIADOS],
    ])('🔴 %s', async (_variante, aviso, texto) => {
      venta({ posRawData: sandbox(aviso) })

      const r = await denyDeliveryOrder('venue1', 'order1', 'OUT_OF_ITEMS')

      expect(r).toEqual({ outcome: 'PROVEEDOR_NO_CANCELA', mensaje: texto })
      expect(cancelDeliveryOrder).not.toHaveBeenCalled()
    })

    it.each([
      ['sin crudo guardado', null],
      ['crudo vacío', {}],
      ['crudo que no es un objeto', 'texto'],
      ['sin delivery_method', { order_detail: {} }],
      ['delivery_method desconocido', { order_detail: { delivery_method: 'drone' } }],
      ['order_detail nulo', { order_detail: null }],
    ])('%s ⇒ el texto del soporte (nunca uno que mande a una app que quizá no aplica)', async (_caso, crudo) => {
      venta({ posRawData: crudo })

      const r = await denyDeliveryOrder('venue1', 'order1', 'OUT_OF_ITEMS')

      expect(r).toEqual({ outcome: 'PROVEEDOR_NO_CANCELA', mensaje: TEXTO_RAPPI_SOPORTE })
    })

    it('el delivery_method se lee sin importar mayúsculas ni espacios, como en la ingesta', () => {
      expect(rappiAdapter.instruccionesParaCancelar({ order_detail: { delivery_method: ' Marketplace ' } })).toBe(TEXTO_RAPPI_ALIADOS)
      expect(rappiAdapter.instruccionesParaCancelar({ order_detail: { delivery_method: 'PICKUP' } })).toBe(TEXTO_RAPPI_ALIADOS)
      expect(rappiAdapter.instruccionesParaCancelar({ order_detail: { delivery_method: 'Delivery' } })).toBe(TEXTO_RAPPI_SOPORTE)
    })
  })

  it('un proveedor sin cancelación por API y sin instrucciones propias ⇒ el texto genérico, sin cancelar', async () => {
    const denyOrder = jest.fn()
    ;(adapterFor as jest.Mock).mockReturnValue({ provider: 'DIDI_FOOD', denyOrder })
    venta({ externalId: 'DIDI_FOOD:abc' })
    canal('DIDI_FOOD', 'tienda-didi')

    const r = await denyDeliveryOrder('venue1', 'order1', 'OUT_OF_ITEMS')

    expect(r).toEqual({ outcome: 'PROVEEDOR_NO_CANCELA', mensaje: TEXTO_GENERICO })
    expect(denyOrder).not.toHaveBeenCalled()
    expect(cancelDeliveryOrder).not.toHaveBeenCalled()
    expect(tomarReserva).not.toHaveBeenCalled()
  })

  it('🔴 un aceptado de Uber (sí cancela por API) se cancela como hoy: primero en Uber, después en Avoqado', async () => {
    ;(adapterFor as jest.Mock).mockReturnValue(uberAdapter)
    venta({ externalId: 'UBER_EATS:uuid-uber-1', posRawData: { id: 'uuid-uber-1' } })
    canal('UBER_EATS', 'store-uber')

    const r = await denyDeliveryOrder('venue1', 'order1', 'OUT_OF_ITEMS', 'staff1')

    expect(r).toEqual({ outcome: 'CANCELLED' })
    // Uber cancela por API: no necesita el crudo, así que no se lee.
    for (const [args] of (prisma.order.findFirst as jest.Mock).mock.calls) expect(args.select).not.toHaveProperty('posRawData')
    expect(tomarReserva).toHaveBeenCalledWith('order1', 'DENY')
    expect(api).toHaveBeenCalledTimes(1)
    expect(api.mock.calls[0][0]).toMatchObject({ method: 'POST', path: '/v1/delivery/order/uuid-uber-1/cancel', storeId: 'store-uber' })
    expect(cancelDeliveryOrder).toHaveBeenCalledWith('uuid-uber-1', 'UBER_EATS', 'el negocio no pudo prepararlo: OUT_OF_ITEMS', 'staff1')
  })

  it('🔴 dos tablets: la segunda leyó el pedido vivo antes de que la primera lo cancelara ⇒ a Uber le llega UN aviso', async () => {
    ;(adapterFor as jest.Mock).mockReturnValue(uberAdapter)
    venta({ externalId: 'UBER_EATS:uuid-uber-1' })
    canal('UBER_EATS', 'store-uber')
    ;(prisma.order.findUnique as jest.Mock).mockResolvedValueOnce({ status: 'CANCELLED' }) // releído con la reserva en mano

    const r = await denyDeliveryOrder('venue1', 'order1', 'OUT_OF_ITEMS')

    expect(r).toEqual({ outcome: 'ALREADY_DONE' })
    expect(api).not.toHaveBeenCalled()
    expect(cancelDeliveryOrder).not.toHaveBeenCalled()
  })

  it.each(['al leerlo', 'con la reserva en mano'])('🔴 ya avisado «listo» (%s) ⇒ NO se cancela y se dice por qué', async cuando => {
    ;(adapterFor as jest.Mock).mockReturnValue(uberAdapter)
    const listo = { readyReportedAt: new Date() }
    venta({ externalId: 'UBER_EATS:uuid-uber-1', ...(cuando === 'al leerlo' ? listo : {}) })
    canal('UBER_EATS', 'store-uber')
    if (cuando !== 'al leerlo') (prisma.order.findUnique as jest.Mock).mockResolvedValueOnce({ status: 'CONFIRMED', ...listo })

    expect(await denyDeliveryOrder('venue1', 'order1')).toEqual({
      outcome: 'PROVEEDOR_NO_CANCELA',
      mensaje: expect.stringContaining('ya se marcó listo'),
    })
    expect(api).not.toHaveBeenCalled()
    expect(cancelDeliveryOrder).not.toHaveBeenCalled()
  })

  it('🔴 lo aceptaron A MANO entre la lectura y la reserva ⇒ ni /deny ni /cancel: se dice y la persona decide', async () => {
    ;(adapterFor as jest.Mock).mockReturnValue(uberAdapter)
    venta({ externalId: 'UBER_EATS:uuid-uber-1', status: 'PENDING', providerAcceptedAt: null })
    canal('UBER_EATS', 'store-uber')
    ;(prisma.order.findUnique as jest.Mock).mockResolvedValueOnce({
      status: 'PENDING',
      readyReportedAt: null,
      providerAcceptedAt: new Date(),
    })

    expect(await denyDeliveryOrder('venue1', 'order1', 'OUT_OF_ITEMS')).toEqual({
      outcome: 'PROVEEDOR_NO_CANCELA',
      mensaje: expect.stringContaining('acaba de aceptar'),
    })
    expect(api).not.toHaveBeenCalled()
    expect(cancelDeliveryOrder).not.toHaveBeenCalled()
  })

  it('🔴 «No puedo» que llega cuando otra persona YA lo aceptó ⇒ no se cancela: esa pantalla nunca preguntó si cancelar', async () => {
    ;(adapterFor as jest.Mock).mockReturnValue(uberAdapter)
    venta({ externalId: 'UBER_EATS:uuid-uber-1', status: 'PENDING' })
    canal('UBER_EATS', 'store-uber')

    expect(await denyDeliveryOrder('venue1', 'order1', 'OUT_OF_ITEMS')).toEqual({
      outcome: 'PROVEEDOR_NO_CANCELA',
      mensaje: expect.stringContaining('acaba de aceptar'),
    })
    expect(api).not.toHaveBeenCalled()
    expect(cancelDeliveryOrder).not.toHaveBeenCalled()

    // «Cancelar pedido» sí lo pide con todas sus letras.
    expect(await denyDeliveryOrder('venue1', 'order1', 'OUT_OF_ITEMS', 'staff1', true)).toEqual({ outcome: 'CANCELLED' })
    expect(api.mock.calls[0][0]).toMatchObject({ path: '/v1/delivery/order/uuid-uber-1/cancel' })
  })

  it('🔴 aceptado A MANO en Rappi (la venta sigue PENDING) ⇒ también dice qué hacer, sin rechazo que Rappi no admite', async () => {
    venta({ status: 'PENDING' })

    expect(await denyDeliveryOrder('venue1', 'order1')).toEqual({ outcome: 'PROVEEDOR_NO_CANCELA', mensaje: TEXTO_RAPPI_SOPORTE })
    expect(mockRechazarPedidoRappi).not.toHaveBeenCalled()
    expect(cancelDeliveryOrder).not.toHaveBeenCalled()
  })

  describe('🔴 la cocina ya lo terminó y la venta se cerró sola (el «listo» a Uber falló: `readyReportedAt` sigue nulo)', () => {
    it.each([
      ['al leerlo', false],
      ['al leerlo', true],
      ['con la reserva en mano', true],
    ])('%s, pidiendo cancelar=%s ⇒ ya no se cancela ni se le avisa a Uber', async (cuando, cancelarAceptado) => {
      ;(adapterFor as jest.Mock).mockReturnValue(uberAdapter)
      venta({ externalId: 'UBER_EATS:uuid-uber-1', status: cuando === 'al leerlo' ? 'COMPLETED' : 'PENDING' })
      canal('UBER_EATS', 'store-uber')
      if (cuando !== 'al leerlo') {
        ;(prisma.order.findUnique as jest.Mock).mockResolvedValueOnce({
          status: 'COMPLETED',
          readyReportedAt: null,
          providerAcceptedAt: new Date(),
        })
      }

      expect(await denyDeliveryOrder('venue1', 'order1', 'OUT_OF_ITEMS', 'staff1', cancelarAceptado)).toEqual({
        outcome: 'PROVEEDOR_NO_CANCELA',
        mensaje: expect.stringContaining('ya se marcó listo'),
      })
      expect(api).not.toHaveBeenCalled()
      expect(cancelDeliveryOrder).not.toHaveBeenCalled()
    })
  })

  // Codex servidor r2 #1: la comanda se termina antes que la venta, que se cierra sola minutos después.
  it.each([
    ['todas las estaciones terminaron ⇒ ya no se cancela', ['COMPLETED', 'READY'], false],
    ['una estación sigue preparando ⇒ todavía se puede', ['COMPLETED', 'PREPARING'], true],
    ['sin comanda no hay cocina que lo haya terminado ⇒ se puede', [], true],
  ])('🔴 la venta sigue abierta y el «listo» a Uber falló: %s', async (_caso, comandas, seCancela) => {
    ;(adapterFor as jest.Mock).mockReturnValue(uberAdapter)
    venta({ externalId: 'UBER_EATS:uuid-uber-1', status: 'PENDING' })
    canal('UBER_EATS', 'store-uber')
    ;(prisma.order.findUnique as jest.Mock).mockResolvedValueOnce({
      status: 'PENDING',
      readyReportedAt: null,
      providerAcceptedAt: new Date(),
      kdsOrders: comandas.map(status => ({ status })),
    })

    const r = await denyDeliveryOrder('venue1', 'order1', 'OUT_OF_ITEMS', 'staff1', true)

    expect(r.outcome).toBe(seCancela ? 'CANCELLED' : 'PROVEEDOR_NO_CANCELA')
    expect(api).toHaveBeenCalledTimes(seCancela ? 1 : 0)
    expect(cancelDeliveryOrder).toHaveBeenCalledTimes(seCancela ? 1 : 0)
  })

  // Codex servidor r2 #2: el barrido se llevó la reserva mientras se guardaba.
  it.each([
    ['Uber dijo que sí y quedó cancelada ⇒ se dice que se canceló', 200, { outcome: 'CANCELLED' }],
    ['Uber dijo que no ⇒ no se afirma nada', 400, { outcome: 'FAILED', error: 'RESULTADO_TARDIO' }],
  ])('se perdió la reserva a media cancelación: %s', async (_caso, status, esperado) => {
    ;(adapterFor as jest.Mock).mockReturnValue(uberAdapter)
    venta({ externalId: 'UBER_EATS:uuid-uber-1' })
    canal('UBER_EATS', 'store-uber')
    api.mockResolvedValue({ status, json: {}, text: '{}' })
    ;(soltarReserva as jest.Mock).mockResolvedValueOnce(false)

    expect(await denyDeliveryOrder('venue1', 'order1', 'OUT_OF_ITEMS')).toEqual(esperado)
  })

  it.each([
    ['ya avisado «listo»', { readyReportedAt: new Date() }],
    ['con la venta ya cerrada', { status: 'COMPLETED' }],
    ['cerrada y sin la marca de aceptado', { status: 'COMPLETED', providerAcceptedAt: null }],
  ])('🔴 Rappi %s ⇒ sigue diciendo DÓNDE se cancela en Rappi, no el texto genérico', async (_caso, campos) => {
    venta({ ...campos, posRawData: sandbox(AVISO_PICKUP) })

    expect(await denyDeliveryOrder('venue1', 'order1')).toEqual({ outcome: 'PROVEEDOR_NO_CANCELA', mensaje: TEXTO_RAPPI_ALIADOS })
    expect(mockRechazarPedidoRappi).not.toHaveBeenCalled()
    expect(cancelDeliveryOrder).not.toHaveBeenCalled()
  })

  it('Uber que rechaza la cancelación ⇒ FAILED y NO se cancela en Avoqado (como hoy)', async () => {
    ;(adapterFor as jest.Mock).mockReturnValue(uberAdapter)
    venta({ externalId: 'UBER_EATS:uuid-uber-1' })
    canal('UBER_EATS', 'store-uber')
    api.mockResolvedValue({ status: 400, json: {}, text: '{"message":"no"}' })

    const r = await denyDeliveryOrder('venue1', 'order1', 'OUT_OF_ITEMS')

    expect(r).toEqual({ outcome: 'FAILED', error: 'HTTP 400' })
    expect(cancelDeliveryOrder).not.toHaveBeenCalled()
  })
})

describe('REGRESIÓN — lo que no cambia', () => {
  it('un pedido de Rappi TODAVÍA NO aceptado se rechaza en Rappi y después en Avoqado (DENIED)', async () => {
    venta({ status: 'PENDING', providerAcceptedAt: null })

    const r = await denyDeliveryOrder('venue1', 'order1', 'OUT_OF_ITEMS', 'staff1')

    expect(r).toEqual({ outcome: 'DENIED' })
    // Un rechazo antes de aceptar no necesita el crudo: no se lee.
    for (const [args] of (prisma.order.findFirst as jest.Mock).mock.calls) expect(args.select).not.toHaveProperty('posRawData')
    expect(mockRechazarPedidoRappi).toHaveBeenCalledWith('722609056', '900175625', 'OUT_OF_ITEMS')
    expect(cancelDeliveryOrder).toHaveBeenCalledWith('722609056', 'RAPPI', 'rechazado por el negocio: OUT_OF_ITEMS', 'staff1')
  })

  it('un pedido ya cancelado ⇒ ALREADY_DONE, sin hablarle a nadie', async () => {
    venta({ status: 'CANCELLED' })

    const r = await denyDeliveryOrder('venue1', 'order1')

    expect(r).toEqual({ outcome: 'ALREADY_DONE' })
    expect(tomarReserva).not.toHaveBeenCalled()
    expect(cancelDeliveryOrder).not.toHaveBeenCalled()
  })

  it('una venta que no es de delivery ⇒ NOT_A_DELIVERY_ORDER', async () => {
    venta({ externalId: null })

    expect(await denyDeliveryOrder('venue1', 'order1')).toEqual({ outcome: 'NOT_A_DELIVERY_ORDER' })
    expect(cancelDeliveryOrder).not.toHaveBeenCalled()
  })

  it('tenant isolation: la venta se busca con el venueId de la llamada', async () => {
    await denyDeliveryOrder('venue-otro', 'order1')

    expect((prisma.order.findFirst as jest.Mock).mock.calls[0][0].where).toEqual({ id: 'order1', venueId: 'venue-otro' })
  })
})
