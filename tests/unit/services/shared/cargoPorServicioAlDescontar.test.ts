/**
 * 🔴 MONEY — aplicar un descuento NO puede tirar el cargo por servicio del total guardado.
 *
 * Hallazgo de la revisión del 2026-09-03 (PREEXISTENTE, no lo introdujo este plan): los tres
 * caminos que APLICAN un descuento escribían
 *
 *     Order.total = Math.max(0, subtotal − descuento + impuesto + propina)
 *
 * omitiendo `serviceChargeAmount`. El schema es explícito sobre ese campo: «A DIFERENCIA de la
 * propina, esto es INGRESO GRAVABLE del negocio: SUMA al total y entra al corte y al CFDI».
 * Consecuencia: descontar $20 sobre una cuenta de $100 con $15 de cargo por servicio dejaba
 * `total = 80` en vez de `95` — el negocio regalaba su cargo— hasta que un cobro posterior
 * recalculaba el total por otro camino y lo «arreglaba». Si nadie cobraba por ahí, el corte y
 * el CFDI salían con el número corto.
 *
 * El camino gemelo que QUITA un descuento (`removeDiscountFromOrder`) ya se arregló en agosto,
 * reproducido en hardware (NEXGO, 2026-08-06): $35 → $55 aterrizaba en $35. Los tres de
 * APLICAR se quedaron con la fórmula vieja.
 *
 * Además el `Math.max(0, …)` envolvía impuesto y propina, al revés de la regla canónica
 * (`computeOrderBalance`, `payment.tpv.service.ts`): el clamp cubre SÓLO la mercancía —lo único
 * que un descuento excedente puede volver negativo—; propina, cargo por servicio e impuesto se
 * suman FUERA, porque no son mercancía y un descuento no debe comérselos.
 *
 * Estas pruebas ejercitan las FUNCIONES REALES, no un espejo de su fórmula: un espejo sigue en
 * verde mientras el servicio se rompe debajo; por eso se retiró la réplica `orderTotal.negative.test.ts`.
 */

import { applyCouponCode } from '../../../../src/services/tpv/discount.tpv.service'
import {
  applyDiscountToOrder,
  applyManualDiscount,
  removeDiscountFromOrder,
} from '../../../../src/services/dashboard/discountEngine.service'
import { computeStoredOrderTotal, computeOrderBalance } from '../../../../src/services/shared/orderBalance'
import * as couponService from '../../../../src/services/dashboard/coupon.dashboard.service'
import { prismaMock } from '../../../__helpers__/setup'
import { Decimal } from '@prisma/client/runtime/library'
import type { DiscountType } from '@prisma/client'

jest.mock('../../../../src/services/dashboard/coupon.dashboard.service', () => ({
  validateCouponCode: jest.fn(),
}))
const validateCouponCode = couponService.validateCouponCode as jest.Mock

/** P12: las llaves que `computeStoredOrderTotal` exige; casos sin impuesto (IVA incluido, 0) y con IVA que va aparte. */
const SIN_IVA = { contratoDePrecio: 'IVA_INCLUIDO', taxAmount: 0, status: 'PENDING' } as const
const IVA_APARTE = { contratoDePrecio: 'IVA_APARTE', status: 'PENDING' } as const

/** Una cuenta de $100 con $15 de cargo por servicio: el caso que destapa el defecto. */
const ordenConCargo = (overrides: Record<string, any> = {}) => ({
  id: 'order-sc',
  venueId: 'venue-1',
  customerId: null,
  paymentStatus: 'PENDING',
  subtotal: new Decimal(100),
  discountAmount: new Decimal(0),
  taxAmount: new Decimal(0),
  serviceChargeAmount: new Decimal(15),
  tipAmount: new Decimal(0),
  total: new Decimal(115),
  paidAmount: new Decimal(0),
  items: [],
  orderDiscounts: [],
  ...overrides,
})

/**
 * La regla de catálogo de la que salió cada cálculo: el camino de catálogo la re-evalúa bajo el
 * candado de la orden, así que la prueba siembra la regla real en vez de confiar en el cálculo.
 */
