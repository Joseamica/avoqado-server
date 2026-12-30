/**
 * E-commerce Merchant Service
 *
 * Manages e-commerce merchant accounts for card-not-present payments.
 * Venues can have multiple e-commerce channels (Web, App, Marketplace).
 *
 * **Architecture Decision (2025-01-13)**:
 * - EcommerceMerchant belongs to Venue (same business, different sales channel)
 * - Separate from MerchantAccount (physical terminals vs online channels)
 * - Follows industry standard: Square, Toast, Stripe, Clover
 *
 * @module services/dashboard/ecommerceMerchant
 */

import prisma from '@/utils/prismaClient'
import { Prisma } from '@prisma/client'
import { BadRequestError, ConflictError, NotFoundError, UnauthorizedError } from '@/errors/AppError'
import logger from '@/config/logger'
import { generateAPIKeys } from '@/middlewares/sdk-auth.middleware'
import { logAction } from './activity-log.service'
import { getEcommercePlatformFeeBpsDefault } from '@/services/superadmin/platformSettings.service'
import { getContext } from '@/observability/executionContext'
import { COBRO_CON_UN_NO } from '@/services/moneyCases/cobrosDeLigaSinConfirmar'
import { withDeadlockRetry, type TxConReintento } from '@/utils/serializableRetry'

// ═══════════════════════════════════════════════════════════════════════════
// TYPES
// ═══════════════════════════════════════════════════════════════════════════

export interface CreateEcommerceMerchantData {
  venueId: string
  channelName: string
  /**
   * Legal business name. Optional from the client: for Stripe Connect, Stripe
   * collects it during hosted onboarding, so the wizard only asks for
   * channelName. The service defaults this to channelName when missing.
   */
  businessName?: string
  rfc?: string
  contactEmail: string
  contactPhone?: string
  website?: string
  providerId: string
  providerCredentials: Record<string, any>
  costStructureId?: string
  pricingStructureId?: string
  webhookUrl?: string
  webhookEvents?: string[]
  dashboardUserId?: string
  active?: boolean
  sandboxMode?: boolean
}

export interface UpdateEcommerceMerchantData {
  channelName?: string
  businessName?: string
  rfc?: string
  contactEmail?: string
  contactPhone?: string
  website?: string
  providerId?: string
  providerCredentials?: Record<string, any>
  costStructureId?: string
  pricingStructureId?: string
  webhookUrl?: string
  webhookEvents?: string[]
  dashboardUserId?: string
  active?: boolean
  sandboxMode?: boolean
}

export interface ListEcommerceMerchantsFilters {
  venueId?: string
  active?: boolean
  sandboxMode?: boolean
  providerId?: string
  limit?: number
  offset?: number
}

// ═══════════════════════════════════════════════════════════════════════════
// CRUD OPERATIONS
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Creates a new e-commerce merchant account
 *
 * @param data - Merchant account creation data
 * @returns Created merchant with API keys (show secret key only once!)
 */
