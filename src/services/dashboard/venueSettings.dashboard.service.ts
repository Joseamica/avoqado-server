// src/services/dashboard/venueSettings.dashboard.service.ts

/**
 * VenueSettings Dashboard Service
 *
 * Manages venue configuration settings including TPV screen toggles,
 * inventory settings, payment options, and operational preferences.
 *
 * Pattern: HTTP-agnostic service layer (see venue.dashboard.service.ts)
 */

import prisma from '../../utils/prismaClient'
import { BadRequestError, ForbiddenError, NotFoundError } from '../../errors/AppError'
import logger from '../../config/logger'
import { logAction } from './activity-log.service'
import { VenueSettings, Prisma } from '@prisma/client'
import { fraseDelCandado } from '../../mcp/planGate'
import { modoDeLaOferta } from '../billing/nombresDeLosPlanes'
import { PLANES_LIBRES_LISTOS } from '../billing/planesLibresListos'
import { CASH_RECONCILIATION_FEATURE } from '../access/cashReconciliationAccess.service'
import { venueHasFeatureAccess } from '../access/basePlan.service'
import { withSerializableRetry } from '../../utils/serializableRetry'
import { validarAjusteDeMotivos } from '../shared/motivoDelDescuento'
import { candadoDeLaRegla } from '../shared/salidaOlvidada'

/**
 * Default settings for new venues
 * Used when VenueSettings record doesn't exist yet
 *
 * NOTE: TPV Settings (showReviewScreen, showTipScreen, etc.) have been moved
 * to per-terminal configuration in Terminal.config.settings (2025-11-29)
 */
export const DEFAULT_VENUE_SETTINGS = {
  // Operations
  autoCloseShifts: false,
  shiftDuration: 8,
  enableShifts: true, // Enable/disable shift system for venue
  cashReconciliationEnabled: false, // PRO + explicit opt-in; no current venue is activated
  requirePinLogin: true,
  // Propiedad de mesa (PRO) — apagado por default: cualquier staff con permiso
  // puede tocar cualquier mesa (conducta histórica).
  enforceTableOwnership: false,

  // Attendance — lateness detection
  // null = no venue-level override → attendance logic falls back to
  // OrganizationAttendanceConfig, then to the system default ('09:00'/30/500).
  // We DON'T hardcode '09:00'/30/500 here anymore because the venue-level
  // TpvConfig form used to silently save these defaults on every save,
  // turning inherited NULL values into accidental overrides (prod bug).
  expectedCheckInTime: null as string | null, // "HH:mm" — explicit venue override
  latenessThresholdMinutes: null as number | null, // Minutes of tolerance after expectedCheckInTime
  geofenceRadiusMeters: null as number | null, // Max distance (meters) from venue for valid clock-in

  // Auto Clock-Out (HR automation - Square-style)
  autoClockOutEnabled: false, // Enable automatic clock-out at fixed time
  autoClockOutTime: null as string | null, // "HH:mm" format - e.g., "03:00" for 3 AM
  maxShiftDurationEnabled: false, // Enable max shift duration enforcement
  maxShiftDurationHours: 12, // Max hours before auto clock-out
  salidaOlvidadaEnabled: true, // «Salida olvidada»: un turno sin salida se cierra solo al terminar su día (hz:f0a89d19:D3)
  salidaOlvidadaCorte: null as string | null, // su hora de corte «HH:mm»; null = la de fábrica (04:00)

  // Reviews
  autoReplyReviews: false,
  notifyBadReviews: true,
  badReviewThreshold: 3,
  badReviewAlertRoles: ['OWNER', 'ADMIN', 'MANAGER'],

  // Inventory
  trackInventory: false,
  lowStockAlert: true,
  lowStockThreshold: 10,
  costingMethod: 'FIFO' as const,

  // Customer features
  allowTakeout: false,
  allowDelivery: false,

  // Payment
  acceptCash: true,
  acceptCard: true,
  acceptDigitalWallet: true,
  tipSuggestions: [15, 18, 20, 25],
  paymentTiming: 'PAY_AFTER' as const,
  inventoryDeduction: 'ON_ORDER_CREATE' as const,
}

/**
 * Get venue settings by venue ID
 * Creates default settings if they don't exist
 *
 * @param venueId - Venue ID
 * @returns VenueSettings object
 */
