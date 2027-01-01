import { fraseDelCandado } from '@/mcp/planGate'
import { OrderTableTopologyChanged } from '@/services/shared/tableOrderLock'
// src/services/mobile/sync.mobile.service.ts

/**
 * Offline-first Fase 1, Corte D — el REDUCER autoritativo de intents.
 * Spec: Avoqado workspace docs/plans/offline-first-pos-fase1.md
 *
 * Los POS (iOS/Android/desktop) escriben cada mutación como intent append-only
 * en su outbox local y la reproducen aquí al reconectar: FIFO por dispositivo,
 * viejo→nuevo, un batch por request. Garantías:
 *
 * 1. IDEMPOTENCIA — [venueId, idempotencyKey] único: un intent ya procesado
 *    devuelve el MISMO ack guardado sin re-aplicar efectos (patrón Stripe).
 * 2. DETERMINISMO — el server nunca responde "no sé": cada intent termina
 *    ACKED o REJECTED con errorCode estructurado; el batch NUNCA truena a
 *    medias (cada intent se resuelve independiente, en orden).
 * 3. IDENTIDAD LOCAL — el dispositivo genera UUIDs (localRef); OPEN_TABLE los
 *    mapea a ids de server y los intents posteriores los resuelven vía el
 *    mapa del batch o PosSyncIntent.localRef (replay en requests separados).
 * 4. MISMAS REGLAS QUE ONLINE — feature gating (TABLE_SERVICE) y propiedad de
 *    mesa (enforceTableOwnership + tables:manage-all) se evalúan por intent:
 *    sincronizar no es una puerta trasera.
 *
 * Delegación: cada tipo reutiliza el MISMO servicio que la ruta online (los
 * broadcasts Socket.IO TABLE_STATUS_CHANGE salen de ahí — todos los clientes
 * del venue ven el estado reconciliado sin código extra aquí).
 */

import { cajaDelCobroDelPayload, marcarCobroDeLaPeticion } from '../shared/cajaDelCobro'
import prisma from '../../utils/prismaClient'
import { Prisma } from '@prisma/client'
import logger from '../../config/logger'
import AppError, { ConflictError } from '../../errors/AppError'
import { createHash } from 'crypto'
import { esErrorTransitorio } from '../shared/erroresTransitorios'
import { ORDER_LOCK_WAIT_BUDGET } from '../shared/paymentShiftClaim'
import { withDeadlockRetry } from '../../utils/serializableRetry'
import { cuentaDeLoQueYaPaso } from '../shared/cuentaUnida'
import { hayDineroQueSeGuarda } from '../shared/orderBalance'
import {
  esAjusteConForma,
  esModoDeRedondeo,
  importesEnterosConAjuste,
  MENSAJE_IMPORTES_CON_FRACCION,
  type CashRoundingModeTS,
} from '../shared/redondeoDeEfectivo'
import { calificacionDelCobro } from '../shared/calificacionDelCobro'
import { MAX_TERMINAL_PAYMENT_CENTS } from '../shared/inputCaps'
import { esCobroCompletadoDeLaOrden } from '../shared/cuentaCancelada'
import { ESTADOS_FUERA_DE_LA_MESA } from '../shared/cuentaEnLaMesa'
import { hasFeatureAccess } from '../../middlewares/checkFeatureAccess.middleware'
import {
  DEFAULT_OWNERSHIP_OVERRIDES,
  PAYMENT_OWNERSHIP_OVERRIDES,
  isTableOwnershipEnforced,
  staffCanManageAllTables,
} from '../../middlewares/checkTableOwnership.middleware'
import * as tableService from '../tpv/table.tpv.service'
import { comensalesDe, nombreDeCuentaDe } from '../tpv/fichas.service'
import { esperadoDeAnular, exigirQueNombreAlOrigen, formaDeEsperadoDeUnir } from '../shared/lugarEsperado'
import { leerDeshacerSeparacion, permisoDeUnir } from './separarCuenta/unirPartes'
import { desenlaceDeLaLlave, leerLlaveDeSeparar, PRODUCTOS_PEDIDOS } from './separarCuenta/desenlaceDeLaLlave'
import { enteroQueVio } from './separarCuenta/juntarLoQueNoVio'
import { TOPE_DE_FILAS_AL_SEPARAR } from './separarCuenta/separacionCuadra'
import {
  ackDeSeparar,
  dondeEstanJuntos,
  itemsSinResolver,
  leerReferencias,
  llaveConOtrosProductos,
  llaveDeLaCola,
  renglonesDelNegocio,
  respuestaGuardada,
  resultadoDeSeparar,
  separacionYaHecha,
  tomarLlaveDeSeparar,
  type CerrarRechazo,
} from './separarCuenta/separarEnLaCola'
import type { OperationReply } from './http-operation.mobile.service'
import { autorizadoACobrarAjena } from './cobrarMesaAjena'
import { gastarPinDeLaColaEnTx, pinDeLaCola, type PinDeLaCola } from './pinDeLaCola'
import * as orderTpvService from '../tpv/order.tpv.service'
import * as orderMobileService from './order.mobile.service'
import { logAction } from '../dashboard/activity-log.service'
import { writeLegacyActivityAuditTx } from '../activityAudit.service'
import { markKitchenTicket } from '../kds/kitchenTicketAuthoring.service'
import { FOLIO_VALIDO } from '../kds/kitchenTicketPlanning'
import {
  applyKitchenPreparation,
  preparationActionSchema,
  preparationCommandSchema,
  TEXTO_COMANDA_VENCIDA,
} from '../kds/kitchenPreparation.service'
import { preparationPermissions } from '../kds/kitchenPreparation'
import { motivoDelDescuento } from '../shared/motivoDelDescuento'
import { DESCUENTO_SIN_PENDIENTE, DESCUENTO_YA_APLICADO } from '../shared/llaveDelDescuentoDeMesa'
import { descuentoManualDeMesaSchema } from '../../schemas/mobile/manualOrderDiscount.mobile.schema'
import { TIPO_CIERRE_DE_LLAVE } from '../giftCards/giftCardPayKey'
import { horaDelToque, horaRealDelAparato, llegadaDeLaPeticion } from '../shared/horaRealDelAparato'
import { cambiosDeOrdenExistente, horaDeLaVenta, renglonesPorLlave } from './precioQueVioElCliente'
import { esLlaveDeRonda, llavesDeLaRonda, rondaDeLaLlave, rondaSegura } from './llaveDeRonda'
import { CUENTA_YA_EN_ESA_MESA, CUENTA_YA_POR_PUESTO } from './yaEstabaHecho'
import {
  CARGO_CON_ABONO_REPETIDO,
  CORTESIA_CON_ABONO_REPETIDA,
  CUENTA_CON_ABONO,
  CUENTA_CON_ABONO_REPETIDO,
} from '../shared/cuentaConAbono'
import { CAMBIO_DE_CLIENTA_CON_ABONO, TEXTO_CAMBIO_DE_CLIENTA_CON_ABONO } from '../shared/descuentoDelCliente.service'
import { idVigente } from '@/services/customer/fichaVigente'
import { MENSAJE_PAGADO_CON_PAQUETE, ONLINE_ORDER_PAID_WITH_PACK } from '../online-ordering/card/guards'

// ─── Contrato (espejo EXACTO por nombre en iOS/Android) ─────────────────────

export type SyncIntentType =
  | 'OPEN_TABLE'
  | 'ADD_ITEMS'
  | 'PAY_CASH'
  | 'APPLY_DISCOUNT'
  | 'APPLY_SERVICE_CHARGE'
  | 'COMP_ORDER'
  | 'UPDATE_DETAILS'
  | 'CANCEL_ORDER'
  | 'MOVE_ORDER'
  | 'ASSIGN_ORDER'
  | 'CLEAR_TABLE'
  | 'SPLIT_ORDER'
  | 'SPLIT_BY_SEAT'
  | 'MERGE_ORDERS'
  | 'KDS_TICKET_MARK'
  | 'KDS_ITEM_PROGRESS'

export interface SyncIntentInput {
  /** UUID del intent generado en el dispositivo (= idempotencyKey). */
  id: string
  /** Secuencia monotónica por dispositivo (orden de replay). */
  seq?: number
  type: SyncIntentType
  /** Payload específico del tipo — ver reducers abajo. */
  payload: Record<string, unknown>
  /** Actor que originó el intent. Clientes anteriores pueden omitirlo. */
  staffId?: string
  /** Epoch ms del reloj local al crear el intent (informativo, NUNCA ordena). */
  createdAtLocal?: number
  /** Cuánto llevaba guardada en el aparato al mandarla, medido con su propio reloj. Sólo la manda la TPV al abrir una cuenta. */
  edadMs?: number
  /** TPV: quién hizo la operación, firmado por este SERVIDOR (`firmarAutorTpv`). La resuelve el controller. */
  firmaDeAutor?: unknown
}

/** De quién es una operación de la cola: su permiso y su autor. */
export interface ActorDelIntent {
  staffId: string
  authorizeIntent: (intent: SyncIntentInput, requiredPermission: string) => boolean
  /** La entregó la sesión de otra persona: quién la hizo y si quedó a su nombre. Al aplicarse deja UNA nota en la bitácora. */
  entregadaPorOtra?: { hizoId: string; quedoASuNombre: boolean }
}

export interface SyncIntentAck {
  id: string
  /**
   * ACKED = aplicado (terminal). REJECTED = rechazo de NEGOCIO permanente
   * (terminal — el cliente lo manda a cuarentena). RETRY = condición
   * TRANSITORIA (conflicto de versión, feature-access momentáneo, error de
   * infraestructura): el cliente DEJA el intent en PENDING y reintenta — NO se
   * pierde. Esto arregla el P1 "rechazo transitorio = pérdida permanente".
   */
  status: 'ACKED' | 'REJECTED' | 'RETRY'
  /** Código estructurado cuando REJECTED/RETRY (p.ej. TABLE_OWNED_BY_OTHER, VERSION_CONFLICT). */
  errorCode?: string
  /** Mensaje humano en español para mostrar tal cual. */
  message?: string
  /** Resultado del efecto (ids de server, versión) cuando ACKED. */
  result?: Record<string, unknown>
  /**
   * Datos estructurados del rechazo, cuando el error de dominio los trae (aditivo; auditoría Fable 11-sep, P3-4).
   * P. ej. `ORDER_CANCEL_BLOCKED_BY_TERMINAL_CHARGE` lleva `{ requestId }` del cobro de terminal que bloquea: sin él,
   * la cola ponía el intent en cuarentena sin decir qué cobro había que esperar.
   */
  details?: unknown
}

/**
 * Una reserva PROCESSING evita que dos replays concurrentes ejecuten el mismo
 * efecto antes de que exista el ACK. Si el proceso muere después del efecto,
 * no se vuelve a ejecutar a ciegas: tras este plazo pasa a conciliación.
 */
const PROCESSING_TIMEOUT_MS = 5 * 60 * 1000

// ─── Huella transaccional y retoma (plan docs/superpowers/plans/2026-10-13-sync-retoma-por-llave.md) ──────────────
// Medido en el piloto de 32,000 ventas con dos SIGKILL: la reserva PROCESSING de un proceso muerto terminaba en
// OUTCOME_UNKNOWN aunque el efecto fuera comprobable, y la cuenta abierta absorbía las ventas siguientes de la mesa.
// La reserva lleva una MARCA desde que nace y el efecto deja su HUELLA dentro de su propia transacción: con huella el
// efecto ocurrió; sin huella no ocurrió y ya no puede ocurrir (el ejecutor que perdió su turno revierte).

const PROTOCOLO_HUELLA = 'huella-v1'
/** Tipos con huella transaccional (su efecto principal y la huella commitean juntos). */
// hz:6d7988af:D4 (y hz:b7db38c8:D1, unir cuentas): el cargo por servicio no deja huella: su recibo `http:v1:<id>` ya decide. Retomarlo vuelve a preguntarle al recibo,
// que contesta lo de la primera vez sin escribir (una reserva abierta tras un reinicio ya no termina en «necesita revisión»).
const RETOMABLES: ReadonlySet<string> = new Set([
  'OPEN_TABLE',
  'ADD_ITEMS',
  'PAY_CASH',
  'CANCEL_ORDER',
  'APPLY_SERVICE_CHARGE',
  'MERGE_ORDERS',
])
/** Con la huella, la retoma decide por evidencia y no por el reloj: 60 s sólo evita competir con un ejecutor sano. */
const RETOMA_MS = 60 * 1000

export interface MarcaDeReserva {
  protocolo: typeof PROTOCOLO_HUELLA
  /**
   * Hoy siempre `true`. Una reserva nacida antes de hz:5bda0b30:D3 (11-nov-2026) con una ronda con promoción trae `false`: esa ronda
   * commiteaba en varias transacciones y no se retoma (queda como antes, `OUTCOME_UNKNOWN`).
   */
  retomable: boolean
  huella?: Record<string, unknown>
}

/** Lo que un reducer recibe para dejar su huella DENTRO de la transacción de su efecto. */
export type DejarHuella = (tx: Prisma.TransactionClient, huella: Record<string, unknown>) => Promise<void>

/** El ejecutor perdió su turno (otro request retomó la reserva): su transacción se revierte y nada suyo commitea. */
export class ReservaPerdida extends Error {
  readonly errorCode = 'RESERVA_PERDIDA'
  constructor(intentId: string) {
    super(`La reserva del intent ${intentId} la retomó otro request`)
  }
}

/**
 * hz:a3cf9914:D23: el descuento del catálogo con la lista de lo que veía la caja (`baseItemIds`) lleva recibo por toque, como el cargo por
 * servicio: se retoma tras un reinicio y revisa la mesa dentro de su recibo. El manual tiene su propia llave; sin lista, como siempre.
 */
const llevaReciboPorToque = (intent: SyncIntentInput): boolean =>
  // hz:552def0b:D1: la cortesía de toda la cuenta, siempre.
  intent.type === 'COMP_ORDER' ||
  (intent.type === 'APPLY_DISCOUNT' && intent.payload?.manual === undefined && Array.isArray(intent.payload?.baseItemIds))

function marcaInicial(intent: SyncIntentInput): MarcaDeReserva | null {
  // hz:cf2c4372:D4: separar la cuenta sólo se retoma con su llave (la cuenta nueva que nombró el aparato); sin ella, como siempre.
  if (!RETOMABLES.has(intent.type) && !llaveDeLaCola(intent) && !llevaReciboPorToque(intent)) return null
  return { protocolo: PROTOCOLO_HUELLA, retomable: true }
}

function leerMarca(resultJson: unknown): MarcaDeReserva | null {
  const valor = resultJson as Partial<MarcaDeReserva> | null
  return valor && typeof valor === 'object' && valor.protocolo === PROTOCOLO_HUELLA ? (valor as MarcaDeReserva) : null
}

/** Filtro de igualdad exacta sobre la columna Json: SQL NULL se compara con `DbNull`, nunca con `null` ambiguo. */
function filtroJson(valor: unknown): Prisma.JsonNullableFilter<'PosSyncIntent'> {
  return valor === null || valor === undefined ? { equals: Prisma.DbNull } : { equals: valor as Prisma.InputJsonValue }
}

/** Exportada para la prueba de integración del ejecutor lento; en producción sólo la usa processIntents. */
export function dejarHuellaCon(venueId: string, intentId: string, reclamo: Date, marca: MarcaDeReserva): DejarHuella {
  return async (tx, huella) => {
    const { count } = await tx.posSyncIntent.updateMany({
      where: { venueId, idempotencyKey: intentId, status: 'PROCESSING', createdAt: reclamo },
      data: { resultJson: { ...marca, huella } as Prisma.InputJsonValue },
    })
    if (count !== 1) throw new ReservaPerdida(intentId)
  }
}

/**
 * Cierra la reserva con el rechazo de su separación DENTRO de su transacción (`conRechazoEnSuReserva`), si sigue siendo su turno.
 * Exportada para su prueba de integración; en producción sólo la usa processIntents.
 */
export function cerrarRechazoCon(venueId: string, intentId: string, reclamo: Date, itemRefs?: unknown): CerrarRechazo {
  return async (tx, error) => {
    const ack = ackDelRechazo(intentId, error)
    const { count } = await tx.posSyncIntent.updateMany({
      where: { venueId, idempotencyKey: intentId, status: 'PROCESSING', createdAt: reclamo },
      data: { status: ack.status, errorCode: ack.errorCode ?? null, resultJson: resultadoGuardado(ack, itemRefs) },
    })
    if (count !== 1) throw new ReservaPerdida(intentId)
  }
}

/** La base no contestó antes de aplicar nada: se reintenta. */
const sinPoderReservar = (intentId: string, error: any): SyncIntentAck => ({
  id: intentId,
  status: 'RETRY',
  errorCode: error?.code ?? 'INTENT_RESERVATION_FAILED',
  message: 'No se pudo reservar la operación de forma segura. Reintenta.',
})

/**
 * Permisos 4e-5 (hz:1c2e2347:D7): la base falló al buscar el PIN de un cobro. Ese efectivo ya está en la caja: cualquier falla de esa
 * búsqueda sale RETRY, también una sin código conocido, antes de cobrar o con la cuenta ya bloqueada (cruza `payCashOrder`).
 */
class SinPoderBuscarElPin extends Error {
  constructor(readonly causa: unknown) {
    super('No se pudo buscar el PIN del cobro')
  }
}

const enCurso = (intentId: string): SyncIntentAck => ({
  id: intentId,
  status: 'RETRY',
  errorCode: 'INTENT_IN_PROGRESS',
  message: 'La operación sigue procesándose. Reintenta en unos segundos.',
})

/** Relee la reserva y contesta lo que diga, sin escribir. Para quien perdió su turno o su cierre. */
async function contestarVigente(venueId: string, intentId: string): Promise<SyncIntentAck> {
  const vigente = await prisma.posSyncIntent.findUnique({ where: { venueId_idempotencyKey: { venueId, idempotencyKey: intentId } } })
  if (!vigente || vigente.status === 'PROCESSING') return enCurso(intentId)
  return ackDeFilaCerrada(vigente, intentId)
}

/** Marca interna en `PosSyncIntent`: desde cuándo espera un avance de cocina. No es una operación del aparato (sin `seq`). */
const TIPO_ESPERA_DE_COCINA = 'KDS_WAIT_V1'
const ESPERA_MAXIMA_DE_COCINA_MS = 7 * 24 * 60 * 60 * 1000
/** Lo que un avance puede esperar: que llegue su comanda, o el avance anterior del mismo producto. */
const ESPERAS_DE_COCINA: ReadonlySet<string> = new Set(['PREPARATION_DEPENDENCY_PENDING', 'PREPARATION_REVISION_PENDING'])
const llaveDeEspera = (intentId: string) => `espera:${createHash('sha256').update(intentId).digest('hex').slice(0, 40)}`

/** Desde cuándo espera aquí este avance; `null` si nunca ha esperado. */
async function esperaDesde(venueId: string, intentId: string): Promise<Date | null> {
  const fila = await prisma.posSyncIntent.findUnique({
    where: { venueId_idempotencyKey: { venueId, idempotencyKey: llaveDeEspera(intentId) } },
    select: { createdAt: true },
  })
  return fila?.createdAt ?? null
}

/**
 * hz:f9598584:D1 (auditorías r3 y r4): un avance de cocina que espera su comanda, o el avance anterior de su producto, espera SOLO. Antes
 * detenía a todos los de atrás, de cualquier mesa, y por eso había que adivinar cuándo rendirse. No hace falta el orden entre productos: el
 * del mismo producto lo cuida su revisión (`expectedRevision`), así que el siguiente también espera.
 *
 * La espera se anota porque los de atrás ya pasaron con una `seq` mayor: al volver, la nota prueba que no es una secuencia repetida. Si no
 * se pudo anotar, el carril se detiene como siempre. El tope (7 días, contados aquí y no con el reloj del aparato) sólo limpia lo que ya no
 * va a llegar.
 */
async function anotarEspera(venueId: string, deviceId: string, intentId: string): Promise<'ANOTADA' | 'VENCIDA' | 'SIN_ANOTAR'> {
  try {
    const desde = await esperaDesde(venueId, intentId)
    if (desde) return Date.now() - desde.getTime() > ESPERA_MAXIMA_DE_COCINA_MS ? 'VENCIDA' : 'ANOTADA'
    await prisma.posSyncIntent.createMany({
      data: [
        { venueId, deviceId, type: TIPO_ESPERA_DE_COCINA, idempotencyKey: llaveDeEspera(intentId), status: 'ACKED', createdAt: new Date() },
      ],
      skipDuplicates: true,
    })
    return 'ANOTADA'
  } catch (error) {
    logger.warn(`⚠️ [POS SYNC] No se pudo anotar la espera de ${intentId}: detiene su carril`, error)
    return 'SIN_ANOTAR'
  }
}

/**
 * ¿`posterior` se tocó contando con `anterior` (mismo producto, revisión mayor)? Rechazado el anterior, la revisión que espera el posterior
 * no va a llegar por este aparato: se rechaza con él. Dejarlo esperando descomponía el tablero de esa pantalla (auditoría r5 #3). Salvo que
 * el rechazo diga que la fila ya iba más adelante: otro aparato hizo ese paso y lo que falta viene de otro lado; espera (r6 #1).
 */
function dependeDe(posterior: SyncIntentInput, anterior: SyncIntentInput, rechazo: SyncIntentAck): boolean {
  if (anterior.type !== 'KDS_ITEM_PROGRESS') return false
  const renglones = (i: SyncIntentInput): any[] => (Array.isArray(i.payload?.items) ? (i.payload.items as any[]) : [])
  const mismo = (a: any, b: any) =>
    a.id && b.id ? a.id === b.id : !!a.externalId && a.externalId === b.externalId && a.sourceKey === b.sourceKey
  const vaEn = (rechazo.details as { preparationRevision?: number } | undefined)?.preparationRevision ?? 0
  return renglones(posterior).some(p =>
    renglones(anterior).some(a => mismo(p, a) && a.expectedRevision < p.expectedRevision && a.expectedRevision >= vaEn),
  )
}

const TEXTO_AVANCE_VENCIDO = 'Esta marca de cocina esperó su pedido más de una semana y ya no se aplicó. Revisa el producto con cocina.'

/**
 * Lo mismo, para quien traía su propio desenlace y no pudo cerrar: ya no es su turno (otro la retomó) o un servicio la cerró en su
 * transacción. Manda la fila; si es su mismo rechazo, se contesta el suyo, que sí trae su texto (la fila sólo guarda el código).
 */
async function contestarLoQueQuedo(venueId: string, ack: SyncIntentAck): Promise<SyncIntentAck> {
  const vigente = await contestarVigente(venueId, ack.id)
  const esElNuestro = ack.status === 'REJECTED' && vigente.status === 'REJECTED' && vigente.errorCode === ack.errorCode
  return esElNuestro ? ack : vigente
}

/**
 * D20: la tabla no guarda el texto de un rechazo (sólo su código), y el rechazo repetido llegaba sin `message`: la TPV y el POS lo
 * mostraban como «El cobro fue rechazado» sin decir por qué. Se repite con un texto fijo por código: el mismo de la primera vez
 * cuando aquel era fijo, y uno genérico para los de dominio (su texto original no se guardó).
 */
function textoDelRechazoRepetido(errorCode: string | null | undefined, tipo: string | null | undefined): string {
  switch (errorCode) {
    case 'ACTOR_MISMATCH':
      return 'La operación pertenece a otra sesión. Requiere revisión del gerente.'
    case 'PERMISSION_DENIED':
      return `No tienes permiso para reproducir ${tipo ?? 'esta operación'}.`
    case 'OUTCOME_UNKNOWN':
      return 'No se pudo confirmar si la operación terminó. Revisa la cuenta antes de repetirla.'
    case 'UNKNOWN_INTENT_TYPE':
      return `Tipo de intent desconocido: ${tipo ?? ''}`.trimEnd()
    case 'PREPARATION_ROUND_REJECTED':
      return 'El pedido de este producto no entró a la cuenta: ya no se prepara. Avisa a cocina.'
    case 'PREPARATION_TICKET_TOO_OLD':
      return TEXTO_COMANDA_VENCIDA
    case 'PREPARATION_DEPENDENCY_EXPIRED':
      return TEXTO_AVANCE_VENCIDO
    case 'ORDER_MOVED':
      return 'Esa cuenta cambió de lugar; vuelve a elegirla.'
    // D1 (Codex r3 #7, r8 #1): el texto original no se guardó y hay dos (abono vivo, o pago ya devuelto que sigue aplicado): uno que
    // vale para los dos.
    case CUENTA_CON_ABONO:
      // D3: la cortesía de toda la cuenta (COMP_ORDER) también llega aquí; su texto no habla de descuentos.
      // Codex r2 #5: un cargo por servicio tampoco es un descuento.
      if (tipo === 'COMP_ORDER') return CORTESIA_CON_ABONO_REPETIDA
      return tipo === 'APPLY_SERVICE_CHARGE' ? CARGO_CON_ABONO_REPETIDO : CUENTA_CON_ABONO_REPETIDO
    // hz:1b1ff063:D1 (Codex r2 #1): su texto es fijo, el mismo de la primera vez.
    case CAMBIO_DE_CLIENTA_CON_ABONO:
      return TEXTO_CAMBIO_DE_CLIENTA_CON_ABONO
    // hz:a5bfc2b4:D1: también es fijo.
    case ONLINE_ORDER_PAID_WITH_PACK:
      return MENSAJE_PAGADO_CON_PAQUETE
    // D1 (Codex r4 #5): la primera vez dijo que esperara al cobro de la terminal; al repetirse, lo mismo en llano.
    case 'ORDER_CANCEL_BLOCKED_BY_TERMINAL_CHARGE':
      return 'Había un cobro con tarjeta en curso en la terminal para esa cuenta. Revisa la cuenta antes de repetirlo.'
    default:
      return 'El servidor ya había rechazado esta operación. Revisa la cuenta antes de repetirla.'
  }
}

/** El acuse de una reserva ya cerrada, tal cual se guardó; el rechazo, con su texto (D20). Aditivo: `status`/`errorCode` no cambian. */
function ackDeFilaCerrada(
  fila: { status: string; errorCode: string | null; resultJson: unknown; type?: string | null },
  intentId: string,
): SyncIntentAck {
  const status = fila.status as 'ACKED' | 'REJECTED'
  const {
    [DETALLES_DEL_RECHAZO]: details,
    [PRODUCTOS_PEDIDOS]: pedidos,
    ...result
  } = (fila.resultJson as Record<string, unknown> | null) ?? {}
  const soloLoInterno = (details !== undefined || pedidos !== undefined) && Object.keys(result).length === 0
  return {
    id: intentId,
    status,
    errorCode: fila.errorCode ?? undefined,
    ...(status === 'REJECTED' ? { message: textoDelRechazoRepetido(fila.errorCode, fila.type) } : {}),
    result: fila.resultJson == null || soloLoInterno ? undefined : result,
    // Ola 5 (r9 #5): el rechazo repetido trae los mismos `details` (p. ej. los `orderIds` de ORDER_MOVED).
    ...(status === 'REJECTED' && details !== undefined ? { details } : {}),
  }
}

/** Dónde guarda la fila de un rechazo sus `details` (la tabla no tiene columna; `resultJson` se devuelve sin ella). */
const DETALLES_DEL_RECHAZO = '__detallesDelRechazo'

/**
 * Lo que se guarda en `resultJson` al cerrar la reserva: el `result`, y en un rechazo también sus `details` y, si es de una separación con
 * llave, los productos que pedía (`itemRefs`, S13).
 */
function resultadoGuardado(ack: SyncIntentAck, itemRefs?: unknown): Prisma.InputJsonValue | typeof Prisma.DbNull {
  const pedidos = Array.isArray(itemRefs) && itemRefs.length < TOPE_DE_FILAS_AL_SEPARAR ? itemRefs : undefined
  if (ack.status === 'REJECTED' && (ack.details !== undefined || pedidos)) {
    const interno = { [DETALLES_DEL_RECHAZO]: ack.details, [PRODUCTOS_PEDIDOS]: pedidos }
    return { ...(ack.result ?? {}), ...interno } as Prisma.InputJsonValue
  }
  return ack.result ? (ack.result as Prisma.InputJsonValue) : Prisma.DbNull
}

