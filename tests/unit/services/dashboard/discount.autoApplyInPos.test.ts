/**
 * hz:3d4be3d8:D3: «se pone solo en la caja» (`autoApplyInPos`) se prende y se apaga desde el panel; las dos puertas que escriben un descuento
 * (panel y apps) cuidan al que ya está marcado, y a ése no se le da un cupón ni un cliente. La regla pura: `descuentoSoloEnLaCaja.test.ts`.
 */
import { Prisma } from '@prisma/client'
import type { Request, Response } from 'express'
import { prismaMock } from '../../../__helpers__/setup'

jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))

import * as movilCupones from '@/controllers/mobile/coupon.mobile.controller'
import * as movilDescuentos from '@/controllers/mobile/discount.mobile.controller'
import { createDiscountBodySchema, updateDiscountBodySchema } from '@/schemas/dashboard/discount.schema'
import { logAction } from '@/services/dashboard/activity-log.service'
import { bulkGenerateCouponCodes, createCouponCode, updateCouponCode } from '@/services/dashboard/coupon.dashboard.service'
import {
  assignDiscountToCustomer,
  cloneDiscount,
  createDiscount,
  getDiscountById,
  updateDiscount,
} from '@/services/dashboard/discount.dashboard.service'
import { TEXTO_NO_ENTRA_SOLO } from '@/services/shared/descuentoSoloEnLaCaja'

const D = (n: number) => new Prisma.Decimal(n)
const SIN_CUPON = 'Este descuento se pone solo en la caja. Quita «Caja» en el descuento, desde el panel, para poder darle un cupón.'
/** El de antes de los montos: mientras la puerta siga cerrada, quien lo intenta lee lo mismo (hz:2eb4740a:D14). */
const SOLO_EN_PORCENTAJE = 'Por ahora sólo un descuento en porcentaje se pone solo en la caja: éste lo escoge tu equipo al cobrar.'
const SIN_GRUPO = 'Para un grupo de clientes todavía no se pone solo en la caja: tu equipo lo escoge al cobrar.'
const SIN_CLIENTE = 'Este descuento se pone solo en la caja para todos. Quita «Caja» en el descuento para poder asignarlo a un cliente.'

/** Un % de productos que sí puede ponerse solo; `o` lo cambia. */
const fila = (o: Record<string, unknown> = {}) =>
  ({
    id: 'd1',
    venueId: 'v1',
    name: 'Martes',
    type: 'PERCENTAGE',
    value: D(20),
    scope: 'ITEM',
    targetItemIds: ['p1'],
    targetCategoryIds: [],
    minPurchaseAmount: null,
    maxDiscountAmount: null,
    maxTotalUses: null,
    maxUsesPerCustomer: null,
    minQuantity: null,
    customerGroupId: null,
    customerGroup: null,
    requiresApproval: false,
    getDiscountPercent: null,
    source: null,
    active: true,
    autoApplyInPos: false,
    couponCodes: [],
    customerDiscounts: [],
    ...o,
  }) as any

type Resultado = { status: number; message?: string; code?: string }
const porLaApp = async (accion: (req: Request, res: Response) => Promise<unknown>, params: object, body: object): Promise<Resultado> => {
  const res: any = { statusCode: 200 }
  res.status = jest.fn((n: number) => ((res.statusCode = n), res))
  res.json = jest.fn(() => res)
  await accion({ params, body, authContext: { staffVenueId: 'sv1' } } as unknown as Request, res as Response)
  const { message, code } = res.json.mock.calls[0][0]
  return { status: res.statusCode, message, code }
}
const porElPanel = async (accion: () => Promise<unknown>): Promise<Resultado> =>
  accion().then(
    () => ({ status: 200 }),
    e => ({ status: e.statusCode, message: e.message, code: e.code }),
  )

type Guardar = (body: object) => Promise<Resultado>
const crear: Guardar = body => porElPanel(() => createDiscount('v1', body as any))
const editar: Guardar = body => porElPanel(() => updateDiscount('v1', 'd1', body))
const crearEnLaApp: Guardar = body => porLaApp(movilDescuentos.createDiscount, { venueId: 'v1' }, body)
const editarEnLaApp: Guardar = body => porLaApp(movilDescuentos.updateDiscount, { venueId: 'v1', discountId: 'd1' }, body)