export async function createEcommerceMerchant(data: CreateEcommerceMerchantData) {
  // 1. Validate venue exists
  const venue = await prisma.venue.findUnique({
    where: { id: data.venueId },
    select: { id: true, name: true },
  })

  if (!venue) {
    throw new NotFoundError(`Venue with ID ${data.venueId} not found`)
  }

  // 2. Resolve the provider early so we can branch on it for the duplicate
  //    check (Stripe Connect needs idempotent behavior — see below).
  const provider = await prisma.paymentProvider.findUnique({
    where: { id: data.providerId },
    select: { id: true, code: true, name: true },
  })

  if (!provider) {
    throw new NotFoundError(`Provider with ID ${data.providerId} not found`)
  }

  // 3. Duplicate check — provider-aware.
  //
  // For STRIPE_CONNECT we keep the "one merchant per provider per venue"
  // invariant (Stripe expects a 1:1 connected account, and the wizard
  // resumes the existing row via onboardingStatus). If one already exists,
  // return it instead of erroring so clicking "Activate Stripe" repeatedly
  // is idempotent and lands the wizard back on the resume view.
  // hz:0e9fdf20:D14: sólo uno ACTIVO. El panel dice «desactiva la actual antes de onboardear una nueva»; con uno desactivado se regresaba
  // ese mismo y nunca había forma de cobrar con otra cuenta.
  //
  // For other providers (Blumon, Mercado Pago, etc.) the venue MAY want
  // multiple channels with different names (different storefronts), so
  // we enforce unique channelName per venue.
  if (provider.code === 'STRIPE_CONNECT') {
    const existingStripe = await prisma.ecommerceMerchant.findFirst({
      where: { venueId: data.venueId, providerId: data.providerId, active: true },
      include: {
        venue: { select: { id: true, name: true, slug: true } },
        provider: { select: { id: true, code: true, name: true } },
        costStructure: { select: { id: true, debitRate: true, creditRate: true } },
        pricingStructure: { select: { id: true } },
      },
    })
    if (existingStripe) {
      logger.info('Stripe Connect merchant already exists, returning existing row (idempotent create)', {
        merchantId: existingStripe.id,
        venueId: data.venueId,
        onboardingStatus: existingStripe.onboardingStatus,
      })
      return existingStripe
    }

    // Aun sin merchant de Stripe, el channelName puede chocar con otro
    // provider del mismo venue (Mercado Pago, Blumon, etc.) — el unique index
    // @@unique([venueId, channelName]) aplica cross-provider. Sin este check,
    // el create() de abajo truena con P2002 y el cliente recibe un 500 con
    // "Unique constraint failed" sin contexto útil.
    const channelCollision = await prisma.ecommerceMerchant.findFirst({
      where: { venueId: data.venueId, channelName: data.channelName },
      include: { provider: { select: { name: true } } },
    })
    if (channelCollision) {
      throw new BadRequestError(
        `Ya existe un canal con el nombre "${data.channelName}" en esta sucursal (proveedor actual: ${
          channelCollision.provider?.name ?? '—'
        }). Elige otro nombre para tu canal de Stripe.`,
      )
    }
  } else {
    const existingChannel = await prisma.ecommerceMerchant.findFirst({
      where: { venueId: data.venueId, channelName: data.channelName },
    })
    if (existingChannel) {
      throw new BadRequestError(`Ya existe un canal con el nombre "${data.channelName}" en esta sucursal. Usa un nombre diferente.`)
    }
  }

  // 4. Resolve sandbox mode.
  //
  // For Stripe Connect, the client never picks test vs live — Stripe routes
  // requests based on which API key the platform is using. Derive from the
  // STRIPE_SECRET_KEY prefix so the UI badge matches the actual environment
  // (sk_test_* → sandbox, sk_live_* → live).
  //
  // Other providers (Blumon, etc.) honor whatever the client passed.
  const isStripeConnect = provider.code === 'STRIPE_CONNECT'
  const sandboxMode = isStripeConnect ? !(process.env.STRIPE_SECRET_KEY ?? '').startsWith('sk_live_') : (data.sandboxMode ?? true)

  // 5. Generate API keys (pk_live_xxx / sk_live_xxx or pk_test_xxx / sk_test_xxx)
  const { publicKey, secretKey, secretKeyHash } = generateAPIKeys(sandboxMode)

  // 6. Resolve the platform fee default from PlatformSettings (singleton).
  //    The DB column still has a hardcoded @default(100) at the Prisma layer
  //    as a safety net, but this overrides it so Avoqado can adjust the
  //    default fee for new merchants without touching code.
  const platformFeeBpsDefault = await getEcommercePlatformFeeBpsDefault()

  // 5. Create merchant
  const merchant = await prisma.ecommerceMerchant.create({
    data: {
      venueId: data.venueId,
      channelName: data.channelName,
      businessName: data.businessName?.trim() || data.channelName,
      rfc: data.rfc,
      contactEmail: data.contactEmail,
      contactPhone: data.contactPhone,
      website: data.website,
      publicKey,
      secretKeyHash,
      providerId: data.providerId,
      providerCredentials: data.providerCredentials as Prisma.InputJsonValue,
      costStructureId: data.costStructureId,
      pricingStructureId: data.pricingStructureId,
      webhookUrl: data.webhookUrl,
      webhookEvents: data.webhookEvents || ['payment.completed', 'payment.failed'],
      dashboardUserId: data.dashboardUserId,
      active: data.active ?? true,
      sandboxMode,
      platformFeeBps: platformFeeBpsDefault,
    },
    include: {
      venue: {
        select: {
          id: true,
          name: true,
          slug: true,
        },
      },
      provider: {
        select: {
          id: true,
          code: true,
          name: true,
        },
      },
      costStructure: {
        select: {
          id: true,
          debitRate: true,
          creditRate: true,
        },
      },
      pricingStructure: {
        select: {
          id: true,
        },
      },
    },
  })

  logger.info('E-commerce merchant created', {
    merchantId: merchant.id,
    venueId: data.venueId,
    channelName: data.channelName,
    sandboxMode,
  })

  logAction({
    staffId: getContext()?.userId,
    venueId: data.venueId,
    action: 'ECOMMERCE_MERCHANT_CREATED',
    entity: 'EcommerceMerchant',
    entityId: merchant.id,
  })

  // ⚠️ SECURITY: Return plaintext secret key ONLY on creation
  // This is the ONLY time the client can see it
  return {
    ...merchant,
    secretKey, // ⚡ Show secret key only once
    secretKeyHash: undefined, // Don't expose hash
  }
}

