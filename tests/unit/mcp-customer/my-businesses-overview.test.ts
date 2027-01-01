/**
 * `my_businesses_overview`: el panel de varias sucursales para quien pregunta desde Claude o ChatGPT. Lo que cuida: sólo suma donde esa
 * persona puede ver reportes, nunca enseña un total parcial como completo y nunca calla lo que no se pudo leer.
 * Las cifras las prueba `tests/integration/negocios/`; aquí `armarPanel` es de mentira.
 */
import { BadRequestError, ServiceUnavailableError } from '../../../src/errors/AppError'
import { TOOL_EFFECTS } from '../../../src/mcp/catalog'
import { DIRECTORY_TOOLS } from '../../../src/mcp/directory/catalog'
import type { McpScope } from '../../../src/mcp/scope'
import { registerMyBusinessesOverviewTool } from '../../../src/mcp/tools/myBusinessesOverview'
import type { PanelAccounts } from '../../../src/services/negocios/cuentasPorSucursal'
import type { Cifras, PanelDeNegocios, RenglonDeSucursal } from '../../../src/services/negocios/panelDeNegocios.service'
import type { PorRevisar } from '../../../src/services/negocios/porRevisar'
import { SIN_ALMACENES } from '../../../src/services/venueSalesGuard'

const mockArmarPanel = jest.fn()
const mockVenueFind = jest.fn()

jest.mock('@/services/negocios/panelDeNegocios.service', () => ({ armarPanel: (...a: unknown[]) => mockArmarPanel(...a) }))
jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: { venue: { findMany: (...a: unknown[]) => mockVenueFind(...a) } },
}))

const AVISO = 'Sólo incluye el negocio de esta conexión'
const HAY_OTRAS = 'El negocio tiene otras sucursales a las que esta conexión no llega: este total no es el de todo el negocio.'
type Sucursal = { id: string; name: string; operationalRole?: 'CEDIS' }

const cifras = (netSales: number, o: Partial<Cifras> = {}): Cifras => ({
  netSales,
  grossSales: netSales,
  discounts: 0,
  refunds: 0,
  unpaid: 0,
  transactions: 4,
  salesCount: 4,
  salesAmount: netSales,
  averageSale: netSales / 4,
  collected: netSales,
  ...o,
})
const renglon = (venueId: string, netSales: number | null, o: Partial<RenglonDeSucursal> = {}): RenglonDeSucursal => ({
  venueId,
  slug: venueId,
  name: `Sucursal ${venueId}`,
  organizationId: 'o1',
  currency: 'MXN',
  timezone: 'America/Mexico_City',
  state: 'open',
  current: netSales === null ? null : cifras(netSales),
  compare: netSales === null ? null : cifras(100),
  lastSaleAt: '2026-06-13T17:40:00.000Z',
  ...o,
})
const panel = (o: Partial<PanelDeNegocios> = {}): PanelDeNegocios => ({
  asOf: '2026-06-13T22:00:00.000Z',
  period: {
    kind: 'today',
    from: '2026-06-13',
    to: '2026-06-13',
    untilSameTime: true,
    compareFrom: '2026-06-06',
    compareTo: '2026-06-06',
    compareMode: 'same_weekday',
    timezone: 'America/Mexico_City',
  },
  totals: [{ currency: 'MXN', current: cifras(300), compare: cifras(200) }],
  series: [{ unit: 'hour', currency: 'MXN', points: [{ key: '04', current: 300, compare: 200 }] }],
  organizations: [{ id: 'o1', name: 'Negocio Uno' }],
  venues: [renglon('v1', 100), renglon('v2', 200)],
  venuesTotal: 2,
  truncated: false,
  incomplete: [],
  alerts: { items: [], total: 0 },
  topProducts: [{ organizationId: 'o1', name: 'Café', venues: 2, quantity: 9, revenue: 270, currency: 'MXN' }],
  ...o,
})

