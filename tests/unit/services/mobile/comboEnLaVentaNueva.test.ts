/**
 * 🔴 DINERO. S4 (hz:ca384958:D3): el combo de una venta NUEVA se canjea dentro de la transacción que la crea (nunca después del
 * commit), con el método del momento, en la caja que lo declara, y con efectivo que alcance. Un premio de UNA parte sigue su canje de
 * hoy, después del commit.
 */
const canjearPremioMock = jest.fn()
const redeemMock = jest.fn()
jest.mock('@/services/wallet/redeemStampReward.service', () => ({
  ...jest.requireActual('@/services/wallet/redeemStampReward.service'),
  canjearPremioEnTx: (...a: unknown[]) => canjearPremioMock(...a),
  redeemStampReward: (...a: unknown[]) => redeemMock(...a),
}))
jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn().mockResolvedValue(undefined) }))

import { BadRequestError, ConflictError } from '@/errors/AppError'
import {
  canjearPremioDeLaVentaNuevaEnTx,
  ensureStampRewardOnExistingOrder,
  faltaEfectivoDelCombo,
  generacionDelPremio,
  origenDeLaCaja,
  origenDelReintento,
  type CreateOrderInput,
} from '@/services/mobile/order.mobile.service'
import { prismaMock } from '../../../__helpers__/setup'

const tx = prismaMock as any
const GENERACION = '2026-10-01T12:00:00.000Z'
const COMBO = {
  parts: [
    { tipo: 'PRODUCTO', productId: 'p-pan' },
    { tipo: 'PRODUCTO', productId: 'p-cafe' },
  ],
}
const UNA_PARTE = { parts: [{ tipo: 'PRODUCTO', productId: 'p-cafe' }] }
const VENTA = { cambiosDePrecio: [], renglonesDistintos: [], descuentosDeRenglon: [] } as any
const premio = { id: 'rw1', rewardLabel: 'Pan y café' }

const entrada = (extra: Partial<CreateOrderInput> = {}): CreateOrderInput =>
  ({
    items: [{ productId: 'p-pan', quantity: 1 }],
    stampRewardId: 'rw1',
    stampRewardPartsAware: true,
    stampRewardComboAware: true,
    stampRewardVersion: GENERACION,
    metodoDePago: 'CARD',
    ...extra,
  }) as CreateOrderInput

/** El saldo que lee la transacción: antes y después del canje. */
const saldos = (...pesos: number[]) => {
  for (const p of pesos)
    prismaMock.order.findUnique.mockResolvedValueOnce({
      subtotal: p,
      discountAmount: 0,
      serviceChargeAmount: 0,
      contratoDePrecio: null,
      taxAmount: 0,
      status: 'PENDING',
    } as any)
}

beforeEach(() => {
  jest.clearAllMocks()
  prismaMock.$queryRaw.mockResolvedValue([{ id: 'o1' }])
  prismaMock.$executeRawUnsafe.mockResolvedValue(0 as never)
  prismaMock.stampReward.findFirst.mockResolvedValue(COMBO as any)
  canjearPremioMock.mockResolvedValue({ reward: premio, discountAmount: 135, renglonPremiadoId: 'oi-pan' })
  // S5: la venta con combo guarda su petición y lee lo que falta cobrar ($60 por omisión, después de los `saldos` de cada prueba).
  prismaMock.order.updateMany.mockResolvedValue({ count: 1 } as any)
  prismaMock.order.findUnique.mockResolvedValue({
    subtotal: 60,
    discountAmount: 0,
    serviceChargeAmount: 0,
    contratoDePrecio: null,
    taxAmount: 0,
    status: 'PENDING',
  } as any)
})

const savepoints = () => prismaMock.$executeRawUnsafe.mock.calls.map((c: unknown[]) => c[0])