/** Lo que hay guardado (lo que lee la puerta y lo que lee la transacción ya con el candado) y cuántos otros hay prendidos. */
const guardado = (actual: any, { alAbrir = actual, otros = 0 } = {}) => {
  prismaMock.discount.findFirst.mockResolvedValue(alAbrir)
  prismaMock.discount.findUnique.mockResolvedValue(actual)
  prismaMock.discount.count.mockResolvedValue(otros)
  prismaMock.discount.update.mockImplementation(async ({ data }: any) => ({ ...actual, ...data }))
}
/** Los candados en el orden en que se tomaron: el del negocio (`pg_advisory_xact_lock`) y la fila del descuento. */
const candados = () =>
  prismaMock.$queryRaw.mock.calls.flatMap(([sql, ...valores]: any[]) => {
    const texto = Array.isArray(sql) ? sql.join('?') : ''
    if (texto.includes('pg_advisory_xact_lock')) return [`negocio ${valores[0]}`]
    return /FROM "Discount"[\s\S]*FOR NO KEY UPDATE/.test(texto) ? [`fila ${valores[1]}`] : []
  })

const NUEVO = { name: 'Martes', type: 'PERCENTAGE', value: 20, scope: 'ITEM', targetItemIds: ['p1'] }

beforeEach(() => {
  prismaMock.customerGroup.findFirst.mockResolvedValue({ id: 'g1' } as any)
  prismaMock.discount.count.mockResolvedValue(0)
  prismaMock.discount.create.mockImplementation(async ({ data }: any) => fila({ ...data, id: 'nuevo' }))
})

describe('Crear en el panel', () => {
  it('🔴 marcado y de toda la cuenta → 400 con el motivo, y no se crea', async () => {
    const r = await crear({ ...NUEVO, scope: 'ORDER', autoApplyInPos: true })
    expect(r).toEqual({ status: 400, message: TEXTO_NO_ENTRA_SOLO.ALCANCE, code: 'AUTO_POS_NO_APLICA' })
    expect(prismaMock.discount.create).not.toHaveBeenCalled()
  })

  it('🔴 marcado y de monto → 400 con el texto de siempre, y no se crea: la puerta sigue cerrada', async () => {
    const r = await crear({ ...NUEVO, type: 'FIXED_AMOUNT', value: 10, autoApplyInPos: true })
    expect(r).toEqual({ status: 400, message: SOLO_EN_PORCENTAJE, code: 'AUTO_POS_NO_APLICA' })
    expect(prismaMock.discount.create).not.toHaveBeenCalled()
  })

  it('🔴 marcado y para un grupo de clientes → 400 con el texto de siempre, y no se crea: la puerta sigue cerrada', async () => {
    const r = await crear({ ...NUEVO, customerGroupId: 'g1', autoApplyInPos: true })
    expect(r).toEqual({ status: 400, message: SIN_GRUPO, code: 'AUTO_POS_NO_APLICA' })
    expect(prismaMock.discount.create).not.toHaveBeenCalled()
  })

  it('marcado y sin condiciones → se guarda marcado, con el candado del negocio tomado antes de contar', async () => {
    const r = await crear({ ...NUEVO, autoApplyInPos: true })
    expect(r.message).toBeUndefined()
    expect(prismaMock.discount.create.mock.calls[0][0].data).toMatchObject({ autoApplyInPos: true, isAutomatic: false })
    expect(candados()).toEqual(['negocio automaticos:v1'])
    expect(prismaMock.discount.count).toHaveBeenCalledWith({ where: { venueId: 'v1', autoApplyInPos: true, active: true } })
    expect(prismaMock.$queryRaw.mock.invocationCallOrder.at(-1)).toBeLessThan(prismaMock.discount.count.mock.invocationCallOrder[0])
  })

  it('con 200 prendidos → 409; apagado sí se guarda, porque no cuenta', async () => {
    prismaMock.discount.count.mockResolvedValue(200)
    expect(await crear({ ...NUEVO, autoApplyInPos: true })).toEqual({
      status: 409,
      message: 'Ya tienes 200 descuentos que se ponen solos: apaga uno.',
      code: 'AUTO_POS_TOPE',
    })
    expect(prismaMock.discount.create).not.toHaveBeenCalled()
    expect((await crear({ ...NUEVO, autoApplyInPos: true, active: false })).message).toBeUndefined()
    expect(prismaMock.discount.create).toHaveBeenCalledTimes(1)
  })

  it('sin el campo → nace sin marcar, sin candado y sin contar', async () => {
    await crear({ ...NUEVO, scope: 'ORDER', isAutomatic: true })
    expect(prismaMock.discount.create.mock.calls[0][0].data).toMatchObject({ autoApplyInPos: false, isAutomatic: true })
    expect(candados()).toEqual([])
    expect(prismaMock.discount.count).not.toHaveBeenCalled()
  })
})