/** La conexión: qué permisos tiene en cada sucursal. */
function conectar(permisos: Record<string, string[]>, sucursales: Sucursal[]) {
  // Como la base: la lista sale filtrada por lo que pide la lectura.
  mockVenueFind.mockImplementation(async ({ where }: { where: unknown }) => {
    const pide = JSON.stringify(where)
    if (!pide.includes('"organizationId":"o1"')) return []
    return sucursales
      .filter(s => s.operationalRole !== 'CEDIS' || !pide.includes(JSON.stringify(SIN_ALMACENES)))
      .map(s => ({
        ...s,
        slug: s.id,
        organizationId: 'o1',
        organization: { name: 'Negocio Uno' },
        timezone: 'America/Mexico_City',
        currency: 'MXN',
        status: 'ACTIVE',
      }))
  })
  const scope = {
    staffId: 's1',
    activeOrg: 'o1',
    scopes: ['mcp:read'],
    allowedVenueIds: Object.keys(permisos),
    perVenueAccess: new Map(
      Object.entries(permisos).map(([id, corePermissions]) => [id, { venueId: id, role: 'MANAGER', corePermissions }]),
    ),
  } as unknown as McpScope
  let handler!: (a: Record<string, unknown>) => Promise<{ content: Array<{ text: string }> }>
  registerMyBusinessesOverviewTool({ tool: (...a: unknown[]) => (handler = a[a.length - 1] as never) } as never, scope)
  return async (args: Record<string, unknown> = {}) => JSON.parse((await handler(args)).content[0].text)
}
const V1: Sucursal = { id: 'v1', name: 'Sucursal v1' }
const V2: Sucursal = { id: 'v2', name: 'Sucursal v2' }
const conDos = () => conectar({ v1: ['reports:read'], v2: ['reports:read'] }, [V1, V2])
const sumadas = () => (mockArmarPanel.mock.calls[0][0] as Sucursal[]).map(s => s.id)

beforeEach(() => {
  jest.clearAllMocks()
  mockArmarPanel.mockResolvedValue(panel())
})

describe('qué sucursales suma', () => {
  it('una sucursal sin reports:read no se suma', async () => {
    const out = await conectar({ v1: ['reports:read'], v2: ['orders:read'] }, [V1, V2])()
    expect(sumadas()).toEqual(['v1'])
    expect(out.coverage).toMatchObject({ complete: false, withoutPermission: 1 })
    expect(out.notes.join(' ')).toMatch(/1 sucursal .*no puedes ver reportes/)
    expect(out.notes).not.toContain(HAY_OTRAS) // sí llega a las dos: lo que falta es el permiso
  })

  it('el almacén no se suma, aunque tenga el permiso', async () => {
    const out = await conectar({ v1: ['reports:read'], bodega: ['reports:read'] }, [
      V1,
      { id: 'bodega', name: 'Bodega', operationalRole: 'CEDIS' },
    ])()
    expect(sumadas()).toEqual(['v1'])
    expect(out.coverage.withoutPermission).toBe(0)
  })

  it('la que no es de la conexión no se suma, aunque sea del mismo negocio: dice que hay otras, sin nombres ni cuántas', async () => {
    mockArmarPanel.mockResolvedValue(panel({ venues: [renglon('v1', 100)], venuesTotal: 1 }))
    const out = await conectar({ v1: ['reports:read'] }, [V1, V2, { id: 'v3', name: 'Sucursal v3' }])()
    expect(sumadas()).toEqual(['v1'])
    expect(out.coverage).toEqual({ complete: false, venuesTotal: 1, venuesRead: 1, venuesShown: 1, withoutPermission: 0 })
    expect(out.notes).toContain(HAY_OTRAS)
    expect(JSON.stringify(out)).not.toMatch(/v2|v3/)
  })

  it.each([
    ['llega a todas', []],
    ['sólo no llega al almacén, que el panel tampoco cuenta', [{ id: 'bodega', name: 'Bodega', operationalRole: 'CEDIS' as const }]],
  ])('el total es el de todo el negocio: %s', async (_caso, deMas) => {
    const out = await conectar({ v1: ['reports:read'], v2: ['reports:read'] }, [V1, V2, ...deMas])()
    expect(out.coverage.complete).toBe(true)
    expect(out.notes).not.toContain(HAY_OTRAS)
  })

  it.each([
    ['sin permiso en ninguna', { v1: ['orders:read'] }, [V1]],
    ['sin ninguna sucursal', {}, [V1]],
    ['sólo un almacén', { bodega: ['reports:read'] }, [{ id: 'bodega', name: 'Bodega', operationalRole: 'CEDIS' as const }]],
  ])('sin ninguna sucursal con permiso: ok false, sin cifras (%s)', async (_caso, permisos, sucursales) => {
    const out = await conectar(permisos as Record<string, string[]>, sucursales)()
    expect(Object.keys(out).sort()).toEqual(['error', 'ok', 'permissionDenied'])
    expect(out).toMatchObject({ ok: false, permissionDenied: true })
    expect(mockArmarPanel).not.toHaveBeenCalled()
  })
})

