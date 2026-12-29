// src/services/mobile/avisoDeVentaSinRed.ts
import { NotificationChannel, NotificationPriority, NotificationType, Prisma, StaffRole } from '@prisma/client'
import type { NextFunction, Request, Response } from 'express'
import prisma from '@/utils/prismaClient'
import logger from '@/config/logger'
import { logAction } from '@/services/dashboard/activity-log.service'
import { payLaterDesdeMetodoDePago } from '@/services/shared/porCobrar'

/**
 * «Cobrar sin red» (S7): una venta que la terminal hizo sin red y que, al subir, llegó con problema. El dinero ya se cobró, así que
 * nunca se pierde en silencio: OWNER y ADMIN activos del negocio reciben un aviso en el panel y queda `VENTA_SIN_RED_<AVISO>` en la
 * bitácora.
 * - `RECHAZADA`: el servidor no la registró con una respuesta que la terminal da por DEFINITIVA (400, 404, 422, o un 409
 *   `IDEMPOTENCY_KEY_REUSED`); la venta sigue en la terminal como «con problema» y se puede registrar a mano.
 * - `REINTENTANDO`: el servidor todavía no la acepta (401, 403 y los demás 4xx que la terminal REINTENTA sola): se dice qué revisar
 *   (permiso, sesión) y NUNCA «regístrala a mano» (Codex servidor r1 #4: al devolver el permiso la cola la subiría otra vez).
 * - `PRECIO_CAMBIADO`: se registró, pero el total del servidor ya no es lo cobrado (precio visto no reconocido, saldo o sobrepago).
 * - `TURNO_CERRADO`: se registró sin turno porque el suyo ya se cerró (`SALE_SHIFT_CLOSED`); se concilia contra SU corte.
 * - `DESCUENTO_SIN_PERMISO` (hz:e0b12f00:D2): una venta del POS con un «Descuento de la cuenta» que deja los productos en $0, hecha sin
 *   permiso de cortesía, que llegó de la cola o de una app que no pide el PIN: se registró (rechazarla la perdería) y se avisa.
 * - `DESCUENTO_SIN_APROBACION` (D22): una venta de la cola (POS o terminal) con un % o fijo que «Requiere aprobación» entró sin ella
 *   (#428: lo cobrado ya ocurrió). La marca de la cola la manda el cliente, así que también avisa de quien la finge en línea.
 *
 * Sólo para la cola de una terminal: `isOfflineReplay` y un token con serial de terminal (la cola de Android no lo trae).
 */
export type AvisoVentaSinRed =
  | 'RECHAZADA'
  | 'REINTENTANDO'
  | 'PRECIO_CAMBIADO'
  | 'TURNO_CERRADO'
  | 'DESCUENTO_SIN_PERMISO'
  | 'DESCUENTO_SIN_APROBACION'

export interface DatosDelAviso {
  /** La llave de la venta (`externalId` de la orden = `idempotencyKey` del pago): con ella se deduplica. */
  externalId: string
  terminalSerial?: string
  montoCents?: number
  motivo?: string
  orderId?: string
  /** Quien cobró (el usuario del token), para la bitácora. */
  staffId?: string
  /** D22: los descuentos que entraron sin aprobación, el nombre de quien subió la venta y las horas (ISO) que declaró el aparato y de llegada. */
  descuentos?: Array<{ nombre: string; importeCents: number }>
  quien?: string
  horaDelAparato?: string
  llegada?: string
  /** Redondeo de efectivo: el ajuste y el efectivo que se quedó en el cajón por la venta (centavos). Sólo cuenta si el ajuste no es 0. */
  cashRoundingCents?: number
  cashRetainedCents?: number
  /** hz:ec8ddb18:D3: es un «Pagar después»: nadie ha cobrado nada, así que el aviso nunca dice «el dinero ya se cobró, regístrala a mano». */
  pagarDespues?: boolean
  /**
   * hz:de3ca3e4:D1 (Codex a-plan r3 #5 y r4 #5): lo que consta cerrado AL MANDAR el aviso de una venta apartada. Sin el campo (avisos
   * de antes) el texto queda como siempre.
   */
  cierre?: CierreDeLaVentaApartada
}

/** Una caja cerrada de la venta: su nombre, la hora de su cierre y si tiene un importe contado (si no, no hay corte que conciliar). */
type CajaCerrada = { nombre: string; cerradaA: string | null; contada: boolean }

