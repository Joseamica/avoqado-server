/**
 * Que la cocina pueda decir "sí lo hago" o "no puedo" a un pedido de marketplace.
 *
 * 🔴 POR QUÉ EXISTE: el modo MANUAL ya se podía activar desde el dashboard, pero NO había
 * forma de aceptar un pedido. El resultado era una trampa perfecta: el dueño prende MANUAL
 * creyendo que va a revisar cada pedido, entran los pedidos, nadie puede aceptarlos, y Uber
 * los cancela a los ~11.5 minutos. TODOS. En silencio, y sin que nada falle.
 *
 * 🔴 Y responde la otra mitad del problema: ¿qué pasa cuando el marketplace vende algo que
 * la cocina no puede preparar? Pasa de verdad —un venue sin inventario nunca marca nada como
 * agotado, así que Uber lo sigue vendiendo—, y hasta hoy el personal no tenía salida: el
 * pedido se aceptaba solo y llegaba a la cocina un platillo imposible.
 *
 * Hay DOS momentos y no son lo mismo:
 *   · ANTES de aceptar  → `denyDeliveryOrder`. Es un rechazo limpio; el cliente se entera
 *     de inmediato y Uber le devuelve su dinero sin fricción.
 *   · DESPUÉS de aceptar → cancelar (`cancelDeliveryOrder`). Ya dijimos que sí, así que
 *     cuesta más caro: el cliente ya está esperando. Sigue siendo mejor que no entregar.
 *     🔴 Sólo si el proveedor cancela por API (F2): si no, aquí no se cancela nada y la cocina
 *     recibe qué hacer (`PROVEEDOR_NO_CANCELA`).
 */
import { DeliveryProvider, OrderStatus, Prisma } from '@prisma/client'

import logger from '@/config/logger'
import { logAction } from '@/services/dashboard/activity-log.service'
import { laCocinaLoTerminoSql } from '@/services/shared/pagadaPeroAbierta'
import prisma from '@/utils/prismaClient'

import { adapterFor, hasAdapter } from './adapterRegistry'
import { cancelDeliveryOrder } from './cancelDeliveryOrder.service'
import { soltarReserva, tomarReserva, withDeliveryOrderLock, type OperacionDeReparto } from './deliveryOrderLock'
import { TEXTO_PROVEEDOR_NO_CANCELA, type ActionResult, type DenyReason } from './types'

export type MotivoRechazo = DenyReason

export interface RespuestaPedido {
  outcome:
    | 'ACCEPTED'
    | 'DENIED'
    | 'CANCELLED'
    | 'READY'
    | 'ALREADY_DONE'
    | 'NOT_A_DELIVERY_ORDER'
    | 'FAILED'
    // Spec §3.2: otra salida a Uber tiene tomado el pedido — no se le habla a Uber.
    | 'OP_IN_PROGRESS'
    // Hay un retiro de renglón PENDING|UNCERTAIN: un cambio a la vez por pedido.
    | 'LINE_ACTION_IN_PROGRESS'
    // hz:0a8a6dbd:D6: queda otra comanda del pedido por preparar; el «listo» sale con la última.
    | 'KITCHEN_NOT_DONE'
    // 🔴 El proveedor ya no admite la acción (`ActionResult.terminal`): se dejó de intentar. NUNCA significa «hecho».
    | 'NO_REINTENTAR'
    // 🔴 F2: pedido YA ACEPTADO de un proveedor sin cancelación por API. NO se canceló en ningún lado: `mensaje` dice qué hacer.
    | 'PROVEEDOR_NO_CANCELA'
  error?: string
  /** Con `OP_IN_PROGRESS`: qué operación tiene el pedido. */
  ocupadaPor?: OperacionDeReparto
  /** Con `PROVEEDOR_NO_CANCELA`: qué debe hacer la cocina, en español y listo para mostrarse. */
  mensaje?: string
}

/**
 * ¿Esta respuesta del proveedor PRUEBA que la acción ocurrió? Sólo un 2xx/3xx. El 409 sigue
 * siendo "ok" en el adaptador (no repetir la acción), pero no acredita nada: puede significar
 * "ya estaba" o "el estado es otro". Y el placeholder MANUAL del auto-accept trae status 0.
 */