describe('qué contesta', () => {
  it('dice que sólo incluye el negocio de esta conexión, con su nombre; va en pesos y sin las barras', async () => {
    const out = await conDos()()
    expect(out.notes[0]).toContain(AVISO)
    expect(out.business).toBe('Negocio Uno')
    expect(out).not.toHaveProperty('series')
    expect(out.period).toEqual(panel().period)
    expect(out.totals).toEqual([
      { currency: 'MXN', current: cifras(300), compare: cifras(200), netSalesChange: { difference: 100, percent: 50, isNew: false } },
    ])
    expect(out.topProducts).toEqual([{ name: 'Café', venues: 2, quantity: 9, revenue: 270, currency: 'MXN' }])
    expect(out.coverage).toEqual({ complete: true, venuesTotal: 2, venuesRead: 2, venuesShown: 2, withoutPermission: 0 })
    expect(out.labels).toMatchObject({ netSales: 'Ventas netas', refunds: 'Reembolsos', unpaid: 'Sin cobrar', averageSale: 'Venta media' })
  })

  it.each([
    ['America/Mexico_City', '2026-06-13T16:00:00-06:00'],
    ['America/Tijuana', '2026-06-13T15:00:00-07:00'],
  ])('la hora de la lectura va en el reloj de las fechas del periodo, con su desfase: %s', async (timezone, asOf) => {
    mockArmarPanel.mockResolvedValue(panel({ period: { ...panel().period, timezone } }))
    expect((await conDos()()).asOf).toBe(asOf)
  })

  it('primero la que más vendió; su última venta, a la hora de la sucursal', async () => {
    mockArmarPanel.mockResolvedValue(
      panel({ venues: [renglon('v1', 100), renglon('v2', 200, { timezone: 'America/Tijuana' }), renglon('v3', -5, { lastSaleAt: null })] }),
    )
    const out = await conDos()()
    expect(out.venues.map((v: { name: string }) => v.name)).toEqual(['Sucursal v2', 'Sucursal v1', 'Sucursal v3'])
    expect(out.venues[0]).toEqual({
      venueId: 'v2',
      name: 'Sucursal v2',
      state: 'open',
      currency: 'MXN',
      current: cifras(200),
      compareNetSales: 100,
      netSalesChange: { difference: 100, percent: 100, isNew: false },
      lastSaleAt: '2026-06-13T10:40:00-07:00',
    })
    expect(out.venues[2].lastSaleAt).toBe('Nunca ha vendido')
  })

  it('con 120 sucursales viajan 50, las que más vendieron, y dice cuántas hay y cómo ver las demás; el total es de todas', async () => {
    const venues = Array.from({ length: 120 }, (_, i) => renglon(`v${i}`, i))
    mockArmarPanel.mockResolvedValue(panel({ venues, venuesTotal: 120 }))
    const out = await conDos()()
    expect(out.venues).toHaveLength(50)
    expect(out.venues[0].venueId).toBe('v119')
    expect(out.venues[49].venueId).toBe('v70')
    expect(out.coverage).toMatchObject({ complete: true, venuesTotal: 120, venuesRead: 120, venuesShown: 50 })
    expect(out.notes.join(' ')).toMatch(/50 de 120/)
  })

  it('más sucursales de las que se leen: dice que el total no las trae todas', async () => {
    mockArmarPanel.mockResolvedValue(panel({ truncated: true, venuesTotal: 612 }))
    const out = await conDos()()
    expect(out.coverage).toMatchObject({ complete: false, venuesTotal: 612, venuesRead: 2 })
    expect(out.notes.join(' ')).toMatch(/sólo se leyeron 2 de 612/i)
  })
})

