/**
 * 🔴 DINERO. Aplicar el premio de una cartilla AL CREAR la cuenta, no después.
 *
 * El punto de venta cobra el total que le devuelve el SERVIDOR, no el que calculó el
 * carrito (`adoptarTotalDelServer` en PaymentFlowViewModel). Por eso el descuento tiene
 * que existir en el momento en que la orden nace: con dos llamadas —crear y luego
 * canjear— queda una ventana en la que la cuenta existe con el total sin descontar, y
 * si el cobro entra ahí el cliente paga de más.
 *
 * Y la otra mitad: si el premio NO se puede aplicar, la venta no se detiene, pero
 * tampoco puede mentir sobre el total. El cajero tiene que enterarse.
 */
jest.mock('@/services/wallet/redeemStampReward.service', () => ({
  redeemStampReward: jest.fn(),
}))

import { redeemStampReward } from '@/services/wallet/redeemStampReward.service'

describe('crear la orden con un premio de cartilla', () => {
  beforeEach(() => jest.clearAllMocks())

  it('🔴 el premio se canjea contra la orden RECIÉN creada', async () => {
    // Es lo que garantiza que el total que viaja al aparato ya venga descontado.
    ;(redeemStampReward as jest.Mock).mockResolvedValue({ discountAmount: 50, rewardLabel: 'Un café gratis', order: {} })

    const { applyStampRewardToNewOrder } = await import('@/services/mobile/order.mobile.service')
    const r = await applyStampRewardToNewOrder('v1', 'orden-recien-creada', 'rw1', 'staff9')

    expect(redeemStampReward).toHaveBeenCalledWith('v1', 'orden-recien-creada', 'rw1', { staffId: 'staff9', calculo: 'COMO_HOY' })
    expect(r).toEqual({ applied: true, discountAmount: 50, rewardLabel: 'Un café gratis' })
  })

  it('🔴 si el premio NO se puede aplicar, la venta sigue — pero lo DICE', async () => {
    // Tumbar la creación de la orden dejaría al cajero sin poder cobrar por un premio.
    // Aplicarlo en silencio dejaría al cliente pagando completo sin que nadie se
    // entere. La única salida honesta es cobrar el total real y avisar.
    ;(redeemStampReward as jest.Mock).mockRejectedValue(new Error('Este premio ya fue canjeado.'))

    const { applyStampRewardToNewOrder } = await import('@/services/mobile/order.mobile.service')
    const r = await applyStampRewardToNewOrder('v1', 'o1', 'rw-usado', 'staff9')

    expect(r.applied).toBe(false)
    expect(r.reason).toMatch(/ya fue canjeado/i)
  })

  it('sin premio no se llama a nada', async () => {
    // El caso normal: la inmensa mayoría de las ventas no traen premio. No puede
    // costar ni una consulta de más.
    const { applyStampRewardToNewOrder } = await import('@/services/mobile/order.mobile.service')
    const r = await applyStampRewardToNewOrder('v1', 'o1', null, 'staff9')

    expect(redeemStampReward).not.toHaveBeenCalled()
    expect(r.applied).toBe(false)
  })
})

