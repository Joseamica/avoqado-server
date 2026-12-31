/**
 * order.tpv.service.ts::getOrder — itemized check breakdown (gap fix, 2026-07-29).
 *
 * `GET /tpv/venues/:venueId/orders/:orderId` used to return ONLY the flat
 * `discountAmount`/`serviceChargeAmount` totals — no `orderDiscounts` or
 * `serviceCharges` breakdown, unlike `/mobile`'s `order.mobile.service.ts::getOrder`,
 * which has selected `orderDiscounts: { id, name, amount }` and full `serviceCharges`
 * for a while. The TPV "Mesas" module needs the itemized breakdown to render a check
 * a waiter/customer can actually read ("why is it this much?").
 *
 * This file pins:
 *   1. The Prisma `include` now asks for `orderDiscounts`/`serviceCharges`, mirroring
 *      the exact field selection `/mobile` already uses (same relation names, same
 *      `select` — no invented field names).
 *   2. The response actually carries those arrays, with money in pesos (not cents).
 *   3. Nothing pre-existing was removed: items/payments/amount_left/tableName/
 *      lastSplitType/paidItemIds are all still there (regression).
 */

import { Decimal } from '@prisma/client/runtime/library'

// ── Local prisma mock (overrides the global one for this test file) ───────────
jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    order: {
      findUnique: jest.fn(),
      findFirst: jest.fn(),
    },
    // hz:2c97a6ba:D1: lo que cobra cada renglón ya con su descuento.
    orderItem: { findMany: jest.fn() },
    // hz:80ad6cb1:D2 (Codex c-r5 #7): los orígenes de una cuenta aparte salen de UNA consulta recursiva.
    $queryRaw: jest.fn(),
    // Pedidos en línea fase 2: la lectura de la TPV pregunta si la cuenta es un pedido con tarjeta; aquí no lo es.
    onlineOrder: { findFirst: jest.fn().mockResolvedValue(null) },
    // hz:14c40593:D4: con descuentos se pregunta si alguno es un premio (esa cuenta no se separa); aquí ninguno.
    stampReward: { findFirst: jest.fn().mockResolvedValue(null) },
    separacionDeCuenta: { findFirst: jest.fn().mockResolvedValue(null) }, // ninguna salió de otra
  },
}))

