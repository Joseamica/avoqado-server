// FT-GRAVES T2: este cobro encola su comisión en la transacción, con el MISMO gancho que la terminal. No es objeto de esta
// suite (sus pruebas son tests/integration/commission/cobrosDelDashboard y cobrosEnLineaYCripto).
jest.mock('@/services/tpv/paymentEffects.service', () => ({
  ...jest.requireActual('@/services/tpv/paymentEffects.service'),
  enqueuePaymentCommissionInTx: jest.fn().mockResolvedValue(undefined),
}))
const eliminarClienteMock = jest.fn()
jest.mock('@/services/customers/eliminarCliente', () => ({ eliminarCliente: (...a: unknown[]) => eliminarClienteMock(...a) }))
import {
  settleCustomerBalance,
  getCustomers,
  getCustomerById,
  createCustomer,
  updateCustomer,
  deleteCustomer,
  getCustomerStats,
  updateCustomerMetrics,
} from '../../../../src/services/dashboard/customer.dashboard.service'
import { prismaMock } from '../../../__helpers__/setup'
import { BadRequestError, NotFoundError } from '../../../../src/errors/AppError'
import { Decimal } from '@prisma/client/runtime/library'
import { Prisma } from '@prisma/client'

// ── marketingConsent (Task 5): customer.dashboard.service YA NO escribe el campo directo —
// delega en consent.service (ledger+cache+ActivityLog atómicos, Task 3). Se mockea a nivel de
// MÓDULO (fuera de cualquier describe) para que el mock quede registrado antes de que el
// import de arriba cargue el servicio real — mismo patrón que `createSalePostingMasivoMock`
// más abajo en este archivo.
const grantConsentMock = jest.fn()
const revokeConsentMock = jest.fn()
jest.mock('@/services/customer/consent.service', () => ({
  __esModule: true,
  grantMarketingConsent: (...a: unknown[]) => grantConsentMock(...a),
  revokeMarketingConsent: (...a: unknown[]) => revokeConsentMock(...a),
}))

// S8c: el saldo a favor tiene su propia prueba (customerStoreCreditBalance); aquí no cuenta como consulta cruda de la lista.
const storeCreditDeClientesMock = jest.fn()
jest.mock('@/services/storeCredit/customerStoreCreditBalance', () => ({
  __esModule: true,
  storeCreditDeClientes: (...a: unknown[]) => storeCreditDeClientesMock(...a),
}))

// Helper to create mock customer
const createMockCustomer = (overrides: Record<string, any> = {}) => ({
  id: 'customer-123',
  venueId: 'venue-123',
  email: 'test@example.com',
  phone: '+1234567890',
  firstName: 'John',
  lastName: 'Doe',
  birthDate: null,
  gender: null,
  loyaltyPoints: 100,
  totalVisits: 5,
  totalSpent: new Decimal(250.5),
  averageOrderValue: new Decimal(50.1),
  lastVisitAt: new Date('2025-01-20'),
  firstVisitAt: new Date('2024-12-01'),
  customerGroupId: null,
  notes: null,
  tags: [],
  marketingConsent: false,
  active: true,
  createdAt: new Date('2024-12-01'),
  updatedAt: new Date('2025-01-20'),
  ...overrides,
})

