import logger from '@/config/logger'
import { taparLoEscrito } from '@/observability/contactosTapados'
import prisma from '@/utils/prismaClient'
import { Prisma, VenueStatus } from '@prisma/client'
import { PRODUCTION_VENUE_STATUSES, OPERATIONAL_VENUE_STATUSES, DEMO_VENUE_STATUSES } from '@/lib/venueStatus.constants'
import { logAction } from './activity-log.service'
import AppError, { ConflictError, NotFoundError } from '@/errors/AppError'
import { exigirSinObligacionViva } from '@/services/stripe.service'
import { PAID_PLAN_TIER_CODES } from '@/services/access/basePlan.service'
import { exigirQueSePuedaConceder } from '@/services/access/concederPlan'
import { utcTs } from '@/utils/sqlDates'
import { terminarAltaPorPlanRegalado } from '@/services/onboarding/terminarAltaCobrada'
import {
  cobroEnCursoSiVencio,
  exigirSinObligacionLocal,
  TIMEOUT_CON_ESPERA_DEL_CANDADO_MS,
  tomarCandadosDelPlan,
} from '@/services/planesLibres/planQueManda'
import { recalcularTrasElClasico } from '@/services/superadmin/subscription.service'
import { PLANES_LIBRES_LISTOS } from '@/services/billing/planesLibresListos'
import { conciliarSinFrenar } from '@/services/billing/cobroDeSucursalSuspendida'
import { getContext } from '@/observability/executionContext'

// ===== PRODUCTION VENUE FILTER =====
// Excludes demo/trial venues (LIVE_DEMO, TRIAL) from analytics to prevent skewed metrics
// Uses status as single source of truth (not isOnboardingDemo boolean)
const PRODUCTION_VENUE_FILTER = {
  status: { in: PRODUCTION_VENUE_STATUSES, notIn: DEMO_VENUE_STATUSES },
}

export interface SuperadminDashboardData {
  kpis: {
    totalRevenue: number
    monthlyRecurringRevenue: number
    totalVenues: number
    activeVenues: number
    totalUsers: number
    averageRevenuePerUser: number
    churnRate: number
    growthRate: number
    systemUptime: number
    // Platform earnings
    totalCommissionRevenue: number
    subscriptionRevenue: number
    featureRevenue: number
  }
  revenueMetrics: {
    totalPlatformRevenue: number // Total money Avoqado actually earns
    totalCommissionRevenue: number // Fees from transactions
    subscriptionRevenue: number // Monthly subscription fees from venues
    featureRevenue: number // Premium feature fees
    invoicedRevenue: number // Formally billed revenue
    settledRevenue: number // Actually received revenue
    transactionCount: number
    newVenues: number
    churnedVenues: number
  }
  recentActivity: Array<{
    id: string
    type: string
    description: string
    venueName?: string
    amount?: number
    timestamp: string
  }>
  alerts: Array<{
    id: string
    type: 'error' | 'warning' | 'info'
    title: string
    message: string
    isRead: boolean
  }>
  topVenues: Array<{
    name: string
    revenue: number
    commission: number
    growth: number
  }>
}

export interface PlatformFeature {
  id: string
  code: string
  name: string
  description: string
  category: string
  status: string
  pricingModel: string
  basePrice?: number
  usagePrice?: number
  usageUnit?: string
  isCore: boolean
  createdAt: string
  updatedAt: string
}

export interface SuperadminVenue {
  id: string
  name: string
  slug: string
  status: VenueStatus // Use enum type
  subscriptionPlan: string
  monthlyRevenue: number
  commissionRate: number
  totalTransactions: number
  totalRevenue: number
  organizationId: string
  organization: {
    id: string
    name: string
    email: string
    phone?: string
  }
  owner: {
    id: string
    firstName: string
    lastName: string
    email: string
    phone?: string
  }
  features: string[]
  analytics: {
    monthlyTransactions: number
    monthlyRevenue: number
    averageOrderValue: number
    activeUsers: number
    lastActivityAt: string
  }
  billing: {
    nextBillingDate: string
    monthlySubscriptionFee: number
    additionalFeaturesCost: number
    totalMonthlyBill: number
    paymentStatus: string
  }
  kycStatus?: string | null
  statusChangedAt?: string | null
  suspensionReason?: string | null
  approvedAt?: string
  approvedBy?: string
  createdAt: string
  updatedAt: string
  /**
   * Flags de completitud del setup del venue. Permiten al UI mostrar de un
   * vistazo qué tiene configurado y qué falta. **Aditivo** — campo opcional;
   * los consumidores legacy lo ignoran sin romperse.
   */
  completeness?: {
    hasOwner: boolean
    hasTerminal: boolean
    hasMerchantAccount: boolean
    hasKycDocs: boolean
    hasPricing: boolean
    kycVerified: boolean
  }
}

/**
 * Get comprehensive dashboard data for superadmin overview
 */
export async function getSuperadminDashboardData(): Promise<SuperadminDashboardData> {
  try {
    // Get venue statistics (exclude demo venues)
    const [totalVenues, activeVenues, totalUsers] = await Promise.all([
      prisma.venue.count({ where: PRODUCTION_VENUE_FILTER }),
      prisma.venue.count({
        where: {
          ...PRODUCTION_VENUE_FILTER,
          status: { in: OPERATIONAL_VENUE_STATUSES },
        },
      }),
      prisma.staff.count(),
    ])

    // Aggregate revenue — exclude CASH (we earn nothing from cash transactions)
    const paymentAgg = await prisma.payment.aggregate({
      where: {
        createdAt: {
          gte: new Date(new Date().getFullYear(), new Date().getMonth(), 1),
        },
        status: 'COMPLETED',
        method: { not: 'CASH' },
        order: {
          venue: PRODUCTION_VENUE_FILTER,
        },
      },
      _sum: { amount: true, feeAmount: true },
      _count: true,
    })

    const totalRevenue = paymentAgg._sum.amount?.toNumber() || 0
    const monthlyRecurringRevenue = totalRevenue
    const transactionCount = paymentAgg._count
    const _averageRevenuePerUser = totalUsers > 0 ? totalRevenue / totalUsers : 0

    // Use actual fee amounts collected
    const _totalCommissionRevenue = paymentAgg._sum.feeAmount?.toNumber() || 0

    // Calculate actual subscription revenue from venue monthly fees
    const _subscriptionRevenue = await calculateSubscriptionRevenue(
      new Date(new Date().getFullYear(), new Date().getMonth(), 1),
      new Date(),
    )

    // Calculate actual feature revenue from premium features
    const _featureRevenue = await calculateFeatureRevenue(new Date(new Date().getFullYear(), new Date().getMonth(), 1), new Date())

    // Get recent venue registrations for growth metrics (exclude demo venues)
    const recentVenues = await prisma.venue.findMany({
      where: {
        createdAt: {
          gte: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000), // Last 30 days
        },
        ...PRODUCTION_VENUE_FILTER,
      },
    })

    const newVenues = recentVenues.length
    const churnRate = 2.3 // Mock value - would need more complex calculation
    const growthRate = 12.8 // Mock value - would calculate based on historical data
    const systemUptime = 99.97 // Would integrate with monitoring system

    // Generate recent activity (simplified)
    const recentActivity = await generateRecentActivity()

    // Generate alerts (simplified)
    const alerts = await generateSystemAlerts()

    // Get top performing venues
    const topVenues = await getTopPerformingVenues()

    // Calculate actual platform revenue (what we earn)
    const platformRevenueMetrics = await calculatePlatformRevenue(new Date(new Date().getFullYear(), new Date().getMonth(), 1), new Date())

    return {
      kpis: {
        totalRevenue,
        monthlyRecurringRevenue,
        totalVenues,
        activeVenues,
        totalUsers,
        averageRevenuePerUser: totalUsers > 0 ? platformRevenueMetrics.totalPlatformRevenue / totalUsers : 0,
        churnRate,
        growthRate,
        systemUptime,
        // Add platform revenue to KPIs
        totalCommissionRevenue: platformRevenueMetrics.actualCommissionRevenue,
        subscriptionRevenue: platformRevenueMetrics.subscriptionRevenue,
        featureRevenue: platformRevenueMetrics.featureRevenue,
      },
      revenueMetrics: {
        totalPlatformRevenue: platformRevenueMetrics.totalPlatformRevenue,
        totalCommissionRevenue: platformRevenueMetrics.actualCommissionRevenue,
        subscriptionRevenue: platformRevenueMetrics.subscriptionRevenue,
        featureRevenue: platformRevenueMetrics.featureRevenue,
        invoicedRevenue: platformRevenueMetrics.invoicedRevenue,
        settledRevenue: platformRevenueMetrics.settledRevenue,
        transactionCount,
        newVenues,
        churnedVenues: 0, // Would calculate based on cancellations
      },
      recentActivity,
      alerts,
      topVenues,
    }
  } catch (error) {
    logger.error('Error getting superadmin dashboard data:', error)
    throw new Error('Failed to fetch dashboard data')
  }
}

/**
 * Get all venues with detailed information for superadmin management
 * @param includeDemos - Whether to include demo venues (default: false)
 */
