/**
 * 🔴 DINERO. Canjear un premio baja lo que el cliente paga: un canje de más es
 * producto regalado, y un doble canje es el mismo café gratis cobrado dos veces
 * contra la misma cartilla.
 */
import {
  canjearPremioEnTx,
  premiosEnLaCuentaEnTx,
  redeemStampReward,
  vistaPreviaDelCanje,
  vistaPreviaDelCanjeEnTx,
} from '../../../../src/services/wallet/redeemStampReward.service'
import { prismaMock } from '../../../__helpers__/setup'
import { nuevoRepartoDeCuenta, nuevoRepartoDirigido } from '../../../../src/services/shared/repartoDescuento'

// 🔴 Crear la fila del descuento NO baja la cuenta: los totales de la orden son
// campos calculados. Se mockea el recálculo para poder exigir que se invoque.
jest.mock('@/services/mobile/comp-item.mobile.service', () => ({
  recalculateOrderTotals: jest.fn().mockResolvedValue({ id: 'o1', total: 200, discountAmount: 50 }),
}))
jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn().mockResolvedValue(undefined) }))

/** S4: el origen es obligatorio. El panel calcula con la parte (lo que antes era el default). */
const PANEL = { origen: { tipo: 'PANEL' } } as const
/** S4: la caja que no declara partes: «lo más caro», como hoy (lo que antes era `calculo: 'COMO_HOY'`). */
const CAJA_VIEJA = {
  origen: { tipo: 'CAJA', partesAware: false, comboAware: false, replica: false, cobroDelMomento: true },
} as const
/** S4: la caja nueva cobrando un combo al crear la venta con CASH/CARD, con la generación que escaneó. */
const GENERACION = new Date('2026-10-01T12:00:00.000Z')
const COMBO_EN_LA_CAJA = {
  origen: { tipo: 'CAJA', partesAware: true, comboAware: true, replica: false, cobroDelMomento: true },
  generacionEsperada: GENERACION,
} as const
import { recalculateOrderTotals } from '@/services/mobile/comp-item.mobile.service'
import { logAction } from '@/services/dashboard/activity-log.service'

/**
 * H8 (Codex código r1): la lectura por lote (`premiosEnLaCuentaEnTx`) de UN premio: el que la prueba puso en `stampReward.findFirst`
 * (lo que lee el canje), para comparar los dos con el mismo premio.
 */
const premioDelFindFirstEnElLote = () =>
  prismaMock.stampReward.findMany.mockImplementation((async () => {
    const r = await prismaMock.stampReward.findFirst({} as any)
    return r ? [r] : []
  }) as never)
const enLaCuenta = async () => (await premiosEnLaCuentaEnTx(prismaMock as any, 'v1', 'o1', ['rw1'])).get('rw1')

const ORDEN = {
  id: 'o1',
  venueId: 'v1',
  customerId: 'c1',
  total: 250,
  subtotal: 250,
  discountAmount: 0,
  paymentStatus: 'PENDING',
  paidAmount: 0,
}

const PREMIO_MONTO = {
  id: 'rw1',
  venueId: 'v1',
  customerId: 'c1',
  status: 'PENDING',
  rewardType: 'FIXED_AMOUNT',
  rewardValue: 50,
  rewardProductId: null,
  rewardLabel: '$50 de descuento',
  expiresAt: null,
  updatedAt: new Date('2026-10-21T18:00:00.000Z'),
  createdAt: GENERACION,
}

