import type { HorarioSemanal } from '@/services/delivery-channels/core/deliveryHours.service'

export type AcceptingStatus = 'OPEN' | 'CLOSED' | 'PAUSED' | 'OFFLINE' | 'DISABLED'
export type AcceptingReason = 'NOT_ENABLED' | 'MANUAL_PAUSE' | 'OUTSIDE_HOURS' | 'NO_DEVICE' | 'TOO_BUSY' | 'NO_PAYMENT_MODE' | null

/** Sólo aceptación manual (F1): sin `acceptanceMode`. `acceptsCardOnline` (fase 2): el switch de pagar con tarjeta al pedir. */
export interface OnlineOrderingConfig {
  enabled: boolean
  minOrderAmount: number
  defaultPrepMinutes: number
  acceptsPayAtPickup: boolean
  acceptsCardOnline: boolean
  manualPause: boolean
  pausedUntil: string | null
  hours: HorarioSemanal | null
  /** Tienda híbrida: `true` = «Mi equipo» confirma cada pedido; `false` = «Nadie» (nace aceptado y se paga en caja). */
  requiresAcceptance: boolean
  /** D661: pagar con tarjeta al pedir en «Nadie». Su propio interruptor, apagado de fábrica; `acceptsCardOnline` es sólo de «Mi equipo». */
  cardOnlineNadie: boolean
  /** Pedir sin caja prendida: en «Nadie» el pedido se guarda sin cuenta ni dinero y se vuelve folio cuando la caja toca «Ya llegó». */
  prepareOnArrival: boolean
  /** Shake al salir de clase: piezas que la barra acepta, entre todas las clientas, para clases que terminan en los mismos 15 min (1–100). */
  bebidasPorSalida: number
  /**
   * Tarjeta con la caja apagada (hz:be9ff982:D1): en «Nadie» con «pedir con la caja apagada», la clienta paga con tarjeta al pedir. Su propio
   * interruptor, apagado de fábrica. Sólo se PRENDE con las cuatro condiciones (`CARD_AL_LLEGAR_REQUIRES`); apagar «al llegar» después la deja
   * guardada y sólo deja de ofrecerse.
   */
  cardAlLlegar: boolean
}

export type OnlineOrderingSettingsPatch = Partial<OnlineOrderingConfig>

export interface AcceptingState {
  status: AcceptingStatus
  reason: AcceptingReason
  config: OnlineOrderingConfig
  /** D662 parte 2: la tienda está pausada sola desde esta hora (ISO; la hora límite del 2.º pedido sin atender). Null = no. */
  autoPausedAt?: string | null
  /**
   * D662 v4: la versión de los ajustes que leyó (orden de las lecturas del panel; Codex p2v4-r2 #5). Desde p2v5-r4 #5 es la columna
   * `version`, que la base sube bajo el candado de la fila: crece en el orden en que se confirman las escrituras.
   */
  versionDeAjustes?: number | null
  /** El reloj con que se decidió este estado (p. ej., si la pausa de 15/30/60 sigue vigente). Interno: nunca se manda tal cual. */
  leidoEn?: Date
  /**
   * D662 v5 (Codex p2v4-r5 #2): los ajustes COMPLETOS con los que se armó este estado (los releídos si la lectura esperó). Quien arma una
   * respuesta con interruptor, pausa temporal y versión los toma de aquí: una sola foto, nunca el encabezado de una versión y el formulario
   * de otra. Es un objeto interno (lleva columnas de presencia): nunca se manda tal cual.
   */
  ajustesUsados?: Record<string, unknown> & { updatedAt?: Date | null; version?: number | null }
}

/**
 * R52 (parada «reloj viejo»): el reloj que se lee EN EL MOMENTO de escribir una hora bajo el candado o en un CAS, o de decidir algo de
 * días o plazos. Nunca una hora capturada al empezar la pasada o la petición: ésa sólo elige candidatos. En producción es
 * `() => new Date()`; las pruebas lo fijan o lo hacen avanzar.
 */
export type Reloj = () => Date

/** A10: cómo se hace la lectura de candidatos de una sincronización (el job la envuelve en su reintento por conexión). */
export type ReadCandidates = <T>(read: () => Promise<T>) => Promise<T>

/** R12: lo que se puede frenar desde el piso con `online-orders:pause` (D7: gerente para arriba, o con su PIN en el POS). */
export type FloorPauseMinutes = 15 | 30 | 60