export async function getAllVenuesForSuperadmin(includeDemos = false): Promise<SuperadminVenue[]> {
  try {
    const monthStart = new Date(new Date().getFullYear(), new Date().getMonth(), 1)

    // Fetch venues sin cargar todas las órdenes/pagos en memoria.
    // El staff include trae OWNER + ADMIN (un staff con OWNER es el dueño
    // legal del venue; legacy data tiene el dueño como ADMIN, así que
    // mantenemos ambos en la query y priorizamos OWNER al elegir).
    const venues = await prisma.venue.findMany({
      where: includeDemos ? undefined : PRODUCTION_VENUE_FILTER,
      omit: { idDocumentUrl: false, taxDocumentUrl: false }, // sólo para hasKycDocs (hz:9ec1f8a5:D2)
      include: {
        organization: {
          select: { id: true, name: true, email: true, phone: true },
        },
        staff: {
          where: { role: { in: ['OWNER', 'ADMIN'] } },
          include: {
            staff: {
              select: { id: true, firstName: true, lastName: true, email: true, phone: true },
            },
          },
          take: 5,
        },
      },
    })

    const venueIds = venues.map(v => v.id)

    // Aggregate revenue and transaction counts at the database level (avoids loading 100K+ rows)
    const revenueByVenue = await prisma.payment.groupBy({
      by: ['venueId'],
      where: {
        venueId: { in: venueIds },
        status: 'COMPLETED',
        createdAt: { gte: monthStart },
      },
      _sum: { amount: true },
      _count: true,
    })

    // Setup-completeness queries — paralelas, una sola request al motor por flag.
    const [terminalCounts, paymentConfigs, pricingStructures] = await Promise.all([
      prisma.terminal.groupBy({
        by: ['venueId'],
        where: { venueId: { in: venueIds } },
        _count: { _all: true },
      }),
      prisma.venuePaymentConfig.findMany({
        where: { venueId: { in: venueIds } },
        select: { venueId: true, primaryAccountId: true },
      }),
      prisma.venuePricingStructure.groupBy({
        by: ['venueId'],
        where: { venueId: { in: venueIds } },
        _count: { _all: true },
      }),
    ])

    const revenueMap = new Map(revenueByVenue.map(r => [r.venueId, r._sum.amount?.toNumber() || 0]))
    const ordersMap = new Map(revenueByVenue.map(r => [r.venueId, r._count]))
    const terminalCountMap = new Map(terminalCounts.map(t => [t.venueId, t._count._all]))
    const paymentConfigMap = new Map(paymentConfigs.map(p => [p.venueId, !!p.primaryAccountId]))
    const pricingCountMap = new Map(pricingStructures.map(p => [p.venueId, p._count._all]))

    return venues.map(venue => {
      const monthlyRevenue = revenueMap.get(venue.id) || 0
      const totalTransactions = ordersMap.get(venue.id) || 0
      const averageOrderValue = totalTransactions > 0 ? monthlyRevenue / totalTransactions : 0

      // Owner = primer staff con rol OWNER. Si no hay, primer ADMIN (legacy data).
      const ownerStaff = venue.staff.find(s => s.role === 'OWNER') ?? venue.staff.find(s => s.role === 'ADMIN')
      const owner = ownerStaff?.staff
        ? {
            id: ownerStaff.staff.id,
            firstName: ownerStaff.staff.firstName,
            lastName: ownerStaff.staff.lastName,
            email: ownerStaff.staff.email,
            phone: ownerStaff.staff.phone,
          }
        : { id: '', firstName: 'Unknown', lastName: 'Owner', email: 'unknown@email.com' }

      // KYC docs: el venue tiene al menos UN documento subido — chequeamos el INE
      // como proxy (es el primer doc del flujo Blumon). No requiere los 4-6
      // todos completos para que el flag sea true; es indicador de "está en
      // proceso", no de "está terminado". `kycVerified` separa eso último.
      const hasKycDocs = !!venue.idDocumentUrl || !!venue.taxDocumentUrl

      return {
        id: venue.id,
        name: venue.name,
        slug: venue.slug || venue.name.toLowerCase().replace(/\s+/g, '-'),
        status: venue.status,
        subscriptionPlan: 'PROFESSIONAL',
        monthlyRevenue,
        commissionRate: 15,
        totalTransactions,
        totalRevenue: monthlyRevenue,
        organizationId: venue.organizationId,
        organization: {
          id: venue.organization.id,
          name: venue.organization.name,
          email: venue.organization.email,
          phone: venue.organization.phone,
        },
        owner: owner ? { ...owner, phone: owner.phone ?? undefined } : owner,
        features: [],
        analytics: {
          monthlyTransactions: totalTransactions,
          monthlyRevenue,
          averageOrderValue,
          activeUsers: venue.staff.length,
          lastActivityAt: new Date().toISOString(),
        },
        billing: {
          nextBillingDate: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
          monthlySubscriptionFee: 299,
          additionalFeaturesCost: 0,
          totalMonthlyBill: 299,
          paymentStatus: 'PAID',
        },
        kycStatus: venue.kycStatus || null,
        statusChangedAt: venue.statusChangedAt?.toISOString() || null,
        suspensionReason: venue.suspensionReason || null,
        createdAt: venue.createdAt.toISOString(),
        updatedAt: venue.updatedAt.toISOString(),
        completeness: {
          hasOwner: !!ownerStaff,
          hasTerminal: (terminalCountMap.get(venue.id) ?? 0) > 0,
          hasMerchantAccount: paymentConfigMap.get(venue.id) === true,
          hasKycDocs,
          hasPricing: (pricingCountMap.get(venue.id) ?? 0) > 0,
          kycVerified: venue.kycStatus === 'VERIFIED',
        },
      }
    })
  } catch (error) {
    logger.error('Error getting venues for superadmin:', error)
    throw new Error('Failed to fetch venues data')
  }
}

/**
 * Get all platform features for management
 */
export async function getAllPlatformFeatures(): Promise<PlatformFeature[]> {
  try {
    const features = await prisma.feature.findMany({
      where: { active: true },
      orderBy: { name: 'asc' },
    })

    return features.map(feature => ({
      id: feature.id,
      code: feature.code,
      name: feature.name,
      description: feature.description || '',
      category: feature.category,
      status: feature.active ? 'ACTIVE' : 'INACTIVE',
      pricingModel: 'FIXED', // Default since Feature doesn't have this field yet
      basePrice: Number(feature.monthlyPrice) || 0,
      isCore: false, // Default since Feature doesn't have this field yet
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }))
  } catch (error) {
    logger.error('Error getting platform features from database:', error)
    throw new Error('Failed to fetch platform features')
  }
}

/**
 * Encargo 1569b9: escribe el estado nuevo del negocio SÓLO si sigue en el que se leyó.
 *
 * En el banco un doble clic en «Cambiar Estado» mandó dos peticiones: las dos leyeron «Activo», las dos escribieron y la
 * bitácora quedó con dos asientos de un solo cambio. Con el candado, la segunda ya no encuentra el negocio así:
 * - si quedó como pedía (estado y motivo), contesta 'ya-estaba' y quien llama no escribe asiento (el cambio ya lo registró la otra);
 * - si quedó en OTRO estado o con otro motivo, 409 con un texto que se puede enseñar: el suyo no se guardó (igual que
 *   `guardarEstadoSiNoCambio`, el camino del dueño).
 */
async function escribirEstadoSiSigueIgual(
  venueId: string,
  estadoLeido: VenueStatus,
  estadoNuevo: VenueStatus,
  data: Prisma.VenueUpdateManyMutationInput,
): Promise<'cambiado' | 'ya-estaba'> {
  const { count } = await prisma.venue.updateMany({ where: { id: venueId, status: estadoLeido }, data })
  if (count === 1) return 'cambiado'
  const ahora = await prisma.venue.findUnique({ where: { id: venueId }, select: { status: true, suspensionReason: true } })
  const mismoMotivo = data.suspensionReason === undefined || ahora?.suspensionReason === data.suspensionReason
  if (ahora?.status === estadoNuevo && mismoMotivo) return 'ya-estaba'
  throw new ConflictError('El estado del negocio cambió mientras lo editabas. Recarga la página y vuelve a intentarlo.')
}

/**
 * Approve a venue for platform access (Superadmin action)
 * Transitions venue from PENDING_ACTIVATION to ACTIVE
 */
export async function approveVenue(venueId: string, approvedBy: string, reason?: string): Promise<void> {
  try {
    const venue = await prisma.venue.findUnique({
      where: { id: venueId },
      select: { status: true, name: true },
    })

    if (!venue) {
      throw new Error('Venue not found')
    }

    // Can only approve from PENDING_ACTIVATION status
    if (venue.status !== VenueStatus.PENDING_ACTIVATION) {
      throw new Error(`Cannot approve venue in ${venue.status} status. Expected PENDING_ACTIVATION.`)
    }

    const escrito = await escribirEstadoSiSigueIgual(venueId, venue.status, VenueStatus.ACTIVE, {
      status: VenueStatus.ACTIVE,
      statusChangedAt: new Date(),
      statusChangedBy: approvedBy,
      active: true, // Keep backwards compatible
      updatedAt: new Date(),
    })
    if (escrito === 'ya-estaba') return

    logger.info(`Venue ${venue.name} (${venueId}) approved by ${approvedBy}`)

    logAction({
      staffId: approvedBy,
      venueId,
      action: 'VENUE_APPROVED',
      entity: 'Venue',
      entityId: venueId,
      data: { previousStatus: venue.status, newStatus: VenueStatus.ACTIVE, ...(reason ? { reason } : {}) },
    })
  } catch (error) {
    logger.error('Error approving venue:', error)
    throw error instanceof Error ? error : new Error('Failed to approve venue')
  }
}

