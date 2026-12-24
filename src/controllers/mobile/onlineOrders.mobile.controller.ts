/**
 * Bandeja «Pedidos en línea» del restaurante. Vive en `/mobile` porque quien decide está en la tablet; el panel reutiliza
 * estos mismos manejadores bajo `/dashboard`. R13: late quien manda `x-online-orders-tray: 1` (la bandeja del panel y, desde D662,
 * el POS de ANDROID o WINDOWS a la vista en CUALQUIER pantalla: su vigilante global).
 *
 * `:orderId` es SIEMPRE el id de la cuenta (`Order.id`, el `orderId` de la bandeja), nunca `onlineOrderId`.
 * R1: ninguna transición recibe `now` desde aquí: la transición toma su reloj DESPUÉS del candado de la orden.
 */
import type { NextFunction, Request, Response } from 'express'
import { OnlineOrderStatus, type OnlineOrderRejectReason } from '@prisma/client'
import { checkPermission, evaluateRolePermission, resolveUserRoleForVenue } from '@/middlewares/checkPermission.middleware'
import {
  ONLINE_ORDERS_AL_LLEGAR_HEADER,
  ONLINE_ORDERS_TO_PAY_HEADER,
  ONLINE_ORDERS_TRAY_HEADER,
  TO_PAY_FAST_POLL_SECONDS,
} from '@/services/online-ordering/constants'
import { CARD_ALERT_HEADER, apagarMarcaRapida, touchCardAlertPoll } from '@/services/online-ordering/cardAlertPresence'
import { MENSAJE_ABRIR_DESDE_LA_CAJA, mensajeNoSeEntrega } from '@/services/online-ordering/card/guards'
import { listInbox, listPagadosEnEspera, type InboxFilter } from '@/services/online-ordering/inbox.service'
import { listFolios, reclamarComanda, type FolioSection } from '@/services/online-ordering/folios.service'
import { listDeliveryCashPending } from '@/services/delivery-channels/core/deliveryCashPending.service'
import {
  getAcceptingStatus,
  proximaHoraLimite,
  storeView,
  touchInboxPoll,
  touchToPayPoll,
} from '@/services/online-ordering/presence.service'
import { pauseOnlineOrdering } from '@/services/online-ordering/settings.service'
import {
  acceptOnlineOrder,
  cancelOnlineOrderByStaff,
  markOnlineOrderDelivered,
  markOnlineOrderReady,
  prepararYaMismo,
  rejectOnlineOrder,
  type TransitionResult,
} from '@/services/online-ordering/transitions.service'
import { confirmOnlineOrderPrinted } from '@/services/online-ordering/printClaim.service'
import { yaLlego as convertirGuardado } from '@/services/online-ordering/alLlegar/yaLlego.service'
import { yaLlegoPagado } from '@/services/online-ordering/alLlegar/yaLlegoPagado.service'
import { entregadoSinLlegada } from '@/services/online-ordering/alLlegar/entregadoSinLlegada'
import { autorizacionDelRequest } from '@/middlewares/conAutorizacionAtada.middleware'
import { cancelarGuardado as cancelarElGuardado, type PuertaDeCancelar } from '@/services/online-ordering/alLlegar/cancelar.service'
import { anotarSenalDeCaja, terminalDeLaCaja, type TipoDeSenal } from '@/services/online-ordering/alLlegar/cajaSignal.service'
import { pideLosPagados } from '@/services/online-ordering/alLlegar/pagadosSenal'
import { pideLasSalidas } from '@/services/online-ordering/salida/senal'
import { llegadaDeLaPeticion } from '@/services/shared/horaRealDelAparato'
import logger from '@/config/logger'
import type { BeneficioElegido } from '@/services/online-ordering/beneficios.service'
import type { FloorPauseMinutes } from '@/services/online-ordering/types'

const staffOf = (req: Request): string | null => (req as any).authContext?.userId ?? null
/** M-10: con tope de largo; termina guardado en `printClaimedBy`. */
const deviceOf = (req: Request): string => (req.header('x-device-id') ?? '').trim().slice(0, 100)

