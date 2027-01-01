/**
 * Mobile KDS Controller
 *
 * Kitchen Display System endpoints for mobile apps (iOS, Android).
 * Manages KDS orders that kitchen staff uses to track food preparation.
 */

import { NextFunction, Request, Response } from 'express'
import logger from '../../config/logger'
import { logControllerError } from '../../errors/logControllerError'
import * as kdsMobileService from '../../services/mobile/kds.mobile.service'
import { reportOutOfStock, retryOutOfStock, type ResultadoRetiro } from '../../services/mobile/kdsOutOfStock.mobile.service'
import { OPERACION_EN_CURSO } from './deliveryOrder.mobile.controller'
import { finishPreparationTicket, listKitchenPreparation, preparationCapabilities } from '../../services/kds/kitchenPreparation.service'
import { pantallasDesconectadas, registrarLecturaDelTablero } from '../../services/kds/kitchenDisplayStations'

export const getPreparationCapabilities = async (req: Request, res: Response, next: NextFunction) => {
  try {
    res.json({ success: true, data: await preparationCapabilities(req.params.venueId) })
  } catch (error) {
    next(error)
  }
}

export const getKitchenPreparation = async (req: Request, res: Response, next: NextFunction) => {
  try {
    res.json({
      success: true,
      data: await listKitchenPreparation(req.params.venueId, {
        orderId: typeof req.query.orderId === 'string' ? req.query.orderId : undefined,
        cursor: typeof req.query.cursor === 'string' ? req.query.cursor : undefined,
        limit: typeof req.query.limit === 'string' ? Number(req.query.limit) : undefined,
        history: req.query.history === 'true',
      }),
    })
  } catch (error) {
    next(error)
  }
}

/**
 * List active KDS orders for a venue
 * AUTHENTICATED endpoint - requires valid JWT
 *
 * @route GET /api/v1/mobile/venues/:venueId/kds/orders
 * @query status - Comma-separated status filter (default: NEW,PREPARING,READY)
 * @query kitchenDoneVersion - `1` (pantallas nuevas): sin lo que la cocina terminó ni lo archivado; sin él, el tablero de siempre
 * @query cancelNoticeVersion - `1` (pantallas con «Enterado»): también lo que se quedó sin nada porque la caja lo canceló
 */