describe.each([
  ['panel', editar, ' Quita «Caja» para guardarlo así.'],
  ['apps', editarEnLaApp, ' Quita «Caja» en el panel para guardarlo así.'],
])('Editar uno marcado · %s', (_n, guardar, quita) => {
  it('🔴 ponerle la compra mínima → 400 con el motivo y cómo guardarlo', async () => {
    guardado(fila({ autoApplyInPos: true }))
    expect(await guardar({ minPurchaseAmount: 100 })).toEqual({
      status: 400,
      message: TEXTO_NO_ENTRA_SOLO.COMPRA_MINIMA + quita,
      code: 'AUTO_POS_NO_APLICA',
    })
    expect(prismaMock.discount.update).not.toHaveBeenCalled()
  })

  it('🔴 pasarlo de % a monto → 400 con el texto de siempre y cómo guardarlo', async () => {
    guardado(fila({ autoApplyInPos: true }))
    expect(await guardar({ type: 'FIXED_AMOUNT', value: 10 })).toEqual({
      status: 400,
      message: SOLO_EN_PORCENTAJE + quita,
      code: 'AUTO_POS_NO_APLICA',
    })
    expect(prismaMock.discount.update).not.toHaveBeenCalled()
  })

  it('🔴 ponerle un grupo de clientes → 400 con el texto de siempre y cómo guardarlo', async () => {
    guardado(fila({ autoApplyInPos: true }))
    expect(await guardar({ customerGroupId: 'g1' })).toEqual({ status: 400, message: SIN_GRUPO + quita, code: 'AUTO_POS_NO_APLICA' })
    expect(prismaMock.discount.update).not.toHaveBeenCalled()
  })

  it('cambiarle el nombre → se guarda y no toca la marca; toma su fila y no hace esperar a todo el negocio', async () => {
    guardado(fila({ autoApplyInPos: true }), { otros: 200 })
    expect((await guardar({ name: 'Miércoles' })).message).toBeUndefined()
    expect(prismaMock.discount.update.mock.calls[0][0].data).toEqual({ name: 'Miércoles' })
    expect(candados()).toEqual(['fila d1'])
    expect(prismaMock.discount.count).not.toHaveBeenCalled()
  })

  it('apagarlo, o editarlo apagado, no se rechaza aunque haya 200 prendidos', async () => {
    guardado(fila({ autoApplyInPos: true }), { otros: 200 })
    expect((await guardar({ active: false })).message).toBeUndefined()
    expect((await guardar({ active: true, name: 'Miércoles' })).message).toBeUndefined() // ya contaba
    guardado(fila({ autoApplyInPos: true, active: false }), { otros: 200 })
    expect((await guardar({ name: 'Miércoles' })).message).toBeUndefined()
    expect(prismaMock.discount.update).toHaveBeenCalledTimes(3)
  })

  it('🔴 reactivar el 201 → 409; el 200 sí entra, no se cuenta a sí mismo, y toma primero el candado del negocio', async () => {
    guardado(fila({ autoApplyInPos: true, active: false }), { otros: 200 })
    expect(await guardar({ active: true })).toMatchObject({ status: 409, code: 'AUTO_POS_TOPE' })
    expect(prismaMock.discount.update).not.toHaveBeenCalled()
    expect(candados()).toEqual(['negocio automaticos:v1', 'fila d1'])
    guardado(fila({ autoApplyInPos: true, active: false }), { otros: 199 })
    expect((await guardar({ active: true })).message).toBeUndefined()
    expect(prismaMock.discount.count).toHaveBeenLastCalledWith({
      where: { venueId: 'v1', autoApplyInPos: true, active: true, id: { not: 'd1' } },
    })
  })

  it('🔴 alguien lo marcó después de abrirlo: decide lo que hay con su fila ya tomada, no lo que se leyó antes', async () => {
    guardado(fila({ autoApplyInPos: true }), { alAbrir: fila() })
    expect(await guardar({ minPurchaseAmount: 100 })).toMatchObject({ status: 400, code: 'AUTO_POS_NO_APLICA' })
    expect(prismaMock.discount.findUnique.mock.calls[0][0].where).toEqual({ id: 'd1', venueId: 'v1' })
    expect(prismaMock.$queryRaw.mock.invocationCallOrder.at(-1)).toBeLessThan(prismaMock.discount.findUnique.mock.invocationCallOrder[0])
  })
})