/**
 * D661 (Ruling 71, texto de la ronda codex-r3): el pedido ya se cerró («No lo recogió», «Devolviendo…» o «Devuelto»). Neutro a propósito:
 * uno que una persona entregó y se devolvió después también llega aquí, y «se cerró sin entregarse» no sería exacto.
 */
const CERRADO_SIN_ENTREGAR = 'Este pedido ya se cerró (se devolvió o no lo recogieron). No lo entregues.'

/** `accion`: lo que la caja pidió, para decir por qué no se aplicó («entregado» o, D661 Task 5, «listo»). */
function reply(res: Response, r: TransitionResult, accion: 'entregado' | 'listo' = 'entregado') {
  switch (r.outcome) {
    case 'OK': {
      const { outcome: _o, ...data } = r
      return res.json({ success: true, data })
    }
    case 'STALE': {
      // D661 (Task 4): al entregar o marcar «Listo», el estado real («No lo recogió», «Devolviendo…», «Devuelto») va en campos nuevos
      // opcionales. D661 (Ruling 71): un POS o una TPV viejos leen `ORDER_STATE_CHANGED` + COMPLETED en «Entregado» como el segundo
      // toque (éxito); un COMPLETED con cualquiera de esas marcas ya se cerró y lleva su PROPIO código, con el estado y las marcas de
      // siempre. Todo lo demás (un COMPLETED sin marcas incluido), el 409 de siempre.
      const { outcome: _o, status, ...marcas } = r
      const cerradoSinEntregar =
        status === OnlineOrderStatus.COMPLETED && Boolean(marcas.notPickedUpAt || marcas.refundRequestedAt || marcas.refundedAt)
      // hz:be9ff982:D1: si llegó y el corte lo cerró, «no lo recogieron» es falso: se dice «Llegó · nadie marcó Entregado».
      const llegoSinMarcar = Boolean(marcas.arrivedAt) && !marcas.refundRequestedAt && !marcas.refundedAt
      return res.status(409).json({
        success: false,
        code: cerradoSinEntregar ? 'ORDER_CLOSED_NOT_DELIVERED' : 'ORDER_STATE_CHANGED',
        status,
        ...marcas,
        error:
          cerradoSinEntregar && !llegoSinMarcar
            ? CERRADO_SIN_ENTREGAR
            : (mensajeNoSeEntrega(marcas, accion) ??
              'El pedido ya cambió de estado (otro aparato, el cliente, la caja o el tiempo). Actualiza la bandeja.'),
      })
    }
    case 'PAYMENT_REQUIRED':
      return res.status(409).json({ success: false, code: 'PAYMENT_REQUIRED', error: 'Cobra el pedido antes de entregarlo.' })
    case 'HAS_PAYMENTS':
      return res.status(409).json({
        success: false,
        code: 'ORDER_HAS_PAYMENTS',
        error:
          'El pedido ya tiene un cobro, o uno en curso en la terminal. Espera a que termine; si ya se cobró, usa el reembolso de la cuenta.',
      })
    case 'NOT_FOUND':
      return res.status(404).json({ success: false, code: 'ORDER_NOT_FOUND', error: 'No encontramos ese pedido.' })
    case 'CONFIRMING_PAYMENT':
      return res.status(409).json({
        success: false,
        code: 'ONLINE_ORDER_CONFIRMING_PAYMENT',
        error: 'Confirmando el pago con el banco. Espera unos segundos.',
      })
    case 'OPEN_FROM_CAJA':
      return res.status(409).json({ success: false, code: 'OPEN_FROM_CAJA', error: MENSAJE_ABRIR_DESDE_LA_CAJA })
    default:
      // Un resultado que este mapa no conoce es un error del servidor (500), nunca un «no existe» que engañe a la caja.
      throw new Error(`Resultado de transición desconocido: ${String((r as { outcome?: unknown }).outcome)}`)
  }
}

/** Aceptar sólo puede exigir pago en un folio (QR o liga): se cobra antes de prepararlo. */
const replyDeAceptar = (res: Response, r: TransitionResult) =>
  r.outcome === 'PAYMENT_REQUIRED'
    ? res.status(409).json({ success: false, code: 'PAYMENT_REQUIRED', error: 'Este pedido se cobra antes de prepararlo' })
    : reply(res, r)

