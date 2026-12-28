/**
 * hz:77a5490e:D1 · la mesa del POS guarda a su clienta en `Order.customerId` y deja vacía la lista `orderCustomers`: el panel no decía
 * de quién era la venta ni la encontraba por su nombre. El detalle y la lista mandan la ficha de la cabecera (campo aditivo) y la
 * búsqueda también la mira. La paridad con el resumen (SQL) corre contra Postgres en `listSummary-sql-parity.integration.test.ts`.
 */
import { prismaMock } from '@tests/__helpers__/setup'
import { buildOrdersWhereClause, getOrderById, getOrders } from '@/services/dashboard/order.dashboard.service'
import { ORDENES_COLUMNAS } from '@/services/exports/exportadores/ordenes.exportador'
import { ordersSqlScope } from '@/services/dashboard/orderSummary.dashboard.service'

const VENUE = 'venue-1'
const ANA = { id: 'c-ana', firstName: 'Ana', lastName: 'López' }
/** Lo único de la ficha que sale: sin teléfono ni correo, porque la venta la lee quien no tiene `customers:read` (hz:d8f737a3:D6). */
const FICHA = { id: true, firstName: true, lastName: true }
const mesa = {
  id: 'o1',
  venueId: VENUE,
  customerId: ANA.id,
  customer: ANA,
  orderCustomers: [],
  total: 100,
  items: [],
  payments: [],
  promotions: [],
}

beforeEach(() => {
  ;(prismaMock.order.findFirst as jest.Mock).mockReset().mockResolvedValue(mesa)
  ;(prismaMock.order.findMany as jest.Mock).mockReset().mockResolvedValue([mesa])
  ;(prismaMock.order.count as jest.Mock).mockReset().mockResolvedValue(1)
  ;(prismaMock.$queryRaw as jest.Mock).mockImplementationOnce(async () => [])
  ;(prismaMock.$transaction as jest.Mock).mockImplementation((arg: any) => (Array.isArray(arg) ? Promise.all(arg) : arg(prismaMock)))
})

afterAll(() => {
  ;(prismaMock.$transaction as jest.Mock).mockImplementation((callback: any) => callback(prismaMock))
})

describe('la clienta de la cabecera en el panel', () => {
  it('el detalle manda su ficha', async () => {
    const r: any = await getOrderById(VENUE, 'o1')
    expect(r.customer).toEqual(ANA)
    expect((prismaMock.order.findFirst as jest.Mock).mock.calls[0][0].include.customer).toEqual({ select: FICHA })
  })

  it('la lista manda su ficha', async () => {
    const r: any = await getOrders(VENUE, 1, 10)
    expect(r.data[0].customer).toEqual(ANA)
    expect((prismaMock.order.findMany as jest.Mock).mock.calls[0][0].include.customer).toEqual({ select: FICHA })
  })

  it('buscar por nombre, teléfono o nombre completo mira la lista de clientes y la cabecera', () => {
    const { OR } = buildOrdersWhereClause(VENUE, { search: 'Ana López' })
    const deLaLista = OR.filter((r: any) => r.orderCustomers).map((r: any) => r.orderCustomers.some.customer)
    const deLaCabecera = OR.filter((r: any) => r.customer).map((r: any) => r.customer)
    expect(deLaLista).toHaveLength(2)
    expect(deLaCabecera).toEqual(deLaLista)
  })

  it('el exporte dice la misma clienta que la columna: primaria, cabecera, y sin clienta el nombre de la cuenta', () => {
    const cliente = ORDENES_COLUMNAS.find(c => c.id === 'customerName')!.value as (r: any) => unknown
    const BETO = { firstName: 'Beto', lastName: 'Ruiz' }
    const fila = (x: object) => cliente({ customerName: 'Nombre de la cuenta', customer: null, orderCustomers: [], ...x })
    expect(fila({ customer: ANA })).toBe('Ana López')
    expect(fila({ customer: ANA, orderCustomers: [{ isPrimary: true, customer: BETO }] })).toBe('Beto Ruiz')
    expect(fila({ customer: ANA, orderCustomers: [{ isPrimary: false, customer: BETO }] })).toBe('Ana López')
    expect(fila({ orderCustomers: [{ isPrimary: false, customer: BETO }] })).toBe('Beto Ruiz')
    expect(fila({ customer: { firstName: null, lastName: null } })).toBe('Cliente sin nombre')
    expect(fila({})).toBe('Nombre de la cuenta')
    expect(fila({ customerName: null })).toBe('')
  })

  it('el resumen (SQL) busca lo mismo en la cabecera', () => {
    const sql = ordersSqlScope(VENUE, { search: 'Ana López' }).sql
    expect(sql.match(/JOIN "Customer" c/g)).toHaveLength(2)
    expect(sql.match(/c\."id" = o\."customerId"/g)).toHaveLength(2)
  })
})
