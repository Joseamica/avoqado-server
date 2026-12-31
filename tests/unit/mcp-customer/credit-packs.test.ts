/**
 * Credit-pack read tools (coverage-gap sweep, 2026-06-29): prepaid packs ("paquete de 10
 * clases / masajes") shipped on the dashboard with no MCP coverage — core to the gyms/spas/
 * salons ICP.
 *
 *   - list_credit_packs        — the catalog (price, what's included, sold count)
 *   - customer_credit_balance  — one customer's remaining credits ("¿cuántas le quedan a Juan?")
 *
 * Reads, venue-scoped, gated by creditPacks:read (mirrors the dashboard route). Money in PESOS.
 */
import { z } from 'zod'
import { registerCreditPackTools } from '../../../src/mcp/tools/creditPacks'
import type { McpScope } from '../../../src/mcp/scope'
import { conTodasSusClases } from '../../../src/services/credits/coberturaDelSaldo'
import { vencimientoDesde } from '../../../src/services/credits/vigenciaDesdePrimeraClase'
import { aceptaPaquetes } from '../../../src/services/credits/paqueteVendible'

const mockGetPacks = jest.fn()
const mockGetPurchases = jest.fn()
const mockCustomerFindMany = jest.fn()
const mockBalanceFindMany = jest.fn()
const mockStaffVenueFindFirst = jest.fn()
const mockRedeem = jest.fn()
const mockAudit = jest.fn()
const mockVenueFindUnique = jest.fn()
const mockPackFindMany = jest.fn()
const mockSell = jest.fn()
const mockPurchaseCount = jest.fn()
const mockComprasFindMany = jest.fn()
const mockCanjeGuardado = jest.fn()
/** Los usos vivos de la compra (`usosVivos`). */
const mockUsos = jest.fn(async (): Promise<object[]> => [])

jest.mock('@/services/dashboard/creditPack.dashboard.service', () => ({
  getCreditPacks: (...a: unknown[]) => mockGetPacks(...(a as [])),
  getCustomerPurchases: (...a: unknown[]) => mockGetPurchases(...(a as [])),
  redeemItemManually: (...a: unknown[]) => mockRedeem(...(a as [])),
}))
jest.mock('@/mcp/audit', () => ({ auditMcpWrite: (...a: unknown[]) => mockAudit(...(a as [])) }))
jest.mock('@/services/mobile/creditPack.mobile.service', () => ({ sellPackInPerson: (...a: unknown[]) => mockSell(...(a as [])) }))
jest.mock('@/mcp/guard', () => ({
  createGuard: () => ({
    tienePermiso: () => true,
    venueFilter: (v: string) => {
      if (v === 'foreign') throw new Error('ScopeError: venue out of scope')
      return { venueId: { in: [v] } }
    },
    requirePermission: (_perm: string, v: string) => {
      if (v === 'no-perm') throw new Error('Forbidden: missing creditPacks permission')
    },
  }),
}))
jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    customer: { findMany: (...a: unknown[]) => mockCustomerFindMany(...(a as [])) },
    creditItemBalance: { findMany: (...a: unknown[]) => mockBalanceFindMany(...(a as [])), findFirst: async () => null },
    staffVenue: { findFirst: (...a: unknown[]) => mockStaffVenueFindFirst(...(a as [])) },
    venue: {
      findUnique: (...a: unknown[]) => mockVenueFindUnique(...(a as [])),
      findUniqueOrThrow: async () => ({ timezone: 'America/Mexico_City' }),
    },
    // Lo que la base siempre trae (moneda, id del producto) y lo que un Ilimitado necesita para venderse, si la prueba no lo pone.
    creditPack: {
      findMany: async (...a: unknown[]) =>
        (await mockPackFindMany(...(a as []))).map((p: any) => ({
          currency: 'MXN',
          ...p,
          validityDays: p.validityDays ?? (p.items.some((i: any) => i.unlimited) ? 30 : null),
          items: p.items.map((i: any) => ({ alsoCovers: [], ...i, product: { id: i.product.name.toLowerCase(), ...i.product } })),
        })),
    },
    creditPackPurchase: {
      count: (...a: unknown[]) => mockPurchaseCount(...(a as [])),
      findMany: (...a: unknown[]) => mockComprasFindMany(...(a as [])),
    },
    $transaction: (pasos: unknown[]) => Promise.all(pasos),
    $queryRaw: () => mockUsos(),
    order: { findMany: async () => [] },
    creditTransaction: {
      findMany: async () => [],
      findUnique: (...a: unknown[]) => mockCanjeGuardado(...(a as [])),
    },
  },
}))

const handlers = new Map<string, (a: Record<string, unknown>, e: unknown) => Promise<{ content: Array<{ text: string }> }>>()
/** Lo que valida el conector antes de llamar al manejador (Codex r1 #3: sin esto, `quantity` podía faltar en el esquema). */
const esquemas = new Map<string, z.ZodObject<z.ZodRawShape>>()
const descripciones = new Map<string, string>()
const scope = { staffId: 's1', activeOrg: 'o1', allowedVenueIds: ['v1'], perVenueAccess: new Map() } as McpScope
const call = (n: string, args: Record<string, unknown>) => handlers.get(n)!(args, {})
const parse = (r: { content: Array<{ text: string }> }) => JSON.parse(r.content[0].text)

beforeAll(() => {
  registerCreditPackTools(
    {
      tool: (...a: unknown[]) => {
        handlers.set(a[0] as string, a[a.length - 1] as never)
        descripciones.set(a[0] as string, a[1] as string)
        esquemas.set(a[0] as string, z.object(a[2] as z.ZodRawShape))
      },
    } as never,
    scope,
  )
})
beforeEach(() => jest.clearAllMocks())

/** Lo que la herramienta lee después de canjear: el movimiento guardado y cuántos quedan de verdad. */
const canjeGuardado = (id: string, quantity: number, quedan: number, unlimited = false) => ({
  id,
  quantity: -quantity,
  customer: { firstName: 'Juan', lastName: 'P' },
  creditItemBalance: { remainingQuantity: quedan, unlimited, product: { name: 'Clase Yoga' } },
  creditPackPurchase: { creditPack: { name: 'Paquete 10 clases' } },
})