export async function getVenueSettings(venueId: string): Promise<VenueSettings> {
  // Verify venue exists
  const venue = await prisma.venue.findUnique({
    where: { id: venueId },
    select: { id: true },
  })

  if (!venue) {
    throw new NotFoundError(`Venue with ID ${venueId} not found`)
  }

  // Try to get existing settings
  let settings = await prisma.venueSettings.findUnique({
    where: { venueId },
  })

  // Create default settings if they don't exist
  if (!settings) {
    logger.info(`Creating default VenueSettings for venue: ${venueId}`)
    settings = await prisma.venueSettings.create({
      data: {
        venueId,
        ...DEFAULT_VENUE_SETTINGS,
      },
    })
  }

  return settings
}

/**
 * El candado del conteo de efectivo. Apagado o con la v1, el de develop letra por letra (en inglés). Con planes libres, en español y con
 * el plan que la compra le vendería a ese negocio; sin uno que nombrar (la trae el gratis, o la oferta no se pudo leer), «Escríbenos».
 */
export async function mensajeCorteSinPlan(venueId: string): Promise<string> {
  if (!PLANES_LIBRES_LISTOS || (await modoDeLaOferta()) === 'CLASICO')
    return 'Cash reconciliation requires an eligible PRO plan or explicit grant.'
  const escribenos = 'El conteo de efectivo en cada corte no viene en tu plan. Escríbenos para agregarlo.'
  return fraseDelCandado(
    'CASH_RECONCILIATION',
    venueId,
    {
      conPlan: plan => (plan ? `El conteo de efectivo en cada corte es del plan ${plan}. Mejora tu plan para prenderlo.` : escribenos),
      retirada: 'El conteo de efectivo en cada corte ya no se incluye en los planes.',
      escribenos,
    },
    '',
  )
}

/**
 * Update venue settings
 * Only updates fields that are provided
 *
 * @param venueId - Venue ID
 * @param updates - Partial settings to update
 * @returns Updated VenueSettings object
 */
