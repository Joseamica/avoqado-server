/**
 * Mobile Cash Drawer Controller
 *
 * Handles cash drawer session management for POS mobile apps.
 */

import { NextFunction, Request, Response } from 'express'
import * as cashDrawerService from '../../services/mobile/cash-drawer.mobile.service'
import { getCategoriasDelCorte } from '../../services/mobile/categoriasDelCorte.service'
import { centavosDelRetiro } from '../../lib/llaveDelRetiro'
import { BadRequestError, ConflictError } from '../../errors/AppError'
import { pideDiaDeNegocio } from '../../utils/diaDeNegocio'
import logger from '../../config/logger'
import { fotoDeHoy } from '../../services/shared/cajasAbiertasEnMemoria'
import type { Caja } from '../../services/shared/cajaDelAparato'
import { aparatoDelPosDe } from '../../utils/aparatoDelPos'
import { registrarCajonSinVenta } from '../../services/shared/cajonSinVenta.service'

/**
 * hz:de3ca3e4:D1 (salida A, S3): la foto de HOY de la caja que tocó la operación (abrir, cerrar, el 409), leída después del commit.
 * Viaja al lado de `data` (aditiva: las apps viejas no la leen). `null` si no se pudo leer: la operación ya guardada sale igual.
 */
const fotoDeLaCajaDe = (venueId: string, cashRegisterId: string | null | undefined) => {
  const caja: Caja = cashRegisterId ? { tipo: 'EXTRA', id: cashRegisterId } : { tipo: 'PRINCIPAL' }
  return fotoDeHoy(venueId, caja)
}

/**
 * hz:de3ca3e4:D1 (v4, r3 #2): la foto de hoy y el número de la operación, al lado de `data`. Abrir y cerrar traen el número de su
 * propia transacción; lo que no escribe (el reintento de un cierre, el 409) manda el de la foto leída después, o `null`.
 */
const fotoYNumero = async (venueId: string, cashRegisterId: string | null | undefined, versionDeLaOperacion?: string | null) => {
  const fotoDeLaCaja = await fotoDeLaCajaDe(venueId, cashRegisterId)
  return { fotoDeLaCaja, versionDeLaOperacion: versionDeLaOperacion ?? fotoDeLaCaja?.version ?? null }
}

/**
 * Get current open cash drawer session
 * @route GET /api/v1/mobile/venues/:venueId/cash-drawer/current
 */
export const getCurrent = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { venueId } = req.params
    const pedida = typeof req.query.caja === 'string' && req.query.caja ? req.query.caja : undefined
    const [r, aparatosSinConectar] = await Promise.all([
      cashDrawerService.getCajaActual(venueId, (req as any).puedeVerEsperado === true, pedida),
      // hz:de3ca3e4:D1 (plan v12 §9, aditivo): las otras cajas POS calladas (60 s – 12 h). Si su lectura falla, sale sin el campo.
      cashDrawerService.aparatosSinConectar(venueId),
    ])

    // Varias cajas (Task 8): `data` sigue siendo la sesión abierta o null (lo que leen las apps viejas); lo nuevo viaja al lado.
    return res.json({
      success: true,
      data: r.sesion,
      caja: r.caja,
      efectivoAntesDeAbrir: r.efectivoAntesDeAbrir,
      ultimaCerradaId: r.ultimaCerradaId,
      // S3: la foto de la caja de la MISMA lectura que `data` (nunca se contradicen).
      fotoDeLaCaja: r.fotoDeLaCaja,
      ...(aparatosSinConectar ? { aparatosSinConectar } : {}),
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
 * na7ab987 y hz:45c542ef:D4: quién lo hizo en el aparato (la cola sin red puede entregarlo con la sesión de otra persona), su firma si entró
 * sin internet y la sesión que sube. Crudo del cuerpo: quién firma lo decide el servicio (`autorDelMovimiento`).
 */
const quienLoHizo = (req: Request) => ({
  autorDelAparato: req.body.staffId,
  firmaDelAutor: req.body.firmaDelAutor,
  sid: req.authContext?.sid,
})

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
    const { startingAmount, deviceName, staffName, localId, openedAt, cajaId } = req.body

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
        // Varias cajas (aditivo): la caja que se abre; ausente = la principal. Lo valida el servicio (400).
        cajaId,
        ...quienLoHizo(req),
      },
      (req as any).puedeVerEsperado === true,
    )

    // 201 si esta apertura creó la caja; 200 si era un reintento y la caja YA estaba (ver `idempotentStatus`).
    return res
      .status(idempotentStatus(!session.reintento))
      .json({ success: true, data: session, ...(await fotoYNumero(venueId, session.cashRegisterId, session.versionDeLaOperacion)) })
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
      ...quienLoHizo(req),
      // hz:de3ca3e4:D1 (P2): el aparato del POS autenticado que sube el movimiento.
      aparato: req.authContext ? aparatoDelPosDe(req.authContext, req) : undefined,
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
      ...quienLoHizo(req),
      // hz:de3ca3e4:D1 (P2): el aparato del POS autenticado que sube el movimiento.
      aparato: req.authContext ? aparatoDelPosDe(req.authContext, req) : undefined,
    })

    return res.status(idempotentStatus(created)).json({ success: true, data: event, authorizedBy })
  } catch (error) {
    next(error)
  }
}