/** Lo que consta cerrado de una venta apartada, leído al mandar el aviso (nunca el motivo con que se apartó). */
export type CierreDeLaVentaApartada = { tipo: 'TURNO'; caja?: CajaCerrada } | ({ tipo: 'CAJA' } & CajaCerrada) | { tipo: 'NINGUNO' }

/**
 * hz:de3ca3e4:D1 (Codex a-plan r3 #5 y r4 #5): al mandar el aviso se lee el estado REAL del turno y de la caja de la venta (sus marcas en
 * `posRawData`, también en un reintento: nunca lo vivo del cobro). Un turno en `CLOSING` cuyo cierre falló vuelve a `OPEN`: decir «se
 * cerró su turno» sería falso.
 */
export async function cierreDeLaVentaApartada(venueId: string, paymentId: string): Promise<CierreDeLaVentaApartada> {
  const pago = await prisma.payment.findFirst({ where: { id: paymentId, venueId }, select: { posRawData: true } })
  const marcas = (pago?.posRawData ?? {}) as { ventaDeTurnoCerrado?: unknown; cajaDeLaVentaCerrada?: unknown; cajaDeLaVenta?: unknown }
  const texto = (v: unknown) => (typeof v === 'string' && v.length > 0 ? v : null)
  const turnoId = texto(marcas.ventaDeTurnoCerrado)
  const cajaId = texto(marcas.cajaDeLaVentaCerrada) ?? texto(marcas.cajaDeLaVenta)
  const gaveta = cajaId
    ? await prisma.cashDrawerSession.findFirst({
        where: { id: cajaId, venueId },
        select: { status: true, closedAt: true, actualAmount: true, cashRegister: { select: { name: true } } },
      })
    : null
  const caja: CajaCerrada | undefined =
    gaveta?.status === 'CLOSED'
      ? {
          nombre: gaveta.cashRegister?.name ?? 'Caja principal',
          cerradaA: gaveta.closedAt?.toISOString() ?? null,
          // Codex a-codigo-r1 #3: sólo un importe contado (también $0) es conteo; quién cerró, no.
          contada: gaveta.actualAmount != null,
        }
      : undefined
  if (turnoId) {
    const turno = await prisma.shift.findFirst({ where: { id: turnoId, venueId }, select: { status: true } })
    if (turno?.status === 'CLOSED') return caja ? { tipo: 'TURNO', caja } : { tipo: 'TURNO' }
  }
  return caja ? { tipo: 'CAJA', ...caja } : { tipo: 'NINGUNO' }
}

const TANDA = 50
const ENTIDAD = 'VentaSinRed'
/**
 * Avisos en curso: la terminal reintenta sin esperar a que termine el aviso del intento anterior, y el dedupe de la base
 * (consulta-luego-escribe) no ve lo que todavía no se escribe. Medido contra Postgres: dos 403 seguidos daban 4 notificaciones.
 * ponytail: candado en memoria, basta con UNA instancia del servidor (hoy, sin Redis); con varias, `pg_advisory_xact_lock` por llave.
 */
const enCurso = new Set<string>()
const MXN = new Intl.NumberFormat('es-MX', { style: 'currency', currency: 'MXN' })

// S3: el POS (ANDROID/iOS) no tiene serial de terminal: su venta apartada también avisa, como «Un aparato».
const deLaTerminal = (d: DatosDelAviso) => (d.terminalSerial ? `La terminal ${d.terminalSerial}` : 'Un aparato')
export const porMonto = (d: Pick<DatosDelAviso, 'montoCents'>) =>
  typeof d.montoCents === 'number' ? ` por ${MXN.format(d.montoCents / 100)}` : ''
/** Redondeo de efectivo: « ($40.00 en efectivo, incluye redondeo +$0.08)», sólo cuando hubo ajuste. Lo reusan los avisos de caja. */
export const conRedondeo = (d: Pick<DatosDelAviso, 'cashRoundingCents' | 'cashRetainedCents'>) =>
  typeof d.cashRoundingCents === 'number' && d.cashRoundingCents !== 0 && typeof d.cashRetainedCents === 'number'
    ? ` (${MXN.format(d.cashRetainedCents / 100)} en efectivo, incluye redondeo ${d.cashRoundingCents > 0 ? '+' : '−'}${MXN.format(Math.abs(d.cashRoundingCents) / 100)})`
    : ''
/** Fecha y hora en la zona del NEGOCIO (nunca la del servidor, que corre en UTC): «13 nov, 02:31 p.m.». */
const aLas = (iso: string, zona: string) =>
  new Date(iso).toLocaleString('es-MX', { timeZone: zona, day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })

type Texto = { title: string; message: string; priority: NotificationPriority }

/** hz:ec8ddb18:D3: los mismos avisos cuando la venta es un «Pagar después» de la terminal (sus textos, en «Cuentas por cobrar» de la TPV). */
const TEXTOS_DE_PAGAR_DESPUES: Partial<Record<AvisoVentaSinRed, (d: DatosDelAviso) => Texto>> = {
  RECHAZADA: d => ({
    title: 'Una cuenta de «Pagar después» no se pudo guardar',
    message: `${deLaTerminal(d)} guardó una cuenta de «Pagar después» y, al subirla, el sistema no la aceptó${d.motivo ? ` («${d.motivo}»)` : ''}. Todavía no aparece como deuda de tu cliente. No la captures aparte: en esa terminal, en «Cuentas por cobrar», toca «Regresar a Cobrar».`,
    priority: NotificationPriority.HIGH,
  }),
  REINTENTANDO: d => ({
    // Un 403 llega antes de buscar la llave: el primer envío pudo guardarla (Codex código r4 #2).
    title: 'Falta confirmar una cuenta de «Pagar después»',
    message: `${deLaTerminal(d)} guardó una cuenta de «Pagar después» y no ha podido confirmar que llegó${d.motivo ? ` («${d.motivo}»)` : ''}. Puede que ya esté guardada. No la captures aparte, quedaría dos veces: la terminal lo sigue revisando sola. Revisa que quien usa la terminal siga activo y con permiso para crear ventas en este negocio.`,
    priority: NotificationPriority.HIGH,
  }),
  PRECIO_CAMBIADO: d => ({
    title: 'Una cuenta de «Pagar después» quedó con otro precio',
    message: `${deLaTerminal(d)} subió una cuenta de «Pagar después» que guardó sin conexión${d.motivo ? `: ${d.motivo}` : ''}. Revisa la cuenta antes de cobrarla.`,
    priority: NotificationPriority.NORMAL,
  }),
}

