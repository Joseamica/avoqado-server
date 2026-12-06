/**
 * hz:a3cf9914:D16 · DINERO: en Mesas, un descuento del catálogo con «Compra mínima» no se aplica a una cuenta que no llega
 * (como en Mostrador, `calculateDiscountPesos`). La base es lo que queda por pagar de los productos, con la cuenta que ya hizo el
 * recálculo de la orden: subtotal (el combo a su precio) menos los descuentos ya puestos, nunca abajo de $0 (Codex r1 #4, r2 #1 y #2).
 * Se revisa después de «ya está aplicado» (Codex r1 #3, r2 #3) y antes de gastar el uso. Lo que reproduce la cola sin red (o una
 * respuesta perdida) ya lo dio la mesa y no se rechaza, como el tope de usos.
 */
import { Prisma } from '@prisma/client'
import { applyOrderDiscountInTransaction } from '@/services/mobile/order.mobile.service'
import { apartarUsoDeMesaEnTx, tomarDescuentoEnTx } from '@/services/shared/usoDelDescuento'
import { nuevoRepartoDeCuenta } from '@/services/shared/repartoDescuento'

jest.mock('@/services/shared/cuentaCancelada', () => ({
  ...jest.requireActual('@/services/shared/cuentaCancelada'),
  bloquearCuentaParaEditar: jest.fn().mockResolvedValue(true),
}))
jest.mock('@/services/online-ordering/card/guards', () => ({
  ...jest.requireActual('@/services/online-ordering/card/guards'),
  assertCardOrderMoneyFrozenInTx: jest.fn().mockResolvedValue(undefined),
}))
jest.mock('@/services/giftCards/cuentaDeTarjetas', () => ({
  ...jest.requireActual('@/services/giftCards/cuentaDeTarjetas'),
  rechazarSiEsCuentaDeTarjetas: jest.fn().mockResolvedValue(undefined),
}))
jest.mock('@/services/shared/usoDelDescuento', () => ({
  ...jest.requireActual('@/services/shared/usoDelDescuento'),
  apartarUsoDeMesaEnTx: jest.fn().mockResolvedValue(true),
  tomarDescuentoEnTx: jest.fn().mockResolvedValue(undefined),
}))
jest.mock('@/services/shared/repartoDescuentoTx', () => ({
  ...jest.requireActual('@/services/shared/repartoDescuentoTx'),
  conservarDescuentoHistorico: jest.fn().mockResolvedValue(undefined),
}))
jest.mock('@/services/mobile/comp-item.mobile.service', () => ({
  ...jest.requireActual('@/services/mobile/comp-item.mobile.service'),
  recalculateOrderTotals: jest.fn().mockResolvedValue({ subtotal: 0, discountAmount: 0, serviceChargeAmount: 0, total: 0, version: 1 }),
}))

const catalogo = (extra: Record<string, unknown> = {}) => ({
  id: 'desc-1',
  venueId: 'v1',
  name: 'Mínimo 500',
  type: 'PERCENTAGE',
  value: new Prisma.Decimal(10),
  scope: 'ORDER',
  active: true,
  maxDiscountAmount: null,
  minPurchaseAmount: new Prisma.Decimal(500),
  requiresApproval: false,
  ...extra,
})

/** Un producto de la cuenta: su importe y la rebaja escrita en el renglón (un combo trae la de su promoción). */
const renglon = (total: number, discountAmount = 0) => ({
  id: `r-${total}-${discountAmount}`,
  total,
  discountAmount,
  orderPromotionId: null,
  isCortesia: false,
  taxAmount: 0,
  productId: null,
  product: null,
})