export const esEvidenciaHttp = (status: number) => status >= 200 && status < 400

type Salida = { tipo: 'BLOQUEADA'; respuesta: RespuestaPedido } | { tipo: 'TARDIA' } | { tipo: 'HECHA'; r: ActionResult }

/**
 * Protocolo de reserva de spec §3.2, igual para accept · ready · deny (y el retiro):
 *  (a) tomar la reserva con token — si otra operación la tiene viva, no se le habla a Uber;
 *  (b) la llamada HTTP, FUERA de todo candado de Postgres;
 *  (c) bajo el candado: soltar la reserva y aplicar el resultado SÓLO si la reserva seguía
 *      siendo nuestra. Si no, el resultado es TARDÍO: no se aplica y queda en ActivityLog.
 * La reserva se suelta en `finally`: una llamada que lanza no deja el pedido tomado 2 min.
 */
async function conReserva(
  venueId: string,
  orderId: string,
  op: OperacionDeReparto,
  llamar: () => Promise<ActionResult>,
  aplicar?: (tx: Prisma.TransactionClient, r: ActionResult) => Promise<unknown>,
  /** Se revisa YA con la reserva en mano: lo que otro terminó entre la lectura y la reserva no se repite. `null` = sigue. */
  yaNoToca?: () => Promise<RespuestaPedido | null>,
): Promise<Salida> {
  const reserva = await tomarReserva(orderId, op)
  if (!reserva.ok) {
    logger.warn('[Delivery] operación omitida: el pedido tiene otra salida a Uber en vuelo', {
      orderId,
      op,
      ocupadaPor: reserva.ocupadaPor,
    })
    return { tipo: 'BLOQUEADA', respuesta: { outcome: 'OP_IN_PROGRESS', ocupadaPor: reserva.ocupadaPor } }
  }
  let soltada = false
  try {
    // Con la reserva en mano nadie abre un retiro nuevo: lo que haya aquí ya estaba en curso.
    const retiros = await prisma.deliveryLineAction.count({ where: { orderId, status: { in: ['PENDING', 'UNCERTAIN'] } } })
    if (retiros > 0) return { tipo: 'BLOQUEADA', respuesta: { outcome: 'LINE_ACTION_IN_PROGRESS' } }
    const respuesta = yaNoToca && (await yaNoToca())
    if (respuesta) return { tipo: 'BLOQUEADA', respuesta }

    const r = await llamar()
    const aTiempo = await withDeliveryOrderLock(orderId, async tx => {
      const mia = await soltarReserva(orderId, reserva.token, tx)
      if (mia && aplicar) await aplicar(tx, r)
      return mia
    })
    soltada = true
    if (!aTiempo) {
      logger.error('🚨 [Delivery] resultado TARDÍO de Uber: la reserva ya no era de esta operación', {
        orderId,
        op,
        status: r.status,
      })
      await logAction({
        venueId,
        action: 'DELIVERY_OP_LATE_RESULT',
        entity: 'Order',
        entityId: orderId,
        data: { operacion: op, httpStatus: r.status, ok: r.ok },
      })
      return { tipo: 'TARDIA' }
    }
    return { tipo: 'HECHA', r }
  } finally {
    if (!soltada) {
      await soltarReserva(orderId, reserva.token).catch(e =>
        logger.error('🚨 [Delivery] no se pudo soltar la reserva (vence sola en 2 min)', { orderId, op, error: String(e) }),
      )
    }
  }
}

/**
 * `PROVEEDOR:idDelProveedor` — el prefijo existe porque dos marketplaces pueden repetir folio, y
 * al proveedor hay que devolverle el id que ÉL conoce, sin el prefijo. `null` = no es de un
 * proveedor con adaptador. Exportada para que el tablero del KDS lea el proveedor igual que aquí.
 */
export function proveedorDelPedido(externalId: string | null | undefined) {
  const sep = externalId ? externalId.indexOf(':') : -1
  if (!externalId || sep < 0) return null
  const provider = externalId.slice(0, sep) as DeliveryProvider
  return hasAdapter(provider) ? { provider, externalOrderId: externalId.slice(sep + 1) } : null
}