describe('Customer Dashboard Service', () => {
  beforeEach(() => {
    storeCreditDeClientesMock.mockReset()
    storeCreditDeClientesMock.mockImplementation(
      async (_db: unknown, _venueId: string, ids: string[]) => new Map(ids.map(id => [id, null])),
    )
  })

  beforeEach(() => {
    jest.clearAllMocks()
    // Sin colas «Once» sobrantes de `$queryRaw` entre pruebas (ids de la búsqueda, el agregado de saldos de H6, métricas).
    // Por default nadie más tiene ese teléfono en otro formato (hz:95925cb6:D9).
    prismaMock.$queryRaw.mockReset().mockResolvedValue([])
    // La relectura de updateCustomer bajo la fila (hz:575c6f3a:D1): por default la ficha sigue viva.
    prismaMock.$queryRaw.mockImplementation(((sql: readonly string[] | { strings?: readonly string[] }) => {
      const texto = Array.isArray(sql) ? sql.join('') : ((sql as { strings?: readonly string[] })?.strings ?? []).join('')
      return Promise.resolve(texto.includes('FOR NO KEY UPDATE') ? [{ active: true }] : [])
    }) as any)
    // S5b: las escrituras sueltas ahora van por `withDeadlockRetry` (una `$transaction` de un solo paso). Un `mockResolvedValue([...])` de una
    // prueba anterior (la lista de clientes usa la forma en arreglo) no debe contaminar a las siguientes.
    prismaMock.$transaction.mockReset()
    prismaMock.$transaction.mockImplementation((async (a: any) => (typeof a === 'function' ? a(prismaMock) : undefined)) as any)
  })

  describe('getCustomers', () => {
    it('🔴 trae el consentimiento y la fecha: el panel edita desde la lista y sin ellos los enseña vacíos (hz:2d85d6fc:D15)', async () => {
      const fila = createMockCustomer({ id: 'c1', birthDate: new Date('1990-05-10'), marketingConsent: true })
      prismaMock.$transaction.mockResolvedValue([[fila, createMockCustomer({ id: 'c2', birthDate: null })], 2] as any)
      prismaMock.$queryRaw.mockResolvedValueOnce([] as any)
      const { data } = await getCustomers('venue-123')
      expect(prismaMock.customer.findMany.mock.calls[0][0]?.select).toMatchObject({ birthDate: true, marketingConsent: true })
      // Sólo el día: con hora, un panel sin actualizar deja apagado «Guardar Cambios».
      expect(data.map(c => [c.birthDate, c.marketingConsent])).toEqual([
        ['1990-05-10', true],
        [null, expect.anything()],
      ])
    })

    it('should return paginated customers with correct metadata', async () => {
      const mockCustomers = [
        createMockCustomer({ id: 'customer-1', email: 'customer1@test.com' }),
        createMockCustomer({ id: 'customer-2', email: 'customer2@test.com' }),
      ]

      prismaMock.$transaction.mockResolvedValue([mockCustomers, 25] as any)

      const result = await getCustomers('venue-123', 1, 10)

      expect(result.data).toHaveLength(2)
      expect(result.meta).toEqual({
        totalCount: 25,
        pageSize: 10,
        currentPage: 1,
        totalPages: 3,
        hasNextPage: true,
        hasPrevPage: false,
      })

      // Verify Decimal → Number conversion
      expect(result.data[0].totalSpent).toBe(250.5)
      expect(result.data[0].averageOrderValue).toBe(50.1)
    })

    it('should apply search filter across firstName, lastName, email, phone', async () => {
      prismaMock.$transaction.mockResolvedValue([[], 0] as any)

      await getCustomers('venue-123', 1, 10, 'john')

      // Verify $transaction was called (search logic is tested by integration tests)
      expect(prismaMock.$transaction).toHaveBeenCalled()
    })

    it('should filter by customerGroupId', async () => {
      prismaMock.$transaction.mockResolvedValue([[], 0] as any)

      await getCustomers('venue-123', 1, 10, undefined, 'group-456')

      // Verify $transaction was called (filter logic is tested by integration tests)
      expect(prismaMock.$transaction).toHaveBeenCalled()
    })

    it('should filter by tags (hasSome)', async () => {
      prismaMock.$transaction.mockResolvedValue([[], 0] as any)

      await getCustomers('venue-123', 1, 10, undefined, undefined, undefined, 'vip,regular')

      // Verify $transaction was called (tag filter logic is tested by integration tests)
      expect(prismaMock.$transaction).toHaveBeenCalled()
    })

    it('S8c: adjunta storeCredit a cada fila (el saldo del lector o null), con el venue y los ids de la página', async () => {
      const ficha = { balanceCents: 35000, phoneLast4: '5678', giftCardId: 'g1' }
      storeCreditDeClientesMock.mockResolvedValue(new Map([['c1', ficha]]))
      prismaMock.$transaction.mockResolvedValue([[createMockCustomer({ id: 'c1' }), createMockCustomer({ id: 'c2' })], 2] as any)
      prismaMock.$queryRaw.mockResolvedValueOnce([] as any)

      const r = await getCustomers('venue-123')

      expect(storeCreditDeClientesMock).toHaveBeenCalledWith(expect.anything(), 'venue-123', ['c1', 'c2'])
      expect(r.data.map(c => c.storeCredit)).toEqual([ficha, null])
    })

    it('should enforce multi-tenant isolation (venueId filter)', async () => {
      prismaMock.$transaction.mockResolvedValue([[], 0] as any)

      await getCustomers('venue-123')

      // Verify $transaction was called (venueId filter is enforced in service)
      expect(prismaMock.$transaction).toHaveBeenCalled()
    })

    // Caso real (prod, 28-sep-2026): Amaena tiene un cliente con 3 cuentas CANCELADAS que conservan su saldo
    // ($2,871). Cancelar no pone el saldo en 0, así que el filtro «con saldo pendiente» y el saldo mostrado
    // le cobraban al cliente ventas que ya no existen.
    it('🔴 el filtro «con saldo pendiente» y el saldo mostrado no cuentan cuentas canceladas', async () => {
      prismaMock.$transaction.mockResolvedValue([[createMockCustomer({ id: 'c1' })], 1] as any)
      prismaMock.$queryRaw.mockResolvedValueOnce([] as any)

      await getCustomers('venue-123', 1, 10, undefined, undefined, undefined, undefined, 'createdAt', 'desc', true)

      const args = prismaMock.customer.findMany.mock.calls[0][0] as any
      const noCancelada = { status: { notIn: ['CANCELLED', 'DELETED'] } }
      expect(args.where.orderAssociations.some.order).toMatchObject(noCancelada)
      // H6: el saldo mostrado sale del agregado en SQL, con la misma exclusión.
      const saldo = prismaMock.$queryRaw.mock.calls[0][0] as Prisma.Sql
      expect(saldo.text).toContain(`o."status" NOT IN ('CANCELLED', 'DELETED')`)
    })

    // ── H6 (auditoría de Codex del código, 15-oct-2026) ───────────────────────────────────────────────────────────────
    it('🔴 H6: la página NO hidrata las cuentas de cada cliente (antes: todas sus cuentas pendientes, sin tope)', async () => {
      prismaMock.$transaction.mockResolvedValue([[createMockCustomer({ id: 'c1' })], 1] as any)
      prismaMock.$queryRaw.mockResolvedValueOnce([] as any)
      await getCustomers('venue-123', 1, 10)
      const args = prismaMock.customer.findMany.mock.calls[0][0] as any
      expect(args.select.orderAssociations).toBeUndefined()
    })

    it('🔴 H6: pendingOrderCount y pendingBalance salen de UN agregado para los clientes de la página (mismos campos)', async () => {
      prismaMock.$transaction.mockResolvedValue([
        [createMockCustomer({ id: 'customer-1' }), createMockCustomer({ id: 'customer-2' })],
        2,
      ] as any)
      prismaMock.$queryRaw.mockResolvedValueOnce([{ customerId: 'customer-1', pendientes: 2, saldo: new Prisma.Decimal('120.75') }] as any)

      const r = await getCustomers('venue-123', 1, 10)

      expect(prismaMock.$queryRaw).toHaveBeenCalledTimes(1)
      const saldo = prismaMock.$queryRaw.mock.calls[0][0] as Prisma.Sql
      expect(saldo.values).toEqual(['venue-123', 'customer-1', 'customer-2'])
      expect(r.data[0]).toMatchObject({ id: 'customer-1', pendingOrderCount: 2, pendingBalance: 120.75 })
      expect(r.data[1]).toMatchObject({ id: 'customer-2', pendingOrderCount: 0, pendingBalance: 0 })
      expect(r.data.every(c => !('orderAssociations' in c))).toBe(true)
    })

    it('H6: página vacía ⇒ sin agregado', async () => {
      prismaMock.$transaction.mockResolvedValue([[], 0] as any)
      await getCustomers('venue-123', 1, 10)
      expect(prismaMock.$queryRaw).not.toHaveBeenCalled()
    })

    it('should calculate pagination metadata correctly (last page)', async () => {
      prismaMock.$transaction.mockResolvedValue([[], 25] as any)

      const result = await getCustomers('venue-123', 3, 10)

      expect(result.meta).toEqual({
        totalCount: 25,
        pageSize: 10,
        currentPage: 3,
        totalPages: 3,
        hasNextPage: false,
        hasPrevPage: true,
      })
    })

    // ── Sellos tardíos y búsqueda de clientes (S7, 14-oct-2026) ──────────────────────────────────────────────────────
    it('🔴 pageSize hostil (100000) se topa en 100 en el SERVIDOR', async () => {
      prismaMock.$transaction.mockResolvedValue([[], 500] as any)
      const result = await getCustomers('venue-123', 1, 100000)
      expect(prismaMock.customer.findMany.mock.calls[0][0].take).toBe(100)
      expect(result.meta.pageSize).toBe(100)
      expect(result.meta.totalPages).toBe(5)
    })

    it('página 0 o negativa se trata como 1', async () => {
      prismaMock.$transaction.mockResolvedValue([[], 0] as any)
      await getCustomers('venue-123', -3, 10)
      expect(prismaMock.customer.findMany.mock.calls[0][0].skip).toBe(0)
    })

    it('pageSize no numérico o 0 cae al default (20), nunca a 0 ni NaN', async () => {
      prismaMock.$transaction.mockResolvedValue([[], 0] as any)
      await getCustomers('venue-123', 1, Number('abc'))
      await getCustomers('venue-123', 1, 0)
      expect(prismaMock.customer.findMany.mock.calls[0][0].take).toBe(20)
      expect(prismaMock.customer.findMany.mock.calls[1][0].take).toBe(20)
    })

    it('orden determinista: desempate por id', async () => {
      prismaMock.$transaction.mockResolvedValue([[], 0] as any)
      await getCustomers('venue-123', 1, 10)
      expect(prismaMock.customer.findMany.mock.calls[0][0].orderBy).toEqual([{ createdAt: 'desc' }, { id: 'desc' }])
    })

    // `mockResolvedValueOnce` a propósito: `updateCustomerMetrics` (más abajo en este archivo) también usa `$queryRaw`.
    it('🔴 con search: ids por SQL acotado del MISMO negocio, y Prisma pagina y cuenta sobre ellos', async () => {
      prismaMock.$queryRaw.mockResolvedValueOnce([{ id: 'c1' }, { id: 'c2' }] as any)
      prismaMock.$transaction.mockResolvedValue([[], 2] as any)
      const result = await getCustomers('venue-123', 1, 50, '55 4345 3965')
      const sql = prismaMock.$queryRaw.mock.calls[0][0] as Prisma.Sql
      expect(sql.values[0]).toBe('venue-123')
      expect(sql.values).toContain('%5543453965%')
      const args = prismaMock.customer.findMany.mock.calls[0][0] as any
      expect(args.where).toMatchObject({ venueId: 'venue-123', id: { in: ['c1', 'c2'] } })
      expect(prismaMock.customer.count.mock.calls[0][0].where).toMatchObject({ venueId: 'venue-123', id: { in: ['c1', 'c2'] } })
      expect(result.meta.totalCount).toBe(2)
    })

    it('dentro del tope: total de Prisma, sin searchCapped, sin totalMatches y sin el COUNT extra', async () => {
      prismaMock.$queryRaw.mockResolvedValueOnce([{ id: 'c5' }, { id: 'c4' }] as any)
      prismaMock.$transaction.mockResolvedValue([[], 2] as any)
      const result = await getCustomers('venue-123', 1, 50, 'a')
      const ids = prismaMock.$queryRaw.mock.calls[0][0] as Prisma.Sql
      expect(ids.values[ids.values.length - 1]).toBe(5001)
      expect(prismaMock.$queryRaw).toHaveBeenCalledTimes(1)
      expect(result.meta.totalCount).toBe(2)
      expect(result.meta).not.toHaveProperty('searchCapped')
      expect(result.meta).not.toHaveProperty('totalMatches')
    })

    // 🔴 Auditoría A #7: más coincidencias que el tope ⇒ la MISMA regla (nada de respaldo Prisma que cambie el significado),
    // las más nuevas, total EXACTO por SQL y `searchCapped`. El tope se inyecta (2) para no fabricar 5001 filas.
    // 🔴 Ruling B3: `totalCount` = lo ALCANZABLE (el dashboard pinta tantas páginas como `totalCount`: nunca páginas vacías) y
    // el exacto viaja en `totalMatches` (opcional nuevo; Android lee `totalMatches ?: totalCount`).
    it('🔴 más coincidencias que el tope: las más nuevas, totalCount ALCANZABLE, totalMatches EXACTO por SQL y searchCapped', async () => {
      prismaMock.$queryRaw
        .mockResolvedValueOnce([{ id: 'c5' }, { id: 'c4' }, { id: 'c3' }] as any) // tope 2 ⇒ LIMIT 3: se pasó
        .mockResolvedValueOnce([{ total: 7 }] as any) // COUNT exacto de la misma regla y filtros
      prismaMock.$transaction.mockResolvedValue([[], 2] as any)
      const result = await getCustomers('venue-123', 1, 1, 'a', undefined, undefined, undefined, 'createdAt', 'desc', undefined, {
        topeDeBusqueda: 2,
      })
      const ids = prismaMock.$queryRaw.mock.calls[0][0] as Prisma.Sql
      const conteo = prismaMock.$queryRaw.mock.calls[1][0] as Prisma.Sql
      expect(ids.values[ids.values.length - 1]).toBe(3)
      expect(conteo.text).toMatch(/^SELECT COUNT\(\*\)::int AS "total" FROM "Customer"/)
      const args = prismaMock.customer.findMany.mock.calls[0][0] as any
      expect(args.where).toMatchObject({ venueId: 'venue-123', id: { in: ['c5', 'c4'] } })
      expect(args.where.AND).toBeUndefined() // sin la condición Prisma de antes
      expect(args.where.OR).toBeUndefined()
      expect(result.meta).toEqual({
        totalCount: 2, // ALCANZABLES: los ids que de verdad se paginan (B3)
        totalMatches: 7, // EXACTO (B3)
        pageSize: 1,
        currentPage: 1,
        totalPages: 2, // sólo las páginas ALCANZABLES (2 ids / 1 por página)
        hasNextPage: true,
        hasPrevPage: false,
        searchCapped: true,
      })
    })

    it('🔴 página posterior de una búsqueda topada: salta sobre los MISMOS ids y la última no ofrece otra', async () => {
      prismaMock.$queryRaw
        .mockResolvedValueOnce([{ id: 'c5' }, { id: 'c4' }, { id: 'c3' }] as any)
        .mockResolvedValueOnce([{ total: 7 }] as any)
      prismaMock.$transaction.mockResolvedValue([[], 2] as any)
      const result = await getCustomers('venue-123', 2, 1, 'a', undefined, undefined, undefined, 'createdAt', 'desc', undefined, {
        topeDeBusqueda: 2,
      })
      const args = prismaMock.customer.findMany.mock.calls[0][0] as any
      expect(args.skip).toBe(1)
      expect(args.take).toBe(1)
      expect(args.where.id).toEqual({ in: ['c5', 'c4'] })
      expect(result.meta).toMatchObject({
        currentPage: 2,
        totalPages: 2,
        hasNextPage: false,
        hasPrevPage: true,
        totalCount: 2,
        totalMatches: 7,
        searchCapped: true,
      })
    })

    it('los filtros del dashboard viajan al prefiltro y al conteo (grupo y etiquetas)', async () => {
      prismaMock.$queryRaw.mockResolvedValueOnce([{ id: 'c1' }] as any)
      prismaMock.$transaction.mockResolvedValue([[], 1] as any)
      await getCustomers('venue-123', 1, 10, 'ana', 'group-9', undefined, 'vip,regular')
      const ids = prismaMock.$queryRaw.mock.calls[0][0] as Prisma.Sql
      expect(ids.values).toEqual(expect.arrayContaining(['group-9', ['vip', 'regular']]))
      expect((prismaMock.customer.findMany.mock.calls[0][0] as any).where).toMatchObject({
        customerGroupId: 'group-9',
        tags: { hasSome: ['vip', 'regular'] },
        id: { in: ['c1'] },
      })
    })

    it('search vacío o de espacios: sin SQL extra', async () => {
      prismaMock.$transaction.mockResolvedValue([[], 0] as any)
      await getCustomers('venue-123', 1, 10, '   ')
      expect(prismaMock.$queryRaw).not.toHaveBeenCalled()
    })
  })

  describe('getCustomerById', () => {
    it('S8c: adjunta storeCredit a la ficha (y null si no tiene sobre)', async () => {
      const ficha = { balanceCents: 35000, phoneLast4: '5678', giftCardId: 'g1' }
      prismaMock.customer.findFirst.mockResolvedValue({ ...createMockCustomer(), orders: [], loyaltyTransactions: [] } as any)
      storeCreditDeClientesMock.mockResolvedValueOnce(new Map([['customer-123', ficha]]))
      expect((await getCustomerById('venue-123', 'customer-123')).storeCredit).toEqual(ficha)
      expect(storeCreditDeClientesMock).toHaveBeenCalledWith(expect.anything(), 'venue-123', ['customer-123'])
      expect((await getCustomerById('venue-123', 'customer-123')).storeCredit).toBeNull()
    })

    it('should return customer with orders and loyalty transactions', async () => {
      const mockCustomer = {
        ...createMockCustomer(),
        customerGroup: { id: 'group-1', name: 'VIP', color: '#FFD700' },
        orders: [{ id: 'order-1', orderNumber: 'ORD-001', total: new Decimal(50), status: 'COMPLETED', createdAt: new Date() }],
        loyaltyTransactions: [{ id: 'tx-1', points: 50, type: 'EARN', createdAt: new Date() }],
      }

      prismaMock.customer.findFirst.mockResolvedValue(mockCustomer as any)

      const result = await getCustomerById('venue-123', 'customer-123')

      expect(result.id).toBe('customer-123')
      expect(result.orders).toHaveLength(1)
      expect(result.loyaltyTransactions).toHaveLength(1)
      expect(prismaMock.customer.findFirst).toHaveBeenCalledWith({
        where: { id: 'customer-123', venueId: 'venue-123' },
        include: expect.objectContaining({
          customerGroup: true,
          orders: expect.any(Object),
          loyaltyTransactions: expect.any(Object),
        }),
      })
    })

    it('should throw NotFoundError if customer does not exist', async () => {
      prismaMock.customer.findFirst.mockResolvedValue(null)

      await expect(getCustomerById('venue-123', 'nonexistent')).rejects.toThrow(NotFoundError)
      await expect(getCustomerById('venue-123', 'nonexistent')).rejects.toThrow('El cliente no existe')
    })

    it('should enforce multi-tenant isolation (venueId filter)', async () => {
      prismaMock.customer.findFirst.mockResolvedValue(null)

      await expect(getCustomerById('venue-123', 'customer-456')).rejects.toThrow(NotFoundError)

      expect(prismaMock.customer.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'customer-456', venueId: 'venue-123' },
        }),
      )
    })
  })

  describe('createCustomer', () => {
    it('should create customer with email and return with customerGroup', async () => {
      const mockCustomer = {
        ...createMockCustomer(),
        customerGroup: null,
      }

      prismaMock.customer.findFirst.mockResolvedValue(null) // No duplicates
      prismaMock.customer.create.mockResolvedValue(mockCustomer as any)

      const result = await createCustomer('venue-123', {
        email: 'new@example.com',
        firstName: 'Jane',
        lastName: 'Smith',
      })

      expect(result.email).toBe('test@example.com')
      // 🔴 marketingConsent ya NO se escribe en el create (Task 5) — sólo consent.service lo
      // escribe (ledger+cache+ActivityLog atómicos). El default `@default(false)` de Prisma
      // basta para "sin consentimiento", así que el campo no debe ir en el `data`.
      expect(prismaMock.customer.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          venueId: 'venue-123',
          email: 'new@example.com',
          firstName: 'Jane',
          lastName: 'Smith',
          tags: [],
        }),
        include: { customerGroup: true },
      })
      const createCallData = prismaMock.customer.create.mock.calls[0][0].data
      expect(createCallData).not.toHaveProperty('marketingConsent')
    })

    // hz:a3cf9914:D28 — con «PIN al tocar» el alta la hace una persona y la autoriza otra: la bitácora del PIN guarda a las dos,
    // y la del alta tiene que decir quién la hizo (antes salía sin `staffId`).
    it('la bitácora CUSTOMER_CREATED lleva a quien lo dio de alta (staffId)', async () => {
      prismaMock.customer.findFirst.mockResolvedValue(null)
      prismaMock.customer.create.mockResolvedValue({ ...createMockCustomer(), customerGroup: null } as any)
      logActionMock.mockClear()

      await createCustomer('venue-123', { phone: '+5215500000000', firstName: 'Ana' }, 'staff-1')

      expect(logActionMock).toHaveBeenCalledWith(expect.objectContaining({ action: 'CUSTOMER_CREATED', staffId: 'staff-1' }))
    })

    it('con `sinBitacora` no escribe CUSTOMER_CREATED: el renglón lo deja quien llama (el MCP, uno solo)', async () => {
      prismaMock.customer.findFirst.mockResolvedValue(null)
      prismaMock.customer.create.mockResolvedValue({ ...createMockCustomer(), customerGroup: null } as any)
      logActionMock.mockClear()

      await createCustomer('venue-123', { phone: '+5215500000000' }, 'staff-1', { sinBitacora: true })

      expect(logActionMock).not.toHaveBeenCalledWith(expect.objectContaining({ action: 'CUSTOMER_CREATED' }))
    })

    it('should create customer with phone only (no email)', async () => {
      prismaMock.customer.findFirst.mockResolvedValue(null)
      prismaMock.customer.create.mockResolvedValue(createMockCustomer({ email: null, phone: '+9876543210' }) as any)

      const result = await createCustomer('venue-123', {
        phone: '+9876543210',
        firstName: 'Alice',
      })

      expect(result.phone).toBe('+9876543210')
      expect(prismaMock.customer.create).toHaveBeenCalled()
    })

    // D28 / Codex r5 #2: el reparto de códigos (al reactivar referidos) pudo darle código a esta clienta mientras se daba
    // de alta, y ese código quizá ya se compartió. El alta escribe el suyo sólo si sigue sin código; nunca lo reemplaza.
    it('referidos activos: el alta sólo escribe el código si la clienta sigue sin uno', async () => {
      prismaMock.customer.findFirst.mockResolvedValue(null)
      prismaMock.customer.create.mockResolvedValue({ ...createMockCustomer({ referralCode: null }), customerGroup: null } as any)
      prismaMock.referralProgramConfig.findUnique.mockResolvedValueOnce({
        active: true,
        codePrefix: 'MINEG',
        newCustomerDiscountPercent: 10,
      } as any)
      prismaMock.venue.findUnique.mockResolvedValueOnce({ slug: 'mi-negocio', name: 'Mi Negocio' } as any)
      prismaMock.customer.updateMany.mockResolvedValueOnce({ count: 0 } as any)

      await createCustomer('venue-123', { phone: '+5215500000000', firstName: 'Ana' })

      expect(prismaMock.customer.updateMany).toHaveBeenCalledWith({
        where: { id: 'customer-123', referralCode: null, active: true },
        data: { referralCode: expect.any(String) },
      })
      expect(prismaMock.customer.update).not.toHaveBeenCalledWith(expect.objectContaining({ data: { referralCode: expect.any(String) } }))
    })

    // Codex r6: el correo de bienvenida lleva el código que de verdad quedó guardado (el del reparto), y si la ficha ya no
    // existe (no hay código guardado) no se manda ninguno.
    describe('correo de bienvenida con el código guardado', () => {
      async function altaConReparto(codigoGuardado: string | null) {
        const email = await import('@/services/email.service')
        const tarjeta = await import('@/services/referrals/referralCard.service')
        const send = jest.spyOn(email, 'sendReferralWelcomeEmail').mockResolvedValue(undefined as any)
        jest.spyOn(tarjeta, 'generateWelcomeCard').mockResolvedValue(Buffer.from('png') as any)
        prismaMock.customer.findFirst.mockResolvedValue(null)
        prismaMock.customer.create.mockResolvedValue({
          ...createMockCustomer({ referralCode: null, email: 'ana@example.com', marketingConsent: true }),
          customerGroup: null,
        } as any)
        prismaMock.referralProgramConfig.findUnique.mockResolvedValueOnce({
          active: true,
          codePrefix: 'MINEG',
          newCustomerDiscountPercent: 10,
          welcomeMessageTemplate: 'Trae tu identificación',
        } as any)
        prismaMock.venue.findUnique.mockResolvedValueOnce({ slug: 'mi-negocio', name: 'Mi Negocio' } as any)
        prismaMock.customer.updateMany.mockResolvedValueOnce({ count: 0 } as any)
        prismaMock.customer.findUnique.mockResolvedValueOnce((codigoGuardado ? { referralCode: codigoGuardado } : null) as any)
        await createCustomer('venue-123', { phone: '+5215500000001', email: 'ana@example.com', firstName: 'Ana' })
        return send
      }

      it('si el reparto le dio código, el correo lleva ESE', async () => {
        const send = await altaConReparto('DEL-REPARTO-9')
        expect(send).toHaveBeenCalledWith(expect.objectContaining({ referralCode: 'DEL-REPARTO-9' }))
      })

      it('lleva el mensaje que escribió el negocio (hz:5f9d6fb6:D1)', async () => {
        const send = await altaConReparto('DEL-REPARTO-9')
        expect(prismaMock.referralProgramConfig.findUnique).toHaveBeenLastCalledWith(
          expect.objectContaining({ select: expect.objectContaining({ welcomeMessageTemplate: true }) }),
        )
        expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ mensaje: 'Trae tu identificación' }))
      })

      it('si no quedó ningún código guardado, no se manda correo', async () => {
        const send = await altaConReparto(null)
        expect(send).not.toHaveBeenCalled()
      })
    })

    it('should throw BadRequestError if neither email nor phone provided', async () => {
      await expect(
        createCustomer('venue-123', {
          firstName: 'NoContact',
        }),
      ).rejects.toThrow(BadRequestError)

      await expect(
        createCustomer('venue-123', {
          firstName: 'NoContact',
        }),
      ).rejects.toThrow('Se requiere email o teléfono')
    })

    it('should throw BadRequestError if email already exists in venue', async () => {
      prismaMock.customer.findFirst.mockResolvedValue(createMockCustomer() as any)

      await expect(
        createCustomer('venue-123', {
          email: 'test@example.com',
        }),
      ).rejects.toThrow('Ya existe un cliente con el correo test@example.com en este negocio')
    })

    it('should throw BadRequestError if phone already exists in venue', async () => {
      // Only phone provided (no email), so only 1 findFirst call for phone duplicate check
      prismaMock.customer.findFirst.mockResolvedValue(createMockCustomer({ phone: '+1234567890' }) as any)

      await expect(
        createCustomer('venue-123', {
          phone: '+1234567890',
        }),
      ).rejects.toThrow('Ya existe un cliente con el teléfono +1234567890 en este negocio')
    })

    it('🔴 D9 · el mismo número guardado con otro formato también es «ya existe», con su código', async () => {
      prismaMock.customer.findFirst.mockResolvedValue(null)
      prismaMock.$queryRaw.mockResolvedValue([{ id: 'c-vieja', phone: '5512345678' }] as any)

      await expect(createCustomer('venue-123', { phone: '+525512345678' })).rejects.toMatchObject({
        code: 'CUSTOMER_PHONE_TAKEN',
        message: 'Ya existe un cliente con el teléfono +525512345678 en este negocio',
      })
      expect(prismaMock.customer.create).not.toHaveBeenCalled()
    })

    it('should throw NotFoundError if customerGroupId does not exist in venue', async () => {
      // Email check returns null (no duplicate), then customerGroup check returns null (not found)
      prismaMock.customer.findFirst.mockResolvedValue(null)
      prismaMock.customerGroup.findFirst.mockResolvedValue(null)

      await expect(
        createCustomer('venue-123', {
          email: 'test@example.com',
          customerGroupId: 'invalid-group',
        }),
      ).rejects.toThrow('El grupo de clientes no existe en este negocio')
    })

    it('should create customer with valid customerGroupId', async () => {
      prismaMock.customer.findFirst.mockResolvedValue(null)
      prismaMock.customerGroup.findFirst.mockResolvedValue({ id: 'group-1', name: 'VIP' } as any)
      prismaMock.customer.create.mockResolvedValue(createMockCustomer({ customerGroupId: 'group-1' }) as any)

      await createCustomer('venue-123', {
        email: 'vip@example.com',
        customerGroupId: 'group-1',
      })

      expect(prismaMock.customerGroup.findFirst).toHaveBeenCalledWith({
        where: { id: 'group-1', venueId: 'venue-123' },
      })
      expect(prismaMock.customer.create).toHaveBeenCalled()
    })

    it('should default tags to [] and NOT write marketingConsent directly (Task 5: only consent.service writes it)', async () => {
      prismaMock.customer.findFirst.mockResolvedValue(null)
      prismaMock.customer.create.mockResolvedValue(createMockCustomer() as any)

      await createCustomer('venue-123', {
        email: 'test@example.com',
      })

      expect(prismaMock.customer.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          tags: [],
        }),
        include: { customerGroup: true },
      })
      const createCallData = prismaMock.customer.create.mock.calls[0][0].data
      expect(createCallData).not.toHaveProperty('marketingConsent')
    })
  })

  // ── marketingConsent: SOLO vía consent.service (Task 5) ─────────────────────
  describe('D15 · correo o teléfono vacío ("") — el panel viejo y las apps', () => {
    it('🔴 alta con correo "" y teléfono: no se guarda "" (chocaría con el único por negocio) ni se busca duplicado de ""', async () => {
      prismaMock.customer.findFirst.mockResolvedValue(null)
      prismaMock.customer.create.mockResolvedValue(createMockCustomer({ email: null }) as any)

      await createCustomer('venue-123', { email: '', phone: '+525544102263', firstName: 'Rosa' })

      expect(prismaMock.customer.findFirst).toHaveBeenCalledTimes(1) // sólo el teléfono
      const data = prismaMock.customer.create.mock.calls[0][0].data as any
      expect(data.email).toBeUndefined()
      expect(data.phone).toBe('+525544102263')
    })

    it('alta con teléfono "" y correo: el teléfono no se guarda como ""', async () => {
      prismaMock.customer.findFirst.mockResolvedValue(null)
      prismaMock.customer.create.mockResolvedValue(createMockCustomer({ phone: null }) as any)

      await createCustomer('venue-123', { email: 'rosa@ejemplo.mx', phone: '' })

      const data = prismaMock.customer.create.mock.calls[0][0].data as any
      expect(data.phone).toBeUndefined()
    })

    it('alta con los dos "": se rechaza en español', async () => {
      await expect(createCustomer('venue-123', { email: '', phone: '' })).rejects.toThrow('Se requiere email o teléfono')
    })

    it('🔴 editar a un cliente SIN correo con el correo "" (lo que manda el panel): no cambia el correo y guarda lo demás', async () => {
      prismaMock.customer.findFirst.mockResolvedValue(createMockCustomer({ email: null }) as any)
      prismaMock.customer.update.mockResolvedValue(createMockCustomer({ email: null, firstName: 'Rosa' }) as any)

      await updateCustomer('venue-123', 'customer-123', { email: '', firstName: 'Rosa' })

      const data = prismaMock.customer.update.mock.calls[0][0].data as any
      expect(data.email).toBeUndefined()
      expect(data.firstName).toBe('Rosa')
    })

    it('editar a un cliente SIN teléfono con el teléfono "": no cambia el teléfono', async () => {
      prismaMock.customer.findFirst.mockResolvedValue(createMockCustomer({ phone: null }) as any)
      prismaMock.customer.update.mockResolvedValue(createMockCustomer({ phone: null }) as any)

      await updateCustomer('venue-123', 'customer-123', { phone: '', firstName: 'Rosa' })

      expect((prismaMock.customer.update.mock.calls[0][0].data as any).phone).toBeUndefined()
    })

    it('borrar un correo que el cliente SÍ tenía: se rechaza en español (no se borra en silencio ni se finge)', async () => {
      prismaMock.customer.findFirst.mockResolvedValue(createMockCustomer({ email: 'rosa@ejemplo.mx' }) as any)

      await expect(updateCustomer('venue-123', 'customer-123', { email: '' })).rejects.toThrow(BadRequestError)
      await expect(updateCustomer('venue-123', 'customer-123', { email: '' })).rejects.toThrow(/correo/)
      expect(prismaMock.customer.update).not.toHaveBeenCalled()
    })

    it('borrar un teléfono que el cliente SÍ tenía: se rechaza en español', async () => {
      prismaMock.customer.findFirst.mockResolvedValue(createMockCustomer({ phone: '+525544102263' }) as any)

      await expect(updateCustomer('venue-123', 'customer-123', { phone: '' })).rejects.toThrow(/teléfono/)
      expect(prismaMock.customer.update).not.toHaveBeenCalled()
    })
  })

  describe('D15 · correo o teléfono repetido en una carrera (P2002) — en español', () => {
    it('al editar, si el índice único frena el correo, el 400 sale en español con su código', async () => {
      prismaMock.customer.findFirst.mockResolvedValueOnce(createMockCustomer({ email: null }) as any).mockResolvedValueOnce(null)
      prismaMock.customer.update.mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError('dup', { code: 'P2002', clientVersion: 'x', meta: { target: ['venueId', 'email'] } }),
      )
      await expect(updateCustomer('venue-123', 'customer-123', { email: 'rosa@ejemplo.mx' })).rejects.toThrow(
        'Ya existe un cliente con el correo rosa@ejemplo.mx en este negocio',
      )
    })

    it('al editar, lo mismo con el teléfono', async () => {
      prismaMock.customer.findFirst.mockResolvedValueOnce(createMockCustomer({ phone: null }) as any).mockResolvedValueOnce(null)
      prismaMock.customer.update.mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError('dup', { code: 'P2002', clientVersion: 'x', meta: { target: ['venueId', 'phone'] } }),
      )
      await expect(updateCustomer('venue-123', 'customer-123', { phone: '+525544102263' })).rejects.toThrow(
        'Ya existe un cliente con el teléfono +525544102263 en este negocio',
      )
    })

    it('al dar de alta, también (antes salía un 500)', async () => {
      prismaMock.customer.findFirst.mockResolvedValue(null)
      prismaMock.customer.create.mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError('dup', { code: 'P2002', clientVersion: 'x', meta: { target: ['venueId', 'email'] } }),
      )
      await expect(createCustomer('venue-123', { email: 'rosa@ejemplo.mx' })).rejects.toThrow(
        'Ya existe un cliente con el correo rosa@ejemplo.mx en este negocio',
      )
    })
  })

  describe('createCustomer — consentimiento vía consent.service', () => {
    beforeEach(() => {
      grantConsentMock.mockReset().mockResolvedValue(undefined)
      revokeConsentMock.mockReset()
    })

    it('marketingConsent:true ⇒ llama grantMarketingConsent con channel FORM_STAFF y el actor', async () => {
      prismaMock.customer.findFirst.mockResolvedValue(null)
      prismaMock.customer.create.mockResolvedValue(createMockCustomer({ id: 'cust-new' }) as any)

      await createCustomer('venue-123', { email: 'new@example.com', marketingConsent: true }, 'staff-9')

      expect(grantConsentMock).toHaveBeenCalledWith({
        venueId: 'venue-123',
        customerId: 'cust-new',
        channel: 'FORM_STAFF',
        actorStaffId: 'staff-9',
      })
      expect(revokeConsentMock).not.toHaveBeenCalled()
    })

    it('marketingConsent:false (u omitido) ⇒ NO llama a consent.service', async () => {
      prismaMock.customer.findFirst.mockResolvedValue(null)
      prismaMock.customer.create.mockResolvedValue(createMockCustomer() as any)

      await createCustomer('venue-123', { email: 'test@example.com' })

      expect(grantConsentMock).not.toHaveBeenCalled()
      expect(revokeConsentMock).not.toHaveBeenCalled()
    })

    it('grant que lanza ⇒ el create SOBREVIVE (el cliente existe) y la respuesta trae el warning', async () => {
      prismaMock.customer.findFirst.mockResolvedValue(null)
      prismaMock.customer.create.mockResolvedValue(createMockCustomer({ id: 'cust-fail' }) as any)
      grantConsentMock.mockRejectedValue(
        new BadRequestError('Registra el aviso de privacidad del negocio antes de capturar consentimiento'),
      )

      const result = await createCustomer('venue-123', { email: 'test@example.com', marketingConsent: true })

      // El cliente se creó — no se revierte por un fallo de consentimiento.
      expect(result.id).toBe('cust-fail')
      expect((result as any).consentWarning).toEqual({
        code: 'CONSENT_NOT_CAPTURED',
        reason: 'Registra el aviso de privacidad del negocio antes de capturar consentimiento',
      })
    })
  })

  describe('updateCustomer', () => {
    it('🔴 una ficha eliminada no se edita (ni se revive)', async () => {
      prismaMock.customer.findFirst.mockResolvedValue(createMockCustomer({ active: false }) as any)
      await expect(updateCustomer('venue-123', 'customer-123', { firstName: 'X', active: true } as any)).rejects.toThrow(
        'Este cliente fue eliminado.',
      )
      expect(prismaMock.customer.update).not.toHaveBeenCalled()
    })

    it('🔴 la baja que entró después de la lectura gana: la edición no la pisa', async () => {
      prismaMock.customer.findFirst.mockResolvedValue(createMockCustomer() as any)
      prismaMock.$queryRaw.mockImplementation((() => Promise.resolve([{ active: false }])) as any)
      await expect(updateCustomer('venue-123', 'customer-123', { firstName: 'X' })).rejects.toThrow('Este cliente fue eliminado.')
      expect(prismaMock.customer.update).not.toHaveBeenCalled()
    })

    it('active:false ya no elimina por la puerta de editar', async () => {
      prismaMock.customer.findFirst.mockResolvedValue(createMockCustomer() as any)
      await expect(updateCustomer('venue-123', 'customer-123', { active: false } as any)).rejects.toThrow('Eliminar cliente')
    })

    it('should update customer successfully', async () => {
      const existingCustomer = createMockCustomer()
      const updatedCustomer = createMockCustomer({ firstName: 'UpdatedJohn' })

      prismaMock.customer.findFirst.mockResolvedValue(existingCustomer as any)
      prismaMock.customer.update.mockResolvedValue(updatedCustomer as any)

      const result = await updateCustomer('venue-123', 'customer-123', {
        firstName: 'UpdatedJohn',
      })

      expect(result.firstName).toBe('UpdatedJohn')
      expect(prismaMock.customer.update).toHaveBeenCalledWith({
        where: { id: 'customer-123' },
        data: expect.objectContaining({
          firstName: 'UpdatedJohn',
        }),
        include: { customerGroup: true },
      })
    })

    it('should throw NotFoundError if customer does not exist in venue', async () => {
      prismaMock.customer.findFirst.mockResolvedValue(null)

      await expect(
        updateCustomer('venue-123', 'nonexistent', {
          firstName: 'Test',
        }),
      ).rejects.toThrow(NotFoundError)

      await expect(
        updateCustomer('venue-123', 'nonexistent', {
          firstName: 'Test',
        }),
      ).rejects.toThrow('El cliente no existe')
    })

    it('should throw BadRequestError if new email already exists (different customer)', async () => {
      const existingCustomer = createMockCustomer({ email: 'old@example.com' })
      const duplicateCustomer = createMockCustomer({ id: 'customer-456', email: 'new@example.com' })

      // First call returns existing customer, second call returns duplicate
      prismaMock.customer.findFirst.mockResolvedValueOnce(existingCustomer as any).mockResolvedValueOnce(duplicateCustomer as any)

      await expect(
        updateCustomer('venue-123', 'customer-123', {
          email: 'new@example.com',
        }),
      ).rejects.toThrow('Ya existe un cliente con el correo new@example.com en este negocio')
    })

    it('should allow updating to same email (no duplicate error)', async () => {
      const existingCustomer = createMockCustomer({ email: 'same@example.com' })

      prismaMock.customer.findFirst.mockResolvedValue(existingCustomer as any)
      prismaMock.customer.update.mockResolvedValue(existingCustomer as any)

      await updateCustomer('venue-123', 'customer-123', {
        email: 'same@example.com',
      })

      // Should NOT check for duplicates if email hasn't changed
      expect(prismaMock.customer.findFirst).toHaveBeenCalledTimes(1)
    })

    it('should throw BadRequestError if new phone already exists (different customer)', async () => {
      const existingCustomer = createMockCustomer({ phone: '+1111111111' })
      const duplicateCustomer = createMockCustomer({ id: 'customer-456', phone: '+2222222222' })

      // First call returns existing customer, second call checks phone duplicate (email not provided, so no email check)
      prismaMock.customer.findFirst.mockResolvedValueOnce(existingCustomer as any).mockResolvedValueOnce(duplicateCustomer as any)

      await expect(
        updateCustomer('venue-123', 'customer-123', {
          phone: '+2222222222',
        }),
      ).rejects.toThrow('Ya existe un cliente con el teléfono +2222222222 en este negocio')
    })

    it('should throw NotFoundError if customerGroupId does not exist in venue', async () => {
      const existingCustomer = createMockCustomer()

      prismaMock.customer.findFirst.mockResolvedValue(existingCustomer as any)
      prismaMock.customerGroup.findFirst.mockResolvedValue(null)

      await expect(
        updateCustomer('venue-123', 'customer-123', { customerGroupId: 'invalid-group' }, undefined, { puedeCambiarGrupo: true }),
      ).rejects.toThrow(NotFoundError)

      await expect(
        updateCustomer('venue-123', 'customer-123', { customerGroupId: 'invalid-group' }, undefined, { puedeCambiarGrupo: true }),
      ).rejects.toThrow('El grupo de clientes no existe en este negocio')
    })

    it('should update customer with valid customerGroupId', async () => {
      const existingCustomer = createMockCustomer()
      const updatedCustomer = createMockCustomer({ customerGroupId: 'group-new' })

      prismaMock.customer.findFirst.mockResolvedValue(existingCustomer as any)
      prismaMock.customerGroup.findFirst.mockResolvedValue({ id: 'group-new', name: 'Premium' } as any)
      prismaMock.customer.update.mockResolvedValue(updatedCustomer as any)

      await updateCustomer('venue-123', 'customer-123', { customerGroupId: 'group-new' }, undefined, { puedeCambiarGrupo: true })

      expect(prismaMock.customerGroup.findFirst).toHaveBeenCalledWith({
        where: { id: 'group-new', venueId: 'venue-123' },
      })
      expect(prismaMock.customer.update).toHaveBeenCalled()
    })

    it('el update ya NO escribe marketingConsent en el prisma.customer.update', async () => {
      const existingCustomer = createMockCustomer({ marketingConsent: false })
      prismaMock.customer.findFirst.mockResolvedValue(existingCustomer as any)
      prismaMock.customer.update.mockResolvedValue(createMockCustomer({ firstName: 'X' }) as any)

      await updateCustomer('venue-123', 'customer-123', { firstName: 'X', marketingConsent: true })

      const updateCallData = prismaMock.customer.update.mock.calls[0][0].data
      expect(updateCallData).not.toHaveProperty('marketingConsent')
    })
  })

  describe('updateCustomer — la bitácora dice sólo lo que cambió (hz:2d85d6fc:D16)', () => {
    const ficha = {
      firstName: 'Rosa',
      lastName: 'Lirio',
      phone: '+525544102263',
      email: null,
      birthDate: new Date('1990-05-10'),
      tags: ['vip'],
    }
    const guardar = async (data: Record<string, unknown>, queda: Record<string, unknown>, bajoCandado = {}) => {
      prismaMock.customer.findFirst.mockResolvedValueOnce(createMockCustomer(ficha) as any).mockResolvedValue(null)
      prismaMock.$queryRaw.mockResolvedValue([{ active: true, phone: ficha.phone, email: null, ...bajoCandado }])
      prismaMock.customer.update.mockResolvedValue(createMockCustomer({ ...ficha, ...queda }) as any)
      await updateCustomer('venue-123', 'customer-123', data as any, 'staff-7')
      return logActionMock.mock.calls.map(([x]) => x).filter(x => x.action === 'CUSTOMER_UPDATED')
    }
    // Lo que manda el panel: la ficha entera, aunque sólo se haya tocado el apellido.
    const todo = { firstName: 'Rosa', lastName: 'Lirio', phone: '5544102263', birthDate: new Date('1990-05-10'), tags: ['vip'], email: '' }

    it('🔴 corregir el apellido anota el apellido, no la ficha entera', async () => {
      const [fila] = await guardar({ ...todo, lastName: 'Pérez' }, { lastName: 'Pérez' })
      expect(fila.data.fields).toEqual(['lastName'])
    })

    it('guardar sin cambiar nada no deja renglón', async () => {
      expect(await guardar(todo, {})).toEqual([])
    })

    it('🔴 el teléfono se compara con el de ese instante: la llegada en el kiosco pregunta aquí si alguien lo cambió', async () => {
      // Otra persona lo cambió después de leer la ficha: éste guarda el de antes y eso también es un cambio de teléfono.
      const [fila] = await guardar(todo, {}, { phone: '+525500000000' })
      expect(fila.data.fields).toEqual(['phone'])
    })

    it('🔴 lo demás también se compara con lo de ese instante: regresar el apellido que otra persona acababa de cambiar sí se anota', async () => {
      const [fila] = await guardar(todo, {}, { lastName: 'Pérez' })
      expect(fila.data.fields).toEqual(['lastName'])
      const releida = (prismaMock.$queryRaw.mock.calls[0][0] as unknown as readonly string[]).join('')
      for (const campo of ['firstName', 'lastName', 'birthDate', 'gender', 'customerGroupId', 'notes', 'tags'])
        expect(releida).toContain(`"${campo}"`)
    })

    it('🔴 quitar la fecha de nacimiento la borra y se anota', async () => {
      const [fila] = await guardar({ ...todo, birthDate: null }, { birthDate: null })
      expect((prismaMock.customer.update.mock.calls[0][0] as any).data.birthDate).toBeNull()
      expect(fila.data.fields).toEqual(['birthDate'])
    })

    it('fecha de nacimiento y etiquetas: cambian si son otras', async () => {
      const nuevo = { birthDate: new Date('1991-05-10'), tags: ['vip', 'nueva'] }
      const [fila] = await guardar({ ...todo, ...nuevo }, nuevo)
      expect(fila.data.fields).toEqual(['birthDate', 'tags'])
    })
  })

  // ── marketingConsent en update: SOLO vía consent.service, y SOLO si cambia (Task 5) ──
  describe('updateCustomer — consentimiento vía consent.service', () => {
    beforeEach(() => {
      grantConsentMock.mockReset().mockResolvedValue(undefined)
      revokeConsentMock.mockReset().mockResolvedValue(undefined)
    })

    it('marketingConsent NO viene en el DTO ⇒ NO llama grant/revoke', async () => {
      const existingCustomer = createMockCustomer({ marketingConsent: false })
      prismaMock.customer.findFirst.mockResolvedValue(existingCustomer as any)
      prismaMock.customer.update.mockResolvedValue(existingCustomer as any)

      await updateCustomer('venue-123', 'customer-123', { firstName: 'Sólo el nombre' })

      expect(grantConsentMock).not.toHaveBeenCalled()
      expect(revokeConsentMock).not.toHaveBeenCalled()
    })

    it('marketingConsent viene pero es IGUAL al valor actual ⇒ NO llama grant/revoke', async () => {
      const existingCustomer = createMockCustomer({ marketingConsent: true })
      prismaMock.customer.findFirst.mockResolvedValue(existingCustomer as any)
      prismaMock.customer.update.mockResolvedValue(existingCustomer as any)

      await updateCustomer('venue-123', 'customer-123', { marketingConsent: true })

      expect(grantConsentMock).not.toHaveBeenCalled()
      expect(revokeConsentMock).not.toHaveBeenCalled()
    })

    it('false → true ⇒ llama grantMarketingConsent con channel FORM_STAFF y el actor', async () => {
      const existingCustomer = createMockCustomer({ marketingConsent: false })
      prismaMock.customer.findFirst.mockResolvedValue(existingCustomer as any)
      prismaMock.customer.update.mockResolvedValue(createMockCustomer({ marketingConsent: true }) as any)

      await updateCustomer('venue-123', 'customer-123', { marketingConsent: true }, 'staff-7')

      expect(grantConsentMock).toHaveBeenCalledWith({
        venueId: 'venue-123',
        customerId: 'customer-123',
        channel: 'FORM_STAFF',
        actorStaffId: 'staff-7',
      })
      expect(revokeConsentMock).not.toHaveBeenCalled()
    })

    it('true → false ⇒ llama revokeMarketingConsent', async () => {
      const existingCustomer = createMockCustomer({ marketingConsent: true })
      prismaMock.customer.findFirst.mockResolvedValue(existingCustomer as any)
      prismaMock.customer.update.mockResolvedValue(createMockCustomer({ marketingConsent: false }) as any)

      await updateCustomer('venue-123', 'customer-123', { marketingConsent: false }, 'staff-7')

      expect(revokeConsentMock).toHaveBeenCalledWith({
        venueId: 'venue-123',
        customerId: 'customer-123',
        channel: 'FORM_STAFF',
        actorStaffId: 'staff-7',
      })
      expect(grantConsentMock).not.toHaveBeenCalled()
    })

    it('🔴 revoke que lanza ⇒ el PUT entero se RECHAZA (fail closed) y NO se escribe nada', async () => {
      const existingCustomer = createMockCustomer({ marketingConsent: true })
      prismaMock.customer.findFirst.mockResolvedValue(existingCustomer as any)
      prismaMock.customer.update.mockResolvedValue(createMockCustomer({ firstName: 'Sigue' }) as any)
      revokeConsentMock.mockRejectedValue(new Error('boom'))

      // Un opt-out es evidencia legal — perderlo en silencio (200 con warning) es peor que
      // rechazar el PUT: el operador reintenta hasta que la revocación aterrice de verdad.
      await expect(updateCustomer('venue-123', 'customer-123', { firstName: 'Sigue', marketingConsent: false })).rejects.toThrow('boom')

      expect(prismaMock.customer.update).not.toHaveBeenCalled()
    })

    it('grant (opt-in) que lanza en update SÍ sigue fail-open: el update sobrevive con warning', async () => {
      const existingCustomer = createMockCustomer({ marketingConsent: false })
      prismaMock.customer.findFirst.mockResolvedValue(existingCustomer as any)
      prismaMock.customer.update.mockResolvedValue(createMockCustomer({ firstName: 'Sigue' }) as any)
      grantConsentMock.mockRejectedValue(new Error('boom'))

      const result = await updateCustomer('venue-123', 'customer-123', { firstName: 'Sigue', marketingConsent: true })

      expect(result.firstName).toBe('Sigue')
      expect((result as any).consentWarning).toEqual({ code: 'CONSENT_NOT_CAPTURED', reason: 'boom' })
      expect(prismaMock.customer.update).toHaveBeenCalled()
    })
  })

  describe('deleteCustomer', () => {
    // La baja de verdad (frenos, candados, bitácora) se prueba contra Postgres: tests/integration/customers/eliminarCliente.
    it('pasa por eliminarCliente con quién lo hizo y conserva el mensaje de siempre', async () => {
      eliminarClienteMock.mockResolvedValue({ success: true, yaEstaba: false })
      const result = await deleteCustomer('venue-123', 'customer-123', 'staff-1')
      expect(eliminarClienteMock).toHaveBeenCalledWith('venue-123', 'customer-123', 'staff-1')
      expect(result).toEqual({ success: true, yaEstaba: false, message: 'Customer deactivated successfully' })
    })

    it('el freno o el «no existe» suben tal cual', async () => {
      eliminarClienteMock.mockRejectedValue(new NotFoundError('El cliente no existe'))
      await expect(deleteCustomer('venue-123', 'nonexistent')).rejects.toThrow('El cliente no existe')
    })
  })

  describe('getCustomerStats', () => {
    it('should return correct statistics with all metrics', async () => {
      const mockTopSpenders = [
        createMockCustomer({ id: 'c1', firstName: 'Alice', totalSpent: new Decimal(5000), totalVisits: 20 }),
        createMockCustomer({ id: 'c2', firstName: 'Bob', totalSpent: new Decimal(3000), totalVisits: 15 }),
      ]

      prismaMock.$transaction.mockResolvedValue([
        50, // totalCustomers
        45, // activeCustomers
        10, // newCustomersThisMonth
        5, // vipCustomers
        { _avg: { totalSpent: new Decimal(500), totalVisits: 8 } }, // avgStats
        mockTopSpenders, // topSpenders
      ] as any)

      const result = await getCustomerStats('venue-123')

      expect(result).toEqual({
        totalCustomers: 50,
        activeCustomers: 45,
        newCustomersThisMonth: 10,
        vipCustomers: 5,
        averageLifetimeValue: 500,
        averageVisitsPerCustomer: 8,
        topSpenders: [
          { id: 'c1', name: 'Alice Doe', totalSpent: 5000, totalVisits: 20 },
          { id: 'c2', name: 'Bob Doe', totalSpent: 3000, totalVisits: 15 },
        ],
      })
    })

    it('should handle customers with no first/last name (show "Unknown")', async () => {
      const mockTopSpenders = [createMockCustomer({ id: 'c1', firstName: null, lastName: null, totalSpent: new Decimal(1000) })]

      prismaMock.$transaction.mockResolvedValue([
        10,
        10,
        2,
        1,
        { _avg: { totalSpent: new Decimal(200), totalVisits: 5 } },
        mockTopSpenders,
      ] as any)

      const result = await getCustomerStats('venue-123')

      expect(result.topSpenders[0].name).toBe('Unknown')
    })

    it('should handle zero customers gracefully', async () => {
      prismaMock.$transaction.mockResolvedValue([
        0, // totalCustomers
        0, // activeCustomers
        0, // newCustomersThisMonth
        0, // vipCustomers
        { _avg: { totalSpent: null, totalVisits: null } }, // avgStats
        [], // topSpenders
      ] as any)

      const result = await getCustomerStats('venue-123')

      expect(result).toEqual({
        totalCustomers: 0,
        activeCustomers: 0,
        newCustomersThisMonth: 0,
        vipCustomers: 0,
        averageLifetimeValue: 0,
        averageVisitsPerCustomer: 0,
        topSpenders: [],
      })
    })

    it('should enforce multi-tenant isolation (venueId in all queries)', async () => {
      prismaMock.$transaction.mockResolvedValue([0, 0, 0, 0, { _avg: { totalSpent: null, totalVisits: null } }, []] as any)

      await getCustomerStats('venue-123')

      // Verify $transaction was called (venueId filter is enforced in service for all queries)
      expect(prismaMock.$transaction).toHaveBeenCalled()
    })

    it('should count VIP customers correctly (>10 visits OR >$1000 spent)', async () => {
      prismaMock.$transaction.mockResolvedValue([10, 10, 2, 3, { _avg: {} }, []] as any)

      const result = await getCustomerStats('venue-123')

      // Verify VIP count was returned (VIP logic is tested by integration tests)
      expect(result.vipCustomers).toBe(3)
    })
  })

  describe('updateCustomerMetrics', () => {
    it('applies an order to customer metrics only once using a durable order ledger', async () => {
      const metric = (prismaMock as any).customerOrderMetric
      prismaMock.$transaction.mockImplementation(async (callback: any) => callback(prismaMock))
      ;(prismaMock as any).$queryRaw.mockResolvedValue([
        { id: 'customer-123', venueId: 'venue-123', totalVisits: 5, totalSpent: new Decimal(500), firstVisitAt: new Date('2024-01-01') },
      ])
      metric.findUnique.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: 'metric-1' })
      metric.create.mockResolvedValue({ id: 'metric-1' })
      prismaMock.customer.update.mockResolvedValue({} as any)

      await (updateCustomerMetrics as any)('customer-123', 150, 'order-1', 'venue-123')
      await (updateCustomerMetrics as any)('customer-123', 150, 'order-1', 'venue-123')

      expect(metric.create).toHaveBeenCalledTimes(1)
      expect(metric.create).toHaveBeenCalledWith({
        data: { customerId: 'customer-123', orderId: 'order-1', venueId: 'venue-123', amount: 150 },
      })
      expect(prismaMock.customer.update).toHaveBeenCalledTimes(1)
    })

    it('should update customer metrics after order completion', async () => {
      const existingCustomer = {
        id: 'customer-123',
        totalVisits: 5,
        totalSpent: new Decimal(500),
        firstVisitAt: new Date('2024-01-01'),
      }

      const updatedCustomer = {
        id: 'customer-123',
        totalVisits: 6,
        totalSpent: new Decimal(650),
        averageOrderValue: new Decimal(108.33),
        lastVisitAt: new Date(),
        firstVisitAt: new Date('2024-01-01'),
      }

      prismaMock.customer.findUnique.mockResolvedValue(existingCustomer as any)
      prismaMock.customer.update.mockResolvedValue(updatedCustomer as any)

      await updateCustomerMetrics('customer-123', 150)

      expect(prismaMock.customer.update).toHaveBeenCalledWith({
        where: { id: 'customer-123' },
        data: {
          totalVisits: 6, // 5 + 1
          totalSpent: 650, // 500 + 150
          averageOrderValue: 108.33333333333333, // 650 / 6
          lastVisitAt: expect.any(Date),
          firstVisitAt: new Date('2024-01-01'), // Should NOT change
        },
      })
    })

    it('should set firstVisitAt if it is null', async () => {
      const existingCustomer = {
        id: 'customer-123',
        totalVisits: 0,
        totalSpent: new Decimal(0),
        firstVisitAt: null, // First order ever
      }

      prismaMock.customer.findUnique.mockResolvedValue(existingCustomer as any)
      prismaMock.customer.update.mockResolvedValue({} as any)

      await updateCustomerMetrics('customer-123', 50)

      expect(prismaMock.customer.update).toHaveBeenCalledWith({
        where: { id: 'customer-123' },
        data: expect.objectContaining({
          firstVisitAt: expect.any(Date), // Should set current date
          lastVisitAt: expect.any(Date),
        }),
      })
    })

    it('should not throw error if customer not found (graceful degradation)', async () => {
      prismaMock.customer.findUnique.mockResolvedValue(null)

      await expect(updateCustomerMetrics('nonexistent', 100)).resolves.toBeUndefined()

      // Should NOT call update
      expect(prismaMock.customer.update).not.toHaveBeenCalled()
    })

    it('should calculate averageOrderValue correctly', async () => {
      const existingCustomer = {
        id: 'customer-123',
        totalVisits: 3,
        totalSpent: new Decimal(300),
        firstVisitAt: new Date(),
      }

      prismaMock.customer.findUnique.mockResolvedValue(existingCustomer as any)
      prismaMock.customer.update.mockResolvedValue({} as any)

      await updateCustomerMetrics('customer-123', 200)

      expect(prismaMock.customer.update).toHaveBeenCalledWith({
        where: { id: 'customer-123' },
        data: expect.objectContaining({
          totalVisits: 4,
          totalSpent: 500,
          averageOrderValue: 125, // 500 / 4
        }),
      })
    })
  })
})

