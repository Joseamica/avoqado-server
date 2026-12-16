// tests/integration/commission/propinaPorCategoria.integration.test.ts
/**
 * 🔴 DINERO (hz:97eaf58b:D1): un esquema por categoría con «Incluir propinas» paga sólo si el cobro trae algo de esa categoría. Antes le bastaba la
 * propina: con un monto fijo de $10 en «Postres», vender un café de $100 con $20 de propina pagaba $10 por un postre que nadie vendió.
 */
import prisma from '@/utils/prismaClient'
import { createSplitCommissionForPayment } from '@/services/dashboard/commission/commission-calculation.service'
import {
  agregarRenglon,
  asegurarBaseDePrueba,
  borrarMundoComisiones,
  categoria,
  cobro,
  crearMundoComisiones,
  esquemaPorCategorias,
  MundoComisiones,
  netoVivo,
  orden,
  otroEsquema,
  planear,
  procesarEfectos,
} from './_mundoComisiones'

let m: MundoComisiones
let postres: string
let cafes: string
beforeAll(asegurarBaseDePrueba)
afterEach(() => borrarMundoComisiones(m))

/** «Postres» con propina: $10 fijos por cobro, o el 20 %. */
const FIJO = { calcType: 'FIXED', defaultRate: 10 } as const
const PORCENTAJE = { calcType: 'PERCENTAGE', defaultRate: 0.2 } as const
async function negocio(
  nombre: string,
  esquema: typeof FIJO | typeof PORCENTAJE,
  cambios: { includeTax?: boolean; includeDiscount?: boolean } = {},
): Promise<void> {
  m = await crearMundoComisiones(`propina-${nombre}`, { ...esquema, includeTips: true, ...cambios })
  ;[postres, cafes] = [await categoria(m), await categoria(m)]
  await esquemaPorCategorias(m, [postres])
}

/** Cobra y materializa como la terminal. Devuelve lo que «Postres» paga por ESE cobro. */
async function cobrar(orderId: string, monto: number, propina: number): Promise<string> {
  const paymentId = await cobro(m, orderId, monto, { propina })
  await planear(paymentId)
  await procesarEfectos(m)
  return netoVivo({ venueId: m.venueId, paymentId, configId: m.configId })
}

describe('la propina no paga la comisión de una categoría que el cobro no trae', () => {
  it.each([
    ['monto fijo', FIJO],
    ['porcentaje', PORCENTAJE],
  ])('🔴 %s: un café de $100 con $20 de propina no le paga nada a «Postres»', async (_, esquema) => {
    await negocio('cafe', esquema)
    const orderId = await orden(m, { subtotal: 100, renglones: [{ categoryId: cafes, precio: 100 }] })
    expect(await cobrar(orderId, 100, 20)).toBe('0.00')
  })

  it('🔴 un importe suelto, sin productos, tampoco', async () => {
    await negocio('suelto', FIJO)
    expect(await cobrar(await orden(m, { subtotal: 100 }), 100, 20)).toBe('0.00')
  })

  it('🔴 liga con varias personas: nadie recibe comisión de «Postres» por un café con propina', async () => {
    await negocio('liga', FIJO)
    const orderId = await orden(m, { subtotal: 100, renglones: [{ categoryId: cafes, precio: 100 }] })
    const paymentId = await cobro(m, orderId, 100, { propina: 20 })
    await createSplitCommissionForPayment(paymentId, [m.ana, m.bea])
    expect(await prisma.commissionCalculation.count({ where: { venueId: m.venueId, paymentId } })).toBe(0)
  })

  it('🔴 el postre ya lo pagó otro cobro: el del café que se agregó después no vuelve a pagar «Postres»', async () => {
    await negocio('ya-pagado', FIJO)
    const orderId = await orden(m, { subtotal: 100, renglones: [{ categoryId: postres, precio: 100 }] })
    expect(await cobrar(orderId, 100, 0)).toBe('10.00')
    await agregarRenglon(m, orderId, { categoryId: cafes, precio: 50 })
    expect(await cobrar(orderId, 50, 20)).toBe('0.00')
  })

  it.each([
    ['lo cobrado', false],
    ['precio de lista', true],
  ])(
    '🔴 %s: una tarjeta que se aprueba tarde, con la cuenta ya pagada, no vuelve a pagar el postre de cortesía',
    async (_, includeDiscount) => {
      await negocio('tarjeta-tardia', FIJO, { includeDiscount })
      const renglones = [
        { categoryId: cafes, precio: 100 },
        { categoryId: postres, precio: 50, cortesia: true },
      ]
      const orderId = await orden(m, { subtotal: 100, renglones })
      expect(await cobrar(orderId, 100, 20)).toBe('10.00')
      expect(await cobrar(orderId, 100, 20)).toBe('0.00')
    },
  )
})