/**
 * H3 (r2): ¿quien consulta tiene `permission` EFECTIVO en ESTE negocio? Misma resolución que `checkPermission` (rol en el negocio +
 * lista propia o permisos personalizados); la consulta del rol ya está memoizada en `req` por el `checkPermission` de la ruta.
 * Suplantando, `userId` es el suplantado pero la sesión es de sólo lectura: no puede contestar ni cobrar, así que no late.
 */
async function canDo(req: Request, venueId: string, permission: string): Promise<boolean> {
  if ((req as any).authContext?.isImpersonating) return false
  const userId: string | undefined = (req as any).authContext?.userId
  if (!userId) return false
  const { role, permissionSet } = await resolveUserRoleForVenue({ userId, targetVenueId: venueId, req })
  return role ? evaluateRolePermission({ venueId, role, permissionSet, permission }) : false
}
const canAnswerOrders = (req: Request, venueId: string) => canDo(req, venueId, 'orders:update')
/**
 * hz:1c2e2347:D4: abrir un pedido pagado con tarjeta en «Nadie» COBRA la tarjeta apartada: pide cobrar (`payments:create`) además de
 * mover pedidos (`orders:update`), como «Ya llegó». Cocina de fábrica mueve pedidos pero no cobra: ni abre ni cuenta como caja que avisa.
 */
const canOpenPaidOnline = async (req: Request, venueId: string) =>
  (await canDo(req, venueId, 'payments:create')) && (await canAnswerOrders(req, venueId))

/** Una cabecera de la app, recortada y con tope (termina guardada en la señal de la caja); vacía = `null`. */
const cabecera = (req: Request, nombre: string): string | null => (req.header(nombre) ?? '').trim().slice(0, 100) || null

/**
 * Pedir sin caja prendida (§3.9): anota la señal de la caja que consultó «Por pagar». El aparato es el serial de la TPV
 * (`X-Terminal-Serial`), si no el `x-device-id` del POS de ANDROID o WINDOWS, si no la persona; la versión, la de la TPV
 * (`X-App-Version-Name`) o la del POS (`x-app-version`). La hora es la de ENTRADA de la petición: un sondeo viejo que se quedó esperando
 * nunca le gana a uno nuevo. Una sesión suplantada (sólo lectura) no es una caja. Nunca lanza: la lista de la caja no depende de esto.
 */
async function anotarLaCaja(req: Request, venueId: string, tipo: TipoDeSenal | null): Promise<void> {
  const staffId = staffOf(req)
  if (!tipo || !staffId || (req as any).authContext?.isImpersonating) return
  const at = llegadaDeLaPeticion()
  const serial = cabecera(req, 'x-terminal-serial')
  const deviceId = cabecera(req, 'x-device-id')
  try {
    // ponytail: una lectura del aparato y un upsert por consulta; si la carga lo pide, anotar a lo más una vez por minuto por pareja.
    const terminalId = await terminalDeLaCaja(venueId, { serial, deviceId })
    await anotarSenalDeCaja({
      venueId,
      deviceKey: serial ?? deviceId ?? `staff:${staffId}`,
      staffId,
      tipo,
      at,
      terminalId,
      appVersion: cabecera(req, 'x-app-version-name') ?? cabecera(req, 'x-app-version'),
      // hz:be9ff982:D1 (Task 3): la caja CAPAZ que además manda la cabecera de pagados anota en la MISMA señal que sabe mostrarlos.
      ...(tipo === 'CAPAZ' && pideLosPagados(req) ? { pagados: true } : {}),
      // hz:a5bfc2b4:D1: y, por su lado, la que sabe mostrar lo ya pagado que espera su salida.
      ...(tipo === 'CAPAZ' && pideLasSalidas(req) ? { salida: true } : {}),
    })
  } catch (error) {
    logger.warn('[al-llegar] no se pudo anotar la señal de la caja; la caja recibe su lista igual', { venueId, tipo, error })
  }
}