describe('list_credit_packs (read, creditPacks:read)', () => {
  it('rejects out-of-scope / no-perm', async () => {
    await expect(call('list_credit_packs', { venueId: 'foreign' })).rejects.toThrow('out of scope')
    await expect(call('list_credit_packs', { venueId: 'no-perm' })).rejects.toThrow('Forbidden')
    expect(mockGetPacks).not.toHaveBeenCalled()
  })

  it('maps packs (price pesos, included items, sold count) and defaults to active only', async () => {
    mockGetPacks.mockResolvedValueOnce([
      {
        id: 'cp1',
        name: 'Paquete 10 clases',
        description: 'Yoga',
        price: 1500,
        currency: 'MXN',
        active: true,
        _count: { purchases: 7 },
        items: [{ product: { name: 'Clase Yoga', allowCreditRedemption: true, deletedAt: null, active: true }, quantity: 10 }],
      },
      { id: 'cp2', name: 'Viejo', price: 100, currency: 'MXN', active: false, _count: { purchases: 0 }, items: [] },
    ])
    const out = parse(await call('list_credit_packs', { venueId: 'v1' }))
    expect(out.count).toBe(1) // inactive dropped by default
    expect(out.creditPacks[0]).toMatchObject({
      id: 'cp1',
      name: 'Paquete 10 clases',
      price: 1500,
      notSellableBecause: [],
      sold: 7,
      includes: [{ product: 'Clase Yoga', credits: 10 }],
    })
  })

  // hz:3a184f5b:D5
  it('dice qué clases impiden vender un paquete «a la venta» (no acepta paquetes o borrada; desactivada no)', async () => {
    const clase = (name: string, extra = {}) => ({
      product: { name, allowCreditRedemption: true, deletedAt: null, active: true, ...extra },
      quantity: 1,
    })
    mockGetPacks.mockResolvedValueOnce([
      {
        id: 'cp1',
        name: 'Mixto',
        price: 1,
        currency: 'MXN',
        active: true,
        _count: { purchases: 0 },
        items: [
          clase('Yoga', { allowCreditRedemption: false }),
          clase('Spinning'),
          clase('Pilates', { active: false }), // oculta del menú: se sigue canjeando en mostrador (Codex D5 r1 #5)
          clase('Box', { deletedAt: new Date() }),
        ],
      },
    ])
    const out = parse(await call('list_credit_packs', { venueId: 'v1' }))
    expect(out.creditPacks[0].notSellableBecause).toEqual(['Yoga', 'Box'])
  })

  it('reporta el destacado del paquete como badge, o null si no tiene', async () => {
    mockGetPacks.mockResolvedValueOnce([
      {
        id: 'a',
        name: 'A',
        price: 1,
        currency: 'MXN',
        active: true,
        _count: { purchases: 0 },
        items: [],
        badgeText: 'Más popular',
        badgeIcon: 'star',
      },
      {
        id: 'b',
        name: 'B',
        price: 1,
        currency: 'MXN',
        active: true,
        _count: { purchases: 0 },
        items: [],
        badgeText: 'Oferta',
        badgeIcon: null,
      },
      {
        id: 'c',
        name: 'C',
        price: 1,
        currency: 'MXN',
        active: true,
        _count: { purchases: 0 },
        items: [],
        badgeText: null,
        badgeIcon: null,
      },
    ])
    const out = parse(await call('list_credit_packs', { venueId: 'v1' }))
    expect(out.creditPacks[0].badge).toEqual({ text: 'Más popular', icon: 'star' })
    expect(out.creditPacks[1].badge).toEqual({ text: 'Oferta', icon: null })
    expect(out.creditPacks[2].badge).toBeNull()
  })

  // hz:79185340:D6: la dueña (o su asistente) tiene que poder leer cuándo empieza a correr la vigencia de cada paquete.
  it('D6: trae validityDays y validityStartsOnFirstClass (falso en un paquete normal, null sin días)', async () => {
    const base = { currency: 'MXN', active: true, _count: { purchases: 0 }, items: [] }
    mockGetPacks.mockResolvedValueOnce([
      { id: 'a', name: 'Desde la primera', price: 1, validityDays: 30, validityStartsOnFirstClass: true, ...base },
      { id: 'b', name: 'Normal', price: 1, validityDays: 15, validityStartsOnFirstClass: false, ...base },
      { id: 'c', name: 'Sin vigencia', price: 1, validityDays: null, ...base },
    ])
    const out = parse(await call('list_credit_packs', { venueId: 'v1' }))
    expect(out.creditPacks.map((p: any) => [p.validityDays, p.validityStartsOnFirstClass])).toEqual([
      [30, true],
      [15, false],
      [null, false],
    ])
  })

  it('includeInactive keeps inactive packs', async () => {
    mockGetPacks.mockResolvedValueOnce([
      { id: 'cp2', name: 'Viejo', price: 100, currency: 'MXN', active: false, _count: { purchases: 0 }, items: [] },
    ])
    const out = parse(await call('list_credit_packs', { venueId: 'v1', includeInactive: true }))
    expect(out.count).toBe(1)
  })
})

describe('customer_credit_balance (read, creditPacks:read)', () => {
  it('resolves the customer and returns remaining credits per item', async () => {
    mockCustomerFindMany.mockResolvedValueOnce([{ id: 'cust1', firstName: 'Juan', lastName: 'Pérez' }])
    mockGetPurchases.mockResolvedValueOnce({
      purchases: [
        {
          creditPack: { name: 'Paquete 10 clases' },
          status: 'ACTIVE',
          displayStatus: 'ACTIVE',
          purchasedAt: new Date('2026-06-01T10:00:00Z'),
          expiresAt: new Date('2026-12-01T10:00:00Z'),
          amountPaid: 1500,
          itemBalances: [{ product: { name: 'Clase Yoga' }, remainingQuantity: 6, originalQuantity: 10 }],
        },
      ],
      total: 1,
    })
    const out = parse(await call('customer_credit_balance', { venueId: 'v1', search: 'juan' }))
    expect(out.found).toBe(true)
    expect(out.customer).toBe('Juan Pérez')
    // default → only ACTIVE purchases requested
    expect(mockGetPurchases).toHaveBeenCalledWith('v1', { customerId: 'cust1', status: 'ACTIVE', limit: 50 })
    expect(out.purchases[0]).toMatchObject({ pack: 'Paquete 10 clases', status: 'ACTIVE', amountPaid: 1500 })
    expect(out.purchases[0].items[0]).toEqual({ product: 'Clase Yoga', remaining: 6, original: 10 })
  })

  // hz:79185340:D6: una compra sin estrenar no tiene fecha; sus días corren desde su primera clase.
  it('D6: una compra sin estrenar trae daysFromFirstClass y expiresAt null; la normal no trae el campo', async () => {
    mockCustomerFindMany.mockResolvedValueOnce([{ id: 'cust1', firstName: 'Juan', lastName: 'Pérez' }])
    mockGetPurchases.mockResolvedValueOnce({
      purchases: [
        {
          creditPack: { name: 'Paquete 10 clases' },
          status: 'ACTIVE',
          purchasedAt: new Date('2027-01-01T10:00:00Z'),
          expiresAt: null,
          daysFromFirstClass: 30,
          amountPaid: 1500,
          itemBalances: [{ product: { name: 'Clase Yoga' }, remainingQuantity: 10, originalQuantity: 10 }],
        },
        {
          creditPack: { name: 'Paquete 5 clases' },
          status: 'ACTIVE',
          purchasedAt: new Date('2027-01-01T10:00:00Z'),
          expiresAt: new Date('2027-03-01T10:00:00Z'),
          daysFromFirstClass: null,
          amountPaid: 800,
          itemBalances: [{ product: { name: 'Clase Yoga' }, remainingQuantity: 5, originalQuantity: 5 }],
        },
      ],
      total: 2,
    })
    const out = parse(await call('customer_credit_balance', { venueId: 'v1', search: 'juan' }))
    expect(out.purchases[0]).toMatchObject({ expiresAt: null, daysFromFirstClass: 30 })
    expect(out.purchases[1].expiresAt).toBe('2027-03-01T10:00:00.000Z')
    expect(out.purchases[1]).not.toHaveProperty('daysFromFirstClass')
  })

  it('D6: un Ilimitado sin estrenar dice «empieza en su primera clase · 30 días», no «Ilimitado» a secas', async () => {
    mockCustomerFindMany.mockResolvedValueOnce([{ id: 'cust1', firstName: 'Juan', lastName: 'Pérez' }])
    mockVenueFindUnique.mockResolvedValue({ timezone: 'America/Mexico_City' })
    const ilimitado = { product: { name: 'Lagree', type: 'CLASS' }, remainingQuantity: 99999, originalQuantity: 99999, unlimited: true }
    mockGetPurchases.mockResolvedValueOnce({
      purchases: [
        {
          creditPack: { name: 'Mensual' },
          status: 'ACTIVE',
          purchasedAt: new Date('2027-01-01T10:00:00Z'),
          expiresAt: null,
          daysFromFirstClass: 30,
          amountPaid: 2500,
          itemBalances: [ilimitado],
        },
        {
          creditPack: { name: 'Mensual' },
          status: 'ACTIVE',
          purchasedAt: new Date('2027-01-01T10:00:00Z'),
          expiresAt: new Date('2027-02-15T05:59:59.999Z'),
          daysFromFirstClass: 30,
          amountPaid: 2500,
          itemBalances: [ilimitado],
        },
        {
          creditPack: { name: 'Mensual' },
          status: 'ACTIVE',
          purchasedAt: new Date('2027-01-01T10:00:00Z'),
          expiresAt: null,
          daysFromFirstClass: 1,
          amountPaid: 2500,
          itemBalances: [ilimitado],
        },
      ],
      total: 3,
    })
    const out = parse(await call('customer_credit_balance', { venueId: 'v1', search: 'juan' }))
    expect(out.purchases[0].items[0].display).toBe('Ilimitado · empieza en su primera clase · 30 días')
    expect(out.purchases[1].items[0].display).toBe('Ilimitado · vence el 14 de febrero de 2027')
    expect(out.purchases[2].items[0].display).toBe('Ilimitado · empieza en su primera clase · 1 día')
  })

  // hz:05efe1a4:D2: el Ilimitado también se usa en citas.
  it.each([
    ['citas', [{ product: { name: 'Facial', type: 'APPOINTMENTS_SERVICE' } }], 'primera cita'],
    [
      'clases y citas',
      [{ product: { name: 'Yoga', type: 'CLASS' } }, { product: { name: 'Facial', type: 'APPOINTMENTS_SERVICE' } }],
      'primera clase o cita',
    ],
    [
      'un renglón para una clase y una cita',
      [
        {
          product: { name: 'Yoga', type: 'CLASS' },
          covers: [
            { name: 'Yoga', type: 'CLASS' },
            { name: 'Facial', type: 'APPOINTMENTS_SERVICE' },
          ],
        },
      ],
      'primera clase o cita',
    ],
  ])('D2: un Ilimitado sin estrenar de %s', async (_caso, saldos, texto) => {
    mockCustomerFindMany.mockResolvedValueOnce([{ id: 'cust1', firstName: 'Juan', lastName: 'Pérez' }])
    mockVenueFindUnique.mockResolvedValue({ timezone: 'America/Mexico_City' })
    mockGetPurchases.mockResolvedValueOnce({
      purchases: [
        {
          creditPack: { name: 'Mensual' },
          status: 'ACTIVE',
          purchasedAt: new Date('2027-01-01T10:00:00Z'),
          expiresAt: null,
          daysFromFirstClass: 30,
          amountPaid: 2500,
          itemBalances: saldos.map(s => ({ ...s, remainingQuantity: 99999, originalQuantity: 99999, unlimited: true })),
        },
      ],
      total: 1,
    })
    const out = parse(await call('customer_credit_balance', { venueId: 'v1', search: 'juan' }))
    expect(out.purchases[0].items[0].display).toBe(`Ilimitado · empieza en su ${texto} · 30 días`)
  })

  // hz:c417f868:D1: con más de 50 compras se cortaba sin decirlo.
  it('dice el total sólo cuando hay más compras de las que vienen', async () => {
    const compra = { creditPack: { name: '5 clases' }, displayStatus: 'ACTIVE', purchasedAt: new Date(), amountPaid: 1, itemBalances: [] }
    for (const [total, esperado] of [
      [60, 60],
      [1, undefined],
    ]) {
      mockCustomerFindMany.mockResolvedValueOnce([{ id: 'cust1', firstName: 'Juan', lastName: 'Pérez' }])
      mockGetPurchases.mockResolvedValueOnce({ purchases: [compra], total })
      const out = parse(await call('customer_credit_balance', { venueId: 'v1', search: 'juan' }))
      expect(out).toMatchObject({ count: 1 })
      expect(out.total).toBe(esperado)
    }
  })

  it('includeInactive asks for all statuses', async () => {
    mockCustomerFindMany.mockResolvedValueOnce([{ id: 'cust1', firstName: 'Juan', lastName: 'Pérez' }])
    mockGetPurchases.mockResolvedValueOnce({ purchases: [], total: 0 })
    await call('customer_credit_balance', { venueId: 'v1', search: 'juan', includeInactive: true })
    expect(mockGetPurchases).toHaveBeenCalledWith('v1', { customerId: 'cust1', limit: 50 })
  })

  // hz:c222f6db:D4: en la base una compra vencida sigue ACTIVE; aquí se dice EXPIRED, como en el panel.
  it('dice el estado que se enseña (`displayStatus`), no la columna', async () => {
    mockCustomerFindMany.mockResolvedValueOnce([{ id: 'cust1', firstName: 'Juan', lastName: 'Pérez' }])
    mockGetPurchases.mockResolvedValueOnce({
      purchases: [
        {
          creditPack: { name: 'P' },
          status: 'ACTIVE',
          displayStatus: 'EXPIRED',
          purchasedAt: new Date('2020-01-01T10:00:00Z'),
          expiresAt: new Date('2020-02-01T10:00:00Z'),
          amountPaid: 100,
          itemBalances: [],
        },
      ],
      total: 1,
    })
    const out = parse(await call('customer_credit_balance', { venueId: 'v1', search: 'juan', includeInactive: true }))
    expect(out.purchases[0].status).toBe('EXPIRED')
  })

  it('returns ambiguous when several customers match (no balance leaked)', async () => {
    mockCustomerFindMany.mockResolvedValueOnce([
      { id: 'a', firstName: 'Juan', lastName: 'A' },
      { id: 'b', firstName: 'Juan', lastName: 'B' },
    ])
    const out = parse(await call('customer_credit_balance', { venueId: 'v1', search: 'juan' }))
    expect(out.ambiguous).toBe(true)
    expect(mockGetPurchases).not.toHaveBeenCalled()
  })

  it('returns found:false when no customer matches', async () => {
    mockCustomerFindMany.mockResolvedValueOnce([])
    const out = parse(await call('customer_credit_balance', { venueId: 'v1', search: 'zzz' }))
    expect(out.found).toBe(false)
    expect(mockGetPurchases).not.toHaveBeenCalled()
  })
})