/**
 * ¿De qué proveedor es ESTE pedido? `null` = no es de un proveedor con adaptador (o no existe en este negocio).
 *
 * Lo usa el controlador de la cocina para nombrar la app en sus mensajes («Rappi está desconectada…») sin cargar todo el
 * contexto del pedido: lee sólo `externalId`, filtrado por negocio, y deja a `proveedorDelPedido` decidir qué prefijo cuenta.
 */
export async function proveedorDeLaOrden(venueId: string, orderId: string): Promise<DeliveryProvider | null> {
  const orden = await prisma.order.findFirst({ where: { id: orderId, venueId }, select: { externalId: true } })
  return proveedorDelPedido(orden?.externalId)?.provider ?? null
}

/** Respaldo para órdenes previas al cambio: la orden aún no guardaba su propio link. */
async function linkPorEventoOriginador(
  venueId: string,
  orderId: string,
  provider: DeliveryProvider,
  db: Prisma.TransactionClient = prisma,
) {
  const evento = await db.deliveryOrderEvent.findFirst({
    where: { orderId, venueId, channelLinkId: { not: null } },
    orderBy: { receivedAt: 'asc' },
    select: { channelLinkId: true },
  })
  if (!evento?.channelLinkId) return null
  return db.deliveryChannelLink.findFirst({
    where: { id: evento.channelLinkId, venueId, provider },
    select: { provider: true, externalLocationId: true },
  })
}

/**
 * El pedido, su canal y el id que el proveedor entiende. Sin esto no se le puede contestar.
 *
 * Exportada (Tarea 8, KDS "¿quién trae esto?"): es la MISMA resolución de link que usan
 * accept/deny/ready — reusarla evita un segundo camino que podría resolver a un canal
 * distinto para la misma orden. `db` permite leer con el `tx` de quien ya sostiene el candado
 * del pedido (`applyLineRemoval`), en vez de pedir otra conexión mientras retiene una.
 */
export async function contexto(venueId: string, orderId: string, db: Prisma.TransactionClient = prisma) {
  const order = await db.order.findFirst({
    where: { id: orderId, venueId },
    select: {
      id: true,
      externalId: true,
      status: true,
      orderNumber: true,
      deliveryChannelLinkId: true,
      providerAcceptedAt: true,
      readyReportedAt: true,
      // 🔴 NO se trae `posRawData` (el crudo del proveedor, pesado): `contexto` lo usan el «listo» del KDS —en CADA comanda, también
      // de mesas— y el resto del reparto. Lo lee `denyDeliveryOrder`, sólo en el camino que lo necesita.
    },
  })
  const origen = proveedorDelPedido(order?.externalId)
  if (!order || !origen) return null
  const { provider, externalOrderId } = origen

  // 🔴 El link se resuelve por la ORDEN. `findFirst({ venueId, provider })` elegía la PRIMERA
  // tienda del negocio: con dos tiendas, autorizaba contra A y escribía sobre un pedido de B.
  const link = order.deliveryChannelLinkId
    ? await db.deliveryChannelLink.findFirst({
        // El link debe ser del MISMO proveedor que el pedido; si no, no se le contesta a nadie.
        where: { id: order.deliveryChannelLinkId, venueId, provider },
        select: { provider: true, externalLocationId: true },
      })
    : await linkPorEventoOriginador(venueId, order.id, provider, db) // DeliveryOrderEvent.channelLinkId, para órdenes previas al cambio
  if (!link) return null

  return { order, provider, externalOrderId, storeId: link.externalLocationId, adapter: adapterFor(provider) }
}

/**
 * "La comida ya está lista." Avisa al marketplace para que mande (o apure) al repartidor.
 *
 * 🔴 Lo llama el flujo del KDS en CADA comanda que se marca lista — de mesa, mostrador o
 * delivery—, así que una venta que no es de marketplace es un NO-OP silencioso, jamás un
 * error: si esto lanzara, marcar lista una hamburguesa de mesa fallaría.
 *
 * La validación de producción de Uber (caso 59605086) exige ver esta llamada funcionando
 * ("Order: Mark Order as Ready"). El gesto humano ya existía; esto sólo lo conecta.
 */
