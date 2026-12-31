/**
 * Adaptador de Uber Eats: lo ÚNICO que el núcleo sabe de Uber.
 *
 * Sólo traduce y habla con la API. No crea órdenes, no cobra, no toca inventario — eso es
 * del núcleo, una sola vez para los cuatro proveedores.
 *
 * 🔴 El plazo que manda: [doc] Uber CANCELA el pedido si no se acepta o rechaza dentro de
 * los 11.5 minutos siguientes al webhook. Por eso `acceptOrder` trata el 409 como éxito
 * (ver abajo): el reintento no puede convertirse en un fallo.
 */
import { DeliveryProvider } from '@prisma/client'

import logger from '@/config/logger'

import { uberApi, fetchUberOrder } from './uber.client'
import { orderIdFromResourceHref } from './uber.http'
import { verifyUberSignature } from './uber.signature'
import { mapCourier, mapUberOrder } from './uber.mapper'
import { aDisponibilidadUber, mapSnapshotToUberMenu, type UberMenuOptions } from './uber.menuMapper'
import type { MenuSnapshot } from '../../core/menuSnapshot.service'
import type { CanonicalDeliveryEvent, CourierInfo, DenyReason, DirectDeliveryAdapter, NormalizedDeliveryOrder } from '../../core/types'

/** `INSTRUCTIONS` no lo elige nadie: lo manda el SERVIDOR cuando la nota del cliente no llegó a la cocina. */
export type UberDenyReason = DenyReason | 'INSTRUCTIONS'

/**
 * Nuestro motivo, con las palabras de Uber. Su lista es cerrada y es la misma para rechazar y para cancelar
 * (developer.uber.com/docs/eats/references/api/order_suite, 29-dic-2026).
 */
const MOTIVO_EN_UBER: Record<UberDenyReason, string> = {
  OUT_OF_ITEMS: 'ITEM_ISSUE',
  STORE_CLOSED: 'STORE_CLOSED',
  TOO_BUSY: 'RESTAURANT_TOO_BUSY',
  INSTRUCTIONS: 'SPECIAL_INSTRUCTIONS',
  OTHER: 'OTHER',
}
const motivoParaUber = (reason: UberDenyReason) => ({ type: MOTIVO_EN_UBER[reason], info: reason })

export interface UberActionResult {
  ok: boolean
  status: number
  /** Cuerpo crudo — se guarda para auditoría cuando falla. */
  raw: string
}

export interface UberEventIdentity {
  eventId: string
  eventType: string
  /** id de la TIENDA en Uber. 🔴 Viaja en `meta.user_id`, no en `meta.store_id`. */
  storeId: string | null
  /** id del PEDIDO — agrupa todos los eventos de un mismo pedido. */
  orderId: string | null
  resourceRef: string | null
}

/**
 * Cuánto dura una pausa. El uAPI EXIGE una hora de fin (`is_offline_until`) y, pasada esa hora, abre la tienda SOLO (medido contra
 * la tienda de prueba el 27-dic). Por eso `renovarPausas` la vuelve a mandar cada 10 minutos mientras el canal siga en pausa.
 *
 * 🔴 Corta A PROPÓSITO, aunque Uber acepta hasta 10 años: si se pierde una respuesta o el permiso durante la pausa, la tienda se
 * abre sola en una hora en vez de quedarse cerrada meses (Codex D2 r1). Es reversible antes con `setStoreStatus(false)`.
 */
const PAUSA_MS = 60 * 60_000

/**
 * Los avisos de «este pedido cambió»; ninguno dice qué cambió, sólo a quién volver a leer. El segundo es de Uber desde el 2-jul-2026:
 * el CLIENTE edita su pedido ya pagado (agrega, quita o cambia cantidades). Antes caía en `IGNORED` (hz:0a8a6dbd:D6).
 */
export const UBER_AVISOS_DE_CAMBIO = ['order.fulfillment_issues.resolved', 'orders.customer_order_edit']

