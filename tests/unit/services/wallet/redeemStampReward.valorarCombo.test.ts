/**
 * 🔴 DINERO. S3 del rumbo A (hz:ca384958:D3): valorar el combo SIN confirmar nada ni escribir. Dice qué partes faltan y, con ellas, lo
 * que regalaría «Usar sin …» (el importe YA topado por la base, el que el canje exige como `descuentoEsperado`). Y S2d: el canje de la
 * cotización escribe la fila y recalcula, pero NO quema el premio ni escribe su aviso de Wallet.
 */
import {
  canjearPremioEnTx,
  simularCanjeEnTx,
  valorarComboEnTx,
  type OrigenDelCanje,
} from '../../../../src/services/wallet/redeemStampReward.service'
import { prismaMock } from '../../../__helpers__/setup'

const recalcularMock = jest.fn()
jest.mock('@/services/mobile/comp-item.mobile.service', () => ({ recalculateOrderTotals: (...a: unknown[]) => recalcularMock(...a) }))
jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))
jest.mock('@/services/wallet/notifyPassUpdated.service', () => ({ notifyCustomerPassUpdated: jest.fn() }))

const tx = prismaMock as any
const GENERACION = new Date('2026-10-01T12:00:00.000Z')
const ORDEN = { id: 'o1', customerId: 'c1', subtotal: 160, discountAmount: 0, paymentStatus: 'PENDING', paidAmount: 0, status: 'PENDING' }
const GEL = { tipo: 'PRODUCTO', productId: 'p-gel', nombre: 'Gel' }
const LIMONADA = { tipo: 'PRODUCTO', productId: 'p-limonada', nombre: 'Limonada' }
const BEBIDA = { tipo: 'CATEGORIA', categoryId: 'cat-bebidas', nombre: '1 bebida', productIds: ['p-limonada'] }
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
const renglon = (id: string, productId: string, precio: number, categoryId = 'c') => ({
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
})
const GEL_120 = renglon('oi-gel', 'p-gel', 120)
const LIMONADA_40 = renglon('oi-limonada', 'p-limonada', 40)

const caja: OrigenDelCanje = { tipo: 'CAJA', partesAware: true, comboAware: true, replica: false, cobroDelMomento: true }
const valorar = (extra: Record<string, unknown> = {}) =>
  valorarComboEnTx(tx, 'v1', 'o1', 'rw1', { origen: caja, generacionEsperada: GENERACION, ...extra })

const noEscribio = () => {
  expect(prismaMock.stampReward.updateMany).not.toHaveBeenCalled()
  expect(prismaMock.orderDiscount.create).not.toHaveBeenCalled()
  expect(prismaMock.walletPassOutbox.create).not.toHaveBeenCalled()
}

beforeEach(() => {
  jest.clearAllMocks()
  prismaMock.$queryRaw.mockResolvedValue([{ id: 'o1' }])
  prismaMock.order.findFirst.mockResolvedValue(ORDEN as any)
  prismaMock.payment.groupBy.mockResolvedValue([] as never)
  prismaMock.terminalPaymentRequest.findFirst.mockResolvedValue(null)
  prismaMock.stampReward.findFirst.mockResolvedValue(premio([GEL, LIMONADA]) as any)
  prismaMock.orderDiscount.findMany.mockResolvedValue([])
  prismaMock.orderItem.findMany.mockResolvedValue([GEL_120, LIMONADA_40] as any)
  recalcularMock.mockResolvedValue({ id: 'o1', total: 0, subtotal: 160, discountAmount: 160 })
})