export async function markDeliveryOrderReady(venueId: string, orderId: string): Promise<RespuestaPedido> {
  const ctx = await contexto(venueId, orderId)
  if (!ctx) return { outcome: 'NOT_A_DELIVERY_ORDER' }
  if (typeof ctx.adapter.markOrderReady !== 'function') return { outcome: 'NOT_A_DELIVERY_ORDER' }
  // «Listo» es irrevocable: con un 2xx ya acreditado no hay nada que volver a decirle a Uber.
  if (ctx.order.readyReportedAt) return { outcome: 'ALREADY_DONE' }

  const s = await conReserva(
    venueId,
    orderId,
    'READY',
    () => ctx.adapter.markOrderReady!(ctx.externalOrderId, ctx.storeId),
    // 🔴 Sólo la evidencia HTTP sella, como siempre; una respuesta `terminal` jamás (es «se dejó de intentar», no «listo»).
    (tx, r) =>
      esEvidenciaHttp(r.status) && !r.terminal
        ? tx.order.updateMany({ where: { id: orderId, readyReportedAt: null }, data: { readyReportedAt: new Date() } })
        : Promise.resolve(),
    // Entre la lectura de arriba y la reserva el 2xx del bump pudo acreditarse, o el pedido cancelarse: no se manda otro /ready.
    async () => {
      const o = await prisma.order.findUnique({ where: { id: orderId }, select: { readyReportedAt: true, status: true } })
      if (o?.readyReportedAt || o?.status === OrderStatus.CANCELLED) return { outcome: 'ALREADY_DONE' }
      // hz:0a8a6dbd:D6: lo que la app agregó va en OTRA comanda. Se cuenta aquí, con la reserva en mano, porque tomarla esperó a la
      // lectura del proveedor que la pudo estar creando. Una con todo RETIRADO no tiene nada por preparar y no cuenta.
      const porPreparar = await prisma.kdsOrder.count({
        where: { orderId, venueId, archivedAt: null, status: { in: ['NEW', 'PREPARING'] }, items: { some: { removedAt: null } } },
      })
      return porPreparar > 0 ? { outcome: 'KITCHEN_NOT_DONE' } : null
    },
  )
  // Reserva tomada: el aviso se omite y `readyReportedAt` queda nulo para que el job lo reintente.
  if (s.tipo === 'BLOQUEADA') return s.respuesta
  if (s.tipo === 'TARDIA') return { outcome: 'FAILED', error: 'RESULTADO_TARDIO' }
  const r = s.r
  if (!r.ok && r.terminal) {
    // El proveedor ya no admite el «listo» de este pedido (tope de llamadas, transición inválida): repetirlo sólo gastaría
    // llamadas. `readyReportedAt` sigue nulo a propósito: nadie confirmó que el proveedor lo tenga por listo.
    logger.warn('El marketplace ya no admite el "listo" del pedido: se deja de intentar', {
      orderId,
      externalOrderId: ctx.externalOrderId,
      status: r.status,
      cuerpo: r.raw.slice(0, 200),
    })
    return { outcome: 'NO_REINTENTAR', error: r.raw.slice(0, 200) }
  }
  if (!r.ok) {
    logger.warn('El marketplace rechazó el "listo" del pedido', {
      orderId,
      externalOrderId: ctx.externalOrderId,
      status: r.status,
      cuerpo: r.raw.slice(0, 200),
    })
    return { outcome: 'FAILED', error: r.raw.slice(0, 200) }
  }
  return { outcome: 'READY' }
}

