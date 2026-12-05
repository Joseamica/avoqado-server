import type { PrismaClient } from '@prisma/client'
import { Prisma, ShiftStatus } from '@prisma/client'
import { createHash, randomUUID } from 'node:crypto'

import logger from '../../config/logger'
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError } from '../../errors/AppError'
import prisma from '../../utils/prismaClient'
import { deliverPosCommand } from '../../communication/rabbitmq/commandListener'
import { logAction } from '../dashboard/activity-log.service'
import { AUTO_CLOSED_BY_NAME, businessDayStart } from './cashDrawerAutoClose'
import { lockShiftLifecycleForVenue } from './shiftLifecycleLock'
import { type Caja, cajaDeLaPeticion, cajaKey, sesionAbiertaWhere } from './cajaDelAparato'
import { adoptarAntesDeFirmar, adoptarLoDeAntesDeAbrir, DRAWER_REFUND_NOTE_PREFIX, NOTA_ANTES_DE_ABRIR } from './cashDrawerPosting'
import { olvidarCajasAbiertas } from './cajasAbiertasEnMemoria'
import { aparatoDeLaPeticion } from '../../utils/aparatoDelPos'

/** La caja de siempre (`cashRegisterId = null`). */
const CAJA_PRINCIPAL: Caja = { tipo: 'PRINCIPAL' }

/**
 * La caja que dice una fila (turno, gaveta o pago): su `cashRegisterId`, sólo si es una caja de ESTA sucursal; si no (o si es nula),
 * la principal. Sólo consulta cuando la fila trae una caja extra.
 */
export async function cajaDeLaFila(
  db: Pick<Prisma.TransactionClient, 'cashRegister'>,
  venueId: string,
  cashRegisterId: string | null | undefined,
): Promise<Caja> {
  if (!cashRegisterId) return CAJA_PRINCIPAL
  const fila = await db.cashRegister.findFirst({ where: { id: cashRegisterId, venueId }, select: { id: true } })
  return fila ? { tipo: 'EXTRA', id: fila.id } : CAJA_PRINCIPAL
}

/** La caja del turno `shiftId` de esta sucursal (la principal si no se encuentra). */
async function cajaDelTurno(venueId: string, shiftId: string): Promise<Caja> {
  const turno = await prisma.shift.findFirst({ where: { id: shiftId, venueId }, select: { cashRegisterId: true } })
  return cajaDeLaFila(prisma, venueId, turno?.cashRegisterId)
}

/** Acepta el cliente de Prisma o un `tx`: los sitios que atan dinero llaman desde ambos. */
export type ShiftReader = Pick<PrismaClient, 'shift'> | Pick<Prisma.TransactionClient, 'shift'>

/**
 * El turno de caja es del NEGOCIO, no de la persona (decisión del founder, 2-sep-2026).
 *
 * Antes cada cobro buscaba «el turno abierto de QUIEN cobra» (`{ venueId, staffId, OPEN }`),
 * y el selector «Vendedor» de Cobrar cambia ese `staffId` en cada cobro: quien no había
 * abierto turno cobraba FUERA de todo turno, sin aviso. Testarudo, 1-sep-2026: 78 de 92
 * cobros ($10,337 de $12,002) sin turno; el dashboard decía $1,772.
 *
 * `openShiftForVenue` ya obliga a UN turno abierto por venue, así que «el abierto del
 * negocio» es único. Quién vendió sigue viviendo en `Payment.processedById`.
 *
 * 🔴 Es el ÚNICO sitio que resuelve el turno abierto para atar dinero, y
 * `tests/unit/services/shared/turnoDeCaja.guard.test.ts` es la prueba estática que falla si
 * alguien vuelve a filtrar por `staffId` en los 8 sitios que antes lo hacían (7 archivos):
 *
 *   1. `tpv/payment.tpv.service.ts`      → `recordOrderPayment` y `recordFastPayment` (2)
 *   2. `tpv/refund.tpv.service.ts`       → `recordRefund`
 *   3. `tpv/order.tpv.service.ts`        → `createOrderWithItems` (dentro de `tx`)
 *   4. `dashboard/manualPayment.service.ts`   → `createManualPayment` (dentro de `tx`)
 *   5. `dashboard/refund.dashboard.service.ts` → `issueRefund`
 *   6. `mobile/order.mobile.service.ts`  → `payCashOrder`
 *   7. `mobile/refund.mobile.service.ts` → `createRefund` (dentro de `tx`)
 *
 * ⚠️ No confundir con `getCurrentShift` (`tpv/shift.tpv.service.ts`), que consulta
 * `{ venueId, endTime: null }` SIN `status` porque es para la PANTALLA. Aquí se exige
 * `status: 'OPEN'` a propósito: mientras un turno está en `CLOSING` (cierre en curso) este
 * helper devuelve `null` y un cobro en esa ventana de milisegundos cae sin turno — límite
 * conocido y aceptado (decisión del controlador, 2-sep-2026); lo rediseña la Fase 2.
 */
export async function turnoAbiertoDeLaCaja(db: ShiftReader, venueId: string, caja: Caja): Promise<{ id: string } | null> {
  const shift = await db.shift.findFirst({
    // Parte del MISMO «vivo» que la apertura y lo estrecha a OPEN: un CLOSING no puede recibir
    // dinero (ver el comentario de `turnoVivoWhere`).
    where: { ...turnoVivoWhere(venueId, caja), status: ShiftStatus.OPEN },
    orderBy: { startTime: 'desc' },
    select: { id: true },
  })
  return shift ? { id: shift.id } : null
}

/**
 * Máquina de efectivo (R3#8, Codex r1 #13): el mismo turno que `turnoAbiertoDeLaCaja`, con su inicio, para la PC sin gaveta que lo
 * guarda y lo manda con la venta (el servidor compara la hora del comprobante contra inicio y fin). `null` = no hay turno abierto.
 */
export async function turnoDelNegocioAhora(venueId: string, caja: Caja): Promise<{ shiftId: string; startTime: Date } | null> {
  // El turno vivo sale del ÚNICO lector (`turnoAbiertoDeLaCaja`); el inicio no cambia nunca, así que leerlo después es seguro.
  const vivo = await turnoAbiertoDeLaCaja(prisma, venueId, caja)
  if (!vivo) return null
  const shift = await prisma.shift.findFirst({ where: { id: vivo.id, venueId }, select: { startTime: true } })
  return shift ? { shiftId: vivo.id, startTime: shift.startTime } : null
}

/** `GET …/shifts/business-current`: el turno de la caja del aparato que pregunta (la principal sin aparato o con su app vieja). */
export async function turnoDeLaCajaDelAparatoAhora(venueId: string): Promise<{ shiftId: string; startTime: Date } | null> {
  return turnoDelNegocioAhora(venueId, await cajaDeLaPeticion(prisma, venueId))
}

/**
 * Los estados en los que el turno de un negocio sigue VIVO. `CLOSED` NO está, y ésa es la
 * definición entera.
 */
export const ESTADOS_DE_TURNO_VIVO = [ShiftStatus.OPEN, ShiftStatus.CLOSING] as const

/**
 * 🔴 «¿HAY UN TURNO VIVO EN ESTE NEGOCIO?» — UNA sola definición, dos consumidores.
 *
 * La apertura y el claim del dinero divergían, y esa divergencia ERA el defecto (P1.2 de la
 * auditoría del 4-sep-2026): `abrirTurnoDeCaja` buscaba `{ venueId, endTime: null }` a secas, sin
 * filtrar por estado, así que un turno **CERRADO con `endTime` nulo** —lo que produce una
 * corrección a mano en Postgres, o el P1.1 antes de cerrarse— se REUSABA como el turno abierto del
 * negocio: la app decía «ya hay turno» y el lector del turno abierto seguía devolviendo `null`, así
 * que cada cobro del día nacía sin turno, sin un solo error.
 *
 * Las dos piezas del predicado, y por qué ninguna sobra:
 *
 *   · **`endTime: null`** — la razón original, que se conserva: un turno en `CLOSING` sigue con
 *     `endTime` nulo y su cierre puede REVERTIRSE a OPEN (`releaseShiftCloseClaim`). Abrir otro
 *     encima dejaría al venue con dos abiertos en cuanto ese cierre falle, y el índice único haría
 *     fallar la reversión dejando el turno atorado en CLOSING. Mientras hay cierre en curso, se espera.
 *   · **`status IN (OPEN, CLOSING)`** — lo que faltaba. Un `CLOSED` con `endTime` nulo no es un
 *     turno vivo: es una ANOMALÍA DE DATOS, y se trata como tal (`sanarTurnosCerradosSinCierre`).
 *
 * `turnoAbiertoDeLaCaja` parte de aquí y **estrecha** a `OPEN` porque un CLOSING no puede recibir
 * dinero. Es un estrechamiento visible, no un segundo predicado.
 */
export function turnoVivoWhere(venueId: string, caja: Caja): Prisma.ShiftWhereInput {
  // Varias cajas (hz:de3ca3e4:D1): cada caja tiene su turno. La principal es `cashRegisterId = null`; NINGUNA también (su efectivo no
  // va a un cajón, pero su venta sí cuenta en el turno de la principal). Nadie busca «el de la principal» sin decirlo.
  return { venueId, cashRegisterId: cajaKey(caja), endTime: null, status: { in: [...ESTADOS_DE_TURNO_VIVO] } }
}

/** Tope de anomalías que una sola apertura sana. Con una ya es raro; veinte es un incidente. */
const TOPE_DE_ANOMALIAS_POR_APERTURA = 20

/**
 * 🔴 SANA el estado imposible: un turno `CLOSED` con `endTime` nulo.
 *
 * La app no puede producirlo (el cierre siempre escribe los dos campos juntos), así que su
 * existencia significa que alguien escribió a mano en Postgres — que es exactamente la salida
 * obligada del P1.1 y del preflight de la migración del índice único parcial. Dejarlo tal cual
 * mantiene viva una fila que `cobroSinTurnoPerteneceAlTurno` no sabe leer y que confunde a
 * cualquiera que la mire.
 *
 * ⚠️ Consecuencia declarada de poner `endTime = ahora`: para un turno CLOSED el techo de adopción
 * de cobros huérfanos ES su `endTime`, y con `endTime` nulo ese turno no adoptaba NINGUNO. Al
 * sanarlo pasa a poder adoptar los huérfanos de sus propias órdenes ocurridos en `[startTime,
 * ahora]`. Se acepta a propósito: el `endTime` original ya se perdió, `ahora` es el único instante
 * que podemos afirmar, y una fila legible con su rastro en la bitácora vale más que una ilegible.
 *
 * Corre DENTRO del advisory lock del venue y ANTES de leer el turno vivo, para que la lectura vea
 * un mundo consistente. Devuelve los ids que ESTA llamada sanó (los que ganó el CAS), para que la
 * bitácora se escriba después del commit y fuera de la transacción.
 */
async function sanarTurnosCerradosSinCierre(tx: Prisma.TransactionClient, venueId: string, ahora: Date): Promise<string[]> {
  const anomalias = await tx.shift.findMany({
    where: { venueId, status: ShiftStatus.CLOSED, endTime: null },
    select: { id: true },
    orderBy: { startTime: 'asc' },
    take: TOPE_DE_ANOMALIAS_POR_APERTURA,
  })
  if (anomalias.length === 0) return []

  const ids = anomalias.map(a => a.id)
  // CAS: sólo se sana lo que SIGUE siendo la anomalía. Si otro aparato ganó, su `count` baja y no
  // se audita un arreglo que no hicimos nosotros.
  const sanadas = await tx.shift.updateMany({
    where: { id: { in: ids }, venueId, status: ShiftStatus.CLOSED, endTime: null },
    data: { endTime: ahora, updatedAt: ahora },
  })
  if (sanadas.count === 0) return []

  logger.error('[TURNO DE CAJA] Turno CERRADO con `endTime` nulo: estado que la app no produce, se sana al abrir', {
    venueId,
    ids,
    sanados: sanadas.count,
  })
  return ids
}

/**
 * 🔴 SANA el estado imposible ESPEJO: un turno `OPEN` que YA TIENE `endTime`.
 *
 * Tampoco lo produce la app (cerrar escribe `status` y `endTime` juntos): sale de una corrección a
 * mano en Postgres —la base local traía dos, en dos venues— o de un UPDATE parcial. Y es PEOR que
 * el zombi de arriba, porque no se reusa en silencio: **bloquea**. Para `turnoVivoWhere` no es
 * vivo (tiene `endTime`), así que la apertura no lo reusa e intenta CREAR; el índice único parcial
 * `Shift(venueId) WHERE status='OPEN'` lo rechaza, y el venue entero responde
 * **409 `CASH_SHIFT_ALREADY_OPEN` para siempre**: nadie puede abrir caja hasta que alguien vuelva a
 * tocar Postgres a mano. Lo cazó `/full-testing` el 5-sep-2026 en Venue 1 (`cmpe65bue063q9k92xu34sxq2`).
 *
 * La sanación va en la dirección que su propio `endTime` ya declara: el turno TERMINÓ, así que se
 * pasa a `CLOSED` conservando ese `endTime` (es el único dato cierto). CAS: sólo casa si sigue
 * siendo la anomalía. Mismo lugar y mismas reglas que `sanarTurnosCerradosSinCierre`: dentro del
 * advisory lock, antes de leer el turno vivo, con rastro en la bitácora.
 */
async function sanarTurnosAbiertosConCierre(tx: Prisma.TransactionClient, venueId: string, ahora: Date): Promise<string[]> {
  // 🔴 Cubre las DOS direcciones vivas con `endTime` puesto: OPEN (bloquea la apertura) y CLOSING
  // (no bloquea, pero nadie lo volvía a tocar: el vigilante, el release y el CAS del cierre exigen
  // `endTime` nulo, y el MCP lo contaba como activo para siempre). El `endTime` ya declara que
  // terminó: la sanación es la misma, a CLOSED.
  const anomalias = await tx.shift.findMany({
    where: { venueId, status: { in: [...ESTADOS_DE_TURNO_VIVO] }, endTime: { not: null } },
    select: { id: true },
    orderBy: { startTime: 'asc' },
    take: TOPE_DE_ANOMALIAS_POR_APERTURA,
  })
  if (anomalias.length === 0) return []

  const ids = anomalias.map(a => a.id)
  const sanadas = await tx.shift.updateMany({
    where: { id: { in: ids }, venueId, status: { in: [...ESTADOS_DE_TURNO_VIVO] }, endTime: { not: null } },
    data: { status: ShiftStatus.CLOSED, updatedAt: ahora },
  })
  if (sanadas.count === 0) return []

  logger.error(
    '[TURNO DE CAJA] Turno VIVO (OPEN/CLOSING) con `endTime`: estado que la app no produce y que bloquea o deja huérfano, se sana al abrir',
    {
      venueId,
      ids,
      sanados: sanadas.count,
    },
  )
  return ids
}

