/**
 * 🔴 EL guardrail de la comisión frente a los descuentos.
 *
 * Dos defectos, encontrados con un mes de diferencia, en la misma aritmética:
 *
 * **(1) 2026-08-17 — el descuento de RENGLÓN no restaba.** `calculateBaseAmount`
 * (comisión general) parte de `payment.amount` — lo PAGADO, ya neto — y
 * `includeDiscount=true` lo suma de vuelta. Pero `calculateCategoryFilteredAmount`
 * y `calculateLeftoverAmount` partían de `unitPrice × quantity` — el BRUTO — así
 * que con el default (`includeDiscount=false`) comisionaban dinero que el negocio
 * nunca recibió, y con `includeDiscount=true` sumaban el descuento ENCIMA del
 * bruto: lo contaban dos veces. Era invisible mientras `OrderItem.discountAmount`
 * llegaba siempre en 0 desde el POS (el payload tiraba el `discountId`).
 *
 * **(2) 2026-08-18 — el descuento de ORDEN seguía sin restar, y el importe libre
 * aportaba CERO.** Aun neta de renglón, la base por categoría ignoraba el
 * descuento aplicado a toda la cuenta, y la consulta filtraba por
 * `product.categoryId`, así que un renglón de "Otro importe" (sin producto) no
 * caía ni en el `in` ni en el `notIn`: desaparecía de las dos bases.
 *
 * Hoy las tres bases salen de UNA sola función pura (`commission-base.ts`) con
 * dos modos explícitos:
 *
 *   LO_COBRADO (`includeDiscount=false`, default) → bruto − descuento de renglón
 *                                                   − parte prorrateada del de orden
 *   PRECIO_DE_LISTA (`includeDiscount=true`)      → `unitPrice × quantity`
 */
import { Prisma } from '@prisma/client'
import prisma from '../../../../../src/utils/prismaClient'
import {
  calculateBaseAmount,
  calculateCategoryFilteredAmount,
  calculateLeftoverAmount,
  ivaDelCobro,
  listaDeLaOrden,
  type OrdenParaReparto,
} from '../../../../../src/services/dashboard/commission/commission-utils'
import { repartir } from '../../../../../src/services/dashboard/commission/repartoPorCobro'

const CONFIG_DEFAULT = { includeTax: false, includeDiscount: false }
/** El tratamiento que los triggers del producto dejan para su tasa (la póliza lee el tratamiento, no la tasa). */
const tratamientoDe = (taxRate: number) => (taxRate === 0.08 ? 'IVA_8' : taxRate === 0 ? 'IVA_0' : 'IVA_16') as 'IVA_8' | 'IVA_0' | 'IVA_16'
const CONFIG_PRE_DESCUENTO = { includeTax: false, includeDiscount: true }

/** Un renglón como lo devuelve la consulta: `categoryId = null` ⇒ "Otro importe". */
function linea(unitPrice: number, quantity: number, discountAmount: number, taxAmount = 0, categoryId: string | null = 'cat-1') {
  return { quantity, unitPrice, taxAmount, discountAmount, product: categoryId ? { categoryId } : null }
}

/** `Order.discountAmount` guarda el TOTAL: descuentos de renglón + el de orden. */
function orden(discountAmount: number) {
  ;(prisma.order.findUnique as jest.Mock).mockResolvedValue({ discountAmount })
}

beforeEach(() => {
  orden(0)
})

describe('comisión por categoría — el descuento por línea SÍ resta', () => {
  it('🔴 default: la base es lo COBRADO, no el precio de lista', async () => {
    // $100 de línea con −$20: el negocio recibió $80. Comisionar sobre $100 le
    // paga al mesero por dinero que nunca entró.
    ;(prisma.orderItem.findMany as jest.Mock).mockResolvedValue([linea(100, 1, 20)])
    orden(20)

    const base = await calculateCategoryFilteredAmount('order-1', ['cat-1'], CONFIG_DEFAULT)

    expect(base).toBe(80)
  })

  it('🔴 includeDiscount=true: pre-descuento, NUNCA bruto + descuento', async () => {
    // La opción significa "comisiona sobre el valor antes del descuento" ($100),
    // igual que en calculateBaseAmount. Antes daba $120: descuento contado dos veces.
    ;(prisma.orderItem.findMany as jest.Mock).mockResolvedValue([linea(100, 1, 20)])
    orden(20)

    const base = await calculateCategoryFilteredAmount('order-1', ['cat-1'], CONFIG_PRE_DESCUENTO)

    expect(base).toBe(100)
  })

  it('un descuento mayor que la línea no deja la base negativa', async () => {
    // El descuento se calcula sobre producto+modificadores, pero esta base usa
    // unitPrice×quantity (sin modificadores): puede quedar por debajo del
    // descuento. Una línea así aporta 0, jamás resta a las demás.
    ;(prisma.orderItem.findMany as jest.Mock).mockResolvedValue([linea(10, 1, 30), linea(100, 1, 0)])
    orden(30)

    const base = await calculateCategoryFilteredAmount('order-1', ['cat-1'], CONFIG_DEFAULT)

    expect(base).toBe(100)
  })

  it('regresión: sin descuento nada cambia, y el impuesto sigue componiendo igual', async () => {
    ;(prisma.orderItem.findMany as jest.Mock).mockResolvedValue([linea(100, 2, 0, 16)])

    expect(await calculateCategoryFilteredAmount('order-1', ['cat-1'], CONFIG_DEFAULT)).toBe(200)
    expect(await calculateCategoryFilteredAmount('order-1', ['cat-1'], { includeTax: true, includeDiscount: false })).toBe(216)
  })

  it('sólo suma las líneas de SUS categorías', async () => {
    ;(prisma.orderItem.findMany as jest.Mock).mockResolvedValue([
      linea(300, 1, 0, 0, 'cat-servicios'),
      linea(100, 1, 0, 0, 'cat-productos'),
    ])

    expect(await calculateCategoryFilteredAmount('order-1', ['cat-servicios'], CONFIG_DEFAULT)).toBe(300)
  })
})

describe('🔴 el descuento de ORDEN también baja la base (2026-08-18)', () => {
  it('se prorratea entre las líneas y sólo la parte de esta categoría resta', async () => {
    // Cuenta de $400 ($300 servicios + $100 productos) con −$40 sobre el total.
    // A servicios le toca 300/400 × 40 = $30 → base $270. Antes: $300.
    ;(prisma.orderItem.findMany as jest.Mock).mockResolvedValue([
      linea(300, 1, 0, 0, 'cat-servicios'),
      linea(100, 1, 0, 0, 'cat-productos'),
    ])
    orden(40)

    expect(await calculateCategoryFilteredAmount('order-1', ['cat-servicios'], CONFIG_DEFAULT)).toBe(270)
  })

  it('no cuenta dos veces el descuento de renglón (Order.discountAmount los incluye)', async () => {
    // Renglón −$20 y NADA de descuento de orden: `Order.discountAmount` = 20.
    // La parte de ORDEN es 20 − 20 = 0, así que la base queda en $80, no en $60.
    ;(prisma.orderItem.findMany as jest.Mock).mockResolvedValue([linea(100, 1, 20)])
    orden(20)

    expect(await calculateCategoryFilteredAmount('order-1', ['cat-1'], CONFIG_DEFAULT)).toBe(80)
  })

  it('PRECIO_DE_LISTA lo ignora: se comisiona el catálogo completo', async () => {
    ;(prisma.orderItem.findMany as jest.Mock).mockResolvedValue([
      linea(300, 1, 0, 0, 'cat-servicios'),
      linea(100, 1, 0, 0, 'cat-productos'),
    ])
    orden(40)

    expect(await calculateCategoryFilteredAmount('order-1', ['cat-servicios'], CONFIG_PRE_DESCUENTO)).toBe(300)
  })
})

