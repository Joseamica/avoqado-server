import { Router, Request, Response, NextFunction } from 'express'
import { z } from 'zod'
import { checkAnyPermission, checkPermission } from '../../middlewares/checkPermission.middleware'
import { conClave } from '../../middlewares/simCustodyIdempotency.middleware'
import { validateRequest } from '../../middlewares/validation'
import * as controller from '../../controllers/dashboard/reservation.dashboard.controller'
import * as waitlistService from '../../services/dashboard/reservationWaitlist.service'
import { getReservationSettings } from '../../services/dashboard/reservationSettings.service'
import { deshacerCancelaCuentaAjena } from '../../services/reservation/checkIn.service'
import {
  getReservationsQuerySchema,
  getAvailabilityQuerySchema,
  getReservedTablesQuerySchema,
  getWaitlistQuerySchema,
  getStatsQuerySchema,
  getCalendarQuerySchema,
  createReservationBodySchema,
  updateReservationBodySchema,
  rescheduleBodySchema,
  rescheduleClassBodySchema,
  changeSpotsBodySchema,
  updateReservationSettingsBodySchema,
  removeSpecialDatesQuerySchema,
  specialDatesBodySchema,
  specialDatesPreviewBodySchema,
  addToWaitlistBodySchema,
  promoteWaitlistBodySchema,
  venueParamsSchema,
  waitlistEntryParamsSchema,
  staffScheduleParamsSchema,
  productStaffParamsSchema,
  replaceStaffScheduleBodySchema,
  replaceProductStaffBodySchema,
  depositAttemptOutcomeBodySchema,
  payBackDepositBodySchema,
  receiveDepositBodySchema,
  requestDepositBodySchema,
  undoCheckInBodySchema,
  undoNoShowBodySchema,
  resolveNoShowCorrectionBodySchema,
} from '../../schemas/dashboard/reservation.schema'
import { updateReservationBrandingSchema } from '../../schemas/dashboard/reservationBranding.schema'

// ==========================================
// RESERVATION ROUTES (Permission-gated — core Avoqado feature)
// ==========================================

const router = Router({ mergeParams: true })

// ---- List / Stats / Calendar / Availability ----

router.get(
  '/',
  checkPermission('reservations:read'),
  validateRequest(z.object({ query: getReservationsQuerySchema })),
  controller.getReservations,
)

router.get('/stats', checkPermission('reservations:read'), validateRequest(z.object({ query: getStatsQuerySchema })), controller.getStats)

router.get(
  '/calendar',
  checkPermission('reservations:read'),
  validateRequest(z.object({ query: getCalendarQuerySchema })),
  controller.getCalendar,
)

router.get(
  '/availability',
  checkPermission('reservations:read'),
  validateRequest(z.object({ query: getAvailabilityQuerySchema })),
  controller.getAvailability,
)

router.get(
  '/reserved-tables',
  checkPermission('reservations:read'),
  validateRequest(z.object({ query: getReservedTablesQuerySchema })),
  controller.getReservedTables,
)

// ---- Settings (MUST be before /:id to avoid shadowing) ----

router.get('/settings', checkPermission('reservations:read'), controller.getSettings)
router.put(
  '/settings',
  checkPermission('reservations:configure'),
  validateRequest(z.object({ body: updateReservationSettingsBodySchema })),
  controller.updateSettings,
)

// ---- El horario de una sola fecha (antes de /:id) ----

router.get('/special-dates', checkPermission('reservations:read'), controller.getSpecialDates)
router.post(
  '/special-dates/preview',
  checkPermission('reservations:configure'),
  validateRequest(z.object({ body: specialDatesPreviewBodySchema })),
  controller.previewSpecialDates,
)
router.put(
  '/special-dates',
  checkPermission('reservations:configure'),
  validateRequest(z.object({ body: specialDatesBodySchema })),
  controller.setSpecialDates,
)
router.delete(
  '/special-dates',
  checkPermission('reservations:configure'),
  validateRequest(z.object({ query: removeSpecialDatesQuerySchema })),
  controller.removeSpecialDates,
)

// ---- Branding (MUST be before /:id to avoid shadowing) ----
// GET/PUT /venues/:venueId/reservations/branding/config
router.get('/branding/config', checkPermission('reservations:read'), controller.getReservationBranding)
router.put(
  '/branding/config',
  checkPermission('reservations:configure'),
  validateRequest(updateReservationBrandingSchema),
  controller.updateReservationBranding,
)

