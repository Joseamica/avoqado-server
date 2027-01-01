/**
 * El panel de varios negocios en una sola respuesta (REAL PostgreSQL): lo que se suma cuadra al centavo, cada renglón es el Inicio de esa
 * sucursal, y lo que no se pudo leer sale `null` y en `incomplete`, nunca en $0.
 *
 * Reloj fijo: el viernes 13-jun-2025 a las 16:20 de la CDMX. «Hoy» se compara con el viernes 6.
 *
 *   ./scripts/avq-verify.sh avoqado-server npx jest --selectProjects=integration --runInBand --testPathPattern panelDeNegocios --ci
 */
import type { VenueStatus } from '@prisma/client'
import { DateTime } from 'luxon'

import * as avisos from '@/services/negocios/avisosDelPanel'
import { armarPanel, type Cifras, type PanelDeNegocios } from '@/services/negocios/panelDeNegocios.service'
import { normalizarPeriodo, periodoDelPanel, type PeriodoPedido } from '@/services/negocios/periodoDelPanel'
import * as productos from '@/services/negocios/productosDelPanel'
import type { SucursalDelPanel } from '@/services/negocios/sucursalesDelDueno'
import { getVentasDelInicio } from '@/services/dashboard/generalStats.dashboard.service'
import prisma from '@/utils/prismaClient'
import { cobrosLegacy, MINDFORM, puenteConCobros } from '@tests/__helpers__/puenteQrLegacy'
import { clienteQueCuenta } from '../exchanges/contarConsultas'

jest.mock('@/services/legacy/legacyPool', () => require('@tests/__helpers__/puenteQrLegacy').moduloLegacyPool)
jest.setTimeout(120000)

const MX = 'America/Mexico_City'
const TIJUANA = 'America/Tijuana' // una hora menos que la CDMX en junio
const CANCUN = 'America/Cancun' // una hora más
const reloj = (s: string, zona = MX) => DateTime.fromISO(s, { zone: zona }).toJSDate()
const T = reloj('2025-06-13T16:20')
const HOY: PeriodoPedido = { period: 'today' }
const AYER: PeriodoPedido = { period: 'yesterday' }
const custom = (from: string, to = from): PeriodoPedido => ({ period: 'custom', from, to })

const suffix = `panel-${Date.now()}`
const cents = (n: number) => Math.round(n * 100)
const EN_CERO: Cifras = {
  netSales: 0,
  grossSales: 0,
  discounts: 0,
  refunds: 0,
  unpaid: 0,
  transactions: 0,
  salesCount: 0,
  averageSale: 0,
  collected: 0,
  salesAmount: 0,
}
const CAMPOS = [
  'netSales',
  'grossSales',
  'discounts',
  'refunds',
  'unpaid',
  'transactions',
  'salesCount',
  'collected',
  'salesAmount',
] as const

let orgA: { id: string; name: string }
let orgB: { id: string; name: string }
let seq = 0

const negocio = (nombre: string) =>
  prisma.organization.create({
    data: { name: `${nombre}-${suffix}`, email: `${nombre}-${suffix}@example.test`, phone: '0000000000' },
    select: { id: true, name: true },
  })

async function sucursal(datos: { org?: typeof orgA; timezone?: string; currency?: string; status?: VenueStatus } = {}) {
  const { org = orgA, timezone = MX, currency = 'MXN', status = 'ACTIVE' } = datos
  const nombre = `v${String(++seq).padStart(3, '0')}-${suffix}`
  const venue = await prisma.venue.create({
    data: { organizationId: org.id, name: nombre, slug: nombre, timezone, currency, status, active: status === 'ACTIVE' },
    select: { id: true, name: true, slug: true },
  })
  return { ...venue, organizationId: org.id, organizationName: org.name, timezone, currency, status } satisfies SucursalDelPanel
}