describe('lo que no se pudo leer se dice', () => {
  it('una sucursal sin leer: sale en null, el total dice que está incompleto y no da el cambio', async () => {
    mockArmarPanel.mockResolvedValue(panel({ venues: [renglon('v1', 100), renglon('v2', null)], incomplete: ['v2'] }))
    const out = await conDos()()
    expect(out.coverage).toMatchObject({ complete: false, venuesRead: 1, venuesTotal: 2 })
    expect(out.notes.join(' ')).toMatch(/no están completos.*Sucursal v2/)
    expect(out.totals[0].netSalesChange).toBeNull()
    expect(out.venues.find((v: { venueId: string }) => v.venueId === 'v2')).toMatchObject({
      current: null,
      compareNetSales: null,
      netSalesChange: null,
    })
  })

  it('una moneda sin leer no le quita el cambio a la otra', async () => {
    mockArmarPanel.mockResolvedValue(
      panel({
        venues: [renglon('v1', 100), renglon('v2', null, { currency: 'USD' })],
        incomplete: ['v2'],
        totals: [
          { currency: 'MXN', current: cifras(100), compare: cifras(100) },
          { currency: 'USD', current: null, compare: null },
        ],
      }),
    )
    const out = await conDos()()
    expect(out.totals).toMatchObject([
      { currency: 'MXN', netSalesChange: { difference: 0, percent: 0 } },
      { currency: 'USD', current: null, compare: null, netSalesChange: null },
    ])
    expect(out.notes.join(' ')).toMatch(/no hay comparación.*USD/i)
  })

  it('productos y avisos que no se leyeron van en null y se dicen: no es «no hubo»', async () => {
    mockArmarPanel.mockResolvedValue(panel({ topProducts: null, alerts: null }))
    const out = await conDos()()
    expect(out).toMatchObject({ topProducts: null, alerts: null })
    expect(out.notes.join(' ')).toMatch(/no se pudieron leer los productos/i)
    expect(out.notes.join(' ')).toMatch(/no se pudieron leer los avisos/i)
  })

  it('la última venta que no se pudo leer no se confunde con «nunca ha vendido»', async () => {
    mockArmarPanel.mockResolvedValue(panel({ venues: [renglon('v1', 100, { lastSaleAt: undefined })] }))
    expect((await conDos()()).venues[0].lastSaleAt).toBe('No se pudo saber')
  })

  it.each([
    new ServiceUnavailableError('No se pudieron leer las ventas. Intenta de nuevo.'),
    new BadRequestError('Ese periodo todavía no empieza.'),
  ])('si el panel se niega, ok false con su frase y sin cifras: %s', async error => {
    mockArmarPanel.mockRejectedValue(error)
    expect(await conDos()()).toEqual({ ok: false, error: error.message })
  })

  it('un error que no es para la persona se deja pasar (lo tapa quien envuelve las herramientas)', async () => {
    mockArmarPanel.mockRejectedValue(new Error('interno'))
    await expect(conDos()()).rejects.toThrow('interno')
  })
})