describe('S4 · el combo se canjea en la transacción que crea la venta', () => {
  it('crear venta con un combo (sin el total de D7) lo canjea antes del commit, bajo un savepoint', async () => {
    const r = await canjearPremioDeLaVentaNuevaEnTx(tx, 'v1', 'o1', null, entrada(), VENTA)

    // S5: y con lo que falta cobrar, leído en la misma transacción.
    expect(r).toEqual({ revisado: { reward: premio, discountAmount: 135 }, revisadoSinTotal: true, amountDueCents: 6000 })
    expect(canjearPremioMock).toHaveBeenCalledWith(tx, 'v1', 'o1', 'rw1', {
      origen: { tipo: 'CAJA', partesAware: true, comboAware: true, replica: false, cobroDelMomento: true },
      generacionEsperada: new Date(GENERACION),
    })
    expect(savepoints()).toEqual(['SAVEPOINT canje_del_combo', 'RELEASE SAVEPOINT canje_del_combo'])
  })

  it('si el canje del combo lanza (sin total), la venta nace SIN el combo y con el porqué', async () => {
    canjearPremioMock.mockRejectedValue(new BadRequestError('Actualiza la app para canjear este premio', 'STAMP_REWARD_UPDATE_APP'))

    const r = await canjearPremioDeLaVentaNuevaEnTx(tx, 'v1', 'o1', null, entrada({ stampRewardComboAware: false }), VENTA)

    expect(r).toEqual({
      comboRechazado: {
        applied: false,
        reason: 'Actualiza la app para canjear este premio',
        code: 'STAMP_REWARD_UPDATE_APP',
        amountDueCents: 6000,
      },
    })
    expect(savepoints()).toEqual([
      'SAVEPOINT canje_del_combo',
      'ROLLBACK TO SAVEPOINT canje_del_combo',
      'RELEASE SAVEPOINT canje_del_combo',
    ])
  })

  it('un error 5xx del canje no se traga: tumba la transacción entera', async () => {
    canjearPremioMock.mockRejectedValue(new Error('se cayó la base'))
    await expect(canjearPremioDeLaVentaNuevaEnTx(tx, 'v1', 'o1', null, entrada(), VENTA)).rejects.toThrow('se cayó la base')
    expect(savepoints()).not.toContain('ROLLBACK TO SAVEPOINT canje_del_combo')
  })

  it('con D7, el combo va por la revisión del total: un «no» del canje es 409 ORDER_TOTAL_CHANGED y no queda venta', async () => {
    saldos(195)
    canjearPremioMock.mockRejectedValue(new ConflictError('El premio cambió: vuelve a leer la tarjeta', 'STAMP_REWARD_CHANGED'))
    const revision = { rewardId: 'rw1', esperadoCents: 6000 }

    await expect(canjearPremioDeLaVentaNuevaEnTx(tx, 'v1', 'o1', revision, entrada(), VENTA)).rejects.toMatchObject({
      statusCode: 409,
      code: 'ORDER_TOTAL_CHANGED',
    })
    expect(savepoints()).toEqual([])
  })

  it('con D7, un total que empata pero con otro descuento del premio que el confirmado: no gasta (el canje recibe el esperado)', async () => {
    saldos(195, 60)
    const revision = { rewardId: 'rw1', esperadoCents: 6000 }

    const r = await canjearPremioDeLaVentaNuevaEnTx(tx, 'v1', 'o1', revision, entrada({ stampRewardExpectedDiscount: 13500 }), VENTA)

    expect(r).toEqual({ revisado: { reward: premio, discountAmount: 135 }, amountDueCents: 6000 })
    expect(canjearPremioMock.mock.calls[0][4]).toMatchObject({ descuentoEsperado: 135 })
  })

  it('un premio de una parte sin el total ni versión conserva el canje de hoy (después del commit)', async () => {
    prismaMock.stampReward.findFirst.mockResolvedValue(UNA_PARTE as any)
    const r = await canjearPremioDeLaVentaNuevaEnTx(tx, 'v1', 'o1', null, entrada({ stampRewardVersion: undefined }), VENTA)
    expect(r).toBeNull()
    expect(canjearPremioMock).not.toHaveBeenCalled()
  })

  it('la réplica de la cola con un combo va por el savepoint aunque traiga el total (D7 no la frena)', async () => {
    canjearPremioMock.mockRejectedValue(
      new BadRequestError('El premio necesita internet: quítalo o cóbralo con red', 'STAMP_REWARD_NEEDS_NETWORK'),
    )
    const revision = { rewardId: 'rw1', esperadoCents: 6000 }

    const r = await canjearPremioDeLaVentaNuevaEnTx(tx, 'v1', 'o1', revision, entrada({ isOfflineReplay: true }), VENTA)

    expect(r).toMatchObject({ comboRechazado: { applied: false, code: 'STAMP_REWARD_NEEDS_NETWORK' } })
    expect(canjearPremioMock.mock.calls[0][4].origen).toMatchObject({ replica: true })
  })
})