const reglaDeCatalogo = (overrides: Record<string, any> = {}) => ({
  id: 'd-1',
  venueId: 'venue-1',
  name: 'Promo',
  type: 'FIXED_AMOUNT' as DiscountType,
  value: new Decimal(20),
  scope: 'ORDER',
  targetItemIds: [],
  targetCategoryIds: [],
  targetModifierIds: [],
  targetModifierGroupIds: [],
  customerGroupId: null,
  isAutomatic: false,
  priority: 0,
  minPurchaseAmount: null,
  maxDiscountAmount: null,
  minQuantity: null,
  buyQuantity: null,
  getQuantity: null,
  getDiscountPercent: null,
  buyItemIds: [],
  getItemIds: [],
  validFrom: null,
  validUntil: null,
  daysOfWeek: [],
  timeFrom: null,
  timeUntil: null,
  maxTotalUses: null,
  maxUsesPerCustomer: null,
  currentUses: 0,
  isStackable: false,
  stackPriority: 0,
  requiresApproval: false,
  applyBeforeTax: false,
  active: true,
  ...overrides,
})

/**
 * Cortesía de catálogo: 100% de la base, «antes de impuestos». Hasta D16 el motor le restaba un 0.16 fijo; desde D16, en
 * una orden sin contrato `IVA_APARTE` (como éstas), su reducción es 0.
 */
const cortesiaDeCatalogo = () =>
  reglaDeCatalogo({ id: 'd-comp', name: 'Cortesía', type: 'COMP' as DiscountType, value: new Decimal(100), applyBeforeTax: true })

/** Lo último que se escribió en `Order` — donde vive el total guardado. */
const totalGuardado = (): number => {
  const calls = prismaMock.order.update.mock.calls
  return calls[calls.length - 1][0].data.total
}

/** El cargo por servicio que quedó guardado en la orden (el snapshot que lee el cobro). */
const cargoGuardado = (): number => {
  const calls = prismaMock.order.update.mock.calls
  return calls[calls.length - 1][0].data.serviceChargeAmount
}

/** Un cargo de MONTO FIJO: no depende de la base, se respeta tal cual. */
const filaFija = (amount: number) => ({
  id: 'sc-fijo',
  orderId: 'order-sc',
  name: 'Descorche',
  type: 'FIXED_AMOUNT',
  value: new Decimal(amount),
  amount: new Decimal(amount),
})

/** Un cargo PORCENTUAL: se recalcula sobre la base (subtotal − descuentos). */
const filaPorcentual = (value: number, amount: number) => ({
  id: 'sc-pct',
  orderId: 'order-sc',
  name: 'Servicio',
  type: 'PERCENTAGE',
  value: new Decimal(value),
  amount: new Decimal(amount),
})

beforeEach(() => {
  jest.clearAllMocks()
  prismaMock.$transaction.mockImplementation(async (cb: (tx: typeof prismaMock) => Promise<any>) => cb(prismaMock))
  // D1 (hz:bfdfe409:D1): el descuento pregunta por el abono leyendo los cobros (`payment.groupBy`); aquí la cuenta no tiene ninguno.
  prismaMock.payment.groupBy.mockResolvedValue([] as never)
  // Todo escritor toma el candado canónico de la orden (SELECT … FOR UPDATE): la fila existe.
  prismaMock.$queryRaw.mockResolvedValue([{ id: 'order-sc' }] as never)
  prismaMock.discount.findMany.mockResolvedValue([reglaDeCatalogo()] as never)
  // D5: aplicar un cupón aparta su uso bajo el candado del descuento y relee sus contadores (aquí, sin límites).
  prismaMock.couponCode.findFirst.mockResolvedValue({
    currentUses: 0,
    maxUses: null,
    maxUsesPerCustomer: null,
    discount: { id: 'd-1', currentUses: 0, maxTotalUses: null, maxUsesPerCustomer: null },
  } as never)
  prismaMock.orderDiscount.create.mockResolvedValue({ id: 'od-1' } as never)
  prismaMock.order.update.mockResolvedValue({} as never)
  prismaMock.discount.update.mockResolvedValue({} as never)
  // 🔴 Las FILAS son la verdad del cargo; el snapshot de la orden es una copia derivada.
  // El default trae una fila de monto fijo que coincide con `ordenConCargo()`: un cargo que
  // existe, existe como fila. Las pruebas del recálculo montan una fila PORCENTUAL.
  prismaMock.orderServiceCharge.findMany.mockResolvedValue([filaFija(15)] as never)
  prismaMock.orderServiceCharge.update.mockResolvedValue({} as never)
})