// ============================================================================
// ABRIR EL TURNO DE CAJA DEL NEGOCIO — UN SOLO GESTO
// ============================================================================

/**
 * 🔴 UN GESTO, DOS REGISTROS LIGADOS. Es la Fase 2 del turno de caja del negocio (3-sep-2026).
 *
 * Hoy el negocio abre DOS cosas cada mañana: la **Caja** en la tablet (con su fondo) y el **Turno**
 * en la PAX (con otro fondo). Testarudo, 1-sep-2026: la caja abrió a las 07:38 con $2,000 en un
 * Sunmi D3 y el turno a las 08:12 con $0 en la PAX — dos aperturas, dos fondos y dos cierres para
 * UNA sola caja física. El founder, que es quien lo pidió: «la persona va a pensar "abro mi turno
 * desde el POS con saldo inicial en abrir caja" — los confundirá».
 *
 * La respuesta NO es fusionar las tablas (decisión del 27-ago-2026: el `Shift` es la jornada de
 * venta y la `CashDrawerSession` el cajón físico; migrar todo a una perdería lo que cada una tiene).
 * Es que **cualquiera de los dos gestos deje los dos registros abiertos y LIGADOS**, y que ligar
 * gane siempre a duplicar. Como quien llama es la ruta que ya existe, las apps en la calle reciben
 * el gesto único **sin actualizarse**.
 *
 * ── Las cuatro ramas ──────────────────────────────────────────────────────────
 *   · no hay nada        → crea las dos con el MISMO fondo y las liga
 *   · ya hay caja        → crea el turno y lo liga a esa caja (el caso de Testarudo)
 *   · ya hay turno       → crea la caja y la liga a ese turno
 *   · ya hay las dos     → no crea nada; devuelve las que hay (una apertura encolada sin red no
 *                          rebota, sólo confirma lo que ya estaba)
 *
 * 🔴 **El fondo de lo que ya estaba NUNCA se pisa.** Si la caja se abrió con $2,000 contados, esos
 * $2,000 siguen siendo el fondo aunque el segundo gesto teclee otra cosa: el dinero que alguien
 * contó gana sobre el que alguien tecleó después.
 *
 * ── El relevo NO es un cierre por reloj ───────────────────────────────────────
 *
 * El founder vetó el cierre automático de turnos (2-sep-2026). Lo que esto hace es distinto: si al
 * abrir encuentra un turno que quedó abierto de un **día de negocio anterior**, lo cierra **sin
 * conteo** y abre el nuevo. El corte de las 04:00 en la zona del venue —el mismo de
 * `cashDrawerAutoClose`, que es el default de Toast— se usa **sólo para decidir «es de otro día»**,
 * nunca para cerrar por la hora: a las 02:00 todavía corre el día de negocio de ayer, y un turno
 * del MISMO día se reusa tal cual por muchas horas que lleve abierto.
 *
 * 🔴 Y el cierre del relevo **no inventa un conteo**: `endingCash`, `cashDeclared` y
 * `cashDifference` se quedan como estén (normalmente NULL). Escribir un 0 diría «alguien contó y
 * había cero» y le firmaría al cajero un faltante del tamaño de las ventas del día. Es la misma
 * regla dura del auto-cierre de caja.
 *
 * ── Concurrencia ──────────────────────────────────────────────────────────────
 *
 * Dos terminales que abren a la vez no pueden dejar dos turnos ni dos cajas: lo impiden los índices
 * únicos PARCIALES de la base — `Shift(venueId) WHERE status='OPEN'` (migración
 * `20260903030000_shift_one_open_per_venue`) y `CashDrawerSession(venueId) WHERE status='OPEN'`
 * (`20260827151634`) —, y los DOS choques se traducen aquí al MISMO `ConflictError` que las apps ya
 * entienden, nunca a un 500. El check previo es la respuesta amable del caso normal; el índice es
 * lo que de verdad evita la carrera.
 */
export type OrigenDeLaApertura = 'CAJA_MOVIL' | 'TURNO_TPV' | 'DASHBOARD'

export interface TpvOpeningOperation {
  operationId: string
  terminalSerial: string
  isOfflineReplay: boolean
  /** Quien tocó «Abrir caja» según la terminal; `staffId` es la sesión que ENTREGA. Ver «QUIÉN ABRIÓ» en `abrirTurnoDeCaja`. */
  declaredStaffId?: string
}

export interface AbrirTurnoDeCajaParams {
  venueId: string
  staffId: string
  /** Nombre para el historial del cajón. Si falta (o llega el placeholder 'Staff'), se resuelve del `Staff`. */
  staffName?: string | null
  /** Fondo con el que se abre, en pesos. Sólo se usa si hay algo que CREAR: nunca pisa un fondo ya contado. */
  startingCash: number
  deviceName?: string | null
  /** Por dónde entró el gesto. Va a la bitácora; no cambia el comportamiento. */
  source: OrigenDeLaApertura
  /** Estación del POS integrado (se conserva de `openShiftForVenue`). */
  stationId?: string
  /** Reloj inyectable: el relevo depende de la fecha y las pruebas no pueden depender de «hoy». */
  now?: () => Date
  /**
   * 🔴 LLAVE IDEMPOTENTE de la apertura (Task 8b N1, 5-sep-2026). OPCIONAL y ADITIVA.
   *
   * La apertura sin red vive en una cola durable y se reproduce al volver la red; si la respuesta se
   * pierde, el aparato la reenvía. Con la misma llave el servidor devuelve la MISMA caja
   * (`reintento: true`) en vez de ligar «la caja de otro» sobre la propia. Vive en el evento `OPEN`
   * (`CashDrawerEvent.localId`, único por venue): la misma columna con la que ya se deduplican los
   * ingresos y retiros. Ya normalizada (la frontera del servicio móvil la valida: 400 si es basura).
   */
  localId?: string | null
  /**
   * 🔴 La hora REAL a la que el aparato abrió la caja, para una apertura reproducida desde la cola.
   * Sólo cuenta al CREAR (caja y turno nacen con ella); una caja que ya estaba conserva la suya. Se
   * acota con `acotarOpenedAt` — nunca futuro, nunca más de 24 h atrás — y el ajuste va a la bitácora.
   */
  openedAt?: Date | null
  /** Sólo TPV: identidad autenticada y correspondencia durable, incluidas aperturas adoptadas. */
  tpvOperation?: TpvOpeningOperation
  /**
   * Varias cajas (hz:de3ca3e4:D1, Task 6): la caja que se abre. Su turno y su gaveta se buscan, se relevan y se crean SÓLO en esa
   * caja: abrir «Barra» nunca se liga a la principal ni hereda su fondo. «Ninguna» no tiene caja que abrir (400).
   * Ausente = la principal: la TPV, el panel y las apps viejas abren la principal como siempre.
   */
  caja?: Caja
}

export interface AbrirTurnoDeCajaResult {
  shiftId: string
  cashDrawerSessionId: string
  /** `false` = ya estaba abierto y se LIGÓ. Es lo que la UI necesita para no decir «abriste» cuando reusó. */
  shiftCreado: boolean
  cajaCreada: boolean
  /**
   * Lo que ESTA llamada cerró SIN CONTEO por ser de un día de negocio anterior. Van por separado
   * porque se relevan por separado: el turno puede estar abierto de ayer con la caja de hoy, o al
   * revés. Si otro aparato se adelantó y cerró primero, el campo NO aparece — no lo hicimos nosotros.
   */
  relevo?: { shiftCerradoId?: string; cajaCerradaId?: string }
  /**
   * El nombre que quedó en el historial del cajón, ya resuelto (nunca el placeholder 'Staff').
   * Lo devuelve para que las rutas que ya avisaban por Socket.IO conserven su payload EXACTO sin
   * repetir la consulta de `StaffVenue` que este servicio acaba de hacer.
   */
  staffName: string
  /**
   * El fondo con el que de verdad se escribieron los registros, en pesos como cadena. Puede NO ser
   * el `startingCash` que se pidió: una gaveta ya abierta —o un turno sin gaveta con fondo propio—
   * manda sobre lo que se teclea después. Existe para que la bitácora registre lo ESCRITO y no lo
   * pedido: un dueño auditando no puede leer $500 en el log y $2,000 en la fila sin explicación.
   */
  fondoAplicado: string
  /** Presente sólo si esta llamada subió el `startingCash` del turno (era cero y sin gaveta). */
  turnoAlineadoDesde?: string
  /**
   * La llave con la que quedó guardada la apertura de la caja que se devuelve, o `null`: sin llave, o
   * porque la caja ya existía y sólo se LIGÓ (su llave, si la tiene, vive en su propio evento `OPEN`).
   */
  localId: string | null
  /**
   * `true` = esta llamada NO abrió nada: la misma `localId` ya había aterrizado y se devuelve la caja y
   * el turno de ENTONCES, sin relevo y sin bitácora nueva. La ruta móvil contesta 200 en vez de 201.
   */
  reintento: boolean
  /**
   * `true` = esta apertura NO es la dueña de la caja que se devuelve: se LIGÓ a la que ya estaba abierta en esa caja (o es el
   * reintento de una apertura que se ligó). Es `!cajaCreada`, dicho con el nombre del plan.
   */
  ligada: boolean
  openingDisposition?: 'OWN' | 'ADOPTED'
}

/**
 * D-M17 · Apertura ligada con memoria. Cuando una apertura con llave se LIGA a la gaveta ya abierta de una caja extra, su llave no
 * queda en ningún evento `OPEN` (la gaveta conserva el de quien la abrió). Sin memoria, su reintento —con esa caja ya cerrada—
 * abriría OTRA sesión (Codex r1 #6). La memoria es un renglón de la bitácora: `entity` es la apertura y `entityId` su llave, para
 * que el reintento la encuentre por el índice `(entity, entityId)` y no recorriendo la bitácora del negocio.
 */
export const ACCION_APERTURA_LIGADA = 'CASH_DRAWER_OPEN_LINKED'
const ENTIDAD_APERTURA_LIGADA = 'CashDrawerOpening'

const openingContractMismatch = () =>
  new ConflictError('La llave de apertura ya corresponde a otra operación o a otros datos.', 'SHIFT_OPERATION_CONTRACT_MISMATCH')

const openingPairConflict = () =>
  new ConflictError('El turno y la caja no corresponden entre sí. Revisa la caja antes de continuar.', 'SHIFT_OPEN_PAIR_CONFLICT')

/** Marca legible del relevo. Va en `Shift.notes`: quien lo lea tiene que saber que NADIE contó. */
export const NOTA_DEL_RELEVO = 'Cerrado por relevo al abrir el turno del día siguiente. Sin conteo.'

/** Su gemela para el cajón. Va en `closingNote`, con la misma promesa: nadie contó. */
export const NOTA_DEL_RELEVO_DE_CAJA = '[Sistema] Cerrada por relevo al abrir la caja del día siguiente. Sin conteo.'

/**
 * Un único PARCIAL creado en SQL crudo, que Prisma no conoce por el schema. Lleva las dos formas
 * con las que puede llegar identificado, porque Prisma no garantiza cuál da.
 */
export interface UnicoParcial {
  /** El nombre del índice en Postgres. */
  indice: string
  /** Sus columnas EXACTAS, en orden. 🔴 Es la forma que Prisma reporta DE VERDAD (ver abajo). */
  columnas: string[]
}

/** Los dos índices únicos PARCIALES que garantizan «uno abierto» en la «Caja principal» del negocio. Se crean en SQL. */
export const UNICO_TURNO_ABIERTO: UnicoParcial = { indice: 'Shift_venueId_open_key', columnas: ['venueId'] }
export const UNICO_CAJA_ABIERTA: UnicoParcial = { indice: 'CashDrawerSession_venueId_open_key', columnas: ['venueId'] }

/**
 * Varias cajas (D-M3): los dos de arriba sólo cubren la «Caja principal» (`cashRegisterId IS NULL`); estos dan UNA abierta por caja
 * EXTRA. Su lista de columnas (`['cashRegisterId']`) no se cruza con la de la principal (`['venueId']`).
 */
export const UNICO_CAJA_ABIERTA_EXTRA: UnicoParcial = { indice: 'CashDrawerSession_cashRegisterId_open_key', columnas: ['cashRegisterId'] }
export const UNICO_TURNO_ABIERTO_EXTRA: UnicoParcial = { indice: 'Shift_cashRegisterId_open_key', columnas: ['cashRegisterId'] }

/**
 * El único de la LLAVE de los eventos (`CashDrawerEvent @@unique([venueId, localId])`). No es parcial
 * —Prisma lo conoce— pero la apertura lo puede chocar igual: si la app manda como `localId` de la
 * apertura una llave que ya usó un `PAY_IN`, la creación anidada del evento `OPEN` revienta con P2002.
 * Se discrimina para contestar un 400 legible y no un 500 (ver `abrirTurnoDeCaja`).
 */
export const UNICO_LLAVE_DEL_EVENTO: UnicoParcial = { indice: 'CashDrawerEvent_venueId_localId_key', columnas: ['venueId', 'localId'] }

// ============================================================================
// LA HORA REAL DE LA APERTURA — acotada, porque un reloj de tablet miente
// ============================================================================

/**
 * 🔴 Cuánto puede quedar ATRÁS la hora que manda el aparato: 24 horas, y ni un minuto más.
 *
 * Es la duración de la sesión offline de Square («after 24 hours, your offline payments session
 * will end», Square Support, buscado en vivo el 5-sep-2026) y coincide con nuestro propio ciclo
 * del día de negocio (corte a las 04:00): una apertura más vieja que eso pertenece a un día que el
 * relevo cerraría de todos modos. Y acota el daño de un reloj roto: una tablet en 2020 abriría una
 * ventana de años sobre la que el barrido `cash-drawer-reconciler` repondría en ESTA caja todos los
 * cobros huérfanos del venue desde entonces — con 24 h, lo peor que puede pasar es un día.
 */
export const TOPE_DE_ANTIGUEDAD_DE_LA_APERTURA_MS = 24 * 60 * 60 * 1000

/** Por qué la hora del aparato NO se escribió tal cual. Va a la bitácora: un ajuste nunca es silencioso. */
export type AjusteDeReloj = 'FUTURO' | 'DEMASIADO_VIEJO'

