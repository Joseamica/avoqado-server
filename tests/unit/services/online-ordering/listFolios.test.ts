/**
 * Tienda híbrida T12: «Por pagar» y «Por entregar» (la lista de la caja). Forma de las consultas, paginación, `counts` exactos, el
 * orden de las sincronizaciones previas (R43) y el filtro de R16/R41/R42. El camino con dinero real va en la integración.
 */
import { Prisma } from '@prisma/client'
import { formatInTimeZone } from 'date-fns-tz'
import { prismaMock } from '@tests/__helpers__/setup'
import logger from '@/config/logger'

jest.mock('@/services/online-ordering/cancelledOrderSync', () => ({
  __esModule: true,
  ...jest.requireActual('@/services/online-ordering/cancelledOrderSync'),
  cerrarCanceladasReleyendo: jest.fn(async () => []),
}))
jest.mock('@/services/online-ordering/settings.service', () => ({ __esModule: true, getSettings: jest.fn() }))
jest.mock('@/services/online-ordering/notifications.service', () => ({
  __esModule: true,
  notifyOrderEvent: jest.fn(async () => undefined),
}))
jest.mock('@/communication/sockets/managers/socketManager', () => ({ __esModule: true, socketManager: { broadcastToVenue: jest.fn() } }))

import { cerrarCanceladasReleyendo } from '@/services/online-ordering/cancelledOrderSync'
import { getSettings } from '@/services/online-ordering/settings.service'
import { listFolios } from '@/services/online-ordering/folios.service'
import { INBOX_PAGE_SIZE } from '@/services/online-ordering/constants'

const NOW = new Date('2026-11-06T18:30:00.000Z')
const PAGADO_A = new Date('2026-11-06T17:45:00.000Z')
const row = (n: number, o: { paymentStatus?: string; remaining?: string; status?: string } = {}) => ({
  id: `oo${String(n).padStart(3, '0')}`,
  status: o.status ?? 'PENDING_ACCEPTANCE',
  paymentMode: 'PAY_AT_PICKUP',
  rejectReason: null,
  requiresAcceptance: false,
  channel: 'QR',
  acceptDeadlineAt: NOW,
  estimatedReadyAt: null,
  printClaimedAt: null,
  printedAt: null,
  createdAt: new Date(NOW.getTime() + n * 1000),
  charge: null,
  order: {
    id: `ord${n}`,
    orderNumber: `F-${n}`,
    total: new Prisma.Decimal('186.00'),
    remainingBalance: new Prisma.Decimal(o.remaining ?? '186.00'),
    paymentStatus: o.paymentStatus ?? 'PENDING',
    customerName: 'María',
    customerPhone: null,
    specialRequests: null,
    items: [
      {
        productName: 'Flautas',
        productId: 'p1',
        product: null,
        quantity: 2,
        notes: null,
        unitPrice: new Prisma.Decimal('93.00'),
        total: new Prisma.Decimal('186.00'),
        modifiers: [],
      },
    ],
    payments: o.paymentStatus === 'PAID' ? [{ createdAt: PAGADO_A }] : [],
  },
})

/** Las páginas leen con `INBOX_SELECT` (trae los renglones de la cuenta); las sincronizaciones y las listas D661, no. */
const esLista = (a: any) => a.select?.order?.select?.items !== undefined
/** D661 (3B): las dos listas de la caja que no dependen de la página (pedidos con tarjeta de «Nadie»). */
const esTarjetas = (a: any) => a.where?.paymentMode === 'CARD_ONLINE' && a.where?.status === 'PENDING_ACCEPTANCE'
const esComandas = (a: any) => a.where?.printedAt === null
let POR_PAGAR: any[] = []
let POR_ENTREGAR: any[] = []
let TARJETAS: any[] = []
let COMANDAS: any[] = []
let CONTEOS = { toPay: 0, toDeliver: 0 }

beforeEach(() => {
  POR_PAGAR = []
  POR_ENTREGAR = []
  TARJETAS = []
  COMANDAS = []
  CONTEOS = { toPay: 0, toDeliver: 0 }
  ;(getSettings as jest.Mock).mockResolvedValue({ enabled: true, requiresAcceptance: false })
  ;(cerrarCanceladasReleyendo as jest.Mock).mockResolvedValue([])
  prismaMock.onlineOrderCharge.findFirst.mockReset()
  prismaMock.onlineOrderCharge.findFirst.mockResolvedValue(null)
  prismaMock.onlineOrder.findMany.mockImplementation((async (a: any) => {
    if (esTarjetas(a)) return TARJETAS
    if (esComandas(a)) return COMANDAS
    if (!esLista(a)) return []
    return a.where.status === 'PENDING_ACCEPTANCE' ? POR_PAGAR : POR_ENTREGAR
  }) as any)
  prismaMock.onlineOrder.count.mockImplementation((async (a: any) =>
    a.where.status === 'PENDING_ACCEPTANCE' ? CONTEOS.toPay : CONTEOS.toDeliver) as any)
})

// T18g: las páginas y los conteos se leen en UNA transacción de sólo lectura (el mock la ejecuta contra el mismo prismaMock).
beforeEach(() => {
  ;(prismaMock.$transaction as jest.Mock).mockImplementation(async (fn: any) => fn(prismaMock))
})

const listas = () => (prismaMock.onlineOrder.findMany.mock.calls as any[][]).map(c => c[0]).filter(esLista)