export const listKdsOrders = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { venueId } = req.params
    const { status, stationId } = req.query
    const estacion = typeof stationId === 'string' && stationId ? stationId : undefined
    // Sólo la pantalla que lo pide deja de recibir lo terminado y lo archivado (D17); la vieja recibe el tablero de siempre.
    const pantallaNueva = Number(req.query.kitchenDoneVersion) >= 1
    const conAvisos = Number(req.query.cancelNoticeVersion) >= 1

    const page =
      req.query.urgencyVersion === '1'
        ? {
            urgencyVersion: 1 as const,
            offset: req.query.offset === undefined ? 0 : Number(req.query.offset),
            limit: req.query.limit === undefined ? kdsMobileService.KDS_LIST_MAX : Number(req.query.limit),
          }
        : undefined
    const conCerradas = Number(req.query.finishVersion) >= 1
    // hz:6ee38407:D2 regla D: sólo a la tablet que sabe «Terminar comanda» (`finishVersion`; las de la calle ya mandan
    // kitchenDoneVersion desde D17), en cualquier página (Codex código r1 #7: la que se queda en la página 2 también la necesita;
    // ANDROID lo pide una vez por vuelta del sondeo). Tope de 200 por consulta, avisado en el log. Las demás reciben lo de hoy.
    // Arranca junto con el tablero (Codex código r3 #8) y, si falla, el tablero contesta igual sin el campo (r2 #8). Sin tope de
    // tiempo («un solo jefe», founder, 28-nov): la respuesta espera esta consulta; la lectura de la pantalla se registra antes.
    // hz:6ee38407:D4: las copias locales (sólo por WiFi) que el tablero no le devolvió a la tablet; el SERVIDOR dice cuáles ya cerró,
    // sin ventana de tiempo. Hasta 100, de texto y de hasta 200 caracteres; lo demás se ignora.
    const foliosCrudos = req.query.folios
    // Codex r2 #1: con más de 20 repetidos, Express (qs, arrayLimit 20) los entrega como objeto {"0": …, "1": …}.
    const listaDeFolios = Array.isArray(foliosCrudos)
      ? foliosCrudos
      : foliosCrudos && typeof foliosCrudos === 'object'
        ? Object.values(foliosCrudos)
        : foliosCrudos === undefined
          ? []
          : [foliosCrudos]
    const folios = listaDeFolios
      .filter((f): f is string => typeof f === 'string' && f.length > 0 && f.length <= 200)
      .slice(0, kdsMobileService.KDS_FOLIOS_POR_PREGUNTA_MAX)
    // Codex r2 #3 / r1 #6: cada consulta falla por su cuenta y lo que sí se leyó llega; si no se leyó nada, el campo no va.
    const cerradas = conCerradas
      ? Promise.all([
          kdsMobileService.listCerradasRecientes(venueId, estacion).catch(error => {
            logger.warn('KDS: no se pudo leer cerradasRecientes; el tablero sale sin ese campo', { venueId, stationId: estacion, error })
            return undefined
          }),
          folios.length
            ? kdsMobileService.listFoliosCerrados(venueId, estacion, folios, status as string | undefined).catch(error => {
                logger.warn('KDS: no se pudo preguntar por los folios locales; salen sólo los cierres recientes', {
                  venueId,
                  stationId: estacion,
                  error,
                })
                return [] as string[]
              })
            : [],
        ]).then(([recientes, deFolios]) =>
          recientes === undefined && deFolios.length === 0 ? undefined : [...new Set([...(recientes ?? []), ...deFolios])],
        )
      : undefined
    const [orders, total] = await Promise.all([
      page
        ? kdsMobileService.listKdsOrders(venueId, status as string | undefined, estacion, page, pantallaNueva, conAvisos)
        : kdsMobileService.listKdsOrders(venueId, status as string | undefined, estacion, undefined, pantallaNueva, conAvisos),
      kdsMobileService.countKdsOrders(venueId, status as string | undefined, estacion, pantallaNueva, conAvisos),
    ])
    // D6 de Flautas (opción B): la pantalla de esta estación acaba de leer su tablero. Sólo con el tablero ya leído; no se
    // espera ni puede tumbar la respuesta, y no espera a los folios cerrados. Lo que lee el vigilante de reparto (sin estación)
    // no es una pantalla.
    if (estacion) registrarLecturaDelTablero(venueId, estacion)
    const cerradasRecientes = await cerradas

    // El total va en un encabezado y no en el cuerpo: las apps de la calle leen `data` como
    // arreglo y no deben cambiar. Si el tope recortó, queda dicho en el log (por negocio).
    res.setHeader('X-Total-Count', String(total))
    if (!page && total > orders.length) {
      logger.warn('KDS: el tablero tiene más comandas activas que el tope; se devuelven las más recientes', {
        venueId,
        total,
        devueltas: orders.length,
      })
    }

    res.status(200).json({
      success: true,
      data: orders,
      ...(page
        ? {
            page: {
              total,
              offset: page.offset,
              limit: page.limit,
              nextOffset: page.offset + orders.length < total ? page.offset + orders.length : null,
            },
          }
        : {}),
      ...(cerradasRecientes ? { cerradasRecientes } : {}),
    })
  } catch (error) {
    logger.error('Error in listKdsOrders controller:', error)
    next(error)
  }
}