describe('redeemStampReward', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    // Candado canónico de la orden (Plan3b): la orden existe en este venue.
    prismaMock.$queryRaw.mockResolvedValue([{ id: 'o1' }])
    prismaMock.order.findFirst.mockResolvedValue(ORDEN as any)
    // D1 (hz:bfdfe409:D1): sin cobros registrados ni cobro de la terminal en curso, salvo que la prueba diga otra cosa.
    prismaMock.payment.groupBy.mockResolvedValue([] as never)
    prismaMock.terminalPaymentRequest.findFirst.mockResolvedValue(null)
    prismaMock.stampReward.findFirst.mockResolvedValue(PREMIO_MONTO as any)
    prismaMock.stampReward.updateMany.mockResolvedValue({ count: 1 } as any)
    prismaMock.orderDiscount.create.mockResolvedValue({ id: 'od1' } as any)
    prismaMock.stampReward.update.mockResolvedValue({} as any)
    // B2 (P11): el producto gratis topa el premio a lo que el renglón tiene disponible, leyendo las filas de la orden.
    prismaMock.orderDiscount.findMany.mockResolvedValue([])
  })

  // D1 (Codex r5 #1): el premio es un descuento de cuenta; con un cobro ya registrado (la cabecera aún en PENDING, vales V7) o con la
  // terminal cobrando esa cuenta, no se canjea ni se quema.
  it('🔴 D1: con un cobro registrado (cabecera en PENDING) no canjea ni quema el premio', async () => {
    prismaMock.payment.groupBy.mockResolvedValue([{ type: 'REGULAR', _sum: { amount: 50, tipAmount: 0 } }] as never)
    await expect(redeemStampReward('v1', 'o1', 'rw1', PANEL)).rejects.toMatchObject({ code: 'CUENTA_CON_ABONO' })
    expect(prismaMock.stampReward.updateMany).not.toHaveBeenCalled()
    expect(prismaMock.orderDiscount.create).not.toHaveBeenCalled()
  })
  it('🔴 D1: con la terminal cobrando la cuenta no canjea ni quema el premio (409)', async () => {
    prismaMock.terminalPaymentRequest.findFirst.mockResolvedValue({ requestId: 'req-1' } as never)
    await expect(redeemStampReward('v1', 'o1', 'rw1', PANEL)).rejects.toMatchObject({ code: 'ORDER_CANCEL_BLOCKED_BY_TERMINAL_CHARGE' })
    expect(prismaMock.stampReward.updateMany).not.toHaveBeenCalled()
    expect(prismaMock.orderDiscount.create).not.toHaveBeenCalled()
  })

  it('🔴 un premio de monto fijo crea el descuento en la cuenta', async () => {
    const r = await redeemStampReward('v1', 'o1', 'rw1', PANEL)

    expect(r.discountAmount).toBe(50)
    expect(prismaMock.orderDiscount.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ orderId: 'o1', type: 'FIXED_AMOUNT' }),
      }),
    )
  })

  // D1 (21-oct, Codex r1 #2): una devolución cancela el premio y una compra lo REACTIVA con las condiciones de hoy mientras
  // este canje calculaba con las de antes. Quemar exige la misma versión que se leyó: si cambió, no se canjea nada.
  it('🔴 el premio cambió desde que se leyó (se reactivó con otras condiciones): no se canjea con las viejas', async () => {
    prismaMock.stampReward.updateMany.mockResolvedValue({ count: 0 } as any)

    await expect(redeemStampReward('v1', 'o1', 'rw1', PANEL)).rejects.toThrow()

    expect(prismaMock.stampReward.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ id: 'rw1', status: 'PENDING', updatedAt: PREMIO_MONTO.updatedAt }) }),
    )
    expect(prismaMock.orderDiscount.create).not.toHaveBeenCalled()
  })

  // D1 (Codex r3 #7): entre la lectura de las guardas y el simulacro, una devolución cancela el premio y una compra lo reactiva con el
  // mismo id. La vista previa enseñaba la pieza y la baja nuevas con el nombre y la versión viejos, y confirmar daba «el premio cambió».
  it('Codex r3 #7: la vista previa devuelve la versión del premio que leyó su simulacro, la misma de su pieza y su baja', async () => {
    const nueva = { ...PREMIO_MONTO, rewardValue: 60, rewardLabel: '$60 de descuento', updatedAt: new Date('2026-10-21T18:05:00.000Z') }
    prismaMock.stampReward.findFirst.mockResolvedValueOnce(PREMIO_MONTO as any).mockResolvedValue(nueva as any)
    ;(recalculateOrderTotals as jest.Mock).mockResolvedValueOnce({ subtotal: 250, discountAmount: 60, total: 190 })

    const vista = await vistaPreviaDelCanje('v1', 'o1', 'rw1')

    expect(vista).toMatchObject({
      ok: true,
      discountAmount: 60,
      baja: 60,
      reward: { rewardLabel: '$60 de descuento', updatedAt: nueva.updatedAt },
    })
  })

  // D4 (21-oct, Codex D3-r5 #2): el canje escribía el premio DOS veces (quemar y luego ligar el descuento). Postgres vuelve a
  // comprobar las llaves foráneas de una fila que la misma transacción ya actualizó: la segunda escritura pedía el cliente y
  // cerraba un círculo con la liquidación de varias cuentas y las métricas del cobro. Ahora es UNA sola escritura.
  it('🔴 D4: el premio se quema y se liga a su descuento en UNA sola escritura (el id del descuento se genera antes)', async () => {
    await redeemStampReward('v1', 'o1', 'rw1', PANEL)

    expect(prismaMock.stampReward.update).not.toHaveBeenCalled()
    const quemar = (prismaMock.stampReward.updateMany as jest.Mock).mock.calls[0][0]
    const crear = (prismaMock.orderDiscount.create as jest.Mock).mock.calls[0][0]
    expect(quemar.data).toMatchObject({ status: 'REDEEMED', orderDiscountId: crear.data.id })
    expect(crear.data.id).toMatch(/^c[a-z0-9]{24}$/) // cuid v1, como @default(cuid())
  })

  it('🔴 el MISMO premio no se puede canjear dos veces', async () => {
    // Dos cajeros tocan "canjear" a la vez, cada uno en SU cuenta. El chequeo de estado
    // corre bajo el candado de cada orden, pero dos órdenes tienen dos candados: los dos
    // lo ven PENDING, y lo único que separa un café regalado de dos es que el cambio de
    // estado sea CONDICIONAL. Aquí se simula que el otro ganó la carrera — el UPDATE no
    // encuentra la fila en PENDING.
    prismaMock.stampReward.updateMany.mockResolvedValue({ count: 0 } as any)

    await expect(redeemStampReward('v1', 'o1', 'rw1', PANEL)).rejects.toThrow(/ya/i)

    // Y lo que de verdad importa: NO nació un segundo descuento.
    expect(prismaMock.orderDiscount.create).not.toHaveBeenCalled()
  })

  it('🔴 un premio de PORCENTAJE se calcula sobre la cuenta, no es un monto', async () => {
    // 20% de una cuenta de 250 son 50 pesos. Tratar el 20 como pesos cobraría de
    // menos aquí, y de MÁS en una cuenta chica — es el error que hace que un
    // porcentaje mal aplicado pase desapercibido hasta el corte.
    prismaMock.stampReward.findFirst.mockResolvedValue({
      ...PREMIO_MONTO,
      rewardType: 'PERCENTAGE',
      rewardValue: 20,
      rewardLabel: '20% de descuento',
    } as any)

    const r = await redeemStampReward('v1', 'o1', 'rw1', PANEL)

    expect(r.discountAmount).toBe(50)
  })

  // D2 (12-nov): en centavos enteros, como lo estiman ANDROID e iOS (`premioEstimadoCents`): en pesos flotantes daba $2.13 y la
  // tablet avisaba «se aplicó por $2.13, no por $2.14».
  it('🔴 D2: un premio del 10 % sobre una cuenta de $21.35 descuenta $2.14 (antes $2.13)', async () => {
    prismaMock.order.findFirst.mockResolvedValue({ ...ORDEN, subtotal: 21.35, total: 21.35 } as any)
    prismaMock.stampReward.findFirst.mockResolvedValue({
      ...PREMIO_MONTO,
      rewardType: 'PERCENTAGE',
      rewardValue: 10,
      rewardLabel: '10% de descuento',
    } as any)

    const r = await redeemStampReward('v1', 'o1', 'rw1', PANEL)

    expect(r.discountAmount).toBe(2.14)
    expect(Number((prismaMock.orderDiscount.create.mock.calls[0][0] as any).data.amount)).toBe(2.14)
  })

  it('🔴 un premio de PRODUCTO GRATIS descuenta el artículo MÁS CARO de la cuenta', async () => {
    // Decisión del founder (D10), tomada de Square: si el cliente pide algo más caro
    // que el producto prometido, se le descuenta lo más caro y no paga diferencia.
    // Descontar el precio de catálogo lo dejaría pagando la diferencia de un premio
    // que ya se ganó.
    prismaMock.stampReward.findFirst.mockResolvedValue({
      ...PREMIO_MONTO,
      rewardType: 'FREE_PRODUCT',
      rewardValue: null,
      rewardProductId: 'p-cafe',
      rewardLabel: 'Un café gratis',
    } as any)
    prismaMock.orderItem.findMany.mockResolvedValue([
      { id: 'oi1', unitPrice: 45, quantity: 1, total: 45, discountAmount: 0 },
      { id: 'oi2', unitPrice: 90, quantity: 1, total: 90, discountAmount: 0 },
    ] as any)

    const r = await redeemStampReward('v1', 'o1', 'rw1', PANEL)

    expect(r.discountAmount).toBe(90)
  })

  it('🔴 el descuento NUNCA excede la cuenta', async () => {
    // Un premio de $500 sobre una cuenta de $250. Sin tope, el descuento deja la
    // orden en negativo: el negocio no sólo regala el consumo, queda debiendo.
    prismaMock.stampReward.findFirst.mockResolvedValue({ ...PREMIO_MONTO, rewardValue: 500 } as any)

    const r = await redeemStampReward('v1', 'o1', 'rw1', PANEL)

    expect(r.discountAmount).toBe(250)
  })

  it('🔴 sobre una cuenta en CERO no se quema el premio', async () => {
    // Canjear aquí gastaría el premio sin darle nada al cliente — se pierde un café
    // gratis que ya se había ganado, y sin forma de devolverlo desde el mostrador.
    prismaMock.order.findFirst.mockResolvedValue({ ...ORDEN, subtotal: 0, total: 0 } as any)

    await expect(redeemStampReward('v1', 'o1', 'rw1', PANEL)).rejects.toThrow(/cuenta/i)

    expect(prismaMock.stampReward.updateMany).not.toHaveBeenCalled()
    expect(prismaMock.orderDiscount.create).not.toHaveBeenCalled()
  })

  describe('lo que NO se puede canjear', () => {
    it('🔴 una cuenta ya pagada no se toca', async () => {
      // El dinero ya entró. Meter un descuento después deja el cobro y la cuenta
      // discrepando, y el corte no cuadra al final del turno.
      prismaMock.order.findFirst.mockResolvedValue({ ...ORDEN, paymentStatus: 'PAID', paidAmount: 250 } as any)

      await expect(redeemStampReward('v1', 'o1', 'rw1', PANEL)).rejects.toThrow(/pagada/i)

      expect(prismaMock.stampReward.updateMany).not.toHaveBeenCalled()
    })

    it('🔴 tampoco una cuenta con un abono parcial (con el código y el texto de D1)', async () => {
      // Mismo problema: parte del dinero ya entró contra un total que cambiaría. D1 (Codex r6 #2): el abono se lee de los cobros.
      prismaMock.order.findFirst.mockResolvedValue({ ...ORDEN, paymentStatus: 'PARTIAL', paidAmount: 100 } as any)
      prismaMock.payment.groupBy.mockResolvedValue([{ type: 'REGULAR', _sum: { amount: 100, tipAmount: 0 } }] as never)

      await expect(redeemStampReward('v1', 'o1', 'rw1', PANEL)).rejects.toMatchObject({
        code: 'CUENTA_CON_ABONO',
        message: expect.stringMatching(/primero devuelve el pago/),
      })
      expect(prismaMock.stampReward.updateMany).not.toHaveBeenCalled()
    })

    it('🔴 D1 (Codex r6 #2): con el abono devuelto completo (el reembolso reabrió la cuenta, sigue en PARTIAL) el premio sí entra', async () => {
      prismaMock.order.findFirst.mockResolvedValue({ ...ORDEN, paymentStatus: 'PARTIAL', paidAmount: 0 } as any)
      prismaMock.payment.groupBy.mockResolvedValue([
        { type: 'REGULAR', _sum: { amount: 100, tipAmount: 0 } },
        { type: 'REFUND', _sum: { amount: -100, tipAmount: 0, reopenedAmount: 100, reopenedTipAmount: 0 } },
      ] as never)

      await expect(redeemStampReward('v1', 'o1', 'rw1', PANEL)).resolves.toMatchObject({ discountAmount: 50 })
    })

    it('🔴 D1 (Codex r6 #6): la vista previa no ofrece un premio que el canje va a rechazar (terminal cobrando o abono)', async () => {
      prismaMock.terminalPaymentRequest.findFirst.mockResolvedValue({ requestId: 'req-1' } as never)
      await expect(vistaPreviaDelCanjeEnTx(prismaMock as any, 'v1', 'o1', 'rw1')).resolves.toMatchObject({ ok: false })
      prismaMock.terminalPaymentRequest.findFirst.mockResolvedValue(null)
      prismaMock.payment.groupBy.mockResolvedValue([{ type: 'REGULAR', _sum: { amount: 100, tipAmount: 0 } }] as never)
      await expect(vistaPreviaDelCanjeEnTx(prismaMock as any, 'v1', 'o1', 'rw1')).resolves.toMatchObject({
        ok: false,
        error: expect.stringMatching(/primero devuelve el pago/),
      })
      prismaMock.payment.groupBy.mockResolvedValue([] as never)
      await expect(vistaPreviaDelCanjeEnTx(prismaMock as any, 'v1', 'o1', 'rw1')).resolves.toMatchObject({ ok: true })
    })

    it('🔴 un premio de OTRO negocio no existe para este', async () => {
      // La consulta filtra por venue, así que un premio ajeno llega como null. Sin
      // ese filtro, el premio de una sucursal bajaría la cuenta de otra.
      prismaMock.stampReward.findFirst.mockResolvedValue(null)

      await expect(redeemStampReward('v1', 'o1', 'ajeno', PANEL)).rejects.toThrow(/premio/i)
    })

    it('🔴 un premio de OTRO cliente no se puede quemar en esta cuenta', async () => {
      prismaMock.order.findFirst.mockResolvedValue({ ...ORDEN, customerId: 'cliente-de-la-cuenta' } as any)
      prismaMock.stampReward.findFirst.mockImplementation((async (args: any) => {
        if (args.where.customerId === 'cliente-de-la-cuenta') return null
        return { ...PREMIO_MONTO, customerId: 'cliente-del-premio' }
      }) as any)

      await expect(redeemStampReward('v1', 'o1', 'rw1', PANEL)).rejects.toThrow(/premio/i)
      expect(prismaMock.orderDiscount.create).not.toHaveBeenCalled()
    })

    it('un premio ya canjeado se rechaza sin quemar nada', async () => {
      prismaMock.stampReward.findFirst.mockResolvedValue({ ...PREMIO_MONTO, status: 'REDEEMED' } as any)

      await expect(redeemStampReward('v1', 'o1', 'rw1', PANEL)).rejects.toThrow(/ya/i)

      expect(prismaMock.stampReward.updateMany).not.toHaveBeenCalled()
    })

    it('🔴 un premio VENCIDO no se canjea', async () => {
      // Si caduca y aun así se canjea, la fecha de vencimiento es decorativa — y el
      // negocio que puso un plazo descubre que nunca se respetó.
      prismaMock.stampReward.findFirst.mockResolvedValue({
        ...PREMIO_MONTO,
        expiresAt: new Date(Date.now() - 86_400_000),
      } as any)

      await expect(redeemStampReward('v1', 'o1', 'rw1', PANEL)).rejects.toThrow(/venc/i)
    })

    it('una orden que no existe se rechaza en vez de reventar', async () => {
      // El candado no ve una orden inexistente (ni la de otro venue).
      prismaMock.$queryRaw.mockResolvedValue([])
      prismaMock.order.findFirst.mockResolvedValue(null)

      await expect(redeemStampReward('v1', 'inexistente', 'rw1', PANEL)).rejects.toThrow(/orden/i)
    })
  })

  it('🔴 recalcula los totales: si no, el descuento existe pero la cuenta no baja', async () => {
    // Es el defecto que dejaría al cliente pagando completo con su premio quemado.
    // La fila del descuento por sí sola no mueve `total` ni `discountAmount`.
    await redeemStampReward('v1', 'o1', 'rw1', PANEL)

    // Sobre la MISMA transacción del canje, con el pagado releído bajo el candado.
    expect(recalculateOrderTotals).toHaveBeenCalledWith('o1', 0, 0, prismaMock)
  })

  it('🔴 deja rastro en la bitácora de quién regaló qué', async () => {
    // Un premio es producto que sale sin cobrarse. Sin registro, no hay forma de
    // revisar por qué el inventario no cuadra al final del mes.
    await redeemStampReward('v1', 'o1', 'rw1', { ...PANEL, staffId: 'staff9' })

    expect(logAction).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'STAMP_REWARD_REDEEMED',
        venueId: 'v1',
        staffId: 'staff9',
      }),
    )
  })
})