describe('el total que viaja al aparato', () => {
  const fuente = require('fs').readFileSync(
    require('path').join(__dirname, '../../../../src/services/mobile/order.mobile.service.ts'),
    'utf8',
  )

  it('🔴 tras aplicar el premio, la orden se RELEE antes de devolverla', () => {
    // Es lo que se olvida y lo que cuesta dinero: `order` es el objeto en memoria de
    // ANTES del descuento. Devolverlo tal cual haría que el punto de venta cobre el
    // total sin descontar — el premio quemado y el cliente pagando completo.
    //
    // Prueba estructural a propósito: montar `createOrderWithItems` entera en un test
    // unitario cuesta más de lo que protege (arrastra sockets, cocina, promociones).
    // Lo que aquí importa es que la relectura EXISTA y esté atada a que se haya
    // aplicado el premio.
    // Tolera saltos de línea: prettier parte la llamada cuando crece.
    const i = fuente.search(/applyStampRewardToNewOrder\(\s*venueId,\s*order\.id/)
    expect(i).toBeGreaterThan(-1)

    const despues = fuente.slice(i, i + 900)
    expect(despues).toMatch(/stampReward\.applied[\s\S]*prisma\.order\.findUnique/)
  })

  it('🔴 lo que se devuelve es la orden RELEÍDA, no la original', () => {
    // Releer y luego devolver la vieja sería el mismo defecto con un paso extra.
    expect(fuente).toMatch(/toCreatedOrderResponse\(orderFinal/)
  })

  it('el aviso en tiempo real también lleva el total ya descontado', () => {
    // Si el broadcast manda el total viejo, la comanda y las pantallas de cocina
    // muestran una cifra que no coincide con lo que el cliente paga.
    const i = fuente.indexOf('SocketEventType.ORDER_CREATED')
    expect(fuente.slice(i, i + 400)).toMatch(/total: Number\(orderFinal\.total\)/)
  })

  it('sin premio, la respuesta NO gana campos nuevos', () => {
    // La inmensa mayoría de las ventas no trae premio, y el contrato con iOS, Android
    // y el TPV tiene que quedar byte a byte como estaba. (D7: con premio, `stampReward` suma `amountDue`.)
    expect(fuente).toMatch(/input\.stampRewardId\s*\?\s*\{ stampReward: \{ \.\.\.stampReward, amountDue: [^}]+\} \}\s*:\s*\{\}/)
  })
})

describe('el premio al REINTENTAR la creación (misma externalId)', () => {
  const { prismaMock } = require('../../../__helpers__/setup')
  const activity = require('@/services/dashboard/activity-log.service')

  beforeEach(() => {
    jest.clearAllMocks()
    jest.spyOn(activity, 'logAction').mockResolvedValue(undefined)
  })

  it('🔴 el resultado se lee con un JOIN directo, sin truncar los descuentos de la orden', async () => {
    // Con `take: 100` sobre los descuentos, una venta con 100 renglones descontados escondía el
    // premio y el reintento lo reportaba como no aplicado (hallazgo P2 de Codex, ronda 2).
    prismaMock.$queryRaw.mockResolvedValue([{ rewardLabel: '$30 de premio', amount: 30 }])

    const { stampRewardOutcomeForExistingOrder } = await import('@/services/mobile/order.mobile.service')
    const r = await stampRewardOutcomeForExistingOrder('v1', 'orden-existente')

    expect(r).toEqual({ applied: true, discountAmount: 30, rewardLabel: '$30 de premio' })
    expect(prismaMock.orderDiscount.findMany).not.toHaveBeenCalled()
  })

  it('si el primer intento YA lo canjeó, el reintento lo dice y no vuelve a canjear', async () => {
    prismaMock.$queryRaw.mockResolvedValue([{ rewardLabel: 'Premio', amount: 30 }])

    const { ensureStampRewardOnExistingOrder } = await import('@/services/mobile/order.mobile.service')
    const r = await ensureStampRewardOnExistingOrder('v1', 'o1', 'rw1', 'staff9', 3000)

    expect(r).toEqual({ applied: true, discountAmount: 30, rewardLabel: 'Premio' })
    expect(redeemStampReward).not.toHaveBeenCalled()
    expect(activity.logAction).not.toHaveBeenCalled()
  })

  it('🔴 si el primer intento se cayó ANTES de canjearlo, el reintento lo canjea ahora', async () => {
    // Sin esto, la caja cobraba el precio completo y el premio quedaba sin usar sobre una orden
    // que ya existía (hallazgo P1 de Codex, ronda 2).
    prismaMock.$queryRaw.mockResolvedValue([])
    ;(redeemStampReward as jest.Mock).mockResolvedValue({ discountAmount: 30, rewardLabel: 'Premio', order: {} })

    const { ensureStampRewardOnExistingOrder } = await import('@/services/mobile/order.mobile.service')
    const r = await ensureStampRewardOnExistingOrder('v1', 'o1', 'rw1', 'staff9', 3000)

    expect(redeemStampReward).toHaveBeenCalledWith('v1', 'o1', 'rw1', { staffId: 'staff9', calculo: 'COMO_HOY' })
    expect(r.applied).toBe(true)
    expect(activity.logAction).not.toHaveBeenCalled()
  })

  it('🔴 dos intentos a la vez: el que pierde la carrera responde lo que ganó el otro', async () => {
    // El canje es condicional: sólo uno lo quema. El otro recibe «ya fue canjeado», pero en ESTA
    // orden sí quedó aplicado — responder «no aplicado» haría que la caja cobre completo.
    prismaMock.$queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce([{ rewardLabel: 'Premio', amount: 30 }])
    ;(redeemStampReward as jest.Mock).mockRejectedValue(new Error('Este premio ya fue canjeado.'))

    const { ensureStampRewardOnExistingOrder } = await import('@/services/mobile/order.mobile.service')
    const r = await ensureStampRewardOnExistingOrder('v1', 'o1', 'rw1', 'staff9', 3000)

    expect(r).toEqual({ applied: true, discountAmount: 30, rewardLabel: 'Premio' })
    expect(activity.logAction).not.toHaveBeenCalled()
  })

  it('🔴 si de verdad no se pudo aplicar, lo dice UNA vez en la bitácora', async () => {
    prismaMock.$queryRaw.mockResolvedValue([])
    ;(redeemStampReward as jest.Mock).mockRejectedValue(new Error('Este premio ya venció.'))

    const { ensureStampRewardOnExistingOrder } = await import('@/services/mobile/order.mobile.service')
    const r = await ensureStampRewardOnExistingOrder('v1', 'o1', 'rw1', 'staff9', 3000)

    expect(r.applied).toBe(false)
    expect(r.reason).toMatch(/venció/)
    expect(activity.logAction).toHaveBeenCalledTimes(1)
    expect(activity.logAction).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'STAMP_REWARD_NOT_AS_CHARGED',
        entityId: 'o1',
        data: expect.objectContaining({ expectedCents: 3000, confirmedCents: 0 }),
      }),
    )
  })

  it('🔴 LAS DOS salidas de idempotencia (atajo y choque de índice único) responden el premio', () => {
    const fuente = require('fs').readFileSync(
      require('path').join(__dirname, '../../../../src/services/mobile/order.mobile.service.ts'),
      'utf8',
    )
    const atajo = fuente.indexOf('Duplicate createOrderWithItems detected')
    const choque = fuente.indexOf('Concurrent duplicate blocked by unique index')
    expect(atajo).toBeGreaterThan(-1)
    expect(choque).toBeGreaterThan(-1)
    expect(fuente.slice(atajo, atajo + 900)).toMatch(/ensureStampRewardOnExistingOrder\(/)
    expect(fuente.slice(choque, choque + 900)).toMatch(/ensureStampRewardOnExistingOrder\(/)
  })

  it('🔴 si el reintento canjea el premio AHORA, las dos salidas responden la orden RELEÍDA (Codex, fusión 30-sep)', () => {
    // La orden se leyó ANTES de canjear: devolverla tal cual respondería $100 con `applied: true` sobre una base de $70,
    // y la caja cobraría completo con el premio ya quemado. Mismo defecto que el camino normal ya cierra con `orderFinal`.
    const fuente = require('fs').readFileSync(
      require('path').join(__dirname, '../../../../src/services/mobile/order.mobile.service.ts'),
      'utf8',
    )
    for (const marca of ['Duplicate createOrderWithItems detected', 'Concurrent duplicate blocked by unique index']) {
      const tramo = fuente.slice(fuente.indexOf(marca), fuente.indexOf(marca) + 1400)
      expect(tramo).toMatch(/ensureStampRewardOnExistingOrder\([\s\S]*stampReward\.applied[\s\S]*prisma\.order\.findUnique\(/)
      expect(tramo).toMatch(/toCreatedOrderResponse\(ordenReleida\)/)
    }
  })
})

describe('el premio que NO salió como la caja lo cobró deja rastro', () => {
  const activity = require('@/services/dashboard/activity-log.service')

  beforeEach(() => {
    jest.clearAllMocks()
    jest.spyOn(activity, 'logAction').mockResolvedValue(undefined)
  })

  it('🔴 si la caja cobró con el premio descontado y el servidor NO lo aplicó, queda en la bitácora', async () => {
    // Pasa al reconectar: la caja cobró $70 sin red, y cuando la venta llega el premio
    // ya se usó en otra caja. La cuenta queda debiendo $30 — eso no puede pasar callado.
    ;(redeemStampReward as jest.Mock).mockRejectedValue(new Error('Este premio ya fue canjeado.'))

    const { applyStampRewardToNewOrder } = await import('@/services/mobile/order.mobile.service')
    await applyStampRewardToNewOrder('v1', 'o1', 'rw1', 'staff9', 3000)

    expect(activity.logAction).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'STAMP_REWARD_NOT_AS_CHARGED',
        entity: 'Order',
        entityId: 'o1',
        venueId: 'v1',
        data: expect.objectContaining({ stampRewardId: 'rw1', expectedCents: 3000, confirmedCents: 0 }),
      }),
    )
  })

  it('si el servidor confirmó otro monto, también', async () => {
    ;(redeemStampReward as jest.Mock).mockResolvedValue({ discountAmount: 25, rewardLabel: 'Premio', order: {} })

    const { applyStampRewardToNewOrder } = await import('@/services/mobile/order.mobile.service')
    await applyStampRewardToNewOrder('v1', 'o1', 'rw1', 'staff9', 3000)

    expect(activity.logAction).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ expectedCents: 3000, confirmedCents: 2500 }) }),
    )
  })

  it('si salió exacto, o la caja no dijo qué esperaba, no hay nada que anotar', async () => {
    ;(redeemStampReward as jest.Mock).mockResolvedValue({ discountAmount: 30, rewardLabel: 'Premio', order: {} })

    const { applyStampRewardToNewOrder } = await import('@/services/mobile/order.mobile.service')
    await applyStampRewardToNewOrder('v1', 'o1', 'rw1', 'staff9', 3000)
    await applyStampRewardToNewOrder('v1', 'o1', 'rw1', 'staff9')

    expect(activity.logAction).not.toHaveBeenCalled()
  })
})

