import {
  OnlineOrderChargeStatus,
  OnlineOrderPaymentMode,
  OnlineOrderStatus,
  OrderStatus,
  PaymentStatus,
  type VenueType,
} from '@prisma/client'
import { FOLIO_PAID_STATUSES } from '@/services/shared/orderBalance'
import type { ProviderRequestLimits } from '@/services/payments/providers/provider.interface'

/**
 * El estado que sale a las cajas, al panel, a los eventos y a la clienta: uno que ya se pagó y espera (`AWAITING_ARRIVAL`) es «Por entregar»
 * para ellos. Las apps instaladas no conocen la espera; la hora viaja aparte (`sale`).
 */
export const haciaAfuera = (s: OnlineOrderStatus): OnlineOrderStatus =>
  s === OnlineOrderStatus.AWAITING_ARRIVAL ? OnlineOrderStatus.ACCEPTED : s

/** Estados del pedido en línea que todavía esperan algo del restaurante. */
export const OPEN_ONLINE_STATUSES: OnlineOrderStatus[] = [
  OnlineOrderStatus.PENDING_ACCEPTANCE,
  OnlineOrderStatus.AWAITING_ARRIVAL,
  OnlineOrderStatus.ACCEPTED,
  OnlineOrderStatus.READY,
]

/**
 * hz:433063d4:D18: ¿algo de la cuenta se prepara en cocina? Falso sólo con renglones y TODOS de paquete (el paquete son clases, no
 * un platillo): una cuenta sin paquete, o sin renglones, da `true` como siempre. Con `items` capado por quien lee, la regla sigue
 * siendo «sin renglón de paquete = como hoy».
 */
export const tienePreparables = (items: ReadonlyArray<{ creditPackId?: string | null }>): boolean =>
  items.length === 0 || items.some(i => !i.creditPackId)

/**
 * hz:433063d4:D18: el estado al que un folio PAGADO pasa en sus tres entradas (la aceptación, el barrido y la reapertura dentro del
 * cobro): «Entregado» si nada se prepara (un folio sólo de paquetes: las clases ya están en «Mi cuenta» al pagar); si no, «Por
 * entregar» como siempre.
 */
export const estadoDeFolioPagado = (items: ReadonlyArray<{ creditPackId?: string | null }>): OnlineOrderStatus =>
  tienePreparables(items) ? OnlineOrderStatus.ACCEPTED : OnlineOrderStatus.COMPLETED

/** Lo que la reapertura dentro de un cobro dejó cambiado en un folio: quien cobra lo publica DESPUÉS del commit si trae `estado`. */
export interface FolioCambiado {
  estado?: OnlineOrderStatus
  orderNumber?: string
}

/**
 * hz:be9ff982:D1: qué le hace la devolución al pedido, con el nombre que ve y confirma el dueño. `EN_ESPERA` (vigente), `SIN_LLEGADA`
 * (pasó su hora) y `POR_ENTREGAR` se cierran «Devuelto»; `ENTREGADO` (entregado, «No lo recogió» o cerrado) sólo se devuelve.
 */
export const EFECTOS_DE_DEVOLUCION = ['EN_ESPERA', 'SIN_LLEGADA', 'POR_ENTREGAR', 'ENTREGADO'] as const
export type EfectoDeDevolucion = (typeof EFECTOS_DE_DEVOLUCION)[number]
/** hz:24d26862:D8: si se devuelve, el crédito del paquete que cubrió algo de ese pedido vuelve solo al paquete, o se queda gastado. */
export type CreditoAlDevolver = 'REGRESA' | 'NO_REGRESA'

/** `cancelledBy` cuando la cuenta se canceló por otra vía: no sabemos quién, sí que fue el negocio y no el comensal. */
export const CANCELLED_ELSEWHERE = 'ORDER_CANCELLED_ELSEWHERE'

/** Minutos que tiene el restaurante para contestar. Constante, no ajuste (R20): el spec dice «no expuesto». */
export const ACCEPT_TIMEOUT_MINUTES = 10
/** Un aparato «cuenta» si su bandeja abierta consultó en los últimos 2 minutos. */
export const PRESENCE_WINDOW_MS = 120_000
/**
 * D659 (17-nov): en «Nadie» la caja que cobra folios cuenta si latió en los últimos 15 min. Con la pantalla apagada la TPV duerme y su
 * vigía sólo late cuando la despierta la señal de la terminal; con 2 min la tienda salía «fuera de línea» casi todo el día.
 * D660 (17-nov, medido en producción): Flautas late cada 2–5 min, pero Mindform cada 5–7 y de noche cada 10–11 (Doze), y con 10 min
 * su tienda parpadeaba «fuera de línea». Toast pausa a los ~5 min sin conexión. Riesgo bajo: en «Nadie» se paga en caja y se prepara
 * al pagar; un folio con la caja apagada vence solo a los 30 min. Lo de fondo (la TPV que late dormida) va en una TPV nueva.
 */