/**
 * Lists e-commerce merchants with filtering
 *
 * @param filters - Optional filters for querying
 * @returns List of merchants (WITHOUT secret keys)
 */
export async function listEcommerceMerchants(filters: ListEcommerceMerchantsFilters = {}) {
  const { venueId, active, sandboxMode, providerId, limit = 20, offset = 0 } = filters

  const where: Prisma.EcommerceMerchantWhereInput = {}

  if (venueId) where.venueId = venueId
  if (active !== undefined) where.active = active
  if (sandboxMode !== undefined) where.sandboxMode = sandboxMode
  if (providerId) where.providerId = providerId

  const [merchants, total] = await Promise.all([
    prisma.ecommerceMerchant.findMany({
      where,
      include: {
        venue: {
          select: {
            id: true,
            name: true,
            slug: true,
          },
        },
        provider: {
          select: {
            id: true,
            code: true,
            name: true,
          },
        },
        costStructure: {
          select: {
            id: true,
            debitRate: true,
            creditRate: true,
          },
        },
        pricingStructure: {
          select: {
            id: true,
            debitRate: true,
            creditRate: true,
          },
        },
        _count: {
          select: {
            checkoutSessions: true,
          },
        },
      },
      // `id` is the TIEBREAK — without it a tie group crossing a skip/take page boundary repeats a row
      // on one page and drops another for good (Asana 1217127206664238).
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit,
      skip: offset,
    }),
    prisma.ecommerceMerchant.count({ where }),
  ])

  // ⚠️ SECURITY: Never expose secret key hashes
  const safeMerchants = merchants.map(m => ({
    ...m,
    secretKeyHash: undefined,
  }))

  return {
    merchants: safeMerchants,
    total,
    limit,
    offset,
    hasMore: offset + limit < total,
  }
}

/**
 * Gets a single e-commerce merchant by ID
 *
 * @param merchantId - E-commerce merchant ID
 * @param venueId - Optional venue ID for authorization check
 * @returns Merchant details (WITHOUT secret key)
 */
export async function getEcommerceMerchantById(merchantId: string, venueId?: string) {
  const merchant = await prisma.ecommerceMerchant.findUnique({
    where: { id: merchantId },
    include: {
      venue: {
        select: {
          id: true,
          name: true,
          slug: true,
        },
      },
      provider: {
        select: {
          id: true,
          code: true,
          name: true,
          type: true,
        },
      },
      costStructure: {
        select: {
          id: true,
          debitRate: true,
          creditRate: true,
        },
      },
      pricingStructure: {
        select: {
          id: true,
          debitRate: true,
          creditRate: true,
        },
      },
      _count: {
        select: {
          checkoutSessions: true,
        },
      },
    },
  })

  if (!merchant) {
    throw new NotFoundError(`E-commerce merchant with ID ${merchantId} not found`)
  }

  // Authorization check: if venueId provided, verify it matches
  if (venueId && merchant.venueId !== venueId) {
    throw new UnauthorizedError('Unauthorized access to this e-commerce merchant')
  }

  // ⚠️ SECURITY: Never expose secret key hash
  return {
    ...merchant,
    secretKeyHash: undefined,
  }
}

/**
 * hz:ea4f509b:D7 F1: mientras una clienta paga el anticipo de su cita (cita por pagar ESPERANDO_PAGO), su pago sólo se puede leer y
 * registrar con ESTE canal y su cuenta de Stripe. Borrarlo o cambiarle la cuenta dejaría el cobro sin cita y sin devolución.
 * ponytail: contar y luego escribir no es atómico; una liga que se abre en ese instante queda a la alerta del barrido (F1 b).
 */