/**
 * Suspend a venue by Superadmin (ADMIN_SUSPENDED status)
 * Use this for non-payment, policy violations, or administrative actions
 */
export async function suspendVenueByAdmin(venueId: string, reason: string, suspendedBy: string): Promise<void> {
  try {
    const venue = await prisma.venue.findUnique({
      where: { id: venueId },
      select: { status: true, name: true },
    })

    if (!venue) {
      throw new Error('Venue not found')
    }

    // Can only suspend from ACTIVE status
    if (venue.status !== VenueStatus.ACTIVE) {
      throw new Error(`Cannot suspend venue in ${venue.status} status. Expected ACTIVE.`)
    }

    const escrito = await escribirEstadoSiSigueIgual(venueId, venue.status, VenueStatus.ADMIN_SUSPENDED, {
      status: VenueStatus.ADMIN_SUSPENDED,
      statusChangedAt: new Date(),
      statusChangedBy: suspendedBy,
      suspensionReason: reason,
      active: false, // Keep backwards compatible
      updatedAt: new Date(),
    })
    if (escrito === 'ya-estaba') return

    void conciliarSinFrenar(venueId) // hz:627e2d60:D8: detiene la renovación del plan
    logger.info(`Venue ${venue.name} (${venueId}) suspended by admin ${suspendedBy}. Reason: ${taparLoEscrito(reason)}`)

    logAction({
      staffId: suspendedBy,
      venueId,
      action: 'VENUE_SUSPENDED',
      entity: 'Venue',
      entityId: venueId,
      data: { previousStatus: venue.status, newStatus: VenueStatus.ADMIN_SUSPENDED, reason },
    })
  } catch (error) {
    logger.error('Error suspending venue:', error)
    throw error instanceof Error ? error : new Error('Failed to suspend venue')
  }
}

/**
 * Reactivate a suspended venue (Superadmin action)
 * Transitions venue from SUSPENDED or ADMIN_SUSPENDED back to ACTIVE
 */
export async function reactivateVenueByAdmin(venueId: string, reactivatedBy: string): Promise<void> {
  try {
    const venue = await prisma.venue.findUnique({
      where: { id: venueId },
      select: { status: true, name: true },
    })

    if (!venue) {
      throw new Error('Venue not found')
    }

    // Can only reactivate from SUSPENDED or ADMIN_SUSPENDED
    if (venue.status !== VenueStatus.SUSPENDED && venue.status !== VenueStatus.ADMIN_SUSPENDED) {
      throw new Error(`Cannot reactivate venue in ${venue.status} status. Expected SUSPENDED or ADMIN_SUSPENDED.`)
    }

    const escrito = await escribirEstadoSiSigueIgual(venueId, venue.status, VenueStatus.ACTIVE, {
      status: VenueStatus.ACTIVE,
      statusChangedAt: new Date(),
      statusChangedBy: reactivatedBy,
      suspensionReason: null, // Clear suspension reason
      active: true, // Keep backwards compatible
      updatedAt: new Date(),
    })
    if (escrito === 'ya-estaba') return

    void conciliarSinFrenar(venueId) // hz:627e2d60:D8: regresa la renovación del plan
    logger.info(`Venue ${venue.name} (${venueId}) reactivated by ${reactivatedBy}`)

    logAction({
      staffId: reactivatedBy,
      venueId,
      action: 'VENUE_REACTIVATED',
      entity: 'Venue',
      entityId: venueId,
      data: { previousStatus: venue.status, newStatus: VenueStatus.ACTIVE },
    })
  } catch (error) {
    logger.error('Error reactivating venue:', error)
    throw error instanceof Error ? error : new Error('Failed to reactivate venue')
  }
}

/**
 * Change venue status (Superadmin action)
 * Validates allowed transitions and performs the update
 */
const VALID_TRANSITIONS: Record<string, string[]> = {
  [VenueStatus.ONBOARDING]: ['PENDING_ACTIVATION', 'ACTIVE', 'TRIAL'],
  [VenueStatus.TRIAL]: ['ACTIVE', 'SUSPENDED', 'CLOSED'],
  [VenueStatus.PENDING_ACTIVATION]: ['ACTIVE'],
  [VenueStatus.ACTIVE]: ['SUSPENDED', 'ADMIN_SUSPENDED', 'CLOSED'],
  [VenueStatus.SUSPENDED]: ['ACTIVE'],
  [VenueStatus.ADMIN_SUSPENDED]: ['ACTIVE'],
  [VenueStatus.CLOSED]: ['ACTIVE'],
}

export function getValidTransitions(currentStatus: string): string[] {
  return VALID_TRANSITIONS[currentStatus] || []
}

export async function changeVenueStatus(
  venueId: string,
  newStatus: VenueStatus,
  reason: string | undefined,
  changedBy: string,
): Promise<void> {
  try {
    const venue = await prisma.venue.findUnique({
      where: { id: venueId },
      select: { status: true, name: true },
    })

    if (!venue) {
      throw new Error('Venue not found')
    }

    const allowed = getValidTransitions(venue.status)
    if (!allowed.includes(newStatus)) {
      throw new Error(`Cannot transition from ${venue.status} to ${newStatus}. Allowed: ${allowed.join(', ') || 'none'}`)
    }

    const isActivating = newStatus === VenueStatus.ACTIVE
    const isSuspending = newStatus === VenueStatus.SUSPENDED || newStatus === VenueStatus.ADMIN_SUSPENDED
    const isClosing = newStatus === VenueStatus.CLOSED

    const escrito = await escribirEstadoSiSigueIgual(venueId, venue.status, newStatus, {
      status: newStatus,
      statusChangedAt: new Date(),
      statusChangedBy: changedBy,
      ...(isActivating && { suspensionReason: null, active: true }),
      ...(isSuspending && { suspensionReason: reason || 'Suspendido por administrador', active: false }),
      ...(isClosing && { suspensionReason: reason || 'Cerrado por administrador', active: false }),
      updatedAt: new Date(),
    })
    if (escrito === 'ya-estaba') return

    void conciliarSinFrenar(venueId) // hz:627e2d60:D8: la renovación del plan sigue al estado
    logger.info(`Venue ${venue.name} (${venueId}) status changed from ${venue.status} to ${newStatus} by ${changedBy}`, {
      reason: taparLoEscrito(reason),
    })

    // Encargo 1569b9: la bitácora del negocio no veía este cambio (sólo el log). Misma acción que el panel nuevo
    // (`venueAdministration.service.ts`), con los campos que el DASHBOARD ya dice en palabras (los del camino del dueño).
    void logAction({
      staffId: changedBy,
      venueId,
      action: 'SUPERADMIN_VENUE_STATUS_UPDATED',
      entity: 'Venue',
      entityId: venueId,
      data: { previousStatus: venue.status, newStatus, ...(reason ? { reason } : {}) },
    })
  } catch (error) {
    logger.error('Error changing venue status:', error)
    throw error instanceof Error ? error : new Error('Failed to change venue status')
  }
}

/**
 * Get venues by status (for superadmin dashboard)
 */
export async function getVenuesByStatus(status?: VenueStatus): Promise<{ status: VenueStatus; count: number }[]> {
  try {
    if (status) {
      const count = await prisma.venue.count({
        where: { status },
      })
      return [{ status, count }]
    }

    // Get counts for all statuses in a single query
    const grouped = await prisma.venue.groupBy({
      by: ['status'],
      _count: true,
    })

    return grouped.filter(g => g._count > 0).map(g => ({ status: g.status, count: g._count }))
  } catch (error) {
    logger.error('Error getting venues by status:', error)
    throw new Error('Failed to get venues by status')
  }
}

/**
 * @deprecated Use suspendVenueByAdmin instead
 * Legacy function for backwards compatibility
 */
export async function suspendVenue(venueId: string, reason: string, suspendedBy: string): Promise<void> {
  // Encargo 1569b9: antes iba a nombre de 'system' y la bitácora perdía quién lo hizo.
  return suspendVenueByAdmin(venueId, reason, suspendedBy)
}

/**
 * Enable a feature for a venue
 */