/**
 * Tarjeta de sellos, fase 1 (spec 2026-12-02 §5.4): la caja VIEJA estima «lo más caro de la cuenta»; si el servidor regalara la parte,
 * la cajera ya habría cobrado otro número. Sólo la caja que manda `stampRewardPartsAware: true` recibe el cálculo de la parte.
 */
describe('tarjeta de sellos fase 1 · la caja decide el cálculo del premio', () => {
  const fuente = require('fs').readFileSync(
    require('path').join(__dirname, '../../../../src/services/mobile/order.mobile.service.ts'),
    'utf8',
  )
  const activity = require('@/services/dashboard/activity-log.service')
  const { prismaMock } = require('../../../__helpers__/setup')

  beforeEach(() => {
    jest.clearAllMocks()
    jest.spyOn(activity, 'logAction').mockResolvedValue(undefined)
    ;(redeemStampReward as jest.Mock).mockResolvedValue({ discountAmount: 45, rewardLabel: 'Café gratis', order: {} })
  })

  it('una caja sin la marca canjea como hoy', async () => {
    const { applyStampRewardToNewOrder, calculoDelPremio } = await import('@/services/mobile/order.mobile.service')
    expect(calculoDelPremio({})).toBe('COMO_HOY')
    expect(calculoDelPremio({ stampRewardPartsAware: false })).toBe('COMO_HOY')

    await applyStampRewardToNewOrder('v1', 'o1', 'rw1', 'staff9')

    expect(redeemStampReward).toHaveBeenCalledWith('v1', 'o1', 'rw1', { staffId: 'staff9', calculo: 'COMO_HOY' })
    // La creación de la venta le pasa a la caja SU cálculo.
    const i = fuente.search(/applyStampRewardToNewOrder\(\s*venueId,\s*order\.id/)
    expect(fuente.slice(i, i + 500)).toMatch(/calculoDelPremio\(input\)/)
  })

  it('una caja con la marca canjea la parte', async () => {
    const { applyStampRewardToNewOrder, calculoDelPremio } = await import('@/services/mobile/order.mobile.service')
    expect(calculoDelPremio({ stampRewardPartsAware: true })).toBe('PARTES')

    await applyStampRewardToNewOrder('v1', 'o1', 'rw1', 'staff9', 4500, 'PARTES')

    // H2 (Codex código r1): con la marca, lo que la caja cobró (4500 centavos) viaja al canje como su monto esperado.
    expect(redeemStampReward).toHaveBeenCalledWith('v1', 'o1', 'rw1', { staffId: 'staff9', calculo: 'PARTES', descuentoEsperado: 45 })
  })

  it('el reintento de la venta ya creada respeta la marca', async () => {
    prismaMock.$queryRaw.mockResolvedValue([])
    const { ensureStampRewardOnExistingOrder } = await import('@/services/mobile/order.mobile.service')

    await ensureStampRewardOnExistingOrder('v1', 'o1', 'rw1', 'staff9', 4500, 'PARTES')
    expect(redeemStampReward).toHaveBeenLastCalledWith('v1', 'o1', 'rw1', { staffId: 'staff9', calculo: 'PARTES', descuentoEsperado: 45 })

    await ensureStampRewardOnExistingOrder('v1', 'o1', 'rw1', 'staff9', 4500)
    expect(redeemStampReward).toHaveBeenLastCalledWith('v1', 'o1', 'rw1', { staffId: 'staff9', calculo: 'COMO_HOY' })

    // Las dos salidas de idempotencia comparten `responderConOrdenExistente`, que le pasa la marca de la venta.
    const i = fuente.indexOf('ensureStampRewardOnExistingOrder(', fuente.indexOf('Duplicate createOrderWithItems detected'))
    expect(fuente.slice(i, i + 300)).toMatch(/calculoDelPremio\(input\)/)
  })
})

/**
 * Codex código r1 · H2 (hz:ca384958:D2): con la marca `stampRewardPartsAware`, lo que la caja cobró por el premio
 * (`stampRewardExpectedDiscount`, centavos: el mismo campo de siempre, sin cambiar su unidad) viaja al canje como su monto esperado.
 * Sin la marca se ignora: la caja vieja canjea como hoy.
 */
describe('H2 · el canje exige lo que la caja nueva cobró', () => {
  const { prismaMock } = require('../../../__helpers__/setup')
  const activity = require('@/services/dashboard/activity-log.service')
  const { ConflictError } = require('@/errors/AppError')

  beforeEach(() => {
    jest.clearAllMocks()
    jest.spyOn(activity, 'logAction').mockResolvedValue(undefined)
    ;(redeemStampReward as jest.Mock).mockResolvedValue({ discountAmount: 45, rewardLabel: 'Café gratis', order: {} })
  })

  it('con la marca, el esperado (en pesos) llega al canje', async () => {
    const { applyStampRewardToNewOrder } = await import('@/services/mobile/order.mobile.service')
    await applyStampRewardToNewOrder('v1', 'o1', 'rw1', 'staff9', 4500, 'PARTES')
    expect(redeemStampReward).toHaveBeenCalledWith('v1', 'o1', 'rw1', { staffId: 'staff9', calculo: 'PARTES', descuentoEsperado: 45 })
  })

  it('sin la marca el esperado se ignora (la caja vieja no cambia)', async () => {
    const { applyStampRewardToNewOrder } = await import('@/services/mobile/order.mobile.service')
    await applyStampRewardToNewOrder('v1', 'o1', 'rw1', 'staff9', 4500)
    expect((redeemStampReward as jest.Mock).mock.calls[0][3]).toEqual({ staffId: 'staff9', calculo: 'COMO_HOY' })
  })

  it('🔴 si el canje da otro monto, la venta dice cuál: código y monto nuevo, sin aplicar el premio', async () => {
    ;(redeemStampReward as jest.Mock).mockRejectedValue(
      new ConflictError('El premio ahora descuenta $30.00: revisa el cobro', 'STAMP_REWARD_AMOUNT_CHANGED', { discount: 30 }),
    )
    const { applyStampRewardToNewOrder } = await import('@/services/mobile/order.mobile.service')
    const r = await applyStampRewardToNewOrder('v1', 'o1', 'rw1', 'staff9', 4500, 'PARTES')
    expect(r).toEqual({
      applied: false,
      reason: 'El premio ahora descuenta $30.00: revisa el cobro',
      code: 'STAMP_REWARD_AMOUNT_CHANGED',
      discount: 30,
    })
  })

  it('cualquier otro rechazo responde como hoy (sin campos nuevos)', async () => {
    ;(redeemStampReward as jest.Mock).mockRejectedValue(new Error('Este premio ya fue canjeado.'))
    const { applyStampRewardToNewOrder } = await import('@/services/mobile/order.mobile.service')
    expect(await applyStampRewardToNewOrder('v1', 'o1', 'rw1', 'staff9', 4500, 'PARTES')).toEqual({
      applied: false,
      reason: 'Este premio ya fue canjeado.',
    })
  })

  it('el reintento de la venta ya creada también pasa el esperado', async () => {
    prismaMock.$queryRaw.mockResolvedValue([])
    const { ensureStampRewardOnExistingOrder } = await import('@/services/mobile/order.mobile.service')
    await ensureStampRewardOnExistingOrder('v1', 'o1', 'rw1', 'staff9', 4500, 'PARTES')
    expect(redeemStampReward).toHaveBeenLastCalledWith('v1', 'o1', 'rw1', { staffId: 'staff9', calculo: 'PARTES', descuentoEsperado: 45 })
  })
})

/**
 * Ronda 2 de Codex r1 (hz:ca384958:D2): la venta sin red que se reproduce (`isOfflineReplay: true`) YA OCURRIÓ: la cajera cobró con el
 * premio descontado. No se le exige el esperado (como el 409 de precio cambiado, que la cola nunca recibe): se canjea por el monto del
 * SERVIDOR y queda el rastro de siempre (`STAMP_REWARD_NOT_AS_CHARGED`). Si se exigiera, el premio no se aplicaría, la cuenta quedaría
 * debiendo el premio completo y el premio seguiría por cobrar.
 */
describe('Ronda 2 · la venta sin red ya ocurrió: el canje no exige lo que cobró la caja', () => {
  const { prismaMock } = require('../../../__helpers__/setup')
  const activity = require('@/services/dashboard/activity-log.service')
  const { ConflictError } = require('@/errors/AppError')
  const fuente = require('fs').readFileSync(
    require('path').join(__dirname, '../../../../src/services/mobile/order.mobile.service.ts'),
    'utf8',
  )

  beforeEach(() => {
    jest.clearAllMocks()
    jest.spyOn(activity, 'logAction').mockResolvedValue(undefined)
    ;(redeemStampReward as jest.Mock).mockResolvedValue({ discountAmount: 30, rewardLabel: 'Café gratis', order: {} })
  })

  it('🔴 réplica sin red + marca + esperado distinto ⇒ canjea por el monto del SERVIDOR, aplicado, con rastro', async () => {
    const { applyStampRewardToNewOrder } = await import('@/services/mobile/order.mobile.service')
    const r = await applyStampRewardToNewOrder('v1', 'o1', 'rw1', 'staff9', 4500, 'PARTES', true)

    const opciones = (redeemStampReward as jest.Mock).mock.calls[0][3]
    expect(opciones).toEqual({ staffId: 'staff9', calculo: 'PARTES' })
    expect('descuentoEsperado' in opciones).toBe(false)
    expect(r).toEqual({ applied: true, discountAmount: 30, rewardLabel: 'Café gratis' })
    expect(activity.logAction).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'STAMP_REWARD_NOT_AS_CHARGED',
        data: expect.objectContaining({ expectedCents: 4500, confirmedCents: 3000 }),
      }),
    )
  })

  it('🔴 el reintento de una réplica sin red tampoco exige el esperado', async () => {
    prismaMock.$queryRaw.mockResolvedValue([])
    const { ensureStampRewardOnExistingOrder } = await import('@/services/mobile/order.mobile.service')
    const r = await ensureStampRewardOnExistingOrder('v1', 'o1', 'rw1', 'staff9', 4500, 'PARTES', true)

    expect('descuentoEsperado' in (redeemStampReward as jest.Mock).mock.calls[0][3]).toBe(false)
    expect(r.applied).toBe(true)
  })

  it('venta en línea + marca + esperado distinto ⇒ sigue el rechazo de H2', async () => {
    ;(redeemStampReward as jest.Mock).mockRejectedValue(
      new ConflictError('El premio ahora descuenta $30.00: revisa el cobro', 'STAMP_REWARD_AMOUNT_CHANGED', { discount: 30 }),
    )
    const { applyStampRewardToNewOrder } = await import('@/services/mobile/order.mobile.service')
    const r = await applyStampRewardToNewOrder('v1', 'o1', 'rw1', 'staff9', 4500, 'PARTES', false)

    expect((redeemStampReward as jest.Mock).mock.calls[0][3]).toEqual({ staffId: 'staff9', calculo: 'PARTES', descuentoEsperado: 45 })
    expect(r).toMatchObject({ applied: false, code: 'STAMP_REWARD_AMOUNT_CHANGED', discount: 30 })
  })

  it('🔴 R3 (Codex r2): la creación, su reintento y el cobro con saldo deciden «réplica» con la hora de captura, no con la marca sola', () => {
    // La marca `isOfflineReplay` la manda el cuerpo; sola, una venta EN VIVO podía saltarse la guarda H2. Ahora además la hora de
    // captura legible y anterior a la llegada (`capturadaAntesDeLlegar`), la que mandan todas las colas.
    const replica = /capturadaAntesDeLlegar\(input, llegadaDeLaPeticion\(\)\)/
    const i = fuente.search(/applyStampRewardToNewOrder\(\s*venueId,\s*order\.id/)
    expect(fuente.slice(i, i + 700)).toMatch(replica)
    const j = fuente.indexOf('ensureStampRewardOnExistingOrder(', fuente.indexOf('Duplicate createOrderWithItems detected'))
    expect(fuente.slice(j, j + 500)).toMatch(replica)
    const k = fuente.search(/descuentoEsperadoDelPremio\(\s*venta\.stampRewardExpectedDiscount/)
    expect(k).toBeGreaterThan(-1)
    expect(fuente.slice(k, k + 250)).toMatch(/capturadaAntesDeLlegar\(venta, llegadaDeLaPeticion\(\)\)/)
    // Y nadie decide la excepción con la marca sola.
    expect(fuente).not.toMatch(/descuentoEsperadoDelPremio\([^)]*isOfflineReplay === true/)
  })
})