// ---- Waitlist (MUST be before /:id to avoid shadowing) ----

router.get(
  '/waitlist',
  checkPermission('reservations:read'),
  validateRequest(z.object({ params: venueParamsSchema, query: getWaitlistQuerySchema })),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const venueId = req.params.venueId
      const entries = await waitlistService.getWaitlist(venueId, req.query.status as any)
      res.json(entries)
    } catch (error) {
      next(error)
    }
  },
)

router.post(
  '/waitlist',
  checkPermission('reservations:create'),
  validateRequest(z.object({ body: addToWaitlistBodySchema })),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const venueId = req.params.venueId
      const settings = await getReservationSettings(venueId)
      const entry = await waitlistService.addToWaitlist(venueId, req.body, settings)
      res.status(201).json(entry)
    } catch (error) {
      next(error)
    }
  },
)

router.delete(
  '/waitlist/:entryId',
  checkPermission('reservations:cancel'),
  validateRequest(z.object({ params: waitlistEntryParamsSchema })),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const venueId = req.params.venueId
      await waitlistService.removeFromWaitlist(venueId, req.params.entryId)
      res.status(204).send()
    } catch (error) {
      next(error)
    }
  },
)

router.post(
  '/waitlist/:entryId/promote',
  checkPermission('reservations:update'),
  validateRequest(z.object({ params: waitlistEntryParamsSchema, body: promoteWaitlistBodySchema })),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const venueId = req.params.venueId
      const { reservationId } = req.body
      const entry = await waitlistService.promoteWaitlistEntry(venueId, req.params.entryId, reservationId)
      res.json(entry)
    } catch (error) {
      next(error)
    }
  },
)

// ---- CRUD ----

// hz:ea4f509b:D6 (B): las 8 escrituras de una reserva aceptan `Idempotency-Key` (opcional). El POS reintenta una respuesta
// perdida con la MISMA llave y el SERVIDOR devuelve la del primer intento: un solo efecto. Sin llave, como siempre.
router.post(
  '/',
  checkPermission('reservations:create'),
  validateRequest(z.object({ body: createReservationBodySchema })),
  conClave,
  controller.createReservation,
)

// ---- Staff schedules and service mappings (MUST be before /:id) ----

router.get(
  '/staff/:staffVenueId/schedule',
  checkPermission('teams:read'),
  validateRequest(z.object({ params: staffScheduleParamsSchema })),
  controller.getStaffSchedule,
)
router.put(
  '/staff/:staffVenueId/schedule',
  checkPermission('teams:update'),
  validateRequest(z.object({ params: staffScheduleParamsSchema, body: replaceStaffScheduleBodySchema })),
  controller.replaceStaffSchedule,
)
router.get(
  '/products/:productId/staff',
  checkPermission('menu:read'),
  validateRequest(z.object({ params: productStaffParamsSchema })),
  controller.getProductStaff,
)
router.put(
  '/products/:productId/staff',
  checkPermission('menu:update'),
  validateRequest(z.object({ params: productStaffParamsSchema, body: replaceProductStaffBodySchema })),
  controller.replaceProductStaff,
)

router.get('/:id', checkPermission('reservations:read'), controller.getReservation)

router.put(
  '/:id',
  checkPermission('reservations:update'),
  validateRequest(z.object({ body: updateReservationBodySchema })),
  conClave,
  controller.updateReservation,
)

router.delete('/:id', checkPermission('reservations:cancel'), conClave, controller.deleteReservation)