describe('redeem_credit (write, confirm-gated, creditPacks:redeem)', () => {
  const balance = (over: Record<string, unknown> = {}) => ({
    id: 'bal1',
    remainingQuantity: 6,
    product: { name: 'Clase Yoga' },
    creditPackPurchase: { itemBalances: [], expiresAt: new Date('2026-12-01T00:00:00Z'), creditPack: { name: 'Paquete 10 clases' } },
    ...over,
  })

  it('rejects out-of-scope / no-perm — no reads, no redeem', async () => {
    await expect(call('redeem_credit', { venueId: 'foreign', search: 'juan' })).rejects.toThrow('out of scope')
    await expect(call('redeem_credit', { venueId: 'no-perm', search: 'juan' })).rejects.toThrow('Forbidden')
    expect(mockBalanceFindMany).not.toHaveBeenCalled()
    expect(mockRedeem).not.toHaveBeenCalled()
  })

  it('errors when the customer has no available credits', async () => {
    mockCustomerFindMany.mockResolvedValueOnce([{ id: 'c1', firstName: 'Juan', lastName: 'P' }])
    mockBalanceFindMany.mockResolvedValueOnce([])
    const out = parse(await call('redeem_credit', { venueId: 'v1', search: 'juan' }))
    expect(out.ok).toBe(false)
    expect(out.error).toMatch(/no tiene créditos/)
    expect(mockRedeem).not.toHaveBeenCalled()
  })

  it('asks which service when the customer has credits for several (no product given)', async () => {
    mockCustomerFindMany.mockResolvedValueOnce([{ id: 'c1', firstName: 'Juan', lastName: 'P' }])
    mockBalanceFindMany.mockResolvedValueOnce([balance(), balance({ id: 'bal2', product: { name: 'Masaje' } })])
    const out = parse(await call('redeem_credit', { venueId: 'v1', search: 'juan' }))
    expect(out.ambiguous).toBe(true)
    expect(out.available).toEqual(expect.arrayContaining(['Clase Yoga', 'Masaje']))
    expect(mockRedeem).not.toHaveBeenCalled()
  })

  it('without confirm: PREVIEWS remaining -> remaining-1 and does NOT redeem', async () => {
    mockCustomerFindMany.mockResolvedValueOnce([{ id: 'c1', firstName: 'Juan', lastName: 'P' }])
    mockBalanceFindMany.mockResolvedValueOnce([balance()])
    const out = parse(await call('redeem_credit', { venueId: 'v1', search: 'juan' }))
    expect(out.requiresConfirmation).toBe(true)
    expect(out.preview).toMatchObject({ customer: 'Juan P', product: 'Clase Yoga', pack: 'Paquete 10 clases', remaining: 6, after: 5 })
    expect(mockRedeem).not.toHaveBeenCalled()
  })

  it('picks the soonest-expiring balance among same-service credits', async () => {
    mockCustomerFindMany.mockResolvedValueOnce([{ id: 'c1', firstName: 'Juan', lastName: 'P' }])
    mockBalanceFindMany.mockResolvedValueOnce([
      balance({
        id: 'late',
        creditPackPurchase: { itemBalances: [], expiresAt: new Date('2026-12-31T00:00:00Z'), creditPack: { name: 'Pack B' } },
      }),
      balance({
        id: 'soon',
        creditPackPurchase: { itemBalances: [], expiresAt: new Date('2026-07-15T00:00:00Z'), creditPack: { name: 'Pack A' } },
      }),
    ])
    const out = parse(await call('redeem_credit', { venueId: 'v1', search: 'juan', product: 'yoga' }))
    expect(out.preview.pack).toBe('Pack A') // soonest-expiring
  })

  it('with confirm:true: redeems against the resolved balance + the caller StaffVenue id, and audits', async () => {
    mockCustomerFindMany.mockResolvedValueOnce([{ id: 'c1', firstName: 'Juan', lastName: 'P' }])
    mockBalanceFindMany.mockResolvedValueOnce([balance()])
    mockStaffVenueFindFirst.mockResolvedValueOnce({ id: 'sv-1' }) // CreditTransaction.createdById FKs to StaffVenue.id
    mockRedeem.mockResolvedValueOnce({ id: 'txn1' })
    mockCanjeGuardado.mockResolvedValueOnce(canjeGuardado('txn1', 1, 5))
    const out = parse(
      await call('redeem_credit', { venueId: 'v1', search: 'juan', reason: 'asistió 7pm', confirm: true, resolvedBalanceId: 'bal1' }),
    )
    // StaffVenue.id, NOT scope.staffId. El `null`: la vista previa no enseñó ningún canje de hace rato (hz:16b4e757:D3).
    expect(mockRedeem).toHaveBeenCalledWith('v1', 'bal1', 'sv-1', 'asistió 7pm', undefined, 1, null)
    expect(out).toMatchObject({ ok: true, redeemed: { customer: 'Juan P', product: 'Clase Yoga', remaining: 5, transactionId: 'txn1' } })
    expect(mockAudit.mock.calls[0][1]).toMatchObject({ action: 'CREDIT_REDEEMED', entityId: 'bal1', venueId: 'v1' })
  })

  // hz:b32ef103:D1
  it('quantity: previews and redeems that many in ONE call, and the audit says how many', async () => {
    for (let i = 0; i < 2; i++) {
      mockCustomerFindMany.mockResolvedValueOnce([{ id: 'c1', firstName: 'Juan', lastName: 'P' }])
      mockBalanceFindMany.mockResolvedValueOnce([balance()])
    }
    mockStaffVenueFindFirst.mockResolvedValueOnce({ id: 'sv-1' })
    mockRedeem.mockResolvedValueOnce({ id: 'txn1' })
    mockCanjeGuardado.mockResolvedValueOnce(canjeGuardado('txn1', 3, 3))
    const previa = parse(await call('redeem_credit', { venueId: 'v1', search: 'juan', quantity: 3 }))
    expect(previa.preview).toMatchObject({ remaining: 6, after: 3 })
    expect(previa.message).toContain('Se usan 3 créditos de «Clase Yoga»')
    expect(previa.message).toContain('hoy tiene 6 y quedarían 3')
    expect(mockRedeem).not.toHaveBeenCalled()
    const hecho = parse(
      await call('redeem_credit', { venueId: 'v1', search: 'juan', quantity: 3, confirm: true, resolvedBalanceId: 'bal1' }),
    )
    expect(mockRedeem.mock.calls).toEqual([['v1', 'bal1', 'sv-1', undefined, undefined, 3, null]])
    expect(hecho).toMatchObject({ ok: true, redeemed: { remaining: 3 } })
    expect(mockAudit.mock.calls[0][1]).toMatchObject({ action: 'CREDIT_REDEEMED', data: { quantity: 3 } })
  })

  // Al confirmar lo dice el servicio, que antes pregunta si no es el mismo canje: en redeem-credit.catalogo.test.ts.
  it('quantity above what is left: says so, no preview, and never redeems', async () => {
    mockCustomerFindMany.mockResolvedValueOnce([{ id: 'c1', firstName: 'Juan', lastName: 'P' }])
    mockBalanceFindMany.mockResolvedValueOnce([balance({ remainingQuantity: 2 })])
    const out = parse(await call('redeem_credit', { venueId: 'v1', search: 'juan', quantity: 3 }))
    expect(out).toEqual({
      ok: false,
      error: 'Al paquete "Paquete 10 clases" de Juan P sólo le quedan 2 de "Clase Yoga": no alcanza para canjear 3.',
    })
    expect(mockRedeem).not.toHaveBeenCalled()
  })

  it('quantity: el esquema la acepta entera de 1 a 99,999 y opcional; lo demás ni llega al manejador', () => {
    const esquema = esquemas.get('redeem_credit')!
    const base = { venueId: 'v1', search: 'juan' }
    expect(esquema.parse({ ...base, quantity: 3 })).toMatchObject({ quantity: 3 })
    expect(esquema.safeParse(base).success).toBe(true)
    for (const quantity of [0, -2, 1.5, '3', 100_000]) expect(esquema.safeParse({ ...base, quantity }).success).toBe(false)
  })

  // Codex r1 #2: con un solo crédito cualquier paquete con saldo alcanzaba; con varios, el que vence primero puede no alcanzar.
  describe('quantity con varios paquetes del mismo servicio', () => {
    const paquete = (id: string, vence: string, over: Record<string, unknown> = {}) =>
      balance({ id, creditPackPurchase: { itemBalances: [], expiresAt: new Date(vence), creditPack: { name: `Pack ${id}` } }, ...over })
    const pide = async (saldos: unknown[], quantity: number) => {
      mockCustomerFindMany.mockResolvedValueOnce([{ id: 'c1', firstName: 'Juan', lastName: 'P' }])
      mockBalanceFindMany.mockResolvedValueOnce(saldos)
      return parse(await call('redeem_credit', { venueId: 'v1', search: 'juan', quantity }))
    }
    it('el que vence primero no alcanza ⇒ elige el que sí', async () => {
      const saldos = [
        paquete('A', '2026-07-15T00:00:00Z', { remainingQuantity: 1 }),
        paquete('B', '2026-12-31T00:00:00Z', { remainingQuantity: 5 }),
      ]
      expect((await pide(saldos, 3)).preview).toMatchObject({ pack: 'Pack B', remaining: 5, after: 2 })
      expect((await pide(saldos, 1)).preview).toMatchObject({ pack: 'Pack A', remaining: 1, after: 0 }) // con 1, como siempre
    })
    it('un Ilimitado que vence antes no estorba a 3 de un paquete normal', async () => {
      const saldos = [
        paquete('I', '2026-07-15T00:00:00Z', { remainingQuantity: 99_999, unlimited: true }),
        paquete('B', '2026-12-31T00:00:00Z', { remainingQuantity: 5 }),
      ]
      expect((await pide(saldos, 3)).preview).toMatchObject({ pack: 'Pack B', after: 2 })
    })
    it('ninguno alcanza solo ⇒ lo dice con el que más tiene; no junta créditos de dos paquetes', async () => {
      const saldos = [
        paquete('A', '2026-07-15T00:00:00Z', { remainingQuantity: 1 }),
        paquete('B', '2026-12-31T00:00:00Z', { remainingQuantity: 2 }),
      ]
      expect((await pide(saldos, 3)).error).toBe(
        'Al paquete "Pack B" de Juan P sólo le quedan 2 de "Clase Yoga": no alcanza para canjear 3.',
      )
    })
  })

  it('errors (does not redeem) if the caller has no StaffVenue row for the venue', async () => {
    mockCustomerFindMany.mockResolvedValueOnce([{ id: 'c1', firstName: 'Juan', lastName: 'P' }])
    mockBalanceFindMany.mockResolvedValueOnce([balance()])
    mockStaffVenueFindFirst.mockResolvedValueOnce(null)
    const out = parse(await call('redeem_credit', { venueId: 'v1', search: 'juan', confirm: true, resolvedBalanceId: 'bal1' }))
    expect(out.ok).toBe(false)
    expect(mockRedeem).not.toHaveBeenCalled()
  })

  it('surfaces a service rejection (e.g. expired) as ok:false', async () => {
    mockCustomerFindMany.mockResolvedValueOnce([{ id: 'c1', firstName: 'Juan', lastName: 'P' }])
    mockBalanceFindMany.mockResolvedValueOnce([balance()])
    mockStaffVenueFindFirst.mockResolvedValueOnce({ id: 'sv-1' })
    mockRedeem.mockRejectedValueOnce(new Error('Los créditos han expirado'))
    const out = parse(await call('redeem_credit', { venueId: 'v1', search: 'juan', confirm: true, resolvedBalanceId: 'bal1' }))
    expect(out.ok).toBe(false)
    expect(out.error).toMatch(/expirado/)
  })
})