interface Venta {
  descuento?: number
  /** Se devuelve a la misma hora. */
  devuelto?: number
  /** Una cuenta abierta: sólo se abonó esto. */
  abono?: number
  /** Otro cobro de la misma venta, a otra hora: `importe` es la suma de los dos. */
  otroCobro?: { cuando: string; importe: number }
}
async function venta(s: SucursalDelPanel, cuando: string, importe: number, { descuento = 0, devuelto, abono, otroCobro }: Venta = {}) {
  const createdAt = reloj(cuando, s.timezone)
  const total = importe - descuento
  const cobrado = abono ?? total - (otroCobro?.importe ?? 0)
  const { id: orderId } = await prisma.order.create({
    data: {
      venueId: s.id,
      orderNumber: `P-${++seq}-${suffix}`,
      createdAt,
      subtotal: importe,
      discountAmount: descuento,
      taxAmount: 0,
      total,
      status: abono === undefined ? 'COMPLETED' : 'CONFIRMED',
      paymentStatus: abono === undefined ? 'PAID' : 'PARTIAL',
    },
    select: { id: true },
  })
  const pago = (amount: number, type: 'REGULAR' | 'REFUND') => ({
    venueId: s.id,
    orderId,
    amount,
    type,
    method: 'CASH' as const,
    status: 'COMPLETED' as const,
    feePercentage: 0,
    feeAmount: 0,
    netAmount: amount,
    createdAt,
  })
  await prisma.payment.createMany({
    data: [
      pago(cobrado, 'REGULAR'),
      ...(otroCobro ? [{ ...pago(otroCobro.importe, 'REGULAR'), createdAt: reloj(otroCobro.cuando, s.timezone) }] : []),
      ...(devuelto ? [pago(-devuelto, 'REFUND')] : []),
    ],
  })
}

const renglon = (panel: PanelDeNegocios, s: { id: string }) => panel.venues.find(v => v.venueId === s.id)!
const ids = (panel: PanelDeNegocios) => panel.venues.map(v => v.venueId)
const barra = (panel: PanelDeNegocios, key: string, currency = 'MXN') =>
  panel.series.find(s => s.currency === currency)!.points.find(p => p.key === key)!

/** Truena la lectura cuyo enunciado contenga `texto`; las demás siguen igual. */
async function fallando<R>(texto: string, hacer: () => Promise<R>): Promise<R> {
  const original = prisma.$queryRawUnsafe.bind(prisma) as (sql: string, ...params: unknown[]) => Promise<unknown>
  const espia = jest
    .spyOn(prisma, '$queryRawUnsafe')
    .mockImplementation(((sql: string, ...params: unknown[]) =>
      sql.includes(texto) ? Promise.reject(new Error('conexión perdida')) : original(sql, ...params)) as never)
  try {
    return await hacer()
  } finally {
    espia.mockRestore()
  }
}

/** Todo lo que se suma, al centavo: los renglones contra el total y las barras contra las ventas netas del total. */
function cuadra(panel: PanelDeNegocios) {
  for (const total of panel.totals) {
    const renglones = panel.venues.filter(v => v.currency === total.currency)
    for (const lado of ['current', 'compare'] as const) {
      for (const campo of CAMPOS) {
        const suma = renglones.reduce((n, v) => n + cents(v[lado]?.[campo] ?? 0), 0)
        expect([total.currency, lado, campo, suma]).toEqual([total.currency, lado, campo, cents(total[lado]![campo])])
      }
      const barras = panel.series.find(s => s.currency === total.currency)!.points
      expect(barras.reduce((n, p) => n + cents(p[lado] ?? 0), 0)).toBe(cents(total[lado]!.netSales))
    }
  }
}

beforeAll(async () => {
  orgA = await negocio('a')
  orgB = await negocio('b')
})

afterAll(async () => {
  const orgs = [orgA?.id, orgB?.id].filter(Boolean)
  if (!orgs.length) return
  const deEstas = { venue: { organizationId: { in: orgs } } }
  await prisma.payment.deleteMany({ where: deEstas })
  await prisma.order.deleteMany({ where: deEstas })
  await prisma.venue.deleteMany({ where: { organizationId: { in: orgs } } })
  await prisma.organization.deleteMany({ where: { id: { in: orgs } } })
  await prisma.$disconnect()
})