jest.mock('@/config/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}))

import prisma from '@/utils/prismaClient'
import * as orderTpvService from '@/services/tpv/order.tpv.service'
import { SELECT_DESCUENTO_DE_LA_CUENTA } from '@/services/tpv/order.tpv.service'

const findUniqueMock = (prisma as any).order.findUnique as jest.Mock

const VENUE_ID = 'venue-1'
const ORDER_ID = 'order-1'

function buildOrderFixture(overrides: Record<string, any> = {}) {
  return {
    id: ORDER_ID,
    venueId: VENUE_ID,
    orderNumber: 'ORD-1',
    status: 'CONFIRMED',
    paymentStatus: 'PENDING',
    type: 'DINE_IN',
    subtotal: new Decimal('100.00'),
    discountAmount: new Decimal('10.00'),
    serviceChargeAmount: new Decimal('13.00'),
    taxAmount: new Decimal('0.00'),
    tipAmount: new Decimal('0.00'),
    total: new Decimal('103.00'),
    version: 1,
    splitType: null,
    items: [],
    payments: [],
    createdBy: null,
    servedBy: null,
    table: null,
    orderDiscounts: [{ id: 'od-1', name: '10% cumpleaños', amount: new Decimal('10.00') }],
    serviceCharges: [
      {
        id: 'osc-1',
        orderId: ORDER_ID,
        serviceChargeId: 'sc-1',
        name: 'Servicio grupos 8+',
        type: 'PERCENTAGE',
        value: new Decimal('13.0000'),
        amount: new Decimal('13.00'),
        taxable: true,
        isAutomatic: true,
        appliedById: null,
        createdAt: new Date('2026-07-01T00:00:00Z'),
      },
    ],
    ...overrides,
  }
}

describe('order.tpv.service.getOrder — itemized check breakdown', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  // NEW FEATURE TESTS ────────────────────────────────────────────────────────

  it('asks Prisma for orderDiscounts and serviceCharges, mirroring /mobile field selection', async () => {
    findUniqueMock.mockResolvedValue(buildOrderFixture())

    await orderTpvService.getOrder(VENUE_ID, ORDER_ID)

    expect(findUniqueMock).toHaveBeenCalledWith(
      expect.objectContaining({
        include: expect.objectContaining({
          // D15: también el reparto, para decir qué fila quedó fija al cobrar vales (no viaja en la respuesta).
          // hz:80ad6cb1:D2: y su fecha, para repartir lo que rebajó cada descuento en orden (la tarjeta de la cuenta).
          orderDiscounts: { select: expect.objectContaining({ ...SELECT_DESCUENTO_DE_LA_CUENTA, reparto: true, createdAt: true }) },
          serviceCharges: true,
        }),
      }),
    )
  })

  // D15 (pizarrón hz:e82938e1:D15, 18-nov): Mesas de la TPV pinta en gris el «Quitar» de la rebaja que quedó fija al cobrar vales.
  it('🔴 D15: cada descuento dice congeladoPorVales (true sólo en la fila marcada) y no manda su reparto', async () => {
    findUniqueMock.mockResolvedValue(
      buildOrderFixture({
        orderDiscounts: [
          { id: 'od-vale', name: '10 % producto', amount: new Decimal('10.00'), reparto: { v: 1, espejo: true, deValeV7: true } },
          { id: 'od-cortesia', name: 'Cortesía', amount: new Decimal('5.00'), reparto: { v: 1, espejo: true } },
        ],
      }),
    )

    const result: any = await orderTpvService.getOrder(VENUE_ID, ORDER_ID)

    expect(result.orderDiscounts).toEqual([
      { id: 'od-vale', name: '10 % producto', amount: expect.anything(), congeladoPorVales: true, itemId: null },
      { id: 'od-cortesia', name: 'Cortesía', amount: expect.anything(), congeladoPorVales: false, itemId: null },
    ])
  })

  // hz:2eb4740a:D13: la terminal enseña junto a cada producto el descuento que se le puso solo, como la caja (`/mobile`).
  it('🔴 D13: cada descuento dice de qué renglón es (`null` si es de la cuenta o de varios), sin nada más de lo que se leyó', async () => {
    const enUno = { v: 1, espejo: true, alcance: 'DIRIGIDO', conPromociones: null, renglones: { cafe: 2000 } }
    const enVarios = { ...enUno, renglones: { cafe: 1000, pan: 1000 } }
    const deLaCuenta = { v: 1, espejo: false, alcance: 'CUENTA', conPromociones: false, renglones: { cafe: 2000 } }
    const fila = { name: 'Tardes', amount: new Decimal('20.00'), type: 'PERCENTAGE', value: new Decimal('20') }
    const soloParaDecidir = { taxReduction: new Decimal(0), isComp: false, loyaltyTransactionId: null, aplicacionId: null }
    findUniqueMock.mockResolvedValue(
      buildOrderFixture({
        orderDiscounts: [enUno, enVarios, deLaCuenta].map((reparto, i) => ({ id: `od-${i}`, ...fila, ...soloParaDecidir, reparto })),
      }),
    )

    const result: any = await orderTpvService.getOrder(VENUE_ID, ORDER_ID)

    expect(result.orderDiscounts).toEqual(
      ['cafe', null, null].map((itemId, i) => ({ id: `od-${i}`, ...fila, congeladoPorVales: false, itemId })),
    )
  })

  // QA del descuento del cliente en la PAX (11-nov): el mapper de la TPV (`OrderDiscountDto`) exige `type`; con la línea
  // recortada a { id, name, amount } truena al releer la venta tras cobrar y la pantalla final dice «Queda por pagar» con lo
  // ya pagado. Se manda lo que la TPV lee, sin quitar nada de lo que ya iba.
  it('manda en cada descuento lo que la TPV lee (tipo, valor y de qué descuento viene), además de id, nombre y monto', () => {
    expect(SELECT_DESCUENTO_DE_LA_CUENTA).toEqual({
      id: true,
      name: true,
      amount: true,
      orderId: true,
      discountId: true,
      couponCodeId: true,
      type: true,
      value: true,
      appliedById: true,
    })
  })

  it('returns the discount breakdown with money in pesos (not cents)', async () => {
    findUniqueMock.mockResolvedValue(buildOrderFixture())

    const result: any = await orderTpvService.getOrder(VENUE_ID, ORDER_ID)

    expect(result.orderDiscounts).toEqual([
      { id: 'od-1', name: '10% cumpleaños', amount: expect.anything(), congeladoPorVales: false, itemId: null },
    ])
    // Decimal('10.00') — pesos 1:1, never *100
    expect(Number(result.orderDiscounts[0].amount)).toBe(10)
  })

  it('returns the service-charge breakdown with money in pesos (not cents)', async () => {
    findUniqueMock.mockResolvedValue(buildOrderFixture())

    const result: any = await orderTpvService.getOrder(VENUE_ID, ORDER_ID)

    expect(result.serviceCharges).toHaveLength(1)
    expect(result.serviceCharges[0].name).toBe('Servicio grupos 8+')
    // Con `true`, la terminal instalada esconde «Quitar» (hz:bbceb700:D9).
    expect(result.serviceCharges[0].isAutomatic).toBe(false)
    expect(Number(result.serviceCharges[0].amount)).toBe(13)
  })

  it('still exposes an itemized breakdown when there are no discounts/service charges (empty arrays, not undefined)', async () => {
    findUniqueMock.mockResolvedValue(buildOrderFixture({ orderDiscounts: [], serviceCharges: [] }))

    const result: any = await orderTpvService.getOrder(VENUE_ID, ORDER_ID)

    expect(result.orderDiscounts).toEqual([])
    expect(result.serviceCharges).toEqual([])
  })

  // hz:2c97a6ba:D1: «Por producto» de Mesas de la TPV cobra cada renglón ya con su descuento (el mismo número que las devoluciones).
  describe('chargedTotal: lo que cobra cada renglón', () => {
    const queryRaw = (prisma as any).$queryRaw as jest.Mock
    const findMany = (prisma as any).orderItem.findMany as jest.Mock
    const renglon = (id: string, total: string, descuento = '0.00') => ({
      id,
      orderId: ORDER_ID,
      quantity: 1,
      unitPrice: new Decimal(total),
      total: new Decimal(total),
      discountAmount: new Decimal(descuento),
      orderPromotionId: null,
      isCortesia: false,
      ivaTratamiento: 'IVA_16',
      product: null,
      modifiers: [],
      paymentAllocations: [],
    })

    const leer = async (items: ReturnType<typeof renglon>[], descuento: string, filas: unknown[]) => {
      findUniqueMock.mockResolvedValue(
        buildOrderFixture({
          items,
          discountAmount: new Decimal(descuento),
          contratoDePrecio: 'IVA_INCLUIDO',
          originSystem: 'AVOQADO',
          orderDiscounts: [],
          serviceCharges: [],
        }),
      )
      findMany.mockResolvedValue(items)
      queryRaw.mockReset()
      queryRaw.mockResolvedValue(filas)
      const result: any = await orderTpvService.getOrder(VENUE_ID, ORDER_ID)
      return result.items.map((i: any) => [i.id, Number(i.total), i.chargedTotal])
    }

    it('10 % de toda la cuenta: cada producto trae su parte y `total` no cambia', async () => {
      const items = [renglon('cafe', '30.00'), renglon('postre', '20.00'), renglon('pan', '10.00')]
      const reparto = { v: 1, espejo: false, alcance: 'CUENTA', conPromociones: false, renglones: { cafe: 300, postre: 200, pan: 100 } }
      expect(await leer(items, '6.00', [{ amount: new Decimal('6.00'), reparto }])).toEqual([
        ['cafe', 30, 27],
        ['postre', 20, 18],
        ['pan', 10, 9],
      ])
    })

    it('la rebaja de UN producto la lleva sólo ese producto', async () => {
      const items = [renglon('cafe', '30.00'), renglon('postre', '20.00', '10.00'), renglon('pan', '10.00')]
      const reparto = { v: 1, espejo: true, alcance: 'DIRIGIDO', conPromociones: null, renglones: { postre: 1000 } }
      expect(await leer(items, '10.00', [{ amount: new Decimal('10.00'), reparto }])).toEqual([
        ['cafe', 30, 30],
        ['postre', 20, 10],
        ['pan', 10, 10],
      ])
    })

    it('sin descuentos no viaja ni cuesta lecturas de más', async () => {
      expect(await leer([renglon('cafe', '30.00')], '0.00', [])).toEqual([['cafe', 30, undefined]])
      expect(findMany).not.toHaveBeenCalled()
    })

    it('si leerlo falla, la cuenta se lee igual y va sin el campo', async () => {
      const items = [renglon('cafe', '30.00')]
      await leer(items, '3.00', [])
      findMany.mockRejectedValue(new Error('se cayó la base'))
      const result: any = await orderTpvService.getOrder(VENUE_ID, ORDER_ID)
      expect(result.items).toHaveLength(1)
      expect(result.items[0]).not.toHaveProperty('chargedTotal')
      expect(result.amount_left).toBeDefined()
    })
  })

  // hz:14c40593:D4: lo que vale cada producto y si la cuenta se puede separar se prueba contra Postgres (tests/integration/tpv/
  // cuentaParaSeparar.int.test.ts). Aquí, lo que allá no se puede provocar: que falle esa lectura.
  it('si no se puede saber si se separa, la cuenta abre igual y va como con un SERVIDOR que no lo dice', async () => {
    const reparto = { v: 1, espejo: false, alcance: 'CUENTA', conPromociones: false, renglones: { cafe: 1000 } }
    const cafe = { id: 'cafe', quantity: 1, unitPrice: 100, total: new Decimal('100.00'), createdAt: new Date('2026-07-01T00:00:00Z') }
    findUniqueMock.mockResolvedValue(
      buildOrderFixture({
        contratoDePrecio: 'IVA_INCLUIDO',
        items: [cafe],
        orderDiscounts: [{ id: 'od-1', name: 'Cupón', type: 'PERCENTAGE', amount: new Decimal('10.00'), reparto }],
      }),
    )
    const leer = async () => {
      const { items, noSePuedeSeparar, separadaDe, juntadaCon, amount_left }: any = await orderTpvService.getOrder(VENUE_ID, ORDER_ID)
      return { parteCents: items[0].parteCents, noSePuedeSeparar, separadaDe, juntadaCon, amount_left }
    }
    expect(await leer()).toEqual({ parteCents: 10_300, noSePuedeSeparar: null, separadaDe: null, juntadaCon: null, amount_left: 103 })
    ;(prisma as any).stampReward.findFirst.mockRejectedValueOnce(new Error('se cayó la base'))
    expect(await leer()).toEqual({
      parteCents: null,
      noSePuedeSeparar: undefined,
      separadaDe: null,
      juntadaCon: null,
      amount_left: 103,
    })
    // De cuál salió no se calla: sin saberlo, el aparato que la separó no reconoce su propia cuenta y la podría cobrar otra vez.
    ;(prisma as any).separacionDeCuenta.findFirst.mockRejectedValueOnce(new Error('se cayó la base'))
    await expect(leer()).rejects.toThrow('se cayó la base')
  })

  // hz:2eb4740a:D14: la terminal pone sola la rebaja de un grupo si la cuenta le dice de cuál es su clienta.
  it('🔴 D14: dice de qué grupo es la clienta, y su ficha no viaja (una terminal instalada espera otra forma en `customer`)', async () => {
    findUniqueMock.mockResolvedValue(buildOrderFixture({ customerId: 'lupita', customer: { customerGroup: { id: 'g1', name: 'VIP' } } }))

    const result: any = await orderTpvService.getOrder(VENUE_ID, ORDER_ID)

    expect(result.customerGroup).toEqual({ id: 'g1', name: 'VIP' })
    expect(result).not.toHaveProperty('customer')
    expect(result).not.toHaveProperty('orderCustomers')
    // Sólo su grupo, y sólo si no está eliminado.
    expect(findUniqueMock.mock.calls[0][0].include.customer).toEqual({
      select: { customerGroup: { where: { active: true }, select: { id: true, name: true } } },
    })
  })

  it('D14: sin clienta, sin grupo o con el grupo eliminado (la consulta no lo trae) dice null, no ausente', async () => {
    for (const customer of [null, { customerGroup: null }]) {
      findUniqueMock.mockResolvedValue(buildOrderFixture({ customer }))
      const result: any = await orderTpvService.getOrder(VENUE_ID, ORDER_ID)
      expect(result.customerGroup).toBeNull()
      expect(result).not.toHaveProperty('customer')
    }
  })

  // REGRESSION TESTS — existing shape must survive untouched ────────────────

  it('still computes amount_left, tableName, lastSplitType and paidItemIds', async () => {
    findUniqueMock.mockResolvedValue(
      buildOrderFixture({
        table: { id: 'table-1', number: 5 },
        payments: [
          {
            id: 'pay-1',
            amount: new Decimal('50.00'),
            status: 'COMPLETED',
            type: 'REGULAR',
            splitType: 'EQUALPARTS',
            createdAt: new Date(),
          },
        ],
      }),
    )

    const result: any = await orderTpvService.getOrder(VENUE_ID, ORDER_ID)

    expect(result.amount_left).toBe(53)
    expect(result.tableName).toBe('Mesa 5')
    expect(result.lastSplitType).toBe('EQUALPARTS')
    expect(result.paidItemIds).toEqual([])
  })

  it('hz:80ad6cb1:D2: manda la tarjeta de la cuenta armada por el SERVIDOR (descuento y cargo en su renglón, siempre suma)', async () => {
    findUniqueMock.mockResolvedValue(
      buildOrderFixture({
        orderDiscounts: [{ id: 'od-1', name: '10% cumpleaños', amount: new Decimal('10.00'), createdAt: new Date('2026-07-01T00:00:00Z') }],
      }),
    )

    const result: any = await orderTpvService.getOrder(VENUE_ID, ORDER_ID)

    expect(result.tarjeta).toEqual({
      estado: 'ABIERTA',
      desglose: true,
      renglones: [
        { tipo: 'SUBTOTAL', id: null, etiqueta: 'Subtotal', importe: 100 },
        { tipo: 'DESCUENTO', id: 'od-1', etiqueta: '10% cumpleaños', importe: -10 },
        { tipo: 'CARGO', id: 'osc-1', etiqueta: 'Servicio grupos 8+', importe: 13 },
      ],
      total: 103,
      pagado: 0,
      enCurso: 0,
      restante: 103,
      origenes: [],
      aparatoDeOrigen: null,
    })
    expect(result.amount_left).toBe(103)
    // Una cuenta que no nació de una ronda tardía no cuesta ninguna lectura de más.
    expect((prisma as any).order.findFirst).not.toHaveBeenCalled()
  })

  it('hz:80ad6cb1:D2 (Codex c-plan-b #1, c-r5 #7): la cuenta aparte dice de qué cuentas nació, en UNA consulta por sucursal y aparato', async () => {
    const queryRaw = (prisma as any).$queryRaw as jest.Mock
    queryRaw.mockReset()
    findUniqueMock.mockResolvedValue(buildOrderFixture({ rondaTardiaDeId: 'cuenta-A', rondaTardiaAparato: 'TPV-1' }))
    queryRaw.mockResolvedValue([{ id: 'cuenta-A' }, { id: 'cuenta-A0' }])

    const result: any = await orderTpvService.getOrder(VENUE_ID, ORDER_ID)

    expect(result.tarjeta.origenes).toEqual(['cuenta-A', 'cuenta-A0'])
    expect(result.tarjeta.aparatoDeOrigen).toBe('TPV-1')
    // Una sola consulta, sin importar el largo de la cadena; con la cuenta de inicio, la sucursal (tenant) y el aparato.
    // Lo que hace el SQL (para en otro aparato, en otra sucursal y en un ciclo) se prueba contra Postgres en
    // tests/integration/mesas/rondaTardiaCuentaAparte.integration.test.ts.
    expect(queryRaw).toHaveBeenCalledTimes(1)
    const [, ...valores] = queryRaw.mock.calls[0]
    expect(valores).toEqual(expect.arrayContaining(['cuenta-A', VENUE_ID, 'TPV-1']))
  })

  it('hz:80ad6cb1:D2 (Codex c-r5 #7): una cuenta que no nació de una ronda tardía no consulta nada', async () => {
    const queryRaw = (prisma as any).$queryRaw as jest.Mock
    queryRaw.mockReset()
    findUniqueMock.mockResolvedValue(buildOrderFixture({ rondaTardiaDeId: null, rondaTardiaAparato: null }))

    const result: any = await orderTpvService.getOrder(VENUE_ID, ORDER_ID)

    expect(result.tarjeta.origenes).toEqual([])
    expect(result.tarjeta.aparatoDeOrigen).toBeNull()
    expect(queryRaw).not.toHaveBeenCalled()
  })

  it('hz:80ad6cb1:D2 (Codex c-r4 #6): si buscar los orígenes falla, la cuenta se lee igual y la tarjeta va sin ellos (null)', async () => {
    const queryRaw = (prisma as any).$queryRaw as jest.Mock
    queryRaw.mockReset()
    findUniqueMock.mockResolvedValue(buildOrderFixture({ rondaTardiaDeId: 'cuenta-A', rondaTardiaAparato: 'TPV-1' }))
    queryRaw.mockRejectedValue(new Error('se cayó la base'))

    const result: any = await orderTpvService.getOrder(VENUE_ID, ORDER_ID)

    expect(result.tarjeta.origenes).toBeNull()
    expect(result.tarjeta.aparatoDeOrigen).toBeNull()
    expect(result.tarjeta.origenesIncompletos).toBe(true)
    expect(result.tarjeta.restante).toBeDefined()
  })

  it('hz:80ad6cb1:D2: si la tarjeta no se puede armar, sale null y la lectura con la que se cobra sigue igual', async () => {
    findUniqueMock.mockResolvedValue(
      buildOrderFixture({
        discountAmount: new Decimal('15.00'),
        // Dos filas sin fecha: ordenarlas truena (un dato que no debería existir). La lectura no debe caerse por eso.
        orderDiscounts: [
          { id: 'od-1', name: 'A', amount: new Decimal('10.00') },
          { id: 'od-2', name: 'B', amount: new Decimal('5.00') },
        ],
      }),
    )

    const result: any = await orderTpvService.getOrder(VENUE_ID, ORDER_ID)

    expect(result.tarjeta).toBeNull()
    expect(result.amount_left).toBe(98)
    expect(result.orderDiscounts).toHaveLength(2)
  })

  it('D4: la mesa de $50 con la parte 1 de $25 + $10 de propina responde amount_left = 25 (antes 35)', async () => {
    // Caso medido en la PAX el 12-nov (ORD-1794548257592): el cobro guardó el total CON la propina (60).
    findUniqueMock.mockResolvedValue(
      buildOrderFixture({
        originSystem: 'AVOQADO',
        source: 'TPV',
        externalId: null,
        status: 'CONFIRMED',
        paymentStatus: 'PARTIAL',
        contratoDePrecio: 'IVA_INCLUIDO',
        subtotal: new Decimal('50.00'),
        discountAmount: new Decimal('0.00'),
        serviceChargeAmount: new Decimal('0.00'),
        taxAmount: new Decimal('0.00'),
        tipAmount: new Decimal('10.00'),
        total: new Decimal('60.00'),
        thirdPartyCashDue: null,
        cashTipDue: null,
        orderDiscounts: [],
        serviceCharges: [],
        payments: [
          {
            id: 'pay-1',
            amount: new Decimal('25.00'),
            tipAmount: new Decimal('10.00'),
            status: 'COMPLETED',
            type: 'REGULAR',
            reopenedAmount: null,
            reopenedTipAmount: null,
            splitType: 'CUSTOMAMOUNT',
            createdAt: new Date(),
          },
        ],
      }),
    )

    const result: any = await orderTpvService.getOrder(VENUE_ID, ORDER_ID)

    expect(typeof result.amount_left).toBe('number')
    expect(result.amount_left).toBe(25)
  })

  // D14 (hz:72be07e6:D14): la N86 dijo «Total $35 · Ya pagado −$35 · Restante $10» contra un SERVIDOR local sin D4
  // (fórmula vieja `total − Σ amount`). Se fijan aquí los dos casos de la tarjeta, por el endpoint real.
  const cuentaD14 = (overrides: Record<string, any>) =>
    buildOrderFixture({
      originSystem: 'AVOQADO',
      source: 'TPV',
      externalId: null,
      status: 'COMPLETED',
      contratoDePrecio: 'IVA_INCLUIDO',
      discountAmount: new Decimal('0.00'),
      serviceChargeAmount: new Decimal('0.00'),
      taxAmount: new Decimal('0.00'),
      thirdPartyCashDue: null,
      cashTipDue: null,
      orderDiscounts: [],
      serviceCharges: [],
      ...overrides,
    })
  const pagoD14 = (amount: string, tipAmount: string, splitType: string) => ({
    id: `pay-${amount}`,
    amount: new Decimal(amount),
    tipAmount: new Decimal(tipAmount),
    status: 'COMPLETED',
    type: 'REGULAR',
    reopenedAmount: null,
    reopenedTipAmount: null,
    splitType,
    createdAt: new Date(),
  })

  it('D14: cuenta de $25 pagada completa con $10 de propina (ORD-1794866186857, total 35) → amount_left = 0 (antes 10)', async () => {
    findUniqueMock.mockResolvedValue(
      cuentaD14({
        paymentStatus: 'PAID',
        subtotal: new Decimal('25.00'),
        tipAmount: new Decimal('10.00'),
        total: new Decimal('35.00'),
        payments: [pagoD14('25.00', '10.00', 'FULLPAYMENT')],
      }),
    )

    const result: any = await orderTpvService.getOrder(VENUE_ID, ORDER_ID)

    expect(result.amount_left).toBe(0)
  })

  // La TPV (2.13 a 2.25.1) pinta «Queda por pagar» y «Continuar pagando $0.01» con `remainingBalance`, sin mirar si ya está pagada.
  it('hz:nube0000:na386bd5: pagada con un centavo de menos, a la terminal no le falta nada', async () => {
    findUniqueMock.mockResolvedValue(
      cuentaD14({
        paymentStatus: 'PAID',
        subtotal: new Decimal('20.00'),
        total: new Decimal('20.00'),
        remainingBalance: new Decimal('0.01'),
        payments: [pagoD14('19.99', '0.00', 'FULLPAYMENT')],
      }),
    )

    const result: any = await orderTpvService.getOrder(VENUE_ID, ORDER_ID)

    expect(Number(result.remainingBalance)).toBe(0)
    expect(result.amount_left).toBe(0)
  })

  it.each([
    ['PARTIAL', '0.01'],
    ['PENDING', '0.01'],
    ['PAID', '0.02'],
  ])('hz:nube0000:na386bd5: %s a la que le faltan $%s conserva su saldo', async (paymentStatus, falta) => {
    findUniqueMock.mockResolvedValue(
      cuentaD14({
        paymentStatus,
        subtotal: new Decimal('20.00'),
        total: new Decimal('20.00'),
        remainingBalance: new Decimal(falta),
        payments: [pagoD14(new Decimal('20.00').minus(falta).toFixed(2), '0.00', 'EQUALPARTS')],
      }),
    )

    const result: any = await orderTpvService.getOrder(VENUE_ID, ORDER_ID)

    expect(Number(result.remainingBalance)).toBe(Number(falta))
    expect(result.amount_left).toBe(Number(falta))
  })

  it('D14: cuenta de $200 con un abono de $50 + $10 de propina (total 210) → amount_left = 150 (antes 160)', async () => {
    findUniqueMock.mockResolvedValue(
      cuentaD14({
        status: 'CONFIRMED',
        paymentStatus: 'PARTIAL',
        subtotal: new Decimal('200.00'),
        tipAmount: new Decimal('10.00'),
        total: new Decimal('210.00'),
        payments: [pagoD14('50.00', '10.00', 'CUSTOMAMOUNT')],
      }),
    )

    const result: any = await orderTpvService.getOrder(VENUE_ID, ORDER_ID)

    expect(result.amount_left).toBe(150)
  })

  it('still throws NotFoundError when the order does not exist', async () => {
    findUniqueMock.mockResolvedValue(null)

    await expect(orderTpvService.getOrder(VENUE_ID, 'missing-order')).rejects.toThrow('Order not found')
  })

  it('still includes the pre-existing relations (items, payments, createdBy, servedBy, table)', async () => {
    findUniqueMock.mockResolvedValue(buildOrderFixture())

    await orderTpvService.getOrder(VENUE_ID, ORDER_ID)

    const callArg = findUniqueMock.mock.calls[0][0]
    expect(callArg.include).toMatchObject({
      items: expect.anything(),
      payments: expect.anything(),
      createdBy: expect.anything(),
      servedBy: expect.anything(),
      table: expect.anything(),
    })
  })

  it('still scopes the lookup by venueId (tenant isolation)', async () => {
    findUniqueMock.mockResolvedValue(buildOrderFixture())

    await orderTpvService.getOrder(VENUE_ID, ORDER_ID)

    const callArg = findUniqueMock.mock.calls[0][0]
    expect(callArg.where).toMatchObject({ id: ORDER_ID, venueId: VENUE_ID })
  })
})