export async function assertSinPagosDeReservasEnCurso(merchantId: string, accion: string): Promise<void> {
  const enCurso = await prisma.reservationCheckout.count({ where: { ecommerceMerchantId: merchantId, status: 'ESPERANDO_PAGO' } })
  if (enCurso > 0) {
    throw new BadRequestError(
      `No se puede ${accion}. Tiene ${enCurso} pago${enCurso === 1 ? '' : 's'} en línea de reservas en curso: espera a que ${
        enCurso === 1 ? 'se pague o venza su liga' : 'se paguen o venzan sus ligas'
      } e inténtalo de nuevo.`,
    )
  }
}

/**
 * hz:ea4f509b:D7 H2/J1: una reserva que ata su canal: su anticipo se cobró (y quizá se devolvió, se retuvo o está en disputa), su
 * devolución sigue viva, o se le emitió una liga de pago, en cualquier estado del anticipo (también EXPIRED: el vencimiento local no
 * le pregunta a Stripe y esa liga pudo cobrarse; un cobro tardío se devuelve con este canal). Una reserva sin liga y sin dinero no ata
 * el canal (al borrarlo, sólo se queda sin canal).
 */
export const RESERVA_QUE_ATA_EL_CANAL: Prisma.ReservationWhereInput = {
  OR: [
    { depositStatus: { in: ['PAID', 'REFUNDED', 'FORFEITED', 'DISPUTED'] } },
    { refundStatus: { in: ['PENDING', 'FAILED'] } },
    { checkoutSessionId: { not: null } },
  ],
}

/**
 * hz:ea4f509b:D7 G1/H2/J1: las reservas que atan este canal. Mientras exista una, el canal es historial: su devolución, su disputa o
 * su cobro tardío necesitan la cuenta que cobró. UNA regla para el borrado del panel, el cambio de su cuenta, el borrado del SUPERADMIN y
 * la vista previa de «Borrar provider»; junto con las citas por pagar en curso (`assertSinPagosDeReservasEnCurso`).
 */
export const reservasDelCanal = (merchantId: string) =>
  prisma.reservation.count({ where: { ecommerceMerchantId: merchantId, ...RESERVA_QUE_ATA_EL_CANAL } })

/**
 * El borrado de un canal de cobro, el mismo para el panel y el SUPERADMIN (hz:3e3883b6:D4). 🔴 `revisar` corre con sus sesiones y el canal ya
 * tomados: un pago que se abre o se cobra en ese instante termina antes (y se cuenta) o espera y ya no encuentra su sesión, así que no se
 * manda. Contar por fuera dejaba que el borrado se llevara un cobro en camino. Primero las sesiones, como el cobro, para no trabarse.
 */
export const borrarCanalDeCobro = (merchantId: string, revisar: (tx: TxConReintento) => Promise<void>) =>
  withDeadlockRetry(
    async tx => {
      await tx.$executeRaw`SELECT 1 FROM "CheckoutSession" WHERE "ecommerceMerchantId" = ${merchantId} ORDER BY "id" FOR UPDATE`
      await tx.$executeRaw`SELECT 1 FROM "EcommerceMerchant" WHERE "id" = ${merchantId} FOR UPDATE`
      await revisar(tx)
      await tx.ecommerceMerchant.delete({ where: { id: merchantId } })
    },
    { etiqueta: 'borrarCanalDeCobro' },
  )

/** La cuenta de Stripe de un canal (la que leen el cobro y la devolución). */
const cuentaDeStripe = (credenciales: unknown) => (credenciales as { connectAccountId?: string } | null)?.connectAccountId ?? null

/**
 * Updates an e-commerce merchant
 *
 * @param merchantId - E-commerce merchant ID
 * @param data - Update data
 * @param venueId - Optional venue ID for authorization check
 * @returns Updated merchant
 */