export const FOLIO_PRESENCE_WINDOW_MS = 15 * 60_000
/** La escritura del latido se amortigua: el sondeo es cada ~10 s, la base se toca cada 30 s. */
export const PRESENCE_WRITE_DEBOUNCE_MS = 30_000
/** Cadencia que la lista de la caja (to-pay) le pide a cada caja: rápida mientras haya algo que atender, larga si no. */
export const TO_PAY_FAST_POLL_SECONDS = 30
export const TO_PAY_SLOW_POLL_SECONDS = 600
/**
 * Shake al salir (hz:a5bfc2b4:D1): cuánto se sigue anunciando en `proximaSalida` una hora que ya pasó: lo que tarda en sonar la alarma de
 * la TPV, que espera a que corran las dos pasadas que sueltan (segundos 10 y 40). Quitarla antes apagaría esa alarma justo cuando va a
 * sonar; dejarla más, si «aceptar» no logra soltar una, les taparía la alarma a las clases siguientes.
 */
export const PROXIMA_SALIDA_VENCIDA_MS = 45_000
/**
 * D661 (Ruling 7): en «Nadie» la tarjeta sólo se ofrece si una caja capaz de avisar recibió una respuesta RÁPIDA de to-pay en este
 * plazo (tres sondeos de 30 s). Una caja en espera larga (600 s) no avisaría a tiempo.
 */
export const CARD_ALERT_FAST_WINDOW_MS = 90_000
/** D661 (Ruling 7): el latido de la caja que avisa se escribe a lo más cada 20 s: con sondeos de 30 s cada uno escribe y no parpadea. */
export const CARD_ALERT_WRITE_DEBOUNCE_MS = 20_000
/** D661 (3B): tope de `tarjetasPorAbrir` y de `comandasPorImprimir` de la lista de la caja (independientes de la página). */
export const D661_CAJA_LIST_CAP = 50
/** R13: la app a la vista manda esta cabecera con `1` (D662: el POS en cualquier pantalla, no sólo la bandeja); es «hay alguien». */
export const ONLINE_ORDERS_TRAY_HEADER = 'x-online-orders-tray'
/** Tienda híbrida: la TPV y el POS que pueden cobrar folios mandan esta cabecera con `1` (las rutas que la leen son de T12). */
export const ONLINE_ORDERS_TO_PAY_HEADER = 'x-online-orders-to-pay'
export const MAX_PENDING_PER_PHONE = 3
export const MAX_PENDING_PER_VENUE = 30
export const MAX_CART_LINES = 50
export const MAX_LINE_QUANTITY = 20
export const NOTE_MAX_LENGTH = 300
export const INBOX_PAGE_SIZE = 100
/** A8: cursor de la lista de activos de la bandeja: «<createdAt ISO con milisegundos>_<id del pedido en línea>». */
export const ACTIVE_CURSOR_PATTERN = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)_([A-Za-z0-9_-]{1,40})$/
/** Igual que `PRINT_CLAIM_TTL_MS` de la pantalla de cocina (`kds.mobile.service.ts`). */
export const PRINT_CLAIM_TTL_MS = 90_000
export const EXPIRY_BATCH_SIZE = 100
/** Pedidos por pasada de cada sincronización al leer (R2 y «pagado al recoger»); lo que sobre lo toma la siguiente pasada. */
export const SYNC_BATCH_SIZE = 100
export const MENU_CACHE_TTL_MS = 60_000
export const MAX_MENU_CATEGORIES = 100
export const MAX_PRODUCTS_PER_CATEGORY = 200
export const MAX_GROUPS_PER_PRODUCT = 20
export const MAX_MODIFIERS_PER_GROUP = 50
export const MAX_MENUS = 100
/**
 * P1-09 (R8 del plan 1b): presupuesto GLOBAL de la carta pública, sin paginación (R17). Ninguna consulta de la carta trae más
 * de `tope + 1` filas; lo que no cabe se recorta con `truncated:true` y un platillo que no cabe completo no sale.
 */