const makeInbox = (delPanel: boolean) => async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { venueId } = req.params
    const filter = ((req.query.status as InboxFilter | undefined) ?? 'all') as InboxFilter
    // A8: el Zod de la ruta ya validó el cursor (y que sólo venga con `status=active`).
    const cursor = typeof req.query.cursor === 'string' ? req.query.cursor : undefined
    // hz:be9ff982:D1: los pagados que esperan su llegada, sólo para el panel. La caja los pide por su lista («Se prepara al llegar»).
    const cursorEnEspera = typeof req.query.cursorEnEspera === 'string' ? req.query.cursorEnEspera : undefined
    const [data, enEspera] = await Promise.all([
      listInbox({ venueId, filter, ...(cursor ? { activeCursor: cursor } : {}) }),
      // En la siguiente página de los activos no se repite. Si falla sola, la Bandeja sigue y sus campos se omiten: vacíos dirían «no hay».
      delPanel && !cursor
        ? listPagadosEnEspera({ venueId, ...(cursorEnEspera ? { cursor: cursorEnEspera } : {}) }).catch(error => {
            logger.error('[al-llegar] no se pudieron leer los pagados en espera; la Bandeja sale sin ellos', {
              venueId,
              error: error instanceof Error ? error.message : String(error),
            })
            return null
          })
        : null,
    ])
    // R13: el latido va DESPUÉS de listar bien (una bandeja que falla no mantiene abierta la tienda) y sólo con la app a la vista
    // (D662: también el POS en cualquier pantalla). H3: y sólo de quien puede contestar; un lector mira sin mantener abierta la tienda. Nunca le
    // cuesta la lista al restaurante.
    const latido = req.header(ONLINE_ORDERS_TRAY_HEADER) === '1' && (await canAnswerOrders(req, venueId).catch(() => false))
    if (latido) await touchInboxPoll(venueId).catch(() => false)
    // R13: el restaurante ve si su tienda está abierta, pausada, fuera de horario o sin aparato; 1b: y hasta cuándo, o si la
    // pausa es la del gerente (`manualPause`, que no se va sola). D662 v4: el panel nuevo avisa `?pausaSola=1` (sin cabecera nueva: el
    // CORS no la deja pasar); con él recibe cuándo se leyó el estado (antes de leer) y la próxima hora límite; sin él, la forma de la
    // pestaña vieja (`storeView`).
    const panelNuevo = req.query.pausaSola === '1'
    const leidoEn = new Date()
    const [state, siguiente] = await Promise.all([
      getAcceptingStatus(venueId, leidoEn).catch(() => null),
      panelNuevo ? proximaHoraLimite(venueId, leidoEn).catch(() => null) : Promise.resolve(null),
    ])
    const store = state ? storeView(state, { pestanaVieja: !panelNuevo }) : null
    const { sinLlegada, ...pagadosEnEspera } = enEspera ?? {}
    return res.json({
      success: true,
      data: {
        ...data,
        ...(enEspera ? { counts: { ...data.counts, sinLlegada }, pagadosEnEspera } : {}),
        store,
        ...(panelNuevo
          ? {
              storeReadAt: leidoEn.toISOString(),
              storeVersion: state?.versionDeAjustes ?? null,
              storeNextDeadlineAt: siguiente ? siguiente.toISOString() : null,
            }
          : {}),
      },
    })
  } catch (e) {
    return next(e)
  }
}

/** Apps (TPV y POS): su Bandeja, sin los pagados en espera. */
export const inbox = makeInbox(false)
/** Panel: la MISMA Bandeja, con la sección `pagadosEnEspera` y `counts.sinLlegada`. */
export const inboxPanel = makeInbox(true)

/**
 * Tienda híbrida (T12): «Por pagar» y «Por entregar». El latido (`x-online-orders-to-pay: 1`) dice a la tienda que hay una caja viva y
 * sólo cuenta de quien puede COBRAR (`payments:create`, no suplantando); sin la cabecera no late, y el panel nunca la manda.
 * D661 (r4 #4, Ruling 7): la caja actualizada que sabe avisar los pedidos pagados en línea manda además `x-online-orders-card-alert: 1`;
 * su latido sólo cuenta de quien puede ABRIRLOS (`orders:update`) y dice si la respuesta que recibe es RÁPIDA. Va DESPUÉS del de
 * folios, que es el que crea la fila de ajustes (éste sólo la actualiza).
 */