const KNOWN_TYPES: SyncIntentType[] = [
  'OPEN_TABLE',
  'ADD_ITEMS',
  'PAY_CASH',
  'APPLY_DISCOUNT',
  'APPLY_SERVICE_CHARGE',
  'COMP_ORDER',
  'UPDATE_DETAILS',
  'CANCEL_ORDER',
  'MOVE_ORDER',
  'ASSIGN_ORDER',
  'CLEAR_TABLE',
  'SPLIT_ORDER',
  'SPLIT_BY_SEAT',
  'MERGE_ORDERS',
  'KDS_TICKET_MARK',
  'KDS_ITEM_PROGRESS',
]

/**
 * Espejo de los permisos de las rutas online equivalentes. El endpoint de
 * replay acepta varios tipos en un mismo batch, por lo que un único
 * `checkPermission('orders:create')` no puede autorizarlo correctamente.
 */
export function requiredPermissionForIntent(type: string): string | null {
  switch (type) {
    // Abrir y liberar mesa son actos de SALA, no de comanda: sus rutas online migraron
    // a `tables:update` (auditoría de permisos de piso, "Forma B"). Meter líneas a una
    // cuenta SÍ es comanda y se queda en `orders:create`. Desalinear estos dos mapas
    // convierte apagar el WiFi en la puerta de atrás.
    case 'OPEN_TABLE':
    case 'CLEAR_TABLE':
      return 'tables:update'
    case 'ADD_ITEMS':
      return 'orders:create'
    case 'PAY_CASH':
      return 'payments:create'
    // Espejo de la ruta online: deshacer una venta SIN cobrar es del mostrador; el
    // servicio rechaza cualquier orden con pagos, así que el permiso acotado no alcanza
    // a anular un cheque ya cobrado ni por la vía offline.
    case 'CANCEL_ORDER':
      return 'orders:cancel-unpaid'
    // Cortesía y descuento tienen permiso PROPIO (/orders/:id/comp → orders:comp,
    // /orders/:id/discount* → discounts:apply). Con un genérico 'orders:update', un
    // WAITER/CASHIER reproduciría offline lo que tiene prohibido — el replay no es
    // puerta trasera.
    //
    // Las cinco puertas de la cortesía piden lo mismo (desde el 25-oct; antes las dos de
    // `/mobile` pedían `orders:update` y eran de mesero — decisión del founder «A», 21-oct):
    //
    //   POST /tpv/venues/:id/orders/:orderId/comp              → orders:comp
    //   POST /mobile/venues/:id/orders/:orderId/comp           → orders:comp
    //   POST /mobile/.../orders/:orderId/items/:itemId/comp    → orders:comp
    //   intent COMP_ORDER  (offline)                           → orders:comp
    //   intent ADD_ITEMS con isCortesia (offline)              → orders:comp
    //
    // De fábrica lo trae MANAGER+; el dueño se lo da a otro rol con `tpv-orders:comp`.
    // Fijado en `tests/unit/routes/mobile.cortesia.permiso.routes.test.ts`.
    case 'COMP_ORDER':
      return 'orders:comp'
    case 'APPLY_DISCOUNT':
      return 'discounts:apply'
    // Mover la cuenta a otra mesa es reubicar gente en el salón: mismo permiso de sala
    // que su ruta online. ASIGNAR MESERO se queda en `orders:update` a propósito (el
    // selector de mesero está gateado con ese permiso; ver mesas.permisos-de-mesa.routes.test.ts).
    case 'MOVE_ORDER':
      return 'tables:update'
    case 'APPLY_SERVICE_CHARGE':
    case 'UPDATE_DETAILS':
    case 'ASSIGN_ORDER':
    case 'SPLIT_ORDER':
    case 'SPLIT_BY_SEAT':
      return 'orders:update'
    // 🔴 Fusionar cuentas tiene permiso PROPIO — el mismo que exige la ruta
    // online. Con el genérico `orders:update` bastaba apagar el WiFi para
    // saltarse el candado: el toque se encolaba y el reducer lo aplicaba al
    // reconectar sin PIN de gerente y sin dejar fila en la bitácora.
    case 'MERGE_ORDERS':
      return 'orders:merge'
    // Etapa 3 del KDS: marcar LISTO es un acto de cocina sobre una comanda — mismo permiso que el bump y el status en
    // línea (`/kds/orders/:id/bump`, `orders:update`). El rol KITCHEN lo trae. «Salió en papel» no: `requiredPermissionsForIntent`.
    case 'KDS_TICKET_MARK':
    case 'KDS_ITEM_PROGRESS':
      return 'orders:update'
    default:
      return null
  }
}

/**
 * TODOS los permisos que exige un intent — los de su tipo MÁS los que dependen
 * de lo que trae el payload.
 *
 * 🔴 El caso que tapa: la cortesía tiene permiso propio online (`orders:comp`)
 * y `COMP_ORDER` ya lo pedía, pero la MISMA cortesía viaja dentro de un
 * `ADD_ITEMS` (`isCortesia: true` deja la línea en total 0) y ese intent sólo
 * pedía `orders:create`, que tiene cualquier mesero. La puerta estaba cerrada
 * y la ventana abierta.
 *
 * Se agrega el permiso, NO se prohíbe el campo: mandar una línea ya de
 * cortesía sin red es un flujo legítimo, y quitarlo dejaría al local sin poder
 * comp-ear durante un apagón.
 */
/**
 * D17 (founder, 20-nov-2026): «Liberar» DESDE LA COCINA — el RELEASE que la tablet marcó como de su pantalla (`origen: 'COCINA'`)
 * o el de quien no trae `orders:create` (el rol de cocina) — sólo pide `orders:update`, y el interruptor «La cocina puede liberar
 * tiempos desde su pantalla» se revisa DENTRO de la operación (`applyKitchenPreparation`, con la fila de ajustes bloqueada; apagado ⇒
 * `KITCHEN_RELEASE_DISABLED`). Aquí no se lee la base (Codex r5 #7: una lectura fallida antes de la reserva dejaba la acción en
 * revisión). Lo demás pide lo de siempre.
 */
export function permisosParaReproducir(
  intent: SyncIntentInput,
  authorize: (intent: SyncIntentInput, requiredPermission: string) => boolean,
): string[] {
  return liberacionDesdeLaCocina(intent, authorize) ? ['orders:update'] : requiredPermissionsForIntent(intent)
}

export function liberacionDesdeLaCocina(
  intent: SyncIntentInput,
  authorize: ((intent: SyncIntentInput, requiredPermission: string) => boolean) | undefined,
): boolean {
  if (intent.type !== 'KDS_ITEM_PROGRESS' || intent.payload?.action !== 'RELEASE') return false
  // Codex r5 #4: un gerente que libera desde la pantalla de cocina también pasa por el interruptor.
  return intent.payload?.origen === 'COCINA' || (authorize !== undefined && !authorize(intent, 'orders:create'))
}

export function requiredPermissionsForIntent(intent: SyncIntentInput): string[] {
  const base = requiredPermissionForIntent(intent.type)
  const permissions = base ? [base] : []
  if (intent.type === 'KDS_ITEM_PROGRESS') {
    const action = preparationActionSchema.safeParse(intent.payload?.action)
    return action.success ? preparationPermissions(action.data) : permissions
  }
  if (intent.type === 'MERGE_ORDERS') return [permisoDeUnir(intent.payload?.deshacerSeparacion)]
  // hz:2eb4740a:D9: «salió en papel» lo reporta la CAJA sola al imprimir, no lo decide una persona: lo mismo que `kitchen-pending` y
  // `printers/:id/observed`. Con `orders:update`, cada ronda de quien no cambia cuentas quedaba en revisión y la cocina la veía dos veces.
  // Con sólo `orders:read` queda como nota (`RETIRAN_DE_COCINA`): leer no le quita trabajo a la cocina.
  if (intent.type === 'KDS_TICKET_MARK' && intent.payload?.action === 'FALLBACK_PRINTED') return ['orders:read']

  if (intent.type === 'ADD_ITEMS') {
    const items = Array.isArray(intent.payload?.items) ? (intent.payload.items as any[]) : []
    if (items.some(item => item?.isCortesia === true)) {
      permissions.push('orders:comp')
    }

    // Aplicar una promoción regala mercancía: mismo permiso que aplicar un
    // descuento online (decisión del founder 2026-08-15 — se reusa
    // `discounts:apply`, no se crea uno nuevo, espejando el gate de
    // APPLY_DISCOUNT). A diferencia de `orders:comp` (que ningún rol trae de
    // fábrica), WAITER y CASHIER YA traen `discounts:apply` por default
    // (permissions.ts:652,695) — con roles de fábrica este guard no le quita
    // nada a un mesero. Protege de verdad a los venues con roles
    // personalizados o recortados: sin esto, quitarle `discounts:apply` a un
    // WAITER se evadiría metiendo la promoción dentro de un ADD_ITEMS, que
    // sólo pedía `orders:create`.
    if (items.some(item => item?.promotionRef)) {
      permissions.push('discounts:apply')
    }
  }

  return permissions
}

/**
 * Valida las líneas de un ADD_ITEMS ANTES de aplicarlas.
 *
 * 🔴 El batch sólo se validaba en `id` y `type`: los items entraban como `any`.
 * Una cantidad no positiva bajaba el total de la cuenta, y peor, la deducción
 * de inventario multiplica por `quantity` (`payment.tpv.service.ts`), así que
 * al cobrar SUMABA mercancía al stock en vez de restarla.
 *
 * Devuelve el motivo del rechazo, o null si las líneas son válidas.
 */
function invalidAddItemsReason(items: any[]): string | null {
  for (const item of items) {
    if (!Number.isInteger(item?.quantity) || item.quantity < 1) {
      return 'La cantidad de cada producto debe ser un entero mayor a cero'
    }
    if (item.customUnitPriceCents != null && (!Number.isInteger(item.customUnitPriceCents) || item.customUnitPriceCents < 0)) {
      return 'El precio de una línea de monto libre no puede ser negativo'
    }
    // Venta por peso: los kilos alimentan la misma deducción de inventario, así
    // que un peso cero o negativo tiene el mismo efecto que una cantidad mala.
    if (item.weightQuantity != null && (typeof item.weightQuantity !== 'number' || !(item.weightQuantity > 0))) {
      return 'El peso de un producto vendido por peso debe ser mayor a cero'
    }
  }
  return null
}

/**
 * Valida las líneas de PROMOCIÓN de un ADD_ITEMS — espejo EXACTO de lo que
 * rechaza el camino online (`order.mobile.controller.ts` createOrder).
 *
 * Los dos caminos tienen que decir que NO a lo mismo: Android e iOS se escriben
 * contra un solo modelo mental, y una asimetría aquí significa que el mismo
 * carrito cobra distinto según haya red o no.
 *
 * Ambos casos son SUBCOBRO, y por eso se rechaza en vez de adivinar:
 *  - **Mixto**: `applyAddItems` manda el item ENTERO a la rama de promoción, así
 *    que el `productId` que el cajero capturó se evapora sin cobrarse.
 *  - **Cantidad**: el motor cobra UNA instancia por `promotionRef`, así que
 *    `quantity: 3` cobraba 1 combo de 3. El contrato es una línea (un
 *    `promotionInstanceId`) por combo; `quantity: 1` se tolera porque es lo que
 *    emite un carrito normal y no cambia un centavo.
 */
function invalidPromotionLinesReason(items: any[]): string | null {
  for (const item of items) {
    const traeLineaNormal =
      (typeof item.productId === 'string' && item.productId.length > 0) ||
      (typeof item.name === 'string' && item.name.length > 0) ||
      item.unitPrice != null ||
      item.customUnitPriceCents != null
    if (traeLineaNormal) {
      return 'Un renglón no puede ser producto y promoción a la vez: manda la promoción en su propio renglón'
    }
    if (item.quantity != null && item.quantity !== 1) {
      return 'Una promoción no lleva cantidad: manda una línea por combo, cada una con su propio promotionInstanceId'
    }
  }
  return null
}

async function ackFromExisting(existing: any, intentId: string, intentType?: string): Promise<SyncIntentAck> {
  if (existing.type === 'HTTP_OP_V1') {
    return {
      id: intentId,
      status: 'REJECTED',
      errorCode: 'HTTP_OPERATION_RESERVED',
      message: 'Esta operación se recupera por su identidad HTTP',
    }
  }
  if (existing.status !== 'PROCESSING') return ackDeFilaCerrada(existing, intentId)

  const createdAt = existing.createdAt instanceof Date ? existing.createdAt.getTime() : Date.now()
  const edad = Date.now() - createdAt
  // Una reserva con huella transaccional se RETOMA (paso 1 de processIntents), nunca se da por incierta: ni el tiempo
  // ni una petición de otro tipo con la misma llave la cierran (cerrarla borraría la huella).
  if (leerMarca(existing.resultJson)?.retomable) {
    if (existing.type !== intentType) {
      return {
        id: intentId,
        status: 'REJECTED',
        errorCode: 'INTENT_TYPE_MISMATCH',
        message: 'Esta llave pertenece a otra operación. Requiere revisión.',
      }
    }
    if (edad < RETOMA_MS) return enCurso(intentId)
    return {
      id: intentId,
      status: 'RETRY',
      errorCode: 'INTENT_RECOVERING',
      message: 'La operación se interrumpió; se retoma en el siguiente intento.',
    }
  }
  if (edad < PROCESSING_TIMEOUT_MS) return enCurso(intentId)

  // Resultado incierto: pudo aplicarse el efecto y caer antes del ACK. La
  // alternativa peligrosa sería reejecutarlo y duplicar rondas, splits o caja.
  // Condicionado a lo LEÍDO: una lectura vieja no puede pisar un ACK que otro ya cerró.
  const { count } = await prisma.posSyncIntent.updateMany({
    where: {
      venueId: existing.venueId,
      idempotencyKey: existing.idempotencyKey,
      status: 'PROCESSING',
      createdAt: existing.createdAt,
      resultJson: filtroJson(existing.resultJson),
    },
    data: { status: 'REJECTED', errorCode: 'OUTCOME_UNKNOWN', resultJson: Prisma.DbNull },
  })
  if (count !== 1) return contestarVigente(existing.venueId, intentId)
  return {
    id: intentId,
    status: 'REJECTED',
    errorCode: 'OUTCOME_UNKNOWN',
    message: 'No se pudo confirmar si la operación terminó. Revisa la cuenta antes de repetirla.',
  }
}

// ─── Entrada principal ───────────────────────────────────────────────────────

export async function processIntents(params: {
  venueId: string
  staffId: string
  deviceId: string
  intents: SyncIntentInput[]
  /** Terminal serial from the authenticated session, never deviceId or payload. */
  terminalSerialNumber?: string
  authorizeIntent: (intent: SyncIntentInput, requiredPermission: string) => boolean
  /** hz:14c40593:D7: quién la hizo, si no fue la sesión que sube (TPV). `null` = la sesión, como siempre. */
  actorDe?: (intent: SyncIntentInput) => ActorDelIntent | null
}): Promise<SyncIntentAck[]> {
  const { venueId, deviceId } = params
  const acks: SyncIntentAck[] = []
  /** localRef (UUID del dispositivo) → orderId de server, dentro del batch. */
  const localRefMap = new Map<string, string>()
  // Preparation revisions are independent of financial versions. A retry pauses
  // only its own lane; the financial lane still preserves its original FIFO.
  const blockedLanes = new Set<'preparation' | 'financial'>()
  // Se contestan AL FINAL: las apps dejan de leer los acuses en el primer RETRY, y los demás avances de este lote sí se aplicaron.
  const enEspera: SyncIntentAck[] = []

  // 🛡️ Orden FIFO defensivo por seq: el cliente ya manda en orden, pero el
  // server NO debe confiar 100% en eso (cliente viejo/buggy, request a mano).
  // Sin esto, un ADD_ITEMS que llegara antes que su OPEN_TABLE se rechazaría.
  const intents = [...params.intents].sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0))
  // hz:9a3fa1e1:D4: si su cobro viene en este mismo envío, el cliente ya pagó lo que vio: no es una cuenta «recién abierta».
  const yaCobradas = new Set(intents.filter(i => i.type === 'PAY_CASH').map(i => i.payload?.localOrderId))

  logger.info(`🔁 [POS SYNC] Replay de ${intents.length} intents | venue=${venueId} device=${deviceId} staff=${params.staffId}`)

  for (const intent of intents) {
    // hz:14c40593:D7 (founder, 22-dic: docs/audit/2026-12-22-efectivo-espera-permiso): la operación entera es de quien la hizo, como si
    // esa persona la hubiera subido. Ni quien entró después le presta su permiso, ni se lo quita.
    const { staffId, authorizeIntent, entregadaPorOtra }: ActorDelIntent = params.actorDe?.(intent) ?? params
    // Varias cajas (vc-r1 #8): la caja del cobro sale del payload de ESTE intento, nunca del lote; todo lo de la cola es «de la cola».
    marcarCobroDeLaPeticion({
      cajaDelCobro: cajaDelCobroDelPayload(intent.payload?.cajaDelCobro, intent.id),
      deLaCola: true,
      createdAtLocal: intent.createdAtLocal,
    })
    const lane = intent.type === 'KDS_ITEM_PROGRESS' ? 'preparation' : 'financial'
    if (blockedLanes.has(lane)) continue
    if (intent.id.startsWith('http:v1:') || String(intent.type) === 'HTTP_OP_V1') {
      acks.push({
        id: intent.id,
        status: 'REJECTED',
        errorCode: 'HTTP_OPERATION_RESERVED',
        message: 'Esta operación se recupera por su identidad HTTP',
      })
      continue
    }
    // 1. Dedup: ¿ya lo procesamos? Devolver el ack guardado tal cual.
    const existing = await prisma.posSyncIntent.findUnique({
      where: { venueId_idempotencyKey: { venueId, idempotencyKey: intent.id } },
    })
    /** Turno de este request sobre la reserva: su `createdAt`. Todo cierre y toda huella van condicionados a él. */
    let reclamo: Date | null = null
    let marca: MarcaDeReserva | null = null
    let huellaPrevia: Record<string, unknown> | undefined
    if (existing) {
      const retoma = await intentarRetomar({
        existing,
        intent,
        venueId,
        staffId,
        deviceId,
        authorizeIntent,
        localRefMap,
        terminalSerialNumber: params.terminalSerialNumber,
      })
      if (retoma.tipo === 'contestar') {
        const ack = retoma.ack
        // Reponer el mapa local para intents posteriores del mismo batch.
        if (existing.localRef && ack.result?.orderId) localRefMap.set(existing.localRef, String(ack.result.orderId))
        acks.push(ack)
        if (ack.status === 'RETRY') blockedLanes.add(lane)
        continue
      }
      reclamo = retoma.reclamo
      marca = retoma.marca
      huellaPrevia = retoma.marca.huella
      logger.info(
        `🧭 [POS SYNC] Intent ${intent.type} ${intent.id} retomado tras una caída — ${huellaPrevia ? 'con huella: ya ocurrió' : 'sin huella: no ocurrió'}`,
      )
    }

    if (!reclamo) {
      // Fence monotónico: una reinstalación/bug no puede reutilizar una seq con
      // otro UUID y ejecutar una operación vieja como si fuera nueva. Clientes
      // legacy sin seq siguen soportados.
      if (typeof intent.seq === 'number') {
        const latestForDevice = await prisma.posSyncIntent.findFirst({
          where: {
            venueId,
            deviceId,
            seq: { not: null },
            type: lane === 'preparation' ? 'KDS_ITEM_PROGRESS' : { notIn: ['HTTP_OP_V1', 'KDS_ITEM_PROGRESS'] },
          },
          orderBy: { seq: 'desc' },
          select: { seq: true },
        })
        const repetida = typeof latestForDevice?.seq === 'number' && latestForDevice.seq >= intent.seq
        // Un avance que estuvo esperando vuelve con una `seq` menor que la de los que pasaron delante: no es una secuencia reutilizada.
        const estuvoEsperando = repetida && lane === 'preparation' && (await esperaDesde(venueId, intent.id)) !== null
        if (repetida && !estuvoEsperando) {
          // The same UUID may have been reserved after the first lookup; its result wins over the sequence fence.
          const concurrent = await prisma.posSyncIntent.findUnique({
            where: { venueId_idempotencyKey: { venueId, idempotencyKey: intent.id } },
          })
          if (concurrent) {
            const ack = await ackFromExisting(concurrent, intent.id, intent.type)
            if (concurrent.localRef && ack.result?.orderId) localRefMap.set(concurrent.localRef, String(ack.result.orderId))
            acks.push(ack)
            if (ack.status === 'RETRY') blockedLanes.add(lane)
            continue
          }
          acks.push({
            id: intent.id,
            status: 'REJECTED',
            errorCode: 'STALE_DEVICE_SEQUENCE',
            message: 'La secuencia del dispositivo ya fue utilizada. Requiere revisión antes de repetir la operación.',
            details: { latestSeq: latestForDevice!.seq },
          })
          continue
        }
      }

      // 2. Reservar ANTES del efecto. La unique hace de compare-and-set: sólo
      // un request puede ejecutar; los concurrentes observan PROCESSING.
      marca = marcaInicial(intent)
      const nuevoReclamo = new Date()
      try {
        await prisma.posSyncIntent.create({
          data: {
            venueId,
            deviceId,
            staffId,
            seq: intent.seq ?? null,
            type: intent.type,
            idempotencyKey: intent.id,
            localRef: typeof intent.payload?.localOrderId === 'string' ? (intent.payload.localOrderId as string) : null,
            // hz:cf2c4372:D4: de qué cuenta sale y cuál nace, para encontrar la separación por su llave aunque se rechace.
            // hz:14c40593:D4: y qué cuenta nombró una ronda: si se rechaza, sólo cuenta para ésa (`juntarLoQueNoVioElCobro`).
            ...(intent.type === 'SPLIT_ORDER' || intent.type === 'ADD_ITEMS'
              ? { origenOrderId: typeof intent.payload?.orderId === 'string' && intent.payload.orderId ? intent.payload.orderId : null }
              : {}),
            ...(intent.type === 'SPLIT_ORDER' ? { localRefCreado: llaveDeLaCola(intent) } : {}),
            status: 'PROCESSING',
            createdAt: nuevoReclamo,
            ...(marca ? { resultJson: marca as unknown as Prisma.InputJsonValue } : {}),
          },
        })
        reclamo = nuevoReclamo
      } catch (reserveError: any) {
        if (reserveError?.code === 'P2002') {
          const winner = await prisma.posSyncIntent.findUnique({
            where: { venueId_idempotencyKey: { venueId, idempotencyKey: intent.id } },
          })
          if (winner) {
            const winnerAck = await ackFromExisting(winner, intent.id, intent.type)
            acks.push(winnerAck)
            if (winnerAck.status === 'RETRY') blockedLanes.add(lane)
            continue
          }
          if (typeof intent.seq === 'number') {
            const sequenceWinner = await prisma.posSyncIntent.findFirst({
              where: { venueId, deviceId, seq: intent.seq, type: { not: 'HTTP_OP_V1' } },
              select: { idempotencyKey: true },
            })
            if (sequenceWinner) {
              const latestForDevice = await prisma.posSyncIntent.findFirst({
                where: { venueId, deviceId, seq: { not: null }, type: { not: 'HTTP_OP_V1' } },
                orderBy: { seq: 'desc' },
                select: { seq: true },
              })
              acks.push({
                id: intent.id,
                status: 'REJECTED',
                errorCode: 'STALE_DEVICE_SEQUENCE',
                message: 'La secuencia del dispositivo pertenece a otra operación. Requiere revisión.',
                details: { latestSeq: latestForDevice?.seq ?? intent.seq },
              })
              continue
            }
          }
        }
        logger.error(`❌ [POS SYNC] No se pudo reservar el intent ${intent.id}`, reserveError)
        acks.push(sinPoderReservar(intent.id, reserveError))
        blockedLanes.add(lane)
        continue
      }
    }
    const turno = reclamo as Date

    // 3. Autorizar + aplicar. El actor persistido evita que una operación
    // encolada por una persona termine atribuida a quien inició sesión después.
    let ack: SyncIntentAck
    // KDS_TICKET_MARK queda exento: la tablet de cocina cambia de persona cada turno y la marca no mueve dinero.
    if (intent.staffId && intent.staffId !== staffId && intent.type !== 'KDS_TICKET_MARK') {
      ack = (await ackDeLoYaHecho(venueId, deviceId, intent, localRefMap)) ?? {
        id: intent.id,
        status: 'REJECTED',
        errorCode: 'ACTOR_MISMATCH',
        message: 'La operación pertenece a otra sesión. Requiere revisión del gerente.',
      }
    } else {
      const pide = permisosParaReproducir(intent, authorizeIntent)
      const faltan = pide.filter(permission => !authorizeIntent(intent, permission))
      const anotarSinPermiso = (permission: string) =>
        void logAction({
          staffId,
          venueId,
          action: 'PERMISSION_DENIED',
          entity: 'pos-sync-intent',
          entityId: intent.id,
          data: { permission, intentType: intent.type, deviceId },
        })
      // Permisos 4e-5 (hz:1c2e2347:D7): con el PIN de un gerente para ESTA cuenta el permiso ya no falta. Se busca aunque no falte, para
      // gastarlo y anotar quién autorizó. En su propio `try`: una excepción aquí contestaría 500 a todo el lote.
      let pin: PinDeLaCola | null = null
      let sinBase: SyncIntentAck | null = null
      try {
        pin = await pinDeLaCola(prisma, { venueId, staffId, intent, faltan, yaOcurrio: !!huellaPrevia })
      } catch (error) {
        logger.error(`❌ [POS SYNC] No se pudo buscar el PIN del intent ${intent.id}`, error)
        sinBase = sinPoderReservar(intent.id, error)
      }
      const missingPermission = pin ? undefined : faltan[0]
      const yaHecho = missingPermission && !sinBase ? await ackDeLoYaHecho(venueId, deviceId, intent, localRefMap) : null
      if (sinBase) {
        ack = sinBase
      } else if (yaHecho) {
        ack = yaHecho
      } else if (missingPermission) {
        ack = {
          id: intent.id,
          status: 'REJECTED',
          errorCode: 'PERMISSION_DENIED',
          message: `No tienes permiso para reproducir ${intent.type}.`,
        }
        anotarSinPermiso(missingPermission)
      } else if (huellaPrevia && intent.type !== 'PAY_CASH') {
        ack = await ackDesdeHuella(venueId, intent, huellaPrevia, localRefMap)
      } else {
        const dejarHuella = marca?.retomable ? dejarHuellaCon(venueId, intent.id, turno, marca) : undefined
        ack = await applyIntent({
          venueId,
          staffId,
          deviceId,
          intent: intent.type === 'OPEN_TABLE' && yaCobradas.has(intent.payload?.localOrderId) ? { ...intent, edadMs: undefined } : intent,
          localRefMap,
          dejarHuella,
          cerrarRechazo: cerrarRechazoCon(venueId, intent.id, turno, intent.payload?.itemRefs),
          authorizeIntent,
          terminalSerialNumber: params.terminalSerialNumber,
          pin: pin ?? undefined,
        })
        // Permisos 4e-5 (hz:1c2e2347:D7): otro intento gastó el mismo PIN en medio: se rechaza como quien no lo trae.
        if (pin && ack.errorCode === 'PERMISSION_DENIED') anotarSinPermiso(pide[0])
      }
    }

    // Perdió su turno dentro de la transacción del efecto: nada suyo commiteó; contesta lo que haya.
    if (ack.errorCode === 'RESERVA_PERDIDA') {
      const vigente = await contestarVigente(venueId, intent.id)
      acks.push(vigente)
      if (vigente.status === 'RETRY') blockedLanes.add(lane)
      continue
    }

    if (
      ack.errorCode === 'PREPARATION_REVISION_PENDING' &&
      acks.some(a => a.status === 'REJECTED' && intents.some(previo => previo.id === a.id && dependeDe(intent, previo, a)))
    ) {
      ack = {
        id: intent.id,
        status: 'REJECTED',
        errorCode: 'PREPARATION_CONFLICT',
        message: 'Otro compañero cambió este producto. Revisa su estado.',
      }
    }

    let esperaSolo = false
    if (ack.status === 'RETRY' && lane === 'preparation' && ESPERAS_DE_COCINA.has(ack.errorCode ?? '')) {
      const espera = await anotarEspera(venueId, deviceId, intent.id)
      esperaSolo = espera === 'ANOTADA'
      if (espera === 'VENCIDA') {
        logger.warn(`⚠️ [POS SYNC] ${intent.id} esperó más de 7 días (${ack.errorCode}) — rechazado`)
        ack = { id: intent.id, status: 'REJECTED', errorCode: 'PREPARATION_DEPENDENCY_EXPIRED', message: TEXTO_AVANCE_VENCIDO }
      }
    }

    // hz:cf2c4372:D4: el rechazo de una separación con llave se cierra con la llave tomada (el paso 4 ya encuentra la fila cerrada).
    const llave = ack.status === 'REJECTED' ? llaveDeLaCola(intent) : null
    if (llave) ack = await cerrarReservaDeSeparar({ venueId, intent, llave, turno, localRefMap }, ack)

    // RETRY (transitorio): NO se persiste (para que un próximo replay lo
    // re-drive) y se DETIENE su carril. Los posteriores de ese mismo carril
    // quedan sin procesar y PENDING; preparación no detiene cobros ni viceversa.
    if (ack.status === 'RETRY') {
      // No hubo resultado terminal: liberar la reserva permite el próximo
      // intento. El reducer sólo devuelve RETRY para errores transitorios.
      // Sólo la reserva PROPIA (su turno) y SIN huella: si el efecto ya commiteó (falló algo después, o es una retoma
      // que ya traía huella), la huella se queda y la siguiente retoma decide con ella.
      if (!huellaPrevia) {
        await prisma.posSyncIntent
          .deleteMany({
            where: { venueId, idempotencyKey: intent.id, status: 'PROCESSING', createdAt: turno, resultJson: filtroJson(marca) },
          })
          .catch(error => logger.error(`❌ [POS SYNC] No se pudo liberar reserva RETRY ${intent.id}`, error))
      }
      if (esperaSolo) {
        // `waitsAlone`: la app puede mandar el lote siguiente aunque éste espere. Sin la marca (servidor viejo, o nota que no se guardó), se detiene.
        enEspera.push({ ...ack, details: { waitsAlone: true } })
        continue
      }
      acks.push(ack)
      logger.info(`🔁 [POS SYNC] Intent ${intent.id} en RETRY — pauso ${lane} para preservar su FIFO`)
      blockedLanes.add(lane)
      continue
    }

    ack = await conCambiosDePrecio(venueId, intent, ack)

    // 4. Cerrar la reserva con el ACK terminal. Si esta escritura cae después
    // del efecto, PROCESSING impide una segunda ejecución y fuerza revisión.
    try {
      const { count } = await prisma.posSyncIntent.updateMany({
        where: { venueId, idempotencyKey: intent.id, status: 'PROCESSING', createdAt: turno },
        data: {
          status: ack.status,
          errorCode: ack.errorCode ?? null,
          resultJson: resultadoGuardado(ack),
        },
      })
      if (count !== 1) {
        const vigente = await contestarLoQueQuedo(venueId, ack)
        acks.push(vigente)
        if (vigente.status === 'RETRY') blockedLanes.add(lane)
        continue
      }
    } catch (persistError: any) {
      logger.error(`❌ [POS SYNC] No se pudo persistir el ack del intent ${intent.id}`, persistError)
      // El efecto ya corrió: devolvemos el resultado a este request, pero el
      // registro queda PROCESSING. Si se perdió también la respuesta, el
      // próximo replay NO re-aplica; termina en conciliación OUTCOME_UNKNOWN.
    }

    acks.push(ack)
    if (entregadaPorOtra && ack.status === 'ACKED') void anotarQuienLaEntrego(venueId, params.staffId, deviceId, intent, entregadaPorOtra)
  }

  acks.push(...enEspera)
  const rejected = acks.filter(a => a.status === 'REJECTED').length
  logger.info(`🔁 [POS SYNC] Batch listo: ${acks.length - rejected} ACKED, ${rejected} REJECTED`)
  return acks
}

