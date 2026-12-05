/**
 * Mobile Cash Drawer Controller
 *
 * Handles cash drawer session management for POS mobile apps.
 */

import { NextFunction, Request, Response } from 'express'
import * as cashDrawerService from '../../services/mobile/cash-drawer.mobile.service'
import { centavosDelRetiro } from '../../lib/llaveDelRetiro'
import { BadRequestError, ConflictError } from '../../errors/AppError'
import { pideDiaDeNegocio } from '../../utils/diaDeNegocio'
import logger from '../../config/logger'
import { resolveUserRoleForVenue } from '../../middlewares/checkPermission.middleware'

/**
 * Get current open cash drawer session
 * @route GET /api/v1/mobile/venues/:venueId/cash-drawer/current
 */
export const getCurrent = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { venueId } = req.params
    const session = await cashDrawerService.getCurrentSession(venueId, (req as any).puedeVerEsperado === true)

    return res.json({
      success: true,
      data: session,
    })
  } catch (error) {
    next(error)
  }
}

/**
 * 🔴 EL CÓDIGO DE UN MOVIMIENTO IDEMPOTENTE: 201 si se creó, 200 si YA ESTABA.
 *
 * Cuando el POS manda `localId` y la respuesta anterior se perdió, el reintento no crea
 * nada: se le devuelve el movimiento original. Decir 201 ("Created") ahí sería mentir sobre
 * lo único que el cajero necesita saber —si su retiro se registró una vez o dos—, y es la
 * señal que un operador ve en el log cuando investiga un descuadre.
 *
 * Por qué es SEGURO y no rompe a nadie:
 *   · Una app ya distribuida NO manda `localId`, así que jamás toma la rama del reintento:
 *     sigue recibiendo el mismo 201 de siempre, bit por bit.
 *   · Los dos clientes tratan cualquier 2xx como éxito (Android `code in 200..299`; iOS su
 *     `APIClient` genérico), así que una app nueva con llave tampoco se rompe.
 *   · El CUERPO es idéntico en los dos casos (el evento, con su `localId`), así que un
 *     cliente que ignore el código se comporta correctamente igual.
 *
 * Referencia: Stripe reproduce el código original de una petición idempotente porque
 * almacena la respuesta entera; nosotros no guardamos respuestas, así que el estado es la
 * forma barata y honesta de distinguir "lo creé" de "ya estaba". Square responde 200 a todo.
 * La regla es la MISMA en `pay-in`, `pay-out` y —desde la Task 8b N1— en `open`: un reintento con la
 * misma `localId` devuelve la caja que YA estaba, con 200.
 */
const idempotentStatus = (created: boolean) => (created ? 201 : 200)

/**
 * Open a new cash drawer session
 * @route POST /api/v1/mobile/venues/:venueId/cash-drawer/open
 */
export const openSession = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { venueId } = req.params
    const staffId = req.authContext?.userId || ''
    // `localId` y `openedAt` son ADITIVOS (Task 8b N1): llave idempotente de la apertura y hora REAL del
    // aparato. Van crudos al servicio, que los valida (400) — igual que `localId` en pay-in/pay-out.
    const { startingAmount, deviceName, staffName, localId, openedAt } = req.body

    if (startingAmount === undefined || startingAmount === null) {
      return res.status(400).json({ success: false, message: 'startingAmount es requerido' })
    }

    const session = await cashDrawerService.openSession(
      {
        venueId,
        staffId,
        staffName: staffName || 'Staff',
        startingAmount: Number(startingAmount),
        deviceName,
        localId,
        openedAt,
      },
      (req as any).puedeVerEsperado === true,
    )

    // 201 si esta apertura creó la caja; 200 si era un reintento y la caja YA estaba (ver `idempotentStatus`).
    return res.status(idempotentStatus(!session.reintento)).json({ success: true, data: session })
  } catch (error) {
    next(error)
  }
}

/**
 * Add pay-in event
 * @route POST /api/v1/mobile/venues/:venueId/cash-drawer/pay-in
 */