export interface OpenedAtAcotado {
  /** El instante que de verdad se escribe en `CashDrawerSession.openedAt` y `Shift.startTime`. */
  aplicado: Date
  ajuste: AjusteDeReloj | null
  /** `solicitado − aplicado`, en ms: positivo si el reloj iba adelantado, negativo si la apertura era muy vieja. 0 sin ajuste. */
  desfaseMs: number
}

/**
 * 🔴 FUNCIÓN PURA: qué hora se estampa como apertura cuando el aparato manda la suya (Task 8b N1).
 *
 * Medido en una Samsung SM-X133 el 5-sep-2026: la caja se abrió sin red a las 10:22 y el servidor la
 * registró a las 10:31, la hora del REPLAY. La venta de las 10:25 quedaba fuera de la ventana
 * `[openedAt, closedAt]` de la caja: la tablet la dejaba en su sesión provisional (pantalla en $0 de
 * ventas, ticket contradiciéndose) y el barrido del servidor tampoco la repondría ahí.
 *
 * | Hora del aparato | Qué se estampa | Ajuste |
 * |---|---|---|
 * | ausente (app vieja) | `ahora` | ninguno — contrato viejo intacto |
 * | dentro de las últimas 24 h | la del aparato, TAL CUAL | ninguno |
 * | en el futuro | `ahora` | `FUTURO` — una caja no puede abrirse antes de que exista |
 * | más de 24 h atrás | `ahora − 24 h` | `DEMASIADO_VIEJO` — ver [TOPE_DE_ANTIGUEDAD_DE_LA_APERTURA_MS] |
 *
 * Se ACOTA en vez de rechazar (400) a propósito: un 400 en la apertura es RECHAZO PERMANENTE para las
 * apps (la caja queda marcada en rojo y su cierre no puede mandarse), y un reloj desfasado es un
 * problema del entorno, no del cajero. Lo que sí es rechazo es una hora ILEGIBLE, y de eso se encarga
 * la frontera del servicio móvil antes de llegar aquí.
 */
export function acotarOpenedAt(solicitado: Date | null | undefined, ahora: Date): OpenedAtAcotado {
  if (!solicitado || Number.isNaN(solicitado.getTime())) return { aplicado: ahora, ajuste: null, desfaseMs: 0 }
  const pedido = solicitado.getTime()
  if (pedido > ahora.getTime()) return { aplicado: ahora, ajuste: 'FUTURO', desfaseMs: pedido - ahora.getTime() }
  const tope = ahora.getTime() - TOPE_DE_ANTIGUEDAD_DE_LA_APERTURA_MS
  if (pedido < tope) return { aplicado: new Date(tope), ajuste: 'DEMASIADO_VIEJO', desfaseMs: pedido - tope }
  return { aplicado: solicitado, ajuste: null, desfaseMs: 0 }
}

function conflictoDeApertura(): ConflictError {
  return new ConflictError('Ya hay un turno de caja abierto en este negocio. Ciérralo antes de abrir otro.', 'CASH_SHIFT_ALREADY_OPEN')
}

function cierreEnProceso(): ConflictError {
  return new ConflictError('El cierre de turno ya está en proceso. Intenta de nuevo en unos momentos.', 'SHIFT_CLOSE_IN_PROGRESS')
}

/**
 * 🔴 NO TODO P2002 ES «YA HAY UNO ABIERTO», y confundirlos manda al cajero a buscar algo que no
 * existe. `Shift` tiene un segundo único —`@@unique([venueId, externalId])`, que SÍ se puebla en los
 * venues integrados con SoftRestaurant— y `CashDrawerSession` tiene el suyo por `shiftId`. Mirar
 * sólo `error.code` traduciría cualquiera de esos choques a «ya hay un turno abierto» sobre un
 * negocio que no tiene ninguno.
 *
 * 🔴 **LA FORMA SE MIDIÓ CONTRA POSTGRES EL 3-SEP-2026, no se asumió**, provocando el choque real
 * dentro de una transacción revertida:
 *
 *     code: 'P2002'   meta: { modelName: 'Shift', target: ['venueId'] }   meta.constraint: undefined
 *
 * O sea: **`meta.target` trae la lista de COLUMNAS, no el nombre del índice, y `meta.constraint` ni
 * siquiera viene.** La primera versión de esta función comparaba contra `'Shift_venueId_open_key'` y
 * por tanto **no disparaba nunca** — con todas sus pruebas en verde, porque construían la forma
 * asumida. Consecuencias que eso habría tenido vivas: un 500 en la ruta de la PAX ante un doble
 * intento legítimo, y el rescate de `getOrCreatePosShift` sin correr, con la orden del POS dropeada
 * porque el consumidor hace `nack(msg, false, false)` ante cualquier throw.
 *
 * Por eso se aceptan las TRES formas, igual que `isCatalogOverrideUniqueConstraint` en
 * `master-catalog/catalogOverrideRecovery.service.ts` —el otro sitio del repo con un índice parcial
 * crudo—: `meta.constraint`, el nombre del índice en `target`, y la lista EXACTA de columnas.
 *
 * La lista discrimina bien para nuestros dos índices: son sobre `(venueId)` a secas, mientras el
 * otro único de `Shift` llega como `['venueId','externalId']` y el de la caja como `['shiftId']`.
 *
 * 🔴 Y si no viene NINGUNO de los dos descriptores, no se adivina: el error sube tal cual. Un 500
 * honesto es mejor que un 409 que miente — el 409 además lo tratan las apps como rechazo PERMANENTE
 * y descartan lo encolado para siempre.
 */
export function esChoqueDelUnico(error: unknown, unico: UnicoParcial): boolean {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002') return false
  const meta = error.meta as { target?: unknown; constraint?: unknown } | undefined
  const descriptor = meta?.constraint ?? meta?.target
  if (descriptor === undefined || descriptor === null) return false

  // (1) el nombre del índice, suelto o dentro de un arreglo de uno
  if (descriptor === unico.indice) return true
  if (Array.isArray(descriptor) && descriptor.length === 1 && descriptor[0] === unico.indice) return true

  // (2) la lista EXACTA de columnas, en orden — la forma medida
  return (
    Array.isArray(descriptor) && descriptor.length === unico.columnas.length && descriptor.every((campo, i) => campo === unico.columnas[i])
  )
}

/**
 * El nombre que se guarda en el historial del cajón. Espeja `resolveMobileStaffName` de
 * `mobile/cash-drawer.mobile.service.ts` — «Abierta por Staff» fue un hallazgo real del
 * /full-testing del 27-ago— pero SIN una consulta extra: el `Staff` ya viene con el `StaffVenue`.
 */
export function nombreDelCajero(dado: string | null | undefined, staff: { firstName?: string | null; lastName?: string | null }): string {
  const limpio = (dado || '').trim()
  if (limpio && limpio !== 'Staff') return limpio
  const delRegistro = [staff.firstName, staff.lastName].filter(Boolean).join(' ').trim()
  return delRegistro || limpio || 'Staff'
}

/**
 * El nombre que queda en el historial del cajón al CERRAR.
 *
 * 🔴 El único llamador real (`tpv/shift.tpv.service.ts`) manda `staffName: null` porque no lo tiene
 * a la mano, así que resolverlo aquí no es un lujo: sin esto el **100 %** de los cierres desde la
 * PAX quedaban «Cerrada por Staff» mientras el turno, a dos centímetros en la misma pantalla, decía
 * el nombre real. Es la desunión que `Shift.closedById` existía para matar, y el mismo hallazgo del
 * /full-testing del 27-ago («Abierta por Staff») reintroducido por la otra puerta.
 *
 * La regla de qué nombre gana es la de `nombreDelCajero` —una sola, no una copia—; lo que añade es
 * la consulta, y sólo cuando hace falta: con un nombre real ya dado no toca la base.
 */
async function nombreDeQuienCierra(staffId: string | null, dado?: string | null): Promise<string> {
  const limpio = (dado || '').trim()
  if (limpio && limpio !== 'Staff') return limpio
  // Sin persona no se inventa una: es un script, y decirlo es más honesto que un 'Staff' anónimo.
  if (!staffId) return NOMBRE_DEL_SISTEMA
  const staff = await prisma.staff.findUnique({ where: { id: staffId }, select: { firstName: true, lastName: true } }).catch(() => null)
  return nombreDelCajero(dado, staff ?? {})
}

/**
 * Varias cajas (hz:de3ca3e4:D1, I1 de la revisión de la Task 10): la ficha «Ninguna» se decide al dar de alta el aparato, cuando la
 * sucursal quizá aún no abre caja. Si después ESE POS abre la principal, usa caja: su ficha pasa a la principal, en la misma
 * transacción de la apertura (si la apertura falla, no cambia nada). Sólo una app vieja llega aquí con ficha «Ninguna» (la nueva no
 * tiene «Abrir caja»). Pero desde la Task 11 el DUEÑO también puede ELEGIR «Ninguna» para una app vieja (`setCajaDelAparato`, aplica
 * cuando actualice): esa no se toca. Se distingue por el último `TERMINAL_CASH_REGISTER_CHANGED` del aparato: si lo escribió el
 * escritor único (`motivo: 'ELEGIDA'`) y lo dejó en «Ninguna», la ficha se queda (I1 de la revisión de la Task 11). El CAS lo vuelve
 * idempotente: un reintento o una apertura ligada ya no encuentra la ficha en «Ninguna» y no escribe otro renglón. La caché de cajas
 * abiertas se olvida tras el commit.
 */
async function fichaALaPrincipalAlAbrir(tx: Prisma.TransactionClient, venueId: string, staffId: string): Promise<void> {
  const deviceUid = aparatoDeLaPeticion()
  if (!deviceUid) return
  const ficha = await tx.terminal.findFirst({
    where: { venueId, deviceUid, sinCaja: true, cashRegisterId: null },
    select: { id: true, name: true },
  })
  if (!ficha) return
  const ultimo = await tx.activityLog.findFirst({
    where: { venueId, entity: 'Terminal', entityId: ficha.id, action: 'TERMINAL_CASH_REGISTER_CHANGED' },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { data: true },
  })
  const dato = ultimo?.data as { motivo?: unknown; despues?: { sinCaja?: unknown } } | null | undefined
  if (dato?.motivo === 'ELEGIDA' && dato.despues?.sinCaja === true) return // el DUEÑO la eligió: no se deshace
  const { count } = await tx.terminal.updateMany({
    where: { id: ficha.id, venueId, sinCaja: true, cashRegisterId: null },
    data: { cashRegisterId: null, sinCaja: false },
  })
  if (count !== 1) return
  await tx.activityLog.create({
    data: {
      staffId,
      venueId,
      action: 'TERMINAL_CASH_REGISTER_CHANGED',
      entity: 'Terminal',
      entityId: ficha.id,
      data: {
        motivo: 'ABRIO_LA_CAJA_PRINCIPAL',
        aparato: ficha.name,
        antes: { cashRegisterId: null, sinCaja: true },
        despues: { cashRegisterId: null, sinCaja: false },
      },
    },
  })
}

/**
 * hz:1d10e3f9:D4 — ¿Es quien tocó «Abrir caja» del equipo ACTIVO de este negocio? Se lee dentro de la transacción de la apertura,
 * después del candado del turno, sin candado de fila propio (decisión del founder, 3-dic, «A»): si a esa persona la dan de baja en
 * el mismo instante, la apertura queda a su nombre igual, porque sí la abrió. Es la misma ventana que el cierre (D2) y que cada
 * `checkPermission`; un candado de fila aquí podía trabarse con la edición del dueño desde el SUPERADMIN (Codex r2).
 */
async function miembroActivo(
  tx: Prisma.TransactionClient,
  venueId: string,
  staffId: string,
): Promise<{ id: string; firstName: string | null; lastName: string | null; posStaffId: string | null } | null> {
  const filas = await tx.$queryRaw<Array<{ id: string; firstName: string | null; lastName: string | null; posStaffId: string | null }>>(
    Prisma.sql`SELECT s.id, s."firstName", s."lastName", sv."posStaffId"
                 FROM "StaffVenue" sv JOIN "Staff" s ON s.id = sv."staffId"
                WHERE sv."staffId" = ${staffId} AND sv."venueId" = ${venueId} AND sv.active AND s.active`,
  )
  return filas?.[0] ?? null
}

