/**
 * 🔴 DINERO. S4 (hz:ca384958:D3): un premio combo (más de una parte) sólo se canjea en la CAJA que lo declara, con red, al crear la
 * venta con un método inmediato y con la generación que escaneó, o en la tienda en línea (hz:8095744c:D14), siempre completo. Panel y MCP
 * no lo canjean. Un premio de UNA parte sigue exactamente como hoy en todos lados.
 */
import {
  canjearPremioEnTx,
  premiosEnLaCuentaEnTx,
  redeemStampReward,
  vistaPreviaDelCanje,
  type OrigenDelCanje,
} from '../../../../src/services/wallet/redeemStampReward.service'
import { prismaMock } from '../../../__helpers__/setup'

jest.mock('@/services/mobile/comp-item.mobile.service', () => ({
  recalculateOrderTotals: jest.fn().mockResolvedValue({ id: 'o1', total: 60, discountAmount: 135 }),
}))
jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn().mockResolvedValue(undefined) }))

const tx = prismaMock as any
const GENERACION = new Date('2026-10-01T12:00:00.000Z')
const ORDEN = {
  id: 'o1',
  venueId: 'v1',
  customerId: 'c1',
  total: 195,
  subtotal: 195,
  discountAmount: 0,
  paymentStatus: 'PENDING',
  paidAmount: 0,
}
const CAFE = { tipo: 'PRODUCTO', productId: 'p-cafe', nombre: 'Café' }
const PAN = { tipo: 'PRODUCTO', productId: 'p-pan', nombre: 'Pan' }
const premio = (parts: unknown, extra: Record<string, unknown> = {}) => ({
  id: 'rw1',
  venueId: 'v1',
  customerId: 'c1',
  status: 'PENDING',
  rewardType: 'FREE_PRODUCT',
  rewardValue: null,
  rewardProductId: null,
  rewardLabel: 'Premio de la cartilla',
  expiresAt: null,
  parts,
  createdAt: GENERACION,
  updatedAt: new Date('2026-10-21T18:00:00.000Z'),
  ...extra,
})
const COMBO = premio([PAN, CAFE])
const UNA_PARTE = premio([CAFE])
const renglon = (id: string, productId: string, categoryId: string, precio: number) => ({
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
const RENGLONES = [
  renglon('oi-pan', 'p-pan', 'c-panes', 90),
  renglon('oi-cafe', 'p-cafe', 'c-cafes', 45),
  renglon('oi-latte', 'p-latte', 'c-cafes', 60),
]

const caja = (cambios: Partial<Extract<OrigenDelCanje, { tipo: 'CAJA' }>> = {}): OrigenDelCanje => ({
  tipo: 'CAJA',
  partesAware: true,
  comboAware: true,
  replica: false,
  cobroDelMomento: true,
  ...cambios,
})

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
  prismaMock.orderItem.findMany.mockResolvedValue(RENGLONES as any)
})

describe('S4 · el combo sólo se canjea al cobrar', () => {
  it('combo en una venta con PAY_LATER, sin método o con un método desconocido: STAMP_REWARD_ONLY_AT_CHECKOUT y el premio sigue PENDING', async () => {
    const error = await canjearPremioEnTx(tx, 'v1', 'o1', 'rw1', {
      origen: caja({ cobroDelMomento: false }),
      generacionEsperada: GENERACION,
    }).catch(e => e)

    expect(error).toMatchObject({ statusCode: 400, code: 'STAMP_REWARD_ONLY_AT_CHECKOUT' })
    noQuemo()
  })

  it('con CASH o CARD lo canjea', async () => {
    const r = await canjearPremioEnTx(tx, 'v1', 'o1', 'rw1', { origen: caja(), generacionEsperada: GENERACION })

    expect(r.discountAmount).toBe(135)
    expect(prismaMock.stampReward.updateMany).toHaveBeenCalledTimes(1)
  })

  it('la réplica de la cola con un combo no lo canjea (STAMP_REWARD_NEEDS_NETWORK), aun con comboAware', async () => {
    await expect(
      canjearPremioEnTx(tx, 'v1', 'o1', 'rw1', { origen: caja({ replica: true }), generacionEsperada: GENERACION }),
    ).rejects.toMatchObject({ code: 'STAMP_REWARD_NEEDS_NETWORK', message: 'El premio necesita internet: quítalo o cóbralo con red' })
    noQuemo()
  })

  it('la réplica con un premio de una parte sigue como hoy (regresión)', async () => {
    prismaMock.stampReward.findFirst.mockResolvedValue(UNA_PARTE as any)
    const r = await canjearPremioEnTx(tx, 'v1', 'o1', 'rw1', { origen: caja({ replica: true, comboAware: false }) })
    expect(r.discountAmount).toBe(45)
  })
})

