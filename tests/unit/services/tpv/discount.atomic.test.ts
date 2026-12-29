/** Plan3b T3: transaction and global clients deliberately disagree. */
// Pedidos en línea fase 2 (T8): las guardas de pedidos con tarjeta leen `onlineOrder`, que los `tx` a mano de esta suite no traen.
// Esta suite prueba otra cosa; las guardas se prueban en `online-ordering/card/guards.test.ts` y `cardGuards.integration.test.ts`.
jest.mock('@/services/online-ordering/card/guards', () => ({
  ...jest.requireActual('@/services/online-ordering/card/guards'),
  findCardOnlineOrderInTx: jest.fn(async () => null),
  isCardOnlineOrderInTx: jest.fn(async () => false),
  assertNotCardOnlineOrderInTx: jest.fn(async () => undefined),
  assertCardOrderMoneyFrozenInTx: jest.fn(async () => undefined),
  avisarCobroDobleSobrePedidoConTarjeta: jest.fn(async () => undefined),
}))
jest.mock('@/utils/prismaClient', () => ({ __esModule: true, default: { $transaction: jest.fn() } }))
jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))
import { Prisma } from '@prisma/client'
// Tarjetas de regalo: este doble de transacción no modela sobres; la guardia de cuentas de tarjetas tiene su propia
// suite (tests/unit/services/giftCards/cuentaDeTarjetas.test.ts y la integración de la cuenta).
jest.mock('@/services/giftCards/cuentaDeTarjetas', () => ({
  ...jest.requireActual('@/services/giftCards/cuentaDeTarjetas'),
  rechazarSiEsCuentaDeTarjetas: jest.fn().mockResolvedValue(undefined),
  esCuentaDeTarjetasEnTx: jest.fn().mockResolvedValue(false),
  desactivarSobresPendientesDeCuentaEnTx: jest.fn().mockResolvedValue({ desactivados: [] }),
}))
import prisma from '@/utils/prismaClient'
import * as tpv from '@/services/tpv/discount.tpv.service'
import * as engine from '@/services/dashboard/discountEngine.service'
import * as repartoTx from '@/services/shared/repartoDescuentoTx'
import { logAction } from '@/services/dashboard/activity-log.service'
import { nuevoRepartoDirigido } from '@/services/shared/repartoDescuento'

const globalDb = prisma as any
let tx: any
let creada: any
const discount = {
  id: 'discount',
  venueId: 'venue',
  name: 'Ten',
  type: 'PERCENTAGE',
  value: 10,
  scope: 'ORDER',
  active: true,
  isAutomatic: true,
  isStackable: true,
  priority: 0,
  stackPriority: 0,
  requiresApproval: false,
  applyBeforeTax: true,
  targetItemIds: [],
  targetCategoryIds: [],
  targetModifierIds: [],
  targetModifierGroupIds: [],
  buyItemIds: [],
  getItemIds: [],
  customerGroupId: null,
  minPurchaseAmount: null,
  maxDiscountAmount: null,
  minQuantity: null,
  buyQuantity: null,
  getQuantity: null,
  getDiscountPercent: null,
  validFrom: null,
  validUntil: null,
  daysOfWeek: [],
  timeFrom: null,
  timeUntil: null,
  maxTotalUses: null,
  maxUsesPerCustomer: null,
  currentUses: 0,
}
const order = () => ({
  id: 'order',
  venueId: 'venue',
  customerId: 'customer',
  paymentStatus: 'PENDING',
  subtotal: 100,
  discountAmount: 0,
  taxAmount: 16,
  tipAmount: 0,
  paidAmount: 0,
  total: 116,
  orderDiscounts: [],
  items: [],
})
function db() {
  return {
    $queryRaw: jest.fn(async () => [{ id: 'order' }]),
    order: { count: jest.fn(async () => 0), findUnique: jest.fn(async () => order()), update: jest.fn(async () => ({})) },
    // D1 (Codex r3 #3): el cerco del cobro de tarjeta en curso; por defecto no hay ninguno.
    terminalPaymentRequest: { findFirst: jest.fn(async () => null as { requestId: string } | null) },
    // D1 (Codex r4 #1): los cobros registrados de la cuenta, agregados por tipo (sin cobros por default).
    payment: { groupBy: jest.fn(async () => [] as unknown[]) },
    orderDiscount: {
      findFirst: jest.fn(async () => ({ id: 'od', orderId: 'order', discountId: null, amount: 10, taxReduction: 0 })),
      create: jest.fn(async () => ({ id: 'od' })),
      update: jest.fn(async () => ({})),
      delete: jest.fn(),
      count: jest.fn(async () => 0),
      findMany: jest.fn(async () => []),
    },
    orderItem: { findMany: jest.fn(async () => []) },
    discount: { findFirst: jest.fn(async () => discount), findMany: jest.fn(async () => [discount]), update: jest.fn() },
    customer: { findUnique: jest.fn(async () => ({ customerGroupId: null })) },
    // hz:87f4b879:D4: lealtad busca la membresía ACTIVA con `findFirst`.
    staffVenue: { findUnique: jest.fn(async () => null), findFirst: jest.fn(async () => null) },
    customerDiscount: { findMany: jest.fn(async () => []) },
    venue: { findUnique: jest.fn(async () => ({ timezone: 'America/Mexico_City' })) },
    orderServiceCharge: { findMany: jest.fn(async () => []), update: jest.fn() },
    couponCode: {
      // hz:2a215c44:D4: qué descuentos tienen un cupón activo (por default, ninguno).
      groupBy: jest.fn(async () => [] as Array<{ discountId: string }>),
      findFirst: jest.fn(async () => ({
        id: 'coupon',
        code: 'TEN',
        active: true,
        discount,
        minPurchaseAmount: null,
        maxUses: null,
        currentUses: 0,
        maxUsesPerCustomer: 1,
        validFrom: null,
        validUntil: null,
        _count: { redemptions: 0 },
      })),
    },
    couponRedemption: { count: jest.fn(async () => 0) },
    // B2 T7 (P3): quitar desde la terminal pregunta siempre por el premio de la fila; sin premio no escribe nada.
    stampReward: { findFirst: jest.fn(async () => null), update: jest.fn() },
    walletPassOutbox: { create: jest.fn(async () => ({})) },
  }
}
beforeEach(() => {
  jest.clearAllMocks()
  Object.assign(globalDb, db())
  tx = db()
  globalDb.$transaction.mockImplementation(async (cb: any) => cb(tx))
  // B2: la fila recién creada es la que la sincronización de repartos lee después (tx y global siguen separados).
  // D5 (founder 8-dic «A»): el motor recalcula toda la cuenta al aplicar, así que lee TODAS las filas creadas en el intento (también las
  // que `conservarDescuentoHistorico` congela antes: espejos o el resto de cabecera sin reparto), no sólo la última. La nueva (con reparto
  // propio) sigue siendo `od-nueva`.
  creada = null
  const creadas: any[] = []
  tx.orderDiscount.create.mockImplementation(async ({ data }: any) => {
    const nueva = !!data.reparto && data.reparto.espejo !== true
    const fila = {
      id: nueva ? 'od-nueva' : `od-previa-${creadas.length}`,
      createdAt: new Date(creadas.length),
      appliedToItemIds: [],
      ...data,
    }
    creadas.push(fila)
    return (creada = fila)
  })
  tx.orderDiscount.findMany.mockImplementation(async () => [...creadas])
  // B2b T3: la sincronización lee contrato e impuesto de la orden con el tx (sólo si alguna fila participa en D16).
  tx.order.findUniqueOrThrow = jest.fn(async () => tx.order.findUnique())
})
const writers = [
  ['predefined', () => tpv.applyPredefinedDiscount('venue', 'order', 'discount', 'staff')],
  ['manual', () => tpv.applyManualDiscount('venue', 'order', 'PERCENTAGE', 10, 'Ten', 'staff')],
  ['auto', () => tpv.applyAutomaticDiscounts('venue', 'order', 'staff')],
  ['remove', () => tpv.removeDiscount('venue', 'order', 'od', 'staff')],
  ['coupon', () => tpv.applyCouponCode('venue', 'order', 'TEN', 'staff')],
] as const

// Codex r1 P1: la cabecera de una orden anterior a B2 ($20 sin ninguna fila) se congela en su fila antes de la del escritor.
describe('descuento histórico de cabecera (Codex r1 P1)', () => {
  it.each(writers.filter(([name]) => name !== 'remove'))('🔴 %s congela los $20 históricos antes de crear su fila', async (_name, run) => {
    tx.order.findUnique.mockResolvedValue({ ...order(), discountAmount: 20, total: 96 })
    await run()
    const creadas = tx.orderDiscount.create.mock.calls.map((c: any) => c[0].data)
    expect(creadas).toHaveLength(2)
    expect(creadas[0]).toMatchObject({ orderId: 'order', type: 'FIXED_AMOUNT', name: 'Descuento anterior', isManual: true })
    expect([Number(creadas[0].amount), creadas[0].reparto]).toEqual([20, undefined])
    expect(globalDb.orderDiscount.create).not.toHaveBeenCalled()
  })
})

// Codex r7 #2 de D5: la fila del resto de cabecera entra al recálculo; si deja la nueva en $0, el rechazo a mano tiene que verlo ANTES de
// escribir (antes la cuenta en memoria no la veía: la fila nacía en $0, respondía éxito y gastaba un uso).
describe('🔴 D5 (founder «A») — el rechazo a mano cuenta el descuento histórico de cabecera', () => {
  it('cuenta de $100 con $50 sólo en la cabecera y un 50 % en $25: el 10 % nuevo no rebaja nada ⇒ se rechaza sin fila ni uso', async () => {
    tx.order.findUnique.mockResolvedValue({
      ...order(),
      subtotal: 100,
      discountAmount: 75,
      total: 25,
      items: [
        {
          id: 'i1',
          productId: 'p1',
          product: { id: 'p1', categoryId: 'c1', taxRate: 0 },
          quantity: 1,
          unitPrice: 100,
          total: 100,
          taxAmount: 0,
          orderPromotionId: null,
          modifiers: [],
        },
      ],
    })
    tx.orderItem.findMany.mockResolvedValue([{ id: 'i1', total: 100, discountAmount: 0, orderPromotionId: null, taxAmount: 0 }])
    const cupon = {
      id: 'cupon',
      type: 'PERCENTAGE',
      value: 50,
      amount: 25,
      appliedToItemIds: [],
      createdAt: new Date(0),
      reparto: { v: 1, alcance: 'CUENTA', conPromociones: false, espejo: false, renglones: { i1: 2500 } },
    }
    const nuevas: any[] = []
    tx.orderDiscount.create.mockImplementation(async ({ data }: any) => {
      const fila = { id: `n${nuevas.length}`, createdAt: new Date(nuevas.length + 1), appliedToItemIds: [], ...data }
      nuevas.push(fila)
      return fila
    })
    tx.orderDiscount.findMany.mockImplementation(async () => [cupon, ...nuevas])

    expect(await tpv.applyPredefinedDiscount('venue', 'order', 'discount', 'staff')).toMatchObject({
      success: false,
      error: 'El descuento "Ten" no rebaja nada en esta cuenta, así que no se aplicó',
    })
    expect(nuevas.map(f => f.discountId ?? null)).toEqual([null]) // sólo la fila congelada de los $50 históricos
    expect(tx.discount.update).not.toHaveBeenCalled() // ningún uso
  })
})

// Codex r8 #2 de D5: un % de cuenta cuyos renglones ya están cubiertos guarda su importe pero no rebaja ningún producto (el combo de
// promoción queda fuera): a mano se rechaza como «no rebaja nada», sin fila ni uso.
describe('🔴 D5 (founder «A») — el rechazo a mano mira lo que la fila nueva reparte, no sólo su importe', () => {
  it('combo $100 de promoción + artículo $100 al 100 %: un 10 % de cuenta no reparte nada ⇒ se rechaza sin fila ni uso', async () => {
    const renglon = (id: string, extra: Record<string, unknown> = {}) => ({
      id,
      productId: `p-${id}`,
      product: { id: `p-${id}`, categoryId: 'c1', taxRate: 0 },
      quantity: 1,
      unitPrice: 100,
      total: 100,
      taxAmount: 0,
      orderPromotionId: null,
      modifiers: [],
      ...extra,
    })
    tx.order.findUnique.mockResolvedValue({
      ...order(),
      subtotal: 200,
      discountAmount: 100,
      total: 100,
      items: [renglon('art'), renglon('combo', { orderPromotionId: 'op' })],
    })
    tx.orderItem.findMany.mockResolvedValue([
      { id: 'art', total: 100, discountAmount: 0, orderPromotionId: null, taxAmount: 0, productId: 'p-art', product: { categoryId: 'c1' } },
      {
        id: 'combo',
        total: 100,
        discountAmount: 0,
        orderPromotionId: 'op',
        taxAmount: 0,
        productId: 'p-combo',
        product: { categoryId: 'c1' },
      },
    ])
    const cienArt = {
      id: 'cien',
      type: 'PERCENTAGE',
      value: 100,
      amount: 100,
      appliedToItemIds: [],
      createdAt: new Date(0),
      reparto: {
        v: 1,
        alcance: 'DIRIGIDO',
        conPromociones: null,
        espejo: false,
        ambito: { productos: ['p-art'], categorias: [] },
        renglones: { art: 10000 },
      },
    }
    const nuevas: any[] = []
    tx.orderDiscount.create.mockImplementation(async ({ data }: any) => {
      const fila = { id: `n${nuevas.length}`, createdAt: new Date(nuevas.length + 1), appliedToItemIds: [], ...data }
      nuevas.push(fila)
      return fila
    })
    tx.orderDiscount.findMany.mockImplementation(async () => [cienArt, ...nuevas])

    expect(await tpv.applyPredefinedDiscount('venue', 'order', 'discount', 'staff')).toMatchObject({
      success: false,
      error: 'El descuento "Ten" no rebaja nada en esta cuenta, así que no se aplicó',
    })
    expect(nuevas).toEqual([])
    expect(tx.discount.update).not.toHaveBeenCalled()
  })
})