describe('lo que sigue igual', () => {
  it.each([
    ['monto fijo', FIJO, '10.00'],
    ['porcentaje: 20 % de $100 de postre y $20 de propina', PORCENTAJE, '24.00'],
  ])('la venta sí trae postre, %s', async (_, esquema, paga) => {
    await negocio('con-postre', esquema)
    const renglones = [
      { categoryId: cafes, precio: 50 },
      { categoryId: postres, precio: 100 },
    ]
    expect(await cobrar(await orden(m, { subtotal: 150, renglones }), 150, 20)).toBe(paga)
  })

  it('un postre de cortesía sí es un postre: su propina sigue contando', async () => {
    await negocio('cortesia', PORCENTAJE)
    const renglones = [
      { categoryId: cafes, precio: 100 },
      { categoryId: postres, precio: 50, cortesia: true },
    ]
    expect(await cobrar(await orden(m, { subtotal: 100, renglones }), 100, 20)).toBe('4.00')
  })

  it('una cuenta de puro postre de cortesía con cargo por servicio: el que paga el cargo trae el postre', async () => {
    await negocio('cortesia-con-cargo', FIJO)
    const orderId = await orden(m, { subtotal: 0, cargo: 15, renglones: [{ categoryId: postres, precio: 50, cortesia: true }] })
    expect(await cobrar(orderId, 15, 20)).toBe('10.00')
  })

  it('🔴 el cobro que puso dinero en el postre trae postre, aunque a su base ya no le quede nada: el IVA del producto cambió tras el abono', async () => {
    await negocio('cambio-de-iva', FIJO, { includeTax: false })
    const orderId = await orden(m, { subtotal: 100, renglones: [{ categoryId: postres, precio: 100, tratamiento: 'EXENTO' }] })
    expect(await cobrar(orderId, 90, 0)).toBe('10.00') // comisionó $90; con el 16 % la cuenta entera vale $86.21
    await prisma.product.updateMany({ where: { venueId: m.venueId }, data: { ivaTratamiento: 'IVA_16' } })
    expect(await cobrar(orderId, 10, 20)).toBe('10.00')
  })

  it('un cobro de sólo propina, en una cuenta que trae postre', async () => {
    await negocio('solo-propina', PORCENTAJE)
    const orderId = await orden(m, { subtotal: 100, renglones: [{ categoryId: postres, precio: 100 }] })
    expect(await cobrar(orderId, 100, 0)).toBe('20.00')
    expect(await cobrar(orderId, 0, 20)).toBe('4.00')
  })

  it('el esquema general sigue comisionando su propina aunque la venta sea toda de «Postres»', async () => {
    await negocio('general', PORCENTAJE)
    const general = await otroEsquema(m, [], { includeTips: true })
    const orderId = await orden(m, { subtotal: 100, renglones: [{ categoryId: postres, precio: 100 }] })
    expect(await cobrar(orderId, 100, 20)).toBe('24.00')
    expect(await netoVivo({ venueId: m.venueId, orderId, configId: general })).toBe('2.00')
  })
})