describe('Aplicar un descuento conserva el cargo por servicio en el total guardado', () => {
  // ── Sitio 1: applyCouponCode (src/services/tpv/discount.tpv.service.ts) ──────────────
  it('cupón de $20 sobre una cuenta de $100 + $15 de cargo deja total $95, no $80', async () => {
    prismaMock.order.findUnique.mockResolvedValue(ordenConCargo() as never)
    validateCouponCode.mockResolvedValue({
      valid: true,
      coupon: {
        id: 'cc-1',
        code: 'PROMO20',
        discount: { id: 'd-1', name: 'Promo', type: 'FIXED_AMOUNT' as DiscountType, value: 20, scope: 'ORDER', maxDiscountAmount: null },
      },
    })

    const result = await applyCouponCode('venue-1', 'order-sc', 'PROMO20', 'sv-1')

    expect(result.success).toBe(true)
    // 100 − 20 = 80 de mercancía + 15 de cargo por servicio = 95
    expect(totalGuardado()).toBe(95)
    expect(result.newOrderTotal).toBe(95)
  })

  // ── Sitio 2: applyDiscountToOrder (src/services/dashboard/discountEngine.service.ts) ──
  it('descuento del catálogo de $20 deja total $95, no $80', async () => {
    prismaMock.order.findUnique.mockResolvedValue(ordenConCargo() as never)

    const result = await applyDiscountToOrder('order-sc', {
      discountId: 'd-1',
      name: 'Promo',
      type: 'FIXED_AMOUNT' as DiscountType,
      value: 20,
      amount: 20,
      taxReduction: 0,
      applicableItems: [],
      isAutomatic: false,
      requiresApproval: false,
    } as any)

    expect(result.success).toBe(true)
    expect(totalGuardado()).toBe(95)
    expect(result.newOrderTotal).toBe(95)
  })

  // ── Sitio 3: applyManualDiscount (src/services/dashboard/discountEngine.service.ts) ───
  it('descuento manual de $20 deja total $95, no $80', async () => {
    prismaMock.order.findUnique.mockResolvedValue(ordenConCargo() as never)

    const result = await applyManualDiscount('order-sc', 'FIXED_AMOUNT' as DiscountType, 20, 'Cortesía parcial', 'staff-1')

    expect(result.success).toBe(true)
    expect(totalGuardado()).toBe(95)
    expect(result.newOrderTotal).toBe(95)
  })

  // ── El gemelo que ya estaba bien: quitar un descuento (regresión, no debe romperse) ───
  it('quitar un descuento sigue conservando el cargo (el arreglo de agosto no se pierde)', async () => {
    prismaMock.orderDiscount.findFirst.mockResolvedValue({
      id: 'od-1',
      orderId: 'order-sc',
      discountId: null,
      amount: new Decimal(20),
      taxReduction: new Decimal(0),
      name: 'Promo',
    } as never)
    prismaMock.order.findUnique.mockResolvedValue(ordenConCargo({ discountAmount: new Decimal(20), total: new Decimal(95) }) as never)
    prismaMock.orderDiscount.delete.mockResolvedValue({} as never)

    const result = await removeDiscountFromOrder('order-sc', 'od-1')

    expect(result.success).toBe(true)
    // 100 de mercancía + 15 de cargo = 115
    expect(totalGuardado()).toBe(115)
  })
})