export async function updateEcommerceMerchant(merchantId: string, data: UpdateEcommerceMerchantData, venueId?: string) {
  // 1. Verify merchant exists
  const existing = await prisma.ecommerceMerchant.findUnique({
    where: { id: merchantId },
    select: { id: true, venueId: true, channelName: true, providerId: true, providerCredentials: true },
  })

  if (!existing) {
    throw new NotFoundError(`E-commerce merchant with ID ${merchantId} not found`)
  }

  // 2. Authorization check
  if (venueId && existing.venueId !== venueId) {
    throw new UnauthorizedError('Unauthorized access to this e-commerce merchant')
  }

  // D7 F1: cambiar de proveedor o de cuenta de Stripe con citas por pagar abiertas las dejaría sin cómo leer su pago.
  const cambiaDeCuenta =
    (data.providerId !== undefined && data.providerId !== existing.providerId) ||
    (data.providerCredentials !== undefined && cuentaDeStripe(data.providerCredentials) !== cuentaDeStripe(existing.providerCredentials))
  if (cambiaDeCuenta) {
    await assertSinPagosDeReservasEnCurso(merchantId, 'cambiar la cuenta de cobro de este canal')
    // hz:0e9fdf20:D14: lo ya cobrado sólo se devuelve con la cuenta que cobró (la nueva no conoce esos pagos). Un canal desactivado sí devuelve.
    const reservas = await reservasDelCanal(merchantId)
    if (reservas > 0) {
      throw new ConflictError(
        `No se puede cambiar la cuenta de cobro de este canal: tiene ${reservas} reservaci${reservas === 1 ? 'ón' : 'ones'} con anticipo en línea (se necesita para devolverlo). Para cobrar con otra cuenta, desactiva éste y crea otro canal.`,
        'ECOMMERCE_MERCHANT_HAS_RESERVATIONS',
      )
    }
  }

  // 3. If changing channelName, check uniqueness
  if (data.channelName && data.channelName !== existing.channelName) {
    const duplicate = await prisma.ecommerceMerchant.findFirst({
      where: {
        venueId: existing.venueId,
        channelName: data.channelName,
        id: { not: merchantId }, // Exclude current merchant
      },
    })

    if (duplicate) {
      throw new BadRequestError(`Ya existe un canal con el nombre "${data.channelName}" en esta sucursal. Usa un nombre diferente.`)
    }
  }

  // 4. Build update data
  const updateData: Prisma.EcommerceMerchantUpdateInput = {}

  if (data.channelName !== undefined) updateData.channelName = data.channelName
  if (data.businessName !== undefined) updateData.businessName = data.businessName
  if (data.rfc !== undefined) updateData.rfc = data.rfc
  if (data.contactEmail !== undefined) updateData.contactEmail = data.contactEmail
  if (data.contactPhone !== undefined) updateData.contactPhone = data.contactPhone
  if (data.website !== undefined) updateData.website = data.website
  if (data.providerId !== undefined) {
    updateData.provider = { connect: { id: data.providerId } }
  }
  if (data.providerCredentials !== undefined) {
    updateData.providerCredentials = data.providerCredentials as Prisma.InputJsonValue
  }
  if (data.costStructureId !== undefined) {
    updateData.costStructure = data.costStructureId ? { connect: { id: data.costStructureId } } : { disconnect: true }
  }
  if (data.pricingStructureId !== undefined) {
    updateData.pricingStructure = data.pricingStructureId ? { connect: { id: data.pricingStructureId } } : { disconnect: true }
  }
  if (data.webhookUrl !== undefined) updateData.webhookUrl = data.webhookUrl
  if (data.webhookEvents !== undefined) updateData.webhookEvents = data.webhookEvents
  if (data.dashboardUserId !== undefined) {
    updateData.dashboardUser = data.dashboardUserId ? { connect: { id: data.dashboardUserId } } : { disconnect: true }
  }
  if (data.active !== undefined) updateData.active = data.active
  if (data.sandboxMode !== undefined) updateData.sandboxMode = data.sandboxMode

  // 5. Update merchant
  const updated = await prisma.ecommerceMerchant.update({
    where: { id: merchantId },
    data: updateData,
    include: {
      venue: { select: { id: true, name: true, slug: true } },
      provider: { select: { id: true, code: true, name: true } },
      costStructure: { select: { id: true, debitRate: true, creditRate: true } },
      pricingStructure: { select: { id: true } },
    },
  })

  logger.info('E-commerce merchant updated', {
    merchantId,
    venueId: existing.venueId,
  })

  logAction({
    staffId: getContext()?.userId,
    venueId: existing.venueId,
    action: 'ECOMMERCE_MERCHANT_UPDATED',
    entity: 'EcommerceMerchant',
    entityId: merchantId,
  })

  return {
    ...updated,
    secretKeyHash: undefined,
  }
}

/**
 * Toggles e-commerce merchant active status
 *
 * @param merchantId - E-commerce merchant ID
 * @param active - New active status
 * @param venueId - Optional venue ID for authorization check
 * @returns Updated merchant
 */
