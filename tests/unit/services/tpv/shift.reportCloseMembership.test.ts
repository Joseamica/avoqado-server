/**
 * 🔴 DINERO — Task 5q: la fila del reporte y el cierre firman el MISMO conjunto.
 *
 * Roturas que este archivo debe cazar:
 * - volver a cerrar sólo con `Payment.shiftId` y esconder huérfanos pos-sync legítimos;
 * - adoptar huérfanos de otro venue/turno o posteriores al instante del claim;
 * - recortar el barrido del cierre a una sola página o consultar Payments sin `take`;
 * - sumar el reporte con `number` y volver a exponer 0.30000000000000004;
 * - convertir la lectura del cierre en un backfill silencioso de `Payment.shiftId`.
 */

import { Decimal } from '@prisma/client/runtime/library'
import { Prisma } from '@prisma/client'

jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    shift: {
      findMany: jest.fn(),
      count: jest.fn(),
      findFirst: jest.fn(),
      findUnique: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(),
    },
    payment: { findMany: jest.fn(), update: jest.fn(), updateMany: jest.fn() },
    order: { count: jest.fn() },
    orderItem: { findMany: jest.fn() },
    rawMaterialMovement: { findMany: jest.fn() },
    staffVenue: { findFirst: jest.fn() },
    review: { count: jest.fn() },
    venue: { findUnique: jest.fn() },
    staff: { findFirst: jest.fn() },
    activityLog: { create: jest.fn() },
    $transaction: jest.fn(),
  },
}))

jest.mock('@/config/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}))
jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))
jest.mock('@/communication/rabbitmq/publisher', () => ({ publishCommand: jest.fn() }))
jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { getBroadcastingService: jest.fn().mockReturnValue(null) },
}))
jest.mock('@/services/access/cashReconciliationAccess.service', () => ({
  isCashReconciliationEnabled: jest.fn().mockResolvedValue(false),
}))
jest.mock('@/services/dashboard/shift.dashboard.service', () => ({
  resolveShiftCashDrawer: jest.fn().mockResolvedValue(null),
}))
jest.mock('@/services/shared/turnoDeCaja', () => ({
  // `turnoVivoWhere` es la definición canónica de «turno vivo»; desde el 5-sep-2026 la usan también
  // `paymentShiftClaim` y `posSyncShift`, así que un mock que enumera el módulo tiene que traerla.
  turnoVivoWhere: (venueId: string) => ({ venueId, endTime: null, status: { in: ['OPEN', 'CLOSING'] } }),
  ESTADOS_DE_TURNO_VIVO: ['OPEN', 'CLOSING'],
  __esModule: true,
  abrirTurnoDeCaja: jest.fn(),
  cerrarTurnoDeCaja: jest.fn().mockResolvedValue({ conConteo: false }),
  esperadoDelCajonAbierto: jest.fn().mockResolvedValue(null),
}))
jest.mock('@/services/shared/parejaDeCierre', () => ({
  __esModule: true,
  asegurarLaLiga: jest.fn().mockResolvedValue(false),
}))

import prisma from '@/utils/prismaClient'
import {
  closeShiftForVenueWithResult,
  cobroSinTurnoPerteneceAlTurno,
  contarOrdenesCobradas,
  getShifts,
} from '@/services/tpv/shift.tpv.service'

const m = prisma as any
const VENUE = 'venue-5q'
const TURNO = 'turno-5q'
const INICIO = new Date('2026-09-03T14:00:00.000Z')
const CLAIMED_AT = new Date('2026-09-03T22:00:00.000Z')

const pago = (over: Record<string, unknown> = {}) => ({
  id: 'pago-base',
  venueId: VENUE,
  orderId: 'orden-turno',
  shiftId: TURNO,
  status: 'COMPLETED',
  amount: new Decimal('100.00'),
  tipAmount: new Decimal('0.00'),
  method: 'CASH',
  fundsFlow: null,
  tenderTypeId: null,
  tenderCountsAsCash: null,
  processedById: 'staff-1',
  createdAt: new Date('2026-09-04T01:00:00.000Z'),
  // Desde la ronda de arreglo 1 (P1.3) el reporte barre `Payment` en plano: el turno de la ORDEN
  // viaja en el propio cobro, que es la única vía por la que se adopta un huérfano.
  order: { shiftId: TURNO },
  allocations: [],
  ...over,
})