export const MENU_MAX_PRODUCTS_TOTAL = 400
export const MENU_MAX_GROUP_LINKS_TOTAL = 2000
export const MENU_MAX_OPTIONS_TOTAL = 4000
/** Entradas de opciones en la RESPUESTA: una opción cuenta cada vez que aparece en un platillo (un grupo compartido se repite). */
export const MENU_MAX_OPTION_ENTRIES_TOTAL = 20000
/** P2-07: negocios con carta en caché; al pasar el tope sale la guardada hace más tiempo. */
export const MENU_CACHE_MAX_VENUES = 500
/** Estados de `Order` que cuentan como «cuenta abierta» (folio sin repetir y desde dónde una transición mueve la `Order`). */
export const OPEN_ORDER_STATUSES = ['PENDING', 'CONFIRMED', 'PREPARING', 'READY'] as const
/**
 * M-2: modos de pago que ya llegan COBRADOS al aceptar (fase 2: tarjeta en línea, se captura al aceptar). Entregar exige la cuenta
 * pagada para todo modo que no esté aquí (falla cerrado).
 */
export const PREPAID_MODES: readonly OnlineOrderPaymentMode[] = [OnlineOrderPaymentMode.CARD_ONLINE]
/**
 * D661 (r1 #12): un borrador de tarjeta de «Nadie» guarda `customerPhone` vacío. Su tope es por clienta (`request.customerId`), no
 * por número: hay clientas sin teléfono y, con el mismo '' para todas, cuatro de ellas chocarían en el tope de tres. Su teléfono
 * probado viaja en `request.telefonoVerificado`. «Mi equipo» siempre lleva teléfono, así que '' sólo puede ser de «Nadie».
 */
export const SIN_TELEFONO_NADIE = ''
/**
 * D661: ¿este cargo (borrador o apartado) nació en «Nadie»? La ÚNICA lectura del modo de un cargo: la misma marca de la columna que
 * usan sus filtros (`borradoresNadieWhere`, `liveCardDraftsWhere`). Quien necesite el modo de un borrador lo pregunta aquí, nunca
 * re-deriva `request.nadie` ni el modo de hoy de la tienda.
 */
export const cargoDeNadie = (charge: { customerPhone: string }): boolean => charge.customerPhone === SIN_TELEFONO_NADIE
/**
 * Fase 2: los borradores de tarjeta de «Mi equipo» con su sesión de pago vigente. Cuentan para los topes (por teléfono y por negocio)
 * y para la saturación de la tienda, junto con los pedidos por aceptar; uno vencido ya no cuenta. D661 (r6 #6): los de «Nadie» no
 * entran: tienen su propio cupo (`borradoresNadieWhere`) y llenarlo no pausa la tienda ni frena pagar en caja.
 */
export const liveCardDraftsWhere = (venueId: string, now: Date) => ({
  venueId,
  status: OnlineOrderChargeStatus.PENDING_AUTH,
  checkoutExpiresAt: { gt: now },
  // Columna NOT NULL: el `not` no se come filas nulas (el de una ruta JSON sí lo haría con todos los borradores viejos).
  customerPhone: { not: SIN_TELEFONO_NADIE },
})
/** `lastError` del cargo cuyo dinero ya cobró el negocio a mano en Stripe (C3 y r2 R1): lo resuelve una persona, nadie lo reintenta. */
export const CAPTURED_OUTSIDE = 'CAPTURED_OUTSIDE'
/** Para un `where`: el cargo NO está marcado `CAPTURED_OUTSIDE`. Con `OR`, porque `lastError` es opcional y un `not` solo se come los nulos. */
export const NOT_CAPTURED_OUTSIDE = { OR: [{ lastError: null }, { lastError: { not: CAPTURED_OUTSIDE } }] }
/**
 * D661 (r5, r6): borradores de tarjeta de «Nadie» todavía sin resolver. Sin reloj: al vencer su sesión pueden seguir `PENDING_AUTH`
 * aunque Stripe ya haya autorizado; su lugar lo libera el conciliador al resolverlo (confirmado o abandonado), no la hora.
 * D661 (A6): el cobrado fuera de Avoqado sigue `PENDING_AUTH` a propósito (lo resuelve una persona): ya no ocupa el lugar de la
 * clienta ni el de la sucursal, ni deja las cajas en sondeo rápido.
 */