export async function abrirTurnoDeCaja(parametros: AbrirTurnoDeCajaParams): Promise<AbrirTurnoDeCajaResult> {
  const { venueId, staffId, startingCash, deviceName, source, stationId } = parametros
  const ahora = (parametros.now ?? (() => new Date()))()
  const localId = parametros.localId ?? null
  // La hora del aparato, acotada. Sin ella es `ahora`, así que todo lo de abajo sigue igual para una
  // app vieja. Y `ahora` sigue mandando en lo que es del SERVIDOR: el corte del día de negocio y la
  // hora a la que se firma un relevo.
  const hora = acotarOpenedAt(parametros.openedAt, ahora)
  const momentoDeApertura = hora.aplicado

  if (!Number.isFinite(startingCash) || startingCash < 0) {
    throw new BadRequestError('El fondo inicial no puede ser negativo')
  }
  const caja = parametros.caja ?? CAJA_PRINCIPAL
  if (caja.tipo === 'NINGUNA') {
    throw new BadRequestError('Este aparato no maneja efectivo: no tiene caja que abrir', 'CAJA_NINGUNA_SIN_CAJA')
  }
  // La memoria de la apertura ligada (D-M17) vale para toda caja, también la principal (Codex vc-codigo-r1 #4): sin ella, el reintento
  // de una apertura ligada después del cierre abría otra sesión con el fondo viejo. Cuesta una lectura por índice en cada apertura
  // con llave y una fila de bitácora sólo cuando la apertura se liga; la respuesta conserva sus campos.
  const conMemoriaDeLigada = localId != null && !parametros.tpvOperation

  const tpvOperation = parametros.tpvOperation
  if (tpvOperation) {
    if (!/^c[a-z0-9]{24}$/.test(tpvOperation.operationId)) throw new BadRequestError('operationId debe ser un cuid v1 válido')
    if (localId !== tpvOperation.operationId) throw openingContractMismatch()
    if (parametros.openedAt && !Number.isFinite(parametros.openedAt.getTime())) throw new BadRequestError('openedAt no es válido')
    const terminal = await prisma.terminal.findFirst({
      where: { venueId, serialNumber: tpvOperation.terminalSerial },
      select: { id: true },
    })
    if (!tpvOperation.terminalSerial || !terminal) throw new ForbiddenError('La terminal autenticada no pertenece a este negocio')
  }

  const venue = await prisma.venue.findUnique({
    where: { id: venueId },
    select: { id: true, name: true, timezone: true, posType: true, posStatus: true },
  })
  if (!venue) throw new NotFoundError('Venue not found')

  const staffVenue = await prisma.staffVenue.findFirst({
    where: { staffId, venueId, ...(tpvOperation ? { active: true, staff: { active: true } } : {}) },
    select: { posStaffId: true, staff: { select: { id: true, firstName: true, lastName: true } } },
  })
  if (!staffVenue) throw new NotFoundError('Staff member not found or not associated with this venue')

  // 🔴 hz:1d10e3f9:D4 — QUIÉN ABRIÓ. Una apertura hecha sin red la entrega la sesión de quien esté dentro al volver la red;
  // la terminal manda aparte a quien tocó «Abrir caja». Lo que NACE aquí (turno, caja, evento OPEN) queda a nombre de quien
  // tocó si es del equipo activo de este negocio; si no, de quien entrega, con nota. Misma regla que el cierre
  // (`resolverQuienCerro`, D2) y que las ventas de la cola («C», 21-nov). Quien entrega ya pasó su propia sesión y permiso.
  // Se decide DENTRO de la transacción (`miembroActivo`); hasta entonces, la sesión.
  const declarado = tpvOperation?.declaredStaffId
  let quienAbrio = staffId
  let declaradoComprobado: boolean | null = null
  let posStaffId = staffVenue.posStaffId || staffId
  let staffName = nombreDelCajero(parametros.staffName, staffVenue.staff ?? {})
  const notaDeEntrega = () => ({
    ...(declaradoComprobado === null ? {} : { declaredStaffId: declarado, declaredStaffIdVerified: declaradoComprobado }),
    ...(quienAbrio !== staffId ? { deliveredByStaffId: staffId } : {}),
  })

  const fondo = new Prisma.Decimal(Number(startingCash).toFixed(2))
  const corteDelDiaDeNegocio = businessDayStart(ahora, venue.timezone)

  const posIntegrado = venue.posType === 'SOFTRESTAURANT' && venue.posStatus === 'CONNECTED'
  const operationRequest = tpvOperation
    ? {
        kind: 'OPEN',
        venueId,
        terminalSerial: tpvOperation.terminalSerial,
        localId,
        startingCash: fondo.toFixed(2),
        openedAt: parametros.openedAt?.toISOString() ?? null,
        isOfflineReplay: tpvOperation.isOfflineReplay,
        stationId: stationId ?? null,
      }
    : undefined
  const requestHash = operationRequest ? createHash('sha256').update(JSON.stringify(operationRequest)).digest('hex') : undefined

  const resultadoConOutbox = await prisma.$transaction<
    AbrirTurnoDeCajaResult & { posCommandId?: string; anomaliasSanadas?: string[]; turnosAbiertosSanados?: string[] }
  >(async tx => {
    // Orden global: advisory del venue → fila Shift → gaveta. Quien cierra o recupera un Shift
    // usa la misma autoridad; nadie puede observar ausencia y crear mientras otro queda CLOSING.
    await lockShiftLifecycleForVenue(tx, venueId)
    // La TPV siempre va en la principal: sólo el POS (por su `deviceUid`) puede tener ficha «Ninguna».
    if (caja.tipo === 'PRINCIPAL' && !tpvOperation) await fichaALaPrincipalAlAbrir(tx, venueId, staffId)

    if (tpvOperation) {
      const previous = await tx.tpvShiftOperation.findFirst({ where: { id: tpvOperation.operationId, venueId } })
      if (previous) {
        if (previous.kind !== 'OPEN' || previous.terminalSerial !== tpvOperation.terminalSerial || previous.requestHash !== requestHash) {
          throw openingContractMismatch()
        }
        if (previous.state !== 'APPLIED' || !previous.resultJson) {
          throw new ConflictError('La apertura sigue pendiente de confirmar. Vuelve a intentar.', 'SHIFT_HANDOVER_RETRY')
        }
        const previo = previous.resultJson as unknown as AbrirTurnoDeCajaResult
        return { ...previo, reintento: true, ligada: !previo.cajaCreada }
      }
    }

    // Quién abrió (ver «QUIÉN ABRIÓ» arriba), leído ya dentro de la transacción.
    if (declarado && declarado !== staffId) {
      const quienToco = await miembroActivo(tx, venueId, declarado)
      declaradoComprobado = quienToco !== null
      if (quienToco) {
        quienAbrio = quienToco.id
        posStaffId = quienToco.posStaffId || quienToco.id
        staffName = nombreDelCajero(null, quienToco)
      }
    }

    const persistOpening = async (result: AbrirTurnoDeCajaResult) => {
      if (!tpvOperation) return result
      const resolved = { ...result, openingDisposition: result.cajaCreada ? ('OWN' as const) : ('ADOPTED' as const) }
      await tx.tpvShiftOperation
        .create({
          data: {
            id: tpvOperation.operationId,
            venueId,
            kind: 'OPEN',
            terminalSerial: tpvOperation.terminalSerial,
            actorStaffId: staffId,
            requestJson: { ...operationRequest!, declaredStaffId: tpvOperation.declaredStaffId ?? null },
            requestHash: requestHash!,
            shiftId: result.shiftId,
            cashDrawerSessionId: result.cashDrawerSessionId,
            state: 'APPLIED',
            resultJson: resolved as unknown as Prisma.InputJsonObject,
          },
        })
        .catch((error: unknown) => {
          // Otra sucursal puede tener la misma PK: nunca se consulta ni se devuelve su resultado.
          if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') throw openingContractMismatch()
          throw error
        })
      await tx.activityLog.create({
        data: {
          staffId,
          venueId,
          action: 'TPV_SHIFT_OPEN_RESOLVED',
          entity: 'TpvShiftOperation',
          entityId: tpvOperation.operationId,
          data: {
            openingDisposition: resolved.openingDisposition,
            shiftId: result.shiftId,
            cashDrawerSessionId: result.cashDrawerSessionId,
            declaredStaffId: tpvOperation.declaredStaffId ?? null,
            // `true` sólo si se le creyó a la terminal sobre otra persona; `false` si no se pudo o no hubo a quién (como antes).
            declaredStaffIdVerified: declaradoComprobado ?? false,
            terminalSerial: tpvOperation.terminalSerial,
          },
        },
      })
      return resolved
    }

    // ── El reintento de una apertura que YA aterrizó ──────────────────────────────────────
    //
    // 🔴 La llave se busca en el evento OPEN (`CashDrawerEvent.localId`, único por venue): es la MISMA
    // columna y el MISMO índice con los que `pay-in`/`pay-out` ya deduplican, así que no hay una
    // segunda forma de identificar un movimiento. Si está, esta apertura ya ocurrió: se devuelve SU
    // caja y SU turno, sin crear, sin relevar y sin un segundo renglón en la bitácora. Y con
    // `cajaCreada: true`, porque esa caja SÍ es la de esta apertura — la app no debe avisarle al
    // cajero «se adoptó la caja abierta por …» sobre la suya (residuo N1 de las dos apps).
    //
    // Va bajo el candado y ANTES de sanar nada: un reintento no toca el estado del negocio.
    if (localId) {
      const previa = await tx.cashDrawerEvent.findFirst({
        where: { venueId, localId, type: 'OPEN' },
        select: { sessionId: true, session: { select: { id: true, shiftId: true, startingAmount: true, cashRegisterId: true } } },
      })
      if (previa) {
        if (tpvOperation && !previa.session.shiftId) throw openingPairConflict()
        // Varias cajas: el turno de la caja de ESA gaveta, no el de la caja que dice esta petición.
        const shiftDeLaCaja =
          previa.session.shiftId ??
          (await turnoAbiertoDeLaCaja(tx, venueId, await cajaDeLaFila(tx, venueId, previa.session.cashRegisterId)))?.id
        if (!shiftDeLaCaja) {
          // Prácticamente inalcanzable (la apertura siempre liga, o el negocio tiene turno vivo), pero
          // inventar un turno aquí sería peor: crear una SEGUNDA caja para la misma apertura. El 409
          // lo tratan las apps preguntando por `/current` y adoptando lo que haya.
          throw new ConflictError(
            'La apertura ya se registró pero su turno no se pudo resolver; vuelve a intentar en unos segundos.',
            'SHIFT_HANDOVER_RETRY',
          )
        }
        logger.info('[TURNO DE CAJA] Apertura ya registrada (reintento) — se devuelve la original, no se duplica', {
          venueId,
          source,
          localId,
          cashDrawerSessionId: previa.session.id,
          shiftId: shiftDeLaCaja,
        })
        return persistOpening({
          shiftId: shiftDeLaCaja,
          cashDrawerSessionId: previa.session.id,
          shiftCreado: false,
          // Sin resultado de operación no se conoce el serial que abrió: el contrato nuevo adopta.
          cajaCreada: !tpvOperation,
          ligada: !!tpvOperation,
          reintento: true,
          localId,
          staffName,
          fondoAplicado: new Prisma.Decimal(previa.session.startingAmount).toString(),
        })
      }
    }

    // ── El reintento de una apertura que se LIGÓ (D-M17) ──────────────────────────────────
    //
    // Bajo el MISMO candado y antes de sanar o relevar: si esta llave ya se ligó a una gaveta, se devuelve ESA (abierta o ya
    // cerrada) y su turno, sin crear nada. Sin esto, con la gaveta ya cerrada, el reintento abriría otra sesión en la caja.
    if (conMemoriaDeLigada) {
      const memoria = await tx.activityLog.findFirst({
        where: { entity: ENTIDAD_APERTURA_LIGADA, entityId: localId, venueId, action: ACCION_APERTURA_LIGADA },
        select: { data: true },
      })
      const ligadaA = (memoria?.data ?? null) as { cashDrawerSessionId?: string; shiftId?: string | null } | null
      const gavetaLigada = ligadaA?.cashDrawerSessionId
        ? await tx.cashDrawerSession.findFirst({
            where: { id: ligadaA.cashDrawerSessionId, venueId, cashRegisterId: cajaKey(caja) },
            select: { id: true, shiftId: true, startingAmount: true },
          })
        : null
      const turnoLigado = ligadaA?.shiftId ?? gavetaLigada?.shiftId
      if (gavetaLigada && turnoLigado) {
        logger.info('[TURNO DE CAJA] Apertura ligada ya registrada (reintento) — se devuelve la gaveta ligada, no se abre otra', {
          venueId,
          source,
          localId,
          cashDrawerSessionId: gavetaLigada.id,
          shiftId: turnoLigado,
        })
        return {
          shiftId: turnoLigado,
          cashDrawerSessionId: gavetaLigada.id,
          shiftCreado: false,
          cajaCreada: false,
          ligada: true,
          reintento: true,
          localId: null,
          staffName,
          fondoAplicado: new Prisma.Decimal(gavetaLigada.startingAmount).toString(),
        }
      }
    }

    // 🔴 ANTES de leer el turno vivo: un `CLOSED` con `endTime` nulo es una anomalía de datos que
    // la app no produce, y hasta el 4-sep-2026 se REUSABA como el turno abierto del negocio (P1.2).
    // Ahora ni siquiera es visible para la lectura de abajo; aquí se sana y se deja constancia.
    const anomaliasSanadas = await sanarTurnosCerradosSinCierre(tx, venueId, ahora)
    // Y su espejo: un OPEN con `endTime` no es vivo para la lectura de abajo, pero el índice único
    // parcial sí lo cuenta como abierto — sin sanarlo, la creación de abajo rebotaría con 409 para siempre.
    const turnosAbiertosSanados = await sanarTurnosAbiertosConCierre(tx, venueId, ahora)

    // ── El turno ──────────────────────────────────────────────────────────────────────────
    //
    // El predicado de «vivo» vive en UN solo sitio (`turnoVivoWhere`), compartido con el claim del
    // dinero: por qué `endTime: null` y por qué además `status IN (OPEN, CLOSING)` está explicado
    // ahí, junto con el defecto que produjo tenerlos divergentes.
    const turno = await tx.shift.findFirst({
      where: turnoVivoWhere(venueId, caja),
      orderBy: { startTime: 'desc' },
      // `startingCash` se lee porque es EL FONDO cuando este gesto sólo crea la caja: ver
      // `fondoEfectivo` más abajo.
      select: { id: true, status: true, startTime: true, notes: true, startingCash: true },
    })

    if (turno && turno.status === ShiftStatus.CLOSING) throw cierreEnProceso()

    let shiftCerradoId: string | undefined
    let turnoAReusar = turno

    if (turno && turno.startTime < corteDelDiaDeNegocio) {
      // CAS: sólo cierra si sigue OPEN y sin `endTime`.
      const cerrado = await tx.shift.updateMany({
        where: { id: turno.id, venueId, status: ShiftStatus.OPEN, endTime: null },
        data: {
          status: ShiftStatus.CLOSED,
          endTime: ahora,
          notes: [turno.notes, NOTA_DEL_RELEVO].filter(Boolean).join(' · '),
          updatedAt: ahora,
        },
      })

      if (cerrado.count === 1) {
        shiftCerradoId = turno.id
        turnoAReusar = null
      } else {
        // 🔴 PERDER EL CAS AQUÍ ES UNA CARRERA BENIGNA, NO UN CONFLICTO: significa que otro aparato
        // ya cerró el turno de ayer, que es EXACTAMENTE el estado que queríamos. Lanzar «ya hay un
        // turno abierto, ciérralo» diría lo contrario de la verdad — y las apps tratan el 409 como
        // rechazo PERMANENTE, así que una apertura encolada que cayera aquí se descartaría para
        // siempre. Se relee y se sigue.
        const estadoReal = await tx.shift.findUnique({ where: { id: turno.id }, select: { status: true, endTime: true } })

        if (!estadoReal || estadoReal.endTime !== null || estadoReal.status === ShiftStatus.CLOSED) {
          logger.info('[TURNO DE CAJA] Otro aparato ya había relevado el turno del día anterior', { venueId, shiftId: turno.id })
          turnoAReusar = null
        } else if (estadoReal.status === ShiftStatus.CLOSING) {
          throw cierreEnProceso()
        } else {
          // Prácticamente inalcanzable (el `where` del CAS sólo fija id, venue, estado y endTime),
          // pero si pasa el mensaje dice la verdad: no se pudo cerrar, vuelve a intentar.
          throw new ConflictError(
            'No se pudo cerrar el turno del día anterior; vuelve a intentar en unos segundos.',
            'SHIFT_HANDOVER_RETRY',
          )
        }
      }
    }

    // ── El cajón físico ───────────────────────────────────────────────────────────────────
    //
    // 🔴 SE RELEVA IGUAL QUE EL TURNO, y la simetría no es estética. Buscar aquí un
    // `{ venueId, status: 'OPEN' }` pelado —sin comparar contra el corte— hace que el turno de HOY
    // herede la caja de AYER con su fondo y sus eventos de dos días, y quien cierre hoy cuenta el
    // efectivo contra un esperado que no es el suyo. No es un caso raro: abren a las 05:30, el turno
    // de ayer se releva bien, pero la caja de ayer sigue abierta porque `cashDrawerAutoClose` la
    // respeta si tuvo un movimiento hace menos de 2 h — y una venta de las 03:30 la protege.
    //
    // 🔴 Y aquí NO se aplica esa gracia de inactividad, a propósito: el barrido corre solo con un
    // temporizador y la necesita para no arrancarle la caja a un local que sigue vendiendo a las
    // 04:05. Aquí hay una PERSONA en el mostrador pidiendo abrir, que es la señal más fuerte que
    // existe de que la sesión anterior terminó.
    // Varias cajas: la gaveta abierta de ESTA caja, nunca la de otra (Task 6).
    const cajaAbierta = await tx.cashDrawerSession.findFirst({
      where: sesionAbiertaWhere(venueId, caja),
      select: { id: true, shiftId: true, openedAt: true, startingAmount: true },
    })

    let cajaCerradaId: string | undefined
    let gavetaAbierta = cajaAbierta

    if (cajaAbierta && cajaAbierta.openedAt < corteDelDiaDeNegocio) {
      // Misma forma exacta que `cashDrawerAutoClose`: sin `actualAmount`, sin `overShort`, sin
      // `closedByStaffId` y SIN evento `CLOSE` — un evento lleva `amount`, y una fila en cero se
      // lee como un conteo. Es la firma que `isAutoClosedSession` reconoce como «nadie contó».
      const cerrada = await tx.cashDrawerSession.updateMany({
        where: { id: cajaAbierta.id, status: 'OPEN' },
        data: {
          status: 'CLOSED',
          closedAt: ahora,
          closedByStaffId: null,
          closedByName: AUTO_CLOSED_BY_NAME,
          closingNote: NOTA_DEL_RELEVO_DE_CAJA,
        },
      })
      // Perder el CAS otra vez es benigno: alguien la cerró primero, que es lo que queríamos.
      if (cerrada.count === 1) cajaCerradaId = cajaAbierta.id
      else logger.info('[TURNO DE CAJA] Otro aparato ya había cerrado la caja del día anterior', { venueId, cajaId: cajaAbierta.id })
      gavetaAbierta = null
    }

    // ── EL FONDO: uno solo por caja física ────────────────────────────────────────────────
    //
    // 🔴 El caso REAL de Testarudo (1-sep-2026): la tablet abrió la gaveta a las 07:38 con **$2,000**
    // contados y la PAX pidió turno a las 08:12 tecleando **$0**. Dejar cada registro con su número
    // da dos fondos para UNA sola gaveta, y uno de los dos cierres firma un descuadre de $2,000
    // contra alguien que no hizo nada mal.
    //
    // 🔴 «Gana el que CONTÓ» NO es «gana el que abrió primero», y confundirlos cuesta dinero en las
    // dos direcciones (las dos verificadas contra el código, ronda de arreglo 1):
    //
    //   (a) **Relevo de mostrador**, un martes normal: turno + gaveta a las 08:00 con $2,000; a las
    //       15:00 la tablet CIERRA la gaveta y cuenta, pero el `Shift` sigue OPEN —`closeSession`
    //       de `mobile/cash-drawer.mobile.service.ts` no toca el turno, cero referencias—; a las
    //       15:05 la cajera de la tarde abre con **$500** suyos. Heredar del turno le firmaría un
    //       **faltante de $1,500**, y encima la tablet adopta la sesión del server y borra su OPEN
    //       provisional de $500 (`CashDrawerRepository.kt`, promoción de provisionales).
    //   (b) **La dirección que de verdad ocurrió**: la PAX primero, tecleando $0. Un `??` no salta
    //       el cero, así que la gaveta nacía en $0 y los $2,000 contados se descartaban.
    //
    // Las tres ramas, y por qué:
    //   · gaveta ABIERTA                    → manda su fondo, sin condiciones: es la caja que está
    //                                          abierta ahora mismo, y su arqueo ya se calcula contra él
    //   · turno SIN gaveta y con fondo > 0  → manda el del turno: nadie ha abierto la caja todavía,
    //                                          así que ese número es lo único que la describe
    //   · todo lo demás                     → manda lo que se teclea AHORA, que lo escribe quien está
    //                                          viendo la gaveta
    //
    // 🔑 Un `startingCash` de CERO en un turno que nunca tuvo gaveta **no es un conteo**: es el
    // default del campo — Testarudo tecleó $0 en la PAX— y por eso no gana. Un cero en una gaveta
    // ABIERTA sí gana: ahí alguien miró la caja y dijo que estaba vacía.
    //
    // ⚠️ Por eso el cajón se resuelve ANTES de crear el turno: al revés, el turno nacería sin poder
    // saber que la gaveta ya tenía fondo.
    const cajonDelTurnoReusado = turnoAReusar
      ? await tx.cashDrawerSession.findUnique({ where: { shiftId: turnoAReusar.id }, select: { id: true } })
      : null

    // ⚠️ `!= null` sobre `turnoAReusar` y no truthiness: un `Decimal(0)` es un OBJETO y por tanto
    // truthy, así que un `&&` sobre el fondo no distinguiría «cero» de «ausente». Quien decide es
    // `greaterThan(0)`, explícito.
    //
    // 🔴 `startingCash` NO se comprueba contra null: `schema.prisma` la declara **no-nulable con
    // `@default(0)`**, así que una guarda `!= null` sería código muerto — y encima haría creer que
    // un `de: 0` en la bitácora puede significar «era null», que es una cosa distinta.
    const fondoDelTurnoSinGaveta =
      turnoAReusar != null && cajonDelTurnoReusado == null && new Prisma.Decimal(turnoAReusar.startingCash).greaterThan(0)
        ? new Prisma.Decimal(turnoAReusar.startingCash)
        : null

    const fondoDeLaGavetaAbierta = gavetaAbierta != null ? new Prisma.Decimal(gavetaAbierta.startingAmount) : null
    const fondoEfectivo = fondoDeLaGavetaAbierta ?? fondoDelTurnoSinGaveta ?? fondo

    if (tpvOperation && gavetaAbierta?.shiftId && gavetaAbierta.shiftId !== turnoAReusar?.id) throw openingPairConflict()

    // Un fondo tecleado que se descarta es la ÚNICA huella de que dos personas dijeron cosas
    // distintas del mismo dinero. Sin esto, la divergencia entre lo que se ve en pantalla y lo que
    // queda en la fila parece un bug del sistema.
    if (!fondoEfectivo.equals(fondo)) {
      logger.warn('[TURNO DE CAJA] Se descartó el fondo tecleado: manda el de la caja que ya existía', {
        venueId,
        source,
        fondoTecleado: fondo.toString(),
        fondoAplicado: fondoEfectivo.toString(),
        origen: gavetaAbierta ? 'gaveta abierta' : 'turno sin gaveta',
      })
    }

    let shiftId: string
    let shiftCreado = false
    let shiftExternalId: string | null = null
    if (turnoAReusar) {
      shiftId = turnoAReusar.id
    } else {
      // La identidad externa nace dentro de la transacción del turno ganador.
      // Si otro dispositivo gana el único parcial, este valor nunca sale ni deja outbox.
      shiftExternalId = posIntegrado ? `SHIFT_${ahora.getTime()}_${randomUUID().replace(/-/g, '').slice(0, 9)}` : null
      const nuevo = await tx.shift
        .create({
          data: {
            venueId,
            staffId: quienAbrio,
            // La hora REAL del aparato si la mandó (acotada); si no, `ahora`, como siempre.
            startTime: momentoDeApertura,
            endTime: null,
            status: ShiftStatus.OPEN,
            startingCash: fondoEfectivo,
            endingCash: null,
            cashDeclared: null,
            cardDeclared: null,
            vouchersDeclared: null,
            otherDeclared: null,
            totalSales: 0,
            totalTips: 0,
            notes: null,
            externalId: shiftExternalId,
            posRawData: stationId ? { stationId } : undefined,
            // Varias cajas: sólo una caja extra lleva su id; la principal nace byte a byte como antes.
            ...(caja.tipo === 'EXTRA' ? { cashRegisterId: caja.id } : {}),
          },
          select: { id: true },
        })
        .catch((error: unknown) => {
          // SÓLO el índice único parcial `Shift(venueId) WHERE status='OPEN'`: otra terminal ganó.
          // Un choque de `venueId_externalId` (venues integrados) sube tal cual, no se disfraza.
          if (esChoqueDelUnico(error, UNICO_TURNO_ABIERTO) || esChoqueDelUnico(error, UNICO_TURNO_ABIERTO_EXTRA)) {
            throw conflictoDeApertura()
          }
          throw error
        })
      shiftId = nuevo.id
      shiftCreado = true
    }

    let cashDrawerSessionId: string
    let cajaCreada = false
    let cajaYaLigadaA: string | null | undefined
    if (gavetaAbierta) {
      cashDrawerSessionId = gavetaAbierta.id
      cajaYaLigadaA = gavetaAbierta.shiftId
    } else {
      const nueva = await tx.cashDrawerSession
        .create({
          data: {
            venueId,
            openedByStaffId: quienAbrio,
            openedByName: staffName,
            openedAt: momentoDeApertura,
            startingAmount: fondoEfectivo,
            deviceName: deviceName || null,
            status: 'OPEN',
            ...(caja.tipo === 'EXTRA' ? { cashRegisterId: caja.id } : {}),
            events: {
              create: {
                venueId,
                type: 'OPEN',
                amount: fondoEfectivo,
                staffId: quienAbrio,
                staffName,
                note: `Caja abierta con $${fondoEfectivo}`,
                // Las dos llaves de arriba son ADITIVAS: sin ellas la fila nace byte a byte como antes.
                // La llave es lo que vuelve idempotente el reintento (ver arriba); la hora es la del
                // aparato para que el evento OPEN no quede DESPUÉS de las ventas hechas sin red.
                ...(localId ? { localId } : {}),
                ...(parametros.openedAt ? { createdAt: momentoDeApertura } : {}),
              },
            },
          },
          select: { id: true },
        })
        .catch((error: unknown) => {
          // SÓLO el índice de cajas abiertas se traduce a «ya hay una caja abierta». Un choque de
          // `CashDrawerSession_shiftId_key` sube tal cual.
          if (esChoqueDelUnico(error, UNICO_CAJA_ABIERTA) || esChoqueDelUnico(error, UNICO_CAJA_ABIERTA_EXTRA)) {
            throw conflictoDeApertura()
          }
          // 🔴 La LLAVE de la apertura ya la usó otro movimiento (un PAY_IN, un PAY_OUT): defecto del
          // cliente, y se le dice con un 400 legible. Un 500 lo dejaría reintentando para siempre.
          if (esChoqueDelUnico(error, UNICO_LLAVE_DEL_EVENTO)) {
            throw new BadRequestError('Esa llave de apertura ya se usó en otro movimiento de caja', 'CASH_DRAWER_OPEN_LOCAL_ID_REUSED')
          }
          throw error
        })
      cashDrawerSessionId = nueva.id
      cajaCreada = true
      cajaYaLigadaA = null
      // Task 7 (regla 2): lo cobrado en ESTA caja antes de abrir, el mismo día de negocio, se suma a esta apertura con su nota. En la
      // MISMA transacción: si la apertura no se guarda, tampoco lo adoptado; el reintento no duplica (llave del movimiento).
      await adoptarLoDeAntesDeAbrir(tx, { id: nueva.id, venueId, cashRegisterId: cajaKey(caja), openedAt: momentoDeApertura })
    }

    // ── La liga ───────────────────────────────────────────────────────────────────────────
    //
    // 🔴 NUNCA SE ROBA UNA LIGA. Si el cajón ya apunta a otro turno, se deja como está: ese
    // `shiftId` es la única constancia de bajo qué turno se abrió ese arqueo, y sobrescribirlo
    // le borraría el cajón al turno que sí lo tuvo. Y si OTRO cajón ya reclama este turno
    // (`shiftId` es `@unique`), tampoco se intenta: un P2002 aquí abortaría la transacción
    // entera y tumbaría una apertura que por lo demás está bien. La liga mejora el reporte;
    // no es dinero, y `resolveShiftCashDrawer` sigue resolviendo por ventana de tiempo sin ella.
    // 🔴 `true` sólo si la gaveta con la que salimos ES la de ESTE turno. Es lo que decide si el
    // fondo se puede alinear: la gaveta de otro turno —o la de la mañana que ya cerró— describe SU
    // sesión de caja, no ésta.
    let gavetaDeEsteTurno = false
    if (cajaYaLigadaA == null) {
      // Se reusa la lectura de arriba: un turno recién CREADO no puede estar reclamado por nadie.
      const reclamadoPorOtra = shiftCreado ? null : cajonDelTurnoReusado
      if (reclamadoPorOtra && reclamadoPorOtra.id !== cashDrawerSessionId) {
        logger.warn('[TURNO DE CAJA] El turno ya está ligado a otro cajón; no se reescribe la liga', {
          venueId,
          shiftId,
          cajaDelTurno: reclamadoPorOtra.id,
          cajaAbierta: cashDrawerSessionId,
        })
      } else if (!reclamadoPorOtra) {
        gavetaDeEsteTurno = true
        // Condicional (`shiftId: null`) para que dos aperturas simultáneas no choquen contra el
        // único: la segunda encuentra 0 filas y sigue, en vez de reventar.
        const linked = await tx.cashDrawerSession.updateMany({ where: { id: cashDrawerSessionId, shiftId: null }, data: { shiftId } })
        if (tpvOperation && linked.count !== 1) throw openingPairConflict()
      }
    } else if (cajaYaLigadaA !== shiftId) {
      logger.warn('[TURNO DE CAJA] El cajón abierto ya pertenece a otro turno; se conserva su liga', {
        venueId,
        shiftId,
        cajaAbierta: cashDrawerSessionId,
        ligadaA: cajaYaLigadaA,
      })
    } else {
      // Ya estaban ligados de antes: la pareja que existe en producción desde ayer.
      gavetaDeEsteTurno = true
    }
    if (tpvOperation && !gavetaDeEsteTurno) throw openingPairConflict()

    // ── QUE LOS DOS CIERRES DIGAN EL MISMO NÚMERO ─────────────────────────────────────────
    //
    // 🔴 Los dos cierres leen COLUMNAS DISTINTAS: el del cajón calcula su esperado desde
    // `CashDrawerSession.startingAmount` (`calculateExpectedAmount`) y el del turno desde
    // `Shift.startingCash`. Si divergen, uno de los dos le firma al cajero un descuadre que nadie
    // causó. (Desde la Task 5 el cierre del turno prefiere el esperado de la gaveta, así que la
    // divergencia ya no firma dinero — pero `Shift.startingCash` se sigue LEYENDO en el dashboard
    // y en el editor de superadmin, y un turno que dice $0 sobre una gaveta de $2,000 miente igual.)
    //
    // 🔴 Dos condiciones, y las dos importan:
    //
    //   · **la gaveta tiene que ser la de ESTE turno** (`gavetaDeEsteTurno`). Nunca la de otro, ni
    //     la segunda del día sobre un turno que ya tuvo la suya: ahí su `startingCash` es suyo.
    //   · **sólo SUBE un cero.** Un turno con fondo propio no se baja jamás — el fondo de una
    //     gaveta abierta manda para lo que se ESCRIBE ahora, no para reescribir hacia abajo un
    //     número que alguien contó antes.
    //
    // ⚠️ Alcanza tanto a la gaveta recién creada como a la pareja que YA existía y sólo se ligó:
    // la segunda era el hueco que quedó vivo tras la Task 4 (auditoría de Codex, 3-sep-2026), y en
    // producción es el estado normal de cualquier venue que ya abrió las dos cosas por separado.
    let turnoAlineadoDesde: string | undefined
    const fondoDelTurno = turnoAReusar ? new Prisma.Decimal(turnoAReusar.startingCash) : null
    if (gavetaDeEsteTurno && fondoDelTurno && fondoDelTurno.equals(0) && fondoEfectivo.greaterThan(0)) {
      // CAS por estado: si el turno cambió debajo (cierre en curso), no se le toca el dinero.
      const alineado = await tx.shift.updateMany({
        where: { id: shiftId, venueId, status: ShiftStatus.OPEN },
        data: { startingCash: fondoEfectivo, updatedAt: ahora },
      })
      if (alineado.count === 1) {
        turnoAlineadoDesde = fondoDelTurno.toString()
      } else {
        // 🔴 Perder ESTE CAS no es benigno como los del relevo: la gaveta tiene el fondo bueno y el
        // turno se queda con el suyo, que es JUSTO la divergencia que este bloque existe para matar.
        // No se reintenta (el turno está cerrándose y tocarle el dinero sería peor), pero tampoco se
        // calla: sin este aviso la divergencia sólo se descubre al cuadrar la caja.
        logger.warn('[TURNO DE CAJA] no se pudo alinear el fondo del turno: cambió de estado a media apertura', {
          venueId,
          shiftId,
          source,
          fondoDelTurno: fondoDelTurno.toString(),
          fondoDeLaGaveta: fondoEfectivo.toString(),
          cashDrawerSessionId,
        })
      }
    }

    const relevo =
      shiftCerradoId || cajaCerradaId
        ? { ...(shiftCerradoId ? { shiftCerradoId } : {}), ...(cajaCerradaId ? { cajaCerradaId } : {}) }
        : undefined

    let posCommandId: string | undefined
    if (shiftCreado && posIntegrado && shiftExternalId) {
      // Outbox transaccional: el Shift, la gaveta y la intención OPEN viven o
      // revierten juntos. La clave apunta a la apertura ganadora, no al request.
      const command = await tx.posCommand.create({
        data: {
          venueId,
          entityType: 'Shift',
          entityId: shiftId,
          commandType: 'CREATE',
          action: 'OPEN',
          dedupeKey: `shift-open:${shiftId}`,
          payload: {
            tempShiftId: shiftExternalId,
            posStaffId,
            startingCash: Number(fondoEfectivo.toFixed(2)),
            stationId: stationId || 'AVOQADO',
          },
        },
        select: { id: true },
      })
      posCommandId = command.id
    }

    const actualOpening =
      tpvOperation && !cajaCreada
        ? await tx.cashDrawerEvent.findFirst({
            where: { venueId, sessionId: cashDrawerSessionId, type: 'OPEN' },
            select: { localId: true },
          })
        : null
    // D-M17: la apertura que se LIGA a la gaveta abierta de su caja deja su llave en la bitácora, dentro de esta transacción,
    // para que su reintento —aunque esa gaveta ya se haya cerrado— regrese la misma y no abra otra.
    if (conMemoriaDeLigada && !cajaCreada) {
      await tx.activityLog.create({
        data: {
          staffId: quienAbrio,
          venueId,
          action: ACCION_APERTURA_LIGADA,
          entity: ENTIDAD_APERTURA_LIGADA,
          entityId: localId,
          data: { localId, cashDrawerSessionId, shiftId, cajaId: cajaKey(caja), source },
        },
        select: { id: true },
      })
    }

    const result = await persistOpening({
      shiftId,
      cashDrawerSessionId,
      shiftCreado,
      cajaCreada,
      ligada: !cajaCreada,
      reintento: false,
      // La llave sólo queda guardada si la caja NACIÓ aquí: una caja ligada conserva la suya.
      localId: cajaCreada ? localId : (actualOpening?.localId ?? null),
      staffName,
      fondoAplicado: fondoEfectivo.toString(),
      ...(turnoAlineadoDesde !== undefined ? { turnoAlineadoDesde } : {}),
      ...(relevo ? { relevo } : {}),
    })
    return {
      ...result,
      ...(posCommandId ? { posCommandId } : {}),
      ...(anomaliasSanadas.length > 0 ? { anomaliasSanadas } : {}),
      ...(turnosAbiertosSanados.length > 0 ? { turnosAbiertosSanados } : {}),
    } as AbrirTurnoDeCajaResult & { posCommandId?: string; anomaliasSanadas?: string[]; turnosAbiertosSanados?: string[] }
  })

  const { posCommandId, anomaliasSanadas, turnosAbiertosSanados, ...resultado } = resultadoConOutbox
  // Ya commiteó: la apertura (y el relevo que cerró la de ayer) se ve en el siguiente sondeo de la sucursal.
  olvidarCajasAbiertas(venueId)

  // Un reintento no abrió nada: ni outbox del POS ni bitácora — todo eso ya pasó la primera vez.
  if (resultado.reintento) return resultado

  // 🔴 Un ajuste de reloj NUNCA es silencioso. Se avisa sólo si la hora acotada se ESCRIBIÓ en algo
  // (caja o turno nuevos); ligar a lo que ya existía no usó la hora del aparato para nada.
  if (hora.ajuste && (resultado.cajaCreada || resultado.shiftCreado)) {
    logger.warn('[TURNO DE CAJA] La hora de apertura del aparato se acotó: no se escribe tal cual', {
      venueId,
      source,
      ajusteDeReloj: hora.ajuste,
      desfaseMs: hora.desfaseMs,
      openedAtDelAparato: parametros.openedAt?.toISOString() ?? null,
      openedAtAplicado: momentoDeApertura.toISOString(),
      cashDrawerSessionId: resultado.cashDrawerSessionId,
      shiftId: resultado.shiftId,
    })
  }

  // Best effort DESPUÉS del commit. LISTEN/NOTIFY puede ganar esta carrera; el
  // claim CAS de deliverPosCommand hace que sólo uno publique. Un fallo deja la
  // fila PENDING con backoff persistido para el barrido recurrente y jamás
  // deshace la apertura local ya confirmada.
  if (posCommandId) {
    try {
      const delivery = await deliverPosCommand(posCommandId)
      if (delivery === 'FAILED') logger.warn('[TURNO DE CAJA] OPEN de POS pendiente de reintento', { venueId, posCommandId })
    } catch (error) {
      logger.error('[TURNO DE CAJA] No se pudo intentar la entrega del OPEN durable', { venueId, posCommandId, error })
    }
  }

  // ── Bitácora: fuera de la transacción y fire-and-forget ───────────────────────────────────
  // Si la bitácora truena, la apertura NO se deshace (mismo patrón que el resto del repo).
  // Un estado que la app no produce merece su renglón: sin él, «alguien tocó Postgres a mano» se
  // pierde en un log rotado y nadie sabe cuántas veces pasó.
  for (const id of anomaliasSanadas ?? []) {
    void logAction({
      staffId: quienAbrio,
      venueId,
      action: 'SHIFT_ANOMALY_HEALED',
      entity: 'Shift',
      entityId: id,
      data: {
        motivo: 'turno CERRADO con endTime nulo: la app no produce ese estado',
        endTimeAplicado: ahora.toISOString(),
        source,
      },
    })
  }
  for (const id of turnosAbiertosSanados ?? []) {
    void logAction({
      staffId: quienAbrio,
      venueId,
      action: 'SHIFT_ANOMALY_HEALED',
      entity: 'Shift',
      entityId: id,
      data: {
        motivo: 'turno ABIERTO con endTime: la app no produce ese estado y bloqueaba toda apertura del venue (409 permanente)',
        statusAplicado: ShiftStatus.CLOSED,
        source,
      },
    })
  }
  if (resultado.relevo?.shiftCerradoId) {
    void logAction({
      staffId: quienAbrio,
      venueId,
      action: 'SHIFT_CLOSED_ON_NEXT_OPEN',
      entity: 'Shift',
      entityId: resultado.relevo.shiftCerradoId,
      data: { motivo: 'relevo al abrir el turno del día siguiente', sinConteo: true, source },
    })
  }
  if (resultado.relevo?.cajaCerradaId) {
    void logAction({
      staffId: quienAbrio,
      venueId,
      action: 'CASH_DRAWER_CLOSED_ON_NEXT_OPEN',
      entity: 'CashDrawerSession',
      entityId: resultado.relevo.cajaCerradaId,
      data: { motivo: 'relevo al abrir la caja del día siguiente', sinConteo: true, source },
    })
  }
  if (resultado.turnoAlineadoDesde !== undefined) {
    // 🔴 Mover el fondo de un turno YA ABIERTO es tocar dinero: va con su renglón en la bitácora,
    // con el antes y el después, para que un dueño pueda ver quién y por qué.
    void logAction({
      staffId: quienAbrio,
      venueId,
      action: 'SHIFT_STARTING_CASH_ALIGNED',
      entity: 'Shift',
      entityId: resultado.shiftId,
      data: {
        motivo: 'el turno se abrió sin fondo y sin gaveta; se alinea al fondo con el que se abrió la caja',
        de: Number(resultado.turnoAlineadoDesde),
        a: Number(resultado.fondoAplicado),
        cashDrawerSessionId: resultado.cashDrawerSessionId,
        source,
      },
    })
  }
  if (resultado.shiftCreado) {
    void logAction({
      staffId: quienAbrio,
      venueId,
      action: 'SHIFT_OPENED',
      entity: 'Shift',
      entityId: resultado.shiftId,
      data: {
        startingCash: Number(resultado.fondoAplicado),
        stationId: stationId ?? undefined,
        isIntegratedPOS: posIntegrado,
        source,
        startTime: momentoDeApertura.toISOString(),
        ...notaDeEntrega(),
      },
    })
  }
  if (resultado.cajaCreada) {
    void logAction({
      staffId: quienAbrio,
      venueId,
      action: 'CASH_DRAWER_OPENED',
      entity: 'CashDrawerSession',
      entityId: resultado.cashDrawerSessionId,
      // La hora ESCRITA siempre; la del aparato y el ajuste sólo cuando existen. Un dueño que lea
      // «abierta 10:22, el aparato dijo 10:22» no necesita explicación; uno que lea «abierta 10:31,
      // el aparato dijo 10:41, FUTURO +10 min» sabe que esa tablet tiene el reloj adelantado.
      data: {
        startingAmount: Number(resultado.fondoAplicado),
        deviceName,
        source,
        openedAt: momentoDeApertura.toISOString(),
        ...(parametros.openedAt ? { openedAtDelAparato: parametros.openedAt.toISOString() } : {}),
        ...(hora.ajuste ? { ajusteDeReloj: hora.ajuste, desfaseMs: hora.desfaseMs } : {}),
        ...(localId ? { localId } : {}),
        ...notaDeEntrega(),
      },
    })
  }

  logger.info('[TURNO DE CAJA] Apertura resuelta', {
    venueId,
    source,
    shiftId: resultado.shiftId,
    cashDrawerSessionId: resultado.cashDrawerSessionId,
    shiftCreado: resultado.shiftCreado,
    cajaCreada: resultado.cajaCreada,
    fondoAplicado: resultado.fondoAplicado,
    localId,
    openedAt: momentoDeApertura.toISOString(),
    ajusteDeReloj: hora.ajuste,
    turnoAlineadoDesde: resultado.turnoAlineadoDesde ?? null,
    turnoRelevado: resultado.relevo?.shiftCerradoId ?? null,
    cajaRelevada: resultado.relevo?.cajaCerradaId ?? null,
  })

  return resultado
}

