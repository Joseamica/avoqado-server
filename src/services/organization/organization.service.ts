// src/services/organization/organization.service.ts

/**
 * Organization Service
 *
 * Provides organization-level data aggregation for OWNER dashboard.
 * Aggregates data across all venues belonging to an organization.
 *
 * Design Principle: HTTP-Agnostic Business Logic Layer
 * - Accept primitive types and DTOs
 * - Return data or throw errors (never touch req/res)
 * - Throw AppError subclasses for business rule violations
 */

import prisma from '../../utils/prismaClient'
import { logAction } from '../dashboard/activity-log.service'
import { ajusteDeEncargos, encargosDeSucursales, sumarEncargos } from '../dashboard/salesSummaryCobradoPorAdelantado'
import { NotFoundError } from '../../errors/AppError'
import { CAMPOS_EDITABLES_DE_ORGANIZACION } from '../../schemas/organization.schema'
import { Prisma, OrgRole, VenueStatus, TransactionStatus, VenueOperationalRole, OrderStatus, PaymentType, StaffRole } from '@prisma/client'
import { SIN_ALMACENES } from '../venueSalesGuard'
import {
  accionesSobreMiembro,
  PUESTOS_DE_ADMINISTRADOR,
  esDuenoProtegido,
  rolesParaCambiarAlEquipo,
  type AccionesSobreMiembro,
} from '../access/accionesSobreMiembro'
import { FILA_DE_SUPERADMIN, rangoParaMostrar, rangoSegunSusCargos } from '../access/rangoEnLaSucursal'
import { sqlYaEsVenta, YA_ES_VENTA } from '../shared/cuentaDeEncargo'
import { dondeHoraRealEntre, sqlHoraReal, sqlRangoHoraRealSql } from '../shared/horaRealDelAparato'
import { formatInTimeZone } from 'date-fns-tz'
import { zonaValida } from '../../utils/datetime'
import {
  WHERE_PAYMENT_IS_NOT_RESERVATION_PREPAYMENT,
  sqlPaymentIsNotReservationPrepayment,
} from '../reservation/reservationPrepaymentMarks'

// hz:0fa69c17:D8 · Qué cuenta en los conteos de TODO el panel de organización. Los importes no cambian (siguen netos de devoluciones).
// Una cuenta cancelada o borrada no es una orden (la gráfica de tendencia repite esta regla en SQL).
const ORDENES_QUE_CUENTAN = { status: { notIn: [OrderStatus.CANCELLED, OrderStatus.DELETED] }, AND: [YA_ES_VENTA] }
// Una devolución no es una transacción (misma regla que el resumen de ventas). Un cobro viejo sin tipo sí cuenta.
const SOLO_COBROS = { OR: [{ type: null }, { type: { not: PaymentType.REFUND } }] }
// hz:fa9494ad:D14: «Pagado en línea» (lo que la clienta pagó al reservar, aplicado al llegar) y su reverso no son ingreso del día,
// como en el Inicio de cada sucursal. Va en `AND` para no chocar con el `OR` de SOLO_COBROS.
const SIN_PAGADO_EN_LINEA = { AND: [WHERE_PAYMENT_IS_NOT_RESERVATION_PREPAYMENT] }
// «Personal» es quien sigue activo y no es de Avoqado (SUPERADMIN).
const FICHA_VIGENTE = { active: true, role: { not: StaffRole.SUPERADMIN }, staff: { active: true } }

/** Personas distintas de la organización: quien trabaja en dos sucursales cuenta una vez. */
const contarPersonal = (organizationId: string) =>
  prisma.staff.count({
    where: { active: true, venues: { some: { active: true, role: { not: StaffRole.SUPERADMIN }, venue: { organizationId } } } },
  })

/** Transacciones por sucursal. */
async function cobrosPorSucursal(where: Prisma.PaymentWhereInput) {
  const filas = await prisma.payment.groupBy({ by: ['venueId'], where, _count: true })
  return new Map(filas.map(f => [f.venueId, f._count]))
}

const sumar = (porSucursal: Map<string, number>) => [...porSucursal.values()].reduce((a, b) => a + b, 0)

// Types for organization overview
export interface VenueMetrics {
  id: string
  name: string
  slug: string
  logo: string | null
  city: string | null
  status: VenueStatus
  revenue: number
  orderCount: number
  paymentCount: number
  staffCount: number
}

export interface OrganizationOverview {
  id: string
  name: string
  email: string
  phone: string
  totalRevenue: number
  totalOrders: number
  totalPayments: number
  totalStaff: number
  venueCount: number
  venues: VenueMetrics[]
  period: {
    from: Date
    to: Date
  }
}

export interface OrganizationVenue {
  id: string
  name: string
  slug: string
  logo: string | null
  address: string | null
  city: string | null
  state: string | null
  status: VenueStatus
  /** CEDIS = almacén: el DASHBOARD lo deja en la lista pero no lo cuenta como tienda (hz:ddfcd1d0:D5). */
  operationalRole: VenueOperationalRole
  /** Ventas apagadas: el DASHBOARD no la cuenta como tienda activa (hz:f32fb920:D8). Campo aditivo. */
  salesEnabled: boolean
  createdAt: Date
  metrics: {
    revenue: number
    orderCount: number
    paymentCount: number
    staffCount: number
    growth: number // Percentage vs previous period
  }
}

export interface OrganizationTeamMember {
  id: string
  firstName: string
  lastName: string
  email: string
  phone: string | null
  // Free-text identifier the org sets per staff (used by white-label orgs like
  // PlayTelecom that assign internal employee numbers). Null when unset.
  employeeCode: string | null
  // Su registro en el negocio y si su cuenta está viva, con los nombres de la lista de «Usuarios» (`organizationConfig.routes.ts`):
  // con ellos el panel enseña quién es Propietario del negocio y le ofrece «Cambiar rol» (hz:4ee4657b:D1).
  orgRole?: OrgRole
  accountActive: boolean
  venues: Array<
    {
      venueId: string
      venueName: string
      venueSlug: string
      role: string
      // La asignación (StaffVenue.id) y si está activa en esa sucursal: con ellos la ficha de «Equipo» de la organización
      // cambia el puesto y desactiva/activa sin depender del reporte de white-label (hz:279511ec:D1).
      staffVenueId: string
      active: boolean
    } & Partial<AccionesSobreMiembro>
  >
  createdAt: Date
}

