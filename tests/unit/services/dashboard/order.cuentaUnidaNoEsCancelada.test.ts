/**
 * hz:e9a77248:D5 (3-dic): al unir dos cuentas, la de origen queda CANCELLED con «Fusionada en …», pero no es una cancelación: sus
 * productos se cobran en la cuenta destino. Desde ahora la unión deja la marca `mergedIntoOrderId`, y el listado de pedidos (Prisma)
 * y su resumen (SQL) dejan fuera la cuenta CANCELADA con esa marca, siempre (también con «Cancelados» elegido). Una unida que revive
 * con dinero tardío deja de estar cancelada y vuelve a verse. La paridad contra Postgres está en
 * `tests/integration/dashboard/listSummary-sql-parity.integration.test.ts`.
 */
import { buildOrdersWhereClause } from '@/services/dashboard/order.dashboard.service'
import { ordersSqlScope } from '@/services/dashboard/orderSummary.dashboard.service'

const VENUE = 'venue-1'
const FUERA_LA_UNIDA = { NOT: { status: 'CANCELLED', mergedIntoOrderId: { not: null } } }
const sqlDe = (s: { sql: string }) => s.sql.replace(/\s+/g, ' ')

describe('una cuenta unida no es una cancelación (listado y resumen de pedidos)', () => {
  it.each([
    ['sin filtros', undefined],
    ['con «Cancelados» elegido', { statuses: ['CANCELLED'] }],
    ['con búsqueda y tipo FAST (sus OR no se pisan)', { search: 'ana', types: ['FAST'] }],
  ])('el listado deja fuera la cancelada con marca de unión: %s', (_n, filters) => {
    const where = buildOrdersWhereClause(VENUE, filters as any)
    expect(where).toMatchObject(FUERA_LA_UNIDA)
    expect(where.venueId).toBe(VENUE)
  })

  it('regresión: la búsqueda y el FAST conservan su OR / AND', () => {
    const where = buildOrdersWhereClause(VENUE, { search: 'ana', types: ['FAST'] })
    expect(Array.isArray(where.OR)).toBe(true)
    expect(where.AND).toEqual([
      { OR: [{ workOrderId: null }, { paymentStatus: 'PAID' }] },
      { OR: [{ orderNumber: { startsWith: 'FAST-' } }] },
    ])
    expect(where.status).toEqual({ notIn: ['PENDING', 'CANCELLED', 'DELETED'] })
  })

  it('con «Con productos anulados» (hz:e9a77248:A) se suman los dos filtros: abiertas con anulados sí, unidas no', () => {
    const where = buildOrdersWhereClause(VENUE, { withVoids: true })
    expect(where).toMatchObject(FUERA_LA_UNIDA)
    expect(where.status).toEqual({ notIn: ['CANCELLED', 'DELETED'] })
    expect(where.actions).toEqual({ some: { actionType: 'VOID' } })
    const sql = sqlDe(ordersSqlScope(VENUE, { withVoids: true }))
    expect(sql).toContain(`(o."status"::text <> 'CANCELLED' OR o."mergedIntoOrderId" IS NULL)`)
    expect(sql).toContain(`NOT IN ('CANCELLED', 'DELETED')`)
    expect(sql).toContain(`"actionType" = 'VOID'`)
  })

  it.each([
    ['sin filtros', undefined],
    ['con «Cancelados» elegido', { statuses: ['CANCELLED'] }],
    ['con «Con productos anulados»', { withVoids: true }],
  ])('el resumen (SQL) espeja el mismo predicado: %s', (_n, filters) => {
    expect(sqlDe(ordersSqlScope(VENUE, filters as any))).toContain(`(o."status"::text <> 'CANCELLED' OR o."mergedIntoOrderId" IS NULL)`)
  })
})