/**
 * D8 (tienda híbrida, 11-nov): la tienda pinta «Va en tu Latte» y el renglón «Gratis». El renglón lo elige UNA sola regla (P11, la de
 * arriba); el canje lo devuelve y, para ofrecerlo antes de elegirlo, el mismo cálculo corre sin canjear.
 */
describe('D8 · en qué renglón cae el premio de producto gratis', () => {
  const CAFE_GRATIS = {
    ...PREMIO_MONTO,
    rewardType: 'FREE_PRODUCT',
    rewardValue: null,
    rewardProductId: 'p-cafe',
    rewardLabel: 'Café gratis',
  }
  const tx = prismaMock as any

  beforeEach(() => {
    jest.clearAllMocks()
    prismaMock.$queryRaw.mockResolvedValue([{ id: 'o1' }])
    prismaMock.order.findFirst.mockResolvedValue(ORDEN as any)
    // D1 (hz:bfdfe409:D1): sin cobros registrados ni cobro de la terminal en curso, salvo que la prueba diga otra cosa.
    prismaMock.payment.groupBy.mockResolvedValue([] as never)
    prismaMock.terminalPaymentRequest.findFirst.mockResolvedValue(null)
    prismaMock.stampReward.findFirst.mockResolvedValue(CAFE_GRATIS as any)
    prismaMock.stampReward.updateMany.mockResolvedValue({ count: 1 } as any)
    prismaMock.orderDiscount.create.mockResolvedValue({ id: 'od1' } as any)
    prismaMock.orderDiscount.findMany.mockResolvedValue([])
    prismaMock.orderItem.findMany.mockResolvedValue([
      { id: 'oi1', unitPrice: 45, quantity: 1, total: 45, discountAmount: 0 },
      { id: 'oi2', unitPrice: 90, quantity: 1, total: 90, discountAmount: 0 },
    ] as any)
    premioDelFindFirstEnElLote()
  })

  it('el canje devuelve el renglón que P11 premió; un premio de monto no tiene renglón', async () => {
    expect((await canjearPremioEnTx(tx, 'v1', 'o1', 'rw1', PANEL)).renglonPremiadoId).toBe('oi2')

    prismaMock.stampReward.findFirst.mockResolvedValue(PREMIO_MONTO as any)
    expect((await canjearPremioEnTx(tx, 'v1', 'o1', 'rw1', PANEL)).renglonPremiadoId).toBeNull()
  })

  it('premiosEnLaCuentaEnTx: el MISMO renglón, sin canjear: no bloquea, no quema, no crea descuento ni recalcula', async () => {
    expect((await enLaCuenta())?.renglonId ?? null).toBe('oi2')

    expect(prismaMock.$queryRaw).not.toHaveBeenCalled()
    expect(prismaMock.stampReward.updateMany).not.toHaveBeenCalled()
    expect(prismaMock.orderDiscount.create).not.toHaveBeenCalled()
    expect(recalculateOrderTotals).not.toHaveBeenCalled()
    // Los premios se buscan en ESTE negocio, con tope.
    expect(prismaMock.stampReward.findMany.mock.calls[0][0]).toMatchObject({ where: { id: { in: ['rw1'] }, venueId: 'v1' }, take: 1 })
  })

  it('premiosEnLaCuentaEnTx: % o monto fijo (premio de cuenta), sin premio o sin renglón que todavía cobre ⇒ null', async () => {
    prismaMock.stampReward.findFirst.mockResolvedValue({ ...PREMIO_MONTO, rewardType: 'PERCENTAGE', rewardValue: 20 } as any)
    expect((await enLaCuenta())?.renglonId ?? null).toBeNull()
    prismaMock.stampReward.findFirst.mockResolvedValue(PREMIO_MONTO as any)
    expect((await enLaCuenta())?.renglonId ?? null).toBeNull()
    prismaMock.stampReward.findFirst.mockResolvedValue(null)
    expect((await enLaCuenta())?.renglonId ?? null).toBeNull()
    prismaMock.stampReward.findFirst.mockResolvedValue(CAFE_GRATIS as any)
    prismaMock.orderItem.findMany.mockResolvedValue([{ id: 'oi1', unitPrice: 45, quantity: 1, total: 0, discountAmount: 0 }] as any)
    expect((await enLaCuenta())?.renglonId ?? null).toBeNull()
  })

  it('Codex r1: con la cuenta ya descontada entera (un cupón de cuenta del 100 %), no se ofrece renglón: el canje lo rechazaría', async () => {
    // P11 no resta las filas de CUENTA al elegir; el tope del canje sí (base = subtotal − descuentos = 0 ⇒ «nada sobre lo que aplicar»).
    prismaMock.order.findFirst.mockResolvedValue({ ...ORDEN, subtotal: 135, discountAmount: 135 } as any)
    expect((await enLaCuenta())?.renglonId ?? null).toBeNull()
    await expect(canjearPremioEnTx(tx, 'v1', 'o1', 'rw1', PANEL)).rejects.toThrow(/nada sobre lo que aplicar/)
  })
})

/**
 * Tarjeta de sellos, fase 1 (spec 2026-12-02 §5.3): el premio que congeló su PARTE regala esa parte, no «lo más caro de la cuenta».
 * Pan $90, café $45 y latte $60 (los dos últimos, de la categoría Cafés). Sin la pieza no se quema nada y el error dice qué agregar.
 */