function turnoAbierto() {
  return {
    id: TURNO,
    venueId: VENUE,
    staffId: 'staff-1',
    startTime: INICIO,
    endTime: null,
    status: 'OPEN',
    updatedAt: INICIO,
    startingCash: new Decimal('0.00'),
    externalId: null,
    venue: { posType: 'NONE', posStatus: 'NOT_INTEGRATED', name: 'Venue 5q' },
  }
}

let cierreEscrito: Record<string, unknown>

function prepararCierre() {
  const abierto = turnoAbierto()
  cierreEscrito = {}
  const tx = {
    $queryRaw: jest.fn().mockResolvedValue([{ pg_advisory_xact_lock: null }]),
    tpvShiftOperation: { findFirst: jest.fn().mockResolvedValue(null) },
    shift: {
      findFirst: jest.fn(async () => abierto),
      updateMany: jest.fn(async (args: any) => {
        cierreEscrito = args.data
        return { count: 1 }
      }),
      findUnique: jest.fn(async () => ({ ...abierto, ...cierreEscrito })),
    },
    activityLog: { create: jest.fn().mockResolvedValue({ id: 'audit-5q' }) },
  }

  m.shift.findFirst.mockResolvedValue(abierto)
  m.shift.updateMany.mockResolvedValue({ count: 1 })
  m.orderItem.findMany.mockResolvedValue([])
  m.rawMaterialMovement.findMany.mockResolvedValue([])
  m.staffVenue.findFirst.mockResolvedValue(null)
  m.$transaction.mockImplementation(async (arg: unknown) => {
    if (typeof arg === 'function') return (arg as (client: typeof tx) => unknown)(tx)
    throw new Error('La prueba de cierre no esperaba una transacción por arreglo')
  })
  return tx
}

function esperarMembresiaCanonica(args: any) {
  expect(args.where).toEqual({
    venueId: VENUE,
    status: 'COMPLETED',
    OR: [
      { shiftId: TURNO },
      {
        shiftId: null,
        // Varias cajas (vc-r3 #5): el cobro sin turno sólo lo firma el turno de SU caja (aquí, la principal).
        cashRegisterId: null,
        createdAt: { gte: INICIO, lte: CLAIMED_AT },
        order: { venueId: VENUE, shiftId: TURNO },
        // Codex servidor r1 #2: una venta tardía de un turno cerrado (marcada) nunca se adopta por su orden. S3 (Codex plan r4 #2):
        // tampoco la de una caja cerrada sin turno (las DOS marcas de venta apartada, `COBRO_SIN_MARCA_DE_TURNO_CERRADO`).
        AND: [
          { posRawData: { path: ['ventaDeTurnoCerrado'], equals: Prisma.AnyNull } },
          { posRawData: { path: ['cajaDeLaVentaCerrada'], equals: Prisma.AnyNull } },
          { posRawData: { path: ['sinTurnoAProposito'], equals: Prisma.AnyNull } },
        ],
      },
    ],
  })
  expect(args.select).toEqual({
    id: true,
    amount: true,
    tipAmount: true,
    thirdPartyCashAmount: true,
    // Redondeo de efectivo: está en el cajón (`alCajon`), no en ventas ni propinas.
    cashRoundingAmount: true,
    method: true,
    fundsFlow: true,
    tenderTypeId: true,
    tenderCountsAsCash: true,
    // Varias cajas (vc-r2 #9): el efectivo de un aparato sin caja no entra al cajón.
    sinCaja: true,
    // Tarjetas de regalo (R3, B5): la marca de cuenta de tarjetas, para no sumarla a `totalSales` ni a las órdenes del cierre.
    order: { select: { items: { where: { giftCardId: { not: null } }, select: { id: true }, take: 1 }, workOrderId: true, shiftId: true } },
    // Con qué contar las ÓRDENES cobradas del turno (no los renglones de producto).
    orderId: true,
    type: true,
  })
  expect(args.orderBy).toEqual({ id: 'asc' })
  expect(args.take).toBe(500)
}