/**
 * Create a new KDS order (called after payment succeeds)
 * AUTHENTICATED endpoint - requires valid JWT
 *
 * @route POST /api/v1/mobile/venues/:venueId/kds/orders
 * @body orderNumber - Order number for display
 * @body orderType - DINE_IN, TAKEOUT, DELIVERY (default: DINE_IN)
 * @body orderId - Optional linked order ID
 * @body items - Array of { productName, quantity, modifiers?, notes? }
 */
export const createKdsOrder = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { venueId } = req.params
    const { orderNumber, orderType, orderId, items } = req.body

    if (!orderNumber) {
      return res.status(400).json({
        success: false,
        message: 'Se requiere orderNumber',
      })
    }

    if (!items || !Array.isArray(items) || items.length === 0) {
      return res.status(400).json({
        success: false,
        message: 'Se requiere al menos un producto',
      })
    }

    const order = await kdsMobileService.createKdsOrder(venueId, {
      orderNumber,
      orderType,
      orderId,
      items,
    })

    // Sin pantalla de cocina no se guarda comanda (etapa 1). 200 y no 204: Android sólo mira el 2xx,
    // iOS descarta el cuerpo y la caja de Windows lo llama dentro de runCatching.
    if (order === null) {
      return res.status(200).json({ success: true, data: null, created: false })
    }

    res.status(201).json({
      success: true,
      data: order,
      created: true,
    })
  } catch (error) {
    logger.error('Error in createKdsOrder controller:', error)
    next(error)
  }
}

/**
 * Update a KDS order's status
 * AUTHENTICATED endpoint - requires valid JWT
 *
 * @route PUT /api/v1/mobile/venues/:venueId/kds/orders/:id/status
 * @body status - NEW, PREPARING, READY, or COMPLETED
 */
export const updateKdsOrderStatus = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { venueId, id } = req.params
    const { status } = req.body

    if (!status) {
      return res.status(400).json({
        success: false,
        message: 'Se requiere status',
      })
    }

    const order = await kdsMobileService.updateKdsOrderStatus(venueId, id, status)

    res.status(200).json({
      success: true,
      data: order,
    })
  } catch (error) {
    logger.error('Error in updateKdsOrderStatus controller:', error)
    next(error)
  }
}

/**
 * Bump a KDS order to COMPLETED instantly
 * AUTHENTICATED endpoint - requires valid JWT
 *
 * @route POST /api/v1/mobile/venues/:venueId/kds/orders/:id/bump
 */
export const bumpKdsOrder = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { venueId, id } = req.params

    const order = await kdsMobileService.bumpKdsOrder(venueId, id)

    res.status(200).json({
      success: true,
      data: order,
    })
  } catch (error) {
    logger.error('Error in bumpKdsOrder controller:', error)
    next(error)
  }
}

// ── Quién imprime una comanda que llegó SOLA ───────────────────────────────────────
// Un pedido de marketplace aparece a la vez en TODAS las pantallas de cocina; sin árbitro,
// las tres tablets de un local sacan el mismo papel tres veces.

/** POST /mobile/venues/:venueId/kds/orders/:id/claim-print — "yo la imprimo". */
export const claimKdsPrint = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { venueId, id } = req.params
    const deviceId = String((req.body ?? {}).deviceId ?? '').trim()
    if (!deviceId) return res.status(400).json({ ok: false, error: 'Falta identificar el aparato (deviceId).' })

    const r = await kdsMobileService.claimKdsPrint(venueId, id, deviceId)
    // 200 con `claimed:false` a propósito, NO un 409: perder la carrera es el resultado
    // NORMAL para todas las tablets menos una. Un error haría que el POS pinte una falla
    // cada vez que otra fue más rápida.
    return res.json({ ok: true, ...r })
  } catch (e) {
    return next(e)
  }
}

/** POST .../confirm-print — "ya salió el papel". */
export const confirmKdsPrinted = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { venueId, id } = req.params
    const deviceId = String((req.body ?? {}).deviceId ?? '').trim()
    if (!deviceId) return res.status(400).json({ ok: false, error: 'Falta identificar el aparato (deviceId).' })
    const r = await kdsMobileService.confirmKdsPrinted(venueId, id, deviceId)
    return res.json({ ok: r.ok })
  } catch (e) {
    return next(e)
  }
}