describe('Marcarlo y desmarcarlo en el panel', () => {
  it.each([
    ['compra mínima', { minPurchaseAmount: D(100) }, 'COMPRA_MINIMA'],
    ['un cupón activo', { couponCodes: [{ id: 'k1' }] }, 'CUPON'],
    ['un cliente asignado', { customerDiscounts: [{ id: 'a1' }] }, 'CLIENTES'],
  ] as const)('marcar uno que ya tiene %s → 400 con el motivo, sin «Quita «Caja»»: no estaba puesta', async (_c, tiene, motivo) => {
    guardado(fila(tiene))
    expect(await editar({ autoApplyInPos: true })).toMatchObject({ status: 400, message: TEXTO_NO_ENTRA_SOLO[motivo] })
    expect(prismaMock.discount.update).not.toHaveBeenCalled()
  })

  it('🔴 marcar uno de monto → 400 con el texto de siempre: la puerta sigue cerrada', async () => {
    guardado(fila({ type: 'FIXED_AMOUNT', value: D(10) }))
    expect(await editar({ autoApplyInPos: true })).toEqual({ status: 400, message: SOLO_EN_PORCENTAJE, code: 'AUTO_POS_NO_APLICA' })
    expect(prismaMock.discount.update).not.toHaveBeenCalled()
  })

  it('🔴 marcar uno de un grupo de clientes → 400 con el texto de siempre: la puerta sigue cerrada', async () => {
    guardado(fila({ customerGroupId: 'g1', customerGroup: { active: true } }))
    expect(await editar({ autoApplyInPos: true })).toEqual({ status: 400, message: SIN_GRUPO, code: 'AUTO_POS_NO_APLICA' })
    expect(prismaMock.discount.update).not.toHaveBeenCalled()
  })

  it('marcar uno que sí puede → primero el candado del negocio y luego su fila', async () => {
    guardado(fila())
    expect((await editar({ autoApplyInPos: true })).message).toBeUndefined()
    expect(prismaMock.discount.update.mock.calls[0][0].data).toEqual({ autoApplyInPos: true })
    expect(candados()).toEqual(['negocio automaticos:v1', 'fila d1'])
  })

  it('quitarle «Caja» y ponerle compra mínima en el mismo guardado → se guarda', async () => {
    guardado(fila({ autoApplyInPos: true }))
    expect((await editar({ autoApplyInPos: false, minPurchaseAmount: 100 })).message).toBeUndefined()
    expect(prismaMock.discount.update.mock.calls[0][0].data).toEqual({ autoApplyInPos: false, minPurchaseAmount: 100 })
  })
})

describe('Las apps no prenden ni apagan «Caja»: lo que manden en ese campo no cuenta', () => {
  it.each([true, false, 'true', null])('autoApplyInPos: %j', async autoApplyInPos => {
    expect((await crearEnLaApp({ ...NUEVO, autoApplyInPos })).message).toBeUndefined()
    expect(prismaMock.discount.create.mock.calls[0][0].data).not.toHaveProperty('autoApplyInPos')
    guardado(fila({ autoApplyInPos: true }))
    expect((await editarEnLaApp({ name: 'Miércoles', autoApplyInPos })).message).toBeUndefined()
    expect(prismaMock.discount.update.mock.calls[0][0].data).toEqual({ name: 'Miércoles' })
    expect(candados()).toEqual(['fila d1'])
    // Tampoco sirve para saltarse el motivo: sigue marcado.
    expect(await editarEnLaApp({ minPurchaseAmount: 100, autoApplyInPos })).toMatchObject({ status: 400, code: 'AUTO_POS_NO_APLICA' })
  })
})