describe('tarjeta de sellos fase 1 · el canje regala la parte', () => {
  const tx = prismaMock as any
  const logger = require('@/config/logger').default
  const CAFE = { tipo: 'PRODUCTO', productId: 'p-cafe', nombre: 'Café' }
  const CAFES = { tipo: 'CATEGORIA', categoryId: 'c-cafes', nombre: 'Cafés', productIds: ['p-cafe', 'p-latte'] }
  const premioCon = (parts: unknown) => ({
    ...PREMIO_MONTO,
    rewardType: 'FREE_PRODUCT',
    rewardValue: null,
    rewardProductId: null,
    rewardLabel: 'Premio de la cartilla',
    parts,
  })
  const renglon = (id: string, productId: string, categoryId: string, precio: number, extra: Record<string, unknown> = {}) => ({
    id,
    productId,
    product: { categoryId },
    unitPrice: precio,
    quantity: 1,
    weightQuantity: null,
    total: precio,
    discountAmount: 0,
    isCortesia: false,
    orderPromotionId: null,
    taxAmount: 0,
    ...extra,
  })
  const RENGLONES = [
    renglon('oi-pan', 'p-pan', 'c-panes', 90),
    renglon('oi-cafe', 'p-cafe', 'c-cafes', 45),
    renglon('oi-latte', 'p-latte', 'c-cafes', 60),
  ]
  const repartoCreado = () => (prismaMock.orderDiscount.create.mock.calls[0][0] as any).data.reparto

  beforeEach(() => {
    jest.clearAllMocks()
    prismaMock.$queryRaw.mockResolvedValue([{ id: 'o1' }])
    prismaMock.order.findFirst.mockResolvedValue({ ...ORDEN, subtotal: 195, total: 195 } as any)
    prismaMock.stampReward.updateMany.mockResolvedValue({ count: 1 } as any)
    prismaMock.orderDiscount.create.mockResolvedValue({ id: 'od1' } as any)
    prismaMock.orderDiscount.findMany.mockResolvedValue([])
    prismaMock.orderItem.findMany.mockResolvedValue(RENGLONES as any)
    premioDelFindFirstEnElLote()
  })

  it('un premio con producto regala ese producto y no el más caro', async () => {
    prismaMock.stampReward.findFirst.mockResolvedValue(premioCon([CAFE]) as any)

    const r = await canjearPremioEnTx(tx, 'v1', 'o1', 'rw1', PANEL)

    expect(r.discountAmount).toBe(45)
    expect(r.renglonPremiadoId).toBe('oi-cafe')
    expect(repartoCreado()).toMatchObject({ alcance: 'DIRIGIDO', renglones: { 'oi-cafe': 4500 } })
  })

  describe('S3 (hz:ca384958:D3) · la fila del combo', () => {
    const PAN = { tipo: 'PRODUCTO', productId: 'p-pan', nombre: 'Pan' }

    it('el combo crea UNA fila dirigida a sus renglones', async () => {
      prismaMock.stampReward.findFirst.mockResolvedValue(premioCon([PAN, CAFE]) as any)

      const r = await canjearPremioEnTx(tx, 'v1', 'o1', 'rw1', COMBO_EN_LA_CAJA)

      expect(r.discountAmount).toBe(135)
      expect(prismaMock.orderDiscount.create).toHaveBeenCalledTimes(1)
      expect(repartoCreado()).toEqual(
        expect.objectContaining({ alcance: 'DIRIGIDO', espejo: false, regalo: true, renglones: { 'oi-cafe': 4500, 'oi-pan': 9000 } }),
      )
      // Sin campos nuevos: la forma de siempre (el reembolso y el Cambio la leen igual).
      expect(repartoCreado()).not.toHaveProperty('unidades')
    })

    it('con un descuento de cuenta que deja la base corta, el monto se topa y se reparte proporcional', async () => {
      prismaMock.order.findFirst.mockResolvedValue({ ...ORDEN, subtotal: 195, total: 95, discountAmount: 100 } as any)
      prismaMock.stampReward.findFirst.mockResolvedValue(premioCon([PAN, CAFE]) as any)

      const r = await canjearPremioEnTx(tx, 'v1', 'o1', 'rw1', COMBO_EN_LA_CAJA)

      expect(r.discountAmount).toBe(95)
      // La cabecera traía $100 fuera de toda fila: primero se conserva en la suya; la del premio es la ÚLTIMA que se crea.
      const calls = prismaMock.orderDiscount.create.mock.calls
      const { renglones } = (calls[calls.length - 1][0] as any).data.reparto
      expect(renglones['oi-pan'] + renglones['oi-cafe']).toBe(9500)
      // En proporción al regalo de cada renglón: pan $90, café $45 (2 a 1).
      expect(renglones['oi-pan']).toBe(6333)
      expect(renglones['oi-cafe']).toBe(3167)
    })

    it('dos piezas del combo en el mismo renglón suman su regalo en ESE renglón', async () => {
      prismaMock.orderItem.findMany.mockResolvedValue([renglon('oi-cafes', 'p-cafe', 'c-cafes', 45, { quantity: 3, total: 135 })] as any)
      prismaMock.stampReward.findFirst.mockResolvedValue(premioCon([CAFE, CAFE]) as any)

      const r = await canjearPremioEnTx(tx, 'v1', 'o1', 'rw1', COMBO_EN_LA_CAJA)

      expect(r.discountAmount).toBe(90)
      expect(repartoCreado()).toMatchObject({ alcance: 'DIRIGIDO', renglones: { 'oi-cafes': 9000 } })
    })

    it('un premio de una parte crea la fila de hoy (regresión)', async () => {
      prismaMock.stampReward.findFirst.mockResolvedValue(premioCon([CAFE]) as any)

      await canjearPremioEnTx(tx, 'v1', 'o1', 'rw1', PANEL)

      expect(repartoCreado()).toEqual(
        expect.objectContaining({ alcance: 'DIRIGIDO', espejo: false, regalo: true, renglones: { 'oi-cafe': 4500 } }),
      )
    })
  })

  it('🔴 D1 (hz:6d7988af): la fila del producto gratis se marca `regalo` (la base de un % ya no cuenta esa pieza); la de un % no', async () => {
    prismaMock.stampReward.findFirst.mockResolvedValue(premioCon([CAFE]) as any)
    await canjearPremioEnTx(tx, 'v1', 'o1', 'rw1', PANEL)
    expect(repartoCreado()).toEqual(expect.objectContaining({ alcance: 'DIRIGIDO', espejo: false, regalo: true }))

    jest.clearAllMocks()
    prismaMock.$queryRaw.mockResolvedValue([{ id: 'o1' }])
    prismaMock.order.findFirst.mockResolvedValue({ ...ORDEN, subtotal: 195, total: 195 } as any)
    prismaMock.stampReward.updateMany.mockResolvedValue({ count: 1 } as any)
    prismaMock.orderDiscount.create.mockResolvedValue({ id: 'od1' } as any)
    prismaMock.orderDiscount.findMany.mockResolvedValue([])
    prismaMock.orderItem.findMany.mockResolvedValue(RENGLONES as any)
    premioDelFindFirstEnElLote()
    prismaMock.stampReward.findFirst.mockResolvedValue({
      ...premioCon([CAFE]),
      rewardType: 'PERCENTAGE',
      rewardValue: 10,
      parts: null,
    } as any)
    await canjearPremioEnTx(tx, 'v1', 'o1', 'rw1', PANEL)
    expect(repartoCreado()).toMatchObject({ alcance: 'CUENTA' })
    expect(repartoCreado()).not.toHaveProperty('regalo')
  })

  /**
   * D1 (hz:6d7988af, Codex r1 #1 y #7): el premio va ANTES que los % que se re-derivan (el recálculo del canje los vuelve a calcular
   * sin la pieza regalada). Pan $90, café $45 y latte $60 = $195.
   */
  describe('D1 · el premio va antes que los % que se re-derivan', () => {
    const pctDeCuenta = (valor: number, monto: number) => ({
      id: 'od-pct',
      orderId: 'o1',
      type: 'PERCENTAGE',
      value: valor,
      amount: monto,
      appliedToItemIds: [],
      createdAt: new Date('2026-12-06T10:00:00.000Z'),
      reparto: nuevoRepartoDeCuenta({ conPromociones: true, tope: null }),
    })
    const conFilas = (filas: unknown[], descuento: number) => {
      prismaMock.orderDiscount.findMany.mockResolvedValue(filas as any)
      prismaMock.order.findFirst.mockResolvedValue({ ...ORDEN, subtotal: 195, total: 195 - descuento, discountAmount: descuento } as any)
      prismaMock.stampReward.findFirst.mockResolvedValue(premioCon([CAFE]) as any)
    }

    it('Codex r1 #1: un 80 % de cuenta dado antes no le recorta el café: $45 (antes $39, lo que quedaba de la cuenta)', async () => {
      conFilas([pctDeCuenta(80, 156)], 156)
      await expect(enLaCuenta()).resolves.toMatchObject({ monto: 45, renglonId: 'oi-cafe' })
      const r = await canjearPremioEnTx(tx, 'v1', 'o1', 'rw1', PANEL)
      expect(r.discountAmount).toBe(45)
    })

    it('Codex r1 #1: un 10 % dirigido a los cafés no le quita capacidad al café: $45 (antes $40.50)', async () => {
      const diezACafes = {
        ...pctDeCuenta(10, 10.5),
        id: 'od-cafes',
        reparto: nuevoRepartoDirigido(
          10.5,
          { 'oi-cafe': 4.5, 'oi-latte': 6 },
          { espejo: false, ambito: { productos: [], categorias: ['c-cafes'] } },
        ),
      }
      conFilas([diezACafes], 10.5)
      const r = await canjearPremioEnTx(tx, 'v1', 'o1', 'rw1', PANEL)
      expect(r.discountAmount).toBe(45)
    })

    it('🔴 Codex r2 #2 (dirección A): un 100 % de cuenta ya deja todo en $0: ninguna pieza baja la cuenta y el premio no se quema (Codex r3 #5)', async () => {
      conFilas([pctDeCuenta(100, 195)], 195)
      await expect(canjearPremioEnTx(tx, 'v1', 'o1', 'rw1', PANEL)).rejects.toThrow(/nada sobre lo que aplicar/)
      expect(prismaMock.stampReward.updateMany).not.toHaveBeenCalled()
    })

    it('🔴 Codex r2 #2 (dirección A): la baja se mide con el recálculo REAL; si la cuenta no baja, el canje lanza y su transacción lo deshace', async () => {
      // El 100 % nació en $150 (la pieza todavía cobra según lo guardado), pero el recálculo real dice que la cuenta no bajó.
      conFilas([pctDeCuenta(100, 150)], 150)
      ;(recalculateOrderTotals as jest.Mock).mockResolvedValueOnce({ subtotal: 195, discountAmount: 150, total: 45 })
      await expect(canjearPremioEnTx(tx, 'v1', 'o1', 'rw1', PANEL)).rejects.toThrow(/nada sobre lo que aplicar/)
      expect(recalculateOrderTotals).toHaveBeenCalled()
    })

    it('control — un fijo de $150 + 25 % que ya dejan la cuenta en $0: tampoco se quema (ninguna pieza cobra tras todas las filas)', async () => {
      prismaMock.orderDiscount.findMany.mockResolvedValue([
        { ...pctDeCuenta(25, 50), id: 'od-25' },
        {
          id: 'od-fijo',
          orderId: 'o1',
          type: 'FIXED_AMOUNT',
          value: 150,
          amount: 150,
          appliedToItemIds: [],
          createdAt: new Date('2026-12-06T09:00:00.000Z'),
          reparto: nuevoRepartoDeCuenta({ conPromociones: true }),
        },
      ] as any)
      prismaMock.order.findFirst.mockResolvedValue({ ...ORDEN, subtotal: 195, total: 0, discountAmount: 195 } as any)
      prismaMock.stampReward.findFirst.mockResolvedValue(premioCon([CAFE]) as any)
      await expect(canjearPremioEnTx(tx, 'v1', 'o1', 'rw1', PANEL)).rejects.toThrow(/nada sobre lo que aplicar/)
      expect(prismaMock.stampReward.updateMany).not.toHaveBeenCalled()
    })

    it('Codex r2 #8 (dirección A): la baja que ató la vista previa se compara con la del recálculo real; otra ⇒ 409', async () => {
      conFilas([pctDeCuenta(10, 19.5)], 19.5)
      // Premio $45; el 10 % baja de $19.50 a $15: la cuenta baja $40.50, no $45.
      ;(recalculateOrderTotals as jest.Mock).mockResolvedValue({ subtotal: 195, discountAmount: 60, total: 135 })
      await expect(canjearPremioEnTx(tx, 'v1', 'o1', 'rw1', { ...PANEL, bajaEsperada: 45 })).rejects.toMatchObject({
        code: 'STAMP_REWARD_AMOUNT_CHANGED',
      })
      await expect(canjearPremioEnTx(tx, 'v1', 'o1', 'rw1', { ...PANEL, bajaEsperada: 40.5 })).resolves.toMatchObject({
        discountAmount: 45,
        baja: 40.5,
      })
      ;(recalculateOrderTotals as jest.Mock).mockResolvedValue({ id: 'o1', total: 200, discountAmount: 50 })
    })

    it('control — con un 90 % de cuenta sí baja ($4.50): el premio entra por la pieza entera y el % se re-deriva', async () => {
      conFilas([pctDeCuenta(90, 175.5)], 175.5)
      const r = await canjearPremioEnTx(tx, 'v1', 'o1', 'rw1', PANEL)
      expect(r.discountAmount).toBe(45)
    })

    /**
     * 🔴 Codex r4 #1 (POS SOLO): Café $100 y un renglón de 2 Lattes de $80 ($160), con un descuento de CUENTA. El reparto de la cuenta
     * le deja al renglón de los lattes más «por cobrar» que al café, pero cada latte vale $80: el premio regala el café de $100, como
     * develop y como la caja (que no reparte la cuenta para elegir). En 6d78728df elegía un latte y la caja nueva recibía un 409.
     */
    const cafeYDosLattes = [
      renglon('oi-cafe', 'p-cafe', 'c-cafes', 100),
      renglon('oi-latte', 'p-latte', 'c-cafes', 80, { quantity: 2, total: 160 }),
    ]
    const conDescuentoDeCuenta = (fila: Record<string, unknown>) => {
      prismaMock.orderItem.findMany.mockResolvedValue(cafeYDosLattes as any)
      prismaMock.orderDiscount.findMany.mockResolvedValue([fila] as any)
      prismaMock.order.findFirst.mockResolvedValue({ ...ORDEN, subtotal: 260, total: 130, discountAmount: 130 } as any)
    }
    const fijoDeCuenta = {
      id: 'od-fijo',
      orderId: 'o1',
      type: 'FIXED_AMOUNT',
      value: 130,
      amount: 130,
      appliedToItemIds: [],
      createdAt: new Date('2026-12-06T09:00:00.000Z'),
      reparto: nuevoRepartoDeCuenta({ conPromociones: true }),
    }
    it.each([
      ['con partes (categoría Cafés)', () => premioCon([CAFES])],
      ['sin partes (lo más caro)', () => ({ ...premioCon(null), parts: null })],
    ])('🔴 Codex r4 #1 · %s: $130 fijos de cuenta ⇒ regala el café de $100, no un latte de $80', async (_, premio) => {
      prismaMock.stampReward.findFirst.mockResolvedValue(premio() as any)
      conDescuentoDeCuenta(fijoDeCuenta)
      await expect(enLaCuenta()).resolves.toMatchObject({ monto: 100, renglonId: 'oi-cafe' })
      const r = await canjearPremioEnTx(tx, 'v1', 'o1', 'rw1', PANEL)
      expect(r).toMatchObject({ discountAmount: 100, renglonPremiadoId: 'oi-cafe' })
    })
    /**
     * 🔴 Codex r4 #2 (TIENDA EN LÍNEA): 3 × $40 fuera de Cafés, 4 × $10 y una de $39.98 en Cafés, con 25 % y $121 automáticos de cuenta.
     * El cupón (de cuenta) que la cotización mete y luego descarta no puede cambiar la pieza: si la cambiaba, la cotización decía $0
     * y el pedido sin cupón calculaba otro premio ($10) y otro total (PRICE_CHANGED).
     */
    it.each([
      ['sin cupón', [] as Record<string, unknown>[], 171],
      ['con el cupón del 50 %', [{ ...pctDeCuenta(50, 14.49), id: 'od-cupon', createdAt: new Date('2026-12-06T11:00:00.000Z') }], 185.49],
    ])('🔴 Codex r4 #2 · %s: el premio regala la pieza de $39.98 (no una de $10)', async (_, cupon, descuento) => {
      prismaMock.stampReward.findFirst.mockResolvedValue(premioCon([CAFES]) as any)
      prismaMock.orderItem.findMany.mockResolvedValue([
        renglon('oi-otros', 'p-otro', 'c-otros', 40, { quantity: 3, total: 120 }),
        renglon('oi-cafes', 'p-cafe', 'c-cafes', 10, { quantity: 4, total: 40 }),
        renglon('oi-latte', 'p-latte', 'c-cafes', 39.98),
      ] as any)
      prismaMock.orderDiscount.findMany.mockResolvedValue([
        { ...pctDeCuenta(25, 50), id: 'od-25', createdAt: new Date('2026-12-06T09:00:00.000Z') },
        { ...fijoDeCuenta, amount: 121, value: 121, createdAt: new Date('2026-12-06T09:30:00.000Z') },
        ...cupon,
      ] as any)
      prismaMock.order.findFirst.mockResolvedValue({
        ...ORDEN,
        subtotal: 199.98,
        total: 199.98 - descuento,
        discountAmount: descuento,
      } as any)
      await expect(enLaCuenta()).resolves.toMatchObject({ monto: 39.98, renglonId: 'oi-latte' })
    })
    it('🔴 Codex r4 #1 · con partes: un 50 % de cuenta tampoco cambia la pieza: el café de $100', async () => {
      prismaMock.stampReward.findFirst.mockResolvedValue(premioCon([CAFES]) as any)
      conDescuentoDeCuenta({ ...pctDeCuenta(50, 130) })
      await expect(enLaCuenta()).resolves.toMatchObject({ monto: 100, renglonId: 'oi-cafe' })
    })
  })

  it('un premio de categoría regala la pieza más cara de la categoría', async () => {
    prismaMock.stampReward.findFirst.mockResolvedValue(premioCon([CAFES]) as any)

    const r = await canjearPremioEnTx(tx, 'v1', 'o1', 'rw1', PANEL)

    expect(r.discountAmount).toBe(60)
    expect(r.renglonPremiadoId).toBe('oi-latte')
  })

  it('sin la pieza no quema el premio y dice qué agregar', async () => {
    prismaMock.stampReward.findFirst.mockResolvedValue(premioCon([{ tipo: 'PRODUCTO', productId: 'p-te', nombre: 'Té' }]) as any)

    const error = await canjearPremioEnTx(tx, 'v1', 'o1', 'rw1', PANEL).catch(e => e)

    expect(error).toMatchObject({ statusCode: 400, code: 'STAMP_REWARD_MISSING_PARTS', message: 'Agrega Té para usar el premio' })
    expect(prismaMock.stampReward.updateMany).not.toHaveBeenCalled()
    expect(prismaMock.orderDiscount.create).not.toHaveBeenCalled()
    expect(recalculateOrderTotals).not.toHaveBeenCalled()
  })

  it('una línea por peso del producto no es la pieza: no se quema', async () => {
    prismaMock.stampReward.findFirst.mockResolvedValue(premioCon([CAFE]) as any)
    prismaMock.orderItem.findMany.mockResolvedValue([renglon('oi-cafe', 'p-cafe', 'c-cafes', 45, { weightQuantity: 0.5 })] as any)

    await expect(canjearPremioEnTx(tx, 'v1', 'o1', 'rw1', PANEL)).rejects.toMatchObject({ code: 'STAMP_REWARD_MISSING_PARTS' })
    expect(prismaMock.stampReward.updateMany).not.toHaveBeenCalled()
  })

  it('un premio sin partes sigue regalando lo más caro', async () => {
    prismaMock.stampReward.findFirst.mockResolvedValue(premioCon(null) as any)

    const r = await canjearPremioEnTx(tx, 'v1', 'o1', 'rw1', PANEL)

    expect(r.discountAmount).toBe(90)
    expect(r.renglonPremiadoId).toBe('oi-pan')
  })

  it('dos canjes del mismo premio: el segundo dice que ya fue canjeado', async () => {
    const premio = premioCon([CAFE])
    prismaMock.stampReward.findFirst.mockResolvedValue(premio as any)
    prismaMock.stampReward.updateMany.mockResolvedValueOnce({ count: 1 } as any).mockResolvedValueOnce({ count: 0 } as any)

    await canjearPremioEnTx(tx, 'v1', 'o1', 'rw1', PANEL)
    await expect(canjearPremioEnTx(tx, 'v1', 'o1', 'rw1', PANEL)).rejects.toThrow('Este premio ya fue canjeado.')

    expect(prismaMock.stampReward.updateMany).toHaveBeenLastCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ id: 'rw1', status: 'PENDING', updatedAt: premio.updatedAt }) }),
    )
    expect(prismaMock.orderDiscount.create).toHaveBeenCalledTimes(1)
  })

  it('con cálculo COMO_HOY un premio con parte regala lo más caro', async () => {
    prismaMock.stampReward.findFirst.mockResolvedValue(premioCon([CAFE]) as any)

    const r = await canjearPremioEnTx(tx, 'v1', 'o1', 'rw1', CAJA_VIEJA)

    expect(r.discountAmount).toBe(90)
    expect(r.renglonPremiadoId).toBe('oi-pan')
  })

  it('redeemStampReward pasa el cálculo; sin decirlo, regala la parte (panel y MCP)', async () => {
    prismaMock.stampReward.findFirst.mockResolvedValue(premioCon([CAFE]) as any)

    expect((await redeemStampReward('v1', 'o1', 'rw1', PANEL)).discountAmount).toBe(45)
    expect((await redeemStampReward('v1', 'o1', 'rw1', CAJA_VIEJA)).discountAmount).toBe(90)
  })

  it('🔴 un premio con partes ilegibles no regala lo más caro: falla cerrado, avisa y no quema', async () => {
    prismaMock.stampReward.findFirst.mockResolvedValue(premioCon([{ tipo: 'PRODUCTO', productId: 'p-cafe' }]) as any)

    const error = await canjearPremioEnTx(tx, 'v1', 'o1', 'rw1', PANEL).catch(e => e)

    expect(error).toMatchObject({ code: 'STAMP_REWARD_PARTS_UNREADABLE', message: 'No se pudo leer el premio; avisa a soporte' })
    expect(logger.error).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ venueId: 'v1', rewardId: 'rw1' }))
    expect(prismaMock.stampReward.updateMany).not.toHaveBeenCalled()
    expect(prismaMock.orderDiscount.create).not.toHaveBeenCalled()
  })

  it('con cálculo COMO_HOY las partes ni se leen: ilegibles o no, regala lo más caro', async () => {
    prismaMock.stampReward.findFirst.mockResolvedValue(premioCon({ basura: true }) as any)

    expect((await canjearPremioEnTx(tx, 'v1', 'o1', 'rw1', CAJA_VIEJA)).discountAmount).toBe(90)
    expect(logger.error).not.toHaveBeenCalled()
  })

  it('los renglones se leen con tope', async () => {
    prismaMock.stampReward.findFirst.mockResolvedValue(premioCon([CAFE]) as any)

    await canjearPremioEnTx(tx, 'v1', 'o1', 'rw1', PANEL)

    // Con tope pero en un orden estable: si una cuenta pasara del tope, la pieza se elige siempre entre los MISMOS renglones.
    expect(prismaMock.orderItem.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { orderId: 'o1' }, orderBy: { id: 'asc' }, take: 2000 }),
    )
  })

  describe('premiosEnLaCuentaEnTx: dónde caería, sólo leyendo', () => {
    it('la pieza de la parte, sin candado, sin quemar, sin descuento ni recálculo', async () => {
      prismaMock.stampReward.findFirst.mockResolvedValue(premioCon([CAFE]) as any)

      // `monto` (pesos) es lo que el canje descontaría ahora mismo: la vista previa del MCP lo dice antes de confirmar.
      await expect(enLaCuenta()).resolves.toEqual({ renglonId: 'oi-cafe', faltante: null, monto: 45, ilegible: false })

      expect(prismaMock.$queryRaw).not.toHaveBeenCalled()
      expect(prismaMock.stampReward.updateMany).not.toHaveBeenCalled()
      expect(prismaMock.orderDiscount.create).not.toHaveBeenCalled()
      expect(recalculateOrderTotals).not.toHaveBeenCalled()
    })

    it('sin la pieza: ningún renglón y el texto de qué agregar', async () => {
      prismaMock.stampReward.findFirst.mockResolvedValue(premioCon([{ tipo: 'PRODUCTO', productId: 'p-te', nombre: 'Té' }]) as any)

      await expect(enLaCuenta()).resolves.toEqual({ monto: 0, ilegible: false, renglonId: null, faltante: 'Agrega Té para usar el premio' })
    })

    it('partes ilegibles: ni renglón ni texto (el canje lo rechazaría), y sólo avisa (warn): leer no es el momento de gritar', async () => {
      prismaMock.stampReward.findFirst.mockResolvedValue(premioCon('no es arreglo') as any)

      await expect(enLaCuenta()).resolves.toEqual({ renglonId: null, faltante: null, monto: 0, ilegible: true })
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('partes ilegibles'), { venueId: 'v1', rewardId: 'rw1' })
      // El `error` es del canje, que sí se rechaza (cada cotización de la tienda leería esto una y otra vez).
      expect(logger.error).not.toHaveBeenCalled()
    })

    it('un premio sin partes: lo más caro, como hoy', async () => {
      prismaMock.stampReward.findFirst.mockResolvedValue(premioCon(null) as any)

      await expect(enLaCuenta()).resolves.toEqual({ renglonId: 'oi-pan', faltante: null, monto: 90, ilegible: false })
    })

    it('el monto es el MISMO del canje: topado a lo que queda de la cuenta', async () => {
      prismaMock.stampReward.findFirst.mockResolvedValue(premioCon(null) as any)
      prismaMock.order.findFirst.mockResolvedValue({ ...ORDEN, subtotal: 135, discountAmount: 100 } as any)

      const pieza = (await enLaCuenta())!
      const canje = await canjearPremioEnTx(tx, 'v1', 'o1', 'rw1', PANEL)

      expect(pieza.monto).toBe(35)
      expect(canje.discountAmount).toBe(35)
    })
  })
})