/**
 * hz:211a4ce9:D4 — el gancho `reintentoYaAplicado` de `checkPermission('payments:create')` en la ruta del cierre. Sólo corre cuando
 * el permiso ya dijo «no» (la persona sí tiene acceso a la sucursal): ¿este cuerpo es el reintento de un cierre que el SERVIDOR ya
 * guardó? Lo es si trae la llave (`localId`) y la caja (`sessionId`), un importe que `closeSession` aceptaría, y esa llave cerró ESA
 * caja de ESTA sucursal. Si sí, deja la caja en `req` y el controlador contesta el 200 de reintento de siempre; si no, el 403 de
 * siempre. Sin esto, quitarle el permiso a la cajera entre el envío y el reintento convertía en «rechazado» (ANDROID) un cierre que
 * existe. Sólo lee; si la lectura falla, `checkPermission` contesta su 500 de siempre y el POS reintenta.
 */
export const esCierreYaGuardado = async (req: Request, venueId: string): Promise<boolean> => {
  const body = req.body ?? {}
  let importe = NaN
  try {
    importe = body.actualAmount === undefined || body.actualAmount === null ? NaN : Number(body.actualAmount)
  } catch {
    return false
  }
  if (!(importe >= 0)) return false
  const sessionId = typeof body.sessionId === 'string' && body.sessionId.length > 0 ? body.sessionId : null
  let localId: string | null = null
  try {
    localId = cashDrawerService.normalizeLocalId(body.localId)
  } catch {
    return false
  }
  if (!sessionId || !localId) return false
  const caja = await cashDrawerService.cierrePropioYaGuardado(venueId, sessionId, localId)
  if (!caja) return false
  ;(req as any).cierreYaGuardado = caja
  return true
}

/**
 * Close cash drawer session
 * @route POST /api/v1/mobile/venues/:venueId/cash-drawer/close
 */