describe('las sumas', () => {
  let norte: SucursalDelPanel, sur: SucursalDelPanel, otra: SucursalDelPanel
  beforeAll(async () => {
    norte = await sucursal()
    sur = await sucursal()
    otra = await sucursal({ org: orgB })
    // Ayer (jueves 12), hasta las 3:59 de hoy, y el jueves 5.
    await venta(norte, '2025-06-12T09:00', 0.1)
    await venta(norte, '2025-06-12T09:30', 100.1, { descuento: 10.05 })
    await venta(norte, '2025-06-13T01:30', 33.33) // la madrugada es del jueves
    await venta(norte, '2025-06-13T04:00', 5000) // ya es viernes
    await venta(sur, '2025-06-12T09:10', 0.2)
    await venta(sur, '2025-06-12T21:00', 80, { devuelto: 20.5 })
    await venta(sur, '2025-06-12T22:00', 200, { abono: 60 })
    await venta(otra, '2025-06-13T02:15', 45.45)
    await venta(norte, '2025-06-05T09:00', 70.07)
    await venta(otra, '2025-06-06T03:59', 12.34)
  })
  const todas = () => [norte, otra, sur]

  it('la suma de los renglones es el total, y la suma de las barras también', async () => {
    const panel = await armarPanel(todas(), AYER, T)
    cuadra(panel)
    expect(panel).toMatchObject({
      asOf: T.toISOString(),
      period: {
        kind: 'yesterday',
        from: '2025-06-12',
        to: '2025-06-12',
        untilSameTime: false,
        compareFrom: '2025-06-05',
        compareTo: '2025-06-05',
        compareMode: 'same_weekday',
        timezone: MX,
      },
      organizations: expect.arrayContaining([orgA, orgB]),
      venuesTotal: 3,
      truncated: false,
      incomplete: [],
    })
    expect(panel.organizations).toHaveLength(2)
    expect(ids(panel)).toEqual(todas().map(s => s.id))
    expect(panel.totals).toEqual([
      {
        currency: 'MXN',
        // 0.10 + 100.10 + 33.33 + 0.20 + 80 + 45.45 · 7 cobros por 309.13, con los 60 del abono
        current: {
          grossSales: 259.18,
          discounts: 10.05,
          refunds: 20.5,
          netSales: 228.63,
          unpaid: 140,
          transactions: 7,
          salesCount: 7,
          averageSale: 44.16,
          collected: 309.13,
          salesAmount: 309.13,
        },
        compare: {
          ...EN_CERO,
          grossSales: 82.41,
          netSales: 82.41,
          transactions: 2,
          salesCount: 2,
          averageSale: 41.21,
          collected: 82.41,
          salesAmount: 82.41,
        },
      },
    ])
    expect(panel.series).toHaveLength(1)
    expect(panel.series[0].unit).toBe('hour')
    expect(panel.series[0].points).toHaveLength(24)
    expect(barra(panel, '09')).toEqual({ key: '09', current: 90.35, compare: 70.07 })
    expect(barra(panel, '01')).toEqual({ key: '01', current: 33.33, compare: 0 })
    expect(barra(panel, '03')).toEqual({ key: '03', current: 0, compare: 12.34 })
    expect(renglon(panel, sur)).toEqual({
      venueId: sur.id,
      slug: sur.slug,
      name: sur.name,
      organizationId: orgA.id,
      currency: 'MXN',
      timezone: MX,
      state: 'open',
      current: {
        grossSales: 80.2,
        discounts: 0,
        refunds: 20.5,
        netSales: 59.7,
        unpaid: 140,
        transactions: 3,
        salesCount: 3,
        averageSale: 46.73,
        collected: 140.2,
        salesAmount: 140.2,
      },
      compare: EN_CERO,
      lastSaleAt: reloj('2025-06-12T22:00').toISOString(),
    })

    // Por día y por mes también.
    const semana = await armarPanel(todas(), custom('2025-06-09', '2025-06-13'), T)
    cuadra(semana)
    expect(semana.series[0].unit).toBe('day')
    expect(semana.period).toMatchObject({ kind: 'custom', to: '2025-06-13', untilSameTime: true, compareMode: 'previous_period' })
    expect(barra(semana, '2025-06-12').current).toBe(228.63)
    const meses = await armarPanel(todas(), custom('2025-04-01', '2025-06-30'), T)
    expect(meses.series[0].points.map(p => p.key)).toEqual(['2025-04', '2025-05', '2025-06'])
    cuadra(meses)
  })

  it('cada renglón es igual a getVentasDelInicio de esa sucursal', async () => {
    for (const p of [AYER, HOY, custom('2025-06-01', '2025-06-30')]) {
      const panel = await armarPanel(todas(), p, T)
      const rango = periodoDelPanel(normalizarPeriodo(p, MX, T), MX, T)!
      for (const s of todas()) {
        for (const [lado, { desde, hasta }] of [['current', rango.actual] as const, ['compare', rango.comparado] as const]) {
          const { ventas } = await getVentasDelInicio(s.id, { fromDate: desde.toISOString(), toDate: hasta.toISOString() })
          const { grossSales, discounts, refunds, netSales } = renglon(panel, s)[lado]!
          expect({ grossSales, discounts, refunds, netSales }).toEqual(ventas)
        }
      }
    }
  })

  it('si falla la última venta: lastSaleAt no viaja y ninguna sucursal pasa a never_sold', async () => {
    const nueva = await sucursal()
    const panel = await fallando('unnest($1::text[])', () => armarPanel([norte, nueva], HOY, T))
    expect(panel.venues).toHaveLength(2)
    for (const v of panel.venues) {
      expect(v).not.toHaveProperty('lastSaleAt')
      expect(v.state).toBe('open')
    }
    expect(panel.incomplete).toEqual([])
    expect(renglon(panel, norte).current!.netSales).toBe(5000)
  })

  it('si fallan avisos o productos: null, y lo demás sale', async () => {
    const unAviso = { items: [{ type: 'MANY_NO_SALES' as const, count: 3, of: 4, venues: [] }], total: 1 }
    const unProducto = [{ organizationId: orgA.id, name: 'Café', venues: 2, quantity: 3, revenue: 90, currency: 'MXN' }]
    const leerAvisos = jest.spyOn(avisos, 'avisosDelPanel').mockResolvedValue(unAviso)
    const leerProductos = jest.spyOn(productos, 'topProductos').mockResolvedValue(unProducto)
    try {
      expect(await armarPanel(todas(), HOY, T)).toMatchObject({ alerts: unAviso, topProducts: unProducto })

      leerAvisos.mockRejectedValueOnce(new Error('se cayó'))
      const sinAvisos = await armarPanel(todas(), HOY, T)
      expect(sinAvisos).toMatchObject({ alerts: null, topProducts: unProducto, incomplete: [] })
      expect(sinAvisos.totals[0].current!.netSales).toBe(5000)

      leerProductos.mockRejectedValueOnce(new Error('se cayó'))
      const sinProductos = await armarPanel(todas(), HOY, T)
      expect(sinProductos).toMatchObject({ alerts: unAviso, topProducts: null, incomplete: [] })
      expect(sinProductos.totals[0].current!.netSales).toBe(5000)
    } finally {
      leerAvisos.mockRestore()
      leerProductos.mockRestore()
    }
  })

  it('fuera de hoy, alerts no viaja; con custom de sólo hoy, sí', async () => {
    const leer = jest.spyOn(avisos, 'avisosDelPanel').mockResolvedValue({ items: [], total: 0 })
    try {
      for (const p of [AYER, custom('2025-06-12'), custom('2025-06-09', '2025-06-13')]) {
        expect(await armarPanel(todas(), p, T)).not.toHaveProperty('alerts')
      }
      expect(leer).not.toHaveBeenCalled()
      const panel = await armarPanel(todas(), custom('2025-06-13'), T)
      expect(panel.alerts).toEqual({ items: [], total: 0 })
      expect(panel.period.kind).toBe('today')
    } finally {
      leer.mockRestore()
    }
  })
})