/** "Sí lo preparo." Para venues en modo MANUAL, donde nadie acepta por ellos. */
export async function acceptDeliveryOrder(venueId: string, orderId: string, staffId?: string): Promise<RespuestaPedido> {
  const ctx = await contexto(venueId, orderId)
  if (!ctx) return { outcome: 'NOT_A_DELIVERY_ORDER' }
  if (typeof ctx.adapter.acceptOrder !== 'function') return { outcome: 'FAILED', error: 'PROVEEDOR_SIN_ACEPTAR' }

  const s = await conReserva(
    venueId,
    orderId,
    'ACCEPT',
    () => ctx.adapter.acceptOrder!(ctx.externalOrderId, ctx.storeId),
    // 🔴 Sólo el 2xx acredita. El 409 sigue siendo "ok" (no se repite el accept) pero no prueba
    // nada: la marca, si falta, la recupera `recuperarAceptacionDesdeProveedor` leyendo a Uber.
    (tx, r) =>
      esEvidenciaHttp(r.status)
        ? tx.order.updateMany({
            where: { id: orderId, providerAcceptedAt: null },
            data: { providerAcceptedAt: new Date(), providerAcceptedEvidence: 'HTTP_2XX' },
          })
        : Promise.resolve(),
  )
  if (s.tipo === 'BLOQUEADA') return s.respuesta
  if (s.tipo === 'TARDIA') return { outcome: 'FAILED', error: 'RESULTADO_TARDIO' }
  const r = s.r
  if (!r.ok) {
    // Pasado el plazo, el proveedor ya lo canceló y no hay nada que aceptar. Se dice con
    // ese nombre para que el mesero entienda que no es un error suyo ni un reintento útil.
    const muerto = /no longer active|not active|cancel/i.test(r.raw)
    logger.error('🚨 [Delivery] no se pudo aceptar el pedido', { orderId, status: r.status, muerto })
    return { outcome: 'FAILED', error: muerto ? 'PEDIDO_YA_NO_ACTIVO' : `HTTP ${r.status}` }
  }

  // 409 = "ya estaba aceptado / el estado es otro": no acredita, así que se lee a Uber para estampar la marca. Sin ella el
  // pedido «falta aceptar» y no imprime. 🔴 Si no se pudo comprobar (lectura caída o Uber no dice aceptado), NO se contesta
  // ACCEPTED (Codex c2 #2): la cocina creería que ya quedó y ninguna tablet sacaría el papel. Se contesta el error de
  // «intenta de nuevo»: el botón «Aceptar» sigue y el siguiente toque repite el 409 y la lectura.
  if (r.status === 409) {
    let recuperada = false
    try {
      recuperada = await recuperarAceptacionDesdeProveedor(venueId, orderId)
    } catch (e) {
      logger.warn('[Delivery] no se pudo recuperar la aceptación tras un 409', { orderId, error: String(e) })
    }
    if (!recuperada) {
      logger.warn('[Delivery] accept 409 sin aceptación comprobada: se contesta error para reintentar', { orderId })
      return { outcome: 'FAILED', error: 'ACEPTACION_SIN_CONFIRMAR' }
    }
  }

  logger.info('👍 [Delivery] pedido aceptado a mano', { orderId, orderNumber: ctx.order.orderNumber, staffId })
  return { outcome: 'ACCEPTED' }
}

const TEXTO_YA_ESTABA_LISTO =
  'Este pedido ya se marcó listo: desde aquí ya no se cancela. Si hace falta, pídeselo al soporte de la app de delivery.'

const TEXTO_LO_ACABA_DE_ACEPTAR_ALGUIEN =
  'Alguien acaba de aceptar este pedido. Si de verdad no se puede preparar, ahora hay que cancelarlo.'

/**
 * Lo que ya no se cancela, y qué contestar. Se revisa al leer el pedido y otra vez con la reserva en mano (dos tablets a la vez).
 * COMPLETED cuenta como «listo» aunque el aviso a Uber haya fallado: la venta sólo se cierra cuando la cocina la terminó o acabó el día.
 */
function yaNoSeCancela(o: { status: OrderStatus; readyReportedAt: Date | null } | null): RespuestaPedido | null {
  if (o?.status === OrderStatus.CANCELLED) return { outcome: 'ALREADY_DONE' }
  if (o?.readyReportedAt || o?.status === OrderStatus.COMPLETED) return { outcome: 'PROVEEDOR_NO_CANCELA', mensaje: TEXTO_YA_ESTABA_LISTO }
  return null
}

/**
 * "No puedo prepararlo."
 *
 * Rechazo limpio si todavía no se había aceptado; cancelación si ya. Uno aceptado A MANO sólo se cancela si la persona lo pidió
 * con todas sus letras (`cancelarAceptado`): un «No puedo» que llega tarde no cancela lo que otra pantalla aceptó.
 *
 * 🔴 Ya aceptado y con un proveedor que NO cancela por API: `PROVEEDOR_NO_CANCELA` con el texto
 * de qué hacer. Nada se cancela en Avoqado ni se le habla al proveedor (F2).
 */
