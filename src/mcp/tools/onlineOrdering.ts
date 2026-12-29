import { createHash } from 'crypto'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { Prisma } from '@prisma/client'
import { differenceInCalendarDays } from 'date-fns'
import { formatInTimeZone, toZonedTime } from 'date-fns-tz'
import { es } from 'date-fns/locale'
import { z } from 'zod'
import AppError from '@/errors/AppError'
import type { McpScope } from '../scope'
import { createGuard } from '../guard'
import { cayoEnOtro } from '../loQueSeVio'
import { noSePuede, text } from '../respond'
import { auditMcpWrite, mcpProvenance } from '../audit'
import { CONFIRMATION_TTL, issueConfirmation, validConfirmation } from '../confirmation'
import { requireWriteScopeAlways } from '../requireWriteScopeAlways'
import { BAJA_CON_LA_DEVOLUCION, comoTerminoEnLaTarjeta } from './payments'
import { planGateMessage } from '../planGate'
import { getInboxOrder, listInbox, listPagadosEnEspera, type InboxOrder } from '@/services/online-ordering/inbox.service'
import { formatoPesos } from '@/services/giftCards/giftCardLimits'
import { listFolios } from '@/services/online-ordering/folios.service'
import { MENSAJE_ABRIR_DESDE_LA_CAJA, mensajeNoSeEntrega } from '@/services/online-ordering/card/guards'
import type { CardMerchantStatus } from '@/services/online-ordering/card/merchant'
import { esVentaCerrada } from '@/services/shared/orderBalance'
import { EFECTOS_DE_DEVOLUCION, type CreditoAlDevolver, type EfectoDeDevolucion } from '@/services/online-ordering/constants'
import { quedaDevuelto } from '@/services/online-ordering/card/devuelto'
import { fraseDeLoQueRegresa, loQueRegresa } from '@/services/online-ordering/loQueRegresa'
import {
  comoVaLaDevolucion,
  creditoDeDevolverUnPedido,
  efectoDeDevolverUnPedido,
  listCardRefunds,
  porDevolverDeUnPedido,
  refundCardOnlineOrder,
  resolveReversedCardRefund,
  revisarStripeAntesDeOtroMedio,
  type CardRefundResult,
  exigirCajaParaDevolver,
} from '@/services/online-ordering/card/refund.service'
import { getOnlineMenuSummary, listOnlineMenuProducts } from '@/services/online-ordering/menuAdmin.service'
import { setOnlineAvailability } from '@/services/online-ordering/menuAvailability.service'
import {
  exigirTiendaConfigurada,
  faltaParaCardAlLlegar,
  getSettings,
  juzgarAjustes,
  pauseOnlineOrdering,
  updateSettings,
} from '@/services/online-ordering/settings.service'
import { settingsView } from '@/services/online-ordering/settingsView.service'
import { cancelarGuardado, type CancelarGuardadoResultado } from '@/services/online-ordering/alLlegar/cancelar.service'
import { estadoDeCajas, MENSAJE_NO_AL_LLEGAR_DEVICE } from '@/services/online-ordering/alLlegar/cajaSignal.service'
import { GUARDADO_EN_LISTA_SELECT, guardadosParaCaja } from '@/services/online-ordering/alLlegar/listaDeLaCaja'
import { entregadoSinLlegada, MENSAJE_YA_NO_ESTA_PAGADA } from '@/services/online-ordering/alLlegar/entregadoSinLlegada'
import { esperaLlegada } from '@/services/online-ordering/alLlegar/visibilidad'
import { ajustesAdmitenSalidas } from '@/services/online-ordering/salida/oferta'
import prisma from '@/utils/prismaClient'
import { zonaDelCalculo } from '@/utils/sanitizeTimezone'
import {
  acceptOnlineOrder,
  cancelOnlineOrderByStaff,
  markOnlineOrderDelivered,
  markOnlineOrderReady,
  prepararYaMismo,
  rejectOnlineOrder,
  type TransitionResult,
} from '@/services/online-ordering/transitions.service'
import {
  acceptSchema,
  activeCursor,
  busquedaAlLlegar,
  cancelarGuardadoSchema,
  floorPauseMinutes,
  menuAvailabilityBody,
  menuCategoryId,
  menuCursor,
  rejectSchema,
  settingsPatchBody,
} from '@/schemas/online-ordering.schema'

const GATE_LABEL = 'Los pedidos en línea'

type Action = 'ACCEPT' | 'REJECT' | 'READY' | 'DELIVERED' | 'CANCEL' | 'PREPARE_NOW' | 'DELIVERED_NO_ARRIVAL'
/** R15: cancelar pide el permiso de la terminal; lo demás, el que ya usa la bandeja. */
const PERMISSION: Record<Action, string> = {
  ACCEPT: 'orders:update',
  REJECT: 'orders:update',
  READY: 'orders:update',
  DELIVERED: 'orders:update',
  CANCEL: 'orders:cancel-unpaid',
  PREPARE_NOW: 'orders:update',
  DELIVERED_NO_ARRIVAL: 'orders:update',
}
const LABEL: Record<Action, string> = {
  ACCEPT: 'ACEPTAR',
  REJECT: 'RECHAZAR',
  READY: 'LISTO',
  DELIVERED: 'ENTREGADO',
  CANCEL: 'CANCELAR',
  PREPARE_NOW: 'PREPARAR YA',
  DELIVERED_NO_ARRIVAL: 'YA SE ENTREGÓ',
}
/** En qué quedó lo apartado en la tarjeta, por el estado de su cargo. Lo que no está aquí, el conciliador lo sigue intentando. */
/** Pudo pagarse por otro lado: lo que no se cobró es ESA tarjeta (Codex dinero r2 B9). */
const YA_SE_SOLTO = 'Lo apartado en su tarjeta ya se liberó: a esa tarjeta no se le cobró nada.'
const COMO_QUEDO_LO_APARTADO: Record<string, string> = {
  RELEASED: YA_SE_SOLTO,
  CAPTURE_FAILED: YA_SE_SOLTO,
  CAPTURED: 'OJO: su tarjeta ya se había cobrado en el Stripe del negocio y no se liberó: revisa si hay que devolvérselo.',
}
const LO_APARTADO_SIN_CONFIRMAR = 'Todavía no se confirma que se haya liberado lo apartado en su tarjeta: se sigue intentando solo.'
/** No haberlo leído no es que se siga intentando (Codex dinero r3 #1). */
const NO_SE_LEYO_LA_TARJETA =
  'No pude leer en qué quedó lo apartado en su tarjeta: revisa el pedido antes de pedirle otro pago o de devolverle algo.'
/** hz:be9ff982:D1: devolver uno pagado «al llegar» sin que hayan llegado por él: la vista previa dice en qué va. */
const QUE_CIERRA: Partial<Record<EfectoDeDevolucion, string>> = {
  EN_ESPERA: ' (ya se pagó y todavía no llegan por él)',
  SIN_LLEGADA: ' (ya se pagó y nadie registró que llegaran por él)',
}
/** hz:24d26862:D8: lo que se pagó con un paquete no es dinero de la tarjeta; se dice si vuelve solo. */
const QUE_PASA_CON_EL_CREDITO: Record<CreditoAlDevolver, string> = {
  REGRESA: 'Lo que pagó con su paquete regresa solo a su paquete.',
  NO_REGRESA: 'Lo que pagó con su paquete NO regresa solo: si se le quiere devolver, se ajusta a mano su saldo en Paquetes de Créditos.',
}
/** Por qué se rechaza, como lo lee la persona antes de confirmar. */
const MOTIVO: Record<z.infer<typeof rejectSchema.shape.body.shape.reason>, string> = {
  OUT_OF_ITEMS: 'porque se agotó algo de lo que pidió',
  CLOSED: 'porque el negocio está cerrado',
  TOO_BUSY: 'porque hay demasiados pedidos',
  OTHER: 'por otro motivo',
}
const AUDIT: Record<Action, string> = {
  ACCEPT: 'ONLINE_ORDER_ACCEPTED_VIA_MCP',
  REJECT: 'ONLINE_ORDER_REJECTED_VIA_MCP',
  READY: 'ONLINE_ORDER_READY_VIA_MCP',
  DELIVERED: 'ONLINE_ORDER_COLLECTED_VIA_MCP',
  CANCEL: 'ONLINE_ORDER_CANCELLED_VIA_MCP',
  // Es aceptar sin esperar su hora: la misma acción, con `yaMismo` en los datos, como en la caja.
  PREPARE_NOW: 'ONLINE_ORDER_ACCEPTED_VIA_MCP',
  DELIVERED_NO_ARRIVAL: 'ONLINE_ORDER_DELIVERED_LATE_VIA_MCP',
}

/** El mismo texto de la API (`accept` del controlador móvil): un folio no se prepara sin pago. */
const FOLIO_SIN_PAGAR = 'Este pedido se cobra antes de prepararlo'
/** D661 (3B): un apartado con tarjeta tampoco se rechaza, pero no «se paga en caja»: se abre desde ahí o se libera solo sin cobrar. */
const TARJETA_NO_SE_RECHAZA =
  'Un pedido con tarjeta en línea no se rechaza: se abre desde la caja (TPV o POS actualizados) y, si nadie lo abre a tiempo, se libera sin cobrar. No se aplicó nada.'
/** D661 (3B, ronda 1): uno ya abierto (en preparación o listo) ya está pagado: no se rechaza y el dinero se regresa con su devolución. */
const TARJETA_YA_PAGADA =
  'Este pedido ya está pagado y no se rechaza. Para regresarle el dinero al cliente usa la devolución del pedido. No se aplicó nada.'
/** D661 (Task 5): con la devolución ya en curso, el dinero ya va de regreso: no hay otra devolución que pedir. */
const TARJETA_DEVOLVIENDOSE = 'Este pedido ya se está devolviendo al cliente: no se rechaza. No se aplicó nada.'
/** hz:be9ff982:D1: lo que no se hace con uno ya pagado que espera a que llegue la clienta, dicho antes de prometerlo en la vista previa. */
const NO_ES_SIN_LLEGADA =
  'Sólo sirve con un pedido pagado con tarjeta que venció sin que se registrara la llegada (online_orders_list con status=sin_llegada). No se aplicó nada.'
const TODAVIA_NO_LLEGA =
  'Este pedido ya se pagó y espera a que llegue el cliente: todavía no se prepara. Cuando llegue, la cajera toca «Ya llegó». No se aplicó nada.'
const VENCIO_SIN_LLEGADA =
  'Este pedido ya se pagó y venció sin que se registrara la llegada. Si el cliente sí se lo llevó, usa DELIVERED_NO_ARRIVAL; si no, devuélvelo con online_order_card_refund. No se aplicó nada.'
const EN_ESPERA_NO_SE_CANCELA =
  'Este pedido con tarjeta no se cancela: para regresarle el dinero al cliente usa online_order_card_refund, que también lo cierra. No se aplicó nada.'
/** R46: un folio no se rechaza; se quita con CANCELAR. Nunca promete «no se le cobró nada» (§5: un efectivo sin red puede subir después). */
const FOLIO_NO_SE_RECHAZA =
  'Este pedido se paga en caja y no se rechaza; no se aplicó nada. Para quitarlo usa CANCELAR (pide el permiso de cancelar cuentas sin cobro).'