// Filter options for queries
export interface DateRangeFilter {
  from?: Date
  to?: Date
  timeRange?: '7d' | '30d' | '90d' | 'ytd' | 'all'
}

// Enhanced overview types
export interface TopVenue {
  id: string
  name: string
  slug: string
  logo: string | null
  revenue: number
  rank: number
  trend: 'up' | 'down' | 'stable'
}

export interface PeriodComparison {
  totalRevenue: number
  totalOrders: number
  totalPayments: number
  averageTicketSize: number
}

export interface PercentageChanges {
  revenueChange: number
  ordersChange: number
  paymentsChange: number
  ticketSizeChange: number
}

export interface EnhancedOrganizationOverview extends OrganizationOverview {
  averageTicketSize: number
  previousPeriod: PeriodComparison
  changes: PercentageChanges
  topVenues: TopVenue[]
}

// Revenue trends types
export interface TrendDataPoint {
  date: string
  revenue: number
  orders: number
}

export interface RevenueTrendsResponse {
  currentPeriod: {
    from: Date
    to: Date
    dataPoints: TrendDataPoint[]
    totals: {
      revenue: number
      orders: number
    }
  }
  previousPeriod: {
    from: Date
    to: Date
    dataPoints: TrendDataPoint[]
    totals: {
      revenue: number
      orders: number
    }
  }
  comparison: {
    revenueChange: number
    ordersChange: number
  }
}

// Top items types
export interface TopItem {
  productId: string
  productName: string
  categoryName: string
  quantitySold: number
  totalRevenue: number
  averagePrice: number
  rank: number
}

// Venue benchmarks types
export interface VenueBenchmark {
  id: string
  name: string
  slug: string
  logo: string | null
  metrics: {
    revenue: number
    orders: number
    averageTicketSize: number
    payments: number
  }
  benchmarks: {
    revenueVsAverage: number
    ordersVsAverage: number
    ticketSizeVsAverage: number
  }
  rank: {
    byRevenue: number
    byOrders: number
    byTicketSize: number
  }
}

export interface VenueBenchmarksResponse {
  averages: {
    revenue: number
    orders: number
    averageTicketSize: number
    payments: number
  }
  venues: VenueBenchmark[]
}

/**
 * Get organization by ID with basic info
 */
export async function getOrganizationById(orgId: string) {
  const organization = await prisma.organization.findUnique({
    where: { id: orgId },
    select: {
      id: true,
      name: true,
      email: true,
      phone: true,
      taxId: true,
      type: true,
      billingEmail: true,
      billingAddress: true,
      createdAt: true,
      updatedAt: true,
    },
  })

  if (!organization) {
    throw new NotFoundError(`Organization with ID ${orgId} not found`)
  }

  return organization
}

/**
 * Calculate percentage change between two values
 */
function calculatePercentageChange(current: number, previous: number): number {
  if (previous === 0) {
    return current > 0 ? 100 : 0
  }
  return Math.round(((current - previous) / previous) * 100 * 100) / 100
}

/**
 * Calculate previous period based on current period duration
 */
function calculatePreviousPeriod(from: Date, to: Date): { from: Date; to: Date } {
  const periodDuration = to.getTime() - from.getTime()
  return {
    from: new Date(from.getTime() - periodDuration),
    to: new Date(from.getTime() - 1),
  }
}

/**
 * Calculate date range from filter options
 */
function calculateDateRange(filter?: DateRangeFilter): { from: Date; to: Date } {
  const to = filter?.to || new Date()
  let from: Date

  if (filter?.from) {
    from = filter.from
  } else if (filter?.timeRange) {
    const now = new Date()
    switch (filter.timeRange) {
      case '7d':
        from = new Date(now.setDate(now.getDate() - 7))
        break
      case '30d':
        from = new Date(now.setDate(now.getDate() - 30))
        break
      case '90d':
        from = new Date(now.setDate(now.getDate() - 90))
        break
      case 'ytd':
        from = new Date(now.getFullYear(), 0, 1) // Jan 1 of current year
        break
      case 'all':
      default:
        from = new Date(2020, 0, 1) // Far past date
    }
  } else {
    // Default to last 30 days
    const now = new Date()
    from = new Date(now.setDate(now.getDate() - 30))
  }

  return { from, to }
}

/**
 * Get organization overview with aggregated metrics from all venues
 */
export async function getOrganizationOverview(orgId: string, filter?: DateRangeFilter): Promise<OrganizationOverview> {
  // First verify organization exists
  const organization = await prisma.organization.findUnique({
    where: { id: orgId },
    select: {
      id: true,
      name: true,
      email: true,
      phone: true,
    },
  })

  if (!organization) {
    throw new NotFoundError(`Organization with ID ${orgId} not found`)
  }

  const { from, to } = calculateDateRange(filter)

  // Get all venues for the organization
  const venues = await prisma.venue.findMany({
    where: { organizationId: orgId, ...SIN_ALMACENES }, // hz:ddfcd1d0:D5: el almacén no compite en ventas
    select: {
      id: true,
      name: true,
      slug: true,
      logo: true,
      city: true,
      status: true,
    },
  })

  const venueIds = venues.map(v => v.id)
  const orderScope = { venueId: { in: venueIds } }
  const ordersInPeriod = dondeHoraRealEntre({ ...orderScope, ...ORDENES_QUE_CUENTAN }, from, to)
  const paymentScope = { ...orderScope, status: TransactionStatus.COMPLETED, ...SIN_PAGADO_EN_LINEA }
  const paymentsInPeriod = dondeHoraRealEntre(paymentScope, from, to)
  const cobrosInPeriod = dondeHoraRealEntre({ ...paymentScope, ...SOLO_COBROS }, from, to)

  // Aggregate payments for all venues
  const paymentsAgg = await prisma.payment.aggregate({
    where: paymentsInPeriod,
    _sum: { amount: true },
  })

  // Aggregate orders for all venues
  const ordersAgg = await prisma.order.aggregate({
    where: ordersInPeriod,
    _count: true,
  })

  const staffCount = await contarPersonal(orgId)

  // Get metrics per venue using bulk groupBy queries (avoids N+1)
  const [paymentsByVenue, ordersByVenue, staffByVenue, cobros] = await Promise.all([
    prisma.payment.groupBy({
      by: ['venueId'],
      where: paymentsInPeriod,
      _sum: { amount: true },
    }),
    prisma.order.groupBy({
      by: ['venueId'],
      where: ordersInPeriod,
      _count: true,
    }),
    prisma.staffVenue.groupBy({
      by: ['venueId'],
      where: { venueId: { in: venueIds }, ...FICHA_VIGENTE },
      _count: true,
    }),
    cobrosPorSucursal(cobrosInPeriod),
  ])

  const paymentsMap = new Map(paymentsByVenue.map(p => [p.venueId, p]))
  const ordersMap = new Map(ordersByVenue.map(o => [o.venueId, o]))
  const staffMap = new Map(staffByVenue.map(s => [s.venueId, s]))

  const venueMetrics: VenueMetrics[] = venues.map(venue => ({
    id: venue.id,
    name: venue.name,
    slug: venue.slug,
    logo: venue.logo,
    city: venue.city,
    status: venue.status,
    revenue: paymentsMap.get(venue.id)?._sum.amount?.toNumber() || 0,
    orderCount: ordersMap.get(venue.id)?._count || 0,
    paymentCount: cobros.get(venue.id) ?? 0,
    staffCount: staffMap.get(venue.id)?._count || 0,
  }))

  return {
    id: organization.id,
    name: organization.name,
    email: organization.email,
    phone: organization.phone,
    totalRevenue: paymentsAgg._sum.amount?.toNumber() || 0,
    totalOrders: ordersAgg._count,
    totalPayments: sumar(cobros),
    totalStaff: staffCount,
    venueCount: venues.length,
    venues: venueMetrics,
    period: { from, to },
  }
}