describe('El siguiente cobro NO tiene que ARREGLAR el total', () => {
  /**
   * Aquí se disimulaba el defecto: `recordOrderPayment` recalcula el total con la aritmética
   * canónica —que SÍ suma el cargo— así que el primer cobro reparaba el número y nadie veía
   * nada. Esta prueba fija que lo guardado por el descuento ya coincide con lo que el cobro
   * calcularía, de modo que el cobro no tenga que corregir dinero.
   *
   * ⚠️ Se compara con `taxAmount = 0`, que es el caso mexicano normal (el precio en pantalla ya
   * lleva el IVA). Los tres caminos de descuento SUMAN además `taxAmount` y la aritmética
   * canónica no: esa divergencia es PREEXISTENTE y queda fuera de este trabajo.
   */
  it('lo que guarda el descuento es ya lo que calcularía el cobro', async () => {
    prismaMock.order.findUnique.mockResolvedValue(ordenConCargo() as never)

    await applyManualDiscount('order-sc', 'FIXED_AMOUNT' as DiscountType, 20, 'Promo', 'staff-1')

    const guardado = prismaMock.order.update.mock.calls.at(-1)![0].data
    const balanceAlCobrar = computeOrderBalance(
      {
        subtotal: 100,
        discountAmount: guardado.discountAmount,
        serviceChargeAmount: 15,
        contratoDePrecio: 'IVA_INCLUIDO',
        taxAmount: 0,
        status: 'PENDING',
      },
      [], // todavía nadie ha pagado
    )

    expect(balanceAlCobrar.total.toNumber()).toBe(guardado.total)
  })
})

describe('computeStoredOrderTotal — el clamp cubre SÓLO la mercancía', () => {
  it('suma los cuatro conceptos sobre la mercancía descontada', () => {
    expect(
      computeStoredOrderTotal({
        subtotal: 100,
        discountAmount: 20,
        contratoDePrecio: 'IVA_APARTE',
        taxAmount: 5,
        status: 'PENDING',
        serviceChargeAmount: 15,
        tipAmount: 10,
      }).toNumber(),
    ).toBe(110)
  })

  it('🔴 un descuento excedente se come la mercancía, NUNCA el cargo ni la propina', () => {
    // Caso M13: subtotal 253 con 278.30 descontados. Mercancía a 0, no a −25.30.
    // Con el clamp mal puesto —envolviendo todo— daría 54.70, o sea $25.30 robados
    // al cargo por servicio y a la propina del mesero.
    expect(
      computeStoredOrderTotal({ ...SIN_IVA, subtotal: 253, discountAmount: 278.3, serviceChargeAmount: 30, tipAmount: 50 }).toNumber(),
    ).toBe(80)
  })

  it('sin cargos, es la mercancía a secas', () => {
    expect(computeStoredOrderTotal({ ...SIN_IVA, subtotal: 45 }).toNumber()).toBe(45)
    expect(computeStoredOrderTotal({ ...SIN_IVA, subtotal: 100, discountAmount: 25.5 }).toNumber()).toBe(74.5)
  })

  it('en decimales exactos: 0.1 + 0.2 no deja residuo', () => {
    expect(computeStoredOrderTotal({ ...SIN_IVA, subtotal: 0.1, serviceChargeAmount: 0.2 }).toNumber()).toBe(0.3)
  })

  it('la aritmética canónica del saldo NO suma el impuesto de una orden con IVA INCLUIDO, aunque la orden lo traiga', () => {
    // Guarda contra una fuga: con IVA incluido (en México el precio ya lo trae) sumar el `taxAmount` lo cobraría dos veces.
    // Desde P12 el saldo SÍ suma el IVA que va aparte (orderBalance.test.ts); con IVA incluido, nunca.
    const balance = computeOrderBalance(
      { subtotal: 100, discountAmount: 0, serviceChargeAmount: 15, contratoDePrecio: 'IVA_INCLUIDO', taxAmount: 16, status: 'PENDING' },
      [],
    )
    expect(balance.total.toNumber()).toBe(115)
  })
})