// hz:2a215c44:D1: un fijo de producto (no se re-deriva) guardaba lo evaluado aunque su producto ya estuviera rebajado: la cuenta se veía
// más baja y la factura veía un reparto incompleto. Ahora guarda lo que el reparto le pone; si es $0, a mano se rechaza sin fila ni uso.
describe('🔴 hz:2a215c44:D1 — una fila que no se re-deriva guarda lo que el reparto le pone', () => {
  type Renglon = [id: string, productId: string, categoryId: string, total: number]
  const renglon = ([id, productId, categoryId, total]: Renglon) => ({
    id,
    productId,
    product: { id: productId, categoryId, taxRate: 0 },
    quantity: 1,
    unitPrice: total,
    total,
    taxAmount: 0,
    orderPromotionId: null,
    modifiers: [],
  })
  const previaDe = (pct: number, ambito: { productos: string[]; categorias: string[] }, renglones: Record<string, number>) => ({
    id: 'previa',
    discountId: 'previa',
    type: 'PERCENTAGE',
    value: pct,
    amount: Object.values(renglones).reduce((s, c) => s + c, 0) / 100,
    taxReduction: 0,
    appliedToItemIds: [],
    createdAt: new Date(0),
    reparto: { v: 1, alcance: 'DIRIGIDO', conPromociones: null, espejo: false, renglones, ambito },
  })
  const deA = (pct: number) => previaDe(pct, { productos: ['pa'], categorias: [] }, { a: pct * 100 })
  const fijoDeA = { ...discount, id: 'fijo', name: 'Fijo A', type: 'FIXED_AMOUNT', value: 50, scope: 'ITEM', targetItemIds: ['pa'] }
  const AyC: Renglon[] = [
    ['a', 'pa', 'c1', 100],
    ['c', 'pc', 'c2', 100],
  ]
  function cuentaConAyC(previa: ReturnType<typeof previaDe>, items: Renglon[] = AyC, nuevo: Record<string, unknown> = fijoDeA) {
    const subtotal = items.reduce((s, [, , , total]) => s + total, 0)
    tx.order.findUnique.mockResolvedValue({
      ...order(),
      subtotal,
      discountAmount: previa.amount,
      taxAmount: 0,
      total: subtotal - previa.amount,
      orderDiscounts: [previa],
      items: items.map(renglon),
    })
    tx.orderItem.findMany.mockResolvedValue(
      items.map(([id, productId, categoryId, total]) => ({
        id,
        total,
        discountAmount: 0,
        orderPromotionId: null,
        taxAmount: 0,
        productId,
        product: { categoryId },
      })),
    )
    tx.discount.findFirst.mockResolvedValue(nuevo)
    tx.discount.findMany.mockResolvedValue([nuevo])
    const nuevas: any[] = []
    tx.orderDiscount.create.mockImplementation(async ({ data }: any) => {
      const fila = { id: `n${nuevas.length}`, createdAt: new Date(nuevas.length + 1), appliedToItemIds: [], ...data }
      nuevas.push(fila)
      return fila
    })
    tx.orderDiscount.findMany.mockImplementation(async () => [previa, ...nuevas])
    return nuevas
  }

  it('la ficha: A y C de $100 con 100 % a A, y $50 fijo a A ⇒ se rechaza sin fila ni uso (antes guardaba $50 y repartía $0)', async () => {
    const nuevas = cuentaConAyC(deA(100))
    expect(await tpv.applyPredefinedDiscount('venue', 'order', 'fijo', 'staff')).toMatchObject({
      success: false,
      error: 'El descuento "Fijo A" no rebaja nada en esta cuenta, así que no se aplicó',
    })
    expect(nuevas).toEqual([])
    expect(tx.discount.update).not.toHaveBeenCalled()
  })

  it('cabe una parte: con 70 % a A, el fijo de $50 guarda los $30 que le caben y la cuenta queda en $100', async () => {
    const nuevas = cuentaConAyC(deA(70))
    expect(await tpv.applyPredefinedDiscount('venue', 'order', 'fijo', 'staff')).toMatchObject({ success: true, amount: 30 })
    expect(nuevas.map(f => [f.discountId, Number(f.amount)])).toEqual([['fijo', 30]])
    expect(tx.order.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ discountAmount: 100 }) }))
  })

  it('control — con lugar (10 % a A), el fijo guarda sus $50 como hoy', async () => {
    const nuevas = cuentaConAyC(deA(10))
    expect(await tpv.applyPredefinedDiscount('venue', 'order', 'fijo', 'staff')).toMatchObject({ success: true, amount: 50 })
    expect(nuevas.map(f => [f.discountId, Number(f.amount)])).toEqual([['fijo', 50]])
    // hz:2a215c44:D6: el fijo de producto lo declara, para que una ronda que le quite lugar lo baje a lo que reparte.
    expect(nuevas[0].reparto).toMatchObject({ alcance: 'DIRIGIDO', guardaLoQueCabe: true })
  })

  // Codex r3 #1: el 100 % de X guardado sobre B; el DUEÑO mueve A a X con la mesa abierta. Con el fijo de $80 en la cuenta provisional, el
  // tope de exceso recortaba el 100 % y le dejaba $15 en A; guardados esos $15, el exceso desaparece, el 100 % vuelve a tomar A y el fijo
  // repartía $0. Lo que le cabe se mide sin él: no cabe nada ⇒ se rechaza.
  it('Codex r3 #1: con el tope de exceso de por medio, lo que cabe se mide sin el fijo: aquí no cabe nada ⇒ se rechaza sin fila', async () => {
    const nuevas = cuentaConAyC(
      previaDe(100, { productos: [], categorias: ['c1'] }, { b: 10000 }),
      [
        ['a', 'pa', 'c1', 100],
        ['b', 'pb', 'c1', 100],
        ['c', 'pc', 'c2', 30],
        ['d', 'pd', 'c2', 20],
      ],
      { ...fijoDeA, value: 80 },
    )
    expect(await tpv.applyPredefinedDiscount('venue', 'order', 'fijo', 'staff')).toMatchObject({
      success: false,
      error: 'El descuento "Fijo A" no rebaja nada en esta cuenta, así que no se aplicó',
    })
    expect(nuevas).toEqual([])
  })

  // Codex r4 #1: con montos grandes, repetir con lo que cupo baja muy despacio (diez vueltas dejaban $357.94 guardados y $344.50
  // repartidos). Lo que le cabe se mide con las demás filas como quedan SIN el fijo: guardar eso siempre cabe.
  it('Codex r4 #1: A de $1,000 movida a la categoría de un 100 % con la mesa abierta, $500 fijo a A ⇒ se rechaza (no $357.94)', async () => {
    const nuevas = cuentaConAyC(
      previaDe(100, { productos: [], categorias: ['c1'] }, { b: 1000 }),
      [
        ['a', 'pa', 'c1', 1000],
        ['b', 'pb', 'c1', 10],
        ['c', 'pc', 'c2', 10],
      ],
      { ...fijoDeA, value: 500 },
    )
    expect(await tpv.applyPredefinedDiscount('venue', 'order', 'fijo', 'staff')).toMatchObject({ success: false })
    expect(nuevas).toEqual([])
  })

  // Codex r5 #1: medido sin él, al fijo de C le cabían $5.00; al guardarlo, el tope de exceso bajaba un centavo el 60 % de X, que por
  // redondeo le ponía $5.01 a C y dejaba $4.99 al fijo. El fijo se queda con lo que de verdad repartió y la cabecera baja lo mismo.
  it('Codex r5 #1: un centavo de redondeo tras el tope de exceso ⇒ el fijo guarda exactamente lo que reparte', async () => {
    const items: Renglon[] = [
      ['a', 'pa', 'c1', 50],
      ['b', 'pb', 'c1', 30],
      ['c', 'pc', 'c1', 10],
    ]
    const cuenta444 = {
      id: 'cuenta',
      discountId: 'cuenta',
      type: 'PERCENTAGE',
      value: 44.4,
      amount: 39.96,
      taxReduction: 0,
      appliedToItemIds: [],
      createdAt: new Date(-2),
      reparto: { v: 1, alcance: 'CUENTA', conPromociones: false, espejo: false, renglones: {} },
    }
    const sesentaX = {
      ...previaDe(60, { productos: [], categorias: ['c1'] }, { b: 1800 }),
      id: 'sesenta',
      discountId: 'sesenta',
      createdAt: new Date(-1), // antes que la fila nueva (que nace en 1)
    }
    ;(sesentaX.reparto as Record<string, unknown>).tope = 45.05
    const nuevas = cuentaConAyC(sesentaX, items, { ...fijoDeA, value: 6, targetItemIds: ['pc'] })
    tx.order.findUnique.mockResolvedValue({
      ...(await tx.order.findUnique()),
      discountAmount: 57.96,
      total: 32.04,
      orderDiscounts: [cuenta444, sesentaX],
    })
    tx.orderDiscount.findMany.mockImplementation(async () => [cuenta444, sesentaX, ...nuevas])

    const res = await tpv.applyPredefinedDiscount('venue', 'order', 'fijo', 'staff')
    expect(res.success).toBe(true)
    const nueva = nuevas.find(f => f.discountId === 'fijo')!
    const cambios = tx.orderDiscount.update.mock.calls.map((c: any) => c[0]).filter((c: any) => c.where.id === nueva.id)
    const importe = [nueva.amount, ...cambios.map((c: any) => c.data.amount)].filter(x => x !== undefined).pop()
    const reparto = [nueva.reparto, ...cambios.map((c: any) => c.data.reparto)].filter(x => x !== undefined).pop()
    const repartido = Object.values(reparto.renglones as Record<string, number>).reduce((s, c) => s + c, 0)
    expect(Math.round(Number(importe) * 100)).toBe(repartido)
    expect(res.amount * 100).toBeCloseTo(repartido, 6)
    // hz:2a215c44:D6: la regla única ya baja el fijo marcado a lo que reparte; la cabecera es Σ filas, sin restar dos veces ese centavo.
    const ultimo = (f: { id: string; amount: unknown }) =>
      [
        f.amount,
        ...tx.orderDiscount.update.mock.calls
          .map((c: any) => c[0])
          .filter((c: any) => c.where.id === f.id)
          .map((c: any) => c.data.amount),
      ]
        .filter(x => x !== undefined)
        .pop()
    const filasFinales = [cuenta444, sesentaX, nueva].reduce((s, f) => s + Math.round(Number(ultimo(f)) * 100), 0)
    expect(Math.round(Number(tx.order.update.mock.calls.at(-1)[0].data.discountAmount) * 100)).toBe(filasFinales)
  })

  // Codex r6 #2: en el lote, si tras la sincronización el fijo nuevo no repartió nada (el redondeo de un % con tope le quitó el centavo que
  // le cabía al medirlo), antes se quedaba su fila en $0 y gastaba su uso. Ahora se borra, sin uso ni bitácora, y la cabecera no lo cuenta.
  // La sincronización se fuerza a repartirle $0 (el caso real necesita una cuenta escrita antes de D5).
  it('Codex r6 #2: en el lote, un fijo que terminó repartiendo $0 se borra y no gasta su uso', async () => {
    const nuevas = cuentaConAyC(deA(70), AyC, { ...fijoDeA, isAutomatic: true })
    const real = repartoTx.sincronizarRepartos
    const espia = jest.spyOn(repartoTx, 'sincronizarRepartos').mockImplementation(async (...args) => {
      const r = await real(...args)
      for (const [id, rep] of r.repartos) if (nuevas.some(f => f.id === id)) r.repartos.set(id, { ...rep, renglones: {} })
      return r
    })
    try {
      expect(await tpv.applyAutomaticDiscounts('venue', 'order', 'staff')).toMatchObject({ applied: 0, totalSavings: 0 })
      const nueva = nuevas.find(f => f.discountId === 'fijo')!
      expect(tx.orderDiscount.delete).toHaveBeenCalledWith({ where: { id: nueva.id } })
      expect(tx.discount.update).not.toHaveBeenCalledWith(expect.objectContaining({ data: { currentUses: { increment: 1 } } }))
      const escrito = tx.order.update.mock.calls.at(-1)[0].data
      expect(Number(escrito.discountAmount)).toBe(70)
      expect(escrito.total).toBe(130)
    } finally {
      espia.mockRestore()
    }
  })

  // Codex r3 #2: un 2×1 («compra B y lleva A al 50 %») guardado como «Monto fijo» no es un fijo de producto: sigue como hoy.
  it('control — Codex r3 #2: un 2×1 de «Monto fijo» sobre A ya regalada se guarda como hoy ($50)', async () => {
    const nuevas = cuentaConAyC(
      deA(100),
      [
        ['a', 'pa', 'c1', 100],
        ['b', 'pb', 'c1', 100],
      ],
      {
        ...fijoDeA,
        name: 'Promo',
        scope: 'QUANTITY',
        targetItemIds: [],
        buyQuantity: 1,
        getQuantity: 1,
        getDiscountPercent: 50,
        buyItemIds: ['pb'],
        getItemIds: ['pa'],
      },
    )
    expect(await tpv.applyPredefinedDiscount('venue', 'order', 'fijo', 'staff')).toMatchObject({ success: true, amount: 50 })
    expect(nuevas.map(f => [f.discountId, Number(f.amount)])).toEqual([['fijo', 50]])
    // hz:2a215c44:D6: el 2×1 no lleva la marca: un recálculo no lo baja (R10).
    expect(nuevas[0].reparto.guardaLoQueCabe).toBeUndefined()
  })
})