describe('comisión del sobrante (catch-all) — misma aritmética', () => {
  it('🔴 default neto, includeDiscount pre-descuento', async () => {
    ;(prisma.orderItem.findMany as jest.Mock).mockResolvedValue([linea(100, 1, 20, 0, 'cat-libre')])
    orden(20)

    expect(await calculateLeftoverAmount('order-1', ['cat-reclamada'], CONFIG_DEFAULT)).toBe(80)
    expect(await calculateLeftoverAmount('order-1', ['cat-reclamada'], CONFIG_PRE_DESCUENTO)).toBe(100)
  })

  it('🔴 un renglón de "Otro importe" SÍ entra en el sobrante (2026-08-18)', async () => {
    // Bug real: `product: { categoryId: { notIn: [...] } }` descarta las líneas
    // SIN producto, así que una venta de importe libre no generaba ninguna
    // comisión en cuanto existía UNA configuración por categoría.
    ;(prisma.orderItem.findMany as jest.Mock).mockResolvedValue([linea(300, 1, 0, 0, 'cat-reclamada'), linea(150, 1, 0, 0, null)])

    expect(await calculateLeftoverAmount('order-1', ['cat-reclamada'], CONFIG_DEFAULT)).toBe(150)
  })

  it('el importe libre NO se cuela en una base por categoría', async () => {
    ;(prisma.orderItem.findMany as jest.Mock).mockResolvedValue([linea(300, 1, 0, 0, 'cat-reclamada'), linea(150, 1, 0, 0, null)])

    expect(await calculateCategoryFilteredAmount('order-1', ['cat-reclamada'], CONFIG_DEFAULT)).toBe(300)
  })

  it('las dos bases juntas suman la orden completa (nada se cae por el hueco)', async () => {
    ;(prisma.orderItem.findMany as jest.Mock).mockResolvedValue([
      linea(300, 1, 0, 0, 'cat-reclamada'),
      linea(100, 1, 0, 0, 'cat-otra'),
      linea(100, 1, 0, 0, null),
    ])
    orden(50)

    const porCategoria = await calculateCategoryFilteredAmount('order-1', ['cat-reclamada'], CONFIG_DEFAULT)
    const sobrante = await calculateLeftoverAmount('order-1', ['cat-reclamada'], CONFIG_DEFAULT)

    expect(porCategoria + sobrante).toBe(450) // 500 − 50 de descuento de orden
  })
})

/**
 * Medición del §11 del spec de pago por servicio (H4, 5-oct-2026), con la regla de la fase 3: el camino general recibe la
 * PARTE de este cobro del descuento (`repartir`), no el de toda la orden. Orden de lista $500 con $50 de descuento.
 */
describe('H4 · la misma venta, por los dos caminos', () => {
  const D = (n: number) => new Prisma.Decimal(n)
  const SIN_PROPINA = { includeTips: false }
  /** Un cobro con SU parte del descuento de la orden, como lo arma `createCommissionForPayment`. */
  const cobro = (amount: number, descuento: Prisma.Decimal) => ({
    amount: D(amount),
    tipAmount: D(0),
    taxAmount: D(0),
    discountAmount: descuento,
  })

  beforeEach(() => {
    ;(prisma.orderItem.findMany as jest.Mock).mockResolvedValue([linea(300, 1, 0), linea(200, 1, 0)])
    orden(50)
  })

  it('un solo cobro: los dos caminos dan la misma base en los dos modos', async () => {
    const unico = { totalOrden: D(450), cobro: D(450) }
    expect(calculateBaseAmount(cobro(450, repartir(unico, D(50))), { ...CONFIG_DEFAULT, ...SIN_PROPINA }).baseAmount).toBe(
      await calculateCategoryFilteredAmount('order-1', ['cat-1'], CONFIG_DEFAULT),
    )
    expect(calculateBaseAmount(cobro(450, repartir(unico, D(50))), { ...CONFIG_PRE_DESCUENTO, ...SIN_PROPINA }).baseAmount).toBe(
      await calculateCategoryFilteredAmount('order-1', ['cat-1'], CONFIG_PRE_DESCUENTO),
    )
  })

  it('🔴 dos cobros de la misma orden en «precio de lista» suman el precio de lista ($500), no $550', () => {
    const c = { totalOrden: D(450), cobro: D(225) }
    const parteDelPrimero = repartir(c, D(50))
    // El segundo ve al primero confirmado, con la parte del descuento que quedó registrada en su comisión.
    const otro = { monto: D(225), base: null, descuento: parteDelPrimero }
    const total =
      calculateBaseAmount(cobro(225, parteDelPrimero), { ...CONFIG_PRE_DESCUENTO, ...SIN_PROPINA }).baseAmount +
      calculateBaseAmount(cobro(225, repartir(c, D(50), [otro], 'descuento')), { ...CONFIG_PRE_DESCUENTO, ...SIN_PROPINA }).baseAmount
    expect(total).toBe(500)
  })
})

describe('🔴 D5 — renglones con el IVA incluido en el precio', () => {
  it('«sin IVA» le separa el IVA al renglón con la tasa de su producto (16 %); «con IVA» deja el precio', async () => {
    ;(prisma.orderItem.findMany as jest.Mock).mockResolvedValue([linea(116, 1, 0, 16)])
    ;(prisma.order.findUnique as jest.Mock).mockResolvedValue({ discountAmount: 0, contratoDePrecio: 'IVA_INCLUIDO' })
    expect(await calculateCategoryFilteredAmount('order-1', ['cat-1'], { includeTax: false, includeDiscount: false })).toBe(100)
    expect(await calculateCategoryFilteredAmount('order-1', ['cat-1'], { includeTax: true, includeDiscount: false })).toBe(116)
  })

  it('IVA aparte: lo de siempre (con IVA lo suma, sin IVA no)', async () => {
    ;(prisma.orderItem.findMany as jest.Mock).mockResolvedValue([linea(100, 1, 0, 16)])
    ;(prisma.order.findUnique as jest.Mock).mockResolvedValue({ discountAmount: 0, contratoDePrecio: 'IVA_APARTE' })
    expect(await calculateCategoryFilteredAmount('order-1', ['cat-1'], { includeTax: false, includeDiscount: false })).toBe(100)
    expect(await calculateCategoryFilteredAmount('order-1', ['cat-1'], { includeTax: true, includeDiscount: false })).toBe(116)
  })
})