describe('avisos', () => {
  it('fuera de hoy no viajan', async () => {
    const deAyer = panel()
    delete deAyer.alerts
    mockArmarPanel.mockResolvedValue(deAyer)
    expect(await conDos()({ period: 'yesterday' })).not.toHaveProperty('alerts')
  })

  it('dicen qué sucursal y desde cuándo, a su hora', async () => {
    mockArmarPanel.mockResolvedValue(
      panel({
        venues: [renglon('v1', 100), renglon('v2', 200, { timezone: 'America/Tijuana' })],
        alerts: {
          total: 3,
          items: [
            { type: 'NO_SALES', venueId: 'v1', since: '2026-06-13T17:40:00.000Z', expected: 9 },
            {
              type: 'MANY_NO_SALES',
              count: 2,
              of: 3,
              venues: [
                { venueId: 'v2', since: '2026-06-13T17:05:00.000Z' },
                { venueId: 'v1', since: '2026-06-13T17:40:00.000Z' },
              ],
            },
            { type: 'TERMINAL_OFFLINE', venueId: 'v2', terminalName: 'Caja 2', since: '2026-06-13T18:10:00.000Z' },
          ],
        },
      }),
    )
    const { alerts } = await conDos()()
    expect(alerts.total).toBe(3)
    expect(alerts.items).toEqual([
      expect.stringMatching(
        /^Sucursal v1: no nos ha llegado ninguna venta hecha después del 13 de junio a las 11:40 a\.\s?m\.; la semana pasada, en ese rato, llevaba 9/,
      ),
      expect.stringMatching(
        /^2 de las 3 sucursales que en las dos semanas anteriores ya vendían a esta hora llevan 2 horas o más sin vender: Sucursal v2 \(desde el 13 de junio a las 10:05 a\.\s?m\.\), Sucursal v1 \(desde el 13 de junio a las 11:40 a\.\s?m\.\)\. Puede ser un día feriado\.$/,
      ),
      expect.stringMatching(
        /^Sucursal v2: la terminal «Caja 2» no se conecta desde el 13 de junio a las 11:10 a\.\s?m\., y la sucursal siguió cobrando/,
      ),
    ])
  })

  it.each([
    [20, /Sucursal v20 \([^)]*\)\. Puede ser/],
    [21, /Sucursal v20 \([^)]*\) y 1 más\. Puede ser/],
  ])('de %i que callan dice hasta 20 y cuántas más hay', async (count, final) => {
    const ids = Array.from({ length: count }, (_, i) => `v${i + 1}`)
    const venues = ids.map(venueId => ({ venueId, since: '2026-06-13T17:40:00.000Z' }))
    const items = [{ type: 'MANY_NO_SALES' as const, count, of: count, venues }]
    mockArmarPanel.mockResolvedValue(panel({ venues: ids.map(id => renglon(id, 100)), venuesTotal: count, alerts: { items, total: 1 } }))
    const [frase] = (await conDos()()).alerts.items
    expect(frase).toMatch(final)
    expect(frase).not.toContain('v21')
  })

  it('con 100 avisos viajan 50 y el total dice 100', async () => {
    const items = Array.from({ length: 100 }, () => ({
      type: 'NO_SALES' as const,
      venueId: 'v1',
      since: '2026-06-13T17:40:00.000Z',
      expected: 9,
    }))
    mockArmarPanel.mockResolvedValue(panel({ alerts: { items, total: 100 } }))
    const { alerts } = await conDos()()
    expect([alerts.items.length, alerts.total]).toEqual([50, 100])
  })
})

describe('lo que conviene revisar', () => {
  const LO_QUE_TRAE =
    '`alerts` y `review` sólo traen lo que esta persona puede ver, y `review` sólo lo que revisa el plan de cada sucursal: que algo no salga no quiere decir que no pasó.'
  const review = (o: Partial<PorRevisar> = {}): PorRevisar => ({
    items: [
      {
        type: 'VOIDS',
        venueId: 'v1',
        day: '2026-06-12',
        staffId: 's9',
        staffName: 'Luis P.',
        count: 5,
        amount: 1240,
        kinds: { cancelled: 1, voided: 0, comped: 0, discounted: 4 },
        activity: true,
      },
      { type: 'CASH_DIFFERENCE', venueId: 'v2', day: '2026-06-12', sessionId: 'c1', registerName: null, amount: -180 },
      { type: 'PRODUCTS_OUT', venueId: 'v2', count: 12 },
    ],
    total: 3,
    unread: [],
    withoutPlan: { sales: [], cash: [] },
    ...o,
  })
  const conReview = (o: Partial<PorRevisar> = {}) => mockArmarPanel.mockResolvedValue(panel({ review: review(o) }))

  it('va en frases, cada una con su sucursal, y dice que no es de las cifras de hoy; los avisos quedan igual', async () => {
    const { alerts } = await conDos()()
    conReview()
    const out = await conDos()()
    expect(out.review).toEqual({
      total: 3,
      items: [
        'Sucursal v1: 1 venta cancelada y 4 con descuento por $1,240 con la sesión de Luis P.',
        'Sucursal v2: La caja cerró con $180 de menos el 12 de junio.',
        'Sucursal v2: 12 productos agotados.',
      ],
    })
    expect(out.notes).toContain(LO_QUE_TRAE)
    expect(out.notes.join(' ')).toMatch(/En `review`, las ventas canceladas y los reembolsos son de ayer/)
    expect(out.alerts).toEqual(alerts)
  })

  it('fuera de hoy no viaja, ni sus notas', async () => {
    const out = await conDos()({ period: 'yesterday' })
    expect(out).not.toHaveProperty('review')
    expect(out.notes.join(' ')).not.toContain('review')
  })

  it('sin avisos ni nada que revisar sólo dice que eso no es «todo bien»', async () => {
    conReview({ items: [], total: 0 })
    const out = await conDos()()
    expect(out.alerts).toEqual({ total: 0, items: [] })
    expect(out.review).toEqual({ total: 0, items: [] })
    expect(out.notes).toEqual([expect.stringContaining(AVISO), LO_QUE_TRAE])
  })

  it.each<[PorRevisar['unread'], string]>([
    [['cash'], 'la caja'],
    [['sales', 'cash', 'stock'], 'las ventas canceladas y los reembolsos, la caja y lo agotado'],
  ])('lo que no se pudo leer se dice: %j', async (unread, cuales) => {
    conReview({ items: [], total: 0, unread })
    expect((await conDos()()).notes).toContain(`No se pudo revisar en todas las sucursales: ${cuales}. No digas que todo está en orden.`)
  })

  it.each<[PorRevisar['withoutPlan'], string]>([
    [
      { sales: ['v1', 'v2'], cash: ['v1'] },
      'las ventas canceladas, los reembolsos y los productos agotados de 2 sucursales, y la caja de 1',
    ],
    [{ sales: ['v1'], cash: [] }, 'las ventas canceladas, los reembolsos y los productos agotados de 1 sucursal'],
    // En la v2 no puede ver existencias: de lo agotado ahí no se le habla.
    [{ sales: ['v2'], cash: [] }, 'las ventas canceladas y los reembolsos de 1 sucursal'],
    [{ sales: [], cash: ['v1'] }, 'la caja de 1 sucursal'],
  ])('lo que el plan no trae se dice, sin nombrar planes: %j', async (withoutPlan, que) => {
    conReview({ items: [], total: 0, withoutPlan })
    const out = await conectar({ v1: ['reports:read', 'inventory:read'], v2: ['reports:read'] }, [V1, V2])()
    expect(out.notes).toContain(`No se revisa, porque su plan no lo trae: ${que}.`)
    expect(out.review).toEqual({ total: 0, items: [] }) // los ids de `withoutPlan` no viajan
  })

  it('con 100 viajan 50 y el total es el de verdad', async () => {
    conReview({ items: Array.from({ length: 100 }, () => ({ type: 'PRODUCTS_OUT' as const, venueId: 'v1', count: 1 })), total: 130 })
    const out = await conDos()()
    expect([out.review.items.length, out.review.total]).toEqual([50, 130])
  })
})