export const borradoresNadieWhere = (venueId: string) => ({
  venueId,
  status: OnlineOrderChargeStatus.PENDING_AUTH,
  customerPhone: SIN_TELEFONO_NADIE,
  ...NOT_CAPTURED_OUTSIDE,
})
/** D661: pedidos con tarjeta de «Nadie» ya apartados que ninguna caja ha abierto; cobrados, liberados o rechazados dejan de ocupar. */
export const apartadosNadieWhere = (venueId: string) => ({
  venueId,
  status: OnlineOrderStatus.PENDING_ACCEPTANCE,
  requiresAcceptance: false,
  paymentMode: OnlineOrderPaymentMode.CARD_ONLINE,
})
/**
 * hz:be9ff982:D1: pedidos «al llegar» pagados con tarjeta cuyo cobro aún no termina (ni cobrado ni liberado), vigentes o vencidos. Con los
 * borradores y los apartados llenan el tope de cobros de «Nadie»: un intento lo ocupa desde su borrador hasta que su cargo se resuelve.
 */
export const cobrosAlLlegarSinResolverWhere = (venueId: string) => ({
  venueId,
  status: OnlineOrderStatus.AWAITING_ARRIVAL,
  salidaDeReservaId: null,
  charge: { status: { in: [OnlineOrderChargeStatus.AUTHORIZED, OnlineOrderChargeStatus.CAPTURING, OnlineOrderChargeStatus.RELEASING] } },
})
/** Tienda híbrida: lo que de verdad espera a «Mi equipo» (saturación y topes). Los folios (`requiresAcceptance:false`) no cuentan. */
export const awaitingAcceptanceWhere = (venueId: string) => ({
  venueId,
  status: OnlineOrderStatus.PENDING_ACCEPTANCE,
  requiresAcceptance: true,
})
/**
 * Pedir sin caja prendida (F12): el `externalId` de la cuenta que la caja abre con «Ya llegó» es `guardado:<id del guardado>`. Es su
 * identidad (una sola cuenta por guardado) y el nombre del candado de esa conversión.
 */
export const PREFIJO_CUENTA_DE_GUARDADO = 'guardado:'

/**
 * Tienda híbrida (R18): folios sin un peso pagado; los usará el tope de folios (T7) y T12. Un folio con abono no ocupa lugar.
 * D661 (r4): un apartado de tarjeta no es un folio por cobrar en caja: ocupa su propio cupo (`apartadosNadieWhere`), nunca éste.
 * F12: la cuenta que abrió «Ya llegó» tampoco (la clienta ya está en el mostrador); sí sale en «Por pagar». Con `OR` y no un `NOT`
 * suelto: en SQL `NOT (NULL LIKE …)` es NULL y dejaría fuera una cuenta sin `externalId`.
 */
export const unpaidFoliosWhere = (venueId: string) => ({
  venueId,
  status: OnlineOrderStatus.PENDING_ACCEPTANCE,
  requiresAcceptance: false,
  paymentMode: { not: OnlineOrderPaymentMode.CARD_ONLINE },
  order: {
    paymentStatus: PaymentStatus.PENDING,
    OR: [{ externalId: null }, { NOT: { externalId: { startsWith: PREFIJO_CUENTA_DE_GUARDADO } } }],
  },
})
/**
 * Tienda híbrida (R42, T12): la lista «Por pagar» y `counts.toPay`. Un folio vivo sin saldar: con abono (PARTIAL) también (R41; se
 * cobra desde esta lista, con «Falta $X»), pero nunca uno cuya cuenta se canceló (R16) o ya quedó saldada (la sincronización lo pasa
 * a «Por entregar»). NO es `unpaidFoliosWhere`, que sólo mide el tope de folios sin un peso.
 * D661 (3B): un apartado con tarjeta se ABRE (sale en `tarjetasPorAbrir`), no se cobra en caja: nunca sale aquí ni en su conteo.
 */
export const foliosPorPagarWhere = (venueId: string) => ({
  venueId,
  status: OnlineOrderStatus.PENDING_ACCEPTANCE,
  requiresAcceptance: false,
  paymentMode: { not: OnlineOrderPaymentMode.CARD_ONLINE },
  order: {
    status: { notIn: [OrderStatus.CANCELLED, OrderStatus.DELETED] },
    paymentStatus: { notIn: FOLIO_PAID_STATUSES }, // R24: una sola definición de «cobrada»
  },
})
/**
 * Tienda híbrida (T11): para el `AND` de las listas de «cuentas abiertas» (TPV y POS). Un folio por pagar se cobra desde la lista de
 * folios de la caja; aquí saldría como una mesa fantasma. Un folio vencido con abono tardío ya no está `PENDING_ACCEPTANCE`: sí sale.
 */