describe('A1e · «sin IVA» con la regla de la póliza contable (D5 enmendada, ruling r2)', () => {
  const D = (n: number) => new Prisma.Decimal(n)
  const SIN_IVA = { includeTax: false, includeDiscount: false }
  const LISTA_SIN_IVA = { includeTax: false, includeDiscount: true }
  /** Un renglón como lo lee el reparto (`ORDEN_PARA_REPARTO_SELECT`): la forma de la póliza más sus extras. `null` = sin producto. */
  const item = (precio: number, taxRate: number | null = 0.16, o: { descuento?: number; extras?: number[]; kilos?: number } = {}) => ({
    quantity: 1,
    unitPrice: D(precio),
    // Venta por peso: `quantity` se queda en 1 y los kilos van aquí (como los guarda el POS).
    weightQuantity: o.kilos == null ? null : D(o.kilos),
    discountAmount: D(o.descuento ?? 0),
    modifiers: (o.extras ?? []).map(price => ({ price: D(price), quantity: 1 })),
    // El tratamiento manda (final-fix I1, la regla de la póliza de develop); los triggers del producto lo dejan igual a su tasa.
    product: taxRate === null ? null : { taxRate: D(taxRate), ivaTratamiento: tratamientoDe(taxRate) },
  })
  /** Una orden con el precio con IVA incluido, como la trae `ORDEN_PARA_REPARTO_SELECT`. */
  const ordenDe = (items: ReturnType<typeof item>[], o: { subtotal: number; descuento?: number; cargo?: number }): OrdenParaReparto =>
    ({
      id: 'order-1',
      createdById: null,
      servedById: null,
      subtotal: D(o.subtotal),
      discountAmount: D(o.descuento ?? 0),
      taxAmount: D(0),
      serviceChargeAmount: D(o.cargo ?? 0),
      contratoDePrecio: 'IVA_INCLUIDO',
      status: 'COMPLETED',
      items,
    }) as unknown as OrdenParaReparto

  it('🔴 el IVA de un cobro es el de su póliza: mixta $116 al 16 % + $100 al 0 %', () => {
    const order = { items: [item(116), item(100, 0)] }
    expect(ivaDelCobro({ amount: D(216), order }).toFixed(2)).toBe('16.00')
    // Un cobro de $100 de esa orden lleva su parte de cada tasa: 7.41 de IVA (base $92.59).
    expect(ivaDelCobro({ amount: D(100), order }).toFixed(2)).toBe('7.41')
  })

  it('sin renglones, al 16 %, como la póliza', () => {
    expect(ivaDelCobro({ amount: D(116), order: { items: [] } }).toFixed(2)).toBe('16.00')
  })

  it('🔴 Codex r3-3: «precio de lista» sale de los renglones con y sin IVA, también con la cortesía del POS ($216 / $200)', () => {
    // $116 al 16 % regalado entero (el POS móvil deja la cabecera en subtotal $100 y descuento $0) + $100 exentos.
    const cortesia = ordenDe([item(116, 0.16, { descuento: 116 }), item(100, 0)], { subtotal: 100 })
    expect([listaDeLaOrden(cortesia, { includeTax: true }), listaDeLaOrden(cortesia, { includeTax: false })]).toEqual([216, 200])
  })

  it('🔴 Codex r3-2: «precio de lista» lleva el cargo por servicio y le saca su IVA ($116 + $11.60 ⇒ $127.60 / $110)', () => {
    const conCargo = ordenDe([item(116)], { subtotal: 116, cargo: 11.6 })
    expect([listaDeLaOrden(conCargo, { includeTax: true }), listaDeLaOrden(conCargo, { includeTax: false })]).toEqual([127.6, 110])
  })

  it('los extras son parte de la lista; sin renglones, la cabecera (subtotal + cargo) al 16 %', () => {
    expect(listaDeLaOrden(ordenDe([item(116, 0.16, { extras: [58] })], { subtotal: 174 }), { includeTax: false })).toBe(150)
    expect(listaDeLaOrden(ordenDe([], { subtotal: 116, descuento: 16 }), { includeTax: false })).toBe(100)
  })

  it('🔴 Codex r4-1: venta por peso: precio/kg × kilos al centavo, como el POS ($116/kg: 0.5 kg ⇒ $58 / $50; 2 kg ⇒ $232 / $200)', () => {
    const peso = (kilos: number) => ordenDe([item(116, 0.16, { kilos })], { subtotal: 116 * kilos })
    const ambas = (kilos: number) => [listaDeLaOrden(peso(kilos), { includeTax: true }), listaDeLaOrden(peso(kilos), { includeTax: false })]
    expect([ambas(0.5), ambas(2)]).toEqual([
      [58, 50],
      [232, 200],
    ])
    // El redondeo es por renglón, el del POS: 116 × 0.333 = 38.628 ⇒ $38.63.
    expect(listaDeLaOrden(peso(0.333), { includeTax: true })).toBe(38.63)
  })

  describe('🔴 Parte 2 (1-nov): por peso, lo que guardó el renglón (0.570 kg a $100.50: viejo $57.29, apps $57.28)', () => {
    /** Un renglón por peso con lo que guardó su escritor (`total`, `discountAmount`) y su promoción si la tiene. */
    const pesado = (total: number | null, descuento = 0, promo: string | null = null) => ({
      ...item(100.5, 0.16, { kilos: 0.57, descuento }),
      ...(total === null ? {} : { total: D(total) }),
      orderPromotionId: promo,
    })
    const lista = (it: ReturnType<typeof pesado>) =>
      listaDeLaOrden(ordenDe([it as unknown as ReturnType<typeof item>], { subtotal: 57.28 }), { includeTax: true })

    it('venta nueva (el SERVIDOR ya cobra como las apps, total $57.28) ⇒ $57.28', () => expect(lista(pesado(57.28))).toBe(57.28))
    it('venta vieja (escritor viejo, total $57.29) ⇒ $57.29, igual que hoy', () => expect(lista(pesado(57.29))).toBe(57.29))
    it('cortesía nueva (total 0, descuento $57.28) ⇒ $57.28', () => expect(lista(pesado(0, 57.28))).toBe(57.28))
    it('cortesía vieja (total 0, descuento $57.29) ⇒ $57.29, igual que hoy', () => expect(lista(pesado(0, 57.29))).toBe(57.29))
    it('promoción vieja (total neto $50, descuento $7.29) ⇒ $57.29, igual que hoy', () =>
      expect(lista(pesado(50, 7.29, 'promo-1'))).toBe(57.29))
    it('sin `total` en la lectura ⇒ la cuenta vieja, igual que hoy', () => expect(lista(pesado(null))).toBe(57.29))
    it('hz:b315a89d:D4: un total que ninguna de las dos da (precio cambiado, $57.30) ⇒ lo que cobró la cuenta', () =>
      expect(lista(pesado(57.3))).toBe(57.3))
    it('cuando las dos cuentas coinciden (0.5 kg a $116) nada cambia ⇒ $58', () =>
      expect(
        listaDeLaOrden(ordenDe([{ ...item(116, 0.16, { kilos: 0.5 }), total: D(58) } as any], { subtotal: 58 }), { includeTax: true }),
      ).toBe(58))
  })

  it('IVA cobrado aparte: los renglones ya vienen sin IVA; «sin IVA» es la lista y «con IVA» le suma el registrado', () => {
    const aparte = { ...ordenDe([item(100)], { subtotal: 100 }), contratoDePrecio: 'IVA_APARTE', taxAmount: D(16) } as OrdenParaReparto
    expect([listaDeLaOrden(aparte, { includeTax: true }), listaDeLaOrden(aparte, { includeTax: false })]).toEqual([116, 100])
  })

  describe('por categoría: la parte gravable de ESOS renglones, con las tasas de sus productos', () => {
    /** Un renglón como lo devuelve la consulta de comisiones: con extras y la tasa de su producto. */
    const renglon = (precio: number, taxRate: number, o: { descuento?: number; extras?: number[]; kilos?: number } = {}) => ({
      quantity: 1,
      unitPrice: precio,
      weightQuantity: o.kilos ?? null,
      taxAmount: 0,
      discountAmount: o.descuento ?? 0,
      modifiers: (o.extras ?? []).map(price => ({ price, quantity: 1 })),
      product: { categoryId: 'cat-1', taxRate, ivaTratamiento: tratamientoDe(taxRate) },
    })
    const contrato = (contratoDePrecio: string, discountAmount = 0, taxAmount = 0) =>
      (prisma.order.findUnique as jest.Mock).mockResolvedValue({ discountAmount, contratoDePrecio, taxAmount })

    it('🔴 con el IVA incluido, «sin IVA» separa cada tasa: $116 al 16 % + $100 al 0 % = $200', async () => {
      ;(prisma.orderItem.findMany as jest.Mock).mockResolvedValue([renglon(116, 0.16), renglon(100, 0)])
      contrato('IVA_INCLUIDO')
      expect(await calculateCategoryFilteredAmount('order-1', ['cat-1'], SIN_IVA)).toBe(200)
      expect(await calculateCategoryFilteredAmount('order-1', ['cat-1'], { includeTax: true, includeDiscount: false })).toBe(216)
    })

    it('«precio de lista» sin IVA: los renglones antes de descuentos (Codex r1-1)', async () => {
      ;(prisma.orderItem.findMany as jest.Mock).mockResolvedValue([renglon(116, 0.16, { descuento: 58 }), renglon(100, 0)])
      contrato('IVA_INCLUIDO', 58)
      expect(await calculateLeftoverAmount('order-1', [], LISTA_SIN_IVA)).toBe(200)
    })

    it('🔴 no inventa centavos: 3 × $1 al 0 % con $1 de descuento de orden = $2.00 (Codex r1-2)', async () => {
      ;(prisma.orderItem.findMany as jest.Mock).mockResolvedValue([renglon(1, 0), renglon(1, 0), renglon(1, 0)])
      contrato('IVA_INCLUIDO', 1)
      expect(await calculateCategoryFilteredAmount('order-1', ['cat-1'], SIN_IVA)).toBe(2)
    })

    it('los extras con precio son parte del renglón: $116 + $58 al 16 % = $150 sin IVA', async () => {
      ;(prisma.orderItem.findMany as jest.Mock).mockResolvedValue([renglon(116, 0.16, { extras: [58] })])
      contrato('IVA_INCLUIDO')
      expect(await calculateCategoryFilteredAmount('order-1', ['cat-1'], SIN_IVA)).toBe(150)
    })

    it('🔴 un renglón por peso cuenta sus kilos, como el POS: $116/kg × 0.5 kg = $50 sin IVA (Codex r4-1)', async () => {
      ;(prisma.orderItem.findMany as jest.Mock).mockResolvedValue([renglon(116, 0.16, { kilos: 0.5 })])
      contrato('IVA_INCLUIDO')
      expect(await calculateCategoryFilteredAmount('order-1', ['cat-1'], SIN_IVA)).toBe(50)
    })

    it('una venta DESCONOCIDO sin IVA registrado (anterior al contrato) se lee con el IVA incluido', async () => {
      ;(prisma.orderItem.findMany as jest.Mock).mockResolvedValue([renglon(116, 0.16)])
      contrato('DESCONOCIDO')
      expect(await calculateCategoryFilteredAmount('order-1', ['cat-1'], SIN_IVA)).toBe(100)
    })

    it('IVA cobrado aparte: los renglones ya vienen sin IVA; «sin IVA» deja el neto y «con IVA» suma el registrado', async () => {
      ;(prisma.orderItem.findMany as jest.Mock).mockResolvedValue([{ ...renglon(100, 0.16), taxAmount: 16 }])
      contrato('IVA_APARTE', 0, 16)
      expect(await calculateCategoryFilteredAmount('order-1', ['cat-1'], SIN_IVA)).toBe(100)
      expect(await calculateCategoryFilteredAmount('order-1', ['cat-1'], { includeTax: true, includeDiscount: false })).toBe(116)
    })
  })

  it('el camino general «sin IVA» resta exactamente el IVA de la póliza', () => {
    const order = { items: [item(116), item(100, 0)] }
    const r = calculateBaseAmount(
      { amount: D(216), tipAmount: D(0), taxAmount: ivaDelCobro({ amount: D(216), order }), discountAmount: D(0) },
      { ...SIN_IVA, includeTips: false },
    )
    expect(r.baseAmount).toBe(200)
  })
})