/** hz:14c40593:D7: la operación quedó a nombre de quien la hizo; la bitácora guarda además con la sesión de quién llegó. */
async function anotarQuienLaEntrego(
  venueId: string,
  entrega: string,
  deviceId: string,
  intent: SyncIntentInput,
  { hizoId, quedoASuNombre }: NonNullable<ActorDelIntent['entregadaPorOtra']>,
): Promise<void> {
  const quien = await prisma.staff.findUnique({ where: { id: hizoId }, select: { firstName: true, lastName: true } }).catch(() => null)
  await logAction({
    staffId: entrega,
    venueId,
    action: 'POS_SYNC_DELIVERED_BY_OTHER',
    entity: 'pos-sync-intent',
    entityId: intent.id,
    data: {
      hizo: quien ? `${quien.firstName} ${quien.lastName}`.trim() : null,
      hizoId,
      quedoASuNombre,
      intentType: intent.type,
      deviceId,
    },
  })
}

// ─── Retoma de una reserva huérfana ─────────────────────────────────────────

type Retoma = { tipo: 'contestar'; ack: SyncIntentAck } | { tipo: 'retomar'; reclamo: Date; marca: MarcaDeReserva }

/**
 * Decide qué hacer con una reserva que ya existe. Sólo se retoma una fila con huella transaccional (`huella-v1`,
 * retomable), del mismo tipo, con ≥ RETOMA_MS y de SU dueño (mismo aparato, persona y secuencia) con permiso vigente.
 * Una petición ajena o sin permiso NUNCA toca la fila: se le contesta sin persistir y la reserva queda para su dueño.
 * La única excepción es una separación con llave del mismo aparato (`cerrarReservaDeSeparar`).
 */
async function intentarRetomar(p: {
  existing: any
  intent: SyncIntentInput
  venueId: string
  staffId: string
  deviceId: string
  authorizeIntent: (intent: SyncIntentInput, requiredPermission: string) => boolean
  localRefMap: Map<string, string>
  terminalSerialNumber?: string
}): Promise<Retoma> {
  const { existing, intent } = p
  const marca = leerMarca(existing.resultJson)
  const edad = Date.now() - (existing.createdAt instanceof Date ? existing.createdAt.getTime() : Date.now())
  if (existing.status !== 'PROCESSING' || !marca?.retomable || existing.type !== intent.type || edad < RETOMA_MS) {
    logger.info(`🔁 [POS SYNC] Intent ${intent.id} ya procesado (${existing.status}) — ack repetido, sin re-aplicar`)
    return { tipo: 'contestar', ack: await ackFromExisting(existing, intent.id, intent.type) }
  }
  const mismoDueño =
    existing.deviceId === p.deviceId &&
    existing.staffId === p.staffId &&
    (existing.seq ?? null) === (intent.seq ?? null) &&
    (!intent.staffId || intent.staffId === p.staffId)
  const faltan = mismoDueño
    ? permisosParaReproducir(intent, p.authorizeIntent).filter(permission => !p.authorizeIntent(intent, permission))
    : []
  let pin: PinDeLaCola | null = null
  if (faltan.length > 0) {
    // Permisos 4e-5 (hz:1c2e2347:D7): aquí el PIN sólo decide si se puede retomar; se vuelve a buscar, y se gasta, al aplicar.
    try {
      pin = await pinDeLaCola(prisma, { venueId: p.venueId, staffId: p.staffId, intent, faltan, yaOcurrio: !!marca.huella })
    } catch (error) {
      logger.error(`❌ [POS SYNC] No se pudo buscar el PIN del intent ${intent.id} al retomarlo`, error)
      return { tipo: 'contestar', ack: sinPoderReservar(intent.id, error) }
    }
  }
  if (!mismoDueño || (faltan.length > 0 && !pin)) {
    // D20: antes de rechazar, ¿la huella ya prueba el cobro? Entonces el dinero está registrado y se contesta con él.
    const ack = (await ackDelCobroYaRegistrado({ ...p, marca })) ??
      (await ackDeLoYaHecho(p.venueId, p.deviceId, intent, p.localRefMap)) ?? {
        id: intent.id,
        status: 'REJECTED',
        ...(mismoDueño
          ? { errorCode: 'PERMISSION_DENIED', message: `No tienes permiso para reproducir ${intent.type}.` }
          : {
              errorCode: 'ACTOR_MISMATCH',
              message: 'La operación quedó apartada por otra sesión o aparato. Requiere revisión del gerente.',
            }),
      }
    // Una separación con llave de ESTE aparato no se queda abierta: él aparta el rechazo y no la vuelve a mandar, y el efectivo de esa
    // llave esperaría para siempre. La de otro aparato no se toca: su dueño la retoma.
    const llave: string | null = existing.type === 'SPLIT_ORDER' && existing.deviceId === p.deviceId ? existing.localRefCreado : null
    return { tipo: 'contestar', ack: llave ? await cerrarReservaDeSeparar({ ...p, llave, turno: existing.createdAt }, ack) : ack }
  }
  const reclamo = new Date()
  const { count } = await prisma.posSyncIntent.updateMany({
    where: {
      venueId: p.venueId,
      idempotencyKey: intent.id,
      status: 'PROCESSING',
      createdAt: existing.createdAt,
      resultJson: filtroJson(existing.resultJson),
    },
    data: { createdAt: reclamo },
  })
  if (count !== 1) return { tipo: 'contestar', ack: await contestarVigente(p.venueId, intent.id) }
  return { tipo: 'retomar', reclamo, marca }
}

/**
 * hz:cf2c4372:D4: el ÚNICO cierre de la reserva de una separación con llave que no pasó por su escritor (se rechazó antes de su transacción,
 * o se interrumpió). Con la llave tomada: si ya se separó con ella —la llamada directa pudo terminar en medio—, se cierra y se contesta con
 * esa separación; si no, con `ack`. Sin el candado quedaría separada y REJECTED a la vez.
 */
async function cerrarReservaDeSeparar(
  {
    venueId,
    intent,
    llave,
    turno,
    localRefMap,
  }: { venueId: string; intent: SyncIntentInput; llave: string; turno: Date; localRefMap: Map<string, string> },
  ack: SyncIntentAck,
): Promise<SyncIntentAck> {
  try {
    const { hecha, cerrada } = await withDeadlockRetry(
      async tx => {
        await tomarLlaveDeSeparar(tx, venueId, llave)
        const previa = await separacionYaHecha(tx, venueId, llave, intent.payload?.itemRefs)
        const hecha = previa?.esLaMisma ? previa.resultado : null
        // El mapa del lote se escribe al confirmar; aquí, uno desechable.
        const final = hecha ? ackDeSeparar(intent.id, hecha, llave, new Map()) : ack
        const { count } = await tx.posSyncIntent.updateMany({
          where: { venueId, idempotencyKey: intent.id, status: 'PROCESSING', createdAt: turno },
          data: {
            status: final.status,
            errorCode: final.errorCode ?? null,
            resultJson: resultadoGuardado(final, intent.payload?.itemRefs),
          },
        })
        return { hecha, cerrada: count === 1 }
      },
      { etiqueta: 'cerrarReservaDeSeparar', ...ORDER_LOCK_WAIT_BUDGET },
    )
    if (hecha) return ackDeSeparar(intent.id, hecha, llave, localRefMap)
    return cerrada ? ack : await contestarLoQueQuedo(venueId, ack)
  } catch (error) {
    // No quedó nada escrito: se vuelve a intentar, sin tumbar el lote.
    logger.error(`❌ [POS SYNC] No se pudo cerrar la separación ${intent.id}`, error)
    return {
      id: intent.id,
      status: 'RETRY',
      errorCode: 'INTENT_RECOVERING',
      message: 'La operación se interrumpió; se retoma en el siguiente intento.',
    }
  }
}

/**
 * D20 (hz:72be07e6:D20): la reserva de un PAY_CASH quedó abierta CON su huella (el cobro commiteó y el servidor cayó antes de cerrarla)
 * y la reenvía el mismo aparato con otra persona en sesión, con otra secuencia o sin el permiso de hoy. Retomarla no toca: no se cobra
 * nada. Pero el cobro YA está en la base, y contestar REJECTED lo mandaba a «Acciones rechazadas» de la TPV y del POS siendo dinero
 * registrado. Se contesta con ESE cobro, SIN escribir la reserva (sigue siendo de su dueño, como hoy):
 *  - la prueba es la huella (commiteó con el pago) Y el pago de la llave: el mismo id, completado, de la cuenta de la huella;
 *  - la respuesta sale de `payCashOrder` en modo «sólo devolver» (`soloDevolverElCobroDeLaLlave`): el mismo reintento idempotente de
 *    siempre (libera la mesa si quedó saldada y repite los avisos idempotentes), que nunca llega al camino del pago nuevo;
 *  - el acuse tiene la forma del cobro (`ackDelCobro`), con la cuenta pedida y la aparte de D7 como la primera vez;
 *  - el recibo digital sólo se le da a quien cobró: a otra persona del aparato le llega sin recibo (`digitalReceipt: null`). Como no se
 *    guarda nada, esa decisión vale sólo para quien pregunta (Codex r2 #1);
 *  - otro aparato (`deviceId` distinto) no entra aquí: recibe el rechazo de siempre.
 * null = no hay prueba del cobro o no aplica: el que llama contesta el rechazo de siempre.
 */
async function ackDelCobroYaRegistrado(p: {
  existing: any
  intent: SyncIntentInput
  venueId: string
  staffId: string
  deviceId: string
  marca: MarcaDeReserva
  terminalSerialNumber?: string
}): Promise<SyncIntentAck | null> {
  const { existing, intent, venueId, marca } = p
  if (intent.type !== 'PAY_CASH' || existing.deviceId !== p.deviceId) return null
  const huella = marca.huella
  const orderId = typeof huella?.orderId === 'string' ? huella.orderId : null
  const paymentId = typeof huella?.paymentId === 'string' ? huella.paymentId : null
  if (!orderId || !paymentId) return null
  const cuentaOriginal = typeof huella?.cuentaOriginal === 'string' ? huella.cuentaOriginal : null

  // Todo va dentro del `try`: un payload ausente o un importe que no se deja convertir (un objeto JSON) no truena el lote (Codex r2
  // #4, r3 #1): sin importe legible no hay acuse por evidencia y queda el rechazo de siempre.
  try {
    // Lo mismo que manda la cola desde la primera vez (la misma llave trae el mismo payload): sólo sirve para el cambio del acuse.
    const payload = (intent.payload ?? {}) as Record<string, unknown>
    // EXACTAMENTE como lo leyó `applyPayCash` al registrarlo (Codex r4 #1: `[5000]` también vale 5000). Si `Number()` lanza (un objeto
    // JSON), `applyPayCash` tampoco pudo registrar nada con ese payload: cae al `catch` y queda el rechazo de siempre.
    const amountCents = Number(payload.amountCents ?? NaN)
    const tipCents = Number(payload.tipCents ?? 0)
    if (!Number.isFinite(amountCents) || amountCents < 0 || !Number.isFinite(tipCents) || tipCents < 0) return null
    const guardado = await prisma.payment.findUnique({
      where: { venueId_idempotencyKey: { venueId, idempotencyKey: intent.id } },
      select: { id: true, orderId: true, status: true, type: true },
    })
    if (!guardado || guardado.id !== paymentId || !esCobroCompletadoDeLaOrden(guardado, orderId)) return null
    const cobro = await orderMobileService.payCashOrder(venueId, orderId, {
      amount: amountCents,
      tip: tipCents,
      staffId: existing.staffId ?? p.staffId,
      idempotencyKey: intent.id,
      isOfflineReplay: true,
      ...(p.terminalSerialNumber ? { terminalSerialNumber: p.terminalSerialNumber } : {}),
      soloDevolverElCobroDeLaLlave: true,
    })
    const deQuienCobro = existing.staffId === p.staffId
    logger.info(
      `🧾 [POS SYNC] D20: el cobro ${paymentId} de ${intent.id} ya estaba en la base; se contesta con él a otra sesión del aparato ${p.deviceId}`,
      { venueId, cobro: existing.staffId ?? null, sesion: p.staffId },
    )
    return ackDelCobro(
      intent.id,
      cuentaOriginal ?? orderId,
      cuentaOriginal ? orderId : null,
      deQuienCobro ? cobro : { ...cobro, digitalReceipt: null },
    )
  } catch (error: any) {
    if (esErrorTransitorio(error)) {
      return {
        id: intent.id,
        status: 'RETRY',
        errorCode: error?.code ?? 'INTENT_RECOVERING',
        message: 'No se pudo leer el cobro de forma segura. Reintenta.',
      }
    }
    logger.warn(`⚠️ [POS SYNC] D20: el cobro de ${intent.id} no se pudo devolver; queda el rechazo de siempre`, {
      venueId,
      errorCode: error?.errorCode ?? error?.code,
    })
    return null
  }
}

/**
 * El efecto YA ocurrió (su huella commiteó con él): se contesta con ESA cuenta, sin re-ejecutar. Nunca con la cuenta
 * que hoy tenga la mesa ni buscando renglones en la cuenta original (una división los pudo mover).
 */
async function ackDesdeHuella(
  venueId: string,
  intent: SyncIntentInput,
  huella: Record<string, unknown>,
  localRefMap: Map<string, string>,
): Promise<SyncIntentAck> {
  const orderId = typeof huella.orderId === 'string' ? huella.orderId : null
  if (intent.type === 'SPLIT_ORDER' && typeof huella.separacionId === 'string') {
    const hecha = await prisma.separacionDeCuenta.findFirst({ where: { id: huella.separacionId, venueId } })
    if (hecha) return ackDeSeparar(intent.id, resultadoDeSeparar(respuestaGuardada(hecha)), hecha.newLocalOrderId, localRefMap)
  }
  if (intent.type === 'CANCEL_ORDER' || intent.type === 'SPLIT_ORDER' || !orderId) {
    // La cancelación commiteó (y liberó la mesa), pero sus avisos, bitácora y reversa de referidos corren después y
    // pudieron faltar: se deja visible para revisión en vez de inventar que terminó todo.
    return {
      id: intent.id,
      status: 'REJECTED',
      errorCode: 'OUTCOME_UNKNOWN',
      message: 'No se pudo confirmar si la operación terminó. Revisa la cuenta antes de repetirla.',
    }
  }
  const orden = await prisma.order.findFirst({ where: { id: orderId, venueId }, select: { orderNumber: true, version: true, total: true } })
  if (intent.type === 'OPEN_TABLE') {
    const localOrderId = typeof intent.payload.localOrderId === 'string' ? intent.payload.localOrderId : null
    if (localOrderId) localRefMap.set(localOrderId, orderId)
    return {
      id: intent.id,
      status: 'ACKED',
      result: {
        orderId,
        orderNumber: orden?.orderNumber ?? null,
        version: orden?.version ?? 1,
        isNewOrder: huella.isNewOrder === true,
        ...(localOrderId ? { localOrderId } : {}),
      },
    }
  }
  // D7: la ronda o el cobro cayó en una cuenta aparte; se contesta como la primera vez: la cuenta que el aparato pidió, y la aparte.
  const cuentaOriginal = typeof huella.cuentaOriginal === 'string' ? huella.cuentaOriginal : null
  if (cuentaOriginal) {
    const pedida = await prisma.order.findFirst({ where: { id: cuentaOriginal, venueId }, select: { version: true, total: true } })
    return {
      id: intent.id,
      status: 'ACKED',
      result: {
        orderId: cuentaOriginal,
        version: pedida?.version ?? undefined,
        total: Number(pedida?.total ?? 0),
        cuentaAparte: {
          orderId,
          orderNumber: orden?.orderNumber ?? null,
          version: orden?.version ?? undefined,
          total: Number(orden?.total ?? 0),
        },
      },
    }
  }
  return { id: intent.id, status: 'ACKED', result: { orderId, version: orden?.version ?? undefined, total: Number(orden?.total ?? 0) } }
}

/**
 * «Se cobra el precio que vio el cliente» (hz:nube0000:na04be1d): el acuse de una ronda dice lo que se cobró distinto de lo que mostró la
 * tableta (`priceChanges`; ausente si nada). Va en UN punto, antes de guardar el acuse, para que lo digan todas las puertas que confirman
 * una ronda (Codex código r1 #3). La que la acaba de escribir ya lo trae calculado, aunque sea vacío: no se vuelve a leer, así que una base
 * que deja de contestar justo ahí no lo borra (Codex código r2 #2). Las que la RECONOCEN (con combo, en una cuenta cobrada, juntada o
 * cancelada, por su huella) lo leen de lo GUARDADO, en la cuenta que esté. Es sólo un aviso: si esa lectura falla, el acuse sale sin él,
 * porque detener la cola detendría también los cobros que vienen detrás; la cuenta que se relee trae el precio cobrado.
 */
async function conCambiosDePrecio(venueId: string, intent: SyncIntentInput, ack: SyncIntentAck): Promise<SyncIntentAck> {
  if (intent.type !== 'ADD_ITEMS' || ack.status !== 'ACKED') return ack
  const { priceChanges: deLaEscritura, ...result } = ack.result ?? {}
  if (Array.isArray(deLaEscritura)) return deLaEscritura.length > 0 ? ack : { ...ack, result }
  try {
    const productos = (intent.payload.items as any[]).filter(it => !it.promotionRef)
    const vistos = llavesDeLaRonda(productos, intent.id).filter(it => it.displayedUnitPrice != null)
    if (vistos.length === 0) return ack
    const llaves = vistos.map(it => it.externalId)
    const guardados = await renglonesPorLlave(venueId, llaves)
    const priceChanges = cambiosDeOrdenExistente(vistos, guardados)
    return priceChanges.length > 0 ? { ...ack, result: { ...ack.result, priceChanges } } : ack
  } catch (error) {
    logger.warn(`[POS SYNC] La ronda ${intent.id} se confirma sin decir sus cambios de precio`, { venueId, error })
    return ack
  }
}

// ─── Reducers por tipo ───────────────────────────────────────────────────────

async function applyIntent(ctx: {
  terminalSerialNumber?: string
  venueId: string
  staffId: string
  deviceId: string
  intent: SyncIntentInput
  localRefMap: Map<string, string>
  dejarHuella?: DejarHuella
  cerrarRechazo: CerrarRechazo
  /** El del lote: lo pide UPDATE_DETAILS para saber si quien encoló puede cambiar el cliente de una venta cobrada (R4-2). */
  authorizeIntent?: (intent: SyncIntentInput, requiredPermission: string) => boolean
  /** Permisos 4e-5 (hz:1c2e2347:D7): el PIN del gerente que autorizó abrir esta cuenta; `applyOpenTable` lo gasta. */
  pin?: PinDeLaCola
}): Promise<SyncIntentAck> {
  const { venueId, staffId, intent, localRefMap, dejarHuella, authorizeIntent } = ctx

  if (!KNOWN_TYPES.includes(intent.type)) {
    // Cliente más nuevo que el server: no perdemos el intent, lo rechazamos
    // estructurado para que el cliente lo deje en cuarentena visible.
    return { id: intent.id, status: 'REJECTED', errorCode: 'UNKNOWN_INTENT_TYPE', message: `Tipo de intent desconocido: ${intent.type}` }
  }

  try {
    switch (intent.type) {
      case 'OPEN_TABLE':
        return await applyOpenTable(venueId, staffId, intent, localRefMap, dejarHuella, ctx.deviceId, ctx.pin)
      case 'ADD_ITEMS':
        return await applyAddItems(venueId, staffId, intent, localRefMap, dejarHuella, ctx.deviceId)
      case 'PAY_CASH':
        return await applyPayCash(venueId, staffId, intent, localRefMap, dejarHuella, ctx.terminalSerialNumber, ctx.deviceId)
      case 'APPLY_DISCOUNT':
      case 'APPLY_SERVICE_CHARGE':
      case 'COMP_ORDER':
      case 'UPDATE_DETAILS':
      case 'CANCEL_ORDER':
      case 'MOVE_ORDER':
      case 'ASSIGN_ORDER':
        return await applyOrderMutation(venueId, staffId, intent, localRefMap, dejarHuella, authorizeIntent, ctx.deviceId)
      case 'CLEAR_TABLE':
        return await applyClearTable(venueId, staffId, intent, localRefMap, ctx.deviceId)
      case 'SPLIT_ORDER':
        return await applySplitOrder(venueId, staffId, intent, localRefMap, ctx.cerrarRechazo, dejarHuella)
      case 'SPLIT_BY_SEAT':
        return await applySplitBySeat(venueId, staffId, intent, localRefMap)
      case 'MERGE_ORDERS':
        return await applyMergeOrders(venueId, staffId, intent, localRefMap, ctx.deviceId)
      case 'KDS_TICKET_MARK':
        return await applyKdsTicketMark(venueId, intent, authorizeIntent)
      case 'KDS_ITEM_PROGRESS': {
        let orderId = await resolveOrderId(venueId, intent.payload, localRefMap)
        if (orderId) orderId = (await cuentaAparteDeLaComanda(venueId, orderId, intent.payload)) ?? orderId
        if (!orderId && typeof intent.payload.sourceKey === 'string') {
          const ticket = await prisma.kdsOrder.findFirst({
            where: { venueId, sourceKey: intent.payload.sourceKey },
            select: { orderId: true },
          })
          orderId = ticket?.orderId ?? null
        }
        if (!orderId) {
          const provisional = preparationCommandSchema.safeParse({
            action: intent.payload.action,
            items: intent.payload.items,
            ...(intent.payload.reason !== undefined ? { reason: intent.payload.reason } : {}),
          })
          if (!provisional.success || provisional.data.items.some(item => item.id)) {
            return invalid(intent, 'La preparación requiere identificar la cuenta')
          }
        }
        const action = preparationActionSchema.safeParse(intent.payload.action)
        // D17: quien libera SÓLO porque el negocio dejó a la cocina liberar (no trae `orders:create`, el permiso de la caja)
        // libera la mesa de cualquier mesero — para eso existe el interruptor (Codex r1 #5). El SERVIDOR lo vuelve a medir
        // dentro de la operación, con los ajustes bloqueados.
        const deCocina = liberacionDesdeLaCocina(intent, authorizeIntent)
        if (orderId && action.success && action.data !== 'START' && action.data !== 'READY' && !deCocina)
          await assertOwnership(venueId, staffId, orderId)
        const result = await applyKitchenPreparation(
          venueId,
          orderId ?? '',
          {
            action: intent.payload.action,
            items: intent.payload.items,
            ...(intent.payload.reason !== undefined ? { reason: intent.payload.reason } : {}),
          },
          staffId,
          intent.id,
          ...(deCocina ? [true as const] : []),
        )
        return { id: intent.id, status: 'ACKED', result }
      }
    }
  } catch (error: any) {
    if (error instanceof SinPoderBuscarElPin) {
      logger.error(`❌ [POS SYNC] No se pudo buscar el PIN del intent ${intent.id}`, error.causa)
      return sinPoderReservar(intent.id, error.causa)
    }
    const rechazo = ackDelRechazo(intent.id, error)
    const { errorCode } = rechazo
    // TRANSITORIO (conflicto de versión, etc.) → RETRY: el cliente lo deja
    // PENDING y reintenta; NUNCA se pierde. PERMANENTE (regla de negocio) →
    // REJECTED terminal → cuarentena visible.
    const preparationDependency = intent.type === 'KDS_ITEM_PROGRESS' && ESPERAS_DE_COCINA.has(errorCode ?? '')
    if (
      error instanceof OrderTableTopologyChanged ||
      esErrorTransitorio(error) ||
      preparationDependency ||
      (await esperaAlCobroDeLaTerminal(intent, venueId, error))
    ) {
      logger.info(`🔁 [POS SYNC] Intent ${intent.type} ${intent.id} transitorio (${errorCode}) — reintentar`)
      return { ...rechazo, status: 'RETRY', message: error?.message ?? 'Condición transitoria — reintentar' }
    }
    logger.warn(`⚠️ [POS SYNC] Intent ${intent.type} ${intent.id} rechazado: ${error?.message}`)
    return rechazo
  }
}