describe('S3 · valorar el combo sin confirmar', () => {
  it('combo completo: sin faltantes, el importe y una pieza por parte; no escribe nada', async () => {
    const v = await valorar()

    expect(v.faltantes).toEqual([])
    expect(v.completo).toEqual({
      monto: 160,
      piezas: [
        { parte: 0, renglonId: 'oi-gel', centavos: 12000 },
        { parte: 1, renglonId: 'oi-limonada', centavos: 4000 },
      ],
    })
    expect(v.sinLasFaltantes).toBeNull()
    expect(v.partes.map(p => p.nombre)).toEqual(['Gel', 'Limonada'])
    noEscribio()
  })

  it('falta la Limonada: dice cuál falta y lo que regalaría «Usar sin …», con la forma que manda la caja', async () => {
    prismaMock.orderItem.findMany.mockResolvedValue([GEL_120] as any)
    const v = await valorar()

    expect(v.faltantes).toEqual([1])
    expect(v.completo).toBeNull()
    expect(v.sinLasFaltantes).toEqual({
      sinPartes: [{ productId: 'p-limonada' }],
      monto: 120,
      piezas: [{ parte: 0, renglonId: 'oi-gel', centavos: 12000 }],
    })
    noEscribio()
  })

  it('una parte de categoría que falta viaja como { categoryId }', async () => {
    prismaMock.stampReward.findFirst.mockResolvedValue(premio([GEL, BEBIDA]) as any)
    prismaMock.orderItem.findMany.mockResolvedValue([GEL_120] as any)
    const v = await valorar()
    expect(v.sinLasFaltantes?.sinPartes).toEqual([{ categoryId: 'cat-bebidas' }])
  })

  it('🔴 hallazgo 5: el importe de «Usar sin …» es el TOPADO por la base (pieza $120, base $60 ⇒ $60)', async () => {
    prismaMock.orderItem.findMany.mockResolvedValue([GEL_120] as any)
    // $120 de cuenta con un fijo de cuenta de $60 ya aplicado: la base del canje es $60.
    prismaMock.order.findFirst.mockResolvedValue({ ...ORDEN, subtotal: 120, discountAmount: 60 } as any)
    const v = await valorar()
    expect(v.sinLasFaltantes?.monto).toBe(60)
    // Las piezas siguen diciendo lo que vale cada una; el reparto final lo topa el recálculo.
    expect(v.sinLasFaltantes?.piezas).toEqual([{ parte: 0, renglonId: 'oi-gel', centavos: 12000 }])
  })

  it('el combo completo también sale topado por la base', async () => {
    prismaMock.order.findFirst.mockResolvedValue({ ...ORDEN, discountAmount: 100 } as any)
    expect((await valorar()).completo?.monto).toBe(60)
  })

  it('no hay ninguna pieza: todas faltan y no hay «Usar sin …»', async () => {
    prismaMock.orderItem.findMany.mockResolvedValue([renglon('oi-pan', 'p-pan', 50)] as any)
    const v = await valorar()
    expect(v.faltantes).toEqual([0, 1])
    expect(v.completo).toBeNull()
    expect(v.sinLasFaltantes).toBeNull()
  })

  it('con las mismas guardas que el canje: premio ya canjeado, otra generación', async () => {
    prismaMock.stampReward.findFirst.mockResolvedValue(premio([GEL, LIMONADA], { status: 'REDEEMED' }) as any)
    await expect(valorar()).rejects.toMatchObject({ message: 'Este premio ya fue canjeado.' })
    prismaMock.stampReward.findFirst.mockResolvedValue(premio([GEL, LIMONADA], { createdAt: new Date('2026-11-01T00:00:00Z') }) as any)
    await expect(valorar()).rejects.toMatchObject({ code: 'STAMP_REWARD_CHANGED' })
    noEscribio()
  })

  it('un premio de una parte no se valora como combo (400)', async () => {
    prismaMock.stampReward.findFirst.mockResolvedValue(premio([GEL]) as any)
    await expect(valorar({ generacionEsperada: undefined })).rejects.toMatchObject({ statusCode: 400 })
    noEscribio()
  })
})

describe('S2d · el canje de la cotización no quema el premio', () => {
  const opciones = { origen: caja, generacionEsperada: GENERACION }

  it('🔴 escribe la fila del combo y recalcula, sin tocar la fila del premio ni el aviso de Wallet', async () => {
    const r = await simularCanjeEnTx(tx, 'v1', 'o1', 'rw1', opciones)

    expect(prismaMock.stampReward.updateMany).not.toHaveBeenCalled()
    expect(prismaMock.walletPassOutbox.create).not.toHaveBeenCalled()
    expect(prismaMock.orderDiscount.create).toHaveBeenCalledTimes(1)
    expect(prismaMock.orderDiscount.create.mock.calls[0][0].data).toMatchObject({
      id: r.filaId,
      orderId: 'o1',
      name: 'Premio: Gel y limonada',
    })
    expect(Number(prismaMock.orderDiscount.create.mock.calls[0][0].data.amount)).toBe(160)
    expect(recalcularMock).toHaveBeenCalledTimes(1)
    expect(r).toMatchObject({
      discountAmount: 160,
      piezas: [
        { parte: 0, renglonId: 'oi-gel' },
        { parte: 1, renglonId: 'oi-limonada' },
      ],
    })
    expect(r.filaId).toMatch(/^c[a-z0-9]{24}$/)
  })

  it('con las mismas guardas: importe confirmado distinto ⇒ 409 sin escribir', async () => {
    await expect(simularCanjeEnTx(tx, 'v1', 'o1', 'rw1', { ...opciones, descuentoEsperado: 100 })).rejects.toMatchObject({
      code: 'STAMP_REWARD_AMOUNT_CHANGED',
    })
    noEscribio()
  })

  it('si la cuenta no baja, lanza (la cotización lo cuenta como «no aplica»)', async () => {
    recalcularMock.mockResolvedValue({ id: 'o1', total: 160, subtotal: 160, discountAmount: 0 })
    await expect(simularCanjeEnTx(tx, 'v1', 'o1', 'rw1', opciones)).rejects.toMatchObject({ statusCode: 400 })
  })

  it('regresión: el canje real sí quema el premio y escribe el aviso, con la MISMA fila', async () => {
    prismaMock.stampReward.updateMany.mockResolvedValue({ count: 1 })
    await canjearPremioEnTx(tx, 'v1', 'o1', 'rw1', opciones)

    expect(prismaMock.stampReward.updateMany).toHaveBeenCalledTimes(1)
    expect(prismaMock.walletPassOutbox.create).toHaveBeenCalledTimes(1)
    const fila = prismaMock.orderDiscount.create.mock.calls[0][0].data
    expect(prismaMock.stampReward.updateMany.mock.calls[0][0].data).toMatchObject({ status: 'REDEEMED', orderDiscountId: fila.id })
    expect(Number(fila.amount)).toBe(160)
  })
})