/**
 * Codex código r2 · R3 (hz:ca384958:D2): un esperado de `0` explícito es un VALOR (la caja nueva no descontó nada por el premio): se exige
 * igual que cualquier otro. `null` u omitido conserva lo pactado: no se compara.
 */
describe('R3 · el esperado en cero se compara como valor', () => {
  const activity = require('@/services/dashboard/activity-log.service')
  const { ConflictError } = require('@/errors/AppError')

  beforeEach(() => {
    jest.clearAllMocks()
    jest.spyOn(activity, 'logAction').mockResolvedValue(undefined)
    ;(redeemStampReward as jest.Mock).mockResolvedValue({ discountAmount: 30, rewardLabel: 'Café gratis', order: {} })
  })

  it('🔴 en línea con la marca y esperado 0 ⇒ el canje lo exige (y si descuenta otra cosa, no se aplica)', async () => {
    ;(redeemStampReward as jest.Mock).mockRejectedValue(
      new ConflictError('El premio ahora descuenta $30.00: revisa el cobro', 'STAMP_REWARD_AMOUNT_CHANGED', { discount: 30 }),
    )
    const { applyStampRewardToNewOrder } = await import('@/services/mobile/order.mobile.service')
    const r = await applyStampRewardToNewOrder('v1', 'o1', 'rw1', 'staff9', 0, 'PARTES')

    expect((redeemStampReward as jest.Mock).mock.calls[0][3]).toEqual({ staffId: 'staff9', calculo: 'PARTES', descuentoEsperado: 0 })
    expect(r).toMatchObject({ applied: false, code: 'STAMP_REWARD_AMOUNT_CHANGED', discount: 30 })
  })

  it('null u omitido: no se compara (lo pactado)', async () => {
    const { applyStampRewardToNewOrder } = await import('@/services/mobile/order.mobile.service')
    await applyStampRewardToNewOrder('v1', 'o1', 'rw1', 'staff9', null, 'PARTES')
    await applyStampRewardToNewOrder('v1', 'o1', 'rw1', 'staff9', undefined, 'PARTES')
    for (const llamada of (redeemStampReward as jest.Mock).mock.calls) expect('descuentoEsperado' in llamada[3]).toBe(false)
  })

  it('🔴 réplica sin red con esperado 0 y el servidor descuenta $30 ⇒ se aplica y queda el rastro, como cualquier diferencia', async () => {
    const { applyStampRewardToNewOrder } = await import('@/services/mobile/order.mobile.service')
    const r = await applyStampRewardToNewOrder('v1', 'o1', 'rw1', 'staff9', 0, 'PARTES', true)

    expect('descuentoEsperado' in (redeemStampReward as jest.Mock).mock.calls[0][3]).toBe(false)
    expect(r.applied).toBe(true)
    expect(activity.logAction).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'STAMP_REWARD_NOT_AS_CHARGED',
        data: expect.objectContaining({ expectedCents: 0, confirmedCents: 3000 }),
      }),
    )
  })
})