describe('listFolios', () => {
  it('D661 · Ruling 60: «Por entregar» dice la devolución real de cada pedido con la misma lectura de la página (ninguna consulta por renglón)', async () => {
    const conDevolucion = (n: number, status: string, resolvedMethod: string | null = null) => ({
      ...row(n, { status: 'ACCEPTED', paymentStatus: 'PAID', remaining: '0.00' }),
      paymentMode: 'CARD_ONLINE',
      charge: {
        status: 'CAPTURED',
        amount: new Prisma.Decimal('186.00'),
        capturedAmount: new Prisma.Decimal('186.00'),
        authorizedAt: NOW,
        capturedAt: NOW,
        cardRefunds: [{ status, reversal: status === 'RESOLVED' || status === 'REVERSED' ? { resolvedMethod } : null }],
      },
    })
    POR_ENTREGAR = [
      conDevolucion(1, 'PENDING'),
      conDevolucion(2, 'RECORDED'),
      conDevolucion(3, 'REVERSED'),
      conDevolucion(4, 'RESOLVED', 'BANK_TRANSFER'),
      row(5, { status: 'ACCEPTED', paymentStatus: 'PAID', remaining: '0.00' }),
    ]
    CONTEOS = { toPay: 0, toDeliver: 5 }
    prismaMock.onlineOrderCardRefund.findMany.mockClear()
    const r = await listFolios({ venueId: 'v1', section: 'toDeliver', now: NOW })
    expect(r.toDeliver.map(o => [o.orderNumber, o.refund])).toEqual([
      ['F-1', { status: 'PENDING', medio: 'TARJETA' }],
      ['F-2', { status: 'DONE', medio: 'TARJETA' }],
      ['F-3', { status: 'REVERSED', medio: 'TARJETA' }],
      ['F-4', { status: 'DONE', medio: 'TRANSFERENCIA' }],
      ['F-5', null],
    ])
    expect(prismaMock.onlineOrderCardRefund.findMany).not.toHaveBeenCalled()
  })

  it('sin section trae la primera página de las dos, del más viejo al más nuevo, con remaining y counts exactos', async () => {
    POR_PAGAR = [row(1), row(2, { paymentStatus: 'PARTIAL', remaining: '66.00' })]
    POR_ENTREGAR = [row(3, { status: 'ACCEPTED', paymentStatus: 'PAID', remaining: '0.00' })]
    CONTEOS = { toPay: 2, toDeliver: 1 }
    const r = await listFolios({ venueId: 'v1', now: NOW })
    expect(r).toMatchObject({
      serverTime: NOW.toISOString(),
      enabled: true,
      requiresAcceptance: false,
      showTile: true,
      pollSeconds: 30,
      counts: { toPay: 2, toDeliver: 1 },
      nextCursors: { toPay: null, toDeliver: null },
    })
    expect(r.toPay.map(o => [o.orderNumber, o.remaining])).toEqual([
      ['F-1', 186],
      ['F-2', 66],
    ])
    expect(r.toDeliver.map(o => o.orderNumber)).toEqual(['F-3'])
    for (const q of listas()) {
      expect(q.orderBy).toEqual([{ createdAt: 'asc' }, { id: 'asc' }])
      expect(q.take).toBe(INBOX_PAGE_SIZE + 1)
    }
  })

  it('T18b: cada folio trae paidAt (hora del cobro que lo saldó, null si no está pagado) en la MISMA lectura, sin consultas por folio', async () => {
    POR_PAGAR = [row(1)]
    POR_ENTREGAR = [row(3, { status: 'ACCEPTED', paymentStatus: 'PAID', remaining: '0.00' })]
    const r = await listFolios({ venueId: 'v1', now: NOW })
    expect(r.toPay[0].items[0]).toMatchObject({ unitPrice: 93, total: 186 })
    expect(r.toPay[0].paidAt).toBeNull()
    expect(r.toDeliver[0].paidAt).toBe(PAGADO_A.toISOString())
    const lista = listas()[0]
    expect(lista.select.order.select.payments).toMatchObject({
      // un reembolso posterior NO es la hora de pago: sólo cobros (no REFUND)
      // type es nullable: un cobro con type NULL cuenta (como en orderBalance)
      where: { status: 'COMPLETED', OR: [{ type: null }, { type: { not: 'REFUND' } }] },
      orderBy: { createdAt: 'desc' },
      take: 5, // D10: los cobros que deciden la hora (`MAX_COBROS_DE_LA_HORA`)
    })
    expect(prismaMock.payment.findMany).not.toHaveBeenCalled()
  })

  it('D10: un folio que la caja cobró SIN RED dice la hora del aparato (00:26 en CDMX), no la de cuando subió el cobro (00:29)', async () => {
    // WP75J (11-nov): pedido 23:57, cobrado sin red 00:26:36, el cobro sube 00:29:40 (hora de la Ciudad de México).
    const pedido = new Date('2026-11-11T05:57:00.000Z')
    const enElAparato = new Date('2026-11-11T06:26:36.724Z')
    const llegada = new Date('2026-11-11T06:29:40.000Z')
    const pagado = (n: number, loyaltySaleAt: Date | null) => {
      const r = row(n, { status: 'ACCEPTED', paymentStatus: 'PAID', remaining: '0.00' })
      return { ...r, createdAt: pedido, order: { ...r.order, loyaltySaleAt, payments: [{ createdAt: llegada }] } }
    }
    POR_ENTREGAR = [
      pagado(1, enElAparato),
      pagado(2, null), // con red, TPV o tarjeta: la llegada, como hoy
      pagado(3, new Date('2026-11-11T05:00:00.000Z')), // reloj del aparato sin hora (antes del folio): la llegada
    ]
    const r = await listFolios({ venueId: 'v1', now: NOW })

    expect(r.toDeliver.map(o => o.paidAt)).toEqual([enElAparato.toISOString(), llegada.toISOString(), llegada.toISOString()])
    expect(formatInTimeZone(r.toDeliver[0].paidAt!, 'America/Mexico_City', 'HH:mm')).toBe('00:26')
    // En la MISMA lectura de la lista.
    expect(listas()[0].select.order.select).toMatchObject({ loyaltySaleAt: true })
  })

  it('D10 (Codex r2): sólo se le cree a la hora del aparato si desde ella sólo UN cobro nació o cambió (el que saldó), como la regla C', async () => {
    const pedido = new Date('2026-11-11T05:57:00.000Z')
    const enElAparato = new Date('2026-11-11T06:10:00.000Z') // la caja A cobra su mitad sin red
    const a = new Date('2026-11-11T06:30:00.000Z') // y sube al último, saldando
    const conCobros = (n: number, payments: Array<{ createdAt: Date; updatedAt: Date }>) => {
      const r = row(n, { status: 'ACCEPTED', paymentStatus: 'PAID', remaining: '0.00' })
      return { ...r, createdAt: pedido, order: { ...r.order, loyaltySaleAt: enElAparato, payments } }
    }
    const cobro = (createdAt: Date, updatedAt = createdAt) => ({ createdAt, updatedAt })
    POR_ENTREGAR = [
      // B cobró la otra mitad a las 06:20 y subió antes: la cuenta quedó pagada después de las 06:10 ⇒ la llegada, como hoy.
      conCobros(1, [cobro(a), cobro(new Date('2026-11-11T06:20:00.000Z'))]),
      // Un cripto que nació antes y se confirmó a las 06:25 ⇒ lo mismo.
      conCobros(2, [cobro(a), cobro(new Date('2026-11-11T06:00:00.000Z'), new Date('2026-11-11T06:25:00.000Z'))]),
      // Un abono con red ANTES de la hora del aparato ⇒ la del aparato.
      conCobros(3, [cobro(a), cobro(new Date('2026-11-11T06:00:00.000Z'))]),
      // 5 cobros (el tope de la lectura): no se sabe si hay más ⇒ la llegada.
      conCobros(4, [cobro(a), ...Array.from({ length: 4 }, () => cobro(new Date('2026-11-11T06:00:00.000Z')))]),
    ]
    const r = await listFolios({ venueId: 'v1', now: NOW })
    expect(r.toDeliver.map(o => o.paidAt)).toEqual([a, a, enElAparato, a].map(d => d.toISOString()))
    expect(listas()[0].select.order.select.payments.select).toEqual({ createdAt: true, updatedAt: true })
  })

  it('T18g: páginas y conteos salen de UNA transacción RepeatableRead con tiempos acotados, y las 4 lecturas van por el `tx` (ninguna por el prisma global)', async () => {
    POR_PAGAR = [row(1)]
    CONTEOS = { toPay: 1, toDeliver: 0 }
    // un `tx` DISTINTO del prismaMock global: si una lectura se escapa al `prisma`, se ve en el global
    const tx = {
      onlineOrder: {
        findMany: jest.fn(async (a: any) =>
          esTarjetas(a) || esComandas(a) ? [] : a.where.status === 'PENDING_ACCEPTANCE' ? POR_PAGAR : POR_ENTREGAR,
        ),
        count: jest.fn(async (a: any) => (a.where.status === 'PENDING_ACCEPTANCE' ? CONTEOS.toPay : CONTEOS.toDeliver)),
      },
    }
    ;(prismaMock.$transaction as jest.Mock).mockImplementation(async (fn: any) => fn(tx))
    prismaMock.$transaction.mockClear()
    prismaMock.onlineOrder.findMany.mockClear()
    prismaMock.onlineOrder.count.mockClear()
    const r = await listFolios({ venueId: 'v1', now: NOW })
    expect(r.toPay).toHaveLength(1)
    expect(r.counts).toEqual({ toPay: 1, toDeliver: 0 })
    expect(prismaMock.$transaction).toHaveBeenCalledTimes(1)
    const opts = (prismaMock.$transaction.mock.calls[0] as any[])[1]
    expect(opts).toMatchObject({ isolationLevel: 'RepeatableRead' })
    expect(opts.timeout).toBeGreaterThan(0)
    expect(opts.maxWait).toBeGreaterThan(0)
    // las 2 páginas, los 2 conteos y (D661, 3B) las 2 listas de la caja que no dependen de la página, TODOS en el tx
    expect(tx.onlineOrder.findMany).toHaveBeenCalledTimes(4)
    expect(tx.onlineOrder.count).toHaveBeenCalledTimes(2)
    // y NINGUNA lista ni conteo por el prisma global (las sincronizaciones previas no usan `select: INBOX_SELECT` ni `count`)
    expect(listas()).toHaveLength(0)
    expect(prismaMock.onlineOrder.count).not.toHaveBeenCalled()
  })

  it('T18g: showTile es true con una lista no vacía aunque los conteos digan 0 (un folio que nació entre lecturas)', async () => {
    ;(getSettings as jest.Mock).mockResolvedValue({ enabled: true, requiresAcceptance: true })
    POR_PAGAR = [row(1)]
    CONTEOS = { toPay: 0, toDeliver: 0 }
    const r = await listFolios({ venueId: 'v1', now: NOW })
    expect(r.toPay).toHaveLength(1)
    expect(r).toMatchObject({ showTile: true, pollSeconds: 30 })
  })

  it('T18i: «Por entregar» es pagado y no entregado: la consulta y el conteo piden ACCEPTED y READY, y cada folio trae su status', async () => {
    POR_ENTREGAR = [row(3, { status: 'ACCEPTED', paymentStatus: 'PAID' }), row(4, { status: 'READY', paymentStatus: 'PAID' })]
    CONTEOS = { toPay: 0, toDeliver: 2 }
    const r = await listFolios({ venueId: 'v1', now: NOW })
    expect(r.toDeliver.map(o => [o.orderNumber, o.status])).toEqual([
      ['F-3', 'ACCEPTED'],
      ['F-4', 'READY'],
    ])
    expect(r.counts.toDeliver).toBe(2)
    const entregar = listas().find(q => q.where.status !== 'PENDING_ACCEPTANCE')
    expect(entregar.where).toEqual({ venueId: 'v1', requiresAcceptance: false, status: { in: ['ACCEPTED', 'READY'] } })
    const cuenta = (prismaMock.onlineOrder.count.mock.calls as any[][]).map(c => c[0]).find(q => q.where.status !== 'PENDING_ACCEPTANCE')
    expect(cuenta.where).toEqual(entregar.where) // el conteo sigue a la lista
    expect(entregar.take).toBe(INBOX_PAGE_SIZE + 1)
  })

  it('un folio con abono (PARTIAL) sale en toPay con su remaining y cuenta en counts.toPay; uno cuya cuenta se canceló no sale', async () => {
    await listFolios({ venueId: 'v1', now: NOW })
    const pagar = listas().find(q => q.where.status === 'PENDING_ACCEPTANCE')
    expect(pagar.where).toEqual({
      venueId: 'v1',
      status: 'PENDING_ACCEPTANCE',
      requiresAcceptance: false,
      // D661 (3B): un apartado con tarjeta se ABRE, no se cobra en caja: nunca sale en «Por pagar» ni en su conteo.
      paymentMode: { not: 'CARD_ONLINE' },
      order: { status: { notIn: ['CANCELLED', 'DELETED'] }, paymentStatus: { notIn: ['PAID', 'REFUNDED'] } },
    })
    // PARTIAL no está excluido (R41) y el número cuenta con el MISMO filtro que la lista (R42)
    const cuenta = (prismaMock.onlineOrder.count.mock.calls as any[][]).map(c => c[0]).find(q => q.where.status === 'PENDING_ACCEPTANCE')
    expect(cuenta.where).toEqual(pagar.where)
  })

  it('con 101 por entregar, la primera página trae 100, counts.toDeliver = 101 y un nextCursors.toDeliver que lleva al 101 sin tocar toPay', async () => {
    POR_ENTREGAR = Array.from({ length: 101 }, (_, i) => row(i + 1, { status: 'ACCEPTED', paymentStatus: 'PAID' }))
    CONTEOS = { toPay: 0, toDeliver: 101 }
    const p1 = await listFolios({ venueId: 'v1', now: NOW })
    expect(p1.toDeliver).toHaveLength(100)
    expect(p1.counts.toDeliver).toBe(101)
    expect(p1.nextCursors.toDeliver).toBe(`${POR_ENTREGAR[99].createdAt.toISOString()}_oo100`)
    expect(p1.nextCursors.toPay).toBeNull()

    prismaMock.onlineOrder.findMany.mockClear()
    POR_ENTREGAR = [row(101, { status: 'ACCEPTED', paymentStatus: 'PAID' })]
    const p2 = await listFolios({ venueId: 'v1', section: 'toDeliver', cursor: p1.nextCursors.toDeliver!, now: NOW })
    expect(p2.toDeliver.map(o => o.orderNumber)).toEqual(['F-101'])
    expect(p2.toPay).toEqual([])
    expect(p2.nextCursors).toEqual({ toPay: null, toDeliver: null })
    expect(p2.counts.toDeliver).toBe(101)
    const q = listas()
    expect(q).toHaveLength(1) // toPay no se lee
    const d = new Date(POR_ENTREGAR[0].createdAt.getTime() - 1000)
    expect(q[0].where.OR).toEqual([{ createdAt: { gt: d } }, { createdAt: d, id: { gt: 'oo100' } }])
  })

  it('un cursor mal formado da 400', async () => {
    await expect(listFolios({ venueId: 'v1', section: 'toPay', cursor: 'basura', now: NOW })).rejects.toMatchObject({ statusCode: 400 })
  })

  it('m4: un cursor sin section da 400 en el servicio, no se ignora', async () => {
    await expect(listFolios({ venueId: 'v1', cursor: `${NOW.toISOString()}_oo001`, now: NOW })).rejects.toMatchObject({ statusCode: 400 })
  })

  it('con la tienda apagada y sin folios vivos: showTile false y pollSeconds 600', async () => {
    ;(getSettings as jest.Mock).mockResolvedValue({ enabled: false, requiresAcceptance: false })
    const r = await listFolios({ venueId: 'v1', now: NOW })
    expect(r).toMatchObject({ showTile: false, pollSeconds: 600 })
  })

  it('cambiar a «Mi equipo» con folios vivos: showTile sigue true mientras haya', async () => {
    ;(getSettings as jest.Mock).mockResolvedValue({ enabled: true, requiresAcceptance: true })
    CONTEOS = { toPay: 1, toDeliver: 0 }
    expect(await listFolios({ venueId: 'v1', now: NOW })).toMatchObject({ showTile: true, pollSeconds: 30, requiresAcceptance: true })
    CONTEOS = { toPay: 0, toDeliver: 0 }
    expect(await listFolios({ venueId: 'v1', now: NOW })).toMatchObject({ showTile: false, pollSeconds: 600 })
  })

  it('R43: antes de leer corre cerrarCanceladasReleyendo y las sincronizaciones de pagados; si una falla, avisa y sigue', async () => {
    ;(cerrarCanceladasReleyendo as jest.Mock).mockRejectedValue(new Error('boom'))
    const warn = jest.spyOn(logger, 'warn').mockImplementation((() => logger) as any)
    POR_PAGAR = [row(1)]
    CONTEOS = { toPay: 1, toDeliver: 0 }
    const r = await listFolios({ venueId: 'v1', now: NOW })
    expect(r.toPay).toHaveLength(1)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('antes de la lista de folios'), expect.objectContaining({ venueId: 'v1' }))
    const calls = (prismaMock.onlineOrder.findMany.mock.calls as any[][]).map(c => c[0])
    const primeraLista = calls.findIndex(esLista)
    const sincPagados = calls.findIndex(a => !esLista(a) && a.where.status === 'PENDING_ACCEPTANCE')
    const sincCerrados = calls.findIndex(a => !esLista(a) && a.where.status?.in)
    expect(sincPagados).toBeGreaterThanOrEqual(0)
    expect(sincPagados).toBeLessThan(sincCerrados)
    expect(sincCerrados).toBeLessThan(primeraLista)
    warn.mockRestore()
  })

  it('R52: sin `now` (las rutas), lo que las sincronizaciones escriben bajo el candado lleva la hora de la escritura, no la de la petición', async () => {
    const PETICION = new Date('2026-11-06T09:59:50.000Z') // 03:59:50 en México
    const BAJO_CANDADO = new Date('2026-11-06T10:00:05.000Z') // 04:00:05: ya es el día nuevo del negocio
    jest.useFakeTimers({ now: PETICION, doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'setInterval', 'queueMicrotask'] })
    try {
      ;(prismaMock.$transaction as jest.Mock).mockImplementation(async (fn: any) => fn(prismaMock))
      ;(prismaMock.$queryRaw as jest.Mock).mockImplementation(async (_sql: unknown, orderId: string) => {
        jest.setSystemTime(BAJO_CANDADO) // la espera del candado de la orden cruzó las 04:00
        return [{ id: orderId }]
      })
      prismaMock.onlineOrder.updateMany.mockResolvedValue({ count: 1 })
      // S9: el paso que revive relee el folio bajo el candado de la orden antes de su CAS.
      prismaMock.onlineOrder.findFirst.mockResolvedValue({ id: 'oo-A', status: 'EXPIRED' } as any)
      const listasYConteos = prismaMock.onlineOrder.findMany.getMockImplementation()!
      prismaMock.onlineOrder.findMany.mockImplementation((async (a: any) =>
        !esLista(a) && a.where.status?.in
          ? [{ id: 'oo-A', orderId: 'ord-A', venueId: 'v1', status: 'EXPIRED', order: { orderNumber: 'F-A' } }] // un folio cerrado ya saldado
          : listasYConteos(a)) as any)

      const r = await listFolios({ venueId: 'v1' })

      expect((prismaMock.onlineOrder.updateMany.mock.calls[0][0] as any).data).toEqual({ status: 'ACCEPTED', acceptedAt: BAJO_CANDADO })
      expect(r.serverTime).toBe(BAJO_CANDADO.toISOString()) // la respuesta lleva la hora de después de sincronizar
      // R2 (simulada aquí) recibe el reloj, no la hora de la petición.
      const relojR2 = (cerrarCanceladasReleyendo as jest.Mock).mock.calls[0][1]
      expect(typeof relojR2).toBe('function')
      expect(relojR2()).toEqual(BAJO_CANDADO)
    } finally {
      jest.useRealTimers()
    }
  })
})