export async function updateVenueSettings(
  venueId: string,
  updates: Prisma.VenueSettingsUpdateInput,
  actorStaffId?: string,
  /** De dónde vino el cambio (p. ej. `mcpProvenance` del MCP): va en la MISMA entrada de bitácora, sin otra aparte. */
  procedencia?: Record<string, string>,
): Promise<VenueSettings> {
  // Verify venue exists
  const venue = await prisma.venue.findUnique({
    where: { id: venueId },
    select: { id: true },
  })

  if (!venue) {
    throw new NotFoundError(`Venue with ID ${venueId} not found`)
  }

  // Encargo f998c8: «Pedir motivo en los descuentos» + la lista del negocio. Se valida contra lo guardado (no se prende con la lista
  // vacía; prendido no se quita el último motivo) y la lista se guarda limpia (recortada, sin vacíos ni repetidos). Codex r2 #1: se
  // vuelve a validar con el candado del negocio en la misma transacción que escribe (`revalidarMotivosConCandado`): dos administradores a
  // la vez (uno prende, otro quita el último) ya no pueden dejarlo prendido sin lista.
  const tocaMotivos = 'discountReasonRequired' in updates || 'discountReasons' in updates
  // Lo que el cierre de una salida olvidada relee bajo el candado de la regla (Codex 26-nov r5 #2: también los turnos rotativos,
  // que deciden su horario). ponytail: editar el cuadrante de una persona no toma el candado; un cierre que cruce esa edición
  // queda «Salida olvidada · revisar» y el gerente lo corrige.
  const tocaSalidaOlvidada = 'salidaOlvidadaCorte' in updates || 'salidaOlvidadaEnabled' in updates || 'rotatingShiftsEnabled' in updates
  if (tocaMotivos) {
    const guardado = await prisma.venueSettings.findUnique({
      where: { venueId },
      select: { discountReasonRequired: true, discountReasons: true },
    })
    const resultado = validarAjusteDeMotivos(
      {
        ...(typeof updates.discountReasonRequired === 'boolean' ? { required: updates.discountReasonRequired } : {}),
        ...(Array.isArray(updates.discountReasons) ? { reasons: updates.discountReasons as unknown[] } : {}),
      },
      { required: guardado?.discountReasonRequired ?? false, reasons: guardado?.discountReasons ?? [] },
    )
    if (!resultado.ok) throw new BadRequestError(resultado.mensaje)
    delete updates.discountReasonRequired
    delete updates.discountReasons
    Object.assign(updates, resultado.cambios)
  }

  // Las preguntas del dueño son de Pro (founder, 25-dic-2026). Quitarlas se puede siempre, también después de bajar de plan.
  const escribePregunta = !!updates.reviewQuestion || (updates.reviewExtraQuestions as string[] | undefined)?.length
  if (escribePregunta && !(await venueHasFeatureAccess(venueId, 'GOOGLE_REVIEW_REDIRECT'))) {
    throw new ForbiddenError(
      await fraseDelCandado('GOOGLE_REVIEW_REDIRECT', venueId, {
        conPlan: plan => `Escribir tu propia pregunta es parte del plan ${plan}.`,
        retirada: 'Escribir tu propia pregunta ya no se incluye en los planes.',
        escribenos: 'Escribir tu propia pregunta no viene en tu plan. Escríbenos para agregarla.',
      }),
      'REVIEW_QUESTION_REQUIRES_PRO',
    )
  }

  // Prepare create data with defaults
  const createData: Prisma.VenueSettingsUncheckedCreateInput = {
    venueId,
    autoCloseShifts: DEFAULT_VENUE_SETTINGS.autoCloseShifts,
    shiftDuration: DEFAULT_VENUE_SETTINGS.shiftDuration,
    enableShifts: DEFAULT_VENUE_SETTINGS.enableShifts,
    cashReconciliationEnabled:
      typeof updates.cashReconciliationEnabled === 'boolean'
        ? updates.cashReconciliationEnabled
        : DEFAULT_VENUE_SETTINGS.cashReconciliationEnabled,
    requirePinLogin: DEFAULT_VENUE_SETTINGS.requirePinLogin,
    // Attendance — lateness detection
    expectedCheckInTime: DEFAULT_VENUE_SETTINGS.expectedCheckInTime,
    latenessThresholdMinutes: DEFAULT_VENUE_SETTINGS.latenessThresholdMinutes,
    // Auto Clock-Out
    autoClockOutEnabled: DEFAULT_VENUE_SETTINGS.autoClockOutEnabled,
    autoClockOutTime: DEFAULT_VENUE_SETTINGS.autoClockOutTime,
    maxShiftDurationEnabled: DEFAULT_VENUE_SETTINGS.maxShiftDurationEnabled,
    maxShiftDurationHours: DEFAULT_VENUE_SETTINGS.maxShiftDurationHours,
    salidaOlvidadaEnabled:
      typeof updates.salidaOlvidadaEnabled === 'boolean' ? updates.salidaOlvidadaEnabled : DEFAULT_VENUE_SETTINGS.salidaOlvidadaEnabled,
    salidaOlvidadaCorte:
      typeof updates.salidaOlvidadaCorte === 'string' ? updates.salidaOlvidadaCorte : DEFAULT_VENUE_SETTINGS.salidaOlvidadaCorte,
    autoReplyReviews: DEFAULT_VENUE_SETTINGS.autoReplyReviews,
    notifyBadReviews: DEFAULT_VENUE_SETTINGS.notifyBadReviews,
    badReviewThreshold: DEFAULT_VENUE_SETTINGS.badReviewThreshold,
    badReviewAlertRoles: [...DEFAULT_VENUE_SETTINGS.badReviewAlertRoles],
    trackInventory: DEFAULT_VENUE_SETTINGS.trackInventory,
    lowStockAlert: DEFAULT_VENUE_SETTINGS.lowStockAlert,
    lowStockThreshold: DEFAULT_VENUE_SETTINGS.lowStockThreshold,
    costingMethod: DEFAULT_VENUE_SETTINGS.costingMethod,
    allowTakeout: DEFAULT_VENUE_SETTINGS.allowTakeout,
    allowDelivery: DEFAULT_VENUE_SETTINGS.allowDelivery,
    acceptCash: DEFAULT_VENUE_SETTINGS.acceptCash,
    acceptCard: DEFAULT_VENUE_SETTINGS.acceptCard,
    acceptDigitalWallet: DEFAULT_VENUE_SETTINGS.acceptDigitalWallet,
    tipSuggestions: DEFAULT_VENUE_SETTINGS.tipSuggestions,
    paymentTiming: DEFAULT_VENUE_SETTINGS.paymentTiming,
    inventoryDeduction: DEFAULT_VENUE_SETTINGS.inventoryDeduction,
    googleReviewLink: (updates.googleReviewLink as string | null | undefined) ?? null,
    reviewQuestion: (updates.reviewQuestion as string | null | undefined) ?? null,
    reviewExtraQuestions: (updates.reviewExtraQuestions as string[] | undefined) ?? [],
    // TPV Settings removed - now stored per-terminal in Terminal.config.settings
    ...(typeof updates.promotionsPanelCashier === 'string' && { promotionsPanelCashier: updates.promotionsPanelCashier }),
    ...(typeof updates.promotionsPanelCustomer === 'string' && { promotionsPanelCustomer: updates.promotionsPanelCustomer }),
    // PIN de autorización de gerente. Un venue SIN fila de settings toma esta
    // rama: sin esta línea el switch se vería encendido en el dashboard y la
    // fila nacería en false — el POS nunca ofrecería el PIN.
    ...(typeof updates.managerPinOverrideEnabled === 'boolean' && { managerPinOverrideEnabled: updates.managerPinOverrideEnabled }),
    // «Corte que cuadra con el banco» (hz:80ad6cb1:D1): mismo caso; sin esta línea el primer «prender» nacía apagado.
    ...(typeof updates.corteQueCuadraEnabled === 'boolean' && { corteQueCuadraEnabled: updates.corteQueCuadraEnabled }),
    // Redondeo de efectivo: mismo caso. Un venue SIN fila toma esta rama; sin esta línea el primer cambio nacía en OFF.
    ...(typeof updates.cashRoundingMode === 'string' && { cashRoundingMode: updates.cashRoundingMode }),
    ...(typeof updates.exchangesEnabled === 'boolean' && { exchangesEnabled: updates.exchangesEnabled }),
    // Motivo en los descuentos (f998c8): un venue SIN fila toma esta rama; sin estas líneas el primer «prender» nacía apagado.
    ...(typeof updates.discountReasonRequired === 'boolean' && { discountReasonRequired: updates.discountReasonRequired }),
    ...(Array.isArray(updates.discountReasons) && { discountReasons: updates.discountReasons as string[] }),
    // «Sólo saldo a favor»: mismo caso. Un venue SIN fila toma esta rama y, sin esta línea, el primer «prender» nacía en false.
    ...(typeof updates.storeCreditOnly === 'boolean' && { storeCreditOnly: updates.storeCreditOnly }),
    // «Sólo el dueño de la mesa»: mismo caso. Sin esta línea el primer «prender» nacía en false y el POS no lo aplicaba.
    ...(typeof updates.enforceTableOwnership === 'boolean' && { enforceTableOwnership: updates.enforceTableOwnership }),
    // Interruptor de asistencia. 53 de 68 venues locales NO tienen fila: sin estas dos
    // líneas el primer "apagar" de un negocio caía en esta rama, Postgres ponía true/10 y
    // el dashboard enseñaba el valor pedido, no el guardado (auditoría Codex fase 2, P2-1).
    ...(typeof updates.attendanceEnabled === 'boolean' && { attendanceEnabled: updates.attendanceEnabled }),
    ...(typeof updates.attendanceGraceMinutes === 'number' && { attendanceGraceMinutes: updates.attendanceGraceMinutes }),
    ...(typeof updates.attendanceLateAlertEnabled === 'boolean' && { attendanceLateAlertEnabled: updates.attendanceLateAlertEnabled }),
    ...(typeof updates.rotatingShiftsEnabled === 'boolean' && { rotatingShiftsEnabled: updates.rotatingShiftsEnabled }),
  }

  const hasCashReconciliationUpdate = Object.prototype.hasOwnProperty.call(updates, 'cashReconciliationEnabled')
  if (hasCashReconciliationUpdate) {
    const requestedValue = updates.cashReconciliationEnabled === true
    // Only the OFF -> ON direction needs a paid entitlement check. OFF must remain available after
    // downgrade, and lookup failures must surface as retryable rather than masquerading as a 403.
    if (requestedValue) {
      const entitled = await venueHasFeatureAccess(venueId, CASH_RECONCILIATION_FEATURE)
      if (!entitled) {
        throw new ForbiddenError(await mensajeCorteSinPlan(venueId), 'CASH_RECONCILIATION_REQUIRES_PRO')
      }
    }

    // The read, mutation, and audit share a serializable transaction. Concurrent toggles either
    // observe the committed predecessor on retry or fail retryably; they cannot commit a stale
    // previousValue in the audit trail.
    // Redondeo de efectivo (Codex código r2 #6): si el mismo PUT trae el modo, esta rama lo guarda y retorna; sin esto el cambio de
    // modo quedaba sin bitácora. Se lee su «antes» en la misma transacción.
    const tocaRedondeo = Object.prototype.hasOwnProperty.call(updates, 'cashRoundingMode')
    // «Corte que cuadra» (hz:80ad6cb1:D1, Codex r7 #4): mismo caso que el redondeo; sin esto un PUT que lo trae junto se guardaba sin bitácora.
    const tocaCorteJunto = Object.prototype.hasOwnProperty.call(updates, 'corteQueCuadraEnabled')
    return withSerializableRetry(async tx => {
      // En fila con el guardado normal del modo (Codex código r3 #3) y del corte (Codex r8 #5: si no, dos guardados del corte leían el
      // mismo «antes» y la bitácora decía un cambio que no pasó), que toman el mismo candado.
      if (tocaRedondeo || tocaCorteJunto) await candadoDelRedondeo(tx, venueId)
      const previousSettings = await tx.venueSettings.findUnique({
        where: { venueId },
        select: {
          id: true,
          cashReconciliationEnabled: true,
          ...(tocaRedondeo && { cashRoundingMode: true }),
          ...(tocaCorteJunto && { corteQueCuadraEnabled: true }),
        },
      })
      if (tocaMotivos) await revalidarMotivosConCandado(tx, venueId, updates)
      if (tocaSalidaOlvidada) await candadoDeLaRegla(tx, venueId)

      const settings = await tx.venueSettings.upsert({
        where: { venueId },
        create: createData,
        update: updates,
      })

      await tx.activityLog.create({
        data: {
          staffId: actorStaffId ?? null,
          venueId,
          action: 'CASH_RECONCILIATION_SETTING_UPDATED',
          entity: 'VenueSettings',
          entityId: settings.id,
          data: {
            previousValue: previousSettings?.cashReconciliationEnabled ?? false,
            newValue: requestedValue,
          },
        },
      })
      if (tocaRedondeo) {
        // Misma forma que la bitácora general de abajo (`SETTINGS_UPDATED`), en la misma transacción que el cambio.
        await tx.activityLog.create({
          data: {
            staffId: actorStaffId ?? null,
            venueId,
            action: 'SETTINGS_UPDATED',
            entity: 'VenueSettings',
            entityId: venueId,
            data: {
              updatedFields: ['cashRoundingMode'],
              // Sin fila, el «antes» es el default que ven el DASHBOARD y el POS (Codex código r4 #3).
              changes: { cashRoundingMode: { from: previousSettings?.cashRoundingMode ?? 'OFF', to: updates.cashRoundingMode } },
            } as unknown as Prisma.InputJsonValue,
          },
        })
      }
      if (tocaCorteJunto) {
        await tx.activityLog.create({
          data: {
            staffId: actorStaffId ?? null,
            venueId,
            action: 'SETTINGS_UPDATED',
            entity: 'VenueSettings',
            entityId: venueId,
            data: {
              updatedFields: ['corteQueCuadraEnabled'],
              changes: {
                corteQueCuadraEnabled: { from: previousSettings?.corteQueCuadraEnabled ?? false, to: updates.corteQueCuadraEnabled },
              },
              ...procedencia,
            } as unknown as Prisma.InputJsonValue,
          },
        })
      }

      return settings
    })
  }

  const updatedFields = Object.keys(updates)
  const bitacoraDelCambio = (previous: Record<string, unknown> | null) => ({
    updatedFields,
    changes: Object.fromEntries(
      updatedFields.map(k => [k, { from: previous?.[k], to: (updates as Record<string, unknown>)[k] }]),
    ) as unknown as Prisma.InputJsonValue,
    ...procedencia,
  })

  // Redondeo de efectivo (Codex código r3 #3): el botón del DASHBOARD manda sólo el modo. Leer el «antes», guardar y escribir la
  // bitácora van en UNA transacción con el candado del negocio: dos guardados a la vez registran cada uno su «antes» real, y el cambio
  // nunca queda sin su evento (si la bitácora falla, no se guarda).
  // «Corte que cuadra» (hz:80ad6cb1:D1, Codex r7 #4) va por el mismo camino: si la bitácora falla, el switch no cambia.
  if (
    Object.prototype.hasOwnProperty.call(updates, 'cashRoundingMode') ||
    Object.prototype.hasOwnProperty.call(updates, 'corteQueCuadraEnabled')
  ) {
    const settings = await prisma.$transaction(async tx => {
      await candadoDelRedondeo(tx, venueId)
      if (tocaMotivos) await revalidarMotivosConCandado(tx, venueId, updates)
      if (tocaSalidaOlvidada) await candadoDeLaRegla(tx, venueId)
      // Sin fila, el «antes» del modo es 'OFF', el default que ven el DASHBOARD y el POS (Codex código r4 #3).
      const previous = ((await tx.venueSettings.findUnique({ where: { venueId } })) as Record<string, unknown> | null) ?? {
        cashRoundingMode: 'OFF',
        corteQueCuadraEnabled: false,
      }
      const guardado = await tx.venueSettings.upsert({ where: { venueId }, create: createData, update: updates })
      await tx.activityLog.create({
        data: {
          staffId: actorStaffId ?? null,
          venueId,
          action: 'SETTINGS_UPDATED',
          entity: 'VenueSettings',
          entityId: venueId,
          data: bitacoraDelCambio(previous) as unknown as Prisma.InputJsonValue,
        },
      })
      return guardado
    })
    logger.info(`Updated VenueSettings for venue: ${venueId}`, { updatedFields })
    return settings
  }

  // Lo de antes, para que la bitácora diga "de X a Y" y no sólo "cambió". Un venue sin fila
  // no tiene "antes": queda `undefined` y así se registra.
  const previous = (await prisma.venueSettings.findUnique({ where: { venueId } })) as Record<string, unknown> | null

  // Upsert settings (create if not exists, update if exists)
  const settings =
    tocaMotivos || tocaSalidaOlvidada
      ? await prisma.$transaction(async tx => {
          if (tocaMotivos) await revalidarMotivosConCandado(tx, venueId, updates)
          // En fila con el cierre de una salida olvidada de esta sucursal (Codex 26-nov r2 #2 y r3 #9).
          if (tocaSalidaOlvidada) await candadoDeLaRegla(tx, venueId)
          return tx.venueSettings.upsert({ where: { venueId }, create: createData, update: updates })
        })
      : await prisma.venueSettings.upsert({
          where: { venueId },
          create: createData,
          update: updates,
        })

  logger.info(`Updated VenueSettings for venue: ${venueId}`, { updatedFields })

  // Con actor: apagar la asistencia de un negocio tiene que decir QUIÉN lo hizo (Codex P3-1).
  logAction({
    staffId: actorStaffId,
    venueId,
    action: 'SETTINGS_UPDATED',
    entity: 'VenueSettings',
    entityId: venueId,
    data: bitacoraDelCambio(previous),
  })

  return settings
}