describe('D7 · lo que falta cobrar de una venta con premio (hz:ca384958:D7)', () => {
  // La caja cobra lo que el SERVIDOR dice que falta, y le suma SU propina. No se lee `Order.total`: tras el canje sale sin propina
  // y sin el canje sale con ella. Café $45 gratis + pan $60 con «Pan del día» de $20 en la base: la venta vale $40.
  const { prismaMock } = require('../../../__helpers__/setup')
  const fila = (extra: Record<string, unknown> = {}) => ({
    subtotal: 105,
    discountAmount: 65,
    serviceChargeAmount: 0,
    contratoDePrecio: 'IVA_INCLUIDO',
    taxAmount: 0,
    status: 'PENDING',
    paymentStatus: 'PENDING',
    thirdPartyCashDue: null,
    cashTipDue: null,
    // la propina de la orden NO cuenta: la de este cobro la pone la caja
    tipAmount: 10,
    payments: [],
    ...extra,
  })

  beforeEach(() => jest.clearAllMocks())

  it('🔴 premio aplicado: falta $40, sin la propina de la orden', async () => {
    prismaMock.order.findFirst.mockResolvedValue(fila())
    const { faltaDeLaVenta } = await import('@/services/mobile/order.mobile.service')
    expect(await faltaDeLaVenta('v1', 'o1')).toBe(40)
    expect(prismaMock.order.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'o1', venueId: 'v1' } }))
  })

  it('premio no aplicado (sólo el pan con su descuento): falta $85', async () => {
    prismaMock.order.findFirst.mockResolvedValue(fila({ discountAmount: 20 }))
    const { faltaDeLaVenta } = await import('@/services/mobile/order.mobile.service')
    expect(await faltaDeLaVenta('v1', 'o1')).toBe(85)
  })

  it('🔴 con un abono intermedio de $0.50 + $0.25 de propina: falta $39.50 (Codex r2 #1)', async () => {
    prismaMock.order.findFirst.mockResolvedValue(
      fila({
        payments: [
          { amount: 0.5, tipAmount: 0.25, type: 'REGULAR', reopenedAmount: null, reopenedTipAmount: null, thirdPartyCashAmount: null },
        ],
      }),
    )
    const { faltaDeLaVenta } = await import('@/services/mobile/order.mobile.service')
    expect(await faltaDeLaVenta('v1', 'o1')).toBe(39.5)
  })

  it('un descuento mayor que la venta: falta $0, nunca negativo', async () => {
    prismaMock.order.findFirst.mockResolvedValue(fila({ discountAmount: 200 }))
    const { faltaDeLaVenta } = await import('@/services/mobile/order.mobile.service')
    expect(await faltaDeLaVenta('v1', 'o1')).toBe(0)
  })

  it('sin la orden, no hay número (la caja sigue como hoy)', async () => {
    prismaMock.order.findFirst.mockResolvedValue(null)
    const { faltaDeLaVenta } = await import('@/services/mobile/order.mobile.service')
    expect(await faltaDeLaVenta('v1', 'o1')).toBeUndefined()
  })

  it('🔴 Codex r4 #8: si la lectura falla, no hay número y NO lanza (la venta ya se creó: la respuesta con su folio sale igual)', async () => {
    prismaMock.order.findFirst.mockRejectedValue(new Error('conexión perdida'))
    const { faltaDeLaVenta } = await import('@/services/mobile/order.mobile.service')
    await expect(faltaDeLaVenta('v1', 'o1')).resolves.toBeUndefined()
  })

  it('🔴 LAS DOS salidas (crear y reintento con la misma llave) mandan `amountDue` dentro de `stampReward`', () => {
    const fuente: string = require('fs').readFileSync(
      require('path').join(__dirname, '../../../../src/services/mobile/order.mobile.service.ts'),
      'utf8',
    )
    const crear = fuente.slice(fuente.indexOf('// Flatten and return response'), fuente.indexOf('// Flatten and return response') + 500)
    // D7 B: la venta revisada ya trae lo que falta de su transacción; la de una caja de hoy lo lee.
    expect(crear).toMatch(
      /stampReward: \{ \.\.\.stampReward, amountDue: \(await faltaDeLaVenta\(venueId, order\.id\)\) \?\? created\.revisado\?\.falta \}/,
    )
    const reintento = fuente.slice(fuente.indexOf('async function responderConOrdenExistente'))
    expect(reintento.slice(0, 2600)).toMatch(/stampReward: \{ \.\.\.stampReward, amountDue: await faltaDeLaVenta\(venueId, orden\.id\) \}/)
  })
})