describe('S4 · la generación del premio', () => {
  it('combo sin stampRewardVersion: STAMP_REWARD_CHANGED', async () => {
    await expect(canjearPremioEnTx(tx, 'v1', 'o1', 'rw1', { origen: caja() })).rejects.toMatchObject({
      statusCode: 409,
      code: 'STAMP_REWARD_CHANGED',
      message: 'El premio cambió: vuelve a leer la tarjeta',
    })
    noQuemo()
  })

  it('con stampRewardVersion de un combo y el premio que hoy es de una parte (reactivado con otra regla): STAMP_REWARD_CHANGED, no se canjea como premio simple', async () => {
    prismaMock.stampReward.findFirst.mockResolvedValue(UNA_PARTE as any)
    await expect(canjearPremioEnTx(tx, 'v1', 'o1', 'rw1', { origen: caja(), generacionEsperada: GENERACION })).rejects.toMatchObject({
      code: 'STAMP_REWARD_CHANGED',
    })
    noQuemo()
  })

  it('un premio de una parte sin stampRewardVersion sigue su canje de hoy (regresión)', async () => {
    prismaMock.stampReward.findFirst.mockResolvedValue(UNA_PARTE as any)
    expect((await canjearPremioEnTx(tx, 'v1', 'o1', 'rw1', { origen: caja({ comboAware: false }) })).discountAmount).toBe(45)
  })

  it('una versión distinta da STAMP_REWARD_CHANGED sin quemar', async () => {
    await expect(
      canjearPremioEnTx(tx, 'v1', 'o1', 'rw1', { origen: caja(), generacionEsperada: new Date('2026-09-30T00:00:00.000Z') }),
    ).rejects.toMatchObject({ code: 'STAMP_REWARD_CHANGED' })
    await expect(
      canjearPremioEnTx(tx, 'v1', 'o1', 'rw1', { origen: caja(), generacionEsperada: new Date('basura') }),
    ).rejects.toMatchObject({
      code: 'STAMP_REWARD_CHANGED',
    })
    noQuemo()
  })

  it('un premio canjeado y devuelto al cancelar la venta conserva su createdAt y su versión sigue valiendo', async () => {
    // La devolución lo regresa a PENDING (otro `updatedAt`) sin tocar `createdAt`.
    prismaMock.stampReward.findFirst.mockResolvedValue({ ...COMBO, updatedAt: new Date('2026-10-22T10:00:00.000Z') } as any)
    expect((await canjearPremioEnTx(tx, 'v1', 'o1', 'rw1', { origen: caja(), generacionEsperada: GENERACION })).discountAmount).toBe(135)
  })

  it('un premio cancelado y reactivado con la versión vieja: STAMP_REWARD_CHANGED', async () => {
    // `completarCartilla` lo reactiva con el mismo id y `createdAt` nuevo.
    prismaMock.stampReward.findFirst.mockResolvedValue({ ...COMBO, createdAt: new Date('2026-10-23T09:00:00.000Z') } as any)
    await expect(canjearPremioEnTx(tx, 'v1', 'o1', 'rw1', { origen: caja(), generacionEsperada: GENERACION })).rejects.toMatchObject({
      code: 'STAMP_REWARD_CHANGED',
    })
    noQuemo()
  })

  it('el MCP sigue comparando updatedAt en un premio de una parte (regresión)', async () => {
    prismaMock.stampReward.findFirst.mockResolvedValue(UNA_PARTE as any)
    await expect(
      canjearPremioEnTx(tx, 'v1', 'o1', 'rw1', { origen: { tipo: 'MCP' }, versionEsperada: new Date('2026-10-21T17:00:00.000Z') }),
    ).rejects.toMatchObject({ code: 'STAMP_REWARD_AMOUNT_CHANGED' })
    const r = await canjearPremioEnTx(tx, 'v1', 'o1', 'rw1', { origen: { tipo: 'MCP' }, versionEsperada: UNA_PARTE.updatedAt })
    expect(r.discountAmount).toBe(45)
  })
})