describe('Duplicar, la bitácora y Zod', () => {
  it('«Duplicar» uno marcado → la copia nace sin marcar', async () => {
    guardado(fila({ autoApplyInPos: true }))
    await cloneDiscount('v1', 'd1')
    expect(prismaMock.discount.create.mock.calls[0][0].data).toMatchObject({ autoApplyInPos: false, active: false })
  })

  it('la bitácora dice cuándo cambió la marca, y sólo entonces', async () => {
    const anotado = () => (logAction as jest.Mock).mock.calls.at(-1)[0].data
    await createDiscount('v1', { ...NUEVO, autoApplyInPos: true } as any)
    expect(anotado()).toEqual({ name: 'Martes', value: '20 %', autoApplyInPos: true })
    guardado(fila({ autoApplyInPos: true }))
    await updateDiscount('v1', 'd1', { autoApplyInPos: false })
    expect(anotado()).toEqual({ name: 'Martes', changes: [{ autoApplyInPos: false }] })
    await updateDiscount('v1', 'd1', { name: 'Miércoles', autoApplyInPos: true })
    expect(anotado()).toEqual({ name: 'Miércoles', changes: [{ name: 'Martes → Miércoles' }] })
  })

  it('Zod del panel: sin el campo no aparece; con otra cosa, el error sale en español', () => {
    expect(createDiscountBodySchema.parse(NUEVO)).not.toHaveProperty('autoApplyInPos')
    expect(createDiscountBodySchema.parse({ ...NUEVO, autoApplyInPos: true })).toMatchObject({ autoApplyInPos: true })
    expect(updateDiscountBodySchema.parse({ autoApplyInPos: false })).toEqual({ autoApplyInPos: false })
    for (const esquema of [createDiscountBodySchema, updateDiscountBodySchema]) {
      expect(JSON.stringify(esquema.safeParse({ ...NUEVO, autoApplyInPos: 'sí' }))).toContain('«Se pone solo en la caja» debe ser sí o no')
    }
  })
})

describe('El detalle le dice al panel si tiene cupones o clientes, sin contarlos de la lista (que sólo trae 10)', () => {
  it.each([
    [{ couponCodes: [{ id: 'k1' }], customerDiscounts: [] }, true, false],
    [{ couponCodes: [], customerDiscounts: [{ id: 'a1' }] }, false, true],
  ])('%j → hasActiveCoupon %s · hasAssignedCustomers %s', async (activos, hasActiveCoupon, hasAssignedCustomers) => {
    prismaMock.discount.findFirst.mockResolvedValue(fila({ couponCodes: [{ id: 'k9', active: false }] }))
    prismaMock.discount.findUnique.mockResolvedValue(activos)
    prismaMock.$queryRaw.mockResolvedValueOnce([{ total: 0, ligasPagadas: 0 }])
    expect(await getDiscountById('v1', 'd1')).toMatchObject({ hasActiveCoupon, hasAssignedCustomers, couponCodes: [{ id: 'k9' }] })
    const activo = { where: { active: true }, select: { id: true }, take: 1 }
    expect(prismaMock.discount.findUnique).toHaveBeenCalledWith({
      where: { id: 'd1', venueId: 'v1' },
      select: { couponCodes: activo, customerDiscounts: activo },
    })
  })
})

