/**
 * 🔴 DINERO. S5 (hz:ca384958:D3): la venta con combo guarda la petición de la caja y cómo terminó (`Order.stampRewardRequest`), en la
 * MISMA transacción que el canje. Todo reintento con la misma llave responde con ella, bajo el candado de la venta, y NUNCA vuelve a
 * canjear. Un premio de una parte sigue el reintento de hoy.
 */
const canjearPremioMock = jest.fn()
const redeemMock = jest.fn()
jest.mock('@/services/wallet/redeemStampReward.service', () => ({
  ...jest.requireActual('@/services/wallet/redeemStampReward.service'),
  canjearPremioEnTx: (...a: unknown[]) => canjearPremioMock(...a),
  redeemStampReward: (...a: unknown[]) => redeemMock(...a),
}))
jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn().mockResolvedValue(undefined) }))

import { BadRequestError } from '@/errors/AppError'
import {
  canjearPremioDeLaVentaNuevaEnTx,
  leerPeticionGuardada,
  respuestaGuardadaDelCombo,
  type CreateOrderInput,
  type PeticionDelCombo,
} from '@/services/mobile/order.mobile.service'
import { prismaMock } from '../../../__helpers__/setup'

const tx = prismaMock as any
const GENERACION = '2026-10-01T12:00:00.000Z'
const COMBO = {
  parts: [
    { tipo: 'PRODUCTO', productId: 'p-pan', nombre: 'Pan' },
    { tipo: 'PRODUCTO', productId: 'p-cafe', nombre: 'Café' },
  ],
}
const UNA_PARTE = { parts: [{ tipo: 'PRODUCTO', productId: 'p-cafe', nombre: 'Café' }] }
const VENTA = { cambiosDePrecio: [], renglonesDistintos: [], descuentosDeRenglon: [] } as any
const premio = { id: 'rw1', rewardLabel: 'Pan y café', parts: COMBO.parts }
const sqlDe = (a: any): string => (Array.isArray(a) ? a.join('?') : String(a?.sql ?? ''))

const entrada = (extra: Partial<CreateOrderInput> = {}): CreateOrderInput =>
  ({
    items: [{ productId: 'p-pan', quantity: 1 }],
    stampRewardId: 'rw1',
    stampRewardPartsAware: true,
    stampRewardComboAware: true,
    stampRewardVersion: GENERACION,
    stampRewardExpectedDiscount: 13500,
    metodoDePago: 'CARD',
    ...extra,
  }) as CreateOrderInput

const CUENTA = { discountAmount: 0, serviceChargeAmount: 0, contratoDePrecio: null, taxAmount: 0 }
/** El saldo que lee la transacción (pesos). */
const saldos = (...pesos: number[]) => {
  for (const p of pesos) prismaMock.order.findUnique.mockResolvedValueOnce({ ...CUENTA, subtotal: p, status: 'PENDING' } as any)
}
/** La venta que encuentra el reintento bajo el candado. */
let ventaGuardada: Record<string, unknown> | null
let pagos: unknown[]
let filaDelCombo: Array<{ rewardLabel: string; amount: number }>
const consultas: any[] = []

const guardadaCanjeada = (extra: Partial<PeticionDelCombo> = {}): PeticionDelCombo => ({
  rewardId: 'rw1',
  version: GENERACION,
  sinPartes: [],
  montoCents: 13500,
  metodo: 'CARD',
  resultado: 'CANJEADO',
  ...extra,
})
beforeEach(() => {
  jest.clearAllMocks()
  consultas.length = 0
  ventaGuardada = { ...CUENTA, subtotal: 195, discountAmount: 135, status: 'PENDING', paymentStatus: 'PENDING' }
  pagos = []
  filaDelCombo = [{ rewardLabel: 'Pan y café', amount: 135 }]
  prismaMock.$transaction.mockImplementation(async (cb: any) => cb(prismaMock))
  prismaMock.$queryRaw.mockImplementation(async (plantilla: any, ...valores: unknown[]) => {
    consultas.push([sqlDe(plantilla), valores])
    if (sqlDe(plantilla).includes('"StampReward" sr')) return filaDelCombo
    return [{ id: 'o1' }]
  })
  prismaMock.$executeRawUnsafe.mockResolvedValue(0 as never)
  prismaMock.order.updateMany.mockResolvedValue({ count: 1 } as any)
  prismaMock.stampReward.findFirst.mockResolvedValue(COMBO as any)
  prismaMock.payment.findMany.mockImplementation((async () => pagos) as any)
  canjearPremioMock.mockResolvedValue({ reward: premio, discountAmount: 135, renglonPremiadoId: 'oi-pan' })
})