describe('zonas y monedas', () => {
  it('dos zonas horarias: cada una con su día', async () => {
    const [cancun, cancun2, tijuana] = [
      await sucursal({ timezone: CANCUN }),
      await sucursal({ timezone: CANCUN }),
      await sucursal({ timezone: TIJUANA }),
    ]
    // Las 4:30 del sábado 14 en Cancún son las 2:30 en Tijuana: allá todavía es el viernes 13.
    const madrugada = reloj('2025-06-14T04:30', CANCUN)
    await venta(cancun, '2025-06-14T04:10', 10)
    await venta(cancun, '2025-06-14T03:50', 1000) // del viernes: no es de su «hoy»
    await venta(tijuana, '2025-06-13T22:00', 200)
    await venta(tijuana, '2025-06-14T02:10', 3)
    const panel = await armarPanel([cancun, cancun2, tijuana], HOY, madrugada)
    expect(renglon(panel, cancun).current!.netSales).toBe(10)
    expect(renglon(panel, tijuana).current!.netSales).toBe(203)
    cuadra(panel)
    expect(barra(panel, '04').current).toBe(10)
    expect(barra(panel, '22').current).toBe(200)
    expect(barra(panel, '02').current).toBe(3)
    // Las fechas que se enseñan son las de la zona con más sucursales, venga en el orden que venga.
    for (const orden of [
      [cancun, cancun2, tijuana],
      [tijuana, cancun, cancun2],
    ]) {
      expect((await armarPanel(orden, HOY, madrugada)).period).toMatchObject({ from: '2025-06-14', compareFrom: '2025-06-07' })
    }
  })

  it.each([
    ['4:30 a. m. en CDMX, con una en Tijuana, donde el 13 todavía no acaba', TIJUANA, '2025-06-14T04:30', 13, true],
    ['3:30 a. m. en CDMX, con una en Cancún, donde ya es el 14', CANCUN, '2025-06-14T03:30', 12, false],
  ])(
    '«ayer» es el mismo día en todas, el de la zona con más sucursales, venga por su nombre o por su fecha: %s',
    async (_caso, timezone, hora, dia, untilSameTime) => {
      const sucursales = [await sucursal({ timezone }), await sucursal(), await sucursal()]
      // Cada una vendió cada día su número en pesos: la cifra dice qué día se leyó.
      for (const s of sucursales) {
        for (const d of [5, 6, 11, 12, 13]) await venta(s, `2025-06-${String(d).padStart(2, '0')}T12:00`, d)
      }
      const fecha = `2025-06-${dia}`
      for (const pedido of [AYER, custom(fecha)]) {
        const panel = await armarPanel(sucursales, pedido, reloj(hora))
        expect(panel.venues.map(v => [v.current!.netSales, v.compare!.netSales])).toEqual(sucursales.map(() => [dia, dia - 7]))
        expect(panel.period).toMatchObject({
          kind: 'yesterday',
          from: fecha,
          to: fecha,
          untilSameTime, // aunque en la zona principal ese día ya haya terminado
          compareMode: 'same_weekday',
          timezone: MX,
        })
        expect(panel).not.toHaveProperty('alerts')
        cuadra(panel)
      }
    },
  )

  it('una zona donde el periodo no ha empezado va en ceros; si no ha empezado en ninguna, 400', async () => {
    const [mx, tijuana] = [await sucursal(), await sucursal({ timezone: TIJUANA })]
    const lunes = reloj('2025-06-16T04:30') // 3:30 en Tijuana: todavía domingo
    await venta(mx, '2025-06-16T04:10', 15)
    await venta(tijuana, '2025-06-16T03:10', 700)
    const semana = custom('2025-06-16', '2025-06-22')
    const panel = await armarPanel([tijuana, mx], semana, lunes)
    expect(renglon(panel, tijuana)).toMatchObject({ state: 'open', current: EN_CERO, compare: EN_CERO })
    expect(panel.incomplete).toEqual([])
    expect(panel.totals[0].current!.netSales).toBe(15)
    expect(panel.period).toMatchObject({ from: '2025-06-16', to: '2025-06-16', compareFrom: '2025-06-09' })
    cuadra(panel)

    await expect(armarPanel([tijuana], semana, lunes)).rejects.toMatchObject({ statusCode: 400 })
  })

  it('dos monedas: dos totales, nunca sumados', async () => {
    const [pesos, dolares] = [await sucursal(), await sucursal({ currency: 'USD' })]
    await venta(pesos, '2025-06-13T10:00', 100)
    await venta(dolares, '2025-06-13T10:30', 7)
    await venta(dolares, '2025-06-06T10:30', 5)
    const panel = await armarPanel([pesos, dolares], HOY, T)
    expect(panel.totals.map(t => [t.currency, t.current!.netSales, t.compare!.netSales])).toEqual([
      ['MXN', 100, 0],
      ['USD', 7, 5],
    ])
    expect(panel.series.map(s => s.currency)).toEqual(['MXN', 'USD'])
    expect(barra(panel, '10', 'MXN')).toEqual({ key: '10', current: 100, compare: 0 })
    expect(barra(panel, '10', 'USD')).toEqual({ key: '10', current: 7, compare: 5 })
    cuadra(panel)
  })
})