/** Rechazos del servicio al guardar los ajustes que se dicen en texto, sin error (nada se escribió). */
const AJUSTES_RECHAZADOS = new Set([
  'NO_PAYMENT_MODE',
  'PAY_AT_PICKUP_REQUIRED',
  'HOURS_REQUIRED',
  'NO_FOLIO_DEVICE',
  'NO_CARD_ALERT_DEVICE',
  'NO_AL_LLEGAR_DEVICE',
])

/** T7#5: «al llegar» sin caja capaz, en la vista previa y al confirmar: dice además que no se aplicó NINGÚN cambio del pedido. */
const SIN_CAJA_PARA_AL_LLEGAR = {
  ok: false,
  code: 'NO_AL_LLEGAR_DEVICE',
  sinCambios: true,
  error: `${MENSAJE_NO_AL_LLEGAR_DEVICE}. No se aplicó ningún cambio.`,
}
/** Lo mismo para «Tarjeta con la caja apagada», con lo que falte (en la vista previa y al confirmar). */
const sinCardAlLlegar = (mensaje: string) => ({
  ok: false,
  code: 'CARD_AL_LLEGAR_REQUIRES',
  sinCambios: true,
  error: `${mensaje.replace(/\.$/, '')}. No se aplicó ningún cambio.`,
})
/** Pedir sin caja prendida: el interruptor en la vista previa, como «Aceptar pago con tarjeta: no → sí». */
const AL_LLEGAR_LABEL = 'Pedir con la caja apagada (se prepara cuando el cliente llega)'
/** Shake al salir (hz:a5bfc2b4:D1): el tope de la barra, como lo dice el panel. */
const BEBIDAS_LABEL = 'Bebidas por salida'
const SIN_CAJA_PARA_LA_SALIDA =
  'Tus clientes todavía no lo ven (pedir algo para cuando termine su clase): actualiza la terminal o el POS y ábrelo una vez con alguien que pueda cobrar.'
/** Pedir sin caja prendida: lo que se dice de un guardado que ya no se cancela (el mismo texto en la vista previa y al confirmar). */
const GUARDADO_NO_EXISTE = 'Ese pedido guardado no existe en este negocio.'
const DESENLACE_DEL_GUARDADO: Record<CancelarGuardadoResultado['outcome'], Record<string, unknown>> = {
  CANCELADO: { ok: true, sinCambios: true, outcome: 'CANCELADO', mensaje: 'Este pedido guardado ya estaba cancelado.' },
  CANCELADO_POR_CLIENTA: {
    ok: true,
    sinCambios: true,
    outcome: 'CANCELADO_POR_CLIENTA',
    mensaje: 'El cliente ya lo había cancelado desde su página de seguimiento.',
  },
  VENCIDO: {
    ok: false,
    outcome: 'VENCIDO',
    error:
      'Este pedido guardado ya venció sin que el cliente llegara: ya no sale en la caja y no hay nada que cancelar. No se aplicó nada.',
  },
  YA_LLEGO: {
    ok: false,
    outcome: 'YA_LLEGO',
    error:
      'El cliente ya llegó: este pedido ya es una cuenta por pagar con el mismo folio. Para quitarla usa online_order_respond con CANCELAR (su orderId sale en online_orders_list con status=to_pay). No se aplicó nada.',
  },
}

/** El texto del cobro (HAS_PAYMENTS) es el mismo de la API del restaurante (`onlineOrders.mobile.controller.ts`). */
function fallo(r: Exclude<TransitionResult, { outcome: 'OK' }>, accion: 'entregado' | 'listo' = 'entregado') {
  switch (r.outcome) {
    case 'STALE': {
      // D661 (Task 4 y 5): al entregar o marcar «Listo», el estado real («No lo recogió», «Devolviendo…», «Devuelto»), nunca un éxito.
      const { outcome: _o, status, ...marcas } = r
      return {
        ok: false,
        status,
        ...marcas,
        error: mensajeNoSeEntrega(marcas, accion) ?? 'El pedido ya cambió de estado; no se aplicó nada. Vuelve a consultar la bandeja.',
      }
    }
    case 'PAYMENT_REQUIRED':
      return { ok: false, code: 'PAYMENT_REQUIRED', error: 'Cobra el pedido antes de marcarlo entregado.' }
    case 'HAS_PAYMENTS':
      return {
        ok: false,
        code: 'ORDER_HAS_PAYMENTS',
        error:
          'El pedido ya tiene un cobro, o uno en curso en la terminal. Espera a que termine; si ya se cobró, usa el reembolso de la cuenta.',
      }
    case 'NOT_FOUND':
      return { ok: false, error: 'Ese pedido no existe en este negocio.' }
    case 'CONFIRMING_PAYMENT':
      return { ok: false, error: 'Confirmando el pago con el banco; vuelve a consultar en unos segundos.' }
    default:
      // Un resultado desconocido es un error del servidor, nunca un «no existe» que engañe al dueño.
      throw new Error(`Resultado de transición desconocido: ${String((r as { outcome?: unknown }).outcome)}`)
  }
}

/**
 * S15 (R1, R2): de quién es la cuenta y qué beneficios trae, en una línea: «Con cuenta: Ana L. · Premio −$45.00» o «Sin cuenta».
 * Nunca recorta en silencio: si la cuenta trae más beneficios de los publicados, «y N más». El nombre ya viene corto (`cliente.nombre`).
 */
function lineaDeLaCuenta(o: Pick<InboxOrder, 'cliente' | 'beneficios' | 'beneficiosTotal'>): string {
  const beneficios = o.beneficios ?? []
  const mas = (o.beneficiosTotal ?? beneficios.length) - beneficios.length
  return [
    o.cliente ? `Con cuenta: ${o.cliente.nombre}` : 'Sin cuenta',
    ...beneficios.map(b => `${b.nombre} −${formatoPesos(b.monto)}`),
    ...(mas > 0 ? [`y ${mas} más`] : []),
  ].join(' · ')
}
const frases = (...f: Array<string | false | null | undefined>) => f.filter(Boolean).join(' ')
/** Shake al salir (hz:a5bfc2b4:D1): esas horas en la zona del negocio: «a las 09:50», «mañana a las 09:50» o «el 24 dic a las 09:50». */
async function enHoraDelNegocio(venueId: string, ...horas: string[]): Promise<string[]> {
  const venue = await prisma.venue.findUnique({ where: { id: venueId }, select: { timezone: true } })
  const zona = zonaDelCalculo(venue?.timezone)
  const hoy = toZonedTime(new Date(), zona)
  return horas.map(h => {
    const dias = differenceInCalendarDays(toZonedTime(h, zona), hoy)
    const dia = dias === 0 ? '' : dias === 1 ? 'mañana ' : `el ${formatInTimeZone(h, zona, 'd MMM', { locale: es })} `
    return `${dia}a las ${formatInTimeZone(h, zona, 'HH:mm')}`
  })
}
// hz:433063d4:D18: el renglón de un paquete del folio sale marcado `esPaquete: true` (campo nuevo y opcional; un producto no lo trae).
const conPaquete = (items: InboxOrder['items'] | undefined) => items?.map(i => (i.creditPackId ? { ...i, esPaquete: true as const } : i))
const conCuenta = <T extends InboxOrder>(o: T) => ({ ...o, ...(o.items ? { items: conPaquete(o.items) } : {}), cuenta: lineaDeLaCuenta(o) })

/** Un cursor mal formado se dice en texto; lo demás sigue siendo un error. */
function cursorInvalido(e: unknown) {
  if (e instanceof AppError && e.code === 'INVALID_CURSOR') return text({ ok: false, code: 'INVALID_CURSOR', error: e.message })
  throw e
}

/** Fase 2: el switch del pago con tarjeta se muestra como lo dice el panel: «Aceptar pago con tarjeta: no → sí». */
const sino = (v: unknown) => (v ? 'sí' : 'no')
const CARD_TOGGLE_LABEL = 'Aceptar pago con tarjeta'
/** hz:be9ff982:D1: la casilla de la tarjeta con la caja apagada, y qué cambia para la clienta al prenderla. */
const CARD_AL_LLEGAR_LABEL = 'Tarjeta con la caja apagada'
const CARD_AL_LLEGAR_EFECTO = 'Con la caja apagada, al cliente se le cobra su tarjeta AL PEDIR y su pedido se prepara cuando llegue.'
/** D661: el interruptor de la tarjeta en «No, entran solos» («Nadie»). */
const CARD_NADIE_LABEL = 'Pagar con tarjeta al pedir con «No, entran solos»'

/**
 * D661 (D2, M2 de la ronda codex-r2): por qué la tarjeta de «No, entran solos», prendida, no se ofrece AHORA, con la causa de verdad y en
 * el orden de la regla de la tarjeta: el modo de la tienda, la cuenta de Stripe y, al final, la caja que avisa.
 */
function avisoDeTarjetaNadie(requiresAcceptance: boolean | null | undefined, merchantStatus: CardMerchantStatus): string {
  if (requiresAcceptance !== false) {
    return 'La tarjeta de «No, entran solos» está prendida, pero ahora no se ofrece: la tienda está en el modo en que alguien acepta los pedidos, y ahí esta tarjeta no aplica (ese modo tiene su propio interruptor de pago con tarjeta). Se ofrece en cuanto la tienda vuelva a «No, entran solos».'
  }
  if (merchantStatus !== 'READY') {
    return 'La tarjeta está prendida, pero ahora no se ofrece: la cuenta de Stripe del negocio todavía no puede cobrar. Conéctala o termina su alta en Ligas de pago.'
  }
  return 'La tarjeta está prendida, pero ahora no se ofrece: ninguna caja está avisando los pedidos pagados en línea en este momento. Se vuelve a ofrecer en cuanto una caja actualizada (TPV o POS) esté abierta en la lista de pedidos.'
}

/**
 * Pedidos en línea del negocio (la tienda web del restaurante). 🔴 Responder un pedido y pausar avisan al comensal o cambian
 * lo que ve la tienda: van de DOS pasos con vista previa. Consultar aquí NO cuenta como «aparato conectado»: sólo la bandeja
 * abierta de una app o del panel mantiene la tienda abierta.
 */