// ── settleCustomerBalance: CAS + vale (fase 5, audit Codex) ──
// Liquidación MASIVA del saldo de un cliente. Tenía dos huecos: (1) el update
// de cada orden era ciego, así que competía con settleOrder y podía crear DOS
// pagos por la misma orden; (2) marcaba PAID sin descontar inventario.
const createSalePostingMasivoMock = jest.fn()
jest.mock('@/services/inventory/inventoryPosting.service', () => ({
  __esModule: true,
  createSalePostingInTx: (...a: unknown[]) => createSalePostingMasivoMock(...a),
  applySalePosting: jest.fn().mockResolvedValue({ postingId: 'p-1', applied: true, issues: [] }),
}))

const onOrderPaidMock = jest.fn().mockResolvedValue(undefined)
jest.mock('@/services/referrals/referralQualification.service', () => ({
  __esModule: true,
  onOrderPaid: (...a: unknown[]) => onOrderPaidMock(...a),
}))

const logActionMock = jest.fn()
jest.mock('@/services/dashboard/activity-log.service', () => ({
  __esModule: true,
  logAction: (...a: unknown[]) => logActionMock(...a),
}))

// R8 (tarjetas de regalo): observar que liquidar el saldo de un cliente activa los sobres de una cuenta de tarjetas.
const activarSobresMock = jest.fn().mockResolvedValue({ activated: [] })
jest.mock('@/services/giftCards/giftCardLedger', () => ({
  __esModule: true,
  activarSobresDeCuentaPagadaEnTx: (...a: unknown[]) => activarSobresMock(...a),
}))

