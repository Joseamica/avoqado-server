/**
 * 🔴 DINERO (hz:3d4be3d8:D3) · la ronda de Mesas con un descuento que la caja puso sola: qué renglones se juntan, qué se escribe y en qué
 * orden, y que una ronda sin `autoDiscount` escriba y pregunte EXACTAMENTE lo de siempre. Los cruces y el dinero completo, contra Postgres:
 * `automaticoEnMesas.integration.test.ts`.
 */
jest.mock('@/services/online-ordering/card/guards', () => ({
  ...jest.requireActual('@/services/online-ordering/card/guards'),
  assertCardOrderMoneyFrozenInTx: jest.fn(async () => undefined),
}))
jest.mock('@/services/kds/kitchenDisplayStations', () => ({
  ...jest.requireActual('@/services/kds/kitchenDisplayStations'),
  debeMarcarCocina: jest.fn().mockResolvedValue(false),
}))
jest.mock('@/communication/sockets', () => ({ __esModule: true, default: { getBroadcastingService: jest.fn(() => null) } }))

import { Prisma } from '@prisma/client'

import { addItemsToOrder as rutaConRed } from '@/controllers/mobile/order.mobile.controller'
import { firmarReglaDeCaja, type ReglaDeCaja } from '@/security'
import * as orderTpv from '@/services/tpv/order.tpv.service'
import { prismaMock } from '../../../__helpers__/setup'

const { addItemsToOrder, normalizeAddItems } = orderTpv
const D = (n: number) => new Prisma.Decimal(n)

const REGLA: ReglaDeCaja = {
  id: 'auto-1',
  name: 'Tardes',
  value: 20,
  validFrom: null,
  validUntil: null,
  daysOfWeek: [],
  timeFrom: null,
  timeUntil: null,
}
const auto = (cambio: Partial<ReglaDeCaja> = {}, venueId = 'venue-1') => ({
  firma: firmarReglaDeCaja(venueId, { ...REGLA, ...cambio }, new Date(Date.now() - 3_600_000)),
  addedAt: new Date().toISOString(),
})
const deHoy = {
  ...REGLA,
  active: true,
  autoApplyInPos: true,
  type: 'PERCENTAGE',
  value: D(20),
  scope: 'ITEM',
  targetItemIds: [],
  targetCategoryIds: [],
  minPurchaseAmount: null,
  maxDiscountAmount: null,
  maxTotalUses: null,
  maxUsesPerCustomer: null,
  minQuantity: null,
  customerGroupId: null,
  requiresApproval: false,
  source: null,
  couponCodes: [],
  customerDiscounts: [],
}

const cuenta = {
  id: 'orden-1',
  venueId: 'venue-1',
  orderNumber: 'ORD-1',
  source: 'AVOQADO_ANDROID',
  version: 1,
  status: 'PENDING',
  paymentStatus: 'PENDING',
  subtotal: D(0),
  discountAmount: D(0),
  total: D(0),
  paidAmount: D(0),
  taxAmount: D(0),
  contratoDePrecio: 'IVA_INCLUIDO',
  items: [],
  table: { number: 1 },
}
const cafe = {
  id: 'cafe',
  name: 'Café',
  sku: 'CAF',
  price: D(100),
  categoryId: 'cat-1',
  soldByWeight: false,
  category: { name: 'Bebidas' },
}

let renglones: any[]
let filas: any[]
let pasos: string[]
let tx: any

beforeEach(() => {
  jest.clearAllMocks()
  renglones = []
  filas = []
  pasos = []
  tx = {
    $queryRaw: jest.fn(async (sql: any) => {
      const texto = Array.isArray(sql) ? sql.join('?') : String(sql?.sql ?? '')
      if (!texto.includes('FROM "Discount"')) return [{ id: 'orden-1' }]
      pasos.push(texto.includes('FOR KEY SHARE') ? 'que no los borren' : 'aparta el contador')
      return [{ id: 'auto-1', name: 'Tardes', currentUses: 0, maxTotalUses: null }]
    }),
    $executeRaw: jest.fn(async () => 1),
    venue: { findUnique: jest.fn(async () => ({ timezone: 'America/Mexico_City' })) },
    order: {
      count: jest.fn(async () => 0),
      findUnique: jest.fn(async () => cuenta),
      findUniqueOrThrow: jest.fn(async () => ({ ...cuenta, items: renglones })),
      updateMany: jest.fn(async () => ({ count: 1 })),
      update: jest.fn(),
    },
    product: { findMany: jest.fn(async () => [cafe]) },
    modifier: { findMany: jest.fn(async () => []) },
    orderItem: {
      findMany: jest.fn(async ({ where }: any) => (where.externalId ? [] : renglones)),
      findFirst: jest.fn(async () => null),
      create: jest.fn(async ({ data }: any) => {
        pasos.push('renglón')
        const nuevo = { id: `oi-${renglones.length}`, orderPromotionId: null, ...data, modifiers: [], product: { categoryId: 'cat-1' } }
        renglones.push(nuevo)
        return nuevo
      }),
    },
    orderDiscount: {
      findMany: jest.fn(async () => filas),
      create: jest.fn(async ({ data }: any) => {
        pasos.push('fila')
        const fila = { id: `od-${filas.length}`, ...data }
        filas.push(fila)
        return fila
      }),
      update: jest.fn(),
    },
    orderServiceCharge: { findMany: jest.fn(async () => []) },
    discount: { findMany: jest.fn(async () => [deHoy]), update: jest.fn() },
    activityLog: { create: jest.fn() },
  }
  prismaMock.$transaction.mockImplementation(async (cuerpo: any) => cuerpo(tx))
})