describe('S4 · efectivo del combo', () => {
  it('combo en efectivo con stampRewardCash que no cubre: 409 STAMP_COMBO_CASH_SHORT (la transacción se deshace entera)', async () => {
    saldos(50)
    const input = entrada({ metodoDePago: 'CASH', stampRewardCash: { receivedCents: 4999, tipCents: 0, roundingMode: 'OFF' } })

    await expect(canjearPremioDeLaVentaNuevaEnTx(tx, 'v1', 'o1', null, input, VENTA)).rejects.toMatchObject({
      statusCode: 409,
      code: 'STAMP_COMBO_CASH_SHORT',
      message: 'Faltó efectivo. No se cobró y el premio sigue en el carrito: cobra otra vez.',
      details: { amountDueCents: 5000 },
    })
  })

  it('🔴 dirección A: cobrado por fuera (`stampRewardPaidOutside`), la venta nace aunque lo declarado no cubra: el dinero ya entró', async () => {
    saldos(50)
    const cash = { receivedCents: 4999, tipCents: 0, roundingMode: 'OFF' as const }
    const input = entrada({ metodoDePago: 'CASH', stampRewardPaidOutside: true, stampRewardCash: cash })
    await expect(canjearPremioDeLaVentaNuevaEnTx(tx, 'v1', 'o1', null, input, VENTA)).resolves.toMatchObject({ revisadoSinTotal: true })

    // La marca sólo vale en línea: la réplica de la cola sigue con su revisión.
    saldos(50)
    const replica = entrada({ metodoDePago: 'CASH', stampRewardPaidOutside: true, stampRewardCash: cash, isOfflineReplay: true })
    await expect(canjearPremioDeLaVentaNuevaEnTx(tx, 'v1', 'o1', null, replica, VENTA)).rejects.toMatchObject({
      code: 'STAMP_COMBO_CASH_SHORT',
    })
  })

  it('🔴 Codex rumbo A código r3 #6: con el total de D7, la marca por fuera NO apaga el efectivo (sólo vale sin el total)', async () => {
    saldos(195, 60, 60)
    const revision = { rewardId: 'rw1', esperadoCents: 6000 }
    const cash = { receivedCents: 5999, tipCents: 0, roundingMode: 'OFF' as const }
    const input = entrada({ metodoDePago: 'CASH', stampRewardPaidOutside: true, stampRewardCash: cash })
    await expect(canjearPremioDeLaVentaNuevaEnTx(tx, 'v1', 'o1', revision, input, VENTA)).rejects.toMatchObject({
      statusCode: 409,
      code: 'STAMP_COMBO_CASH_SHORT',
    })
  })

  it('con lo justo, la venta nace', async () => {
    saldos(50)
    const input = entrada({ metodoDePago: 'CASH', stampRewardCash: { receivedCents: 5000, tipCents: 0, roundingMode: 'OFF' } })
    await expect(canjearPremioDeLaVentaNuevaEnTx(tx, 'v1', 'o1', null, input, VENTA)).resolves.toMatchObject({ revisadoSinTotal: true })
  })

  it('con tarjeta, stampRewardCash no cuenta', async () => {
    const input = entrada({ metodoDePago: 'CARD', stampRewardCash: { receivedCents: 0, tipCents: 0, roundingMode: 'OFF' } })
    await expect(canjearPremioDeLaVentaNuevaEnTx(tx, 'v1', 'o1', null, input, VENTA)).resolves.toMatchObject({ revisadoSinTotal: true })
    // Con tarjeta no se lee el saldo para el efectivo: la única lectura es la de la petición guardada (S5).
    expect(prismaMock.order.findUnique).toHaveBeenCalledTimes(1)
  })

  it('combo en efectivo sin stampRewardCash: la caja cuenta como sin comboAware (STAMP_REWARD_UPDATE_APP)', () => {
    expect(origenDeLaCaja({ ...entrada({ metodoDePago: 'CASH' }) }, true)).toMatchObject({ comboAware: false })
    expect(
      origenDeLaCaja({ ...entrada({ metodoDePago: 'CASH', stampRewardCash: { receivedCents: 1, tipCents: 0 } }) }, true),
    ).toMatchObject({ comboAware: true })
  })

  it.each([
    // [debe, recibido, propina, modo, falta]
    ['$49.99 recibidos, T = $50.00 y modo apagado', 5000, 4999, 0, 'OFF', true],
    ['«hacia arriba», T = $100.20 y $100.20 recibidos', 10020, 10020, 0, 'UP', false],
    ['«hacia arriba», T = $100.20 y $100.19 recibidos', 10020, 10019, 0, 'UP', true],
    ['«cercano», T = $100.20 y $100.00 recibidos', 10020, 10000, 0, 'NEAREST', false],
    ['«cercano», T = $100.20 y $99.99 recibidos', 10020, 9999, 0, 'NEAREST', true],
    ['«hacia abajo», T = $100.20 y $100.00 recibidos', 10020, 10000, 0, 'DOWN', false],
    ['la propina se suma una sola vez: $90 + $10 de propina con $100', 9000, 10000, 1000, 'OFF', false],
    ['la propina se suma una sola vez: $90 + $10 de propina con $99.99', 9000, 9999, 1000, 'OFF', true],
    ['«Ya pagó de otra forma»: modo apagado y recibido = el total', 12345, 12345, 0, 'OFF', false],
    ['sin modo (null) = apagado', 5000, 4999, 0, null, true],
  ] as const)('%s', (_n, debe, recibido, propina, modo, falta) => {
    expect(faltaEfectivoDelCombo(debe, { receivedCents: recibido, tipCents: propina, roundingMode: modo })).toBe(falta)
  })
})

