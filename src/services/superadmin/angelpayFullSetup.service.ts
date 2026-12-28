/**
 * fullSetupAngelPayMerchant — one-shot AngelPay account setup.
 *
 * Creates, in a SINGLE Prisma interactive transaction (all-or-nothing):
 *   1. AngelPay login (AngelPayUserAccount) — new, or an existing ACTIVE one
 *   2. MerchantAccount (provider ANGELPAY), linked to the login
 *   3. VenuePaymentConfig slot assignment (fill an empty slot or replace one)
 *   4. Terminal → merchant links (optional)
 *   5. ProviderCostStructure — what the processor charges us (optional)
 *   6. VenuePricingStructure — what we charge the venue (optional)
 *   7. SettlementConfiguration per main card type (optional)
 *
 * Writes are inline (not via the per-entity service helpers) so the whole
 * thing is one transaction — some helpers open their own $transaction and
 * cannot be nested. See specs/2026-05-21-angelpay-merchant-wizard-design.md §7.
 *
 * No external/network calls happen inside the transaction.
 */
import prisma from '../../utils/prismaClient'
import AppError, { BadRequestError, ConflictError, NotFoundError, ValidationError } from '../../errors/AppError'
import logger from '../../config/logger'
import { inicioDeVigencia } from '@/utils/datetime'
import { isNumericMerchantId } from '../../lib/angelpayValidators'
import { angelPayIdentityConflict, lockAngelPayVenue } from '../../lib/angelpayIdentity'
import { AFILIACION_EN_VARIOS_SLOTS, mensajeDeSlotsRepetidos } from '../shared/slotsDeAfiliacion'
import { encryptCredentials } from './merchantAccount.service'
import { avisarFechaRepetida } from './versionesPorFecha'
import { registrarAvisoAngelPay } from './angelpayWebhookRegistration.service'
import type { FullSetupAngelPayInput } from '../../schemas/dashboard/angelpay-full-setup.schema'
import { exigirConfirmacionDePosiciones, POSICION_DESACTUALIZADA, tomarCandado, type CambioDePosicion } from '../shared/candadoDePosiciones'

const SLOT_COLUMN = {
  PRIMARY: 'primaryAccountId',
  SECONDARY: 'secondaryAccountId',
  TERTIARY: 'tertiaryAccountId',
} as const

/** «Ahora» del navegador con su reloj un poco adelantado no es una fecha futura. */
const TOLERANCIA_DE_RELOJ_MS = 5 * 60 * 1000
export const TARIFA_CON_FECHA_FUTURA = 'PRICING_EFFECTIVE_FROM_IN_FUTURE'

// Settlement configs are created per card type. OTHER is intentionally skipped.
const SETTLEMENT_CARD_TYPES = ['DEBIT', 'CREDIT', 'AMEX', 'INTERNATIONAL'] as const

export interface FullSetupAngelPayResult {
  merchantAccountId: string
  angelpayUserAccountId: string
  venuePaymentConfigUpdated: boolean
  terminalIds: string[]
  costStructureId?: string
  pricingStructureId?: string
  settlementIds: string[]
  /** True when the account ends this call with a webhook channel: it already had one (never rotated), or `input.apiKey` was provided
   * and the webhook was registered and its secret persisted. False (never throws) otherwise — see the soft-fail block below. A
   * registered webhook is NOT proof that its notices arrive. */
  webhookRegistered: boolean
  /** Why it stayed false, safe to show to the operator. Absent when `webhookRegistered` is true. */
  webhookRegistrationError?: string
  /** Candado de posiciones (tarifa al comercio, paso 1): qué posición cambió y qué se confirmó. */
  positionChanges?: CambioDePosicion[]
}

