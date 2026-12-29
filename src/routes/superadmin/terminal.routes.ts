import { terminalSettingsBody } from './terminal-settings.schema'
import { StaffRole, TerminalStatus, TpvCommandType } from '@prisma/client'
import { Router } from 'express'
import { authorizeRole } from '../../middlewares/authorizeRole.middleware'
import * as terminalController from '../../controllers/dashboard/terminals.superadmin.controller'
import * as migrationController from '../../controllers/dashboard/terminal-migration.controller'
import {
  migratePreflightSchema,
  migrateExecuteSchema,
  migrateStatusSchema,
  migrateCancelSchema,
  migrateDiscardSchema,
} from './terminal-migration.schemas'
import { validateRequest } from '../../middlewares/validation'
import { normalizeTerminalBrand } from '../../lib/providerDeviceCompatibility'
import { z } from 'zod'

const router = Router()

/**
 * Terminal Routes
 * Base path: /api/v1/dashboard/superadmin/terminals
 *
 * All routes require SUPERADMIN role (enforced by parent router middleware)
 */

// Validation schemas
const terminalQuerySchema = z.object({
  query: z.object({
    venueId: z.string().optional(),
    status: z.string().optional(),
    type: z.string().optional(),
  }),
})

const createTerminalSchema = z.object({
  body: z.object({
    venueId: z.string().cuid('ID de negocio inválido'),
    serialNumber: z.string().min(1, 'El número de serie es obligatorio'),
    name: z.string().min(1, 'El nombre de la terminal es obligatorio'),
    type: z.enum(['TPV_ANDROID', 'TPV_IOS', 'PRINTER_RECEIPT', 'PRINTER_KITCHEN', 'KDS']),
    // Not a strict enum: `brand` is shared with printers/KDS/tablets, which use
    // values outside the payment-hardware set (Epson, Apple, Star Micronics…).
    // Normalizing only fixes casing on the 4 payment brands (PAX/NEXGO/
    // INGENICO/VERIFONE) — see `normalizeTerminalBrand`.
    brand: z.string().optional().transform(normalizeTerminalBrand),
    model: z.string().optional(),
    assignedMerchantIds: z.array(z.string()).optional(),
    generateActivationCode: z.boolean().optional(),
    // Optional pre-configuration applied right after creation. Validated by
    // updateTpvSettings/TpvSettings shape; loose schema here keeps the route
    // tolerant to additive settings without needing route updates.
    configOverrides: z.record(z.unknown()).optional(),
    // hz:7d798c6d:D7: confirma que se desbloquea la serie de una terminal que borraron estando retirada (409 TERMINAL_SERIAL_BLOCKED).
    unblockRetiredSerial: z.boolean().optional(),
  }),
})

const updateTerminalSchema = z.object({
  params: z.object({
    terminalId: z.string().cuid('ID de terminal inválido'),
  }),
  body: z.object({
    name: z.string().optional(),
    status: z.enum(['ACTIVE', 'INACTIVE', 'MAINTENANCE', 'RETIRED']).optional(),
    assignedMerchantIds: z.array(z.string()).optional(),
    // Not a strict enum: `brand` is shared with printers/KDS/tablets, which use
    // values outside the payment-hardware set (Epson, Apple, Star Micronics…).
    // Normalizing only fixes casing on the 4 payment brands (PAX/NEXGO/
    // INGENICO/VERIFONE) — see `normalizeTerminalBrand`.
    brand: z.string().optional().transform(normalizeTerminalBrand),
    model: z.string().optional(),
    // Task 12 / validation point #3: operator confirmation flag for brand-change
    // pruning of incompatible merchants. Default false → service returns a
    // warning envelope listing the incompatible merchants instead of mutating.
    forceUnassign: z.boolean().optional(),
    // Task 54: move a terminal to a different venue. Used by the "Anexar
    // terminal existente" flow in the AngelPay wizard (a NEXGO terminal
    // physically present at venue X has to be re-registered to venue Y so it
    // pulls Y's `/tpv/terminals/:serial/config` payload on next heartbeat).
    // Service-level guard: assigned merchants are cleared on venue move
    // (cross-tenant assignments are never valid).
    venueId: z.string().cuid('ID de negocio inválido').optional(),
  }),
})