describe('🔴 Un impuesto NEGATIVO nunca resta de la cuenta (regresión de esta misma tarea)', () => {
  /**
   * Quitar el `Math.max(0, …)` que envolvía TODO arregló la mercancía y destapó el impuesto,
   * que también podía quedar negativo — y eso SÍ ocurría en el camino vivo de la TPV hasta D16:
   *
   *   `applyPredefinedDiscount` (tpv/discount.tpv.service.ts) → `evaluateAutomaticDiscounts`
   *   → `calculateDiscountAmount`, donde `applyBeforeTax` es `true` por default (schema :7577;
   *   los 17 descuentos del sistema lo tienen así) y `estimateAverageTaxRate()` devolvía un
   *   **0.16 fijo sin mirar la orden**. De ahí `taxReduction = monto × 0.16`, y con
   *   `order.taxAmount − taxReduction` bastaba que la reducción superara al impuesto de la orden
   *   para que quedara negativo.
   *
   * Desde D16 (IVA por producto, B2b) el motor ya no resta un 16 % fijo: sin contrato
   * `IVA_APARTE` la reducción es 0, y con él se topa al impuesto que la orden trae. Las dos
   * primeras pruebas de abajo siguen verdes por eso (y pasan la reducción precalculada de antes,
   * que el motor ya no usa). El clamp se queda por las órdenes VIEJAS que quedaron guardadas en
   * negativo: en producción 31,775 de 45,503 órdenes tienen `taxAmount` distinto de cero (máx.
   * $11,288.16); lo cubre «una orden con el impuesto YA guardado en negativo…» y las dos puras.
   *
   * Un `Order.total` negativo RESTA del corte del día: es la forma exacta del caso M13 que
   * este repo ya reprodujo en hardware.
   *
   * 🔑 Se clampa la CONTRIBUCIÓN del impuesto al total, no el `taxAmount` que se persiste.
   * Persistirlo clampado rompería el viaje de ida y vuelta: `removeDiscountFromOrder` devuelve
   * `+ taxReduction` sin tope, así que un impuesto guardado en 0 volvería a subir a +40.48 —
   * impuesto inventado que el cliente nunca pagó. Qué significa un `taxAmount` negativo
   * guardado es una raíz PREEXISTENTE y va en su propia tarea.
   */
  // Estas órdenes son sobre el IMPUESTO, no sobre el cargo: la mayoría no tiene cargo, así
  // que tampoco tiene filas. La que sí lo tiene monta la suya.
  beforeEach(() => {
    prismaMock.orderServiceCharge.findMany.mockResolvedValue([] as never)
  })

  it('🔴 cortesía de $253 sobre una cuenta con impuesto 0: total 0, NUNCA −40.48', async () => {
    prismaMock.discount.findMany.mockResolvedValue([cortesiaDeCatalogo()] as never)
    prismaMock.order.findUnique.mockResolvedValue(
      ordenConCargo({ subtotal: new Decimal(253), serviceChargeAmount: new Decimal(0), total: new Decimal(253) }) as never,
    )

    const result = await applyDiscountToOrder(
      'order-sc',
      {
        discountId: 'd-comp',
        name: 'Cortesía',
        type: 'COMP' as DiscountType,
        value: 100,
        amount: 253,
        taxReduction: 40.48, // 253 × 0.16, el 0.16 fijo de antes de D16; el motor re-evalúa bajo el candado y no la usa
        applicableItems: [],
        isAutomatic: false,
        requiresApproval: false,
      } as any,
      undefined,
      undefined,
      undefined,
      true,
    ) // D1: con permiso de cortesía; aquí se prueba el impuesto

    expect(result.success).toBe(true)
    expect(totalGuardado()).toBe(0)
    expect(result.newOrderTotal).toBe(0)
  })

  it('un impuesto negativo tampoco se come el cargo por servicio ni la propina', async () => {
    prismaMock.discount.findMany.mockResolvedValue([cortesiaDeCatalogo()] as never)
    prismaMock.order.findUnique.mockResolvedValue(
      ordenConCargo({
        subtotal: new Decimal(253),
        serviceChargeAmount: new Decimal(100),
        tipAmount: new Decimal(20),
        // (su fila va justo debajo)
        total: new Decimal(373),
      }) as never,
    )
    // Esta orden SÍ trae cargo ($100), así que trae su fila.
    prismaMock.orderServiceCharge.findMany.mockResolvedValue([filaFija(100)] as never)

    const result = await applyDiscountToOrder(
      'order-sc',
      {
        discountId: 'd-comp',
        name: 'Cortesía',
        type: 'COMP' as DiscountType,
        value: 100,
        amount: 253,
        taxReduction: 40.48,
        applicableItems: [],
        isAutomatic: false,
        requiresApproval: false,
      } as any,
      undefined,
      undefined,
      undefined,
      true,
    ) // D1: con permiso de cortesía; aquí se prueba el impuesto

    expect(result.success).toBe(true)
    // Mercancía 0 + impuesto 0 (no −40.48) + cargo 100 + propina 20
    expect(totalGuardado()).toBe(120)
  })

  it('una orden con el impuesto YA guardado en negativo tampoco produce un total negativo', async () => {
    // El estado que deja hoy `applyDiscountToOrder`: persiste `taxAmount: -40.48` sin clamp, y
    // los otros dos caminos lo leen tal cual desde la orden.
    prismaMock.order.findUnique.mockResolvedValue(
      ordenConCargo({
        subtotal: new Decimal(50),
        serviceChargeAmount: new Decimal(0),
        taxAmount: new Decimal(-40.48),
        total: new Decimal(9.52),
      }) as never,
    )

    // hz:e0b12f00:D1: deja en $0 los productos, así que va con permiso de cortesía (9º argumento).
    const result = await applyManualDiscount(
      'order-sc',
      'FIXED_AMOUNT' as DiscountType,
      50,
      'Cortesía',
      'staff-1',
      undefined,
      undefined,
      undefined,
      true,
    )

    expect(result.success).toBe(true)
    expect(totalGuardado()).toBe(0)
  })

  it('el impuesto POSITIVO sigue sumando al total, igual que siempre', () => {
    // El clamp del impuesto no puede convertirse en «el impuesto ya no cuenta».
    expect(computeStoredOrderTotal({ ...IVA_APARTE, subtotal: 100, discountAmount: 0, taxAmount: 16 }).toNumber()).toBe(116)
  })

  it('la contribución del impuesto se clampa por separado, sin tocar la mercancía', () => {
    // 100 de mercancía + 0 (no −30) = 100. Combinar los dos clamps daría 70.
    expect(computeStoredOrderTotal({ ...IVA_APARTE, subtotal: 100, discountAmount: 0, taxAmount: -30 }).toNumber()).toBe(100)
  })
})