// D679 · paquete Ilimitado. Tanda certificada «lecturas» (Codex código r1 #8): ningún campo que ya existía cambia de tipo —
// `credits`, `remaining`, `original` y `after` siguen siendo números, también en un renglón Ilimitado—; lo nuevo va en campos que
// se agregan (`unlimited`, `display`, `used`, `faltas`) y le dicen al modelo que ese número no es un saldo. Paquetes normales, igual.
describe('D679 · Ilimitado en las herramientas de créditos', () => {
  const VENCE = new Date('2026-12-22T18:00:00Z') // 22 de diciembre en México
  const ili = (over: Record<string, unknown> = {}) => ({
    id: 'bal-ili',
    remainingQuantity: 99996,
    unlimited: true,
    product: { name: 'Lagree' },
    creditPackPurchase: { itemBalances: [], expiresAt: VENCE, creditPack: { name: 'Ilimitado' } },
    ...over,
  })
  beforeEach(() => mockVenueFindUnique.mockResolvedValue({ timezone: 'America/Mexico_City' }))

  const salidas = async () => {
    const out: unknown[] = []
    mockGetPacks.mockResolvedValueOnce([
      {
        id: 'cp-ili',
        name: 'Ilimitado',
        price: 2500,
        currency: 'MXN',
        active: true,
        _count: { purchases: 1 },
        items: [
          { product: { name: 'Lagree' }, quantity: 99999, unlimited: true },
          { product: { name: 'Shake' }, quantity: 2, unlimited: false },
        ],
      },
    ])
    out.push(parse(await call('list_credit_packs', { venueId: 'v1' })))

    mockCustomerFindMany.mockResolvedValueOnce([{ id: 'c1', firstName: 'Ana', lastName: 'T' }])
    mockGetPurchases.mockResolvedValueOnce({
      purchases: [
        {
          creditPack: { name: 'Ilimitado' },
          status: 'ACTIVE',
          purchasedAt: new Date('2026-11-22T10:00:00Z'),
          expiresAt: VENCE,
          amountPaid: 2500,
          faltas: { noLlego: 1, cancelTarde: 2 },
          itemBalances: [
            { product: { name: 'Lagree' }, remainingQuantity: 99996, originalQuantity: 99999, unlimited: true },
            { product: { name: 'Shake' }, remainingQuantity: 1, originalQuantity: 2, unlimited: false },
          ],
        },
        {
          creditPack: { name: 'Ilimitado viejo' },
          status: 'REFUNDED',
          purchasedAt: new Date('2026-10-01T10:00:00Z'),
          expiresAt: new Date('2026-10-31T10:00:00Z'),
          amountPaid: 2500,
          itemBalances: [{ product: { name: 'Lagree' }, remainingQuantity: 0, originalQuantity: 99999, unlimited: true }],
        },
      ],
      total: 2,
    })
    out.push(parse(await call('customer_credit_balance', { venueId: 'v1', search: 'ana', includeInactive: true })))

    mockCustomerFindMany.mockResolvedValueOnce([{ id: 'c1', firstName: 'Ana', lastName: 'T' }])
    mockBalanceFindMany.mockResolvedValueOnce([ili()])
    out.push(parse(await call('redeem_credit', { venueId: 'v1', search: 'ana' })))

    mockCustomerFindMany.mockResolvedValueOnce([{ id: 'c1', firstName: 'Ana', lastName: 'T' }])
    mockBalanceFindMany.mockResolvedValueOnce([ili()])
    mockStaffVenueFindFirst.mockResolvedValueOnce({ id: 'sv-1' })
    mockRedeem.mockResolvedValueOnce({ id: 'txn-ili' })
    mockCanjeGuardado.mockResolvedValueOnce(canjeGuardado('txn-ili', 1, 99995, true))
    out.push(parse(await call('redeem_credit', { venueId: 'v1', search: 'ana', confirm: true, resolvedBalanceId: 'bal-ili' })))

    mockCustomerFindMany.mockResolvedValueOnce([{ id: 'c1', firstName: 'Ana', lastName: 'T' }])
    mockPackFindMany.mockResolvedValueOnce([
      { id: 'cp-ili', name: 'Ilimitado', price: 2500, items: [{ quantity: 99999, unlimited: true, product: { name: 'Lagree' } }] },
    ])
    out.push(parse(await call('sell_credit_pack', { venueId: 'v1', customerSearch: 'ana', packSearch: 'ilimitado' })))
    return out
  }

  it('ningún campo que ya existía cambia de tipo: credits, remaining, original y after siguen siendo números', async () => {
    const [lista, saldo, previa, hecho, venta] = (await salidas()) as any[]
    for (const it of [...lista.creditPacks[0].includes, ...venta.preview.includes]) expect(typeof it.credits).toBe('number')
    for (const p of saldo.purchases)
      for (const it of p.items) expect([typeof it.remaining, typeof it.original]).toEqual(['number', 'number'])
    expect([typeof previa.preview.remaining, typeof previa.preview.after, typeof hecho.redeemed.remaining]).toEqual([
      'number',
      'number',
      'number',
    ])
  })

  // hz:3a184f5b:D5: con la vista previa la cajera cobra por fuera; por eso rechaza ANTES de ella (Codex r1 #4). Al confirmar
  // ya cobró: se entrega aunque la clase se apagara entre medias (Codex r2 #1).
  const yogaApagado = () => [
    {
      id: 'cp1',
      name: 'Yoga y Spinning',
      price: 1500,
      items: [
        { quantity: 5, product: { name: 'Yoga', allowCreditRedemption: false, deletedAt: null } },
        { quantity: 5, product: { name: 'Spinning', allowCreditRedemption: true, deletedAt: null } },
      ],
    },
  ]

  it('sell_credit_pack no ofrece la vista previa de un paquete con una clase que no acepta paquetes', async () => {
    mockCustomerFindMany.mockResolvedValueOnce([{ id: 'c1', firstName: 'Ana', lastName: 'T' }])
    mockPackFindMany.mockResolvedValueOnce(yogaApagado())
    const out = parse(await call('sell_credit_pack', { venueId: 'v1', customerSearch: 'ana', packSearch: 'yoga' }))
    expect(out).toMatchObject({ ok: false, notSellable: true })
    expect(out.error).toContain('«Yoga» no acepta paquetes')
    expect(out).not.toHaveProperty('requiresConfirmation')
    expect(mockSell).not.toHaveBeenCalled()
  })

  it('sell_credit_pack dice el tope por cliente ANTES de la vista previa (Codex D5 r3 #1)', async () => {
    mockCustomerFindMany.mockResolvedValueOnce([{ id: 'c1', firstName: 'Ana', lastName: 'T' }])
    mockPackFindMany.mockResolvedValueOnce([
      {
        id: 'cp1',
        name: 'Bienvenida',
        price: 100,
        maxPerCustomer: 1,
        items: [{ quantity: 1, product: { name: 'Yoga', allowCreditRedemption: true, deletedAt: null } }],
      },
    ])
    mockPurchaseCount.mockResolvedValueOnce(1)
    const out = parse(await call('sell_credit_pack', { venueId: 'v1', customerSearch: 'ana', packSearch: 'bien' }))
    expect(out).toMatchObject({ ok: false, notSellable: true })
    expect(out.error).toContain('máximo de 1')
    expect(out).not.toHaveProperty('requiresConfirmation')
    expect(mockPurchaseCount.mock.calls[0][0].where).toMatchObject({ venueId: 'v1', customerId: 'c1', creditPackId: 'cp1' })
  })

  it('sell_credit_pack al confirmar entrega aunque la clase se haya apagado después de la vista previa', async () => {
    mockCustomerFindMany.mockResolvedValueOnce([{ id: 'c1', firstName: 'Ana', lastName: 'T' }])
    mockPackFindMany.mockResolvedValueOnce(yogaApagado())
    mockStaffVenueFindFirst.mockResolvedValueOnce({ id: 'sv-1' })
    mockSell.mockResolvedValueOnce({ id: 'pur-1' })
    const out = parse(await call('sell_credit_pack', { venueId: 'v1', customerSearch: 'ana', packSearch: 'yoga', confirm: true }))
    expect(out).toMatchObject({ ok: true, sold: { purchaseId: 'pur-1' } })
    expect(mockSell).toHaveBeenCalledTimes(1)
  })

  it('list_credit_packs y sell_credit_pack: el renglón Ilimitado agrega unlimited y display; el normal igual que hoy', async () => {
    const [lista, , , , venta] = (await salidas()) as any[]
    expect(lista.creditPacks[0].includes).toEqual([
      { product: 'Lagree', credits: 99999, unlimited: true, display: 'Ilimitado' },
      { product: 'Shake', credits: 2 },
    ])
    expect(venta.preview.includes).toEqual([{ product: 'Lagree', credits: 99999, unlimited: true, display: 'Ilimitado' }])
  })

  it('customer_credit_balance de un Ilimitado: agrega unlimited, used, display y faltas; compra REFUNDED sin used y «reembolsado»', async () => {
    const [, saldo] = (await salidas()) as any[]
    expect(saldo.purchases[0].items).toEqual([
      {
        product: 'Lagree',
        remaining: 99996,
        original: 99999,
        unlimited: true,
        used: 3,
        display: 'Ilimitado · vence el 22 de diciembre de 2026',
      },
      { product: 'Shake', remaining: 1, original: 2 },
    ])
    expect(saldo.purchases[0].faltas).toEqual({ noLlego: 1, cancelTarde: 2 })
    expect(saldo.purchases[1].items).toEqual([
      { product: 'Lagree', remaining: 0, original: 99999, unlimited: true, display: 'Ilimitado · reembolsado' },
    ])
    expect(saldo.purchases[1]).not.toHaveProperty('faltas')
  })

  it('redeem_credit previsualiza «Se registra 1 uso» y marca unlimited', async () => {
    const [, , previa, hecho] = (await salidas()) as any[]
    expect(previa.message).toBe(
      'Se registra 1 uso de «Lagree» del paquete ilimitado «Ilimitado» de Ana T, que vence el 22 de diciembre de 2026.',
    )
    expect(previa.preview).toMatchObject({ remaining: 99996, after: 99995, unlimited: true })
    expect(hecho).toMatchObject({ ok: true, redeemed: { remaining: 99995, unlimited: true, transactionId: 'txn-ili' } })
  })

  it('hz:b32ef103:D1: de un Ilimitado no se canjean varios a la vez, y lo dice antes de confirmar', async () => {
    mockCustomerFindMany.mockResolvedValueOnce([{ id: 'c1', firstName: 'Ana', lastName: 'T' }])
    mockBalanceFindMany.mockResolvedValueOnce([ili({ remainingQuantity: 99_996 })])
    const out = parse(await call('redeem_credit', { venueId: 'v1', search: 'ana', quantity: 3 }))
    expect(out).toEqual({ ok: false, error: 'Un paquete Ilimitado se canjea de uno en uno.' })
  })

  it('paquete normal idéntico a hoy: sin unlimited ni display, y sin consultar la zona', async () => {
    mockCustomerFindMany.mockResolvedValueOnce([{ id: 'c1', firstName: 'Juan', lastName: 'P' }])
    mockBalanceFindMany.mockResolvedValueOnce([ili({ unlimited: false, remainingQuantity: 6 })])
    const out = parse(await call('redeem_credit', { venueId: 'v1', search: 'juan' }))
    expect(out.preview).toEqual({
      customer: 'Juan P',
      product: 'Lagree',
      pack: 'Ilimitado',
      expiresAt: VENCE.toISOString(),
      remaining: 6,
      after: 5,
    })
    expect(out.message).toContain('Se usa 1 crédito')
    expect(mockVenueFindUnique).not.toHaveBeenCalled()
  })
})