/**
 * Codex código r1 · H2 (hz:ca384958:D2): la caja nueva confirma el saldo con el premio que ELLA calculó. Si al canjear el SERVIDOR
 * calcula otro monto (la cuenta cambió entre la estimación y el canje), el canje se rechaza ANTES de quemar el premio: nada gastado,
 * nada descontado, y la caja relee el monto nuevo del 409.
 */
describe('H2 · el canje exige el monto que la caja calculó (descuentoEsperado)', () => {
  const tx = prismaMock as any

  beforeEach(() => {
    jest.clearAllMocks()
    prismaMock.$queryRaw.mockResolvedValue([{ id: 'o1' }])
    prismaMock.order.findFirst.mockResolvedValue(ORDEN as any)
    // D1 (hz:bfdfe409:D1): sin cobros registrados ni cobro de la terminal en curso, salvo que la prueba diga otra cosa.
    prismaMock.payment.groupBy.mockResolvedValue([] as never)
    prismaMock.terminalPaymentRequest.findFirst.mockResolvedValue(null)
    prismaMock.stampReward.findFirst.mockResolvedValue(PREMIO_MONTO as any)
    prismaMock.stampReward.updateMany.mockResolvedValue({ count: 1 } as any)
    prismaMock.orderDiscount.create.mockResolvedValue({ id: 'od1' } as any)
    prismaMock.orderDiscount.findMany.mockResolvedValue([])
  })

  it('esperado igual (o a menos de medio centavo) ⇒ canjea', async () => {
    expect((await canjearPremioEnTx(tx, 'v1', 'o1', 'rw1', { ...PANEL, descuentoEsperado: 50 })).discountAmount).toBe(50)
    expect((await canjearPremioEnTx(tx, 'v1', 'o1', 'rw1', { ...PANEL, descuentoEsperado: 50.004 })).discountAmount).toBe(50)
    expect(prismaMock.stampReward.updateMany).toHaveBeenCalledTimes(2)
  })

  it('🔴 esperado distinto ⇒ 409 con el monto nuevo; ni se quema el premio ni se crea el descuento', async () => {
    const error = await canjearPremioEnTx(tx, 'v1', 'o1', 'rw1', { ...PANEL, descuentoEsperado: 80 }).catch(e => e)

    expect(error).toMatchObject({
      statusCode: 409,
      code: 'STAMP_REWARD_AMOUNT_CHANGED',
      message: 'El premio ahora descuenta $50.00: revisa el cobro',
      details: { discount: 50 },
    })
    expect(prismaMock.stampReward.updateMany).not.toHaveBeenCalled()
    expect(prismaMock.orderDiscount.create).not.toHaveBeenCalled()
    expect(recalculateOrderTotals).not.toHaveBeenCalled()
  })

  it('sin esperado, como siempre', async () => {
    expect((await canjearPremioEnTx(tx, 'v1', 'o1', 'rw1', PANEL)).discountAmount).toBe(50)
  })

  it('redeemStampReward pasa el esperado al canje', async () => {
    await expect(redeemStampReward('v1', 'o1', 'rw1', { ...PANEL, descuentoEsperado: 10 })).rejects.toMatchObject({
      code: 'STAMP_REWARD_AMOUNT_CHANGED',
    })
    expect(prismaMock.stampReward.updateMany).not.toHaveBeenCalled()
  })
})