export const closeSession = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { venueId } = req.params
    // hz:211a4ce9:D4 — sin el permiso sólo llega aquí el reintento de un cierre ya guardado (`esCierreYaGuardado`): se confirma y
    // nada más. Nunca cierra una caja con esta petición.
    if ((req as any).reintentoSinPermiso) {
      const caja = (req as any).cierreYaGuardado
      if (!caja) return res.status(403).json({ error: 'Forbidden', message: "Permission 'payments:create' required" })
      const reintento = await cashDrawerService.confirmarReintentoDelCierre(venueId, caja)
      logger.info('💵 [CASH-DRAWER] Cierre ya registrado (reintento sin el permiso) — se confirma sin volver a cerrar', {
        sessionId: caja.id,
      })
      return res.json({ success: true, data: reintento, ...(await fotoYNumero(venueId, reintento.cashRegisterId)) })
    }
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
      ...quienLoHizo(req),
    })

    return res.json({
      success: true,
      data: session,
      // El reintento de un cierre ya hecho no escribe: lleva el número de la foto.
      ...(await fotoYNumero(
        req.params.venueId,
        session.cashRegisterId,
        'versionDeLaOperacion' in session ? session.versionDeLaOperacion : null,
      )),
    })
  } catch (error) {
    // hz:de3ca3e4:D1 — la caja la cerró OTRO: el POS lee `code` y `corte` al mismo nivel (sólo llega con `localId`; las apps viejas no lo ven).
    if (error instanceof ConflictError && error.code === 'CAJA_YA_CERRADA') {
      const { corte, cashRegisterId } = error.details as { corte: unknown; cashRegisterId?: string | null }
      return res.status(409).json({
        success: false,
        message: error.message,
        code: error.code,
        corte,
        ...(await fotoYNumero(req.params.venueId, cashRegisterId)),
      })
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

    // B9 (opcional): `?sesionId=<id>&llegoDespuesCursor=<cursor>` = la página siguiente de «Llegó después» de ESA sesión.
    const texto = (v: unknown) => (typeof v === 'string' && v ? v : undefined)
    const result = await cashDrawerService.getHistory(venueId, page, pageSize, {
      sesionId: texto(req.query.sesionId),
      llegoDespuesCursor: texto(req.query.llegoDespuesCursor),
    })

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

    // Varias cajas (D-M17d): con `?sesionId=` el desglose es el de ESA sesión (el corte que se pinta o se reimprime).
    const sesionId = typeof req.query.sesionId === 'string' && req.query.sesionId ? req.query.sesionId : undefined
    const result = await cashDrawerService.getTenderBreakdown(venueId, from, to, sesionId)
    return res.json({ success: true, data: result })
  } catch (error) {
    next(error)
  }
}

/**
 * «Ventas por categoría» de UNA sesión de caja, para el corte en pantalla y en papel (hz:310453f8:D3).
 * Query: ?sesionId=<id>. Con la caja abierta y sin `cash-drawer:view-expected` contesta `{ oculto: true }`, sin importes.
 * @route GET /api/v1/mobile/venues/:venueId/cash-drawer/category-breakdown
 */
export const getCategoryBreakdown = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { sesionId } = req.query
    if (typeof sesionId !== 'string' || !sesionId) {
      return res.status(400).json({ success: false, message: 'Falta sesionId: la caja de la que quieres ver las ventas' })
    }
    const data = await getCategoriasDelCorte(req.params.venueId, sesionId, (req as any).puedeVerEsperado === true)
    return res.json({ success: true, data })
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
    const aparato = req.authContext ? aparatoDelPosDe(req.authContext, req) : undefined // hz:de3ca3e4:D1 (P2)
    const result = await cashDrawerService.syncEvents(
      venueId,
      events,
      appVersion,
      actorStaffId,
      (req as any).puedeRetirar === true,
      aparato,
    )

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

/**
 * hz:de3ca3e4:D1 (plan v12 §4, B6): «Efectivo sin corte» de un día de negocio (`?fecha=AAAA-MM-DD`, default hoy), paginado con
 * `?cursor=` y `?limite=` (máximo 100; lo de más se recorta).
 */
export const getEfectivoSinCorte = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { listarEfectivoSinCorte } = await import('../../services/shared/efectivoSinCorte')
    const q = req.query
    const texto = (v: unknown) => (typeof v === 'string' && v ? v : undefined)
    const data = await listarEfectivoSinCorte(req.params.venueId, {
      fecha: texto(q.fecha),
      cursor: texto(q.cursor),
      limite: texto(q.limite) ? Number(q.limite) : undefined,
    })
    return res.json({ success: true, data })
  } catch (error) {
    next(error)
  }
}

/**
 * hz:e255fb63:D1: sube una apertura del cajón sin venta que YA pasó. 201 la primera vez, 200 si ya estaba.
 * @route POST /api/v1/mobile/venues/:venueId/cash-drawer/no-sale-opens
 */
export const registrarAperturaSinVenta = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const auth = req.authContext!
    const { apertura, creada } = await registrarCajonSinVenta({
      venueId: req.params.venueId,
      sesionStaffId: auth.userId,
      aparato: aparatoDelPosDe(auth, req),
      apertura: req.body,
    })
    return res.status(creada ? 201 : 200).json({ success: true, id: apertura.id, localId: apertura.localId })
  } catch (error) {
    next(error)
  }
}