/**
 * Get enhanced organization overview with comparisons and rankings
 */
export async function getEnhancedOrganizationOverview(orgId: string, filter?: DateRangeFilter): Promise<EnhancedOrganizationOverview> {
  // First verify organization exists
  const organization = await prisma.organization.findUnique({
    where: { id: orgId },
    select: {
      id: true,
      name: true,
      email: true,
      phone: true,
    },
  })

  if (!organization) {
    throw new NotFoundError(`Organization with ID ${orgId} not found`)
  }

  const { from, to } = calculateDateRange(filter)
  const previousPeriodDates = calculatePreviousPeriod(from, to)

  // Get all venues for the organization
  const venues = await prisma.venue.findMany({
    where: { organizationId: orgId, ...SIN_ALMACENES }, // hz:ddfcd1d0:D5: el almacén no compite en ventas
    select: {
      id: true,
      name: true,
      slug: true,
      logo: true,
      city: true,
      status: true,
      timezone: true,
    },
  })

  const venueIds = venues.map(v => v.id)
  const orderScope = { venueId: { in: venueIds } }
  const ordersInPeriod = dondeHoraRealEntre({ ...orderScope, ...ORDENES_QUE_CUENTAN }, from, to)
  const paymentScope = { ...orderScope, status: TransactionStatus.COMPLETED, ...SIN_PAGADO_EN_LINEA }
  const paymentsInPeriod = dondeHoraRealEntre(paymentScope, from, to)
  const cobrosInPeriod = dondeHoraRealEntre({ ...paymentScope, ...SOLO_COBROS }, from, to)
  const previousPaymentsInPeriod = dondeHoraRealEntre(paymentScope, previousPeriodDates.from, previousPeriodDates.to)
  const previousCobros = dondeHoraRealEntre({ ...paymentScope, ...SOLO_COBROS }, previousPeriodDates.from, previousPeriodDates.to)

  // Current period aggregations
  const [currentPayments, currentOrders, staffCount] = await Promise.all([
    prisma.payment.aggregate({
      where: paymentsInPeriod,
      _sum: { amount: true },
    }),
    prisma.order.aggregate({
      where: ordersInPeriod,
      _count: true,
    }),
    contarPersonal(orgId),
  ])

  // Previous period aggregations
  const [previousPayments, previousOrders, prevPayments] = await Promise.all([
    prisma.payment.aggregate({
      where: previousPaymentsInPeriod,
      _sum: { amount: true },
    }),
    prisma.order.aggregate({
      where: dondeHoraRealEntre({ ...orderScope, ...ORDENES_QUE_CUENTAN }, previousPeriodDates.from, previousPeriodDates.to),
      _count: true,
    }),
    prisma.payment.count({ where: previousCobros }),
  ])

  // El ticket promedio es de VENTAS: el importe que se enseña es lo cobrado, con abonos de encargos que todavía no lo son.
  const [ajuste, ajusteAnterior] = (
    await Promise.all([
      encargosDeSucursales(venues, from, to),
      encargosDeSucursales(venues, previousPeriodDates.from, previousPeriodDates.to),
    ])
  ).map(encargos => ajusteDeEncargos(sumarEncargos(encargos)).importe)

  // Calculate current period metrics
  const totalRevenue = currentPayments._sum.amount?.toNumber() || 0
  const totalOrders = currentOrders._count
  const averageTicketSize = totalOrders > 0 ? (totalRevenue + ajuste) / totalOrders : 0

  // Calculate previous period metrics
  const prevRevenue = previousPayments._sum.amount?.toNumber() || 0
  const prevOrders = previousOrders._count
  const prevAverageTicketSize = prevOrders > 0 ? (prevRevenue + ajusteAnterior) / prevOrders : 0

  // Get metrics per venue using groupBy (optimized: 4 queries instead of N×4)
  const [currentPaymentsByVenue, currentOrdersByVenue, previousPaymentsByVenue, staffByVenue, cobros] = await Promise.all([
    // Current period payments grouped by venue
    prisma.payment.groupBy({
      by: ['venueId'],
      where: paymentsInPeriod,
      _sum: { amount: true },
    }),
    // Current period orders grouped by venue
    prisma.order.groupBy({
      by: ['venueId'],
      where: ordersInPeriod,
      _count: true,
    }),
    // Previous period payments grouped by venue
    prisma.payment.groupBy({
      by: ['venueId'],
      where: previousPaymentsInPeriod,
      _sum: { amount: true },
    }),
    // Staff count grouped by venue
    prisma.staffVenue.groupBy({
      by: ['venueId'],
      where: { venueId: { in: venueIds }, ...FICHA_VIGENTE },
      _count: true,
    }),
    cobrosPorSucursal(cobrosInPeriod),
  ])
  const totalPayments = sumar(cobros)

  // Create lookup maps for O(1) access
  const currentPaymentsMap = new Map(currentPaymentsByVenue.map(p => [p.venueId, p]))
  const currentOrdersMap = new Map(currentOrdersByVenue.map(o => [o.venueId, o]))
  const previousPaymentsMap = new Map(previousPaymentsByVenue.map(p => [p.venueId, p]))
  const staffMap = new Map(staffByVenue.map(s => [s.venueId, s]))

  // Build venue metrics data from the maps
  const venueMetricsData = venues.map(venue => {
    const currentPayments = currentPaymentsMap.get(venue.id)
    const currentOrders = currentOrdersMap.get(venue.id)
    const previousPayments = previousPaymentsMap.get(venue.id)
    const staff = staffMap.get(venue.id)

    return {
      venue,
      currentRevenue: currentPayments?._sum.amount?.toNumber() || 0,
      previousRevenue: previousPayments?._sum.amount?.toNumber() || 0,
      orderCount: currentOrders?._count || 0,
      paymentCount: cobros.get(venue.id) ?? 0,
      staffCount: staff?._count || 0,
    }
  })

  // Build venue metrics array
  const venueMetrics: VenueMetrics[] = venueMetricsData.map(data => ({
    id: data.venue.id,
    name: data.venue.name,
    slug: data.venue.slug,
    logo: data.venue.logo,
    city: data.venue.city,
    status: data.venue.status,
    revenue: data.currentRevenue,
    orderCount: data.orderCount,
    paymentCount: data.paymentCount,
    staffCount: data.staffCount,
  }))

  // Build top venues (sorted by revenue, top 5)
  const sortedVenues = [...venueMetricsData].sort((a, b) => b.currentRevenue - a.currentRevenue)

  const topVenues: TopVenue[] = sortedVenues.slice(0, 5).map((data, index) => {
    // Determine trend based on revenue change
    const revenueChange = calculatePercentageChange(data.currentRevenue, data.previousRevenue)
    let trend: 'up' | 'down' | 'stable' = 'stable'
    if (revenueChange > 5) trend = 'up'
    else if (revenueChange < -5) trend = 'down'

    return {
      id: data.venue.id,
      name: data.venue.name,
      slug: data.venue.slug,
      logo: data.venue.logo,
      revenue: data.currentRevenue,
      rank: index + 1,
      trend,
    }
  })

  return {
    id: organization.id,
    name: organization.name,
    email: organization.email,
    phone: organization.phone,
    totalRevenue,
    totalOrders,
    totalPayments,
    totalStaff: staffCount,
    venueCount: venues.length,
    venues: venueMetrics,
    period: { from, to },
    averageTicketSize: Math.round(averageTicketSize * 100) / 100,
    previousPeriod: {
      totalRevenue: prevRevenue,
      totalOrders: prevOrders,
      totalPayments: prevPayments,
      averageTicketSize: Math.round(prevAverageTicketSize * 100) / 100,
    },
    changes: {
      revenueChange: calculatePercentageChange(totalRevenue, prevRevenue),
      ordersChange: calculatePercentageChange(totalOrders, prevOrders),
      paymentsChange: calculatePercentageChange(totalPayments, prevPayments),
      ticketSizeChange: calculatePercentageChange(averageTicketSize, prevAverageTicketSize),
    },
    topVenues,
  }
}