describe('Shake al salir (hz:a5bfc2b4:D1): quien pide `salidas` ve en «Por entregar» también al que espera su hora', () => {
  it('🔴 la segunda página lleva el filtro completo Y el cursor; el que espera sin ser de una salida (tarjeta en línea) no entra', async () => {
    await listFolios({ venueId: 'v1', salidas: true, section: 'toDeliver', cursor: `${NOW.toISOString()}_oo100`, now: NOW })
    expect(listas().map(q => q.where)).toEqual([
      {
        venueId: 'v1',
        requiresAcceptance: false,
        status: { in: ['ACCEPTED', 'READY', 'AWAITING_ARRIVAL'] },
        NOT: { status: 'AWAITING_ARRIVAL', salidaDeReservaId: null },
        OR: [{ createdAt: { gt: NOW } }, { createdAt: NOW, id: { gt: 'oo100' } }],
      },
    ])
  })

  it('counts.enEspera dice cuántos de «Por entregar» esperan; sin `salidas` no viene y no se cuenta', async () => {
    const DE: Record<string, number> = { PENDING_ACCEPTANCE: 1, AWAITING_ARRIVAL: 2 }
    prismaMock.onlineOrder.count.mockImplementation((async (a: any) => DE[a.where.status] ?? 5) as any)
    const cuentas = () => (prismaMock.onlineOrder.count.mock.calls as any[][]).map(c => c[0].where)
    expect((await listFolios({ venueId: 'v1', now: NOW })).counts).toEqual({ toPay: 1, toDeliver: 5 })
    expect(cuentas()).toHaveLength(2)

    prismaMock.onlineOrder.count.mockClear()
    expect((await listFolios({ venueId: 'v1', salidas: true, now: NOW })).counts).toEqual({ toPay: 1, toDeliver: 5, enEspera: 2 })
    const [, porEntregar, esperan] = cuentas()
    expect(esperan).toEqual({ ...porEntregar, status: 'AWAITING_ARRIVAL' })
  })
})