describe('S4 · la caja como origen', () => {
  it('el origen sale de las marcas literales de la venta', () => {
    expect(origenDeLaCaja({}, false)).toEqual({
      tipo: 'CAJA',
      partesAware: false,
      comboAware: false,
      replica: false,
      cobroDelMomento: false,
    })
    expect(origenDeLaCaja({ stampRewardComboAware: true, stampRewardPartsAware: true, isOfflineReplay: true }, true)).toEqual({
      tipo: 'CAJA',
      partesAware: true,
      comboAware: true,
      replica: true,
      cobroDelMomento: true,
    })
  })

  it('la versión ilegible da una fecha inválida (nunca coincide); vacía o ausente, sin versión', () => {
    expect(generacionDelPremio({ stampRewardVersion: GENERACION })).toEqual(new Date(GENERACION))
    expect(Number.isNaN(generacionDelPremio({ stampRewardVersion: 'basura' })!.getTime())).toBe(true)
    expect(generacionDelPremio({ stampRewardVersion: '' })).toBeUndefined()
    expect(generacionDelPremio({})).toBeUndefined()
  })

  it('el reintento lee el método de la petición guardada, no el cuerpo', () => {
    const cuerpo = entrada({ metodoDePago: 'CASH', stampRewardCash: { receivedCents: 9999, tipCents: 0 } })
    expect(origenDelReintento(cuerpo, null)).toMatchObject({ cobroDelMomento: false })
    expect(origenDelReintento(cuerpo, { metodo: 'PAY_LATER', rewardId: 'rw1' })).toMatchObject({ cobroDelMomento: false })
    // S5: aun con un método guardado, el reintento nunca es cobro del momento (el combo lo contesta su petición guardada).
    expect(origenDelReintento(cuerpo, { metodo: 'card', rewardId: 'rw1' })).toMatchObject({ cobroDelMomento: false })
    expect(origenDelReintento(cuerpo, [] as any)).toMatchObject({ cobroDelMomento: false })
  })

  it('S5 · una petición guardada con metodo y sin resultado: el reintento no quema el combo', async () => {
    const { canjearPremioEnTx } = jest.requireActual('@/services/wallet/redeemStampReward.service')
    prismaMock.order.findFirst.mockResolvedValue({
      id: 'o1',
      customerId: 'c1',
      subtotal: 195,
      discountAmount: 0,
      paymentStatus: 'PENDING',
      paidAmount: 0,
      status: 'PENDING',
    } as any)
    prismaMock.stampReward.findFirst.mockResolvedValue({
      id: 'rw1',
      venueId: 'v1',
      customerId: 'c1',
      status: 'PENDING',
      rewardType: 'FREE_PRODUCT',
      rewardLabel: 'Pan y café',
      expiresAt: null,
      createdAt: new Date(GENERACION),
      ...COMBO,
    } as any)
    prismaMock.payment.groupBy.mockResolvedValue([] as never)
    prismaMock.terminalPaymentRequest.findFirst.mockResolvedValue(null)
    prismaMock.orderDiscount.findMany.mockResolvedValue([])
    prismaMock.orderItem.findMany.mockResolvedValue([])
    const origen = origenDelReintento(entrada(), { metodo: 'CARD', rewardId: 'rw1' })

    await expect(canjearPremioEnTx(tx, 'v1', 'o1', 'rw1', { origen, generacionEsperada: new Date(GENERACION) })).rejects.toMatchObject({
      code: 'STAMP_REWARD_ONLY_AT_CHECKOUT',
    })
    expect(prismaMock.stampReward.updateMany).not.toHaveBeenCalled()
    expect(prismaMock.orderDiscount.create).not.toHaveBeenCalled()
  })

  it('el reintento sin método guardado no quema un combo: la caja recibe el porqué', async () => {
    prismaMock.$queryRaw.mockResolvedValue([])
    redeemMock.mockRejectedValue(
      new BadRequestError('El premio combo se usa al cobrar: cóbralo ahora o guárdalo para otra visita', 'STAMP_REWARD_ONLY_AT_CHECKOUT'),
    )

    const r = await ensureStampRewardOnExistingOrder('v1', 'o1', 'rw1', 'staff9', null, origenDelReintento(entrada(), null))

    expect(redeemMock.mock.calls[0][3].origen).toMatchObject({ cobroDelMomento: false })
    expect(r).toMatchObject({ applied: false, code: 'STAMP_REWARD_ONLY_AT_CHECKOUT' })
  })
})