export async function toggleEcommerceMerchantStatus(merchantId: string, active: boolean, venueId?: string) {
  // Verify merchant exists and authorize
  const existing = await prisma.ecommerceMerchant.findUnique({
    where: { id: merchantId },
    select: { id: true, venueId: true, active: true },
  })

  if (!existing) {
    throw new NotFoundError(`E-commerce merchant with ID ${merchantId} not found`)
  }

  if (venueId && existing.venueId !== venueId) {
    throw new UnauthorizedError('Unauthorized access to this e-commerce merchant')
  }

  const updated = await prisma.ecommerceMerchant.update({
    where: { id: merchantId },
    data: { active },
    select: {
      id: true,
      active: true,
      channelName: true,
    },
  })

  logger.info('E-commerce merchant status toggled', {
    merchantId,
    active,
  })

  // hz:5889992b:D1: apagar un canal detiene sus ligas de pago; que quede quién lo hizo.
  logAction({
    staffId: getContext()?.userId,
    venueId: existing.venueId,
    action: 'ECOMMERCE_MERCHANT_UPDATED',
    entity: 'EcommerceMerchant',
    entityId: merchantId,
    data: { activeBefore: existing.active, active },
  })

  return updated
}

/**
 * Regenerates API keys for an e-commerce merchant
 * ⚠️ WARNING: This invalidates old keys - all clients must update!
 *
 * @param merchantId - E-commerce merchant ID
 * @param venueId - Optional venue ID for authorization check
 * @returns New keys (show secret key only once!)
 */
export async function regenerateAPIKeys(merchantId: string, venueId?: string) {
  // 1. Verify merchant exists and authorize
  const existing = await prisma.ecommerceMerchant.findUnique({
    where: { id: merchantId },
    select: { id: true, venueId: true, sandboxMode: true },
  })

  if (!existing) {
    throw new NotFoundError(`E-commerce merchant with ID ${merchantId} not found`)
  }

  if (venueId && existing.venueId !== venueId) {
    throw new UnauthorizedError('Unauthorized access to this e-commerce merchant')
  }

  // 2. Generate new keys
  const { publicKey, secretKey, secretKeyHash } = generateAPIKeys(existing.sandboxMode)

  // 3. Update merchant
  const updated = await prisma.ecommerceMerchant.update({
    where: { id: merchantId },
    data: {
      publicKey,
      secretKeyHash,
    },
    select: {
      id: true,
      publicKey: true,
      channelName: true,
      sandboxMode: true,
    },
  })

  logger.warn('⚠️ API keys regenerated - old keys are now INVALID', {
    merchantId,
    venueId: existing.venueId,
  })

  // ⚠️ SECURITY: Return plaintext secret key ONLY once
  return {
    ...updated,
    secretKey, // ⚡ Show new secret key only once
  }
}

/**
 * Updates the platform fee (Avoqado's margin) on an e-commerce merchant.
 *
 * Range validation is in the controller — this only does ownership/existence
 * checks and the update. Caller is responsible for SUPERADMIN authorization
 * (route middleware enforces it).
 *
 * @param merchantId - E-commerce merchant ID
 * @param venueId - Venue ID for authorization scope (must match merchant)
 * @param platformFeeBps - New fee in basis points (integer, 0-3000)
 */
export async function updatePlatformFeeBps(merchantId: string, venueId: string, platformFeeBps: number) {
  const existing = await prisma.ecommerceMerchant.findUnique({
    where: { id: merchantId },
    select: { id: true, venueId: true, channelName: true, platformFeeBps: true },
  })

  if (!existing) throw new NotFoundError(`E-commerce merchant with ID ${merchantId} not found`)
  if (existing.venueId !== venueId) throw new UnauthorizedError('Unauthorized access to this e-commerce merchant')

  const updated = await prisma.ecommerceMerchant.update({
    where: { id: merchantId },
    data: { platformFeeBps },
    select: { id: true, channelName: true, platformFeeBps: true },
  })

  logger.info('Platform fee updated for e-commerce merchant', {
    merchantId,
    venueId,
    oldFeeBps: existing.platformFeeBps,
    newFeeBps: platformFeeBps,
  })

  logAction({
    staffId: getContext()?.userId,
    venueId,
    action: 'ECOMMERCE_MERCHANT_PLATFORM_FEE_UPDATED',
    entity: 'EcommerceMerchant',
    entityId: merchantId,
    data: { oldFeeBps: existing.platformFeeBps, newFeeBps: platformFeeBps } as Prisma.InputJsonValue,
  })

  return updated
}