describe('el estado de cada sucursal', () => {
  it('una cerrada sale sólo si vendió en el periodo o en el comparado; una suspendida siempre', async () => {
    const vendioHoy = await sucursal({ status: 'CLOSED' })
    const vendioAntes = await sucursal({ status: 'CLOSED' })
    const sinVender = await sucursal({ status: 'CLOSED' })
    const suspendida = await sucursal({ status: 'SUSPENDED' })
    const porAvoqado = await sucursal({ status: 'ADMIN_SUSPENDED' })
    await venta(vendioHoy, '2025-06-13T10:00', 40)
    await venta(vendioAntes, '2025-06-06T10:00', 60)
    await venta(sinVender, '2025-05-01T10:00', 999)
    const panel = await armarPanel([vendioHoy, vendioAntes, sinVender, suspendida, porAvoqado], HOY, T)
    expect(panel.venues.map(v => [v.venueId, v.state])).toEqual([
      [vendioHoy.id, 'closed'],
      [vendioAntes.id, 'closed'],
      [suspendida.id, 'suspended'],
      [porAvoqado.id, 'suspended'],
    ])
    expect(panel).toMatchObject({ venuesTotal: 4, truncated: false })
    cuadra(panel)

    // Si no se pudo leer, no se sabe si vendió: se queda y va en `incomplete`.
    const lejos = await sucursal({ status: 'CLOSED', timezone: TIJUANA })
    const aMedias = await fallando(TIJUANA, () => armarPanel([vendioHoy, lejos], HOY, T))
    expect(renglon(aMedias, lejos)).toMatchObject({ state: 'closed', current: null, compare: null })
    expect(aMedias.incomplete).toEqual([lejos.id])
  })

  it('la que nunca ha vendido: state never_sold y cifras en 0', async () => {
    const [nueva, conHistoria] = [await sucursal(), await sucursal()]
    await venta(conHistoria, '2025-05-01T10:00', 50)
    const panel = await armarPanel([nueva, conHistoria], HOY, T)
    expect(renglon(panel, nueva)).toMatchObject({ state: 'never_sold', current: EN_CERO, compare: EN_CERO, lastSaleAt: null })
    expect(renglon(panel, conHistoria)).toMatchObject({
      state: 'open',
      current: EN_CERO,
      lastSaleAt: reloj('2025-05-01T10:00').toISOString(),
    })
  })

  it('sin periodo anterior: compare con ceros, y la pantalla dirá «Nuevo»', async () => {
    const s = await sucursal()
    await venta(s, '2025-06-13T12:00', 25)
    const panel = await armarPanel([s], HOY, T)
    expect(renglon(panel, s)).toMatchObject({ state: 'open', current: { netSales: 25 }, compare: EN_CERO })
    expect(panel.totals[0]).toMatchObject({ current: { netSales: 25 }, compare: EN_CERO })
    expect(barra(panel, '12')).toEqual({ key: '12', current: 25, compare: 0 })
  })
})