export async function denyDeliveryOrder(
  venueId: string,
  orderId: string,
  motivo: MotivoRechazo = 'OUT_OF_ITEMS',
  staffId?: string,
  /** La persona eligió «Cancelar pedido» de uno ya aceptado (y lo confirmó); sin esto fue «No puedo». */
  cancelarAceptado = false,
): Promise<RespuestaPedido> {
  const ctx = await contexto(venueId, orderId)
  if (!ctx) return { outcome: 'NOT_A_DELIVERY_ORDER' }
  if (ctx.order.status === OrderStatus.CANCELLED) return { outcome: 'ALREADY_DONE' }
  // Ya le dijimos que sí al proveedor: el camino es cancelar. 🔴 Aceptado A MANO la venta sigue PENDING: lo dice `providerAcceptedAt`
  // (la misma regla que `pedidoDePlataformaAceptadoSql`).
  const yaAceptado = ctx.order.status !== OrderStatus.PENDING || ctx.order.providerAcceptedAt !== null

  const releer = async (): Promise<RespuestaPedido | null> => {
    const o = await prisma.order.findUnique({
      where: { id: orderId },
      select: { status: true, readyReportedAt: true, providerAcceptedAt: true },
    })
    const respuesta = yaNoSeCancela(o)
    if (respuesta) return respuesta
    if (yaAceptado) {
      // 🔴 La cocina termina la comanda ANTES de que la venta se cierre sola: con el «listo» a Uber fallido, en ese rato sólo la
      // comanda lo dice. La misma regla que cierra la venta.
      const [cocina] = await prisma.$queryRaw<{ termino: boolean }[]>`
        SELECT ${Prisma.raw(laCocinaLoTerminoSql('o'))} AS termino FROM "Order" o WHERE o.id = ${orderId} AND o."venueId" = ${venueId}`
      return cocina?.termino ? { outcome: 'PROVEEDOR_NO_CANCELA', mensaje: TEXTO_YA_ESTABA_LISTO } : null
    }
    if (!o?.providerAcceptedAt) return null
    // Otra persona lo aceptó mientras ésta decía «No puedo»: no se rechaza ni se cancela por ella, se le dice.
    return { outcome: 'PROVEEDOR_NO_CANCELA', mensaje: TEXTO_LO_ACABA_DE_ACEPTAR_ALGUIEN }
  }

  /**
   * Le avisa al proveedor y cancela aquí: sale de la cocina, deja de contar como venta y la cocina decide si el inventario regresa (la
   * misma rutina que una cancelación del proveedor). 🔴 Las dos cosas CON la reserva en mano: soltarla en medio dejaba un instante en que otra
   * pantalla todavía leía el pedido vivo, y a Uber le llegaba un «listo» u otro aviso igual después de cancelado.
   */
  const avisarYCancelar = async (
    avisar: () => Promise<ActionResult>,
    porque: string,
    outcome: 'CANCELLED' | 'DENIED',
  ): Promise<RespuestaPedido> => {
    let guardada = false
    const avisarYGuardar = async () => {
      const r = await avisar()
      if (r.ok) {
        await cancelDeliveryOrder(ctx.externalOrderId, ctx.provider, `${porque}: ${motivo}`, staffId)
        guardada = true
      }
      return r
    }
    const s = await conReserva(venueId, orderId, 'DENY', avisarYGuardar, undefined, releer)
    if (s.tipo === 'BLOQUEADA') return s.respuesta
    // Perdió la reserva mientras guardaba (tardó más de 2 min), pero ya quedó cancelada en los dos lados: decir que falló mentiría.
    if (s.tipo === 'TARDIA' && !guardada) return { outcome: 'FAILED', error: 'RESULTADO_TARDIO' }
    if (s.tipo === 'HECHA' && !s.r.ok) return { outcome: 'FAILED', error: `HTTP ${s.r.status}` }
    logger.info('🚫 [Delivery] pedido cancelado por el negocio', { orderId, motivo, staffId, outcome })
    return { outcome }
  }

  if (yaAceptado) {
    // 🔴 F2: si el proveedor no cancela por API, NO se cancela en Avoqado. Antes se fingía un `{ ok: true, status: 0 }` y la
    // venta se cancelaba sólo aquí: salía de la cocina mientras, para el proveedor, el pedido seguía vivo (repartidor en
    // camino, cliente esperando). Ahora se devuelve qué hacer (lo dice el adaptador), sin reserva y sin red: no hay nada que
    // mandarle. La venta se cancela cuando llega el aviso de cancelación del proveedor.
    if (typeof ctx.adapter.cancelOrder !== 'function') {
      // El crudo del proveedor, con una lectura mínima y SÓLO aquí: de él lee el adaptador cómo se cancela un pedido aceptado
      // (`instruccionesParaCancelar`). Un adaptador sin esas instrucciones no lo necesita.
      const mensaje = ctx.adapter.instruccionesParaCancelar
        ? ctx.adapter.instruccionesParaCancelar(
            (await prisma.order.findFirst({ where: { id: orderId, venueId }, select: { posRawData: true } }))?.posRawData,
          )
        : TEXTO_PROVEEDOR_NO_CANCELA
      logger.warn('[Delivery] la cocina quiso cancelar un pedido ya aceptado que el proveedor no cancela por API: NO se cancela', {
        orderId,
        provider: ctx.provider,
        motivo,
        staffId,
      })
      return { outcome: 'PROVEEDOR_NO_CANCELA', mensaje }
    }
    // Después de lo de arriba: el proveedor que no cancela por API tiene sus propias instrucciones, también con el pedido ya listo.
    const sinCancelar = yaNoSeCancela(ctx.order)
    if (sinCancelar) return sinCancelar
    // 🔴 Aceptado a mano (sigue PENDING) y llega un «No puedo»: esa pantalla todavía no sabía que otra persona lo aceptó.
    if (ctx.order.status !== OrderStatus.CONFIRMED && !cancelarAceptado) {
      return { outcome: 'PROVEEDOR_NO_CANCELA', mensaje: TEXTO_LO_ACABA_DE_ACEPTAR_ALGUIEN }
    }
    return avisarYCancelar(
      () => ctx.adapter.cancelOrder!(ctx.externalOrderId, ctx.storeId, motivo),
      'el negocio no pudo prepararlo',
      'CANCELLED',
    )
  }

  if (typeof ctx.adapter.denyOrder !== 'function') return { outcome: 'FAILED', error: 'PROVEEDOR_SIN_RECHAZAR' }
  return avisarYCancelar(() => ctx.adapter.denyOrder!(ctx.externalOrderId, ctx.storeId, motivo), 'rechazado por el negocio', 'DENIED')
}