/** Codex código r1 · H1: un premio que nació con un producto ya archivado espera su pieza; nunca regala «lo más caro». */
describe('H1 · el premio de un producto archivado espera su pieza', () => {
  const tx = prismaMock as any

  it('sin la pieza: «Agrega {nombre}…», no se quema y queda pendiente', async () => {
    jest.clearAllMocks()
    prismaMock.$queryRaw.mockResolvedValue([{ id: 'o1' }])
    prismaMock.order.findFirst.mockResolvedValue(ORDEN as any)
    // D1 (hz:bfdfe409:D1): sin cobros registrados ni cobro de la terminal en curso, salvo que la prueba diga otra cosa.
    prismaMock.payment.groupBy.mockResolvedValue([] as never)
    prismaMock.terminalPaymentRequest.findFirst.mockResolvedValue(null)
    prismaMock.orderDiscount.findMany.mockResolvedValue([])
    prismaMock.orderItem.findMany.mockResolvedValue([
      { id: 'oi-pan', productId: 'p-pan', product: { categoryId: 'c' }, unitPrice: 90, quantity: 1, weightQuantity: null, total: 90 },
    ] as any)
    prismaMock.stampReward.findFirst.mockResolvedValue({
      ...PREMIO_MONTO,
      rewardType: 'FREE_PRODUCT',
      rewardValue: null,
      parts: [{ tipo: 'PRODUCTO', productId: 'p-archivado', nombre: 'Café de olla' }],
    } as any)

    await expect(canjearPremioEnTx(tx, 'v1', 'o1', 'rw1', PANEL)).rejects.toMatchObject({
      code: 'STAMP_REWARD_MISSING_PARTS',
      message: 'Agrega Café de olla para usar el premio',
    })
    expect(prismaMock.stampReward.updateMany).not.toHaveBeenCalled()
  })
})

/**
 * Codex código r1 · H6 (hz:ca384958:D2): la vista previa del canje (la del MCP) dice EXACTAMENTE lo que hará el canje: el mismo cálculo
 * con el mismo tope `min(valor, base)` y las mismas guardas, sólo leyendo. Con cualquier guarda: `ok:false` con el texto del canje.
 */