describe('lo que no se pudo leer', () => {
  it('si falla la lectura de una zona: sus sucursales van con current null y en incomplete; las demás salen', async () => {
    const [mx, tijuana, dolares] = [
      await sucursal(),
      await sucursal({ timezone: TIJUANA }),
      await sucursal({ timezone: TIJUANA, currency: 'USD' }),
    ]
    await venta(mx, '2025-06-13T10:00', 100)
    await venta(tijuana, '2025-06-13T10:00', 40)
    const panel = await fallando(TIJUANA, () => armarPanel([mx, tijuana, dolares], HOY, T))
    expect(renglon(panel, mx).current!.netSales).toBe(100)
    expect(renglon(panel, tijuana)).toMatchObject({ state: 'open', current: null, compare: null })
    expect(panel.incomplete).toEqual([tijuana.id, dolares.id])
    expect(panel.totals.map(t => [t.currency, t.current?.netSales ?? null, t.compare?.netSales ?? null])).toEqual([
      ['MXN', 100, 0],
      ['USD', null, null], // ninguna de esa moneda se leyó: no se sabe, no es $0
    ])
    expect(panel.series.map(s => s.currency)).toEqual(['MXN'])
  })

  it('si no se pudo leer ninguna sucursal: la ruta contesta 503, nunca un total de $0', async () => {
    const [mx, tijuana] = [await sucursal(), await sucursal({ timezone: TIJUANA })]
    await expect(fallando('FROM "Order" o', () => armarPanel([mx, tijuana], HOY, T))).rejects.toMatchObject({ statusCode: 503 })
  })
})