// ============================================================================
// CERRAR EL TURNO DE CAJA DEL NEGOCIO — EL MISMO GESTO ÚNICO, AL REVÉS
// ============================================================================

/**
 * 🔴 UN GESTO, DOS REGISTROS. Es la otra mitad de `abrirTurnoDeCaja` (Fase 2, Task 5, 3-sep-2026).
 *
 * La apertura ya está unificada: la caja física y el turno son dos registros de UNA sola caja, y
 * quien llega primero crea mientras el segundo liga. El CIERRE seguía partido, y eso se veía: una
 * caja creada por la apertura del turno desde la PAX **no la cerraba el cierre del turno**, sino el
 * auto-cierre de las 04:00 o el relevo de la mañana siguiente. Consecuencia: los venues sólo-PAX
 * habrían empezado a ver un bloque «Caja física · sin conteo» todos los días.
 *
 * ── Las dos direcciones ───────────────────────────────────────────────────────
 *   · `TURNO_TPV`  — la PAX cerró el turno   → se cierra la GAVETA ligada
 *   · `CAJA_MOVIL` — la tablet cerró la caja → se cierra el TURNO del negocio
 *
 * ── Reglas duras ──────────────────────────────────────────────────────────────
 *
 * 1. 🔴 **Un cierre NUNCA inventa un conteo.** Sin `conteo`, la gaveta se cierra con
 *    `actualAmount` y `overShort` en NULL y **sin evento `CLOSE`** — un evento lleva `amount` y una
 *    fila en cero se lee como un arqueo. Es la regla 1 de `cashDrawerAutoClose` y la misma que ya
 *    cumple el relevo al abrir. Escribir un 0 le firmaría al cajero un faltante del tamaño de las
 *    ventas del día.
 * 2. 🔴 **Nunca se cierra el registro de otro.** La gaveta que se cierra tiene que haber estado
 *    abierta ANTES del cierre del turno y no pertenecer a otro turno. Sin ese filtro, un relevo que
 *    caiga en los milisegundos siguientes al cierre —la caja de la tarde abriéndose— se cerraría
 *    sola, dejando a su turno nuevo sin gaveta.
 * 3. 🔴 **La segunda mitad NUNCA tumba a la primera.** Cuando esto corre, el gesto que llamó ya
 *    commiteó su parte y el dinero ya está firmado, así que un fallo aquí se reporta y nunca se
 *    convierte en un error para quien está en el mostrador.
 *
 *    🔴 **Lo que ese fallo deja NO es «lo de hoy», y esta regla lo afirmaba hasta el 3-sep-2026**
 *    (auditoría de Codex). Con la apertura ya unificada el estado partido hace daño de dinero en
 *    las dos direcciones —mezcla jornadas, o deja una gaveta tragando efectivo sin turno—, y por
 *    eso NO se tolera: se deja reparable (`asegurarLaLiga` en `shared/parejaDeCierre.ts`) y lo
 *    completa el barrido `cash-close-pair-reconciler`. Tolerar el fallo aquí es lo correcto; darlo
 *    por inocuo, no.
 */