const makeToPay = (puedeLatir: boolean) => async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { venueId } = req.params
    const section = typeof req.query.section === 'string' ? (req.query.section as FolioSection) : undefined
    const cursor = typeof req.query.cursor === 'string' ? req.query.cursor : undefined
    // Pedir sin caja prendida (§3.6): la sección de los pedidos guardados sólo para la caja nueva (`x-online-orders-al-llegar: 1`) y el
    // panel (que no manda cabeceras: el CORS no las deja pasar). La caja vieja recibe exactamente lo de hoy.
    const conGuardados = !puedeLatir || req.header(ONLINE_ORDERS_AL_LLEGAR_HEADER) === '1'
    const q = typeof req.query.q === 'string' ? req.query.q : undefined
    // hz:be9ff982:D1: en esa sección, además los ya pagados con tarjeta: sólo la caja que sabe abrirlos (el panel los ve en su Bandeja).
    const conPagados = puedeLatir && pideLosPagados(req)
    // Shake al salir (hz:a5bfc2b4:D1): lo ya pagado que espera su hora, sólo para la caja que sabe mostrarlo y el panel que lo pide.
    const conSalidas = puedeLatir ? pideLasSalidas(req) : req.query.salidas === '1'
    const data = await listFolios({
      venueId,
      ...(section ? { section } : {}),
      ...(cursor ? { cursor } : {}),
      ...(conGuardados ? { alLlegar: { ...(q ? { q } : {}), ...(conPagados ? { pagados: true } : {}) } } : {}),
      ...(conSalidas ? { salidas: true } : {}),
    })
    // Pedir sin caja prendida (§3.9): la caja nueva (`x-online-orders-al-llegar: 1`) es CAPAZ si cobra y abre pedidos, si no SIN_PERMISO;
    // la vieja (sólo `x-online-orders-to-pay: 1`) es VIEJA si cobra. El panel nunca anota. Anotar no cambia la respuesta.
    const nueva = puedeLatir && req.header(ONLINE_ORDERS_AL_LLEGAR_HEADER) === '1'
    const porPagar = puedeLatir && req.header(ONLINE_ORDERS_TO_PAY_HEADER) === '1'
    // Si la base no deja leer un permiso (`null`), no late (como hoy) y no se anota nada: un tropiezo no marca «sin permiso» a una cajera.
    const cobra = nueva || porPagar ? await canDo(req, venueId, 'payments:create').catch(() => null) : false
    const latido = porPagar && cobra === true
    if (latido) await touchToPayPoll(venueId).catch(() => false)
    const abre = nueva && cobra === true ? await canAnswerOrders(req, venueId).catch(() => null) : false
    const tipo: TipoDeSenal | null =
      cobra === null || abre === null ? null : nueva ? (cobra && abre ? 'CAPAZ' : 'SIN_PERMISO') : latido ? 'VIEJA' : null
    // R2-5: la señal se anota sin que la respuesta la espere (la hora ya se tomó al entrar); una escritura lenta nunca demora la lista.
    void anotarLaCaja(req, venueId, tipo).catch(error =>
      logger.warn('[al-llegar] no se pudo anotar la señal de la caja; la caja recibe su lista igual', { venueId, tipo, error }),
    )
    // D661 (A, Ruling 41): la caja que avisa sólo se duerme (600 s) si su respuesta lenta quedó anotada: esa escritura apaga la marca
    // rápida con la que la tienda ofrece la tarjeta. Si la base no dejó anotarla (ni leer si esta sesión puede abrir pedidos), se le
    // contesta la cadencia rápida y sigue en 30 s hasta que se anote. Con una respuesta rápida un fallo no cambia nada (ya es 30).
    // D661 (A, Ruling 79): en la ruta de las apps una respuesta LENTA apaga la marca aunque no se anote latido (sin la cabecera: WINDOWS
    // sin foco, la TPV cobrando o bloqueada; o una sesión que no abre pedidos): esa caja también se duerme. Sólo apaga; si no pudo, 30 s.
    const rapida = data.pollSeconds <= TO_PAY_FAST_POLL_SECONDS
    const anotar = async () => {
      if (req.header(CARD_ALERT_HEADER) === '1' && (await canOpenPaidOnline(req, venueId))) await touchCardAlertPoll(venueId, rapida)
      else if (!rapida) await apagarMarcaRapida(venueId)
    }
    const anotada =
      !puedeLatir ||
      (await anotar().then(
        () => true,
        () => false,
      ))
    const state = await getAcceptingStatus(venueId).catch(() => null)
    // hz:1c2e2347:D4 (Codex r2 #2): los pagados en línea sólo los ve (y les suena, y los cuenta) quien puede abrirlos; de ahí salen el
    // timbre, el aviso y el contador de la TPV, del POS de ANDROID y de WINDOWS, también de las versiones viejas. Si la base no deja
    // leer el permiso, la lista se queda: abrir igual lo frena `pideCobrar`, y esconderle a la cajera un pagado lo dejaría vencer.
    const ocultarPagados = (await canOpenPaidOnline(req, venueId).catch(() => null)) === false
    return res.json({
      success: true,
      data: {
        ...data,
        ...(ocultarPagados && data.tarjetasPorAbrir?.length ? { tarjetasPorAbrir: [] } : {}),
        ...(anotada ? {} : { pollSeconds: TO_PAY_FAST_POLL_SECONDS }),
        store: state ? storeView(state) : null,
      },
    })
  } catch (e) {
    return next(e)
  }
}