beforeEach(() => {
  jest.clearAllMocks()
})

describe('cierre — membresía canónica del reporte', () => {
  it('firma $100 exactos + $80 huérfanos de la orden dentro de [startTime, claimedAt]', async () => {
    prepararCierre()
    m.payment.findMany.mockResolvedValue([
      // La identidad estampada manda aunque el timestamp quede fuera de la ventana.
      pago({ id: 'exacto', amount: new Decimal('100.00'), createdAt: new Date('2026-09-04T01:00:00.000Z') }),
      // Respaldo histórico pos-sync, exactamente en el extremo inclusivo del claim.
      pago({ id: 'huerfano', shiftId: null, amount: new Decimal('80.00'), createdAt: CLAIMED_AT }),
    ])

    await closeShiftForVenueWithResult(VENUE, TURNO, {}, { now: () => CLAIMED_AT })

    esperarMembresiaCanonica(m.payment.findMany.mock.calls[0][0])
    expect((cierreEscrito.totalSales as Decimal).toFixed(2)).toBe('180.00')
    expect(cierreEscrito.endTime).toBe(CLAIMED_AT)
  })

  it('expresa los límites en SQL: COMPLETED, tenant, dos ramas, orden objetivo y ventana inclusiva', async () => {
    prepararCierre()
    m.payment.findMany.mockResolvedValue([])

    await closeShiftForVenueWithResult(VENUE, TURNO, {}, { now: () => CLAIMED_AT })

    const args = m.payment.findMany.mock.calls[0][0]
    esperarMembresiaCanonica(args)
    // `null` es intencional y literal: `undefined` no puede adoptar un huérfano.
    expect(args.where.OR[1].shiftId).toBeNull()
    expect(args.where.OR).not.toContainEqual({ shiftId: { not: TURNO } })
  })

  it('usa aggregateShiftPayments también para propina y refund negativo del huérfano', async () => {
    prepararCierre()
    m.payment.findMany.mockResolvedValue([
      pago({ id: 'venta', amount: new Decimal('100.00') }),
      pago({ id: 'huerfano', shiftId: null, amount: new Decimal('80.00'), tipAmount: new Decimal('8.00'), method: 'OTHER' }),
      pago({ id: 'refund', shiftId: null, amount: new Decimal('-20.00'), tipAmount: new Decimal('0.00'), method: 'OTHER' }),
    ])

    await closeShiftForVenueWithResult(VENUE, TURNO, {}, { now: () => CLAIMED_AT })

    expect((cierreEscrito.totalSales as Decimal).toFixed(2)).toBe('160.00')
    expect((cierreEscrito.totalTips as Decimal).toFixed(2)).toBe('8.00')
    expect((cierreEscrito.totalOtherPayments as Decimal).toFixed(2)).toBe('60.00')
  })

  it('recorre más de una página en orden estable, con cursor, take y sin duplicar cobros', async () => {
    prepararCierre()
    const primera = Array.from({ length: 500 }, (_, i) => pago({ id: `p-${String(i).padStart(3, '0')}`, amount: new Decimal('1.00') }))
    const segunda = [pago({ id: 'p-500', amount: new Decimal('1.00') })]
    m.payment.findMany.mockImplementation(async (args: any) => {
      esperarMembresiaCanonica(args)
      if (!args.cursor) {
        expect(args.skip).toBeUndefined()
        return primera
      }
      expect(args.cursor).toEqual({ id: 'p-499' })
      expect(args.skip).toBe(1)
      return segunda
    })

    await closeShiftForVenueWithResult(VENUE, TURNO, {}, { now: () => CLAIMED_AT })

    expect(m.payment.findMany).toHaveBeenCalledTimes(2)
    expect((cierreEscrito.totalSales as Decimal).toFixed(2)).toBe('501.00')
  })

  it('es una lectura: nunca actualiza ni backfillea Payment.shiftId', async () => {
    prepararCierre()
    m.payment.findMany.mockResolvedValue([pago({ id: 'huerfano', shiftId: null, amount: new Decimal('80.00') })])

    await closeShiftForVenueWithResult(VENUE, TURNO, {}, { now: () => CLAIMED_AT })

    expect(m.payment.update).not.toHaveBeenCalled()
    expect(m.payment.updateMany).not.toHaveBeenCalled()
  })
})