export const payIn = async (req: Request, res: Response, next: NextFunction) => {
  // Encargo 921513 (Codex r4/r5): la llegada se toma al ENTRAR, antes de cualquier consulta: es el ancla de «llegada − espera».
  const llegada = new Date()
  try {
    const { venueId } = req.params
    const staffId = req.authContext?.userId || ''
    const { amount, note, staffName, localId } = req.body

    if (!amount || amount <= 0) {
      return res.status(400).json({ success: false, message: 'amount es requerido y debe ser mayor a 0' })
    }

    const { event, created } = await cashDrawerService.payIn({
      venueId,
      staffId,
      staffName: staffName || 'Staff',
      amount: Number(amount),
      note,
      localId,
      sessionId: typeof req.body.sessionId === 'string' ? req.body.sessionId : null,
      // Encargo 921513: la hora del aparato (ISO o epoch ms) y cuánto esperó en su cola; el servicio la acota a la vida de la caja.
      createdAt: typeof req.body.createdAt === 'string' || typeof req.body.createdAt === 'number' ? req.body.createdAt : null,
      edadMs: typeof req.body.edadMs === 'number' ? req.body.edadMs : undefined,
      llegada,
      // na7ab987: quién lo hizo en el aparato (la cola sin red) y la sesión que sube; quién firma lo decide el servicio.
      autorDelAparato: req.body.staffId,
      sid: req.authContext?.sid,
    })

    return res.status(idempotentStatus(created)).json({ success: true, data: event })
  } catch (error) {
    next(error)
  }
}

/**
 * Atajo ANTES del permiso `cash-drawer:pay-out`: si el retiro de esta llave ya está registrado, se reconoce con 200
 * (como siempre en un reintento) sin pedir autorización. Reconocer lo ya registrado no puede depender de que la
 * autorización del gerente siga viva (venció, o apagaron el interruptor): el dinero ya salió del cajón y el POS
 * tiene que poder cerrar su cola. `authorizedBy: null` porque aquí nadie autoriza nada.
 */
export const devolverRetiroYaRegistrado = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { venueId } = req.params
    let localId: string | null = null
    try {
      localId = cashDrawerService.normalizeLocalId(req.body?.localId)
    } catch {
      localId = null // llave inservible: sigue la cadena normal, que decide (403 o 400)
    }
    if (!localId) return next()

    const event = await cashDrawerService.buscarRetiroPorLlave(venueId, localId)
    if (!event) return next()

    return res.status(200).json({ success: true, data: event, authorizedBy: null })
  } catch (error) {
    return next(error)
  }
}

/**
 * Add pay-out event
 *
 * 🔴 Concepto (H12): el SERVIDOR lo exige SÓLO cuando el retiro viene autorizado con PIN de gerente
 * (`authContext.overrideAuthorizedBy`): ahí la nota es lo que explica por qué un cajero sacó dinero. Sin autorizador
 * (gerente o dueño con su propia sesión) sigue opcional: las apps viejas de gerentes mandan retiros sin nota (155 en
 * 90 días) y rechazarlos les trabaría la cola. Va ANTES de crear la fila y después del consumo del token; el token
 * atado es reusable, así que este 400 no lo quema.
 *
 * 🔴 Importe (H2): `cents` es el mismo número del que sale la llave atada (`ponerLlaveDelRetiro`); se guarda `cents / 100`.
 * @route POST /api/v1/mobile/venues/:venueId/cash-drawer/pay-out
 */
export const payOut = async (req: Request, res: Response, next: NextFunction) => {
  // Encargo 921513 (Codex r4/r5): la llegada se toma al ENTRAR, antes de cualquier consulta: es el ancla de «llegada − espera».
  const llegada = new Date()
  try {
    const { venueId } = req.params
    const staffId = req.authContext?.userId || ''
    const { amount, note, staffName, localId } = req.body

    const cents = centavosDelRetiro(amount)
    if (cents === null) {
      return res.status(400).json({ success: false, message: 'amount es requerido y debe ser mayor a 0' })
    }

    const autorizo = (req as any).authContext?.overrideAuthorizedBy ?? null
    if (autorizo && !(typeof note === 'string' && note.trim().length > 0)) {
      throw new BadRequestError('El retiro necesita un concepto.', 'CONCEPTO_REQUERIDO')
    }

    const { event, created, authorizedBy } = await cashDrawerService.payOut({
      venueId,
      staffId,
      staffName: staffName || 'Staff',
      amount: cents / 100,
      note,
      localId,
      sessionId: typeof req.body.sessionId === 'string' ? req.body.sessionId : null,
      authorizedByStaffVenueId: autorizo,
      // Encargo 921513: la hora del aparato (ISO o epoch ms) y cuánto esperó en su cola; el servicio la acota a la vida de la caja.
      createdAt: typeof req.body.createdAt === 'string' || typeof req.body.createdAt === 'number' ? req.body.createdAt : null,
      edadMs: typeof req.body.edadMs === 'number' ? req.body.edadMs : undefined,
      llegada,
      autorDelAparato: req.body.staffId, // na7ab987, como en pay-in
      sid: req.authContext?.sid,
    })

    return res.status(idempotentStatus(created)).json({ success: true, data: event, authorizedBy })
  } catch (error) {
    next(error)
  }
}