const peticionEscrita = () => (prismaMock.order.updateMany.mock.calls[0][0] as any).data.stampRewardRequest
const reintento = (guardada: PeticionDelCombo, cuerpo: CreateOrderInput) => {
  prismaMock.order.findUnique.mockImplementation((async () => ventaGuardada) as any)
  return respuestaGuardadaDelCombo('v1', 'o1', guardada, cuerpo)
}
const nadaSeQuema = () => {
  expect(canjearPremioMock).not.toHaveBeenCalled()
  expect(redeemMock).not.toHaveBeenCalled()
  expect(prismaMock.stampReward.updateMany).not.toHaveBeenCalled()
  expect(prismaMock.order.updateMany).not.toHaveBeenCalled()
}

describe('S5 · la petición guardada al crear la venta', () => {
  /** La caja que sabe de combos manda siempre el total que vio la clienta (Codex rumbo A r5 #6). */
  const revision = (esperadoCents: number) => ({ rewardId: 'rw1', esperadoCents })
  /** Sin el total sólo llega la caja publicada que no sabe de combos (y la réplica de la cola): su venta nace sin él. */
  const deCajaVieja = (extra: Partial<CreateOrderInput> = {}) => entrada({ stampRewardComboAware: false, ...extra })

  it('crear venta con un combo guarda la petición CANJEADO con montoCents y metodo en la misma transacción', async () => {
    saldos(195, 60, 60)
    const r = await canjearPremioDeLaVentaNuevaEnTx(tx, 'v1', 'o1', revision(6000), entrada(), VENTA)

    expect(peticionEscrita()).toEqual({
      rewardId: 'rw1',
      version: GENERACION,
      sinPartes: [],
      montoCents: 13500,
      metodo: 'CARD',
      resultado: 'CANJEADO',
    })
    expect(prismaMock.order.updateMany.mock.calls[0][0]).toMatchObject({ where: { id: 'o1', venueId: 'v1' } })
    expect(canjearPremioMock.mock.calls[0][0]).toBe(tx)
    expect(r).toMatchObject({ amountDueCents: 6000 })
  })

  it('con «Usar sin …» la petición guarda la elección y la caja canjea con ella', async () => {
    saldos(195, 150, 150)
    const sinPartes = [{ productId: 'p-cafe' }]
    await canjearPremioDeLaVentaNuevaEnTx(
      tx,
      'v1',
      'o1',
      revision(15000),
      entrada({ stampRewardSkipParts: sinPartes, stampRewardExpectedDiscount: 4500 }),
      VENTA,
    )

    expect(canjearPremioMock.mock.calls[0][4].origen).toMatchObject({ sinPartes })
    expect(canjearPremioMock.mock.calls[0][4]).toMatchObject({ descuentoEsperado: 45 })
    expect(peticionEscrita()).toMatchObject({ sinPartes, montoCents: 4500, resultado: 'CANJEADO' })
  })

  it('con «Se calcula al cobrar» guarda montoCents null y gasta lo que calcula', async () => {
    saldos(195, 60, 60)
    const r = await canjearPremioDeLaVentaNuevaEnTx(tx, 'v1', 'o1', revision(6000), entrada({ stampRewardExpectedDiscount: null }), VENTA)

    expect(canjearPremioMock.mock.calls[0][4]).not.toHaveProperty('descuentoEsperado')
    expect(peticionEscrita()).toMatchObject({ montoCents: null, resultado: 'CANJEADO' })
    expect(r).toMatchObject({ amountDueCents: 6000 })
  })

  it('un canje rechazado sin el total de D7 guarda RECHAZADO con su código y la venta sin el combo', async () => {
    saldos(195)
    canjearPremioMock.mockRejectedValue(new BadRequestError('Este premio no se puede usar sin una parte', 'STAMP_REWARD_SKIP_INVALID'))

    const r = await canjearPremioDeLaVentaNuevaEnTx(tx, 'v1', 'o1', null, deCajaVieja({ stampRewardExpectedDiscount: null }), VENTA)

    expect(peticionEscrita()).toEqual({
      rewardId: 'rw1',
      version: GENERACION,
      sinPartes: [],
      montoCents: null,
      metodo: 'CARD',
      resultado: 'RECHAZADO',
      codigo: 'STAMP_REWARD_SKIP_INVALID',
      motivo: 'Este premio no se puede usar sin una parte',
    })
    const savepoints = prismaMock.$executeRawUnsafe.mock.calls.map((c: unknown[]) => c[0])
    expect(savepoints).toContain('ROLLBACK TO SAVEPOINT canje_del_combo')
    expect(r).toEqual({
      comboRechazado: {
        applied: false,
        reason: 'Este premio no se puede usar sin una parte',
        code: 'STAMP_REWARD_SKIP_INVALID',
        amountDueCents: 19500,
      },
    })
  })

  it('con RECHAZADO, la creación y el reintento traen el applied:false de hoy con el motivo guardado y amountDueCents sin el premio, sin combo ni cobrable', async () => {
    saldos(195)
    canjearPremioMock.mockRejectedValue(
      new BadRequestError('El premio ahora descuenta $100.00: revisa el cobro', 'STAMP_REWARD_AMOUNT_CHANGED'),
    )
    const creacion = await canjearPremioDeLaVentaNuevaEnTx(tx, 'v1', 'o1', null, deCajaVieja(), VENTA)
    const guardada = leerPeticionGuardada(peticionEscrita())!
    jest.clearAllMocks()
    ventaGuardada = { ...CUENTA, subtotal: 195, status: 'PENDING', paymentStatus: 'PENDING' }

    const r = await reintento(guardada, entrada())

    const esperado = {
      applied: false,
      reason: 'El premio ahora descuenta $100.00: revisa el cobro',
      code: 'STAMP_REWARD_AMOUNT_CHANGED',
      amountDueCents: 19500,
    }
    expect((creacion as any).comboRechazado).toEqual(esperado)
    expect(r).toEqual(esperado)
    expect(r).not.toHaveProperty('combo')
    expect(r).not.toHaveProperty('cobrable')
    nadaSeQuema()
  })

  it('Codex rumbo A r7 #1: si el combo se volvió otro premio entre las dos lecturas, el canje se deshace y la venta nace sin él (nunca 500)', async () => {
    saldos(195)
    // Por defecto el canje de la prueba tiene éxito: es el premio reactivado con una parte, que la caja publicada sí podría quemar.
    const r = await canjearPremioDeLaVentaNuevaEnTx(tx, 'v1', 'o1', null, deCajaVieja(), VENTA)

    const savepoints = prismaMock.$executeRawUnsafe.mock.calls.map((c: unknown[]) => c[0])
    expect(savepoints).toContain('ROLLBACK TO SAVEPOINT canje_del_combo')
    expect(peticionEscrita()).toMatchObject({ resultado: 'RECHAZADO', codigo: 'STAMP_REWARD_CHANGED' })
    expect(r).toMatchObject({ comboRechazado: { applied: false, code: 'STAMP_REWARD_CHANGED', amountDueCents: 19500 } })
  })

  it('Codex r3 #3: el rechazo por monto guarda el descuento nuevo y el reintento con la misma llave lo devuelve', async () => {
    saldos(195)
    canjearPremioMock.mockRejectedValue(
      new BadRequestError('El premio ahora descuenta $100.00: revisa el cobro', 'STAMP_REWARD_AMOUNT_CHANGED', { discount: 100 }),
    )
    const creacion = await canjearPremioDeLaVentaNuevaEnTx(tx, 'v1', 'o1', null, deCajaVieja(), VENTA)
    expect((creacion as any).comboRechazado).toMatchObject({ discount: 100 })
    expect(peticionEscrita()).toMatchObject({ resultado: 'RECHAZADO', descuento: 100 })
    const guardada = leerPeticionGuardada(peticionEscrita())!
    jest.clearAllMocks()
    ventaGuardada = { ...CUENTA, subtotal: 195, status: 'PENDING', paymentStatus: 'PENDING' }
    expect(await reintento(guardada, entrada())).toEqual((creacion as any).comboRechazado)
    // Una fila guardada antes de este campo responde como antes, sin `discount`.
    const { descuento: _sin, ...vieja } = guardada as any
    expect(await reintento(vieja, entrada())).not.toHaveProperty('discount')
  })

  it('un premio de una parte con comboAware sigue el reintento de hoy', async () => {
    prismaMock.stampReward.findFirst.mockResolvedValue(UNA_PARTE as any)
    expect(await canjearPremioDeLaVentaNuevaEnTx(tx, 'v1', 'o1', null, entrada({ stampRewardVersion: undefined }), VENTA)).toBeNull()

    // Codex r1 #1: con versión (la caja lo escaneó como combo) y hoy de una parte (devolución + otra cartilla): «El premio cambió» como en
    // S4, y la petición se guarda como la de un combo: la caja recibe el saldo sin el premio y el reintento con la misma llave no vuelve a
    // evaluar el canje. Lo que decide es lo que pidió la caja, no el premio de hoy.
    saldos(195)
    canjearPremioMock.mockRejectedValue(new BadRequestError('El premio cambió: vuelve a leer la tarjeta', 'STAMP_REWARD_CHANGED'))
    const r = await canjearPremioDeLaVentaNuevaEnTx(tx, 'v1', 'o1', null, entrada(), VENTA)
    expect(r).toEqual({
      comboRechazado: {
        applied: false,
        reason: 'El premio cambió: vuelve a leer la tarjeta',
        code: 'STAMP_REWARD_CHANGED',
        amountDueCents: 19500,
      },
    })
    expect(peticionEscrita()).toMatchObject({
      rewardId: 'rw1',
      version: GENERACION,
      resultado: 'RECHAZADO',
      codigo: 'STAMP_REWARD_CHANGED',
    })
    // La petición de S3 (sólo `metodo`) no es una petición de S5: el reintento de hoy.
    expect(leerPeticionGuardada({ metodo: 'CARD', rewardId: 'rw1' })).toBeNull()
    expect(leerPeticionGuardada(null)).toBeNull()
  })
})