export const NO_ES_FOLIO_POR_PAGAR = {
  NOT: { onlineOrder: { is: { requiresAcceptance: false, status: OnlineOrderStatus.PENDING_ACCEPTANCE } } },
}
/**
 * R4 (regla de capacidad): `syncPaidClosedFolios` sólo mira lo cerrado en esta ventana. La fecha es `updatedAt` (índice
 * `[requiresAcceptance, status, updatedAt]`): la escribe el cierre y la renuevan (S9 v5, B2: `renovarRecuperacionDeFolioEnTx`) el
 * dinero que entra (la nota de los 7 escritores), la reapertura (la conciliación) y el recálculo que deja saldada una cuenta `WEB` sin
 * dinero nuevo. El cierre vive en tres columnas (`expiredAt`, `cancelledAt`, `rejectedAt`) y un solo índice no las cubre.
 * ponytail (R13): la ventana cuenta desde el último dinero, reapertura o saldo; para perder una revivida el SERVIDOR tendría que pasar
 * una semana sin el trabajo de cada 30 s, sin la bandeja y sin la lista de folios. Si hace falta, leer sin ventana con un cursor durable.
 * Shake al salir (hz:a5bfc2b4:D1): la misma ventana dice cuánto sigue ocupando su salida un folio cerrado (`lugarEnLaBarra.ts`).
 */
export const VENTANA_DE_CERRADOS_MS = 7 * 24 * 3_600_000
/** Tienda híbrida (R23): un folio vence a los 30 min o al cierre de la franja vigente, lo que pase primero. */
export const FOLIO_TIMEOUT_MINUTES = 30
/**
 * R56 «último pedido para pagar en caja»: en «Nadie» la tienda deja de recibir folios estos minutos antes del cierre de la franja
 * vigente (`closesAt`). Así todo folio nace con al menos este margen para pagar, y una espera de segundos al crearlo (candados,
 * recetas) ya no lo deja vencido. «Mi equipo» no lo tiene.
 */
export const FOLIO_LAST_CALL_MINUTES = 10
/** Tienda híbrida (T3b): folios sin pagar por negocio; el siguiente recibe 409 y la tienda sigue abierta. El doble del tope de hoy. */
export const MAX_UNPAID_FOLIOS_PER_VENUE = 60
/** Fase 2: minutos que vive la sesión de pago con tarjeta antes de darse por abandonada. */
export const CARD_CHECKOUT_TTL_MINUTES = 30
/** Fase 2: un cargo atorado (p. ej. `CAPTURING`) más de estos minutos levanta alerta en el conciliador. */
export const CARD_STUCK_ALERT_MINUTES = 15
/** Fase 2: cargos por pasada del conciliador; lo que sobre lo toma la siguiente. */
export const CARD_RECONCILE_BATCH = 50
/**
 * D661 (Ruling 73): lo que el job del conciliador manda a Stripe sin límite por petición — en la pasada principal (lecturas, liberaciones
 * con su relectura, la sesión que se repite, el reintento de «Mi equipo») y en el recorrido de devoluciones (ronda 2 de codex-r3) — lleva
 * nuestro plazo duro de 120 s: ninguna llamada retiene el `isRunning` del job para siempre. La petición al SDK no cambia.
 */
export const PLAZO_DE_LA_PASADA: ProviderRequestLimits = { plazoMs: 120_000 }

/** Tienda híbrida (R37): giros para los que el panel SUGIERE «Nadie» (sobre `Venue.type`). Sólo sugiere; el servidor nunca lo elige solo. */
export const NO_ONE_VENUE_TYPES: readonly VenueType[] = [
  'RETAIL_STORE',
  'JEWELRY',
  'CLOTHING',
  'ELECTRONICS',
  'PHARMACY',
  'CONVENIENCE_STORE',
  'SUPERMARKET',
  'LIQUOR_STORE',
  'FURNITURE',
  'HARDWARE',
  'BOOKSTORE',
  'PET_STORE',
  'TELECOMUNICACIONES',
  'SALON',
  'SPA',
  'FITNESS',
  'FITNESS_STUDIO',
  'CLINIC',
  'VETERINARY',
  'AUTO_SERVICE',
  'LAUNDRY',
  'REPAIR_SHOP',
]
/** Tienda híbrida: «Nadie» sólo se enciende si algún aparato consultó la lista «por cobrar» en este plazo. */
export const FOLIO_DEVICE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000