/**
 * 🔴 Hasta el 18-oct-2026 el cierre escribía `totalOrders: orderItems.length` — los RENGLONES de
 * producto, no las órdenes. Medido en prod: 47 de 47 turnos cerrados guardaban renglones (Testarudo
 * 270 «órdenes» en un turno de 124), y un «Pago rápido» sin renglones contaba 0.
 */
describe('cierre — totalOrders son las ÓRDENES cobradas, no los renglones', () => {
  it('cuenta órdenes distintas con cobro: un pago dividido es UNA orden y los renglones no cuentan', async () => {
    prepararCierre()
    // Cinco renglones de producto repartidos en dos órdenes: antes esto daba totalOrders = 5.
    m.orderItem.findMany.mockResolvedValue(
      Array.from({ length: 5 }, (_, i) => ({ id: `item-${i}`, quantity: 2, productName: 'Café', product: null })),
    )
    m.payment.findMany.mockResolvedValue([
      pago({ id: 'a-1', orderId: 'orden-a', amount: new Decimal('50.00') }),
      pago({ id: 'a-2', orderId: 'orden-a', amount: new Decimal('50.00'), method: 'CARD' }),
      pago({ id: 'b-1', orderId: 'orden-b', amount: new Decimal('30.00') }),
    ])

    await closeShiftForVenueWithResult(VENUE, TURNO, {}, { now: () => CLAIMED_AT })

    expect(cierreEscrito.totalOrders).toBe(2)
    expect((cierreEscrito.reportData as any).sales.totalOrders).toBe(2)
    // Los productos siguen en su propio número.
    expect(cierreEscrito.totalProductsSold).toBe(10)
  })

  it('un «Pago rápido» sin renglones cuenta como orden', async () => {
    prepararCierre()
    m.orderItem.findMany.mockResolvedValue([])
    m.payment.findMany.mockResolvedValue([pago({ id: 'rapido', orderId: 'orden-rapida', type: 'FAST' })])

    await closeShiftForVenueWithResult(VENUE, TURNO, {}, { now: () => CLAIMED_AT })

    expect(cierreEscrito.totalOrders).toBe(1)
  })

  it('un reembolso no es una orden cobrada: ni el testigo standalone ni la devolución de una venta', () => {
    const sinTarjetas = { items: [], workOrderId: null }
    expect(
      contarOrdenesCobradas(
        [
          { orderId: 'venta', type: 'REGULAR', order: sinTarjetas },
          { orderId: 'venta', type: 'REFUND', order: sinTarjetas },
          { orderId: 'testigo-standalone', type: 'REFUND', order: sinTarjetas },
          { orderId: 'carrito-gratis', type: null, order: sinTarjetas },
        ],
        () => false,
      ),
    ).toBe(2)
    expect(contarOrdenesCobradas([], () => false)).toBe(0)
  })

  // 🔴 Tarjetas de regalo (R3): la cuenta de tarjetas no es venta del turno (`aggregateShiftPayments` no la suma a `totalSales`),
  // así que tampoco es una orden cobrada del turno, aunque se pague en dos cobros.
  it('🔴 R3: una cuenta de tarjetas de regalo cobrada en el turno NO cuenta como orden (ni en dos cobros)', () => {
    const deTarjetas = { items: [{ id: 'oi-gc' }], workOrderId: null }
    expect(
      contarOrdenesCobradas(
        [
          { orderId: 'venta', type: 'REGULAR', order: { items: [], workOrderId: null } },
          { orderId: 'cuenta-de-tarjetas', type: 'REGULAR', order: deTarjetas },
          { orderId: 'cuenta-de-tarjetas', type: 'REGULAR', order: deTarjetas },
        ],
        () => true,
      ),
    ).toBe(1)
  })

  it('un encargo cuenta sólo en el turno en que quedó pagado, no en el de su abono', () => {
    const cobros = [
      { orderId: 'venta', type: 'REGULAR', order: { items: [], workOrderId: null, shiftId: null } },
      { orderId: 'encargo', type: 'REGULAR', order: { items: [], workOrderId: 'wo-1', shiftId: 'turno-B' } },
    ]
    expect(contarOrdenesCobradas(cobros, c => c.order.shiftId === 'turno-A')).toBe(1)
    expect(contarOrdenesCobradas(cobros, c => c.order.shiftId === 'turno-B')).toBe(2)
  })

  it('🔴 R3: al CERRAR el turno, el cobro de una cuenta de tarjetas no suma a `totalOrders` ni al reporte', async () => {
    prepararCierre()
    m.orderItem.findMany.mockResolvedValue([])
    m.payment.findMany.mockResolvedValue([
      pago({ id: 'venta-1', orderId: 'orden-venta', amount: new Decimal('80.00') }),
      pago({ id: 'gc-1', orderId: 'orden-tarjetas', amount: new Decimal('500.00'), order: { shiftId: TURNO, items: [{ id: 'oi-gc' }] } }),
    ])

    await closeShiftForVenueWithResult(VENUE, TURNO, {}, { now: () => CLAIMED_AT })

    expect(cierreEscrito.totalOrders).toBe(1)
    expect((cierreEscrito.reportData as any).sales.totalOrders).toBe(1)
  })
})