// ── El defecto que quedaba vivo en los CUATRO caminos de descuento ────────────
/**
 * 🔴 MONEY — un cargo por servicio PORCENTUAL se mueve CON la base (subtotal − descuentos).
 *
 * Estos cuatro caminos pasaban a `computeStoredOrderTotal` el SNAPSHOT congelado
 * `Order.serviceChargeAmount`, así que al mover el descuento el cargo se quedaba con el
 * importe viejo. Es el mismo defecto que se cerró el 2026-09-03 en los tres caminos de la
 * TPV (`compItems`, `applyDiscount`, `voidItems`), confirmado aquí por una auditoría de Codex.
 *
 * Las pruebas de arriba no lo veían porque TODAS usan un cargo de monto fijo: el recálculo
 * sólo se observa con una fila PORCENTUAL de por medio.
 */
describe('🔴 cargo por servicio PORCENTUAL: se recalcula sobre la base nueva', () => {
  it('applyCouponCode: $100 con 15% y cupón de $20 deja total $92, no $95', async () => {
    prismaMock.order.findUnique.mockResolvedValue(ordenConCargo() as never)
    prismaMock.orderServiceCharge.findMany.mockResolvedValue([filaPorcentual(15, 15)] as never)
    validateCouponCode.mockResolvedValue({
      valid: true,
      coupon: {
        id: 'cc-1',
        code: 'PROMO20',
        discount: { id: 'd-1', name: 'Promo', type: 'FIXED_AMOUNT' as DiscountType, value: 20, scope: 'ORDER', maxDiscountAmount: null },
      },
    })

    const result = await applyCouponCode('venue-1', 'order-sc', 'PROMO20', 'sv-1')

    // base = 100 − 20 = 80 → 15% = 12 → total 92. Con el snapshot congelado: 95.
    expect(result.success).toBe(true)
    expect(cargoGuardado()).toBe(12)
    expect(totalGuardado()).toBe(92)
  })

  it('applyDiscountToOrder: el nuevo cargo se PERSISTE en la orden, no sólo en el total', async () => {
    prismaMock.order.findUnique.mockResolvedValue(ordenConCargo() as never)
    prismaMock.orderServiceCharge.findMany.mockResolvedValue([filaPorcentual(15, 15)] as never)

    const result = await applyDiscountToOrder('order-sc', {
      discountId: 'd-1',
      name: 'Promo',
      type: 'FIXED_AMOUNT' as DiscountType,
      value: 20,
      amount: 20,
      taxReduction: 0,
      applicableItems: [],
      isAutomatic: false,
      requiresApproval: false,
    } as never)

    // Sin persistir el snapshot el arreglo sería cosmético: `computeOrderBalance` —lo que de
    // verdad se cobra— lee `Order.serviceChargeAmount`, no las filas.
    expect(result.success).toBe(true)
    expect(cargoGuardado()).toBe(12)
    expect(totalGuardado()).toBe(92)
  })

  it('applyManualDiscount: un descuento manual también mueve el cargo', async () => {
    prismaMock.order.findUnique.mockResolvedValue(ordenConCargo() as never)
    prismaMock.orderServiceCharge.findMany.mockResolvedValue([filaPorcentual(15, 15)] as never)

    const result = await applyManualDiscount('order-sc', 'FIXED_AMOUNT' as DiscountType, 20, 'Cortesía parcial', 'staff-1')

    expect(result.success).toBe(true)
    expect(cargoGuardado()).toBe(12)
    expect(totalGuardado()).toBe(92)
  })

  it('🔴 removeDiscountFromOrder: al QUITAR el descuento la base sube y el cargo SUBE con ella', async () => {
    // La dirección contraria a los otros tres: aquí el snapshot congelado dejaba el total
    // BAJO y el negocio cobraba de MENOS.
    prismaMock.orderDiscount.findFirst.mockResolvedValue({
      id: 'od-1',
      orderId: 'order-sc',
      discountId: null,
      amount: new Decimal(20),
      taxReduction: new Decimal(0),
      name: 'Promo',
    } as never)
    prismaMock.order.findUnique.mockResolvedValue(
      ordenConCargo({ discountAmount: new Decimal(20), serviceChargeAmount: new Decimal(12), total: new Decimal(92) }) as never,
    )
    prismaMock.orderDiscount.delete.mockResolvedValue({} as never)
    prismaMock.orderServiceCharge.findMany.mockResolvedValue([filaPorcentual(15, 12)] as never)

    const result = await removeDiscountFromOrder('order-sc', 'od-1')

    // base vuelve a 100 → 15% = 15 → total 115. Con el snapshot congelado: 112.
    expect(result.success).toBe(true)
    expect(cargoGuardado()).toBe(15)
    expect(totalGuardado()).toBe(115)
  })

  it('un cargo de MONTO FIJO no se toca aunque cambie la base', async () => {
    prismaMock.order.findUnique.mockResolvedValue(ordenConCargo({ serviceChargeAmount: new Decimal(50) }) as never)
    prismaMock.orderServiceCharge.findMany.mockResolvedValue([filaFija(50)] as never)

    await applyManualDiscount('order-sc', 'FIXED_AMOUNT' as DiscountType, 20, 'Promo', 'staff-1')

    expect(cargoGuardado()).toBe(50)
    expect(totalGuardado()).toBe(130) // 80 de mercancía + 50 de descorche
    expect(prismaMock.orderServiceCharge.update).not.toHaveBeenCalled()
  })

  it('🔴 SIN filas el cargo es 0: un snapshot huérfano no se conserva', async () => {
    prismaMock.order.findUnique.mockResolvedValue(ordenConCargo() as never)
    prismaMock.orderServiceCharge.findMany.mockResolvedValue([] as never)

    await applyManualDiscount('order-sc', 'FIXED_AMOUNT' as DiscountType, 20, 'Promo', 'staff-1')

    expect(cargoGuardado()).toBe(0)
    expect(totalGuardado()).toBe(80)
  })
})