describe('S4 · la caja que no declara combos', () => {
  it('una caja sin comboAware no canjea un combo y el premio sigue PENDING', async () => {
    await expect(
      canjearPremioEnTx(tx, 'v1', 'o1', 'rw1', { origen: caja({ comboAware: false }), generacionEsperada: GENERACION }),
    ).rejects.toMatchObject({ statusCode: 400, code: 'STAMP_REWARD_UPDATE_APP', message: 'Actualiza la app para canjear este premio' })
    noQuemo()
  })

  it('comboAware sin partesAware tampoco', async () => {
    await expect(
      canjearPremioEnTx(tx, 'v1', 'o1', 'rw1', { origen: caja({ partesAware: false }), generacionEsperada: GENERACION }),
    ).rejects.toMatchObject({ code: 'STAMP_REWARD_UPDATE_APP' })
    noQuemo()
  })

  it('una caja sin partesAware sigue regalando lo más caro en un premio de UNA parte (regresión fase 1)', async () => {
    prismaMock.stampReward.findFirst.mockResolvedValue(UNA_PARTE as any)
    const r = await canjearPremioEnTx(tx, 'v1', 'o1', 'rw1', { origen: caja({ partesAware: false, comboAware: false }) })
    expect(r.discountAmount).toBe(90)
    expect(r.renglonPremiadoId).toBe('oi-pan')
  })
})