describe('D661 (3B): lo que lee la caja — tarjetasPorAbrir, comandasPorImprimir y pollSeconds', () => {
  const apartado = (n: number, cargo: 'AUTHORIZED' | 'CAPTURING', o: { customerName?: string | null; total?: string } = {}) => ({
    orderId: `ord${n}`,
    createdAt: new Date(NOW.getTime() + n * 1000),
    charge: { status: cargo },
    order: {
      orderNumber: `T-${n}`,
      customerName: o.customerName === undefined ? 'Ana N.' : o.customerName,
      total: new Prisma.Decimal(o.total ?? '250.50'),
    },
  })
  const consulta = (es: (a: any) => boolean) => (prismaMock.onlineOrder.findMany.mock.calls as any[][]).map(c => c[0]).find(es)

  it('tarjetasPorAbrir: los apartados de «Nadie» con el cargo AUTHORIZED o CAPTURING, con su forma, del más viejo al más nuevo y con tope 50; cobrando = CAPTURING', async () => {
    TARJETAS = [apartado(1, 'AUTHORIZED'), apartado(2, 'CAPTURING', { customerName: null, total: '99.90' })]
    const r = await listFolios({ venueId: 'v1', now: NOW })
    // Ruling 13: el total en PESOS, como el resto de la respuesta (con centavos: 250.50, nunca 25050); sin `totalCents`.
    expect(r.tarjetasPorAbrir).toEqual([
      {
        orderId: 'ord1',
        orderNumber: 'T-1',
        customerName: 'Ana N.',
        total: 250.5,
        createdAt: TARJETAS[0].createdAt.toISOString(),
        cobrando: false,
      },
      {
        orderId: 'ord2',
        orderNumber: 'T-2',
        customerName: '',
        total: 99.9,
        createdAt: TARJETAS[1].createdAt.toISOString(),
        cobrando: true,
      },
    ])
    for (const t of r.tarjetasPorAbrir) expect(t).not.toHaveProperty('totalCents')
    // Mismo tipo y formato que los montos de los folios de esta MISMA respuesta (número en pesos, dos decimales).
    POR_PAGAR = [row(9, { remaining: '250.50' })]
    const misma = await listFolios({ venueId: 'v1', now: NOW })
    expect(misma.tarjetasPorAbrir[0].total).toBe(misma.toPay[0].remaining)
    const q = consulta(esTarjetas)
    expect(q.where).toEqual({
      venueId: 'v1',
      status: 'PENDING_ACCEPTANCE',
      requiresAcceptance: false,
      paymentMode: 'CARD_ONLINE',
      // D661 (B4): uno apartado sólo mientras su plazo no pasa; el que una caja está cobrando, hasta su desenlace.
      OR: [{ acceptDeadlineAt: { gt: NOW }, charge: { is: { status: 'AUTHORIZED' } } }, { charge: { is: { status: 'CAPTURING' } } }],
    })
    expect(q.orderBy).toEqual([{ createdAt: 'asc' }, { id: 'asc' }])
    expect(q.take).toBe(50)
    // Independiente de la página: también al seguir «Por entregar» con su cursor.
    prismaMock.onlineOrder.findMany.mockClear()
    await listFolios({ venueId: 'v1', section: 'toDeliver', cursor: `${NOW.toISOString()}_oo001`, now: NOW })
    expect(consulta(esTarjetas)).toBeDefined()
  })

  it('comandasPorImprimir: pedidos de «Nadie» ya cobrados con tarjeta o en $0 (hz:a5bfc2b4:D1) con la comanda pendiente (también COMPLETED por el cierre del día), sin devolución, con tope 50; sólo lo que la caja necesita para leerlo e imprimirlo', async () => {
    COMANDAS = [{ orderId: 'ord7', order: { orderNumber: 'T-7' } }]
    const r = await listFolios({ venueId: 'v1', now: NOW })
    expect(r.comandasPorImprimir).toEqual([{ orderId: 'ord7', orderNumber: 'T-7' }])
    const q = consulta(esComandas)
    expect(q.where).toMatchObject({
      venueId: 'v1',
      printedAt: null,
      refundRequestedAt: null,
      refundedAt: null,
      // D661 (ronda codex-r3): 48 h: un pedido nacido justo después de un corte pide papel hasta ~26 h (el corte siguiente + 2 h).
      // hz:be9ff982:D1: el que esperó a que ella llegara (48 h a lo más) las cuenta desde que llegó; el piso de 96 h es para el índice.
      createdAt: { gte: new Date(NOW.getTime() - 96 * 3_600_000) },
      OR: [
        { arrivedAt: { gte: new Date(NOW.getTime() - 48 * 3_600_000) } },
        { arrivedAt: null, createdAt: { gte: new Date(NOW.getTime() - 48 * 3_600_000) } },
      ],
    })
    expect(q.where.AND).toEqual([
      {
        OR: [
          { status: { in: ['ACCEPTED', 'READY'] } },
          // D661 (B2, Ruling 31): un «No lo recogió» sólo durante las 2 h que siguen al corte.
          {
            status: { in: ['COMPLETED'] },
            paymentMode: 'CARD_ONLINE',
            requiresAcceptance: false,
            notPickedUpAt: { gte: new Date(NOW.getTime() - 2 * 3_600_000) },
          },
        ],
      },
      { OR: [{ printClaimedAt: null }, { printClaimedAt: { lt: new Date(NOW.getTime() - 90_000) } }] },
      { requiresAcceptance: false, OR: [{ paymentMode: 'CARD_ONLINE' }, { salidaDeReservaId: null, order: { total: 0 } }] },
    ])
    expect(q.orderBy).toEqual([{ createdAt: 'asc' }, { id: 'asc' }])
    expect(q.take).toBe(50)
    expect(q.select).toEqual({ orderId: true, order: { select: { orderNumber: true } } })
  })

  it('con algo por abrir, la sección se ve y la caja sondea cada 30 s aunque la tienda esté apagada o en «Mi equipo»', async () => {
    TARJETAS = [apartado(1, 'AUTHORIZED')]
    for (const ajustes of [
      { enabled: false, requiresAcceptance: false },
      { enabled: true, requiresAcceptance: true },
    ]) {
      ;(getSettings as jest.Mock).mockResolvedValue(ajustes)
      expect(await listFolios({ venueId: 'v1', now: NOW })).toMatchObject({ showTile: true, pollSeconds: 30 })
    }
  })

  it('un borrador de «Nadie» todavía sin resolver deja el sondeo en 30 s (sin encender la sección); sin nada vivo vuelve a 600', async () => {
    ;(getSettings as jest.Mock).mockResolvedValue({ enabled: false, requiresAcceptance: true })
    prismaMock.onlineOrderCharge.findFirst.mockResolvedValueOnce({ id: 'ch1' } as any)
    expect(await listFolios({ venueId: 'v1', now: NOW })).toMatchObject({ showTile: false, pollSeconds: 30 })
    expect(prismaMock.onlineOrderCharge.findFirst).toHaveBeenCalledWith({
      // D661 (A6): sin los cobrados fuera de Avoqado (siguen PENDING_AUTH a propósito y ya no dejan la caja en 30 s).
      where: {
        venueId: 'v1',
        status: 'PENDING_AUTH',
        customerPhone: '',
        OR: [{ lastError: null }, { lastError: { not: 'CAPTURED_OUTSIDE' } }],
      },
      select: { id: true },
    })
    expect(await listFolios({ venueId: 'v1', now: NOW })).toMatchObject({ showTile: false, pollSeconds: 600 })
  })

  it('con la tienda encendida en «Nadie» ya es 30 s: ni se busca el borrador (una consulta menos en cada sondeo)', async () => {
    expect(await listFolios({ venueId: 'v1', now: NOW })).toMatchObject({ showTile: true, pollSeconds: 30 })
    expect(prismaMock.onlineOrderCharge.findFirst).not.toHaveBeenCalled()
  })
})