describe('reporte — misma aritmética Decimal y tenant scope', () => {
  function prepararReporte(turno: Record<string, unknown>) {
    m.$transaction.mockResolvedValue([[turno], 1])
  }

  it('la fila no filtrada muestra los mismos $180: exacto + huérfano dentro de ventana', async () => {
    const exacto = pago({ id: 'exacto', amount: new Decimal('100.00') })
    const huerfano = pago({ id: 'huerfano', shiftId: null, amount: new Decimal('80.00'), createdAt: CLAIMED_AT })
    prepararReporte({ ...turnoAbierto(), endTime: CLAIMED_AT, status: 'CLOSED', staff: null })
    m.payment.findMany.mockResolvedValue([exacto, huerfano])

    const { data } = await getShifts(VENUE, 20, 1)

    expect(data[0].paymentSum).toBe(180)
    // ⚠️ Las dos aserciones que vivían aquí miraban el `include` anidado del turno, que la ronda de
    // arreglo 1 retiró (P1.3). El tenant scope y el `COMPLETED` no se pierden: se afirman sobre el
    // barrido plano, que es donde viven ahora, y en UN solo sitio en vez de dos.
    expect(m.payment.findMany.mock.calls[0][0].where).toMatchObject({ venueId: VENUE, status: 'COMPLETED' })
  })

  it('no expone artefactos float: 0.1 + 0.2 se reporta como 0.3', async () => {
    prepararReporte({ ...turnoAbierto(), endTime: CLAIMED_AT, staff: null })
    m.payment.findMany.mockResolvedValue([
      pago({ id: 'decimal-1', amount: new Decimal('0.1') }),
      pago({ id: 'decimal-2', amount: new Decimal('0.2') }),
    ])

    const { data } = await getShifts(VENUE, 20, 1)

    expect(data[0].paymentSum).toBe(0.3)
  })

  it('durante CLOSING usa exactamente updatedAt=claimedAt y firma la misma membresía paginada que el cierre', async () => {
    const exactos = Array.from({ length: 500 }, (_, i) =>
      pago({
        id: `exacto-${String(i).padStart(3, '0')}`,
        amount: new Decimal('1.00'),
        // La identidad estampada manda incluso fuera de la ventana.
        createdAt: new Date('2026-09-04T01:00:00.000Z'),
      }),
    )
    const enElClaim = pago({ id: 'huerfano-en-claim', shiftId: null, amount: new Decimal('80.00'), createdAt: CLAIMED_AT })
    const despuesDelClaim = pago({
      id: 'huerfano-despues-claim',
      shiftId: null,
      amount: new Decimal('90.00'),
      createdAt: new Date(CLAIMED_AT.getTime() + 1),
    })
    const enCierre = { ...turnoAbierto(), status: 'CLOSING', updatedAt: CLAIMED_AT, staff: null }
    prepararReporte(enCierre)
    // El reporte pagina con el MISMO cursor de 500 que el cierre: la primera página se llena y la
    // segunda trae los dos huérfanos, de los que sólo uno cae dentro del claim.
    m.payment.findMany.mockResolvedValueOnce(exactos).mockResolvedValueOnce([enElClaim, despuesDelClaim])

    const { data } = await getShifts(VENUE, 20, 1)
    const totalDelReporte = data[0].paymentSum
    const query = m.shift.findMany.mock.calls[0][0]
    // Prisma trae todos los escalares cuando sólo hay `include`: status y updatedAt no pueden
    // desaparecer de la fila sin que esta guardia de forma detecte un `select` estrechado.
    expect(query.select).toBeUndefined()

    prepararCierre()
    // El reporte ya consumió sus propias páginas (desde P1.3 usa el mismo delegado), así que lo
    // que se mide aquí es el DELTA del cierre, no el total acumulado del archivo.
    const llamadasAntesDelCierre = m.payment.findMany.mock.calls.length
    m.payment.findMany.mockResolvedValueOnce([...exactos.slice(0, 499), enElClaim]).mockResolvedValueOnce([exactos[499]])

    await closeShiftForVenueWithResult(VENUE, TURNO, {}, { now: () => CLAIMED_AT })

    expect(m.payment.findMany.mock.calls.length - llamadasAntesDelCierre).toBe(2)
    expect(totalDelReporte).toBe(580)
    expect((cierreEscrito.totalSales as Decimal).toFixed(2)).toBe('580.00')
    expect(totalDelReporte).toBe((cierreEscrito.totalSales as Decimal).toNumber())
  })
})