/**
 * Get revenue trends with time series data
 */
export async function getRevenueTrends(orgId: string, filter?: DateRangeFilter): Promise<RevenueTrendsResponse> {
  // First verify organization exists
  const organization = await prisma.organization.findUnique({
    where: { id: orgId },
    select: { id: true },
  })

  if (!organization) {
    throw new NotFoundError(`Organization with ID ${orgId} not found`)
  }

  const { from, to } = calculateDateRange(filter)
  const previousPeriodDates = calculatePreviousPeriod(from, to)

  // Get all venue IDs
  const venues = await prisma.venue.findMany({
    where: { organizationId: orgId },
    select: { id: true, timezone: true },
  })
  const venueIds = venues.map(v => v.id)

  // Early-return if organization has no venues
  if (venueIds.length === 0) {
    return {
      currentPeriod: {
        from,
        to,
        dataPoints: [],
        totals: { revenue: 0, orders: 0 },
      },
      previousPeriod: {
        from: previousPeriodDates.from,
        to: previousPeriodDates.to,
        dataPoints: [],
        totals: { revenue: 0, orders: 0 },
      },
      comparison: {
        revenueChange: 0,
        ordersChange: 0,
      },
    }
  }

  // Keep UTC day buckets for the organization-wide trend.
  const [currentRevenueByDate, currentOrdersByDate, previousRevenueByDate, previousOrdersByDate] = await Promise.all([
    prisma.$queryRaw<Array<{ date: string; revenue: number }>>`
      SELECT TO_CHAR(${Prisma.raw(sqlHoraReal('p'))}, 'YYYY-MM-DD') as date,
             COALESCE(SUM(p.amount), 0) as revenue
      FROM "Payment" p
      WHERE p."venueId" = ANY(${venueIds})
        AND p.status = 'COMPLETED'
        AND ${sqlRangoHoraRealSql('p', from, to)}
        AND ${sqlPaymentIsNotReservationPrepayment('p')}
      GROUP BY 1
      ORDER BY date`,
    prisma.$queryRaw<Array<{ date: string; count: bigint }>>`
      SELECT TO_CHAR(${Prisma.raw(sqlHoraReal('o'))}, 'YYYY-MM-DD') as date,
             COUNT(*) as count
      FROM "Order" o
      WHERE o."venueId" = ANY(${venueIds})
        AND o.status NOT IN ('CANCELLED', 'DELETED')
        AND ${Prisma.raw(sqlYaEsVenta('o'))}
        AND ${sqlRangoHoraRealSql('o', from, to)}
      GROUP BY 1`,
    prisma.$queryRaw<Array<{ date: string; revenue: number }>>`
      SELECT TO_CHAR(${Prisma.raw(sqlHoraReal('p'))}, 'YYYY-MM-DD') as date,
             COALESCE(SUM(p.amount), 0) as revenue
      FROM "Payment" p
      WHERE p."venueId" = ANY(${venueIds})
        AND p.status = 'COMPLETED'
        AND ${sqlRangoHoraRealSql('p', previousPeriodDates.from, previousPeriodDates.to)}
        AND ${sqlPaymentIsNotReservationPrepayment('p')}
      GROUP BY 1
      ORDER BY date`,
    prisma.$queryRaw<Array<{ date: string; count: bigint }>>`
      SELECT TO_CHAR(${Prisma.raw(sqlHoraReal('o'))}, 'YYYY-MM-DD') as date,
             COUNT(*) as count
      FROM "Order" o
      WHERE o."venueId" = ANY(${venueIds})
        AND o.status NOT IN ('CANCELLED', 'DELETED')
        AND ${Prisma.raw(sqlYaEsVenta('o'))}
        AND ${sqlRangoHoraRealSql('o', previousPeriodDates.from, previousPeriodDates.to)}
      GROUP BY 1`,
  ])

  // Merge revenue and order counts by date
  const mergeTrend = (
    revenueRows: Array<{ date: string; revenue: number }>,
    orderRows: Array<{ date: string; count: bigint }>,
    periodo: { from: Date; to: Date },
  ): TrendDataPoint[] => {
    const dateMap = new Map<string, { revenue: number; orders: number }>()

    for (const row of revenueRows) {
      dateMap.set(row.date, { revenue: Number(row.revenue), orders: 0 })
    }
    for (const row of orderRows) {
      const existing = dateMap.get(row.date) || { revenue: 0, orders: 0 }
      existing.orders = Number(row.count)
      dateMap.set(row.date, existing)
    }

    // Un día sin ventas es un punto en $0: sin él la gráfica une los días vecinos (hz:0fa69c17:D11).
    if (dateMap.size > 0) {
      // Las cubetas son días UTC, así que sólo se rellena hasta el «hoy» local de las sucursales: de tarde en México
      // el día UTC ya es mañana y saldría en $0 un día que no ha empezado.
      const fin = new Date(Math.min(periodo.to.getTime(), Date.now()))
      const ultimo = venues
        .map(v => formatInTimeZone(fin, zonaValida(v.timezone), 'yyyy-MM-dd'))
        .sort()
        .reverse()[0]
      // Un periodo de más de un año («Todo») empieza en la primera venta, no en 2020.
      const masDeUnAno = periodo.to.getTime() - periodo.from.getTime() > 367 * 86_400_000
      // El primer día a medias no se rellena: lo vendido antes de la hora de inicio no entra, y no fue $0.
      const primerDiaCompleto = new Date(Math.ceil(periodo.from.getTime() / 86_400_000) * 86_400_000)
      const primero = masDeUnAno ? Array.from(dateMap.keys()).sort()[0] : primerDiaCompleto.toISOString().slice(0, 10)
      for (let dia = Date.parse(primero); dia <= Date.parse(ultimo); dia += 86_400_000) {
        const date = new Date(dia).toISOString().slice(0, 10)
        if (!dateMap.has(date)) dateMap.set(date, { revenue: 0, orders: 0 })
      }
    }

    return Array.from(dateMap.entries())
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([date, data]) => ({
        date,
        revenue: Math.round(data.revenue * 100) / 100,
        orders: data.orders,
      }))
  }

  const currentDataPoints = mergeTrend(currentRevenueByDate, currentOrdersByDate, { from, to })
  const previousDataPoints = mergeTrend(previousRevenueByDate, previousOrdersByDate, previousPeriodDates)

  // Calculate totals
  const currentTotals = currentDataPoints.reduce(
    (acc, dp) => ({
      revenue: acc.revenue + dp.revenue,
      orders: acc.orders + dp.orders,
    }),
    { revenue: 0, orders: 0 },
  )

  const previousTotals = previousDataPoints.reduce(
    (acc, dp) => ({
      revenue: acc.revenue + dp.revenue,
      orders: acc.orders + dp.orders,
    }),
    { revenue: 0, orders: 0 },
  )

  return {
    currentPeriod: {
      from,
      to,
      dataPoints: currentDataPoints,
      totals: {
        revenue: Math.round(currentTotals.revenue * 100) / 100,
        orders: currentTotals.orders,
      },
    },
    previousPeriod: {
      from: previousPeriodDates.from,
      to: previousPeriodDates.to,
      dataPoints: previousDataPoints,
      totals: {
        revenue: Math.round(previousTotals.revenue * 100) / 100,
        orders: previousTotals.orders,
      },
    },
    comparison: {
      revenueChange: calculatePercentageChange(currentTotals.revenue, previousTotals.revenue),
      ordersChange: calculatePercentageChange(currentTotals.orders, previousTotals.orders),
    },
  }
}