describe('S5 · el reintento con la misma llave', () => {
  it('respuesta perdida: el reintento con el mismo cuerpo devuelve el resultado guardado y no vuelve a quemar', async () => {
    const r = await reintento(guardadaCanjeada(), entrada())
    expect(r).toEqual({
      applied: true,
      discountAmount: 135,
      rewardLabel: 'Pan y café',
      combo: true,
      cobrable: true,
      amountDueCents: 6000,
    })
    nadaSeQuema()
  })

  it('el reintento tras cancelar la venta no vuelve a canjear', async () => {
    ventaGuardada = { ...ventaGuardada!, status: 'CANCELLED' }
    filaDelCombo = [] // cancelar devolvió el premio: la fila ya no está
    const r = await reintento(guardadaCanjeada(), entrada())
    expect(r).toMatchObject({ applied: false, combo: true, cobrable: false, amountDueCents: null })
    nadaSeQuema()

    ventaGuardada = null // la venta ya ni se encuentra
    expect(await reintento(guardadaCanjeada(), entrada())).toMatchObject({ combo: true, cobrable: false, amountDueCents: null })
    nadaSeQuema()
  })

  it('el reintento con otra elección, otro stampRewardExpectedDiscount o un número donde se guardó null no gasta, no dice applied:false sobre la venta con el combo y responde cobrable=false con lo que la venta tiene', async () => {
    const casos: Array<[PeticionDelCombo, Partial<CreateOrderInput>]> = [
      [guardadaCanjeada(), { stampRewardSkipParts: [{ productId: 'p-cafe' }] }],
      [guardadaCanjeada(), { stampRewardExpectedDiscount: 13400 }],
      [guardadaCanjeada({ montoCents: null }), { stampRewardExpectedDiscount: 0 }],
      [guardadaCanjeada(), { stampRewardVersion: '2026-11-01T00:00:00.000Z' }],
      [guardadaCanjeada(), { stampRewardId: 'rw2' }],
    ]
    for (const [guardada, cambio] of casos) {
      expect(await reintento(guardada, entrada(cambio))).toEqual({
        applied: true,
        discountAmount: 135,
        rewardLabel: 'Pan y café',
        combo: true,
        cobrable: false,
        amountDueCents: 6000,
      })
    }
    nadaSeQuema()
  })

  it('null sólo empata con null: el mismo cuerpo «Se calcula al cobrar» sigue cobrable', async () => {
    const r = await reintento(guardadaCanjeada({ montoCents: null }), entrada({ stampRewardExpectedDiscount: null }))
    expect(r).toMatchObject({ cobrable: true })
  })

  it('todo reintento con el combo vivo trae amountDueCents leído bajo el candado', async () => {
    ventaGuardada = { ...ventaGuardada!, subtotal: 300 }
    const r = await reintento(guardadaCanjeada(), entrada())
    expect(r.amountDueCents).toBe(16500)
    // El candado de la venta (Venue → Order) va antes de leerla.
    const primera = prismaMock.$queryRaw.mock.invocationCallOrder[0]
    expect(primera).toBeLessThan(prismaMock.order.findUnique.mock.invocationCallOrder[0])
    expect(consultas[0][0]).toContain('WITH RECURSIVE')
    expect(prismaMock.$transaction).toHaveBeenCalledTimes(1)
  })

  it('la respuesta trae stampReward.combo de la petición guardada aunque el reintento no traiga el premio; amountDueCents es null con la venta cancelada', async () => {
    const sinPremio = entrada({ stampRewardId: undefined, stampRewardVersion: undefined, stampRewardExpectedDiscount: null })
    expect(await reintento(guardadaCanjeada(), sinPremio)).toMatchObject({ combo: true, cobrable: true, amountDueCents: 6000 })
    ventaGuardada = { ...ventaGuardada!, status: 'CANCELLED' }
    expect(await reintento(guardadaCanjeada(), sinPremio)).toMatchObject({ combo: true, cobrable: false, amountDueCents: null })
    nadaSeQuema()
  })

  it('dos reintentos en paralelo no canjean dos veces', async () => {
    const [a, b] = await Promise.all([reintento(guardadaCanjeada(), entrada()), reintento(guardadaCanjeada(), entrada())])
    expect(a).toEqual(b)
    nadaSeQuema()
  })

  it('el resultado se lee por el rewardId guardado', async () => {
    await reintento(guardadaCanjeada({ rewardId: 'rw-guardado' }), entrada({ stampRewardId: undefined }))
    const lectura = consultas.find(c => c[0].includes('"StampReward" sr'))!
    expect(lectura[0]).toContain('LIMIT 1')
    expect(JSON.stringify(lectura[1])).toContain('rw-guardado')
  })

  it('el reintento sin stampRewardId en el cuerpo sobre una venta con combo que sí nació devuelve el resultado guardado y cobrable', async () => {
    const r = await reintento(guardadaCanjeada(), entrada({ stampRewardId: undefined }))
    expect(r).toMatchObject({ applied: true, combo: true, cobrable: true, amountDueCents: 6000 })
    nadaSeQuema()
  })

  it('el reintento sin el premio en el cuerpo gana sobre «otro cuerpo»: devuelve el resultado guardado', async () => {
    // Sin el premio, pero con «otro» importe y otra elección: el paso 1 manda (no es el paso 3).
    const r = await reintento(
      guardadaCanjeada(),
      entrada({ stampRewardId: undefined, stampRewardExpectedDiscount: 1, stampRewardSkipParts: [{ productId: 'p-pan' }] }),
    )
    expect(r).toMatchObject({ applied: true, combo: true, cobrable: true })
  })

  it('el reintento sobre una venta ya pagada o cancelada responde cobrable=false, sin volver a gastar', async () => {
    pagos = [{ amount: 60, tipAmount: 0, type: 'REGULAR', reopenedAmount: null, reopenedTipAmount: null }]
    ventaGuardada = { ...ventaGuardada!, paymentStatus: 'PAID' }
    expect(await reintento(guardadaCanjeada(), entrada())).toMatchObject({ applied: true, combo: true, cobrable: false, amountDueCents: 0 })
    nadaSeQuema()
  })

  it('el cuerpo de la caja sin importe lleva null y nunca 0', async () => {
    const { leerVentaDeMostrador } = require('@/controllers/mobile/order.mobile.controller')
    const { input } = leerVentaDeMostrador(
      { staffId: 'staff-1', items: [{ productId: 'p-pan', quantity: 1 }], stampRewardId: 'rw1', stampRewardAware: true },
      { conPropinaDeOrden: true, venueId: 'v1', usuario: 'staff-1' },
    )
    expect(input.stampRewardExpectedDiscount).toBeNull()
    saldos(195, 60, 60)
    await canjearPremioDeLaVentaNuevaEnTx(
      tx,
      'v1',
      'o1',
      { rewardId: 'rw1', esperadoCents: 6000 },
      { ...entrada(), stampRewardExpectedDiscount: input.stampRewardExpectedDiscount },
      VENTA,
    )
    expect(peticionEscrita().montoCents).toBeNull()
  })
})