/**
 * Redondeo de efectivo (Codex código r3 #3): un candado por negocio (`pg_advisory_xact_lock`, como `revalidarMotivosConCandado`) para
 * que dos guardados del modo lean su «antes» en fila. No depende de que exista la fila (con `FOR UPDATE`, dos primeros guardados no
 * se esperarían).
 */
async function candadoDelRedondeo(tx: Prisma.TransactionClient, venueId: string) {
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`redondeo-de-efectivo:${venueId}`}, 0))::text`
}

/**
 * Encargo f998c8 (Codex r2 #1 y r3 #1): toma un candado por negocio (`pg_advisory_xact_lock`) y vuelve a validar el cambio YA
 * normalizado contra lo que hay ahora. El candado no depende de que exista la fila: con `FOR UPDATE`, dos primeros guardados al
 * mismo tiempo (sin fila) no se esperaban y podían dejar «Pedir motivo» prendido con la lista vacía. Lanza el mismo 400 en español
 * que la primera validación.
 */
async function revalidarMotivosConCandado(tx: Prisma.TransactionClient, venueId: string, updates: Prisma.VenueSettingsUpdateInput) {
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`motivos-de-descuento:${venueId}`}, 0))::text`
  const ahora = await tx.venueSettings.findUnique({
    where: { venueId },
    select: { discountReasonRequired: true, discountReasons: true },
  })
  const resultado = validarAjusteDeMotivos(
    {
      ...(typeof updates.discountReasonRequired === 'boolean' ? { required: updates.discountReasonRequired } : {}),
      ...(Array.isArray(updates.discountReasons) ? { reasons: updates.discountReasons as unknown[] } : {}),
    },
    { required: ahora?.discountReasonRequired ?? false, reasons: ahora?.discountReasons ?? [] },
  )
  if (!resultado.ok) throw new BadRequestError(resultado.mensaje)
}

// TPV Settings functions removed (2025-11-29)
// TPV settings are now stored per-terminal in Terminal.config.settings
// Use tpv.dashboard.service.ts: getTpvSettings(tpvId) and updateTpvSettings(tpvId, updates)