/**
 * hz:211a4ce9:D4 — atajo ANTES del permiso de la ruta del cierre (`payments:create`). Si el POS reenvía un cierre que el SERVIDOR ya
 * guardó (misma llave `localId` y misma caja `sessionId`; la respuesta del primero se perdió), contesta el 200 de reintento de siempre
 * aunque a la cajera le hayan quitado el permiso entre el envío y el reintento. Sin esto el reintento recibía 403 y ANDROID marcaba
 * «rechazado» un cierre que sí existe.
 *
 * Sólo se salta el PERMISO, nunca el acceso (Codex D4 r1): token del MISMO negocio de la URL, la persona activa y con acceso vigente a
 * la sucursal (`resolveUserRoleForVenue`, el mismo que usa `checkPermission`: a quien dieron de baja le sigue tocando el 403), y el
 * cuerpo con `actualAmount` válido, como pide `closeSession` (sin él o negativo, el 400 de siempre). Si algo de eso falta, si la llave no cerró esta
 * caja o si no se pudo LEER, sigue la cadena normal (permiso, luego `closeSession`). Sólo un error al terminar el turno de ese cierre
 * (el 500 de «todavía se está cerrando») se contesta aquí, igual que en el reintento de siempre.
 * @route POST /api/v1/mobile/venues/:venueId/cash-drawer/close
 */
export const devolverCierreYaRegistrado = async (req: Request, res: Response, next: NextFunction) => {
  const { venueId } = req.params
  const authContext = req.authContext
  if (!venueId || !authContext?.userId || authContext.venueId !== venueId) return next()
  const body = req.body ?? {}
  // Lo mismo que rechaza `closeSession` (400) no toma el atajo: sin importe, o negativo (Codex D4 r1 #2 y r2 #2).
  if (body.actualAmount === undefined || body.actualAmount === null || !(Number(body.actualAmount) >= 0)) return next()
  const sessionId = typeof body.sessionId === 'string' && body.sessionId.length > 0 ? body.sessionId : null
  let localId: string | null = null
  try {
    localId = cashDrawerService.normalizeLocalId(body.localId)
  } catch {
    localId = null // llave inservible: sigue la cadena normal, que decide (403 o 400)
  }
  if (!sessionId || !localId) return next()

  let caja: Awaited<ReturnType<typeof cashDrawerService.cierrePropioYaGuardado>> = null
  try {
    const acceso = await resolveUserRoleForVenue({
      userId: authContext.userId,
      targetVenueId: venueId,
      tokenVenueId: authContext.venueId,
      tokenRole: authContext.role,
      // Sin `req` A PROPÓSITO (Codex D4 r2 #1): con él, `checkPermission` reusaría esta lectura y un permiso quitado mientras se
      // busca la llave dejaría pasar un cierre NUEVO. Así el permiso se lee después de la búsqueda, como antes del atajo.
    })
    if (!acceso.role) return next()
    caja = await cashDrawerService.cierrePropioYaGuardado(venueId, sessionId, localId)
  } catch (error) {
    // No se pudo leer: que decida la cadena de siempre (el permiso, como antes de este atajo).
    logger.warn('💵 [CASH-DRAWER] No se pudo revisar si el cierre ya estaba guardado; sigue al permiso', { sessionId, error })
    return next()
  }
  if (!caja) return next()

  try {
    const reintento = await cashDrawerService.confirmarReintentoDelCierre(venueId, caja)
    logger.info('💵 [CASH-DRAWER] Cierre ya registrado (reintento) — se confirma antes del permiso de la ruta', { sessionId })
    return res.json({ success: true, data: reintento })
  } catch (error) {
    return next(error)
  }
}

/**
 * Close cash drawer session
 * @route POST /api/v1/mobile/venues/:venueId/cash-drawer/close
 */
