/**
 * hz:39ee10e9:D9 · `create_discount` automático: cuánto quita de verdad y que se aplica solo. El manual no pide confirmar.
 * hz:3d4be3d8:D3 · `set_discount_auto_apply_in_pos`: que lo ponga sola la caja.
 */
import { randomUUID } from 'crypto'
import cuid from 'cuid'
import type { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { issueConfirmation } from '@/mcp/confirmation'
import { registerDiscountTools } from '@/mcp/tools/discounts'
import { resolveScope } from '@/mcp/scope'
import { aparatosQuePonenSoloElDescuento } from '@/services/dashboard/descuentoEnLaCaja/aparatos.service'
import { evaluateAutomaticDiscounts } from '@/services/dashboard/discountEngine.service'
import { orden } from '../../commission/_mundoComisiones'
import { ensena } from '../../../__helpers__/ensenaLoQueGuarda'
import { conectarPorElCatalogo } from '../../../__helpers__/mcp-por-el-catalogo'
import { mundoDelAsistente } from './_mundo'

// El catálogo certificado crece por tandas y aquí se prueba con todas prendidas.
jest.mock('@/mcp/directory/catalog', () => {
  const real = jest.requireActual('@/mcp/directory/catalog')
  return { ...real, DIRECTORY_TOOLS: real.directoryToolsForTier(real.DIRECTORY_TIERS.length) }
})

const mundo = mundoDelAsistente('descuento', registerDiscountTools)
const pedir = (args: Record<string, unknown>) => ({ venueId: mundo.m.venueId, automatic: true, ...args })
const conocidos = () => [mundo.m.venueId, mundo.m.owner]
const interno = (creadora: string) => ({
  'Discount.scope': 'para toda la cuenta, que ya se dijo',
  'Discount.createdById': [creadora, 'quien lo crea es quien confirma'] as [unknown, string],
})
const ACTIVO = 'Queda activo desde ahora.'
/** hz:3d4be3d8:D3: `create_discount` nunca lo marca para la caja; eso va con su propia herramienta (abajo). */
const DONDE = 'En tu tienda en línea se aplica solo a quien entra con su cuenta; en la caja y en la terminal, tu equipo lo escoge.'
const SIN_COMBOS = '(sin contar combos, promociones ni paquetes)'
const COMBOS = '«una cuenta con paquete», abajo, y tests/unit/services/dashboard/discountEnginePromotions'
const descuento = (a: Record<string, unknown>) => ({ tabla: 'Discount', es: { venueId: mundo.m.venueId }, a })
const activo = () => descuento({ isAutomatic: true, active: true })
/** Quién lo creó es la ficha de la dueña en esa sucursal. */
const ficha = async () =>
  (
    await prisma.staffVenue.findUniqueOrThrow({
      where: { staffId_venueId: { staffId: mundo.m.owner, venueId: mundo.m.venueId } },
      select: { id: true },
    })
  ).id

ensena('create_discount', 'cortesía', ['venueId', 'name', 'type=comp', 'value', 'maxDiscount', 'automatic=true'], async () => ({
  c: mundo.c,
  interno: interno(await ficha()),
  conocidos: conocidos(),
  pedir: pedir({ name: 'Cumpleaños', type: 'comp', value: 30, maxDiscount: 50 }),
  mensaje: [
    {
      dice: 'Se crea la cortesía «Cumpleaños»: quita el 100 % de la cuenta',
      guarda: descuento({ name: 'Cumpleaños', type: 'COMP', value: 100 }),
    },
    { dice: `${SIN_COMBOS},`, regla: COMBOS },
    { dice: 'hasta $50.00.', guarda: descuento({ maxDiscountAmount: 50 }) },
    { dice: 'Pediste 30, pero una cortesía siempre es del 100 %.', guarda: descuento({ value: 100 }) },
    { dice: ACTIVO, guarda: activo() },
    {
      dice: DONDE,
      regla: 'depende de cada compra: tests/integration/online-ordering/{cotizacion,canjeEnElFolio}',
    },
  ],
  datos: {
    preview: { name: 'Cumpleaños', type: 'COMP', value: 100, requestedValue: 30, automatic: true, minPurchase: null, maxDiscount: 50 },
  },
  contesta: { ok: true, discount: { name: 'Cumpleaños', type: 'COMP', value: 100 } },
}))

ensena(
  'create_discount',
  'porcentaje con compra mínima',
  ['venueId', 'name', 'type=percentage', 'value', 'minPurchase', 'description', 'automatic=true'],
  async () => ({
    c: mundo.c,
    interno: interno(await ficha()),
    // La descripción trae un importe y una comilla sin cerrar: es texto del negocio, no dinero de este descuento.
    conocidos: [...conocidos(), 'Antes $0.00 «oferta'],
    pedir: pedir({ name: 'Martes', type: 'percentage', value: 12.5, minPurchase: 200, description: 'Antes $0.00 «oferta' }),
    mensaje: [
      {
        dice: 'Se crea el descuento «Martes»: quita el 12.5 % de la cuenta',
        guarda: descuento({ name: 'Martes', type: 'PERCENTAGE', value: 12.5 }),
      },
      { dice: `${SIN_COMBOS},`, regla: COMBOS },
      { dice: 'en cuentas de $200.00 o más.', guarda: descuento({ minPurchaseAmount: 200 }) },
      {
        dice: 'Su descripción será «Antes $0.00 «oferta»: es sólo texto, no cambia cuándo se aplica.',
        guarda: descuento({ description: 'Antes $0.00 «oferta' }),
      },
      { dice: ACTIVO, guarda: activo() },
      {
        dice: DONDE,
        regla: 'depende de cada compra: tests/integration/online-ordering/{cotizacion,canjeEnElFolio}',
      },
    ],
    datos: {
      preview: {
        name: 'Martes',
        type: 'PERCENTAGE',
        value: 12.5,
        description: 'Antes $0.00 «oferta',
        automatic: true,
        minPurchase: 200,
        maxDiscount: null,
      },
    },
    contesta: { ok: true, discount: { name: 'Martes', type: 'PERCENTAGE', value: 12.5 } },
  }),
)

ensena('create_discount', 'monto', ['venueId', 'name', 'type=fixed_amount', 'value', 'automatic=true'], async () => ({
  c: mundo.c,
  interno: interno(await ficha()),
  conocidos: conocidos(),
  pedir: pedir({ name: 'Bienvenida', type: 'fixed_amount', value: 50 }),
  mensaje: [
    {
      dice: 'Se crea el descuento «Bienvenida»: quita $50.00 de la cuenta',
      guarda: descuento({ name: 'Bienvenida', type: 'FIXED_AMOUNT', value: 50 }),
    },
    { dice: `${SIN_COMBOS}.`, regla: COMBOS },
    { dice: ACTIVO, guarda: activo() },
    {
      dice: DONDE,
      regla: 'depende de cada compra: tests/integration/online-ordering/{cotizacion,canjeEnElFolio}',
    },
  ],
  datos: { preview: { name: 'Bienvenida', type: 'FIXED_AMOUNT', value: 50, automatic: true, minPurchase: null, maxDiscount: null } },
  contesta: { ok: true, discount: { name: 'Bienvenida', type: 'FIXED_AMOUNT', value: 50 } },
}))

/** Uno del catálogo que sí puede ir solo; la caja lo lee por su marca. */
const deProductos = (cambios: Record<string, unknown>) =>
  prisma.discount.create({
    data: {
      venueId: mundo.m.venueId,
      name: 'Hora feliz',
      type: 'PERCENTAGE',
      value: 20,
      scope: 'ITEM',
      targetItemIds: ['p1'],
      targetCategoryIds: [], // como lo guarda el panel
      ...cambios,
    },
  })
/** Una categoría del negocio con sus productos, para que la vista previa los pueda nombrar. */
const enElMenu = async (...nombres: string[]) => {
  const { venueId, key } = mundo.m
  const { id: categoryId } = await prisma.menuCategory.create({ data: { venueId, name: 'Bebidas', slug: `${key}-${randomUUID()}` } })
  const productos = nombres.map(name => ({ id: cuid(), venueId, categoryId, name, sku: `${key}-${randomUUID()}`, price: 100 }))
  await prisma.product.createMany({ data: productos })
  return { categoryId, ids: productos.map(p => p.id) }
}
const EN_LA_CAJA = 'tests/unit/services/shared/descuentoSoloEnLaCaja'
const enLaCaja = (id: string, a: boolean, igual: Record<string, unknown> = {}) => ({
  tabla: 'Discount',
  es: { id, venueId: mundo.m.venueId, name: 'Hora feliz', value: 20, ...igual },
  de: { autoApplyInPos: !a },
  a: { autoApplyInPos: a },
})

ensena('set_discount_auto_apply_in_pos', 'prender', ['venueId', 'discount', 'enabled=true'], async () => {
  const { ids } = await enElMenu('Té', 'Café')
  const cuando = { daysOfWeek: [2, 4], timeFrom: '17:00', timeUntil: '19:00', validUntil: new Date('2099-01-01T05:59:59.999Z') }
  const { id } = await deProductos({ targetItemIds: ids, ...cuando })
  return {
    c: mundo.c,
    conocidos: conocidos(),
    pedir: { venueId: mundo.m.venueId, discount: 'hora fel', enabled: true },
    mensaje: [
      { dice: '«Hora feliz» (20 %): se pone solo en la caja: no → sí.', guarda: enLaCaja(id, true) },
      { dice: 'Entra en 2 productos: Café, Té.', guarda: enLaCaja(id, true, { scope: 'ITEM', targetItemIds: ids }) },
      {
        dice: 'Sólo martes, jueves, de 17:00 a 19:00, hasta el 31 de diciembre de 2098.',
        guarda: enLaCaja(id, true, { daysOfWeek: [2, 4], timeFrom: '17:00', timeUntil: '19:00', validUntil: '2099-01-01T05:59:59.999' }),
      },
      // Este negocio no tiene ninguna caja: no promete que entra.
      {
        dice: 'Todavía no vemos ninguna caja de este negocio.',
        regla: 'depende de los aparatos que se ven: «sólo cuentan las cajas de este negocio», abajo',
      },
    ],
    datos: { change: { discount: 'Hora feliz', label: 'Se pone solo en la caja', from: 'no', to: 'sí' } },
    contesta: { ok: true, discount: { id, name: 'Hora feliz', enabled: true } },
  }
})

ensena('set_discount_auto_apply_in_pos', 'apagar', ['venueId', 'discount', 'enabled=false'], async () => {
  const { id } = await deProductos({ name: 'Hora feliz', autoApplyInPos: true })
  return {
    c: mundo.c,
    conocidos: conocidos(),
    pedir: { venueId: mundo.m.venueId, discount: id, enabled: false },
    mensaje: [
      { dice: '«Hora feliz» (20 %): se pone solo en la caja: sí → no.', guarda: enLaCaja(id, false) },
      { dice: 'La caja deja de ponerlo sola: tu equipo lo escoge al cobrar.', regla: EN_LA_CAJA },
    ],
    datos: { change: { discount: 'Hora feliz', label: 'Se pone solo en la caja', from: 'sí', to: 'no' } },
    contesta: { ok: true, discount: { id, name: 'Hora feliz', enabled: false } },
  }
})

describe('🔴 lo que se prende es lo que el dueño vio (Codex código r1 #4)', () => {
  const pedido = (id: string) => ({ venueId: mundo.m.venueId, discount: id, enabled: true })
  const guardado = (id: string) => prisma.discount.findUniqueOrThrow({ where: { id } })

  it.each<[string, (d: { categoryId: string; ids: string[] }) => Prisma.DiscountUncheckedUpdateInput]>([
    ['le vaciaron la lista de productos: entraría en TODOS', () => ({ targetItemIds: [] })],
    ['le cambiaron los productos', d => ({ targetItemIds: d.ids.slice(1) })],
    ['lo volvieron de una categoría', d => ({ scope: 'CATEGORY', targetCategoryIds: [d.categoryId] })],
    ['le cambiaron el porcentaje', () => ({ value: 30 })],
    ['le quitaron los días', () => ({ daysOfWeek: [] })],
    ['le movieron la hora', () => ({ timeUntil: '23:00' })],
    ['le quitaron la vigencia', () => ({ validUntil: null })],
    ['le movieron el día en que empieza', () => ({ validFrom: new Date('2098-06-01T06:00:00.000Z') })],
  ])('si entre la vista previa y el «sí» %s, no se prende y la siguiente vista previa dice lo de ahora', async (_c, cambio) => {
    const menu = await enElMenu('Café', 'Té')
    const { id } = await deProductos({
      targetItemIds: menu.ids,
      daysOfWeek: [2],
      timeFrom: '17:00',
      timeUntil: '19:00',
      validUntil: new Date('2099-01-01T05:59:59.999Z'),
    })
    const vista = await mundo.c.call('set_discount_auto_apply_in_pos', pedido(id))
    await prisma.discount.update({ where: { id }, data: cambio(menu) })
    const antes = await guardado(id)

    const si = { ...vista.confirmationArguments, confirm: true, confirmationToken: vista.confirmationToken }
    expect(await mundo.c.call('set_discount_auto_apply_in_pos', si)).toMatchObject({ ok: false, stale: true })
    expect(await guardado(id)).toEqual(antes)
    const otra = await mundo.c.call('set_discount_auto_apply_in_pos', pedido(id))
    expect(otra).toMatchObject({ requiresConfirmation: true })
    expect(otra.message).not.toBe(vista.message)
  })

  it.each<[string, string[], (d: { categoryId: string; ids: string[] }) => Record<string, unknown>]>([
    ['Entra en todos tus productos.', [], () => ({ targetItemIds: [] })],
    ['Entra en 1 categoría: Bebidas.', [], d => ({ scope: 'CATEGORY', targetItemIds: [], targetCategoryIds: [d.categoryId] })],
    ['Entra en 7 productos: A, B, C, D, E y 2 más.', ['G', 'F', 'E', 'D', 'C', 'B', 'A'], d => ({ targetItemIds: d.ids })],
  ])('la vista previa dice en qué entra: «%s»', async (dice, productos, tiene) => {
    const { id } = await deProductos(tiene(await enElMenu(...productos)))
    expect((await mundo.c.call('set_discount_auto_apply_in_pos', pedido(id))).message).toContain(` no → sí. ${dice} `)
  })
})

it('sólo cuentan las cajas de este negocio, sin retirar y vistas en 30 días', async () => {
  const { venueId, orgId, key } = mundo.m
  const otro = await prisma.venue.create({ data: { organizationId: orgId, name: `${key}-otro`, slug: `${key}-otro` } })
  const caja = (name: string, diasSinVerse = 0, cambios: { venueId?: string; status?: 'RETIRED' } = {}) => ({
    venueId,
    name,
    type: 'POS_ANDROID' as const,
    status: 'ACTIVE' as const,
    version: '9.0.0',
    lastHeartbeat: new Date(Date.now() - diasSinVerse * 86_400_000),
    ...cambios,
  })
  try {
    await prisma.terminal.createMany({
      data: [
        // La de control: sin ella, una consulta que no trae nada también pasaría.
        caja('Vigente', 29),
        caja('Retirada', 0, { status: 'RETIRED' }),
        caja('Sin verse', 31),
        caja('Ajena', 0, { venueId: otro.id }),
      ],
    })
    expect(await aparatosQuePonenSoloElDescuento(venueId, { AUTO_DISCOUNT_MIN_POS_ANDROID_VERSION: '1.0.0' })).toEqual({
      supporting: 1,
      notSupporting: [],
    })
  } finally {
    await prisma.terminal.deleteMany({ where: { venueId: { in: [venueId, otro.id] } } })
    await prisma.venue.delete({ where: { id: otro.id } })
  }
})

it('una cuenta con paquete: la cortesía quita lo demás, no el paquete', async () => {
  const { venueId } = mundo.m
  await prisma.discount.deleteMany({ where: { venueId } })
  const v = await mundo.c.call('create_discount', pedir({ name: 'Todo gratis', type: 'comp', value: 100 }))
  await mundo.c.call('create_discount', { ...v.confirmationArguments, confirm: true, confirmationToken: v.confirmationToken })
  const paquete = await prisma.creditPack.create({ data: { venueId, name: 'Diez clases', price: 500 } })
  const orderId = await orden(mundo.m, { subtotal: 550 })
  const renglon = (productName: string, total: number, creditPackId?: string) =>
    prisma.orderItem.create({ data: { orderId, productName, quantity: 1, unitPrice: total, taxAmount: 0, total, creditPackId } })
  await renglon('Diez clases', 500, paquete.id)
  await renglon('Té', 50)
  const [cortesia] = await evaluateAutomaticDiscounts(orderId)
  expect(cortesia).toMatchObject({ name: 'Todo gratis', amount: 50 })
  await prisma.orderItem.deleteMany({ where: { orderId } })
  await prisma.creditPack.delete({ where: { id: paquete.id } })
})

it('una cortesía sin otro número pedido no trae el «Pediste»', async () => {
  for (const value of [0, 100])
    expect((await mundo.c.call('create_discount', pedir({ name: 'Todo', type: 'comp', value }))).message).toBe(
      `Se crea la cortesía «Todo»: quita el 100 % de la cuenta ${SIN_COMBOS}. ${ACTIVO} ${DONDE}`,
    )
})

it('🔴 el manual sigue igual: se crea sin confirmar y contesta el número que se pidió (así lo revisó el directorio)', async () => {
  const r = await mundo.c.call('create_discount', { venueId: mundo.m.venueId, name: 'A mano', type: 'comp', value: 30 })
  expect(r).toEqual({ ok: true, discount: { id: r.discount.id, name: 'A mano', type: 'COMP', value: 30 } })
})

describe('lo que ya funcionaba sigue igual', () => {
  const dueno = async () => ({ ...(await resolveScope(mundo.m.owner, mundo.m.orgId)), scopes: ['mcp:read', 'mcp:write'] })

  it('en el catálogo certificado, uno que no es automático se crea en un paso, como siempre', async () => {
    const scope = await dueno()
    const c = await conectarPorElCatalogo(s => registerDiscountTools(s, scope), scope, 'directory')
    try {
      const args = { venueId: mundo.m.venueId, type: 'percentage', value: 10 }
      const certificado = await c.call('create_discount', { ...args, name: 'Vecinos' })
      expect(certificado).toEqual({ ok: true, discount: { id: expect.any(String), name: 'Vecinos', type: 'PERCENTAGE', value: 10 } })
      expect(await mundo.c.call('create_discount', { ...args, name: 'Vecinas' })).toEqual({
        ...certificado,
        discount: { ...certificado.discount, id: expect.any(String), name: 'Vecinas' },
      })
      expect(Object.keys(c.esquema('create_discount'))).not.toContain('automatic') // el automático no se ofrece ahí
    } finally {
      await c.close()
    }
  })

  it('una confirmación que firmó la versión anterior, sin decir en quién cayó, todavía sirve', async () => {
    const intent = pedir({ name: 'De antes', type: 'percentage', value: 10 })
    const confirmationToken = issueConfirmation(await dueno(), 'create_discount', intent, {})
    expect(await mundo.c.call('create_discount', { ...intent, confirm: true, confirmationToken })).toMatchObject({ ok: true })
    expect(await prisma.discount.count({ where: { venueId: mundo.m.venueId, name: 'De antes' } })).toBe(1)
  })
})