/**
 * Get top selling items across organization
 */
export async function getTopItems(orgId: string, filter?: DateRangeFilter, limitPedido: number = 10): Promise<TopItem[]> {
  // El servidor pone el tope (Codex p2 #5): un top se lee de a lo más 100 productos (0 = vacío, como antes).
  const limit = Math.min(100, Math.max(0, Number.isFinite(limitPedido) ? Math.floor(limitPedido) : 10))
  // First verify organization exists
  const organization = await prisma.organization.findUnique({
    where: { id: orgId },
    select: { id: true },
  })

  if (!organization) {
    throw new NotFoundError(`Organization with ID ${orgId} not found`)
  }

  const { from, to } = calculateDateRange(filter)

  // Get all venue IDs
  const venues = await prisma.venue.findMany({
    where: { organizationId: orgId },
    select: { id: true },
  })
  const venueIds = venues.map(v => v.id)
  const orderScope = { venueId: { in: venueIds } }
  const ordersInPeriod = dondeHoraRealEntre({ ...orderScope, ...ORDENES_QUE_CUENTAN }, from, to)

  // Get order items with product info grouped by product
  const orderItems = await prisma.orderItem.groupBy({
    by: ['productId'],
    where: {
      order: ordersInPeriod,
    },
    _sum: {
      quantity: true,
      total: true,
    },
    orderBy: {
      _sum: {
        quantity: 'desc',
      },
    },
    take: limit,
  })

  // Get product details for top items (filter out null productIds from deleted products)
  const productIds = orderItems.map(item => item.productId).filter((id): id is string => id !== null)
  // 🔴 Encargo 04edc5 (founder «C»): lo regalado no es ingreso. La cortesía de Mostrador/«Cobrar» deja el renglón a precio lleno
  // y la de Mesas en $0; el ingreso se suma sin cortesías para que las dos den lo mismo. Las piezas sí cuentan (se entregaron).
  // Sólo los productos del top (a lo más `limit`).
  // El renglón libre («Otro importe», sin producto) también se regala: su grupo (`productId` nulo) va igual (Codex p2 #1).
  const conLibres = orderItems.some(item => item.productId === null)
  const ingresos =
    productIds.length || conLibres
      ? await prisma.orderItem.groupBy({
          by: ['productId'],
          where: {
            OR: [...(productIds.length ? [{ productId: { in: productIds } }] : []), ...(conLibres ? [{ productId: null }] : [])],
            isCortesia: false,
            order: ordersInPeriod,
          },
          _sum: { total: true },
        })
      : []
  const ingresoPorProducto = new Map(ingresos.map(i => [i.productId, i._sum?.total?.toNumber() ?? 0]))
  const products = await prisma.product.findMany({
    where: { id: { in: productIds } },
    select: {
      id: true,
      name: true,
      category: {
        select: {
          name: true,
        },
      },
    },
  })

  const productMap = new Map(products.map(p => [p.id, p]))

  return orderItems.map((item, index) => {
    const product = item.productId ? productMap.get(item.productId) : null
    const quantitySold = item._sum?.quantity || 0
    const totalRevenue = ingresoPorProducto.get(item.productId) ?? 0

    return {
      productId: item.productId || 'deleted',
      productName: product?.name || 'Deleted Product',
      categoryName: product?.category?.name || 'Uncategorized',
      quantitySold,
      totalRevenue: Math.round(totalRevenue * 100) / 100,
      averagePrice: quantitySold > 0 ? Math.round((totalRevenue / quantitySold) * 100) / 100 : 0,
      rank: index + 1,
    }
  })
}