export type OrigenDelCierre = 'CAJA_MOVIL' | 'TURNO_TPV'

export interface CerrarTurnoDeCajaParams {
  venueId: string
  /**
   * Quién cerró. Va al historial del cajón (`closedByStaffId`) y a la bitácora.
   *
   * 🔴 `null` cuando no se sabe (un script, o un llamador sin contexto de sesión). NO se cae a
   * «quien abrió»: eso afirmaría que el que abrió también cerró, que es justo lo que estas
   * columnas existen para dejar de suponer.
   */
  staffId: string | null
  staffName?: string | null
  source: OrigenDelCierre
  /** El registro que el gesto que llama YA cerró. El OTRO es el que se cierra aquí. */
  yaCerrado: { shiftId: string } | { cashDrawerSessionId: string }
  /**
   * El conteo físico, si alguien contó. 🔴 `null` = nadie contó, y entonces NADA se inventa.
   * ⚠️ `Decimal(0)` es un objeto y por tanto truthy: quien decide siempre es `!= null`, nunca un
   * `&&` — contar cero es un conteo REAL (una gaveta vacía con $2,000 esperados es un faltante de
   * $2,000, el caso más importante que este cierre tiene que acertar).
   */
  conteo: Prisma.Decimal | null
  /**
   * El esperado de la gaveta, ya resuelto. Es lo que hace que los DOS cierres firmen el MISMO
   * número, y viaja en las DOS direcciones:
   *
   *   · desde `CAJA_MOVIL` lo calculó la gaveta al cerrarse; sin él, el turno recalcularía su
   *     esperado contra un `Shift.startingCash` congelado en la apertura, ciego a los retiros y al
   *     refondeo;
   *   · desde `TURNO_TPV` lo calculó el turno al reclamar. 🔴 Entre ese instante y esta escritura
   *     pasan SEGUNDOS (consulta de pagos, armado del reporte, transacción, publicación al POS,
   *     broadcast), y una venta en efectivo en esa ventana postea su `CASH_SALE` a la gaveta
   *     abierta: releer los eventos aquí haría que la gaveta firmara `overShort = −venta` mientras
   *     el turno firma `0`. La foto es una sola; las firmas, dos.
   *
   * Ausente ⇒ se calcula de los eventos de la gaveta (el camino de siempre).
   */
  esperadoDelCajon?: Prisma.Decimal | null
  /**
   * Codex vc-codigo-r2 #1: los movimientos que leyó la foto de `esperadoDelCajon` (`esperadoDelCajonAbierto().eventosLeidos`). Sólo
   * la TPV la manda. Con ella, al cerrar la gaveta se barre lo cobrado antes de abrir y lo que entró DESPUÉS de la foto por esa regla
   * (venta «Antes de abrir la caja · …» y sus reembolsos) se suma al esperado: ese dinero ya estaba en la caja cuando se contó. El turno
   * se re-firma con la misma diferencia en la misma transacción. Sin ella (el barrido de parejas), la foto manda sola, como antes.
   */
  eventosDelEsperado?: string[] | null
  /**
   * A qué turno pertenece la gaveta que se acaba de cerrar (sólo desde `CAJA_MOVIL`).
   *
   * 🔴 Es el espejo del `OR` de `gavetaCerrable`, y protege del mismo escenario al revés: si la
   * gaveta pertenecía al turno A y el abierto ahora es B, cerrar B con el conteo y el esperado de A
   * le firmaría una diferencia sobre dinero que nunca tuvo. `null` (gaveta sin turno ligado, o
   * anterior a la liga) sí puede cerrar el que esté abierto, por la misma razón que el `OR`.
   */
  shiftIdDeLaGaveta?: string | null
  note?: string | null
  now?: () => Date
}

