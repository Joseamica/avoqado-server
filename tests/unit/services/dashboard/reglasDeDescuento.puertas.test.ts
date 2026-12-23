/**
 * D14 v2 (5-nov-2026): cada puerta que escribe alcance o límites llama a la regla única y escribe con la protección de dos
 * ediciones. Un caso por hallazgo de Codex r1–r5 que pasa por una puerta (la regla en sí: reglasDeDescuento.test.ts).
 */
import { Request, Response } from 'express'
import { prismaMock } from '../../../__helpers__/setup'
import * as movilDescuentos from '../../../../src/controllers/mobile/discount.mobile.controller'
import * as movilCupones from '../../../../src/controllers/mobile/coupon.mobile.controller'
import {
  assignDiscountToCustomer,
  cloneDiscount,
  createDiscount,
  updateDiscount,
} from '../../../../src/services/dashboard/discount.dashboard.service'
import { bulkGenerateCouponCodes, createCouponCode, updateCouponCode } from '../../../../src/services/dashboard/coupon.dashboard.service'
import { createDiscountBodySchema, updateDiscountBodySchema } from '../../../../src/schemas/dashboard/discount.schema'
import { createCouponBodySchema, updateCouponBodySchema } from '../../../../src/schemas/dashboard/coupon.schema'
import {
  CAMBIO_CRUZADO,
  FALTA_EL_VALOR,
  FORMA_INVALIDA,
  LIMITE_INVALIDO,
  RANGO_AL_REVES,
  SIN_CATEGORIAS,
} from '../../../../src/services/dashboard/reglasDeDescuento'

jest.mock('../../../../src/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))

const descuento = (o: Record<string, unknown> = {}) =>
  ({
    id: 'd1',
    venueId: 'v1',
    name: 'Pan',
    type: 'PERCENTAGE',
    value: 10,
    scope: 'ORDER',
    targetCategoryIds: [],
    maxTotalUses: null,
    maxUsesPerCustomer: null,
    minPurchaseAmount: null,
    maxDiscountAmount: null,
    getDiscountPercent: null,
    ...o,
  }) as any
const p2025 = Object.assign(new Error('No record'), { code: 'P2025' })

const respuesta = () => {
  const res: any = {}
  res.status = jest.fn().mockReturnValue(res)
  res.json = jest.fn().mockReturnValue(res)
  return res as Response & { status: jest.Mock; json: jest.Mock }
}
const pedido = (body: any, params: any = { venueId: 'v1' }) =>
  ({ params, body, authContext: { staffVenueId: 'sv1' } }) as unknown as Request
const editar = { venueId: 'v1', discountId: 'd1' }

describe('Apps (ANDROID e iOS) · descuentos', () => {
  it('🔴 r1 #2: crear «Categorías» sin lista (iOS) o con [] → 400 en español, no se crea', async () => {
    for (const body of [{ scope: 'CATEGORY' }, { scope: 'CATEGORY', targetCategoryIds: [] }]) {
      const res = respuesta()
      await movilDescuentos.createDiscount(pedido({ name: 'Pan', type: 'PERCENTAGE', value: 10, ...body }), res)
      expect(res.status).toHaveBeenCalledWith(400)
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ message: SIN_CATEGORIAS }))
    }
    expect(prismaMock.discount.create).not.toHaveBeenCalled()
  })

  it('🔴 r2 #2 y r3 #1: `{ set: [] }` o `{ set: "CATEGORY" }` → 400 de formato', async () => {
    prismaMock.discount.findFirst.mockResolvedValue(descuento())
    for (const body of [{ targetCategoryIds: { set: [] } }, { scope: { set: 'CATEGORY' } }]) {
      const res = respuesta()
      await movilDescuentos.updateDiscount(pedido(body, editar), res)
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ message: FORMA_INVALIDA }))
    }
    expect(prismaMock.discount.update).not.toHaveBeenCalled()
  })

  it('🔴 r4 #1: iOS apaga uno viejo «Categorías» sin categorías reenviando sólo `scope` → se guarda', async () => {
    prismaMock.discount.findFirst.mockResolvedValue(descuento({ scope: 'CATEGORY' }))
    prismaMock.discount.update.mockResolvedValue(descuento({ scope: 'CATEGORY', active: false }))
    const res = respuesta()
    await movilDescuentos.updateDiscount(pedido({ name: 'Pan', type: 'PERCENTAGE', scope: 'CATEGORY', active: false }, editar), res)
    expect(res.status).not.toHaveBeenCalled() // 200 por res.json directo
    expect(prismaMock.discount.update).toHaveBeenCalled()
  })

  it('🔴 r4 #2: límites 0 o -1 al crear → 400', async () => {
    for (const body of [{ maxTotalUses: 0 }, { maxUsesPerCustomer: -1 }]) {
      const res = respuesta()
      await movilDescuentos.createDiscount(pedido({ name: 'Pan', type: 'PERCENTAGE', value: 10, ...body }), res)
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ message: LIMITE_INVALIDO }))
    }
  })

  it('🔴 r5 #1: reenviar `scope` igual escribe con la protección; si otro lo cambió en medio → 409 en español', async () => {
    prismaMock.discount.findFirst.mockResolvedValue(descuento({ scope: 'CATEGORY', targetCategoryIds: ['c1'] }))
    prismaMock.discount.update.mockRejectedValue(p2025)
    const res = respuesta()
    await movilDescuentos.updateDiscount(pedido({ scope: 'CATEGORY', name: 'A' }, editar), res)
    expect(prismaMock.discount.update.mock.calls[0][0].where).toEqual(
      expect.objectContaining({ id: 'd1', scope: 'CATEGORY', targetCategoryIds: { equals: ['c1'] } }),
    )
    expect(res.status).toHaveBeenCalledWith(409)
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ message: CAMBIO_CRUZADO }))
  })
})