// hz:05efe1a4:D2: el cambio de vencimiento nombra con qué empezaba a contar la compra.
describe('hz:05efe1a4:D2 · change_credit_pack_expiration de una compra sin estrenar', () => {
  const cita = { product: { type: 'APPOINTMENTS_SERVICE' }, alsoCovers: [] }
  it.each([
    ['clases', [{ product: { type: 'CLASS' }, alsoCovers: [] }], 'primera clase'],
    ['citas', [cita], 'primera cita'],
    ['un renglón para una cita y una clase', [{ ...cita, alsoCovers: [{ product: { type: 'CLASS' } }] }], 'primera clase o cita'],
  ])('de %s', async (_caso, itemBalances, texto) => {
    mockCustomerFindMany.mockResolvedValueOnce([{ id: 'c1', firstName: 'Ana', lastName: 'T' }])
    mockVenueFindUnique.mockResolvedValue({ timezone: 'America/Mexico_City' })
    mockPurchaseCount.mockResolvedValueOnce(1)
    const purchasedAt = new Date('2027-01-01T18:00:00Z')
    const compra = { id: 'p1', purchasedAt, updatedAt: purchasedAt, expiresAt: null, daysFromFirstClass: 30, creditPack: { name: 'Pack' } }
    mockComprasFindMany.mockResolvedValueOnce([{ ...compra, itemBalances }])

    const out = parse(await call('change_credit_pack_expiration', { venueId: 'v1', search: 'ana', expiresOn: '2027-03-01', reason: 'x' }))

    expect(out.preview.now).toBe(`empieza en su ${texto} · 30 días`)
    expect(out.message).toContain(`servirá hasta el final del 2027-03-01. Deja de contar desde su ${texto}. Vuelve`)
    expect(mockComprasFindMany.mock.calls[0][0].select.itemBalances.select).toMatchObject({
      product: { select: { type: true } },
      alsoCovers: { select: { product: { select: { type: true } } } },
    })
  })
})