describe('«Venta media» (hz:57ef22f9:D5)', () => {
  it('divide entre ventas y no entre cobros: una venta pagada en dos partes, a horas o en días distintos, es una sola', async () => {
    const s = await sucursal()
    await venta(s, '2025-06-13T10:00', 1000, { otroCobro: { cuando: '2025-06-13T11:00', importe: 700 } })
    await venta(s, '2025-06-12T10:00', 500, { otroCobro: { cuando: '2025-06-13T12:00', importe: 200 } })

    // Hoy: 300 + 700 de la primera y 200 de la segunda.
    const hoy = await armarPanel([s], HOY, T)
    expect(renglon(hoy, s).current).toMatchObject({ transactions: 3, salesCount: 2, collected: 1200, averageSale: 600 })
    expect(hoy.totals[0].current).toMatchObject({ transactions: 3, salesCount: 2, averageSale: 600 })
    cuadra(hoy)

    // Con los dos días juntos la segunda sigue siendo una sola venta: no se cuenta otra vez en cada día.
    const dosDias = await armarPanel([s], custom('2025-06-12', '2025-06-13'), T)
    expect(renglon(dosDias, s).current).toMatchObject({ transactions: 4, salesCount: 2, collected: 1500, averageSale: 750 })
    cuadra(dosDias)
  })
})

describe('el QR anterior', () => {
  const conQr: SucursalDelPanel = {
    id: MINDFORM,
    name: 'Con QR',
    slug: 'con-qr',
    organizationId: 'org-qr',
    organizationName: 'QR',
    timezone: MX,
    currency: 'MXN',
    status: 'ACTIVE',
  }
  /** Cobros de $100 a esas horas. */
  const qr = (...horas: string[]) => cobrosLegacy(horas.length).map((c, i) => ({ ...c, createdAt: reloj(horas[i]) }))

  it('la sucursal con QR anterior suma esos cobros en su hora; si el puente no contesta, va en incomplete', async () => {
    const vecina = await sucursal()
    await venta(vecina, '2025-06-13T09:00', 30)
    const noTermino = { ...qr('2025-06-13T09:40')[0], status: 'PENDING' }

    puenteConCobros([...qr('2025-06-13T09:15', '2025-06-13T09:45', '2025-06-13T13:00', '2025-06-06T13:30'), noTermino])
    const panel = await armarPanel([conQr, vecina], HOY, T)
    expect(renglon(panel, conQr)).toMatchObject({
      state: 'open', // vendió, aunque no haya un solo cobro en esta base
      current: {
        ...EN_CERO,
        grossSales: 300,
        netSales: 300,
        transactions: 3,
        salesCount: 3,
        averageSale: 100,
        collected: 300,
        salesAmount: 300,
      },
      compare: {
        ...EN_CERO,
        grossSales: 100,
        netSales: 100,
        transactions: 1,
        salesCount: 1,
        averageSale: 100,
        collected: 100,
        salesAmount: 100,
      },
    })
    expect(barra(panel, '09')).toEqual({ key: '09', current: 230, compare: 0 })
    expect(barra(panel, '13')).toEqual({ key: '13', current: 100, compare: 100 })
    cuadra(panel)
    // No dice a qué cuenta entró: va en «Otros», con su propina de $10 y sólo lo del periodo actual.
    expect(panel.accounts).toMatchObject({ accounts: [], cash: 30, other: 330, total: 360 })

    // Por día, la madrugada es del día anterior.
    puenteConCobros(qr('2025-06-13T01:00', '2025-06-13T10:00'))
    const semana = await armarPanel([conQr], custom('2025-06-09', '2025-06-13'), T)
    expect(barra(semana, '2025-06-12').current).toBe(100)
    expect(barra(semana, '2025-06-13').current).toBe(100)
    cuadra(semana)

    // Sin movimientos y sin cobros en esta base tampoco se afirma que nunca ha vendido.
    puenteConCobros([])
    const quieta = renglon(await armarPanel([conQr], HOY, T), conQr)
    expect(quieta).toMatchObject({ state: 'open', current: EN_CERO })
    expect(quieta).not.toHaveProperty('lastSaleAt')

    // El puente se cae al principio, a media lectura (lo leído es una suma corta) o en el periodo comparado.
    const unaPagina = cobrosLegacy(500).map((c, i) => ({ ...c, createdAt: new Date(reloj('2025-06-13T09:15').getTime() - i * 1000) }))
    const caidas: [typeof unaPagina, Parameters<typeof puenteConCobros>[1], object | null][] = [
      [[], () => true, null],
      [unaPagina, (_desde, primeraPagina) => !primeraPagina, null],
      // Las cuentas no leen el periodo comparado: salen.
      [qr('2025-06-13T09:15'), desde => desde < reloj('2025-06-13T00:00'), { cash: 30, other: 110, total: 140 }],
    ]
    for (const [cobros, cae, cuentas] of caidas) {
      puenteConCobros(cobros, cae)
      const aMedias = await armarPanel([conQr, vecina], HOY, T)
      expect(renglon(aMedias, conQr)).toMatchObject({ current: null, compare: null })
      expect(aMedias.incomplete).toEqual([MINDFORM])
      expect(aMedias.totals[0].current!.netSales).toBe(30)
      if (cuentas) expect(aMedias.accounts).toMatchObject(cuentas)
      else expect(aMedias.accounts).toBeNull()
    }
  })
})