describe('Apps · cupones', () => {
  it('🔴 r4 #2: crear con 0 usos (ANDROID manda lo escrito) → 400', async () => {
    const res = respuesta()
    await movilCupones.createCoupon(pedido({ discountId: 'd1', code: 'PAN10', maxUses: 0 }), res)
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ message: LIMITE_INVALIDO }))
    expect(prismaMock.couponCode.create).not.toHaveBeenCalled()
  })

  it('editar reenviando el 0 viejo pasa (con protección); cambiar a -1 no', async () => {
    prismaMock.couponCode.findFirst.mockResolvedValue({ id: 'k1', code: 'PAN10', maxUses: 0, maxUsesPerCustomer: null } as any)
    const r1 = respuesta()
    await movilCupones.updateCoupon(pedido({ maxUsesPerCustomer: -1 }, { venueId: 'v1', couponId: 'k1' }), r1)
    expect(r1.json).toHaveBeenCalledWith(expect.objectContaining({ message: LIMITE_INVALIDO }))

    prismaMock.couponCode.update.mockResolvedValue({ id: 'k1', code: 'PAN10', maxUses: 0, discount: { value: 10 } } as any)
    await movilCupones.updateCoupon(pedido({ maxUses: 0, active: false }, { venueId: 'v1', couponId: 'k1' }), respuesta())
    expect(prismaMock.couponCode.update.mock.calls[0][0].where).toEqual({ id: 'k1', maxUses: 0, maxUsesPerCustomer: null })
  })
})