// hz:79185340:D6 (Codex código r1 H8 + revisión final M2): las vistas previas de vender y canjear dicen que los días del paquete
// cuentan desde la primera clase. Sin el interruptor, o con la compra ya estrenada, el texto queda igual que hoy.
describe('hz:79185340:D6 · vigencia desde la primera clase en las vistas previas', () => {
  const ana = () => mockCustomerFindMany.mockResolvedValueOnce([{ id: 'c1', firstName: 'Ana', lastName: 'T' }])
  const paquete = (over: Record<string, unknown> = {}) => ({
    id: 'cp1',
    name: 'Pack 10',
    price: 1000,
    maxPerCustomer: null,
    validityDays: 30,
    validityStartsOnFirstClass: false,
    items: [{ quantity: 10, product: { name: 'Yoga', type: 'CLASS', allowCreditRedemption: true, deletedAt: null } }],
    ...over,
  })
  const vender = async (over: Record<string, unknown>) => {
    ana()
    mockPackFindMany.mockResolvedValueOnce([paquete(over)])
    return parse(await call('sell_credit_pack', { venueId: 'v1', customerSearch: 'ana', packSearch: 'pack' }))
  }
  const saldo = (compra: Record<string, unknown>, over: Record<string, unknown> = {}) => ({
    id: 'bal1',
    remainingQuantity: 10,
    product: { name: 'Yoga' },
    creditPackPurchase: {
      id: 'compra1',
      itemBalances: [],
      expiresAt: null,
      daysFromFirstClass: 30,
      creditPack: { name: 'Pack 10' },
      ...compra,
    },
    ...over,
  })
  const canjear = async (b: ReturnType<typeof saldo>) => {
    ana()
    mockBalanceFindMany.mockResolvedValueOnce([b])
    return parse(await call('redeem_credit', { venueId: 'v1', search: 'ana' }))
  }

  it('sell_credit_pack con el interruptor: el texto dice «30 días desde su primera clase» (y lee los dos campos del paquete)', async () => {
    const out = await vender({ validityStartsOnFirstClass: true })
    expect(out.requiresConfirmation).toBe(true)
    expect(out.message).toBe(
      'Se le entrega a Ana T el paquete «Pack 10» de $1,000.00: 10 créditos de Yoga. Vale 30 días desde su primera clase. Aquí no se cobra: los $1,000.00 se cobran aparte, y se suman a lo que ha gastado.',
    )
    expect(mockPackFindMany.mock.calls[0][0].select).toMatchObject({ validityDays: true, validityStartsOnFirstClass: true })
    expect(mockSell).not.toHaveBeenCalled()
  })

  it('hz:05efe1a4:D2 · sell_credit_pack de un paquete de citas → «desde su primera cita»', async () => {
    const facial = { quantity: 10, product: { name: 'Facial', type: 'APPOINTMENTS_SERVICE', allowCreditRedemption: true, deletedAt: null } }
    expect((await vender({ validityStartsOnFirstClass: true, items: [facial] })).message).toContain('Vale 30 días desde su primera cita.')
  })

  it('sell_credit_pack con el interruptor y 1 día → «1 día desde su primera clase»', async () => {
    expect((await vender({ validityStartsOnFirstClass: true, validityDays: 1 })).message).toContain('Vale 1 día desde su primera clase.')
  })

  it('sell_credit_pack sin el interruptor → cuenta desde la entrega; sin días, no vence', async () => {
    expect((await vender({})).message).toMatch(/Vale 30 días desde la entrega: si es hoy, hasta el \d+ de \w+ de \d{4}\./)
    expect((await vender({ validityDays: null })).message).toContain('10 créditos de Yoga. No vence. Aquí no se cobra')
  })

  /** El día en que vence si el primer uso es de hoy, como lo guarda el canje. */
  const siEsHoy = () =>
    new Intl.DateTimeFormat('es-MX', { timeZone: 'America/Mexico_City', dateStyle: 'long' }).format(
      vencimientoDesde(new Date(), 30, 'America/Mexico_City'),
    )

  it('redeem_credit de una compra sin estrenar → dice que empieza hoy y hasta cuándo (y lee los días de la compra)', async () => {
    const out = await canjear(saldo({}))
    expect(out.requiresConfirmation).toBe(true)
    expect(out.message).toBe(
      `Se usa 1 crédito de «Yoga» del paquete «Pack 10» de Ana T: hoy tiene 10 y quedarían 9. Con este uso empieza a contar su vigencia de 30 días: hoy, hasta el ${siEsHoy()}.`,
    )
    expect(mockBalanceFindMany.mock.calls[0][0].select.creditPackPurchase.select).toMatchObject({ daysFromFirstClass: true })
    expect(mockRedeem).not.toHaveBeenCalled()
  })

  it('redeem_credit de un Ilimitado sin estrenar → también lo dice', async () => {
    const out = await canjear(saldo({}, { unlimited: true, remainingQuantity: 99999, product: { name: 'Lagree' } }))
    expect(out.message).toBe(
      `Se registra 1 uso de «Lagree» del paquete ilimitado «Pack 10» de Ana T. Con este uso empieza a contar su vigencia de 30 días: hoy, hasta el ${siEsHoy()}.`,
    )
  })

  it('redeem_credit de una compra ya estrenada (con fecha) → el texto de siempre', async () => {
    const hora = new Date(Date.now() - 10 * 86_400_000)
    mockUsos.mockResolvedValueOnce([{ compra: 'compra1', reservationId: null, hora }])
    const out = await canjear(saldo({ expiresAt: vencimientoDesde(hora, 30, 'America/Mexico_City') }))
    expect(out.message).toBe('Se usa 1 crédito de «Yoga» del paquete «Pack 10» de Ana T: hoy tiene 10 y quedarían 9.')
  })
})