export const uberAdapter = {
  provider: DeliveryProvider.UBER_EATS,
  pausaConVencimiento: true,

  /** ¿El mensaje es auténtico? HMAC-SHA256 sobre los bytes crudos, comparación timing-safe. */
  verifyWebhook(rawBody: Buffer, headers: Record<string, string | string[] | undefined>, secrets: string[]): boolean {
    const firma = headers['x-uber-signature']
    const valor = Array.isArray(firma) ? firma[0] : firma
    return secrets.some(s => verifyUberSignature(rawBody, valor, s))
  },

  /**
   * Los nombres de Uber → lo que el núcleo entiende.
   *
   * `orders.failure` va junto con `orders.cancel` a CANCEL: [doc] es la generación nueva de
   * la API para el mismo hecho —el pedido ya no va a ocurrir— y tratarlos distinto dejaría
   * un camino sin cubrir el día que Uber mueva la integración de versión.
   */
  classifyEvent(eventType: string): CanonicalDeliveryEvent {
    if (eventType === 'orders.notification') return 'NEW_ORDER'
    if (eventType === 'orders.cancel' || eventType === 'orders.failure') return 'CANCEL'
    // [doc] Uber manda esto cuando NECESITA el menú — típicamente porque se le perdió o
    // quedó incompleto de su lado. Ignorarlo deja la tienda con un menú viejo o vacío y
    // nadie se entera hasta que un cliente no encuentra qué pedir.
    if (eventType === 'store.menu_refresh_request') return 'MENU_REFRESH'
    // [verificado con un evento REAL, 2026-08-21] El reporte financiero llega por aquí, y
    // es la ÚNICA vía por la que nos enteramos de un reembolso: la API de pedidos no los
    // reporta ('Refunds/chargebacks appear only in Reporting', guía de Uber).
    if (eventType === 'eats.report.success') return 'REPORT_READY'
    // Pedido para MÁS TARDE. Antes caía en 'IGNORED' y se perdía ENTERO: el cliente pedía a
    // las 3pm para las 8pm y en Avoqado no existía. [doc] es de la generación 1.0.0 de la API.
    if (eventType === 'orders.scheduled.notification') return 'SCHEDULED_ORDER'
    // "Ya es hora" de un programado (Fast Order Release: el repartidor llegó a la zona).
    if (eventType === 'orders.release') return 'RELEASE'
    // El cliente cambió algo del pedido —quitó, sustituyó, agregó— y lo confirmó en su app.
    if (UBER_AVISOS_DE_CAMBIO.includes(eventType)) return 'FULFILLMENT_CHANGED'
    // La tienda cambió de estado del lado de Uber. `deprovisioned` es el que más duele:
    // nos quitaron el acceso y seguiríamos creyendo que el canal está vivo.
    if (eventType === 'store.provisioned' || eventType === 'store.deprovisioned' || eventType === 'store.status.changed') {
      return 'STORE_STATE'
    }
    return 'IGNORED'
  },

  /** Los eventos de Uber que significan "llegó un pedido" — incluye los programados. */
  orderEventTypes(): string[] {
    return ['orders.notification', 'orders.scheduled.notification']
  },

  /** ¿De qué tienda y qué pedido es? Cada proveedor lo pone en otro campo. */
  extractIdentity(payload: unknown): UberEventIdentity {
    const p = payload as {
      event_id?: unknown
      event_type?: unknown
      resource_href?: unknown
      meta?: { user_id?: unknown }
    }
    return {
      eventId: typeof p?.event_id === 'string' ? p.event_id : '',
      eventType: typeof p?.event_type === 'string' ? p.event_type : '',
      // 🔴 Rareza real de la API de Uber: el store_id viaja en `meta.user_id`.
      storeId: typeof p?.meta?.user_id === 'string' ? p.meta.user_id : null,
      orderId: orderIdFromResourceHref(p?.resource_href),
      resourceRef: typeof p?.resource_href === 'string' ? p.resource_href : null,
    }
  },

  /**
   * Trae el pedido completo. Uber manda un PUNTERO en el webhook, no el contenido: sin este
   * GET no hay nada que ingerir.
   */
  async fetchOrder(orderId: string, signal?: AbortSignal): Promise<unknown> {
    const r = await fetchUberOrder(orderId, signal)
    if (r.status >= 400) {
      throw new Error(`Uber devolvió HTTP ${r.status} al traer el pedido ${orderId}: ${r.text.slice(0, 200)}`)
    }
    return r.json
  },

  /** Traduce el pedido crudo al contrato interno. Aquí vive TODA la diferencia de formato. */
  normalizeOrder(raw: unknown): NormalizedDeliveryOrder {
    return mapUberOrder(raw)
  },

  /**
   * "¿Quién trae este pedido?" Reusa el MISMO GET que `fetchOrder` — el pedido completo ya
   * trae `deliveries[]` cuando Uber asignó a alguien, así que pedir un endpoint aparte sería
   * una llamada de más para un dato que el pedido ya trae. `storeId` no se usa: el GET no
   * necesita alcance de tienda (igual que `fetchOrder`).
   */
  async fetchCourier(orderId: string): Promise<CourierInfo | null> {
    const r = await fetchUberOrder(orderId)
    if (r.status >= 400) {
      throw new Error(`Uber devolvió HTTP ${r.status} al traer el pedido ${orderId}: ${r.text.slice(0, 200)}`)
    }
    return mapCourier(r.json)
  },

  /**
   * Acepta el pedido en Uber.
   *
   * 🔴 El 409 (`resource_status_conflict`) cuenta como ÉXITO: significa "ya estaba aceptado".
   * El despacho es at-least-once, así que un reintento tras una respuesta perdida DEBE ser
   * inofensivo — tratarlo como error dejaría el pedido en reintento eterno hasta que Uber
   * lo cancele por plazo vencido.
   */
  async acceptOrder(orderId: string, storeId: string): Promise<UberActionResult> {
    // uAPI. Body `{}` verificado contra el sandbox (27-ago): pasa la validación de campos —
    // el clásico `accept_pos_order` ya no lo rastrea la validación de Uber.
    const r = await uberApi({
      method: 'POST',
      path: `/v1/delivery/order/${encodeURIComponent(orderId)}/accept`,
      storeId,
      body: {},
    })
    const ok = r.status < 400 || r.status === 409
    if (!ok) logger.warn('Uber rechazó el accept', { orderId, status: r.status, cuerpo: r.text.slice(0, 200) })
    return { ok, status: r.status, raw: r.text }
  },

  /**
   * Pausa o reanuda la tienda en el proveedor.
   *
   * 🔴 Es lo que evita el peor círculo de esta integración: si la cocina se satura o el
   * negocio cierra temprano y NO hay forma de pausar, los pedidos siguen entrando y hay que
   * rechazarlos uno por uno. Uber cuenta cada rechazo contra la tasa de inyección que exige
   * (99.9%, revocación por debajo de 99%): o sea que no poder pausar termina costando la
   * integración completa, no sólo unos pedidos.
   *
   * Pausar NO cierra el negocio: los clientes lo siguen viendo, sólo no pueden pedir. Es
   * reversible y es la herramienta correcta para "ahorita no", a diferencia de despublicar
   * el menú.
   */
  async setStoreStatus(paused: boolean, storeId: string, motivo?: string): Promise<UberActionResult> {
    const r = await uberApi({
      method: 'POST',
      // uAPI. La validación de producción de Uber (caso 59683742) rastrea esta ruta, no la
      // clásica `/v1/eats/store/{id}/status`. Verificado contra la API real el 28-ago:
      // devuelve 200 con `{status, previous_status}`.
      // ⚠️ `store` en SINGULAR, igual que la clásica: el plural da 404.
      path: `/v1/delivery/store/${encodeURIComponent(storeId)}/update-store-status`,
      storeId,
      // 🔴 EL CUERPO TAMBIÉN CAMBIÓ, no sólo la ruta (verificado contra la API real el
      // 28-ago). En la clásica se mandaba `{status:'PAUSED', reason, pause_duration}`. En el
      // uAPI `PAUSED` NO EXISTE —"unknown enum value string:PAUSED"— y lo que hay es
      // `OFFLINE` con un `is_offline_until` OBLIGATORIO en ISO:
      //   400 → "is_offline_until timestamp is needed when setting store offline"
      // Migrar sólo la ruta habría dejado al negocio SIN PODER PAUSAR, que es exactamente el
      // fallo que el comentario de arriba describe como el peor de esta integración: los
      // pedidos siguen entrando, hay que rechazarlos uno por uno, y cada rechazo cuenta
      // contra la tasa de inyección que Uber exige para no revocar el acceso.
      body: paused
        ? {
            status: 'OFFLINE',
            is_offline_until: new Date(Date.now() + PAUSA_MS).toISOString(),
            reason: motivo ?? 'Pausado desde el punto de venta',
          }
        : { status: 'ONLINE' },
    })
    const ok = r.status < 400
    if (!ok)
      logger.error('🚨 Uber rechazó el cambio de estado de la tienda', { storeId, paused, status: r.status, cuerpo: r.text.slice(0, 300) })
    else logger.info(`🏪 [Uber] tienda ${paused ? 'PAUSADA' : 'REANUDADA'}`, { storeId, motivo })
    return { ok, status: r.status, raw: r.text }
  },

  /** ¿Está la tienda recibiendo pedidos ahora mismo, según el proveedor? */
  async getStoreStatus(storeId: string): Promise<{ ok: boolean; status: number; estado?: string; motivo?: string; raw: string }> {
    const r = await uberApi({ method: 'GET', path: `/v1/delivery/store/${encodeURIComponent(storeId)}/status`, storeId })
    // 🔴 El uAPI devuelve `offline_reason` en SNAKE_CASE; la clásica lo mandaba en
    // `offlineReason` (camelCase). Verificado contra la API real el 28-ago:
    //   {"status":"OFFLINE","offline_reason":"OUT_OF_MENU_HOURS","integrator_store_id":"…"}
    // Se leen las DOS porque la diferencia no falla: deja el motivo en `undefined` y la
    // pantalla dice "pausada" sin poder decir por qué — justo cuando alguien lo necesita.
    const j = r.json as { status?: string; offline_reason?: string; offlineReason?: string } | undefined
    return { ok: r.status < 400, status: r.status, estado: j?.status, motivo: j?.offline_reason ?? j?.offlineReason, raw: r.text }
  },

  /**
   * Cancela un pedido YA ACEPTADO.
   *
   * Distinto de `denyOrder`, que es rechazarlo antes de aceptarlo. Este es para cuando ya
   * dijimos que sí y algo lo impide después — por ejemplo, que no podamos hacerle llegar a
   * la cocina una instrucción de ALERGIA.
   */
  async cancelOrder(orderId: string, storeId: string, reason: UberDenyReason = 'OTHER'): Promise<UberActionResult> {
    const r = await uberApi({
      method: 'POST',
      path: `/v1/delivery/order/${encodeURIComponent(orderId)}/cancel`,
      storeId,
      body: { cancellation_reason: motivoParaUber(reason) },
    })
    const ok = r.status < 400
    if (!ok) logger.error('🚨 Uber rechazó la cancelación', { orderId, status: r.status, cuerpo: r.text.slice(0, 200) })
    return { ok, status: r.status, raw: r.text }
  },

  /** El menú traducido, sin publicarlo — para que el sincronizador le saque huella. */
  buildMenuPayload(snapshot: MenuSnapshot, opts?: UberMenuOptions): unknown {
    return mapSnapshotToUberMenu(snapshot, opts)
  },

  /** Traduce el horario neutral del núcleo al formato de disponibilidad de Uber. */
  mapHours(horario: Parameters<typeof aDisponibilidadUber>[0]) {
    return aDisponibilidadUber(horario)
  },

  /**
   * Publica el menú completo del venue en la tienda de Uber.
   *
   * 🔴 ES LA ESCRITURA MÁS PELIGROSA DE TODA LA INTEGRACIÓN: `PUT /menus` REEMPLAZA el menú
   * entero de la tienda. El 2026-08-17, con credenciales de SANDBOX, esta llamada modificó
   * el menú EN VIVO de un restaurante REAL de producción —apareció en su Uber Eats Manager
   * y hubo que restaurarlo desde respaldo—, porque el aislamiento del sandbox que Uber
   * documenta NO se cumple cuando la cuenta no tiene tienda de prueba asignada.
   *
   * Lo único que lo hace seguro es el candado: `uberApi` resuelve en CADA escritura las tiendas
   * escribibles (consentimiento vigente del dueño en producción; `UBER_WRITABLE_STORE_IDS_SANDBOX`
   * en sandbox) y `assertStoreWritable` en `uber.http.ts` rechaza cualquier otra ANTES de la red.
   * **Nunca quites ese candado ni lo muevas más arriba en la pila.**
   *
   * Para marcar UN producto agotado NO se usa esto: hay un update puntual
   * (`POST /v2/eats/stores/{id}/menus/items/{item_id}` con `suspension_info`) que no
   * republica nada. Republicar el menú entero para agotar un producto es traer una
   * excavadora a plantar una maceta.
   */
  async publishMenu(snapshot: MenuSnapshot, storeId: string, opts?: UberMenuOptions): Promise<UberActionResult> {
    const payload = mapSnapshotToUberMenu(snapshot, opts)
    const r = await uberApi({ method: 'PUT', path: `/v2/eats/stores/${encodeURIComponent(storeId)}/menus`, storeId, body: payload })
    const ok = r.status < 400
    if (!ok) logger.error('🚨 Uber rechazó el menú', { storeId, status: r.status, cuerpo: r.text.slice(0, 400) })
    else logger.info('📋 [Uber] menú publicado', { storeId, items: payload.items.length, categorias: payload.categories.length })
    return { ok, status: r.status, raw: r.text }
  },

  /**
   * Marca UN producto como agotado (o lo revive) sin republicar el menú.
   *
   * Es la operación del día a día —se acabó la cochinita a las 3pm— y es barata y acotada:
   * toca un item, no puede romper el menú entero. Es justo lo contrario de `publishMenu`.
   */
  async setItemSoldOut(itemId: string, storeId: string, agotado: boolean): Promise<UberActionResult> {
    const r = await uberApi({
      method: 'POST',
      path: `/v2/eats/stores/${encodeURIComponent(storeId)}/menus/items/${encodeURIComponent(itemId)}`,
      storeId,
      // `suspension_info` vacío = disponible. Con `suspend_until: 0` Uber lo deja agotado
      // hasta que alguien lo reactive, que es lo que espera una cocina: no adivinar cuándo
      // vuelve a haber.
      body: agotado ? { suspension_info: { suspension: { suspend_until: 0, reason: 'Agotado' } } } : { suspension_info: {} },
    })
    const ok = r.status < 400
    if (!ok) logger.warn('Uber rechazó el cambio de disponibilidad', { storeId, itemId, status: r.status, cuerpo: r.text.slice(0, 200) })
    return { ok, status: r.status, raw: r.text }
  },

  /** Rechaza el pedido. A diferencia del accept, un 409 aquí NO es éxito: el estado difiere. */
  async denyOrder(orderId: string, storeId: string, reason: UberDenyReason = 'OTHER'): Promise<UberActionResult> {
    // uAPI: `deny_reason.info` es REQUERIDO (verificado con el 400 de validación del
    // sandbox: "info is a required field").
    const r = await uberApi({
      method: 'POST',
      path: `/v1/delivery/order/${encodeURIComponent(orderId)}/deny`,
      storeId,
      body: { deny_reason: motivoParaUber(reason) },
    })
    const ok = r.status < 400
    if (!ok) logger.warn('Uber rechazó el deny', { orderId, status: r.status, cuerpo: r.text.slice(0, 200) })
    return { ok, status: r.status, raw: r.text }
  },

  /**
   * "La comida ya está lista." Le dice a Uber que puede mandar (o apurar) al repartidor.
   *
   * 🔴 Capacidad NUEVA que la validación de Uber exige ver funcionando (caso 59605086:
   * "Order: Mark Order as Ready"). Se dispara cuando la COCINA marca listo en el KDS — el
   * mismo gesto que ya hacía para pedidos de mesa, sin botón nuevo.
   *
   * El 409 cuenta como éxito, igual que el accept: "ya estaba listo" tras un reintento no
   * es un error.
   */
  async markOrderReady(orderId: string, storeId: string): Promise<UberActionResult> {
    const r = await uberApi({
      method: 'POST',
      path: `/v1/delivery/order/${encodeURIComponent(orderId)}/ready`,
      storeId,
      body: {},
    })
    const ok = r.status < 400 || r.status === 409
    if (!ok) logger.warn('Uber rechazó el ready', { orderId, status: r.status, cuerpo: r.text.slice(0, 200) })
    return { ok, status: r.status, raw: r.text }
  },

  /**
   * "No tengo este artículo" DESPUÉS de aceptar: avisa al cliente en la app de Uber para
   * que decida (cancelar o modificar), en vez de recibir una bolsa incompleta sin aviso.
   *
   * Contrato verificado contra un pedido REAL del sandbox (27-ago), no contra la doc:
   * `issue_type: 'OUT_OF_ITEM'`, `item.cart_item_id` (el id de LÍNEA del pedido, no el del
   * menú) y **`action_type` es OBLIGATORIO** — sin él Uber responde 400 "All items within
   * fulfillment_issues must have a valid action_type passed". De los 7 valores probados sólo
   * `REMOVE_ITEM` pasa la validación; los demás repiten el mismo 400.
   *
   * 🔴 Sólo se puede ANTES de marcar listo: después Uber contesta "cannot modify order that
   * has already been marked ready".
   */
  async resolveFulfillmentIssues(orderId: string, storeId: string, cartItemIds: string[]): Promise<UberActionResult> {
    const r = await uberApi({
      method: 'POST',
      path: `/v1/delivery/order/${encodeURIComponent(orderId)}/resolve-fulfillment-issues`,
      storeId,
      body: {
        fulfillment_issues: cartItemIds.map(cartItemId => ({
          issue_type: 'OUT_OF_ITEM',
          action_type: 'REMOVE_ITEM',
          item: { cart_item_id: cartItemId },
        })),
      },
    })
    const ok = r.status < 400
    if (!ok) logger.warn('Uber rechazó el resolve-fulfillment-issues', { orderId, status: r.status, cuerpo: r.text.slice(0, 200) })
    return { ok, status: r.status, raw: r.text }
  },
}

export type UberAdapter = typeof uberAdapter

// 🔴 LA PRUEBA de que Uber cumple el contrato — en tiempo de COMPILACIÓN, no en un comentario.
// Si alguien le quita `normalizeOrder`, o le cambia la firma a `acceptOrder`, esto truena aquí
// y no en producción con un pedido real esperando.
//
// `satisfies` y NO `const uberAdapter: DirectDeliveryAdapter = …`: anotar el tipo ENSANCHARÍA
// lo exportado y los llamadores perderían lo propio de Uber (`UberEventIdentity.resourceRef`,
// que es el puntero del que se saca el id del pedido). `satisfies` comprueba sin ensanchar.
const _uberCumpleElContrato = uberAdapter satisfies DirectDeliveryAdapter
void _uberCumpleElContrato