describe('respaldo huérfano — techo según el estado real del turno', () => {
  const huerfanoEn = (createdAt: Date) => ({ createdAt })

  it('CLOSING incluye el extremo claimedAt y excluye claimedAt + 1 ms', () => {
    const turno = { status: 'CLOSING', startTime: INICIO, endTime: null, updatedAt: CLAIMED_AT }

    expect(cobroSinTurnoPerteneceAlTurno(huerfanoEn(CLAIMED_AT), turno)).toBe(true)
    expect(cobroSinTurnoPerteneceAlTurno(huerfanoEn(new Date(CLAIMED_AT.getTime() + 1)), turno)).toBe(false)
  })

  it('sólo OPEN real queda sin techo', () => {
    expect(
      cobroSinTurnoPerteneceAlTurno(huerfanoEn(new Date(CLAIMED_AT.getTime() + 1)), {
        status: 'OPEN',
        startTime: INICIO,
        endTime: null,
        updatedAt: INICIO,
      }),
    ).toBe(true)
  })

  it('CLOSED conserva endTime como techo inclusivo, aunque updatedAt sea posterior', () => {
    const turno = {
      status: 'CLOSED',
      startTime: INICIO,
      endTime: CLAIMED_AT,
      updatedAt: new Date(CLAIMED_AT.getTime() + 60_000),
    }

    expect(cobroSinTurnoPerteneceAlTurno(huerfanoEn(CLAIMED_AT), turno)).toBe(true)
    expect(cobroSinTurnoPerteneceAlTurno(huerfanoEn(new Date(CLAIMED_AT.getTime() + 1)), turno)).toBe(false)
  })

  it.each([
    ['status ausente', { startTime: INICIO, endTime: null, updatedAt: CLAIMED_AT }],
    ['cutoff ausente', { status: 'CLOSING', startTime: INICIO, endTime: null }],
    ['cutoff inválido', { status: 'CLOSING', startTime: INICIO, endTime: null, updatedAt: 'no-es-fecha' }],
  ])('falla cerrado si %s', (_caso, turno) => {
    expect(cobroSinTurnoPerteneceAlTurno(huerfanoEn(INICIO), turno)).toBe(false)
  })
})