describe('fresh discount mutations', () => {
  it.each(writers)('%s uses the canonical Order lock before any child/charge write', async (name, run) => {
    await run()
    // D5 (Codex r3 #1): el cupón toma, DESPUÉS del de la orden, el candado de su descuento para apartar el uso, y como trae tope por
    // clienta lee también lo que apartan las aplicaciones separadas de ella (T-S).
    expect(tx.$queryRaw).toHaveBeenCalledTimes(name === 'coupon' ? 3 : 1)
    for (const model of ['orderDiscount', 'orderServiceCharge'])
      for (const method of ['create', 'update', 'delete']) {
        const mock = tx[model][method]
        if (mock?.mock.calls.length) expect(tx.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(mock.mock.invocationCallOrder[0])
      }
    expect(globalDb.order.update).not.toHaveBeenCalled()
    expect(globalDb.orderDiscount.create).not.toHaveBeenCalled()
  })
  // The global client still says PENDING: the rejection proves the PAID read goes through the transaction. That this
  // read happens AFTER the lock is proven on real PostgreSQL (discountMoney.atomic.integration.test.ts).
  // D18: lo que lee la cajera, en español y con qué hacer.
  const rechazoPorCuentaPagada: Record<(typeof writers)[number][0], string> = {
    predefined: 'Esta cuenta ya está pagada y ya no admite descuentos. Si cobraste de más, reembolsa la diferencia.',
    manual: 'Esta cuenta ya está pagada y ya no admite descuentos. Si cobraste de más, reembolsa la diferencia.',
    auto: 'Esta cuenta ya está pagada y ya no admite descuentos. Si cobraste de más, reembolsa la diferencia.',
    remove: 'Esta cuenta ya está pagada: su descuento ya no se puede quitar.',
    coupon: 'Esta cuenta ya está pagada y ya no admite cupones. Si cobraste de más, reembolsa la diferencia.',
  }
  it.each(writers)('%s rejects a PAID order read through the transaction, not the global client', async (name, run) => {
    tx.order.findUnique.mockResolvedValue({ ...order(), paymentStatus: 'PAID' })
    if (name === 'coupon') expect(await run()).toMatchObject({ success: false, error: rechazoPorCuentaPagada.coupon })
    else await expect(run()).rejects.toMatchObject({ message: rechazoPorCuentaPagada[name] })
    expect(tx.orderDiscount.create).not.toHaveBeenCalled()
    expect(tx.orderDiscount.delete).not.toHaveBeenCalled()
  })
  // D1 «A · como Square» (founder, 7-dic, hz:bfdfe409:D1): con un abono ningún descuento NUEVO entra (antes la TPV en línea lo dejaba
  // pasar sin tope y la cuenta podía quedar debajo de lo cobrado); los automáticos no ponen nada y no truenan; quitar uno sigue igual.
  it.each(writers.filter(([name]) => name === 'predefined' || name === 'manual'))(
    '🔴 D1: %s rechaza una cuenta con abono (PARTIAL), leída en el tx, con el texto de qué hacer',
    async (_name, run) => {
      tx.order.findUnique.mockResolvedValue({ ...order(), paymentStatus: 'PARTIAL', paidAmount: 50 })
      tx.payment.groupBy.mockResolvedValue([{ type: 'REGULAR', _sum: { amount: 50, tipAmount: 0 } }])
      await expect(run()).rejects.toMatchObject({
        message: 'Esta cuenta ya tiene un pago: el descuento se pone antes de cobrar. Para ponerlo ahora, primero devuelve el pago.',
      })
      expect(tx.orderDiscount.create).not.toHaveBeenCalled()
      expect(tx.order.update).not.toHaveBeenCalled()
    },
  )
  // Codex r4 #1: la cabecera la escribe otra transacción (vales V7) y hay cuentas viejas en PENDING con pagos: el abono se mide por los
  // cobros registrados, no sólo por la cabecera.
  it.each(writers.filter(([name]) => name === 'predefined' || name === 'manual'))(
    '🔴 D1: %s rechaza una cuenta con la cabecera en PENDING y $0 pero con un cobro registrado',
    async (_name, run) => {
      tx.payment.groupBy.mockResolvedValue([
        { type: 'REGULAR', _sum: { amount: 50, tipAmount: 0, reopenedAmount: null, reopenedTipAmount: null } },
      ])
      await expect(run()).rejects.toMatchObject({ code: 'CUENTA_CON_ABONO' })
      expect(tx.orderDiscount.create).not.toHaveBeenCalled()
    },
  )
  it.each(writers.filter(([name]) => name === 'predefined' || name === 'manual'))(
    '🔴 D1: %s entra cuando el cobro registrado ya se devolvió completo (el reembolso lo reabrió)',
    async (_name, run) => {
      tx.payment.groupBy.mockResolvedValue([
        { type: 'REGULAR', _sum: { amount: 50, tipAmount: 0, reopenedAmount: null, reopenedTipAmount: null } },
        { type: 'REFUND', _sum: { amount: -50, tipAmount: 0, reopenedAmount: 50, reopenedTipAmount: 0 } },
      ])
      await expect(run()).resolves.toBeDefined()
      expect(tx.orderDiscount.create).toHaveBeenCalled()
    },
  )
  // Codex r6 #3: una sola lectura de «lo cobrado», la del saldo. Un reembolso que no reabre la cuenta (antes de D19, por artículos) el
  // saldo lo sigue contando como pagado; si aquí entrara el descuento, la caja vería $0 por cobrar con la cuenta debiendo. Límite
  // declarado en docs/audit/huecos-extremadamente-raros.md.
  it.each(writers.filter(([name]) => name === 'predefined' || name === 'manual'))(
    '🔴 D1: %s sigue rechazado tras un reembolso que no reabre la cuenta (antes de D19): la misma lectura que el saldo',
    async (_name, run) => {
      tx.payment.groupBy.mockResolvedValue([
        { type: 'REGULAR', _sum: { amount: 40, tipAmount: 0, reopenedAmount: null, reopenedTipAmount: null } },
        { type: 'REFUND', _sum: { amount: -40, tipAmount: 0, reopenedAmount: null, reopenedTipAmount: null } },
      ])
      await expect(run()).rejects.toMatchObject({ code: 'CUENTA_CON_ABONO' })
      expect(tx.orderDiscount.create).not.toHaveBeenCalled()
    },
  )
  it.each(writers.filter(([name]) => name === 'predefined' || name === 'manual'))(
    'regresión D1: %s sigue rechazado con un reembolso PARCIAL (queda dinero cobrado)',
    async (_name, run) => {
      tx.payment.groupBy.mockResolvedValue([
        { type: 'REGULAR', _sum: { amount: 40, tipAmount: 0 } },
        { type: 'REFUND', _sum: { amount: -15, tipAmount: 0 } },
      ])
      await expect(run()).rejects.toMatchObject({ code: 'CUENTA_CON_ABONO' })
    },
  )
  it('🔴 D1: el cupón no entra en una cuenta con abono y lo dice, con su código (Codex r4 #4)', async () => {
    tx.order.findUnique.mockResolvedValue({ ...order(), paymentStatus: 'PARTIAL', paidAmount: 50 })
    tx.payment.groupBy.mockResolvedValue([{ type: 'REGULAR', _sum: { amount: 50, tipAmount: 0 } }])
    expect(await tpv.applyCouponCode('venue', 'order', 'TEN', 'staff')).toMatchObject({
      success: false,
      error: 'Esta cuenta ya tiene un pago: el cupón se pone antes de cobrar. Para ponerlo ahora, primero devuelve el pago.',
      errorCode: 'CUENTA_CON_ABONO',
    })
    expect(tx.orderDiscount.create).not.toHaveBeenCalled()
  })
  it('🔴 D1: los automáticos no ponen nada en una cuenta con abono y no truenan', async () => {
    tx.order.findUnique.mockResolvedValue({ ...order(), paymentStatus: 'PARTIAL', paidAmount: 50 })
    tx.payment.groupBy.mockResolvedValue([{ type: 'REGULAR', _sum: { amount: 50, tipAmount: 0 } }])
    expect(await tpv.applyAutomaticDiscounts('venue', 'order', 'staff')).toMatchObject({ applied: 0, totalSavings: 0 })
    expect(tx.orderDiscount.create).not.toHaveBeenCalled()
    expect(tx.order.update).not.toHaveBeenCalled()
  })
  // Codex r3 #1: devolver TODO el abono deja la cuenta en PARTIAL con $0 pagados; ahí ya no hay abono y el descuento entra.
  it.each(writers.filter(([name]) => name === 'predefined' || name === 'manual'))(
    '🔴 D1: %s entra en una cuenta PARTIAL cuyo abono ya se devolvió completo ($0 pagados)',
    async (_name, run) => {
      tx.order.findUnique.mockResolvedValue({ ...order(), paymentStatus: 'PARTIAL', paidAmount: 0 })
      await expect(run()).resolves.toBeDefined()
      expect(tx.orderDiscount.create).toHaveBeenCalled()
    },
  )
  // D1 (Codex r3 #3), como el canje de puntos: con un cobro de tarjeta en curso en la terminal ningún descuento nuevo entra.
  it.each(writers.filter(([name]) => name === 'predefined' || name === 'manual'))(
    '🔴 D1: %s no entra mientras la terminal cobra la cuenta (409 con el cobro que lo impide)',
    async (_name, run) => {
      tx.terminalPaymentRequest.findFirst.mockResolvedValue({ requestId: 'req-1' })
      await expect(run()).rejects.toMatchObject({
        statusCode: 409,
        code: 'ORDER_CANCEL_BLOCKED_BY_TERMINAL_CHARGE',
        message: 'Hay un cobro con tarjeta en curso en la terminal para esta cuenta: espera a que termine para poner el descuento.',
      })
      expect(tx.orderDiscount.create).not.toHaveBeenCalled()
    },
  )
  it('🔴 D1: el cupón tampoco entra mientras la terminal cobra la cuenta, y lo dice', async () => {
    tx.terminalPaymentRequest.findFirst.mockResolvedValue({ requestId: 'req-1' })
    expect(await tpv.applyCouponCode('venue', 'order', 'TEN', 'staff')).toMatchObject({
      success: false,
      error: 'Hay un cobro con tarjeta en curso en la terminal para esta cuenta: espera a que termine para poner el descuento.',
      errorCode: 'ORDER_CANCEL_BLOCKED_BY_TERMINAL_CHARGE',
    })
    expect(tx.orderDiscount.create).not.toHaveBeenCalled()
  })
  describe('hz:2eb4740a:D4 · el cupón de una cuenta abierta, fuera de sus días u horas', () => {
    beforeEach(async () => {
      jest.useFakeTimers({ now: new Date('2026-12-29T03:00:00Z'), doNotFake: ['nextTick', 'setImmediate'] }) // lunes 9:00 pm en CDMX
      const base: any = await tx.couponCode.findFirst()
      const horario = { daysOfWeek: [1, 2, 3, 4, 5], timeFrom: '17:00', timeUntil: '19:00', venue: { timezone: 'America/Mexico_City' } }
      tx.couponCode.findFirst.mockResolvedValue({ ...base, discount: { ...discount, ...horario } })
    })
    afterEach(() => jest.useRealTimers())

    it('no entra y dice su horario', async () => {
      expect(await tpv.applyCouponCode('venue', 'order', 'TEN', 'staff')).toMatchObject({
        success: false,
        error: 'Fuera de horario. Este cupón vale lun a vie, de 5:00 pm a 7:00 pm.',
      })
      expect(tx.orderDiscount.create).not.toHaveBeenCalled()
    })

    it('si la cuenta ya lo trae (se perdió la respuesta), dice que ya está, no que está fuera de horario', async () => {
      tx.order.findUnique.mockResolvedValue({
        ...order(),
        orderDiscounts: [{ id: 'od', couponCodeId: 'coupon', discountId: 'discount', amount: 10 }],
      })
      expect(await tpv.applyCouponCode('venue', 'order', 'TEN', 'staff')).toMatchObject({
        success: false,
        error: tpv.CUPON_YA_EN_LA_CUENTA,
      })
    })
  })
  it('🔴 D1: los automáticos no ponen nada mientras la terminal cobra la cuenta', async () => {
    tx.terminalPaymentRequest.findFirst.mockResolvedValue({ requestId: 'req-1' })
    expect(await tpv.applyAutomaticDiscounts('venue', 'order', 'staff')).toMatchObject({ applied: 0, totalSavings: 0 })
    expect(tx.orderDiscount.create).not.toHaveBeenCalled()
  })
  it('regresión D1: quitar un descuento de una cuenta con abono sigue permitido (sube la cuenta)', async () => {
    tx.order.findUnique.mockResolvedValue({ ...order(), paymentStatus: 'PARTIAL', paidAmount: 50 })
    tx.payment.groupBy.mockResolvedValue([{ type: 'REGULAR', _sum: { amount: 50, tipAmount: 0 } }])
    await expect(tpv.removeDiscount('venue', 'order', 'od', 'staff')).resolves.toBeDefined()
  })
  it.each(writers)('%s rejects a foreign/missing Order returned by the lock', async (_name, run) => {
    tx.$queryRaw.mockResolvedValue([])
    await expect(run()).rejects.toThrow(/Order not found/)
    expect(tx.orderDiscount.create).not.toHaveBeenCalled()
  })
  it.each(writers)('%s scopes the canonical lock to the ROUTE venue, never to the Order own venue', async (name, run) => {
    // The Order claims another venue: a writer that derived the tenant from it (legacy path) would lock that one instead.
    tx.order.findUnique.mockResolvedValue({ ...order(), venueId: 'order-own-venue' })
    await run()
    expect(tx.order.findUnique.mock.calls.filter(([args]: any[]) => args?.select?.venueId)).toHaveLength(0)
    // D5 (Codex r3 #1): el cupón toma un segundo candado, el de su descuento, para apartar el uso; el primero sigue siendo el de la orden.
    // Y una lectura de las aplicaciones separadas de su clienta (T-S).
    expect(tx.$queryRaw).toHaveBeenCalledTimes(name === 'coupon' ? 3 : 1)
    // Tagged template: [strings, orderId, venueId] — the bound venue must be the route's.
    expect(Prisma.sql(tx.$queryRaw.mock.calls[0][0], ...tx.$queryRaw.mock.calls[0].slice(1)).values).toEqual(['order', 'venue'])
  })
  // B2b T4 (D16): este caso esperaba `taxReduction: 3.2` (el 16 % inventado) sobre una orden sin contrato; desde B2b T2 ya da
  // 0 y el impuesto no se toca. Lo reemplaza P10 (nace verde con T2 ⇒ control). Sigue probando que todo sale del tx.
  it.each(writers.filter(([name]) => name === 'predefined' || name === 'auto'))(
    'control — P10 antes/después — %s sobre una orden DESCONOCIDO con impuesto 16: impuesto 16 y total 196 (antes 12.80 y 192.80)',
    async (name, run) => {
      tx.order.findUnique.mockResolvedValue({ ...order(), subtotal: 200, contratoDePrecio: 'DESCONOCIDO' })
      expect(await run()).toMatchObject(name === 'predefined' ? { amount: 20 } : { applied: 1, totalSavings: 20 })
      expect(tx.orderDiscount.create).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ amount: 20, taxReduction: 0 }) }),
      )
      const escrito = tx.order.update.mock.calls.at(-1)[0].data
      expect(Number(escrito.taxAmount)).toBe(16)
      expect(escrito.total).toBe(196)
      expect(globalDb.discount.findMany).not.toHaveBeenCalled()
      expect(globalDb.customerDiscount.findMany).not.toHaveBeenCalled()
    },
  )
  it('rejects a cached calculation when the same-tx catalog no longer allows it', async () => {
    tx.discount.findMany.mockResolvedValue([])
    const cached = {
      discountId: 'discount',
      name: 'Ten',
      type: 'PERCENTAGE' as const,
      value: 10,
      amount: 99,
      taxReduction: 15.84,
      applicableItems: [],
      isAutomatic: true,
      requiresApproval: false,
    }
    const result = await engine.applyDiscountToOrder('order', cached)
    expect(result.success).toBe(false)
    expect(tx.orderDiscount.create).not.toHaveBeenCalled()
    // A legacy caller without venue may only resolve the exact Order tenant before the lock; everything else is reread after it.
    expect(tx.order.findUnique.mock.calls[0][0]).toEqual({ where: { id: 'order' }, select: { venueId: true } })
    expect(tx.$queryRaw.mock.invocationCallOrder[0]).toBeGreaterThan(tx.order.findUnique.mock.invocationCallOrder[0])
    expect(tx.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(tx.order.findUnique.mock.invocationCallOrder[1])
  })
  it('auto writes usage counters after the last batch write, in ascending discount id order (T3-R2)', async () => {
    // Evaluation order (priority desc) is z-first then a-second: deliberately NOT ascending id order.
    tx.discount.findMany.mockResolvedValue([
      { ...discount, id: 'z-first', priority: 10 },
      { ...discount, id: 'a-second', priority: 5 },
    ])
    tx.orderServiceCharge.findMany.mockResolvedValue([{ id: 'sc', orderId: 'order', type: 'PERCENTAGE', value: 10, amount: 10 }])
    expect(await tpv.applyAutomaticDiscounts('venue', 'order', 'staff')).toMatchObject({ applied: 2, totalSavings: 20 })
    // Application order (money) is untouched: the evaluation order still decides which rule is applied first.
    expect(tx.orderDiscount.create.mock.calls.map((call: any) => call[0].data.discountId)).toEqual(['z-first', 'a-second'])
    const lastBatchWrite = Math.max(
      ...tx.orderDiscount.create.mock.invocationCallOrder,
      ...tx.orderServiceCharge.update.mock.invocationCallOrder,
      ...tx.order.update.mock.invocationCallOrder,
    )
    expect(Math.min(...tx.discount.update.mock.invocationCallOrder)).toBeGreaterThan(lastBatchWrite)
    expect(tx.discount.update.mock.calls.map((call: any) => call[0].where.id)).toEqual(['a-second', 'z-first'])
    expect(globalDb.discount.update).not.toHaveBeenCalled()
  })
  it('coupon validates fresh subtotal and customer using only the transaction client', async () => {
    tx.order.findUnique.mockResolvedValue({ ...order(), customerId: 'fresh', subtotal: 200 })
    expect(await tpv.applyCouponCode('venue', 'order', 'TEN', 'staff')).toMatchObject({ amount: 20 })
    expect(tx.couponRedemption.count).toHaveBeenCalledWith({ where: { couponCodeId: 'coupon', customerId: 'fresh' } })
    expect(globalDb.couponCode.findFirst).not.toHaveBeenCalled()
    expect(globalDb.couponRedemption.count).not.toHaveBeenCalled()
  })
  it.each(writers.filter(([name]) => name === 'predefined' || name === 'auto' || name === 'remove'))(
    '%s does not emit its audit before commit succeeds',
    async (name, run) => {
      globalDb.$transaction.mockImplementation(async (cb: any) => {
        await cb(tx)
        throw new Error('commit failure')
      })
      await expect(run()).rejects.toThrow('commit failure')
      expect(name === 'remove' ? tx.orderDiscount.delete : tx.orderDiscount.create).toHaveBeenCalled()
      expect(logAction).not.toHaveBeenCalled()
    },
  )
})

