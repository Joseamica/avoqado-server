/**
 * hz:a3cf9914:D16 · DINERO: en Mesas, un descuento del catálogo con «Compra mínima» no se aplica a una cuenta que no llega
 * (como en Mostrador, `calculateDiscountPesos`). Parada de Codex r4, rumbo A: se compara con la cuenta que el SERVIDOR acaba de guardar
 * (el recálculo): lo que queda de los productos sin ESTE descuento, nunca abajo de $0 (Codex r1 #4, r2 #1 y #2, r3 #1, r4 #1 y #2).
 * Si no llega, la excepción deshace la fila y el uso en la misma transacción (lo prueba la integración contra una base real). Se revisa
 * después de «ya está aplicado» (Codex r1 #3, r2 #3). Lo que reproduce la cola sin red (o una respuesta perdida) ya lo dio la mesa y no
 * se rechaza, como el tope de usos.
 */
import { Prisma } from '@prisma/client'
import { applyOrderDiscountInTransaction } from '@/services/mobile/order.mobile.service'
import { apartarUsoDeMesaEnTx, tomarDescuentoEnTx } from '@/services/shared/usoDelDescuento'
import { recalculateOrderTotals } from '@/services/mobile/comp-item.mobile.service'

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
  cuenta: {
    renglones: ReturnType<typeof renglon>[]
    /** La cabecera que lee el servicio (puede estar vieja). */
    descuentosPuestos?: number
    /** Lo que dan los descuentos YA puestos al recalcular (sin la fila nueva); por defecto, la cabecera. */
    puestosAlRecalcular?: number
    yaAplicado?: boolean
  },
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
      // Sin `id`: «ya está aplicado». Con el `id` de la fila nueva: su importe releído tras el recálculo (D18).
      findFirst: jest.fn(async ({ where }: any) =>
        where.id ? { amount: create.mock.calls[0]?.[0].data.amount ?? 0 } : cuenta.yaAplicado ? { id: 'od-0', reparto: null } : null,
      ),
      findMany: jest.fn().mockResolvedValue([]),
      count: jest.fn().mockResolvedValue(0),
      create,
    },
    staffVenue: { findFirst: jest.fn().mockResolvedValue({ id: 'sv-1' }), findMany: jest.fn().mockResolvedValue([]) },
    // develop (D6, D3, D1): candados de los firmantes, «¿ya rebaja?», el abono por cobros y el cerco de la terminal.
    $executeRaw: jest.fn().mockResolvedValue(1),
    $queryRaw: jest.fn().mockResolvedValue([{ rebaja: true }]),
    payment: { groupBy: jest.fn().mockResolvedValue([]) },
    terminalPaymentRequest: { findFirst: jest.fn().mockResolvedValue(null) },
  }
  // El recálculo «guarda» la cuenta: los productos y lo ya puesto (re-derivado) más la fila nueva.
  jest.mocked(recalculateOrderTotals).mockImplementation(async () => {
    const nueva = create.mock.calls.length > 0 ? Number(create.mock.calls[0][0].data.amount) : 0
    const descuento = (cuenta.puestosAlRecalcular ?? cuenta.descuentosPuestos ?? 0) + nueva
    return { subtotal, discountAmount: descuento, serviceChargeAmount: 0, total: Math.max(0, subtotal - descuento), version: 2 }
  })
  const promesa = applyOrderDiscountInTransaction(tx, 'v1', 'o1', 'desc-1', 'staff-1', true, undefined, {}, { enLaCola })
  return { promesa, create, tx }
}

const NO_LLEGA = { statusCode: 400, code: 'DESCUENTO_COMPRA_MINIMA', message: expect.stringContaining('compra mínima de $500.00') }
const importe = (create: jest.Mock) => Number(create.mock.calls[0][0].data.amount)

beforeEach(() => {
  jest.mocked(apartarUsoDeMesaEnTx).mockClear()
  jest.mocked(recalculateOrderTotals).mockClear()
})