/**
 * Revisión de S4 #1: la caja escaneó un combo (con su versión) y hoy el premio es de UNA parte (se reactivó con otra regla). El primer
 * intento lo rechaza con «El premio cambió»; si la caja perdió la respuesta y reintenta con la misma llave, el reintento también exige la
 * versión: nunca lo canjea como premio simple.
 */
describe('S4 · el reintento también exige la versión que leyó la caja', () => {
  const quemados: string[] = []
  // La regla del canje (probada en `redeemStampReward.combo.test.ts`): con versión y un premio que hoy no es combo, «El premio cambió».
  const canjeConLaRegla = async (...a: any[]) => {
    const opciones = a[a.length - 1]
    if (opciones.generacionEsperada !== undefined)
      throw new ConflictError('El premio cambió: vuelve a leer la tarjeta', 'STAMP_REWARD_CHANGED')
    quemados.push(a[a.length - 2])
    return { reward: premio, discountAmount: 45, rewardLabel: 'Café', renglonPremiadoId: 'oi-cafe' }
  }

  beforeEach(() => {
    quemados.length = 0
    prismaMock.stampReward.findFirst.mockResolvedValue(UNA_PARTE as any)
    canjearPremioMock.mockImplementation(canjeConLaRegla)
    redeemMock.mockImplementation(canjeConLaRegla)
  })

  it('primer intento «El premio cambió» → reintento con la misma llave, también «El premio cambió»; nada se quema', async () => {
    const venta = entrada()

    const primero = await canjearPremioDeLaVentaNuevaEnTx(tx, 'v1', 'o1', null, venta, VENTA)
    expect(primero).toMatchObject({ comboRechazado: { applied: false, code: 'STAMP_REWARD_CHANGED' } })

    prismaMock.$queryRaw.mockResolvedValue([]) // la venta existe sin premio canjeado
    const reintento = await ensureStampRewardOnExistingOrder(
      'v1',
      'o1',
      'rw1',
      'staff9',
      null,
      origenDelReintento(venta, null),
      false,
      generacionDelPremio(venta),
    )

    expect(redeemMock.mock.calls[0][3].generacionEsperada).toEqual(new Date(GENERACION))
    expect(reintento).toMatchObject({ applied: false, code: 'STAMP_REWARD_CHANGED' })
    expect(quemados).toEqual([])
  })

  it('el código pasa la versión al reintento y a la venta de después del commit', () => {
    const fuente = require('fs').readFileSync(
      require('path').join(__dirname, '../../../../src/services/mobile/order.mobile.service.ts'),
      'utf8',
    )
    const reintento = fuente.slice(fuente.indexOf('origenDelReintento(input, orden.stampRewardRequest)'), undefined).slice(0, 200)
    expect(reintento).toMatch(/generacionDelPremio\(input\)/)
    const despues = fuente.slice(fuente.indexOf('origenDeLaCaja(input, false),'), undefined).slice(0, 200)
    expect(despues).toMatch(/generacionDelPremio\(input\)/)
  })
})