const TEXTOS: Record<AvisoVentaSinRed, (d: DatosDelAviso, zona: string) => Texto> = {
  RECHAZADA: d => ({
    title: 'Una venta sin conexión no se pudo registrar',
    message: `${deLaTerminal(d)} cobró una venta${porMonto(d)} sin conexión y, al subirla, el sistema no la registró${d.motivo ? ` («${d.motivo}»)` : ''}. El dinero ya se cobró: la venta sigue guardada en la terminal como «con problema». Revísala con quien cobró y, si hace falta, regístrala a mano.`,
    priority: NotificationPriority.HIGH,
  }),
  REINTENTANDO: d => ({
    title: 'Una venta sin conexión todavía no se puede subir',
    message: `${deLaTerminal(d)} cobró una venta${porMonto(d)} sin conexión y el sistema todavía no la acepta${d.motivo ? ` («${d.motivo}»)` : ''}. El dinero ya se cobró y la terminal la sigue reintentando sola: no la registres a mano, se registraría dos veces. Revisa que quien cobró siga activo y con permiso para cobrar en este negocio, y que la sesión de la terminal siga abierta; en cuanto se corrija, la venta sube sola.`,
    priority: NotificationPriority.HIGH,
  }),
  PRECIO_CAMBIADO: d => ({
    title: 'Una venta sin conexión no cuadra con lo cobrado',
    message: `${deLaTerminal(d)} subió una venta${porMonto(d)} que hizo sin conexión, pero el total del sistema ya no es lo que se cobró${d.motivo ? `: ${d.motivo}` : ''}. Revisa la orden.`,
    priority: NotificationPriority.NORMAL,
  }),
  DESCUENTO_SIN_PERMISO: d => ({
    title: 'Una venta quedó en $0 con un descuento sin permiso de cortesía',
    message: `${deLaTerminal(d)} registró una venta con un «Descuento de la cuenta»${typeof d.montoCents === 'number' ? ` de ${MXN.format(d.montoCents / 100)}` : ''} que deja los productos en $0 (una cortesía), hecho por alguien sin permiso de cortesía. Llegó de la cola sin conexión o de una app sin actualizar, así que se registró para no perder la venta. Revísala con quien la hizo.`,
    priority: NotificationPriority.HIGH,
  }),
  DESCUENTO_SIN_APROBACION: (d, zona) => ({
    title: 'Un descuento que pide aprobación entró sin aprobación',
    message: `${deLaTerminal(d)} subió como venta hecha sin conexión una venta con ${(d.descuentos ?? []).map(x => `«${x.nombre}» (${MXN.format(x.importeCents / 100)})`).join(', ') || 'un descuento'}, que necesita la aprobación de un gerente, y entró sin la aprobación para no perder lo cobrado.${d.quien ? ` La subió ${d.quien}.` : ''} ${d.horaDelAparato ? `Según el aparato, se hizo el ${aLas(d.horaDelAparato, zona)}` : 'El aparato no mandó la hora en que se hizo'}${d.llegada ? `; llegó el ${aLas(d.llegada, zona)}` : ''}. Revísala con quien la subió: si no se hizo sin conexión, el descuento se puso sin permiso.`,
    priority: NotificationPriority.HIGH,
  }),
  TURNO_CERRADO: (d, zona) => {
    // hz:de3ca3e4:D1: el texto nombra lo que consta cerrado AL MANDARLO. No dice «sin conexión» (r2: `isOfflineReplay` también marca el
    // reintento de un cobro en línea) y sólo manda a conciliar si una persona contó esa caja. Sin `cierre` (avisos de antes), como siempre.
    const c = d.cierre
    if (!c) {
      return {
        title: 'Llegó una venta de una caja ya cerrada',
        message: `${deLaTerminal(d)} subió una venta${porMonto(d)}${conRedondeo(d)} que hizo sin conexión en una caja que ya se cerró. No se sumó a la caja abierta ni cambió el corte firmado: concíliala contra el corte de su caja.`,
        priority: NotificationPriority.HIGH,
      }
    }
    const venta = `${deLaTerminal(d)} registró una venta${porMonto(d)}${conRedondeo(d)}`
    const laCaja = (caja: CajaCerrada) => `«${caja.nombre}»${caja.cerradaA ? `, cerrada el ${aLas(caja.cerradaA, zona)}` : ''}`
    if (c.tipo === 'TURNO') {
      return {
        title: 'Llegó una venta de una caja ya cerrada',
        message: `${venta} que llegó después de que se cerró su caja${c.caja ? ` (${laCaja(c.caja)})` : ''}. No se sumó a la caja abierta.${c.caja?.contada ? ' Concíliala contra el corte de su caja.' : ''}`,
        priority: NotificationPriority.HIGH,
      }
    }
    if (c.tipo === 'CAJA') {
      return {
        title: 'Llegó una venta de una caja ya cerrada',
        message: `${venta} que llegó después de que se cerró la caja ${laCaja(c)}. No se sumó a ninguna caja abierta.${c.contada ? ' Concíliala contra el corte de esa caja.' : ''}`,
        priority: NotificationPriority.HIGH,
      }
    }
    return {
      title: 'Una venta quedó aparte',
      message: `${venta} que quedó aparte: no se sumó a ninguna caja ni corte. Revísala con la caja abierta.`,
      priority: NotificationPriority.HIGH,
    }
  },
}

/**
 * Avisa a OWNER y ADMIN activos, uno por persona, venta y aviso (como `notifyShopify`: tandas con cursor y dedupe con una consulta
 * agrupada), y anota la bitácora una sola vez por venta y aviso. Nunca lanza: lo llaman después de responder.
 *
 * ⚠️ LÍMITE DECLARADO: el dedupe de la base no es atómico. Dentro de un proceso lo cubre `enCurso`; dos instancias a la vez podrían
 * repetir un aviso. El daño es una repetición, nunca una pérdida.
 */
export async function avisarVentaSinRed(venueId: string, aviso: AvisoVentaSinRed, data: DatosDelAviso): Promise<void> {
  const clave = `${venueId}:${aviso}:${data.externalId}`
  // El intento en curso ya avisa; si fallara, el siguiente reintento de la terminal vuelve a intentarlo.
  if (enCurso.has(clave)) return
  enCurso.add(clave)
  try {
    await avisarContandoFallas(venueId, aviso, data)
  } catch (err) {
    logger.error(`[VENTA SIN RED] no se pudo avisar ${aviso} de ${data.externalId} al negocio ${venueId}: ${(err as Error).message}`)
  } finally {
    enCurso.delete(clave)
  }
}