/**
 * Deletes an e-commerce merchant
 * ⚠️ CASCADE: Also deletes all checkout sessions
 *
 * @param merchantId - E-commerce merchant ID
 * @param venueId - Optional venue ID for authorization check
 */
export async function deleteEcommerceMerchant(merchantId: string, venueId?: string) {
  // 1. Verify merchant exists and authorize
  const existing = await prisma.ecommerceMerchant.findUnique({
    where: { id: merchantId },
    select: {
      id: true,
      venueId: true,
      channelName: true,
      chargesEnabled: true,
      onboardingStatus: true,
      provider: { select: { code: true } },
    },
  })

  if (!existing) {
    throw new NotFoundError(`E-commerce merchant with ID ${merchantId} not found`)
  }

  if (venueId && existing.venueId !== venueId) {
    throw new UnauthorizedError('Unauthorized access to this e-commerce merchant')
  }

  // 2. Soft-delete gate for Stripe Connect.
  //
  // If a Stripe Connect account is fully onboarded (charges enabled) we refuse
  // hard delete: there's a live `acct_*` in Stripe that can still receive
  // disputes, chargebacks and payouts. Hard-deleting our row would orphan it.
  //
  // The OWNER should use the "Desactivar" flow (toggle endpoint sets
  // active=false) which pauses operations but preserves the Stripe account
  // and audit trail. Permanent removal requires SUPERADMIN offboarding via
  // /superadmin/stripe-connect/offboard (which also surfaces disputes /
  // refunds / paid deposits that need attention first).
  if (existing.provider?.code === 'STRIPE_CONNECT' && existing.chargesEnabled) {
    throw new BadRequestError(
      'Esta cuenta de Stripe ya está activa y procesando pagos. No se puede eliminar directamente. Usa "Desactivar" para pausar el canal — para eliminarla permanentemente contacta a soporte (requiere offboarding de Stripe).',
    )
  }

  // 3. Check for blockers (FK constraints). Active checkout sessions are
  // payments in progress — blocking is obvious. Payment links also reference
  // the merchant and the Prisma relation is Restrict by default, so they too
  // need to be cleaned up first.
  const [linkedPaymentLinks, onlineOrderCharges, reservas] = await Promise.all([
    prisma.paymentLink.count({ where: { ecommerceMerchantId: merchantId } }),
    // Pedidos en línea fase 2 (M1): cada cobro con tarjeta guarda su comercio (Restrict) para capturar, liberar y devolver.
    prisma.onlineOrderCharge.count({ where: { ecommerceMerchantId: merchantId } }),
    reservasDelCanal(merchantId),
  ])

  if (linkedPaymentLinks > 0) {
    throw new BadRequestError(
      `No se puede eliminar este canal: tiene ${linkedPaymentLinks} liga${linkedPaymentLinks === 1 ? '' : 's'} de pago asociada${
        linkedPaymentLinks === 1 ? '' : 's'
      }. Archívalas o elimínalas desde "Ligas de pago" primero.`,
    )
  }

  if (onlineOrderCharges > 0) {
    throw new ConflictError(
      `No se puede eliminar este canal: tiene ${onlineOrderCharges} cobro${onlineOrderCharges === 1 ? '' : 's'} de pedidos en línea con tarjeta (se necesitan para devolverlos). Usa "Desactivar" para pausar el canal.`,
      'ECOMMERCE_MERCHANT_HAS_ONLINE_ORDER_CHARGES',
    )
  }

  if (reservas > 0) {
    throw new ConflictError(
      `No se puede eliminar este canal: tiene ${reservas} reservaci${reservas === 1 ? 'ón' : 'ones'} con anticipo en línea (se necesita para devolverlo). Usa "Desactivar" para pausar el canal.`,
      'ECOMMERCE_MERCHANT_HAS_RESERVATIONS',
    )
  }

  await assertSinPagosDeReservasEnCurso(merchantId, 'eliminar este canal')

  // 4. Delete merchant (cascade will delete remaining non-active checkout sessions)
  await borrarCanalDeCobro(merchantId, async tx => {
    // hz:3e3883b6:D4: el borrado se lleva la sesión, y con ella lo único con qué encontrar un cobro que entró o puede entrar. 🔴 Una sola
    // lectura: en dos, un pago que pasa de abierto a cobrando se escapa de ambas. Cuenta aunque soporte ya haya cerrado su caso, porque una
    // ficha se paga días después; el canal se desactiva, como con sus ventas y reservas (docs/audit/2026-12-29-cobro-directo-sin-venta/direccion.md).
    const sinTerminar = {
      ecommerceMerchantId: merchantId,
      OR: [
        { status: { in: ['PENDING', 'PROCESSING', 'CHARGING'] } },
        { status: { notIn: [...COBRO_CON_UN_NO] }, paymentId: null, chargeReviewAt: { not: null } }, // lo mismo que revisa el repaso
      ],
    } satisfies Prisma.CheckoutSessionWhereInput
    const activeSessions = await tx.checkoutSession.count({ where: sinTerminar })
    if (activeSessions > 0) {
      // Con su tipo escrito: el compilador del build (TypeScript 5.8) no lo deduce dentro de `count`, aunque el del typecheck (7) sí.
      const porAclarar: Prisma.CheckoutSessionWhereInput = {
        OR: [{ status: 'CHARGING' }, { status: { not: 'PROCESSING' }, chargeReviewAt: { not: null } }],
      }
      const sinAclarar = await tx.checkoutSession.count({ where: { AND: [sinTerminar, porAclarar] } })
      if (sinAclarar > 0) {
        throw new ConflictError(
          `No se puede eliminar este canal: tiene ${sinAclarar} cobro${sinAclarar === 1 ? '' : 's'} sin aclarar (se necesita para encontrarlo${sinAclarar === 1 ? '' : 's'}). Usa "Desactivar" para pausar el canal.`,
          'ECOMMERCE_MERCHANT_HAS_UNCONFIRMED_CHARGES',
        )
      }
      throw new BadRequestError(
        `No se puede eliminar este canal: tiene ${activeSessions} sesi${activeSessions === 1 ? 'ón' : 'ones'} de pago activa${
          activeSessions === 1 ? '' : 's'
        }. Cancela esas sesiones e inténtalo de nuevo.`,
      )
    }

    // hz:866db0a4:D5: sin el canal, sus cobros ya no se pueden devolver a la tarjeta (la llave es SetNull: se borraría sin avisar).
    const cobros = await tx.payment.count({ where: { ecommerceMerchantId: merchantId } })
    if (cobros > 0) {
      throw new ConflictError(
        `No se puede eliminar este canal: tiene ${cobros} cobro${cobros === 1 ? '' : 's'} en línea (se necesitan para devolverlos). Usa "Desactivar" para pausar el canal.`,
        'ECOMMERCE_MERCHANT_HAS_PAYMENTS',
      )
    }
  })

  logger.warn('E-commerce merchant deleted', {
    merchantId,
    venueId: existing.venueId,
    channelName: existing.channelName,
  })

  logAction({
    staffId: getContext()?.userId,
    venueId: existing.venueId,
    action: 'ECOMMERCE_MERCHANT_DELETED',
    entity: 'EcommerceMerchant',
    entityId: merchantId,
  })

  return { success: true, merchantId }
}