describe('🔴 la base del cargo va a centavos ANTES del % (Codex r1 #11 de «Anular producto»)', () => {
  it('25.02 + 25.33 sumados en Number (50.349999999999994) dan base 50.35 y 10 % = 5.04, no 5.03', async () => {
    const { baseDeCargos, recalcularCargosPorServicio } = await import('../../../../src/services/shared/serviceCharges')
    const suma = 25.02 + 25.33
    expect(suma).not.toBe(50.35) // el residuo de Number que causaba el centavo
    const base = baseDeCargos(suma, 0)
    expect(base.toFixed(2)).toBe('50.35')
    const update = jest.fn()
    const db = {
      orderServiceCharge: {
        findMany: jest.fn(async () => [{ id: 'c1', type: 'PERCENTAGE', value: new Decimal(10), amount: new Decimal(0) }]),
        update,
      },
    }
    expect(await recalcularCargosPorServicio(db as any, 'o1', base)).toBe(5.04)
    expect(update.mock.calls[0][0].data.amount.toFixed(2)).toBe('5.04')
  })

  it('una base ya en centavos no cambia, y una negativa sigue en 0', async () => {
    const { baseDeCargos } = await import('../../../../src/services/shared/serviceCharges')
    expect(baseDeCargos(new Decimal('100.00'), new Decimal('89.95')).toFixed(2)).toBe('10.05')
    expect(baseDeCargos(10, 25).toFixed(2)).toBe('0.00')
  })
})

