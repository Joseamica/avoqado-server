/**
 * hz:5fad4f26:D13: `POST /tpv/.../orders/with-items` revisa los límites de cada grupo de extras del producto. La TPV crea la orden
 * ANTES de cobrar, así que un 400 no deja dinero cobrado. Caso: la CAJERA arma «Verde ×2», el DUEÑO baja el máximo de «Salsas» a 1.
 * Sólo se rechaza desde la primera TPV que ENTIENDE `EXTRAS_FUERA_DE_REGLA`, la 2.23.0 (140; founder, 2-dic, «A»; hz:a66e7173:D18).
 * Las anteriores (2.14.0 a 2.22.6) enseñaban el genérico «No se pudo crear la orden. Verifica descuentos…»: su venta se crea y queda
 * marcada en la bitácora, como la del POS.
 */
import { prismaMock } from '../../../__helpers__/setup'

jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { getBroadcastingService: jest.fn().mockReturnValue(null) },
}))

import { createOrderWithItems } from '@/services/tpv/order.tpv.service'
import { TPV_QUE_ENTIENDE_EL_RECHAZO_DE_EXTRAS } from '@/services/menus/extrasDeLaVenta'

const salsas = {
  id: 'g-salsas',
  name: 'Salsas',
  active: true,
  required: false,
  allowMultiple: true,
  allowRepeat: false,
  minSelections: 0,
  maxSelections: 1,
}
const tortilla = { ...salsas, id: 'g-tortilla', name: 'Tortilla', required: true, minSelections: 1, maxSelections: 1 }

const NUEVA = TPV_QUE_ENTIENDE_EL_RECHAZO_DE_EXTRAS
const venta = (modifierIds: string[], extra: Record<string, unknown> = {}) =>
  ({
    staffId: 's1',
    items: [{ productId: 'p1', quantity: 1, modifierIds }],
    subtotal: 100 + modifierIds.length * 5,
    taxAmount: 0,
    discount: 0,
    total: 100 + modifierIds.length * 5,
    appVersionCode: NUEVA,
    ...extra,
  }) as any

const marcas = () =>
  (prismaMock.activityLog.create as jest.Mock).mock.calls
    .map((c: any[]) => c[0].data)
    .filter((d: any) => d.action === 'VENTA_EXTRAS_FUERA_DE_REGLA')

beforeEach(() => {
  jest.clearAllMocks()
  prismaMock.venue.findUnique.mockResolvedValue({ id: 'v1', name: 'Un negocio', salesEnabled: true } as any)
  prismaMock.staffVenue.findUnique.mockResolvedValue({ id: 'sv1', active: true, staff: { id: 's1', active: true } } as any)
  prismaMock.product.findMany.mockResolvedValue([
    { id: 'p1', name: 'Flautas', price: 100, categoryId: 'c1', soldByWeight: false, category: { name: 'Comida' } },
  ] as any)
  prismaMock.modifier.findMany.mockImplementation(((args: any) =>
    Promise.resolve(
      ['verde', 'roja', 'maiz']
        .filter(id => args.where.id.in.includes(id))
        .map(id => ({ id, groupId: id === 'maiz' ? 'g-tortilla' : 'g-salsas', price: 5, maxQuantity: null, name: id })),
    )) as any)
  gruposDeLaBase = [
    { productId: 'p1', ...salsas },
    { productId: 'p1', ...tortilla },
  ]
  prismaMock.$transaction.mockImplementation(async (cb: any) => (typeof cb === 'function' ? cb(prismaMock) : Promise.all(cb)))
  prismaMock.$queryRaw.mockImplementation(((q: any, ...valores: any[]) =>
    Promise.resolve(
      textoDe(q).includes('"ProductModifierGroup"') ? (lecturas.push({ texto: textoDe(q), valores }), gruposDeLaBase) : [],
    )) as any)
  lecturas.length = 0
})

/** El texto de un `$queryRaw` (plantilla o `Prisma.sql`). */
const textoDe = (q: any): string => (Array.isArray(q) ? q.join('?') : (q?.strings?.join('?') ?? String(q?.sql ?? '')))
let gruposDeLaBase: any[] = []
const lecturas: Array<{ texto: string; valores: any[] }> = []

it('el caso de la tarjeta: dos salsas con máximo 1 ⇒ 400 EXTRAS_FUERA_DE_REGLA y no crea la orden', async () => {
  const error = await createOrderWithItems('v1', venta(['verde', 'roja', 'maiz'])).catch(e => e)
  expect(error).toMatchObject({ statusCode: 400, code: 'EXTRAS_FUERA_DE_REGLA' })
  expect(error.message).toContain('«Flautas»')
  expect(error.message).toContain('«Salsas» permite elegir máximo 1')
  expect(prismaMock.order.create).not.toHaveBeenCalled()
})

it('un grupo obligatorio vacío ⇒ 400', async () => {
  const error = await createOrderWithItems('v1', venta(['verde'])).catch(e => e)
  expect(error).toMatchObject({ statusCode: 400, code: 'EXTRAS_FUERA_DE_REGLA' })
  expect(error.message).toContain('«Tortilla» es obligatorio')
})