/**
 * Recupera una aceptación cuyo 2xx se perdió: LEE el pedido al proveedor y, si dice que ya
 * está aceptado, estampa `PROVIDER_STATE`. Devuelve si el pedido está (ahora) aceptado.
 *
 * Ante cualquier duda —sin capacidad de leer, GET caído, pedido que no se puede normalizar—
 * contesta `false`: lo seguro es NO afirmar una aceptación que no se pudo probar.
 */
export async function recuperarAceptacionDesdeProveedor(venueId: string, orderId: string): Promise<boolean> {
  const ctx = await contexto(venueId, orderId)
  if (!ctx) return false
  if (ctx.order.providerAcceptedAt) return true
  if (typeof ctx.adapter.fetchOrder !== 'function') return false

  let aceptado: boolean
  try {
    aceptado = ctx.adapter.normalizeOrder(await ctx.adapter.fetchOrder(ctx.externalOrderId)).providerAccepted === true
  } catch (e) {
    logger.warn('[Delivery] no se pudo leer el pedido al proveedor para recuperar su aceptación', { orderId, error: String(e) })
    return false
  }
  if (!aceptado) return false

  await prisma.order.updateMany({
    where: { id: orderId, providerAcceptedAt: null },
    data: { providerAcceptedAt: new Date(), providerAcceptedEvidence: 'PROVIDER_STATE' },
  })
  return true
}