// Una aplicación, importes por producto (founder, 21-dic-2026, «T-S»): docs/superpowers/specs/2026-12-20-separar-cuenta-un-solo-camino-design.md
describe('🔴 un cargo partido lee TODA su cuenta y nunca cobra de menos por un tope (fix round 1 de la Task 4, Task 6c)', () => {
  /** Un monto fijo guarda sus centavos sin base: valen siempre. */
  const cargoPartido = (renglones: Record<string, { cents: number; base: number }>, type = 'PERCENTAGE') => ({
    id: 'c1',
    type,
    value: new Decimal(10),
    amount: new Decimal(Object.values(renglones).reduce((s, x) => s + x.cents, 0)).div(100),
    renglones: Object.fromEntries(Object.entries(renglones).map(([id, x]) => [id, { ...x, base: type === 'PERCENTAGE' ? x.base : null }])),
  })

  it('lee los renglones que cobran (sin cortesía) y suma lo guardado de los vivos más el % de lo que llegó después', async () => {
    const { recalcularCargosPorServicio } = await import('../../../../src/services/shared/serviceCharges')
    // El Pozole está en cortesía (la consulta no lo trae); la Cerveza de $100 llegó después y lleva su 10 % de descuento: base $90.
    const findMany = jest.fn(async () => [
      { id: 'refresco', total: new Decimal(40) },
      { id: 'cerveza', total: new Decimal(100) },
    ])
    const con = (type: string) => ({
      orderServiceCharge: {
        findMany: jest.fn(async () => [cargoPartido({ refresco: { cents: 360, base: 3600 }, pozole: { cents: 810, base: 8100 } }, type)]),
        update: jest.fn(),
      },
      orderItem: { findMany },
      orderDiscount: {
        findMany: jest.fn(async () => [
          { reparto: { v: 1, alcance: 'DIRIGIDO', conPromociones: null, espejo: false, renglones: { refresco: 400, cerveza: 1000 } } },
        ]),
      },
    })
    expect(await recalcularCargosPorServicio(con('PERCENTAGE') as any, 'o1', 0)).toBe(12.6)
    expect(await recalcularCargosPorServicio(con('FIXED_AMOUNT') as any, 'o1', 0)).toBe(11.7) // un monto fijo no cambia: es de toda la cuenta
    const arg = (findMany.mock.calls[0] as unknown[])[0] as { where: Record<string, unknown>; take: number }
    expect(arg.where).toEqual({ orderId: 'o1', isCortesia: false })
    expect(arg.take).toBe(2001)
  })

  it('una cuenta de más de 2000 renglones lanza en vez de cobrar de menos', async () => {
    const { recalcularCargosPorServicio } = await import('../../../../src/services/shared/serviceCharges')
    const db = {
      orderServiceCharge: { findMany: jest.fn(async () => [cargoPartido({ r0: { cents: 1, base: 10 } })]), update: jest.fn() },
      orderItem: { findMany: jest.fn(async () => Array.from({ length: 2001 }, (_, i) => ({ id: `r${i}`, total: new Decimal(1) }))) },
      orderDiscount: { findMany: jest.fn(async () => []) },
    }
    await expect(recalcularCargosPorServicio(db as any, 'o1', 0)).rejects.toThrow(/renglones/)
    expect(db.orderServiceCharge.update).not.toHaveBeenCalled()
  })
})