it('TPV anterior a la 2.14.0 (Codex r2 #1): no se rechaza; la venta se crea y queda marcada en la bitácora', async () => {
  prismaMock.order.create.mockResolvedValue({ id: 'o1' } as any)
  const error = await createOrderWithItems('v1', venta(['verde'], { appVersionCode: 122, externalId: 'k1' })).catch(e => e)
  expect(error?.code).not.toBe('EXTRAS_FUERA_DE_REGLA')
  expect(prismaMock.order.create).toHaveBeenCalledTimes(1)
  expect(marcas()).toEqual([
    expect.objectContaining({
      staffId: null,
      entity: 'Order',
      entityId: 'o1',
      data: expect.objectContaining({ faltas: [expect.stringContaining('«Tortilla» es obligatorio')], appVersionCode: 122 }),
    }),
  ])
})

it.each([
  ['2.14.0', 123],
  ['2.22.5', 138],
  ['2.22.6, la última que no recibe el rechazo', 139],
])('TPV anterior a la 2.23.0 (%s): no entiende el rechazo, así que la venta se crea y queda marcada (founder, 2-dic, «A»)', async (_, version) => {
  prismaMock.order.create.mockResolvedValue({ id: 'o1' } as any)
  const error = await createOrderWithItems('v1', venta(['verde', 'roja'], { appVersionCode: version })).catch(e => e)
  expect(error?.code).not.toBe('EXTRAS_FUERA_DE_REGLA')
  expect(prismaMock.order.create).toHaveBeenCalledTimes(1)
  expect(marcas()).toEqual([expect.objectContaining({ data: expect.objectContaining({ appVersionCode: version }) })])
})

// El número va escrito, no la constante: si alguien la mueve, esta prueba lo dice.
it('hz:a66e7173:D18: la TPV 2.23.0 (140) sí lo entiende ⇒ 400 EXTRAS_FUERA_DE_REGLA y no crea la orden', async () => {
  const error = await createOrderWithItems('v1', venta(['verde', 'roja', 'maiz'], { appVersionCode: 140 })).catch(e => e)
  expect(error).toMatchObject({ statusCode: 400, code: 'EXTRAS_FUERA_DE_REGLA' })
  expect(prismaMock.order.create).not.toHaveBeenCalled()
})

it('TPV sin versión: tampoco se rechaza', async () => {
  prismaMock.order.create.mockResolvedValue({ id: 'o1' } as any)
  const error = await createOrderWithItems('v1', venta(['verde'], { appVersionCode: null })).catch(e => e)
  expect(error?.code).not.toBe('EXTRAS_FUERA_DE_REGLA')
  expect(prismaMock.order.create).toHaveBeenCalledTimes(1)
})

it('ligas y reglas salen de UNA sola consulta (una foto del menú: Codex r2 #3 y r3 #2), sólo de los productos de la venta y del negocio', async () => {
  await createOrderWithItems('v1', venta(['verde', 'roja', 'maiz'])).catch(() => null)
  expect(lecturas).toHaveLength(1)
  expect(lecturas[0].texto).toContain('JOIN "ModifierGroup"')
  expect(lecturas[0].texto).not.toMatch(/LIMIT/i)
  expect(lecturas[0].valores).toEqual([['p1'], 'v1'])
  expect(prismaMock.productModifierGroup.findMany).not.toHaveBeenCalled()
  expect(prismaMock.modifierGroup.findMany).not.toHaveBeenCalled()
})

it('reintento con la misma llave cuya orden ya existe (Codex r1 #7, r2 #4): espera el candado de la llave y devuelve la orden', async () => {
  prismaMock.order.findUnique
    .mockResolvedValueOnce(null) // la búsqueda idempotente de arriba: el primer intento todavía no se confirmaba
    .mockResolvedValueOnce({ id: 'o-ganadora' } as any) // ya con el candado de la llave
  ;(prismaMock.order as any).findUniqueOrThrow = jest.fn().mockResolvedValue({ id: 'o-ganadora', items: [], payments: [], table: null })
  const r = await createOrderWithItems('v1', venta(['verde', 'roja', 'maiz'], { externalId: 'llave-1' })).catch(e => e)
  expect(r).not.toBeInstanceOf(Error)
  expect(r).toMatchObject({ id: 'o-ganadora' })
  expect(prismaMock.$queryRaw).toHaveBeenCalled()
  // Codex r3 #1: la espera del candado tiene más tiempo que el alta (15 s).
  const opciones = (prismaMock.$transaction as jest.Mock).mock.calls.map((c: unknown[]) => c[1]).find(Boolean) as any
  expect(opciones.timeout).toBeGreaterThan(15_000)
  expect(prismaMock.order.create).not.toHaveBeenCalled()
})

it('regresión: dentro de los límites no se rechaza ni se marca', async () => {
  const error = await createOrderWithItems('v1', venta(['verde', 'maiz'])).catch(e => e)
  expect(error?.code).not.toBe('EXTRAS_FUERA_DE_REGLA')
  expect(marcas()).toEqual([])
})

it('regresión: un renglón sin producto del catálogo (importe libre) no se revisa', async () => {
  prismaMock.product.findMany.mockResolvedValue([] as any)
  const error = await createOrderWithItems('v1', {
    staffId: 's1',
    items: [{ productId: null, quantity: 1, unitPrice: 50, name: 'Otro importe' }],
    subtotal: 50,
    taxAmount: 0,
    discount: 0,
    total: 50,
    appVersionCode: NUEVA,
  } as any).catch(e => e)
  expect(error?.code).not.toBe('EXTRAS_FUERA_DE_REGLA')
  expect(lecturas).toHaveLength(0)
})