/**
 * S3 «Efectivo sin red en el turno correcto» (Codex plan r3 #6 y r4 #3): el emisor DURABLE del aviso de una venta apartada, el que usa
 * el trabajador de efectos del cobro (`AVISO_TURNO_CERRADO`). A diferencia de `avisarVentaSinRed`, LANZA mientras no conste la
 * notificación de cada OWNER/ADMIN activo —o si otra ejecución tiene la llave en vuelo (`AVISO_EN_CURSO`)—, para que el efecto se
 * quede pendiente y se reintente; nunca queda «hecho» sin notificación. Un negocio que ya no existe no tiene a quién avisar: termina.
 */
export async function enviarAvisoDeVentaSinRed(venueId: string, aviso: AvisoVentaSinRed, data: DatosDelAviso): Promise<void> {
  const clave = `${venueId}:${aviso}:${data.externalId}`
  if (enCurso.has(clave)) throw new Error('AVISO_EN_CURSO')
  enCurso.add(clave)
  try {
    const fallas = await avisarContandoFallas(venueId, aviso, data)
    if (fallas > 0) throw new Error(`AVISO_INCOMPLETO: ${fallas} notificación(es) sin crear`)
  } finally {
    enCurso.delete(clave)
  }
}

/** El cuerpo común: bitácora una vez, una notificación por persona que falte. Devuelve cuántas no se pudieron crear. */
async function avisarContandoFallas(venueId: string, aviso: AvisoVentaSinRed, data: DatosDelAviso): Promise<number> {
  let fallas = 0
  const venue = await prisma.venue.findUnique({ where: { id: venueId }, select: { slug: true, timezone: true } })
  if (!venue) return 0
  const action = `VENTA_SIN_RED_${aviso}`
  const yaAnotada = await prisma.activityLog.findFirst({
    where: { venueId, action, entity: ENTIDAD, entityId: data.externalId },
    select: { id: true },
  })
  if (!yaAnotada) {
    await logAction({
      venueId,
      staffId: data.staffId ?? null,
      action,
      entity: ENTIDAD,
      entityId: data.externalId,
      data: {
        terminalSerial: data.terminalSerial ?? null,
        montoCents: data.montoCents ?? null,
        motivo: data.motivo ?? null,
        orderId: data.orderId ?? null,
      },
    })
  }

  // El envío carga correo, push y WhatsApp: se importa aquí para que los servicios de cobro no los arrastren al cargar.
  const { getNotificationPreferences, sendNotification } = await import('@/services/dashboard/notification.service')
  const llave = `${aviso}:${data.externalId}`
  const deEsteAviso = (data.pagarDespues && TEXTOS_DE_PAGAR_DESPUES[aviso]) || TEXTOS[aviso]
  const texto = deEsteAviso(data, venue.timezone || 'America/Mexico_City')
  let cursor: string | undefined
  for (;;) {
    const tanda = await paginaDeAvisados(prisma, venueId, cursor)
    if (tanda.length === 0) return fallas
    const ids = [...new Set(tanda.map(t => t.staffId))]
    const ya = await prisma.notification.groupBy({
      by: ['recipientId'],
      where: { venueId, type: NotificationType.ALERT, entityType: ENTIDAD, entityId: llave, recipientId: { in: ids } },
    })
    const avisados = new Set(ya.map(n => n.recipientId))
    for (const staffId of ids) {
      if (avisados.has(staffId)) continue
      try {
        const creada = await sendNotification({
          recipientId: staffId,
          venueId,
          type: NotificationType.ALERT,
          title: texto.title,
          message: texto.message,
          ...(data.orderId ? { actionUrl: `/venues/${venue.slug}/orders/${data.orderId}`, actionLabel: 'Ver la orden' } : {}),
          entityType: ENTIDAD,
          entityId: llave,
          priority: texto.priority,
          channels: [NotificationChannel.IN_APP],
          metadata: { aviso, ...data },
        })
        // 🔴 Codex r1 (código) #3: `sendNotification` devuelve `null` SIN crear la fila en dos casos. Si la persona apagó este tipo de
        // aviso, se respeta su decisión (cuenta como avisada); si sólo está en su horario de silencio, NO: queda pendiente y el
        // trabajador de efectos lo reintenta cuando termine.
        if (!creada && (await getNotificationPreferences(staffId, venueId, NotificationType.ALERT)).enabled) {
          fallas++
          logger.info(`[VENTA SIN RED] ${aviso} para ${staffId} pospuesto (horario de silencio)`)
        }
      } catch (err) {
        fallas++
        logger.error(`[VENTA SIN RED] no se pudo avisar ${aviso} a ${staffId}: ${(err as Error).message}`)
      }
    }
    if (tanda.length < TANDA) return fallas
    cursor = tanda[tanda.length - 1].id
  }
}

