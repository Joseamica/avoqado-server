/**
 * 🔴 DINERO. S5 (hz:ca384958:D3, «Usar sin …»): la caja puede canjear el combo sin la parte que la clienta deja. Sólo la caja que entiende
 * combos, en un combo y con el importe que la cajera confirmó; regala sólo las partes que quedan y la fila lo dice. Lo que no cuadra
 * no quema el premio.
 */
import {
  avisarPremioCanjeado,
  canjearPremioEnTx,
  refundStampRewardForOrderDiscount,
  type OrigenDelCanje,
} from '../../../../src/services/wallet/redeemStampReward.service'
import { logAction } from '@/services/dashboard/activity-log.service'
import { prismaMock } from '../../../__helpers__/setup'

jest.mock('@/services/mobile/comp-item.mobile.service', () => ({
  recalculateOrderTotals: jest.fn().mockResolvedValue({ id: 'o1', total: 40, subtotal: 160, discountAmount: 120 }),
}))
jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn().mockResolvedValue(undefined) }))
jest.mock('@/services/wallet/notifyPassUpdated.service', () => ({ notifyCustomerPassUpdated: jest.fn().mockResolvedValue(undefined) }))

const tx = prismaMock as any
const GENERACION = new Date('2026-10-01T12:00:00.000Z')
const ORDEN = { id: 'o1', customerId: 'c1', subtotal: 160, discountAmount: 0, paymentStatus: 'PENDING', paidAmount: 0, status: 'PENDING' }
const GEL = { tipo: 'PRODUCTO', productId: 'p-gel', nombre: 'Gel' }
const LIMONADA = { tipo: 'PRODUCTO', productId: 'p-limonada', nombre: 'Limonada' }
const premio = (parts: unknown, extra: Record<string, unknown> = {}) => ({
  id: 'rw1',
  venueId: 'v1',
  customerId: 'c1',
  stampCardId: 'sc1',
  status: 'PENDING',
  rewardType: 'FREE_PRODUCT',
  rewardValue: null,
  rewardLabel: 'Gel y limonada',
  expiresAt: null,
  parts,
  createdAt: GENERACION,
  updatedAt: new Date('2026-10-21T18:00:00.000Z'),
  ...extra,
})
const COMBO = premio([GEL, LIMONADA])
const renglon = (id: string, productId: string, precio: number) => ({
  id,
  productId,
  product: { categoryId: 'c' },
  unitPrice: precio,
  quantity: 1,
  weightQuantity: null,
  total: precio,
  discountAmount: 0,
  isCortesia: false,
  orderPromotionId: null,
  taxAmount: 0,
})
const GEL_Y_LIMONADA = [renglon('oi-gel', 'p-gel', 120), renglon('oi-limonada', 'p-limonada', 40)]
/** S4 del rumbo A: «sin Limonada» sólo vale si la Limonada de verdad falta. */
const SOLO_GEL = [renglon('oi-gel', 'p-gel', 120)]

const caja = (cambios: Partial<Extract<OrigenDelCanje, { tipo: 'CAJA' }>> = {}): OrigenDelCanje => ({
  tipo: 'CAJA',
  partesAware: true,
  comboAware: true,
  replica: false,
  cobroDelMomento: true,
  sinPartes: [{ productId: 'p-limonada' }],
  ...cambios,
})
const sinLimonada = (cambios: Parameters<typeof caja>[0] = {}, extra: Record<string, unknown> = {}) =>
  canjearPremioEnTx(tx, 'v1', 'o1', 'rw1', { origen: caja(cambios), generacionEsperada: GENERACION, descuentoEsperado: 120, ...extra })

const noQuemo = () => {
  expect(prismaMock.stampReward.updateMany).not.toHaveBeenCalled()
  expect(prismaMock.orderDiscount.create).not.toHaveBeenCalled()
}