/**
 * Get venue benchmarks comparing venues against organization averages
 */
export async function getVenueBenchmarks(orgId: string, filter?: DateRangeFilter): Promise<VenueBenchmarksResponse> {
  // First verify organization exists
  const organization = await prisma.organization.findUnique({
    where: { id: orgId },
    select: { id: true },
  })

  if (!organization) {
    throw new NotFoundError(`Organization with ID ${orgId} not found`)
  }

  const { from, to } = calculateDateRange(filter)

  // Get all venues with their metrics
  const venues = await prisma.venue.findMany({
    where: { organizationId: orgId, ...SIN_ALMACENES }, // hz:ddfcd1d0:D5: el almacén no compite en ventas
    select: {
      id: true,
      name: true,
      slug: true,
      logo: true,
      timezone: true,
    },
  })

  // Get metrics for all venues using bulk groupBy queries (avoids N+1)
  const venueIds = venues.map(v => v.id)

  const [paymentsByVenue, ordersByVenue, cobros, encargos] = await Promise.all([
    prisma.payment.groupBy({
      by: ['venueId'],
      where: dondeHoraRealEntre({ venueId: { in: venueIds }, status: TransactionStatus.COMPLETED, ...SIN_PAGADO_EN_LINEA }, from, to),
      _sum: { amount: true },
    }),
    prisma.order.groupBy({
      by: ['venueId'],
      where: dondeHoraRealEntre({ venueId: { in: venueIds }, ...ORDENES_QUE_CUENTAN }, from, to),
      _count: true,
    }),
    cobrosPorSucursal(
      dondeHoraRealEntre(
        { venueId: { in: venueIds }, status: TransactionStatus.COMPLETED, ...SOLO_COBROS, ...SIN_PAGADO_EN_LINEA },
        from,
        to,
      ),
    ),
    encargosDeSucursales(venues, from, to),
  ])

  const paymentsMap = new Map(paymentsByVenue.map(p => [p.venueId, p]))
  const ordersMap = new Map(ordersByVenue.map(o => [o.venueId, o]))
  const ajustes = new Map(encargos.map(e => [e.venueId, ajusteDeEncargos(e).importe]))

  const venueMetricsData = venues.map(venue => {
    const revenue = paymentsMap.get(venue.id)?._sum.amount?.toNumber() || 0
    const orders = ordersMap.get(venue.id)?._count || 0
    const averageTicketSize = orders > 0 ? (revenue + (ajustes.get(venue.id) ?? 0)) / orders : 0 // de ventas, no de lo cobrado

    return {
      venue,
      revenue,
      orders,
      payments: cobros.get(venue.id) ?? 0,
      averageTicketSize,
    }
  })

  // Calculate organization averages
  const totalVenues = venueMetricsData.length
  const avgRevenue = totalVenues > 0 ? venueMetricsData.reduce((sum, v) => sum + v.revenue, 0) / totalVenues : 0
  const avgOrders = totalVenues > 0 ? venueMetricsData.reduce((sum, v) => sum + v.orders, 0) / totalVenues : 0
  const avgPayments = totalVenues > 0 ? venueMetricsData.reduce((sum, v) => sum + v.payments, 0) / totalVenues : 0
  const avgTicketSize = totalVenues > 0 ? venueMetricsData.reduce((sum, v) => sum + v.averageTicketSize, 0) / totalVenues : 0

  // Sort venues for rankings
  const byRevenue = [...venueMetricsData].sort((a, b) => b.revenue - a.revenue)
  const byOrders = [...venueMetricsData].sort((a, b) => b.orders - a.orders)
  const byTicketSize = [...venueMetricsData].sort((a, b) => b.averageTicketSize - a.averageTicketSize)

  // Build venue benchmarks
  const venueBenchmarks: VenueBenchmark[] = venueMetricsData.map(data => {
    const revenueVsAverage = avgRevenue > 0 ? ((data.revenue - avgRevenue) / avgRevenue) * 100 : 0
    const ordersVsAverage = avgOrders > 0 ? ((data.orders - avgOrders) / avgOrders) * 100 : 0
    const ticketSizeVsAverage = avgTicketSize > 0 ? ((data.averageTicketSize - avgTicketSize) / avgTicketSize) * 100 : 0

    return {
      id: data.venue.id,
      name: data.venue.name,
      slug: data.venue.slug,
      logo: data.venue.logo,
      metrics: {
        revenue: Math.round(data.revenue * 100) / 100,
        orders: data.orders,
        averageTicketSize: Math.round(data.averageTicketSize * 100) / 100,
        payments: data.payments,
      },
      benchmarks: {
        revenueVsAverage: Math.round(revenueVsAverage * 100) / 100,
        ordersVsAverage: Math.round(ordersVsAverage * 100) / 100,
        ticketSizeVsAverage: Math.round(ticketSizeVsAverage * 100) / 100,
      },
      rank: {
        byRevenue: byRevenue.findIndex(v => v.venue.id === data.venue.id) + 1,
        byOrders: byOrders.findIndex(v => v.venue.id === data.venue.id) + 1,
        byTicketSize: byTicketSize.findIndex(v => v.venue.id === data.venue.id) + 1,
      },
    }
  })

  return {
    averages: {
      revenue: Math.round(avgRevenue * 100) / 100,
      orders: Math.round(avgOrders * 100) / 100,
      averageTicketSize: Math.round(avgTicketSize * 100) / 100,
      payments: Math.round(avgPayments * 100) / 100,
    },
    venues: venueBenchmarks.sort((a, b) => a.rank.byRevenue - b.rank.byRevenue),
  }
}