export async function fullSetupAngelPayMerchant(input: FullSetupAngelPayInput, createdBy?: string): Promise<FullSetupAngelPayResult> {
  // Fast-fail validation before opening the transaction.
  if (input.merchant.mode === 'create' && !isNumericMerchantId(input.merchant.externalMerchantId)) {
    throw new ValidationError('El ID del comercio debe contener sólo dígitos y estar entre 1 y 2147483647')
  }
  if (input.slot.mode === 'replace') {
    if (!input.slot.replacedAccountId) {
      throw new ValidationError('replacedAccountId es requerido al reemplazar un slot')
    }
    if (!input.pricing) {
      throw new ValidationError('El pricing es obligatorio al reemplazar un slot')
    }
  }
  // PRIMARY is a required column — it can never be left empty.
  if (input.slot.moveStrategy === 'vacate' && input.slot.fromSlot === 'PRIMARY') {
    throw new ValidationError('No se puede vaciar el slot PRIMARY')
  }
  // Encargo a02d12 (Codex p12-r1 #9): el paso 6 apaga HOY las tarifas vigentes de la posición. Con una tarifa nueva que empieza
  // en el futuro, la posición se quedaba sin tarifa del negocio hasta ese día (el cobro la busca por `effectiveFrom <= fecha`).
  // Programar una tarifa futura es de la pantalla de tarifas del negocio, que CIERRA la anterior en vez de apagarla.
  if (input.pricing && new Date(input.pricing.effectiveFrom).getTime() > Date.now() + TOLERANCIA_DE_RELOJ_MS) {
    throw new BadRequestError(
      'La tarifa del negocio no puede empezar en el futuro en el alta: elige hoy, o programa el cambio después desde las tarifas del negocio',
      TARIFA_CON_FECHA_FUTURA,
    )
  }

  const angelpayProvider = await prisma.paymentProvider.findUnique({ where: { code: 'ANGELPAY' } })
  if (!angelpayProvider) {
    throw new NotFoundError('PaymentProvider ANGELPAY no encontrado — ¿se corrió el seed?')
  }

  const slotColumn = SLOT_COLUMN[input.slot.accountType]
  let positionChanges: CambioDePosicion[] = []

  try {
    const result: FullSetupAngelPayResult = await prisma.$transaction(
      async tx => {
        await lockAngelPayVenue(tx, input.venueId)
        // Codex p12-r3 #3: el candado de posiciones ANTES de insertar filas que apuntan al negocio (el login, la cuenta): el
        // traslado toma este candado y luego el negocio; tomarlo después de esas inserciones podía cruzarse con él.
        await tomarCandado(tx, { venueId: input.venueId })
        // ---- 1. Login ----
        let angelpayUserAccountId: string
        if (input.login.mode === 'new') {
          const newLogin = input.login
          // Reuse a soft-deleted (venueId, email) row if one exists — a plain
          // create would otherwise hit the (venueId, email) unique constraint.
          const existingLogin = await tx.angelPayUserAccount.findUnique({
            where: { venueId_email: { venueId: input.venueId, email: newLogin.email } },
          })
          if (existingLogin) {
            if (existingLogin.status !== 'DELETED') {
              throw new ConflictError('Ya existe una cuenta AngelPay con ese correo en esta sucursal')
            }
            if (existingLogin.environment !== newLogin.environment) throw angelPayIdentityConflict()
            const reactivated = await tx.angelPayUserAccount.update({
              where: { id: existingLogin.id },
              data: {
                pin: newLogin.pin,
                status: 'ACTIVE',
                statusChangedAt: new Date(),
                statusChangedBy: createdBy ?? null,
                statusReason: null,
                lastValidationErr: null,
              },
            })
            angelpayUserAccountId = reactivated.id
          } else {
            const login = await tx.angelPayUserAccount.create({
              data: {
                venueId: input.venueId,
                email: newLogin.email,
                pin: newLogin.pin,
                environment: newLogin.environment,
                status: 'ACTIVE',
                statusChangedAt: new Date(),
                statusChangedBy: createdBy ?? null,
                createdBy: createdBy ?? null,
              },
            })
            angelpayUserAccountId = login.id
          }
        } else {
          const login = await tx.angelPayUserAccount.findUnique({
            where: { id: input.login.angelpayUserAccountId },
          })
          if (!login) throw new NotFoundError('Cuenta AngelPay no encontrada')
          if (login.venueId !== input.venueId) {
            throw new ValidationError('La cuenta AngelPay pertenece a otra sucursal')
          }
          if (login.status !== 'ACTIVE') {
            throw new ValidationError('La cuenta AngelPay seleccionada no está activa')
          }
          if (login.lastValidationErr) {
            throw new ValidationError('La cuenta AngelPay tiene un error de validación pendiente')
          }
          angelpayUserAccountId = login.id
        }

        // ---- 2. Merchant account — create a new one, or reuse an existing ----
        let merchantAccount: { id: string }
        if (input.merchant.mode === 'existing') {
          const existing = await tx.merchantAccount.findUnique({
            where: { id: input.merchant.merchantAccountId },
            include: { provider: true },
          })
          if (!existing) throw new NotFoundError('Cuenta de comercio no encontrada')
          if (existing.provider.code !== 'ANGELPAY') {
            throw new ValidationError('La cuenta de comercio seleccionada no es de AngelPay')
          }
          if (existing.angelpayUserAccountId !== angelpayUserAccountId) {
            throw new ValidationError('La cuenta de comercio pertenece a otra cuenta AngelPay')
          }
          if (!isNumericMerchantId(existing.externalMerchantId)) {
            throw new ValidationError(
              'Esta reserva aún no tiene un comercio AngelPay válido. Descúbrelo desde la terminal antes de activarla.',
            )
          }
          // A discovered merchant lands inactive (PENDING_REVIEW) — activate it
          // so it can route payments once wired into the slot.
          if (!existing.active) {
            await tx.merchantAccount.update({ where: { id: existing.id }, data: { active: true } })
          }
          merchantAccount = { id: existing.id }
        } else {
          // credentialsEncrypted is a required Json column; AngelPay auth lives
          // on the login, so we store an encrypted empty placeholder.
          merchantAccount = await tx.merchantAccount.create({
            data: {
              providerId: angelpayProvider.id,
              externalMerchantId: input.merchant.externalMerchantId,
              displayName: input.merchant.displayName,
              angelpayMerchantName: input.merchant.name,
              angelpayAffiliation: input.merchant.affiliation,
              angelpayUserAccountId,
              aggregatorId: input.aggregatorId ?? null,
              active: true,
              credentialsEncrypted: encryptCredentials({}),
            },
          })
        }

        // ---- 3. Venue payment config slot ----
        const existingConfig = await tx.venuePaymentConfig.findUnique({
          where: { venueId: input.venueId },
        })
        // Candado de posiciones (tarifa al comercio, paso 1). Sin configuración propia, crear una con sólo PRIMARY también
        // quita las cuentas que el negocio heredaba de su organización (Codex p12-r1 #3). El `pricing` de esta petición
        // cuenta como la tarifa confirmada de la posición destino; su manejo de tarifas NO cambia.
        const candado = {
          objetivo: { venueId: input.venueId },
          confirmaciones: input.positionConfirmations,
          tarifaCapturada: input.pricing ? [input.slot.accountType] : [],
        }
        if (!existingConfig) {
          if (input.slot.accountType !== 'PRIMARY') {
            throw new BadRequestError('La sucursal no tiene configuración de pagos — el primer slot debe ser PRIMARY')
          }
          positionChanges = await exigirConfirmacionDePosiciones(tx, {
            ...candado,
            siguiente: { PRIMARY: merchantAccount.id, SECONDARY: null, TERTIARY: null },
            cuentaAnteriorYaVerificada: true,
          })
          await tx.venuePaymentConfig.create({
            data: {
              venueId: input.venueId,
              primaryAccountId: merchantAccount.id,
              routingRules: {},
              preferredProcessor: 'AUTO',
            },
          })
        } else {
          const occupant = (existingConfig as Record<string, unknown>)[slotColumn] as string | null | undefined
          if (input.slot.mode === 'replace') {
            // Conditional guard — the slot must still hold the account the
            // operator saw when they chose to replace it.
            if (occupant !== input.slot.replacedAccountId) {
              throw new ConflictError('El slot cambió desde que lo viste, reintenta')
            }
          } else if (occupant) {
            throw new ConflictError(`El slot ${input.slot.accountType} ya está ocupado`)
          }
          // Point the target slot at the merchant. When the merchant is being
          // MOVED from another slot, also resolve that old slot in the SAME
          // update so the merchant never lands in two slots at once.
          const data: Record<string, string | null> = { [slotColumn]: merchantAccount.id }
          const siguiente: Partial<Record<'PRIMARY' | 'SECONDARY' | 'TERTIARY', string | null>> = {
            [input.slot.accountType]: merchantAccount.id,
          }
          if (input.slot.fromSlot && input.slot.fromSlot !== input.slot.accountType) {
            const fromColumn = SLOT_COLUMN[input.slot.fromSlot]
            // Codex p12-r1 #5: la cuenta tiene que seguir en la posición de origen que vio la pantalla.
            if ((existingConfig as Record<string, unknown>)[fromColumn] !== merchantAccount.id) {
              throw new ConflictError('La posición de origen cambió desde que la viste, reintenta', POSICION_DESACTUALIZADA)
            }
            data[fromColumn] = input.slot.moveStrategy === 'swap' ? (input.slot.replacedAccountId ?? null) : null
            siguiente[input.slot.fromSlot] = data[fromColumn]
          }
          // Codex R12-2: una afiliación ocupa UN solo slot. Un merchant `existing` puede estar ya en otro slot (o el
          // reemplazado de un swap seguir en un tercero): la configuración RESULTANTE se rechaza ANTES de escribir, con el
          // mismo código que los demás escritores; el CHECK de la base queda como respaldo de concurrencia.
          const repetidos = mensajeDeSlotsRepetidos({
            primaryAccountId: existingConfig.primaryAccountId,
            secondaryAccountId: existingConfig.secondaryAccountId,
            tertiaryAccountId: existingConfig.tertiaryAccountId,
            ...data,
          })
          if (repetidos) throw new BadRequestError(repetidos, AFILIACION_EN_VARIOS_SLOTS)
          // La cuenta anterior ya la verifica este escritor (fill = vacía, replace = `replacedAccountId`, origen arriba).
          positionChanges = await exigirConfirmacionDePosiciones(tx, { ...candado, siguiente, cuentaAnteriorYaVerificada: true })
          await tx.venuePaymentConfig.update({ where: { venueId: input.venueId }, data })
        }

        // ---- 4. Terminals ----
        const terminalIds: string[] = []
        if (input.terminalIds && input.terminalIds.length > 0) {
          for (const terminalId of new Set(input.terminalIds)) {
            const terminal = await tx.terminal.findUnique({
              where: { id: terminalId },
              select: { id: true, venueId: true, assignedMerchantIds: true },
            })
            if (!terminal) throw new BadRequestError(`Terminal ${terminalId} no encontrada`)
            if (terminal.venueId !== input.venueId) {
              throw new BadRequestError(`La terminal ${terminalId} no pertenece a esta sucursal`)
            }
            const current = terminal.assignedMerchantIds ?? []
            if (!current.includes(merchantAccount.id)) {
              await tx.terminal.update({
                where: { id: terminalId },
                data: { assignedMerchantIds: { set: [...current, merchantAccount.id] } },
              })
            }
            terminalIds.push(terminalId)
          }
        }

        // ---- 5. Cost structure (processor → us) ----
        let costStructureId: string | undefined
        if (input.cost) {
          const desde = new Date(input.cost.effectiveFrom)
          const inicio = inicioDeVigencia(desde) // el mismo día pudo guardarse antes a medianoche UTC
          const mismaFecha = { merchantAccountId: merchantAccount.id, effectiveFrom: { in: [inicio, desde] } }
          avisarFechaRepetida('costo', await tx.providerCostStructure.findFirst({ where: mismaFecha, select: { id: true } }))
          const cost = await tx.providerCostStructure.create({
            data: {
              providerId: angelpayProvider.id,
              merchantAccountId: merchantAccount.id,
              debitRate: input.cost.debitRate,
              creditRate: input.cost.creditRate,
              amexRate: input.cost.amexRate,
              internationalRate: input.cost.internationalRate,
              includesTax: input.cost.includesTax,
              taxRate: input.cost.taxRate,
              fixedCostPerTransaction: input.cost.fixedCostPerTransaction ?? null,
              monthlyFee: input.cost.monthlyFee ?? null,
              effectiveFrom: inicio,
              active: true,
            },
          })
          costStructureId = cost.id
        }

        // ---- 6. Venue pricing (us → venue) ----
        let pricingStructureId: string | undefined
        if (input.pricing) {
          // Deactivate any current pricing for this venue + accountType so the
          // new merchant in this slot does not inherit stale pricing.
          // Una programada sólo se cancela si la pantalla la avisó y sigue como la enseñó (hz:19df0a5a:D3): si queda otra, no se guarda nada.
          const vistas = input.scheduledPricingSeen ?? []
          const deLaPosicion = { venueId: input.venueId, accountType: input.slot.accountType, active: true }
          await tx.venuePricingStructure.updateMany({
            where: { ...deLaPosicion, OR: [{ effectiveFrom: { lte: new Date() }, id: { notIn: vistas.map(t => t.id) } }, ...vistas] },
            data: { active: false },
          })
          if (await tx.venuePricingStructure.count({ where: deLaPosicion })) {
            throw new ConflictError(
              'Esta posición tiene una tarifa programada que no se avisó, o que cambió mientras activabas. No se guardó nada: vuelve a tocar «Activar merchant» para revisarla. Si no sale el aviso, recarga la página.',
              'PRICING_SCHEDULED_SINCE_REVIEW',
            )
          }
          const pricing = await tx.venuePricingStructure.create({
            data: {
              venueId: input.venueId,
              accountType: input.slot.accountType,
              debitRate: input.pricing.debitRate,
              creditRate: input.pricing.creditRate,
              amexRate: input.pricing.amexRate,
              internationalRate: input.pricing.internationalRate,
              includesTax: input.pricing.includesTax,
              taxRate: input.pricing.taxRate,
              fixedFeePerTransaction: input.pricing.fixedFeePerTransaction ?? null,
              monthlyServiceFee: input.pricing.monthlyServiceFee ?? null,
              // Codex a02d12-r1: dentro de la tolerancia, la fecha del navegador adelantado se baja a «ahora» del servidor;
              // guardada tal cual, los cobros de esos segundos tampoco encontraban tarifa.
              effectiveFrom: new Date(Math.min(new Date(input.pricing.effectiveFrom).getTime(), Date.now())),
              active: true,
            },
          })
          pricingStructureId = pricing.id
          // La bitácora del candado apunta a la tarifa que se capturó aquí, no a la que tenía la posición (full-testing D4).
          for (const c of positionChanges) if (c.rate === 'CAPTURADA' && c.slot === input.slot.accountType) c.pricingId = pricing.id
        }

        // ---- 7. Settlement (one config per main card type) ----
        //
        // El cliente PUEDE pasar `settlementDaysByCard` con un valor por tipo de
        // tarjeta — caso típico: débito/crédito T+1, AMEX/Internacional T+3.
        // Para cada cardType, primero busca el override en `settlementDaysByCard`;
        // si no hay, cae al scalar `settlementDays` (compat hacia atrás).
        const settlementIds: string[] = []
        if (input.settlement) {
          const desde = new Date(input.settlement.effectiveFrom)
          const inicio = inicioDeVigencia(desde)
          const mismaFecha = { merchantAccountId: merchantAccount.id, effectiveFrom: { in: [inicio, desde] } }
          avisarFechaRepetida('plazo', await tx.settlementConfiguration.findFirst({ where: mismaFecha, select: { id: true } }))
          const byCard = input.settlement.settlementDaysByCard ?? {}
          for (const cardType of SETTLEMENT_CARD_TYPES) {
            const daysForThisCard = byCard[cardType] ?? input.settlement.settlementDays
            const s = await tx.settlementConfiguration.create({
              data: {
                merchantAccountId: merchantAccount.id,
                cardType,
                settlementDays: daysForThisCard,
                settlementDayType: input.settlement.settlementDayType,
                cutoffTime: input.settlement.cutoffTime,
                cutoffTimezone: input.settlement.cutoffTimezone,
                effectiveFrom: inicio,
                createdBy: createdBy ?? null,
              },
            })
            settlementIds.push(s.id)
          }
        }

        return {
          merchantAccountId: merchantAccount.id,
          angelpayUserAccountId,
          venuePaymentConfigUpdated: true,
          terminalIds,
          costStructureId,
          pricingStructureId,
          settlementIds,
          webhookRegistered: false,
          positionChanges,
        }
      },
      { timeout: 10_000 },
    )

    // ---- Post-transaction: AngelPay webhook auto-registration (soft-fail) ----
    // Deliberately OUTSIDE prisma.$transaction — this file's header comment
    // promises no network calls happen inside the tx. A failure here must
    // NEVER roll back or delete the merchant just created/reused above: the
    // webhook RECEIVER (angelpay-webhook.tpv.controller.ts) already returns
    // 503 for any merchant with no `angelpayWebhookSecret`, so an unregistered
    // webhook is a safe, retryable degraded state — not a setup failure. The
    // SUPERADMIN shows it on the account and can register it from there.
    try {
      await registrarAvisoAngelPay({
        merchantAccountId: result.merchantAccountId,
        apiKey: input.apiKey,
        environment: input.environment,
        actor: { staffId: createdBy },
      })
      result.webhookRegistered = true
    } catch (err: unknown) {
      // Only our own messages reach the operator: anything else (a Prisma error, say) can carry connection details.
      result.webhookRegistrationError = err instanceof AppError ? err.message : 'No se pudo registrar el aviso del banco.'
      logger.warn('AngelPay webhook not registered — merchant created OK; receiver returns 503 until provisioned', {
        merchantAccountId: result.merchantAccountId,
        motivo: result.webhookRegistrationError,
      })
    }

    logger.info('AngelPay full setup completed', {
      event: 'angelpay.full_setup',
      venueId: input.venueId,
      merchantAccountId: result.merchantAccountId,
      slot: input.slot.accountType,
      slotMode: input.slot.mode,
      webhookRegistered: result.webhookRegistered,
      positionChanges,
    })
    return result
  } catch (err: unknown) {
    // P2002 = unique constraint violation — duplicate merchant (providerId,
    // externalMerchantId, angelpayUserAccountId) or duplicate login (venueId, email).
    if (typeof err === 'object' && err !== null && (err as { code?: string }).code === 'P2002') {
      throw new ConflictError('Ya existe una cuenta con esos datos (merchant o login duplicado)')
    }
    throw err
  }
}