describe('S14: «Por pagar» y «Por entregar» dicen de qué clienta es cada folio y qué beneficios trae (P2-3)', () => {
  const conPremio = (r: ReturnType<typeof row>, customer: Record<string, unknown> | null) => ({
    ...r,
    order: {
      ...r.order,
      customer,
      orderDiscounts: customer ? [{ name: 'Premio', amount: new Prisma.Decimal('45.00'), isComp: false, compReason: null }] : [],
      _count: { orderDiscounts: customer ? 1 : 0 },
    },
  })

  it('un folio con premio trae cliente y beneficios en toPay y toDeliver', async () => {
    const ana = { id: 'cus-ana', firstName: 'Ana', lastName: 'López', phone: '+525511112222', email: 'ana@correo.test' }
    POR_PAGAR = [conPremio(row(1), ana)]
    POR_ENTREGAR = [conPremio(row(2, { status: 'ACCEPTED', paymentStatus: 'PAID', remaining: '0.00' }), ana)]
    CONTEOS = { toPay: 1, toDeliver: 1 }
    const r = await listFolios({ venueId: 'v1', now: NOW })
    for (const o of [r.toPay[0], r.toDeliver[0]]) {
      expect(o.cliente).toEqual({ id: 'cus-ana', nombre: 'Ana L.' })
      expect(o).toMatchObject({ beneficios: [{ nombre: 'Premio', monto: 45 }], beneficiosTotal: 1 })
    }
    expect(JSON.stringify(r)).not.toMatch(/5511112222|ana@correo\.test|López/)
  })

  it('Codex r1 #1: la clienta ligada desde la TPV (primario, sin `customerId`) sale en toPay y toDeliver', async () => {
    const carla = { id: 'cus-carla', firstName: 'Carla', lastName: 'Soto' }
    const ligada = (r: ReturnType<typeof row>) => ({
      ...conPremio(r, null),
      order: { ...conPremio(r, null).order, orderCustomers: [{ customer: carla }] },
    })
    POR_PAGAR = [ligada(row(1))]
    POR_ENTREGAR = [ligada(row(2, { status: 'ACCEPTED', paymentStatus: 'PAID', remaining: '0.00' }))]
    CONTEOS = { toPay: 1, toDeliver: 1 }
    const r = await listFolios({ venueId: 'v1', now: NOW })
    for (const o of [r.toPay[0], r.toDeliver[0]]) expect(o.cliente).toEqual({ id: 'cus-carla', nombre: 'Carla S.' })
  })

  it('sin cliente ⇒ cliente null', async () => {
    POR_PAGAR = [conPremio(row(1), null)]
    CONTEOS = { toPay: 1, toDeliver: 0 }
    const r = await listFolios({ venueId: 'v1', section: 'toPay', now: NOW })
    expect(r.toPay[0].cliente).toBeNull()
    expect(r.toPay[0]).toMatchObject({ beneficios: [], beneficiosTotal: 0 })
  })
})