describe('H6 · vistaPreviaDelCanjeEnTx: lo que hará el canje, sólo leyendo', () => {
  const tx = prismaMock as any
  const vista = () => vistaPreviaDelCanjeEnTx(tx, 'v1', 'o1', 'rw1')

  beforeEach(() => {
    jest.clearAllMocks()
    prismaMock.order.findFirst.mockResolvedValue({ ...ORDEN, orderNumber: 'A-1', status: 'CONFIRMED', originSystem: 'AVOQADO' } as any)
    prismaMock.stampReward.findFirst.mockResolvedValue(PREMIO_MONTO as any)
    prismaMock.orderDiscount.findMany.mockResolvedValue([])
    prismaMock.orderItem.findFirst.mockResolvedValue(null) // no es cuenta de tarjetas
  })

  it('🔴 monto fijo de $100 sobre una base de $40 ⇒ dice $40 (el tope del canje)', async () => {
    prismaMock.order.findFirst.mockResolvedValue({ ...ORDEN, subtotal: 40, total: 40, status: 'CONFIRMED', originSystem: 'AVOQADO' } as any)
    prismaMock.stampReward.findFirst.mockResolvedValue({ ...PREMIO_MONTO, rewardValue: 100 } as any)

    await expect(vista()).resolves.toMatchObject({ ok: true, discountAmount: 40, renglonPremiadoId: null })
    // Sólo lee: ni candado, ni quemar, ni descuento, ni recálculo.
    expect(prismaMock.$queryRaw).not.toHaveBeenCalled()
    expect(prismaMock.stampReward.updateMany).not.toHaveBeenCalled()
    expect(prismaMock.orderDiscount.create).not.toHaveBeenCalled()
    expect(recalculateOrderTotals).not.toHaveBeenCalled()
  })

  it('🔴 premio ya canjeado ⇒ ok:false con el texto del canje', async () => {
    prismaMock.stampReward.findFirst.mockResolvedValue({ ...PREMIO_MONTO, status: 'REDEEMED' } as any)
    await expect(vista()).resolves.toEqual({ ok: false, error: 'Este premio ya fue canjeado.' })
  })

  it('🔴 base $0 con porcentaje ⇒ ok:false (el canje no quemaría el premio)', async () => {
    prismaMock.order.findFirst.mockResolvedValue({
      ...ORDEN,
      subtotal: 100,
      discountAmount: 100,
      status: 'CONFIRMED',
      originSystem: 'AVOQADO',
    } as any)
    prismaMock.stampReward.findFirst.mockResolvedValue({ ...PREMIO_MONTO, rewardType: 'PERCENTAGE', rewardValue: 20 } as any)
    await expect(vista()).resolves.toEqual({ ok: false, error: 'Esta cuenta no tiene nada sobre lo que aplicar el premio.' })
  })

  it('vencido, de otro cliente o cuenta pagada ⇒ ok:false con el texto del canje', async () => {
    prismaMock.stampReward.findFirst.mockResolvedValue({ ...PREMIO_MONTO, expiresAt: new Date('2020-01-01') } as any)
    await expect(vista()).resolves.toEqual({ ok: false, error: 'Este premio ya venció.' })

    // El premio se busca con el cliente de la cuenta: el de otro cliente no existe para ella.
    prismaMock.stampReward.findFirst.mockResolvedValue(null)
    await expect(vista()).resolves.toEqual({ ok: false, error: 'Premio no encontrado' })
    expect(prismaMock.stampReward.findFirst.mock.calls.at(-1)![0]!.where).toMatchObject({ id: 'rw1', venueId: 'v1', customerId: 'c1' })

    prismaMock.stampReward.findFirst.mockResolvedValue(PREMIO_MONTO as any)
    prismaMock.order.findFirst.mockResolvedValue({ ...ORDEN, paymentStatus: 'PAID', status: 'CONFIRMED', originSystem: 'AVOQADO' } as any)
    await expect(vista()).resolves.toEqual({ ok: false, error: 'No se puede aplicar un premio a una cuenta ya pagada.' })
  })

  it('producto gratis sin su pieza ⇒ ok:false con «Agrega …»', async () => {
    prismaMock.stampReward.findFirst.mockResolvedValue({
      ...PREMIO_MONTO,
      rewardType: 'FREE_PRODUCT',
      rewardValue: null,
      parts: [{ tipo: 'PRODUCTO', productId: 'p-te', nombre: 'Té' }],
    } as any)
    prismaMock.orderItem.findMany.mockResolvedValue([
      { id: 'oi-pan', productId: 'p-pan', product: { categoryId: 'c' }, unitPrice: 90, quantity: 1, weightQuantity: null, total: 90 },
    ] as any)
    await expect(vista()).resolves.toEqual({ ok: false, error: 'Agrega Té para usar el premio' })
  })
})

/**
 * Codex código r1 · H8 (hz:ca384958:D2): la tienda evalúa TODOS los premios por cobrar con UNA lectura de los premios, de la cuenta y de
 * sus renglones (antes, unas 4 lecturas por premio dentro de la simulación de 800 ms).
 */
describe('H8 · premiosEnLaCuentaEnTx: 25 premios, una sola lectura', () => {
  const ids = Array.from({ length: 25 }, (_, i) => `rw-${i + 1}`)

  beforeEach(() => {
    jest.clearAllMocks()
    prismaMock.order.findFirst.mockResolvedValue({ ...ORDEN, subtotal: 100 } as any)
    prismaMock.orderDiscount.findMany.mockResolvedValue([])
    // Cada premio regala SU producto (p-1 … p-25); la cuenta sólo trae el p-21.
    prismaMock.stampReward.findMany.mockResolvedValue(
      ids.map((id, i) => ({
        id,
        rewardType: 'FREE_PRODUCT',
        rewardValue: null,
        parts: [{ tipo: 'PRODUCTO', productId: `p-${i + 1}`, nombre: `Producto ${i + 1}` }],
      })) as any,
    )
    prismaMock.orderItem.findMany.mockResolvedValue([
      { id: 'oi-21', productId: 'p-21', product: { categoryId: 'c' }, unitPrice: 30, quantity: 1, weightQuantity: null, total: 30 },
    ] as any)
  })

  it('🔴 sólo aplica el 21, y se leen una vez los premios, la cuenta, sus renglones y sus descuentos', async () => {
    const vistos = await premiosEnLaCuentaEnTx(prismaMock as any, 'v1', 'o1', ids)

    const aplican = [...vistos].filter(([, v]) => v.monto > 0).map(([id]) => id)
    expect(aplican).toEqual(['rw-21'])
    expect(vistos.get('rw-21')).toEqual({ monto: 30, renglonId: 'oi-21', faltante: null, ilegible: false })
    expect(vistos.get('rw-1')).toEqual({ monto: 0, renglonId: null, faltante: 'Agrega Producto 1 para usar el premio', ilegible: false })
    expect(prismaMock.stampReward.findMany).toHaveBeenCalledTimes(1)
    expect(prismaMock.order.findFirst).toHaveBeenCalledTimes(1)
    expect(prismaMock.orderItem.findMany).toHaveBeenCalledTimes(1)
    expect(prismaMock.orderDiscount.findMany).toHaveBeenCalledTimes(1)
  })

  it('% o monto fijo con base $0: monto 0 (no aplica), sin leer renglones', async () => {
    prismaMock.order.findFirst.mockResolvedValue({ ...ORDEN, subtotal: 100, discountAmount: 100 } as any)
    prismaMock.stampReward.findMany.mockResolvedValue([
      { id: 'rw-pct', rewardType: 'PERCENTAGE', rewardValue: 20, parts: null },
      { id: 'rw-fijo', rewardType: 'FIXED_AMOUNT', rewardValue: 50, parts: null },
    ] as any)

    const vistos = await premiosEnLaCuentaEnTx(prismaMock as any, 'v1', 'o1', ['rw-pct', 'rw-fijo'])

    expect(vistos.get('rw-pct')).toEqual({ monto: 0, renglonId: null, faltante: null, ilegible: false })
    expect(vistos.get('rw-fijo')).toEqual({ monto: 0, renglonId: null, faltante: null, ilegible: false })
    expect(prismaMock.orderItem.findMany).not.toHaveBeenCalled()
  })
})

/**
 * Ronda 2 de Codex r1 (hz:ca384958:D2): la vista previa tiene las MISMAS guardas que el canje. Un pedido en línea con la tarjeta apartada
 * (sin cobrar) tiene un total fijo: el canje lo rechaza, así que la vista previa del MCP no ofrece confirmar.
 */
describe('Ronda 2 · vistaPreviaDelCanjeEnTx con el dinero del pedido congelado', () => {
  const tx = prismaMock as any

  it('🔴 cuenta de un pedido con tarjeta apartada ⇒ ok:false con el texto del canje, sin leer el premio', async () => {
    jest.clearAllMocks()
    prismaMock.order.findUnique.mockResolvedValue({
      paymentStatus: 'PENDING',
      onlineOrder: { paymentMode: 'CARD_ONLINE', charge: { status: 'AUTHORIZED' } },
    } as any)
    prismaMock.order.findFirst.mockResolvedValue({ ...ORDEN, orderNumber: 'A-1', status: 'CONFIRMED', originSystem: 'AVOQADO' } as any)
    prismaMock.stampReward.findFirst.mockResolvedValue(PREMIO_MONTO as any)

    await expect(vistaPreviaDelCanjeEnTx(tx, 'v1', 'o1', 'rw1')).resolves.toEqual({
      ok: false,
      error: 'Este pedido se pagó con tarjeta en línea por un total fijo; no se puede modificar.',
    })
    expect(prismaMock.stampReward.findFirst).not.toHaveBeenCalled()
  })

  it('un pedido con la tarjeta ya cobrada (o sin pedido en línea) sigue la vista previa normal', async () => {
    jest.clearAllMocks()
    prismaMock.order.findUnique.mockResolvedValue({ paymentStatus: 'PENDING', onlineOrder: null } as any)
    prismaMock.order.findFirst.mockResolvedValue({ ...ORDEN, orderNumber: 'A-1', status: 'CONFIRMED', originSystem: 'AVOQADO' } as any)
    prismaMock.stampReward.findFirst.mockResolvedValue(PREMIO_MONTO as any)
    prismaMock.orderDiscount.findMany.mockResolvedValue([])

    await expect(vistaPreviaDelCanjeEnTx(tx, 'v1', 'o1', 'rw1')).resolves.toMatchObject({ ok: true, discountAmount: 50 })
  })
})