describe('capacidad', () => {
  it('501 sucursales: 500 renglones, venuesTotal 501, truncated true', async () => {
    const muchas = Array.from({ length: 501 }, (_, i) => ({
      id: `no-existe-${i}`,
      name: `S${i}`,
      slug: `s${i}`,
      organizationId: `o${i % 3}`,
      organizationName: `O${i % 3}`,
      timezone: MX,
      currency: 'MXN',
      status: 'ACTIVE' as const,
    }))
    const espia = jest.spyOn(prisma, '$queryRawUnsafe')
    try {
      const panel = await armarPanel(muchas, HOY, T)
      expect(ids(panel)).toEqual(muchas.slice(0, 500).map(s => s.id))
      expect(panel).toMatchObject({ venuesTotal: 501, truncated: true })
      for (const [, venueIds] of espia.mock.calls) expect(venueIds).toHaveLength(500)
      expect(await armarPanel(muchas.slice(1), HOY, T)).toMatchObject({ venuesTotal: 500, truncated: false })
    } finally {
      espia.mockRestore()
    }
  })

  it('el número de consultas es el mismo con 2 y con 60 sucursales', async () => {
    const sesenta = await Promise.all(Array.from({ length: 60 }, () => sucursal()))
    for (const s of sesenta) await venta(s, '2025-06-13T11:00', 10)
    // Exentas: sin plan, lo de «Para revisar» ni se lee.
    await prisma.venue.updateMany({ where: { id: { in: sesenta.map(s => s.id) } }, data: { seatCapExempt: true } })
    // Un cliente propio: el de siempre no emite el evento de cada consulta.
    const cuenta = clienteQueCuenta()
    try {
      let armar!: typeof armarPanel
      jest.isolateModules(() => {
        jest.doMock('@/utils/prismaClient', () => ({ __esModule: true, default: cuenta.db }))
        armar = require('@/services/negocios/panelDeNegocios.service').armarPanel
      })
      const contar = async (n: number) => {
        await cuenta.reiniciar()
        expect((await armar(sesenta.slice(0, n), HOY, T)).totals[0].current!.netSales).toBe(n * 10)
        return cuenta.consultas()
      }
      await contar(2) // la primera vez, además, lee qué trae cada plan, que luego queda en memoria
      const conDos = await contar(2)
      expect(conDos).toBeGreaterThanOrEqual(7) // 3 por periodo y la última venta
      expect(await contar(60)).toBe(conDos)
    } finally {
      jest.dontMock('@/utils/prismaClient')
      await cuenta.cerrar()
    }
  })
})