/** Apps (TPV y POS): la lista con latido. */
export const toPay = makeToPay(true)
/** Panel: la MISMA lista, pero el servidor nunca lo cuenta como caja viva (no lee la cabecera), esté o no en CORS. */
export const toPayPanel = makeToPay(false)

/** Rappi 2b: los pedidos de plataforma que la caja cobra en efectivo (venta, propina y lo de la plataforma, en centavos). */
export const deliveryCash = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const cursor = typeof req.query.cursor === 'string' ? req.query.cursor : undefined
    return res.json({
      success: true,
      data: await listDeliveryCashPending({ venueId: req.params.venueId, ...(cursor !== undefined ? { cursor } : {}) }),
    })
  } catch (e) {
    return next(e)
  }
}

/**
 * D661: abrir un pedido pagado con tarjeta en «Nadie» lo COBRA, y sólo lo hace una caja actualizada: por sus rutas (`desdeCaja`) y con
 * `{ abrirPagadoEnLinea: true }`. El panel nunca abre (aunque mande el campo); una app vieja (sin el campo) recibe 409 OPEN_FROM_CAJA.
 */
const makeAccept = (desdeCaja: boolean) => async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { venueId, orderId } = req.params
    const estimatedMinutes = typeof req.body?.estimatedMinutes === 'number' ? req.body.estimatedMinutes : undefined
    const abrir = desdeCaja && req.body?.abrirPagadoEnLinea === true
    // D662 parte 2: esta puerta es una persona (caja o panel): su toque cuenta para la pausa sola.
    const r = await acceptOnlineOrder({
      venueId,
      orderId,
      staffId: staffOf(req),
      estimatedMinutes,
      porPersona: true,
      ...(abrir ? { abrirPagadoEnLinea: true as const } : {}),
      // Permisos 4e-1 (hz:1c2e2347:D7): el PIN de un gerente atado a ESTE pedido (sólo lo pone la ruta del POS).
      autorizacion: autorizacionDelRequest(req),
    })
    return replyDeAceptar(res, r)
  } catch (e) {
    return next(e)
  }
}

const acceptDesdeCaja = makeAccept(true)
/** hz:1c2e2347:D4: el mismo `checkPermission` de las rutas (su 403 con `required` y `overridable`, y el PIN del gerente). */
const pideCobrar = checkPermission('payments:create')