export interface CerrarTurnoDeCajaResult {
  /** Lo que ESTA llamada cerró. Ausente = no había nada que cerrar, o alguien se adelantó. */
  shiftCerradoId?: string
  cajaCerradaId?: string
  /** `true` sólo si el registro cerrado aquí llevó un conteo físico. */
  conConteo: boolean
  /** Por qué no se cerró nada. Va al log; nunca es un error para el mostrador. */
  motivo?: 'SIN_PAREJA' | 'YA_CERRADO' | 'CIERRE_EN_CURSO'
  /** Codex vc-codigo-r2 #1: la diferencia con que se RE-FIRMÓ el turno (sólo si cambió), para que la respuesta a la TPV la diga. */
  diferenciaDelTurno?: Prisma.Decimal
}

/**
 * Autor de un `CashDrawerEvent` que no tiene una persona detrás (un script, un cierre sin sesión).
 *
 * 🔴 NO es una convención nueva: `shared/cashDrawerPosting.ts` ya escribe exactamente
 * `posting.staffId || 'SYSTEM'` en ESTA MISMA TABLA y la vuelve a leer para no atribuirle la
 * bitácora a nadie. Hace falta porque `CashDrawerEvent.staffId` y `staffName` son **columnas NO
 * NULABLES**: un `null` ahí tumba la transacción entera y deja al cajero sin poder cerrar la caja.
 * Por eso no se resuelve volviendo la columna nulable —cambiaría el TIPO de dos campos que las
 * apps de la calle ya reciben— ni cayendo a «quien abrió», que sería afirmar algo falso.
 */
export const STAFF_ID_DEL_SISTEMA = 'SYSTEM'

/** Su gemelo legible, el mismo que usa `resolveStaffName` de `cashDrawerPosting`. */
export const NOMBRE_DEL_SISTEMA = 'Sistema'

/** Va en `closingNote` cuando la PAX cierra el turno sin mandar un conteo. Nadie contó, y se dice. */
export const NOTA_DEL_CIERRE_SIN_CONTEO =
  '[Sistema] Cerrada al cerrar el turno de caja desde la terminal. SIN CONTEO FÍSICO: no hay monto real ni diferencia.'

export async function cerrarTurnoDeCaja(parametros: CerrarTurnoDeCajaParams): Promise<CerrarTurnoDeCajaResult> {
  try {
    return 'shiftId' in parametros.yaCerrado
      ? await cerrarLaGavetaDelTurno(parametros, parametros.yaCerrado.shiftId)
      : await cerrarElTurnoDeLaGaveta(parametros, parametros.yaCerrado.cashDrawerSessionId)
  } finally {
    // Tras su transacción (o su fallo, que no cambia nada): el siguiente sondeo de la sucursal vuelve a leer qué caja está abierta.
    olvidarCajasAbiertas(parametros.venueId)
  }
}

/**
 * La gaveta que se puede cerrar cuando se cierra un turno: abierta, de ESTE negocio, abierta ANTES
 * del instante del cierre, y de este turno o de ninguno.
 *
 * 🔴 Los tres filtros de más son la regla 2: sin `openedAt <= momento` una caja abierta un
 * milisegundo después del cierre (el relevo de la tarde) se cerraría sola; sin el `OR` sobre
 * `shiftId` se le arrancaría la gaveta a un turno ajeno.
 */
function gavetaCerrable(venueId: string, caja: Caja, shiftId: string, momento: Date) {
  // Varias cajas (vc-r2 #5): sólo la gaveta de la MISMA caja que el turno; la de otra caja tiene su propio turno.
  return { ...sesionAbiertaWhere(venueId, caja), openedAt: { lte: momento }, OR: [{ shiftId }, { shiftId: null }] }
}

/**
 * El efectivo que DEBE haber en la gaveta que el cajero tiene enfrente, o `null` si no hay ninguna
 * abierta que pertenezca a este turno.
 *
 * 🔴 Es el número con el que el cierre del turno tiene que comparar el conteo, y no
 * `Shift.startingCash + ventas en efectivo`. Esa fórmula es ciega a dos cosas que sí mueven el
 * dinero físico:
 *
 *   · **los retiros.** Un `PAY_OUT` de $50 baja el esperado de la gaveta y no toca el del turno, así
 *     que el cierre de la PAX firma un faltante de $50 que nadie causó.
 *   · **el refondeo a media jornada.** `Shift.startingCash` es un ESCALAR: si la gaveta se cierra a
 *     las 15:00 y se abre otra con $500, el turno sigue creyendo que su fondo son los $2,000 de la
 *     mañana y que las ventas del día entero están en la caja. En ese escenario las dos fórmulas
 *     difieren en el fondo viejo MÁS las ventas ya retiradas.
 *
 * Devolver `null` no es un fallo: es el venue que no usa el módulo de caja, y ahí el cierre se
 * queda con la fórmula de siempre, byte a byte.
 */
export async function esperadoDelCajonAbierto(
  venueId: string,
  shiftId: string,
  momento: Date,
  // `eventosLeidos` siempre viaja; opcional en el tipo para quien no lo necesita (Codex vc-codigo-r2 #1).
): Promise<{ sessionId: string; esperado: Prisma.Decimal; eventosLeidos?: string[] } | null> {
  const gaveta = await prisma.cashDrawerSession.findFirst({
    where: gavetaCerrable(venueId, await cajaDelTurno(venueId, shiftId), shiftId, momento),
    select: { id: true, startingAmount: true, events: { select: { id: true, type: true, amount: true } } },
    orderBy: { openedAt: 'desc' },
  })
  if (!gaveta) return null

  // Task 7 (barrido antes de cada firma): lo cobrado antes de abrir que llegó a media sesión entra ANTES de leer el esperado que firma
  // el turno. Lo que entre entre esta lectura y el cierre de la gaveta queda en la gaveta (deuda D1, como una venta en esa ventana).
  const events =
    (await prisma.$transaction(tx => adoptarAntesDeFirmar(tx, venueId, gaveta.id))) > 0
      ? ((
          await prisma.cashDrawerSession.findFirst({
            where: { id: gaveta.id, venueId },
            select: { events: { select: { id: true, type: true, amount: true } } },
          })
        )?.events ?? gaveta.events)
      : gaveta.events
  const { calculateExpectedAmount } = await import('../mobile/cash-drawer.mobile.service')
  const esperado = calculateExpectedAmount({ startingAmount: gaveta.startingAmount, events })
  return {
    sessionId: gaveta.id,
    esperado: new Prisma.Decimal(esperado.toFixed(2)),
    eventosLeidos: (events as Array<{ id?: string }>).map(e => e.id).filter((id): id is string => !!id),
  }
}