const cabecera = () => tx.order.updateMany.mock.calls.at(-1)[0].data
const totales = () => [cabecera().subtotal, cabecera().discountAmount, cabecera().total].map(Number)
const usosSumados = () => tx.discount.update.mock.calls.map(([c]: any) => [c.where.id, c.data])
const mandar = (items: any[], comoRonda = true) => addItemsToOrder('venue-1', 'orden-1', items, 1, comoRonda)

describe('qué renglones se juntan', () => {
  const uno = auto()
  const linea = (autoDiscount?: unknown) =>
    ({ productId: 'cafe', quantity: 1, ...(autoDiscount === undefined ? {} : { autoDiscount }) }) as any

  it('dos iguales con la misma firma se juntan como hoy, y el automático viaja intacto', () => {
    const juntos = normalizeAddItems([linea(uno), linea({ ...uno, addedAt: undefined })])
    expect(juntos).toMatchObject([{ quantity: 2, autoDiscount: uno }])
  })

  it('con otra firma, sin firma o con una mal formada, cada quien en su renglón', () => {
    const otra = auto({ value: 10 })
    const separados = normalizeAddItems([linea(uno), linea(otra), linea(), linea(null), linea('x'), linea({ firma: 5 })])
    expect(separados.map(r => [r.quantity, r.autoDiscount])).toEqual([
      [1, uno],
      [1, otra],
      [2, undefined],
      [1, 'x'],
      [1, { firma: 5 }],
    ])
  })
})

describe('qué se escribe', () => {
  it('dos cafés de $100 con la misma firma: un renglón de 200 con 40, y el descuento se toma antes de escribir nada', async () => {
    await mandar([
      { productId: 'cafe', quantity: 1, autoDiscount: auto() },
      { productId: 'cafe', quantity: 1, autoDiscount: auto() },
    ])
    expect(renglones).toHaveLength(1)
    expect([Number(renglones[0].total), Number(renglones[0].discountAmount), renglones[0].appliedDiscountId]).toEqual([200, 40, 'auto-1'])
    expect(filas).toMatchObject([{ discountId: 'auto-1', isAutomatic: true, usoContado: true, appliedToItemIds: ['oi-0'] }])
    expect(usosSumados()).toEqual([['auto-1', { currentUses: { increment: 1 } }]])
    // El candado que frena a otra mesa con el mismo descuento va al final, no mientras se escribe.
    expect(pasos.slice(0, 4)).toEqual(['que no los borren', 'renglón', 'fila', 'aparta el contador'])
    expect(totales()).toEqual([200, 40, 160])
    expect(tx.activityLog.create).not.toHaveBeenCalled()
  })

  it('una firma ajena en línea corta la ronda antes de escribir', async () => {
    await expect(mandar([{ productId: 'cafe', quantity: 1, autoDiscount: auto({}, 'otro') }])).rejects.toMatchObject({
      statusCode: 400,
      code: 'AUTO_DISCOUNT_INVALIDO',
    })
    expect(pasos).toEqual([])
    expect(tx.order.updateMany).not.toHaveBeenCalled()
  })
})

describe('lo que no cambia', () => {
  it('una ronda sin `autoDiscount` no pregunta por descuentos y escribe el renglón de siempre', async () => {
    await mandar([{ productId: 'cafe', quantity: 1, externalId: 'sync:r1:0' }])
    expect(tx.discount.findMany).not.toHaveBeenCalled()
    expect(tx.venue.findUnique).not.toHaveBeenCalled()
    expect(pasos).toEqual(['renglón'])
    expect(renglones[0]).toMatchObject({ discountAmount: 0 })
    expect(renglones[0]).not.toHaveProperty('appliedDiscountId')
    expect(totales()).toEqual([100, 0, 100])
  })

  it('el carrito completo de la terminal ignora el campo: hasta con una firma mala junta y guarda como siempre', async () => {
    await mandar(
      [
        { productId: 'cafe', quantity: 1, autoDiscount: auto() },
        { productId: 'cafe', quantity: 1, autoDiscount: 'x' },
      ],
      false,
    )
    expect(renglones.map(r => [r.quantity, Number(r.total), Number(r.discountAmount)])).toEqual([[2, 200, 0]])
    expect(pasos).toEqual(['renglón'])
  })

  it('el controlador de Mesas deja pasar el campo tal cual', async () => {
    const espia = jest.spyOn(orderTpv, 'addItemsToOrder').mockResolvedValue({} as any)
    const autoDiscount = { firma: 5, addedAt: null, extra: 'x' }
    const res: any = { status: () => res, json: () => res }
    await rutaConRed(
      {
        params: { venueId: 'venue-1', orderId: 'orden-1' },
        body: { version: 1, items: [{ productId: 'cafe', quantity: 1, autoDiscount }] },
      } as any,
      res,
      jest.fn(),
    )
    expect(espia.mock.calls[0][2]).toMatchObject([{ autoDiscount }])
    espia.mockRestore()
  })
})