const DUENOS = [StaffRole.OWNER, StaffRole.ADMIN]

/**
 * Quién recibe un aviso de la caja (éste y los de «Efectivo sin corte» y «Llegó después», hz:de3ca3e4:D1): OWNER y ADMIN activos del
 * negocio, más `extra` si sigue activo en él. Una página (`TANDA`) a la vez, desde `cursor`.
 */
export function paginaDeAvisados(
  db: Pick<Prisma.TransactionClient, 'staffVenue'>,
  venueId: string,
  cursor?: string,
  extra?: string | null,
): Promise<Array<{ id: string; staffId: string }>> {
  return db.staffVenue.findMany({
    where: {
      venueId,
      active: true,
      ...(extra ? { OR: [{ role: { in: DUENOS } }, { staffId: extra }] } : { role: { in: DUENOS } }),
      ...(cursor ? { id: { gt: cursor } } : {}),
    },
    select: { id: true, staffId: true },
    orderBy: { id: 'asc' },
    take: TANDA,
  })
}

/**
 * 4xx que la terminal reintenta sola y que no merecen aviso (un conflicto pasajero, demasiadas peticiones). Un 5xx tampoco: la
 * venta aún puede registrarse en el siguiente intento, y avisar «rechazada» invitaría a registrarla a mano dos veces.
 */
const SIN_AVISO = new Set([409, 429])
/** Los que la terminal da por DEFINITIVOS (`SyncOutcome.kt`, `PERMANENT_HTTP_CODES`): sólo éstos dicen «regístrala a mano». */
const DEFINITIVOS = new Set([400, 404, 422])
/** Un 409 con esta llave ocupada por OTRA operación nunca se resuelve repitiendo la misma petición (Codex servidor r1 #7). */
const LLAVE_OCUPADA = 'IDEMPOTENCY_KEY_REUSED'

/**
 * Middleware de las puertas de la cola (crear orden y pagar de mobile, `/tpv/fast` y `/tpv/orders/:o`). Va DESPUÉS de autenticar y
 * ANTES de `checkPermission`, y se cuelga de `finish`: así también avisa del 403 del permiso y de los 400 que el controlador
 * devuelve directo o por el manejador de errores. Nunca cambia la respuesta: sólo la lee.
 */
export function avisarSiLaVentaDeLaColaFalla(req: Request, res: Response, next: NextFunction): void {
  const cuerpo = req.body ?? {}
  const serial = req.authContext?.terminalSerialNumber
  // Se toman aquí y no en `finish`: si el error sale del router hacia el manejador de errores, Express restaura `req.params`.
  const { venueId, orderId } = req.params
  // El cuerpo todavía no pasó por ningún validador: la llave se acota al largo de la columna de la orden.
  const externalId = [cuerpo.externalId, cuerpo.idempotencyKey, orderId].find(
    (v): v is string => typeof v === 'string' && v.length > 0 && v.length <= 255,
  )
  // Sólo la cola de una terminal, y sólo hacia el negocio de su token: un token nunca hace avisar a un negocio ajeno.
  if (cuerpo.isOfflineReplay !== true || !serial || !venueId || venueId !== req.authContext?.venueId || !externalId) return next()

  let mensaje: string | undefined
  let codigo: unknown
  const json = res.json.bind(res)
  res.json = ((respuesta?: any) => {
    // Algunos mensajes repiten lo que mandó el cliente: se acota antes de llevarlo al aviso.
    if (typeof respuesta?.message === 'string') mensaje = respuesta.message.slice(0, 300)
    codigo = respuesta?.code
    return json(respuesta)
  }) as Response['json']

  res.on('finish', () => {
    const status = res.statusCode
    if (status < 400 || status >= 500) return
    const definitiva = DEFINITIVOS.has(status) || (status === 409 && codigo === LLAVE_OCUPADA)
    if (!definitiva && SIN_AVISO.has(status)) return
    void avisarVentaSinRed(venueId, definitiva ? 'RECHAZADA' : 'REINTENTANDO', {
      externalId,
      terminalSerial: serial,
      montoCents: typeof cuerpo.amount === 'number' ? cuerpo.amount : undefined,
      motivo: mensaje ? `${mensaje} (${status})` : `respuesta ${status}`,
      orderId,
      staffId: req.authContext?.userId,
      pagarDespues: payLaterDesdeMetodoDePago(cuerpo.paymentMethod) === true,
    })
  })
  next()
}