export function registerOnlineOrderingTools(server: McpServer, scope: McpScope) {
  const guard = createGuard(scope)

  server.tool(
    'online_orders_list',
    'Pedidos en línea del negocio (los que el comensal hace desde la página del restaurante): por aceptar, en preparación, listos y los de las últimas 24 horas; con status=done salen también los pagados con tarjeta para preparar al llegar que se cerraron en las últimas 24 horas, aunque se hayan pedido antes. Muestra cliente, platillos, total en pesos y si ya se cobró. Cada pedido dice en «cuenta» de quién es (sólo el nombre de pila y la inicial) y qué beneficios trae, por ejemplo «Con cuenta: Ana L. · Premio −$45.00», o «Sin cuenta». Los que el comensal pagó con tarjeta al pedir traen el cobro (estado, monto apartado y monto cobrado, en pesos). Con status=to_pay salen los pedidos de pedir y pagar en caja que aún no se cobran, y con to_deliver los ya cobrados por entregar (cada uno por páginas con cursor); los dos traen también los pagados con tarjeta en «No, entran solos» que esperan que una caja los abra (se cobran al abrirlos). Cada pedido dice además desde cuándo quedó «No lo recogió» (pagado con tarjeta en «No, entran solos» y sin entregar al terminar el día), «Devolviendo…» o «Devuelto». Con status=al_llegar salen los pedidos guardados de «pedir con la caja apagada» (el cliente pidió con la tienda cerrada o sin caja y se preparan cuando llega): los vivos y, con su desenlace (VENCIDO o CANCELADO), los que se cerraron en las últimas 2 horas; por páginas con cursor, con q para buscar por folio, nombre o los últimos 4 dígitos (o más) del teléfono, y counts.alLlegar = los vivos. Los que traen guardadoId se cobran desde la caja con «Ya llegó» y se cancelan con online_saved_order_cancel. Los que traen orderId y pagado: true ya se pagaron con tarjeta al pedir: no se cobran otra vez ni se cancelan; la cajera los manda a preparar con «Ya llegó» y, si el cliente ya no los quiere, se devuelven con online_order_card_refund; el que trae vencido: true se resuelve como los de status=sin_llegada. Con orderId y pagado: false, el banco todavía está confirmando su pago. Con status=sin_llegada salen los ya pagados con tarjeta que vencieron sin que nadie registrara la llegada del cliente, con su total, hasta que se resuelvan (por páginas con cursor; total los cuenta todos): si no llegó, se devuelven con online_order_card_refund; si sí se lo llevó, se cierran con online_order_respond y DELIVERED_NO_ARRIVAL («Ya se entregó»). Los que el cliente pidió para cuando termine su clase traen «salida» (también al pasar a to_pay): hora a la que sale y nombre de la clase, siempre los de hoy aunque la hayan movido; su valeHasta es el cierre de la barra ese día o, si a esa hora no hay barra, la hora de la salida. Ya pagados salen en to_deliver, y ahí el que trae «salida» todavía espera su hora: no se está preparando ni se marca listo o entregado; salida.sale es la hora a la que sale solo a prepararse (sin ella, ya se devolvió completo) y counts.enEspera dice cuántos esperan. Cuando sale a prepararse ya no trae «salida».',
    {
      venueId: z.string().describe('Venue a consultar (debe estar en tu scope)'),
      status: z
        .enum(['pending', 'active', 'done', 'all', 'to_pay', 'to_deliver', 'al_llegar', 'sin_llegada'])
        .optional()
        .describe(
          'pending = por aceptar · active = en preparación o listos · done = cerrados · all (default) · to_pay = por pagar en caja · to_deliver = cobrados por entregar · al_llegar = pedidos guardados o ya pagados que se preparan cuando el cliente llega · sin_llegada = pagados que vencieron sin que se registrara la llegada',
        ),
      cursor: activeCursor
        .optional()
        .describe(
          'Sólo con status=active, to_pay, to_deliver, al_llegar o sin_llegada: el nextCursor (o nextCursors de esa sección) de la respuesta anterior, para ver los siguientes',
        ),
      // El MISMO Zod de la lista de la caja (recorta; vacío = no buscar; hasta 60).
      q: busquedaAlLlegar.describe(
        'Sólo con status=al_llegar: busca por folio, nombre o los últimos 4 dígitos (o más) del teléfono del cliente',
      ),
    },
    async ({ venueId, status, cursor, q }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('orders:read', venueId)
      if (q && status !== 'al_llegar') {
        return text({
          ok: false,
          error:
            'La búsqueda (q) sólo sirve con los pedidos que esperan a que llegue el cliente, guardados o ya pagados (status=al_llegar).',
        })
      }
      // R17: «Por pagar», «Por entregar» y los guardados siguen por su propio cursor; nunca se corta en silencio. Pedir sin caja prendida:
      // los guardados salen de la MISMA lista que la caja y el panel, sin anotar una señal de caja (el MCP nunca cuenta como caja).
      if (status === 'to_pay' || status === 'to_deliver' || status === 'al_llegar') {
        const section = status === 'to_pay' ? 'toPay' : status === 'to_deliver' ? 'toDeliver' : 'alLlegar'
        try {
          const folios = await listFolios({
            venueId,
            section,
            salidas: true,
            ...(cursor ? { cursor } : {}),
            // hz:be9ff982:D1: también los ya pagados con tarjeta, que la caja sólo pide cuando sabe mostrarlos.
            ...(section === 'alLlegar' ? { alLlegar: { pagados: true, ...(q ? { q } : {}) } } : {}),
          })
          return text({ ok: true, ...folios, toPay: folios.toPay.map(conCuenta), toDeliver: folios.toDeliver.map(conCuenta) })
        } catch (e) {
          return cursorInvalido(e)
        }
      }
      // hz:be9ff982:D1: la misma lista del panel, sólo con los que ya vencieron.
      if (status === 'sin_llegada') {
        try {
          const lista = await listPagadosEnEspera({ venueId, sinLlegada: true, ...(cursor ? { cursor } : {}) })
          return text({ ok: true, ...lista, orders: lista.orders.map(conCuenta) })
        } catch (e) {
          return cursorInvalido(e)
        }
      }
      // A8: los activos siguen por llave estable; el cursor no aplica a las demás listas.
      if (cursor && status !== 'active') {
        return text({
          ok: false,
          error: 'El cursor sólo sirve con status=active, to_pay, to_deliver, al_llegar o sin_llegada.',
        })
      }
      const inbox = await listInbox({ venueId, filter: status ?? 'all', ...(cursor ? { activeCursor: cursor } : {}) })
      return text({ ok: true, ...inbox, orders: inbox.orders.map(conCuenta) })
    },
  )

  server.tool(
    'online_order_respond',
    'Atiende un pedido en línea: aceptarlo (con minutos estimados), rechazarlo (con motivo: OUT_OF_ITEMS, CLOSED, TOO_BUSY u OTHER), marcarlo listo, entregado o cancelarlo. Salvo al entregar, se le avisa al comensal. PREPARE_NOW («Preparar ya») es para uno ya pagado que espera la hora en que termina la clase del cliente (trae salida.sale en to_deliver): lo manda a preparar en este momento; mientras espera no se puede marcar listo ni entregado. DELIVERED_NO_ARRIVAL («Ya se entregó») es para uno pagado con tarjeta que venció sin que se registrara la llegada (los de online_orders_list con status=sin_llegada) y que el cliente SÍ se llevó: lo cierra como entregado y descuenta su inventario; no manda comanda a la cocina, no mueve dinero y no se le avisa al cliente. Uno ya pagado que todavía espera a que llegue no se marca listo ni entregado ni se cancela: «Ya llegó» sólo se toca en la caja, con el cliente enfrente. Sin confirm:true sólo muestra qué pasaría.',
    {
      venueId: z.string().describe('Venue del pedido (debe estar en tu scope)'),
      orderId: z.string().describe('Id del pedido (orderId de la lista de pedidos en línea)'),
      action: z.enum(['ACCEPT', 'REJECT', 'READY', 'DELIVERED', 'CANCEL', 'PREPARE_NOW', 'DELIVERED_NO_ARRIVAL']),
      // M-13: el MISMO Zod de la API (trim y mensajes en español).
      estimatedMinutes: acceptSchema.shape.body.shape.estimatedMinutes.describe('Sólo al aceptar: minutos para tenerlo listo'),
      reason: rejectSchema.shape.body.shape.reason.optional().describe('Obligatorio al rechazar'),
      note: rejectSchema.shape.body.shape.note.describe('Sólo al rechazar: nota del motivo'),
      confirm: z.boolean().optional().describe('true para ejecutar de verdad'),
    },
    async ({ venueId, orderId, action, estimatedMinutes, reason, note, confirm }) => {
      guard.venueFilter(venueId)
      guard.requirePermission(PERMISSION[action], venueId)
      const yaSeEntrego = action === 'DELIVERED_NO_ARRIVAL'
      requireWriteScopeAlways(
        scope,
        PERMISSION[action],
        yaSeEntrego ? 'cierra como entregado un pedido ya pagado' : 'atiende un pedido en línea y le avisa al comensal',
      )

      if (action === 'REJECT' && !reason) {
        return text({ ok: false, error: 'Para rechazar indica el motivo: OUT_OF_ITEMS, CLOSED, TOO_BUSY u OTHER.' })
      }

      // A8 (P1-08): el pedido se busca DIRECTO en el negocio por su id, nunca dentro de una página de la bandeja (con más de 100
      // activos el más viejo no aparecería).
      const order = await getInboxOrder({ venueId, orderId })
      if (!order) return text({ ok: false, error: 'Ese pedido no existe en este negocio.' })
      // D661 (Task 4 y 5): «No lo recogió», «Devolviendo…» o «Devuelto» no se entregan ni se marcan «Listo»: su estado real, antes de
      // la vista previa.
      const noSeEntrega =
        action === 'DELIVERED' || action === 'READY' || yaSeEntrego
          ? mensajeNoSeEntrega(order, action === 'READY' ? 'listo' : 'entregado')
          : null
      if (noSeEntrega) {
        const { notPickedUpAt, arrivedAt, refundRequestedAt, refundedAt } = order
        return text({
          ok: false,
          status: order.status,
          ...(notPickedUpAt ? { notPickedUpAt, ...(arrivedAt ? { arrivedAt } : {}) } : {}),
          ...(refundRequestedAt ? { refundRequestedAt } : {}),
          ...(refundedAt ? { refundedAt } : {}),
          error: noSeEntrega,
        })
      }
      // A12: entregar lo que ya está entregado es éxito; no se ejecuta ni se audita nada.
      // A propósito también para DELIVERED_NO_ARRIVAL sobre uno de cualquier tipo: repetir no es un error y no escribe nada.
      if ((action === 'DELIVERED' || yaSeEntrego) && order.status === 'COMPLETED') {
        return text({ ok: true, status: order.status, estimatedReadyAt: null, sinCambios: true, mensaje: 'El pedido ya estaba entregado.' })
      }
      // hz:be9ff982:D1: el que ya se pagó y espera a que llegue la clienta también dice ACCEPTED; el servicio rechazaría estas acciones al
      // confirmar, así que se dice antes de la vista previa.
      const fila =
        order.status === 'ACCEPTED'
          ? await prisma.onlineOrder.findFirst({
              where: { orderId, venueId },
              select: { status: true, salidaDeReservaId: true, pickupDeadlineAt: true, noArrivalAt: true },
            })
          : null
      const enEspera = esperaLlegada(fila) ? fila : null
      const vencido = !!enEspera?.pickupDeadlineAt && enEspera.pickupDeadlineAt <= new Date()
      // Mientras el banco cobra la tarjeta nada mueve el pedido: no se pide un «sí» que se va a rechazar.
      if (order.cardStatus === 'CONFIRMING') return text(fallo({ outcome: 'CONFIRMING_PAYMENT' }))
      const niega = (error: string) => text({ ok: false, status: order.status, error })
      if (enEspera && (action === 'READY' || action === 'DELIVERED')) {
        return niega(vencido ? VENCIO_SIN_LLEGADA : TODAVIA_NO_LLEGA)
      }
      if (enEspera && action === 'CANCEL') {
        return niega(
          order.refundRequestedAt ? 'Este pedido ya se está devolviendo al cliente. No se aplicó nada.' : EN_ESPERA_NO_SE_CANCELA,
        )
      }
      let vencio = ''
      if (yaSeEntrego) {
        if (!enEspera?.pickupDeadlineAt) return niega(NO_ES_SIN_LLEGADA)
        if (order.paymentStatus !== 'PAID') return text({ ok: false, code: 'PAYMENT_REQUIRED', error: MENSAJE_YA_NO_ESTA_PAGADA })
        ;[vencio] = await enHoraDelNegocio(venueId, enEspera.pickupDeadlineAt.toISOString())
        if (!enEspera.noArrivalAt) {
          return niega(
            vencido
              ? 'Este pedido acaba de vencer y todavía se está marcando: vuelve a intentarlo en un minuto. No se aplicó nada.'
              : `Este pedido ya pagado todavía puede recogerse (vence ${vencio}): cuando llegue el cliente, la cajera toca «Ya llegó». No se aplicó nada.`,
          )
        }
      }
      // Shake al salir (hz:a5bfc2b4:D1): ya pagado y esperando la salida de su clase. Su estado ya dice «en preparación»; lo distingue `sale`.
      const [sale, termina] = order.salida?.sale ? await enHoraDelNegocio(venueId, order.salida.sale, order.salida.hora) : []
      if (sale && (action === 'READY' || action === 'DELIVERED')) {
        return text({
          ok: false,
          status: order.status,
          salida: order.salida,
          error: `Todavía no se prepara: sale sola ${sale}. No se aplicó nada.`,
        })
      }
      if (action === 'PREPARE_NOW' && !sale) {
        return text({
          ok: false,
          status: order.status,
          ...(order.refundedAt ? { refundedAt: order.refundedAt } : {}),
          error: 'Ese pedido no está esperando su hora. No se aplicó nada.',
        })
      }
      const pendingAction = action === 'ACCEPT' || action === 'REJECT'
      // T13: un folio por pagar («Nadie» acepta) también se puede cancelar; uno de «Mi equipo» por aceptar se rechaza, no se cancela.
      const folio = order.requiresAcceptance === false
      // R46: el servicio también responde STALE (la API del POS y del panel), aquí se dice antes de la vista previa.
      // D661: el texto de un pedido con tarjeta, según su estado (siempre verdad): apartado, ya pagado o, si ya se cerró, lo de siempre.
      const noSeRechaza =
        order.paymentMode !== 'CARD_ONLINE'
          ? FOLIO_NO_SE_RECHAZA
          : order.status === 'PENDING_ACCEPTANCE'
            ? TARJETA_NO_SE_RECHAZA
            : order.status === 'ACCEPTED' || order.status === 'READY'
              ? order.refundRequestedAt
                ? TARJETA_DEVOLVIENDOSE
                : TARJETA_YA_PAGADA
              : null
      if (action === 'REJECT' && folio && noSeRechaza) return text({ ok: false, status: order.status, error: noSeRechaza })
      const vigente: string[] = pendingAction
        ? ['PENDING_ACCEPTANCE']
        : action === 'PREPARE_NOW' || (action === 'CANCEL' && folio)
          ? ['PENDING_ACCEPTANCE', 'ACCEPTED', 'READY']
          : ['ACCEPTED', 'READY']
      if (!vigente.includes(order.status)) {
        return text({
          ok: false,
          status: order.status,
          error: pendingAction
            ? 'Ese pedido ya no está por aceptar; no se aplicó nada.'
            : 'Ese pedido no está en preparación ni listo; no se aplicó nada.',
        })
      }

      const tarjeta = order.paymentMode === 'CARD_ONLINE'
      // D661: la misma regla que el servicio (`OPEN_FROM_CAJA`), dicha antes de la vista previa: aquí no se promete un cobro. El MCP
      // no lo abre: se abre (y así se cobra) sólo desde la caja.
      if (action === 'ACCEPT' && folio && tarjeta) return text({ ok: false, code: 'OPEN_FROM_CAJA', error: MENSAJE_ABRIR_DESDE_LA_CAJA })
      if (action === 'ACCEPT' && folio && !esVentaCerrada(order.paymentStatus)) {
        return text({ ok: false, code: 'PAYMENT_REQUIRED', error: FOLIO_SIN_PAGAR })
      }

      // hz:39ee10e9:D9: lo que el servicio va a rechazar se dice antes de pedir el «sí».
      const conDinero = esVentaCerrada(order.paymentStatus) || order.paymentStatus === 'PARTIAL'
      if ((action === 'REJECT' || action === 'CANCEL') && conDinero) return text(fallo({ outcome: 'HAS_PAYMENTS' }))
      if (action === 'DELIVERED' && !(tarjeta && !folio) && !!order.paymentStatus && order.paymentStatus !== 'PAID') {
        return text(fallo({ outcome: 'PAYMENT_REQUIRED' }))
      }
      const plazo = action === 'ACCEPT' && !conDinero ? order.acceptDeadlineAt : null
      const [vence] = plazo ? await enHoraDelNegocio(venueId, plazo) : []
      if (plazo && new Date(plazo) <= new Date()) {
        return niega(`Este pedido venció ${vence} sin que nadie lo aceptara. No se aplicó nada.`)
      }

      // M-13: la vista previa dice lo que se le va a avisar al comensal: los minutos al aceptar, el motivo al rechazar.
      // Shake al salir (hz:a5bfc2b4:D1): sin minutos el que se queda esperando su hora y el que ya se devolvió completo.
      const yaSeDevolvio = action === 'ACCEPT' && !!order.refundedAt
      const minutos =
        action === 'ACCEPT' && !sale && !yaSeDevolvio ? (estimatedMinutes ?? (await getSettings(venueId)).defaultPrepMinutes) : null
      // hz:39ee10e9:D9: lo que se le regresa si el pedido no llega a venderse: sus puntos, su premio, su cupón o los créditos de su paquete.
      const cuenta = { venueId, orderId }
      const suyo = action === 'ACCEPT' || action === 'REJECT' || action === 'CANCEL' ? await loQueRegresa(prisma, cuenta) : []
      const regresa = yaSeDevolvio ? suyo.filter(r => r.esCredito) : suyo
      const otro = cayoEnOtro([orderId, minutos, order.total, order.paymentStatus, order.card?.status ?? null, regresa])
      if (otro) return otro
      const quien = order.cliente?.nombre ?? order.customerName
      const elPedido = `el pedido ${order.orderNumber}${quien ? ` de ${quien}` : ''}`
      const recupera = fraseDeLoQueRegresa(quien ?? 'Quien lo pidió', regresa)
      const apartado = tarjeta && order.card?.status === 'AUTHORIZED'
      const seCobra = action === 'ACCEPT' && apartado && !conDinero
      const total = formatoPesos(order.total)
      const cuentaPara = order.cliente ? `la visita y los puntos de ${order.cliente.nombre}, y las existencias` : 'las existencias'
      /** Cada frase es algo que pasa, o la regla de lo que depende del banco o de la hora. */
      const alAceptar = (): Array<string | false> => {
        if (yaSeDevolvio) return [`Aceptar ${elPedido}: ya se devolvió completo, así que queda como «Devuelto» y no se prepara.`, recupera]
        if (sale) return [`Aceptar ${elPedido}: ya está pagado y todavía no es su hora, así que espera y sale solo a prepararse ${sale}.`]
        if (tarjeta && order.paymentStatus === 'PARTIAL')
          return [`Aceptar ${elPedido}: ya tiene un pago por otro medio, así que no se acepta; sólo se libera lo apartado en su tarjeta.`]
        if (tarjeta && !conDinero && !apartado)
          return [`Aceptar ${elPedido}: su tarjeta ya no se puede cobrar, así que el pedido se rechaza y se le avisa.`, recupera]
        const seVence = !!vence && `Vence ${vence}: si nadie lo acepta antes, se cancela solo.`
        const prepara = `Aceptar ${elPedido} por ${total}: pasa a preparación y se le avisa que estará listo en unos ${minutos} minutos.`
        if (seCobra)
          return [
            prepara,
            `Se cobran ${formatoPesos(order.card!.amount)} a la tarjeta que dejó apartada; cuenta para ${cuentaPara}.`,
            `Si el banco no acepta el cobro, el pedido se rechaza solo y no se le cobra nada${recupera ? `: ${recupera}` : '.'}`,
            seVence,
          ]
        if (conDinero) return [prepara, apartado && 'Ya está pagado: lo apartado en su tarjeta se libera.']
        const alRecoger = order.total > 0 ? 'Se cobra al recogerlo.' : 'No hay nada que cobrar: queda pagado y cuenta para las existencias.'
        return [prepara, alRecoger, seVence]
      }
      const libera = apartado && 'Lo apartado en su tarjeta se libera: no se le cobra nada.'
      const loQuePasa = (): Array<string | false | null | undefined> => {
        switch (action) {
          case 'ACCEPT':
            return alAceptar()
          case 'REJECT':
            return [
              `Rechazar ${elPedido} por ${total}, ${MOTIVO[reason!]}: se cancela y se le avisa que no se le cobró nada.`,
              !!note && `Se guarda tu nota: «${note}».`,
              libera,
              recupera,
            ]
          case 'CANCEL':
            return [`Cancelar ${elPedido} por ${total}: su cuenta se cancela y se le avisa.`, libera, recupera]
          case 'READY':
            return [`Marcar listo ${elPedido}: se le avisa que ya puede recogerlo.`]
          case 'DELIVERED':
            return [`Marcar entregado ${elPedido}: queda cerrado.`]
          case 'PREPARE_NOW':
            return [
              `Preparar ya ${elPedido}: su clase termina ${termina}, pero se manda a preparar en este momento, no ${sale}, y se le avisa.`,
              !!order.note && `El pedido dice: «${order.note}».`,
            ]
          case 'DELIVERED_NO_ARRIVAL':
            return [
              `Marcar entregado ${elPedido}: ya se cobraron ${total} a su tarjeta y venció ${vencio} sin que nadie registrara su llegada.`,
              'Con tu sí queda dicho que se lo llevó, y cuenta para las existencias.',
              'No mueve dinero, no manda comanda y no se le avisa.',
            ]
        }
      }
      if (!confirm) {
        const dicho = frases(...loQuePasa())
        return text({
          ok: false,
          requiresConfirmation: true,
          preview: {
            accion: LABEL[action],
            pedido: order.orderNumber,
            cliente: order.customerName,
            total: order.total,
            platillos: order.items.map(i => `${i.quantity} × ${i.name}`),
            ...(minutos !== null ? { minutos } : {}),
            ...(action === 'REJECT' ? { motivo: reason, nota: note || null } : {}),
            // Trae delante lo que hay que revisar antes de prepararlo (clase cancelada, una devolución).
            ...(action === 'PREPARE_NOW' ? { nota: order.note } : {}),
            // Lo mismo que se le dice a la persona: con dos textos, uno prometía cobrar lo que el otro soltaba (Codex dinero r1 B8).
            efecto: dicho,
          },
          mensaje: dicho,
        })
      }

      const staffId = scope.staffId
      const result =
        action === 'ACCEPT'
          ? await acceptOnlineOrder({ venueId, orderId, staffId, estimatedMinutes, porPersona: true })
          : action === 'REJECT'
            ? await rejectOnlineOrder({ venueId, orderId, staffId, reason: reason!, note: note || null, porPersona: true })
            : action === 'READY'
              ? await markOnlineOrderReady({ venueId, orderId, staffId })
              : action === 'DELIVERED'
                ? await markOnlineOrderDelivered({ venueId, orderId, staffId })
                : action === 'PREPARE_NOW'
                  ? await prepararYaMismo({ venueId, orderId, staffId })
                  : action === 'DELIVERED_NO_ARRIVAL'
                    ? await entregadoSinLlegada({ venueId, orderId, staffId })
                    : await cancelOnlineOrderByStaff({ venueId, orderId, staffId })

      // hz:39ee10e9:D9: lo que ya no está en el pedido es lo que de verdad regresó. Lo hecho, hecho está: si esta lectura falla, no se dice.
      const queda = regresa.length ? await loQueRegresa(prisma, cuenta).catch(() => null) : []
      const recupero = fraseDeLoQueRegresa(
        quien ?? 'Quien lo pidió',
        queda ? regresa.filter(r => !queda.some(q => q.de === r.de)) : [],
        'recuperó',
      )
      // La tarjeta se dice como quedó, no como se pidió: soltarla puede tardar o llegar tarde (Codex dinero r1 B9).
      const cargo = tarjeta
        ? await prisma.onlineOrderCharge
            .findFirst({ where: { venueId, onlineOrder: { orderId } }, select: { status: true, capturedAmount: true } })
            .catch(() => null)
        : null
      const cobrada = seCobra && cargo?.status === 'CAPTURED'
      const seSolto = cargo ? (COMO_QUEDO_LO_APARTADO[cargo.status] ?? LO_APARTADO_SIN_CONFIRMAR) : NO_SE_LEYO_LA_TARJETA
      // Fase 2: aceptar un pedido con tarjeta que no se pudo cobrar lo deja RECHAZADO (y libera lo apartado): el servicio lo
      // contesta como STALE + REJECTED y aquí se dice con todas sus letras.
      if (action === 'ACCEPT' && tarjeta && result.outcome === 'STALE' && result.status === 'REJECTED') {
        return text({
          ok: false,
          status: result.status,
          error: frases('No se pudo cobrar la tarjeta: el pedido se rechazó.', seSolto, recupero),
        })
      }
      // Venció entre la lectura y el «sí»: el servicio lo cerró, así que «no se aplicó nada» sería falso.
      if (action === 'ACCEPT' && result.outcome === 'STALE' && result.status === 'EXPIRED') {
        return text({
          ok: false,
          status: result.status,
          error: frases('El pedido venció antes de aceptarlo: quedó cancelado.', apartado ? seSolto : 'No se le cobró nada.', recupero),
        })
      }
      if ((action === 'ACCEPT' || action === 'PREPARE_NOW') && result.outcome === 'PAYMENT_REQUIRED') {
        return text({ ok: false, code: 'PAYMENT_REQUIRED', error: FOLIO_SIN_PAGAR })
      }
      if (yaSeEntrego && result.outcome === 'PAYMENT_REQUIRED') {
        return text({ ok: false, code: 'PAYMENT_REQUIRED', error: MENSAJE_YA_NO_ESTA_PAGADA })
      }
      if (result.outcome !== 'OK') {
        const noSePudo = fallo(result, action === 'READY' ? 'listo' : 'entregado')
        // Con un abono por otra vía no se acepta, pero lo apartado sí se soltó: también se dice.
        const soltada =
          action === 'ACCEPT' &&
          !!tarjeta &&
          (!cargo || result.outcome === 'HAS_PAYMENTS' || ['RELEASING', 'RELEASED', 'CAPTURE_FAILED'].includes(cargo.status))
        return text(soltada ? { ...noSePudo, error: frases(noSePudo.error, seSolto) } : noSePudo)
      }
      // A12: ya estaba entregado (se entregó solo entre la vista previa y la confirmación): éxito sin otra bitácora.
      if (result.unchanged) {
        return text({
          ok: true,
          status: result.status,
          estimatedReadyAt: null,
          sinCambios: true,
          mensaje: 'El pedido ya estaba entregado.',
        })
      }

      await auditMcpWrite(scope, {
        action: AUDIT[action],
        entity: 'OnlineOrder',
        entityId: order.onlineOrderId, // M-13: el id de la entidad que se audita, no el de la cuenta
        venueId,
        data: {
          pedido: order.orderNumber,
          reason: reason ?? null,
          estimatedMinutes: estimatedMinutes ?? null,
          ...(action === 'PREPARE_NOW' ? { yaMismo: true } : {}),
          ...(result.refundedAt ? { refundedAt: result.refundedAt } : {}), // no se aceptó: se cerró como «Devuelto»
        },
      })
      const [esperaHasta] = result.sale ? await enHoraDelNegocio(venueId, result.sale) : []
      return text({
        ok: true,
        status: result.status,
        estimatedReadyAt: result.estimatedReadyAt ?? null,
        ...(esperaHasta ? { sale: result.sale } : {}),
        ...(result.refundedAt ? { refundedAt: result.refundedAt } : {}),
        mensaje: esperaHasta
          ? `Queda esperando: sale solo ${esperaHasta}.`
          : result.refundedAt
            ? frases('Ese pedido ya se había devuelto: quedó como «Devuelto» y no se prepara.', recupero)
            : frases(
                action === 'REJECT'
                  ? `Se rechazó ${elPedido} y se le avisa que no se le cobró nada.`
                  : action === 'CANCEL'
                    ? `Se canceló ${elPedido} y se le avisa.`
                    : action === 'READY'
                      ? `Quedó listo ${elPedido} y se le avisa que ya puede recogerlo.`
                      : action === 'DELIVERED' || yaSeEntrego
                        ? `El pedido ${order.orderNumber}${quien ? ` de ${quien}` : ''} quedó entregado.`
                        : `Ya se prepara ${elPedido} y se le avisa.`,
                // Un pedido con tarjeta se acepta cobrándola, o soltándola si entretanto se terminó de pagar por otra vía.
                seCobra &&
                  (cobrada
                    ? `Se cobraron ${formatoPesos(cargo!.capturedAmount ?? order.card!.amount)} a su tarjeta.`
                    : cargo
                      ? `Ya estaba pagado por otra vía. ${seSolto}`
                      : seSolto),
                apartado && !seCobra && seSolto,
                (cobrada || yaSeEntrego || (action === 'ACCEPT' && !conDinero && order.total === 0)) &&
                  `Falta que se pongan al día ${cobrada ? cuentaPara : 'las existencias'}: es aparte, y aquí todavía no se confirma.`,
                recupero,
              ),
      })
    },
  )

  server.tool(
    'online_saved_order_cancel',
    'Cancela un pedido guardado de «pedir con la caja apagada» (los de online_orders_list con status=al_llegar que traen guardadoId; los ya pagados con tarjeta no se cancelan: se devuelven con online_order_card_refund) que el cliente todavía no recoge. El cliente lo ve cancelado en su página de seguimiento; no se le cobró nada (se paga en caja al llegar) y no se puede deshacer. Si ya llegó, ya es una cuenta por pagar y se cancela con online_order_respond. Dos pasos: sin confirm:true sólo muestra qué pasaría y un confirmationToken (vale 10 minutos); para cancelarlo, repite el mismo venueId y guardadoId con confirm:true y ese confirmationToken. Sin un token válido para ese mismo pedido no cancela y vuelve a dar la vista previa. Repetir la confirmación con el mismo token no hace nada de más. Pide el permiso de cancelar cuentas sin cobro.',
    {
      venueId: z.string().describe('Venue del pedido (debe estar en tu scope)'),
      // El MISMO Zod de la ruta de la caja y del panel.
      guardadoId: cancelarGuardadoSchema.shape.params.shape.guardadoId.describe('guardadoId de la lista (status=al_llegar)'),
      confirm: z.boolean().optional().describe('true para cancelarlo de verdad (con el confirmationToken de la vista previa)'),
      confirmationToken: z.string().optional().describe('El confirmationToken que dio la vista previa'),
    },
    async ({ venueId, guardadoId, confirm, confirmationToken }) => {
      guard.venueFilter(venueId)
      // El mismo permiso que la caja y el panel para cancelar un guardado.
      guard.requirePermission('orders:cancel-unpaid', venueId)
      requireWriteScopeAlways(scope, 'orders:cancel-unpaid', 'cancela un pedido guardado y el cliente lo ve cancelado')

      // Codex C3: la cancelación exige el token de ESTA vista previa (mismo negocio y mismo guardado); sin él, otra vista previa.
      const datos = { venueId, guardadoId }
      if (!confirm || !validConfirmation(confirmationToken, scope, 'online_saved_order_cancel', datos)) {
        const g = await prisma.onlineOrderGuardado.findFirst({ where: { id: guardadoId, venueId }, select: GUARDADO_EN_LISTA_SELECT })
        if (!g) return text({ ok: false, error: GUARDADO_NO_EXISTE })
        if (g.status === 'LLEGO') return text(DESENLACE_DEL_GUARDADO.YA_LLEGO)
        if (g.status !== 'GUARDADO') return text(DESENLACE_DEL_GUARDADO[g.status])
        const [vista] = await guardadosParaCaja(venueId, [g], new Date())
        if (vista.desenlace === 'VENCIDO') return text(DESENLACE_DEL_GUARDADO.VENCIDO)
        return text({
          ok: false,
          requiresConfirmation: true,
          preview: {
            accion: 'CANCELAR PEDIDO GUARDADO',
            folio: vista.folio,
            cliente: vista.customerName,
            total: vista.total,
            platillos: vista.lines.map(l => `${l.quantity} × ${l.name ?? 'Producto que ya no está en el menú'}`),
            // Shake al salir (hz:a5bfc2b4:D1): para qué clase es y hasta cuándo vale HOY (el cierre de la barra).
            ...(vista.salida ? { salida: vista.salida, valeHasta: vista.valeHasta } : {}),
            estado: 'Guardado → Cancelado',
            efecto:
              'El pedido deja de esperar al cliente: sale de la lista de la caja y él lo ve cancelado en su página de seguimiento. No se le cobró nada (se paga en caja al llegar). No se puede deshacer.',
          },
          confirmationToken: issueConfirmation(scope, 'online_saved_order_cancel', datos),
          mensaje: confirm
            ? `La vista previa venció (dura ${CONFIRMATION_TTL / 60} minutos) o el confirmationToken no es de este pedido. Confírmalo con la persona y vuelve a llamar con confirm:true y este confirmationToken.`
            : 'Confírmalo con la persona y vuelve a llamar con el mismo venueId y guardadoId, confirm:true y el confirmationToken.',
        })
      }

      try {
        // La bitácora la escribe el servicio, sólo quien gana y con la procedencia del MCP: aquí no se deja otra.
        const r = await cancelarGuardado({
          venueId,
          guardadoId,
          por: 'MCP',
          staffId: scope.staffId,
          procedencia: await mcpProvenance(scope),
        })
        if (r.outcome === 'CANCELADO') return text({ ok: true, outcome: 'CANCELADO', mensaje: 'Pedido guardado cancelado.' })
        return text(DESENLACE_DEL_GUARDADO[r.outcome])
      } catch (e) {
        if (e instanceof AppError && e.code === 'GUARDADO_NOT_FOUND') return text({ ok: false, error: GUARDADO_NO_EXISTE })
        throw e
      }
    },
  )

  server.tool(
    'online_ordering_settings',
    'Ajustes de la tienda en línea del negocio, sólo lectura: si está encendida, horario, pedido mínimo en pesos, minutos de preparación, pausas (store.autoPausedAt: la tienda se pausó sola porque 2 pedidos seguidos llegaron a su hora límite sin que nadie los aceptara o rechazara; sólo reanudar la abre), cuándo consultó un aparato por última vez, si la tienda está abierta ahora (y por qué no) y qué le falta para poder encenderla (domicilio, teléfono, aviso de privacidad publicado). hasSavedSettings indica si el negocio ya guardó sus ajustes alguna vez (false = siguen los de fábrica). También si acepta pago con tarjeta al pedir y si su cuenta de Stripe está lista para cobrar. cardOnlineNadie dice si, con «No, entran solos» (nadie acepta los pedidos), el cliente puede pagar con tarjeta al pedir: es un interruptor aparte, apagado de fábrica. cardNadie dice si esa tarjeta se ofrece AHORA (offeredNow): sólo mientras una caja actualizada esté avisando los pedidos pagados en línea; lastAlertAt y fastAlertAt son la última vez que una caja avisó y la última que lo hizo a tiempo. Si está prendida y no se ofrece, trae un aviso en español. prepareOnArrival dice si está prendido «pedir con la caja apagada» (pedidos al llegar: el cliente deja su pedido guardado y se prepara cuando llega); alLlegarBloqueo = NO_AL_LLEGAR_DEVICE si todavía no se puede prender (ninguna caja actualizada se vio en 7 días con alguien que cobre y abra pedidos), y alLlegarCajasViejas son las cajas que siguen con la app vieja y no ven esos pedidos (sólo es aviso, no bloquea), cada una con cómo se actualiza: AVISO_TPV (el aviso de nueva versión de la terminal), TMS (la actualización remota de la terminal Nexgo), ACTUALIZADOR_POS (el aviso de actualización del POS) o ABRIR_APP_NUEVA (abrir la app actualizada en esa caja). cardAlLlegar dice si está prendida «Tarjeta con la caja apagada»: en esos pedidos el cliente paga con tarjeta, se le cobra al pedir y su pedido se prepara cuando llegue; viene apagada. cardLlegada.cajaCapaz dice si alguna terminal o POS actualizado puede recibirlos ya pagados, y cardLlegada.offeredNow, si la tienda la ofrece en este momento. bebidasPorSalida es cuántas piezas acepta la barra, entre todos los clientes, para clases que terminan en los mismos 15 minutos cuando ellos piden al reservar algo para su salida (6 de fábrica); al llenarse, la tienda ya no lo ofrece para esa salida. salidas.cajaCapaz dice si alguna terminal o POS actualizado, visto en los últimos 7 días, muestra esos pedidos ya pagados mientras esperan su hora: sin uno, la tienda no lo ofrece y viene un aviso en español. salidas.hayClases dice si el negocio tiene alguna clase activa: sin clases no hay salida para la que pedir y el aviso no viene.',
    { venueId: z.string().describe('Venue (debe estar en tu scope)') },
    async ({ venueId }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('orders:read', venueId)
      // Lo mismo que `GET /settings` del panel (un solo armador): los ajustes se leen una vez y el estado sale del mismo cálculo.
      // `card` (fase 2) sale aparte, explícito: no se cuela dentro de `ajustes`.
      const { lastInboxPollAt, store, requirements, card, cardNadie, salidas, ...ajustes } = await settingsView(venueId)
      return text({
        ok: true,
        ajustes: { ...ajustes, ultimoSondeoDeBandeja: lastInboxPollAt },
        store,
        requirements,
        card,
        // D661 (D2): prendida pero sin ofrecerse, la tienda lo dice en llano. M2 (ronda codex-r2): con la causa de verdad.
        cardNadie: {
          ...cardNadie,
          ...(cardNadie.enabled && !cardNadie.offeredNow
            ? { aviso: avisoDeTarjetaNadie(ajustes.requiresAcceptance, card.merchantStatus) }
            : {}),
        },
        // Shake al salir (hz:a5bfc2b4:D1): sólo si lo único que falta es la caja; apagada, sin «pedir con la caja apagada» o sin clases, la
        // causa es otra.
        salidas: {
          ...salidas,
          ...(!salidas.cajaCapaz && salidas.hayClases && ajustesAdmitenSalidas(ajustes, new Date())
            ? { aviso: SIN_CAJA_PARA_LA_SALIDA }
            : {}),
        },
      })
    },
  )

  server.tool(
    'online_ordering_menu',
    'Menú de la tienda en línea, sólo lectura. Sin categoryId: por categoría, cuántos platillos se podrían vender en línea, cuántos ya se ofrecen y cuántos de ésos no tienen foto. Con categoryId: los platillos de esa categoría (precio en pesos, si están activos y si se ofrecen en línea), por páginas con cursor.',
    {
      venueId: z.string().describe('Venue (debe estar en tu scope)'),
      categoryId: menuCategoryId.optional().describe('Categoría cuyos platillos quieres ver; sin ella, el resumen por categoría'),
      cursor: menuCursor.optional().describe('Sólo con categoryId: el nextCursor de la respuesta anterior, para la página siguiente'),
      limit: z.number().int().min(1).max(50).optional().describe('Platillos por página (1 a 50; 50 por omisión)'),
    },
    async ({ venueId, categoryId, cursor, limit }) => {
      guard.venueFilter(venueId)
      // Es lectura aunque el permiso sea `:manage`: sin 'read' el guardia pediría el scope de escritura.
      guard.requirePermission('online-orders:manage', venueId, 'read')
      if (!categoryId) {
        if (cursor) return text({ ok: false, error: 'El cursor sólo sirve con una categoría (categoryId).' })
        return text({ ok: true, ...(await getOnlineMenuSummary(venueId)) })
      }
      return text({ ok: true, ...(await listOnlineMenuProducts({ venueId, categoryId, cursor, limit })) })
    },
  )

  server.tool(
    'online_ordering_configure',
    'Cambia la tienda en línea del negocio: encendido, horario, pedido mínimo en pesos, minutos de preparación, pausa del gerente, aceptar pago con tarjeta al pedir (acceptsCardOnline; viene prendido y la tienda lo ofrece sólo con la cuenta de Stripe conectada y lista), pagar con tarjeta al pedir con «No, entran solos» (cardOnlineNadie; viene apagado y prenderlo exige una terminal o un POS actualizado que avise los pedidos pagados), pedir con la caja apagada (prepareOnArrival; viene apagado y prenderlo exige una caja actualizada vista en 7 días: si no la hay contesta NO_AL_LLEGAR_DEVICE; las cajas con la app vieja sólo se avisan), cobrar con tarjeta también con la caja apagada (cardAlLlegar; viene apagado: al cliente se le cobra al pedir y su pedido se prepara cuando llegue; prenderlo exige «No, entran solos», prepareOnArrival, cardOnlineNadie y una caja actualizada: si falta algo contesta CARD_AL_LLEGAR_REQUIRES y dice qué), cuántas bebidas acepta la barra para la salida de una clase (bebidasPorSalida, de 1 a 100; lo ya pedido se respeta aunque se baje) y qué platillos se ofrecen en línea. Muestra «de → a» y exige confirm:true.',
    {
      venueId: z.string().describe('Venue (debe estar en tu scope)'),
      changes: settingsPatchBody.optional().describe('Ajustes a cambiar, con las mismas reglas que el panel'),
      availability: menuAvailabilityBody.optional().describe('Marcar o desmarcar platillos (por ids, categorías o todo el menú)'),
      confirm: z.boolean().optional(),
    },
    async ({ venueId, changes, availability, confirm }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('online-orders:manage', venueId)
      requireWriteScopeAlways(scope, 'online-orders:manage', 'cambia la tienda en línea del negocio')
      const gate = await planGateMessage(venueId, 'ONLINE_ORDERING', GATE_LABEL)
      if (gate) return text({ ok: false, planRequired: true, feature: 'ONLINE_ORDERING', error: gate })

      const hasChanges = !!changes && Object.keys(changes).length > 0
      if (!hasChanges && !availability) {
        return text({ ok: false, error: 'Indica qué cambiar: los ajustes (changes) o los platillos en línea (availability).' })
      }

      const settings = await getSettings(venueId)
      const { lastInboxPollAt: _latido, ...current } = settings
      const actual = current as Record<string, unknown>
      const diff = Object.entries(changes ?? {})
        // Un «no quiero tarjeta» explícito se guarda aunque ya estuviera apagada: su bitácora es la que evita que la tarjeta prendida
        // de fábrica (S1b) se la prenda después.
        .filter(
          ([campo, valor]) => JSON.stringify(actual[campo]) !== JSON.stringify(valor) || (campo === 'acceptsCardOnline' && valor === false),
        )
        .map(([campo, a]) => ({
          campo,
          de: actual[campo],
          a,
          ...(campo === 'acceptsCardOnline' ? { resumen: `${CARD_TOGGLE_LABEL}: ${sino(actual[campo])} → ${sino(a)}` } : {}),
          ...(campo === 'cardOnlineNadie' ? { resumen: `${CARD_NADIE_LABEL}: ${sino(actual[campo])} → ${sino(a)}` } : {}),
          ...(campo === 'prepareOnArrival' ? { resumen: `${AL_LLEGAR_LABEL}: ${sino(actual[campo])} → ${sino(a)}` } : {}),
          ...(campo === 'cardAlLlegar' ? { resumen: `${CARD_AL_LLEGAR_LABEL}: ${sino(actual[campo])} → ${sino(a)}` } : {}),
          ...(campo === 'bebidasPorSalida' ? { resumen: `${BEBIDAS_LABEL}: ${actual[campo]} → ${a}` } : {}),
        }))
      if (diff.length === 0 && !availability) return text({ ok: true, sinCambios: true, ajustes: current })

      if (!confirm) {
        // Pedir sin caja prendida (§3.9): prender sin una caja capaz se rechazaría al confirmar; se dice antes de la vista previa. Las cajas
        // viejas sólo se avisan (F11). Al confirmar, el servicio lo vuelve a decidir bajo su candado.
        const prende = diff.some(d => d.campo === 'prepareOnArrival' && d.a === true)
        const cajas = prende ? await estadoDeCajas(venueId, new Date(), undefined, { conViejas: true }) : null
        if (cajas && !cajas.hayCapaz) return text(SIN_CAJA_PARA_AL_LLEGAR)
        // hz:be9ff982:D1: igual con «Tarjeta con la caja apagada», sobre los ajustes como quedarían.
        const prendeTarjeta = diff.some(d => d.campo === 'cardAlLlegar' && d.a === true)
        const falta = prendeTarjeta ? await faltaParaCardAlLlegar(venueId, { ...settings, ...changes }) : null
        if (falta) return text(sinCardAlLlegar(falta.message))
        const no = diff.length > 0 ? await noSePuede(() => juzgarAjustes(prisma, venueId, changes!)) : null
        if (no) return no
        return text({
          ok: false,
          requiresConfirmation: true,
          preview: {
            negocio: venueId,
            cambios: diff,
            platillosEnLinea: availability ?? null,
            ...(prendeTarjeta ? { efecto: CARD_AL_LLEGAR_EFECTO } : {}),
            ...(cajas && cajas.viejas.length > 0
              ? {
                  avisoCajasViejas: `${cajas.viejas.length} caja${cajas.viejas.length === 1 ? '' : 's'} con la app vieja no verá${cajas.viejas.length === 1 ? '' : 'n'} los pedidos guardados hasta actualizarse; no impide prenderlo.`,
                  alLlegarCajasViejas: cajas.viejas,
                }
              : {}),
          },
          mensaje: 'Vuelve a llamar con confirm:true para aplicarlo. Los cambios se ven de inmediato en la tienda pública.',
        })
      }

      let actualizados: Awaited<ReturnType<typeof updateSettings>> | null = null
      try {
        actualizados = diff.length > 0 ? await updateSettings(venueId, changes!, scope.staffId) : null
      } catch (e) {
        // A (2-nov): la tienda se quedaría sin cómo cobrar (p. ej. sólo tarjeta y Stripe sin poder cobrar). Nada se escribió: se dice
        // claro, sin error.
        // «Nadie» (requiresAcceptance:false) trae los suyos: pago en caja, horario y un aparato que cobre folios (409).
        // T7#5: «al llegar» sin caja capaz dice además que nada se aplicó (ni lo demás del mismo pedido): el rechazo es antes de escribir.
        if (e instanceof AppError && e.code === 'NO_AL_LLEGAR_DEVICE') return text(SIN_CAJA_PARA_AL_LLEGAR)
        if (e instanceof AppError && e.code === 'CARD_AL_LLEGAR_REQUIRES') return text(sinCardAlLlegar(e.message))
        if (e instanceof AppError && e.code && AJUSTES_RECHAZADOS.has(e.code)) {
          return text({ ok: false, code: e.code, error: e.message })
        }
        throw e
      }
      const ajustes = actualizados ?? current
      const platillos = availability ? await setOnlineAvailability({ venueId, ...availability, actorStaffId: scope.staffId }) : null
      await auditMcpWrite(scope, {
        action: 'ONLINE_ORDERING_CONFIGURED_VIA_MCP',
        entity: 'OnlineOrderingSettings',
        entityId: venueId,
        venueId,
        data: { cambios: diff, platillosEnLinea: availability ?? null },
      })
      // Lo que quedó: el estado de la tienda y qué le falta para encenderla, del mismo armador que el panel (después de auditar:
      // un fallo al leerlo no deja el cambio sin bitácora).
      const { store, requirements, card, alLlegarBloqueo, alLlegarCajasViejas } = await settingsView(venueId, actualizados ?? settings)
      return text({
        ok: true,
        ajustes,
        store,
        requirements,
        card,
        alLlegarBloqueo,
        alLlegarCajasViejas,
        platillosActualizados: platillos?.updated ?? 0,
      })
    },
  )

  server.tool(
    'online_ordering_pause',
    'Frena la tienda en línea 15, 30 o 60 minutos (por ejemplo en hora pico) o la reanuda con minutes: null; reanudar también quita la pausa que la tienda se pone sola cuando 2 pedidos seguidos se quedan sin aceptar (store.autoPausedAt), y pausar 15/30/60 no la quita. Los pedidos ya recibidos no cambian. Sin confirm:true sólo muestra qué pasaría.',
    {
      venueId: z.string().describe('Venue (debe estar en tu scope)'),
      minutes: floorPauseMinutes.describe('15, 30 o 60 para pausar; null para reanudar'),
      confirm: z.boolean().optional(),
    },
    async ({ venueId, minutes, confirm }) => {
      guard.venueFilter(venueId)
      // D7 (founder, 16-oct): pausar tiene su propio permiso. Aquí no hay PIN del gerente: decide el permiso de quien conecta.
      guard.requirePermission('online-orders:pause', venueId)
      requireWriteScopeAlways(scope, 'online-orders:pause', minutes === null ? 'reanuda la tienda en línea' : 'pausa la tienda en línea')

      if (!confirm) {
        const no = await noSePuede(() => exigirTiendaConfigurada(venueId))
        if (no) return no
        return text({
          ok: false,
          requiresConfirmation: true,
          preview: {
            accion: minutes === null ? 'REANUDAR' : `PAUSAR ${minutes} MIN`,
            efecto:
              minutes === null
                ? 'La tienda vuelve a recibir pedidos (si está encendida, en horario, sin la pausa del gerente y con un POS de Avoqado a la vista).'
                : `La tienda deja de recibir pedidos nuevos durante ${minutes} minutos.`,
          },
          mensaje: 'Vuelve a llamar con confirm:true para aplicarlo.',
        })
      }

      const r = await pauseOnlineOrdering(venueId, minutes, scope.staffId)
      await auditMcpWrite(scope, {
        action: minutes === null ? 'ONLINE_ORDERING_RESUMED_VIA_MCP' : 'ONLINE_ORDERING_PAUSED_VIA_MCP',
        entity: 'OnlineOrderingSettings',
        entityId: venueId,
        venueId,
        data: { minutes },
      })
      return text({ ok: true, ...r })
    },
  )

  // ── Fase 2 (F3, «MCP en sync»): devolver a la tarjeta y «Devolver por otro medio», con los MISMOS servicios del panel ──

  server.tool(
    'online_order_card_refunds',
    'Devoluciones de un pedido en línea pagado con tarjeta al pedir, sólo lectura: monto en pesos, motivo, estado (REQUESTED, SENDING, PENDING, SUCCEEDED o RECORDED = devuelta a la tarjeta y anotada; FAILED o CANCELED = el banco no la hizo; REVERSED = falló después de anotarla y falta devolver por otro medio; RESOLVED = ya se devolvió por otro medio) y, si falló después, el motivo y cómo se resolvió. Con toStoreCredit: true la devolución no fue a la tarjeta: se le dio al cliente como saldo a favor en el negocio (nace RESOLVED, sin reversa). Esta herramienta sólo lee; devolver a saldo a favor se hace desde el panel.',
    {
      venueId: z.string().describe('Venue del pedido (debe estar en tu scope)'),
      orderId: z.string().describe('Id del pedido (orderId de la lista de pedidos en línea)'),
    },
    async ({ venueId, orderId }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('payments:read', venueId)
      const filas = await listCardRefunds(venueId, orderId)
      // Pesos 1:1 como número (el servicio del panel los da como texto con dos decimales).
      const devoluciones = filas.map(f => ({
        ...f,
        amount: Number(f.amount),
        feeRefunded: f.feeRefunded == null ? null : Number(f.feeRefunded),
      }))
      return text({ ok: true, devoluciones })
    },
  )

  server.tool(
    'online_order_card_refund',
    'Devuelve a la tarjeta del cliente (total o parcial) un pedido en línea que se cobró con tarjeta al pedir. El monto va en pesos (por ejemplo 120.50) y no puede pasar de lo que queda por devolver. Un pedido pagado con tarjeta en «No, entran solos» sólo se devuelve completo (la vista previa dice el total) y, si todavía no se entregaba, también se cierra como «Devuelto». Dos pasos: sin confirm:true sólo muestra la vista previa, un confirmationToken y expectedLatestRefundId (y expectedClosesAsRefunded cuando también lo cierra); para devolver, repite los mismos datos con confirm:true, ese confirmationToken (vale 10 minutos), ese expectedLatestRefundId y, si vino, ese expectedClosesAsRefunded. Repetir la confirmación con el mismo token no devuelve dos veces; si hubo otra devolución desde la vista previa contesta CARD_REFUND_STALE_VIEW, y si el pedido cambió (por ejemplo, ya se entregó) REFUND_EFFECT_CHANGED: hay que revisarlo y pedir otra vista previa. Si el cobro ya se devolvió por fuera, directo en Stripe, contesta 409 EXTERNAL_REFUND_DETECTED y no devuelve nada (se termina desde Stripe); si en ese momento no se pudo revisar en Stripe, contesta 503 y se puede reintentar en un momento. Con tarjeta, el negocio no recupera la comisión de Stripe del cobro. Pide permiso para reembolsar.',
    {
      venueId: z.string().describe('Venue del pedido (debe estar en tu scope)'),
      orderId: z.string().describe('Id del pedido (orderId de la lista de pedidos en línea)'),
      amount: z.number().positive().finite().multipleOf(0.01).max(9_999_999.99).describe('Monto a devolver en PESOS, por ejemplo 120.50'),
      reason: z
        .enum(['RETURNED_GOODS', 'ACCIDENTAL_CHARGE', 'CANCELLED_ORDER', 'FRAUDULENT_CHARGE', 'OTHER'])
        .describe('Motivo de la devolución'),
      note: z.string().trim().max(200).optional().describe('Nota para la bitácora'),
      confirm: z.boolean().optional().describe('true para devolver de verdad (con el confirmationToken de la vista previa)'),
      confirmationToken: z.string().optional().describe('El confirmationToken que dio la vista previa'),
      expectedLatestRefundId: z
        .string()
        .nullable()
        .optional()
        .describe('Al confirmar: el expectedLatestRefundId que dio la vista previa, tal cual (la última devolución que se vio)'),
      expectedClosesAsRefunded: z
        .boolean()
        .optional()
        .describe(
          'Al confirmar: el expectedClosesAsRefunded que dio la vista previa, si lo dio (también cierra el pedido como «Devuelto»)',
        ),
    },
    async ({ venueId, orderId, amount, reason, note, confirm, confirmationToken, expectedLatestRefundId, expectedClosesAsRefunded }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('payments:refund', venueId)
      requireWriteScopeAlways(scope, 'payments:refund', 'devuelve dinero a la tarjeta del cliente')
      const monto = new Prisma.Decimal(amount).toDecimalPlaces(2)
      const nota = note || null
      const datos = { venueId, orderId, amount: monto.toFixed(2), reason, note: nota }

      if (!confirm) {
        const order = await getInboxOrder({ venueId, orderId })
        if (!order) return text({ ok: false, error: 'Ese pedido no existe en este negocio.' })
        if (order.paymentMode !== 'CARD_ONLINE' || order.card?.status !== 'CAPTURED') {
          return text({ ok: false, error: 'Este pedido no se cobró con tarjeta en línea; no hay nada que devolver a la tarjeta.' })
        }
        const filas = await listCardRefunds(venueId, orderId)
        // hz:866db0a4:D9: lo que el servicio rechazaría al confirmar se dice desde aquí, con cuál hay que cerrar.
        const rebote = filas.find(f => f.status === 'REVERSED')
        if (rebote) {
          return text({
            ok: false,
            code: 'CARD_REFUND_REVERSAL_OPEN',
            refundId: rebote.id,
            error: `El banco regresó un reembolso de $${rebote.amount} de este pedido. Registra primero, con online_order_card_refund_resolve, cómo se le va a devolver al cliente. No se aplicó nada.`,
          })
        }
        // D661 (Task 5): en «Nadie» sólo el total, y si todavía está por entregar también se cierra «Devuelto».
        // D661 (C1): lo que el servicio va a exigir es lo que QUEDA por devolver del cobro (el mismo cálculo, bajo su candado), no lo
        // cobrado: tras otra devolución, la vista previa ya no promete lo que se rechazaría al confirmar.
        const nadie = order.requiresAcceptance === false
        const queda = await porDevolverDeUnPedido(venueId, orderId)
        const cobrado = new Prisma.Decimal(order.card.capturedAmount ?? 0)
        if (monto.gt(queda)) {
          return text({
            ok: false,
            code: 'CARD_REFUND_EXCEEDS_REMAINING',
            remaining: Number(queda.toFixed(2)),
            error: `No se puede devolver $${monto.toFixed(2)}: de este pedido sólo quedan $${queda.toFixed(2)} por devolver. No se aplicó nada.`,
          })
        }
        const total = nadie ? Number(queda.toFixed(2)) : null
        if (total != null && !monto.eq(new Prisma.Decimal(total))) {
          return text({
            ok: false,
            code: 'FULL_REFUND_ONLY',
            total,
            error: `Este pedido se devuelve completo: $${new Prisma.Decimal(total).toFixed(2)}. Pide la vista previa con ese monto; no se aplicó nada.`,
          })
        }
        const efecto = await efectoDeDevolverUnPedido(venueId, orderId)
        const credito = await creditoDeDevolverUnPedido(venueId, orderId)
        const cierra = quedaDevuelto(efecto)
        // Lo visto lo fija el servidor al hacer la vista previa y queda atado a la firma: confirmar no puede renovarlo. El efecto,
        // también: si al confirmar ya no es cierto (se entregó en medio), el servicio contesta 409 bajo el candado.
        const vista = filas[0]?.id ?? null
        const loDemas = [
          // Repetir una parcial la devuelve otra vez: que se vea que ya hubo una (hz:39ee10e9:D4).
          cobrado.gt(queda) && `OJO: de este pedido ya se devolvieron o van en camino $${cobrado.minus(queda).toFixed(2)}.`,
          cierra && `También lo cierra como «Devuelto»${QUE_CIERRA[efecto!] ?? ''}: ya no se entrega ni se prepara.`,
          credito && QUE_PASA_CON_EL_CREDITO[credito],
          'Con tarjeta, el negocio no recupera la comisión de Stripe de este cobro.',
        ]
          .filter(Boolean)
          .join(' ')
        return text({
          ok: false,
          requiresConfirmation: true,
          expectedLatestRefundId: vista,
          ...(cierra ? { expectedClosesAsRefunded: true } : {}),
          preview: {
            pedido: order.orderNumber,
            cliente: order.customerName,
            cobrado: order.card.capturedAmount,
            devolver: Number(monto.toFixed(2)),
            ...(total != null ? { total } : {}),
            motivo: reason,
            nota,
            efecto: `Se devuelven $${monto.toFixed(2)} a la tarjeta del cliente. ${loDemas}`,
          },
          confirmationToken: issueConfirmation(scope, 'online_order_card_refund', {
            ...datos,
            expectedLatestRefundId: vista,
            ...(cierra ? { cierraComoDevuelto: true } : {}),
            efecto,
          }),
          message: `Se devuelven ${formatoPesos(monto)} del pedido ${order.orderNumber}${order.customerName ? ` de ${order.customerName}` : ''} a la tarjeta con que se pagó. ${loDemas} ${BAJA_CON_LA_DEVOLUCION}`,
          mensaje: `Confírmalo con la persona y vuelve a llamar con los mismos datos, confirm:true, el confirmationToken y expectedLatestRefundId${cierra ? ' y expectedClosesAsRefunded' : ''}.`,
        })
      }

      const vista = expectedLatestRefundId ?? null
      const cierra = expectedClosesAsRefunded === true
      const comoTermino = async (r: CardRefundResult) => {
        const dicho = await comoTerminoEnLaTarjeta(venueId, r)
        if (!cierra || r.status !== 'RECORDED') return dicho
        try {
          const pedido = await prisma.onlineOrder.findFirstOrThrow({ where: { venueId, orderId }, select: { refundedAt: true } })
          return `${dicho} ${pedido.refundedAt ? 'El pedido quedó como «Devuelto»: ya no se entrega.' : 'El pedido todavía no queda como «Devuelto»: se cierra solo. Mientras, no lo entregues.'}`
        } catch {
          return dicho // El dinero ya se movió: no poder leer el pedido no lo vuelve un error.
        }
      }
      // La llave sale de la confirmación: repetir ESTA confirmación es la misma devolución; una vista previa nueva, otra.
      const idempotencyKey = `mcp_${createHash('sha256')
        .update(confirmationToken ?? '')
        .digest('hex')
        .slice(0, 40)}`
      // hz:be9ff982:D1: el efecto con su nombre viaja sólo en la firma; se confirma el que se firmó, no el de ahora.
      const efectoFirmado = (aunqueVenza: boolean) =>
        [null, ...EFECTOS_DE_DEVOLUCION].find(e =>
          validConfirmation(
            confirmationToken,
            scope,
            'online_order_card_refund',
            { ...datos, expectedLatestRefundId: vista, ...(cierra ? { cierraComoDevuelto: true } : {}), efecto: e },
            aunqueVenza,
          ),
        )
      const efecto = efectoFirmado(false)
      if (efecto === undefined) {
        // hz:39ee10e9:D6: vencida ya no devuelve ni empuja nada, pero si con ella se pidió una devolución, dice cómo va.
        const pedida = await prisma.onlineOrderCardRefund.findFirst({
          where: { venueId, key: idempotencyKey, charge: { onlineOrder: { orderId } } },
          select: { id: true },
        })
        if (pedida && efectoFirmado(true) !== undefined) {
          const r = await comoVaLaDevolucion(pedida.id, true)
          return text({ ok: r.status !== 'FAILED', ...r, message: await comoTermino(r) })
        }
        return text({
          ok: false,
          error: `La vista previa venció (dura ${CONFIRMATION_TTL / 60} minutos) o estos datos no son los que se vieron (pedido, monto, motivo, nota, expectedLatestRefundId o expectedClosesAsRefunded). Pide una vista previa nueva y confírmala tal cual.`,
        })
      }
      try {
        const r = await refundCardOnlineOrder({
          venueId,
          orderId,
          amount: monto,
          reason,
          staffId: scope.staffId,
          idempotencyKey,
          note: nota,
          expectedLatestRefundId: vista,
          // D661: el MCP sólo devuelve a la tarjeta, y el efecto que se vio se revalida bajo el candado de la orden.
          destino: 'CARD',
          efectoEsperado: { cierraComoDevuelto: cierra, ...(efecto ? { efecto } : {}) },
        })
        // Se escribe también en un replay (Codex r2 #1): si el primer intento murió antes de esta línea, el replay es el único que la
        // deja. Una entrada de más en un replay lleva `replay: true`; la devolución misma la registra una vez su servicio.
        await auditMcpWrite(scope, {
          action: 'ONLINE_ORDER_CARD_REFUND_VIA_MCP',
          entity: 'OnlineOrderCardRefund',
          entityId: r.cardRefundId,
          venueId,
          data: { orderId, amount: monto.toFixed(2), reason, note: nota, status: r.status, replay: r.replay, cierraComoDevuelto: cierra },
        })
        return text({ ok: r.status !== 'FAILED', ...r, message: await comoTermino(r) })
      } catch (err) {
        if (!(err instanceof AppError)) throw err
        return text({
          ok: false,
          error: err.message,
          ...(err.code ? { code: err.code } : {}),
          // Sólo los de este código (el efecto nuevo) son para quien confirma; los de otros errores son internos.
          ...(err.code === 'REFUND_EFFECT_CHANGED' && err.details ? { details: err.details } : {}),
        })
      }
    },
  )

  server.tool(
    'online_order_card_refund_resolve',
    'Devolver por otro medio: cuando una devolución a la tarjeta falló en el banco después de anotarse (estado REVERSED en online_order_card_refunds), registra que el negocio le devuelve ese dinero al cliente en efectivo (sale de la caja abierta) o por transferencia; se registra ANTES de entregarlo. Si el cobro ya tiene una devolución hecha directo en Stripe, por fuera de Avoqado, no registra nada y lo explica (no se paga dos veces). Dos pasos: sin confirm:true sólo muestra la vista previa. En efectivo pide el permiso de devolver en efectivo; por transferencia, el de reembolsar.',
    {
      venueId: z.string().describe('Venue del pedido (debe estar en tu scope)'),
      orderId: z.string().describe('Id del pedido'),
      refundId: z.string().describe('Id de la devolución (de online_order_card_refunds)'),
      method: z.enum(['CASH', 'BANK_TRANSFER']).describe('CASH = efectivo de la caja abierta · BANK_TRANSFER = transferencia'),
      note: z.string().trim().max(200).optional().describe('Nota para la bitácora'),
      confirm: z.boolean().optional().describe('true para registrarlo de verdad'),
    },
    async ({ venueId, orderId, refundId, method, note, confirm }) => {
      guard.venueFilter(venueId)
      // F2: sacar efectivo del cajón por un cobro de tarjeta pide su propio permiso (como el panel y el POS).
      const permiso = method === 'CASH' ? 'payments:refund-to-cash' : 'payments:refund'
      guard.requirePermission(permiso, venueId)
      requireWriteScopeAlways(scope, permiso, 'registra la devolución de dinero al cliente por otro medio')
      const nota = note || null

      if (!confirm) {
        const fila = (await listCardRefunds(venueId, orderId)).find(f => f.id === refundId)
        if (!fila || fila.status !== 'REVERSED' || fila.reversal?.resolvedAt) {
          return text({ ok: false, error: 'Esta devolución no está pendiente de pagarse por otro medio.' })
        }
        // D668: Stripe se revisa en la vista previa, ANTES de que alguien le dé el dinero al cliente (y otra vez al confirmar).
        try {
          if (method === 'CASH') await exigirCajaParaDevolver(venueId)
          await revisarStripeAntesDeOtroMedio({ venueId, orderId, cardRefundId: refundId })
        } catch (err) {
          if (!(err instanceof AppError)) throw err
          return text({ ok: false, error: err.message, ...(err.code ? { code: err.code } : {}) })
        }
        return text({
          ok: false,
          requiresConfirmation: true,
          preview: {
            devolucion: fila.id,
            monto: Number(fila.amount),
            metodo: method,
            nota,
            efecto:
              method === 'CASH'
                ? `Salen $${fila.amount} en efectivo de la caja abierta para devolvérselos al cliente.`
                : `Queda registrado que le transfieres $${fila.amount} al cliente.`,
          },
          mensaje: 'Confírmalo con la persona y vuelve a llamar con confirm:true; que entregue el dinero después de registrarlo.',
        })
      }

      try {
        const r = await resolveReversedCardRefund({ venueId, orderId, cardRefundId: refundId, method, staffId: scope.staffId, note: nota })
        if (!r.replay) {
          await auditMcpWrite(scope, {
            action: 'ONLINE_ORDER_CARD_REFUND_RESOLVED_VIA_MCP',
            entity: 'OnlineOrderCardRefund',
            entityId: refundId,
            venueId,
            data: { orderId, method, note: nota },
          })
        }
        return text({
          ok: true,
          ...r,
          ...(r.replay
            ? { message: 'Ya estaba registrado cómo se le devuelve. Revisen si ya se le entregó el dinero: no se lo den otra vez.' }
            : {}),
        })
      } catch (err) {
        if (!(err instanceof AppError)) throw err
        return text({ ok: false, error: err.message, ...(err.code ? { code: err.code } : {}) })
      }
    },
  )
}