describe('B2 — el motor guarda a qué renglones aplicó (spec §4.1, D7)', () => {
  it('🔴 C1 + D5: con promoción en la cuenta, el % de cuenta del motor queda como lo deja la ronda: fuera la promoción, dentro el «Otro importe»', async () => {
    tx.order.findUnique.mockResolvedValue({
      ...order(),
      subtotal: 290,
      items: [
        {
          id: 'cafe',
          productId: 'p1',
          product: { id: 'p1', categoryId: 'c1', taxRate: 0.16 },
          quantity: 1,
          unitPrice: 100,
          total: 100,
          taxAmount: 0,
          orderPromotionId: null,
          modifiers: [],
        },
        {
          id: 'otro',
          productId: null,
          product: null,
          quantity: 1,
          unitPrice: 100,
          total: 100,
          taxAmount: 0,
          orderPromotionId: null,
          modifiers: [],
        },
        {
          id: 'combo',
          productId: 'p2',
          product: { id: 'p2', categoryId: 'c1', taxRate: 0.16 },
          quantity: 1,
          unitPrice: 90,
          total: 90,
          taxAmount: 0,
          orderPromotionId: 'op',
          modifiers: [],
        },
      ],
    })
    tx.orderItem.findMany.mockResolvedValue([
      { id: 'cafe', total: 100, discountAmount: 0, orderPromotionId: null, taxAmount: 0 },
      { id: 'otro', total: 100, discountAmount: 0, orderPromotionId: null, taxAmount: 0 },
      { id: 'combo', total: 90, discountAmount: 0, orderPromotionId: 'op', taxAmount: 0 },
    ])
    await tpv.applyPredefinedDiscount('venue', 'order', 'discount', 'staff')
    expect(tx.orderDiscount.create.mock.calls[0][0].data).toMatchObject({
      amount: 10,
      reparto: { alcance: 'CUENTA', conPromociones: false, base: ['cafe'] },
    })
    // D5 (founder 8-dic «A»): aplicar recalcula la cuenta con la regla de la ronda, que pone el % de cuenta sobre todo lo que no es
    // promoción, también el «Otro importe» (sin producto). Antes el motor lo dejaba fuera al aplicar y la siguiente ronda lo metía ($10 → $20).
    expect(tx.orderDiscount.update).toHaveBeenCalledWith({
      where: { id: 'od-nueva' },
      data: {
        amount: 20,
        reparto: {
          v: 1,
          alcance: 'CUENTA',
          conPromociones: false,
          espejo: false,
          renglones: { cafe: 1000, otro: 1000 },
          sobreLoRebajado: true,
        },
      },
    })
    expect(tx.orderDiscount.update.mock.invocationCallOrder[0]).toBeLessThan(tx.order.update.mock.invocationCallOrder[0])
    expect(globalDb.orderDiscount.update).not.toHaveBeenCalled()
  })
  it('2×1 del catálogo: fila DIRIGIDA con lo regalado por artículo; importe y totales de hoy', async () => {
    tx.discount.findMany.mockResolvedValue([
      { ...discount, scope: 'QUANTITY', buyQuantity: 1, getQuantity: 1, getDiscountPercent: 100, applyBeforeTax: false },
    ])
    tx.order.findUnique.mockResolvedValue({
      ...order(),
      subtotal: 100,
      items: [
        {
          id: 'i1',
          productId: 'p1',
          product: { id: 'p1', categoryId: 'c1', taxRate: 0.16 },
          quantity: 2,
          unitPrice: 50,
          total: 100,
          taxAmount: 0,
          orderPromotionId: null,
          modifiers: [],
        },
      ],
    })
    tx.orderItem.findMany.mockResolvedValue([{ id: 'i1', total: 100, discountAmount: 0, orderPromotionId: null, taxAmount: 0 }])
    await tpv.applyPredefinedDiscount('venue', 'order', 'discount', 'staff')
    expect(tx.orderDiscount.create.mock.calls[0][0].data).toMatchObject({
      amount: 50,
      reparto: { v: 1, alcance: 'DIRIGIDO', conPromociones: null, espejo: false, renglones: { i1: 5000 } },
    })
    expect(tx.order.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ discountAmount: 50 }) }))
  })
  // hz:f0b1dac7:D3: el % manual de toda la cuenta (ruta vieja de la TPV) recalcula como el cupón: no cuenta el combo. Antes guardaba $10
  // (10 % de los $100 con el combo) y la siguiente ronda lo bajaba a $6: la cuenta subía.
  it('manual %: fila de CUENTA sin promociones (como la ronda); guarda lo que le deja la ronda', async () => {
    tx.orderItem.findMany.mockResolvedValue([
      { id: 'n', total: 60, discountAmount: 0, orderPromotionId: null, taxAmount: 0 },
      { id: 'p', total: 40, discountAmount: 10, orderPromotionId: 'op', taxAmount: 0 },
    ])
    const r = await tpv.applyManualDiscount('venue', 'order', 'PERCENTAGE', 10, 'Ten', 'staff')
    expect(tx.orderDiscount.create.mock.calls[0][0].data).toMatchObject({
      amount: 10,
      reparto: { alcance: 'CUENTA', conPromociones: false },
    })
    expect(tx.orderDiscount.update).toHaveBeenCalledWith({
      where: { id: 'od-nueva' },
      data: expect.objectContaining({ amount: 6, reparto: expect.objectContaining({ renglones: { n: 600 } }) }),
    })
    expect(r).toMatchObject({ success: true, amount: 6 })
    expect(tx.order.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ discountAmount: 6 }) }))
  })
  it('manual fijo: fila de CUENTA con promociones (founder 11-dic «B»), repartida; el importe es el de hoy', async () => {
    tx.orderItem.findMany.mockResolvedValue([
      { id: 'n', total: 60, discountAmount: 0, orderPromotionId: null, taxAmount: 0 },
      { id: 'p', total: 40, discountAmount: 10, orderPromotionId: 'op', taxAmount: 0 },
    ])
    await tpv.applyManualDiscount('venue', 'order', 'FIXED_AMOUNT', 10, 'Diez', 'staff')
    expect(tx.orderDiscount.create.mock.calls[0][0].data).toMatchObject({
      amount: 10,
      reparto: { alcance: 'CUENTA', conPromociones: true },
    })
    expect(tx.orderDiscount.update).toHaveBeenCalledWith({
      where: { id: 'od-nueva' },
      data: { reparto: expect.objectContaining({ renglones: { n: 600, p: 400 } }) },
    })
  })
  it('lee los renglones DESPUÉS del candado', async () => {
    tx.orderItem.findMany.mockResolvedValue([{ id: 'n', total: 100, discountAmount: 0, orderPromotionId: null, taxAmount: 0 }])
    await tpv.applyManualDiscount('venue', 'order', 'PERCENTAGE', 10, 'Ten', 'staff')
    expect(tx.orderItem.findMany.mock.invocationCallOrder[0]).toBeGreaterThan(tx.$queryRaw.mock.invocationCallOrder[0])
  })
  // hz:9520ac8a:D2 (aviso de hz:feb65e93:D1): el cupón recalcula con la regla de la ronda (D5): el % de cuenta NO cuenta el combo. Antes
  // guardaba $10 (10 % de los $100 con el combo) y la siguiente ronda lo bajaba a $6: la cuenta subía.
  it('cupón: fila de CUENTA sin promociones (como la ronda), repartida después del candado; importe de hoy', async () => {
    tx.orderItem.findMany.mockResolvedValue([
      { id: 'n', total: 60, discountAmount: 0, orderPromotionId: null, taxAmount: 0 },
      { id: 'p', total: 40, discountAmount: 10, orderPromotionId: 'op', taxAmount: 0 },
    ])
    const r = await tpv.applyCouponCode('venue', 'order', 'TEN', 'staff')
    expect(tx.orderDiscount.create.mock.calls[0][0].data).toMatchObject({
      reparto: { alcance: 'CUENTA', conPromociones: false },
    })
    expect(tx.orderDiscount.update).toHaveBeenCalledWith({
      where: { id: 'od-nueva' },
      data: expect.objectContaining({ amount: 6, reparto: expect.objectContaining({ renglones: { n: 600 } }) }),
    })
    expect(r).toMatchObject({ success: true, amount: 6 })
    expect(tx.order.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ discountAmount: 6 }) }))
    // Bajo el candado y ANTES de la escritura de totales: un fallo en ésta revierte también el reparto.
    expect(tx.orderDiscount.update.mock.invocationCallOrder[0]).toBeLessThan(tx.order.update.mock.invocationCallOrder[0])
  })
  it('R6: el cupón de % con tope del catálogo guarda su tope en el reparto (hoy el siguiente recálculo lo ignoraba)', async () => {
    const cupon = await tx.couponCode.findFirst()
    tx.couponCode.findFirst.mockResolvedValue({ ...cupon, discount: { ...discount, maxDiscountAmount: 5 } })
    await tpv.applyCouponCode('venue', 'order', 'TEN', 'staff')
    expect(tx.orderDiscount.create.mock.calls[0][0].data).toMatchObject({
      amount: 5,
      reparto: { alcance: 'CUENTA', conPromociones: false, tope: 5 },
    })
  })
  // Codex r1: un tope de $0 (no nulo) ES tope. Al aplicar ya topaba (Decimal(0) es verdadero); el reparto lo omitía y el
  // siguiente recálculo daba $15.
  // hz:9520ac8a:D2: un cupón que con la regla de la ronda no rebaja nada (aquí, tope de $0) se rechaza y se deshace todo (también el
  // uso apartado), como el motor a mano (D18): antes quedaba una fila de $0.
  it('🔴 R6: un tope de $0 en el cupón de % no rebaja nada: se rechaza, no queda en $0', async () => {
    const cupon = await tx.couponCode.findFirst()
    tx.couponCode.findFirst.mockResolvedValue({ ...cupon, discount: { ...discount, maxDiscountAmount: new Prisma.Decimal(0) } })
    await expect(tpv.applyCouponCode('venue', 'order', 'TEN', 'staff')).rejects.toThrow('no rebaja nada')
    expect(tx.orderDiscount.create.mock.calls[0][0].data).toMatchObject({ reparto: { alcance: 'CUENTA', tope: 0 } })
    expect(tx.order.update).not.toHaveBeenCalled()
  })
  it('🔴 P3 antes/después: quitar desde la terminal un descuento de puntos y premio devuelve los dos en la misma transacción (hoy no)', async () => {
    tx.orderDiscount.findFirst.mockResolvedValue({
      id: 'od',
      orderId: 'order',
      discountId: null,
      amount: 10,
      taxReduction: 0,
      loyaltyTransactionId: 'lt',
      appliedToItemIds: [],
      reparto: null,
    })
    tx.staffVenue = { findUnique: jest.fn(async () => ({ id: 'sv' })), findFirst: jest.fn(async () => ({ id: 'sv' })) }
    tx.loyaltyTransaction = {
      findUnique: jest.fn(async () => ({ id: 'lt', customerId: 'c1', points: -1000, orderId: 'order' })),
      create: jest.fn(async () => ({ id: 'lt2' })),
    }
    tx.customer = { ...tx.customer, update: jest.fn(async () => ({})) }
    tx.stampReward = {
      findFirst: jest.fn(async () => ({ id: 'rw', customerId: 'c1', rewardLabel: 'Café', stampCardId: 'sc' })),
      update: jest.fn(async () => ({})),
    }
    // D3 (21-oct): devolver un premio canjeado lee su cartilla; llena = el premio vuelve por cobrar.
    tx.stampCard = { findUnique: jest.fn(async () => ({ id: 'sc', stampsEarned: 7, stampsRequired: 7 })), update: jest.fn() }
    await tpv.removeDiscount('venue', 'order', 'od', 'staff')
    expect(tx.loyaltyTransaction.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ type: 'ADJUST', points: 1000 }) }),
    )
    expect(tx.customer.update).toHaveBeenCalledWith({ where: { id: 'c1' }, data: { loyaltyPoints: { increment: 1000 } } })
    expect(tx.stampReward.update).toHaveBeenCalledWith({
      where: { id: 'rw' },
      data: { status: 'PENDING', redeemedAt: null, orderDiscountId: null },
    })
    expect(tx.walletPassOutbox.create).toHaveBeenCalledWith({
      data: {
        venueId: 'venue',
        customerId: 'c1',
        motivo: 'PREMIO_DEVUELTO',
        createdAt: expect.any(Date),
        siguienteIntentoAt: expect.any(Date),
      },
    })
    expect(globalDb.walletPassOutbox.create).not.toHaveBeenCalled()
    expect(tx.loyaltyTransaction.create.mock.invocationCallOrder[0]).toBeGreaterThan(tx.$queryRaw.mock.invocationCallOrder[0])
    expect(logAction).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'DISCOUNT_REMOVED',
        data: expect.objectContaining({ pointsRefunded: 1000, stampRewardReturned: 'rw' }),
      }),
    )
  })
  it('🔴 Codex r2 N2: quitar un descuento NO espejo re-reparte los demás (premio de $100 en A y $10 de cuenta en B ⇒ 5/5)', async () => {
    tx.order.findUnique.mockResolvedValue({ ...order(), subtotal: 200, discountAmount: 110, total: 106 })
    tx.orderDiscount.findFirst.mockResolvedValue({
      id: 'premio',
      orderId: 'order',
      discountId: null,
      amount: 100,
      taxReduction: 0,
      loyaltyTransactionId: null,
      appliedToItemIds: [],
      reparto: { v: 1, alcance: 'DIRIGIDO', conPromociones: null, espejo: false, renglones: { A: 10000 } },
    })
    tx.orderItem.findMany.mockResolvedValue([
      { id: 'A', total: 100, discountAmount: 0, orderPromotionId: null, taxAmount: 0 },
      { id: 'B', total: 100, discountAmount: 0, orderPromotionId: null, taxAmount: 0 },
    ])
    const cuenta = { v: 1, alcance: 'CUENTA', conPromociones: true, espejo: false, renglones: { B: 1000 } }
    tx.orderDiscount.findMany.mockResolvedValue([
      {
        id: 'cta',
        type: 'FIXED_AMOUNT',
        value: 10,
        amount: 10,
        taxReduction: 0,
        appliedToItemIds: [],
        createdAt: new Date(1),
        reparto: cuenta,
      },
    ])
    await tpv.removeDiscount('venue', 'order', 'premio', 'staff')
    expect(tx.orderDiscount.update).toHaveBeenCalledWith({
      where: { id: 'cta' },
      data: { reparto: { ...cuenta, renglones: { A: 500, B: 500 } } },
    })
    expect(tx.orderDiscount.update.mock.invocationCallOrder[0]).toBeLessThan(tx.order.update.mock.invocationCallOrder[0])
  })
})