/**
 * Apps (TPV y POS): aceptar, y abrir un pedido pagado con tarjeta en «Nadie». La ruta ya pidió `orders:update`; abrir (= cobrar) pide
 * además `payments:create` (hz:1c2e2347:D4). Aceptar sin el campo (la aceptación de «Mi equipo») sigue igual.
 */
export const accept = async (req: Request, res: Response, next: NextFunction) => {
  if (req.body?.abrirPagadoEnLinea !== true) return acceptDesdeCaja(req, res, next)
  let paso = false
  await pideCobrar(req, res, () => {
    paso = true
  })
  if (paso) return acceptDesdeCaja(req, res, next)
}
/** Panel: la MISMA aceptación, pero nunca abre (cobra) un pedido pagado con tarjeta en «Nadie». */
export const acceptPanel = makeAccept(false)

/** Shake al salir (hz:a5bfc2b4:D1): la barra no espera a la salida de su clase. Contesta como «Aceptar». */
export const prepararYa = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { venueId, orderId } = req.params
    return replyDeAceptar(
      res,
      await prepararYaMismo({ venueId, orderId, staffId: staffOf(req), autorizacion: autorizacionDelRequest(req) }),
    )
  } catch (e) {
    return next(e)
  }
}

export const reject = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { venueId, orderId } = req.params
    const reason = req.body.reason as OnlineOrderRejectReason
    // Una nota de puros espacios no es nota: se guarda `null`, no `""`.
    const note = typeof req.body.note === 'string' ? req.body.note.trim() || null : null
    const autorizacion = autorizacionDelRequest(req) // Permisos 4e-1 (hz:1c2e2347:D7): sólo la pone la ruta del POS
    return reply(res, await rejectOnlineOrder({ venueId, orderId, staffId: staffOf(req), reason, note, porPersona: true, autorizacion }))
  } catch (e) {
    return next(e)
  }
}

export const ready = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { venueId, orderId } = req.params
    return reply(
      res,
      await markOnlineOrderReady({ venueId, orderId, staffId: staffOf(req), autorizacion: autorizacionDelRequest(req) }),
      'listo',
    )
  } catch (e) {
    return next(e)
  }
}

export const delivered = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { venueId, orderId } = req.params
    return reply(
      res,
      await markOnlineOrderDelivered({ venueId, orderId, staffId: staffOf(req), autorizacion: autorizacionDelRequest(req) }),
    )
  } catch (e) {
    return next(e)
  }
}

/** hz:be9ff982:D1: «Ya se entregó», sólo del panel: un pagado con tarjeta que venció sin que nadie marcara la llegada. */
export const entregadoSinLlegadaPanel = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { venueId, orderId } = req.params
    const r = await entregadoSinLlegada({ venueId, orderId, staffId: staffOf(req) })
    if (r.outcome !== 'PAYMENT_REQUIRED') return reply(res, r)
    // Ya se había pagado: si hoy debe algo es por sus cobros o devoluciones, no porque falte cobrarlo.
    return res.status(409).json({
      success: false,
      code: 'PAYMENT_REQUIRED',
      error: 'La cuenta de este pedido ya no está pagada completa. Revisa sus cobros y devoluciones antes de marcarlo entregado.',
    })
  } catch (e) {
    return next(e)
  }
}

export const cancel = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { venueId, orderId } = req.params
    return reply(
      res,
      await cancelOnlineOrderByStaff({ venueId, orderId, staffId: staffOf(req), autorizacion: autorizacionDelRequest(req) }),
    )
  } catch (e) {
    return next(e)
  }
}

/** R12: se frena la tienda 15/30/60 minutos o se reanuda (`minutes: null`). Permiso `online-orders:pause` (founder, 16-oct). */
export const pause = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { venueId } = req.params
    const minutes = (req.body?.minutes ?? null) as FloorPauseMinutes | null
    return res.json({ success: true, data: await pauseOnlineOrdering(venueId, minutes, staffOf(req)) })
  } catch (e) {
    return next(e)
  }
}