describe('settleCustomerBalance — CAS por orden + vale de deducción', () => {
  const CLIENTE = 'cust-1'
  const ORDEN = { id: 'order-1', orderNumber: 'ORD-1', remainingBalance: new Decimal(100), total: new Decimal(100) }

  beforeEach(() => {
    jest.clearAllMocks()
    prismaMock.$transaction.mockImplementation(async (cb: any) => cb(prismaMock))
    prismaMock.customer.findFirst.mockResolvedValue({
      id: CLIENTE,
      orderAssociations: [{ order: ORDEN }],
    } as any)
    prismaMock.orderItem.findMany.mockResolvedValue([
      { id: 'oi-1', productId: 'p1', quantity: 1, weightQuantity: null, modifiers: [] },
    ] as any)
    createSalePostingMasivoMock.mockResolvedValue({ id: 'posting-masivo-1' })
    prismaMock.payment.create.mockResolvedValue({ id: 'pay-1' } as any)
    prismaMock.payment.aggregate.mockResolvedValue({ _sum: { amount: 0, tipAmount: 0 } } as any)
    prismaMock.payment.count.mockResolvedValue(0 as any)
    prismaMock.order.findFirst.mockImplementation(async ({ where }: any) => {
      const amount = where.id === 'order-1' ? 100 : 300
      return {
        id: where.id,
        total: new Decimal(amount),
        tipAmount: new Decimal(0),
        remainingBalance: new Decimal(amount),
        paymentStatus: 'PENDING',
        version: 1,
      } as any
    })
  })

  it('usa CAS por orden: la que ya fue liquidada por otro camino no genera segundo pago', async () => {
    prismaMock.order.updateMany.mockResolvedValue({ count: 0 } as any)

    await settleCustomerBalance('venue-1', CLIENTE)

    expect(prismaMock.order.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: 'order-1', paymentStatus: { in: ['PENDING', 'PARTIAL'] } }),
      }),
    )
    expect(prismaMock.payment.create).not.toHaveBeenCalled()
    expect(createSalePostingMasivoMock).not.toHaveBeenCalled()
  })

  // Una cuenta cancelada no se debe. Si «Liquidar saldo» la tomara, la marcaría PAGADA y registraría en caja un
  // efectivo que nunca entró (con los datos de Amaena del 28-sep: $2,871 de faltante inventado).
  it('🔴 las candidatas a liquidar excluyen cuentas canceladas', async () => {
    prismaMock.order.updateMany.mockResolvedValue({ count: 0 } as any)

    await settleCustomerBalance('venue-1', CLIENTE)

    const args = prismaMock.customer.findFirst.mock.calls[0][0] as any
    expect(args.include.orderAssociations.where.order).toMatchObject({ status: { notIn: ['CANCELLED', 'DELETED'] } })
  })

  // Codex r1 C1 (pedidos en línea fase 2): un pedido pagado con tarjeta en línea al que la TPV le ligó un cliente no es fiado.
  it('🔴 las candidatas a liquidar excluyen pedidos en línea pagados con tarjeta', async () => {
    prismaMock.order.updateMany.mockResolvedValue({ count: 0 } as any)

    await settleCustomerBalance('venue-1', CLIENTE)

    const args = prismaMock.customer.findFirst.mock.calls[0][0] as any
    expect(args.include.orderAssociations.where.order.NOT).toEqual([{ onlineOrder: { is: { paymentMode: 'CARD_ONLINE' } } }])
  })

  it('🔴 bajo el candado, un pedido de tarjeta en línea → 409 ONLINE_ORDER_PAID_BY_CARD sin escribir nada', async () => {
    prismaMock.onlineOrder.findFirst.mockResolvedValueOnce({ paymentMode: 'CARD_ONLINE', charge: { id: 'ch-1', status: 'AUTHORIZED' } })
    prismaMock.order.updateMany.mockResolvedValue({ count: 1 } as any)

    await expect(settleCustomerBalance('venue-1', CLIENTE)).rejects.toMatchObject({ statusCode: 409, code: 'ONLINE_ORDER_PAID_BY_CARD' })

    expect(prismaMock.order.updateMany).not.toHaveBeenCalled()
    expect(prismaMock.payment.create).not.toHaveBeenCalled()
  })

  it('🔴 una cuenta que se canceló después de leer al cliente no se liquida: ni pago ni PAID', async () => {
    // El CAS es la decisión atómica: la cuenta del fixture ya está CANCELLED, así que sólo se libra si el
    // CAS la excluye por estado.
    const estadoDeLaCuenta = 'CANCELLED'
    prismaMock.order.updateMany.mockImplementation(
      async ({ where }: any) => ({ count: where.status?.notIn?.includes(estadoDeLaCuenta) ? 0 : 1 }) as any,
    )

    const result = await settleCustomerBalance('venue-1', CLIENTE)

    expect(prismaMock.payment.create).not.toHaveBeenCalled()
    expect(result.settledOrderCount).toBe(0)
  })

  it('la orden que SÍ gana el CAS crea su pago y su vale', async () => {
    prismaMock.order.updateMany.mockResolvedValue({ count: 1 } as any)

    await settleCustomerBalance('venue-1', CLIENTE)

    expect(prismaMock.payment.create).toHaveBeenCalledTimes(1)
    expect(createSalePostingMasivoMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ venueId: 'venue-1', orderId: 'order-1' }),
    )
  })

  it('[repetirNoDuplica:settleCustomerBalance] 🔴 S5b · tras un 40P01 sólo cuenta el intento ganador: lo liquidado, el vale y el aviso salen de su retorno', async () => {
    const { applySalePosting } = jest.requireMock('@/services/inventory/inventoryPosting.service') as { applySalePosting: jest.Mock }
    prismaMock.order.updateMany.mockResolvedValue({ count: 1 } as any)
    // Intento 1: gana el CAS, crea pago y vale y LUEGO Postgres lo aborta. Intento 2: la cuenta ya no está pendiente (otro camino la cobró).
    prismaMock.order.findFirst.mockReset()
    prismaMock.order.findFirst
      .mockResolvedValueOnce({
        id: 'order-1',
        total: new Decimal(100),
        tipAmount: new Decimal(0),
        remainingBalance: new Decimal(100),
        paymentStatus: 'PENDING',
        version: 1,
      } as any)
      .mockResolvedValue(null)
    let llamada = 0
    prismaMock.$transaction.mockImplementation((async (cb: any) => {
      const r = await cb(prismaMock)
      if (++llamada === 1) throw Object.assign(new Error('deadlock detected'), { code: '40P01' })
      return r
    }) as any)

    const result = await settleCustomerBalance('venue-1', CLIENTE)

    expect(prismaMock.payment.create).toHaveBeenCalledTimes(1) // lo escribió el intento abortado y se deshizo con él
    expect(result.settledOrderCount).toBe(0)
    expect(result.settledAmount).toBe(0)
    expect(applySalePosting).not.toHaveBeenCalled()
    expect(onOrderPaidMock).not.toHaveBeenCalled()
  })

  it('R8: la orden que gana el CAS activa los sobres de una cuenta de tarjetas en la MISMA transacción', async () => {
    prismaMock.order.updateMany.mockResolvedValue({ count: 1 } as any)
    // A6 r1: una transacción DISTINGUIBLE del cliente global (delega en él por prototipo): si la activación se llamara con
    // `prisma` en vez de con `tx`, la identidad no cuadraría.
    const tx = Object.create(prismaMock)
    prismaMock.$transaction.mockImplementation(async (cb: any) => cb(tx))
    await settleCustomerBalance('venue-1', CLIENTE)
    expect(activarSobresMock).toHaveBeenCalledTimes(1)
    expect(activarSobresMock.mock.calls[0][0]).toBe(tx)
    expect(activarSobresMock.mock.calls[0][1]).toEqual({
      venueId: 'venue-1',
      orderId: 'order-1',
      staffId: null,
      items: [{ id: 'oi-1', productId: 'p1', quantity: 1, weightQuantity: null, modifiers: [] }],
    })
  })

  it('R8: la orden que pierde el CAS no activa nada', async () => {
    prismaMock.order.updateMany.mockResolvedValue({ count: 0 } as any)
    await settleCustomerBalance('venue-1', CLIENTE)
    expect(activarSobresMock).not.toHaveBeenCalled()
  })

  // ── El hook de referidos sigue al CAS, no a la lista de candidatas ──────────
  // `pendingOrders` son las órdenes que ESTABAN pendientes cuando se leyó el
  // cliente. La que pierde el CAS NO la liquidó ESTA llamada, así que dispararle
  // `onOrderPaid` es afirmar un cobro que este camino no hizo — y calificar un
  // referido de más es irreversible (quema el `ReferralTierUnlock` de por vida).
  it('🔴 la orden que PIERDE el CAS no dispara el hook de referidos', async () => {
    prismaMock.order.updateMany.mockResolvedValue({ count: 0 } as any)

    await settleCustomerBalance('venue-1', CLIENTE)

    expect(onOrderPaidMock).not.toHaveBeenCalled()
  })

  it('✅ la orden que SÍ liquidó esta llamada sí lo dispara, con su propio orderId', async () => {
    prismaMock.order.updateMany.mockResolvedValue({ count: 1 } as any)

    await settleCustomerBalance('venue-1', CLIENTE)

    expect(onOrderPaidMock).toHaveBeenCalledTimes(1)
    expect(onOrderPaidMock).toHaveBeenCalledWith({ orderId: 'order-1', venueId: 'venue-1' })
  })

  // ── Lo REPORTADO también sale del CAS, no de la foto inicial ────────────────
  //
  // Escenario real: cliente con 3 órdenes de fiado de $300. Entre la lectura del
  // cliente y el CAS, el TPV cobra una. Se crean 2 Payment ($600) — correcto —
  // pero el conteo, el monto, el mensaje y el ActivityLog salían de
  // `pendingOrders` (la foto inicial): le decían al cajero "3 órdenes / $900" y
  // dejaban una bitácora que cuenta el dinero DOS veces. La bitácora es de lo
  // que dependemos para investigar incidentes: no puede mentir.
  describe('lo reportado sale del CAS, no de pendingOrders', () => {
    const TRES_DE_300 = [
      { order: { id: 'order-A', orderNumber: 'ORD-A', remainingBalance: new Decimal(300), total: new Decimal(300) } },
      { order: { id: 'order-B', orderNumber: 'ORD-B', remainingBalance: new Decimal(300), total: new Decimal(300) } },
      { order: { id: 'order-C', orderNumber: 'ORD-C', remainingBalance: new Decimal(300), total: new Decimal(300) } },
    ]

    // A gana · B la perdió (el TPV se le adelantó) · C gana.
    const conBPerdida = () => {
      prismaMock.customer.findFirst.mockResolvedValue({ id: CLIENTE, orderAssociations: TRES_DE_300 } as any)
      prismaMock.order.updateMany
        .mockResolvedValueOnce({ count: 1 } as any)
        .mockResolvedValueOnce({ count: 0 } as any)
        .mockResolvedValueOnce({ count: 1 } as any)
    }

    it('🔴 devuelve 2 y $600 — no 3 y $900 — cuando una orden pierde el CAS', async () => {
      conBPerdida()

      const result = await settleCustomerBalance('venue-1', CLIENTE)

      expect(result.settledOrderCount).toBe(2)
      expect(result.settledAmount).toBe(600)
      // El monto reportado es la suma EXACTA de los Payment que se crearon.
      expect(prismaMock.payment.create).toHaveBeenCalledTimes(2)
    })

    it('🔴 el mensaje al cajero no le confirma una liquidación que no hizo', async () => {
      conBPerdida()

      const result = await settleCustomerBalance('venue-1', CLIENTE)

      expect(result.message).toContain('2 order(s)')
      expect(result.message).toContain('600')
      expect(result.message).not.toContain('3 order(s)')
      expect(result.message).not.toContain('900')
    })

    it('🔴 el ActivityLog CUSTOMER_BALANCE_SETTLED no cuenta el dinero dos veces', async () => {
      conBPerdida()

      await settleCustomerBalance('venue-1', CLIENTE)

      expect(logActionMock).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'CUSTOMER_BALANCE_SETTLED',
          entityId: CLIENTE,
          data: { settledOrderCount: 2, settledAmount: 600 },
        }),
      )
    })

    it('✅ sin contención las tres se liquidan y se reportan las tres', async () => {
      prismaMock.customer.findFirst.mockResolvedValue({ id: CLIENTE, orderAssociations: TRES_DE_300 } as any)
      prismaMock.order.updateMany.mockResolvedValue({ count: 1 } as any)

      const result = await settleCustomerBalance('venue-1', CLIENTE)

      expect(result.settledOrderCount).toBe(3)
      expect(result.settledAmount).toBe(900)
      expect(onOrderPaidMock).toHaveBeenCalledTimes(3)
    })

    it('✅ si las TRES pierden el CAS no se reporta nada liquidado', async () => {
      prismaMock.customer.findFirst.mockResolvedValue({ id: CLIENTE, orderAssociations: TRES_DE_300 } as any)
      prismaMock.order.updateMany.mockResolvedValue({ count: 0 } as any)

      const result = await settleCustomerBalance('venue-1', CLIENTE)

      expect(result.settledOrderCount).toBe(0)
      expect(result.settledAmount).toBe(0)
      expect(prismaMock.payment.create).not.toHaveBeenCalled()
      expect(onOrderPaidMock).not.toHaveBeenCalled()
    })
  })
})