describe('B2b T3 — manual y cupón suman lo que la sincronización devolvió a Order.taxAmount (D16)', () => {
  // «prev» ($10 marcado, restó 1.60 sobre A) se re-reparte 5/5 al entrar la fila nueva ⇒ 1.60 → 0.80, vuelven 0.80.
  // manual: 200 − (10 + 10) + (14.4 + 0.8) = 195.20 · cupón (hz:9520ac8a:D2: con la regla de la ronda, 10 % de los $200 de la cuenta = 20,
  // como el motor; antes 10 % de los 190 de la cabecera): 200 − (10 + 20) + 15.2 = 185.20.
  it.each([
    ['manual', () => tpv.applyManualDiscount('venue', 'order', 'FIXED_AMOUNT', 10, 'Diez', 'staff'), 195.2],
    ['cupón', () => tpv.applyCouponCode('venue', 'order', 'TEN', 'staff'), 185.2],
  ] as const)('🔴 %s calcula su total con el impuesto que la sincronización devolvió', async (_name, run, total) => {
    tx.order.findUnique.mockResolvedValue({
      ...order(),
      contratoDePrecio: 'IVA_APARTE',
      subtotal: 200,
      discountAmount: 10,
      taxAmount: 14.4,
    })
    tx.orderItem.findMany.mockResolvedValue([
      { id: 'a', total: 100, discountAmount: 0, orderPromotionId: null, taxAmount: 16 },
      { id: 'b', total: 100, discountAmount: 0, orderPromotionId: null, taxAmount: 0 },
    ])
    const vieja = {
      id: 'prev',
      type: 'FIXED_AMOUNT',
      value: 10,
      amount: 10,
      taxReduction: 1.6,
      appliedToItemIds: [],
      createdAt: new Date(0),
      reparto: { v: 1, alcance: 'CUENTA', conPromociones: false, espejo: false, reduceImpuesto: true, renglones: { a: 1000 } },
    }
    tx.orderDiscount.findMany.mockImplementation(async () => (creada ? [vieja, creada] : [vieja]))
    tx.order.findUniqueOrThrow = jest.fn(async () => ({ contratoDePrecio: 'IVA_APARTE', taxAmount: 14.4 }))
    await run()
    const devueltos = tx.order.update.mock.calls.filter(([a]: any) => a.data.taxAmount?.increment !== undefined)
    expect(devueltos.map(([a]: any) => Number(a.data.taxAmount.increment))).toEqual([0.8])
    expect(tx.order.update.mock.calls.at(-1)[0].data.total).toBe(total)
  })
})

describe('B2b T4 — aplicar y quitar en el motor: la reducción la pone la sincronización (D16, V3)', () => {
  it.each(writers.filter(([name]) => name === 'predefined' || name === 'auto'))(
    '%s con impuesto aparte: la reducción sale del reparto final (20 × 32/200 = 3.20) y se guarda en la misma transacción',
    async (_name, run) => {
      tx.order.findUnique.mockResolvedValue({
        ...order(),
        subtotal: 200,
        taxAmount: 32,
        contratoDePrecio: 'IVA_APARTE',
        items: [
          {
            id: 'i1',
            productId: 'p1',
            product: { id: 'p1', categoryId: 'c1', taxRate: 0.16 },
            quantity: 1,
            unitPrice: 200,
            total: 200,
            taxAmount: 32,
            orderPromotionId: null,
            modifiers: [],
          },
        ],
      })
      tx.orderItem.findMany.mockResolvedValue([{ id: 'i1', total: 200, discountAmount: 0, orderPromotionId: null, taxAmount: 32 }])
      await run()
      // Codex r3 V3: UNA sola escritura de la reducción (la de la sincronización, junto con el reparto final).
      const conReduccion = tx.orderDiscount.update.mock.calls.filter(([a]: any) => a.data.taxReduction !== undefined)
      expect(conReduccion.map(([a]: any) => [a.where.id, a.data.taxReduction])).toEqual([['od-nueva', 3.2]])
      const escrito = tx.order.update.mock.calls.at(-1)[0].data
      expect(Number(escrito.taxAmount)).toBe(28.8)
      expect(escrito.total).toBe(208.8)
    },
  )
  const cafeConIva = () => ({
    ...order(),
    subtotal: 100,
    taxAmount: 16,
    total: 116,
    contratoDePrecio: 'IVA_APARTE',
    items: [
      {
        id: 'i1',
        productId: 'p1',
        product: { id: 'p1', categoryId: 'c1', taxRate: 0.16 },
        quantity: 1,
        unitPrice: 100,
        total: 100,
        taxAmount: 16,
        orderPromotionId: null,
        modifiers: [],
      },
    ],
  })
  it.each([
    ['de cuenta ($10 fijos)', { type: 'FIXED_AMOUNT', value: 10, scope: 'ORDER' }],
    ['dirigido (10 % del café)', { type: 'PERCENTAGE', value: 10, scope: 'ITEM', targetItemIds: ['p1'] }],
  ])(
    '🔴 Codex r3 V3: un descuento nuevo %s sobre $100 + $16 resta el IVA UNA vez ⇒ IVA 14.40 y total 104.40 (v3 de este plan: 12.80 y 102.80)',
    async (_caso, regla) => {
      tx.order.findUnique.mockResolvedValue(cafeConIva())
      tx.discount.findMany.mockResolvedValue([{ ...discount, ...regla }])
      tx.orderItem.findMany.mockResolvedValue([
        { id: 'i1', total: 100, discountAmount: 0, orderPromotionId: null, taxAmount: 16, productId: 'p1', product: { categoryId: 'c1' } },
      ])
      await tpv.applyPredefinedDiscount('venue', 'order', 'discount', 'staff')
      const conReduccion = tx.orderDiscount.update.mock.calls.filter(([a]: any) => a.data.taxReduction !== undefined)
      expect(conReduccion.map(([a]: any) => a.data.taxReduction)).toEqual([1.6])
      const escrito = tx.order.update.mock.calls.at(-1)[0].data
      expect(Number(escrito.taxAmount)).toBe(14.4)
      expect(escrito.total).toBe(104.4)
    },
  )
  it('control — Codex r3 V3: con `applyBeforeTax = false` en una orden IVA_APARTE no hay marca ni reducción (IVA 16, total 106)', async () => {
    tx.order.findUnique.mockResolvedValue(cafeConIva())
    tx.discount.findMany.mockResolvedValue([{ ...discount, type: 'FIXED_AMOUNT', value: 10, applyBeforeTax: false }])
    tx.orderItem.findMany.mockResolvedValue([{ id: 'i1', total: 100, discountAmount: 0, orderPromotionId: null, taxAmount: 16 }])
    await tpv.applyPredefinedDiscount('venue', 'order', 'discount', 'staff')
    expect(tx.orderDiscount.create.mock.calls[0][0].data.reparto.reduceImpuesto).toBeUndefined()
    expect(tx.orderDiscount.update.mock.calls.some(([a]: any) => a.data.taxReduction !== undefined)).toBe(false)
    expect(Number(tx.order.update.mock.calls.at(-1)[0].data.taxAmount)).toBe(16)
    // R-3 (preflight): el título promete el total; se afirma.
    expect(tx.order.update.mock.calls.at(-1)[0].data.total).toBe(106)
  })
  it('control — Codex r3 V3: con IVA incluido no hay marca ni reducción, ni se relee la orden (IVA 0, total 90)', async () => {
    tx.order.findUnique.mockResolvedValue({ ...cafeConIva(), taxAmount: 0, total: 100, contratoDePrecio: 'IVA_INCLUIDO' })
    tx.discount.findMany.mockResolvedValue([{ ...discount, type: 'FIXED_AMOUNT', value: 10 }])
    tx.orderItem.findMany.mockResolvedValue([{ id: 'i1', total: 100, discountAmount: 0, orderPromotionId: null, taxAmount: 0 }])
    await tpv.applyPredefinedDiscount('venue', 'order', 'discount', 'staff')
    expect(tx.orderDiscount.create.mock.calls[0][0].data.reparto.reduceImpuesto).toBeUndefined()
    expect(tx.order.findUniqueOrThrow).not.toHaveBeenCalled()
    expect(tx.order.update.mock.calls.at(-1)[0].data.total).toBe(90)
  })
  it('🔴 la reducción sale del reparto FINAL: si por capacidad el descuento cae entero en el renglón exento, no baja impuesto', async () => {
    tx.order.findUnique.mockResolvedValue({
      ...order(),
      subtotal: 200,
      discountAmount: 100,
      taxAmount: 16,
      contratoDePrecio: 'IVA_APARTE',
      items: [
        {
          id: 'A',
          productId: 'p1',
          product: { id: 'p1', categoryId: 'c1', taxRate: 0.16 },
          quantity: 1,
          unitPrice: 100,
          total: 100,
          taxAmount: 16,
          orderPromotionId: null,
          modifiers: [],
        },
        {
          id: 'B',
          productId: 'p2',
          product: { id: 'p2', categoryId: 'c1', taxRate: 0 },
          quantity: 1,
          unitPrice: 100,
          total: 100,
          taxAmount: 0,
          orderPromotionId: null,
          modifiers: [],
        },
      ],
    })
    tx.discount.findMany.mockResolvedValue([{ ...discount, type: 'FIXED_AMOUNT', value: 10 }])
    tx.orderItem.findMany.mockResolvedValue([
      { id: 'A', total: 100, discountAmount: 0, orderPromotionId: null, taxAmount: 16 },
      { id: 'B', total: 100, discountAmount: 0, orderPromotionId: null, taxAmount: 0 },
    ])
    const previa = {
      id: 'prev',
      type: 'FIXED_AMOUNT',
      value: 100,
      amount: 100,
      taxReduction: 0,
      appliedToItemIds: [],
      createdAt: new Date(0),
      reparto: { v: 1, alcance: 'DIRIGIDO', conPromociones: null, espejo: false, renglones: { A: 10000 } },
    }
    tx.orderDiscount.findMany.mockImplementation(async () => (creada ? [previa, creada] : [previa]))
    await tpv.applyPredefinedDiscount('venue', 'order', 'discount', 'staff')
    // La vista previa repartía 5/5 (0.80); el reparto final pone los $10 en B (A ya no tiene lugar) ⇒ 0.
    expect(tx.orderDiscount.update).not.toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ taxReduction: expect.anything() }) }),
    )
    expect(Number(tx.order.update.mock.calls.at(-1)[0].data.taxAmount)).toBe(16)
  })
  it('🔴 sobre lo APLICADO y un solo redondeo: 4 % de $1 recortado a $0.02 con IVA $0.16 ⇒ 0.00 (hoy 0.01)', async () => {
    tx.order.findUnique.mockResolvedValue({
      ...order(),
      subtotal: 1,
      discountAmount: 0.98,
      taxAmount: 0.16,
      contratoDePrecio: 'IVA_APARTE',
      items: [
        {
          id: 'i1',
          productId: 'p1',
          product: { id: 'p1', categoryId: 'c1', taxRate: 0.16 },
          quantity: 1,
          unitPrice: 1,
          total: 1,
          taxAmount: 0.16,
          orderPromotionId: null,
          modifiers: [],
        },
      ],
    })
    tx.discount.findMany.mockResolvedValue([{ ...discount, value: 4 }])
    tx.orderItem.findMany.mockResolvedValue([{ id: 'i1', total: 1, discountAmount: 0, orderPromotionId: null, taxAmount: 0.16 }])
    await tpv.applyPredefinedDiscount('venue', 'order', 'discount', 'staff')
    expect(tx.orderDiscount.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ amount: 0.02, taxReduction: 0 }) }),
    )
    expect(tx.orderDiscount.update).not.toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ taxReduction: expect.anything() }) }),
    )
    expect(Number(tx.order.update.mock.calls.at(-1)[0].data.taxAmount)).toBe(0.16)
  })
  // Ya pasa desde B2b T2 (la vista previa topa a la cabecera en 0) ⇒ control (R-1); ahora la topa la sincronización.
  it('control — cuenta separada que heredó IVA_APARTE con la cabecera en impuesto 0: la reducción se topa en 0', async () => {
    tx.order.findUnique.mockResolvedValue({
      ...order(),
      subtotal: 100,
      taxAmount: 0,
      contratoDePrecio: 'IVA_APARTE',
      items: [
        {
          id: 'i1',
          productId: 'p1',
          product: { id: 'p1', categoryId: 'c1', taxRate: 0.16 },
          quantity: 1,
          unitPrice: 100,
          total: 100,
          taxAmount: 16,
          orderPromotionId: null,
          modifiers: [],
        },
      ],
    })
    tx.orderItem.findMany.mockResolvedValue([{ id: 'i1', total: 100, discountAmount: 0, orderPromotionId: null, taxAmount: 16 }])
    await tpv.applyPredefinedDiscount('venue', 'order', 'discount', 'staff')
    expect(Number(tx.order.update.mock.calls.at(-1)[0].data.taxAmount)).toBe(0)
  })
  it('la fila que participa en D16 lo dice en su reparto, aunque su reducción sea 0 (Codex r2 N3)', async () => {
    tx.order.findUnique.mockResolvedValue({
      ...order(),
      subtotal: 100,
      taxAmount: 0,
      contratoDePrecio: 'IVA_APARTE',
      items: [
        {
          id: 'b',
          productId: 'p2',
          product: { id: 'p2', categoryId: 'c1', taxRate: 0 },
          quantity: 1,
          unitPrice: 100,
          total: 100,
          taxAmount: 0,
          orderPromotionId: null,
          modifiers: [],
        },
      ],
    })
    tx.orderItem.findMany.mockResolvedValue([{ id: 'b', total: 100, discountAmount: 0, orderPromotionId: null, taxAmount: 0 }])
    await tpv.applyPredefinedDiscount('venue', 'order', 'discount', 'staff')
    expect(tx.orderDiscount.create.mock.calls[0][0].data.reparto).toMatchObject({ reduceImpuesto: true })
  })
  it('🔴 Codex r2 N2: quitar del motor un descuento NO espejo de una orden IVA_APARTE re-reparte los demás y su reducción (impuesto final 15.20)', async () => {
    tx.order.findUnique.mockResolvedValue({ ...order(), subtotal: 200, discountAmount: 110, taxAmount: 0, contratoDePrecio: 'IVA_APARTE' })
    tx.orderDiscount.findFirst.mockResolvedValue({
      id: 'premio',
      orderId: 'order',
      discountId: null,
      amount: 100,
      taxReduction: 16,
      loyaltyTransactionId: null,
      appliedToItemIds: [],
      name: 'Premio',
      reparto: { v: 1, alcance: 'DIRIGIDO', conPromociones: null, espejo: false, reduceImpuesto: true, renglones: { A: 10000 } },
    })
    tx.stampReward = { findFirst: jest.fn(async () => null), update: jest.fn() }
    tx.orderItem.findMany.mockResolvedValue([
      { id: 'A', total: 100, discountAmount: 0, orderPromotionId: null, taxAmount: 16 },
      { id: 'B', total: 100, discountAmount: 0, orderPromotionId: null, taxAmount: 0 },
    ])
    const cuenta = { v: 1, alcance: 'CUENTA', conPromociones: true, espejo: false, reduceImpuesto: true, renglones: { B: 1000 } }
    tx.orderDiscount.findMany.mockResolvedValue([
      {
        id: 'cta',
        type: 'FIXED_AMOUNT',
        value: 10,
        amount: 10,
        taxReduction: 0,
        appliedToItemIds: [],
        createdAt: new Date(1),
        reparto: cuenta,
      },
    ])
    tx.order.findUniqueOrThrow = jest.fn(async () => ({ contratoDePrecio: 'IVA_APARTE', taxAmount: 16 })) // ya con los 16 devueltos
    await tpv.removeDiscount('venue', 'order', 'premio', 'staff')
    const incrementos = tx.order.update.mock.calls
      .filter(([a]: any) => a.data.taxAmount?.increment !== undefined)
      .map(([a]: any) => Number(a.data.taxAmount.increment))
    expect(incrementos).toEqual([16, -0.8]) // primero vuelve lo de la fila quitada; luego el re-reparto de «cta»
    expect(tx.orderDiscount.update).toHaveBeenCalledWith({
      where: { id: 'cta' },
      data: { taxReduction: 0.8, reparto: { ...cuenta, renglones: { A: 500, B: 500 } } },
    })
    expect(Number(tx.order.update.mock.calls.at(-1)[0].data.taxAmount)).toBe(15.2)
  })
  it('control de regresión: quitar una fila VIEJA devuelve exactamente lo que restó (−1.60 ⇒ 0; total 100)', async () => {
    tx.order.findUnique.mockResolvedValue({ ...order(), subtotal: 100, taxAmount: -1.6, discountAmount: 10, total: 90 })
    const vieja = {
      id: 'od',
      orderId: 'order',
      discountId: null,
      amount: 10,
      taxReduction: 1.6,
      loyaltyTransactionId: null,
      appliedToItemIds: [],
      reparto: null,
      name: 'Vieja',
    }
    tx.orderDiscount.findFirst.mockResolvedValue(vieja)
    // W7 A1, B: quitar en la TPV recalcula desde las filas (como el móvil); la fila vieja está en la orden hasta que se borra.
    let quedan: any[] = [vieja]
    tx.orderDiscount.findMany.mockImplementation(async () => quedan)
    tx.orderDiscount.delete.mockImplementation(async ({ where }: any) => (quedan = quedan.filter(f => f.id !== where.id)))
    tx.stampReward = { findFirst: jest.fn(async () => null), update: jest.fn() }
    await tpv.removeDiscount('venue', 'order', 'od', 'staff')
    const escrito = tx.order.update.mock.calls.at(-1)[0].data
    expect(Number(escrito.taxAmount)).toBe(0)
    expect(escrito.total).toBe(100)
  })
})