/**
 * F12 4b: «Ya llegó». Todo desenlace (también `VENCIDO`, `CAMBIO_DE_TOTAL`…) es un 200 que la caja pinta; un guardado que no existe
 * en esta sucursal es 404, y una falla al verificar el plan o de la base sale como error. El cuerpo ya lo validó `yaLlegoSchema`; el
 * reloj lo lee el servicio bajo sus candados (R1).
 */
export const yaLlego = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { venueId, guardadoId } = req.params
    const { totalAceptado, quitarBeneficios } = (req.body ?? {}) as { totalAceptado?: string; quitarBeneficios?: BeneficioElegido[] }
    const autorizacion = autorizacionDelRequest(req)
    const data = await convertirGuardado({ venueId, guardadoId, staffId: staffOf(req), totalAceptado, quitarBeneficios, autorizacion })
    // Permisos 4d-2 (Codex código r1 #1): con el PIN de un gerente, si ESTA sesión puede cobrar ahora (la lista de la terminal puede
    // tener hasta 5 min); la terminal sólo abre el cobro con `true`. Sin PIN la sesión ya pasó los dos permisos: no se agrega nada.
    return res.json({
      success: true,
      data: autorizacion ? { ...data, puedeCobrar: !(autorizacion.faltan ?? []).includes('payments:create') } : data,
    })
  } catch (e) {
    return next(e)
  }
}

/**
 * hz:be9ff982:D1: «Ya llegó» de un pedido que ya se pagó con tarjeta. Todo desenlace (también `VENCIDO_PAGADO`, `CONFIRMANDO_PAGO` y
 * `CANCELADO`) es un 200 que la caja pinta; uno que no existe en esta sucursal es 404. Nunca manda a cobrar: no lleva `puedeCobrar`.
 */
export const yaLlegoDePagado = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { venueId, orderId } = req.params
    const data = await yaLlegoPagado({ venueId, orderId, staffId: staffOf(req), autorizacion: autorizacionDelRequest(req) })
    return res.json({ success: true, data })
  } catch (e) {
    return next(e)
  }
}

/**
 * Pedir sin caja prendida: cancelar un pedido guardado. Todo desenlace (CANCELADO, CANCELADO_POR_CLIENTA, YA_LLEGO, VENCIDO) es un 200
 * que la caja o el panel pintan; uno que no existe en esta sucursal es 404. El reloj lo lee el servicio bajo sus candados.
 */
const cancelarGuardadoPor = (por: PuertaDeCancelar) => async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { venueId, guardadoId } = req.params
    return res.json({
      success: true,
      data: await cancelarElGuardado({ venueId, guardadoId, por, staffId: staffOf(req), autorizacion: autorizacionDelRequest(req) }),
    })
  } catch (e) {
    return next(e)
  }
}
export const cancelarGuardado = cancelarGuardadoPor('CAJA')
export const cancelarGuardadoPanel = cancelarGuardadoPor('PANEL')

const needsDevice = (res: Response) =>
  res.status(400).json({ success: false, code: 'DEVICE_ID_REQUIRED', error: 'Falta la cabecera x-device-id.' })

export const printClaim = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const deviceId = deviceOf(req)
    if (!deviceId) return needsDevice(res)
    const { venueId, orderId } = req.params
    // D661 (F1, Ruling 37): la caja que marca «POSIBLE REPETIDA» lo dice con la cabecera de los avisos de tarjeta.
    const marcaRepetida = req.header(CARD_ALERT_HEADER) === '1'
    return res.json({ success: true, data: await reclamarComanda(venueId, orderId, deviceId, new Date(), marcaRepetida) })
  } catch (e) {
    return next(e)
  }
}

/** `ok: false` = ya estaba sellada o este aparato perdió el reclamo (venció y otro lo tomó). NO significa «reimprime». */
export const printConfirm = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const deviceId = deviceOf(req)
    if (!deviceId) return needsDevice(res)
    const { venueId, orderId } = req.params
    return res.json({ success: true, data: await confirmOnlineOrderPrinted(venueId, orderId, deviceId) })
  } catch (e) {
    return next(e)
  }
}