describe('D16 · compra mínima del catálogo en Mesas', () => {
  it.each([
    ['% (10 %)', {}],
    ['fijo ($50)', { type: 'FIXED_AMOUNT', value: new Prisma.Decimal(50) }],
    ['cortesía con tope', { type: 'COMP', value: new Prisma.Decimal(100), maxDiscountAmount: new Prisma.Decimal(150) }],
    ['cortesía sin tope', { type: 'COMP', value: new Prisma.Decimal(100) }],
  ])('🔴 %s con mínimo $500 en una cuenta de $200 ⇒ 400 (la transacción deshace la fila y el uso)', async (_n, extra) => {
    const { promesa } = aplicar(catalogo(extra), { renglones: [renglon(200)] })
    await expect(promesa).rejects.toMatchObject(NO_LLEGA)
    // Con fila: se compara DESPUÉS del recálculo, con la cuenta que de verdad queda. La cortesía sin tope (D13-B) no deja fila: se
    // mide con la misma regla pero SIN recalcular antes de regalar (Codex r6 #1, abajo).
    if ((extra as { type?: string }).type === 'COMP' && !('maxDiscountAmount' in extra))
      expect(recalculateOrderTotals).not.toHaveBeenCalled()
    else expect(recalculateOrderTotals).toHaveBeenCalled()
  })

  it('🔴 Codex r6 #1: la cortesía sin tope mide el mínimo sin recalcular (no sincroniza los repartos antes de que la cortesía retire lo suyo)', async () => {
    const { promesa, tx } = aplicar(catalogo({ type: 'COMP', value: new Prisma.Decimal(100) }), { renglones: [renglon(200)] })
    await expect(promesa).rejects.toMatchObject(NO_LLEGA)
    expect(recalculateOrderTotals).not.toHaveBeenCalled()
    expect(tx.orderDiscount.create).not.toHaveBeenCalled()
  })

  it('Codex r6 #3: cortesía sin tope sin platillos por regalar: no dice «compra mínima» (sigue el aviso de la cortesía)', async () => {
    const { promesa } = aplicar(catalogo({ type: 'COMP', value: new Prisma.Decimal(100) }), {
      renglones: [{ ...renglon(0), isCortesia: true }],
    })
    await expect(promesa).rejects.not.toMatchObject({ code: 'DESCUENTO_COMPRA_MINIMA' })
  })

  it('🔴 los descuentos ya puestos bajan la base: $500 con $300 de otro descuento ($200 por pagar) no llega a $500', async () => {
    const { promesa } = aplicar(catalogo(), { renglones: [renglon(500)], descuentosPuestos: 300 })
    await expect(promesa).rejects.toMatchObject(NO_LLEGA)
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

  it('🔴 Codex r3 #1: una cabecera vieja no cuenta; manda la cuenta guardada (un 10 % que se quedó en $40 sobre $600 vale $60)', async () => {
    // El alta por API de un artículo con número de serie suma $200 a una mesa de $400 sin re-derivar su 10 %: la cabecera dice $40.
    const { promesa } = aplicar(catalogo({ minPurchaseAmount: new Prisma.Decimal(550) }), {
      renglones: [renglon(400), renglon(200)],
      descuentosPuestos: 40,
      puestosAlRecalcular: 60,
    })
    await expect(promesa).rejects.toMatchObject({
      code: 'DESCUENTO_COMPRA_MINIMA',
      message: expect.stringContaining('la cuenta va en $540.00'),
    })
  })

  it('🔴 Codex r4 #1: cortesía vieja sólo en la cabecera + % viejo: cuenta lo que queda guardado ($100 + $50), no el mayor de los dos', async () => {
    // Cabecera $140 ($100 de cortesía sin fila + un 10 % viejo de $40); al guardar quedan $100 conservados + el 10 % re-derivado en $50.
    const { promesa } = aplicar(
      catalogo({ type: 'FIXED_AMOUNT', value: new Prisma.Decimal(20), minPurchaseAmount: new Prisma.Decimal(455) }),
      {
        renglones: [renglon(400), renglon(200)],
        descuentosPuestos: 140,
        puestosAlRecalcular: 150,
      },
    )
    await expect(promesa).rejects.toMatchObject({
      code: 'DESCUENTO_COMPRA_MINIMA',
      message: expect.stringContaining('la cuenta va en $450.00'),
    })
  })

  it('🔴 Codex r4 #2: si un % por categoría crece entre lecturas, el mínimo se mide con el que quedó guardado', async () => {
    // La cabecera dice $50 (50 % de un producto de $100); el dueño movió a la categoría el de $200 y al guardar el % vale $150.
    const { promesa } = aplicar(
      catalogo({ type: 'FIXED_AMOUNT', value: new Prisma.Decimal(20), minPurchaseAmount: new Prisma.Decimal(200) }),
      {
        renglones: [renglon(100), renglon(200)],
        descuentosPuestos: 50,
        puestosAlRecalcular: 150,
      },
    )
    await expect(promesa).rejects.toMatchObject({
      code: 'DESCUENTO_COMPRA_MINIMA',
      message: expect.stringContaining('la cuenta va en $150.00'),
    })
  })

  it('el importe propio que cuenta es el ya re-derivado por el recálculo, no el que se escribió', async () => {
    // Fila nueva escrita en $50 que el recálculo re-deriva a $60 (y la cabecera a $60): lo ya puesto sigue siendo $0, la base $600.
    const { promesa, tx } = aplicar(catalogo({ minPurchaseAmount: new Prisma.Decimal(600) }), {
      renglones: [renglon(600)],
      puestosAlRecalcular: 10,
    })
    tx.orderDiscount.findFirst.mockImplementation(async ({ where }: any) => (where.id ? { amount: 70 } : null))
    await promesa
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

  it('🔴 Codex r1 #4: descuentos mayores que los productos no hacen negativa la base (con mínimo $0 no dice «compra mínima»)', async () => {
    const { promesa } = aplicar(catalogo({ minPurchaseAmount: new Prisma.Decimal(0) }), {
      renglones: [renglon(200)],
      descuentosPuestos: 300,
    })
    // D18: la fila no rebaja nada (ya está todo cubierto) y lo dice D18; el mínimo de $0 nunca falla por una base negativa.
    await expect(promesa).rejects.toMatchObject({ code: 'DESCUENTO_SIN_IMPORTE' })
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