const terminalIdSchema = z.object({
  params: z.object({
    terminalId: z.string().cuid('ID de terminal inválido'),
  }),
})

// Terminal venue migration schemas live in ./terminal-migration.schemas (imported above)
// so the validation contract can be unit-tested in isolation.

// Routes

/**
 * @route   GET /api/v1/dashboard/superadmin/terminals
 * @desc    Get all terminals (cross-venue) with optional filters
 * @access  Superadmin only
 */
/**
 * POST /api/v1/dashboard/superadmin/terminals/payment-requests/:requestId/release
 * Avoqado support frees the TERMINAL (not the sale) stuck BUSY by a POS→terminal charge that never got an answer (UNKNOWN):
 * TIMED_OUT / MANUAL_RELEASE, the sale stays blocked (A6 · S6). Money-safe: a card payment closes it as COMPLETED, and any
 * money trace keeps it as it is.
 * Declared before the `/:terminalId` routes so the literal segment always wins.
 */
router.post(
  '/payment-requests/:requestId/release',
  validateRequest(
    z.object({
      params: z.object({ requestId: z.string().min(1) }),
      body: z.object({
        venueId: z.string().cuid('ID de negocio inválido'),
        // A6 · S6: el motivo es obligatorio y queda en la bitácora con quién soltó la terminal; puros espacios no cuentan.
        reason: z.string().trim().min(3, 'Escribe por qué se suelta la terminal (mínimo 3 letras)').max(300, 'Máximo 300 caracteres'),
      }),
    }),
  ),
  terminalController.releaseTerminalPaymentRequest,
)

const fleetQuerySchema = z.object({
  query: z.object({
    page: z.coerce
      .number({ invalid_type_error: 'Debe ser un número' })
      .int('Debe ser entero')
      .min(1, 'Debe ser al menos 1')
      .max(100000, 'Página fuera de rango')
      .optional(),
    pageSize: z.coerce.number({ invalid_type_error: 'Debe ser un número' }).int('Debe ser entero').min(1, 'Debe ser al menos 1').optional(),
    search: z.string().trim().max(200, 'Máximo 200 caracteres').optional(),
    statuses: z
      .string()
      .transform(value => value.split(','))
      .pipe(z.array(z.nativeEnum(TerminalStatus, { errorMap: () => ({ message: 'Estado no válido' }) })))
      .optional(),
    types: z
      .string()
      .transform(value => value.split(','))
      .pipe(z.array(z.enum(['TPV_ANDROID', 'TPV_IOS'], { errorMap: () => ({ message: 'Selecciona un tipo de TPV válido' }) })))
      .optional(),
    connection: z.enum(['all', 'online', 'offline', 'pending'], { errorMap: () => ({ message: 'Conexión no válida' }) }).optional(),
  }),
})
router.get('/fleet', validateRequest(fleetQuerySchema), terminalController.getTpvFleet)
router.post(
  '/:terminalId/command',
  validateRequest(
    terminalIdSchema.extend({
      body: z.object({
        command: z.nativeEnum(TpvCommandType, { errorMap: () => ({ message: 'Comando no válido' }) }),
        payload: z.record(z.unknown()).optional(),
      }),
    }),
  ),
  terminalController.sendCommand,
)
router.get(
  '/:terminalId/commands',
  validateRequest(
    terminalIdSchema.extend({
      query: z.object({
        page: z.coerce
          .number({ invalid_type_error: 'Debe ser un número' })
          .int('Debe ser entero')
          .min(1, 'Debe ser al menos 1')
          .max(100000, 'Página fuera de rango')
          .optional(),
      }),
    }),
  ),
  terminalController.commandHistory,
)
router.get('/:terminalId/settings', validateRequest(terminalIdSchema), terminalController.getSettings)
router.put(
  '/:terminalId/settings',
  validateRequest(terminalIdSchema.extend({ body: terminalSettingsBody })),
  terminalController.saveSettings,
)
/**
 * PUT /:terminalId/in-house-sdk — prende o apaga el SDK propio de UNA terminal (fase 3, bloque 2a).
 * El rol se exige AQUÍ: el montaje legado `/api/v1/dashboard/superadmin` sólo pide `system:manage`, que se puede delegar.
 */