/**
 * GET /mobile/venues/:venueId/kds/orders/:kdsOrderId/courier — "¿quién trae esto?", a botón.
 */
export const fetchKdsCourier = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { venueId, kdsOrderId } = req.params
    const data = await kdsMobileService.fetchKdsCourier(venueId, kdsOrderId)
    res.status(200).json({ success: true, data })
  } catch (error) {
    logger.error('Error in fetchKdsCourier controller:', error)
    next(error)
  }
}

/** POST .../release-print — "no pude"; la suelta YA para que otro aparato lo intente. */
export const releaseKdsPrint = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { venueId, id } = req.params
    const deviceId = String((req.body ?? {}).deviceId ?? '').trim()
    if (!deviceId) return res.status(400).json({ ok: false, error: 'Falta identificar el aparato (deviceId).' })
    const r = await kdsMobileService.releaseKdsPrint(venueId, id, deviceId)
    return res.json({ ok: r.ok })
  } catch (e) {
    return next(e)
  }
}

// ── «No tengo este artículo» (spec KDS Uber §3.3 / §3.5) ────────────────────────────
// 200 retirado (o ya lo estaba) · 202 esperando al proveedor · 409 precondición · 502 el proveedor
// lo rechazó · 503 no se le pudo hablar (nada salió; se puede volver a pedir).
// Las apps muestran `error` tal cual: el texto lo escribe el servidor.

function responderRetiro(res: Response, r: ResultadoRetiro) {
  switch (r.kind) {
    case 'HECHO':
      return res.status(200).json({ success: true, data: r.comanda })
    case 'EN_CURSO':
      return res
        .status(202)
        .json({ success: true, data: { state: r.state, attempts: r.attempts, since: r.since, canRetryAt: r.canRetryAt } })
    case 'CONFLICTO': {
      const que = r.ocupadaPor && OPERACION_EN_CURSO[r.ocupadaPor]
      return res.status(409).json({ success: false, code: r.code, error: que ? `Espera: ${que}. Intenta en un momento.` : r.error })
    }
    case 'RECHAZADO':
      return res.status(502).json({ success: false, code: 'PROVIDER_REJECTED', ...(r.reason ? { reason: r.reason } : {}), error: r.error })
    case 'NO_ENVIADO':
      return res.status(503).json({ success: false, code: 'PROVIDER_NOT_CONTACTED', error: r.error })
  }
}

/** POST /mobile/venues/:venueId/kds/orders/:kdsOrderId/items/:itemId/out-of-stock */
export const reportKdsItemOutOfStock = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { venueId, kdsOrderId, itemId } = req.params
    const { userId } = (req as any).authContext
    return responderRetiro(res, await reportOutOfStock(venueId, kdsOrderId, itemId, userId))
  } catch (e) {
    return next(e)
  }
}

/** POST …/out-of-stock/retry `{ expectedAttempt }` — una persona vuelve a pedirlo, 15 min después. */
export const retryKdsItemOutOfStock = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { venueId, kdsOrderId, itemId } = req.params
    const { userId } = (req as any).authContext
    const expectedAttempt = (req.body ?? {}).expectedAttempt
    if (!Number.isInteger(expectedAttempt) || expectedAttempt < 1) {
      return res.status(400).json({ success: false, error: 'Falta el número de intento (expectedAttempt) que se quiere reintentar.' })
    }
    return responderRetiro(res, await retryOutOfStock(venueId, kdsOrderId, itemId, userId, expectedAttempt))
  } catch (e) {
    return next(e)
  }
}

/**
 * Últimas comandas terminadas de una estación («Recientes», para deshacer).
 * @route GET /api/v1/mobile/venues/:venueId/kds/orders/recent?stationId=
 */