describe('Panel y MCP · servicios', () => {
  it('🔴 r1 #1: editar parcial que deja «Categorías» vacía → 400', async () => {
    prismaMock.discount.findFirst.mockResolvedValue(descuento({ scope: 'CATEGORY', targetCategoryIds: ['c1'] }))
    await expect(updateDiscount('v1', 'd1', { targetCategoryIds: [] } as any)).rejects.toThrow(SIN_CATEGORIAS)
    prismaMock.discount.findFirst.mockResolvedValue(descuento())
    await expect(updateDiscount('v1', 'd1', { scope: 'CATEGORY' } as any)).rejects.toThrow(SIN_CATEGORIAS)
    expect(prismaMock.discount.update).not.toHaveBeenCalled()
  })

  it('crear (panel y MCP): «Categorías» sin categorías o límite 0 → 400', async () => {
    await expect(createDiscount('v1', { name: 'P', type: 'PERCENTAGE', value: 10, scope: 'CATEGORY' } as any)).rejects.toThrow(
      SIN_CATEGORIAS,
    )
    await expect(createDiscount('v1', { name: 'P', type: 'PERCENTAGE', value: 10, maxTotalUses: 0 } as any)).rejects.toThrow(
      LIMITE_INVALIDO,
    )
  })

  it('🔴 r2 #1 y r5 #2: «Duplicar» uno sin categorías o con límite 0/-1 → 400 «No se puede duplicar», no se crea', async () => {
    for (const viejo of [descuento({ scope: 'CATEGORY' }), descuento({ maxTotalUses: 0 }), descuento({ maxUsesPerCustomer: -1 })]) {
      prismaMock.discount.findFirst.mockResolvedValue(viejo)
      await expect(cloneDiscount('v1', 'd1')).rejects.toThrow(/^No se puede duplicar: /)
    }
    expect(prismaMock.discount.create).not.toHaveBeenCalled()
  })

  it('🔴 r5 #4 y r3 #2: reenviar CATEGORY + [] igual a lo guardado (apagar uno viejo) → se guarda', async () => {
    prismaMock.discount.findFirst.mockResolvedValue(descuento({ scope: 'CATEGORY' }))
    prismaMock.discount.update.mockResolvedValue(descuento({ scope: 'CATEGORY', active: false }))
    await updateDiscount('v1', 'd1', { scope: 'CATEGORY', targetCategoryIds: [], active: false } as any)
    // Lista vacía guardada: la protección acepta [] o NULL en la base (Codex, diseño #1)
    expect(prismaMock.discount.update.mock.calls[0][0].where).toEqual(
      expect.objectContaining({ OR: [{ targetCategoryIds: { equals: [] } }, { targetCategoryIds: { equals: null } }] }),
    )
  })

  it('🔴 r5 #3: reenviar un 0 viejo igual → se guarda; 🔴 r4 #3: null = sin límite', async () => {
    prismaMock.discount.findFirst.mockResolvedValue(descuento({ maxTotalUses: 0, maxUsesPerCustomer: 5 }))
    prismaMock.discount.update.mockResolvedValue(descuento())
    await updateDiscount('v1', 'd1', { maxTotalUses: 0, maxUsesPerCustomer: null, name: 'Otro' } as any)
    expect(prismaMock.discount.update.mock.calls[0][0].data).toEqual(
      expect.objectContaining({ maxTotalUses: 0, maxUsesPerCustomer: null, name: 'Otro' }),
    )
  })

  it('🔴 r2 #3 y r5 #1: otra edición en medio → 409 en español', async () => {
    prismaMock.discount.findFirst.mockResolvedValue(descuento({ scope: 'CATEGORY', targetCategoryIds: ['c1'] }))
    prismaMock.discount.update.mockRejectedValue(p2025)
    await expect(updateDiscount('v1', 'd1', { scope: 'CATEGORY', name: 'A' } as any)).rejects.toMatchObject({
      statusCode: 409,
      message: CAMBIO_CRUZADO,
    })
  })

  it('un cambio que no manda la regla escribe sólo por id (no hay 409 falso)', async () => {
    prismaMock.discount.findFirst.mockResolvedValue(descuento())
    prismaMock.discount.update.mockResolvedValue(descuento({ active: false }))
    await updateDiscount('v1', 'd1', { active: false } as any)
    expect(prismaMock.discount.update.mock.calls[0][0].where).toEqual({ id: 'd1' })
  })

  it('cupones del panel y del MCP: crear, editar y generar en lote con 0 → 400', async () => {
    prismaMock.discount.findFirst.mockResolvedValue(descuento())
    await expect(createCouponCode('v1', { discountId: 'd1', code: 'PAN10', maxUses: 0 } as any)).rejects.toThrow(LIMITE_INVALIDO)
    await expect(bulkGenerateCouponCodes('v1', { discountId: 'd1', quantity: 2, maxUsesPerCode: 0 } as any)).rejects.toThrow(
      LIMITE_INVALIDO,
    )
    prismaMock.couponCode.findFirst.mockResolvedValue({ id: 'k1', code: 'PAN10', maxUses: 5, maxUsesPerCustomer: null } as any)
    await expect(updateCouponCode('v1', 'k1', { maxUses: 0 } as any)).rejects.toThrow(LIMITE_INVALIDO)
  })

  it('cupón del panel: vaciar el límite (null) se guarda con protección; otra edición en medio → 409', async () => {
    prismaMock.couponCode.findFirst.mockResolvedValue({ id: 'k1', code: 'PAN10', maxUses: 5, maxUsesPerCustomer: null } as any)
    prismaMock.couponCode.update.mockRejectedValue(p2025)
    await expect(updateCouponCode('v1', 'k1', { maxUses: null } as any)).rejects.toMatchObject({ statusCode: 409 })
    expect(prismaMock.couponCode.update.mock.calls[0][0].where).toEqual({ id: 'k1', maxUses: 5, maxUsesPerCustomer: null })
  })

  it('🔴 diseño #2: reactivar una asignación sin mandar el límite no lo reescribe', async () => {
    prismaMock.discount.findFirst.mockResolvedValue(descuento())
    prismaMock.customer.findFirst.mockResolvedValue({ id: 'cu1' } as any)
    prismaMock.customerDiscount.findUnique.mockResolvedValue({ id: 'a1', maxUses: 5, validFrom: null, validUntil: null } as any)
    prismaMock.customerDiscount.update.mockResolvedValue({ id: 'a1' } as any)
    await assignDiscountToCustomer('v1', 'd1', 'cu1')
    const llamada = prismaMock.customerDiscount.update.mock.calls[0][0]
    expect(llamada.where).toEqual({ id: 'a1' })
    expect(llamada.data).not.toHaveProperty('maxUses')
  })
})