/**
 * Pedir sin caja prendida (6b, spec §3.6): la sección «al llegar» de la caja nueva y del panel. Sólo con la opción `alLlegar` (el
 * controlador la pasa con `x-online-orders-al-llegar: 1` o desde el panel); sin ella, ni una lectura más ni un campo más.
 */
describe('listFolios · sección al llegar (6b)', () => {
  const DOS_HORAS = 2 * 3_600_000
  const guardadoRow = (n: number, o: { status?: string; valeHasta?: Date; nombre?: string } = {}) => ({
    id: `g${String(n).padStart(3, '0')}`,
    folio: `G-${n}`,
    status: o.status ?? 'GUARDADO',
    total: new Prisma.Decimal('200.00'),
    valeHasta: o.valeHasta ?? new Date(NOW.getTime() + 3_600_000),
    abrimos: null,
    createdAt: new Date(NOW.getTime() - 3_600_000 + n * 1000),
    request: {
      items: [{ productId: 'p1', quantity: 2, note: 'sin cebolla', modifiers: [{ modifierId: 'm1', quantity: 1 }] }],
      customer: { name: o.nombre ?? 'Lucía', phone: '+525500000000', email: null },
    },
  })
  let GUARDADOS: any[] = []
  let VIVOS = 0
  let COINCIDENCIAS = 0
  let HAY_EN_LISTA: { id: string } | null = null
  /** El conteo de vivos es EXACTAMENTE `guardadoVivoWhere` (sin la lista de cerrados ni la búsqueda). */
  const esVivos = (w: any) => w?.status === 'GUARDADO' && w?.valeHasta?.gt !== undefined && w?.OR === undefined && w?.AND === undefined

  beforeEach(() => {
    GUARDADOS = []
    VIVOS = 0
    COINCIDENCIAS = 0
    HAY_EN_LISTA = null
    prismaMock.onlineOrderGuardado.findMany.mockReset()
    prismaMock.onlineOrderGuardado.count.mockReset()
    prismaMock.onlineOrderGuardado.findFirst.mockReset()
    prismaMock.onlineOrderGuardado.findMany.mockImplementation((async () => GUARDADOS) as any)
    prismaMock.onlineOrderGuardado.count.mockImplementation((async (a: any) => (esVivos(a.where) ? VIVOS : COINCIDENCIAS)) as any)
    prismaMock.onlineOrderGuardado.findFirst.mockImplementation((async () => HAY_EN_LISTA) as any)
    prismaMock.product.findMany.mockReset()
    prismaMock.modifier.findMany.mockReset()
    prismaMock.product.findMany.mockResolvedValue([{ id: 'p1', name: 'Flautas' }] as any)
    prismaMock.modifier.findMany.mockResolvedValue([{ id: 'm1', name: 'Crema' }] as any)
  })

  it('sin la opción (caja vieja): ni una lectura de guardados y la respuesta trae exactamente las llaves de hoy', async () => {
    const r = await listFolios({ venueId: 'v1', now: NOW })
    expect(prismaMock.onlineOrderGuardado.findMany).not.toHaveBeenCalled()
    expect(prismaMock.onlineOrderGuardado.count).not.toHaveBeenCalled()
    expect(prismaMock.onlineOrderGuardado.findFirst).not.toHaveBeenCalled()
    expect(Object.keys(r).sort()).toEqual(
      [
        'serverTime',
        'enabled',
        'requiresAcceptance',
        'showTile',
        'pollSeconds',
        'counts',
        'toPay',
        'toDeliver',
        'tarjetasPorAbrir',
        'comandasPorImprimir',
        'nextCursors',
      ].sort(),
    )
    expect(Object.keys(r.counts).sort()).toEqual(['toDeliver', 'toPay'])
    expect(Object.keys(r.nextCursors).sort()).toEqual(['toDeliver', 'toPay'])
  })

  it('la sección alLlegar sin la opción es un 400 (sólo la pide la caja que la anuncia)', async () => {
    await expect(listFolios({ venueId: 'v1', section: 'alLlegar', now: NOW })).rejects.toMatchObject({ statusCode: 400 })
  })

  it('con la opción: vivos + vencidos y cancelados de las últimas 2 h, con su desenlace, renglones con nombre y el total en pesos', async () => {
    GUARDADOS = [
      guardadoRow(1),
      guardadoRow(2, { valeHasta: new Date(NOW.getTime() - 60_000) }),
      guardadoRow(3, { status: 'CANCELADO' }),
      guardadoRow(4, { status: 'CANCELADO_POR_CLIENTA', nombre: 'Rosa' }),
    ]
    VIVOS = 1
    const r = await listFolios({ venueId: 'v1', now: NOW, alLlegar: {} })
    expect(r.alLlegar).toEqual([
      {
        guardadoId: 'g001',
        folio: 'G-1',
        customerName: 'Lucía',
        total: 200,
        lines: [{ name: 'Flautas', quantity: 2, note: 'sin cebolla', modifiers: [{ name: 'Crema', quantity: 1 }] }],
        valeHasta: new Date(NOW.getTime() + 3_600_000).toISOString(),
        abrimos: null,
        createdAt: GUARDADOS[0].createdAt.toISOString(),
        desenlace: null,
      },
      expect.objectContaining({ guardadoId: 'g002', desenlace: 'VENCIDO' }),
      expect.objectContaining({ guardadoId: 'g003', desenlace: 'CANCELADO' }),
      expect.objectContaining({ guardadoId: 'g004', desenlace: 'CANCELADO', customerName: 'Rosa' }),
    ])
    // Los nombres de TODA la página en dos lecturas (ni una por guardado).
    expect(prismaMock.product.findMany).toHaveBeenCalledTimes(1)
    expect(prismaMock.modifier.findMany).toHaveBeenCalledTimes(1)
    expect(prismaMock.product.findMany.mock.calls[0][0]).toMatchObject({ where: { id: { in: ['p1'] }, venueId: 'v1' }, take: 1 })

    const lista = prismaMock.onlineOrderGuardado.findMany.mock.calls[0][0]
    const desde = new Date(NOW.getTime() - DOS_HORAS)
    expect(lista.where).toEqual({
      venueId: 'v1',
      OR: [
        { venueId: 'v1', status: 'GUARDADO', valeHasta: { gt: NOW } },
        { status: 'GUARDADO', valeHasta: { gte: desde, lte: NOW } },
        { status: { in: ['CANCELADO', 'CANCELADO_POR_CLIENTA'] }, cerradoAt: { gte: desde } },
      ],
    })
    expect(lista.orderBy).toEqual([{ createdAt: 'asc' }, { id: 'asc' }])
    expect(lista.take).toBe(INBOX_PAGE_SIZE + 1)
    expect(r.counts).toEqual({ toPay: 0, toDeliver: 0, alLlegar: 1, alLlegarCoincidencias: null })
    expect(r.nextCursors).toEqual({ toPay: null, toDeliver: null, alLlegar: null })
  })

  it('una sola hora y una sola foto: la lista, los conteos y el mosaico salen de la MISMA transacción de sólo lectura', async () => {
    const enTx = jest.fn()
    ;(prismaMock.$transaction as jest.Mock).mockImplementation(async (fn: any, opts: any) => {
      enTx(opts)
      const tx = {
        ...prismaMock,
        onlineOrderGuardado: {
          findMany: jest.fn(async () => [guardadoRow(1)]),
          count: jest.fn(async () => 1),
          findFirst: jest.fn(async () => null),
        },
      }
      return fn(tx)
    })
    const r = await listFolios({ venueId: 'v1', now: NOW, alLlegar: {} })
    expect(enTx).toHaveBeenCalledTimes(1)
    expect(enTx.mock.calls[0][0]).toMatchObject({ isolationLevel: 'RepeatableRead' })
    expect(prismaMock.onlineOrderGuardado.findMany).not.toHaveBeenCalled()
    expect(prismaMock.onlineOrderGuardado.count).not.toHaveBeenCalled()
    expect(r.alLlegar).toHaveLength(1)
    expect(r.counts.alLlegar).toBe(1)
  })

  it('hz:be9ff982:D1: los pagados se leen en la MISMA transacción, con tope; sin pedirlos, ni una lectura de ellos', async () => {
    const lecturas: Array<{ enTx: boolean; args: any }> = []
    const espiar = (enTx: boolean) => ({
      findMany: jest.fn(async (args: any) => (lecturas.push({ enTx, args }), [])),
      count: jest.fn(async (args: any) => (lecturas.push({ enTx, args }), 0)),
      findFirst: jest.fn(async (args: any) => (lecturas.push({ enTx, args }), null)),
    })
    const deTx = espiar(true)
    ;(prismaMock.$transaction as jest.Mock).mockImplementation(async (fn: any) => fn({ ...prismaMock, onlineOrder: deTx }))
    const fuera = espiar(false)
    prismaMock.onlineOrder.findMany.mockImplementation(fuera.findMany as any)
    prismaMock.onlineOrder.count.mockImplementation(fuera.count as any)
    const dePagados = () => lecturas.filter(l => JSON.stringify(l.args.where).includes('pickupDeadlineAt'))

    await listFolios({ venueId: 'v1', now: NOW, alLlegar: { q: 'ana' } })
    expect(dePagados()).toEqual([])
    const deHoy = lecturas.length
    lecturas.length = 0

    await listFolios({ venueId: 'v1', now: NOW, alLlegar: { q: 'ana', pagados: true } })
    // La página, los vivos, las coincidencias y si queda alguno en la lista: cuatro, sin importar cuántos haya.
    expect(dePagados()).toHaveLength(4)
    expect(lecturas).toHaveLength(deHoy + 4)
    expect(dePagados().every(l => l.enTx)).toBe(true)
    expect(deTx.findMany.mock.calls.find(([a]) => JSON.stringify(a.where).includes('pickupDeadlineAt'))![0].take).toBe(INBOX_PAGE_SIZE + 1)
  })

  it('página llena: sigue por (createdAt, id) con section=alLlegar; las otras dos secciones vienen vacías y sin leer', async () => {
    GUARDADOS = Array.from({ length: INBOX_PAGE_SIZE + 1 }, (_, i) => guardadoRow(i + 1))
    VIVOS = INBOX_PAGE_SIZE + 1
    const r1 = await listFolios({ venueId: 'v1', now: NOW, alLlegar: {} })
    expect(r1.alLlegar).toHaveLength(INBOX_PAGE_SIZE)
    const ultimo = GUARDADOS[INBOX_PAGE_SIZE - 1]
    expect(r1.nextCursors.alLlegar).toBe(`${ultimo.createdAt.toISOString()}_${ultimo.id}`)

    prismaMock.onlineOrderGuardado.findMany.mockClear()
    prismaMock.onlineOrder.findMany.mockClear()
    GUARDADOS = [guardadoRow(INBOX_PAGE_SIZE + 1)]
    POR_PAGAR = [row(1)]
    const r2 = await listFolios({ venueId: 'v1', now: NOW, section: 'alLlegar', cursor: r1.nextCursors.alLlegar!, alLlegar: {} })
    expect(r2.alLlegar!.map(g => g.guardadoId)).toEqual([`g${INBOX_PAGE_SIZE + 1}`])
    expect(r2.toPay).toEqual([])
    expect(listas()).toEqual([])
    const lista = prismaMock.onlineOrderGuardado.findMany.mock.calls[0][0]
    expect(lista.where.AND[1]).toEqual({
      OR: [{ createdAt: { gt: ultimo.createdAt } }, { createdAt: ultimo.createdAt, id: { gt: ultimo.id } }],
    })
    expect(r2.nextCursors.alLlegar).toBeNull()
  })

  it('con q: busca folio o nombre en el servidor (sin comodines), y las coincidencias se cuentan sin el cursor ni la página', async () => {
    GUARDADOS = [guardadoRow(7, { nombre: 'Marisol' })]
    VIVOS = 30
    COINCIDENCIAS = 3
    const r = await listFolios({
      venueId: 'v1',
      now: NOW,
      section: 'alLlegar',
      cursor: '2026-11-06T17:00:00.000Z_g001',
      alLlegar: { q: 'mar%_' },
    })
    const buscar = {
      OR: [
        { folio: { contains: 'mar\\%\\_', mode: 'insensitive' } },
        { request: { path: ['customer', 'name'], string_contains: 'mar\\%\\_', mode: 'insensitive' } },
      ],
    }
    const lista = prismaMock.onlineOrderGuardado.findMany.mock.calls[0][0]
    expect(lista.where.AND[0].AND[1]).toEqual(buscar)
    const conteos = (prismaMock.onlineOrderGuardado.count.mock.calls as any[][]).map(c => c[0].where)
    const coincidencias = conteos.find((w: any) => !esVivos(w))
    expect(coincidencias.AND[1]).toEqual(buscar)
    expect(JSON.stringify(coincidencias)).not.toMatch(/createdAt/)
    expect(r.counts).toMatchObject({ alLlegar: 30, alLlegarCoincidencias: 3 })
  })

  it('tienda apagada, sin folios ni vivos, con un cancelado en las últimas 2 h: el mosaico NO se prende (showTile es sólo de los folios), pero el sondeo sigue en 30 s', async () => {
    ;(getSettings as jest.Mock).mockResolvedValue({ enabled: false, requiresAcceptance: false })
    HAY_EN_LISTA = { id: 'g001' }
    expect((await listFolios({ venueId: 'v1', now: NOW })).showTile).toBe(false)
    const r = await listFolios({ venueId: 'v1', section: 'toPay', now: NOW, alLlegar: {} })
    expect(r.showTile).toBe(false)
    expect(r.pollSeconds).toBe(30)
    expect(prismaMock.onlineOrderGuardado.findFirst.mock.calls[0][0].where.OR).toHaveLength(3)
  })

  it.each([
    ['vivo, pidiendo otra sección', { section: 'toPay' as const, vivos: 1, enPagina: false }],
    ['ya sólo vencido, en la página', { section: undefined, vivos: 0, enPagina: true }],
    ['ya sólo vencido, pidiendo otra sección', { section: 'toPay' as const, vivos: 0, enPagina: false }],
  ])('hz:be9ff982:D1: tienda apagada, sin guardados y un pagado %s: el sondeo sigue en 30 s sin prender el mosaico', async (_, caso) => {
    ;(getSettings as jest.Mock).mockResolvedValue({ enabled: false, requiresAcceptance: false })
    const dePagados = (a: any) => JSON.stringify(a.where).includes('pickupDeadlineAt')
    const vencido = {
      id: 'oo1',
      orderId: 'ord1',
      createdAt: NOW,
      pickupDeadlineAt: new Date(NOW.getTime() - 60_000),
      charge: { status: 'CAPTURED', request: {} },
      order: { orderNumber: 'F-1', customerName: 'Ana', total: new Prisma.Decimal('200.00'), items: [] },
    }
    prismaMock.onlineOrder.findMany.mockImplementation((async (a: any) => (dePagados(a) && caso.enPagina ? [vencido] : [])) as any)
    prismaMock.onlineOrder.count.mockImplementation((async (a: any) => (dePagados(a) ? caso.vivos : 0)) as any)
    prismaMock.onlineOrder.findFirst.mockImplementation((async (a: any) => (dePagados(a) ? { id: 'oo1' } : null)) as any)
    const pedir = (alLlegar: { pagados?: boolean }) => listFolios({ venueId: 'v1', section: caso.section, now: NOW, alLlegar })
    expect(await pedir({ pagados: true })).toMatchObject({ showTile: false, pollSeconds: 30 })
    expect(await pedir({})).toMatchObject({ showTile: false, pollSeconds: 600 })
  })

  it('Codex plan2-r1 #7: «Mi equipo», cero folios y un guardado vivo: showTile false (el panel no enseña «Por pagar»/«Por entregar» vacíos), alLlegar trae 1 y el sondeo sigue en 30 s', async () => {
    ;(getSettings as jest.Mock).mockResolvedValue({ enabled: true, requiresAcceptance: true })
    GUARDADOS = [guardadoRow(1)]
    VIVOS = 1
    const r = await listFolios({ venueId: 'v1', now: NOW, alLlegar: {} })
    expect(r.showTile).toBe(false)
    expect(r.alLlegar).toHaveLength(1)
    expect(r.counts.alLlegar).toBe(1)
    expect(r.pollSeconds).toBe(30)
    // Sin la opción (caja vieja o panel de hoy) la respuesta es la de siempre.
    expect(await listFolios({ venueId: 'v1', now: NOW })).toMatchObject({ showTile: false, pollSeconds: 600 })
  })

  it('tienda apagada y sin nada en la lista de guardados: el mosaico sigue apagado', async () => {
    ;(getSettings as jest.Mock).mockResolvedValue({ enabled: false, requiresAcceptance: false })
    expect((await listFolios({ venueId: 'v1', now: NOW, alLlegar: {} })).showTile).toBe(false)
  })
})