/** Pedir sin caja prendida (§3.2): minutos que deben quedar en la ventana final del día de servicio para que «hoy» cuente. */
export const AL_LLEGAR_MIN_RESTANTE_MIN = 60
/** Pedir sin caja prendida (§3.2): un guardado nunca vale más de estas horas desde ahora; si no cabe, no se ofrece. */
export const AL_LLEGAR_MAX_HORAS = 48
/**
 * Pedir sin caja prendida: «al llegar» por negocio (guardados, borradores de tarjeta «al llegar» y pagados en espera; el cálculo,
 * `alLlegar/tope.ts`); el siguiente recibe 409 y la tienda sigue abierta.
 */
export const MAX_AL_LLEGAR_PER_VENUE = 60
/** Pedir sin caja prendida: los mismos «al llegar» por clienta en un negocio: lo de su ficha o de su teléfono probado (`alLlegar/tope.ts`). */
export const MAX_AL_LLEGAR_PER_PHONE = 3
/** Pedir sin caja prendida: la caja capaz de abrir pedidos guardados manda esta cabecera con `1` (la lee la lista de la caja). */
export const ONLINE_ORDERS_AL_LLEGAR_HEADER = 'x-online-orders-al-llegar'
/** Tarjeta con la caja apagada (hz:be9ff982:D1): la caja que además sabe mostrar los pedidos PAGADOS que esperan «Ya llegó» manda esta cabecera con `1`. */
export const ONLINE_ORDERS_PAGADOS_AL_LLEGAR_HEADER = 'x-online-orders-pagados-al-llegar'
/** Shake al salir de clase (hz:a5bfc2b4:D1): la caja que además sabe mostrar lo ya pagado que espera su hora manda esta cabecera con `1`. */
export const ONLINE_ORDERS_SALIDA_HEADER = 'x-online-orders-salida'
/** Pedir sin caja prendida: los guardados ya cerrados (llegó, cancelado) siguen visibles en la caja y en el seguimiento este rato. */
export const AL_LLEGAR_CERRADOS_VISIBLES_MS = 2 * 3_600_000
/** Pedir sin caja prendida: «prender» el ajuste exige una señal de caja capaz en esta ventana (la misma que la de los folios). */
export const AL_LLEGAR_SENAL_VENTANA_MS = FOLIO_DEVICE_WINDOW_MS

/** Shake al salir de clase (hz:a5bfc2b4:D1): sólo se ofrece si la clase termina dentro de estas horas. */
export const SALIDA_MAX_HORAS = 48
/** Shake al salir: minutos que la barra debe seguir abierta después de la salida, para que alcance a recogerlo. */
export const SALIDA_MARGEN_DESPUES_MIN = 30
/** Shake al salir: el tope `bebidasPorSalida` se cuenta por ventanas de estos minutos de la hora de salida. */
export const SALIDA_VENTANA_MIN = 15
/** Shake al salir: minutos antes de la clase en que la barra ya debe estar abierta, para que pague antes de entrar. */
export const SALIDA_PAGO_ANTES_MIN = 10
/** Shake al salir: techo del `valeHasta` de lo apuntado; quien lo cierra antes es el trabajo periódico, con la clase de hoy. */
export const SALIDA_VIGENCIA_HORAS = 72
/** Shake al salir: si a ese techo le quedan menos de estas horas y la clase sigue (la movieron), el trabajo periódico lo alarga. */
export const SALIDA_TECHO_MIN_HORAS = 48
/**
 * Shake al salir: si la clase sigue pero la barra no alcanza a esa hora, el pedido espera a que corrijan el horario hasta estos minutos
 * antes de que empiece la clase; después, se cancela solo.
 */
export const SALIDA_SIN_BARRA_CIERRA_MIN = 60

/** Reembolso a la tarjeta: los motivos que el panel puede escoger (el de las apps de reparto no aplica aquí). */
export const CARD_REFUND_REASONS = ['RETURNED_GOODS', 'ACCIDENTAL_CHARGE', 'CANCELLED_ORDER', 'FRAUDULENT_CHARGE', 'OTHER'] as const
export const CARD_REFUND_KEY_PATTERN = /^[A-Za-z0-9_-]{8,64}$/