describe('a qué cuenta entró', () => {
  const unaCuenta = (o: Partial<PanelAccounts['accounts'][number]> = {}) => ({
    id: 'm1',
    name: 'Terminal 1',
    affiliation: '1234567',
    legalName: 'Uno SA',
    collected: 90.5,
    transactions: 3,
    venueIds: ['v1', 'v2'],
    ...o,
  })
  const cuentas = (o: Partial<PanelAccounts> = {}): PanelAccounts => ({
    accounts: [unaCuenta()],
    cash: 40.1,
    cashRounding: 0.1,
    online: 5,
    other: 4.4,
    total: 140,
    foreign: [{ currency: 'USD', collected: 12 }],
    ...o,
  })

  it('va en pesos, con el nombre de sus sucursales y lo que la persona tiene que saber', async () => {
    // Una cerrada sin ventas no sale en la lista del panel, pero su dinero sí: su nombre sale de las sucursales de la conexión.
    mockArmarPanel.mockResolvedValue(panel({ venues: [renglon('v1', 100)], venuesTotal: 1, accounts: cuentas() }))
    const out = await conDos()()
    expect(out.accounts).toEqual({
      total: 140,
      cash: 40.1,
      cashRounding: 0.1,
      online: 5,
      other: 4.4,
      foreign: [{ currency: 'USD', collected: 12 }],
      accountsTotal: 1,
      accounts: [
        {
          name: 'Terminal 1',
          affiliation: '1234567',
          legalName: 'Uno SA',
          collected: 90.5,
          transactions: 3,
          venues: ['Sucursal v1', 'Sucursal v2'],
          venuesTotal: 2,
        },
      ],
    })
    expect(out.notes.join(' ')).toMatch(
      /lleva propina, ya tiene restados los reembolsos y va antes de comisiones: no coincide con Ventas netas ni con lo que deposita el banco\. No incluye depósitos de reservas ni paquetes comprados en línea; `other` trae también tarjetas cobradas en otra terminal/,
    )
  })

  it('sin afiliación o sin razón social no manda el campo: en null diría que no se pudo leer', async () => {
    mockArmarPanel.mockResolvedValue(panel({ accounts: cuentas({ accounts: [unaCuenta({ affiliation: null, legalName: null })] }) }))
    const [cuenta] = (await conDos()()).accounts.accounts
    expect(cuenta).not.toHaveProperty('affiliation')
    expect(cuenta).not.toHaveProperty('legalName')
  })

  it('dice que sin `legalName` no es «no tiene», y lo de otra moneda sólo si hubo', async () => {
    const otraMoneda = 'Lo de `foreign` no está en `total`: no lo sumes ni lo conviertas.'
    mockArmarPanel.mockResolvedValue(panel({ accounts: cuentas() }))
    const conDolares = (await conDos()()).notes
    expect(conDolares).toContain(otraMoneda)
    expect(conDolares.join(' ')).toContain(
      'Una cuenta sin `legalName` puede no tener razón social, tener varias o ser una que no puedes ver: no digas que no tiene.',
    )
    mockArmarPanel.mockResolvedValue(panel({ accounts: cuentas({ foreign: [] }) }))
    expect((await conDos()()).notes).not.toContain(otraMoneda)
  })

  it('la razón social la decide el permiso de cada sucursal: un gerente sin `cfdi:view` no la ve', async () => {
    await conectar({ v1: ['reports:read', 'cfdi:view'], v2: ['reports:read'] }, [V1, V2])()
    const { puede } = mockArmarPanel.mock.calls[0][3] as { puede: (permiso: string, venueId: string) => boolean }
    expect([puede('cfdi:view', 'v1'), puede('cfdi:view', 'v2')]).toEqual([true, false])
  })

  it('con 60 cuentas viajan 50 y con 30 sucursales 20, y dice cuántas hay', async () => {
    const ids = Array.from({ length: 30 }, (_, i) => `v${i + 1}`)
    const accounts = Array.from({ length: 60 }, (_, i) => unaCuenta({ id: `m${i}`, name: `Terminal ${i}`, venueIds: ids }))
    mockArmarPanel.mockResolvedValue(panel({ accounts: cuentas({ accounts }) }))
    const permisos = Object.fromEntries(ids.map(id => [id, ['reports:read']]))
    const out = await conectar(
      permisos,
      ids.map(id => ({ id, name: `Sucursal ${id}` })),
    )()
    expect([out.accounts.accounts.length, out.accounts.accountsTotal]).toEqual([50, 60])
    expect([out.accounts.accounts[0].venues.length, out.accounts.accounts[0].venuesTotal]).toEqual([20, 30])
    expect(out.notes.join(' ')).toMatch(/50 de 60 cuentas/)
  })

  it('si no se pudo leer va en null y se dice: no es «no hubo»', async () => {
    mockArmarPanel.mockResolvedValue(panel({ accounts: null }))
    const out = await conDos()()
    expect(out.accounts).toBeNull()
    expect(out.notes).toContain('No se pudo leer a qué cuenta entró: no digas que no hubo.')
  })
})

describe('el periodo', () => {
  it.each([
    [{}, { period: 'today' }],
    [{ period: 'yesterday' }, { period: 'yesterday' }],
    [
      { fromDate: '2026-06-01', toDate: '2026-06-30' },
      { period: 'custom', from: '2026-06-01', to: '2026-06-30' },
    ],
  ])('%j', async (args, pedido) => {
    await conDos()(args)
    expect(mockArmarPanel.mock.calls[0][1]).toEqual(pedido)
  })

  it.each([
    { period: 'custom' },
    { period: 'custom', fromDate: '2026-06-01' },
    { toDate: '2026-06-01' },
    { period: 'today', fromDate: '2026-06-01', toDate: '2026-06-30' },
  ])('fechas que no cuadran con el periodo no se ignoran: %j', async args => {
    expect(await conDos()(args)).toMatchObject({ ok: false, error: expect.stringMatching(/fromDate y toDate/) })
    expect(mockArmarPanel).not.toHaveBeenCalled()
  })
})

it('no está en el catálogo certificado', () => {
  expect(DIRECTORY_TOOLS.has('my_businesses_overview')).toBe(false)
  expect(TOOL_EFFECTS.my_businesses_overview).toBe('read')
})