describe('Zod del panel · sólo forma, en español', () => {
  const crear = { name: 'P', type: 'PERCENTAGE', value: 10 }

  // hz:ca356e9f:D2: el formulario esconde «Valor» en una cortesía, así que no lo manda (o manda lo que quedó escrito antes).
  it.each([[undefined], [null], [-5], [30], ['30']])('🔴 crear una cortesía con value %p → pasa y vale 100', value => {
    const r = createDiscountBodySchema.safeParse({ name: 'Cumpleaños', type: 'COMP', value })
    expect(r.success && r.data.value).toBe(100)
  })

  it('porcentaje y monto fijo sin valor siguen dando el error en español', () => {
    for (const type of ['PERCENTAGE', 'FIXED_AMOUNT'])
      expect(JSON.stringify(createDiscountBodySchema.safeParse({ name: 'P', type }))).toContain('Falta: el valor del descuento')
  })

  it('una cortesía sigue pasando por las demás reglas, y un cuerpo raro no truena', () => {
    const horario = createDiscountBodySchema.safeParse({ name: 'C', type: 'COMP', timeFrom: '10:00' })
    expect(JSON.stringify(horario)).toContain('El horario necesita hora de inicio y hora de fin')
    for (const cuerpo of [undefined, null, 'COMP', []]) expect(createDiscountBodySchema.safeParse(cuerpo).success).toBe(false)
  })

  it('🔴 r1 #3: un 0 llega al servicio (que responde en español), no sale el inglés de Zod', () => {
    expect(createDiscountBodySchema.safeParse({ ...crear, maxTotalUses: 0 }).success).toBe(true)
    expect(createCouponBodySchema.safeParse({ discountId: 'd1', code: 'PAN10', maxUses: 0 }).success).toBe(true)
    const r = createDiscountBodySchema.safeParse({ ...crear, maxTotalUses: 1.5 })
    expect(r.success).toBe(false)
    expect(JSON.stringify(r)).toContain('El límite de usos debe ser un número entero')
  })

  it('🔴 D14 v2 r1 #2: formas raras (`{ set: [] }`, alcance inválido) salen en español', () => {
    const lista = updateDiscountBodySchema.safeParse({ targetCategoryIds: { set: [] } })
    const alcance = updateDiscountBodySchema.safeParse({ scope: 'NADA' })
    expect(JSON.stringify(lista)).toContain('Las categorías deben ser una lista')
    expect(JSON.stringify(alcance)).toContain('El alcance del descuento no es válido')
  })

  it('🔴 r5 #4: editar CATEGORY + [] (igual a lo guardado) pasa el esquema; null en límites también', () => {
    expect(updateDiscountBodySchema.safeParse({ scope: 'CATEGORY', targetCategoryIds: [], active: false }).success).toBe(true)
    expect(updateDiscountBodySchema.safeParse({ maxTotalUses: null }).success).toBe(true)
    expect(updateCouponBodySchema.safeParse({ maxUses: null }).success).toBe(true)
  })
})