/** El acuse de un rechazo de negocio: el que contesta `applyIntent` y el que una separación guarda en su transacción. */
function ackDelRechazo(intentId: string, error: any): SyncIntentAck {
  return {
    id: intentId,
    status: 'REJECTED',
    errorCode:
      error instanceof OrderTableTopologyChanged ? 'ORDER_TABLE_TOPOLOGY_CHANGED' : (error?.errorCode ?? error?.code ?? 'BUSINESS_RULE'),
    message: error?.message ?? 'Regla de negocio rechazó el intent',
    // Sólo los errores de dominio (`AppError`) llevan `details` de contrato; el de Prisma no es contrato.
    ...(error instanceof AppError && error.details !== undefined ? { details: error.details } : {}),
  }
}

/**
 * hz:bfdfe409:D1 (Codex r7 #1 de la publicación): un descuento (y, desde D3, una cortesía) encolados sin red que llegan mientras la
 * terminal cobra ESA cuenta esperan (RETRY) en vez de ir a cuarentena: el cobro termina solo en segundos y, al reintentar, entran
 * o chocan con el abono (`CUENTA_CON_ABONO`). Antes de D1 el descuento entraba; con la cuarentena, «Pagar» de la mesa se trababa en
 * ANDROID hasta que un gerente la resolvía. Tope: un RETRY pausa el carril entero del aparato, así que si la solicitud que frena
 * lleva 5 min o más (la alarma de «aprobado, por registrar»), cuarentena como antes. Si no se puede medir, también.
 */
// D3 (Codex r5 #5): también la ronda, los comensales, separar y juntar, que desde D3 contestan el mismo 409 con la terminal cobrando.
const TIPOS_QUE_ESPERAN_A_LA_TERMINAL: ReadonlySet<string> = new Set([
  'APPLY_DISCOUNT',
  'COMP_ORDER',
  'ADD_ITEMS',
  'UPDATE_DETAILS',
  'SPLIT_ORDER',
  'SPLIT_BY_SEAT',
  'MERGE_ORDERS',
])
const ESPERA_MAXIMA_A_LA_TERMINAL_MS = 5 * 60_000

async function esperaAlCobroDeLaTerminal({ type, payload }: SyncIntentInput, venueId: string, error: unknown): Promise<boolean> {
  if (!TIPOS_QUE_ESPERAN_A_LA_TERMINAL.has(type) || !(error instanceof AppError)) return false
  // hz:14c40593:D4: la app ya le dijo al mesero «No se pudo separar»; si se queda esperando, después se separaría sola.
  if (type === 'SPLIT_ORDER' && payload.rechazarSiCobraLaTerminal === true) return false
  if (error.code !== 'ORDER_CANCEL_BLOCKED_BY_TERMINAL_CHARGE') return false
  const requestId = (error.details as { requestId?: unknown } | undefined)?.requestId
  if (typeof requestId !== 'string') return false
  const solicitud = await prisma.terminalPaymentRequest
    .findFirst({ where: { requestId, venueId }, select: { createdAt: true } })
    .catch(() => null)
  return !!solicitud && Date.now() - solicitud.createdAt.getTime() < ESPERA_MAXIMA_A_LA_TERMINAL_MS
}

/**
 * Regla de propiedad de mesa — misma semántica que checkTableOwnership.
 *
 * `overridePermissions` espeja el de la ruta online: PAY_CASH monta el de COBRO
 * (`tables:pay-any`), todo lo demás el default. Desalinearlos significaría que el cajero
 * puede liquidar una mesa ajena con red y no puede sin ella — o al revés, que el replay
 * se salta un candado que el online sí aplica.
 */
async function assertOwnership(
  venueId: string,
  staffId: string,
  orderId: string,
  overridePermissions: readonly string[] = DEFAULT_OWNERSHIP_OVERRIDES,
): Promise<void> {
  const ajena = await mesaAjenaDe(venueId, staffId, orderId, overridePermissions)
  if (ajena) throw errorMesaAjena(ajena)
}

/**
 * 🔴 hz:6d7988af:D4 (Codex r4 #3): la identidad que la TPV pone en la llave de su POST. Su cola manda el SERIAL como `deviceId`,
 * pero la llave pide un UUID, así que la TPV usa `UUID.nameUUIDFromBytes("avoqado-tpv:<serial>")` de Java (UUID v3, MD5). Es la
 * misma cuenta, byte por byte; el vector de la prueba salió de Java.
 */
export function uuidDeLaTpv(serial: string): string {
  return uuidV3(`avoqado-tpv:${serial}`)
}