/**
 * D7 B (hz:ca384958:D7): la caja nueva manda el total que vio el cliente (`stampRewardExpectedTotal`, centavos, sin propina) y el
 * SERVIDOR revisa ANTES de crear. Aquí las piezas puras; el recorrido completo está en
 * `tests/integration/mobile/totalConPremio.http.integration.test.ts`.
 */
describe('D7 B · revisar el total de una venta con premio antes de crearla', () => {
  const cuerpo = (extra: Record<string, unknown>) => ({
    staffId: 'staff-1',
    items: [{ productId: 'cafe', quantity: 1 }],
    stampRewardId: 'rw-1',
    stampRewardAware: true,
    ...extra,
  })
  const leer = (extra: Record<string, unknown>) => {
    const { leerVentaDeMostrador } = require('@/controllers/mobile/order.mobile.controller')
    const r = leerVentaDeMostrador(cuerpo(extra), { conPropinaDeOrden: true, venueId: 'v1', usuario: 'staff-1' })
    if ('error' in r) throw new Error(r.error)
    return r.input.stampRewardExpectedTotal
  }

  it('el controlador lee el campo sólo como entero ≥ 0; lo demás es null', () => {
    expect(leer({ stampRewardExpectedTotal: 5000 })).toBe(5000)
    expect(leer({ stampRewardExpectedTotal: 0 })).toBe(0)
    for (const malo of ['5000', -1, 50.5, Number.NaN, null, true]) expect(leer({ stampRewardExpectedTotal: malo })).toBeNull()
    expect(leer({})).toBeNull()
  })

  it('sólo se revisa con premio, con el campo y fuera de la réplica sin red', async () => {
    const { revisionDelTotal } = await import('@/services/mobile/order.mobile.service')
    expect(revisionDelTotal({ stampRewardId: 'rw-1', stampRewardExpectedTotal: 5000 }, false)).toEqual({
      rewardId: 'rw-1',
      esperadoCents: 5000,
      calculo: 'COMO_HOY',
    })
    expect(revisionDelTotal({ stampRewardId: 'rw-1', stampRewardExpectedTotal: 5000, stampRewardPartsAware: true }, false)).toMatchObject({
      calculo: 'PARTES',
    })
    expect(revisionDelTotal({ stampRewardId: null, stampRewardExpectedTotal: 5000 }, false)).toBeNull()
    expect(revisionDelTotal({ stampRewardId: 'rw-1', stampRewardExpectedTotal: null }, false)).toBeNull()
    expect(revisionDelTotal({ stampRewardId: 'rw-1' }, false)).toBeNull()
    expect(revisionDelTotal({ stampRewardId: 'rw-1', stampRewardExpectedTotal: 5000 }, true)).toBeNull()
  })

  it('los números del 409 van en pesos, los descuentos con su definición vigente y los precios sólo si hay', async () => {
    const { Prisma } = require('@prisma/client')
    const { detallesDelTotalCambiado } = await import('@/services/mobile/order.mobile.service')
    const d = detallesDelTotalCambiado({
      falta: new Prisma.Decimal('40.005'),
      esperadoCents: 5000,
      stampReward: { applied: true, discount: 45 },
      descuentos: [{ id: 'd1', name: 'Pan del día', type: 'FIXED_AMOUNT', value: new Prisma.Decimal(20), maxDiscountAmount: null }],
      cambiosDePrecio: [],
    })
    expect(d).toEqual({
      amountDue: 40.01,
      expectedTotal: 50,
      stampReward: { applied: true, discount: 45 },
      discounts: [{ id: 'd1', name: 'Pan del día', type: 'FIXED_AMOUNT', value: 20, maxDiscountAmount: null }],
    })
    const conPrecio = detallesDelTotalCambiado({
      falta: new Prisma.Decimal(85),
      esperadoCents: 5500,
      stampReward: { applied: false, reason: 'Este premio ya venció.', code: 'X' },
      descuentos: [
        { id: 'd1', name: null, type: 'PERCENTAGE', value: new Prisma.Decimal('12.5'), maxDiscountAmount: new Prisma.Decimal(30) },
      ],
      cambiosDePrecio: [{ productId: 'p', productName: 'Pan', displayedUnitPriceCents: 6000, unitPriceCents: 5500 } as never],
    })
    expect(conPrecio.priceChanges).toHaveLength(1)
    expect(conPrecio.discounts).toEqual([{ id: 'd1', name: null, type: 'PERCENTAGE', value: 12.5, maxDiscountAmount: 30 }])
  })
})