/**
 * Codex código r2 · R6 (hz:ca384958:D2): el MCP enseña «regalará Café: descontará $60» y firma también EL RENGLÓN. Si otra caja quitó ese
 * renglón y quedó otro del mismo precio, el canje (bajo el candado de la cuenta) no regala la otra pieza: rechaza sin escribir nada.
 * Y el texto de cuenta anulada es UNO en las dos rutas: el de `cuentaCancelada.ts`.
 */
describe('R6 · el canje confirma también la pieza que se VIO', () => {
  const tx = prismaMock as any
  const { MENSAJE_CUENTA_CANCELADA } = require('@/services/shared/cuentaCancelada')
  const CAFES = { tipo: 'CATEGORIA', categoryId: 'c-cafes', nombre: 'Cafés', productIds: ['p-cafe', 'p-latte'] }
  const renglon = (id: string, productId: string, precio: number) => ({
    id,
    productId,
    product: { categoryId: 'c-cafes' },
    unitPrice: precio,
    quantity: 1,
    weightQuantity: null,
    total: precio,
    discountAmount: 0,
    isCortesia: false,
    orderPromotionId: null,
    taxAmount: 0,
  })

  beforeEach(() => {
    jest.clearAllMocks()
    prismaMock.$queryRaw.mockResolvedValue([{ id: 'o1' }])
    prismaMock.order.count.mockResolvedValue(0)
    prismaMock.order.findFirst.mockResolvedValue({ ...ORDEN, subtotal: 105, total: 105 } as any)
    prismaMock.stampReward.findFirst.mockResolvedValue({
      ...PREMIO_MONTO,
      rewardType: 'FREE_PRODUCT',
      rewardValue: null,
      rewardLabel: 'Café gratis',
      parts: [CAFES],
    } as any)
    prismaMock.stampReward.updateMany.mockResolvedValue({ count: 1 } as any)
    prismaMock.orderDiscount.create.mockResolvedValue({ id: 'od1' } as any)
    prismaMock.orderDiscount.findMany.mockResolvedValue([])
    // Hoy la pieza es el latte nuevo ($60): el que se VIO (`oi-latte-visto`, también $60) ya no está.
    prismaMock.orderItem.findMany.mockResolvedValue([renglon('oi-cafe', 'p-cafe', 45), renglon('oi-latte-nuevo', 'p-latte', 60)] as any)
  })

  it('🔴 mismo monto, otra pieza ⇒ 409 con el código del cambio; ni se quema el premio ni se crea el descuento', async () => {
    const error = await canjearPremioEnTx(tx, 'v1', 'o1', 'rw1', {
      ...PANEL,
      descuentoEsperado: 60,
      renglonEsperado: 'oi-latte-visto',
    }).catch(e => e)

    expect(error).toMatchObject({
      statusCode: 409,
      code: 'STAMP_REWARD_AMOUNT_CHANGED',
      message: 'El premio ahora cae en otro producto de la cuenta (descuenta $60.00): revisa el cobro',
      details: { discount: 60 },
    })
    expect(prismaMock.stampReward.updateMany).not.toHaveBeenCalled()
    expect(prismaMock.orderDiscount.create).not.toHaveBeenCalled()
    expect(recalculateOrderTotals).not.toHaveBeenCalled()
  })

  it('la misma pieza que se VIO ⇒ canjea', async () => {
    const r = await canjearPremioEnTx(tx, 'v1', 'o1', 'rw1', { ...PANEL, descuentoEsperado: 60, renglonEsperado: 'oi-latte-nuevo' })
    expect(r).toMatchObject({ discountAmount: 60, renglonPremiadoId: 'oi-latte-nuevo' })
  })

  it('sin renglón esperado (caja, panel, confirmación de antes), como siempre', async () => {
    expect((await canjearPremioEnTx(tx, 'v1', 'o1', 'rw1', { ...PANEL, descuentoEsperado: 60 })).renglonPremiadoId).toBe('oi-latte-nuevo')
  })

  it('redeemStampReward pasa el renglón esperado al canje', async () => {
    await expect(redeemStampReward('v1', 'o1', 'rw1', { ...PANEL, renglonEsperado: 'oi-latte-visto' })).rejects.toMatchObject({
      code: 'STAMP_REWARD_AMOUNT_CHANGED',
    })
    expect(prismaMock.stampReward.updateMany).not.toHaveBeenCalled()
  })

  it('🔴 cuenta anulada: la vista previa y el canje dicen el MISMO texto (el de cuentaCancelada.ts)', async () => {
    prismaMock.order.findFirst.mockResolvedValue({ ...ORDEN, orderNumber: 'A-1', status: 'CANCELLED', originSystem: 'AVOQADO' } as any)

    await expect(vistaPreviaDelCanjeEnTx(tx, 'v1', 'o1', 'rw1')).resolves.toEqual({ ok: false, error: MENSAJE_CUENTA_CANCELADA })
    // El canje la rechaza bajo su candado (`bloquearCuentaParaEditar`)…
    prismaMock.order.count.mockResolvedValue(1)
    await expect(canjearPremioEnTx(tx, 'v1', 'o1', 'rw1', PANEL)).rejects.toMatchObject({ message: MENSAJE_CUENTA_CANCELADA })
    // …y su propia revisión de la fila leída dice lo mismo.
    prismaMock.order.count.mockResolvedValue(0)
    await expect(canjearPremioEnTx(tx, 'v1', 'o1', 'rw1', PANEL)).rejects.toMatchObject({ message: MENSAJE_CUENTA_CANCELADA })
    expect(prismaMock.stampReward.updateMany).not.toHaveBeenCalled()
  })
})

/**
 * Codex código r3 · R6b (hz:ca384958:D2): una devolución cancela el premio y una compra lo REACTIVA con el MISMO id
 * (`completarCartilla`), quizá con otra regla del mismo monto. La vista previa del MCP firma la versión del premio (`updatedAt`, la
 * misma que exige el quemado condicional) y el canje la coteja bajo el candado: si cambió, no se aplica y pide otra vista previa.
 */
describe('R6b · el canje confirma también la versión del premio que se VIO', () => {
  const tx = prismaMock as any

  beforeEach(() => {
    jest.clearAllMocks()
    prismaMock.$queryRaw.mockResolvedValue([{ id: 'o1' }])
    prismaMock.order.count.mockResolvedValue(0)
    prismaMock.order.findFirst.mockResolvedValue(ORDEN as any)
    prismaMock.stampReward.findFirst.mockResolvedValue(PREMIO_MONTO as any)
    prismaMock.stampReward.updateMany.mockResolvedValue({ count: 1 } as any)
    prismaMock.orderDiscount.create.mockResolvedValue({ id: 'od1' } as any)
    prismaMock.orderDiscount.findMany.mockResolvedValue([])
  })

  it('🔴 el premio se volvió a ganar (otra versión, mismo id y mismo monto) ⇒ 409; ni se quema ni se descuenta', async () => {
    const error = await canjearPremioEnTx(tx, 'v1', 'o1', 'rw1', {
      ...PANEL,
      descuentoEsperado: 50,
      versionEsperada: new Date('2026-10-21T17:00:00.000Z'),
    }).catch(e => e)

    expect(error).toMatchObject({
      statusCode: 409,
      code: 'STAMP_REWARD_AMOUNT_CHANGED',
      message: 'El premio cambió desde la vista previa: pide la vista previa otra vez.',
    })
    expect(prismaMock.stampReward.updateMany).not.toHaveBeenCalled()
    expect(prismaMock.orderDiscount.create).not.toHaveBeenCalled()
    expect(recalculateOrderTotals).not.toHaveBeenCalled()
  })

  it('una versión ilegible tampoco canjea', async () => {
    await expect(canjearPremioEnTx(tx, 'v1', 'o1', 'rw1', { ...PANEL, versionEsperada: new Date('basura') })).rejects.toMatchObject({
      code: 'STAMP_REWARD_AMOUNT_CHANGED',
    })
    expect(prismaMock.stampReward.updateMany).not.toHaveBeenCalled()
  })

  it('la misma versión que se VIO ⇒ canjea (y el quemado sigue exigiendo esa versión)', async () => {
    const r = await canjearPremioEnTx(tx, 'v1', 'o1', 'rw1', { ...PANEL, versionEsperada: new Date(PREMIO_MONTO.updatedAt.getTime()) })
    expect(r.discountAmount).toBe(50)
    expect(prismaMock.stampReward.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ updatedAt: PREMIO_MONTO.updatedAt }) }),
    )
  })

  it('sin versión esperada (caja, panel, tienda), como siempre', async () => {
    expect((await canjearPremioEnTx(tx, 'v1', 'o1', 'rw1', PANEL)).discountAmount).toBe(50)
  })

  it('redeemStampReward pasa la versión esperada al canje', async () => {
    await expect(
      redeemStampReward('v1', 'o1', 'rw1', { ...PANEL, versionEsperada: new Date('2026-10-21T17:00:00.000Z') }),
    ).rejects.toMatchObject({
      code: 'STAMP_REWARD_AMOUNT_CHANGED',
    })
    expect(prismaMock.stampReward.updateMany).not.toHaveBeenCalled()
  })
})