function uuidV3(texto: string): string {
  const b = createHash('md5').update(texto, 'utf8').digest()
  b[6] = (b[6] & 0x0f) | 0x30
  b[8] = (b[8] & 0x3f) | 0x80
  const h = b.toString('hex')
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`
}

/** La identidad del aparato en la llave de su POST: ANDROID manda su UUID en los dos lados; la TPV encola con su serial (Codex r4 #3). */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const aparatoDeLaLlave = (deviceId: string) => (UUID.test(deviceId) ? deviceId.toLowerCase() : uuidDeLaTpv(deviceId))
/**
 * La llave del recibo: el id del intent, que ANDROID y la TPV crean igual que la de su POST (un UUID). Un id con otro formato (la
 * API acepta hasta 64 caracteres) nunca tuvo POST con su llave y con `http:v1:` delante no cabría en la columna (Codex r7 #5: RETRY
 * para siempre, frenando la cola): se usa un UUID fijo derivado de él, distinto para cada id.
 */
const llaveDelIntent = (id: string) => (UUID.test(id) ? id.toLowerCase() : uuidV3(`avoqado-intent:${id}`))

/** ¿La regla de propiedad de mesa le prohíbe a quien encoló tocar las mesas de otro? (la mesa se lee dentro del recibo). */
async function soloPuedeTocarSusMesas(venueId: string, staffId: string): Promise<boolean> {
  return (
    (await isTableOwnershipEnforced(venueId)) &&
    !(await staffCanManageAllTables(staffId, venueId, undefined, undefined, DEFAULT_OWNERSHIP_OVERRIDES))
  )
}

/** El ack de un recibo que no aplicó (sigue en curso o se rechazó); null si aplicó. */
function ackDelReciboNoAplicado(intent: SyncIntentInput, reply: OperationReply): SyncIntentAck | null {
  if (reply.kind === 'RETRY')
    return {
      id: intent.id,
      status: 'RETRY',
      errorCode: reply.code,
      message: 'La operación sigue procesándose. Reintenta en unos segundos.',
    }
  if (reply.envelope.outcome !== 'REJECTED') return null
  const { code, message, details } = reply.envelope.rejection
  // Sin código propio, la cola siempre ha dicho BUSINESS_RULE (lo mismo que el `catch` de `applyIntent`).
  const errorCode = code === 'OPERATION_REJECTED' ? 'BUSINESS_RULE' : code
  return { id: intent.id, status: 'REJECTED', errorCode, message, ...(details ? { details } : {}) }
}

function errorMesaAjena(ajena: { ownerName: string }): Error {
  const err: any = new Error(`Solo ${ajena.ownerName} puede modificar esta mesa`)
  err.errorCode = 'TABLE_OWNED_BY_OTHER'
  return err
}

/** El dueño de la mesa cuando la regla de propiedad le prohíbe a `staffId` tocarla; null si no aplica o puede. */
async function mesaAjenaDe(
  venueId: string,
  staffId: string,
  orderId: string,
  overridePermissions: readonly string[],
): Promise<{ ownerId: string; ownerName: string } | null> {
  if (!(await isTableOwnershipEnforced(venueId))) return null
  const order = await prisma.order.findFirst({
    where: { id: orderId, venueId },
    select: { tableId: true, servedById: true, servedBy: { select: { firstName: true, lastName: true } } },
  })
  if (!order || !order.tableId) return null // mostrador — la regla no aplica
  if (!order.servedById || order.servedById === staffId) return null
  if (await staffCanManageAllTables(staffId, venueId, undefined, undefined, overridePermissions)) return null
  const ownerName = order.servedBy ? `${order.servedBy.firstName} ${order.servedBy.lastName}`.trim() : 'otro mesero'
  return { ownerId: order.servedById, ownerName }
}

async function assertTableService(venueId: string): Promise<void> {
  const access = await hasFeatureAccess(venueId, 'TABLE_SERVICE')
  if (!access.hasAccess) {
    // Planes libres B2-S2 (Codex b3 r2 #3): el plan que trae las mesas; apagado o con la v1, el texto de siempre («PRO»).
    const err: any = new Error(
      await fraseDelCandado('TABLE_SERVICE', venueId, {
        conPlan: plan => `El servicio de mesas requiere el plan ${plan === 'Pro' ? 'PRO' : plan}`,
        retirada: 'El servicio de mesas ya no se incluye en los planes',
        escribenos: 'El servicio de mesas no viene en tu plan. Escríbenos para agregarlo',
      }),
    )
    err.errorCode = 'FEATURE_LOCKED'
    throw err
  }
}

/**
 * El MISMO candado que la ruta online del catálogo (checkFeatureAccess
 * PROMOTIONS en mobile.routes): sincronizar NO es puerta trasera — un venue
 * degradado a FREE no aplica promos por el canal offline aunque su outbox
 * traiga intents con promotionRef.
 */
async function assertPromotionsFeature(venueId: string): Promise<void> {
  const access = await hasFeatureAccess(venueId, 'PROMOTIONS')
  if (!access.hasAccess) {
    const err: any = new Error(
      await fraseDelCandado('PROMOTIONS', venueId, {
        conPlan: plan => `Las promociones requieren el plan ${plan === 'Pro' ? 'PRO' : plan}`,
        retirada: 'Las promociones ya no se incluyen en los planes',
        escribenos: 'Las promociones no vienen en tu plan. Escríbenos para agregarlas',
      }),
    )
    err.errorCode = 'FEATURE_LOCKED'
    throw err
  }
}

/** Una cuenta que llegó en menos de esto desde que la abrieron nadie la ha cobrado sin red: la terminal espera su acuse hasta 10 s. */
const RECIEN_ABIERTA_MS = 15_000

/**
 * hz:9a3fa1e1:D4: la TPV abre la barra por la cola también con red, y la cola no pone el cargo automático por comensales, porque puede traer
 * algo ya cobrado sin él (Codex r6). Si acaba de abrirse, lo lleva como una mesa abierta con red (`openTable` del controller): sin tumbar
 * la apertura si falla. Devuelve la versión con la que queda la cuenta.
 */
async function cargoDeUnaCuentaRecienAbierta(
  venueId: string,
  order: { id: string; version?: number | null },
  edadMs: unknown,
): Promise<number> {
  const version = order.version ?? 1
  if (typeof edadMs !== 'number' || !(edadMs >= 0 && edadMs < RECIEN_ABIERTA_MS)) return version
  try {
    const { syncAutomaticServiceCharges } = await import('./service-charge.mobile.service')
    if (!(await syncAutomaticServiceCharges(venueId, order.id))) return version
    return (await prisma.order.findUnique({ where: { id: order.id, venueId }, select: { version: true } }))?.version ?? version
  } catch (error: any) {
    logger.warn(`[SYNC] La cuenta ${order.id} quedó abierta sin revisar su cargo por grupo: ${error.message}`)
    return version
  }
}

/**
 * OPEN_TABLE — payload: { tableId, covers?, localOrderId, customerName?, visitaNueva?, cashDrawerSessionId? }
 * Reutiliza assignTable (misma función que la ruta online): reusa la orden
 * activa de la mesa o crea una nueva. El ack mapea localOrderId → orderId.
 */
async function applyOpenTable(
  venueId: string,
  staffId: string,
  intent: SyncIntentInput,
  localRefMap: Map<string, string>,
  dejarHuella?: DejarHuella,
  deviceId?: string,
  pin?: PinDeLaCola,
): Promise<SyncIntentAck> {
  // D93: la hora del aparato al abrir la mesa, SIN el recorte al futuro de `abiertaSinRedEn` (Codex r2 #1), acotada a 24 h antes de
  // ahora. Sólo para reportes: la cuenta que NACE la guarda en la misma transacción (`huellaYNota`).
  const horaRealDeLaMesa = horaRealDelAparato({ isOfflineReplay: true, createdAtLocal: intent.createdAtLocal }, llegadaDeLaPeticion())
  await assertTableService(venueId)
  const tableId = String(intent.payload.tableId ?? '')
  const covers = comensalesDe(intent.payload.covers)
  const localOrderId = typeof intent.payload.localOrderId === 'string' ? intent.payload.localOrderId : null
  if (!tableId) {
    return { id: intent.id, status: 'REJECTED', errorCode: 'INVALID_PAYLOAD', message: 'OPEN_TABLE requiere tableId' }
  }
  // Cuenta con nombre (fichas de barra): «Nombre de la cuenta», recortado, de 1 a 30.
  let customerName: string | undefined
  try {
    customerName = nombreDeCuentaDe(intent.payload.customerName)
  } catch (error: any) {
    return { id: intent.id, status: 'REJECTED', errorCode: 'INVALID_PAYLOAD', message: `OPEN_TABLE: ${error.message}` }
  }
  // S3: la caja en que el aparato abrió la mesa sin red (misma forma que en PAY_CASH).
  const cajaDeLaMesa = intent.payload.cashDrawerSessionId
  if (
    cajaDeLaMesa !== undefined &&
    cajaDeLaMesa !== null &&
    cajaDeLaMesa !== '' &&
    (typeof cajaDeLaMesa !== 'string' || cajaDeLaMesa.length > 64)
  ) {
    return {
      id: intent.id,
      status: 'REJECTED',
      errorCode: 'INVALID_PAYLOAD',
      message: 'OPEN_TABLE: cashDrawerSessionId debe ser texto de hasta 64 caracteres',
    }
  }

  // D51 (hz:8024bc1c:D51): la hora en que el aparato abrió la mesa sin red. Con ella, una cuenta que nació DESPUÉS en esa mesa no se
  // adopta: lo de este aparato nace en su propia cuenta junto a ella. Sólo se recorta el futuro (un reloj adelantado = como hoy); el
  // piso de 24 h de `clampSoldAt` NO, porque convertiría en «anterior» una cuenta posterior tras un día sin red (Codex r1 #2).
  const horaLocal = intent.createdAtLocal === undefined || intent.createdAtLocal === null ? NaN : new Date(intent.createdAtLocal).getTime()
  const abiertaSinRedEn = Number.isFinite(horaLocal) ? new Date(Math.min(horaLocal, Date.now())) : undefined
  const caja = typeof cajaDeLaMesa === 'string' && cajaDeLaMesa !== '' ? { cashDrawerSessionId: cajaDeLaMesa } : undefined
  // D8 (hz:033d44ca:D8): el aparato soltó sin red esta mesa tras cobrar su cuenta y abrió otra visita por su cola. Sólo `true` cuenta;
  // cualquier otro valor se ignora (nunca se rechaza: detrás puede haber efectivo ya cobrado). Sólo con la hora sin red (regla D51).
  // Fichas de barra: con la hora, assignTable nunca adopta en una ficha aunque no venga `visitaNueva` (el POS siempre manda la hora).
  const visitaNueva = intent.payload.visitaNueva === true && !!abiertaSinRedEn

  // Propiedad de mesa: abrir una mesa ocupada por otro reutilizaría su orden.
  // D71 (hz:8024bc1c:D71, founder 13-nov-2026: «A, cuenta propia»): con la hora de la apertura sin red ya no se rechaza (el efectivo
  // ya cobrado quedaba en cuarentena sin cuenta): assignTable sólo adopta cuentas de este mesero y la suya nace junto a la del otro,
  // con nota. Sin la hora (petición a mano), el rechazo de hoy.
  const propiedadDeMesa = await isTableOwnershipEnforced(venueId)
  const soloCuentasDe = propiedadDeMesa && !(await staffCanManageAllTables(staffId, venueId)) ? staffId : undefined
  if (soloCuentasDe && !abiertaSinRedEn) {
    const foreign = await prisma.order.findFirst({
      where: { venueId, tableId, status: { notIn: ['COMPLETED', 'CANCELLED', 'DELETED'] }, servedById: { not: staffId } },
      select: { servedBy: { select: { firstName: true, lastName: true } } },
    })
    if (foreign) {
      const ownerName = foreign.servedBy ? `${foreign.servedBy.firstName} ${foreign.servedBy.lastName}`.trim() : 'otro mesero'
      return {
        id: intent.id,
        status: 'REJECTED',
        errorCode: 'TABLE_OWNED_BY_OTHER',
        message: `Solo ${ownerName} puede modificar esta mesa`,
      }
    }
  }

  // Permisos 4e-5 (hz:1c2e2347:D7): lo último de la transacción que abre la cuenta, también si la mesa ya tenía una: la huella y, con PIN,
  // su gasto. Con PIN va siempre, aunque la reserva no lleve huella.
  const alAdmitir: Parameters<typeof tableService.assignTable>[5] =
    dejarHuella || pin
      ? async (tx, admitida) => {
          await dejarHuella?.(tx, admitida)
          if (pin)
            await gastarPinDeLaColaEnTx(tx, {
              venueId,
              staffId,
              pin,
              orderId: admitida.orderId,
              localOrderId: localOrderId!,
              intentId: intent.id,
            })
        }
      : undefined
  // La nota de la cuenta aparte va dentro de la transacción de assignTable (bajo el candado de la mesa; Codex r1 #3): una caída
  // después del commit no la pierde. D71: nombra cuáles de las otras cuentas son de otro mesero (Codex r2 #2 rechazaba aquí; ya no
  // hace falta: assignTable nunca adopta una cuenta ajena con `soloCuentasDe`).
  const huellaYNota: Parameters<typeof tableService.assignTable>[5] = async (tx, admitida) => {
    if (admitida.isNewOrder && horaRealDeLaMesa) {
      await tx.order.update({ where: { id: admitida.orderId }, data: { clientCreatedAt: horaRealDeLaMesa } })
    }
    if (admitida.otrasCuentas?.length) {
      const cuentasDeOtroMesero = soloCuentasDe
        ? (
            await tx.order.findMany({
              where: { venueId, id: { in: admitida.otrasCuentas }, servedById: { not: staffId } },
              select: { id: true },
              take: admitida.otrasCuentas.length,
            })
          ).map(o => o.id)
        : []
      await writeLegacyActivityAuditTx(tx, {
        staffId,
        venueId,
        action: 'MESA_SIN_RED_EN_CUENTA_APARTE',
        entity: 'Order',
        entityId: admitida.orderId,
        data: {
          tableId,
          otrasCuentas: admitida.otrasCuentas,
          localOrderId,
          intentId: intent.id,
          // D75b: con él, el «Liberar mesa» de una app vieja (sólo la mesa) encuentra la cuenta aparte de ESTE aparato.
          deviceId: deviceId ?? null,
          abiertaSinRedEn: abiertaSinRedEn?.toISOString() ?? null,
          // D8: el aparato la abrió como visita nueva tras soltar sin red la cuenta anterior.
          ...(visitaNueva ? { visitaNueva: true } : {}),
          ...(cuentasDeOtroMesero.length ? { cuentasDeOtroMesero } : {}),
        },
      })
    }
    await alAdmitir?.(tx, admitida)
  }
  // Sin caja, hora ni nombre, la llamada de hoy byte a byte (sin un séptimo argumento): los opcionales vacíos del final
  // no se mandan.
  const { order, isNewOrder } = abiertaSinRedEn
    ? await tableService.assignTable(
        venueId,
        tableId,
        staffId,
        covers,
        undefined,
        huellaYNota,
        caja,
        abiertaSinRedEn,
        // D71: sin propiedad de mesa (o con permiso de mesas ajenas), la llamada de D51 (ocho argumentos). D8: la visita nueva, el
        // décimo (con el noveno aunque no haya propiedad de mesa). El nombre, el undécimo.
        ...(sinVaciosAlFinal([soloCuentasDe, visitaNueva || undefined, customerName]) as [string?, boolean?, string?]),
      )
    : await tableService.assignTable(
        venueId,
        tableId,
        staffId,
        covers,
        undefined,
        alAdmitir,
        ...(sinVaciosAlFinal([caja, undefined, undefined, undefined, customerName]) as [
          { cashDrawerSessionId: string }?,
          Date?,
          string?,
          boolean?,
          string?,
        ]),
      )
  if (localOrderId) localRefMap.set(localOrderId, order.id)
  const version = isNewOrder ? await cargoDeUnaCuentaRecienAbierta(venueId, order, intent.edadMs) : ((order as any).version ?? 1)
  return {
    id: intent.id,
    status: 'ACKED',
    result: {
      orderId: order.id,
      orderNumber: (order as any).orderNumber ?? null,
      version,
      isNewOrder,
      ...(localOrderId ? { localOrderId } : {}),
    },
  }
}

/** Quita los `undefined` del final: los opcionales que no aplican no se mandan (la llamada de antes queda igual). */
function sinVaciosAlFinal(args: unknown[]): unknown[] {
  let n = args.length
  while (n > 0 && args[n - 1] === undefined) n--
  return args.slice(0, n)
}

/** Un id del SERVIDOR es cuid v1 (25 caracteres, empieza con `c`); el id local del POS no (UUID). */
const ID_DEL_SERVIDOR = /^c[a-z0-9]{24}$/

/**
 * Ola 5 (r9 #3): un POS que manda el id provisional en el campo DIRECTO (`orderId`/`sourceOrderId`). Si ese id es el local de una
 * apertura ya confirmada (en este lote o en uno anterior), se traduce igual que el campo local; si no, se usa tal cual.
 */
async function traducirIdDirecto(venueId: string, id: string, localRefMap: Map<string, string>): Promise<string> {
  const mapeado = localRefMap.get(id)
  // 9-j.2: el acuse repetido del efectivo de una separación rechazada apunta su llave a la original; no es otro nombre de ella.
  if (mapeado && !(await esLlaveCerrada(venueId, id))) return mapeado
  if (ID_DEL_SERVIDOR.test(id)) return id
  const prior = await prisma.posSyncIntent.findFirst({
    where: { venueId, localRef: id, status: 'ACKED', type: 'OPEN_TABLE' },
    orderBy: { createdAt: 'desc' },
    select: { resultJson: true },
  })
  const orderId = (prior?.resultJson as Record<string, unknown> | null | undefined)?.orderId
  if (typeof orderId !== 'string') return id
  localRefMap.set(id, orderId)
  return orderId
}

/**
 * Ola 5 (r9 #3 y #6): la cuenta de una referencia con sus dos campos (directo y local), para anular y unir. Los dos se traducen; si
 * nombran cuentas DISTINTAS ⇒ `choque` (quien llama rechaza INVALID_PAYLOAD), nunca se elige uno en silencio.
 */
async function resolverCuenta(
  venueId: string,
  directo: unknown,
  local: unknown,
  localRefMap: Map<string, string>,
): Promise<{ id: string | null; choque: boolean }> {
  const dir = typeof directo === 'string' && directo.length > 0 ? directo : null
  const loc = typeof local === 'string' && local.length > 0 ? local : null
  const porLocal = loc ? await resolveOrderId(venueId, { localOrderId: loc }, localRefMap) : null
  const porDirecto = dir ? await traducirIdDirecto(venueId, dir, localRefMap) : null
  // Ola 6 (r10): un local que no es alias de nada se compara tal cual (puede ser un id real): si no es la misma cuenta, choque.
  return { id: porLocal ?? porDirecto, choque: Boolean(loc && porDirecto && (porLocal ?? loc) !== porDirecto) }
}

/** Resuelve el orderId real: id de server directo, o localOrderId vía mapa/BD. */
async function resolveOrderId(venueId: string, payload: Record<string, unknown>, localRefMap: Map<string, string>): Promise<string | null> {
  const direct = typeof payload.orderId === 'string' && payload.orderId.length > 0 ? payload.orderId : null
  const localRef = typeof payload.localOrderId === 'string' && payload.localOrderId.length > 0 ? payload.localOrderId : null
  if (direct && !localRef) return direct
  if (localRef) {
    // 9-j.2: la llave de una separación nombra la cuenta que nació con ella, o ninguna: nunca la original, aunque su efectivo haya caído
    // ahí. Va antes del mapa y de los acuses, que sí guardan ese alias.
    const desenlace = await desenlaceDeLaLlave(prisma, venueId, localRef)
    if (desenlace) return 'aplicada' in desenlace ? desenlace.aplicada.newOrderId : null
    const mapped = localRefMap.get(localRef)
    if (mapped) return mapped
    // Replay en request separado: buscar el OPEN_TABLE ya ackeado. D75: desde ANDROID D75 un CLEAR_TABLE también lleva la cuenta
    // local, pero su ACK no la nombra (`result` sin `orderId`): si fuera el más reciente taparía la cuenta para lo que llegue después.
    const prior = await prisma.posSyncIntent.findFirst({
      where: { venueId, localRef, status: 'ACKED', type: { notIn: ['HTTP_OP_V1', 'CLEAR_TABLE'] } },
      orderBy: { createdAt: 'desc' },
      select: { resultJson: true },
    })
    const orderId = (prior?.resultJson as Record<string, unknown> | null)?.orderId
    if (typeof orderId === 'string') {
      localRefMap.set(localRef, orderId)
      return orderId
    }

    // 🔴 Cheques NACIDOS de un split (bug encontrado en pruebas E2E 2026-07-25).
    // `PosSyncIntent.localRef` guarda SOLO el localOrderId del payload — o sea la
    // orden ORIGEN. El id local del cheque NUEVO vive dentro del resultJson, así
    // que un cobro que llegue en OTRA petición no lo encontraba y se rechazaba
    // con INVALID_PAYLOAD: efectivo cobrado sin dónde registrarlo.
    // Se busca por contención de JSON, que cubre las dos formas:
    //   SPLIT_ORDER   → { newLocalOrderId, createdOrderId }
    //   SPLIT_BY_SEAT → { created: [{ seat, orderId, localOrderId }] }
    const fromSplit = await resolveFromSplitResult(venueId, localRef)
    if (fromSplit) {
      localRefMap.set(localRef, fromSplit)
      return fromSplit
    }

    return direct // último recurso: el id directo si venía
  }
  return null
}

/**
 * Busca un cheque creado por un split cuyo id LOCAL sea [localRef].
 *
 * Va por SQL crudo a propósito: el filtro de JSON de Prisma no sabe mirar dentro
 * de objetos anidados en un array (el caso de SPLIT_BY_SEAT), y el operador de
 * contención `@>` de Postgres sí, con la misma consulta para ambas formas.
 */
async function resolveFromSplitResult(venueId: string, localRef: string): Promise<string | null> {
  const rows = await prisma.$queryRaw<Array<{ resultJson: unknown }>>`
    SELECT "resultJson"
    FROM "PosSyncIntent"
    WHERE "venueId" = ${venueId}
      AND status = 'ACKED'
      AND type IN ('SPLIT_ORDER', 'SPLIT_BY_SEAT')
      AND (
        "resultJson" ->> 'newLocalOrderId' = ${localRef}
        OR "resultJson" -> 'created' @> ${JSON.stringify([{ localOrderId: localRef }])}::jsonb
      )
    ORDER BY "createdAt" DESC
    LIMIT 1
  `
  const result = rows[0]?.resultJson as Record<string, unknown> | undefined
  if (!result) return null

  // SPLIT_ORDER: un solo cheque nuevo.
  if (result.newLocalOrderId === localRef && typeof result.createdOrderId === 'string') {
    return result.createdOrderId
  }
  // SPLIT_BY_SEAT: hay que sacar el del asiento que corresponde.
  const created = Array.isArray(result.created) ? (result.created as Array<Record<string, unknown>>) : []
  const match = created.find(c => c.localOrderId === localRef)
  return typeof match?.orderId === 'string' ? match.orderId : null
}

/** Cuántas separaciones rechazadas seguidas se recorren para llegar a la cuenta original. Sólo evita un ciclo: cada una es un toque. */
const SEPARACIONES_SEGUIDAS_MAX = 50

/**
 * hz:cf2c4372:D4 (R6-8): de qué cuenta es el efectivo (o la ronda) que sólo sabe la llave de una separación. Ya separada ⇒ la nueva;
 * separándose ⇒ se espera; rechazada ⇒ donde estén hoy juntos los productos que pedía (S13: otro aparato pudo separarlos con otra llave)
 * o, si no lo están, la original: el dinero que ya está en el cajón nunca se descarta, y el de más lo abre el vigilante.
 * Si la original también iba a nacer de una separación rechazada, se sigue con la suya, hasta `SEPARACIONES_SEGUIDAS_MAX`. null = no
 * viene de separar, o la cadena no llega a una cuenta: el rechazo visible de siempre.
 *
 * Con la llave tomada: si la llamada directa va a media transacción, se espera su resultado en vez de rechazar un cobro ya hecho.
 */
async function cuentaDeLaLlave(
  venueId: string,
  llaveDelCobro: string,
  localRefMap: Map<string, string>,
): Promise<{ orderId: string } | { enCurso: true } | null> {
  let llave = llaveDelCobro
  let itemRefs: unknown
  for (let salto = 0; salto < SEPARACIONES_SEGUIDAS_MAX; salto += 1) {
    const desenlace = await withDeadlockRetry(
      async tx => {
        await tomarLlaveDeSeparar(tx, venueId, llave)
        return desenlaceDeLaLlave(tx, venueId, llave)
      },
      { etiqueta: 'cuentaDeLaLlave', ...ORDER_LOCK_WAIT_BUDGET },
    )
    if (!desenlace || 'enCurso' in desenlace) return desenlace
    if ('aplicada' in desenlace) return { orderId: desenlace.aplicada.newOrderId }
    const { origenOrderId, origenLocalRef } = desenlace.cerrada
    if (salto === 0) itemRefs = desenlace.cerrada.itemRefs // los de SU separación, no los de la que iba antes
    const original = await resolveOrderId(venueId, { orderId: origenOrderId, localOrderId: origenLocalRef }, localRefMap)
    if (original) return { orderId: (await dondeEstanJuntos(prisma, venueId, itemRefs, original)) ?? original }
    if (!origenLocalRef) return null
    llave = origenLocalRef
  }
  return null
}

/**
 * La cuenta de un efectivo o de una ronda: la que nombra o, si sólo trae la llave de una separación, la de `cuentaDeLaLlave`. Sólo esos
 * dos caen en la original de una separación rechazada (9-j.1); las demás operaciones se rechazan (9-k). `quedoEn` (S7): si esa cuenta
 * se juntó con otra mientras viajaban, dónde están hoy sus productos.
 */
async function cuentaDelCobroODeLaRonda(
  venueId: string,
  intent: SyncIntentInput,
  localRefMap: Map<string, string>,
): Promise<{ orderId: string | null; quedoEn: Awaited<ReturnType<typeof cuentaDeLoQueYaPaso>> } | { espera: SyncIntentAck }> {
  let orderId = await resolveOrderId(venueId, intent.payload, localRefMap)
  if (!orderId && typeof intent.payload.localOrderId === 'string') {
    const deLaLlave = await cuentaDeLaLlave(venueId, intent.payload.localOrderId, localRefMap)
    if (deLaLlave && 'enCurso' in deLaLlave) {
      return {
        espera: {
          id: intent.id,
          status: 'RETRY',
          errorCode: 'SEPARACION_EN_CURSO',
          message: 'La cuenta todavía se está separando. Se registra en unos segundos.',
        },
      }
    }
    orderId = deLaLlave?.orderId ?? null
  }
  const cuenta =
    orderId && (await prisma.order.findUnique({ where: { id: orderId, venueId }, select: { id: true, mergedIntoOrderId: true } }))
  return { orderId, quedoEn: cuenta ? await cuentaDeLoQueYaPaso(prisma, venueId, cuenta, intent.id) : null }
}

const OFFLINE_GRACE_MS = 24 * 60 * 60 * 1000

/**
 * Cuándo se vendió de verdad, sin dejar que el reloj del cliente mande solo.
 *
 * 🔴 Si el POS vende a las 19:59 sin red y sincroniza a las 20:30, evaluar la
 * vigencia contra "ahora" tumbaría el precio de una venta ya entregada. Pero
 * confiar ciegamente en `createdAtLocal` deja mover el reloj para revivir una
 * promoción vencida. Se acota a `[sync − 24h, sync]`: una venta legítima de
 * más temprano el mismo día se honra, y un reloj movido más no compra nada.
 *
 * Acepta el epoch ms del outbox (`SyncIntentInput.createdAtLocal`) o un ISO
 * string de clientes que manden la fecha en el payload.
 */
export function clampSoldAt(createdAtLocal: string | number | undefined, syncAt: Date): Date {
  const parsed = createdAtLocal !== undefined && createdAtLocal !== null ? new Date(createdAtLocal) : null
  if (!parsed || Number.isNaN(parsed.getTime())) return syncAt

  const floor = syncAt.getTime() - OFFLINE_GRACE_MS
  return new Date(Math.min(Math.max(parsed.getTime(), floor), syncAt.getTime()))
}

/**
 * ADD_ITEMS — payload: { orderId | localOrderId, items: AddOrderItemInput[] }
 * Ronda nueva (asNewRound=true, semántica Square). La versión optimista se lee
 * del server AL APLICAR: el orden lo garantiza el FIFO por dispositivo, no el
 * baseVersion viejo del cliente offline (evitaría 409 fantasma en todo replay).
 *
 * `items[].promotionRef` es OPCIONAL: un item que lo traiga NO pasa por el alta
 * normal — su precio lo resuelve el server desde la definición de la promoción,
 * dentro de la MISMA transacción de la ronda (hz:5bda0b30:D3). Un cliente que no
 * lo mande se comporta EXACTAMENTE igual que hoy.
 */
async function applyAddItems(
  venueId: string,
  staffId: string,
  intent: SyncIntentInput,
  localRefMap: Map<string, string>,
  dejarHuella?: DejarHuella,
  deviceId?: string,
): Promise<SyncIntentAck> {
  await assertTableService(venueId)
  const cuenta = await cuentaDelCobroODeLaRonda(venueId, intent, localRefMap)
  if ('espera' in cuenta) return cuenta.espera
  const { orderId } = cuenta
  const items = Array.isArray(intent.payload.items) ? (intent.payload.items as any[]) : []
  if (!orderId || items.length === 0) {
    return { id: intent.id, status: 'REJECTED', errorCode: 'INVALID_PAYLOAD', message: 'ADD_ITEMS requiere orderId/localOrderId e items' }
  }
  // Las líneas con promotionRef no llevan cantidades propias — las define el
  // server desde la promoción — así que la validación de líneas aplica sólo a
  // las normales.
  const invalidReason = invalidAddItemsReason(items.filter(it => !it.promotionRef))
  if (invalidReason) {
    return { id: intent.id, status: 'REJECTED', errorCode: 'INVALID_PAYLOAD', message: invalidReason }
  }
  // Y las de promoción tienen su propia validación, idéntica a la online. Es
  // rechazo de NEGOCIO permanente (REJECTED → cuarentena visible), nunca RETRY:
  // reintentar el mismo payload malo daría exactamente el mismo resultado.
  const invalidPromoReason = invalidPromotionLinesReason(items.filter(it => it.promotionRef))
  if (invalidPromoReason) {
    return { id: intent.id, status: 'REJECTED', errorCode: 'INVALID_PAYLOAD', message: invalidPromoReason }
  }
  if (cuenta.quedoEn) {
    // S7: la cuenta se juntó mientras la ronda viajaba. Si ya estaba guardada, el acuse de siempre; si no, entra donde están sus
    // productos con las reglas de ESA cuenta (dueño de la mesa, ya cobrada…). La respuesta nombra la que pidió el aparato, como D7.
    const yaEstaba = await ackSiLaRondaYaEstaba({ code: 'ORDER_CANCELLED_NO_EDIT' }, venueId, orderId, intent.id, items)
    if (yaEstaba) return yaEstaba
    const { id, orderNumber } = cuenta.quedoEn
    const alla = await applyAddItems(
      venueId,
      staffId,
      { ...intent, payload: { ...intent.payload, orderId: id, localOrderId: undefined } },
      localRefMap,
      dejarHuella && ((tx, ronda) => dejarHuella(tx, { ...ronda, cuentaOriginal: orderId })),
      deviceId,
    )
    if (alla.status !== 'ACKED') return alla
    const { version, total, cuentaAparte = { orderId: id, orderNumber, version, total }, ...resto } = alla.result ?? {}
    const pedida = await prisma.order.findFirst({ where: { id: orderId, venueId }, select: { version: true, total: true } })
    return { ...alla, result: { ...resto, orderId, version: pedida?.version, total: Number(pedida?.total ?? 0), cuentaAparte } }
  }
  try {
    await assertOwnership(venueId, staffId, orderId)
  } catch (error) {
    const yaEstaba = await ackSiLaRondaYaEstaba(error, venueId, orderId, intent.id, items)
    if (yaEstaba) return yaEstaba
    throw error
  }

  const current = await prisma.order.findFirst({
    where: { id: orderId, venueId },
    select: { version: true, status: true, total: true, paymentStatus: true, tableId: true, covers: true },
  })
  if (!current) {
    return { id: intent.id, status: 'REJECTED', errorCode: 'ORDER_NOT_FOUND', message: 'La orden ya no existe' }
  }

  // Los items con `promotionRef` NO pasan por el alta normal: su precio lo
  // resuelve el server desde la definición de la promoción (idempotente por
  // instanceId, así que el replay de este intent no duplica). Los demás siguen
  // exactamente el camino de hoy.
  const conPromocion = items.filter(it => it.promotionRef)
  const normales = items.filter(it => !it.promotionRef)

  const horaDelAparato = intent.createdAtLocal ?? (intent.payload.createdAtLocal as string | number | undefined)
  // En milisegundos para las dos reglas de abajo: `horaDeLaVenta` no lee el texto ISO que `clampSoldAt` sí acepta (Codex r3 #3).
  const enMs = typeof horaDelAparato === 'string' ? Date.parse(horaDelAparato) : NaN
  const createdAtLocal = Number.isNaN(enMs) ? horaDelAparato : enMs
  const soldAt = clampSoldAt(createdAtLocal, new Date())
  // «Se cobra el precio que vio el cliente» (hz:nube0000:na04be1d): con la hora en que se tomó la ronda, no la de su llegada.
  const llegada = llegadaDeLaPeticion()
  const precioMostrado = { horaDeLaVenta: horaDeLaVenta({ isOfflineReplay: true, createdAtLocal }, llegada), llegada, staffId }
  if (conPromocion.length > 0) {
    // Mismo candado que la ruta online del catálogo: el reducer gatea POR
    // INTENT, igual que el resto (regla offline-first del repo).
    await assertPromotionsFeature(venueId)
  }
  // 🛡️ Idempotencia de la RONDA: cada renglón lleva la llave `sync:<id del intent>:<n>`, así el reenvío de este ADD_ITEMS actualiza las
  // MISMAS filas en vez de duplicarlas (addItemsToOrder deduplica por externalId) y lo anulado no vuelve (la lápida es por llave).
  // D7 «Anular producto», decisión 1 = A acotada (founder por delegación, 20-nov): en una ronda SÓLO vale esa forma, con la llave de
  // ESTA ronda; cualquier otra (sin llave, vacía, con espacios, de un sistema externo o de otra ronda) se reemplaza por la que arma el
  // servidor (`llavesDeLaRonda`). Las apps vivas ya mandan exactamente ésa: pasa intacta. Así una etiqueta ajena ya no puede confundir
  // mesas al buscar la ronda o sus lápidas (Codex r5 #5, r6 #1-#3). Lo que llega sin llave se numera como siempre (productos entre
  // productos; combos por su lugar en la ronda): un reenvío de antes del despliegue arma las mismas llaves.
  const itemsWithKey = llavesDeLaRonda(normales, intent.id)
  // El combo viaja sólo con su referencia y el prefijo de sus componentes (`sync:<intent>:<índice>`, el que el aparato predice): su
  // precio y sus renglones los resuelve el server desde la promoción, y un campo suelto del carrito no lo vuelve un producto.
  const ronda = rondaSegura(intent.id)
  const combos = conPromocion.map(item => ({
    promotionRef: item.promotionRef,
    externalId: rondaDeLaLlave(item.externalId) === ronda ? item.externalId : `sync:${ronda}:${items.indexOf(item)}`,
  }))

  // Reenvío de una ronda con combos que YA está entera en la cuenta (la guardó la ruta con red, o un intento anterior que perdió su
  // respuesta): se contesta sin escribir, como antes contestaba cada combo `created:false`. Sin esto, una cuenta que ya se cobró
  // rechazaría una ronda que sí quedó guardada, y una reembolsada se reabriría (Codex r1 #2 de hz:5bda0b30:D3).
  if (combos.length > 0 && (await rondaYaGuardada(orderId, conPromocion, itemsWithKey))) {
    // La cuenta se relee DESPUÉS de reconocer la ronda: la lectura de arriba pudo ser de antes de que se guardara (Codex r2 #2).
    const [ahora, aparte] = await Promise.all([
      prisma.order.findFirst({ where: { id: orderId, venueId }, select: { version: true, total: true } }),
      avisoDeCuentaAparte(venueId, orderId, intent.id, items),
    ])
    return {
      id: intent.id,
      status: 'ACKED',
      result: {
        orderId,
        version: ahora?.version ?? current.version,
        total: Number(ahora?.total ?? current.total ?? 0),
        ...(aparte ? { cuentaAparte: aparte } : {}),
      },
    }
  }

  // D7 (hz:033d44ca:D7, founder 16-nov-2026: «A, cuenta aparte»): la cuenta de MESA ya está cobrada (otra caja la cobró mientras este
  // aparato no tenía red). Antes se rechazaba («Cannot add items to a paid order») y lo servido nunca se cobraba. Ahora la ronda cae
  // en una cuenta aparte de la misma mesa, por cobrar y con nota; la cobrada no se toca. Si la caja cobra ENTRE esta lectura y la
  // transacción de la ronda, la versión ya cambió: VERSION_CONFLICT → RETRY, y el reintento llega aquí.
  if (current.paymentStatus === 'PAID' && current.tableId) {
    return await aplicarRondaTardia({
      venueId,
      staffId,
      deviceId,
      intent,
      items,
      original: { id: orderId, version: current.version, total: current.total, tableId: current.tableId, covers: current.covers },
      conPromocion,
      itemsWithKey,
      combos,
      soldAt,
      precioMostrado,
      dejarHuella,
    })
  }

  // 🔴 hz:5bda0b30:D3 (Codex r4 F1–F4 de cocina-avisos-perdidos): la ronda ENTERA —combos y productos— es UNA transacción, la misma
  // de la ronda con red (`addItemsToOrder`): combos idempotentes por instanceId, productos por su llave, totales y versión una vez,
  // la marca de cocina en su CAS (decidida con la cuenta bajo su candado) y la huella adentro. Antes cada combo commiteaba aparte:
  // una caída a la mitad dejaba combos sin aviso a cocina y lo que faltaba nunca llegaba (la ronda no se retomaba), y el barrido
  // podía cocinar un combo que la compensación borraba después. Si falla, la transacción revierte entera y no queda nada que
  // compensar: ni un combo ajeno que borrar (el de un ejecutor que ganó la retoma, Codex r1 #1) ni una comanda de algo borrado.
  // La hora de venta acotada viaja sólo con combos.
  let updated: Awaited<ReturnType<typeof orderTpvService.addItemsToOrder>>
  try {
    updated = await orderTpvService.addItemsToOrder(
      venueId,
      orderId,
      [...combos, ...itemsWithKey],
      current.version,
      true,
      dejarHuella ? (tx, ronda) => dejarHuella(tx, ronda) : undefined,
      combos.length > 0 ? soldAt : undefined,
      // D3 (Codex r10, hz:bfdfe409:D3): la cola NO sincroniza el cargo automático por comensales. La tablet, sin red, cobra sólo
      // productos; agregarlo al reproducir dejaba «Por pagar» en una mesa ya cobrada (como Square: lo cobrado sin red manda). El
      // cargo viejo que esto conserva en una ronda durante un cobro queda como en develop (deuda conocida del cargo automático).
      // La réplica que no trae nada nuevo la reconoce el escritor, con la cuenta bloqueada (Codex r13).
      { precioMostrado },
    )
  } catch (error) {
    // La cuenta se canceló o se juntó en otra (también entre la lectura de arriba y la transacción): hz:ad478f92:D2.
    const yaEstaba = await ackSiLaRondaYaEstaba(error, venueId, orderId, intent.id, items)
    if (yaEstaba) return yaEstaba
    // S7: se juntó justo entre las dos: la segunda vuelta ya la lee juntada y sigue a sus productos.
    if ((error as any)?.code === 'ORDER_CANCELLED_NO_EDIT') {
      const ahora = await cuentaDelCobroODeLaRonda(venueId, intent, localRefMap)
      if ('quedoEn' in ahora && ahora.quedoEn) return applyAddItems(venueId, staffId, intent, localRefMap, dejarHuella, deviceId)
    }
    throw error
  }
  return {
    id: intent.id,
    status: 'ACKED',
    result: {
      orderId,
      version: (updated as any).version ?? current.version + 1,
      total: Number((updated as any).total ?? 0),
      priceChanges: updated.priceChanges ?? [],
    },
  }
}

/**
 * ¿La ronda ya está ENTERA en la cuenta? Todos sus combos (por instancia) y todas sus llaves tal como las guarda la ronda: después
 * de la MISMA normalización que escribe (`normalizeAddItems`: dos importes libres iguales quedan en un renglón con la llave del
 * primero, Codex r2 #1). Si falta cualquiera —una ronda vieja de varias transacciones que dejó el combo y no todos sus productos, o
 * una llave repetida de otra ronda (Codex r3 #1)— no está guardada: sigue a la transacción de la ronda, que completa lo que falta
 * sin duplicar (combos por instancia, productos por llave).
 */
async function rondaYaGuardada(orderId: string, conPromocion: any[], normales: any[]): Promise<boolean> {
  const instancias = conPromocion.map(it => it.promotionRef?.promotionInstanceId)
  if (!instancias.every((id: unknown) => typeof id === 'string' && id.length > 0)) return false
  const unicas = [...new Set<string>(instancias)]
  const llaves = [...new Set(orderTpvService.normalizeAddItems(normales).map(it => it.externalId ?? ''))]
  if (llaves.some(llave => !llave)) return false
  const [combos, guardadas] = await Promise.all([
    prisma.orderPromotion.count({ where: { orderId, instanceId: { in: unicas } } }),
    llaves.length > 0
      ? prisma.orderItem.findMany({
          where: { orderId, externalId: { in: llaves } },
          select: { externalId: true },
          take: llaves.length * 2,
        })
      : Promise.resolve([]),
  ])
  const presentes = new Set(guardadas.map(r => r.externalId))
  return combos === unicas.length && llaves.every(llave => presentes.has(llave))
}

/**
 * hz:ad478f92:D2: el reenvío de una ronda que el SERVIDOR YA guardó (la ruta con red la escribió y se perdió su respuesta; la TPV y el
 * POS la dejan en la cola con el mismo id) no se rechaza por lo que pasó DESPUÉS con la cuenta: otra caja la juntó o la canceló
 * (`ORDER_CANCELLED_NO_EDIT`) o el gerente le pasó la mesa a otro mesero (`TABLE_OWNED_BY_OTHER`). Se confirma sin escribir, igual que
 * la huella de la cola contesta a la ronda que ella misma guardó (`ackDesdeHuella`). Antes salía en «Acciones rechazadas» y, si el
 * mesero la capturaba otra vez, se cobraba doble. Sólo esos dos rechazos y sólo con la ronda ENTERA (`rondaEnteraEnElNegocio`): una
 * ronda nueva o a medias sigue rechazada, como antes. La respuesta nombra la cuenta que el aparato conoce, con su versión y total de hoy.
 */
async function ackSiLaRondaYaEstaba(
  error: unknown,
  venueId: string,
  orderId: string,
  intentId: string,
  items: any[],
): Promise<SyncIntentAck | null> {
  const code = (error as any)?.errorCode ?? (error as any)?.code
  if (code !== 'TABLE_OWNED_BY_OTHER' && code !== 'ORDER_CANCELLED_NO_EDIT') return null
  let entera: boolean
  try {
    entera = await rondaEnteraEnElNegocio(venueId, intentId, items)
  } catch (fallo) {
    // Un tropiezo transitorio de la base se reintenta (RETRY): rechazar podría tirar una ronda que sí está. Otro fallo deja el rechazo
    // original, como antes de esta revisión.
    if (esErrorTransitorio(fallo)) throw fallo
    logger.warn(`[POS SYNC] No se pudo revisar si la ronda ${intentId} ya estaba guardada; queda el rechazo ${code}`, { venueId, orderId })
    return null
  }
  if (!entera) return null
  const [ahora, aparte] = await Promise.all([
    prisma.order.findFirst({ where: { id: orderId, venueId }, select: { version: true, total: true } }),
    avisoDeCuentaAparte(venueId, orderId, intentId, items),
  ])
  logger.info(`🔁 [POS SYNC] Ronda ${intentId} ya guardada en el negocio: se confirma sin escribir pese a ${code} (hz:ad478f92:D2)`, {
    venueId,
    orderId,
    cuentaAparte: aparte?.orderId ?? null,
  })
  return {
    id: intentId,
    status: 'ACKED',
    result: { orderId, version: ahora?.version, total: Number(ahora?.total ?? 0), ...(aparte ? { cuentaAparte: aparte } : {}) },
  }
}

/** hz:ad478f92:D2: las llaves de renglón (normalizadas como las escribe `addItemsToOrder`) y las instancias de combo de la ronda. */
function piezasDeLaRonda(intentId: string, items: any[]): { llaves: string[]; instancias: string[] } | null {
  const instancias = items.filter(it => it.promotionRef).map(it => it.promotionRef?.promotionInstanceId)
  if (!instancias.every((id: unknown) => typeof id === 'string' && id.length > 0)) return null
  const normales = llavesDeLaRonda(
    items.filter(it => !it.promotionRef),
    intentId,
  )
  const llaves = [...new Set(orderTpvService.normalizeAddItems(normales).map(it => it.externalId ?? ''))]
  if (!llaves.every(esLlaveDeRonda)) return null
  return { llaves, instancias: [...new Set<string>(instancias)] }
}

/**
 * hz:ad478f92:D2: ¿la ronda está ENTERA en el negocio? Cada llave vive en una cuenta del negocio (juntar y separar conservan la llave,
 * D29) o quedó como lápida de una anulación; y cada combo tiene su instancia en una cuenta del negocio (juntar deja la instancia en la
 * cancelada, D34). Si falta cualquiera, no lo está.
 *
 * El orden importa (Codex r1 #2): renglones y combos en UNA sentencia cada uno (una sola foto, aunque otra caja mueva el renglón entre
 * cuentas en ese momento), y las lápidas DESPUÉS. Un renglón que ya no está se anuló antes de esa lectura, y su lápida se escribe en la
 * misma transacción que lo borra: la lectura de lápidas, posterior, la ve.
 */
async function rondaEnteraEnElNegocio(venueId: string, intentId: string, items: any[]): Promise<boolean> {
  const piezas = piezasDeLaRonda(intentId, items)
  if (!piezas) return false
  const { llaves, instancias } = piezas
  // ponytail: tope de 4 copias por llave. Si se pasa, una llave puede quedar sin ver y la ronda se rechaza como antes: nunca se
  // confirma de más (Codex r2 lo comprobó).
  const [renglones, combos] = await Promise.all([
    llaves.length > 0
      ? prisma.orderItem.findMany({
          where: { externalId: { in: llaves }, order: { venueId } },
          select: { externalId: true },
          take: llaves.length * 4,
        })
      : Promise.resolve([]),
    instancias.length > 0
      ? prisma.orderPromotion.findMany({
          where: { instanceId: { in: instancias }, order: { venueId } },
          select: { instanceId: true },
          take: instancias.length * 4,
        })
      : Promise.resolve([]),
  ])
  const vivas = new Set(renglones.map(r => r.externalId))
  const faltan = llaves.filter(llave => !vivas.has(llave))
  const anuladas = faltan.length > 0 ? await orderTpvService.llavesAnuladasEnElNegocio(prisma, venueId, faltan) : new Set<string>()
  const combosVistos = new Set(combos.map(c => c.instanceId))
  return faltan.every(llave => anuladas.has(llave)) && instancias.every(instancia => combosVistos.has(instancia))
}

/**
 * hz:ad478f92:D2: el aviso de [cuentaAparteDeLaRonda] nunca cambia el desenlace de una ronda que ya está guardada: si su lectura falla
 * (también un tropiezo transitorio de la base, Codex r3 #4), se confirma sin el aviso. Reintentar frenaría la cola del aparato, con sus
 * cobros, por un dato que sólo es un aviso.
 */
async function avisoDeCuentaAparte(venueId: string, orderId: string, intentId: string, items: any[]) {
  try {
    return await cuentaAparteDeLaRonda(venueId, orderId, intentId, items)
  } catch (fallo) {
    logger.warn(`[POS SYNC] No se pudo leer dónde quedó la ronda ${intentId}; se confirma sin el aviso de cuenta aparte`, {
      venueId,
      orderId,
      error: (fallo as Error)?.message,
    })
    return null
  }
}

/**
 * hz:ad478f92:D2 (Codex r1 #3, r2 y r3): la cuenta donde quedó la ronda cuando no es la pedida (la juntaron o la separaron). Va en el ACK
 * como `cuentaAparte`, el mismo aviso de la ronda tardía (D7): ANDROID saca la ronda de «por sincronizar» y dice «La ronda quedó en la
 * cuenta aparte #… Ábrela desde el plano». Sólo si TODOS sus productos (renglones por su llave y los de cada combo, que juntar mueve
 * aunque la instancia se quede) están en UNA sola cuenta, distinta de la pedida y todavía en el plano (`ESTADOS_FUERA_DE_LA_MESA`).
 * Repartida, juntada en otra o ya cobrada, no se nombra ninguna: un folio con sólo una parte, o que ya no está en el plano, mandaría al
 * mesero a buscar (y capturar otra vez) lo que no encuentra. Cuentas y su estado en UNA sentencia: una sola foto, aunque otra caja
 * separe o junte en ese momento (Codex r3 #2).
 */
async function cuentaAparteDeLaRonda(
  venueId: string,
  orderId: string,
  intentId: string,
  items: any[],
): Promise<{ orderId: string; orderNumber: string | null; version: number; total: number } | null> {
  const piezas = piezasDeLaRonda(intentId, items)
  if (!piezas || piezas.llaves.length + piezas.instancias.length === 0) return null
  // Primero los renglones de la ronda, por sus índices (`externalId`; `instanceId` → `orderPromotionId`), y luego sus cuentas por id:
  // crece con lo que trae la ronda, no con el historial del negocio. El «o» de Prisma entre las dos tablas recorría todos los renglones
  // (EXPLAIN en una copia local, Codex r3 «capacidad»: 44 mil renglones, 28 ms; así, 0.7 ms).
  const cuentas = await prisma.$queryRaw<
    Array<{ id: string; orderNumber: string | null; version: number; total: unknown; status: string }>
  >`
    WITH donde AS MATERIALIZED (
      SELECT i."orderId" FROM "OrderItem" i WHERE i."externalId" = ANY(${piezas.llaves}::text[])
      UNION
      SELECT i."orderId" FROM "OrderItem" i JOIN "OrderPromotion" p ON p.id = i."orderPromotionId"
       WHERE p."instanceId" = ANY(${piezas.instancias}::text[])
    )
    SELECT o.id, o."orderNumber", o.version, o.total, o.status::text AS status
      FROM donde d JOIN "Order" o ON o.id = d."orderId"
     WHERE o."venueId" = ${venueId}
     LIMIT 2`
  if (cuentas.length !== 1) return null
  const [cuenta] = cuentas
  if (cuenta.id === orderId || (ESTADOS_FUERA_DE_LA_MESA as readonly string[]).includes(cuenta.status)) return null
  return { orderId: cuenta.id, orderNumber: cuenta.orderNumber ?? null, version: cuenta.version, total: Number(cuenta.total ?? 0) }
}

// ─── D7: la ronda que llega después de que otra caja cobró la mesa ─────────────────────────────────────────────────────────────
// El vínculo «cuenta cobrada → su cuenta aparte de este aparato» vive en la cuenta aparte (`rondaTardiaDeId`, `rondaTardiaAparato`,
// llave única), no en la bitácora: no caduca y tiene índice (Codex r1 #2 y #7). La nota de la bitácora queda para el registro y para
// el «Liberar mesa» de las apps viejas (D75b).

/** Nota de la bitácora de cada cuenta aparte abierta para una ronda tardía. */
const NOTA_RONDA_TARDIA = 'RONDA_TARDIA_EN_CUENTA_APARTE'

/**
 * D7: ¿esta ronda ya está guardada en ALGUNA cuenta del negocio? Puede estar en la cobrada (entró antes del cobro y su respuesta se
 * perdió) o en una cuenta que salió de ella (otra caja la separó o la movió, Codex r0 #1 y r1 #1). Con UNA de sus llaves basta: la
 * ronda se guarda entera en una sola transacción, y sus llaves (`sync:<intent>:<i>` o las del aparato; la instancia de cada combo) no
 * se repiten entre rondas. Las dos búsquedas usan índice (`OrderItem.externalId`, `OrderPromotion.instanceId`). Devuelve la cuenta.
 */
async function rondaYaEnAlgunaCuenta(venueId: string, conPromocion: any[], normales: any[]): Promise<string | null> {
  // Sólo las llaves de ESTA ronda (`sync:<id del intent>:<n>`, las armó `llavesDeLaRonda` a la entrada): nunca una etiqueta de
  // Mostrador ni de otra ronda, que sí se repiten entre cuentas (decisión 1 de D7).
  const llaves = [...new Set(llavesGuardadasDeLaRonda(normales))]
  if (llaves.length) {
    const renglon = await prisma.orderItem.findFirst({
      where: { externalId: { in: llaves }, order: { venueId } },
      select: { orderId: true },
    })
    if (renglon) return renglon.orderId
  }
  const instancias = [
    ...new Set(
      conPromocion
        .map(it => it.promotionRef?.promotionInstanceId)
        .filter((k: unknown): k is string => typeof k === 'string' && k.length > 0),
    ),
  ]
  if (instancias.length) {
    const combo = await prisma.orderPromotion.findFirst({
      where: { instanceId: { in: instancias }, order: { venueId } },
      select: { orderId: true },
    })
    if (combo) return combo.orderId
  }
  return null
}

/** Las llaves de ronda (`sync:<ronda>:<n>`) de estos renglones. A la entrada del ADD_ITEMS ya todas lo son (`llavesDeLaRonda`). */
function llavesGuardadasDeLaRonda(items: any[]): string[] {
  return items.map(it => it.externalId).filter(esLlaveDeRonda)
}

/** La llave del aparato en la cadena. Sin aparato (petición a mano) se usa el mesero, que es lo más parecido. */
const aparatoDeLaRonda = (deviceId: string | undefined, staffId: string) => deviceId || `staff:${staffId}`

/**
 * D7: la ronda va a la cuenta aparte de este aparato para la cuenta cobrada (la que todavía debe, o una nueva). Si la ronda ya está
 * en alguna cuenta, se reconoce sin escribir: nunca se duplica. El ACK nombra la cuenta que el aparato conoce (las apps viejas
 * confirman su sesión y releen el servidor) y, aparte, la cuenta nueva.
 */
async function aplicarRondaTardia(p: {
  venueId: string
  staffId: string
  deviceId?: string
  intent: SyncIntentInput
  /** Las piezas como llegaron, para nombrar dónde quedó la ronda con la misma regla que la cuenta juntada (hz:6e59ff68:D2). */
  items: any[]
  original: { id: string; version: number; total: unknown; tableId: string; covers: number | null }
  conPromocion: any[]
  itemsWithKey: any[]
  combos: any[]
  soldAt: Date
  precioMostrado: { horaDeLaVenta: Date; llegada: Date; staffId: string }
  dejarHuella?: DejarHuella
}): Promise<SyncIntentAck> {
  const { venueId, staffId, intent, original } = p
  const horaRealDeLaRonda = horaRealDelAparato({ isOfflineReplay: true, createdAtLocal: intent.createdAtLocal }, llegadaDeLaPeticion())
  const pedida = { orderId: original.id, version: original.version, total: Number(original.total ?? 0) }
  const yaEn = await rondaYaEnAlgunaCuenta(venueId, p.conPromocion, p.itemsWithKey)
  if (yaEn) {
    // hz:6e59ff68:D2: `yaEn` sólo dice que la ronda ya está guardada (una llave basta). Dónde quedó se nombra con la regla de la cuenta
    // juntada: toda en UNA cuenta distinta y todavía en el plano. Repartida (otra caja separó una parte), no se nombra ninguna.
    const aparte = yaEn === original.id ? null : await avisoDeCuentaAparte(venueId, original.id, intent.id, p.items)
    return { id: intent.id, status: 'ACKED', result: { ...pedida, ...(aparte ? { cuentaAparte: aparte } : {}) } }
  }
  // «Anular producto» (Codex r2 #1): si una de sus llaves se ANULÓ, la ronda ya entró (se guarda entera en una transacción) y después
  // la anularon: no se abre una cuenta aparte para volver a cobrar lo anulado. D29: en cualquier cuenta del negocio, no sólo en la
  // cobrada (otra caja pudo separar el renglón a otra cuenta y anularlo ahí; sin esto nacía una cuenta aparte, vacía o con lo anulado).
  const llaves = llavesGuardadasDeLaRonda(p.itemsWithKey)
  if (llaves.length && (await orderTpvService.llavesAnuladasEnElNegocio(prisma, venueId, llaves)).size > 0) {
    logger.info(`🪑 [POS SYNC] ADD_ITEMS ${intent.id}: la ronda ya estaba guardada y se anuló; no se abre cuenta aparte`)
    return { id: intent.id, status: 'ACKED', result: pedida }
  }
  const aparte = await tableService.cuentaAparteParaRondaTardia({
    venueId,
    tableId: original.tableId,
    staffId,
    covers: comensalesDe(original.covers),
    cuentaPedida: original.id,
    aparato: aparatoDeLaRonda(p.deviceId, staffId),
    // D93: la hora del aparato de la ronda (sólo reportes), validada contra la llegada de este intent; sin ella, la llamada de hoy.
    ...(horaRealDeLaRonda ? { clientCreatedAt: horaRealDeLaRonda } : {}),
    dentroDeLaTx: (tx, nueva) =>
      writeLegacyActivityAuditTx(tx, {
        staffId,
        venueId,
        action: NOTA_RONDA_TARDIA,
        entity: 'Order',
        entityId: nueva.orderId,
        data: {
          tableId: original.tableId,
          cuentaOriginal: original.id,
          deviceId: aparatoDeLaRonda(p.deviceId, staffId),
          intentId: intent.id,
          // Siempre, aunque vacío: el «Liberar mesa» de una app vieja (sólo la mesa) la reconoce como en D75b (Codex r0 #7).
          otrasCuentas: nueva.otrasCuentas,
        },
      }),
  })
  // Propiedad de mesa sobre la cuenta donde SÍ se escribe (Codex r0 #4): si un encargado le pasó la cuenta aparte a otro mesero, es
  // suya. Misma regla (y mismo momento, antes de la escritura) que la ronda de todos los días.
  if (!aparte.isNewOrder) await assertOwnership(venueId, staffId, aparte.orderId)
  logger.info(
    `🪑 [POS SYNC] ADD_ITEMS ${intent.id}: la cuenta ${original.id} ya estaba cobrada; la ronda va a la cuenta aparte ${aparte.orderId}`,
  )
  const updated = await orderTpvService.addItemsToOrder(
    venueId,
    aparte.orderId,
    [...p.combos, ...p.itemsWithKey],
    aparte.version,
    true,
    p.dejarHuella ? (tx, ronda) => p.dejarHuella!(tx, { ...ronda, cuentaOriginal: original.id }) : undefined,
    p.combos.length > 0 ? p.soldAt : undefined,
    { precioMostrado: p.precioMostrado },
  )
  return {
    id: intent.id,
    status: 'ACKED',
    result: {
      ...pedida,
      cuentaAparte: {
        orderId: aparte.orderId,
        orderNumber: (updated as any).orderNumber ?? null,
        version: (updated as any).version ?? aparte.version + 1,
        total: Number((updated as any).total ?? 0),
      },
      priceChanges: updated.priceChanges ?? [],
    },
  }
}

/**
 * D7: el cobro sin red de ESTE aparato a una cuenta que otra caja ya cobró, cuando una ronda suya ya cayó en una cuenta aparte: va a
 * la ÚLTIMA de su cadena (lo que la mesera cobró incluye esa ronda; si ya quedó saldada, lo de más se marca como sobrepago ahí, nunca
 * vuelve a la cobrada). Si el cobro de esta llave ya está en una cuenta de la cadena (reintento), ésa: el destino no depende de lo que
 * pasó después (Codex r0 #2, r1 #2). Sin cadena, o de otro aparato, null: el cobro de hoy (S1).
 * Si mientras viajaba la caja reorganizó la cuenta aparte con internet, el cobro se comporta como el de cualquier cuenta: si la separó,
 * cae en la que nombra (Codex r3); si la juntó, `payCashOrder` lo lleva a donde quedaron sus productos (S7).
 */
async function cuentaAparteDelCobroTardio(venueId: string, orderId: string, aparato: string, intentId: string): Promise<string | null> {
  const cuenta = await prisma.order.findFirst({ where: { id: orderId, venueId }, select: { paymentStatus: true } })
  if (cuenta?.paymentStatus !== 'PAID') return null
  const cadena = await tableService.cadenaDeRondaTardia(prisma, venueId, orderId, aparato)
  if (!cadena.length) return null
  const pagoDeLaLlave = await prisma.payment.findUnique({
    where: { venueId_idempotencyKey: { venueId, idempotencyKey: intentId } },
    select: { orderId: true },
  })
  if (pagoDeLaLlave && cadena.some(c => c.id === pagoDeLaLlave.orderId)) return pagoDeLaLlave.orderId
  // Aunque esté anulada: es lo que hoy pasa con el cobro sin red de CUALQUIER cuenta que la caja anuló mientras viajaba
  // (`reabrirSiRecibeDinero`, founder 3-oct, «como Square y Toast»): el dinero queda en la cuenta que el aparato cobró, con su aviso. Si
  // la juntó con otra que ya traía su propio vínculo (Codex r3 #1), sigue a sus productos (S7). Nunca vuelve a la cobrada.
  return cadena.at(-1)?.id ?? null
}

/**
 * D7 (Codex r0 #6, r1 #6, r2 #2): una marca de cocina sobre una ronda que cayó en una cuenta aparte llega con la cuenta cobrada; sus
 * productos viven en la comanda de la aparte y la acción esperaba para siempre (`PREPARATION_DEPENDENCY_PENDING`). La marca puede
 * venir de OTRO aparato (la pantalla de cocina que recibió la ronda por el WiFi del local), así que no se busca por aparato: cada
 * `sourceKey` es UNA comanda del negocio (llave única). Si todas las comandas de la acción son de una sola cuenta que desciende de la
 * cobrada por rondas tardías, la acción va a ella. Si junta productos de la cobrada y de la aparte, se rechaza con su razón (nunca un
 * reintento eterno que frena la fila de cocina del aparato). Si la comanda todavía no llega (la ronda no ha subido), como hoy.
 */
async function cuentaAparteDeLaComanda(venueId: string, orderId: string, payload: Record<string, unknown>): Promise<string | null> {
  const items = Array.isArray(payload.items) ? (payload.items as any[]).slice(0, 101) : []
  const llaves = [
    ...new Set(
      [payload.sourceKey, ...items.map(it => it?.sourceKey)].filter((k: unknown): k is string => typeof k === 'string' && k.length > 0),
    ),
  ]
  if (!llaves.length) return null
  const cuenta = await prisma.order.findFirst({ where: { id: orderId, venueId }, select: { paymentStatus: true } })
  if (cuenta?.paymentStatus !== 'PAID') return null
  const comandas = await prisma.kdsOrder.findMany({
    where: { venueId, sourceKey: { in: llaves } },
    select: { orderId: true },
    take: llaves.length,
  })
  const cuentas = [...new Set(comandas.map(c => c.orderId))]
  const ajena = cuentas.find(c => c !== orderId)
  if (!ajena || !(await desciendePorRondaTardia(venueId, ajena, orderId))) return null
  if (cuentas.length > 1) {
    throw new ConflictError(
      'Esta marca de cocina junta productos de dos cuentas (una ronda llegó después de que se cobró la mesa). Márcalos por separado.',
      'PREPARATION_ITEMS_CHANGED',
    )
  }
  return ajena
}

/** ¿`cuenta` nació, por rondas tardías (de cualquier aparato), de `origen`? Sube la cadena por `rondaTardiaDeId`. */
async function desciendePorRondaTardia(venueId: string, cuenta: string, origen: string): Promise<boolean> {
  let actual: string | null = cuenta
  for (let i = 0; actual && i < tableService.ESLABONES_MAX; i++) {
    const fila: { rondaTardiaDeId: string | null } | null = await prisma.order.findFirst({
      where: { id: actual, venueId },
      select: { rondaTardiaDeId: true },
    })
    if (fila?.rondaTardiaDeId === origen) return true
    actual = fila?.rondaTardiaDeId ?? null
  }
  return false
}

/**
 * PAY_CASH — payload: { orderId | localOrderId, amountCents, tipCents?,
 * method?, externalSource?, expectedBalanceBeforeCents? }
 *
 * `expectedBalanceBeforeCents` (D5 · bloque P, opcional): lo que la tablet creía que debía la cuenta ANTES de este cobro, en
 * centavos enteros. Si al aplicarlo el servidor tiene otro saldo (más de 1 centavo), queda `COBRO_SIN_RED_CON_DIFERENCIA` en la
 * bitácora; el cobro no cambia.
 *
 * El nombre dice CASH por historia: el tipo NO se renombra porque los 15 tipos
 * se espejan por nombre exacto entre server, Android e iOS y cambiarlo rompería
 * los intents ya encolados en dispositivos allá afuera. Desde 2026-07-28
 * transporta CUALQUIER cobro registrado a mano (tarjeta de una terminal ajena,
 * transferencia). Sin `method` sigue siendo efectivo.
 * Reutiliza payCashOrder. Regla "Backgrounded": si el server rechaza (p.ej.
 * la orden cambió), el intent queda REJECTED y el CLIENTE reabre la cuenta —
 * jamás se cierra en silencio una venta no registrada.
 */
/** Métodos que un POS puede declarar a mano; espejo exacto del controller. */
const MANUAL_PAY_METHODS = ['CASH', 'CREDIT_CARD', 'DEBIT_CARD', 'BANK_TRANSFER', 'OTHER'] as const
type PayCashMethod = (typeof MANUAL_PAY_METHODS)[number]

async function applyPayCash(
  venueId: string,
  staffId: string,
  intent: SyncIntentInput,
  localRefMap: Map<string, string>,
  dejarHuella?: DejarHuella,
  terminalSerialNumber?: string,
  deviceId?: string,
): Promise<SyncIntentAck> {
  // D93: cuándo ENTRÓ la petición del lote (la cota de 24 h de la hora del aparato del cobro, sólo reportes).
  const llegada = llegadaDeLaPeticion()
  let shiftIdDeLaVenta: string | undefined
  const declaredShift = intent.payload.shiftIdDeLaVenta
  // Old POS payloads keep their prior treatment; only an authenticated terminal opts into this reference.
  if (terminalSerialNumber && declaredShift !== undefined && declaredShift !== null && declaredShift !== '') {
    if (typeof declaredShift !== 'string' || !/^c[a-z0-9]{24}$/.test(declaredShift)) {
      return {
        id: intent.id,
        status: 'REJECTED',
        errorCode: 'INVALID_PAYLOAD',
        message: 'PAY_CASH: el turno de la venta debe ser un cuid v1 del servidor',
      }
    }
    // hz:f41aa8e2:D1: la sesión firmada ya prueba que la terminal entró en este negocio (la ruta exige que sea el suyo). El efectivo se cobró ahí:
    // no cuenta de quién es hoy la terminal, cómo está ni si sigue en la lista (hz:4c6cc82a:D2 y D5).
    const shift = await prisma.shift.findFirst({ where: { id: declaredShift, venueId }, select: { id: true } })
    if (!shift)
      return {
        id: intent.id,
        status: 'REJECTED',
        errorCode: 'INVALID_PAYLOAD',
        message: 'PAY_CASH: el turno de la venta no pertenece a este negocio',
      }
    shiftIdDeLaVenta = shift.id
  }
  const cuenta = await cuentaDelCobroODeLaRonda(venueId, intent, localRefMap)
  if ('espera' in cuenta) return cuenta.espera
  const cuentaPedida = cuenta.orderId
  const amountCents = Number(intent.payload.amountCents ?? NaN)
  const tipCents = Number(intent.payload.tipCents ?? 0)
  // S7: si se juntó mientras viajaba, el dinero va a donde quedaron sus productos (un $0 no es dinero: como hoy).
  const quedoEn = hayDineroQueSeGuarda(amountCents, tipCents) ? cuenta.quedoEn : null
  const hoy = quedoEn?.id ?? cuentaPedida
  // D7: si una ronda tardía de este aparato ya cayó en una cuenta aparte de esta cuenta cobrada, su cobro va con ella.
  const orderId = (hoy && (await cuentaAparteDelCobroTardio(venueId, hoy, aparatoDeLaRonda(deviceId, staffId), intent.id))) ?? hoy
  const method = intent.payload.method as PayCashMethod | undefined
  if (method !== undefined && !MANUAL_PAY_METHODS.includes(method)) {
    return {
      id: intent.id,
      status: 'REJECTED',
      errorCode: 'INVALID_PAYLOAD',
      message: `PAY_CASH: method inválido (${String(method)})`,
    }
  }
  const tenderTypeId = intent.payload.tenderTypeId
  const tenderRevision = intent.payload.tenderRevision
  if (tenderTypeId !== undefined && (typeof tenderTypeId !== 'string' || !Number.isInteger(tenderRevision))) {
    return {
      id: intent.id,
      status: 'REJECTED',
      errorCode: 'INVALID_PAYLOAD',
      message: 'PAY_CASH: tenderTypeId requiere tenderRevision entero',
    }
  }
  if (tenderTypeId !== undefined && method !== undefined) {
    return {
      id: intent.id,
      status: 'REJECTED',
      errorCode: 'INVALID_PAYLOAD',
      message: 'PAY_CASH: manda method o tenderTypeId, no ambos',
    }
  }
  // S3 «Efectivo sin red en el turno correcto»: la caja que el aparato tenía abierta al cobrar. Misma forma que en HTTP (texto de
  // hasta 64); otra cosa es un rechazo visible en la cola, nunca un valor sin tope que llegue al servicio.
  const cashDrawerSessionId = intent.payload.cashDrawerSessionId
  if (
    cashDrawerSessionId !== undefined &&
    cashDrawerSessionId !== null &&
    cashDrawerSessionId !== '' &&
    (typeof cashDrawerSessionId !== 'string' || cashDrawerSessionId.length > 64)
  ) {
    return {
      id: intent.id,
      status: 'REJECTED',
      errorCode: 'INVALID_PAYLOAD',
      message: 'PAY_CASH: cashDrawerSessionId debe ser texto de hasta 64 caracteres',
    }
  }
  // D5 · bloque P (11-nov-2026): el saldo que la tablet creía que debía la cuenta ANTES de este cobro (mesa cobrada sin red). Es
  // sólo un rastro (`COBRO_SIN_RED_CON_DIFERENCIA`): nunca cambia ni rechaza el cobro. Centavos enteros entre 0 y el tope del
  // teclado; otra cosa se ignora, porque el efectivo ya está en el cajón y un dato de diagnóstico no puede dejarlo sin registrar.
  const saldoEsperado = intent.payload.expectedBalanceBeforeCents
  const antesCents =
    typeof saldoEsperado === 'number' &&
    Number.isInteger(saldoEsperado) &&
    saldoEsperado >= 0 &&
    saldoEsperado <= MAX_TERMINAL_PAYMENT_CENTS
      ? saldoEsperado
      : undefined
  if (saldoEsperado !== undefined && saldoEsperado !== null && antesCents === undefined) {
    logger.warn('[POS SYNC] PAY_CASH: expectedBalanceBeforeCents inválido; se ignora y el cobro sigue', { venueId, intentId: intent.id })
  }
  // Redondeo de efectivo: el ajuste que calculó el aparato y el modo con que lo calculó (el guardado en su cola, nunca el vigente). La
  // forma aquí, como el controller; si corresponde al cobro lo decide `payCashOrder`. Ausentes (app vieja): 0, como hoy.
  const { cashRoundingCents, cashRoundingMode } = intent.payload
  if (
    (cashRoundingCents != null && !esAjusteConForma(cashRoundingCents)) ||
    (cashRoundingMode != null && !esModoDeRedondeo(cashRoundingMode))
  ) {
    return {
      id: intent.id,
      status: 'REJECTED',
      errorCode: 'INVALID_PAYLOAD',
      message: 'PAY_CASH: el redondeo debe ser un entero de −49 a 49 centavos con un modo conocido (OFF, DOWN, NEAREST, UP)',
    }
  }
  if (!importesEnterosConAjuste(intent.payload.amountCents, intent.payload.tipCents, cashRoundingCents)) {
    return { id: intent.id, status: 'REJECTED', errorCode: 'INVALID_PAYLOAD', message: `PAY_CASH: ${MENSAJE_IMPORTES_CON_FRACCION}` }
  }
  // Espejo del guard HTTP: una propina negativa es un descuento disfrazado e
  // inconciliable. El reducer no lo validaba y era el hueco por donde entraba.
  if (!Number.isFinite(tipCents) || tipCents < 0) {
    return {
      id: intent.id,
      status: 'REJECTED',
      errorCode: 'INVALID_PAYLOAD',
      message: 'PAY_CASH: tipCents no puede ser negativo',
    }
  }
  // Only numeric zero without a tip delegates the zero-balance decision to payCashOrder.
  const zeroWithoutTip = intent.payload.amountCents === 0 && (intent.payload.tipCents === undefined || intent.payload.tipCents === 0)
  // 🔴 R4-3 (Codex r3): la propina SOLA ($0 + $50) es dinero que ya está en el cajón; HTTP la registra y aquí se rechazaba. Mismas
  // reglas que el controller: importe numérico 0 y propina numérica que se guarda (> 0 en centavos enteros, R4-4).
  const soloPropina =
    intent.payload.amountCents === 0 && typeof intent.payload.tipCents === 'number' && hayDineroQueSeGuarda(0, intent.payload.tipCents)
  if (!orderId || !Number.isFinite(amountCents) || amountCents < 0 || (amountCents === 0 && !zeroWithoutTip && !soloPropina)) {
    return {
      id: intent.id,
      status: 'REJECTED',
      errorCode: 'INVALID_PAYLOAD',
      message: 'PAY_CASH requiere orderId/localOrderId y amountCents > 0 (o $0 con propina, o $0 sin propina para cerrar una cuenta en $0)',
    }
  }
  // 🔴 R2-6 (founder 3-oct: el dinero capturado nunca se rechaza ni se pierde): el PAY_CASH es dinero que YA está en el cajón. La
  // propiedad de mesa decide quién INICIA un cobro, no quién registra uno capturado: si un encargado pasó la mesa a otro mesero
  // mientras el aparato estaba sin red, se registra con su autor real y deja rastro de la mesa ajena (payCashOrder). Mismo override
  // que la ruta online del cobro. Un cobro que YA existe (misma llave) no deja otro rastro: payCashOrder devuelve ese pago.
  const pagoDeLaLlave = await prisma.payment.findUnique({
    where: { venueId_idempotencyKey: { venueId, idempotencyKey: intent.id } },
    select: { orderId: true, status: true, type: true },
  })
  // R5-2: «ya cobrado» = un COBRO COMPLETADO de esta orden (no un intento fallido ni una devolución con esa llave).
  const yaCobrado = !!pagoDeLaLlave && esCobroCompletadoDeLaOrden(pagoDeLaLlave, orderId)
  // Permisos 4e-5 (hz:1c2e2347:D7): con el PIN del gerente para ESTA cuenta y ESTA persona, como si la mesa no fuera ajena: sin marca ni
  // rastro, y el $0 la cierra. Se busca con la cuenta ya resuelta: si la juntaron con otra antes de subir, el PIN nombra la primera y el
  // cobro queda con la marca de siempre. Su «sí» se recuerda (vale al darlo y nadie lo borra): con la cuenta bloqueada sólo se pregunta si
  // la mesa cambió de dueño después de la revisión de aquí.
  let tienePin = false
  const conPin = async () => {
    try {
      tienePin ||= await autorizadoACobrarAjena({ venueId, orderId, staffId })
    } catch (error) {
      throw new SinPoderBuscarElPin(error)
    }
    return tienePin
  }
  const ajena = await mesaAjenaDe(venueId, staffId, orderId, PAYMENT_OWNERSHIP_OVERRIDES)
  const mesaAjena = ajena && !(await conPin()) ? ajena : null
  const hayDinero = hayDineroQueSeGuarda(amountCents, tipCents)
  // 🔴 R3-1 (Codex r2, P2): $0 + $0 NO es dinero capturado (cerraría la mesa de otro sin un peso): conserva el rechazo de antes.
  // R4-4: medido como se guarda (centavos enteros): una fracción de centavo es $0.
  if (mesaAjena && !hayDinero && !yaCobrado) throw errorMesaAjena(mesaAjena)
  // 🔴 R5-1 (Codex r4): el $0 sobre mesa ajena pasó SÓLO porque su llave ya tiene ese cobro: payCashOrder lo devuelve, y si lo
  // borraron entre esta lectura y la suya responde TABLE_OWNED_BY_OTHER en vez de crear un pago. Con dinero (> $0) es el registro
  // de efectivo capturado de R2-6, con su rastro; si el pago existe, payCashOrder lo devuelve y el rastro no se usa.
  const marcaDeMesaAjena = mesaAjena ? (hayDinero ? { mesaAjena } : { soloRecuperarPago: mesaAjena }) : {}
  // 🔴 R6-3 (Codex r5 #3): la revisión de arriba va antes del candado del cobro. Con la regla encendida, payCashOrder la repite bajo
  // el candado con la MISMA regla (overrides de cobro): un $0 sobre una cuenta que pasó a otro mesero en esa ventana ⇒
  // TABLE_OWNED_BY_OTHER; el dinero capturado sigue y deja el rastro de mesa ajena.
  const propiedadDeMesa = (await isTableOwnershipEnforced(venueId))
    ? {
        propiedadDeMesa: {
          userId: staffId,
          puedeCobrarAjena: async () =>
            tienePin || (await staffCanManageAllTables(staffId, venueId, undefined, undefined, PAYMENT_OWNERSHIP_OVERRIDES)) || conPin(),
        },
      }
    : {}

  const payment = await orderMobileService.payCashOrder(venueId, orderId, {
    amount: amountCents,
    tip: tipCents,
    staffId,
    // 🛡️ El id del intent ES la llave de idempotencia: si este PAY_CASH se
    // reproduce (incluso concurrentemente antes de que se escriba el registro
    // PosSyncIntent), payCashOrder deduplica y jamás crea un segundo pago.
    idempotencyKey: intent.id,
    method,
    externalSource: typeof intent.payload.externalSource === 'string' ? intent.payload.externalSource : undefined,
    // 🔴 El tipo de pago del catálogo viajaba y se TIRABA aquí: una venta con "Uber
    // Eats" cobrada sin red se reproducía como EFECTIVO, en silencio, y la
    // idempotencia impedía repararla después. Ahora se reenvía con la revisión que
    // el cajero tenía enfrente.
    tenderTypeId: typeof intent.payload.tenderTypeId === 'string' ? intent.payload.tenderTypeId : undefined,
    tenderRevision: Number.isInteger(intent.payload.tenderRevision) ? (intent.payload.tenderRevision as number) : undefined,
    ...(cashRoundingCents != null ? { cashRoundingCents: cashRoundingCents as number } : {}),
    ...(cashRoundingMode != null ? { cashRoundingMode: cashRoundingMode as CashRoundingModeTS } : {}),
    reviewRating: calificacionDelCobro(intent.payload.reviewRating),
    // La venta YA ocurrió: se honra su revisión aunque el catálogo haya cambiado
    // mientras el dispositivo estaba sin red.
    isOfflineReplay: true,
    createdAtLocal: clampSoldAt(intent.createdAtLocal, new Date()).getTime(),
    // D93 (Codex r2 #1): para el reporte, la hora del aparato SIN el piso de clampSoldAt (que fabricaría una hora) y sin inventarla
    // si no vino; con la llegada de este intent como cota.
    horaDelAparato: intent.createdAtLocal ?? null,
    llegada,
    // S3: el servicio la convierte en el turno de la venta (liga 1:1 caja↔turno).
    ...(typeof cashDrawerSessionId === 'string' && cashDrawerSessionId !== '' ? { cashDrawerSessionId } : {}),
    ...(shiftIdDeLaVenta ? { shiftIdDeLaVenta } : {}),
    ...(terminalSerialNumber ? { terminalSerialNumber } : {}),
    ...(antesCents !== undefined ? { saldoEsperadoSinRed: { antesCents, deviceId: deviceId ?? null } } : {}),
    loQueVio: {
      saldoCents: antesCents,
      // La versión es de la cuenta que pidió: con la de otra no se compara.
      version:
        orderId === cuentaPedida
          ? enteroQueVio('PAY_CASH: versionVista', intent.payload.versionVista, { venueId, intentId: intent.id })
          : undefined,
      aparato: deviceId ?? null,
    },
    ...marcaDeMesaAjena,
    ...propiedadDeMesa,
    ...(quedoEn && cuentaPedida ? { cuentaPedida } : {}),
    ...(dejarHuella
      ? {
          dentroDeLaTx: (tx: Prisma.TransactionClient, cobro: { orderId: string; paymentId: string }) =>
            dejarHuella(tx, cobro.orderId === cuentaPedida ? cobro : { ...cobro, cuentaOriginal: cuentaPedida }),
        }
      : {}),
  })
  const dondeQuedo = payment.cuentaAparte?.orderId ?? orderId
  return ackDelCobro(intent.id, cuentaPedida ?? orderId, dondeQuedo === cuentaPedida ? null : dondeQuedo, payment)
}

/**
 * El acuse de un cobro: la MISMA forma para el que se acaba de registrar y para el que ya estaba en la base (D20). `cuentaPedida` es la
 * cuenta que nombró el aparato; `cuentaAparte`, la de D7 o de S7 cuando el cobro cayó ahí.
 */
function ackDelCobro(
  intentId: string,
  cuentaPedida: string,
  cuentaAparte: string | null,
  payment: Awaited<ReturnType<typeof orderMobileService.payCashOrder>>,
): SyncIntentAck {
  return {
    id: intentId,
    status: 'ACKED',
    result: {
      // D7: el aparato conoce la cuenta que pidió; la aparte va nombrada y el saldo de abajo es el de ella.
      orderId: cuentaPedida,
      ...(cuentaAparte ? { cuentaAparte: { orderId: cuentaAparte, orderNumber: payment.orderNumber } } : {}),
      paymentId: payment.paymentId,
      orderNumber: payment.orderNumber,
      digitalReceipt: payment.digitalReceipt ?? null,
      // Resultado económico autoritativo del replay. Una orden puede cambiar
      // entre el cobro sin red y su reproducción (otra caja, descuento o
      // abono). El POS necesita lo que el server realmente registró para
      // reconciliar ticket/cambio/cajón; repetir el payload original volvería
      // a presentar dinero que no quedó en la orden.
      ...(payment.amount !== undefined ? { amount: payment.amount } : {}),
      ...(payment.tipAmount !== undefined ? { tipAmount: payment.tipAmount } : {}),
      ...(payment.changeCents !== undefined ? { changeCents: payment.changeCents } : {}),
      // Lo que se queda en el cajón por este cobro; Rappi 2b le sumará su PAY_IN. Aditivo.
      ...(payment.cashRetainedCents !== undefined ? { cashRetainedCents: payment.cashRetainedCents } : {}),
      // Redondeo de efectivo: el ajuste que quedó registrado (el POS lo compara contra el que firmó). Aditivo.
      ...(payment.cashRoundingCents !== undefined ? { cashRoundingCents: payment.cashRoundingCents } : {}),
      ...(payment.method !== undefined ? { method: payment.method } : {}),
      // 🔴 El saldo autoritativo TAMBIÉN por aquí. El ack se arma a mano, así
      // que no heredaba los campos nuevos de `payCashOrder` y el contrato nuevo
      // no existía justo en el flujo que más lo necesita: un abono parcial hecho
      // SIN RED se reproduce al reconectar y el POS volvía a deducir el restante
      // con aritmética local del carrito.
      //
      // ADITIVO puro: no cambia la forma del ack ni sus tres estados
      // (`.claude/rules/offline-first-y-hub-lan.md` §2.2), no toca
      // `SyncIntentType`, y un cliente viejo simplemente los ignora.
      //
      // Se omiten (no se ponen en 0) cuando el server no pudo resolver el saldo
      // — mismo criterio que la respuesta en línea: ausente es honesto.
      ...(payment.remainingBalanceCents !== undefined ? { remainingBalanceCents: payment.remainingBalanceCents } : {}),
      ...(payment.orderPaymentStatus !== undefined ? { orderPaymentStatus: payment.orderPaymentStatus } : {}),
      ...(payment.orderTotalCents !== undefined ? { orderTotalCents: payment.orderTotalCents } : {}),
      ...(payment.totalPaidCents !== undefined ? { totalPaidCents: payment.totalPaidCents } : {}),
    },
  }
}

/**
 * Mutaciones de UNA orden (descuentos, cargos por servicio, cortesía de
 * cuenta, detalles, cancelar, mover, asignar) — todas comparten el patrón:
 * TABLE_SERVICE gating + resolver orderId (local o real) + regla de propiedad
 * + delegar en el MISMO servicio que la ruta online. Riesgo aceptado y
 * acotado: p.ej. MOVE_ORDER a una mesa que se ocupó mientras tanto → el
 * servicio lo rechaza → REJECTED en cuarentena visible (jamás pisa al otro).
 */
async function applyOrderMutation(
  venueId: string,
  staffId: string,
  intent: SyncIntentInput,
  localRefMap: Map<string, string>,
  dejarHuella?: DejarHuella,
  authorizeIntent?: (intent: SyncIntentInput, requiredPermission: string) => boolean,
  deviceId = '',
): Promise<SyncIntentAck> {
  await assertTableService(venueId)
  // Ola 5 (r9 #3 y #6): anular traduce también un id provisional en el campo directo y rechaza dos campos que nombran cuentas distintas.
  const cuenta =
    intent.type === 'CANCEL_ORDER'
      ? await resolverCuenta(venueId, intent.payload.orderId, intent.payload.localOrderId, localRefMap)
      : { id: await resolveOrderId(venueId, intent.payload, localRefMap), choque: false }
  if (cuenta.choque) return invalid(intent, `${intent.type}: el id directo y el local nombran cuentas distintas`)
  const orderId = cuenta.id
  if (!orderId) return sinCuenta(venueId, intent, `${intent.type} requiere orderId/localOrderId`)
  // hz:95925cb6:D16 (Codex r2 #4): la cuenta ya es de quien pide el intent (el POST entró y se perdió la respuesta). No se escribe nada y
  // va ANTES de la propiedad: quien pasó su mesa a otra persona ya no es su dueña y la repetición chocaba con su propio cambio.
  if (intent.type === 'ASSIGN_ORDER') {
    const cuentaHoy = await prisma.order.findFirst({
      where: { id: orderId, venueId },
      select: { servedById: true, status: true, version: true },
    })
    if (
      cuentaHoy?.servedById &&
      cuentaHoy.servedById === intent.payload.staffId &&
      !['COMPLETED', 'CANCELLED', 'DELETED'].includes(cuentaHoy.status)
    )
      return { id: intent.id, status: 'ACKED', result: { orderId, version: cuentaHoy.version } }
  }
  // El cargo revisa la mesa con la cuenta apartada, dentro de su recibo (`aplicarCargoConRecibo`, Codex r6 #2).
  // También el descuento con recibo (`aplicarDescuentoConRecibo`, hz:a3cf9914:D23).
  if (intent.type !== 'APPLY_SERVICE_CHARGE' && !llevaReciboPorToque(intent)) await assertOwnership(venueId, staffId, orderId)
  const p = intent.payload

  switch (intent.type) {
    case 'APPLY_DISCOUNT': {
      // Encargo 7133e3 (hz:0555ee15:D2): el descuento MANUAL de la mesa viaja en `manual` con la MISMA llave que su POST (si el POST
      // sí aterrizó y se perdió la respuesta, la llave contesta la fila ya hecha). Mismo permiso por tipo (`discounts:apply`).
      if (p.manual !== undefined) {
        const manual = descuentoManualDeMesaSchema.safeParse(p.manual)
        if (!manual.success || (manual.data.type === 'PERCENTAGE' && manual.data.value > 100))
          return invalid(intent, 'APPLY_DISCOUNT: descuento manual inválido')
        await orderMobileService.applyOrderDiscount(
          venueId,
          orderId,
          { type: manual.data.type, value: manual.data.value, name: manual.data.name ?? '', llave: manual.data.llave },
          staffId,
          // hz:e0b12f00:D1: si deja la cuenta en $0 es cortesía; sin `orders:comp` de quien lo sube, 403 ⇒ cuarentena (sin red no hay PIN).
          authorizeIntent?.(intent, 'orders:comp') === true,
          undefined,
          motivoDelDescuento(p.reason, p.reasonComment),
          { enLaCola: true },
        )
        break
      }
      const discountId = typeof p.discountId === 'string' ? p.discountId : null
      if (!discountId) return invalid(intent, 'APPLY_DISCOUNT requiere discountId')
      // hz:a3cf9914:D15: los renglones que la caja VEÍA al tocar «Aplicar» (id o `externalId` de lo enviado sin red). Opcional: una app
      // vieja no lo manda y la cortesía queda como en línea. Mal formado ⇒ REJECTED (ignorarlo regalaría lo que otra caja agregó).
      const base = baseDeLaCola(p.baseItemIds)
      if (base === 'INVALIDO') return invalid(intent, 'APPLY_DISCOUNT: baseItemIds inválido')
      // D17 (hz:a3cf9914:D17): el vencimiento se mide a la hora en que la mesa lo dio, si es creíble (últimas 24 h); si no, a la LLEGADA
      // de la petición (Codex r1 #2: no al procesarla, que puede ser después de esperar un candado).
      const llegada = llegadaDeLaPeticion()
      const horaDelToque = horaRealDelAparato({ isOfflineReplay: true, createdAtLocal: intent.createdAtLocal }, llegada) ?? llegada
      // D1 (hz:f34960c5:D1): sin red tampoco se regala sin permiso: el servicio rechaza un COMP si quien encoló no trae
      // `orders:comp` (sin `authorizeIntent`, falla cerrado). El tipo sólo se sabe bajo el candado, por eso no va en
      // `requiredPermissionsForIntent`.
      // D4 (hz:f34960c5:D4): lo mismo para un % o fijo con «Requiere aprobación»: entra si la sesión que lo sube tiene
      // `tpv-orders:discount`; si no, 403 PERMISSION_DENIED ⇒ REJECTED visible (sin red no hay PIN). Una caída de base sigue en RETRY.
      const puedeRegalar = authorizeIntent?.(intent, 'orders:comp') === true
      const aprobacion = authorizeIntent?.(intent, 'tpv-orders:discount') === true ? {} : undefined
      // Encargo f998c8: el motivo viaja en el payload (opcional; uno viejo no lo trae y entra «Sin motivo», nunca REJECTED).
      const motivo = motivoDelDescuento(p.reason, p.reasonComment)
      // 🔴 hz:a3cf9914:D23 · un registro por toque: la app que manda la lista de lo que veía mandó en su POST la llave de ESE toque (el id
      // de este intent). Quien llega primero decide y guarda; el otro recibe lo mismo: ni revive lo que quitaron ni regala lo que llegó
      // después. Un descuento que ya no existe no puede probar su recibo (RETRY para siempre): se rechaza antes de apartar nada, salvo
      // que ese toque ya haya entrado.
      if (base) {
        if (!(await prisma.discount.findFirst({ where: { id: discountId, venueId }, select: { id: true } })))
          return (
            (await ackDelToqueYaHecho(venueId, deviceId, intent)) ?? {
              id: intent.id,
              status: 'REJECTED',
              errorCode: 'BUSINESS_RULE',
              message: 'Descuento no encontrado',
            }
          )
        const { aplicarDescuentoConRecibo } = await import('./descuentoConRecibo.mobile.service')
        const reply = await aplicarDescuentoConRecibo({
          venueId,
          orderId,
          discountId,
          staffId,
          operation: { version: 1, id: llaveDelIntent(intent.id), deviceId: aparatoDeLaLlave(deviceId) },
          puedeRegalar,
          aprobacion,
          motivo,
          opciones: { enLaCola: true, horaDelToque, baseDeLaCola: base },
          cola: { soloSusMesas: await soloPuedeTocarSusMesas(venueId, staffId) },
        })
        // 🔴 Un «no» se dice siempre, también el que contestó su POST y cuya respuesta se perdió: en línea el mesero lo habría leído. Lo
        // único que es «hecho» sin escribir es que no quedaba nada pendiente, y eso ya lo decidió la cola con la cuenta apartada. Aquí no
        // se vuelve a juzgar nada: hacerlo con lecturas sueltas mezclaba dos momentos de la cuenta (Codex r4 #1, r5 #1 y #3, r6 #2 y #3).
        const noAplicado = ackDelReciboNoAplicado(intent, reply)
        if (noAplicado && noAplicado.errorCode !== DESCUENTO_SIN_PENDIENTE) return noAplicado
        break
      }
      try {
        await orderMobileService.applyOrderDiscount(
          venueId,
          orderId,
          discountId,
          staffId,
          puedeRegalar,
          aprobacion,
          motivo,
          // D19 (encargo 01765a): la mesa ya dio el descuento sin red; si el tope se llenó mientras tanto, no se rechaza (el uso cuenta).
          { enLaCola: true, horaDelToque },
        )
      } catch (error) {
        // 🔴 hz:6d7988af:D3: ese descuento ya está en la cuenta (casi siempre: el POST entró y se perdió la respuesta). Lo que pedía el
        // intent ya es cierto y la transacción no escribió nada (ni fila ni uso): ACKED, sin la falsa «operación por revisar».
        // 🔴 hz:a3cf9914:D18 (publicación, apps viejas #2): al reproducirse no había nada que descontar (un % sobre puros combos). Es un
        // desenlace, no un error: el servicio ya deshizo su transacción (sin fila ni uso) y la app relee la cuenta con el ACK. REJECTED
        // trababa «Pagar» en ANDROID 2.25.32+, WINDOWS 2.25.39+ e iOS 1.15.12. En línea sigue el 400 con su texto.
        if (!DESCUENTO_QUE_YA_ESTA.has(String((error as { code?: unknown })?.code))) throw error
      }
      break
    }
    case 'APPLY_SERVICE_CHARGE': {
      const serviceChargeId = typeof p.serviceChargeId === 'string' ? p.serviceChargeId : null
      if (!serviceChargeId) return invalid(intent, 'APPLY_SERVICE_CHARGE requiere serviceChargeId')
      // 🔴 hz:6d7988af:D4 · un registro por toque: el MISMO recibo que el POST de ese toque (`http:v1:<id del intent>`). Quien llega
      // primero decide y guarda; el otro recibe lo mismo. La mesa se revisa con la cuenta apartada; aquí sólo si la regla aplica.
      // Un cargo que no existe en este negocio no puede probar su recibo (`verifyReceiptRefs` ⇒ RETRY para siempre) y frenaría la cola
      // de este aparato: se rechaza como en `develop`, antes de apartar nada.
      if (!(await prisma.serviceCharge.findFirst({ where: { id: serviceChargeId, venueId }, select: { id: true } })))
        return { id: intent.id, status: 'REJECTED', errorCode: 'BUSINESS_RULE', message: 'Cobro por servicio no encontrado' }
      const soloSusMesas = await soloPuedeTocarSusMesas(venueId, staffId)
      const { aplicarCargoConRecibo } = await import('./service-charge.mobile.service')
      const reply = await aplicarCargoConRecibo({
        venueId,
        orderId,
        serviceChargeId,
        staffId,
        operation: { version: 1, id: llaveDelIntent(intent.id), deviceId: aparatoDeLaLlave(deviceId) },
        cola: { soloSusMesas },
      })
      const noAplicado = ackDelReciboNoAplicado(intent, reply)
      if (noAplicado) return noAplicado
      break
    }
    case 'COMP_ORDER': {
      const reason = typeof p.reason === 'string' && p.reason.trim().length > 0 ? p.reason : null
      if (!reason) return invalid(intent, 'COMP_ORDER requiere reason')
      // Permisos 4e-5 (hz:1c2e2347:D7): los renglones que la caja VEÍA al dar la cortesía, como en `APPLY_DISCOUNT`: regala sólo ésos. Una
      // app vieja y la TPV no los mandan y regalan todo.
      const base = baseDeLaCola(p.baseItemIds)
      if (base === 'INVALIDO') return invalid(intent, 'COMP_ORDER: baseItemIds inválido')
      // 🔴 hz:552def0b:D1 · un registro por toque: el MISMO recibo que el POST de la terminal. Si entró y se perdió la respuesta, no se da
      // otra vez lo que un GERENTE quitó.
      const { CUENTA_YA_DE_CORTESIA } = await import('./comp-item.mobile.service')
      const { cortesiaDeCuentaConRecibo } = await import('./descuentoConRecibo.mobile.service')
      const reply = await cortesiaDeCuentaConRecibo({
        venueId,
        orderId,
        reason,
        staffId,
        operation: { version: 1, id: llaveDelIntent(intent.id), deviceId: aparatoDeLaLlave(deviceId) },
        ...(base ? { soloRenglones: base } : {}),
        cola: { soloSusMesas: await soloPuedeTocarSusMesas(venueId, staffId) },
      })
      // 🔴 hz:95925cb6:D15: todo en la cuenta ya es cortesía (una app sin llave, o la dio otra caja). Lo que pedía el intent ya es cierto y no
      // se escribió nada: ACKED, sin la falsa «operación por revisar» (como el descuento, hz:6d7988af:D3). Una cuenta sin productos sigue
      // REJECTED; en línea sigue el 400 con su texto.
      const noAplicado = ackDelReciboNoAplicado(intent, reply)
      if (noAplicado && noAplicado.errorCode !== CUENTA_YA_DE_CORTESIA) return noAplicado
      break
    }
    case 'UPDATE_DETAILS': {
      // hz:95925cb6:D13: una venta encolada con el id de una ficha que después se juntó con otra va a la que quedó.
      const customerId = typeof p.customerId === 'string' ? await idVigente(venueId, p.customerId) : undefined
      // 🔴 R4-2 (ronda 4 post-QA de sellos tardíos; decisión «A»): el MISMO servicio que la ruta online decide, bajo el candado de
      // la venta, si se puede cambiar el cliente de una venta COBRADA; aquí sólo se le dice si quien encoló tiene
      // `payments:create` (sin `authorizeIntent`, falla cerrado). Sin red no es puerta trasera.
      const opciones =
        customerId !== undefined
          ? {
              desdeLaCola: true as const,
              puedeCambiarClienteEnVentaCobrada: authorizeIntent?.(intent, 'payments:create') === true,
              customerAttribution: {
                staffId,
                canAssignHistorical: authorizeIntent?.(intent, 'orders:attach-customer') === true,
                canAttachAtReceipt: authorizeIntent?.(intent, 'payments:create') === true,
              },
            }
          : {}
      await orderMobileService.updateOrderDetails(
        venueId,
        orderId,
        {
          name: typeof p.name === 'string' ? p.name : undefined,
          notes: typeof p.notes === 'string' ? p.notes : undefined,
          covers: typeof p.covers === 'number' ? p.covers : undefined,
          customerId,
          orderType: typeof p.orderType === 'string' ? p.orderType : undefined,
        } as any,
        opciones,
      )
      break
    }
    case 'CANCEL_ORDER': {
      // Ola 4: dónde vio la cuenta el POS (`esperado: { tableId }`); sin él, la llamada de hoy.
      const esperado = esperadoDeAnular(p.esperado)
      const huella: Parameters<typeof orderMobileService.cancelOrder>[4] = dejarHuella
        ? (tx, cancelada) => dejarHuella(tx, cancelada)
        : undefined
      const reason = typeof p.reason === 'string' ? p.reason : undefined
      if (esperado) await orderMobileService.cancelOrder(venueId, orderId, reason, staffId, huella, esperado)
      else await orderMobileService.cancelOrder(venueId, orderId, reason, staffId, huella)
      break
    }
    case 'MOVE_ORDER': {
      const targetTableId = typeof p.targetTableId === 'string' ? p.targetTableId : null
      if (!targetTableId) return invalid(intent, 'MOVE_ORDER requiere targetTableId')
      try {
        await tableService.moveOrderToTable(venueId, orderId, targetTableId)
      } catch (error) {
        if ((error as { code?: unknown })?.code !== CUENTA_YA_EN_ESA_MESA) throw error
      }
      break
    }
    case 'ASSIGN_ORDER': {
      const newStaffId = typeof p.staffId === 'string' ? p.staffId : null
      if (!newStaffId) return invalid(intent, 'ASSIGN_ORDER requiere staffId')
      await tableService.assignOrderWaiter(venueId, orderId, newStaffId)
      break
    }
  }

  const current = await prisma.order.findFirst({ where: { id: orderId, venueId }, select: { version: true } })
  return { id: intent.id, status: 'ACKED', result: { orderId, version: current?.version ?? undefined } }
}

/**
 * CLEAR_TABLE — liberar mesa; el server rechaza si tiene cuenta sin pagar.
 *
 * D75 (hz:8024bc1c:D75): el payload puede traer la cuenta que el aparato quiso soltar (`orderId` | `localOrderId`, opcional; iOS, la
 * TPV y las apps viejas sólo mandan la mesa → como hoy). Si esa cuenta ya no debe y lo que debe la mesa es OTRA cuenta (la mesa
 * abierta sin red que terminó en cuenta aparte, D51/D71), no hay nada suyo que liberar: ACK sin tocar la mesa. Antes se rechazaba
 * por la otra cuenta (`BUSINESS_RULE` o `TABLE_OWNED_BY_OTHER`) y quedaba una «operación por revisar» que nadie puede resolver. Va
 * antes de la propiedad de mesa y no escribe nada: no puede liberar ni re-apuntar la cuenta de otro. El ACK no nombra la cuenta: en
 * ANDROID un `orderId` en el resultado confirma la sesión de esa cuenta (`TableSyncCoordinator`).
 *
 * D75b (15-nov-2026, antes de publicar D51/D71): las apps viejas (TPV 2.10–2.20, iOS, ANDROID ≤2.25.44) sólo mandan la mesa. Para
 * ellas, la cuenta que quisieron soltar es la cuenta aparte que ESE aparato abrió en esa mesa (`cuentaAparteDelAparatoSaldada`).
 */
async function applyClearTable(
  venueId: string,
  staffId: string,
  intent: SyncIntentInput,
  localRefMap: Map<string, string>,
  deviceId?: string,
): Promise<SyncIntentAck> {
  await assertTableService(venueId)
  const tableId = typeof intent.payload.tableId === 'string' ? intent.payload.tableId : null
  if (!tableId) return invalid(intent, 'CLEAR_TABLE requiere tableId')

  const suCuenta = await cuentaQueQuisoSoltar(venueId, intent.payload, localRefMap)
  // 9-j.2: la cuenta que nombra iba a nacer de una separación que se rechazó: no hay nada suyo que liberar, y la mesa sigue con la original.
  if (!suCuenta && (await esLlaveCerrada(venueId, intent.payload.localOrderId || intent.payload.orderId))) {
    logger.info(`🪑 [POS SYNC] CLEAR_TABLE ${intent.id}: la cuenta separada que nombra no se pudo crear — sin cambios`)
    return { id: intent.id, status: 'ACKED', result: { tableId, mesaSinCambios: true } }
  }
  // naf9f31c: ¿la cuenta que nombra es de la sucursal? Si sí, sólo se libera la mesa si sigue en ella (se vuelve a comprobar
  // bajo el candado al liberar, Codex r1 #1). Si no es de nadie, como hoy.
  const cuentaConocida = suCuenta ? await cuentaDeLaSucursal(venueId, suCuenta) : null
  if (cuentaConocida && cuentaConocida.tableId !== tableId) {
    logger.info(
      `🪑 [POS SYNC] CLEAR_TABLE ${intent.id}: la cuenta ${suCuenta} ya no está en la mesa ${tableId} (otro aparato la movió) — sin cambios`,
    )
    return { id: intent.id, status: 'ACKED', result: { tableId, mesaSinCambios: true } }
  }
  if (suCuenta && (await nadaSuyoQueLiberar(venueId, tableId, suCuenta))) {
    logger.info(
      `🪑 [POS SYNC] CLEAR_TABLE ${intent.id}: la cuenta ${suCuenta} ya no debe y la mesa ${tableId} sigue con otra — sin cambios`,
    )
    return { id: intent.id, status: 'ACKED', result: { tableId, mesaSinCambios: true } }
  }
  const traeCuenta = typeof intent.payload.orderId === 'string' || typeof intent.payload.localOrderId === 'string'
  if (!traeCuenta && deviceId) {
    const cuentaAparte = await cuentaAparteDelAparatoSaldada(venueId, tableId, deviceId)
    if (cuentaAparte) {
      logger.info(
        `🪑 [POS SYNC] CLEAR_TABLE ${intent.id} (app vieja): la cuenta aparte ${cuentaAparte} de ${deviceId} ya no debe y la mesa ${tableId} sigue con otra — sin cambios`,
      )
      return { id: intent.id, status: 'ACKED', result: { tableId, mesaSinCambios: true } }
    }
  }

  // Propiedad de mesa: liberar la mesa de otro requiere override (misma regla
  // que el middleware con source='table').
  if (await isTableOwnershipEnforced(venueId)) {
    const foreign = await prisma.order.findFirst({
      where: { venueId, tableId, status: { notIn: ['COMPLETED', 'CANCELLED', 'DELETED'] }, servedById: { not: staffId } },
      select: { servedBy: { select: { firstName: true, lastName: true } } },
    })
    if (foreign && !(await staffCanManageAllTables(staffId, venueId))) {
      const ownerName = foreign.servedBy ? `${foreign.servedBy.firstName} ${foreign.servedBy.lastName}`.trim() : 'otro mesero'
      return {
        id: intent.id,
        status: 'REJECTED',
        errorCode: 'TABLE_OWNED_BY_OTHER',
        message: `Solo ${ownerName} puede modificar esta mesa`,
      }
    }
  }

  if (cuentaConocida) {
    if (!(await tableService.clearTableDeLaCuenta(venueId, tableId, cuentaConocida.id, staffId))) {
      logger.info(
        `🪑 [POS SYNC] CLEAR_TABLE ${intent.id}: la cuenta ${cuentaConocida.id} dejó la mesa ${tableId} mientras se liberaba — sin cambios`,
      )
      return { id: intent.id, status: 'ACKED', result: { tableId, mesaSinCambios: true } }
    }
  } else {
    await tableService.clearTable(venueId, tableId, staffId)
  }
  return { id: intent.id, status: 'ACKED', result: { tableId } }
}

/**
 * D75: la cuenta que nombra el `CLEAR_TABLE`. ANDROID elige `orderId` o `localOrderId` con la sesión de ESE momento, que pudo
 * ascender o cerrarse mientras `/clear` esperaba la red (Codex r1 #1): un id local puede llegar como `orderId`. Si no es una cuenta de
 * la sucursal, se busca como id local (mismo camino que las demás operaciones). Sólo decide el ACK sin cambios, que no escribe nada.
 */
async function cuentaQueQuisoSoltar(
  venueId: string,
  payload: Record<string, unknown>,
  localRefMap: Map<string, string>,
): Promise<string | null> {
  const id = await resolveOrderId(venueId, payload, localRefMap)
  if (!id || typeof payload.localOrderId === 'string') return id
  if (await prisma.order.findFirst({ where: { id, venueId }, select: { id: true } })) return id
  return resolveOrderId(venueId, { localOrderId: id }, localRefMap)
}

/**
 * naf9f31c (encargo 64000e): la cuenta que nombra el `CLEAR_TABLE` existe en la sucursal pero hoy está en OTRA mesa (o en
 * ninguna): otro aparato la movió mientras el plano de quien la cobró iba atrasado. No hay nada suyo que liberar en `tableId`:
 * liberarla le borraba el estado a la mesa vieja (una reservación) y dejaba un `TABLE_CLEARED` falso. La mesa nueva la suelta
 * el cobro (`releaseTableIfSettled`). Sólo decide el ACK sin cambios, que no escribe nada.
 */
async function cuentaDeLaSucursal(venueId: string, orderId: string): Promise<{ id: string; tableId: string | null } | null> {
  return prisma.order.findFirst({ where: { id: orderId, venueId }, select: { id: true, tableId: true } })
}

/**
 * D75: la cuenta del aparato ya no debe (cerrada, anulada o pagada) y lo que debe la mesa es OTRA cuenta.
 * ponytail: se decide sin el candado de la mesa. Si la otra cuenta se salda o se anula justo después, la mesa la libera ese cobro o esa
 * anulación (`releaseTableIfSettled`), no este intent; si aparece otra justo antes de liberar, sale el rechazo de hoy.
 */
async function nadaSuyoQueLiberar(venueId: string, tableId: string, orderId: string): Promise<boolean> {
  const suya = await prisma.order.findFirst({ where: { id: orderId, venueId }, select: { status: true, paymentStatus: true } })
  if (!suya || !(['COMPLETED', 'CANCELLED', 'DELETED'].includes(suya.status) || suya.paymentStatus === 'PAID')) return false
  const otraQueDebe = await prisma.order.findFirst({
    where: {
      venueId,
      tableId,
      id: { not: orderId },
      status: { notIn: ['COMPLETED', 'CANCELLED', 'DELETED'] },
      paymentStatus: { not: 'PAID' },
    },
    select: { id: true },
  })
  return otraQueDebe !== null
}

const NOTA_VIGENTE_MS = 24 * 60 * 60 * 1000

/**
 * D75b: la cuenta aparte que ESTE aparato abrió sin red en esta mesa (nota `MESA_SIN_RED_EN_CUENTA_APARTE` con su `deviceId`), si ya
 * no debe, TODO lo que debe la mesa son cuentas que ya estaban cuando nació (`otrasCuentas` de la nota) y ninguna de ellas cambió
 * después de la nota. Si no → null (el rechazo de hoy):
 * - una cuenta nacida después;
 * - una que cambió después (Codex r1 #1: el aparato le cobró un abono a otra cuenta y el CLEAR puede ser de ESA);
 * - otro aparato;
 * - una nota de más de 24 h;
 * - la cuenta aparte todavía debiendo.
 *
 * Sin tope de cuentas (Codex r1 #2). Sólo decide el ACK sin cambios, que no escribe nada.
 */
async function cuentaAparteDelAparatoSaldada(venueId: string, tableId: string, deviceId: string): Promise<string | null> {
  const queDeben: Prisma.OrderWhereInput = {
    venueId,
    tableId,
    status: { notIn: ['COMPLETED', 'CANCELLED', 'DELETED'] },
    paymentStatus: { not: 'PAID' },
  }
  // Sin nada que deba, el CLEAR_TABLE de hoy libera la mesa: el camino de todos los días no paga la búsqueda de la nota.
  if (!(await prisma.order.findFirst({ where: queDeben, select: { id: true } }))) return null
  const nota = await prisma.activityLog.findFirst({
    where: {
      venueId,
      // D7 (Codex r0 #7): también la cuenta aparte de una ronda tardía (su nota trae `otrasCuentas` y `deviceId` igual).
      action: { in: ['MESA_SIN_RED_EN_CUENTA_APARTE', NOTA_RONDA_TARDIA] },
      entity: 'Order',
      createdAt: { gte: new Date(Date.now() - NOTA_VIGENTE_MS) },
      AND: [{ data: { path: ['tableId'], equals: tableId } }, { data: { path: ['deviceId'], equals: deviceId } }],
    },
    orderBy: { createdAt: 'desc' },
    select: { entityId: true, data: true, createdAt: true },
  })
  const otrasCuentas = (nota?.data as { otrasCuentas?: unknown } | null)?.otrasCuentas
  if (!nota?.entityId || !Array.isArray(otrasCuentas)) return null
  const conocidas = otrasCuentas.filter((id): id is string => typeof id === 'string')
  const nuevaOTocada = await prisma.order.findFirst({
    where: {
      ...queDeben,
      OR: [{ id: { notIn: [...conocidas, nota.entityId] } }, { id: { in: conocidas }, updatedAt: { gt: nota.createdAt } }],
    },
    select: { id: true },
  })
  if (nuevaOTocada) return null
  return (await nadaSuyoQueLiberar(venueId, tableId, nota.entityId)) ? nota.entityId : null
}

/** Lo que pedía el toque ya es cierto (o no había nada que rebajar) y no se escribió nada: la cola lo contesta hecho, sin «por revisar». */
const DESCUENTO_QUE_YA_ESTA: ReadonlySet<string> = new Set([DESCUENTO_YA_APLICADO, 'DESCUENTO_SIN_IMPORTE'])

/** Tope de renglones de `baseItemIds` (una cuenta real trae decenas; esto sólo acota un payload hostil). */
export const TOPE_BASE_DE_LA_COLA = 500

/**
 * hz:a3cf9914:D15: `baseItemIds` de `APPLY_DISCOUNT` y `COMP_ORDER` = los renglones que la caja veía al dar la cortesía sin red, cada uno
 * con su id del SERVIDOR o, si lo envió sin red, con su llave EXACTA de renglón: `sync:<ronda>:<n>`, y la de cada pieza de un combo,
 * `sync:<ronda>:<n>:g:<grupo>` (la que ya estampa la tablet; `sync:<ronda>:<n>` a secas no nombra sus piezas: Codex r5 #2). Ausente o
 * null ⇒ sin lista (como hoy). Presente pero mal formado (no lista, un renglón vacío o que no es texto, más del tope) ⇒ `'INVALIDO'`.
 * `[]` vale: la caja no veía nada.
 */
export function baseDeLaCola(raw: unknown): string[] | null | 'INVALIDO' {
  if (raw === undefined || raw === null) return null
  // Codex r1 #1: una lista VACÍA vale (la caja no veía productos ⇒ la cortesía no regala nada), distinta de «sin lista».
  if (!Array.isArray(raw) || raw.length > TOPE_BASE_DE_LA_COLA) return 'INVALIDO'
  if (!raw.every(x => typeof x === 'string' && x.trim().length > 0 && x.length <= 256)) return 'INVALIDO'
  return [...new Set(raw as string[])]
}

/**
 * Resuelve items del cheque cuando el cliente estaba offline.
 *
 * 🔑 Por qué no bastan los itemIds: una ronda enviada sin red entra por
 * ADD_ITEMS, que inyecta el externalId determinista `sync:<intentId>:<idx>`
 * (el ÚNICO identificador que el dispositivo conoce antes de sincronizar —
 * el id de server todavía no existe). El FIFO por dispositivo garantiza que
 * ese ADD_ITEMS ya corrió cuando llega el SPLIT, así que aquí aceptamos ambas
 * formas y las traducimos a ids reales.
 *
 * 🔴 MONEY: resolución TODO-O-NADA. Si una sola referencia no resuelve,
 * rechazamos en vez de separar el subconjunto que sí resolvió — un cheque
 * partido a medias cobra de menos a un cliente y de más al otro, y el mesero
 * no tiene forma de notarlo. Mejor un rechazo visible en cuarentena.
 */
async function resolveItemIds(orderId: string, refs: unknown): Promise<{ ids: string[]; sinResolver: number } | null> {
  const leidas = leerReferencias(refs)
  if (!leidas) return null
  const { directIds, externalIds } = leidas

  const rows = await prisma.orderItem.findMany({
    where: {
      orderId,
      OR: [...(directIds.length ? [{ id: { in: directIds } }] : []), ...(externalIds.length ? [{ externalId: { in: externalIds } }] : [])],
    },
    select: { id: true },
  })
  const ids = [...new Set(rows.map(r => r.id))]
  return { ids, sinResolver: directIds.length + externalIds.length - ids.length }
}

/**
 * SPLIT_ORDER — payload: {
 *   orderId | localOrderId,                              // cheque origen
 *   itemRefs: [{ id? } | { externalId? } | "itemId"],    // qué se separa
 *   newLocalOrderId?,                                    // id local del cheque nuevo
 *   rechazarSiCobraLaTerminal?: true                     // con la terminal cobrándola se rechaza, no espera (`esperaAlCobroDeLaTerminal`)
 * }
 *
 * Delega en el MISMO splitOrderItems que la ruta online, así que hereda sus
 * guards de dinero (no separar cuentas pagadas, ni con descuento/cargo manual
 * aplicado sobre el total completo). Esos rechazos son permanentes → cuarentena.
 *
 * El id del cheque NUEVO se mapea a newLocalOrderId: así un PAY_CASH posterior
 * sobre el cheque separado resuelve sin que el dispositivo haya visto jamás el
 * id real (mismo mecanismo que OPEN_TABLE).
 *
 * hz:cf2c4372:D4: con `newLocalOrderId` (la llave) hay UN desenlace: si ya se separó con ella se contesta con eso, antes de mirar la mesa,
 * que pudo cambiar después; si no, la separación deja su huella y su rechazo cierra la reserva en su misma transacción. Sin llave, como
 * siempre.
 */
async function applySplitOrder(
  venueId: string,
  staffId: string,
  intent: SyncIntentInput,
  localRefMap: Map<string, string>,
  cerrarRechazo: CerrarRechazo,
  dejarHuella?: DejarHuella,
): Promise<SyncIntentAck> {
  const { itemRefs } = intent.payload
  const llave = leerLlaveDeSeparar(intent.payload.newLocalOrderId)
  const hecha = llave ? await separacionYaHecha(prisma, venueId, llave, itemRefs) : null
  if (hecha && !hecha.esLaMisma) throw llaveConOtrosProductos(hecha.resultado.created.id)
  if (hecha) return ackDeSeparar(intent.id, hecha.resultado, llave, localRefMap)

  await assertTableService(venueId)
  const orderId = await resolveOrderId(venueId, intent.payload, localRefMap)
  if (!orderId) return sinCuenta(venueId, intent, 'SPLIT_ORDER requiere orderId/localOrderId')
  await assertOwnership(venueId, staffId, orderId)

  // Con llave, un renglón que ya no está en la cuenta también se resuelve: quizá se lo llevó la llamada directa de este mismo toque.
  const resolved = llave
    ? await renglonesDelNegocio(prisma, venueId, itemRefs, fila => fila.orderId === orderId)
    : await resolveItemIds(orderId, itemRefs)
  if (!resolved) return invalid(intent, 'SPLIT_ORDER requiere itemRefs')
  if (resolved.sinResolver > 0 || resolved.ids.length === 0) throw itemsSinResolver()

  const opciones: [orderMobileService.OpcionesDeSeparar?] = llave
    ? [{ newLocalOrderId: llave, dejarHuella, cola: { reserva: intent.id, cerrarRechazo } }]
    : []
  const result = await orderMobileService.splitOrderItems(venueId, orderId, resolved.ids, staffId, ...opciones)
  return ackDeSeparar(intent.id, result, llave, localRefMap)
}

/**
 * SPLIT_BY_SEAT — payload: {
 *   orderId | localOrderId,
 *   seatLocalOrderIds?: { "<asiento>": "<uuid local>" }   // asiento → id local
 * }
 *
 * Divide en un cheque POR ASIENTO, atómico (o se parte completa, o no se parte).
 * El asiento más bajo se queda en la cuenta original.
 *
 * 🔑 Por qué el mapa asiento→id local: esto crea N cheques de golpe, y cada uno
 * puede recibir un cobro después. Con un solo id local no alcanzaría para saber
 * a cuál aterriza cada pago. El dispositivo genera un uuid por asiento ANTES de
 * enviar; aquí mapeamos cada cheque creado al uuid de SU asiento. Los uuids de
 * asientos que el server no llegó a crear (p.ej. el más bajo, que se queda)
 * simplemente no se mapean — sobrar es inofensivo, faltar no.
 */
async function applySplitBySeat(
  venueId: string,
  staffId: string,
  intent: SyncIntentInput,
  localRefMap: Map<string, string>,
): Promise<SyncIntentAck> {
  await assertTableService(venueId)
  const orderId = await resolveOrderId(venueId, intent.payload, localRefMap)
  if (!orderId) return sinCuenta(venueId, intent, 'SPLIT_BY_SEAT requiere orderId/localOrderId')
  await assertOwnership(venueId, staffId, orderId)

  const seatMapRaw = intent.payload.seatLocalOrderIds
  const seatMap: Record<string, string> =
    seatMapRaw && typeof seatMapRaw === 'object' && !Array.isArray(seatMapRaw) ? (seatMapRaw as Record<string, string>) : {}

  let result: Awaited<ReturnType<typeof orderMobileService.splitOrderBySeat>>
  try {
    result = await orderMobileService.splitOrderBySeat(venueId, orderId, staffId)
  } catch (error) {
    if ((error as { code?: unknown })?.code !== CUENTA_YA_POR_PUESTO) throw error
    return { id: intent.id, status: 'ACKED', result: { orderId, created: [] } }
  }

  const mapped: Array<{ seat: number; orderId: string; localOrderId?: string }> = []
  for (const created of result.created) {
    const localOrderId = seatMap[String(created.seat)]
    if (typeof localOrderId === 'string' && localOrderId.length > 0) {
      localRefMap.set(localOrderId, created.id)
      mapped.push({ seat: created.seat, orderId: created.id, localOrderId })
    } else {
      mapped.push({ seat: created.seat, orderId: created.id })
    }
  }

  return {
    id: intent.id,
    status: 'ACKED',
    result: { orderId, sourceSeat: result.source.seat, created: mapped },
  }
}

/**
 * MERGE_ORDERS — payload: {
 *   orderId | localOrderId,                    // cheque DESTINO (sobrevive)
 *   sourceOrderId | sourceLocalOrderId,        // cheque ORIGEN (se absorbe)
 *   porCuenta?,                                // true: el POS nuevo une cuenta por cuenta (fichas de barra)
 *   esperado?: { destino: { tableId }, origenes: [{ orderId | id local del origen, tableId }] }, // Ola 4 (409 ORDER_MOVED)
 *   deshacerSeparacion?: true,                 // «Deshacer separación» de esa pareja (T-S); otra cosa ⇒ REJECTED INVALID_PAYLOAD
 * }
 *
 * Ambos lados aceptan id local porque offline se pueden fusionar dos cheques
 * que nacieron sin red (p.ej. abrir mesa + separar, y luego juntarlos otra vez).
 * Propiedad de mesa se valida en AMBOS: absorber el cheque de otro mesero es
 * modificar el suyo.
 */
async function applyMergeOrders(
  venueId: string,
  staffId: string,
  intent: SyncIntentInput,
  localRefMap: Map<string, string>,
  deviceId: string,
): Promise<SyncIntentAck> {
  await assertTableService(venueId)
  const p = intent.payload
  const destino = await resolverCuenta(venueId, p.orderId, p.localOrderId, localRefMap)
  const origen = await resolverCuenta(venueId, p.sourceOrderId, p.sourceLocalOrderId, localRefMap)
  if (destino.choque || origen.choque) {
    return invalid(intent, 'MERGE_ORDERS: el id directo y el local nombran cuentas distintas')
  }
  const targetOrderId = destino.id
  const sourceOrderId = origen.id
  if (!targetOrderId || !sourceOrderId) {
    return sinCuenta(venueId, intent, 'MERGE_ORDERS requiere el cheque destino y el origen (orderId/localOrderId)')
  }
  // Ola 4/5: `esperado` (dónde los vio el POS). Su origen se traduce igual (id del servidor o local) y debe ser la MISMA cuenta que el
  // origen; mal formado u otra cuenta ⇒ REJECTED INVALID_PAYLOAD. ORDER_MOVED también es definitivo.
  const forma = formaDeEsperadoDeUnir(p.esperado)
  const esperado = forma && {
    ...forma,
    origenes: await Promise.all(
      // Los campos del origen ya resolvieron a `sourceOrderId` sin choque (incluido el hijo de una división); otro id se traduce aparte.
      forma.origenes.map(async o => ({
        ...o,
        orderId:
          o.orderId === p.sourceOrderId || o.orderId === p.sourceLocalOrderId
            ? sourceOrderId
            : ((await resolverCuenta(venueId, o.orderId, undefined, localRefMap)).id ?? o.orderId),
      })),
    ),
  }
  exigirQueNombreAlOrigen(esperado, sourceOrderId)
  // Una cuenta que no existe aquí no puede probar su recibo (RETRY para siempre, frenaría la cola): se rechaza antes de apartar nada.
  const existen = await prisma.order.findMany({
    where: { id: { in: [targetOrderId, sourceOrderId] }, venueId },
    select: { id: true },
    take: 2,
  })
  const falta = [targetOrderId, sourceOrderId].find(id => !existen.some(o => o.id === id))
  if (falta) {
    const message = falta === targetOrderId ? 'Cuenta destino no encontrada' : 'Cuenta origen no encontrada'
    return { id: intent.id, status: 'REJECTED', errorCode: 'BUSINESS_RULE', message }
  }
  // 🔴 hz:b7db38c8:D1 · el MISMO recibo que el POST de ese toque (`http:v1:<id del intent>`): si la unión ya entró y se perdió la
  // respuesta, contesta lo de la primera vez. El POS nuevo une cuenta por cuenta (`porCuenta`); sin la marca, REJECTED (no es transitorio).
  const { unirCuentasConRecibo } = await import('./unirCuentas.mobile.service')
  const { reply } = await unirCuentasConRecibo({
    venueId,
    orderId: targetOrderId,
    sourceOrderId,
    staffId,
    unir: { porCuenta: p.porCuenta === true, esperado, deshacerSeparacion: leerDeshacerSeparacion(p.deshacerSeparacion) },
    operation: { version: 1, id: llaveDelIntent(intent.id), deviceId: aparatoDeLaLlave(deviceId) },
    cola: { soloSusMesas: await soloPuedeTocarSusMesas(venueId, staffId) },
  })
  const noAplicado = ackDelReciboNoAplicado(intent, reply)
  if (noAplicado) return noAplicado
  return ackDeUnion(venueId, intent, targetOrderId, sourceOrderId)
}

async function ackDeUnion(venueId: string, intent: SyncIntentInput, orderId: string, mergedFromOrderId: string): Promise<SyncIntentAck> {
  const current = await prisma.order.findFirst({ where: { id: orderId, venueId }, select: { version: true } })
  return { id: intent.id, status: 'ACKED', result: { orderId, mergedFromOrderId, version: current?.version ?? undefined } }
}

/**
 * hz:b7db38c8:D1 (Codex r3 #4): la unión entró por su POST, se perdió la respuesta y la cola la reenvía con otra persona en sesión o
 * sin el permiso de hoy. Rechazarla decía «1 operación necesita revisión» de algo que sí pasó. Si el recibo de ESE toque, del mismo
 * aparato, dice APLICADA, se contesta con él: no une nada. Sin recibo aplicado, null: el rechazo de siempre.
 * hz:a3cf9914:D23 y hz:552def0b:D1: igual con un descuento del catálogo o una cortesía de cuenta que ya entró: no se aplica otra vez.
 */
async function ackDelToqueYaHecho(venueId: string, deviceId: string, intent: SyncIntentInput): Promise<SyncIntentAck | null> {
  if (intent.type !== 'MERGE_ORDERS' && intent.type !== 'APPLY_DISCOUNT' && intent.type !== 'COMP_ORDER') return null
  const { envelopeSchema, HTTP_PREFIX } = await import('./http-operation.mobile.service')
  const recibo = await prisma.posSyncIntent.findUnique({
    where: { venueId_idempotencyKey: { venueId, idempotencyKey: HTTP_PREFIX + llaveDelIntent(intent.id) } },
    select: { deviceId: true, resultJson: true },
  })
  if (recibo?.deviceId !== aparatoDeLaLlave(deviceId)) return null
  const sobre = envelopeSchema.safeParse(recibo.resultJson)
  if (!sobre.success || sobre.data.outcome !== 'APPLIED') return null
  if (intent.type === 'MERGE_ORDERS' && sobre.data.action === 'mergeOrders')
    return ackDeUnion(venueId, intent, sobre.data.request.refs.orderId, sobre.data.request.refs.sourceOrderId)
  if (
    (intent.type === 'APPLY_DISCOUNT' && sobre.data.action === 'applyOrderDiscount') ||
    (intent.type === 'COMP_ORDER' && sobre.data.action === 'compWholeOrder')
  ) {
    const { orderId } = sobre.data.request.refs
    const cuenta = await prisma.order.findFirst({ where: { id: orderId, venueId }, select: { version: true } })
    return { id: intent.id, status: 'ACKED', result: { orderId, version: cuenta?.version ?? undefined } }
  }
  return null
}

/**
 * Lo que YA pasó, para quien hoy no puede reproducirlo (otra persona o sin permiso): la unión y el descuento del catálogo por su recibo,
 * la separación por su llave.
 */
async function ackDeLoYaHecho(
  venueId: string,
  deviceId: string,
  intent: SyncIntentInput,
  localRefMap: Map<string, string>,
): Promise<SyncIntentAck | null> {
  const llave = llaveDeLaCola(intent)
  if (!llave) return ackDelToqueYaHecho(venueId, deviceId, intent)
  const hecha = await separacionYaHecha(prisma, venueId, llave, intent.payload.itemRefs)
  return hecha?.esLaMisma ? ackDeSeparar(intent.id, hecha.resultado, llave, localRefMap) : null
}

function invalid(intent: SyncIntentInput, message: string): SyncIntentAck {
  return { id: intent.id, status: 'REJECTED', errorCode: 'INVALID_PAYLOAD', message }
}

/** ¿Es la llave de una separación que se rechazó? Esa cuenta nunca nació. */
async function esLlaveCerrada(venueId: string, llave: unknown): Promise<boolean> {
  const desenlace = typeof llave === 'string' && llave ? await desenlaceDeLaLlave(prisma, venueId, llave) : null
  return !!desenlace && 'cerrada' in desenlace
}

/** La operación no encontró su cuenta: si iba a nacer de una separación rechazada, dice qué revisar. */
async function sinCuenta(venueId: string, intent: SyncIntentInput, message: string): Promise<SyncIntentAck> {
  const { localOrderId, sourceLocalOrderId } = intent.payload
  const cerrada = (await esLlaveCerrada(venueId, localOrderId)) || (await esLlaveCerrada(venueId, sourceLocalOrderId))
  return invalid(intent, cerrada ? 'La cuenta separada no se pudo crear. Revisa la cuenta original.' : message)
}

/** hz:2eb4740a:D9: «salió en papel» le quita la comanda a la pantalla de cocina sólo si la manda quien envía rondas, cobra o cambia cuentas. */
const RETIRAN_DE_COCINA = ['orders:create', 'payments:create', 'orders:update']

/**
 * KDS_TICKET_MARK — payload: { sourceKey, stationId?, action: 'BUMP' | 'FALLBACK_PRINTED', label? }
 * La pantalla marcó LISTO sin red, o la caja imprimió la comanda en papel de respaldo (spec 2026-09-27 §3). Se junta
 * con la comanda por su FOLIO, antes o después de que el servidor la arme.
 *
 * SIEMPRE ACK, salvo un error transitorio de base (RETRY): una marca de cocina jamás va a cuarentena ni detiene los
 * cobros encolados detrás de ella. El servidor la conoce ANTES que las apps (orden de despliegue: backend primero);
 * Android e iOS la agregan en sus fases 3.4 y 3.5.
 */

async function applyKdsTicketMark(
  venueId: string,
  intent: SyncIntentInput,
  authorize?: (intent: SyncIntentInput, requiredPermission: string) => boolean,
): Promise<SyncIntentAck> {
  const p = intent.payload ?? {}
  const sourceKey = typeof p.sourceKey === 'string' ? p.sourceKey.trim() : ''
  const action = p.action === 'BUMP' || p.action === 'FALLBACK_PRINTED' ? p.action : null
  if (!FOLIO_VALIDO.test(sourceKey) || !action) {
    logger.warn(`⚠️ [POS SYNC] KDS_TICKET_MARK ilegible — se reconoce y se ignora (intent ${intent.id})`)
    return { id: intent.id, status: 'ACKED', result: { ignored: 'INVALID_PAYLOAD' } }
  }
  try {
    await markKitchenTicket({
      venueId,
      sourceKey,
      stationId: typeof p.stationId === 'string' && p.stationId ? p.stationId : null,
      action,
      label: typeof p.label === 'string' ? p.label : null,
      at: horaDelToque(intent.createdAtLocal) ?? llegadaDeLaPeticion(),
      soloNota: action === 'FALLBACK_PRINTED' && !!authorize && !RETIRAN_DE_COCINA.some(permiso => authorize(intent, permiso)),
    })
    return { id: intent.id, status: 'ACKED', result: { sourceKey, action } }
  } catch (error: any) {
    const errorCode = error?.errorCode ?? error?.code ?? 'KDS_MARK_FAILED'
    if (esErrorTransitorio(error)) throw error // applyIntent lo convierte en RETRY
    logger.error(`[POS SYNC] KDS_TICKET_MARK no se aplicó (${errorCode}); se reconoce para no bloquear la cola (intent ${intent.id})`)
    return { id: intent.id, status: 'ACKED', result: { ignored: errorCode } }
  }
}

// ─── Estado de sync (dashboard/MCP) ─────────────────────────────────────────

/** Últimos intents procesados del venue — visibilidad de replays y rechazos. */
export async function getRecentIntents(venueId: string, limit = 50) {
  return prisma.posSyncIntent.findMany({
    // Ni las operaciones HTTP ni el cierre de un cobro con saldo (hz:a029cb6b:D26) son ventas de la cola sin red.
    where: { venueId, type: { notIn: ['HTTP_OP_V1', TIPO_CIERRE_DE_LLAVE, TIPO_ESPERA_DE_COCINA] } },
    orderBy: { createdAt: 'desc' },
    take: Math.min(limit, 200),
    select: {
      id: true,
      deviceId: true,
      staffId: true,
      seq: true,
      type: true,
      status: true,
      errorCode: true,
      createdAt: true,
    },
  })
}