export const closeSession = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { venueId } = req.params
    const staffId = req.authContext?.userId || ''
    const { actualAmount, note, staffName, sessionId, localId } = req.body

    if (actualAmount === undefined || actualAmount === null) {
      return res.status(400).json({ success: false, message: 'actualAmount es requerido' })
    }

    const session = await cashDrawerService.closeSession({
      venueId,
      staffId,
      staffName: staffName || 'Staff',
      actualAmount: Number(actualAmount),
      note,
      sessionId: typeof sessionId === 'string' ? sessionId : null,
      localId,
    })

    return res.json({ success: true, data: session })
  } catch (error) {
    // hz:de3ca3e4:D1 — la caja la cerró OTRO: el POS lee `code` y `corte` al mismo nivel (sólo llega con `localId`; las apps viejas no lo ven).
    if (error instanceof ConflictError && error.code === 'CAJA_YA_CERRADA') {
      const { corte } = error.details as { corte: unknown }
      return res.status(409).json({ success: false, message: error.message, code: error.code, corte })
    }
    next(error)
  }
}

/**
 * Get cash drawer history (closed sessions)
 * @route GET /api/v1/mobile/venues/:venueId/cash-drawer/history
 */
export const getHistory = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { venueId } = req.params
    const page = parseInt(req.query.page as string) || 1
    const pageSize = Math.min(parseInt(req.query.pageSize as string) || 20, 50)

    const result = await cashDrawerService.getHistory(venueId, page, pageSize)

    return res.json({ success: true, ...result })
  } catch (error) {
    next(error)
  }
}

/**
 * Tender breakdown (payments by method) for the corte de caja Z-report.
 * Query: ?from=<iso>&to=<iso> (the drawer session's window). Defaults to
 * [today 00:00, now] if omitted.
 * @route GET /api/v1/mobile/venues/:venueId/cash-drawer/tender-breakdown
 */
export const getTenderBreakdown = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { venueId } = req.params
    const now = new Date()
    const from = req.query.from ? new Date(req.query.from as string) : new Date(now.getFullYear(), now.getMonth(), now.getDate())
    const to = req.query.to ? new Date(req.query.to as string) : now

    if (isNaN(from.getTime()) || isNaN(to.getTime())) {
      return res.status(400).json({ success: false, message: 'from/to deben ser fechas ISO válidas' })
    }

    const result = await cashDrawerService.getTenderBreakdown(venueId, from, to)
    return res.json({ success: true, data: result })
  } catch (error) {
    next(error)
  }
}

/**
 * Bulk sync events from mobile (offline-first)
 * @route POST /api/v1/mobile/venues/:venueId/cash-drawer/sync
 */
export const syncEvents = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { venueId } = req.params
    const { events } = req.body

    if (!events || !Array.isArray(events) || events.length === 0) {
      return res.status(400).json({ success: false, message: 'events array es requerido' })
    }

    const appVersion = (req.headers['x-app-version'] as string | undefined) ?? null
    // El autor autenticado: `/sync` ya no se cree a ciegas el `staffId` del cuerpo.
    const actorStaffId = (req as any).authContext?.userId ?? null
    const result = await cashDrawerService.syncEvents(venueId, events, appVersion, actorStaffId, (req as any).puedeRetirar === true)

    return res.json({ success: true, ...result })
  } catch (error) {
    next(error)
  }
}

/**
 * End-of-day summary ("Cierre del día"): the day's sales by tender + the
 * blockers a manager must clear (open checks, open drawers, clocked-in staff).
 * @route GET /api/v1/mobile/venues/:venueId/end-of-day
 */
export const getEndOfDay = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { venueId } = req.params
    const { getEndOfDaySummary } = await import('../../services/mobile/end-of-day.mobile.service')
    // Redondeo de efectivo: sólo a quien puede ver el esperado de la caja (`marcarPermiso` de la ruta).
    // Día de negocio (4:00 a 4:00) sólo si la app lo pide con `diaDeNegocio=1` (hz:117e7d39:D12); las viejas, el de siempre.
    const summary = await getEndOfDaySummary(venueId, undefined, (req as any).puedeVerEsperado === true, pideDiaDeNegocio(req.query))
    return res.json({ success: true, data: summary })
  } catch (error) {
    next(error)
  }
}