describe('S5 · en el código de crear y del reintento', () => {
  const fuente: string = require('fs').readFileSync(
    require('path').join(__dirname, '../../../../src/services/mobile/order.mobile.service.ts'),
    'utf8',
  )

  it('con «Se calcula al cobrar» la respuesta trae amountDueCents (centavos, sin propina) aunque falle la lectura de después del commit', () => {
    // Montar `createOrderWithItems` entera no vale lo que protege (ver createOrderStampReward.test.ts): se fija la forma.
    const i = fuente.indexOf('let releida: typeof order | null = null')
    expect(i).toBeGreaterThan(-1)
    const bloque = fuente.slice(i, i + 600)
    expect(bloque).toMatch(/catch \(error\) \{[\s\S]*?if \(created\.amountDueCents === undefined\) throw error/)
    expect(fuente).toMatch(/combo: true as const, cobrable: true, amountDueCents: created\.amountDueCents/)
  })

  it('el reintento lee primero la petición guardada, antes del canje de hoy', () => {
    const guardada = fuente.indexOf('const guardada = leerPeticionGuardada(orden.stampRewardRequest)')
    const deHoy = fuente.indexOf('origenDelReintento(input, orden.stampRewardRequest)')
    expect(guardada).toBeGreaterThan(-1)
    expect(guardada).toBeLessThan(deHoy)
  })
})