// hz:0e9fdf20:D1 — pedir un anticipo. La llave va antes del permiso, para que repetir no pida otro PIN de gerente.
router.post(
  '/:id/deposit-request',
  conClave,
  checkPermission('reservations:update'),
  validateRequest(z.object({ body: requestDepositBodySchema })),
  controller.requestDeposit,
)
router.post('/:id/deposit-request/send', conClave, checkPermission('reservations:update'), controller.sendDepositLink)
router.delete('/:id/deposit-request', conClave, checkPermission('reservations:update'), controller.removeDepositRequest)
router.post('/:id/deposit-request/refund', conClave, checkPermission('reservations:cancel'), controller.refundDepositRequest)
router.post('/:id/deposit-request/keep', conClave, checkPermission('reservations:cancel'), controller.keepDeposit)
// hz:0e9fdf20:D24 — lo que se deja y se devuelve en la caja. No piden editar citas: cobra quien cobra, y devuelve quien reembolsa.
router.post(
  '/:id/deposit-request/received',
  conClave,
  checkPermission('payments:create'),
  validateRequest(z.object({ body: receiveDepositBodySchema })),
  controller.receiveDeposit,
)
router.post(
  '/:id/deposit-request/pay-back',
  conClave,
  checkPermission('payments:refund'),
  validateRequest(z.object({ body: payBackDepositBodySchema })),
  controller.payBackDeposit,
)
// No mueve dinero: lo pregunta quien ve la cita o quien lo pudo mandar, sin el PIN de un gerente. Sin `conClave`: siempre contesta lo mismo.
router.post(
  '/:id/deposit-request/attempt-outcome',
  checkAnyPermission(['reservations:read', 'payments:create', 'payments:refund']),
  validateRequest(z.object({ body: depositAttemptOutcomeBodySchema })),
  controller.depositAttemptOutcome,
)
router.post('/:id/deposit-request/settled', conClave, checkPermission('reservations:update'), controller.settleDepositRequest)

// ---- State Transitions ----

router.post('/:id/confirm', checkPermission('reservations:update'), conClave, controller.confirmReservation)
// Sin `conClave`: su llave se guarda en la propia reserva. Una respuesta guardada aparte seguía diciendo «registrada» de una llegada que ya
// se deshizo (hz:nube0000:na59c6c6).
router.post('/:id/check-in', checkPermission('reservations:update'), controller.checkInReservation)
// D16 — deshacer un check-in marcado por error (mismo permiso: es la operación inversa). Si la marcó otra persona y su cuenta está por
// cobrar, pide además el de cancelar cuentas (hz:nube0000:na59c6c6). Sin llave: la hora de la llegada que se vio (`expectedCheckedInAt`)
// ya impide deshacer dos veces, y una respuesta guardada podía ser de otra llegada.
router.post(
  '/:id/check-in/undo',
  checkPermission('reservations:update'),
  checkPermission('orders:cancel-unpaid', {
    otroPermiso: {
      permiso: 'reservations:update',
      basta: async (req: any, venueId) => {
        // Pasa sin ese permiso porque ahora no hace falta: el servicio lo vuelve a preguntar con la cuenta ya tomada.
        req.sinPermisoDeCancelarCuentas = !(await deshacerCancelaCuentaAjena({
          venueId,
          reservationId: req.params.id,
          staffId: req.authContext.userId,
        }))
        return req.sinPermisoDeCancelarCuentas
      },
    },
  }),
  validateRequest(z.object({ body: undoCheckInBodySchema })),
  controller.undoReservationCheckIn,
)
router.post('/:id/complete', checkPermission('reservations:update'), conClave, controller.completeReservation)
router.post('/:id/no-show', checkPermission('reservations:update'), conClave, controller.markNoShow)
// D4 — «Sí llegó»: deshacer un «No asistió» (panel y POS). Vista previa, corrección y «Marcar resuelto» del pendiente.
router.get('/:id/no-show/undo', checkPermission('reservations:update'), controller.previewReservationNoShowUndo)
router.post(
  '/:id/no-show/undo',
  checkPermission('reservations:update'),
  validateRequest(z.object({ body: undoNoShowBodySchema })),
  controller.undoReservationNoShow,
)
router.post(
  '/:id/no-show/undo/resolve',
  checkPermission('reservations:update'),
  validateRequest(z.object({ body: resolveNoShowCorrectionBodySchema })),
  controller.resolveReservationNoShowCorrection,
)

router.post(
  '/:id/reschedule',
  checkPermission('reservations:update'),
  validateRequest(z.object({ body: rescheduleBodySchema })),
  conClave,
  controller.rescheduleReservation,
)

router.post(
  '/:id/reschedule-class',
  checkPermission('reservations:update'),
  validateRequest(z.object({ body: rescheduleClassBodySchema })),
  controller.rescheduleClassReservation,
)

router.post(
  '/:id/spots',
  checkPermission('reservations:update'),
  validateRequest(z.object({ body: changeSpotsBodySchema })),
  controller.changeReservationSpots,
)

export default router