/**
 * D37 (21-nov-2026): el panel manda sólo la fecha que la persona cambió. Si otra persona movió la otra en medio, el RESULTADO puede
 * quedar al revés (el cupón nunca aplicaría): cada puerta lo rechaza con un mensaje en español (Codex D37 r1 #3 y r2 #2).
 */
describe('Vigencia al revés (D37) · cada puerta', () => {
  const del18al20 = { validFrom: new Date('2026-12-18T06:00:00.000Z'), validUntil: new Date('2026-12-21T05:59:59.999Z') }
  const cupon = (o: Record<string, unknown> = {}) =>
    ({ id: 'k1', code: 'PAN10', maxUses: null, maxUsesPerCustomer: null, ...del18al20, ...o }) as any

  it('panel: editar un cupón o un descuento dejándolo al revés → 400 y no se escribe', async () => {
    prismaMock.couponCode.findFirst.mockResolvedValue(cupon())
    await expect(updateCouponCode('v1', 'k1', { validUntil: new Date('2026-12-13T05:59:59.999Z') } as any)).rejects.toThrow(RANGO_AL_REVES)
    prismaMock.discount.findFirst.mockResolvedValue(descuento(del18al20))
    await expect(updateDiscount('v1', 'd1', { validUntil: new Date('2026-12-13T05:59:59.999Z') } as any)).rejects.toThrow(RANGO_AL_REVES)
    expect(prismaMock.couponCode.update).not.toHaveBeenCalled()
    expect(prismaMock.discount.update).not.toHaveBeenCalled()
  })

  it('panel: crear un cupón o generar en lote al revés → 400', async () => {
    prismaMock.discount.findFirst.mockResolvedValue(descuento())
    const alReves = { validFrom: new Date('2026-12-20T06:00:00Z'), validUntil: new Date('2026-12-13T05:59:59Z') }
    await expect(createCouponCode('v1', { discountId: 'd1', code: 'PAN10', ...alReves } as any)).rejects.toThrow(RANGO_AL_REVES)
    await expect(bulkGenerateCouponCodes('v1', { discountId: 'd1', quantity: 2, ...alReves } as any)).rejects.toThrow(RANGO_AL_REVES)
  })

  it('apps: editar un cupón o un descuento dejándolo al revés → 400', async () => {
    prismaMock.couponCode.findFirst.mockResolvedValue(cupon())
    const r1 = respuesta()
    await movilCupones.updateCoupon(pedido({ validUntil: '2026-12-12' }, { venueId: 'v1', couponId: 'k1' }), r1)
    expect(r1.json).toHaveBeenCalledWith(expect.objectContaining({ message: RANGO_AL_REVES }))
    prismaMock.discount.findFirst.mockResolvedValue(descuento(del18al20))
    const r2 = respuesta()
    await movilDescuentos.updateDiscount(pedido({ validUntil: '2026-12-12' }, editar), r2)
    expect(r2.json).toHaveBeenCalledWith(expect.objectContaining({ message: RANGO_AL_REVES }))
    expect(prismaMock.couponCode.update).not.toHaveBeenCalled()
    expect(prismaMock.discount.update).not.toHaveBeenCalled()
  })

  it('🔴 Codex D37 r3 #1: panel y apps escriben la fecha sólo si las dos siguen como se leyeron; otro guardado en medio → 409', async () => {
    prismaMock.couponCode.findFirst.mockResolvedValue(cupon())
    prismaMock.couponCode.update.mockRejectedValue(p2025)
    await expect(updateCouponCode('v1', 'k1', { validUntil: new Date('2026-12-30T05:59:59.999Z') } as any)).rejects.toMatchObject({
      statusCode: 409,
      message: CAMBIO_CRUZADO,
    })
    expect(prismaMock.couponCode.update.mock.calls[0][0].where).toEqual(expect.objectContaining(del18al20))

    const r = respuesta()
    await movilCupones.updateCoupon(pedido({ validUntil: '2026-12-30' }, { venueId: 'v1', couponId: 'k1' }), r)
    expect(r.status).toHaveBeenCalledWith(409)
    expect(prismaMock.couponCode.update.mock.calls[1][0].where).toEqual(expect.objectContaining(del18al20))
  })

  it('🔴 Codex D37 r3 #2: la app manda validUntil 0 para quitar el fin → se guarda sin fin, no 400', async () => {
    prismaMock.couponCode.findFirst.mockResolvedValue(cupon())
    prismaMock.couponCode.update.mockResolvedValue({ id: 'k1', code: 'PAN10', discount: { value: 10 } } as any)
    const r = respuesta()
    await movilCupones.updateCoupon(pedido({ validUntil: 0 }, { venueId: 'v1', couponId: 'k1' }), r)
    expect(r.status).not.toHaveBeenCalledWith(400)
    expect(prismaMock.couponCode.update.mock.calls[0][0].data).toEqual(expect.objectContaining({ validUntil: null }))
  })

  it('«Duplicar» uno al revés → «No se puede duplicar»', async () => {
    prismaMock.discount.findFirst.mockResolvedValue(
      descuento({ validFrom: new Date('2026-12-20T06:00:00Z'), validUntil: new Date('2026-12-13T05:59:59Z') }),
    )
    await expect(cloneDiscount('v1', 'd1')).rejects.toThrow(/^No se puede duplicar: /)
  })
})