export async function enableFeatureForVenue(venueId: string, featureCode: string, actorId?: string): Promise<void> {
  try {
    // Ensure venue exists
    const venue = await prisma.venue.findUnique({ where: { id: venueId } })
    if (!venue) {
      throw new Error('Venue not found')
    }

    // Find feature by code
    const feature = await prisma.feature.findUnique({ where: { code: featureCode } })
    if (!feature) {
      throw new Error('Feature not found')
    }

    // 🔴 Codex C2: un PLAN no se enciende con un upsert ciego (podía reactivar uno que la entrega retiró o dejar dos
    // planes): va por la cortesía, que revisa Stripe y el otro tier bajo el candado del negocio.
    if (feature.code === 'PLAN_PRO' || feature.code === 'PLAN_PREMIUM') {
      await assignCompPlan(venueId, feature.code === 'PLAN_PREMIUM' ? 'PREMIUM' : 'PRO', actorId)
      logAction({
        staffId: actorId ?? null,
        venueId,
        action: 'FEATURE_ENABLED_BY_ADMIN',
        entity: 'VenueFeature',
        entityId: venueId,
        data: { featureCode: feature.code },
      })
      return
    }

    // Upsert venue-feature association and activate it
    const venueFeature = await prisma.venueFeature.upsert({
      where: { venueId_featureId: { venueId, featureId: feature.id } },
      create: {
        venueId,
        featureId: feature.id,
        active: true,
        monthlyPrice: feature.monthlyPrice,
        startDate: new Date(),
      },
      update: {
        active: true,
        endDate: null,
        // D4 + D6 (5-nov-2026): con la regla única una gracia de cobranza VENCIDA niega el acceso aunque la fila esté
        // activa; activar a mano tiene que seguir dando acceso, como antes.
        gracePeriodEndsAt: null,
        monthlyPrice: feature.monthlyPrice,
      },
    })

    logAction({
      staffId: actorId ?? null,
      venueId,
      action: 'FEATURE_ENABLED_BY_ADMIN',
      entity: 'VenueFeature',
      entityId: venueFeature.id,
      data: { featureCode: feature.code },
    })
  } catch (error) {
    logger.error('Error enabling feature for venue:', error)
    // Un rechazo con motivo (un cobro vivo, un plan que cambió) se dice tal cual, no como fallo genérico.
    if (error instanceof AppError) throw error
    throw new Error('Failed to enable feature for venue')
  }
}

/**
 * 🔴 Codex C2: el MISMO candado del negocio que la entrega de Stripe y la regla común. Ola 6b: con contratos nuevos, después los candados
 * del plan (invitaciones → tope), antes de cualquier fila: el orden de todos sus escritores. La marca sólo la escriben ellos, bajo el
 * candado de obligaciones: leída aquí ya no cambia hasta el commit. Devuelve la marca (quien quita el clásico recalcula con ella).
 */