describe('Un cupón para un descuento marcado', () => {
  const rechazo = { status: 400, message: SIN_CUPON, code: 'AUTO_POS_NO_APLICA' }
  const params = { venueId: 'v1', couponId: 'k1' }
  const CREAR: Array<[string, (body: object) => Promise<Resultado>]> = [
    ['panel y MCP', body => porElPanel(() => createCouponCode('v1', { discountId: 'd1', code: 'PAN10', ...body }))],
    ['apps', body => porLaApp(movilCupones.createCoupon, params, { discountId: 'd1', code: 'PAN10', ...body })],
  ]
  const EDITAR: Array<[string, (body: object) => Promise<Resultado>]> = [
    ['panel', body => porElPanel(() => updateCouponCode('v1', 'k1', body))],
    ['apps', body => porLaApp(movilCupones.updateCoupon, params, body)],
  ]
  const cupon = (o: object) => ({
    id: 'k1',
    code: 'PAN10',
    maxUses: null,
    maxUsesPerCustomer: null,
    discountId: 'd1',
    ...o,
  })
  beforeEach(() => {
    prismaMock.couponCode.create.mockResolvedValue(cupon({ discount: { value: D(20) } }))
    prismaMock.couponCode.update.mockResolvedValue(cupon({ discount: { value: D(20) } }))
  })

  // `alAbrir`: lo que leyó la puerta antes de que otra persona lo marcara. Manda lo que se lee con la fila ya tomada.
  it.each(CREAR)('🔴 crearlo activo desde %s → 400; apagado, o para uno sin marcar, sí', async (_n, crear) => {
    guardado(fila({ autoApplyInPos: true }), { alAbrir: fila() })
    expect(await crear({})).toEqual(rechazo)
    expect(candados()).toEqual(['fila d1'])
    expect(prismaMock.couponCode.create).not.toHaveBeenCalled()
    expect((await crear({ active: false })).message).toBeUndefined()
    guardado(fila())
    expect((await crear({})).message).toBeUndefined()
    expect(prismaMock.couponCode.create).toHaveBeenCalledTimes(2)
  })

  it('🔴 generarlos en lote → 400', async () => {
    guardado(fila({ autoApplyInPos: true }), { alAbrir: fila() })
    expect(await porElPanel(() => bulkGenerateCouponCodes('v1', { discountId: 'd1', quantity: 2 }))).toEqual(rechazo)
    expect(candados()).toEqual(['fila d1'])
    expect(prismaMock.couponCode.createMany).not.toHaveBeenCalled()
  })

  it.each(EDITAR)('🔴 dejarlo activo desde %s → 400; editar otra cosa, o reactivar el de uno sin marcar, sí', async (_n, editar) => {
    guardado(fila({ autoApplyInPos: true }))
    // También si se leyó activo: otra persona pudo apagarlo, y marcar «Caja», después de leerlo.
    for (const active of [false, true]) {
      prismaMock.couponCode.findFirst.mockResolvedValue(cupon({ active }) as any)
      expect(await editar({ active: true })).toEqual(rechazo)
    }
    expect(candados()).toEqual(['fila d1', 'fila d1'])
    expect(prismaMock.couponCode.update).not.toHaveBeenCalled()
    expect((await editar({ maxUses: 5 })).message).toBeUndefined()
    guardado(fila())
    expect((await editar({ active: true })).message).toBeUndefined()
    expect(prismaMock.couponCode.update).toHaveBeenCalledTimes(2)
  })
})

describe('Asignarle a un cliente un descuento marcado', () => {
  const asignar = () => porElPanel(() => assignDiscountToCustomer('v1', 'd1', 'cu1'))
  const rechazo = { status: 400, message: SIN_CLIENTE, code: 'AUTO_POS_NO_APLICA' }
  beforeEach(() => {
    guardado(fila({ autoApplyInPos: true }), { alAbrir: fila() })
    prismaMock.customer.findFirst.mockResolvedValue({ id: 'cu1' } as any)
    prismaMock.customerDiscount.create.mockResolvedValue({ id: 'a1' } as any)
    prismaMock.customerDiscount.update.mockResolvedValue({ id: 'a1' } as any)
  })

  it('🔴 una asignación nueva, o reactivar una apagada → 400 y no se escribe', async () => {
    for (const existente of [null, { id: 'a1', active: false, maxUses: null }]) {
      prismaMock.customerDiscount.findUnique.mockResolvedValue(existente as any)
      expect(await asignar()).toEqual(rechazo)
    }
    expect(candados()).toEqual(['fila d1', 'fila d1'])
    expect(prismaMock.customerDiscount.create).not.toHaveBeenCalled()
    expect(prismaMock.customerDiscount.update).not.toHaveBeenCalled()
  })

  it('uno sin marcar se asigna y se reasigna como siempre', async () => {
    guardado(fila())
    prismaMock.customerDiscount.findUnique.mockResolvedValue({ id: 'a1', active: true, maxUses: null } as any)
    expect(await asignar()).toEqual({ status: 200 })
    prismaMock.customerDiscount.findUnique.mockResolvedValue(null)
    expect(await asignar()).toEqual({ status: 200 })
    expect(prismaMock.customerDiscount.update).toHaveBeenCalledTimes(1)
    expect(prismaMock.customerDiscount.create).toHaveBeenCalledTimes(1)
  })
})