describe('hz:ca356e9f:D1 · «Cortesía» siempre guarda 100, también al editar (panel y apps)', () => {
  const puertas: Array<[string, (body: any) => Promise<unknown>]> = [
    ['panel', body => updateDiscount('v1', 'd1', body)],
    ['apps', body => movilDescuentos.updateDiscount(pedido(body, editar), respuesta())],
  ]
  const guardado = async (puerta: (body: any) => Promise<unknown>, viejo: any, body: any) => {
    prismaMock.discount.findFirst.mockResolvedValue(viejo)
    prismaMock.discount.update.mockResolvedValue(viejo)
    await puerta(body)
    return prismaMock.discount.update.mock.calls[0][0].data
  }
  const fijo = descuento({ type: 'FIXED_AMOUNT', value: 50 })
  const cortesia = descuento({ type: 'COMP', value: 100 })

  it.each(puertas)('%s: un fijo de $50 vuelto «Cortesía» guarda 100, mande o no su número viejo', async (_n, puerta) => {
    expect(await guardado(puerta, fijo, { type: 'COMP', value: 50 })).toEqual({ type: 'COMP', value: 100 })
    prismaMock.discount.update.mockClear()
    expect(await guardado(puerta, fijo, { type: 'COMP' })).toEqual({ type: 'COMP', value: 100 })
  })

  // Codex r2 #1 y r3 #1: el panel esconde el número de una cortesía; quien manda sólo un número abrió el descuento antes de que lo
  // fuera. También con 100: quien escribió $100 fijos no pidió regalar la cuenta.
  it.each([30, 100])('🔴 mandar sólo un número (%s) a una cortesía → 400, no un «guardado» que regala todo', async value => {
    prismaMock.discount.findFirst.mockResolvedValue(cortesia)
    await expect(updateDiscount('v1', 'd1', { value } as any)).rejects.toThrow(FALTA_EL_VALOR)
    const res = respuesta()
    await movilDescuentos.updateDiscount(pedido({ value }, editar), res)
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ message: FALTA_EL_VALOR }))
    expect(prismaMock.discount.update).not.toHaveBeenCalled()
  })
  it.each(puertas)('%s: a una cortesía, el tipo con su número sí pasa', async (_n, puerta) => {
    expect(await guardado(puerta, cortesia, { type: 'COMP', value: 100 })).toEqual({ type: 'COMP', value: 100 })
    prismaMock.discount.update.mockClear()
    expect(await guardado(puerta, cortesia, { type: 'FIXED_AMOUNT', value: 100 })).toEqual({ type: 'FIXED_AMOUNT', value: 100 })
  })

  it.each(puertas)('%s: de «Cortesía» a fijo guarda el número nuevo', async (_n, puerta) => {
    expect(await guardado(puerta, cortesia, { type: 'FIXED_AMOUNT', value: 30 })).toEqual({ type: 'FIXED_AMOUNT', value: 30 })
  })

  // Si otra persona la vuelve fijo en ese instante, un 100 de más sería un descuento de $100.
  it.each(puertas)('%s: cambiar sólo el nombre de una cortesía no escribe el número', async (_n, puerta) => {
    expect(await guardado(puerta, cortesia, { name: 'Casa' })).toEqual({ name: 'Casa' })
  })

  it('🔴 Codex r1 #1: tipo y número se escriben sólo si siguen como se leyeron; otro guardado en medio → 409', async () => {
    prismaMock.discount.findFirst.mockResolvedValue(fijo)
    prismaMock.discount.update.mockRejectedValue(p2025)
    for (const cambio of [{ value: 30 }, { type: 'COMP' }]) {
      prismaMock.discount.update.mockClear()
      await expect(updateDiscount('v1', 'd1', cambio as any)).rejects.toMatchObject({ statusCode: 409, message: CAMBIO_CRUZADO })
      expect(prismaMock.discount.update.mock.calls[0][0].where).toEqual({ id: 'd1', type: 'FIXED_AMOUNT', value: 50 })
      const res = respuesta()
      await movilDescuentos.updateDiscount(pedido(cambio, editar), res)
      expect(res.status).toHaveBeenCalledWith(409)
      expect(prismaMock.discount.update.mock.calls[1][0].where).toEqual({ id: 'd1', type: 'FIXED_AMOUNT', value: 50 })
    }
  })

  it('🔴 Codex r1 #2: dejar de ser cortesía sin decir el número → 400; nunca hereda el 100', async () => {
    prismaMock.discount.findFirst.mockResolvedValue(cortesia)
    await expect(updateDiscount('v1', 'd1', { type: 'PERCENTAGE' } as any)).rejects.toThrow(FALTA_EL_VALOR)
    const res = respuesta()
    await movilDescuentos.updateDiscount(pedido({ type: 'PERCENTAGE' }, editar), res)
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ message: FALTA_EL_VALOR }))
    expect(prismaMock.discount.update).not.toHaveBeenCalled()
  })

  it('🔴 Codex r1 #3: la ruta de las apps no acepta un tipo que no sea uno de los tres', async () => {
    prismaMock.discount.findFirst.mockResolvedValue(fijo)
    for (const type of [{ set: 'COMP' }, 'GRATIS', null]) {
      const res = respuesta()
      await movilDescuentos.updateDiscount(pedido({ type, value: 50 }, editar), res)
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ message: FORMA_INVALIDA }))
    }
    expect(prismaMock.discount.update).not.toHaveBeenCalled()
  })
})
