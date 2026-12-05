/**
 * D6 (3-dic-2026) — la «actividad» y el «reporte de cierre» de la ORGANIZACIÓN cortan el día de cada sucursal con SU zona, no con la
 * de CDMX. Producción corre en UTC y la prueba se corre también con `TZ=UTC` (y con `TZ=America/Mexico_City`):
 *
 *   TZ=UTC npx jest --selectProjects unit --testPathPattern "organizationDashboard.zonaDelNegocio"
 *
 * Una organización con tiendas en CDMX, Tijuana y Cancún ve en la misma petición tres «hoy» distintos: se lee por grupo de sucursales
 * de la misma zona (como `getStaffAttendance`). Una zona inválida o vacía cae en CDMX.
 */
import { prismaMock } from '@tests/__helpers__/setup'
import { organizationDashboardService } from '@/services/organization-dashboard/organizationDashboard.service'

const CDMX = 'America/Mexico_City'
const TIJUANA = 'America/Tijuana'
const CANCUN = 'America/Cancun'

const iso = (d: Date) => d.toISOString()

/** Sólo el reloj de pared (`Date`): timers y promesas siguen siendo reales. */
function fijarReloj(now: string) {
  jest.useFakeTimers({
    now: new Date(now),
    doNotFake: [
      'hrtime',
      'nextTick',
      'performance',
      'queueMicrotask',
      'requestAnimationFrame',
      'cancelAnimationFrame',
      'requestIdleCallback',
      'cancelIdleCallback',
      'setImmediate',
      'clearImmediate',
      'setInterval',
      'clearInterval',
      'setTimeout',
      'clearTimeout',
    ],
  })
}

const SUCURSALES = [
  { id: 'v-cdmx', name: 'Tienda CDMX', timezone: CDMX },
  { id: 'v-tj', name: 'Tienda Tijuana', timezone: TIJUANA },
  { id: 'v-cc', name: 'Tienda Cancún', timezone: CANCUN },
]

/** Los grupos de la consulta como `[ids, desde, hasta?]`, ordenados por id para comparar sin depender del orden. */
function grupos(where: any, campo: 'createdAt' | 'clockInTime') {
  return (where.OR as any[])
    .map(g => [g.venueId.in as string[], iso(g[campo].gte), g[campo].lte ? iso(g[campo].lte) : undefined] as const)
    .sort((a, b) => a[0][0].localeCompare(b[0][0]))
}

beforeEach(() => {
  jest.clearAllMocks()
})
afterEach(() => {
  jest.useRealTimers()
})

describe('getActivityFeed: el día de cada sucursal en su zona', () => {
  function sinEventos() {
    prismaMock.order.findMany.mockResolvedValue([])
    prismaMock.timeEntry.findMany.mockResolvedValue([])
  }

  it('sin fechas: «hoy» de cada sucursal (a las 23:30 del domingo en CDMX, en Cancún ya es lunes)', async () => {
    fijarReloj('2026-11-16T05:30:00Z') // domingo 15, 23:30 CDMX · 21:30 Tijuana · lunes 16, 00:30 Cancún
    prismaMock.venue.findMany.mockResolvedValue(SUCURSALES)
    sinEventos()

    await organizationDashboardService.getActivityFeed('org-1', 50)

    expect(prismaMock.venue.findMany.mock.calls[0][0].select.timezone).toBe(true)
    const esperado = [
      [['v-cc'], '2026-11-16T05:00:00.000Z', undefined], // lunes 16, 00:00 Cancún
      [['v-cdmx'], '2026-11-15T06:00:00.000Z', undefined], // domingo 15, 00:00 CDMX
      [['v-tj'], '2026-11-15T08:00:00.000Z', undefined], // domingo 15, 00:00 Tijuana
    ]
    expect(grupos(prismaMock.order.findMany.mock.calls[0][0].where, 'createdAt')).toEqual(esperado)
    expect(grupos(prismaMock.timeEntry.findMany.mock.calls[0][0].where, 'clockInTime')).toEqual(esperado)
  })

  it('con un día elegido «AAAA-MM-DD»: de su medianoche a su 23:59:59.999, por zona', async () => {
    prismaMock.venue.findMany.mockResolvedValue(SUCURSALES)
    sinEventos()

    await organizationDashboardService.getActivityFeed('org-1', 50, '2026-11-15', '2026-11-15')

    expect(grupos(prismaMock.order.findMany.mock.calls[0][0].where, 'createdAt')).toEqual([
      [['v-cc'], '2026-11-15T05:00:00.000Z', '2026-11-16T04:59:59.999Z'],
      [['v-cdmx'], '2026-11-15T06:00:00.000Z', '2026-11-16T05:59:59.999Z'],
      [['v-tj'], '2026-11-15T08:00:00.000Z', '2026-11-16T07:59:59.999Z'],
    ])
  })

  it('las sucursales de una misma zona van juntas, y una zona inválida o vacía cae en CDMX', async () => {
    fijarReloj('2026-11-16T05:30:00Z')
    prismaMock.venue.findMany.mockResolvedValue([
      { id: 'v-a', name: 'A', timezone: CDMX },
      { id: 'v-b', name: 'B', timezone: 'No/Existe' },
      { id: 'v-c', name: 'C', timezone: null },
    ])
    sinEventos()

    await organizationDashboardService.getActivityFeed('org-1', 50)

    expect(grupos(prismaMock.order.findMany.mock.calls[0][0].where, 'createdAt')).toEqual([
      [['v-a', 'v-b', 'v-c'], '2026-11-15T06:00:00.000Z', undefined],
    ])
  })

  it('sin sucursales no consulta nada y regresa vacío', async () => {
    prismaMock.venue.findMany.mockResolvedValue([])
    const r = await organizationDashboardService.getActivityFeed('org-1', 50)
    expect(r).toEqual({ events: [], total: 0 })
    expect(prismaMock.order.findMany).not.toHaveBeenCalled()
  })
})