describe('S4 · panel, MCP y tienda', () => {
  it.each([['PANEL'], ['MCP']] as const)('%s no canjea un combo: STAMP_REWARD_ONLY_AT_CHECKOUT y el premio sigue PENDING', async tipo => {
    await expect(canjearPremioEnTx(tx, 'v1', 'o1', 'rw1', { origen: { tipo } })).rejects.toMatchObject({
      statusCode: 400,
      code: 'STAMP_REWARD_ONLY_AT_CHECKOUT',
      message: 'Este premio se canjea en la caja al cobrar',
    })
    noQuemo()
  })

  it('hz:8095744c:D14 · la tienda canjea el combo completo: UNA fila dirigida a sus dos renglones, y el Latte no se toca', async () => {
    const r = await canjearPremioEnTx(tx, 'v1', 'o1', 'rw1', { origen: { tipo: 'TIENDA' } })
    expect(r.discountAmount).toBe(135)
    expect(prismaMock.stampReward.updateMany).toHaveBeenCalledTimes(1)
    expect(prismaMock.orderDiscount.create).toHaveBeenCalledTimes(1)
    const fila = prismaMock.orderDiscount.create.mock.calls[0][0]!.data as any
    expect(fila.reparto).toMatchObject({ alcance: 'DIRIGIDO', regalo: true, renglones: { 'oi-pan': 9000, 'oi-cafe': 4500 } })
  })

  it('hz:8095744c:D14 · en la tienda, si falta una parte no se canjea ni se quema: dice qué agregar', async () => {
    prismaMock.orderItem.findMany.mockResolvedValue(RENGLONES.filter(r => r.id !== 'oi-pan') as any)
    await expect(canjearPremioEnTx(tx, 'v1', 'o1', 'rw1', { origen: { tipo: 'TIENDA' } })).rejects.toMatchObject({
      code: 'STAMP_REWARD_MISSING_PARTS',
      message: 'Agrega Pan para usar el premio',
    })
    noQuemo()
  })

  it('hz:8095744c:D14 · un combo ilegible tampoco se canjea en la tienda (falla cerrado)', async () => {
    prismaMock.stampReward.findFirst.mockResolvedValue(premio([PAN, { tipo: 'RARO' }]) as any)
    await expect(canjearPremioEnTx(tx, 'v1', 'o1', 'rw1', { origen: { tipo: 'TIENDA' } })).rejects.toMatchObject({
      code: 'STAMP_REWARD_PARTS_UNREADABLE',
    })
    noQuemo()
  })

  it('panel y MCP siguen canjeando un premio de una parte sobre una cuenta pendiente (regresión)', async () => {
    prismaMock.stampReward.findFirst.mockResolvedValue(UNA_PARTE as any)
    expect((await redeemStampReward('v1', 'o1', 'rw1', { origen: { tipo: 'PANEL' }, staffId: 's1' })).discountAmount).toBe(45)
    expect((await redeemStampReward('v1', 'o1', 'rw1', { origen: { tipo: 'MCP' } })).discountAmount).toBe(45)
  })

  it('redeemStampReward desde el panel con un combo: 400 y nada quemado', async () => {
    await expect(redeemStampReward('v1', 'o1', 'rw1', { origen: { tipo: 'PANEL' } })).rejects.toMatchObject({
      code: 'STAMP_REWARD_ONLY_AT_CHECKOUT',
    })
    noQuemo()
  })

  it('redeemStampReward pasa el origen y la generación al canje', async () => {
    const r = await redeemStampReward('v1', 'o1', 'rw1', { origen: caja(), generacionEsperada: GENERACION })
    expect(r.discountAmount).toBe(135)
  })

  it('la vista previa del MCP no ofrece un combo, pero enseña sus partes con nombre (S6)', async () => {
    prismaMock.order.findFirst.mockResolvedValue({ ...ORDEN, orderNumber: 'A-1', originSystem: 'AVOQADO', status: 'PENDING' } as any)
    const r = await vistaPreviaDelCanje('v1', 'o1', 'rw1')
    expect(r).toEqual({ ok: false, error: 'Este premio se canjea en la caja al cobrar', partes: ['Pan', 'Café'] })
    noQuemo()
  })

  it('S6: un combo ilegible tampoco se ofrece, y sin partes (falla cerrado)', async () => {
    prismaMock.order.findFirst.mockResolvedValue({ ...ORDEN, orderNumber: 'A-1', originSystem: 'AVOQADO', status: 'PENDING' } as any)
    prismaMock.stampReward.findFirst.mockResolvedValue(premio([PAN, { tipo: 'RARO' }]) as any)
    const r = await vistaPreviaDelCanje('v1', 'o1', 'rw1')
    expect(r).toEqual({ ok: false, error: 'Este premio se canjea en la caja al cobrar' })
  })

  it('hz:8095744c:D14 · la cotización (premiosEnLaCuentaEnTx) valora un combo sin decir UN renglón, y no rompe con parts = null de JSON', async () => {
    prismaMock.stampReward.findMany.mockResolvedValue([
      { id: 'rw-combo', rewardType: 'FREE_PRODUCT', rewardValue: null, parts: [PAN, CAFE] },
      { id: 'rw-cafe', rewardType: 'FREE_PRODUCT', rewardValue: null, parts: [CAFE] },
      { id: 'rw-monto', rewardType: 'FIXED_AMOUNT', rewardValue: 20, parts: null },
    ] as any)

    const vistos = await premiosEnLaCuentaEnTx(tx, 'v1', 'o1', ['rw-combo', 'rw-cafe', 'rw-monto'])

    expect(vistos.get('rw-combo')).toEqual({ monto: 135, renglonId: null, faltante: null, ilegible: false })
    expect(vistos.get('rw-cafe')).toMatchObject({ monto: 45, renglonId: 'oi-cafe' })
    expect(vistos.get('rw-monto')).toMatchObject({ monto: 20 })
  })

  it('hz:8095744c:D14 · la cotización de un combo al que le falta una parte dice cuál', async () => {
    prismaMock.orderItem.findMany.mockResolvedValue(RENGLONES.filter(r => r.id !== 'oi-pan') as any)
    prismaMock.stampReward.findMany.mockResolvedValue([
      { id: 'rw-combo', rewardType: 'FREE_PRODUCT', rewardValue: null, parts: [PAN, CAFE] },
    ] as any)
    const vistos = await premiosEnLaCuentaEnTx(tx, 'v1', 'o1', ['rw-combo'])
    expect(vistos.get('rw-combo')).toEqual({ monto: 0, renglonId: null, faltante: 'Agrega Pan para usar el premio', ilegible: false })
  })
})