describe('S4 · el controlador lee las marcas del combo', () => {
  const leer = (extra: Record<string, unknown>) => {
    const { leerVentaDeMostrador } = require('@/controllers/mobile/order.mobile.controller')
    return leerVentaDeMostrador(
      { staffId: 'staff-1', items: [{ productId: 'cafe', quantity: 1 }], stampRewardId: 'rw-1', stampRewardAware: true, ...extra },
      { conPropinaDeOrden: true, venueId: 'v1', usuario: 'staff-1' },
    )
  }

  it('el método llega normalizado: «cash» es CASH y «OTRO» no', () => {
    expect(leer({ paymentMethod: ' cash ' }).input.metodoDePago).toBe('CASH')
    expect(leer({ paymentMethod: 'OTRO' }).input.metodoDePago).toBeNull()
    expect(leer({ paymentMethod: 'PAY_LATER' }).input.metodoDePago).toBeNull()
  })

  it('comboAware sólo con el true literal; la versión sólo como texto de hasta 64', () => {
    expect(leer({ stampRewardComboAware: true }).input.stampRewardComboAware).toBe(true)
    expect(leer({ stampRewardComboAware: 'true' }).input.stampRewardComboAware).toBeUndefined()
    expect(leer({ stampRewardVersion: GENERACION }).input.stampRewardVersion).toBe(GENERACION)
    expect(leer({ stampRewardVersion: 'x'.repeat(65) })).toHaveProperty('error')
    expect(leer({ stampRewardVersion: 5 })).toHaveProperty('error')
  })

  it('la huella del cuerpo viejo no gana campos: sin las marcas nuevas no aparecen', () => {
    const { input } = leer({ paymentMethod: 'CASH' })
    expect(input).not.toHaveProperty('stampRewardComboAware')
    expect(input).not.toHaveProperty('stampRewardVersion')
    expect(input).not.toHaveProperty('stampRewardCash')
  })

  it('stampRewardCash válido pasa tal cual', () => {
    expect(leer({ stampRewardCash: { receivedCents: 10000, tipCents: 500, roundingMode: 'UP' } }).input.stampRewardCash).toEqual({
      receivedCents: 10000,
      tipCents: 500,
      roundingMode: 'UP',
    })
    expect(leer({ stampRewardCash: { receivedCents: 10000, tipCents: 0 } }).input.stampRewardCash).toEqual({
      receivedCents: 10000,
      tipCents: 0,
      roundingMode: null,
    })
  })

  it.each([
    ['roundingMode fuera de la lista', { receivedCents: 100, tipCents: 0, roundingMode: 'HALF' }],
    ['centavos con fracción', { receivedCents: 100.5, tipCents: 0 }],
    ['propina negativa', { receivedCents: 100, tipCents: -1 }],
    ['texto', { receivedCents: '100', tipCents: 0 }],
    ['sin propina', { receivedCents: 100 }],
    ['un arreglo', [100, 0]],
    ['un número', 100],
  ])('stampRewardCash con %s: 400 sin venta', (_n, valor) => {
    expect(leer({ stampRewardCash: valor })).toHaveProperty('error')
  })
})