/**
 * Get all venues for an organization with detailed metrics
 */
export async function getOrganizationVenues(orgId: string, filter?: DateRangeFilter): Promise<OrganizationVenue[]> {
  const { from, to } = calculateDateRange(filter)

  // Calculate previous period for growth comparison
  const periodDuration = to.getTime() - from.getTime()
  const previousFrom = new Date(from.getTime() - periodDuration)
  const previousTo = new Date(from.getTime() - 1)

  const venues = await prisma.venue.findMany({
    where: { organizationId: orgId },
    select: {
      id: true,
      name: true,
      slug: true,
      logo: true,
      address: true,
      city: true,
      state: true,
      status: true,
      // CEDIS (Codex r3 #5): el almacén se queda en la lista para navegar a él; el DASHBOARD lo excluye de «Tiendas Activas» y del Top 5.
      operationalRole: true,
      salesEnabled: true,
      createdAt: true,
    },
    orderBy: { name: 'asc' },
  })

  // Bulk queries for all venues (avoids 4N queries → 4 queries)
  const venueIds = venues.map(v => v.id)

  const [currentPaymentsByVenue, currentOrdersByVenue, previousPaymentsByVenue, staffByVenue, cobros] = await Promise.all([
    prisma.payment.groupBy({
      by: ['venueId'],
      where: dondeHoraRealEntre({ venueId: { in: venueIds }, status: TransactionStatus.COMPLETED, ...SIN_PAGADO_EN_LINEA }, from, to),
      _sum: { amount: true },
    }),
    prisma.order.groupBy({
      by: ['venueId'],
      where: dondeHoraRealEntre({ venueId: { in: venueIds }, ...ORDENES_QUE_CUENTAN }, from, to),
      _count: true,
    }),
    prisma.payment.groupBy({
      by: ['venueId'],
      where: dondeHoraRealEntre(
        { venueId: { in: venueIds }, status: TransactionStatus.COMPLETED, ...SIN_PAGADO_EN_LINEA },
        previousFrom,
        previousTo,
      ),
      _sum: { amount: true },
    }),
    prisma.staffVenue.groupBy({
      by: ['venueId'],
      where: { venueId: { in: venueIds }, ...FICHA_VIGENTE },
      _count: true,
    }),
    cobrosPorSucursal(
      dondeHoraRealEntre(
        { venueId: { in: venueIds }, status: TransactionStatus.COMPLETED, ...SOLO_COBROS, ...SIN_PAGADO_EN_LINEA },
        from,
        to,
      ),
    ),
  ])

  const currentPaymentsMap = new Map(currentPaymentsByVenue.map(p => [p.venueId, p]))
  const currentOrdersMap = new Map(currentOrdersByVenue.map(o => [o.venueId, o]))
  const previousPaymentsMap = new Map(previousPaymentsByVenue.map(p => [p.venueId, p]))
  const staffCountMap = new Map(staffByVenue.map(s => [s.venueId, s]))

  return venues.map(venue => {
    const currentRevenue = currentPaymentsMap.get(venue.id)?._sum.amount?.toNumber() || 0
    const previousRevenue = previousPaymentsMap.get(venue.id)?._sum.amount?.toNumber() || 0
    const growth = previousRevenue > 0 ? ((currentRevenue - previousRevenue) / previousRevenue) * 100 : currentRevenue > 0 ? 100 : 0

    return {
      id: venue.id,
      name: venue.name,
      slug: venue.slug,
      logo: venue.logo,
      address: venue.address,
      city: venue.city,
      state: venue.state,
      status: venue.status,
      operationalRole: venue.operationalRole, // campo nuevo, aditivo (CEDIS, Codex r3 #5)
      salesEnabled: venue.salesEnabled, // aditivo (hz:f32fb920:D8)
      createdAt: venue.createdAt,
      metrics: {
        revenue: currentRevenue,
        orderCount: currentOrdersMap.get(venue.id)?._count || 0,
        paymentCount: cobros.get(venue.id) ?? 0,
        staffCount: staffCountMap.get(venue.id)?._count || 0,
        growth: Math.round(growth * 100) / 100,
      },
    }
  })
}

/**
 * Get all team members across all venues in the organization
 */