function aplicar(
  descuento: Record<string, unknown>,
  cuenta: { renglones: ReturnType<typeof renglon>[]; descuentosPuestos?: number; yaAplicado?: boolean; filas?: unknown[] },
  { enLaCola = false }: { enLaCola?: boolean } = {},
) {
  const subtotal = cuenta.renglones.reduce((s, r) => s + r.total, 0)
  const create = jest.fn(async ({ data }: any) => ({
    id: 'od-1',
    name: data.name,
    amount: data.amount,
    authorizedById: null,
    reason: null,
  }))
  const tx: any = {
    order: {
      findFirst: jest.fn().mockResolvedValue({
        id: 'o1',
        paymentStatus: 'PENDING',
        discountAmount: cuenta.descuentosPuestos ?? 0,
        paidAmount: 0,
        subtotal,
        originSystem: 'AVOQADO',
      }),
    },
    orderItem: { findMany: jest.fn().mockResolvedValue(cuenta.renglones) },
    discount: { findFirst: jest.fn().mockResolvedValue(descuento) },
    orderDiscount: {
      findFirst: jest.fn().mockResolvedValue(cuenta.yaAplicado ? { id: 'od-0', reparto: null } : null),
      findMany: jest.fn().mockResolvedValue(cuenta.filas ?? []),
      count: jest.fn().mockResolvedValue(0),
      create,
    },
    staffVenue: { findFirst: jest.fn().mockResolvedValue({ id: 'sv-1' }) },
  }
  const promesa = applyOrderDiscountInTransaction(tx, 'v1', 'o1', 'desc-1', 'staff-1', true, undefined, {}, { enLaCola })
  return { promesa, create, tx }
}

const NO_LLEGA = { statusCode: 400, code: 'DESCUENTO_COMPRA_MINIMA', message: expect.stringContaining('compra mínima de $500.00') }
const importe = (create: jest.Mock) => Number(create.mock.calls[0][0].data.amount)

beforeEach(() => jest.mocked(apartarUsoDeMesaEnTx).mockClear())