describe('B2c R8 — el motor, al APLICAR un %, deja fuera lo ya regalado (y nada más: Codex r3 V6)', () => {
  it('🔴 R8 antes/después: el 10 % de cuenta del motor no cuenta la cortesía de la terminal ($10; hoy $15)', async () => {
    tx.order.findUnique.mockResolvedValue({
      ...order(),
      subtotal: 150,
      items: [
        {
          id: 'cafe',
          productId: 'p1',
          product: { id: 'p1', categoryId: 'c1', taxRate: 0.16 },
          quantity: 1,
          unitPrice: 100,
          total: 100,
          discountAmount: 0,
          isCortesia: false,
          taxAmount: 0,
          orderPromotionId: null,
          modifiers: [],
        },
        {
          id: 'pan',
          productId: 'p2',
          product: { id: 'p2', categoryId: 'c1', taxRate: 0.16 },
          quantity: 1,
          unitPrice: 50,
          total: 50,
          discountAmount: 50,
          isCortesia: true,
          taxAmount: 0,
          orderPromotionId: null,
          modifiers: [],
        },
      ],
    })
    tx.orderItem.findMany.mockResolvedValue([
      { id: 'cafe', total: 100, discountAmount: 0, orderPromotionId: null, isCortesia: false, taxAmount: 0 },
      { id: 'pan', total: 50, discountAmount: 50, orderPromotionId: null, isCortesia: true, taxAmount: 0 },
    ])
    await tpv.applyPredefinedDiscount('venue', 'order', 'discount', 'staff')
    expect(tx.orderDiscount.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ amount: 10 }) }))
  })

  it('🔴 D1 (hz:6d7988af) antes/después: tampoco cuenta la pieza que regaló un premio de sellos ($100 regalados + $100 ⇒ $10; hoy $20)', async () => {
    const item = (id: string, productId: string) => ({
      id,
      productId,
      product: { id: productId, categoryId: 'c1', taxRate: 0.16 },
      quantity: 1,
      unitPrice: 100,
      total: 100,
      discountAmount: 0,
      isCortesia: false,
      taxAmount: 0,
      orderPromotionId: null,
      modifiers: [],
    })
    const premio = {
      id: 'premio',
      discountId: null,
      type: 'FIXED_AMOUNT',
      value: 100,
      amount: 100,
      isAutomatic: false,
      appliedToItemIds: [],
      createdAt: new Date(1),
      reparto: { v: 1, alcance: 'DIRIGIDO', conPromociones: null, espejo: false, regalo: true, renglones: { platillo: 10000 } },
    }
    tx.order.findUnique.mockResolvedValue({
      ...order(),
      subtotal: 200,
      discountAmount: 100,
      taxAmount: 0,
      orderDiscounts: [premio],
      items: [item('platillo', 'p1'), item('otro', 'p2')],
    })
    tx.orderItem.findMany.mockResolvedValue([
      { id: 'platillo', total: 100, discountAmount: 0, orderPromotionId: null, isCortesia: false, taxAmount: 0 },
      { id: 'otro', total: 100, discountAmount: 0, orderPromotionId: null, isCortesia: false, taxAmount: 0 },
    ])
    tx.orderDiscount.findMany.mockResolvedValue([premio])
    await tpv.applyPredefinedDiscount('venue', 'order', 'discount', 'staff')
    expect(tx.orderDiscount.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ amount: 10 }) }))
  })

  const conCortesiaDeCien = () => ({
    ...order(),
    subtotal: 150,
    discountAmount: 100,
    taxAmount: 0,
    items: [
      {
        id: 'regalo',
        productId: 'p1',
        product: { id: 'p1', categoryId: 'c1', taxRate: 0.16 },
        quantity: 1,
        unitPrice: 100,
        total: 100,
        discountAmount: 100,
        isCortesia: true,
        taxAmount: 0,
        orderPromotionId: null,
        modifiers: [],
      },
      {
        id: 'pan',
        productId: 'p2',
        product: { id: 'p2', categoryId: 'c1', taxRate: 0.16 },
        quantity: 1,
        unitPrice: 50,
        total: 50,
        discountAmount: 0,
        isCortesia: false,
        taxAmount: 0,
        orderPromotionId: null,
        modifiers: [],
      },
    ],
  })
  const conCortesiaYPan = () => {
    // Como la guarda la TPV (`order.tpv.service.ts`, cortesía de un renglón): su fila COMP espejo, que Mesas cuenta como descuento puesto.
    tx.order.findUnique.mockResolvedValue({
      ...conCortesiaDeCien(),
      orderDiscounts: [
        {
          id: 'cortesia',
          discountId: null,
          type: 'COMP',
          value: 100,
          amount: 100,
          isComp: true,
          appliedToItemIds: ['regalo'],
          reparto: nuevoRepartoDirigido(100, { regalo: 100 }, { espejo: true }),
        },
      ],
    })
    tx.orderItem.findMany.mockResolvedValue([
      { id: 'regalo', total: 100, discountAmount: 100, orderPromotionId: null, isCortesia: true, taxAmount: 0 },
      { id: 'pan', total: 50, discountAmount: 0, orderPromotionId: null, isCortesia: false, taxAmount: 0 },
    ])
  }
  // hz:b269897f:D16 (founder 6-dic: la compra mínima se mide DESPUÉS de los otros descuentos, como Mesas): la cortesía de $100 es un
  // descuento ya puesto, la cuenta va en $50 y un mínimo de $100 ya no llega. Antes (Codex r3 V6) se medía contra los $150 y entraba.
  it('D16: un descuento FIJO de $10 con mínimo de $100 NO entra con una cortesía de $100 + $50 (quedan $50, como Mesas)', async () => {
    conCortesiaYPan()
    tx.discount.findMany.mockResolvedValue([{ ...discount, type: 'FIXED_AMOUNT', value: 10, minPurchaseAmount: 100 }])
    await expect(tpv.applyPredefinedDiscount('venue', 'order', 'discount', 'staff')).rejects.toMatchObject({ statusCode: 400 })
    expect(tx.orderDiscount.create).not.toHaveBeenCalled()
  })
  it('control — Codex r3 V6: con un mínimo que sí llega ($50), el FIJO de $10 sigue aplicando entero con la cortesía (cobra $40)', async () => {
    conCortesiaYPan()
    tx.discount.findMany.mockResolvedValue([{ ...discount, type: 'FIXED_AMOUNT', value: 10, minPurchaseAmount: 50 }])
    const res = await tpv.applyPredefinedDiscount('venue', 'order', 'discount', 'staff')
    expect(tx.orderDiscount.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ amount: 10 }) }))
    expect(res.newOrderTotal).toBe(40) // 150 − (100 de la cortesía + 10)
  })
  it('control — Codex r3 V6: un 2×1 sigue contando lo regalado para armar el par, como hoy ($100)', async () => {
    tx.order.findUnique.mockResolvedValue({
      ...order(),
      subtotal: 200,
      discountAmount: 100,
      items: [
        {
          id: 'cafe1',
          productId: 'p1',
          product: { id: 'p1', categoryId: 'c1', taxRate: 0.16 },
          quantity: 1,
          unitPrice: 100,
          total: 100,
          discountAmount: 100,
          isCortesia: true,
          taxAmount: 0,
          orderPromotionId: null,
          modifiers: [],
        },
        {
          id: 'cafe2',
          productId: 'p1',
          product: { id: 'p1', categoryId: 'c1', taxRate: 0.16 },
          quantity: 1,
          unitPrice: 100,
          total: 100,
          discountAmount: 0,
          isCortesia: false,
          taxAmount: 0,
          orderPromotionId: null,
          modifiers: [],
        },
      ],
    })
    tx.discount.findMany.mockResolvedValue([{ ...discount, scope: 'QUANTITY', buyQuantity: 1, getQuantity: 1, getDiscountPercent: 100 }])
    tx.orderItem.findMany.mockResolvedValue([
      { id: 'cafe1', total: 100, discountAmount: 100, orderPromotionId: null, isCortesia: true, taxAmount: 0 },
      { id: 'cafe2', total: 100, discountAmount: 0, orderPromotionId: null, isCortesia: false, taxAmount: 0 },
    ])
    await tpv.applyPredefinedDiscount('venue', 'order', 'discount', 'staff')
    // Cambiar si un regalado cuenta para un 2×1 sería otra decisión comercial (residual R10), no R8.
    expect(tx.orderDiscount.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ amount: 100 }) }))
  })
})

describe('tarjetas de regalo: los automáticos no tocan una cuenta con renglones de tarjeta (R11)', () => {
  const renglon = (id: string, giftCardId: string | null) => ({
    id,
    productId: giftCardId ? null : 'p-1',
    product: giftCardId ? null : { id: 'p-1', categoryId: 'c-1', taxRate: 0.16 },
    modifiers: [],
    quantity: 1,
    unitPrice: 50,
    total: 50,
    discountAmount: 0,
    giftCardId,
  })

  it.each([
    ['sólo renglones de tarjeta', [renglon('oi-1', 'gc-1'), renglon('oi-2', 'gc-2')]],
    // Defensa en profundidad: la guardia basta con UN renglón de tarjeta (como `esCuentaDeTarjetasEnTx`), no exige todos.
    ['🔴 mezclada (un renglón de tarjeta y uno normal)', [renglon('oi-1', 'gc-1'), renglon('oi-2', null)]],
  ])('%s: vacío, sin evaluar el catálogo ni escribir', async (_caso, items) => {
    tx.order.findUnique.mockResolvedValue({ ...order(), items })
    expect(await tpv.applyAutomaticDiscounts('venue', 'order', 'staff')).toMatchObject({ applied: 0, totalSavings: 0 })
    expect(tx.discount.findMany).not.toHaveBeenCalled()
    expect(tx.orderDiscount.create).not.toHaveBeenCalled()
    expect(tx.order.update).not.toHaveBeenCalled()
  })
})

describe('D5: la ruta vieja de cupón aparta como la venta nueva (Codex r3 #1 y #3)', () => {
  it('una cuenta que ya trae otro cupón no acepta un segundo: el canje es uno por orden', async () => {
    tx.order.findUnique.mockResolvedValue({ ...order(), orderDiscounts: [{ id: 'od-a', couponCodeId: 'otro' }] })
    // hz:b269897f:D16: como la base, «¿TEN ya está entre los cupones de la cuenta?» no lo encuentra (la cuenta trae `otro`).
    const cupon = await tx.couponCode.findFirst()
    tx.couponCode.findFirst.mockImplementation(async (a?: { where?: { id?: { in?: string[] } } }) =>
      a?.where?.id?.in && !a.where.id.in.includes(cupon.id) ? null : cupon,
    )
    expect(await tpv.applyCouponCode('venue', 'order', 'TEN', 'staff')).toMatchObject({
      success: false,
      error: 'Esta cuenta ya tiene un cupón. Quítalo antes de aplicar otro.',
    })
    expect(tx.orderDiscount.create).not.toHaveBeenCalled()
  })

  it('el último uso ya apartado por otra venta: se rechaza con el texto de la caja', async () => {
    tx.couponCode.findFirst.mockResolvedValue({
      id: 'coupon',
      code: 'TEN',
      active: true,
      discount: { ...discount, maxUsesPerCustomer: null },
      minPurchaseAmount: null,
      maxUses: 1,
      currentUses: 0,
      maxUsesPerCustomer: null,
      validFrom: null,
      validUntil: null,
      _count: { redemptions: 0 },
    })
    // T-S (hz:cf2c4372:D4): los apartados se cuentan una vez por aplicación, en SQL (`apartadosDeCupones`).
    tx.$queryRaw.mockImplementation(async (plantilla: TemplateStringsArray | Prisma.Sql, ...valores: unknown[]) =>
      (Array.isArray(plantilla) ? Prisma.sql(plantilla as TemplateStringsArray, ...valores) : (plantilla as Prisma.Sql)).sql.includes(
        'count(DISTINCT',
      )
        ? [{ n: 1 }]
        : [{ id: 'order' }],
    )
    await expect(tpv.applyCouponCode('venue', 'order', 'TEN', 'staff')).rejects.toMatchObject({
      statusCode: 400,
      message: 'Este cupón ya alcanzó su límite de usos.',
    })
    expect(tx.orderDiscount.create).not.toHaveBeenCalled()
  })
})