export async function getOrganizationTeam(
  orgId: string,
  /** Quien mira (authContext): con él, cada sucursal dice qué botones le acepta el guardado (hz:720bed89:D4). */
  quienMira?: { userId: string; isImpersonating?: boolean },
): Promise<OrganizationTeamMember[]> {
  const staff = await prisma.staff.findMany({
    // Only CURRENT members: a user removed from the org (StaffOrganization.isActive
    // = false via removeFromOrganization) must disappear from the team list. A
    // venue-level deactivation leaves isActive=true, so those members stay visible
    // and can be reactivated. Without this filter, soft-deleted ex-collaborators
    // kept showing up in the dashboard. See Asana 1215884464715725.
    where: { organizations: { some: { organizationId: orgId, isActive: true } } },
    select: {
      id: true,
      firstName: true,
      lastName: true,
      email: true,
      phone: true,
      employeeCode: true,
      createdAt: true,
      // Su rango con sus cargos (dueña de la org, superadmin), como `rolEfectivo`. El cargo de plataforma (`_count`) no se devuelve.
      active: true,
      organizations: { where: { organizationId: orgId }, select: { role: true, isActive: true } },
      _count: { select: { venues: { where: FILA_DE_SUPERADMIN } } },
      venues: {
        // Sólo las sucursales de ESTA organización: alguien que además trabaja en otra organización no le enseña al dueño
        // dónde ni con qué puesto (Codex r1, hz:34572469:D1).
        where: { venue: { organizationId: orgId } },
        select: {
          id: true,
          venueId: true,
          role: true,
          active: true,
          venue: {
            select: {
              name: true,
              slug: true,
            },
          },
        },
      },
    },
    orderBy: { createdAt: 'desc' },
  })

  // Lo de quien mira se resuelve UNA vez por sucursal, nunca por persona: consultas fijas (ver `rolesParaCambiarAlEquipo`).
  const venueIds = [...new Set(staff.flatMap(m => m.venues.map(v => v.venueId)))]
  const [rolesDeQuienMira, administradores] = quienMira
    ? await Promise.all([
        rolesParaCambiarAlEquipo(quienMira, orgId, venueIds),
        prisma.staffVenue.groupBy({
          by: ['venueId'],
          where: { venueId: { in: venueIds }, role: { in: PUESTOS_DE_ADMINISTRADOR }, active: true },
          _count: true,
        }),
      ])
    : [null, []]
  const administradoresPorSucursal = new Map(administradores.map(a => [a.venueId, a._count as number]))

  // Quien mira es superadmin si alguna sucursal lo resolvió así (`esSuperadminReal`): sólo a él se le revela el cargo de plataforma.
  const quienMiraEsSuperadmin = !!rolesDeQuienMira && [...rolesDeQuienMira.values()].includes(StaffRole.SUPERADMIN)

  return staff.map(member => {
    const duenoDeLaOrg = esDuenoProtegido(member.organizations?.[0])
    // Cualquier ficha SUPERADMIN activa, aunque la cuenta esté dada de baja: es lo que revisa la escritura final del PATCH
    // (`venues: { none: FILA_DE_SUPERADMIN }`), que si no contestaba 409 a un «Desactivar» que el GET anunciaba (Codex d4-r1 #1).
    const esSuperadmin = (member._count?.venues ?? 0) > 0
    return {
      id: member.id,
      firstName: member.firstName,
      lastName: member.lastName,
      email: member.email,
      phone: member.phone,
      employeeCode: member.employeeCode,
      createdAt: member.createdAt,
      orgRole: member.organizations?.[0]?.role,
      accountActive: member.active,
      venues: member.venues.map(v => ({
        venueId: v.venueId,
        venueName: v.venue.name,
        venueSlug: v.venue.slug,
        role: v.role,
        staffVenueId: v.id,
        active: v.active,
        ...(rolesDeQuienMira &&
          accionesSobreMiembro({
            quienPide: rolesDeQuienMira.get(v.venueId) ?? null,
            // A quien no es superadmin el cargo de plataforma se le enseña como DUEÑO, igual que el rango del panel (Codex d4-r1 #4),
            // salvo que la ficha misma diga SUPERADMIN: ahí ya se ve y esconderlo sólo enseñaría un selector que el guardado rechaza.
            rolDelMiembro: rangoParaMostrar(
              rangoSegunSusCargos(v.role, { esDuenaDeLaOrganizacion: duenoDeLaOrg, esSuperadmin }),
              quienMiraEsSuperadmin || v.role === StaffRole.SUPERADMIN,
            ),
            rolLocal: v.role,
            activo: v.active,
            duenoDeLaOrg,
            otrosAdministradoresActivos:
              (administradoresPorSucursal.get(v.venueId) ?? 0) - (v.active && PUESTOS_DE_ADMINISTRADOR.includes(v.role) ? 1 : 0),
          })),
      })),
    }
  })
}

/**
 * Update organization details
 */
export async function updateOrganization(
  orgId: string,
  entrada: {
    name?: string
    email?: string
    phone?: string
    taxId?: string | null
    billingEmail?: string | null
    billingAddress?: Prisma.InputJsonValue | Prisma.NullableJsonNullValueInput | null
  },
  performedBy?: string,
) {
  // 🔴 Ronda 3 (Codex): sólo los escalares de la lista blanca, también aquí — así ningún llamador puede volver a mandar
  // escrituras anidadas (`attendanceConfig.delete`, `venues.deleteMany`…) a `prisma.organization.update`.
  const data = Object.fromEntries(
    Object.entries(entrada ?? {}).filter(([campo]) => CAMPOS_EDITABLES_DE_ORGANIZACION.includes(campo)),
  ) as typeof entrada

  const organization = await prisma.organization.findUnique({
    where: { id: orgId },
  })

  if (!organization) {
    throw new NotFoundError(`Organization with ID ${orgId} not found`)
  }

  const updated = await prisma.organization.update({
    where: { id: orgId },
    // Una columna JSON no acepta `null` crudo: vaciarla es `Prisma.DbNull`.
    data: data.billingAddress === null ? { ...data, billingAddress: Prisma.DbNull } : (data as Prisma.OrganizationUpdateInput),
  })

  // Quién, la org en su columna (la bitácora de la org filtra por ella) y sólo lo que cambió. Sin cambios, sin asiento.
  const changes: Record<string, { from: any; to: any }> = {}
  for (const [campo, to] of Object.entries(data)) {
    const from = (organization as Record<string, any>)[campo] ?? null
    if (JSON.stringify(from) !== JSON.stringify(to)) changes[campo] = { from, to }
  }
  if (Object.keys(changes).length > 0) {
    void logAction({
      staffId: performedBy ?? null,
      organizationId: orgId,
      action: 'ORGANIZATION_UPDATED',
      entity: 'Organization',
      entityId: orgId,
      data: { changes },
    })
  }

  return updated
}

/**
 * Get organization statistics summary (lightweight version for header/nav)
 */
export async function getOrganizationStats(orgId: string) {
  const [venueCount, staffCount, organization] = await Promise.all([
    prisma.venue.count({ where: { organizationId: orgId } }),
    contarPersonal(orgId),
    prisma.organization.findUnique({
      where: { id: orgId },
      select: { id: true, name: true },
    }),
  ])

  if (!organization) {
    throw new NotFoundError(`Organization with ID ${orgId} not found`)
  }

  return {
    id: organization.id,
    name: organization.name,
    venueCount,
    staffCount,
  }
}