export const listRecentKdsOrders = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { stationId } = req.query
    const data = await kdsMobileService.listRecentKdsOrders(
      req.params.venueId,
      typeof stationId === 'string' && stationId ? stationId : undefined,
      req.query.kitchenDoneVersion === '1',
    )
    res.status(200).json({ success: true, data })
  } catch (error) {
    logControllerError('kds listRecentKdsOrders', error)
    next(error)
  }
}

/**
 * Regresa una comanda terminada a la cocina («Deshacer»).
 * @route POST /api/v1/mobile/venues/:venueId/kds/orders/:id/recall
 */
export const recallKdsOrder = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const expectedDoneAt = typeof req.body?.expectedDoneAt === 'string' ? req.body.expectedDoneAt.slice(0, 40) : null
    const data = await kdsMobileService.recallKdsOrder(
      req.params.venueId,
      req.params.id,
      (req as any).authContext?.userId ?? null,
      expectedDoneAt,
    )
    res.status(200).json({ success: true, data })
  } catch (error) {
    logControllerError('kds recallKdsOrder', error)
    next(error)
  }
}

/**
 * «Terminar comanda» (hz:6ee38407:D2): la cocina termina de un toque la comanda con tiempos entera. `vistas` (validado en la
 * ruta) es la revisión de cada fila que vio la cocina: si alguna cambió, 409 `KDS_FINISH_STALE` y no se escribe nada.
 * @route POST /api/v1/mobile/venues/:venueId/kds/orders/:id/finish
 */
export const finishKdsOrder = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const data = await finishPreparationTicket(req.params.venueId, req.params.id, (req as any).authContext?.userId ?? null, req.body.vistas)
    res.status(200).json({ success: true, data })
  } catch (error) {
    logControllerError('kds finishKdsOrder', error)
    next(error)
  }
}

/**
 * D6 de Flautas (opción B): las pantallas de cocina del negocio que NO están conectadas a internet (no han pedido su tablero
 * en 90 s). La caja lo enseña en una franja fija en vez de avisar «No salió la comanda» orden por orden.
 * @route GET /api/v1/mobile/venues/:venueId/kds/pantallas-desconectadas
 */
export const listarPantallasDesconectadas = async (req: Request, res: Response) => {
  try {
    res.status(200).json({ success: true, data: await pantallasDesconectadas(req.params.venueId) })
  } catch (error) {
    // Codex r8 #2: nunca 5xx. La caja toma un 5xx como «servidor caído» y pondría «Sin conexión» por un sondeo de fondo que
    // falló. Se contesta «no se sabe» (sin `pantallas` y `completo` falso): la caja no afirma nada y vuelve a preguntar.
    logControllerError('kds listarPantallasDesconectadas', error)
    res.status(200).json({ success: true, data: { hayPantallas: true, completo: false, desconectadas: [] } })
  }
}

/**
 * Termina varias comandas de una vez («Marcar todas listas»).
 * @route POST /api/v1/mobile/venues/:venueId/kds/orders/bump-batch
 * @body ids - entre 1 y 100 ids de comanda
 */
export const bumpKdsOrdersBatch = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const ids = req.body?.ids
    const validos =
      Array.isArray(ids) &&
      ids.length > 0 &&
      ids.length <= kdsMobileService.KDS_BUMP_BATCH_MAX &&
      ids.every((id: unknown) => typeof id === 'string' && id.length > 0)
    if (!validos) {
      return res
        .status(400)
        .json({ success: false, message: `Se requieren entre 1 y ${kdsMobileService.KDS_BUMP_BATCH_MAX} ids de comanda` })
    }
    const data = await kdsMobileService.bumpKdsOrdersBatch(req.params.venueId, ids)
    res.status(200).json({ success: true, data })
  } catch (error) {
    logControllerError('kds bumpKdsOrdersBatch', error)
    next(error)
  }
}