describe('S5b — la red por traba (40P01): sólo se publica la bitácora del intento ganador (R65 b)', () => {
  const abortarElPrimerIntento = () => {
    let llamada = 0
    globalDb.$transaction.mockImplementation(async (cb: any) => {
      const r = await cb(tx)
      if (++llamada === 1) throw Object.assign(new Error('deadlock detected'), { code: '40P01' })
      return r
    })
    return () => llamada
  }

  it('[repetirNoDuplica:removeDiscountFromOrder] quitar un descuento: DISCOUNT_REMOVED sale UNA vez aunque el primer intento ya la había acumulado', async () => {
    const intentos = abortarElPrimerIntento()

    await tpv.removeDiscount('venue', 'order', 'od', 'staff')

    expect(intentos()).toBe(2)
    expect((logAction as jest.Mock).mock.calls.filter(c => c[0].action === 'DISCOUNT_REMOVED')).toHaveLength(1)
  })

  it('[repetirNoDuplica:applyAutomaticDiscounts] los automáticos: la bitácora publicada es la de UNA sola pasada, no la de las dos', async () => {
    // Referencia sin traba: cuántas bitácoras deja una pasada.
    await tpv.applyAutomaticDiscounts('venue', 'order', 'staff')
    const porPasada = (logAction as jest.Mock).mock.calls.length
    expect(porPasada).toBeGreaterThan(0)
    ;(logAction as jest.Mock).mockClear()
    creada = null
    tx = db()
    tx.orderDiscount.create.mockImplementation(
      async ({ data }: any) => (creada = { id: 'od-nueva', createdAt: new Date(0), appliedToItemIds: [], ...data }),
    )
    tx.orderDiscount.findMany.mockImplementation(async () => (creada ? [creada] : []))
    tx.order.findUniqueOrThrow = jest.fn(async () => tx.order.findUnique())
    const intentos = abortarElPrimerIntento()

    await tpv.applyAutomaticDiscounts('venue', 'order', 'staff')

    expect(intentos()).toBe(2)
    expect((logAction as jest.Mock).mock.calls).toHaveLength(porPasada)
  })
  it('[repetirNoDuplica:applyAutomaticDiscounts] motor real: dos descuentos, traba en los contadores y sólo uno vigente al reintentar ⇒ logAction recibe sólo el aviso del que quedó', async () => {
    tx.discount.findMany
      .mockResolvedValueOnce([
        { ...discount, id: 'z-first', priority: 10 },
        { ...discount, id: 'a-second', priority: 5 },
      ])
      .mockResolvedValue([{ ...discount, id: 'a-second', priority: 5 }])
    // Intento 1: aplica los dos y la traba salta al escribir el PRIMER contador (los avisos de los dos ya estaban acumulados).
    tx.discount.update.mockRejectedValueOnce(Object.assign(new Error('deadlock detected'), { code: '40P01' })).mockResolvedValue({})
    ;(logAction as jest.Mock).mockClear()

    const r = await tpv.applyAutomaticDiscounts('venue', 'order', 'staff')

    expect(r).toMatchObject({ applied: 1 })
    const avisos = (logAction as jest.Mock).mock.calls.map(c => c[0])
    expect(avisos).toHaveLength(1)
    expect(avisos[0]).toMatchObject({ data: expect.objectContaining({ discountId: 'a-second' }) })
  })

  it('[repetirNoDuplica:applyDiscountToOrder] aplicar un descuento: el aviso del intento abortado no sale; el ganador (rechazado por aprobación) no publica nada', async () => {
    let llamada = 0
    globalDb.$transaction.mockImplementation(async (cb: any) => {
      const r = await cb(tx)
      if (++llamada === 1) {
        // El intento 2 ya lo encuentra «requiere aprobación» (el negocio lo cambió): contesta sin escribir ni avisar.
        tx.discount.findMany.mockResolvedValue([{ ...discount, requiresApproval: true }])
        throw Object.assign(new Error('deadlock detected'), { code: '40P01' })
      }
      return r
    })
    ;(logAction as jest.Mock).mockClear()

    await tpv.applyPredefinedDiscount('venue', 'order', 'discount', 'staff')

    expect(llamada).toBe(2)
    expect((logAction as jest.Mock).mock.calls.filter(c => c[0].action === 'DISCOUNT_APPLIED')).toHaveLength(0)
  })
})

// hz:f34960c5:D5: el descuento manual y el cupón de la terminal no dejaban bitácora. Ahora sí, DESPUÉS del commit y a nombre
// de quien está en sesión (Staff.id), aunque no tenga membresía en la sucursal (la fila queda sin autor, como D3).
describe('D5 — manual y cupón dejan su bitácora, a nombre de la sesión y tras el commit', () => {
  it('manual: DISCOUNT_APPLIED con el Staff.id de la sesión', async () => {
    const r = await tpv.applyManualDiscount('venue', 'order', 'FIXED_AMOUNT', 10, 'Diez', 'sv-A', undefined, undefined, 'user-A')
    expect(r).toMatchObject({ success: true })
    expect(creada).toMatchObject({ appliedById: 'sv-A' })
    expect(logAction).toHaveBeenCalledWith(
      expect.objectContaining({
        staffId: 'user-A',
        venueId: 'venue',
        action: 'DISCOUNT_APPLIED',
        entity: 'Order',
        entityId: 'order',
        data: expect.objectContaining({ orderDiscountId: 'od-nueva', amount: 10, type: 'FIXED_AMOUNT', reason: 'Diez', source: 'manual' }),
      }),
    )
  })

  it('cupón: DISCOUNT_APPLIED con el Staff.id de la sesión y el código', async () => {
    const r = await tpv.applyCouponCode('venue', 'order', 'TEN', undefined, false, 'user-A')
    expect(r).toMatchObject({ success: true })
    expect(logAction).toHaveBeenCalledWith(
      expect.objectContaining({
        staffId: 'user-A',
        action: 'DISCOUNT_APPLIED',
        entityId: 'order',
        data: expect.objectContaining({ orderDiscountId: 'od-nueva', couponCode: 'TEN', discountId: 'discount', source: 'coupon' }),
      }),
    )
  })

  it('la bitácora sale después del commit: si la transacción falla, no hay bitácora', async () => {
    globalDb.$transaction.mockImplementation(async (cb: any) => {
      await cb(tx)
      throw new Error('commit falló')
    })
    await expect(
      tpv.applyManualDiscount('venue', 'order', 'FIXED_AMOUNT', 10, 'Diez', 'sv-A', undefined, undefined, 'user-A'),
    ).rejects.toThrow('commit falló')
    await expect(tpv.applyCouponCode('venue', 'order', 'TEN', 'sv-A', false, 'user-A')).rejects.toThrow('commit falló')
    expect(logAction).not.toHaveBeenCalled()
  })

  it('un rechazo (success:false) no escribe bitácora', async () => {
    tx.order.findUnique.mockResolvedValue({ ...order(), discountAmount: 100 })
    const r = await tpv.applyManualDiscount('venue', 'order', 'FIXED_AMOUNT', 10, 'Diez', 'sv-A', undefined, undefined, 'user-A')
    expect(r).toMatchObject({ success: false })
    expect(logAction).not.toHaveBeenCalled()
  })
})

// D2 (pizarrón hz:dcc49fe5:D2, 12-nov): el % en centavos enteros, mitad hacia arriba, como la TPV (BigDecimal) y ANDROID. En pesos
// flotantes 2.135 × 100 = 213.49999999999997: el 10 % de una cuenta de $21.35 daba $2.13 y la terminal mostraba $2.14.
describe('D2 — el % de la TPV en centavos: 10 % de una cuenta de $21.35 = $2.14 (antes $2.13)', () => {
  const cuenta = (extra: Record<string, unknown> = {}) => ({ ...order(), subtotal: 21.35, total: 21.35, taxAmount: 0, ...extra })
  const renglon = { id: 'n', total: 21.35, discountAmount: 0, orderPromotionId: null, taxAmount: 0 }
  beforeEach(() => {
    tx.order.findUnique.mockImplementation(async () => cuenta())
    globalDb.order.findUnique.mockImplementation(async () => cuenta())
    tx.orderItem.findMany.mockResolvedValue([renglon])
  })
  const guardado = () => tx.orderDiscount.create.mock.calls[0][0].data.amount

  it('🔴 cupón en cuenta abierta: $2.14 en la fila y en la cuenta', async () => {
    await tpv.applyCouponCode('venue', 'order', 'TEN', 'staff')
    expect(Number(guardado())).toBe(2.14)
    expect(tx.order.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ discountAmount: 2.14 }) }))
  })
  it('cupón con tope de $2.00: $2.00', async () => {
    const cupon = await tx.couponCode.findFirst()
    tx.couponCode.findFirst.mockResolvedValue({ ...cupon, discount: { ...discount, maxDiscountAmount: 2 } })
    await tpv.applyCouponCode('venue', 'order', 'TEN', 'staff')
    expect(Number(guardado())).toBe(2)
  })
  it('🔴 descuento manual del 10 % (motor): $2.14', async () => {
    await tpv.applyManualDiscount('venue', 'order', 'PERCENTAGE', 10, 'Diez', 'staff')
    expect(Number(guardado())).toBe(2.14)
  })
  it('🔴 descuento del catálogo del 10 % (motor): $2.14', async () => {
    tx.order.findUnique.mockImplementation(async () =>
      cuenta({
        items: [
          { ...renglon, productId: 'p', product: { id: 'p', categoryId: 'c', taxRate: 0 }, quantity: 1, unitPrice: 21.35, modifiers: [] },
        ],
      }),
    )
    await tpv.applyPredefinedDiscount('venue', 'order', 'discount', 'staff')
    expect(Number(guardado())).toBe(2.14)
  })
  it('🔴 la vista previa del cupón dice lo mismo que se aplica: $2.14', async () => {
    const r = await tpv.validateCoupon('venue', 'TEN', 21.35)
    expect(r.estimatedSavings).toBe(2.14)
  })
  it('🔴 la lista de descuentos disponibles estima $2.14', async () => {
    const r = await tpv.getAvailableDiscounts('venue', 'order')
    expect(r.find(d => d.id === 'discount')?.estimatedSavings).toBe(2.14)
  })
})

// hz:2a215c44:D4 (founder, 8-dic: «a», como Toast): un descuento con un cupón activo sólo se da con su código. No sale en la lista de
// la TPV ni se pone a mano por su id; el que está asignado a la clienta de la cuenta (premio de referidos, su ficha) sí.
describe('D4 — un descuento con cupón sólo se da con su código', () => {
  const sinCupon = { ...discount, id: 'libre', name: 'Libre' }
  const deCupon = { ...discount, id: 'discount', name: 'Cupón 80 % Postres', isAutomatic: false }
  // Sólo `discount` tiene cupón activo; `asignadoALaClienta` lo pone en la lista de `customer` (lo que lee `getCustomerDiscounts`).
  const conCupon = (db: any) =>
    // Codex r2: sólo cuenta el cupón ACTIVO; si alguien quita ese filtro, estas pruebas truenan.
    db.couponCode.groupBy.mockImplementation(async ({ where }: any) =>
      where.active === true ? (where.discountId.in as string[]).filter(id => id === 'discount').map(discountId => ({ discountId })) : [],
    )
  const asignadoALaClienta = (db: any, extra: Record<string, unknown> = {}) =>
    db.customerDiscount.findMany.mockImplementation(async ({ where }: any) =>
      where.customerId === 'customer'
        ? [{ id: 'cd', discountId: 'discount', discount: deCupon, maxUses: null, usageCount: 0, validUntil: null, active: true, ...extra }]
        : [],
    )
  it('🔴 la lista de la TPV no ofrece el descuento que tiene cupón; el de catálogo sigue', async () => {
    globalDb.discount.findMany.mockResolvedValue([sinCupon, deCupon])
    conCupon(globalDb)
    const r = await tpv.getAvailableDiscounts('venue', 'order')
    expect(r.map(d => d.id)).toEqual(['libre'])
  })
  it('🔴 aplicarlo a mano por su id se rechaza con qué hacer, sin escribir nada', async () => {
    tx.discount.findMany.mockResolvedValue([deCupon])
    tx.discount.findFirst.mockResolvedValue(deCupon)
    conCupon(tx)
    const r = await tpv.applyPredefinedDiscount('venue', 'order', 'discount', 'staff')
    expect(r).toMatchObject({ success: false, error: 'Este descuento es de un cupón: pide el código al cliente y ponlo en «Cupón».' })
    expect(tx.orderDiscount.create).not.toHaveBeenCalled()
  })
  it('el descuento asignado a la clienta de la cuenta sí sale en la lista aunque tenga cupón (premio de referidos)', async () => {
    globalDb.discount.findMany.mockResolvedValue([sinCupon, deCupon])
    conCupon(globalDb)
    asignadoALaClienta(globalDb)
    const r = await tpv.getAvailableDiscounts('venue', 'order')
    expect(r.map(d => d.id).sort()).toEqual(['discount', 'libre'])
  })
  it('y se puede poner a mano en la cuenta de esa clienta', async () => {
    tx.discount.findMany.mockResolvedValue([deCupon])
    tx.discount.findFirst.mockResolvedValue(deCupon)
    conCupon(tx)
    asignadoALaClienta(tx)
    const r = await tpv.applyPredefinedDiscount('venue', 'order', 'discount', 'staff')
    expect(r.error).toBeUndefined()
    expect(tx.orderDiscount.create).toHaveBeenCalled()
  })
  it('en la cuenta de OTRA clienta sigue rechazado', async () => {
    tx.order.findUnique.mockResolvedValue({ ...order(), customerId: 'otra' })
    tx.discount.findMany.mockResolvedValue([deCupon])
    tx.discount.findFirst.mockResolvedValue(deCupon)
    conCupon(tx)
    asignadoALaClienta(tx)
    expect(await tpv.applyPredefinedDiscount('venue', 'order', 'discount', 'staff')).toMatchObject({ success: false })
    expect(tx.orderDiscount.create).not.toHaveBeenCalled()
  })
  it('🔴 Codex r1 #3: una asignación agotada no abre la excepción (se rechaza como cualquier otra cuenta)', async () => {
    tx.discount.findMany.mockResolvedValue([deCupon])
    tx.discount.findFirst.mockResolvedValue(deCupon)
    conCupon(tx)
    asignadoALaClienta(tx, { maxUses: 1, usageCount: 1 })
    const r = await tpv.applyPredefinedDiscount('venue', 'order', 'discount', 'staff')
    expect(r).toMatchObject({ success: false })
    expect(tx.orderDiscount.create).not.toHaveBeenCalled()
  })
  it('regresión: el cupón con su código sigue aplicando ese mismo descuento', async () => {
    conCupon(tx)
    const r = await tpv.applyCouponCode('venue', 'order', 'TEN', 'staff')
    expect(r.success).toBe(true)
  })
  it('regresión: un automático con cupón se sigue poniendo solo', async () => {
    conCupon(tx)
    const r = await tpv.applyAutomaticDiscounts('venue', 'order', 'staff')
    expect(r.applied).toBe(1)
  })
})