// hz:cf6cbc51:D5: lo que sirve para VARIAS clases dice cuáles en `goodFor`, y su nombre va junto. Lo de una sola clase, idéntico: lo cuidan
// los `toEqual` de arriba. Contra la base real, en `paqueteEnTotal.asistente.integration.test.ts`.
describe('hz:cf6cbc51:D5 · un paquete para varias clases con un solo total', () => {
  const P = (name: string, over: { allowCreditRedemption?: boolean; deletedAt?: Date } = {}) => {
    const banderas = { allowCreditRedemption: true, active: true, deletedAt: null as Date | null }
    return { id: name.toLowerCase(), name, type: 'CLASS' as const, ...banderas, ...over }
  }
  /** Como lo guarda la base: la primera clase en `product` y las demás en `alsoCovers`. */
  const para = ([primera, ...otras]: ReturnType<typeof P>[]) => ({
    productId: primera.id,
    product: primera,
    alsoCovers: otras.map(product => ({ productId: product.id, product })),
  })
  const SEIS = ['Hatha', 'Yin', 'Vinyasa', 'Ashtanga', 'Restaurativo', 'Prenatal'].map(name => P(name))
  const LAS_SEIS = { product: 'Ashtanga, Hatha y 4 más', goodFor: ['Ashtanga', 'Hatha', 'Prenatal', 'Restaurativo', 'Vinyasa', 'Yin'] }
  const NO_ACEPTA = { allowCreditRedemption: false }
  const ana = () => mockCustomerFindMany.mockResolvedValueOnce([{ id: 'c1', firstName: 'Ana', lastName: 'T' }])

  it.each(['list_credit_packs', 'customer_credit_balance', 'redeem_credit', 'sell_credit_pack'])('%s lo dice en su descripción', tool =>
    expect(descripciones.get(tool)).toContain('A pack may be good for several classes with ONE shared total'),
  )

  describe('lo que se vende: las que HOY aceptan paquetes', () => {
    const renglon = (clases: ReturnType<typeof P>[], quantity = 8, unlimited = false) => ({ quantity, unlimited, ...para(clases) })
    /** El servicio de la lista ya entrega la forma del panel. */
    const lista = async (...items: ReturnType<typeof renglon>[]) => {
      const pack = { id: 'cp1', name: '8 clases', price: 1200, currency: 'MXN', active: true, _count: { purchases: 0 } }
      mockGetPacks.mockResolvedValueOnce([{ ...pack, items: items.map(i => conTodasSusClases(i, aceptaPaquetes)) }])
      return parse(await call('list_credit_packs', { venueId: 'v1' })).creditPacks[0]
    }
    /** La venta lee la base. */
    const venta = async (...items: ReturnType<typeof renglon>[]) => {
      ana()
      mockPackFindMany.mockResolvedValueOnce([{ id: 'cp1', name: '8 clases', price: 1200, items }])
      return parse(await call('sell_credit_pack', { venueId: 'v1', customerSearch: 'ana', packSearch: '8' }))
    }

    it('la lista y la vista previa de la venta traen `goodFor`; el renglón de una sola clase, igual que hoy', async () => {
      const items = [renglon(SEIS), renglon([P('Shake')], 2)]
      const includes = [
        { ...LAS_SEIS, credits: 8 },
        { product: 'Shake', credits: 2 },
      ]
      expect((await lista(...items)).includes).toEqual(includes)
      expect((await venta(...items)).preview).toEqual({ customer: 'Ana T', pack: '8 clases', amountPaid: 1200, includes })
    })

    it('la que ya no acepta paquetes y la borrada no salen, aunque una sea la primera; y el paquete se vende', async () => {
      const item = renglon([P('Hatha', NO_ACEPTA), P('Vinyasa', { deletedAt: new Date() }), P('Yin'), P('Ashtanga')])
      const includes = [{ product: 'Ashtanga o Yin', credits: 8, goodFor: ['Ashtanga', 'Yin'] }]
      expect(await lista(item)).toMatchObject({ notSellableBecause: [], includes })
      expect(await venta(item)).toMatchObject({ requiresConfirmation: true, preview: { includes } })
    })

    it('si ninguna acepta van todas: que no se vende ya lo dice `notSellableBecause`', async () => {
      const item = renglon(SEIS.map(clase => ({ ...clase, ...NO_ACEPTA })))
      expect(await lista(item)).toMatchObject({ notSellableBecause: [LAS_SEIS.product], includes: [{ ...LAS_SEIS, credits: 8 }] })
      const no = await venta(item)
      expect(no).toMatchObject({ ok: false, notSellable: true })
      expect(no.error).toContain('«Ashtanga, Hatha y 4 más» no acepta paquetes')
    })

    it('Ilimitado: `goodFor` va después de lo que ya traía', async () => {
      const item = renglon([P('Yin'), P('Hatha')], 99_999, true)
      const includes = [{ product: 'Hatha o Yin', credits: 99_999, unlimited: true, display: 'Ilimitado', goodFor: ['Hatha', 'Yin'] }]
      expect(JSON.stringify((await lista(item)).includes)).toBe(JSON.stringify(includes))
      expect(JSON.stringify((await venta(item)).preview.includes)).toBe(JSON.stringify(includes))
    })
  })

  it('customer_credit_balance: un saldo para varias dice TODAS las que compró, también Ilimitado y reembolsado; el de una sola, igual', async () => {
    mockVenueFindUnique.mockResolvedValue({ timezone: 'America/Mexico_City' })
    const { product, goodFor } = LAS_SEIS
    const saldo = (remainingQuantity: number, originalQuantity: number, unlimited = false) => ({
      ...{ remainingQuantity, originalQuantity, unlimited },
      ...{ product: { name: product }, covers: goodFor.map(name => ({ id: name.toLowerCase(), name })) },
    })
    const compra = (status: string, itemBalances: unknown[]) => ({
      ...{ creditPack: { name: '8 clases' }, status, displayStatus: status, itemBalances },
      ...{ purchasedAt: new Date('2026-12-01T10:00:00Z'), expiresAt: null, amountPaid: 1200 },
    })
    const shake = { product: { name: 'Shake' }, remainingQuantity: 1, originalQuantity: 2 }
    ana()
    mockGetPurchases.mockResolvedValueOnce({
      purchases: [compra('ACTIVE', [saldo(5, 8), shake, saldo(99_996, 99_999, true)]), compra('REFUNDED', [saldo(0, 99_999, true)])],
      total: 2,
    })
    const { purchases } = parse(await call('customer_credit_balance', { venueId: 'v1', search: 'ana', includeInactive: true }))
    // `goodFor`, después de lo que ya traía.
    expect(JSON.stringify(purchases.flatMap((p: { items: unknown[] }) => p.items))).toBe(
      JSON.stringify([
        { product, remaining: 5, original: 8, goodFor },
        { product: 'Shake', remaining: 1, original: 2 },
        { product, remaining: 99_996, original: 99_999, unlimited: true, used: 3, display: 'Ilimitado', goodFor },
        { product, remaining: 0, original: 99_999, unlimited: true, display: 'Ilimitado · reembolsado', goodFor },
      ]),
    )
  })

  describe('redeem_credit', () => {
    const ENERO = new Date('2099-01-10T00:00:00Z')
    const FEBRERO = new Date('2099-02-10T00:00:00Z')
    const saldo = (id: string, clases: string[], remainingQuantity: number, expiresAt: Date | null = ENERO) => ({
      ...{ id, remainingQuantity, unlimited: false, ...para(clases.map(name => P(name))) },
      creditPackPurchase: { itemBalances: [], expiresAt, daysFromFirstClass: null as number | null, creditPack: { name: `Pack ${id}` } },
    })
    const canjear = async (saldos: ReturnType<typeof saldo>[], args: Record<string, unknown> = {}) => {
      ana()
      mockBalanceFindMany.mockResolvedValueOnce(saldos)
      return parse(await call('redeem_credit', { venueId: 'v1', search: 'ana', ...args }))
    }

    it('un solo paquete para varias no es «varios servicios»: no pregunta, y dice el nombre junto', async () => {
      const uno = [saldo('A', ['Yin', 'Hatha'], 8)]
      const out = await canjear(uno)
      expect(out).toMatchObject({ preview: { product: 'Hatha o Yin', pack: 'Pack A', remaining: 8, after: 7 } })
      expect(out.message).toContain('Se usa 1 crédito de «Hatha o Yin» del paquete «Pack A» de Ana T: hoy tiene 8 y quedarían 7.')
      expect((await canjear(uno, { quantity: 9 })).error).toBe(
        'Al paquete "Pack A" de Ana T sólo le quedan 8 de "Hatha o Yin": no alcanza para canjear 9.',
      )
    })

    // Con cuatro o más, el nombre junto no deja ver si entra la que pidieron: «Yin» también encuentra «Yin restaurativo».
    it('la vista previa dice para cuáles sirve; con una sola clase, igual que hoy', async () => {
      const goodFor = ['Ashtanga', 'Hatha', 'Vinyasa', 'Yin restaurativo']
      const cuatro = saldo('A', ['Yin restaurativo', 'Hatha', 'Vinyasa', 'Ashtanga'], 8)
      expect((await canjear([cuatro], { product: 'yin' })).preview).toMatchObject({ product: 'Ashtanga, Hatha y 2 más', goodFor })
      expect((await canjear([{ ...cuatro, unlimited: true }])).preview).toMatchObject({ unlimited: true, goodFor })
      expect((await canjear([saldo('A', ['Yin'], 8)])).preview).not.toHaveProperty('goodFor')
    })

    it('ya hecho, también dice el nombre junto', async () => {
      mockStaffVenueFindFirst.mockResolvedValueOnce({ id: 'sv-1' })
      mockRedeem.mockResolvedValueOnce({ id: 'txn1' })
      const hecho = canjeGuardado('txn1', 1, 7)
      const creditItemBalance = { ...hecho.creditItemBalance, ...para([P('Yin'), P('Hatha')]) }
      mockCanjeGuardado.mockResolvedValueOnce({ ...hecho, creditItemBalance })
      const out = await canjear([saldo('A', ['Yin', 'Hatha'], 8)], { confirm: true, resolvedBalanceId: 'A' })
      expect(out).toMatchObject({ ok: true, redeemed: { product: 'Hatha o Yin', quantity: 1, remaining: 7 } })
      expect(mockAudit.mock.calls[0][1].data).toMatchObject({ product: 'Hatha o Yin' })
    })

    it('dos paquetes que sirven para lo mismo: no pregunta, aunque su primera clase sea otra', async () => {
      const out = await canjear([saldo('A', ['Hatha', 'Yin'], 5), saldo('B', ['Yin', 'Hatha'], 3)])
      expect(out).toMatchObject({ preview: { product: 'Hatha o Yin', pack: 'Pack B' } })
    })

    it('si no sirven para lo mismo pregunta, con los nombres sueltos, sin repetir y en orden', async () => {
      // Los dos empiezan por Yin: por la primera clase parecían lo mismo.
      const dos = [saldo('A', ['Yin', 'Hatha'], 8), saldo('B', ['Yin'], 4)]
      const error = 'Ana T tiene créditos de varios servicios — especifica cuál con "product".'
      expect(await canjear(dos)).toEqual({ ok: false, ambiguous: true, error, available: ['Hatha', 'Yin'] })
      const tres = [...dos, saldo('C', ['Vinyasa', 'Ashtanga', 'Yin'], 1)]
      expect((await canjear(tres)).available).toEqual(['Ashtanga', 'Hatha', 'Vinyasa', 'Yin'])
    })

    describe('con dos que sirven para la clase', () => {
      const elige = async (gana: ReturnType<typeof saldo>, otro: ReturnType<typeof saldo>) => {
        // Llegue como llegue de la base.
        expect(await canjear([gana, otro], { product: 'yin' })).toMatchObject({ preview: { pack: `Pack ${gana.id}` } })
        expect(await canjear([otro, gana], { product: 'yin' })).toMatchObject({ preview: { pack: `Pack ${gana.id}` } })
      }

      it('gana el que vence antes, aunque sirva para más clases y tenga más', async () => {
        const antes = saldo('B', ['Yin', 'Hatha'], 8, ENERO)
        await elige(antes, saldo('A', ['Yin'], 1, FEBRERO))
        await elige(antes, saldo('A', ['Yin'], 1, null))
      })

      // Los dos sin fecha, pero en uno los días empiezan con su primera clase: canjearlo se los pondría a correr.
      it.each([true, false])('sin vencimiento, el que sigue sin estrenar va al final (Ilimitado: %s)', async unlimited => {
        const sinEstrenar = { ...saldo('A', ['Yin'], unlimited ? 99_999 : 1, null), unlimited }
        sinEstrenar.creditPackPurchase = { ...sinEstrenar.creditPackPurchase, daysFromFirstClass: 30 }
        await elige(saldo('B', ['Yin', 'Hatha'], 7, null), sinEstrenar)
      })

      it('si vencen en el mismo instante, primero el Ilimitado: no gasta nada', async () => {
        await elige({ ...saldo('B', ['Yin', 'Hatha'], 99_999), unlimited: true }, saldo('A', ['Yin'], 1))
      })

      // `Infinity - Infinity` es `NaN`: sin pasar al siguiente criterio, ganaba el que la base diera primero.
      it.each([
        ['vencen en el mismo instante', ENERO],
        ['ninguno vence', null],
      ])('%s: el que sirve para menos clases (deja libre el más flexible), el que tiene menos y al final por id', async (_n, vence) => {
        await elige(saldo('B', ['Yin'], 9, vence), saldo('A', ['Yin', 'Hatha'], 1, vence))
        await elige(saldo('B', ['Yin'], 3, vence), saldo('A', ['Yin'], 4, vence))
        await elige(saldo('A', ['Yin'], 3, vence), saldo('B', ['Yin'], 3, vence))
      })
    })
  })
})