/**
 * 🔴 hz:nube0000:na966167 / hz:8024bc1c:D41 (encargo 04edc5, founder «C», 16-nov): la MISMA cortesía se guarda de dos formas
 * según la pantalla, y la comisión por categoría y el sobrante tienen que dar lo mismo con las dos.
 *
 *   · Mostrador / «Cobrar» (ANDROID y TPV): renglón a precio LLENO, `discountAmount` = lo regalado, la cabecera lo INCLUYE
 *     (subtotal 75, descuento 25.50) y una fila COMP espejo lo duplica.
 *   · Mesas (`comp-item.mobile.service.ts`): renglón en $0, `discountAmount` = precio, y ni la cabecera ni ninguna fila lo traen
 *     (subtotal 55, descuento 5.50 = la fila del 10 %).
 *
 * Restar a la cabecera TODOS los descuentos de renglón (lo de antes) borraba el 10 % en Mesas: 5.50 − 20 < 0 ⇒ 0, y se
 * comisionaban $55 en vez de $49.50. Ahora, si las filas explican la cabecera al centavo, el descuento de orden es la suma de las
 * que no son espejo; si no, la regla de siempre. Coca $25 + Agua $20 de cortesía + Café $30, 10 % de cuenta ($5.50).
 */
describe('🔴 la cortesía de Mesas y la de Mostrador comisionan lo mismo (encargo 04edc5)', () => {
  type Renglon = {
    id: string
    unitPrice: number
    quantity: number
    total: number
    discountAmount: number
    taxAmount: number
    isCortesia?: boolean
    orderPromotionId?: string | null
    weightQuantity?: number | null
    product: { categoryId: string } | null
  }
  const r = (id: string, unitPrice: number, total: number, discountAmount: number, categoryId: string, extra: Partial<Renglon> = {}) =>
    ({ id, unitPrice, quantity: 1, total, discountAmount, taxAmount: 0, product: { categoryId }, ...extra }) as Renglon
  /** Una fila como la deja `sincronizarRepartos`: su importe y su reparto (centavos por renglón). */
  const fila = (amount: number, renglones: Record<string, number>, espejo = false) => ({
    amount,
    reparto: { v: 1, alcance: espejo ? 'DIRIGIDO' : 'CUENTA', conPromociones: espejo ? null : false, espejo, renglones },
  })
  const montar = (renglones: Renglon[], cabecera: number, filas: unknown[] = []) => {
    ;(prisma.orderItem.findMany as jest.Mock).mockResolvedValue(renglones)
    orden(cabecera)
    // Como la base: nunca más filas que el `take` que se pidió.
    ;(prisma.orderDiscount.findMany as jest.Mock).mockImplementation(async (args?: { take?: number }) =>
      args?.take === undefined ? filas : filas.slice(0, args.take),
    )
  }
  // Coca y Agua en «bebidas», Café en «cafés».
  const mesas = () => [
    r('a-coca', 25, 25, 0, 'bebidas'),
    r('b-agua', 20, 0, 20, 'bebidas', { isCortesia: true }),
    r('c-cafe', 30, 30, 0, 'cafes'),
  ]
  const mostrador = () => [
    r('a-coca', 25, 25, 0, 'bebidas'),
    r('b-agua', 20, 20, 20, 'bebidas', { isCortesia: true }),
    r('c-cafe', 30, 30, 0, 'cafes'),
  ]
  const DIEZ_POR_CIENTO = fila(5.5, { 'a-coca': 250, 'c-cafe': 300 })
  const CORTESIA_ESPEJO = fila(20, { 'b-agua': 2000 }, true)

  afterEach(() => {
    ;(prisma.orderDiscount.findMany as jest.Mock).mockResolvedValue([])
  })

  it('🔴 Mesas: la cuenta entera comisiona $49.50 (antes $55)', async () => {
    montar(mesas(), 5.5, [DIEZ_POR_CIENTO])
    expect(await calculateLeftoverAmount('o', [], CONFIG_DEFAULT)).toBe(49.5)
  })

  it('🔴 500 bebidas rebajadas solas y 50 % sólo al postre: el postre comisiona $50 (daba $98.78; hz:2eb4740a:D13, Codex código r2 #1)', async () => {
    const bebidas = Array.from({ length: 500 }, (_, i) => r(`b${i}`, 10, 10, 2, 'bebidas'))
    const espejos = bebidas.map(b => fila(2, { [b.id]: 200 }, true))
    montar([...bebidas, r('postre', 100, 100, 0, 'postres')], 1050, [...espejos, fila(50, { postre: 5000 })])
    expect(await calculateCategoryFilteredAmount('o', ['postres'], CONFIG_DEFAULT)).toBe(50)
    expect(await calculateCategoryFilteredAmount('o', ['bebidas'], CONFIG_DEFAULT)).toBe(4000)
  })

  it('🔴 por categoría, las dos formas dan lo mismo: bebidas $22.50 y cafés $27 (suman $49.50)', async () => {
    for (const [renglones, cabecera, filas] of [
      [mesas(), 5.5, [DIEZ_POR_CIENTO]],
      [mostrador(), 25.5, [CORTESIA_ESPEJO, DIEZ_POR_CIENTO]],
    ] as const) {
      montar([...renglones], cabecera, [...filas])
      expect(await calculateCategoryFilteredAmount('o', ['bebidas'], CONFIG_DEFAULT)).toBe(22.5)
      expect(await calculateCategoryFilteredAmount('o', ['cafes'], CONFIG_DEFAULT)).toBe(27)
      expect(await calculateLeftoverAmount('o', ['bebidas'], CONFIG_DEFAULT)).toBe(27)
      expect(await calculateLeftoverAmount('o', [], CONFIG_DEFAULT)).toBe(49.5)
    }
  })

  it('«precio de lista» no cambia: $75 en las dos formas', async () => {
    montar(mesas(), 5.5, [DIEZ_POR_CIENTO])
    expect(await calculateLeftoverAmount('o', [], CONFIG_PRE_DESCUENTO)).toBe(75)
    montar(mostrador(), 25.5, [CORTESIA_ESPEJO, DIEZ_POR_CIENTO])
    expect(await calculateLeftoverAmount('o', [], CONFIG_PRE_DESCUENTO)).toBe(75)
  })

  describe('cuando las filas no explican la cabecera: la regla de siempre (nunca resta dos veces)', () => {
    it('orden sin filas (anterior a B2): igual que antes', async () => {
      montar(mesas(), 5.5)
      expect(await calculateLeftoverAmount('o', [], CONFIG_DEFAULT)).toBe(55)
      montar(mostrador(), 25.5)
      expect(await calculateLeftoverAmount('o', [], CONFIG_DEFAULT)).toBe(49.5)
    })

    it('🔴 Codex r3: un espejo viejo SIN reparto (su descuento se borró del catálogo) no se resta dos veces', async () => {
      // Producto de $1,000 con $900 de descuento (renglón bruto) + Café $100; la cabecera trae los $900; se cobraron $200.
      montar([r('a-rebajado', 1000, 1000, 900, 'otros'), r('c-cafe', 100, 100, 0, 'cafes')], 900, [{ amount: 900, reparto: null }])
      expect(await calculateCategoryFilteredAmount('o', ['cafes'], CONFIG_DEFAULT)).toBe(100)
      expect(await calculateLeftoverAmount('o', [], CONFIG_DEFAULT)).toBe(200)
    })

    it('las filas no suman la cabecera («Descuento anterior» fuera de ellas): igual que antes', async () => {
      montar(mesas(), 15.5, [DIEZ_POR_CIENTO])
      expect(await calculateLeftoverAmount('o', [], CONFIG_DEFAULT)).toBe(55)
    })

    it('🔴 Codex r5: un renglón con el precio cambiado a media cuenta (total ≠ precio × cantidad) comisiona lo cobrado', async () => {
      // Dos productos de $45 reenviados a $50 (total nuevo, `unitPrice` viejo) + Agua $20 de cortesía en Mesas, 10 % de cuenta
      // ($10, sobre los totales): $45 a cada categoría. Desde D4 sale de su total ($50) menos su parte de la fila ($5).
      montar([r('a-uno', 45, 50, 0, 'uno'), r('b-agua', 20, 0, 20, 'otros', { isCortesia: true }), r('c-dos', 45, 50, 0, 'dos')], 10, [
        fila(10, { 'a-uno': 500, 'c-dos': 500 }),
      ])
      expect(await calculateCategoryFilteredAmount('o', ['uno'], CONFIG_DEFAULT)).toBe(45)
      expect(await calculateCategoryFilteredAmount('o', ['dos'], CONFIG_DEFAULT)).toBe(45)
    })

    it('🔴 Codex r2: con más filas que el tope (no se ven todas) se usa la regla de antes', async () => {
      // 600 espejos de $1 sobre renglones brutos de $10 + Café $100: se cobraron 600 × 9 + 100 = $5,500.
      const renglones = Array.from({ length: 600 }, (_, i) => r(`a-${String(i).padStart(3, '0')}`, 10, 10, 1, 'bebidas'))
      montar(
        [...renglones, r('z-cafe', 100, 100, 0, 'cafes')],
        600,
        renglones.map(x => fila(1, { [x.id]: 100 }, true)),
      )
      expect(await calculateCategoryFilteredAmount('o', ['cafes'], CONFIG_DEFAULT)).toBe(100)
      expect(await calculateLeftoverAmount('o', [], CONFIG_DEFAULT)).toBe(5500)
    })
  })

  describe('🔴 hz:b315a89d:D4: si el precio del renglón no explica su `total`, manda el `total`', () => {
    it('3 piezas, precio viejo $100 y total $320 ⇒ $320, también a «precio de lista»', async () => {
      montar([r('a-uno', 100, 320, 0, 'uno', { quantity: 3 })], 0)
      expect(await calculateCategoryFilteredAmount('o', ['uno'], CONFIG_DEFAULT)).toBe(320)
      expect(await calculateCategoryFilteredAmount('o', ['uno'], CONFIG_PRE_DESCUENTO)).toBe(320)
    })

    it('el descuento propio del renglón se sigue restando: $320 − $20', async () => {
      montar([r('a-uno', 100, 320, 20, 'uno', { quantity: 3 })], 20)
      expect(await calculateCategoryFilteredAmount('o', ['uno'], CONFIG_DEFAULT)).toBe(300)
    })

    it('🔴 un descuento de cuenta sigue su reparto guardado: el que sólo tomó el café no le resta a lo demás', async () => {
      // $320 de «uno» (precio viejo) + Café $80 con $8 dirigidos al café. Por la regla de antes, $8 entre los dos.
      montar([r('a-uno', 100, 320, 0, 'uno', { quantity: 3 }), r('c-cafe', 80, 80, 0, 'cafes')], 8, [fila(8, { 'c-cafe': 800 })])
      expect(await calculateCategoryFilteredAmount('o', ['uno'], CONFIG_DEFAULT)).toBe(320)
      expect(await calculateCategoryFilteredAmount('o', ['cafes'], CONFIG_DEFAULT)).toBe(72)
    })

    it('🔴 Codex r3: un precio que bajó justo lo que descuenta el renglón no se confunde con «total ya descontado»', async () => {
      // $120 con un ajuste de $30; baja a $90 y llevan otra: la cuenta cobra $120 + $90 − $30 = $180. Por precio serían $210.
      montar([r('a-uno', 120, 210, 30, 'uno', { quantity: 2 })], 30)
      expect(await calculateCategoryFilteredAmount('o', ['uno'], CONFIG_DEFAULT)).toBe(180)
      expect(await calculateCategoryFilteredAmount('o', ['uno'], CONFIG_PRE_DESCUENTO)).toBe(210)
    })

    it.each([
      ['en Mesas (total $0, descuento $320)', 0],
      ['en la terminal (total $320, descuento $320)', 320],
    ])('una cortesía %s con el precio ya cambiado: de lista vale los $320 que traía el renglón', async (_, total) => {
      montar([r('a-uno', 100, total, 320, 'uno', { quantity: 3, isCortesia: true })], 320)
      expect(await calculateCategoryFilteredAmount('o', ['uno'], CONFIG_DEFAULT)).toBe(0)
      expect(await calculateCategoryFilteredAmount('o', ['uno'], CONFIG_PRE_DESCUENTO)).toBe(320)
    })

    it('una pieza de combo guarda su total NETO: su parte del descuento no se resta dos veces', async () => {
      montar([r('a-combo', 100, 190, 50, 'uno', { quantity: 2, orderPromotionId: 'promo' })], 0)
      expect(await calculateCategoryFilteredAmount('o', ['uno'], CONFIG_DEFAULT)).toBe(190)
      expect(await calculateCategoryFilteredAmount('o', ['uno'], CONFIG_PRE_DESCUENTO)).toBe(240)
    })

    it('por peso: 0.5 kg a un precio nuevo ($70 guardados, $116/kg viejo) ⇒ $70', async () => {
      montar([r('a-peso', 116, 70, 0, 'uno', { weightQuantity: 0.5 })], 0)
      expect(await calculateCategoryFilteredAmount('o', ['uno'], CONFIG_DEFAULT)).toBe(70)
    })

    it('no cambia: un renglón de otro sistema con IVA aparte sigue por precio (su total puede traer ese IVA)', async () => {
      montar([r('a-uno', 100, 232, 0, 'uno', { quantity: 2, taxAmount: 32 })], 0)
      expect(await calculateCategoryFilteredAmount('o', ['uno'], CONFIG_DEFAULT)).toBe(200)
    })

    const conExtra = (precio: number, cantidad: number, total: number, extra: number) =>
      ({ ...r('a-uno', precio, total, 0, 'uno', { quantity: cantidad }), modifiers: [{ price: extra, quantity: 1 }] }) as Renglon

    /** La cuenta nació de una reserva; su subtotal dice si cobra los extras aparte de los renglones. */
    const deReserva = (subtotal: number) =>
      (prisma.order.findUnique as jest.Mock).mockResolvedValue({
        subtotal,
        discountAmount: 0,
        contratoDePrecio: null,
        taxAmount: 0,
        reservationId: 'r',
      })

    it('🔴 Codex r1: la cuenta de una reserva guarda el total sin extras, y su extra ya por todos los lugares: 2 × $100 + $30 = $230', async () => {
      montar([conExtra(100, 2, 200, 30)], 0)
      deReserva(230)
      expect(await calculateCategoryFilteredAmount('o', ['uno'], CONFIG_DEFAULT)).toBe(230)
    })

    it('🔴 un pedido de delivery trae el extra igual, pero ya dentro del total: $230', async () => {
      montar([conExtra(100, 2, 230, 30)], 0)
      expect(await calculateCategoryFilteredAmount('o', ['uno'], CONFIG_DEFAULT)).toBe(230)
    })

    it('🔴 Astra p1: en la cuenta de una reserva, un combo cuyo descuento vale lo mismo que su extra no lo suma dos veces', async () => {
      // Dos productos de $100 en combo por $160 y un extra de $20 en el primero: guarda $100 − $20 + $20 = $100. La cuenta cobra $180.
      const combo = { discountAmount: 20, orderPromotionId: 'promo' }
      montar([{ ...conExtra(100, 1, 100, 20), ...combo }, r('b-dos', 100, 80, 20, 'uno', { orderPromotionId: 'promo' })] as Renglon[], 0)
      deReserva(180)
      expect(await calculateCategoryFilteredAmount('o', ['uno'], CONFIG_DEFAULT)).toBe(180)
      expect(await calculateCategoryFilteredAmount('o', ['uno'], CONFIG_PRE_DESCUENTO)).toBe(220)
    })

    it.each([
      // 0.5 kg a $100/kg más un extra de $50: el total ($100) coincide con el precio de un kilo.
      ['🔴 Codex r4: un producto por peso con extra', { ...conExtra(100, 1, 100, 50), weightQuantity: 0.5 }, 100, 100],
      // Un producto de $0 con un extra de $20, regalado: cobra $0.
      ['🔴 un producto de $0 con extra, de cortesía en $0', { ...conExtra(0, 1, 0, 20), isCortesia: true, discountAmount: 20 }, 0, 20],
      ['un producto con extra', conExtra(100, 2, 220, 10), 220, 220],
      // $100 + extra de $15 que bajó a $85 y se guardó en 2: 2 × ($85 + $15) = 2 × $100.
      ['🔴 Codex r5: uno que bajó justo lo que vale su extra', conExtra(100, 2, 200, 15), 200, 200],
    ])('en la cuenta de una reserva, %s que se agrega después ya trae sus extras', async (_, renglon, cobrado, deLista) => {
      montar([renglon] as Renglon[], 0)
      deReserva(Number(renglon.total))
      expect(await calculateCategoryFilteredAmount('o', ['uno'], CONFIG_DEFAULT)).toBe(cobrado)
      expect(await calculateCategoryFilteredAmount('o', ['uno'], CONFIG_PRE_DESCUENTO)).toBe(deLista)
    })

    it('🔴 Codex r1: fuera de una reserva, un precio que bajó justo lo que suman los extras no se confunde con «total sin extras»', async () => {
      // $100 + extra $10, y otra pieza a $80 + $10: la cuenta cobra $200. Por precio serían $220.
      montar([conExtra(100, 2, 200, 10)], 0)
      expect(await calculateCategoryFilteredAmount('o', ['uno'], CONFIG_DEFAULT)).toBe(200)
    })

    it('no cambia: el POS y la TPV suman al total el extra de cada pieza: 2 × ($100 + $15)', async () => {
      montar([conExtra(100, 2, 230, 15)], 0)
      expect(await calculateCategoryFilteredAmount('o', ['uno'], CONFIG_DEFAULT)).toBe(230)
    })
  })

  describe('los casos de Codex r1 y r4 con filas que sí explican la cabecera', () => {
    // 2 bebidas de $100 en 2×1 (renglón neto $100, regalo de la promoción $100) regaladas por `compItems` de la TPV: su
    // `discountAmount` pasa a $100 (su total) y la fila COMP espejo lo duplica en la cabecera. + Café $100.
    const combo = () => r('a-combo', 100, 100, 100, 'bebidas', { quantity: 2, isCortesia: true, orderPromotionId: 'promo-2x1' })

    it('🔴 r1: el café pagado completo comisiona $100', async () => {
      montar([combo(), r('c-cafe', 100, 100, 0, 'cafes')], 100, [fila(100, { 'a-combo': 10000 }, true)])
      expect(await calculateCategoryFilteredAmount('o', ['cafes'], CONFIG_DEFAULT)).toBe(100)
    })

    it('r1: con 10 % de cuenta, el café paga lo cobrado ($90): el combo regalado ya no se lleva la mitad (na741eab; antes $95)', async () => {
      montar([combo(), r('c-cafe', 100, 100, 0, 'cafes')], 110, [fila(100, { 'a-combo': 10000 }, true), fila(10, { 'c-cafe': 1000 })])
      expect(await calculateCategoryFilteredAmount('o', ['cafes'], CONFIG_DEFAULT)).toBe(90)
    })

    it('🔴 r4: una cortesía en $0 cuyo descuento SÍ está en la cabecera (tiene espejo) no le resta al café', async () => {
      // `compItems` de la TPV sobre un renglón por peso que luego se reenvía con 1 g: total $0, descuento $20 y su espejo.
      montar([r('a-peso', 20, 0, 20, 'bebidas', { isCortesia: true, weightQuantity: 0.001 }), r('c-cafe', 100, 100, 0, 'cafes')], 20, [
        fila(20, { 'a-peso': 2000 }, true),
      ])
      expect(await calculateCategoryFilteredAmount('o', ['cafes'], CONFIG_DEFAULT)).toBe(100)
    })

    /**
     * 🔴 hz:nube0000:na741eab (founder «C» 16-nov y «a» 17-nov: lo cobrado, cortesía en $0). El renglón del combo guarda su regalo
     * de promoción en `discountAmount` y la cortesía lo pisa con su `total` NETO ($100): la base daba precio × cantidad ($200) −
     * $100 = $100 de un combo que cobró $0. Las dos formas: Mostrador/TPV (total neto, espejo en la cabecera) y Mesas (total 0, sin
     * fila).
     */
    describe('🔴 na741eab: la pieza de combo regalada comisiona $0 en sus dos formas', () => {
      const comboMesas = () => r('a-combo', 100, 0, 100, 'bebidas', { quantity: 2, isCortesia: true, orderPromotionId: 'promo-2x1' })
      const ESPEJO = fila(100, { 'a-combo': 10000 }, true)
      const DIEZ_AL_CAFE = fila(10, { 'c-cafe': 1000 })

      it('Mostrador (TPV): bebidas $0, café $100, la cuenta $100', async () => {
        montar([combo(), r('c-cafe', 100, 100, 0, 'cafes')], 100, [ESPEJO])
        expect(await calculateCategoryFilteredAmount('o', ['bebidas'], CONFIG_DEFAULT)).toBe(0)
        expect(await calculateLeftoverAmount('o', ['bebidas'], CONFIG_DEFAULT)).toBe(100)
        expect(await calculateLeftoverAmount('o', [], CONFIG_DEFAULT)).toBe(100)
      })

      it('Mesas: bebidas $0, café $100, la cuenta $100', async () => {
        montar([comboMesas(), r('c-cafe', 100, 100, 0, 'cafes')], 0)
        expect(await calculateCategoryFilteredAmount('o', ['bebidas'], CONFIG_DEFAULT)).toBe(0)
        expect(await calculateLeftoverAmount('o', [], CONFIG_DEFAULT)).toBe(100)
      })

      it('con 10 % de cuenta al café: café $90 y la cuenta $90 en las dos formas (lo cobrado)', async () => {
        for (const [renglones, cabecera, filas] of [
          [[combo(), r('c-cafe', 100, 100, 0, 'cafes')], 110, [ESPEJO, DIEZ_AL_CAFE]],
          [[comboMesas(), r('c-cafe', 100, 100, 0, 'cafes')], 10, [DIEZ_AL_CAFE]],
        ] as const) {
          montar([...renglones], cabecera, [...filas])
          expect(await calculateCategoryFilteredAmount('o', ['bebidas'], CONFIG_DEFAULT)).toBe(0)
          expect(await calculateCategoryFilteredAmount('o', ['cafes'], CONFIG_DEFAULT)).toBe(90)
          expect(await calculateLeftoverAmount('o', [], CONFIG_DEFAULT)).toBe(90)
        }
      })

      it('🔴 Codex r1 #5: una cortesía a la que la TPV le subió la cantidad después (total $200, regalo $100) comisiona lo cobrado ($100)', async () => {
        montar([r('a-uno', 100, 200, 100, 'bebidas', { quantity: 2, isCortesia: true }), r('c-cafe', 100, 100, 0, 'cafes')], 100, [
          fila(100, { 'a-uno': 10000 }, true),
        ])
        expect(await calculateCategoryFilteredAmount('o', ['bebidas'], CONFIG_DEFAULT)).toBe(100)
        expect(await calculateLeftoverAmount('o', [], CONFIG_DEFAULT)).toBe(200)
      })

      it('🔴 Codex r3 H5 (D1, founder «a» 14-dic): un % de cuenta que excluyó el combo sigue su reparto: café $90 y combo $50 (total $140)', async () => {
        // Mesas: una pieza de combo de $50 (neto), la otra regalada, Café $100 y 10 % de cuenta que sólo tomó el café ($10).
        montar(
          [
            r('a-combo', 100, 50, 50, 'bebidas', { orderPromotionId: 'p' }),
            r('b-combo', 100, 0, 50, 'bebidas', { isCortesia: true, orderPromotionId: 'p' }),
            r('c-cafe', 100, 100, 0, 'cafes'),
          ],
          10,
          [fila(10, { 'c-cafe': 1000 })],
        )
        expect(await calculateLeftoverAmount('o', [], CONFIG_DEFAULT)).toBe(140)
        // Lo cobrado: café $90 y combo $50. Antes la fila se repartía por neto ($93.33 y $46.67).
        expect(await calculateCategoryFilteredAmount('o', ['cafes'], CONFIG_DEFAULT)).toBe(90)
        expect(await calculateCategoryFilteredAmount('o', ['bebidas'], CONFIG_DEFAULT)).toBe(50)
      })

      it('«precio de lista» no cambia: cuenta el catálogo ($300)', async () => {
        montar([comboMesas(), r('c-cafe', 100, 100, 0, 'cafes')], 0)
        expect(await calculateLeftoverAmount('o', [], CONFIG_PRE_DESCUENTO)).toBe(300)
      })
    })

    it('🔴 r4 (D1, founder «a» 14-dic): un descuento dirigido sin espejo se queda en su artículo', async () => {
      // $100 dirigidos a la primera categoría por `applyDiscount` (fila DIRIGIDA, no espejo; el renglón no lo guarda).
      // Antes se repartía por neto: $50 y $50.
      montar([r('a-uno', 100, 100, 0, 'uno'), r('b-dos', 100, 100, 0, 'dos')], 100, [
        { amount: 100, reparto: { v: 1, alcance: 'DIRIGIDO', conPromociones: null, espejo: false, renglones: { 'a-uno': 10000 } } },
      ])
      expect(await calculateCategoryFilteredAmount('o', ['uno'], CONFIG_DEFAULT)).toBe(0)
      expect(await calculateCategoryFilteredAmount('o', ['dos'], CONFIG_DEFAULT)).toBe(100)
    })
  })

  /**
   * 🔴 hz:ab1ad31d:D1 (founder «a», 14-dic): cada descuento de orden se queda donde lo guardó la venta (`OrderDiscount.reparto`),
   * como Square (el descuento de artículo en su artículo; el de cuenta, por lo que aportó cada uno). Lo que el reparto no dice (una
   * fila que no cupo, o centavos sobre un renglón que ya no los puede tomar) se reparte como siempre, sobre lo que le queda a cada
   * renglón. Si el reparto no se puede leer entero, la regla de siempre.
   */
  describe('🔴 D1: el reparto guardado decide a qué artículo va cada descuento', () => {
    const dirigido = (amount: number, renglones: Record<string, number>, extra: Record<string, unknown> = {}) => ({
      amount,
      reparto: { v: 1, alcance: 'DIRIGIDO', conPromociones: null, espejo: false, renglones, ...extra },
    })
    const cuenta = (amount: number, renglones: Record<string, number>) => ({
      amount,
      reparto: { v: 1, alcance: 'CUENTA', conPromociones: true, espejo: false, sobreLoRebajado: true, renglones },
    })
    const panYCafe = () => [r('a-pan', 100, 100, 0, 'panaderia'), r('b-cafe', 100, 100, 0, 'bebidas')]

    it('premio de sellos (Pan gratis) + 10 % de cuenta: panadería $0 y bebidas $90 (antes $45 y $45)', async () => {
      montar(panYCafe(), 110, [dirigido(100, { 'a-pan': 10000 }, { regalo: true }), cuenta(10, { 'b-cafe': 1000 })])
      expect(await calculateCategoryFilteredAmount('o', ['panaderia'], CONFIG_DEFAULT)).toBe(0)
      expect(await calculateCategoryFilteredAmount('o', ['bebidas'], CONFIG_DEFAULT)).toBe(90)
      expect(await calculateLeftoverAmount('o', ['panaderia'], CONFIG_DEFAULT)).toBe(90)
      expect(await calculateLeftoverAmount('o', [], CONFIG_DEFAULT)).toBe(90)
    })

    it('$10 sólo al café + postre $100: café $90 y postre $100 (antes $95 y $95)', async () => {
      montar([r('a-cafe', 100, 100, 0, 'bebidas'), r('b-postre', 100, 100, 0, 'postres')], 10, [dirigido(10, { 'a-cafe': 1000 })])
      expect(await calculateCategoryFilteredAmount('o', ['bebidas'], CONFIG_DEFAULT)).toBe(90)
      expect(await calculateCategoryFilteredAmount('o', ['postres'], CONFIG_DEFAULT)).toBe(100)
      expect(await calculateLeftoverAmount('o', [], CONFIG_DEFAULT)).toBe(190)
    })

    it('lo que una fila no alcanzó a colocar se reparte sobre lo que le queda a cada renglón; el total no cambia', async () => {
      // Fila de $10 que sólo colocó $6 en el café: los $4 que faltan van por lo que les queda (café 94, postre 100).
      montar([r('a-cafe', 100, 100, 0, 'bebidas'), r('b-postre', 100, 100, 0, 'postres')], 10, [cuenta(10, { 'a-cafe': 600 })])
      expect(await calculateCategoryFilteredAmount('o', ['bebidas'], CONFIG_DEFAULT)).toBe(92.06)
      expect(await calculateCategoryFilteredAmount('o', ['postres'], CONFIG_DEFAULT)).toBe(97.94)
      expect(await calculateLeftoverAmount('o', [], CONFIG_DEFAULT)).toBe(190)
    })

    it('centavos guardados sobre un renglón que ya no los puede tomar (cortesía) pasan a los demás: el total no cambia', async () => {
      // Dato viejo: el 10 % le puso $5 al agua que luego se regaló en Mesas (total 0). Esos $5 se reparten entre lo que queda.
      montar(
        [r('a-cafe', 100, 100, 0, 'bebidas'), r('b-agua', 50, 0, 50, 'aguas', { isCortesia: true }), r('c-postre', 100, 100, 0, 'postres')],
        15,
        [cuenta(15, { 'a-cafe': 500, 'b-agua': 500, 'c-postre': 500 })],
      )
      expect(await calculateCategoryFilteredAmount('o', ['aguas'], CONFIG_DEFAULT)).toBe(0)
      expect(await calculateCategoryFilteredAmount('o', ['bebidas'], CONFIG_DEFAULT)).toBe(92.5)
      expect(await calculateCategoryFilteredAmount('o', ['postres'], CONFIG_DEFAULT)).toBe(92.5)
      expect(await calculateLeftoverAmount('o', [], CONFIG_DEFAULT)).toBe(185)
    })

    it('un reparto que nombra un renglón que ya no está en la venta: la regla de siempre', async () => {
      montar([r('a-cafe', 100, 100, 0, 'bebidas'), r('b-postre', 100, 100, 0, 'postres')], 10, [dirigido(10, { 'z-quitado': 1000 })])
      expect(await calculateCategoryFilteredAmount('o', ['bebidas'], CONFIG_DEFAULT)).toBe(95)
      expect(await calculateCategoryFilteredAmount('o', ['postres'], CONFIG_DEFAULT)).toBe(95)
    })

    it('un reparto que pone más que su fila (dato roto): la regla de siempre', async () => {
      montar([r('a-cafe', 100, 100, 0, 'bebidas'), r('b-postre', 100, 100, 0, 'postres')], 10, [dirigido(10, { 'a-cafe': 2000 })])
      expect(await calculateCategoryFilteredAmount('o', ['bebidas'], CONFIG_DEFAULT)).toBe(95)
      expect(await calculateCategoryFilteredAmount('o', ['postres'], CONFIG_DEFAULT)).toBe(95)
    })

    it('🔴 Codex r1 #2: lo que falta se reparte en centavos enteros: las categorías suman lo cobrado ($199.99), no $200', async () => {
      // Descuento de $100.01 que sólo colocó $100 en su artículo; el centavo que falta va a UNO de los otros dos (no medio a cada uno).
      montar([r('a-uno', 100, 100, 0, 'uno'), r('b-dos', 100, 100, 0, 'dos'), r('c-tres', 100, 100, 0, 'tres')], 100.01, [
        cuenta(100.01, { 'a-uno': 10000 }),
      ])
      const [uno, dos, tres] = [
        await calculateCategoryFilteredAmount('o', ['uno'], CONFIG_DEFAULT),
        await calculateCategoryFilteredAmount('o', ['dos'], CONFIG_DEFAULT),
        await calculateCategoryFilteredAmount('o', ['tres'], CONFIG_DEFAULT),
      ]
      expect(uno).toBe(0)
      expect(Math.round((uno + dos + tres) * 100)).toBe(19999)
      expect(await calculateLeftoverAmount('o', [], CONFIG_DEFAULT)).toBe(199.99)
    })

    it('«precio de lista» no cambia con el reparto', async () => {
      montar(panYCafe(), 110, [dirigido(100, { 'a-pan': 10000 }, { regalo: true }), cuenta(10, { 'b-cafe': 1000 })])
      expect(await calculateCategoryFilteredAmount('o', ['panaderia'], CONFIG_PRE_DESCUENTO)).toBe(100)
      expect(await calculateLeftoverAmount('o', [], CONFIG_PRE_DESCUENTO)).toBe(200)
    })
  })
})