// 🔴 hz:6bbbf4a8:D1: la cortesía de TODA la cuenta regala toda la cuenta, el combo incluido, igual que «Cortesía en la cuenta» del POS, la
// cortesía del catálogo en Mesas del POS (D13 «b», founder 5-dic), la cortesía a mano del motor (`conPromociones: true`) y la cola sin red
// de la TPV. Antes, en la TPV, el cupón guardaba lo que quedaba de la cuenta CON el combo pero lo repartía SIN él (desde 11fc4fef5, 9-dic),
// y la del catálogo se medía sin el combo pero contra lo que valían A y B ANTES de otros descuentos: guardaban más de lo que repartían, y
// la factura con IVA mezclado se bloqueaba (el lector fiscal rechaza un reparto incompleto).
describe('🔴 hz:6bbbf4a8:D1 — la cortesía de toda la cuenta con un combo reparte lo mismo que guarda', () => {
  const renglon = (id: string, orderPromotionId: string | null = null) => ({
    id,
    productId: `p-${id}`,
    product: { id: `p-${id}`, categoryId: 'c1', taxRate: 0 },
    quantity: 1,
    unitPrice: 100,
    total: 100,
    taxAmount: 0,
    orderPromotionId,
    modifiers: [],
  })
  // A y B de $100 y un combo de $100 (renglón de promoción).
  const items = [renglon('a'), renglon('b'), renglon('combo', 'op')]
  const cincuentaDeCuenta = {
    id: 'previa',
    discountId: 'previa',
    type: 'PERCENTAGE',
    value: 50,
    amount: 100,
    taxReduction: 0,
    appliedToItemIds: [],
    createdAt: new Date(0),
    reparto: { v: 1, alcance: 'CUENTA', conPromociones: false, espejo: false, renglones: { a: 5000, b: 5000 }, sobreLoRebajado: true },
  }
  const cortesia = { ...discount, id: 'cortesia', name: 'Cortesía', type: 'COMP', value: 100, scope: 'ORDER', isAutomatic: false }

  function mesa(previas: any[] = [], lineas: any[] = items) {
    const yaDescontado = previas.reduce((s, f) => s + f.amount, 0)
    const subtotal = lineas.reduce((s, x) => s + x.total, 0)
    tx.order.findUnique.mockResolvedValue({
      ...order(),
      subtotal,
      discountAmount: yaDescontado,
      taxAmount: 0,
      total: subtotal - yaDescontado,
      orderDiscounts: previas,
      items: lineas,
    })
    tx.orderItem.findMany.mockResolvedValue(
      lineas.map(x => ({ ...x, discountAmount: 0, product: x.product ? { categoryId: 'c1' } : null })),
    )
    tx.discount.findFirst.mockResolvedValue(cortesia)
    tx.discount.findMany.mockResolvedValue([cortesia])
    const cupon = {
      id: 'coupon',
      code: 'GRATIS',
      active: true,
      discount: cortesia,
      minPurchaseAmount: null,
      maxUses: null,
      currentUses: 0,
      maxUsesPerCustomer: 1,
      validFrom: null,
      validUntil: null,
      _count: { redemptions: 0 },
    }
    tx.couponCode.findFirst.mockResolvedValue(cupon)
    const nuevas: any[] = []
    tx.orderDiscount.create.mockImplementation(async ({ data }: any) => {
      const fila = { id: `n${nuevas.length}`, createdAt: new Date(nuevas.length + 1), appliedToItemIds: [], ...data }
      nuevas.push(fila)
      return fila
    })
    tx.orderDiscount.findMany.mockImplementation(async () => [...previas, ...nuevas])
    return nuevas
  }
  /** Lo que la fila guarda y lo que reparte al final (la última escritura de la sincronización sobre ella). */
  function guardaYReparte(fila: any) {
    const escrituras = tx.orderDiscount.update.mock.calls.filter(([a]: any) => a.where.id === fila.id).map(([a]: any) => a.data)
    const ultima = [...escrituras].reverse()
    const amount = Number(ultima.find((d: any) => d.amount !== undefined)?.amount ?? fila.amount)
    const renglones = (ultima.find((d: any) => d.reparto)?.reparto ?? fila.reparto).renglones as Record<string, number>
    return { guarda: amount, reparte: Object.values(renglones).reduce((s, c) => s + c, 0) / 100, renglones }
  }

  it('cupón de cortesía: guarda $300 y los reparte en A, B y el combo (antes repartía $200: la mesa en $0 y la factura bloqueada)', async () => {
    const nuevas = mesa()
    expect(await tpv.applyCouponCode('venue', 'order', 'GRATIS', 'staff', true)).toMatchObject({ success: true, amount: 300 })
    expect(nuevas[0].reparto).toMatchObject({ alcance: 'CUENTA', conPromociones: true })
    expect(guardaYReparte(nuevas[0])).toEqual({ guarda: 300, reparte: 300, renglones: { a: 10000, b: 10000, combo: 10000 } })
    expect(tx.order.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ discountAmount: 300 }) }))
  })

  it('cupón de cortesía tras un 50 % de la cuenta: guarda los $200 que quedan y los reparte (el combo completo)', async () => {
    const nuevas = mesa([cincuentaDeCuenta])
    expect(await tpv.applyCouponCode('venue', 'order', 'GRATIS', 'staff', true)).toMatchObject({ success: true, amount: 200 })
    expect(guardaYReparte(nuevas[0])).toEqual({ guarda: 200, reparte: 200, renglones: { a: 5000, b: 5000, combo: 10000 } })
    expect(tx.order.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ discountAmount: 300 }) }))
  })

  it('cortesía del catálogo: regala también el combo (antes guardaba $200 y la mesa cobraba el combo, distinto que sin red y que el POS)', async () => {
    const nuevas = mesa()
    expect(await tpv.applyPredefinedDiscount('venue', 'order', 'cortesia', 'staff', {})).toMatchObject({ success: true, amount: 300 })
    expect(nuevas[0].reparto).toMatchObject({ alcance: 'CUENTA', conPromociones: true })
    expect(guardaYReparte(nuevas[0])).toEqual({ guarda: 300, reparte: 300, renglones: { a: 10000, b: 10000, combo: 10000 } })
    expect(tx.order.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ discountAmount: 300 }) }))
  })

  it('cortesía del catálogo tras un 50 % de la cuenta: guarda los $200 que quedan y los reparte (antes guardaba $200 y repartía $100)', async () => {
    const nuevas = mesa([cincuentaDeCuenta])
    expect(await tpv.applyPredefinedDiscount('venue', 'order', 'cortesia', 'staff', {})).toMatchObject({ success: true, amount: 200 })
    expect(guardaYReparte(nuevas[0])).toEqual({ guarda: 200, reparte: 200, renglones: { a: 5000, b: 5000, combo: 10000 } })
    expect(tx.order.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ discountAmount: 300 }) }))
  })

  it('cortesía del catálogo CON tope de $120: rebaja hasta su tope, repartida también en el combo (como la cortesía con tope de Mesas)', async () => {
    const nuevas = mesa()
    const conTope = { ...cortesia, maxDiscountAmount: 120 }
    tx.discount.findFirst.mockResolvedValue(conTope)
    tx.discount.findMany.mockResolvedValue([conTope])
    expect(await tpv.applyPredefinedDiscount('venue', 'order', 'cortesia', 'staff', {})).toMatchObject({ success: true, amount: 120 })
    expect(guardaYReparte(nuevas[0])).toEqual({ guarda: 120, reparte: 120, renglones: { a: 4000, b: 4000, combo: 4000 } })
  })

  it('Codex r1 #3: la cortesía AUTOMÁTICA no toca el combo (invariante 7 de promociones: nada automático se encima a un combo)', async () => {
    const nuevas = mesa()
    const automatica = { ...cortesia, isAutomatic: true }
    tx.discount.findFirst.mockResolvedValue(automatica)
    tx.discount.findMany.mockResolvedValue([automatica])
    await tpv.applyAutomaticDiscounts('venue', 'order', 'staff')
    expect(nuevas).toHaveLength(1)
    expect(guardaYReparte(nuevas[0])).toEqual({ guarda: 200, reparte: 200, renglones: { a: 10000, b: 10000 } })
  })

  it('Codex r2 #2: una cortesía configurada como automática, elegida de la lista por el gerente, tampoco toca el combo y cuadra', async () => {
    const nuevas = mesa()
    const automatica = { ...cortesia, isAutomatic: true }
    tx.discount.findFirst.mockResolvedValue(automatica)
    tx.discount.findMany.mockResolvedValue([automatica])
    expect(await tpv.applyPredefinedDiscount('venue', 'order', 'cortesia', 'staff', {})).toMatchObject({ success: true, amount: 200 })
    expect(guardaYReparte(nuevas[0])).toEqual({ guarda: 200, reparte: 200, renglones: { a: 10000, b: 10000 } })
  })

  it('Codex r3 #2: el cupón ligado a una cortesía AUTOMÁTICA tampoco toca el combo (como el motor): tope $80 en A y B', async () => {
    const nuevas = mesa()
    const automatica = { ...cortesia, isAutomatic: true, maxDiscountAmount: 80 }
    tx.couponCode.findFirst.mockResolvedValue({ ...(await tx.couponCode.findFirst()), discount: automatica })
    expect(await tpv.applyCouponCode('venue', 'order', 'GRATIS', 'staff', true)).toMatchObject({ success: true, amount: 80 })
    expect(nuevas[0].reparto).toMatchObject({ alcance: 'CUENTA', conPromociones: false })
    expect(guardaYReparte(nuevas[0])).toEqual({ guarda: 80, reparte: 80, renglones: { a: 4000, b: 4000 } })
  })

  it('el cupón de una cortesía AUTOMÁTICA SIN tope regala sólo A y B: guarda los $200 que reparte (el combo se cobra)', async () => {
    const nuevas = mesa()
    const automatica = { ...cortesia, isAutomatic: true }
    tx.couponCode.findFirst.mockResolvedValue({ ...(await tx.couponCode.findFirst()), discount: automatica })
    expect(await tpv.applyCouponCode('venue', 'order', 'GRATIS', 'staff', true)).toMatchObject({ success: true, amount: 200 })
    expect(guardaYReparte(nuevas[0])).toEqual({ guarda: 200, reparte: 200, renglones: { a: 10000, b: 10000 } })
  })

  it('el cupón FIJO AUTOMÁTICO de $250 con un combo rebaja sólo A y B: guarda los $200 que reparte', async () => {
    const nuevas = mesa()
    const fijoAutomatico = { ...cortesia, id: 'fijo', name: 'Fijo', type: 'FIXED_AMOUNT', value: 250, isAutomatic: true }
    tx.couponCode.findFirst.mockResolvedValue({ ...(await tx.couponCode.findFirst()), discount: fijoAutomatico })
    expect(await tpv.applyCouponCode('venue', 'order', 'GRATIS', 'staff', true)).toMatchObject({ success: true, amount: 200 })
    expect(guardaYReparte(nuevas[0])).toEqual({ guarda: 200, reparte: 200, renglones: { a: 10000, b: 10000 } })
  })

  it('Codex r2 #3: con un «Importe personalizado» y un combo, la cortesía del catálogo regala la cuenta entera (la mesa en $0)', async () => {
    const libre = { ...renglon('libre'), productId: null, product: null }
    const nuevas = mesa([], [renglon('a'), libre, renglon('combo', 'op')])
    expect(await tpv.applyPredefinedDiscount('venue', 'order', 'cortesia', 'staff', {})).toMatchObject({ success: true, amount: 300 })
    expect(guardaYReparte(nuevas[0])).toEqual({ guarda: 300, reparte: 300, renglones: { a: 10000, libre: 10000, combo: 10000 } })
    expect(tx.order.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ discountAmount: 300 }) }))
  })

  it('control — el cupón de % sigue sin tocar el combo (D5, founder 8-dic «A»)', async () => {
    const nuevas = mesa()
    const diez = { ...cortesia, type: 'PERCENTAGE', value: 10 }
    tx.couponCode.findFirst.mockResolvedValue({ ...(await tx.couponCode.findFirst()), discount: diez })
    expect(await tpv.applyCouponCode('venue', 'order', 'GRATIS', 'staff', true)).toMatchObject({ success: true, amount: 20 })
    expect(nuevas[0].reparto).toMatchObject({ alcance: 'CUENTA', conPromociones: false })
    expect(guardaYReparte(nuevas[0])).toEqual({ guarda: 20, reparte: 20, renglones: { a: 1000, b: 1000 } })
  })

  it('hz:6bbbf4a8:D2 — fijo AUTOMÁTICO de $250 tras un 50 % de la cuenta: guarda al aplicarse los $100 que les caben a A y B (antes $200: la mesa en $0 y el combo sin cobrar)', async () => {
    const nuevas = mesa([cincuentaDeCuenta])
    const fijoAutomatico = { ...cortesia, id: 'fijo', name: 'Fijo', type: 'FIXED_AMOUNT', value: 250, isAutomatic: true }
    tx.discount.findFirst.mockResolvedValue(fijoAutomatico)
    tx.discount.findMany.mockResolvedValue([fijoAutomatico])
    await tpv.applyAutomaticDiscounts('venue', 'order', 'staff')
    expect(nuevas).toHaveLength(1)
    expect(guardaYReparte(nuevas[0])).toEqual({ guarda: 100, reparte: 100, renglones: { a: 5000, b: 5000 } })
  })

  it('hz:6bbbf4a8:D2 — cortesía AUTOMÁTICA tras un 50 % de la cuenta: regala al aplicarse los $100 que les quedan a A y B (antes guardaba $200)', async () => {
    const nuevas = mesa([cincuentaDeCuenta])
    const automatica = { ...cortesia, isAutomatic: true }
    tx.discount.findFirst.mockResolvedValue(automatica)
    tx.discount.findMany.mockResolvedValue([automatica])
    await tpv.applyAutomaticDiscounts('venue', 'order', 'staff')
    expect(nuevas).toHaveLength(1)
    expect(guardaYReparte(nuevas[0])).toEqual({ guarda: 100, reparte: 100, renglones: { a: 5000, b: 5000 } })
  })

  it('control — sin permiso de cortesía, el cupón y el catálogo siguen rechazándose (403)', async () => {
    mesa()
    await expect(tpv.applyCouponCode('venue', 'order', 'GRATIS', 'staff', false)).rejects.toThrow('No tienes permiso para dar cortesías')
    await expect(tpv.applyPredefinedDiscount('venue', 'order', 'cortesia', 'staff')).rejects.toThrow('No tienes permiso para dar cortesías')
  })
})