async function cerrarLaGavetaDelTurno(p: CerrarTurnoDeCajaParams, shiftId: string): Promise<CerrarTurnoDeCajaResult> {
  const { venueId, staffId, source, conteo } = p
  const ahora = (p.now ?? (() => new Date()))()
  const staffName = await nombreDeQuienCierra(staffId, p.staffName)

  const gaveta = await prisma.cashDrawerSession.findFirst({
    where: gavetaCerrable(venueId, await cajaDelTurno(venueId, shiftId), shiftId, ahora),
    select: { id: true, startingAmount: true },
    orderBy: { openedAt: 'desc' },
  })
  if (!gaveta) {
    logger.info('[TURNO DE CAJA] El turno se cerró sin gaveta abierta que cerrar', { venueId, shiftId, source })
    return { conConteo: false, motivo: 'SIN_PAREJA' }
  }

  // La MISMA fórmula del arqueo de la tablet (`calculateExpectedAmount`), no una copia: dos
  // fórmulas serían dos verdades para el mismo dinero. Import dinámico para no cerrar el ciclo
  // `mobile → shared → mobile`, igual que hace `shared/cashDrawerPosting.ts`.
  const { calculateExpectedAmount } = await import('../mobile/cash-drawer.mobile.service')

  const resultado = await prisma.$transaction(async tx => {
    // Task 7: `FOR UPDATE` de la gaveta abierta → lo cobrado antes de abrir → CAS. Si el CAS pierde, la transacción entera (barrido
    // incluido) se descarta.
    // Codex vc-codigo-r1 #2: si el turno ya firmó con su foto del esperado (la TPV), el segundo barrido NO entra aquí: la gaveta firmaría
    // esa foto con el movimiento adentro y el conciliador ya no lo vería. Lo cobrado en ese hueco lo repone el conciliador en la gaveta
    // cerrada y recalcula las dos firmas (gaveta y turno), con su registro.
    // Codex vc-codigo-r2 #1: con la lista de lo que leyó la foto (la TPV) sí se barre: lo que entre aquí se SUMA abajo al esperado y
    // se re-firma el turno, en vez de quedarse adentro sin contar.
    const conFoto = p.esperadoDelCajon != null && p.eventosDelEsperado != null
    if (p.esperadoDelCajon == null || conFoto) await adoptarAntesDeFirmar(tx, venueId, gaveta.id)
    // Codex vc-codigo-r2 #1: la hora de cierre es la de ESTE momento (ya bajo el candado del barrido), no la del inicio del trámite de
    // la TPV: un cobro de antes de abrir que llegó en esos segundos y aún no tiene su movimiento cae dentro de la ventana de la gaveta y
    // el conciliador lo repone en ella (recalculando las dos firmas), como en el cierre del POS. Lo que llegue después, «Sin caja».
    const cerradaEn = conFoto ? new Date(Math.max(ahora.getTime(), Date.now())) : ahora
    // 🔴 El CAS toma (o ya tiene) el candado de la fila: un cobro que quiera sumar al cajón espera
    // y al re-evaluar ya no encuentra la caja abierta. Lo que se lee bajo el candado es lo que se
    // firma. Es exactamente el orden de `closeSession`.
    const gano = await tx.cashDrawerSession.updateMany({
      where: { id: gaveta.id, venueId, status: 'OPEN' },
      data: {
        status: 'CLOSED',
        closedAt: cerradaEn,
        // Sí hubo una persona: fue quien cerró el turno. `actualAmount` en NULL sigue siendo la
        // señal de «nadie contó» que ya leen el dashboard (`counted`) y las apps.
        closedByStaffId: staffId,
        closedByName: staffName,
        closingNote: conteo != null ? p.note || null : NOTA_DEL_CIERRE_SIN_CONTEO,
        ...(conteo != null ? { actualAmount: conteo } : {}),
      },
    })
    if (gano.count !== 1) return null

    if (conteo == null) return { esperado: null as number | null, overShort: null as number | null, turno: null }

    // Codex vc-codigo-r2 #1: lo de antes de abrir que entró DESPUÉS de la foto (bajo el candado de la gaveta, ya cerrada).
    const fueraDeLaFoto = conFoto ? await antesDeAbrirFueraDeLaFoto(tx, gaveta.id, p.eventosDelEsperado!) : 0

    // 🔴 El esperado que firmó el turno MANDA cuando viene dado. Recalcularlo aquí sería una
    // SEGUNDA foto, tomada segundos después: una venta en efectivo en esa ventana la cambia y las
    // dos mitades firmarían números distintos del mismo billete. Cuando no viene, se calcula de los
    // eventos con la MISMA fórmula que ve el cajero en la tablet (`calculateExpectedAmount`).
    //
    // La garantía también se conserva DESPUÉS del cierre: una reposición tardía recalcula el
    // `overShort` y, si esta gaveta trae su `shiftId` explícito hacia el mismo conteo cerrado,
    // `cashDrawerPosting` actualiza el `cashDifference` con la misma Decimal dentro de la misma
    // transacción. Una liga ausente, ambigua o que cambió concurrentemente queda visible como
    // reconciliación pendiente en la bitácora; nunca se adivina un turno por reloj.
    const esperado =
      p.esperadoDelCajon != null
        ? Number((Number(p.esperadoDelCajon) + fueraDeLaFoto).toFixed(2))
        : calculateExpectedAmount({
            startingAmount: gaveta.startingAmount,
            events: await tx.cashDrawerEvent.findMany({ where: { sessionId: gaveta.id }, orderBy: { createdAt: 'asc' } }),
          })
    // ⚠️ EXCEPCIÓN CONSCIENTE a «dinero nunca en float»: `calculateExpectedAmount` devuelve `number`
    // y `closeSession` calcula su `overShort` así desde siempre. Hacerlo aquí con `Decimal` podría
    // dar un centavo distinto del que la tablet acaba de enseñarle al cajero para LA MISMA gaveta,
    // que es peor que el redondeo: la paridad entre los dos cierres vale más aquí. Se redondea a
    // centavos antes de persistir, y la columna sigue siendo `Decimal`.
    const overShort = Number((Number(Number(conteo).toFixed(2)) - esperado).toFixed(2))
    await tx.cashDrawerSession.update({ where: { id: gaveta.id }, data: { overShort: new Prisma.Decimal(overShort.toFixed(2)) } })
    await tx.cashDrawerEvent.create({
      data: {
        sessionId: gaveta.id,
        venueId,
        type: 'CLOSE',
        amount: conteo,
        // Columnas NO NULABLES: sin persona va la centinela que esta misma tabla ya usa.
        staffId: staffId ?? STAFF_ID_DEL_SISTEMA,
        staffName,
        note: p.note || null,
      },
    })
    // El turno firmó con la foto: si lo de antes de abrir la movió, se re-firma con la MISMA diferencia (CAS sobre su conteo y su
    // diferencia, como la reposición tardía de `cashDrawerPosting`). Si alguien lo cambió mientras tanto, no se pisa: queda el aviso.
    const turno = fueraDeLaFoto !== 0 ? await refirmarElTurno(tx, venueId, shiftId, conteo, new Prisma.Decimal(overShort.toFixed(2))) : null
    return { esperado, overShort, turno, fueraDeLaFoto }
  })

  if (!resultado) {
    // Benigno: alguien la cerró primero, que es el estado que queríamos.
    logger.info('[TURNO DE CAJA] Otro aparato ya había cerrado la gaveta del turno', { venueId, shiftId, cajaId: gaveta.id })
    return { conConteo: false, motivo: 'YA_CERRADO' }
  }

  void logAction({
    staffId,
    venueId,
    action: 'CASH_DRAWER_CLOSED',
    entity: 'CashDrawerSession',
    entityId: gaveta.id,
    data: {
      expectedAmount: resultado.esperado,
      actualAmount: conteo != null ? Number(conteo) : null,
      overShort: resultado.overShort,
      sinConteo: conteo == null,
      shiftId,
      source,
      ...('fueraDeLaFoto' in resultado && resultado.fueraDeLaFoto ? { antesDeAbrirDespuesDeLaFoto: resultado.fueraDeLaFoto } : {}),
    },
  })

  if (resultado.turno?.aplicado) {
    void logAction({
      staffId,
      venueId,
      action: 'SHIFT_UPDATED',
      entity: 'Shift',
      entityId: shiftId,
      data: {
        cause: 'ANTES_DE_ABRIR_EN_EL_CIERRE',
        source,
        cashDrawerSessionId: gaveta.id,
        cashDifferenceBeforePesos: resultado.turno.antes,
        cashDifferenceAfterPesos: resultado.turno.despues.toFixed(2),
      },
    })
  } else if (resultado.turno) {
    // Mismo token que la reposición tardía (`cashDrawerPosting`): una diferencia del turno que no se pudo alinear se ve y se busca.
    logger.error('❌ [CASH-DRAWER] LATE_SHIFT_RECONCILIATION_PENDING', {
      venueId,
      sessionId: gaveta.id,
      linkedShiftId: shiftId,
      reason: resultado.turno.motivo,
    })
  }

  logger.info('[TURNO DE CAJA] Cierre resuelto: la gaveta se cerró con el turno', {
    venueId,
    shiftId,
    cajaCerradaId: gaveta.id,
    conConteo: conteo != null,
    source,
  })

  return {
    cajaCerradaId: gaveta.id,
    conConteo: conteo != null,
    ...(resultado.turno?.aplicado ? { diferenciaDelTurno: resultado.turno.despues } : {}),
  }
}

/**
 * Codex vc-codigo-r2 #1: lo que entró a la gaveta por la regla 2 («Antes de abrir la caja · …») DESPUÉS de la foto del esperado que firmó
 * el turno, con sus reembolsos (misma cuenta): la venta suma, el reembolso resta. Una venta normal en esa ventana NO cuenta (deuda D1: su
 * efectivo pudo entrar después del conteo); lo de antes de abrir sí estaba en la caja cuando se contó. Sólo movimientos de esos segundos:
 * `notIn` deja fuera lo que la foto ya leyó (el tope es de guardia, no recorta nada real).
 */
async function antesDeAbrirFueraDeLaFoto(tx: Prisma.TransactionClient, sessionId: string, leidos: string[]): Promise<number> {
  const nuevos = await tx.cashDrawerEvent.findMany({
    where: { sessionId, ...(leidos.length > 0 ? { id: { notIn: leidos } } : {}) },
    select: { id: true, type: true, amount: true, note: true, orderId: true },
    take: 1000,
  })
  const ventas = nuevos.filter(e => e.type === 'CASH_SALE' && (e.note ?? '').startsWith(NOTA_ANTES_DE_ABRIR))
  const cuentas = new Set(ventas.map(e => e.orderId).filter((o): o is string => !!o))
  const reembolsos = nuevos.filter(
    e => e.type === 'PAY_OUT' && !!e.orderId && cuentas.has(e.orderId) && (e.note ?? '').startsWith(DRAWER_REFUND_NOTE_PREFIX),
  )
  const suma = ventas.reduce((t, e) => t + Number(e.amount), 0) - reembolsos.reduce((t, e) => t + Number(e.amount), 0)
  return Number(suma.toFixed(2))
}

/** El CAS del turno ya cerrado: sólo si sigue con ESE conteo (nadie lo corrigió). `null` antes no se pisa con un número inventado. */
async function refirmarElTurno(
  tx: Prisma.TransactionClient,
  venueId: string,
  shiftId: string,
  conteo: Prisma.Decimal,
  diferencia: Prisma.Decimal,
): Promise<{ aplicado: true; antes: string | null; despues: Prisma.Decimal } | { aplicado: false; motivo: string }> {
  const turno = await tx.shift.findFirst({
    where: { id: shiftId, venueId },
    select: { id: true, status: true, cashDeclared: true, cashDifference: true },
  })
  if (!turno) return { aplicado: false, motivo: 'SHIFT_NOT_FOUND_OR_CROSS_VENUE' }
  if (turno.status !== ShiftStatus.CLOSED) return { aplicado: false, motivo: 'SHIFT_NOT_CLOSED' }
  if (turno.cashDeclared == null || !new Prisma.Decimal(turno.cashDeclared.toString()).equals(new Prisma.Decimal(conteo.toString()))) {
    return { aplicado: false, motivo: 'SHIFT_COUNT_MISMATCH' }
  }
  const r = await tx.shift.updateMany({
    where: { id: shiftId, venueId, status: ShiftStatus.CLOSED, cashDeclared: turno.cashDeclared, cashDifference: turno.cashDifference },
    data: { cashDifference: diferencia },
  })
  if (r.count !== 1) return { aplicado: false, motivo: 'SHIFT_CONCURRENT_WRITE_LOST' }
  return { aplicado: true, antes: turno.cashDifference?.toFixed(2) ?? null, despues: diferencia }
}

async function cerrarElTurnoDeLaGaveta(p: CerrarTurnoDeCajaParams, cashDrawerSessionId: string): Promise<CerrarTurnoDeCajaResult> {
  const { venueId, staffId, source, conteo } = p

  // Varias cajas (vc-r2 #5): el turno de la caja de ESTA gaveta, no el del aparato que cierra (pudo cambiar de caja).
  const deLaGaveta = await prisma.cashDrawerSession.findFirst({
    where: { id: cashDrawerSessionId, venueId },
    select: { cashRegisterId: true },
  })
  const turno = await turnoAbiertoDeLaCaja(prisma, venueId, await cajaDeLaFila(prisma, venueId, deLaGaveta?.cashRegisterId))
  if (!turno) {
    logger.info('[TURNO DE CAJA] La gaveta se cerró sin turno abierto que cerrar', { venueId, cashDrawerSessionId, source })
    return { conConteo: false, motivo: 'SIN_PAREJA' }
  }

  // 🔴 PERTENENCIA — el espejo del `OR` de `gavetaCerrable`, y protege del mismo daño al revés.
  //
  // Escenario alcanzable, degradado sobre degradado: la PAX cierra el turno A a las 20:05 y la
  // mitad de la gaveta falla (se queda en el `try/catch`), así que la gaveta sigue OPEN ligada a A;
  // 20:20 se abre el turno B; 20:30 se reproduce el cierre encolado de la tablet. Su `sessionId`
  // sigue siendo el de la única gaveta abierta, así que pasa la guarda del 404 — y sin esto
  // cerraría **B** con el conteo y el esperado de **A**, firmándole una diferencia sobre dinero que
  // ese turno nunca tuvo.
  //
  // Una gaveta SIN turno ligado (anterior a la liga, o abierta sin turno) sí puede cerrar el que
  // esté abierto: es la misma razón por la que el `OR` de la otra dirección acepta `shiftId: null`.
  if (p.shiftIdDeLaGaveta != null && p.shiftIdDeLaGaveta !== turno.id) {
    logger.warn('[TURNO DE CAJA] La gaveta pertenece a OTRO turno; no se cierra el que está abierto', {
      venueId,
      cashDrawerSessionId,
      turnoDeLaGaveta: p.shiftIdDeLaGaveta,
      turnoAbierto: turno.id,
      source,
    })
    return { conConteo: false, motivo: 'SIN_PAREJA' }
  }

  // Import dinámico: `tpv/shift.tpv.service` ya importa este módulo (`abrirTurnoDeCaja`), así que
  // uno estático cerraría el ciclo. Es el mismo recurso que usa `shared/cashDrawerPosting.ts`.
  const { cerrarTurnoPorCierreDeCaja } = await import('../tpv/shift.tpv.service')

  try {
    const cerrado = await cerrarTurnoPorCierreDeCaja(venueId, turno.id, {
      conteo,
      esperadoDelCajon: p.esperadoDelCajon ?? null,
      actorStaffId: staffId,
      cashDrawerSessionId,
    })
    logger.info('[TURNO DE CAJA] Cierre resuelto: el turno se cerró con la gaveta', {
      venueId,
      cashDrawerSessionId,
      shiftCerradoId: cerrado.id,
      conConteo: conteo != null,
      source,
    })
    return { shiftCerradoId: cerrado.id, conConteo: conteo != null }
  } catch (error) {
    // 🔴 Regla 3: el conteo de la gaveta YA está commiteado y el cajero ya lo vio, así que un turno
    // que no se pudo cerrar NO se convierte en un error en el mostrador.
    //
    // 🔴 **No «se queda abierto y lo recoge el relevo de mañana», que es lo que decía este
    // comentario hasta el 3-sep-2026** (auditoría de Codex): antes del relevo puede recogerlo la
    // apertura de ESTA tarde, que lo REUSA por ser del mismo día de negocio, y entonces un solo
    // turno firma dos arqueos. Lo recoge `cash-close-pair-reconciler` en el siguiente minuto.
    logger.error('[TURNO DE CAJA] La gaveta se cerró pero el turno no; queda abierto', {
      venueId,
      cashDrawerSessionId,
      shiftId: turno.id,
      source,
      error: error instanceof Error ? error.message : String(error),
    })
    return { conConteo: false, motivo: 'CIERRE_EN_CURSO' }
  }
}