router.put(
  '/:terminalId/in-house-sdk',
  authorizeRole([StaffRole.SUPERADMIN]),
  validateRequest(
    terminalIdSchema.extend({
      body: z
        .object({
          enabled: z.boolean({ invalid_type_error: 'Debe ser verdadero o falso' }),
          serialNumber: z.string().trim().min(1).max(64).optional(),
          reason: z.string().trim().min(3, 'Escribe por qué (mínimo 3 letras)').max(300).optional(),
        })
        .strict()
        .refine(b => !b.enabled || !!b.serialNumber, {
          message: 'Para prender, manda la serie que ves en la ficha',
          path: ['serialNumber'],
        }),
    }),
  ),
  terminalController.cambiarSdkPropio,
)

router.get('/', validateRequest(terminalQuerySchema), terminalController.getAllTerminals)

/**
 * @route   GET /api/v1/dashboard/superadmin/terminals/:terminalId
 * @desc    Get terminal by ID
 * @access  Superadmin only
 */
router.get('/:terminalId', validateRequest(terminalIdSchema), terminalController.getTerminalById)

/**
 * @route   POST /api/v1/dashboard/superadmin/terminals
 * @desc    Create new terminal
 * @access  Superadmin only
 */
router.post('/', validateRequest(createTerminalSchema), terminalController.createTerminal)

/**
 * @route   PATCH /api/v1/dashboard/superadmin/terminals/:terminalId
 * @desc    Update terminal
 * @access  Superadmin only
 */
router.patch('/:terminalId', validateRequest(updateTerminalSchema), terminalController.updateTerminal)

/**
 * @route   POST /api/v1/dashboard/superadmin/terminals/:terminalId/generate-activation-code
 * @desc    Generate activation code for terminal
 * @access  Superadmin only
 */
router.post('/:terminalId/generate-activation-code', validateRequest(terminalIdSchema), terminalController.generateActivationCode)

/**
 * @route   POST /api/v1/dashboard/superadmin/terminals/:terminalId/remote-activate
 * @desc    Activate a pre-registered terminal remotely, without a code
 * @access  Superadmin only
 */
router.post('/:terminalId/remote-activate', validateRequest(terminalIdSchema), terminalController.sendRemoteActivation)

/**
 * @route   POST /api/v1/dashboard/superadmin/terminals/:terminalId/migrate-preflight
 * @desc    Run read-only safety checks before migrating a terminal to another venue
 * @access  Superadmin only
 */
router.post('/:terminalId/migrate-preflight', validateRequest(migratePreflightSchema), migrationController.preflight)

/**
 * @route   POST /api/v1/dashboard/superadmin/terminals/:terminalId/migrate-execute
 * @desc    Re-parent the terminal to the destination venue and queue the factory reset
 * @access  Superadmin only
 */
router.post('/:terminalId/migrate-execute', validateRequest(migrateExecuteSchema), migrationController.execute)

/**
 * @route   GET /api/v1/dashboard/superadmin/terminals/:terminalId/migrate-status
 * @desc    Poll the status of an in-flight terminal migration
 * @access  Superadmin only
 */
router.get('/:terminalId/migrate-status', validateRequest(migrateStatusSchema), migrationController.status)

/**
 * @route   POST /api/v1/dashboard/superadmin/terminals/:terminalId/migrate-cancel
 * @desc    Cancel an in-flight migration (revert venue) while the device hasn't wiped yet
 * @access  Superadmin only
 */
router.post('/:terminalId/migrate-cancel', validateRequest(migrateCancelSchema), migrationController.cancel)

/**
 * @route   POST /api/v1/dashboard/superadmin/terminals/:terminalId/migrate-discard
 * @desc    Discard a pending wipe the device received but never executed (silent ≥ 24 h), so the terminal can be migrated again
 * @access  Superadmin only
 */
router.post('/:terminalId/migrate-discard', validateRequest(migrateDiscardSchema), migrationController.discard)

/**
 * @route   DELETE /api/v1/dashboard/superadmin/terminals/:terminalId
 * @desc    Delete terminal (only if inactive/not activated)
 * @access  Superadmin only
 */
router.delete('/:terminalId', validateRequest(terminalIdSchema), terminalController.deleteTerminal)

export default router