async function candadosDelPlanClasico(tx: Prisma.TransactionClient, venueId: string): Promise<boolean> {
  await tx.$executeRaw`SET LOCAL lock_timeout = '15s'`
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${`stripe-obligaciones:${venueId}`}))::text`
  const [marca] = await tx.$queryRaw<Array<{ conContratosNuevos: boolean }>>`
    SELECT "conContratosNuevos" FROM "Venue" WHERE id = ${venueId}`
  if (marca?.conContratosNuevos) await tomarCandadosDelPlan(tx, venueId, { esperar: true })
  return marca?.conContratosNuevos === true
}

/**
 * Disable a feature for a venue
 */
export async function disableFeatureForVenue(venueId: string, featureCode: string, actorId?: string): Promise<void> {
  try {
    // Ensure venue exists
    const venue = await prisma.venue.findUnique({ where: { id: venueId } })
    if (!venue) {
      throw new Error('Venue not found')
    }

    // Find feature by code
    const feature = await prisma.feature.findUnique({ where: { code: featureCode } })
    if (!feature) {
      throw new Error('Feature not found')
    }

    // 🔴 R0 (Codex, 21-sep): apagar una función que Stripe sigue cobrando deja al negocio pagando sin
    // acceso. Se rechaza; y la escritura va condicionada al vínculo que se comprobó.
    const fila = await prisma.venueFeature.findUnique({
      where: { venueId_featureId: { venueId, featureId: feature.id } },
      select: { id: true, stripeSubscriptionId: true },
    })
    if (!fila) throw new NotFoundError('La función no está activa en este negocio')
    await exigirSinObligacionViva(fila.stripeSubscriptionId, 'desactivar esta función')
    const apagar = async (db: Pick<typeof prisma, 'venueFeature'>) => {
      const { count } = await db.venueFeature.updateMany({
        where: { id: fila.id, stripeSubscriptionId: fila.stripeSubscriptionId },
        data: {
          active: false,
          endDate: new Date(),
        },
      })
      if (count === 0) {
        throw new ConflictError('La función cambió mientras se desactivaba. Vuelve a intentarlo.', 'SUBSCRIPTION_LINK_CHANGED')
      }
    }
    if (!(PAID_PLAN_TIER_CODES as readonly string[]).includes(feature.code)) await apagar(prisma)
    else
      // Ola 7 (Codex b1d r7 #1): apagar PLAN_PRO o PLAN_PREMIUM aquí es «Desactivar plan»: los mismos candados y, con contratos nuevos,
      // el tier y el aviso del día en la misma transacción. Un negocio sólo clásico termina igual que antes.
      await prisma
        .$transaction(
          async tx => {
            const conContratosNuevos = await candadosDelPlanClasico(tx, venueId)
            await apagar(tx)
            if (conContratosNuevos) await recalcularTrasElClasico(tx, venueId)
          },
          { timeout: TIMEOUT_CON_ESPERA_DEL_CANDADO_MS },
        )
        .catch(e => {
          throw cobroEnCursoSiVencio(e)
        })

    logAction({
      staffId: actorId ?? null,
      venueId,
      action: 'FEATURE_DISABLED_BY_ADMIN',
      entity: 'VenueFeature',
      entityId: fila.id,
      data: { featureCode: feature.code },
    })
  } catch (error) {
    // Un rechazo con código (409 obligación viva, 503 Stripe sin contestar) llega tal cual a quien llamó.
    if (error instanceof AppError) throw error
    logger.error('Error disabling feature for venue:', error)
    throw new Error('Failed to disable feature for venue')
  }
}

/**
 * Grant a DB-only trial for a venue (no Stripe subscription)
 * Sets an endDate that will be expired by the daily cron job
 */
export async function grantTrialForVenue(
  venueId: string,
  featureCode: string,
  trialDays: number,
  actorId?: string,
): Promise<{ endDate: Date }> {
  try {
    // Ensure venue exists
    const venue = await prisma.venue.findUnique({ where: { id: venueId } })
    if (!venue) {
      throw new Error('Venue not found')
    }

    // Find feature by code
    const feature = await prisma.feature.findUnique({ where: { code: featureCode } })
    if (!feature) {
      throw new Error('Feature not found')
    }

    // Calculate trial end date
    const startDate = new Date()
    const endDate = new Date(startDate)
    endDate.setDate(endDate.getDate() + trialDays)

    // 🔴 R0 (Codex, 21-sep): el trial local BORRABA el vínculo a Stripe. Sobre una suscripción que sigue
    // cobrando, el negocio pagaba y al vencer el trial se quedaba sin acceso. Se rechaza; sobre un vínculo
    // muerto (cancelada o inexistente) sí se limpia, condicionado a que siga siendo el que se comprobó.
    const fila = await prisma.venueFeature.findUnique({
      where: { venueId_featureId: { venueId, featureId: feature.id } },
      select: { id: true, stripeSubscriptionId: true },
    })
    await exigirSinObligacionViva(fila?.stripeSubscriptionId, 'conceder una prueba de esta función')

    // 🔴 Codex R2 (ronda 2): esta función es genérica, pero acepta también `PLAN_PRO`/`PLAN_PREMIUM` (la usa
    // `extendPlanTrial`) y escribía sin mirar el OTRO tier: una prueba PRO sobre un PREMIUM activo dejaba los dos
    // planes vivos, en secuencia y sin ninguna carrera.
    //
    // 🔴 Codex ronda 3 (hallazgo 13): comprobar y escribir van en la MISMA transacción, con el candado sostenido hasta
    // el commit. Comprobar en una transacción y escribir en otra deja que dos pruebas simultáneas —una PRO y otra
    // PREMIUM— lean «libre» las dos y creen después sus dos filas: el candado no sirve de nada si se suelta antes de
    // escribir. Una función que NO es plan no puede chocar con nada y sigue por el camino de siempre, sin candado.
    const esPlan = (PAID_PLAN_TIER_CODES as readonly string[]).includes(featureCode)
    const conceder = async (tx: Prisma.TransactionClient) => {
      let conContratosNuevos = false
      if (esPlan) {
        conContratosNuevos = await candadosDelPlanClasico(tx, venueId)
        // B4 (E10): una prueba de plan clásica no se da encima de una obligación local. Con el interruptor prendido se pregunta siempre.
        if (PLANES_LIBRES_LISTOS || conContratosNuevos) await exigirSinObligacionLocal(tx, venueId)
        const filasDePlan = await tx.venueFeature.findMany({
          where: { venueId, feature: { code: { in: [...PAID_PLAN_TIER_CODES] } } },
          select: { featureId: true, active: true, stripeSubscriptionId: true },
          take: PAID_PLAN_TIER_CODES.length,
        })
        exigirQueSePuedaConceder(filasDePlan, feature.id, { vinculoPropioYaComprobado: true })
      }
      if (fila) {
        const { count } = await tx.venueFeature.updateMany({
          where: { id: fila.id, stripeSubscriptionId: fila.stripeSubscriptionId },
          data: {
            active: true,
            startDate,
            endDate, // Trial expires on this date
            monthlyPrice: feature.monthlyPrice,
            stripeSubscriptionId: null,
            stripeSubscriptionItemId: null,
            suspendedAt: null,
            gracePeriodEndsAt: null,
            paymentFailureCount: 0,
          },
        })
        if (count === 0) {
          throw new ConflictError('La función cambió mientras se concedía la prueba. Vuelve a intentarlo.', 'SUBSCRIPTION_LINK_CHANGED')
        }
      } else {
        await tx.venueFeature
          .create({
            data: {
              venueId,
              featureId: feature.id,
              active: true,
              monthlyPrice: feature.monthlyPrice,
              startDate,
              endDate, // Trial expires on this date
              // No stripeSubscriptionId = DB-only trial
            },
          })
          .catch((error: any) => {
            // Otra escritura creó la fila entre la lectura y aquí: no se pisa, se avisa.
            if (error?.code === 'P2002') {
              throw new ConflictError('La función cambió mientras se concedía la prueba. Vuelve a intentarlo.', 'SUBSCRIPTION_LINK_CHANGED')
            }
            throw error
          })
      }
      // Ola 8 (Codex b1d r8 #1): con contratos nuevos, dar el clásico cambia el plan que manda: tier y aviso del día, aquí.
      if (conContratosNuevos) await recalcularTrasElClasico(tx, venueId)
    }
    if (esPlan)
      await prisma.$transaction(conceder, { timeout: TIMEOUT_CON_ESPERA_DEL_CANDADO_MS }).catch(e => {
        throw cobroEnCursoSiVencio(e)
      })
    else await conceder(prisma as unknown as Prisma.TransactionClient)

    logger.info(`Granted ${trialDays}-day DB-only trial for ${featureCode} to venue ${venueId}`, {
      venueId,
      featureCode,
      trialDays,
      endDate,
    })

    // D1: una prueba del PLAN (desde «Dar días de prueba» o la prueba genérica de funciones) saca del alta a quien se
    // quedó en la pantalla de la tarjeta. Nunca lanza ni deshace la prueba ya concedida.
    if (esPlan) await terminarAltaPorPlanRegalado(venueId, actorId)
    return { endDate }
  } catch (error) {
    if (error instanceof AppError) throw error
    logger.error('Error granting trial for venue:', error)
    throw new Error('Failed to grant trial for venue')
  }
}

// ===== PLAN ADMINISTRATION (superadmin comp / grandfather / trial extension) =====
//
// Reuses the existing feature helpers (enableFeatureForVenue / disableFeatureForVenue /
// grantTrialForVenue). The base-plan tier feature codes are PLAN_PRO / PLAN_PREMIUM.
// All three actions return the fresh PlanState so the caller (and the dashboard) re-derives
// the venue's tier/grandfather status in one round-trip.

/** Base-plan tier the superadmin can comp/extend. FREE means "no paid plan" (disable the PLAN_* features). */
export type PlanAdminTier = 'FREE' | 'PRO' | 'PREMIUM'
/** Tiers that can carry a trial (FREE has no trial to extend). */
export type PlanAdminTrialTier = 'PRO' | 'PREMIUM'

/** Map a comp/trial tier to its base-plan Feature.code. */
const TIER_TO_PLAN_CODE: Record<PlanAdminTrialTier, 'PLAN_PRO' | 'PLAN_PREMIUM'> = {
  PRO: 'PLAN_PRO',
  PREMIUM: 'PLAN_PREMIUM',
}

/**
 * Toggle a venue's GRANDFATHERED status (Venue.seatCapExempt — the grandfather flag governing
 * BOTH the seat cap and feature paywalls). `true` keeps/puts the venue on the legacy "operates as
 * before tiers" model; `false` flips it ONTO the new tier model (seat cap + feature paywalls
 * enforced). Returns the fresh PlanState (whose `grandfathered` reflects the new value).
 */
export async function setVenueGrandfathered(venueId: string, value: boolean) {
  const { getPlanState } = await import('./planState.service')

  const venue = await prisma.venue.findUnique({ where: { id: venueId }, select: { id: true } })
  if (!venue) throw new Error('Venue not found')

  await prisma.venue.update({ where: { id: venueId }, data: { seatCapExempt: value } })

  logAction({
    staffId: getContext()?.userId,
    venueId,
    action: 'VENUE_GRANDFATHERED_SET',
    entity: 'Venue',
    entityId: venueId,
    data: { grandfathered: value },
  })

  logger.info(`Venue ${venueId} grandfathered set to ${value}`)
  return getPlanState(venueId, { degradar: true })
}

/**
 * Toggle GRANDFATHERED status for an ENTIRE ORGANIZATION (`Organization.seatCapExempt`) — the
 * flag every one of its venues inherits, including the stores it has not opened yet.
 *
 * This is the org-level twin of {@link setVenueGrandfathered} and exists because the per-venue
 * flag cannot reach a venue that does not exist. The rollout migration backfilled the venues
 * alive at the time, so a grandfathered client's later stores were each born on the Free tier
 * and blocked the third staff invite — discovered one store at a time, always with the new
 * employee waiting (PlayTelecom, 6 stores). Set it here once and the problem stops recurring.
 *
 * Does NOT touch the venues' own `seatCapExempt`: the two levels stay independent, so turning
 * the org flag back off restores exactly the per-venue state that was there before.
 *
 * Audits one ActivityLog row PER AFFECTED VENUE (stamped with that venue's id, per the
 * org-level-event rule) so each venue's owner audit screen shows why its plan changed — a row
 * with a null venueId would be invisible on the screen that matters.
 */
export async function setOrganizationGrandfathered(organizationId: string, value: boolean) {
  const organization = await prisma.organization.findUnique({
    where: { id: organizationId },
    select: { id: true, name: true, seatCapExempt: true },
  })
  if (!organization) throw new NotFoundError(`Organización ${organizationId} no encontrada`)

  const venues = await prisma.venue.findMany({ where: { organizationId }, select: { id: true } })

  const updated = await prisma.organization.update({
    where: { id: organizationId },
    data: { seatCapExempt: value },
    select: { id: true, name: true, seatCapExempt: true },
  })

  // Fire-and-forget, one row per venue so the change is visible where owners actually look.
  for (const venue of venues) {
    logAction({
      staffId: getContext()?.userId,
      venueId: venue.id,
      action: 'ORGANIZATION_GRANDFATHERED_SET',
      entity: 'Organization',
      entityId: organizationId,
      data: { grandfathered: value, organizationId, organizationName: updated.name, inheritedByVenues: venues.length },
    })
  }

  logger.info(`Organization ${organizationId} grandfathered set to ${value}`, {
    organizationId,
    grandfathered: value,
    inheritedByVenues: venues.length,
  })

  return {
    organizationId: updated.id,
    organizationName: updated.name,
    grandfathered: updated.seatCapExempt,
    /** Venues that inherit the flag right now. Future venues inherit it automatically. */
    inheritedByVenues: venues.length,
  }
}

/**
 * Assign a COMP (complimentary) base plan to a venue — NO Stripe subscription, NO expiry
 * (endDate null = permanent). Mutually-exclusive base tiers:
 *   - 'PRO'     → enable PLAN_PRO   (and remove PLAN_PREMIUM if present)
 *   - 'PREMIUM' → enable PLAN_PREMIUM (and remove PLAN_PRO if present)
 *   - 'FREE'    → disable BOTH PLAN_* features (drop to Free)
 * After this, getPlanState derives the right tier (PRO/PREMIUM) or null (Free).
 */
export async function assignCompPlan(venueId: string, tier: PlanAdminTier, actorId?: string) {
  const { getPlanState } = await import('./planState.service')

  const venue = await prisma.venue.findUnique({ where: { id: venueId }, select: { id: true } })
  if (!venue) throw new Error('Venue not found')

  const planes = await prisma.feature.findMany({
    where: { code: { in: ['PLAN_PRO', 'PLAN_PREMIUM'] } },
    select: { id: true, code: true, monthlyPrice: true },
    take: 2,
  })
  const destino = tier === 'FREE' ? null : planes.find(p => p.code === TIER_TO_PLAN_CODE[tier])
  if (tier !== 'FREE' && !destino) throw new Error('Feature not found')

  // 🔴 R0 (Codex, rondas 3 y 4): una cortesía es «sin Stripe». Se leen las filas de los DOS tiers —también
  // inactivas, que pueden recuperarse— y se valida cada vínculo ANTES de modificar nada. Las escrituras van
  // contra ESE vínculo (no contra una relectura) y todas en UNA transacción: si el destino choca, el otro
  // tier no queda apagado.
  const leerFilas = (db: Pick<typeof prisma, 'venueFeature'>) =>
    db.venueFeature.findMany({
      where: { venueId, featureId: { in: planes.map(p => p.id) } },
      select: { id: true, featureId: true, active: true, stripeSubscriptionId: true },
      orderBy: { featureId: 'asc' },
      take: 2, // una fila por plan como máximo (única por venue y feature)
    })
  const filas = await leerFilas(prisma)
  for (const f of filas) {
    await exigirSinObligacionViva(f.stripeSubscriptionId, 'asignar un plan de cortesía')
  }

  const cambio = () =>
    new ConflictError('El plan cambió mientras se asignaba la cortesía. Vuelve a intentarlo.', 'SUBSCRIPTION_LINK_CHANGED')
  const apagadas: { id: string; featureId: string }[] = []
  await prisma
    .$transaction(
      async tx => {
        // R0 ronda 4 (Codex): dos cortesías simultáneas a tiers distintos leían «no hay filas», creaban cada
        // una su destino y ninguna apagaba la otra. El candado de la fila del negocio las serializa, y bajo él
        // se relee: si el plan ya no es el que se validó (una fila nueva, otro vínculo, otro `active`), 409.
        // 🔴 Codex C2: primero el MISMO candado del negocio que la entrega de Stripe y la regla común (la fila del Venue sola
        // no serializa con ellas: una entrega podía crear el otro tier mientras la cortesía creaba el suyo).
        const conContratosNuevos = await candadosDelPlanClasico(tx, venueId)
        const [negocio] = await tx.$queryRaw<Array<{ conContratosNuevos: boolean }>>`
          SELECT "conContratosNuevos" FROM "Venue" WHERE id = ${venueId} FOR UPDATE`
        // B4 (E10): una cortesía clásica (Pro o Premium) no se da encima de una obligación local; pasar a Gratis la quita y sí pasa.
        if (destino && negocio?.conContratosNuevos) await exigirSinObligacionLocal(tx, venueId)
        const vigentes = await leerFilas(tx)
        const huella = (xs: typeof filas) => JSON.stringify(xs.map(x => [x.id, x.featureId, x.active, x.stripeSubscriptionId]))
        if (huella(vigentes) !== huella(filas)) throw cambio()

        for (const f of filas) {
          if (f.featureId === destino?.id || !f.active) continue
          const { count } = await tx.venueFeature.updateMany({
            where: { id: f.id, stripeSubscriptionId: f.stripeSubscriptionId, active: true },
            data: { active: false, endDate: new Date() },
          })
          if (count === 0) throw cambio()
          apagadas.push(f)
        }
        // Ola 6b y 8: con contratos nuevos, pasar a Gratis o dar Pro/Premium cambia el plan que manda: tier y aviso del día, al final.
        if (!destino) {
          if (conContratosNuevos) await recalcularTrasElClasico(tx, venueId)
          return
        }
        // El vínculo del destino ya se comprobó que no cobra: se limpia junto con la cobranza, o la fila
        // seguiría apuntando a una suscripción muerta (y un webhook tardío de ella la tocaría).
        const cortesia = {
          active: true,
          endDate: null,
          monthlyPrice: destino.monthlyPrice,
          stripeSubscriptionId: null,
          stripeSubscriptionItemId: null,
          suspendedAt: null,
          gracePeriodEndsAt: null,
          paymentFailureCount: 0,
        }
        const fila = filas.find(f => f.featureId === destino.id)
        if (fila) {
          const { count } = await tx.venueFeature.updateMany({
            where: { id: fila.id, stripeSubscriptionId: fila.stripeSubscriptionId },
            data: cortesia,
          })
          if (count === 0) throw cambio()
        } else {
          try {
            await tx.venueFeature.create({ data: { venueId, featureId: destino.id, startDate: new Date(), ...cortesia } })
          } catch (error: any) {
            if (error?.code === 'P2002') throw cambio()
            throw error
          }
        }
        if (conContratosNuevos) await recalcularTrasElClasico(tx, venueId)
      },
      { timeout: TIMEOUT_CON_ESPERA_DEL_CANDADO_MS },
    )
    .catch(e => {
      throw cobroEnCursoSiVencio(e)
    })

  // Auditoría DESPUÉS de confirmar: una transacción revertida no deja rastro de un cambio que no ocurrió.
  for (const f of apagadas) {
    logAction({
      staffId: actorId ?? null,
      venueId,
      action: 'FEATURE_DISABLED_BY_ADMIN',
      entity: 'VenueFeature',
      entityId: f.id,
      data: { featureCode: planes.find(p => p.id === f.featureId)?.code ?? null },
    })
  }
  logAction({
    staffId: actorId ?? null,
    venueId,
    action: 'PLAN_COMP_ASSIGNED',
    entity: 'Venue',
    entityId: venueId,
    data: { tier },
  })

  logger.info(`Comp plan ${tier} assigned to venue ${venueId} (no Stripe, no expiry)`)
  // D1: con el plan ya regalado, quien se quedó en la pantalla de la tarjeta sale del alta (nunca deshace el regalo).
  if (destino) await terminarAltaPorPlanRegalado(venueId, actorId)
  return getPlanState(venueId, { degradar: true })
}

/**
 * Extend (or set) a base-plan TRIAL for a venue: a DB-only trial (no Stripe) whose endDate is
 * now + `days`. Reuses grantTrialForVenue, which upserts the PLAN_* VenueFeature with the new
 * endDate and clears any Stripe linkage. `days` must be 1..365 (validated by the caller's Zod
 * schema; re-checked here defensively). Returns the fresh PlanState (state 'trial', trialEndsAt set).
 */
export async function extendPlanTrial(venueId: string, tier: PlanAdminTrialTier, days: number, actorId?: string) {
  const { getPlanState } = await import('./planState.service')

  if (!Number.isInteger(days) || days < 1 || days > 365) {
    throw new Error('Trial days must be an integer between 1 and 365')
  }

  const venue = await prisma.venue.findUnique({ where: { id: venueId }, select: { id: true } })
  if (!venue) throw new Error('Venue not found')

  const planCode = TIER_TO_PLAN_CODE[tier]
  await grantTrialForVenue(venueId, planCode, days, actorId)

  logAction({
    staffId: actorId ?? null,
    venueId,
    action: 'PLAN_TRIAL_EXTENDED',
    entity: 'Venue',
    entityId: venueId,
    data: { tier, days },
  })

  logger.info(`Plan trial extended for venue ${venueId}: ${tier} +${days}d`)
  return getPlanState(venueId, { degradar: true })
}

/**
 * Get venue details by ID
 */
export async function getVenueDetails(venueId: string): Promise<SuperadminVenue | null> {
  try {
    const venues = await getAllVenuesForSuperadmin()
    return venues.find(venue => venue.id === venueId) || null
  } catch (error) {
    logger.error('Error getting venue details:', error)
    throw new Error('Failed to fetch venue details')
  }
}

/**
 * Verify superadmin permissions
 */
type RoleCarrier = { role?: string } | null | undefined
export function verifySuperadminAccess(user: RoleCarrier): boolean {
  return user?.role === 'SUPERADMIN'
}

// Helper functions
async function generateRecentActivity() {
  return [
    {
      id: '1',
      type: 'venue_approved',
      description: 'New venue "La Taquería" approved',
      venueName: 'La Taquería',
      timestamp: '2 mins ago',
    },
    {
      id: '2',
      type: 'payment_received',
      description: 'Payment received from Premium Plan',
      amount: 299,
      timestamp: '5 mins ago',
    },
    {
      id: '3',
      type: 'feature_enabled',
      description: 'AI Chatbot enabled for "Bistro Central"',
      venueName: 'Bistro Central',
      timestamp: '12 mins ago',
    },
  ]
}

async function generateSystemAlerts() {
  return [
    {
      id: '1',
      type: 'warning' as const,
      title: 'High Churn Alert',
      message: '5 venues cancelled this week',
      isRead: false,
    },
    {
      id: '2',
      type: 'error' as const,
      title: 'Payment Failed',
      message: '3 venues have failed payments',
      isRead: false,
    },
  ]
}

async function getTopPerformingVenues() {
  return [
    { name: 'Restaurante El Patrón', revenue: 45000, commission: 6750, growth: 12.5 },
    { name: 'Sushi Zen', revenue: 38500, commission: 5775, growth: 8.3 },
    { name: 'Pizza Corner', revenue: 32000, commission: 4800, growth: -2.1 },
    { name: 'Café Bistro', revenue: 28750, commission: 4312, growth: 15.2 },
  ]
}

// ===== REVENUE TRACKING INTERFACES =====

export interface RevenueMetrics {
  totalRevenue: number
  commissionRevenue: number
  subscriptionRevenue: number
  featureRevenue: number
  growthRate: number
  transactionCount: number
  averageOrderValue: number
}

export interface RevenueBreakdown {
  byVenue: VenueRevenue[]
  byPeriod: PeriodRevenue[]
  byFeature: FeatureRevenue[]
  commissionAnalysis: CommissionAnalysis
}

export interface VenueRevenue {
  venueId: string
  venueName: string
  revenue: number
  commission: number
  transactionCount: number
  averageOrderValue: number
  growth: number
}

export interface PeriodRevenue {
  period: string
  revenue: number
  commission: number
  transactionCount: number
  date: string
}

export interface FeatureRevenue {
  featureCode: string
  featureName: string
  activeVenues: number
  monthlyRevenue: number
  totalRevenue: number
}

export interface CommissionAnalysis {
  totalCommission: number
  averageCommissionRate: number
  commissionByVenue: { venueId: string; venueName: string; commission: number }[]
  projectedMonthlyCommission: number
}

// ===== REVENUE TRACKING FUNCTIONS =====

/**
 * Get comprehensive revenue metrics for a date range
 */
export async function getRevenueMetrics(startDate?: Date, endDate?: Date): Promise<RevenueMetrics> {
  try {
    // Default to current month if no dates provided
    const start = startDate || new Date(new Date().getFullYear(), new Date().getMonth(), 1)
    const end = endDate || new Date()

    // Aggregate at database level — exclude CASH (we earn nothing from cash transactions)
    const paymentAgg = await prisma.payment.aggregate({
      where: {
        createdAt: { gte: start, lte: end },
        status: 'COMPLETED',
        method: { not: 'CASH' },
        order: { venue: PRODUCTION_VENUE_FILTER },
      },
      _sum: { amount: true, feeAmount: true },
      _count: true,
    })

    const totalRevenue = paymentAgg._sum.amount?.toNumber() || 0
    const transactionCount = paymentAgg._count
    const averageOrderValue = transactionCount > 0 ? totalRevenue / transactionCount : 0

    // Use actual fee amounts collected (not hardcoded percentage)
    const commissionRevenue = paymentAgg._sum.feeAmount?.toNumber() || 0

    // Calculate subscription revenue (from venue fees)
    const subscriptionRevenue = await calculateSubscriptionRevenue(start, end)

    // Calculate feature revenue (from premium features)
    const featureRevenue = await calculateFeatureRevenue(start, end)

    // Calculate growth rate compared to previous period
    const growthRate = await calculateGrowthRate(start, end)

    return {
      totalRevenue,
      commissionRevenue,
      subscriptionRevenue,
      featureRevenue,
      growthRate,
      transactionCount,
      averageOrderValue,
    }
  } catch (error) {
    logger.error('Error calculating revenue metrics:', error)
    throw new Error('Failed to calculate revenue metrics')
  }
}

/**
 * Get detailed revenue breakdown
 */
export async function getRevenueBreakdown(startDate?: Date, endDate?: Date): Promise<RevenueBreakdown> {
  try {
    const start = startDate || new Date(new Date().getFullYear(), new Date().getMonth(), 1)
    const end = endDate || new Date()

    const [byVenue, byPeriod, byFeature, commissionAnalysis] = await Promise.all([
      getRevenueByVenue(start, end),
      getRevenueByPeriod(start, end),
      getRevenueByFeature(start, end),
      getCommissionAnalysis(start, end),
    ])

    return {
      byVenue,
      byPeriod,
      byFeature,
      commissionAnalysis,
    }
  } catch (error) {
    logger.error('Error getting revenue breakdown:', error)
    throw new Error('Failed to get revenue breakdown')
  }
}

/**
 * Calculate subscription revenue from venue monthly fees (prorated)
 */
async function calculateSubscriptionRevenue(startDate: Date, endDate: Date): Promise<number> {
  // Get venues that were operational during the period (exclude demo venues)
  // Uses status as single source of truth instead of deprecated isOnboardingDemo boolean
  const activeVenues = await prisma.venue.findMany({
    where: {
      status: {
        in: OPERATIONAL_VENUE_STATUSES, // Only count operational venues
        notIn: DEMO_VENUE_STATUSES, // Exclude LIVE_DEMO and TRIAL
      },
      createdAt: {
        lte: endDate,
      },
    },
    select: {
      id: true,
      createdAt: true,
    },
  })

  const monthlyFeePerVenue = 99
  const _totalDaysInPeriod = Math.ceil((endDate.getTime() - startDate.getTime()) / (1000 * 60 * 60 * 24))
  let totalSubscriptionRevenue = 0

  // Calculate prorated revenue for each venue based on when it was created
  for (const venue of activeVenues) {
    // Find when the venue became active within our period
    const venueActiveStartDate = venue.createdAt > startDate ? venue.createdAt : startDate

    // Calculate days the venue was active in this period
    const daysActive = Math.ceil((endDate.getTime() - venueActiveStartDate.getTime()) / (1000 * 60 * 60 * 24))

    // Calculate prorated monthly fee (daily rate × days active)
    const dailyRate = monthlyFeePerVenue / 30 // Assuming 30 days per month
    const proratedRevenue = dailyRate * Math.max(0, daysActive)

    totalSubscriptionRevenue += proratedRevenue
  }

  return Math.round(totalSubscriptionRevenue * 100) / 100 // Round to 2 decimal places
}

/**
 * Calculate feature revenue from premium features
 */
async function calculateFeatureRevenue(startDate: Date, endDate: Date): Promise<number> {
  try {
    const now = new Date()
    const venueFeatures = await prisma.venueFeature.findMany({
      where: {
        active: true,
        startDate: {
          lte: endDate,
        },
        OR: [{ endDate: null }, { endDate: { gte: startDate } }],
        // Exclude free features and superadmin-assigned gratis
        monthlyPrice: { gt: 0 },
      },
      include: {
        feature: true,
      },
    })

    return venueFeatures.reduce((sum, vf) => {
      // Skip features still in active trial period
      if (vf.trialEndDate && vf.trialEndDate > now) return sum
      const monthlyPrice = Number(vf.monthlyPrice)
      const monthsInPeriod = Math.max(1, Math.ceil((endDate.getTime() - startDate.getTime()) / (1000 * 60 * 60 * 24 * 30)))
      return sum + monthlyPrice * monthsInPeriod
    }, 0)
  } catch (error) {
    logger.error('Error calculating feature revenue:', error)
    return 0
  }
}

/**
 * Calculate growth rate compared to previous period
 */
async function calculateGrowthRate(startDate: Date, endDate: Date): Promise<number> {
  try {
    const periodLength = endDate.getTime() - startDate.getTime()
    const previousStart = new Date(startDate.getTime() - periodLength)
    const previousEnd = startDate

    const [currentRevenue, previousRevenue] = await Promise.all([
      getRevenueForPeriod(startDate, endDate),
      getRevenueForPeriod(previousStart, previousEnd),
    ])

    if (previousRevenue === 0) return 0
    return ((currentRevenue - previousRevenue) / previousRevenue) * 100
  } catch (error) {
    logger.error('Error calculating growth rate:', error)
    return 0
  }
}

/**
 * Get revenue for a specific period (exclude demo venues)
 */
async function getRevenueForPeriod(startDate: Date, endDate: Date): Promise<number> {
  const result = await prisma.payment.aggregate({
    where: {
      createdAt: { gte: startDate, lte: endDate },
      status: 'COMPLETED',
      method: { not: 'CASH' },
      order: { venue: PRODUCTION_VENUE_FILTER },
    },
    _sum: { amount: true },
  })

  return result._sum.amount?.toNumber() || 0
}

/**
 * Get revenue breakdown by venue (exclude demo venues)
 */
async function getRevenueByVenue(startDate: Date, endDate: Date): Promise<VenueRevenue[]> {
  try {
    // Use groupBy to aggregate — exclude CASH (we earn nothing from cash)
    const revenueByVenue = await prisma.payment.groupBy({
      by: ['venueId'],
      where: {
        createdAt: { gte: startDate, lte: endDate },
        status: 'COMPLETED',
        method: { not: 'CASH' },
        venue: PRODUCTION_VENUE_FILTER,
      },
      _sum: { amount: true, feeAmount: true },
      _count: true,
    })

    if (revenueByVenue.length === 0) return []

    // Get venue names in a single query
    const venueIds = revenueByVenue.map(r => r.venueId)
    const venues = await prisma.venue.findMany({
      where: { id: { in: venueIds } },
      select: { id: true, name: true },
    })
    const venueNameMap = new Map(venues.map(v => [v.id, v.name]))

    return revenueByVenue
      .map(group => {
        const revenue = group._sum.amount?.toNumber() || 0
        const commission = group._sum.feeAmount?.toNumber() || 0
        const transactionCount = group._count
        return {
          venueId: group.venueId,
          venueName: venueNameMap.get(group.venueId) || 'Unknown',
          revenue,
          commission,
          transactionCount,
          averageOrderValue: transactionCount > 0 ? revenue / transactionCount : 0,
          growth: 0,
        }
      })
      .sort((a, b) => b.revenue - a.revenue)
  } catch (error) {
    logger.error('Error getting revenue by venue:', error)
    return []
  }
}

/**
 * Get revenue breakdown by time period (daily/weekly/monthly) - exclude demo venues
 */
async function getRevenueByPeriod(startDate: Date, endDate: Date): Promise<PeriodRevenue[]> {
  try {
    // Use raw SQL to group by date — exclude CASH (we earn nothing from cash)
    const results = await prisma.$queryRaw<
      Array<{
        period_date: string
        total_revenue: number
        total_fees: number
        transaction_count: bigint
      }>
    >`
      SELECT
        TO_CHAR(p."createdAt", 'YYYY-MM-DD') as period_date,
        COALESCE(SUM(p.amount), 0) as total_revenue,
        COALESCE(SUM(p."feeAmount"), 0) as total_fees,
        COUNT(p.id) as transaction_count
      FROM "Payment" p
      INNER JOIN "Order" o ON o.id = p."orderId"
      INNER JOIN "Venue" v ON v.id = o."venueId"
      WHERE p."createdAt" >= ${utcTs(startDate)}
        AND p."createdAt" <= ${utcTs(endDate)}
        AND p.status = 'COMPLETED'
        AND p.method != 'CASH'
        AND v.status NOT IN ('LIVE_DEMO', 'TRIAL')
      GROUP BY TO_CHAR(p."createdAt", 'YYYY-MM-DD')
      ORDER BY period_date ASC
    `

    return results.map(row => {
      const revenue = Number(row.total_revenue)
      const commission = Number(row.total_fees)
      return {
        period: row.period_date,
        revenue,
        commission,
        transactionCount: Number(row.transaction_count),
        date: row.period_date,
      }
    })
  } catch (error) {
    logger.error('Error getting revenue by period:', error)
    return []
  }
}

/**
 * Get revenue breakdown by feature
 */
async function getRevenueByFeature(startDate: Date, endDate: Date): Promise<FeatureRevenue[]> {
  try {
    const now = new Date()
    const venueFeatures = await prisma.venueFeature.findMany({
      where: {
        active: true,
        startDate: {
          lte: endDate,
        },
        OR: [{ endDate: null }, { endDate: { gte: startDate } }],
        // Exclude free features (price = 0) and superadmin-assigned gratis
        monthlyPrice: { gt: 0 },
      },
      include: {
        feature: true,
      },
    })

    const featureRevenueMap = new Map<string, FeatureRevenue>()

    venueFeatures.forEach(vf => {
      // Skip features still in active trial period (not yet paying)
      if (vf.trialEndDate && vf.trialEndDate > now) return

      const feature = vf.feature
      const monthlyPrice = Number(vf.monthlyPrice)
      const monthsInPeriod = Math.max(1, Math.ceil((endDate.getTime() - startDate.getTime()) / (1000 * 60 * 60 * 24 * 30)))
      const revenue = monthlyPrice * monthsInPeriod

      if (!featureRevenueMap.has(feature.code)) {
        featureRevenueMap.set(feature.code, {
          featureCode: feature.code,
          featureName: feature.name,
          activeVenues: 0,
          monthlyRevenue: monthlyPrice,
          totalRevenue: 0,
        })
      }

      const featureRevenue = featureRevenueMap.get(feature.code)!
      featureRevenue.activeVenues += 1
      featureRevenue.totalRevenue += revenue
    })

    return Array.from(featureRevenueMap.values()).sort((a, b) => b.totalRevenue - a.totalRevenue)
  } catch (error) {
    logger.error('Error getting revenue by feature:', error)
    return []
  }
}

/**
 * Get commission analysis
 */
async function getCommissionAnalysis(startDate: Date, endDate: Date): Promise<CommissionAnalysis> {
  try {
    const venueRevenues = await getRevenueByVenue(startDate, endDate)
    const totalCommission = venueRevenues.reduce((sum, venue) => sum + venue.commission, 0)
    const totalRevenue = venueRevenues.reduce((sum, venue) => sum + venue.revenue, 0)
    const averageCommissionRate = totalRevenue > 0 ? (totalCommission / totalRevenue) * 100 : 0

    const commissionByVenue = venueRevenues.map(venue => ({
      venueId: venue.venueId,
      venueName: venue.venueName,
      commission: venue.commission,
    }))

    // Project monthly commission based on current period
    const daysInPeriod = Math.max(1, Math.ceil((endDate.getTime() - startDate.getTime()) / (1000 * 60 * 60 * 24)))
    const projectedMonthlyCommission = (totalCommission / daysInPeriod) * 30

    return {
      totalCommission,
      averageCommissionRate,
      commissionByVenue,
      projectedMonthlyCommission,
    }
  } catch (error) {
    logger.error('Error getting commission analysis:', error)
    return {
      totalCommission: 0,
      averageCommissionRate: 0,
      commissionByVenue: [],
      projectedMonthlyCommission: 0,
    }
  }
}

/**
 * Calculate actual platform revenue (what Avoqado earns)
 */
async function calculatePlatformRevenue(
  startDate: Date,
  endDate: Date,
): Promise<{
  totalPlatformRevenue: number
  actualCommissionRevenue: number
  subscriptionRevenue: number
  featureRevenue: number
  invoicedRevenue: number
  settledRevenue: number
}> {
  try {
    // 1. Calculate actual commission revenue from fees collected (exclude CASH and demo venues)
    const commissionRevenue = await prisma.payment.aggregate({
      where: {
        createdAt: {
          gte: startDate,
          lte: endDate,
        },
        status: 'COMPLETED',
        method: { not: 'CASH' },
        order: {
          venue: PRODUCTION_VENUE_FILTER,
        },
      },
      _sum: {
        feeAmount: true,
      },
    })

    // 2. Calculate subscription revenue from venue subscription fees (already filtered)
    const subscriptionRevenue = await calculateSubscriptionRevenue(startDate, endDate)

    // 3. Calculate feature revenue from premium features (already filtered)
    const featureRevenue = await calculateFeatureRevenue(startDate, endDate)

    // 4. Calculate settled revenue (money actually received) - exclude demo venues
    const settledRevenue = await prisma.venueTransaction.aggregate({
      where: {
        createdAt: {
          gte: startDate,
          lte: endDate,
        },
        status: 'SETTLED',
        type: 'PAYMENT',
        venue: PRODUCTION_VENUE_FILTER,
      },
      _sum: {
        feeAmount: true,
      },
    })

    // 5. Calculate invoiced revenue (formal billing)
    const invoicedRevenue = await prisma.invoiceItem.aggregate({
      where: {
        invoice: {
          periodStart: {
            gte: startDate,
          },
          periodEnd: {
            lte: endDate,
          },
          status: {
            in: ['PENDING', 'PAID'],
          },
        },
        type: {
          in: ['TRANSACTION_FEE', 'FEATURE_FEE'],
        },
      },
      _sum: {
        amount: true,
      },
    })

    const actualCommissionRevenue = Number(commissionRevenue._sum.feeAmount || 0)
    const actualFeatureRevenue = Number(featureRevenue)
    const actualSubscriptionRevenue = Number(subscriptionRevenue)
    const actualInvoicedRevenue = Number(invoicedRevenue._sum.amount || 0)
    const actualSettledRevenue = Number(settledRevenue._sum.feeAmount || 0)

    // Total platform revenue = all revenue streams that we actually earn
    const totalPlatformRevenue = actualCommissionRevenue + actualSubscriptionRevenue + actualFeatureRevenue

    return {
      totalPlatformRevenue,
      actualCommissionRevenue,
      subscriptionRevenue: actualSubscriptionRevenue,
      featureRevenue: actualFeatureRevenue,
      invoicedRevenue: actualInvoicedRevenue,
      settledRevenue: actualSettledRevenue,
    }
  } catch (error) {
    logger.error('Error calculating platform revenue:', error)
    return {
      totalPlatformRevenue: 0,
      actualCommissionRevenue: 0,
      subscriptionRevenue: 0,
      featureRevenue: 0,
      invoicedRevenue: 0,
      settledRevenue: 0,
    }
  }
}

/**
 * Get list of all payment providers
 */
export async function getPaymentProvidersList() {
  try {
    logger.info('Getting payment providers list')

    const providers = await prisma.paymentProvider.findMany({
      where: { active: true },
      select: {
        id: true,
        code: true,
        name: true,
        type: true,
        countryCode: true,
        active: true,
      },
      orderBy: { name: 'asc' },
    })

    return providers
  } catch (error) {
    logger.error('Error getting payment providers list:', error)
    throw new Error('Failed to get payment providers list')
  }
}

/**
 * Get list of merchant accounts, optionally filtered by provider
 */
export async function getMerchantAccountsList(providerId?: string) {
  try {
    logger.info('Getting merchant accounts list', { providerId })

    const whereClause: any = {}
    if (providerId) {
      whereClause.providerId = providerId
    }

    const merchantAccounts = await prisma.merchantAccount.findMany({
      where: whereClause,
      select: {
        id: true,
        externalMerchantId: true,
        displayName: true,
        alias: true,
        active: true,
        providerId: true,
        blumonEnvironment: true, // SANDBOX or PRODUCTION
        credentialsEncrypted: true, // Check if credentials exist
        provider: {
          select: {
            id: true,
            name: true,
            code: true,
          },
        },
        _count: {
          select: {
            costStructures: true,
            venueConfigsPrimary: true,
            venueConfigsSecondary: true,
            venueConfigsTertiary: true,
          },
        },
      },
      orderBy: [{ provider: { name: 'asc' } }, { displayName: 'asc' }, { alias: 'asc' }],
    })

    return merchantAccounts.map(account => ({
      id: account.id,
      externalMerchantId: account.externalMerchantId,
      displayName: account.displayName,
      alias: account.alias,
      providerId: account.providerId,
      providerName: account.provider.name,
      active: account.active,
      environment: account.blumonEnvironment || null, // 'SANDBOX' | 'PRODUCTION' | null
      hasCredentials: !!account.credentialsEncrypted, // Computed from credentialsEncrypted
      _count: {
        costStructures: account._count.costStructures,
        // Sum all venue config relations
        venueConfigs: account._count.venueConfigsPrimary + account._count.venueConfigsSecondary + account._count.venueConfigsTertiary,
      },
    }))
  } catch (error) {
    logger.error('Error getting merchant accounts list:', error)
    throw new Error('Failed to get merchant accounts list')
  }
}

/**
 * Get simplified venues list for dropdowns (exclude demo venues by default)
 * @param includeDemos - Whether to include demo venues (default: false)
 * @param includeAllStatuses - Whether to include non-operational venues (default: false)
 */
export async function getVenuesListSimple(includeDemos = false, includeAllStatuses = false) {
  try {
    logger.info('Getting venues list (simple)', { includeDemos, includeAllStatuses })

    const venues = await prisma.venue.findMany({
      where: {
        ...(includeAllStatuses ? {} : { status: { in: OPERATIONAL_VENUE_STATUSES } }),
        ...(includeDemos ? {} : PRODUCTION_VENUE_FILTER),
      },
      select: {
        id: true,
        name: true,
        slug: true,
        status: true,
        active: true, // Keep for backwards compatibility
        email: true, // For marketing campaigns
      },
      orderBy: { name: 'asc' },
    })

    return venues
  } catch (error) {
    logger.error('Error getting venues list:', error)
    throw new Error('Failed to get venues list')
  }
}