beforeEach(() => {
  jest.clearAllMocks()
  prismaMock.$queryRaw.mockResolvedValue([{ id: 'o1' }])
  prismaMock.order.findFirst.mockResolvedValue(ORDEN as any)
  prismaMock.payment.groupBy.mockResolvedValue([] as never)
  prismaMock.terminalPaymentRequest.findFirst.mockResolvedValue(null)
  prismaMock.stampReward.findFirst.mockResolvedValue(COMBO as any)
  prismaMock.stampReward.updateMany.mockResolvedValue({ count: 1 } as any)
  prismaMock.orderDiscount.create.mockResolvedValue({ id: 'od1' } as any)
  prismaMock.orderDiscount.findMany.mockResolvedValue([])
  prismaMock.orderItem.findMany.mockResolvedValue(SOLO_GEL as any)
})

describe('S5 · «Usar sin …» en el canje', () => {
  it('Gel + Limonada sin Limonada regala sólo el Gel y quema el premio', async () => {
    const r = await sinLimonada()

    expect(r.discountAmount).toBe(120)
    expect(r.renglonPremiadoId).toBe('oi-gel')
    expect(prismaMock.stampReward.updateMany).toHaveBeenCalledTimes(1)
    const reparto = (prismaMock.orderDiscount.create.mock.calls[0][0] as any).data.reparto
    expect(JSON.stringify(reparto)).toContain('oi-gel')
    expect(JSON.stringify(reparto)).not.toContain('oi-limonada')
  })

  it('la fila se llama «… (sin Limonada)»', async () => {
    await sinLimonada()
    expect((prismaMock.orderDiscount.create.mock.calls[0][0] as any).data.name).toBe('Gel y limonada (sin Limonada)')
  })

  it('🔴 S4: con la Limonada en la cuenta, «sin Limonada» se rechaza con el importe del combo completo y no se quema', async () => {
    // Antes regalaba sólo el Gel aunque la Limonada estuviera: la clienta perdía la parte que sí traía.
    prismaMock.orderItem.findMany.mockResolvedValue(GEL_Y_LIMONADA as any)
    await expect(sinLimonada()).rejects.toMatchObject({
      statusCode: 409,
      code: 'STAMP_REWARD_AMOUNT_CHANGED',
      message: 'El premio ahora descuenta $160.00: revisa el cobro',
      details: { discount: 160 },
    })
    noQuemo()
    expect(prismaMock.walletPassOutbox.create).not.toHaveBeenCalled()
  })

  it('S4: con la misma multiplicidad (falta UNA de dos Limonadas ⇒ sólo «sin 1 Limonada»)', async () => {
    prismaMock.stampReward.findFirst.mockResolvedValue(premio([GEL, LIMONADA, LIMONADA]) as any)
    prismaMock.orderItem.findMany.mockResolvedValue(GEL_Y_LIMONADA as any)
    // Dejar las dos cuando sólo falta una: se rechaza (la que sí está se regalaría de menos).
    await expect(
      sinLimonada({ sinPartes: [{ productId: 'p-limonada' }, { productId: 'p-limonada' }] }, { descuentoEsperado: 120 }),
    ).rejects.toMatchObject({ code: 'STAMP_REWARD_AMOUNT_CHANGED', details: { discount: 160 } })
    noQuemo()
    // Dejar exactamente la que falta: pasa como hoy.
    const r = await sinLimonada({}, { descuentoEsperado: 160 })
    expect(r.discountAmount).toBe(160)
    expect(prismaMock.stampReward.updateMany).toHaveBeenCalledTimes(1)
  })

  it('S4: falta el Pan; dejar de más (Pan y Limonada) se rechaza; dejar otra (Limonada) da el «Agrega Pan» de hoy', async () => {
    prismaMock.stampReward.findFirst.mockResolvedValue(
      premio([GEL, LIMONADA, { tipo: 'PRODUCTO', productId: 'p-pan', nombre: 'Pan' }]) as any,
    )
    prismaMock.orderItem.findMany.mockResolvedValue(GEL_Y_LIMONADA as any)
    await expect(
      sinLimonada({ sinPartes: [{ productId: 'p-pan' }, { productId: 'p-limonada' }] }, { descuentoEsperado: 120 }),
    ).rejects.toMatchObject({ code: 'STAMP_REWARD_AMOUNT_CHANGED', details: { discount: 160 } })
    await expect(sinLimonada({}, { descuentoEsperado: 120 })).rejects.toMatchObject({
      code: 'STAMP_REWARD_MISSING_PARTS',
      message: 'Agrega Pan para usar el premio',
    })
    noQuemo()
  })

  it('sinPartes sin importe confirmado (null) se rechaza sin quemar', async () => {
    await expect(canjearPremioEnTx(tx, 'v1', 'o1', 'rw1', { origen: caja(), generacionEsperada: GENERACION })).rejects.toMatchObject({
      code: 'STAMP_REWARD_SKIP_INVALID',
      message: 'Este premio no se puede usar sin una parte',
    })
    noQuemo()
  })

  it('sinPartes que deja el premio vacío o en un premio de una parte se rechaza sin quemar', async () => {
    await expect(sinLimonada({ sinPartes: [{ productId: 'p-limonada' }, { productId: 'p-gel' }] })).rejects.toMatchObject({
      code: 'STAMP_REWARD_SKIP_INVALID',
    })
    noQuemo()

    prismaMock.stampReward.findFirst.mockResolvedValue(premio([GEL]) as any)
    // Sin la versión de combo (un premio de una parte de siempre): la regla de «Usar sin …» lo rechaza.
    await expect(
      canjearPremioEnTx(tx, 'v1', 'o1', 'rw1', { origen: caja({ sinPartes: [{ productId: 'p-gel' }] }), descuentoEsperado: 120 }),
    ).rejects.toMatchObject({ code: 'STAMP_REWARD_SKIP_INVALID' })
    noQuemo()
  })

  it('sinPartes desde el panel, el MCP, la tienda o una caja sin comboAware se rechaza', async () => {
    // Un premio de una parte (el combo ya lo rechazan por su origen): la regla de «Usar sin …» lo rechaza igual.
    prismaMock.stampReward.findFirst.mockResolvedValue(premio([GEL]) as any)
    const origenes = [{ tipo: 'PANEL' }, { tipo: 'MCP' }, { tipo: 'TIENDA' }, caja({ comboAware: false, sinPartes: undefined })].map(
      o => ({ ...o, sinPartes: [{ productId: 'p-gel' }] }) as unknown as OrigenDelCanje,
    )
    for (const origen of origenes) {
      await expect(canjearPremioEnTx(tx, 'v1', 'o1', 'rw1', { origen, descuentoEsperado: 120 })).rejects.toMatchObject({
        code: 'STAMP_REWARD_SKIP_INVALID',
      })
    }
    noQuemo()
    // El combo desde una caja sin comboAware: «Actualiza la app» (S4), antes que «Usar sin …».
    prismaMock.stampReward.findFirst.mockResolvedValue(COMBO as any)
    await expect(sinLimonada({ comboAware: false })).rejects.toMatchObject({ code: 'STAMP_REWARD_UPDATE_APP' })
    noQuemo()
  })

  it('una forma mala de la caja (INVALIDA) se rechaza sin quemar', async () => {
    await expect(sinLimonada({ sinPartes: 'INVALIDA' })).rejects.toMatchObject({ code: 'STAMP_REWARD_SKIP_INVALID' })
    noQuemo()
  })

  it('un premio que volvió a nacer da STAMP_REWARD_CHANGED sin quemar', async () => {
    // Otra generación (se volvió a ganar con otra regla) …
    prismaMock.stampReward.findFirst.mockResolvedValue(premio([GEL, LIMONADA], { createdAt: new Date('2026-11-01T00:00:00Z') }) as any)
    await expect(sinLimonada()).rejects.toMatchObject({ code: 'STAMP_REWARD_CHANGED' })
    noQuemo()
    // … o la parte que la caja dejó ya no está en el premio.
    prismaMock.stampReward.findFirst.mockResolvedValue(premio([GEL, { ...LIMONADA, productId: 'p-jugo' }]) as any)
    await expect(sinLimonada()).rejects.toMatchObject({ code: 'STAMP_REWARD_CHANGED' })
    noQuemo()
  })

  it('sin la pieza de la parte que queda: el «Agrega …» de hoy y no se quema', async () => {
    prismaMock.orderItem.findMany.mockResolvedValue([renglon('oi-limonada', 'p-limonada', 40)] as any)
    await expect(sinLimonada()).rejects.toMatchObject({ code: 'STAMP_REWARD_MISSING_PARTS', message: 'Agrega Gel para usar el premio' })
    noQuemo()
  })

  it('con otro importe que el confirmado: STAMP_REWARD_AMOUNT_CHANGED y no se quema', async () => {
    await expect(sinLimonada({}, { descuentoEsperado: 160 })).rejects.toMatchObject({ code: 'STAMP_REWARD_AMOUNT_CHANGED' })
    noQuemo()
  })

  it('🔴 Codex rumbo A código r3 #4: cobrado por fuera (`sinRevisarFaltantes`), otro importe que el confirmado no tumba el premio', async () => {
    // El dinero ya entró: la venta nace CON el premio, por lo que vale hoy (la diferencia queda como saldo de esa venta).
    const r = await sinLimonada({}, { descuentoEsperado: 160, sinRevisarFaltantes: true })
    expect(r.discountAmount).toBe(120)
    expect(prismaMock.stampReward.updateMany).toHaveBeenCalledTimes(1)
  })

  it('el combo completo (sin sinPartes) regala las dos partes como en S4', async () => {
    prismaMock.orderItem.findMany.mockResolvedValue(GEL_Y_LIMONADA as any)
    const r = await canjearPremioEnTx(tx, 'v1', 'o1', 'rw1', {
      origen: caja({ sinPartes: undefined }),
      generacionEsperada: GENERACION,
    })
    expect(r.discountAmount).toBe(160)
    expect((prismaMock.orderDiscount.create.mock.calls[0][0] as any).data.name).toBe('Gel y limonada')
  })

  it('la bitácora del canje lleva las partes que se dejaron (sólo si hay)', () => {
    avisarPremioCanjeado('v1', 'o1', 'rw1', COMBO as any, 120, 's1', [{ productId: 'p-limonada' }])
    expect((logAction as jest.Mock).mock.calls[0][0].data).toMatchObject({ partesSinUsar: [{ productId: 'p-limonada' }] })
    avisarPremioCanjeado('v1', 'o1', 'rw1', COMBO as any, 160, 's1')
    expect((logAction as jest.Mock).mock.calls[1][0].data).not.toHaveProperty('partesSinUsar')
  })

  it('cancelar la venta regresa el premio con TODAS sus partes', async () => {
    prismaMock.stampReward.findFirst.mockResolvedValue({
      id: 'rw1',
      customerId: 'c1',
      rewardLabel: 'Gel y limonada',
      stampCardId: 'sc1',
    } as any)
    prismaMock.stampCard.findUnique.mockResolvedValue({ id: 'sc1', stampsEarned: 5, stampsRequired: 5 } as any)
    prismaMock.stampReward.update.mockResolvedValue({} as any)

    await refundStampRewardForOrderDiscount(tx, 'v1', { id: 'od1' })

    const data = (prismaMock.stampReward.update.mock.calls[0][0] as any).data
    expect(data).toEqual({ status: 'PENDING', redeemedAt: null, orderDiscountId: null })
    // Nunca toca las partes: «Usar sin …» no las cambió, así que el premio vuelve completo.
    expect(data).not.toHaveProperty('parts')
  })
})