// ═══════════════════════════════════════════════════════════════════════════
// UTILITY FUNCTIONS
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Gets API keys for an e-commerce merchant (publicKey only, secret is masked)
 *
 * @param merchantId - E-commerce merchant ID
 * @param venueId - Optional venue ID for authorization check
 * @returns Public key and masked secret key
 */
export async function getAPIKeys(merchantId: string, venueId?: string) {
  const merchant = await prisma.ecommerceMerchant.findUnique({
    where: { id: merchantId },
    select: {
      id: true,
      venueId: true,
      publicKey: true,
      sandboxMode: true,
      channelName: true,
    },
  })

  if (!merchant) {
    throw new NotFoundError(`E-commerce merchant with ID ${merchantId} not found`)
  }

  if (venueId && merchant.venueId !== venueId) {
    throw new UnauthorizedError('Unauthorized access to this e-commerce merchant')
  }

  // ⚠️ SECURITY: Never return actual secret key after creation
  const maskedSecretKey = merchant.sandboxMode ? 'sk_test_••••••••••••••••' : 'sk_live_••••••••••••••••'

  return {
    publicKey: merchant.publicKey,
    secretKey: maskedSecretKey,
    sandboxMode: merchant.sandboxMode,
    channelName: merchant.channelName,
  }
}