describe('D16 · compra mínima del catálogo en Mesas', () => {
  it.each([
    ['% (10 %)', {}],
    ['fijo ($50)', { type: 'FIXED_AMOUNT', value: new Prisma.Decimal(50) }],
    ['cortesía con tope', { type: 'COMP', value: new Prisma.Decimal(100), maxDiscountAmount: new Prisma.Decimal(150) }],
    ['cortesía sin tope', { type: 'COMP', value: new Prisma.Decimal(100) }],
  ])('🔴 %s con mínimo $500 en una cuenta de $200 ⇒ 400 y no gasta el uso ni escribe la fila', async (_n, extra) => {
    const { promesa, create } = aplicar(catalogo(extra), { renglones: [renglon(200)] })
    await expect(promesa).rejects.toMatchObject(NO_LLEGA)
    expect(apartarUsoDeMesaEnTx).not.toHaveBeenCalled()
    expect(create).not.toHaveBeenCalled()
  })

  it('🔴 los descuentos ya puestos bajan la base: $500 con $300 de otro descuento ($200 por pagar) no llega a $500', async () => {
    const { promesa, create } = aplicar(catalogo(), { renglones: [renglon(500)], descuentosPuestos: 300 })
    await expect(promesa).rejects.toMatchObject(NO_LLEGA)
    expect(create).not.toHaveBeenCalled()
  })

  it('el aviso dice en cuánto va la cuenta (QA D3: con otro descuento el «Subtotal» ya llega y el mesero no sabría por qué)', async () => {
    await expect(aplicar(catalogo(), { renglones: [renglon(500)], descuentosPuestos: 100 }).promesa).rejects.toMatchObject({
      message: 'El descuento "Mínimo 500" requiere una compra mínima de $500.00; con los descuentos ya puestos, la cuenta va en $400.00',
    })
    await expect(aplicar(catalogo(), { renglones: [renglon(200)] }).promesa).rejects.toMatchObject({
      message: 'El descuento "Mínimo 500" requiere una compra mínima de $500.00; la cuenta va en $200.00',
    })
  })

  it('🔴 Codex r2 #2: un producto regalado por premio ($150 dirigido) no cuenta: $550 con el premio ($400) no llega', async () => {
    const { promesa } = aplicar(catalogo(), { renglones: [renglon(400), renglon(150)], descuentosPuestos: 150 })
    await expect(promesa).rejects.toMatchObject(NO_LLEGA)
  })

  it('🔴 Codex r2 #1: el combo cuenta a su precio una sola vez (combo de $400 con $100 de promoción + $100 llega a $500)', async () => {
    const { promesa, create } = aplicar(catalogo(), { renglones: [renglon(400, 100), renglon(100)] })
    await promesa
    expect(importe(create)).toBe(50)
  })

  it('🔴 Codex r1 #3: el mismo descuento ya aplicado dice «ya está aplicado», no «compra mínima»', async () => {
    const { promesa } = aplicar(catalogo(), { renglones: [renglon(500)], descuentosPuestos: 50, yaAplicado: true })
    await expect(promesa).rejects.toMatchObject({ statusCode: 400, message: 'Ese descuento ya está aplicado a la cuenta' })
  })

  it('🔴 Codex r2 #3: si esta mesa gastó el último uso, tocarlo otra vez dice «ya está aplicado», no «agotado»', async () => {
    const { promesa, create } = aplicar(catalogo({ maxTotalUses: 1, currentUses: 1 }), {
      renglones: [renglon(500)],
      descuentosPuestos: 50,
      yaAplicado: true,
    })
    await expect(promesa).rejects.toMatchObject({ statusCode: 400, message: 'Ese descuento ya está aplicado a la cuenta' })
    expect(apartarUsoDeMesaEnTx).not.toHaveBeenCalled()
    expect(create).not.toHaveBeenCalled()
  })

  it('🔴 Codex r3 #1: la base usa la regla del recálculo, no una cabecera vieja (un 10 % que se quedó en $40 sobre $600 vale $60)', async () => {
    // El alta por API de un artículo con número de serie suma $200 a una mesa de $400 sin re-derivar su 10 %: la cabecera dice $40.
    const diezPorCiento = {
      id: 'od-10',
      type: 'PERCENTAGE',
      value: new Prisma.Decimal(10),
      amount: 40,
      appliedToItemIds: [],
      reparto: nuevoRepartoDeCuenta({ conPromociones: true, tope: null }),
      createdAt: new Date('2026-12-06T12:00:00Z'),
    }
    const { promesa, create } = aplicar(catalogo({ minPurchaseAmount: new Prisma.Decimal(550) }), {
      renglones: [renglon(400), renglon(200)],
      descuentosPuestos: 40,
      filas: [diezPorCiento],
    })
    await expect(promesa).rejects.toMatchObject({
      code: 'DESCUENTO_COMPRA_MINIMA',
      message: expect.stringContaining('la cuenta va en $540.00'),
    })
    expect(create).not.toHaveBeenCalled()
  })

  it('🔴 Codex r3 #2: la fila del descuento se toma ANTES de leer su mínimo (el dueño no lo cambia en medio)', async () => {
    jest.mocked(tomarDescuentoEnTx).mockClear()
    const { promesa, tx } = aplicar(catalogo(), { renglones: [renglon(500)] })
    await promesa
    expect(tomarDescuentoEnTx).toHaveBeenCalledWith(tx, 'v1', 'desc-1')
    expect(jest.mocked(tomarDescuentoEnTx).mock.invocationCallOrder[0]).toBeLessThan(tx.discount.findFirst.mock.invocationCallOrder[0])
  })

  it('agotado en otra mesa sigue diciendo «agotado» (regresión del tope)', async () => {
    const { promesa } = aplicar(catalogo({ maxTotalUses: 1, currentUses: 1 }), { renglones: [renglon(500)] })
    await expect(promesa).rejects.toMatchObject({ statusCode: 400 })
    await expect(promesa).rejects.not.toMatchObject({ code: 'DESCUENTO_COMPRA_MINIMA' })
  })

  it('🔴 Codex r1 #4: descuentos mayores que los productos no hacen negativa la base (mínimo $0 se aplica)', async () => {
    const { promesa, create } = aplicar(catalogo({ minPurchaseAmount: new Prisma.Decimal(0) }), {
      renglones: [renglon(200)],
      descuentosPuestos: 300,
    })
    await promesa
    expect(create).toHaveBeenCalledTimes(1)
  })

  it('justo en el mínimo ($500) se aplica y gasta un uso', async () => {
    const { promesa, create } = aplicar(catalogo(), { renglones: [renglon(300), renglon(200)] })
    await promesa
    expect(importe(create)).toBe(50)
    expect(apartarUsoDeMesaEnTx).toHaveBeenCalledTimes(1)
  })

  it('🔴 de la cola sin red (o una respuesta perdida) no se rechaza aunque no llegue: la mesa ya lo dio', async () => {
    const { promesa, create } = aplicar(catalogo(), { renglones: [renglon(200)] }, { enLaCola: true })
    await promesa
    expect(importe(create)).toBe(20)
  })

  // Regresiones: lo que no tiene compra mínima sigue igual.
  it.each([
    ['sin compra mínima', null],
    ['compra mínima en 0', new Prisma.Decimal(0)],
  ])('%s: se aplica como hoy', async (_n, minimo) => {
    const { promesa, create } = aplicar(catalogo({ minPurchaseAmount: minimo }), { renglones: [renglon(200)] })
    await promesa
    expect(importe(create)).toBe(20)
  })
})