describe('getClosingReportData: el día de cada sucursal en su zona', () => {
  const orden = (createdAt: string, timezone: string) => ({
    id: `o-${createdAt}`,
    createdAt: new Date(createdAt),
    tags: [],
    venue: { name: 'Tienda', city: 'Ciudad', state: 'Estado', timezone },
    createdBy: null,
    payments: [],
    items: [],
  })

  it('un día elegido: la medianoche de cada zona', async () => {
    prismaMock.venue.findMany.mockResolvedValue(SUCURSALES)
    prismaMock.order.findMany.mockResolvedValue([])

    const r = await organizationDashboardService.getClosingReportData('org-1', '2026-11-15')

    expect(grupos(prismaMock.order.findMany.mock.calls[0][0].where, 'createdAt')).toEqual([
      [['v-cc'], '2026-11-15T05:00:00.000Z', '2026-11-16T04:59:59.999Z'],
      [['v-cdmx'], '2026-11-15T06:00:00.000Z', '2026-11-16T05:59:59.999Z'],
      [['v-tj'], '2026-11-15T08:00:00.000Z', '2026-11-16T07:59:59.999Z'],
    ])
    expect(r.date).toBe('2026-11-15')
  })

  it('con una sola sucursal (venueId) el día es el de SU zona, y la etiqueta del día también (en Cancún ya es lunes)', async () => {
    fijarReloj('2026-11-16T05:30:00Z') // domingo 15, 23:30 en CDMX; lunes 16, 00:30 en Cancún
    prismaMock.venue.findMany.mockResolvedValue([SUCURSALES[2]])
    prismaMock.order.findMany.mockResolvedValue([])

    const r = await organizationDashboardService.getClosingReportData('org-1', undefined, 'v-cc')

    expect(prismaMock.venue.findMany.mock.calls[0][0].where).toMatchObject({ organizationId: 'org-1', id: 'v-cc' })
    expect(grupos(prismaMock.order.findMany.mock.calls[0][0].where, 'createdAt')).toEqual([
      [['v-cc'], '2026-11-16T05:00:00.000Z', '2026-11-17T04:59:59.999Z'],
    ])
    expect(r.date).toBe('2026-11-16')
  })

  it('con sucursales de varias zonas y sin fecha, la etiqueta es el día de CDMX', async () => {
    fijarReloj('2026-11-16T05:30:00Z')
    prismaMock.venue.findMany.mockResolvedValue(SUCURSALES)
    prismaMock.order.findMany.mockResolvedValue([])
    const r = await organizationDashboardService.getClosingReportData('org-1')
    expect(r.date).toBe('2026-11-15')
  })

  it('la fecha de cada renglón es el día de la sucursal, no el de UTC (20:30 en Tijuana del 15 es el 16 en UTC)', async () => {
    prismaMock.venue.findMany.mockResolvedValue(SUCURSALES)
    prismaMock.order.findMany.mockResolvedValue([orden('2026-11-16T04:30:00Z', TIJUANA), orden('2026-11-15T20:00:00Z', CANCUN)])

    const r = await organizationDashboardService.getClosingReportData('org-1', '2026-11-15')

    expect(r.rows.map(x => x.date)).toEqual(['2026-11-15', '2026-11-15'])
  })

  it('sin sucursales no consulta órdenes', async () => {
    prismaMock.venue.findMany.mockResolvedValue([])
    const r = await organizationDashboardService.getClosingReportData('org-1', '2026-11-15')
    expect(r.rows).toEqual([])
    expect(prismaMock.order.findMany).not.toHaveBeenCalled()
  })
})
